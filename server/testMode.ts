/**
 * Test mode (sync plan P0.1 subset, landed with P1.3a; design §18). A copy of the server can run from a worktree, on
 * a copy of the data, without touching anything real:
 *
 * - `HUELLAS_TEST_MODE=1` refuses to start unless PORT is set and is not 4200, the cwd is a git worktree (`.git` is a
 *   file naming its main checkout), TMPDIR is a folder made for this run (it holds `.huellas-test-tmp`, never the
 *   shared per-user temp dir) and `HUELLAS_STORE_DIR` (plus the optional data dir and faults file) are inside it. The
 *   CLI (scripts/docs.ts) runs the same gate, without PORT.
 * - server.ts turns off every outside effect while it is on (GitHub unless a loopback fake is given, tunnel, ntfy,
 *   iCloud, Chrome, AppleScript…).
 * - The fs hard guard below is the safety net for anything missed: in test mode every write, rename, delete or
 *   mkdir under the iCloud folders, the main checkout (except this worktree), ~/.huellas-runtime, ~/Library/Caches,
 *   the live server's temp dir or the real Application Support store throws instead of happening. The fetch guard
 *   does the same for any request to a host that is not this Mac.
 * - Launcher env (J34): HUELLAS_* and PORT are captured before any .env file is read and put back afterwards, so no
 *   file can switch test mode on, move the store or move the port.
 *
 * Pure module apart from the guard installers and the faults poller; no imports from server.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

export const TEST_MODE_ENV = 'HUELLAS_TEST_MODE';
/** The file that marks a TMPDIR made for one test run (J22); the shared per-user temp dir never holds it. */
export const TEST_TMP_MARKER = '.huellas-test-tmp';
/** The live server's port: test mode never listens on it, and its fetch guard never calls it. */
const REAL_SERVER_PORT = '4200';

export function isTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[TEST_MODE_ENV] === '1';
}

// ── Launcher env (J34) ──

/** Keys only the launcher may set (HUELLAS_* and PORT): never a .env file. */
export function isLauncherEnvKey(key: string): boolean {
  return key === 'PORT' || key.startsWith('HUELLAS_');
}

export interface BootEnv {
  testMode: boolean;
  /** HUELLAS_* and PORT as the launcher gave them; undefined = absent */
  captured: Record<string, string | undefined>;
}

/** Before dotenv.config(): what the launcher set. */
export function captureBootEnv(env: NodeJS.ProcessEnv): BootEnv {
  const captured: Record<string, string | undefined> = {
    HUELLAS_TEST_MODE: undefined,
    HUELLAS_DOC_STORE_MODE: undefined,
    HUELLAS_STORE_DIR: undefined,
    PORT: undefined,
  };
  for (const [key, value] of Object.entries(env)) if (isLauncherEnvKey(key)) captured[key] = value;
  return { testMode: captured[TEST_MODE_ENV] === '1', captured };
}

/** After the .env files: the launcher's HUELLAS_* and PORT values back, and any that a file added deleted. */
export function restoreBootEnv(env: NodeJS.ProcessEnv, boot: BootEnv): void {
  for (const key of Object.keys(env)) {
    if (isLauncherEnvKey(key) && boot.captured[key] === undefined) delete env[key];
  }
  for (const [key, value] of Object.entries(boot.captured)) {
    if (value !== undefined && env[key] !== value) env[key] = value;
  }
}

/**
 * Outside test mode the main checkout always uses the default store root (J34): a HUELLAS_STORE_DIR that points
 * elsewhere is deleted from env, so every reader of the root agrees, and returned for the warning; null otherwise.
 */
export function dropMainCheckoutStoreDir(
  env: NodeJS.ProcessEnv,
  opts: { isMainCheckout: boolean; testMode: boolean; defaultRoot: string }
): string | null {
  if (opts.testMode || !opts.isMainCheckout) return null;
  const raw = String(env.HUELLAS_STORE_DIR || '').trim();
  if (!raw || guardResolve(raw) === guardResolve(opts.defaultRoot)) return null;
  delete env.HUELLAS_STORE_DIR;
  return raw;
}

