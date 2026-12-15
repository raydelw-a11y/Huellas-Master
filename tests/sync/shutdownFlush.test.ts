/**
 * The shutdown flush under a REAL tsx parent (P1.3 §9.3, §11, §19). launchd runs `node tsx/dist/cli.mjs server.ts`,
 * so the server is tsx's child: tsx relays SIGTERM/SIGINT to it, waits 30 ms for the child's hidden preflight handler
 * to report the signal over IPC, and SIGKILLs the child when no report comes. The child here registers the server's
 * listeners in the server's order (optical-flow cleanup once per signal re-raising, then flowPcManager's
 * once SIGTERM/SIGINT → exit(0)), a store with no timers (its last commit is dirty), and installShutdownFlush.
 *
 * On a starved Mac (the suite under taskpolicy -b while an export pushes the load to 70–130 and swaps) the child can
 * miss tsx's 30 ms windows through no fault of its own: tsx SIGKILLs it and exits 143. The design accepts that outcome
 * (G10: the journal is fsynced per commit and the ring hash is saved before the projection's rename), so the tests
 * that SIGTERM the parent share one policy (runRelayed): a run that ends in tsx's relay timeout, told apart exactly
 * from the failures they catch (relayTimedOut), is rerun in a fresh dir; when every run ends that way, the last one
 * must recover on the next boot and a diagnostic names the load. An observer loaded into the tsx parent only
 * (OBSERVER) records tsx's own kills of the child and how the child ended. Each run's dir under $TMPDIR is deleted
 * once its test has passed; a failing test keeps its runs' dirs and names them (runDirs).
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
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { setSha256Hex } from ${mod('src/sync/core/canonical.ts')};
import { DocStore, installShutdownFlush } from ${mod('server/docStore/store.ts')};
import { setFsFaultInjector } from ${mod('server/docStore/fsx.ts')};

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));
const [dir, mode] = process.argv.slice(2);
const log = (m) => fs.appendFileSync(path.join(dir, 'events.log'), m + '\\n');
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The hidden handler's report to tsx, logged once it is written (tsx's IPC client sends one length-prefixed JSON frame);
// 'queued' when the socket kept it instead of handing it to the kernel at once. Never throws into tsx's handler.
const socketWrite = net.Socket.prototype.write;
net.Socket.prototype.write = function (...args) {
  const sent = socketWrite.apply(this, args);
  const chunk = args[0];
  try {
    if (Buffer.isBuffer(chunk) && chunk.includes('"type":"signal"')) {
      log('report ' + JSON.parse(chunk.subarray(4).toString('utf8')).signal + (this.writableLength ? ' queued' : ''));
      fs.writeFileSync(path.join(dir, 'report-at'), String(Date.now()));
    }
  } catch {}
  return sent;
};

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
// The SIGTERM listeners in order, 'h' for tsx's hidden handler and 'v' for the visible ones (process.listeners leaves
// the hidden one out): it must come first, so nothing of the child's runs ahead of its report. The child does nothing
// from here until the signal (the store has no timers), so the order is still this one when the signal comes.
const visible = process.listeners('SIGTERM');
const armed = process.rawListeners('SIGTERM').map((f) => (visible.includes(f.listener ?? f) ? 'v' : 'h')).join('');
process.stdout.write('READY ' + process.pid + ' ' + armed + '\\n');
setInterval(() => {}, 60_000);
`;

/**
 * Loaded into the tsx parent only (node --import: tsx starts its child with its own flags, not the parent's). It
 * records in tsx.log every kill tsx sends the child (the relay; the SIGKILL of a relay that timed out) and how the
 * child ended; its exit listener is added before tsx's own, which ends the parent.
 */
const OBSERVER = `
import fs from 'node:fs';
import { ChildProcess } from 'node:child_process';
const out = new URL('./tsx.log', import.meta.url);
const log = (m) => {
  try {
    fs.appendFileSync(out, m + ' ' + Date.now() + '\\n');
  } catch {}
};
const kill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function (...args) {
  if (!this.observedByTest) {
    this.observedByTest = true;
    this.once('exit', (code, signal) => log('exit ' + code + ' ' + signal));
  }
  log('kill ' + args[0]);
  return kill.apply(this, args);
};
`;

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', clips: [] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', clips: [] },
  ];
}

