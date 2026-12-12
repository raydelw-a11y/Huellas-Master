/**
 * Regression tests for the second independent review (12/11/2026) of the store and compare mode.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { DocStore, type CommitCtx } from '../../server/docStore/store.ts';
import { ShadowComparer } from '../../server/docStore/shadow.ts';
import { startCompareMode } from '../../server/docStore/wiring.ts';
import { acquireOwnerLock } from '../../server/docStore/owner.ts';
import { currentRequestCtx, originFromCtx, originMiddleware } from '../../server/docStore/origin.ts';
import { TrackedFileWatcher, gitBlobSha } from '../../server/docStore/projection.ts';

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const RAW = 'HEADER\n\nImage 1: alpha\n\nClip 1: beta\n';

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { K: '1' }, clips: [{ id: 'c1', clipNumber: 1, videoPrompt: 'v1' }], rawClipsText: RAW },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-rv2-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs(), null, 2));
  const clock = { t: T0 };
  const notSaved: any[] = [];
  const baseOpts = () => ({
    storeDir,
    projectionPath,
    foreignDir: path.join(root, 'foreign'),
    now: () => clock.t,
    log: () => {},
    notSaved: (e: any) => notSaved.push(e),
    timers: false,
    checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
    ballastBytes: 64 * 1024,
  });
  const make = () => new DocStore(baseOpts() as any);
  const seedSource: any = { readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: T0 - 5000 };
  return { root, storeDir, projectionPath, clock, notSaved, make, seedSource, baseOpts };
}

const ctxA: CommitCtx = { origin: { kind: 'tab', actor: 'tab', deviceKey: 'dev-a' } };
const ctxB: CommitCtx = { origin: { kind: 'agent', actor: 'agent:x' } };

function edit(store: DocStore, id: string, fn: (d: any) => void, ctx: CommitCtx) {
  const l = store.readClones();
  fn(l.find((d) => d.id === id)!);
  return store.commitLegacyList(l, ctx);
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

test('#1 an owner-lock error is reported as itself, and compare mode only logs it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv2-owner-'));
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked, { mode: 0o500 });
  const storeDir = path.join(locked, 'doc-store');
  try {
    assert.throws(
      () => acquireOwnerLock({ storeDir, checkoutPath: '/c', isMain: true, storeVersion: 1, log: () => {} }),
      (e: any) => e?.code === 'EACCES'
    );
    const r = startCompareMode({
      mode: 'compare',
      isMainCheckout: true,
      checkoutPath: '/c',
      storeDir,
      realTombstones: { has: () => false },
      readLegacyList: () => seedDocs(),
      legacyRevision: 0,
      log: () => {},
      onExit: () => {},
    });
    assert.equal(r.shadow, null);
    assert.ok(r.error);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test('#2 undelete after a delete ingested from GitHub survives a crash before any checkpoint', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-b', (d) => (d.topic = 'Paris edited'), ctxA);
  s1.flushSync();
  const revBefore = s1.peek('doc-b')!.rev as number;
  s1.tombstones.add({ id: 'doc-b', title: 'B', by: 'github' }); // what ingestRemote does
  assert.equal(s1.undeleteDoc('doc-b', ctxA).status, 'applied');
  assert.equal(s1.peek('doc-b')!.topic, 'Paris edited');
  const marks = s1.journal.readDoc('doc-b').lines.map((l) => l.mark).filter(Boolean);
  assert.deepEqual(marks.slice(-2), ['delete', 'undelete']);
  const before = s1.docAtRev('doc-b', revBefore);
  assert.ok(before.exact);
  assert.equal(before.doc!.topic, 'Paris edited');
  // Crash: no flush. The next boot replays the undelete line, which holds every field.
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-b')!.topic, 'Paris edited');
  assert.equal(s2.peek('doc-b')!.title, 'B');
});

test('#3 #9 compare mode keeps nothing on disk; a killed shadow’s temp folder is removed at the next boot', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rv2-shadow-'));
  const stale = path.join(tmpRoot, 'huellas-docstore-shadow-999999');
  fs.mkdirSync(path.join(stale, 'doc-store'), { recursive: true });
  fs.writeFileSync(path.join(stale, 'doc-store', 'x.json'), '{}');
  const storeDir = path.join(tmpRoot, 'real-doc-store');
  const shadow = new ShadowComparer({ storeDir, realTombstones: { has: () => false }, log: () => {}, tmpRoot });
  shadow.boot(seedDocs(), 0);
  assert.ok(!fs.existsSync(stale));
  const origin = { kind: 'tab' as const, actor: 'tab' };
  for (let i = 0; i < 5; i++) {
    const l = seedDocs();
    l[0].rawClipsText = RAW.replace('alpha', `alpha ${i} ${'z'.repeat(6000)}`);
    assert.deepEqual(shadow.afterLegacyWrite(l, origin), []);
  }
  const own = path.join(tmpRoot, `huellas-docstore-shadow-${process.pid}`);
  assert.deepEqual(filesUnder(own), [], 'no checkpoint, journal, blob, projection or meta');
  assert.ok(
    filesUnder(storeDir).every((f) => /shadow\/compare-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)),
    'only the compare log in the real store folder'
  );
  shadow.dispose();
});

test('#5 a missing blob makes only its doc unavailable', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  edit(s1, 'doc-b', (d) => (d.topic = 'y'.repeat(6000)), ctxA); // above the checkpoint: replay needs the blob
  for (const f of filesUnder(path.join(env.storeDir, 'blobs'))) fs.unlinkSync(f);
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable.map((u) => u.docId), ['doc-b']);
  assert.equal(s2.peek('doc-a')!.topic, 'Roma');
  assert.equal(s2.peek('doc-c')!.topic, 'Lima');
});

test('#6 import-foreign --force: a line the file adds that current also has is replaced', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const fileMtime = env.clock.t;
  const file = JSON.parse(store.projectionText());
  file.find((d: any) => d.id === 'doc-a').rawClipsText = `${RAW}Image 2: from file\n`;
  env.clock.t += 60_000;
  edit(store, 'doc-a', (d) => (d.rawClipsText = `${RAW}Image 2: current\n`), ctxA);
  const proposal = store.proposeForeignImport(JSON.stringify(file, null, 2), { mtimeMs: fileMtime });
  assert.ok(proposal.items.some((i) => i.docId === 'doc-a' && i.direction === 'file-older'));
  const res = store.applyForeignImport(proposal, { paths: [['rawClipsText']], force: true }, ctxB);
  assert.equal(res['doc-a'].status, 'applied');
  assert.equal(store.peek('doc-a')!.rawClipsText, `${RAW}Image 2: from file\n`);
});

test('#7 work that runs after the reply is a background job, not the request', async () => {
  const app = express();
  app.use(express.json());
  app.use(originMiddleware);
  let later: any = null;
  let during: any = null;
  let done: () => void = () => {};
  const fired = new Promise<void>((r) => (done = r));
  app.put('/api/documentaries/:id', (_req, res) => {
    during = originFromCtx(currentRequestCtx());
    setTimeout(() => {
      later = originFromCtx(currentRequestCtx());
      done();
    }, 50);
    res.json({ ok: true });
  });
  const srv = await new Promise<any>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  try {
    const url = `http://127.0.0.1:${srv.address().port}/api/documentaries/doc-a`;
    await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Chrome/131' }, body: '{}' });
    await fired;
  } finally {
    srv.close();
  }
  assert.equal(during.kind, 'tab');
  assert.equal(later.kind, 'job');
  assert.equal(later.actor, 'server:after-reply');
  assert.equal(later.route, 'PUT /api/documentaries/doc-a');
});

test('#8 a key-order-only difference is reported once', () => {
  const shadow = new ShadowComparer({ storeDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv2-order-')), 'ds'), realTombstones: { has: () => false }, log: () => {} });
  const docs = [{ id: 'd1', title: 'T', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { A: '1', B: '2' } }];
  shadow.boot(docs, 0);
  const origin = { kind: 'tab' as const, actor: 'tab' };
  const reordered = [{ id: 'd1', title: 'T', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { B: '2', A: '1' } }];
  const first = shadow.afterLegacyWrite(reordered, origin);
  assert.equal(first.length, 1);
  assert.equal(first[0].detail, 'solo orden de claves o bytes');
  const next = [{ ...reordered[0], title: 'T2' }];
  assert.deepEqual(shadow.afterLegacyWrite(next, origin), []);
  shadow.dispose();
});

test('compare mode runs the three-way merge on the request’s base: a change a stale writer set back is store-would-keep', () => {
  const shadow = new ShadowComparer({ storeDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv2-3way-')), 'ds'), realTombstones: { has: () => false }, log: () => {} });
  shadow.boot(seedDocs(), 0);
  const origin = { kind: 'tab' as const, actor: 'tab' };
  const bases = shadow.baseSnapshot(); // request R reads
  const w2 = seedDocs();
  w2[0].topic = 'changed by another tab';
  assert.deepEqual(shadow.afterLegacyWrite(w2, { kind: 'agent', actor: 'agent' }), []);
  // R writes the whole list from its stale read, with its own change to the title.
  const r = seedDocs();
  r[0].title = 'R title';
  const diffs = shadow.afterLegacyWrite(r, origin, bases);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].kind, 'store-would-keep');
  assert.ok(diffs[0].paths!.includes('topic'));
  assert.equal(shadow.status().wouldKeep, 1);
  // Realigned to what legacy wrote: the same list again is clean.
  assert.deepEqual(shadow.afterLegacyWrite([{ ...r[0], promptConfig: { K: '2' } }, r[1], r[2]], origin), []);
  shadow.dispose();
});

test('#10 replay starts at the last undelete: values compacted before the delete do not matter', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.createDoc({ id: 'doc-n', title: 'N', topic: 't0' }, ctxA);
  for (const v of ['t1', 't2', 't3']) {
    env.clock.t += 60_000;
    edit(s1, 'doc-n', (d) => (d.topic = v), ctxA);
  }
  env.clock.t += 11 * 60_000;
  s1.flushCheckpoints();
  edit(s1, 'doc-n', (d) => (d.title = 'N2'), ctxB);
  s1.flushCheckpoints();
  assert.ok(s1.compact().dropped > 0);
  s1.deleteDoc('doc-n', ctxA);
  assert.equal(s1.undeleteDoc('doc-n', ctxA).status, 'applied');
  const s2 = env.make(); // crash before any checkpoint of the undeleted doc
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-n')!.topic, 't3');
});

test('#11 a deleted doc’s torn journal tail is repaired at boot, so a later undelete is readable', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.deleteDoc('doc-c', ctxA);
  s1.flushSync();
  const files = s1.journal.files('doc-c');
  const file = files[files.length - 1];
  fs.appendFileSync(file, '{"seq":1,"re');
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'));
  assert.equal(s2.undeleteDoc('doc-c', ctxA).status, 'applied');
  const s3 = env.make();
  const rep = s3.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s3.peek('doc-c')!.topic, 'Lima');
});

test('#12 #13 disk guard keeps the value right after a create; a line op is always journaled with its kind', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.checkDiskGuard({ freeBytes: 5 * 1024 ** 3, storeBytes: 1024 });
  store.createDoc({ id: 'doc-g', title: 'G', topic: `a${'x'.repeat(6000)}` }, ctxA);
  env.clock.t += 10_000;
  edit(store, 'doc-g', (d) => (d.topic = `b${'x'.repeat(6000)}`), ctxA);
  const op = store.journal.readDoc('doc-g').lines.at(-1)!.ops.find((o) => o.p[0] === 'topic')!;
  assert.equal(op.dropped, undefined);
  assert.ok(op.pv !== undefined);
  const r = store.commitDocOps('doc-a', [{ k: 'line', p: ['rawClipsText', { line: 'Image 1' }], pv: 'Image 1: alpha\n\n', nv: 'Image 1: x\n\n' }], ctxA);
  assert.equal(r.status, 'applied');
  const lineOp = store.journal.readDoc('doc-a').lines.at(-1)!.ops.find((o) => o.k === 'line')!;
  assert.equal(lineOp.lk, 'replace');
});

test('#14 the tracked-file watcher does not report again a sha quarantined in an earlier run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv2-tracked-'));
  const file = path.join(root, 'documentaries.json');
  fs.writeFileSync(file, '[{"id":"legacy-write"}]');
  const clock = { t: T0 };
  const quarantined: any[] = [];
  const seen = new Set([gitBlobSha('[{"id":"legacy-write"}]')]);
  const w = new TrackedFileWatcher(file, { knownBlobs: () => new Set(), gitBlobShas: () => [], quarantine: (q) => quarantined.push(q), alreadyQuarantined: (sha) => seen.has(sha), now: () => clock.t, settleMs: 10_000 });
  w.poll();
  clock.t += 11_000;
  assert.equal(w.poll(), 'quarantined');
  assert.equal(quarantined.length, 0);
});

test('#15 export-live to another path refuses while the legacy writer has unimported edits', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  DocStore.exportLive(env.baseOpts() as any);
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy[0].topic = 'saved while off';
  fs.writeFileSync(env.projectionPath, JSON.stringify(legacy, null, 2));
  DocStore.markLegacyWrite(env.storeDir, env.clock.t);
  assert.throws(() => DocStore.exportLive(env.baseOpts() as any, path.join(env.root, 'export.json')), /modo antiguo/);
});

test('#16 a first boot retires leftover blobs together with the journal they belong to', () => {
  const env = setup();
  fs.mkdirSync(path.join(env.storeDir, 'journal', 'doc-x'), { recursive: true });
  fs.writeFileSync(path.join(env.storeDir, 'journal', 'doc-x', '2026-12.jsonl'), '');
  fs.mkdirSync(path.join(env.storeDir, 'blobs', 'ab'), { recursive: true });
  fs.writeFileSync(path.join(env.storeDir, 'blobs', 'ab', `${'ab'.repeat(32)}.json.gz`), 'x');
  const store = env.make();
  const rep = store.boot(env.seedSource);
  assert.ok(rep.retiredDir);
  assert.ok(fs.existsSync(path.join(rep.retiredDir!, 'blobs', 'ab')));
  assert.ok(!fs.existsSync(path.join(env.storeDir, 'blobs', 'ab')));
});
