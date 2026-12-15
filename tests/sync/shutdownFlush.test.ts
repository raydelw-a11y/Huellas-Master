/**
 * The shutdown flush under a REAL tsx parent (P1.3 §9.3, §11, §19). launchd runs `node tsx/dist/cli.mjs server.ts`,
 * so the server is tsx's child: tsx relays SIGTERM/SIGINT to it, waits 30 ms for the child's hidden preflight handler
 * to report the signal over IPC, and SIGKILLs the child when no report comes. The child here registers the server's
 * listeners in the server's order (optical-flow cleanup once per signal re-raising, then flowPcManager's
 * once SIGTERM/SIGINT → exit(0)), a store with no timers (its last commit is dirty), and installShutdownFlush.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { DocStore } from '../../server/docStore/store.ts';
import { sweepStaleTemps } from '../../server/docStore/fsx.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const TSX_CLI = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const mod = (rel: string) => JSON.stringify(pathToFileURL(path.join(repoRoot, rel)).href);

const CHILD = `
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setSha256Hex } from ${mod('src/sync/core/canonical.ts')};
import { DocStore, installShutdownFlush } from ${mod('server/docStore/store.ts')};
import { setFsFaultInjector } from ${mod('server/docStore/fsx.ts')};

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));
const [dir, mode] = process.argv.slice(2);
const log = (m) => fs.appendFileSync(path.join(dir, 'events.log'), m + '\\n');
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// tsx binds its hidden handler once the child reaches the parent's IPC server; the server's big module graph loads
// after that, so the hidden handler comes before the server's own listeners. Same order here.
const t0 = Date.now();
while (process.rawListeners('SIGTERM').length === 0 && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 5));
log('hidden ' + process.rawListeners('SIGTERM').length);

// server.ts at module load: the optical-flow cleanup, once per signal, re-raising the signal.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(sig, () => {
    log('optical ' + sig);
    process.kill(process.pid, sig);
  });
}
// flowPcManager (test mode registers the same two): once SIGTERM / SIGINT → exit(0).
process.once('SIGTERM', () => {
  log('flowpc SIGTERM');
  process.exit(0);
});
process.once('SIGINT', () => {
  log('flowpc SIGINT');
  process.exit(0);
});

const projectionPath = path.join(dir, 'data', 'live', 'documentaries.json');
const store = new DocStore({
  storeDir: path.join(dir, 'doc-store'),
  projectionPath,
  foreignDir: path.join(dir, 'foreign'),
  timers: false,
  ballastBytes: 64 * 1024,
  log: (m) => log('store ' + m),
});
const seedText = fs.readFileSync(path.join(dir, 'seed.json'), 'utf8');
store.boot({ readTrackedText: () => seedText });
installShutdownFlush(store, process, () => fs.writeFileSync(path.join(dir, 'released'), 'yes'));
process.on('exit', (code) => fs.writeFileSync(path.join(dir, 'exit-code'), String(code)));

// A commit left dirty (no timers): its checkpoint and projection are written only by the shutdown flush.
const list = store.readClones();
list.find((d) => d.id === 'doc-b').topic = 'dirty at shutdown';
if (store.commitLegacyList(list, { origin: { kind: 'tab', actor: 'tab' } }).changed.length !== 1) throw new Error('commit failed');

if (mode === 'slow-flush') {
  // A flush far slower than tsx's 30 ms windows: only safe when the signal was reported before it started.
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === projectionPath) {
      log('slow write');
      sleepSync(400);
    }
  });
}
if (mode === 'kill-mid-flush') {
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === projectionPath) {
      log('killed before the rename');
      process.kill(process.pid, 'SIGKILL');
      sleepSync(5000);
    }
  });
}
if (mode === 'kill-in-rename') {
  // G11: the projection's temp is written and fsynced in full, then the kill lands right before its rename.
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to) === projectionPath) {
      log('killed in the rename');
      process.kill(process.pid, 'SIGKILL');
      sleepSync(5000);
    }
    return rename(from, to);
  };
}
process.stdout.write('READY ' + process.pid + '\\n');
setInterval(() => {}, 60_000);
`;

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', clips: [] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', clips: [] },
  ];
}

interface RunResult {
  dir: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  events: string[];
  childExit: string | null;
  released: boolean;
  ms: number;
}

/** Starts `node tsx/dist/cli.mjs child.mts`, waits for READY, sends the signal, waits for the parent to end. */
function runChild(
  mode: 'normal' | 'slow-flush' | 'kill-mid-flush' | 'kill-in-rename',
  send: (parentPid: number, childPid: number) => void,
  opts: { group?: boolean } = {}
): Promise<RunResult> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-flush-')));
  fs.writeFileSync(path.join(dir, 'seed.json'), JSON.stringify(seedDocs(), null, 2));
  const childFile = path.join(dir, 'child.mts');
  fs.writeFileSync(childFile, CHILD);
  return new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, [TSX_CLI, childFile, dir, mode], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !!opts.group,
    });
    let stdout = '';
    let stderr = '';
    let sentAt = 0;
    const guard = setTimeout(() => {
      try {
        process.kill(opts.group ? -parent.pid! : parent.pid!, 'SIGKILL');
      } catch {}
      reject(new Error(`timeout (${mode}); stdout: ${stdout}; stderr: ${stderr}`));
    }, 60_000);
    parent.stdout!.on('data', (d) => {
      stdout += d;
      const m = stdout.match(/READY (\d+)/);
      if (m && !sentAt) {
        sentAt = Date.now();
        send(parent.pid!, Number(m[1]));
      }
    });
    parent.stderr!.on('data', (d) => (stderr += d));
    parent.on('error', reject);
    parent.on('close', (code, signal) => {
      clearTimeout(guard);
      const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
      resolve({
        dir,
        code,
        signal,
        stdout,
        stderr,
        events: (read('events.log') || '').split('\n').filter((l) => l && !l.startsWith('store ')),
        childExit: read('exit-code'),
        released: fs.existsSync(path.join(dir, 'released')),
        ms: sentAt ? Date.now() - sentAt : -1,
      });
    });
  });
}

