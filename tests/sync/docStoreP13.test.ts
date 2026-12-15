/**
 * P1.3 store package (design rev 2, §9 and §23.1-23.2): the J/R items of Set 1. One test (or a few) per item; the
 * shutdown flush under a real tsx parent is in shutdownFlush.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import {
  DocStore,
  ExportMirrorError,
  FirstBootFailedError,
  SeedRefusedError,
  TooMuchHistoryError,
  DEFAULT_HISTORY_BUDGET,
  trackedFilesLookReverted,
  type CommitCtx,
  type StoreMeta,
  type TrackedFileInfo,
} from '../../server/docStore/store.ts';
import { setFsFaultInjector, enospcError, setNoSyncRoot } from '../../server/docStore/fsx.ts';
import { acquireOwnerLock, readOwnerFile, ownerFile, CODE_PHASE, type OwnerInfo, type OwnerProbes } from '../../server/docStore/owner.ts';
import { writeForeignCopy, gitBlobSha } from '../../server/docStore/projection.ts';
import { gcBlobs } from '../../server/docStore/compact.ts';
import { currentRequestCtx, runWithCtx } from '../../server/docStore/origin.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import { DocTombstones } from '../../server/docTombstones.ts';
import { NotSavedRing } from '../../server/docsFile.ts';
import { buildPublicDocsJson } from '../../server/publicDocs.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const BIG = (s: string) => `${s} ${'x'.repeat(5000)}`; // > 4 KB: a blob value

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { K: '1' }, clips: [{ id: 'c1', clipNumber: 1, videoPrompt: 'v1' }] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

function setup(opts: { t0?: number; seed?: any[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-p13-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  const foreignDir = path.join(root, 'foreign');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(opts.seed ?? seedDocs(), null, 2));
  const clock = { t: opts.t0 ?? T0 };
  const notSaved: any[] = [];
  const alerts: Array<{ kind: string; message: string }> = [];
  const backups: Array<{ label: string; sha: string }> = [];
  const logs: string[] = [];
  const baseOpts = (extra: Record<string, unknown> = {}) => ({
    storeDir,
    projectionPath,
    foreignDir,
    now: () => clock.t,
    log: (m: string) => logs.push(m),
    notSaved: (e: any) => {
      notSaved.push(e);
    },
    onAlert: (kind: string, message: string) => alerts.push({ kind, message }),
    backup: (label: string, text: string) => backups.push({ label, sha: crypto.createHash('sha256').update(text).digest('hex') }),
    timers: false,
    checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
    ballastBytes: 64 * 1024,
    ...extra,
  });
  const make = (extra: Record<string, unknown> = {}) => new DocStore(baseOpts(extra) as any);
  const seedSource: any = { readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: (opts.t0 ?? T0) - 5000 };
  return { root, storeDir, projectionPath, trackedPath, foreignDir, clock, notSaved, alerts, backups, logs, make, seedSource, baseOpts };
}

const ctxA: CommitCtx = { origin: { kind: 'tab', actor: 'tab', deviceKey: 'dev-a', route: 'PUT /api/documentaries/doc-a' } };
const ctxB: CommitCtx = { origin: { kind: 'agent', actor: 'agent:x' } };

function edit(store: DocStore, id: string, fn: (d: any) => void, ctx: CommitCtx = ctxA) {
  const l = store.readClones();
  fn(l.find((d) => d.id === id)!);
  return store.commitLegacyList(l, ctx);
}

function readMeta(storeDir: string, bak = false): StoreMeta {
  return JSON.parse(fs.readFileSync(path.join(storeDir, bak ? 'meta.json.bak' : 'meta.json'), 'utf8'));
}

function foreignFiles(dir: string) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function gunzipFile(file: string) {
  return zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
}

function withFaults<T>(fn: (op: string, p: string) => void, body: () => T): T {
  setFsFaultInjector(fn as any);
  try {
    return body();
  } finally {
    setFsFaultInjector(null);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// §9.1 GitHub bookkeeping (R75, R76, J35)
// ---------------------------------------------------------------------------------------------------------------

test('recordMainPush/Pull take the captured seq; pulls are deduped by blob; ownPushBlobs; blobs become known', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const seqAtBuild = store.seq;
  edit(store, 'doc-a', (d) => (d.topic = 'after the build'));
  store.recordMainPush('c1', 'blob-1', seqAtBuild);
  store.recordMainPush('c2', 'blob-2');
  const m = store.getMeta()!;
  assert.deepEqual(m.ownMainPushes.map((r) => [r.commit, r.blob, r.seq]), [
    ['c2', 'blob-2', store.seq],
    ['c1', 'blob-1', seqAtBuild],
  ]);
  assert.deepEqual([...store.ownPushBlobs()].sort(), ['blob-1', 'blob-2']);
  store.recordMainPull('h1', 'blob-p', 111);
  store.recordMainPull('h2', 'blob-p', 222); // the same blob pulled again: the first pull is its base
  store.recordMainPull('h3', 'blob-q', 333);
  assert.deepEqual(store.getMeta()!.pulledMainHeads.map((r) => [r.commit, r.blob, r.seq]), [
    ['h3', 'blob-q', 333],
    ['h1', 'blob-p', 111],
  ]);
  for (const b of ['blob-1', 'blob-2', 'blob-p', 'blob-q']) assert.ok(store.knownMainBlobs().has(b));
  store.saveMeta();
  assert.equal(readMeta(env.storeDir).ownMainPushes.length, 2);
  assert.equal(readMeta(env.storeDir, true).pulledMainHeads.length, 2);
  // A later boot keeps them (the own-push cache is rebuilt from meta).
  store.flushSync();
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(s2.ownPushBlobs().has('blob-1'));
});

// ---------------------------------------------------------------------------------------------------------------
// §9.2 writeProjectionNow order, §9.12 meta.json.bak, §9.3 flush of dirty items only
// ---------------------------------------------------------------------------------------------------------------

test('the ring entry and meta (.bak first) are saved before the projection rename: a kill in between is never a quarantine', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const oldText = fs.readFileSync(env.projectionPath, 'utf8');
  edit(s1, 'doc-b', (d) => (d.topic = 'committed, flush cut short'));
  const order: string[] = [];
  withFaults(
    (op, p) => {
      if (op !== 'write') return;
      order.push(path.basename(p));
      if (p === env.projectionPath) throw new Error('killed between the ring save and the rename');
    },
    () => s1.flushSync()
  );
  const meta = order.filter((n) => n.startsWith('meta.json') || n === 'documentaries.json');
  assert.deepEqual(meta, ['meta.json.bak', 'meta.json', 'documentaries.json']);
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), oldText, 'the old projection is still there');
  const ring = readMeta(env.storeDir).projectionHashes;
  assert.ok(ring.length >= 2);
  assert.notEqual(ring[0].hash, crypto.createHash('sha256').update(oldText).digest('hex'));
  // Next boot: the old file is a ring entry (not ring[0]) → rewritten, never quarantined; the journal has the edit.
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.equal(rep.projection, 'rewritten');
  assert.deepEqual(foreignFiles(env.foreignDir), []);
  assert.equal(s2.peek('doc-b')!.topic, 'committed, flush cut short');
});

test('meta.json unreadable: the .bak is used, meta.json rewritten from it, alert meta-bak; both unreadable → null, never a SyntaxError', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-a', (d) => (d.topic = 'T1'));
  s1.flushSync();
  assert.equal(fs.readFileSync(path.join(env.storeDir, 'meta.json'), 'utf8'), fs.readFileSync(path.join(env.storeDir, 'meta.json.bak'), 'utf8'));
  fs.writeFileSync(path.join(env.storeDir, 'meta.json'), '{"seq": 12, "torn');
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.equal(rep.firstBoot, false);
  assert.equal(s2.peek('doc-a')!.topic, 'T1');
  assert.ok(env.alerts.some((a) => a.kind === 'meta-bak' && a.message === 'meta.json ilegible: se usó la copia .bak'));
  assert.ok(Number.isFinite(readMeta(env.storeDir).seq), 'meta.json rewritten');
  // meta.json gone, only the .bak: still a normal boot ("meta.json was lost", never a first boot).
  fs.unlinkSync(path.join(env.storeDir, 'meta.json'));
  const s3 = env.make();
  assert.equal(s3.boot(env.seedSource).firstBoot, false);
  // Both unreadable.
  fs.writeFileSync(path.join(env.storeDir, 'meta.json'), 'garbage');
  fs.writeFileSync(path.join(env.storeDir, 'meta.json.bak'), '[1,2');
  assert.equal(DocStore.readMetaFile(env.storeDir), null);
  const s4 = env.make();
  assert.throws(() => s4.boot(env.seedSource), (e: any) => !(e instanceof SyntaxError) && /no se pueden leer/.test(e.message));
  assert.throws(() => DocStore.exportLive(env.baseOpts() as any), /no se pueden leer/);
  assert.throws(() => DocStore.markLegacyWrite(env.storeDir), /ilegible/);
  assert.equal(DocStore.adoptLiveAsLegacyBase(env.baseOpts() as any), null);
});

test('flushSync writes only what is dirty', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.flushSync();
  const writes: string[] = [];
  withFaults((op, p) => op === 'write' && writes.push(path.basename(p)), () => store.flushSync());
  assert.deepEqual(writes, [], 'nothing dirty: nothing written');
  store.recordMainPull('h', 'blob-x');
  withFaults((op, p) => op === 'write' && writes.push(path.basename(p)), () => store.flushSync());
  assert.deepEqual(writes, ['meta.json.bak', 'meta.json']);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.10 first boot, in order (J5)
// ---------------------------------------------------------------------------------------------------------------

test('first boot: a leftover data/live goes to foreign/ (live-sin-meta) and the seed is ONLY the tracked file', () => {
  const env = setup();
  fs.mkdirSync(path.dirname(env.projectionPath), { recursive: true });
  const leftover = JSON.stringify([{ id: 'stale', title: 'from a failed attempt', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  fs.writeFileSync(env.projectionPath, leftover);
  const store = env.make({
    // firstBootKnownBlobs (HEAD, origin/main and both tracked files) seeds knownMainBlobs at first boot only.
  });
  const rep = store.boot({ ...env.seedSource, firstBootKnownBlobs: () => ['head-blob', 'own-blob', 'head-blob'] });
  assert.equal(rep.firstBoot, true);
  assert.equal(rep.projection, 'created');
  assert.deepEqual(store.peekAll().map((d) => d.id), ['doc-a', 'doc-b', 'doc-c']);
  const copies = foreignFiles(env.foreignDir);
  assert.equal(copies.length, 1);
  assert.match(copies[0], /^live-sin-meta-\d+\.json\.gz$/);
  assert.equal(gunzipFile(path.join(env.foreignDir, copies[0])), leftover);
  assert.deepEqual(store.getMeta()!.knownMainBlobs, ['head-blob', 'own-blob']);
  assert.deepEqual(env.backups.map((b) => b.label), ['primer-arranque-almacen']);
});

test('first boot: a refused seed writes nothing; three refused attempts write no backup', () => {
  const env = setup({ seed: [...seedDocs(), seedDocs()[0]] }); // a repeated id
  for (let i = 0; i < 3; i++) {
    assert.throws(() => env.make().boot(env.seedSource), SeedRefusedError);
  }
  assert.deepEqual(env.backups, []);
  assert.ok(!fs.existsSync(env.projectionPath));
  for (const f of ['meta.json', 'meta.json.bak', 'docs', 'journal', 'blobs']) assert.ok(!fs.existsSync(path.join(env.storeDir, f)), f);
  assert.deepEqual(foreignFiles(env.foreignDir), []);
});

test('first boot: three attempts that fail after the backup write exactly one (sha dedupe); data/live is moved aside', () => {
  const env = setup();
  // A backup writer that skips a copy identical to the newest one with that label (DocBackups.createUnlessSame).
  const written: string[] = [];
  const backup = (label: string, text: string) => {
    const sha = crypto.createHash('sha256').update(text).digest('hex');
    if (written[written.length - 1] === `${label}:${sha}`) return;
    written.push(`${label}:${sha}`);
  };
  for (let i = 0; i < 3; i++) {
    env.clock.t += 1000;
    const store = env.make({ backup });
    const err = withFaults(
      (op, p) => {
        if (op === 'write' && p === path.join(env.storeDir, 'meta.json.bak')) throw enospcError(p);
      },
      () => {
        try {
          store.boot(env.seedSource);
        } catch (e) {
          return e;
        }
        return null;
      }
    ) as FirstBootFailedError;
    assert.ok(err instanceof FirstBootFailedError, `attempt ${i}: ${err}`);
    assert.ok(err.movedLiveTo && fs.existsSync(err.movedLiveTo), 'the data/live it created is in foreign/');
    assert.match(path.basename(err.movedLiveTo!), /^primer-arranque-fallido-/);
    assert.ok(!fs.existsSync(env.projectionPath), 'no data/live left: it is never live data without meta.json');
    assert.ok(!fs.existsSync(path.join(env.storeDir, 'meta.json')));
    assert.ok(!fs.existsSync(path.join(env.storeDir, 'meta.json.bak')), 'no lone .bak that would reopen it');
  }
  assert.equal(written.length, 1);
  // Without the fault: a real first boot (the leftovers of the failed attempts are retired).
  const ok = env.make({ backup });
  const rep = ok.boot(env.seedSource);
  assert.equal(rep.firstBoot, true);
  assert.ok(rep.retiredDir);
  assert.ok(fs.existsSync(env.projectionPath));
});

test('first boot: a failure before data/live exists still throws FirstBootFailedError (nothing to move)', () => {
  const env = setup();
  const store = env.make();
  const err = withFaults(
    (op, p) => {
      if (op === 'write' && p === env.projectionPath) throw enospcError(p);
    },
    () => {
      try {
        store.boot(env.seedSource);
      } catch (e) {
        return e;
      }
      return null;
    }
  ) as FirstBootFailedError;
  assert.ok(err instanceof FirstBootFailedError);
  assert.equal(err.movedLiveTo, null);
  assert.ok(String(err.cause).includes('ENOSPC'));
  assert.ok(!fs.existsSync(path.join(env.storeDir, 'meta.json')));
});

test('R96 store side: a first boot with tombstones.json, processed-commands.json, OWNER.json and shadow/ imports the legacy file', () => {
  const env = setup();
  fs.mkdirSync(path.join(env.storeDir, 'shadow'), { recursive: true });
  fs.writeFileSync(path.join(env.storeDir, 'shadow', 'compare-2026-12-11.jsonl'), '{"event":"boot"}\n');
  fs.writeFileSync(path.join(env.storeDir, 'processed-commands.json'), '["cmd-1"]');
  fs.writeFileSync(path.join(env.storeDir, 'OWNER.json'), JSON.stringify({ pid: 1 }));
  const tomb = new DocTombstones(path.join(env.storeDir, 'tombstones.json'), path.join(env.root, 'deleted'), { now: () => env.clock.t, log: () => {} });
  tomb.add({ id: 'doc-c', title: 'C' });
  const store = env.make({ tombstones: tomb });
  const rep = store.boot(env.seedSource);
  assert.equal(rep.firstBoot, true);
  assert.deepEqual(store.peekAll().map((d) => d.id), ['doc-a', 'doc-b'], 'a tombstoned seed doc is not imported');
  for (const f of ['shadow/compare-2026-12-11.jsonl', 'processed-commands.json', 'OWNER.json', 'tombstones.json']) {
    assert.ok(fs.existsSync(path.join(env.storeDir, f)), `${f} untouched`);
  }
  assert.equal(rep.retiredDir, undefined);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.13 trackedFilesLookReverted (J1, R21)
// ---------------------------------------------------------------------------------------------------------------

test('trackedFilesLookReverted: signals a, b1, b2; a lone edit; git, own and known blobs are silent; sha work only when newer', () => {
  const meta = {
    seq: 1,
    lastWriteAt: T0,
    ownMainPushes: [{ commit: 'c', blob: 'own', seq: 1 }],
    knownMainBlobs: ['known'],
    quarantinedTrackedShas: ['quarantined'],
    projectionHashes: [],
    pulledMainHeads: [],
  } as unknown as StoreMeta;
  let shaCalls = 0;
  let gitCalls = 0;
  const file = (repoPath: TrackedFileInfo['repoPath'], mtimeMs: number | null, blob: string): TrackedFileInfo => ({
    path: `/repo/${repoPath}`,
    repoPath,
    mtimeMs,
    blobSha: () => {
      shaCalls++;
      return blob;
    },
  });
  const seed = (files: TrackedFileInfo[], extra: Record<string, unknown> = {}) => ({
    readTrackedText: () => '[]',
    mainBlobShas: () => {
      gitCalls++;
      return ['head', 'origin'];
    },
    trackedFiles: () => files,
    ...extra,
  });
  const later = T0 + 60_000;
  // Both files older than the store's last write: no sha, no git.
  let r = trackedFilesLookReverted(meta, seed([file('data/documentaries.json', T0 - 1, 'x'), file('docs/data/documentaries.json', T0, 'x')]), null);
  assert.deepEqual(r, { reverted: false, signals: [], loneEdits: [] });
  assert.equal(shaCalls, 0);
  assert.equal(gitCalls, 0);
  // (a) both newer, data/ blob unknown.
  r = trackedFilesLookReverted(meta, seed([file('data/documentaries.json', later, 'new'), file('docs/data/documentaries.json', later, 'new')]), null);
  assert.deepEqual(r, { reverted: true, signals: ['tracked-files'], loneEdits: [] });
  // Blobs from git (HEAD / origin/main), own pushes, known or already quarantined: silent.
  for (const blob of ['head', 'origin', 'own', 'known', 'quarantined']) {
    const g0 = gitCalls;
    r = trackedFilesLookReverted(meta, seed([file('data/documentaries.json', later, blob), file('docs/data/documentaries.json', later, blob)]), null);
    assert.deepEqual(r, { reverted: false, signals: [], loneEdits: [] }, blob);
    if (blob === 'own' || blob === 'known' || blob === 'quarantined') assert.equal(gitCalls, g0, `${blob}: no git needed`);
  }
  // A lone newer unknown file: an agent's edit, not a revert.
  r = trackedFilesLookReverted(meta, seed([file('data/documentaries.json', later, 'hand'), file('docs/data/documentaries.json', T0 - 5, 'x')]), null);
  assert.deepEqual(r, { reverted: false, signals: [], loneEdits: ['/repo/data/documentaries.json'] });
  // (b1) a compare-shadow boot line after the last write.
  const since: number[] = [];
  r = trackedFilesLookReverted(meta, seed([], { shadowBootAfter: (s: number) => (since.push(s), true) }), null);
  assert.deepEqual(r.signals, ['shadow-boot']);
  assert.deepEqual(since, [T0]);
  // (b2) OWNER.json of a P1.2 process started after the last write (no codePhase); P1.3 owners are not a signal.
  const owner = (startedAt: number, codePhase?: string): OwnerInfo => ({ checkoutPath: '/c', pid: 9, procStartTime: '', bootSessionUuid: '', startedAt, storeVersion: 1, ...(codePhase ? { codePhase } : {}) });
  assert.deepEqual(trackedFilesLookReverted(meta, seed([]), owner(later)).signals, ['owner-file']);
  assert.deepEqual(trackedFilesLookReverted(meta, seed([]), owner(later, CODE_PHASE)).signals, []);
  assert.deepEqual(trackedFilesLookReverted(meta, seed([]), owner(T0 - 1)).signals, []);
  // A throwing helper is never a signal.
  assert.equal(trackedFilesLookReverted(meta, seed([], { shadowBootAfter: () => { throw new Error('x'); } }), null).reverted, false);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.14 deleteDoc (J13), §9.15 probeWrite (J4)
// ---------------------------------------------------------------------------------------------------------------

test('deleteDoc: journal-pending on a failed append, kept tombstone, journaled after the next append; a later Pages tombstone changes nothing', () => {
  const env = setup();
  const tomb = new DocTombstones(path.join(env.storeDir, 'tombstones.json'), path.join(env.root, 'deleted'), { now: () => env.clock.t, log: () => {} });
  const store = env.make({ tombstones: tomb });
  store.boot(env.seedSource);
  const r = withFaults(
    (op) => {
      if (op === 'append') throw new Error('EIO');
    },
    () => store.deleteDoc('doc-b', { ...ctxA, by: 'mac' })
  );
  assert.deepEqual(r, { status: 'journal-pending', tombstoneAdded: true });
  assert.ok(tomb.has('doc-b'));
  assert.equal(store.peek('doc-b'), undefined);
  assert.ok(!store.projectionText().includes('"doc-b"'));
  assert.ok(!store.listJson().includes('"doc-b"'));
  assert.deepEqual(tomb.newestKeptContent('doc-b').topic, 'Paris', 'the stored content is kept in deleted/');
  // A Pages tombstone of the same doc arrives (the bug of J13: an undelete would have outweighed it forever).
  env.clock.t += 5000;
  assert.deepEqual(tomb.ingestRemote({ tombstones: [{ id: 'doc-b', deletedAt: new Date(env.clock.t).toISOString() }] }), []);
  assert.ok(tomb.has('doc-b'));
  assert.ok(!tomb.forAnswers().undeleted.includes('doc-b'));
  // The next successful append journals the delete.
  edit(store, 'doc-a', (d) => (d.topic = 'next write'));
  assert.equal(store.journal.readDoc('doc-b').lines.at(-1)!.mark, 'delete');
  assert.equal(store.journalPendingDeletes(), 0, 'nothing left');
  // Invalid id and ids the store does not hold.
  assert.deepEqual(store.deleteDoc('../bad', ctxA), { status: 'invalid-id' });
  assert.deepEqual(store.deleteDoc('pages-only', ctxA), { status: 'not-found', tombstoneAdded: true });
  assert.ok(tomb.has('pages-only'));
  assert.deepEqual(store.deleteDoc('pages-only', ctxA), { status: 'not-found', tombstoneAdded: false });
});

test('deleteDoc while paused: the tombstone hides the doc at once; the unpause journals it; journalPendingDeletes on demand', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.setWritesPaused(true);
  assert.equal(store.deleteDoc('doc-c', ctxA).status, 'journal-pending');
  assert.equal(store.peek('doc-c'), undefined);
  assert.equal(store.journalPendingDeletes(), 0, 'still paused');
  store.setWritesPaused(false);
  const last = store.journal.readDoc('doc-c').lines.at(-1)!;
  assert.equal(last.mark, 'delete');
  assert.deepEqual(last.origin, ctxA.origin);
  // On demand: a remote tombstone ingested while the journal failed.
  store.tombstones.add({ id: 'doc-b', title: 'B', by: 'github' });
  assert.equal(store.journalPendingDeletes({ origin: { kind: 'server', actor: 'store:pending' } }), 1);
  assert.equal(store.journal.readDoc('doc-b').lines.at(-1)!.origin.actor, 'store:pending');
  // After a restart nothing is lost: the tombstone still hides it.
  store.flushSync();
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.peek('doc-b'), undefined);
  assert.equal(s2.peek('doc-c'), undefined);
});

test('a delete still waiting at shutdown is journaled after the restart (§9.14), attributed to the restart', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.setWritesPaused(true);
  assert.equal(store.deleteDoc('doc-c', ctxA).status, 'journal-pending');
  store.flushSync();
  // Restart while the delete still waits (the pause is a config flag; this process starts unpaused).
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.peek('doc-c'), undefined, 'hidden at once');
  assert.ok(!s2.unavailableDocs().some((u) => u.docId === 'doc-c'), 'never reported as unavailable');
  assert.ok(!s2.journal.readDoc('doc-c').lines.some((l) => l.mark === 'delete'), 'not journaled yet');
  assert.equal(s2.journalPendingDeletes(), 1);
  const last = s2.journal.readDoc('doc-c').lines.at(-1)!;
  assert.equal(last.mark, 'delete');
  assert.equal(last.origin.actor, 'store:delete-pending-at-restart');
  // The next boot loads nothing for it and has nothing pending; undelete still brings it back.
  s2.flushSync();
  const s3 = env.make();
  s3.boot(env.seedSource);
  assert.equal(s3.journalPendingDeletes(), 0);
  assert.equal(s3.undeleteDoc('doc-c', ctxA).status, 'applied');
  assert.equal(s3.peek('doc-c')?.title, 'C');
});

test('deleteDoc of an unavailable doc keeps its last good bytes in deleted/ and hides it from the projection', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-b', (d) => (d.topic = 'last good'));
  s1.flushSync();
  const file = s1.journal.files('doc-b').at(-1)!;
  fs.writeFileSync(file, `garbage\n${fs.readFileSync(file, 'utf8')}`);
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(s2.isUnavailable('doc-b'));
  assert.equal(s2.unavailableLastGood('doc-b')!.doc.topic, 'last good');
  assert.deepEqual(s2.unavailableLastGoodDocs().map((d) => d.id), ['doc-b']);
  assert.deepEqual(s2.docIndex().find((d) => d.id === 'doc-b'), { id: 'doc-b', title: 'B', rev: s2.unavailableLastGood('doc-b')!.doc.rev, updatedAt: s2.unavailableLastGood('doc-b')!.updatedAt, unavailable: true });
  assert.ok(s2.projectionText().includes('"last good"'));
  assert.deepEqual(s2.deleteDoc('doc-b', ctxA), { status: 'not-found', tombstoneAdded: true });
  assert.equal(s2.tombstones.newestKeptContent('doc-b').topic, 'last good');
  assert.ok(!s2.projectionText().includes('"last good"'));
  assert.equal(s2.unavailableLastGood('doc-b'), null);
  assert.equal(s2.pushesMustPause, false);
  // Undeleted, it comes back once (never beside its old last good bytes).
  assert.equal(s2.undeleteDoc('doc-b', ctxA).status, 'applied');
  assert.equal(JSON.parse(s2.projectionText()).filter((d: any) => d.id === 'doc-b').length, 1);
  assert.equal(JSON.parse(s2.listJson()).filter((d: any) => d.id === 'doc-b').length, 1);
  assert.equal(s2.peek('doc-b')!.topic, 'last good');
  assert.equal(s2.isUnavailable('doc-b'), false);
});

test('probeWrite clears degraded with no user write; it fails while the journal still cannot be written', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  let broken = true;
  setFsFaultInjector((op, p) => {
    if (broken && (op === 'append' || op === 'write') && p.includes(`${path.sep}journal${path.sep}`)) throw new Error('EIO');
  });
  try {
    const res = edit(store, 'doc-a', (d) => (d.topic = 'not saved'));
    assert.equal(res.failed.length, 1);
    assert.match(store.degraded, /no se pudo escribir el diario/);
    assert.equal(store.probeWrite(), false);
    assert.ok(store.degraded);
    broken = false;
    assert.equal(store.probeWrite(), true);
    assert.equal(store.degraded, '');
  } finally {
    setFsFaultInjector(null);
  }
  assert.ok(!fs.readdirSync(path.join(env.storeDir, 'journal')).some((f) => f.startsWith('.probe')), 'no probe file left');
});

// ---------------------------------------------------------------------------------------------------------------
// §9.16 index and compaction per doc (J27, J28)
// ---------------------------------------------------------------------------------------------------------------

test('buildIndex with 200 000 journal lines for one doc: no RangeError, the index is ready', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const journalDir = path.join(env.storeDir, 'journal', 'doc-big');
  fs.mkdirSync(journalDir, { recursive: true });
  const N = 200_000;
  const at = env.clock.t - 1000;
  const parts: string[] = [];
  for (let i = 1; i <= N; i++) {
    parts.push(`{"seq":${i},"rev":${i},"docId":"doc-big","at":${at},"origin":{"kind":"tab"},"ops":[{"p":["topic"],"k":"set","ph":"${i - 1}","nh":"${i}"}]}`);
  }
  fs.writeFileSync(path.join(journalDir, '2026-12.jsonl'), `${parts.join('\n')}\n`);
  store.buildIndex();
  assert.equal(store.indexError, null);
  assert.equal(store.index.ready, true);
  assert.equal(store.index.entries('doc-big', ['topic']).length, N);
});

test('buildIndexAsync: one doc per step; commits to indexed and not-yet-indexed docs during the build all end up indexed', async () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  edit(store, 'doc-a', (d) => (d.topic = 'a1'));
  edit(store, 'doc-c', (d) => (d.topic = 'c1'));
  const ids = store.journal.docIds();
  const seen: string[] = [];
  const s2 = env.make({ onJournaled: (line: any) => seen.push(line.docId) });
  s2.boot(env.seedSource);
  const job = s2.buildIndexAsync();
  assert.equal(s2.index.ready, false);
  assert.equal(s2.buildIndexAsync(), job, 'one build at a time');
  await new Promise<void>((r) => setImmediate(r)); // the build indexed its first doc
  const first = ids[0];
  const last = ids[ids.length - 1];
  assert.ok(s2.index.isIndexed(first));
  assert.ok(!s2.index.isIndexed(last));
  edit(s2, first, (d) => (d.topic = 'during the build, indexed'));
  edit(s2, last, (d) => (d.topic = 'during the build, not indexed yet'));
  s2.createDoc({ id: 'doc-new', title: 'N', topic: 'created during the build' }, ctxA);
  assert.deepEqual(seen, [first], 'onJournaled only for an indexed doc');
  await job;
  assert.equal(s2.index.ready, true);
  assert.equal(s2.indexError, null);
  const after = (id: string) => s2.index.entries(id, ['topic']).map((e) => e.rev);
  const viaAsync = { first: after(first), last: after(last), created: after('doc-new') };
  s2.buildIndex();
  assert.deepEqual({ first: after(first), last: after(last), created: after('doc-new') }, viaAsync, 'same as a full synchronous build');
  assert.ok(viaAsync.created.length === 1 && viaAsync.last.length >= 1);
});

test('buildIndexAsync reads a long journal over several steps; a commit made meanwhile is indexed once, without a detector call', async () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  // 9 000 older lines of doc-a (below its checkpoint rev, as after normal checkpointing).
  const file = s1.journal.files('doc-a').at(-1)!;
  const rev0 = s1.peek('doc-a')!.rev as number;
  const N = 9000;
  const rows: string[] = [];
  for (let i = 0; i < N; i++) {
    const rev = rev0 - N + i;
    rows.push(JSON.stringify({ seq: rev, rev, docId: 'doc-a', at: env.clock.t - 60_000, origin: { kind: 'tab', actor: 'tab' }, ops: [{ p: ['voiceoverScript'], k: 'set', ph: `${i}`, nh: `${i + 1}` }] }));
  }
  fs.writeFileSync(file, `${rows.join('\n')}\n${fs.readFileSync(file, 'utf8')}`);
  const detector: number[] = [];
  const s2 = env.make({ onJournaled: (line: any) => detector.push(line.rev) });
  s2.boot(env.seedSource);
  const job = s2.buildIndexAsync();
  let turns = 0;
  while (!s2.index.isBuilding('doc-a') && turns++ < 50) await new Promise<void>((r) => setImmediate(r));
  assert.ok(s2.index.isBuilding('doc-a'), 'doc-a is read over several steps');
  assert.equal(s2.index.isIndexed('doc-a'), false);
  edit(s2, 'doc-a', (d) => (d.topic = 'during the read'));
  const newRev = s2.peek('doc-a')!.rev as number;
  assert.deepEqual(detector, [], 'no detector call while the doc’s index is partial');
  await job;
  assert.equal(s2.index.ready, true);
  assert.equal(s2.index.entries('doc-a', ['voiceoverScript']).length, N);
  assert.deepEqual(s2.index.entries('doc-a', ['topic']).map((e) => e.rev), [newRev], 'the commit is indexed exactly once');
  edit(s2, 'doc-a', (d) => (d.topic = 'after the build'));
  assert.equal(detector.length, 1);
  // A synchronous build started meanwhile takes over (the async one stops).
  const s3 = env.make();
  s3.boot(env.seedSource);
  const job3 = s3.buildIndexAsync();
  await new Promise<void>((r) => setImmediate(r));
  s3.buildIndex();
  await job3;
  assert.equal(s3.index.ready, true);
  assert.equal(s3.index.entries('doc-a', ['voiceoverScript']).length, N);
});

test('onJournaled runs after the append, before the line enters the index, only for an indexed doc', () => {
  const env = setup();
  const calls: Array<{ docId: string; before: number; rev: number }> = [];
  const store = env.make({
    onJournaled: (line: any, index: LeafIndex) => calls.push({ docId: line.docId, before: index.entries(line.docId, ['topic']).length, rev: line.rev }),
  });
  store.boot(env.seedSource);
  edit(store, 'doc-a', (d) => (d.topic = 'before the index'));
  assert.deepEqual(calls, []);
  store.buildIndex();
  edit(store, 'doc-a', (d) => (d.topic = 'after the index'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].before, 1, 'the new line is not in the index yet');
  assert.equal(store.index.entries('doc-a', ['topic']).length, 2);
  // A throwing hook never fails the commit.
  const s2 = env.make({ onJournaled: () => { throw new Error('hook'); } });
  s2.boot(env.seedSource);
  s2.buildIndex();
  assert.deepEqual(edit(s2, 'doc-b', (d) => (d.topic = 'x')).failed, []);
});

test('compactAsync compacts per doc and never collects a blob written during it', async () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  for (let i = 1; i <= 4; i++) {
    env.clock.t += 60_000;
    edit(store, 'doc-a', (d) => (d.topic = BIG(`T${i}`)));
  }
  env.clock.t += 11 * 60_000;
  store.flushCheckpoints();
  edit(store, 'doc-a', (d) => (d.title = 'A2'), ctxB);
  store.flushCheckpoints();
  const job = store.compactAsync();
  assert.equal(store.compactAsync(), job, 'one run at a time');
  await new Promise<void>((r) => setImmediate(r));
  // A commit with a new blob value lands between two docs of the compaction.
  edit(store, 'doc-c', (d) => (d.topic = BIG('written during the compaction')));
  const op = store.journal.readDoc('doc-c').lines.at(-1)!.ops.find((o) => o.p[0] === 'topic')!;
  const sha = (op.nv as any).$blob as string;
  assert.ok(store.blobs.has(sha));
  const r = await job;
  assert.ok(r.dropped > 0 && r.filesRewritten.length > 0);
  assert.ok(r.blobsDeleted > 0, 'the burst’s intermediate blobs were collected');
  assert.ok(store.blobs.has(sha), 'the blob written during the compaction is kept');
  store.flushSync();
  const s2 = env.make();
  assert.deepEqual(s2.boot(env.seedSource).unavailable, []);
  assert.equal((s2.peek('doc-c')!.topic as string).slice(0, 29), 'written during the compaction');
});

test('compaction prunes the index for deleted month files instead of rebuilding it', () => {
  const env = setup({ t0: Date.parse('2026-10-05T10:00:00.000Z') });
  const store = env.make();
  store.boot(env.seedSource);
  store.buildIndex();
  edit(store, 'doc-a', (d) => (d.topic = 'October'));
  env.clock.t = T0;
  edit(store, 'doc-a', (d) => (d.topic = 'December'));
  store.flushCheckpoints();
  edit(store, 'doc-a', (d) => (d.title = 'A·'), ctxB);
  store.flushCheckpoints();
  assert.equal(store.index.entries('doc-a', ['topic']).length, 2);
  const r = store.compact();
  assert.ok(r.filesDeleted.some((f) => f.endsWith('2026-10.jsonl')));
  assert.deepEqual(store.index.entries('doc-a', ['topic']).map((e) => e.at), [T0], 'the October entry is gone');
  assert.equal(store.index.ready, true);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.17 bounded reads (J26)
// ---------------------------------------------------------------------------------------------------------------

test('historyScan: newest first across month files, stops at limit, truncated, path filter, maxScan', () => {
  const env = setup({ t0: Date.parse('2026-11-20T10:00:00.000Z') });
  const store = env.make();
  store.boot(env.seedSource);
  for (let i = 1; i <= 3; i++) {
    env.clock.t += 60_000;
    edit(store, 'doc-b', (d) => (d.topic = `nov ${i}`));
  }
  env.clock.t = T0;
  for (let i = 1; i <= 3; i++) {
    env.clock.t += 60_000;
    edit(store, 'doc-b', (d) => (i === 2 ? (d.title = 'B dec') : (d.topic = `dec ${i}`)));
  }
  assert.equal(store.journal.files('doc-b').length, 2);
  const all = store.journal.readDoc('doc-b').lines.map((l) => l.rev).reverse();
  const top = store.historyScan('doc-b', { limit: 4 });
  assert.deepEqual(top.lines.map((l) => l.rev), all.slice(0, 4));
  assert.equal(top.truncated, true);
  const everything = store.historyScan('doc-b', { limit: 500 });
  assert.equal(everything.truncated, false);
  assert.deepEqual(everything.lines.map((l) => l.rev), all);
  const topic = store.historyScan('doc-b', { path: ['topic'], limit: 3 });
  assert.equal(topic.lines.length, 3);
  assert.ok(topic.lines.every((l) => l.ops.some((o) => o.p[0] === 'topic')));
  assert.equal(store.historyScan('doc-b', { maxScan: 2 }).truncated, true);
  assert.equal(store.historyScan('doc-b', { maxScan: 2 }).lines.length, 2);
  // history() keeps its signature and unbounded default.
  assert.deepEqual(store.history('doc-b').map((l) => l.rev), all);
  assert.deepEqual(store.history('doc-b', { limit: 1 }).map((l) => l.rev), [all[0]]);
});

test('docAtRev with paths undoes only those paths and never decodes the others; budgets refuse with «demasiado historial»', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const rev0 = store.peek('doc-a')!.rev as number;
  for (let i = 1; i <= 3; i++) {
    env.clock.t += 60_000;
    edit(store, 'doc-a', (d) => {
      d.topic = `topic ${i}`;
      d.title = BIG(`title ${i}`);
    });
  }
  const at = store.docAtRev('doc-a', rev0, { paths: [['topic']] });
  assert.equal(at.doc!.topic, 'Roma');
  assert.ok(at.exact);
  // The title blobs are gone: a full docAtRev must decode them, the topic-only one never does.
  for (const f of fs.readdirSync(path.join(env.storeDir, 'blobs'), { recursive: true }) as string[]) {
    const p = path.join(env.storeDir, 'blobs', f);
    if (fs.statSync(p).isFile()) fs.unlinkSync(p);
  }
  assert.throws(() => store.docAtRev('doc-a', rev0), /Falta el blob/);
  assert.equal(store.docAtRev('doc-a', rev0, { paths: [['topic']] }).doc!.topic, 'Roma');
  // An ancestor path counts: ['promptConfig'] covers ['promptConfig','K'].
  edit(store, 'doc-c', (d) => (d.promptConfig = { K: 'v' }));
  const before = store.docAtRev('doc-c', store.peek('doc-c')!.rev as number - 1, { paths: [['promptConfig', 'K']] });
  assert.deepEqual(before.doc!.promptConfig, {});
  // Budgets.
  assert.throws(() => store.docAtRev('doc-a', rev0, { paths: [['topic']], budget: { maxLines: 2, maxBlobBytes: 1e9 } }), (e: any) => e instanceof TooMuchHistoryError && /^demasiado historial/.test(e.message));
  edit(store, 'doc-b', (d) => (d.topic = BIG('b1')));
  edit(store, 'doc-b', (d) => (d.topic = BIG('b2')));
  const revB = store.peek('doc-b')!.rev as number;
  edit(store, 'doc-b', (d) => (d.topic = BIG('b3')));
  assert.throws(() => store.docAtRev('doc-b', revB - 1, { budget: { maxLines: 100, maxBlobBytes: 6000 } }), TooMuchHistoryError);
  assert.equal(store.docAtRev('doc-b', revB - 1, { budget: DEFAULT_HISTORY_BUDGET }).doc!.topic, BIG('b1'));
  assert.throws(() => store.restore('doc-b', revB - 1, { budget: { maxLines: 1, maxBlobBytes: 1e9 } }, ctxA), TooMuchHistoryError);
  assert.throws(
    () => store.proposeForeignImport(store.projectionText().replace('"Lima"', '"Lima file"'), { mtimeMs: 0, budget: { maxLines: 1, maxBlobBytes: 1e9 } }),
    TooMuchHistoryError
  );
  assert.deepEqual(DEFAULT_HISTORY_BUDGET, { maxLines: 20_000, maxBlobBytes: 200 * 2 ** 20 });
});

test('import-foreign base search: the newest line at or before the file time, reading month files newest first', () => {
  const env = setup({ t0: Date.parse('2026-11-20T10:00:00.000Z') });
  const store = env.make();
  store.boot(env.seedSource);
  env.clock.t += 60_000;
  edit(store, 'doc-b', (d) => (d.topic = 'november'));
  const novSeq = store.seq;
  store.flushSync();
  const novText = fs.readFileSync(env.projectionPath, 'utf8');
  const novAt = env.clock.t;
  env.clock.t = T0;
  edit(store, 'doc-b', (d) => (d.topic = 'december'));
  const file = JSON.parse(novText);
  file.find((d: any) => d.id === 'doc-c').topic = 'edited in the old copy';
  const proposal = store.proposeForeignImport(JSON.stringify(file, null, 2), { mtimeMs: novAt + 1 });
  assert.equal(proposal.baseSource, 'mtime');
  assert.equal(proposal.baseSeq, novSeq, 'the November edit, not the December one (a later month file is skipped)');
  assert.deepEqual(proposal.items.map((i) => `${i.docId}:${i.path.join('/')}:${i.direction}`), ['doc-c:topic:file-change']);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.18 cached strings and the compact precheck (J30, J33)
// ---------------------------------------------------------------------------------------------------------------

test('projectionText and listJson are cached per (generation, tombstones version); a tombstone add changes both', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const g0 = store.generation;
  const text0 = store.projectionText();
  const cache0 = (store as any).projectionCache;
  const list0 = store.listJson();
  assert.equal(list0, JSON.stringify(JSON.parse(text0)), 'listJson is the compact form of the projection list');
  assert.equal(store.projectionText(), text0);
  assert.equal((store as any).projectionCache, cache0, 'served from the cache, not rebuilt');
  // A commit: new generation, both change.
  edit(store, 'doc-a', (d) => (d.topic = 'Roma 2'));
  assert.ok(store.generation > g0);
  assert.notEqual(store.projectionText(), text0);
  assert.equal(store.listJson(), JSON.stringify(JSON.parse(store.projectionText())));
  // A tombstone added from outside the store (GitHub): no store write, yet both hide the doc.
  const g1 = store.generation;
  const text1 = store.projectionText();
  const list1 = store.listJson();
  store.tombstones.add({ id: 'doc-c', title: 'C', by: 'github' });
  assert.equal(store.generation, g1);
  assert.notEqual(store.projectionText(), text1);
  assert.notEqual(store.listJson(), list1);
  assert.ok(!store.listJson().includes('"doc-c"'));
  assert.equal(store.listJson(), JSON.stringify(JSON.parse(store.projectionText())));
  // A byte-identical write changes nothing.
  const g2 = store.generation;
  store.commitLegacyList(store.readClones(), ctxA);
  assert.equal(store.generation, g2);
});

test('the compact precheck: unchanged clones match without a canonical pass; a reordered doc or a transient key falls back correctly', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const clones = store.readClones();
  const sameCompact = (raw: any) => (store as any).sameCompact(raw, (store as any).docs.get(raw.id));
  assert.ok(clones.every((d) => sameCompact(d)), 'every unchanged clone passes the precheck');
  // A clone without rev passes too (rev is put back in its place).
  const noRev = { ...clones[0] };
  delete (noRev as any).rev;
  assert.ok(sameCompact(noRev));
  // Another top-level key order: the precheck says no, the canonical compare says "same content", and the stored doc
  // takes the writer's order (today's file behaviour), with no journal line.
  const seq = store.seq;
  const a = store.readClones().find((d) => d.id === 'doc-a')!;
  const reordered: any = { title: a.title, id: a.id };
  for (const k of Object.keys(a)) if (!(k in reordered)) reordered[k] = (a as any)[k];
  assert.equal(sameCompact(reordered), false);
  const r = store.commitLegacyList([reordered], ctxA);
  assert.deepEqual([r.changed.length, r.unchanged], [0, 1]);
  assert.equal(store.seq, seq);
  assert.deepEqual(Object.keys(store.peek('doc-a')!).slice(0, 2), ['title', 'id']);
  // A transient `_` key: precheck no, canonical yes, nothing stored.
  const b: any = store.readClones().find((d) => d.id === 'doc-b')!;
  b._notSaved = true;
  assert.equal(sameCompact(b), false);
  assert.deepEqual(store.commitLegacyList([b], ctxA).unchanged, 1);
  assert.ok(!('_notSaved' in store.peek('doc-b')!));
  // A real change still commits.
  b.topic = 'changed';
  assert.equal(store.commitLegacyList([b], ctxA).changed.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// §9.19-9.21 exportLive, adoptLiveAsLegacyBase, markLegacyWrite, quarantinedTrackedShas
// ---------------------------------------------------------------------------------------------------------------

test('exportLive keeps a foreign/ copy before overwriting a file the store never wrote; not for a ring projection', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  // data/live is a ring entry: no copy.
  const r1 = DocStore.exportLive(env.baseOpts() as any);
  assert.equal(r1.keptCopy, undefined);
  assert.deepEqual(foreignFiles(env.foreignDir), []);
  // Back to `on`, then a hand edit while the store is stopped (lastWriter store): the export keeps it first.
  const s2 = env.make();
  s2.boot(env.seedSource);
  s2.flushSync();
  const edited = fs.readFileSync(env.projectionPath, 'utf8').replace('"topic": "Lima"', '"topic": "hand edit"');
  fs.writeFileSync(env.projectionPath, edited);
  const r2 = DocStore.exportLive(env.baseOpts() as any);
  assert.ok(r2.keptCopy);
  assert.match(path.basename(r2.keptCopy!), /^antes-de-exportar-/);
  assert.equal(gunzipFile(r2.keptCopy!), edited);
  assert.ok(!fs.readFileSync(env.projectionPath, 'utf8').includes('hand edit'));
  const meta = readMeta(env.storeDir);
  assert.equal(meta.lastWriter, 'legacy');
  assert.equal(meta.legacyBase!.hash, r2.hash);
  assert.equal(meta.projectionHashes[0].hash, r2.hash);
  assert.deepEqual(readMeta(env.storeDir, true), meta, '.bak written too');
  // An export to another target that does not exist yet: nothing to keep.
  const target = path.join(env.root, 'export.json');
  const r3 = DocStore.exportLive(env.baseOpts() as any, target);
  assert.equal(r3.keptCopy, undefined);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(env.projectionPath, 'utf8'));
});

test('adoptLiveAsLegacyBase records a ring projection as the legacy base; anything else gives null', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const ring = s1.getMeta()!.projectionHashes[0];
  env.clock.t += 1000;
  assert.deepEqual(DocStore.adoptLiveAsLegacyBase(env.baseOpts() as any), { hash: ring.hash, seq: ring.seq });
  const meta = readMeta(env.storeDir);
  assert.deepEqual(meta.legacyBase, { hash: ring.hash, seq: ring.seq });
  assert.equal(meta.lastWriter, 'legacy');
  assert.equal(meta.lastWriteAt, env.clock.t);
  assert.deepEqual(readMeta(env.storeDir, true).legacyBase, meta.legacyBase);
  // markLegacyWrite now has a base to stand on.
  DocStore.markLegacyWrite(env.storeDir, env.clock.t + 5);
  assert.equal(readMeta(env.storeDir).lastWriteAt, env.clock.t + 5);
  // A legacy edit, then the next `on` boot imports it three-way.
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy.find((d: any) => d.id === 'doc-c').topic = 'legacy on data/live';
  fs.writeFileSync(env.projectionPath, JSON.stringify(legacy, null, 2));
  assert.equal(DocStore.adoptLiveAsLegacyBase(env.baseOpts() as any), null, 'not a ring projection any more');
  const s2 = env.make();
  assert.equal(s2.boot(env.seedSource).projection, 'imported');
  assert.equal(s2.peek('doc-c')!.topic, 'legacy on data/live');
  // markLegacyWrite without a base refuses (no legacy write without a recorded base).
  assert.throws(() => DocStore.markLegacyWrite(env.storeDir), /base registrada/);
  fs.writeFileSync(env.projectionPath, 'not json');
  assert.equal(DocStore.adoptLiveAsLegacyBase(env.baseOpts() as any), null);
});

test('quarantinedTrackedShas: noted once, persisted with meta (ring 200), known after a restart', () => {
  const env = setup();
  setNoSyncRoot(env.root); // 210 meta saves: the ring is checked here, durability elsewhere
  const s1 = env.make();
  s1.boot(env.seedSource);
  const sha = gitBlobSha('[{"id":"hand"}]');
  assert.equal(s1.isQuarantinedTrackedSha(sha), false);
  s1.noteQuarantinedTrackedSha(sha);
  s1.noteQuarantinedTrackedSha(sha);
  assert.deepEqual(readMeta(env.storeDir).quarantinedTrackedShas, [sha]);
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.equal(s2.isQuarantinedTrackedSha(sha), true);
  for (let i = 0; i < 210; i++) s2.noteQuarantinedTrackedSha(`sha-${i}`);
  assert.equal(s2.getMeta()!.quarantinedTrackedShas!.length, 200);
  assert.equal(s2.isQuarantinedTrackedSha('sha-209'), true);
  assert.equal(s2.isQuarantinedTrackedSha(sha), false, 'the oldest left the ring');
});

// ---------------------------------------------------------------------------------------------------------------
// §9.6 not-saved ring (J2, J16), §9.7 disk guard, §9.22 alerts, §9.5 foreign copies, §9.11 seq
// ---------------------------------------------------------------------------------------------------------------

test('the shared NotSavedRing keeps bodies only for failed appends; 64 MB cap, oldest bodies dropped first', () => {
  const ring = new NotSavedRing({ max: 5, maxBodyBytes: 100 });
  for (let i = 0; i < 4; i++) ring.push({ at: i, reason: 'r', docId: `d${i}`, bytes: 40, file: null, body: 'x'.repeat(40) });
  assert.equal(ring.bodyBytes, 80);
  assert.deepEqual(ring.entries().map((e) => [e.docId, !!e.body]), [['d0', false], ['d1', false], ['d2', true], ['d3', true]]);
  for (let i = 4; i < 8; i++) ring.push({ at: i, reason: 'r', docId: `d${i}`, bytes: 1, file: '/f' });
  assert.deepEqual(ring.entries().map((e) => e.docId), ['d3', 'd4', 'd5', 'd6', 'd7']);
  assert.equal(ring.bodyBytes, 40);
  assert.equal(new NotSavedRing().entries().length, 0);
  // Through the store: the writer's result decides.
  const env = setup();
  let ok = true;
  const shared = new NotSavedRing();
  const store = env.make({
    notSavedRing: shared,
    notSaved: () => ({ ok, file: ok ? '/ns/day.jsonl' : null, offset: 0, bytes: 10, bodyOmitted: false }),
  });
  store.boot(env.seedSource);
  store.setWritesPaused(true);
  edit(store, 'doc-a', (d) => (d.topic = 'kept on disk'));
  ok = false;
  edit(store, 'doc-b', (d) => (d.topic = 'kept nowhere on disk'));
  const entries = store.recentNotSaved();
  assert.equal(shared.entries().length, 2);
  const a = entries.find((e) => e.docId === 'doc-a')!;
  const b = entries.find((e) => e.docId === 'doc-b')!;
  assert.deepEqual([a.file, a.body, a.route], ['/ns/day.jsonl', undefined, 'PUT /api/documentaries/doc-a']);
  assert.equal(b.file, null);
  assert.deepEqual(JSON.parse(b.body!).changed, { topic: 'kept nowhere on disk' });
  // Without a writer the ring keeps the body too.
  const s2 = env.make({ notSaved: undefined });
  s2.boot(env.seedSource);
  s2.setWritesPaused(true);
  edit(s2, 'doc-c', (d) => (d.topic = 'no writer'));
  assert.ok(s2.recentNotSaved()[0].body!.includes('no writer'));
});

test('refusals log only the changed top-level keys of a doc the store holds; the whole doc otherwise (J16)', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  store.setWritesPaused(true);
  const l = store.readClones();
  const a: any = l.find((d) => d.id === 'doc-a');
  a.topic = 'new topic';
  delete a.promptConfig;
  a.clips[0].videoPrompt = 'v1 edited';
  l.push({ id: 'doc-new', title: 'New' } as any);
  store.commitLegacyList(l, ctxA);
  const ea = env.notSaved.find((e) => e.docId === 'doc-a');
  assert.deepEqual(Object.keys(ea.changed).sort(), ['clips', 'promptConfig', 'topic']);
  assert.deepEqual(ea.changed.promptConfig, { $removed: true });
  assert.equal(ea.value, undefined);
  assert.equal(ea.route, 'PUT /api/documentaries/doc-a');
  const en = env.notSaved.find((e) => e.docId === 'doc-new');
  assert.deepEqual(en.value, { id: 'doc-new', title: 'New' });
});

test('the disk guard alerts once per episode; the runtime external-edit quarantine alerts', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const GB = 1024 ** 3;
  for (const free of [9.5, 9.4, 9.3, 9.2]) store.checkDiskGuard({ freeBytes: free * GB, storeBytes: 1 });
  assert.equal(env.alerts.filter((a) => a.kind === 'disk-guard').length, 1);
  assert.match(store.storeWarning, /9\.2 GB/);
  store.checkDiskGuard({ freeBytes: 50 * GB, storeBytes: 1 });
  assert.equal(store.storeWarning, '');
  store.checkDiskGuard({ freeBytes: 8 * GB, storeBytes: 1 });
  assert.equal(env.alerts.filter((a) => a.kind === 'disk-guard').length, 2, 'a new episode');
  // External edit of data/live at runtime.
  fs.writeFileSync(env.projectionPath, fs.readFileSync(env.projectionPath, 'utf8').replace('"Lima"', '"Hand"'));
  assert.equal(store.checkExternalEdits(), 'settling');
  env.clock.t += 11_000;
  assert.equal(store.checkExternalEdits(), 'quarantined');
  assert.deepEqual(env.alerts.filter((a) => a.kind === 'external-edit').map((a) => a.message), ['Edición externa de data/live ignorada; copia en foreign/']);
  // The boot-time quarantine is reported in the boot report only (LiveDocs alerts).
  store.flushSync();
  fs.writeFileSync(env.projectionPath, fs.readFileSync(env.projectionPath, 'utf8').replace('"Lima"', '"Offline"'));
  const s2 = env.make();
  assert.equal(s2.boot(env.seedSource).projection, 'quarantined');
  assert.equal(env.alerts.filter((a) => a.kind === 'external-edit').length, 1);
});

test('writeForeignCopy: gzip, never overwrites, dedupe by sha prefix against the newest copy of that label', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-'));
  let t = 1000;
  const now = () => t;
  const a = writeForeignCopy(dir, 'AAA', 'import-foreign', { now });
  const b = writeForeignCopy(dir, 'BBB', 'import-foreign', { now }); // same ms: a second file
  assert.notEqual(a, b);
  assert.equal(gunzipFile(a), 'AAA');
  assert.equal(gunzipFile(b), 'BBB');
  t = 2000;
  const d1 = writeForeignCopy(dir, Buffer.from('same bytes'), 'codigo-revertido', { now, dedupe: true });
  assert.match(path.basename(d1), /^codigo-revertido-2000-[0-9a-f]{12}\.json\.gz$/);
  t = 3000;
  assert.equal(writeForeignCopy(dir, 'same bytes', 'codigo-revertido', { now, dedupe: true }), d1, 'identical newest copy: skipped');
  const d2 = writeForeignCopy(dir, 'other bytes', 'codigo-revertido', { now, dedupe: true });
  assert.notEqual(d2, d1);
  t = 4000;
  const d3 = writeForeignCopy(dir, 'same bytes', 'codigo-revertido', { now, dedupe: true });
  assert.notEqual(d3, d1, 'only the newest copy counts');
  assert.equal(fs.readdirSync(dir).length, 5);
});

test('normal boot: seq above every checkpoint rev and journal line; data/live not rewritten when already exact', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-a', (d) => (d.topic = 'T1'));
  s1.flushSync();
  const cpRev = s1.peek('doc-a')!.rev as number;
  // The journal lost its lines above the checkpoint's rev (pruned by hand): seq still lands above the checkpoint.
  fs.rmSync(path.join(env.storeDir, 'journal', 'doc-a'), { recursive: true });
  const meta = readMeta(env.storeDir);
  meta.seq = 1;
  fs.writeFileSync(path.join(env.storeDir, 'meta.json'), JSON.stringify(meta));
  env.clock.t = 0; // a clock far in the past: now + 100000 is below the revs
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(s2.seq >= cpRev, `${s2.seq} ≥ ${cpRev}`);
  // A clean restart: data/live already holds these exact bytes → not written again (its mtime does not move).
  s2.flushSync();
  const before = fs.statSync(env.projectionPath).mtimeMs;
  const writes: string[] = [];
  const s3 = env.make();
  const rep = withFaults((op, p) => op === 'write' && writes.push(path.basename(p)), () => s3.boot(env.seedSource));
  assert.equal(rep.projection, 'ok');
  assert.ok(!writes.includes('documentaries.json'), writes.join(','));
  assert.equal(fs.statSync(env.projectionPath).mtimeMs, before);
  assert.equal(s3.checkExternalEdits(), 'ok');
});

// ---------------------------------------------------------------------------------------------------------------
// §9.24 owner lock (J1, J32), §9.23 tombstones version
// ---------------------------------------------------------------------------------------------------------------

test('owner lock: codePhase written, readOwnerFile, a busy mutex answered as busy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-p13-'));
  const probes: OwnerProbes = {
    pidAlive: (pid) => pid === 111,
    procStartTime: () => 'Mon 10:00',
    bootSessionUuid: () => 'boot-1',
    commandLine: () => 'node tsx server.ts',
  };
  assert.equal(readOwnerFile(dir), null);
  const r = acquireOwnerLock({ storeDir: dir, checkoutPath: '/c', isMain: true, storeVersion: 1, pid: 111, probes, log: () => {} });
  assert.equal(r.ok, true);
  assert.equal(readOwnerFile(dir)!.codePhase, CODE_PHASE);
  assert.equal(CODE_PHASE, 'p1.3');
  const explicit = acquireOwnerLock({ storeDir: dir, checkoutPath: '/c', isMain: true, storeVersion: 1, pid: 111, probes, codePhase: 'p2', log: () => {} });
  assert.equal(explicit.ok && explicit.info.codePhase, 'p2');
  fs.mkdirSync(path.join(dir, 'OWNER.lock.d'));
  assert.deepEqual(acquireOwnerLock({ storeDir: dir, checkoutPath: '/c', isMain: true, storeVersion: 1, pid: 222, probes, log: () => {} }), {
    ok: false,
    reason: 'busy',
  });
  fs.writeFileSync(ownerFile(dir), '{torn');
  assert.equal(readOwnerFile(dir), null);
  fs.writeFileSync(ownerFile(dir), '[1]');
  assert.equal(readOwnerFile(dir), null);
});

test('DocTombstones.version moves with every change of the lists (the store’s cache key)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tomb-version-'));
  let now = 1_800_000_000_000;
  const file = path.join(root, 'tombstones.json');
  const t = new DocTombstones(file, path.join(root, 'deleted'), { now: () => now, log: () => {} });
  const v0 = t.version;
  t.add({ id: 'doc-1' });
  assert.ok(t.version > v0);
  const v1 = t.version;
  assert.equal(t.has('doc-1'), true);
  assert.equal(t.version, v1, 'reads never move it');
  now += 10;
  t.undelete('doc-1');
  assert.ok(t.version > v1);
  const v2 = t.version;
  now += 10;
  t.ingestRemote({ tombstones: [{ id: 'doc-2', deletedAt: new Date(now).toISOString() }] });
  assert.ok(t.version > v2);
  const v3 = t.version;
  // A second process saved an entry: the union on the next save brings it in.
  const other = new DocTombstones(file, path.join(root, 'deleted'), { now: () => now, log: () => {} });
  other.add({ id: 'doc-3' });
  t.add({ id: 'doc-4' });
  assert.ok(t.has('doc-3'));
  assert.ok(t.version >= v3 + 2);
});

// ---------------------------------------------------------------------------------------------------------------
// Review 1 (P1.3a), store side: F01, F05, F06, F07, F11, F19, F21, F22, F25
// ---------------------------------------------------------------------------------------------------------------

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('F01: dispose() stops a store for good: armed debounce timers never fire, flushes and meta saves are no-ops', async () => {
  const env = setup();
  const store = env.make({ timers: true, projectionDebounceMs: 5, checkpointDebounceMs: 5 });
  store.boot(env.seedSource);
  store.flushSync();
  const liveBefore = fs.readFileSync(env.projectionPath, 'utf8');
  const metaBefore = fs.readFileSync(path.join(env.storeDir, 'meta.json'), 'utf8');
  const cpDir = path.join(env.storeDir, 'docs');
  const cpBefore = fs.readdirSync(cpDir).map((n) => `${n}:${fs.statSync(path.join(cpDir, n)).mtimeMs}`);
  edit(store, 'doc-a', (d) => (d.topic = 'commit that arms both timers'));
  store.dispose();
  await sleepMs(40);
  store.flushSync();
  store.flushProjection();
  store.saveMeta();
  assert.equal(store.checkExternalEdits({ beforeFlush: true }), 'ok');
  edit(store, 'doc-a', (d) => (d.topic = 'a later commit arms nothing'));
  await sleepMs(40);
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), liveBefore, 'data/live never rewritten');
  assert.equal(fs.readFileSync(path.join(env.storeDir, 'meta.json'), 'utf8'), metaBefore, 'meta.json never rewritten');
  assert.deepEqual(fs.readdirSync(cpDir).map((n) => `${n}:${fs.statSync(path.join(cpDir, n)).mtimeMs}`), cpBefore, 'no checkpoint written');
  // The control: the same commit on a live store is flushed by its timers.
  const env2 = setup();
  const live = env2.make({ timers: true, projectionDebounceMs: 5, checkpointDebounceMs: 5 });
  live.boot(env2.seedSource);
  edit(live, 'doc-a', (d) => (d.topic = 'flushed by the timer'));
  await sleepMs(40);
  assert.match(fs.readFileSync(env2.projectionPath, 'utf8'), /flushed by the timer/);
  live.dispose();
});

test('F25: the store’s debounced flush never runs in the context of the request that armed it', async () => {
  const env = setup();
  const seen: Array<{ reason: string; ctx: any }> = [];
  const store = env.make({
    timers: true,
    projectionDebounceMs: 5,
    checkpointDebounceMs: 5,
    notSaved: (e: any) => {
      seen.push({ reason: e.reason, ctx: currentRequestCtx() });
    },
  });
  store.boot(env.seedSource);
  store.flushSync();
  // A tab PUT commits inside its request context: the commit arms the debounced flush.
  runWithCtx({ method: 'PUT', route: '/api/documentaries/doc-a', actor: 'tab' }, () => edit(store, 'doc-a', (d) => (d.topic = 'PUT')));
  // An agent overwrites data/live before the flush runs: the flush quarantines it at once.
  fs.writeFileSync(env.projectionPath, '[]\n');
  await sleepMs(40);
  const q = seen.find((e) => e.reason === 'external-edit');
  assert.ok(q, `the flush quarantined the agent's edit (${JSON.stringify(seen.map((e) => e.reason))})`);
  assert.equal(q!.ctx?.route, undefined, 'never the PUT’s route');
  assert.equal(q!.ctx?.actor, 'server:store-flush');
  assert.match(fs.readFileSync(env.projectionPath, 'utf8'), /"topic": "PUT"/, 'the projection was rewritten');
  store.dispose();
});

function sha256Text(text: string) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** fs reads and listings of `target` throw EACCES while `body` runs (a file or folder unreadable at that moment). */
async function withUnreadable<T>(target: string, body: () => T | Promise<T>): Promise<T> {
  const realRead = fs.readFileSync;
  const realList = fs.readdirSync;
  const deny = (p: unknown) => {
    if (String(p) === target) throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
  };
  (fs as any).readFileSync = (p: any, ...rest: any[]) => {
    deny(p);
    return (realRead as any)(p, ...rest);
  };
  (fs as any).readdirSync = (p: any, ...rest: any[]) => {
    deny(p);
    return (realList as any)(p, ...rest);
  };
  try {
    return await body();
  } finally {
    (fs as any).readFileSync = realRead;
    (fs as any).readdirSync = realList;
  }
}

