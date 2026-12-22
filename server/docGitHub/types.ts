/**
 * server/docGitHub/types.ts: shared types for P4 "GitHub without merges".
 * Type-only module with no runtime code. Each JSDoc names the producer → consumer(s).
 */
import type { Doc, DocStore, CommitCtx, OpsCommitResult, HistoryBudget } from '../docStore/store';
import type { TxGroupIn, GroupPlan } from '../docStore/tx';
import type { EchoInput, EchoResult, FilterMode } from '../../src/sync/core/staleEcho';
import type { Path } from '../../src/sync/core/paths';

// ───────────────────────── modes, paths ─────────────────────────
/** server.ts (flag sync.githubMode) → index.ts, read per tick. */
export type GithubMode = 'legacy' | 'shadow' | 'canonical';
/** server.ts runCore → index.ts tick(). */
export type TickReason = 'watcher' | 'relay' | 'boot';
/** push.ts writes both, with the same blob. */
export type GhDataPath = 'data/documentaries.json' | 'docs/data/documentaries.json';
export type GhTombPath = 'data/doc-tombstones.json' | 'docs/data/doc-tombstones.json';
/** The three listed paths (D9) → listing.ts. */
export type GhListedPath = 'data/documentaries.json' | GhTombPath;
/** server.ts syncDocumentariesWithGitHubServer(pullFirst, opts). */
export interface GithubSyncOpts { result?: boolean; reason?: TickReason }
/** server.ts scheduleGitHubPush(opts) = deps.schedulePush. */
export interface SchedulePushOpts { now?: boolean; result?: boolean }

// ───────────────────────── api.ts ─────────────────────────
/** api.ts → all. Never thrown. Network error / empty bucket → status 0, transient true. */
export type GhFail = { ok: false; status: number; transient: boolean; error: string; retryAfterMs?: number };
export type GhOk<T> = { ok: true; status: number; data: T };
export type GhResult<T> = GhOk<T> | GhFail;
/** api.ts checkRef → index.ts. A 304 costs no bucket token. */
export type RefCheck = { notModified: true; etag: string | null } | { notModified: false; sha: string; etag: string | null };
/** api.ts listCommits → listing.ts (one item of GET commits?sha&path). */
export interface CommitListEntry { sha: string; parents: string[]; message: string; committerDate: string }
/** api.ts getCommit → listing.ts / push.ts. blob = `files[].sha` (null when removed). */
export interface CommitFile { path: string; status: string; blob: string | null; previousPath?: string }
/** api.ts getCommit (GET commits/<sha>) → listing.ts classify/first-parent, push.ts head tree. */
export interface CommitInfo {
  sha: string; message: string; parents: string[]; tree: string;
  /** committer date (ISO); NOT the author date (§9.10) */
  committerDate: string;
  files: CommitFile[]; filesTruncated: boolean;
}
/** api.ts trees / push.ts / voice.ts / deps.buildTombstonesTreeEntries. sha null = delete. */
export interface TreeEntry {
  path: string; mode: '100644' | '100755' | '040000' | '160000' | '120000';
  type: 'blob' | 'tree' | 'commit'; sha: string | null; content?: string;
}
/** api.ts getTree → voice.ts listRemoteTts, push.ts. */
export interface GhTree { sha: string; entries: TreeEntry[]; truncated: boolean }
/** api.ts getBlob → listing.ts/index.ts (bytes decoded from base64). */
export interface BlobData { sha: string; bytes: Buffer }
/** api.ts createTokenBucket → api.ts, index.ts diagnostics. 60 tokens, 600/h. */
export interface TokenBucket { readonly capacity: number; readonly refillPerHour: number; take(n?: number): boolean; available(): number }
/** api.ts per-call accounting → GithubDiag. */
export interface CallStats {
  total: number; notModified: number; failures: number; byRoute: Record<string, number>;
  lastStatus: number | null; lastCallAt: number | null;
}
/** index.ts → api.ts createGithubApi. */
export interface GithubApiConfig {
  fetch: typeof fetch; token: () => string | null; repoApi: string; branch: string;
  bucket: TokenBucket; now: () => number; log: (msg: string) => void;
}
/** api.ts → listing.ts, voice.ts, push.ts, index.ts. */
export interface GithubApi {
  checkRef(etag: string | null): Promise<GhResult<RefCheck>>;
  getRefSha(): Promise<GhResult<string>>;
  listCommits(path: GhListedPath, sha: string, page: number, perPage?: number): Promise<GhResult<CommitListEntry[]>>;
  getCommit(sha: string): Promise<GhResult<CommitInfo>>;
  getBlob(sha: string): Promise<GhResult<BlobData>>;
  postBlob(bytes: Buffer): Promise<GhResult<{ sha: string }>>;
  getTree(sha: string, recursive?: boolean): Promise<GhResult<GhTree>>;
  postTree(baseTree: string | null, entries: TreeEntry[]): Promise<GhResult<{ sha: string }>>;
  postCommit(message: string, tree: string, parents: string[]): Promise<GhResult<{ sha: string }>>;
  /** force:false always; 422/409 come back as a GhFail with transient:false */
  patchRef(sha: string): Promise<GhResult<{ sha: string }>>;
  stats(): CallStats;
}

