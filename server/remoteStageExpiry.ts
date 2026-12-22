/**
 * Which remote Gemini job of a documentary has waited too long and must be marked «failed» (the Stage 3 jobs launched
 * from the phone: thumbnails and images; 3,5 minutes).
 *
 * 12/22/2026: the server looks for those every 4.5 s. It used to read the 25 documentaries whole (a parse of 13 MB,
 * half a second of CPU) on every one of those looks as soon as ANY documentary said «running» — also a «running» with
 * no order behind it, or one of a job that is not one of these, neither of which can ever be marked. Video 36 had
 * carried such a «running» since 12/21 at 8:25 AM: some 19,000 full reads a day for nothing. The question is now
 * answered on the read-only list, and the full read happens only when there is a job to mark.
 */
export const REMOTE_STAGE3_TIMEOUT_MS = 210000;

export interface StaleStage3Job {
  cmd: any;
  stageNumber: number;
}

/** The documentary's Stage 3 job, if it is running and was asked for more than 3,5 minutes ago; null otherwise. */
export function staleStage3Job(doc: any, nowMs: number): StaleStage3Job | null {
  if (!doc || doc.promptConfig?.REMOTE_GEMINI_STAGE_STATUS !== 'running') return null;
  const raw = doc.promptConfig?.REMOTE_GEMINI_STAGE_COMMAND_JSON;
  if (!raw) return null;
  try {
    const cmd = JSON.parse(raw);
    const stageNumber = Number(cmd?.stageNumber) || 0;
    const isStage3Job =
      stageNumber === 5 || stageNumber === 101 || stageNumber === 505 || Boolean(cmd?.enableCreateImage) || cmd?.mediaType === 'THUMBNAILS';
    const reqAt = Number(cmd?.requestedAt || 0);
    return isStage3Job && reqAt > 0 && nowMs - reqAt > REMOTE_STAGE3_TIMEOUT_MS ? { cmd, stageNumber } : null;
  } catch {
    return null;
  }
}

/**
 * Is there a job to mark right now? Asked on the read-only list, every 4.5 s. A documentary that cannot be read
 * («unavailable») is left out: its job can be neither saved nor expired, so it must never cost a full read.
 */
export function anyStaleStage3Job(docs: ReadonlyArray<any>, nowMs: number, isUnavailable: (docId: string) => boolean): boolean {
  return docs.some((d) => Boolean(staleStage3Job(d, nowMs)) && !isUnavailable(String(d?.id)));
}
