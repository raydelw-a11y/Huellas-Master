/**
 * npm run docs -- <command> [options] (sync plan §6.4; P1.3 design §17, §23.5). Entry point only (never imported).
 *
 * Talks to the running server at HUELLAS_URL (default http://127.0.0.1:4200). Its requests carry no browser
 * User-Agent, so the server records them as an agent (a restore commits as `restore`). Two commands touch files:
 * `backup` when the server is unreachable (the direct copy of scripts/docs-backup.mjs) and `export-live`, which runs
 * only while nothing answers on --port and rebuilds the store's projection over --target (and --mirror).
 * In test mode (HUELLAS_TEST_MODE=1, the E2E harness and the rehearsal) it needs HUELLAS_URL on the copy's port and
 * HUELLAS_STORE_DIR, reads the copy's data files (HUELLAS_TEST_DATA_DIR or the working directory) and runs under
 * server/testMode.ts's fs hard guard, so it can never write the main checkout or the real store.
 *
 * Exit codes: 0 ok or no-op · 1 other errors (500, 503, 403, an unreadable answer, export-live with the server up)
 * · 2 conflict (409, a rejected restore or apply, export-live after legacy writes) · 3 validation (400, 404, 422)
 * · 4 deleted (410) · 5 unreachable (connection refused or timeout).
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { formatPathArg, parsePathArg, PathSyntaxError } from '../src/sync/core/pathParse';
import { getLeafValue } from '../src/sync/core/leaves';
import { pathKey, type Path } from '../src/sync/core/paths';
import { defaultGuardRoots, installFsHardGuard, isLoopbackHost } from '../server/testMode';
import { dataRootOf, directBackupCopy, isTestRun, storeRootOf } from './docs-backup.mjs';

const EXIT = { OK: 0, ERROR: 1, CONFLICT: 2, VALIDATION: 3, DELETED: 4, UNREACHABLE: 5 } as const;

const DEFAULT_URL = 'http://127.0.0.1:4200';
const DEFAULT_PORT = 4200;
const USER_AGENT = 'huellas-docs-cli/1';
const TIMEOUT_GET_MS = 60_000;
const TIMEOUT_BACKUP_MS = 60_000;
const TIMEOUT_WRITE_MS = 300_000;
const HISTORY_MAX_LIMIT = 500;
const PRINT_ITEMS_MAX = 50;

const USAGE = `Uso: npm run docs -- <orden> [opciones]

  list                                     documentales: id, rev, fecha y título
  get <id> [ruta] [--json]                 el documental, o el valor de una ruta, con su rev
  history <id> [ruta] [--limit N]          quién cambió qué y cuándo, lo más nuevo primero (N hasta ${HISTORY_MAX_LIMIT}; 50 por defecto)
  restore <id> --rev N [--dry-run] [--paths ruta…]
                                           vuelve a los valores de la rev N como un cambio nuevo (solo desde la Mac)
  undelete <id>                            recupera un documental borrado (solo desde la Mac)
  backup [etiqueta]                        copia con nombre; con el servidor apagado, copia directa del archivo vivo
  import-foreign <archivo> [--doc id] [--apply] [--force] [--paths ruta…]
                                           guarda una copia en foreign/ y propone los cambios del archivo (a tres bandas)
  export-live --target f [--mirror f] [--store-dir d] [--port n] [--live f]
                                           con el servidor apagado: reconstruye los datos del almacén en f (y en el espejo)

Rutas: promptConfig.TEMA_VIDEO · clips#12.videoPrompt · clips#34@2.timeRange · references[id=ref-1].imageUrl
       clipFaces["a.mp4"] · rawClipsText["Image 7"] · o la lista JSON ["clips",{"n":12},"videoPrompt"]
--paths toma todos los argumentos que siguen hasta la próxima opción --.
--json en cualquier orden imprime la respuesta tal cual.
Servidor: HUELLAS_URL (por defecto ${DEFAULT_URL}).
Salida: 0 bien o sin cambios · 1 otro error · 2 conflicto · 3 datos no válidos · 4 borrado · 5 el servidor no responde`;

// ---------------------------------------------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------------------------------------------

class UsageError extends Error {}

interface Args {
  command: string;
  positional: string[];
  values: Map<string, string>;
  bools: Set<string>;
  paths: string[] | null;
}

const VALUE_FLAGS = new Set(['rev', 'limit', 'doc', 'target', 'mirror', 'store-dir', 'port', 'live']);
const BOOL_FLAGS = new Set(['dry-run', 'json', 'apply', 'force', 'help']);
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  list: ['json'],
  get: ['json'],
  history: ['limit', 'json'],
  restore: ['rev', 'paths', 'dry-run', 'json'],
  undelete: ['json'],
  backup: ['json'],
  'import-foreign': ['doc', 'paths', 'apply', 'force', 'json'],
  'export-live': ['target', 'mirror', 'store-dir', 'port', 'live', 'json'],
};

function parseArgs(argv: string[]): Args {
  const out: Args = { command: '', positional: [], values: new Map(), bools: new Set(), paths: null };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') {
      i++;
      continue;
    }
    if (a === '-h') {
      out.bools.add('help');
      i++;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      const inline = eq >= 0 ? a.slice(eq + 1) : undefined;
      i++;
      if (name === 'paths') {
        // Every following argument up to the next -- option (paths may contain commas).
        const list = inline ? [inline] : [];
        while (i < argv.length && !argv[i].startsWith('--')) list.push(argv[i++]);
        out.paths = [...(out.paths || []), ...list];
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        let v = inline;
        if (v === undefined) {
          v = argv[i];
          if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} necesita un valor`);
          i++;
        }
        out.values.set(name, v);
        continue;
      }
      if (BOOL_FLAGS.has(name)) {
        if (inline !== undefined) throw new UsageError(`--${name} no lleva valor`);
        out.bools.add(name);
        continue;
      }
      throw new UsageError(`opción desconocida: ${a}`);
    }
    if (!out.command) out.command = a;
    else out.positional.push(a);
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// output helpers
// ---------------------------------------------------------------------------------------------------------------

function print(line = '') {
  process.stdout.write(`${line}\n`);
}

function eprint(line: string) {
  process.stderr.write(`[docs] ${line}\n`);
}

function fmtDate(v: unknown): string {
  const ms = typeof v === 'number' ? v : Date.parse(String(v ?? ''));
  if (!Number.isFinite(ms) || ms <= 0) return String(v ?? '—');
  try {
    return new Date(ms).toLocaleString('es-US', { timeZone: 'America/New_York' });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** One value on one line: absent, a big value, or its JSON cut at 80 characters. */
