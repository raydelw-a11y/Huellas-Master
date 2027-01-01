/**
 * The bridge between server.ts and the document store (sync plan P1.3; design p1.3-design.md §1-§16, §23.3).
 *
 * server.ts keeps its legacy reader and writer and two module variables (DOCS_FILE, docsFileGuard). This module decides
 * at boot which file is live and whether the store is authoritative (`bootSync`, which never throws); runs the store's
 * write path for the legacy whole-list writers (`write`: the guard chain, the canonicalizers, the GitHub push and the
 * backups are injected, D1); answers the readers (clones, a mode-aware `peekAll`, the cached list strings); and owns
 * the store's timers, the owner alerts, the GitHub health checks and /api/status.docStore. Everything that decides
 * lives here so it can be tested without server.ts. Every write path is synchronous: no await between the read of a
 * base and its commit (I7).
 *
 * Outcomes (§1): `legacy` and `compare` (the store was never on), `legacy-seed-refused` and `legacy-boot-failed` (a
 * first boot that did not happen) and `legacy-reverted` (pre-P1.3 code wrote the tracked files after the store's last
 * write) run the legacy writer on the tracked data/documentaries.json, exactly as before P1.3. `on`: the store, with
 * data/live as its projection. `off` and `fallback`: the legacy writer on data/live, rebuilt by exportLive first, and
 * only with a recorded legacy base (otherwise read-only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DocsFileGuard, appendNotSaved, sleepSync as defaultSleepSync, type DocsFileGuardOptions } from '../docsFile';
import * as docsFileModule from '../docsFile';
import type { DocTombstones } from '../docTombstones';
import type { DocBackups } from '../docBackups';
import type { NotSavedRing, NotSavedRingEntry, NotSavedWrite } from '../docsFile';
import { getLeafValue, isPlainObject } from '../../src/sync/core/leaves';
import { pathKey, pathLabel, type Path } from '../../src/sync/core/paths';
import type { LeafIndexEntry } from './index';
import { DocEventBus } from './events';
import {
  countForeignQuarantineFiles,
  countRecentConflictFiles,
  evaluateP12Readiness,
  P12_STAGE_A_SOAK_DAYS,
  P12_STAGE_B_SOAK_DAYS,
  readConflictFilesStrict,
} from './p12Readiness';
import {
  BASE,
  DocStore,
  LegacyBaseMissingError,
  STORE_VERSION,
  SeedRefusedError,
  installShutdownFlush,
  type BootReport,
  type CommitCtx,
  type Doc,
  type NotSavedEntry,
  type OpsCommitResult,
  type RevertCheck,
  type SeedSource,
  type StoreMeta,
  type StoreOptions,
  type TrackedFileInfo,
  stripForStore,
} from './store';
import * as storeModule from './store';
import { acquireOwnerLock, releaseOwnerLock, type OwnerInfo, type OwnerLockResult, type OwnerProbes } from './owner';
import * as ownerModule from './owner';
import { TrackedFileWatcher, gitBlobSha, type TrackedFileVerdict } from './projection';
import * as projectionModule from './projection';
import {
  atomicTempTarget,
  isEnospc,
  sweepStaleTemps,
  writeAtomicDurable,
  type TempSweepOptions,
  type TempSweepResult,
  type TempSweepTarget,
} from './fsx';
import { echoMode, githubModeOf, readBootMode, SyncFlagsReader, type GithubMode, type EchoFlagName, type StoreWritesFlag, type SyncFlags } from './flags';
import {
  checkStaleEcho,
  DROP_REASONS,
  isEnforced,
  kAtUpdatedAt,
  keepCurrentAt,
  SERVER_OWNED_REASONS,
  type DecisionFlag,
  type EchoDecision,
  type EchoReason,
  type EchoResult,
  type EchoSender,
} from '../../src/sync/core/staleEcho';
import { sameDoc } from '../../src/sync/core/apply';
import { normalizeDocumentaryVoiceoverAudio, type NormalizeRuntime } from '../../src/sync/core/clientNormalize';
import { segmentKey } from '../../src/sync/core/paths';
import { normalizerId as computeNormalizerId, normalizerIdOfClientBuild } from '../../scripts/normalizerId.mjs';
import { hashValue } from '../../src/sync/core/canonical';
import { parseStamp } from '../../src/sync/core/copyStamp';
import {
  appendFilterLog,
  appendGithubHeadLog,
  filterLogLine,
  reasonCounts,
  summarizeFilterLogs,
  summarizeGithubHeads,
  type FilterLogLine,
} from './filterLog';
import { appendConflicts, conflictEntry, readConflicts, type ConflictEntry, type ConflictQuery } from './conflictStore';
import { MainCopies, type MainCopiesResult, type MainCopyEntry, type MainCopyMerge } from './mainCopies';
import { githubCopyOrigin, originFromCtx, runAsActor, type RequestCtx } from './origin';
import { RevertDetector } from './revertDetector';
import { AGENT_ECHO_HINT, appendAgentEchoLog, checkAgentEcho, type PutInfo } from './agentEcho';
import type { Origin } from './journal';
import type { DocStoreMode } from './wiring';

// -------------------------------------------------------------------------------------------------------------------
// types (§23.3)
// -------------------------------------------------------------------------------------------------------------------

export type DocsOutcome =
  | 'legacy'
  | 'compare'
  | 'on'
  | 'off'
  | 'fallback'
  | 'legacy-seed-refused'
  | 'legacy-boot-failed'
  | 'legacy-reverted';

/** P2.1 L2: the remote copies a GitHub merge read, by doc id (each doc's base for the stale-echo check). */
export type GithubCopies = Map<string, { remote: Readonly<Record<string, unknown>>; rev: unknown; stamp: unknown }>;
type GithubCopy = GithubCopies extends Map<string, infer V> ? V : never;

/** P2.3: the reply's hint when a PUT lost values to the filter in enforce mode. */
export const STALE_ECHO_ENFORCED_HINT =
  'Estos valores venían de una copia vieja del documental y no se aplicaron (se guardaron en la lista de conflictos). ' +
  'Vuelve a leer el documental, con su rev, y repite el cambio; o vuelve a aplicarlo con npm run docs -- reapply <id>.';

export type WriteCtx = CommitCtx & { githubMerge?: true; github?: GithubCopies };

/** P2.1/P2.3: one judged doc of a write (LiveDocs.staleEchoJudge), and the decisions enforced on it. */
interface EchoJudged {
  docId: string;
  pre: { rev: number; doc: Readonly<Doc> };
  doc: any;
  gh?: GithubCopy;
  result: EchoResult;
  alt?: FilterLogLine['alt'];
  ms: number;
  enforced: EchoDecision[];
  /** the conflict ids of the enforced decisions, in order (written before the commit) */
  enforcedIds: string[];
}

/** P2.1: what the stale-echo check needs from before a write's commit (LiveDocs.staleEchoPlan). */
interface StaleEchoPlan {
  sender: EchoSender;
  /** GitHub merges (P2.1 L2): each doc's remote copy, rev and stamp */
  github?: GithubCopies;
  put?: PutInfo;
  stamp?: unknown;
  origin?: Origin;
  deviceKey?: string;
  /** L3: the sending page's runtime and the normalizer id its `_clientBuild` declares */
  runtime?: NormalizeRuntime;
  normalizerId?: string;
  /** the docs as they stood before the commit (references, never copies) */
  before: Map<string, { rev: number; doc: Readonly<Doc> }>;
  firstBootSeq: number;
}

export type OwnerAlertKind =
  | 'seed-refused'
  | 'boot-failed'
  | 'fallback'
  | 'store-read-only'
  | 'legacy-base-missing'
  | 'code-reverted'
  | 'meta-bak'
  | 'owner-lock'
  | 'unavailable'
  | 'disk-guard'
  | 'disk-full'
  | 'degraded'
  | 'tracked-file-quarantined'
  | 'external-edit'
  | 'config-unreadable'
  | 'index-unavailable'
  | 'github-push-failing'
  | 'github-unreadable'
  | 'github-anchor-missing'
  | 'github-ingest-failing'
  | 'github-push-over-backlog'
  | 'store-dir-ignored';

export interface GuardStep {
  name: string;
  run: (list: any[]) => any[];
}

type TrackedRepoPath = TrackedFileInfo['repoPath'];
type NotSavedAppend = Parameters<typeof appendNotSaved>[0];

/**
 * The module-level store functions LiveDocs calls. Defaults to the real store package; unit tests replace single
 * members (the store package and this module are written in parallel, D1).
 */
export interface LiveDocsApi {
  readMetaFile: (storeDir: string, onBak?: (message: string) => void, opts?: { repair?: boolean }) => StoreMeta | null;
  exportLive: (opts: StoreOptions, target?: string) => ReturnType<typeof DocStore.exportLive>;
  adoptLiveAsLegacyBase: (opts: StoreOptions) => { hash: string; seq: number } | null;
  markLegacyWrite: (storeDir: string, nowMs?: number) => void;
  trackedFilesLookReverted: (meta: Readonly<StoreMeta>, seed: SeedSource, ownerBefore: OwnerInfo | null) => RevertCheck;
  readOwnerFile: (storeDir: string) => OwnerInfo | null;
  acquireOwnerLock: (opts: Parameters<typeof acquireOwnerLock>[0]) => OwnerLockResult;
  releaseOwnerLock: (storeDir: string) => void;
  writeForeignCopy: (foreignDir: string, data: string | Buffer, label: string, opts?: { dedupe?: boolean }) => string;
  appendNotSaved: (entry: NotSavedAppend, root: string) => NotSavedWrite;
  createNotSavedRing: () => NotSavedRing;
  /** the store's flush at process exit, then `extra` (the owner lock's release) */
  installShutdownFlush: (store: { flushSync: () => void }, extra?: () => void) => void;
  onProcessExit: (fn: () => void) => void;
  /** the boot's sweep of temps that killed writes left (G11) */
  sweepStaleTemps: (targets: ReadonlyArray<TempSweepTarget>, opts?: TempSweepOptions) => TempSweepResult;
  codePhase: string;
}

function defaultApi(): LiveDocsApi {
  return {
    readMetaFile: (storeDir, onBak, opts) => DocStore.readMetaFile(storeDir, onBak, opts),
    exportLive: (opts, target) => DocStore.exportLive(opts, target),
    adoptLiveAsLegacyBase: (opts) => DocStore.adoptLiveAsLegacyBase(opts),
    markLegacyWrite: (storeDir, nowMs) => DocStore.markLegacyWrite(storeDir, nowMs),
    trackedFilesLookReverted: (meta, seed, ownerBefore) => storeModule.trackedFilesLookReverted(meta, seed, ownerBefore),
    readOwnerFile: (storeDir) => ownerModule.readOwnerFile(storeDir),
    acquireOwnerLock: (opts) => acquireOwnerLock(opts),
    releaseOwnerLock: (storeDir) => releaseOwnerLock(storeDir),
    writeForeignCopy: (foreignDir, data, label, opts) => projectionModule.writeForeignCopy(foreignDir, data, label, opts),
    appendNotSaved: (entry, root) => appendNotSaved(entry, root),
    createNotSavedRing: () => new docsFileModule.NotSavedRing(),
    installShutdownFlush: (store, extra) => installShutdownFlush(store, process, extra),
    onProcessExit: (fn) => {
      process.on('exit', fn);
    },
    sweepStaleTemps: (targets, opts) => sweepStaleTemps(targets, opts),
    codePhase: ownerModule.CODE_PHASE,
  };
}

export interface LiveDocsDeps {
  /** process.cwd() */
  checkoutRoot: string;
  /** L3: the server's normalizer id (default: computed once from checkoutRoot's sources, scripts/normalizerId.mjs) */
  normalizerId?: () => string;
  /** HUELLAS_STORE_ROOT (test mode: HUELLAS_STORE_DIR); doc-store/, foreign/, not-saved/ live inside */
  storeRoot: string;
  trackedFile: string;
  mirrorFile: string;
  liveFile: string;
  configFile: string;
  isMainCheckout: boolean;
  testMode: boolean;
  /** HUELLAS_DOC_STORE_MODE (test mode only) */
  modeOverride?: DocStoreMode;
  /** sync.githubPush when the config does not say (§12) */
  githubPushDefault: boolean;
  /** HUELLAS_TEST_BALLAST_BYTES */
  ballastBytes?: number;
  docTombstones: DocTombstones;
  docBackups: DocBackups;
  /** today's DocsFileGuard options for the tracked file (server.ts:445-467); heal is turned off on data/live */
  legacyGuardOptions: DocsFileGuardOptions;
  /** serverDocsRevisionCounter */
  legacyRevision: () => number;
  /** notifyOwnerOnMac */
  notifyMac: (text: string) => void;
  /** a repo path's blob at HEAD or origin/main (execFileSync, 5 s; null on error) */
  gitBlobAt: (ref: 'HEAD' | 'origin/main', repoPath: string) => string | null;
  scheduleGitHubPush: () => void;
  /** §5, today's order: tombstone filter + transient keys, the 9 protect*, audio URLs, Nano Banana casing */
  guardSteps: GuardStep[];
  /** §3 step 4: canonicalizes the INCOMING header and rawClipsText of one doc clone in place */
  canonicalizeIncoming: (doc: any, base: Readonly<Doc> | undefined) => void;
  /** legacyReadDocumentaries */
  legacyRead: () => any[];
  /** the request context (origin.ts) */
  currentCtx: () => RequestCtx | undefined;
  now?: () => number;
  log?: (msg: string) => void;
  sleepSync?: (ms: number) => void;
  githubDiag?: () => unknown;
  ownerProbes?: OwnerProbes;
  storeFactory?: (opts: StoreOptions) => DocStore;
  /** false in unit tests: no intervals, no store debouncers */
  timers?: boolean;
  /** tests: the legacy peekAll() list is deep-frozen so that a mutating caller fails (J21) */
  freezeLegacyPeek?: boolean;
  /** tests: replace members of the store package functions */
  api?: Partial<LiveDocsApi>;
}

export interface LiveDocsBoot {
  outcome: DocsOutcome;
  /** → DOCS_FILE */
  docsFile: string;
  /** → docsFileGuard */
  guard: DocsFileGuard;
  /** → serverDocsRevisionCounter = max(counter, floor) */
  legacyRevisionFloor?: number;
  report?: BootReport;
  /** owner lock: server.ts calls process.exit(code) */
  exit?: { code: 1; reason: string };
}

// -------------------------------------------------------------------------------------------------------------------
// small helpers
// -------------------------------------------------------------------------------------------------------------------

const TRACKED_REPO_PATH: TrackedRepoPath = 'data/documentaries.json';
const MIRROR_REPO_PATH: TrackedRepoPath = 'docs/data/documentaries.json';
const AGENT_PUT_ROUTE = /^PUT \/api\/documentaries\/[^/]+$/;
const OWNER_BUSY_RETRIES = 35;
const OWNER_LOCK_EXIT_SLEEP_MS = 30_000;
const MINUTE_MS = 60_000;
/** doc-store/<this>: the owner alerts' throttle, written atomically (its temps are swept at boot, G11) */
const ALERTS_THROTTLE_NAME = 'alerts-throttle.json';
const LEGACY_FILE_OUTCOMES: ReadonlySet<DocsOutcome> = new Set<DocsOutcome>([
  'legacy',
  'compare',
  'legacy-seed-refused',
  'legacy-boot-failed',
  'legacy-reverted',
]);

function errMsg(err: unknown): string {
  return String((err as any)?.message || err);
}

function uniqStrings(list: Array<string | null | undefined>): string[] {
  return [...new Set(list.filter((s): s is string => typeof s === 'string' && s.length > 0))];
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}

function gitBlobShaOfFile(file: string): string | null {
  try {
    return gitBlobSha(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function msOf(iso: unknown): number {
  const n = Date.parse(String(iso || ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Equality of two JSON values as JSON.stringify would write them (key order included), with reference shortcuts, so
 * the guard telemetry costs nothing for the values a guard passed through.
 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (typeof a === 'number' && typeof b === 'number') return JSON.stringify(a) === JSON.stringify(b);
    return false;
  }
  if (typeof (a as any).toJSON === 'function' || typeof (b as any).toJSON === 'function') return JSON.stringify(a) === JSON.stringify(b);
  const arrA = Array.isArray(a);
  if (arrA !== Array.isArray(b)) return false;
  if (arrA) {
    const x = a as unknown[];
    const y = b as unknown[];
    if (x.length !== y.length) return false;
    const asJson = (v: unknown) => (v === undefined || typeof v === 'function' || typeof v === 'symbol' ? null : v);
    for (let i = 0; i < x.length; i++) if (!jsonEqual(asJson(x[i]), asJson(y[i]))) return false;
    return true;
  }
  const keysOf = (o: object) =>
    Object.keys(o).filter((k) => {
      const v = (o as any)[k];
      return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
    });
  const ka = keysOf(a as object);
  const kb = keysOf(b as object);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    if (!jsonEqual((a as any)[ka[i]], (b as any)[kb[i]])) return false;
  }
  return true;
}

/** The top-level data keys (never `_` request markers) whose JSON differs between a guard's input and output doc. */
function changedTopKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const k of [...Object.keys(before), ...Object.keys(after)]) {
    if (seen.has(k) || k.startsWith('_')) continue;
    seen.add(k);
    if (before[k] === after[k]) continue;
    if (!jsonEqual(before[k], after[k])) out.push(k);
  }
  return out;
}

/** Recursive size of a directory (symlinks not followed; unreadable entries skipped). */
function dirBytes(dir: string, skip: ReadonlySet<string>): number {
  let total = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (skip.has(p)) continue;
    try {
      if (e.isDirectory()) total += dirBytes(p, skip);
      else if (e.isFile()) total += fs.lstatSync(p).size;
    } catch {}
  }
  return total;
}

/**
 * R21 signal (b1): pre-P1.3 code booted after `sinceMs` when the compare shadow logged a `boot` event later than it
 * (doc-store/shadow/compare-YYYY-MM-DD.jsonl; P1.3 code never runs the shadow once the store has been on).
 */
export function shadowBootAfter(storeDir: string, sinceMs: number): boolean {
  const dir = path.join(storeDir, 'shadow');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const fromDay = new Date(Math.max(0, Number(sinceMs) || 0)).toISOString().slice(0, 10);
  for (const name of names) {
    const m = /^compare-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m || m[1] < fromDay) continue;
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    for (const row of text.split('\n')) {
      if (!row.includes('"boot"')) continue;
      try {
        const e = JSON.parse(row);
        if (e?.event === 'boot' && msOf(e.at) > sinceMs) return true;
      } catch {}
    }
  }
  return false;
}

// -------------------------------------------------------------------------------------------------------------------
// owner alerts (§13): console always, a ring for /api/status, a macOS notification throttled across restarts
// -------------------------------------------------------------------------------------------------------------------