type Mode = 'normal' | 'slow-flush' | 'kill-mid-flush' | 'kill-in-rename';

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
  /** the child's SIGTERM listeners at READY ('h' tsx's hidden handler, 'v' a visible one) */
  armed: string;
  /** OBSERVER's lines: `kill <signal> <epoch ms>`, `exit <code> <signal> <epoch ms>` */
  tsx: string[];
  sentAt: number;
  /** when the child's report of the signal to tsx was written (epoch ms) */
  reportAt: number | null;
}

/** What runDirs needs of node:test's TestContext. */
interface RunDirsContext {
  after(fn: () => void): void;
  diagnostic(message: string): void;
  /** node:test's verdict, set before the after hooks run (node 22 and 26; @types/node 22 does not declare it) */
  readonly passed?: boolean;
}

/**
 * The dirs of one test's runs (runChild adds each one it makes): deleted once the test has passed; a failing test
 * keeps them for diagnosis (events.log, tsx.log, the store's files) and names them in a diagnostic. Without node:test's
 * verdict they are kept.
 */
function runDirs(t: RunDirsContext): string[] {
  const dirs: string[] = [];
  t.after(() => {
    if (!dirs.length) return;
    if (t.passed !== true) {
      t.diagnostic(`run dirs kept for diagnosis: ${dirs.join(', ')}`);
      return;
    }
    for (const dir of dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });
  return dirs;
}

/**
 * Starts `node tsx/dist/cli.mjs child.mts`, waits for READY, sends the signal, waits for the parent to end. Its dir
 * goes into `opts.dirs` (runDirs) as soon as it exists.
 */
function runChild(
  mode: Mode,
  send: (parentPid: number, childPid: number) => void,
  opts: { group?: boolean; dirs?: string[] } = {}
): Promise<RunResult> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-flush-')));
  opts.dirs?.push(dir);
  fs.writeFileSync(path.join(dir, 'seed.json'), JSON.stringify(seedDocs(), null, 2));
  const childFile = path.join(dir, 'child.mts');
  fs.writeFileSync(childFile, CHILD);
  const observerFile = path.join(dir, 'tsx-observer.mjs');
  fs.writeFileSync(observerFile, OBSERVER);
  return new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, ['--import', pathToFileURL(observerFile).href, TSX_CLI, childFile, dir, mode], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !!opts.group,
    });
    let stdout = '';
    let stderr = '';
    let sentAt = 0;
    let armed = '';
    const guard = setTimeout(() => {
      try {
        process.kill(opts.group ? -parent.pid! : parent.pid!, 'SIGKILL');
      } catch {}
      reject(new Error(`timeout (${mode}); stdout: ${stdout}; stderr: ${stderr}`));
    }, 60_000);
    parent.stdout!.on('data', (d) => {
      stdout += d;
      const m = stdout.match(/READY (\d+) (\w*)\n/);
      if (m && !sentAt) {
        sentAt = Date.now();
        armed = m[2];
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
        armed,
        tsx: (read('tsx.log') || '').split('\n').filter(Boolean),
        sentAt,
        reportAt: Number(read('report-at')) || null,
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

/** tsx's parent exit after its relay timed out: 128 + SIGTERM (relaySignals in node_modules/tsx/dist/cli.mjs). */
const TSX_RELAY_KILL_EXIT = 128 + os.constants.signals.SIGTERM;
/** Runs per test (per case in the slow-flush test) while tsx's relay times out, each in a fresh dir. */
const RELAY_ATTEMPTS = 3;
const RELAY_RETRY_PAUSE_MS = 2000;
/** The child's events.log when it handles SIGTERM as designed: tsx's hidden handler reports first, then the listeners. */
const HANDLED = ['hidden 1', 'report SIGTERM', 'optical SIGTERM', 'flowpc SIGTERM'];
const FLUSH_LINES: Record<Mode, string[]> = {
  normal: [],
  'slow-flush': ['slow write'],
  'kill-mid-flush': ['killed before the rename'],
  'kill-in-rename': ['killed in the rename'],
};

/**
 * tsx's relay timeout, and nothing else (the starvation signature). tsx's relaySignals (node_modules/tsx/dist/cli.mjs)
 * waits 30 ms for the child's report of the signal (a group kill reaches the child too), relays the signal, waits
 * 30 ms more, then adds `child.on('exit', () => process.exit(128 + 15))` and sends SIGKILL; a report in time ends the
 * relay with no kill. True only when all of these hold:
 * - the parent exited 143, not by a signal, and tsx itself sent the SIGKILL (OBSERVER; run mode sends no other); the
 *   child ended by SIGKILL, or with 0 on its own just before tsx saw it end, never with its own 143 or by SIGTERM's
 *   default action; its exit-code file is absent (killed before its last exit listener) or '0';
 * - nothing of the child's ran ahead of tsx's report: tsx's hidden handler was the first SIGTERM listener at READY,
 *   and events.log is a prefix of the designed order (HANDLED: the report written, optical, flowPc's exit(0); then the
 *   flush's line), so the child either never got to handle the signal or wrote its report before anything else ran.
 * A report written first that still missed the window got no CPU in time, in the child or in tsx: the load.
 */
function relayTimedOut(r: RunResult, mode: Mode): boolean {
  const designed = [...HANDLED, ...FLUSH_LINES[mode]];
  return (
    r.code === TSX_RELAY_KILL_EXIT &&
    r.signal === null &&
    r.tsx.some((l) => l.startsWith('kill SIGKILL ')) &&
    r.tsx.some((l) => /^exit (null SIGKILL|0 null) /.test(l)) &&
    (r.childExit === null || r.childExit === '0') &&
    /^hv+$/.test(r.armed) &&
    r.events.length > 0 &&
    r.events.every((e, i) => e === designed[i])
  );
}

/** One run in one line, for diagnostics and failure messages (times in ms after the signal was sent). */
function describeRun(r: RunResult) {
  const tsx = r.tsx.map((l) => l.replace(/ (\d+)$/, (_, at) => ` +${Number(at) - r.sentAt} ms`));
  const report = r.reportAt === null ? 'none' : `+${r.reportAt - r.sentAt} ms`;
  return (
    `exit ${r.code ?? r.signal}, child exit-code ${r.childExit ?? 'none'}, READY ${r.armed || '?'}, ` +
    `events [${r.events.join(', ')}], report ${report}, tsx [${tsx.join(', ')}], ${r.ms} ms`
  );
}

/** The Mac's load: the load logger's last line (carga-mac/carga-<New York date>.jsonl) when fresh, else os.loadavg(). */
function loadNote() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date())
      .map((x) => [x.type, x.value])
  );
  const dir = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'carga-mac');
  const file = path.join(dir, `carga-${p.year}-${p.month}-${p.day}.jsonl`);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < 2 * 60_000) {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, 64 * 1024));
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        const lines = buf.toString('utf8').split('\n');
        lines.pop(); // '' after the last newline, or a line still being written
        const rec = JSON.parse(lines.filter((l) => l.trim()).pop() || 'null');
        if (Array.isArray(rec?.load)) {
          return `load ${rec.load.join(' / ')}, pressure ${rec.pressure}, swapMB ${rec.swapMB}, apiMs ${rec.apiMs} (${path.basename(file)} at ${rec.t})`;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {}
  return `os.loadavg ${os.loadavg().map((x) => x.toFixed(2)).join(' / ')} (no fresh ${path.basename(file)})`;
}

