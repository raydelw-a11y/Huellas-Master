/**
 * npm run docs -- <command> [options] (sync plan §6.4; P1.3 design §17, §23.5). Entry point only (never imported).
 *
 * Talks to the running server at HUELLAS_URL (default http://127.0.0.1:4200). Its requests carry no browser
 * User-Agent, so the server records them as an agent (a restore commits as `restore`). Two commands touch files:
 * `backup` when the server is unreachable (the direct copy of scripts/docs-backup.mjs) and `export-live`, which runs
 * only while nothing answers on --port and rebuilds the store's projection over --target (and its public docs/data
 * copy over --mirror, F28). Outside test mode export-live only acts on the live installation (the §21 code revert):
 * the default store root and port 4200.
 * In test mode (HUELLAS_TEST_MODE=1, the E2E harness and the rehearsal) it passes the server's own gate first
 * (server/testMode.ts checkTestModeEnv without PORT: run from a worktree, never the main checkout; a TMPDIR made for
 * the run holding HUELLAS_STORE_DIR and HUELLAS_TEST_DATA_DIR), needs HUELLAS_URL on the copy's port, reads the
 * copy's data files (HUELLAS_TEST_DATA_DIR or the working directory) and runs under the fs hard guard, so it can
 * never write the main checkout or the real store. Any other HUELLAS_TEST_MODE value than 1 or 0 is refused.
 *
 * Exit codes: 0 ok or no-op · 1 other errors (500, 503, 403, an unreadable answer, export-live with the server up)
 * · 2 conflict (409, a rejected restore or apply, export-live after legacy writes) · 3 validation (400, 404, 422)
 * · 4 deleted (410) · 5 unreachable (connection refused or timeout).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { formatPathArg, parsePathArg, PathSyntaxError } from '../src/sync/core/pathParse';
import { diffLeaves, getLeafValue } from '../src/sync/core/leaves';
import {
  isClipSelector,
  isIdSelector,
  isLineSelector,
  pathKey,
  type Path,
} from '../src/sync/core/paths';
import {
  isJunkPublishMetadata,
  normalizeDocumentaryVoiceoverAudio,
} from '../src/sync/core/clientNormalize';
import {
  checkTestModeEnv,
  defaultGuardRoots,
  installFsHardGuard,
  isBlocked,
  isLoopbackHost,
  type GuardRoots,
} from '../server/testMode';
import { dataRootOf, defaultStoreRoot, directBackupCopy, isTestRun, sameDir, storeRootOf } from './docs-backup.mjs';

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
  update-main [--owner "<sesión>"] [--dry-run] [--backup-unknown]
                                           pone la carpeta principal al día con origin/main sin perder nada (en vez de
                                           git reset): turno con claude-lock, import-foreign de los dos documentaries.json
  conflicts [--doc id] [--days N] [--limit N]
                                           lo que el filtro de copias viejas habría dejado fuera (modo registro),
                                           con el valor que llegó y el que se habría conservado (N días: 7; hasta 30)
  shadow-report [--day YYYY-MM-DD] [--json]
                                           resumen por sitio del modo shadow del cliente (peor primero) y probes
  normalize-report [<id>] [--json]         revisa qué hojas cambia normalizeDocumentaryVoiceoverAudio (local/remoto)
  set <id> <ruta> <json> --base-rev N      cambia UN dato; N es el rev que leíste con get (si alguien lo cambió
                                           después, sale con conflicto, código 2). --prev-current: contra el valor
                                           de ahora. --force: sin comprobar (queda anotado)
  del <id> <ruta> --base-rev N             quita una clave (por ejemplo promptConfig.CLAVE)
  clip <id> <n>[@k] <campo> <json> --base-rev N
                                           un campo de un clip, por su NÚMERO (clips#n.campo)
  line <id> "Image 7" <texto> --base-rev N una línea del guion de prompts (rawClipsText)
  apply <id> ops.json [--dry-run]          una transacción entera: {"groups":[{"ops":[{"op","path","value","prev"}]}]}
     opciones de escritura: --clear campo (vaciar un texto largo a propósito) · --unlock · --as nombre (agent:nombre)
  reapply <conflictId> [--force]           vuelve a aplicar un valor que el filtro dejó fuera (modo enforce) sobre el
                                           documental actual (solo desde la Mac)
  export-live --target f [--mirror f] [--store-dir d] [--port n] [--live f]
                                           con el servidor apagado: reconstruye los datos del almacén en f
                                           (y su copia pública, la de docs/data, en el espejo);
                                           --store-dir y --port (una copia) solo en modo de prueba (HUELLAS_TEST_MODE=1)

Rutas: promptConfig.TEMA_VIDEO · clips#12.videoPrompt · clips#34@2.timeRange · references[id=ref-1].imageUrl
       clipFaces["a.mp4"] · rawClipsText["Image 7"] · el orden: clips.@order, rawClipsText.@order
       · o la lista JSON ["clips",{"n":12},"videoPrompt"]
--paths toma todos los argumentos que siguen hasta la próxima opción --.
--json (en cualquier orden) imprime una línea de JSON: la respuesta del servidor tal cual,
       salvo get, que imprime {rev, docHash, path, value, absent} (value: el documental o el valor de la ruta;
       path solo con ruta; absent solo si esa ruta no tiene valor), y export-live, que imprime lo que escribió.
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

const VALUE_FLAGS = new Set(['rev', 'limit', 'doc', 'day', 'days', 'target', 'mirror', 'store-dir', 'port', 'live', 'base-rev', 'clear', 'as', 'owner']);
const BOOL_FLAGS = new Set(['dry-run', 'json', 'apply', 'force', 'help', 'prev-current', 'unlock', 'backup-unknown']);
const WRITE_FLAGS = ['base-rev', 'prev-current', 'force', 'clear', 'unlock', 'as', 'json'] as const;
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  'update-main': ['owner', 'dry-run', 'backup-unknown'],
  list: ['json'],
  get: ['json', 'rev'],
  set: [...WRITE_FLAGS],
  del: [...WRITE_FLAGS],
  clip: [...WRITE_FLAGS],
  line: [...WRITE_FLAGS],
  apply: [...WRITE_FLAGS, 'dry-run'],
  history: ['limit', 'json'],
  restore: ['rev', 'paths', 'dry-run', 'json'],
  undelete: ['json'],
  backup: ['json'],
  'import-foreign': ['doc', 'paths', 'apply', 'force', 'json'],
  conflicts: ['doc', 'days', 'limit', 'json'],
  'shadow-report': ['day', 'json'],
  'normalize-report': ['json'],
  reapply: ['force', 'json'],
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

const CONFLICT_REASON_ES: Record<string, string> = {
  'server-owned': 'del servidor',
  lossy: 'copia recortada',
  'fill-only': 'solo rellenar',
  'raw-echo': 'eco de un valor viejo',
  'membership-reinsert': 'quitaría algo añadido en otro lugar',
  'membership-drop': 'traería algo quitado en otro lugar',
  'removed-edited-here': 'quitado en otro lugar, editado aquí',
  'own-superseded': 'más viejo que otro guardado de la misma pestaña',
  'github-conflict': 'de GitHub Pages: cambiado aquí también',
  'github-needs-intent': 'de GitHub Pages: hace falta tu decisión',
  'github-reject-validator': 'de GitHub Pages: rechazado por el validador',
  'github-main-copy-failed': 'de GitHub Pages: copia no guardada',
  'github-stale-echo': 'de GitHub Pages: versión antigua de la página',
  'github-unparseable': 'de GitHub Pages: archivo ilegible',
};

/** A kept value ({v} | {absent} | {bytes, hash}) as one short line. */
function keptPreview(k: any, max = 100): string {
  if (!k || typeof k !== 'object') return '—';
  if (k.absent) return '(ausente)';
  if ('bytes' in k && !('v' in k)) return `(${k.bytes} bytes, no guardado entero)`;
  const v = k.v;
  if (v && typeof v === 'object' && typeof v.$bytes === 'number') return `(${v.$bytes} bytes)`;
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  if (text === undefined) return '—';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function cmdConflicts(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  if (args.positional.length) throw new UsageError('conflicts [--doc id] [--days N] [--limit N]');
  const q = new URLSearchParams();
  const doc = args.values.get('doc');
  if (doc) q.set('doc', doc);
  const days = args.values.get('days');
  if (days !== undefined) {
    if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 30) {
      eprint('--days debe ser un número entero entre 1 y 30');
      return EXIT.VALIDATION;
    }
    q.set('days', days);
  }
  const limit = args.values.get('limit');
  if (limit !== undefined) q.set('limit', limit);
  const qs = q.toString();
  const a = await call(base, 'GET', `/api/docs/conflicts${qs ? `?${qs}` : ''}`, { timeoutMs: TIMEOUT_GET_MS });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) {
    print(JSON.stringify(a.body));
    return EXIT.OK;
  }
  const entries: any[] = Array.isArray(a.body.entries) ? a.body.entries : [];
  if (!entries.length) {
    print('Nada que el filtro de copias viejas habría dejado fuera.');
    return EXIT.OK;
  }
  print(`${entries.length} valores que el filtro habría dejado fuera (modo registro: todos se aplicaron)`);
  for (const e of entries) {
    const who = `${e.sender?.kind || '?'}${e.sender?.actor ? ` ${e.sender.actor}` : ''}`;
    print(`${fmtDate(e.at)}  ${e.docId}  ${e.path || '(documental entero)'}  ${CONFLICT_REASON_ES[e.reason] || e.reason}  ${who}  K ${e.k ?? '—'} (${e.kSource})  [${e.id}]`);
    print(`    llegó: ${keptPreview(e.value)}`);
    print(`    se habría conservado: ${keptPreview(e.kept)}`);
  }
  if (a.body.truncated) print('(hay más: usa --limit N o --days N)');
  return EXIT.OK;
}

