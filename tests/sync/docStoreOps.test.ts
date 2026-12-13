import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setSha256Hex, canonicalJson } from '../../src/sync/core/canonical.ts';
import { DocStore, StoreUnavailableError, stripForStore, type CommitCtx } from '../../server/docStore/store.ts';
import { setFsFaultInjector, enospcError } from '../../server/docStore/fsx.ts';
import { acquireOwnerLock, releaseOwnerLock, ownerFile, type OwnerProbes } from '../../server/docStore/owner.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { K: '1' }, clips: [{ id: 'c1', clipNumber: 1, videoPrompt: 'v1' }] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-ops-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  const foreignDir = path.join(root, 'foreign');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs(), null, 2));
  const clock = { t: T0 };
  const notSaved: any[] = [];
  const alerts: Array<{ kind: string; message: string }> = [];
  const baseOpts = () => ({
    storeDir,
    projectionPath,
    foreignDir,
    now: () => clock.t,
    log: () => {},
    notSaved: (e: any) => notSaved.push(e),
    onAlert: (kind: string, message: string) => alerts.push({ kind, message }),
    timers: false,
    checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
    ballastBytes: 64 * 1024,
  });
  const make = () => new DocStore(baseOpts() as any);
  const seedSource = { readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: T0 - 5000 };
  return { root, storeDir, projectionPath, foreignDir, clock, notSaved, alerts, make, seedSource, baseOpts };
}

const ctxA: CommitCtx = { origin: { kind: 'tab', actor: 'tab', deviceKey: 'dev-a' } };
const ctxB: CommitCtx = { origin: { kind: 'agent', actor: 'agent:x' } };

function editTopic(store: DocStore, id: string, topic: string, ctx: CommitCtx) {
  const l = store.readClones();
  l.find((d) => d.id === id)!.topic = topic;
  return store.commitLegacyList(l, ctx);
}

test('compaction: a closed burst keeps its first and last value, hashes stay exact, docAtRev reports the boundary', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const revBefore = store.peek('doc-a')!.rev as number;
  const big = (s: string) => `${s} ${'x'.repeat(5000)}`; // > 4 KB: blob values
  const revs: number[] = [];
  for (let i = 1; i <= 5; i++) {
    env.clock.t += 60_000;
    editTopic(store, 'doc-a', big(`T${i}`), ctxA);
    revs.push(store.peek('doc-a')!.rev as number);
  }
  const blobsBefore = store.blobs.list().length;
  // Still open (last change 1 minute ago): nothing compacted.
  env.clock.t += 60_000;
  assert.equal(store.compact().dropped, 0);
  // Closed after 10 minutes. New values are dropped only below both checkpoint files (replay from the .bak still
  // finds every value it needs): one more change of another field, checkpointed, moves the .bak past the burst.
  env.clock.t += 10 * 60_000;
  store.flushCheckpoints();
  const l = store.readClones();
  l.find((d) => d.id === 'doc-a')!.title = 'A2';
  store.commitLegacyList(l, ctxA);
  store.flushCheckpoints();
  const r = store.compact();
  assert.ok(r.dropped >= 4);
  assert.ok(r.blobsDeleted > 0 && store.blobs.list().length < blobsBefore, 'intermediate blobs collected');
  // Hashes of every change are still there.
  store.buildIndex();
  const entries = store.index.entries('doc-a', ['topic']);
  assert.equal(entries.length, 5);
  assert.ok(entries.every((e) => /^[0-9a-f]{32}$/.test(e.ph) && /^[0-9a-f]{32}$/.test(e.nh)));
  // Before the burst: exact. Inside it: the boundary, reported.
  const before = store.docAtRev('doc-a', revBefore);
  assert.ok(before.exact);
  assert.equal(before.doc!.topic, 'Roma');
  const inside = store.docAtRev('doc-a', revs[1]);
  assert.ok(!inside.exact);
  assert.deepEqual(inside.inexactPaths, [['topic']]);
  // The current value is intact and a restart replays fine.
  assert.equal((store.peek('doc-a')!.topic as string).slice(0, 2), 'T5');
  store.flushSync();
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal((s2.peek('doc-a')!.topic as string).slice(0, 2), 'T5');
});

