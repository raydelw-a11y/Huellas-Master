/**
 * The document store (sync plan §3): every write goes through one synchronous commit; the journal keeps every
 * leaf change with its previous and new value; per-doc checkpoints and the live projection are derived.
 * Importing this module has no side effects; server.ts only wires it (P1.2/P1.3). Synchronous throughout: no await
 * between reading the base and committing (I7). The only effect of importing it: SHA-256 comes from node:crypto
 * (the pure one in canonical.ts stays for the browser; the parity test checks both agree).
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { canonicalJson, hashText, hashValue, NonFiniteNumberError, setSha256Hex } from '../../src/sync/core/canonical';
import { diffLeaves, isPlainObject, leafReader, type LeafOp } from '../../src/sync/core/leaves';
import { alignKeyOrder, applyOps, invertOps, lineOpKind } from '../../src/sync/core/apply';
import { pathKey, type Path } from '../../src/sync/core/paths';
import { BlobStore, INLINE_VALUE_LIMIT } from './blobs';
import { Checkpoints, type CheckpointOptions } from './checkpoint';
import { Journal, type JournalLine, type JournalMark, type JournalOp, type Origin } from './journal';
import { LeafIndex } from './index';
import { buildProjectionText, gitBlobSha, prettyDocJson, sameStamp, sha256Hex, sortForProjection, statStamp, type FileStamp } from './projection';
import { BURST_GAP_MS, burstKeyOf, compactAll } from './compact';
import { ensureDir, gzipText, isEnospc, readTextIfExists, writeAtomicDurable } from './fsx';
import { DocTombstones } from '../docTombstones';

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
  ingestedMainCommits: Record<string, number>;
  lastIngestedMainCommit?: string;
  /** the projection the legacy writer started from after an `off` boot (three-way re-`on` import) */
  legacyBase?: { hash: string; seq: number };
}

export interface NotSavedEntry {
  reason: string;
  docId?: string;
  value?: unknown;
  origin?: Origin;
  error?: string;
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
  notSaved?: (entry: NotSavedEntry) => void;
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
  /** owner alerts (ntfy, macOS notification, /api/status) */
  onAlert?: (kind: 'disk-full' | 'disk-guard' | 'degraded' | 'external-edit', message: string) => void;
  /**
   * Compare mode's shadow (P1.2): everything in memory. No checkpoint, journal, blob, projection or meta.json is
   * written (only tombstones, if the shadow drops a doc), and no leaf index is kept.
   */
  memoryOnly?: boolean;
}

export interface SeedSource {
  /** text of the tracked data/documentaries.json; used only when the live projection does not exist yet */
  readTrackedText: () => string | null;
  /** the newest automatic backup's list, for the seed checks (null when there is none) */
  newestBackupList?: () => any[] | null;
  /** today's legacy docsRevision counter */
  legacyRevision?: number;
  /** git blob shas of HEAD's and origin/main's data files in the checkout */
  mainBlobShas?: string[];
  /**
   * The tracked data/documentaries.json now (normal boots, §3.4 step 4 "belt and braces"): newer than the store's
   * last write and a blob the store never pushed or saw → reverted code wrote it, so the store refuses to open.
   */
  trackedFile?: () => { mtimeMs: number; blobSha: string } | null;
}

export class SeedRefusedError extends Error {
  constructor(public readonly reasons: string[]) {
    super(`El almacén no se activó: ${reasons.join('; ')}`);
    this.name = 'SeedRefusedError';
  }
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
}

