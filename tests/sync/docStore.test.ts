import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { setSha256Hex, canonicalJson } from '../../src/sync/core/canonical.ts';
import { DocStore, BASE, SeedRefusedError, checkSeed, stripForStore, type CommitCtx } from '../../server/docStore/store.ts';
import { TrackedFileWatcher, gitBlobSha, buildProjectionText, prettyDocJson } from '../../server/docStore/projection.ts';
import { classifyUserAgent, transportOf, originFromCtx, buildRequestCtx } from '../../server/docStore/origin.ts';
import { DocTombstones } from '../../server/docTombstones.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const T0 = Date.parse('2026-12-11T10:00:00.000Z');

function seedDocs() {
  return [
    {
      id: 'doc-a',
      title: 'Video A',
      topic: 'Roma',
      updatedAt: '2026-12-10T10:00:00.000Z',
      promptConfig: { TEMA_VIDEO: 'Roma', PRODUCTION_LOCKED: 'NO' },
      clips: [
        { id: 'clip-1-a', clipNumber: 1, videoPrompt: 'Clip 1: a' },
        { id: 'clip-2-a', clipNumber: 2, videoPrompt: 'Clip 2: b' },
      ],
      rawClipsText: 'HEADER\n\nImage 01: a\n\nClip 01: a\n',
    },
    {
      id: 'doc-b',
      title: 'Video B',
      topic: 'Paris',
      updatedAt: '2026-12-09T10:00:00.000Z',
      promptConfig: { TEMA_VIDEO: 'Paris' },
      clips: [{ id: 'clip-1-b', clipNumber: 1, videoPrompt: 'Clip 1: p' }],
    },
    {
      id: 'doc-c',
      title: 'Video C',
      topic: 'Lima',
      updatedAt: '2026-12-08T10:00:00.000Z',
      promptConfig: {},
      clips: [],
    },
  ];
}

function setup(opts: { seed?: any[]; backupList?: any[] | null; legacyRevision?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  const foreignDir = path.join(root, 'foreign');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  const seed = opts.seed ?? seedDocs();
  fs.writeFileSync(trackedPath, JSON.stringify(seed, null, 2));
  const clock = { t: T0 };
  const notSaved: any[] = [];
  const backups: string[] = [];
  const logs: string[] = [];
  const make = (extra: Record<string, unknown> = {}) =>
    new DocStore({
      storeDir,
      projectionPath,
      foreignDir,
      now: () => clock.t,
      log: (m) => logs.push(m),
      notSaved: (e) => {
        notSaved.push(e);
      },
      backup: (label) => backups.push(label),
      timers: false,
      checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
      externalSettleMs: 10_000,
      ...extra,
    });
  const seedSource = {
    readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'),
    newestBackupList: () => opts.backupList ?? null,
    legacyRevision: opts.legacyRevision ?? T0 - 5000,
    mainBlobShas: ['abc123'],
  };
  return { root, storeDir, projectionPath, trackedPath, foreignDir, clock, notSaved, backups, logs, make, seedSource };
}

const tabCtx: CommitCtx = { origin: { kind: 'tab', actor: 'tab' } };
const agentCtx: CommitCtx = { origin: { kind: 'agent', actor: 'agent:test' } };

test('first boot: named backup, revs assigned, no data rewritten, meta written last, markers journaled', () => {
  const env = setup();
  const store = env.make();
  const report = store.boot(env.seedSource);
  assert.equal(report.firstBoot, true);
  assert.deepEqual(env.backups, ['primer-arranque-almacen']);
  assert.equal(report.docs, 3);
  assert.ok(store.seq >= T0, 'seq starts at max(now, legacy counter)');
  const revs = store.peekAll().map((d) => d.rev as number);
  assert.equal(new Set(revs).size, 3);
  for (const d of seedDocs()) {
    const stored = store.peek(d.id)!;
    assert.equal(canonicalJson(stripForStore(stored)), canonicalJson(d), `${d.id} stored unchanged`);
    assert.equal(typeof stored.rev, 'number');
  }
  assert.ok(fs.existsSync(path.join(env.storeDir, 'meta.json')));
  assert.deepEqual(store.getMeta()!.knownMainBlobs, ['abc123']);
  for (const d of seedDocs()) {
    const lines = store.journal.readDoc(d.id).lines;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].mark, 'migration:init');
  }
  // The projection exists, in today's format (2-space array), sorted by updatedAt desc, each doc with its rev.
  const proj = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  assert.deepEqual(proj.map((d: any) => d.id), ['doc-a', 'doc-b', 'doc-c']);
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), JSON.stringify(proj, null, 2));
  // The tracked file is never written by the store.
  assert.equal(fs.readFileSync(env.trackedPath, 'utf8'), JSON.stringify(seedDocs(), null, 2));
});

