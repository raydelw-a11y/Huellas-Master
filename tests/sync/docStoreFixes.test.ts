/**
 * Regression tests for the independent review of P1.1 (12/11/2026): one test per confirmed bug, per plausible risk
 * that was fixed, and per deviation from the plan that was closed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { parseRawClipsText } from '../../src/sync/core/rawLines.ts';
import { applyOps } from '../../src/sync/core/apply.ts';
import { DocStore, installShutdownFlush, trackedFilesLookReverted, type CommitCtx } from '../../server/docStore/store.ts';
import { setFsFaultInjector, enospcError } from '../../server/docStore/fsx.ts';
import { Journal } from '../../server/docStore/journal.ts';
import { acquireOwnerLock, ownerFile, type OwnerProbes } from '../../server/docStore/owner.ts';
import { TrackedFileWatcher, gitBlobSha } from '../../server/docStore/projection.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const RAW = 'HEADER\n\nImage 1: alpha\n\nClip 1: beta\n';

function seedDocs() {
  return [
    {
      id: 'doc-a',
      title: 'A',
      topic: 'Roma',
      updatedAt: '2026-12-10T10:00:00.000Z',
      promptConfig: { K: '1' },
      clips: [
        { id: 'c1', clipNumber: 1, videoPrompt: 'v1' },
        { id: 'c2', clipNumber: 2, videoPrompt: 'v2' },
      ],
      rawClipsText: RAW,
    },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

function setup(t0 = T0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-fix-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  const foreignDir = path.join(root, 'foreign');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs(), null, 2));
  const clock = { t: t0 };
  const notSaved: any[] = [];
  const alerts: Array<{ kind: string; message: string }> = [];
  const baseOpts = (extra: Record<string, unknown> = {}) => ({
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
    ...extra,
  });
  const make = (extra: Record<string, unknown> = {}) => new DocStore(baseOpts(extra) as any);
  const seedSource: any = { readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: t0 - 5000 };
  return { root, storeDir, projectionPath, foreignDir, clock, notSaved, alerts, make, seedSource, baseOpts };
}

const ctxA: CommitCtx = { origin: { kind: 'tab', actor: 'tab', deviceKey: 'dev-a' } };
const ctxB: CommitCtx = { origin: { kind: 'agent', actor: 'agent:x' } };

function edit(store: DocStore, id: string, fn: (d: any) => void, ctx: CommitCtx) {
  const l = store.readClones();
  fn(l.find((d) => d.id === id)!);
  return store.commitLegacyList(l, ctx);
}

function journalFile(store: DocStore, id: string) {
  const files = store.journal.files(id);
  return files[files.length - 1];
}

/** Moves both checkpoint files of a doc past everything committed so far (a change of another field, twice flushed). */
function checkpointPast(store: DocStore, id: string, ctx: CommitCtx) {
  store.flushCheckpoints();
  edit(store, id, (d) => (d.title = `${d.title}·`), ctx);
  store.flushCheckpoints();
}

// ---------------------------------------------------------------------------------------------------------------
// confirmed bugs
// ---------------------------------------------------------------------------------------------------------------

test('#1 a short write never counts as written: the journal is cut back and checkpoints stay whole', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const file = journalFile(store, 'doc-a');
  const sizeBefore = fs.statSync(file).size;
  const realWrite = fs.writeSync;
  let short = false;
  let calls = 0;
  (fs as any).writeSync = function (fd: number, buf: any, ...rest: any[]) {
    if (short && Buffer.isBuffer(buf)) {
      // A disk that fills mid-write: a few bytes, then nothing, and no exception.
      calls++;
      const off = rest[0] ?? 0;
      return calls === 1 ? (realWrite as any).call(fs, fd, buf, off, 8) : 0;
    }
    return (realWrite as any).call(fs, fd, buf, ...rest);
  };
  try {
    short = true;
    const res = edit(store, 'doc-a', (d) => (d.topic = 'lost?'), ctxA);
    assert.deepEqual(res.failed.map((f) => f.docId), ['doc-a']);
    assert.equal(store.degraded, 'disco lleno');
    assert.equal(fs.statSync(file).size, sizeBefore, 'the half line was cut back');
    assert.equal(store.peek('doc-a')!.topic, 'Roma');
    // P1.3 J16: a doc the store holds is kept as its changed top-level keys only, never the whole doc.
    assert.ok(env.notSaved.some((e) => e.docId === 'doc-a' && e.changed?.topic === 'lost?' && e.value === undefined));
    assert.deepEqual(Object.keys(env.notSaved.find((e) => e.docId === 'doc-a' && e.changed)!.changed), ['topic']);
    // A checkpoint write that comes up short never replaces the good file.
    short = false;
    edit(store, 'doc-a', (d) => (d.topic = 'saved'), ctxA);
    const cpFile = store.checkpoints.fileFor('doc-a');
    const cpBefore = fs.readFileSync(cpFile, 'utf8');
    calls = 0;
    short = true;
    store.flushCheckpoints();
    short = false;
    assert.equal(fs.readFileSync(cpFile, 'utf8'), cpBefore);
    assert.ok(fs.readdirSync(path.dirname(cpFile)).every((f) => !f.includes('.tmp.')), 'no temp file left');
  } finally {
    (fs as any).writeSync = realWrite;
  }
  store.flushSync();
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-a')!.topic, 'saved');
});

