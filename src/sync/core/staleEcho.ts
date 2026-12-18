/**
 * The stale-echo filter (sync plan §2.10, P2.1 design §1-§3), in log mode: which changed leaves of a write look like
 * echoes of values the sender read before someone else changed them. Pure: it reads the store's leaf index through the
 * small EchoIndex interface and never changes the docs it is given. In P2.1 nothing is dropped; the caller only logs
 * the decisions (P2.3 enforces them at the same commit point).
 *
 * K is the newest rev the sender had seen (§2). An entry of the leaf index newer than K that the sender does not own
 * (copy stamp `_k`, from P2.2a) is unseen; a changed leaf whose new value equals the previous value (or an intermediate
 * burst value) of an unseen entry is a raw echo. Clips and keyed collections are also checked by membership: an
 * element added elsewhere and missing from the body, or removed elsewhere and brought back.
 */
import { hashValue, ABSENT_HASH } from './canonical';
import { diffLeaves, getLeafValue, isPlainObject, type LeafOp } from './leaves';
import { isServerOwnedPromptKey, segmentKey, type Path } from './paths';
import { alignKeyOrder, applyOps } from './apply';
import { isOwnEntry, isTrustworthy, keffFor, knownLineages, parseStamp, TOP, type CopyStamp } from './copyStamp';

export type FilterMode = 'off' | 'log' | 'enforce';
export type EchoSender = 'tab' | 'agent' | 'github-pages';

export interface EchoMid {
  rev: number;
  ph: string;
  nh: string;
}

export interface EchoIndexEntry {
  rev: number;
  at: number;
  ph: string;
  nh: string;
  originKey: string;
  lin?: string;
  lseq?: number;
  mids?: EchoMid[];
}

/** The part of the store's LeafIndex the filter reads. */
export interface EchoIndex {
  entries(docId: string, path: Path): EchoIndexEntry[];
  entriesAfter(docId: string, path: Path, afterRev: number): EchoIndexEntry[];
}

export interface EchoInput {
  docId: string;
  current: unknown;
  incoming: unknown;
  currentRev: number;
  /** meta.firstBootSeq: the store-start horizon */
  firstBootSeq: number;
  sender: EchoSender;
  /** PUT: the body's rev as sent; GitHub: the remote copy's rev */
  rev?: unknown;
  /** the body's updatedAt as sent (agents without rev) */
  bodyUpdatedAt?: unknown;
  /** `_patchKeys`; absent = the whole doc */
  patchKeys?: string[];
  /** false for writes that carry no PUT information (the load-time list upload): a full copy */
  hasPutInfo: boolean;
  /** the body's `_k` */
  stamp?: unknown;
  /** the normalizer id the body declares (P2.2a); absent for every body today */
  normalizerId?: string;
  /** L3: the server's own normalizer id; the normalized echo runs only when the body's equals it */
  serverNormalizerId?: string;
  /**
   * L3: the value at `path` of the sender's normalizer applied to the doc as of `rev` (the server's build, the sender's
   * runtime); 'not-exact' when the journal cannot rebuild that path exactly; null when unknown
   */
  normalizedValueAt?: (path: Path, rev: number) => { value: unknown } | 'not-exact' | null;
  /** L3, remote commands: now (ms), for the enqueue's 2-hour limit */
  nowMs?: number;
  /** GitHub input: the remote copy; only leaves whose incoming value came from it are checked */
  remote?: unknown;
  index: EchoIndex;
  /** the value at `path` as of `rev` (store.docAtRev), for the membership rule; undefined when unknown */
  valueAt?: (path: Path, rev: number) => unknown;
}

export type EchoReason =
  | 'server-owned'
  | 'lossy'
  | 'fill-only'
  | 'raw-echo'
  | 'membership-reinsert'
  | 'membership-drop'
  | 'removed-edited-here'
  | 'normalizer-mismatch'
  /** L3: the value equals the sender's normalizer applied to the doc at its base */
  | 'normalized-echo'
  /** L3: a normalizer path whose base the journal cannot rebuild exactly: not judged (counted) */
  | 'not-exact-skip'
  /** L3: a new remote order (different commandId and newer requestedAt): logged with the status the server derives */
  | 'command-new'
  /** L3: an older or already known remote order re-sent: the stored order, STATUS and ACK would be kept */
  | 'command-echo'
  /**
   * 12/17/2026: an agent with no base (kSource 'first-boot': no rev, no known updatedAt) sets a value the doc held
   * before. Its base is only the store start, so a deliberate revert (back to clip 48, thumbnail B) looks like a raw
   * echo: counted and logged only, never dropped.
   */
  | 'agent-no-base'
  /**
   * 12/18/2026: the same copy lineage already wrote this path in a LATER save (a higher seq): this value is older than
   * one already applied from the same tab (a keystroke PUT that reached the server after the next one). Never newer.
   */
  | 'own-superseded';

