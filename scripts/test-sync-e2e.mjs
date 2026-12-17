#!/usr/bin/env node
/**
 * E2E of the document store against the REAL server.ts in test mode (sync plan P1.3, design p1.3 §18-§20, §23.8).
 *
 * Every scenario gets a fresh TMPDIR (with the .huellas-test-tmp marker), store, data copy and fake GitHub
 * (tests/sync/fakeGithub.ts, in this process). The server is started the way launchd starts it: a tsx parent with
 * the server as its child (`<node v22 if present> node_modules/tsx/dist/cli.mjs server.ts`, cwd = this worktree,
 * NODE_ENV=production), on port 4300 (never 4200, the real server), and driven with scripted HTTP only: browser
 * User-Agents act as tabs, others as agents. A real browser tab is never opened on a test server (the Pages bundle
 * carries a GitHub token, §18).
 *
 * After every scenario: no TestGuardError in the server log (fs or network guard), the worktree's
 * `git status --porcelain` unchanged, the server stopped and its temp dir removed (unless --keep).
 *
 * Baseline (D4): --baseline-out <dir> records, for the legacy and compare scenarios, the HTTP answers and the written
 * bytes (normalized: timestamps, generated ids, temp paths, the run's UTC day in file names such as
 * doc-store/shadow/compare-YYYY-MM-DD.jsonl); --baseline-in <dir> compares a later run with it.
 *
 * Load (carga-mac/investigacion/INFORME.md): the test server and the CLI run under `taskpolicy -b` (priority 4 and
 * background I/O, same pid, inherited by tsx's child); `nice -n 15` only where taskpolicy is missing (on this Mac nice
 * does not lower the priority). Waits are then ×3 by default (--timeout-scale). Before each scenario the harness reads
 * the load logger's last line (carga-mac/carga-YYYY-MM-DD.jsonl) and waits, up to --load-wait minutes, while the 1-min
 * load is ≥ 16, the live server takes ≥ 200 ms on /api/version, swap traffic reaches 100 MB in 20 s or the memory
 * pressure is raised: heavy work starts only with load < 16, pressure 1, swap < 100 MB and apiMs < 200 (the owner's
 * CLAUDE.md §7, INFORME.md §6 step 1). Without a fresh logger line it reads the load (os.loadavg), the memory pressure
 * (sysctl kern.memorystatus_vm_pressure_level) and the swap traffic (vm_stat) itself. Each scenario's details record
 * the load and memory at its start and end.
 *
 *   tsx scripts/test-sync-e2e.mjs [--data <file>] [--only a,b] [--keep] [--node <path>] [--port <n>]
 *                                 [--baseline-out <dir>] [--baseline-in <dir>] [--timeout-scale <x>]
 *                                 [--load-wait <min>] [--load-log <dir>] [--list]
 *   tsx scripts/test-sync-e2e.mjs --serve [--mode off|compare|on] [--data <file>] [--port <n>]
 *
 * --serve (§20 rehearsal) leaves one test server with the fake GitHub running for the scripted rehearsal steps and
 * prints its addresses; Ctrl-C stops it with SIGTERM and cleans up. It refuses to start, like the scenarios, while
 * port 4300 answers or a Smooth Slow Motion bake runs (J22); other ffmpeg jobs only get a note (the copy runs at
 * background priority).
 *
 * Scenarios 18 and 19 come from review 1: the backup and undelete routes' legacy bodies (F36) and the key writers
 * on a torn data/config.json (F37, J17). Scenario 22 (unavailable-order) comes from review 3: orders on an unavailable
 * doc wait until it is repaired (rutas-1, F04); number 21 is the integration branch's thumbnail-race. Scenario 23
 * (push-retry, in on and compare) comes from the §20 rehearsal: a failed push is retried on its own.
 *
 * Exit codes: 0 every scenario passed, 1 a scenario failed, 2 refused to start (or stopped by the load: the rest
 * skipped).
 * User-facing text is Spanish (with the English word next to it in the summary table).
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_SERVER_PORT = 4200;
const DEFAULT_PORT = 4300;
const TEST_TMP_MARKER = '.huellas-test-tmp';
const PUSH_GAP_MS = 1000;
/** Scenario i6 (G04): its server's push gap (×T, at least 20 s), so the agent's clear stays unpushed while the tick pulls. */
const I6_PUSH_GAP_MS = 15000;
/** Scenario i6 (G04): the sha the fake's Contents API reports meanwhile (no blob has it, so the tick pulls). */
const I6_UNKNOWN_CONTENTS_SHA = crypto.createHash('sha1').update('e2e i6: sha desconocido de la API Contents').digest('hex');
const BALLAST_BYTES = 1024 * 1024;
/**
 * tsx's parent exit after it SIGKILLed a child that did not report a relayed SIGTERM within 30 ms (128 + 15,
 * node_modules/tsx relaySignals): the child's exit listeners never ran (scenario sigterm: a reason to stop once more,
 * never a pass).
 */
const TSX_RELAY_KILL_EXIT = 143;
/** Heavy children start at background priority (INFORME.md §6 step 3): taskpolicy -b; nice 15 only as a fallback. */
const TASKPOLICY_BIN = '/usr/sbin/taskpolicy';
const NICE_BIN = '/usr/bin/nice';
/** The load logger's folder (carga-mac/registrar_carga.py writes carga-YYYY-MM-DD.jsonl there every 20 s). */
const LOAD_LOG_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'carga-mac');
const LOAD_WAIT_DEFAULT_MIN = 20;
/**
 * Before each scenario the harness waits while any of these is reached: heavy work starts only with the 1-min load
 * < 16, memory pressure 1, swap traffic < 100 MB in 20 s and the live server answering /api/version in < 200 ms (the
 * owner's start rule, CLAUDE.md §7 and carga-mac/investigacion/INFORME.md §6 step 1; INFORME §5's 500 ms column is
 * when to wait with nothing heavy running). apiMs is the live server's /api/version time, swap traffic is swap-ins
 * plus swap-outs per 20 s, pressure 2 = warning, 4 = critical.
 */
export const LOAD_LIMITS = Object.freeze({ load1: 16, apiMs: 200, swapMB20s: 100, pressure: 2 });
/**
 * A logger line older than this means the logger stopped (it runs until 12/29, and not after a reboot): then the load
 * comes from os.loadavg(), the memory pressure from sysctl and the swap traffic from vm_stat (readLoadSample).
 */
const LOAD_SAMPLE_MAX_AGE_MS = 2 * 60 * 1000;
const LOAD_POLL_MS = 30 * 1000;
/**
 * Without the logger: vm_stat's swap counters of the previous sample give the swap traffic across waitForQuietMac's
 * poll while they are between these ages; else two readings this far apart (the sample then takes 2 s).
 */
const OS_SWAP_GAP_MIN_MS = 1000;
const OS_SWAP_GAP_MAX_MS = 2 * LOAD_POLL_MS;
const OS_SWAP_SHORT_GAP_MS = 2000;
const UA = {
  tab: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  agent: 'huellas-e2e-agent/1.0',
};
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// ── small helpers ───────────────────────────────────────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const exists = (p) => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};
const readText = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};
const readJson = (p) => {
  const t = readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size, sha: sha256(fs.readFileSync(file)) };
  } catch {
    return null;
  }
}
function listFiles(dir, rel = '', out = []) {
  let ents = [];
  try {
    ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) listFiles(dir, r, out);
    else out.push(r);
  }
  return out;
}
function realOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
const truncate = (s, n = 160) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const fmtSec = (ms) => `${(ms / 1000).toFixed(1)} s`;
const isoAt = (ms) => new Date(ms).toISOString();
const enc = encodeURIComponent;
/** A status field that means "yes": a non-empty string, true, a non-empty array. */
const truthyState = (v) => (typeof v === 'string' ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : Boolean(v));

class ScenarioError extends Error {}
class RefusedError extends Error {}
/** The Mac stayed loaded longer than --load-wait before a scenario: the run stops there (the rest skipped). */
export class LoadTooHighError extends Error {
  constructor(message, sample, reasons) {
    super(message);
    this.sample = sample;
    this.reasons = reasons;
  }
}

// ── options ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const o = {
    data: '',
    only: [],
    keep: false,
    node: '',
    port: DEFAULT_PORT,
    baselineOut: '',
    baselineIn: '',
    list: false,
    help: false,
    // null: the default for the server's priority (defaultTimeoutScale), set in main()
    timeoutScale: null,
    loadWaitMin: LOAD_WAIT_DEFAULT_MIN,
    loadLog: LOAD_LOG_DIR,
    serverEntry: 'server.ts',
    serve: false,
    mode: 'on',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new RefusedError(`falta el valor de ${a}`);
      return v;
    };
    if (a === '--data') o.data = path.resolve(next());
    else if (a === '--only') o.only.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--keep') o.keep = true;
    else if (a === '--node') o.node = path.resolve(next());
    else if (a === '--port') o.port = Number(next());
    else if (a === '--baseline-out') o.baselineOut = path.resolve(next());
    else if (a === '--baseline-in') o.baselineIn = path.resolve(next());
    else if (a === '--timeout-scale') o.timeoutScale = Number(next());
    else if (a === '--load-wait') o.loadWaitMin = Number(next());
    else if (a === '--load-log') o.loadLog = path.resolve(next());
    else if (a === '--server-entry') o.serverEntry = next();
    else if (a === '--serve') o.serve = true;
    else if (a === '--mode') o.mode = next();
    else if (a === '--list') o.list = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new RefusedError(`opción desconocida: ${a} (usa --help)`);
  }
  if (!Number.isInteger(o.port) || o.port < 1024 || o.port > 65535) throw new RefusedError('--port debe ser un puerto entre 1024 y 65535');
  if (o.port === REAL_SERVER_PORT) throw new RefusedError('el puerto 4200 es el del servidor real: el E2E nunca lo usa');
  if (o.timeoutScale !== null && !(o.timeoutScale > 0)) throw new RefusedError('--timeout-scale debe ser un número positivo');
  if (!(o.loadWaitMin >= 0)) throw new RefusedError('--load-wait debe ser un número de minutos (0: no esperar)');
  if (!['off', 'compare', 'on'].includes(o.mode)) throw new RefusedError('--mode debe ser off, compare u on');
  return o;
}

/**
 * The waits' multiplier when --timeout-scale is not given: background priority (taskpolicy -b) makes the server and
 * its timers slower, so ×3; ×1 when the server runs at normal priority (taskpolicy missing).
 */
export function defaultTimeoutScale(priority) {
  return priority === 'taskpolicy -b' ? 3 : 1;
}

const HELP = `E2E del almacén de documentales (P1.3) contra el server.ts real en modo de prueba.

Uso: npm run test:e2e -- [opciones]   (o: tsx scripts/test-sync-e2e.mjs [opciones])
  --data <archivo>        usa una copia de documentaries.json (se añaden los documentales sintéticos del E2E)
  --only <a,b>            solo estos escenarios (nombre o número del diseño, p. ej. --only 1,r0d)
  --keep                  conserva las carpetas temporales (se muestran sus rutas)
  --node <ruta>           node para el servidor (por defecto el de launchd, ~/.huellas-runtime/node/bin/node)
  --port <n>              puerto del servidor de prueba (por defecto 4300; nunca 4200)
  --baseline-out <dir>    guarda la línea base de los escenarios legacy y compare (D4)
  --baseline-in <dir>     compara con una línea base guardada
  --timeout-scale <x>     multiplica las esperas (por defecto 3 con prioridad de fondo, taskpolicy -b; 1 sin ella)
  --load-wait <min>       antes de cada escenario, espera hasta estos minutos a que baje la carga de la Mac
                          (por defecto ${LOAD_WAIT_DEFAULT_MIN}; 0: no espera, solo la anota); si no baja, se detiene
  --load-log <dir>        carpeta del registro de carga (por defecto ~/Library/Application Support/HuellasMaster/carga-mac)
  --list                  lista los escenarios
  --serve [--mode m]      ensayo (§20): enciende el servidor de prueba (on por defecto) con el GitHub falso y espera;
                          Ctrl-C lo para con SIGTERM, como launchd. Nunca lo abras en un navegador real.
El servidor de prueba y la CLI corren con prioridad de fondo (taskpolicy -b; nice 15 si no existe).
Salida: 0 todo bien, 1 falló un escenario, 2 no arrancó (comprobaciones previas) o se detuvo por la carga.`;

// ── preflight ───────────────────────────────────────────────────────────────────────────────────────────────────────

function portAnswers(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(v);
    };
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.setTimeout(timeoutMs, () => finish(false));
  });
}

/**
 * Running ffmpeg processes. `bake`: a Smooth Slow Motion bake of the live server (its pieces live in the shared temp
 * dir or an .optical_flow_cache folder) — the one job a second server could damage (J22). Exports and voice jobs are
 * only slowed: the copy runs at background priority (lowPriorityCommand, ServerProc.start).
 */
function ffmpegProcesses() {
  const r = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { unknown: true, list: [] };
  const list = [];
  for (const line of String(r.stdout || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m || !/(^|\/)ffmpeg(\s|$)/.test(m[2])) continue;
    list.push({ pid: m[1], bake: m[2].includes('/.optical_flow_cache/') || m[2].includes('huellas_of_parts') });
  }
  return { unknown: false, list };
}

/**
 * The command line that starts `argv` at background priority. `taskpolicy -b` (macOS) gives the process priority 4 and
 * background I/O; it execs the command (same pid, so SIGTERM, the group kill and the timeouts still reach it) and every
 * child inherits the policy (tsx's server child, its ffmpeg probes). On this Mac `nice` does not lower the priority
 * (carga-mac/investigacion/INFORME.md §6 step 3), so `nice -n 15` is only the fallback where taskpolicy is missing.
 * `how`: 'taskpolicy -b', 'nice 15' or 'normal'.
 */
export function lowPriorityCommand(argv, bins = { taskpolicy: TASKPOLICY_BIN, nice: NICE_BIN }) {
  if (bins.taskpolicy && exists(bins.taskpolicy)) return { argv: [bins.taskpolicy, '-b', ...argv], how: 'taskpolicy -b' };
  if (bins.nice && exists(bins.nice)) return { argv: [bins.nice, '-n', '15', ...argv], how: 'nice 15' };
  return { argv: [...argv], how: 'normal' };
}

