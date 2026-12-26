/**
 * Music where a documentary has none, for its viral clips (12/08/2026). The user's rule: a stretch without music
 * gets the documentary's own songs — first the parts of them never heard and, when that is not enough, the song
 * before the gap again from its start — joined to the music around it with crossfades. Used by
 * scripts/capcut-remix-audio.ts (documentaries brought from CapCut, where whole minutes had none) and by the
 * server for the 9:16 stretches of the documentaries made in the app (only that copy; the editor, the
 * documentary's own exports and the trailers keep their music as it is).
 */

export interface MusicUse {
  track: number;
  /** Where it sounds on the documentary's clock */
  mixStart: number;
  mixEnd: number;
  /** Second of the song it starts from */
  srcStart: number;
  fill?: boolean;
}

/** A stretch without music shorter than this is left as it is */
export const MUSIC_MIN_GAP_SEC = 8;
/** After the last song, only a stretch at least this long is filled (a shorter one is the Outro) */
export const MUSIC_MIN_TAIL_GAP_SEC = 30;
/** Pieces of a song used to fill a gap are never shorter than this */
export const MUSIC_MIN_FILL_PIECE_SEC = 15;
export const MUSIC_FILL_CROSSFADE_SEC = 3;
/**
 * Viral clips (user, 12/17/2026: "todos los viral clips salen con música de principio a fin… que tomen la canción
 * más cercana que tienen en el video completo y la pongan desde el principio"): no stretch without music at all —
 * the opening before the first song, the tail after the last one and the short pauses between songs get music too.
 */
export interface MusicFillOptions {
  /** Fill the opening and any tail (default: only between songs, and a tail of MUSIC_MIN_TAIL_GAP_SEC or more) */
  edges?: boolean;
  /** Shortest pause between songs that gets music (default MUSIC_MIN_GAP_SEC) */
  minGapSec?: number;
}
/** An opening up to this long is covered by starting the first song earlier, from its own beginning */
export const MUSIC_OPENING_SHIFT_MAX_SEC = 30;