test('#2 compaction with rawClipsText line ops: docAtRev before the burst is exact, replay from the .bak is exact', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const revBefore = store.peek('doc-a')!.rev as number;
  for (const v of ['A1', 'A2', 'A3']) {
    env.clock.t += 60_000;
    edit(store, 'doc-a', (d) => (d.rawClipsText = d.rawClipsText.replace(/Image 1: [^\n]*/, `Image 1: ${v}`)), ctxA);
  }
  const revs = store.journal.readDoc('doc-a').lines.slice(-3).map((l) => l.rev);
  const expected = 'HEADER\n\nImage 1: A3\n\nClip 1: beta\n';
  assert.equal(store.peek('doc-a')!.rawClipsText, expected);
  store.flushCheckpoints(); // main past the burst, .bak still before it
  env.clock.t += 11 * 60_000;
  const r1 = store.compact();
  assert.ok(r1.dropped > 0, 'previous values inside the burst are dropped');
  const before = store.docAtRev('doc-a', revBefore);
  assert.ok(before.exact);
  assert.equal(before.doc!.rawClipsText, RAW);
  // The main checkpoint is damaged: replay from the .bak goes through the compacted burst and is exact.
  fs.writeFileSync(store.checkpoints.fileFor('doc-a'), '{broken');
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-a')!.rawClipsText, expected, 'header and lines intact');
  // Both checkpoint files past the burst: new values inside it may go now; undo and replay stay right.
  checkpointPast(s2, 'doc-a', ctxB);
  const r2 = s2.compact();
  assert.ok(r2.dropped > 0);
  const again = s2.docAtRev('doc-a', revBefore);
  assert.ok(again.exact);
  assert.equal(again.doc!.rawClipsText, RAW);
  const inside = s2.docAtRev('doc-a', revs[0]);
  assert.ok(!inside.exact);
  s2.flushSync();
  const s3 = env.make();
  s3.boot(env.seedSource);
  assert.equal(s3.peek('doc-a')!.rawClipsText, expected);
});

test('#3 the store never freezes or shares the caller objects', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const list = store.readClones();
  const a = list.find((d) => d.id === 'doc-a') as any;
  a.clips[0].videoPrompt = 'new';
  store.commitLegacyList(list, ctxA);
  a.clips[0].videoPrompt = 'changed later';
  a.clips.push({ id: 'c9', clipNumber: 9 });
  assert.equal((store.peek('doc-a')!.clips as any[])[0].videoPrompt, 'new');
  const doc: any = { id: 'doc-new', title: 'N', clips: [{ id: 'z', clipNumber: 1 }] };
  store.createDoc(doc, ctxA);
  doc.clips[0].videoPrompt = 'x';
  assert.equal((store.peek('doc-new')!.clips as any[])[0].videoPrompt, undefined);
  assert.ok(Object.isFrozen(store.peek('doc-new')!.clips));
});

