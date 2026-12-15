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
 * bytes (normalized: timestamps, generated ids, temp paths); --baseline-in <dir> compares a later run with it.
 *
 *   tsx scripts/test-sync-e2e.mjs [--data <file>] [--only a,b] [--keep] [--node <path>] [--port <n>]
 *                                 [--baseline-out <dir>] [--baseline-in <dir>] [--timeout-scale <x>] [--list]
 *   tsx scripts/test-sync-e2e.mjs --serve [--mode off|compare|on] [--data <file>] [--port <n>]
 *
 * --serve (§20 rehearsal) leaves one test server with the fake GitHub running for the scripted rehearsal steps and
 * prints its addresses; Ctrl-C stops it with SIGTERM and cleans up. It refuses to start, like the scenarios, while
 * port 4300 answers or a Smooth Slow Motion bake runs (J22); other ffmpeg jobs only get a note (the copy runs
 * under nice 15).
 *
 * Exit codes: 0 every scenario passed, 1 a scenario failed, 2 refused to start.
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
const BALLAST_BYTES = 1024 * 1024;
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

// ── options ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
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
    timeoutScale: 1,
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
    else if (a === '--server-entry') o.serverEntry = next();
    else if (a === '--serve') o.serve = true;
    else if (a === '--mode') o.mode = next();
    else if (a === '--list') o.list = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new RefusedError(`opción desconocida: ${a} (usa --help)`);
  }
  if (!Number.isInteger(o.port) || o.port < 1024 || o.port > 65535) throw new RefusedError('--port debe ser un puerto entre 1024 y 65535');
  if (o.port === REAL_SERVER_PORT) throw new RefusedError('el puerto 4200 es el del servidor real: el E2E nunca lo usa');
  if (!(o.timeoutScale > 0)) throw new RefusedError('--timeout-scale debe ser un número positivo');
  if (!['off', 'compare', 'on'].includes(o.mode)) throw new RefusedError('--mode debe ser off, compare u on');
  return o;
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
  --timeout-scale <x>     multiplica las esperas (Mac muy cargada)
  --list                  lista los escenarios
  --serve [--mode m]      ensayo (§20): enciende el servidor de prueba (on por defecto) con el GitHub falso y espera;
                          Ctrl-C lo para con SIGTERM, como launchd. Nunca lo abras en un navegador real.