// ── Values read in test mode only (outside it HUELLAS_DOC_STORE_MODE, HUELLAS_GITHUB_API_BASE and HUELLAS_TEST_* are
// ignored) ──

const DOC_STORE_MODES = ['off', 'compare', 'on'] as const;
export type TestDocStoreMode = (typeof DOC_STORE_MODES)[number];

/** HUELLAS_DOC_STORE_MODE: replaces data/config.json's sync.docStore in test mode; null otherwise. */
export function testDocStoreMode(env: NodeJS.ProcessEnv): TestDocStoreMode | null {
  if (!isTestMode(env)) return null;
  const mode = String(env.HUELLAS_DOC_STORE_MODE || '').trim();
  return (DOC_STORE_MODES as readonly string[]).includes(mode) ? (mode as TestDocStoreMode) : null;
}

/** A whole-number knob (HUELLAS_TEST_PUSH_GAP_MS, HUELLAS_TEST_PUSH_RETRY_MS, HUELLAS_TEST_BALLAST_BYTES) in test mode; null when absent. */
export function testModeNumber(env: NodeJS.ProcessEnv, key: string): number | null {
  if (!isTestMode(env)) return null;
  const v = String(env[key] ?? '').trim();
  return /^\d+$/.test(v) ? Number(v) : null;
}

/** 127.0.0.0/8, localhost and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** An http(s) URL on this Mac (no credentials, query or hash), without its trailing slash; null otherwise. */
function loopbackApiBase(raw: unknown): string | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const u = new URL(text);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!isLoopbackHost(u.hostname) || u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** The fake GitHub's base URL: HUELLAS_GITHUB_API_BASE in test mode when it is a loopback URL; null otherwise. */
export function testGithubApiBase(env: NodeJS.ProcessEnv): string | null {
  return isTestMode(env) ? loopbackApiBase(env.HUELLAS_GITHUB_API_BASE) : null;
}

export interface DataPaths {
  trackedFile: string;
  mirrorFile: string;
  liveFile: string;
  editorStateFile: string;
  configFile: string;
}

/**
 * The five data paths (§18): under HUELLAS_TEST_DATA_DIR in test mode when it is set, so a run never touches the
 * checkout's tracked files; under cwd otherwise (today's paths).
 */
export function testDataPaths(cwd: string, env: NodeJS.ProcessEnv): DataPaths {
  const dataDir = isTestMode(env) ? String(env.HUELLAS_TEST_DATA_DIR || '').trim() : '';
  const root = dataDir ? path.resolve(dataDir) : cwd;
  return {
    trackedFile: path.join(root, 'data', 'documentaries.json'),
    mirrorFile: path.join(root, 'docs', 'data', 'documentaries.json'),
    liveFile: path.join(root, 'data', 'live', 'documentaries.json'),
    editorStateFile: path.join(root, 'data', 'editor-client-state.json'),
    configFile: path.join(root, 'data', 'config.json'),
  };
}