test('#4 ENOSPC on a blob write releases the ballast and retries; with none left the store is degraded', async () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  assert.equal(await store.ensureBallast(), true);
  let failures = 1;
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p.includes(`${path.sep}blobs${path.sep}`) && failures > 0) {
      failures--;
      throw enospcError(p);
    }
  });
  try {
    const big = 'x'.repeat(6000);
    const ok = edit(store, 'doc-a', (d) => (d.topic = big), ctxA);
    assert.deepEqual(ok.failed, []);
    assert.equal(store.peek('doc-a')!.topic, big);
    assert.ok(!store.hasBallast());
    assert.ok(env.alerts.some((x) => x.kind === 'disk-full'));
    failures = Infinity;
    const res = edit(store, 'doc-b', (d) => (d.topic = 'y'.repeat(6000)), ctxA);
    assert.equal(res.failed.length, 1);
    assert.equal(store.degraded, 'disco lleno');
    assert.ok(store.fullDiskNoBallast);
  } finally {
    setFsFaultInjector(null);
  }
});

test('#5 two off boots in a row keep the legacy edits', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  DocStore.exportLive(env.baseOpts() as any);
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy.find((d: any) => d.id === 'doc-b').topic = 'LEGACY EDIT';
  fs.writeFileSync(env.projectionPath, JSON.stringify(legacy, null, 2));
  DocStore.markLegacyWrite(env.storeDir, env.clock.t);
  // Second off boot: the file is kept as it is.
  const again = DocStore.exportLive(env.baseOpts() as any);
  assert.equal(again.kept, true);
  assert.ok(fs.readFileSync(env.projectionPath, 'utf8').includes('LEGACY EDIT'));
  // Back on: imported.
  env.clock.t += 60_000;
  const s2 = env.make();
  assert.equal(s2.boot(env.seedSource).projection, 'imported');
  assert.equal(s2.peek('doc-b')!.topic, 'LEGACY EDIT');
});

test('#6 the three-way re-on import keeps a copy and sends what it cannot apply to not-saved', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  DocStore.exportLive(env.baseOpts() as any);
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy.find((d: any) => d.id === 'doc-c').topic = 'edited while deleted elsewhere';
  fs.writeFileSync(env.projectionPath, JSON.stringify(legacy, null, 2));
  DocStore.markLegacyWrite(env.storeDir, env.clock.t);
  // doc-c was deleted (a tombstone from GitHub, say) while the legacy writer kept editing it.
  const s0 = env.make();
  s0.tombstones.add({ id: 'doc-c', title: 'C', by: 'github' });
  env.clock.t += 60_000;
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.peek('doc-c'), undefined);
  assert.ok(env.notSaved.some((e) => e.reason === 'legacy-import:deleted' && e.docId === 'doc-c' && e.value.topic === 'edited while deleted elsewhere'));
  assert.ok(fs.readdirSync(env.foreignDir).some((f) => f.startsWith('modo-antiguo-')));
});

test('#7 undelete: content from the journal when deleted/ lost it; a failed commit keeps the tombstone', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  assert.equal(store.deleteDoc('doc-b', ctxA).status, 'deleted');
  for (const f of fs.readdirSync(path.join(env.storeDir, 'deleted'))) fs.unlinkSync(path.join(env.storeDir, 'deleted', f));
  const r = store.undeleteDoc('doc-b', ctxA);
  assert.equal(r.status, 'applied');
  assert.equal(store.peek('doc-b')!.topic, 'Paris');
  assert.ok(!store.tombstones.has('doc-b'));
  // A failing journal: the tombstone stays (no stale writer can recreate the doc from an old copy).
  assert.equal(store.deleteDoc('doc-c', ctxA).status, 'deleted');
  setFsFaultInjector((op) => {
    if (op === 'append') throw new Error('EIO');
  });
  try {
    assert.throws(() => store.undeleteDoc('doc-c', ctxA));
  } finally {
    setFsFaultInjector(null);
  }
  assert.ok(store.tombstones.has('doc-c'));
  assert.equal(store.undeleteDoc('doc-c', ctxA).status, 'applied');
  assert.equal(store.peek('doc-c')!.topic, 'Lima');
});

