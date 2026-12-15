import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { LiveDocs } from '../../server/docStore/liveDocs.ts';
import { blobOf, fixture, sampleDocs } from './liveDocsKit.ts';

type F = ReturnType<typeof fixture>;

function foreign(f: F): string[] {
  try {
    return fs.readdirSync(path.join(f.storeRoot, 'foreign'));
  } catch {
    return [];
  }
}

/** Two polls 11 s apart: a changed file settles (10 s) and is examined. */
function settle(f: F, live: LiveDocs) {
  live.runTwoSecondChecks();
  f.advance(11_000);
  live.runTwoSecondChecks();
}

function quarantineAlerts(live: LiveDocs) {
  return live.alerts().filter((a) => a.kind === 'tracked-file-quarantined');
}

test('first boot seeding: the tracked files as found at the first boot are silent (the old server\'s last write)', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  live.afterListen();
  settle(f, live);
  settle(f, live);
  assert.deepEqual(quarantineAlerts(live), []);
  assert.deepEqual(foreign(f), []);
  assert.ok(live.store!.knownMainBlobs().has(blobOf(f.trackedFile)));
  assert.ok(live.store!.knownMainBlobs().has(blobOf(f.mirrorFile)));
});

test('a tracked file equal to HEAD\'s (or origin/main\'s) blob is silent, recomputed when it is examined', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  live.bootSync();
  live.afterListen();
  settle(f, live);
  const docs = sampleDocs();
  docs[0].topic = 'restaurado desde HEAD';
  fs.writeFileSync(f.trackedFile, JSON.stringify(docs, null, 2));
  f.gitBlobs['HEAD:data/documentaries.json'] = blobOf(f.trackedFile);
  settle(f, live);
  fs.writeFileSync(f.mirrorFile, JSON.stringify(docs));
  f.gitBlobs['origin/main:docs/data/documentaries.json'] = blobOf(f.mirrorFile);
  settle(f, live);
  assert.deepEqual(quarantineAlerts(live), []);
  assert.deepEqual(foreign(f), []);
});

test('an unknown blob is quarantined once (copy in foreign/, alert, persisted), also across restarts; the file is never written', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  live.bootSync();
  live.afterListen();
  settle(f, live);
  const docs = sampleDocs();
  docs[1].topic = 'editado a mano en el archivo del repositorio';
  const text = JSON.stringify(docs, null, 2);
  fs.writeFileSync(f.trackedFile, text);
  const sha = blobOf(f.trackedFile);
  settle(f, live);
  assert.equal(quarantineAlerts(live).length, 1);
  assert.match(quarantineAlerts(live)[0].message, /Edición externa ignorada \(archivo del repositorio\): data\/documentaries\.json/);
  const copies = foreign(f).filter((n) => n.startsWith('repo-data-documentaries-json'));
  assert.equal(copies.length, 1);
  assert.equal(live.store!.isQuarantinedTrackedSha(sha), true);
  assert.equal(live.store!.peek('doc-b')?.topic, 'Paris', 'never made live');
  settle(f, live);
  settle(f, live);
  assert.equal(quarantineAlerts(live).length, 1, 'once');
  assert.equal(fs.readFileSync(f.trackedFile, 'utf8'), text, 'never written or restored');
  // A restart: the same content is not reported again.
  f.advance(60_000);
  const again = f.make();
  assert.equal(again.bootSync().outcome, 'on', 'a lone edit never makes the store look reverted');
  again.afterListen();
  settle(f, again);
  settle(f, again);
  assert.deepEqual(quarantineAlerts(again), []);
  assert.equal(foreign(f).filter((n) => n.startsWith('repo-data-documentaries-json')).length, 1);
  // A different unknown edit is reported.
  docs[1].topic = 'otra edición';
  fs.writeFileSync(f.trackedFile, JSON.stringify(docs, null, 2));
  settle(f, again);
  assert.equal(quarantineAlerts(again).length, 1);
});

test('the watchers run only in on', () => {
  const f = fixture();
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'legacy');
  live.afterListen();
  fs.writeFileSync(f.trackedFile, '[]');
  settle(f, live);
  assert.deepEqual(quarantineAlerts(live), []);
  assert.deepEqual(foreign(f), []);
});