export interface OwnerAlertRecord {
  at: number;
  kind: OwnerAlertKind;
  message: string;
}

const ALERT_RING_SIZE = 20;
const ALERT_THROTTLE_MS = 10 * MINUTE_MS;
const ALERT_THROTTLE_KEEP_MS = 24 * 60 * MINUTE_MS;

export class OwnerAlerts {
  private readonly ring: OwnerAlertRecord[] = [];
  private throttle: Record<string, number> | null = null;
  private suppressed = 0;

  constructor(
    private readonly opts: {
      /** doc-store/alerts-throttle.json of the running checkout's store root */
      throttleFile: string;
      /** null: no notification (worktrees, test mode) */
      notify: ((text: string) => void) | null;
      now: () => number;
      errorLog: (m: string) => void;
      log: (m: string) => void;
    }
  ) {}

  get throttled(): number {
    return this.suppressed;
  }

  alert(kind: OwnerAlertKind, message: string): void {
    const at = this.opts.now();
    try {
      this.opts.errorLog(`[OwnerAlert] ${kind}: ${message}`);
    } catch {}
    this.ring.push({ at, kind, message });
    if (this.ring.length > ALERT_RING_SIZE) this.ring.splice(0, this.ring.length - ALERT_RING_SIZE);
    if (!this.opts.notify) return;
    // Throttled per kind and message (digits removed: pids, sizes, counts), persisted, so a restart loop notifies once
    // per 10 minutes instead of once per process (J19, J32).
    const key = `${kind}:${message.replace(/\d+/g, '')}`;
    const t = this.loadThrottle();
    const last = t[key];
    if (typeof last === 'number' && Math.abs(at - last) < ALERT_THROTTLE_MS) {
      this.suppressed++;
      return;
    }
    t[key] = at;
    for (const k of Object.keys(t)) if (!(at - t[k] < ALERT_THROTTLE_KEEP_MS)) delete t[k];
    try {
      writeAtomicDurable(this.opts.throttleFile, JSON.stringify(t));
    } catch (err) {
      this.opts.log(`[OwnerAlert] no se pudo guardar el registro de avisos: ${errMsg(err)}`);
    }
    try {
      this.opts.notify(message);
    } catch {}
  }

  list(): ReadonlyArray<OwnerAlertRecord> {
    return this.ring;
  }