/** The scheduling priority (`ps` PRI; 4 = background) of every process in the group led by `pgid`. */
function groupPriorities(pgid) {
  const r = spawnSync('ps', ['-axo', 'pid=,pgid=,pri=,comm='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return [];
  const out = [];
  for (const line of String(r.stdout || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m && Number(m[2]) === pgid) out.push({ pid: Number(m[1]), pri: Number(m[3]), comm: path.basename(m[4].trim()) });
  }
  return out;
}

/** The live server's per-user temp dir (launchd's TMPDIR): the fs guard protects it (J22). */
function sharedTmpDir() {
  if (process.platform === 'darwin') {
    const r = spawnSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' });
    const v = String(r.stdout || '').trim().replace(/\/+$/, '');
    if (r.status === 0 && v) return v;
  }
  return os.tmpdir().replace(/\/+$/, '');
}

function defaultNode() {
  const launchd = path.join(os.homedir(), '.huellas-runtime', 'node', 'bin', 'node');
  return exists(launchd) ? launchd : process.execPath;
}

function gitStatus() {
  // --no-optional-locks: never take the index lock (other sessions may use git in this worktree meanwhile).
  const r = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) return null;
  return String(r.stdout || '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter(Boolean)
    .sort();
}

async function preflight(o, scenarios) {
  const problems = [];
  let gitIsFile = false;
  try {
    gitIsFile = fs.statSync(path.join(ROOT, '.git')).isFile();
  } catch {}
  if (!gitIsFile) problems.push(`${ROOT} no es un worktree (.git debe ser un archivo): el E2E nunca corre en la carpeta principal`);
  const entry = path.resolve(ROOT, o.serverEntry);
  const entryText = readText(entry);
  if (entryText === null) problems.push(`no existe ${o.serverEntry}`);
  else {
    // The server must have test mode (§18) BEFORE it is started: without it a worktree server would sync the real
    // GitHub with the keychain token and run the real relays.
    const needed = path.basename(entry) === 'server.ts' ? ['captureBootEnv(', 'checkTestModeEnv(', 'installFsHardGuard(', 'installFetchGuard('] : ['checkTestModeEnv('];
    const missing = needed.filter((m) => !entryText.includes(m));
    if (missing.length) problems.push(`${o.serverEntry} no tiene el modo de prueba (§18; falta ${missing.join(', ')}): no se arranca`);
  }
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!exists(tsxCli)) problems.push('falta node_modules/tsx/dist/cli.mjs (npm install)');
  const nodeBin = o.node || defaultNode();
  const nv = spawnSync(nodeBin, ['--version'], { encoding: 'utf8' });
  if (nv.status !== 0) problems.push(`no se puede ejecutar node: ${nodeBin}`);
  if (await portAnswers(o.port)) problems.push(`el puerto ${o.port} ya responde: otro servidor de prueba está encendido`);
  // J22: the real server.ts copy never starts while a Smooth Slow Motion bake runs (test mode skips every sweep and
  // the fs guard protects the shared temp dir; this is the last line of defence). Other ffmpeg jobs (exports, voices)
  // only get a note: the copy runs at background priority. --server-entry with a stub only tests this script's own
  // machinery.
  const notes = [];
  const priority = lowPriorityCommand([]).how;
  const ff = ffmpegProcesses();
  if (path.basename(entry) === 'server.ts') {
    const bakes = ff.list.filter((p) => p.bake);
    if (ff.unknown) problems.push('no se pudo leer la lista de procesos (ps): no se sabe si hay una cámara lenta suavizada en marcha (J22)');
    else if (bakes.length) {
      problems.push(`hay una cámara lenta suavizada en marcha (pid ${bakes.map((p) => p.pid).join(', ')}): espera a que termine (J22)`);
    } else if (ff.list.length) {
      notes.push(`${ff.list.length} ffmpeg en marcha (exportaciones o voces, pid ${ff.list.map((p) => p.pid).join(', ')}): el servidor de prueba corre con prioridad baja (${priority})`);
    }
  }
  if (o.data) {
    const list = readJson(o.data);
    if (!Array.isArray(list) || list.length === 0) problems.push(`--data ${o.data}: no es una lista de documentales`);
  }
  if (o.baselineIn && !exists(o.baselineIn)) problems.push(`--baseline-in ${o.baselineIn}: no existe`);
  if (!scenarios.length) problems.push('ningún escenario elegido');
  if (gitStatus() === null) problems.push('git status no funciona en el worktree');
  return { problems, notes, nodeBin, nodeVersion: String(nv.stdout || '').trim(), tsxCli, entry, priority };
}

// ── load (carga-mac) ────────────────────────────────────────────────────────────────────────────────────────────────

/** The VM page size (vm_stat counts pages): 4096 on this Intel Mac, 16384 on Apple silicon. */
const PAGE_SIZE = (() => {
  const r = spawnSync('/usr/sbin/sysctl', ['-n', 'hw.pagesize'], { encoding: 'utf8' });
  const n = Number(String(r.stdout || '').trim());
  return r.status === 0 && Number.isInteger(n) && n > 0 ? n : 4096;
})();

/** The last complete line of a text file (read from its end; never the whole multi-MB log). */
function lastLineOf(file, maxBytes = 256 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // A line still being written (no newline yet) is skipped.
    lines.pop();
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return lines[i];
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/** macOS's memory pressure (sysctl kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical); null unread. */
export function osMemoryPressure() {
  const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8' });
  const n = Number(String(r.stdout || '').trim());
  return r.status === 0 && Number.isInteger(n) && n > 0 ? n : null;
}

/** vm_stat's cumulative swap-ins and swap-outs (pages since boot); null when unreadable. */
export function osSwapCounters() {
  const r = spawnSync('/usr/bin/vm_stat', [], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  const count = (name) => {
    const m = String(r.stdout || '').match(new RegExp(`^${name}:\\s+(\\d+)\\.?\\s*$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const swapins = count('Swapins');
  const swapouts = count('Swapouts');
  return swapins === null || swapouts === null ? null : { swapins, swapouts };
}

/** Blocks the thread for `ms` (the os fallback's two vm_stat readings; readLoadSample is synchronous). */
function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The os fallback's previous vm_stat reading (readLoadSample's `swapState`). */
const OS_SWAP_STATE = { at: 0, counters: null };

/**
 * The swap traffic without the logger, in MB per 20 s: vm_stat's swap-ins plus swap-outs since the previous sample's
 * reading when that one is 1-60 s old (the delta across waitForQuietMac's 30 s poll), else across two readings 2 s
 * apart. null when vm_stat cannot be read. Keeps this reading in `state` for the next sample.
 */
function osSwapMB20s({ now, pageSize, counters, state, sleepSync }) {
  const cur = counters();
  if (!cur) return null;
  const prevAge = state.counters ? now - state.at : -1;
  let base = null;
  let end = cur;
  let gapMs = 0;
  let endAt = now;
  if (prevAge >= OS_SWAP_GAP_MIN_MS && prevAge <= OS_SWAP_GAP_MAX_MS) {
    base = state.counters;
    gapMs = prevAge;
  } else {
    sleepSync(OS_SWAP_SHORT_GAP_MS);
    const later = counters();
    if (later) {
      base = cur;
      end = later;
      gapMs = OS_SWAP_SHORT_GAP_MS;
      endAt = now + OS_SWAP_SHORT_GAP_MS;
    }
  }
  state.counters = end;
  state.at = endAt;
  if (!base || !(gapMs > 0)) return null;
  const pages = Math.max(0, end.swapins - base.swapins) + Math.max(0, end.swapouts - base.swapouts);
  return Math.round(((pages * pageSize) / (1024 * 1024)) * (20000 / gapMs));
}

/**
 * The newest load sample: the last line of the logger's newest carga-YYYY-MM-DD.jsonl (registrar_carga.py) when it is
 * fresh. Else (`source: 'os'`) the load from `os.loadavg()`, the memory pressure from sysctl and the swap traffic from
 * vm_stat (osSwapMB20s), as the start rule says to look without the logger. Swap traffic is swap-ins plus swap-outs, in
 * MB per 20 s: the logger's swapMB (or, from an older logger, vmDelta in pages), scaled down when the gap since its
 * previous line was longer than 20 s. apiMs: the live server's /api/version time (an error counts with the time it
 * took; unknown without the logger). memLevel: macOS's "available memory" % (recorded, not a reason to wait: it warns
 * late). `osPressure`, `osSwap`, `swapState` and `sleepSync` replace the os readers in tests.
 */
export function readLoadSample(
  dir = LOAD_LOG_DIR,
  {
    now = Date.now(),
    pageSize = PAGE_SIZE,
    osLoad = () => os.loadavg(),
    maxAgeMs = LOAD_SAMPLE_MAX_AGE_MS,
    osPressure = osMemoryPressure,
    osSwap = osSwapCounters,
    swapState = OS_SWAP_STATE,
    sleepSync = sleepSyncMs,
  } = {}
) {
  const fallback = (why) => ({
    source: 'os',
    why,
    load: osLoad().map((x) => Math.round(x * 100) / 100),
    pressure: osPressure(),
    memLevel: null,
    apiMs: null,
    apiError: '',
    swapMB20s: osSwapMB20s({ now, pageSize, counters: osSwap, state: swapState, sleepSync }),
    memMB: null,
    t: '',
  });
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^carga-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort();
  } catch {
    return fallback(`no hay registro de carga en ${dir}`);
  }
  if (!names.length) return fallback(`no hay registro de carga en ${dir}`);
  const file = path.join(dir, names[names.length - 1]);
  let ageMs = Infinity;
  try {
    ageMs = now - fs.statSync(file).mtimeMs;
  } catch {}
  if (!(ageMs <= maxAgeMs)) return fallback(`el registro de carga no se actualiza desde hace ${Number.isFinite(ageMs) ? fmtMin(ageMs) : '?'} (${path.basename(file)})`);
  let rec = null;
  try {
    rec = JSON.parse(lastLineOf(file) || 'null');
  } catch {}
  if (!rec || !Array.isArray(rec.load) || rec.load.length < 1) return fallback(`la última línea de ${path.basename(file)} no tiene la carga`);
  const api = rec.apiMs;
  const apiMs = typeof api === 'number' ? api : api && typeof api === 'object' && typeof api.ms === 'number' ? api.ms : null;
  const apiError = api && typeof api === 'object' ? String(api.error || 'error') : '';
  let swapMB20s = null;
  const gap = typeof rec.gapS === 'number' && rec.gapS > 20 ? rec.gapS : 20;
  const d = rec.vmDelta;
  if (typeof rec.swapMB === 'number') swapMB20s = Math.round(Math.max(0, rec.swapMB) * (20 / gap));
  else if (d && typeof d === 'object' && (typeof d.swapins === 'number' || typeof d.swapouts === 'number')) {
    const bytes = (Math.max(0, d.swapins || 0) + Math.max(0, d.swapouts || 0)) * pageSize;
    swapMB20s = Math.round((bytes / (1024 * 1024)) * (20 / gap));
  }
  return {
    source: 'registro',
    file,
    ageMs,
    t: String(rec.t || ''),
    load: rec.load.map((x) => Number(x)),
    pressure: typeof rec.pressure === 'number' ? rec.pressure : null,
    memLevel: typeof rec.memLevel === 'number' ? rec.memLevel : null,
    apiMs,
    apiError,
    swapMB20s,
    memMB: rec.memMB && typeof rec.memMB === 'object' ? rec.memMB : null,
  };
}

/**
 * Whether a scenario may start now: every value must stay below its limit (LOAD_LIMITS). `reasons` lists, in Spanish,
 * every limit the sample reaches (empty when ok); an unknown value (null) is not a reason.
 */
export function loadVerdict(sample, limits = LOAD_LIMITS) {
  const reasons = [];
  const load1 = Number(sample?.load?.[0]);
  if (Number.isFinite(load1) && load1 >= limits.load1) reasons.push(`carga de 1 min ${load1.toFixed(1)} (límite ${limits.load1})`);
  if (typeof sample?.apiMs === 'number' && sample.apiMs >= limits.apiMs) {
    reasons.push(`el servidor real tarda ${sample.apiMs} ms en /api/version${sample.apiError ? ` (${sample.apiError})` : ''} (límite ${limits.apiMs})`);
  }
  if (typeof sample?.swapMB20s === 'number' && sample.swapMB20s >= limits.swapMB20s) reasons.push(`tráfico de swap ${sample.swapMB20s} MB en 20 s (límite ${limits.swapMB20s})`);
  if (typeof sample?.pressure === 'number' && sample.pressure >= limits.pressure) reasons.push(`presión de memoria ${sample.pressure} (aviso o crítica)`);
  return { ok: reasons.length === 0, reasons };
}

const fmtMin = (ms) => `${(ms / 60000).toFixed(1)} min`;
const fmtGB = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** One line, in Spanish, with the load and the memory of a sample (for the scenario details). */
export function describeLoad(sample) {
  if (!sample) return 'sin datos';
  const parts = [`carga ${(sample.load || []).map((x) => Number(x).toFixed(2)).join(' / ')}`];
  if (sample.source !== 'registro') {
    // Without the logger: the memory signals read directly (sysctl, vm_stat) when they could be read
    if (typeof sample.pressure === 'number') parts.push(`presión ${sample.pressure}`);
    if (typeof sample.swapMB20s === 'number') parts.push(`swap ${sample.swapMB20s} MB/20 s`);
    const from = parts.length > 1 ? 'os.loadavg, sysctl y vm_stat' : 'os.loadavg';
    return `${parts.join(', ')} (${from}; ${sample.why || 'sin registro de carga'})`;
  }
  if (typeof sample.pressure === 'number') parts.push(`presión ${sample.pressure}`);
  if (typeof sample.memLevel === 'number') parts.push(`memoria disponible ${sample.memLevel} %`);
  if (typeof sample.swapMB20s === 'number') parts.push(`swap ${sample.swapMB20s} MB/20 s`);
  if (typeof sample.apiMs === 'number') parts.push(`servidor real ${sample.apiMs} ms${sample.apiError ? ` (${sample.apiError})` : ''}`);
  const m = sample.memMB;
  if (m) {
    const mem = [];
    if (typeof m.free === 'number') mem.push(`libre ${fmtGB(m.free)}`);
    if (typeof m.inactive === 'number') mem.push(`inactiva ${fmtGB(m.inactive)}`);
    if (typeof m.active === 'number') mem.push(`activa ${fmtGB(m.active)}`);
    if (typeof m.wired === 'number') mem.push(`fija ${fmtGB(m.wired)}`);
    if (typeof m.compressor === 'number') mem.push(`comprimida ${fmtGB(m.compressor)}`);
    if (mem.length) parts.push(`memoria: ${mem.join(', ')}`);
  }
  return `${parts.join(', ')}${sample.t ? ` (registro de las ${sample.t.slice(11) || sample.t})` : ''}`;
}

/**
 * Waits until the Mac is quiet enough for the next scenario (loadVerdict), up to `maxWaitMs`, saying why it waits (at
 * once, then every 2 min). maxWaitMs 0 never waits (the sample is only recorded). Throws LoadTooHighError when the
 * limit passes. Returns the sample the scenario starts with and how long it waited.
 */
export async function waitForQuietMac({ sample, maxWaitMs, sleepFn = sleep, now = Date.now, pollMs = LOAD_POLL_MS, log = () => {}, what = 'el escenario' }) {
  const t0 = now();
  let s = sample();
  let v = loadVerdict(s);
  if (v.ok) return { sample: s, waitedMs: 0, ignored: false };
  if (!(maxWaitMs > 0)) {
    log(`carga alta antes de ${what}: ${v.reasons.join('; ')} — sigue sin esperar (--load-wait 0)`);
    return { sample: s, waitedMs: 0, ignored: true };
  }
  log(`carga alta antes de ${what}: ${v.reasons.join('; ')} — espera hasta ${fmtMin(maxWaitMs)} a que baje`);
  let lastLog = t0;
  for (;;) {
    const waited = now() - t0;
    if (waited >= maxWaitMs) {
      throw new LoadTooHighError(`la Mac siguió cargada ${fmtMin(waited)} antes de ${what} (${v.reasons.join('; ')}): se detiene el E2E`, s, v.reasons);
    }
    await sleepFn(Math.min(pollMs, maxWaitMs - waited));
    s = sample();
    v = loadVerdict(s);
    if (v.ok) {
      log(`la carga bajó tras ${fmtMin(now() - t0)}: ${describeLoad(s)}`);
      return { sample: s, waitedMs: now() - t0, ignored: false };
    }
    if (now() - lastLog >= 2 * 60 * 1000) {
      lastLog = now();
      log(`sigue la carga alta (${fmtMin(now() - t0)}): ${v.reasons.join('; ')}`);
    }
  }
}

// ── processes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const LIVE_SERVERS = new Set();
const GUARD_LINE_RE = /TestGuardError|EHUELLASTESTGUARD|\[TestMode\][^\n]*bloquead/;

class ServerProc {
  constructor(run, env, label) {
    this.run = run;
    this.env = env;
    this.label = label;
    this.logFile = path.join(run.tmp, 'logs', `${label}.log`);
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    this.log = '';
    this.guardLines = [];
    this.exit = null;
    this.child = null;
    this.partial = '';
  }

  start() {
    // A stream, closed on 'close' (stdio may still deliver data after 'exit').
    const out = fs.createWriteStream(this.logFile, { flags: 'a' });
    out.on('error', () => {});
    // Background priority (taskpolicy -b, same pid, inherited by tsx's child; nice 15 only without taskpolicy): the
    // owner's exports, voice jobs and the live server keep the CPU (J22, carga-mac/investigacion/INFORME.md).
    const low = lowPriorityCommand([this.run.h.nodeBin, this.run.h.tsxCli, this.run.h.entry]);
    this.priority = low.how;
    const [cmd, ...args] = low.argv;
    this.child = spawn(cmd, args, {
      cwd: ROOT,
      env: this.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    LIVE_SERVERS.add(this);
    this.child.once('close', () => out.end());
    // 'close' comes after 'exit' once stdout and stderr are drained: what the exit listeners printed is in this.log.
    this.closed = new Promise((resolve) => this.child.once('close', resolve));
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      out.write(s);
      this.log += s;
      if (this.log.length > 24 * 1024 * 1024) this.log = this.log.slice(-12 * 1024 * 1024);
      const text = this.partial + s;
      const lines = text.split('\n');
      this.partial = lines.pop() || '';
      for (const line of lines) if (GUARD_LINE_RE.test(line)) this.guardLines.push(line);
    };
    this.child.stdout.on('data', onData);
    this.child.stderr.on('data', onData);
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        this.exit = { code, signal };
        LIVE_SERVERS.delete(this);
        if (this.partial && GUARD_LINE_RE.test(this.partial)) this.guardLines.push(this.partial);
        resolve(this.exit);
      });
    });
  }

  get alive() {
    return this.child && !this.exit;
  }

  groupAlive() {
    if (!this.child?.pid) return false;
    try {
      process.kill(-this.child.pid, 0);
      return true;
    } catch (e) {
      return e?.code === 'EPERM';
    }
  }

  killGroup(signal = 'SIGKILL') {
    if (!this.child?.pid) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {}
  }

  /** SIGTERM to the tsx parent (as launchd does); SIGKILL to the whole group after the timeout. */
  async stop(timeoutMs) {
    if (!this.child) return { code: null, signal: null, forced: false };
    if (this.exit) {
      if (this.groupAlive()) this.killGroup('SIGKILL');
      return { ...this.exit, forced: false };
    }
    try {
      this.child.kill('SIGTERM');
    } catch {}
    const res = await Promise.race([this.exited, sleep(timeoutMs).then(() => null)]);
    if (res) {
      // The server's own children (ffmpeg -version…) never outlive it.
      if (this.groupAlive()) {
        await sleep(300);
        this.killGroup('SIGKILL');
      }
      return { ...res, forced: false };
    }
    this.killGroup('SIGKILL');
    const after = await Promise.race([this.exited, sleep(5000).then(() => null)]);
    return { ...(after || { code: null, signal: 'SIGKILL' }), forced: true };
  }

  tail(n = 30) {
    const lines = this.log.split('\n');
    return lines.slice(-n).join('\n');
  }
}

function killAllNow() {
  for (const s of LIVE_SERVERS) s.killGroup('SIGKILL');
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One request, no keep-alive (each server lives on the same port in turn). */
function httpRequest(port, method, urlPath, { body, headers = {}, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        agent: false,
        headers: {
          Connection: 'close',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, contentType: String(res.headers['content-type'] || ''), text, json, bytes });
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`tiempo agotado (${timeoutMs} ms) en ${method} ${urlPath}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ── fixture ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const IDS = {
  a: 'e2e-doc-a',
  b: 'e2e-doc-b',
  c: 'e2e-doc-c',
  locked: 'e2e-doc-bloqueado',
  capcut: 'e2e-doc-capcut',
  gemini: 'e2e-doc-orden-gemini',
  rename: 'e2e-doc-orden-renombrar',
};

/**
 * Synthetic docs: plain docs, a locked doc, a CapCut doc and (when asked) docs carrying remote orders, with folders
 * under TMPDIR. Headers and rawClipsText are empty, so the legacy reader's header repairs leave them as they are.
 */
function syntheticDocs(run, opts = {}) {
  const now = Date.now();
  const base = Math.floor(now / 1000) * 1000 - 7 * 24 * 3600 * 1000;
  const at = (sec) => isoAt(base + sec * 1000);
  const folder = (name) => {
    const p = path.join(run.paths.folders, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const clip = (docId, n) => ({
    id: `${docId}-clip-${n}`,
    clipNumber: n,
    timeRange: `00:${String((n - 1) * 8).padStart(2, '0')} - 00:${String(n * 8).padStart(2, '0')}`,
    narrationSegment: `Narración ${n} de ${docId}.`,
    imagePrompt: `Imagen inicial ${n}: plano general de una calle antigua al amanecer (${docId}).`,
    videoPrompt: `Clip ${n}: la cámara avanza despacio por la calle antigua (${docId}).`,
  });
  // Every doc has its folder under TMPDIR, so no route ever looks for it by title in the real iCloud folders.
  const doc = (id, title, sec, extra = {}) => ({
    id,
    title,
    subtitle: '',
    topic: `Tema ${title}`,
    productionType: 'DOCUMENTAL_16X9',
    status: 'planificacion',
    createdAt: at(sec - 3600),
    updatedAt: at(sec),
    primaryLanguage: 'es',
    publishTitle: `Publicación ${title}`,
    publishDescription: `Descripción ${title}`,
    operationalHeader: '',
    rawClipsText: '',
    voiceoverScript: '',
    downloadFolderPath: folder(title),
    downloadFolderName: title,
    promptConfig: { TEMA_VIDEO: `Tema ${title}` },
    clips: [clip(id, 1), clip(id, 2)],
    ...extra,
  });
  const docs = [
    doc(IDS.a, 'E2E Documental A', 60),
    doc(IDS.b, 'E2E Documental B', 50),
    doc(IDS.c, 'E2E Documental C', 40),
    doc(IDS.locked, 'E2E Documental Bloqueado', 30, {
      voiceoverScript: 'Guion grabado y congelado del documental bloqueado; no debe cambiar.',
      promptConfig: { TEMA_VIDEO: 'Tema bloqueado', PRODUCTION_LOCKED: 'YES', PRODUCTION_LOCK_AT: String(base - 24 * 3600 * 1000) },
    }),
    doc(IDS.capcut, 'E2E Documental CapCut', 20, {
      capcutImport: { source: 'capcut', importedAt: at(10), srt: 'Subtitulos/final.srt' },
      downloadFolderPath: folder('E2E CapCut'),
      downloadFolderName: 'E2E CapCut',
    }),
  ];
  if (opts.remoteGemini) {
    docs.push(
      doc(IDS.gemini, 'E2E Orden de Gemini', 15, {
        promptConfig: {
          TEMA_VIDEO: 'Tema orden de Gemini',
          REMOTE_GEMINI_STAGE_COMMAND_JSON: JSON.stringify({
            commandId: opts.remoteGemini,
            docId: IDS.gemini,
            prompt: 'Prueba E2E: orden remota de Gemini (no se envía a ningún sitio).',
            stageNumber: 1,
            requestedAt: now,
          }),
        },
      })
    );
  }
  if (opts.remoteRename) {
    const old = folder('E2E Renombrar');
    docs.push(
      doc(IDS.rename, 'E2E Orden de renombrar', 12, {
        downloadFolderPath: old,
        downloadFolderName: 'E2E Renombrar',
        promptConfig: {
          TEMA_VIDEO: 'Tema orden de renombrar',
          REMOTE_RENAME_COMMAND_JSON: JSON.stringify({
            commandId: opts.remoteRename,
            newName: 'E2E Renombrada',
            oldFolderName: 'E2E Renombrar',
            oldFolderPath: old,
          }),
        },
      })
    );
  }
  return docs;
}

// ── baseline (D4) ───────────────────────────────────────────────────────────────────────────────────────────────────

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const EPOCH_MS_RE = /\b(?:1[5-9]|2[0-4])\d{11}\b/g;
const GENERATED_ID_RE = /\bdoc-\d{13}-[a-z0-9]{1,8}\b/g;

/** Normalizes what legitimately differs between two runs: timestamps, generated ids, this run's paths and URLs. */
function makeNormalizer(run) {
  const idMap = new Map();
  const reps = [];
  for (const p of [run.tmp, realOr(run.tmp)]) reps.push([p, '<tmp>']);
  for (const p of [ROOT, realOr(ROOT)]) reps.push([p, '<repo>']);
  if (run.fake?.url) reps.push([run.fake.url, '<github>']);
  reps.sort((x, y) => y[0].length - x[0].length);
  const str = (s) => {
    let out = s;
    for (const [from, to] of reps) if (from && out.includes(from)) out = out.split(from).join(to);
    out = out.replace(GENERATED_ID_RE, (m) => {
      if (!idMap.has(m)) idMap.set(m, `<nuevo-id-${idMap.size + 1}>`);
      return idMap.get(m);
    });
    return out.replace(ISO_RE, '<iso>').replace(EPOCH_MS_RE, '<ms>');
  };
  const norm = (v) => {
    if (typeof v === 'string') return str(v);
    if (typeof v === 'number') return v >= 1.5e12 && v < 2.5e12 ? '<ms>' : v;
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[str(k)] = norm(x);
      return out;
    }
    return v;
  };
  return norm;
}

/** A big value is kept as its hash (and ids), so a 9 MB copy does not make a 9 MB baseline per step. */
function compactValue(v) {
  const text = JSON.stringify(v);
  if (text === undefined || text.length <= 256 * 1024) return v;
  const ids = Array.isArray(v) ? v.map((d) => d?.id).filter(Boolean).slice(0, 200) : undefined;
  return { $hash: sha256(text), $length: text.length, ...(ids ? { $ids: ids } : {}) };
}

function fileFormat(text, parsed) {
  if (parsed === undefined) return `no-json(${text.length})`;
  if (JSON.stringify(parsed, null, 2) === text) return 'pretty2';
  if (`${JSON.stringify(parsed, null, 2)}\n` === text) return 'pretty2+nl';
  if (JSON.stringify(parsed) === text) return 'compact';
  return `otro(${text.length})`;
}

function diffValues(a, b, p = '$', out = [], max = 40) {
  if (out.length >= max) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  const isObj = (x) => x && typeof x === 'object';
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${p}: longitud ${a.length} → ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffValues(a[i], b[i], `${p}[${i}]`, out, max);
    return out;
  }
  if (isObj(a) && isObj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.join('\u0000') !== kb.join('\u0000') && ka.length === kb.length && ka.every((k) => k in b)) out.push(`${p}: mismo contenido, otro orden de claves`);
    for (const k of new Set([...ka, ...kb])) {
      if (!(k in a)) out.push(`${p}.${k}: nuevo = ${truncate(JSON.stringify(b[k]), 100)}`);
      else if (!(k in b)) out.push(`${p}.${k}: desaparece (era ${truncate(JSON.stringify(a[k]), 100)})`);
      else diffValues(a[k], b[k], `${p}.${k}`, out, max);
      if (out.length >= max) break;
    }
    return out;
  }
  out.push(`${p}: ${truncate(JSON.stringify(a), 100)} → ${truncate(JSON.stringify(b), 100)}`);
  return out;
}

// ── a run of one scenario ───────────────────────────────────────────────────────────────────────────────────────────

async function createRun(h, sc) {
  const tmp = fs.mkdtempSync(path.join(h.sharedTmp, `huellas-e2e-${sc.name}-`));
  fs.writeFileSync(path.join(tmp, TEST_TMP_MARKER), JSON.stringify({ e2e: sc.name, pid: process.pid, at: isoAt(Date.now()) }));
  const store = path.join(tmp, 'almacen');
  const dataRoot = path.join(tmp, 'datos');
  const paths = {
    tmp,
    store,
    docStore: path.join(store, 'doc-store'),
    foreign: path.join(store, 'foreign'),
    notSaved: path.join(store, 'not-saved'),
    backups: path.join(store, 'doc-backups'),
    dataRoot,
    tracked: path.join(dataRoot, 'data', 'documentaries.json'),
    mirror: path.join(dataRoot, 'docs', 'data', 'documentaries.json'),
    live: path.join(dataRoot, 'data', 'live', 'documentaries.json'),
    config: path.join(dataRoot, 'data', 'config.json'),
    faults: path.join(tmp, 'fallos.json'),
    folders: path.join(tmp, 'carpetas'),
    cli: path.join(tmp, 'cli'),
  };
  for (const d of [store, path.dirname(paths.tracked), path.dirname(paths.mirror), paths.folders, paths.cli]) fs.mkdirSync(d, { recursive: true });
  const run = { h, sc, tmp, paths, fake: null, servers: [], notes: [], baseline: [], startedAt: Date.now() };
  OPEN_RUNS.add(run);
  try {
    await fillRun(run);
  } catch (err) {
    OPEN_RUNS.delete(run);
    try {
      await run.fake?.close();
    } catch {}
    if (!h.opts.keep) fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return run;
}

/** The fake GitHub, the data copy and GitHub's first commit of a new run. */
async function fillRun(run) {
  const { h, sc, paths } = run;
  const { startFakeGithub } = await import('../tests/sync/fakeGithub.ts');
  // --serve: the admin routes (/__fake/commit, /__fake/head, /__fake/fail) let the rehearsal push "Pages" commits.
  run.fake = await startFakeGithub({ admin: Boolean(sc.serve) });
  // The data copy: the synthetic docs (plus the real copy with --data), written as the legacy writer writes them.
  const synthetic = syntheticDocs(run, sc.fixture || {});
  const real = h.opts.data ? readJson(h.opts.data) : [];
  const ids = new Set(real.map((d) => d?.id));
  const docs = [...real, ...synthetic.filter((d) => !ids.has(d.id))];
  const text = JSON.stringify(docs, null, 2);
  fs.writeFileSync(paths.tracked, text);
  fs.writeFileSync(paths.mirror, text);
  run.fixture = { docs, byId: new Map(docs.map((d) => [d.id, d])), text };
  // GitHub has the same list (and, with a real copy, the names of the voices, so no voice is uploaded).
  const seed = { 'data/documentaries.json': text, 'docs/data/documentaries.json': text, 'README.md': 'Huellas Master (E2E)\n' };
  if (h.opts.data) {
    for (const dir of ['docs/tts-files', 'data/tts-files']) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(ROOT, dir)).filter((n) => !n.startsWith('.'));
      } catch {}
      for (const n of names) seed[`docs/tts-files/${n}`] = `placeholder ${n}\n`;
    }
  }
  run.fake.seed(seed, 'E2E: copia inicial');
  run.norm = makeNormalizer(run);
  return run;
}

function makeCtx(run) {
  const { h, paths, fake } = run;
  const T = (ms) => Math.round(ms * h.opts.timeoutScale);
  let server = null;
  let serverCount = 0;
  let config = { docStore: 'off' };
  /** Where the server log stood when the faults file was last written (waitFaultsApplied reads from there). */
  let faultsLogMark = 0;

  const ctx = {
    run,
    paths,
    fake,
    ids: IDS,
    fixture: run.fixture,
    T,
    get server() {
      return server;
    },
    say(msg) {
      process.stdout.write(`[E2E]   · ${msg}\n`);
    },
    note(msg) {
      run.notes.push(msg);
      ctx.say(`nota: ${msg}`);
    },
    expect(cond, msg) {
      if (!cond) throw new ScenarioError(msg);
    },
    expectEq(got, want, msg) {
      if (JSON.stringify(got) !== JSON.stringify(want)) throw new ScenarioError(`${msg}: esperaba ${truncate(JSON.stringify(want), 120)}, llegó ${truncate(JSON.stringify(got), 120)}`);
    },
    async waitFor(fn, { timeoutMs = 30000, intervalMs = 400, what = 'la condición' } = {}) {
      const limit = Date.now() + T(timeoutMs);
      // A server that dies during the wait ends it at once (only one that was running when the wait began).
      const watched = server && server.alive ? server : null;
      let last;
      for (;;) {
        try {
          last = await fn();
          if (last) return last;
        } catch (e) {
          last = e;
        }
        if (Date.now() > limit) {
          const detail = last instanceof Error ? ` (${truncate(last.message, 140)})` : '';
          throw new ScenarioError(`tiempo agotado (${fmtSec(T(timeoutMs))}) esperando ${what}${detail}`);
        }
        if (watched && !watched.alive) throw new ScenarioError(`el servidor se cerró mientras se esperaba ${what} (código ${watched.exit?.code}):\n${watched.tail(15)}`);
        await sleep(intervalMs);
      }
    },
    /**
     * Inside a scenario, the same wait for a quiet Mac as before each scenario (waitForQuietMac, up to --load-wait);
     * a Mac that stays loaded fails the scenario. Returns the sample it goes on with.
     */
    async waitQuiet(what) {
      try {
        const r = await waitForQuietMac({ sample: h.loadSample, maxWaitMs: h.opts.loadWaitMin * 60 * 1000, log: (m) => ctx.say(m), what });
        return r.sample;
      } catch (err) {
        if (err instanceof LoadTooHighError) throw new ScenarioError(`la Mac siguió cargada antes de ${what} (${err.reasons.join('; ')}): no se pudo seguir`);
        throw err;
      }
    },

    // ── config, faults ──
    writeConfig(sync) {
      config = { ...sync };
      writeAtomic(paths.config, `${JSON.stringify({ sync: config }, null, 2)}\n`);
    },
    /** The sync flags last written to the copy's data/config.json. */
    configNow() {
      return { ...config };
    },
    setFaults(faults) {
      faultsLogMark = server ? server.log.length : 0;
      writeAtomic(paths.faults, JSON.stringify({ enospc: faults.enospc || [], eio: faults.eio || [] }));
    },
    clearFaults() {
      faultsLogMark = server ? server.log.length : 0;
      writeAtomic(paths.faults, '');
    },
    /** Waits for the server to log the fault counts it applied ([TestMode] fallos de disco: ENOSPC n, EIO m). */
    async waitFaultsApplied(enospc, eio) {
      const re = new RegExp(`\\[TestMode\\] fallos de disco: ENOSPC ${enospc}, EIO ${eio}`);
      await ctx.waitFor(() => re.test(server.log.slice(Math.min(faultsLogMark, server.log.length))), {
        timeoutMs: 5000,
        intervalMs: 100,
        what: `que el servidor aplique los fallos (ENOSPC ${enospc}, EIO ${eio})`,
      });
    },

    // ── server ──
    async start({ mode = 'on', storeWrites, env = {}, expectReady = true } = {}) {
      if (server?.alive) throw new ScenarioError('ya hay un servidor encendido en este escenario');
      ctx.writeConfig({ docStore: mode, ...(storeWrites ? { storeWrites } : {}), githubPush: true });
      serverCount += 1;
      const label = `servidor-${serverCount}-${mode}`;
      const serverEnv = {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: process.env.HOME || os.homedir(),
        ...(process.env.USER ? { USER: process.env.USER } : {}),
        ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
        LANG: process.env.LANG || 'es_ES.UTF-8',
        TMPDIR: paths.tmp,
        NODE_ENV: 'production',
        UV_THREADPOOL_SIZE: '32',
        HUELLAS_TEST_MODE: '1',
        PORT: String(h.opts.port),
        HUELLAS_TEST_SHARED_TMPDIR: h.sharedTmp,
        HUELLAS_STORE_DIR: paths.store,
        HUELLAS_TEST_DATA_DIR: paths.dataRoot,
        HUELLAS_DOC_STORE_MODE: mode,
        HUELLAS_GITHUB_API_BASE: fake.url,
        HUELLAS_TEST_PUSH_GAP_MS: String(PUSH_GAP_MS),
        HUELLAS_TEST_BALLAST_BYTES: String(BALLAST_BYTES),
        HUELLAS_TEST_FAULTS_FILE: paths.faults,
        ...env,
      };
      ctx.say(`arranque del servidor (${mode}${storeWrites ? `, escrituras ${storeWrites}` : ''})`);
      // The previous server must be gone and the port free.
      await ctx.waitFor(async () => !(await portAnswers(h.opts.port)), { timeoutMs: 20000, what: `que el puerto ${h.opts.port} quede libre` });
      server = new ServerProc(run, serverEnv, label);
      run.servers.push(server);
      const t0 = Date.now();
      server.start();
      if (!expectReady) return null;
      const limit = Date.now() + T(180000);
      for (;;) {
        if (!server.alive) {
          throw new ScenarioError(`el servidor terminó antes de escuchar (código ${server.exit?.code}, señal ${server.exit?.signal}):\n${server.tail(25)}`);
        }
        let st = null;
        try {
          st = await httpRequest(h.opts.port, 'GET', '/api/status', { headers: { 'User-Agent': UA.tab }, timeoutMs: 5000 });
        } catch {}
        if (st && st.status === 200 && st.json) {
          // Safety net: a server that answers without announcing test mode is stopped at once (static check above).
          // The line is printed at module load; 2 s of grace for the pipe.
          for (let i = 0; i < 20 && !/\[TestMode\] activo/.test(server.log); i++) await sleep(100);
          if (!/\[TestMode\] activo/.test(server.log)) {
            server.killGroup('SIGKILL');
            throw new RefusedError('el servidor respondió sin anunciar «[TestMode] activo»: no está en modo de prueba; se detuvo y el E2E se cancela');
          }
          ctx.say(`servidor listo en ${fmtSec(Date.now() - t0)}${st.json.docStore?.outcome ? ` (outcome ${st.json.docStore.outcome})` : ''}`);
          // Background priority reaches the tsx parent and the server child (ps PRI 4); a note, never a failure
          const prios = server.child?.pid ? groupPriorities(server.child.pid) : [];
          const prioText = prios.map((p) => `${p.comm} ${p.pri}`).join(', ');
          ctx.say(`prioridad: ${server.priority}${prioText ? ` (PRI ${prioText})` : ''}`);
          if (server.priority === 'taskpolicy -b' && prios.some((p) => p.pri > 4)) ctx.note(`el servidor de prueba no quedó del todo en prioridad de fondo (PRI ${prioText})`);
          return st.json;
        }
        if (Date.now() > limit) throw new ScenarioError(`el servidor no respondió en ${fmtSec(T(180000))}:\n${server.tail(25)}`);
        await sleep(500);
      }
    },
    async stop({ expectClean = true } = {}) {
      if (!server) return null;
      const s = server;
      const res = await s.stop(T(30000));
      ctx.say(`servidor parado (código ${res.code}, señal ${res.signal}${res.forced ? ', a la fuerza' : ''})`);
      if (res.forced && expectClean) throw new ScenarioError('el servidor no se detuvo con SIGTERM en 30 s (se mató con SIGKILL)');
      return res;
    },

    // ── HTTP ──
    async http(method, urlPath, { body, ua = 'tab', headers = {}, timeoutMs = 120000 } = {}) {
      return httpRequest(h.opts.port, method, urlPath, {
        body,
        headers: { 'User-Agent': UA[ua] ?? ua, ...headers },
        timeoutMs: T(timeoutMs),
      });
    },
    async status() {
      const r = await ctx.http('GET', '/api/status');
      ctx.expect(r.status === 200 && r.json, `GET /api/status respondió ${r.status}`);
      return r.json;
    },
    async ds() {
      return (await ctx.status()).docStore || {};
    },
    async getDoc(id) {
      return ctx.http('GET', `/api/documentaries/${enc(id)}`);
    },
    async putDoc(id, patch, { ua = 'tab', patchKeys = Object.keys(patch) } = {}) {
      return ctx.http('PUT', `/api/documentaries/${enc(id)}`, { ua, body: { ...patch, id, _patchKeys: patchKeys } });
    },
    async putOk(id, patch, opts = {}) {
      const r = await ctx.putDoc(id, patch, opts);
      ctx.expect(r.status === 200, `PUT ${id} respondió ${r.status}: ${truncate(r.text)}`);
      ctx.expect(!r.json?._notSaved, `PUT ${id} no se guardó (_notSaved, ${r.json?._reason || 'sin motivo'})`);
      return r;
    },
    async cloudSync(ua = 'tab') {
      return ctx.http('POST', '/api/cloud/sync', { ua, body: {} });
    },
    /** The doc's rev from the store route (GET /api/docs/:id), else from GET /api/documentaries/:id. */
    async revOf(id) {
      const r = await ctx.http('GET', `/api/docs/${enc(id)}`);
      if (r.status === 200 && typeof r.json?.rev === 'number') return r.json.rev;
      const g = await ctx.getDoc(id);
      return typeof g.json?.rev === 'number' ? g.json.rev : null;
    },
    async expectOutcome(want, { softWhenMissing = false } = {}) {
      const ds = await ctx.ds();
      if (ds.outcome === undefined && softWhenMissing) {
        ctx.note(`/api/status.docStore sin outcome (código anterior a P1.3, commit 1): no se comprueba «${want}»`);
        return ds;
      }
      ctx.expectEq(ds.outcome, want, '/api/status.docStore.outcome');
      return ds;
    },

    // ── store files ──
    journalLines(docId) {
      const dir = path.join(paths.docStore, 'journal', enc(docId));
      const out = [];
      for (const f of listFiles(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
        for (const line of (readText(path.join(dir, f)) || '').split('\n')) {
          if (!line.trim()) continue;
          try {
            out.push(JSON.parse(line));
          } catch {}
        }
      }
      return out;
    },
    hasDeleteJournaled(docId) {
      return ctx.journalLines(docId).some((l) => l?.mark === 'delete');
    },
    /** Copies kept in foreign/ (the store root's, as P0 lays it out; doc-store/foreign/ too, to be safe). */
    foreignFiles() {
      return [...listFiles(paths.foreign), ...listFiles(path.join(paths.docStore, 'foreign')).map((f) => `doc-store/${f}`)];
    },
    backupFiles() {
      return listFiles(paths.backups);
    },
    liveList() {
      return readJson(paths.live);
    },

    // ── fake GitHub ──
    headList(commit) {
      const text = fake.readFile('data/documentaries.json', commit);
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    },
    headDoc(id) {
      return (ctx.headList() || []).find((d) => d?.id === id) || null;
    },
    /** A GitHub Pages tab's push: the head's list with one doc edited at device time `atMs`, on top of the head. */
    pagesEdit(id, patch, atMs = Date.now()) {
      const list = ctx.headList();
      ctx.expect(Array.isArray(list), 'GitHub (fake) no tiene una lista de documentales');
      const d = list.find((x) => x?.id === id);
      ctx.expect(d, `GitHub (fake) no tiene ${id}`);
      Object.assign(d, patch, { updatedAt: isoAt(atMs) });
      return fake.commitAsPages({ 'data/documentaries.json': JSON.stringify(list, null, 2) }, 'Sync documentaries.json (GitHub Pages, E2E)');
    },
    lastCommitIsMac() {
      const top = fake.history()[0];
      return Boolean(top) && top.author !== 'GitHub Pages (fake)' && !/^E2E:/.test(top.message);
    },
    /** A push by the server after `prevHead` whose list satisfies `check`. */
    async waitMacPush(prevHead, check, what) {
      return ctx.waitFor(
        () => {
          if (fake.headCommit() === prevHead || !ctx.lastCommitIsMac()) return false;
          const list = ctx.headList();
          return Array.isArray(list) && check(list) ? list : false;
        },
        { timeoutMs: 40000, what: what || 'un push del servidor a GitHub (fake)' }
      );
    },
    /** The 4.5 s tick ran at least once (its Contents call), then GitHub saw no request for 1.5 s. */
    async waitTickSettled() {
      try {
        await ctx.waitFor(() => fake.requests().some((r) => /\/contents\/data$/.test(r.path)), { timeoutMs: 15000, what: 'la primera vuelta del reloj de 4,5 s' });
      } catch {
        ctx.note('el reloj de 4,5 s no consultó GitHub en 15 s (¿githubPush apagado?)');
        return;
      }
      await ctx.waitFor(
        () => {
          const reqs = fake.requests();
          const last = reqs.length ? reqs[reqs.length - 1].at : 0;
          return Date.now() - last > 1500;
        },
        { timeoutMs: 20000, intervalMs: 300, what: 'que GitHub (fake) quede en calma' }
      );
      // A big list (the rehearsal's real copy) keeps the first tick merging and writing after GitHub went quiet: wait
      // until the docs files stop changing too.
      const stamp = () =>
        [paths.tracked, paths.live]
          .map((p) => {
            try {
              const st = fs.statSync(p);
              return `${st.mtimeMs}:${st.size}`;
            } catch {
              return '-';
            }
          })
          .join('|');
      let seen = stamp();
      let since = Date.now();
      await ctx.waitFor(
        () => {
          const now = stamp();
          if (now !== seen) {
            seen = now;
            since = Date.now();
          }
          return Date.now() - since > T(3000);
        },
        { timeoutMs: 60000, intervalMs: 300, what: 'que el archivo de documentales quede en calma' }
      );
    },
    /** No push pending (the marker file gone) and GitHub quiet for 2 s. */
    async waitPushIdle() {
      const marker = path.join(paths.docStore, 'github-push-pending.json');
      await ctx.waitFor(
        () => {
          const reqs = fake.requests();
          const last = reqs.length ? reqs[reqs.length - 1].at : 0;
          return !exists(marker) && Date.now() - last > 2000;
        },
        { timeoutMs: 45000, intervalMs: 300, what: 'que no quede ningún push pendiente' }
      );
    },
    /**
     * The 4.5 s tick between two runs: the last two GitHub requests are its Contents calls. One run at a time
     * (isCheckingGitHubDocsSha), so the pull a run started (legacy and compare merge the server's own push back) has
     * read, merged and written before the next run's Contents call. GitHub quiet alone is not that: a 10 MB list keeps
     * merging for seconds after its blob came (the rehearsal's real copy).
     */
    async waitTickIdle() {
      const isContents = (r) => r.method === 'GET' && /\/contents\/data$/.test(r.path);
      await ctx.waitFor(
        () => {
          const reqs = fake.requests();
          return reqs.length >= 2 && isContents(reqs[reqs.length - 1]) && isContents(reqs[reqs.length - 2]);
        },
        { timeoutMs: 60000, intervalMs: 200, what: 'que el reloj de 4,5 s acabe la vuelta que empezó (dos consultas seguidas sin bajada)' }
      );
    },

    // ── CLI (scripts/docs.ts) ──
    async cli(args, { timeoutMs = 120000 } = {}) {
      const entry = path.join(ROOT, 'scripts', 'docs.ts');
      ctx.expect(exists(entry), 'falta scripts/docs.ts (la CLI del Set 3)');
      // HUELLAS_TEST_MODE=1 is what makes the CLI a test run (scripts/docs-backup.mjs isTestRun): its fs guard, the
      // copy's data files instead of the main checkout's, never port 4200. Without it a server-down backup would
      // read the main checkout's real data file.
      const env = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: process.env.HOME || os.homedir(),
        LANG: process.env.LANG || 'es_ES.UTF-8',
        TMPDIR: paths.tmp,
        HUELLAS_TEST_MODE: '1',
        HUELLAS_TEST_SHARED_TMPDIR: h.sharedTmp,
        HUELLAS_URL: `http://127.0.0.1:${h.opts.port}`,
        HUELLAS_STORE_DIR: paths.store,
        HUELLAS_TEST_DATA_DIR: paths.dataRoot,
      };
      return new Promise((resolve) => {
        // Background priority too (same pid: the timeout's SIGKILL still reaches it)
        const [cmd, ...cmdArgs] = lowPriorityCommand([h.nodeBin, h.tsxCli, entry, ...args]).argv;
        const child = spawn(cmd, cmdArgs, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        const timer = setTimeout(() => child.kill('SIGKILL'), T(timeoutMs));
        child.once('exit', (code) => {
          clearTimeout(timer);
          ctx.say(`npm run docs -- ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')} → salida ${code}`);
          resolve({ code, stdout, stderr });
        });
      });
    },
    async cliOk(args, opts) {
      const r = await ctx.cli(args, opts);
      ctx.expect(r.code === 0, `npm run docs -- ${args.join(' ')} terminó con ${r.code}: ${truncate(`${r.stderr}${r.stdout}`, 300)}`);
      return r;
    },

    // ── baseline ──
    rec(label, res) {
      if (!run.recording) return;
      const body = res?.json !== undefined ? res.json : res?.text;
      run.baseline.push({ label, status: res?.status, type: String(res?.contentType || '').split(';')[0], body: compactValue(run.norm(body)) });
    },
  };
  return ctx;
}

// ── scenarios ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The outcome of a boot on a store that was never on (§1): config `off` runs the `legacy` row. */
const FRESH_OUTCOME = { off: 'legacy', compare: 'compare', on: 'on' };

/** §19.1: GET list/one, PUT, create, duplicate, DELETE, /api/cloud/sync, outcome; the legacy rows write the tracked file. */
async function scSmoke(ctx, mode) {
  const { ids, paths } = ctx;
  const outcome = FRESH_OUTCOME[mode];
  const trackedBefore = stampOf(paths.tracked);
  await ctx.start({ mode });
  await ctx.expectOutcome(outcome, { softWhenMissing: mode !== 'on' });
  await ctx.waitTickSettled();
  const list = await ctx.http('GET', '/api/documentaries');
  ctx.rec('GET /api/documentaries', list);
  ctx.expect(list.status === 200 && Array.isArray(list.json), `GET /api/documentaries respondió ${list.status}`);
  for (const id of [ids.a, ids.b, ids.locked, ids.capcut]) ctx.expect(list.json.some((d) => d?.id === id), `falta ${id} en la lista`);
  const one = await ctx.getDoc(ids.a);
  ctx.rec('GET /api/documentaries/:id', one);
  ctx.expectEq(one.json?.title, 'E2E Documental A', 'GET uno: título');
  const put = await ctx.putOk(ids.a, { title: 'E2E Documental A (editado)' });
  ctx.rec('PUT /api/documentaries/:id (tab)', put);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'E2E Documental A (editado)', 'GET tras el PUT');
  const put2 = await ctx.putOk(ids.b, { publishDescription: 'Descripción cambiada por un agente' }, { ua: 'agent' });
  ctx.rec('PUT /api/documentaries/:id (agente)', put2);
  const created = await ctx.http('POST', '/api/documentaries', { body: { title: 'E2E Creado' } });
  ctx.rec('POST /api/documentaries', created);
  ctx.expect(created.status === 200 && typeof created.json?.id === 'string' && !created.json?._notSaved, `crear respondió ${created.status}: ${truncate(created.text)}`);
  const dup = await ctx.http('POST', `/api/documentaries/${ids.c}/duplicate`, { body: {} });
  ctx.rec('POST /api/documentaries/:id/duplicate', dup);
  ctx.expect(dup.status === 200 && dup.json?.id && dup.json.id !== ids.c && !dup.json?._notSaved, `duplicar respondió ${dup.status}: ${truncate(dup.text)}`);
  const del = await ctx.http('DELETE', `/api/documentaries/${enc(created.json.id)}`);
  ctx.rec('DELETE /api/documentaries/:id', del);
  ctx.expect(del.status === 200 && del.json?.success === true, `borrar respondió ${del.status}: ${truncate(del.text)}`);
  ctx.expectEq((await ctx.getDoc(created.json.id)).status, 404, 'GET de un documental borrado');
  const cs = await ctx.cloudSync();
  ctx.rec('POST /api/cloud/sync', cs);
  ctx.expect(cs.status === 200 && /^application\/json/.test(cs.contentType), `/api/cloud/sync: ${cs.status} ${cs.contentType}`);
  const csIds = (cs.json?.documentaries || []).map((d) => d?.id);
  ctx.expect(csIds.includes(dup.json.id) && !csIds.includes(created.json.id), '/api/cloud/sync no refleja crear/duplicar/borrar');
  ctx.rec('GET /api/version', await ctx.http('GET', '/api/version'));
  await ctx.waitPushIdle();
  await ctx.stop();
  const tracked = readText(paths.tracked) || '';
  if (mode === 'on') {
    ctx.expectEq(stampOf(paths.tracked), trackedBefore, 'en on nadie escribe el archivo del repositorio (R50)');
    const live = ctx.liveList();
    ctx.expect(Array.isArray(live) && live.some((d) => d?.title === 'E2E Documental A (editado)'), 'data/live no tiene el cambio');
  } else {
    ctx.expect(!exists(paths.live), `en ${outcome} no debe existir data/live (J5)`);
    ctx.expect(!exists(path.join(paths.docStore, 'meta.json')), `en ${outcome} no debe existir doc-store/meta.json`);
    ctx.expect(tracked.includes('E2E Documental A (editado)'), `en ${outcome} el archivo del repositorio es el archivo vivo`);
    ctx.expect((readText(paths.mirror) || '').includes('E2E Documental A (editado)'), `en ${outcome} se escribe la copia docs/data`);
  }
  const pushed = ctx.headDoc(ids.a);
  ctx.expectEq(pushed?.title, 'E2E Documental A (editado)', 'GitHub (fake) recibió el cambio');
}

/** §19.2: first boot seeded from the tracked file; data/live; named backup; the tracked files never written (R50). */
async function scFirstBoot(ctx) {
  const { ids, paths } = ctx;
  const t0 = stampOf(paths.tracked);
  const m0 = stampOf(paths.mirror);
  const ds = await ctx.start({ mode: 'on' });
  ctx.expectEq(ds.docStore?.outcome, 'on', 'outcome');
  ctx.expect(ds.docStore?.firstBoot === true || ds.docStore?.bootReport?.firstBoot === true, 'el arranque no se informó como primer arranque');
  await ctx.waitFor(() => exists(paths.live), { timeoutMs: 15000, what: 'data/live/documentaries.json' });
  const live = ctx.liveList();
  ctx.expect(Array.isArray(live), 'data/live no es una lista');
  ctx.expectEq(live.map((d) => d.id).sort(), ctx.fixture.docs.map((d) => d.id).sort(), 'data/live tiene los mismos documentales que el archivo del repositorio');
  ctx.expect(ctx.backupFiles().some((f) => f.includes('primer-arranque-almacen')), 'falta la copia «primer-arranque-almacen» en doc-backups/');
  await ctx.waitTickSettled();
  await ctx.putOk(ids.a, { title: 'Cambio tras el primer arranque' });
  const del = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
  ctx.expect(del.status === 200 && del.json?.success, `borrar respondió ${del.status}`);
  ctx.pagesEdit(ids.b, { topic: 'Editado en GitHub Pages' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.topic === 'Editado en GitHub Pages', { what: 'que el servidor traiga el cambio de Pages' });
  await ctx.waitPushIdle();
  await ctx.stop();
  ctx.expectEq(stampOf(paths.tracked), t0, 'data/documentaries.json no se escribe tras el primer arranque (R50)');
  ctx.expectEq(stampOf(paths.mirror), m0, 'docs/data/documentaries.json no se escribe tras el primer arranque (R50)');
}

/**
 * §19.3 R0d (J24): Pages push A (edit at device time T) ingested at Mac time T+15 s, then Pages push B (built on A,
 * edited at T+5 s on another field): B is applied and survives the next Mac push and the next /api/cloud/sync.
 */
async function scR0d(ctx, mode) {
  const { ids, fake } = ctx;
  await ctx.start({ mode });
  await ctx.expectOutcome(FRESH_OUTCOME[mode], { softWhenMissing: mode !== 'on' });
  await ctx.waitTickSettled();
  const T0 = Date.now() - 15000;
  ctx.pagesEdit(ids.b, { publishDescription: 'Cambio A desde Pages' }, T0);
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.publishDescription === 'Cambio A desde Pages', { what: 'que se ingiera el push A de Pages' });
  ctx.say(`push A ingerido ${fmtSec(Date.now() - T0)} después de la hora del dispositivo`);
  ctx.pagesEdit(ids.b, { topic: 'Cambio B desde Pages' }, T0 + 5000);
  await ctx.waitFor(
    async () => {
      const d = (await ctx.getDoc(ids.b)).json;
      return d?.topic === 'Cambio B desde Pages' && d?.publishDescription === 'Cambio A desde Pages';
    },
    { what: 'que se aplique el push B de Pages (R0d: B editado en T+5 s después de ingerir A en T+15 s)' }
  );
  ctx.rec('GET b tras A y B', await ctx.getDoc(ids.b));
  const prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'Provoca el siguiente push del servidor' });
  const pushed = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'Provoca el siguiente push del servidor'));
  const b = pushed.find((d) => d?.id === ids.b);
  ctx.expectEq([b?.topic, b?.publishDescription], ['Cambio B desde Pages', 'Cambio A desde Pages'], 'el push del servidor conserva A y B');
  const cs = await ctx.cloudSync('iphone');
  ctx.rec('POST /api/cloud/sync tras R0d', cs);
  const bs = (cs.json?.documentaries || []).find((d) => d?.id === ids.b);
  ctx.expectEq([bs?.topic, bs?.publishDescription], ['Cambio B desde Pages', 'Cambio A desde Pages'], 'la siguiente consulta del dispositivo (/api/cloud/sync) ve A y B');
  if (mode === 'on') {
    // P2.1 L2: both Pages pushes are counted as foreign unstamped heads, and neither edit is a would-drop (C1)
    const diag = (await ctx.http('GET', '/api/docs/diagnostics?days=1', { ua: 'agent' })).json || {};
    const gh = diag.sinceBoot?.staleEcho?.github || {};
    ctx.expect((gh.foreignHeads || 0) >= 2 && (gh.unstampedHeads || 0) >= 2, `las subidas de Pages no se contaron: ${truncate(JSON.stringify(gh))}`);
    const conf = (await ctx.http('GET', `/api/docs/conflicts?doc=${enc(ids.b)}&days=1`, { ua: 'agent' })).json?.entries || [];
    // The fake's seeded head carries no rev (the real published copy always does), so its copies run fill-only:
    // only an echo verdict would be wrong here.
    const fromPages = conf.filter((e) => e.sender?.kind === 'github-pages' && /topic|publishDescription/.test(String(e.path)));
    const echoes = fromPages.filter((e) => e.reason !== 'fill-only');
    ctx.expect(!echoes.length, `ediciones seguidas de Pages marcadas como eco: ${truncate(JSON.stringify(echoes))}`);
    if (fromPages.length > echoes.length) ctx.say(`${fromPages.length - echoes.length} valores de Pages en solo rellenar (la cabeza sembrada no lleva rev)`);
  }
  await ctx.waitPushIdle();
  await ctx.stop();
}