export type KSource =
  | 'bodyRev'
  | 'remoteRev'
  /** a GitHub copy with no copy stamp (old Pages bundle): its rev is the rev its page loaded, not a reliable base */
  | 'remoteRev-unstamped'
  | 'first-boot'
  | 'updatedAt'
  | 'updatedAt-time'
  | 'store-start'
  | 'no-rev-full'
  | 'no-remote-rev';

export interface EchoDecision {
  path: Path;
  reason: EchoReason;
  /** the unseen entry that matched (raw echo, membership) */
  matchedRev?: number;
  matchedOriginKey?: string;
  /** hash of the incoming value ('-' = absent); values never leave the filter */
  valueHash: string;
  /** command-new: the status the server would derive ('running', or 'failed: <why>') */
  note?: string;
}

export interface EchoResult {
  k: number | null;
  kSource: KSource;
  fillOnly: boolean;
  /** the body's rev was above the current rev or not a number */
  aboveCurrent: boolean;
  /** changed leaves examined */
  checked: number;
  decisions: EchoDecision[];
}

/** Reasons that mean "this value would not be applied" once enforced (normalizer-mismatch is only counted). */
export const DROP_REASONS: ReadonlySet<EchoReason> = new Set([
  'server-owned',
  'lossy',
  'fill-only',
  'raw-echo',
  'membership-reinsert',
  'membership-drop',
  'removed-edited-here',
  'normalized-echo',
  'command-echo',
  'own-superseded',
]);

/** Reasons that follow `sync.serverOwned` rather than the sender's flag. */
export const SERVER_OWNED_REASONS: ReadonlySet<EchoReason> = new Set(['server-owned', 'command-new', 'command-echo']);

// -------------------------------------------------------------------------------------------------------------------
// P2.3: enforcing (design/p2.3-design.md)
// -------------------------------------------------------------------------------------------------------------------

export type DecisionFlag = 'staleEcho' | 'staleEchoPages' | 'serverOwned';

/** The flag a decision follows: server-owned and remote-order verdicts `serverOwned`, GitHub copies `staleEchoPages`. */
export function decisionFlag(reason: EchoReason, sender: EchoSender): DecisionFlag {
  if (SERVER_OWNED_REASONS.has(reason)) return 'serverOwned';
  return sender === 'github-pages' ? 'staleEchoPages' : 'staleEcho';
}

/** A decision is dropped for real when it is a drop reason and the flag it follows is in `enforce`. */
export function isEnforced(
  d: Pick<EchoDecision, 'reason'>,
  sender: EchoSender,
  modeOf: (flag: DecisionFlag) => FilterMode
): boolean {
  return DROP_REASONS.has(d.reason) && modeOf(decisionFlag(d.reason, sender)) === 'enforce';
}

function pathStartsWith(p: Path, prefix: Path): boolean {
  if (prefix.length > p.length) return false;
  for (let i = 0; i < prefix.length; i++) if (segmentKey(p[i]) !== segmentKey(prefix[i])) return false;
  return true;
}

/**
 * The incoming doc with the current value kept at every given path: the leaf ops from `current` to `incoming`, minus
 * the ops at or under one of `paths`, applied to `current` (copy-on-write), with incoming's key order. A membership
 * path keeps or leaves out the whole element; an `@order` op stays (keys of elements that are not there are ignored).
 * Ops that cannot apply are counted in `skipped` and change nothing.
 */