export interface CommitCtx {
  origin: Origin;
  txId?: string;
  g?: string[];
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
  constructor(
    private readonly fn: () => void,
    private readonly debounceMs: number,
    private readonly maxMs: number,
    private readonly now: () => number,
    private readonly enabled: boolean
  ) {}
  schedule() {
    if (!this.enabled) return;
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
  private docs = new Map<string, Entry>();
  private unavailable = new Map<string, { error: string; lastGoodPretty?: string; updatedAt?: string }>();
  private seqValue = 0;
  private booted = false;
  private degradedReason = '';
  private pausedReason = '';
  private storeWarningText = '';
  /** the last 200 bodies that were not saved, in case even not-saved/ cannot be written (§3.3) */
  private notSavedRing: Array<NotSavedEntry & { at: number }> = [];
  private dirtyCheckpoints = new Set<string>();
  private projectionDirty = false;
  private lastProjection: { hash: string; stamp: FileStamp | null } | null = null;
  private pendingExternal: { hash: string; since: number } | null = null;
  private readonly checkpointDebouncer: Debouncer;
  private readonly projectionDebouncer: Debouncer;

  constructor(private readonly opts: StoreOptions) {
    const dir = opts.storeDir;
    this.blobs = new BlobStore(path.join(dir, 'blobs'));
    this.journal = new Journal(path.join(dir, 'journal'));
    this.checkpoints = new Checkpoints(path.join(dir, 'docs'), opts.checkpointOptions);
    this.metaPath = path.join(dir, 'meta.json');
    this.tombstones =
      opts.tombstones || new DocTombstones(path.join(dir, 'tombstones.json'), path.join(dir, 'deleted'), { now: opts.now, log: opts.log });
    const timers = opts.timers !== false;
    const now = () => this.now();
    this.checkpointDebouncer = new Debouncer(
      () => this.flushCheckpoints(),
      opts.checkpointDebounceMs ?? 2000,
      opts.checkpointMaxMs ?? 10_000,
      now,
      timers
    );
    this.projectionDebouncer = new Debouncer(
      () => this.flushProjection(),
      opts.projectionDebounceMs ?? 1000,
      opts.projectionMaxMs ?? 5000,
      now,
      timers
    );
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
    return [...this.unavailable.values()].some((u) => !u.lastGoodPretty);
  }

  private sortedEntries(): Entry[] {
    return sortForProjection(
      [...this.docs.entries()].filter(([id]) => !this.tombstones.has(id)).map(([id, e]) => ({ ...e, id, updatedAt: e.updatedAt }))
    ) as any;
  }

  /** True when a raw doc equals the stored one (nothing of it is lost when it is not written). */
  private sameAsStored(raw: Record<string, unknown>): boolean {
    const known = typeof raw.id === 'string' ? this.docs.get(raw.id) : undefined;
    if (!known) return false;
    try {
      return canonicalJson(stripForStore(raw)) === known.canon;
    } catch {
      return false;
    }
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

  private notSaved(entry: NotSavedEntry) {
    this.notSavedRing.push({ ...entry, at: this.now() });
    if (this.notSavedRing.length > 200) this.notSavedRing.splice(0, this.notSavedRing.length - 200);
    try {
      this.opts.notSaved?.(entry);
    } catch {}
  }

  recentNotSaved(): ReadonlyArray<NotSavedEntry & { at: number }> {
    return this.notSavedRing;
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

  /** `sync.storeWrites: paused`: every write is refused like degraded, at once, without a restart. */
  setWritesPaused(paused: boolean, reason = 'pausado por el dueño') {
    this.pausedReason = paused ? reason : '';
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
    try {
      const st = fs.statfsSync(this.opts.storeDir);
      if (Number(st.bavail) * Number(st.bsize) < size * 4) return false;
    } catch {}
    const tmp = `${this.ballastPath}.tmp`;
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
    try {
      fs.unlinkSync(this.ballastPath);
      return true;
    } catch {
      return false;
    }
  }

  /** True when a full disk has no ballast left: legacy routes then answer 500 on purpose (I4). */
  get fullDiskNoBallast(): boolean {
    return this.degradedReason === 'disco lleno' && !this.hasBallast();
  }

  get storeWarning() {
    return this.storeWarningText;
  }

  /**
   * Disk guard (§3.3): past 3 GB of store or below 10 GB free, warn the owner once per episode; the ballast comes
   * back when free space is above 10 GB again.
   */
  checkDiskGuard(info: { freeBytes: number; storeBytes: number }): string {
    const GB = 1024 * 1024 * 1024;
    let warning = '';
    if (info.storeBytes > 3 * GB) warning = `El almacén ocupa ${(info.storeBytes / GB).toFixed(1)} GB`;
    if (info.freeBytes < 10 * GB) warning = `Quedan ${(info.freeBytes / GB).toFixed(1)} GB libres en el disco`;
    if (warning && warning !== this.storeWarningText) this.alert('disk-guard', warning);
    this.storeWarningText = warning;
    if (info.freeBytes > 10 * GB && !this.hasBallast()) void this.ensureBallast();
    return warning;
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

  private decodeOp(jop: JournalOp): LeafOp & { dropped?: Array<'pv' | 'nv'> } {
    const op: LeafOp & { dropped?: Array<'pv' | 'nv'> } = { k: jop.k, p: jop.p };
    if (jop.lk) op.lk = jop.lk;
    if (jop.pv !== undefined) op.pv = this.blobs.internalize(jop.pv);
    if (jop.nv !== undefined) op.nv = this.blobs.internalize(jop.nv);
    if (jop.after !== undefined) op.after = jop.after;
    if (jop.dropped?.length) op.dropped = jop.dropped;
    return op;
  }

  /** Each doc's last commit (disk guard), updated after every append. */
  private lastDocCommit = new Map<string, { burstKey: string; at: number; marked: boolean; nh: Map<string, string> }>();

  // -------------------------------------------------------------------------------------------------------------
  // boot
  // -------------------------------------------------------------------------------------------------------------

  /** Synchronous boot (§3.4). Throws SeedRefusedError on a refused first boot (the caller keeps the legacy path). */
  boot(seed?: SeedSource): BootReport {
    if (this.booted) throw new Error('DocStore.boot ya se llamó');
    ensureDir(this.opts.storeDir);
    const metaText = readTextIfExists(this.metaPath);
    const report: BootReport =
      metaText === null ? this.firstBoot(seed) : this.normalBoot(JSON.parse(metaText) as StoreMeta, seed);
    this.booted = true;
    report.seq = this.seqValue;
    report.docs = this.docs.size;
    return report;
  }

  private firstBoot(seed?: SeedSource): BootReport {
    if (!seed) throw new SeedRefusedError(['primer arranque sin origen de datos']);
    const liveText = readTextIfExists(this.opts.projectionPath);
    const seedText = liveText ?? seed.readTrackedText();
    if (seedText === null) throw new SeedRefusedError(['no hay archivo de datos']);
    const check = checkSeed(seedText, {
      backupList: seed.newestBackupList?.() ?? null,
      isTombstoned: (id) => this.tombstones.has(id),
    });
    if (!check.ok) throw new SeedRefusedError(check.reasons);

    // Leftovers of an earlier first boot that never wrote meta.json are moved aside, never reused (blobs with
    // them: only the retired journal names them).
    let retiredDir: string | undefined;
    const leftovers = this.opts.memoryOnly ? [] : ['docs', 'journal', 'blobs'].filter((d) => fs.existsSync(path.join(this.opts.storeDir, d)));
    if (leftovers.length) {
      retiredDir = path.join(this.opts.storeDir, `retired-${this.now()}`);
      ensureDir(retiredDir);
      for (const d of leftovers) fs.renameSync(path.join(this.opts.storeDir, d), path.join(retiredDir, d));
      this.log(`primer arranque: restos de un intento anterior movidos a ${retiredDir}`);
    }

    if (!this.opts.memoryOnly) this.opts.backup?.('primer-arranque-almacen', seedText);
    let projection: BootReport['projection'] = 'ok';
    if (liveText === null && !this.opts.memoryOnly) {
      writeAtomicDurable(this.opts.projectionPath, seedText);
      projection = 'created';
    }

    const now = this.now();
    let seq = Math.max(now, Math.floor(Number(seed.legacyRevision) || 0));
    const firstBootSeq = seq;
    const list = check.list.filter((d) => !this.tombstones.has(d.id));
    list.forEach((raw, i) => {
      const rev = seq + i;
      // No data is rewritten at first boot: the doc is stored as it is, plus its rev.
      const stored: Doc = { ...stripForStore(raw), rev };
      const entry = this.makeEntry(stored, rev);
      this.docs.set(String(raw.id), entry);
    });
    seq = list.length ? seq + list.length - 1 : seq;
    this.seqValue = seq;

    for (const [docId, e] of this.opts.memoryOnly ? [] : this.docs) {
      this.checkpoints.write({ docId, rev: e.rev, docHash: e.hash, savedAt: now, doc: e.doc as Doc });
    }
    for (const [docId, e] of this.opts.memoryOnly ? [] : this.docs) {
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
      knownMainBlobs: [...new Set((seed.mainBlobShas || []).filter(Boolean))].slice(0, RING_KNOWN_BLOBS),
      ingestedMainCommits: {},
    };
    // The projection in the store's format (each doc now carries rev), then meta.json last.
    this.writeProjectionNow();
    this.saveMeta();
    this.log(`primer arranque: ${this.docs.size} documentales, seq ${seq}`);
    return { firstBoot: true, docs: this.docs.size, seq, unavailable: [], tornTails: 0, projection, retiredDir };
  }

  private adoptMeta(meta: StoreMeta) {
    this.meta = {
      ...meta,
      projectionHashes: meta.projectionHashes || [],
      ownMainPushes: meta.ownMainPushes || [],
      pulledMainHeads: meta.pulledMainHeads || [],
      knownMainBlobs: meta.knownMainBlobs || [],
      ingestedMainCommits: meta.ingestedMainCommits || {},
    };
  }

  private normalBoot(meta: StoreMeta, seed?: SeedSource): BootReport {
    this.adoptMeta(meta);
    const now = this.now();
    // Belt and braces after a code revert (§3.4 step 4): reverted code wrote the tracked file after the store's last
    // write, with a blob the store never pushed nor saw. Opening on old checkpoints would set its edits back.
    const tracked = seed?.trackedFile?.() ?? null;
    if (tracked && tracked.blobSha && tracked.mtimeMs > (Number(meta.lastWriteAt) || 0)) {
      const known =
        (meta.ownMainPushes || []).some((r) => r.blob === tracked.blobSha) ||
        (meta.knownMainBlobs || []).includes(tracked.blobSha) ||
        (seed?.mainBlobShas || []).includes(tracked.blobSha);
      if (!known) {
        const msg = 'data/documentaries.json cambió después de la última escritura del almacén y no es una versión conocida (¿código revertido?)';
        this.alert('external-edit', `El almacén no se abrió: ${msg}`);
        throw new SeedRefusedError([msg]);
      }
    }
    const { maxSeq, tornTails } = this.loadDocsFromDisk(meta, { repair: true });
    // seq never goes down, and lands above any legacy counter a rollback may have handed out (§2.1).
    this.seqValue = Math.max(maxSeq, now + 100_000);
    this.meta!.seq = this.seqValue;

    const projection = this.checkProjectionAtBoot();
    if (this.unavailable.size) {
      this.log(`documentales no disponibles: ${this.unavailableDocs().map((u) => `${u.docId} (${u.error})`).join('; ')}`);
    }
    this.flushCheckpoints();
    this.writeProjectionNow();
    this.saveMeta();
    return { firstBoot: false, docs: this.docs.size, seq: this.seqValue, unavailable: this.unavailableDocs(), tornTails, projection };
  }

  /**
   * Loads every doc: checkpoint (retries, .bak), then the journal lines above its rev. A doc whose journal or
   * checkpoint cannot be read is unavailable; the others load. `repair: false` writes nothing (rollback export).
   */
  private loadDocsFromDisk(meta: StoreMeta, opts: { repair: boolean }): { maxSeq: number; tornTails: number } {
    let maxSeq = Number(meta.seq) || 0;
    let tornTails = 0;
    const ids = new Set<string>([...this.checkpoints.docIds(), ...this.journal.docIds()]);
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
      if (this.tombstones.has(docId)) continue;
      // Per doc: anything that goes wrong (a missing blob, …) makes only this doc unavailable (§3.4).
      try {
        this.loadOneDoc(docId, jr, opts);
      } catch (err) {
        this.unavailable.set(docId, { error: `no se pudo reconstruir (${String((err as any)?.message || err).slice(0, 200)})` });
      }
    }
    return { maxSeq, tornTails };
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
    const text = readTextIfExists(this.opts.projectionPath);
    if (text === null) return 'rewritten';
    const hash = sha256Hex(text);
    const ring = this.meta?.projectionHashes || [];
    const known = ring.some((r) => r.hash === hash);
    if (known) {
      // The last good bytes of docs that are unavailable now stay in the projection and in pushes.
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
          u.updatedAt = String(d.updatedAt || '');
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
    if (this.meta) this.meta.seq = rev;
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
    // Before the index is built (after listen) nothing is kept: buildIndex reads every line from disk.
    if (this.index.ready && !this.opts.memoryOnly) this.index.addLine(line);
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
    // Paused (§3.6): nothing is written; every doc that carries a change is kept in not-saved, like degraded.
    if (this.pausedReason) {
      const msg = `escrituras en pausa: ${this.pausedReason}`;
      for (const raw of list) {
        if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id || this.sameAsStored(raw)) continue;
        out.failed.push({ docId: raw.id, error: msg });
        this.notSaved({ reason: 'store-paused', docId: raw.id, value: raw, origin: ctx.origin, error: msg });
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
          const r = this.commitDoc(id, undefined, writer, ctx, { mark: 'create', legacy: true });
          out.created.push({ docId: id, rev: r.rev });
          continue;
        }
        if (writerCanon === cur.canon) {
          // Same content in another top-level key order: the stored doc takes the writer's order, as the file has
          // it today (nothing changed, so no journal line).
          const curKeys = Object.keys(cur.doc).filter((k) => k !== 'rev').join('\u0000');
          if (Object.keys(writer).join('\u0000') !== curKeys) {
            this.docs.set(id, this.makeEntry({ ...writer, rev: cur.rev }, cur.rev, cur.canon));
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
        const r = this.commitDoc(id, cur, next, ctx, { notes, legacy: true, canon: next === writer ? writerCanon : undefined });
        if (r.status === 'applied') out.changed.push({ docId: id, rev: r.rev });
        else out.unchanged++;
      } catch (err) {
        const msg = String((err as any)?.message || err);
        out.failed.push({ docId: id, error: msg });
        this.notSaved({ reason: 'store-write-failed', docId: id, value: raw, origin: ctx.origin, error: msg });
        if (err instanceof StoreUnavailableError) {
          // Every remaining doc of this write that carries a change is kept in not-saved too.
          const rest = list.slice(list.indexOf(raw) + 1);
          for (const r2 of rest) {
            if (isPlainObject(r2) && typeof r2.id === 'string' && r2.id && !this.sameAsStored(r2)) {
              out.failed.push({ docId: r2.id, error: msg });
              this.notSaved({ reason: 'store-write-failed', docId: r2.id, value: r2, origin: ctx.origin, error: msg });
            }
          }
          break;
        }
      }
    }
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
    try {
      const r = this.commitDoc(docId, cur, next, ctx, { mark: opts.mark, notes });
      return { status: r.status, rev: r.rev, skipped: res.skipped.map((s) => ({ path: s.op.p, reason: s.reason })) };
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.notSaved({ reason: 'store-write-failed', docId, value: ops, origin: ctx.origin, error: err.message });
      return { status: 'not-saved' };
    }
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
    try {
      const r = this.commitDoc(id, undefined, stored, ctx, { mark: 'create' });
      return { status: r.status, rev: r.rev };
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      this.notSaved({ reason: 'store-write-failed', docId: id, value: doc, origin: ctx.origin, error: err.message });
      return { status: 'not-saved' };
    }
  }

  /**
   * Delete = tombstone (§2.9): the last content goes to deleted/, the doc leaves the store. If the journal line
   * cannot be written the tombstone is taken back, so the doc is never half deleted.
   */
  deleteDoc(id: string, ctx: CommitCtx & { title?: string; by?: string }): boolean {
    this.assertBooted();
    if (this.pausedReason) throw new StoreUnavailableError(`escrituras en pausa: ${this.pausedReason}`);
    const cur = this.docs.get(id);
    if (!cur || this.tombstones.has(id)) return false;
    this.tombstones.add({ id, title: String(cur.doc.title || ctx.title || ''), by: ctx.by || ctx.origin.kind }, cur.doc);
    try {
      this.commitDoc(id, cur, null, ctx, { mark: 'delete' });
    } catch (err) {
      // Taken back as an undelete: tombstones are merged as an on-disk union, so an entry can only be outweighed,
      // never removed. Publishing "undeleted" for a doc no device deleted is harmless; the deleted/ copy stays.
      this.tombstones.undelete(id);
      throw err;
    }
    this.checkpoints.remove(id);
    return true;
  }

  /**
   * Undelete (owner action): the kept content (deleted/, else the journal's record of the delete) comes back with a
   * new rev above the tombstone. The tombstone is cleared only after the journal line is written.
   */
  undeleteDoc(id: string, ctx: CommitCtx): OpsCommitResult {
    this.assertBooted();
    if (this.pausedReason) throw new StoreUnavailableError(`escrituras en pausa: ${this.pausedReason}`);
    if (this.docs.has(id) && !this.tombstones.has(id)) return { status: 'rejected' };
    if (!this.tombstones.has(id)) return { status: 'unknown' };
    this.recordRemoteDelete(id);
    let content: unknown = this.tombstones.newestKeptContent(id);
    if (!isPlainObject(content)) content = this.contentBeforeLastDelete(id);
    if (!isPlainObject(content)) return { status: 'unknown' };
    const stored: Doc = { ...stripForStore(content), updatedAt: new Date(this.now()).toISOString() };
    // From nothing: the undelete line holds every field (replay restarts the doc there).
    const r = this.commitDoc(id, undefined, stored, ctx, { mark: 'undelete' });
    this.tombstones.undelete(id);
    return { status: r.status === 'noop' ? 'applied' : r.status, rev: r.rev };
  }

  /**
   * A delete ingested from GitHub (DocTombstones.ingestRemote) hides the doc at once; this journals it (every field
   * removed) and drops it from memory and checkpoints. P1.3 calls it after each ingest; undelete calls it too.
   */
  recordRemoteDelete(id: string, ctx: CommitCtx = { origin: { kind: 'github-pull', actor: 'store:remote-tombstone' } }): boolean {
    const cur = this.docs.get(id);
    if (!cur || !this.tombstones.has(id)) return false;
    this.commitDoc(id, cur, null, ctx, { mark: 'delete' });
    this.checkpoints.remove(id);
    return true;
  }

  /** The doc right before its last journaled delete (the delete line holds every field). */
  private contentBeforeLastDelete(id: string): Doc | null {
    const lines = this.journal.readDoc(id).lines;
    const del = [...lines].reverse().find((l) => l.mark === 'delete');
    if (!del) return null;
    return this.docAtRev(id, del.rev - 1).doc;
  }

  // -------------------------------------------------------------------------------------------------------------
  // history, docAtRev, restore
  // -------------------------------------------------------------------------------------------------------------

  /** Journal lines of a doc, newest first, optionally only those touching a path (or below it). */
  history(id: string, opts: { path?: Path; limit?: number } = {}): JournalLine[] {
    const lines = this.journal.readDoc(id).lines.slice().reverse();
    const prefix = opts.path ? pathKey(opts.path) : '';
    const out: JournalLine[] = [];
    for (const l of lines) {
      if (prefix && !l.ops.some((o) => {
        const k = pathKey(o.p);
        return k === prefix || k.startsWith(`${prefix}/`);
      })) continue;
      out.push(l);
      if (opts.limit && out.length >= opts.limit) break;
    }
    return out;
  }

  /**
   * The doc as it was right after rev `rev` (exact undo of the journal lines above it). Inside a compacted burst
   * a value may be gone: that path keeps the nearest later boundary and is listed in `inexactPaths`. A rev older
   * than the journal kept for the doc is `beyondHorizon` (the oldest known state is returned, never exact).
   */
  docAtRev(id: string, rev: number): DocAtRev {
    const cur = this.docs.get(id);
    let doc: Doc | null = cur ? stripForStore(cur.doc) : null;
    const all = this.journal.readDoc(id).lines;
    const lines = all.filter((l) => l.rev > rev).sort((a, b) => b.rev - a.rev);
    const inexact = new Map<string, Path>();
    for (const line of lines) {
      // Undoing a delete starts from nothing (its ops removed every field); undoing a create ends with nothing.
      if (line.mark === 'delete') doc = {};
      if (!doc) continue;
      const usable: LeafOp[] = [];
      for (const op of line.ops.map((j) => this.decodeOp(j))) {
        const k = pathKey(op.p);
        // Undo sets the op's previous value: missing when compaction dropped it (or when an old line op's kind can no
        // longer be told from its values).
        if (op.dropped?.includes('pv') || (op.k === 'line' && !op.lk && op.dropped?.length)) {
          inexact.set(k, op.p);
          continue;
        }
        inexact.delete(k);
        usable.push(op);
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

  /** Restore (§3.9): a journaled commit back to the values of rev `rev` (optionally only some paths). */
  restore(
    id: string,
    rev: number,
    opts: { paths?: Path[]; dryRun?: boolean },
    ctx: CommitCtx
  ): { ops: LeafOp[]; result?: OpsCommitResult; inexactPaths: Path[] } {
    const cur = this.docs.get(id);
    if (!cur || this.tombstones.has(id)) {
      return { ops: [], inexactPaths: [], result: { status: this.tombstones.has(id) ? 'deleted' : 'unknown' } };
    }
    const target = this.docAtRev(id, rev);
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
    if (opts.dryRun || !ops.length) return { ops, inexactPaths: target.inexactPaths };
    const result = this.commitDocOps(id, ops, { ...ctx, origin: { ...ctx.origin, kind: 'restore' } }, { mode: 'checked', mark: 'restore' });
    return { ops, result, inexactPaths: target.inexactPaths };
  }

  // -------------------------------------------------------------------------------------------------------------
  // leaf index (built after listen)
  // -------------------------------------------------------------------------------------------------------------

  buildIndex() {
    const lines: JournalLine[] = [];
    for (const id of this.journal.docIds()) lines.push(...this.journal.readDoc(id).lines);
    this.index.build(lines, this.now());
  }

  // -------------------------------------------------------------------------------------------------------------
  // checkpoints, projection, meta, external edits
  // -------------------------------------------------------------------------------------------------------------

  flushCheckpoints() {
    this.checkpointDebouncer.cancel();
    if (this.opts.memoryOnly) return;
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

  projectionText(): string {
    const items: Array<{ id: string; updatedAt: string; pretty: string }> = [];
    for (const [id, e] of this.docs) if (!this.tombstones.has(id)) items.push({ id, updatedAt: e.updatedAt, pretty: e.pretty });
    for (const [id, u] of this.unavailable) if (u.lastGoodPretty) items.push({ id, updatedAt: u.updatedAt || '', pretty: u.lastGoodPretty });
    return buildProjectionText(sortForProjection(items).map((i) => i.pretty));
  }

  private writeProjectionNow() {
    if (this.opts.memoryOnly) return;
    const text = this.projectionText();
    writeAtomicDurable(this.opts.projectionPath, text);
    const hash = sha256Hex(text);
    this.lastProjection = { hash, stamp: statStamp(this.opts.projectionPath) };
    this.pendingExternal = null;
    this.projectionDirty = false;
    if (this.meta) {
      this.meta.projectionHashes = [{ hash, seq: this.seqValue }, ...this.meta.projectionHashes.filter((r) => r.hash !== hash)].slice(0, RING_PROJECTIONS);
      this.meta.lastWriter = 'store';
      this.meta.lastWriteAt = this.now();
    }
  }

  flushProjection() {
    this.projectionDebouncer.cancel();
    if (!this.projectionDirty) return;
    // An external edit made since the last write is kept before it is overwritten.
    this.checkExternalEdits({ beforeFlush: true });
    try {
      this.writeProjectionNow();
      this.saveMeta();
    } catch (err) {
      this.log(`no se pudo escribir la proyección: ${String((err as any)?.message || err)}`);
    }
  }

  saveMeta() {
    if (!this.meta || this.opts.memoryOnly) return;
    this.meta.seq = this.seqValue;
    writeAtomicDurable(this.metaPath, JSON.stringify(this.meta));
  }

  /** Synchronous flush (shutdown, tests, tools): checkpoints, projection, meta. */
  flushSync() {
    this.flushCheckpoints();
    if (this.projectionDirty) this.flushProjection();
    else this.saveMeta();
  }

  /** A gzip copy in foreign/ (never applied). */
  private keepCopy(text: string | Buffer, label: string) {
    ensureDir(this.opts.foreignDir);
    const file = path.join(this.opts.foreignDir, `${label}-${this.now()}.json.gz`);
    const buf = typeof text === 'string' ? text : text.toString('utf8');
    writeAtomicDurable(file, gzipText(buf));
    return file;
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
    if (!this.lastProjection) return 'ok';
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
    if (text !== null) this.quarantine(text, 'Edición externa ignorada');
    this.pendingExternal = null;
    if (!opts.beforeFlush) {
      this.writeProjectionNow();
      this.saveMeta();
    }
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
      this.meta.lastWriter = 'store';
      delete this.meta.legacyBase;
    }
    this.log(`archivo del modo antiguo importado a tres bandas: ${applied} documentales con cambios (copia en ${copy})`);
  }

  // -------------------------------------------------------------------------------------------------------------
  // GitHub bookkeeping (legacy pusher and puller record what came from git, so git results stay silent)
  // -------------------------------------------------------------------------------------------------------------

  recordMainPush(commit: string, blob: string) {
    if (!this.meta) return;
    this.meta.ownMainPushes = [{ commit, blob, seq: this.seqValue }, ...this.meta.ownMainPushes].slice(0, RING_MAIN);
    this.addKnownBlob(blob);
  }

  recordMainPull(commit: string, blob: string) {
    if (!this.meta) return;
    this.meta.pulledMainHeads = [{ commit, blob, seq: this.seqValue }, ...this.meta.pulledMainHeads].slice(0, RING_MAIN);
    this.addKnownBlob(blob);
  }

  addKnownBlob(blob: string) {
    if (!this.meta || !blob) return;
    this.meta.knownMainBlobs = [blob, ...this.meta.knownMainBlobs.filter((b) => b !== blob)].slice(0, RING_KNOWN_BLOBS);
  }

  knownMainBlobs(): ReadonlySet<string> {
    return new Set(this.meta?.knownMainBlobs || []);
  }

  // -------------------------------------------------------------------------------------------------------------
  // compaction
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Burst compaction and 30-day retention of every doc's journal (nightly at 03:30 and when bursts close), then
   * blob GC. Checkpoints are flushed first; no value replay may need (above the older of a doc's checkpoint and
   * its .bak) is dropped.
   */
  compact() {
    this.flushCheckpoints();
    const protectNvAboveRev = (docId: string) => {
      const revs = this.checkpoints.revs(docId);
      return revs.length ? Math.min(...revs) : 0;
    };
    const r = compactAll(this.journal, this.blobs, this.now(), { protectNvAboveRev });
    if ((r.filesRewritten.length || r.filesDeleted.length) && this.index.ready) this.buildIndex();
    return r;
  }

  // -------------------------------------------------------------------------------------------------------------
  // rollback (§3.6): rebuild data/live from checkpoints plus journal; the legacy writer's marks
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Rebuilds the projection from checkpoints plus journal with nothing open (no owner lock, no repairs), writes it
   * to `target` (default: the live projection) and records it as the base of the legacy writer, so the next store
   * boot imports the legacy file three-way. Used by an `off` boot and by `npm run docs -- export-live`.
   */
  static exportLive(
    opts: StoreOptions,
    target?: string
  ): { hash: string; seq: number; docs: number; unavailable: number; path: string; kept?: boolean } {
    const store = new DocStore({ ...opts, timers: false });
    const metaText = readTextIfExists(store.metaPath);
    if (metaText === null) throw new Error('el almacén no tiene meta.json: no hay nada que exportar');
    const meta = JSON.parse(metaText) as StoreMeta;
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
    const text = store.projectionText();
    const out = target || opts.projectionPath;
    writeAtomicDurable(out, text);
    const hash = sha256Hex(text);
    const m = store.meta!;
    m.seq = store.seqValue;
    m.projectionHashes = [{ hash, seq: store.seqValue }, ...m.projectionHashes.filter((r) => r.hash !== hash)].slice(0, RING_PROJECTIONS);
    m.legacyBase = { hash, seq: store.seqValue };
    m.lastWriter = 'legacy';
    m.lastWriteAt = store.now();
    writeAtomicDurable(store.metaPath, JSON.stringify(m));
    return { hash, seq: store.seqValue, docs: store.docs.size, unavailable: store.unavailable.size, path: out };
  }

  /** While running `off`, the legacy writer marks each write (never adds its hash to the ring: §3.4 step 4). */
  static markLegacyWrite(storeDir: string, nowMs: number = Date.now()) {
    const metaPath = path.join(storeDir, 'meta.json');
    const text = readTextIfExists(metaPath);
    if (text === null) return;
    const meta = JSON.parse(text) as StoreMeta;
    meta.lastWriter = 'legacy';
    meta.lastWriteAt = nowMs;
    writeAtomicDurable(metaPath, JSON.stringify(meta));
  }

  // -------------------------------------------------------------------------------------------------------------
  // import-foreign (§3.5): three-way, never two-way; nothing is applied without explicit paths
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Finds the base of an external file (the store state when it was written) and proposes only the leaves the file
   * changed relative to that base, with the direction of each.
   */
  proposeForeignImport(text: string, opts: { mtimeMs?: number; docId?: string } = {}): ForeignProposal {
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
      const at = opts.mtimeMs ?? this.now();
      let best = 0;
      for (const id of this.journal.docIds()) {
        for (const l of this.journal.readDoc(id).lines) if (l.at <= at && l.seq > best) best = l.seq;
      }
      baseSeq = best || null;
    }
    const items: ForeignProposal['items'] = [];
    for (const raw of list) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string') continue;
      const id = raw.id;
      if (opts.docId && id !== opts.docId) continue;
      if (this.tombstones.has(id)) continue;
      const cur = this.docs.get(id);
      const current = cur ? stripForStore(cur.doc) : null;
      // No base found: the oldest state the journal knows (never a two-way diff against current).
      const base = cur ? this.docAtRev(id, baseSeq ?? 0).doc : null;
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
          direction: !cur ? 'new-doc' : currentMoved ? 'file-older' : 'file-change',
          note: !cur ? 'documental que no existe ahora' : currentMoved ? 'el archivo es más viejo que lo actual' : 'cambio del archivo',
        });
      }
    }
    return { baseSeq, baseSource, fileOlderThanLive: baseSeq !== null && baseSeq < this.seqValue, items };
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
 * Synchronous flush at shutdown (§3.5): flowPcManager registers `once('SIGTERM', … process.exit(0))` at module load,
 * so a later SIGTERM listener would never run. The store's listener is PREPENDED, and an 'exit' listener (which runs
 * after process.exit) flushes again and then runs `extra` (releasing the owner lock: only once exit is certain).
 * When the store's listener is the only one for a signal, it re-raises the signal after flushing, so the default
 * behaviour (exit) is kept. Installing twice adds the store to the same listeners (never a second set that would
 * keep each other from re-raising).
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
  const flush = () => {
    for (const st of registry.stores) {
      try {
        st.flushSync();
      } catch (e) {
        try {
          console.error('[DocStore] guardado al apagar falló:', e);
        } catch {}
      }
    }
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    const onSignal = () => {
      flush();
      if (proc.listenerCount(sig) === 1) {
        proc.removeListener(sig, onSignal);
        proc.kill(proc.pid, sig);
      }
    };
    proc.prependListener(sig, onSignal);
  }
  proc.on('exit', () => {
    flush();
    for (const fn of registry.extras) {
      try {
        fn();
      } catch {}
    }
  });
}
