/**
 * Shared Stage 6 «Revisado» / «Por Revisar» classification (Raydel 12/31/2026:
 * «los clips re hechos o con problemas no estan yendo a por revisar»).
 *
 * A clip counts as effectively reviewed ONLY when:
 * 1. Raydel marked `reviewedForEditor: true`,
 * 2. It has NO active audit/problem flag (`rejected`, `warning`, `mismatch`, or unresolved `videoAuditIssues`), AND
 * 3. Its current video file was NOT saved after the review timestamp (`videoSavedAt <= reviewedUpdatedAt`).
 *
 * Any clip that was remade (even before today's server guard) OR flagged with a problem (even before replacement)
 * automatically returns to «Por Revisar».
 */
export interface ClipReviewFilterLike {
  reviewedForEditor?: boolean;
  reviewedUpdatedAt?: number;
  videoSavedAt?: number;
  videoAuditStatus?: string;
  auditStatus?: string;
  videoAuditIssues?: unknown[];
  suggestedImagePrompt?: string;
  suggestedVideoPrompt?: string;
  videoReady?: boolean;
  isStaticBroll?: boolean;
  imageReady?: boolean;
  videoSavedFileName?: string;
}

export function hasClipReviewProblem(c: ClipReviewFilterLike | null | undefined): boolean {
  if (!c) return false;
  if (c.videoAuditStatus === 'rejected' || c.videoAuditStatus === 'warning') return true;
  if (c.auditStatus === 'mismatch' || c.auditStatus === 'warning') return true;
  if (Array.isArray(c.videoAuditIssues) && c.videoAuditIssues.length > 0) return true;
  if (Boolean(c.suggestedImagePrompt || c.suggestedVideoPrompt)) return true;
  return false;
}

export function wasClipReplacedAfterReview(c: ClipReviewFilterLike | null | undefined): boolean {
  if (!c || !c.reviewedForEditor) return false;
  const revAt = Number(c.reviewedUpdatedAt || 0);
  const savedAt = Number(c.videoSavedAt || 0);
  return revAt > 0 && savedAt > revAt;
}

export function isClipEffectivelyReviewed(
  c: ClipReviewFilterLike | null | undefined,
  isIssue = false
): boolean {
  if (!c || !c.reviewedForEditor) return false;
  if (isIssue) return false;
  if (hasClipReviewProblem(c)) return false;
  if (wasClipReplacedAfterReview(c)) return false;
  return true;
}

export function matchesPorRevisarFilter(
  c: ClipReviewFilterLike | null | undefined,
  isCreated: boolean,
  isIssue: boolean
): boolean {
  if (!c) return false;
  if (isClipEffectivelyReviewed(c, isIssue)) return false;
  return Boolean(isCreated || isIssue || hasClipReviewProblem(c));
}

/**
 * Computes the next `reviewedForEditor` and `reviewedUpdatedAt` when Raydel clicks the review toggle button.
 * On a remade clip (`reviewedForEditor: true` with `videoSavedAt > reviewedUpdatedAt`), `isClipEffectivelyReviewed` is
 * false, so clicking marks it as reviewed (`nextReviewed: true`) and advances `reviewedUpdatedAt` past `videoSavedAt`
 * instead of unchecking it.
 */
export function computeNextClipReviewToggle(
  c: ClipReviewFilterLike | null | undefined,
  nowMs = Date.now(),
  isIssue = false
): { nextReviewed: boolean; reviewedUpdatedAt: number; blocked: boolean; reason?: string } {
  const hasProblem = Boolean(isIssue || hasClipReviewProblem(c));
  const currentlyReviewed = isClipEffectivelyReviewed(c, hasProblem);
  const nextReviewed = !currentlyReviewed;
  if (nextReviewed && hasProblem) {
    return {
      nextReviewed: false,
      reviewedUpdatedAt: Number(c?.reviewedUpdatedAt || 0),
      blocked: true,
      reason: 'Este clip tiene un fallo o advertencia pendiente: resuélvelo o acepta la versión antes de marcarlo como Revisado.',
    };
  }
  const revAt = Number(c?.reviewedUpdatedAt || 0);
  const savedAt = Number(c?.videoSavedAt || 0);
  const reviewedUpdatedAt = nextReviewed
    ? Math.max(nowMs, revAt + 1, savedAt + 1)
    : Math.max(nowMs, revAt + 1);
  return { nextReviewed, reviewedUpdatedAt, blocked: false };
}
