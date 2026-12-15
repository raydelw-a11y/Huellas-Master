/**
 * G11 (review 2): a write killed before its rename (tsx SIGKILLs the server 30 ms after relaying a SIGTERM that lands
 * in the debounced flush) leaves its temp file for good: writeAtomicDurable removes it only when the write throws. The
 * boot sweep removes those temps: only the names the store's writers create, only another process's, only older than
 * the sweeping process, and only when their writer is gone (dead pid, or older than the system's boot).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { writeAtomicDurable as writeAtomicDurableRaw } from '../../server/docsFile.ts';
import { atomicTempWriterPid, setNoSyncRoot, sweepStaleTemps, writeAtomicDurable } from '../../server/docStore/fsx.ts';
import { DocStore, type StoreOptions } from '../../server/docStore/store.ts';
import { DocTombstones } from '../../server/docTombstones.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const roots: string[] = [];
process.on('exit', () => {
  for (const r of roots) {
    try {
      fs.rmSync(r, { recursive: true, force: true });
    } catch {}
  }
});

function tempRoot(prefix: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', clips: [] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', clips: [] },
  ];
}

/** A store after its first boot (checkpoints, journal folders, data/live and meta.json on disk). */
function bootedStore() {
  const root = tempRoot('store-temps-');
  // Logic test: no F_FULLFSYNC under the temp root.
  setNoSyncRoot(root);
  const storeDir = path.join(root, 'doc-store');
  const opts: StoreOptions = {
    storeDir,
    projectionPath: path.join(root, 'data', 'live', 'documentaries.json'),
    foreignDir: path.join(root, 'foreign'),
    tombstones: new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(root, 'deleted'), { log: () => {} }),
    timers: false,
    ballastBytes: 4096,
    log: () => {},
  };
  const seed = JSON.stringify(seedDocs(), null, 2);
  new DocStore(opts).boot({ readTrackedText: () => seed });
  const reopen = () => {
    const store = new DocStore({ ...opts, tombstones: new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(root, 'deleted'), { log: () => {} }) });
    return { store, report: store.boot({ readTrackedText: () => seed }) };
  };
  return { root, storeDir, opts, reopen };
}

function plant(file: string, mtimeMs: number, bytes = 32): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 120));
  const t = new Date(mtimeMs);
  fs.utimesSync(file, t, t);
  return file;
}

function sha256File(file: string) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('G11: the temp names the real writers create are recognized (docsFile’s, and the no-sync variant), only for the caller’s own file names', () => {
  const dir = tempRoot('temp-names-');
  const noSyncDir = path.join(dir, 'nosync');
  setNoSyncRoot(noSyncDir);
  // The names the writers really use, taken from their renames (never rebuilt by hand here).
  const renamed: string[] = [];
  const realRename = fs.renameSync;
  (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    renamed.push(path.basename(String(from)));
    return realRename(from, to);
  };
  try {
    writeAtomicDurableRaw(path.join(dir, 'documentaries.json'), '[]');
    writeAtomicDurable(path.join(noSyncDir, 'documentaries.json'), '[]');
  } finally {
    (fs as any).renameSync = realRename;
  }
  assert.equal(renamed.length, 2, `renames seen: ${renamed.join(', ')}`);
  assert.match(renamed[0], new RegExp(`^documentaries\\.json\\.tmp\\.${process.pid}\\.\\d{13}\\.\\d+$`));
  assert.equal(renamed[1], `documentaries.json.tmp.${process.pid}`);
  for (const name of renamed) {
    assert.equal(atomicTempWriterPid(name, (b) => b === 'documentaries.json'), process.pid, name);
    assert.equal(atomicTempWriterPid(name, (b) => b === 'meta.json'), null, `${name}: not a temp of meta.json`);
  }
  // Never a temp: the file itself, the E2E harness's own temps, the async writers' `<file>.tmp.<pid>.<n>` (blobs,
  // backups), a pid 0 (kill(0) would mean the process group) or anything longer.
  for (const name of [
    'documentaries.json',
    `documentaries.json.tmp-${process.pid}-1765700000000`,
    'documentaries.json.tmp.123.4',
    'documentaries.json.tmp.0.1765700000000.1',
    'documentaries.json.tmp.12.1765700000000.1.2',
    'documentaries.json.tmp.x',
    'documentaries.json.tmp.',
  ]) {
    assert.equal(atomicTempWriterPid(name, (b) => b === 'documentaries.json'), null, name);
  }
});