export function isUnder(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface TestModeCheck {
  ok: boolean;
  problems: string[];
}

/** The macOS per-user temp root (`/var/folders/xx/yyyy/T`) that holds the real path `p`, or null. */
function darwinUserTempRoot(p: string): string | null {
  const m = /^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T(?=\/|$)/.exec(p);
  return m ? m[0] : null;
}

export interface TestModeCheckOptions {
  /** false for the CLI (scripts/docs.ts): it never listens, and checks its own HUELLAS_URL. Default true. */
  requirePort?: boolean;
}

/**
 * The conditions a test-mode start must meet (§18, J22). `tmpDir` (this run's temp dir) defaults to env.TMPDIR. The
 * CLI runs the same gate without PORT (`requirePort: false`): it must never act from the main checkout either.
 */
export function checkTestModeEnv(env: NodeJS.ProcessEnv, cwd: string, tmpDir?: string, opts: TestModeCheckOptions = {}): TestModeCheck {
  const problems: string[] = [];
  if (opts.requirePort !== false) {
    // server.ts listens on parseInt(PORT, 10): the port is compared as that number (04200 is 4200), and only its
    // plain decimal spelling is accepted, so this check and the listener always agree.
    const port = String(env.PORT || '').trim();
    const portNumber = /^\d{1,5}$/.test(port) ? Number(port) : NaN;
    if (!port) problems.push('falta PORT (el modo de prueba nunca usa el puerto por defecto)');
    else if (portNumber === Number(REAL_SERVER_PORT)) problems.push(`PORT=${port} es el servidor real (puerto ${REAL_SERVER_PORT})`);
    else if (!(portNumber >= 1 && portNumber <= 65535) || String(portNumber) !== port) problems.push(`PORT=${port} no es un puerto válido`);
  }
  let gitIsFile = false;
  try {
    gitIsFile = fs.statSync(path.join(cwd, '.git')).isFile();
  } catch {}
  if (!gitIsFile) problems.push('la carpeta no es un worktree (.git debe ser un archivo, nunca la carpeta principal)');
  // The fs guard protects the main checkout it finds through the worktree's .git file: one it cannot find, it could
  // not protect.
  else if (!mainCheckoutOf(cwd))
    problems.push('no se encontró la carpeta principal de este worktree (su archivo .git no dice gitdir: <principal>/.git/worktrees/<nombre>)');
  // TMPDIR: a folder made for this run, with the marker file, never the live server's per-user temp dir (J22: a
  // load-time sweep there would destroy a running bake)
  const tmpRaw = String(tmpDir ?? env.TMPDIR ?? '').trim();
  const tmp = tmpRaw ? guardResolve(tmpRaw) : '';
  if (!tmp) {
    problems.push(`falta TMPDIR (una carpeta creada para esta prueba, con el archivo ${TEST_TMP_MARKER})`);
  } else {
    if (!fs.existsSync(path.join(tmp, TEST_TMP_MARKER)))
      problems.push(`TMPDIR no tiene el archivo ${TEST_TMP_MARKER}: debe ser una carpeta creada para esta prueba`);
    const shared = String(env.HUELLAS_TEST_SHARED_TMPDIR || '').trim();
    if ((shared && guardResolve(shared) === tmp) || darwinUserTempRoot(tmp) === tmp)
      problems.push('TMPDIR es la carpeta temporal compartida del servidor real: usa una carpeta creada para esta prueba');
  }
  const storeDir = String(env.HUELLAS_STORE_DIR || '').trim();
  if (!storeDir) problems.push('falta HUELLAS_STORE_DIR (una carpeta dentro de TMPDIR)');
  else if (tmp && !isUnder(guardResolve(storeDir), tmp)) problems.push('HUELLAS_STORE_DIR debe estar dentro de TMPDIR');
  for (const key of ['HUELLAS_TEST_DATA_DIR', 'HUELLAS_TEST_FAULTS_FILE']) {
    const value = String(env[key] || '').trim();
    if (value && tmp && !isUnder(guardResolve(value), tmp)) problems.push(`${key} debe estar dentro de TMPDIR`);
  }
  const apiBase = String(env.HUELLAS_GITHUB_API_BASE || '').trim();
  if (apiBase && !loopbackApiBase(apiBase))
    problems.push('HUELLAS_GITHUB_API_BASE debe ser una dirección http de esta Mac (127.0.0.1, localhost o [::1])');
  const mode = String(env.HUELLAS_DOC_STORE_MODE || '').trim();
  if (mode && !(DOC_STORE_MODES as readonly string[]).includes(mode))
    problems.push(`HUELLAS_DOC_STORE_MODE=${mode}: debe ser off, compare u on`);
  for (const key of ['HUELLAS_TEST_PUSH_GAP_MS', 'HUELLAS_TEST_PUSH_RETRY_MS', 'HUELLAS_TEST_BALLAST_BYTES']) {
    const value = String(env[key] ?? '').trim();
    if (value && !/^\d+$/.test(value)) problems.push(`${key}=${value}: debe ser un número entero`);
  }
  return { ok: problems.length === 0, problems };
}

/** The main checkout of a worktree, from its `.git` file ("gitdir: <main>/.git/worktrees/<name>"). */
export function mainCheckoutOf(worktree: string): string | null {
  try {
    const text = fs.readFileSync(path.join(worktree, '.git'), 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m) return null;
    const gitdir = path.resolve(worktree, m[1].trim());
    const idx = gitdir.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
    return idx >= 0 ? gitdir.slice(0, idx) : null;
  } catch {
    return null;
  }
}

export interface GuardRoots {
  /** writes under these throw ... */
  protectedRoots: string[];
  /** ... unless they are also under one of these (this worktree, the run's TMPDIR, the temp store and data dirs) */
  allowedRoots: string[];
}

export function defaultGuardRoots(cwd: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): GuardRoots {
  const tmp = String(env.TMPDIR || '').trim() || os.tmpdir();
  const protectedRoots = [
    path.join(home, 'Library', 'Mobile Documents'),
    path.join(home, '.huellas-runtime'),
    path.join(home, 'Library', 'Application Support', 'HuellasMaster'),
    path.join(home, 'Library', 'LaunchAgents'),
    path.join(home, 'Library', 'Caches'),
  ];
  // The live server's temp dir (a running bake keeps its pieces there, J22): HUELLAS_TEST_SHARED_TMPDIR, else the
  // macOS per-user temp root above this run's TMPDIR. This run's TMPDIR, deeper, stays writable.
  const shared = String(env.HUELLAS_TEST_SHARED_TMPDIR || '').trim();
  if (shared) protectedRoots.push(shared);
  else {
    const tmpReal = guardResolve(tmp);
    const sharedRoot = darwinUserTempRoot(tmpReal);
    if (sharedRoot && sharedRoot !== tmpReal) protectedRoots.push(sharedRoot);
  }
  const main = mainCheckoutOf(cwd);
  if (main) protectedRoots.push(main);
  const allowedRoots = [cwd, tmp];
  for (const key of ['HUELLAS_STORE_DIR', 'HUELLAS_TEST_DATA_DIR']) {
    const value = String(env[key] || '').trim();
    if (value) allowedRoots.push(value);
  }
  return {
    protectedRoots: protectedRoots.map(guardResolve),
    allowedRoots: allowedRoots.map(guardResolve),
  };
}

export class TestGuardError extends Error {
  code = 'EHUELLASTESTGUARD';
  constructor(op: string, target: string, message?: string) {
    super(message || `[TestMode] escritura bloqueada (${op}): ${target} está fuera de la copia de prueba`);
    this.name = 'TestGuardError';
  }
}

function targetPath(p: unknown): string | null {
  if (typeof p === 'string') return p;
  if (Buffer.isBuffer(p)) return p.toString('utf8');
  if (p instanceof URL) return p.protocol === 'file:' ? decodeURIComponent(p.pathname) : null;
  return null;
}

/** Resolves a path for the guard: the deepest existing ancestor is realpath'ed (symlinks, /private/var on macOS). */
function guardResolve(p: string): string {
  const abs = path.resolve(p);
  let dir = abs;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync(dir), ...tail.reverse());
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      tail.push(path.basename(dir));
      dir = parent;
    }
  }
  return abs;
}