interface ShadowProbeResult {
  spread?: boolean;
  assign?: boolean;
  rest?: boolean;
  jsonDrops?: boolean;
  cloneDrops?: boolean;
}

interface ShadowSiteAggregate {
  key: string;
  label?: string;
  hash?: string;
  calls: number;
  groups: number;
  ops: number;
  drops?: Record<string, number>;
  closureStaleMsMax: number;
  closureLagRevsMax: number;
  untaggedArrays: number;
  untaggedArrayFields?: Record<string, number>;
  deepCopies: number;
  deepCopyFields?: Record<string, number>;
  massRemovalSuppressed: number;
  unknownPrev: number;
  wouldConflict: number;
  ownChain?: number;
  alreadyEqual: number;
  autoOverUser: number;
  autoLoop: number;
  userGroups: number;
  userGroupsUntrusted: number;
  firstFrames?: string[];
  builds?: string[];
  uas?: string[];
}

interface DayShadowSummaryView {
  v: 1;
  day: string;
  updatedAt: string;
  reports: number;
  unknownDocs: number;
  droppedFromClient: number;
  sites?: Record<string, ShadowSiteAggregate>;
  probes?: Partial<Record<string, ShadowProbeResult>>;
}

// Sum drop counts across all drop reasons for a shadow site.
function sumShadowDrops(drops?: Record<string, number>): number {
  if (!drops || typeof drops !== 'object') return 0;
  let total = 0;
  for (const v of Object.values(drops)) {
    if (typeof v === 'number' && Number.isFinite(v)) total += v;
  }
  return total;
}

