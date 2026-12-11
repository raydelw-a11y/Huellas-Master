/**
 * Clip numbers and ids for new clips (sync plan, phase P0.3).
 * clips.length + 1 repeats a number when a doc is sparse (clips #1, #2, #48) or has duplicates (CapCut
 * imports), so a new clip takes the highest number plus one and an id that cannot collide.
 */
export function nextClipNumber(clips: ReadonlyArray<{ clipNumber?: unknown } | null | undefined> | null | undefined): number {
  let max = 0;
  for (const c of clips || []) {
    const n = Number(c?.clipNumber);
    if (Number.isFinite(n) && n > max) max = Math.floor(n);
  }
  return max + 1;
}

export function newClipId(clipNumber: number, nowMs: number = Date.now(), random: () => number = Math.random): string {
  const rand4 = Math.floor(random() * 0x10000)
    .toString(16)
    .padStart(4, '0')
    .slice(-4);
  return `clip-${clipNumber}-${nowMs}-${rand4}`;
}