/**
 * The most specific root decides: a path is blocked when the deepest root containing it is a protected one. So this
 * worktree (allowed) inside the main checkout (protected) is writable, and the rest of the main checkout is not.
 */
export function isBlocked(p: unknown, roots: GuardRoots): boolean {
  const raw = targetPath(p);
  if (raw === null) return false;
  const resolved = guardResolve(raw);
  let best = -1;
  let blocked = false;
  for (const r of roots.protectedRoots) {
    if (isUnder(resolved, r) && r.length > best) {
      best = r.length;
      blocked = true;
    }
  }
  if (!blocked) return false;
  for (const a of roots.allowedRoots) {
    if (isUnder(resolved, a) && a.length > best) {
      best = a.length;
      blocked = false;
    }
  }
  return blocked;
}

const WRITE_FLAG_RE = /[wa+]/;
function isWriteFlag(flags: unknown): boolean {
  if (typeof flags === 'string') return WRITE_FLAG_RE.test(flags);
  if (typeof flags === 'number') {
    const c = fs.constants;
    return (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)) !== 0;
  }
  return false;
}

/** Method name → which arguments are paths written to (indexes), and an optional flag check. */
const SYNC_AND_CALLBACK: Array<[string, number[]]> = [
  ['writeFile', [0]],
  ['appendFile', [0]],
  ['rename', [0, 1]],
  ['mkdir', [0]],
  ['mkdtemp', [0]],
  ['unlink', [0]],
  ['rm', [0]],
  ['rmdir', [0]],
  ['copyFile', [1]],
  ['cp', [1]],
  ['symlink', [1]],
  ['link', [1]],
  ['truncate', [0]],
  ['utimes', [0]],
  ['chmod', [0]],
];