test('seed checks refuse a bad seed and do not create the live projection', () => {
  const dup = [...seedDocs(), seedDocs()[0]];
  assert.ok(!checkSeed(JSON.stringify(dup)).ok);
  assert.ok(!checkSeed('[\n<<<<<<< HEAD\n]').ok);
  const backup = [...seedDocs(), { id: 'doc-d', updatedAt: '2026-12-01T00:00:00.000Z' }];
  const r1 = checkSeed(JSON.stringify(seedDocs()), { backupList: backup });
  assert.ok(!r1.ok);
  assert.ok(r1.reasons.some((x) => x.includes('doc-d')));
  // A tombstoned backup id is fine.
  assert.ok(checkSeed(JSON.stringify(seedDocs()), { backupList: backup, isTombstoned: (id) => id === 'doc-d' }).ok);
  // A doc older than in the backup.
  const newer = seedDocs().map((d) => (d.id === 'doc-b' ? { ...d, updatedAt: '2026-12-11T00:00:00.000Z' } : d));
  assert.ok(!checkSeed(JSON.stringify(seedDocs()), { backupList: newer }).ok);

  const env = setup({ seed: dup });
  assert.throws(() => env.make().boot(env.seedSource), SeedRefusedError);
  assert.ok(!fs.existsSync(env.projectionPath));
  assert.ok(!fs.existsSync(path.join(env.storeDir, 'meta.json')));
});

test('commitLegacyList: only changed docs are journaled; writer updatedAt kept; _ keys and rev never stored', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const before = store.seq;
  const list = store.readClones();
  const a = list.find((d) => d.id === 'doc-a')!;
  a.topic = 'Roma antigua';
  a.updatedAt = '2026-12-11T09:59:00.000Z';
  (a as any)._notSaved = true;
  (a as any).rev = 1; // a body's rev is never stored
  const res = store.commitLegacyList(list, tabCtx);
  assert.deepEqual(res.changed.map((c) => c.docId), ['doc-a']);
  assert.equal(res.unchanged, 2);
  assert.equal(store.seq, before + 1);
  const stored = store.peek('doc-a')!;
  assert.equal(stored.topic, 'Roma antigua');
  assert.equal(stored.updatedAt, '2026-12-11T09:59:00.000Z');
  assert.equal(stored.rev, before + 1);
  assert.ok(!('_notSaved' in stored));
  // A byte-identical write bumps nothing.
  const again = store.commitLegacyList(store.readClones(), tabCtx);
  assert.equal(again.changed.length, 0);
  assert.equal(store.seq, before + 1);
  // Missing updatedAt → now.
  const l2 = store.readClones();
  const b = l2.find((d) => d.id === 'doc-b')!;
  delete (b as any).updatedAt;
  b.topic = 'Paris 2';
  store.commitLegacyList(l2, tabCtx);
  assert.equal(store.peek('doc-b')!.updatedAt, new Date(T0).toISOString());
  store.flushSync();
  const cp = JSON.parse(fs.readFileSync(store.checkpoints.fileFor('doc-a'), 'utf8'));
  assert.ok(!('_notSaved' in cp.doc));
  assert.equal(cp.rev, before + 1);
  // Docs missing from the list are never deleted.
  store.commitLegacyList([store.readClones()[0]], tabCtx);
  assert.equal(store.peekAll().length, 3);
});