// ───────────────────────── store / live ports ─────────────────────────
/** {commit, blob, seq} from ownMainPushes / pulledMainHeads / ingestedMainCommits → listing.ts. */
export interface HeadRec { commit: string; blob: string | null; seq: number | null }
/** store meta.canonicalSwitch (D7): written by index.ts, read by listing.ts. */
export interface CanonicalSwitch { anchor: string | null; anchorSeq: number | null; head: string; at: number }
/** Snapshot built from store meta by listing.ts buildHeadsView → listing.ts/push.ts. Pure lookups. */
export interface HeadsView {
  ownByCommit: ReadonlyMap<string, HeadRec>;
  ownBlobs: ReadonlySet<string>;
  pulledByCommit: ReadonlyMap<string, HeadRec>;
  pulledByBlob: ReadonlyMap<string, HeadRec>;
  ingestedByCommit: ReadonlyMap<string, HeadRec>;
  knownBlobs: ReadonlySet<string>;
  canonicalSwitch: CanonicalSwitch | null;
  /** meta.lastIngestedMainCommit (canonical) or meta.shadowLastCommit (dry) */
  cursor: string | null;
}
/** DocStore subset used by P4, plus the NEW methods from the mainBlobs.ts step → index/listing/push. */
export interface StoreP4 extends Pick<DocStore,
  'seq' | 'getMeta' | 'peek' | 'getDoc' | 'unavailableDocs' | 'docAtRev' | 'historyScan'
  | 'commitDocOps' | 'createDoc' | 'saveMeta' | 'ownPushBlobs' | 'knownMainBlobs'> {
  recordIngestedMain(commit: string, blob: string, seq: number): void;
  ingestedSeqOf(commit: string): number | null;
  setIngestCursor(commit: string | null): void;
  /** D25: rev of the doc's newest journal line at or before t (ms); null when none within budget */
  revAtTime(id: string, t: number): number | null;
  /** NEW, not in the mainBlobs.ts list (see CONTRACTS) */
  setCanonicalSwitch(v: CanonicalSwitch | null): void;
  /** NEW, not in the mainBlobs.ts list: meta.shadowLastCommit */
  setShadowCursor(commit: string | null): void;
}
/** server/docStore/mainBlobs.ts MainBlobs → listing/push/index. */
export interface MainBlobsPort {
  putOwn(blob: string, commit: string, seq: number, bytes: Buffer): void;
  putForeign(blob: string, commit: string, ingestedSeq: number, bytes: Buffer): void;
  get(blob: string): Buffer | null;
  has(blob: string): boolean;
}
/** OwnPushLog entry (D14). 'voice' must be added to mainBlobs.ts (§5). */
export type OwnPushBy = 'legacy' | 'canonical' | 'voice';
export interface OwnPushEntry { commit: string; blob: string; seq: number; at: number; by: OwnPushBy }
/** mainBlobs.ts OwnPushLog → push.ts/voice.ts (append), the shadow report (has). Never used for classification. */
export interface OwnPushLogPort { has(commit: string): boolean; append(e: OwnPushEntry): void }
/** Structural subset of LiveDocs (real method names) → index/push/voice. */
export interface LiveDocsPort {
  readonly store: StoreP4 | null;
  peekAll(): ReadonlyArray<any>;
  seq(): number;
  docsAvailable(): boolean;
  githubPushEnabled(): boolean;
  pushListFor(list: any[], remoteList: any[] | null): { list: any[]; mustPause: boolean; fromMain: string[] };
  retryMainCopies(): unknown;
  recordMainCopies(copies: ReadonlyArray<any> | null | undefined, commit: string | null | undefined,
    blob: string | null | undefined): { written: string[]; failed: string[] };
  recordPushedHead(commit: string, blob: string, seqAtBuild: number): void;
  forgetRefusedPush(commit: string): void;
  noteOwnMainHead(blob: string | null | undefined): void;
  addKnownBlob(blob: string): void;
  isOwnPushBlob(blob: string | null | undefined): boolean;
  isKnownMainBlob(blob: string | null | undefined): boolean;
  noteGithubHead(args: { commit: string; blob: string | null | undefined; remoteList: unknown; actor: string }): void;
  ownerAlert(kind: GithubAlertKind, message: string): void;
}
/** index.ts → live.ownerAlert. OwnerAlertKind must include these. */
export type GithubAlertKind = 'github-anchor-missing' | 'github-ingest-failing' | 'github-push-over-backlog';

