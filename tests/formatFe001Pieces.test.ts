import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileText } from '../server/childPriority';
import {
  buildDividerYExpr,
  computeMinFontSizeForCapH,
  renderSplitScreen,
  resolveSafeConfinedPath,
  resolveSafeTimeoutMs,
  resolveSplitScreenFfmpegBin,
  validateSplitScreenSpec,
} from '../server/formatSplitScreen';
import {
  buildSilenceMuteExpr,
  checkVoiceOverlaps,
  muxSplitVideoAndAudio,
  renderMultiAudio,
  resolveMultiAudioFfprobeBin,
} from '../server/formatMultiAudio';

const FFMPEG = resolveSplitScreenFfmpegBin();
const FFPROBE = resolveMultiAudioFfprobeBin();

test('buildDividerYExpr, capH >= 2.2%, aspect ratio & duration guards', () => {
  // FE-001 keyframes: 55/45 -> 70/30 -> 100%
  const expr = buildDividerYExpr(
    [
      { atSec: 0, topRatio: 0.55, ease: 'hold' },
      { atSec: 20, topRatio: 0.55, ease: 'linear' },
      { atSec: 46, topRatio: 0.7, ease: 'hold' },
      { atSec: 68, topRatio: 1.0, ease: 'hold' },
    ],
    1920
  );
  assert.equal(expr.ok, true);
  if (expr.ok) {
    assert.equal(expr.minTopRatio, 0.55);
    assert.ok(expr.expr.includes('if(lt(t,'));
  }

  assert.equal(buildDividerYExpr([], 1920).ok, false);
  assert.equal(buildDividerYExpr([{ atSec: 0, topRatio: 1.5 }], 1920).ok, false);
  assert.equal(
    buildDividerYExpr(
      [
        { atSec: 5, topRatio: 0.5 },
        { atSec: 5, topRatio: 0.7 },
      ],
      1920
    ).ok,
    false
  );

  const min1080 = computeMinFontSizeForCapH(1920, 0.022);
  const min1440 = computeMinFontSizeForCapH(2560, 0.022);
  assert.ok(min1080 * 0.7 >= 1920 * 0.022);
  assert.ok(min1440 * 0.7 >= 2560 * 0.022);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-val-'));
  try {
    const dummy = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(dummy, 'x');
    const opts = { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] };

    // Rejects non-9:16
    const badAspect = validateSplitScreenSpec(
      {
        width: 1920,
        height: 1080,
        totalDurationSec: 74,
        topClips: [{ path: dummy, durationSec: 74 }],
        bottomClips: [{ path: dummy, durationSec: 74 }],
        dividerKeyframes: [{ atSec: 0, topRatio: 0.55 }],
        outputPath: path.join(tmp, 'out.mp4'),
      },
      opts
    );
    assert.equal(badAspect.ok, false);

    // Rejects <= 62s without allowShortForTest
    const tooShort = validateSplitScreenSpec(
      {
        totalDurationSec: 60,
        topClips: [{ path: dummy, durationSec: 60 }],
        bottomClips: [{ path: dummy, durationSec: 60 }],
        dividerKeyframes: [{ atSec: 0, topRatio: 0.55 }],
        outputPath: path.join(tmp, 'out.mp4'),
      },
      opts
    );
    assert.equal(tooShort.ok, false);

    // Rejects explicit too-small fontSizePx
    const tinyFont = validateSplitScreenSpec(
      {
        totalDurationSec: 74,
        topClips: [{ path: dummy, durationSec: 74 }],
        bottomClips: [{ path: dummy, durationSec: 74 }],
        dividerKeyframes: [{ atSec: 0, topRatio: 0.55 }],
        textCues: [{ text: 'TINY', startSec: 0, endSec: 3, zone: 'top_telemetry', fontSizePx: 20 }],
        outputPath: path.join(tmp, 'out.mp4'),
      },
      opts
    );
    assert.equal(tinyFont.ok, false);

    // Confinement & symlink escape & '-' prefix
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-out-'));
    try {
      const extFile = path.join(outside, 'secret.mp4');
      fs.writeFileSync(extFile, 'x');
      const link = path.join(tmp, 'sym.mp4');
      fs.symlinkSync(extFile, link);
      assert.equal(resolveSafeConfinedPath('/etc/passwd', [tmp], 'input').ok, false);
      assert.equal(resolveSafeConfinedPath(path.join(tmp, '../escape.mp4'), [tmp], 'output').ok, false);
      assert.equal(resolveSafeConfinedPath(link, [tmp], 'input').ok, false);
      assert.equal(resolveSafeConfinedPath(path.join(tmp, '-evil.mp4'), [tmp], 'output').ok, false);

      // Playlist / concat files must be rejected (only self-contained media formats allowed)
      const playlist = path.join(tmp, 'evil.m3u8');
      fs.writeFileSync(playlist, '#EXTM3U\n/etc/passwd\n');
      const badPlaylist = validateSplitScreenSpec(
        {
          totalDurationSec: 74,
          topClips: [{ path: playlist, durationSec: 74 }],
          bottomClips: [{ path: dummy, durationSec: 74 }],
          dividerKeyframes: [{ atSec: 0, topRatio: 0.55 }],
          outputPath: path.join(tmp, 'out.mp4'),
        },
        opts
      );
      assert.equal(badPlaylist.ok, false);

      // timeoutMs: 0 / negative / NaN must NEVER disable the timeout
      assert.equal(resolveSafeTimeoutMs(0, 180_000), 180_000);
      assert.equal(resolveSafeTimeoutMs(-5, 180_000), 180_000);
      assert.equal(resolveSafeTimeoutMs(NaN, 180_000), 180_000);
      assert.equal(resolveSafeTimeoutMs(5000, 180_000), 5000);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkVoiceOverlaps & buildSilenceMuteExpr', () => {
  assert.equal(
    checkVoiceOverlaps([
      { id: 'a1', voiceId: 'voiceA', startSec: 0, endSec: 2.5 },
      { id: 'b1', voiceId: 'voiceB', startSec: 2.6, endSec: 5.0 },
    ]).ok,
    true
  );
  const ov = checkVoiceOverlaps([
    { id: 'a1', voiceId: 'voiceA', startSec: 0, endSec: 3.0 },
    { id: 'b1', voiceId: 'voiceB', startSec: 2.5, endSec: 5.0 },
  ]);
  assert.equal(ov.ok, false);
  if (ov.ok === false) {
    assert.ok(ov.error.includes('a1') && ov.error.includes('b1'));
  }
  const mute = buildSilenceMuteExpr([{ startSec: 46, endSec: 47.2 }]);
  assert.equal(mute, 'between(t,46,47.2)');
});

test('E2E FFmpeg: dynamic split-screen, dual-voice + exact dead-stop silence + SFX, and mux', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-e2e-'));
  try {
    const opts = { allowedInputRoots: [tmp], allowedOutputRoots: [tmp], ffmpegBin: FFMPEG, ffprobeBin: FFPROBE };

    // 1. Generate synthetic top (frost blue #1B2A38) & bottom (warm sepia #2D2218) 3s clips
    const topClip = path.join(tmp, 'top.mp4');
    const botClip = path.join(tmp, 'bot.mp4');
    const g1 = await execFileText(FFMPEG, [
      '-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=#1B2A38:s=540x960:r=15:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', topClip,
    ]);
    const g2 = await execFileText(FFMPEG, [
      '-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=#2D2218:s=540x960:r=15:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', botClip,
    ]);
    assert.equal(g1.ok, true, g1.stderr);
    assert.equal(g2.ok, true, g2.stderr);

    // 2. Render dynamic 1080x1920 split-screen (55/45 -> 70/30 -> 100%) with telemetry, stamp & shutter blink
    const splitOut = path.join(tmp, 'split.mp4');
    const splitRes = await renderSplitScreen(
      {
        width: 1080,
        height: 1920,
        fps: 15,
        totalDurationSec: 3,
        allowShortForTest: true,
        topClips: [{ path: topClip, durationSec: 3 }],
        bottomClips: [{ path: botClip, durationSec: 3 }],
        dividerKeyframes: [
          { atSec: 0, topRatio: 0.55, ease: 'hold' },
          { atSec: 1.0, topRatio: 0.55, ease: 'linear' },
          { atSec: 1.6, topRatio: 0.7, ease: 'hold' },
          { atSec: 2.0, topRatio: 1.0, ease: 'hold' },
        ],
        shutterBlinks: [{ atSec: 1.0, durationSec: 0.06 }],
        textCues: [
          { text: 'HARBIN · DEC 1910 · 100% AIRBORNE', startSec: 0, endSec: 3, zone: 'top_telemetry' },
          { text: 'PROTOCOL: REJECTED', startSec: 0, endSec: 2, zone: 'bottom_stamp' },
        ],
        outputPath: splitOut,
      },
      opts
    );
    assert.equal(splitRes.ok, true, splitRes.ok === false ? splitRes.error : '');

    // Verify 1080x1920 resolution and ~3s duration via ffprobe
    const probeSplit = await execFileText(FFPROBE, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json', '-i', splitOut,
    ]);
    assert.equal(probeSplit.ok, true);
    const splitInfo = JSON.parse(probeSplit.stdout);
    assert.equal(splitInfo.streams[0].width, 1080);
    assert.equal(splitInfo.streams[0].height, 1920);
    assert.ok(Number(splitInfo.format.duration) >= 2.8);

    // Verify pixel at (540, 1440) (75% Y) is sepia (#2D2218: R>B) at t=0.5s and frost blue (#1B2A38: B>R) at t=2.5s
    const readPixelRgb = async (tSec: number) => {
      const raw = path.join(tmp, `px_${tSec}.raw`);
      const r = await execFileText(FFMPEG, [
        '-hide_banner', '-y', '-ss', String(tSec), '-i', splitOut,
        '-frames:v', '1', '-vf', 'crop=2:2:540:1440', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw,
      ]);
      assert.equal(r.ok, true, r.stderr);
      const buf = fs.readFileSync(raw);
      return [buf[0], buf[1], buf[2]];
    };
    const rgbEarly = await readPixelRgb(0.5);
    const rgbLate = await readPixelRgb(2.5);
    assert.ok(rgbEarly[0] > rgbEarly[2], `Expected warm sepia at t=0.5s, got RGB ${rgbEarly}`);
    assert.ok(rgbLate[2] > rgbLate[0], `Expected frost blue at t=2.5s (100% top), got RGB ${rgbLate}`);

    // 3. Multi-audio with 2 alternating voices (one synthesized via hook), 2 music tracks, SFX, and silence [2.0, 2.6]
    const mkTone = async (name: string, freq: number, dur: number) => {
      const p = path.join(tmp, name);
      const r = await execFileText(FFMPEG, [
        '-hide_banner', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${dur}`,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', p,
      ]);
      assert.equal(r.ok, true, r.stderr);
      return p;
    };
    const voiceA = await mkTone('voiceA.wav', 440, 0.7);
    const music1 = await mkTone('music1.wav', 220, 2.2);
    const music2 = await mkTone('music2.wav', 330, 1.0);
    const sfx1 = await mkTone('sfx1.wav', 880, 0.2);
    const sfxMuted = await mkTone('sfxMuted.wav', 1200, 0.2);

    let ttsCalledWith = '';
    const audioOut = path.join(tmp, 'mix.wav');
    const mixRes = await renderMultiAudio(
      {
        totalDurationSec: 3.0,
        allowShortForTest: true,
        allowTtsSpend: true,
        voiceSegments: [
          { id: 'vA1', voiceId: 'clinical_en', startSec: 0.1, endSec: 0.8, audioPath: voiceA, gainDb: 0 },
          { id: 'vB1', voiceId: 'wire_en', startSec: 1.0, text: 'Not airborne.', gainDb: 0 },
        ],
        musicTracks: [
          { id: 'm1', audioPath: music1, startSec: 0, endSec: 2.0, gainDb: -6 },
          { id: 'm2', audioPath: music2, startSec: 2.6, endSec: 3.0, gainDb: -6 },
        ],
        silenceWindows: [{ startSec: 2.0, endSec: 2.6, muteMusic: true, muteSfx: true }],
        sfxEvents: [
          { id: 's1', audioPath: sfx1, atSec: 0.4, gainDb: -6 },
          { id: 's_muted', audioPath: sfxMuted, atSec: 2.2, gainDb: -2 }, // MUST be muted by silence window!
        ],
        outputPath: audioOut,
      },
      {
        ...opts,
        synthesizeTts: async ({ voiceId, text, outPath }) => {
          ttsCalledWith = `${voiceId}:${text}`;
          const r = await execFileText(FFMPEG, [
            '-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=0.6',
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', outPath,
          ]);
          assert.equal(r.ok, true, r.stderr);
        },
      }
    );
    assert.equal(mixRes.ok, true, mixRes.ok === false ? mixRes.error : '');
    assert.equal(ttsCalledWith, 'wire_en:Not airborne.');

    // Verify exact dead-stop silence covering [2.0, 2.6] even with sfxMuted scheduled at 2.2s
    const silCheck = await execFileText(FFMPEG, [
      '-hide_banner', '-i', audioOut, '-af', 'silencedetect=n=-50dB:d=0.45', '-f', 'null', '-',
    ]);
    assert.equal(silCheck.ok, true);
    const startMatch = silCheck.stderr.match(/silence_start:\s*([0-9.]+)/);
    const endMatch = silCheck.stderr.match(/silence_end:\s*([0-9.]+)/);
    assert.ok(startMatch && endMatch, `Expected silence in [2.0, 2.6], stderr:\n${silCheck.stderr}`);
    assert.ok(Number(startMatch[1]) <= 2.05, `silence_start too late: ${startMatch[1]}`);
    assert.ok(Number(endMatch[1]) >= 2.55, `silence_end too early: ${endMatch[1]}`);

    // 4. Mux rendered split-screen video + multi-audio WAV
    const finalOut = path.join(tmp, 'final.mp4');
    const muxRes = await muxSplitVideoAndAudio({ videoPath: splitOut, audioPath: audioOut, outputPath: finalOut }, opts);
    assert.equal(muxRes.ok, true, muxRes.ok === false ? muxRes.error : '');
    const probeFinal = await execFileText(FFPROBE, [
      '-v', 'error', '-show_entries', 'stream=codec_type,width,height,sample_rate,channels',
      '-of', 'json', '-i', finalOut,
    ]);
    assert.equal(probeFinal.ok, true);
    const finalStreams = JSON.parse(probeFinal.stdout).streams;
    const vStream = finalStreams.find((s: any) => s.codec_type === 'video');
    const aStream = finalStreams.find((s: any) => s.codec_type === 'audio');
    assert.equal(vStream.width, 1080);
    assert.equal(vStream.height, 1920);
    assert.equal(Number(aStream.sample_rate), 48000);
    assert.equal(Number(aStream.channels), 2);

    // Explicit invalid endSec must fail loudly instead of silently re-probing
    const badEnd = await renderMultiAudio(
      {
        totalDurationSec: 3.0,
        allowShortForTest: true,
        allowTtsSpend: true,
        voiceSegments: [{ id: 'bad', voiceId: 'v', startSec: 2.0, endSec: 1.0, audioPath: voiceA }],
        outputPath: path.join(tmp, 'bad.wav'),
      },
      opts
    );
    assert.equal(badEnd.ok, false);

    // Skeptic #2: invalid interval or missing allowTtsSpend MUST reject BEFORE calling synthesizeTts
    let paidCalls = 0;
    const synthSpy = async ({ outPath }: { voiceId: string; text: string; outPath: string }) => {
      paidCalls += 1;
      fs.copyFileSync(voiceA, outPath);
    };
    const badRangeBeforeTts = await renderMultiAudio(
      {
        totalDurationSec: 12.0,
        allowShortForTest: true,
        allowTtsSpend: true,
        voiceSegments: [{ id: 'badtts', voiceId: 'v', startSec: 10.0, endSec: 5.0, text: 'Should not synthesize' }],
        outputPath: path.join(tmp, 'badtts.wav'),
      },
      { ...opts, synthesizeTts: synthSpy }
    );
    assert.equal(badRangeBeforeTts.ok, false);
    assert.equal(paidCalls, 0);

    const noSpendApproval = await renderMultiAudio(
      {
        totalDurationSec: 3.0,
        allowShortForTest: true,
        voiceSegments: [{ id: 'nospend', voiceId: 'v', startSec: 0.1, text: 'Needs approval' }],
        outputPath: path.join(tmp, 'nospend.wav'),
      },
      { ...opts, synthesizeTts: synthSpy }
    );
    assert.equal(noSpendApproval.ok, false);
    assert.equal(paidCalls, 0);

    // Skeptic #1: playlist audio file rejected before FFmpeg runs
    const badAudioList = path.join(tmp, 'evil.ffconcat');
    fs.writeFileSync(badAudioList, 'ffconcat version 1.0\nfile /etc/passwd\n');
    const badAudioRes = await renderMultiAudio(
      {
        totalDurationSec: 2.0,
        allowShortForTest: true,
        voiceSegments: [{ id: 'pl', voiceId: 'v', startSec: 0, endSec: 1, audioPath: badAudioList }],
        outputPath: path.join(tmp, 'pl.wav'),
      },
      opts
    );
    assert.equal(badAudioRes.ok, false);

    // SFX with fadeOutSec and no maxDurationSec auto-probes and succeeds
    const sfxFade = await renderMultiAudio(
      {
        totalDurationSec: 1.0,
        allowShortForTest: true,
        voiceSegments: [],
        sfxEvents: [{ id: 'sf', audioPath: sfx1, atSec: 0.1, fadeOutSec: 0.05 }],
        outputPath: path.join(tmp, 'sfxfade.wav'),
      },
      opts
    );
    assert.equal(sfxFade.ok, true, sfxFade.ok === false ? sfxFade.error : '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