/**
 * Patches node:fs (sync, callback and promise forms) so writes under the protected roots throw. Returns a function
 * that restores the originals (tests). Only for test mode. `log` gets one line per refusal, so a refusal that the
 * caller catches and ignores still shows in the server log (the E2E looks for «TestGuardError»).
 */
export function installFsHardGuard(roots: GuardRoots, log?: (m: string) => void): () => void {
  const restores: Array<() => void> = [];
  let logging = false;
  const refuse = (op: string, target: unknown): never => {
    const err = new TestGuardError(op, String(targetPath(target)));
    if (log && !logging) {
      logging = true;
      try {
        log(`${err.name}: ${err.message}`);
      } catch {
      } finally {
        logging = false;
      }
    }
    throw err;
  };
  const patch = (obj: any, name: string, check: (args: any[]) => void) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    const wrapped = function (this: unknown, ...args: any[]) {
      check(args);
      return orig.apply(this, args);
    };
    obj[name] = wrapped;
    restores.push(() => {
      obj[name] = orig;
    });
  };
  const pathCheck = (op: string, idx: number[]) => (args: any[]) => {
    for (const i of idx) if (isBlocked(args[i], roots)) refuse(op, args[i]);
  };
  for (const [name, idx] of SYNC_AND_CALLBACK) {
    patch(fs, `${name}Sync`, pathCheck(`${name}Sync`, idx));
    patch(fs, name, pathCheck(name, idx));
    patch(fs.promises, name, pathCheck(`promises.${name}`, idx));
  }
  const openCheck = (op: string) => (args: any[]) => {
    if (isWriteFlag(args[1]) && isBlocked(args[0], roots)) refuse(op, args[0]);
  };
  patch(fs, 'openSync', openCheck('openSync'));
  patch(fs, 'open', openCheck('open'));
  patch(fs.promises, 'open', openCheck('promises.open'));
  patch(fs, 'createWriteStream', (args: any[]) => {
    if (isBlocked(args[0], roots)) refuse('createWriteStream', args[0]);
  });
  try {
    syncBuiltinESMExports();
  } catch {}
  return () => {
    for (const r of restores.reverse()) r();
    try {
      syncBuiltinESMExports();
    } catch {}
  };
}

// ── Fetch guard (§18) ──

