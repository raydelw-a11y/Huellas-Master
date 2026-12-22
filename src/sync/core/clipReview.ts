/**
 * The review of a clip's video (videoAuditStatus) when two copies of the clip are merged: the page's copy with the
 * Mac's, the Mac's with GitHub's. One rule for the page (src/utils/cloudSync.ts) and the server (server.ts).
 *
 * The review describes ONE video (12/17/2026, server/clipVideoAudit.ts): a new video takes the clip back to the
 * neutral 'idle' until that video is reviewed. Until 12/22/2026 the merges turned that 'idle' into «approved» by
 * themselves: a clip with a file counted as «a rejection that was overcome» even when nobody had rejected it, and an
 * «approved» on either copy always won. A page left on the Etapa 6 of a documentary in automatic production marked
 * as approved every clip the production had just saved, the ones Gemini's review turned down included (Video 36).
 *
 * Now:
 *  · a rejection is cleared to «approved» only where a copy still carries one (a rejected video, or a picture that
 *    does not match its prompt);
 *  · an «approved» does not stand against an explicit 'idle' of the same video or of a later one. Every real
 *    approval moves the clip's media time (videoSavedAt or videoDiscardOverriddenAt: a captured video, a
 *    regenerated clip, a discard overridden by hand), so an «approved» that is not newer than the 'idle' is an echo
 *    of an old copy. Against a copy with no review at all it stands, as before.
 */

/** The fields of a clip this rule reads. */
export interface ClipReviewSide {
  videoAuditStatus?: unknown;
  auditStatus?: unknown;
  videoSavedAt?: unknown;
  videoDiscardOverriddenAt?: unknown;
}

/** When this copy's video was last put in place: saved, or restored over a discard. */
export function clipMediaStamp(x: ClipReviewSide | null | undefined): number {
  return Math.max(Number(x?.videoSavedAt) || 0, Number(x?.videoDiscardOverriddenAt) || 0);
}

/** The copy still carries a rejection: its video was rejected, or its picture does not match the prompt. */
export function carriesRejection(x: ClipReviewSide | null | undefined): boolean {
  return x?.videoAuditStatus === 'rejected' || x?.auditStatus === 'mismatch';
}

/** `x` says «approved» and the other copy does not hold an explicit 'idle' of the same video or a later one. */
export function approvalStands(x: ClipReviewSide | null | undefined, other: ClipReviewSide | null | undefined): boolean {
  if (x?.videoAuditStatus !== 'approved') return false;
  return !(other?.videoAuditStatus === 'idle' && clipMediaStamp(other) >= clipMediaStamp(x));
}

export interface ClipReviewMerge<S> {
  /** the merged videoAuditStatus (undefined when neither copy has one) */
  status: S | 'approved' | 'idle' | undefined;
  /** the merge itself approved the clip (a rejection overcome, or an approval that stands) */
  approved: boolean;
  /** a rejection one copy still carried was overcome by the file in place */
  rejectionCleared: boolean;
}

/**
 * The merged review of `c` (the copy that leads the merge) and `o`.
 * `hasWinningFile`: the merged clip has a video in place. `rejectionSuperseded`: the caller's own test that any
 * discard is older than that video (or was overridden).
 */
export function mergeClipVideoReview<S = string>(
  c: ClipReviewSide & { videoAuditStatus?: S },
  o: ClipReviewSide & { videoAuditStatus?: S },
  facts: { hasWinningFile: boolean; rejectionSuperseded: boolean }
): ClipReviewMerge<S> {
  const rejectionCleared = facts.hasWinningFile && facts.rejectionSuperseded && (carriesRejection(c) || carriesRejection(o));
  const cStands = approvalStands(c, o);
  const oStands = approvalStands(o, c);
  const approved =
    facts.hasWinningFile &&
    (rejectionCleared || (c.auditStatus !== 'mismatch' && o.auditStatus !== 'mismatch' && (cStands || oStands)));
  if (approved) return { status: 'approved', approved, rejectionCleared };
  // an «approved» that does not stand gives way to the 'idle' that overruled it
  const own = (x: { videoAuditStatus?: S }, stands: boolean): S | 'idle' | undefined =>
    x.videoAuditStatus === 'approved' && !stands ? 'idle' : x.videoAuditStatus;
  return { status: own(c, cStands) || own(o, oStands) || undefined, approved, rejectionCleared };
}