test('F05: the blob GC fails closed: a journal file or folder it cannot read keeps every blob (nightly compactAsync, gcBlobs)', async () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  // doc-b: blob values that only its own journal file names.
  edit(store, 'doc-b', (d) => (d.topic = BIG('b1')));
  const revB1 = store.peek('doc-b')!.rev as number;
  edit(store, 'doc-b', (d) => (d.topic = BIG('b2')));
  // doc-a: a closed burst, so the compaction rewrites its file and the GC runs.
  for (let i = 1; i <= 3; i++) {
    env.clock.t += 60_000;
    edit(store, 'doc-a', (d) => (d.topic = BIG(`a${i}`)));
  }
  env.clock.t += 11 * 60_000;
  store.flushCheckpoints();
  edit(store, 'doc-a', (d) => (d.title = 'A2'), ctxB);
  store.flushCheckpoints();
  const bFile = store.journal.files('doc-b').at(-1)!;
  const bBlobs = [...fs.readFileSync(bFile, 'utf8').matchAll(/"\$blob":"([0-9a-f]{64})"/g)].map((m) => m[1]);
  assert.ok(bBlobs.length >= 2);
  // doc-b's month file cannot be read during the nightly run: doc-b is skipped, doc-a is rewritten, and the GC keeps all.
  const r = await withUnreadable(bFile, () => store.compactAsync());
  assert.ok(r.filesRewritten.length > 0, 'doc-a was compacted');
  assert.equal(r.blobsDeleted, 0);
  assert.match(String(r.gcSkipped), /EACCES/);
  assert.ok(env.logs.some((m) => m.includes('recogida de blobs omitida')));
  for (const sha of bBlobs) assert.ok(store.blobs.has(sha), 'doc-b’s blobs are kept');
  assert.equal(store.docAtRev('doc-b', revB1).doc!.topic, BIG('b1'), 'doc-b’s history still decodes');
  // A doc folder that cannot be listed, or the journal folder itself: nothing collected either.
  for (const dir of [path.dirname(bFile), path.join(env.storeDir, 'journal')]) {
    const g = await withUnreadable(dir, () => gcBlobs(store.journal, store.blobs));
    assert.equal(g.deleted, 0, dir);
    assert.match(String(g.skipped), /EACCES/);
  }
  for (const sha of bBlobs) assert.ok(store.blobs.has(sha));
  // Readable again: only the blobs no journal file names go (the burst's dropped intermediate values).
  const g = gcBlobs(store.journal, store.blobs);
  assert.ok(g.deleted > 0);
  assert.equal(g.skipped, undefined);
  for (const sha of bBlobs) assert.ok(store.blobs.has(sha));
});

