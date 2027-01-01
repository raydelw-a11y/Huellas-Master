/**
 * Cuts of a viral clip, shared by the render (server.ts) and the Viral Clips preview so the page shows
 * exactly what gets exported.
 *
 * A clip is one or more pieces ("segments") of the documentary, in chronological order: the parts in between
 * are skipped. No hook teaser. No cut splits a word:
 *  - a piece starts before a word that was already being said;
 *  - a piece ends after the word in progress (and before the next word starts).
 * The clip's own startSec/endSec bound every piece, so trimming the clip start/end trims the first/last piece.
 */
import { spellOutEnglishNumbers, spellOutSpanishNumberWord } from './translationRules';

export interface ViralCutWord {
  word: string;
  start: number;
  end: number;
}

export interface ViralClipSegment {
  startSec: number;
  endSec: number;
}

export interface ViralClipPart {
  /** Piece of the source video */
  srcStart: number;
  srcEnd: number;
  dur: number;
  /** Where the piece starts on the exported clip's timeline */
  clipStart: number;
}

export interface ViralClipCuts {
  parts: ViralClipPart[];
  totalDurSec: number;
}

const WORD_TAIL_SEC = 0.12; // air left after the last word before a cut
const WORD_LEAD_SEC = 0.06; // air left before the first word after a cut
const MIN_PIECE_SEC = 1;
const MERGE_GAP_SEC = 0.35; // pieces closer than this are played as one (no point in a cut)
/**
 * A pause of the voice longer than this inside a piece is shortened: the documentary breathes two seconds or
 * more between paragraphs, and in a short clip that reads as dead air. What is left of the pause is the air
 * after the last word plus the air before the next one.
 */
export const VIRAL_PAUSE_MAX_SEC = 1;
const PAUSE_KEEP_TAIL_SEC = 0.35;
const PAUSE_KEEP_LEAD_SEC = 0.25;

