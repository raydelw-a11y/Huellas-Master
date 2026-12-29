import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerClipAvisoRoutes } from '../server/clipAvisoRoutes';
import { runClipAuditWorker } from '../server/clipAuditWorkerHost';
import type { EdgeMirrorReport } from '../server/clipAvisoCatalog';
import {
  buildSlidingWindowPairs,
  evaluateAudioV2Avisos,
  evaluateDupPairAvisos,
  evaluateEdgeMirrorAvisos,
  evaluateFrozenPeopleAvisos,
  evaluateMotionFaceAvisos,
  evaluateOcrAvisos,
  evaluatePromptHygieneAvisos,
  evaluateSceneTypePeopleAvisos,
  evaluateStillPanAvisos,
  type AudioV2Metrics,
  type FrozenPeopleStepTuple,
  type MotionFacePerson,
} from '../server/clipAvisoCatalog';
import {
  buildDaytimeCandleOneFramePrompt,
  parseDaytimeCandleOneFrameReview,
} from '../server/clipReviewTools';

function allAvisosNonBlocking(items: Array<{ severity: string; blocking: boolean }>) {
  for (const x of items) {
    assert.equal(x.severity, 'aviso');
    assert.equal(x.blocking, false);
  }
}

const baseAudio: AudioV2Metrics = {
  durSec: 8,
  rmsDb: -32,
  effRmsDb: -22,
  peakDb: -6,
  clipSamples: 0,
  subTiltDb: 10,
  subSustainedRatio: 0.2,
  maxPromDb: 13.7,
  maxPromHz: 1500,
  maxPromAt: 2.1,
  maxStreak18Sec: 0,
  tonal16Sec: 0,
  tonal20Sec: 0,
  shortBurstCount: 0,
  burstTimes: [],
  lowMaxPromDb: 12,
  lowMaxPromHz: 120,
  lowStreak16Sec: 0,
  lowTonal16Sec: 0,
  maxImpPromDb: 8,
  impulseCount: 2,
  periodicPairs: 0,
  impulseTimes: [],
  sighCount: 0,
  sighDurSec: 0,
  brDynDb: 8,
  speechModRatio: 0.1,
  spur3938Ratio: 0,
};

test('audio_v2 detects whistle #243 and ignores clean #243', () => {
  assert.deepEqual(evaluateAudioV2Avisos(baseAudio), []);
  const whistle = evaluateAudioV2Avisos({
    ...baseAudio,
    maxPromDb: 37.9,
    maxPromHz: 1500,
    maxStreak18Sec: 1.4,
    tonal20Sec: 1.8,
  });
  assert.equal(whistle.length, 1);
  assert.equal(whistle[0].code, 'whistle_sustained');
  assert.equal(whistle[0].level, 'strong');
  allAvisosNonBlocking(whistle);
});

test('still_pan full clip + final window #217/#235 and excludes static B-roll', () => {
  assert.deepEqual(
    evaluateStillPanAvisos(
      { n: 8, ne12: 0.005, maxBlk: 15.72, medMaxBlk: 12.1 },
      { n: 5, ne12: 0.0035, maxBlk: 8.17, medMaxBlk: 7.5 },
      { isStaticBroll: true }
    ),
    []
  );
  // #235: whole clip passes (0.0381/71.66) but final window flags (0.0175/20.61)
  const f235 = evaluateStillPanAvisos(
    { n: 8, ne12: 0.0381, maxBlk: 71.66, medMaxBlk: 50 },
    { n: 5, ne12: 0.0175, maxBlk: 28, medMaxBlk: 20.61 }
  );
  assert.equal(f235.length, 1);
  assert.equal(f235[0].code, 'final_window_still');
  allAvisosNonBlocking(f235);

  // #206 v4 clean motion (medMaxBlk=48.28)
  const clean206 = evaluateStillPanAvisos(
    { n: 8, ne12: 0.0814, maxBlk: 52.03, medMaxBlk: 40 },
    { n: 5, ne12: 0.025, maxBlk: 60, medMaxBlk: 48.28 }
  );
  assert.deepEqual(clean206, []);
});

