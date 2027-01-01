/**
 * The document store (sync plan §3): every write goes through one synchronous commit; the journal keeps every
 * leaf change with its previous and new value; per-doc checkpoints and the live projection are derived.
 * Importing this module has no side effects; server.ts only wires it (P1.2/P1.3). Synchronous throughout: no await
 * between reading the base and committing (I7). The only effect of importing it: SHA-256 comes from node:crypto
 * (the pure one in canonical.ts stays for the browser; the parity test checks both agree).
 */
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { canonicalJson, hashText, hashValue, NonFiniteNumberError, setSha256Hex } from '../../src/sync/core/canonical';
import { diffLeaves, isPlainObject, leafReader, type LeafOp } from '../../src/sync/core/leaves';
import { alignKeyOrder, applyOps, invertOps, lineOpKind } from '../../src/sync/core/apply';
import { pathKey, type Path } from '../../src/sync/core/paths';
import { BlobStore, INLINE_VALUE_LIMIT, isBlobRef } from './blobs';
import { Checkpoints, type CheckpointOptions } from './checkpoint';
import { Journal, monthOf, type JournalLine, type JournalMark, type JournalOp, type Origin } from './journal';
import { JOURNAL_HORIZON_MS, LeafIndex } from './index';
import type { DocChangeEvent } from './events';
import {
  buildProjectionText,
  gitBlobSha,
  prettyDocJson,
  sameStamp,
  sha256Hex,
  sortForProjection,
  statStamp,
  writeForeignCopy,
  type FileStamp,
} from './projection';
import { BURST_GAP_MS, burstKeyOf, compactAll, compactDocJournal, gcBlobs, type CompactResult } from './compact';
import {
  atomicTempTarget,
  ensureDir,
  faultCheck,
  isEnospc,
  readTextIfExists,
  writeAllSync,
  writeAtomicDurable,
  type TempSweepTarget,
} from './fsx';
import type { OwnerInfo } from './owner';
import { runAsActor } from './origin';
import { DocTombstones } from '../docTombstones';
import { NotSavedRing, NOT_SAVED_REMOVED, type NotSavedRingEntry, type NotSavedWrite } from '../docsFile';

setSha256Hex((text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex'));

export type Doc = Record<string, unknown>;

/** Each clone returned by readClones() points to the frozen stored doc it was cloned from (§3.6). */
export const BASE: unique symbol = Symbol.for('huellas.docStore.base') as any;

export const STORE_VERSION = 1;
const RING_PROJECTIONS = 200;
const RING_MAIN = 500;
const RING_KNOWN_BLOBS = 2000;

export interface StoreMeta {
  seq: number;
  storeVersion: number;
  lastWriter: 'store' | 'legacy';
  lastWriteAt: number;
  firstBootAt: number;
  firstBootSeq: number;
  projectionHashes: Array<{ hash: string; seq: number }>;
  ownMainPushes: Array<{ commit: string; blob: string; seq: number }>;
  pulledMainHeads: Array<{ commit: string; blob: string; seq: number }>;
  knownMainBlobs: string[];
  /** P4: commits of main ingested in canonical mode (ring 500, newest first); `seq` = store seq right after its ingestion (a no-op included): the canonical rev(P) source */
  ingestedMainCommits: Array<{ commit: string; blob: string; seq: number }>;
  /** P4: the ingestion cursor (newest commit of main ingested or skipped past) */
  lastIngestedMainCommit: string | null;
  /** P4: set on the first canonical tick (the head then, mapped through pulledMainHeads/ownMainPushes to its seq) */
  canonicalSwitch: { anchor: string | null; anchorSeq: number | null; head: string; at: number } | null;
  /** the projection the legacy writer started from after an `off` boot (three-way re-`on` import) */
  legacyBase?: { hash: string; seq: number };
  /** git blob shas of tracked data files already quarantined (ring 200): never reported twice (§8, P1.3 §9.21) */
  quarantinedTrackedShas?: string[];
}

const RING_QUARANTINED_SHAS = 200;
const RING_INGESTED_MAIN = 500;
/** revAtTime (D25): journal lines read at most */
const REV_AT_TIME_MAX_SCAN = 20_000;

/** Older metas kept ingestedMainCommits as {commit: seq} (no blob): converted newest first, ring 500. */
function normalizeIngestedMain(raw: unknown): Array<{ commit: string; blob: string; seq: number }> {
  if (Array.isArray(raw)) {
    return raw
      .filter((r: any) => r && typeof r.commit === 'string' && !!r.commit && typeof r.seq === 'number' && Number.isFinite(r.seq))
      .map((r: any) => ({ commit: r.commit as string, blob: typeof r.blob === 'string' ? (r.blob as string) : '', seq: r.seq as number }))
      .slice(0, RING_INGESTED_MAIN);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([c, s]) => !!c && typeof s === 'number' && Number.isFinite(s))
      .map(([commit, s]) => ({ commit, blob: '', seq: s as number }))
      .sort((a, b) => b.seq - a.seq)
      .slice(0, RING_INGESTED_MAIN);
  }
  return [];
}

function normalizeCanonicalSwitch(raw: any): { anchor: string | null; anchorSeq: number | null; head: string; at: number } | null {
  if (!raw || typeof raw !== 'object' || typeof raw.head !== 'string' || !raw.head) return null;
  return {
    anchor: typeof raw.anchor === 'string' && raw.anchor ? raw.anchor : null,
    anchorSeq: typeof raw.anchorSeq === 'number' && Number.isFinite(raw.anchorSeq) ? raw.anchorSeq : null,
    head: raw.head,
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
  };
}
/** journal rows parsed per event-loop step by the async index build (J27: < 100 ms a step on the loaded Mac) */
const INDEX_ROWS_PER_STEP = 4000;

export interface NotSavedEntry {
  reason: string;
  docId?: string;
  /** the whole doc: only for a doc the store does not hold (unknown, unavailable, deleted) */
  value?: unknown;
  origin?: Origin;
  error?: string;
  /** route of the refused write (from the origin) */
  route?: string;
  /** the request's patch keys (a PUT's putInfo; filled by the caller's notSaved callback when it knows them) */
  patchKeys?: string[];
  /** a doc the store holds: only the top-level keys whose canonical value differs from the stored doc (J16) */
  changed?: Record<string, unknown>;
}

export interface StoreOptions {
  /** doc-store/ */
  storeDir: string;
  /** data/live/documentaries.json */
  projectionPath: string;
  /** foreign/ (quarantined external edits) */
  foreignDir: string;
  tombstones?: DocTombstones;
  now?: () => number;
  log?: (msg: string) => void;
  /** writes a refused value to not-saved/ (appendNotSaved); a result with `ok:false` makes the ring keep the body */
  notSaved?: (entry: NotSavedEntry) => NotSavedWrite | void;
  /** the not-saved ring shared with the server (§9.6); default: a private one */
  notSavedRing?: NotSavedRing;
  /** named backup (first boot, before risky steps) */
  backup?: (label: string, text: string) => void;
  /**
   * The legacy guard chain and canonicalizers (P1.3 wires the 9 protect* guards, sanitizeServerDocAudioUrls and
   * the header/casing canonicalizers here). Returns the doc to store; notes go to the journal line.
   */
  beforeCommit?: (draft: Doc, current: Readonly<Doc> | undefined, info: { docId: string; legacy: boolean }) => {
    doc: Doc;
    notes?: string[];
  };
  /** false: no timers (tests and tools call flushSync themselves) */
  timers?: boolean;
  checkpointDebounceMs?: number;
  checkpointMaxMs?: number;
  projectionDebounceMs?: number;
  projectionMaxMs?: number;
  externalSettleMs?: number;
  checkpointOptions?: CheckpointOptions;
  /** reserved space deleted on the first ENOSPC (§3.3); default 512 MB */
  ballastBytes?: number;
  /** owner alerts (macOS notification, /api/status) */
  onAlert?: (kind: 'disk-full' | 'disk-guard' | 'degraded' | 'external-edit' | 'meta-bak', message: string) => void;
  /**
   * After each successful journal append, before the line goes into the leaf index, only for a doc already indexed
   * (the revert detector, §15). Never allowed to fail a commit.
   */
  onJournaled?: (line: JournalLine, index: LeafIndex) => void;
  /**
   * P8-1: After each successful commit (upsert or delete), emit a compact change notification.
   * Never allowed to fail a commit.
   */
  onCommit?: (event: DocChangeEvent) => void;
  /**
   * Compare mode's shadow (P1.2): everything in memory. No checkpoint, journal, blob, projection or meta.json is
   * written (only tombstones, if the shadow drops a doc), and no leaf index is kept.
   */
  memoryOnly?: boolean;
}

/** A tracked data file (git) as found at boot (P1.3 J1). */
export interface TrackedFileInfo {
  /** absolute */
  path: string;
  repoPath: 'data/documentaries.json' | 'docs/data/documentaries.json';
  /** null = missing */
  mtimeMs: number | null;
  /** git blob sha of the bytes, computed on demand (null when unreadable) */
  blobSha: () => string | null;
}

export interface SeedSource {
  /** text of the tracked data/documentaries.json: the ONLY seed of a first boot (P1.3 J5) */
  readTrackedText: () => string | null;
  /** the newest automatic backup's list, for the seed checks (null when there is none) */
  newestBackupList?: () => unknown[] | null;
  /** today's legacy docsRevision counter */
  legacyRevision?: number;
  /** git blob shas of HEAD's and origin/main's data/documentaries.json (lazily: git runs only when needed) */
  mainBlobShas?: string[] | (() => string[]);
  /**
   * First boot only, seeds meta.knownMainBlobs: HEAD's and origin/main's blobs plus both tracked files' own blobs,
   * so the old server's last local write is silent when the tracked-file watchers examine the files (§8).
   */
  firstBootKnownBlobs?: () => string[];
  /** both tracked data files now (trackedFilesLookReverted) */
  trackedFiles?: () => TrackedFileInfo[];
  /** true when a compare-shadow 'boot' event newer than `sinceMs` exists (R21 signal b1) */
  shadowBootAfter?: (sinceMs: number) => boolean;
}

export class SeedRefusedError extends Error {
  constructor(public readonly reasons: string[]) {
    super(`El almacén no se activó: ${reasons.join('; ')}`);
    this.name = 'SeedRefusedError';
  }
}

/**
 * A first boot that failed before meta.json was written (§9.10): the data/live it created is in foreign/
 * (`movedLiveTo`), nothing of the store is live, and the tracked file stays the live file (legacy-boot-failed).
 */
export class FirstBootFailedError extends Error {
  constructor(message: string, readonly cause: unknown, readonly movedLiveTo: string | null) {
    super(message);
    this.name = 'FirstBootFailedError';
  }
}

/** History queries refuse past their budget (restore, import-foreign): «demasiado historial» (J26). */
export class TooMuchHistoryError extends Error {
  constructor(detail = '') {
    super(detail ? `demasiado historial (${detail})` : 'demasiado historial');
    this.name = 'TooMuchHistoryError';
  }
}

/**
 * markLegacyWrite found meta.json without a legacy base (J3): no legacy write may be accepted any more, so the caller
 * switches the process to read-only (LiveDocs.noteLegacyWrite, F01).
 */
export class LegacyBaseMissingError extends Error {
  constructor() {
    super('el modo antiguo no tiene base registrada');
    this.name = 'LegacyBaseMissingError';
  }
}

/**
 * The second file of an export (export-live --mirror, the docs/data copy): its bytes are built from the exported
 * projection text in the same call (the CLI passes the public copy the legacy writer makes, F28).
 */
export interface ExportMirror {
  path: string;
  text: (projectionText: string) => string;
}

/**
 * exportLive could not read or write the mirror. `targetWritten` false: nothing was written (the old mirror could not
 * be read); true: meta.json and the target were written, the mirror keeps its old bytes (a retry is never refused).
 */
export class ExportMirrorError extends Error {
  constructor(readonly mirrorPath: string, readonly targetWritten: boolean, readonly cause: unknown) {
    super(`no se pudo escribir el espejo ${mirrorPath}: ${String((cause as any)?.message || cause)}`);
    this.name = 'ExportMirrorError';
  }
}

export type DeleteStatus = 'deleted' | 'journal-pending' | 'not-found' | 'invalid-id';

export interface HistoryBudget {
  maxLines: number;
  maxBlobBytes: number;
}

export const DEFAULT_HISTORY_BUDGET: HistoryBudget = { maxLines: 20_000, maxBlobBytes: 200 * 2 ** 20 };

interface BudgetTracker extends HistoryBudget {
  lines: number;
  blobBytes: number;
}

function budgetTracker(budget: HistoryBudget): BudgetTracker {
  return { maxLines: budget.maxLines, maxBlobBytes: budget.maxBlobBytes, lines: 0, blobBytes: 0 };
}

export interface RevertCheck {
  reverted: boolean;
  signals: Array<'tracked-files' | 'shadow-boot' | 'owner-file'>;
  /** absolute paths: single newer unknown tracked files (an agent edit: the watcher quarantines it once) */
  loneEdits: string[];
}

function resolveMainBlobShas(seed: SeedSource): string[] {
  try {
    const v = typeof seed.mainBlobShas === 'function' ? seed.mainBlobShas() : seed.mainBlobShas;
    return (Array.isArray(v) ? v : []).filter((s): s is string => typeof s === 'string' && !!s);
  } catch {
    return [];
  }
}

/**
 * R21 (§9.13, J1): did code older than P1.3 run this checkout after the store's last write? Pure, writes nothing;
 * blob shas and git work only for a tracked file newer than meta.lastWriteAt. Signals:
 * - tracked-files: BOTH tracked files are newer than lastWriteAt and the data/ blob is in none of ownMainPushes,
 *   knownMainBlobs, quarantinedTrackedShas, HEAD or origin/main (the legacy writer always writes both files);
 * - shadow-boot: a compare-shadow 'boot' event newer than lastWriteAt (P1.3 never runs the shadow once meta.json
 *   exists, so only older code boots one);
 * - owner-file: OWNER.json, as found before this boot took the lock, names a process started after lastWriteAt
 *   without a codePhase (P1.2 releases it on a clean exit, so this one survives only an unclean exit).
 * A lone newer, unknown tracked file is an agent's edit (loneEdits): the store opens and the watcher quarantines it.
 */
export function trackedFilesLookReverted(meta: Readonly<StoreMeta>, seed: SeedSource, ownerBefore: OwnerInfo | null): RevertCheck {
  const lastWriteAt = Number(meta?.lastWriteAt) || 0;
  const signals: RevertCheck['signals'] = [];
  const loneEdits: string[] = [];
  let files: TrackedFileInfo[] = [];
  try {
    files = seed.trackedFiles?.() ?? [];
  } catch {
    files = [];
  }
  const newer = files.filter((f) => typeof f?.mtimeMs === 'number' && f.mtimeMs > lastWriteAt);
  if (newer.length) {
    const own = new Set((meta.ownMainPushes || []).map((r) => r.blob));
    const known = new Set(meta.knownMainBlobs || []);
    const quarantined = new Set(meta.quarantinedTrackedShas || []);
    let main: Set<string> | null = null;
    const unknown = newer.filter((f) => {
      let sha: string | null = null;
      try {
        sha = f.blobSha();
      } catch {
        sha = null;
      }
      // An unreadable file proves nothing: never a signal.
      if (!sha || own.has(sha) || known.has(sha) || quarantined.has(sha)) return false;
      if (!main) main = new Set(resolveMainBlobShas(seed));
      return !main.has(sha);
    });
    const data = newer.find((f) => f.repoPath === 'data/documentaries.json');
    const mirror = newer.find((f) => f.repoPath === 'docs/data/documentaries.json');
    if (data && mirror && unknown.includes(data)) signals.push('tracked-files');
    else for (const f of unknown) loneEdits.push(f.path);
  }
  let shadowLater = false;
  try {
    shadowLater = !!seed.shadowBootAfter?.(lastWriteAt);
  } catch {
    shadowLater = false;
  }
  if (shadowLater) signals.push('shadow-boot');
  if (ownerBefore && Number(ownerBefore.startedAt) > lastWriteAt && !ownerBefore.codePhase) signals.push('owner-file');
  return { reverted: signals.length > 0, signals, loneEdits };
}

export class StoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreUnavailableError';
  }
}

export interface BootReport {
  firstBoot: boolean;
  docs: number;
  seq: number;
  unavailable: Array<{ docId: string; error: string }>;
  tornTails: number;
  projection: 'ok' | 'rewritten' | 'quarantined' | 'created' | 'imported';
  retiredDir?: string;
}

interface Entry {
  doc: Readonly<Doc>;
  rev: number;
  pretty: string;
  /** canonical JSON of the doc without rev */
  canon: string;
  hash: string;
  updatedAt: string;
  /** JSON.stringify of the stored doc, rev included (listJson, the compact precheck); built on first use */
  compact?: string;
}

/** An unavailable doc: why, and its last good bytes when known (kept in the projection and in pushes). */
interface UnavailableDoc {
  error: string;
  lastGoodPretty?: string;
  updatedAt?: string;
  lastGoodCompact?: string;
  /** the last good bytes parsed and deep-frozen once (peekProjection); null when they do not parse */
  lastGoodFrozen?: Readonly<Doc> | null;
}

const REMOTE_TOMBSTONE_CTX: CommitCtx = { origin: { kind: 'github-pull', actor: 'store:remote-tombstone' } };
/** A delete found waiting at boot: its request ctx did not survive the restart (the tombstone names who deleted). */
const PENDING_AT_RESTART_CTX: CommitCtx = { origin: { kind: 'server', actor: 'store:delete-pending-at-restart' } };

export interface CommitCtx {
  origin: Origin;
  txId?: string;
  g?: string[];
  /**
   * Legacy list commits only (P2.1 L2): a doc's own origin when it differs from the write's (a GitHub copy's lineage
   * from its copy stamp). Undefined keeps `origin`.
   */
  originFor?: (docId: string) => Origin | undefined;
}

/** The ctx one doc of a legacy list commit is committed with. */
function docCtx(ctx: CommitCtx, docId: string): CommitCtx {
  if (!ctx.originFor) return ctx;
  const origin = ctx.originFor(docId);
  return origin ? { ...ctx, origin } : ctx;
}

