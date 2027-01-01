import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  isClipReviewMinorWarnOverrideEligible,
  isClipReviewValidFor,
  registerPovContemplativeRoutes,
  resolveContemplativeFfmpegBin,
  POV_CONTEMPLATIVE_QUEUE_CLIP_ID,
} from '../server/povContemplative';
import { sceneFileMark } from '../server/geminiProduction';
import { ShortLaneQueue } from '../server/shortLaneQueue';

const makeRecipeScenes = (hasPeopleOnScene?: number) =>
  Array.from({ length: 7 }, (_, i) => ({
    n: i + 1,
    hasPeople: hasPeopleOnScene === i + 1,
    image: `Opening image prompt ${i + 1}`,
    motion: `Slow contemplative motion ${i + 1}`,
  }));

const OK_GROUP_REVIEW_TEXT = [
  'IMAGENES_VISTAS: 1, 2, 3, 4, 5, 6, 7',
  'VEREDICTO: OK',
  'INCONSISTENTES: ninguna',
  'RESUMEN: Las 7 imágenes comparten luz, paleta y arquitectura de época consistentes.',
  'NOTAS: ninguna',
].join('\n');

const WARN_GROUP_REVIEW_TEXT = [
  'IMAGENES_VISTAS: 1, 2, 3, 4, 5, 6, 7',
  'VEREDICTO: WARN',
  'INCONSISTENTES: 4',
  'RESUMEN: La escena 4 tiene una luz algo más cálida que las escenas 1-3.',
  'NOTAS: revisar escena 4',
].join('\n');

test('auto-generates only missing opening images, runs Gemini group review, and animates on clean OK', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-ok-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });

  const docId = 'doc-pov-auto-ok';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  // Only images 1 and 2 exist; 3..7 are genuinely missing
  for (const n of [1, 2]) {
    fs.writeFileSync(path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, n));
  }

  const baseAt = 1798750000000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Havana 1715', scenes: makeRecipeScenes(), riskyFirst: false },
      groupReview: null,
    })
  );

  const calls: Array<{ kind: 'images' | 'scenes'; shotNums: number[]; approvedMarks: string[] }> = [];
  let geminiReviews = 0;
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=180x320:duration=10:rate=10',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      sampleMp4,
    ],
    { stdio: 'ignore' }
  );

  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async (_id, _prompt, _timeout, opts) => {
      geminiReviews += 1;
      assert.equal(opts?.attachPaths?.length, 7, 'group review must attach all 7 opening images');
      return { ok: true, response: OK_GROUP_REVIEW_TEXT };
    },
    runPovShots: async (spec) => {
      const isImg = spec.shots.every((s) => s.imageOnly === true);
      calls.push({
        kind: isImg ? 'images' : 'scenes',
        shotNums: spec.shots.map((s) => s.n),
        approvedMarks: spec.shots.map((s) => String(s.approvedImageMark || '')),
      });
      if (isImg) {
        for (const s of spec.shots) {
          fs.writeFileSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, s.n));
        }
      } else {
        for (const s of spec.shots) {
          fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
        }
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  // Candidate should be ready for auto-prep (no notReadyReason, lists missing 3..7)
  const cand = ctrl.inspectForQueueSync(docId);
  assert.ok(cand);
  assert.equal(cand!.notReadyReason, undefined);
  assert.deepEqual(cand!.needsAutoImages, [3, 4, 5, 6, 7]);

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, true, `expected clean completion, got: ${done.error}`);

  assert.equal(calls.length, 2, 'must run images phase then scenes phase');
  assert.equal(calls[0].kind, 'images');
  assert.deepEqual(calls[0].shotNums, [3, 4, 5, 6, 7], 'must generate ONLY missing opening images');
  assert.equal(geminiReviews, 1, 'must run Gemini group review once after images are ready');
  assert.equal(calls[1].kind, 'scenes');
  assert.deepEqual(calls[1].shotNums, [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(
    calls[1].approvedMarks.every((m) => m.length > 0),
    'every animated scene must receive its approvedImageMark from the clean group review'
  );
});