test('F06: undelete brings back the content of the last delete when its copy was lost, never an older delete’s copy', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  edit(store, 'doc-b', (d) => (d.topic = 'v1'));
  env.clock.t += 1000;
  assert.equal(store.deleteDoc('doc-b', ctxA).status, 'deleted');
  env.clock.t += 1000;
  assert.equal(store.undeleteDoc('doc-b', ctxA).status, 'applied');
  env.clock.t += 1000;
  edit(store, 'doc-b', (d) => (d.topic = 'v2'));
  env.clock.t += 1000;
  assert.equal(store.deleteDoc('doc-b', ctxA).status, 'deleted');
  const deletedDir = path.join(env.storeDir, 'deleted');
  const copies = fs.readdirSync(deletedDir).filter((n) => n.startsWith('doc-b-')).sort();
  assert.equal(copies.length, 2, copies.join(','));
  assert.ok(!fs.readdirSync(deletedDir).some((n) => n.includes('.tmp.')), 'written atomically: no temp file left');
  // The newest copy did not survive (a failed write, a crash before the write-back): an empty file.
  fs.writeFileSync(path.join(deletedDir, copies[1]), '');
  env.clock.t += 1000;
  assert.equal(store.undeleteDoc('doc-b', ctxA).status, 'applied');
  assert.equal(store.peek('doc-b')!.topic, 'v2', 'the journal’s record of the last delete, not the first delete’s copy');
  // An unavailable doc deleted (its last good bytes kept, nothing journaled) whose copy is lost: the journal only
  // knows an older delete, followed by an undelete, so nothing is restored rather than that older content.
  edit(store, 'doc-c', (d) => (d.topic = 'Lima 1'));
  env.clock.t += 1000;
  assert.equal(store.deleteDoc('doc-c', ctxA).status, 'deleted');
  env.clock.t += 1000;
  assert.equal(store.undeleteDoc('doc-c', ctxA).status, 'applied');
  edit(store, 'doc-c', (d) => (d.topic = 'Lima 2'));
  store.flushSync();
  const cDir = path.join(env.storeDir, 'journal', 'doc-c');
  const cFile = path.join(cDir, fs.readdirSync(cDir).filter((n) => n.endsWith('.jsonl')).sort()[0]);
  fs.writeFileSync(cFile, `not json at all\n${fs.readFileSync(cFile, 'utf8')}`);
  env.clock.t += 60_000;
  const s2 = env.make();
  s2.boot(env.seedSource);
  assert.ok(s2.isUnavailable('doc-c'));
  assert.equal(s2.deleteDoc('doc-c', ctxA).status, 'not-found');
  const cNewest = fs.readdirSync(deletedDir).filter((n) => n.startsWith('doc-c-')).sort().at(-1)!;
  assert.equal(JSON.parse(gunzipFile(path.join(deletedDir, cNewest))).topic, 'Lima 2', 'its last good bytes were kept');
  fs.unlinkSync(path.join(deletedDir, cNewest));
  assert.equal(s2.undeleteDoc('doc-c', ctxA).status, 'unknown');
  assert.ok(s2.tombstones.has('doc-c'), 'still deleted: nothing older was brought back');
});