test('#8 legacy ops that cannot apply are kept in not-saved; prose that looks like a label is not one', () => {
  assert.deepEqual(
    parseRawClipsText('H\n\nImage 1: a\n\nClip 1: b\nClip 2 shows the market: wide.\n')!.map((e) => e.key),
    ['@header', 'Image 1', 'Clip 1']
  );
  assert.deepEqual(
    parseRawClipsText('Image 01:\nx\nImage 2 [B-Roll: STATIC_PAN_LEFT]:\ny\nClip 01 (00:00 - 00:08): z\n')!.map((e) => e.key),
    ['@header', 'Image 1', 'Image 2', 'Clip 1']
  );
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const stale = store.readClones();
  // Another writer removes clip 2 and adds prose to Clip 1's text.
  edit(store, 'doc-a', (d) => {
    d.clips = d.clips.filter((c: any) => c.clipNumber !== 2);
    d.rawClipsText = d.rawClipsText.replace('Clip 1: beta', 'Clip 1: beta\nClip 2 shows the market: wide.');
  }, ctxB);
  // The stale writer edits clip 2 (gone) and Image 1 (still there).
  const a = stale.find((d) => d.id === 'doc-a') as any;
  a.clips[1].videoPrompt = 'edit of a removed clip';
  a.rawClipsText = a.rawClipsText.replace('Image 1: alpha', 'Image 1: stale edit');
  const res = store.commitLegacyList(stale, ctxA);
  assert.ok(res.skipped.some((s) => s.reason === 'missing-element'));
  assert.ok(env.notSaved.some((e) => e.reason === 'not-applied:missing-element' && e.docId === 'doc-a' && e.value.nv === 'edit of a removed clip'));
  const raw = store.peek('doc-a')!.rawClipsText as string;
  assert.ok(raw.includes('Image 1: stale edit') && raw.includes('Clip 2 shows the market'));
  const last = store.journal.readDoc('doc-a').lines.at(-1)!;
  assert.ok(last.notes!.some((n) => n.startsWith('not-applied ')));
});

test('#9 owner lock: a relative command line, a failing probe and two launches at once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner2-'));
  const checkout = '/Users/x/antigravity/Huellas Master';
  const cmd = new Map<number, string | null>([
    [111, 'node node_modules/tsx/dist/cli.mjs server.ts'],
    [222, 'node node_modules/tsx/dist/cli.mjs server.ts'],
  ]);
  const start = new Map<number, string | null>([
    [111, 'Mon 10:00'],
    [222, 'Tue 11:00'],
  ]);
  const probes: OwnerProbes = {
    pidAlive: (pid) => cmd.has(pid),
    procStartTime: (pid) => (start.has(pid) ? start.get(pid)! : null),
    bootSessionUuid: () => 'boot-1',
    commandLine: (pid) => (cmd.has(pid) ? cmd.get(pid)! : null),
  };
  const take = (pid: number) => acquireOwnerLock({ storeDir: dir, checkoutPath: checkout, isMain: true, storeVersion: 1, pid, probes, log: () => {} });
  assert.equal(take(111).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(ownerFile(dir), 'utf8')).commandLine, cmd.get(111));
  // The live owner was launched with a relative path: still alive, the second launch is refused.
  assert.equal(take(222).ok, false);
  // ps times out: unknown counts as alive (fail closed).
  start.set(111, null);
  cmd.set(111, null);
  assert.equal(take(222).ok, false);
  // Another program got the pid: dead.
  start.set(111, 'Mon 10:00');
  cmd.set(111, 'node something-else.js');
  assert.equal(take(222).ok, true);
  // Two launches at once: the second finds the mutex taken (P1.3 J32: answered as busy, never a throw, so bootSync
  // retries); one left by a killed process is cleared after 30 s.
  const mutex = path.join(dir, 'OWNER.lock.d');
  fs.mkdirSync(mutex);
  assert.deepEqual(take(111), { ok: false, reason: 'busy' });
  assert.ok(fs.existsSync(mutex), 'another launch’s mutex is left alone');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(mutex, old, old);
  // The stale mutex is cleared and the decision is made again: 222 is the live owner, so 111 is refused as such.
  assert.deepEqual(take(111), { ok: false, reason: 'owned', owner: JSON.parse(fs.readFileSync(ownerFile(dir), 'utf8')) });
  assert.ok(!fs.existsSync(mutex));
});

test('#10 a whole last journal line without its newline is ended at boot', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-a', (d) => (d.topic = 'T1'), ctxA);
  s1.flushSync();
  const file = journalFile(s1, 'doc-a');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n$/, ''));
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'));
  edit(s2, 'doc-a', (d) => (d.topic = 'T2'), ctxA);
  s2.flushSync();
  const s3 = env.make();
  const rep = s3.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s3.peek('doc-a')!.topic, 'T2');
});

test('#11 the ballast is only reserved with room to spare and never leaves a temp file', async () => {
  const env = setup();
  const store = env.make({ ballastBytes: 1e15 });
  store.boot(env.seedSource);
  assert.equal(await store.ensureBallast(), false);
  assert.ok(!fs.existsSync(`${store.ballastPath}.tmp`));
  assert.ok(!store.hasBallast());
});

