/**
 * The store's owner and agent routes (sync plan §6.4; P1.3 design §17, §23.4), used by `npm run docs` (scripts/docs.ts).
 *
 * - LITERAL paths on a parameter named `app` (Gate 3). server.ts calls registerDocRoutes at module scope, where the
 *   P0 backup route was, so every route precedes bootstrap's static middleware and production catch-all.
 * - While the store is not on, the store routes answer 503 `store-off`. Exceptions: the conflicts view, the named
 *   backup and undelete (both keep today's legacy behaviour through deps, J25), and import-foreign, which keeps its
 *   copy in foreign/ in every mode (J7).
 * - A store-direct commit that applied something schedules the GitHub push through `live.afterDirectCommit` (J9):
 *   restore and import-foreign with apply here, undelete inside LiveDocs.undeleteDoc; dry runs and no-ops never.
 * - Bounded reads (J26): history through the store's `historyScan` (limit ≤ 500); restore and import-foreign refuse
 *   past the store's history budget («demasiado historial», 422); the conflicts view reads index lines, file
 *   listings and a file tail, never a body.
 *
 * User-facing strings are Spanish. No imports from server.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Express, Request, Response } from 'express';
import { formatPathArg, parsePathArg, PathSyntaxError } from '../src/sync/core/pathParse';
import { clipSlots, type LeafOp } from '../src/sync/core/leaves';
import { CLIPS_FIELD, isClipSelector, segmentKey, type Path } from '../src/sync/core/paths';
import type { JournalLine, OriginKind } from './docStore/journal';
import {
  StoreUnavailableError,
  TooMuchHistoryError,
  type CommitCtx,
  type Doc,
  type ForeignProposal,
  type OpsCommitResult,
} from './docStore/store';
import { currentRequestCtx, originFromCtx } from './docStore/origin';
import { writeForeignCopy } from './docStore/projection';
import { readNotSavedIndex, type NotSavedRingEntry } from './docsFile';

// ---------------------------------------------------------------------------------------------------------------
// interfaces (§23.4). `live` and `store` are the members these routes use: LiveDocs and DocStore satisfy them.
// ---------------------------------------------------------------------------------------------------------------

export interface DocIndexEntry {
  id: string;
  title: string;
  rev: number;
  updatedAt: string;
  unavailable?: true;
}

export interface DocRoutesStore {
  readonly seq: number;
  /** the pause reason ('' when writes are accepted) */
  readonly writesPaused: string | boolean;
  readonly degraded: string;
  readonly tombstones: { has(id: unknown): boolean };
  peek(id: string): Readonly<Doc> | undefined;
  getDoc(id: string): { rev: number; doc: Readonly<Doc>; docHash: string } | null;
  isUnavailable(id: string): boolean;
  docIndex(): DocIndexEntry[];
  historyScan(id: string, opts: { path?: Path; limit?: number; maxScan?: number }): { lines: JournalLine[]; truncated: boolean };
  restore(
    id: string,
    rev: number,
    opts: { paths?: Path[]; dryRun?: boolean },
    ctx: CommitCtx
  ): { ops: LeafOp[]; result?: OpsCommitResult; inexactPaths: Path[] };
  proposeForeignImport(text: string, opts?: { mtimeMs?: number; docId?: string }): ForeignProposal;
  applyForeignImport(proposal: ForeignProposal, opts: { paths: Path[]; force?: boolean }, ctx: CommitCtx): Record<string, OpsCommitResult>;
  projectionText(): string;
}

export interface DocRoutesLive {
  readonly storeOn: boolean;
  readonly outcome: string;
  readonly store: DocRoutesStore | null;
  applyWritesFlag(opts?: { mainCopies?: 'write' | 'idle' | 'never' }): void;
  undeleteDoc(id: string, ctx?: CommitCtx): { httpStatus: number; body: Record<string, unknown> };
  afterDirectCommit(result: { status: string } | null | undefined, ctx: CommitCtx): void;
  docsHealth(): unknown;
  /** the shared ring: the body, when kept, is only ever shown as a size */
  notSaved(): { entries(): ReadonlyArray<NotSavedRingEntry> };
  alerts(): ReadonlyArray<{ at: number; kind: string; message: string }>;
  status(): Record<string, unknown>;
}

export interface DocRoutesDeps {
  live: DocRoutesLive;
  /** isDirectLocalRequest (server.ts) */
  isLocal: (req: Request) => boolean;
  /** foreign/, not-saved/, doc-store/revert-detector.jsonl */
  storeRoot: string;
  docBackups: { createAsync(label: string, docsText: string, extras?: { tombstonesText?: string }): Promise<string> };
  /** docBackups.ts namedBackupLabel */
  namedBackupLabel: (raw: unknown) => string;
  tombstonesText: () => string;
  /** today's legacy backup body (server.ts POST /api/docs/backup): reads DOCS_FILE, docBackups.create */
  legacyBackup: (label: string) => { file: string; docs: number; health: unknown };
  /** today's legacy undelete body (server.ts POST /api/documentaries/:id/undelete after its localhost check) */
  legacyUndelete: (id: string) => { httpStatus: number; body: Record<string, unknown> };
  now?: () => number;
  log?: (msg: string) => void;
}