test('F07: export-live to another file keeps the store as the writer; a second export works; a hand edit of data/live is still quarantined', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-a', (d) => (d.topic = 'Roma exportada'));
  s1.flushSync();
  const before = readMeta(env.storeDir);
  env.clock.t += 60_000;
  const target = path.join(env.root, 'export', 'documentaries.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const r = DocStore.exportLive(env.baseOpts() as any, target);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(env.projectionPath, 'utf8'));
  const after = readMeta(env.storeDir);
  assert.equal(after.lastWriter, 'store', 'no legacy writer runs on that file');
  assert.equal(after.legacyBase, undefined);
  assert.equal(after.lastWriteAt, before.lastWriteAt, 'lastWriteAt (the R21 reference) is not stamped');
  assert.equal(after.projectionHashes[0].hash, r.hash, 'the exported bytes join the ring');
  assert.deepEqual(readMeta(env.storeDir, true), after, '.bak written too');
  // A retry (a mirror write that failed, a second run of the runbook step) is not taken for an off period.
  env.clock.t += 60_000;
  const r2 = DocStore.exportLive(env.baseOpts() as any, target);
  assert.equal(r2.hash, r.hash);
  assert.equal(r2.kept, undefined);
  assert.equal(readMeta(env.storeDir).lastWriter, 'store');
  // A hand edit of data/live while the server is down: quarantined at the next on boot, never imported.
  const liveText = fs.readFileSync(env.projectionPath, 'utf8');
  const edited = liveText.replace('"topic": "Lima"', '"topic": "EDITADO A MANO"');
  assert.notEqual(edited, liveText);
  fs.writeFileSync(env.projectionPath, edited);
  const s2 = env.make();
  assert.equal(s2.boot(env.seedSource).projection, 'quarantined');
  assert.equal(s2.peek('doc-c')!.topic, 'Lima');
  // An export to data/live itself (an off boot) still records the legacy base.
  s2.flushSync();
  DocStore.exportLive(env.baseOpts() as any);
  assert.equal(readMeta(env.storeDir).lastWriter, 'legacy');
  assert.ok(readMeta(env.storeDir).legacyBase);
});

