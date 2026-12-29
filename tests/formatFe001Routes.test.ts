import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileText } from '../server/childPriority';
import {
  computeMinFontSizeForCapH,
  deriveSubtitleCuesFromBeats,
  layoutToTopRatio,
  resolveSplitScreenFfmpegBin,
  wrapSubtitleText,
} from '../server/formatSplitScreen';
import {
  buildMultiAudioPlan,
  resolveMultiAudioFfprobeBin,
} from '../server/formatMultiAudio';
import { publishExclusiveOutputVersion, registerFormatFe001Routes } from '../server/formatFe001Routes';
import { makeTunnelAccessFilter, readCookieValue, tunnelKeyMatches } from '../server/tunnelAccessPaths';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';

const FFMPEG = resolveSplitScreenFfmpegBin();
const FFPROBE = resolveMultiAudioFfprobeBin();

test('subtitle helpers: layoutToTopRatio, wrapSubtitleText, deriveSubtitleCuesFromBeats', () => {
  assert.equal(layoutToTopRatio('FULL_TOP'), 1.0);
  assert.equal(layoutToTopRatio('FULL_FINAL'), 1.0);
  assert.equal(layoutToTopRatio('SPLIT_55_45'), 0.55);
  assert.equal(layoutToTopRatio('SPLIT_70_30'), 0.7);
  assert.equal(layoutToTopRatio('60/40'), 0.6);

  const wrapped = wrapSubtitleText('Two doctors faced a deadly 1910 plague over one cloth mask', 22, 2);
  assert.equal(wrapped.split('\n').length, 2);

  const cues = deriveSubtitleCuesFromBeats([
    {
      beat: 1,
      layout: 'FULL_TOP',
      voice: 'VOICE_A',
      line: 'Two doctors faced a deadly 1910 plague over one cloth mask',
      speechStart: 0.3,
      speechEnd: 5.3,
    },
    {
      beat: 2,
      layout: 'SPLIT_55_45',
      voice: 'VOICE_B',
      line: 'Official dispatch rejects the cotton gauze mask immediately',
      speechStart: 5.5,
      speechEnd: 9.5,
    },
  ]);
  assert.ok(cues.length >= 4);
  assert.equal(cues[0].speaker, 'VOICE_A');
  assert.equal(cues[0].yPct, 0.74);
  const voiceBCue = cues.find((c) => c.speaker === 'VOICE_B');
  assert.ok(voiceBCue);
  assert.equal(voiceBCue!.yPct, 0.81);
  // Check capH >= 2.6% H
  assert.ok(computeMinFontSizeForCapH(1920, 0.026) * 0.7 >= 1920 * 0.026);
});