test('#12 a stale tab never approves the new video of a regenerated clip', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const stale = store.readClones();
  edit(store, 'doc-a', (d) => (d.clips[0] = { id: 'c1-new', clipNumber: 1, videoPrompt: 'regenerated' }), ctxB);
  const a = stale.find((d) => d.id === 'doc-a') as any;
  a.clips[0].reviewedForEditor = true;
  a.topic = 'other change';
  const res = store.commitLegacyList(stale, ctxA);
  const clip = (store.peek('doc-a')!.clips as any[])[0];
  assert.equal(clip.id, 'c1-new');
  assert.equal(clip.reviewedForEditor, undefined);
  assert.equal(store.peek('doc-a')!.topic, 'other change');
  assert.ok(res.skipped.some((s) => s.reason === 'clip-replaced'));
  assert.ok(env.notSaved.some((e) => e.reason === 'not-applied:clip-replaced'));
});

test('#13 compaction never folds a delete into a burst: undelete from the journal gets the last value', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  for (const v of ['P1', 'P2', 'P3']) {
    env.clock.t += 60_000;
    edit(store, 'doc-b', (d) => (d.topic = v), ctxA);
  }
  env.clock.t += 60_000;
  store.deleteDoc('doc-b', ctxA);
  env.clock.t += 11 * 60_000;
  store.compact();
  for (const f of fs.readdirSync(path.join(env.storeDir, 'deleted'))) fs.unlinkSync(path.join(env.storeDir, 'deleted', f));
  assert.equal(store.undeleteDoc('doc-b', ctxA).status, 'applied');
  assert.equal(store.peek('doc-b')!.topic, 'P3');
});

test('#14 a line inserted after an entry with no newline never glues onto it', () => {
  const doc = { rawClipsText: 'HEADER\n\nImage 1: a' };
  const res = applyOps(doc, [{ k: 'line', lk: 'insert', p: ['rawClipsText', { line: 'Image 2' }], nv: 'Image 2: new\n', after: 'L"Image 1"' }]);
  assert.deepEqual(parseRawClipsText(res.doc.rawClipsText as string)!.map((e) => e.key), ['@header', 'Image 1', 'Image 2']);
  // No predecessor known: right after the header, never before it.
  const res2 = applyOps({ rawClipsText: 'HEADER\n\nImage 1: a\n' }, [{ k: 'line', lk: 'insert', p: ['rawClipsText', { line: 'Clip 1' }], nv: 'Clip 1: c\n' }]);
  assert.ok((res2.doc.rawClipsText as string).startsWith('HEADER\n\n'));
});

// ---------------------------------------------------------------------------------------------------------------
// plausible risks
// ---------------------------------------------------------------------------------------------------------------

test('risk: bursts are per lineage, and a change to an enclosing path ends them', () => {
  const run = (lins: string[]) => {
    const env = setup();
    const store = env.make();
    store.boot(env.seedSource);
    lins.forEach((lin, i) => {
      env.clock.t += 60_000;
      edit(store, 'doc-c', (d) => (d.topic = `v${i}`), { origin: { ...ctxA.origin, lin } });
    });
    env.clock.t += 11 * 60_000;
    checkpointPast(store, 'doc-c', ctxB);
    return store.compact().dropped;
  };
  assert.ok(run(['L1', 'L1', 'L1']) > 0, 'one tab typing: a burst');
  assert.equal(run(['L1', 'L2', 'L1']), 0, 'two tabs of one browser: never one burst');
  // An enclosing change by someone else in between ends the burst: clip 1 removed and put back by another writer
  // between two edits of its prompt keeps the second edit's previous value.
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  env.clock.t += 60_000;
  edit(store, 'doc-a', (d) => (d.clips[0].videoPrompt = 'x1'), ctxA);
  env.clock.t += 60_000;
  edit(store, 'doc-a', (d) => (d.clips = d.clips.filter((c: any) => c.clipNumber !== 1)), ctxB);
  env.clock.t += 60_000;
  edit(store, 'doc-a', (d) => d.clips.unshift({ id: 'c1', clipNumber: 1, videoPrompt: 'x1' }), ctxB);
  env.clock.t += 60_000;
  edit(store, 'doc-a', (d) => (d.clips[0].videoPrompt = 'x2'), ctxA);
  env.clock.t += 11 * 60_000;
  checkpointPast(store, 'doc-a', ctxB);
  store.compact();
  const x2 = store.journal
    .readDoc('doc-a')
    .lines.flatMap((l) => l.ops)
    .find((o) => o.p[2] === 'videoPrompt' && o.nv === 'x2')!;
  assert.equal(x2.pv, 'x1');
  assert.equal(x2.dropped, undefined);
});