/** Reads Gemini's / the saved list's pieces ([{startSec,endSec}] or [[start,end]]), in order, inside the clip range. */
export function normalizeViralSegments(clip: {
  startSec: number;
  endSec: number;
  segments?: unknown;
}): ViralClipSegment[] {
  const lo = Number(clip.startSec) || 0;
  const hi = Math.max(lo + MIN_PIECE_SEC, Number(clip.endSec) || lo + MIN_PIECE_SEC);
  const raw = Array.isArray(clip.segments) ? clip.segments : [];
  const parsed: ViralClipSegment[] = [];
  for (const r of raw as any[]) {
    const s = Array.isArray(r) ? Number(r[0]) : Number(r?.startSec ?? r?.start);
    const e = Array.isArray(r) ? Number(r[1]) : Number(r?.endSec ?? r?.end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    const cs = Math.max(lo, s);
    const ce = Math.min(hi, e);
    if (ce - cs >= MIN_PIECE_SEC) parsed.push({ startSec: cs, endSec: ce });
  }
  parsed.sort((a, b) => a.startSec - b.startSec);
  const merged: ViralClipSegment[] = [];
  for (const p of parsed) {
    const last = merged[merged.length - 1];
    if (last && p.startSec <= last.endSec + MERGE_GAP_SEC) last.endSec = Math.max(last.endSec, p.endSec);
    else merged.push({ ...p });
  }
  return merged.length > 0 ? merged : [{ startSec: lo, endSec: hi }];
}

export function computeViralClipCuts(p: {
  startSec: number;
  endSec: number;
  segments?: unknown;
  words?: ViralCutWord[];
  /**
   * Shorten the voice's long pauses (see VIRAL_PAUSE_MAX_SEC). Only with the real word times of the final
   * video: with estimated ones the cut could land on the voice.
   */
  tightenPauses?: boolean;
}): ViralClipCuts {
  const words = (Array.isArray(p.words) ? p.words : [])
    .filter((w) => Number.isFinite(Number(w?.start)) && Number.isFinite(Number(w?.end)))
    .slice()
    .sort((a, b) => a.start - b.start);
  const pieces = normalizeViralSegments(p).map((seg) => {
    let s = seg.startSec;
    let e = seg.endSec;
    // Start: never in the middle of a word. Aligned words can overlap a few ms, so keep moving back while
    // the start still falls inside one; then a small lead, never reaching into the previous word.
    let moved = false;
    for (let guard = 0; guard < 8; guard++) {
      const inside = words.find((w) => w.start < s - 0.001 && w.end > s + 0.01);
      if (!inside) break;
      s = inside.start;
      moved = true;
    }
    if (moved) {
      const prevEnd = words.reduce((acc, w) => (w.end <= s + 0.001 && w.end > acc ? w.end : acc), -Infinity);
      s = Math.max(s - WORD_LEAD_SEC, Math.min(prevEnd + 0.01, s));
    }
    s = Math.max(0, s);
    // End: let the word in progress finish (same chain rule), then a small tail before the next word
    let extended = false;
    for (let guard = 0; guard < 8; guard++) {
      const inside = words.find((w) => w.start < e - 0.01 && w.end > e + 0.001);
      if (!inside) break;
      e = inside.end;
      extended = true;
    }
    if (extended) {
      const nextStart = words.reduce((acc, w) => (w.start >= e - 0.001 && w.start < acc ? w.start : acc), Infinity);
      e = Math.min(e + WORD_TAIL_SEC, Math.max(nextStart - 0.02, e));
    }
    return { s, e };
  });
  // Snapping can make neighbouring pieces touch: play them as one
  const joined: Array<{ s: number; e: number }> = [];
  for (const pc of pieces) {
    const last = joined[joined.length - 1];
    if (last && pc.s <= last.e + MERGE_GAP_SEC) last.e = Math.max(last.e, pc.e);
    else joined.push({ ...pc });
  }
  // Long pauses of the voice: the piece is split there and the middle of the silence is left out
  const tightened: Array<{ s: number; e: number }> = [];
  for (const pc of joined) {
    if (!p.tightenPauses) {
      tightened.push(pc);
      continue;
    }
    let curS = pc.s;
    let lastEnd = -Infinity;
    for (const w of words) {
      if (w.start < pc.s - 0.05 || w.end > pc.e + 0.05) continue;
      if (lastEnd > -Infinity && w.start - lastEnd > VIRAL_PAUSE_MAX_SEC) {
        tightened.push({ s: curS, e: lastEnd + PAUSE_KEEP_TAIL_SEC });
        curS = w.start - PAUSE_KEEP_LEAD_SEC;
      }
      lastEnd = Math.max(lastEnd, w.end);
    }
    tightened.push({ s: curS, e: pc.e });
  }
  const parts: ViralClipPart[] = [];
  let cursor = 0;
  for (const pc of tightened) {
    const dur = Math.max(MIN_PIECE_SEC, pc.e - pc.s);
    parts.push({
      srcStart: Number(pc.s.toFixed(3)),
      srcEnd: Number((pc.s + dur).toFixed(3)),
      dur: Number(dur.toFixed(3)),
      clipStart: Number(cursor.toFixed(3)),
    });
    cursor += dur;
  }
  return { parts, totalDurSec: Number(cursor.toFixed(3)) };
}

/**
 * A piece is cut by the voice, so the picture can change scene a moment before the piece ends (it moved on
 * while the last word was still being said) or a moment after it starts: that scene then flashes by for
 * under a second. The voice is left as it is and the neighbouring scene's picture is held over that moment:
 * `head` seconds at the start of the piece and `tail` seconds at its end (0 = nothing to hold). Shared by
 * the render and the page's player. `sceneCuts` are on the same timeline as the pieces.
 */
export const VIRAL_SLIVER_MAX_SEC = 1.05;
export function computeViralPieceHolds(
  parts: Array<{ srcStart: number; dur: number }>,
  sceneCuts: number[]
): Array<{ head: number; tail: number }> {
  // The scene a moment of the timeline belongs to (how many changes of scene came before it)
  const sceneOf = (t: number) => sceneCuts.reduce((n, cut) => (cut <= t ? n + 1 : n), 0);
  return parts.map((part, i) => {
    const partEnd = part.srcStart + part.dur;
    let head = 0;
    let tail = 0;
    for (const cut of sceneCuts) {
      const fromStart = cut - part.srcStart;
      const toEnd = partEnd - cut;
      if (toEnd > 0.03 && toEnd <= VIRAL_SLIVER_MAX_SEC && fromStart >= 1) tail = Math.max(tail, toEnd + 0.05);
      if (fromStart > 0.03 && fromStart <= VIRAL_SLIVER_MAX_SEC && toEnd >= 1) head = Math.max(head, fromStart + 0.05);
    }
    // Not a flash when the neighbouring piece goes on in that same scene (a piece split only to shorten a
    // pause of the voice): the scene is seen long enough across the two pieces
    const next = parts[i + 1];
    const prev = parts[i - 1];
    if (tail > 0 && next && sceneOf(next.srcStart + 0.02) === sceneOf(partEnd - 0.02)) tail = 0;
    if (head > 0 && prev && sceneOf(prev.srcStart + prev.dur - 0.02) === sceneOf(part.srcStart + 0.02)) head = 0;
    if (head + tail > part.dur - 0.5) return { head: 0, tail: 0 };
    return { head: Number(head.toFixed(3)), tail: Number(tail.toFixed(3)) };
  });
}

/**
 * The clip's picture (12/09/2026, the user's rule): ONE cut per change of scene. Inside a scene the picture plays
 * on without a jump, even where the voice's pause was taken out (it then runs a little behind the voice, still in
 * the same scene); when the voice moves on to another scene the picture cuts once, to where the voice is. A scene
 * that would be seen for under a second is not cut to: the neighbouring scene covers that moment instead (going on,
 * or starting a little earlier), and only when neither has picture left is the last frame held.
 * `parts` are the clip's pieces (documentary timeline + their place on the clip); `sceneCuts` where the picture
 * changes scene on the same timeline. The runs cover the whole clip, in order.
 */
export interface ViralPictureRun {
  /** Where the run starts on the clip's own timeline */
  clipStart: number;
  dur: number;
  /** Where its picture starts on the documentary's timeline; it plays on from there */
  srcStart: number;
  /** Seconds at its end where the picture stays on its last frame (its scene ran out first; 0 = none) */
  hold: number;
}
export const VIRAL_MIN_SHOT_SEC = 1.05;
/**
 * Scenes of the documentary whose picture does not serve a 9:16 clip (12/14/2026, the user's rule): a 16:9 title
 * card with a phrase across the whole width (the CapCut imports cut them from the final video as
 * «NN_Escena_del_video_final_(…)_titulo_<Frase>.mp4»), or a scene marked by hand with `viralNoPicture`. The voice
 * over them is kept; the neighbouring scenes' picture covers that moment (computeViralPictureRuns).
 */
export const VIRAL_NO_PICTURE_FILE_RE = /(?:^|[_\s-])(?:titulo|r[oó]tulo|title[_\s-]?card)(?:[_\s.-]|$)/i;
export function isViralNoPictureScene(c: { fileName?: unknown; videoSavedFileName?: unknown; viralNoPicture?: unknown } | null | undefined): boolean {
  if (!c) return false;
  if (c.viralNoPicture === true) return true;
  return VIRAL_NO_PICTURE_FILE_RE.test(String(c.fileName || c.videoSavedFileName || ''));
}
export function computeViralPictureRuns(
  parts: Array<{ srcStart: number; dur: number; clipStart: number }>,
  sceneCuts: number[],
  /** Stretches of the documentary's timeline (whole scenes) whose picture is never shown in a viral clip */
  noPictureRanges: Array<{ start: number; end: number }> = []
): ViralPictureRun[] {
  if (parts.length === 0) return [];
  const cuts = sceneCuts.filter((c) => Number.isFinite(c)).sort((a, b) => a - b);
  const sceneOf = (t: number) => {
    let n = 0;
    for (const c of cuts) if (c <= t + 1e-4) n++;
    return n;
  };
  const sceneStart = (k: number) => (k <= 0 ? 0 : cuts[k - 1]);
  const sceneEnd = (k: number) => (k >= cuts.length ? Infinity : cuts[k]);
  const total = parts[parts.length - 1].clipStart + parts[parts.length - 1].dur;
  // Moments the voice enters another scene: at the start of a piece that lands in a new scene, or inside a piece
  // where the documentary itself changes scene
  type Run = { a: number; b: number; anchorT: number; anchorSrc: number; scene: number };
  const runs: Run[] = [];
  const enter = (t: number, src: number) => {
    const scene = sceneOf(src);
    const last = runs[runs.length - 1];
    if (last && last.scene === scene) return;
    if (last) last.b = t;
    runs.push({ a: t, b: total, anchorT: t, anchorSrc: src, scene });
  };
  for (const p of parts) {
    enter(p.clipStart, p.srcStart);
    for (const c of cuts) {
      if (c > p.srcStart + 0.001 && c < p.srcStart + p.dur - 0.001) enter(p.clipStart + (c - p.srcStart), c);
    }
  }
  runs[0].a = 0;
  const srcStartOf = (r: Run) => Math.max(0, sceneStart(r.scene), r.anchorSrc - (r.anchorT - r.a));
  // A title card (see isViralNoPictureScene) is never shown: the scene before plays on as long as it has picture,
  // and the scene after starts that much earlier (from its own beginning) for the rest; the voice is not touched.
  // Only when it has no usable neighbour at all is it left on screen.
  const isNoPicture = (k: number) => {
    const a = sceneStart(k);
    return noPictureRanges.some((r) => a >= r.start - 0.05 && a < r.end - 0.05);
  };
  if (noPictureRanges.length > 0) {
    for (;;) {
      const idx = runs.findIndex((r) => isNoPicture(r.scene));
      if (idx < 0) break;
      const r = runs[idx];
      const prev = runs[idx - 1] && !isNoPicture(runs[idx - 1].scene) ? runs[idx - 1] : null;
      const next = runs[idx + 1] && !isNoPicture(runs[idx + 1].scene) ? runs[idx + 1] : null;
      if (!prev && !next) {
        // its neighbour is another title card: that one is covered first, then this one is looked at again
        const otherIdx = runs.findIndex((x, i) => i !== idx && isNoPicture(x.scene) && ((runs[i - 1] && !isNoPicture(runs[i - 1].scene)) || (runs[i + 1] && !isNoPicture(runs[i + 1].scene))));
        if (otherIdx < 0) break;
        const o = runs[otherIdx];
        runs.splice(otherIdx, 1);
        const p2 = runs[otherIdx - 1];
        const n2 = runs[otherIdx];
        if (p2 && !isNoPicture(p2.scene)) {
          p2.b = o.b;
          p2.anchorSrc = Math.max(sceneStart(p2.scene), Math.min(srcStartOf(p2), sceneEnd(p2.scene) - (p2.b - p2.a)));
          p2.anchorT = p2.a;
        } else if (n2) n2.a = o.a;
        continue;
      }
      const d = r.b - r.a;
      const lenOf = (k: number) => Math.max(0, sceneEnd(k) - sceneStart(k));
      // The scene before may show its picture from earlier in its own shot (it then runs a little ahead of the
      // voice, as inside any scene); the scene after starts from its own beginning
      const reanchorPrev = (p: Run) => {
        const want = Math.max(sceneStart(p.scene), Math.min(srcStartOf(p), sceneEnd(p.scene) - (p.b - p.a)));
        p.anchorT = p.a;
        p.anchorSrc = want;
      };
      if (prev && next) {
        const needPrev = r.a - prev.a;
        const needNext = next.b - next.a;
        const lenPrev = Number.isFinite(lenOf(prev.scene)) ? lenOf(prev.scene) : needPrev + d;
        const lenNext = Number.isFinite(lenOf(next.scene)) ? lenOf(next.scene) : needNext + d;
        const roomPrev = lenPrev - needPrev;
        const roomNext = lenNext - needNext;
        let x: number;
        if (roomPrev + roomNext >= d) x = Math.max(d - Math.max(0, roomNext), Math.min(Math.max(0, roomPrev), d));
        // not enough picture on either side: both stretch alike (the consumers slow such a run down)
        else x = ((needNext + d) * lenPrev - needPrev * lenNext) / Math.max(0.001, lenPrev + lenNext);
        x = Math.max(0, Math.min(d, x));
        prev.b = r.a + x;
        next.a = r.a + x;
        reanchorPrev(prev);
      } else if (prev) {
        prev.b = r.b;
        reanchorPrev(prev);
      } else if (next) next.a = r.a;
      runs.splice(idx, 1);
    }
  }
  // A scene on screen for under a second is not cut to: a neighbour takes its moment
  while (runs.length > 1) {
    let idx = -1;
    let shortest = Infinity;
    runs.forEach((r, i) => {
      const d = r.b - r.a;
      if (d < VIRAL_MIN_SHOT_SEC && d < shortest) {
        shortest = d;
        idx = i;
      }
    });
    if (idx < 0) break;
    const r = runs[idx];
    const prev = runs[idx - 1];
    const next = runs[idx + 1];
    const prevFits = !!prev && srcStartOf(prev) + (r.b - prev.a) <= sceneEnd(prev.scene) + 0.001;
    const nextFits = !!next && next.anchorSrc - (next.anchorT - r.a) >= sceneStart(next.scene) - 0.001;
    if (prev && (prevFits || !nextFits || !next)) prev.b = r.b;
    else if (next) next.a = r.a;
    runs.splice(idx, 1);
  }
  return runs.map((r) => {
    const srcStart = srcStartOf(r);
    const dur = r.b - r.a;
    const playable = Math.max(0, Math.min(dur, sceneEnd(r.scene) - srcStart));
    return {
      clipStart: Number(r.a.toFixed(4)),
      dur: Number(dur.toFixed(4)),
      srcStart: Number(srcStart.toFixed(4)),
      hold: Number(Math.max(0, dur - playable).toFixed(4)),
    };
  });
}

/**
 * Filter for a picture run that has less picture than time (`playable` < `dur`): up to 1.6 times slower (a calm
 * camera instead of a frozen frame, 12/14/2026), and only what is still missing then waits on its last frame.
 * A tiny gap (under a quarter of a second) is held as before. Goes right after the input's own setpts.
 */
export const VIRAL_RUN_MAX_SLOWDOWN = 1.6;
export function viralRunStretchFilter(dur: number, playable: number): string {
  const hold = dur - playable;
  if (!(hold > 0.001)) return '';
  if (hold < 0.25 || !(playable > 0.04)) return `,tpad=stop_mode=clone:stop_duration=${hold.toFixed(4)}`;
  const factor = Math.min(VIRAL_RUN_MAX_SLOWDOWN, dur / playable);
  const rest = dur - playable * factor;
  return `,setpts=${factor.toFixed(5)}*PTS${rest > 0.001 ? `,tpad=stop_mode=clone:stop_duration=${rest.toFixed(4)}` : ''}`;
}

/**
 * Speed of a documentary's viral clips, picture and voice together (the voice keeps its pitch). A narrator
 * that speaks slowly (the CapCut voices of Reels 70 and 71: ~120 words a minute, against 160–200 in the other
 * documentaries) makes a one-minute reel drag. The clip is put together on its own timeline as always and the
 * whole of it is sped up at the end (render), or played faster (preview); the title and the YouTube notice keep
 * their seconds on screen (computeViralTitleTimeline's `speed`). 1 = as it was recorded.
 */
export const VIRAL_CLIP_SPEEDS = [1, 1.1, 1.15, 1.2, 1.25, 1.3] as const;
export function normalizeViralClipSpeed(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 1.001) return 1;
  return Math.round(Math.min(1.5, n) * 100) / 100;
}