test('multiAudio filterPreset radioTelegraph and loudnormTarget -1.5 dBFS TP', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-audio-'));
  try {
    const dummy = path.join(tmp, 'v.wav');
    fs.writeFileSync(dummy, 'x');
    const built = buildMultiAudioPlan(
      {
        totalDurationSec: 4,
        allowShortForTest: true,
        voiceSegments: [
          { id: 'b1', voiceId: 'VOICE_B', startSec: 0.1, endSec: 2.0, audioPath: dummy, gainDb: 0, filterPreset: 'radioTelegraph' },
        ],
        loudnormTarget: { i: -16, tp: -1.5, lra: 11 },
        outputPath: path.join(tmp, 'out.wav'),
      },
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] }
    );
    assert.equal(built.ok, true, built.ok === false ? built.error : '');
    if (built.ok) {
      assert.ok(built.plan.filterComplex.includes('highpass=f=420,lowpass=f=2700'));
      assert.ok(built.plan.filterComplex.includes('loudnorm=I=-16:TP=-1.5:LRA=11'));
    }

    const badLn = buildMultiAudioPlan(
      {
        totalDurationSec: 4,
        allowShortForTest: true,
        voiceSegments: [],
        loudnormTarget: { tp: 2 },
        outputPath: path.join(tmp, 'out.wav'),
      },
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] }
    );
    assert.equal(badLn.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FE-001 HTTP routes: 3-env auth, confinement, preview, TTS gate & real FFmpeg E2E with subtitles + v1/v2 non-overwrite', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-routes-'));
  try {
    const secret = 'fe001-tunnel-secret';
    const isDirectLocal = (req: any) => {
      if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
      const ra = String(req.socket?.remoteAddress || '');
      return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    };
    const authorize = (req: any) => {
      if (isDirectLocal(req)) return isOwnPageOrLocalTool(req, true);
      const provided = String(req.headers['x-huellas-access'] || req.query?.hk || readCookieValue(req, 'huellas_hk') || '').trim();
      return tunnelKeyMatches(provided, secret);
    };
    const globalFilter = makeTunnelAccessFilter({ expectedToken: () => secret, isDirectLocal });

    const routes = new Map<string, any>();
    const app = {
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
      put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
      delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
    };
    registerFormatFe001Routes(app, { dataDir, authorize, ffmpegBin: FFMPEG, ffprobeBin: FFPROBE });

    const call = async (key: string, req: any, useGlobal = false) => {
      let status = 200;
      let body: any = null;
      const res: any = {
        status(s: number) { status = s; return res; },
        json(b: any) { body = b; return res; },
        append() {},
      };
      const fullReq = {
        path: key.split(' ')[1],
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:4200' },
        query: {},
        params: {},
        body: {},
        ...req,
      };
      let nexted = !useGlobal;
      if (useGlobal) globalFilter(fullReq, res, () => { nexted = true; });
      if (nexted) await routes.get(key)(fullReq, res);
      return { status, body };
    };

    // Create synthetic run FE-TEST-v1
    const runDir = path.join(dataDir, 'format-explorer', 'runs', 'FE-TEST-v1');
    fs.mkdirSync(path.join(runDir, 'clips_top'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'clips_bottom'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'voices'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'audio'), { recursive: true });

    const mkVid = async (p: string, color: string) => {
      const r = await execFileText(FFMPEG, [
        '-hide_banner', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=540x960:r=15:d=2`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', p,
      ]);
      assert.equal(r.ok, true, r.stderr);
    };
    const mkWav = async (p: string, freq: number, dur: number) => {
      const r = await execFileText(FFMPEG, [
        '-hide_banner', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${dur}`,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', p,
      ]);
      assert.equal(r.ok, true, r.stderr);
    };

    await mkVid(path.join(runDir, 'clips_top', 'T1.mp4'), '#1B2A38');
    await mkVid(path.join(runDir, 'clips_bottom', 'B1.mp4'), '#2D2218');
    await mkWav(path.join(runDir, 'voices', 'b1.wav'), 440, 1.0);
    await mkWav(path.join(runDir, 'voices', 'b2.wav'), 560, 1.0);
    await mkWav(path.join(runDir, 'audio', 'track1.wav'), 220, 3.0);

    const timeline = {
      totalDurationSec: 3.0,
      silenceStart: 1.3,
      silenceEnd: 1.6,
      beats: [
        {
          beat: 1,
          layout: 'FULL_TOP',
          voice: 'VOICE_A',
          line: 'Harbin December nineteen ten plague arrives',
          topClipId: 'T1',
          bottomClipId: null,
          startSec: 0,
          endSec: 1.2,
          speechStart: 0.1,
          speechEnd: 1.1,
          labelTop: 'HARBIN · 1910',
        },
        {
          beat: 2,
          layout: 'SPLIT_55_45',
          voice: 'VOICE_B',
          line: 'Protocol rejected immediately no mask required',
          topClipId: 'T1',
          bottomClipId: 'B1',
          startSec: 1.2,
          endSec: 3.0,
          speechStart: 1.7,
          speechEnd: 2.7,
          labelTop: 'DR. WU · MASK',
          labelBottom: 'MESNY · REJECTED',
        },
      ],
    };
    fs.writeFileSync(path.join(runDir, 'timeline_v4.json'), JSON.stringify(timeline, null, 2));

    // Auth fail-closed checks (with and without global middleware)
    for (const useGlobal of [true, false]) {
      assert.equal(
        (await call('GET /api/format-explorer/runs/:runId/assets', {
          params: { runId: 'FE-TEST-v1' },
          socket: { remoteAddress: '203.0.113.10' },
          headers: {},
        }, useGlobal)).status,
        401
      );
      assert.equal(
        (await call('GET /api/format-explorer/runs/:runId/assets', {
          params: { runId: 'FE-TEST-v1' },
          socket: { remoteAddress: '203.0.113.10' },
          headers: { 'x-huellas-access': 'bad' },
        }, useGlobal)).status,
        401
      );
      assert.equal(
        (await call('GET /api/format-explorer/runs/:runId/assets', {
          params: { runId: 'FE-TEST-v1' },
          socket: { remoteAddress: '203.0.113.10' },
          headers: { 'x-huellas-access': secret },
        }, useGlobal)).status,
        200
      );
      assert.equal(
        (await call('GET /api/format-explorer/runs/:runId/assets', {
          params: { runId: 'FE-TEST-v1' },
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: 'localhost:4200', origin: 'https://evil.example' },
        }, useGlobal)).status,
        401
      );
    }

    // Confinement & bad runId checks
    assert.equal((await call('GET /api/format-explorer/runs/:runId/assets', { params: { runId: '../escape' } })).status, 400);

    // Skeptic 1 #1: symlinked output/ directory escaping runDir MUST be rejected with 403
    const symRunDir = path.join(dataDir, 'format-explorer', 'runs', 'FE-SYM-v1');
    const outsideDir = path.join(dataDir, 'outside-docs');
    fs.mkdirSync(symRunDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symRunDir, 'output'));
    assert.equal((await call('GET /api/format-explorer/runs/:runId/assets', { params: { runId: 'FE-SYM-v1' } })).status, 403);
    assert.equal((await call('POST /api/format-explorer/runs/:runId/render-fe001', { params: { runId: 'FE-SYM-v1' }, body: { timeline } })).status, 403);

    // Skeptic 1 #3: beat missing topClipId MUST be rejected with 400 (never shift subsequent clips out of sync)
    const missingTop = await call('POST /api/format-explorer/runs/:runId/render-fe001', {
      params: { runId: 'FE-TEST-v1' },
      body: {
        allowShortForTest: true,
        timeline: {
          totalDurationSec: 3,
          beats: [
            { beat: 1, layout: 'FULL_TOP', startSec: 0, endSec: 1.5, topClipId: 'T1', line: 'One' },
            { beat: 2, layout: 'FULL_TOP', startSec: 1.5, endSec: 3, topClipId: null, line: 'Two' },
          ],
        },
      },
    });
    assert.equal(missingTop.status, 400);

    // Skeptic 2 #1: sharedAssetsRunId shares clips ONLY, NEVER auto-borrows missing voices from shared run
    const newRunDir = path.join(dataDir, 'format-explorer', 'runs', 'FE-NEW-v1');
    fs.mkdirSync(newRunDir, { recursive: true });
    fs.writeFileSync(path.join(newRunDir, 'timeline_v4.json'), JSON.stringify(timeline, null, 2));
    const sharedAssets = await call('GET /api/format-explorer/runs/:runId/assets', {
      params: { runId: 'FE-NEW-v1' },
      query: { sharedAssetsRunId: 'FE-TEST-v1' },
    });
    assert.equal(sharedAssets.status, 200);
    assert.deepEqual(sharedAssets.body.topClips, ['T1.mp4']); // clips shared!
    assert.deepEqual(sharedAssets.body.voiceFiles, []); // voices NOT shared!
    assert.deepEqual(sharedAssets.body.musicFiles, []); // music NOT shared!
    const borrowBlocked = await call('POST /api/format-explorer/runs/:runId/render-fe001', {
      params: { runId: 'FE-NEW-v1' },
      body: { allowShortForTest: true, sharedAssetsRunId: 'FE-TEST-v1', allowTtsSpend: false },
    });
    assert.equal(borrowBlocked.status, 400); // requires own voices or explicit allowTtsSpend: true

    // Assets scan
    const assetsRes = await call('GET /api/format-explorer/runs/:runId/assets', { params: { runId: 'FE-TEST-v1' } });
    assert.equal(assetsRes.status, 200);
    assert.equal(assetsRes.body.timelineFile, 'timeline_v4.json');
    assert.equal(assetsRes.body.nextOutputFile, 'v1.mp4');
    assert.deepEqual(assetsRes.body.topClips, ['T1.mp4']);
    assert.deepEqual(assetsRes.body.bottomClips, ['B1.mp4']);

    // Subtitle preview (zero credits, zero FFmpeg)
    const prevRes = await call('POST /api/format-explorer/runs/:runId/render-subtitles-preview', {
      params: { runId: 'FE-TEST-v1' },
      body: {},
    });
    assert.equal(prevRes.status, 200);
    assert.ok(prevRes.body.subtitleCues.length >= 2);
    assert.equal(prevRes.body.dividerKeyframes[0].topRatio, 1);
    assert.equal(prevRes.body.dividerKeyframes[1].topRatio, 0.55);

    // Too-small subtitle fontSizePx rejected with 400
    const badSub = await call('POST /api/format-explorer/runs/:runId/render-fe001', {
      params: { runId: 'FE-TEST-v1' },
      body: {
        allowShortForTest: true,
        subtitleCues: [{ text: 'Too tiny', startSec: 0, endSec: 1, fontSizePx: 18 }],
      },
    });
    assert.equal(badSub.status, 400);

    // Real E2E render #1 -> output/v1.mp4
    const start1 = await call('POST /api/format-explorer/runs/:runId/render-fe001', {
      params: { runId: 'FE-TEST-v1' },
      body: { allowShortForTest: true, fps: 15, includeSubtitles: true, voiceBRadioFilter: true, normalizeLoudness: true },
    });
    assert.equal(start1.status, 202, JSON.stringify(start1.body));
    assert.equal(start1.body.job.outputFileName, 'v1.mp4');

    const waitDone = async () => {
      for (let i = 0; i < 120; i += 1) {
        const st = await call('GET /api/format-explorer/runs/:runId/render-status', { params: { runId: 'FE-TEST-v1' } });
        if (st.body.job.status === 'done' || st.body.job.status === 'error') return st.body.job;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('Render timed out');
    };
    const job1 = await waitDone();
    assert.equal(job1.status, 'done', job1.error || '');
    const v1Path = path.join(runDir, 'output', 'v1.mp4');
    assert.ok(fs.existsSync(v1Path));
    const v1Size = fs.statSync(v1Path).size;
    assert.ok(v1Size > 1000);

    const probe = await execFileText(FFPROBE, [
      '-v', 'error', '-show_entries', 'stream=codec_type,width,height,sample_rate,channels',
      '-of', 'json', '-i', v1Path,
    ]);
    assert.equal(probe.ok, true);
    const streams = JSON.parse(probe.stdout).streams;
    assert.equal(streams.find((s: any) => s.codec_type === 'video').width, 1080);
    assert.equal(streams.find((s: any) => s.codec_type === 'video').height, 1920);
    assert.equal(Number(streams.find((s: any) => s.codec_type === 'audio').sample_rate), 48000);

    // Real E2E render #2 -> output/v2.mp4 without overwriting v1.mp4!
    const start2 = await call('POST /api/format-explorer/runs/:runId/render-fe001', {
      params: { runId: 'FE-TEST-v1' },
      body: { allowShortForTest: true, fps: 15, includeSubtitles: true },
    });
    assert.equal(start2.status, 202, JSON.stringify(start2.body));
    assert.equal(start2.body.job.outputFileName, 'v2.mp4');
    const job2 = await waitDone();
    assert.equal(job2.status, 'done', job2.error || '');
    assert.ok(fs.existsSync(path.join(runDir, 'output', 'v2.mp4')));
    assert.equal(fs.statSync(v1Path).size, v1Size);

    // Skeptic 1 #2: deterministic exclusive publish (existing v2.mp4 is untouched, new file lands at v3.mp4)
    const v2Orig = fs.readFileSync(path.join(runDir, 'output', 'v2.mp4'));
    const tmpNew = path.join(runDir, 'output', '.tmp_excl_test.mp4');
    fs.writeFileSync(tmpNew, Buffer.from('NEW_V3_CONTENT'));
    const pub = publishExclusiveOutputVersion(tmpNew, runDir);
    assert.equal(pub.ok, true, pub.ok === false ? pub.error : '');
    if (pub.ok) {
      assert.equal(pub.fileName, 'v3.mp4');
      assert.equal(fs.readFileSync(pub.fullPath, 'utf8'), 'NEW_V3_CONTENT');
    }
    assert.ok(fs.readFileSync(path.join(runDir, 'output', 'v2.mp4')).equals(v2Orig));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