export interface LegacyCommitResult {
  changed: Array<{ docId: string; rev: number }>;
  created: Array<{ docId: string; rev: number }>;
  unchanged: number;
  tombstoned: string[];
  unavailable: string[];
  failed: Array<{ docId: string; error: string }>;
  /** leaves this writer overwrote although they changed after its base (logged, applied as today) */
  wouldConflict: Array<{ docId: string; path: Path }>;
  /** ops that could not apply to current (their element is gone, …): not applied */
  skipped: Array<{ docId: string; path: Path; reason: string }>;
}

export interface OpsCommitResult {
  /** not-saved: writes are paused or the journal could not be written; the ops were kept in not-saved */
  status: 'applied' | 'noop' | 'rejected' | 'deleted' | 'unavailable' | 'unknown' | 'not-saved';
  rev?: number;
  conflicts?: Array<{ path: Path; current: unknown }>;
  skipped?: Array<{ path: Path; reason: string }>;
}

export interface DocAtRev {
  doc: Doc | null;
  exact: boolean;
  inexactPaths: Path[];
  /** rev is older than the journal kept for this doc (30-day retention, or before the store existed) */
  beyondHorizon?: boolean;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}

/** The doc without `rev` and without `_`-prefixed top-level keys (never stored, §2.1, §2.6.7). */
export function stripForStore(doc: unknown): Doc {
  const out: Doc = {};
  if (!isPlainObject(doc)) return out;
  for (const k of Object.keys(doc)) {
    if (k === 'rev' || k.startsWith('_')) continue;
    const v = (doc as Doc)[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function validIsoDate(v: unknown): boolean {
  return typeof v === 'string' && Number.isFinite(Date.parse(v));
}

class Debouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstAt = 0;
  private disposed = false;
  constructor(
    private readonly fn: () => void,
    private readonly debounceMs: number,
    private readonly maxMs: number,
    private readonly now: () => number,
    private readonly enabled: boolean
  ) {}
  schedule() {
    if (!this.enabled || this.disposed) return;
    const t = this.now();
    if (!this.timer) this.firstAt = t;
    else clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.debounceMs, this.firstAt + this.maxMs - t));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fn();
    }, wait);
    (this.timer as any).unref?.();
  }
  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  /** Cancelled for good: later schedule() calls arm nothing (a discarded store, F01). */
  dispose() {
    this.disposed = true;
    this.cancel();
  }
}

/**
 * Seed checks of the first boot (§3.4 step 5.3): unique ids, no conflict markers, at least as many docs as the
 * newest automatic backup, every backup id present or tombstoned, and no doc older by updatedAt than in it.
 */
export function checkSeed(
  text: string,
  opts: { backupList?: any[] | null; isTombstoned?: (id: string) => boolean } = {}
): { ok: boolean; list: any[]; reasons: string[] } {
  const reasons: string[] = [];
  if (/^(<<<<<<< |=======$|>>>>>>> )/m.test(text)) reasons.push('marcas de conflicto de git');
  let list: any[] = [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) reasons.push('no es una lista');
    else list = parsed;
  } catch (e: any) {
    reasons.push(`no se puede leer (${String(e?.message || e).slice(0, 120)})`);
  }
  const ids = new Set<string>();
  for (const d of list) {
    const id = d?.id;
    if (typeof id !== 'string' || !id) reasons.push('documental sin id');
    else if (ids.has(id)) reasons.push(`id repetido: ${id}`);
    else ids.add(id);
  }
  const backup = Array.isArray(opts.backupList) ? opts.backupList : null;
  if (backup) {
    const tomb = opts.isTombstoned || (() => false);
    const liveBackup = backup.filter((d) => typeof d?.id === 'string' && !tomb(d.id));
    if (list.length < liveBackup.length) reasons.push(`${list.length} documentales, menos que la copia más reciente (${liveBackup.length})`);
    const byId = new Map(list.map((d) => [d?.id, d]));
    for (const b of liveBackup) {
      const cur = byId.get(b.id);
      if (!cur) {
        reasons.push(`falta ${b.id} (está en la copia más reciente)`);
        continue;
      }
      const bAt = Date.parse(String(b.updatedAt || ''));
      const cAt = Date.parse(String(cur.updatedAt || ''));
      if (Number.isFinite(bAt) && (!Number.isFinite(cAt) || cAt < bAt)) reasons.push(`${b.id} es más viejo que en la copia más reciente`);
    }
  }
  return { ok: reasons.length === 0, list, reasons };
}

export class DocStore {
  readonly blobs: BlobStore;
  readonly journal: Journal;
  readonly checkpoints: Checkpoints;
  readonly index = new LeafIndex();
  readonly tombstones: DocTombstones;

  private readonly metaPath: string;
  private meta: StoreMeta | null = null;
  /** meta changed in memory since the last saveMeta (the shutdown flush writes only dirty items) */
  private metaDirty = false;
  private docs = new Map<string, Entry>();
  private unavailable = new Map<string, UnavailableDoc>();
  private seqValue = 0;
  private booted = false;
  private degradedReason = '';
  private pausedReason = '';
  private storeWarningText = '';
  /** the disk guard alerted for the current episode (crossing into a warning; back to normal resets it) */
  private diskGuardEpisode = false;
  /** refused writes in memory: metadata, and the body when not-saved/ could not keep it (§3.3, §9.6) */
  private readonly notSavedRing: NotSavedRing;
  private dirtyCheckpoints = new Set<string>();
  private projectionDirty = false;
  private lastProjection: { hash: string; stamp: FileStamp | null } | null = null;
  private pendingExternal: { hash: string; since: number } | null = null;
  /** the hash of data/live found at boot when it was a ring entry (or the legacy file the boot imported, F19) */
  private bootDiskHash: string | null = null;
  /** the ring entry of a projection write that has not landed yet (F21: a retry replaces it, never piles up) */
  private unlandedProjectionHash: string | null = null;
  /** dispose() was called: nothing is written any more (a store discarded after a failed boot, F01) */
  private closed = false;
  private bootMaxCheckpointRev = 0;
  private readonly checkpointDebouncer: Debouncer;
  private readonly projectionDebouncer: Debouncer;
  /** +1 on every re-store (commit, key-order re-store, delete, unavailable or last-good change): cache key (J30) */
  private gen = 0;
  private projectionCache: { gen: number; tv: number; text: string; hash?: string } | null = null;
  private listCache: { gen: number; tv: number; text: string } | null = null;
  private ownPushCache: Set<string> | null = null;
  /** who asked for a delete that is still waiting for its journal line (in memory only: nothing is lost on restart) */
  private pendingDeleteCtx = new Map<string, CommitCtx>();
  private journalingPendingDeletes = false;
  private indexJob: Promise<void> | null = null;
  private compactJob: Promise<ReturnType<typeof compactAll>> | null = null;

  constructor(private readonly opts: StoreOptions) {
    const dir = opts.storeDir;
    this.blobs = new BlobStore(path.join(dir, 'blobs'));
    this.journal = new Journal(path.join(dir, 'journal'));
    this.checkpoints = new Checkpoints(path.join(dir, 'docs'), opts.checkpointOptions);
    this.metaPath = path.join(dir, 'meta.json');
    this.notSavedRing = opts.notSavedRing || new NotSavedRing();
    this.tombstones =
      opts.tombstones || new DocTombstones(path.join(dir, 'tombstones.json'), path.join(dir, 'deleted'), { now: opts.now, log: opts.log });
    const timers = opts.timers !== false;
    const now = () => this.now();
    // The debounced flushes run as the store's own job (F25): their timer is armed inside whichever request committed
    // last, and an external-edit quarantine found by the flush must never be recorded under that request's route.
    this.checkpointDebouncer = new Debouncer(
      () => runAsActor('server:store-checkpoint', () => this.flushCheckpoints()),
      opts.checkpointDebounceMs ?? 2000,
      opts.checkpointMaxMs ?? 10_000,
      now,
      timers
    );
    this.projectionDebouncer = new Debouncer(
      () => runAsActor('server:store-flush', () => this.flushProjection()),
      opts.projectionDebounceMs ?? 1000,
      opts.projectionMaxMs ?? 5000,
      now,
      timers
    );
  }

  /**
   * Stops a store that will not be used (F01): a boot that failed after commits had armed the debouncers (a three-way
   * import that threw half way, a data/live write that failed), or any store LiveDocs discards. Its timers are
   * cancelled and every later flush, projection write and meta save is a no-op, so it never writes data/live or
   * meta.json behind the legacy writer that took over (nor erases the legacy base that writer relies on).
   */
  dispose() {
    this.closed = true;
    this.checkpointDebouncer.dispose();
    this.projectionDebouncer.dispose();
  }

  // -------------------------------------------------------------------------------------------------------------
  // basics
  // -------------------------------------------------------------------------------------------------------------

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(msg: string) {
    (this.opts.log || console.log)(`[DocStore] ${msg}`);
  }

  get seq() {
    return this.seqValue;
  }

  /** The docs are loaded (reads work even while degraded or paused). */
  isReady() {
    return this.booted;
  }

  get degraded() {
    return this.degradedReason;
  }

  /** +1 on every re-store: the cache key of projectionText() and listJson() (with the tombstones' version). */
  get generation(): number {
    return this.gen;
  }

  /** Why the leaf index could not be built (null when fine), for /api/status (J28). */
  get indexError(): string | null {
    return this.index.error;
  }

  getMeta(): Readonly<StoreMeta> | null {
    return this.meta;
  }

  /** The frozen stored doc (no clone). A tombstoned id (a delete ingested from GitHub, too) reads as absent. */
  peek(id: string): Readonly<Doc> | undefined {
    if (this.tombstones.has(id)) return undefined;
    return this.docs.get(id)?.doc;
  }

  /** Every available frozen doc, projection order. */
  peekAll(): ReadonlyArray<Readonly<Doc>> {
    return this.sortedEntries().map((e) => e.doc);
  }

  /**
   * Every doc the projection shows, frozen, projection order: the available docs plus the last good bytes of the
   * unavailable ones (parsed once per change of those bytes). The read-only callers of `on` see the docs the tabs see
   * (F04): the CapCut never-move lock and the folder lookups must not lose an unavailable doc. Writers still read
   * readClones(), which never holds an unavailable doc (a write of one is refused).
   */
  peekProjection(): ReadonlyArray<Readonly<Doc>> {
    const out: Array<Readonly<Doc>> = [];
    for (const item of this.projectionItems()) {
      if (item.entry) {
        out.push(item.entry.doc);
        continue;
      }
      const u = item.unavailable;
      if (!u) continue;
      if (u.lastGoodFrozen === undefined) {
        try {
          const d = JSON.parse(u.lastGoodPretty || 'null');
          u.lastGoodFrozen = isPlainObject(d) ? deepFreeze(d as Doc) : null;
        } catch {
          u.lastGoodFrozen = null;
        }
      }
      if (u.lastGoodFrozen) out.push(u.lastGoodFrozen);
    }
    return out;
  }

  /** Deep clones for legacy callers; each carries BASE → the frozen doc it came from. */
  readClones(): Doc[] {
    return this.sortedEntries().map((e) => {
      const clone = JSON.parse(e.pretty) as Doc;
      (clone as any)[BASE] = e.doc;
      return clone;
    });
  }

  getDoc(id: string): { rev: number; doc: Readonly<Doc>; docHash: string } | null {
    if (this.tombstones.has(id)) return null;
    const e = this.docs.get(id);
    return e ? { rev: e.rev, doc: e.doc, docHash: e.hash } : null;
  }

  isUnavailable(id: string) {
    return this.unavailable.has(id);
  }

  unavailableDocs(): Array<{ docId: string; error: string; hasGoodBytes: boolean }> {
    return [...this.unavailable.entries()].map(([docId, u]) => ({ docId, error: u.error, hasGoodBytes: !!u.lastGoodPretty }));
  }

  /** An unavailable doc with no good bytes to publish: the Mac's pushes to main must wait (§3.4 step 3). */
  get pushesMustPause(): boolean {
    for (const [id, u] of this.unavailable) if (!u.lastGoodPretty && !this.tombstones.has(id)) return true;
    return false;
  }

  /** An unavailable doc's last good bytes (a fresh parse each call), for pushes and GET one (J6, J31). */
  unavailableLastGood(id: string): { doc: Doc; pretty: string; updatedAt: string } | null {
    const u = this.unavailable.get(id);
    if (!u?.lastGoodPretty || this.tombstones.has(id)) return null;
    try {
      return { doc: JSON.parse(u.lastGoodPretty) as Doc, pretty: u.lastGoodPretty, updatedAt: u.updatedAt || '' };
    } catch {
      return null;
    }
  }

  /** The last good docs of every unavailable doc (fresh clones, projection order): the guards' snapshot (§3 step 2). */
  unavailableLastGoodDocs(): Doc[] {
    const out: Doc[] = [];
    for (const item of this.projectionItems()) {
      if (!item.unavailable) continue;
      try {
        out.push(JSON.parse(item.pretty) as Doc);
      } catch {}
    }
    return out;
  }

  /** Every doc the projection shows, projection order: {id, title, rev, updatedAt} (GET /api/docs). */
  docIndex(): Array<{ id: string; title: string; rev: number; updatedAt: string; unavailable?: true }> {
    return this.projectionItems().map((i) => {
      if (!i.unavailable) {
        const e = i.entry!;
        return { id: i.id, title: String(e.doc.title ?? ''), rev: e.rev, updatedAt: e.updatedAt };
      }
      let title = '';
      let rev = 0;
      try {
        const d = JSON.parse(i.pretty);
        title = String(d?.title ?? '');
        rev = Number(d?.rev) || 0;
      } catch {}
      return { id: i.id, title, rev, updatedAt: i.updatedAt, unavailable: true as const };
    });
  }

  private sortedEntries(): Entry[] {
    return sortForProjection(
      [...this.docs.entries()].filter(([id]) => !this.tombstones.has(id)).map(([id, e]) => ({ ...e, id, updatedAt: e.updatedAt }))
    ) as any;
  }

  /** What the projection shows, in its order: every live doc plus the last good bytes of unavailable ones. */
  private projectionItems(): Array<{ id: string; updatedAt: string; pretty: string; entry?: Entry; unavailable?: UnavailableDoc }> {
    const items: Array<{ id: string; updatedAt: string; pretty: string; entry?: Entry; unavailable?: UnavailableDoc }> = [];
    for (const [id, e] of this.docs) if (!this.tombstones.has(id)) items.push({ id, updatedAt: e.updatedAt, pretty: e.pretty, entry: e });
    for (const [id, u] of this.unavailable) {
      if (u.lastGoodPretty && !this.tombstones.has(id)) items.push({ id, updatedAt: u.updatedAt || '', pretty: u.lastGoodPretty, unavailable: u });
    }
    return sortForProjection(items);
  }

  private tombstonesVersion(): number {
    const v = (this.tombstones as { version?: unknown }).version;
    return typeof v === 'number' ? v : -1;
  }

  /** JSON.stringify of the stored doc (rev included), built once per entry. */
  private compactOf(e: Entry): string {
    if (e.compact === undefined) e.compact = JSON.stringify(e.doc);
    return e.compact;
  }

  /**
   * The compact precheck (J30): a writer's doc that stringifies to the stored bytes (rev put back in its place) is
   * unchanged, with no canonical pass. Any mismatch (a transient `_` key, another key order) proves nothing.
   */
  private sameCompact(raw: Record<string, unknown>, e: Entry): boolean {
    try {
      return JSON.stringify({ ...raw, rev: e.rev }) === this.compactOf(e);
    } catch {
      return false;
    }
  }

  /** True when a raw doc equals the stored one (nothing of it is lost when it is not written). */
  private sameAsStored(raw: Record<string, unknown>): boolean {
    const known = typeof raw.id === 'string' ? this.docs.get(raw.id) : undefined;
    if (!known) return false;
    if (this.sameCompact(raw, known)) return true;
    try {
      return canonicalJson(stripForStore(raw)) === known.canon;
    } catch {
      return false;
    }
  }

  /**
   * What a refused write of a doc is kept as (J16): for a doc the store holds, only the top-level keys whose
   * canonical value differs from the stored doc (a removed key as {"$removed": true}); the whole doc otherwise.
   */
  private refusedPayload(raw: Record<string, unknown>): { value?: unknown; changed?: Record<string, unknown> } {
    const id = typeof raw.id === 'string' ? raw.id : '';
    const cur = id && !this.tombstones.has(id) ? this.docs.get(id) : undefined;
    if (!cur) return { value: raw };
    const writer = stripForStore(raw);
    const stored = cur.doc as Doc;
    const changed: Record<string, unknown> = {};
    const keys = new Set<string>(Object.keys(writer));
    for (const k of Object.keys(stored)) if (k !== 'rev') keys.add(k);
    for (const k of keys) {
      const a = writer[k];
      const b = stored[k];
      if (a === undefined && b === undefined) continue;
      if (a !== undefined && b !== undefined) {
        try {
          if (JSON.stringify(a) === JSON.stringify(b) || canonicalJson(a) === canonicalJson(b)) continue;
        } catch {}
      }
      changed[k] = a === undefined ? NOT_SAVED_REMOVED : a;
    }
    return { changed };
  }

  /**
   * Ops that could not be applied are kept (I3): not-saved with their value, and a note on the journal line.
   * An op whose intended result already holds (removing what is gone, adding what is there) is not a loss.
   */
  private keepNotApplied(
    docId: string,
    lost: Array<{ op: LeafOp; reason: string }>,
    readCurrent: (p: Path) => unknown,
    origin: Origin,
    notes: string[],
    out?: Array<{ docId: string; path: Path; reason: string }>
  ) {
    for (const { op, reason } of lost) {
      out?.push({ docId, path: op.p, reason });
      const removal = op.k === 'remove' || op.k === 'del' || (op.k === 'line' && lineOpKind(op) === 'delete');
      if ((reason === 'missing' && removal) || (reason === 'missing-element' && op.k === 'del')) continue;
      if (reason === 'exists' && canonicalJson(readCurrent(op.p) ?? null) === canonicalJson(op.nv ?? null)) continue;
      notes.push(`not-applied ${pathKey(op.p)} ${reason}`);
      this.notSaved({ reason: `not-applied:${reason}`, docId, value: { path: op.p, k: op.k, nv: op.nv }, origin });
    }
  }