test('R0: a stale whole-list writer leaves a concurrent change to another clip and another doc intact', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  // The slow route reads its copy (S:18641) …
  const stale = store.readClones();
  // … meanwhile another writer changes clip 1 of doc-a and the topic of doc-b.
  const fresh = store.readClones();
  fresh.find((d) => d.id === 'doc-a')!.clips = (fresh.find((d) => d.id === 'doc-a')!.clips as any[]).map((c) =>
    c.clipNumber === 1 ? { ...c, videoPrompt: 'Clip 1: newer elsewhere' } : c
  );
  fresh.find((d) => d.id === 'doc-b')!.topic = 'Paris newer';
  store.commitLegacyList(fresh, agentCtx);
  // … then the route writes its whole stale list with only clip 2 of doc-a changed (S:18958).
  const a = stale.find((d) => d.id === 'doc-a')!;
  a.clips = (a.clips as any[]).map((c) => (c.clipNumber === 2 ? { ...c, videoPrompt: 'Clip 2: route edit' } : c));
  assert.ok((a as any)[BASE], 'clones carry BASE');
  const res = store.commitLegacyList(stale, tabCtx);
  const docA = store.peek('doc-a') as any;
  assert.equal(docA.clips[0].videoPrompt, 'Clip 1: newer elsewhere');
  assert.equal(docA.clips[1].videoPrompt, 'Clip 2: route edit');
  assert.equal(store.peek('doc-b')!.topic, 'Paris newer');
  assert.deepEqual(res.wouldConflict, []);
});

test('crash replay: a journal line written without its checkpoint is replayed at the next boot', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  const list = s1.readClones();
  list.find((d) => d.id === 'doc-c')!.topic = 'Lima colonial';
  s1.commitLegacyList(list, tabCtx);
  // No flush: the checkpoint still has the old topic.
  const cp = JSON.parse(fs.readFileSync(s1.checkpoints.fileFor('doc-c'), 'utf8'));
  assert.equal(cp.doc.topic, 'Lima');
  env.clock.t += 1000;
  const s2 = env.make();
  const r = s2.boot(env.seedSource);
  assert.equal(r.firstBoot, false);
  assert.equal(s2.peek('doc-c')!.topic, 'Lima colonial');
  // seq never goes down and lands above now + 100000 (§2.1).
  assert.ok(s2.seq >= s1.seq);
  assert.ok(s2.seq >= env.clock.t + 100_000);
});

test('a torn last journal line is ignored and cut; a corrupt middle line makes only that doc unavailable', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const fileA = s1.journal.fileFor('doc-a', env.clock.t);
  fs.appendFileSync(fileA, '{"seq":99,"rev":99,"docId":"doc-a","ops":[{"p":["top');
  const fileB = s1.journal.fileFor('doc-b', env.clock.t);
  fs.appendFileSync(fileB, 'garbage\n{"seq":1,"rev":1,"docId":"doc-b","at":0,"origin":{"kind":"tab"},"ops":[]}\n');
  const s2 = env.make();
  const r = s2.boot(env.seedSource);
  assert.equal(r.tornTails, 1);
  assert.ok(fs.readFileSync(fileA, 'utf8').endsWith('\n'));
  assert.ok(s2.peek('doc-a'));
  assert.ok(!s2.peek('doc-b'));
  assert.ok(s2.isUnavailable('doc-b'));
  assert.ok(s2.peek('doc-c'));
});