/** Where each cut falls on the exported clip (a caption line never spans a cut). */
export function viralCutTimes(cuts: ViralClipCuts): number[] {
  return cuts.parts.slice(1).map((p) => p.clipStart);
}

/** Words on the exported clip's own timeline (0 = first frame), piece after piece. */
export function buildViralLocalWords(cuts: ViralClipCuts, words: ViralCutWord[]): ViralCutWord[] {
  const out: ViralCutWord[] = [];
  for (const part of cuts.parts) {
    for (const w of words) {
      // only words said inside this piece (its cuts never split a word)
      if (w.end > part.srcStart + 0.02 && w.start < part.srcEnd - 0.05) {
        out.push({
          word: w.word,
          start: part.clipStart + Math.max(0, w.start - part.srcStart),
          end: part.clipStart + Math.min(part.dur, w.end - part.srcStart),
        });
      }
    }
  }
  return out;
}

/** Position on the exported clip's timeline for a source-video time inside piece `partIndex`. */
export function viralSourceToClipTime(cuts: ViralClipCuts, sourceSec: number, partIndex: number): number {
  const part = cuts.parts[Math.max(0, Math.min(cuts.parts.length - 1, partIndex))];
  if (!part) return 0;
  return part.clipStart + Math.max(0, Math.min(part.dur, sourceSec - part.srcStart));
}

