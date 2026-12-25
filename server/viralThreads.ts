// The master of a viral clip (the 9:16 stretch it is cut from: render-ffmpeg with viralMasterExport) must not take the
// whole Mac. Four of its segments were encoded at once and ffmpeg gave each one a decoder thread per core for every
// input, each with its own 4K pictures in memory, and as many again for the filters: with a line of clips to make, a load
// of 145 and 5.8 GB of swap (12/25/2026). The editor's own exports keep theirs.

/** Segments of a master encoded at once (one, as before, beside an export of the user) */
export const VIRAL_MASTER_SEGMENTS_AT_ONCE = 2;

/** Threads of each input, and of the filters */
export const VIRAL_THREADS = 2;

/**
 * An ffmpeg order with those threads: the same pictures come out. The encoder's own are left alone (libx264 shares the
 * bits out differently with other threads; the Mac's video engine has none).
 */
export function viralFewThreads(args: string[]): string[] {
  const few = String(VIRAL_THREADS);
  return ['-filter_complex_threads', few, ...args.flatMap((a) => (a === '-i' ? ['-threads', few, a] : [a]))];
}