Salida: 0 todo bien, 1 falló un escenario, 2 no arrancó (comprobaciones previas).`;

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
 * only slowed: the copy runs under nice 15 (see Server.start).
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

const NICE_BIN = '/usr/bin/nice';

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
  // only get a note: the copy runs under nice 15. --server-entry with a stub only tests this script's own machinery.
  const notes = [];
  const ff = ffmpegProcesses();
  if (path.basename(entry) === 'server.ts') {
    const bakes = ff.list.filter((p) => p.bake);
    if (ff.unknown) problems.push('no se pudo leer la lista de procesos (ps): no se sabe si hay una cámara lenta suavizada en marcha (J22)');
    else if (bakes.length) {
      problems.push(`hay una cámara lenta suavizada en marcha (pid ${bakes.map((p) => p.pid).join(', ')}): espera a que termine (J22)`);
    } else if (ff.list.length) {
      notes.push(`${ff.list.length} ffmpeg en marcha (exportaciones o voces, pid ${ff.list.map((p) => p.pid).join(', ')}): el servidor de prueba corre con prioridad baja (nice 15)`);
    }
  }
  if (o.data) {
    const list = readJson(o.data);
    if (!Array.isArray(list) || list.length === 0) problems.push(`--data ${o.data}: no es una lista de documentales`);
  }
  if (o.baselineIn && !exists(o.baselineIn)) problems.push(`--baseline-in ${o.baselineIn}: no existe`);
  if (!scenarios.length) problems.push('ningún escenario elegido');
  if (gitStatus() === null) problems.push('git status no funciona en el worktree');
  return { problems, notes, nodeBin, nodeVersion: String(nv.stdout || '').trim(), tsxCli, entry };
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
    // Low priority (nice 15, inherited by tsx's child): the owner's exports and voice jobs keep the CPU (J22).
    const argv = [this.run.h.nodeBin, this.run.h.tsxCli, this.run.h.entry];
    const [cmd, ...args] = exists(NICE_BIN) ? [NICE_BIN, '-n', '15', ...argv] : argv;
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

    // ── config, faults ──
    writeConfig(sync) {
      config = { ...sync };
      writeAtomic(paths.config, `${JSON.stringify({ sync: config }, null, 2)}\n`);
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
        const child = spawn(h.nodeBin, [h.tsxCli, entry, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** §19.5 R101 (J6): an unavailable doc keeps its last good bytes (GET, PUT, the push) and does not stop the sync. */
async function scUnavailable(ctx) {
  const { ids, fake } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.c, { title: 'Escritura antes de dañar A' });
  await ctx.waitPushIdle();
  await ctx.stop();
  corruptDoc(ctx, ids.a);
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.outcome, 'on', 'outcome');
  ctx.expect(JSON.stringify(st.docStore?.unavailable || st.docStore?.bootReport?.unavailable || []).includes(ids.a), `${ids.a} no figura como no disponible en /api/status`);
  const one = await ctx.getDoc(ids.a);
  ctx.expectEq(one.status, 200, 'GET del documental no disponible');
  ctx.expectEq(String(one.headers['x-doc-unavailable'] || ''), '1', 'cabecera X-Doc-Unavailable');
  ctx.expectEq(one.json?.title, 'E2E Documental A', 'GET devuelve los últimos bytes buenos');
  const put = await ctx.putDoc(ids.a, { title: 'No debe guardarse' });
  ctx.expect(put.status === 200 && put.json?._notSaved === true, `PUT al documental no disponible: ${put.status} ${truncate(put.text)}`);
  await ctx.waitTickSettled();
  ctx.pagesEdit(ids.b, { topic: 'Pages edita otro documental' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.b)).json?.topic === 'Pages edita otro documental', { what: 'que el servidor traiga el cambio de Pages pese al documental no disponible' });
  const prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'El servidor sigue subiendo' });
  const pushed = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'El servidor sigue subiendo'));
  const a = pushed.find((d) => d?.id === ids.a);
  ctx.expectEq(a?.title, 'E2E Documental A', 'el push lleva la copia de main o los últimos bytes buenos del documental no disponible');
  ctx.expectEq(pushed.find((d) => d?.id === ids.b)?.topic, 'Pages edita otro documental', 'el push conserva el cambio de Pages');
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

/** §19.7 pause (J10, J13, J15, J18). */
async function scPause(ctx) {
  const { ids, paths } = ctx;
  const gem = ctx.run.sc.fixture.remoteGemini;
  const ren = ctx.run.sc.fixture.remoteRename;
  const processedFile = path.join(paths.docStore, 'processed-commands.json');
  const renameDoc = ctx.fixture.byId.get(ids.rename);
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
  // Unpause: the delete is journaled, the next PUT commits, the Gemini order runs.
  ctx.writeConfig({ docStore: 'on', storeWrites: 'on', githubPush: true });
  await sleep(300);
  await ctx.status();
  await ctx.waitFor(() => ctx.hasDeleteJournaled(ids.c), { timeoutMs: 15000, what: 'el borrado anotado en el diario al quitar la pausa' });
  await ctx.putOk(ids.a, { title: 'Cambio tras la pausa' });
  await ctx.waitFor(async () => (await ctx.getDoc(ids.gemini)).json?.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID === gem, { what: 'que la orden de Gemini se procese al quitar la pausa' });
  await ctx.waitPushIdle();
  await ctx.stop();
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

/** §19.9 an external edit of data/live is quarantined in foreign/ within 12 s and the projection rewritten. */
async function scExternalEdit(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitFor(() => exists(paths.live), { timeoutMs: 15000, what: 'data/live' });
  await sleep(ctx.T(2500));
  const before = ctx.foreignFiles().length;
  const list = ctx.liveList();
  const a = list.find((d) => d?.id === ids.a);
  a.title = 'Edición externa que no debe entrar';
  const t0 = Date.now();
  fs.writeFileSync(paths.live, JSON.stringify(list, null, 2));
  await ctx.waitFor(() => ctx.foreignFiles().length > before && !(readText(paths.live) || '').includes('Edición externa que no debe entrar'), {
    timeoutMs: 15000,
    intervalMs: 250,
    what: 'la copia en foreign/ y data/live reescrito',
  });
  const took = Date.now() - t0;
  ctx.say(`cuarentena en ${fmtSec(took)}`);
  ctx.expect(took <= ctx.T(12000) + 1000, `la cuarentena tardó ${fmtSec(took)} (más de 12 s)`);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'E2E Documental A', 'el documental no cambió');
  await ctx.stop();
}

/**
 * §19.10 SIGTERM to the tsx parent: the shutdown flush writes what the debounced writes had not (data/live and the
 * doc's checkpoint) and logs it, OWNER.json is released; restart → projection ok, revs kept. What the restart shows
 * holds with or without the flush (the boot replays the journal and accepts the old data/live as a ring entry), so
 * the flush is checked on disk before the restart.
 */
async function scSigterm(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.a, { title: 'Antes de apagar' });
  // Stopped at once (no request in between): the projection (1 s) and checkpoint (2 s) debounces have not run, so
  // only the shutdown flush can put the change into data/live and the doc's checkpoint.
  const checkpointFile = path.join(paths.docStore, 'docs', `${enc(ids.a)}.json`);
  const liveHasEdit = () => (readText(paths.live) || '').includes('Antes de apagar');
  const liveBefore = liveHasEdit();
  const checkpointBefore = readJson(checkpointFile)?.rev;
  const logBefore = ctx.server.log.length;
  const s = ctx.server;
  await ctx.stop();
  await Promise.race([s.closed, sleep(5000)]);
  // The revs the store had at the stop: each doc's newest journal line (the journal is written before every answer;
  // post-boot commits such as a GitHub merge can move other docs' revs while the server runs).
  const revs = {};
  for (const id of [ids.a, ids.b, ids.c]) revs[id] = Math.max(0, ...ctx.journalLines(id).map((l) => Number(l?.rev) || 0));
  ctx.expect(revs[ids.a] > 0, 'el diario no tiene la línea del PUT');
  ctx.say(`antes de SIGTERM: data/live ${liveBefore ? 'ya tenía' : 'sin'} el cambio, checkpoint rev ${checkpointBefore} (rev del PUT ${revs[ids.a]})`);
  const shutdownLog = s.log.slice(logBefore);
  ctx.expect(/\[DocStore\] guardado al apagar \(código/.test(shutdownLog), 'falta la línea «[DocStore] guardado al apagar» en el registro');
  ctx.expect(!/guardado al apagar falló/.test(shutdownLog), `el guardado al apagar falló:\n${truncate(shutdownLog.slice(-600), 600)}`);
  if (liveBefore) ctx.note('data/live ya tenía el cambio antes de SIGTERM (el guardado diferido ganó): no se distingue del guardado al apagar');
  else ctx.expect(liveHasEdit(), 'el guardado al apagar no escribió data/live (sigue sin el cambio)');
  if (checkpointBefore === revs[ids.a]) ctx.note('el checkpoint ya tenía el rev nuevo antes de SIGTERM: no se distingue del guardado al apagar');
  else ctx.expectEq(readJson(checkpointFile)?.rev, revs[ids.a], 'rev del checkpoint del documental tras el guardado al apagar');
  ctx.expect(!exists(path.join(paths.docStore, 'OWNER.json')), 'OWNER.json no se liberó al apagar');
  const st = await ctx.start({ mode: 'on' });
  ctx.expectEq(st.docStore?.bootReport?.projection, 'ok', 'bootReport.projection tras SIGTERM');
  for (const [id, rev] of Object.entries(revs)) ctx.expectEq(await ctx.revOf(id), rev, `rev de ${id} tras reiniciar`);
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.title, 'Antes de apagar', 'el cambio sigue tras reiniciar');
  await ctx.stop();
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
  ctx.expect(exported !== null && exported === readText(mirror), 'export-live: --target y --mirror no tienen los mismos bytes');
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

/** What a P1.2 boot leaves on disk (the rehearsal cannot run pre-P1.3 code, §20). */
function simulateP12Boot(ctx, { shadowLine = true, trackedEdit = null, ownerFile = false } = {}) {
  const { paths } = ctx;
  if (shadowLine) {
    const now = new Date();
    const day = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    const file = path.join(paths.docStore, 'shadow', `compare-${day}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: now.toISOString(), event: 'boot', docs: ctx.fixture.docs.length })}\n`);
  }
  if (trackedEdit) {
    // P1.2 knows no data/live: it reads the tracked file and writes both tracked files with a new blob.
    const tracked = readJson(paths.tracked);
    const list = Array.isArray(tracked) ? tracked : ctx.liveList() || clone(ctx.fixture.docs);
    trackedEdit(list);
    const text = JSON.stringify(list, null, 2);
    fs.writeFileSync(paths.tracked, text);
    fs.writeFileSync(paths.mirror, text);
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
  simulateP12Boot(ctx, {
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
  simulateP12Boot(ctx, { shadowLine: false, ownerFile: true });
  const st3 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st3.docStore?.outcome, 'legacy-reverted', 'outcome con un OWNER.json de P1.2 (sin codePhase)');
  await ctx.stop();
}

/**
 * §20 step 5, the J8 drill in order: an on period, export-live over the tracked files, the retire step, what a P1.2
 * boot leaves (shadow boot line, OWNER.json without codePhase, a legacy write of both tracked files), then a P1.3
 * boot that must be a real first boot from those files.
 */
async function scCodeRevertDrill(ctx) {
  const { ids, paths } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.putOk(ids.a, { title: 'Editado antes de revertir' });
  await ctx.waitPushIdle();
  await ctx.stop();
  await ctx.cliOk(['export-live', '--store-dir', paths.store, '--port', String(ctx.run.h.opts.port), '--live', paths.live, '--target', paths.tracked, '--mirror', paths.mirror]);
  ctx.expect(readText(paths.tracked) === readText(paths.mirror), 'export-live no dejó los mismos bytes en los dos archivos del repositorio');
  ctx.expect((readText(paths.tracked) || '').includes('Editado antes de revertir'), 'export-live no llevó el estado del almacén al archivo del repositorio');
  retireStore(ctx);
  await sleep(1100);
  simulateP12Boot(ctx, {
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
  // Again without the retire step: it must end in legacy-reverted
  await ctx.putOk(ids.c, { title: 'Segundo periodo en on' });
  await ctx.waitPushIdle();
  await ctx.stop();
  await sleep(1100);
  simulateP12Boot(ctx, {
    shadowLine: true,
    ownerFile: true,
    trackedEdit: (list) => {
      const c = list.find((d) => d?.id === ids.c);
      if (c) c.topic = 'P1.2 sin retirar el almacén';
    },
  });
  const st2 = await ctx.start({ mode: 'on' });
  ctx.expectEq(st2.docStore?.outcome, 'legacy-reverted', 'outcome de P1.3 tras un arranque de P1.2 sin retirar el almacén');
  ctx.expect(JSON.stringify(st2.docStore?.alerts || []).includes('code-reverted'), 'falta la alerta code-reverted');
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

/** §19.16 I6 (J14): an agent clears publishTitle; the Mac's own head is never merged back into it. */
async function scI6(ctx) {
  const { ids, fake } = ctx;
  await ctx.start({ mode: 'on' });
  await ctx.waitTickSettled();
  let prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'El servidor sube primero' });
  await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'El servidor sube primero'), 'el primer push propio del servidor');
  await ctx.waitPushIdle();
  prev = fake.headCommit();
  await ctx.putOk(ids.a, { publishTitle: '' }, { ua: 'agent' });
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.publishTitle, '', 'el agente vació publishTitle');
  await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.a && d.publishTitle === ''), 'el push con publishTitle vacío (la cabeza era propia)');
  await ctx.waitPushIdle();
  prev = fake.headCommit();
  await ctx.putOk(ids.c, { title: 'Segundo push del servidor' });
  const pushed = await ctx.waitMacPush(prev, (list) => list.some((d) => d?.id === ids.c && d.title === 'Segundo push del servidor'), 'el segundo push');
  ctx.expectEq(pushed.find((d) => d?.id === ids.a)?.publishTitle, '', 'el siguiente push no vuelve a llenar publishTitle');
  await sleep(ctx.T(10000));
  ctx.expectEq((await ctx.getDoc(ids.a)).json?.publishTitle, '', 'traer GitHub no vuelve a llenar publishTitle');
  ctx.expectEq(ctx.headDoc(ids.a)?.publishTitle, '', 'GitHub sigue con publishTitle vacío');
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

const SCENARIOS = [
  { n: 1, name: 'smoke-legacy', mode: 'legacy', baseline: true, title: 'humo en legacy', run: (c) => scSmoke(c, 'off') },
  { n: 1, name: 'smoke-compare', mode: 'compare', baseline: true, title: 'humo en compare', run: (c) => scSmoke(c, 'compare') },
  { n: 1, name: 'smoke-on', mode: 'on', title: 'humo en on', run: (c) => scSmoke(c, 'on') },
  { n: 2, name: 'first-boot', mode: 'on', title: 'primer arranque y R50', run: scFirstBoot },
  { n: 3, name: 'r0d', mode: 'on', title: 'R0d: dos pushes de Pages', run: (c) => scR0d(c, 'on') },
  { n: 3, name: 'r0d-legacy', mode: 'legacy', baseline: true, title: 'R0d en legacy', run: (c) => scR0d(c, 'off') },
  { n: 4, name: 'casing', mode: 'on', title: 'R100: «use nano banana 3»', run: scCasing },
  { n: 5, name: 'unavailable', mode: 'on', title: 'R101: documental no disponible', run: scUnavailable },
  { n: 6, name: 'rollback', mode: 'on/off', title: 'R99: off tras on y vuelta', run: scRollback },
  { n: 7, name: 'pause', mode: 'on', title: 'pausa de escrituras', run: scPause, fixture: { remoteGemini: 'e2e-gemini-pausa', remoteRename: 'e2e-renombrar-pausa' } },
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
  { n: 16, name: 'i6', mode: 'on', title: 'I6: la cabeza propia no se mezcla', run: scI6 },
  { n: 17, name: 'revert-detector', mode: 'on', title: 'detector de vueltas atrás', run: scRevertDetector },
  // §20 step 6: meaningful on a real copy only, so it runs by default only with --data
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

function inventory(dir, run) {
  const norm = run.norm;
  return [...new Set(listFiles(dir).map((f) => norm(f).replace(/\d{6,}/g, '#')))].sort();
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

function compareBaseline(expected, got) {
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
  for (const k of ['datos', 'almacen']) {
    const a = new Set(expected.inventory?.[k] || []);
    const b = new Set(got.inventory?.[k] || []);
    const extra = [...b].filter((x) => !a.has(x));
    const gone = [...a].filter((x) => !b.has(x));
    if (extra.length) warnings.push(`${k}: archivos nuevos ${extra.slice(0, 12).join(', ')}`);
    if (gone.length) warnings.push(`${k}: archivos que ya no aparecen ${gone.slice(0, 12).join(', ')}`);
  }
  return { failures, warnings };
}

async function runScenario(h, sc, index, total) {
  const t0 = Date.now();
  const result = { sc, status: 'PASS', detail: '', notes: [], failures: [], logTail: '', tmp: '' };
  process.stdout.write(`\n[E2E] ▶ ${index}/${total} ${sc.name} (${sc.mode}): ${sc.title}\n`);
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
  result.detail = result.failures.length ? truncate(result.failures[0].split('\n')[0], 90) : result.notes.length ? truncate(result.notes[0], 90) : '';
  process.stdout.write(`[E2E] ${result.status === 'PASS' ? 'PASA' : 'FALLA'} ${sc.name} (${fmtSec(result.ms)})\n`);
  return result;
}

function printTable(results) {
  const rows = results.map((r, i) => [
    String(i + 1),
    String(r.sc.n),
    r.sc.name,
    r.sc.mode,
    r.status === 'PASS' ? 'PASA / PASS' : r.status === 'FAIL' ? 'FALLA / FAIL' : 'OMITIDO / SKIPPED',
    fmtSec(r.ms || 0),
    r.detail,
  ]);
  const head = ['#', '§19', 'Escenario / Scenario', 'Modo / Mode', 'Resultado / Result', 'Tiempo / Time', 'Detalle / Detail'];
  const widths = head.map((hd, i) => Math.max(hd.length, ...rows.map((r) => r[i].length)));
  widths[6] = Math.min(widths[6], 90);
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  const out = ['', 'Resultados del E2E / E2E results', line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)];
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const skip = results.length - pass - fail;
  out.push('', `Total: ${pass} pasan, ${fail} fallan, ${skip} omitidos / ${pass} passed, ${fail} failed, ${skip} skipped`);
  process.stdout.write(`${out.join('\n')}\n`);
  for (const r of results) {
    if (!r.failures.length && !r.notes.length) continue;
    process.stdout.write(`\n── ${r.sc.name} ──\n`);
    for (const f of r.failures) process.stdout.write(`  FALLA: ${f}\n`);
    for (const n of r.notes) process.stdout.write(`  nota: ${n}\n`);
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
  const h = { opts: o, nodeBin: o.node || defaultNode(), tsxCli: pre.tsxCli, entry: pre.entry, sharedTmp: sharedTmpDir() };
  process.once('exit', () => killAllNow());
  if (o.serve) return serveMain(h);
  process.stdout.write(
    `[E2E] ${scenarios.length} escenario(s), servidor ${path.relative(ROOT, pre.entry)} con ${h.nodeBin} (${pre.nodeVersion}), puerto ${o.port}${o.data ? `, datos ${o.data}` : ''}\n`
  );
  const onSignal = (sig) => {
    process.stderr.write(`\n[E2E] ${sig}: se detienen los servidores de prueba y se borran sus carpetas.\n`);
    cleanupEverything();
    process.exit(130);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  const results = [];
  try {
    for (let i = 0; i < scenarios.length; i++) results.push(await runScenario(h, scenarios[i], i + 1, scenarios.length));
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
  return results.every((r) => r.status === 'PASS') ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`[E2E] Error inesperado: ${err?.stack || err}\n`);
    cleanupEverything();
    process.exit(1);
  }
);