/**
 * Clip second where a second of the documentary is seen, or null when no piece of the clip holds it (a cover
 * chosen as a frame of the documentary, found again on the clip's current pieces).
 */
export function viralSourceSecToClipSec(cuts: ViralClipCuts, sourceSec: number): number | null {
  if (!Number.isFinite(sourceSec)) return null;
  for (const p of cuts.parts) {
    if (sourceSec >= p.srcStart - 0.05 && sourceSec <= p.srcStart + p.dur + 0.05) {
      return Number((p.clipStart + Math.max(0, Math.min(p.dur, sourceSec - p.srcStart))).toFixed(3));
    }
  }
  return null;
}

/** Source-video time (and its piece) for a point of the exported clip. */
export function viralClipTimeToSource(
  cuts: ViralClipCuts,
  clipSec: number
): { partIndex: number; sourceSec: number } {
  const t = Math.max(0, Math.min(cuts.totalDurSec, clipSec));
  let idx = 0;
  for (let i = 0; i < cuts.parts.length; i++) {
    if (cuts.parts[i].clipStart <= t + 1e-6) idx = i;
  }
  const part = cuts.parts[idx];
  if (!part) return { partIndex: 0, sourceSec: 0 };
  return { partIndex: idx, sourceSec: part.srcStart + Math.min(part.dur, t - part.clipStart) };
}

/** Total length of a clip made of these pieces (before snapping to words), for lists and labels. */
export function viralSegmentsDurationSec(segments: ViralClipSegment[]): number {
  return segments.reduce((acc, s) => acc + Math.max(0, s.endSec - s.startSec), 0);
}

/**
 * The clean 9:16 master is the 9:16 export, which leaves out the intro/outro ranges of the timeline
 * (skipRanges916). Viral clips keep their times on the documentary's timeline (the 16:9 one, with intro), so a
 * timeline second is moved back by every skipped range before it (a second inside a skipped range lands where
 * that range was cut).
 */
export function timelineToMasterTime(t: number, skipRanges: Array<{ start: number; end: number }> = []): number {
  let shift = 0;
  for (const r of [...skipRanges].sort((a, b) => a.start - b.start)) {
    if (!(r.end > r.start)) continue;
    if (t >= r.end) shift += r.end - r.start;
    else if (t > r.start) return Math.max(0, r.start - shift);
  }
  return Math.max(0, t - shift);
}

/** Inverse of timelineToMasterTime (a master second back on the documentary's timeline). */
export function masterToTimelineTime(m: number, skipRanges: Array<{ start: number; end: number }> = []): number {
  let t = m;
  for (const r of [...skipRanges].sort((a, b) => a.start - b.start)) {
    if (!(r.end > r.start)) continue;
    if (t >= r.start) t += r.end - r.start;
  }
  return t;
}

// ---------------------------------------------------------------------------
// Caption lines: the same grouping in the page's preview and in the exported clip.
// ---------------------------------------------------------------------------

/** Most words a caption line may hold, and its longest text */
export const VIRAL_CAPTION_MAX_WORDS = 3;
export const VIRAL_CAPTION_MAX_CHARS = 20;
/**
 * Maximum weighted glyph width that fits inside the vertical 9:16 horizontal safe zone (>= 14% / >= 152px
 * margin on BOTH sides at 1080p after bold uppercase glyphs, outline, shadow, and baseline 1.08x active scale).
 * Calibrated directly on `#21 Mariel v1`: "VOYAGE DEMANDED" (14.61 weighted units) spanned 88.6% (~65.5px/unit),
 * so 10.5 weighted units spans ~63.7% (~18% margin per side, safely >= 14% even across font variations).
 */
export const VIRAL_CAPTION_SAFE_CHARS = 10.5;
/**
 * Longest text of a caption line at a given letter size: bigger letters, fewer characters, so the line never
 * runs off the sides of the picture (at 130% a 20-character line was cut on both sides).
 */
export const viralCaptionMaxChars = (fontSizeScale = 1): number =>
  Math.max(8, Math.floor(VIRAL_CAPTION_MAX_CHARS / Math.max(1, Number(fontSizeScale) || 1)));
