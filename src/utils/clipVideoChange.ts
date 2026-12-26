/** The app notes when it saved a clip's video as it saves it: the file's own date is minutes away at most. */
const SAVED_NEAR_MS = 10 * 60_000;

/**
 * Whether a clip's file with a newer date than the montage's is ANOTHER video, or the same one whose date changed: iCloud
 * and a move to another Mac can bring a file back with a new date (12/26/2026). It is another one when its name changed or
 * when the documentary's data say it was saved again around that date. The cuts made by hand are only for the old video.
 */
export function isAnotherClipVideo(v: { prevFile: string; freshFile: string; freshTs: number; savedAt?: number }): boolean {
  const name = (f: string) => String(f || '').normalize('NFC').trim();
  if (name(v.prevFile) !== name(v.freshFile)) return true;
  return Number(v.savedAt || 0) >= v.freshTs - SAVED_NEAR_MS;
}