/**
 * The shared policy of the tests that SIGTERM the tsx parent. A run that ends in tsx's relay timeout (relayTimedOut)
 * is rerun in a fresh dir after a short pause, up to RELAY_ATTEMPTS runs in all; the first run that does not goes to
 * the test's own assertions, so any other failure fails at once. When every run timed out the test does not fail
 * (G10): the next boot must recover the last run's dir instead (projection ok or rewritten, never quarantined; no
 * foreign/ copy; doc-b's dirty commit replayed from the journal), and a diagnostic names the load. Returns the run to
 * assert on, or null once that recovery is checked.
 */
async function runRelayed(
  t: { diagnostic(message: string): void },
  mode: Mode,
  send: (parentPid: number, childPid: number) => void,
  opts: { group?: boolean; dirs?: string[] } = {}
): Promise<RunResult | null> {
  const label = opts.group ? `${mode}, process group` : mode;
  const timedOut: RunResult[] = [];
  while (timedOut.length < RELAY_ATTEMPTS) {
    if (timedOut.length) await new Promise((res) => setTimeout(res, RELAY_RETRY_PAUSE_MS));
    const r = await runChild(mode, send, opts);
    if (!relayTimedOut(r, mode)) {
      if (timedOut.length) {
        t.diagnostic(
          `${label}: tsx's relay timed out in ${timedOut.length} run(s) before this one; ${loadNote()}; ` +
            `runs: ${timedOut.map(describeRun).join(' | ')}`
        );
      }
      return r;
    }
    timedOut.push(r);
  }
  const last = timedOut[timedOut.length - 1];
  const { store, boot } = reopen(last.dir);
  const projection = boot().projection;
  assert.ok(
    projection === 'ok' || projection === 'rewritten',
    `${label}: projection ${projection} after tsx's SIGKILL (ok or rewritten, never quarantined)`
  );
  assert.deepEqual(foreign(last.dir), [], `${label}: no quarantine copy`);
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown', `${label}: the dirty commit is replayed from the journal`);
  t.diagnostic(
    `${label}: tsx's relay timed out in all ${RELAY_ATTEMPTS} runs (no report of the signal reached tsx within its ` +
      `30 ms window: SIGKILL, exit ${TSX_RELAY_KILL_EXIT}); the next boot recovered the last run (projection ` +
      `${projection}); ${loadNote()}; runs: ${timedOut.map(describeRun).join(' | ')}`
  );
  return null;
}