/** The stretches without music and the pieces of songs that fill them, in order. */
export function planMusicGapFills(
  uses: MusicUse[],
  songDurs: Map<number, number>,
  endSec: number,
  opts: MusicFillOptions = {}
): { fills: MusicUse[]; gaps: Array<[number, number]> } {
  const minGap = Number.isFinite(opts.minGapSec) && Number(opts.minGapSec) > 0 ? Number(opts.minGapSec) : MUSIC_MIN_GAP_SEC;
  const sorted = uses.filter((u) => u.mixEnd > u.mixStart).slice().sort((a, b) => a.mixStart - b.mixStart);
  if (sorted.length === 0 || songDurs.size === 0) return { fills: [], gaps: [] };
  // What of each song is already heard
  const used = new Map<number, Array<[number, number]>>();
  const markUsed = (track: number, a: number, b: number) => {
    const list = used.get(track) || [];
    list.push([a, b]);
    used.set(track, list);
  };
  for (const p of sorted) markUsed(p.track, p.srcStart, p.srcStart + (p.mixEnd - p.mixStart));
  const unusedOf = (track: number): Array<[number, number]> => {
    const dur = songDurs.get(track) || 0;
    const list = (used.get(track) || []).slice().sort((a, b) => a[0] - b[0]);
    const free: Array<[number, number]> = [];
    let cur = 0;
    for (const [a, b] of list) {
      if (a - cur >= MUSIC_MIN_FILL_PIECE_SEC) free.push([cur, a]);
      cur = Math.max(cur, b);
    }
    if (dur - cur >= MUSIC_MIN_FILL_PIECE_SEC) free.push([cur, dur]);
    return free;
  };
  // Only between songs, and after the last one when a long stretch is left: before the first song is the
  // documentary's opening (its title, the first scene), silent or not on purpose; a short tail is its Outro
  const gaps: Array<[number, number]> = [];
  // (viral clips: the opening too, with the song nearest to it)
  if (opts.edges && sorted[0].mixStart >= 1) gaps.push([0, sorted[0].mixStart]);
  let cur = sorted[0].mixEnd;
  for (const p of sorted.slice(1)) {
    if (p.mixStart - cur >= minGap) gaps.push([cur, p.mixStart]);
    cur = Math.max(cur, p.mixEnd);
  }
  if (endSec - cur >= (opts.edges ? Math.min(minGap, 1) : MUSIC_MIN_TAIL_GAP_SEC)) gaps.push([cur, endSec]);
  const fills: MusicUse[] = [];
  for (const [ga, gb] of gaps) {
    const before = sorted.filter((p) => p.mixEnd <= ga + 0.5).pop();
    const after = sorted.find((p) => p.mixStart >= gb - 0.5);
    let t = ga;
    let guard = 0;
    while (gb - t >= 1 && guard++ < 50) {
      const need = gb - t;
      let pick: { track: number; a: number; b: number } | null = null;
      // The song that just stopped goes on, when it has more after where it stopped
      const last = fills.length && fills[fills.length - 1].mixEnd >= t - 0.01 ? fills[fills.length - 1] : before;
      if (last) {
        const stop = last.srcStart + (last.mixEnd - last.mixStart);
        const next = unusedOf(last.track).find(([a]) => Math.abs(a - stop) < 1);
        if (next) pick = { track: last.track, a: next[0], b: next[1] };
      }
      // The opening (nothing before it): the nearest song, the first one — a part of it not heard yet, else from its
      // own beginning
      if (!pick && !before && !last && after) {
        const free = unusedOf(after.track).find(([a, b]) => b - a >= Math.min(need, MUSIC_MIN_FILL_PIECE_SEC));
        pick = free ? { track: after.track, a: free[0], b: free[1] } : { track: after.track, a: 0, b: songDurs.get(after.track) || 0 };
      }
      // else a part of a song not heard yet: the shortest that covers the whole gap, or the longest that leaves
      // enough for another piece (never a few seconds' scrap after it)
      if (!pick) {
        let fit: { track: number; a: number; b: number } | null = null;
        let longest: { track: number; a: number; b: number } | null = null;
        for (const tr of songDurs.keys()) {
          for (const [a, b] of unusedOf(tr)) {
            const len = b - a;
            if (len >= need) {
              if (!fit || len < fit.b - fit.a) fit = { track: tr, a, b };
            } else if (need - len >= MUSIC_MIN_FILL_PIECE_SEC && (!longest || len > longest.b - longest.a)) {
              longest = { track: tr, a, b };
            }
          }
        }
        pick = fit || longest;
      }
      // else the song before the gap again from its start
      if (!pick) {
        const tr = (before || after || sorted[0]).track;
        pick = { track: tr, a: 0, b: songDurs.get(tr) || 0 };
      }
      if (!(pick.b - pick.a > 1)) break;
      let len = Math.min(need, pick.b - pick.a);
      // Never a last piece too short to be worth it: this one stretches into it instead
      if (need - len > 0 && need - len < MUSIC_MIN_FILL_PIECE_SEC && pick.b - pick.a >= need) len = need;
      fills.push({ track: pick.track, mixStart: t, mixEnd: t + len, srcStart: pick.a, fill: true });
      markUsed(pick.track, pick.a, pick.a + len);
      t += len;
    }
  }
  return { fills, gaps };
}

/**
 * Whether a song's length has to be known before a clip's music is settled: without the length of every song the
 * documentary uses its gaps are left silent, and a recipe without any song block cannot place the folder's songs.
 * (A CapCut import kept with its published sound already has its music.)
 */
export function songLengthMatters(songNumber: number, tracks: any[], publishedMix: boolean): boolean {
  const used = (Array.isArray(tracks) ? tracks : []).map((t) => Number(t?.trackNumber || 0));
  return songNumber > 0 && (used.length > 0 ? used.includes(songNumber) : !publishedMix);
}

/**
 * A recipe's music blocks plus the ones that fill its gaps (the exporter's musicTracks form). The blocks the
 * documentary had are left exactly as they were; a filler reaches three seconds into the music before and after
 * it and fades in and out over them. A recipe without any music block is returned as it is.
 */