test('dup_pair uses sliding window ±4 and soft/strong bands (#237/#240 vs #240 v2)', () => {
  const pairs = buildSlidingWindowPairs(
    [
      { clipNumber: 235, path: '/a/235.mp4' },
      { clipNumber: 237, path: '/a/237.mp4' },
      { clipNumber: 240, path: '/a/240.mp4' },
      { clipNumber: 245, path: '/a/245.mp4' },
    ],
    4
  );
  assert.deepEqual(
    pairs.map((p) => p.label),
    ['235-237', '237-240']
  );

  const hits = evaluateDupPairAvisos([
    { label: '150-151', clipA: 150, clipB: 151, pathA: '150.mp4', pathB: '151.mp4', distance: 0.21 },
    { label: '237-240', clipA: 237, clipB: 240, pathA: '237.mp4', pathB: '240.mp4', distance: 0.6173 },
    { label: '237-240-v2', clipA: 237, clipB: 240, pathA: '237.mp4', pathB: '240v2.mp4', distance: 0.8806 },
    { label: '100-110', clipA: 100, clipB: 110, pathA: '100.mp4', pathB: '110.mp4', distance: 0.1 }, // outside ±4
  ]);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].level, 'strong');
  assert.equal(hits[1].level, 'soft');
  allAvisosNonBlocking(hits);
});

test('ocr addenda cover #206 v3 duplicate/new lines, #176 contradiction, and #206/#216/#240 blank doc', () => {
  const res = evaluateOcrAvisos(
    {
      status: 'OK',
      totalF0Chars: 18,
      frames: [
        { label: 'f0', boxes: [{ text: 'ROYAL PARDON', conf: 0.9 }, { text: 'Enemies of the Crown', conf: 0.9 }] },
        {
          label: 'mid',
          boxes: [
            { text: 'ROYAL PARDON', conf: 0.9 },
            { text: 'ROYAL PARDON', conf: 0.88 },
            { text: 'Additional Royal Decree', conf: 0.85 },
          ],
        },
      ],
    },
    { narration: 'The governor offered a full pardon to every pirate.' }
  );
  const codes = res.map((x) => x.code);
  assert.ok(codes.includes('duplicate_line_growth'));
  assert.ok(codes.includes('new_line_appeared'));
  assert.ok(codes.includes('narration_text_contradiction'));
  allAvisosNonBlocking(res);

  const blank = evaluateOcrAvisos(
    { status: 'OK', totalF0Chars: 0, frames: [] },
    { imagePrompt: 'Extreme close-up of a weathered parchment proclamation on a wooden desk' }
  );
  assert.equal(blank.length, 1);
  assert.equal(blank[0].code, 'blank_document_f0');
});

test('motion_face #218 v2 filters seated sailors and flags real treadmill & blink', () => {
  const basePerson: MotionFacePerson = {
    seenSec: 4.0,
    legSteps: 14,
    medBodyH: 0.34,
    legMotionPerSec: 0.08,
    ankleMotionPerSec: 0.07,
    stepRatePerSec: 0.9,
    bgShiftPerSec: 0.005,
    bgZoomOverTrack: 0.01,
    effectiveAdvancePerSec: 0.01,
    legToAdvWorldRatio: 5.0,
  };
  const seatedSailor: MotionFacePerson = { ...basePerson, medBodyH: 0.22, ankleMotionPerSec: 0.03 };
  const repSeated = evaluateMotionFaceAvisos({
    blinkSummary: { maxBlinks: 3, maxIn1s: 1, maxBpm: 20 },
    treadmillSummary: { persons: [seatedSailor] },
  });
  assert.deepEqual(repSeated, []);

  // Skeptic counterexample: walking in place with subtle zoom (bgZoomOverTrack=0.020, bgShiftPerSec=0.005, no real advance) -> MUST STILL alert
  const subtleZoomTreadmill: MotionFacePerson = {
    ...basePerson,
    bgShiftPerSec: 0.005,
    bgZoomOverTrack: 0.02,
    effectiveAdvancePerSec: 0.008,
    scaleChangeRel: 0.06,
    legToAdvWorldRatio: 8.5,
  };
  const repSubtleZoom = evaluateMotionFaceAvisos({
    blinkSummary: { maxBlinks: 2, maxIn1s: 1, maxBpm: 15 },
    treadmillSummary: { persons: [subtleZoomTreadmill] },
  });
  assert.deepEqual(repSubtleZoom.map((x) => x.code), ['treadmill_walk']);

  // #249 v2 frontal walk with tracking camera (bgShiftPerSec=0.015, bgZoomOverTrack=0.023, scaleChangeRel=0.183, adv=0.019) -> 0 FP
  const frontalWalk249: MotionFacePerson = {
    ...basePerson,
    bgShiftPerSec: 0.014,
    bgZoomOverTrack: 0.023,
    effectiveAdvancePerSec: 0.019,
    scaleChangeRel: 0.183,
    legToAdvWorldRatio: 3.65,
  };
  assert.deepEqual(
    evaluateMotionFaceAvisos({
      blinkSummary: { maxBlinks: 2, maxIn1s: 1, maxBpm: 15 },
      treadmillSummary: { persons: [frontalWalk249] },
    }),
    []
  );

  // Real bad #142 v2 t1_diverse (scaleChangeRel=0.195, bgShiftPerSec=0.0064, bgZoomOverTrack=0.005, L/AW=3.5) -> STILL caught (3/3 TP)
  const bad142Diverse: MotionFacePerson = {
    ...basePerson,
    bgShiftPerSec: 0.0064,
    bgZoomOverTrack: 0.005,
    effectiveAdvancePerSec: 0.022,
    scaleChangeRel: 0.195,
    legToAdvWorldRatio: 3.5,
  };
  const repBad142 = evaluateMotionFaceAvisos({
    blinkSummary: { maxBlinks: 2, maxIn1s: 1, maxBpm: 15 },
    treadmillSummary: { persons: [bad142Diverse] },
  });
  assert.deepEqual(repBad142.map((x) => x.code), ['treadmill_walk']);

  const repBad = evaluateMotionFaceAvisos({
    blinkSummary: { maxBlinks: 9, maxIn1s: 3, maxBpm: 62 },
    treadmillSummary: { persons: [basePerson] },
  });
  assert.deepEqual(repBad.map((x) => x.code), ['excessive_blink', 'treadmill_walk']);
  allAvisosNonBlocking(repBad);
});

