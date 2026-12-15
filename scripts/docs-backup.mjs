#!/usr/bin/env node
// Named backup of the documentaries: npm run docs:backup -- <label>
// Asks the running server (POST /api/docs/backup). When the server is down, copies the live file of the MAIN
// checkout (found through git, even when run from a worktree) into the same backup folder
// (~/Library/Application Support/HuellasMaster/doc-backups/), with its sha256 in a sidecar file.
// Which file is live (P1.3, J5): data/live/documentaries.json once the store has been on (doc-store/meta.json or
// meta.json.bak exists), else the tracked data/documentaries.json. When both exist and the tracked file is newer than
// data/live (a reverted code wrote it), the tracked file is copied too (label suffix -archivo-repo).
// `npm run docs -- backup` (scripts/docs.ts) imports directBackupCopy; the CLI below runs only when this file is
// the script node started. In test mode (HUELLAS_TEST_MODE=1) everything belongs to the copy: its data files
// (HUELLAS_TEST_DATA_DIR or the working directory), its store root (HUELLAS_STORE_DIR, required) and its port.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export async function backupViaServer(label, port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/docs/backup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

export function mainCheckoutDir(cwd = process.cwd()) {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  // The common dir of a normal repository is <main checkout>/.git
  if (path.basename(common) !== '.git') throw new Error(`unexpected git dir ${common}`);
  return path.dirname(common);
}

/** HUELLAS_TEST_MODE=1: the run belongs to a test copy (server/testMode.ts), never to the real data. */
export function isTestRun(env = process.env) {
  return env.HUELLAS_TEST_MODE === '1';
}

/**
 * The checkout whose data/ files are the live ones: the main checkout (git), also from a worktree. In test mode the
 * copy's, as server.ts reads them (HUELLAS_TEST_DATA_DIR, else the working directory): never the main checkout.
 */
export function dataRootOf(env = process.env, cwd = process.cwd()) {
  if (isTestRun(env)) return String(env.HUELLAS_TEST_DATA_DIR || '').trim() || cwd;
  return mainCheckoutDir(cwd);
}

/** The real store root, the one the main checkout's server always uses (J34). */
export function defaultStoreRoot() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
}

/** The store root of the main checkout (docsFile.ts getHuellasStoreRoot); test mode only ever uses HUELLAS_STORE_DIR. */
export function storeRootOf(env = process.env) {
  const fromEnv = String(env.HUELLAS_STORE_DIR || '').trim();
  if (fromEnv) return fromEnv;
  if (isTestRun(env)) throw new Error('modo de prueba sin HUELLAS_STORE_DIR: nunca se usa el almacén real');
  return defaultStoreRoot();
}

/** The same folder, symlinks and a trailing slash aside (either may not exist). */
export function sameDir(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/** A label given by hand, as docBackups.ts namedBackupLabel cleans it (automatic labels are pruned). */
function namedLabel(raw) {
  const cleaned =
    String(raw ?? '')
      .normalize('NFKD')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'manual';
  return ['boot', 'auto', 'daily'].includes(cleaned) ? `named-${cleaned}` : cleaned;
}

function copyOne(src, safeLabel, { dir, main, kind, nowMs }) {
  const text = fs.readFileSync(src, 'utf8');
  const list = JSON.parse(text);
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${src} is not a non-empty list`);
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  // Same name format as server/docBackups.ts (YYYYMMDDTHHMMSSmmmZ-<label>.json.gz), so its list() sees it.
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace('.', '');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${stamp}-${safeLabel}.json.gz`);
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(text, 'utf8')));
  fs.renameSync(tmp, target);
  fs.writeFileSync(
    target.replace(/\.json\.gz$/, '.meta.json'),
    JSON.stringify({ source: src, kind, checkout: main, sha256, docs: list.length, at: new Date(nowMs).toISOString() }, null, 2)
  );
  return { file: target, source: src, kind, docs: list.length, sha256 };
}