// ---------------------------------------------------------------------------------------------------------------
// limits and messages
// ---------------------------------------------------------------------------------------------------------------

const HISTORY_DEFAULT_LIMIT = 50;
const HISTORY_MAX_LIMIT = 500;
/** import-foreign: the file itself, and its text once gunzipped (a foreign/ copy can be imported back) */
const IMPORT_MAX_FILE_BYTES = 64 * 2 ** 20;
const IMPORT_MAX_TEXT_BYTES = 256 * 2 ** 20;
/** values bigger than this go out as {$bytes} in restore and import-foreign answers */
const ANSWER_VALUE_LIMIT = 4096;
const PROPOSAL_ITEMS_MAX = 1000;
const VIEW_NOT_SAVED_DAYS = 7;
const VIEW_NOT_SAVED_LINES = 500;
const VIEW_LATEST_MAX = 200;
const VIEW_FOREIGN_MAX = 300;
const VIEW_REVERT_LINES = 50;
const VIEW_REVERT_TAIL_BYTES = 256 * 1024;

const MSG_STORE_OFF = 'El almacén no está encendido';
const MSG_LOCAL_ONLY = 'Solo desde la Mac.';
const MSG_NOT_FOUND = 'Documental no encontrado.';
const MSG_DELETED = 'El documental está borrado (se recupera con npm run docs -- undelete <id>).';
const MSG_UNAVAILABLE = 'El documental no está disponible: su diario no se pudo leer (la lista sirve su última copia buena).';
const MSG_PAUSED = 'escrituras en pausa';
const MSG_TOO_MUCH = 'demasiado historial';
const MSG_HORIZON = 'fuera del horizonte del diario';
const MSG_NOT_SAVED = 'No se pudo guardar: el diario no se pudo escribir (o las escrituras se pausaron); nada cambió.';

// ---------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------

type Body = Record<string, unknown>;

function bodyOf(req: Request): Body {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {};
}

function fail(res: Response, status: number, error: string, mensaje?: string, extra?: Record<string, unknown>) {
  res.status(status).json({ ok: false, error, ...(mensaje ? { mensaje } : {}), ...(extra || {}) });
}

/** Doc ids as DocTombstones accepts them; never a bare dot name (the journal keeps one folder per id). */
export function validDocId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w.-]{1,120}$/.test(id) && !/^\.+$/.test(id);
}

function isTrue(v: unknown): boolean {
  return v === true || v === 'true' || v === 1 || v === '1';
}

function messageOf(err: unknown): string {
  return String((err as { message?: unknown })?.message || err);
}

function isTooMuchHistory(err: unknown): boolean {
  return err instanceof TooMuchHistoryError || (err as { name?: unknown } | null)?.name === 'TooMuchHistoryError';
}

/** «demasiado historial», with the store's detail when it gives one («demasiado historial (20 000 líneas)»). */
function tooMuchMessage(err: unknown): string {
  const m = messageOf(err);
  return m.startsWith(MSG_TOO_MUCH) ? m : MSG_TOO_MUCH;
}

function isStoreUnavailable(err: unknown): boolean {
  return err instanceof StoreUnavailableError || (err as { name?: unknown } | null)?.name === 'StoreUnavailableError';
}

/** The answer form of a value: as is up to 4 KB of JSON, else its size. */
function compactValue(v: unknown): unknown {
  if (v === undefined) return undefined;
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    return { $bytes: -1 };
  }
  if (json === undefined) return undefined;
  return json.length <= ANSWER_VALUE_LIMIT ? v : { $bytes: Buffer.byteLength(json, 'utf8') };
}

function compactOp(op: LeafOp): Record<string, unknown> {
  const out: Record<string, unknown> = { path: formatPathArg(op.p), k: op.k };
  if (op.pv !== undefined) out.pv = compactValue(op.pv);
  if (op.nv !== undefined) out.nv = compactValue(op.nv);
  return out;
}

function compactResult(r: OpsCommitResult): Record<string, unknown> {
  const out: Record<string, unknown> = { status: r.status };
  if (r.rev !== undefined) out.rev = r.rev;
  if (r.conflicts?.length) out.conflicts = r.conflicts.map((c) => ({ path: formatPathArg(c.path), current: compactValue(c.current) }));
  if (r.skipped?.length) out.skipped = r.skipped.map((s) => ({ path: formatPathArg(s.path), reason: s.reason }));
  return out;
}

/**
 * Paths from a body: CLI syntax strings or raw JSON arrays (a single string is one path). `null` paths → none.
 * A syntax error gives the parser's Spanish message.
 */
