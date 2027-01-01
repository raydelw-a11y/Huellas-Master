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
import { clipSlots, getLeafValue, type LeafOp } from '../src/sync/core/leaves';
import { canonicalJson, hashValue } from '../src/sync/core/canonical';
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
import { type NotSavedRingEntry } from './docsFile';
import { fmtBytes, renderConflictsView } from './docConflictsView';
import type { ConflictEntry, ConflictQuery } from './docStore/conflictStore';
import type { DocEventBus } from './docStore/events';
import {
  GeminiJobIdConflictError,
  GeminiJobStore,
  isValidGeminiJobId,
  normalizeTargetPath,
  type GeminiJobStatus,
} from './docStore/geminiJobs';
import {
  isValidEnvelopeId,
  MailboxEnvelopeConflictError,
  OfflineMailboxStore,
} from './docStore/mailbox';
import { reapplyOps } from './docStore/reapply';
import { parseTxPath, planGroup, promptsSaidBy, withPromptFollowers, type TxGroupIn } from './docStore/tx';
import {
  AutoVsUserGuard,
  buildCatchUp,
  buildStoredDiffs,
  type LegacyMergers,
} from './docStore/p61Ops';
import type { LeafIndex } from './docStore/index';
import {
  SHADOW_MAX_BODY_BYTES,
  validateShadowPost,
  type DayShadowSummary,
  type DiagnosticsShadowSummary,
  type ShadowPost,
} from './docStore/clientShadow';
import { echoMode, type ClientOpsMode, type SyncFlags } from './docStore/flags';

// Kept importable from here (tests and earlier callers).
export { foreignLabel, tailLines } from './docConflictsView';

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
  peekAll?(): ReadonlyArray<Readonly<Doc>>;
  readonly index?: LeafIndex;
  getDoc(id: string): { rev: number; doc: Readonly<Doc>; docHash: string } | null;
  isUnavailable(id: string): boolean;
  docIndex(): DocIndexEntry[];
  historyScan(id: string, opts: { path?: Path; limit?: number; maxScan?: number }): { lines: JournalLine[]; truncated: boolean };
  restore(
    id: string,
    rev: number,
    opts: { paths?: Path[]; dryRun?: boolean; finish?: (before: Record<string, unknown>, ops: LeafOp[]) => LeafOp[] },
    ctx: CommitCtx
  ): { ops: LeafOp[]; result?: OpsCommitResult; inexactPaths: Path[] };
  /** P3: a new doc (POST /api/docs/create); refuses an existing or tombstoned id */
  createDoc?(doc: Doc, ctx: CommitCtx): OpsCommitResult;
  /** P3: the doc as it was at a rev (CLI --base-rev) */
  docAtRev?(id: string, rev: number, opts?: { paths?: Path[] }): { doc: Doc | null; exact: boolean; inexactPaths: Path[]; beyondHorizon?: boolean };
  /** P2.3 reapply: checked ops on the current doc */
  commitDocOps?(id: string, ops: ReadonlyArray<LeafOp>, ctx: CommitCtx, opts: { mode: 'checked' | 'force'; mark?: 'restore' }): OpsCommitResult;
  proposeForeignImport(text: string, opts?: { mtimeMs?: number; docId?: string }): ForeignProposal;
  applyForeignImport(proposal: ForeignProposal, opts: { paths: Path[]; force?: boolean }, ctx: CommitCtx): Record<string, OpsCommitResult>;
  projectionText(): string;
}