test('G03 + F28: exportLive with a mirror: its bytes come from the projection; both git blobs become known in the one meta write made before either file; R21 stays quiet, other bytes still signal; mirror errors', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  edit(s1, 'doc-a', (d) => {
    d.topic = 'Roma exportada';
    d.clips[0].videoFrames = ['f1', 'f2'];
  });
  s1.flushSync();
  const before = readMeta(env.storeDir);
  const repo = path.join(env.root, 'repo');
  const target = path.join(repo, 'data', 'documentaries.json');
  const mirror = path.join(repo, 'docs', 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.writeFileSync(mirror, '["espejo viejo"]');
  // The CLI's mirror (scripts/docs.ts): the public copy of the same list, through the audio-URL sanitizer (export-1:
  // a doc the store holds without the guard chain never reaches docs/data with a local audio URL).
  const publicCopy = (text: string) => buildPublicDocsJson(JSON.parse(text), { fullLength: text.length });
  const metaPath = path.join(env.storeDir, 'meta.json');
  const watched = [`${metaPath}.bak`, metaPath, target, mirror];
  const writes: string[] = [];
  env.clock.t += 60_000;
  const r = withFaults(
    (op, p) => {
      if (op === 'write' && watched.includes(p)) writes.push(p);
    },
    () => DocStore.exportLive(env.baseOpts() as any, target, { path: mirror, text: publicCopy })
  );
  assert.deepEqual(writes, watched, 'one meta write (.bak, then meta.json) before the target, then the mirror');
  const targetText = fs.readFileSync(target, 'utf8');
  const mirrorText = fs.readFileSync(mirror, 'utf8');
  assert.equal(targetText, fs.readFileSync(env.projectionPath, 'utf8'));
  assert.equal(mirrorText, publicCopy(targetText));
  assert.notEqual(mirrorText, targetText);
  assert.equal(JSON.parse(mirrorText).find((d: any) => d.id === 'doc-a').clips[0].videoFrames, undefined);
  assert.equal(r.mirror!.path, mirror);
  assert.equal(r.mirror!.hash, sha256Text(mirrorText));
  assert.match(path.basename(r.mirror!.keptCopy!), /^antes-de-exportar-espejo-/);
  assert.equal(gunzipFile(r.mirror!.keptCopy!), '["espejo viejo"]');
  const after = readMeta(env.storeDir);
  assert.deepEqual(readMeta(env.storeDir, true), after, '.bak written too');
  assert.ok(after.knownMainBlobs.includes(gitBlobSha(targetText)), 'the target\'s blob is the store\'s own');
  assert.ok(after.knownMainBlobs.includes(gitBlobSha(mirrorText)), 'the mirror\'s blob is the store\'s own');
  assert.deepEqual(after.quarantinedTrackedShas, before.quarantinedTrackedShas ?? [], 'nothing reads as a quarantined edit');
  assert.equal(after.lastWriter, 'store');
  assert.equal(after.legacyBase, undefined);
  assert.equal(after.lastWriteAt, before.lastWriteAt, 'F07: lastWriteAt (the R21 reference) is not stamped');

  // R21 with both files newer than the store's last write: quiet; with the meta of before G03, a code revert.
  const newer = after.lastWriteAt + 60_000;
  const info = (file: string, repoPath: TrackedFileInfo['repoPath']): TrackedFileInfo => ({
    path: file,
    repoPath,
    mtimeMs: newer,
    blobSha: () => gitBlobSha(fs.readFileSync(file)),
  });
  const seed = { readTrackedText: () => '[]', mainBlobShas: [], trackedFiles: () => [info(target, 'data/documentaries.json'), info(mirror, 'docs/data/documentaries.json')] } as any;
  assert.deepEqual(trackedFilesLookReverted(after, seed, null), { reverted: false, signals: [], loneEdits: [] });
  assert.deepEqual(trackedFilesLookReverted({ ...after, knownMainBlobs: before.knownMainBlobs }, seed, null).signals, ['tracked-files']);
  // Other bytes in both files (older code writing them again) still signal: only the exported bytes are the store's.
  const other = JSON.parse(targetText);
  other[0].topic = 'escrito por el código anterior';
  const otherText = JSON.stringify(other, null, 2);
  fs.writeFileSync(target, otherText);
  fs.writeFileSync(mirror, publicCopy(otherText));
  assert.deepEqual(trackedFilesLookReverted(after, seed, null).signals, ['tracked-files']);

  // A mirror whose folder is a file: refused before anything is written.
  const metaBytes = fs.readFileSync(metaPath);
  const notADir = path.join(repo, 'no-es-carpeta');
  fs.writeFileSync(notADir, 'x');
  assert.throws(
    () => DocStore.exportLive(env.baseOpts() as any, target, { path: path.join(notADir, 'documentaries.json'), text: publicCopy }),
    (err: any) => err instanceof ExportMirrorError && err.targetWritten === false
  );
  assert.equal(fs.readFileSync(target, 'utf8'), otherText, 'the target is not written');
  assert.ok(fs.readFileSync(metaPath).equals(metaBytes), 'meta.json is not written');
  // A mirror write failing after the target: the target is written, the mirror keeps its bytes.
  const mirrorBefore = fs.readFileSync(mirror, 'utf8');
  assert.throws(
    () =>
      withFaults(
        (op, p) => {
          if (op === 'write' && p === mirror) throw enospcError(p);
        },
        () => DocStore.exportLive(env.baseOpts() as any, target, { path: mirror, text: publicCopy })
      ),
    (err: any) => err instanceof ExportMirrorError && err.targetWritten === true
  );
  assert.equal(fs.readFileSync(target, 'utf8'), targetText);
  assert.equal(fs.readFileSync(mirror, 'utf8'), mirrorBefore);
  // No mirror with data/live (an off boot's export) or over the target.
  assert.throws(() => DocStore.exportLive(env.baseOpts() as any, undefined, { path: mirror, text: publicCopy }), /otro archivo/);
  assert.throws(() => DocStore.exportLive(env.baseOpts() as any, target, { path: target, text: publicCopy }), /otro archivo/);
});