/** §2.10 evaluator bound by server.ts (checkStaleEcho, sender 'github-pages', index/firstBootSeq/valueAt) → ingest.ts. */
export type StaleEchoArgs = Pick<EchoInput, 'docId' | 'current' | 'incoming' | 'currentRev' | 'rev' | 'stamp' | 'remote' | 'bodyUpdatedAt'>;
export type StaleEchoFn = (a: StaleEchoArgs) => EchoResult;
export interface StaleEchoPort { mode(): FilterMode; check: StaleEchoFn }

/** ingest.ts → deps.pagesCtx (index.ts). origin of every ingested write (D24). */
export interface PagesOriginSpec { kind: 'github-pages'; actor: 'server:github-ingest'; src: `pages:${string}`; commit: string }
/** server.ts builds the CommitCtx (originFromCtx + githubCopyOrigin lineage). */
export type PagesCtxFn = (o: PagesOriginSpec, remoteDoc: unknown) => CommitCtx;

/** ingest.ts/index.ts → deps.writeConflict (conflicts/<day>.jsonl, the writer readConflicts reads). */
export interface ConflictWrite {
  at: string; docId: string; title?: string; path: string; source: 'github-pages';
  reason: LeafDecision | 'main-copy-failed' | 'unparseable';
  message: string; commit: string; incomingHash: string; currentHash: string; baseHash: string | null;
  /** a leaf conflict: its raw path and values, so `npm run docs -- reapply` can put the incoming value back */
  p?: Path; value?: unknown; kept?: unknown; curRev?: number; k?: number | null;
}
/** server.ts → voice.ts (§5, moved state). */
export interface VoiceDeps {
  dirs: string[]; maxFile: number; maxBatch: number;
  reupload: Set<string>; saveReupload: () => void;
  /** voiceSyncBlobShaCache: file key → git blob sha */
  blobShaCache: Map<string, string>;
  /** files GitHub refused (413/422): held by name and size instead of being sent again on every push */
  rejected?: import('./voiceRejected').VoiceRejected;
}