test('compaction: another origin ends a burst; a crash during the rewrite leaves a readable journal', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  env.clock.t += 60_000;
  editTopic(store, 'doc-b', 'P1', ctxA);
  env.clock.t += 60_000;
  editTopic(store, 'doc-b', 'P2', ctxB); // another origin
  env.clock.t += 60_000;
  editTopic(store, 'doc-b', 'P3', ctxA);
  env.clock.t += 11 * 60_000;
  assert.equal(store.compact().dropped, 0, 'no burst of two or more by one origin');
  // Burst of three by ctxA, then a crash in the middle of its compaction.
  for (const t of ['Q1', 'Q2', 'Q3']) {
    env.clock.t += 30_000;
    editTopic(store, 'doc-c', t, ctxA);
  }
  env.clock.t += 11 * 60_000;
  const file = store.journal.files('doc-c')[0];
  const original = fs.readFileSync(file, 'utf8');
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === file) throw new Error('killed between write and rename');
  });
  try {
    assert.throws(() => store.compact());
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'old file untouched');
  fs.writeFileSync(`${file}.tmp.12345.1.1`, '{"half":'); // a temp file left by a kill
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-c')!.topic, 'Q3');
});

test('full disk: the ballast is released on the first ENOSPC; with none left the store is degraded until an append works', async () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  assert.equal(await store.ensureBallast(), true);
  assert.ok(store.hasBallast());
  let failures = 1;
  setFsFaultInjector((op, p) => {
    if (op === 'append' && failures > 0) {
      failures--;
      throw enospcError(p);
    }
  });
  try {
    editTopic(store, 'doc-a', 'saved after ballast', ctxA);
    assert.equal(store.peek('doc-a')!.topic, 'saved after ballast');
    assert.ok(!store.hasBallast());
    assert.ok(env.alerts.some((a) => a.kind === 'disk-full'));
    // No ballast left: every append fails.
    failures = Infinity;
    const res = editTopic(store, 'doc-b', 'not saved', ctxA);
    assert.equal(res.failed.length, 1);
    assert.equal(store.degraded, 'disco lleno');
    assert.ok(store.fullDiskNoBallast, 'legacy routes answer 500 then (I4)');
    assert.equal(store.peek('doc-b')!.topic, 'Paris');
    assert.ok(env.notSaved.some((e) => e.reason === 'store-write-failed' && e.docId === 'doc-b'));
    assert.ok(store.recentNotSaved().some((e) => e.docId === 'doc-b'), 'in-memory ring');
  } finally {
    setFsFaultInjector(null);
  }
  // Space is back: the next append clears degraded without a restart.
  editTopic(store, 'doc-b', 'saved again', ctxA);
  assert.equal(store.degraded, '');
  assert.equal(store.peek('doc-b')!.topic, 'saved again');
  // The disk guard re-creates the ballast once free space is above 10 GB.
  store.checkDiskGuard({ freeBytes: 50 * 1024 ** 3, storeBytes: 1024 });
  assert.equal(await store.ensureBallast(), true);
  assert.ok(store.hasBallast());
  assert.ok(!fs.existsSync(`${store.ballastPath}.tmp`));
  store.checkDiskGuard({ freeBytes: 5 * 1024 ** 3, storeBytes: 1024 });
  assert.ok(store.storeWarning.includes('libres'));
});

test('pause flag: every write is refused at once and kept in not-saved, reads keep working', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.setWritesPaused(true);
  const res = editTopic(store, 'doc-a', 'x', ctxA);
  assert.deepEqual(res.failed.map((f) => f.docId), ['doc-a']);
  // P1.3 J16: only the changed top-level keys of a doc the store holds.
  assert.ok(env.notSaved.some((e) => e.reason === 'store-paused' && e.docId === 'doc-a' && e.changed?.topic === 'x' && e.value === undefined));
  const ops = store.commitDocOps('doc-b', [{ k: 'set', p: ['topic'], pv: 'Paris', nv: 'y' }], ctxA, { mode: 'checked' });
  assert.equal(ops.status, 'not-saved');
  assert.ok(env.notSaved.some((e) => e.reason === 'store-paused' && e.docId === 'doc-b'));
  // P1.3 J13: a delete is never refused: the tombstone hides the doc now, its journal line waits for the unpause.
  assert.equal(store.deleteDoc('doc-c', ctxA).status, 'journal-pending');
  assert.equal(store.peek('doc-c'), undefined);
  assert.equal(store.journal.readDoc('doc-c').lines.at(-1)!.mark, 'migration:init');
  assert.throws(() => store.undeleteDoc('doc-c', ctxA), StoreUnavailableError);
  assert.equal(store.peek('doc-a')!.topic, 'Roma');
  assert.ok(store.isReady());
  store.setWritesPaused(false);
  assert.equal(store.journal.readDoc('doc-c').lines.at(-1)!.mark, 'delete', 'journaled at the unpause');
  editTopic(store, 'doc-a', 'x', ctxA);
  assert.equal(store.peek('doc-a')!.topic, 'x');
});