test('risk: NaN in a legacy doc is stored as null (as JSON writes it today), never a refused doc', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const res = edit(store, 'doc-a', (d) => {
    d.promptConfig.N = NaN;
    d.topic = 'with NaN';
  }, ctxA);
  assert.deepEqual(res.failed, []);
  assert.equal((store.peek('doc-a')!.promptConfig as any).N, null);
  assert.equal(store.peek('doc-a')!.topic, 'with NaN');
});

test('risk: a delete ingested from GitHub hides the doc at once; a failed delete keeps its tombstone (J13)', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.tombstones.add({ id: 'doc-c', title: 'C', by: 'github' });
  assert.equal(store.peek('doc-c'), undefined);
  assert.ok(!store.readClones().some((d) => d.id === 'doc-c'));
  assert.ok(!store.projectionText().includes('"doc-c"'));
  // P1.3 J13: a delete whose journal line fails is never taken back as an undelete (a recorded undelete would
  // outweigh a concurrent Pages delete forever): the tombstone stays, the doc is hidden, the line waits.
  setFsFaultInjector((op) => {
    if (op === 'append') throw new Error('EIO');
  });
  let r: ReturnType<DocStore['deleteDoc']>;
  try {
    r = store.deleteDoc('doc-b', ctxA);
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(r.status, 'journal-pending');
  assert.ok(store.tombstones.has('doc-b'));
  assert.equal(store.peek('doc-b'), undefined);
  assert.ok(!store.tombstones.forAnswers().undeleted.includes('doc-b'), 'no undelete published');
  assert.ok(store.degraded);
  // The next successful append journals both waiting deletes (doc-c from GitHub, doc-b from the tab).
  edit(store, 'doc-a', (d) => (d.topic = 'after'), ctxA);
  assert.equal(store.degraded, '');
  const lastB = store.journal.readDoc('doc-b').lines.at(-1)!;
  assert.equal(lastB.mark, 'delete');
  assert.deepEqual(lastB.origin, ctxA.origin, 'journaled with the delete’s own origin');
  assert.equal(store.journal.readDoc('doc-c').lines.at(-1)!.mark, 'delete');
});

test('risk: blobs named by a damaged journal line are never collected; a torn row in an older month is damage', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  edit(store, 'doc-b', (d) => (d.topic = 'z'.repeat(6000)), ctxA);
  edit(store, 'doc-b', (d) => (d.title = 'B2'), ctxA);
  const bFile = journalFile(store, 'doc-b');
  const lines = fs.readFileSync(bFile, 'utf8').split('\n');
  const idx = lines.findIndex((l) => l.includes('"$blob"'));
  const sha = /"\$blob":"([0-9a-f]{64})"/.exec(lines[idx])![1];
  lines[idx] = lines[idx].replace('"seq":', '"seq":x');
  fs.writeFileSync(bFile, lines.join('\n'));
  // A closed burst elsewhere makes compaction rewrite a file and collect blobs.
  for (const v of ['1', '2', '3']) {
    env.clock.t += 60_000;
    edit(store, 'doc-a', (d) => (d.topic = `${v}${'q'.repeat(6000)}`), ctxA);
  }
  env.clock.t += 11 * 60_000;
  checkpointPast(store, 'doc-a', ctxB);
  const r = store.compact();
  assert.ok(r.filesRewritten.length > 0);
  assert.ok(store.blobs.has(sha), 'kept');
  // An older month file whose last row is garbage: damage, not a torn tail.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'months-'));
  const j = new Journal(dir);
  const ok = (seq: number, at: number) => JSON.stringify({ seq, rev: seq, docId: 'd', at, origin: { kind: 'tab' }, ops: [] });
  fs.mkdirSync(path.join(dir, 'd'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'd', '2026-11.jsonl'), `${ok(1, Date.parse('2026-11-02'))}\n{"seq":2,"re`);
  fs.writeFileSync(path.join(dir, 'd', '2026-12.jsonl'), `${ok(3, Date.parse('2026-12-02'))}\n`);
  const read = j.readDoc('d');
  assert.equal(read.corrupt.length, 1);
  assert.equal(read.torn.length, 0);
});