  /**
   * A refused value goes to not-saved/ through opts.notSaved; the ring keeps its metadata, and its whole body only
   * when the append failed (or there is no writer), so a full disk never loses it silently (J2).
   */
  private notSaved(entry: NotSavedEntry) {
    const full: NotSavedEntry = { ...entry };
    if (!full.route && entry.origin?.route) full.route = entry.origin.route;
    let write: NotSavedWrite | null = null;
    let failed = !this.opts.notSaved;
    if (this.opts.notSaved) {
      try {
        const r = this.opts.notSaved(full);
        if (r && typeof r === 'object') {
          write = r;
          failed = r.ok === false;
        }
      } catch {
        failed = true;
      }
    }
    let body: string | undefined;
    if (failed) {
      try {
        body = JSON.stringify(full);
      } catch {}
    }
    this.notSavedRing.push({
      at: this.now(),
      reason: full.reason,
      ...(full.docId ? { docId: full.docId } : {}),
      ...(full.route ? { route: full.route } : {}),
      bytes: write?.bytes || (body ? Buffer.byteLength(body, 'utf8') : 0),
      file: write?.file ?? null,
      ...(body !== undefined ? { body } : {}),
    });
  }

  /** The last refused writes (metadata; the body only of those not-saved/ could not keep). */
  recentNotSaved(): ReadonlyArray<NotSavedRingEntry> {
    return this.notSavedRing.entries();
  }

  private alert(kind: Parameters<NonNullable<StoreOptions['onAlert']>>[0], message: string) {
    this.log(`AVISO (${kind}): ${message}`);
    try {
      this.opts.onAlert?.(kind, message);
    } catch {}
  }