function parsePathList(raw: unknown): { paths: Path[] } | { error: string } {
  if (raw === undefined || raw === null) return { paths: [] };
  const list = Array.isArray(raw) ? raw : [raw];
  const paths: Path[] = [];
  for (const item of list) {
    const text = typeof item === 'string' ? item : Array.isArray(item) ? JSON.stringify(item) : null;
    if (text === null) return { error: '«paths» debe ser una lista de rutas (texto o lista JSON)' };
    try {
      paths.push(parsePathArg(text));
    } catch (err) {
      if (err instanceof PathSyntaxError) return { error: err.message };
      throw err;
    }
  }
  return { paths };
}

/**
 * A partial clip selector ({n} or {n, occ}, without the clip's id) gets the id of the clip that holds that slot in
 * the current doc. The slot key ignores ids, so matching is unchanged; a slot the doc no longer has stays as given.
 */
export function resolveClipIds(p: Path, doc: Readonly<Doc> | undefined | null): Path {
  if (!doc || p[0] !== CLIPS_FIELD || p.length < 2) return p;
  const seg = p[1];
  if (!isClipSelector(seg) || seg.id) return p;
  const slot = clipSlots((doc as Doc).clips)?.find((s) => s.key === segmentKey(seg));
  const id = slot && typeof slot.value.id === 'string' ? slot.value.id : '';
  return id ? [p[0], { ...seg, id }, ...p.slice(2)] : p;
}

/** limit from the query: absent → 50, clamped to 1..500; anything that is not a whole number → null. */
function parseLimit(raw: unknown): number | null {
  if (raw === undefined || raw === '') return HISTORY_DEFAULT_LIMIT;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return Math.min(n, HISTORY_MAX_LIMIT);
}

function parseRev(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------------------------------------------
// conflicts view (read-only HTML; listings, index lines and a file tail only)
// ---------------------------------------------------------------------------------------------------------------

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A time (ms or ISO text) in New York time; anything else '—'. */
function fmtDate(v: unknown): string {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v ? Date.parse(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleString('es-US', { timeZone: 'America/New_York' });
  } catch {
    return new Date(n).toISOString();
  }
}

function fmtBytes(n: unknown): string {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The label of a copy in foreign/: the file name without its time stamp, sha prefix, collision counter and extension
 * (projection.ts writeForeignCopy: `<label>-<ms>[-<sha12>][-<n>].json.gz`; DocsFileGuard: `<file>.unreadable-<iso>`).
 */
export function foreignLabel(name: string): string {
  let base = name.replace(/\.json\.gz$|\.gz$|\.json$/, '');
  const unreadable = /^(.+?)\.unreadable-[0-9TZ:.-]+$/.exec(base);
  if (unreadable) return `ilegible (${unreadable[1]})`;
  for (let i = 0; i < 4; i++) {
    const next = base
      .replace(/(-\d{10,}(?:-[0-9a-f]{12})?)-\d{1,4}$/, '$1')
      .replace(/-\d{10,}$/, '')
      .replace(/-\d{8}T\d{6,9}Z$/, '')
      .replace(/-[0-9a-f]{12}$/, '');
    if (next === base) break;
    base = next;
  }
  return base || name;
}

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function listDir(dir: string, accept: (name: string) => boolean): Array<{ name: string; size: number; mtimeMs: number }> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    if (!accept(name)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.isFile()) out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
}

/** The last `maxLines` whole lines of a file, newest first, reading at most `maxBytes` from its end. */
export function tailLines(file: string, maxLines: number, maxBytes: number): string[] {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const rows = buf.toString('utf8').split('\n');
    if (len < size) rows.shift(); // the first row is cut
    return rows.filter((r) => r.trim()).slice(-maxLines).reverse();
  } finally {
    fs.closeSync(fd);
  }
}

interface ViewSection {
  title: string;
  note?: string;
  head?: string[];
  rows?: string[][];
  error?: string;
  empty?: string;
}

function section(title: string, build: () => Omit<ViewSection, 'title'>): ViewSection {
  try {
    return { title, ...build() };
  } catch (err) {
    return { title, error: `no disponible: ${messageOf(err)}` };
  }
}