export function keepCurrentAt<T extends Record<string, unknown>>(
  current: T,
  incoming: T,
  paths: ReadonlyArray<Path>
): { doc: T; dropped: number; skipped: number } {
  if (!paths.length) return { doc: incoming, dropped: 0, skipped: 0 };
  const ops = diffLeaves(current, incoming);
  const kept = ops.filter((op) => !paths.some((p) => pathStartsWith(op.p, p)));
  const res = applyOps(current, kept);
  return { doc: alignKeyOrder(res.doc, incoming), dropped: ops.length - kept.length, skipped: res.skipped.length };
}

// -------------------------------------------------------------------------------------------------------------------
// remote orders (§2.6 step 5, critique D5 and M9d): REMOTE_*_COMMAND_JSON
// -------------------------------------------------------------------------------------------------------------------

export const REMOTE_COMMAND_KEY = /^REMOTE_[A-Z0-9_]+_COMMAND_JSON$/;
/** the enqueue's limit (server.ts enqueueRemoteGeminiStageFromDoc): an older order never runs */
export const REMOTE_COMMAND_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export interface ParsedCommand {
  commandId: string;
  requestedAt: number;
  cmd: Record<string, unknown>;
}

/** A command JSON string (or object) with a commandId; null otherwise. Never throws. */
export function parseCommand(raw: unknown): ParsedCommand | null {
  let cmd: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      cmd = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(cmd)) return null;
  const c = cmd as Record<string, unknown>;
  const commandId = typeof c.commandId === 'string' ? c.commandId : '';
  if (!commandId) return null;
  const requestedAt = Number(c.requestedAt) || 0;
  return { commandId, requestedAt, cmd: c };
}

/** The ACK key of a command key (REMOTE_X_COMMAND_JSON → REMOTE_X_ACK_ID). */
export function ackKeyOf(commandKey: string): string {
  return commandKey.replace(/_COMMAND_JSON$/, '_ACK_ID');
}

/**
 * A changed REMOTE_*_COMMAND_JSON: `new` only with a different commandId AND a newer requestedAt than the stored one;
 * anything else is an echo of an order already known. For a new order, the status the server would derive with the
 * enqueue's own acceptance checks (a refused order gets `failed`, never `running`).
 */
export function classifyCommand(
  key: string,
  currentRaw: unknown,
  incomingRaw: unknown,
  opts: { nowMs: number; ackId?: unknown }
): { kind: 'new' | 'echo'; derived?: string } | null {
  const inc = parseCommand(incomingRaw);
  if (!inc) return null;
  const cur = parseCommand(currentRaw);
  const isNew = !cur || (inc.commandId !== cur.commandId && inc.requestedAt > cur.requestedAt);
  if (!isNew) return { kind: 'echo' };
  let derived = 'running';
  if (typeof opts.ackId === 'string' && opts.ackId === inc.commandId) derived = 'failed: ya procesada';
  else if (!inc.requestedAt || opts.nowMs - inc.requestedAt > REMOTE_COMMAND_MAX_AGE_MS) derived = 'failed: más de 2 h';
  else if (key === 'REMOTE_GEMINI_STAGE_COMMAND_JSON' && !inc.cmd.prompt) derived = 'failed: sin prompt';
  return { kind: 'new', derived };
}

function dataOf(doc: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(doc)) return out;
  for (const k of Object.keys(doc)) {
    if (k === 'rev' || k.startsWith('_')) continue;
    out[k] = (doc as Record<string, unknown>)[k];
  }
  return out;
}