/** §19.4 R100: a lowercase «use nano banana 3» reaches neither the stored doc nor the pushed blob. */
async function scCasing(ctx) {
  const { ids, fake } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitTickSettled();
  const prev = fake.headCommit();
  await ctx.putOk(ids.a, {
    operationalHeader: 'Use Omni 1.2 Flash for clips with people; use nano banana 3 for the initial images.',
    rawClipsText: 'Image 1: A wide shot of an old street at dawn; use nano banana 3 for the still.\nClip 1: The camera moves slowly forward.',
  });
  const d = (await ctx.getDoc(ids.a)).json;
  for (const k of ['operationalHeader', 'rawClipsText']) ctx.expect(!String(d?.[k] || '').includes('use nano banana 3'), `${k} guardado con «use nano banana 3» en minúsculas`);
  ctx.expect(String(d?.rawClipsText || '').includes('Nano Banana 3'), 'rawClipsText guardado sin «Nano Banana 3»');
  await ctx.waitMacPush(prev, (list) => {
    const x = list.find((y) => y?.id === ids.a);
    return Boolean(x?.rawClipsText);
  }, 'el push con el cambio de rawClipsText');
  const blob = fake.readFile('data/documentaries.json') || '';
  ctx.expect(!blob.includes('use nano banana 3'), 'el blob subido a GitHub tiene «use nano banana 3» en minúsculas');
  ctx.expect(!(fake.readFile('docs/data/documentaries.json') || '').includes('use nano banana 3'), 'docs/data en GitHub tiene «use nano banana 3»');
  await ctx.stop();
  ctx.expect(!(readText(ctx.paths.live) || '').includes('use nano banana 3'), 'data/live tiene «use nano banana 3» en minúsculas');
}

/** Makes a doc unavailable while the server is down: checkpoint (and .bak) unreadable, journal with a broken line. */
function corruptDoc(ctx, id) {
  const cpDir = path.join(ctx.paths.docStore, 'docs');
  let hit = 0;
  for (const f of listFiles(cpDir)) {
    if (f === `${enc(id)}.json` || f.startsWith(`${enc(id)}.json.`)) {
      fs.writeFileSync(path.join(cpDir, f), '{ punto de control dañado por el E2E');
      hit++;
    }
  }
  ctx.expect(hit > 0, `no hay punto de control de ${id} en doc-store/docs/`);
  const jDir = path.join(ctx.paths.docStore, 'journal', enc(id));
  for (const f of listFiles(jDir).filter((x) => x.endsWith('.jsonl'))) {
    const p = path.join(jDir, f);
    fs.writeFileSync(p, `{ línea dañada por el E2E\n${readText(p) || ''}`);
  }
}

/** A doc's checkpoint files (doc-store/docs/<id>.json and its .bak) and journal files, as bytes by path. */
function docStoreBytes(ctx, id) {
  const cpDir = path.join(ctx.paths.docStore, 'docs');
  const jDir = path.join(ctx.paths.docStore, 'journal', enc(id));
  const out = new Map();
  for (const f of listFiles(cpDir)) {
    if (f === `${enc(id)}.json` || f.startsWith(`${enc(id)}.json.`)) out.set(path.join(cpDir, f), fs.readFileSync(path.join(cpDir, f)));
  }
  for (const f of listFiles(jDir)) out.set(path.join(jDir, f), fs.readFileSync(path.join(jDir, f)));
  return out;
}

/** Repairs a doc made unavailable while the server is down: its saved bytes back, any other file of it removed. */
function restoreDocBytes(ctx, id, saved) {
  for (const p of docStoreBytes(ctx, id).keys()) if (!saved.has(p)) fs.rmSync(p, { force: true });
  for (const [p, bytes] of saved) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
  }
}

/** The ids /api/status.docStore reports unavailable (its list, else the boot report's), as text to search. */
const unavailableText = (ds) => JSON.stringify(ds?.unavailable || ds?.bootReport?.unavailable || []);

/** G02 (review 3): the Pages edit of the unavailable doc during its episode. */
const PAGES_TOPIC_UNAVAILABLE = 'Pages edita el documental no disponible';
// A real pinned comment: protectPublishMetadata drops one under 60 characters as junk (isJunkPublishMetadata)
const PAGES_NOTE_UNAVAILABLE = 'Comentario fijado desde Pages: gracias por ver este documental, cuéntanos qué te pareció.';
/** The answer of a folder rename that reaches test mode's stop (performMacFolderRenameCore never renames there, §18). */
const MSG_TEST_MODE_NO_RENAME = 'Modo de prueba: no se renombran carpetas.';

/**
 * §19.5 R101 (J6), with review 3's G02 (option 2), G06 and rutas-1. An unavailable doc keeps its last good bytes (GET,
 * PUT, the push) and does not stop the sync. In `on` a folder rename and a rename confirmation for it answer notSaved
 * and touch nothing (rutas-1); its copy is a new available doc with its folder path (G06). A Pages edit of it during
 * the episode is kept apart in doc-store/main-copies/ and every push carries it, while the pushes stay the Mac's own
 * (I6): an agent's clear of another doc between two pushes survives them and a pull of the Mac's own head. After the
 * repair (its saved bytes back) the boot merges the kept copy before it listens: the first write, to that doc itself,
 * keeps the Pages edit in GET and in the pushed list.
 */