  // -------------------------------------------------------------------------------------------------------------
  // pause flag, disk guard and ballast (§3.3, §3.6)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * `sync.storeWrites: paused`: every write is refused at once, without a restart (deletes keep their tombstone and
   * wait). The transition back journals the deletes that waited (§9.14).
   */
  setWritesPaused(paused: boolean, reason = 'pausado por el dueño') {
    const wasPaused = !!this.pausedReason;
    this.pausedReason = paused ? reason || 'pausado por el dueño' : '';
    if (wasPaused && !paused) this.journalPendingDeletes();
  }

  get writesPaused() {
    return this.pausedReason;
  }

  get ballastPath() {
    return path.join(this.opts.storeDir, 'ballast.bin');
  }

  hasBallast(): boolean {
    try {
      return fs.statSync(this.ballastPath).size >= (this.opts.ballastBytes ?? 512 * 1024 * 1024);
    } catch {
      return false;
    }
  }

  private ballastJob: Promise<boolean> | null = null;

  /**
   * Pre-allocates the ballast (real bytes, not a sparse file) off the event loop. Run after listen; resolves true
   * when it exists. Only with room to spare (4× its size free), and a failed attempt leaves no temp file behind.
   */
  ensureBallast(): Promise<boolean> {
    if (this.hasBallast()) return Promise.resolve(true);
    if (!this.ballastJob) {
      this.ballastJob = this.writeBallast().finally(() => {
        this.ballastJob = null;
      });
    }
    return this.ballastJob;
  }

  private async writeBallast(): Promise<boolean> {
    const size = this.opts.ballastBytes ?? 512 * 1024 * 1024;
    ensureDir(this.opts.storeDir);
    const tmp = `${this.ballastPath}.tmp`;
    // A temp file left by a write cut short (a kill in an earlier process) holds up to the ballast's size and never
    // counts as ballast: it goes first, before the free space is measured (F22). Never a write in progress: one at a
    // time here (ensureBallast) and one server per store (the owner lock).
    try {
      fs.unlinkSync(tmp);
    } catch {}
    try {
      const st = fs.statfsSync(this.opts.storeDir);
      if (Number(st.bavail) * Number(st.bsize) < size * 4) return false;
    } catch {}
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(tmp, 'w');
      const chunk = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
      let written = 0;
      while (written < size) {
        const { bytesWritten } = await fh.write(chunk, 0, Math.min(chunk.length, size - written));
        if (!(bytesWritten > 0)) throw new Error('escritura incompleta');
        written += bytesWritten;
      }
      await fh.sync();
      await fh.close();
      fh = null;
      await fs.promises.rename(tmp, this.ballastPath);
      return true;
    } catch (err) {
      this.log(`no se pudo reservar el espacio del almacén: ${String((err as any)?.message || err)}`);
      return false;
    } finally {
      if (fh) await fh.close().catch(() => {});
      await fs.promises.unlink(tmp).catch(() => {});
    }
  }

  private releaseBallast(): boolean {
    let freed = false;
    try {
      fs.unlinkSync(this.ballastPath);
      freed = true;
    } catch {}
    // A temp file left by a killed ballast write holds space too (F22); never the one this process is writing now.
    if (!this.ballastJob) {
      try {
        fs.unlinkSync(`${this.ballastPath}.tmp`);
        freed = true;
      } catch {}
    }
    return freed;
  }

  /**
   * Where the store's writers leave a temp when a kill cuts a write short before its rename (G11), as targets for
   * fsx.sweepStaleTemps (LiveDocs runs it at boot, once this boot is the store's writer): the projection (data/live),
   * meta.json and its .bak, OWNER.json, the tombstones file, the checkpoints and their .bak, the journal month files
   * (compaction, torn-tail repairs), the journal's write probe, the deleted docs' copies and the copies in foreign/.
   * Only those names. Never blobs/ (a blob's temp can be the only copy of a value a journal line names, which
   * BlobStore.recover renames into place) and never doc-backups/ (their own sweep, F26).
   */
  static tempSweepTargets(opts: Pick<StoreOptions, 'storeDir' | 'projectionPath' | 'foreignDir' | 'tombstones'>): TempSweepTarget[] {
    const storeDir = opts.storeDir;
    const tomb = opts.tombstones?.paths;
    const tombstonesFile = tomb?.file || path.join(storeDir, 'tombstones.json');
    const deletedDir = tomb?.deletedDir || path.join(storeDir, 'deleted');
    const projectionName = path.basename(opts.projectionPath);
    const tombstonesName = path.basename(tombstonesFile);
    const journalDir = path.join(storeDir, 'journal');
    const targets: TempSweepTarget[] = [
      atomicTempTarget(path.dirname(opts.projectionPath), (b) => b === projectionName),
      atomicTempTarget(storeDir, (b) => b === 'meta.json' || b === 'meta.json.bak' || b === 'OWNER.json'),
      atomicTempTarget(path.dirname(tombstonesFile), (b) => b === tombstonesName),
      atomicTempTarget(path.join(storeDir, 'docs'), (b) => /\.json(?:\.bak)?$/.test(b)),
      // probeWrite's 1-byte file (journal/.probe-<pid>), left when a kill lands between its write and its unlink.
      {
        dir: journalDir,
        writerPid: (name) => {
          const m = /^\.probe-([1-9]\d{0,6})$/.exec(name);
          return m ? Number(m[1]) : null;
        },
      },
      atomicTempTarget(deletedDir, (b) => /^[\w.-]{1,120}-\d+\.json\.gz$/.test(b)),
      atomicTempTarget(opts.foreignDir, (b) => /\.json\.gz$/.test(b)),
    ];
    let docDirs: fs.Dirent[] = [];
    try {
      docDirs = fs.readdirSync(journalDir, { withFileTypes: true });
    } catch {}
    for (const e of docDirs) {
      if (e.isDirectory()) targets.push(atomicTempTarget(path.join(journalDir, e.name), (b) => /^\d{4}-\d{2}\.jsonl$/.test(b)));
    }
    return targets;
  }

  /** True when a full disk has no ballast left: legacy routes then answer 500 on purpose (I4). */
  get fullDiskNoBallast(): boolean {
    return this.degradedReason === 'disco lleno' && !this.hasBallast();
  }

  get storeWarning() {
    return this.storeWarningText;
  }

  /**
   * Disk guard (§3.3): past 3 GB of store or below 10 GB free, warn the owner once per episode (crossing into a
   * warning; back to normal ends the episode), never on every 0.1 GB step (§9.7); the ballast comes back when free
   * space is above 10 GB again.
   */
  checkDiskGuard(info: { freeBytes: number; storeBytes: number }): string {
    const GB = 1024 * 1024 * 1024;
    let warning = '';
    if (info.storeBytes > 3 * GB) warning = `El almacén ocupa ${(info.storeBytes / GB).toFixed(1)} GB`;
    if (info.freeBytes < 10 * GB) warning = `Quedan ${(info.freeBytes / GB).toFixed(1)} GB libres en el disco`;
    if (warning && !this.diskGuardEpisode) this.alert('disk-guard', warning);
    this.diskGuardEpisode = !!warning;
    this.storeWarningText = warning;
    if (info.freeBytes > 10 * GB && !this.hasBallast()) void this.ensureBallast();
    return warning;
  }

  /**
   * Writes, fsyncs and deletes a 1-byte file in journal/ (J4): true when the journal is writable again, and then a
   * degraded store is no longer degraded (the 60 s disk guard calls it while degraded; nothing waits for a user
   * write to find out).
   */
  probeWrite(): boolean {
    if (this.opts.memoryOnly) return true;
    const dir = path.join(this.opts.storeDir, 'journal');
    const file = path.join(dir, `.probe-${process.pid}`);
    try {
      faultCheck('append', file);
      fs.mkdirSync(dir, { recursive: true });
      const fd = fs.openSync(file, 'w');
      try {
        writeAllSync(fd, Buffer.from('x'));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.unlinkSync(file);
    } catch {
      try {
        fs.unlinkSync(file);
      } catch {}
      return false;
    }
    if (this.degradedReason) {
      this.log(`el diario vuelve a escribirse (${this.degradedReason} resuelto)`);
      this.degradedReason = '';
    }
    return true;
  }

  private makeEntry(stored: Doc, rev: number, canon?: string): Entry {
    // The store keeps its own copy, as it will be after a restart (JSON round trip): the caller's objects are never
    // frozen, shared or changed later behind the store's back.
    const pretty = prettyDocJson(stored);
    const frozen = deepFreeze(JSON.parse(pretty) as Doc);
    const c = canon ?? canonicalJson(stripForStore(frozen));
    return {
      doc: frozen,
      rev,
      pretty,
      canon: c,
      hash: hashText(c),
      updatedAt: typeof frozen.updatedAt === 'string' ? frozen.updatedAt : '',
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // journal encoding
  // -------------------------------------------------------------------------------------------------------------

  private encodeOp(op: LeafOp, at?: { docId: string; burstKey: string; at: number; marked: boolean }): JournalOp {
    const jop: JournalOp = { p: op.p, k: op.k, ph: hashValue(op.pv), nh: hashValue(op.nv) };
    // A line op always says what it does, whoever built it (never inferred later from the values left).
    if (op.k === 'line') jop.lk = op.lk ?? lineOpKind(op);
    // Disk guard (§3.3): a large previous value that only continues a burst is written hash-only right away;
    // compaction would drop it anyway, and replay never needs previous values. "Continues" is stricter than
    // compaction's rule: the doc's previous commit was by the same origin less than 10 minutes ago, neither is a
    // marked line, and it left exactly this value (so nothing touched the path, or one around it, in between).
    let pvHashOnly = false;
    if (this.storeWarningText && op.pv !== undefined && at && !at.marked) {
      const last = this.lastDocCommit.get(at.docId);
      if (last && !last.marked && last.burstKey === at.burstKey && at.at - last.at < BURST_GAP_MS && last.nh.get(pathKey(op.p)) === jop.ph) {
        pvHashOnly = canonicalJson(op.pv).length > INLINE_VALUE_LIMIT;
      }
    }
    if (op.pv !== undefined && !pvHashOnly) jop.pv = this.blobs.externalize(op.pv);
    if (pvHashOnly) jop.dropped = ['pv'];
    if (op.nv !== undefined) jop.nv = this.blobs.externalize(op.nv);
    if (op.after !== undefined) jop.after = op.after;
    return jop;
  }

  private decodeOp(jop: JournalOp, tracker?: BudgetTracker | null): LeafOp & { dropped?: Array<'pv' | 'nv'> } {
    const op: LeafOp & { dropped?: Array<'pv' | 'nv'> } = { k: jop.k, p: jop.p };
    if (jop.lk) op.lk = jop.lk;
    if (jop.pv !== undefined) op.pv = this.decodeValue(jop.pv, tracker);
    if (jop.nv !== undefined) op.nv = this.decodeValue(jop.nv, tracker);
    if (jop.after !== undefined) op.after = jop.after;
    if (jop.dropped?.length) op.dropped = jop.dropped;
    return op;
  }

  /** A journal value; a blob is read, and counted against the budget when there is one (J26). */
  private decodeValue(v: unknown, tracker?: BudgetTracker | null): unknown {
    if (!tracker || !isBlobRef(v)) return this.blobs.internalize(v);
    if (tracker.blobBytes > tracker.maxBlobBytes) throw new TooMuchHistoryError(`más de ${tracker.maxBlobBytes} bytes de valores guardados`);
    const text = this.blobs.getJson(v.$blob);
    tracker.blobBytes += text.length;
    if (tracker.blobBytes > tracker.maxBlobBytes) throw new TooMuchHistoryError(`más de ${tracker.maxBlobBytes} bytes de valores guardados`);
    return JSON.parse(text);
  }

  /** Each doc's last commit (disk guard), updated after every append. */
  private lastDocCommit = new Map<string, { burstKey: string; at: number; marked: boolean; nh: Map<string, string> }>();

  // -------------------------------------------------------------------------------------------------------------
  // boot
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Synchronous boot (§3.4). Without meta.json and meta.json.bak it is a first boot: SeedRefusedError when the seed
   * is refused (nothing written), FirstBootFailedError when it fails before meta.json (its data/live moved to
   * foreign/). Otherwise meta comes from readMetaFile (meta.json, else its .bak); both unreadable throws.
   */
  boot(seed?: SeedSource): BootReport {
    if (this.booted) throw new Error('DocStore.boot ya se llamó');
    ensureDir(this.opts.storeDir);
    let report: BootReport;
    if (!fs.existsSync(this.metaPath) && !fs.existsSync(`${this.metaPath}.bak`)) {
      report = this.firstBoot(seed);
    } else {
      const meta = DocStore.readMetaFile(this.opts.storeDir, (m) => this.alert('meta-bak', m));
      if (!meta) throw new Error('meta.json y meta.json.bak no se pueden leer: el almacén no se abre');
      report = this.normalBoot(meta);
    }
    this.booted = true;
    report.seq = this.seqValue;
    report.docs = this.docs.size;
    return report;
  }

  /**
   * First boot (§9.10, J5), in order: (1) a data/live left without meta.json is a leftover: a gzip copy goes to
   * foreign/ and the file is removed; (2) the seed is ONLY the tracked file; (3) seed checks (a refusal writes
   * nothing); (4) the named backup; (5) checkpoints, journal (migration:init) and data/live, meta.json last.
   */
  private firstBoot(seed?: SeedSource): BootReport {
    if (!seed) throw new SeedRefusedError(['primer arranque sin origen de datos']);
    const memoryOnly = !!this.opts.memoryOnly;
    if (!memoryOnly) {
      try {
        this.moveLiveAside('live-sin-meta', true);
      } catch (err) {
        throw new FirstBootFailedError(`no se pudo apartar data/live: ${String((err as any)?.message || err)}`, err, null);
      }
    }
    const seedText = seed.readTrackedText();
    if (seedText === null || seedText === undefined) throw new SeedRefusedError(['no hay archivo de datos']);
    const check = checkSeed(seedText, {
      backupList: (seed.newestBackupList?.() as any[] | null) ?? null,
      isTombstoned: (id) => this.tombstones.has(id),
    });
    if (!check.ok) throw new SeedRefusedError(check.reasons);

    let retiredDir: string | undefined;
    try {
      // Leftovers of an earlier first boot that never wrote meta.json are moved aside, never reused (blobs with
      // them: only the retired journal names them).
      const leftovers = memoryOnly ? [] : ['docs', 'journal', 'blobs'].filter((d) => fs.existsSync(path.join(this.opts.storeDir, d)));
      if (leftovers.length) {
        // Never into an earlier attempt's folder (two attempts in the same millisecond).
        const base = path.join(this.opts.storeDir, `retired-${this.now()}`);
        retiredDir = base;
        for (let n = 2; fs.existsSync(retiredDir); n++) retiredDir = `${base}-${n}`;
        ensureDir(retiredDir);
        for (const d of leftovers) fs.renameSync(path.join(this.opts.storeDir, d), path.join(retiredDir, d));
        this.log(`primer arranque: restos de un intento anterior movidos a ${retiredDir}`);
      }

      if (!memoryOnly) this.opts.backup?.('primer-arranque-almacen', seedText);

      const now = this.now();
      let seq = Math.max(now, Math.floor(Number(seed.legacyRevision) || 0));
      const firstBootSeq = seq;
      const list = check.list.filter((d) => !this.tombstones.has(d.id));
      list.forEach((raw, i) => {
        const rev = seq + i;
        // No data is rewritten at first boot: the doc is stored as it is, plus its rev.
        const stored: Doc = { ...stripForStore(raw), rev };
        this.docs.set(String(raw.id), this.makeEntry(stored, rev));
      });
      seq = list.length ? seq + list.length - 1 : seq;
      this.seqValue = seq;
      this.gen++;

      for (const [docId, e] of memoryOnly ? [] : this.docs) {
        this.checkpoints.write({ docId, rev: e.rev, docHash: e.hash, savedAt: now, doc: e.doc as Doc });
      }
      for (const [docId, e] of memoryOnly ? [] : this.docs) {
        this.journal.append({
          seq: e.rev,
          rev: e.rev,
          docId,
          at: now,
          origin: { kind: 'migration', actor: 'store:first-boot' },
          ops: [],
          mark: 'migration:init',
        });
      }
      let known: string[] = [];
      try {
        known = seed.firstBootKnownBlobs ? seed.firstBootKnownBlobs() : resolveMainBlobShas(seed);
      } catch {
        known = resolveMainBlobShas(seed);
      }
      this.meta = {
        seq,
        storeVersion: STORE_VERSION,
        lastWriter: 'store',
        lastWriteAt: now,
        firstBootAt: now,
        firstBootSeq,
        projectionHashes: [],
        ownMainPushes: [],
        pulledMainHeads: [],
        knownMainBlobs: [...new Set((known || []).filter((s) => typeof s === 'string' && !!s))].slice(0, RING_KNOWN_BLOBS),
        ingestedMainCommits: [],
        lastIngestedMainCommit: null,
        canonicalSwitch: null,
        quarantinedTrackedShas: [],
      };
      // data/live in the store's format (each doc carries its rev), then meta.json last: without meta.json nothing
      // of this attempt is live.
      this.writeProjectionNow({ metaFirst: false });
      this.saveMeta();
    } catch (err) {
      if (memoryOnly || fs.existsSync(this.metaPath)) throw err;
      // Not a store yet: a .bak this attempt wrote must not reopen it, and its data/live goes to foreign/.
      try {
        fs.unlinkSync(`${this.metaPath}.bak`);
      } catch {}
      let movedLiveTo: string | null = null;
      try {
        movedLiveTo = this.moveLiveAside('primer-arranque-fallido', false);
      } catch (moveErr) {
        this.log(`primer arranque fallido: no se pudo apartar data/live (${String((moveErr as any)?.message || moveErr)})`);
      }
      throw new FirstBootFailedError(`falló el primer arranque del almacén: ${String((err as any)?.message || err)}`, err, movedLiveTo);
    }
    this.log(`primer arranque: ${this.docs.size} documentales, seq ${this.seqValue}`);
    return {
      firstBoot: true,
      docs: this.docs.size,
      seq: this.seqValue,
      unavailable: [],
      tornTails: 0,
      projection: memoryOnly ? 'ok' : 'created',
      retiredDir,
    };
  }

  /**
   * data/live without meta.json is never live data (J5): a gzip copy goes to foreign/ and the file is removed.
   * `mustCopy`: refuse to remove it when the copy cannot be written (a leftover may hold something unique); a file
   * this attempt wrote itself is removed anyway. Returns the copy, or null when there was no file (or no copy).
   */
  private moveLiveAside(label: string, mustCopy: boolean): string | null {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.opts.projectionPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    let copy: string | null = null;
    try {
      copy = writeForeignCopy(this.opts.foreignDir, bytes, label, { now: () => this.now() });
    } catch (err) {
      if (mustCopy) throw err;
    }
    fs.unlinkSync(this.opts.projectionPath);
    this.log(`data/live sin meta.json apartado${copy ? ` (copia en ${copy})` : ''}`);
    return copy;
  }

  private adoptMeta(meta: StoreMeta) {
    this.meta = {
      ...meta,
      projectionHashes: meta.projectionHashes || [],
      ownMainPushes: meta.ownMainPushes || [],
      pulledMainHeads: meta.pulledMainHeads || [],
      knownMainBlobs: meta.knownMainBlobs || [],
      ingestedMainCommits: normalizeIngestedMain((meta as any).ingestedMainCommits),
      lastIngestedMainCommit:
        typeof meta.lastIngestedMainCommit === 'string' && meta.lastIngestedMainCommit ? meta.lastIngestedMainCommit : null,
      canonicalSwitch: normalizeCanonicalSwitch((meta as any).canonicalSwitch),
      quarantinedTrackedShas: meta.quarantinedTrackedShas || [],
    };
    this.ownPushCache = null;
  }

  /** Normal boot. R21 (a reverted code's writes) is decided by the caller first: trackedFilesLookReverted (J1). */
  private normalBoot(meta: StoreMeta): BootReport {
    this.adoptMeta(meta);
    const now = this.now();
    const { maxSeq, tornTails } = this.loadDocsFromDisk(meta, { repair: true });
    // seq never goes down, and lands above any legacy counter a rollback may have handed out (§2.1).
    this.seqValue = Math.max(maxSeq, now + 100_000);
    this.meta!.seq = this.seqValue;
    this.metaDirty = true;

    const projection = this.checkProjectionAtBoot();
    if (this.unavailable.size) {
      this.log(`documentales no disponibles: ${this.unavailableDocs().map((u) => `${u.docId} (${u.error})`).join('; ')}`);
    }
    this.flushCheckpoints();
    this.gen++;
    // data/live already holding exactly these bytes (a clean stop, nothing replayed) is not written again; the store
    // is its writer again all the same, as after a write (an off period whose file never changed has nothing left
    // to import: lastWriter 'legacy' would read as "not imported yet" to export-live and to the revert runbook).
    if (projection === 'ok' && this.bootDiskHash && this.projectionHash() === this.bootDiskHash) {
      this.lastProjection = { hash: this.bootDiskHash, stamp: statStamp(this.opts.projectionPath) };
      this.projectionDirty = false;
      this.meta!.lastWriter = 'store';
      this.meta!.lastWriteAt = this.now();
      this.saveMeta();
    } else {
      this.writeProjectionNow();
    }
    return { firstBoot: false, docs: this.docs.size, seq: this.seqValue, unavailable: this.unavailableDocs(), tornTails, projection };
  }

  /**
   * Loads every doc: checkpoint (retries, .bak), then the journal lines above its rev. A doc whose journal or
   * checkpoint cannot be read is unavailable; the others load. `repair: false` writes nothing (rollback export).
   */
  private loadDocsFromDisk(meta: StoreMeta, opts: { repair: boolean }): { maxSeq: number; tornTails: number } {
    let maxSeq = Number(meta.seq) || 0;
    let tornTails = 0;
    this.bootMaxCheckpointRev = 0;
    const ids = new Set<string>(this.checkpoints.docIds());
    for (const id of this.journal.docIds()) ids.add(id);
    for (const docId of ids) {
      const jr = this.journal.readDoc(docId);
      // seq never goes below any rev the journal holds, deleted docs included (§2.1).
      for (const l of jr.lines) maxSeq = Math.max(maxSeq, l.seq);
      // Repairs first, deleted docs too (an undelete appends to this file later).
      for (const t of jr.torn) {
        tornTails++;
        if (opts.repair) this.journal.repairTornTail(t.file);
        this.log(`línea final incompleta en ${t.file} (descartada)`);
      }
      // A whole last line without its newline would have the next append glued onto it.
      if (opts.repair) for (const f of jr.unterminated) this.journal.terminate(f);
      if (this.tombstones.has(docId)) {
        // A delete whose journal line was still waiting when the server stopped (paused, a failed append, a Pages
        // delete ingested while refused): the doc loads hidden by its tombstone, as it was before the restart, so
        // journalPendingDeletes writes the line after listen (§9.14). A journaled delete loads nothing; a deleted doc
        // that cannot be rebuilt stays out (hidden anyway, never reported as unavailable; undelete reads deleted/).
        try {
          this.loadOneDoc(docId, jr, opts);
        } catch {
          /* hidden by its tombstone */
        }
        this.unavailable.delete(docId);
        if (this.docs.has(docId) && !this.pendingDeleteCtx.has(docId)) this.pendingDeleteCtx.set(docId, PENDING_AT_RESTART_CTX);
        continue;
      }
      // Per doc: anything that goes wrong (a missing blob, …) makes only this doc unavailable (§3.4).
      try {
        this.loadOneDoc(docId, jr, opts);
      } catch (err) {
        this.unavailable.set(docId, { error: `no se pudo reconstruir (${String((err as any)?.message || err).slice(0, 200)})` });
      }
    }
    // Checkpoint revs count too (a journal pruned below its checkpoint must not let seq fall back, §9.11).
    return { maxSeq: Math.max(maxSeq, this.bootMaxCheckpointRev), tornTails };
  }

  private loadOneDoc(docId: string, jr: ReturnType<Journal['readDoc']>, opts: { repair: boolean }) {
    if (jr.corrupt.length) {
      this.unavailable.set(docId, { error: `diario dañado (${jr.corrupt.map((c) => `${path.basename(c.file)}:${c.lineNo}`).join(', ')})` });
      return;
    }
    const cpRead = this.checkpoints.read(docId);
    let doc: Doc | null = null;
    let rev = 0;
    if (cpRead.ok) {
      doc = stripForStore(cpRead.cp.doc);
      rev = cpRead.cp.rev;
      if (Number.isFinite(rev)) this.bootMaxCheckpointRev = Math.max(this.bootMaxCheckpointRev, rev);
      if (cpRead.source === 'bak') this.log(`${docId}: punto de control dañado, se usó la copia .bak (${cpRead.error})`);
    } else if (cpRead.error !== 'no existe') {
      this.unavailable.set(docId, { error: `punto de control ilegible (${cpRead.error})` });
      return;
    }
    let replay = jr.lines.filter((l) => l.rev > rev);
    const structural = (l: JournalLine) => l.mark === 'create' || l.mark === 'undelete' || l.mark === 'delete';
    const lastStructural = [...replay].reverse().find(structural);
    if (lastStructural?.mark === 'delete') return; // deleted (its checkpoint is gone on purpose)
    if (!doc && !lastStructural) {
      if (replay.length) this.unavailable.set(docId, { error: 'sin punto de control ni creación en el diario' });
      return;
    }
    // A creation or undelete holds every field: replay starts there (what came before it no longer matters).
    if (lastStructural) replay = replay.slice(replay.indexOf(lastStructural));
    for (const line of replay) {
      if (line.mark === 'create' || line.mark === 'undelete') doc = {};
      if (!doc) continue;
      // Replay needs every new value above the checkpoint; compaction never drops those, so this is damage.
      if (line.ops.some((o) => o.dropped?.includes('nv') || (o.k === 'line' && !o.lk && o.dropped?.length))) {
        this.unavailable.set(docId, { error: `la línea ${line.seq} no tiene sus valores (compactada por encima del punto de control)` });
        return;
      }
      const res = applyOps(doc, line.ops.map((j) => this.decodeOp(j)));
      if (res.skipped.length) {
        this.unavailable.set(docId, { error: `la línea ${line.seq} no se pudo aplicar (${res.skipped[0].reason})` });
        return;
      }
      doc = res.doc;
      rev = line.rev;
    }
    if (!doc) return;
    this.docs.set(docId, this.makeEntry({ ...doc, rev }, rev));
    if (replay.length && opts.repair) this.dirtyCheckpoints.add(docId);
  }

  /** §3.4 step 4: a projection edited while the server was down is quarantined (or imported after a rollback). */
  private checkProjectionAtBoot(): BootReport['projection'] {
    this.bootDiskHash = null;
    const text = readTextIfExists(this.opts.projectionPath);
    if (text === null) return 'rewritten';
    const hash = sha256Hex(text);
    const ring = this.meta?.projectionHashes || [];
    const known = ring.some((r) => r.hash === hash);
    if (known) {
      // Any ring entry is accepted (a kill between the ring save and the rename leaves an older one, §9.2). The last
      // good bytes of docs that are unavailable now stay in the projection and in pushes.
      this.bootDiskHash = hash;
      this.takeLastGoodBytes(text);
      return ring[0]?.hash === hash ? 'ok' : 'rewritten';
    }
    if (this.meta?.lastWriter === 'legacy' && this.meta.legacyBase) {
      // The legacy file is the newest truth for unavailable docs too: their bytes stay in the projection.
      this.takeLastGoodBytes(text);
      this.importLegacyThreeWay(text, this.meta.legacyBase);
      return 'imported';
    }
    this.quarantine(text, 'Edición externa ignorada (proyección editada con el servidor parado)');
    return 'quarantined';
  }

  /** Unavailable docs' last good bytes, from a projection text (its hash is in the ring, or the legacy file). */
  private takeLastGoodBytes(text: string) {
    if (!this.unavailable.size) return;
    try {
      const list = JSON.parse(text);
      for (const d of Array.isArray(list) ? list : []) {
        const u = this.unavailable.get(d?.id);
        if (u) {
          u.lastGoodPretty = prettyDocJson(d);
          u.lastGoodCompact = undefined;
          u.lastGoodFrozen = undefined;
          u.updatedAt = String(d.updatedAt || '');
          this.gen++;
        }
      }
    } catch {}
  }

  // -------------------------------------------------------------------------------------------------------------
  // commits
  // -------------------------------------------------------------------------------------------------------------

  /** Not booted throws (a wiring error). Degraded does not block: the next successful append clears it. */
  private assertBooted() {
    if (!this.booted) throw new StoreUnavailableError('el almacén no arrancó');
  }

  /**
   * Appends the line, encoding its ops (blobs included) inside the same guard: an ENOSPC on a blob write releases
   * the ballast and retries like one on the journal.
   */
  private appendWithBallast(line: JournalLine, ops: LeafOp[]) {
    if (this.opts.memoryOnly) return;
    const at = { docId: line.docId, burstKey: burstKeyOf(line), at: line.at, marked: !!line.mark };
    const write = () => {
      line.ops = ops.map((o) => this.encodeOp(o, at));
      // A new blob's directory entry is on disk before the journal line that names it.
      this.blobs.syncNewDirs();
      this.journal.append(line);
    };
    try {
      write();
    } catch (err) {
      if (isEnospc(err) && this.releaseBallast()) {
        this.alert('disk-full', 'Disco lleno: se liberó el espacio de reserva del almacén; libera espacio pronto');
        write(); // a second failure propagates
        return;
      }
      throw err;
    }
  }

  /** Appends the journal line, then swaps the doc in memory. Throws (and marks degraded) when the append fails. */
  private commitDoc(
    docId: string,
    current: Entry | undefined,
    next: Doc | null,
    ctx: CommitCtx,
    opts: { mark?: JournalMark; notes?: string[]; legacy?: boolean; canon?: string } = {}
  ): { status: 'applied' | 'noop'; rev: number } {
    let draft = next;
    const notes = [...(opts.notes || [])];
    if (draft && this.opts.beforeCommit) {
      const r = this.opts.beforeCommit(draft, current?.doc, { docId, legacy: !!opts.legacy });
      draft = stripForStore(r.doc);
      if (r.notes?.length) notes.push(...r.notes);
    }
    const nextCanon = draft ? (draft === next && opts.canon !== undefined ? opts.canon : canonicalJson(draft)) : '';
    if (current && draft && nextCanon === current.canon && !opts.mark) return { status: 'noop', rev: current.rev };
    const before = current ? stripForStore(current.doc) : {};
    // A delete journals the removal of every field, so docAtRev can rebuild the doc before it (exact undo).
    const ops = diffLeaves(before, draft ?? {});
    if (!ops.length && !opts.mark) return { status: 'noop', rev: current?.rev ?? 0 };
    const rev = this.seqValue + 1;
    const line: JournalLine = {
      seq: rev,
      rev,
      docId,
      at: this.now(),
      origin: ctx.origin,
      ops: [],
    };
    if (ctx.txId) line.txId = ctx.txId;
    if (ctx.g?.length) line.g = ctx.g;
    if (opts.mark) line.mark = opts.mark;
    if (notes.length) line.notes = notes;
    try {
      this.appendWithBallast(line, ops);
    } catch (err) {
      const msg = String((err as any)?.message || err);
      const reason = isEnospc(err) ? 'disco lleno' : `no se pudo escribir el diario (${msg})`;
      if (reason !== this.degradedReason) this.alert('degraded', `Guardado en pausa: ${reason}`);
      this.degradedReason = reason;
      throw new StoreUnavailableError(reason);
    }
    if (this.degradedReason) {
      this.log(`el diario vuelve a escribirse (${this.degradedReason} resuelto)`);
      this.degradedReason = '';
    }
    this.seqValue = rev;
    if (this.meta) {
      this.meta.seq = rev;
      this.metaDirty = true;
    }
    if (!this.opts.memoryOnly) {
      this.lastDocCommit.set(docId, {
        burstKey: burstKeyOf(line),
        at: line.at,
        marked: !!line.mark,
        nh: new Map(line.ops.map((jop) => [pathKey(jop.p), jop.nh])),
      });
    }
    if (draft) {
      this.docs.set(docId, this.makeEntry({ ...draft, rev }, rev, nextCanon));
      this.dirtyCheckpoints.add(docId);
    } else {
      this.docs.delete(docId);
      this.dirtyCheckpoints.delete(docId);
    }
    this.gen++;
    if (this.opts.onCommit) {
      try {
        this.opts.onCommit({
          seq: rev,
          docId,
          rev,
          at: line.at,
          kind: draft ? 'upsert' : 'delete',
          changedPaths: line.ops.slice(0, 32).map((jop) => pathKey(jop.p)),
          ...(line.origin?.kind ? { originKind: line.origin.kind } : {}),
        });
      } catch (err) {
        this.log(`onCommit falló: ${String((err as any)?.message || err)}`);
      }
    }
    // A doc not indexed yet (before the build, or waiting for its turn in it) is read from disk when its turn comes;
    // one being read over several steps keeps the line for the end of its read (no detector call: its index is partial).
    if (!this.opts.memoryOnly && this.index.isIndexed(docId)) {
      try {
        this.opts.onJournaled?.(line, this.index);
      } catch (err) {
        this.log(`onJournaled falló: ${String((err as any)?.message || err)}`);
      }
      this.index.addLine(line);
    } else if (!this.opts.memoryOnly && this.index.isBuilding(docId)) {
      this.index.addLine(line);
    }
    this.projectionDirty = true;
    this.checkpointDebouncer.schedule();
    this.projectionDebouncer.schedule();
    return { status: 'applied', rev };
  }

  /**
   * Legacy whole-list write (§3.6): for each doc only the leaves the writer changed relative to its base (the BASE
   * symbol of a readClones() copy, else the current doc) are applied to the current doc. Docs missing from the list
   * are never deleted; a tombstoned id is never written (its values go to not-saved); an unknown id is created.
   */
  commitLegacyList(list: ReadonlyArray<unknown>, ctx: CommitCtx): LegacyCommitResult {
    this.assertBooted();
    const out: LegacyCommitResult = {
      changed: [],
      created: [],
      unchanged: 0,
      tombstoned: [],
      unavailable: [],
      failed: [],
      wouldConflict: [],
      skipped: [],
    };
    // Paused (§3.6): nothing is written; every doc that carries a change is kept in not-saved (its changed keys
    // only, J16), like degraded.
    if (this.pausedReason) {
      const msg = `escrituras en pausa: ${this.pausedReason}`;
      for (const raw of list) {
        if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id || this.sameAsStored(raw)) continue;
        out.failed.push({ docId: raw.id, error: msg });
        this.notSaved({ reason: 'store-paused', docId: raw.id, ...this.refusedPayload(raw), origin: ctx.origin, error: msg });
      }
      return out;
    }
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      const id = raw.id;
      if (typeof id !== 'string' || !id) continue;
      if (this.tombstones.has(id)) {
        this.notSaved({ reason: 'deleted', docId: id, value: raw, origin: ctx.origin });
        out.tombstoned.push(id);
        continue;
      }
      if (this.unavailable.has(id)) {
        this.notSaved({ reason: 'unavailable', docId: id, value: raw, origin: ctx.origin });
        out.unavailable.push(id);
        continue;
      }
      const cur = this.docs.get(id);
      // The compact precheck (J30): the stored bytes again (most docs of a whole-list write) cost one stringify.
      if (cur && this.sameCompact(raw, cur)) {
        out.unchanged++;
        continue;
      }
      try {
        let writer = stripForStore(raw);
        let writerCanon: string;
        try {
          writerCanon = canonicalJson(writer);
        } catch (e) {
          if (!(e instanceof NonFiniteNumberError)) throw e;
          // NaN or ±Infinity: stored as JSON.stringify writes them today (null), never a refused doc.
          writer = stripForStore(JSON.parse(JSON.stringify(writer)));
          writerCanon = canonicalJson(writer);
        }
        if (!cur) {
          if (!validIsoDate(writer.updatedAt)) writer.updatedAt = new Date(this.now()).toISOString();
          const r = this.commitDoc(id, undefined, writer, docCtx(ctx, id), { mark: 'create', legacy: true });
          out.created.push({ docId: id, rev: r.rev });
          continue;
        }
        if (writerCanon === cur.canon) {
          // Same content in another top-level key order: the stored doc takes the writer's order, as the file has
          // it today (nothing changed, so no journal line).
          const curKeys = Object.keys(cur.doc).filter((k) => k !== 'rev').join('\u0000');
          if (Object.keys(writer).join('\u0000') !== curKeys) {
            this.docs.set(id, this.makeEntry({ ...writer, rev: cur.rev }, cur.rev, cur.canon));
            this.gen++;
            if (!this.opts.memoryOnly) {
              this.dirtyCheckpoints.add(id);
              this.projectionDirty = true;
              this.checkpointDebouncer.schedule();
              this.projectionDebouncer.schedule();
            }
          }
          out.unchanged++;
          continue;
        }
        const baseRaw = (raw as any)[BASE];
        const base = isPlainObject(baseRaw) ? stripForStore(baseRaw) : null;
        const current = stripForStore(cur.doc);
        const notes: string[] = [];
        let next: Doc;
        if (!base || baseRaw === cur.doc || canonicalJson(base) === cur.canon) {
          // The writer started from the current version: its doc is the result.
          next = writer;
        } else {
          const readBase = leafReader(base);
          const readCur = leafReader(current);
          // A clip regenerated since the writer's base (another id in the same slot): the writer's changes to the
          // old clip never land on the new one (§2.7, clip-replaced).
          const replaced: Array<{ op: LeafOp; reason: string }> = [];
          const ops = diffLeaves(base, writer).filter((op) => {
            if (op.p[0] !== 'clips' || op.p.length < 2 || !isPlainObject(op.p[1])) return true;
            const b = readBase(['clips', op.p[1]] as Path) as any;
            const c = readCur(['clips', op.p[1]] as Path) as any;
            if (isPlainObject(b) && isPlainObject(c) && b.id && c.id && b.id !== c.id) {
              replaced.push({ op, reason: 'clip-replaced' });
              return false;
            }
            return true;
          });
          const res = applyOps(current, ops);
          this.keepNotApplied(id, [...replaced, ...res.skipped], readCur, ctx.origin, notes, out.skipped);
          for (const op of res.applied) {
            const nowVal = canonicalJson(readCur(op.p) ?? null);
            if (nowVal !== canonicalJson(readBase(op.p) ?? null) && nowVal !== canonicalJson(op.nv ?? null)) {
              out.wouldConflict.push({ docId: id, path: op.p });
              notes.push(`would-conflict ${pathKey(op.p)}`);
            }
          }
          next = alignKeyOrder(res.doc, writer);
        }
        // Legacy mode keeps the writer's updatedAt (§2.1); now only when it is missing or invalid.
        if (!validIsoDate(next.updatedAt)) next = { ...next, updatedAt: new Date(this.now()).toISOString() };
        const r = this.commitDoc(id, cur, next, docCtx(ctx, id), { notes, legacy: true, canon: next === writer ? writerCanon : undefined });
        if (r.status === 'applied') out.changed.push({ docId: id, rev: r.rev });
        else out.unchanged++;
      } catch (err) {
        const msg = String((err as any)?.message || err);
        out.failed.push({ docId: id, error: msg });
        this.notSaved({ reason: 'store-write-failed', docId: id, ...this.refusedPayload(raw), origin: ctx.origin, error: msg });
        if (err instanceof StoreUnavailableError) {
          // Every remaining doc of this write that carries a change is kept in not-saved too.
          const rest = list.slice(list.indexOf(raw) + 1);
          for (const r2 of rest) {
            if (isPlainObject(r2) && typeof r2.id === 'string' && r2.id && !this.sameAsStored(r2)) {
              out.failed.push({ docId: r2.id, error: msg });
              this.notSaved({ reason: 'store-write-failed', docId: r2.id, ...this.refusedPayload(r2), origin: ctx.origin, error: msg });
            }
          }
          break;
        }
      }
    }
    if (out.changed.length || out.created.length) this.journalPendingDeletes();
    return out;
  }

  /**
   * Ops on one doc. mode 'checked': every op's previous value must equal the current one (the no-op rule first: a
   * leaf already equal to the new value succeeds whatever its prev); otherwise nothing is applied. mode 'force':
   * prev is not checked. Used by restore, imports and (from P3) the CLI. Paused or a failed append: the ops are
   * kept in not-saved and the status says so.
   */
  commitDocOps(
    docId: string,
    ops: ReadonlyArray<LeafOp>,
    ctx: CommitCtx,
    opts: { mode: 'checked' | 'force'; mark?: JournalMark } = { mode: 'checked' }
  ): OpsCommitResult {
    this.assertBooted();
    if (this.pausedReason) {
      this.notSaved({ reason: 'store-paused', docId, value: ops, origin: ctx.origin, error: this.pausedReason });
      return { status: 'not-saved' };
    }
    if (this.tombstones.has(docId)) return { status: 'deleted' };
    if (this.unavailable.has(docId)) return { status: 'unavailable' };
    const cur = this.docs.get(docId);
    if (!cur) return { status: 'unknown' };
    const current = stripForStore(cur.doc);
    const read = leafReader(current);
    const live: LeafOp[] = [];
    const conflicts: Array<{ path: Path; current: unknown }> = [];
    for (const op of ops) {
      const nowVal = read(op.p);
      if (canonicalJson(nowVal ?? null) === canonicalJson(op.nv ?? null) && (nowVal === undefined) === (op.nv === undefined)) continue; // no-op
      if (opts.mode === 'checked') {
        const same = (nowVal === undefined && op.pv === undefined) || (nowVal !== undefined && op.pv !== undefined && canonicalJson(nowVal) === canonicalJson(op.pv));
        if (!same) {
          conflicts.push({ path: op.p, current: nowVal });
          continue;
        }
      }
      live.push(op);
    }
    if (conflicts.length) return { status: 'rejected', conflicts };
    if (!live.length) return { status: 'noop', rev: cur.rev };
    const res = applyOps(current, live);
    if (res.skipped.length && opts.mode === 'checked') {
      return { status: 'rejected', skipped: res.skipped.map((s) => ({ path: s.op.p, reason: s.reason })) };
    }
    // Checked and force commits stamp the server's now (§2.1).
    const next = { ...res.doc, updatedAt: new Date(this.now()).toISOString() };
    const notes: string[] = [];
    if (res.skipped.length) this.keepNotApplied(docId, res.skipped, read, ctx.origin, notes);
    let r: { status: 'applied' | 'noop'; rev: number };
    try {
      r = this.commitDoc(docId, cur, next, ctx, { mark: opts.mark, notes });
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.notSaved({ reason: 'store-write-failed', docId, value: ops, origin: ctx.origin, error: err.message });
      return { status: 'not-saved' };
    }
    if (r.status === 'applied') this.journalPendingDeletes();
    return { status: r.status, rev: r.rev, skipped: res.skipped.map((s) => ({ path: s.op.p, reason: s.reason })) };
  }

  /**
   * Compare mode only (memoryOnly): the shadow takes the legacy doc's exact bytes when the content is already equal
   * (nested key order), so one difference is reported once.
   */
  adoptForCompare(id: string, raw: unknown) {
    if (!this.opts.memoryOnly) throw new Error('adoptForCompare: solo para la sombra del modo comparación');
    const cur = this.docs.get(id);
    if (!cur) return;
    this.docs.set(id, this.makeEntry({ ...stripForStore(raw), rev: cur.rev }, cur.rev));
    this.gen++;
  }

  /** A new doc (create and duplicate routes). Refuses a tombstoned or existing id. */
  createDoc(doc: Doc, ctx: CommitCtx): OpsCommitResult {
    this.assertBooted();
    const id = doc?.id;
    if (typeof id !== 'string' || !id) return { status: 'rejected' };
    if (this.pausedReason) {
      this.notSaved({ reason: 'store-paused', docId: id, value: doc, origin: ctx.origin, error: this.pausedReason });
      return { status: 'not-saved' };
    }
    if (this.tombstones.has(id)) return { status: 'deleted' };
    if (this.docs.has(id) || this.unavailable.has(id)) return { status: 'rejected' };
    const stored = stripForStore(doc);
    if (!validIsoDate(stored.updatedAt)) stored.updatedAt = new Date(this.now()).toISOString();
    let r: { status: 'applied' | 'noop'; rev: number };
    try {
      r = this.commitDoc(id, undefined, stored, ctx, { mark: 'create' });
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.notSaved({ reason: 'store-write-failed', docId: id, value: doc, origin: ctx.origin, error: err.message });
      return { status: 'not-saved' };
    }
    if (r.status === 'applied') this.journalPendingDeletes();
    return { status: r.status, rev: r.rev };
  }

  /**
   * Delete = tombstone (§2.9, J13). The tombstone is recorded first, whatever the store state (paused, degraded),
   * with the stored content (or an unavailable doc's last good bytes) kept in deleted/, so peek, readClones and the
   * projection hide the doc at once; then the delete is journaled when writes are accepted. It is never taken back:
   * a recorded undelete would outweigh a concurrent Pages delete forever. Paused or a failed append: the tombstone
   * stays and the journal line waits ('journal-pending'): it is written after the next successful append, at the
   * unpause, or by journalPendingDeletes. An id the store does not hold gets its tombstone too ('not-found'); an
   * invalid id journals nothing ('invalid-id'). Throws only when the tombstone itself cannot be written (full disk).
   * `tombstoneAdded`: false when the id was already deleted.
   */
  deleteDoc(
    id: string,
    ctx: CommitCtx & { title?: string; by?: string }
  ): { status: DeleteStatus; rev?: number; tombstoneAdded?: boolean } {
    this.assertBooted();
    const cur = this.docs.get(id);
    let tombstoneAdded = false;
    if (!this.tombstones.has(id)) {
      const lastGood = cur ? null : this.unavailableLastGood(id);
      const content = cur ? cur.doc : lastGood?.doc;
      const title = String((cur ? cur.doc.title : lastGood?.doc.title) || ctx.title || '');
      if (!this.tombstones.add({ id, title, by: ctx.by || ctx.origin.kind }, content)) return { status: 'invalid-id' };
      tombstoneAdded = true;
    }
    if (!cur) return { status: 'not-found', tombstoneAdded };
    if (this.pausedReason) {
      this.pendingDeleteCtx.set(id, ctx);
      return { status: 'journal-pending', tombstoneAdded };
    }
    let rev: number;
    try {
      rev = this.commitDoc(id, cur, null, ctx, { mark: 'delete' }).rev;
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.pendingDeleteCtx.set(id, ctx);
      return { status: 'journal-pending', tombstoneAdded };
    }
    this.pendingDeleteCtx.delete(id);
    this.checkpoints.remove(id);
    this.journalPendingDeletes();
    return { status: 'deleted', rev, tombstoneAdded };
  }

  /**
   * Undelete (owner action): the content of the delete the current tombstone records (its own copy in deleted/, else
   * the journal's record of that delete) comes back with a new rev above the tombstone. Never an older delete's copy
   * (F06): when the newest copy was lost, the journal holds the exact content. The tombstone is cleared only after
   * the journal line is written.
   */
  undeleteDoc(id: string, ctx: CommitCtx): OpsCommitResult {
    this.assertBooted();
    if (this.pausedReason) throw new StoreUnavailableError(`escrituras en pausa: ${this.pausedReason}`);
    if (this.docs.has(id) && !this.tombstones.has(id)) return { status: 'rejected' };
    if (!this.tombstones.has(id)) return { status: 'unknown' };
    // A delete still waiting for its journal line is written first (undeleteDoc journals pending deletes lazily).
    this.recordRemoteDelete(id);
    let content: unknown = this.tombstones.keptContentOfCurrentDelete(id);
    if (!isPlainObject(content)) content = this.contentBeforeLastDelete(id);
    if (!isPlainObject(content)) return { status: 'unknown' };
    const stored: Doc = { ...stripForStore(content), updatedAt: new Date(this.now()).toISOString() };
    // From nothing: the undelete line holds every field (replay restarts the doc there).
    const r = this.commitDoc(id, undefined, stored, ctx, { mark: 'undelete' });
    // An unavailable doc that was deleted comes back as a live doc: its last good bytes are no longer shown beside it.
    this.unavailable.delete(id);
    this.tombstones.undelete(id);
    this.pendingDeleteCtx.delete(id);
    this.journalPendingDeletes();
    return { status: r.status === 'noop' ? 'applied' : r.status, rev: r.rev };
  }

  /**
   * Journals the delete of a doc the shared tombstones hide while the store still holds it (a delete ingested from
   * GitHub, or one that waited: paused or a failed append), then drops it from memory and checkpoints. False when
   * there is nothing to journal, while paused, or when the append fails (the delete stays pending; nothing else is
   * lost: the tombstone hides the doc). `ctx` defaults to the delete's own, else a GitHub remote tombstone.
   */
  recordRemoteDelete(id: string, ctx?: CommitCtx): boolean {
    const cur = this.docs.get(id);
    if (!cur || !this.tombstones.has(id)) return false;
    const useCtx = ctx ?? this.pendingDeleteCtx.get(id) ?? REMOTE_TOMBSTONE_CTX;
    if (this.pausedReason) {
      this.pendingDeleteCtx.set(id, useCtx);
      return false;
    }
    try {
      this.commitDoc(id, cur, null, useCtx, { mark: 'delete' });
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.pendingDeleteCtx.set(id, useCtx);
      return false;
    }
    this.pendingDeleteCtx.delete(id);
    this.checkpoints.remove(id);
    return true;
  }

  /**
   * Journals every delete still waiting (§9.14): ids the tombstones hide while the store holds them. Runs after each
   * successful commit, at the unpause transition, and on demand (after listen). Returns how many were journaled;
   * stops at the first failed append.
   */
  journalPendingDeletes(ctx?: CommitCtx): number {
    if (!this.booted || this.opts.memoryOnly || this.pausedReason || this.journalingPendingDeletes) return 0;
    const pending: string[] = [];
    for (const id of this.docs.keys()) if (this.tombstones.has(id)) pending.push(id);
    if (!pending.length) return 0;
    this.journalingPendingDeletes = true;
    let n = 0;
    try {
      for (const id of pending) {
        if (this.recordRemoteDelete(id, this.pendingDeleteCtx.get(id) ?? ctx)) n++;
        else if (this.degradedReason) break;
      }
    } finally {
      this.journalingPendingDeletes = false;
    }
    if (n) this.log(`${n} borrado(s) pendiente(s) anotado(s) en el diario`);
    return n;
  }

  /**
   * The doc right before its last journaled delete (the delete line holds every field), only while that delete is the
   * doc's last structural line: a create or undelete after it means the current delete was never journaled (the doc
   * was unavailable then), and this record would be an older delete's content (F06).
   */
  private contentBeforeLastDelete(id: string): Doc | null {
    const lines = this.journal.readDoc(id).lines;
    let del: JournalLine | undefined;
    for (let i = lines.length - 1; i >= 0 && !del; i--) {
      const mark = lines[i].mark;
      if (mark === 'create' || mark === 'undelete') return null;
      if (mark === 'delete') del = lines[i];
    }
    if (!del) return null;
    return this.docAtRev(id, del.rev - 1).doc;
  }

  // -------------------------------------------------------------------------------------------------------------
  // history, docAtRev, restore
  // -------------------------------------------------------------------------------------------------------------

  /** Journal lines of a doc, newest first, optionally only those touching a path (or below it). */
  history(id: string, opts: { path?: Path; limit?: number } = {}): JournalLine[] {
    const limit = opts.limit && opts.limit > 0 ? opts.limit : Number.MAX_SAFE_INTEGER;
    return this.historyScan(id, { path: opts.path, limit, maxScan: Number.MAX_SAFE_INTEGER }).lines;
  }

  /**
   * Bounded history (J26): month files newest first, lines newest first, stopping at `limit` matching lines (default
   * 50) or after `maxScan` lines read (default 50 000). `truncated`: older lines exist that were not looked at. The
   * path filter keeps lines with an op on the path or below it.
   */
  historyScan(id: string, opts: { path?: Path; limit?: number; maxScan?: number } = {}): { lines: JournalLine[]; truncated: boolean } {
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 50;
    const maxScan = opts.maxScan && opts.maxScan > 0 ? opts.maxScan : 50_000;
    const prefix = opts.path ? pathKey(opts.path) : '';
    const files = this.journal.filesNewestFirst(id);
    const out: JournalLine[] = [];
    let scanned = 0;
    for (let fi = 0; fi < files.length; fi++) {
      const lines = this.journal.readFile(files[fi], fi === 0).lines.sort((a, b) => b.seq - a.seq);
      for (let i = 0; i < lines.length; i++) {
        const more = i < lines.length - 1 || fi < files.length - 1;
        if (scanned >= maxScan) return { lines: out, truncated: true };
        scanned++;
        const l = lines[i];
        if (prefix && !l.ops.some((o) => {
          const k = pathKey(o.p);
          return k === prefix || k.startsWith(`${prefix}/`);
        })) continue;
        out.push(l);
        if (out.length >= limit) return { lines: out, truncated: more };
      }
    }
    return { lines: out, truncated: false };
  }

  /**
   * The doc as it was right after rev `rev` (exact undo of the journal lines above it). Inside a compacted burst
   * a value may be gone: that path keeps the nearest later boundary and is listed in `inexactPaths`. A rev older
   * than the journal kept for the doc is `beyondHorizon` (the oldest known state is returned, never exact).
   * `paths` (J26): only ops on those paths, their ancestors and their descendants are undone (the others are never
   * decoded), so the result is exact on those paths only; structural marks always apply. `budget`: refuses with
   * TooMuchHistoryError past that many lines to undo or blob bytes to decode.
   */
  docAtRev(id: string, rev: number, opts: { paths?: Path[]; budget?: HistoryBudget } = {}): DocAtRev {
    return this.docAtRevTracked(id, rev, opts.paths, opts.budget ? budgetTracker(opts.budget) : null);
  }

  private docAtRevTracked(id: string, rev: number, paths: Path[] | undefined, tracker: BudgetTracker | null): DocAtRev {
    const cur = this.docs.get(id);
    let doc: Doc | null = cur ? stripForStore(cur.doc) : null;
    const all = this.journal.readDoc(id).lines;
    const lines = all.filter((l) => l.rev > rev).sort((a, b) => b.rev - a.rev);
    if (tracker) {
      tracker.lines += lines.length;
      if (tracker.lines > tracker.maxLines) throw new TooMuchHistoryError(`más de ${tracker.maxLines} líneas del diario`);
    }
    const keys = paths?.length ? paths.map((p) => pathKey(p)) : null;
    const related = (k: string) => !keys || keys.some((p) => k === p || k.startsWith(`${p}/`) || p.startsWith(`${k}/`));
    const inexact = new Map<string, Path>();
    for (const line of lines) {
      // Undoing a delete starts from nothing (its ops removed every field); undoing a create ends with nothing.
      if (line.mark === 'delete') doc = {};
      if (!doc) continue;
      const usable: LeafOp[] = [];
      for (const jop of line.ops) {
        const k = pathKey(jop.p);
        if (!related(k)) continue;
        // Undo sets the op's previous value: missing when compaction dropped it (or when an old line op's kind can no
        // longer be told from its values).
        if (jop.dropped?.includes('pv') || (jop.k === 'line' && !jop.lk && jop.dropped?.length)) {
          inexact.set(k, jop.p);
          continue;
        }
        inexact.delete(k);
        usable.push(this.decodeOp(jop, tracker));
      }
      const res = applyOps(doc, invertOps(usable));
      for (const sk of res.skipped) inexact.set(pathKey(sk.op.p), sk.op.p);
      doc = res.doc;
      if (line.mark === 'create' || line.mark === 'undelete') doc = null;
    }
    // Lines are pruned as whole old files, so what remains is a suffix: if it starts after rev (and not with the
    // doc's creation), something between rev and it is no longer known.
    let beyondHorizon = false;
    if (cur && rev < cur.rev) {
      const earliest = all[0];
      if (!earliest || (rev < earliest.rev && earliest.mark !== 'create')) beyondHorizon = true;
    }
    return {
      doc,
      exact: inexact.size === 0 && !beyondHorizon,
      inexactPaths: [...inexact.values()],
      ...(beyondHorizon ? { beyondHorizon } : {}),
    };
  }

  /**
   * Restore (§3.9): a journaled commit back to the values of rev `rev` (optionally only some paths). Refuses with
   * TooMuchHistoryError past DEFAULT_HISTORY_BUDGET (or `opts.budget`).
   */
  restore(
    id: string,
    rev: number,
    /** `finish`: the caller completes the ops that set the doc back */
    opts: { paths?: Path[]; dryRun?: boolean; budget?: HistoryBudget; finish?: (before: Record<string, unknown>, ops: LeafOp[]) => LeafOp[] },
    ctx: CommitCtx
  ): { ops: LeafOp[]; result?: OpsCommitResult; inexactPaths: Path[] } {
    const cur = this.docs.get(id);
    if (!cur || this.tombstones.has(id)) {
      return { ops: [], inexactPaths: [], result: { status: this.tombstones.has(id) ? 'deleted' : 'unknown' } };
    }
    const target = this.docAtRev(id, rev, { paths: opts.paths?.length ? opts.paths : undefined, budget: opts.budget ?? DEFAULT_HISTORY_BUDGET });
    if (!target.doc) return { ops: [], inexactPaths: [], result: { status: 'unknown' } };
    // Older than the journal kept: the state at rev is not known, so nothing is set back to a guess.
    if (target.beyondHorizon) return { ops: [], inexactPaths: [], result: { status: 'rejected' } };
    let ops = diffLeaves(stripForStore(cur.doc), target.doc).filter((o) => !(o.p.length === 1 && (o.p[0] === 'updatedAt' || o.p[0] === 'id')));
    if (opts.paths?.length) {
      const prefixes = opts.paths.map((p) => pathKey(p));
      ops = ops.filter((o) => {
        const k = pathKey(o.p);
        return prefixes.some((p) => k === p || k.startsWith(`${p}/`));
      });
    }
    if (opts.finish && ops.length) ops = opts.finish(stripForStore(cur.doc) as Record<string, unknown>, ops);
    if (opts.dryRun || !ops.length) return { ops, inexactPaths: target.inexactPaths };
    const result = this.commitDocOps(id, ops, { ...ctx, origin: { ...ctx.origin, kind: 'restore' } }, { mode: 'checked', mark: 'restore' });
    return { ops, result, inexactPaths: target.inexactPaths };
  }

  // -------------------------------------------------------------------------------------------------------------
  // leaf index (built after listen)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * A doc's journal lines that may lie inside the index horizon: a month file whose month ended before the horizon
   * holds none (lines go to the file of their own month), so it is not read.
   */
  private indexLinesOf(docId: string, nowMs: number): JournalLine[] {
    const out: JournalLine[] = [];
    const files = this.indexFilesOf(docId, nowMs);
    for (let i = 0; i < files.length; i++) {
      for (const l of this.journal.readFile(files[i], i === files.length - 1).lines) out.push(l);
    }
    return out;
  }

  private indexFilesOf(docId: string, nowMs: number): string[] {
    return this.journal.files(docId).filter((file) => {
      const m = /^(\d{4})-(\d{2})$/.exec(path.basename(file, '.jsonl'));
      return !m || nowMs - Date.UTC(Number(m[1]), Number(m[2]), 1) <= JOURNAL_HORIZON_MS;
    });
  }

  /** Builds the leaf index at once (tests, tools): one doc at a time, no spread (J28). A failure sets indexError. */
  buildIndex() {
    try {
      const now = this.now();
      this.index.beginBuild(now);
      for (const id of this.journal.docIds()) this.index.addDocLines(id, this.indexLinesOf(id, now));
      this.index.finishBuild();
    } catch (err) {
      this.index.error = String((err as any)?.message || err).slice(0, 300);
      this.log(`no se pudo construir el índice del diario: ${this.index.error}`);
    }
  }

  /**
   * Builds the leaf index after listen, one doc at a time with setImmediate between steps (J27): the event loop never
   * waits for the whole journal, and a doc with a long journal is parsed INDEX_ROWS_PER_STEP rows per step (its
   * commits meanwhile wait in the index and are merged when its read ends). Commits to docs already indexed go into
   * the index as they happen; the others are read from disk when their turn comes (docs created meanwhile too). A
   * later beginBuild (buildIndex) makes it stop. Never rejects: a failure sets indexError.
   */
  buildIndexAsync(): Promise<void> {
    if (this.indexJob) return this.indexJob;
    const job: Promise<void> = this.runIndexBuild().finally(() => {
      if (this.indexJob === job) this.indexJob = null;
    });
    this.indexJob = job;
    return job;
  }

  private async runIndexBuild(): Promise<void> {
    const step = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const now = this.now();
      const serial = this.index.beginBuild(now);
      const current = () => this.index.buildSerial === serial;
      for (;;) {
        const pending = this.journal.docIds().filter((id) => !this.index.isIndexed(id));
        // Checked and finished in one synchronous step: no commit can fall between the two.
        if (!pending.length) {
          this.index.finishBuild();
          return;
        }
        for (const id of pending) {
          await step();
          if (!current()) return;
          if (this.index.isIndexed(id)) continue;
          // A small doc is read and indexed in one step; a long journal takes several, and from here on the doc's
          // commits wait in the index, so a line appended after a file was read is not lost.
          this.index.beginDoc(id);
          let left = INDEX_ROWS_PER_STEP;
          const pause = async () => {
            await step();
            left = INDEX_ROWS_PER_STEP;
            return current();
          };
          const lines: JournalLine[] = [];
          let maxReadSeq = -Infinity;
          for (const file of this.indexFilesOf(id, now)) {
            if (left <= 0 && !(await pause())) return;
            let rows: string[];
            try {
              rows = fs.readFileSync(file, 'utf8').split('\n');
            } catch (err: any) {
              if (err?.code === 'ENOENT') continue; // compaction removed a month file past the horizon
              throw err;
            }
            // Reading and splitting a long file is a step's work of its own.
            left -= rows.length >> 2;
            for (let i = 0; i < rows.length; ) {
              if (left <= 0 && !(await pause())) return;
              const end = Math.min(rows.length, i + left);
              for (let k = i; k < end; k++) {
                if (!rows[k]) continue;
                try {
                  const l = JSON.parse(rows[k]) as JournalLine;
                  if (typeof l?.seq === 'number' && typeof l?.docId === 'string' && Array.isArray(l?.ops)) {
                    lines.push(l);
                    if (l.seq > maxReadSeq) maxReadSeq = l.seq;
                  }
                } catch {} // a torn or damaged row: reported by the boot read, skipped here
              }
              left -= end - i;
              i = end;
            }
          }
          if (lines.length <= left) {
            // Everything in this one step: nothing can have been committed since beginDoc.
            if (this.index.isBuilding(id)) this.index.addDocLines(id, lines);
            continue;
          }
          // A long journal: sorted in one step (already in order but for a clock that went back), then added in
          // chunks while its commits keep waiting; finishDoc adds those the read did not see.
          if (!(await pause())) return;
          lines.sort((a, b) => a.seq - b.seq);
          for (let i = 0; i < lines.length; i += INDEX_ROWS_PER_STEP) {
            if (i && !(await pause())) return;
            this.index.addReadLines(id, lines, i, Math.min(lines.length, i + INDEX_ROWS_PER_STEP));
          }
          this.index.finishDoc(id, maxReadSeq);
        }
      }
    } catch (err) {
      // No doc keeps waiting lines for a read that will not end.
      this.index.cancelDocReads();
      this.index.error = String((err as any)?.message || err).slice(0, 300);
      this.log(`no se pudo construir el índice del diario: ${this.index.error}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // checkpoints, projection, meta, external edits
  // -------------------------------------------------------------------------------------------------------------

  flushCheckpoints() {
    this.checkpointDebouncer.cancel();
    if (this.opts.memoryOnly || this.closed) return;
    for (const docId of [...this.dirtyCheckpoints]) {
      const e = this.docs.get(docId);
      if (!e) {
        this.dirtyCheckpoints.delete(docId);
        continue;
      }
      try {
        this.checkpoints.write({ docId, rev: e.rev, docHash: e.hash, savedAt: this.now(), doc: e.doc as Doc });
        this.dirtyCheckpoints.delete(docId);
      } catch (err) {
        this.log(`no se pudo escribir el punto de control de ${docId}: ${String((err as any)?.message || err)}`);
      }
    }
  }

  /**
   * The live projection's text: every live doc plus unavailable docs' last good bytes, pretty-printed (today's file
   * format). One cached string per (generation, tombstones version) serves the flush and the backups (J30).
   */
  projectionText(): string {
    const tv = this.tombstonesVersion();
    const c = this.projectionCache;
    if (c && tv >= 0 && c.gen === this.gen && c.tv === tv) return c.text;
    const text = buildProjectionText(this.projectionItems().map((i) => i.pretty));
    this.projectionCache = { gen: this.gen, tv, text };
    return text;
  }

  /** sha256 of projectionText(), cached with it. */
  private projectionHash(): string {
    const text = this.projectionText();
    const c = this.projectionCache;
    if (c && c.text === text) {
      if (!c.hash) c.hash = sha256Hex(text);
      return c.hash;
    }
    return sha256Hex(text);
  }

  /**
   * The projection's list as compact JSON (= JSON.stringify of that list), joined from per-doc cached strings and
   * cached per (generation, tombstones version): byte-stable between unchanged polls (/api/cloud/sync, GET; J33).
   */
  listJson(): string {
    const tv = this.tombstonesVersion();
    const c = this.listCache;
    if (c && tv >= 0 && c.gen === this.gen && c.tv === tv) return c.text;
    const parts: string[] = [];
    for (const item of this.projectionItems()) {
      if (item.entry) parts.push(this.compactOf(item.entry));
      else if (item.unavailable) {
        const u = item.unavailable;
        if (u.lastGoodCompact === undefined) {
          try {
            u.lastGoodCompact = JSON.stringify(JSON.parse(u.lastGoodPretty || 'null'));
          } catch {
            continue;
          }
        }
        parts.push(u.lastGoodCompact);
      }
    }
    const text = `[${parts.join(',')}]`;
    this.listCache = { gen: this.gen, tv, text };
    return text;
  }

  /**
   * Writes the live projection. The ring entry {hash, seq} and meta are saved BEFORE the rename (§9.2): a kill in
   * between leaves the old file, whose hash is still in the ring, so the next boot never quarantines it. First boot
   * passes metaFirst:false (data/live first, meta.json last: without meta.json nothing of it is live).
   * Failing writes never push the file on disk out of the ring (F21): the entry of an attempt that did not land is
   * replaced by the next attempt's, and the on-disk hash is kept even when the ring is full.
   */
  private writeProjectionNow(opts: { metaFirst?: boolean } = {}) {
    if (this.opts.memoryOnly || this.closed) return;
    const text = this.projectionText();
    const hash = this.projectionHash();
    if (this.meta) {
      const onDisk = this.lastProjection?.hash ?? this.bootDiskHash;
      const unlanded = this.unlandedProjectionHash;
      const rest = this.meta.projectionHashes.filter((r) => r.hash !== hash && (r.hash !== unlanded || r.hash === onDisk));
      const ring = [{ hash, seq: this.seqValue }, ...rest].slice(0, RING_PROJECTIONS);
      if (onDisk && !ring.some((r) => r.hash === onDisk)) {
        const pinned = rest.find((r) => r.hash === onDisk);
        if (pinned) ring[ring.length - 1] = pinned;
      }
      this.meta.projectionHashes = ring;
      this.meta.lastWriter = 'store';
      this.meta.lastWriteAt = this.now();
      this.metaDirty = true;
      this.unlandedProjectionHash = hash;
      if (opts.metaFirst !== false) this.saveMeta();
    }
    writeAtomicDurable(this.opts.projectionPath, text);
    this.unlandedProjectionHash = null;
    this.lastProjection = { hash, stamp: statStamp(this.opts.projectionPath) };
    this.pendingExternal = null;
    this.projectionDirty = false;
  }

  flushProjection() {
    this.projectionDebouncer.cancel();
    if (this.closed || !this.projectionDirty) return;
    try {
      // An external edit made since the last write is kept before it is overwritten (§9.22: inside the try).
      this.checkExternalEdits({ beforeFlush: true });
      this.writeProjectionNow();
    } catch (err) {
      this.log(`no se pudo escribir la proyección: ${String((err as any)?.message || err)}`);
      // Tried again later (the journal already holds every commit).
      this.projectionDebouncer.schedule();
    }
  }

  /** meta.json.bak first, then meta.json, both atomic and fsynced (§9.12): one of them always parses. */
  saveMeta() {
    if (!this.meta || this.opts.memoryOnly || this.closed) return;
    this.meta.seq = this.seqValue;
    const text = JSON.stringify(this.meta);
    writeAtomicDurable(`${this.metaPath}.bak`, text);
    writeAtomicDurable(this.metaPath, text);
    this.metaDirty = false;
  }

  /** Synchronous flush (shutdown, tests, tools): only what is dirty (checkpoints, projection, meta). */
  flushSync() {
    this.flushCheckpoints();
    if (this.projectionDirty) this.flushProjection();
    else if (this.metaDirty) this.saveMeta();
  }

  /** A gzip copy in foreign/ (never applied). */
  private keepCopy(text: string | Buffer, label: string) {
    return writeForeignCopy(this.opts.foreignDir, text, label, { now: () => this.now() });
  }

  private quarantine(text: string | Buffer, reason: string, label = 'proyeccion') {
    const file = this.keepCopy(text, label);
    this.log(`${reason}: copia guardada en ${file}`);
    this.notSaved({ reason: 'external-edit', error: reason });
    return file;
  }

  /**
   * External edits of the live projection (§3.5): call every 2 s. A hand edit is kept in foreign/ and the
   * projection is rewritten after a settle time (at once before a flush). Nothing external is ever applied.
   */
  checkExternalEdits(opts: { beforeFlush?: boolean } = {}): 'ok' | 'settling' | 'quarantined' {
    if (this.closed || !this.lastProjection) return 'ok';
    const stamp = statStamp(this.opts.projectionPath);
    if (sameStamp(stamp, this.lastProjection.stamp) && !this.pendingExternal) return 'ok';
    const text = readTextIfExists(this.opts.projectionPath);
    const hash = text === null ? '' : sha256Hex(text);
    if (hash === this.lastProjection.hash) {
      this.lastProjection.stamp = stamp;
      this.pendingExternal = null;
      return 'ok';
    }
    const settleMs = this.opts.externalSettleMs ?? 10_000;
    if (!opts.beforeFlush) {
      if (!this.pendingExternal || this.pendingExternal.hash !== hash) {
        this.pendingExternal = { hash, since: this.now() };
        return 'settling';
      }
      if (this.now() - this.pendingExternal.since < settleMs) return 'settling';
    }
    if (text !== null) {
      this.quarantine(text, 'Edición externa ignorada');
      this.alert('external-edit', 'Edición externa de data/live ignorada; copia en foreign/');
    }
    this.pendingExternal = null;
    if (!opts.beforeFlush) this.writeProjectionNow();
    return 'quarantined';
  }

  // -------------------------------------------------------------------------------------------------------------
  // the legacy file after a rollback (three-way import, §3.4 step 4)
  // -------------------------------------------------------------------------------------------------------------

  private importLegacyThreeWay(text: string, legacyBase: { hash: string; seq: number }) {
    // A copy of the legacy file first: whatever cannot be imported stays recoverable.
    const copy = this.keepCopy(text, 'modo-antiguo');
    let list: any[] = [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      this.quarantine(text, 'Archivo del modo antiguo ilegible');
      return;
    }
    const ctx: CommitCtx = { origin: { kind: 'external-import', actor: 'store:legacy-import' } };
    let applied = 0;
    for (const raw of list) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string') continue;
      const id = raw.id;
      if (this.tombstones.has(id)) {
        // Deleted here while the legacy writer kept it: its bytes go to not-saved, never back into the store.
        this.notSaved({ reason: 'legacy-import:deleted', docId: id, value: raw, origin: ctx.origin });
        continue;
      }
      // Unavailable: its bytes from the legacy file stay in the projection (takeLastGoodBytes) and in `copy`.
      if (this.unavailable.has(id)) continue;
      const cur = this.docs.get(id);
      const fileDoc = stripForStore(raw);
      if (!cur) {
        this.commitDoc(id, undefined, fileDoc, ctx, { mark: 'create', legacy: true });
        applied++;
        continue;
      }
      const base = this.docAtRev(id, legacyBase.seq).doc;
      if (!base) {
        this.notSaved({ reason: 'legacy-import:no-base', docId: id, value: raw, origin: ctx.origin });
        continue;
      }
      const ops = diffLeaves(base, fileDoc);
      if (!ops.length) continue;
      const current = stripForStore(cur.doc);
      const res = applyOps(current, ops);
      const notes = ['legacy-three-way-import'];
      this.keepNotApplied(id, res.skipped, leafReader(current), ctx.origin, notes);
      const next = alignKeyOrder(res.doc, fileDoc);
      const r = this.commitDoc(id, cur, next, ctx, { legacy: true, notes });
      if (r.status === 'applied') applied++;
    }
    if (this.meta) {
      // The imported legacy file becomes a ring entry (its seq: the base it was written from), saved with the same
      // meta that drops the legacy base, before the rewritten projection is renamed over it: a kill in between leaves
      // this file, whose edits are all journaled, and the next boot rewrites it instead of quarantining it (F19, §9.2).
      const legacyHash = sha256Hex(text);
      this.meta.projectionHashes = [
        { hash: legacyHash, seq: legacyBase.seq },
        ...this.meta.projectionHashes.filter((r) => r.hash !== legacyHash),
      ].slice(0, RING_PROJECTIONS);
      this.bootDiskHash = legacyHash;
      this.meta.lastWriter = 'store';
      delete this.meta.legacyBase;
      this.metaDirty = true;
    }
    this.log(`archivo del modo antiguo importado a tres bandas: ${applied} documentales con cambios (copia en ${copy})`);
  }

  // -------------------------------------------------------------------------------------------------------------
  // GitHub bookkeeping (legacy pusher and puller record what came from git, so git results stay silent)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * A push of the Mac to main (R75): `seq` is the store's seq when the pushed bytes were built (default: now). The
   * blob becomes known. Callers persist with saveMeta().
   */
  recordMainPush(commit: string, blob: string, seq?: number) {
    if (!this.meta || !blob) return;
    const s = typeof seq === 'number' && Number.isFinite(seq) ? seq : this.seqValue;
    this.meta.ownMainPushes = [{ commit, blob, seq: s }, ...this.meta.ownMainPushes].slice(0, RING_MAIN);
    this.ownPushCache = null;
    this.metaDirty = true;
    this.addKnownBlob(blob);
  }

  /**
   * G08: a push whose ref PATCH GitHub refused (a 4xx: the ref did not move) is no push of the Mac's. Its entries go,
   * found by commit, never by blob (an earlier landed push can hold the same bytes, and must stay own); the blob stays
   * known. True when something was removed. Callers persist with saveMeta().
   */
  forgetMainPush(commit: string): boolean {
    if (!this.meta || !commit) return false;
    const kept = this.meta.ownMainPushes.filter((r) => r.commit !== commit);
    if (kept.length === this.meta.ownMainPushes.length) return false;
    this.meta.ownMainPushes = kept;
    this.ownPushCache = null;
    this.metaDirty = true;
    return true;
  }

  /**
   * G08: main's head is still the Mac's own push with data blob `blob`. Its newest entry moves to the front of the ring
   * with its commit and seq, so the head main is on never ages out however many attempts an outage records. True when
   * it moved (false: already first, or not an own push). Callers persist with saveMeta().
   */
  moveMainPushToFront(blob: string): boolean {
    if (!this.meta || !blob) return false;
    const ring = this.meta.ownMainPushes;
    const i = ring.findIndex((r) => r.blob === blob);
    if (i <= 0) return false;
    this.meta.ownMainPushes = [ring[i], ...ring.slice(0, i), ...ring.slice(i + 1)];
    this.ownPushCache = null;
    this.metaDirty = true;
    return true;
  }

  /**
   * A head of main pulled (R76, J35), also when its merge changed nothing: deduped by blob (the first pull of a blob
   * is its base), and the blob becomes known. Callers persist with saveMeta().
   */
  recordMainPull(commit: string, blob: string, seq?: number) {
    if (!this.meta || !blob) return;
    if (!this.meta.pulledMainHeads.some((r) => r.blob === blob)) {
      const s = typeof seq === 'number' && Number.isFinite(seq) ? seq : this.seqValue;
      this.meta.pulledMainHeads = [{ commit, blob, seq: s }, ...this.meta.pulledMainHeads].slice(0, RING_MAIN);
      this.metaDirty = true;
    }
    this.addKnownBlob(blob);
  }

  addKnownBlob(blob: string) {
    if (!this.meta || !blob) return;
    if (this.meta.knownMainBlobs[0] === blob) return;
    this.meta.knownMainBlobs = [blob, ...this.meta.knownMainBlobs.filter((b) => b !== blob)].slice(0, RING_KNOWN_BLOBS);
    this.metaDirty = true;
  }

  knownMainBlobs(): ReadonlySet<string> {
    return new Set(this.meta?.knownMainBlobs || []);
  }

  /** Blobs of the Mac's own pushes to main (I6: a fetched head with one of these is never merged back; J14, J31). */
  ownPushBlobs(): ReadonlySet<string> {
    if (!this.ownPushCache) this.ownPushCache = new Set((this.meta?.ownMainPushes || []).map((r) => r.blob));
    return this.ownPushCache;
  }

  /**
   * P4: commit `commit` of main (data blob `blob`) was ingested; `seq` is the store seq right after it (a no-op
   * included). Deduped by commit, the newest record first (ring 500). Callers persist with saveMeta().
   */
  recordIngestedMain(commit: string, blob: string, seq: number) {
    if (!this.meta || !commit || typeof seq !== 'number' || !Number.isFinite(seq)) return;
    const b = blob || '';
    const ring = this.meta.ingestedMainCommits;
    if (ring[0] && ring[0].commit === commit && ring[0].blob === b && ring[0].seq === seq) return;
    this.meta.ingestedMainCommits = [{ commit, blob: b, seq }, ...ring.filter((r) => r.commit !== commit)].slice(0, RING_INGESTED_MAIN);
    this.metaDirty = true;
  }

  /** P4: the first canonical tick's head and its seq (D7); null clears. Callers persist with saveMeta(). */
  setCanonicalSwitch(v: { anchor: string | null; anchorSeq: number | null; head: string; at: number } | null) {
    if (!this.meta) return;
    this.meta.canonicalSwitch = v ? { anchor: v.anchor, anchorSeq: v.anchorSeq, head: v.head, at: v.at } : null;
    this.metaDirty = true;
  }

  /** P4 shadow mode: its own cursor, so the canonical one is never moved by a dry run (null: none). */
  setShadowCursor(commit: string | null) {
    if (!this.meta) return;
    const next = commit || null;
    if ((this.meta as any).shadowLastCommit === next) return;
    (this.meta as any).shadowLastCommit = next;
    this.metaDirty = true;
  }

  /** P4 shadow mode: the dry ingestion's cursor. */
  shadowCursor(): string | null {
    return ((this.meta as any)?.shadowLastCommit as string | null) || null;
  }

  /** P4: the store seq right after commit `commit` was ingested (canonical rev(P)); undefined: not in the ring. */
  ingestedSeqOf(commit: string): number | null {
    if (!this.meta || !commit) return null;
    const r = this.meta.ingestedMainCommits.find((x) => x.commit === commit);
    return r ? r.seq : null;
  }

  /** P4: moves the ingestion cursor (null: none yet / restart at head). Callers persist with saveMeta(). */
  setIngestCursor(commit: string | null) {
    if (!this.meta) return;
    const next = commit || null;
    if (this.meta.lastIngestedMainCommit === next) return;
    this.meta.lastIngestedMainCommit = next;
    this.metaDirty = true;
  }

  /**
   * D25: the approximate rev(P) for one doc: the rev of its newest journal line with `at <= t` (t = P's committer
   * date, ms). Bounded scan (REV_AT_TIME_MAX_SCAN lines). Undefined: no such line in what was read (unknown doc,
   * history compacted away, or older than the scan reached).
   */
  revAtTime(id: string, t: number): number | null {
    if (!id || typeof t !== 'number' || !Number.isFinite(t)) return null;
    let lines: JournalLine[];
    try {
      lines = this.historyScan(id, { limit: REV_AT_TIME_MAX_SCAN, maxScan: REV_AT_TIME_MAX_SCAN }).lines;
    } catch {
      return null;
    }
    for (const l of lines) {
      if (typeof l.at === 'number' && l.at <= t && typeof l.rev === 'number' && Number.isFinite(l.rev)) return l.rev;
    }
    return null;
  }

  /** A tracked data file's blob quarantined by the watcher (§8): remembered with meta (ring 200), never reported twice. */
  noteQuarantinedTrackedSha(sha: string) {
    if (!this.meta || !sha) return;
    const list = this.meta.quarantinedTrackedShas || [];
    if (list.includes(sha)) return;
    this.meta.quarantinedTrackedShas = [sha, ...list].slice(0, RING_QUARANTINED_SHAS);
    this.metaDirty = true;
    try {
      this.saveMeta();
    } catch (err) {
      this.log(`no se pudo guardar meta.json: ${String((err as any)?.message || err)}`);
    }
  }

  isQuarantinedTrackedSha(sha: string): boolean {
    return !!sha && (this.meta?.quarantinedTrackedShas || []).includes(sha);
  }

  // -------------------------------------------------------------------------------------------------------------
  // compaction
  // -------------------------------------------------------------------------------------------------------------

  private protectNvAboveRev(docId: string): number {
    const revs = this.checkpoints.revs(docId);
    let min = Infinity;
    for (const r of revs) if (r < min) min = r;
    return revs.length ? min : 0;
  }

  /**
   * Burst compaction and 30-day retention of every doc's journal (nightly at 03:30 and when bursts close), then
   * blob GC. Checkpoints are flushed first; no value replay may need (above the older of a doc's checkpoint and
   * its .bak) is dropped. The leaf index is never rebuilt: compaction drops values, never hashes or lines, except
   * whole month files past the horizon, whose entries prune() drops (§9.16).
   */
  compact() {
    this.flushCheckpoints();
    const now = this.now();
    const r = compactAll(this.journal, this.blobs, now, { protectNvAboveRev: (docId) => this.protectNvAboveRev(docId) });
    if (r.gcSkipped) this.log(`recogida de blobs omitida: no se pudo leer todo el diario (${r.gcSkipped})`);
    if (r.filesDeleted.length) this.index.prune(now);
    return r;
  }

  /**
   * compact() one doc per setImmediate (J27), then the blob GC in one final synchronous step, so a blob written by a
   * commit meanwhile is never collected. One run at a time; never rejects (a failing doc is logged and skipped).
   */
  compactAsync(): Promise<ReturnType<typeof compactAll>> {
    if (this.compactJob) return this.compactJob;
    const job: Promise<ReturnType<typeof compactAll>> = this.runCompaction().finally(() => {
      if (this.compactJob === job) this.compactJob = null;
    });
    this.compactJob = job;
    return job;
  }

  private async runCompaction(): Promise<ReturnType<typeof compactAll>> {
    const out: CompactResult = { dropped: 0, filesRewritten: [], filesDeleted: [], blobsDeleted: 0 };
    try {
      this.flushCheckpoints();
      const now = this.now();
      for (const id of this.journal.docIds()) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          const r = compactDocJournal(this.journal, id, now, { protectNvAboveRev: (docId) => this.protectNvAboveRev(docId) });
          out.dropped += r.dropped;
          for (const f of r.filesRewritten) out.filesRewritten.push(f);
          for (const f of r.filesDeleted) out.filesDeleted.push(f);
        } catch (err) {
          this.log(`compactación de ${id} omitida: ${String((err as any)?.message || err)}`);
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (out.filesRewritten.length || out.filesDeleted.length) {
        // Fails closed (F05): when any journal file or folder cannot be read (a doc skipped above, say), no blob goes.
        const gc = gcBlobs(this.journal, this.blobs);
        out.blobsDeleted = gc.deleted;
        if (gc.skipped) {
          out.gcSkipped = gc.skipped;
          this.log(`recogida de blobs omitida: no se pudo leer todo el diario (${gc.skipped})`);
        }
      }
      if (out.filesDeleted.length) this.index.prune(now);
    } catch (err) {
      this.log(`la compactación falló: ${String((err as any)?.message || err)}`);
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------------------------
  // rollback (§3.6): rebuild data/live from checkpoints plus journal; the legacy writer's marks
  // -------------------------------------------------------------------------------------------------------------

  /**
   * The one reader of meta.json (§9.12, J3): meta.json, else meta.json.bak (saveMeta writes it first). A .bak that
   * is used is written back as meta.json and reported through `onBak` («meta.json ilegible: se usó la copia .bak»);
   * `repair: false` writes nothing (a reader that does not hold the owner lock, F20). null when neither parses (or
   * neither exists); never throws a raw SyntaxError.
   */
  static readMetaFile(storeDir: string, onBak?: (message: string) => void, opts: { repair?: boolean } = {}): StoreMeta | null {
    const metaPath = path.join(storeDir, 'meta.json');
    const parse = (file: string): { meta: StoreMeta | null; text: string | null } => {
      let text: string | null = null;
      try {
        text = readTextIfExists(file);
      } catch {
        return { meta: null, text: null };
      }
      if (text === null) return { meta: null, text: null };
      try {
        const m = JSON.parse(text);
        if (m && typeof m === 'object' && !Array.isArray(m) && Number.isFinite(Number(m.seq))) return { meta: m as StoreMeta, text };
      } catch {}
      return { meta: null, text };
    };
    const main = parse(metaPath);
    if (main.meta) return main.meta;
    const bak = parse(`${metaPath}.bak`);
    if (!bak.meta || bak.text === null) return null;
    if (opts.repair === false) return bak.meta;
    try {
      writeAtomicDurable(metaPath, bak.text);
    } catch {}
    try {
      onBak?.('meta.json ilegible: se usó la copia .bak');
    } catch {}
    return bak.meta;
  }

  /** meta.json.bak, then meta.json (atomic, fsynced): the order of saveMeta. */
  private static writeMetaFiles(storeDir: string, meta: StoreMeta) {
    const metaPath = path.join(storeDir, 'meta.json');
    const text = JSON.stringify(meta);
    writeAtomicDurable(`${metaPath}.bak`, text);
    writeAtomicDurable(metaPath, text);
  }

  /**
   * Rule (1) of an exportLive failure (§1, J3): when data/live parses and its sha256 is a ring entry, that entry
   * becomes meta.legacyBase (lastWriter legacy), so the legacy writer can run on data/live and the next `on` boot
   * imports its edits three-way. null when data/live is not a known projection or anything fails (never throws).
   */
  static adoptLiveAsLegacyBase(opts: StoreOptions): { hash: string; seq: number } | null {
    try {
      const meta = DocStore.readMetaFile(opts.storeDir, (m) => {
        try {
          opts.onAlert?.('meta-bak', m);
        } catch {}
      });
      if (!meta) return null;
      const text = readTextIfExists(opts.projectionPath);
      if (text === null) return null;
      if (!Array.isArray(JSON.parse(text))) return null;
      const hash = sha256Hex(text);
      const entry = (meta.projectionHashes || []).find((r) => r.hash === hash);
      if (!entry) return null;
      meta.legacyBase = { hash, seq: entry.seq };
      meta.lastWriter = 'legacy';
      meta.lastWriteAt = opts.now ? opts.now() : Date.now();
      DocStore.writeMetaFiles(opts.storeDir, meta);
      return { hash, seq: entry.seq };
    } catch {
      return null;
    }
  }

  /**
   * Rebuilds the projection from checkpoints plus journal with nothing open (no owner lock, no repairs) and writes it
   * to `target` (default: the live projection). Written to data/live, it becomes the base of the legacy writer, so
   * the next store boot imports the legacy file three-way; written to another file (`npm run docs -- export-live`,
   * the tracked files), its hash joins the ring and the writer, the legacy base and lastWriteAt stay as they were
   * (F07: no legacy writer runs on that file). Used by an `off` boot and by export-live. A target whose bytes are not
   * a projection the store wrote is kept in foreign/ first (`keptCopy`, label antes-de-exportar; J3), once per
   * content (a failing retry every minute adds no copy, F08).
   *
   * `mirror` (export-live --mirror; never with data/live): a second file whose bytes `mirror.text` builds from the
   * exported projection (the public docs/data copy, F28), written after the target; an old mirror with other bytes is
   * kept in foreign/ first (label antes-de-exportar-espejo). G03: the git blobs of both written files go to
   * meta.knownMainBlobs in the one meta write before either file, so R21 and the tracked-file watchers take the
   * export's own writes for the store's bytes (lastWriteAt, the R21 reference, is still not stamped).
   */
  static exportLive(
    opts: StoreOptions,
    target?: string,
    mirror?: ExportMirror
  ): {
    hash: string;
    seq: number;
    docs: number;
    unavailable: number;
    path: string;
    kept?: boolean;
    keptCopy?: string;
    mirror?: { path: string; hash: string; keptCopy?: string };
  } {
    const store = new DocStore({ ...opts, timers: false });
    const meta = DocStore.readMetaFile(opts.storeDir, (m) => store.alert('meta-bak', m));
    if (!meta) {
      if (fs.existsSync(store.metaPath) || fs.existsSync(`${store.metaPath}.bak`)) {
        throw new Error('meta.json y meta.json.bak no se pueden leer: no hay base para exportar');
      }
      throw new Error('el almacén no tiene meta.json: no hay nada que exportar');
    }
    // A second `off` boot in a row: the legacy writer wrote since the last export (the file is not one the store
    // wrote). Rebuilding would throw its edits away, so the file stays as it is, and so does legacyBase.
    const current = readTextIfExists(opts.projectionPath);
    if (meta.lastWriter === 'legacy' && meta.legacyBase && current !== null) {
      const curHash = sha256Hex(current);
      if (!(meta.projectionHashes || []).some((r) => r.hash === curHash)) {
        if (target) {
          throw new Error('el modo antiguo guardó cambios después de la última exportación: arranca en `on` para importarlos (o exporta sin destino)');
        }
        let docs = 0;
        try {
          docs = (JSON.parse(current) as unknown[]).length;
        } catch {}
        return { hash: curHash, seq: Number(meta.seq) || 0, docs, unavailable: 0, path: opts.projectionPath, kept: true };
      }
    }
    store.adoptMeta(meta);
    const { maxSeq } = store.loadDocsFromDisk(meta, { repair: false });
    store.seqValue = Math.max(maxSeq, Number(meta.seq) || 0);
    // Unavailable docs keep their last good bytes when the projection on disk is one the store wrote.
    const onDisk = readTextIfExists(opts.projectionPath);
    if (onDisk !== null && store.unavailable.size && (meta.projectionHashes || []).some((r) => r.hash === sha256Hex(onDisk))) {
      try {
        for (const d of JSON.parse(onDisk)) {
          const u = store.unavailable.get(d?.id);
          if (u) {
            u.lastGoodPretty = prettyDocJson(d);
            u.updatedAt = String(d.updatedAt || '');
          }
        }
      } catch {}
    }
    store.gen++;
    const text = store.projectionText();
    const hash = sha256Hex(text);
    const out = target || opts.projectionPath;
    const toLive = path.resolve(out) === path.resolve(opts.projectionPath);
    // The mirror's bytes come from this projection; a mirror that cannot be read is refused before anything is written.
    let mirrorOut: string | null = null;
    let mirrorText: string | null = null;
    let mirrorOld: Buffer | null = null;
    if (mirror) {
      mirrorOut = path.resolve(mirror.path);
      if (toLive || mirrorOut === path.resolve(out) || mirrorOut === path.resolve(opts.projectionPath)) {
        throw new Error('el espejo debe ser otro archivo que el destino y que data/live');
      }
      mirrorText = mirror.text(text);
      if (typeof mirrorText !== 'string') throw new Error('el espejo no recibió texto');
      try {
        mirrorOld = fs.readFileSync(mirrorOut);
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw new ExportMirrorError(mirrorOut, false, err);
      }
    }
    // J3: bytes the store never wrote (legacy edits, a hand edit) are kept before they are overwritten; deduped by
    // sha (F08): the read-only retry every minute keeps the same file once, not once per failed attempt.
    let keptCopy: string | undefined;
    let existing: Buffer | null = null;
    try {
      existing = fs.readFileSync(out);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (existing) {
      const oldHash = sha256Hex(existing);
      if (oldHash !== hash && !(meta.projectionHashes || []).some((r) => r.hash === oldHash)) {
        keptCopy = writeForeignCopy(opts.foreignDir, existing, 'antes-de-exportar', { now: () => store.now(), dedupe: true });
      }
    }
    let mirrorKept: string | undefined;
    if (mirrorOld && mirrorText !== null && !mirrorOld.equals(Buffer.from(mirrorText, 'utf8'))) {
      mirrorKept = writeForeignCopy(opts.foreignDir, mirrorOld, 'antes-de-exportar-espejo', { now: () => store.now(), dedupe: true });
    }
    const m = store.meta!;
    m.seq = store.seqValue;
    m.projectionHashes = [{ hash, seq: store.seqValue }, ...m.projectionHashes.filter((r) => r.hash !== hash)].slice(0, RING_PROJECTIONS);
    // G03: the files written outside data/live are the store's own bytes, known like a blob it pushed: R21 never reads
    // them as a reverted code's write, and the tracked-file watchers never quarantine them. (Not quarantinedTrackedShas:
    // that ring is foreign content already copied to foreign/ and reported.)
    if (!toLive) {
      store.addKnownBlob(gitBlobShaOf(text));
      if (mirrorText !== null) store.addKnownBlob(gitBlobShaOf(mirrorText));
    }
    // The ring entry and the known blobs are on disk before the files (§9.2); the legacy base only once the file is there.
    DocStore.writeMetaFiles(opts.storeDir, m);
    writeAtomicDurable(out, text);
    if (mirrorOut !== null && mirrorText !== null) {
      try {
        writeAtomicDurable(mirrorOut, mirrorText);
      } catch (err) {
        throw new ExportMirrorError(mirrorOut, true, err);
      }
    }
    // Another file than data/live (F07): no legacy writer runs on it, so nothing reads as an off period afterwards
    // (a second export-live is not refused, a hand edit of data/live is still quarantined at the next `on` boot).
    if (toLive) {
      m.legacyBase = { hash, seq: store.seqValue };
      m.lastWriter = 'legacy';
      m.lastWriteAt = store.now();
      DocStore.writeMetaFiles(opts.storeDir, m);
    }
    return {
      hash,
      seq: store.seqValue,
      docs: store.docs.size,
      unavailable: store.unavailable.size,
      path: out,
      ...(keptCopy ? { keptCopy } : {}),
      ...(mirrorOut !== null && mirrorText !== null
        ? { mirror: { path: mirrorOut, hash: sha256Hex(mirrorText), ...(mirrorKept ? { keptCopy: mirrorKept } : {}) } }
        : {}),
    };
  }

  /**
   * While running `off`, the legacy writer marks each write (never adds its hash to the ring: §3.4 step 4). Reads
   * meta through readMetaFile, writes .bak then meta.json, and throws when meta cannot be read or written, or when
   * no legacy base is recorded (LegacyBaseMissingError: no legacy write is accepted without one; the caller switches
   * to read-only, J3).
   */
  static markLegacyWrite(storeDir: string, nowMs: number = Date.now()) {
    const meta = DocStore.readMetaFile(storeDir);
    if (!meta) throw new Error('meta.json ilegible: no se puede anotar la escritura del modo antiguo');
    if (!meta.legacyBase) throw new LegacyBaseMissingError();
    meta.lastWriter = 'legacy';
    meta.lastWriteAt = nowMs;
    DocStore.writeMetaFiles(storeDir, meta);
  }

  // -------------------------------------------------------------------------------------------------------------
  // import-foreign (§3.5): three-way, never two-way; nothing is applied without explicit paths
  // -------------------------------------------------------------------------------------------------------------

  /**
   * The store's seq when a file of time `atMs` was written: the newest line with at ≤ atMs over every doc. Month
   * files are named by their lines' month, so later months are skipped unread and each doc stops at the first file
   * (newest first) that holds such a line (J26).
   */
  private lastSeqAtOrBefore(atMs: number): number {
    const month = monthOf(atMs);
    let best = 0;
    for (const id of this.journal.docIds()) {
      const files = this.journal.filesNewestFirst(id);
      for (let fi = 0; fi < files.length; fi++) {
        if (path.basename(files[fi], '.jsonl') > month) continue;
        let found = false;
        for (const l of this.journal.readFile(files[fi], fi === 0).lines) {
          if (l.at <= atMs) {
            found = true;
            if (l.seq > best) best = l.seq;
          }
        }
        if (found) break;
      }
    }
    return best;
  }

  /**
   * Finds the base of an external file (the store state when it was written) and proposes only the leaves the file
   * changed relative to that base, with the direction of each. Without a known base (a file older than every journal
   * line, or a base older than the journal kept for that doc) nothing is compared two-way (F11): each leaf the file
   * differs on is 'file-older', refused without --force, and fileOlderThanLive is true.
   */
  proposeForeignImport(text: string, opts: { mtimeMs?: number; docId?: string; budget?: HistoryBudget } = {}): ForeignProposal {
    const list = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error('el archivo no es una lista de documentales');
    const hash = sha256Hex(text);
    const blob = gitBlobShaOf(text);
    const meta = this.meta;
    let baseSeq: number | null = null;
    let baseSource: ForeignProposal['baseSource'] = 'mtime';
    const ring = meta?.projectionHashes.find((r) => r.hash === hash);
    const pushed = meta?.ownMainPushes.find((r) => r.blob === blob) || meta?.pulledMainHeads.find((r) => r.blob === blob);
    if (ring) {
      baseSeq = ring.seq;
      baseSource = 'projection';
    } else if (pushed) {
      baseSeq = pushed.seq;
      baseSource = 'main-blob';
    } else {
      if (meta?.knownMainBlobs.includes(blob)) baseSource = 'main-blob';
      baseSeq = this.lastSeqAtOrBefore(opts.mtimeMs ?? this.now()) || null;
    }
    // One budget for the whole proposal (J26): «demasiado historial» rather than an unbounded synchronous read.
    const tracker = budgetTracker(opts.budget ?? DEFAULT_HISTORY_BUDGET);
    const items: ForeignProposal['items'] = [];
    for (const raw of list) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string') continue;
      const id = raw.id;
      if (opts.docId && id !== opts.docId) continue;
      if (this.tombstones.has(id)) continue;
      const cur = this.docs.get(id);
      const current = cur ? stripForStore(cur.doc) : null;
      // No base found: the oldest state the journal knows (never a two-way diff against current). That state is newer
      // than the file, so a value the file holds there is an older one, never a change of the file (F11).
      const at = cur ? this.docAtRevTracked(id, baseSeq ?? 0, undefined, tracker) : null;
      const base = at ? at.doc : null;
      const noBase = !!cur && (baseSeq === null || !!at?.beyondHorizon);
      const fileDoc = stripForStore(raw);
      const ops = diffLeaves(base ?? {}, fileDoc).filter(
        (o) => !(o.p.length === 1 && (o.p[0] === 'updatedAt' || o.p[0] === 'id'))
      );
      const readCur = leafReader(current);
      const readBase = leafReader(base);
      for (const op of ops) {
        const nowVal = readCur(op.p);
        const baseVal = readBase(op.p);
        if (canonicalJson(nowVal ?? null) === canonicalJson(op.nv ?? null)) continue; // already equal
        const currentMoved = canonicalJson(nowVal ?? null) !== canonicalJson(baseVal ?? null);
        items.push({
          docId: id,
          path: op.p,
          op,
          current: nowVal,
          direction: !cur ? 'new-doc' : noBase || currentMoved ? 'file-older' : 'file-change',
          note: !cur
            ? 'documental que no existe ahora'
            : noBase
              ? 'sin base conocida: el archivo es más viejo que el diario'
              : currentMoved
                ? 'el archivo es más viejo que lo actual'
                : 'cambio del archivo',
        });
      }
    }
    return { baseSeq, baseSource, fileOlderThanLive: baseSeq === null || baseSeq < this.seqValue, items };
  }

  /**
   * Applies chosen paths of a proposal as checked ops whose prev is the value the proposal compared against: a leaf
   * that changed since the proposal is refused, never overwritten (refused without paths).
   */
  applyForeignImport(proposal: ForeignProposal, opts: { paths: Path[]; force?: boolean }, ctx: CommitCtx) {
    if (!opts.paths?.length) throw new Error('--apply necesita --paths');
    if (!opts.force && proposal.baseSource === 'main-blob') throw new Error('el archivo es una versión de GitHub; usa --force si de verdad quieres aplicarlo');
    if (!opts.force && proposal.items.some((i) => i.direction === 'file-older')) {
      throw new Error('el archivo es más viejo que lo actual en alguna ruta; usa --force para aplicarlo igualmente');
    }
    const prefixes = opts.paths.map((p) => pathKey(p));
    const byDoc = new Map<string, LeafOp[]>();
    const results: Record<string, OpsCommitResult> = {};
    for (const it of proposal.items) {
      const k = pathKey(it.path);
      if (!prefixes.some((p) => k === p || k.startsWith(`${p}/`))) continue;
      if (it.direction === 'new-doc') continue;
      const op = foreignOpAgainst(it.op, it.current);
      if (!op) {
        results[it.docId] = { status: 'rejected', skipped: [{ path: it.path, reason: 'element-replace-unsupported' }] };
        continue;
      }
      const list = byDoc.get(it.docId) || [];
      list.push(op);
      byDoc.set(it.docId, list);
    }
    for (const [docId, ops] of byDoc) {
      if (results[docId]) continue;
      results[docId] = this.commitDocOps(docId, ops, { ...ctx, origin: { ...ctx.origin, kind: 'external-import' } }, { mode: 'checked' });
    }
    return results;
  }
}

/**
 * The op that takes a leaf from `current` (its value when the proposal was made) to the file's value, whatever kind
 * the base→file op was: a line the file adds that current already has is a replace, and so on. null for a whole
 * collection element that both have with different contents (not supported: change its fields instead).
 */
function foreignOpAgainst(op: LeafOp, current: unknown): LeafOp | null {
  const out: LeafOp = { k: op.k, p: op.p };
  if (current !== undefined) out.pv = current;
  if (op.nv !== undefined) out.nv = op.nv;
  if (op.after !== undefined) out.after = op.after;
  if (op.k === 'line') {
    out.lk = op.nv === undefined ? 'delete' : current === undefined ? 'insert' : 'replace';
  } else if (op.k === 'set' || op.k === 'del') {
    out.k = op.nv === undefined ? 'del' : 'set';
  } else if (op.k === 'insert' || op.k === 'remove') {
    if (op.nv !== undefined && current !== undefined) return null;
    out.k = op.nv === undefined ? 'remove' : 'insert';
  }
  return out;
}

export interface ForeignProposal {
  baseSeq: number | null;
  baseSource: 'projection' | 'main-blob' | 'mtime';
  fileOlderThanLive: boolean;
  items: Array<{
    docId: string;
    path: Path;
    op: LeafOp;
    /** the current value when the proposal was made (the checked prev at apply time) */
    current?: unknown;
    direction: 'file-change' | 'file-older' | 'new-doc';
    note: string;
  }>;
}

function gitBlobShaOf(text: string) {
  return gitBlobSha(text);
}

/**
 * Synchronous flush at shutdown (§3.5, P1.3 §9.3 and §11). The flush runs in the process 'exit' listener, reached
 * through flowPcManager's `once('SIGTERM'|'SIGINT', … process.exit(0))` (or test mode's identical listeners), and
 * then runs `extra` (releasing the owner lock: only once exit is certain). It writes only what is dirty: the
 * per-commit fsynced journal is the durable record, and the projection's ring entry is saved before its rename, so a
 * kill that lands mid-flush still leaves a ring projection for the next boot.
 *
 * The signal listeners are APPENDED, never prepended: under launchd the server is tsx's child, and tsx's hidden
 * preflight handler must report the signal to the parent before anything slow runs (a late report gets a SIGKILL
 * 30 ms later); the optical-flow cleanup and flowPc's exit run first too. A store listener calls
 * process.exit(128 + n) only when no other listener of that signal remains (SIGHUP: the optical-flow handler re-raises
 * and is gone, so the store's is alone), so the exit listeners always run. Installing twice adds the store to the
 * same listeners.
 */
const SHUTDOWN_REGISTRY = Symbol.for('huellas.docStore.shutdownFlush');

export function installShutdownFlush(store: { flushSync: () => void }, proc: NodeJS.Process = process, extra?: () => void) {
  const reg: { stores: Array<{ flushSync: () => void }>; extras: Array<() => void> } | undefined = (proc as any)[SHUTDOWN_REGISTRY];
  if (reg) {
    reg.stores.push(store);
    if (extra) reg.extras.push(extra);
    return;
  }
  const registry = { stores: [store], extras: extra ? [extra] : [] };
  (proc as any)[SHUTDOWN_REGISTRY] = registry;
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    const onSignal = () => {
      // Another listener still to run (or a later one) decides how the process ends; alone, the store ends it.
      if (proc.listenerCount(sig) <= 1) proc.exit(128 + (os.constants.signals[sig] || 0));
    };
    proc.on(sig, onSignal);
  }
  proc.on('exit', (code) => {
    const t0 = Date.now();
    for (const st of registry.stores) {
      try {
        st.flushSync();
      } catch (e) {
        try {
          console.error('[DocStore] guardado al apagar falló:', e);
        } catch {}
      }
    }
    try {
      console.log(`[DocStore] guardado al apagar (código ${code}, ${Date.now() - t0} ms)`);
    } catch {}
    for (const fn of registry.extras) {
      try {
        fn();
      } catch {}
    }
  });
}
