import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerPovContemplativeRoutes, POV_CONTEMPLATIVE_QUEUE_CLIP_ID } from '../server/povContemplative';
import { sceneFileMark } from '../server/geminiProduction';
import { ShortLaneQueue } from '../server/shortLaneQueue';

test('POV Contemplativo defers cleanly (0 attempts consumed) while folder is unavailable, and launches automatically once folder recovers', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-dir-guard-'));
  const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-doc-root-'));
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(docRoot, { recursive: true, force: true });
  });

  const docId = 'doc-test-pov-18';
  const povStateDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povStateDir, { recursive: true });

  // Prepare the 7 real JPGs inside docRoot/07_Viral_Clips/POV_Contemplativo
  const povMediaDir = path.join(docRoot, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(povMediaDir, { recursive: true });
  const imageMarks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    const f = path.join(povMediaDir, `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`);
    fs.writeFileSync(f, Buffer.alloc(64, n));
    imageMarks[String(n)] = sceneFileMark(f);
  }

  const baseAt = 1798731665139;
  const scenes = Array.from({ length: 7 }, (_, i) => ({
    n: i + 1,
    hasPeople: false,
    imagePrompt: `Scene ${i + 1} img`,
    videoPrompt: `Scene ${i + 1} vid`,
  }));
  fs.writeFileSync(
    path.join(povStateDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Havana 1715', scenes },
      groupReview: {
        ok: true,
        verdict: 'ok',
        inconsistentScenes: [],
        imagesSeen: [1, 2, 3, 4, 5, 6, 7],
        recipeVersion: 1,
        imageMarks,
        at: baseAt + 1000,
      },
    })
  );

  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  let folderAvailable = false;
  let launchedCount = 0;
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => (folderAvailable ? docRoot : ''),
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: false, error: 'noop' }),
    runPovShots: async () => {
      launchedCount += 1;
      await new Promise((r) => setTimeout(r, 200));
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
  });

  // 1) Folder unavailable -> dirUnavailable:true, NOT "Faltan imágenes iniciales"
  const syncCand = ctrl.inspectForQueueSync(docId);
  assert.ok(syncCand, 'candidate must exist');
  assert.equal(syncCand!.dirUnavailable, true);
  assert.doesNotMatch(String(syncCand!.notReadyReason || ''), /Faltan imágenes iniciales/i);

  const asyncCand = await ctrl.inspectForQueue(docId);
  assert.ok(asyncCand);
  assert.equal(asyncCand!.dirUnavailable, true);
  assert.doesNotMatch(String(asyncCand!.notReadyReason || ''), /Faltan imágenes iniciales/i);

  // 2) Integrated ShortLaneQueue test: 2 ticks with folder unavailable -> stays queued with 0 attempts (deferred:true)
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

  const enq = q.enqueue({
    id: 'cola-18-test',
    docId,
    clipId: POV_CONTEMPLATIVE_QUEUE_CLIP_ID,
    pieceKind: 'pov_contemplative',
    label: '#18 POV Contemplativo',
    baseAt,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Test POV #18',
    colaOrder: 18,
  });
  assert.equal(enq.ok, true);

  await q.tick();
  await q.tick();
  const itemBefore = q.status().items.find((i) => i.id === 'cola-18-test')!;
  assert.equal(itemBefore.status, 'queued', 'item MUST remain queued (deferred) while folder is unavailable');
  assert.equal(itemBefore.attempts, 0, 'deferred 409 MUST consume 0 attempts on FLOW');
  assert.equal(launchedCount, 0);

  // 3) Folder recovers -> next tick launches automatically!
  folderAvailable = true;
  await q.tick();
  await new Promise((r) => setTimeout(r, 40));
  const itemAfter = q.status().items.find((i) => i.id === 'cola-18-test')!;
  assert.notEqual(itemAfter.status, 'needs_attention', `recovered folder must not fail: ${itemAfter.lastError}`);
  assert.equal(launchedCount, 1, 'POV Contemplativo must launch automatically once folder becomes available');
});