test('frozen_people (vision_audit.swift spec) flags V74/V35 statues and ignores natural motion, overlaps, and static B-roll', () => {
  const quietSteps: FrozenPeopleStepTuple[] = Array.from({ length: 30 }, (_, i) => [
    i,
    0.001,
    0.002,
    0.003,
    0.003,
    0.004,
    1.2,
    3.5,
    0.01,
  ]);
  const frozenReport = {
    fps: 5,
    persons: [
      { id: 1, seenSec: 6.0, medCx: 0.3, medCy: 0.5, medW: 0.2, medHeight: 0.5, jointMed: 0.0023, relPoseMed: 0.0044, stepData: quietSteps },
      { id: 2, seenSec: 6.0, medCx: 0.7, medCy: 0.5, medW: 0.2, medHeight: 0.48, jointMed: 0.0026, relPoseMed: 0.0039, stepData: quietSteps },
    ],
  };
  const hit = evaluateFrozenPeopleAvisos(frozenReport);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].code, 'frozen_people_statues');
  allAvisosNonBlocking(hit);

  // Static B-roll excluded
  assert.deepEqual(evaluateFrozenPeopleAvisos(frozenReport, { isStaticBroll: true }), []);

  // Overlapping duplicate box (IoU >= 0.35) collapses to 1 person -> no aviso
  assert.deepEqual(
    evaluateFrozenPeopleAvisos({
      fps: 5,
      persons: [
        frozenReport.persons[0],
        { ...frozenReport.persons[0], id: 2, medCx: 0.31 },
      ],
    }),
    []
  );

  // Natural subtle motion (V74 #15: streak >= 5s but jMed=0.0058, rMed=0.0086) -> no aviso
  assert.deepEqual(
    evaluateFrozenPeopleAvisos({
      fps: 5,
      persons: frozenReport.persons.map((p) => ({ ...p, jointMed: 0.0058, relPoseMed: 0.0086 })),
    }),
    []
  );
});

test('daytime candle 1-frame prompt & parser match vela-dia-spec.md and stay strictly AVISO', () => {
  const prompt = buildDaytimeCandleOneFramePrompt();
  assert.match(prompt, /VEREDICTO_LUZ:\s*OK \| VELA_DE_DIA/);
  assert.match(prompt, /franjas directas de sol/);

  const bad = parseDaytimeCandleOneFrameReview('Se ve vela encendida y ventana soleada.\nVEREDICTO_LUZ: VELA_DE_DIA — llama encendida junto a ventana brillante de día.');
  assert.equal(bad.verdict, 'vela_de_dia');
  assert.equal(bad.blocking, false);
  assert.match(bad.reason, /ventana brillante/);

  const nightOk = parseDaytimeCandleOneFrameReview('VEREDICTO_LUZ: OK — lámpara de aceite encendida con ventana azul oscuro de noche.');
  assert.equal(nightOk.verdict, 'ok');
  assert.equal(nightOk.blocking, false);

  const unk = parseDaytimeCandleOneFrameReview('Texto sin veredicto');
  assert.equal(unk.verdict, 'unknown');
  assert.equal(unk.blocking, false);
});