function reopen(dir: string) {
  const logs: string[] = [];
  const store = new DocStore({
    storeDir: path.join(dir, 'doc-store'),
    projectionPath: path.join(dir, 'data', 'live', 'documentaries.json'),
    foreignDir: path.join(dir, 'foreign'),
    timers: false,
    ballastBytes: 64 * 1024,
    log: (m) => logs.push(m),
  });
  const seedText = fs.readFileSync(path.join(dir, 'seed.json'), 'utf8');
  return { store, logs, boot: () => store.boot({ readTrackedText: () => seedText }) };
}

function foreign(dir: string) {
  const f = path.join(dir, 'foreign');
  return fs.existsSync(f) ? fs.readdirSync(f) : [];
}

function sha256File(file: string) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('SIGTERM to the tsx parent: flowPc’s exit(0) runs, the exit listener flushes projection and checkpoint, the lock is released, the next boot is ok', async () => {
  const r = await runChild('normal', (parentPid) => process.kill(parentPid, 'SIGTERM'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.childExit, '0');
  assert.deepEqual(r.events, ['hidden 1', 'optical SIGTERM', 'flowpc SIGTERM']);
  assert.ok(r.released, 'extras (the owner lock release) ran at exit');
  assert.match(r.stdout, /\[DocStore\] guardado al apagar \(código 0, \d+ ms\)/);
  const { store, boot } = reopen(r.dir);
  // Checked before the next boot writes anything: the checkpoint holds the dirty commit.
  const cp = store.checkpoints.read('doc-b');
  assert.ok(cp.ok && cp.cp.doc.topic === 'dirty at shutdown', 'checkpoint flushed');
  const live = JSON.parse(fs.readFileSync(path.join(r.dir, 'data', 'live', 'documentaries.json'), 'utf8'));
  assert.equal(live.find((d: any) => d.id === 'doc-b').topic, 'dirty at shutdown');
  const rep = boot();
  assert.equal(rep.projection, 'ok', 'never quarantined: data/live is the ring head');
  assert.equal(rep.firstBoot, false);
  assert.deepEqual(foreign(r.dir), []);
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown');
});

test('a flush far slower than tsx’s 30 ms windows is never cut short: the signal is reported before it starts (parent alone, and the whole group)', async () => {
  for (const group of [false, true]) {
    const r = await runChild(
      'slow-flush',
      (parentPid) => process.kill(group ? -parentPid : parentPid, 'SIGTERM'),
      { group }
    );
    const label = group ? 'process group' : 'parent alone';
    assert.equal(r.code, 0, `${label}: ${r.stderr}`);
    assert.equal(r.signal, null, label);
    assert.equal(r.childExit, '0', `${label}: the child reached the end of its exit listeners (no SIGKILL)`);
    assert.ok(r.events.includes('slow write'), label);
    assert.ok(r.ms >= 400, `${label}: ${r.ms} ms`);
    assert.ok(r.released, label);
    const { store, boot } = reopen(r.dir);
    assert.equal(boot().projection, 'ok', label);
    assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown', label);
  }
});

test('SIGHUP (not relayed by tsx) to the child: the optical-flow listener re-raises, the store’s listener is then alone and exits 129 after the flush', async () => {
  const r = await runChild('normal', (_parentPid, childPid) => process.kill(childPid, 'SIGHUP'));
  assert.equal(r.childExit, '129');
  assert.equal(r.code, 129, 'tsx exits with its child’s code');
  assert.deepEqual(r.events, ['hidden 1', 'optical SIGHUP']);
  assert.ok(r.released);
  assert.match(r.stdout, /guardado al apagar \(código 129/);
  const { store, boot } = reopen(r.dir);
  assert.equal(boot().projection, 'ok');
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown');
});

test('a kill between the ring save and the rename (§9.2): the next boot rewrites data/live from the journal, never quarantines', async () => {
  const r = await runChild('kill-mid-flush', (parentPid) => process.kill(parentPid, 'SIGTERM'));
  assert.equal(r.code, 128 + os.constants.signals.SIGKILL, 'tsx reports its child’s SIGKILL');
  assert.ok(r.events.includes('killed before the rename'));
  assert.equal(r.childExit, null);
  assert.equal(r.released, false);
  const livePath = path.join(r.dir, 'data', 'live', 'documentaries.json');
  const meta = JSON.parse(fs.readFileSync(path.join(r.dir, 'doc-store', 'meta.json'), 'utf8'));
  const oldHash = sha256File(livePath);
  assert.notEqual(meta.projectionHashes[0].hash, oldHash, 'the new entry was saved first');
  assert.ok(meta.projectionHashes.some((e: any) => e.hash === oldHash), 'the old file is still a ring entry');
  assert.ok(!fs.readFileSync(livePath, 'utf8').includes('dirty at shutdown'));
  const { store, boot } = reopen(r.dir);
  const rep = boot();
  assert.equal(rep.projection, 'rewritten');
  assert.deepEqual(foreign(r.dir), [], 'no quarantine copy');
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown', 'replayed from the journal');
  assert.ok(fs.readFileSync(livePath, 'utf8').includes('dirty at shutdown'));
});

test('G11: a kill between the projection temp’s fsync and its rename leaves the whole temp; the next process’s boot sweep deletes it', async () => {
  const r = await runChild('kill-in-rename', (parentPid) => process.kill(parentPid, 'SIGTERM'));
  assert.equal(r.code, 128 + os.constants.signals.SIGKILL, `tsx reports its child’s SIGKILL; ${r.stderr}`);
  assert.ok(r.events.includes('killed in the rename'), r.events.join(', '));
  assert.equal(r.released, false);
  const liveDir = path.join(r.dir, 'data', 'live');
  const livePath = path.join(liveDir, 'documentaries.json');
  const temps = fs.readdirSync(liveDir).filter((n) => n.startsWith('documentaries.json.tmp.'));
  assert.equal(temps.length, 1, temps.join(', '));
  const temp = path.join(liveDir, temps[0]);
  const tempBytes = fs.readFileSync(temp);
  assert.ok(tempBytes.toString('utf8').includes('dirty at shutdown'), 'the whole new projection is in the temp');
  // The next server process starts after the kill: its boot sweep (LiveDocs runs it once it holds the owner lock).
  const opts = { storeDir: path.join(r.dir, 'doc-store'), projectionPath: livePath, foreignDir: path.join(r.dir, 'foreign') };
  const swept = sweepStaleTemps(DocStore.tempSweepTargets(opts), { processStartMs: Date.now() });
  assert.deepEqual(swept.removed, [temp]);
  assert.equal(swept.bytes, tempBytes.length);
  assert.deepEqual(swept.kept, []);
  assert.deepEqual(fs.readdirSync(liveDir).filter((n) => n.includes('.tmp')), []);
  // Nothing the store needs was in it: the boot rewrites data/live from the journal, to the same bytes.
  const { store, boot } = reopen(r.dir);
  assert.equal(boot().projection, 'rewritten');
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown');
  assert.ok(fs.readFileSync(livePath).equals(tempBytes));
});