/** server.ts → createDocGitHub (§1 + D20). */
export interface DocGitHubDeps {
  token: () => string | null;
  fetch: typeof fetch;
  api: { repoApi: string; branch: string };
  live: LiveDocsPort;
  mainBlobs: MainBlobsPort;
  ownPushLog: OwnPushLogPort;
  /** add: a delete made on Pages, recorded like the legacy pull does (content kept, journaled with the commit) */
  docTombstones: { has(id: string): boolean; add(id: string, commit: string): void };
  docsCanWrite: () => boolean;
  /** live.docsAvailable() && store.isReady() */
  ready: () => boolean;
  mainCopies: { entries(): Iterable<[string, unknown]> };
  /** D6: MainCopies entry → doc shape pushListFor expects (null = skip) */
  mainCopyToDoc: (id: string, entry: unknown) => any | null;
  schedulePush: (opts?: SchedulePushOpts) => void;
  /** §5: a data push that is not held or deferred is due within ms (voice rides with it); absent = never */
  dataPushDueWithin?: (ms: number) => boolean;
  pushPendingAtBoot: () => boolean;
  storeDir: string;
  mode: () => GithubMode;
  pushEnabled: () => boolean;
  buildPublicDocsJson: (list: any[]) => string;
  buildTombstonesTreeEntries: (h: Record<string, string>) => Promise<TreeEntry[]>;
  onTombstonesPushed: (entries: TreeEntry[]) => void;
  voice: VoiceDeps;
  /** ensureOperationalHeaderInRawClips + clientNormalize({localOrigin:false,https:true}) */
  clientView: (doc: any) => any;
  staleEcho: StaleEchoPort;
  pagesCtx: PagesCtxFn;
  writeConflict: (c: ConflictWrite) => void;
  /** projection.writeForeignCopy(foreignDir, data, label, {dedupe:true}) → file */
  writeForeignCopy: (data: Buffer, label: string) => string;
  /** filter-log line append; defaults to fs under storeDir */
  appendJsonl?: (relPath: string, line: object) => void;
  now: () => number;
  log: (msg: string) => void;
}

// ───────────────────────── listing.ts ─────────────────────────
/** listing.ts classifyCommit → listing/index/shadow log (D9). */
export type CommitClass = 'pages-push' | 'foreign-git' | 'own' | 'own-by-message';
/** listing.ts resolveParentRev → ingest.ts, shadow log. */
export type RevPSource = 'own' | 'ingested' | 'pulled' | 'switch' | 'approx' | 'none';
/** rev null for approx (per doc through store.revAtTime(id, approxAt)) and none. */
export interface RevPResolution { source: RevPSource; rev: number | null; approxAt: number | null }
/** Blob shas of the three listed paths at a commit. */
export type UnitBlobs = Record<GhListedPath, string | null>;
/** listing.ts → listing.ts coalesce. */
export interface ClassifiedCommit {
  info: CommitInfo; class: CommitClass; tab: string | null; docCount: number | null;
  firstParentOk: boolean; blobs: UnitBlobs; anomaly?: 'own-by-message';
}
/** listing.ts → index.ts → ingest.ts. One coalesced run, or one commit. */
export interface Unit {
  first: string; last: string; commits: string[];
  /** parent of first; null = none known */
  parent: string | null;
  class: CommitClass; tab: string | null; coalesced: number;
  blobs: UnitBlobs; parentBlobs: UnitBlobs;
  parentCommitterDate: string | null;
  revP: RevPResolution;
  /** D7: unknown head / missing anchor ingested as one approx unit */
  approxHead?: boolean;
}
/** index.ts → listing/ingest. */
export interface IngestLimits { maxBlobs: number; maxPagesPerPath: number; maxHops: number; dry: boolean; budget: HistoryBudget }
/** index.ts → listing.ts planListing. */
export interface ListingCtx { api: GithubApi; heads: HeadsView; head: string; limits: IngestLimits; now: number; log: (m: string) => void }
/** listing.ts planListing → index.ts. units oldest-first. */
export interface ListingPlan {
  head: string; firstRun: boolean; anchor: string | null; anchorMissing: boolean;
  units: Unit[];
  skipped: Array<{ sha: string; why: 'own' | 'own-by-message' | 'ingested' }>;
  /** cursor may move here when nothing earlier is pending */
  cursorAdvanceTo: string | null;
  ownBlobsToCache: Array<{ blob: string; commit: string; seq: number }>;
  pagesFetched: number; hops: number; anomalies: string[];
}
export type ListingResult = { ok: true; plan: ListingPlan } | { ok: false; transient: boolean; error: string; sha?: string };
/** D10, listing.ts backoff helpers → index.ts. */
export type FailureKind = 'transient' | 'permanent';
export interface BackoffEntry { n: number; nextAt: number; firstAt: number; lastError: string }
export type BackoffMap = Map<string, BackoffEntry>;