// Compare two shadow sites worst-first per P5 section H ordering.
function compareShadowSites(a: ShadowSiteAggregate, b: ShadowSiteAggregate): number {
  const num = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const byDesc = (av: number, bv: number): number => bv - av;

  let d = byDesc(num(a.wouldConflict), num(b.wouldConflict));
  if (d !== 0) return d;
  d = byDesc(num(a.autoOverUser), num(b.autoOverUser));
  if (d !== 0) return d;
  d = byDesc(num(a.autoLoop), num(b.autoLoop));
  if (d !== 0) return d;
  d = byDesc(sumShadowDrops(a.drops), sumShadowDrops(b.drops));
  if (d !== 0) return d;

  const staleA = num(a.closureStaleMsMax);
  const staleB = num(b.closureStaleMsMax);
  const overA = staleA > 60_000 ? 1 : 0;
  const overB = staleB > 60_000 ? 1 : 0;
  d = byDesc(overA, overB);
  if (d !== 0) return d;
  if (overA && overB) {
    d = byDesc(staleA, staleB);
    if (d !== 0) return d;
  }

  d = byDesc(num(a.untaggedArrays), num(b.untaggedArrays));
  if (d !== 0) return d;
  d = byDesc(num(a.deepCopies), num(b.deepCopies));
  if (d !== 0) return d;
  d = byDesc(num(a.userGroupsUntrusted), num(b.userGroupsUntrusted));
  if (d !== 0) return d;
  d = byDesc(num(a.calls), num(b.calls));
  if (d !== 0) return d;
  return String(a.key || '').localeCompare(String(b.key || ''));
}

async function cmdShadowReport(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  if (args.positional.length) throw new UsageError('shadow-report [--day YYYY-MM-DD] [--json]');
  const day = args.values.get('day');
  if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    eprint('--day debe tener formato YYYY-MM-DD');
    return EXIT.VALIDATION;
  }
  const q = new URLSearchParams();
  if (day) q.set('day', day);
  const qs = q.toString();
  const a = await call(base, 'GET', `/api/docs/shadow-report${qs ? `?${qs}` : ''}`, { timeoutMs: TIMEOUT_GET_MS });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  if (json) {
    print(JSON.stringify(a.body));
    return EXIT.OK;
  }

  const body = (a.body ?? {}) as {
    day?: string;
    mode?: string;
    summary?: DayShadowSummaryView | null;
  };
  const summary = body.summary ?? null;
  const labelDay = summary?.day || body.day || day || 'hoy';
  const mode = body.mode || '?';
  if (!summary) {
    print(`Shadow ${labelDay} (modo: ${mode}) — sin reportes.`);
    return EXIT.OK;
  }

  print(
    `Shadow ${labelDay} (modo: ${mode}) — ${summary.reports ?? 0} reportes, ${summary.unknownDocs ?? 0} docs desconocidos, ${summary.droppedFromClient ?? 0} descartados en cliente`,
  );
  if (summary.updatedAt) print(`Actualizado: ${summary.updatedAt}`);

  const sites = summary.sites && typeof summary.sites === 'object'
    ? Object.values(summary.sites).sort(compareShadowSites)
    : [];

  if (!sites.length) {
    print('\nSitios: (ninguno)');
  } else {
    print(`\nSitios (${sites.length}, peor primero):`);
    for (const s of sites) {
      const dropsTotal = sumShadowDrops(s.drops);
      const title = s.label && s.label !== s.key ? `${s.label} [${s.key}]` : s.key;
      print(`  ${title}`);
      print(
        `    calls=${s.calls ?? 0}  groups=${s.groups ?? 0}  ops=${s.ops ?? 0}  wouldConflict=${s.wouldConflict ?? 0}  cadenaPropia=${s.ownChain ?? 0}  autoOverUser=${s.autoOverUser ?? 0}  autoLoop=${s.autoLoop ?? 0}  drops=${dropsTotal}`,
      );
      print(
        `    staleMax=${s.closureStaleMsMax ?? 0}ms  lagRevsMax=${s.closureLagRevsMax ?? 0}  untaggedArr=${s.untaggedArrays ?? 0}  deepCopies=${s.deepCopies ?? 0}  untrustedUser=${s.userGroupsUntrusted ?? 0}/${s.userGroups ?? 0}  alreadyEq=${s.alreadyEqual ?? 0}  unknownPrev=${s.unknownPrev ?? 0}  massRemSup=${s.massRemovalSuppressed ?? 0}`,
      );
      if (dropsTotal > 0 && s.drops) {
        const parts = Object.entries(s.drops)
          .filter(([, count]) => typeof count === 'number' && count > 0)
          .sort((x, y) => y[1] - x[1])
          .map(([reason, count]) => `${reason}=${count}`);
        if (parts.length) print(`    drops detalle: ${parts.join(', ')}`);
      }
    }
  }

  const probeEntries = summary.probes && typeof summary.probes === 'object'
    ? Object.entries(summary.probes)
    : [];
  if (!probeEntries.length) {
    print('\nProbes por navegador: (ninguno)');
  } else {
    print(`\nProbes por navegador (${probeEntries.length}):`);
    const flag = (v: boolean | undefined): string => (v === true ? 'ok' : v === false ? 'NO' : '?');
    for (const [ua, p] of probeEntries) {
      if (!p) continue;
      print(
        `  ${ua}: spread=${flag(p.spread)}  assign=${flag(p.assign)}  rest=${flag(p.rest)}  jsonDrops=${flag(p.jsonDrops)}  cloneDrops=${flag(p.cloneDrops)}`,
      );
    }
  }

  return EXIT.OK;
}