async function scUnavailable(ctx) {
  const { ids, fake, paths } = ctx;
  const recA = path.join(paths.docStore, 'main-copies', `${enc(ids.a)}.json`);
  const recRel = path.relative(paths.store, recA);
  const processedFile = path.join(paths.docStore, 'processed-commands.json');
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.c, { title: 'Escritura antes de dañar A' });
  // A value of B that main's head (the Mac's own push) holds: an agent clears it during the episode
  await ctx.putOk(ids.b, { publishTitle: 'Título de B (E2E)' });
  await ctx.waitPushIdle();
  ctx.expectEq(ctx.headDoc(ids.b)?.publishTitle, 'Título de B (E2E)', 'GitHub (fake) tiene el publishTitle de B');
  await ctx.stop();
  // A's good bytes are kept for the repair, then A is made unavailable
  const savedA = docStoreBytes(ctx, ids.a);
  ctx.expect([...savedA.keys()].some((p) => path.basename(p) === `${enc(ids.a)}.json`), `no hay punto de control de ${ids.a} que guardar`);
  corruptDoc(ctx, ids.a);
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'on', 'outcome');
  ctx.expect(unavailableText(st.docStore).includes(ids.a), `${ids.a} no figura como no disponible en /api/status`);
  const one = await ctx.getDoc(ids.a);
  ctx.expectEq(one.status, 200, 'GET del documental no disponible');
  ctx.expectEq(String(one.headers['x-doc-unavailable'] || ''), '1', 'cabecera X-Doc-Unavailable');
  ctx.expectEq(one.json?.title, 'E2E Documental A', 'GET devuelve los últimos bytes buenos');
  const put = await ctx.putDoc(ids.a, { title: 'No debe guardarse' });
  ctx.expect(put.status === 200 && put.json?._notSaved === true, `PUT al documental no disponible: ${put.status} ${truncate(put.text)}`);
  await ctx.waitTickSettled();
  ctx.pagesEdit(ids.b, { topic: 'Pages edita otro documental' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.topic === 'Pages edita otro documental', { what: 'que el servidor traiga el cambio de Pages pese al documental no disponible' });
  let prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'El servidor sigue subiendo' });
  const pushed = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'El servidor sigue subiendo'));
  ctx.expectEq(pushed.find((d) => d?.id === ids.a)?.title, 'E2E Documental A', 'el push lleva la copia de main o los últimos bytes buenos del documental no disponible');
  ctx.expectEq(pushed.find((d) => d?.id === ids.b)?.topic, 'Pages edita otro documental', 'el push conserva el cambio de Pages');
  await ctx.waitPushIdle();

  // rutas-1: a folder rename of the unavailable doc is refused (notSaved) before any folder is touched; the same
  // request for an available doc reaches test mode's stop (control)
  const folderA = ctx.fixture.byId.get(ids.a).downloadFolderPath;
  const renameA = await ctx.http('POST', '/api/system/rename-doc-folder', {
    body: { docId: ids.a, newName: 'E2E Documental A renombrado', oldFolderPath: folderA, oldFolderName: 'E2E Documental A', commandId: 'e2e-renombrar-a' },
  });
  ctx.expect(
    renameA.status === 200 && renameA.json?.ok === false && renameA.json?.notSaved === true && /no está disponible/.test(String(renameA.json?.error || '')),
    `renombrar la carpeta del documental no disponible (rutas-1): ${renameA.status} ${truncate(renameA.text)}`
  );
  ctx.expect(exists(folderA) && !exists(path.join(paths.folders, 'E2E Documental A renombrado')), 'se tocó la carpeta del documental no disponible');
  const aAfterRename = await ctx.getDoc(ids.a);
  ctx.expect(
    aAfterRename.status === 200 && String(aAfterRename.headers['x-doc-unavailable'] || '') === '1' && aAfterRename.json?.title === 'E2E Documental A',
    `GET del documental no disponible tras el renombrado rechazado: ${aAfterRename.status} «${aAfterRename.json?.title}»`
  );
  const renameB = await ctx.http('POST', '/api/system/rename-doc-folder', {
    body: { docId: ids.b, newName: 'E2E Documental B renombrado', oldFolderPath: ctx.fixture.byId.get(ids.b).downloadFolderPath, oldFolderName: 'E2E Documental B' },
  });
  ctx.expect(renameB.status === 400 && renameB.json?.error === MSG_TEST_MODE_NO_RENAME, `control: renombrar la carpeta de un documental disponible: ${renameB.status} ${truncate(renameB.text)}`);
  // ...its rename confirmation answers notSaved and writes no ACK; an available doc's gets «all_completed» (control)
  const confirmA = await ctx.http('POST', '/api/system/confirm-remote-rename', {
    body: { commandId: 'e2e-confirma-a', docId: ids.a, videoName: 'E2E Documental A renombrado', mainRenamed: true, deepRenamed: true },
  });
  ctx.expect(confirmA.status === 200 && confirmA.json?.ok === false && confirmA.json?.notSaved === true, `confirmar el renombrado del documental no disponible (rutas-1): ${confirmA.status} ${truncate(confirmA.text)}`);
  ctx.expect(!(await ctx.getDoc(ids.a)).json?.promptConfig?.REMOTE_RENAME_ACK_ID, 'el documental no disponible recibió REMOTE_RENAME_ACK_ID');
  const confirmB = await ctx.http('POST', '/api/system/confirm-remote-rename', {
    body: { commandId: 'e2e-confirma-b', docId: ids.b, videoName: 'E2E Documental B', mainRenamed: true, deepRenamed: true },
  });
  ctx.expect(confirmB.status === 200 && confirmB.json?.ok === true, `control: confirmar el renombrado de un documental disponible: ${confirmB.status} ${truncate(confirmB.text)}`);
  const pcB = (await ctx.getDoc(ids.b)).json?.promptConfig || {};
  ctx.expectEq([pcB.REMOTE_RENAME_ACK_ID, pcB.REMOTE_RENAME_ACK_STATUS], ['e2e-confirma-b', 'all_completed'], 'control: el ACK del renombrado de B');
  // G06: the copy of the unavailable doc is made from its last good bytes, as a new available doc (never a 404) with
  // its folder path; a rename of the copy reaches test mode's stop (the guard after it is covered by a probe, D1)
  const dup = await ctx.http('POST', `/api/documentaries/${enc(ids.a)}/duplicate`, { body: {} });
  ctx.expect(
    dup.status === 200 && typeof dup.json?.id === 'string' && dup.json.id !== ids.a && !dup.json._notSaved,
    `duplicar el documental no disponible (G06): ${dup.status} ${truncate(dup.text)}`
  );
  ctx.expectEq([dup.json.title, dup.json.downloadFolderPath], ['E2E Documental A (Copia)', folderA], 'G06: título y carpeta de la copia');
  const copy = await ctx.getDoc(dup.json.id);
  ctx.expect(copy.status === 200 && !copy.headers['x-doc-unavailable'], `G06: GET de la copia: ${copy.status}${copy.headers['x-doc-unavailable'] ? ' (no disponible)' : ''}`);
  const renameCopy = await ctx.http('POST', '/api/system/rename-doc-folder', {
    body: { docId: dup.json.id, newName: 'E2E Copia renombrada', oldFolderPath: folderA, oldFolderName: 'E2E Documental A' },
  });
  ctx.expect(renameCopy.status === 400 && renameCopy.json?.error === MSG_TEST_MODE_NO_RENAME, `renombrar la carpeta de la copia: ${renameCopy.status} ${truncate(renameCopy.text)}`);
  ctx.expect(exists(folderA) && !exists(path.join(paths.folders, 'E2E Copia renombrada')), 'se tocó la carpeta que la copia comparte con el documental no disponible');
  // (PersistedIdSet saves its file about 500 ms after an add)
  await sleep(ctx.T(1000));
  ctx.expect(!JSON.stringify(readJson(processedFile) || {}).includes('e2e-renombrar-a'), 'la orden del renombrado rechazado quedó como procesada');
  await ctx.waitPushIdle();

  // G02: a Pages edit of A during the episode is kept apart (doc-store/main-copies/); A is still served from its last good bytes
  await ctx.waitTickSettled();
  // G02 (review of the final fix): with main-copies/ full the copy cannot be kept: the pull is not synced and its head
  // not recorded, so the tick pulls that head again on its backoff once the disk is back (never lost behind a seen sha)
  const copiesDir = path.join(paths.docStore, 'main-copies');
  const logMark = ctx.server.log.length;
  ctx.setFaults({ enospc: [copiesDir] });
  await ctx.waitFaultsApplied(1, 0);
  const pagesCommit = ctx.pagesEdit(ids.a, { topic: PAGES_TOPIC_UNAVAILABLE, pinnedComment: PAGES_NOTE_UNAVAILABLE });
  // One line proves this pull failed because of the copy: the tick logs the pull's own error
  const pullFailedForCopy = /GitHub pull failed[^\n]*no se pudo guardar aparte la copia de main de [^\n]*main-copies/;
  await ctx.waitFor(() => pullFailedForCopy.test(ctx.server.log.slice(logMark)), {
    what: 'que la bajada con main-copies/ lleno no guarde la copia y no se dé por buena',
  });
  ctx.expect(ctx.server.log.slice(logMark).includes('no se pudo guardar aparte su copia más nueva de main'), 'falta la línea del almacén sobre la copia no guardada');
  ctx.expect(!exists(recA), `${recRel} existe aunque main-copies/ estaba lleno`);
  ctx.expect(!((await ctx.ds()).mainCopies || []).includes(ids.a), '/api/status lista la copia de A sin haberla guardado');
  ctx.clearFaults();
  await ctx.waitFaultsApplied(0, 0);
  // The tick's backoff after one failed pull is 30 s (real time)
  await ctx.waitFor(async () => ((await ctx.ds()).mainCopies || []).includes(ids.a), {
    timeoutMs: 60000,
    what: 'que el ciclo vuelva a bajar esa versión de main y guarde aparte la copia de A',
  });
  const rec = readJson(recA);
  ctx.expectEq(Object.keys(rec || {}).sort(), ['blob', 'commit', 'doc', 'docId', 'savedAt'], `claves de ${recRel}`);
  ctx.expect(
    rec.docId === ids.a && rec.commit === pagesCommit && /^[0-9a-f]{40}$/.test(String(rec.blob)) && Number.isFinite(Date.parse(rec.savedAt)),
    `${recRel} no es la copia del commit de Pages ${pagesCommit.slice(0, 7)}: ${truncate(JSON.stringify({ ...rec, doc: undefined }))}`
  );
  ctx.expectEq([rec.doc?.topic, rec.doc?.pinnedComment], [PAGES_TOPIC_UNAVAILABLE, PAGES_NOTE_UNAVAILABLE], `${recRel} guarda la copia de Pages`);
  const aDuring = await ctx.getDoc(ids.a);
  ctx.expect(
    aDuring.status === 200 && String(aDuring.headers['x-doc-unavailable'] || '') === '1' && aDuring.json?.topic === 'Tema E2E Documental A',
    `GET de A durante el episodio: ${aDuring.status} «${aDuring.json?.topic}» (debían ser sus últimos bytes buenos)`
  );
  // Push 1 carries main's copy of A
  prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'Push 1 del episodio' });
  const p1 = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'Push 1 del episodio'));
  ctx.expectEq(p1.find((d) => d?.id === ids.a)?.topic, PAGES_TOPIC_UNAVAILABLE, 'J6: el push lleva la copia más nueva de main de A');
  ctx.expectEq(p1.find((d) => d?.id === ids.b)?.publishTitle, 'Título de B (E2E)', 'el push 1 lleva el publishTitle de B');
  await ctx.waitPushIdle();
  ctx.expectEq(readJson(recA)?.commit, pagesCommit, 'una copia igual de main no reescribe el registro guardado');
  // An agent clears B's publishTitle between two pushes: push 2 (main's head is push 1, the Mac's own) keeps it empty
  prev = fake.headCommit();
  await ctx.putOk(ids.b, { publishTitle: '' }, { ua: 'agent' });
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.publishTitle, '', 'el agente vació publishTitle de B');
  const p2 = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.b && d.publishTitle === ''), 'el push del vaciado durante el episodio');
  ctx.expectEq(p2.find((d) => d?.id === ids.a)?.topic, PAGES_TOPIC_UNAVAILABLE, 'el push 2 lleva la copia de main de A');
  await ctx.waitPushIdle();
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.publishTitle, '', 'el push no volvió a llenar publishTitle (I6 durante el episodio)');
  // A pull of the Mac's own head (the pull branch the tick and the relays run; the tick is made to pull, as in i6)
  const ownBlob = fake.fileSha('data/documentaries.json');
  fake.setContentsSha('data/documentaries.json', I6_UNKNOWN_CONTENTS_SHA);
  const mark = fake.requests().length;
  let seen = 'waiting';
  try {
    await ctx.waitFor(() => (seen = ownHeadPullSeen(fake.requests().slice(mark), ownBlob)) !== 'waiting', {
      timeoutMs: 20000,
      intervalMs: 200,
      what: 'que el reloj traiga la cabeza propia',
    });
  } finally {
    fake.setContentsSha('data/documentaries.json', null);
  }
  ctx.expectEq(seen, 'pulled', 'el reloj trajo la cabeza propia (sin un push en medio)');
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.publishTitle, '', 'traer la cabeza propia no vuelve a llenar publishTitle durante el episodio');
  // Push 3
  prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'Push 3 del episodio' });
  const p3 = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'Push 3 del episodio'));
  ctx.expectEq(
    [p3.find((d) => d?.id === ids.b)?.publishTitle, p3.find((d) => d?.id === ids.a)?.topic],
    ['', PAGES_TOPIC_UNAVAILABLE],
    'el push 3: publishTitle de B vacío y la copia de main de A'
  );
  ctx.expectEq(ctx.headDoc(ids.b)?.publishTitle, '', 'GitHub sigue con publishTitle de B vacío');
  await ctx.waitPushIdle();
  await ctx.stop();

  // Repair: A's saved bytes back; the boot merges main's kept copy before it listens (a pull of the Pages commit)
  restoreDocBytes(ctx, ids.a, savedA);
  const st2 = await ctx.start({ mode: 'on' });
  ctx.expect(!unavailableText(st2.docStore).includes(ids.a), `${ids.a} sigue no disponible tras repararlo`);
  ctx.expectEq(st2.docStore?.mainCopies, undefined, '/api/status.docStore.mainCopies tras reparar (la copia se fusiona antes de escuchar)');
  ctx.expect(!exists(recA), `${recRel} sigue ahí tras fusionarse`);
  ctx.expect(
    new RegExp(`${ids.a} vuelve a estar disponible: se fusionó su copia de main guardada \\(commit ${pagesCommit.slice(0, 7)}`).test(ctx.server.log),
    'falta la línea «vuelve a estar disponible: se fusionó su copia de main guardada» con el commit de Pages'
  );
  const aRepaired = await ctx.getDoc(ids.a);
  ctx.expect(aRepaired.status === 200 && !aRepaired.headers['x-doc-unavailable'], `GET de A tras reparar: ${aRepaired.status}${aRepaired.headers['x-doc-unavailable'] ? ' (no disponible)' : ''}`);
  ctx.expectEq(
    [aRepaired.json?.topic, aRepaired.json?.pinnedComment, aRepaired.json?.title],
    [PAGES_TOPIC_UNAVAILABLE, PAGES_NOTE_UNAVAILABLE, 'E2E Documental A'],
    'A tras reparar tiene lo que Pages cambió durante el episodio'
  );
  const pullLine = ctx.journalLines(ids.a).filter((l) => l?.origin?.actor === 'server:github-pull').pop();
  ctx.expectEq([pullLine?.origin?.kind, pullLine?.origin?.commit], ['github-pages', pagesCommit], 'origen de la fusión en el diario de A (una bajada del commit de Pages)');
  // The first write after the repair goes to A itself: GET and the push keep the Pages edit
  prev = fake.headCommit();
  await ctx.putOk(ids.a, { title: 'Primera escritura tras reparar' });
  const aWritten = (await ctx.getDoc(ids.a)).json;
  ctx.expectEq(
    [aWritten?.title, aWritten?.topic, aWritten?.pinnedComment],
    ['Primera escritura tras reparar', PAGES_TOPIC_UNAVAILABLE, PAGES_NOTE_UNAVAILABLE],
    'GET de A tras la primera escritura'
  );
  const firstPush = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.a && d.title === 'Primera escritura tras reparar'));
  const pushedA = firstPush.find((d) => d?.id === ids.a);
  ctx.expectEq([pushedA?.topic, pushedA?.pinnedComment], [PAGES_TOPIC_UNAVAILABLE, PAGES_NOTE_UNAVAILABLE], 'el push tras la primera escritura conserva lo de Pages');
  ctx.expectEq(firstPush.find((d) => d?.id === ids.b)?.publishTitle, '', 'el push tras reparar mantiene vacío publishTitle de B');
  ctx.expectEq(ctx.headDoc(ids.a)?.topic, PAGES_TOPIC_UNAVAILABLE, 'GitHub tiene el cambio de Pages de A');
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * Review 3 (rutas-1 and F04; the rutas fix's e2e_steps B): orders on an unavailable doc wait. A rename order and a
 * Gemini order, stored at a paused first boot (nothing runs while paused), stay unprocessed while their docs are
 * unavailable: the tick skips them, no folder is touched and the rename route answers notSaved. Once the docs are
 * repaired (their saved bytes back), the tick takes both.
 */
async function scUnavailableOrder(ctx) {
  const { ids, paths } = ctx;
  const ren = ctx.run.sc.fixture.remoteRename;
  const gem = ctx.run.sc.fixture.remoteGemini;
  const processedFile = path.join(paths.docStore, 'processed-commands.json');
  const processedHas = (id) => JSON.stringify(readJson(processedFile) || {}).includes(id);
  const renameDoc = ctx.fixture.byId.get(ids.rename);
  const renamedFolder = path.join(paths.folders, 'E2E Renombrada');
  const folderUntouched = () => exists(renameDoc.downloadFolderPath) && !exists(renamedFolder);
  // A paused first boot: the store holds both orders and the tick takes neither
  await ctx.start({ mode: 'on', storeWrites: 'paused' });
  await ctx.waitTickSettled();
  await ctx.stop();
  ctx.expect(!processedHas(ren) && !processedHas(gem), 'una orden remota se procesó durante la pausa');
  const saved = new Map([ids.rename, ids.gemini].map((id) => [id, docStoreBytes(ctx, id)]));
  for (const id of saved.keys()) corruptDoc(ctx, id);
  // Writes accepted, both docs unavailable: several ticks take neither order
  const st = await ctx.start({ mode: 'on' });
  for (const id of saved.keys()) ctx.expect(unavailableText(st.docStore).includes(id), `${id} no figura como no disponible en /api/status`);
  await ctx.waitTickSettled();
  await sleep(ctx.T(10000));
  ctx.expect(!processedHas(ren), 'la orden de renombrar de un documental no disponible se tomó (F04)');
  ctx.expect(!processedHas(gem) && !new RegExp(`Encolado ${gem}`).test(ctx.server.log), 'la orden de Gemini de un documental no disponible se tomó (F04: sin guardar su estado)');
  ctx.expect(folderUntouched(), 'se tocó la carpeta del documental no disponible');
  ctx.expect(!(await ctx.getDoc(ids.rename)).json?.promptConfig?.REMOTE_RENAME_ACK_ID, 'el documental no disponible recibió REMOTE_RENAME_ACK_ID');
  ctx.expect(!(await ctx.getDoc(ids.gemini)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID, 'el documental no disponible recibió REMOTE_GEMINI_STAGE_ACK_ID');
  // The order's rename through the route: notSaved, nothing touched, not processed
  const route = await ctx.http('POST', '/api/system/rename-doc-folder', {
    body: { docId: ids.rename, newName: 'E2E Renombrada', oldFolderPath: renameDoc.downloadFolderPath, oldFolderName: 'E2E Renombrar', commandId: ren },
  });
  ctx.expect(
    route.status === 200 && route.json?.ok === false && route.json?.notSaved === true && /no está disponible/.test(String(route.json?.error || '')),
    `renombrar por la ruta la carpeta del documental no disponible: ${route.status} ${truncate(route.text)}`
  );
  await sleep(ctx.T(1000));
  ctx.expect(!processedHas(ren) && folderUntouched(), 'la ruta tocó la carpeta o dio la orden por procesada');
  await ctx.waitPushIdle();
  await ctx.stop();
  // Repaired: the tick takes both orders
  for (const [id, bytes] of saved) restoreDocBytes(ctx, id, bytes);
  const st2 = await ctx.start({ mode: 'on' });
  for (const id of saved.keys()) ctx.expect(!unavailableText(st2.docStore).includes(id), `${id} sigue no disponible tras repararlo`);
  await ctx.waitFor(() => processedHas(ren), { what: 'que la orden de renombrar se tome tras reparar el documental' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.gemini)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID === gem, {
    what: 'que la orden de Gemini se tome tras reparar el documental',
  });
  ctx.expect(folderUntouched(), 'la carpeta del documental cambió (el modo de prueba nunca renombra)');
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * §19.6 R99 and rollback: off after on rebuilds data/live; protectLockedDocs, the CapCut lock and the tick's remote
 * order work in off; back to on, the off-period edits are imported three-way and nothing is quarantined.
 */
async function scRollback(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.a, { title: 'Editado en on' });
  await ctx.waitPushIdle();
  await ctx.stop();
  const foreignBefore = ctx.foreignFiles().length;
  const t0 = stampOf(paths.tracked);
  await ctx.start({ mode: 'off' });
  await ctx.expectOutcome('off');
  const live = ctx.liveList();
  ctx.expect(Array.isArray(live) && live.some((d) => d?.id === ids.a && d.title === 'Editado en on'), 'off no reconstruyó data/live con lo escrito en on');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Editado en on', 'off sirve data/live');
  // protectLockedDocs keeps a frozen field
  const original = ctx.fixture.byId.get(ids.locked).voiceoverScript;
  const put = await ctx.putDoc(ids.locked, { voiceoverScript: 'Un guion distinto que el bloqueo debe rechazar.' });
  ctx.expectEq(put.status, 200, 'PUT al documental bloqueado');
  ctx.expectEq((await ctx.getDoc(ids.locked)).json?.voiceoverScript, original, 'protectLockedDocs mantiene el guion congelado en off');
  // The CapCut lock: a recipe from the editor never replaces the CapCut montage
  const recipe = await ctx.http('POST', '/api/viral-clips/master-recipe', {
    body: { docId: ids.capcut, body: { clips: [{ id: 'e2e-clip', clipNumber: 1, start: 0, end: 5 }] } },
  });
  ctx.expect(recipe.status === 200 && recipe.json?.changed === false && recipe.json?.fingerprint === '', `el bloqueo de CapCut no se mantuvo en off: ${truncate(recipe.text)}`);
  // The tick enqueues a new REMOTE_GEMINI_STAGE_COMMAND_JSON
  const cmdId = `e2e-gemini-off-${Date.now()}`;
  const current = (await ctx.getDoc(ids.c)).json || {};
  await ctx.putOk(ids.c, {
    promptConfig: {
      ...(current.promptConfig || {}),
      REMOTE_GEMINI_STAGE_COMMAND_JSON: JSON.stringify({ commandId: cmdId, docId: ids.c, prompt: 'Prueba E2E en off', stageNumber: 1, requestedAt: Date.now() }),
    },
  });
  await ctx.waitFor(
    async () => {
      const pc = (await ctx.getDoc(ids.c)).json?.promptConfig || {};
      return pc.REMOTE_GEMINI_STAGE_ACK_ID === cmdId && pc.REMOTE_GEMINI_STAGE_STATUS === 'running';
    },
    { what: 'que el reloj de 4,5 s encole la orden de Gemini en off (estado escrito)' }
  );
  await ctx.waitFor(() => JSON.stringify(readJson(path.join(paths.docStore, 'processed-commands.json')) || {}).includes(cmdId), {
    timeoutMs: 15000,
    what: 'la orden marcada como procesada (processed-commands.json)',
  });
  await ctx.putOk(ids.b, { title: 'Editado en off' });
  await ctx.waitPushIdle();
  await ctx.stop();
  ctx.expectEq(stampOf(paths.tracked), t0, 'off después de on no escribe el archivo del repositorio');
  const back = await ctx.start({ mode: 'on' });
  ctx.expectEq(back.docStore?.outcome, 'on', 'outcome al volver a on');
  const projection = back.docStore?.bootReport?.projection;
  ctx.expect(projection !== 'quarantined', 'al volver a on la proyección quedó en cuarentena');
  if (projection !== undefined && projection !== 'imported') ctx.note(`bootReport.projection = ${projection} (se esperaba «imported»)`);
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.title, 'Editado en off', 'el cambio hecho en off se importó');
  ctx.expectEq((await ctx.getDoc(ids.c)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID, cmdId, 'el estado de la orden escrito en off se importó');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Editado en on', 'lo escrito en on sigue ahí');
  const alerts = JSON.stringify(back.docStore?.alerts || []);
  ctx.expect(!alerts.includes('external-edit'), 'alerta external-edit al volver a on');
  const newForeign = ctx.foreignFiles().length - foreignBefore;
  if (newForeign > 0) ctx.note(`${newForeign} archivo(s) nuevo(s) en foreign/ en la vuelta atrás (copias de seguridad, no cuarentena: revisar)`);
  await ctx.stop();
}

/** The times of the fake's Contents reads after `fromMs`: each is the start of a 4.5 s tick (its order loop follows). */
const tickReadsAfter = (fake, fromMs) =>
  fake
    .requests()
    .filter((r) => r.method === 'GET' && /\/contents\/data$/.test(r.path) && r.at > fromMs)
    .map((r) => r.at);

/**
 * §19.7 pause (J10, J13, J15, J18), with review 3's G01 (the editor's 9:16 recipe is saved while paused: it is not a
 * documentaries write, and the editor caches any recipe answered ok) and G05 (pauseBurstDuplicate). The recipe lands
 * in this worktree's git-ignored data/viral-clips/masters/ and is deleted at the end.
 */
async function scPause(ctx) {
  const { ids, paths } = ctx;
  const gem = ctx.run.sc.fixture.remoteGemini;
  const ren = ctx.run.sc.fixture.remoteRename;
  const processedFile = path.join(paths.docStore, 'processed-commands.json');
  const renameDoc = ctx.fixture.byId.get(ids.rename);
  // The server keeps Viral Clips recipes under its cwd's data/ (this worktree's, never the real server's): a recipe
  // already there (a --data run reusing a real id) is put back afterwards, byte for byte
  const recipeFile = path.join(ROOT, 'data', 'viral-clips', 'masters', `${ids.a.replace(/[^a-zA-Z0-9_-]+/g, '_')}_9x16_receta.json`);
  const recipeBefore = exists(recipeFile) ? fs.readFileSync(recipeFile) : null;
  fs.rmSync(recipeFile, { force: true });
  try {
    const st = await ctx.start({ mode: 'on', storeWrites: 'paused' });
    if (st.docStore?.paused !== undefined) ctx.expect(truthyState(st.docStore.paused), '/api/status.docStore.paused no indica la pausa');
    await ctx.waitTickSettled();
    await sleep(ctx.T(10000));
    const processed = JSON.stringify(readJson(processedFile) || {});
    ctx.expect(!processed.includes(gem) && !processed.includes(ren), 'una orden remota se marcó como procesada durante la pausa');
    ctx.expect(exists(renameDoc.downloadFolderPath), 'la carpeta del documental se tocó durante la pausa');
    ctx.expect(!exists(path.join(paths.folders, 'E2E Renombrada')), 'se renombró una carpeta durante la pausa');
    ctx.expect(!(await ctx.getDoc(ids.gemini)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID, 'la orden de Gemini se ejecutó durante la pausa');
    const put = await ctx.putDoc(ids.a, { title: 'Cambio durante la pausa' });
    ctx.expect(put.status === 200 && put.json?._notSaved === true, `PUT en pausa: ${put.status} ${truncate(put.text)}`);
    const created = await ctx.http('POST', '/api/documentaries', { body: { title: 'Creado en pausa' } });
    ctx.expect(created.status === 200 && created.json?._notSaved === true && typeof created.json?.id === 'string', `crear en pausa: ${created.status} ${truncate(created.text)}`);
    const dup = await ctx.http('POST', `/api/documentaries/${ids.b}/duplicate`, { body: {} });
    ctx.expect(dup.status === 200 && dup.json?._notSaved === true && dup.json?.id && dup.json.id !== ids.b, `duplicar en pausa: ${dup.status} ${truncate(dup.text)}`);
    const del = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
    ctx.expect(del.status === 200 && del.json?.success === true, `borrar en pausa: ${del.status} ${truncate(del.text)}`);
    ctx.expectEq((await ctx.getDoc(ids.c)).status, 404, 'GET de un documental borrado en pausa');
    ctx.expect(!((await ctx.cloudSync()).json?.documentaries || []).some((d) => d?.id === ids.c), '/api/cloud/sync sigue mostrando el documental borrado');
    const thumb = await ctx.http('POST', '/api/gemini-web/save-captured-thumbnail', { body: { docId: ids.a, option: 'A', imageDataUrl: TINY_PNG } });
    ctx.expect(thumb.json?.ok === false && thumb.json?.notSaved === true, `save-captured-thumbnail en pausa: ${thumb.status} ${truncate(thumb.text)}`);
    // G01: the 9:16 recipe is saved while paused
    const recipe = await ctx.http('POST', '/api/viral-clips/master-recipe', {
      body: { docId: ids.a, body: { clips: [{ id: 'e2e-clip-1', clipNumber: 1, startSec: 0, durationSec: 8, videoUrl: '/e2e.mp4' }] } },
    });
    ctx.expect(recipe.status === 200 && recipe.json?.ok === true, `master-recipe en pausa: ${recipe.status} ${truncate(recipe.text)}`);
    ctx.expectEq(recipe.json?.changed, true, 'G01: la receta 9:16 se guarda (changed) con las escrituras en pausa');
    ctx.expect(exists(recipeFile), `G01: falta el archivo de la receta (${path.relative(ROOT, recipeFile)})`);
    // Unpause: the delete is journaled, the next PUT commits, the Gemini order runs.
    ctx.writeConfig({ docStore: 'on', storeWrites: 'on', githubPush: true });
    await sleep(300);
    await ctx.status();
    await ctx.waitFor(() => ctx.hasDeleteJournaled(ids.c), { timeoutMs: 15000, what: 'el borrado anotado en el diario al quitar la pausa' });
    await ctx.putOk(ids.a, { title: 'Cambio tras la pausa' });
    await ctx.waitFor(async () => (await ctx.getDoc(ids.gemini)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID === gem, { what: 'que la orden de Gemini se procese al quitar la pausa' });
    await ctx.waitPushIdle();
    await pauseBurstDuplicate(ctx);
    await ctx.waitPushIdle();
    await ctx.stop();
  } finally {
    if (recipeBefore) fs.writeFileSync(recipeFile, recipeBefore);
    else fs.rmSync(recipeFile, { force: true });
  }
}

/**
 * G05 (rutas-2), in scenario pause: a burst duplicate stored just before a pause is dropped within its 15 s, never run
 * later. A stage-101 order X runs (its tick stamps the 15 s burst guard of doc, stage and option); right after the next
 * tick, a duplicate Y (new commandId, same doc, stage and option) is stored and writes are paused (nothing can be stored
 * while paused, so Y goes first). The paused tick inside X's 15 s must count Y as processed without saving its ACK id;
 * once writes are back after the 15 s, Y must never run (X keeps the ACK). Without a tick inside the 15 s (a starved
 * server) the check cannot be made: a note, never a pass of a false claim.
 */
async function pauseBurstDuplicate(ctx) {
  const { ids, paths, fake } = ctx;
  const processedFile = path.join(paths.docStore, 'processed-commands.json');
  const processedHas = (id) => JSON.stringify(readJson(processedFile) || {}).includes(id);
  const stamp = Date.now();
  const X = `e2e-rafaga-x-${stamp}`;
  const Y = `e2e-rafaga-y-${stamp}`;
  const order = (commandId) =>
    JSON.stringify({ commandId, docId: ids.b, prompt: 'Prueba E2E: etapa 101 en ráfaga (no se envía a ningún sitio).', stageNumber: 101, requestedAt: Date.now() });
  const pcB = async () => (await ctx.getDoc(ids.b)).json?.promptConfig || {};
  const setPause = async (paused) => {
    ctx.writeConfig({ docStore: 'on', storeWrites: paused ? 'paused' : 'on', githubPush: true });
    ctx.expectEq(truthyState((await ctx.ds()).paused), paused, `/api/status.docStore.paused tras ${paused ? 'pausar' : 'quitar la pausa'} (ráfaga)`);
  };
  // X runs; the guard's stamp is between X's PUT and the moment X shows as running
  const tPutX = Date.now();
  await ctx.putOk(ids.b, { promptConfig: { ...(await pcB()), REMOTE_GEMINI_STAGE_COMMAND_JSON: order(X) } });
  await ctx.waitFor(
    async () => {
      const pc = await pcB();
      return pc.REMOTE_GEMINI_STAGE_ACK_ID === X && pc.REMOTE_GEMINI_STAGE_STATUS === 'running';
    },
    { what: 'que el reloj encole la orden X (etapa 101)' }
  );
  const tRunSeen = Date.now();
  // Right after a tick's Contents read (its order loop runs at once), Y is stored and writes paused before the next one
  const mark = Date.now();
  await ctx.waitFor(() => tickReadsAfter(fake, mark).length > 0, { timeoutMs: 15000, intervalMs: 100, what: 'una vuelta del reloj de 4,5 s' });
  await sleep(300);
  const tDeliver = Date.now();
  await ctx.putOk(ids.b, { promptConfig: { ...(await pcB()), REMOTE_GEMINI_STAGE_COMMAND_JSON: order(Y) } });
  await setPause(true);
  const tPaused = Date.now();
  if ((await pcB()).REMOTE_GEMINI_STAGE_ACK_ID === Y) {
    // The tick saw Y before the pause took effect: a duplicate dropped with writes accepted, not G05's case
    ctx.note(`G05 sin comprobar: el reloj vio el duplicado ${fmtSec(tPaused - tDeliver)} después de guardarlo, antes de la pausa`);
    await setPause(false);
    return;
  }
  // The paused tick inside X's 15 s counts Y as processed (its ACK id is not even tried while paused)
  const windowEnd = tPutX + 15000;
  let dropped = true;
  try {
    await ctx.waitFor(() => processedHas(Y), { timeoutMs: 20000, intervalMs: 250, what: 'el duplicado Y marcado como procesado en pausa (G05)' });
  } catch (err) {
    if (!(err instanceof ScenarioError)) throw err;
    // A tick that read Contents after the pause and well before the earliest end of X's 15 s ran its loop inside them
    const inside = tickReadsAfter(fake, tPaused).filter((at) => at < windowEnd - 500);
    if (inside.length) {
      throw new ScenarioError(
        `G05: el duplicado Y no se dio por procesado en pausa aunque el reloj pasó ${inside.length} vez/veces dentro de los 15 s de X (a los ${inside.map((at) => fmtSec(at - tPutX)).join(', ')} del PUT de X): al quitar la pausa correría como una orden nueva`
      );
    }
    ctx.note(`G05 sin comprobar: ninguna vuelta del reloj entre la pausa y los 15 s de X (${describeLoad(ctx.run.h.loadSample())})`);
    dropped = false;
  }
  if (dropped) {
    ctx.expect(new RegExp(`Ignorado duplicado en ráfaga ${Y}`).test(ctx.server.log), 'G05: falta la línea «Ignorado duplicado en ráfaga» del duplicado Y');
    ctx.expectEq((await pcB()).REMOTE_GEMINI_STAGE_ACK_ID, X, 'G05: en pausa no se guarda el ACK del duplicado');
  }
  // Past the latest end of X's 15 s, writes back: Y must never run (a Y left unprocessed would run now as a new order)
  const resumeAt = tRunSeen + 15000 + 1000;
  if (Date.now() < resumeAt) await sleep(resumeAt - Date.now());
  await setPause(false);
  if (!dropped) return;
  const mark2 = Date.now();
  await ctx.waitFor(() => tickReadsAfter(fake, mark2).length >= 2, { timeoutMs: 20000, intervalMs: 200, what: 'dos vueltas del reloj tras quitar la pausa' });
  await sleep(500);
  ctx.expectEq((await pcB()).REMOTE_GEMINI_STAGE_ACK_ID, X, 'G05: el duplicado Y se ejecutó como una orden nueva al quitar la pausa');
  ctx.expect(!new RegExp(`Encolado ${Y}`).test(ctx.server.log), 'G05: el registro dice «Encolado» para el duplicado Y');
  ctx.expect(processedHas(Y), 'G05: el duplicado Y ya no figura como procesado');
}

/** §19.8 degraded and full disk (J2, J4). */
async function scDiskFaults(ctx) {
  const { ids, paths } = ctx;
  const journalDir = path.join(paths.docStore, 'journal');
  await ctx.start({ mode: 'on' });
  try {
    await ctx.waitFor(() => exists(path.join(paths.docStore, 'ballast.bin')), { timeoutMs: 20000, what: 'el lastre (ballast.bin)' });
  } catch {
    ctx.note('no apareció doc-store/ballast.bin en 20 s');
  }
  const del = await ctx.http('DELETE', `/api/documentaries/${enc(ids.b)}`);
  ctx.expect(del.status === 200 && del.json?.success, `borrar ${ids.b} antes de los fallos: ${del.status}`);
  // EIO on the journal: degraded, 200 _notSaved, the ballast kept
  ctx.setFaults({ eio: [journalDir] });
  await ctx.waitFaultsApplied(0, 1);
  const p1 = await ctx.putDoc(ids.a, { title: 'Durante EIO' });
  ctx.expect(p1.status === 200 && p1.json?._notSaved === true, `PUT con EIO: ${p1.status} ${truncate(p1.text)}`);
  const ds1 = await ctx.ds();
  ctx.expect(truthyState(ds1.degraded) || truthyState(ds1.degradedReason), 'el almacén no quedó degradado con EIO');
  if (!exists(path.join(paths.docStore, 'ballast.bin'))) ctx.note('el lastre no estaba tras el EIO');
  // ENOSPC: the ballast is released, the retry fails → 500 «disco lleno»
  ctx.setFaults({ enospc: [journalDir] });
  await ctx.waitFaultsApplied(1, 0);
  const full = (r, what) => ctx.expect(r.status === 500 && r.json?.error === 'disco lleno', `${what} con el disco lleno: ${r.status} ${truncate(r.text)}`);
  full(await ctx.putDoc(ids.a, { title: 'Durante ENOSPC' }), 'PUT');
  full(await ctx.http('POST', '/api/documentaries', { body: { title: 'Creado con el disco lleno' } }), 'crear');
  full(await ctx.http('POST', `/api/documentaries/${ids.a}/duplicate`, { body: {} }), 'duplicar');
  full(await ctx.http('POST', `/api/documentaries/${ids.b}/undelete`, { body: {} }), 'recuperar');
  const delFull = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
  ctx.expect(delFull.status === 200 && delFull.json?.success === true, `borrar con el disco lleno: ${delFull.status} ${truncate(delFull.text)}`);
  ctx.expectEq((await ctx.getDoc(ids.c)).status, 404, 'el documental borrado con el disco lleno queda oculto');
  // Faults cleared: the next PUT commits, degraded clears, the pending delete is journaled
  ctx.clearFaults();
  await ctx.waitFaultsApplied(0, 0);
  await ctx.putOk(ids.a, { title: 'Tras los fallos de disco' });
  await ctx.waitFor(async () => {
    const ds = await ctx.ds();
    return !truthyState(ds.degraded) && !truthyState(ds.degradedReason);
  }, { timeoutMs: 70000, what: 'que el almacén deje de estar degradado' });
  await ctx.waitFor(() => ctx.hasDeleteJournaled(ids.c), { timeoutMs: 70000, what: 'el borrado pendiente anotado en el diario' });
  await ctx.stop();
}

/**
 * §19.9 an external edit of data/live is quarantined in foreign/ within 12 s and the projection rewritten. The 12 s
 * come from fixed server timers (the 2 s poll and the 10 s settle), so the limit is never scaled with --timeout-scale
 * (pruebas-3): 12 s, plus 2 s for one more poll at the settle's edge, plus a bounded allowance for background priority
 * (T(1 s) − 1 s: 0 s at ×1, 2 s at ×3). A quarantine past 12 s that stays within the limit gets a note naming the load.
 */
async function scExternalEdit(ctx) {
  const { ids, paths } = ctx;
  const slackMs = Math.max(0, ctx.T(1000) - 1000);
  const limitMs = 12000 + 2000 + slackMs;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(() => exists(paths.live), { timeoutMs: 15000, what: 'data/live' });
  await sleep(ctx.T(2500));
  const before = ctx.foreignFiles().length;
  const list = ctx.liveList();
  const a = list.find((d) => d?.id === ids.a);
  a.title = 'Edición externa que no debe entrar';
  const t0 = Date.now();
  fs.writeFileSync(paths.live, JSON.stringify(list, null, 2));
  // The wait outlasts the limit, so a slow quarantine reports the time it took instead of a timeout
  await ctx.waitFor(() => ctx.foreignFiles().length > before && !(readText(paths.live) || '').includes('Edición externa que no debe entrar'), {
    timeoutMs: limitMs + 5000,
    intervalMs: 250,
    what: 'la copia en foreign/ y data/live reescrito',
  });
  const took = Date.now() - t0;
  const limitText = `12 s del diseño + 2 s de un sondeo más${slackMs ? ` + ${fmtSec(slackMs)} por la prioridad de fondo` : ''} = ${fmtSec(limitMs)}`;
  ctx.say(`cuarentena en ${fmtSec(took)} (límite ${limitText})`);
  ctx.expect(took <= limitMs, `la cuarentena tardó ${fmtSec(took)}: más que el límite (${limitText})`);
  if (took > 12000) ctx.note(`la cuarentena tardó ${fmtSec(took)}, más de los 12 s del diseño (dentro del límite: ${limitText}); ${describeLoad(ctx.run.h.loadSample())}`);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'E2E Documental A', 'el documental no cambió');
  await ctx.stop();
}

/**
 * §19.10 SIGTERM to the tsx parent: the shutdown flush writes what the debounced writes had not (data/live and the
 * doc's checkpoint) and logs it, OWNER.json is released; restart → projection ok, revs kept. What the restart shows
 * holds with or without the flush (the boot replays the journal and accepts the old data/live as a ring entry), so
 * the flush is checked on disk before the restart.
 *
 * Exit 143 (pruebas-1): tsx's parent relays SIGTERM and, when its child does not report the signal within 30 ms,
 * SIGKILLs it and exits 128 + 15 (node_modules/tsx relaySignals): the exit listeners never ran. A child starved at
 * background priority does that now and then; a listener prepended before tsx's hidden handler does it every time (design
 * §11: the regression this scenario guards). So a 143 is a reason to stop once more, never a pass: a note names the load
 * sample, the restart must recover everything from the journal (data/live rewritten, never quarantined; revs; the owner
 * lock taken over), and after a wait for a quiet Mac a fresh PUT and a second SIGTERM must pass every check above. A
 * second 143 in a row fails. The scenario's final stop follows the same rule.
 */
async function scSigterm(ctx) {
  const { ids, paths } = ctx;
  const checkpointFile = path.join(paths.docStore, 'docs', `${enc(ids.a)}.json`);
  const ownerFile = path.join(paths.docStore, 'OWNER.json');
  const liveHas = (title) => (readText(paths.live) || '').includes(title);
  /** The title of the last PUT: what GET must show after every restart. */
  let lastTitle = '';
  // The revs the store had at a stop: each doc's newest journal line (the journal is written before every answer;
  // post-boot commits such as a GitHub merge can move other docs' revs while the server runs).
  const journalRevs = () => Object.fromEntries([ids.a, ids.b, ids.c].map((id) => [id, Math.max(0, ...ctx.journalLines(id).map((l) => Number(l?.rev) || 0))]));
  /** SIGTERM to the tsx parent and what the stop left: its exit, the flush line, the revs, OWNER.json. */
  const stopNow = async (before = {}) => {
    const logBefore = ctx.server.log.length;
    const s = ctx.server;
    const res = await ctx.stop();
    await Promise.race([s.closed, sleep(ctx.T(5000))]);
    const shutdownLog = s.log.slice(logBefore);
    ctx.expect(!/guardado al apagar falló/.test(shutdownLog), `el guardado al apagar falló:\n${truncate(shutdownLog.slice(-600), 600)}`);
    return {
      ...before,
      res,
      killed: res?.code === TSX_RELAY_KILL_EXIT,
      flushLine: /\[DocStore\] guardado al apagar \(código/.test(shutdownLog),
      revs: journalRevs(),
      owner: readJson(ownerFile),
    };
  };
  /**
   * A PUT, then SIGTERM at once (no request in between): the projection (1 s) and checkpoint (2 s) debounces have not
   * run, so only the shutdown flush can put the change into data/live and the doc's checkpoint.
   */
  const putAndStop = async (title) => {
    lastTitle = title;
    await ctx.putOk(ids.a, { title });
    const stop = await stopNow({ title, liveBefore: liveHas(title), checkpointBefore: readJson(checkpointFile)?.rev });
    ctx.expect(stop.revs[ids.a] > 0, 'el diario no tiene la línea del PUT');
    ctx.say(`antes de SIGTERM: data/live ${stop.liveBefore ? 'ya tenía' : 'sin'} el cambio, checkpoint rev ${stop.checkpointBefore} (rev del PUT ${stop.revs[ids.a]})`);
    return stop;
  };
  /** F33 and §19.10 on disk, before any restart: the flush line, data/live and the checkpoint written, OWNER.json released. */
  const expectFlushed = (stop) => {
    ctx.expect(stop.flushLine, `falta la línea «[DocStore] guardado al apagar» en el registro (salida ${stop.res?.code ?? stop.res?.signal})`);
    if (stop.liveBefore) ctx.note('data/live ya tenía el cambio antes de SIGTERM (el guardado diferido ganó): no se distingue del guardado al apagar');
    else ctx.expect(liveHas(stop.title), 'el guardado al apagar no escribió data/live (sigue sin el cambio)');
    if (stop.checkpointBefore === stop.revs[ids.a]) ctx.note('el checkpoint ya tenía el rev nuevo antes de SIGTERM: no se distingue del guardado al apagar');
    else ctx.expectEq(readJson(checkpointFile)?.rev, stop.revs[ids.a], 'rev del checkpoint del documental tras el guardado al apagar');
    ctx.expect(!stop.owner, 'OWNER.json no se liberó al apagar');
  };
  /** Exit 143: a note whose cause comes from the load sample, then the wait for a quiet Mac before the stop is repeated. */
  const afterRelayKill = async (which) => {
    const sample = ctx.run.h.loadSample();
    const v = loadVerdict(sample);
    ctx.note(
      `${which}: salida ${TSX_RELAY_KILL_EXIT} (tsx mató el servidor con SIGKILL porque no avisó de la señal en 30 ms; no hubo guardado al apagar) ` +
        (v.ok
          ? `con la Mac tranquila (${describeLoad(sample)}): la carga no lo explica`
          : `con la Mac cargada (${v.reasons.join('; ')}): el servidor, con prioridad de fondo, pudo quedarse sin CPU`) +
        '. Se comprueba la recuperación al reiniciar y se repite la parada con un PUT nuevo: otra salida 143 seguida falla'
    );
    await ctx.waitQuiet(`repetir ${which}`);
  };
  /** The restart: projection, revs, title; after tsx's SIGKILL, data/live rebuilt from the journal and the dead owner's lock taken over. */
  const restartAndCheck = async (stop) => {
    const st = await ctx.start({ mode: 'on' });
    const projection = st.docStore?.bootReport?.projection;
    if (stop.killed) {
      ctx.expect(projection === 'ok' || projection === 'rewritten', `bootReport.projection tras el SIGKILL de tsx: ${projection} (debía ser ok o rewritten, nunca quarantined)`);
      ctx.expect(liveHas(lastTitle), 'tras el SIGKILL de tsx, el arranque no reescribió data/live con el cambio del PUT (el diario lo tenía)');
    } else ctx.expectEq(projection, 'ok', 'bootReport.projection tras SIGTERM');
    for (const [id, rev] of Object.entries(stop.revs)) ctx.expectEq(await ctx.revOf(id), rev, `rev de ${id} tras reiniciar`);
    ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, lastTitle, 'el cambio sigue tras reiniciar');
    if (!stop.killed) return;
    if (stop.owner?.pid) {
      ctx.expect(
        new RegExp(`dueño anterior del almacén \\(pid ${stop.owner.pid},[^\\n]*se toma el relevo`).test(ctx.server.log),
        `el arranque no tomó el relevo del OWNER.json que dejó el servidor muerto (pid ${stop.owner.pid})`
      );
    } else ctx.note('OWNER.json ya no estaba tras el SIGKILL (el servidor llegó a soltarlo)');
    const ownerNow = readJson(ownerFile);
    ctx.expect(ownerNow?.pid && ownerNow.pid !== stop.owner?.pid && ownerNow.codePhase, 'OWNER.json no nombra al servidor que arrancó después');
  };
  const twice = (which) =>
    `${which} volvió a salir con ${TSX_RELAY_KILL_EXIT} (tsx mató otra vez el servidor sin el guardado al apagar): dos seguidas son lo que deja un oyente de SIGTERM antepuesto al aviso de tsx (diseño §11)`;

  await ctx.start({ mode: 'on' });
  let stop = await putAndStop('Antes de apagar');
  if (stop.killed) {
    await afterRelayKill('la parada');
    await restartAndCheck(stop);
    stop = await putAndStop('Antes de apagar (segundo SIGTERM)');
    ctx.expect(!stop.killed, twice('La parada repetida'));
  }
  expectFlushed(stop);
  await restartAndCheck(stop);
  // The final stop, by the same rule: a 143 is checked on the restart and stopped again with a fresh PUT
  const finalStop = await stopNow();
  if (finalStop.killed) {
    await afterRelayKill('la parada final');
    await restartAndCheck(finalStop);
    const again = await putAndStop('Antes de apagar (parada final repetida)');
    ctx.expect(!again.killed, twice('La parada final repetida'));
    expectFlushed(again);
  }
}

/** §19.11 the CLI against the test server; with the server stopped, export-live and backup. */
async function scCli(ctx) {
  const { ids, paths, fake } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitTickSettled();
  ctx.expect((await ctx.cliOk(['list'])).stdout.includes(ids.a), 'list no muestra los documentales');
  ctx.expect((await ctx.cliOk(['get', ids.a])).stdout.includes('E2E Documental A'), 'get no muestra el documental');
  await ctx.putOk(ids.a, { title: 'CLI versión 1' });
  const rev1 = await ctx.revOf(ids.a);
  ctx.expect(typeof rev1 === 'number', 'sin rev tras el PUT');
  await ctx.putOk(ids.a, { title: 'CLI versión 2' });
  await ctx.cliOk(['history', ids.a]);
  await ctx.waitPushIdle();
  const prev = fake.headCommit();
  await ctx.cliOk(['restore', ids.a, '--rev', String(rev1), '--paths', 'title']);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'CLI versión 1', 'restore devolvió el valor');
  ctx.expect(
    ctx.journalLines(ids.a).some((l) => l?.origin?.kind === 'restore'),
    'el diario no anota la restauración con origen restore'
  );
  await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.a && d.title === 'CLI versión 1'), 'el push tras restore (J9)');
  const del = await ctx.http('DELETE', `/api/documentaries/${enc(ids.b)}`);
  ctx.expect(del.status === 200 && del.json?.success, 'borrar antes de undelete');
  await ctx.cliOk(['undelete', ids.b]);
  ctx.expectEq((await ctx.getDoc(ids.b)).status, 200, 'undelete devolvió el documental');
  const backupsBefore = ctx.backupFiles();
  await ctx.cliOk(['backup', 'e2e-cli']);
  ctx.expect(ctx.backupFiles().some((f) => f.includes('e2e-cli') && !backupsBefore.includes(f)), 'backup no dejó la copia «e2e-cli»');
  const importFile = path.join(paths.cli, 'importar.json');
  const list = ctx.liveList() || clone(ctx.fixture.docs);
  const x = list.find((d) => d?.id === ids.c);
  if (x) x.topic = 'Tema importado de un archivo ajeno';
  fs.writeFileSync(importFile, JSON.stringify(list, null, 2));
  const foreignBefore = ctx.foreignFiles().length;
  await ctx.cliOk(['import-foreign', importFile]);
  ctx.expect(ctx.foreignFiles().length > foreignBefore, 'import-foreign no guardó la copia en foreign/');
  await ctx.waitPushIdle();
  await ctx.stop();
  // With the server stopped: export-live (store dir, port and live file of this copy, all absolute, so the CLI never
  // looks at the main checkout) and the direct backup copy
  const target = path.join(paths.cli, 'exportado', 'documentaries.json');
  const mirror = path.join(paths.cli, 'exportado', 'docs-data-documentaries.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await ctx.cliOk(['export-live', '--store-dir', paths.store, '--port', String(ctx.run.h.opts.port), '--live', paths.live, '--target', target, '--mirror', mirror]);
  const exported = readText(target);
  ctx.expect(exported !== null && readText(mirror) === (await publicCopyOf(exported)), 'export-live: --mirror no es la copia pública de --target (F28)');
  const exportedList = JSON.parse(exported);
  ctx.expectEq(exportedList.find((d) => d?.id === ids.a)?.title, 'CLI versión 1', 'export-live exporta el estado del almacén');
  // The server-down copy reads the data files of a checkout: only when the CLI, run with HUELLAS_TEST_MODE=1, takes
  // them from HUELLAS_TEST_DATA_DIR; else it would copy the main checkout's real file (never in a test).
  const cliText = `${readText(path.join(ROOT, 'scripts', 'docs.ts')) || ''}${readText(path.join(ROOT, 'scripts', 'docs-backup.mjs')) || ''}`;
  if (!cliText.includes('HUELLAS_TEST_DATA_DIR') || !cliText.includes('HUELLAS_TEST_MODE')) {
    ctx.note('backup con el servidor parado omitido: la CLI no toma los datos de HUELLAS_TEST_DATA_DIR en modo de prueba y copiaría el archivo real de la carpeta principal');
    return;
  }
  const before2 = ctx.backupFiles();
  await ctx.cliOk(['backup', 'e2e-parado']);
  const made = ctx.backupFiles().filter((f) => !before2.includes(f) && f.includes('e2e-parado'));
  ctx.expect(made.length > 0, 'backup con el servidor parado no dejó la copia «e2e-parado»');
  const gz = made.find((f) => f.endsWith('.gz'));
  if (gz) {
    try {
      const text = zlib.gunzipSync(fs.readFileSync(path.join(paths.backups, gz))).toString('utf8');
      ctx.expect(text.includes(ids.a), 'la copia con el servidor parado no es la de este almacén (no tiene los documentales del E2E)');
    } catch (e) {
      if (e instanceof ScenarioError) throw e;
      ctx.note(`no se pudo leer la copia ${gz}: ${e.message}`);
    }
  }
}

/** §19.12a meta.json and its .bak unreadable → read-only fallback: listens, GET serves, PUT → 200 _notSaved. */
async function scBootReadOnly(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.a, { title: 'Antes de dañar meta.json' });
  await ctx.waitPushIdle();
  await ctx.stop();
  for (const f of ['meta.json', 'meta.json.bak']) fs.writeFileSync(path.join(paths.docStore, f), '{ meta dañado por el E2E');
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'fallback', 'outcome con meta.json y .bak ilegibles');
  ctx.expect(st.docStore?.readOnly === true, 'el modo antiguo no quedó en solo lectura');
  const list = await ctx.http('GET', '/api/documentaries');
  ctx.expect(list.status === 200 && Array.isArray(list.json) && list.json.some((d) => d?.id === ids.a), 'GET no sirve la lista en solo lectura');
  const put = await ctx.putDoc(ids.a, { title: 'No debe guardarse en solo lectura' });
  ctx.expect(put.status === 200 && put.json?._notSaved === true && put.json?._reason === 'store-unreadable', `PUT en solo lectura: ${put.status} ${truncate(put.text)}`);
  await ctx.stop();
}