test('owner lock: worktrees never touch it; a reused pid after a reboot is not alive; a live owner refuses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
  const checkout = '/Users/x/antigravity/Huellas Master';
  const world = { alive: new Set<number>([111, 222]), start: new Map<number, string>([[111, 'Mon 10:00'], [222, 'Tue 11:00']]), boot: 'boot-1', cmd: new Map<number, string>() };
  world.cmd.set(111, `node tsx ${checkout}/server.ts`);
  world.cmd.set(222, `node tsx ${checkout}/server.ts`);
  const probes: OwnerProbes = {
    pidAlive: (pid) => world.alive.has(pid),
    procStartTime: (pid) => world.start.get(pid) ?? null,
    bootSessionUuid: () => world.boot,
    commandLine: (pid) => world.cmd.get(pid) ?? null,
  };
  const take = (pid: number, isMain = true, checkoutPath = checkout) =>
    acquireOwnerLock({ storeDir: dir, checkoutPath, isMain, storeVersion: 1, pid, probes, log: () => {} });
  // A worktree: refused, the file is never read or written.
  assert.deepEqual(take(999, false), { ok: false, reason: 'worktree' });
  assert.ok(!fs.existsSync(ownerFile(dir)));
  // First owner.
  assert.equal(take(111).ok, true);
  // A second launch of the same checkout while 111 lives: refused.
  const second = take(222);
  assert.equal(second.ok, false);
  assert.equal((second as any).reason, 'owned');
  // Reboot: same pid number, another boot session → stale, taken over.
  world.boot = 'boot-2';
  const afterReboot = take(222);
  assert.equal(afterReboot.ok, true);
  assert.equal((afterReboot as any).tookOver.pid, 111);
  // Pid reused by another program (different start time): stale.
  world.start.set(222, 'Wed 12:00');
  assert.equal(take(111).ok, true);
  // An owner recorded for another checkout path is taken over too.
  world.start.set(111, 'Thu 09:00');
  fs.writeFileSync(ownerFile(dir), JSON.stringify({ checkoutPath: '/old/place', pid: 111, procStartTime: 'Thu 09:00', bootSessionUuid: 'boot-2', startedAt: 0, storeVersion: 1 }));
  assert.equal(take(222).ok, true);
  // Release only removes the file when it still names this pid.
  releaseOwnerLock(dir, 111);
  assert.ok(fs.existsSync(ownerFile(dir)));
  releaseOwnerLock(dir, 222);
  assert.ok(!fs.existsSync(ownerFile(dir)));
});

test('rollback: the off-boot rebuild equals the store projection; the re-on import is three-way', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  // A commit the projection on disk misses (no flush before the stop).
  editTopic(s1, 'doc-a', 'Committed, not projected', ctxA);
  const expected = s1.projectionText();
  assert.notEqual(fs.readFileSync(env.projectionPath, 'utf8'), expected);
  // Stop; boot in `off`: data/live is rebuilt from checkpoints plus journal, never trusted as left on disk.
  const exp = DocStore.exportLive(env.baseOpts() as any);
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), expected);
  assert.equal(exp.docs, 3);
  // The legacy writer edits doc-b while running off.
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy.find((d: any) => d.id === 'doc-b').topic = 'Edited while off';
  fs.writeFileSync(env.projectionPath, JSON.stringify(legacy, null, 2));
  DocStore.markLegacyWrite(env.storeDir, env.clock.t);
  // Back `on`: only the leaves the legacy writer changed are imported; the missed commit is not set back.
  env.clock.t += 60_000;
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.equal(rep.projection, 'imported');
  assert.equal(s2.peek('doc-b')!.topic, 'Edited while off');
  assert.equal(s2.peek('doc-a')!.topic, 'Committed, not projected');
  assert.equal(s2.peek('doc-c')!.topic, 'Lima');
  assert.equal(s2.history('doc-b', { limit: 1 })[0].origin.kind, 'external-import');
  assert.equal(s2.getMeta()!.lastWriter, 'store');
});