type NormalizeClass = 'url-runtime' | 'renumber' | 'publish-metadata' | 'other';

interface NormalizePatternStat {
  pattern: string;
  cls: NormalizeClass;
  total: number;
  local: number;
  remote: number;
  examples: string[];
}

// Collapse a concrete leaf path into a generic pattern string.
function collapseNormalizePath(p: Path): string {
  let out = '';
  for (const seg of p) {
    if (typeof seg === 'string') {
      out = out ? `${out}.${seg}` : seg;
    } else if (isClipSelector(seg)) {
      out = out ? `${out}#*` : 'clips#*';
    } else if (isIdSelector(seg)) {
      out = out ? `${out}[*]` : '[*]';
    } else if (isLineSelector(seg)) {
      out = out ? `${out}[line]` : '[line]';
    } else {
      out = out ? `${out}.*` : '*';
    }
  }
  return out || '(root)';
}

// Classify a normalized leaf diff into one of the four P5 buckets.
function classifyNormalizeOp(p: Path, prev: unknown): NormalizeClass {
  let topField = '';
  let lastField = '';
  for (const seg of p) {
    if (typeof seg === 'string') {
      if (!topField) topField = seg;
      lastField = seg;
    }
  }
  if (/url|path/i.test(lastField)) return 'url-runtime';
  if (lastField === 'clipNumber') return 'renumber';
  if (
    // isJunkPublishMetadata judges a TOP-LEVEL field and its value: only a top-level leaf qualifies
    (p.length === 1 && topField && isJunkPublishMetadata(topField, prev)) ||
    /publish|youtube|seo|metadata/i.test(topField)
  ) {
    return 'publish-metadata';
  }
  return 'other';
}