/**
 * §19.12b a first boot failing before meta.json → legacy-boot-failed, the data/live this attempt wrote moved to
 * foreign/; the next boot is a real first boot from the newer tracked file (J5). The fault is on meta.json.bak, the
 * attempt's first write after data/live (design deviation: §19.12b's fault on the data/live write itself fails before
 * data/live exists, so the move could never be seen).
 */
async function scBootFailed(ctx) {
  const { ids, paths } = ctx;
  ctx.setFaults({ enospc: [path.join(paths.docStore, 'meta.json.bak')] });
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'legacy-boot-failed', 'outcome con la escritura de meta.json.bak fallando');
  ctx.expect(!exists(path.join(paths.docStore, 'meta.json')) && !exists(path.join(paths.docStore, 'meta.json.bak')), 'el intento fallido dejó meta.json');
  ctx.expect(!exists(paths.live), 'data/live/documentaries.json sigue ahí (debía ir a foreign/)');
  const moved = ctx.foreignFiles().filter((f) => path.basename(f).startsWith('primer-arranque-fallido-'));
  ctx.expect(moved.length === 1, `foreign/ no tiene el data/live del intento (primer-arranque-fallido-*): ${ctx.foreignFiles().join(', ') || 'vacío'}`);
  const movedPath = moved[0].startsWith('doc-store/')
    ? path.join(paths.docStore, 'foreign', moved[0].slice('doc-store/'.length))
    : path.join(paths.foreign, moved[0]);
  let movedText = '';
  try {
    movedText = zlib.gunzipSync(fs.readFileSync(movedPath)).toString('utf8');
  } catch {}
  ctx.expect(movedText.includes(ids.a), `la copia ${moved[0]} no es la proyección del intento`);
  ctx.expect(/el data\/live de este intento se movió a/.test(ctx.server.log), 'el registro no dice adónde se movió data/live');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'E2E Documental A', 'se sirve el archivo del repositorio');
  await ctx.putOk(ids.a, { title: 'Escrito por el modo antiguo' });
  ctx.expect((readText(paths.tracked) || '').includes('Escrito por el modo antiguo'), 'el modo antiguo no escribió el archivo del repositorio');
  await ctx.waitPushIdle();
  await ctx.stop();
  ctx.clearFaults();
  const st2 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st2.docStore?.outcome, 'on', 'outcome sin el fallo');
  ctx.expect(st2.docStore?.firstBoot === true || st2.docStore?.bootReport?.firstBoot === true, 'no fue un primer arranque de verdad');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Escrito por el modo antiguo', 'el primer arranque partió del archivo más nuevo');
  await ctx.stop();
}

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return r.pid || 999999;
}

/** server/publicDocs.ts, loaded once (this script runs under tsx). */
let publicDocsModule = null;