// ───────────────────────── ingest.ts ─────────────────────────
/** Per-leaf decision: ingest.ts (index.ts adds reject-validator after planGroup/commitDocOps) → shadow log. */
export type LeafDecision =
  | 'apply' | 'conflict' | 'skip-parent' | 'skip-artifact' | 'skip-artifact-truncated'
  | 'skip-already-applied' | 'stale-echo' | 'reject-validator' | 'needs-intent';
/** index.ts → ingest.ts: M reader. */
export type CurrentReaderFn = (id: string) => { doc: Readonly<Doc>; rev: number } | null;
/** index.ts → ingest.ts: doc at rev(P) (docAtRev with paths+budget, or revAtTime for approx). */
export type BaseReaderFn = (id: string, paths: Path[]) => { doc: unknown; rev: number; exact: boolean } | null;
/** index.ts → ingest.ts ingestUnit. Pure, no I/O. */
export interface IngestUnitInput {
  unit: Unit;
  deviceDataText: string;
  parentDataText: string | null;
  deviceTombTexts: string[];
  parentTombTexts: string[];
  readCurrent: CurrentReaderFn;
  readBase: BaseReaderFn;
  isTombstoned: (id: string) => boolean;
  unavailable: ReadonlySet<string>;
  /** view(P)[id], from viewCache (parentBlob → id → clientView(doc)) */
  viewOfParent: (id: string) => unknown;
  staleEcho: StaleEchoPort | null;
  dry: boolean;
  now: number;
}
/** ingest.ts → index.ts: one leaf/membership op = one planGroup + one commitDocOps (D24). */
export interface PlannedLeaf {
  docId: string; path: Path; pathKey: string;
  group: TxGroupIn;
  /** planGroup's 3rd argument (base[p]) */
  valueAtBase: unknown;
  src: 'user' | 'pages';
  incomingHash: string;
  /** D[p], kept for a conflict entry when the commit is refused */
  incoming?: unknown;
}
export type HealReason = 'tombstoned-id' | 'lost-authored-clips' | 'foreign-git' | 'unparseable';
/** ingest.ts ingestUnit → index.ts (applies) + shadow log. */
export interface IngestUnitOutput {
  status: 'ok' | 'quarantine';
  quarantineReason?: string;
  origin: PagesOriginSpec;
  docs: ShadowDoc[];
  leaves: PlannedLeaf[];
  creates: Array<{ docId: string; doc: Doc }>;
  /** → live.recordMainCopies(list, unit.last, blob) */
  mainCopies: any[];
  /** applied only when ≥1 leaf of the doc applied: max(M,D), never now */
  updatedAt: Array<{ docId: string; updatedAt: string }>;
  tombstoneAdds: string[];
  tombstoneRemovedIgnored: string[];
  conflicts: ConflictWrite[];
  heal: HealReason[];
  /** drops from an unstamped push → one grouped panel entry */
  groupedStaleEcho: number;
}
export type IngestUnitFn = (input: IngestUnitInput) => IngestUnitOutput;
/** index.ts after planGroup/commitDocOps → shadow decision. */
export interface LeafApplyOutcome { docId: string; pathKey: string; decision: LeafDecision; plan?: GroupPlan; result?: OpsCommitResult }
/** index.ts internal ingest() → tick()/push.ts. */
export interface IngestRunResult {
  ok: boolean; dry: boolean; units: number; applied: number; conflicts: number; quarantined: number;
  blobsFetched: number; backlog: number; anchorMissing: boolean; heal: boolean;
  transient?: { sha: string; error: string };
  shadowLines: ShadowLine[];
}

// ───────────────────────── voice.ts ─────────────────────────
/** voice.ts listRemoteTts → state.ttsListing. */
export interface RemoteTtsListing { commit: string; docsTreeSha: string | null; treeSha: string | null; names: ReadonlySet<string> }
export interface VoiceFile { name: string; absPath: string; size: number }
/** voice.ts uploadVoiceBlobs → push.ts / voice.ts pushVoiceOnly. */
export interface VoiceUploadResult { entries: TreeEntry[]; uploaded: string[]; failed: Array<{ name: string; error: string }> }
/** voice.ts pushVoiceOnly → index.ts TickResult. */
export interface VoiceCommitResult { ok: boolean; commit?: string; files: number; attempts: number; error?: string; skipped?: 'none-missing' | 'rides-with-push' | 'rides-with-data' | 'hold' }