function short(v: unknown): string {
  if (v === undefined) return '∅';
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.$blob === 'string') return '(valor grande)';
    if (typeof o.$bytes === 'number') return `(${o.$bytes} bytes)`;
  }
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

function isUnderPath(p: unknown, prefix: Path): boolean {
  if (!Array.isArray(p)) return false;
  const k = pathKey(p as Path);
  const pk = pathKey(prefix);
  return k === pk || k.startsWith(`${pk}/`);
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------

type Answer =
  | { kind: 'answer'; status: number; body: any }
  | { kind: 'unreachable'; reason: string }
  | { kind: 'bad-answer'; status: number; reason: string };

function netReason(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'tiempo de espera agotado';
  return e?.cause?.code || e?.cause?.message || e?.message || String(err);
}

async function call(
  base: URL,
  method: 'GET' | 'POST',
  pathname: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown; timeoutMs: number }
): Promise<Answer> {
  const url = new URL(pathname, base);
  for (const [k, v] of Object.entries(opts.query || {})) if (v !== undefined) url.searchParams.set(k, v);
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: globalThis.Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    return { kind: 'unreachable', reason: netReason(err) };
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('no es un objeto');
    return { kind: 'answer', status: res.status, body };
  } catch {
    return { kind: 'bad-answer', status: res.status, reason: `respuesta que no es JSON (HTTP ${res.status})` };
  }
}

