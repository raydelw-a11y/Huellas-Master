/**
 * Auto-refill 3-lane queue for vertical shorts (Trailers / Viral Clips / POV) — Raydel 12/30/2026 11:13 AM.
 *
 * Keeps all 3 generation lanes (`FLOW`, `VIDS`, `GEMINI`) continuously fed without waiting for an agent
 * to wake up, while enforcing strict safety invariants:
 * - Hot switch OFF by default (`cola-tres-vias-activa`), overridden immediately by kill-switch (`cola-tres-vias-apagada`),
 *   re-checked before EVERY individual lane launch.
 * - ONLY accepts explicitly authorized items (`authorized: true`, `authorizedBy`, mandatory recipe `baseAt`)
 *   and re-validates authorization + attempt cap on boot recovery AND before every dispatch.
 * - Deduplicates active items by `(targetKey, baseAt, what, only)` so the same job cannot exceed the retry cap.
 * - NEVER publishes or uploads anything (scene generation only; never touches `doc-store` or `documentaries.json`).
 * - Fails CLOSED on missing/corrupt/stale Mac load telemetry (green `pressure === 1` or yellow cloud `pressure === 2`
 *   with `memLevel >= 35`, `swapMB < 100`, `apiMs < 200`, `heavyJobs.length === 0`, no local Blender/ffmpeg;
 *   hard brake on `pressure === 4`, `memLevel < 25`, `apiMs >= 200`, `swapMB >= 250`, or `heavyJobs.length > 0`)
 *   and respects per-lane pauses.
 * - Respects Flow credit caps by dispatching exclusively through the server's own guarded `runPovShots` launcher,
 *   and NEVER auto-retries a paid or uncertain Flow submission (`nonRetryable: true` -> `needs_attention`).
 * - Persists `running` state strictly BEFORE launching (aborts launch if atomic write fails).
 * - Cancelling a running item actively stops the underlying scene generation (`cancelRunningItem` -> `stopPovShots`).
 * - Maximum 1 automatic retry per free/retryable item (2 total attempts); after that marks `needs_attention` + alert.
 * - Tracks idle time per lane and raises a throttled alert if a non-paused lane stays idle >= 10 min while work is active/queued.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ShortLane = 'FLOW' | 'VIDS' | 'GEMINI';
export const ALL_SHORT_LANES: readonly ShortLane[] = ['FLOW', 'VIDS', 'GEMINI'] as const;

export type ShortPieceKind =
  | 'viral_clip'
  | 'trailer'
  | 'pov_contemplative'
  | 'did_you_know'
  | 'format_explorer';

/**
 * 5-slot repeating wheel (Raydel 12/30/2026 02:15 PM + 02:27 PM):
 * 1) viral_clip  2) viral_clip  3) trailer (rotates 1->2->3->4->1)  4) pov_contemplative  5) did_you_know
 * Format Explorer stays outside the wheel (jumps next when Raydel asks for one).
 * Documentaries rotate one-by-one: never two new pieces in a row from the same documentary.
 */
export const SHORT_QUEUE_WHEEL_KINDS: readonly Exclude<ShortPieceKind, 'format_explorer'>[] = [
  'viral_clip',
  'viral_clip',
  'trailer',
  'pov_contemplative',
  'did_you_know',
] as const;

export type ShortTrailerType = 1 | 2 | 3 | 4;

export interface ShortQueueWheelState {
  nextIndex: number;
  nextTrailerSlot: ShortTrailerType;
  /** Fixed documentary rotation list (Raydel 12/30/2026 02:35 PM): every doc gets 1 vertical before any doc repeats. */
  docOrder: string[];
  /** Docs that already had their turn in the current full cycle; resets once every doc in `docOrder` has run. */
  docsUsedInCycle: string[];
  nextDocIndex: number;
  lastDocId: string;
  countedTargets: string[];
}

export interface ShortQueueWheelPlan {
  wheelIndex: number;
  turnPositionLabel: string;
  expectedKind: Exclude<ShortPieceKind, 'format_explorer'>;
  expectedTrailerSlot: ShortTrailerType | null;
  nextDocId: string | null;
  avoidDocId: string | null;
  remainingDocsInCycle: string[];
  wheelOrder: readonly Exclude<ShortPieceKind, 'format_explorer'>[];
}

export type ShortLaneQueueStatus = 'queued' | 'running' | 'done' | 'needs_attention' | 'cancelled';

export interface ShortLaneQueueItem {
  id: string;
  docId: string;
  clipId?: string;
  slot?: number;
  pieceKind?: ShortPieceKind;
  label?: string;
  only?: number[];
  what?: 'review';
  baseAt: number;
  expectedMarks?: Record<string, string>;
  preferredLane: 'auto' | ShortLane;
  allowedLanes: ShortLane[];
  /** True when the item's lane(s) were explicitly rerouted (manually or via VIDS daily quota free-first fallback). */
  laneOverride?: boolean;
  /** Distinguishes manual reroutes from temporary automatic quota reroutes so auto-reroutes restore when the lane unpauses. */
  laneOverrideSource?: 'manual' | 'vids_quota' | 'gemini_quota';
  /** Tracks all currently active automatic quota reroutes on this item (e.g. VIDS -> GEMINI -> FLOW) without overwriting original preQuota* auth. */
  activeQuotaReroutes?: Array<'vids_quota' | 'gemini_quota'>;
  /** Timestamp of the active VIDS quota-exhaustion window when a manual FLOW reroute was authorized. */
  manualOverrideVidsQuotaUpdatedAt?: number;
  preQuotaAllowedLanes?: ShortLane[];
  preQuotaPreferredLane?: 'auto' | ShortLane;
  preQuotaLaneOverride?: boolean;
  preQuotaLaneOverrideSource?: 'manual';
  authorized: true;
  authorizedBy: string;
  priority: number;
  /** Position in La Cola (`cola.json` `order` ascending) when enqueued from the unified Cola order. */
  colaOrder?: number;
  colaId?: string;
  status: ShortLaneQueueStatus;
  attempts: number;
  maxAttempts: number;
  assignedLane?: ShortLane;
  enqueuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Who cancelled this item: only explicit `'raydel'` cancellations block auto-refill for this targetBaseKey. */
  cancelledBy?: 'raydel' | 'agent' | 'system';
  retryAfterMs?: number;
  lastError?: string;
}

export interface ShortLaneQueueAlert {
  id: string;
  kind: 'lane_idle' | 'item_needs_attention' | 'refill_blocked';
  lane?: ShortLane;
  itemId?: string;
  idleMinutes?: number;
  message: string;
  atMs: number;
}

export type ShortLaneBlockedReasonKind = 'needs_attention' | 'cancelled_by_raydel' | 'cancelled_unknown';

export interface ShortLaneAutoRefillContext {
  freeLanes: ShortLane[];
  wheel: ShortQueueWheelState;
  nextWheel: ShortQueueWheelPlan;
  runningDocIds: string[];
  queuedTargetBaseKeys: string[];
  existingTargetBaseKeys: string[];
  /** Exact reason each blocked `targetKey|baseAt` cannot be auto-refilled (never attributes `needs_attention` to Raydel). */
  blockedReasonByTbKey?: Record<string, ShortLaneBlockedReasonKind>;
  pausedLanes?: ShortLane[];
  vidsQuotaExhausted?: boolean;
  reroutedAllowedLanesByTbKey?: Record<string, ShortLane[]>;
}

export interface ShortLaneRefillBlockedInfo {
  freeLanes: ShortLane[];
  nextWheel: ShortQueueWheelPlan;
  runningDocIds: string[];
  reason: string;
  atMs: number;
}

export interface MacLoadGateSnapshot {
  ok: boolean;
  reason?: string;
  pressure?: number;
  memLevel?: number;
  swapMB?: number;
  apiMs?: number;
  load1?: number;
  heavyJobsCount?: number;
  blenderRunning?: boolean;
  ffmpegRunning?: boolean;
  yellowCloudAllowed?: boolean;
}

export interface ShortLaneQueuePersist {
  version: 1;
  pausedLanes: Record<ShortLane, { paused: boolean; reason: string; updatedAt: number; quotaExhausted?: boolean; autoResumeAtMs?: number }>;
  wheel: ShortQueueWheelState;
  items: ShortLaneQueueItem[];
  alerts: ShortLaneQueueAlert[];
}

export interface EnqueueShortLaneInput {
  id?: string;
  docId: string;
  clipId?: string;
  slot?: number;
  pieceKind?: ShortPieceKind;
  label?: string;
  only?: number[];
  what?: 'review';
  baseAt: number;
  expectedMarks?: Record<string, string>;
  preferredLane?: 'auto' | ShortLane;
  allowedLanes?: ShortLane[];
  authorized: boolean;
  authorizedBy: string;
  priority?: number;
  colaOrder?: number;
  colaId?: string;
}

export interface ShortLaneQueueDeps {
  queueFile?: string;
  enableSwitchPath?: string;
  killSwitchPath?: string;
  /** Default fixed documentary rotation order applied automatically whenever persisted `docOrder` is empty. */
  defaultDocOrder?: readonly string[];
  idleAlertMs?: number;
  retryCooldownMs?: number;
  watchdogMs?: number;
  refillAlertCooldownMs?: number;
  now?: () => number;
  getLaneBusy: (lane: ShortLane) => string | null;
  /** Optional structured source of all documentary IDs currently generating scenes across all lanes (including multi-slot Vids). */
  getActiveDocIds?: () => string[];
  /** Optional automatic refill provider invoked when >=1 lane is free and nothing queued can run. */
  discoverRefillCandidates?: (
    ctx: ShortLaneAutoRefillContext
  ) =>
    | EnqueueShortLaneInput[]
    | {
        candidates: EnqueueShortLaneInput[];
        blockedReason?: string;
        blockedOrder?: number | null;
        haltDispatch?: boolean;
        liveColaOrdersById?: Record<string, number>;
        publishedTargetKeys?: string[];
        queuedBindings?: Array<{
          targetBaseKey: string;
          colaId: string;
          colaOrder: number;
          allowedLanes: ShortLane[];
        }>;
        liveColaExpectedTargetBaseById?: Record<string, string>;
        firstUnqueuedPendingOrder?: number | null;
      }
    | Promise<
        | EnqueueShortLaneInput[]
        | {
            candidates: EnqueueShortLaneInput[];
            blockedReason?: string;
            blockedOrder?: number | null;
            haltDispatch?: boolean;
            liveColaOrdersById?: Record<string, number>;
            publishedTargetKeys?: string[];
            queuedBindings?: Array<{
              targetBaseKey: string;
              colaId: string;
              colaOrder: number;
              allowedLanes: ShortLane[];
            }>;
            liveColaExpectedTargetBaseById?: Record<string, string>;
            firstUnqueuedPendingOrder?: number | null;
          }
      >;
  /** Optional callback notified (throttled) whenever free lanes remain unfilled even after auto-refill. */
  onRefillBlocked?: (info: ShortLaneRefillBlockedInfo) => void;
  checkMacLoad: () => MacLoadGateSnapshot | Promise<MacLoadGateSnapshot>;
  dispatchToLane: (
    item: ShortLaneQueueItem,
    lane: ShortLane,
    ctx: {
      pausedLanes: Record<ShortLane, boolean>;
      vidsQuotaExhausted?: boolean;
      manualFlowPeopleOverride?: boolean;
      manualFlowPeopleWaitingForHead?: boolean;
    }
  ) => Promise<
    | { ok: true; waitCompletion: Promise<{ ok: boolean; error?: string; nonRetryable?: boolean }> }
    | { ok: false; error: string; retryable?: boolean; deferred?: boolean }
  >;
  cancelRunningItem?: (item: ShortLaneQueueItem) => void;
  /** Optional server-side validator confirming the queued item matches a real recipe/authorization on disk. */
  validateItem?: (item: ShortLaneQueueItem) => { ok: true } | { ok: false; reason: string };
  onAlert?: (alert: ShortLaneQueueAlert) => void;
  log?: (msg: string) => void;
}

const DEFAULT_STORE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
export const DEFAULT_SHORT_LANE_QUEUE_FILE = path.join(DEFAULT_STORE_DIR, 'short-lane-queue.json');
export const DEFAULT_SHORT_LANE_ENABLE_SWITCH = path.join(DEFAULT_STORE_DIR, 'cola-tres-vias-activa');
export const DEFAULT_SHORT_LANE_KILL_SWITCH = path.join(DEFAULT_STORE_DIR, 'cola-tres-vias-apagada');

const MAX_PERSISTED_ALERTS = 60;
const MAX_TERMINAL_ITEMS = 120;
const MAX_ALLOWED_ATTEMPTS = 2; // 1 initial attempt + max 1 automatic retry
const MAX_TELEMETRY_AGE_MS = 5 * 60 * 1000;

function isSwitchFileOn(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8').trim().toLowerCase();
    if (raw === '0' || raw === 'off' || raw === 'false' || raw === 'no') return false;
    return true;
  } catch {
    return false;
  }
}

export function isShortLaneQueueEnabled(
  enableSwitchPath = DEFAULT_SHORT_LANE_ENABLE_SWITCH,
  killSwitchPath = DEFAULT_SHORT_LANE_KILL_SWITCH
): boolean {
  if (isSwitchFileOn(killSwitchPath)) return false;
  return isSwitchFileOn(enableSwitchPath);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeLane(raw: unknown): ShortLane | null {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'FLOW' || s === 'VIDS' || s === 'GEMINI') return s;
  return null;
}

export function normalizeShortPieceKind(raw: unknown): ShortPieceKind | null {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'viral_clip' || s === 'viral' || s === 'clip') return 'viral_clip';
  if (s === 'trailer' || s === 'tráiler') return 'trailer';
  if (s === 'pov_contemplative' || s === 'pov' || s === 'pov_contemplativo') return 'pov_contemplative';
  if (s === 'did_you_know' || s === 'dyk' || s === 'sabias_que') return 'did_you_know';
  if (s === 'format_explorer' || s === 'explorer') return 'format_explorer';
  return null;
}

export function trailerSlotToType(slot: unknown): ShortTrailerType {
  const n = Math.floor(Number(slot));
  return Number.isInteger(n) && n >= 1 ? ((((n - 1) % 4) + 1) as ShortTrailerType) : 1;
}

export function inferPieceKindOfItem(item: Pick<ShortLaneQueueItem, 'pieceKind' | 'clipId' | 'slot'>): ShortPieceKind {
  if (item.pieceKind) return item.pieceKind;
  if (!item.clipId && Number.isInteger(Number(item.slot)) && Number(item.slot) >= 1) return 'trailer';
  return 'viral_clip';
}

export function emptyShortQueueWheel(): ShortQueueWheelState {
  return {
    nextIndex: 0,
    nextTrailerSlot: 1,
    docOrder: [],
    docsUsedInCycle: [],
    nextDocIndex: 0,
    lastDocId: '',
    countedTargets: [],
  };
}

export function planNextWheelSlot(wheel: ShortQueueWheelState, runningDocIds?: ReadonlySet<string>): ShortQueueWheelPlan {
  const idx = ((Math.floor(Number(wheel?.nextIndex) || 0) % SHORT_QUEUE_WHEEL_KINDS.length) + SHORT_QUEUE_WHEEL_KINDS.length) % SHORT_QUEUE_WHEEL_KINDS.length;
  const expectedKind = SHORT_QUEUE_WHEEL_KINDS[idx];
  const rawSlot = Math.floor(Number(wheel?.nextTrailerSlot) || 1);
  const trailerSlot: ShortTrailerType = rawSlot >= 1 && rawSlot <= 4 ? (rawSlot as ShortTrailerType) : 1;
  const docs = Array.isArray(wheel?.docOrder) ? wheel.docOrder.filter((d) => typeof d === 'string' && d.trim()) : [];
  const usedSet = new Set(Array.isArray(wheel?.docsUsedInCycle) ? wheel.docsUsedInCycle.map((d) => String(d || '').trim()).filter(Boolean) : []);
  const avoidDocId = String(wheel?.lastDocId || '').trim() || null;
  const remaining = docs.filter((d) => !usedSet.has(d));
  const effectiveRemaining = remaining.length > 0 ? remaining : docs;
  const notRunning = runningDocIds && runningDocIds.size > 0
    ? effectiveRemaining.filter((d) => !runningDocIds.has(d))
    : effectiveRemaining;
  let nextDocId: string | null = null;
  if (notRunning.length > 0) {
    nextDocId =
      notRunning.find((d) => !avoidDocId || notRunning.length === 1 || d !== avoidDocId) ||
      notRunning[0];
  }
  return {
    wheelIndex: idx,
    turnPositionLabel: `${idx + 1}/${SHORT_QUEUE_WHEEL_KINDS.length}`,
    expectedKind,
    expectedTrailerSlot: expectedKind === 'trailer' ? trailerSlot : null,
    nextDocId,
    avoidDocId,
    remainingDocsInCycle: effectiveRemaining,
    wheelOrder: SHORT_QUEUE_WHEEL_KINDS,
  };
}