test('risk: the tracked-file watcher examines the file found at boot and retries a failed read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked2-'));
  const file = path.join(root, 'documentaries.json');
  fs.writeFileSync(file, '[{"id":"edited-while-down"}]');
  const clock = { t: T0 };
  const quarantined: any[] = [];
  const w = new TrackedFileWatcher(file, { knownBlobs: () => new Set(), gitBlobShas: () => [], quarantine: (q) => quarantined.push(q), now: () => clock.t, settleMs: 10_000 });
  assert.equal(w.poll(), 'settling');
  clock.t += 11_000;
  fs.chmodSync(file, 0o000);
  try {
    assert.equal(w.poll(), 'settling', 'unreadable: tried again later');
  } finally {
    fs.chmodSync(file, 0o644);
  }
  clock.t += 11_000;
  assert.equal(w.poll(), 'quarantined');
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].sha, gitBlobSha('[{"id":"edited-while-down"}]'));
});

test('risk: import-foreign applies against the value it proposed against, never over a newer one', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const file = JSON.parse(store.projectionText());
  file.find((d: any) => d.id === 'doc-b').topic = 'from the file';
  const proposal = store.proposeForeignImport(JSON.stringify(file, null, 2));
  assert.ok(proposal.items.some((i) => i.docId === 'doc-b'));
  edit(store, 'doc-b', (d) => (d.topic = 'newer edit'), ctxA);
  const res = store.applyForeignImport(proposal, { paths: [['topic']] }, ctxB);
  assert.equal(res['doc-b'].status, 'rejected');
  assert.equal(store.peek('doc-b')!.topic, 'newer edit');
});

test('risk: the shutdown flush installed twice flushes both stores once, at exit, then runs the extras', () => {
  // P1.3 §9.3: the flush moved from a prepended signal listener to the exit listener; the store's signal listener is
  // appended and only ends the process (exit 128+n) when it is the last listener of that signal.
  const proc: any = new EventEmitter();
  proc.pid = 4242;
  const exits: number[] = [];
  proc.exit = (code: number) => exits.push(code);
  const flushed: string[] = [];
  const extras: string[] = [];
  const order: string[] = [];
  // The flowPcManager shape, registered first (here it does not exit, so the store's listener runs after it, alone).
  proc.once('SIGTERM', () => order.push('flowpc'));
  installShutdownFlush({ flushSync: () => flushed.push('a') }, proc, () => extras.push('lock'));
  installShutdownFlush({ flushSync: () => flushed.push('b') }, proc);
  assert.equal(proc.listeners('SIGTERM').length, 2, 'one store listener for both stores, appended');
  proc.emit('SIGTERM');
  assert.deepEqual(order, ['flowpc'], 'the earlier listener ran first');
  assert.deepEqual(flushed, [], 'nothing is flushed in the signal listener');
  assert.deepEqual(exits, [143], 'alone after the once listener: exit(128+15)');
  proc.emit('SIGTERM');
  assert.deepEqual(exits, [143, 143]);
  proc.emit('exit', 0);
  assert.deepEqual(flushed, ['a', 'b']);
  assert.deepEqual(extras, ['lock']);
  // With another listener still to run, the store's does not end the process.
  const proc2: any = new EventEmitter();
  const exits2: number[] = [];
  proc2.exit = (code: number) => exits2.push(code);
  installShutdownFlush({ flushSync: () => {} }, proc2);
  proc2.on('SIGHUP', () => {});
  proc2.emit('SIGHUP');
  assert.deepEqual(exits2, []);
});

// ---------------------------------------------------------------------------------------------------------------
// deviations from the plan, closed
// ---------------------------------------------------------------------------------------------------------------

test('plan §3.3: under the disk guard, large intermediate values are written hash-only right away', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.checkDiskGuard({ freeBytes: 5 * 1024 ** 3, storeBytes: 1024 });
  assert.ok(store.storeWarning);
  for (const v of ['1', '2', '3']) {
    env.clock.t += 30_000;
    edit(store, 'doc-b', (d) => (d.topic = `${v}${'w'.repeat(6000)}`), ctxA);
  }
  const topicOps = store.journal.readDoc('doc-b').lines.slice(-3).map((l) => l.ops.find((o) => o.p[0] === 'topic')!);
  assert.equal(topicOps[0].dropped, undefined, 'the first change keeps its previous value');
  assert.deepEqual(topicOps[1].dropped, ['pv']);
  assert.deepEqual(topicOps[2].dropped, ['pv']);
  store.flushSync();
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal((s2.peek('doc-b')!.topic as string)[0], '3');
});