function exitForStatus(status: number): number {
  if (status >= 200 && status < 300) return EXIT.OK;
  if (status === 409) return EXIT.CONFLICT;
  if (status === 400 || status === 404 || status === 422) return EXIT.VALIDATION;
  if (status === 410) return EXIT.DELETED;
  return EXIT.ERROR;
}

/** Every answer that is not a usable 2xx: prints why and gives the exit code. */
function failed(a: Answer, json: boolean): number | null {
  if (a.kind === 'unreachable') {
    eprint(`el servidor no responde (${a.reason}); ¿está encendido? (HUELLAS_URL)`);
    return EXIT.UNREACHABLE;
  }
  if (a.kind === 'bad-answer') {
    eprint(`el servidor dio una ${a.reason}; ¿tiene las rutas /api/docs?`);
    return EXIT.ERROR;
  }
  if (a.status >= 200 && a.status < 300) {
    if (a.body.ok === true) return null;
    eprint(`respuesta inesperada (HTTP ${a.status}, sin ok:true)`);
    if (json) print(JSON.stringify(a.body));
    return EXIT.ERROR;
  }
  if (json) print(JSON.stringify(a.body));
  const msg = [a.body.mensaje, a.body.error].filter((m) => typeof m === 'string' && m).join(' · ');
  eprint(`${msg || 'error'} (HTTP ${a.status})`);
  return exitForStatus(a.status);
}

