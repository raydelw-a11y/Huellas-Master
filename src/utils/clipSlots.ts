// Clip slots on the editor's timeline

/**
 * A clip cut short at its end and left exactly that long (no trimStart, no speed change, not split): its slot was
 * shortened on purpose (Video 35's Clip 7, cut to 4 s on 12/18/2026). The editor used to put it back to the
 * regular slot on every rebuild, which stretched its 4 s over 9.9 s and moved every later clip 5.9 s away from the
 * voice. A clip cut a little and stretched to cover its slot (its duration is not its cut) is not one of these.
 */
export function isClipShortenedToItsCut(
  it: {
    isStaticBroll?: boolean;
    partLabel?: string;
    trimStart?: number;
    trimEnd?: number;
    speed?: number;
    sourceDuration?: number;
    duration?: number;
  },
  stdDur: number
): boolean {
  if (!it || it.isStaticBroll || it.partLabel || typeof it.trimEnd !== 'number') return false;
  const tStart = Math.max(0, Number(it.trimStart) || 0);
  if (tStart > 0.05 || Math.abs((Number(it.speed) || 1) - 1) > 0.01) return false;
  const span = it.trimEnd - tStart;
  const src = Number(it.sourceDuration) || 0;
  if (!(span > 0.5) || span >= stdDur - 0.15 || (src > 0 && span >= src - 0.15)) return false;
  return Math.abs((Number(it.duration) || 0) - span) <= Math.max(0.05, span * 0.03);
}