test('per-doc fail-closed: an unreadable checkpoint falls back to .bak, then makes only that doc unavailable', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  // Two checkpoint writes so a .bak exists.
  const l = s1.readClones();
  l.find((d) => d.id === 'doc-a')!.topic = 'Roma 2';
  s1.commitLegacyList(l, tabCtx);
  s1.flushSync();
  const fileA = s1.checkpoints.fileFor('doc-a');
  fs.writeFileSync(fileA, '{broken');
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.peek('doc-a')!.topic, 'Roma 2', '.bak plus journal replay');
  // Both copies broken: unavailable, others work, its last good bytes stay in the projection.
  s2.flushSync();
  fs.writeFileSync(s2.checkpoints.fileFor('doc-a'), '{broken');
  fs.writeFileSync(`${s2.checkpoints.fileFor('doc-a')}.bak`, '{broken');
  const s3 = env.make();
  const r = s3.boot(env.seedSource);
  assert.deepEqual(r.unavailable.map((u) => u.docId), ['doc-a']);
  assert.ok(s3.peek('doc-b'));
  const proj = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  assert.equal(proj.find((d: any) => d.id === 'doc-a')?.topic, 'Roma 2', 'last good bytes kept');
  const res = s3.commitLegacyList(s3.readClones().concat([{ id: 'doc-a', topic: 'x' } as any]), tabCtx);
  assert.deepEqual(res.unavailable, ['doc-a']);
  assert.ok(env.notSaved.some((e) => e.reason === 'unavailable' && e.docId === 'doc-a'));
});

test('tombstones: a deleted doc is never resurrected; undelete brings it back above the tombstone', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  const stale = s1.readClones();
  assert.deepEqual(s1.deleteDoc('doc-b', tabCtx), { status: 'deleted', rev: s1.seq, tombstoneAdded: true });
  assert.ok(!s1.peek('doc-b'));
  const res = s1.commitLegacyList(stale, tabCtx);
  assert.deepEqual(res.tombstoned, ['doc-b']);
  assert.ok(!s1.peek('doc-b'));
  assert.ok(env.notSaved.some((e) => e.reason === 'deleted' && e.docId === 'doc-b'));
  assert.equal(s1.createDoc({ id: 'doc-b', title: 'again' }, tabCtx).status, 'deleted');
  s1.flushSync();
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(!s2.peek('doc-b'), 'still deleted after a restart');
  const deleteRev = s2.history('doc-b', { limit: 1 })[0].rev;
  // docAtRev before the delete rebuilds the full doc.
  const before = s2.docAtRev('doc-b', deleteRev - 1);
  assert.equal(before.doc?.topic, 'Paris');
  const u = s2.undeleteDoc('doc-b', tabCtx);
  assert.equal(u.status, 'applied');
  assert.ok(u.rev! > deleteRev);
  assert.equal(s2.peek('doc-b')!.topic, 'Paris');
  s2.flushSync();
  const s3 = env.make();
  s3.boot(env.seedSource);
  assert.equal(s3.peek('doc-b')!.topic, 'Paris');
});

