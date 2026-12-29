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
  // Temporarily defers poll-offered keys that Chrome did not claim so they cannot starve B/C on subsequent polls.
  const deferredOffers = new Map<string, { deferredUntilMono: number; retries: number }>();

  const pruneDeferred = (atMono: number): void => {
    if (deferredOffers.size < 64) return;
    for (const [k, v] of deferredOffers.entries()) {
      if (atMono > v.deferredUntilMono + 10 * 60_000 || atMono < v.deferredUntilMono - 10 * 60_000) {
        deferredOffers.delete(k);
      }
    }
  };

  const isDeferred = (key: string, atMono = monoNow()): boolean => {
    const rec = deferredOffers.get(String(key || '').trim());
    if (!rec) return false;
    return atMono < rec.deferredUntilMono;
  };

  const markOffered = (key: string, atMono = monoNow()): void => {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return;
    pruneDeferred(atMono);
    const prev = deferredOffers.get(cleanKey);
    const retries = (prev?.retries ?? 0) + 1;
    // Defer unclaimed orders past the next slot (10 s, 15 s, 20 s, ..., capped at 30 s) so B and C advance.
    const deferMs = Math.min(30_000, Math.max(minGapMs * 2, minGapMs * (1 + Math.min(retries, 5))));
    deferredOffers.set(cleanKey, { deferredUntilMono: atMono + deferMs, retries });
  };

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
      deferredOffers.delete(cleanKey);
      recordDispatch(cleanKey, atMono, atWall);
      return true;
    }
    lateClaimCount += 1;
    return false;
  };

  const tryAcquire = (key: string, atMono = monoNow(), atWall = wallNow()): GeminiSendAcquireResult => {
    const cleanKey = String(key || '').trim();
    // Idempotent for the exact order already granted the current slot by the poll response —
    // AND refreshes cooldown forward from effective acceptance (so A accepted at 4.9 s holds B until 9.9 s).
    if (isSameActiveSlot(cleanKey, atMono)) {
      deferredOffers.delete(cleanKey);
      if (atMono > lastMonoMs) {
        lastMonoMs = atMono;
        lastWallMs = Math.max(lastWallMs, atWall);
        persistState(lastWallMs, lastGrantedKey);
      }
      return { ok: true, waitedMs: 0, alreadyGranted: true };
    }
    const remaining = waitMs(atMono);
    if (remaining > 0) {
      blockedCount += 1;
      return { ok: false, retryAfterMs: remaining, heldBy: lastGrantedKey };
    }
    deferredOffers.delete(cleanKey);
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
    isDeferred,
    markOffered,
    recordDispatch,
    recordClaimWithoutClobber,
    tryAcquire,
    snapshot,
  };
}

export type GeminiSendSpacer = ReturnType<typeof createGeminiSendSpacer>;

/**
 * Picks at most ONE Gemini Web send candidate across all queues (fair FIFO by `createdAt`, missing
 * timestamps sorted last, deterministic tie-break by `key`), skipping temporarily deferred unclaimed
 * offers so one unpicked order can never starve the rest of the queue, and reserves the 5-second slot.
 */
export function selectNextGeminiPollDispatch(opts: {
  candidates: GeminiSendCandidate[];
  spacer: GeminiSendSpacer;
  now?: number;
}): GeminiSendCandidate | null {
  const { candidates, spacer, now } = opts;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (now !== undefined ? !spacer.canSendNow(now) : !spacer.canSendNow()) return null;
  const eligible = candidates.filter((c) => !(now !== undefined ? spacer.isDeferred(c.key, now) : spacer.isDeferred(c.key)));
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort(
    (a, b) => sortCreatedAt(a.createdAt) - sortCreatedAt(b.createdAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
  const winner = sorted[0];
  if (now !== undefined) {
    spacer.markOffered(winner.key, now);
    spacer.recordDispatch(winner.key, now);
  } else {
    spacer.markOffered(winner.key);
    spacer.recordDispatch(winner.key);
  }
  return winner;
}