test('scene_type_people covers #104 mismatch, trailer low people ratio, and #267 appearance', () => {
  const res = evaluateSceneTypePeopleAvisos(
    {
      framesSampled: 3,
      shotPeopleRatio: 0.0,
      frames: [
        { timeSec: 1.2, humanUpperCount: 5, humanUpperMaxConf: 0.9, humanUpperMaxArea: 0.08, faceCount: 5, faceMaxConf: 0.9, faceMaxArea: 0.02 },
        { timeSec: 4.0, humanUpperCount: 4, humanUpperMaxConf: 0.9, humanUpperMaxArea: 0.08, faceCount: 4, faceMaxConf: 0.9, faceMaxArea: 0.02 },
        { timeSec: 6.8, humanUpperCount: 6, humanUpperMaxConf: 0.9, humanUpperMaxArea: 0.08, faceCount: 6, faceMaxConf: 0.9, faceMaxArea: 0.02 },
      ],
    },
    { sceneType: 'objetos', isTrailerOrDyk: true }
  );
  const codes = res.map((x) => x.code);
  assert.ok(codes.includes('unexpected_people_in_objects'));
  assert.ok(codes.includes('mid_clip_person_appearance'));
  assert.ok(codes.includes('short_low_people_ratio'));
  allAvisosNonBlocking(res);
});

test('edge_mirror flags symmetric lateral borders and passes clean clips', () => {
  assert.deepEqual(
    evaluateEdgeMirrorAvisos({
      flaggedFrames: 0,
      mirrorDetected: false,
      peak: { side: 'left', seamX: 30, seamPct: 6.3, stripWidthPx: 28, corrI: 0.2, corrGxAnti: 0.18, score: 0.181, bandsStrong: 0 },
    }),
    []
  );
  const hit = evaluateEdgeMirrorAvisos({
    flaggedFrames: 3,
    mirrorDetected: true,
    peakFrameTimeSec: 0.5,
    peak: { side: 'right', seamX: 430, seamPct: 89.6, stripWidthPx: 40, corrI: 0.98, corrGxAnti: 0.97, score: 0.962, bandsStrong: 3 },
  });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].code, 'lateral_mirror_padding');
  allAvisosNonBlocking(hit);
});

test('prompt_hygiene covers all Video Auditor rules without false positives on negated/diverse prompts', () => {
  const dirty = evaluatePromptHygieneAvisos({
    imagePrompt: 'Wide shot of five judges behind a blank parchment ledger, shot on Kodak Vision3 250D with flag in distance',
    videoPrompt: 'Iron shot flies, rain sheeting down while seagulls fly overhead as the judge opens the book, stands up from the chair, pulls rope, writes with a quill, cannon fire blasts, camera pulls back over the wooden scaffold. The two women watch.',
    narration: 'Anne Bonny and Mary Read waited in court.',
    expectedCharacterNames: ['Anne Bonny', 'Mary Read'],
  });
  const codes = new Set(dirty.map((x) => x.code));
  for (const expected of [
    'blank_document_ban',
    'quill_writing_risk',
    'unnamed_recurring_characters',
    'active_rope_scarf',
    'cloned_extras_risk',
    'film_border_keywords',
    'rain_waterfall_risk',
    'flying_iron_shot',
    'seagulls_audio_visual_risk',
    'book_physics_risk',
    'solid_clip_risk',
    'wood_pullback_risk',
    'cannon_muzzle_required',
    'distant_flag_crop_hint',
  ]) {
    assert.ok(codes.has(expected), `Missing prompt hygiene aviso: ${expected}`);
  }
  allAvisosNonBlocking(dirty);

  const clean = evaluatePromptHygieneAvisos({
    imagePrompt: 'Three distinct sailors with different ages, skin tones, beards, and clothing standing on a weathered deck with zero people behind them; handwritten ink proclamation on desk.',
    videoPrompt: 'Gentle push-in while cannon muzzles inside visible gunports recoil slightly.',
  });
  // Verify stateless PLURAL_PEOPLE_RE on repeated calls
  assert.deepEqual(clean, []);
  const repeated = evaluatePromptHygieneAvisos({ imagePrompt: 'Three judges in wigs.' });
  const repeated2 = evaluatePromptHygieneAvisos({ imagePrompt: 'Three judges in wigs.' });
  assert.equal(repeated.some((x) => x.code === 'cloned_extras_risk'), true);
  assert.equal(repeated2.some((x) => x.code === 'cloned_extras_risk'), true);
});