/**
 * The docs/data copy of a data/documentaries.json text: buildPublicDocsJson of the same list, through the audio-URL
 * sanitizer and without heavy media, as export-live --mirror writes it (F28, export-1) and as a pre-P1.3 server
 * writes it next to a list its guard chain already sanitized.
 */
async function publicCopyOf(text) {
  publicDocsModule ??= await import('../server/publicDocs.ts');
  return publicDocsModule.buildPublicDocsJson(JSON.parse(text), { fullLength: text.length });
}

/** Gate 5 J4 on a docs/data list (scripts/verify-no-regressions.mjs): data URIs over 60 KB and non-empty videoFrames. */
function publicCopyLeaks(list) {
  const heavy = (u) => typeof u === 'string' && u.startsWith('data:') && u.length > 60000;
  const out = [];
  for (const doc of Array.isArray(list) ? list : []) {
    for (const ref of doc?.references || []) if (heavy(ref?.imageUrl)) out.push(`${doc.id} ref ${ref.tag}`);
    for (const c of doc?.clips || []) {
      if (heavy(c?.imagePreviewUrl)) out.push(`${doc.id} clip ${c.clipNumber} imagePreviewUrl`);
      if (Array.isArray(c?.videoFrames) && c.videoFrames.length > 0) out.push(`${doc.id} clip ${c.clipNumber} videoFrames`);
    }
  }
  return out;
}

/** git's blob sha of a text (what R21 and the tracked-file watchers compare). */
const gitBlobOf = (text) => {
  const buf = Buffer.from(text, 'utf8');
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
};

/** What a P1.2 boot leaves on disk (the rehearsal cannot run pre-P1.3 code, §20). */
async function simulateP12Boot(ctx, { shadowLine = true, trackedEdit = null, ownerFile = false } = {}) {
  const { paths } = ctx;
  if (shadowLine) {
    const now = new Date();
    const day = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    const file = path.join(paths.docStore, 'shadow', `compare-${day}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: now.toISOString(), event: 'boot', docs: ctx.fixture.docs.length })}\n`);
  }
  if (trackedEdit) {
    // P1.2 knows no data/live: it reads the tracked file and writes both tracked files with new blobs, the list to
    // data/ and its public copy to docs/data (writeDocumentaries).
    const tracked = readJson(paths.tracked);
    const list = Array.isArray(tracked) ? tracked : ctx.liveList() || clone(ctx.fixture.docs);
    trackedEdit(list);
    const text = JSON.stringify(list, null, 2);
    fs.writeFileSync(paths.tracked, text);
    fs.writeFileSync(paths.mirror, await publicCopyOf(text));
  }
  if (ownerFile) {
    fs.writeFileSync(
      path.join(paths.docStore, 'OWNER.json'),
      JSON.stringify({
        checkoutPath: ROOT,
        pid: deadPid(),
        procStartTime: '',
        bootSessionUuid: '',
        startedAt: Date.now(),
        storeVersion: 1,
        commandLine: 'node node_modules/tsx/dist/cli.mjs server.ts',
        cwd: ROOT,
      })
    );
  }
}

/** §21 code revert, step 7: retire the store (meta, .bak, docs, journal, blobs) and move data/live to foreign/. */
function retireStore(ctx) {
  const { paths } = ctx;
  const ts = new Date().toISOString().replace(/[-:.]/g, '');
  const retired = path.join(paths.docStore, `retired-${ts}`);
  fs.mkdirSync(retired, { recursive: true });
  for (const n of ['meta.json', 'meta.json.bak', 'docs', 'journal', 'blobs']) {
    const p = path.join(paths.docStore, n);
    if (exists(p)) fs.renameSync(p, path.join(retired, n));
  }
  if (exists(path.dirname(paths.live))) {
    fs.mkdirSync(paths.foreign, { recursive: true });
    fs.renameSync(path.dirname(paths.live), path.join(paths.foreign, `live-retirado-${ts}`));
  }
}

/** §19.13 code revert (J1, J8): legacy-reverted, the retire procedure, a real first boot; variant OWNER.json. */
async function scCodeRevert(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.a, { title: 'Editado en on' });
  await ctx.waitPushIdle();
  await ctx.stop();
  await sleep(1100);
  const foreignBefore = ctx.foreignFiles().length;
  await simulateP12Boot(ctx, {
    shadowLine: true,
    trackedEdit: (list) => {
      const a = list.find((d) => d?.id === ids.a);
      if (a) a.title = 'Escrito por el código revertido';
    },
  });
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'legacy-reverted', 'outcome tras un arranque de P1.2');
  ctx.expect(JSON.stringify(st.docStore?.alerts || []).includes('code-reverted'), 'falta la alerta code-reverted');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Escrito por el código revertido', 'legacy-reverted sirve el archivo del repositorio');
  await ctx.putOk(ids.a, { title: 'Modo antiguo tras revertir' });
  ctx.expect((readText(paths.tracked) || '').includes('Modo antiguo tras revertir'), 'legacy-reverted no escribe el archivo del repositorio');
  ctx.expect(ctx.foreignFiles().length > foreignBefore, 'legacy-reverted no guardó copias en foreign/');
  await ctx.waitPushIdle();
  await ctx.stop();
  retireStore(ctx);
  const st2 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st2.docStore?.outcome, 'on', 'outcome tras retirar el almacén');
  ctx.expect(st2.docStore?.firstBoot === true || st2.docStore?.bootReport?.firstBoot === true, 'tras retirar el almacén no hubo un primer arranque');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Modo antiguo tras revertir', 'el primer arranque partió del archivo del repositorio');
  // Variant (b2): a P1.2 OWNER.json (no codePhase) started after the last store write
  await ctx.putOk(ids.b, { title: 'Segundo periodo en on' });
  await ctx.waitPushIdle();
  await ctx.stop();
  await sleep(1100);
  await simulateP12Boot(ctx, { shadowLine: false, ownerFile: true });
  const st3 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st3.docStore?.outcome, 'legacy-reverted', 'outcome con un OWNER.json de P1.2 (sin codePhase)');
  await ctx.stop();
}

/**
 * §20 step 5, the J8 drill in order: an on period, export-live over the tracked files (the list to data/, its public
 * copy to docs/data, F28), P1.3 started again before the retire step (still on, G03), the retire step, what a P1.2
 * boot leaves (shadow boot line, OWNER.json without codePhase, a legacy write of both tracked files), then a P1.3
 * boot that must be a real first boot from those files. Last, without the retire step and after another export: a
 * P1.2 run that only rewrites the tracked files with other bytes still ends in legacy-reverted.
 */
async function scCodeRevertDrill(ctx) {
  const { ids, paths } = ctx;
  const exportTracked = () =>
    ctx.cliOk(['export-live', '--store-dir', paths.store, '--port', String(ctx.run.h.opts.port), '--live', paths.live, '--target', paths.tracked, '--mirror', paths.mirror]);
  await ctx.start({ mode: 'on' });
  // Data the public copy never carries (Gate 5 J4): a clip with videoFrames, as the app's override of an audit discard
  // saves it
  const clips = clone(ctx.fixture.byId.get(ids.a).clips);
  clips[0].videoFrames = ['e2e-fotograma-1', 'e2e-fotograma-2', 'e2e-fotograma-3'];
  await ctx.putOk(ids.a, { title: 'Editado antes de revertir', clips });
  await ctx.waitPushIdle();
  await ctx.stop();
  const framesInStore = (ctx.liveList() || []).find((d) => d?.id === ids.a)?.clips?.[0]?.videoFrames;
  ctx.expect(Array.isArray(framesInStore) && framesInStore.length === 3, `el almacén no guardó los videoFrames del PUT: ${truncate(JSON.stringify(framesInStore), 80)}`);
  await exportTracked();
  const trackedText = readText(paths.tracked) || '';
  const mirrorText = readText(paths.mirror) || '';
  ctx.expect(trackedText.includes('Editado antes de revertir'), 'export-live no llevó el estado del almacén al archivo del repositorio');
  ctx.expect(trackedText.includes('e2e-fotograma-1'), 'export-live perdió los videoFrames del almacén en data/documentaries.json');
  ctx.expect(mirrorText === (await publicCopyOf(trackedText)), 'export-live no dejó en docs/data la copia pública de data/documentaries.json (F28)');
  ctx.expectEq(publicCopyLeaks(JSON.parse(mirrorText)), [], 'Gate 5 J4 en docs/data tras export-live (F28)');
  const known = readJson(path.join(paths.docStore, 'meta.json'))?.knownMainBlobs || [];
  ctx.expect(known.includes(gitBlobOf(trackedText)) && known.includes(gitBlobOf(mirrorText)), 'export-live no anotó como propios los blobs que escribió (G03)');
  // G03: P1.3 started again before the retire step (an abandoned revert, or export-live used to refresh the files):
  // the export's own writes are not a code revert, and the tracked-file watchers find both blobs known.
  const st0 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st0.docStore?.outcome, 'on', 'outcome de P1.3 tras export-live sin retirar el almacén (G03)');
  ctx.expect(!JSON.stringify(st0.docStore?.alerts || []).includes('code-reverted'), 'alerta code-reverted tras export-live (G03)');
  ctx.expect(!/editado fuera del servidor/.test(ctx.server.log), 'R21 tomó un archivo que escribió export-live por una edición ajena (G03)');
  // The watchers poll every 2 s and examine a file 10 s after it settles (§8), also the files as found at boot.
  await sleep(ctx.T(14000));
  const ds0 = await ctx.ds();
  ctx.expect(!JSON.stringify(ds0.alerts || []).includes('tracked-file-quarantined'), 'los vigilantes pusieron en cuarentena un archivo que escribió export-live (G03)');
  ctx.expect(!ctx.foreignFiles().some((f) => path.basename(f).startsWith('repo-')), 'los vigilantes guardaron en foreign/ un archivo que escribió export-live (G03)');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Editado antes de revertir', 'el almacén sigue con su estado');
  await ctx.stop();
  retireStore(ctx);
  await sleep(1100);
  await simulateP12Boot(ctx, {
    shadowLine: true,
    ownerFile: true,
    trackedEdit: (list) => {
      const b = list.find((d) => d?.id === ids.b);
      if (b) b.title = 'Escrito por P1.2 tras revertir';
    },
  });
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'on', 'outcome del arranque de P1.3 tras retirar el almacén');
  ctx.expect(st.docStore?.firstBoot === true || st.docStore?.bootReport?.firstBoot === true, 'no fue un primer arranque de verdad');
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.title, 'Escrito por P1.2 tras revertir', 'el primer arranque partió de lo que escribió P1.2');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Editado antes de revertir', 'lo exportado del almacén sigue ahí');
  // Again without the retire step, after another export (its two blobs are known now): a P1.2 run that rewrites the
  // tracked files with other bytes, and leaves nothing else (in off, exiting cleanly: no shadow line, no OWNER.json),
  // must still end in legacy-reverted, on the tracked-files signal alone.
  await ctx.putOk(ids.c, { title: 'Segundo periodo en on' });
  await ctx.waitPushIdle();
  await ctx.stop();
  await exportTracked();
  await sleep(1100);
  await simulateP12Boot(ctx, {
    shadowLine: false,
    trackedEdit: (list) => {
      const c = list.find((d) => d?.id === ids.c);
      if (c) c.topic = 'P1.2 sin retirar el almacén';
    },
  });
  const st2 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st2.docStore?.outcome, 'legacy-reverted', 'outcome de P1.3 tras un arranque de P1.2 sin retirar el almacén');
  ctx.expect(JSON.stringify(st2.docStore?.alerts || []).includes('code-reverted'), 'falta la alerta code-reverted');
  ctx.expect(/código revertido sin retirar el almacén \(tracked-files\)/.test(ctx.server.log), 'legacy-reverted sin la señal de los archivos del repositorio (tracked-files)');
  await ctx.stop();
}

/** §20 step 6, R140 (D2): 50 PUTs on the biggest doc; median and p95 are reported (a measurement, not a gate). */
async function scR140(ctx) {
  const biggest = [...ctx.fixture.docs].sort((x, y) => JSON.stringify(y).length - JSON.stringify(x).length)[0];
  await ctx.start({ mode: 'on' });
  await ctx.waitTickSettled();
  const times = [];
  for (let i = 0; i < 50; i++) {
    const t0 = process.hrtime.bigint();
    await ctx.putOk(biggest.id, { publishDescription: `R140 medición ${i}` });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const sorted = [...times].sort((x, y) => x - y);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  const size = (JSON.stringify(biggest).length / (1024 * 1024)).toFixed(2);
  ctx.note(`R140: 50 PUT al documental más grande (${biggest.id}, ${size} MB): mín ${sorted[0].toFixed(0)} ms, mediana ${pct(50).toFixed(0)} ms, p95 ${pct(95).toFixed(0)} ms, máx ${sorted[sorted.length - 1].toFixed(0)} ms`);
  await ctx.waitPushIdle();
  await ctx.stop();
}

/** §19.14 /api/cloud/sync: JSON content type; two unchanged polls are byte-identical; a PUT changes them (J33). */
async function scCloudSync(ctx) {
  const { ids } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitTickSettled();
  const p1 = await ctx.cloudSync();
  const p2 = await ctx.cloudSync('iphone');
  ctx.expect(/^application\/json/.test(p1.contentType), `content-type ${p1.contentType}`);
  ctx.expect(p1.text === p2.text, 'dos consultas seguidas sin cambios no son idénticas byte a byte');
  ctx.expectEq(Object.keys(p1.json || {}).pop(), 'documentaries', '«documentaries» va al final de la respuesta');
  await ctx.putOk(ids.a, { title: 'Cambio visto por cloud/sync' });
  const p3 = await ctx.cloudSync();
  ctx.expect(p3.text !== p2.text, 'la respuesta no cambió tras un PUT');
  ctx.expect((p3.json?.documentaries || []).some((d) => d?.id === ids.a && d.title === 'Cambio visto por cloud/sync'), 'la respuesta no tiene el cambio');
  await ctx.waitPushIdle();
  await ctx.stop();
}

/** §19.15 agent PUT with a stale promptConfig key: listed in _warning.staleEchoDropped, applied, logged (R102). */
async function scAgentEcho(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(async () => (await ctx.ds()).indexReady === true, { timeoutMs: 60000, what: 'el índice del diario listo' });
  const pc = (await ctx.getDoc(ids.a)).json?.promptConfig || {};
  await ctx.putOk(ids.a, { promptConfig: { ...pc, TEMA_VIDEO: 'Valor v1' } });
  await ctx.putOk(ids.a, { promptConfig: { ...pc, TEMA_VIDEO: 'Valor v2' } });
  const r = await ctx.putDoc(ids.a, { promptConfig: { ...pc, TEMA_VIDEO: 'Valor v1' } }, { ua: 'agent' });
  ctx.expectEq(r.status, 200, 'PUT del agente');
  const warning = r.json?._warning;
  ctx.expect(warning && Array.isArray(warning.staleEchoDropped), `sin _warning.staleEchoDropped: ${truncate(JSON.stringify(r.json?._warning))}`);
  ctx.expect(JSON.stringify(warning.staleEchoDropped).includes('TEMA_VIDEO'), `staleEchoDropped no lista TEMA_VIDEO: ${truncate(JSON.stringify(warning.staleEchoDropped))}`);
  if (warning.mode !== undefined) ctx.expectEq(warning.mode, 'log', '_warning.mode');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.promptConfig?.TEMA_VIDEO, 'Valor v1', 'el valor del agente se aplica (modo registro)');
  const logDir = path.join(paths.docStore, 'filter-log');
  const logged = listFiles(logDir)
    .filter((f) => /^agent-.*\.jsonl$/.test(path.basename(f)))
    .map((f) => readText(path.join(logDir, f)) || '')
    .join('\n');
  ctx.expect(logged.includes(ids.a) && logged.includes('TEMA_VIDEO'), 'falta la línea en doc-store/filter-log/agent-*.jsonl');
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * P2.1 R2 (design §7, L1): a tab that read rev K re-sends a promptConfig value an agent changed after K. In log mode
 * the tab's write applies as today, and the filter log (doc-store/filter-log/YYYY-MM-DD.jsonl) lists the leaf as a
 * raw echo, with no values. Mandatory before every P2.1 kickstart.
 */
async function scStaleEcho(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(async () => (await ctx.ds()).indexReady === true, { timeoutMs: 60000, what: 'el índice del diario listo' });
  const before = (await ctx.getDoc(ids.a)).json || {};
  const k = await ctx.revOf(ids.a);
  ctx.expect(typeof k === 'number', 'sin rev del documental');
  const pc = before.promptConfig || {};
  await ctx.putOk(ids.a, { promptConfig: { ...pc, TEMA_VIDEO: 'Valor del agente' } }, { ua: 'agent' });
  const r = await ctx.putOk(
    ids.a,
    { promptConfig: { ...pc }, topic: 'Tema de la pestaña vieja', rev: k },
    { patchKeys: ['topic', 'promptConfig'] }
  );
  ctx.expectEq(r.status, 200, 'PUT de la pestaña');
  const after = (await ctx.getDoc(ids.a)).json || {};
  ctx.expectEq(after.topic, 'Tema de la pestaña vieja', 'el tema de la pestaña se aplica');
  ctx.expectEq(after.promptConfig?.TEMA_VIDEO, pc.TEMA_VIDEO, 'modo registro: el valor viejo se aplica como hoy');
  const logDir = path.join(paths.docStore, 'filter-log');
  const rows = listFiles(logDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(path.basename(f)))
    .flatMap((f) => (readText(path.join(logDir, f)) || '').split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const tabRow = rows.find((x) => x.docId === ids.a && x.sender?.kind === 'tab');
  ctx.expect(!!tabRow, `falta la línea de la pestaña en filter-log: ${truncate(JSON.stringify(rows))}`);
  ctx.expectEq(tabRow?.k, k, 'K de la pestaña');
  ctx.expect(
    (tabRow?.decisions || []).some((d) => d.reason === 'raw-echo' && String(d.path).includes('TEMA_VIDEO')),
    `TEMA_VIDEO no figura como eco: ${truncate(JSON.stringify(tabRow?.decisions))}`
  );
  ctx.expect(!JSON.stringify(rows).includes('Valor del agente'), 'el registro no guarda valores');
  const counters = (await ctx.ds()).counters?.staleEcho || {};
  ctx.expect((counters.byReason?.['raw-echo'] || 0) >= 1, `contadores sin raw-echo: ${truncate(JSON.stringify(counters))}`);
  // P2.1 L2: the would-drop is in the conflict store with its values, and the diagnostics count it
  const conf = await ctx.http('GET', `/api/docs/conflicts?doc=${enc(ids.a)}&days=1`, { ua: 'agent' });
  ctx.expectEq(conf.status, 200, 'GET /api/docs/conflicts');
  const kept = (conf.json?.entries || []).find((e) => e.reason === 'raw-echo' && String(e.path).includes('TEMA_VIDEO'));
  ctx.expect(!!kept, `TEMA_VIDEO no está en la lista de conflictos: ${truncate(conf.text)}`);
  ctx.expectEq(kept?.kept?.v, 'Valor del agente', 'el valor que el filtro habría conservado');
  ctx.expectEq(kept?.value?.v, pc.TEMA_VIDEO, 'el valor que llegó');
  const diag = await ctx.http('GET', '/api/docs/diagnostics?days=1', { ua: 'agent' });
  ctx.expectEq(diag.status, 200, 'GET /api/docs/diagnostics');
  ctx.expectEq(diag.json?.flags?.staleEcho?.effective, 'log', 'staleEcho en modo registro');
  ctx.expect((diag.json?.days?.[0]?.dropsBySender?.tab || 0) >= 1, `diagnóstico sin el eco de la pestaña: ${truncate(diag.text)}`);
  const view = await ctx.http('GET', '/api/docs/conflicts/view');
  ctx.expect(view.status === 200 && /Registro técnico/.test(view.text || ''), 'la página de conflictos muestra el registro técnico');
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * P2.3 R2 in enforce (design/p2.3-design.md): the same stale tab write with `sync.staleEcho: 'enforce'` (read per
 * write, no restart): the tab's topic applies, the agent's TEMA_VIDEO stays, the reply lists the drop with its conflict
 * id, and `reapply` puts the tab's value back on the current doc.
 */
async function scStaleEchoEnforce(ctx) {
  const { ids } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(async () => (await ctx.ds()).indexReady === true, { timeoutMs: 60000, what: 'el índice del diario listo' });
  ctx.writeConfig({ docStore: 'on', storeWrites: 'on', githubPush: true, staleEcho: 'enforce' });
  const before = (await ctx.getDoc(ids.a)).json || {};
  const k = await ctx.revOf(ids.a);
  ctx.expect(typeof k === 'number', 'sin rev del documental');
  const pc = before.promptConfig || {};
  await ctx.putOk(ids.a, { promptConfig: { ...pc, TEMA_VIDEO: 'Valor del agente' } }, { ua: 'agent' });
  const r = await ctx.putOk(
    ids.a,
    { promptConfig: { ...pc }, topic: 'Tema de la pestaña vieja', rev: k },
    { patchKeys: ['topic', 'promptConfig'] }
  );
  ctx.expectEq(r.status, 200, 'PUT de la pestaña');
  const after = (await ctx.getDoc(ids.a)).json || {};
  ctx.expectEq(after.topic, 'Tema de la pestaña vieja', 'el tema de la pestaña se aplica');
  ctx.expectEq(after.promptConfig?.TEMA_VIDEO, 'Valor del agente', 'enforce: el valor viejo no se aplica');
  const w = r.json?._warning || {};
  ctx.expectEq(w.mode, 'enforce', '_warning.mode');
  ctx.expect(JSON.stringify(w.staleEchoDropped || []).includes('TEMA_VIDEO'), `_warning sin TEMA_VIDEO: ${truncate(JSON.stringify(w))}`);
  const cid = (w.conflictIds || [])[0];
  ctx.expect(typeof cid === 'string', `_warning sin conflictIds: ${truncate(JSON.stringify(w))}`);
  const diag = await ctx.http('GET', '/api/docs/diagnostics?days=1', { ua: 'agent' });
  ctx.expectEq(diag.json?.flags?.staleEcho?.effective, 'enforce', 'staleEcho en enforce');
  const re = await ctx.http('POST', `/api/docs/conflicts/${enc(cid)}/reapply`, { ua: 'agent', body: {} });
  ctx.expectEq(re.status, 200, `reapply: ${truncate(re.text)}`);
  const back = (await ctx.getDoc(ids.a)).json || {};
  ctx.expectEq(back.promptConfig?.TEMA_VIDEO, pc.TEMA_VIDEO, 'reapply: vuelve el valor de la pestaña');
  ctx.expectEq(back.topic, 'Tema de la pestaña vieja', 'reapply no toca el resto');
  ctx.writeConfig({ docStore: 'on', storeWrites: 'on', githubPush: true });
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * G04: whether the server's 4.5 s tick pulled the head whose data blob is `blob`, from the fake's log since the
 * Contents API started reporting an unknown sha: a Contents read, a GET of that blob, then the next Contents read (the
 * tick that pulled has ended, its merge written). Push activity (POST, PATCH) before that makes the blob read
 * ambiguous (a push reads the head too). 'pulled', 'waiting' or 'push'.
 */
export function ownHeadPullSeen(reqs, blob) {
  let contentsSeen = false;
  let blobSeen = false;
  for (const r of reqs) {
    if (r.method === 'POST' || r.method === 'PATCH') return 'push';
    const contents = r.method === 'GET' && /\/contents\/data$/.test(r.path);
    if (!contentsSeen) contentsSeen = contents;
    else if (!blobSeen) blobSeen = r.method === 'GET' && r.path.endsWith(`/git/blobs/${blob}`);
    else if (contents) return 'pulled';
  }
  return 'waiting';
}

/**
 * §19.16 I6 (J14): an agent clears publishTitle; the Mac's own head is never merged back into it, neither by a pull
 * (G04: while the clear waits for the push gap, the Contents API reports a version the server does not know, so the
 * tick pulls main's head, the Mac's own push that still has the old value) nor by the next pushes.
 */
async function scI6(ctx) {
  const { ids, fake } = ctx;
  const gapMs = Math.max(20000, ctx.T(I6_PUSH_GAP_MS));
  await ctx.start({ mode: 'on', env: { HUELLAS_TEST_PUSH_GAP_MS: String(gapMs) } });
  await ctx.waitTickSettled();
  let prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'El servidor sube primero' });
  await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'El servidor sube primero'), 'el primer push propio del servidor');
  await ctx.waitPushIdle();
  const ownHead = fake.headCommit();
  const ownBlob = fake.fileSha('data/documentaries.json');
  const oldTitle = ctx.headDoc(ids.a)?.publishTitle;
  ctx.expect(typeof oldTitle === 'string' && oldTitle !== '', 'la cabeza propia del servidor no tiene publishTitle: no hay nada que se pueda volver a llenar');
  prev = ownHead;
  const t0 = Date.now();
  await ctx.putOk(ids.a, { publishTitle: '' }, { ua: 'agent' });
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.publishTitle, '', 'el agente vació publishTitle');
  // Pull half (G04): the clear waits for the push gap; meanwhile the tick is made to pull the Mac's own head
  fake.setContentsSha('data/documentaries.json', I6_UNKNOWN_CONTENTS_SHA);
  const mark = fake.requests().length;
  let seen = 'waiting';
  try {
    await ctx.waitFor(() => (seen = ownHeadPullSeen(fake.requests().slice(mark), ownBlob)) !== 'waiting', {
      timeoutMs: 20000,
      intervalMs: 200,
      what: 'que el reloj de 4,5 s traiga la cabeza propia del servidor (G04)',
    });
  } finally {
    fake.setContentsSha('data/documentaries.json', null);
  }
  ctx.expect(
    seen === 'pulled',
    `el push del vaciado llegó antes de que el reloj trajera la cabeza propia (${fmtSec(Date.now() - t0)} tras el vaciado, hueco de push ${fmtSec(gapMs)}): sube --timeout-scale`
  );
  ctx.expectEq(fake.headCommit(), ownHead, 'main cambió mientras el reloj traía la cabeza propia');
  ctx.say(`el reloj trajo la cabeza propia ${ownHead.slice(0, 8)} (publishTitle «${oldTitle}») ${fmtSec(Date.now() - t0)} después del vaciado`);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.publishTitle, '', 'traer la cabeza propia del servidor volvió a llenar publishTitle (I6 en la bajada, J14)');
  // Push half: the clear goes up although main's head, the Mac's own, still has the old value
  await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.a && d.publishTitle === ''), 'el push con publishTitle vacío (la cabeza era propia)');
  await ctx.waitPushIdle();
  prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'Segundo push del servidor' });
  const pushed = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'Segundo push del servidor'), 'el segundo push');
  ctx.expectEq(pushed.find((d) => d?.id === ids.a)?.publishTitle, '', 'el siguiente push no vuelve a llenar publishTitle');
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.publishTitle, '', 'traer GitHub no vuelve a llenar publishTitle');
  ctx.expectEq(ctx.headDoc(ids.a)?.publishTitle, '', 'GitHub sigue con publishTitle vacío');
  // P2.1 L2: the own head the tick pulled is counted apart, never as a Pages push
  const gh = (await ctx.http('GET', '/api/docs/diagnostics?days=1', { ua: 'agent' })).json?.sinceBoot?.staleEcho?.github || {};
  ctx.expect((gh.ownHeadsSkipped || 0) >= 1, `la cabeza propia no se contó aparte: ${truncate(JSON.stringify(gh))}`);
  await ctx.stop();
}