test('docAtRev round trip and restore as a journaled commit', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const snapshots: Array<{ rev: number; doc: any }> = [{ rev: store.peek('doc-a')!.rev as number, doc: stripForStore(store.peek('doc-a')) }];
  const edits = [
    (d: any) => (d.topic = 'T1'),
    (d: any) => (d.clips = [...d.clips, { id: 'clip-3-x', clipNumber: 3, videoPrompt: 'Clip 3' }]),
    (d: any) => (d.promptConfig = { ...d.promptConfig, TEMA_VIDEO: 'T1', NEW: 'x' }),
    (d: any) => (d.rawClipsText = d.rawClipsText.replace('Image 01: a', 'Image 01: a2')),
    (d: any) => (d.clips = d.clips.filter((c: any) => c.clipNumber !== 1)),
  ];
  for (const edit of edits) {
    env.clock.t += 1000;
    const l = store.readClones();
    edit(l.find((d) => d.id === 'doc-a'));
    store.commitLegacyList(l, tabCtx);
    snapshots.push({ rev: store.peek('doc-a')!.rev as number, doc: stripForStore(store.peek('doc-a')) });
  }
  for (const s of snapshots) {
    const at = store.docAtRev('doc-a', s.rev);
    assert.ok(at.exact);
    assert.equal(canonicalJson(at.doc), canonicalJson(s.doc), `docAtRev ${s.rev}`);
  }
  // Restore only the topic of the first version.
  const dry = store.restore('doc-a', snapshots[0].rev, { paths: [['topic']], dryRun: true }, tabCtx);
  assert.equal(dry.ops.length, 1);
  assert.equal(store.peek('doc-a')!.topic, 'T1');
  const r = store.restore('doc-a', snapshots[0].rev, { paths: [['topic']] }, tabCtx);
  assert.equal(r.result?.status, 'applied');
  assert.equal(store.peek('doc-a')!.topic, 'Roma');
  assert.equal((store.peek('doc-a') as any).clips.length, 2, 'other paths untouched');
  const h = store.history('doc-a', { path: ['topic'], limit: 1 })[0];
  assert.equal(h.mark, 'restore');
  assert.equal(h.origin.kind, 'restore');
});

test('external edits of the live projection are quarantined and the projection rewritten; nothing is applied', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  assert.equal(store.checkExternalEdits(), 'ok', 'own write is silent');
  const text = fs.readFileSync(env.projectionPath, 'utf8');
  const edited = text.replace('"topic": "Roma"', '"topic": "Hand edit"');
  fs.writeFileSync(env.projectionPath, edited);
  assert.equal(store.checkExternalEdits(), 'settling');
  env.clock.t += 11_000;
  assert.equal(store.checkExternalEdits(), 'quarantined');
  assert.equal(store.peek('doc-a')!.topic, 'Roma', 'never applied');
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), text, 'rewritten');
  const kept = fs.readdirSync(env.foreignDir);
  assert.equal(kept.length, 1);
  assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(env.foreignDir, kept[0]))).toString().includes('Hand edit'));
});

test('a projection edited while the server was down is quarantined at boot and rewritten', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const good = fs.readFileSync(env.projectionPath, 'utf8');
  fs.writeFileSync(env.projectionPath, good.replace('"topic": "Paris"', '"topic": "Offline edit"'));
  const s2 = env.make();
  const r = s2.boot(env.seedSource);
  assert.equal(r.projection, 'quarantined');
  assert.equal(s2.peek('doc-b')!.topic, 'Paris');
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), good);
  assert.equal(fs.readdirSync(env.foreignDir).length, 1);
});

test('projection bytes equal JSON.stringify(list, null, 2)', () => {
  const docs = seedDocs();
  assert.equal(buildProjectionText(docs.map(prettyDocJson)), JSON.stringify(docs, null, 2));
  assert.equal(buildProjectionText([]), JSON.stringify([], null, 2));
});

test('tracked data file: silent for a known blob and for HEAD/origin, quarantined otherwise, never written', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-'));
  const file = path.join(root, 'documentaries.json');
  fs.writeFileSync(file, '[]');
  const clock = { t: T0 };
  const known = new Set<string>();
  const head: string[] = [];
  const quarantined: any[] = [];
  const w = new TrackedFileWatcher(file, {
    knownBlobs: () => known,
    gitBlobShas: () => head,
    quarantine: (q) => quarantined.push(q),
    now: () => clock.t,
    settleMs: 10_000,
  });
  // The file as found at boot is examined too (an edit made while the server was down): here a known blob.
  known.add(gitBlobSha('[]'));
  assert.equal(w.poll(), 'settling');
  clock.t += 11_000;
  assert.equal(w.poll(), 'git');
  assert.equal(w.poll(), 'unchanged');
  const touch = (text: string) => {
    fs.writeFileSync(file, text);
    const t = new Date(clock.t + Math.random() * 1000);
    fs.utimesSync(file, t, t);
  };
  // A blob the Mac pushed.
  touch('[{"id":"pushed"}]');
  known.add(gitBlobSha('[{"id":"pushed"}]'));
  assert.equal(w.poll(), 'settling');
  clock.t += 5_000;
  assert.equal(w.poll(), 'settling');
  clock.t += 6_000;
  assert.equal(w.poll(), 'git');
  // A git pull of a commit the store never saw: equals HEAD's blob.
  clock.t += 1000;
  touch('[{"id":"pulled"}]');
  head.push(gitBlobSha('[{"id":"pulled"}]'));
  w.poll();
  clock.t += 11_000;
  assert.equal(w.poll(), 'git');
  // A hand edit.
  clock.t += 1000;
  touch('[{"id":"hand"}]');
  w.poll();
  clock.t += 11_000;
  assert.equal(w.poll(), 'quarantined');
  assert.equal(quarantined.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '[{"id":"hand"}]', 'never written or restored');
});