test('plan §3.3: 30-day retention deletes old month files below both checkpoints; older revs are beyond the horizon', () => {
  const t0 = Date.parse('2026-10-05T10:00:00.000Z');
  const env = setup(t0);
  const store = env.make();
  store.boot(env.seedSource);
  edit(store, 'doc-a', (d) => (d.topic = 'October'), ctxA);
  const octRev = store.peek('doc-a')!.rev as number;
  env.clock.t = T0; // December
  edit(store, 'doc-a', (d) => (d.topic = 'December'), ctxA);
  checkpointPast(store, 'doc-a', ctxB);
  const r = store.compact();
  assert.ok(r.filesDeleted.some((f) => f.endsWith('2026-10.jsonl')));
  const old = store.docAtRev('doc-a', octRev);
  assert.equal(old.beyondHorizon, true);
  assert.equal(old.exact, false);
  assert.equal(store.restore('doc-a', octRev, {}, ctxA).result!.status, 'rejected');
  store.flushSync();
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.deepEqual(rep.unavailable, []);
  assert.equal(s2.peek('doc-a')!.topic, 'December');
});

test('plan §2.1: boot seq covers the journal of deleted docs too', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.deleteDoc('doc-c', ctxA);
  const delSeq = s1.seq;
  // meta.json from before the delete (a crash before it was saved), and a clock that went back a day.
  const meta = JSON.parse(fs.readFileSync(path.join(env.storeDir, 'meta.json'), 'utf8'));
  meta.seq = delSeq - 1;
  fs.writeFileSync(path.join(env.storeDir, 'meta.json'), JSON.stringify(meta));
  env.clock.t -= 24 * 3600 * 1000;
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(s2.seq >= delSeq);
});

test('plan §3.4 step 4: tracked files written by reverted code after the store are detected before it opens', () => {
  // P1.3 J1: the check inside normalBoot became the pure trackedFilesLookReverted, evaluated by LiveDocs before
  // store.boot(); the store opens on its own and never refuses for it (more cases in docStoreP13.test.ts).
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const meta = s1.getMeta()!;
  const later = env.clock.t + 60_000;
  const tracked = (blob: string) => [
    { path: '/x/data/documentaries.json', repoPath: 'data/documentaries.json' as const, mtimeMs: later, blobSha: () => blob },
    { path: '/x/docs/data/documentaries.json', repoPath: 'docs/data/documentaries.json' as const, mtimeMs: later, blobSha: () => blob },
  ];
  const reverted = trackedFilesLookReverted(meta, { ...env.seedSource, trackedFiles: () => tracked('f'.repeat(40)) }, null);
  assert.deepEqual(reverted, { reverted: true, signals: ['tracked-files'], loneEdits: [] });
  const fromGit = trackedFilesLookReverted(meta, { ...env.seedSource, mainBlobShas: ['e'.repeat(40)], trackedFiles: () => tracked('e'.repeat(40)) }, null);
  assert.equal(fromGit.reverted, false);
  const s2 = env.make();
  assert.doesNotThrow(() => s2.boot({ ...env.seedSource, trackedFiles: () => tracked('f'.repeat(40)) }));
});

test('plan §3.4 step 3: an unavailable doc with no good bytes suspends pushes', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-b', (d) => (d.topic = 'P1'), ctxA);
  s1.flushSync();
  const file = journalFile(s1, 'doc-b');
  fs.writeFileSync(file, `garbage line\n${fs.readFileSync(file, 'utf8')}`);
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.deepEqual(s2.unavailableDocs().map((u) => [u.docId, u.hasGoodBytes]), [['doc-b', true]]);
  assert.equal(s2.pushesMustPause, false);
  fs.unlinkSync(env.projectionPath);
  const s3 = env.make();
  s3.boot(env.seedSource);
  assert.deepEqual(s3.unavailableDocs().map((u) => [u.docId, u.hasGoodBytes]), [['doc-b', false]]);
  assert.equal(s3.pushesMustPause, true);
});