function renderSection(s: ViewSection): string {
  const parts = [`<h2>${esc(s.title)}</h2>`];
  if (s.note) parts.push(`<p class="note">${esc(s.note)}</p>`);
  if (s.error) parts.push(`<p class="err">${esc(s.error)}</p>`);
  else if (!s.rows?.length) parts.push(`<p class="empty">${esc(s.empty || 'Nada.')}</p>`);
  else {
    parts.push('<table><thead><tr>');
    for (const h of s.head || []) parts.push(`<th>${esc(h)}</th>`);
    parts.push('</tr></thead><tbody>');
    for (const row of s.rows) parts.push(`<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`);
    parts.push('</tbody></table>');
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------------------------------------------

export function registerDocRoutes(app: Express, deps: DocRoutesDeps): void {
  const now = () => (deps.now ? deps.now() : Date.now());
  const log = (msg: string) => (deps.log || ((m: string) => console.error(m)))(`[DocRoutes] ${msg}`);
  const foreignDir = path.join(deps.storeRoot, 'foreign');
  const storeIfOn = (): DocRoutesStore | null => (deps.live.storeOn ? deps.live.store : null);
  const storeOff = (res: Response) => fail(res, 503, 'store-off', MSG_STORE_OFF);
  const localOnly = (res: Response) => fail(res, 403, 'solo-local', MSG_LOCAL_ONLY);
  /** The request's origin (an agent for the CLI); restore and imports set their own kind, as the store does. */
  const ctxFor = (kind?: OriginKind): CommitCtx => {
    const origin = originFromCtx(currentRequestCtx(), 'agent');
    return { origin: kind ? { ...origin, kind } : origin };
  };
  // Restore and import commit straight to the store: G02's kept copy of main goes in first, also while degraded
  const applyWritesFlag = () => {
    try {
      deps.live.applyWritesFlag({ mainCopies: 'write' });
    } catch (err) {
      log(`applyWritesFlag: ${messageOf(err)}`);
    }
  };
  const afterDirectCommit = (result: { status: string } | null | undefined, ctx: CommitCtx) => {
    try {
      deps.live.afterDirectCommit(result, ctx);
    } catch (err) {
      log(`afterDirectCommit: ${messageOf(err)}`);
    }
  };
  /** Express 4 does not catch a throw or a rejection: every handler answers, at worst 500. */
  const guarded =
    (name: string, handler: (req: Request, res: Response) => void | Promise<void>) => (req: Request, res: Response) => {
      const onError = (err: unknown) => {
        log(`${name}: ${messageOf(err)}`);
        if (!res.headersSent) fail(res, 500, 'internal', `Error interno (${name}): ${messageOf(err)}`);
      };
      try {
        const r = handler(req, res);
        if (r && typeof (r as Promise<void>).then === 'function') (r as Promise<void>).catch(onError);
      } catch (err) {
        onError(err);
      }
    };

  // GET /api/docs → {ok, seq, docs}
  app.get('/api/docs', guarded('list', (_req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    res.json({ ok: true, seq: store.seq, docs: store.docIndex() });
  }));

  // Read-only Spanish page: what was not applied and what was set aside. Registered before /api/docs/:id.
  app.get('/api/docs/conflicts/view', guarded('conflicts-view', (_req, res) => {
    const live = deps.live;
    const at = now();
    const sections: ViewSection[] = [];
    sections.push(
      section('Avisos al dueño', () => {
        const alerts = [...live.alerts()].sort((a, b) => b.at - a.at);
        return {
          head: ['Fecha', 'Tipo', 'Mensaje'],
          rows: alerts.map((a) => [esc(fmtDate(a.at)), esc(a.kind), esc(a.message)]),
          empty: 'Ningún aviso.',
        };
      })
    );
    sections.push(
      section('GitHub', () => {
        const gh = (live.status() as { github?: Record<string, unknown> })?.github;
        const show = (k: string, v: unknown) =>
          v === null || v === undefined || v === '' ? '—' : /(Since|At)$/.test(k) ? fmtDate(v) : typeof v === 'object' ? JSON.stringify(v) : v;
        const rows = gh && typeof gh === 'object' ? Object.entries(gh).map(([k, v]) => [esc(k), esc(show(k, v))]) : [];
        return { head: ['Dato', 'Valor'], rows, empty: 'Sin datos de GitHub.' };
      })
    );
    sections.push(
      section(`Registro de no guardados (últimos ${VIEW_NOT_SAVED_DAYS} días, hasta ${VIEW_NOT_SAVED_LINES})`, () => {
        const lines = readNotSavedIndex(deps.storeRoot, {
          sinceMs: at - VIEW_NOT_SAVED_DAYS * 24 * 3600 * 1000,
          limit: VIEW_NOT_SAVED_LINES,
        });
        return {
          note: 'Solo el índice: los cuerpos se quedan en not-saved/ (archivo y posición).',
          head: ['Fecha', 'Motivo', 'Documental', 'Ruta', 'Tamaño', 'Archivo'],
          rows: lines.map((l) => [
            esc(fmtDate(l.at)),
            esc(l.reason),
            esc(l.docId || '—'),
            esc(l.route || '—'),
            esc(fmtBytes(l.bytes)),
            esc(l.file ? `${path.basename(l.file)} @${l.offset}` : '—'),
          ]),
          empty: 'Nada sin guardar en estos días.',
        };
      })
    );
    sections.push(
      section('Últimos valores rechazados por documental (not-saved/latest/)', () => {
        const files = listDir(path.join(deps.storeRoot, 'not-saved', 'latest'), (n) => n.endsWith('.json'));
        return {
          head: ['Documental', 'Tamaño', 'Fecha', 'Archivo'],
          rows: files.slice(0, VIEW_LATEST_MAX).map((f) => [
            esc(decodeName(f.name.replace(/\.json$/, ''))),
            esc(fmtBytes(f.size)),
            esc(fmtDate(f.mtimeMs)),
            esc(f.name),
          ]),
          note: files.length > VIEW_LATEST_MAX ? `${files.length} archivos; se muestran los ${VIEW_LATEST_MAX} más recientes.` : undefined,
          empty: 'Ninguno.',
        };
      })
    );
    sections.push(
      section('En memoria (últimos no guardados de este arranque)', () => {
        const entries = [...live.notSaved().entries()].sort((a, b) => b.at - a.at);
        return {
          note: 'El cuerpo, cuando se guarda aquí, se muestra solo como tamaño.',
          head: ['Fecha', 'Motivo', 'Documental', 'Ruta', 'Tamaño', 'Archivo', 'Cuerpo en memoria'],
          rows: entries.map((e) => [
            esc(fmtDate(e.at)),
            esc(e.reason),
            esc(e.docId || '—'),
            esc(e.route || '—'),
            esc(fmtBytes(e.bytes)),
            esc(e.file ? path.basename(e.file) : '—'),
            esc(typeof e.body === 'string' ? fmtBytes(Buffer.byteLength(e.body, 'utf8')) : '—'),
          ]),
          empty: 'Nada en memoria.',
        };
      })
    );
    sections.push(
      section('Copias en foreign/ (más recientes primero)', () => {
        const files = listDir(foreignDir, () => true);
        return {
          note: `${foreignDir}${files.length > VIEW_FOREIGN_MAX ? ` · ${files.length} archivos; se muestran los ${VIEW_FOREIGN_MAX} más recientes` : ''}`,
          head: ['Fecha', 'Etiqueta', 'Tamaño', 'Archivo'],
          rows: files.slice(0, VIEW_FOREIGN_MAX).map((f) => [
            esc(fmtDate(f.mtimeMs)),
            esc(foreignLabel(f.name)),
            esc(fmtBytes(f.size)),
            esc(f.name),
          ]),
          empty: 'Ninguna copia.',
        };
      })
    );
    sections.push(
      section(`Detector de reversiones (últimas ${VIEW_REVERT_LINES} líneas)`, () => {
        const rows = tailLines(path.join(deps.storeRoot, 'doc-store', 'revert-detector.jsonl'), VIEW_REVERT_LINES, VIEW_REVERT_TAIL_BYTES).map(
          (row) => {
            try {
              const h = JSON.parse(row);
              const p = Array.isArray(h?.path) ? formatPathArg(h.path) : String(h?.path ?? '');
              return [
                esc(fmtDate(h?.at)),
                esc(h?.docId),
                esc(p),
                esc(`${h?.prevRev ?? '?'} → ${h?.rev ?? '?'}`),
                esc(`${h?.prevOriginKey ?? '?'} → ${h?.originKey ?? '?'}`),
                esc(h?.restartWindow ? 'sí' : 'no'),
              ];
            } catch {
              return [esc('—'), esc(row.slice(0, 300)), '', '', '', ''];
            }
          }
        );
        return {
          head: ['Fecha', 'Documental', 'Ruta', 'Rev', 'Origen', 'Tras reinicio'],
          rows,
          empty: 'Ninguna reversión detectada.',
        };
      })
    );
    const storeState = live.storeOn ? 'almacén encendido' : 'almacén apagado';
    const html = [
      '<!doctype html><html lang="es"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>Huellas Master — cambios no aplicados</title>',
      '<style>body{font:14px -apple-system,system-ui,sans-serif;margin:16px;color:#222}h1{font-size:20px}',
      'h2{font-size:16px;margin-top:24px}table{border-collapse:collapse;width:100%;font-size:12px}',
      'th,td{border:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top;word-break:break-all}',
      'th{background:#f4f4f4}.note,.meta{color:#666;font-size:12px}.err{color:#b00}.empty{color:#888}</style>',
      '</head><body>',
      '<h1>Cambios no aplicados y copias apartadas</h1>',
      `<p class="meta">Modo: ${esc(live.outcome)} · ${esc(storeState)} · solo lectura · generado ${esc(fmtDate(at))} (hora de Nueva York)</p>`,
      ...sections.map(renderSection),
      '</body></html>',
    ].join('');
    res.set('Cache-Control', 'no-store').type('html').send(html);
  }));

  // GET /api/docs/:id → {ok, rev, docHash, doc}; 404 unknown, 410 deleted, 503 unavailable
  app.get('/api/docs/:id', guarded('get', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    if (!validDocId(id)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${id}»`);
    if (store.tombstones.has(id)) return fail(res, 410, 'deleted', MSG_DELETED);
    if (store.isUnavailable(id)) return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
    const got = store.getDoc(id);
    if (!got) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    res.json({ ok: true, rev: got.rev, docHash: got.docHash, doc: got.doc });
  }));

  // GET /api/docs/:id/history?path=<CLI syntax>&limit=N → {ok, docId, lines, truncated}, newest first
  app.get('/api/docs/:id/history', guarded('history', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    if (!validDocId(id)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${id}»`);
    const rawPath = req.query.path;
    if (rawPath !== undefined && typeof rawPath !== 'string') return fail(res, 400, 'invalid-path', 'Ruta no válida: se espera una sola «path»');
    const limit = parseLimit(req.query.limit);
    if (limit === null) return fail(res, 400, 'invalid-limit', `«limit» debe ser un número entero entre 1 y ${HISTORY_MAX_LIMIT}`);
    const deleted = store.tombstones.has(id);
    const current = store.peek(id);
    let p: Path | undefined;
    if (typeof rawPath === 'string' && rawPath.trim()) {
      const parsed = parsePathList(rawPath);
      if ('error' in parsed) return fail(res, 400, 'invalid-path', parsed.error);
      p = resolveClipIds(parsed.paths[0], current);
    }
    let scan: { lines: JournalLine[]; truncated: boolean };
    try {
      scan = store.historyScan(id, { ...(p ? { path: p } : {}), limit });
    } catch (err) {
      if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err));
      throw err;
    }
    if (!scan.lines.length && !current && !deleted && !store.isUnavailable(id)) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    res.json({ ok: true, docId: id, lines: scan.lines, truncated: scan.truncated, ...(deleted ? { deleted: true } : {}) });
  }));

  // POST /api/docs/:id/restore {rev, paths?, dryRun?} → {ok, status, rev?, ops, inexactPaths}. Mac only.
  app.post('/api/docs/:id/restore', guarded('restore', (req, res) => {
    if (!deps.isLocal(req)) return localOnly(res);
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    if (!validDocId(id)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${id}»`);
    const body = bodyOf(req);
    const rev = parseRev(body.rev);
    if (rev === null) return fail(res, 400, 'invalid-rev', '«rev» debe ser un número entero (la rev a la que se vuelve)');
    const parsed = parsePathList(body.paths);
    if ('error' in parsed) return fail(res, 400, 'invalid-path', parsed.error);
    const dryRun = isTrue(body.dryRun);
    if (store.tombstones.has(id)) return fail(res, 410, 'deleted', MSG_DELETED);
    if (store.isUnavailable(id)) return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
    const current = store.peek(id);
    if (!current) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    if (!dryRun) {
      // Paused refuses before anything is attempted; degraded is attempted (J4): a good append clears it.
      applyWritesFlag();
      if (store.writesPaused) return fail(res, 503, 'paused', MSG_PAUSED);
    }
    const paths = parsed.paths.map((p) => resolveClipIds(p, current));
    const ctx = ctxFor('restore');
    let out: ReturnType<DocRoutesStore['restore']>;
    try {
      out = store.restore(id, rev, { ...(paths.length ? { paths } : {}), dryRun }, ctx);
    } catch (err) {
      if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err));
      if (isStoreUnavailable(err)) return fail(res, 503, 'not-saved', `${MSG_NOT_SAVED} (${messageOf(err)})`);
      throw err;
    }
    const ops = out.ops.map(compactOp);
    const inexactPaths = out.inexactPaths.map((p) => formatPathArg(p));
    const result = out.result;
    const currentRev = () => store.getDoc(id)?.rev;
    if (!result) {
      res.json({ ok: true, status: dryRun ? 'dry-run' : 'noop', rev: currentRev(), ops, inexactPaths });
      return;
    }
    switch (result.status) {
      case 'applied':
        afterDirectCommit(result, ctx);
        res.json({ ok: true, ...compactResult(result), ops, inexactPaths });
        return;
      case 'noop':
        res.json({ ok: true, status: 'noop', rev: result.rev ?? currentRev(), ops, inexactPaths });
        return;
      case 'rejected': {
        // The store refuses a rev older than the journal it keeps with no ops and nothing to report (§3.9).
        const beyond =
          (result as { beyondHorizon?: boolean }).beyondHorizon === true ||
          (!result.conflicts?.length && !result.skipped?.length && !out.ops.length);
        if (beyond) return fail(res, 422, 'beyond-horizon', MSG_HORIZON, { status: 'rejected', ops, inexactPaths });
        return fail(res, 409, 'conflict', 'Conflicto: el documental cambió mientras se restauraba; nada se aplicó.', {
          ...compactResult(result),
          ops,
          inexactPaths,
        });
      }
      case 'deleted':
        return fail(res, 410, 'deleted', MSG_DELETED);
      case 'unknown':
        return fail(res, 422, 'not-at-rev', `El documental no existía en la rev ${rev}.`);
      case 'unavailable':
        return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
      case 'not-saved':
        // A failed append (the store went degraded) or a pause that began meanwhile: nothing was applied.
        return store.writesPaused ? fail(res, 503, 'paused', MSG_PAUSED) : fail(res, 503, 'not-saved', MSG_NOT_SAVED);
      default:
        return fail(res, 500, 'internal', `Resultado inesperado: ${String(result.status)}`);
    }
  }));

  // POST /api/docs/import-foreign {file, docId?, paths?, apply?, force?}. Mac only. A copy in foreign/ first, always.
  app.post('/api/docs/import-foreign', guarded('import-foreign', (req, res) => {
    if (!deps.isLocal(req)) return localOnly(res);
    const body = bodyOf(req);
    const file = body.file;
    if (typeof file !== 'string' || !file || !path.isAbsolute(file)) {
      return fail(res, 400, 'invalid-file', '«file» debe ser la ruta absoluta de un archivo');
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch (err: any) {
      return fail(res, 400, 'invalid-file', err?.code === 'ENOENT' ? `El archivo no existe: ${file}` : `No se puede leer ${file}: ${messageOf(err)}`);
    }
    if (!st.isFile()) return fail(res, 400, 'invalid-file', `No es un archivo normal: ${file}`);
    if (st.size > IMPORT_MAX_FILE_BYTES) return fail(res, 400, 'invalid-file', `El archivo pasa de 64 MB (${fmtBytes(st.size)})`);
    let raw: Buffer;
    try {
      raw = fs.readFileSync(file);
    } catch (err) {
      return fail(res, 400, 'invalid-file', `No se puede leer ${file}: ${messageOf(err)}`);
    }
    // A gzip file (a copy from foreign/ or a backup) is imported by its text.
    let text: string | null = null;
    let decodeError = '';
    if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        text = zlib.gunzipSync(raw, { maxOutputLength: IMPORT_MAX_TEXT_BYTES }).toString('utf8');
      } catch (err) {
        decodeError = `no se pudo descomprimir (${messageOf(err)})`;
      }
    } else {
      text = raw.toString('utf8');
    }
    let copy: string;
    try {
      copy = writeForeignCopy(foreignDir, text ?? raw, 'import-foreign', { now });
    } catch (err) {
      return fail(res, 500, 'copy-failed', `No se pudo guardar la copia en foreign/: ${messageOf(err)}`);
    }
    const outcome = deps.live.outcome;
    const store = storeIfOn();
    if (!store) {
      res.json({ ok: true, copy, outcome, proposal: null, reason: 'store-off', mensaje: 'copia guardada; el almacén no está encendido' });
      return;
    }
    if (text === null) return fail(res, 400, 'invalid-file', `El archivo no es un JSON legible: ${decodeError}`, { copy, outcome });
    const docId = body.docId;
    if (docId !== undefined && docId !== null && docId !== '' && !validDocId(docId)) {
      return fail(res, 400, 'invalid-id', `Id de documental inválido: «${String(docId)}»`, { copy, outcome });
    }
    const apply = isTrue(body.apply);
    const force = isTrue(body.force);
    const parsed = parsePathList(body.paths);
    if ('error' in parsed) return fail(res, 400, 'invalid-path', parsed.error, { copy, outcome });
    if (apply && !parsed.paths.length) return fail(res, 400, 'paths-required', '--apply necesita --paths', { copy, outcome });
    let proposal: ForeignProposal;
    try {
      proposal = store.proposeForeignImport(text, { mtimeMs: st.mtimeMs, ...(typeof docId === 'string' && docId ? { docId } : {}) });
    } catch (err) {
      if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err), { copy, outcome });
      if (err instanceof SyntaxError || /lista de documentales/.test(messageOf(err))) {
        return fail(res, 400, 'invalid-file', `El archivo no es una lista de documentales válida: ${messageOf(err)}`, { copy, outcome });
      }
      throw err;
    }
    const items = proposal.items.slice(0, PROPOSAL_ITEMS_MAX).map((it) => ({
      docId: it.docId,
      path: formatPathArg(it.path),
      direction: it.direction,
      note: it.note,
      ...(it.op.nv !== undefined ? { value: compactValue(it.op.nv) } : { removed: true }),
      ...(it.current !== undefined ? { current: compactValue(it.current) } : {}),
    }));
    const proposalAnswer = {
      baseSeq: proposal.baseSeq,
      baseSource: proposal.baseSource,
      fileOlderThanLive: proposal.fileOlderThanLive,
      itemsTotal: proposal.items.length,
      items,
      ...(proposal.items.length > PROPOSAL_ITEMS_MAX ? { itemsTruncated: true } : {}),
    };
    if (!apply) {
      res.json({ ok: true, copy, outcome, proposal: proposalAnswer });
      return;
    }
    // The store's own refusals, stated up front with their Spanish messages (validation, exit 3 in the CLI).
    if (!force && proposal.baseSource === 'main-blob') {
      return fail(res, 400, 'main-blob', 'el archivo es una versión de GitHub; usa --force si de verdad quieres aplicarlo', {
        copy,
        outcome,
        proposal: proposalAnswer,
      });
    }
    if (!force && proposal.items.some((i) => i.direction === 'file-older')) {
      return fail(res, 400, 'file-older', 'el archivo es más viejo que lo actual en alguna ruta; usa --force para aplicarlo igualmente', {
        copy,
        outcome,
        proposal: proposalAnswer,
      });
    }
    applyWritesFlag();
    if (store.writesPaused) return fail(res, 503, 'paused', MSG_PAUSED, { copy, outcome });
    const ctx = ctxFor('external-import');
    let results: Record<string, OpsCommitResult>;
    try {
      results = store.applyForeignImport(proposal, { paths: parsed.paths, force }, ctx);
    } catch (err) {
      if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err), { copy, outcome });
      if (isStoreUnavailable(err)) return fail(res, 503, 'not-saved', `${MSG_NOT_SAVED} (${messageOf(err)})`, { copy, outcome });
      if (/--force|--paths/.test(messageOf(err))) return fail(res, 400, 'invalid-apply', messageOf(err), { copy, outcome });
      throw err;
    }
    const applied: Record<string, Record<string, unknown>> = {};
    const docsBy = new Map<string, string[]>();
    for (const [doc, r] of Object.entries(results)) {
      applied[doc] = compactResult(r);
      docsBy.set(r.status, [...(docsBy.get(r.status) || []), doc]);
      if (r.status === 'applied') afterDirectCommit(r, ctx);
    }
    const extra = { copy, outcome, proposal: proposalAnswer, applied };
    // Each doc commits on its own, so a refusal can come with docs that did change (and go to GitHub): every answer
    // names both sides.
    const ids = (status: string) => (docsBy.get(status) || []).join(', ');
    const appliedNote = docsBy.has('applied') ? ` Sí se aplicó (y se subirá a GitHub) en: ${ids('applied')}.` : ' Nada se aplicó.';
    if (docsBy.has('not-saved')) {
      const why = 'el diario no se pudo escribir (o las escrituras se pausaron); ahí nada cambió.';
      return fail(res, 503, 'not-saved', `No se pudo guardar en ${ids('not-saved')}: ${why}${appliedNote}`, extra);
    }
    if (docsBy.has('unavailable')) {
      return fail(res, 503, 'unavailable', `No disponible: ${ids('unavailable')} (su diario no se pudo leer); ahí nada cambió.${appliedNote}`, extra);
    }
    if (docsBy.has('rejected')) {
      const why = 'alguna ruta no se pudo aplicar (sus conflictos y rutas omitidas van en applied); ese documental no se tocó.';
      return fail(res, 409, 'conflict', `Conflicto en ${ids('rejected')}: ${why}${appliedNote}`, extra);
    }
    res.json({
      ok: true,
      ...extra,
      ...(Object.keys(applied).length
        ? {}
        : {
            mensaje:
              'Nada se aplicó: ninguna ruta de --paths coincide con un cambio aplicable de la propuesta (un documental que no existe ahora no se importa).',
          }),
    });
  }));

  // POST /api/docs/backup {label} (P0.2 route, moved here, J25). Mac only.
  app.post('/api/docs/backup', guarded('backup', async (req, res) => {
    if (!deps.isLocal(req)) {
      res.status(403).json({ ok: false, error: MSG_LOCAL_ONLY });
      return;
    }
    try {
      const label = deps.namedBackupLabel(bodyOf(req).label || 'manual');
      const store = storeIfOn();
      if (store) {
        // The store's bytes (the cached projection) plus the tombstones; gzip and write off the event loop (J29).
        const text = store.projectionText();
        const docs = store.docIndex().length;
        const file = await deps.docBackups.createAsync(label, text, { tombstonesText: deps.tombstonesText() });
        // `health` keeps today's string form ('ok' / 'degraded'), as the legacy answer and docs-backup.mjs read it.
        const h = deps.live.docsHealth() as { health?: unknown } | string | null;
        const health = h && typeof h === 'object' && typeof h.health === 'string' ? h.health : h;
        res.json({ ok: true, file, docs, health, source: 'store' });
        return;
      }
      const r = deps.legacyBackup(label);
      res.json({ ok: true, file: r.file, docs: r.docs, health: r.health, source: 'legacy' });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  }));

  // POST /api/documentaries/:id/undelete (P0.3 route, moved here, J25). Mac only.
  app.post('/api/documentaries/:id/undelete', guarded('undelete', (req, res) => {
    if (!deps.isLocal(req)) {
      res.status(403).json({ ok: false, error: MSG_LOCAL_ONLY });
      return;
    }
    const id = String(req.params.id || '');
    if (deps.live.storeOn && deps.live.store) {
      // LiveDocs reads the pause flag, answers paused (503), a failed append (503) and the full disk (500), and
      // schedules the push after an applied undelete itself (afterDirectCommit, J9): its answer goes out as is.
      const r = deps.live.undeleteDoc(id, ctxFor());
      res.status(r.httpStatus).json(r.body);
      return;
    }
    const r = deps.legacyUndelete(id);
    res.status(r.httpStatus).json(r.body);
  }));
}