test('stops cleanly WITHOUT animating when auto group review returns WARN, and blocks future auto-retries', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-warn-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-docw-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });

  const docId = 'doc-pov-auto-warn';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  const baseAt = 1798750001000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Paris 1889', scenes: makeRecipeScenes(), riskyFirst: false },
      groupReview: null,
    })
  );

  let videoAnimCalls = 0;
  let geminiCalls = 0;
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };

  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 30' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => {
      geminiCalls += 1;
      return { ok: true, response: WARN_GROUP_REVIEW_TEXT };
    },
    runPovShots: async (spec) => {
      const isImg = spec.shots.every((s) => s.imageOnly === true);
      if (!isImg) videoAnimCalls += 1;
      for (const s of spec.shots) {
        fs.writeFileSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, s.n));
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, false, 'WARN group review must stop before animating');
  assert.match(String(done.error || ''), /warn/i);
  assert.equal(videoAnimCalls, 0, 'MUST NEVER animate when group review is WARN');
  assert.equal(geminiCalls, 1);

  // Subsequent inspection must block with notReadyReason (no infinite loop!)
  const candAfter = ctrl.inspectForQueueSync(docId);
  assert.ok(candAfter?.notReadyReason);
  assert.match(String(candAfter!.notReadyReason), /warn/i);

  // Re-launching against the exact same images must fail immediately without calling Gemini again
  const retry = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(retry.ok, false);
  assert.equal(geminiCalls, 1, 'must NOT re-run Gemini group review in a loop for already-warned images');
});

test('defers cleanly BEFORE generating images when pending scenes have people on FLOW', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-ppl-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-docp-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });

  const docId = 'doc-pov-auto-ppl';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const baseAt = 1798750002000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Rome 100 AD', scenes: makeRecipeScenes(3), riskyFirst: false },
      groupReview: null,
    })
  );

  let runCalls = 0;
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 31' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: true, response: OK_GROUP_REVIEW_TEXT }),
    runPovShots: async () => {
      runCalls += 1;
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const res = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(res.ok, false);
  assert.equal((res as any).deferred, true, 'must defer cleanly when FLOW is offered for people scenes');
  assert.equal(runCalls, 0, 'must NOT waste image generation on a disallowed lane');
});

test('marks existing approved images clean without regenerating', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-pre-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-autoimg-docpre-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-pre';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });
  const imageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    const f = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
    fs.writeFileSync(f, Buffer.alloc(64, n));
    imageMarks[String(n)] = sceneFileMark(f);
  }
  const baseAt = 1798750003000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Egypt', scenes: makeRecipeScenes(), riskyFirst: false },
      groupReview: {
        ok: true,
        verdict: 'ok',
        inconsistentScenes: [],
        imagesSeen: [1, 2, 3, 4, 5, 6, 7],
        recipeVersion: 1,
        imageMarks,
        at: baseAt + 500,
      },
    })
  );
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 32' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: false, error: 'should not be called' }),
    runPovShots: async () => ({ ok: true, files: {} }),
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });
  const cand = ctrl.inspectForQueueSync(docId);
  assert.ok(cand);
  assert.equal(cand!.notReadyReason, undefined);
  assert.equal(cand!.needsAutoImages, undefined);
  assert.equal(cand!.needsAutoGroupReview, undefined);
});

test('Skeptic R1 #1: re-animates scene 3 when its opening image was missing even if an old MP4 existed on disk', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-1-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-1-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r1-1';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );

  // All 7 valid MP4s already exist on disk, AND images 1,2,4,5,6,7 exist with matching animatedImageMarks, but image 3 is missing!
  const animatedImageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    fs.copyFileSync(sampleMp4, path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}.mp4`));
    if (n !== 3) {
      const f = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
      fs.writeFileSync(f, Buffer.alloc(64, n));
      animatedImageMarks[String(n)] = sceneFileMark(f);
    }
  }
  const baseAt = 1798750010000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Lisbon 1755', scenes: makeRecipeScenes(), riskyFirst: false },
      animatedImageMarks,
      groupReview: null,
    })
  );

  const animatedScenes: number[] = [];
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: true, response: OK_GROUP_REVIEW_TEXT }),
    runPovShots: async (spec) => {
      const isImg = spec.shots.every((s) => s.imageOnly === true);
      if (isImg) {
        for (const s of spec.shots) {
          fs.writeFileSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, 99));
        }
      } else {
        for (const s of spec.shots) {
          animatedScenes.push(s.n);
          // Stale Escena_03.mp4 must have been archived before re-animating
          assert.equal(fs.existsSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`)), false);
          fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
        }
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const cand = await ctrl.inspectForQueue(docId);
  assert.ok(cand);
  assert.equal(cand!.pendingCount, 1, 'scene 3 with missing opening image must count as pending re-animation');
  assert.deepEqual(cand!.needsAutoImages, [3]);

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, true, `expected ok, got: ${done.error}`);
  assert.deepEqual(animatedScenes, [3], 'MUST re-animate scene 3 from its newly approved opening image');
});