export function targetKeyOfItem(item: Pick<ShortLaneQueueItem, 'docId' | 'clipId' | 'slot'>): string {
  const docId = String(item.docId || '').trim();
  const clipId = String(item.clipId || '').trim();
  if (clipId) return `${docId}#${clipId}`;
  const slot = Number(item.slot);
  return `${docId}~${Number.isInteger(slot) && slot >= 1 ? slot : 1}`;
}

export interface ExtractedBusyTarget {
  docId: string;
  tid: string;
  isReview: boolean;
}

/**
 * Extracts ALL structured documentary targets (`doc-...` or `texto-...`, with optional `#clipId` / `~slot` / `_slot`
 * and optional `:REVIEW`/`:VIDEO`/`:IMAGE` suffix) from a lane busy string, enabling exact `tid` comparison
 * (so Trailer 1 `doc-15` never collides with viral `doc-15#vc-1` or Trailer 2 `doc-15_2`) and accurate `:REVIEW` filtering.
 */
export function extractBusyTargets(busyReason: string | null | undefined): ExtractedBusyTarget[] {
  const s = String(busyReason || '').trim();
  if (!s) return [];
  const out: ExtractedBusyTarget[] = [];
  const re = /\b((?:doc|texto)-[A-Za-z0-9_-]+(?:[#~][A-Za-z0-9_.-]+)?)(:[A-Za-z0-9_-]+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const tid = m[1];
    const suffix = m[2] || '';
    const isReview = /^:REVIEW$/i.test(suffix);
    const docId = tid.replace(/[#~].*$/, '').replace(/_\d+$/, '');
    out.push({ docId, tid, isReview });
  }
  return out;
}

/**
 * Computes the exact UTC timestamp (ms) of the next Google Vids monthly quota reset:
 * 1st of the next calendar month at 00:00:00 America/Los_Angeles (= 03:00 AM America/New_York).
 */
export function nextVidsMonthlyResetMs(nowMs: number): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const partsOf = (ms: number) => {
    const map: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return map;
  };
  const cur = partsOf(safeNow);
  const nextYear = cur.month === 12 ? cur.year + 1 : cur.year;
  const nextMonth = cur.month === 12 ? 1 : cur.month + 1;
  // 00:00 America/Los_Angeles is either 07:00 UTC (PDT) or 08:00 UTC (PST)
  for (const utcHour of [7, 8]) {
    const cand = Date.UTC(nextYear, nextMonth - 1, 1, utcHour, 0, 0, 0);
    const p = partsOf(cand);
    if (p.year === nextYear && p.month === nextMonth && p.day === 1 && p.hour === 0) {
      return cand;
    }
  }
  return Date.UTC(nextYear, nextMonth - 1, 1, 8, 0, 0, 0);
}

/**
 * Computes the exact UTC timestamp (ms) of the next Gemini daily video quota reset:
 * next calendar day at 00:00:00 America/Los_Angeles (= 03:00 AM America/New_York).
 */
export function nextGeminiDailyResetMs(nowMs: number): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const partsOf = (ms: number) => {
    const map: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return map;
  };
  const cur = partsOf(safeNow);
  const nextDayUtc = new Date(Date.UTC(cur.year, cur.month - 1, cur.day + 1, 12, 0, 0, 0));
  const ty = nextDayUtc.getUTCFullYear();
  const tm = nextDayUtc.getUTCMonth() + 1;
  const td = nextDayUtc.getUTCDate();
  for (const utcHour of [7, 8]) {
    const cand = Date.UTC(ty, tm - 1, td, utcHour, 0, 0, 0);
    const p = partsOf(cand);
    if (p.year === ty && p.month === tm && p.day === td && p.hour === 0) {
      return cand;
    }
  }
  return Date.UTC(ty, tm - 1, td, 8, 0, 0, 0);
}

/** Matches unambiguous Gemini web video daily-quota / Create-video-blocked errors (never Vids/Flow). */
export function isGeminiVideoQuotaErrorMessage(errorMsg: string): boolean {
  const s = String(errorMsg || '');
  if (/\bvids\b|\bflow\b/i.test(s) && !/\bgemini\b/i.test(s)) return false;
  return /cuota diaria de video en gemini agotada|gemini lleg[oó] a su l[ií]mite de uso|no se pudo activar\s+[«"']?create video[»"']?\s+en gemini|\bgemini\s+video\s+quota\s+(?:exhausted|exceeded)\b/i.test(
    s
  );
}

/** Matches unambiguous Google Vids quota exhaustion provider errors (must reference Vids or Vids remaining-seconds limit). */
export function isVidsQuotaErrorMessage(errorMsg: string): boolean {
  const s = String(errorMsg || '');
  if (/\bgemini\b|\bflow\b/i.test(s) && !/\bvids\b/i.test(s)) return false;
  return /cuota (?:mensual|diaria) de google vids agotada|vids lleg[oó] a su l[ií]mite de uso|quedan\s+\d+\s*s\s+y\s+se\s+necesitan\s+\d+\s*s|\bvids\s+quota\s+(?:exhausted|exceeded)\b/i.test(
    s
  );
}

/**
 * Extracts ALL non-review documentary IDs (`doc-...` or `texto-...`) from a lane busy string
 * (including multi-slot Vids strings and trailer-1 forms like `pov:doc-15:REVIEW`).
 */
export function extractBusyDocIds(busyReason: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const t of extractBusyTargets(busyReason)) {
    if (!t.isReview && t.docId) out.add(t.docId);
  }
  return [...out];
}

export function extractBusyDocId(busyReason: string | null | undefined): string | null {
  return extractBusyDocIds(busyReason)[0] || null;
}

export function dedupKeyOfItem(item: Pick<ShortLaneQueueItem, 'docId' | 'clipId' | 'slot' | 'baseAt' | 'what' | 'only'>): string {
  const onlyKey = Array.isArray(item.only) && item.only.length ? [...item.only].sort((a, b) => a - b).join(',') : '*';
  return `${targetKeyOfItem(item)}|${Number(item.baseAt) || 0}|${item.what || 'gen'}|${onlyKey}`;
}

/**
 * Fail-CLOSED Mac load gate (mac-nueva.md + Skeptic #6):
 * Requires a valid, recent (<=5 min) telemetry sample with finite numeric `pressure`, `memLevel`, `swapMB`, `apiMs`,
 * an Array `heavyJobs`, AND confirmed `!blenderRunning` & `!ffmpegRunning`.
 * - Hard brake (any pressure): `pressure === 4`, `memLevel < 25`, `apiMs >= 200`, `swapMB >= 250`, `heavyJobs.length > 0`,
 *   or local `Blender`/`ffmpeg` running.
 * - Green (`pressure === 1`): allows dispatch when `swapMB < 100` (with hard brakes cleared).
 * - Yellow (`pressure === 2`): allows light cloud dispatches (`FLOW / VIDS / GEMINI`, no local ffmpeg/Blender)
 *   ONLY when `memLevel >= 35`, `swapMB < 100`, `apiMs < 200`, and `heavyJobs.length === 0`.
 */
export function readMacLoadGateFromTelemetry(
  cargaDir = path.join(DEFAULT_STORE_DIR, 'carga-mac'),
  nowMs = Date.now(),
  localHeavyCheck:
    | boolean
    | { running: boolean; checkFailed?: boolean; ffmpegRunning?: boolean; ffmpegCheckFailed?: boolean } = false
): MacLoadGateSnapshot {
  const blenderRunning = typeof localHeavyCheck === 'boolean' ? localHeavyCheck : Boolean(localHeavyCheck.running);
  const blenderFailed = typeof localHeavyCheck === 'object' && Boolean(localHeavyCheck.checkFailed);
  const ffmpegRunning = typeof localHeavyCheck === 'object' && Boolean(localHeavyCheck.ffmpegRunning);
  const ffmpegFailed = typeof localHeavyCheck === 'object' && Boolean(localHeavyCheck.ffmpegCheckFailed);
  if (blenderFailed) {
    return { ok: false, reason: 'No se pudo comprobar si Blender está en marcha (bloqueo por seguridad).', blenderRunning: true };
  }
  if (blenderRunning) {
    return { ok: false, reason: 'Blender en marcha: solo tareas muy ligeras.', blenderRunning: true };
  }
  if (ffmpegFailed) {
    return { ok: false, reason: 'No se pudo comprobar si ffmpeg está en marcha (bloqueo por seguridad).', ffmpegRunning: true };
  }
  if (ffmpegRunning) {
    return { ok: false, reason: 'ffmpeg local en marcha: freno duro para la cola de cortos.', ffmpegRunning: true };
  }
  try {
    const d = new Date(nowMs);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const file = path.join(cargaDir, `carga-${yyyy}-${mm}-${dd}.jsonl`);
    if (!fs.existsSync(file)) {
      return { ok: false, reason: 'Sin telemetría de carga de Mac hoy (bloqueo por seguridad).' };
    }
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) {
      return { ok: false, reason: 'Telemetría de carga vacía (bloqueo por seguridad).' };
    }
    const lastLine = raw.split(/\r?\n/).pop() || '';
    const sample = JSON.parse(lastLine);
    if (!sample || typeof sample !== 'object') {
      return { ok: false, reason: 'Telemetría de carga ilegible (bloqueo por seguridad).' };
    }
    // Check timestamp freshness (accepts numeric `ts`/`atMs`/`t` or ISO string `at`/`timestamp`, or file mtime as fallback)
    let sampleMs = NaN;
    for (const k of ['ts', 'atMs', 't', 'at', 'timestamp']) {
      const v = (sample as any)[k];
      if (typeof v === 'number' && Number.isFinite(v) && v > 1_000_000_000_000) {
        sampleMs = v;
        break;
      }
      if (typeof v === 'string' && v.trim()) {
        const parsed = Date.parse(v);
        if (Number.isFinite(parsed)) {
          sampleMs = parsed;
          break;
        }
      }
    }
    if (!Number.isFinite(sampleMs)) {
      return { ok: false, reason: 'Telemetría de carga sin marca de tiempo válida (bloqueo por seguridad).' };
    }
    if (sampleMs > nowMs || nowMs - sampleMs > MAX_TELEMETRY_AGE_MS) {
      return { ok: false, reason: 'Telemetría de carga fuera de ventana válida (>5 min o fecha futura; bloqueo por seguridad).' };
    }
    const rawPressure = (sample as any).pressure;
    const rawMemLevel = (sample as any).memLevel;
    const rawSwap = (sample as any).swapMB;
    const rawApi = (sample as any).apiMs;
    const rawHeavyJobs = (sample as any).heavyJobs;
    if (
      typeof rawPressure !== 'number' ||
      typeof rawMemLevel !== 'number' ||
      typeof rawSwap !== 'number' ||
      typeof rawApi !== 'number' ||
      !Number.isFinite(rawPressure) ||
      !Number.isFinite(rawMemLevel) ||
      !Number.isFinite(rawSwap) ||
      !Number.isFinite(rawApi) ||
      rawPressure < 0 ||
      rawMemLevel < 0 ||
      rawMemLevel > 100 ||
      rawSwap < 0 ||
      rawApi < 0 ||
      !Array.isArray(rawHeavyJobs)
    ) {
      return {
        ok: false,
        reason: 'Telemetría de carga incompleta o no numérica (faltan pressure/memLevel/swapMB/apiMs/heavyJobs).',
      };
    }
    const pressure = rawPressure;
    const memLevel = rawMemLevel;
    const swapMB = rawSwap;
    const apiMs = rawApi;
    const rawLoad = (sample as any).load;
    const load1 =
      Array.isArray(rawLoad) && typeof rawLoad[0] === 'number' && Number.isFinite(rawLoad[0]) && rawLoad[0] >= 0
        ? rawLoad[0]
        : typeof rawLoad === 'number' && Number.isFinite(rawLoad) && rawLoad >= 0
          ? rawLoad
          : undefined;
    const heavyJobsCount = rawHeavyJobs.length;
    const base = {
      pressure,
      memLevel,
      swapMB,
      apiMs,
      ...(load1 !== undefined ? { load1 } : {}),
      heavyJobsCount,
      blenderRunning: false,
      ffmpegRunning: false,
    };

    // Hard brakes (apply at any pressure level)
    if (heavyJobsCount > 0) {
      return { ok: false, reason: `Trabajos pesados locales en marcha (${heavyJobsCount}): freno duro.`, ...base };
    }
    if (pressure === 4) {
      return { ok: false, reason: 'Memoria en rojo (pressure 4): freno duro.', ...base };
    }
    if (memLevel < 25) {
      return { ok: false, reason: `Memoria baja (memLevel ${memLevel} < 25): freno duro.`, ...base };
    }
    if (apiMs >= 200) {
      return { ok: false, reason: `API lenta (${apiMs} ms >= 200 ms): freno duro.`, ...base };
    }
    if (swapMB >= 250) {
      return { ok: false, reason: `Swap crítico (${swapMB} MB >= 250 MB): freno duro.`, ...base };
    }
    if (pressure !== 1 && pressure !== 2) {
      return { ok: false, reason: `Memoria en presión ${pressure} no permitida (bloqueo por seguridad).`, ...base };
    }
    if (swapMB >= 100) {
      return { ok: false, reason: `Swap alto (${swapMB} MB >= 100 MB).`, ...base };
    }
    if (pressure === 2) {
      // Raydel 12/31 7:33 PM: in yellow, allow up to 2 light/medium jobs when memLevel >= 28, apiMs < 100, and load < 40
      if (memLevel < 28) {
        return { ok: false, reason: `Memoria en amarillo con memLevel ${memLevel} (< 28).`, ...base };
      }
      if (apiMs >= 100) {
        return { ok: false, reason: `API lenta en amarillo (${apiMs} ms >= 100 ms).`, ...base };
      }
      if (load1 !== undefined && load1 >= 40) {
        return { ok: false, reason: `Carga alta en amarillo (${load1.toFixed(1)} >= 40).`, ...base };
      }
      return { ok: true, ...base, yellowCloudAllowed: true };
    }
    if (load1 !== undefined && load1 >= 32) {
      return { ok: false, reason: `Carga alta (${load1.toFixed(1)} >= 32).`, ...base };
    }
    return { ok: true, ...base, yellowCloudAllowed: false };
  } catch {
    return { ok: false, reason: 'Error leyendo telemetría de carga de Mac (bloqueo por seguridad).' };
  }
}

export class ShortLaneQueue {
  private readonly queueFile: string;
  private readonly enableSwitchPath: string;
  private readonly killSwitchPath: string;
  private readonly idleAlertMs: number;
  private readonly retryCooldownMs: number;
  private readonly watchdogMs: number;
  private readonly refillAlertCooldownMs: number;
  private readonly now: () => number;
  private readonly deps: ShortLaneQueueDeps;