test('leaf index: entries per path after commits and after a rebuild', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.buildIndex();
  const l = store.readClones();
  l.find((d) => d.id === 'doc-a')!.topic = 'X';
  store.commitLegacyList(l, { origin: { kind: 'tab', actor: 'tab', lin: 't1.1', lseq: 3 } });
  const e = store.index.entries('doc-a', ['topic']);
  assert.equal(e.length, 1);
  assert.equal(e[0].lin, 't1.1');
  assert.equal(e[0].lseq, 3);
  store.buildIndex();
  assert.equal(store.index.entries('doc-a', ['topic']).length, 1);
});

test('origin: user agents, transports and journal origins', () => {
  assert.equal(classifyUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit Chrome/131'), 'browser');
  assert.equal(classifyUserAgent('curl/8.4.0'), 'agent');
  assert.equal(classifyUserAgent('Mozilla/5.0 python-requests'), 'agent');
  assert.equal(classifyUserAgent(''), 'agent');
  assert.equal(transportOf({ headers: { 'cf-ray': 'x' }, socket: { remoteAddress: '127.0.0.1' } }), 'tunnel');
  assert.equal(transportOf({ headers: { host: 'abc.trycloudflare.com' } }), 'tunnel');
  assert.equal(transportOf({ headers: {}, socket: { remoteAddress: '::1' } }), 'local');
  assert.equal(transportOf({ headers: {}, socket: { remoteAddress: '192.168.1.20' } }), 'lan');
  const ctx = buildRequestCtx({
    method: 'PUT',
    originalUrl: '/api/documentaries/doc-a?x=1',
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/131' },
    socket: { remoteAddress: '127.0.0.1' },
    body: { _origin: { kind: 'tab' } },
  });
  assert.equal(originFromCtx(ctx).kind, 'tab');
  const agent = buildRequestCtx({ headers: { 'user-agent': 'Mozilla/5.0 Chrome' }, body: { _origin: { kind: 'agent', name: 'claude' } } });
  assert.equal(originFromCtx(agent).kind, 'agent', 'a body may say agent, never tab');
  assert.equal(originFromCtx({ actor: 'server:4k' }).kind, 'job');
  assert.equal(originFromCtx(undefined).kind, 'server');
});

test('a doc created after the last checkpoint and a reused tombstoned id', () => {
  const env = setup();
  const tomb = new DocTombstones(path.join(env.storeDir, 'tombstones.json'), path.join(env.storeDir, 'deleted'), { now: () => env.clock.t, log: () => {} });
  const s1 = env.make({ tombstones: tomb });
  s1.boot(env.seedSource);
  assert.equal(s1.createDoc({ id: 'doc-new', title: 'Nuevo', topic: 'Quito' }, tabCtx).status, 'applied');
  assert.equal(s1.createDoc({ id: 'doc-new', title: 'Otra vez' }, tabCtx).status, 'rejected');
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.peek('doc-new')!.topic, 'Quito', 'rebuilt from the journal (no checkpoint yet)');
});