test('Skeptic R1 #2: when all 7 valid MP4s and 7 images exist without groupReview, runs review-only cleanly', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-2-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-2-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r1-2';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );
  const animatedImageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    fs.copyFileSync(sampleMp4, path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}.mp4`));
    const f = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
    fs.writeFileSync(f, Buffer.alloc(64, n));
    animatedImageMarks[String(n)] = sceneFileMark(f);
  }
  const baseAt = 1798750020000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Venice 1630', scenes: makeRecipeScenes(), riskyFirst: false },
      animatedImageMarks,
      groupReview: null,
    })
  );

  let runPovCalls = 0;
  let geminiCalls = 0;
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => {
      geminiCalls += 1;
      return { ok: true, response: OK_GROUP_REVIEW_TEXT };
    },
    runPovShots: async () => {
      runPovCalls += 1;
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const cand = await ctrl.inspectForQueue(docId);
  assert.ok(cand);
  assert.equal(cand!.pendingCount, 1, 'review-only candidate must expose pendingCount >= 1 for colaOrderRefill');
  assert.equal(cand!.needsAutoGroupReview, true, 'must flag needsAutoGroupReview so allScenesGenerated stays false');

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, true, `expected review-only ok, got: ${done.error}`);
  assert.equal(geminiCalls, 1);
  assert.equal(runPovCalls, 0, 'must NOT re-generate images or videos when all 7 already exist and match');
});

test('Skeptic R2 #3 & #4: partial failure persists succeeded animatedImageMarks and restores failed stale MP4', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r2-34-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r2-34-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r2-34';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );

  // All 7 images exist + clean groupReview, scenes 4..7 already match, scenes 1..3 have OLD animatedImageMarks (need re-animation)
  const imageMarks: Record<string, string> = {};
  const animatedImageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    const imgF = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
    fs.writeFileSync(imgF, Buffer.alloc(64, n));
    imageMarks[String(n)] = sceneFileMark(imgF);
    fs.copyFileSync(sampleMp4, path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}.mp4`));
    animatedImageMarks[String(n)] = n <= 3 ? `stale-old-mark-${n}` : imageMarks[String(n)];
  }
  const baseAt = 1798750050000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Athens 450 BC', scenes: makeRecipeScenes(), riskyFirst: false },
      animatedImageMarks,
      groupReview: {
        ok: true,
        verdict: 'ok',
        inconsistentScenes: [],
        imagesSeen: [1, 2, 3, 4, 5, 6, 7],
        recipeVersion: 1,
        imageMarks,
        at: baseAt + 500,
      },
    })
  );

  let attempt = 0;
  const animatedPerAttempt: number[][] = [];
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: true, response: OK_GROUP_REVIEW_TEXT }),
    runPovShots: async (spec) => {
      attempt += 1;
      animatedPerAttempt.push(spec.shots.map((s) => s.n));
      if (attempt === 1) {
        // Scenes 1 and 2 succeed; scene 3 fails!
        for (const s of spec.shots) {
          if (s.n <= 2) fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
        }
        return { ok: false, error: 'Escena 3 falló temporalmente.' };
      }
      for (const s of spec.shots) {
        fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  // First attempt: scenes 1 & 2 succeed, scene 3 fails
  const first = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(first.ok, true);
  const firstDone = await (first as any).waitCompletion;
  assert.equal(firstDone.ok, false);
  // Scene 3's original MP4 MUST have been restored!
  assert.equal(fs.existsSync(path.join(povMediaDir, 'Escena_03.mp4')), true, 'failed scene 3 must restore its original MP4');
  // Scenes 1 & 2 MUST have saved their new animatedImageMarks so retry ONLY animates scene 3!
  const second = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(second.ok, true);
  const secondDone = await (second as any).waitCompletion;
  assert.equal(secondDone.ok, true, `expected retry ok, got: ${secondDone.error}`);
  assert.deepEqual(animatedPerAttempt[0], [1, 2, 3]);
  assert.deepEqual(animatedPerAttempt[1], [3], 'retry MUST NOT re-animate already-succeeded scenes 1 & 2');
});

