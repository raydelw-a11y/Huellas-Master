import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerPovContemplativeRoutes } from '../server/povContemplative';

test('POV Contemplativo queue inspection never reports false missing images (1..7) when docFolderOf is transiently unavailable, and launchScenesForQueue returns retryable:true', async (t) => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-dir-guard-'));
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  const docId = 'doc-test-pov-18';
  const povDir = path.join(storeDir, 'pov-contemplative', docId);
  fs.mkdirSync(povDir, { recursive: true });
  const baseAt = 1798731665139;
  const scenes = Array.from({ length: 7 }, (_, i) => ({
    n: i + 1,
    hasPeople: i === 2,
    imagePrompt: `Scene ${i + 1} img`,
    videoPrompt: `Scene ${i + 1} vid`,
  }));
  fs.writeFileSync(
    path.join(povDir, 'state.json'),
    JSON.stringify({
      docId,
      updatedAt: baseAt,
      recipe: { version: 1, updatedAt: baseAt, place: 'Havana 1715', scenes },
    })
  );

  const fakeApp: any = { get: () => {}, post: () => {}, put: () => {}, delete: () => {} };
  let folderAvailable = false;
  const ctrl = registerPovContemplativeRoutes(fakeApp, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: docId, title: 'Video 35' }),
    docFolderOf: () => (folderAvailable ? storeDir : ''),
    docNarrationOf: () => '',
    askGemini: async () => ({ ok: false, error: 'noop' }),
    runPovShots: async () => ({ ok: false, error: 'noop' }),
    stopPovShots: () => {},
    shortReview: {} as any,
    viewerReview: {} as any,
  });

  // 1) Folder transiently unavailable -> dirUnavailable:true, NOT "Faltan imágenes iniciales"
  const syncCand = ctrl.inspectForQueueSync(docId);
  assert.ok(syncCand, 'candidate must exist');
  assert.equal(syncCand!.dirUnavailable, true);
  assert.doesNotMatch(String(syncCand!.notReadyReason || ''), /Faltan imágenes iniciales/i);

  const asyncCand = await ctrl.inspectForQueue(docId);
  assert.ok(asyncCand);
  assert.equal(asyncCand!.dirUnavailable, true);
  assert.doesNotMatch(String(asyncCand!.notReadyReason || ''), /Faltan imágenes iniciales/i);

  // 2) launchScenesForQueue when folder is unavailable (409) -> retryable:true (never permanently kills #18!)
  const launchRes = await ctrl.launchScenesForQueue(docId, 'FLOW', baseAt);
  assert.equal(launchRes.ok, false);
  assert.equal((launchRes as any).retryable, true, 'transient 409 missing folder MUST be retryable');
});
