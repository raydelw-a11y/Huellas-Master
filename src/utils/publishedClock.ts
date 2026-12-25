// The clock of the published video of an Opción C documentary (its gancho goes in front).
//
// The documentary's own clock (voice, clips' times, Stage 8 table) starts with the 8 seconds of the Official Intro and
// never counts the gancho. The published video does count it, and has no Intro when it is switched off. The YouTube
// chapters and the length given in Etapa 9 belong to the published video: they are worked out here, not left for
// Gemini to add up.
import { isHookBlockShown, isHookIntroPlacement } from './hookBlock';
import { isOfficialIntroShown, isOfficialOutroShown } from './brandClips';

const BRAND_SEC = 8;

/**
 * Where the content starts on the documentary's clock: at Clip 2, because Clip 1 is the gancho's opening shot and is
 * not on the video's track. That is 00:08 (after the Intro), and later in a documentary that was changed to Opción C
 * and still has its Clip 1's seconds in the table.
 */
function contentStartSec(doc: any): number {
  const second = (Array.isArray(doc?.clips) ? doc.clips : []).find((c: any) => Number(c?.clipNumber) === 2);
  const m = /^\s*(?:(\d+):)?(\d{1,3}):(\d{2})/.exec(String(second?.timeRange || ''));
  const sec = m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : BRAND_SEC;
  return Math.max(BRAND_SEC, sec);
}

export interface PublishedClock {
  /** Seconds of gancho in front of the video (0 when it is switched off) */
  hookSec: number;
  /** A time of the documentary's clock, in the published video */
  at: (docSec: number) => number;
  /** Length of the published video, from the length of the documentary's content (no Intro, no Outro) */
  total: (contentSec: number) => number;
}

/** null when the documentary has no gancho, or has one whose length is not known yet. */
export function publishedClockOf(doc: any): PublishedClock | null {
  if (!isHookIntroPlacement(doc)) return null;
  const known = Number(doc?.promptConfig?.GANCHO_DURACION_SEG) || 0;
  const shown = isHookBlockShown(doc);
  if (shown && !(known > 0)) return null;
  const hookSec = shown ? known : 0;
  const introSec = isOfficialIntroShown(doc) ? BRAND_SEC : 0;
  const outroSec = isOfficialOutroShown(doc) ? BRAND_SEC : 0;
  const startSec = contentStartSec(doc);
  return {
    hookSec,
    at: (docSec) => Math.max(0, hookSec + docSec - startSec + introSec),
    total: (contentSec) => hookSec + introSec + contentSec - (startSec - BRAND_SEC) + outroSec,
  };
}

/** "52:15", and "1:02:15" from an hour on (as YouTube writes the chapters). */
export function formatPublishedTime(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
}