/** Safe weighted glyph budget before proportional font shrinking kicks in (shared by ASS export and page preview). */
export const viralCaptionSafeChars = (fontSizeScale = 1): number =>
  Math.max(6.5, VIRAL_CAPTION_SAFE_CHARS / Math.max(1, Number(fontSizeScale) || 1));

/** Uppercase proportional glyph width weight (wide M/W vs narrow I/L/1/space) so narrow phrases stay crisp and wide phrases never clip. */
export const viralCaptionWordWeight = (rawWord: string): number => {
  const clean = String(rawWord || '').replace(/[{}]/g, '').toUpperCase();
  let sum = 0;
  for (const ch of clean) {
    if (ch === ' ') sum += 0.45;
    else if (ch === 'M' || ch === 'W') sum += 1.28;
    else if ('IJT1|\'’.,:;!'.includes(ch) || ch === 'L') sum += ch === 'J' || ch === 'T' ? 0.82 : 0.5;
    else if ('DGHNOQUBCKR'.includes(ch)) sum += 1.05;
    else sum += 0.94;
  }
  return sum;
};

/**
 * How much a line must shrink to fit strictly inside the vertical safe margins (>= 14% left/right):
 * uses weighted glyph widths + peak active-word highlight expansion (`activeScale`, default 1.08)
 * so narrow lines stay large and readable while wide-letter or pop-animated lines never invade the right margin.
 */
export const viralCaptionLineShrink = (
  words: Array<{ word: string }>,
  fontSizeScale = 1,
  activeScale = 1.08
): number => {
  let totalWeight = 0;
  let maxWordWeight = 0;
  for (let i = 0; i < words.length; i += 1) {
    if (i > 0) totalWeight += 0.45;
    const w = viralCaptionWordWeight(words[i]?.word || '');
    totalWeight += w;
    if (w > maxWordWeight) maxWordWeight = w;
  }
  // Baseline calibration already includes ~1.08x active scale; account for extra expansion on wider animations (e.g. pop 1.26x).
  const extraPeak = Math.max(0, (Number(activeScale) || 1.08) - 1.08) * maxWordWeight;
  const effectiveWeight = totalWeight + extraPeak;
  const safeMax = viralCaptionSafeChars(fontSizeScale);
  return effectiveWeight > safeMax ? safeMax / effectiveWeight : 1;
};
/** Silence between two words (seconds) from which they never share a line */
export const VIRAL_CAPTION_PAUSE_SEC = 0.35;

/**
 * A word as the captions show it: no periods, commas or other punctuation. A period or a comma inside a number
 * stays (12/12/2026: "$15.40" came out as "$1540"; money and figures keep their format), and so does the apostrophe
 * of a word (12/25/2026: "the Louvre's" came out as "THE LOUVRES"; "the sailors' bread", as "SAILORS").
 */