test('F11: import-foreign of a file older than the journal is never a file-change: every leaf is file-older, --apply needs --force', () => {
  const env = setup();
  const store = env.make();
  store.boot(env.seedSource);
  const file = JSON.parse(store.projectionText());
  file.find((d: any) => d.id === 'doc-a').topic = 'Roma vieja';
  const text = JSON.stringify(file, null, 2);
  // Written three days before the store's first boot: no journal line at or before it.
  const p = store.proposeForeignImport(text, { mtimeMs: T0 - 3 * 86_400_000 });
  assert.equal(p.baseSeq, null);
  assert.equal(p.fileOlderThanLive, true);
  assert.deepEqual(p.items.map((i) => `${i.docId}:${i.path.join('/')}:${i.direction}`), ['doc-a:topic:file-older']);
  assert.match(p.items[0].note, /sin base conocida/);
  assert.throws(() => store.applyForeignImport(p, { paths: [['topic']] }, ctxA), /--force/);
  assert.equal(store.peek('doc-a')!.topic, 'Roma');
  assert.equal(store.applyForeignImport(p, { paths: [['topic']], force: true }, ctxA)['doc-a'].status, 'applied');
  assert.equal(store.peek('doc-a')!.topic, 'Roma vieja');

  // A base older than the journal kept for that doc (its first month file gone, as the 30-day retention does): its
  // oldest known state is a guess, so its leaves are file-older too, even with a base from the other docs.
  const env2 = setup({ t0: Date.parse('2026-10-05T10:00:00.000Z') });
  const s2 = env2.make();
  s2.boot(env2.seedSource);
  const october = JSON.parse(s2.projectionText());
  env2.clock.t = T0;
  edit(s2, 'doc-a', (d) => (d.title = 'A diciembre'));
  fs.unlinkSync(path.join(env2.storeDir, 'journal', 'doc-a', '2026-10.jsonl'));
  const old = october.map((d: any) => (d.id === 'doc-a' ? { ...d, topic: 'Roma vieja' } : d));
  const novMs = Date.parse('2026-11-15T10:00:00.000Z');
  const p2 = s2.proposeForeignImport(JSON.stringify(old, null, 2), { mtimeMs: novMs });
  assert.ok(p2.baseSeq !== null, 'a base from the other docs');
  assert.deepEqual(p2.items.map((i) => `${i.docId}:${i.path.join('/')}:${i.direction}`), ['doc-a:topic:file-older']);
  assert.throws(() => s2.applyForeignImport(p2, { paths: [['topic']] }, ctxA), /--force/);
  // A doc whose base is in the journal still proposes a file-change.
  const changedB = october.map((d: any) => (d.id === 'doc-b' ? { ...d, topic: 'Paris file' } : d));
  const p3 = s2.proposeForeignImport(JSON.stringify(changedB, null, 2), { mtimeMs: novMs, docId: 'doc-b' });
  assert.deepEqual(p3.items.map((i) => `${i.docId}:${i.path.join('/')}:${i.direction}`), ['doc-b:topic:file-change']);
});