function isEmptyValue(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

function lastStringSegment(p: Path): string {
  for (let i = p.length - 1; i >= 0; i--) if (typeof p[i] === 'string') return p[i] as string;
  return '';
}

/** The newest rev whose commit set `updatedAt` to the body's value; failing that, the newest one committed by then. */
function revAtUpdatedAt(input: EchoInput): { k: number; source: KSource } | null {
  return kAtUpdatedAt(input.index, input.docId, input.bodyUpdatedAt, input.currentRev);
}

/**
 * The rev a copy's `updatedAt` points at: the commit that set `updatedAt` to that value, else the newest commit made by
 * then. Used for rev-less agents, and (P2.1 L2) as the second K measured for unstamped GitHub copies.
 */
export function kAtUpdatedAt(
  index: EchoIndex,
  docId: string,
  u: unknown,
  /** entries above it are the checked write's own commit (the check runs after it): never a base */
  maxRev = Infinity
): { k: number; source: 'updatedAt' | 'updatedAt-time' } | null {
  if (typeof u !== 'string' || !u) return null;
  const entries = index.entries(docId, ['updatedAt']).filter((e) => e.rev <= maxRev);
  const h = hashValue(u);
  let best = -1;
  for (const e of entries) if (e.nh === h && e.rev > best) best = e.rev;
  if (best >= 0) return { k: best, source: 'updatedAt' };
  const t = Date.parse(u);
  if (!Number.isFinite(t)) return null;
  for (const e of entries) if (e.at <= t && e.rev > best) best = e.rev;
  return best >= 0 ? { k: best, source: 'updatedAt-time' } : null;
}

/** §2: K, or fill-only when the sender gives no base at all. */
export function senderK(input: EchoInput): Pick<EchoResult, 'k' | 'kSource' | 'fillOnly' | 'aboveCurrent'> {
  const r = input.rev;
  const usable = typeof r === 'number' && Number.isFinite(r) && r <= input.currentRev;
  const aboveCurrent = r !== undefined && r !== null && !usable;
  const firstBoot = Number(input.firstBootSeq) || 0;
  if (usable) {
    const kSource: KSource =
      input.sender !== 'github-pages' ? 'bodyRev' : parseStamp(input.stamp) ? 'remoteRev' : 'remoteRev-unstamped';
    return { k: r as number, kSource, fillOnly: false, aboveCurrent };
  }
  if (input.sender === 'agent') {
    const at = revAtUpdatedAt(input);
    // The store-start horizon never turns into fill-only: entries older than the index keeps are simply not there.
    if (at && at.k >= firstBoot) return { k: at.k, kSource: at.source, fillOnly: false, aboveCurrent };
    return { k: firstBoot, kSource: 'first-boot', fillOnly: false, aboveCurrent };
  }
  if (input.sender === 'tab' && input.hasPutInfo && Array.isArray(input.patchKeys) && input.patchKeys.length) {
    return { k: firstBoot, kSource: 'store-start', fillOnly: false, aboveCurrent };
  }
  return { k: null, kSource: input.sender === 'github-pages' ? 'no-remote-rev' : 'no-rev-full', fillOnly: true, aboveCurrent };
}

/** §2.10 lossy-projection artifacts: incoming[p] is a cut-down copy of current[p], not an edit. */
export function isLossyArtifact(op: LeafOp, current: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  const seg = lastStringSegment(op.p);
  const pv = op.pv;
  const nv = op.nv;
  const blank = nv === undefined || nv === '' || nv === null;
  if (seg === 'compiledMasterPrompt' && typeof pv === 'string' && typeof nv === 'string') {
    if (nv.length <= 200 && pv.length > nv.length && pv.startsWith(nv)) return true;
  }
  if (seg === 'videoFrames' && nv === undefined && pv !== undefined) return true;
  if (typeof pv === 'string' && blank) {
    if (pv.startsWith('data:')) return true;
    if (/audio/i.test(seg) && (/^(blob:|file:)/.test(pv) || /\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(pv))) return true;
  }
  if (op.k === 'remove' && JSON.stringify(op.p).includes('tts-folder-')) return true;
  if (op.p[0] === 'rawClipsText' && incoming.rawClipsText === '' && Array.isArray(current.clips)) {
    if (current.clips.some((c) => isPlainObject(c) && (!isEmptyValue(c.imagePrompt) || !isEmptyValue(c.videoPrompt)))) return true;
  }
  if (op.p[0] === 'capcutRawSrt' && nv === '' && !isEmptyValue(current.correctedSrt)) return true;
  return false;
}

/** Paths the client normalizer rewrites (§2.10): a change there may be a normalized echo, which P2.1 only counts. */
export function isNormalizerPath(p: Path): boolean {
  const seg = lastStringSegment(p);
  if (p[0] === 'rawClipsText') return true;
  if (/audio/i.test(seg) || /metadata/i.test(seg)) return true;
  return ['videoPrompt', 'operationalHeader', 'correctedSrt', 'UBICACION_INTRO_MARCA', 'compiledMasterPrompt', 'productionType'].includes(seg);
}

function isServerOwnedPath(p: Path): boolean {
  if (p.length === 1 && p[0] === 'rev') return true;
  return p[0] === 'promptConfig' && typeof p[1] === 'string' && isServerOwnedPromptKey(p[1]);
}

/** The normalized echo runs only when the body's normalizer is the server's own build (§2.10 «Same build only»). */
function normalizerMatches(input: EchoInput): boolean {
  return (
    typeof input.normalizerId === 'string' &&
    !!input.normalizerId &&
    input.normalizerId === input.serverNormalizerId &&
    typeof input.normalizedValueAt === 'function'
  );
}

function containerOf(p: Path): string {
  return p.length > 1 && typeof p[0] === 'string' ? p[0] : TOP;
}

/** Pure: the decisions for one write. Never throws on malformed `_k`/rev; never changes current or incoming. */
/** own-superseded looks back this far (the reordering of a tab's saves takes seconds; a retry about 60 s). */
export const OWN_SUPERSEDED_WINDOW_MS = 5 * 60 * 1000;

export function checkStaleEcho(input: EchoInput): EchoResult {
  const kInfo = senderK(input);
  const current = dataOf(input.current);
  const incoming = dataOf(input.incoming);
  const remote = input.remote === undefined ? null : dataOf(input.remote);
  const stamp: CopyStamp | null = parseStamp(input.stamp);
  const kn = knownLineages(stamp);
  // own-superseded trusts only a stamp written together with the body's updatedAt (as the journal's lin/lseq do): an
  // old bundle may carry a stamp along unchanged
  const stampTrusted = isTrustworthy(
    stamp,
    input.bodyUpdatedAt !== undefined ? input.bodyUpdatedAt : remote ? (remote as Record<string, unknown>).updatedAt : undefined
  );
  // own-superseded, doc level: a later save of the same tab lineage (higher seq) is already in, recent: every save
  // journals updatedAt, so this catches it even when that save left this body's paths as they were (type, then undo).
  // Tabs only (GitHub input is ingested in order; agents keep their own rules), a trusted stamp, within 5 minutes
  // (the reordering is seconds; a retry lasts about 60 s), so a lineage id shared by two page instances cannot
  // drop a change made long after.
  let ownNewerDoc: EchoIndexEntry | undefined;
  const ownWindowFrom = (input.nowMs ?? Date.now()) - OWN_SUPERSEDED_WINDOW_MS;
  const ownLater = (e: EchoIndexEntry) =>
    !!stamp && e.lin === stamp.lin && typeof e.lseq === 'number' && e.lseq > stamp.seq && e.rev <= input.currentRev && e.at >= ownWindowFrom;
  const ownRule = !!stamp && stampTrusted && input.sender === 'tab';
  if (ownRule) ownNewerDoc = input.index.entries(input.docId, ['updatedAt']).find(ownLater);
  const firstBoot = Number(input.firstBootSeq) || 0;
  const only = Array.isArray(input.patchKeys) && input.patchKeys.length ? new Set(input.patchKeys) : null;
  const decisions: EchoDecision[] = [];
  let checked = 0;

  for (const op of diffLeaves(current, incoming)) {
    const top = op.p[0];
    if (typeof top !== 'string') continue;
    // own-superseded (doc level) also keeps the newer save's updatedAt: a late save never moves the doc's time back
    const lateUpdatedAt = !!ownNewerDoc && op.p.length === 1 && top === 'updatedAt';
    if (only && !only.has(top) && !lateUpdatedAt) continue;
    // GitHub input: only values that came from the remote copy (not ones the merge built) are the remote's.
    if (remote && hashValue(getLeafValue(remote, op.p)) !== hashValue(op.nv)) continue;
    checked++;
    const valueHash = hashValue(op.nv);
    const decide = (reason: EchoReason, e?: EchoIndexEntry) =>
      decisions.push({ path: op.p, reason, valueHash, ...(e ? { matchedRev: e.rev, matchedOriginKey: e.originKey } : {}) });

    if (isServerOwnedPath(op.p)) {
      decide('server-owned');
      continue;
    }
    if (op.p.length === 2 && op.p[0] === 'promptConfig' && typeof op.p[1] === 'string' && REMOTE_COMMAND_KEY.test(op.p[1])) {
      const pcCur = isPlainObject(current.promptConfig) ? (current.promptConfig as Record<string, unknown>) : {};
      const cls = classifyCommand(op.p[1], op.pv, op.nv, { nowMs: input.nowMs ?? Date.now(), ackId: pcCur[ackKeyOf(op.p[1])] });
      if (cls) {
        decisions.push({
          path: op.p,
          reason: cls.kind === 'new' ? 'command-new' : 'command-echo',
          valueHash,
          ...(cls.derived ? { note: cls.derived } : {}),
        });
        continue;
      }
    }
    if (ownNewerDoc) {
      decide('own-superseded', ownNewerDoc);
      continue;
    }
    if (isLossyArtifact(op, current, incoming)) {
      decide('lossy');
      continue;
    }
    if (kInfo.fillOnly) {
      if (!isEmptyValue(op.pv)) decide('fill-only');
      continue;
    }
    const keff = keffFor(kInfo.k as number, stamp, containerOf(op.p), firstBoot);
    // Entries above currentRev are this write's own commit (the caller may run after it): never unseen.
    const unseen = input.index
      .entriesAfter(input.docId, op.p, keff)
      .filter((e) => e.rev <= input.currentRev && !isOwnEntry(kn, e));
    if (!unseen.length) continue;

    // A save of this same lineage with a higher seq already changed this path: the copy that wrote it was built after
    // this one (a tab's working copy only moves forward), so this value can only be older (12/18/2026: keystroke PUTs
    // that reached the server out of order left «prueba P» over «prueba P5b»).
    if (ownRule) {
      const newerOwn = unseen.find(ownLater);
      if (newerOwn) {
        decide('own-superseded', newerOwn);
        continue;
      }
    }

    if (op.k === 'insert') {
      // The body has an element the store does not: removed elsewhere after the sender's base?
      const removal = unseen.find((e) => e.nh === ABSENT_HASH);
      if (!removal) continue;
      const versions = new Set<string>();
      for (const e of unseen) {
        if (e.ph !== ABSENT_HASH) versions.add(e.ph);
        if (e.nh !== ABSENT_HASH) versions.add(e.nh);
        for (const m of e.mids || []) {
          if (m.ph !== ABSENT_HASH) versions.add(m.ph);
          if (m.nh !== ABSENT_HASH) versions.add(m.nh);
        }
      }
      if (!versions.has(valueHash) && input.valueAt) {
        // The version the sender held at its base (field edits before the removal never hashed the whole element).
        try {
          const atK = input.valueAt(op.p, keff);
          if (atK !== undefined) versions.add(hashValue(atK));
        } catch {
          /* unknown: classified without it */
        }
      }
      if (!versions.has(valueHash) && normalizerMatches(input)) {
        // L3: the sender's view of the element may differ from the stored one only by its normalizer (an engine tag)
        try {
          const n = input.normalizedValueAt!(op.p, keff);
          if (n && n !== 'not-exact' && n.value !== undefined) versions.add(hashValue(n.value));
        } catch {
          /* unknown */
        }
      }
      decide(versions.has(valueHash) ? 'membership-drop' : 'removed-edited-here', removal);
      continue;
    }
    if (op.k === 'remove') {
      // The body lacks an element the store has: added elsewhere after the sender's base?
      const added = unseen.find((e) => e.ph === ABSENT_HASH);
      if (added) decide('membership-reinsert', added);
      continue;
    }
    const echo = unseen.find((e) => e.ph === valueHash || (e.mids || []).some((m) => m.ph === valueHash || m.nh === valueHash));
    if (echo) {
      decide(input.sender === 'agent' && kInfo.kSource === 'first-boot' ? 'agent-no-base' : 'raw-echo', echo);
      continue;
    }
    if (!isNormalizerPath(op.p)) continue;
    if (!normalizerMatches(input)) {
      decide('normalizer-mismatch');
      continue;
    }
    // L3, the normalized echo: the sender's normalizer applied to the doc at its base gives exactly this value
    let n: { value: unknown } | 'not-exact' | null = null;
    try {
      n = input.normalizedValueAt!(op.p, keff);
    } catch {
      n = null;
    }
    if (n === 'not-exact') decide('not-exact-skip');
    else if (n && hashValue(n.value) === valueHash) decide('normalized-echo', unseen[unseen.length - 1]);
  }
  return { ...kInfo, checked, decisions };
}