async function cmdNormalizeReport(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  if (args.positional.length > 1) throw new UsageError('normalize-report [<id>] [--json]');
  const singleId = args.positional[0];

  const docs: Array<{ id: string; doc: Record<string, any> }> = [];
  let docsSkipped = 0;

  if (singleId) {
    const a = await call(base, 'GET', `/api/docs/${encodeURIComponent(singleId)}`, { timeoutMs: TIMEOUT_GET_MS });
    const bad = failed(a, json);
    if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
    const rawDoc = a.body && 'doc' in a.body ? a.body.doc : null;
    if (rawDoc && typeof rawDoc === 'object') {
      docs.push({ id: singleId, doc: rawDoc as Record<string, any> });
    }
  } else {
    const listAns = await call(base, 'GET', '/api/docs', { timeoutMs: TIMEOUT_GET_MS });
    const bad = failed(listAns, json);
    if (bad !== null || listAns.kind !== 'answer') return bad ?? EXIT.ERROR;
    const rows: Array<{ id?: unknown }> = Array.isArray(listAns.body?.docs) ? listAns.body.docs : [];
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id) continue;
      const a = await call(base, 'GET', `/api/docs/${encodeURIComponent(row.id)}`, { timeoutMs: TIMEOUT_GET_MS });
      if (a.kind !== 'answer' || a.status < 200 || a.status >= 300 || !a.body || a.body.ok === false) {
        docsSkipped += 1;
        continue;
      }
      const rawDoc = 'doc' in a.body ? a.body.doc : null;
      if (!rawDoc || typeof rawDoc !== 'object') {
        docsSkipped += 1;
        continue;
      }
      docs.push({ id: row.id, doc: rawDoc as Record<string, any> });
    }
  }

  const runtimes = [
    { name: 'local' as const, runtime: { localOrigin: true, https: false } },
    { name: 'remote' as const, runtime: { localOrigin: false, https: true } },
  ];

  const byPattern = new Map<string, NormalizePatternStat>();
  const byClass: Record<NormalizeClass, number> = {
    'url-runtime': 0,
    renumber: 0,
    'publish-metadata': 0,
    other: 0,
  };
  const docsWithDiffs = new Set<string>();
  let totalOps = 0;

  for (const { id, doc } of docs) {
    for (const { name, runtime } of runtimes) {
      let ops: ReturnType<typeof diffLeaves>;
      try {
        const normalized = normalizeDocumentaryVoiceoverAudio(doc as Parameters<typeof normalizeDocumentaryVoiceoverAudio>[0], { runtime });
        ops = diffLeaves(doc, normalized as Record<string, any>);
      } catch {
        docsSkipped += 1;
        continue;
      }
      if (ops.length) docsWithDiffs.add(id);
      for (const op of ops) {
        const pattern = collapseNormalizePath(op.p);
        const prevVal = op.pv;
        const cls = classifyNormalizeOp(op.p, prevVal);
        const statKey = `${cls}\0${pattern}`;
        let stat = byPattern.get(statKey);
        if (!stat) {
          stat = { pattern, cls, total: 0, local: 0, remote: 0, examples: [] };
          byPattern.set(statKey, stat);
        }
        stat.total += 1;
        stat[name] += 1;
        if (stat.examples.length < 3 && !stat.examples.includes(id)) {
          stat.examples.push(id);
        }
        byClass[cls] += 1;
        totalOps += 1;
      }
    }
  }

  const patterns = Array.from(byPattern.values()).sort(
    (a, b) => b.total - a.total || a.pattern.localeCompare(b.pattern),
  );

  if (json) {
    print(
      JSON.stringify({
        ok: true,
        docsChecked: docs.length,
        docsSkipped,
        docsWithDiffs: docsWithDiffs.size,
        totalOps,
        byClass,
        patterns,
      }),
    );
    return EXIT.OK;
  }

  print(
    `Normalización revisada: ${docs.length} docs (${docsWithDiffs.size} con cambios, ${docsSkipped} omitidos), ${totalOps} hojas distintas`,
  );
  if (!patterns.length) {
    print('Sin diferencias al ejecutar normalizeDocumentaryVoiceoverAudio en local y remoto.');
    return EXIT.OK;
  }
  print(
    `Por clase: url-runtime=${byClass['url-runtime']}  renumber=${byClass.renumber}  publish-metadata=${byClass['publish-metadata']}  other=${byClass.other}`,
  );
  print('\nPatrones (mayor conteo primero):');
  for (const p of patterns) {
    const ex = p.examples.length ? `  ej: ${p.examples.join(', ')}` : '';
    print(`  ${String(p.total).padStart(5)}  [${p.cls}]  ${p.pattern}  (local=${p.local}, remote=${p.remote})${ex}`);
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
  const atRev = args.values.get('rev');
  if (atRev !== undefined) {
    if (!p) throw new UsageError('get <id> <ruta> --rev N (el valor que tenía esa ruta en la rev N)');
    if (!/^\d+$/.test(atRev)) throw new UsageError('--rev debe ser un número');
    const r = await call(base, 'GET', `/api/docs/${encodeURIComponent(id)}/value`, {
      query: { path: formatPathArg(p), rev: atRev },
      timeoutMs: TIMEOUT_GET_MS,
    });
    const badR = failed(r, json);
    if (badR !== null || r.kind !== 'answer') return badR ?? EXIT.ERROR;
    const v = r.body.value;
    print(JSON.stringify({ rev: r.body.rev, value: v === undefined ? null : v, ...(r.body.exact === false ? { exact: false } : {}) }, json ? undefined : null, json ? undefined : 2));
    return EXIT.OK;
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

const NOT_APPLIED: Record<string, string> = {
  rejected: 'no se aplicó (conflicto o ruta que no se puede aplicar)',
  'not-saved': 'no se aplicó (no se pudo guardar)',
  unavailable: 'no se aplicó (no disponible)',
  noop: 'sin cambios',
  deleted: 'no se aplicó (borrado)',
  unknown: 'no se aplicó (no existe)',
};

/** import-foreign --apply, per doc: applied with its new rev, or why not (conflicts and skipped paths). */
function printApplied(applied: Record<string, any>) {
  for (const [doc, r] of Object.entries(applied)) {
    const status = String(r?.status);
    print(`${doc}: ${status === 'applied' ? `aplicado (rev ${r.rev})` : NOT_APPLIED[status] || status}`);
    for (const c of Array.isArray(r?.conflicts) ? r.conflicts : []) print(`  conflicto en ${c?.path}: ahora ${short(c?.current)}`);
    for (const s of Array.isArray(r?.skipped) ? r.skipped : []) print(`  omitida ${s?.path}: ${s?.reason}`);
  }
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

// ---- P3: exact writes (POST /api/docs/:id/tx) ----

const TX_REASON_ES: Record<string, string> = {
  prev: 'conflicto: ese dato cambió después de tu lectura',
  locked: 'el documental está cerrado (PRODUCTION_LOCKED): ese campo no se cambia (--unlock solo para abrirlo)',
  'needs-intent': 'vaciaría un texto largo o un prompt escrito: si es a propósito repite con --clear <campo>',
  'clip-missing': 'no hay ningún clip con ese número',
  'clip-replaced': 'el clip se regeneró después de tu lectura (otro id): vuelve a leerlo',
  'ambiguous-selector': 'hay varios clips con ese número: usa clips#N@k (k desde 1)',
};

function parseJsonArg(raw: string | undefined, what: string): unknown {
  if (raw === undefined) throw new UsageError(`falta ${what}`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`${what} debe ser JSON; un texto va entre comillas dobles: '"Roma antigua"'`);
  }
}

function writeGroup(args: Args, ops: unknown[]): Record<string, unknown> {
  const baseRev = args.values.get('base-rev');
  const prevCurrent = args.bools.has('prev-current');
  const force = args.bools.has('force');
  if (baseRev !== undefined && !/^\d+$/.test(baseRev)) throw new UsageError('--base-rev debe ser el número rev que dio get');
  const name = args.values.get('as');
  if (name !== undefined && !/^[\w.-]{1,40}$/.test(name)) throw new UsageError('--as: letras, números, punto o guion');
  const clear = args.values.get('clear');
  return {
    g: 'g1',
    src: `agent:${name || 'cli'}`,
    ...(prevCurrent ? { prevCurrent: true } : {}),
    ...(force ? { force: true } : {}),
    ...(clear || args.bools.has('unlock') ? { intent: { ...(clear ? { clear: clear.split(',').map((c) => c.trim()).filter(Boolean) } : {}), ...(args.bools.has('unlock') ? { unlock: true } : {}) } } : {}),
    ops,
  };
}

async function sendTx(base: URL, args: Args, id: string, groups: Record<string, unknown>[], opts: { dryRun?: boolean; needsBase?: boolean } = {}): Promise<number> {
  const json = args.bools.has('json');
  const baseRev = args.values.get('base-rev');
  if (opts.needsBase !== false && baseRev === undefined && !args.bools.has('prev-current') && !args.bools.has('force')) {
    throw new UsageError('falta --base-rev N (el rev que dio get); o --prev-current para comparar con el valor de ahora');
  }
  const clientId = `cli-${crypto.randomBytes(5).toString('hex')}`;
  const a = await call(base, 'POST', `/api/docs/${encodeURIComponent(id)}/tx`, {
    body: {
      txId: `${clientId}-1`,
      clientId,
      clientSeq: 1,
      ...(baseRev !== undefined ? { baseRev: Number(baseRev) } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      groups,
    },
    timeoutMs: TIMEOUT_WRITE_MS,
  });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  const b = a.body;
  if (json) print(JSON.stringify(b));
  let code: number = EXIT.OK;
  for (const r of (b.results || []) as any[]) {
    if (r.status === 'applied') {
      if (!json) print(`Aplicado (${r.g}): ${r.ops} cambio${r.ops === 1 ? '' : 's'} en ${id}, rev ${r.rev}`);
    } else if (r.status === 'noop') {
      if (!json) print(`Sin cambios (${r.g}): ya tenía ese valor`);
    } else if (r.status === 'would-apply') {
      if (!json) {
        print(`Se aplicaría (${r.g}):`);
        printOps(r.ops || []);
      }
    } else if (r.status === 'rejected') {
      const reasons = (r.reasons || []) as string[];
      if (!json) {
        eprint(`No aplicado (${r.g}): ${reasons.map((x) => TX_REASON_ES[x] || x).join('; ')}`);
        for (const c of (r.conflicts || []) as any[]) {
          const w = c.lastWriter ? ` — último cambio: ${c.lastWriter.origin} el ${fmtDate(c.lastWriter.at)} (rev ${c.lastWriter.rev})` : '';
          eprint(`  ${c.path}: ahora vale ${short(c.current)}${w}`);
        }
      }
      code = Math.max(code, reasons.includes('prev') ? EXIT.CONFLICT : EXIT.VALIDATION);
    }
  }
  if (!json && Array.isArray(b.dropped) && b.dropped.length) {
    eprint(`Ignorado (lo escribe solo el servidor): ${b.dropped.join(', ')}`);
  }
  return code;
}

async function cmdSet(base: URL, args: Args, del: boolean): Promise<number> {
  const [id, rawPath, rawValue, ...rest] = args.positional;
  if (!id || !rawPath || (del ? rawValue !== undefined : rawValue === undefined) || rest.length) {
    throw new UsageError(del ? 'del <id> <ruta> --base-rev N' : `set <id> <ruta> '<json>' --base-rev N`);
  }
  const p = parseLocalPath(rawPath);
  if (typeof p === 'string') {
    eprint(p);
    return EXIT.VALIDATION;
  }
  const op = del ? { op: 'del', path: p } : { op: 'set', path: p, value: parseJsonArg(rawValue, 'el valor') };
  return sendTx(base, args, id, [writeGroup(args, [op])]);
}

async function cmdClip(base: URL, args: Args): Promise<number> {
  const [id, sel, field, rawValue, ...rest] = args.positional;
  if (!id || !sel || !field || rawValue === undefined || rest.length) throw new UsageError(`clip <id> <n>[@k] <campo> '<json>' --base-rev N`);
  if (!/^\d+(@\d+)?$/.test(sel)) throw new UsageError('el clip va por número: 12 o 34@2');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new UsageError(`campo de clip no válido: ${field}`);
  const p = parseLocalPath(`clips#${sel}.${field}`);
  if (typeof p === 'string') {
    eprint(p);
    return EXIT.VALIDATION;
  }
  return sendTx(base, args, id, [writeGroup(args, [{ op: 'set', path: p, value: parseJsonArg(rawValue, 'el valor') }])]);
}

async function cmdLine(base: URL, args: Args): Promise<number> {
  const [id, label, text, ...rest] = args.positional;
  if (!id || !label || text === undefined || rest.length) throw new UsageError(`line <id> "Image 7" '<texto>' --base-rev N`);
  const m = /^\s*(Image|Clip)\s+0*(\d+)\s*$/i.exec(label);
  if (!m) throw new UsageError('la línea se nombra «Image N» o «Clip N»');
  const key = `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${Number(m[2])}`;
  let value: unknown = text;
  if (/^\s*"/.test(text)) {
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
  }
  return sendTx(base, args, id, [writeGroup(args, [{ op: 'line', path: ['rawClipsText', { line: key }], value }])]);
}

async function cmdApply(base: URL, args: Args): Promise<number> {
  const [id, file, ...rest] = args.positional;
  if (!id || !file || rest.length) throw new UsageError('apply <id> ops.json [--dry-run]');
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    eprint(`no se pudo leer ${file}: ${(err as Error).message}`);
    return EXIT.VALIDATION;
  }
  const groups: any[] = Array.isArray(parsed)
    ? [writeGroup(args, parsed)]
    : Array.isArray(parsed?.groups)
      ? parsed.groups.map((g: any, i: number) => ({ ...writeGroup(args, []), g: `g${i + 1}`, ...g }))
      : Array.isArray(parsed?.ops)
        ? [{ ...writeGroup(args, []), ...parsed }]
        : [];
  if (!groups.length || groups.some((g) => !Array.isArray(g.ops) || !g.ops.length)) {
    eprint('ops.json: una lista de operaciones, {"ops":[…]} o {"groups":[{"ops":[…]}]}');
    return EXIT.VALIDATION;
  }
  return sendTx(base, args, id, groups, { dryRun: args.bools.has('dry-run'), needsBase: false });
}

async function cmdReapply(base: URL, args: Args): Promise<number> {
  const json = args.bools.has('json');
  const [id, ...rest] = args.positional;
  if (!id || rest.length) throw new UsageError('reapply <conflictId>');
  const a = await call(base, 'POST', `/api/docs/conflicts/${encodeURIComponent(id)}/reapply`, {
    body: args.bools.has('force') ? { force: true } : {},
    timeoutMs: TIMEOUT_WRITE_MS,
  });
  const bad = failed(a, json);
  if (bad !== null || a.kind !== 'answer') return bad ?? EXIT.ERROR;
  const b = a.body;
  if (json) print(JSON.stringify(b));
  else if (b.status === 'noop') print(`Nada que aplicar: «${b.path}» ya tiene ese valor (rev ${b.rev ?? '?'}).`);
  else print(`Aplicado de nuevo: «${b.path}» en ${b.docId} (rev ${b.rev ?? '?'})`);
  return EXIT.OK;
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
  if (a.kind === 'answer' && !json && !(a.status >= 200 && a.status < 300)) {
    if (typeof a.body.copy === 'string') print(`Copia guardada: ${a.body.copy}`);
    // Each doc commits on its own: a refused or unsaved apply may still have changed (and pushed) other docs.
    if (a.body.applied && typeof a.body.applied === 'object') printApplied(a.body.applied);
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
    if (!Object.keys(applied).length) print(b.mensaje || 'Nada se aplicó.');
    printApplied(applied);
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

/** `guardRoots`: the fs guard's roots in test mode (a copy), null outside it (the live installation). */
async function cmdExportLive(args: Args, guardRoots: GuardRoots | null): Promise<number> {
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
  const storeDir = path.join(storeRoot, 'doc-store');
  if (!guardRoots) {
    // Outside test mode export-live acts on the live installation only (the §21 code revert): the default store root
    // (J34: the main checkout's server never uses another) and the live server's port, so the check below is the
    // server that reads the main checkout's files. A copy's store or port (the rehearsal) needs test mode, where the
    // relative targets are the copy's and the fs guard keeps the main checkout out of reach.
    const defaultRoot = defaultStoreRoot();
    const envRoot = String(process.env.HUELLAS_STORE_DIR || '').trim();
    const copyOnly: string[] = [];
    if (port !== DEFAULT_PORT) copyOnly.push(`--port ${port}`);
    if (args.values.has('store-dir') && !sameDir(storeRoot, defaultRoot)) copyOnly.push(`--store-dir ${storeRoot}`);
    else if (!args.values.has('store-dir') && envRoot && !sameDir(envRoot, defaultRoot)) copyOnly.push(`HUELLAS_STORE_DIR=${envRoot}`);
    if (copyOnly.length) {
      eprint(
        `${copyOnly.join(' y ')}: fuera del modo de prueba export-live solo usa el almacén de siempre y el puerto ${DEFAULT_PORT}; ` +
          'para exportar una copia usa el modo de prueba (HUELLAS_TEST_MODE=1 desde el worktree de la copia)'
      );
      return EXIT.VALIDATION;
    }
  } else {
    // Test mode: a write outside the copy would throw half-way through the export (after the store's meta.json);
    // refused before the store is opened.
    for (const p of [targetPath, mirrorPath, path.join(storeDir, 'meta.json')]) {
      if (p && isBlocked(p, guardRoots)) {
        eprint(`modo de prueba: escritura bloqueada: ${p} está fuera de la copia de prueba`);
        return EXIT.ERROR;
      }
    }
  }
  if (await portAnswers(port)) {
    eprint('el servidor está encendido: apágalo antes de exportar');
    return EXIT.ERROR;
  }
  const meta = readMetaReadOnly(storeDir);
  if (!meta) {
    eprint(`el almacén no tiene meta.json (${storeDir}): no hay nada que exportar`);
    return EXIT.ERROR;
  }
  if (meta.lastWriter === 'legacy') {
    // J8, DocStore.exportLive's own rule: the legacy writer saved edits that only data/live holds when data/live is not
    // a projection the store wrote (its sha256 is not in the ring); exporting the store would lose them. lastWriter
    // 'legacy' with data/live still in the ring (an earlier export, an `off` boot that wrote nothing) loses nothing.
    let liveText: string | null = null;
    try {
      liveText = fs.readFileSync(liveFile, 'utf8');
    } catch {}
    if (liveText === null) {
      eprint(`el modo antiguo guardó cambios en data/live, pero no se encuentra ${liveFile}: búscalo (o indica --live) antes de exportar`);
      return EXIT.CONFLICT;
    }
    const liveHash = crypto.createHash('sha256').update(liveText, 'utf8').digest('hex');
    const ring = Array.isArray(meta.projectionHashes) ? (meta.projectionHashes as Array<{ hash?: unknown }>) : [];
    if (!ring.some((r) => r?.hash === liveHash)) {
      eprint(`usa data/live: el modo antiguo guardó cambios (${liveFile} no es una proyección del almacén; un arranque en on los importa)`);
      return EXIT.CONFLICT;
    }
  }
  const foreignDir = path.join(storeRoot, 'foreign');
  const { DocStore, ExportMirrorError } = await import('../server/docStore/store');
  const { DocTombstones } = await import('../server/docTombstones');
  const { buildPublicDocsJson } = await import('../server/publicDocs');
  const { atomicTempTarget, sweepStaleTemps } = await import('../server/docStore/fsx');
  // export-3: a write of the target or the mirror killed before its rename (this command's, or the legacy writer's)
  // leaves `<name>.tmp.<pid>.<ms>.<n>` next to the file, up to its size, and no boot sweeps data/ or docs/data/. Only
  // after every refusal above, only the target's and the mirror's own names, and only a gone writer's temp older than
  // this process (fsx.sweepStaleTemps: never a live pid's).
  try {
    const swept = sweepStaleTemps(
      [targetPath, mirrorPath].filter((p): p is string => !!p).map((p) => atomicTempTarget(path.dirname(p), (b) => b === path.basename(p)))
    );
    if (swept.removed.length) {
      const shown = swept.removed.slice(0, 5);
      eprint(
        `temporales de escrituras interrumpidas borrados: ${swept.removed.length} (${(swept.bytes / 1048576).toFixed(1)} MB): ${shown.join(', ')}${swept.removed.length > shown.length ? ', …' : ''}`
      );
    }
  } catch (err) {
    eprint(`no se pudieron revisar los archivos temporales: ${(err as Error)?.message || err}`);
  }
  let r: ReturnType<typeof DocStore.exportLive>;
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
      targetPath,
      // F28: the mirror is the public copy of the exported list (no heavy media; Gate 5 J4), never the target's own
      // bytes, built as the GitHub push builds it: the audio-URL sanitizer runs too (export-1), so a doc the store
      // committed without the guard chain (restore, import-foreign --apply, undelete, the seed) reaches docs/data with
      // its URLs, productionType and publish metadata cleaned, as on GitHub. Guard-chain output normally passes that
      // sanitizer unchanged, and then these are the bytes writeDocumentaries puts in docs/data (the real data, 12/15:
      // identical). The store writes both and records both blobs as its own (G03).
      mirrorPath
        ? {
            path: mirrorPath,
            text: (exported: string) => buildPublicDocsJson(JSON.parse(exported), { fullLength: exported.length }),
          }
        : undefined
    );
  } catch (err) {
    if (err instanceof ExportMirrorError) {
      const why = (err.cause as Error)?.message || String(err.cause);
      eprint(
        err.targetWritten
          ? `se exportó ${targetPath}, pero no se pudo escribir el espejo ${mirrorPath}: ${why}`
          : `no se pudo escribir el espejo ${mirrorPath}: ${why} (no se escribió nada)`
      );
      return EXIT.ERROR;
    }
    eprint(`no se pudo exportar: ${(err as Error)?.message || err}`);
    return EXIT.ERROR;
  }
  const mirrorKept = r.mirror?.keptCopy || null;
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
        ...(r.mirror ? { mirrorHash: r.mirror.hash } : {}),
        ...(r.keptCopy ? { keptCopy: r.keptCopy } : {}),
        ...(mirrorKept ? { mirrorKeptCopy: mirrorKept } : {}),
      })
    );
    return EXIT.OK;
  }
  print(`Exportado: ${targetPath}`);
  if (mirrorPath) print(`Espejo: ${mirrorPath} (la copia pública que el modo antiguo escribe en docs/data)`);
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
  // 1 is a test copy and absent (or 0) the live installation; any other value would silently act on the real data.
  const testFlag = process.env.HUELLAS_TEST_MODE;
  if (testFlag !== undefined && testFlag !== '' && testFlag !== '0' && testFlag !== '1') {
    eprint(`HUELLAS_TEST_MODE=${testFlag}: debe ser 1 (una copia de prueba) o no estar`);
    return EXIT.VALIDATION;
  }
  let guardRoots: GuardRoots | null = null;
  if (isTestRun(process.env)) {
    // A test copy: first the server's own gate (server/testMode.ts, without PORT): a worktree, never the main
    // checkout, and a TMPDIR made for this run holding the store and data dirs. Then never the real server, the real
    // store or the main checkout.
    const gate = checkTestModeEnv(process.env, process.cwd(), undefined, { requirePort: false });
    if (!gate.ok) {
      for (const problem of gate.problems) eprint(`modo de prueba: ${problem}`);
      return EXIT.VALIDATION;
    }
    const port = base.port || (base.protocol === 'https:' ? '443' : '80');
    if (!process.env.HUELLAS_URL || port === String(DEFAULT_PORT) || !isLoopbackHost(base.hostname)) {
      eprint('modo de prueba: HUELLAS_URL debe apuntar a la copia en esta Mac (nunca al puerto 4200)');
      return EXIT.VALIDATION;
    }
    guardRoots = defaultGuardRoots(process.cwd(), process.env);
    installFsHardGuard(guardRoots);
  }
  try {
    switch (args.command) {
      case 'update-main': {
        // 12/19/2026: its own script (git + claude-lock + import-foreign), run as a child with the raw options
        const { spawnSync } = await import('node:child_process');
        const { fileURLToPath } = await import('node:url');
        const forward = [
          ...(args.values.get('owner') ? ['--owner', String(args.values.get('owner'))] : []),
          ...(args.bools.has('dry-run') ? ['--dry-run'] : []),
          ...(args.bools.has('backup-unknown') ? ['--backup-unknown'] : []),
        ];
        const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'update-main.mjs');
        const r = spawnSync(process.execPath, [script, ...forward], { stdio: 'inherit' });
        return r.status ?? 3;
      }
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
      case 'conflicts':
        return await cmdConflicts(base, args);
      case 'shadow-report':
        return await cmdShadowReport(base, args);
      case 'normalize-report':
        return await cmdNormalizeReport(base, args);
      case 'reapply':
        return await cmdReapply(base, args);
      case 'set':
        return await cmdSet(base, args, false);
      case 'del':
        return await cmdSet(base, args, true);
      case 'clip':
        return await cmdClip(base, args);
      case 'line':
        return await cmdLine(base, args);
      case 'apply':
        return await cmdApply(base, args);
      case 'export-live':
        return await cmdExportLive(args, guardRoots);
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