/**
 * The server-down copy (J5). Returns every file written; throws when there is nothing valid to copy.
 * opts: { cwd, env, mainDir, now } (tests and scripts/docs.ts).
 */
export function directBackupCopy(label = 'manual', opts = {}) {
  const env = opts.env || process.env;
  const root = storeRootOf(env);
  const main = opts.mainDir || dataRootOf(env, opts.cwd || process.cwd());
  const nowMs = opts.now ? opts.now() : Date.now();
  const tracked = path.join(main, 'data', 'documentaries.json');
  const live = path.join(main, 'data', 'live', 'documentaries.json');
  const storeEverOn =
    fs.existsSync(path.join(root, 'doc-store', 'meta.json')) || fs.existsSync(path.join(root, 'doc-store', 'meta.json.bak'));
  const safe = namedLabel(label);
  const repoLabel = `${safe.slice(0, 47)}-archivo-repo`;
  const where = { dir: path.join(root, 'doc-backups'), main, nowMs };
  const copies = [];
  const warnings = [];
  if (!isTestRun(env) && !sameDir(root, defaultStoreRoot())) {
    // The main checkout's server never uses another root (J34): this copy lands elsewhere, and that root's meta.json
    // decides which file is live.
    warnings.push(`HUELLAS_STORE_DIR=${root} fuera del modo de prueba: la copia va a esa carpeta, no al almacén de siempre (${defaultStoreRoot()})`);
  }
  if (!storeEverOn) {
    // Before the store has ever been on, data/live is never live data (a leftover at most): the tracked file is.
    copies.push(copyOne(tracked, safe, { ...where, kind: 'tracked' }));
  } else if (fs.existsSync(live)) {
    copies.push(copyOne(live, safe, { ...where, kind: 'live' }));
    if (fs.existsSync(tracked) && fs.statSync(tracked).mtimeMs > fs.statSync(live).mtimeMs) {
      // A reverted code wrote the tracked file after the store's last projection: keep both. The data/live copy is
      // already safe, so a tracked file that cannot be copied is a warning, not a failure.
      try {
        copies.push(copyOne(tracked, repoLabel, { ...where, kind: 'tracked-newer' }));
      } catch (err) {
        warnings.push(`el archivo del repositorio es más nuevo que data/live pero no se pudo copiar: ${err?.message || err}`);
      }
    }
  } else {
    warnings.push(
      'data/live/documentaries.json no existe aunque el almacén ya estuvo encendido: se copió el archivo del repositorio, que puede estar atrasado (npm run docs -- export-live reconstruye los datos del almacén)'
    );
    copies.push(copyOne(tracked, repoLabel, { ...where, kind: 'tracked' }));
  }
  return { checkout: main, storeRoot: root, storeEverOn, copies, warnings };
}

function isMainModule() {
  try {
    return fs.realpathSync(process.argv[1] || '') === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function runCli() {
  const label = process.argv.slice(2).join(' ').trim() || 'manual';
  const port = Number(process.env.PORT || 4200);
  if (isTestRun() && port === 4200) {
    // A test copy never asks the real server.
    console.error('[docs:backup] modo de prueba: PORT debe ser el de la copia (nunca 4200)');
    process.exitCode = 1;
    return;
  }
  try {
    const r = await backupViaServer(label, port);
    console.log(
      `[docs:backup] ${r.docs} documentales -> ${r.file}${r.health && r.health !== 'ok' ? ` (archivo: ${r.health})` : ''}`
    );
  } catch (err) {
    console.warn(`[docs:backup] El servidor no respondió (${err.message}); copia directa del archivo de la carpeta principal.`);
    const r = directBackupCopy(label);
    for (const w of r.warnings) console.warn(`[docs:backup] Aviso: ${w}`);
    for (const c of r.copies) console.log(`[docs:backup] ${c.docs} documentales -> ${c.file} (sha256 ${c.sha256.slice(0, 12)})`);
  }
}

if (isMainModule()) {
  runCli().catch((err) => {
    console.error(`[docs:backup] ${err?.message || err}`);
    process.exitCode = 1;
  });
}