// ───────────────────────── push.ts ─────────────────────────
/** index.ts → push.ts. */
export interface PushOpts { result?: boolean }
/** push.ts → index.ts → server.ts runCore (sync result shape + deferred). */
export interface PushResult {
  synced: boolean; total: number; error?: string;
  hold?: boolean; deferred?: boolean; noop?: boolean;
  commit?: string; attempts?: number; reason?: string;
}
/** index.ts → push.ts / voice.ts pushVoiceOnly. */
export interface PushCtx {
  deps: DocGitHubDeps; api: GithubApi; state: DocGitHubState;
  ingest: () => Promise<IngestRunResult>;
  /** false for a result push once pushResultNow's single run is used (D4) */
  canIngest: () => boolean;
  /** missing voice entries to ride along; null = none or skipped */
  voiceEntries: () => Promise<VoiceUploadResult | null>;
}

// ───────────────────────── index.ts ─────────────────────────
/** index.ts in-memory state, shared by reference with listing/push/voice. */
export interface DocGitHubState {
  etag: string | null; head: string | null; headTree: string | null;
  backlog: Unit[]; backlogSince: number | null;
  backoff: BackoffMap; bucket: TokenBucket;
  ttsListing: RemoteTtsListing | null; voiceQueued: Set<string>; lastVoiceCheckAt: number;
  /** LRU 2: parentBlob → (docId → view(P) doc) */
  viewCache: Map<string, Map<string, unknown>>;
  firstTickDone: boolean;
  failures: { consecutive: number; total: number; lastError: string | null; noticeSent: boolean };
  lastPushLatencyMs: number | null; lastTickAt: number | null; lastPushAt: number | null;
  lastPush: PushResult | null;
}
/** index.ts tick() → server.ts runCore. */
export interface TickResult {
  ok: boolean; mode: GithubMode; dry: boolean;
  hold?: boolean; holdReason?: 'no-token' | 'docs-cannot-write' | 'mode-legacy';
  notModified: boolean; head: string | null;
  ingest: IngestRunResult | null; voice: VoiceCommitResult | null;
  error?: string;
}
/** index.ts diagnostics() → liveDocs.diagnostics().github. */
export interface GithubDiag {
  mode: GithubMode; head: string | null; cursor: string | null; shadowCursor: string | null;
  backlog: { count: number; since: string | null };
  backoff: Array<{ sha: string } & BackoffEntry>;
  failures: DocGitHubState['failures'];
  lastPushLatencyMs: number | null; lastTickAt: string | null; lastPushAt: string | null;
  bucket: { tokens: number; capacity: number };
  calls: CallStats; firstTickDone: boolean;
}
/** §6 shadow log: index.ts writes filter-log/github-shadow-<day>.jsonl; read by github-shadow-report. */
export interface ShadowLeaf { p: string; d: LeafDecision; h: string }
export interface ShadowDoc { id: string; edited: boolean; sameUpdatedAt: boolean; leaves: ShadowLeaf[] }
export interface ShadowLine {
  v: 1; at: string; commit: string; first: string; parent: string | null;
  class: CommitClass; tab: string | null; coalesced: number;
  revP: number | null; revPSource: RevPSource;
  docs: ShadowDoc[];
  tombstones: { added: string[]; removedIgnored: string[] };
  blobsFetched: number; ms: number;
  dry?: boolean; anomaly?: string;
  /** D14 writer check: apply/conflict in a sameUpdatedAt doc */
  sameUpdatedAtViolations?: string[];
}
/** index.ts createDocGitHub → server.ts. */
export interface DocGitHub {
  tick(reason: TickReason, opts?: { dry?: boolean }): Promise<TickResult>;
  push(opts?: PushOpts): Promise<PushResult>;
  pushResultNow(): Promise<PushResult>;
  diagnostics(): GithubDiag;
  stop(): void;
}
export type CreateDocGitHubFn = (deps: DocGitHubDeps) => DocGitHub;
