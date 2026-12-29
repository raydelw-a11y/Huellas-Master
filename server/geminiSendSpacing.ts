// Global single-queue spacing gate for ALL server-originated Gemini Web requests (audit-prompt,
// ask-external, gemini-largo, docReviewGemini, shortReview, production reviews, checks/script, stage prompts).
// Enforces at least 5 seconds between any two Gemini Web dispatches across all tabs and queues.
// Excludes TTS REST API, Google Vids, Google Flow, Suno/Flow Music, non-send control commands, and chat resumes.
import fs from 'node:fs';
import path from 'node:path';

export const GEMINI_MIN_SEND_SPACING_MS = 5_000;

export interface GeminiSendCandidate {
  pool: 'cmd' | 'ext' | 'long';
  id: string;
  key: string;
  createdAt?: number;
}

export interface GeminiSendSpacerSnapshot {
  minGapMs: number;
  lastGrantedAtMs: number;
  lastGrantedKey: string;
  nextAllowedAtMs: number;
  waitMs: number;
  grantedCount: number;
  blockedCount: number;
  lateClaimCount: number;
}

export type GeminiSendAcquireResult =
  | { ok: true; waitedMs: number; alreadyGranted: boolean }
  | { ok: false; retryAfterMs: number; heldBy: string };

/**
 * Returns true ONLY for commands that actually send a prompt to Gemini Web.
 * Vids, Flow, Suno/Flow Music, and control commands (rename/stop/check) are NOT spaced here.
 */
export function isGeminiWebSendCommand(cmd: any): boolean {
  if (!cmd || cmd.action !== 'SEND_PROMPT') return false;
  if (cmd.vidsOrder || cmd.flowOrder || cmd.sunoOrder || cmd.musicOrder) return false;
  return true;
}

const sortCreatedAt = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
};