test('swift scripts copied into scripts/clip-audit are hardened with -nostdin and nullDevice (and no clone_extras_check)', () => {
  const dir = path.join(process.cwd(), 'scripts', 'clip-audit');
  assert.equal(fs.existsSync(path.join(dir, 'clone_extras_check.swift')), false);
  for (const f of ['ocr_check.swift', 'still_pan_check.swift', 'motion_face_check.swift', 'vision_audit.swift', 'scene_type_people.swift', 'dup_pair_check.swift']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.equal(src.includes('-nostdin'), true, `${f} missing -nostdin`);
    assert.equal(src.includes('standardInput = FileHandle.nullDevice'), true, `${f} missing nullDevice stdin`);
    assert.equal(src.includes('/Users/raydelsantana/'), false, `${f} still has hardcoded user path`);
  }
  const stillSrc = fs.readFileSync(path.join(dir, 'still_pan_check.swift'), 'utf8');
  assert.equal(stillSrc.includes('["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-i", video]'), true);
});

test('clipAvisoRoutes enforces local-only 403, returns prompt avisos 200, and guards local-avisos with 409 busy lock', async () => {
  type Handler = (req: any, res: any) => any;
  const routes = new Map<string, Handler>();
  const mockApp = {
    post(routePath: string, handler: Handler) {
      routes.set(routePath, handler);
    },
  } as any;

  const makeRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    return {
      out,
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(payload: any) {
        out.body = payload;
        return this;
      },
    };
  };

  let isLocal = false;
  let releaseFirst!: () => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((r) => {
    startedFirst = r;
  });
  let callCount = 0;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-aviso-route-'));
  const sampleVideo = path.join(tmpDir, 'sample.mp4');
  fs.writeFileSync(sampleVideo, 'fake');

  try {
    registerClipAvisoRoutes(mockApp, {
      isDirectLocalRequest: () => isLocal,
      ffmpegPath: () => 'ffmpeg',
      auditAttachRoots: [tmpDir],
      runLocalChecks: async () => {
        callCount += 1;
        if (callCount === 1) {
          startedFirst();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        return { blocking: false, severity: 'aviso', avisos: [], metrics: {}, skipped: [] };
      },
    });

    const promptHandler = routes.get('/api/clip-audit/prompt-avisos')!;
    const localHandler = routes.get('/api/clip-audit/local-avisos')!;
    assert.ok(promptHandler && localHandler);

    // 403 when non-local
    const r403p = makeRes();
    promptHandler({ body: { imagePrompt: 'blank page' } }, r403p);
    assert.equal(r403p.out.statusCode, 403);

    const r403l = makeRes();
    await localHandler({ body: { videoPath: sampleVideo } }, r403l);
    assert.equal(r403l.out.statusCode, 403);

    // 200 prompt-avisos when local
    isLocal = true;
    const rPrompt = makeRes();
    promptHandler({ body: { imagePrompt: 'Kodak Vision3 blank page' } }, rPrompt);
    assert.equal(rPrompt.out.statusCode, 200);
    assert.equal(rPrompt.out.body.ok, true);
    assert.equal(rPrompt.out.body.blocking, false);
    assert.equal(rPrompt.out.body.severity, 'aviso');
    assert.ok(rPrompt.out.body.avisos.some((a: any) => a.code === 'film_border_keywords'));

    // 409 busy lock while first local-avisos call is in flight, then 200 after release
    const r1 = makeRes();
    const p1 = localHandler({ body: { videoPath: sampleVideo } }, r1);
    await firstStarted;

    const rBusy = makeRes();
    await localHandler({ body: { videoPath: sampleVideo } }, rBusy);
    assert.equal(rBusy.out.statusCode, 409);
    assert.equal(rBusy.out.body.ok, false);
    assert.equal(rBusy.out.body.busy, true);

    releaseFirst();
    await p1;
    assert.equal(r1.out.statusCode, 200);
    assert.equal(r1.out.body.ok, true);
    assert.equal(r1.out.body.blocking, false);

    const r2 = makeRes();
    await localHandler({ body: { videoPath: sampleVideo } }, r2);
    assert.equal(r2.out.statusCode, 200);
    assert.equal(r2.out.body.ok, true);
    assert.equal(callCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audio_v2 runs inside isolated Worker and flags synthetic 1500 Hz whistle', async () => {
  const sr = 16000;
  const len = Math.floor(sr * 2.5);
  const pcm = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    // Sustained 1500 Hz tone + subtle low-amplitude broadband floor
    pcm[i] = 0.25 * Math.sin((2 * Math.PI * 1500 * i) / sr) + 0.002 * (((i * 1103515245 + 12345) & 0x7fff) / 0x7fff - 0.5);
  }
  const metrics = await runClipAuditWorker<AudioV2Metrics>(
    { kind: 'audio_v2', pcm },
    { transferList: [pcm.buffer], timeoutMs: 10_000 }
  );
  assert.ok(metrics);
  assert.equal(metrics.maxPromHz >= 1450 && metrics.maxPromHz <= 1550, true);
  const avisos = evaluateAudioV2Avisos(metrics);
  assert.equal(avisos.some((a) => a.code === 'whistle_sustained'), true);
  allAvisosNonBlocking(avisos);
});

test('edge_mirror runs inside isolated Worker and detects synthetic left reflection seam', async () => {
  const W = 480;
  const H = 270;
  const buf = new Uint8Array(W * H);
  const seamX = 40;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // High-contrast vertical stripes + horizontal wave for strong anti-symmetric Gx
      buf[y * W + x] = Math.round(128 + 90 * Math.sin(x * 0.45 + y * 0.05) + 25 * Math.cos(x * 1.1));
    }
    // Mirror columns [seamX .. 2*seamX-1] into [0 .. seamX-1] around even seam between seamX-1 and seamX
    for (let d = 1; d <= seamX; d++) {
      buf[y * W + (seamX - d)] = buf[y * W + (seamX + d - 1)];
    }
  }
  const rep = await runClipAuditWorker<EdgeMirrorReport>(
    { kind: 'edge_mirror', buf, file: 'synth.mp4', fps: 4, thresholdScore: 0.55 },
    { transferList: [buf.buffer], timeoutMs: 10_000 }
  );
  assert.ok(rep);
  assert.equal(rep.mirrorDetected, true);
  assert.equal(rep.peak?.side, 'left');
});