test('G11: sweepStaleTemps deletes the temps of every store writer left by a dead process before this one started; never a live writer’s, this process’s, a newer one, another name or a blob', () => {
  const env = bootedStore();
  const DEAD = 999_001;
  const LIVE = 999_002;
  const now = Date.now();
  const processStartMs = now - 60_000;
  const systemBootMs = now - 24 * 3600_000;
  const old = now - 3600_000; // after the boot, before this process
  const live = path.dirname(env.opts.projectionPath);
  const sd = env.storeDir;
  const month = new Date(now).toISOString().slice(0, 7);
  assert.ok(fs.statSync(path.join(sd, 'journal', 'doc-a')).isDirectory(), 'the first boot wrote the journal folders');
  const stale = [
    plant(path.join(live, `documentaries.json.tmp.${DEAD}.${old}.1`), old, 9 * 1024),
    plant(path.join(sd, `meta.json.tmp.${DEAD}.${old}.2`), old),
    plant(path.join(sd, `meta.json.bak.tmp.${DEAD}.${old}.3`), old),
    plant(path.join(sd, `OWNER.json.tmp.${DEAD}.${old}.4`), old),
    plant(path.join(sd, `tombstones.json.tmp.${DEAD}.${old}.5`), old),
    plant(path.join(sd, 'docs', `doc-a.json.tmp.${DEAD}.${old}.6`), old, 1500),
    plant(path.join(sd, 'docs', `doc-a.json.bak.tmp.${DEAD}.${old}.7`), old, 1500),
    plant(path.join(sd, 'journal', 'doc-a', `${month}.jsonl.tmp.${DEAD}.${old}.8`), old, 700),
    plant(path.join(sd, 'journal', `.probe-${DEAD}`), old, 1),
    plant(path.join(env.root, 'deleted', `doc-c-1765700000000.json.gz.tmp.${DEAD}.${old}.9`), old),
    plant(path.join(env.root, 'foreign', `proyeccion-1765700000000.json.gz.tmp.${DEAD}.${old}.10`), old),
    // The short name of the no-sync writer.
    plant(path.join(sd, `meta.json.tmp.${DEAD}`), old),
    // A live pid, but the file is older than the system's boot: nobody can be writing it.
    plant(path.join(live, `documentaries.json.tmp.${LIVE}.${systemBootMs - 1000}.11`), systemBootMs - 1000),
  ];
  const kept = [
    plant(path.join(live, `documentaries.json.tmp.${process.pid}.${old}.20`), old), // this process
    plant(path.join(sd, `meta.json.tmp.${LIVE}.${old}.21`), old), // a live writer
    plant(path.join(sd, 'docs', `doc-b.json.tmp.${DEAD}.${now}.22`), now), // modified after this process started
  ];
  const untouched = [
    // Not a name the store writes (server.ts's files, the E2E harness, other files).
    plant(path.join(sd, `processed-commands.json.tmp.${DEAD}.${old}.23`), old),
    plant(path.join(sd, `github-push-pending.json.tmp.${DEAD}.${old}.24`), old),
    plant(path.join(env.root, 'foreign', `github-documentaries-abc.json.tmp.${DEAD}.${old}.25`), old),
    plant(path.join(live, `documentaries.json.tmp-${DEAD}-${old}`), old),
    plant(path.join(live, `otro.json.tmp.${DEAD}.${old}.26`), old),
    plant(path.join(sd, 'journal', 'doc-a', `notas.txt.tmp.${DEAD}.${old}.27`), old),
    // A blob's temp can be the only copy of a value (BlobStore.recover); backups have their own sweep (F26).
    plant(path.join(sd, 'blobs', 'ab', `${'ab'.repeat(32)}.json.gz.tmp.${DEAD}.28`), old),
    plant(path.join(env.root, 'doc-backups', `20261211T100000000Z-auto.json.gz.tmp.${DEAD}.29`), old),
  ];
  // A folder and a symlink with a temp's name: never followed, never deleted.
  const folder = path.join(live, `documentaries.json.tmp.${DEAD}.${old}.30`);
  fs.mkdirSync(folder);
  const link = path.join(live, `documentaries.json.tmp.${DEAD}.${old}.31`);
  fs.symlinkSync(env.opts.projectionPath, link);
  const liveHash = sha256File(env.opts.projectionPath);
  const staleBytes = stale.reduce((n, f) => n + fs.statSync(f).size, 0);

  const r = sweepStaleTemps(DocStore.tempSweepTargets(env.opts), {
    ownPid: process.pid,
    processStartMs,
    systemBootMs,
    pidAlive: (pid) => pid === LIVE,
  });
  assert.deepEqual([...r.removed].sort(), [...stale].sort());
  assert.equal(r.bytes, staleBytes);
  assert.deepEqual([...r.kept].sort(), [...kept].sort());
  for (const f of stale) assert.equal(fs.existsSync(f), false, `${path.basename(f)} swept`);
  for (const f of [...kept, ...untouched, folder]) assert.equal(fs.existsSync(f), true, `${path.basename(f)} kept`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the symlink is never followed or deleted');
  assert.equal(sha256File(env.opts.projectionPath), liveHash, 'data/live itself untouched');
  // The store's own files are intact: the next boot finds its projection as it left it.
  const { store, report } = env.reopen();
  assert.equal(report.projection, 'ok');
  assert.equal(store.peek('doc-a')!.topic, 'Roma');
  // A second sweep finds nothing more to delete.
  assert.deepEqual(sweepStaleTemps(DocStore.tempSweepTargets(env.opts), { processStartMs, systemBootMs, pidAlive: (pid) => pid === LIVE }).removed, []);
});

test('G11: with the real probes, a dead process’s temp goes; a live process’s (the test runner) and this process’s stay', () => {
  const env = bootedStore();
  const live = path.dirname(env.opts.projectionPath);
  const dead = spawnSync('/usr/bin/true').pid;
  assert.ok(dead && dead > 0);
  // Before this process started (so after the system's boot): only the pid decides.
  const before = Math.floor(performance.timeOrigin) - 1000;
  const gone = plant(path.join(live, `documentaries.json.tmp.${dead}.${before}.1`), before, 4096);
  const parent = plant(path.join(live, `documentaries.json.tmp.${process.ppid}.${before}.2`), before);
  const own = plant(path.join(live, `documentaries.json.tmp.${process.pid}.${before}.3`), before);
  const r = sweepStaleTemps(DocStore.tempSweepTargets(env.opts));
  assert.deepEqual(r.removed, [gone]);
  assert.equal(r.bytes, 4096);
  assert.deepEqual([...r.kept].sort(), [parent, own].sort());
  assert.equal(fs.existsSync(gone), false);
  assert.ok(fs.existsSync(parent) && fs.existsSync(own));
});

test('G11: the sweep targets follow the store’s options (projection, tombstones and deleted folders elsewhere) and missing folders are fine', () => {
  const root = tempRoot('store-temps-paths-');
  const storeDir = path.join(root, 'store');
  const opts = {
    storeDir,
    projectionPath: path.join(root, 'elsewhere', 'proj.json'),
    foreignDir: path.join(root, 'kept'),
    tombstones: new DocTombstones(path.join(root, 'tomb', 'lapidas.json'), path.join(root, 'tomb', 'borrados'), { log: () => {} }),
  };
  const old = Date.now() - 3600_000;
  const DEAD = 999_003;
  const stale = [
    plant(path.join(root, 'elsewhere', `proj.json.tmp.${DEAD}.${old}.1`), old),
    plant(path.join(root, 'tomb', `lapidas.json.tmp.${DEAD}.${old}.2`), old),
    plant(path.join(root, 'tomb', 'borrados', `doc-x-1765700000000.json.gz.tmp.${DEAD}.${old}.3`), old),
    plant(path.join(root, 'kept', `live-sin-meta-1765700000000.json.gz.tmp.${DEAD}.${old}.4`), old),
  ];
  const other = plant(path.join(root, 'elsewhere', `documentaries.json.tmp.${DEAD}.${old}.5`), old);
  // No doc-store, docs/ or journal/ yet: nothing throws.
  const r = sweepStaleTemps(DocStore.tempSweepTargets(opts), { processStartMs: Date.now(), systemBootMs: 0, pidAlive: () => false });
  assert.deepEqual([...r.removed].sort(), [...stale].sort());
  assert.ok(fs.existsSync(other), 'the projection here is proj.json: another name is not the store’s');
});