  private loadThrottle(): Record<string, number> {
    if (!this.throttle) {
      const out: Record<string, number> = {};
      try {
        const raw = JSON.parse(fs.readFileSync(this.opts.throttleFile, 'utf8'));
        if (isPlainObject(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      } catch {}
      this.throttle = out;
    }
    return this.throttle;
  }
}

// -------------------------------------------------------------------------------------------------------------------
// GitHub health (J20): push and read failures stop being silent, in every mode
// -------------------------------------------------------------------------------------------------------------------

const PUSH_FAILING_AFTER_MS = 15 * MINUTE_MS;
const PUSH_FAILING_AFTER_FAILURES = 3;
const SHA_UNREADABLE_AFTER_MS = 10 * MINUTE_MS;
/**
 * G09: two minute checks this far apart mean the process did not run in between (the Mac slept, or it was frozen).
 * The timers that were due then fire together at the wake, so the check would see a push that is only now being
 * retried; that time never counts toward a GitHub alert. (A restart does not count as a wake: a server that keeps
 * restarting with a failing push must still alert.)
 */
const CHECKS_GAP_ASLEEP_MS = 3 * MINUTE_MS;

export class GitHubHealth {
  private consecutiveFailures = 0;
  private lastError = '';
  private readonly loggedErrorKinds = new Set<string>();
  private shaNullSince: number | null = null;
  private lastShaStatus: number | undefined;
  private tokenPresent = false;
  private pushAlerted = false;
  private readAlerted = false;
  private lastCheckAt: number | null = null;
  /** when the process came back from the last such gap (0: never): the alerts' clocks start there at the earliest */
  private awakeSince = 0;

  constructor(
    private readonly opts: {
      /** doc-store/github-push-pending.json (server.ts writes it when a push is scheduled, removes it on success) */
      pendingFile: string;
      now: () => number;
      alert: (kind: OwnerAlertKind, message: string) => void;
      log: (m: string) => void;
    }
  ) {}

  /**
   * `retry`: server.ts's own retry of a failed push (30 s, doubling up to 15 min). It is not one more push in a row, so a
   * minute without network never reaches the three-failures alert; a long outage still alerts by the pending marker's
   * age (15 min). Its error is still kept for the alert's text and logged once per kind.
   */
  notePushResult(r: { synced: boolean; error?: string }, opts: { retry?: boolean } = {}): void {
    if (r?.synced) {
      if (this.consecutiveFailures) this.opts.log('[CloudSync] GitHub vuelve a recibir los cambios');
      this.consecutiveFailures = 0;
      this.lastError = '';
      this.loggedErrorKinds.clear();
      return;
    }
    if (!opts.retry) this.consecutiveFailures++;
    this.lastError = String(r?.error || 'sin detalle').slice(0, 300);
    // Logged once per kind of error (digits removed), not on every attempt.
    const kind = this.lastError.replace(/\d+/g, '#');
    if (!this.loggedErrorKinds.has(kind)) {
      this.loggedErrorKinds.add(kind);
      this.opts.log(`[CloudSync] GitHub no recibió los cambios: ${this.lastError}`);
    }
  }

  noteShaRead(sha: string | null, tokenPresent: boolean, httpStatus?: number): void {
    this.tokenPresent = tokenPresent;
    if (sha || !tokenPresent) {
      this.shaNullSince = null;
      this.lastShaStatus = undefined;
      return;
    }
    if (this.shaNullSince === null) this.shaNullSince = this.opts.now();
    if (httpStatus !== undefined) this.lastShaStatus = httpStatus;
  }

  /** When the push-pending marker was written (null: no push pending). */
  pendingSince(): number | null {
    let text = '';
    try {
      text = fs.readFileSync(this.opts.pendingFile, 'utf8');
    } catch {
      return null;
    }
    try {
      const at = msOf(JSON.parse(text)?.since);
      if (at) return at;
    } catch {}
    try {
      return fs.statSync(this.opts.pendingFile).mtimeMs;
    } catch {
      return null;
    }
  }

  /** The 60 s check: one alert per episode (an episode ends when the condition clears). */
  check(): void {
    const now = this.opts.now();
    const since = this.pendingSince();
    if (this.lastCheckAt !== null && now - this.lastCheckAt > CHECKS_GAP_ASLEEP_MS) {
      // G09: asleep (or frozen) since the last check: the pending push and the failed reads are aged from now on
      this.awakeSince = now;
      if (since !== null || this.shaNullSince !== null) {
        this.opts.log(
          `[CloudSync] el servidor estuvo parado ${Math.round((now - this.lastCheckAt) / MINUTE_MS)} min (la Mac dormía o estaba congelada): ese tiempo no cuenta para los avisos de GitHub`
        );
      }
    }
    this.lastCheckAt = now;
    const pendingMs = since === null ? null : now - Math.max(since, this.awakeSince);
    const pendingTooLong = pendingMs !== null && pendingMs > PUSH_FAILING_AFTER_MS;
    const failing = pendingTooLong || this.consecutiveFailures >= PUSH_FAILING_AFTER_FAILURES;
    if (failing && !this.pushAlerted) {
      this.pushAlerted = true;
      const why = this.lastError || 'sin respuesta';
      // G09: worded per condition (the pending time as it is, or the failed attempts in a row)
      this.opts.alert(
        'github-push-failing',
        pendingTooLong
          ? `GitHub no recibe los cambios desde hace ${Math.floor(pendingMs! / MINUTE_MS)} min: ${why}`
          : `GitHub no recibe los cambios: ${this.consecutiveFailures} subidas seguidas fallaron (${why})`
      );
    } else if (!failing) this.pushAlerted = false;
    const unreadable =
      this.tokenPresent && this.shaNullSince !== null && now - Math.max(this.shaNullSince, this.awakeSince) >= SHA_UNREADABLE_AFTER_MS;
    if (unreadable && !this.readAlerted) {
      this.readAlerted = true;
      this.opts.alert('github-unreadable', `no se puede leer GitHub desde hace 10 min (HTTP ${this.lastShaStatus ?? 'sin respuesta'})`);
    } else if (!unreadable) this.readAlerted = false;
  }

  status(): { pushPendingSince: string | null; consecutivePushFailures: number; lastPushError: string; shaNullSince: string | null } {
    const since = this.pendingSince();
    return {
      pushPendingSince: since === null ? null : new Date(since).toISOString(),
      consecutivePushFailures: this.consecutiveFailures,
      lastPushError: this.lastError,
      shaNullSince: this.shaNullSince === null ? null : new Date(this.shaNullSince).toISOString(),
    };
  }
}

// -------------------------------------------------------------------------------------------------------------------
// tracked files (§8): watched in `on`, never written; an unknown blob is copied to foreign/ once and reported
// -------------------------------------------------------------------------------------------------------------------

export type TrackedWatcherStore = Pick<DocStore, 'knownMainBlobs' | 'noteQuarantinedTrackedSha' | 'isQuarantinedTrackedSha' | 'saveMeta'>;

export class TrackedWatchers {
  private readonly watchers: Array<{ repoPath: TrackedRepoPath; watcher: TrackedFileWatcher }>;

  constructor(opts: {
    files: Array<{ path: string; repoPath: TrackedRepoPath }>;
    store: TrackedWatcherStore;
    /** recomputed at each examination, never cached across moves of HEAD */
    gitBlobAt: (ref: 'HEAD' | 'origin/main', repoPath: string) => string | null;
    foreignDir: string;
    writeForeignCopy: LiveDocsApi['writeForeignCopy'];
    alert: (kind: OwnerAlertKind, message: string) => void;
    log: (m: string) => void;
    now?: () => number;
    settleMs?: number;
  }) {
    this.watchers = opts.files.map(({ path: file, repoPath }) => ({
      repoPath,
      watcher: new TrackedFileWatcher(file, {
        knownBlobs: () => opts.store.knownMainBlobs(),
        gitBlobShas: () => uniqStrings([opts.gitBlobAt('HEAD', repoPath), opts.gitBlobAt('origin/main', repoPath)]),
        quarantine: ({ sha, bytes, reason }) => {
          let copy = '';
          try {
            copy = opts.writeForeignCopy(opts.foreignDir, bytes, `repo-${repoPath.replace(/[^\w]+/g, '-')}`, { dedupe: true });
          } catch (err) {
            opts.log(`[DocStore] ${repoPath}: no se pudo guardar la copia en foreign/ (${errMsg(err)})`);
          }
          opts.log(`[DocStore] ${reason}: ${repoPath} (blob ${sha.slice(0, 12)})${copy ? `, copia en ${copy}` : ''}`);
          try {
            // Persisted with meta, so the same content is never reported twice, also across restarts.
            opts.store.noteQuarantinedTrackedSha(sha);
            opts.store.saveMeta();
          } catch (err) {
            opts.log(`[DocStore] ${repoPath}: no se pudo anotar el blob ${sha.slice(0, 12)} (${errMsg(err)})`);
          }
          opts.alert('tracked-file-quarantined', `Edición externa ignorada (archivo del repositorio): ${repoPath}`);
        },
        alreadyQuarantined: (sha) => opts.store.isQuarantinedTrackedSha(sha),
        now: opts.now,
        settleMs: opts.settleMs,
      }),
    }));
  }

  poll(): Array<{ repoPath: TrackedRepoPath; verdict: TrackedFileVerdict }> {
    return this.watchers.map(({ repoPath, watcher }) => ({ repoPath, verdict: watcher.poll() }));
  }
}

// -------------------------------------------------------------------------------------------------------------------
// LiveDocs
// -------------------------------------------------------------------------------------------------------------------

const OK_WRITE: NotSavedWrite = { ok: true, file: null, offset: 0, bytes: 0, bodyOmitted: false };

export class LiveDocs {
  private readonly api: LiveDocsApi;
  private readonly storeDir: string;
  private readonly foreignDir: string;
  private readonly ring: NotSavedRing;
  private readonly ownerAlerts: OwnerAlerts;
  private readonly github: GitHubHealth;
  /** P8-1: live commit event bus for GET /api/docs/events (read-only SSE). */
  readonly events = new DocEventBus();
  /** main's newer copies of unavailable docs, kept until merged: at the boot that finds the doc again, or later (G02) */
  private readonly mainCopies: MainCopies;
  private flagsReader: SyncFlagsReader;
  /** P3: non-browser PUTs without _patchKeys or rev, per program and kind (diagnostics; 428 once enforced) */
  private agentFullPutSeen: Record<string, number> = {};

  private outcomeValue: DocsOutcome = 'legacy';
  private configuredMode: DocStoreMode = 'off';
  private everOn: boolean | null = null;
  private docsFileValue: string | null = null;
  private storeValue: DocStore | null = null;
  private report: BootReport | null = null;
  private bootFlags: SyncFlags | null = null;
  private bootAt: number;
  private booted = false;
  private bootError = '';
  /** read-only fallback (§1 rule 2, §5(c)): every legacy write is refused into not-saved */
  private readOnlyReason: 'store-unreadable' | 'legacy-base-missing' | null = null;
  /** the outcome a read-only fallback switches to once exportLive works again */
  private retryOutcome: 'off' | 'fallback' = 'fallback';
  /** this process recorded (or verified) meta.legacyBase: only then are legacy writes marked and accepted */
  private legacyBaseOk = false;
  private legacyBaseAlerted = false;
  /** OWNER.json as found before this boot took the lock (R21 signal b2), kept for the read-only retry (F20) */
  private ownerBeforeBoot: OwnerInfo | null = null;
  /** R21 (trackedFilesLookReverted) ran in this process and found no revert */
  private revertChecked = false;
  /** the read-only retry found a reverted code (F20): no export in this process; the next boot is legacy-reverted */
  private revertedAtRetry = false;
  private lockHeld = false;
  private lockReleaseRegistered = false;
  private lastNotSavedEnospcAt = 0;
  private bootExplicitDocStore: DocStoreMode | null = null;
  private lastLoggedDocStoreChange: DocStoreMode | null | undefined = undefined;
  private revertDetector: RevertDetector | null = null;
  private trackedWatchers: TrackedWatchers | null = null;
  private readonly guards = new Map<string, DocsFileGuard>();
  private legacyPeekCache: { stamp: string; badStamp: string; list: any[] } | null = null;
  /** the guard snapshot of the write in progress (§3 step 2) */
  private snapshot: any[] | null = null;
  private writeDepth = 0;
  private readonly githubSkippedUnavailable = new Set<string>();
  private readonly pushPauseLogged = new Set<string>();
  /** unavailable docs whose newer copy on main went up in a push (G02), logged once per episode */
  private readonly pushFromMainLogged = new Set<string>();
  /** G02: the boot's merge of one kept copy of main (server.ts mergeMainCopyAsPull), kept for the runtime retries */
  private mainCopyMerge: MainCopyMerge | null = null;
  /** G02: a kept copy of a doc that is back could not be merged yet (paused, a refused write): retried before writes */
  private mainCopiesDue = false;
  /** G02: a pass over the kept copies is running (its own writes never start another) */
  private applyingMainCopies = false;
  /** G02: the last line logged per kept copy that could not be merged (a runtime retry logs it again only if it changed) */
  private readonly mainCopyFailLogged = new Map<string, string>();
  /** G02: kept copies merged in this process whose file could not be deleted (only the delete is tried again) */
  private readonly mainCopiesMerged = new Set<string>();
  /** G02: docs that are back whose pushes carry main's kept copy until it is merged (logged once per episode) */
  private readonly pushHeldLogged = new Set<string>();
  private afterListenDone = false;
  private storeBytesCache = { at: 0, bytes: 0 };
  private readonly counters = {
    writes: 0,
    commits: 0,
    changedDocs: 0,
    notSaved: 0,
    guardRewrites: {} as Record<string, number>,
    agentEchoLogged: 0,
    agentEchoSkipped: 0,
    staleEcho: {
      checked: 0,
      logged: 0,
      skipped: 0,
      errors: 0,
      byReason: {} as Record<string, number>,
      bySender: {} as Record<string, number>,
      lastMs: 0,
      maxMs: 0,
      /** would-drops written to the conflict store (with their values) */
      kept: 0,
      /** P2.3: values dropped for real (a flag in enforce) */
      enforced: 0,
      /** rev-less agent writes checked, per actor (reviewed in P2.3; 428 from P3) */
      revLessAgents: {} as Record<string, number>,
      /** P2.2a: containers new bundles saved from another documentary's closure, per key (crossDocDrop, log) */
      crossDoc: {} as Record<string, number>,
      github: {
        /** heads whose data blob the Mac pushed itself: never merged, never counted as Pages pushes */
        ownHeadsSkipped: 0,
        foreignHeads: 0,
        foreignStamped: 0,
        foreignUnstamped: 0,
        /** foreign heads none of whose docs carries a copy stamp (P2.3 step 2 waits for 24 h of zero) */
        unstampedHeads: 0,
        /** deleted docs a foreign head still carried (doc-level stale echoes) */
        tombstonedDocs: 0,
        /** would-drops with K = the rev at the copy's updatedAt (measured for unstamped copies, §10 item 6) */
        altDrops: 0,
      },
    },
  };
  /** P2.1 L2: GitHub data blobs already counted by noteGithubHead (this process) */
  private readonly githubHeadsSeen = new Set<string>();
  /** P2.1 L3: the server's normalizer id, computed at first use */
  private serverNormalizerIdValue: string | null = null;
  /** P2.1 L3: normalized copies of docs at a rev (LRU; never handed out, never mutated) */
  private readonly normalizedCache = new Map<string, { doc: unknown; exact: boolean; inexact: Path[] } | null>();

  /** No I/O. */
  constructor(private readonly deps: LiveDocsDeps) {
    this.api = { ...defaultApi(), ...(deps.api || {}) };
    this.storeDir = path.join(deps.storeRoot, 'doc-store');
    this.foreignDir = path.join(deps.storeRoot, 'foreign');
    this.ring = this.api.createNotSavedRing();
    this.bootAt = this.now();
    this.flagsReader = new SyncFlagsReader(deps.configFile);
    this.ownerAlerts = new OwnerAlerts({
      throttleFile: path.join(this.storeDir, ALERTS_THROTTLE_NAME),
      notify: deps.isMainCheckout && !deps.testMode ? (text) => deps.notifyMac(text) : null,
      now: () => this.now(),
      errorLog: (m) => this.logError(m),
      log: (m) => this.log(m),
    });
    this.github = new GitHubHealth({
      pendingFile: path.join(this.storeDir, 'github-push-pending.json'),
      now: () => this.now(),
      alert: (kind, message) => this.ownerAlert(kind, message),
      log: (m) => this.log(m),
    });
    this.mainCopies = new MainCopies(this.storeDir, { now: () => this.now() });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // basics
  // ---------------------------------------------------------------------------------------------------------------

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private log(m: string) {
    (this.deps.log || ((x: string) => console.log(x)))(m);
  }

  private logError(m: string) {
    (this.deps.log || ((x: string) => console.error(x)))(m);
  }

  private sleep(ms: number) {
    (this.deps.sleepSync || defaultSleepSync)(ms);
  }

  private safe<T>(fn: () => T, fallback: T): T {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  private metaExists(): boolean {
    return fs.existsSync(path.join(this.storeDir, 'meta.json')) || fs.existsSync(path.join(this.storeDir, 'meta.json.bak'));
  }

  /** The store, only while it is authoritative and booted. */
  private storeIfOn(): DocStore | null {
    const s = this.storeValue;
    return this.outcomeValue === 'on' && s && s.isReady() ? s : null;
  }

  private defaultCtx(): WriteCtx {
    return { origin: originFromCtx(this.deps.currentCtx(), 'server') };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // boot (§1, §2)
  // ---------------------------------------------------------------------------------------------------------------

  /** DOCS_FILE at module load: data/live once the store has been on (a cheap existsSync), else the tracked file. */
  initialDocsFile(): string {
    if (this.docsFileValue === null) {
      this.everOn = this.metaExists();
      this.docsFileValue = this.everOn ? this.deps.liveFile : this.deps.trackedFile;
    }
    return this.docsFileValue;
  }

  /** docsFileGuard: today's guard on the tracked file; on data/live the same guard without heal (never races the store). */
  legacyGuard(): DocsFileGuard {
    return this.guardFor(this.docsFile);
  }

  private guardFor(file: string): DocsFileGuard {
    let g = this.guards.get(file);
    if (!g) {
      const base = this.deps.legacyGuardOptions;
      const opts: DocsFileGuardOptions =
        file === this.deps.trackedFile
          ? base
          : {
              ...base,
              healAfterMs: undefined,
              // Read-only fallback: data/live if it parses, else the newest AUTOMATIC backup (§1 rule 2).
              loadNewestBackupText: () => {
                if (this.readOnlyReason) {
                  const list = this.deps.docBackups.newestAutomaticList();
                  return list ? JSON.stringify(list) : null;
                }
                return base.loadNewestBackupText ? base.loadNewestBackupText() : null;
              },
            };
      g = new DocsFileGuard(file, opts);
      this.guards.set(file, g);
    }
    return g;
  }

  /** The first synchronous statement of bootstrap(). Never throws (J3): only the owner-lock rows ask for an exit. */
  bootSync(): LiveDocsBoot {
    this.bootAt = this.now();
    let boot: LiveDocsBoot;
    try {
      boot = this.decideBoot();
    } catch (err) {
      boot = this.unexpectedBootError(err);
    }
    this.booted = true;
    this.docsFileValue = boot.docsFile;
    if (!boot.exit) {
      const rel = path.relative(this.deps.checkoutRoot, boot.docsFile) || boot.docsFile;
      this.log(`[DocStore] arranque: ${boot.outcome}${this.readOnlyReason ? ' (solo lectura)' : ''}, modo ${this.configuredMode}, archivo ${rel}`);
    }
    return boot;
  }

  private decideBoot(): LiveDocsBoot {
    const everOn = this.metaExists();
    this.everOn = everOn;
    const bm = readBootMode(this.deps.configFile, everOn);
    this.bootFlags = bm.flags;
    this.bootExplicitDocStore = bm.flags.explicitDocStore ? bm.flags.docStore : null;
    this.flagsReader = new SyncFlagsReader(this.deps.configFile, bm.flags);
    let mode = bm.mode;
    if (this.deps.testMode && this.deps.modeOverride) mode = this.deps.modeOverride;
    else if (bm.unreadable) {
      this.log(`[DocStore] data/config.json: ${bm.unreadable}`);
      this.ownerAlert(
        'config-unreadable',
        everOn
          ? 'data/config.json ilegible o sin sync.docStore: el almacén sigue encendido'
          : 'data/config.json ilegible: se sigue con el archivo de siempre'
      );
    }
    this.configuredMode = mode;
    this.retryOutcome = mode === 'on' ? 'fallback' : 'off';

    if (!everOn && mode === 'off') return this.trackedRow('legacy');
    if (!everOn && mode === 'compare') return this.trackedRow('compare');

    // Every other row touches the store: OWNER.json as found before this boot (R21 signal b2), then the lock (J32).
    const ownerBefore = this.safe(() => this.api.readOwnerFile(this.storeDir), null);
    this.ownerBeforeBoot = ownerBefore;
    const lock = this.takeOwnerLock();
    if (lock.exit) return { outcome: everOn ? 'fallback' : 'legacy', docsFile: this.initialDocsFile(), guard: this.legacyGuard(), exit: lock.exit };
    if (lock.error !== undefined) {
      this.bootError = `candado del dueño: ${lock.error}`;
      this.log(`[DocStore] no se pudo tomar el candado del dueño: ${lock.error}`);
      if (!everOn) {
        this.ownerAlert('boot-failed', `falló el primer arranque del almacén: ${this.bootError}; se sigue con el archivo de siempre`);
        return this.trackedRow('legacy-boot-failed');
      }
      return this.readOnlyRow(null);
    }
    // This boot is the store's writer now: the temps that killed writes of earlier processes left go first (G11).
    this.sweepStaleTemps();
    if (!everOn) return this.firstBootRow();
    return this.storeEverOnRow(mode, ownerBefore);
  }

  /** Owner lock (J32): a live owner → exit after 30 s; a busy mutex → retried 1 s apart for ≤ 35 s. */
  private takeOwnerLock(): { exit?: { code: 1; reason: string }; error?: string } {
    const opts = this.lockOptions();
    for (let attempt = 0; ; attempt++) {
      let r: OwnerLockResult;
      try {
        r = this.api.acquireOwnerLock(opts);
      } catch (err) {
        return { error: errMsg(err) };
      }
      if (r.ok === true) {
        this.lockHeld = true;
        return {};
      }
      if (r.reason === 'worktree') return {};
      if (r.reason === 'busy') {
        if (attempt >= OWNER_BUSY_RETRIES) {
          this.log('[DocStore] el candado del dueño sigue ocupado por otro arranque: este arranque se detiene');
          return { exit: { code: 1, reason: 'candado del dueño ocupado por otro arranque' } };
        }
        this.sleep(1000);
        continue;
      }
      const pid = r.owner?.pid ?? '?';
      this.ownerAlert('owner-lock', `otro servidor tiene el almacén (pid ${pid}): este arranque se detiene`);
      // launchd restarts the job ~5 s after an exit: the sleep spaces the retries to about 35 s.
      this.sleep(OWNER_LOCK_EXIT_SLEEP_MS);
      return { exit: { code: 1, reason: `otro servidor tiene el almacén (pid ${pid})` } };
    }
  }

  private lockOptions(): Parameters<typeof acquireOwnerLock>[0] {
    return {
      storeDir: this.storeDir,
      checkoutPath: this.deps.checkoutRoot,
      isMain: this.deps.isMainCheckout || this.deps.testMode,
      storeVersion: STORE_VERSION,
      codePhase: this.api.codePhase,
      probes: this.deps.ownerProbes,
      now: this.deps.now,
      log: (m: string) => this.log(m),
    };
  }

  /** Releases the owner lock at exit, for the rows that do not install the store's shutdown flush. */
  private registerLockRelease() {
    if (!this.lockHeld || this.lockReleaseRegistered) return;
    this.lockReleaseRegistered = true;
    this.api.onProcessExit(() => this.api.releaseOwnerLock(this.storeDir));
  }

  /**
   * G11: a write killed before its rename (tsx's SIGKILL 30 ms after a SIGTERM that lands in the debounced flush, the
   * .command's KILL) leaves its temp file for good, up to 9.7 MB in data/live, and nothing else ever removes it. Run
   * once this boot holds the owner lock (or runs a worktree's own store): only the names the store's writers create
   * (DocStore.tempSweepTargets, the owner alerts' throttle, not-saved/latest/ and main-copies/), only an earlier
   * process's temps (never this one's, never a live writer's: fsx.sweepStaleTemps) and only older than this process.
   * Never throws.
   */
  private sweepStaleTemps() {
    try {
      const targets: TempSweepTarget[] = [
        ...DocStore.tempSweepTargets(this.storeOptions()),
        atomicTempTarget(this.storeDir, (b) => b === ALERTS_THROTTLE_NAME),
        atomicTempTarget(path.join(this.deps.storeRoot, 'not-saved', 'latest'), (b) => /\.json$/.test(b)),
        MainCopies.tempSweepTarget(this.storeDir),
      ];
      const probes = this.deps.ownerProbes;
      const r = this.api.sweepStaleTemps(targets, probes ? { pidAlive: (pid) => probes.pidAlive(pid) } : {});
      if (!r.removed.length) return;
      const names = r.removed.slice(0, 5).map((f) => path.basename(f));
      this.log(
        `[DocStore] temporales de escrituras interrumpidas borrados: ${r.removed.length} (${(r.bytes / 1048576).toFixed(1)} MB): ${names.join(', ')}${r.removed.length > names.length ? ', …' : ''}`
      );
    } catch (err) {
      this.log(`[DocStore] no se pudieron revisar los archivos temporales: ${errMsg(err)}`);
    }
  }

  /** What the store needs to seed or to check the tracked files (J1); git and sha work only when called. */
  private seed(): SeedSource {
    const blobAt = (ref: 'HEAD' | 'origin/main', repoPath: string) => this.safe(() => this.deps.gitBlobAt(ref, repoPath), null);
    let mainBlobs: string[] | null = null;
    const main = () => (mainBlobs ??= uniqStrings([blobAt('HEAD', TRACKED_REPO_PATH), blobAt('origin/main', TRACKED_REPO_PATH)]));
    const tracked = this.deps.trackedFile;
    const mirror = this.deps.mirrorFile;
    const info = (file: string, repoPath: TrackedRepoPath): TrackedFileInfo => {
      let mtimeMs: number | null = null;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {}
      return { path: file, repoPath, mtimeMs, blobSha: () => gitBlobShaOfFile(file) };
    };
    return {
      readTrackedText: () => {
        try {
          return fs.readFileSync(tracked, 'utf8');
        } catch (err: any) {
          if (err?.code === 'ENOENT') return null;
          throw err;
        }
      },
      newestBackupList: () => this.deps.docBackups.newestAutomaticList(),
      legacyRevision: this.safe(() => this.deps.legacyRevision(), 0),
      mainBlobShas: () => main(),
      firstBootKnownBlobs: () =>
        uniqStrings([
          ...main(),
          blobAt('HEAD', MIRROR_REPO_PATH),
          blobAt('origin/main', MIRROR_REPO_PATH),
          gitBlobShaOfFile(tracked),
          gitBlobShaOfFile(mirror),
        ]),
      trackedFiles: () => [info(tracked, TRACKED_REPO_PATH), info(mirror, MIRROR_REPO_PATH)],
      shadowBootAfter: (sinceMs) => shadowBootAfter(this.storeDir, sinceMs),
    };
  }

  private storeOptions(): StoreOptions {
    return {
      storeDir: this.storeDir,
      projectionPath: this.deps.liveFile,
      foreignDir: this.foreignDir,
      tombstones: this.deps.docTombstones,
      now: this.deps.now,
      log: this.deps.log,
      notSaved: (e) => this.storeNotSaved(e),
      notSavedRing: this.ring,
      // The first boot's named backup, skipped when identical to the newest one with that label (J5).
      backup: (label, text) => {
        this.deps.docBackups.createUnlessSame(label, text);
      },
      timers: this.deps.timers !== false,
      ballastBytes: this.deps.ballastBytes,
      onAlert: (kind, message) => this.ownerAlert(kind, message),
      onJournaled: (line, index) => this.revertDetector?.onJournaled(line, index),
      onCommit: (ev) => this.events.publish(ev),
    };
  }

  private makeStore(): DocStore {
    this.revertDetector = new RevertDetector({ storeDir: this.storeDir, bootAt: this.bootAt, log: (m) => this.log(m) });
    const opts = this.storeOptions();
    const store = this.deps.storeFactory ? this.deps.storeFactory(opts) : new DocStore(opts);
    this.storeValue = store;
    return store;
  }

  /**
   * A store that will not be used is stopped before it is dropped (F01): a boot that threw after a commit (a three-way
   * import half done, a failed data/live write) left its debouncers armed, and their flush would otherwise rewrite
   * data/live and meta.json behind the legacy writer that takes over (erasing its legacy base).
   */
  private discardStore() {
    const s = this.storeValue;
    this.storeValue = null;
    this.report = null;
    if (!s) return;
    try {
      s.dispose();
    } catch (err) {
      this.log(`[DocStore] no se pudo detener el almacén descartado: ${errMsg(err)}`);
    }
  }

  /** legacy, compare, legacy-seed-refused, legacy-boot-failed: the tracked file stays the live file, as before P1.3. */
  private trackedRow(outcome: 'legacy' | 'compare' | 'legacy-seed-refused' | 'legacy-boot-failed'): LiveDocsBoot {
    this.outcomeValue = outcome;
    this.docsFileValue = this.deps.trackedFile;
    this.registerLockRelease();
    return { outcome, docsFile: this.deps.trackedFile, guard: this.guardFor(this.deps.trackedFile) };
  }

  private firstBootRow(): LiveDocsBoot {
    const store = this.makeStore();
    let report: BootReport;
    try {
      report = store.boot(this.seed());
    } catch (err) {
      this.discardStore();
      if (err instanceof SeedRefusedError) {
        this.bootError = errMsg(err);
        const reasons = (err.reasons || []).join('; ') || this.bootError;
        this.ownerAlert('seed-refused', `el almacén no arrancó: ${reasons}; se sigue con el archivo de siempre`);
        return this.trackedRow('legacy-seed-refused');
      }
      // Classified by what is on disk AFTER the attempt (J1): once meta.json exists, the store exists.
      if (this.metaExists()) return this.fallbackRow(err);
      this.bootError = errMsg(err);
      const moved = (err as any)?.movedLiveTo;
      if (moved) this.log(`[DocStore] el data/live de este intento se movió a ${moved}`);
      const detail = this.bootError.replace(/^falló el primer arranque del almacén:\s*/, '');
      this.ownerAlert('boot-failed', `falló el primer arranque del almacén: ${detail}; se sigue con el archivo de siempre`);
      return this.trackedRow('legacy-boot-failed');
    }
    return this.afterStoreBoot(store, report);
  }

  private storeEverOnRow(mode: DocStoreMode, ownerBefore: OwnerInfo | null): LiveDocsBoot {
    const meta = this.safe(
      () => this.api.readMetaFile(this.storeDir, (message) => this.ownerAlert('meta-bak', message)),
      null as StoreMeta | null
    );
    if (!meta) {
      this.bootError = 'meta.json y meta.json.bak ilegibles';
      this.log(`[DocStore] ${this.bootError}`);
      return this.readOnlyRow(null);
    }
    let revert: RevertCheck | null = null;
    try {
      revert = this.api.trackedFilesLookReverted(meta, this.seed(), ownerBefore);
      this.revertChecked = !revert?.reverted;
    } catch (err) {
      // Unknown: the store opens, and the tracked-file watcher still quarantines an unknown edit (§8).
      this.log(`[DocStore] no se pudo comprobar los archivos del repositorio: ${errMsg(err)}`);
    }
    if (revert?.reverted) return this.revertedRow(revert);
    if (revert?.loneEdits?.length) {
      this.log(`[DocStore] archivo del repositorio editado fuera del servidor: ${revert.loneEdits.join(', ')} (se guarda una copia; nunca se usa)`);
    }
    if (mode === 'on') {
      const store = this.makeStore();
      let report: BootReport;
      try {
        report = store.boot(this.seed());
      } catch (err) {
        this.discardStore();
        return this.fallbackRow(err);
      }
      return this.afterStoreBoot(store, report);
    }
    if (mode === 'compare') this.log('[DocStore] compare después de on se trata como off');
    return this.legacyOnLive('off', meta);
  }

  /** The steps after a successful store.boot(); any throw here is `fallback` (meta.json exists now, J1). */
  private afterStoreBoot(store: DocStore, report: BootReport): LiveDocsBoot {
    try {
      this.report = report;
      this.outcomeValue = 'on';
      this.docsFileValue = this.deps.liveFile;
      // The boot backup holds the state before any write (J29): both texts are taken now, written off the loop.
      void this.deps.docBackups.bootBackupAsync(store.projectionText(), this.tombstonesText());
      this.log(
        `[DocStore] almacén encendido: ${report.docs} documentales, seq ${report.seq}${report.firstBoot ? ' (primer arranque)' : ''}, proyección ${report.projection}`
      );
      if (report.unavailable.length) {
        this.ownerAlert('unavailable', `documentales no disponibles: ${report.unavailable.map((u) => u.docId).join(', ')}`);
      }
      if (report.projection === 'quarantined') this.ownerAlert('external-edit', 'Edición externa de data/live ignorada; copia en foreign/');
      this.applyWritesFlag();
      // Last: the flush only ever writes this store, and only while it is the authoritative one.
      const release = this.lockHeld && !this.lockReleaseRegistered ? () => this.api.releaseOwnerLock(this.storeDir) : undefined;
      this.api.installShutdownFlush(
        {
          flushSync: () => {
            if (this.storeValue === store && this.outcomeValue === 'on') store.flushSync();
          },
        },
        release
      );
      if (release) this.lockReleaseRegistered = true;
      return { outcome: 'on', docsFile: this.deps.liveFile, guard: this.guardFor(this.deps.liveFile), report };
    } catch (err) {
      this.discardStore();
      this.outcomeValue = 'fallback';
      return this.fallbackRow(err);
    }
  }

  private fallbackRow(err: unknown): LiveDocsBoot {
    this.bootError = errMsg(err);
    this.log(`[DocStore] el almacén falló al arrancar: ${this.bootError}`);
    this.ownerAlert('fallback', 'el almacén falló al arrancar: modo antiguo sobre data/live');
    this.retryOutcome = 'fallback';
    return this.legacyOnLive('fallback', null);
  }

  /**
   * `off` and `fallback`: the legacy writer on data/live, rebuilt by exportLive. When the export fails (J3): data/live
   * becomes the legacy base if it is a projection the store wrote; otherwise read-only. No legacy write is accepted
   * without a recorded base.
   */
  private legacyOnLive(outcome: 'off' | 'fallback', meta: Readonly<StoreMeta> | null): LiveDocsBoot {
    this.outcomeValue = outcome;
    this.docsFileValue = this.deps.liveFile;
    this.registerLockRelease();
    let seq = Number(meta?.seq) || 0;
    try {
      const r = this.api.exportLive(this.storeOptions());
      seq = Math.max(seq, Number(r.seq) || 0);
      this.legacyBaseOk = true;
      this.log(
        r.kept
          ? `[DocStore] modo antiguo: data/live se conserva (el modo antiguo ya guardó cambios sobre la base ${r.seq})`
          : `[DocStore] modo antiguo: data/live reconstruido (${r.docs} documentales, seq ${r.seq})`
      );
      if ((r as any).keptCopy) this.log(`[DocStore] el data/live anterior se guardó en ${(r as any).keptCopy}`);
    } catch (err) {
      this.log(`[DocStore] no se pudo reconstruir data/live: ${errMsg(err)}`);
      let adopted: { hash: string; seq: number } | null = null;
      try {
        adopted = this.api.adoptLiveAsLegacyBase(this.storeOptions());
      } catch (err2) {
        this.log(`[DocStore] no se pudo registrar data/live como base: ${errMsg(err2)}`);
      }
      if (!adopted) return this.readOnlyRow(meta);
      seq = Math.max(seq, Number(adopted.seq) || 0);
      this.legacyBaseOk = true;
      this.log(`[DocStore] modo antiguo sobre data/live tal como está (base registrada, seq ${adopted.seq})`);
    }
    return {
      outcome,
      docsFile: this.deps.liveFile,
      guard: this.guardFor(this.deps.liveFile),
      legacyRevisionFloor: Math.max(this.now(), seq + 1),
    };
  }

  /** §1 rule 2: legacy reads data/live (or the newest automatic backup) and refuses every write; retried every 60 s. */
  private readOnlyRow(meta: Readonly<StoreMeta> | null): LiveDocsBoot {
    this.outcomeValue = 'fallback';
    this.readOnlyReason = 'store-unreadable';
    this.legacyBaseOk = false;
    this.docsFileValue = this.deps.liveFile;
    this.registerLockRelease();
    this.ownerAlert('store-read-only', 'almacén ilegible: solo lectura');
    const seq = Number(meta?.seq) || 0;
    return {
      outcome: 'fallback',
      docsFile: this.deps.liveFile,
      guard: this.guardFor(this.deps.liveFile),
      ...(seq ? { legacyRevisionFloor: Math.max(this.now(), seq + 1) } : {}),
    };
  }

  /** Pre-P1.3 code wrote the tracked files after the store's last write (J1): legacy keeps running on them. */
  private revertedRow(revert: RevertCheck): LiveDocsBoot {
    this.outcomeValue = 'legacy-reverted';
    this.docsFileValue = this.deps.trackedFile;
    this.registerLockRelease();
    for (const [file, label] of [
      [this.deps.liveFile, 'live-codigo-revertido'],
      [this.deps.trackedFile, 'archivo-repo-codigo-revertido'],
    ] as const) {
      try {
        if (fs.existsSync(file)) this.api.writeForeignCopy(this.foreignDir, fs.readFileSync(file), label, { dedupe: true });
      } catch (err) {
        this.log(`[DocStore] no se pudo guardar la copia ${label}: ${errMsg(err)}`);
      }
    }
    this.log(`[DocStore] código revertido sin retirar el almacén (${(revert.signals || []).join(', ')}): el modo antiguo sigue sobre ${TRACKED_REPO_PATH}`);
    this.ownerAlert('code-reverted', 'código revertido sin retirar el almacén');
    return { outcome: 'legacy-reverted', docsFile: this.deps.trackedFile, guard: this.guardFor(this.deps.trackedFile) };
  }

  /** A bug in the boot itself: the safest row for what is on disk. */
  private unexpectedBootError(err: unknown): LiveDocsBoot {
    this.bootError = errMsg(err);
    this.log(`[DocStore] error inesperado al arrancar: ${this.bootError}`);
    this.discardStore();
    if (this.safe(() => this.metaExists(), true)) {
      this.ownerAlert('fallback', 'el almacén falló al arrancar: modo antiguo sobre data/live');
      return this.readOnlyRow(null);
    }
    if (this.configuredMode === 'on') {
      this.ownerAlert('boot-failed', `falló el primer arranque del almacén: ${this.bootError}; se sigue con el archivo de siempre`);
      return this.trackedRow('legacy-boot-failed');
    }
    return this.trackedRow(this.configuredMode === 'compare' ? 'compare' : 'legacy');
  }

  // ---------------------------------------------------------------------------------------------------------------
  // state
  // ---------------------------------------------------------------------------------------------------------------

  get outcome(): DocsOutcome {
    return this.outcomeValue;
  }

  get configured(): DocStoreMode {
    return this.configuredMode;
  }

  get storeOn(): boolean {
    return this.storeIfOn() !== null;
  }

  get storeEverOn(): boolean {
    if (this.everOn === null) this.everOn = this.metaExists();
    return this.everOn;
  }

  get readOnly(): boolean {
    return this.readOnlyReason !== null;
  }

  get docsFile(): string {
    return this.initialDocsFile();
  }

  get store(): DocStore | null {
    return this.storeIfOn();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // reads (§4)
  // ---------------------------------------------------------------------------------------------------------------

  /** readDocumentaries() in `on`: deep clones carrying BASE. A store that is not booted falls back to the legacy read. */
  readClones(): any[] {
    const store = this.storeIfOn();
    return store ? store.readClones() : this.deps.legacyRead();
  }

  /**
   * Read-only callers (J21, R42). In `on`: every doc the projection shows, frozen: the store's docs plus the last good
   * bytes of unavailable ones (F04: an unavailable CapCut import keeps its never-move lock, and lookups by id still
   * find the doc the tabs see). Elsewhere: a raw parse of DOCS_FILE cached by its mtime and size (no header repair),
   * tombstone-filtered; a file that does not parse keeps the previous list. Never mutate what it returns.
   */
  peekAll(): ReadonlyArray<any> {
    const store = this.storeIfOn();
    if (store) return store.peekProjection();
    const file = this.docsFile;
    let stamp = `${file}:missing`;
    try {
      const st = fs.statSync(file);
      stamp = `${file}:${st.mtimeMs}:${st.size}`;
    } catch {}
    const cache = this.legacyPeekCache;
    if (!cache || (cache.stamp !== stamp && cache.badStamp !== stamp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(parsed)) throw new Error('no es una lista');
        this.legacyPeekCache = { stamp, badStamp: '', list: this.deps.freezeLegacyPeek ? deepFreeze(parsed) : parsed };
      } catch {
        this.legacyPeekCache = cache ? { ...cache, badStamp: stamp } : { stamp: '', badStamp: stamp, list: [] };
      }
    }
    const tombs = this.deps.docTombstones;
    return this.legacyPeekCache!.list.filter((d: any) => !tombs.has(d?.id));
  }

  getDoc(id: string): { rev: number; doc: Readonly<Doc>; docHash: string } | null {
    const store = this.storeIfOn();
    if (store) return store.getDoc(id);
    const doc = this.peekAll().find((d: any) => d?.id === id);
    return doc ? { rev: 0, doc, docHash: '' } : null;
  }

  /** The seven `fs.existsSync(DOCS_FILE)` preconditions. */
  docsAvailable(): boolean {
    const store = this.storeIfOn();
    return store ? store.isReady() : fs.existsSync(this.docsFile);
  }

  /** docsRevision: the store's seq in `on` (R54); the legacy counter elsewhere. */
  seq(): number {
    const store = this.storeIfOn();
    return store ? store.seq : this.safe(() => this.deps.legacyRevision(), 0);
  }

  /** GET /api/documentaries in `on`: the cached compact list, with an ETag set before res.send (J31). */
  listAnswer(): { body: string; etag: string } {
    const store = this.storeIfOn();
    if (!store) return { body: JSON.stringify(this.readClones()), etag: `"docs-legacy-${this.seq()}"` };
    return {
      body: store.listJson(),
      etag: `"docs-${this.bootAt}-${store.generation}-${this.deps.docTombstones.version}"`,
    };
  }

  /** GET /api/documentaries/:id: the stored doc (ETag rev-N); an unavailable doc's last good bytes; else 404. */
  getDocAnswer(id: string): { status: 200 | 404; body?: string; etag?: string; unavailable?: true } {
    if (this.deps.docTombstones.has(id)) return { status: 404 };
    const store = this.storeIfOn();
    if (!store) {
      const doc = this.peekAll().find((d: any) => d?.id === id);
      return doc ? { status: 200, body: JSON.stringify(doc) } : { status: 404 };
    }
    const g = store.getDoc(id);
    if (g) return { status: 200, body: JSON.stringify(g.doc), etag: `"rev-${g.rev}"` };
    const good = store.unavailableLastGood(id);
    if (good) return { status: 200, body: JSON.stringify(good.doc), unavailable: true };
    return { status: 404 };
  }

  /**
   * /api/cloud/sync in `on` (J33): the head fields serialized compactly, then `"documentaries":` and the cached compact
   * list string, last. Byte-stable between polls while nothing changes.
   */
  cloudSyncBody(head: Record<string, unknown>): string {
    const store = this.storeIfOn();
    const list = store ? store.listJson() : JSON.stringify(this.readClones());
    const { documentaries: _ignored, ...rest } = head || {};
    const h = JSON.stringify(rest);
    return h === '{}' ? `{"documentaries":${list}}` : `${h.slice(0, -1)},"documentaries":${list}}`;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // writes (§3, §5)
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * writeDocumentaries in `on` (§3, D1). Returns the stored list (full fresh clones with the new revs, D2), or null
   * when a doc the caller wrote was not saved (paused, a failed append, an unavailable doc): its values are then in
   * not-saved/.
   */
  write(list: any[], opts: { skipCloudPush?: boolean; ctx?: WriteCtx } = {}): any[] | null {
    const store = this.storeIfOn();
    if (!store) {
      this.log('[DocStore] write() sin el almacén encendido: no se guardó nada');
      return null;
    }
    if (!Array.isArray(list)) return null;
    this.counters.writes++;
    const ctx: WriteCtx = opts.ctx ?? this.defaultCtx();

    // 1. Pause (J2, J4, J10): the store keeps each changed doc in not-saved. Degraded never short-circuits.
    this.applyWritesFlag({ mainCopies: 'write' });
    if (store.writesPaused) {
      store.commitLegacyList(
        list.filter((d) => !this.deps.docTombstones.has(d?.id)),
        ctx
      );
      return null;
    }

    this.writeDepth++;
    try {
      // GitHub merges never write an unavailable doc (main's copy or its last good bytes are pushed instead, J6).
      const input = ctx.githubMerge ? this.dropUnavailableForGitHub(store, list) : list;
      // 2-3. The guard chain against one snapshot (built on the first guardDiskDocs() of this write).
      const guarded = this.runGuardChain(input);
      if (!Array.isArray(guarded)) return null;
      // 4. Canonicalizers on incoming values only (R39, R40).
      const incoming = guarded.map((doc) => this.canonicalized(store, doc));
      // 5. Commit (the agent half of §2.10 is logged first).
      this.agentEcho(store, incoming, ctx);
      const echoPlan = this.staleEchoPlan(store, ctx);
      // P2.3: with a flag of this sender in enforce, the check runs before the commit and keeps the current values
      // at the paths it drops (design/p2.3-design.md §2); otherwise after the commit, on the changed docs, as in P2.1
      const enforceFlags = echoPlan ? this.echoEnforcing(echoPlan) : null;
      const early = echoPlan && enforceFlags ? this.staleEchoJudge(store, echoPlan, incoming, null) : null;
      const toCommit = echoPlan && enforceFlags && early ? this.staleEchoEnforce(echoPlan, enforceFlags, early, incoming) : incoming;
      const res = store.commitLegacyList(toCommit, ctx);
      const judged = early ?? (echoPlan ? this.staleEchoJudge(store, echoPlan, incoming, res.changed) : null);
      if (echoPlan && judged?.length) this.staleEchoRecord(echoPlan, judged, res.changed);
      const committed = res.changed.length + res.created.length;
      if (committed) {
        this.counters.commits++;
        this.counters.changedDocs += committed;
        // 7. Push only when something changed (J31).
        if (!opts.skipCloudPush) this.deps.scheduleGitHubPush();
        // 8. Automatic backups: decided now, written off the event loop (J29).
        void this.deps.docBackups.beforeWriteLazy(
          () => store.projectionText(),
          () => this.tombstonesText()
        );
      }
      // 6. Outcome (J6): an unavailable doc written by any caller but the GitHub merges, or a failed changed doc.
      if (res.failed.length || (!ctx.githubMerge && res.unavailable.length)) return null;
      return store.readClones();
    } finally {
      this.writeDepth--;
      if (this.writeDepth === 0) this.snapshot = null;
    }
  }

  private dropUnavailableForGitHub(store: DocStore, list: any[]): any[] {
    const out: any[] = [];
    for (const d of list) {
      const id = d?.id;
      if (typeof id === 'string' && store.isUnavailable(id)) {
        if (!this.githubSkippedUnavailable.has(id)) {
          this.githubSkippedUnavailable.add(id);
          this.log(`[DocStore] ${id} no está disponible: la fusión con GitHub lo deja fuera (se publica su última copia buena o la de GitHub)`);
        }
        continue;
      }
      out.push(d);
    }
    // An episode ends when the doc is available again.
    for (const id of [...this.githubSkippedUnavailable]) if (!store.isUnavailable(id)) this.githubSkippedUnavailable.delete(id);
    return out;
  }

  /** A shallow copy (BASE kept) canonicalized against what the writer read (or the stored doc). */
  private canonicalized(store: DocStore, doc: any): any {
    if (!isPlainObject(doc) || typeof doc.id !== 'string' || !doc.id) return doc;
    const base = ((doc as any)[BASE] as Readonly<Doc> | undefined) ?? store.peek(doc.id);
    const copy = { ...doc };
    try {
      this.deps.canonicalizeIncoming(copy, base);
    } catch (err) {
      this.log(`[DocStore] no se pudo normalizar la cabecera de ${doc.id}: ${errMsg(err)}`);
    }
    return copy;
  }

  /**
   * P2.1 (design §1): which senders this write is checked for, and the docs as they stood before it. Taken before the
   * commit by reference only (no copy); the check itself runs after the commit, on the docs that changed. GitHub
   * merges are checked from L2, with the remote copies in the context.
   */
  private staleEchoPlan(store: DocStore, ctx: WriteCtx): StaleEchoPlan | null {
    try {
      if (ctx.githubMerge) {
        // L2: the pull and push merges pass the remote copies; other GitHub-origin writes (main's kept copies) do not
        if (!ctx.github?.size) return null;
        if (echoMode(this.flagsReader.read(), 'staleEchoPages') === 'off') return null;
        const before = new Map<string, { rev: number; doc: Readonly<Doc> }>();
        for (const id of ctx.github.keys()) {
          const cur = store.getDoc(id);
          if (cur) before.set(id, { rev: cur.rev, doc: cur.doc });
        }
        return {
          sender: 'github-pages',
          github: ctx.github,
          origin: ctx.origin,
          before,
          firstBootSeq: Number(store.getMeta()?.firstBootSeq) || 0,
        };
      }
      const kind = ctx.origin?.kind;
      if (kind !== 'tab' && kind !== 'agent') return null;
      if (echoMode(this.flagsReader.read(), 'staleEcho') === 'off') return null;
      const reqCtx = this.deps.currentCtx();
      const put = reqCtx?.putInfo && AGENT_PUT_ROUTE.test(ctx.origin?.route || '') ? reqCtx.putInfo : undefined;
      // 12/18/2026: only a PUT of the doc carries a copy the sender held. Any other route a tab or agent calls
      // (purge-discarded-clip, archive-images/use, …) computes its change on the stored doc, like the server's own
      // writers, which are not checked (P2.1 §1): judged as a rev-less full copy it was all «fill-only», and
      // staleEcho in enforce would have dropped a clip's own discard.
      if (!put) return null;
      const before = new Map<string, { rev: number; doc: Readonly<Doc> }>();
      if (put?.docId) {
        const cur = store.getDoc(put.docId);
        if (cur) before.set(put.docId, { rev: cur.rev, doc: cur.doc });
      } else {
        for (const d of store.peekAll()) {
          const id = (d as any)?.id;
          const cur = typeof id === 'string' ? store.getDoc(id) : null;
          if (cur) before.set(id, { rev: cur.rev, doc: cur.doc });
        }
      }
      const normalizerId = normalizerIdOfClientBuild(reqCtx?.clientBuild);
      return {
        sender: kind as EchoSender,
        put,
        stamp: reqCtx?.stamp,
        origin: ctx.origin,
        deviceKey: reqCtx?.deviceKey,
        ...(reqCtx?.runtime ? { runtime: reqCtx.runtime } : {}),
        ...(normalizerId ? { normalizerId } : {}),
        before,
        firstBootSeq: Number(store.getMeta()?.firstBootSeq) || 0,
      };
    } catch (err) {
      this.counters.staleEcho.errors++;
      this.log(`[DocStore] filtro de copias viejas (preparación): ${errMsg(err)}`);
      return null;
    }
  }

  /**
   * P2.1/P2.3: which docs of a write the filter judges. After the commit (no governing flag in enforce): the changed
   * docs, as in P2.1. Before the commit (enforce): the PUT's doc, the GitHub copies' docs, or every doc of the write,
   * each only when its incoming copy differs from the stored one.
   */
  private staleEchoJudge(
    store: DocStore,
    plan: StaleEchoPlan,
    incoming: any[],
    changed: ReadonlyArray<{ docId: string }> | null
  ): EchoJudged[] {
    const c = this.counters.staleEcho;
    let ids: string[];
    if (changed) ids = changed.map((x) => x.docId);
    else if (plan.put?.docId) ids = [plan.put.docId];
    else if (plan.github) ids = [...plan.github.keys()];
    else ids = incoming.map((d) => d?.id).filter((id): id is string => typeof id === 'string');
    if (!ids.length) return [];
    if (!store.index.ready) {
      c.skipped += ids.length;
      return [];
    }
    const out: EchoJudged[] = [];
    for (const docId of ids) {
      const pre = plan.before.get(docId);
      if (!pre) continue;
      if (plan.put?.docId && plan.put.docId !== docId) continue;
      const doc = incoming.find((d) => d?.id === docId);
      if (!doc) continue;
      const gh = plan.github?.get(docId);
      if (plan.github && !gh) continue;
      if (!changed && sameDoc(pre.doc, stripForStore(doc))) continue;
      const t0 = performance.now();
      try {
        const valueAt = (p: Path, rev: number) => getLeafValue(store.docAtRev(docId, rev, { paths: [p] }).doc as any, p);
        const result = checkStaleEcho({
          docId,
          current: pre.doc,
          incoming: doc,
          currentRev: pre.rev,
          firstBootSeq: plan.firstBootSeq,
          sender: plan.sender,
          rev: gh ? gh.rev : plan.put?.bodyRev,
          bodyUpdatedAt: gh ? undefined : plan.put?.bodyUpdatedAt,
          patchKeys: gh ? undefined : plan.put?.patchKeys,
          hasPutInfo: !!plan.put,
          stamp: gh ? gh.stamp : plan.stamp,
          ...(gh ? { remote: gh.remote } : {}),
          index: store.index,
          valueAt,
          ...(plan.normalizerId
            ? {
                normalizerId: plan.normalizerId,
                serverNormalizerId: this.serverNormalizerId(),
                normalizedValueAt: (p: Path, rev: number) =>
                  this.normalizedValueAt(store, docId, rev, p, gh ? { localOrigin: false, https: true } : plan.runtime),
              }
            : {}),
          nowMs: this.now(),
        });
        // sync.serverOwned: the server-owned and remote-order verdicts follow their own flag (L3)
        if (echoMode(this.flagsReader.read(), 'serverOwned') === 'off') {
          result.decisions = result.decisions.filter((d) => !SERVER_OWNED_REASONS.has(d.reason));
        }
        // §10 item 6: an unstamped GitHub copy's rev is only the rev its page loaded; K at its updatedAt is measured too
        let alt: FilterLogLine['alt'];
        if (gh && (result.kSource === 'remoteRev-unstamped' || result.kSource === 'no-remote-rev')) {
          const at = kAtUpdatedAt(store.index, docId, gh.remote.updatedAt, pre.rev);
          if (at && at.k <= pre.rev) {
            const r2 = checkStaleEcho({
              docId,
              current: pre.doc,
              incoming: doc,
              currentRev: pre.rev,
              firstBootSeq: plan.firstBootSeq,
              sender: plan.sender,
              rev: at.k,
              hasPutInfo: false,
              remote: gh.remote,
              index: store.index,
              valueAt,
            });
            alt = { k: at.k, kSource: at.source, counts: reasonCounts(r2) };
            c.github.altDrops += r2.decisions.filter((d) => DROP_REASONS.has(d.reason)).length;
          }
        }
        out.push({ docId, pre, doc, gh, result, alt, ms: performance.now() - t0, enforced: [], enforcedIds: [] });
      } catch (err) {
        c.errors++;
        this.log(`[DocStore] filtro de copias viejas en ${docId}: ${errMsg(err)}`);
      }
    }
    return out;
  }

  /**
   * P2.3: the flags of this write when a flag that governs this sender's decisions is in enforce (the check then runs
   * before the commit), else null. One read per write: the same snapshot decides what is enforced.
   */
  private echoEnforcing(plan: StaleEchoPlan): SyncFlags | null {
    const flags = this.flagsReader.read();
    const own = plan.sender === 'github-pages' ? 'staleEchoPages' : 'staleEcho';
    return echoMode(flags, own) === 'enforce' || echoMode(flags, 'serverOwned') === 'enforce' ? flags : null;
  }

  /**
   * P2.3: the write's list with the current value kept at every enforced path (design §2). Returns the same array when
   * nothing is enforced.
   */
  private staleEchoEnforce(plan: StaleEchoPlan, flags: SyncFlags, judged: EchoJudged[], incoming: any[]): any[] {
    const modeOf = (f: DecisionFlag) => echoMode(flags, f);
    const sender = this.echoSender(plan);
    let out = incoming;
    for (const j of judged) {
      try {
        const wanted = j.result.decisions.filter((d) => isEnforced(d, plan.sender, modeOf));
        if (!wanted.length) continue;
        // The dropped values go to the conflict store first: a value that could not be kept is not dropped
        j.enforcedIds = this.keepConflicts(j.docId, j.pre, j.doc, j.result, wanted, sender, 'enforce');
        const enforced = wanted.slice(0, j.enforcedIds.length);
        if (!enforced.length) continue;
        const r = keepCurrentAt(j.pre.doc as any, j.doc, enforced.map((d) => d.path));
        if (r.skipped) {
          // A kept change that no longer applies without the dropped ones: the write goes in as it came (log only)
          this.log(`[DocStore] filtro: ${r.skipped} cambio(s) no se pudieron rehacer en ${j.docId}; se aplica la escritura entera`);
          this.counters.staleEcho.errors++;
          continue;
        }
        j.enforced = enforced;
        if (out === incoming) out = incoming.slice();
        const i = out.findIndex((d) => d?.id === j.docId);
        if (i >= 0) out[i] = r.doc;
      } catch (err) {
        j.enforced = [];
        this.counters.staleEcho.errors++;
        this.log(`[DocStore] filtro (enforce) en ${j.docId}: ${errMsg(err)}; se aplica la escritura entera`);
      }
    }
    return out;
  }

  /**
   * P2.1/P2.3: the decisions of each judged doc go to filter-log/, and each drop with its values to the conflict store
   * (applied in log mode, `applied: false` when enforced). A doc whose changes were all dropped is recorded although the
   * commit did not change it.
   */
  private staleEchoRecord(plan: StaleEchoPlan, judged: EchoJudged[], changed: ReadonlyArray<{ docId: string }>) {
    const c = this.counters.staleEcho;
    const changedIds = new Set(changed.map((x) => x.docId));
    const warned: string[] = [];
    const warnedIds: string[] = [];
    for (const j of judged) {
      if (!changedIds.has(j.docId) && !j.enforced.length) continue;
      const { docId, pre, doc, gh, result, alt, ms } = j;
      try {
        c.checked++;
        c.lastMs = Math.round(ms * 10) / 10;
        if (ms > c.maxMs) c.maxMs = c.lastMs;
        c.bySender[plan.sender] = (c.bySender[plan.sender] || 0) + 1;
        if (plan.sender === 'agent' && /^(first-boot|updatedAt|updatedAt-time)$/.test(result.kSource)) {
          const actor = plan.origin?.actor || 'agent';
          if (actor in c.revLessAgents || Object.keys(c.revLessAgents).length < 50) c.revLessAgents[actor] = (c.revLessAgents[actor] || 0) + 1;
        }
        const crossDoc = gh ? undefined : this.deps.currentCtx()?.crossDoc;
        if (crossDoc?.length) {
          for (const k of crossDoc) if (k in c.crossDoc || Object.keys(c.crossDoc).length < 50) c.crossDoc[k] = (c.crossDoc[k] || 0) + 1;
        }
        const altCount = alt ? Object.values(alt.counts).reduce((a, n) => a + (n || 0), 0) : 0;
        if (!result.decisions.length && !altCount) continue;
        for (const d of result.decisions) c.byReason[d.reason] = (c.byReason[d.reason] || 0) + 1;
        c.enforced += j.enforced.length;
        const sender = this.echoSender(plan);
        const enforcedKeys = new Set(j.enforced.map((d) => pathKey(d.path)));
        const logged = result.decisions.filter((d) => DROP_REASONS.has(d.reason) && !enforcedKeys.has(pathKey(d.path)));
        const keptIds = this.keepConflicts(docId, pre, doc, result, logged, sender, 'log');
        const kept = { n: keptIds.length + (j.enforced.length ? j.enforcedIds.length : 0) };
        const ok = appendFilterLog(
          this.storeDir,
          filterLogLine({
            at: this.now(),
            docId,
            curRev: pre.rev,
            mode: enforcedKeys.size ? 'enforce' : 'log',
            sender,
            result,
            ms,
            alt,
            kept: kept.n,
            ...(enforcedKeys.size ? { enforced: enforcedKeys } : {}),
          })
        );
        if (ok) c.logged++;
        if (j.enforced.length && plan.sender !== 'github-pages') {
          for (const d of j.enforced) warned.push(pathLabel(d.path));
          warnedIds.push(...j.enforcedIds.slice(0, j.enforced.length));
        }
      } catch (err) {
        c.errors++;
        this.log(`[DocStore] filtro de copias viejas en ${docId}: ${errMsg(err)}`);
      }
    }
    if (warned.length) {
      const reqCtx = this.deps.currentCtx();
      if (reqCtx) {
        reqCtx.staleEchoWarning = {
          staleEchoDropped: warned,
          ...(warnedIds.length ? { conflictIds: warnedIds } : {}),
          hint: STALE_ECHO_ENFORCED_HINT,
          mode: 'enforce',
        };
      }
    }
  }

  /** L3: the server's normalizer id (once per process; 'unknown' matches no body). */
  private serverNormalizerId(): string {
    if (this.serverNormalizerIdValue === null) {
      try {
        this.serverNormalizerIdValue = this.deps.normalizerId ? this.deps.normalizerId() : computeNormalizerId(this.deps.checkoutRoot);
      } catch {
        this.serverNormalizerIdValue = 'unknown';
      }
    }
    return this.serverNormalizerIdValue;
  }

  /**
   * L3, the normalized echo: the value at `p` of the client normalizer applied (on a deep clone, with the sender's
   * runtime) to the doc as of `rev`. A small LRU keeps the normalized docs; a path the journal cannot rebuild exactly
   * is 'not-exact'; a rev beyond the journal or a history too long to replay is null (unknown).
   */
  private normalizedValueAt(
    store: DocStore,
    docId: string,
    rev: number,
    p: Path,
    runtime: NormalizeRuntime | undefined
  ): { value: unknown } | 'not-exact' | null {
    const rt = runtime ?? { localOrigin: true, https: false };
    const key = `${docId}@${rev}@${rt.localOrigin ? 1 : 0}${rt.https ? 1 : 0}`;
    let entry = this.normalizedCache.get(key);
    if (entry === undefined) {
      try {
        const at = store.docAtRev(docId, rev, { budget: { maxLines: 5000, maxBlobBytes: 64 * 1024 * 1024 } });
        if (!at.doc || at.beyondHorizon) entry = null;
        else {
          const clone = JSON.parse(JSON.stringify(at.doc));
          entry = { doc: normalizeDocumentaryVoiceoverAudio(clone, { runtime: rt }), exact: at.exact, inexact: at.inexactPaths };
        }
      } catch {
        entry = null;
      }
      this.normalizedCache.set(key, entry);
      if (this.normalizedCache.size > 16) this.normalizedCache.delete(this.normalizedCache.keys().next().value as string);
    } else {
      // LRU: most recent last
      this.normalizedCache.delete(key);
      this.normalizedCache.set(key, entry);
    }
    if (!entry) return null;
    if (!entry.exact && entry.inexact.some((ip) => pathsOverlap(ip, p))) return 'not-exact';
    return { value: getLeafValue(entry.doc as any, p) };
  }

  /** L2: each would-drop of one write, with the value it carried and the value that would have been kept. */
  /**
   * Drop decisions to the conflict store with their values: `log` (applied) after the commit, `enforce` (applied: false)
   * before it. Returns the ids actually written, in order (the per-write and per-day caps may write fewer).
   */
  private keepConflicts(
    docId: string,
    pre: { rev: number; doc: Readonly<Doc> },
    doc: any,
    result: EchoResult,
    drops: ReadonlyArray<EchoDecision>,
    sender: ConflictEntry['sender'],
    mode: 'log' | 'enforce'
  ): string[] {
    if (!drops.length) return [];
    const at = this.now();
    const entries = drops.map((d) =>
      conflictEntry({
        atMs: at,
        docId,
        p: d.path,
        reason: d.reason,
        mode,
        ...(mode === 'enforce' ? { applied: false } : {}),
        sender,
        curRev: pre.rev,
        k: result.k,
        kSource: result.kSource,
        ...(d.matchedRev !== undefined ? { matchedRev: d.matchedRev } : {}),
        ...(d.matchedOriginKey !== undefined ? { matchedOriginKey: d.matchedOriginKey } : {}),
        value: getLeafValue(doc, d.path),
        kept: getLeafValue(pre.doc as any, d.path),
      })
    );
    const n = appendConflicts(this.storeDir, entries, at);
    this.counters.staleEcho.kept += n;
    return entries.slice(0, n).map((e) => e.id);
  }

  private echoSender(plan: StaleEchoPlan): ConflictEntry['sender'] {
    return {
      kind: plan.sender,
      ...(plan.origin?.actor ? { actor: plan.origin.actor } : {}),
      ...(plan.deviceKey ? { deviceKey: plan.deviceKey } : {}),
      ...(plan.origin?.route ? { route: plan.origin.route } : {}),
      ...(plan.origin?.commit ? { commit: plan.origin.commit } : {}),
    };
  }

  /** §16: an agent PUT's would-drops are logged and returned in the reply's _warning; nothing is dropped. */
  private agentEcho(store: DocStore, incoming: any[], ctx: WriteCtx) {
    const origin = ctx.origin;
    if (origin?.kind !== 'agent' || !AGENT_PUT_ROUTE.test(origin.route || '')) return;
    const reqCtx = this.deps.currentCtx();
    const put = reqCtx?.putInfo;
    if (!put?.docId) return;
    const doc = incoming.find((d) => d?.id === put.docId);
    const cur = store.getDoc(put.docId);
    if (!doc || !cur) return;
    if (!store.index.ready) {
      this.counters.agentEchoSkipped++;
      return;
    }
    try {
      const r = checkAgentEcho({
        current: cur.doc,
        incoming: doc,
        currentRev: cur.rev,
        firstBootSeq: Number(store.getMeta()?.firstBootSeq) || 0,
        put,
        index: store.index,
      });
      const labels = r.wouldDrop.map((p) => pathLabel(p));
      appendAgentEchoLog(this.storeDir, {
        at: this.now(),
        docId: put.docId,
        route: origin.route || '',
        ...(origin.actor ? { actor: origin.actor } : {}),
        k: r.k,
        kSource: r.kSource,
        wouldDrop: labels,
      });
      this.counters.agentEchoLogged++;
      if (labels.length && reqCtx) reqCtx.staleEchoWarning = { staleEchoDropped: labels, hint: AGENT_ECHO_HINT, mode: 'log' };
    } catch (err) {
      this.log(`[DocStore] registro de agente: ${errMsg(err)}`);
    }
  }

  /**
   * The guard chain (§5) in today's order, in every mode, with per-guard rewrite telemetry (J35): a doc counts as
   * rewritten by a guard only for the top-level keys whose JSON changed (a new object with the same content is not).
   */
  runGuardChain(list: any[]): any[] {
    if (!Array.isArray(list)) return list;
    let cur = list;
    for (const step of this.deps.guardSteps) {
      const next = step.run(cur);
      this.noteGuardRewrites(step.name, cur, next);
      cur = next;
    }
    return cur;
  }

  private noteGuardRewrites(name: string, before: any[], after: any[]) {
    try {
      if (before === after || !Array.isArray(after) || !Array.isArray(before)) return;
      let byId: Map<string, any> | null = null;
      for (let i = 0; i < after.length; i++) {
        const out = after[i];
        if (!isPlainObject(out) || typeof out.id !== 'string') continue;
        let inp = before[i];
        if (inp === out) continue;
        if (!isPlainObject(inp) || inp.id !== out.id) {
          byId ??= new Map(before.filter((d) => isPlainObject(d) && typeof d.id === 'string').map((d) => [d.id as string, d]));
          inp = byId.get(out.id);
        }
        if (!isPlainObject(inp) || inp === out) continue;
        const keys = changedTopKeys(inp, out);
        if (!keys.length) continue;
        this.counters.guardRewrites[name] = (this.counters.guardRewrites[name] || 0) + 1;
        this.log(`[GuardRewrite] ${name} ${out.id} ${keys.join(',')}`);
      }
    } catch {}
  }

  /**
   * Each guard's disk read (§5). In `on`: the write's snapshot (clones of every doc the projection shows, unavailable
   * docs' last good bytes included), shared by the guards of one write. Elsewhere: today's fresh parse of DOCS_FILE
   * ([] when missing; a parse error throws into the guard's own try/catch).
   */
  guardDiskDocs(): any[] {
    const store = this.storeIfOn();
    if (store) {
      if (this.writeDepth > 0) return (this.snapshot ??= this.buildSnapshot(store));
      return this.buildSnapshot(store);
    }
    const file = this.docsFile;
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  private buildSnapshot(store: DocStore): any[] {
    const out: any[] = store.readClones();
    for (const d of store.unavailableLastGoodDocs()) out.push(JSON.parse(JSON.stringify(d)));
    return out;
  }

  /** J10: in `on`, not paused and not degraded; elsewhere, today's guard check (never in read-only). */
  writesAccepted(): boolean {
    const store = this.storeIfOn();
    if (store) {
      this.applyWritesFlag();
      return !store.writesPaused && !store.degraded;
    }
    return !this.readOnlyReason && this.legacyGuard().canWrite();
  }

  /** J2, J4: in `on`, only the pause refuses up front (degraded is attempted, full disk answers per §3.1). */
  docsCanWrite(): boolean {
    const store = this.storeIfOn();
    if (store) {
      this.applyWritesFlag();
      return !store.writesPaused;
    }
    return !this.readOnlyReason && this.legacyGuard().canWrite();
  }

  /** §3.1: a full disk with no ballast left, after the attempt (legacy rows: an ENOSPC on not-saved in the last 60 s). */
  fullDiskNoBallast(): boolean {
    const store = this.storeIfOn();
    if (store) return store.fullDiskNoBallast;
    return this.lastNotSavedEnospcAt > 0 && this.now() - this.lastNotSavedEnospcAt < MINUTE_MS;
  }

  legacyWriteRefusal(): { reason: 'store-unreadable' | 'legacy-base-missing' } | null {
    return this.readOnlyReason ? { reason: this.readOnlyReason } : null;
  }

  /**
   * §5(c): after a legacy write in `off`/`fallback`, marks meta.json; never throws. A meta.json that lost its legacy
   * base since this process recorded it (F01) switches the process to read-only like a base never recorded (J3).
   */
  noteLegacyWrite(): void {
    try {
      if (this.outcomeValue !== 'off' && this.outcomeValue !== 'fallback') return;
      if (this.readOnlyReason) return;
      if (!this.legacyBaseOk) {
        this.legacyBaseMissing();
        return;
      }
      this.api.markLegacyWrite(this.storeDir, this.now());
    } catch (err) {
      this.log(`[DocStore] no se pudo marcar la escritura del modo antiguo: ${errMsg(err)}`);
      if (err instanceof LegacyBaseMissingError || (err as any)?.name === 'LegacyBaseMissingError') {
        this.legacyBaseOk = false;
        this.legacyBaseMissing();
      }
    }
  }

  /** No legacy write is accepted without a recorded legacy base (J3): alert once, then read-only. */
  private legacyBaseMissing() {
    if (!this.legacyBaseAlerted) {
      this.legacyBaseAlerted = true;
      this.ownerAlert('legacy-base-missing', 'el modo antiguo no tiene base registrada: solo lectura');
    }
    this.readOnlyReason = 'legacy-base-missing';
  }

  /** The tracked file and its docs/data mirror are written locally only in the tracked-file rows (§1, R50). */
  legacyWritesTrackedFiles(): boolean {
    return LEGACY_FILE_OUTCOMES.has(this.outcomeValue);
  }

  /** appendNotSaved + the shared ring (a failed append keeps the body in the ring, J2). */
  recordNotSaved(entry: NotSavedAppend): NotSavedWrite {
    const w = this.appendNotSavedOnly(entry);
    const ringEntry: NotSavedRingEntry = {
      at: this.now(),
      reason: entry.reason,
      ...(entry.docId ? { docId: entry.docId } : {}),
      ...(entry.route ? { route: entry.route } : {}),
      bytes: w.bytes,
      file: w.file,
    };
    if (!w.ok) {
      try {
        ringEntry.body = JSON.stringify(entry.body ?? entry.changed ?? null);
      } catch {}
    }
    try {
      this.ring.push(ringEntry);
    } catch {}
    return w;
  }

  private appendNotSavedOnly(entry: NotSavedAppend): NotSavedWrite {
    this.counters.notSaved++;
    let w: NotSavedWrite;
    try {
      w = this.api.appendNotSaved(entry, this.deps.storeRoot) ?? OK_WRITE;
    } catch (err) {
      w = { ok: false, file: null, offset: 0, bytes: 0, bodyOmitted: false, error: errMsg(err) };
    }
    if (!w.ok && /ENOSPC|EDQUOT|EFBIG|no space/i.test(String(w.error || ''))) this.lastNotSavedEnospcAt = this.now();
    return w;
  }

  /** StoreOptions.notSaved: the store pushes its own ring entry with the returned result (J2, J16). */
  private storeNotSaved(e: NotSavedEntry): NotSavedWrite {
    const reqCtx = this.deps.currentCtx();
    const route = e.route ?? e.origin?.route ?? (reqCtx?.route ? `${reqCtx.method || ''} ${reqCtx.route}`.trim() : undefined);
    const put = reqCtx?.putInfo;
    const patchKeys = e.patchKeys ?? (put && put.docId === e.docId ? put.patchKeys : undefined);
    if (e.error) this.log(`[DocStore] no guardado (${e.reason}${e.docId ? `, ${e.docId}` : ''}): ${e.error}`);
    return this.appendNotSavedOnly({
      reason: e.reason,
      ...(route ? { route } : {}),
      ...(e.docId ? { docId: e.docId } : {}),
      ...(e.changed ? { changed: e.changed } : e.value !== undefined ? { body: e.value } : {}),
      ...(patchKeys?.length ? { patchKeys } : {}),
    });
  }

  /** The tombstones file as it is on disk (small; checked so a backup never embeds a torn text). */
  private tombstonesText(): string | null {
    try {
      const text = fs.readFileSync(path.join(this.storeDir, 'tombstones.json'), 'utf8');
      JSON.parse(text);
      return text;
    } catch {}
    try {
      return this.deps.docTombstones.toPublicJson();
    } catch {
      return null;
    }
  }

  /**
   * sync.storeWrites → store.setWritesPaused, one stat per call (§12); the unpause journals pending deletes (§9.14).
   * While writes are accepted, a kept copy of main still to merge is merged first (G02, retryMainCopies): `mainCopies`
   * 'write' from a write about to commit (also while degraded, which that write attempts too, so it never lands before
   * main's copy), 'idle' (default: the gates, the minute checks) only while the store is not degraded (a degraded retry
   * would add one not-saved entry per call), 'never' from a read (status: no write inside a GET).
   */
  applyWritesFlag(opts: { mainCopies?: 'write' | 'idle' | 'never' } = {}): void {
    let flags: SyncFlags;
    try {
      flags = this.flagsReader.read();
    } catch {
      return;
    }
    if (this.booted) {
      const explicit = flags.explicitDocStore ? flags.docStore : null;
      if (explicit !== this.bootExplicitDocStore && explicit !== this.lastLoggedDocStoreChange) {
        this.lastLoggedDocStoreChange = explicit;
        this.log('[DocStore] sync.docStore cambió: hace falta reiniciar');
      }
    }
    const store = this.storeIfOn();
    if (!store) return;
    const paused = flags.storeWrites === 'paused';
    if (paused !== !!store.writesPaused) {
      store.setWritesPaused(paused);
      this.log(paused ? '[DocStore] escrituras en pausa (sync.storeWrites = paused)' : '[DocStore] escrituras reanudadas');
      // A push that ran while paused was refused (its merge write could not be stored) and left its marker: it goes up
      // now, not at the next write or boot (a timer, never a write inside this call)
      if (!paused && this.github.pendingSince() !== null) this.deps.scheduleGitHubPush();
    }
    // G02: main's kept copy of a doc that is back but could not be merged yet (paused at its boot, a refused write) goes
    // in before the write, push or route that read the flag: the first write after an unpause starts from it
    const retry = opts.mainCopies ?? 'idle';
    if (this.mainCopiesDue && !store.writesPaused && retry !== 'never' && (retry === 'write' || !store.degraded)) {
      this.retryMainCopies();
    }
  }

  syncFlags(): SyncFlags {
    return this.flagsReader.read();
  }

  /** P5 client shadow (dry run): the leaf index changes of one path; none while the store is off or still indexing. */
  leafEntries(docId: string, p: Path): ReadonlyArray<LeafIndexEntry> {
    const store = this.storeIfOn();
    if (!store || !store.index.ready) return [];
    return this.safe(() => store.index.entries(docId, p), [] as LeafIndexEntry[]);
  }

  /** sync.githubPush, boot only (§12): absent → the default (main checkout yes, worktree no); test mode needs the fake. */
  githubPushEnabled(): boolean {
    const configured = this.bootFlags?.githubPush;
    if (this.deps.testMode) return this.deps.githubPushDefault && configured !== false;
    return configured ?? this.deps.githubPushDefault;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // delete, undelete, tombstones (§6)
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * DELETE in `on` never refuses (I4, J13): the tombstone hides the doc at once whatever the store state; the journal
   * line follows when writes are accepted. 500 only when even the tombstone cannot be written.
   */
  deleteDoc(id: string, opts: { by?: string; title?: string; ctx?: WriteCtx } = {}): { httpStatus: 200 | 400 | 500; body: Record<string, unknown> } {
    const store = this.storeIfOn();
    if (!store) return { httpStatus: 500, body: { error: 'El almacén no está encendido.' } };
    const tombs = this.deps.docTombstones;
    const hadTombstone = tombs.has(id);
    const ctx = opts.ctx ?? this.defaultCtx();
    const by = opts.by || ctx.origin.kind;
    try {
      const r = store.deleteDoc(id, { ...ctx, by, ...(opts.title ? { title: opts.title } : {}) });
      if (r.status === 'invalid-id') return { httpStatus: 400, body: { error: 'Id de documental inválido.' } };
      if (r.status === 'not-found' && !tombs.has(id)) {
        // Not held by the store (a Pages-only id, or an unavailable doc whose last good bytes are kept): today's tombstone.
        const content = store.unavailableLastGood(id)?.doc;
        if (!tombs.add({ id, title: opts.title || '', by }, content)) return { httpStatus: 400, body: { error: 'Id de documental inválido.' } };
      }
      if (r.status === 'journal-pending') this.log(`[DocStore] ${id}: borrado registrado; el diario lo anota en cuanto se pueda escribir`);
    } catch (err) {
      if (!tombs.has(id)) {
        if (isEnospc(err)) return { httpStatus: 500, body: { error: 'disco lleno' } };
        return { httpStatus: 500, body: { error: `No se pudo borrar: ${errMsg(err)}` } };
      }
      // The tombstone is recorded: the doc is deleted everywhere; its journal line comes later (§9.14).
      this.log(`[DocStore] ${id}: borrado registrado; el diario lo anota más tarde (${errMsg(err)})`);
    }
    if (!hadTombstone && tombs.has(id)) {
      const title = opts.title || '';
      this.log(`[DocTombstones] ${id} («${title}») deleted (${by}); its content is kept in deleted/.`);
      // Publishes doc-tombstones.json, as today's DELETE does through its list write (J9).
      try {
        this.deps.scheduleGitHubPush();
      } catch {}
    }
    return { httpStatus: 200, body: { success: true, ...tombs.forAnswers() } };
  }

  /** Undelete in `on` (§6, J25): the store brings the doc back with a new rev; paused → 503, a full disk → 500. */
  undeleteDoc(id: string, ctx?: WriteCtx): { httpStatus: 200 | 404 | 500 | 503; body: Record<string, unknown> } {
    const store = this.storeIfOn();
    if (!store) return { httpStatus: 503, body: { ok: false, error: 'store-off', mensaje: 'El almacén no está encendido' } };
    const commitCtx = ctx ?? this.defaultCtx();
    const notSaved = () =>
      store.fullDiskNoBallast
        ? { httpStatus: 500 as const, body: { ok: false, error: 'disco lleno' } }
        : { httpStatus: 503 as const, body: { ok: false, error: 'No se pudo guardar; el documental sigue borrado y puede recuperarse otra vez.' } };
    this.applyWritesFlag({ mainCopies: 'write' });
    if (store.writesPaused) return { httpStatus: 503, body: { ok: false, error: 'escrituras en pausa' } };
    let result: OpsCommitResult;
    try {
      result = store.undeleteDoc(id, commitCtx);
    } catch (err) {
      if (store.writesPaused) return { httpStatus: 503, body: { ok: false, error: 'escrituras en pausa' } };
      this.log(`[DocStore] ${id}: no se pudo recuperar (${errMsg(err)})`);
      return notSaved();
    }
    if (result.status === 'not-saved') return notSaved();
    if (result.status === 'applied' || result.status === 'noop') {
      this.afterDirectCommit({ status: 'applied' }, commitCtx);
      const title = String(store.peek(id)?.title || '');
      this.log(`[DocTombstones] ${id} («${title}») undeleted.`);
      return {
        httpStatus: 200,
        body: { ok: true, restored: true, title, ...(result.rev ? { rev: result.rev } : {}), ...this.deps.docTombstones.forAnswers() },
      };
    }
    if (result.status === 'unknown' && this.deps.docTombstones.has(id)) {
      return { httpStatus: 404, body: { ok: false, error: 'No hay contenido guardado de ese documental para recuperarlo.' } };
    }
    return { httpStatus: 404, body: { ok: false, error: 'Ese documental no está borrado.' } };
  }

  /** The content kept in deleted/ for a tombstone ingested from GitHub: read before the tombstone hides the doc. */
  remoteTombstoneContent(id: string): unknown {
    const store = this.storeIfOn();
    if (store) return store.peek(id) ?? store.unavailableLastGood(id)?.doc;
    return this.peekAll().find((d: any) => d?.id === id);
  }

  /**
   * Journals the deletes of remote tombstones (pending while refused; journalPendingDeletes picks them up). Called
   * while paused too: the store then keeps each delete pending WITH its GitHub origin and commit (J23, F18), which
   * the unpause journals; skipping the call would leave the delete to the generic remote-tombstone origin.
   */
  recordRemoteTombstones(ids: string[], headCommit: string | null): void {
    const store = this.storeIfOn();
    if (!store || !ids?.length) return;
    const ctx = this.githubTombstoneCtx(headCommit);
    for (const id of ids) {
      try {
        store.recordRemoteDelete(id, ctx);
      } catch (err) {
        this.log(`[DocStore] ${id}: borrado de GitHub pendiente de anotar en el diario (${errMsg(err)})`);
      }
    }
  }

  /** J9: an applied store-direct commit schedules the GitHub push (never for GitHub ingestions). */
  afterDirectCommit(result: { status: string } | null | undefined, ctx: WriteCtx): void {
    if (!result || result.status !== 'applied') return;
    const kind = ctx?.origin?.kind;
    if (ctx?.githubMerge || kind === 'github-pages' || kind === 'github-pull') return;
    try {
      this.deps.scheduleGitHubPush();
    } catch (err) {
      this.log(`[DocStore] no se pudo programar la subida a GitHub: ${errMsg(err)}`);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GitHub (§7)
  // ---------------------------------------------------------------------------------------------------------------

  /** `remoteList` (P2.1 L2): the list the merge read, so the stale-echo check sees each doc's remote copy. */
  githubPullCtx(headCommit: string, remoteList?: unknown): WriteCtx {
    return this.githubCtx({ kind: 'github-pages', actor: 'server:github-pull', commit: headCommit }, remoteList);
  }

  githubPushMergeCtx(headCommit: string, remoteList?: unknown): WriteCtx {
    return this.githubCtx({ kind: 'github-pages', actor: 'server:github-push-merge', commit: headCommit }, remoteList);
  }

  /**
   * A GitHub merge's ctx. With the remote list: each doc's copy (for the check) and, when the copy carries a
   * trustworthy stamp `_k`, its lineage as that doc's commit origin, so a Pages lineage owns its earlier pushes (R5b).
   */
  private githubCtx(origin: Origin, remoteList?: unknown): WriteCtx {
    const ctx: WriteCtx = { origin, githubMerge: true };
    if (!Array.isArray(remoteList)) return ctx;
    const github: GithubCopies = new Map();
    for (const d of remoteList) {
      if (isPlainObject(d) && typeof d.id === 'string' && d.id) github.set(d.id, { remote: d, rev: d.rev, stamp: d._k });
    }
    ctx.github = github;
    ctx.originFor = (docId) => {
      const g = github.get(docId);
      return g ? githubCopyOrigin(origin, g.remote) : undefined;
    };
    return ctx;
  }

  /**
   * P2.1 L2: a GitHub head a pull or a push attempt read. Each data blob is counted once: the Mac's own pushes only in
   * memory (never as Pages pushes, §5.7); a foreign head gets one line in filter-log/github-<day>.jsonl with how many
   * of its docs carry a copy stamp, and a doc-level line for each deleted doc it still lists. A blob already pulled
   * before (meta.knownMainBlobs) is not counted again after a restart. Never throws.
   */
  noteGithubHead(args: { commit: string; blob: string | null | undefined; remoteList: unknown; actor: string }): void {
    try {
      const store = this.storeIfOn();
      const blob = args.blob || '';
      if (!store || !blob || !Array.isArray(args.remoteList) || !args.remoteList.length) return;
      if (this.githubHeadsSeen.has(blob)) return;
      if (this.githubHeadsSeen.size >= 500) this.githubHeadsSeen.clear();
      this.githubHeadsSeen.add(blob);
      const g = this.counters.staleEcho.github;
      if (this.isOwnPushBlob(blob)) {
        g.ownHeadsSkipped++;
        return;
      }
      if (this.isKnownMainBlob(blob)) return;
      if (echoMode(this.flagsReader.read(), 'staleEchoPages') === 'off') return;
      let stamped = 0;
      let unstamped = 0;
      const tombstoned: Array<{ id: string; doc: unknown }> = [];
      for (const d of args.remoteList) {
        if (!isPlainObject(d) || typeof d.id !== 'string' || !d.id) continue;
        if (parseStamp(d._k)) stamped++;
        else unstamped++;
        if (this.deps.docTombstones.has(d.id)) tombstoned.push({ id: d.id, doc: d });
      }
      g.foreignHeads++;
      g.foreignStamped += stamped;
      g.foreignUnstamped += unstamped;
      if (!stamped) g.unstampedHeads++;
      g.tombstonedDocs += tombstoned.length;
      const at = this.now();
      appendGithubHeadLog(this.storeDir, {
        v: 1,
        at: new Date(at).toISOString(),
        commit: args.commit,
        blob,
        actor: args.actor,
        docs: stamped + unstamped,
        stamped,
        unstamped,
        ...(tombstoned.length ? { tombstoned: tombstoned.map((t) => t.id) } : {}),
      });
      // §10 item 11: a deleted doc a copy brings back is a stale echo at the doc's own path (the tombstone keeps it
      // out already, P0; logged so the review sees which heads still carry it)
      const c = this.counters.staleEcho;
      for (const t of tombstoned) {
        const result: EchoResult = {
          k: null,
          kSource: 'no-remote-rev',
          fillOnly: false,
          aboveCurrent: false,
          checked: 1,
          decisions: [{ path: [], reason: 'membership-drop', valueHash: hashValue(t.doc) }],
        };
        c.byReason['membership-drop'] = (c.byReason['membership-drop'] || 0) + 1;
        const ok = appendFilterLog(
          this.storeDir,
          filterLogLine({
            at,
            docId: t.id,
            curRev: -1,
            mode: 'log',
            sender: { kind: 'github-pages', actor: args.actor, commit: args.commit },
            result,
            ms: 0,
          })
        );
        if (ok) c.logged++;
      }
    } catch (err) {
      this.counters.staleEcho.errors++;
      this.log(`[DocStore] registro de la copia de GitHub: ${errMsg(err)}`);
    }
  }

  /** GET /api/docs/diagnostics (P2.1 L2): the filter's flags, counters since boot and the last days' logs. */

  /**
   * P3 (§6.4 hard stops): a PUT from a non-browser that sends a whole doc (no `_patchKeys`) or no `rev`. Counted per
   * program; 'refuse' only while `sync.agentFullPut` is 'enforce' and the store is on (then the route answers 428
   * before writing). Browsers never come here.
   */
  agentFullPutVerdict(info: { docId: string; program: string; fullPut: boolean; noRev: boolean }): 'ok' | 'log' | 'refuse' {
    if (!info.fullPut && !info.noRev) return 'ok';
    const mode = this.safe(() => echoMode(this.flagsReader.read(), 'agentFullPut'), 'log' as const);
    if (mode === 'off') return 'ok';
    const kind = info.fullPut && info.noRev ? 'completo-sin-rev' : info.fullPut ? 'completo' : 'sin-rev';
    const key = `${String(info.program || 'desconocido').slice(0, 40)} ${kind}`;
    if (key in this.agentFullPutSeen || Object.keys(this.agentFullPutSeen).length < 50) {
      this.agentFullPutSeen[key] = (this.agentFullPutSeen[key] || 0) + 1;
    }
    if (mode === 'enforce' && this.storeOn) return 'refuse';
    this.log(`[agentFullPut] ${mode === 'enforce' ? 'rechazaría' : 'anotado'}: ${key} en ${info.docId}`);
    return 'log';
  }
  /** P4: 'legacy' (default), 'shadow' or 'canonical'; read per call like the other flags */
  githubMode(): GithubMode {
    const flags = this.safe(() => this.flagsReader.read(), null as SyncFlags | null);
    return githubModeOf(flags);
  }
  /** `sync.pushGapProductionSec` as the file has it now (undefined = not set); never throws. */
  pushGapProductionSec(): number | undefined {
    const flags = this.safe(() => this.flagsReader.read(), null as SyncFlags | null);
    return flags?.pushGapProductionSec;
  }
  /** P4 ingestion (§3 step 9): §2.10 for one doc of a GitHub Pages copy, sender github-pages. Throws while the
   *  store is not ready (ingest then runs without the filter; the three-way still guards every leaf). */
  githubEchoCheck(a: {
    docId: string; current: unknown; incoming: unknown; currentRev: number;
    rev?: unknown; stamp?: unknown; remote?: unknown; bodyUpdatedAt?: unknown;
  }): ReturnType<typeof checkStaleEcho> {
    const store = this.storeIfOn();
    if (!store || !store.index.ready) throw new Error('almacén no listo');
    const docId = a.docId;
    const valueAt = (p: Path, rev: number) => getLeafValue(store.docAtRev(docId, rev, { paths: [p] }).doc as any, p);
    return checkStaleEcho({
      docId, current: a.current, incoming: a.incoming, currentRev: a.currentRev,
      firstBootSeq: Number(store.getMeta()?.firstBootSeq) || 0,
      sender: 'github-pages', rev: a.rev, hasPutInfo: false, stamp: a.stamp,
      ...(a.remote !== undefined ? { remote: a.remote } : {}),
      index: store.index, valueAt,
    });
  }
  /** P4 ingestion: a GitHub Pages change that was not applied goes to the conflict store (`npm run docs -- conflicts`);
   *  a leaf conflict carries its values, so `reapply` can put it back while the field is still as it was. */
  recordGithubConflict(c: {
    at: string; docId: string; title?: string; reason: string; message: string; commit: string;
    p?: Path; value?: unknown; kept?: unknown; curRev?: number; k?: number | null;
  }): void {
    const atMs = Date.parse(c.at) || this.now();
    const entry = conflictEntry({
      atMs,
      docId: c.docId,
      p: Array.isArray(c.p) ? c.p : [],
      reason: `github-${c.reason}`,
      mode: 'enforce',
      applied: false,
      sender: { kind: 'github-pages', actor: 'server:github-ingest', commit: c.commit },
      curRev: typeof c.curRev === 'number' ? c.curRev : 0,
      k: typeof c.k === 'number' ? c.k : null,
      kSource: 'remoteRev',
      value: c.value,
      kept: c.kept,
      message: c.message,
      ...(c.title ? { title: c.title } : {}),
    });
    appendConflicts(this.storeDir, [entry], atMs);
  }
  /** P4 canonical push (D6): main's kept copies of unavailable docs, as [docId, entry] */
  mainCopyEntries(): Array<[string, unknown]> {
    return this.safe(() => this.mainCopies.entries().map((e) => [e.docId, e] as [string, unknown]), [] as Array<[string, unknown]>);
  }
  /** P4: a doc as a Pages client sees it (tunnel origin over HTTPS), for the normalizer-artifact rule */
  githubClientView(doc: unknown): unknown {
    return normalizeDocumentaryVoiceoverAudio(JSON.parse(JSON.stringify(doc)), { runtime: { localOrigin: false, https: true } });
  }
  githubEchoMode(): 'off' | 'log' | 'enforce' {
    const flags = this.safe(() => this.flagsReader.read(), null as SyncFlags | null);
    return echoMode(flags, 'staleEchoPages');
  }
  diagnostics(days = 7): Record<string, unknown> {
    const store = this.storeIfOn();
    const flags = this.safe(() => this.flagsReader.read(), null as SyncFlags | null);
    const now = this.now();
    const d = Math.min(Math.max(1, Math.floor(days) || 7), 30);
    const flagView = (name: EchoFlagName) => ({
      configured: flags?.[name] ?? null,
      effective: flags ? echoMode(flags, name) : 'log',
    });
    const c = this.counters.staleEcho;
    const conflictFiles = this.safe(() => this.conflictFiles(), []);
    return {
      at: new Date(now).toISOString(),
      outcome: this.outcomeValue,
      storeOn: !!store,
      indexReady: !!store?.index.ready,
      normalizerId: this.safe(() => this.serverNormalizerId(), 'unknown'),
      flags: {
        staleEcho: flagView('staleEcho'),
        staleEchoPages: flagView('staleEchoPages'),
        serverOwned: flagView('serverOwned'),
        autoVsUser: flagView('autoVsUser'),
        agentFullPut: flagView('agentFullPut'),
      },
      sinceBoot: {
        bootAt: new Date(this.bootAt).toISOString(),
        staleEcho: {
          ...c,
          byReason: { ...c.byReason },
          bySender: { ...c.bySender },
          revLessAgents: { ...c.revLessAgents },
          crossDoc: { ...c.crossDoc },
          github: { ...c.github },
        },
        agentEchoLogged: this.counters.agentEchoLogged,
        agentEchoSkipped: this.counters.agentEchoSkipped,
        agentFullPut: { ...this.agentFullPutSeen },
      },
      days: this.safe(() => summarizeFilterLogs(this.storeDir, d, now), []),
      githubDays: this.safe(() => summarizeGithubHeads(this.storeDir, d, now), []),
      conflictFiles,
      github: this.deps.githubDiag ? this.safe(() => this.deps.githubDiag!(), null as unknown) : null,
      p12Readiness: this.safe(
        () => {
          const strictConflicts = readConflictFilesStrict(this.storeDir);
          return evaluateP12Readiness({
            nowMs: now,
            storeOn: !!store,
            outcome: this.outcomeValue,
            flags,
            p7Active: false,
            p8Active: false,
            p9Active: false,
            p10Active: false,
            stageASoakStartedAtMs: null,
            stageBSoakStartedAtMs: null,
            lastLegacyPutAtMs: null,
            legacyPutCountInWindow: Object.values(this.agentFullPutSeen).reduce((a, b) => a + (Number(b) || 0), 0),
            recentConflictFilesStageA: countRecentConflictFiles(strictConflicts, now, P12_STAGE_A_SOAK_DAYS),
            recentConflictFilesStageB: countRecentConflictFiles(strictConflicts, now, P12_STAGE_B_SOAK_DAYS),
            foreignQuarantineCount: countForeignQuarantineFiles(this.storeDir),
          });
        },
        null
      ),
    };
  }

  private conflictFiles(): Array<{ day: string; bytes: number }> {
    const dir = path.join(this.storeDir, 'conflicts');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: Array<{ day: string; bytes: number }> = [];
    for (const n of names) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
      if (!m) continue;
      try {
        out.push({ day: m[1], bytes: fs.statSync(path.join(dir, n)).size });
      } catch {}
    }
    return out.sort((a, b) => (a.day < b.day ? 1 : -1));
  }

  /** GET /api/docs/conflicts (P2.1 L2): the would-drops kept with their values, newest first. */
  conflicts(q: Omit<ConflictQuery, 'nowMs'>): { entries: ConflictEntry[]; truncated: boolean } {
    return readConflicts(this.storeDir, { ...q, nowMs: this.now() });
  }

  githubTombstoneCtx(headCommit: string | null): WriteCtx {
    return { origin: { kind: 'github-pages', actor: 'server:github-pull', ...(headCommit ? { commit: headCommit } : {}) } };
  }

  /** J14: a head whose data blob is the Mac's own push is never merged back. */
  isOwnPushBlob(blob: string | null | undefined): boolean {
    const store = this.storeIfOn();
    return !!(store && blob && store.ownPushBlobs().has(blob));
  }

  /** J31: a Contents-API sha the store already knows needs no pull. */
  isKnownMainBlob(blob: string | null | undefined): boolean {
    const store = this.storeIfOn();
    return !!(store && blob && store.knownMainBlobs().has(blob));
  }

  /** R75: the seq captured when the pushed jsonStr was built. Saved at once (a crash must not lose it). */
  recordMainPush(commit: string, blob: string, seqAtBuild: number): void {
    const store = this.storeIfOn();
    if (!store || !commit || !blob) return;
    try {
      store.recordMainPush(commit, blob, seqAtBuild);
      store.saveMeta();
    } catch (err) {
      this.log(`[DocStore] no se pudo anotar la subida a GitHub: ${errMsg(err)}`);
    }
  }

  /** R76, J35: every pulled head is recorded, also when its merge changed nothing. */
  recordMainPull(commit: string, blob: string, seq: number): void {
    const store = this.storeIfOn();
    if (!store || !commit || !blob) return;
    try {
      store.recordMainPull(commit, blob, seq);
      store.saveMeta();
    } catch (err) {
      this.log(`[DocStore] no se pudo anotar la bajada de GitHub: ${errMsg(err)}`);
    }
  }

  addKnownBlob(blob: string): void {
    const store = this.storeIfOn();
    if (!store || !blob) return;
    try {
      store.addKnownBlob(blob);
      store.saveMeta();
    } catch (err) {
      this.log(`[DocStore] no se pudo anotar el blob de GitHub: ${errMsg(err)}`);
    }
  }

  /**
   * R75, G08: the head a push creates, recorded BEFORE its ref PATCH is awaited: a lost answer, a 5xx after GitHub
   * applied it or a kill meanwhile must not leave the Mac's own bytes looking like a Pages head (I6 would merge them
   * back and refill a field cleared since); a refused PATCH (4xx) takes its entry back (forgetRefusedPush). G02 option
   * 2: every push is the Mac's own, also one that carries main's newer copy of an unavailable doc, so I6 holds for the
   * whole episode; that copy is kept apart (recordMainCopies) and merged at the first boot that finds the doc again.
   */
  recordPushedHead(commit: string, blob: string, seqAtBuild: number): void {
    this.recordMainPush(commit, blob, seqAtBuild);
  }

  /**
   * G08: GitHub refused the ref PATCH of a push (a 4xx: the ref did not move). The own-push entry its attempt recorded
   * goes, found by its commit (never by blob: an earlier landed push can hold the same bytes). Saved at once. A 5xx or
   * a thrown fetch keeps the entry (GitHub may have applied the PATCH).
   */
  forgetRefusedPush(commit: string): void {
    const store = this.storeIfOn();
    if (!store || !commit) return;
    try {
      if (store.forgetMainPush(commit)) store.saveMeta();
    } catch (err) {
      this.log(`[DocStore] no se pudo anotar la subida rechazada por GitHub: ${errMsg(err)}`);
    }
  }

  /**
   * G08: the push branch found main's head to be one of the Mac's own pushes. Its entry moves to the front of the
   * own-push ring (commit and seq kept), so the head main is on never ages out of the ring during a long outage. Saved
   * at once, only when it moved.
   */
  noteOwnMainHead(blob: string | null | undefined): void {
    const store = this.storeIfOn();
    if (!store || !blob) return;
    try {
      if (store.moveMainPushToFront(blob)) store.saveMeta();
    } catch (err) {
      this.log(`[DocStore] no se pudo anotar la cabeza propia de GitHub: ${errMsg(err)}`);
    }
  }

  /**
   * G02 (option 2): main's newer copy of an unavailable doc is kept on disk (doc-store/main-copies/) with the head it
   * was read from, until the first boot that finds the doc again merges it in (applyMainCopies). server.ts passes the
   * remote list of each pull whose merge write dropped such a copy (J6: the tick, the ntfy relays) and of each push
   * attempt (its CAS merge drops the same copies that pushListFor then carries as fromMain: same list, same rule), before
   * the head is recorded. Only a copy strictly newer than the last good bytes (or any copy when there are none) counts,
   * as for fromMain; an equal or older copy never replaces a newer kept one. Only in `on`; never throws. Returns the ids
   * whose copy was written and those whose copy could not be (a full or failing disk): with any `failed`, server.ts
   * leaves that head unrecorded (the next tick pulls it again) and a push attempt stops before its PATCH, so main's
   * copy is never lost behind a known or own head.
   */
  recordMainCopies(
    copies: ReadonlyArray<any> | null | undefined,
    commit: string | null | undefined,
    blob: string | null | undefined
  ): { written: string[]; failed: string[] } {
    const written: string[] = [];
    const failed: string[] = [];
    const store = this.storeIfOn();
    if (!store || !commit || !blob || !Array.isArray(copies) || !copies.length) return { written, failed };
    const unavailable = store.unavailableDocs();
    if (!unavailable.length) return { written, failed };
    const byId = new Map<string, any>();
    for (const d of copies) if (isPlainObject(d) && typeof d.id === 'string') byId.set(d.id, d);
    for (const u of unavailable) {
      const id = u.docId;
      const copy = byId.get(id);
      if (!copy || this.deps.docTombstones.has(id)) continue;
      const good = store.unavailableLastGood(id);
      if (good && msOf(copy.updatedAt) <= msOf(good.updatedAt)) continue;
      try {
        if (this.mainCopies.save(id, copy, { commit, blob }) !== 'saved') continue;
        written.push(id);
        this.log(
          `[DocStore] ${id} no está disponible: su copia más nueva de main (commit ${commit.slice(0, 7)}) se guarda aparte y se fusionará en el primer arranque en que vuelva a estar disponible`
        );
      } catch (err) {
        failed.push(id);
        this.log(`[DocStore] ${id}: no se pudo guardar aparte su copia más nueva de main: ${errMsg(err)}`);
      }
    }
    return { written, failed };
  }

  /**
   * G02 (option 2), at boot in `on`, before the server listens or serves any write. Every kept copy of main whose doc is
   * available again is merged into the store's doc with a pull's rules for that one doc (`merge`; server.ts passes
   * mergeServerDocumentariesLists: LWW on updatedAt plus mergeServerDocObjects' fill-ins; a doc the store lacks is
   * created, as a pull would) and committed as one GitHub write (actor server:github, origin: a pull of the kept
   * commit), then the copy is deleted. A doc still unavailable keeps its copy (the pushes keep carrying main's); a
   * deleted doc's copy, and one kept before this store's first boot (a retired store's, §21), is dropped and logged; a
   * copy that cannot be read or applied stays and is logged. `merge` is kept: a copy this boot could not merge is merged
   * at runtime as soon as it can be (retryMainCopies). Never throws.
   */
  applyMainCopies(merge: MainCopyMerge): MainCopiesResult {
    if (!this.storeIfOn()) return { applied: [], kept: [], dropped: [], failed: [] };
    this.mainCopyMerge = merge;
    return this.runMainCopies(true);
  }

  /**
   * G02 (review 3): a kept copy of main whose doc is back but that its boot could not merge (writes paused, a refused
   * write, a failed merge) is merged as soon as it can be, with the boot's merge and rules: before the write, push or
   * route that first reads the flag once writes are accepted (applyWritesFlag, while one is due) and at the start of
   * every push attempt (server.ts), so no write stamps the store's older copy over main's first. Until then the pushes
   * carry main's copy of that doc (pushListFor). A deleted doc's copy is dropped; copies of docs still unavailable are
   * left alone, silently. No-op outside `on`, before the boot's pass, inside a write and inside a pass. Never throws.
   */
  retryMainCopies(): MainCopiesResult {
    if (!this.mainCopyMerge || this.applyingMainCopies || this.writeDepth > 0) {
      return { applied: [], kept: [], dropped: [], failed: [] };
    }
    return this.runMainCopies(false);
  }

  /** One pass over the kept copies of main: at boot all of them; at runtime those whose doc is back or deleted. */
  private runMainCopies(boot: boolean): MainCopiesResult {
    const out: MainCopiesResult = { applied: [], kept: [], dropped: [], failed: [] };
    const store = this.storeIfOn();
    const merge = this.mainCopyMerge;
    if (!store || !merge) return out;
    let entries: MainCopyEntry[];
    try {
      if (boot) entries = this.mainCopies.entries();
      else {
        // Only the copies that can go in now are read (one readdir per call when there are none)
        const ids = this.mainCopies.ids().filter((id) => this.deps.docTombstones.has(id) || !store.isUnavailable(id));
        entries = ids.map((id) => this.mainCopies.read(id)).filter((e): e is MainCopyEntry => !!e);
      }
    } catch (err) {
      this.log(`[DocStore] no se pudieron leer las copias de main guardadas: ${errMsg(err)}`);
      return out;
    }
    const firstBootAt = store.getMeta()?.firstBootAt || 0;
    let due = false;
    this.applyingMainCopies = true;
    try {
      for (const e of entries) {
        const id = e.docId;
        const rel = path.relative(this.deps.storeRoot, e.file) || e.file;
        try {
          if (this.deps.docTombstones.has(id)) {
            this.mainCopies.remove(id);
            this.mainCopiesMerged.delete(id);
            this.mainCopyFailLogged.delete(id);
            out.dropped.push(id);
            this.log(`[DocStore] ${id} está borrado: se descarta su copia de main guardada${e.record ? ` (commit ${e.record.commit.slice(0, 7)})` : ''}`);
            continue;
          }
          if (this.mainCopiesMerged.has(id)) {
            // Merged earlier in this process; only its file was left: deleted now (never merged twice)
            try {
              this.mainCopies.remove(id);
              this.mainCopiesMerged.delete(id);
              this.mainCopyFailLogged.delete(id);
            } catch (err) {
              this.noteMainCopyFailure(boot, id, `[DocStore] ${id}: no se pudo borrar su copia de main ya fusionada (${errMsg(err)}); se queda en ${rel}`);
            }
            continue;
          }
          if (!e.record) {
            out.failed.push(id);
            this.noteMainCopyFailure(boot, id, `[DocStore] ${id}: la copia de main guardada no se puede leer (${e.error || 'sin detalle'}); se queda en ${rel}`);
            continue;
          }
          const record = e.record;
          if (firstBootAt > 0 && msOf(record.savedAt) < firstBootAt) {
            // §21: kept by a store retired since (a code revert, a re-landing): never merged into this one
            this.mainCopies.remove(id);
            this.mainCopyFailLogged.delete(id);
            out.dropped.push(id);
            this.log(
              `[DocStore] ${id}: se descarta su copia de main guardada el ${record.savedAt}, antes del primer arranque de este almacén (es de un almacén retirado)`
            );
            continue;
          }
          if (store.isUnavailable(id)) {
            out.kept.push(id);
            if (boot) this.log(`[DocStore] ${id} sigue sin estar disponible: su copia de main guardada espera al próximo arranque`);
            continue;
          }
          if (!this.docsCanWrite()) {
            // Paused (sync.storeWrites): a pull would not merge either; nothing goes to not-saved. Merged before the
            // first write once writes are back (applyWritesFlag)
            out.failed.push(id);
            due = true;
            this.noteMainCopyFailure(boot, id, `[DocStore] ${id}: escrituras en pausa: su copia de main guardada se fusionará al reanudarlas (${rel})`);
            continue;
          }
          // The store's doc as a pull reads it (readClones: a fresh clone carrying its base)
          const cur = store.peek(id);
          let local: any;
          if (cur) {
            local = JSON.parse(JSON.stringify(cur));
            local[BASE] = cur;
          }
          const merged = merge(local, JSON.parse(JSON.stringify(record.doc)));
          if (!isPlainObject(merged) || merged.id !== id) throw new Error('la fusión no devolvió el documental');
          const written = runAsActor('server:github', () =>
            this.write([merged], { skipCloudPush: true, ctx: this.githubPullCtx(record.commit) })
          );
          if (!written) {
            // A refused write (degraded, a failed append): tried again before the next write and push
            out.failed.push(id);
            due = true;
            this.noteMainCopyFailure(
              boot,
              id,
              `[DocStore] ${id}: no se pudo guardar su copia de main guardada (commit ${record.commit.slice(0, 7)}); se queda en ${rel} y se intenta otra vez antes de la próxima escritura o subida`
            );
            continue;
          }
          out.applied.push(id);
          this.mainCopyFailLogged.delete(id);
          this.log(
            `[DocStore] ${id} vuelve a estar disponible: se fusionó su copia de main guardada (commit ${record.commit.slice(0, 7)}, del ${record.savedAt})`
          );
          try {
            this.mainCopies.remove(id);
          } catch (err) {
            // Merged already: this process never merges it again (only the delete is retried); the next boot would,
            // where LWW keeps this doc and only an empty field could be filled from it, as a pull of that head would
            this.mainCopiesMerged.add(id);
            this.noteMainCopyFailure(boot, id, `[DocStore] ${id}: no se pudo borrar su copia de main ya fusionada (${errMsg(err)}); se queda en ${rel}`);
          }
        } catch (err) {
          out.failed.push(id);
          this.noteMainCopyFailure(boot, id, `[DocStore] ${id}: no se pudo aplicar su copia de main guardada (${errMsg(err)}); se queda en ${rel}`);
        }
      }
    } finally {
      this.applyingMainCopies = false;
    }
    this.mainCopiesDue = due;
    return out;
  }

  /** A kept copy that could not be merged: always logged at boot; at runtime only when its line changed. */
  private noteMainCopyFailure(boot: boolean, id: string, line: string) {
    if (!boot && this.mainCopyFailLogged.get(id) === line) return;
    this.mainCopyFailLogged.set(id, line);
    this.log(line);
  }

  /**
   * G02 (review 3): the kept copies of main still waiting to be merged whose doc is back (not deleted), by doc id; a
   * retired store's copy (kept before this store's first boot) never counts.
   */
  private mainCopiesWaiting(store: DocStore): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    const firstBootAt = store.getMeta()?.firstBootAt || 0;
    for (const id of this.mainCopies.ids()) {
      if (store.isUnavailable(id) || this.deps.docTombstones.has(id) || this.mainCopiesMerged.has(id)) continue;
      const record = this.mainCopies.read(id)?.record;
      if (!record || (firstBootAt > 0 && msOf(record.savedAt) < firstBootAt)) continue;
      out.set(id, record.doc);
    }
    return out;
  }

  /**
   * J6, R77, R101: the list to push = the merge write's list plus one entry per unavailable doc: main's copy when it
   * is not older than the last good bytes, else the last good bytes. The push pauses only for an unavailable doc with
   * neither (logged once per episode). G02: `fromMain` names the docs whose pushed copy is main's and holds what the
   * store lacks (newer than the last good bytes, or no good bytes at all); an equally old copy is the version the store
   * already has (LWW keeps the local copy on a tie), so it does not count. A doc that is back while main's kept copy of
   * it waits to be merged goes up as main's copy too (the newer of main's current one and the kept one).
   */
  pushListFor(list: any[], remoteList: any[] | null): { list: any[]; mustPause: boolean; fromMain: string[] } {
    const store = this.storeIfOn();
    if (!store) return { list, mustPause: false, fromMain: [] };
    const out = Array.isArray(list) ? [...list] : [];
    const present = new Set(out.map((d) => d?.id).filter((id) => typeof id === 'string'));
    const remoteById = new Map<string, any>();
    for (const d of Array.isArray(remoteList) ? remoteList : []) if (typeof d?.id === 'string') remoteById.set(d.id, d);
    let mustPause = false;
    let added = false;
    const stillMissing = new Set<string>();
    const fromMain: string[] = [];
    for (const u of store.unavailableDocs()) {
      const id = u.docId;
      if (present.has(id) || this.deps.docTombstones.has(id)) continue;
      const good = store.unavailableLastGood(id);
      const remote = remoteById.get(id);
      if (remote && (!good || msOf(remote.updatedAt) >= msOf(good.updatedAt))) {
        out.push(remote);
        added = true;
        if (!good || msOf(remote.updatedAt) > msOf(good.updatedAt)) {
          fromMain.push(id);
          if (!this.pushFromMainLogged.has(id)) {
            this.pushFromMainLogged.add(id);
            this.log(
              `[DocStore] ${id} no está disponible: la subida a GitHub lleva su copia más nueva de main, que se fusionará cuando vuelva a estar disponible`
            );
          }
        }
      } else if (good) {
        out.push(JSON.parse(good.pretty));
        added = true;
      } else {
        mustPause = true;
        stillMissing.add(id);
        if (!this.pushPauseLogged.has(id)) {
          this.pushPauseLogged.add(id);
          this.log(`[DocStore] ${id} no está disponible y no tiene copia buena ni en GitHub: la subida a GitHub espera`);
        }
      }
    }
    for (const id of [...this.pushPauseLogged]) if (!stillMissing.has(id)) this.pushPauseLogged.delete(id);
    for (const id of [...this.pushFromMainLogged]) if (!fromMain.includes(id)) this.pushFromMainLogged.delete(id);
    // G02 (review 3): a doc that is back while main's kept copy of it still waits to be merged (paused at its boot, a
    // refused write, a failed merge: retryMainCopies) goes up as main's copy, the newer of main's current one and the
    // kept one, never as the store's copy: main keeps what was edited while the doc was unavailable until the store has
    // merged it (logged once per episode)
    const held = new Set<string>();
    for (const [id, kept] of this.mainCopiesWaiting(store)) {
      const remote = remoteById.get(id);
      const mainCopy = remote && msOf(remote.updatedAt) >= msOf(kept.updatedAt) ? remote : kept;
      const i = out.findIndex((d) => d?.id === id);
      if (i >= 0) out[i] = mainCopy;
      else out.push(mainCopy);
      added = true;
      held.add(id);
      if (!this.pushHeldLogged.has(id)) {
        this.pushHeldLogged.add(id);
        this.log(`[DocStore] ${id}: su copia de main guardada aún no se ha fusionado: la subida a GitHub lleva la de main, no la del almacén`);
      }
    }
    for (const id of [...this.pushHeldLogged]) if (!held.has(id)) this.pushHeldLogged.delete(id);
    if (added) {
      // The projection's order: updatedAt descending, ties by id.
      out.sort((a, b) => msOf(b?.updatedAt) - msOf(a?.updatedAt) || (String(a?.id) < String(b?.id) ? -1 : String(a?.id) > String(b?.id) ? 1 : 0));
    }
    return { list: out, mustPause, fromMain };
  }

  /** `retry`: server.ts's own retry of a failed push, never counted as one more failure in a row (GitHubHealth). */
  noteGitHubPushResult(r: { synced: boolean; error?: string }, opts: { retry?: boolean } = {}): void {
    this.github.notePushResult(r, opts);
  }

  noteGitHubShaRead(sha: string | null, tokenPresent: boolean, httpStatus?: number): void {
    this.github.noteShaRead(sha, tokenPresent, httpStatus);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // timers after listen (§10)
  // ---------------------------------------------------------------------------------------------------------------

  afterListen(): void {
    if (this.afterListenDone) return;
    this.afterListenDone = true;
    const store = this.storeIfOn();
    if (store) {
      this.runAs('pending-deletes', () => {
        if (this.writesAccepted()) store.journalPendingDeletes();
      });
      const startIndex = () =>
        this.runAs('index', () => {
          void Promise.resolve(store.buildIndexAsync()).catch(() => {});
        });
      if (this.deps.timers === false) startIndex();
      else setImmediate(startIndex);
      this.once(5 * MINUTE_MS, 'index-check', () => this.runIndexCheck());
      this.runAs('ballast', () => {
        void Promise.resolve(store.ensureBallast()).catch(() => false);
      });
      this.trackedWatchers = new TrackedWatchers({
        files: [
          { path: this.deps.trackedFile, repoPath: TRACKED_REPO_PATH },
          { path: this.deps.mirrorFile, repoPath: MIRROR_REPO_PATH },
        ],
        store,
        gitBlobAt: (ref, repoPath) => this.safe(() => this.deps.gitBlobAt(ref, repoPath), null),
        foreignDir: this.foreignDir,
        writeForeignCopy: (dir, data, label, o) => this.api.writeForeignCopy(dir, data, label, o),
        alert: (kind, message) => this.ownerAlert(kind, message),
        log: (m) => this.log(m),
        now: () => this.now(),
      });
      this.every(2000, 'external', () => this.runTwoSecondChecks());
      this.scheduleNightlyCompaction(store);
    }
    this.every(MINUTE_MS, 'minute', () => this.runMinuteChecks());
  }

  /** 5 minutes after listen (J28): an index that is still not ready is an owner alert, with its error logged. */
  runIndexCheck(): void {
    const store = this.storeIfOn();
    if (!store || store.index.ready) return;
    const why = store.indexError;
    if (why) this.log(`[DocStore] índice del diario: ${why}`);
    this.ownerAlert('index-unavailable', 'índice del diario no disponible');
  }

  /** Every 2 s in `on`: edits of data/live (quarantined) and of the two tracked files (§8). */
  runTwoSecondChecks(): void {
    const store = this.storeIfOn();
    if (!store) return;
    try {
      store.checkExternalEdits();
    } catch (err) {
      this.log(`[DocStore] comprobación de ediciones externas: ${errMsg(err)}`);
    }
    try {
      this.trackedWatchers?.poll();
    } catch (err) {
      this.log(`[DocStore] archivos del repositorio: ${errMsg(err)}`);
    }
  }

  /** Every 60 s: the pause flag, the disk guard, degraded probes, the read-only retry and (every mode) GitHub health. */
  runMinuteChecks(): void {
    try {
      this.applyWritesFlag();
    } catch {}
    const store = this.storeIfOn();
    if (store) {
      try {
        const st = fs.statfsSync(this.storeDir);
        store.checkDiskGuard({ freeBytes: Number(st.bavail) * Number(st.bsize), storeBytes: this.storeBytes() });
      } catch (err) {
        this.log(`[DocStore] control de disco: ${errMsg(err)}`);
      }
      try {
        if (store.degraded) store.probeWrite();
      } catch (err) {
        this.log(`[DocStore] prueba de escritura: ${errMsg(err)}`);
      }
    }
    if (this.readOnlyReason === 'store-unreadable') {
      try {
        this.retryReadOnly();
      } catch (err) {
        this.log(`[DocStore] reintento de exportación: ${errMsg(err)}`);
      }
    }
    if (this.githubPushEnabled()) {
      try {
        this.github.check();
      } catch {}
    }
  }

  /**
   * §1 rule 2: exportLive is retried; when it works the process runs the normal legacy row on data/live. R21 runs
   * first when this boot never ran it (an owner-lock error, an unexpected boot error; F20, J1): exportLive stamps
   * lastWriteAt and would erase the evidence of a reverted code for good. A revert found here exports nothing and
   * keeps the process read-only (DOCS_FILE cannot move to the tracked file after boot); the owner is told, and the
   * next boot takes the legacy-reverted row.
   */
  private retryReadOnly() {
    if (this.revertedAtRetry) return;
    if (!this.revertChecked) {
      // Before the owner lock, so nothing is written yet (OWNER.json keeps its own R21 evidence for the next boot).
      const meta = this.safe(() => this.api.readMetaFile(this.storeDir, undefined, { repair: false }), null as StoreMeta | null);
      if (meta) {
        let revert: RevertCheck | null = null;
        try {
          revert = this.api.trackedFilesLookReverted(meta, this.seed(), this.ownerBeforeBoot);
          this.revertChecked = !revert?.reverted;
        } catch (err) {
          this.log(`[DocStore] no se pudo comprobar los archivos del repositorio: ${errMsg(err)}`);
        }
        if (revert?.reverted) {
          this.revertedAtRetry = true;
          this.log(
            `[DocStore] código revertido sin retirar el almacén (${(revert.signals || []).join(', ')}): no se exporta; sigue en solo lectura hasta reiniciar (el próximo arranque sigue con ${TRACKED_REPO_PATH})`
          );
          this.ownerAlert('code-reverted', 'código revertido sin retirar el almacén');
          return;
        }
      }
    }
    if (!this.lockHeld && (this.deps.isMainCheckout || this.deps.testMode)) {
      let r: OwnerLockResult;
      try {
        r = this.api.acquireOwnerLock(this.lockOptions());
      } catch {
        return;
      }
      if (r.ok !== true) return;
      this.lockHeld = true;
      this.registerLockRelease();
    }
    const out = this.api.exportLive(this.storeOptions());
    this.readOnlyReason = null;
    this.legacyBaseOk = true;
    this.outcomeValue = this.retryOutcome;
    this.log(`[DocStore] el almacén vuelve a leerse: modo antiguo sobre data/live (seq ${out.seq})`);
  }

  private storeBytes(): number {
    const now = this.now();
    if (this.storeBytesCache.at && now - this.storeBytesCache.at < 10 * MINUTE_MS) return this.storeBytesCache.bytes;
    const bytes = dirBytes(this.storeDir, new Set([path.join(this.storeDir, 'ballast.bin')]));
    this.storeBytesCache = { at: now, bytes };
    return bytes;
  }

  private scheduleNightlyCompaction(store: DocStore) {
    const now = new Date(this.now());
    const next = new Date(now.getTime());
    next.setHours(3, 30, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    this.once(next.getTime() - now.getTime(), 'compact', () => {
      if (this.storeValue !== store) return;
      void Promise.resolve(store.compactAsync()).catch((err) => this.log(`[DocStore] compactación: ${errMsg(err)}`));
      this.scheduleNightlyCompaction(store);
    });
  }

  private runAs(name: string, fn: () => void) {
    try {
      runAsActor(`server:store-${name}`, fn);
    } catch (err) {
      this.log(`[DocStore] ${name}: ${errMsg(err)}`);
    }
  }

  private every(ms: number, name: string, fn: () => void) {
    if (this.deps.timers === false) return;
    const t = setInterval(() => this.runAs(name, fn), ms);
    (t as any).unref?.();
  }

  private once(ms: number, name: string, fn: () => void) {
    if (this.deps.timers === false) return;
    const t = setTimeout(() => this.runAs(name, fn), Math.max(0, ms));
    (t as any).unref?.();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // status and alerts (§13, §14)
  // ---------------------------------------------------------------------------------------------------------------

  /** /api/status.docStore, in every mode (§14). Ring metadata only, never bodies. */
  status(): Record<string, unknown> {
    try {
      this.applyWritesFlag({ mainCopies: 'never' });
    } catch {}
    const store = this.storeIfOn();
    const entries = this.safe(() => this.ring.entries(), [] as ReadonlyArray<NotSavedRingEntry>);
    return {
      mode: this.configuredMode,
      outcome: this.outcomeValue,
      ready: store ? store.isReady() : this.booted,
      readOnly: this.readOnly,
      ...(this.readOnlyReason ? { readOnlyReason: this.readOnlyReason } : {}),
      storeEverOn: this.storeEverOn,
      codePhase: this.api.codePhase,
      seq: store ? store.seq : null,
      firstBoot: !!this.report?.firstBoot,
      bootReport: this.report,
      ...(this.bootError ? { error: this.bootError } : {}),
      degraded: !!store?.degraded,
      degradedReason: store?.degraded || '',
      paused: !!store?.writesPaused,
      fullDiskNoBallast: this.fullDiskNoBallast(),
      unavailable: store ? store.unavailableDocs() : [],
      ...this.mainCopiesStatus(store),
      storeWarning: store?.storeWarning || '',
      indexReady: !!store?.index.ready,
      indexError: store ? this.safe(() => store.indexError, null) : null,
      alerts: this.alerts(),
      alertsThrottled: this.ownerAlerts.throttled,
      // §12: a config.json caught mid-write keeps the last good flags; counted here (the text itself is never shown).
      flagsReadErrors: this.flagsReader.errors,
      ...(this.flagsReader.lastError ? { flagsLastError: this.flagsReader.lastError } : {}),
      notSaved: {
        count: entries.length,
        last: entries.slice(-20).map(({ body, ...meta }) => ({ ...meta, ...(body ? { bodyBytes: body.length } : {}) })),
      },
      github: this.github.status(),
      counters: {
        writes: this.counters.writes,
        commits: this.counters.commits,
        changedDocs: this.counters.changedDocs,
        notSaved: this.counters.notSaved,
        guardRewrites: { ...this.counters.guardRewrites },
        agentEchoLogged: this.counters.agentEchoLogged,
        agentEchoSkipped: this.counters.agentEchoSkipped,
        staleEcho: {
          ...this.counters.staleEcho,
          byReason: { ...this.counters.staleEcho.byReason },
          bySender: { ...this.counters.staleEcho.bySender },
        },
        revertsDetected: this.revertDetector?.detected ?? 0,
        revertsSkipped: this.revertDetector?.skipped ?? 0,
      },
    };
  }

  /** G02 (option 2): the ids with a kept copy of main (`mainCopies`), only in `on` and only while there are some. */
  private mainCopiesStatus(store: DocStore | null): { mainCopies?: string[] } {
    if (!store) return {};
    const ids = this.mainCopies.ids();
    return ids.length ? { mainCopies: ids } : {};
  }

  syncStatus(): { protocol: 1; flags: { docStore: DocStoreMode; storeWrites: StoreWritesFlag; githubPush: boolean } } {
    const flags = this.safe(() => this.flagsReader.read(), null as SyncFlags | null);
    return {
      protocol: 1,
      flags: { docStore: this.configuredMode, storeWrites: flags?.storeWrites ?? 'on', githubPush: this.githubPushEnabled() },
    };
  }

  /** /api/status.docsFile: the store's health in `on`, today's DocsFileGuard status elsewhere. */
  docsHealth(): unknown {
    const store = this.storeIfOn();
    if (store) {
      return {
        health: store.degraded ? 'degraded' : 'ok',
        source: 'store',
        seq: store.seq,
        ...(store.degraded ? { error: store.degraded } : {}),
        ...(store.writesPaused ? { paused: store.writesPaused } : {}),
      };
    }
    const g = this.legacyGuard();
    return {
      health: g.health,
      heals: g.heals,
      ...(this.readOnlyReason ? { readOnly: this.readOnlyReason } : {}),
      ...(g.health === 'ok' ? {} : { degradedSince: g.degradedSince, error: g.lastError }),
    };
  }

  ownerAlert(kind: OwnerAlertKind, message: string): void {
    try {
      this.ownerAlerts.alert(kind, message);
    } catch {}
  }

  alerts(): ReadonlyArray<{ at: number; kind: OwnerAlertKind; message: string }> {
    return this.ownerAlerts.list();
  }

  notSaved(): NotSavedRing {
    return this.ring;
  }
}

/** One path is a prefix of the other (segment by segment). */
function pathsOverlap(a: Path, b: Path): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (segmentKey(a[i]) !== segmentKey(b[i])) return false;
  return true;
}