export function musicTracksWithGapFills(
  tracks: any[],
  songDurs: Map<number, number>,
  endSec: number,
  defaultVolume: number,
  opts: MusicFillOptions = {}
): { tracks: any[]; fills: MusicUse[]; gaps: Array<[number, number]> } {
  let list = Array.isArray(tracks) ? tracks : [];
  // A short opening (the title, the first scene): the first song simply starts there, from its own beginning,
  // instead of a filler that would play it twice
  if (opts.edges && list.length > 0) {
    const startOf = (t: any) => Math.max(0, Number(t?.startSec ?? t?.start ?? 0));
    const first = list.reduce((m: any, t: any) => (startOf(t) < startOf(m) ? t : m), list[0]);
    const gap = startOf(first);
    const dur = songDurs.get(Number(first?.trackNumber));
    if (gap >= 1 && gap <= MUSIC_OPENING_SHIFT_MAX_SEC && !(Number(first?.sourceStartSec) > 0) && Number(dur) > 0) {
      const len = Math.max(10, Number(first?.durationSec ?? first?.duration ?? 90));
      list = list.map((t: any) =>
        t === first ? { ...t, startSec: 0, durationSec: Number(Math.min(Number(dur), len + gap).toFixed(3)), fadeInSec: 0 } : t
      );
    }
  }
  const uses: MusicUse[] = [];
  for (const t of list) {
    const track = Number(t?.trackNumber);
    const dur = songDurs.get(track);
    if (!(track > 0) || !(Number(dur) > 0)) continue;
    const src = Math.max(0, Number(t?.sourceStartSec) || 0);
    const start = Math.max(0, Number(t?.startSec ?? t?.start ?? 0));
    // The exporter plays at least 10 s of a block, never past the song's own end
    const len = Math.min(Math.max(10, Number(t?.durationSec ?? t?.duration ?? 90)), dur! - src);
    if (len > 0.5) uses.push({ track, mixStart: start, mixEnd: start + len, srcStart: src });
  }
  if (uses.length === 0) return { tracks: list, fills: [], gaps: [] };
  const { fills, gaps } = planMusicGapFills(uses, songDurs, endSec, opts);
  if (fills.length === 0) return { tracks: list, fills, gaps };
  const all = [...uses, ...fills].sort((a, b) => a.mixStart - b.mixStart);
  const volumeNear = (f: MusicUse): number => {
    const near = list.find((t) => Number(t?.trackNumber) === (uses.filter((u) => u.mixEnd <= f.mixStart + 0.5).pop() || uses[0]).track);
    const v = Number(near?.volume);
    return Number.isFinite(v) && v > 0 ? v : defaultVolume;
  };
  const X = MUSIC_FILL_CROSSFADE_SEC;
  const added = fills.map((f) => {
    const i = all.indexOf(f);
    const prev = all[i - 1];
    const next = all[i + 1];
    const touchPrev = Boolean(prev && f.mixStart - prev.mixEnd < 1);
    const touchNext = Boolean(next && next.mixStart - f.mixEnd < 1);
    // (two fillers in a row: only the second reaches back, so both fades fall on the same seconds)
    const leadIn = touchPrev ? Math.min(X, f.mixStart) : 0;
    const tailOut = touchNext && !next!.fill ? X : 0;
    const songDur = songDurs.get(f.track) || 0;
    const sourceStartSec = Math.max(0, f.srcStart - leadIn);
    const durationSec = Math.min(songDur - sourceStartSec, f.mixEnd - f.mixStart + leadIn + tailOut);
    return {
      trackNumber: f.track,
      title: `Relleno (canción ${f.track})`,
      startSec: Number((f.mixStart - leadIn).toFixed(3)),
      durationSec: Number(Math.max(10, durationSec).toFixed(3)),
      sourceStartSec: Number(sourceStartSec.toFixed(3)),
      volume: Number(volumeNear(f).toFixed(5)),
      fadeInSec: f.mixStart - leadIn < 0.5 ? 0 : X,
      fadeOutSec: X,
      fillsMusicGap: true,
      audioDataUrl: '',
    };
  });
  return { tracks: [...list, ...added], fills, gaps };
}
