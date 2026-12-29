// Global single-queue spacing gate for ALL outgoing Gemini Web requests (audit-prompt, ask-external,
// gemini-largo, docReviewGemini, shortReview, production reviews, checks/script, stage prompts).
// Enforces at least 5 seconds between any two Gemini Web dispatches across all tabs and queues.
// Excludes TTS REST API, Google Vids, Google Flow, Suno/Flow Music, non-send control commands, and chat resumes.

export const GEMINI_MIN_SEND_SPACING_MS = 5_000;

export interface GeminiSendCandidate {
  pool: 'cmd' | 'ext' | 'long';
  id: string;
  key: string;
  createdAt: number;
}

export interface GeminiSendSpacerSnapshot {
  minGapMs: number;
  lastGrantedAtMs: number;
  lastGrantedKey: string;
  nextAllowedAtMs: number;
  waitMs: number;
  grantedCount: number;
  blockedCount: number;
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

export function createGeminiSendSpacer(opts: { minGapMs?: number; now?: () => number } = {}) {
  const minGapMs = Math.max(0, Math.floor(Number(opts.minGapMs ?? GEMINI_MIN_SEND_SPACING_MS)));
  const now = opts.now || (() => Date.now());
  let lastGrantedAtMs = 0;
  let lastGrantedKey = '';
  let grantedCount = 0;
  let blockedCount = 0;

  const waitMs = (atMs = now()): number => {
    if (!lastGrantedAtMs) return 0;
    if (atMs < lastGrantedAtMs) return minGapMs;
    return Math.max(0, minGapMs - (atMs - lastGrantedAtMs));
  };

  const canSendNow = (atMs = now()): boolean => waitMs(atMs) === 0;

  const recordDispatch = (key: string, atMs = now()): void => {
    const cleanKey = String(key || '').trim();
    if (cleanKey && cleanKey === lastGrantedKey && atMs >= lastGrantedAtMs && atMs - lastGrantedAtMs < minGapMs) {
      return;
    }
    lastGrantedAtMs = atMs;
    lastGrantedKey = cleanKey;
    grantedCount += 1;
  };

  const tryAcquire = (key: string, atMs = now()): GeminiSendAcquireResult => {
    const cleanKey = String(key || '').trim();
    // Idempotent for the exact order already granted the current slot by the poll response.
    if (cleanKey && cleanKey === lastGrantedKey && atMs >= lastGrantedAtMs && atMs - lastGrantedAtMs < minGapMs) {
      return { ok: true, waitedMs: 0, alreadyGranted: true };
    }
    const remaining = waitMs(atMs);
    if (remaining > 0) {
      blockedCount += 1;
      return { ok: false, retryAfterMs: remaining, heldBy: lastGrantedKey };
    }
    recordDispatch(cleanKey, atMs);
    return { ok: true, waitedMs: 0, alreadyGranted: false };
  };

  const snapshot = (atMs = now()): GeminiSendSpacerSnapshot => {
    const remaining = waitMs(atMs);
    return {
      minGapMs,
      lastGrantedAtMs,
      lastGrantedKey,
      nextAllowedAtMs: lastGrantedAtMs ? lastGrantedAtMs + minGapMs : 0,
      waitMs: remaining,
      grantedCount,
      blockedCount,
    };
  };

  return { minGapMs, waitMs, canSendNow, recordDispatch, tryAcquire, snapshot };
}

export type GeminiSendSpacer = ReturnType<typeof createGeminiSendSpacer>;

/**
 * Picks at most ONE Gemini Web send candidate across all queues (fair FIFO by `createdAt`, deterministic
 * tie-break by `key`) and atomically consumes the global 5-second slot.
 */
export function selectNextGeminiPollDispatch(opts: {
  candidates: GeminiSendCandidate[];
  spacer: GeminiSendSpacer;
  now: number;
}): GeminiSendCandidate | null {
  const { candidates, spacer, now } = opts;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (!spacer.canSendNow(now)) return null;
  const sorted = [...candidates].sort(
    (a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
  const winner = sorted[0];
  spacer.recordDispatch(winner.key, now);
  return winner;
}