  private state: ShortLaneQueuePersist;
  private readonly dispatchingLanes = new Set<ShortLane>();
  private readonly dispatchingTargets = new Set<string>();
  private readonly idleSinceMs: Record<ShortLane, number | null> = { FLOW: null, VIDS: null, GEMINI: null };
  private readonly lastIdleAlertAt: Record<ShortLane, number> = { FLOW: 0, VIDS: 0, GEMINI: 0 };
  private lastRefillAt = 0;
  private lastRefillAdded = 0;
  private lastRefillBlockedAt = 0;
  private lastRefillBlockedKey = '';
  private lastRefillBlockedReason = '';
  private tickInFlight = false;
  private tickAgain = false;
  private tickPromise: Promise<void> | null = null;
  private lastSkipReason = '';
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: ShortLaneQueueDeps) {
    this.deps = deps;
    this.queueFile = deps.queueFile || DEFAULT_SHORT_LANE_QUEUE_FILE;
    this.enableSwitchPath = deps.enableSwitchPath || DEFAULT_SHORT_LANE_ENABLE_SWITCH;
    this.killSwitchPath = deps.killSwitchPath || DEFAULT_SHORT_LANE_KILL_SWITCH;
    this.idleAlertMs = Math.max(1000, deps.idleAlertMs ?? 10 * 60 * 1000);
    this.retryCooldownMs = Math.max(0, deps.retryCooldownMs ?? 60_000);
    this.watchdogMs = Math.max(1000, deps.watchdogMs ?? 30_000);
    this.refillAlertCooldownMs = Math.max(1000, deps.refillAlertCooldownMs ?? 60 * 60 * 1000);
    this.now = deps.now || (() => Date.now());
    this.state = this.loadStateOnBoot();
  }

  private normalizedDefaultDocOrder(): string[] {
    if (!Array.isArray(this.deps.defaultDocOrder)) return [];
    return Array.from(new Set<string>(this.deps.defaultDocOrder.map((d) => String(d || '').trim()).filter(Boolean)));
  }

  private emptyState(): ShortLaneQueuePersist {
    const wheel = emptyShortQueueWheel();
    wheel.docOrder = this.normalizedDefaultDocOrder();
    return {
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: false, reason: '', updatedAt: 0 },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      wheel,
      items: [],
      alerts: [],
    };
  }

  private isItemDispatchValid(it: any): { ok: true } | { ok: false; reason: string } {
    if (!it || typeof it !== 'object') return { ok: false, reason: 'Registro inválido.' };
    if (it.authorized !== true || !String(it.authorizedBy || '').trim()) {
      return { ok: false, reason: 'Pedido sin autorización válida (authorized/authorizedBy).' };
    }
    if (!Number.isFinite(Number(it.baseAt)) || Number(it.baseAt) <= 0) {
      return { ok: false, reason: 'Pedido sin versión de receta verificada (baseAt).' };
    }
    // Skeptic R2 #4: require non-negative integer attempts, valid `what`, valid `only`, and valid lanes
    if (!Number.isInteger(it.attempts) || it.attempts < 0) {
      return { ok: false, reason: `Contador de intentos inválido (${String(it.attempts)}).` };
    }
    const maxA = Math.min(MAX_ALLOWED_ATTEMPTS, Math.max(1, Number(it.maxAttempts) || MAX_ALLOWED_ATTEMPTS));
    if (it.attempts >= maxA) {
      return { ok: false, reason: `Límite de intentos alcanzado (${it.attempts}/${maxA}).` };
    }
    if (it.what !== undefined && it.what !== 'review') {
      return { ok: false, reason: `Operación what inválida (${String(it.what)}).` };
    }
    if (it.only !== undefined) {
      if (!Array.isArray(it.only) || it.only.length === 0 || it.only.some((n: any) => !Number.isInteger(n) || n <= 0)) {
        return { ok: false, reason: 'Filtro only inválido en pedido recuperado.' };
      }
    }
    if (!Array.isArray(it.allowedLanes) || it.allowedLanes.length === 0) {
      return { ok: false, reason: 'Sin vías permitidas válidas.' };
    }
    if (it.allowedLanes.some((l: any) => normalizeLane(l) === null)) {
      return { ok: false, reason: 'allowedLanes contiene una vía inválida.' };
    }
    if (it.preferredLane !== 'auto' && !it.allowedLanes.includes(it.preferredLane)) {
      return { ok: false, reason: 'preferredLane incompatible con allowedLanes.' };
    }
    if (this.deps.validateItem) {
      const vr = this.deps.validateItem(it as ShortLaneQueueItem);
      if (vr.ok === false) return { ok: false, reason: vr.reason };
    }
    return { ok: true };
  }

  private loadStateOnBoot(): ShortLaneQueuePersist {
    const base = this.emptyState();
    try {
      if (!fs.existsSync(this.queueFile)) return base;
      const parsed = JSON.parse(fs.readFileSync(this.queueFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return base;
      for (const lane of ALL_SHORT_LANES) {
        const p = parsed.pausedLanes?.[lane];
        if (p && typeof p === 'object') {
          base.pausedLanes[lane] = {
            paused: Boolean(p.paused),
            reason: String(p.reason || ''),
            updatedAt: Number(p.updatedAt) || 0,
            ...(p.quotaExhausted === true ? { quotaExhausted: true } : {}),
            ...(Number.isFinite(Number(p.autoResumeAtMs)) && Number(p.autoResumeAtMs) > 0
              ? { autoResumeAtMs: Number(p.autoResumeAtMs) }
              : {}),
          };
        }
      }
      if (parsed.wheel && typeof parsed.wheel === 'object') {
        const w = parsed.wheel;
        const rawIdx = Math.floor(Number(w.nextIndex) || 0);
        const rawTs = Math.floor(Number(w.nextTrailerSlot) || 1);
        const rawDocOrder: string[] = Array.isArray(w.docOrder)
          ? Array.from(new Set<string>(w.docOrder.map((d: any) => String(d || '').trim()).filter(Boolean)))
          : [];
        const docOrder: string[] = rawDocOrder.length > 0 ? rawDocOrder : this.normalizedDefaultDocOrder();
        const docOrderSet = new Set<string>(docOrder);
        const docsUsedInCycle: string[] = Array.isArray(w.docsUsedInCycle)
          ? Array.from(
              new Set<string>(
                w.docsUsedInCycle
                  .map((d: any) => String(d || '').trim())
                  .filter((d: string) => Boolean(d) && (!docOrder.length || docOrderSet.has(d)))
              )
            )
          : [];
        const rawDocIdx = Math.floor(Number(w.nextDocIndex) || 0);
        base.wheel = {
          nextIndex: ((rawIdx % SHORT_QUEUE_WHEEL_KINDS.length) + SHORT_QUEUE_WHEEL_KINDS.length) % SHORT_QUEUE_WHEEL_KINDS.length,
          nextTrailerSlot: rawTs >= 1 && rawTs <= 4 ? (rawTs as ShortTrailerType) : 1,
          docOrder,
          docsUsedInCycle: docOrder.length && docsUsedInCycle.length >= docOrder.length ? [] : docsUsedInCycle,
          nextDocIndex: docOrder.length ? ((rawDocIdx % docOrder.length) + docOrder.length) % docOrder.length : 0,
          lastDocId: String(w.lastDocId || '').trim(),
          countedTargets: Array.isArray(w.countedTargets)
            ? Array.from(new Set<string>(w.countedTargets.map((t: any) => String(t || '').trim()).filter(Boolean))).slice(-MAX_TERMINAL_ITEMS)
            : [],
        };
      }
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      let recoveredAny = false;
      for (const it of rawItems) {
        if (!it || typeof it !== 'object' || !it.id || !it.docId) continue;
        // Cap maxAttempts defensively
        it.maxAttempts = Math.min(MAX_ALLOWED_ATTEMPTS, Math.max(1, Number(it.maxAttempts) || MAX_ALLOWED_ATTEMPTS));
        // Safe restart recovery: NEVER silently auto-restart an item that was running when the server restarted
        if (it.status === 'running') {
          it.status = 'needs_attention';
          it.finishedAt = this.now();
          it.lastError = 'El servidor se reinició mientras corría; revisa si terminó antes de reencolar.';
          recoveredAny = true;
        } else if (it.status === 'queued') {
          // Skeptic #7: re-validate authorization, baseAt, and attempt cap on boot recovery!
          const v = this.isItemDispatchValid(it);
          if (v.ok === false) {
            it.status = 'needs_attention';
            it.finishedAt = this.now();
            it.lastError = v.reason;
            recoveredAny = true;
          }
        }
        base.items.push(it);
      }
      base.alerts = Array.isArray(parsed.alerts) ? parsed.alerts.slice(-MAX_PERSISTED_ALERTS) : [];
      if (recoveredAny) {
        try {
          writeJsonAtomic(this.queueFile, base);
        } catch {}
      }
      return base;
    } catch {
      return base;
    }
  }

  private persist(): boolean {
    const active = this.state.items.filter((i) => i.status === 'queued' || i.status === 'running' || i.status === 'needs_attention');
    const terminal = this.state.items
      .filter((i) => i.status === 'done' || i.status === 'cancelled')
      .slice(-MAX_TERMINAL_ITEMS);
    this.state.items = [...active, ...terminal];
    if (this.state.alerts.length > MAX_PERSISTED_ALERTS) {
      this.state.alerts = this.state.alerts.slice(-MAX_PERSISTED_ALERTS);
    }
    try {
      writeJsonAtomic(this.queueFile, this.state);
      return true;
    } catch (e: any) {
      this.deps.log?.(`[Cola3Vías] Error guardando estado: ${String(e?.message || e)}`);
      return false;
    }
  }

  private pushAlert(alert: Omit<ShortLaneQueueAlert, 'id' | 'atMs'>): ShortLaneQueueAlert {
    const full: ShortLaneQueueAlert = {
      id: `al_${this.now()}_${Math.random().toString(36).slice(2, 7)}`,
      atMs: this.now(),
      ...alert,
    };
    this.state.alerts.push(full);
    this.persist();
    this.deps.log?.(`[Cola3Vías] AVISO: ${full.message}`);
    try {
      this.deps.onAlert?.(full);
    } catch {}
    return full;
  }

  startWatchdog(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.watchdogMs);
    this.timer.unref?.();
  }

  stopWatchdog(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isEnabled(): boolean {
    return isShortLaneQueueEnabled(this.enableSwitchPath, this.killSwitchPath);
  }

  private queuedTargetBaseKeys(): Set<string> {
    const out = new Set<string>();
    for (const it of this.state.items) {
      // Skeptic R5 #2: NEVER treat `what === 'review'` jobs as queued generation jobs!
      if (it.status === 'queued' && it.what !== 'review') {
        out.add(`${targetKeyOfItem(it)}|${Number(it.baseAt) || 0}`);
      }
    }
    return out;
  }

  private blockedReasonByTargetBaseKey(): Record<string, ShortLaneBlockedReasonKind> {
    const out: Record<string, ShortLaneBlockedReasonKind> = {};
    // Iterate oldest -> newest (or preserve precedence: explicit raydel cancel > needs_attention > unknown cancel)
    for (const it of this.state.items) {
      if (it.what === 'review') continue;
      const tbKey = `${targetKeyOfItem(it)}|${Number(it.baseAt) || 0}`;
      if (it.status === 'needs_attention') {
        if (!out[tbKey]) out[tbKey] = 'needs_attention';
      } else if (it.status === 'cancelled' && it.cancelledBy !== 'agent' && it.cancelledBy !== 'system') {
        const kind: ShortLaneBlockedReasonKind = it.cancelledBy === 'raydel' ? 'cancelled_by_raydel' : 'cancelled_unknown';
        if (!out[tbKey] || kind === 'cancelled_by_raydel') out[tbKey] = kind;
      }
    }
    return out;
  }

  private existingTargetBaseKeys(): Set<string> {
    const out = new Set<string>();
    for (const it of this.state.items) {
      if (it.what === 'review') continue;
      // Despachador (12/31 6:06 PM) + Skeptic R1 #2 (fail-closed):
      // ONLY cancellations explicitly tagged as `'agent'` or `'system'` unblock auto-refill;
      // Raydel's cancellations AND legacy cancellations with unknown origin remain blocked!
      const isAgentOrSystemCancel =
        it.status === 'cancelled' && (it.cancelledBy === 'agent' || it.cancelledBy === 'system');
      if (
        it.status === 'queued' ||
        it.status === 'running' ||
        it.status === 'needs_attention' ||
        (it.status === 'cancelled' && !isAgentOrSystemCancel)
      ) {
        out.add(`${targetKeyOfItem(it)}|${Number(it.baseAt) || 0}`);
      }
    }
    return out;
  }

  private reconcileQueuedColaItems(
    liveColaOrdersById?: Record<string, number>,
    publishedTargetKeys?: readonly string[],
    queuedBindings?: ReadonlyArray<{
      targetBaseKey: string;
      colaId: string;
      colaOrder: number;
      allowedLanes: ShortLane[];
    }>,
    liveColaExpectedTargetBaseById?: Record<string, string>
  ): void {
    const pubSet = new Set<string>(Array.isArray(publishedTargetKeys) ? publishedTargetKeys : []);
    const hasLiveOrders = Boolean(liveColaOrdersById && typeof liveColaOrdersById === 'object');
    const hasExpectedTargets = Boolean(liveColaExpectedTargetBaseById && typeof liveColaExpectedTargetBaseById === 'object');
    const bindingByTbKey = new Map<string, { colaId: string; colaOrder: number; allowedLanes: ShortLane[] }>();
    if (Array.isArray(queuedBindings)) {
      for (const b of queuedBindings) {
        if (b && b.targetBaseKey && b.colaId && Number.isInteger(b.colaOrder) && b.colaOrder > 0) {
          bindingByTbKey.set(b.targetBaseKey, b);
        }
      }
    }
    let changed = false;
    const nowMs = this.now();
    for (const it of this.state.items) {
      if (it.status !== 'queued') continue;
      const tKey = targetKeyOfItem(it);
      if (pubSet.has(tKey)) {
        it.status = 'cancelled';
        it.cancelledBy = 'system';
        it.finishedAt = nowMs;
        it.lastError = 'Retirado automáticamente: la pieza ya figura publicada en :4200.';
        changed = true;
        continue;
      }
      const tbKey = `${tKey}|${Number(it.baseAt) || 0}`;
      // Skeptic R5 #2: bind ONLY generation jobs (never `what === 'review'`)
      const bind = it.what !== 'review' ? bindingByTbKey.get(tbKey) : undefined;
      if (bind) {
        if (it.colaId !== bind.colaId) {
          it.colaId = bind.colaId;
          changed = true;
        }
        if (it.colaOrder !== bind.colaOrder) {
          it.colaOrder = bind.colaOrder;
          changed = true;
        }
        if (!it.laneOverride) {
          const nextAllowed = Array.isArray(bind.allowedLanes) && bind.allowedLanes.length ? [...bind.allowedLanes] : it.allowedLanes;
          if (it.allowedLanes.join(',') !== nextAllowed.join(',')) {
            it.allowedLanes = nextAllowed;
            changed = true;
          }
          if (it.preferredLane !== 'auto' && !it.allowedLanes.includes(it.preferredLane)) {
            it.preferredLane = it.allowedLanes[0] || 'auto';
            changed = true;
          }
        }
        const minPrio = Math.max(1, 10000 - bind.colaOrder);
        if (it.priority < minPrio) {
          it.priority = minPrio;
          changed = true;
        }
      }
      if (hasLiveOrders && it.colaId) {
        const liveOrder = liveColaOrdersById![it.colaId];
        if (!Number.isInteger(liveOrder) || liveOrder <= 0) {
          it.status = 'cancelled';
          it.cancelledBy = 'system';
          it.finishedAt = nowMs;
          it.lastError = 'Retirado automáticamente: la pieza ya no está en_cola en La Cola.';
          changed = true;
          continue;
        }
        // Skeptic R5 #1 + R9 #1: if the same colaId now confirms a DIFFERENT target or recipe version, retire the stale queued item!
        // When `expectedTb` is `target:<exactTargetKey>`, retire ONLY on confirmed target substitution (never on temporary unavailability).
        if (hasExpectedTargets && it.what !== 'review') {
          const expectedTb = liveColaExpectedTargetBaseById![it.colaId];
          if (expectedTb) {
            const targetOnly = expectedTb.startsWith('target:') ? expectedTb.slice('target:'.length) : '';
            const mismatch = targetOnly ? tKey !== targetOnly : expectedTb !== tbKey;
            if (mismatch) {
              it.status = 'cancelled';
              it.cancelledBy = 'system';
              it.finishedAt = nowMs;
              it.lastError = 'Retirado automáticamente: el destino o la versión de receta de este puesto cambió en La Cola.';
              changed = true;
              continue;
            }
          }
        }
        if (it.colaOrder !== liveOrder) {
          it.colaOrder = liveOrder;
          changed = true;
        }
      }
    }
    if (changed) this.persist();
  }

  private async tryAutoRefill(
    freeLanes: ShortLane[]
  ): Promise<{
    added: number;
    blockedReason: string;
    blockedOrder: number | null;
    firstUnqueuedPendingOrder: number | null;
    haltDispatch: boolean;
  }> {
    if (!this.deps.discoverRefillCandidates || !freeLanes.length) {
      return { added: 0, blockedReason: '', blockedOrder: null, firstUnqueuedPendingOrder: null, haltDispatch: false };
    }
    const runningDocIds = [...this.activeRunningDocIds()];
    const queuedKeys = this.queuedTargetBaseKeys();
    const existingKeys = this.existingTargetBaseKeys();
    const wheelSnap: ShortQueueWheelState = {
      ...this.state.wheel,
      docOrder: [...this.state.wheel.docOrder],
      docsUsedInCycle: [...this.state.wheel.docsUsedInCycle],
      countedTargets: [...this.state.wheel.countedTargets],
    };
    const nextWheel = planNextWheelSlot(wheelSnap, new Set(runningDocIds));
    let candidates: EnqueueShortLaneInput[] = [];
    let blockedReason = '';
    let blockedOrder: number | null = null;
    let firstUnqueuedPendingOrder: number | null = null;
    let haltDispatch = false;
    let liveColaOrdersById: Record<string, number> | undefined;
    let publishedTargetKeys: string[] | undefined;
    let queuedBindings:
      | Array<{ targetBaseKey: string; colaId: string; colaOrder: number; allowedLanes: ShortLane[] }>
      | undefined;
    let liveColaExpectedTargetBaseById: Record<string, string> | undefined;
    try {
      const pausedLanesList = ALL_SHORT_LANES.filter((l) => Boolean(this.state.pausedLanes[l]?.paused));
      const vidsQuotaExhausted = Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted === true);
      const reroutedAllowedLanesByTbKey: Record<string, ShortLane[]> = {};
      // Skeptic R1 #3: exclude `what === 'review'` so a rerouted review NEVER overrides a generation job's allowedLanes!
      for (const it of this.state.items) {
        if (it.status === 'queued' && it.what !== 'review' && it.laneOverride && Array.isArray(it.allowedLanes) && it.allowedLanes.length > 0) {
          reroutedAllowedLanesByTbKey[`${targetKeyOfItem(it)}|${Number(it.baseAt) || 0}`] = [...it.allowedLanes];
        }
      }
      const rawOut = await this.deps.discoverRefillCandidates({
        freeLanes: [...freeLanes],
        wheel: wheelSnap,
        nextWheel,
        runningDocIds,
        queuedTargetBaseKeys: [...queuedKeys],
        existingTargetBaseKeys: [...existingKeys],
        blockedReasonByTbKey: this.blockedReasonByTargetBaseKey(),
        pausedLanes: pausedLanesList,
        vidsQuotaExhausted,
        reroutedAllowedLanesByTbKey,
      });
      if (Array.isArray(rawOut)) {
        candidates = rawOut;
      } else if (rawOut && typeof rawOut === 'object') {
        candidates = Array.isArray(rawOut.candidates) ? rawOut.candidates : [];
        blockedReason = String(rawOut.blockedReason || '').trim();
        const bo = Number(rawOut.blockedOrder);
        blockedOrder = Number.isInteger(bo) && bo > 0 ? bo : null;
        haltDispatch = Boolean(rawOut.haltDispatch);
        if (rawOut.liveColaOrdersById && typeof rawOut.liveColaOrdersById === 'object') {
          liveColaOrdersById = rawOut.liveColaOrdersById;
        }
        if (Array.isArray(rawOut.publishedTargetKeys)) {
          publishedTargetKeys = rawOut.publishedTargetKeys;
        }
        if (Array.isArray(rawOut.queuedBindings)) {
          queuedBindings = rawOut.queuedBindings;
        }
        if (rawOut.liveColaExpectedTargetBaseById && typeof rawOut.liveColaExpectedTargetBaseById === 'object') {
          liveColaExpectedTargetBaseById = rawOut.liveColaExpectedTargetBaseById;
        }
        const uqo = Number(rawOut.firstUnqueuedPendingOrder);
        firstUnqueuedPendingOrder = Number.isInteger(uqo) && uqo > 0 ? uqo : null;
      }
    } catch (err: any) {
      const msg = `Error leyendo la Cola (despacho suspendido por seguridad): ${String(err?.message || err)}`;
      this.deps.log?.(`[Cola3Vías] ${msg}`);
      return { added: 0, blockedReason: msg, blockedOrder: 1, firstUnqueuedPendingOrder: null, haltDispatch: true };
    }
    if (!this.isEnabled()) {
      return { added: 0, blockedReason: '', blockedOrder: null, firstUnqueuedPendingOrder: null, haltDispatch: false };
    }
    if (haltDispatch) {
      return {
        added: 0,
        blockedReason: blockedReason || 'No se pudo consultar La Cola; despacho suspendido por seguridad.',
        blockedOrder: blockedOrder ?? 1,
        firstUnqueuedPendingOrder: null,
        haltDispatch: true,
      };
    }
    // Skeptic R3 #2 + R4 #2 + R5 #1/#2: reconcile/retire already-queued Cola items and bind matching legacy queued items!
    this.reconcileQueuedColaItems(liveColaOrdersById, publishedTargetKeys, queuedBindings, liveColaExpectedTargetBaseById);

    let added = 0;
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'object') continue;
      const tKey = `${targetKeyOfItem(raw as any)}|${Number(raw.baseAt) || 0}`;
      if (existingKeys.has(tKey)) continue;
      const failOrder = Number.isInteger(Number(raw.colaOrder)) && Number(raw.colaOrder) > 0 ? Number(raw.colaOrder) : 1;
      let candidateToEnqueue: EnqueueShortLaneInput = raw;
      if (raw.what !== 'review') {
        // If this exact target+baseAt already finished `done` on one or more lanes (e.g. GEMINI failed scenes
        // and left them missing on disk), exclude those lanes to prevent infinite retry loops while still
        // allowing automatic fallback to another authorized lane (e.g. FLOW).
        const doneLanes = new Set<ShortLane>();
        for (const prev of this.state.items) {
          if (
            prev.status === 'done' &&
            prev.what !== 'review' &&
            prev.assignedLane &&
            `${targetKeyOfItem(prev)}|${Number(prev.baseAt) || 0}` === tKey
          ) {
            doneLanes.add(prev.assignedLane);
          }
        }
        if (doneLanes.size > 0) {
          const rawAllowed: ShortLane[] =
            Array.isArray(raw.allowedLanes) && raw.allowedLanes.length > 0
              ? raw.allowedLanes.filter((l): l is ShortLane => ALL_SHORT_LANES.includes(l as ShortLane))
              : [...ALL_SHORT_LANES];
          const remainingAllowed = rawAllowed.filter((l) => !doneLanes.has(l));
          if (remainingAllowed.length === 0) {
            blockedOrder = blockedOrder !== null ? Math.min(blockedOrder, failOrder) : failOrder;
            blockedReason = `El puesto #${failOrder} (${raw.colaId || raw.id || raw.docId}) ya terminó en ${[...doneLanes].join('/')} pero aún le faltan escenas en disco; revisa o reencola manualmente.`;
            break;
          }
          const nextPreferred: 'auto' | ShortLane =
            raw.preferredLane && raw.preferredLane !== 'auto' && remainingAllowed.includes(raw.preferredLane)
              ? raw.preferredLane
              : remainingAllowed.length === 1
                ? remainingAllowed[0]
                : 'auto';
          candidateToEnqueue = {
            ...candidateToEnqueue,
            allowedLanes: remainingAllowed,
            preferredLane: nextPreferred,
          };
        }
      }
      // Allocate a unique suffix (-r2, -r3, ...) if the deterministic ID already exists in terminal history
      // (e.g. prior `done` on another lane or `cancelled` by agent/system) so auto-refill never collides with 409.
      const baseId = String(candidateToEnqueue.id || '').trim();
      if (baseId && this.state.items.some((x) => x.id === baseId)) {
        const existingIds = new Set(this.state.items.map((x) => x.id));
        let suffix = 2;
        while (existingIds.has(`${baseId}-r${suffix}`)) suffix += 1;
        candidateToEnqueue = {
          ...candidateToEnqueue,
          id: `${baseId}-r${suffix}`,
        };
      }
      const res = this.enqueueInternal(candidateToEnqueue, { triggerTick: false });
      if (res.ok) {
        existingKeys.add(tKey);
        added += 1;
      } else {
        // Skeptic R3 #3: NEVER skip past a failed enqueue to launch a later Cola position!
        const errMsg = 'error' in res ? res.error : 'error al encolar';
        blockedOrder = blockedOrder !== null ? Math.min(blockedOrder, failOrder) : failOrder;
        blockedReason = `No se pudo encolar el puesto #${failOrder} (${raw.colaId || raw.id || raw.docId}): ${errMsg}`;
        break;
      }
    }
    this.lastRefillAt = this.now();
    this.lastRefillAdded = added;
    if (added > 0) {
      this.deps.log?.(`[Cola3Vías] Autorrelleno encoló ${added} pieza(s) siguiendo el orden de la Cola.`);
    }
    return { added, blockedReason, blockedOrder, firstUnqueuedPendingOrder, haltDispatch: false };
  }

  private clearRefillBlockedNotice(): void {
    this.lastRefillBlockedKey = '';
    this.lastRefillBlockedAt = 0;
    this.lastRefillBlockedReason = '';
  }

  private maybeNotifyRefillBlocked(freeLanes: ShortLane[], reason: string): void {
    if (!freeLanes.length || !this.deps.discoverRefillCandidates) return;
    const nowMs = this.now();
    const runningDocIds = [...this.activeRunningDocIds()];
    const nextWheel = planNextWheelSlot(this.state.wheel, new Set(runningDocIds));
    // Skeptic #1: key strictly on the underlying block (slot + cause), stripping transient `pero solo están libres: ...`
    // so alternating free lanes (GEMINI <-> FLOW) never re-trigger the same normal wait before 1 h.
    const stableCause = String(reason || '')
      .replace(/\s*pero\s+solo\s+est[aá]n\s+libres:[^;.]*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const key = stableCause || String(reason || '').trim();
    if (this.lastRefillBlockedKey === key && nowMs - this.lastRefillBlockedAt < this.refillAlertCooldownMs) {
      return;
    }
    this.lastRefillBlockedAt = nowMs;
    this.lastRefillBlockedKey = key;
    this.lastRefillBlockedReason = reason;
    const message = `No se pudieron rellenar las vías libres (${freeLanes.join(', ')}) siguiendo la rueda (${nextWheel.expectedKind}${nextWheel.expectedTrailerSlot ? ` T${nextWheel.expectedTrailerSlot}` : ''} · siguiente doc: ${nextWheel.nextDocId || 'ninguno'}): ${reason}`;
    this.pushAlert({
      kind: 'refill_blocked',
      lane: freeLanes[0],
      message,
    });
    try {
      this.deps.onRefillBlocked?.({
        freeLanes: [...freeLanes],
        nextWheel,
        runningDocIds,
        reason,
        atMs: nowMs,
      });
    } catch {}
  }

  enqueue(input: EnqueueShortLaneInput): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    return this.enqueueInternal(input, { triggerTick: true });
  }

  private enqueueInternal(
    input: EnqueueShortLaneInput,
    opts: { triggerTick: boolean }
  ): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    if (input.authorized !== true) {
      return { ok: false, statusCode: 400, error: 'Solo se pueden encolar piezas ya autorizadas (authorized: true).' };
    }
    const authorizedBy = String(input.authorizedBy || '').trim();
    if (!authorizedBy) {
      return { ok: false, statusCode: 400, error: 'Falta authorizedBy (quién autorizó la pieza).' };
    }
    const docId = String(input.docId || '').trim();
    if (!docId) {
      return { ok: false, statusCode: 400, error: 'Falta docId.' };
    }
    // Skeptic #4: mandatory recipe version (`baseAt`) so a later recipe edit can NEVER run automatically
    const baseAt = Number(input.baseAt);
    if (!Number.isFinite(baseAt) || baseAt <= 0) {
      return { ok: false, statusCode: 400, error: 'Falta baseAt (versión exacta de la receta autorizada).' };
    }
    const clipId = input.clipId ? String(input.clipId).trim() : undefined;
    const slot = !clipId && input.slot !== undefined ? Number(input.slot) : undefined;
    if (!clipId && (!Number.isInteger(slot) || (slot as number) < 1)) {
      return { ok: false, statusCode: 400, error: 'Falta clipId (viral) o slot válido (tráiler).' };
    }

    // Skeptic #4: validate `only` strictly — reject empty arrays or invalid scene numbers (e.g. `only: [0]`)
    let only: number[] | undefined;
    if (input.only !== undefined) {
      if (!Array.isArray(input.only) || input.only.length === 0) {
        return { ok: false, statusCode: 400, error: 'El filtro only debe ser una lista no vacía de números de escena válidos (> 0).' };
      }
      const parsedOnly: number[] = [];
      for (const rawN of input.only) {
        const n = Number(rawN);
        if (!Number.isInteger(n) || n <= 0) {
          return { ok: false, statusCode: 400, error: `Número de escena inválido en only: ${String(rawN)}.` };
        }
        parsedOnly.push(n);
      }
      only = [...new Set(parsedOnly)].sort((a, b) => a - b);
    }

    // Skeptic #3: validate `preferredLane` & `allowedLanes` strictly — reject explicit empty lists or incompatible preference
    let preferredLane: 'auto' | ShortLane = 'auto';
    if (input.preferredLane !== undefined && String(input.preferredLane).trim() !== '') {
      const prefStr = String(input.preferredLane).trim().toUpperCase();
      if (prefStr === 'AUTO') {
        preferredLane = 'auto';
      } else {
        const normPref = normalizeLane(prefStr);
        if (!normPref) {
          return { ok: false, statusCode: 400, error: `preferredLane inválido: «${String(input.preferredLane)}».` };
        }
        preferredLane = normPref;
      }
    }

    let allowedLanes: ShortLane[];
    if (input.allowedLanes !== undefined) {
      if (!Array.isArray(input.allowedLanes) || input.allowedLanes.length === 0) {
        return { ok: false, statusCode: 400, error: 'allowedLanes no puede estar vacío.' };
      }
      const parsedLanes: ShortLane[] = [];
      for (const rawL of input.allowedLanes) {
        const nl = normalizeLane(rawL);
        if (!nl) {
          return { ok: false, statusCode: 400, error: `Vía inválida en allowedLanes: «${String(rawL)}».` };
        }
        parsedLanes.push(nl);
      }
      allowedLanes = [...new Set(parsedLanes)];
    } else {
      allowedLanes = preferredLane === 'auto' ? [...ALL_SHORT_LANES] : [preferredLane];
    }

    if (preferredLane !== 'auto' && !allowedLanes.includes(preferredLane)) {
      return {
        ok: false,
        statusCode: 400,
        error: `preferredLane (${preferredLane}) no está permitido en allowedLanes (${allowedLanes.join(', ')}).`,
      };
    }

    // Skeptic R2 #6 & R3 #4: if `what` is present at all (even '' or ' '), require strictly `'review'`
    let what: 'review' | undefined;
    if (input.what !== undefined) {
      if (input.what !== 'review') {
        return { ok: false, statusCode: 400, error: `Valor de what inválido: «${String(input.what)}» (solo se admite 'review' o campo omitido).` };
      }
      what = 'review';
    }

    let pieceKind: ShortPieceKind | undefined;
    if (input.pieceKind !== undefined && String(input.pieceKind).trim() !== '') {
      const normKind = normalizeShortPieceKind(input.pieceKind);
      if (!normKind) {
        return { ok: false, statusCode: 400, error: `pieceKind inválido: «${String(input.pieceKind)}».` };
      }
      pieceKind = normKind;
    }
    const effectiveKind = pieceKind || (!clipId && slot ? 'trailer' : 'viral_clip');
    const isTextSourceDoc = /^texto-/i.test(docId);
    const hasExplicitSlot = input.slot !== undefined && String(input.slot).trim() !== '';
    // Skeptic R1 #2 + R2 #3/#4: validate effective kind against target shape and forbid spoofed format_explorer authorization.
    // Documentary trailers use `slot >= 1` without `clipId`; text-source trailers (`texto-*`) are stored under
    // `data/viral-clips/originals/` by `clipId` (without `slot`).
    if (effectiveKind === 'trailer') {
      const validDocTrailer = !clipId && Boolean(slot && slot >= 1);
      const validTextSourceTrailer = isTextSourceDoc && Boolean(clipId) && !hasExplicitSlot;
      if (!validDocTrailer && !validTextSourceTrailer) {
        return {
          ok: false,
          statusCode: 400,
          error: 'pieceKind=trailer requiere slot >= 1 y sin clipId (o clipId sin slot en fuentes texto-*).',
        };
      }
    }
    if (effectiveKind !== 'trailer' && (!clipId || hasExplicitSlot)) {
      return { ok: false, statusCode: 400, error: `pieceKind=${effectiveKind} requiere clipId y sin slot.` };
    }
    if (effectiveKind === 'format_explorer' && !this.deps.validateItem && authorizedBy.trim().toLowerCase() !== 'raydel') {
      return { ok: false, statusCode: 400, error: 'format_explorer solo puede saltar la rueda cuando lo autoriza explícitamente Raydel.' };
    }

    const item: ShortLaneQueueItem = {
      id: String(input.id || `slq_${this.now()}_${Math.random().toString(36).slice(2, 7)}`).trim(),
      docId,
      ...(clipId ? { clipId } : { slot }),
      ...(pieceKind ? { pieceKind } : {}),
      ...(input.label ? { label: String(input.label).trim().slice(0, 120) } : {}),
      ...(only ? { only } : {}),
      ...(what ? { what } : {}),
      baseAt,
      ...(input.expectedMarks && typeof input.expectedMarks === 'object' ? { expectedMarks: { ...input.expectedMarks } } : {}),
      preferredLane,
      allowedLanes,
      authorized: true,
      authorizedBy,
      priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0,
      ...(Number.isInteger(Number(input.colaOrder)) && Number(input.colaOrder) > 0 ? { colaOrder: Number(input.colaOrder) } : {}),
      ...(input.colaId ? { colaId: String(input.colaId).trim() } : {}),
      status: 'queued',
      attempts: 0,
      maxAttempts: MAX_ALLOWED_ATTEMPTS,
      enqueuedAt: this.now(),
    };

    if (this.deps.validateItem) {
      const vr = this.deps.validateItem(item);
      if (vr.ok === false) {
        return { ok: false, statusCode: 400, error: vr.reason };
      }
    }

    // Skeptic R2 #3: require unique ID across ALL retained items (prevents cancel/retry hitting an older item!)
    if (this.state.items.some((x) => x.id === item.id)) {
      return { ok: false, statusCode: 409, error: `Ya existe un pedido con id «${item.id}» en el historial de la cola.` };
    }
    // Skeptic #9: deduplicate active items by `(targetKey, baseAt, what, only)`
    const newDedup = dedupKeyOfItem(item);
    const duplicate = this.state.items.find(
      (x) => (x.status === 'queued' || x.status === 'running') && dedupKeyOfItem(x) === newDedup
    );
    if (duplicate) {
      return {
        ok: false,
        statusCode: 409,
        error: `Ya existe un pedido activo equivalente («${duplicate.id}») para esta pieza/versión/escenas.`,
      };
    }

    // Skeptic R2 #1: snapshot full list BEFORE mutating so a persist() failure rolls back cleanly even with terminal items!
    const prevItems = [...this.state.items];
    this.state.items.push(item);
    if (!this.persist()) {
      this.state.items = prevItems;
      return { ok: false, statusCode: 500, error: 'No se pudo guardar el pedido en disco.' };
    }
    if (opts.triggerTick) void this.tick();
    return { ok: true, item };
  }

  cancel(
    id: string,
    opts?: { byRaydel?: boolean; cancelledBy?: 'raydel' | 'agent' | 'system' }
  ): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((x) => x.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `No existe el pedido «${id}».` };
    if (item.status === 'done' || item.status === 'cancelled') {
      return { ok: true, item };
    }
    const prevStatus = item.status;
    const prevFinishedAt = item.finishedAt;
    const prevCancelledBy = item.cancelledBy;
    const wasRunning = prevStatus === 'running';
    item.status = 'cancelled';
    item.finishedAt = this.now();
    // Skeptic R1 #2 (fail-closed) + 01/01: keep unknown cancellations blocked WITHOUT falsely attributing them to Raydel.
    item.cancelledBy =
      opts?.byRaydel === true || opts?.cancelledBy === 'raydel'
        ? 'raydel'
        : opts?.cancelledBy === 'agent' || opts?.cancelledBy === 'system'
          ? opts.cancelledBy
          : undefined;
    // Skeptic R2 #2: persist cancellation strictly; if disk write fails on a queued item, revert and return 500!
    if (!this.persist()) {
      if (!wasRunning) {
        item.status = prevStatus;
        item.finishedAt = prevFinishedAt;
        item.cancelledBy = prevCancelledBy;
      } else {
        try {
          this.deps.cancelRunningItem?.(item);
        } catch {}
      }
      return { ok: false, statusCode: 500, error: 'No se pudo guardar la cancelación en disco.' };
    }
    // Skeptic #1: actively stop the live scene generation job so it cannot keep running or spending credits
    if (wasRunning) {
      try {
        this.deps.cancelRunningItem?.(item);
      } catch (e: any) {
        this.deps.log?.(`[Cola3Vías] Error deteniendo ejecución de ${item.id}: ${String(e?.message || e)}`);
      }
    }
    return { ok: true, item };
  }

  /**
   * Reclassifies a misattributed `cancelled` item (e.g. legacy or agent cancel that lacked `cancelledBy`)
   * to `'agent'` or `'system'` with an explicit audit reason, persisting atomically.
   */
  reclassifyCancel(
    id: string,
    opts: { cancelledBy: 'agent' | 'system'; reason: string }
  ): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((x) => x.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `No existe el pedido «${id}».` };
    if (item.status !== 'cancelled') {
      return { ok: false, statusCode: 409, error: `Solo se puede reclasificar un pedido cancelado (actual: ${item.status}).` };
    }
    const cleanReason = typeof opts?.reason === 'string' ? opts.reason.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
    if (cleanReason.length < 3) {
      return { ok: false, statusCode: 400, error: 'Indica reason (texto, mínimo 3 caracteres) para reclasificar la cancelación.' };
    }
    if (opts?.cancelledBy !== 'agent' && opts?.cancelledBy !== 'system') {
      return { ok: false, statusCode: 400, error: 'cancelledBy debe ser "agent" o "system".' };
    }
    const prevCancelledBy = item.cancelledBy;
    item.cancelledBy = opts.cancelledBy;
    if (!this.persist()) {
      item.cancelledBy = prevCancelledBy;
      return { ok: false, statusCode: 500, error: 'No se pudo guardar la reclasificación de cancelación en disco.' };
    }
    return { ok: true, item };
  }

  retry(id: string): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((x) => x.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `No existe el pedido «${id}».` };
    if (item.status !== 'needs_attention') {
      return { ok: false, statusCode: 409, error: `Solo se puede reencolar manualmente un pedido en needs_attention (actual: ${item.status}).` };
    }
    if (item.authorized !== true || !String(item.authorizedBy || '').trim() || !Number.isFinite(item.baseAt) || item.baseAt <= 0) {
      return { ok: false, statusCode: 400, error: 'El pedido no tiene autorización o versión de receta válida para reencolar.' };
    }
    const newDedup = dedupKeyOfItem(item);
    const conflict = this.state.items.find(
      (x) => x.id !== item.id && (x.status === 'queued' || x.status === 'running') && dedupKeyOfItem(x) === newDedup
    );
    if (conflict) {
      return { ok: false, statusCode: 409, error: `Ya hay otro pedido activo equivalente («${conflict.id}»).` };
    }
    // Skeptic R3 #1 + double-quota cascade: reconcile any expired VIDS/GEMINI quota reroutes on retry!
    const vidsQuotaActive = Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted === true);
    if (!vidsQuotaActive) this.reconcileItemOnQuotaRecovered(item, 'vids_quota');
    const geminiQuotaActive = Boolean(this.state.pausedLanes.GEMINI?.paused && this.state.pausedLanes.GEMINI?.quotaExhausted === true);
    if (!geminiQuotaActive) this.reconcileItemOnQuotaRecovered(item, 'gemini_quota');
    item.status = 'queued';
    item.attempts = 0;
    item.maxAttempts = MAX_ALLOWED_ATTEMPTS;
    item.retryAfterMs = undefined;
    item.lastError = undefined;
    item.assignedLane = undefined;
    item.finishedAt = undefined;
    this.persist();
    void this.tick();
    return { ok: true, item };
  }

  /**
   * Reroutes an already-queued (or needs_attention) item to another lane(s) (e.g. from exhausted VIDS to free GEMINI/FLOW),
   * preserving its Cola order, baseAt, and `only` subset without losing its slot.
   */
  rerouteItem(
    id: string,
    input: { preferredLane?: string; allowedLanes?: unknown[]; resetRetry?: boolean }
  ): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((i) => i.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `Pedido no encontrado: ${id}` };
    if (item.status !== 'queued' && item.status !== 'needs_attention') {
      return { ok: false, statusCode: 409, error: `Solo se puede cambiar de vía un pedido en cola o en atención (estado actual: ${item.status}).` };
    }
    if (!Array.isArray(input.allowedLanes) || input.allowedLanes.length === 0) {
      return { ok: false, statusCode: 400, error: 'allowedLanes debe incluir al menos una vía válida (FLOW, VIDS o GEMINI).' };
    }
    const parsed: ShortLane[] = [];
    for (const rawL of input.allowedLanes) {
      const norm = normalizeLane(rawL);
      if (!norm) return { ok: false, statusCode: 400, error: `Vía inválida en allowedLanes: «${String(rawL)}».` };
      parsed.push(norm);
    }
    const allowedLanes = [...new Set(parsed)];
    let preferredLane: 'auto' | ShortLane = 'auto';
    if (input.preferredLane !== undefined && String(input.preferredLane).trim().toLowerCase() !== 'auto') {
      const normPref = normalizeLane(input.preferredLane);
      if (!normPref || !allowedLanes.includes(normPref)) {
        return { ok: false, statusCode: 400, error: `preferredLane «${String(input.preferredLane)}» no pertenece a allowedLanes (${allowedLanes.join(', ')}).` };
      }
      preferredLane = normPref;
    } else if (allowedLanes.length === 1) {
      preferredLane = allowedLanes[0];
    }
    // Skeptic R4 #1: before reactivating a needs_attention item, run the same authorization/dedup checks as retry()!
    const willReactivate = input.resetRetry !== false && item.status === 'needs_attention';
    if (willReactivate) {
      if (item.authorized !== true || !String(item.authorizedBy || '').trim() || !Number.isFinite(item.baseAt) || item.baseAt <= 0) {
        return { ok: false, statusCode: 400, error: 'El pedido no tiene autorización o versión de receta válida para reactivar.' };
      }
      const newDedup = dedupKeyOfItem(item);
      const conflict = this.state.items.find(
        (x) => x.id !== item.id && (x.status === 'queued' || x.status === 'running') && dedupKeyOfItem(x) === newDedup
      );
      if (conflict) {
        return { ok: false, statusCode: 409, error: `Ya hay otro pedido activo equivalente («${conflict.id}»).` };
      }
    }
    item.allowedLanes = allowedLanes;
    item.preferredLane = preferredLane;
    item.laneOverride = true;
    item.laneOverrideSource = 'manual';
    const vidsPause = this.state.pausedLanes.VIDS;
    item.manualOverrideVidsQuotaUpdatedAt =
      preferredLane === 'FLOW' && vidsPause?.paused && vidsPause?.quotaExhausted === true
        ? Number(vidsPause.updatedAt || 0)
        : undefined;
    item.preQuotaAllowedLanes = undefined;
    item.preQuotaPreferredLane = undefined;
    item.preQuotaLaneOverride = undefined;
    item.preQuotaLaneOverrideSource = undefined;
    item.activeQuotaReroutes = undefined;
    // Skeptic R1 #4: honor `resetRetry: false` (never clear retryAfterMs prematurely when caller asked not to reset retry)
    if (input.resetRetry !== false) {
      item.retryAfterMs = undefined;
      if (willReactivate) {
        item.status = 'queued';
        item.attempts = 0;
        item.finishedAt = undefined;
        item.lastError = undefined;
      }
    }
    this.persist();
    void this.tick();
    return { ok: true, item };
  }

  private activeQuotaTagsOf(it: ShortLaneQueueItem): Array<'vids_quota' | 'gemini_quota'> {
    if (Array.isArray(it.activeQuotaReroutes) && it.activeQuotaReroutes.length > 0) {
      return [...new Set(it.activeQuotaReroutes)];
    }
    if (it.laneOverrideSource === 'vids_quota' || it.laneOverrideSource === 'gemini_quota') {
      return [it.laneOverrideSource];
    }
    return [];
  }

  private snapshotOriginalBeforeFirstQuota(it: ShortLaneQueueItem): void {
    // Skeptic R1 #1: save original pre-quota authorization ONCE on the first quota reroute;
    // NEVER overwrite preQuota* if a second quota (e.g. VIDS -> GEMINI -> FLOW) also triggers!
    if (Array.isArray(it.preQuotaAllowedLanes) && it.preQuotaAllowedLanes.length > 0) return;
    it.preQuotaAllowedLanes = [...it.allowedLanes];
    it.preQuotaPreferredLane = it.preferredLane;
    it.preQuotaLaneOverride = it.laneOverride === true ? true : undefined;
    it.preQuotaLaneOverrideSource = it.laneOverrideSource === 'manual' ? 'manual' : undefined;
  }

  private restoreOriginalPreQuotaAuth(it: ShortLaneQueueItem, fallbackAllowed: ShortLane[]): void {
    it.allowedLanes =
      Array.isArray(it.preQuotaAllowedLanes) && it.preQuotaAllowedLanes.length > 0 ? [...it.preQuotaAllowedLanes] : [...fallbackAllowed];
    it.preferredLane = it.preQuotaPreferredLane ?? (it.allowedLanes.length === 1 ? it.allowedLanes[0] : 'auto');
    it.laneOverride = it.preQuotaLaneOverride === true ? true : undefined;
    it.laneOverrideSource = it.preQuotaLaneOverrideSource === 'manual' ? 'manual' : undefined;
    it.preQuotaAllowedLanes = undefined;
    it.preQuotaPreferredLane = undefined;
    it.preQuotaLaneOverride = undefined;
    it.preQuotaLaneOverrideSource = undefined;
    it.activeQuotaReroutes = undefined;
  }

  private reconcileItemOnQuotaRecovered(it: ShortLaneQueueItem, recovered: 'vids_quota' | 'gemini_quota'): void {
    const tags = this.activeQuotaTagsOf(it);
    if (!tags.includes(recovered)) return;
    const remaining = tags.filter((t) => t !== recovered);
    if (remaining.length === 0) {
      this.restoreOriginalPreQuotaAuth(it, recovered === 'vids_quota' ? ['VIDS'] : ['FLOW', 'GEMINI']);
      return;
    }
    const origAllowed: ShortLane[] =
      Array.isArray(it.preQuotaAllowedLanes) && it.preQuotaAllowedLanes.length > 0 ? [...it.preQuotaAllowedLanes] : ['VIDS'];
    if (remaining.includes('vids_quota')) {
      // GEMINI recovered while VIDS is still exhausted -> back to VIDS-quota fallback (FLOW/GEMINI), preserving original preQuota*!
      it.allowedLanes = ['FLOW', 'GEMINI'];
      it.preferredLane = 'FLOW';
      it.laneOverride = true;
      it.laneOverrideSource = 'vids_quota';
      it.activeQuotaReroutes = ['vids_quota'];
      return;
    }
    // VIDS recovered while GEMINI is still exhausted:
    // If original lanes did NOT include GEMINI (e.g. original was ['VIDS']), restore original authorization immediately!
    if (!origAllowed.includes('GEMINI')) {
      this.restoreOriginalPreQuotaAuth(it, origAllowed);
      return;
    }
    // Otherwise remove only GEMINI from original lanes while keeping preQuota* intact until GEMINI also recovers.
    const withoutGemini = origAllowed.filter((l) => l !== 'GEMINI');
    if (withoutGemini.length > 0) {
      it.allowedLanes = withoutGemini;
      it.preferredLane = withoutGemini.length === 1 ? withoutGemini[0] : 'auto';
      it.laneOverride = true;
      it.laneOverrideSource = 'gemini_quota';
      it.activeQuotaReroutes = ['gemini_quota'];
    } else {
      this.restoreOriginalPreQuotaAuth(it, origAllowed);
    }
  }

  private restoreAutoVidsQuotaReroutes(): void {
    for (const it of this.state.items) {
      if (it.status !== 'queued' && it.status !== 'needs_attention') continue;
      this.reconcileItemOnQuotaRecovered(it, 'vids_quota');
    }
  }

  private restoreAutoGeminiQuotaReroutes(): void {
    for (const it of this.state.items) {
      if (it.status !== 'queued' && it.status !== 'needs_attention') continue;
      this.reconcileItemOnQuotaRecovered(it, 'gemini_quota');
    }
  }

  isVidsQuotaExhausted(): boolean {
    return Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted === true);
  }

  setLanePaused(
    laneRaw: string,
    paused: boolean,
    reason = '',
    opts?: { quotaExhausted?: boolean; autoResumeAtMs?: number }
  ): { ok: true; lane: ShortLane; paused: boolean } | { ok: false; error: string } {
    const lane = normalizeLane(laneRaw);
    if (!lane) return { ok: false, error: 'Vía inválida: usa FLOW, VIDS o GEMINI.' };
    const nowMs = this.now();
    const wasVidsQuota = lane === 'VIDS' && this.state.pausedLanes.VIDS?.quotaExhausted === true;
    const wasGeminiQuota = lane === 'GEMINI' && this.state.pausedLanes.GEMINI?.quotaExhausted === true;
    const cleanReason = String(reason || '').trim().slice(0, 200);
    // Skeptic R1 #1: NEVER infer quotaExhausted from free-text `reason` on manual pauses;
    // require explicit `opts?.quotaExhausted === true`!
    const markVidsQuota = lane === 'VIDS' && Boolean(paused) && opts?.quotaExhausted === true;
    const markGeminiQuota = lane === 'GEMINI' && Boolean(paused) && opts?.quotaExhausted === true;
    const markQuota = markVidsQuota || markGeminiQuota;
    this.state.pausedLanes[lane] = {
      paused: Boolean(paused),
      reason:
        cleanReason ||
        (markVidsQuota
          ? 'Cuota mensual de Google Vids agotada (auto-pausa hasta el 1.º del mes, 3:00 AM NY; personas desviadas a Flow/Gemini).'
          : markGeminiQuota
            ? 'Cuota diaria de video en Gemini agotada (Create video bloqueado; Create image sigue activo; auto-pausa hasta 3:00 AM NY; escenas desviadas a Flow).'
            : ''),
      updatedAt: nowMs,
      ...(markQuota
        ? {
            quotaExhausted: true,
            autoResumeAtMs:
              Number.isFinite(Number(opts?.autoResumeAtMs)) && Number(opts?.autoResumeAtMs) > nowMs
                ? Number(opts?.autoResumeAtMs)
                : markVidsQuota
                  ? nextVidsMonthlyResetMs(nowMs)
                  : nextGeminiDailyResetMs(nowMs),
          }
        : {}),
    };
    if (paused) {
      this.idleSinceMs[lane] = null;
    }
    // Skeptic R4 #2: whenever VIDS or GEMINI leaves auto-quota state (either unpaused OR switched to manual pause), restore auto-rerouted lanes!
    if (lane === 'VIDS' && (!paused || (wasVidsQuota && !markVidsQuota))) {
      this.restoreAutoVidsQuotaReroutes();
    }
    if (lane === 'GEMINI' && (!paused || (wasGeminiQuota && !markGeminiQuota))) {
      this.restoreAutoGeminiQuotaReroutes();
    }
    this.persist();
    if (!paused || markQuota) void this.tick();
    return { ok: true, lane, paused: Boolean(paused) };
  }

  /** Called immediately when any short job releases a lane so the next queued short starts without waiting for watchdog. */
  notifyLaneReleased(laneRaw?: string): void {
    const lane = normalizeLane(laneRaw);
    if (lane) this.idleSinceMs[lane] = this.now();
    void this.tick();
  }

  configureWheel(opts: {
    docOrder?: string[];
    docsUsedInCycle?: string[];
    nextIndex?: number;
    nextTrailerSlot?: number;
    lastDocId?: string;
    resetCountedTargets?: boolean;
  }): { ok: true; wheel: ShortQueueWheelState; next: ShortQueueWheelPlan } | { ok: false; error: string } {
    // Skeptic R1 #4: validate and build full copy BEFORE mutating state; roll back if persist() fails
    const prev = this.state.wheel;
    const next: ShortQueueWheelState = {
      nextIndex: prev.nextIndex,
      nextTrailerSlot: prev.nextTrailerSlot,
      docOrder: [...prev.docOrder],
      docsUsedInCycle: [...prev.docsUsedInCycle],
      nextDocIndex: prev.nextDocIndex,
      lastDocId: prev.lastDocId,
      countedTargets: [...prev.countedTargets],
    };
    if (opts.docOrder !== undefined) {
      if (!Array.isArray(opts.docOrder)) return { ok: false, error: 'docOrder debe ser una lista de docId.' };
      next.docOrder = Array.from(new Set<string>(opts.docOrder.map((d) => String(d || '').trim()).filter(Boolean)));
      const set = new Set<string>(next.docOrder);
      next.docsUsedInCycle = next.docsUsedInCycle.filter((d) => set.has(d));
      if (next.docOrder.length > 0 && next.docsUsedInCycle.length >= next.docOrder.length) next.docsUsedInCycle = [];
      const firstUnused = next.docOrder.findIndex((d) => !next.docsUsedInCycle.includes(d));
      next.nextDocIndex = firstUnused >= 0 ? firstUnused : 0;
    }
    if (opts.docsUsedInCycle !== undefined) {
      if (!Array.isArray(opts.docsUsedInCycle)) return { ok: false, error: 'docsUsedInCycle debe ser una lista de docId.' };
      const set = new Set<string>(next.docOrder);
      next.docsUsedInCycle = Array.from(
        new Set<string>(opts.docsUsedInCycle.map((d) => String(d || '').trim()).filter((d) => Boolean(d) && (!next.docOrder.length || set.has(d))))
      );
      if (next.docOrder.length > 0 && next.docsUsedInCycle.length >= next.docOrder.length) next.docsUsedInCycle = [];
      const firstUnused = next.docOrder.findIndex((d) => !next.docsUsedInCycle.includes(d));
      next.nextDocIndex = firstUnused >= 0 ? firstUnused : 0;
    }
    if (opts.nextIndex !== undefined) {
      const idx = Math.floor(Number(opts.nextIndex));
      if (!Number.isInteger(idx) || idx < 0 || idx >= SHORT_QUEUE_WHEEL_KINDS.length) {
        return { ok: false, error: `nextIndex debe estar entre 0 y ${SHORT_QUEUE_WHEEL_KINDS.length - 1}.` };
      }
      next.nextIndex = idx;
    }
    if (opts.nextTrailerSlot !== undefined) {
      const ts = Math.floor(Number(opts.nextTrailerSlot));
      if (!Number.isInteger(ts) || ts < 1 || ts > 4) {
        return { ok: false, error: 'nextTrailerSlot debe estar entre 1 y 4.' };
      }
      next.nextTrailerSlot = ts as ShortTrailerType;
    }
    if (opts.lastDocId !== undefined) {
      next.lastDocId = String(opts.lastDocId || '').trim();
    }
    if (opts.resetCountedTargets) {
      next.countedTargets = [];
    }
    this.state.wheel = next;
    if (!this.persist()) {
      this.state.wheel = prev;
      return { ok: false, error: 'No se pudo guardar el estado de la rueda en disco.' };
    }
    void this.tick();
    return { ok: true, wheel: next, next: planNextWheelSlot(next) };
  }

  wheelStatus() {
    const running = this.activeRunningDocIds();
    return { ok: true, wheel: this.state.wheel, next: planNextWheelSlot(this.state.wheel, running), runningDocIds: [...running] };
  }

  private advanceWheelForLaunchedItem(item: ShortLaneQueueItem): void {
    // Skeptic R1 #5: review-only orders never consume a wheel slot or documentary turn
    if (item.what === 'review') return;
    const kind = inferPieceKindOfItem(item);
    // Format Explorer jumps ahead without disturbing the 5-slot wheel or full documentary cycle
    if (kind === 'format_explorer') return;
    const tKey = targetKeyOfItem(item);
    const w = this.state.wheel;
    // Skeptic R1 #3 (rotation): a continuation still records lastDocId so two continuations of the same doc don't run
    // back-to-back when another doc is available, without consuming another wheel slot or doc cycle turn.
    if (w.countedTargets.includes(tKey)) {
      w.lastDocId = item.docId;
      return;
    }
    w.countedTargets = [...w.countedTargets, tKey].slice(-MAX_TERMINAL_ITEMS);
    w.lastDocId = item.docId;
    // Advance wheel type pointer: if item matched a fallback type ahead in the 5-slot wheel, advance past that slot; else +1
    let matchedOffset = 0;
    for (let off = 0; off < SHORT_QUEUE_WHEEL_KINDS.length; off++) {
      if (SHORT_QUEUE_WHEEL_KINDS[(w.nextIndex + off) % SHORT_QUEUE_WHEEL_KINDS.length] === kind) {
        matchedOffset = off;
        break;
      }
    }
    w.nextIndex = (w.nextIndex + matchedOffset + 1) % SHORT_QUEUE_WHEEL_KINDS.length;
    if (kind === 'trailer') {
      // Skeptic R1 #3 + R3 #4: single canonical trailerSlotToType mapping used for both selection and advancing
      const executedType =
        Number.isInteger(Number(item.slot)) && Number(item.slot) >= 1
          ? trailerSlotToType(item.slot)
          : w.nextTrailerSlot;
      w.nextTrailerSlot = ((executedType % 4) + 1) as ShortTrailerType;
    }
    if (w.docOrder.includes(item.docId)) {
      if (!w.docsUsedInCycle.includes(item.docId)) {
        w.docsUsedInCycle = [...w.docsUsedInCycle, item.docId];
      }
      if (w.docsUsedInCycle.length >= w.docOrder.length) {
        w.docsUsedInCycle = [];
        w.nextDocIndex = 0;
      } else {
        const firstUnused = w.docOrder.findIndex((d) => !w.docsUsedInCycle.includes(d));
        w.nextDocIndex = firstUnused >= 0 ? firstUnused : 0;
      }
    }
  }

  private activeRunningDocIds(): Set<string> {
    const docIds = new Set<string>();
    const reviewTargetKeys = new Set<string>();
    for (const it of this.state.items) {
      if (it.status !== 'running') continue;
      if (it.what === 'review') {
        reviewTargetKeys.add(targetKeyOfItem(it));
        continue;
      }
      if (it.docId) docIds.add(it.docId);
    }
    for (const tKey of this.dispatchingTargets) {
      if (reviewTargetKeys.has(tKey)) continue;
      const cut = tKey.search(/[#~]/);
      const docId = (cut >= 0 ? tKey.slice(0, cut) : tKey).trim();
      if (docId) docIds.add(docId);
    }
    if (this.deps.getActiveDocIds) {
      for (const rawDocId of this.deps.getActiveDocIds()) {
        const d = String(rawDocId || '').trim();
        if (d) docIds.add(d);
      }
    } else {
      for (const lane of ALL_SHORT_LANES) {
        for (const busyDocId of extractBusyDocIds(this.deps.getLaneBusy(lane))) {
          docIds.add(busyDocId);
        }
      }
    }
    return docIds;
  }

  private pickNextGlobalDispatch(
    freeLanes: ShortLane[],
    nowMs: number,
    deferredPairs?: ReadonlySet<string>,
    yellowCloudOnly = false,
    blockedColaOrder: number | null = null
  ): { item: ShortLaneQueueItem; lane: ShortLane } | null {
    if (!freeLanes.length) return null;
    const runningTargets = new Set<string>(this.dispatchingTargets);
    for (const it of this.state.items) {
      if (it.status === 'running') runningTargets.add(targetKeyOfItem(it));
    }
    const runningDocIds = this.activeRunningDocIds();

    const allReadyQueued: ShortLaneQueueItem[] = [];
    const eligibleItems: Array<{ item: ShortLaneQueueItem; compatibleLanes: ShortLane[] }> = [];
    for (const it of this.state.items) {
      if (it.status !== 'queued') continue;
      // Skeptic R1 #1 (yellow-cloud): in yellow memory (pressure === 2), defer local-FFmpeg reviews until green.
      if (yellowCloudOnly && it.what === 'review') continue;
      // Skeptic #7: re-validate authorization, baseAt, and attempt cap before dispatch
      const valid = this.isItemDispatchValid(it);
      if (valid.ok === false) {
        it.status = 'needs_attention';
        it.finishedAt = nowMs;
        it.lastError = valid.reason;
        this.persist();
        continue;
      }
      if (it.retryAfterMs && nowMs < it.retryAfterMs) continue;
      if (runningTargets.has(targetKeyOfItem(it))) continue;
      // Hard rule (Raydel 12/30 04:07 PM): NEVER run two pieces of the same documentary simultaneously across lanes!
      if (it.what !== 'review' && runningDocIds.has(it.docId)) continue;
      allReadyQueued.push(it);
      const compatibleLanes = freeLanes.filter(
        (l) => it.allowedLanes.includes(l) && !(deferredPairs && deferredPairs.has(`${l}|${it.id}`))
      );
      if (!compatibleLanes.length) continue;
      eligibleItems.push({ item: it, compatibleLanes });
    }

    if (!eligibleItems.length) return null;

    const w = this.state.wheel;
    const plan = planNextWheelSlot(w, runningDocIds);
    const countedSet = new Set(w.countedTargets);
    const usedInCycleSet = new Set(w.docsUsedInCycle);
    const docOrderSet = new Set(w.docOrder);
    const isContinuationOrReview = (it: ShortLaneQueueItem) => it.what === 'review' || countedSet.has(targetKeyOfItem(it));
    const isFormatExplorer = (it: ShortLaneQueueItem) => inferPieceKindOfItem(it) === 'format_explorer';
    const hasColaOrder = (it: ShortLaneQueueItem) => Number.isInteger(it.colaOrder) && (it.colaOrder as number) > 0;
    // Skeptic R3 doubt + R5 doubt: if a lower-order Cola item (whose doc is NOT running) is waiting because its required
    // lane (e.g. VIDS for people) became busy OR it is waiting on retryAfterMs backoff, cap dispatch at that order so #18
    // never jumps ahead of #17!
    let effectiveBlockedOrder = blockedColaOrder;
    for (const it of this.state.items) {
      if (it.status !== 'queued' || it.what === 'review') continue;
      if (!hasColaOrder(it)) continue;
      if (runningDocIds.has(it.docId)) continue;
      const isEligible = eligibleItems.some((e) => e.item.id === it.id);
      if (!isEligible) {
        const ord = it.colaOrder as number;
        effectiveBlockedOrder = effectiveBlockedOrder !== null ? Math.min(effectiveBlockedOrder, ord) : ord;
      }
    }
    // Skeptic R2 #1: when La Cola is blocked at `effectiveBlockedOrder`, NEVER let legacy items or higher `colaOrder`
    // items jump ahead of the blocked slot (only Raydel-approved `format_explorer` or `colaOrder < effectiveBlockedOrder`).
    if (effectiveBlockedOrder !== null && effectiveBlockedOrder > 0) {
      const allowedBeforeBlock = eligibleItems.filter(
        ({ item }) => isFormatExplorer(item) || (hasColaOrder(item) && (item.colaOrder as number) < effectiveBlockedOrder)
      );
      if (!allowedBeforeBlock.length) return null;
      allowedBeforeBlock.sort((a, b) => {
        const aFe = isFormatExplorer(a.item) ? 0 : 1;
        const bFe = isFormatExplorer(b.item) ? 0 : 1;
        if (aFe !== bFe) return aFe - bFe;
        const ao = hasColaOrder(a.item) ? (a.item.colaOrder as number) : 999_999;
        const bo = hasColaOrder(b.item) ? (b.item.colaOrder as number) : 999_999;
        if (ao !== bo) return ao - bo;
        return a.item.enqueuedAt - b.item.enqueuedAt;
      });
      const chosen = allowedBeforeBlock[0];
      const lane =
        chosen.item.preferredLane !== 'auto' && chosen.compatibleLanes.includes(chosen.item.preferredLane)
          ? chosen.item.preferredLane
          : chosen.compatibleLanes[0];
      return { item: chosen.item, lane };
    }
    // Unified Cola order (Raydel 12/31/2026 07:52 AM + Skeptic R1 #4): when items carry explicit `colaOrder` from
    // La Cola, La Cola IS the single primary order — ONLY Raydel-approved `format_explorer` may jump ahead of `colaOrder`!
    const colaOrderedPool = eligibleItems.filter(({ item }) => isFormatExplorer(item) || hasColaOrder(item));
    if (colaOrderedPool.some(({ item }) => hasColaOrder(item))) {
      colaOrderedPool.sort((a, b) => {
        const aFe = isFormatExplorer(a.item) ? 0 : 1;
        const bFe = isFormatExplorer(b.item) ? 0 : 1;
        if (aFe !== bFe) return aFe - bFe;
        const ao = hasColaOrder(a.item) ? (a.item.colaOrder as number) : 999_999;
        const bo = hasColaOrder(b.item) ? (b.item.colaOrder as number) : 999_999;
        if (ao !== bo) return ao - bo;
        return a.item.enqueuedAt - b.item.enqueuedAt;
      });
      const chosen = colaOrderedPool[0];
      const lane =
        chosen.item.preferredLane !== 'auto' && chosen.compatibleLanes.includes(chosen.item.preferredLane)
          ? chosen.item.preferredLane
          : chosen.compatibleLanes[0];
      return { item: chosen.item, lane };
    }
    // Skeptic R1 #1 + R6 #1 + R2 #1 + R3 #1 (rotation): whenever docOrder is configured (>=1 doc), NEW wheel pieces
    // MUST belong to docOrder; never repeat a doc already used in the current cycle, and avoid `avoidDocId` whenever
    // more than one FREE (non-running) remaining doc exists in the cycle.
    const freeRemainingDocsCount = plan.remainingDocsInCycle.filter((d) => !runningDocIds.has(d)).length;
    const blockedByDocCycle = (it: ShortLaneQueueItem) =>
      !isFormatExplorer(it) &&
      !isContinuationOrReview(it) &&
      w.docOrder.length >= 1 &&
      (!docOrderSet.has(it.docId) ||
        (w.docOrder.length >= 2 &&
          (usedInCycleSet.has(it.docId) ||
            (freeRemainingDocsCount > 1 && it.docId === plan.avoidDocId))));

    const wheelKindDistance = (it: ShortLaneQueueItem): number => {
      const kind = inferPieceKindOfItem(it);
      if (kind === 'format_explorer') return -2;
      for (let off = 0; off < SHORT_QUEUE_WHEEL_KINDS.length; off++) {
        if (SHORT_QUEUE_WHEEL_KINDS[(plan.wheelIndex + off) % SHORT_QUEUE_WHEEL_KINDS.length] === kind) {
          // Skeptic R1 #3 + R3 #4: unified trailerSlotToType matching for both primary and fallback trailer slots
          if (kind === 'trailer') {
            return trailerSlotToType(it.slot) === w.nextTrailerSlot ? off : off + 0.5;
          }
          return off;
        }
      }
      return 10;
    };

    // Skeptic R2 #2 + R3 #3 + R4 #2 + R5 #1 + R6 #1: unify membership, turn, and wheel-type filtering for any docOrder.length >= 1
    const requiredNextDocId = w.docOrder.length >= 1 ? plan.nextDocId : null;
    let requiredMinKindDist: number | null = null;
    if (requiredNextDocId) {
      const docReadyNew = allReadyQueued.filter(
        (it) => !isFormatExplorer(it) && !isContinuationOrReview(it) && !blockedByDocCycle(it) && it.docId === requiredNextDocId
      );
      if (docReadyNew.length > 0) {
        requiredMinKindDist = Math.min(...docReadyNew.map(wheelKindDistance));
      }
    }

    let pool = eligibleItems;
    if (w.docOrder.length >= 1) {
      pool = eligibleItems.filter(({ item }) => {
        if (isFormatExplorer(item) || isContinuationOrReview(item)) return true;
        if (blockedByDocCycle(item)) return false;
        if (requiredNextDocId && item.docId !== requiredNextDocId) return false;
        if (requiredMinKindDist !== null && wheelKindDistance(item) > requiredMinKindDist) return false;
        return true;
      });
      if (!pool.length) return null;
    } else if (plan.avoidDocId) {
      const nonSameDoc = eligibleItems.filter(
        ({ item }) => isFormatExplorer(item) || isContinuationOrReview(item) || item.docId !== plan.avoidDocId
      );
      if (nonSameDoc.length > 0) pool = nonSameDoc;
    }

    const docRank = (docId: string): number => {
      if (!w.docOrder.length) return 9999;
      const idx = plan.remainingDocsInCycle.indexOf(docId);
      return idx >= 0 ? idx : 5000;
    };

    // Skeptic R1 #1 + R1 #3 (rotation): pick globally by Format Explorer -> non-repeating continuation/review ->
    // fixed doc order -> 5-type wheel -> repeating continuation (only if no other doc available) -> priority -> FIFO.
    const isFreshContinuationOrReview = (it: ShortLaneQueueItem) =>
      it.what === 'review' || (isContinuationOrReview(it) && (!plan.avoidDocId || it.docId !== plan.avoidDocId));
    const isRepeatingContinuation = (it: ShortLaneQueueItem) =>
      it.what !== 'review' && isContinuationOrReview(it) && Boolean(plan.avoidDocId) && it.docId === plan.avoidDocId;
    pool.sort((a, b) => {
      const aFe = isFormatExplorer(a.item) ? 0 : 1;
      const bFe = isFormatExplorer(b.item) ? 0 : 1;
      if (aFe !== bFe) return aFe - bFe;
      const aRep = isRepeatingContinuation(a.item) ? 1 : 0;
      const bRep = isRepeatingContinuation(b.item) ? 1 : 0;
      if (aRep !== bRep) return aRep - bRep;
      const aCont = isFreshContinuationOrReview(a.item) ? 0 : 1;
      const bCont = isFreshContinuationOrReview(b.item) ? 0 : 1;
      if (aCont !== bCont) return aCont - bCont;
      const da = docRank(a.item.docId);
      const db = docRank(b.item.docId);
      if (da !== db) return da - db;
      const ka = wheelKindDistance(a.item);
      const kb = wheelKindDistance(b.item);
      if (ka !== kb) return ka - kb;
      if (a.item.priority !== b.item.priority) return b.item.priority - a.item.priority;
      return a.item.enqueuedAt - b.item.enqueuedAt;
    });

    const chosen = pool[0];
    const lane =
      chosen.item.preferredLane !== 'auto' && chosen.compatibleLanes.includes(chosen.item.preferredLane)
        ? chosen.item.preferredLane
        : chosen.compatibleLanes[0];
    return { item: chosen.item, lane };
  }

  private checkIdleAlerts(nowMs: number, enabled: boolean): void {
    const queuedCount = this.state.items.filter((i) => i.status === 'queued').length;
    const activeLanes = ALL_SHORT_LANES.filter((l) => Boolean(this.deps.getLaneBusy(l)) || this.dispatchingLanes.has(l));
    const shouldWatchIdle = enabled && (queuedCount > 0 || activeLanes.length > 0);

    for (const lane of ALL_SHORT_LANES) {
      const busy = Boolean(this.deps.getLaneBusy(lane)) || this.dispatchingLanes.has(lane);
      const paused = Boolean(this.state.pausedLanes[lane]?.paused);
      if (busy || paused || !shouldWatchIdle) {
        this.idleSinceMs[lane] = null;
        continue;
      }
      if (this.idleSinceMs[lane] === null) {
        this.idleSinceMs[lane] = nowMs;
        continue;
      }
      const idleMs = nowMs - this.idleSinceMs[lane]!;
      if (idleMs >= this.idleAlertMs && nowMs - this.lastIdleAlertAt[lane] >= this.idleAlertMs) {
        this.lastIdleAlertAt[lane] = nowMs;
        const mins = Math.floor(idleMs / 60_000);
        this.pushAlert({
          kind: 'lane_idle',
          lane,
          idleMinutes: mins,
          message: `La vía ${lane} lleva ${mins} min libre (en cola: ${queuedCount}, otras activas: ${activeLanes.join(', ') || 'ninguna'}).`,
        });
      }
    }
  }

  tick(): Promise<void> {
    if (this.tickInFlight && this.tickPromise) {
      this.tickAgain = true;
      return this.tickPromise;
    }
    this.tickInFlight = true;
    const run = (async () => {
      try {
        do {
          this.tickAgain = false;
          await this.runSingleTickPass();
        } while (this.tickAgain);
      } finally {
        this.tickInFlight = false;
        this.tickPromise = null;
      }
    })();
    this.tickPromise = run;
    return run;
  }

  private async runSingleTickPass(): Promise<void> {
    const nowMs = this.now();
    // Skeptic R1 doubt: automatically unpause VIDS once its temporary daily-quota cooldown expires
    let unpausedAny = false;
    for (const lane of ALL_SHORT_LANES) {
      const p = this.state.pausedLanes[lane];
      if (p?.paused && typeof p.autoResumeAtMs === 'number' && p.autoResumeAtMs > 0 && nowMs >= p.autoResumeAtMs) {
        this.state.pausedLanes[lane] = { paused: false, reason: '', updatedAt: nowMs };
        if (lane === 'VIDS') this.restoreAutoVidsQuotaReroutes();
        if (lane === 'GEMINI') this.restoreAutoGeminiQuotaReroutes();
        unpausedAny = true;
        this.deps.log?.(`[Cola3Vías] Vía ${lane} reactivada automáticamente tras expirar su pausa por cuota.`);
      }
    }
    if (unpausedAny) this.persist();
      if (!this.isEnabled()) {
        this.lastSkipReason = 'interruptor apagado';
        this.checkIdleAlerts(nowMs, false);
        return;
      }

    const initialLoad = await this.deps.checkMacLoad();
    if (!this.isEnabled()) {
      this.lastSkipReason = 'interruptor apagado durante la comprobación de carga';
      this.checkIdleAlerts(this.now(), false);
      return;
    }
    if (!initialLoad.ok) {
        this.lastSkipReason = initialLoad.reason || 'carga de Mac sobre límite seguro';
        this.checkIdleAlerts(nowMs, true);
        return;
      }
      this.lastSkipReason = '';

      // Skeptic R1 #1 + R2 #5: visit all pending (item, lane) combinations at most once per tick (never starve after 30 defers)
      const deferredPairs = new Set<string>();
      let refillPasses = 0;
      const refilledLanesSeen = new Set<ShortLane>();
      let tickBlockedColaOrder: number | null = null;
      let tickUnqueuedColaOrder: number | null = null;
      const maxSteps = Math.max(6, (this.state.items.length + 6) * ALL_SHORT_LANES.length + ALL_SHORT_LANES.length);
      for (let guard = 0; guard < maxSteps; guard++) {
        // Skeptic #8: re-check kill/enable switch AND Mac load right before EACH lane launch!
        if (!this.isEnabled()) {
          this.lastSkipReason = 'interruptor apagado durante el despacho';
          break;
        }
        const laneLoad = await this.deps.checkMacLoad();
        if (!this.isEnabled()) {
          this.lastSkipReason = 'interruptor apagado durante la comprobación de carga';
          break;
        }
        if (!laneLoad.ok) {
          this.lastSkipReason = laneLoad.reason || 'carga de Mac sobre límite seguro';
          break;
        }
        const freeLanes: ShortLane[] = [];
        for (const l of ALL_SHORT_LANES) {
          if (this.state.pausedLanes[l]?.paused) continue;
          if (this.dispatchingLanes.has(l)) continue;
          if (this.deps.getLaneBusy(l)) {
            this.idleSinceMs[l] = null;
            continue;
          }
          freeLanes.push(l);
        }
        if (!freeLanes.length) break;

        // Skeptic R1 #4 & #5 + R2 #1 + R9 #2 + R10 #1: consult La Cola FIRST (and again if a newly-freed lane appears
        // OR a valid unqueued Cola slot remained pending after a previous dispatch shifted lanes!), cap at 4 passes per tick,
        // keep the barrier at min(blockedOrder, firstUnqueuedPendingOrder), and ALWAYS re-check switch/load/lanes AFTER refill!
        let activeFreeLanes = freeLanes;
        let yellowCloudOnly = Boolean(laneLoad.yellowCloudAllowed);
        const hasNewlyFreeLane = activeFreeLanes.some((l) => !refilledLanesSeen.has(l));
        const shouldRefillNow =
          Boolean(this.deps.discoverRefillCandidates) &&
          refillPasses < 4 &&
          (refillPasses === 0 || hasNewlyFreeLane || tickUnqueuedColaOrder !== null);
        if (shouldRefillNow) {
          refillPasses += 1;
          for (const l of activeFreeLanes) refilledLanesSeen.add(l);
          const refillRes = await this.tryAutoRefill(activeFreeLanes);
          if (!this.isEnabled()) {
            this.lastSkipReason = 'interruptor apagado durante el autorrelleno';
            break;
          }
          const postRefillLoad = await this.deps.checkMacLoad();
          if (!this.isEnabled()) {
            this.lastSkipReason = 'interruptor apagado durante la comprobación de carga tras autorrelleno';
            break;
          }
          if (!postRefillLoad.ok) {
            this.lastSkipReason = postRefillLoad.reason || 'carga de Mac sobre límite seguro tras autorrelleno';
            break;
          }
          yellowCloudOnly = Boolean(postRefillLoad.yellowCloudAllowed);
          activeFreeLanes = [];
          for (const l of ALL_SHORT_LANES) {
            if (this.state.pausedLanes[l]?.paused) continue;
            if (this.dispatchingLanes.has(l)) continue;
            if (this.deps.getLaneBusy(l)) {
              this.idleSinceMs[l] = null;
              continue;
            }
            activeFreeLanes.push(l);
          }
          if (refillRes.added > 0 && !refillRes.blockedReason) {
            this.clearRefillBlockedNotice();
          }
          if (!activeFreeLanes.length) {
            // Skeptic #2: do NOT clear the reminder just because other lanes briefly became busy;
            // only clear when the queue actually advanced or the block itself resolved.
            break;
          }
          tickUnqueuedColaOrder = refillRes.firstUnqueuedPendingOrder;
          if (refillRes.blockedOrder !== null && refillRes.firstUnqueuedPendingOrder !== null) {
            tickBlockedColaOrder = Math.min(refillRes.blockedOrder, refillRes.firstUnqueuedPendingOrder);
          } else {
            tickBlockedColaOrder = refillRes.blockedOrder ?? refillRes.firstUnqueuedPendingOrder;
          }
          if (refillRes.blockedReason) {
            this.lastSkipReason = refillRes.blockedReason;
            this.maybeNotifyRefillBlocked(activeFreeLanes, refillRes.blockedReason);
          } else {
            this.clearRefillBlockedNotice();
          }
          if (refillRes.haltDispatch) {
            break;
          }
        }

        const picked = this.pickNextGlobalDispatch(
          activeFreeLanes,
          this.now(),
          deferredPairs,
          yellowCloudOnly,
          tickBlockedColaOrder
        );
        if (!picked) {
          if (yellowCloudOnly && this.state.items.some((i) => i.status === 'queued' && i.what === 'review')) {
            this.lastSkipReason = 'memoria en amarillo: revisiones locales aplazadas hasta verde';
          }
          break;
        }
        const { item, lane } = picked;

        const targetKey = targetKeyOfItem(item);
        const prevStatus = item.status;
        const prevAttempts = item.attempts;
        const prevAssignedLane = item.assignedLane;
        const prevStartedAt = item.startedAt;

        item.status = 'running';
        item.assignedLane = lane;
        item.attempts += 1;
        item.startedAt = this.now();
        item.lastError = undefined;

        // Skeptic #5: MUST persist `running` state cleanly BEFORE launching so a crash/restart can never re-run it!
        if (!this.persist()) {
          item.status = prevStatus;
          item.attempts = prevAttempts;
          item.assignedLane = prevAssignedLane;
          item.startedAt = prevStartedAt;
          this.lastSkipReason = 'no se pudo guardar estado running en disco antes de lanzar';
          break;
        }

        this.dispatchingLanes.add(lane);
        this.dispatchingTargets.add(targetKey);

        const pausedLanes: Record<ShortLane, boolean> = {
          FLOW: Boolean(this.state.pausedLanes.FLOW?.paused),
          VIDS: Boolean(this.state.pausedLanes.VIDS?.paused),
          GEMINI: Boolean(this.state.pausedLanes.GEMINI?.paused),
        };
        const vidsQuotaExhausted = Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted === true);
        const vidsQuotaUpdatedAt = vidsQuotaExhausted ? Number(this.state.pausedLanes.VIDS?.updatedAt || 0) : 0;
        // Allow manual reroute to FLOW for people scenes ONLY when:
        // 1) VIDS is auto-paused due to daily quota exhaustion (never manual pause),
        // 2) This item was explicitly manually rerouted with `preferredLane === 'FLOW'` during THIS quota window, AND
        // 3) This item is strictly the head Cola slot (no earlier queued, needs_attention, running, or blocked Cola slot ahead of it).
        const itemOrder = Number(item.colaOrder);
        const hasValidColaOrder = Number.isInteger(itemOrder) && itemOrder > 0;
        const hasEarlierActiveColaItem = hasValidColaOrder
          ? this.state.items.some(
              (other) =>
                other.id !== item.id &&
                other.what !== 'review' &&
                (other.status === 'queued' || other.status === 'needs_attention' || other.status === 'running') &&
                Number.isInteger(Number(other.colaOrder)) &&
                Number(other.colaOrder) > 0 &&
                Number(other.colaOrder) < itemOrder
            )
          : false;
        const blockedByEarlierCola =
          hasValidColaOrder && tickBlockedColaOrder !== null && itemOrder > tickBlockedColaOrder;
        const isHeadColaSlot = hasValidColaOrder && !hasEarlierActiveColaItem && !blockedByEarlierCola;
        const manualFlowEligibleBase = Boolean(
          lane === 'FLOW' &&
            vidsQuotaExhausted &&
            vidsQuotaUpdatedAt > 0 &&
            item.what !== 'review' &&
            item.laneOverride === true &&
            item.laneOverrideSource === 'manual' &&
            item.preferredLane === 'FLOW' &&
            item.allowedLanes.includes('FLOW') &&
            Number(item.manualOverrideVidsQuotaUpdatedAt || 0) === vidsQuotaUpdatedAt
        );
        const manualFlowPeopleOverride = Boolean(manualFlowEligibleBase && isHeadColaSlot);
        const manualFlowPeopleWaitingForHead = Boolean(manualFlowEligibleBase && hasValidColaOrder && !isHeadColaSlot);
        let launchRes: Awaited<ReturnType<ShortLaneQueueDeps['dispatchToLane']>>;
        try {
          launchRes = await this.deps.dispatchToLane(item, lane, {
            pausedLanes,
            vidsQuotaExhausted,
            ...(manualFlowPeopleOverride ? { manualFlowPeopleOverride: true } : {}),
            ...(manualFlowPeopleWaitingForHead ? { manualFlowPeopleWaitingForHead: true } : {}),
          });
        } catch (err: any) {
          launchRes = { ok: false, error: String(err?.message || err || 'Error al arrancar pedido.'), retryable: lane !== 'FLOW' };
        }

        if (launchRes.ok === false) {
          this.dispatchingLanes.delete(lane);
          this.dispatchingTargets.delete(targetKey);
          if (launchRes.deferred) {
            // Deferred before launching anything: revert cleanly (keeping idleSinceMs intact!) and try next item/lane
            item.status = prevStatus;
            item.attempts = prevAttempts;
            item.assignedLane = prevAssignedLane;
            item.startedAt = prevStartedAt;
            this.persist();
            this.lastSkipReason = launchRes.error;
            deferredPairs.add(`${lane}|${item.id}`);
            continue;
          }
          this.handleItemFailure(item, launchRes.error, launchRes.retryable !== false && lane !== 'FLOW');
          continue;
        }

        // Skeptic R4 #2: clear idleSinceMs ONLY after the lane actually accepted and started the job!
        this.idleSinceMs[lane] = null;
        this.advanceWheelForLaunchedItem(item);
        this.persist();

        // Wait asynchronously for completion; release lane & immediately refill when done!
        void launchRes.waitCompletion
          .then(
            (fin) => fin,
            (err: any) => ({
              ok: false,
              error: String(err?.message || err || 'Excepción en la ejecución de escenas.'),
              nonRetryable: lane === 'FLOW',
            })
          )
          .then((fin) => {
            this.dispatchingLanes.delete(lane);
            this.dispatchingTargets.delete(targetKey);
            if (item.status === 'cancelled') {
              this.persist();
            } else if (fin.ok) {
              item.status = 'done';
              item.finishedAt = this.now();
              item.lastError = undefined;
              this.persist();
            } else {
              // Skeptic #2: NEVER auto-retry a FLOW execution that started (could have charged credits or be uncertain)
              const allowRetry = fin.nonRetryable !== true && lane !== 'FLOW';
              this.handleItemFailure(item, fin.error || 'Falló la generación de escenas.', allowRetry);
            }
            this.notifyLaneReleased(lane);
          });
      }

      this.checkIdleAlerts(this.now(), this.isEnabled());
  }

  private handleItemFailure(item: ShortLaneQueueItem, errorMsg: string, retryable: boolean): void {
    const cleanErr = String(errorMsg || 'Fallo desconocido').slice(0, 400);
    item.lastError = cleanErr;
    // Raydel & Despachador (12/31 6:06–6:07 PM): Google Vids quota is MONTHLY (resets 1st of month at 00:00 PT / 03:00 ET).
    // Auto-pause VIDS until the monthly reset and automatically route people scenes to FLOW (Lower Priority 0 cr first,
    // up to 24 cr cap) or GEMINI (0 cr) without stalling!
    const isVidsQuota =
      item.assignedLane === 'VIDS' && item.what !== 'review' && isVidsQuotaErrorMessage(cleanErr);
    // Skeptic R5 #1: if VIDS was ALREADY manually paused, preserve the manual pause and do NOT activate auto-quota reroute!
    const vidsManuallyPaused = Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted !== true);
    if (isVidsQuota && !vidsManuallyPaused) {
      const nowMs = this.now();
      const resetAtMs = nextVidsMonthlyResetMs(nowMs);
      this.state.pausedLanes.VIDS = {
        paused: true,
        quotaExhausted: true,
        autoResumeAtMs: resetAtMs,
        reason: 'Cuota mensual de Google Vids agotada (auto-pausa hasta el 1.º del mes, 3:00 AM NY; personas desviadas a Flow/Gemini).',
        updatedAt: nowMs,
      };
      this.snapshotOriginalBeforeFirstQuota(item);
      const nextTags = [...new Set<'vids_quota' | 'gemini_quota'>([...this.activeQuotaTagsOf(item), 'vids_quota'])];
      const geminiAlsoExhausted = Boolean(this.state.pausedLanes.GEMINI?.paused && this.state.pausedLanes.GEMINI?.quotaExhausted === true);
      if (geminiAlsoExhausted && !nextTags.includes('gemini_quota')) nextTags.push('gemini_quota');
      item.allowedLanes = geminiAlsoExhausted ? ['FLOW'] : ['FLOW', 'GEMINI'];
      item.preferredLane = 'FLOW';
      item.laneOverride = true;
      item.laneOverrideSource = geminiAlsoExhausted ? 'gemini_quota' : 'vids_quota';
      item.activeQuotaReroutes = nextTags;
      item.status = 'queued';
      item.attempts = 0;
      item.finishedAt = undefined;
      item.retryAfterMs = nowMs + 5_000;
      this.persist();
      this.deps.log?.(
        `[Cola3Vías] Cuota mensual de VIDS agotada en ${item.id}: auto-pausa hasta ${new Date(resetAtMs).toISOString()} y desvío automático a FLOW/GEMINI.`
      );
      this.pushAlert({
        kind: 'refill_blocked',
        lane: 'VIDS',
        itemId: item.id,
        message: `Cuota mensual de Google Vids agotada: VIDS en pausa hasta el 1.º del mes (3:00 AM NY) y ${item.id} reasignado a FLOW/GEMINI respetando el orden de La Cola.`,
      });
      return;
    }
    // Despachador (12/31 8:39 PM): if Gemini web video hits its daily limit ("Create video" chip blocked),
    // auto-pause ONLY the GEMINI video lane until 3:00 AM NY (Create image & reviews keep working!),
    // show a clear alert, and reroute the item to FLOW if FLOW is already authorized — never loop retrying!
    const isGeminiVideoQuota =
      item.assignedLane === 'GEMINI' && item.what !== 'review' && isGeminiVideoQuotaErrorMessage(cleanErr);
    const geminiManuallyPaused = Boolean(
      this.state.pausedLanes.GEMINI?.paused && this.state.pausedLanes.GEMINI?.quotaExhausted !== true
    );
    if (isGeminiVideoQuota && !geminiManuallyPaused) {
      const nowMs = this.now();
      const resetAtMs = nextGeminiDailyResetMs(nowMs);
      this.state.pausedLanes.GEMINI = {
        paused: true,
        quotaExhausted: true,
        autoResumeAtMs: resetAtMs,
        reason:
          'Cuota diaria de video en Gemini agotada (Create video bloqueado; Create image sigue activo; auto-pausa hasta 3:00 AM NY).',
        updatedAt: nowMs,
      };
      const fallbackLanes: ShortLane[] = (['FLOW', 'VIDS'] as ShortLane[]).filter(
        (lane) => item.allowedLanes.includes(lane) && !this.state.pausedLanes[lane]?.paused
      );
      if (fallbackLanes.length > 0) {
        this.snapshotOriginalBeforeFirstQuota(item);
        const nextTags = [...new Set<'vids_quota' | 'gemini_quota'>([...this.activeQuotaTagsOf(item), 'gemini_quota'])];
        item.allowedLanes = fallbackLanes;
        item.preferredLane = fallbackLanes.length === 1 ? fallbackLanes[0] : 'auto';
        item.laneOverride = true;
        item.laneOverrideSource = 'gemini_quota';
        item.activeQuotaReroutes = nextTags;
        item.status = 'queued';
        item.attempts = 0;
        item.finishedAt = undefined;
        item.retryAfterMs = nowMs + 5_000;
        this.persist();
        const targetLabel = fallbackLanes.join('/');
        this.deps.log?.(
          `[Cola3Vías] Cuota diaria de video en GEMINI agotada en ${item.id}: auto-pausa hasta ${new Date(resetAtMs).toISOString()} (Create image sigue activo) y desvío automático a ${targetLabel}.`
        );
        this.pushAlert({
          kind: 'refill_blocked',
          lane: 'GEMINI',
          itemId: item.id,
          message: `Cuota diaria de video en Gemini agotada (Create image sigue activo): vía de video GEMINI en pausa hasta las 3:00 AM NY y ${item.id} reasignado a ${targetLabel} sin bucle.`,
        });
        return;
      }
      item.status = 'needs_attention';
      item.finishedAt = nowMs;
      this.persist();
      this.pushAlert({
        kind: 'refill_blocked',
        lane: 'GEMINI',
        itemId: item.id,
        message: `Cuota diaria de video en Gemini agotada (Create image sigue activo): vía de video GEMINI en pausa hasta las 3:00 AM NY; ${item.id} requiere atención porque no queda ninguna otra vía autorizada sin pausa (FLOW/VIDS).`,
      });
      return;
    }
    // Skeptic R3 #1 + double-quota cascade: if VIDS/GEMINI quota unpaused while running, reconcile before requeuing!
    const vidsQuotaActive = Boolean(this.state.pausedLanes.VIDS?.paused && this.state.pausedLanes.VIDS?.quotaExhausted === true);
    if (!vidsQuotaActive) this.reconcileItemOnQuotaRecovered(item, 'vids_quota');
    const geminiQuotaActive = Boolean(this.state.pausedLanes.GEMINI?.paused && this.state.pausedLanes.GEMINI?.quotaExhausted === true);
    if (!geminiQuotaActive) this.reconcileItemOnQuotaRecovered(item, 'gemini_quota');
    const cap = Math.min(MAX_ALLOWED_ATTEMPTS, item.maxAttempts || MAX_ALLOWED_ATTEMPTS);
    if (retryable && item.attempts < cap) {
      item.status = 'queued';
      item.retryAfterMs = this.now() + this.retryCooldownMs;
      this.persist();
      this.deps.log?.(`[Cola3Vías] Reintento 1/1 programado para ${item.id} (${cleanErr}).`);
      return;
    }
    item.status = 'needs_attention';
    item.finishedAt = this.now();
    this.persist();
    this.pushAlert({
      kind: 'item_needs_attention',
      lane: item.assignedLane,
      itemId: item.id,
      message: `Pedido ${item.id} (${item.label || targetKeyOfItem(item)}) requiere atención tras ${item.attempts} intento(s): ${cleanErr}`,
    });
  }

  status() {
    const nowMs = this.now();
    const enabled = this.isEnabled();
    const lanes = Object.fromEntries(
      ALL_SHORT_LANES.map((lane) => {
        const busy = this.deps.getLaneBusy(lane) || (this.dispatchingLanes.has(lane) ? 'cola-3-vias' : null);
        const idleSince = this.idleSinceMs[lane];
        return [
          lane,
          {
            busy,
            paused: Boolean(this.state.pausedLanes[lane]?.paused),
            pauseReason: this.state.pausedLanes[lane]?.reason || '',
            quotaExhausted: Boolean(this.state.pausedLanes[lane]?.quotaExhausted),
            autoResumeAtMs: this.state.pausedLanes[lane]?.autoResumeAtMs || null,
            idleMinutes: !busy && idleSince !== null ? Math.floor((nowMs - idleSince) / 60_000) : 0,
          },
        ];
      })
    );
    return {
      ok: true,
      enabled,
      enableSwitchPath: this.enableSwitchPath,
      killSwitchPath: this.killSwitchPath,
      lastSkipReason: this.lastSkipReason,
      idleAlertMinutes: Math.round(this.idleAlertMs / 60_000),
      lanes,
      runningDocIds: [...this.activeRunningDocIds()],
      wheel: this.state.wheel,
      nextWheel: planNextWheelSlot(this.state.wheel, this.activeRunningDocIds()),
      counts: {
        queued: this.state.items.filter((i) => i.status === 'queued').length,
        running: this.state.items.filter((i) => i.status === 'running').length,
        needsAttention: this.state.items.filter((i) => i.status === 'needs_attention').length,
        done: this.state.items.filter((i) => i.status === 'done').length,
      },
      items: this.state.items,
      alerts: this.state.alerts.slice(-20),
      autoRefill: {
        enabled: Boolean(this.deps.discoverRefillCandidates),
        lastRefillAt: this.lastRefillAt,
        lastRefillAdded: this.lastRefillAdded,
        lastRefillBlockedAt: this.lastRefillBlockedAt,
        lastRefillBlockedReason: this.lastRefillBlockedReason,
      },
    };
  }
}
