import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateStandardVolumeCompliance,
  parseEbur128Summary,
  STANDARD_MAX_TRUE_PEAK_DBTP,
  STANDARD_TARGET_LUFS,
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