/** §19.17 revert detector (J23): Pages head 1 sets a leaf, Pages head 2 sets it back → revert-detector.jsonl. */
async function scRevertDetector(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(async () => (await ctx.ds()).indexReady === true, { timeoutMs: 60000, what: 'el índice del diario listo' });
  await ctx.waitTickSettled();
  const original = ctx.fixture.byId.get(ids.b).topic;
  ctx.pagesEdit(ids.b, { topic: 'Valor nuevo desde Pages' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.topic === 'Valor nuevo desde Pages', { what: 'el primer push de Pages ingerido' });
  ctx.pagesEdit(ids.b, { topic: original }, Date.now() + 1000);
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.topic === original, { what: 'el segundo push de Pages (vuelta atrás) ingerido' });
  const file = path.join(paths.docStore, 'revert-detector.jsonl');
  await ctx.waitFor(() => (readText(file) || '').includes(ids.b), { timeoutMs: 15000, what: 'una línea en doc-store/revert-detector.jsonl' });
  await ctx.stop();
}

/** Today's answers of the legacy undelete body (server.ts legacyUndelete). */
const MSG_NOT_DELETED = 'Ese documental no está borrado.';
const MSG_UNDELETE_DOCS_UNREADABLE = 'documentaries.json no se puede leer ahora; inténtalo en un momento.';
const MSG_UNDELETE_NOT_SAVED = 'No se pudo guardar; el documental sigue borrado y puede recuperarse otra vez.';
/** The legacy docs file guard writes the last good copy back over an unreadable file after 30 s (healAfterMs). */
const LEGACY_HEAL_MS = 30000;

/** JSON with sorted keys: two docs compare by content, whatever their key order. */
function canonicalJson(v) {
  const sort = (x) => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])]));
    return x;
  };
  return JSON.stringify(sort(v));
}

/** The answer a CLI command printed with --json (its last stdout line), or null. */
function cliJson(r) {
  const line = String(r?.stdout || '').trim().split('\n').pop() || '';
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * §19.18 (F36): the backup and undelete routes moved into server/docRoutes.ts keep today's legacy bodies while the
 * store is not on (legacy, and compare: the Mac's mode after P1.3a), through the route and the CLI. POST
 * /api/docs/backup keeps the docs file's own bytes (never the list serialized again) under its sanitized label; POST
 * /api/documentaries/:id/undelete brings a deleted doc back with its last content and a newer updatedAt into both
 * tracked files and GitHub, answers 404 for a doc that is not deleted, and 503 while the docs file is unreadable (the
 * doc stays deleted and a later undelete works): both the up-front check's 503 and, for a file torn after the guard's
 * last read, the rollback's (pruebas-5: the tombstone comes back after the refused write).
 */
async function scLegacyRoutes(ctx, mode) {
  const { ids, paths } = ctx;
  await ctx.start({ mode });
  await ctx.expectOutcome(FRESH_OUTCOME[mode], { softWhenMissing: true });
  await ctx.waitTickSettled();
  // The boot's push and the tick's pull of it (merged back in legacy and compare) write the file: with the real 10 MB
  // copy that write landed during the backup below (verification of 12/15/2026)
  await ctx.waitPushIdle();
  await ctx.waitTickIdle();
  const trackedDocs = () => readJson(paths.tracked) || [];
  // Backups. The docs file gets a final newline the legacy writer never writes: a copy of the file's own bytes keeps
  // it, the list serialized again (JSON.stringify) would not.
  const fileText = `${readText(paths.tracked)}\n`;
  writeAtomic(paths.tracked, fileText);
  const docsInFile = JSON.parse(fileText).length;
  const backupText = (file, label) => {
    ctx.expect(typeof file === 'string' && realOr(path.dirname(file)) === realOr(paths.backups), `la copia «${label}» no está en doc-backups/ del almacén: ${file}`);
    // <UTC stamp YYYYMMDDTHHMMSSmmmZ>-<label>.json.gz
    const name = path.basename(file);
    ctx.expect(/^\d{8}T\d{9}Z-/.test(name) && name.slice(20) === `${label}.json.gz`, `nombre de la copia «${label}»: ${name}`);
    return zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  };
  const sameBytes = (copy, what) =>
    ctx.expect(
      copy === fileText,
      `${what} no tiene los bytes del archivo de documentales (${copy.length} frente a ${fileText.length} bytes${copy === fileText.slice(0, -1) ? '; falta el salto de línea final: se serializó la lista otra vez' : ''})`
    );
  const b1 = await ctx.http('POST', '/api/docs/backup', { body: { label: 'e2e ruta legado' }, ua: 'agent' });
  ctx.expect(b1.status === 200 && b1.json?.ok === true, `POST /api/docs/backup: ${b1.status} ${truncate(b1.text)}`);
  ctx.expectEq([b1.json.source, b1.json.docs, b1.json.health], ['legacy', docsInFile, 'ok'], 'respuesta de la copia (source, docs, health)');
  ctx.expectEq(readText(paths.tracked), fileText, 'el archivo de documentales cambió durante la copia');
  sameBytes(backupText(b1.json.file, 'e2e-ruta-legado'), 'la copia de la ruta');
  // A label of the automatic backups never collides with them (named-<label>)
  const b2 = await ctx.http('POST', '/api/docs/backup', { body: { label: 'daily' }, ua: 'agent' });
  ctx.expect(b2.status === 200 && b2.json?.ok === true && b2.json?.source === 'legacy', `POST /api/docs/backup «daily»: ${b2.status} ${truncate(b2.text)}`);
  sameBytes(backupText(b2.json.file, 'named-daily'), 'la copia «daily»');
  // The CLI's backup: the P1.3b runbook (§21 step 2) runs it in compare
  const cliBackup = cliJson(await ctx.cliOk(['backup', 'antes-P1.3b', '--json']));
  ctx.expect(cliBackup?.ok === true && cliBackup?.source === 'legacy' && cliBackup?.docs === docsInFile, `npm run docs -- backup --json: ${truncate(JSON.stringify(cliBackup))}`);
  sameBytes(backupText(cliBackup.file, 'antes-P1.3b'), 'la copia de la CLI');

  // Undelete through the route
  const undelete = (id) => ctx.http('POST', `/api/documentaries/${enc(id)}/undelete`, { body: {}, ua: 'agent' });
  const notDeleted = await undelete(ids.c);
  ctx.expect(
    notDeleted.status === 404 && notDeleted.json?.ok === false && notDeleted.json?.error === MSG_NOT_DELETED,
    `recuperar un documental que no está borrado: ${notDeleted.status} ${truncate(notDeleted.text)}`
  );
  const cBefore = (await ctx.getDoc(ids.c)).json;
  ctx.expect(cBefore?.id === ids.c, `GET ${ids.c} antes de borrarlo`);
  const del = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
  ctx.expect(del.status === 200 && del.json?.success === true && (del.json.tombstones || []).some((t) => t?.id === ids.c), `borrar ${ids.c}: ${del.status} ${truncate(del.text)}`);
  ctx.expectEq((await ctx.getDoc(ids.c)).status, 404, 'GET del documental borrado');
  ctx.expect(!trackedDocs().some((d) => d?.id === ids.c), 'el archivo de documentales sigue con el documental borrado');
  const u1 = await undelete(ids.c);
  ctx.expect(
    u1.status === 200 && u1.json?.ok === true && u1.json?.restored === true && u1.json?.title === cBefore.title,
    `recuperar ${ids.c}: ${u1.status} ${truncate(u1.text)}`
  );
  ctx.expect(
    !(u1.json.tombstones || []).some((t) => t?.id === ids.c) && (u1.json.undeleted || []).includes(ids.c),
    `la respuesta de recuperar no refleja las lápidas: ${truncate(JSON.stringify({ tombstones: u1.json.tombstones, undeleted: u1.json.undeleted }))}`
  );
  const cAfter = (await ctx.getDoc(ids.c)).json;
  ctx.expect(
    cAfter && Date.parse(cAfter.updatedAt) > Date.parse(cBefore.updatedAt),
    `el documental recuperado no es más nuevo que antes de borrarlo (updatedAt ${cAfter?.updatedAt}, antes ${cBefore.updatedAt})`
  );
  ctx.expect(canonicalJson({ ...cAfter, updatedAt: '' }) === canonicalJson({ ...cBefore, updatedAt: '' }), 'el documental recuperado no tiene su último contenido');
  ctx.expect(trackedDocs().some((d) => d?.id === ids.c), 'el archivo de documentales no tiene el documental recuperado');
  ctx.expect((readJson(paths.mirror) || []).some((d) => d?.id === ids.c), 'docs/data no tiene el documental recuperado');
  ctx.expect(((await ctx.cloudSync()).json?.documentaries || []).some((d) => d?.id === ids.c), '/api/cloud/sync no muestra el documental recuperado');
  const twice = await undelete(ids.c);
  ctx.expect(twice.status === 404 && twice.json?.error === MSG_NOT_DELETED, `recuperar dos veces: ${twice.status} ${truncate(twice.text)}`);

  // Undelete through the CLI
  const delB = await ctx.http('DELETE', `/api/documentaries/${enc(ids.b)}`);
  ctx.expect(delB.status === 200 && delB.json?.success === true, `borrar ${ids.b}: ${delB.status} ${truncate(delB.text)}`);
  const cliUndelete = cliJson(await ctx.cliOk(['undelete', ids.b, '--json']));
  ctx.expect(cliUndelete?.ok === true && cliUndelete?.restored === true && cliUndelete?.title === 'E2E Documental B', `npm run docs -- undelete --json: ${truncate(JSON.stringify(cliUndelete))}`);
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.title, 'E2E Documental B', 'GET tras recuperar con la CLI');

  // An unreadable docs file: 503, the doc stays deleted; once the file reads again the undelete works
  const delA = await ctx.http('DELETE', `/api/documentaries/${enc(ids.a)}`);
  ctx.expect(delA.status === 200 && delA.json?.success === true, `borrar ${ids.a}: ${delA.status} ${truncate(delA.text)}`);
  const goodText = readText(paths.tracked);
  const tornAt = Date.now();
  writeAtomic(paths.tracked, '[{ "id": "archivo de documentales cortado por el E2E"');
  const cs = await ctx.cloudSync();
  ctx.expect(
    cs.status === 200 && cs.json?.synced === false && cs.json?.error === 'documentaries.json unreadable',
    `/api/cloud/sync con el archivo ilegible: ${cs.status} ${truncate(JSON.stringify({ synced: cs.json?.synced, error: cs.json?.error }))}`
  );
  const u503 = await undelete(ids.a);
  const tornForMs = Date.now() - tornAt;
  if (u503.status !== 503 && tornForMs >= LEGACY_HEAL_MS - 5000) {
    ctx.note(`el archivo ilegible pudo reponerse solo antes de recuperar (${fmtSec(tornForMs)}): no se comprueba el 503`);
  } else {
    ctx.expect(
      u503.status === 503 && u503.json?.ok === false && u503.json?.error === MSG_UNDELETE_DOCS_UNREADABLE,
      `recuperar con el archivo de documentales ilegible: ${u503.status} ${truncate(u503.text)}`
    );
    ctx.expectEq((await ctx.getDoc(ids.a)).status, 404, 'el documental sigue borrado tras el 503');
  }
  writeAtomic(paths.tracked, goodText);
  await ctx.waitFor(async () => (await ctx.cloudSync()).json?.synced === true, { timeoutMs: 15000, what: 'que el archivo de documentales vuelva a leerse' });
  const uA = await undelete(ids.a);
  ctx.expect(uA.status === 200 && uA.json?.ok === true && uA.json?.restored === true, `recuperar tras reponer el archivo: ${uA.status} ${truncate(uA.text)}`);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'E2E Documental A', 'GET tras recuperar con el archivo repuesto');

  // pruebas-5: the rollback after a refused write. The up-front check reads the guard's cached health, so a file torn
  // after its last read passes it: the undelete is recorded, the closure's read degrades the guard and the write is
  // refused, so the tombstone must come back (503 «No se pudo guardar…», the doc still deleted, a later undelete works).
  // Nothing may read or write the file between the tear and the undelete (no push pending, the tick between two runs,
  // no request in between).
  const delC = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
  ctx.expect(delC.status === 200 && delC.json?.success === true, `borrar ${ids.c} otra vez: ${delC.status} ${truncate(delC.text)}`);
  let refused = null;
  let tornGood = '';
  for (let attempt = 1; attempt <= 3 && !refused; attempt++) {
    await ctx.waitPushIdle();
    // The tick's pull of the server's own push (legacy and compare merge it back) reads the file, merges and writes it:
    // with a 10 MB list it was still merging after GitHub went quiet, and its write put a good file over the tear
    // (verification of 12/15/2026, real copy)
    await ctx.waitTickIdle();
    tornGood = readText(paths.tracked);
    writeAtomic(paths.tracked, '[{ "id": "archivo de documentales cortado por el E2E tras su última lectura"');
    const r = await undelete(ids.c);
    if (r.status === 503 && r.json?.ok === false && r.json?.error === MSG_UNDELETE_NOT_SAVED) {
      refused = r;
      break;
    }
    if (r.status === 200 && r.json?.ok === true && r.json?.restored === true) {
      // A writer that had read the file before the tear wrote it again before the undelete read it: the undelete read a
      // good file and saved (the file is now its write, not put back). Deleted again and retried; a server that always
      // saves over a torn file still fails below after 3 attempts.
      const written = readJson(paths.tracked);
      if (!Array.isArray(written)) writeAtomic(paths.tracked, tornGood);
      ctx.expect(written?.some?.((d) => d?.id === ids.c), `recuperar respondió 200 con el archivo cortado y el archivo no tiene ${ids.c}`);
      ctx.note(`intento ${attempt} de llegar a la vuelta atrás de recuperar: otra escritura del servidor tapó el archivo cortado antes de que recuperar lo leyera (200); se borra otra vez y se repite`);
      const again = await ctx.http('DELETE', `/api/documentaries/${enc(ids.c)}`);
      ctx.expect(again.status === 200 && again.json?.success === true, `borrar ${ids.c} para repetir: ${again.status} ${truncate(again.text)}`);
      continue;
    }
    // Anything else: the file goes back first, so the scenario's final checks still read it
    writeAtomic(paths.tracked, tornGood);
    ctx.expect(r.status === 503 && r.json?.error === MSG_UNDELETE_DOCS_UNREADABLE, `recuperar con el archivo cortado tras su última lectura: ${r.status} ${truncate(r.text)}`);
    // A read of the server got to the torn file first (the up-front 503): retried with the file read again
    ctx.note(`intento ${attempt} de llegar a la vuelta atrás de recuperar: una lectura del servidor vio el archivo cortado antes (503 de la comprobación previa); se repite`);
    await ctx.waitFor(async () => (await ctx.cloudSync()).json?.synced === true, { timeoutMs: 15000, what: 'que el archivo de documentales vuelva a leerse' });
  }
  ctx.expect(refused, 'en 3 intentos ninguna recuperación llegó a la escritura rechazada (siempre la cortó antes una lectura del servidor)');
  ctx.expectEq((await ctx.getDoc(ids.c)).status, 404, 'el documental sigue borrado tras la escritura rechazada');
  const csRefused = await ctx.cloudSync();
  ctx.expect(
    (csRefused.json?.tombstones || []).some((t) => t?.id === ids.c),
    `la lápida de ${ids.c} no volvió tras la escritura rechazada (undelete-failed): ${truncate(JSON.stringify(csRefused.json?.tombstones || []))}`
  );
  writeAtomic(paths.tracked, tornGood);
  await ctx.waitFor(async () => (await ctx.cloudSync()).json?.synced === true, { timeoutMs: 15000, what: 'que el archivo de documentales vuelva a leerse' });
  const uC = await undelete(ids.c);
  ctx.expect(
    uC.status === 200 && uC.json?.ok === true && uC.json?.restored === true && uC.json?.title === cBefore.title,
    `recuperar tras la escritura rechazada y el archivo repuesto: ${uC.status} ${truncate(uC.text)}`
  );
  ctx.expectEq((await ctx.getDoc(ids.c)).json?.title, cBefore.title, 'GET tras recuperar después de la escritura rechazada');
  await ctx.waitPushIdle();
  await ctx.stop();
  for (const id of [ids.a, ids.b, ids.c]) {
    ctx.expect(trackedDocs().some((d) => d?.id === id), `el archivo de documentales no tiene ${id} al final`);
    ctx.expect(ctx.headDoc(id), `GitHub (fake) no tiene ${id} al final (la recuperación no se subió)`);
  }
}

/** The key writers' answer on an unparsable data/config.json (server.ts CONFIG_UNREADABLE_MESSAGE, J17). */
const MSG_CONFIG_UNREADABLE = 'data/config.json ilegible: no se guardó la clave';
/** Fake keys only (F37): the copy's config.json never holds a real one, and the writers under test refuse these. */
const FAKE_KEYS = Object.freeze({
  gemini: 'clave-falsa-del-e2e-gemini-0000000000',
  voice: 'clave-falsa-del-e2e-voz-000000000000000',
  github: 'token-falso-del-e2e-github-0000000000',
  newGemini: 'clave-falsa-del-e2e-nueva-000000000000',
  newVoice: 'clave-falsa-del-e2e-voz-nueva-0000000000',
});

/**
 * §19.19 (F37), J17's server side: a torn data/config.json is never rewritten by the key writers. POST
 * /api/settings/gemini-key and /api/settings/gemini-tts-extra-key answer 500 «data/config.json ilegible: no se guardó
 * la clave», the file keeps its bytes, mode and date (compared by hash: the file is never printed), the
 * config-unreadable alert is raised and no key is activated. The config holds fake keys only.
 */
async function scConfigTorn(ctx) {
  const { paths } = ctx;
  await ctx.start({ mode: 'compare' });
  await ctx.waitTickSettled();
  const modelBefore = (await ctx.http('GET', '/api/health')).json?.model_available;
  const flags = ctx.configNow();
  // A config with the run's flags and fake keys, cut where a crash mid-write would cut it
  const whole = `${JSON.stringify({ sync: flags, geminiApiKey: FAKE_KEYS.gemini, geminiTtsExtraKeys: [FAKE_KEYS.voice], githubToken: FAKE_KEYS.github }, null, 2)}\n`;
  writeAtomic(paths.config, whole.slice(0, Math.floor(whole.length * 0.6)));
  fs.chmodSync(paths.config, 0o600);
  const before = stampOf(paths.config);
  const alertsBefore = ((await ctx.ds()).alerts || []).filter((a) => a?.kind === 'config-unreadable').length;
  const main = await ctx.http('POST', '/api/settings/gemini-key', { body: { key: FAKE_KEYS.newGemini }, ua: 'agent' });
  ctx.expect(main.status === 500 && main.json?.error === MSG_CONFIG_UNREADABLE, `POST /api/settings/gemini-key con data/config.json ilegible: ${main.status} ${truncate(main.text)}`);
  const voice = await ctx.http('POST', '/api/settings/gemini-tts-extra-key', { body: { key: FAKE_KEYS.newVoice }, ua: 'agent' });
  ctx.expect(
    voice.status === 500 && voice.json?.ok === false && voice.json?.error === MSG_CONFIG_UNREADABLE,
    `POST /api/settings/gemini-tts-extra-key con data/config.json ilegible: ${voice.status} ${truncate(voice.text)}`
  );
  const after = stampOf(paths.config);
  ctx.expect(
    after && after.sha === before.sha && after.size === before.size && after.mtimeMs === before.mtimeMs,
    `data/config.json se reescribió (sha256 ${before.sha.slice(0, 12)} → ${after?.sha?.slice(0, 12)}, ${before.size} → ${after?.size} bytes): un config.json ilegible nunca se reescribe (J17)`
  );
  ctx.expectEq(fs.statSync(paths.config).mode & 0o777, 0o600, 'permisos de data/config.json');
  const alerts = ((await ctx.ds()).alerts || []).filter((a) => a?.kind === 'config-unreadable');
  ctx.expect(alerts.length > alertsBefore, 'falta la alerta config-unreadable en /api/status');
  ctx.expectEq((await ctx.http('GET', '/api/health')).json?.model_available, modelBefore, '/api/health.model_available (no debe activarse ninguna clave)');
  // A readable config again before the stop
  ctx.writeConfig(flags);
  await ctx.stop();
}

/**
 * Integration with main (M-server-1): a captured thumbnail waits on FFmpeg (8K stamp), its versions and sips before it
 * saves its documentary. A tab's save to another documentary during that wait stays: the capture used to write back
 * the whole list it had read before the wait, undoing it.
 */
async function scThumbnailRace(ctx, mode) {
  const { ids } = ctx;
  await ctx.start({ mode });
  await ctx.waitTickSettled();
  const t0 = Date.now();
  let captureDoneAt = 0;
  const capture = ctx
    .http('POST', '/api/gemini-web/save-captured-thumbnail', { body: { docId: ids.a, option: 'B', imageDataUrl: TINY_PNG } })
    .finally(() => {
      captureDoneAt = Date.now();
    });
  // Handled at once: a failure below (the PUT) must end this scenario, not leave a rejection that ends the whole run;
  // the await further down still throws when the capture itself failed
  capture.catch(() => {});
  // The capture reads the documentaries as soon as its body is parsed; the stamp takes seconds
  await sleep(ctx.T(400));
  const title = 'Guardado en otra pestaña durante la miniatura';
  await ctx.putOk(ids.b, { title });
  const putDoneAt = Date.now();
  const thumb = await capture;
  ctx.expect(thumb.status === 200 && thumb.json?.ok === true, `save-captured-thumbnail: ${thumb.status} ${truncate(thumb.text)}`);
  ctx.note(`miniatura guardada a los ${captureDoneAt - t0} ms; PUT de la otra pestaña a los ${putDoneAt - t0} ms`);
  if (captureDoneAt <= putDoneAt) ctx.note('la miniatura terminó antes que el PUT: esta vez la carrera no se ejerció');
  ctx.expectEq((await ctx.getDoc(ids.b)).json?.title, title, 'título del otro documental tras la miniatura (su guardado durante la espera)');
  const a = (await ctx.getDoc(ids.a)).json;
  ctx.expect(a?.thumbnailReady === true && a?.thumbnailPsychVariant === 'B', `la miniatura no quedó en su documental (thumbnailReady ${a?.thumbnailReady}, variante ${a?.thumbnailPsychVariant})`);
  await ctx.waitPushIdle();
  await ctx.stop();
}

/**
 * Ensayo §20 (12/15/2026): a failed automatic push is tried again on its own, with no new save (server.ts: 30 s,
 * doubling up to 15 min; here HUELLAS_TEST_PUSH_RETRY_MS = T×2 s). Before, a push whose attempts all failed («fetch
 * failed») stayed pending until the next save or a restart (the rehearsal's unavailable, rollback and thumbnail-race
 * timed out on it). The fake closes the connection of POST /git/blobs (blob-post-reset), as a network failure would.
 * Part 1: one push fails, the first retry goes up. Part 2: the first retry fails too, and the second one waits longer.
 * A retry is not one more failure in a row (GitHubHealth): no github-push-failing for a short outage.
 */
async function scPushRetry(ctx, mode) {
  const { ids, fake } = ctx;
  const retryMs = ctx.T(2000);
  // the push gap well under the retry base, so the waits measured below are the retries' own
  await ctx.start({ mode, env: { HUELLAS_TEST_PUSH_RETRY_MS: String(retryMs), HUELLAS_TEST_PUSH_GAP_MS: String(PUSH_GAP_MS) } });
  await ctx.expectOutcome(FRESH_OUTCOME[mode], { softWhenMissing: mode !== 'on' });
  await ctx.waitTickSettled();
  await ctx.waitPushIdle();
  const blobPosts = () => fake.requests().filter((r) => r.method === 'POST' && /\/git\/blobs$/.test(r.path));
  const resets = () => blobPosts().filter((r) => r.status === 0);
  const logMark = ctx.server.log.length;

  // Part 1: the push's three attempts lose their connection; the retry (no save in between) goes up.
  fake.failNext('blob-post-reset', 3);
  const title1 = 'Subida que falla una vez y se reintenta sola';
  const prev1 = fake.headCommit();
  await ctx.putOk(ids.a, { title: title1 });
  await ctx.waitFor(() => resets().length >= 3, { what: 'que fallen los tres intentos de la subida (conexión cerrada)' });
  await ctx.waitMacPush(prev1, (list) => list.some((d) => d?.id === ids.a && d.title === title1), 'que el reintento suba el cambio sin otro guardado');
  await ctx.waitPushIdle();
  const log1 = ctx.server.log.slice(logMark);
  ctx.expect(/GitHub no recibió los cambios: fetch failed/.test(log1), 'falta la línea «GitHub no recibió los cambios: fetch failed»');
  ctx.expect(/la subida a GitHub se reintenta sola en/.test(log1), 'falta la línea «la subida a GitHub se reintenta sola en …»');
  ctx.expect(/GitHub vuelve a recibir los cambios/.test(log1), 'falta la línea «GitHub vuelve a recibir los cambios»');
  const gh1 = (await ctx.ds()).github;
  if (gh1) ctx.expectEq([gh1.consecutivePushFailures, gh1.pushPendingSince], [0, null], '/api/status.docStore.github tras el reintento (fallos seguidos, pendiente)');

  // Part 2: the push and its first retry fail (six attempts); the second retry waits about twice as long, then goes up.
  // (The tick settles first, so no pull of part 1's head runs while the failures are armed.)
  await ctx.waitTickSettled();
  const resetsBefore = resets().length;
  fake.failNext('blob-post-reset', 6);
  const title2 = 'Subida que falla dos veces';
  const prev2 = fake.headCommit();
  await ctx.putOk(ids.b, { title: title2 });
  await ctx.waitMacPush(prev2, (list) => list.some((d) => d?.id === ids.b && d.title === title2), 'que el segundo reintento suba el cambio');
  await ctx.waitPushIdle();
  const failed = resets().slice(resetsBefore);
  ctx.expectEq(failed.length, 6, 'conexiones cerradas en la parte 2 (la subida y su primer reintento, tres intentos cada uno)');
  const ok = blobPosts().filter((r) => r.status === 201 && r.at > failed[failed.length - 1].at);
  ctx.expect(ok.length >= 1, 'el segundo reintento no subió el blob');
  // the attempts of one push are ≤ 1 s apart (250 and 500 ms, plus the reads); a retry comes ≥ retryMs later
  const firstRetryGap = failed[3].at - failed[2].at;
  const secondRetryGap = ok[0].at - failed[5].at;
  ctx.say(`esperas entre subidas: primer reintento ${fmtSec(firstRetryGap)}, segundo ${fmtSec(secondRetryGap)} (base ${fmtSec(retryMs)})`);
  ctx.expect(firstRetryGap >= retryMs * 0.9, `el primer reintento llegó a los ${firstRetryGap} ms (base ${retryMs} ms)`);
  ctx.expect(secondRetryGap >= retryMs * 1.8, `el segundo reintento no esperó el doble: ${secondRetryGap} ms (base ${retryMs} ms)`);
  // the same reads come before both measured POSTs, so the difference is the growth of the wait itself (about one base)
  ctx.expect(
    secondRetryGap - firstRetryGap >= retryMs * 0.7,
    `la espera no creció entre reintentos: ${firstRetryGap} ms y luego ${secondRetryGap} ms (base ${retryMs} ms)`
  );
  const ds = await ctx.ds();
  ctx.expect(!JSON.stringify(ds.alerts || []).includes('github-push-failing'), 'alerta github-push-failing por un corte corto (un reintento no cuenta como fallo seguido)');
  if (ds.github) ctx.expectEq(ds.github.consecutivePushFailures, 0, '/api/status.docStore.github.consecutivePushFailures tras la subida');
  await ctx.stop();
}