export interface DocRoutesLive {
  readonly storeOn: boolean;
  readonly outcome: string;
  readonly store: DocRoutesStore | null;
  /** P8-1: live commit event bus for GET /api/docs/events (read-only SSE). */
  readonly events?: DocEventBus;
  applyWritesFlag(opts?: { mainCopies?: 'write' | 'idle' | 'never' }): void;
  undeleteDoc(id: string, ctx?: CommitCtx): { httpStatus: number; body: Record<string, unknown> };
  afterDirectCommit(result: { status: string } | null | undefined, ctx: CommitCtx): void;
  docsHealth(): unknown;
  /** the shared ring: the body, when kept, is only ever shown as a size */
  notSaved(): { entries(): ReadonlyArray<NotSavedRingEntry> };
  alerts(): ReadonlyArray<{ at: number; kind: string; message: string }>;
  status(): Record<string, unknown>;
  /** P2.1 L2 (LiveDocs): GET /api/docs/diagnostics */
  diagnostics?(days?: number): Record<string, unknown>;
  /** P2.1 L2 (LiveDocs): GET /api/docs/conflicts and the view's «Registro técnico» */
  conflicts?(q: Omit<ConflictQuery, 'nowMs'>): { entries: ConflictEntry[]; truncated: boolean };
  /** P2.2b (LiveDocs): POST /api/docs/not-saved keeps a tab's unsaved change in not-saved/ (and the ring) */
  recordNotSaved?(entry: { reason: string; route?: string; docId?: string; body?: unknown; patchKeys?: string[] }): {
    ok: boolean;
    file: string | null;
  };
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
  /** P5: client shadow telemetry recorder (observation only) */
  clientShadow?: {
    mode(): ClientOpsMode;
    ingest(post: ShadowPost): { ok: true; clientOps: ClientOpsMode; accepted: number };
    getDaySummary(day?: string): DayShadowSummary | null;
    diagnosticsSummary(): DiagnosticsShadowSummary;
  };
  /** P9-1: optional injectable GeminiJobStore (default: HUELLAS_STORE_ROOT/gemini-jobs). */
  geminiJobs?: GeminiJobStore;
  /** P10.1: optional injectable OfflineMailboxStore (default: HUELLAS_STORE_ROOT/mailbox). */
  mailbox?: OfflineMailboxStore;
  /** P6.1: per-request sync flags reader (`sync.autoVsUser`, default 'log') */
  flagsReader?: { read(): SyncFlags };
  /** P6.1: PUT's per-container merge functions injected from server.ts for `legacySet` */
  legacyMergers?: LegacyMergers;
  /** P6.1: optional injected guard (tests); defaults to a per-router instance */
  autoVsUserGuard?: AutoVsUserGuard;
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
// registration
// ---------------------------------------------------------------------------------------------------------------

export function registerDocRoutes(app: Express, deps: DocRoutesDeps): void {
  const now = () => (deps.now ? deps.now() : Date.now());
  const log = (msg: string) => (deps.log || ((m: string) => console.error(m)))(`[DocRoutes] ${msg}`);
  const autoVsUserGuard = deps.autoVsUserGuard || new AutoVsUserGuard();
  const foreignDir = path.join(deps.storeRoot, 'foreign');
  const geminiJobs = deps.geminiJobs ?? new GeminiJobStore({ jobsDir: path.join(deps.storeRoot, 'gemini-jobs'), now });
  const mailbox = deps.mailbox ?? new OfflineMailboxStore({ mailboxDir: path.join(deps.storeRoot, 'mailbox'), now });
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

  // GET /api/docs/events/status (P8-1): diagnostics for live SSE change stream. Registered before /api/docs/:id.
  app.get('/api/docs/events/status', guarded('events-status', (_req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (!deps.live.events) {
      return fail(res, 503, 'unavailable', 'El canal en vivo de cambios no está disponible en este servidor.');
    }
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      ...deps.live.events.status(store.seq),
    });
  }));

  // GET /api/docs/events?sinceSeq=N&docId=<id> (P8-1): Server-Sent Events stream of DocStore commits.
  // Registered before /api/docs/:id so "events" is never captured as a documentary id.
  app.get('/api/docs/events', guarded('events', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (!deps.live.events) {
      return fail(res, 503, 'unavailable', 'El canal en vivo de cambios no está disponible en este servidor.');
    }
    const docIdFilter = typeof req.query.docId === 'string' && req.query.docId.trim() ? req.query.docId.trim() : undefined;
    deps.live.events.attachSse(req, res, {
      currentStoreSeq: store.seq,
      docIdFilter,
    });
  }));

  // P10.1 & P10.3: Offline mailbox for changes saved from another device (e.g. iPhone while Mac slept).
  // Registered before /api/docs/:id so "mailbox" is never captured as a documentary id.
  app.get('/api/docs/mailbox/pending', guarded('mailbox-pending', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const docId = typeof req.query.docId === 'string' && req.query.docId.trim() ? req.query.docId.trim() : undefined;
    const includeTerminal = req.query.all === '1' || req.query.all === 'true';
    const envelopes = mailbox.listPending({ docId, includeTerminal });
    res.set('Cache-Control', 'no-store').json({ ok: true, count: envelopes.length, envelopes });
  }));

  app.post('/api/docs/mailbox/ingest', guarded('mailbox-ingest', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    deps.live.applyWritesFlag();
    if (store.writesPaused) {
      return fail(res, 503, 'writes-paused', 'Las escrituras del almacén están pausadas.');
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const result = mailbox.ingest(body, store, (commitRes, ctx) => deps.live.afterDirectCommit(commitRes, ctx));
      if (result.ok === false) {
        return fail(res, result.statusCode, result.code, result.message);
      }
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        record: result.record,
        ...(typeof result.rev === 'number' ? { rev: result.rev } : {}),
      });
    } catch (err: any) {
      if (err instanceof MailboxEnvelopeConflictError || err?.code === 'envelope-id-conflict') {
        return fail(res, 409, 'envelope-id-conflict', String(err?.message || err));
      }
      return fail(res, 400, 'bad-request', String(err?.message || err));
    }
  }));

  app.post('/api/docs/mailbox/:envelopeId/resolve', guarded('mailbox-resolve', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (!deps.isLocal(req)) return fail(res, 403, 'local-only', 'Solo la Mac local puede resolver sobres pendientes del buzón.');
    deps.live.applyWritesFlag();
    if (store.writesPaused) {
      return fail(res, 503, 'writes-paused', 'Las escrituras del almacén están pausadas.');
    }
    const envelopeId = String(req.params.envelopeId || '');
    if (!isValidEnvelopeId(envelopeId)) return fail(res, 400, 'bad-envelope-id', 'envelopeId no válido.');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const choice = body.choice === 'mailbox' ? 'mailbox' : body.choice === 'mac' ? 'mac' : null;
    if (!choice) return fail(res, 400, 'bad-choice', 'choice debe ser "mailbox" o "mac".');

    const result = mailbox.resolve(envelopeId, choice, store, {
      expectedCurrentHashes:
        body.expectedCurrentHashes && typeof body.expectedCurrentHashes === 'object'
          ? (body.expectedCurrentHashes as Record<string, string>)
          : undefined,
      actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 64) : undefined,
      afterCommit: (commitRes, ctx) => deps.live.afterDirectCommit(commitRes, ctx),
    });
    if (result.ok === false) {
      res.status(result.statusCode).json({
        ok: false,
        error: result.code,
        message: result.message,
        ...(result.record ? { record: result.record } : {}),
      });
      return;
    }
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      record: result.record,
      ...(typeof result.rev === 'number' ? { rev: result.rev } : {}),
    });
  }));

  // P9-1 & P9-3: Durable Gemini job records + explicit Gemini-vs-User conflict resolution.
  // Registered before /api/docs/:id so "gemini-jobs" is never captured as a documentary id.
  app.get('/api/docs/gemini-jobs/:jobId', guarded('gemini-job-get', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const jobId = String(req.params.jobId || '');
    if (!isValidGeminiJobId(jobId)) return fail(res, 400, 'bad-job-id', 'Identificador de pedido Gemini no válido.');
    const job = geminiJobs.get(jobId);
    if (!job) return fail(res, 404, 'not-found', 'Registro de pedido Gemini no encontrado.');
    res.set('Cache-Control', 'no-store').json({ ok: true, job });
  }));

  app.post('/api/docs/gemini-jobs/:jobId/complete', guarded('gemini-job-complete', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (!deps.isLocal(req)) return fail(res, 403, 'local-only', 'Solo el servidor local de la Mac puede completar pedidos de Gemini.');
    const jobId = String(req.params.jobId || '');
    if (!isValidGeminiJobId(jobId)) return fail(res, 400, 'bad-job-id', 'Identificador de pedido Gemini no válido.');
    const existing = geminiJobs.get(jobId);
    if (!existing) return fail(res, 404, 'not-found', 'Registro de pedido Gemini no encontrado.');
    const cur = store.getDoc(existing.docId);
    if (!cur) return fail(res, 404, 'doc-not-found', 'El documental del pedido ya no existe.');
    const currentValue = getLeafValue(cur.doc, existing.targetPath);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const job = geminiJobs.complete(jobId, {
        resultValue: body.resultValue,
        error: typeof body.error === 'string' && body.error.trim() ? body.error.trim() : undefined,
        currentValue,
        currentRev: cur.rev,
      });
      res.set('Cache-Control', 'no-store').json({ ok: true, job });
    } catch (err: any) {
      return fail(res, 409, 'invalid-transition', String(err?.message || err));
    }
  }));

  app.post('/api/docs/gemini-jobs/:jobId/resolve', guarded('gemini-job-resolve', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    deps.live.applyWritesFlag();
    if (store.writesPaused) {
      return fail(res, 503, 'writes-paused', 'Las escrituras del almacén están pausadas.');
    }
    const jobId = String(req.params.jobId || '');
    if (!isValidGeminiJobId(jobId)) return fail(res, 400, 'bad-job-id', 'Identificador de pedido Gemini no válido.');
    const existing = geminiJobs.get(jobId);
    if (!existing) return fail(res, 404, 'not-found', 'Registro de pedido Gemini no encontrado.');
    if (existing.status !== 'ready' && existing.status !== 'conflict') {
      return fail(res, 409, 'not-resolvable', `El pedido está en estado «${existing.status}» y no se puede resolver.`);
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const choice = body.choice === 'gemini' ? 'gemini' : body.choice === 'user' ? 'user' : null;
    if (!choice) return fail(res, 400, 'bad-choice', 'choice debe ser "gemini" o "user".');

    if (choice === 'user') {
      const job = geminiJobs.markDiscarded(jobId, 'user');
      res.set('Cache-Control', 'no-store').json({ ok: true, job });
      return;
    }

    if (existing.resultValue === undefined || existing.resultValue === null) {
      return fail(res, 400, 'empty-result', 'El pedido de Gemini no tiene un resultado válido para aplicar.');
    }
    const cur = store.getDoc(existing.docId);
    if (!cur) return fail(res, 404, 'doc-not-found', 'El documental del pedido ya no existe.');

    // Skeptic 0101-132935: verify the exact field value hash the user saw when choosing (NOT just doc rev),
    // so (a) editing the SAME field after complete always triggers 409 even if doc rev matched, while
    // (b) editing an UNRELATED field in the same doc preserves both changes cleanly without false conflicts.
    const liveValue = getLeafValue(cur.doc, existing.targetPath);
    const liveValueHash = hashValue(liveValue);
    const expectedHash =
      typeof body.expectedCurrentValueHash === 'string' && body.expectedCurrentValueHash.trim()
        ? body.expectedCurrentValueHash.trim()
        : existing.status === 'conflict' && existing.conflictCurrentHash
          ? existing.conflictCurrentHash
          : existing.baseValueHash;

    if (liveValueHash !== expectedHash) {
      const updatedJob = geminiJobs.recordResolveConflict(jobId, liveValue, cur.rev);
      res.status(409).json({
        ok: false,
        error: 'conflict',
        message: 'Este campo cambió después de que Gemini terminó; revisa el contenido actual antes de elegir.',
        currentRev: cur.rev,
        currentValueHash: liveValueHash,
        expectedValueHash: expectedHash,
        job: updatedJob,
      });
      return;
    }
    if (typeof store.commitDocOps !== 'function') {
      return fail(res, 503, 'unavailable', 'El almacén no admite aplicar cambios por campo.');
    }
    const op: LeafOp = {
      p: existing.targetPath,
      k: 'set',
      pv: liveValue,
      nv: existing.resultValue,
    };
    const ctx: CommitCtx = {
      origin: { kind: 'tab', actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 64) : 'gemini-resolve' },
    };
    const commitRes = store.commitDocOps(existing.docId, [op], ctx, { mode: 'checked' });
    deps.live.afterDirectCommit(commitRes, ctx);
    if (commitRes.status !== 'applied') {
      return fail(res, 409, 'apply-refused', `No se pudo aplicar la respuesta de Gemini (${commitRes.status}).`);
    }
    const job = geminiJobs.markApplied(jobId, commitRes.rev, 'gemini');
    res.set('Cache-Control', 'no-store').json({ ok: true, job, rev: commitRes.rev });
  }));

  app.get('/api/docs/:id/gemini-jobs', guarded('gemini-jobs-list', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    const statusRaw = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const allowedStatuses = new Set<GeminiJobStatus>(['queued', 'running', 'ready', 'applied', 'conflict', 'failed', 'cancelled', 'discarded']);
    const status = allowedStatuses.has(statusRaw as GeminiJobStatus) ? (statusRaw as GeminiJobStatus) : undefined;
    const jobs = geminiJobs.listByDoc(id, { status });
    res.set('Cache-Control', 'no-store').json({ ok: true, docId: id, jobs });
  }));

  app.post('/api/docs/:id/gemini-jobs', guarded('gemini-jobs-create', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    const cur = store.getDoc(id);
    if (!cur) return fail(res, 404, 'doc-not-found', 'Documental no encontrado.');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const targetPath = normalizeTargetPath(body.targetPath);
    if (!targetPath) return fail(res, 400, 'bad-target-path', 'targetPath debe ser una lista válida de campos.');
    const stageKey = typeof body.stageKey === 'string' && body.stageKey.trim() ? body.stageKey.trim() : '';
    if (!stageKey) return fail(res, 400, 'bad-stage-key', 'stageKey es obligatorio.');
    const baseValue = getLeafValue(cur.doc, targetPath);
    try {
      const job = geminiJobs.create({
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
        docId: id,
        stageKey,
        targetPath,
        baseRev: cur.rev,
        baseValue,
        actor: typeof body.actor === 'string' ? body.actor : undefined,
        promptSummary: typeof body.promptSummary === 'string' ? body.promptSummary : undefined,
      });
      res.status(201).set('Cache-Control', 'no-store').json({ ok: true, job });
    } catch (err: any) {
      if (err instanceof GeminiJobIdConflictError || err?.code === 'job-id-conflict') {
        return fail(res, 409, 'job-id-conflict', String(err?.message || err));
      }
      return fail(res, 400, 'bad-request', String(err?.message || err));
    }
  }));

  // Read-only Spanish page: what was not applied and what was set aside (rendered by docConflictsView.ts, P2.1 L2).
  // Registered before /api/docs/:id.
  app.get('/api/docs/conflicts/view', guarded('conflicts-view', (_req, res) => {
    const html = renderConflictsView({ live: deps.live, storeRoot: deps.storeRoot, foreignDir, at: now() });
    res.set('Cache-Control', 'no-store').type('html').send(html);
  }));

  // GET /api/docs/diagnostics?days=N (P2.1 L2): the stale-echo filter's flags, counters and recent days
  app.get('/api/docs/diagnostics', guarded('diagnostics', (req, res) => {
    const live = deps.live;
    if (typeof live.diagnostics !== 'function') return fail(res, 503, 'unavailable', 'Diagnóstico no disponible en este servidor.');
    const days = typeof req.query.days === 'string' && /^\d{1,2}$/.test(req.query.days) ? Number(req.query.days) : 7;
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      ...live.diagnostics(days),
      ...(deps.clientShadow ? { clientShadow: deps.clientShadow.diagnosticsSummary() } : {}),
    });
  }));

  // GET /api/docs/conflicts?doc=<id>&days=N&limit=N&values=1 (P2.1 L2): the filter's would-drops, newest first.
  // Values are shown up to 4 KB each; values=1 shows them whole, only from the Mac.
  app.get('/api/docs/conflicts', guarded('conflicts', (req, res) => {
    const live = deps.live;
    if (typeof live.conflicts !== 'function') return fail(res, 503, 'unavailable', 'La lista de conflictos no está disponible en este servidor.');
    const docId = typeof req.query.doc === 'string' && req.query.doc ? req.query.doc : undefined;
    if (docId !== undefined && !validDocId(docId)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${docId}»`);
    const days = typeof req.query.days === 'string' && /^\d{1,2}$/.test(req.query.days) ? Number(req.query.days) : 7;
    const limit = parseLimit(req.query.limit);
    if (limit === null) return fail(res, 400, 'invalid-limit', `«limit» debe ser un número entero entre 1 y ${HISTORY_MAX_LIMIT}`);
    const whole = isTrue(req.query.values);
    if (whole && !deps.isLocal(req)) return localOnly(res);
    const got = live.conflicts({ docId, days, limit });
    const show = (v: unknown) => {
      if (!v || typeof v !== 'object' || !('v' in (v as object))) return v;
      return whole ? v : { v: compactValue((v as { v: unknown }).v) };
    };
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      truncated: got.truncated,
      entries: got.entries.map((e) => ({ ...e, value: show(e.value), kept: show(e.kept) })),
    });
  }));

  // POST /api/docs/conflicts/:id/reapply (P2.3, design §4): a value the filter dropped (applied: false) is put back on
  // the CURRENT doc as checked ops, origin restore. Mac only. A raw-line or order path answers 422 (use restore).
  app.post('/api/docs/conflicts/:id/reapply', guarded('reapply', (req, res) => {
    if (!deps.isLocal(req)) return localOnly(res);
    const live = deps.live;
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (typeof live.conflicts !== 'function' || typeof store.commitDocOps !== 'function') {
      return fail(res, 503, 'unavailable', 'Volver a aplicar no está disponible en este servidor.');
    }
    const cid = String(req.params.id || '');
    if (!/^c[0-9a-z]{1,16}-[0-9a-z]{1,8}$/.test(cid)) return fail(res, 400, 'invalid-id', `Id de conflicto inválido: «${cid}»`);
    const entry = live.conflicts({ days: 30, limit: 1_000_000 }).entries.find((e) => e.id === cid);
    if (!entry) return fail(res, 404, 'not-found', `No hay ningún conflicto «${cid}» en los últimos 30 días.`);
    if (entry.applied !== false) {
      return fail(res, 409, 'already-applied', 'Ese valor se aplicó cuando llegó (el filtro solo lo anotaba): no hay nada que volver a aplicar.');
    }
    // keepValue: {v} inline, {absent: true} when the write lacked the leaf (a removal), {bytes, hash} past 64 KB
    const kept = entry.value as { v?: unknown; absent?: boolean; bytes?: number } | undefined;
    const inline = !!kept && typeof kept === 'object' && ('v' in kept || kept.absent === true);
    if (!inline) {
      return fail(res, 422, 'too-big', 'El valor pasaba de 64 KB y no se guardó entero: no se puede volver a aplicar desde aquí.');
    }
    const value = 'v' in kept! ? kept!.v : undefined;
    const id = entry.docId;
    if (store.tombstones.has(id)) return fail(res, 410, 'deleted', MSG_DELETED);
    if (store.isUnavailable(id)) return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
    const current = store.peek(id);
    if (!current) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    applyWritesFlag();
    if (store.writesPaused) return fail(res, 503, 'paused', MSG_PAUSED);
    const plan = reapplyOps(current as Record<string, unknown>, entry.p, value);
    if ('why' in plan) {
      if (plan.why === 'unsupported') {
        return fail(res, 422, 'unsupported-path', `«${entry.path}» (una línea del guion o un orden) no se puede volver a aplicar así: usa restore.`);
      }
      const why = plan.why === 'gone' ? 'el elemento ya no está' : plan.why === 'exists' ? 'ya hay un elemento ahí' : 'no encaja';
      return fail(res, 409, 'conflict', `«${entry.path}» ya no se puede aplicar sobre el documental actual (${why}).`);
    }
    const rev = () => store.getDoc(id)?.rev;
    if (!plan.ops.length) {
      res.json({ ok: true, status: 'noop', rev: rev(), docId: id, path: entry.path });
      return;
    }
    // The value kept at the drop must still be there: a later change of the same path is not overwritten unless forced
    const before = entry.kept as { v?: unknown; absent?: boolean; hash?: string } | undefined;
    const now = getLeafValue(current as Record<string, unknown>, entry.p);
    const unchanged =
      !before || typeof before !== 'object'
        ? true
        : 'v' in before
          ? canonicalJson(now) === canonicalJson(before.v)
          : before.absent === true
            ? now === undefined
            : typeof before.hash === 'string' && before.hash
              ? hashValue(now) === before.hash
              : true;
    if (!unchanged && !isTrue(bodyOf(req).force)) {
      return fail(res, 409, 'changed-since', `«${entry.path}» cambió después de dejarse fuera ese valor; para aplicarlo igualmente manda force: true (npm run docs -- reapply ${cid} --force).`);
    }
    const ctx = ctxFor('restore');
    let result: OpsCommitResult;
    try {
      result = store.commitDocOps(id, plan.ops, ctx, { mode: 'checked', mark: 'restore' });
    } catch (err) {
      if (isStoreUnavailable(err)) return fail(res, 503, 'not-saved', `${MSG_NOT_SAVED} (${messageOf(err)})`);
      throw err;
    }
    switch (result.status) {
      case 'applied':
        afterDirectCommit(result, ctx);
        res.json({ ok: true, ...compactResult(result), docId: id, path: entry.path, ops: plan.ops.map(compactOp) });
        return;
      case 'noop':
        res.json({ ok: true, status: 'noop', rev: result.rev ?? rev(), docId: id, path: entry.path });
        return;
      case 'rejected':
        return fail(res, 409, 'conflict', 'Conflicto: el documental cambió mientras se aplicaba; nada se aplicó.', compactResult(result));
      case 'deleted':
        return fail(res, 410, 'deleted', MSG_DELETED);
      case 'unavailable':
        return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
      case 'not-saved':
        return store.writesPaused ? fail(res, 503, 'paused', MSG_PAUSED) : fail(res, 503, 'not-saved', MSG_NOT_SAVED);
      default:
        return fail(res, 500, 'internal', `Resultado inesperado: ${String(result.status)}`);
    }
  }));

  // ---- P3 (design/p3-design.md §2): exact reads and checked transactions for agents and the CLI ----
  const txResults = new Map<string, { at: number; body: Record<string, unknown> }>();
  const lastSeq = new Map<string, number>();
  const TX_KEEP_MS = 14 * 86_400_000;
  const forgetOldTx = () => {
    const cut = now() - TX_KEEP_MS;
    for (const [k, v] of txResults) if (v.at < cut) txResults.delete(k);
    while (txResults.size > 20_000) txResults.delete(txResults.keys().next().value as string);
  };
  const lastWriterOf = (store: DocRoutesStore, id: string, p: Path) => {
    try {
      const line = store.historyScan(id, { path: p, limit: 1, maxScan: 5000 }).lines[0];
      if (!line) return null;
      const who = line.origin.src || line.origin.actor || '';
      // src already carries its kind ('agent:claude'); kind alone when nothing else is known
      const origin = !who ? line.origin.kind : who.startsWith(`${line.origin.kind}:`) ? who : `${line.origin.kind}:${who}`;
      return { origin, at: line.at, rev: line.rev };
    } catch {
      return null;
    }
  };

  // GET /api/docs/:id/value?path=<CLI syntax>[&rev=N] → {ok, rev, value, hash} (rev: the value at that rev)
  app.get('/api/docs/:id/value', guarded('value', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    const id = String(req.params.id || '');
    if (!validDocId(id)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${id}»`);
    if (store.tombstones.has(id)) return fail(res, 410, 'deleted', MSG_DELETED);
    if (store.isUnavailable(id)) return fail(res, 503, 'unavailable', MSG_UNAVAILABLE);
    const got = store.getDoc(id);
    if (!got) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    let p: Path;
    try {
      p = parseTxPath(String(req.query.path ?? ''));
    } catch (err) {
      return fail(res, 400, 'invalid-path', messageOf(err));
    }
    if (req.query.rev !== undefined) {
      const rev = parseRev(req.query.rev);
      if (rev === null) return fail(res, 400, 'invalid-rev', 'rev debe ser un número entero.');
      if (typeof store.docAtRev !== 'function') return fail(res, 503, 'unavailable', 'Leer una rev anterior no está disponible.');
      let at;
      try {
        at = store.docAtRev(id, rev, { paths: [p] });
      } catch (err) {
        if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err));
        throw err;
      }
      if (at.beyondHorizon) return fail(res, 422, 'beyond-horizon', MSG_HORIZON);
      const value = getLeafValue(at.doc as Record<string, unknown>, p);
      res.json({ ok: true, docId: id, rev, path: formatPathArg(p), value, hash: hashValue(value), exact: at.exact });
      return;
    }
    const value = getLeafValue(got.doc as Record<string, unknown>, p);
    res.json({ ok: true, docId: id, rev: got.rev, path: formatPathArg(p), value, hash: hashValue(value) });
  }));

  // POST /api/docs/:id/tx (§2.5): {txId, clientId, clientSeq, baseRev?, groups:[{g, src, label, intent, force,
  // prevCurrent, ops:[{op, path, value, prev | prevAbsent | prevHash}]}]} → 200 {ok, rev, results, dropped}
  app.post('/api/docs/:id/tx', guarded('tx', (req, res) => {
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (typeof store.commitDocOps !== 'function') return fail(res, 503, 'unavailable', 'Las transacciones no están disponibles en este servidor.');
    const id = String(req.params.id || '');
    if (!validDocId(id)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${id}»`);
    const body = bodyOf(req);
    const txId = typeof body.txId === 'string' ? body.txId.trim() : '';
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const clientSeq = Number(body.clientSeq);
    if (!/^[\w.:-]{4,120}$/.test(txId)) return fail(res, 400, 'invalid-tx', 'txId falta o no es válido.');
    if (!/^[\w.:-]{2,80}$/.test(clientId) || !Number.isSafeInteger(clientSeq) || clientSeq < 1) {
      return fail(res, 400, 'invalid-tx', 'clientId y clientSeq (entero desde 1) son obligatorios.');
    }
    const groups = Array.isArray(body.groups) ? (body.groups as TxGroupIn[]) : null;
    if (!groups || !groups.length || groups.length > 50) return fail(res, 400, 'invalid-tx', 'groups: de 1 a 50 grupos.');
    forgetOldTx();
    const seen = txResults.get(`${id}|${txId}`);
    if (seen) {
      res.json({ ...seen.body, replayed: true });
      return;
    }
    const expected = (lastSeq.get(clientId) ?? clientSeq - 1) + 1;
    if (clientSeq > expected) return fail(res, 409, 'gap', `Falta la petición ${expected} de ${clientId}.`, { gap: { expected } });
    if (store.tombstones.has(id)) return fail(res, 410, 'deleted', MSG_DELETED, { deleted: true });
    if (store.isUnavailable(id)) return fail(res, 503, 'unavailable', MSG_UNAVAILABLE, { retryAfterMs: 5000 });
    if (!store.peek(id)) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
    applyWritesFlag();
    if (store.writesPaused || store.degraded) return fail(res, 503, 'paused', MSG_PAUSED, { retryAfterMs: 5000 });
    const baseRev = body.baseRev === undefined ? null : parseRev(body.baseRev);
    if (body.baseRev !== undefined && baseRev === null) return fail(res, 400, 'invalid-rev', 'baseRev debe ser un número entero.');
    let baseDoc: { doc: Doc | null; exact: boolean; inexactPaths: Path[]; beyondHorizon?: boolean } | null = null;
    const valueAtBase = (p: Path): { value: unknown } | null => {
      if (baseRev === null || typeof store.docAtRev !== 'function') return null;
      if (!baseDoc) baseDoc = store.docAtRev(id, baseRev);
      if (!baseDoc || baseDoc.beyondHorizon || !baseDoc.doc) return null;
      return { value: getLeafValue(baseDoc.doc as Record<string, unknown>, p) };
    };
    const origin = originFromCtx(currentRequestCtx(), 'agent');
    const results: Array<Record<string, unknown>> = [];
    const allDropped: string[] = [];
    const allSentValues: Array<{ path: Path; value: unknown }> = [];
    let applied = false;
    const prompts = promptsSaidBy(groups);
    const avuMode = deps.flagsReader ? echoMode(deps.flagsReader.read(), 'autoVsUser') : 'log';
    const allDocs = typeof store.peekAll === 'function' ? store.peekAll() : undefined;
    const txNow = now();
    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi];
      const g = typeof group?.g === 'string' && group.g ? group.g : `g${gi + 1}`;
      const current = store.peek(id);
      if (!current) return fail(res, 404, 'not-found', MSG_NOT_FOUND);
      const curRev = store.getDoc(id)?.rev ?? 0;
      const src = typeof group.src === 'string' && /^[\w:.-]{1,60}$/.test(group.src) ? group.src : 'agent:cli';
      // Keep today's behavior unchanged while sync.autoVsUser is off/log: indirect derivations run only in enforce.
      let plan;
      try {
        plan = planGroup(current as Record<string, unknown>, group, valueAtBase, {
          prompts,
          now: txNow,
          derive: avuMode === 'enforce',
          crossDocMode: avuMode,
          docId: id,
          allDocs,
          legacyContext: {
            docId: id,
            currentRev: curRev,
            index: store.index,
            docAtRev: typeof store.docAtRev === 'function' ? (dId, rev, opts) => store.docAtRev!(dId, rev, opts) : undefined,
            mergers: deps.legacyMergers,
          },
        });
      } catch (err) {
        if (isTooMuchHistory(err)) return fail(res, 422, 'too-much-history', tooMuchMessage(err));
        throw err;
      }
      if (plan.status === 'invalid') return fail(res, 400, 'invalid-op', `Grupo ${g}: ${plan.error}`, { results });
      for (const d of plan.dropped) allDropped.push(formatPathArg(d));
      if (plan.status === 'noop') {
        results.push({ g, status: 'noop' });
        continue;
      }
      if (plan.status === 'rejected') {
        results.push({
          g,
          status: 'rejected',
          reasons: plan.reasons,
          conflicts: plan.conflicts.map((c) => ({
            i: c.i,
            path: formatPathArg(c.path),
            current: compactValue(c.current),
            currentHash: c.currentHash,
            lastWriter: lastWriterOf(store, id, c.path),
          })),
        });
        continue;
      }
      if (plan.crossDocWarnings?.length) {
        log(`crossDoc (log) ${id} ${g} [${plan.crossDocWarnings.join(',')}]`);
      }
      if (avuMode !== 'off' && src.startsWith('auto:')) {
        const avu = autoVsUserGuard.check({
          docId: id,
          src,
          clientId,
          sources: group.sources,
          ops: plan.ops,
          index: store.index,
          nowMs: txNow,
        });
        if (avu.reasons.length) {
          if (avuMode === 'enforce') {
            if (body.dryRun !== true && avu.trippedPaths.length) {
              autoVsUserGuard.blockTripped(id, avu.trippedPaths, txNow);
            }
            results.push({ g, status: 'rejected', reasons: avu.reasons, conflicts: [] });
            continue;
          }
          log(`autoVsUser (log) ${id} ${g} [${avu.reasons.join(',')}]: ${avu.paths.map(formatPathArg).join(', ')}`);
        }
      }
      if (body.dryRun === true) {
        results.push({ g, status: 'would-apply', ops: plan.ops.map(compactOp) });
        continue;
      }
      const originKind: OriginKind = src === 'user' || src.startsWith('auto:') ? 'tab' : 'agent';
      const ctx: CommitCtx = {
        origin: {
          ...origin,
          kind: originKind,
          src,
          ...(group.force ? { forced: true as const } : {}),
          lin: clientId,
          lseq: clientSeq,
        },
        txId,
        g: [g],
      };
      let result: OpsCommitResult;
      try {
        result = store.commitDocOps(id, plan.ops, ctx, { mode: 'checked' });
      } catch (err) {
        if (isStoreUnavailable(err)) return fail(res, 503, 'not-saved', `${MSG_NOT_SAVED} (${messageOf(err)})`, { results });
        throw err;
      }
      if (result.status === 'applied') {
        applied = true;
        if (plan.crossDocWarnings?.length) {
        log(`crossDoc (log) ${id} ${g} [${plan.crossDocWarnings.join(',')}]`);
      }
      if (avuMode !== 'off' && src.startsWith('auto:')) {
          autoVsUserGuard.recordCommitted({
            docId: id,
            src,
            clientId,
            ops: plan.ops,
            nowMs: txNow,
          });
        }
        if (plan.sentValues?.length) allSentValues.push(...plan.sentValues);
        afterDirectCommit(result, ctx);
        results.push({ g, status: 'applied', rev: result.rev, ops: plan.ops.length });
      } else if (result.status === 'noop') {
        results.push({ g, status: 'noop' });
      } else if (result.status === 'rejected') {
        // changed between the plan and the commit (cannot happen synchronously; kept for safety)
        results.push({ g, status: 'rejected', reasons: ['prev'], ...compactResult(result) });
      } else if (result.status === 'deleted') {
        return fail(res, 410, 'deleted', MSG_DELETED, { deleted: true, results });
      } else {
        return fail(res, 503, result.status === 'not-saved' ? 'not-saved' : 'unavailable', MSG_NOT_SAVED, { results, retryAfterMs: 5000 });
      }
    }
    if (body.dryRun === true) {
      res.json({ ok: true, docId: id, rev: store.getDoc(id)?.rev, dryRun: true, results, ...(allDropped.length ? { dropped: allDropped } : {}) });
      return;
    }
    lastSeq.set(clientId, Math.max(clientSeq, lastSeq.get(clientId) ?? 0));
    const storedDoc = store.peek(id) as Record<string, unknown> | undefined;
    const stored = buildStoredDiffs(allSentValues, storedDoc);
    const catchUpRes =
      baseRev !== null
        ? buildCatchUp((dId, opts) => store.historyScan(dId, opts), id, baseRev)
        : {};
    const reply = {
      ok: true,
      docId: id,
      rev: store.getDoc(id)?.rev,
      applied,
      results,
      ...(stored.length ? { stored } : {}),
      ...catchUpRes,
      ...(allDropped.length ? { dropped: allDropped } : {}),
    };
    txResults.set(`${id}|${txId}`, { at: now(), body: reply });
    res.json(reply);
  }));

  // POST /api/docs/create {txId, doc} (P3, Mac only): a new documentary with the id it brings; the same txId again
  // answers the first result (an import that is retried creates nothing twice)
  app.post('/api/docs/create', guarded('create', (req, res) => {
    if (!deps.isLocal(req)) return localOnly(res);
    const store = storeIfOn();
    if (!store) return storeOff(res);
    if (typeof store.createDoc !== 'function') return fail(res, 503, 'unavailable', 'Crear no está disponible en este servidor.');
    const body = bodyOf(req);
    const txId = typeof body.txId === 'string' ? body.txId.trim() : '';
    if (!/^[\w.:-]{4,120}$/.test(txId)) return fail(res, 400, 'invalid-tx', 'txId falta o no es válido.');
    const doc = body.doc as Doc | undefined;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !validDocId(doc.id)) {
      return fail(res, 400, 'invalid-doc', 'doc debe ser un documental con un id válido.');
    }
    forgetOldTx();
    const seen = txResults.get(`create|${txId}`);
    if (seen) {
      res.json({ ...seen.body, replayed: true });
      return;
    }
    if (store.tombstones.has(doc.id)) return fail(res, 410, 'deleted', MSG_DELETED, { deleted: true });
    if (store.peek(doc.id) || store.isUnavailable(doc.id)) return fail(res, 409, 'exists', `Ya existe un documental ${doc.id}: cámbialo con transacciones.`);
    applyWritesFlag();
    if (store.writesPaused) return fail(res, 503, 'paused', MSG_PAUSED, { retryAfterMs: 5000 });
    const clean: Doc = { ...doc };
    for (const k of Object.keys(clean)) if (k.startsWith('_') || k === 'rev') delete (clean as Record<string, unknown>)[k];
    const ctx: CommitCtx = { origin: { ...originFromCtx(currentRequestCtx(), 'agent'), kind: 'agent', src: 'agent:create' }, txId };
    let result: OpsCommitResult;
    try {
      result = store.createDoc(clean, ctx);
    } catch (err) {
      if (isStoreUnavailable(err)) return fail(res, 503, 'not-saved', `${MSG_NOT_SAVED} (${messageOf(err)})`);
      throw err;
    }
    if (result.status === 'applied') {
      afterDirectCommit(result, ctx);
      const reply = { ok: true, docId: doc.id, rev: result.rev, status: 'created' };
      txResults.set(`create|${txId}`, { at: now(), body: reply });
      res.json(reply);
      return;
    }
    if (result.status === 'deleted') return fail(res, 410, 'deleted', MSG_DELETED, { deleted: true });
    if (result.status === 'rejected') return fail(res, 409, 'exists', `Ya existe un documental ${doc.id}.`);
    return fail(res, 503, 'not-saved', MSG_NOT_SAVED, { retryAfterMs: 5000 });
  }));

  // POST /api/docs/not-saved (P2.2b): a tab reports a change it did not save (typed on the stand-in shown while the
  // chosen documentary was loading). Kept in not-saved/ with its body; listed in the conflicts view. Never applied.
  app.post('/api/docs/not-saved', guarded('not-saved', (req, res) => {
    const live = deps.live;
    if (typeof live.recordNotSaved !== 'function') return fail(res, 503, 'unavailable', 'No disponible en este servidor.');
    const b = bodyOf(req);
    const docId = typeof b.docId === 'string' && b.docId ? b.docId : undefined;
    if (docId !== undefined && !validDocId(docId)) return fail(res, 400, 'invalid-id', `Id de documental inválido: «${docId}»`);
    const openDocId = typeof b.openDocId === 'string' && validDocId(b.openDocId) ? b.openDocId : undefined;
    const reason = typeof b.reason === 'string' && /^[\w.-]{1,40}$/.test(b.reason) ? b.reason : 'unsaved';
    const source = typeof b.source === 'string' ? b.source.slice(0, 80) : undefined;
    const patchKeys = Array.isArray(b.patchKeys)
      ? b.patchKeys.filter((k): k is string => typeof k === 'string').slice(0, 100).map((k) => k.slice(0, 80))
      : undefined;
    const w = live.recordNotSaved({
      reason: `client-${reason}`,
      route: 'POST /api/docs/not-saved',
      ...(docId ? { docId } : {}),
      body: { patch: b.patch ?? null, ...(openDocId ? { openDocId } : {}), ...(source ? { source } : {}) },
      ...(patchKeys?.length ? { patchKeys } : {}),
    });
    res.json({ ok: !!w?.ok, ...(w?.file ? { file: path.basename(w.file) } : {}) });
  }));

  // POST /api/docs/shadow-report (P5): ingest client shadow telemetry batch (observation only)
  app.post('/api/docs/shadow-report', guarded('shadow-report', (req, res) => {
    const rawLen = req.headers['content-length'];
    const contentLength = typeof rawLen === 'string' ? Number(rawLen) : Number.NaN;
    if (Number.isFinite(contentLength) && contentLength > SHADOW_MAX_BODY_BYTES) {
      return fail(res, 413, 'too-large', 'Reporte shadow demasiado grande.');
    }
    if (req.body !== undefined) {
      let bodyBytes = 0;
      try {
        const serialized = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        bodyBytes = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 0;
      } catch {
        return void res.status(400).json({ ok: false, error: 'Cuerpo JSON inválido.' });
      }
      if (bodyBytes > SHADOW_MAX_BODY_BYTES) {
        return fail(res, 413, 'too-large', 'Reporte shadow demasiado grande.');
      }
    }
    const shadow = deps.clientShadow;
    if (!shadow || shadow.mode() === 'off') {
      return void res.json({ ok: true, clientOps: 'off', accepted: 0 });
    }
    const v = validateShadowPost(req.body);
    if (v.ok === false) {
      return void res.status(400).json({ ok: false, error: (v as { error: string }).error });
    }
    res.json(shadow.ingest(v.post));
  }));

  // GET /api/docs/shadow-report?day=YYYY-MM-DD (P5): inspect daily client shadow summary
  app.get('/api/docs/shadow-report', guarded('shadow-report-get', (req, res) => {
    const rawDay = req.query.day;
    let day: string | undefined;
    if (rawDay !== undefined && rawDay !== '') {
      if (typeof rawDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) {
        return void res.status(400).json({ ok: false, error: 'Formato de día inválido (usa YYYY-MM-DD)' });
      }
      day = rawDay;
    }
    const shadow = deps.clientShadow;
    if (!shadow) return fail(res, 503, 'unavailable', 'Shadow report no disponible en este servidor.');
    const summary = shadow.getDaySummary(day);
    const today = new Date(deps.now ? deps.now() : Date.now()).toISOString().slice(0, 10);
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      day: day ?? summary?.day ?? today,
      mode: shadow.mode(),
      summary,
    });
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
      out = store.restore(id, rev, { ...(paths.length ? { paths, finish: (before, ops) => withPromptFollowers(before, ops, paths) } : {}), dryRun }, ctx);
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