test('F19: a kill between the meta save and the rename right after a boot-time three-way import is never a quarantine', () => {
  const env = setup();
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  // An off period: the export records the base, the legacy writer edits data/live and marks it.
  DocStore.exportLive(env.baseOpts() as any);
  const legacy = JSON.parse(fs.readFileSync(env.projectionPath, 'utf8'));
  legacy.find((d: any) => d.id === 'doc-b').topic = 'Paris (modo antiguo)';
  const legacyText = JSON.stringify(legacy, null, 2);
  fs.writeFileSync(env.projectionPath, legacyText);
  DocStore.markLegacyWrite(env.storeDir, env.clock.t);
  // The on boot imports three-way, saves meta (lastWriter store, no legacy base), and dies before the rename.
  env.clock.t += 60_000;
  const s2 = env.make();
  assert.throws(
    () =>
      withFaults(
        (op, p) => {
          if (op === 'write' && p === env.projectionPath) throw new Error('killed before the rename');
        },
        () => s2.boot(env.seedSource)
      ),
    /killed before the rename/
  );
  const meta = readMeta(env.storeDir);
  assert.equal(meta.lastWriter, 'store');
  assert.equal(meta.legacyBase, undefined);
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), legacyText, 'the legacy file is still data/live');
  assert.ok(meta.projectionHashes.some((r) => r.hash === sha256Text(legacyText)), 'the imported legacy file is a ring entry');
  // The next boot rewrites it from the journal: no quarantine, no alert, the off-period edit is there.
  env.clock.t += 60_000;
  const copiesBefore = foreignFiles(env.foreignDir);
  const s3 = env.make();
  const rep = s3.boot(env.seedSource);
  assert.equal(rep.projection, 'rewritten');
  assert.deepEqual(foreignFiles(env.foreignDir), copiesBefore, 'no quarantine copy');
  assert.ok(!env.notSaved.some((e) => e.reason === 'external-edit'));
  assert.equal(s3.peek('doc-b')!.topic, 'Paris (modo antiguo)');
  const rewritten = fs.readFileSync(env.projectionPath, 'utf8');
  assert.notEqual(rewritten, legacyText);
  assert.equal(JSON.parse(rewritten).find((d: any) => d.id === 'doc-b').topic, 'Paris (modo antiguo)');
});

