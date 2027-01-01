import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { extendMusicToDuration, writeTrailerMusicStem } from '../server/trailerSound';
import { analyzeAudioTailFromMonoPcm, analyzeStereoAudioTail, runMusicTailCheck } from '../server/verticalQualityChecks';
import {
  VERTICAL_SAFE_ZONES,
  computeVerticalSafeZonesPx,
  computeHookBannerTopPct,
  computeViralSmallTitleTopY,
} from '../server/verticalSafeZones';
import * as legacyGuard from '../server/viralTitleLogoGuard';

function makeSine(sec: number, sr: number, amp = 0.25, freq = 220): Float32Array {
  const n = Math.round(sec * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return out;
}

function windowRms(arr: Float32Array, start: number, end: number): number {
  let s = 0;
  const a = Math.max(0, start);
  const b = Math.min(arr.length, end);
  for (let i = a; i < b; i++) s += arr[i] * arr[i];
  return b > a ? Math.sqrt(s / (b - a)) : 0;
}

test('extendMusicToDuration: extends 20s song with 2s trailing silence to 35s seamlessly without silence gaps', () => {
  const sr = 8000;
  const rawL = makeSine(20, sr, 0.25, 220);
  const rawR = makeSine(20, sr, 0.25, 330);
  // Zero out last 2 seconds to simulate Suno trailing silence/fade
  rawL.fill(0, 18 * sr);
  rawR.fill(0, 18 * sr);

  const [outL, outR] = extendMusicToDuration(rawL, rawR, 35 * sr, sr);
  assert.equal(outL.length, 35 * sr);
  assert.equal(outR.length, 35 * sr);

  // Every 1-second slice from 0..35s MUST have strong active audio (no silent gap or dead tail!)
  for (let s = 0; s < 35; s++) {
    const rL = windowRms(outL, s * sr, (s + 1) * sr);
    const rR = windowRms(outR, s * sr, (s + 1) * sr);
    assert.ok(rL > 0.08, `Left channel silent/too quiet at second ${s}: rms=${rL}`);
    assert.ok(rR > 0.08, `Right channel silent/too quiet at second ${s}: rms=${rR}`);
  }

  // Silent input must return zeros safely without NaN or infinite loop
  const [zL, zR] = extendMusicToDuration(new Float32Array(sr * 5), new Float32Array(sr * 5), sr * 12, sr);
  assert.equal(zL.length, sr * 12);
  assert.equal(windowRms(zL, 0, zL.length), 0);
  assert.equal(windowRms(zR, 0, zR.length), 0);

  // Skeptic R1 #3: 20s track with an 8-second SILENT INTRO extended to 25s MUST loop from active body (>= 8s), NEVER the silent intro!
  const introL = makeSine(20, sr, 0.25, 220);
  const introR = makeSine(20, sr, 0.25, 330);
  introL.fill(0, 0, 8 * sr);
  introR.fill(0, 0, 8 * sr);
  const [extIntroL, extIntroR] = extendMusicToDuration(introL, introR, 25 * sr, sr);
  for (let s = 20; s < 25; s++) {
    assert.ok(windowRms(extIntroL, s * sr, (s + 1) * sr) > 0.08, `Silent intro leaked into extended second ${s}`);
    assert.ok(windowRms(extIntroR, s * sr, (s + 1) * sr) > 0.08, `Silent intro leaked into extended second ${s}`);
  }

  // Skeptic R2 #2: 20s track with a MID-SONG silent gap [3..8s] extended to 25s MUST loop from continuous active segment [8..20s], NEVER the pause!
  const gapL = makeSine(20, sr, 0.25, 220);
  const gapR = makeSine(20, sr, 0.25, 330);
  gapL.fill(0, 3 * sr, 8 * sr);
  gapR.fill(0, 3 * sr, 8 * sr);
  const [extGapL, extGapR] = extendMusicToDuration(gapL, gapR, 25 * sr, sr);
  for (let s = 20; s < 25; s++) {
    assert.ok(windowRms(extGapL, s * sr, (s + 1) * sr) > 0.08, `Mid-song pause leaked into extended second ${s}`);
    assert.ok(windowRms(extGapR, s * sr, (s + 1) * sr) > 0.08, `Mid-song pause leaked into extended second ${s}`);
  }
});

test('writeTrailerMusicStem: short song covers full durationSec with smooth 1.0s fade-out ONLY at the real end', () => {
  const sr = 48000;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-music-tail-'));
  try {
    const songL = makeSine(10, sr, 0.22, 220);
    const songR = makeSine(10, sr, 0.22, 260);
    songL.fill(0, 9 * sr); // 1s silent tail in source song
    songR.fill(0, 9 * sr);
    const wavPath = path.join(tmp, 'stem.wav');
    const peak = writeTrailerMusicStem({
      left: songL,
      right: songR,
      durationSec: 16,
      sections: [{ startSec: 0, endSec: 16, level: 3 }],
      file: wavPath,
    });
    assert.ok(peak > 0.05 && peak <= 0.99, `valid peak expected, got ${peak}`);
    const wav = fs.readFileSync(wavPath);
    // 44-byte WAV header + 16s * 48000 * 2 channels * 2 bytes (16-bit PCM)
    assert.equal(wav.byteLength, 44 + 16 * sr * 4);
    // Decode mono samples from 16-bit stereo WAV
    const mono = new Float32Array(16 * sr);
    for (let i = 0; i < mono.length; i++) {
      const l = wav.readInt16LE(44 + i * 4) / 32768;
      const r = wav.readInt16LE(44 + i * 4 + 2) / 32768;
      mono[i] = 0.5 * (l + r);
    }
    // Check audio at 14.0..14.9s (just before final 1.0s fade-out) is active!
    assert.ok(windowRms(mono, 14 * sr, Math.floor(14.9 * sr)) > 0.03, 'music must stay active right up to the final 1.0s fade');
    // Check last 50ms fades smoothly down near silence
    assert.ok(windowRms(mono, Math.floor(15.95 * sr), 16 * sr) < 0.015, 'final 50ms must fade out smoothly');
    // Pre-OK check MUST pass!
    const check = analyzeAudioTailFromMonoPcm(mono, sr);
    assert.equal(check.musicEndsEarly, false, 'extended stem with 1.0s fade-out MUST pass pre-OK music tail check');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('analyzeAudioTailFromMonoPcm: flags Belfast-like early music cutoff and passes full-length vertical with 1.0s fade-out', () => {
  const sr = 8000;
  // Good vertical: 30s with active audio + 1.0s linear fade-out at [29..30s]
  const good = makeSine(30, sr, 0.2, 220);
  for (let i = 29 * sr; i < 30 * sr; i++) good[i] *= (30 * sr - i) / sr;
  const goodRes = analyzeAudioTailFromMonoPcm(good, sr);
  assert.equal(goodRes.ok, true);
  assert.equal(goodRes.musicEndsEarly, false);

  // Bad vertical (Belfast case): 30s total, audio stops at 11.4s -> 18.6s silent tail!
  const belfast = makeSine(30, sr, 0.2, 220);
  belfast.fill(0, Math.round(11.4 * sr));
  const badRes = analyzeAudioTailFromMonoPcm(belfast, sr);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.musicEndsEarly, true);
  assert.equal(badRes.severity, 'alta');
  assert.ok((badRes.trailingSilenceSec || 0) >= 18.0);
  assert.ok(badRes.warnings.length === 1);

  // Skeptic R1 #1: Stereo music stops at 15s while centered MONO voice continues until 30s -> stereo side check MUST catch it!
  const voiceMono = makeSine(30, sr, 0.22, 180);
  const musicL = makeSine(30, sr, 0.14, 240);
  const musicR = makeSine(30, sr, 0.14, 360);
  musicL.fill(0, 15 * sr);
  musicR.fill(0, 15 * sr);
  const mixedL = new Float32Array(30 * sr);
  const mixedR = new Float32Array(30 * sr);
  for (let i = 0; i < mixedL.length; i++) {
    mixedL[i] = voiceMono[i] + musicL[i];
    mixedR[i] = voiceMono[i] + musicR[i];
  }
  const stereoRes = analyzeStereoAudioTail(mixedL, mixedR, sr, { videoDurationSec: 30 });
  assert.equal(stereoRes.ok, false, 'Early stereo music cutoff MUST be caught even when mono voice continues to the end');
  assert.equal(stereoRes.musicEndsEarly, true);
  assert.equal(stereoRes.detectedViaStereoSide, true);

  // Skeptic R1 #2: Truncated audio stream (15s audio on a 30s video) AND missing audio on a 30s video MUST fail closed!
  const truncAudio = makeSine(15, sr, 0.2, 220);
  const truncRes = analyzeAudioTailFromMonoPcm(truncAudio, sr, { videoDurationSec: 30 });
  assert.equal(truncRes.ok, false, 'Audio stream truncated at 15s on a 30s video MUST fail');
  assert.equal(truncRes.musicEndsEarly, true);
  assert.ok((truncRes.trailingSilenceSec || 0) >= 14.5);

  const missingAudioRes = analyzeAudioTailFromMonoPcm(new Float32Array(0), sr, { videoDurationSec: 30 });
  assert.equal(missingAudioRes.ok, false, 'Missing audio on a 30s video MUST fail as grave, never skip');
  assert.equal(missingAudioRes.musicEndsEarly, true);
  assert.equal(missingAudioRes.severity, 'alta');
});

test('verticalSafeZones: single canonical source shared with viralTitleLogoGuard and Format Explorer', () => {
  assert.equal(legacyGuard.VERTICAL_SAFE_ZONES, VERTICAL_SAFE_ZONES);
  assert.equal(legacyGuard.computeHookBannerTopPct, computeHookBannerTopPct);
  assert.equal(legacyGuard.computeViralSmallTitleTopY, computeViralSmallTitleTopY);
  const px1080 = computeVerticalSafeZonesPx(1080, 1920);
  assert.ok(px1080.subtitleBottomPx <= Math.round(1920 * (1 - VERTICAL_SAFE_ZONES.platformUiMarginsPct.bottom / 100) + 2));
  assert.ok(px1080.subtitleRightPx <= Math.round(1080 * (1 - VERTICAL_SAFE_ZONES.platformUiMarginsPct.right / 100) + 2));
  assert.ok(px1080.titleMinTopPx >= Math.round(1920 * 0.15));
});

test('VIRAL_TITLE_LOOK centered title/header/notice widths keep >= 14% right safe margin (after outline/shadow)', async () => {
  const { VIRAL_TITLE_LOOK } = await import('../src/utils/viralTitle');
  const maxOutlineShadowAllowance = 0.025; // ~2.5% measured on bold title outline/shadow
  const minRightMargin = VERTICAL_SAFE_ZONES.platformUiMarginsPct.right / 100; // 0.14
  const minLeftMargin = VERTICAL_SAFE_ZONES.platformUiMarginsPct.left / 100; // 0.06
  for (const [key, wFrac] of [
    ['bigTextWFrac', VIRAL_TITLE_LOOK.bigTextWFrac],
    ['smallTextWFrac', VIRAL_TITLE_LOOK.smallTextWFrac],
    ['noticeTextWFrac', VIRAL_TITLE_LOOK.noticeTextWFrac],
  ] as const) {
    const nominalSide = (1 - wFrac) / 2;
    assert.ok(
      nominalSide - maxOutlineShadowAllowance >= minRightMargin,
      `${key}=${wFrac} leaves only ${((nominalSide - maxOutlineShadowAllowance) * 100).toFixed(2)}% right margin after outline/shadow (need >= ${minRightMargin * 100}%)`
    );
    assert.ok(nominalSide - maxOutlineShadowAllowance >= minLeftMargin);
  }
});

test('Skeptic R3 #1/#2 & R4 #2: runMusicTailCheck passes stereo-body + mono-ending MP4 with verified rendered stem (where stereo-only check would false-fail)', async () => {
  const sr = 48000;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-music-tail-e2e-'));
  try {
    // 16s song: first 12s are STEREO (L=220Hz, R=330Hz), last 4s are MONO (L=R=220Hz) with final 1.0s fade-out.
    const songL = makeSine(16, sr, 0.25, 220);
    const songR = makeSine(16, sr, 0.25, 330);
    for (let i = 12 * sr; i < 16 * sr; i++) {
      songR[i] = songL[i];
    }
    const stemPath = path.join(tmp, 'musica_montada_12345.wav');
    writeTrailerMusicStem({
      left: songL,
      right: songR,
      durationSec: 16,
      sections: [{ startSec: 0, endSec: 16, level: 3 }],
      file: stemPath,
    });
    const mp4Path = path.join(tmp, 'short_stereo_then_mono_ending.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=64x64:d=16:r=10',
        '-i',
        stemPath,
        '-shortest',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        mp4Path,
      ],
      { stdio: 'ignore', timeout: 15_000 }
    );
    // Without the verified stem, stereo-side analysis would see side drop at 12s (4s before 16s end) and flag it!
    const withoutStem = await runMusicTailCheck(mp4Path);
    assert.equal(withoutStem.musicEndsEarly, true, 'Without stem, stereo-side drop at 12s should be detected');
    assert.equal(withoutStem.detectedViaStereoSide, true);
    // With the verified rendered stem, mono fallback passes cleanly!
    const withStem = await runMusicTailCheck(mp4Path, { musicStemPath: stemPath });
    assert.equal(withStem.skipped, undefined);
    assert.equal(withStem.ok, true, `Expected verified rendered stem + stereo-then-mono MP4 to pass, got: ${JSON.stringify(withStem)}`);
    assert.equal(withStem.musicEndsEarly, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
