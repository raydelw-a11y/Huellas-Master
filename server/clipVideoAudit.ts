/**
 * The automatic review of a clip's video (videoAuditStatus, its reason, issues and score) describes ONE video. When a
 * new video is linked to the clip (another file, the same name saved again, or a regenerated clip after a rejection),
 * that review no longer applies: it is cleared to the neutral 'idle', and only a review of the new video (the
 * automatic production reviews after linking) or the user sets it again. 12/17/2026: a clip redone without review
 * went back to «por revisar» but kept the previous video's «approved».
 */

/** Clears the automatic review of a clip's video (in place). */
export function clearVideoAudit(clip: Record<string, any>): void {
  clip.videoAuditStatus = 'idle';
  clip.videoAuditReason = '';
  clip.videoAuditIssues = [];
  delete clip.videoAuditScore;
}

/**
 * True when the video being linked is not the one the stored review described: a regenerated clip (it was rejected),
 * the same file name saved again with a newer file, or a different file than the one linked before. A first link (no
 * video before) is not a replacement.
 */
export function isNewVideoForClip(
  prevFile: string,
  nextFile: string,
  opts: { regenPromotion: boolean; replacedSameName: boolean },
  sameFile: (a: string, b: string) => boolean
): boolean {
  if (opts.regenPromotion || opts.replacedSameName) return true;
  return Boolean(prevFile) && !sameFile(prevFile, nextFile);
}
