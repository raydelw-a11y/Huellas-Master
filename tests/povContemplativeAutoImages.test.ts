import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { registerPovContemplativeRoutes, resolveContemplativeFfmpegBin } from '../server/povContemplative';
import { sceneFileMark } from '../server/geminiProduction';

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