test('Skeptic R3 #1 & #2: legacy MP4 without animatedImageMarks stays pending after failed re-animation and original stays untouched in place', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r3-12-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r3-12-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r3-12';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );

  // Scenes 1..7 have old MP4s; scenes 1,2,4,5,6,7 have matching animatedImageMarks, scene 3 has NO animatedImageMarks & NO image
  const animatedImageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    fs.copyFileSync(sampleMp4, path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}.mp4`));
    if (n !== 3) {
      const f = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
      fs.writeFileSync(f, Buffer.alloc(64, n));
      animatedImageMarks[String(n)] = sceneFileMark(f);
    }
  }
  const baseAt = 1798750060000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Kyoto 1600', scenes: makeRecipeScenes(), riskyFirst: false },
      animatedImageMarks,
      groupReview: null,
    })
  );

  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: true, response: OK_GROUP_REVIEW_TEXT }),
    runPovShots: async (spec) => {
      const isImg = spec.shots.every((s) => s.imageOnly === true);
      if (isImg) {
        for (const s of spec.shots) {
          fs.writeFileSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, 77));
        }
        return { ok: true, files: {} };
      }
      // During Phase C staging, original Escena_03.mp4 MUST remain untouched in povMediaDir!
      assert.notEqual(spec.outDir, povMediaDir, 'Phase C replacement must render into isolated staging dir');
      assert.equal(fs.existsSync(path.join(povMediaDir, 'Escena_03.mp4')), true, 'original MP4 must stay untouched during staging');
      return { ok: false, error: 'Fallo simulado en Flow.' };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, false);
  // Original MP4 still intact AND next inspection MUST STILL see scene 3 as pending re-animation (NOT falsely approved!)
  assert.equal(fs.existsSync(path.join(povMediaDir, 'Escena_03.mp4')), true);
  const nextCand = await ctrl.inspectForQueue(docId);
  assert.ok(nextCand);
  assert.equal(nextCand!.pendingCount, 1, 'scene 3 MUST remain pending re-animation after failed Phase C even though groupReview is now ok');
});

test('Skeptic R1 #3: forwards vidsQuotaExhausted and manualFlowPeopleOverride to BOTH Phase A and Phase C', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-3-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-3-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r1-3';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const baseAt = 1798750030000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Madrid 1808', scenes: makeRecipeScenes(2), riskyFirst: false },
      groupReview: null,
    })
  );

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );

  const flagsSeen: Array<{ isImg: boolean; vidsQuotaExhausted?: boolean; manualFlowPeopleOverride?: boolean }> = [];
  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: true, response: OK_GROUP_REVIEW_TEXT }),
    runPovShots: async (spec) => {
      const isImg = spec.shots.every((s) => s.imageOnly === true);
      flagsSeen.push({
        isImg,
        vidsQuotaExhausted: spec.vidsQuotaExhausted,
        manualFlowPeopleOverride: spec.manualFlowPeopleOverride,
      });
      for (const s of spec.shots) {
        if (isImg) fs.writeFileSync(path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, s.n));
        else fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  const launch = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt, {
    vidsQuotaExhausted: true,
    manualFlowPeopleOverride: true,
  });
  assert.equal(launch.ok, true);
  const done = await (launch as any).waitCompletion;
  assert.equal(done.ok, true, `expected ok, got: ${done.error}`);
  assert.equal(flagsSeen.length, 2);
  assert.equal(flagsSeen[0].isImg, true);
  assert.equal(flagsSeen[0].vidsQuotaExhausted, true, 'Phase A must forward vidsQuotaExhausted');
  assert.equal(flagsSeen[0].manualFlowPeopleOverride, true, 'Phase A must forward manualFlowPeopleOverride');
  assert.equal(flagsSeen[1].isImg, false);
  assert.equal(flagsSeen[1].vidsQuotaExhausted, true);
  assert.equal(flagsSeen[1].manualFlowPeopleOverride, true);
});

test('Skeptic R1 #4 (integrated ShortLaneQueue): defers cleanly (0 attempts) while manual group review is running, then launches & reuses its OK', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-4-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-r1-4-doc-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });
  const docId = 'doc-pov-r1-4';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });
  for (let n = 1; n <= 7; n++) {
    fs.writeFileSync(path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`), Buffer.alloc(64, n));
  }
  const baseAt = 1798750040000;
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Toledo 1550', scenes: makeRecipeScenes(), riskyFirst: false },
      groupReview: null,
    })
  );

  const sampleMp4 = path.join(storeDir, 'sample_vertical_10s.mp4');
  execFileSync(
    resolveContemplativeFfmpegBin(),
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:duration=10:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4],
    { stdio: 'ignore' }
  );

  const postHandlers = new Map<string, any>();
  const fakeApp: any = {
    get: () => {},
    post: (route: string, fn: any) => postHandlers.set(route, fn),
    put: () => {},
    delete: () => {},
  };

  let releaseManualReview: () => void = () => {};
  const manualReviewGate = new Promise<void>((res) => {
    releaseManualReview = res;
  });
  let geminiCalls = 0;
  let animCalls = 0;

  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => docRoot,
    docNarrationOf: () => '',
    askGemini: async () => {
      geminiCalls += 1;
      await manualReviewGate;
      return { ok: true, response: OK_GROUP_REVIEW_TEXT };
    },
    runPovShots: async (spec) => {
      animCalls += 1;
      for (const s of spec.shots) {
        fs.copyFileSync(sampleMp4, path.join(spec.outDir, `Escena_${String(s.n).padStart(2, '0')}.mp4`));
      }
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
    ffmpegBin: () => resolveContemplativeFfmpegBin(),
  });

  // Start a manual review-group request in-flight
  const reviewHandler = postHandlers.get('/api/pov-contemplative/:docId/images/review-group');
  assert.ok(reviewHandler);
  const manualReviewDone = reviewHandler(
    { params: { docId }, body: {} },
    { status: () => ({ json: () => {} }), json: () => {} }
  );
  // Let manual review enter askGemini
  await new Promise((r) => setTimeout(r, 10));

  fs.writeFileSync(path.join(storeDir, 'enable'), '1');
  const q = new ShortLaneQueue({
    queueFile: path.join(storeDir, 'queue.json'),
    enableSwitchPath: path.join(storeDir, 'enable'),
    killSwitchPath: path.join(storeDir, 'kill'),
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    validateItem: (item) => {
      const povc = ctrl.inspectForQueueSync(item.docId);
      if (!povc) return { ok: false, reason: 'missing' };
      if (povc.notReadyReason && !povc.dirUnavailable) return { ok: false, reason: povc.notReadyReason };
      return { ok: true };
    },
    dispatchToLane: async (item, lane) => ctrl.launchScenesForQueue(item.docId, lane, item.baseAt) as any,
  });

  q.enqueue({
    id: 'cola-18-r1-4',
    docId,
    clipId: POV_CONTEMPLATIVE_QUEUE_CLIP_ID,
    pieceKind: 'pov_contemplative',
    label: '#18 POV Contemplativo',
    baseAt,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Test R1 #4',
    colaOrder: 18,
  });

  // Tick while manual review is still running -> MUST defer cleanly with 0 attempts!
  await q.tick();
  const during = q.status().items.find((i) => i.id === 'cola-18-r1-4')!;
  assert.equal(during.status, 'queued', 'must stay queued while manual group review is running');
  assert.equal(during.attempts, 0, 'must consume 0 attempts when deferred by in-flight manual group review');
  assert.equal(animCalls, 0);

  // Finish manual review with OK -> next tick launches and reuses its approval (0 extra Gemini calls!)
  releaseManualReview();
  await manualReviewDone;
  await q.tick();
  // Wait for async waitCompletion to settle
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(geminiCalls, 1, 'must reuse manual review result without calling Gemini twice');
  assert.equal(animCalls, 1, 'must animate once manual review finished with OK');
});

