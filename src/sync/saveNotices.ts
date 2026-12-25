// What the page says when a save did not go through, and when a waiting upload is sent again (12/25/2026). Apart from
// App.tsx so that tests can run it.

/** The part of a push's result that decides the notice (GitHubPushResult in utils/cloudSync.ts). */
export interface UploadFailure {
  error?: string;
  credentialRejected?: boolean;
  transient?: boolean;
}

// (how the notices of a save that did not go through start: the next save that works recognises them and removes them)
export const CLOUD_NOT_SAVED_PREFIX = 'No se subió a GitHub: ';
export const MAC_NOT_SAVED_PREFIX = 'La Mac no guardó el cambio y tampoco se subió a GitHub: ';
export const MAC_REFUSED_PREFIX = 'No entró en la Mac: ';

export function isUploadNotice(text: string): boolean {
  return [CLOUD_NOT_SAVED_PREFIX, MAC_NOT_SAVED_PREFIX, MAC_REFUSED_PREFIX].some((p) => text.startsWith(p));
}

/** The notice of an upload that failed. Outside cloud mode the upload is the fallback of a save the Mac did not take. */
export function uploadFailureNotice(res: UploadFailure, cloudMode: boolean): string {
  const start = cloudMode ? CLOUD_NOT_SAVED_PREFIX : MAC_NOT_SAVED_PREFIX;
  if (res.credentialRejected) {
    const why = `${start}GitHub no acepta la credencial de este navegador (anulada o mal escrita).`;
    return cloudMode
      ? `${why} El cambio sigue en este navegador y se subirá cuando pongas otra en «🔑 Claves».`
      : `${why} El cambio sigue en este navegador. Pon otra credencial en «🔑 Claves».`;
  }
  const why = String(res.error || 'GitHub no contestó').replace(/[.\s]+$/, '');
  if (!cloudMode) return `${start}${why}. El cambio sigue en este navegador.`;
  return res.transient
    ? `${start}${why}. El cambio sigue en este navegador. Se vuelve a intentar solo durante 15 minutos; después, con el próximo cambio que hagas.`
    : `${start}${why}. El cambio sigue en este navegador. Si se repite, revisa la credencial de GitHub en «🔑 Claves».`;
}

/**
 * The Mac answers 200 with `_notSaved` when it did not store what it was sent (writes paused, a documentary to repair,
 * a deleted one). The notice for that answer, or '' when the Mac did store it. `next`: how the change can still go in.
 */
export function macNotSavedNotice(answer: unknown, next: 'next-save' | 'by-hand' = 'next-save'): string {
  const a = answer as { _notSaved?: unknown; deleted?: unknown } | null | undefined;
  if (!a || typeof a !== 'object' || a._notSaved !== true) return '';
  if (a.deleted === true) return `${MAC_REFUSED_PREFIX}este documental está borrado.`;
  return next === 'next-save'
    ? `${MAC_REFUSED_PREFIX}ahora no puede guardar este documental. El cambio sigue en esta pantalla y se manda otra vez con el próximo que hagas en él.`
    : `${MAC_REFUSED_PREFIX}ahora no puede guardar este documental. Vuelve a hacerlo en un rato.`;
}

/**
 * How long an upload that failed for something that can pass is sent again by itself. Not for hours: this browser's copy
 * would by then be old, and it would go over what the Mac changed meanwhile without anybody touching the page.
 */
export const SEND_AGAIN_FOR_MS = 15 * 60 * 1000;

/** The 60 s timer of GitHub Pages: whether this pass sends the list again. */
export function shouldSendAgain(now: {
  /** a delete made here that GitHub does not have yet */
  pendingDeletes: boolean;
  /** the last upload failed (and the page said so) for something that can pass, or waits for another credential */
  uploadWaiting: boolean;
  /** since the first of those failures (0 when it waits for a credential: that one goes when the user gives another) */
  waitedMs: number;
  /** a save is already about to go up */
  uploadScheduled: boolean;
  credentialRejected: boolean;
  /** merging and storing the list freezes the page for seconds */
  editorPlaying: boolean;
}): boolean {
  if (now.uploadScheduled) return false;
  // (refused: the upload answers so by itself, without asking GitHub. A waiting delete goes that way once, to be told)
  if (now.credentialRejected) return now.pendingDeletes && !now.uploadWaiting;
  return now.pendingDeletes || (now.uploadWaiting && now.waitedMs < SEND_AGAIN_FOR_MS && !now.editorPlaying);
}