test('import-foreign proposes only the leaves the file changed since its base, with the direction; --apply needs paths', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const staleText = fs.readFileSync(env.projectionPath, 'utf8');
  const staleAt = env.clock.t;
  // Later commits the stale file does not have.
  env.clock.t += 60_000;
  const l = store.readClones();
  const a = l.find((d) => d.id === 'doc-a')!;
  a.promptConfig = { ...(a.promptConfig as any), K: '2' };
  l.find((d) => d.id === 'doc-b')!.topic = 'Paris newer';
  store.commitLegacyList(l, ctxB);
  // Someone edits the stale copy: clip 1 of doc-a (a real change) and doc-b's topic (both sides moved).
  const file = JSON.parse(staleText);
  file.find((d: any) => d.id === 'doc-a').clips[0].videoPrompt = 'v1 edited in the file';
  file.find((d: any) => d.id === 'doc-b').topic = 'Paris file';
  const editedText = JSON.stringify(file, null, 2);
  const proposal = store.proposeForeignImport(editedText, { mtimeMs: staleAt });
  const labels = proposal.items.map((i) => `${i.docId}:${JSON.stringify(i.path)}:${i.direction}`).sort();
  assert.deepEqual(labels, [
    'doc-a:["clips",{"n":1},"videoPrompt"]:file-change',
    'doc-b:["topic"]:file-older',
  ]);
  // Never two-way: the file's old promptConfig.K is not proposed as a change.
  assert.ok(!proposal.items.some((i) => JSON.stringify(i.path).includes('promptConfig')));
  assert.throws(() => store.applyForeignImport(proposal, { paths: [] }, ctxA), /--paths/);
  assert.throws(() => store.applyForeignImport(proposal, { paths: [['clips']] }, ctxA), /más viejo/);
  const onlyA = store.proposeForeignImport(editedText, { mtimeMs: staleAt, docId: 'doc-a' });
  const res = store.applyForeignImport(onlyA, { paths: [['clips']] }, ctxA);
  assert.equal(res['doc-a'].status, 'applied');
  assert.equal((store.peek('doc-a') as any).clips[0].videoPrompt, 'v1 edited in the file');
  assert.equal((store.peek('doc-a') as any).promptConfig.K, '2', 'newer value kept');
});

test('shutdown flush: with flowPcManager’s SIGTERM → exit(0) registered first, pending projection and checkpoints are written', () => {
  const env = setup();
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flush-child-'));
  const script = path.join(scriptDir, 'child.ts');
  const storeTs = path.join(repoRoot, 'server', 'docStore', 'store.ts');
  fs.writeFileSync(
    script,
    `
import { DocStore, installShutdownFlush } from ${JSON.stringify(storeTs)};
process.once('SIGTERM', () => process.exit(0)); // the flowPcManager shape, registered first
const store = new DocStore({
  storeDir: ${JSON.stringify(env.storeDir)},
  projectionPath: ${JSON.stringify(env.projectionPath)},
  foreignDir: ${JSON.stringify(env.foreignDir)},
  log: () => {},
  checkpointDebounceMs: 600000, checkpointMaxMs: 600000, projectionDebounceMs: 600000, projectionMaxMs: 600000,
});
store.boot({ readTrackedText: () => ${JSON.stringify(JSON.stringify(seedDocs()))}, legacyRevision: 0 });
installShutdownFlush(store);
const l = store.readClones();
l.find((d) => d.id === 'doc-c').topic = 'flushed at shutdown';
store.commitLegacyList(l, { origin: { kind: 'tab', actor: 'tab' } });
setInterval(() => {}, 1000);
setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100);
`
  );
  const r = spawnSync(process.execPath, [...process.execArgv, script], { encoding: 'utf8', timeout: 60_000, cwd: repoRoot });
  assert.equal(r.status, 0, `child failed: ${r.stderr}`);
  const proj = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  assert.equal(proj.find((d: any) => d.id === 'doc-c').topic, 'flushed at shutdown', 'projection flushed');
  const cp = JSON.parse(fs.readFileSync(path.join(env.storeDir, 'docs', 'doc-c.json'), 'utf8'));
  assert.equal(cp.doc.topic, 'flushed at shutdown', 'checkpoint flushed');
  // The next boot sees its own projection, not a quarantine.
  const s2 = env.make();
  assert.equal(s2.boot(env.seedSource).projection, 'ok');
  assert.equal(fs.existsSync(env.foreignDir) ? fs.readdirSync(env.foreignDir).length : 0, 0);
});

test('a byte-identical legacy write bumps nothing and journals nothing (§2.1)', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const seq = store.seq;
  const lines = store.journal.readDoc('doc-a').lines.length;
  store.commitLegacyList(JSON.parse(JSON.stringify(store.readClones())), ctxA);
  assert.equal(store.seq, seq);
  assert.equal(store.journal.readDoc('doc-a').lines.length, lines);
  assert.equal(canonicalJson(stripForStore(store.peek('doc-a'))), canonicalJson(seedDocs()[0]));
});