export function createGeminiSendSpacer(
  opts: {
    minGapMs?: number;
    now?: () => number;
    /** Optional monotonic clock in ms (defaults to `opts.now` if provided, else `hrtime.bigint`). */
    monoNow?: () => number;
    /** Optional JSON file path to persist the last dispatch timestamp across server restarts. */
    stateFile?: string;
  } = {}
) {
  const minGapMs = Math.max(0, Math.floor(Number(opts.minGapMs ?? GEMINI_MIN_SEND_SPACING_MS)));
  const wallNow = opts.now || (() => Date.now());
  const useHrtime = !opts.monoNow && !opts.now;
  const monoNow = opts.monoNow || (useHrtime ? () => Number(process.hrtime.bigint() / 1_000_000n) : wallNow);
  const stateFile = opts.stateFile ? String(opts.stateFile) : '';

  let hasDispatched = false;
  let lastWallMs = 0;
  let lastMonoMs = 0;
  let lastGrantedKey = '';
  let grantedCount = 0;
  let blockedCount = 0;
  let lateClaimCount = 0;

  // Recover remaining cooldown after a server restart (if any).
  if (stateFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const savedWall = Number(saved?.lastGrantedAtMs);
      const nowW = wallNow();
      if (Number.isFinite(savedWall) && savedWall > 0 && nowW >= savedWall && nowW - savedWall < minGapMs) {
        hasDispatched = true;
        lastWallMs = savedWall;
        lastMonoMs = monoNow() - (nowW - savedWall);
        lastGrantedKey = String(saved?.lastGrantedKey || '');
      }
    } catch {}
  }

  const persistState = (wallTs: number, key: string): void => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ lastGrantedAtMs: wallTs, lastGrantedKey: key }));
      fs.renameSync(tmp, stateFile);
    } catch {}
  };

  const waitMs = (atMono = monoNow()): number => {
    if (!hasDispatched) return 0;
    const elapsed = atMono - lastMonoMs;
    if (elapsed < 0) return minGapMs;
    return Math.max(0, minGapMs - elapsed);
  };

  const canSendNow = (atMono = monoNow()): boolean => waitMs(atMono) === 0;

  const isSameActiveSlot = (cleanKey: string, atMono: number): boolean =>
    hasDispatched && Boolean(cleanKey) && cleanKey === lastGrantedKey && atMono >= lastMonoMs && atMono - lastMonoMs < minGapMs;

  const recordDispatch = (key: string, atMono = monoNow(), atWall = wallNow()): void => {
    const cleanKey = String(key || '').trim();
    if (isSameActiveSlot(cleanKey, atMono)) {
      // Refresh forward when the winning order actually starts claiming (monotonic, never moves backwards).
      if (atMono > lastMonoMs) {
        lastMonoMs = atMono;
        lastWallMs = Math.max(lastWallMs, atWall);
        persistState(lastWallMs, lastGrantedKey);
      }
      return;
    }
    hasDispatched = true;
    lastMonoMs = atMono;
    lastWallMs = atWall;
    lastGrantedKey = cleanKey;
    grantedCount += 1;
    persistState(lastWallMs, lastGrantedKey);
  };

  /**
   * Used by claim endpoints that cannot reject already-handed-out commands (e.g. claim-gemini-command):
   * - If the claiming key already holds the active slot, refreshes its cooldown forward.
   * - If the slot is free, grants and records it.
   * - If ANOTHER key currently holds the active slot, counts a late claim WITHOUT clobbering the active slot owner.
   */
  const recordClaimWithoutClobber = (key: string, atMono = monoNow(), atWall = wallNow()): boolean => {
    const cleanKey = String(key || '').trim();
    if (isSameActiveSlot(cleanKey, atMono) || canSendNow(atMono)) {
      recordDispatch(cleanKey, atMono, atWall);
      return true;
    }
    lateClaimCount += 1;
    return false;
  };

  const tryAcquire = (key: string, atMono = monoNow(), atWall = wallNow()): GeminiSendAcquireResult => {
    const cleanKey = String(key || '').trim();
    // Idempotent for the exact order already granted the current slot by the poll response.
    if (isSameActiveSlot(cleanKey, atMono)) {
      return { ok: true, waitedMs: 0, alreadyGranted: true };
    }
    const remaining = waitMs(atMono);
    if (remaining > 0) {
      blockedCount += 1;
      return { ok: false, retryAfterMs: remaining, heldBy: lastGrantedKey };
    }
    recordDispatch(cleanKey, atMono, atWall);
    return { ok: true, waitedMs: 0, alreadyGranted: false };
  };

  const snapshot = (atMono = monoNow()): GeminiSendSpacerSnapshot => {
    const remaining = waitMs(atMono);
    return {
      minGapMs,
      lastGrantedAtMs: hasDispatched ? lastWallMs : 0,
      lastGrantedKey,
      nextAllowedAtMs: hasDispatched ? lastWallMs + minGapMs : 0,
      waitMs: remaining,
      grantedCount,
      blockedCount,
      lateClaimCount,
    };
  };

  return {
    minGapMs,
    waitMs,
    canSendNow,
    recordDispatch,
    recordClaimWithoutClobber,
    tryAcquire,
    snapshot,
  };
}

export type GeminiSendSpacer = ReturnType<typeof createGeminiSendSpacer>;

/**
 * Picks at most ONE Gemini Web send candidate across all queues (fair FIFO by `createdAt`, missing
 * timestamps sorted last, deterministic tie-break by `key`) and atomically reserves the 5-second slot.
 */
export function selectNextGeminiPollDispatch(opts: {
  candidates: GeminiSendCandidate[];
  spacer: GeminiSendSpacer;
  now?: number;
}): GeminiSendCandidate | null {
  const { candidates, spacer, now } = opts;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (now !== undefined ? !spacer.canSendNow(now) : !spacer.canSendNow()) return null;
  const sorted = [...candidates].sort(
    (a, b) => sortCreatedAt(a.createdAt) - sortCreatedAt(b.createdAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
  const winner = sorted[0];
  if (now !== undefined) spacer.recordDispatch(winner.key, now);
  else spacer.recordDispatch(winner.key);
  return winner;
}