test('F21: failing projection writes never push the file on disk out of the ring; the next boot rewrites it', () => {
  const env = setup();
  setNoSyncRoot(env.root); // 205 commits: no fsync needed for this logic test
  const s1 = env.make();
  s1.boot(env.seedSource);
  s1.flushSync();
  const onDiskText = fs.readFileSync(env.projectionPath, 'utf8');
  const onDisk = sha256Text(onDiskText);
  const ringBefore = readMeta(env.storeDir).projectionHashes.length;
  withFaults(
    (op, p) => {
      if (op === 'write' && p === env.projectionPath) throw enospcError(p);
    },
    () => {
      for (let i = 0; i < 205; i++) {
        edit(s1, 'doc-a', (d) => (d.topic = `edit ${i}`));
        s1.flushProjection();
      }
    }
  );
  assert.equal(fs.readFileSync(env.projectionPath, 'utf8'), onDiskText, 'nothing landed');
  const ring = readMeta(env.storeDir).projectionHashes;
  assert.ok(ring.some((r) => r.hash === onDisk), 'the file on disk is still a ring entry');
  assert.ok(ring.length <= ringBefore + 1, `failed attempts do not pile up in the ring (${ringBefore} → ${ring.length} entries)`);
  // A restart before the disk has room again: rewritten from the journal, never quarantined.
  const copiesBefore = foreignFiles(env.foreignDir);
  const s2 = env.make();
  const rep = s2.boot(env.seedSource);
  assert.equal(rep.projection, 'rewritten');
  assert.deepEqual(foreignFiles(env.foreignDir), copiesBefore);
  assert.ok(!env.notSaved.some((e) => e.reason === 'external-edit'));
  assert.equal(s2.peek('doc-a')!.topic, 'edit 204');
});

test('F22: an orphan ballast.bin.tmp (a killed ballast write) is removed before the free-space check and freed on a full disk', async () => {
  const env = setup();
  const store = env.make({ ballastBytes: 1e15 }); // never room for it: the early return
  store.boot(env.seedSource);
  const tmp = `${store.ballastPath}.tmp`;
  fs.writeFileSync(tmp, Buffer.alloc(32 * 1024));
  assert.equal(await store.ensureBallast(), false);
  assert.ok(!fs.existsSync(tmp), 'the orphan is gone even when no ballast fits');
  // A full disk with no ballast.bin but an orphan: releasing it frees the space, and the retried append lands.
  fs.writeFileSync(tmp, Buffer.alloc(32 * 1024));
  let enospcs = 0;
  const r = withFaults(
    (op, p) => {
      if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`) && enospcs++ === 0) throw enospcError(p);
    },
    () => edit(store, 'doc-a', (d) => (d.topic = 'with the disk full'))
  );
  assert.deepEqual(r.failed, []);
  assert.equal(store.peek('doc-a')!.topic, 'with the disk full');
  assert.ok(!fs.existsSync(tmp));
  assert.equal(store.degraded, '');
  assert.ok(env.alerts.some((a) => a.kind === 'disk-full'));
});