test('SIGTERM to the tsx parent: flowPc’s exit(0) runs, the exit listener flushes projection and checkpoint, the lock is released, the next boot is ok', async (t) => {
  const r = await runRelayed(t, 'normal', (parentPid) => process.kill(parentPid, 'SIGTERM'), { dirs: runDirs(t) });
  if (!r) return; // tsx's relay timed out in every run: recovery checked instead (runRelayed)
  assert.equal(r.code, 0, `${describeRun(r)}\n${r.stderr}`);
  assert.equal(r.childExit, '0');
  assert.deepEqual(r.events, ['hidden 1', 'report SIGTERM', 'optical SIGTERM', 'flowpc SIGTERM']);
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

test('a flush far slower than tsx’s 30 ms windows is never cut short: the signal is reported before it starts (parent alone, and the whole group)', async (t) => {
  const dirs = runDirs(t);
  for (const group of [false, true]) {
    const r = await runRelayed(
      t,
      'slow-flush',
      (parentPid) => process.kill(group ? -parentPid : parentPid, 'SIGTERM'),
      { group, dirs }
    );
    if (!r) continue; // tsx's relay timed out in every run: recovery checked instead (runRelayed)
    const label = group ? 'process group' : 'parent alone';
    assert.equal(r.code, 0, `${label}: ${describeRun(r)}\n${r.stderr}`);
    assert.equal(r.signal, null, label);
    assert.equal(r.childExit, '0', `${label}: the child reached the end of its exit listeners (no SIGKILL)`);
    assert.deepEqual(r.events, [...HANDLED, 'slow write'], `${label}: the report was written before the flush started`);
    assert.ok(r.ms >= 400, `${label}: ${r.ms} ms`);
    assert.ok(r.released, label);
    const { store, boot } = reopen(r.dir);
    assert.equal(boot().projection, 'ok', label);
    assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown', label);
  }
});

test('SIGHUP (not relayed by tsx) to the child: the optical-flow listener re-raises, the store’s listener is then alone and exits 129 after the flush', async (t) => {
  const r = await runChild('normal', (_parentPid, childPid) => process.kill(childPid, 'SIGHUP'), { dirs: runDirs(t) });
  assert.equal(r.childExit, '129');
  assert.equal(r.code, 129, 'tsx exits with its child’s code');
  assert.deepEqual(r.events, ['hidden 1', 'optical SIGHUP']);
  assert.ok(r.released);
  assert.match(r.stdout, /guardado al apagar \(código 129/);
  const { store, boot } = reopen(r.dir);
  assert.equal(boot().projection, 'ok');
  assert.equal(store.peek('doc-b')!.topic, 'dirty at shutdown');
});

test('a kill between the ring save and the rename (§9.2): the next boot rewrites data/live from the journal, never quarantines', async (t) => {
  const r = await runRelayed(t, 'kill-mid-flush', (parentPid) => process.kill(parentPid, 'SIGTERM'), { dirs: runDirs(t) });
  if (!r) return; // tsx's relay timed out in every run: recovery checked instead (runRelayed)
  assert.equal(r.code, 128 + os.constants.signals.SIGKILL, `tsx reports its child’s SIGKILL; ${describeRun(r)}`);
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

test('G11: a kill between the projection temp’s fsync and its rename leaves the whole temp; the next process’s boot sweep deletes it', async (t) => {
  const r = await runRelayed(t, 'kill-in-rename', (parentPid) => process.kill(parentPid, 'SIGTERM'), { dirs: runDirs(t) });
  if (!r) return; // tsx's relay timed out in every run: recovery checked instead (runRelayed)
  assert.equal(r.code, 128 + os.constants.signals.SIGKILL, `tsx reports its child’s SIGKILL; ${describeRun(r)}\n${r.stderr}`);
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