/** The origin a guarded fetch refuses (any host that is not this Mac, and the live server's port), or null. */
export function blockedFetchTarget(input: unknown): string | null {
  let url: URL;
  try {
    if (typeof input === 'string') url = new URL(input);
    else if (input instanceof URL) url = input;
    else if (input && typeof (input as { url?: unknown }).url === 'string') url = new URL((input as { url: string }).url);
    else return null;
  } catch {
    return null; // not an absolute URL: fetch rejects it by itself
  }
  if (!/^(?:https?|wss?):$/.test(url.protocol)) return null; // data:, blob:
  if (!isLoopbackHost(url.hostname) || url.port === REAL_SERVER_PORT) return url.origin;
  return null;
}

/**
 * Test mode: `globalThis.fetch` to a host that is not this Mac (ntfy, Instagram, YouTube, ElevenLabs, Render, Gemini,
 * the real GitHub) or to the live server's port rejects with a TestGuardError, logged once per call. gRPC/SDK
 * transports are not covered. Returns a function that restores the original (tests).
 */
export function installFetchGuard(log: (m: string) => void = (m) => console.error(m)): () => void {
  const g = globalThis as { fetch?: (...args: any[]) => Promise<any> };
  const original = g.fetch;
  if (typeof original !== 'function') return () => {};
  const guarded = function (this: unknown, input: unknown, init?: unknown) {
    const target = blockedFetchTarget(input);
    if (target) {
      const err = new TestGuardError(
        'fetch',
        target,
        `[TestMode] red bloqueada (fetch): ${target} está fuera de la copia de prueba`
      );
      try {
        log(`${err.name}: ${err.message}`);
      } catch {}
      return Promise.reject(err);
    }
    return original.call(this, input, init);
  };
  g.fetch = guarded;
  return () => {
    if (g.fetch === guarded) g.fetch = original;
  };
}

// ── Disk faults for the store (HUELLAS_TEST_FAULTS_FILE, §18) ──

export interface FsFaults {
  enospc: string[];
  eio: string[];
}

/** null = not JSON (a half-written file: read again next time); an empty text clears the faults. */
function parseFaults(text: string): FsFaults | null {
  if (!text.trim()) return { enospc: [], eio: [] };
  try {
    const parsed = JSON.parse(text);
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && !!s.trim()) : []);
    return { enospc: list(parsed?.enospc), eio: list(parsed?.eio) };
  } catch {
    return null;
  }
}

/**
 * Reads `file` at start and then every `intervalMs`; `apply` runs when its content changes. A missing or empty file
 * clears the faults. Returns the stop function. server.ts maps the faults to setFsFaultInjector (faultInjectorFor).
 */
export function startFaultsPoller(file: string, apply: (faults: FsFaults) => void, intervalMs = 250): () => void {
  let applied: string | null = null;
  const poll = () => {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {}
    if (text === applied) return;
    const faults = parseFaults(text);
    if (!faults) return;
    applied = text;
    try {
      apply(faults);
    } catch {}
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/**
 * The store's fault injector (docStore/fsx.ts setFsFaultInjector) for these faults: a store write under a listed path
 * prefix throws ENOSPC (or EIO); null when nothing is listed.
 */
export function faultInjectorFor(faults: FsFaults): ((op: string, filePath: string) => void) | null {
  const prefixes = (list: string[]) => list.map((p) => ({ raw: path.resolve(p), real: guardResolve(p) }));
  const enospc = prefixes(faults.enospc);
  const eio = prefixes(faults.eio);
  if (!enospc.length && !eio.length) return null;
  return (op, filePath) => {
    const raw = path.resolve(filePath);
    let real: string | null = null;
    const hit = (list: Array<{ raw: string; real: string }>) =>
      list.some((p) => raw.startsWith(p.raw)) || list.some((p) => (real ??= guardResolve(filePath)).startsWith(p.real));
    if (hit(enospc)) throw errnoError('ENOSPC', `ENOSPC: no space left on device, ${op} '${filePath}'`);
    if (hit(eio)) throw errnoError('EIO', `EIO: i/o error, ${op} '${filePath}'`);
  };
}