export const cleanViralCaptionWord = (w: string, lang?: string): string =>
  String(w || '')
    .replace(/(?<=\d)[—–](?=\d)/g, '-')
    .replace(/[.,](?!\d)|(?<!\d)[.,]/g, '')
    .replace(/[;:!?¡¿"“”‘’'«»…()\[\]{}—–]/g, (ch, at: number, all: string) => {
      const before = all[at - 1] || '';
      const after = all[at + 1] || '';
      if (ch === ':') return /\d/.test(before) && /\d/.test(after) ? ch : '';
      if (!/['’]/.test(ch) || !/[\p{L}\d]/u.test(before)) return '';
      // (the plural's, at the end of a word that no quote opens: "sailors'"; Spanish has none, there it closes a quote)
      const plural = !/^es/i.test(lang || '') && /s/i.test(before) && !/[\p{L}\d]/u.test(all.slice(at + 1)) && !/^[^\p{L}\d]*['‘]/u.test(all);
      return /\p{L}/u.test(after) || plural ? "'" : '';
    })
    .replace(/^-+|-+$/g, '')
    .trim();

/**
 * Two words written together with a dash or three dots and no space ("their diet—80%", "sweet wines—gave") are two words:
 * without their sign they came out as one ("DIET80%", "WINESGAVE", 12/25/2026). The sign stays with the first one. A
 * stretch of figures ("1715–1716") is one word.
 */
const splitJoinedCaptionWord = (w: string): string[] =>
  // (nothing said is this long; a row of dashes would take the search very long)
  String(w || '').length > 200
    ? [String(w)]
    : String(w || '')
    .split(/(?<=[\p{L}\p{N}][^\p{L}\p{N}\s]*(?:[—–…]|\.{3}|--))(?=[^\p{L}\p{N}\s—–….-]*[\p{L}\p{N}])(?<!\d[—–](?=\d))/u)
    .filter(Boolean);

/** The clip's words with those apart, sharing the time they had by their length. */
export function separateJoinedCaptionWords(words: ViralCutWord[]): ViralCutWord[] {
  return words.flatMap((w) => {
    const parts = splitJoinedCaptionWord(w.word);
    if (parts.length < 2) return [w];
    const long = (p: string) => Math.max(1, p.replace(/[^\p{L}\p{N}]/gu, '').length);
    const total = parts.reduce((n, p) => n + long(p), 0);
    const from = Number(w.start);
    const span = Math.max(0, Number(w.end) - from);
    let said = 0;
    return parts.map((word, k) => {
      const start = from + (span * said) / total;
      said += long(word);
      return { ...w, word, start: Number(start.toFixed(3)), end: k === parts.length - 1 ? w.end : Number((from + (span * said) / total).toFixed(3)) };
    });
  });
}

/** The words of a caption's text as the captions in capitals show them: the joined ones apart, and without punctuation. */
export const captionTextWords = (text: string, lang?: string): string[] =>
  String(text || '')
    .split(/\s+/)
    .flatMap(splitJoinedCaptionWord)
    .map((w) => cleanViralCaptionWord(w, lang))
    .filter(Boolean);

/**
 * The moments of a caption's words, one for each word shown: a word that captionTextWords splits shares its time (up to
 * the next word, or `end`) by length, and a lone sign gives its moment up. The same moments when they do not go with the text.
 */
export function shownCaptionWordStarts(text: string, starts: number[], end?: number): number[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length !== starts.length) return starts;
  return words.flatMap((w, i) => {
    const parts = captionTextWords(w);
    const next = Number(i + 1 < starts.length ? starts[i + 1] : end);
    const span = Number.isFinite(next) ? Math.max(0, next - starts[i]) : 0;
    const total = parts.reduce((n, p) => n + p.length, 0) || 1;
    let said = 0;
    return parts.map((p) => {
      const t = starts[i] + (span * said) / total;
      said += p.length;
      return t;
    });
  });
}

/** Words of money (12/12/2026, the user's rule: «el dinero tiene que ir en su formato»): a number before one stays in digits. */
const MONEY_WORD =
  /^(cents?|dollars?|bucks?|euros?|pesos?|pesetas?|francs?|shillings?|pence|penn(?:y|ies)|guineas?|nickels?|dimes?|d[oó]lar(?:es)?|c[eé]ntimos?|centavos?|reales|maraved[ií]e?s?|ducados?|escudos?|francos?|marcos?|liras?|bol[ií]var(?:es)?|soles|quetzal(?:es)?|doblon(?:es)?|dobl[oó]n|florines?|flor[ií]n|coronas?|rublos?|yenes?|yuanes?|rupias?|libras\s+esterlinas)$/i;
/** Words between an amount and its coin ("5 million dollars", "10 mil millones de dólares") */
const MONEY_BRIDGE = /^(hundred|thousand|million|billion|trillion|mil|mill[oó]n|millones|billones|de|of)$/i;
/** True when the number at `i` is an amount of money: its coin comes right after it (past "mil", "million", "de"…). */
function viralNumberIsMoney(words: ViralCutWord[], i: number): boolean {
  const bare = (k: number) => String(words[k]?.word || '').replace(/[^\p{L}\s]/gu, '').trim();
  for (let k = i + 1; k <= i + 4 && k < words.length; k++) {
    const w = bare(k);
    if (!w) return false;
    if (MONEY_WORD.test(w) || (/^libras$/i.test(w) && /^esterlinas$/i.test(bare(k + 1)))) return true;
    if (!MONEY_BRIDGE.test(w)) return false;
    // The sentence ended on that word
    if (/[.!?;:]$/.test(String(words[k]?.word || '').trim())) return false;
  }
  return false;
}
/** True when the number at `i` is a percentage: "percent", "per cent", "por ciento" or a lone "%" comes right after it. */
function viralNumberIsPercent(words: ViralCutWord[], i: number): boolean {
  const bare = (k: number) => String(words[k]?.word || '').replace(/[^\p{L}%]/gu, '').toLowerCase();
  const a = bare(i + 1);
  return a === '%' || a === 'percent' || a === 'percentage' || ((a === 'per' || a === 'por') && /^(cent|ciento)$/.test(bare(i + 2)));
}
/**
 * A figure as the voice said it ("twenty five hundred" → "twenty-five hundred"), keeping the punctuation the
 * written figure carried ("1,500." → "fifteen hundred."). Null when the words are not number words.
 */
function heardNumberWords(heard: string, raw: string, spanish: boolean): string | null {
  const words = String(heard || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.some((w) => !/^\p{L}+$/u.test(w))) return null;
  let text = words.join(' ');
  if (!spanish) {
    text = text.replace(
      /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety) (one|two|three|four|five|six|seven|eight|nine|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)\b/g,
      '$1-$2'
    );
  }
  const lead = (String(raw).match(/^[^\d]*/) || [''])[0];
  const tail = (String(raw).match(/[^\d]*$/) || [''])[0];
  return lead + text + tail;
}
/** Words that give a figure its size ("5 thousand", "12 million", "11 mil", "3 millones"). */
const CAPTION_SCALE_WORD = /^(thousands?|millions?|billions?|trillions?|mil|mill[oó]n|millones|billones)$/i;
/**
 * A round amount of thousands or millions written in digits, as figure + word ("11,000" → "11 thousand",
 * "120.000" → "120 mil", "5,000,000" → "5 million"); null for anything else. Only figures written with their
 * separators (or of five digits or more), so a year ("2000") is never taken for one; 1,000 is left to the words.
 */
function captionRoundScale(raw: string, spanish: boolean): string | null {
  const m = String(raw).match(/^(\d{1,3}(?:[.,]\d{3})+|\d{5,})(\D*)$/);
  if (!m || (!/^\d+$/.test(m[1]) && !/^\d{1,3}([.,])\d{3}(?:\1\d{3})*$/.test(m[1]))) return null;
  const n = Number(m[1].replace(/[.,]/g, ''));
  if (!Number.isFinite(n) || n <= 1000) return null;
  const tail = m[2];
  if (n % 1e9 === 0) return `${n / 1e9} ${spanish ? 'mil millones' : 'billion'}${tail}`;
  if (n % 1e6 === 0) return `${n / 1e6} ${spanish ? (n === 1e6 ? 'millón' : 'millones') : 'million'}${tail}`;
  if (n % 1e3 === 0) return `${n / 1e3} ${spanish ? 'mil' : 'thousand'}${tail}`;
  return null;
}
const EN_MONTH_WORD = /^(january|february|march|april|may|june|july|august|september|october|november|december)\b/i;
/**
 * English hundreds that are not round thousands, as they are said (the user, 12/19/2026: «2500 SAILORS» →
 * «twenty-five hundred sailors»): 1,100 to 9,900 ending in 00. A four-digit year stays in digits (null).
 */
function englishHundreds(raw: string): string | null {
  const m = String(raw || '').match(/^(\d{1,2}),?(\d)00([^\d]*)$/);
  if (!m) return null;
  const n = Number(`${m[1]}${m[2]}00`);
  if (n < 1100 || n > 9900 || n % 1000 === 0) return null;
  // (written without a comma between 1000 and 2099 it reads as a year: the year rule keeps it)
  if (!/,/.test(raw) && n >= 1000 && n <= 2099) return null;
  const head = spellOutEnglishNumbers(String(Math.floor(n / 100)));
  return `${head} hundred${m[3]}`;
}

/**
 * The captions show numbers in words, as they are read (12/12/2026, the user's rule: "3,400" came out as a
 * caption; in English and in Spanish): each word that is a number becomes its words ("three thousand four
 * hundred", "tres mil cuatrocientos"), sharing the time the number took by their length. Years, the day of a
 * date, ordinals, money ("$5", "40 cents", "1.500 pesetas") and percentages ("96 percent", "96%", "96 por ciento";
 * user, 12/18/2026) stay in digits (see spellOutEnglishNumbers and spellOutSpanishNumberWord).
 */
export function spellOutViralCaptionNumbers(
  words: ViralCutWord[],
  lang: string = 'en',
  /** The number words the voice said for the figure at word `i` ("twenty five hundred"), when known */
  heardAt?: (i: number) => string | null | undefined,
  /** The voice of these words was already listened to (12/19/2026): a figure with no reading was said the usual
   *  way («two thousand five hundred»), so the hundreds form is not used for it */
  heardKnown: boolean = false
): ViralCutWord[] {
  const spanish = String(lang || '').toLowerCase() !== 'en';
  const out: ViralCutWord[] = [];
  words.forEach((w, i) => {
    const raw = String(w.word || '');
    if (!/\d/.test(raw)) return void out.push(w);
    // Money keeps its format: "$5" (the converters leave it), and "40 cents", "1.500 pesetas", "5 million dollars"
    if (!/[.!?;:]$/.test(raw.trim()) && viralNumberIsMoney(words, i)) return void out.push(w);
    // Money joined by a hyphen ("a 15-dollar detector") and percentages ("96%", "96 percent", "96 por ciento")
    const joined = raw.match(/^\$?\d[\d.,]*-(\p{L}+)/u);
    if (joined && MONEY_WORD.test(joined[1])) return void out.push(w);
    if (/%/.test(raw) || (!/[.!?;:]$/.test(raw.trim()) && viralNumberIsPercent(words, i))) return void out.push(w);
    // The day of a date ("September 11", "11 September", "11 of September", "July 24 to 26")
    // A month joined by a dash to what came before still counts ("1716—December 27")
    const prev = String(words[i - 1]?.word || '').split(/[—–]/).pop() || '';
    const prev2 = String(words[i - 2]?.word || '').trim();
    const prev3 = String(words[i - 3]?.word || '').split(/[—–]/).pop() || '';
    const next = String(words[i + 1]?.word || '');
    const next2 = String(words[i + 2]?.word || '');
    const bare = raw.replace(/[^\d]/g, '');
    const isRangeDayAfterMonth =
      /^(?:to|and|or|through|thru)$/i.test(prev) &&
      /^\d{1,2}\D*$/.test(prev2) &&
      Number(prev2.replace(/[^\d]/g, '')) >= 1 &&
      Number(prev2.replace(/[^\d]/g, '')) <= 31 &&
      EN_MONTH_WORD.test(prev3);
    if (
      !spanish &&
      /^\d{1,2}\D*$/.test(raw.trim()) &&
      Number(bare) >= 1 &&
      Number(bare) <= 31 &&
      (EN_MONTH_WORD.test(prev) ||
        EN_MONTH_WORD.test(next) ||
        (/^of$/i.test(next) && EN_MONTH_WORD.test(next2)) ||
        isRangeDayAfterMonth)
    ) {
      return void out.push(w);
    }
    // Thousands and millions (user, 12/18/2026: «5 thousand», «12 million»): a figure already followed by its
    // word stays as it is ("6 million", "11 mil", "10 thousand-gallon"), and a round amount in digits becomes figure + word
    // ("11,000" → "11 thousand", "5.000.000" → "5 millones"); other amounts go in words ("2,500" → "two
    // thousand five hundred")
    if (CAPTION_SCALE_WORD.test(next.split('-')[0].replace(/[^\p{L}]/gu, ''))) return void out.push(w);
    // A figure that goes in words is written as the voice said it, when that is known ("twenty-five hundred");
    // one the rules keep in digits (a year, a date) stays so however it was read
    const round = captionRoundScale(raw, spanish);
    const usual = round ?? (spanish ? spellOutSpanishNumberWord(raw, next, next2, prev) : (heardKnown ? null : englishHundreds(raw)) ?? spellOutEnglishNumbers(raw));
    const heard = !round && usual !== raw && heardAt ? heardAt(i) : null;
    const spelled = (heard ? heardNumberWords(heard, raw, spanish) : null) ?? usual;
    const parts = spelled.split(/\s+/).filter(Boolean);
    if (spelled === raw || parts.length === 0) return void out.push(w);
    const total = parts.reduce((n, p) => n + Math.max(1, p.replace(/[^\p{L}\p{N}]/gu, '').length), 0);
    const span = Math.max(0, Number(w.end) - Number(w.start));
    let at = Number(w.start);
    parts.forEach((p, k) => {
      const share = (Math.max(1, p.replace(/[^\p{L}\p{N}]/gu, '').length) / total) * span;
      const end = k === parts.length - 1 ? Number(w.end) : at + share;
      out.push({ ...w, word: p, start: Number(at.toFixed(3)), end: Number(end.toFixed(3)) });
      at = end;
    });
  });
  return out;
}

/**
 * A caption's text with its numbers in words, by the same rule as spellOutViralCaptionNumbers (years, dates,
 * money and percentages stay in digits). Line breaks are kept. `before` and `after` are the neighbouring
 * captions' texts: a date or a coin cut off by the caption break still counts ("December / 27, 1715",
 * "5,000 / dollars"). A spelled figure gets a capital only where it opens a sentence: after ". ",
 * "! ", "? ", or at the very start when `sentenceStart` says so (a documentary caption is often the middle of
 * a sentence: "roughly / eleven thousand registered…").
 */
export function spellOutCaptionTextNumbers(
  text: string,
  lang: string = 'en',
  opts: {
    sentenceStart?: boolean;
    before?: string;
    after?: string;
    /** How the voice read figures of this caption ({ text: "2,500", heard: "twenty five hundred" }), in order */
    heard?: Array<{ text: string; heard: string }>;
    /** The voice of this caption was already listened to (see spellOutViralCaptionNumbers) */
    heardKnown?: boolean;
  } = {}
): string {
  const raw = String(text ?? '');
  if (!/\d/.test(raw)) return raw;
  const locale = String(lang || '').toLowerCase() === 'en' ? 'en-US' : 'es-ES';
  const toWords = (t: string | undefined) => String(t ?? '').trim().split(/\s+/).filter(Boolean);
  const lines = raw.split('\n');
  // A figure by its digits alone ("1,500.", "1,500" and "1500" are the same figure)
  const figureKey = (t: string) => String(t || '').replace(/\D/g, '');
  const heardLeft = (opts.heard || []).map((h) => ({ key: figureKey(h.text), heard: h.heard, used: false })).filter((h) => h.key);
  return lines
    .map((line, li) => {
      if (!/\d/.test(line)) return line;
      const lead = (line.match(/^\s*/) || [''])[0];
      const words = toWords(line);
      const pre = toWords(li > 0 ? lines[li - 1] : opts.before).slice(-4);
      const post = toWords(li < lines.length - 1 ? lines[li + 1] : opts.after).slice(0, 5);
      // Each word carries its own place as its time, so the spelled parts say which word they came from
      const all = [...pre, ...words, ...post].map((word, i) => ({ word, start: i - pre.length, end: i - pre.length }));
      let prevIdx = -1;
      const out: string[] = [];
      // A figure that goes in words takes the first reading of the same figure not taken yet (one the rules keep
      // in digits never asks, so it takes none)
      const heardAt = (i: number) => {
        const k = i - pre.length;
        if (k < 0 || k >= words.length) return null;
        const h = heardLeft.find((x) => !x.used && x.key === figureKey(words[k]));
        if (!h) return null;
        h.used = true;
        return h.heard;
      };
      for (const w of spellOutViralCaptionNumbers(all, lang, heardAt, Boolean(opts.heardKnown))) {
        const k = Number(w.start);
        if (k < 0 || k >= words.length) continue;
        const first = k !== prevIdx;
        prevIdx = k;
        const src = words[k];
        const opensSentence = k === 0 ? li === 0 && Boolean(opts.sentenceStart) : /[.!?…]["”’»)\]]*$/.test(words[k - 1] || '');
        out.push(first && w.word !== src && /^\d/.test(src) && opensSentence ? w.word.replace(/^\p{Ll}/u, (c) => c.toLocaleUpperCase(locale)) : w.word);
      }
      return lead + out.join(' ');
    })
    .join('\n');
}

/**
 * The clip's words as its captions take them: the joined ones apart and, with a language, the numbers in words. They are
 * taken apart again after that: a stretch of figures ("1924—204 years", "20–30") is one word until they are written in words.
 */
export function viralCaptionWords(words: ViralCutWord[], lang?: string): ViralCutWord[] {
  const apart = separateJoinedCaptionWords(words);
  return lang ? separateJoinedCaptionWords(spellOutViralCaptionNumbers(apart, lang)) : apart;
}

/**
 * The clip's words (on the clip's own timeline, as spoken, with their punctuation) grouped into caption
 * lines. A line holds up to `wordsPerLine` words (3 at most) and never joins words of two sentences, words
 * with a pause between them, or words on both sides of a cut. The words come back without punctuation.
 */
export function buildViralCaptionChunks(
  rawWords: ViralCutWord[],
  opts: { wordsPerLine: number; cutTimes?: number[]; maxChars?: number; /** 'es' | 'en': numbers are shown in words; absent, as they come */ lang?: string }
): ViralCutWord[][] {
  const words = viralCaptionWords(rawWords, opts.lang);
  const maxChars = Math.max(4, Math.min(VIRAL_CAPTION_MAX_CHARS, Math.round(Number(opts.maxChars) || VIRAL_CAPTION_MAX_CHARS)));
  const perLine = Math.max(1, Math.min(VIRAL_CAPTION_MAX_WORDS, Math.round(Number(opts.wordsPerLine) || VIRAL_CAPTION_MAX_WORDS)));
  const cutTimes = opts.cutTimes || [];
  // Normalize first so we can peek one word ahead and never split a figure from its scale word ("10 / thousand-gallon")
  type Cleaned = { raw: ViralCutWord; word: string; wl: number; endsSentence: boolean; afterSentenceEnd: boolean };
  const items: Cleaned[] = [];
  let pendingSentenceEnd = false;
  for (const raw of words) {
    const rawText = String(raw.word || '');
    const endsSentence = /[.!?…]["”’»)\]]*[—–]*$/.test(rawText.trim());
    const word = cleanViralCaptionWord(rawText, opts.lang);
    if (!word) {
      if (endsSentence) pendingSentenceEnd = true;
      continue;
    }
    items.push({ raw, word, wl: word.replace(/[{}]/g, '').length, endsSentence, afterSentenceEnd: pendingSentenceEnd });
    pendingSentenceEnd = endsSentence;
  }
  const isBareFigure = (w: string) => /^\$?\d[\d.,]*$/.test(w);
  const isScaleWord = (w: string) => CAPTION_SCALE_WORD.test(w.split('-')[0].replace(/[^\p{L}]/gu, ''));
  const gluedToNext = (a: Cleaned, b: Cleaned | undefined): boolean =>
    Boolean(
      b &&
        !a.endsSentence &&
        !b.afterSentenceEnd &&
        isBareFigure(a.word) &&
        isScaleWord(b.word) &&
        b.raw.start - a.raw.end <= VIRAL_CAPTION_PAUSE_SEC &&
        !cutTimes.some((cut) => a.raw.start < cut && b.raw.start >= cut)
    );

  const chunks: ViralCutWord[][] = [];
  let cur: ViralCutWord[] = [];
  let curItems: Cleaned[] = [];
  let curLen = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prevItem = curItems.length > 0 ? curItems[curItems.length - 1] : null;
    const nextItem = items[i + 1];
    const gluedPair = prevItem !== null && cur.length === 1 && perLine >= 2 && gluedToNext(prevItem, item);
    const nextPairWouldSplit =
      prevItem !== null &&
      gluedToNext(item, nextItem) &&
      (cur.length + 2 > perLine || curLen + 1 + item.wl + 1 + nextItem!.wl > maxChars);
    const mustBreak =
      prevItem !== null &&
      !gluedPair &&
      (item.afterSentenceEnd ||
        cur.length >= perLine ||
        curLen + 1 + item.wl > maxChars ||
        nextPairWouldSplit ||
        item.raw.start - prevItem.raw.end > VIRAL_CAPTION_PAUSE_SEC ||
        cutTimes.some((b) => prevItem.raw.start < b && item.raw.start >= b));
    if (mustBreak) {
      chunks.push(cur);
      cur = [];
      curItems = [];
      curLen = 0;
    }
    cur.push({ ...item.raw, word: item.word });
    curItems.push(item);
    curLen += (cur.length > 1 ? 1 : 0) + item.wl;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}