test('POV Contemplativo allowMinorWarn: strict ok stays default, requires reviewedBy, rejects bad/audio/text/stale, and persists audit trail', async () => {
  const baseParams = { videoMark: 'vm1', imageMark: 'im1', promptMark: 'pm1', recipeVersion: 1 };
  const cleanWarn = {
    n: 1,
    ok: false,
    verdict: 'warn' as const,
    hasVoice: false,
    hasMusic: false,
    hasExtraText: false,
    summary: 'Minor flicker on distant rope',
    videoMark: 'vm1',
    imageMark: 'im1',
    promptMark: 'pm1',
    recipeVersion: 1,
    at: 1000,
  };
  // Strict isClipReviewValidFor MUST stay false for warn
  assert.equal(isClipReviewValidFor(cleanWarn, baseParams), false);
  // Minor warn helper accepts ONLY clean warn with fresh marks
  assert.equal(isClipReviewMinorWarnOverrideEligible(cleanWarn, baseParams), true);
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, verdict: 'bad' }, baseParams), false, 'bad MUST NEVER pass');
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, hasVoice: true }, baseParams), false, 'hasVoice MUST NEVER pass');
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, hasMusic: true }, baseParams), false, 'hasMusic MUST NEVER pass');
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, hasExtraText: true }, baseParams), false, 'hasExtraText MUST NEVER pass');
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, videoMark: 'stale' }, baseParams), false, 'stale videoMark MUST NEVER pass');
  assert.equal(isClipReviewMinorWarnOverrideEligible({ ...cleanWarn, recipeVersion: 2 }, baseParams), false, 'stale recipeVersion MUST NEVER pass');

  // End-to-end route check on POST /api/pov-contemplative/:docId/render
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-warn-render-'));
  const docId = 'doc-warn-render';
  const docDir = path.join(tmp, 'doc');
  fs.mkdirSync(docDir, { recursive: true });
  const routes = new Map<string, (req: any, res: any) => Promise<void> | void>();
  const fakeApp = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
    put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
    delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
  };
  registerPovContemplativeRoutes(fakeApp, {
    storeDir: path.join(tmp, 'store'),
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35 Test' }),
    docFolderOf: () => docDir,
    askGemini: async (_d, prompt) => {
      if (/IMAGENES_VISTAS/i.test(prompt)) return { ok: true, response: OK_GROUP_REVIEW_TEXT };
      return { ok: true, response: 'VEREDICTO: WARN\nVOZ: NO\nMUSICA: NO\nTEXTO_EXTRA: NO\nRESUMEN: Detalle visual menor.' };
    },
    shortReview: { add: () => ({ ok: true, position: 1, already: false }), where: () => null } as any,
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }), where: () => null } as any,
    runPovShots: async () => ({ ok: true, files: {} }),
    stopPovShots: () => {},
    sceneSec: 2,
    minSceneSec: 1,
    crossfadeSec: 0.2,
  });
  const callRoute = async (method: 'GET' | 'POST' | 'PUT', routePath: string, body: any = {}) => {
    const fn = routes.get(`${method} ${routePath}`);
    assert.ok(fn, `route ${method} ${routePath} must exist`);
    let statusCode = 200;
    let payload: any = null;
    await fn(
      { params: { docId }, body, query: {} },
      { status(code: number) { statusCode = code; return this; }, json(obj: any) { payload = obj; return this; } }
    );
    return { statusCode, payload };
  };

  // Seed state.json + create 7 valid opening images & 7 short silent clips
  const povStateDir = path.join(tmp, 'store', 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: 1798750000000,
      recipe: {
        version: 1,
        updatedAt: 1798750000000,
        place: 'Havana, 1715',
        openingText: 'Havana, 1715',
        openingTextSec: 1.5,
        scenes: makeRecipeScenes(),
        riskyFirst: false,
      },
      groupReview: null,
      clipReviews: {},
      renders: [],
    })
  );
  const scenesDir = path.join(docDir, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(scenesDir, { recursive: true });
  const ffmpeg = resolveContemplativeFfmpegBin();
  const sampleMp4 = path.join(tmp, 'sample.mp4');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=360x640:d=2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sampleMp4], { stdio: 'ignore' });
  const sampleJpg = path.join(tmp, 'sample.jpg');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=360x640:d=0.1', '-frames:v', '1', sampleJpg], { stdio: 'ignore' });
  for (let n = 1; n <= 7; n++) {
    fs.copyFileSync(sampleJpg, path.join(scenesDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`));
    fs.copyFileSync(sampleMp4, path.join(scenesDir, `Escena_${String(n).padStart(2, '0')}.mp4`));
  }

  // Group review OK + clip review WARN (clean audio/text) on all 7 scenes
  const gr = await callRoute('POST', '/api/pov-contemplative/:docId/images/review-group');
  assert.equal(gr.statusCode, 200);
  const cr = await callRoute('POST', '/api/pov-contemplative/:docId/scenes/review');
  assert.equal(cr.statusCode, 200);

  // 1. Default render (without allowMinorWarn) MUST STILL reject with 409!
  const defRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {});
  assert.equal(defRender.statusCode, 409, 'default render MUST still reject warn scenes');

  // 2. allowMinorWarn without reviewedBy or with non-string reviewedBy ({}) MUST reject with 400! (Skeptic R1 #3)
  const noReviewer = await callRoute('POST', '/api/pov-contemplative/:docId/render', { allowMinorWarn: true });
  assert.equal(noReviewer.statusCode, 400, 'allowMinorWarn without reviewedBy MUST reject with 400');
  const objReviewer = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: {},
    approvedWarnScenes: [{ n: 1, videoMark: 'x' }],
  });
  assert.equal(objReviewer.statusCode, 400, 'non-string reviewedBy ({}) MUST reject with 400');

  // 3. allowMinorWarn with partial approvedWarnScenes (missing scene 7) or wrong videoMark MUST reject with 409! (Skeptic R1 #1)
  const savedBefore = JSON.parse(fs.readFileSync(path.join(povStateDir, 'state.json'), 'utf8'));
  const allApproved = Array.from({ length: 7 }, (_, i) => {
    const n = i + 1;
    const rev = savedBefore.clipReviews[String(n)];
    return { n, videoMark: rev.videoMark, reviewAt: rev.at };
  });
  const partialRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: 'Video Auditor',
    approvedWarnScenes: allApproved.slice(0, 5),
  });
  assert.equal(partialRender.statusCode, 409, 'unlisted warn scenes (6..7) MUST be rejected with 409');

  const wrongMarkRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: 'Video Auditor',
    approvedWarnScenes: allApproved.map((x) => (x.n === 1 ? { ...x, videoMark: 'stale-mark' } : x)),
  });
  assert.equal(wrongMarkRender.statusCode, 409, 'mismatched videoMark in approvedWarnScenes MUST be rejected with 409');

  // Skeptic R2 #1/#2: missing reviewAt -> 400; stale reviewAt with valid videoMark -> 409
  const missingReviewAtRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: 'Video Auditor',
    approvedWarnScenes: allApproved.map(({ n, videoMark }) => ({ n, videoMark })),
  });
  assert.equal(missingReviewAtRender.statusCode, 400, 'missing reviewAt MUST be rejected with 400');

  const staleReviewAtRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: 'Video Auditor',
    approvedWarnScenes: allApproved.map((x) => (x.n === 1 ? { ...x, reviewAt: x.reviewAt - 1 } : x)),
  });
  assert.equal(staleReviewAtRender.statusCode, 409, 'stale reviewAt with valid videoMark MUST be rejected with 409');

  // 4. allowMinorWarn with exact approvedWarnScenes + reviewedBy MUST succeed and persist minorWarnOverride on disk! (Skeptic R1 #4 + R2 #2)
  const okRender = await callRoute('POST', '/api/pov-contemplative/:docId/render', {
    allowMinorWarn: true,
    reviewedBy: 'Video Auditor',
    reviewNote: 'Revisadas las 7 escenas warn fotograma a fotograma sin fallos graves.',
    approvedWarnScenes: allApproved,
  });
  assert.equal(okRender.statusCode, 200, `expected 200, got ${okRender.statusCode}: ${JSON.stringify(okRender.payload)}`);
  const savedAfter = JSON.parse(fs.readFileSync(path.join(povStateDir, 'state.json'), 'utf8'));
  assert.equal(savedAfter.renders.length, 1, 'render metadata MUST be persisted in state.json');
  const persistedOverride = savedAfter.renders[0].minorWarnOverride;
  assert.equal(persistedOverride.reviewedBy, 'Video Auditor');
  assert.ok(Number(persistedOverride.at) > 0);
  assert.equal(persistedOverride.scenes.length, 7);
  assert.equal(persistedOverride.scenes[0].videoMark, allApproved[0].videoMark);
  assert.equal(persistedOverride.scenes[0].reviewAt, allApproved[0].reviewAt);
  fs.rmSync(tmp, { recursive: true, force: true });
});