const SCENARIOS = [
  { n: 1, name: 'smoke-legacy', mode: 'legacy', baseline: true, title: 'humo en legacy', run: (c) => scSmoke(c, 'off') },
  { n: 1, name: 'smoke-compare', mode: 'compare', baseline: true, title: 'humo en compare', run: (c) => scSmoke(c, 'compare') },
  { n: 1, name: 'smoke-on', mode: 'on', title: 'humo en on', run: (c) => scSmoke(c, 'on') },
  { n: 2, name: 'first-boot', mode: 'on', title: 'primer arranque y R50', run: scFirstBoot },
  { n: 3, name: 'r0d', mode: 'on', title: 'R0d: dos pushes de Pages', run: (c) => scR0d(c, 'on') },
  { n: 3, name: 'r0d-legacy', mode: 'legacy', baseline: true, title: 'R0d en legacy', run: (c) => scR0d(c, 'off') },
  { n: 4, name: 'casing', mode: 'on', title: 'R100: «use nano banana 3»', run: scCasing },
  { n: 5, name: 'unavailable', mode: 'on', title: 'R101 y G02: documental no disponible y su reparación', run: scUnavailable },
  { n: 6, name: 'rollback', mode: 'on/off', title: 'R99: off tras on y vuelta', run: scRollback },
  { n: 7, name: 'pause', mode: 'on', title: 'pausa de escrituras (y G01, G05)', run: scPause, fixture: { remoteGemini: 'e2e-gemini-pausa', remoteRename: 'e2e-renombrar-pausa' } },
  { n: 8, name: 'disk-faults', mode: 'on', title: 'degradado y disco lleno', run: scDiskFaults },
  { n: 9, name: 'external-edit', mode: 'on', title: 'edición externa de data/live', run: scExternalEdit },
  { n: 10, name: 'sigterm', mode: 'on', title: 'SIGTERM y reinicio', run: scSigterm },
  { n: 11, name: 'cli', mode: 'on', title: 'la CLI contra el servidor de prueba', run: scCli },
  { n: 12, name: 'boot-read-only', mode: 'on', title: 'meta ilegible: solo lectura', run: scBootReadOnly },
  { n: 12, name: 'boot-failed', mode: 'on', title: 'primer arranque fallido (J5)', run: scBootFailed },
  { n: 13, name: 'code-revert', mode: 'on', title: 'código revertido y retirada', run: scCodeRevert },
  { n: 13, name: 'code-revert-drill', mode: 'on', title: 'simulacro J8: export-live, retirar, P1.2', run: scCodeRevertDrill },
  { n: 14, name: 'cloud-sync', mode: 'on', title: '/api/cloud/sync estable', run: scCloudSync },
  { n: 15, name: 'agent-echo', mode: 'on', title: 'eco viejo de un agente', run: scAgentEcho },
  { n: 16, name: 'i6', mode: 'on', title: 'I6: la cabeza propia no se mezcla (bajada y push)', run: scI6 },
  { n: 17, name: 'revert-detector', mode: 'on', title: 'detector de vueltas atrás', run: scRevertDetector },
  // Review 1: F36 (the moved backup and undelete routes, legacy bodies) and F37 (J17: a torn config.json)
  { n: 18, name: 'legacy-routes', mode: 'legacy', title: 'F36: copia y recuperación en legacy', run: (c) => scLegacyRoutes(c, 'off') },
  { n: 18, name: 'legacy-routes-compare', mode: 'compare', title: 'F36: copia y recuperación en compare', run: (c) => scLegacyRoutes(c, 'compare') },
  { n: 19, name: 'config-torn', mode: 'compare', title: 'F37: config.json ilegible (J17)', run: scConfigTorn },
  // Integration with main: a thumbnail capture that waits on FFmpeg no longer undoes other tabs' saves (M-server-1)
  { n: 21, name: 'thumbnail-race', mode: 'legacy', title: 'M-server-1: miniatura y otra pestaña a la vez', run: (c) => scThumbnailRace(c, 'off') },
  // Review 3: orders on an unavailable doc wait until it is repaired (rutas-1, F04)
  {
    n: 22,
    name: 'unavailable-order',
    mode: 'on',
    title: 'órdenes de un documental no disponible',
    run: scUnavailableOrder,
    fixture: { remoteRename: 'e2e-renombrar-no-disponible', remoteGemini: 'e2e-gemini-no-disponible' },
  },
  // Ensayo §20: a failed push is retried on its own (30 s, doubling up to 15 min), in the store and in the Mac's mode
  { n: 23, name: 'push-retry', mode: 'on', title: 'reintento de una subida fallida', run: (c) => scPushRetry(c, 'on') },
  { n: 23, name: 'push-retry-compare', mode: 'compare', title: 'reintento de una subida fallida en compare', run: (c) => scPushRetry(c, 'compare') },
  // §20 step 6: meaningful on a real copy only, so it runs by default only with --data
  // P2.1 L1: the stale-echo filter in log mode (R2)
  { n: 24, name: 'stale-echo', mode: 'on', title: 'P2.1 R2: eco viejo de una pestaña (modo registro)', run: scStaleEcho },
  // P2.3: the same in enforce, with reapply
  { n: 25, name: 'stale-echo-enforce', mode: 'on', title: 'P2.3 R2: eco viejo de una pestaña (enforce) y reapply', run: scStaleEchoEnforce },
  { n: 20, name: 'r140', mode: 'on', title: 'R140: 50 PUT, mediana y p95', run: scR140, withDataOnly: true },
];

function selectScenarios(o) {
  const baselineMode = Boolean(o.baselineOut || o.baselineIn);
  if (!o.only.length) {
    if (baselineMode) return SCENARIOS.filter((s) => s.baseline);
    return SCENARIOS.filter((s) => !s.withDataOnly || o.data);
  }
  const out = [];
  for (const sel of o.only) {
    const byNum = /^\d+$/.test(sel) ? SCENARIOS.filter((s) => s.n === Number(sel)) : [];
    const byName = SCENARIOS.filter((s) => s.name === sel);
    const found = byNum.length ? byNum : byName;
    if (!found.length) throw new RefusedError(`escenario desconocido: ${sel} (usa --list)`);
    for (const s of found) if (!out.includes(s)) out.push(s);
  }
  return out;
}

// ── running a scenario ──────────────────────────────────────────────────────────────────────────────────────────────

const OPEN_RUNS = new Set();

/** The UTC days (YYYY-MM-DD) from `fromMs` to `toMs`: the server names its per-day logs after them. */
export function utcDays(fromMs, toMs = fromMs) {
  const start = Math.min(fromMs, toMs);
  const end = Math.max(fromMs, toMs);
  const days = new Set();
  for (let t = start; t < end; t += 24 * 3600 * 1000) days.add(new Date(t).toISOString().slice(0, 10));
  days.add(new Date(end).toISOString().slice(0, 10));
  return [...days];
}

/**
 * Inventory names without what differs between two runs: generated ids, timestamps (`norm`), long digit runs, and the
 * run's UTC day (doc-store/shadow/compare-YYYY-MM-DD.jsonl is named after it), so a baseline recorded on another day
 * still matches.
 */
export function inventoryNames(names, days, norm = (s) => s) {
  const out = names.map((f) => {
    let n = norm(f);
    for (const d of days) if (n.includes(d)) n = n.split(d).join('<día-utc>');
    return n.replace(/\d{6,}/g, '#');
  });
  return [...new Set(out)].sort();
}

/** The UTC days a baseline record's run spans (older records have no startedAt: up to an hour before recordedAt). */
function recordDays(rec) {
  const end = Date.parse(String(rec?.recordedAt || ''));
  if (!Number.isFinite(end)) return [];
  const start = Date.parse(String(rec?.startedAt || ''));
  return utcDays(Number.isFinite(start) ? start : end - 3600 * 1000, end);
}

function inventory(dir, run) {
  return inventoryNames(listFiles(dir), utcDays(run.startedAt, Date.now()), run.norm);
}

function baselineRecord(run) {
  const { paths, fake } = run;
  const fileEntry = (p) => {
    const text = readText(p);
    if (text === null) return null;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { format: fileFormat(text, parsed), json: compactValue(run.norm(parsed === undefined ? text : parsed)) };
  };
  const ghFile = (p) => {
    const text = fake.readFile(p);
    if (text === null) return null;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { format: fileFormat(text, parsed), json: compactValue(run.norm(parsed === undefined ? text : parsed)) };
  };
  return {
    scenario: run.sc.name,
    startedAt: isoAt(run.startedAt),
    recordedAt: isoAt(Date.now()),
    commit: String(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout || '').trim(),
    // The starting data (normalized): two baselines compare only when both runs started from the same fixture.
    fixture: sha256(JSON.stringify(run.norm(run.fixture.docs))),
    entries: run.baseline,
    files: {
      'datos/data/documentaries.json': fileEntry(paths.tracked),
      'datos/docs/data/documentaries.json': fileEntry(paths.mirror),
      'datos/data/live/documentaries.json': fileEntry(paths.live),
      'github:data/documentaries.json': ghFile('data/documentaries.json'),
      'github:docs/data/documentaries.json': ghFile('docs/data/documentaries.json'),
      'github:data/doc-tombstones.json': ghFile('data/doc-tombstones.json'),
    },
    inventory: { datos: inventory(paths.dataRoot, run), almacen: inventory(paths.store, run) },
  };
}

export function compareBaseline(expected, got) {
  const failures = [];
  const warnings = [];
  if (expected.fixture && expected.fixture !== got.fixture) {
    failures.push('la línea base se grabó con otros datos de partida (otra versión de este script u otro --data): grábala de nuevo con --baseline-out');
    return { failures, warnings };
  }
  const eLabels = expected.entries.map((e) => e.label);
  const gLabels = got.entries.map((e) => e.label);
  if (eLabels.join('|') !== gLabels.join('|')) failures.push(`pasos distintos: ${eLabels.join(', ')} → ${gLabels.join(', ')}`);
  for (let i = 0; i < Math.min(expected.entries.length, got.entries.length); i++) {
    const a = expected.entries[i];
    const b = got.entries[i];
    const d = diffValues({ status: a.status, type: a.type, body: a.body }, { status: b.status, type: b.type, body: b.body }, b.label);
    failures.push(...d);
  }
  for (const k of new Set([...Object.keys(expected.files), ...Object.keys(got.files)])) {
    failures.push(...diffValues(expected.files[k], got.files[k], `archivo ${k}`));
  }
  // Each side without its own run's UTC day (a record made before that normalization still has the day in its names)
  const eDays = recordDays(expected);
  const gDays = recordDays(got);
  for (const k of ['datos', 'almacen']) {
    const a = new Set(inventoryNames(expected.inventory?.[k] || [], eDays));
    const b = new Set(inventoryNames(got.inventory?.[k] || [], gDays));
    const extra = [...b].filter((x) => !a.has(x));
    const gone = [...a].filter((x) => !b.has(x));
    if (extra.length) warnings.push(`${k}: archivos nuevos ${extra.slice(0, 12).join(', ')}`);
    if (gone.length) warnings.push(`${k}: archivos que ya no aparecen ${gone.slice(0, 12).join(', ')}`);
  }
  return { failures, warnings };
}

async function runScenario(h, sc, index, total) {
  process.stdout.write(`\n[E2E] ▶ ${index}/${total} ${sc.name} (${sc.mode}): ${sc.title}\n`);
  // A loaded Mac first gets time to calm down (carga-mac); past --load-wait, LoadTooHighError stops the run here,
  // before anything of this scenario started
  const quiet = await waitForQuietMac({
    sample: h.loadSample,
    maxWaitMs: h.opts.loadWaitMin * 60 * 1000,
    log: (m) => process.stdout.write(`[E2E]   · ${m}\n`),
    what: sc.name,
  });
  process.stdout.write(`[E2E]   · carga al empezar: ${describeLoad(quiet.sample)}\n`);
  const t0 = Date.now();
  const result = {
    sc,
    status: 'PASS',
    detail: '',
    notes: [],
    failures: [],
    logTail: '',
    tmp: '',
    load: { start: quiet.sample, end: null, waitedMs: quiet.waitedMs, ignored: quiet.ignored },
  };
  const gitBefore = gitStatus();
  let run = null;
  try {
    run = await createRun(h, sc);
    OPEN_RUNS.add(run);
    result.tmp = run.tmp;
    run.recording = Boolean(sc.baseline && (h.opts.baselineOut || h.opts.baselineIn));
    const ctx = makeCtx(run);
    await sc.run(ctx);
  } catch (err) {
    if (err instanceof RefusedError) throw err;
    result.status = 'FAIL';
    result.failures.push(err instanceof ScenarioError ? err.message : `error inesperado: ${err?.stack || err}`);
  }
  if (run) {
    // Every server of the scenario stopped (a SIGTERM that did not work is a failure).
    for (const s of run.servers) {
      if (s.alive) {
        const res = await s.stop(30000);
        if (res.forced) result.failures.push('un servidor no se detuvo con SIGTERM (se mató con SIGKILL)');
      } else if (s.groupAlive()) s.killGroup('SIGKILL');
    }
    const guard = run.servers.flatMap((s) => s.guardLines);
    if (guard.length) result.failures.push(`bloqueos del modo de prueba en el registro (escritura o red fuera de la copia):\n      ${guard.slice(0, 5).map((l) => truncate(l, 220)).join('\n      ')}`);
    const crashes = run.servers.flatMap((s) => s.log.split('\n').filter((l) => /Uncaught Exception|Unhandled Rejection/.test(l)));
    if (crashes.length) result.notes.push(`${crashes.length} error(es) no capturado(s) en el registro, p. ej. ${truncate(crashes[0], 160)}`);
    if (await portAnswers(h.opts.port)) result.failures.push(`el puerto ${h.opts.port} sigue respondiendo tras el escenario`);
    result.notes.push(...run.notes);
    const failedServer = run.servers[run.servers.length - 1];
    if (failedServer) result.logTail = failedServer.tail(30);
    // Baseline (D4)
    if (run.recording && result.failures.length === 0) {
      const rec = baselineRecord(run);
      if (h.opts.baselineOut) {
        fs.mkdirSync(h.opts.baselineOut, { recursive: true });
        fs.writeFileSync(path.join(h.opts.baselineOut, `${sc.name}.json`), `${JSON.stringify(rec, null, 2)}\n`);
        result.notes.push(`línea base guardada en ${path.join(h.opts.baselineOut, `${sc.name}.json`)}`);
      }
      if (h.opts.baselineIn) {
        const expected = readJson(path.join(h.opts.baselineIn, `${sc.name}.json`));
        if (!expected) result.failures.push(`no hay línea base de ${sc.name} en ${h.opts.baselineIn}`);
        else {
          const cmp = compareBaseline(expected, rec);
          if (cmp.failures.length) result.failures.push(`distinto de la línea base (${cmp.failures.length}):\n      ${cmp.failures.slice(0, 25).join('\n      ')}`);
          for (const w of cmp.warnings) result.notes.push(`línea base (aviso): ${w}`);
        }
      }
    }
    try {
      await run.fake.close();
    } catch {}
  }
  // The worktree is untouched (writes go to the copy only). The server never writes source code, so a change there
  // is another session editing this worktree meanwhile (a note); any other change fails the scenario.
  const gitAfter = gitStatus();
  const baselineRel = h.opts.baselineOut ? path.relative(ROOT, h.opts.baselineOut) : '';
  const ignore = (l) => Boolean(baselineRel) && !baselineRel.startsWith('..') && l.slice(3).startsWith(baselineRel);
  if (gitBefore && gitAfter) {
    const before = new Set(gitBefore.filter((l) => !ignore(l)));
    const after = new Set(gitAfter.filter((l) => !ignore(l)));
    const changed = [...after].filter((l) => !before.has(l)).concat([...before].filter((l) => !after.has(l)).map((l) => `(ya no) ${l}`));
    const SOURCE_RE = /^(?:\(ya no\) )?.. (?:"?)(?:src\/|server\/|scripts\/|tests\/|server\.ts|chrome-extension\/|[^/]*\.md)/;
    const source = changed.filter((l) => SOURCE_RE.test(l));
    const other = changed.filter((l) => !SOURCE_RE.test(l));
    if (other.length) result.failures.push(`git status del worktree cambió:\n      ${other.slice(0, 12).join('\n      ')}`);
    if (source.length) result.notes.push(`código cambiado en el worktree durante el escenario (¿otra sesión?): ${source.slice(0, 6).join('; ')}`);
  }
  if (result.failures.length) result.status = 'FAIL';
  if (run) {
    OPEN_RUNS.delete(run);
    if (h.opts.keep) result.notes.push(`carpeta conservada: ${run.tmp}`);
    else {
      try {
        fs.rmSync(run.tmp, { recursive: true, force: true });
      } catch (e) {
        result.notes.push(`no se pudo borrar ${run.tmp}: ${e.message}`);
      }
    }
  }
  result.ms = Date.now() - t0;
  result.load.end = h.loadSample();
  result.detail = result.failures.length ? truncate(result.failures[0].split('\n')[0], 90) : result.notes.length ? truncate(result.notes[0], 90) : '';
  process.stdout.write(`[E2E] ${result.status === 'PASS' ? 'PASA' : 'FALLA'} ${sc.name} (${fmtSec(result.ms)}; carga al terminar ${loadCell({ start: result.load.end })})\n`);
  return result;
}

/** The 1-min load at a scenario's start → end, for the summary table. */
function loadCell(load) {
  const a = Number(load?.start?.load?.[0]);
  const b = Number(load?.end?.load?.[0]);
  if (!Number.isFinite(a)) return '';
  return Number.isFinite(b) ? `${a.toFixed(1)}→${b.toFixed(1)}` : a.toFixed(1);
}

/** The per-scenario detail line with the load and the memory (start, end, how long it waited). */
function loadDetail(load) {
  if (!load?.start) return '';
  const waited = load.waitedMs ? ` (tras esperar ${fmtMin(load.waitedMs)} a que bajara)` : load.ignored ? ' (no se esperó: --load-wait 0)' : '';
  return `al empezar ${describeLoad(load.start)}${waited}${load.end ? `; al terminar ${describeLoad(load.end)}` : ''}`;
}

function printTable(results) {
  const rows = results.map((r, i) => [
    String(i + 1),
    String(r.sc.n),
    r.sc.name,
    r.sc.mode,
    r.status === 'PASS' ? 'PASA / PASS' : r.status === 'FAIL' ? 'FALLA / FAIL' : 'OMITIDO / SKIPPED',
    fmtSec(r.ms || 0),
    loadCell(r.load),
    r.detail,
  ]);
  const head = ['#', '§19', 'Escenario / Scenario', 'Modo / Mode', 'Resultado / Result', 'Tiempo / Time', 'Carga / Load', 'Detalle / Detail'];
  const widths = head.map((hd, i) => Math.max(hd.length, ...rows.map((r) => r[i].length)));
  widths[7] = Math.min(widths[7], 90);
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  const out = ['', 'Resultados del E2E / E2E results', line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)];
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const skip = results.length - pass - fail;
  out.push('', `Total: ${pass} pasan, ${fail} fallan, ${skip} omitidos / ${pass} passed, ${fail} failed, ${skip} skipped`);
  process.stdout.write(`${out.join('\n')}\n`);
  for (const r of results) {
    const load = loadDetail(r.load);
    if (!r.failures.length && !r.notes.length && !load) continue;
    process.stdout.write(`\n── ${r.sc.name} ──\n`);
    for (const f of r.failures) process.stdout.write(`  FALLA: ${f}\n`);
    for (const n of r.notes) process.stdout.write(`  nota: ${n}\n`);
    if (load) process.stdout.write(`  carga: ${load}\n`);
    if (r.status === 'FAIL' && r.logTail) process.stdout.write(`  últimas líneas del servidor:\n${r.logTail.split('\n').map((l) => `    | ${truncate(l, 220)}`).join('\n')}\n`);
  }
}

/**
 * --serve (§20 rehearsal): one test server with the fake GitHub, left running for the scripted rehearsal steps
 * (curl with browser or agent User-Agents, `npm run docs -- …` with the printed env, "Pages" commits through the
 * fake's admin routes). Ctrl-C stops it with SIGTERM (the production exit path, flush included) and cleans up.
 */
async function serveMain(h) {
  const sc = { name: 'ensayo', mode: h.opts.mode, title: 'servidor de prueba para el ensayo', serve: true, fixture: {} };
  // The rehearsal server also waits for a quiet Mac (carga-mac) before it starts
  try {
    const quiet = await waitForQuietMac({
      sample: h.loadSample,
      maxWaitMs: h.opts.loadWaitMin * 60 * 1000,
      log: (m) => process.stdout.write(`[E2E] ${m}\n`),
      what: 'el ensayo',
    });
    process.stdout.write(`[E2E] carga al empezar: ${describeLoad(quiet.sample)}\n`);
  } catch (err) {
    if (!(err instanceof LoadTooHighError)) throw err;
    process.stderr.write(`[E2E] No arranca: ${err.message}\n`);
    return 2;
  }
  const run = await createRun(h, sc);
  const ctx = makeCtx(run);
  let stopping = false;
  const finish = async (code) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write('\n[E2E] Se para el servidor de prueba (SIGTERM)…\n');
    try {
      await ctx.stop({ expectClean: false });
    } catch {}
    try {
      await run.fake.close();
    } catch {}
    const guard = run.servers.flatMap((s) => s.guardLines);
    if (guard.length) process.stdout.write(`[E2E] Bloqueos del modo de prueba en el registro:\n  ${guard.slice(0, 10).join('\n  ')}\n`);
    OPEN_RUNS.delete(run);
    if (h.opts.keep) process.stdout.write(`[E2E] Carpeta conservada: ${run.tmp}\n`);
    else fs.rmSync(run.tmp, { recursive: true, force: true });
    process.exit(code || (guard.length ? 1 : 0));
  };
  process.once('SIGINT', () => void finish(0));
  process.once('SIGTERM', () => void finish(0));
  try {
    await ctx.start({ mode: h.opts.mode });
  } catch (err) {
    process.stderr.write(`[E2E] El servidor de prueba no arrancó: ${err.message}\n`);
    await finish(err instanceof RefusedError ? 2 : 1);
    return;
  }
  const s = ctx.server;
  const url = `http://127.0.0.1:${h.opts.port}`;
  process.stdout.write(
    [
      '',
      `[E2E] Servidor de prueba encendido (modo ${h.opts.mode}). Ctrl-C para pararlo (SIGTERM, como launchd).`,
      `  servidor:      ${url}`,
      `  GitHub falso:  ${run.fake.url}  (POST /__fake/commit {files, message}, GET /__fake/head, POST /__fake/fail {kind})`,
      `  carpeta:       ${run.tmp}`,
      `  almacén:       ${run.paths.store}`,
      `  datos:         ${run.paths.dataRoot}`,
      `  registro:      ${s.logFile}`,
      // The CLI's test mode passes the server's gate: run from this worktree (never the main checkout), with this TMPDIR.
      `  CLI:           cd '${ROOT}' && HUELLAS_TEST_MODE=1 TMPDIR='${run.tmp}' HUELLAS_URL=${url} HUELLAS_STORE_DIR='${run.paths.store}' HUELLAS_TEST_DATA_DIR='${run.paths.dataRoot}' npm run docs -- list`,
      '  Solo peticiones con scripts: nunca abras esta dirección en un navegador real (§18).',
      '',
    ].join('\n')
  );
  s.exited.then((ex) => {
    if (!stopping) {
      process.stderr.write(`[E2E] El servidor de prueba terminó solo (código ${ex.code}, señal ${ex.signal}).\n${s.tail(20)}\n`);
      void finish(1);
    }
  });
  await new Promise(() => {});
}

function cleanupEverything() {
  killAllNow();
  for (const run of OPEN_RUNS) {
    try {
      run.fake?.close();
    } catch {}
    if (!run.h.opts.keep) {
      try {
        fs.rmSync(run.tmp, { recursive: true, force: true });
      } catch {}
    }
  }
}

async function main() {
  let o;
  let scenarios;
  try {
    o = parseArgs(process.argv.slice(2));
    if (o.help) {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    scenarios = selectScenarios(o);
  } catch (err) {
    process.stderr.write(`[E2E] No arranca: ${err.message}\n`);
    return 2;
  }
  if (o.list) {
    const w = Math.max(...SCENARIOS.map((s) => s.name.length)) + 1;
    for (const s of SCENARIOS) {
      const tags = `${s.baseline ? 'línea base' : ''}${s.withDataOnly ? 'con --data' : ''}`.padEnd(12);
      process.stdout.write(`${String(s.n).padStart(2)}  ${s.name.padEnd(w)} ${s.mode.padEnd(8)} ${tags}${s.title}\n`);
    }
    return 0;
  }
  const pre = await preflight(o, scenarios);
  if (pre.problems.length) {
    process.stderr.write(`[E2E] No arranca (comprobaciones previas):\n- ${pre.problems.join('\n- ')}\n`);
    return 2;
  }
  for (const n of pre.notes) process.stdout.write(`[E2E] nota: ${n}\n`);
  // Background priority makes the server slower: its waits get the matching scale unless --timeout-scale says otherwise
  if (o.timeoutScale === null) o.timeoutScale = defaultTimeoutScale(pre.priority);
  const h = {
    opts: o,
    nodeBin: o.node || defaultNode(),
    tsxCli: pre.tsxCli,
    entry: pre.entry,
    sharedTmp: sharedTmpDir(),
    loadSample: () => readLoadSample(o.loadLog),
  };
  process.once('exit', () => killAllNow());
  if (o.serve) return serveMain(h);
  process.stdout.write(
    `[E2E] ${scenarios.length} escenario(s), servidor ${path.relative(ROOT, pre.entry)} con ${h.nodeBin} (${pre.nodeVersion}), puerto ${o.port}${o.data ? `, datos ${o.data}` : ''}; prioridad ${pre.priority}, esperas ×${o.timeoutScale}; espera por carga hasta ${o.loadWaitMin} min\n`
  );
  const onSignal = (sig) => {
    process.stderr.write(`\n[E2E] ${sig}: se detienen los servidores de prueba y se borran sus carpetas.\n`);
    cleanupEverything();
    process.exit(130);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  const results = [];
  let stoppedByLoad = null;
  try {
    for (let i = 0; i < scenarios.length; i++) {
      try {
        results.push(await runScenario(h, scenarios[i], i + 1, scenarios.length));
      } catch (err) {
        if (!(err instanceof LoadTooHighError)) throw err;
        // The Mac stayed loaded: this scenario and the rest are skipped (nothing of them started)
        stoppedByLoad = err;
        for (const sc of scenarios.slice(i)) {
          results.push({ sc, status: 'SKIP', detail: truncate(`carga alta: ${err.reasons.join('; ')}`, 90), notes: [], failures: [], ms: 0, load: { start: err.sample, end: null, waitedMs: 0 } });
        }
        break;
      }
    }
  } catch (err) {
    if (err instanceof RefusedError) {
      cleanupEverything();
      printTable(results);
      process.stderr.write(`[E2E] Cancelado: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  printTable(results);
  if (stoppedByLoad) process.stderr.write(`[E2E] Detenido: ${stoppedByLoad.message}\n`);
  if (results.some((r) => r.status === 'FAIL')) return 1;
  return stoppedByLoad ? 2 : 0;
}

// A unit test imports this file for its helpers (tests/sync/fakeGithub.test.ts) after setting this flag; every other
// load (tsx scripts/test-sync-e2e.mjs, npm run test:e2e) runs the E2E.
if (globalThis.__HUELLAS_E2E_IMPORT_ONLY__ !== true) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[E2E] Error inesperado: ${err?.stack || err}\n`);
      cleanupEverything();
      process.exit(1);
    }
  );
}
