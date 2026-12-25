// The master of a viral clip (the 9:16 stretch it is cut from: render-ffmpeg with viralMasterExport) must not take the
// whole Mac. Four of its segments were encoded at once and ffmpeg gave each one a decoder thread per core for every
// input, each with its own 4K pictures in memory, and as many again for the filters: with a line of clips to make, a load
// of 145 and 5.8 GB of swap (12/25/2026). The editor's own exports keep theirs.
// Then its final composition (renderViralClipMp4Internal): one ffmpeg that opens the stretch once per scene of the clip, all
// of them at the same time. A clip of nine scenes took 2.2 GB, and 1 GB with these threads.

/** Segments of a master encoded at once (one, as before, beside an export of the user) */
export const VIRAL_MASTER_SEGMENTS_AT_ONCE = 2;

/** Threads of each input, and of the filters */
export const VIRAL_THREADS = 2;

/** …but four for the filters of a segment: with two a 60 fps scene took 81 s, and with four 54, as with all, in the same memory */
export const VIRAL_MASTER_FILTER_THREADS = 4;

/**
 * Threads of libx264 in the final composition: told nothing it takes one and a half per core, each with its own pictures
 * (250 MB more). The bits of the file change, not how good it is: against the pictures that go in, 42.10 dB (42.08 before).
 */
export const VIRAL_ENCODER_THREADS = 4;

/**
 * An ffmpeg order with those threads: the same pictures come out. The encoder's own are left alone (libx264 shares the
 * bits out differently with other threads; the Mac's video engine has none).
 */
export function viralFewThreads(args: string[], filterThreads = VIRAL_THREADS): string[] {
  const few = String(VIRAL_THREADS);
  return ['-filter_complex_threads', String(filterThreads), ...args.flatMap((a) => (a === '-i' ? ['-threads', few, a] : [a]))];
}
