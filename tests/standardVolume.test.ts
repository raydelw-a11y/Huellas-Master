import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateStandardVolumeCompliance,
  measureFinalFileLoudness,
  parseEbur128Summary,
  STANDARD_MAX_TRUE_PEAK_DBTP,
  STANDARD_PEAK_LIMITER_DBFS,
  STANDARD_PEAK_LIMITER_LINEAR,
  STANDARD_TARGET_LUFS,
  STANDARD_TRUE_PEAK_REJECT_DBTP,
  STANDARD_VOICE_OVER_MUSIC_MIN_DB,
  STANDARD_VOICE_OVER_MUSIC_TARGET_DB,
} from '../server/standardVolume';

test('parseEbur128Summary extracts integrated LUFS and true peak dBTP cleanly', () => {
  const stderr = [
    '[Parsed_ebur128_0 @ 0x1] Summary:',
    '  Integrated loudness:',
    '    I:         -14.2 LUFS',
    '    Threshold: -24.5 LUFS',
    '  True peak:',
    '    Peak:       -1.1 dBFS',
  ].join('\n');
  assert.deepEqual(parseEbur128Summary(stderr), { integratedLufs: -14.2, truePeakDbtp: -1.1 });
  assert.equal(parseEbur128Summary('no summary here'), null);
});

test('evaluateStandardVolumeCompliance enforces -14 LUFS, -1 dBTP and -18 dB (min 17 dB) music under voice', () => {
  assert.equal(STANDARD_TARGET_LUFS, -14);
  assert.equal(STANDARD_MAX_TRUE_PEAK_DBTP, -1);
  assert.equal(STANDARD_PEAK_LIMITER_DBFS, -1.2);
  assert.equal(STANDARD_PEAK_LIMITER_LINEAR, 0.87);
  // 20 * log10(0.87) ~= -1.21 dBFS, providing >= 0.2 dB headroom below -1.0 dBTP for AAC inter-sample true peaks
  assert.ok(20 * Math.log10(STANDARD_PEAK_LIMITER_LINEAR) <= -1.2);
  assert.equal(STANDARD_VOICE_OVER_MUSIC_TARGET_DB, 18);
  assert.equal(STANDARD_VOICE_OVER_MUSIC_MIN_DB, 17);

  // Compliant video: -14.1 LUFS, -1.1 dBTP, 18.0 dB voice-over-music
  const pass = evaluateStandardVolumeCompliance({
    integratedLufs: -14.1,
    truePeakDbtp: -1.1,
    voiceOverMusicDb: 18.0,
    hasVoice: true,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.blockingReasons.length, 0);

  // Fails if too loud (-11.5 LUFS) or clipping (-0.2 dBTP) or music too loud (14.5 dB < 17 dB)
  const fail = evaluateStandardVolumeCompliance({
    integratedLufs: -11.5,
    truePeakDbtp: -0.2,
    voiceOverMusicDb: 14.5,
    hasVoice: true,
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.blockingReasons.length, 3);

  // Fails if music is too quiet (> 19 dB under voice — Skeptic #2: strict 17-19 dB range)
  const tooQuiet = evaluateStandardVolumeCompliance({
    integratedLufs: -14.0,
    truePeakDbtp: -1.2,
    voiceOverMusicDb: 22.0,
    hasVoice: true,
  });
  assert.equal(tooQuiet.ok, false);

  // Unvoiced POV video: ignores voiceOverMusicDb when hasVoice=false
  const povPass = evaluateStandardVolumeCompliance({
    integratedLufs: -14.4,
    truePeakDbtp: -1.2,
    hasVoice: false,
  });
  assert.equal(povPass.ok, true);
});

test('real FFmpeg AAC encode with STANDARD_PEAK_LIMITER_LINEAR stays below -1.0 dBTP', async () => {
  const ffmpegBin = ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((bin) => {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(ffmpegBin, 'ffmpeg binary must be available for real AAC true-peak smoke test');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-stdvol-'));
  const outMp4 = path.join(tmpDir, 'hot_transient_aac.mp4');
  try {
    // Generate a 2 s hot transient audio signal (+6 dB over-driven sine+harmonics) limited at STANDARD_PEAK_LIMITER_LINEAR
    // and encoded with the exact production AAC 256k encoder, then measure real dBTP on the finished MP4.
    execFileSync(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=64x64:d=2:r=24',
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.9*sin(2*PI*440*t)+0.5*sin(2*PI*1320*t)+0.4*sin(2*PI*3520*t):s=48000:c=stereo:d=2',
        '-af',
        `volume=+3dB,alimiter=limit=${STANDARD_PEAK_LIMITER_LINEAR}:attack=3:release=100:level=disabled:latency=1`,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-b:a',
        '256k',
        '-shortest',
        outMp4,
      ],
      { stdio: 'pipe', timeout: 30_000 }
    );
    const metrics = await measureFinalFileLoudness(ffmpegBin, outMp4, 30_000);
    assert.ok(metrics, 'measureFinalFileLoudness must parse finished MP4');
    assert.ok(
      metrics.truePeakDbtp <= STANDARD_TRUE_PEAK_REJECT_DBTP,
      `Expected AAC truePeakDbtp <= ${STANDARD_TRUE_PEAK_REJECT_DBTP} dBTP with limiter=${STANDARD_PEAK_LIMITER_LINEAR}, got ${metrics.truePeakDbtp} dBTP`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