function parseLocalPath(raw: string): Path | string {
  try {
    return parsePathArg(raw);
  } catch (err) {
    if (err instanceof PathSyntaxError) return err.message;
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------------------------

async function cmdList(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  if (args.positional.length) throw new UsageError('list no lleva argumentos');
  const a = await call(base, 'GET', '/api/docs', { timeoutMs: TIMEOUT_GET_MS });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) {
    print(JSON.stringify(a.body));
    return EXIT.OK;
  }
  const docs: any[] = Array.isArray(a.body.docs) ? a.body.docs : [];
  print(`seq ${a.body.seq} · ${docs.length} documentales`);
  for (const d of docs) {
    print(`${d.id}  rev ${d.rev}  ${fmtDate(d.updatedAt)}  «${d.title || ''}»${d.unavailable ? '  [no disponible]' : ''}`);
  }
  return EXIT.OK;
}

async function cmdGet(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [id, rawPath, ...rest] = args.positional;
  if (!id || rest.length) throw new UsageError('get <id> [ruta]');
  let p: Path | null = null;
  if (rawPath) {
    const parsed = parseLocalPath(rawPath);
    if (typeof parsed === 'string') {
      eprint(parsed);
      return EXIT.VALIDATION;
    }
    p = parsed;
  }
  const a = await call(base, 'GET', `/api/docs/${encodeURIComponent(id)}`, { timeoutMs: TIMEOUT_GET_MS });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  const doc = a.body.doc;
  const value = p ? getLeafValue(doc, p) : doc;
  if (json) {
    print(
      JSON.stringify({
        rev: a.body.rev,
        docHash: a.body.docHash,
        ...(p ? { path: formatPathArg(p) } : {}),
        value: value === undefined ? null : value,
        ...(value === undefined ? { absent: true } : {}),
      })
    );
  } else {
    print(JSON.stringify({ rev: a.body.rev, value: value === undefined ? null : value }, null, 2));
    if (value === undefined) eprint('esa ruta no tiene valor en el documental');
  }
  return EXIT.OK;
}

async function cmdHistory(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [id, rawPath, ...rest] = args.positional;
  if (!id || rest.length) throw new UsageError('history <id> [ruta] [--limit N]');
  let p: Path | null = null;
  if (rawPath) {
    const parsed = parseLocalPath(rawPath);
    if (typeof parsed === 'string') {
      eprint(parsed);
      return EXIT.VALIDATION;
    }
    p = parsed;
  }
  const rawLimit = args.values.get('limit');
  if (rawLimit !== undefined && !(/^\d+$/.test(rawLimit) && Number(rawLimit) >= 1 && Number(rawLimit) <= HISTORY_MAX_LIMIT)) {
    eprint(`--limit debe ser un número entero entre 1 y ${HISTORY_MAX_LIMIT}`);
    return EXIT.VALIDATION;
  }
  const a = await call(base, 'GET', `/api/docs/${encodeURIComponent(id)}/history`, {
    query: { path: rawPath, limit: rawLimit },
    timeoutMs: TIMEOUT_GET_MS,
  });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) {
    print(JSON.stringify(a.body));
    return EXIT.OK;
  }
  const lines: any[] = Array.isArray(a.body.lines) ? a.body.lines : [];
  if (a.body.deleted) print('(el documental está borrado; este es su historial)');
  if (!lines.length) print('Sin cambios en el diario para eso.');
  for (const l of lines) {
    const o = l?.origin || {};
    const who = [
      o.kind,
      o.actor && o.actor !== o.kind ? o.actor : '',
      o.route ? `(${o.route})` : '',
      o.commit ? `commit ${String(o.commit).slice(0, 7)}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const ops: any[] = Array.isArray(l?.ops) ? l.ops : [];
    const shown = p ? ops.filter((op) => isUnderPath(op?.p, p!)) : ops;
    print(`rev ${l?.rev} · ${fmtDate(l?.at)} · ${who || '?'}${l?.mark ? ` · ${l.mark}` : ''} · ${ops.length} cambio(s)`);
    for (const op of shown.slice(0, 20)) {
      const label = Array.isArray(op?.p) ? formatPathArg(op.p) : String(op?.p);
      print(`  ${label}: ${short(op?.pv)} → ${short(op?.nv)}`);
    }
    if (shown.length > 20) print(`  … y ${shown.length - 20} más (usa --json)`);
  }
  if (a.body.truncated) print(`(hay más líneas: usa --limit N, hasta ${HISTORY_MAX_LIMIT})`);
  return EXIT.OK;
}

function printOps(ops: any[]) {
  for (const op of ops.slice(0, PRINT_ITEMS_MAX)) print(`  ${op?.path}: ${short(op?.pv)} → ${short(op?.nv)}`);
  if (ops.length > PRINT_ITEMS_MAX) print(`  … y ${ops.length - PRINT_ITEMS_MAX} más (usa --json)`);
}

async function cmdRestore(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [id, ...rest] = args.positional;
  if (!id || rest.length) throw new UsageError('restore <id> --rev N [--dry-run] [--paths ruta…]');
  const rawRev = args.values.get('rev');
  if (rawRev === undefined || !/^\d+$/.test(rawRev) || !Number.isSafeInteger(Number(rawRev))) {
    eprint('--rev N es obligatorio (un número entero: la rev a la que se vuelve; npm run docs -- history <id> la muestra)');
    return EXIT.VALIDATION;
  }
  if (args.paths !== null && !args.paths.length) {
    eprint('--paths necesita al menos una ruta');
    return EXIT.VALIDATION;
  }
  for (const raw of args.paths || []) {
    const parsed = parseLocalPath(raw);
    if (typeof parsed === 'string') {
      eprint(parsed);
      return EXIT.VALIDATION;
    }
  }
  const dryRun = args.bools.has('dry-run');
  const a = await call(base, 'POST', `/api/docs/${encodeURIComponent(id)}/restore`, {
    body: { rev: Number(rawRev), ...(args.paths ? { paths: args.paths } : {}), ...(dryRun ? { dryRun: true } : {}) },
    timeoutMs: TIMEOUT_WRITE_MS,
  });
  if (a.kind === 'answer' && a.status === 409 && !json) {
    for (const c of Array.isArray(a.body.conflicts) ? a.body.conflicts : []) print(`  conflicto en ${c?.path}: ahora ${short(c?.current)}`);
  }
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  const b = a.body;
  if (json) print(JSON.stringify(b));
  const ops: any[] = Array.isArray(b.ops) ? b.ops : [];
  const inexact: string[] = Array.isArray(b.inexactPaths) ? b.inexactPaths : [];
  if (!json) {
    if (b.status === 'applied') print(`Restaurado: rev nueva ${b.rev} · ${ops.length} cambio(s)`);
    else if (b.status === 'dry-run') print(`Prueba (no se guardó nada): ${ops.length} cambio(s) volverían a la rev ${rawRev}`);
    else if (b.status === 'noop') print(`Nada que restaurar: el documental ya tiene esos valores (rev ${b.rev ?? '?'}).`);
    else print(`Resultado: ${b.status}`);
    printOps(ops);
    if (inexact.length) {
      print('Rutas inexactas (un tramo compactado del diario: se usa el valor más cercano):');
      for (const p of inexact) print(`  ${p}`);
    }
  }
  return b.status === 'rejected' ? EXIT.CONFLICT : EXIT.OK;
}

async function cmdUndelete(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [id, ...rest] = args.positional;
  if (!id || rest.length) throw new UsageError('undelete <id>');
  const a = await call(base, 'POST', `/api/documentaries/${encodeURIComponent(id)}/undelete`, {
    body: {},
    timeoutMs: TIMEOUT_WRITE_MS,
  });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) print(JSON.stringify(a.body));
  else print(`Recuperado: «${a.body.title || id}»${a.body.rev !== undefined ? ` (rev ${a.body.rev})` : ''}`);
  return EXIT.OK;
}

async function cmdBackup(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const label = args.positional.join(' ').trim();
  const a = await call(base, 'POST', '/api/docs/backup', { body: label ? { label } : {}, timeoutMs: TIMEOUT_BACKUP_MS });
  if (a.kind === 'unreachable') {
    eprint(`el servidor no responde (${a.reason}): copia directa del archivo vivo de la carpeta principal`);
    try {
      const r = directBackupCopy(label || 'manual');
      for (const w of r.warnings) eprint(`aviso: ${w}`);
      if (json) print(JSON.stringify({ ok: true, source: 'direct', ...r }));
      else for (const c of r.copies) print(`${c.docs} documentales -> ${c.file} (${c.kind}, sha256 ${c.sha256.slice(0, 12)})`);
      return EXIT.OK;
    } catch (err) {
      eprint(`no se pudo hacer la copia directa: ${(err as Error)?.message || err}`);
      return EXIT.ERROR;
    }
  }
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) {
    print(JSON.stringify(a.body));
    return EXIT.OK;
  }
  const health = a.body.health;
  const healthText = health === undefined || health === 'ok' ? '' : ` (estado: ${typeof health === 'string' ? health : JSON.stringify(health)})`;
  print(`${a.body.docs} documentales -> ${a.body.file} (fuente: ${a.body.source || '?'})${healthText}`);
  return EXIT.OK;
}

async function cmdImportForeign(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [file, ...rest] = args.positional;
  if (!file || rest.length) throw new UsageError('import-foreign <archivo> [--doc id] [--apply] [--force] [--paths ruta…]');
  // npm run changes the working directory to the package root; INIT_CWD is where the command was typed.
  const abs = path.resolve(process.env.INIT_CWD || process.cwd(), file);
  const docId = args.values.get('doc');
  const a = await call(base, 'POST', '/api/docs/import-foreign', {
    body: {
      file: abs,
      ...(docId ? { docId } : {}),
      ...(args.paths ? { paths: args.paths } : {}),
      ...(args.bools.has('apply') ? { apply: true } : {}),
      ...(args.bools.has('force') ? { force: true } : {}),
    },
    timeoutMs: TIMEOUT_WRITE_MS,
  });
  if (a.kind === 'answer' && typeof a.body.copy === 'string' && !json && !(a.status >= 200 && a.status < 300)) {
    print(`Copia guardada: ${a.body.copy}`);
  }
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  const b = a.body;
  const applied: Record<string, any> = b.applied && typeof b.applied === 'object' ? b.applied : {};
  const rejected = Object.values(applied).some((r: any) => r?.status === 'rejected');
  if (json) {
    print(JSON.stringify(b));
    return rejected ? EXIT.CONFLICT : EXIT.OK;
  }
  print(`Copia guardada: ${b.copy}`);
  if (!b.proposal) {
    print(`copia guardada; el almacén no está encendido (modo: ${b.outcome})`);
    return EXIT.OK;
  }
  const pr = b.proposal;
  const items: any[] = Array.isArray(pr.items) ? pr.items : [];
  print(
    `Base: ${pr.baseSource} (seq ${pr.baseSeq ?? '—'}) · archivo más viejo que lo actual: ${pr.fileOlderThanLive ? 'sí' : 'no'} · ${
      pr.itemsTotal ?? items.length
    } cambio(s) propuestos`
  );
  for (const it of items.slice(0, PRINT_ITEMS_MAX)) {
    const value = it?.removed ? '(se quita)' : short(it?.value);
    print(`  [${it?.direction}] ${it?.docId} ${it?.path}: ${value}  — ${it?.note}`);
  }
  if ((pr.itemsTotal ?? items.length) > PRINT_ITEMS_MAX) print(`  … y ${(pr.itemsTotal ?? items.length) - PRINT_ITEMS_MAX} más (usa --json)`);
  if (b.applied) {
    const entries = Object.entries(applied);
    if (!entries.length) print(b.mensaje || 'Nada se aplicó.');
    for (const [doc, r] of entries) {
      const what = r?.status === 'applied' ? `aplicado (rev ${r.rev})` : r?.status;
      print(`${doc}: ${what}`);
      for (const c of Array.isArray(r?.conflicts) ? r.conflicts : []) print(`  conflicto en ${c?.path}: ahora ${short(c?.current)}`);
    }
  } else if (items.length) {
    print('Para aplicar: --apply --paths <rutas> (nada se aplicó).');
  }
  return rejected ? EXIT.CONFLICT : EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------
// export-live (server down only)
// ---------------------------------------------------------------------------------------------------------------

/** Anything accepting connections on the port (IPv4 or IPv6 loopback) counts as the server; a timeout too. */
function portAnswers(port: number): Promise<boolean> {
  const probe = (host: string) =>
    new Promise<boolean>((resolve) => {
      const sock = net.connect({ host, port });
      const done = (v: boolean) => {
        sock.destroy();
        resolve(v);
      };
      sock.setTimeout(2000, () => done(true));
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then((r) => r.some(Boolean));
}

/** meta.json, else meta.json.bak; read only (the store's reader may rewrite meta.json, this check never does). */
function readMetaReadOnly(storeDir: string): Record<string, unknown> | null {
  for (const name of ['meta.json', 'meta.json.bak']) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(storeDir, name), 'utf8'));
      if (m && typeof m === 'object' && !Array.isArray(m)) return m;
    } catch {}
  }
  return null;
}

/**
 * The live projection the export reads the unavailable docs' last good bytes from: data/live next to the target
 * (data/documentaries.json → data/live/documentaries.json), else the main checkout's.
 */
function defaultLiveFile(targetPath: string, main: () => string): string {
  const sibling = path.join(path.dirname(targetPath), 'live', 'documentaries.json');
  if (fs.existsSync(sibling)) return sibling;
  try {
    return path.join(main(), 'data', 'live', 'documentaries.json');
  } catch {
    return sibling;
  }
}

async function keepForeignCopy(foreignDir: string, data: Buffer, label: string): Promise<string> {
  const { writeForeignCopy } = await import('../server/docStore/projection');
  return writeForeignCopy(foreignDir, data, label);
}

async function cmdExportLive(args: Args): Promise<number> {
  const json = args.bools.has('json');
  if (args.positional.length) throw new UsageError('export-live no lleva argumentos sueltos');
  const targetArg = args.values.get('target');
  if (!targetArg) {
    eprint('--target es obligatorio: export-live nunca elige el destino (p. ej. --target data/documentaries.json --mirror docs/data/documentaries.json)');
    return EXIT.VALIDATION;
  }
  const rawPort = args.values.get('port');
  const port = rawPort === undefined ? DEFAULT_PORT : /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    eprint('--port debe ser un número de puerto');
    return EXIT.VALIDATION;
  }
  let mainDir: string | null = null;
  const main = () => (mainDir ??= dataRootOf(process.env, process.cwd()));
  // Relative paths resolve against the main checkout (found through git, also from a tools worktree); in test mode
  // against the copy's data root.
  const resolveArg = (p: string) => (path.isAbsolute(p) ? path.normalize(p) : path.resolve(main(), p));
  let targetPath: string;
  let mirrorPath: string | null;
  let storeRoot: string;
  let liveFile: string;
  try {
    targetPath = resolveArg(targetArg);
    mirrorPath = args.values.has('mirror') ? resolveArg(args.values.get('mirror')!) : null;
    storeRoot = args.values.has('store-dir') ? resolveArg(args.values.get('store-dir')!) : storeRootOf(process.env);
    liveFile = args.values.has('live') ? resolveArg(args.values.get('live')!) : defaultLiveFile(targetPath, main);
  } catch (err) {
    eprint(`no se encontró la carpeta principal del repositorio (git): ${(err as Error)?.message || err}`);
    return EXIT.ERROR;
  }
  if (mirrorPath && mirrorPath === targetPath) {
    eprint('--mirror debe ser otro archivo que --target');
    return EXIT.VALIDATION;
  }
  if (targetPath === liveFile || mirrorPath === liveFile) {
    eprint(`export-live escribe los archivos del repositorio, nunca data/live (${liveFile})`);
    return EXIT.VALIDATION;
  }
  if (await portAnswers(port)) {
    eprint('el servidor está encendido: apágalo antes de exportar');
    return EXIT.ERROR;
  }
  const storeDir = path.join(storeRoot, 'doc-store');
  const meta = readMetaReadOnly(storeDir);
  if (!meta) {
    eprint(`el almacén no tiene meta.json (${storeDir}): no hay nada que exportar`);
    return EXIT.ERROR;
  }
  if (meta.lastWriter === 'legacy') {
    eprint('usa data/live: el modo antiguo guardó cambios');
    return EXIT.CONFLICT;
  }
  const foreignDir = path.join(storeRoot, 'foreign');
  const { DocStore } = await import('../server/docStore/store');
  const { DocTombstones } = await import('../server/docTombstones');
  let r: ReturnType<typeof DocStore.exportLive> & { keptCopy?: string };
  try {
    r = DocStore.exportLive(
      {
        storeDir,
        projectionPath: liveFile,
        foreignDir,
        tombstones: new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(storeRoot, 'deleted')),
        timers: false,
        log: (m: string) => process.stderr.write(`${m}\n`),
      },
      targetPath
    );
  } catch (err) {
    eprint(`no se pudo exportar: ${(err as Error)?.message || err}`);
    return EXIT.ERROR;
  }
  let mirrorKept: string | null = null;
  if (mirrorPath) {
    try {
      // The same bytes as the target (Gate 5 J1 compares both files).
      const bytes = fs.readFileSync(targetPath);
      let old: Buffer | null = null;
      try {
        old = fs.readFileSync(mirrorPath);
      } catch {}
      if (old && !old.equals(bytes)) mirrorKept = await keepForeignCopy(foreignDir, old, 'antes-de-exportar-espejo');
      const { writeAtomicDurable } = await import('../server/docStore/fsx');
      writeAtomicDurable(mirrorPath, bytes);
    } catch (err) {
      eprint(`se exportó ${targetPath}, pero no se pudo escribir el espejo ${mirrorPath}: ${(err as Error)?.message || err}`);
      return EXIT.ERROR;
    }
  }
  if (json) {
    print(
      JSON.stringify({
        ok: true,
        target: targetPath,
        mirror: mirrorPath,
        live: liveFile,
        storeDir,
        hash: r.hash,
        seq: r.seq,
        docs: r.docs,
        unavailable: r.unavailable,
        ...(r.keptCopy ? { keptCopy: r.keptCopy } : {}),
        ...(mirrorKept ? { mirrorKeptCopy: mirrorKept } : {}),
      })
    );
    return EXIT.OK;
  }
  print(`Exportado: ${targetPath}`);
  if (mirrorPath) print(`Espejo: ${mirrorPath} (mismos bytes)`);
  print(`hash ${String(r.hash).slice(0, 16)}… · seq ${r.seq} · ${r.docs} documentales${r.unavailable ? ` (${r.unavailable} no disponibles)` : ''}`);
  if (r.keptCopy) print(`Copia previa del destino: ${r.keptCopy}`);
  if (mirrorKept) print(`Copia previa del espejo: ${mirrorKept}`);
  return EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    eprint(err.message);
    return EXIT.VALIDATION;
  }
  if (args.bools.has('help') || args.command === 'help') {
    print(USAGE);
    return EXIT.OK;
  }
  if (!args.command) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT.VALIDATION;
  }
  const allowed = COMMAND_FLAGS[args.command];
  if (!allowed) {
    eprint(`orden desconocida: ${args.command}`);
    process.stderr.write(`${USAGE}\n`);
    return EXIT.VALIDATION;
  }
  const used = [...args.values.keys(), ...args.bools, ...(args.paths ? ['paths'] : [])];
  const notHere = used.filter((f) => !allowed.includes(f));
  if (notHere.length) {
    eprint(`${args.command} no acepta ${notHere.map((f) => `--${f}`).join(', ')}`);
    return EXIT.VALIDATION;
  }
  let base: URL;
  try {
    base = new URL(String(process.env.HUELLAS_URL || DEFAULT_URL));
  } catch {
    eprint(`HUELLAS_URL no es una dirección válida: ${process.env.HUELLAS_URL}`);
    return EXIT.VALIDATION;
  }
  if (isTestRun(process.env)) {
    // A test copy (server/testMode.ts): never the real server, the real store or the main checkout.
    const port = base.port || (base.protocol === 'https:' ? '443' : '80');
    if (!process.env.HUELLAS_URL || port === String(DEFAULT_PORT) || !isLoopbackHost(base.hostname)) {
      eprint('modo de prueba: HUELLAS_URL debe apuntar a la copia en esta Mac (nunca al puerto 4200)');
      return EXIT.VALIDATION;
    }
    if (!String(process.env.HUELLAS_STORE_DIR || '').trim()) {
      eprint('modo de prueba: falta HUELLAS_STORE_DIR (la raíz del almacén de la copia)');
      return EXIT.VALIDATION;
    }
    installFsHardGuard(defaultGuardRoots(process.cwd(), process.env));
  }
  try {
    switch (args.command) {
      case 'list':
        return await cmdList(base, args);
      case 'get':
        return await cmdGet(base, args);
      case 'history':
        return await cmdHistory(base, args);
      case 'restore':
        return await cmdRestore(base, args);
      case 'undelete':
        return await cmdUndelete(base, args);
      case 'backup':
        return await cmdBackup(base, args);
      case 'import-foreign':
        return await cmdImportForeign(base, args);
      case 'export-live':
        return await cmdExportLive(args);
      default:
        return EXIT.VALIDATION;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      eprint(`uso: npm run docs -- ${err.message}`);
      return EXIT.VALIDATION;
    }
    throw err;
  }
}

/** Exit only once stdout and stderr are flushed (pipes are asynchronous on macOS). */
function finish(code: number) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 2000).unref();
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

main(process.argv.slice(2)).then(finish, (err) => {
  eprint(`error inesperado: ${(err as Error)?.stack || err}`);
  finish(EXIT.ERROR);
});