test('runClipAuditWorker enforces hard timeout on hanging worker and strict 1-at-a-time serialization', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-worker-test-'));
  const hangWorker = path.join(tmpDir, 'hang.mjs');
  const slowWorker = path.join(tmpDir, 'slow.mjs');
  fs.writeFileSync(hangWorker, 'while (true) {}\n');
  fs.writeFileSync(
    slowWorker,
    [
      "import { parentPort } from 'node:worker_threads';",
      'const start = Date.now();',
      'setTimeout(() => { parentPort.postMessage({ ok: true, result: { start, end: Date.now() } }); }, 60);',
      '',
    ].join('\n')
  );

  try {
    const t0 = Date.now();
    const timedOut = await runClipAuditWorker({ kind: 'hang' }, { workerPath: hangWorker, timeoutMs: 150 });
    const elapsed = Date.now() - t0;
    assert.equal(timedOut, null);
    assert.equal(elapsed < 2000, true, `timeout took too long: ${elapsed}ms`);

    const [a, b] = await Promise.all([
      runClipAuditWorker<{ start: number; end: number }>({ kind: 'slow' }, { workerPath: slowWorker, timeoutMs: 5000 }),
      runClipAuditWorker<{ start: number; end: number }>({ kind: 'slow' }, { workerPath: slowWorker, timeoutMs: 5000 }),
    ]);
    assert.ok(a && b);
    const ordered = [a, b].sort((x, y) => x.start - y.start);
    assert.equal(
      ordered[1].start >= ordered[0].end - 2,
      true,
      `workers overlapped: first=${ordered[0].start}..${ordered[0].end}, second=${ordered[1].start}..${ordered[1].end}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
