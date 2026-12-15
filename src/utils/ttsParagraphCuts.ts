// Fewer voice requests (the daily quota counts requests, not minutes): several paragraphs of the script are
// recorded in ONE take, and the take is cut back into its paragraphs so every [pausa] of the script keeps its
// exact length and every paragraph keeps its own timing. Where a paragraph ends is not guessed from the pauses
// (the narrator pauses as long between sentences as between paragraphs): it comes from the word aligner
// (scripts/align_voiceover_vosk.py), which marks the last word of each paragraph. No aligner, or a break it
// could not place on a silence → the caller records those paragraphs one by one, as before.
//
// Pure functions: the page (src/utils/cloudSync.ts) and the server (server.ts) share the grouping rule.

export interface TtsScriptSegment {
  type: 'text' | 'pause';
  text?: string;
  duration?: number;
}

/** Paragraphs one take may hold */
export const TTS_GROUP_MAX_PARAGRAPHS = 6;
/** Letters one take may hold (about two and a half minutes of narration) */
export const TTS_GROUP_MAX_CHARS = 2400;
/** A longer pause of the script always ends the take (a dramatic silence is never left to the narrator) */
export const TTS_GROUP_MAX_INNER_PAUSE_SEC = 2.05;

export interface TtsSegmentGroup {
  /** First and last index in the segment list (both included) */
  from: number;
  to: number;
  /** Indexes of the text segments recorded together (empty for a pause on its own) */
  textIdx: number[];
}

/** Which consecutive segments are recorded in one take: text (short pause, text)* */
export function groupTtsSegments(segments: TtsScriptSegment[]): TtsSegmentGroup[] {
  const groups: TtsSegmentGroup[] = [];
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i];
    if (seg.type !== 'text' || !seg.text) {
      groups.push({ from: i, to: i, textIdx: [] });
      i++;
      continue;
    }
    const textIdx = [i];
    let chars = seg.text.length;
    let to = i;
    while (textIdx.length < TTS_GROUP_MAX_PARAGRAPHS) {
      const pause = segments[to + 1];
      const next = segments[to + 2];
      if (!pause || pause.type !== 'pause' || !(Number(pause.duration) > 0) || Number(pause.duration) > TTS_GROUP_MAX_INNER_PAUSE_SEC) break;
      if (!next || next.type !== 'text' || !next.text) break;
      if (chars + next.text.length > TTS_GROUP_MAX_CHARS) break;
      chars += next.text.length;
      to += 2;
      textIdx.push(to);
    }
    groups.push({ from: i, to, textIdx });
    i = to + 1;
  }
  return groups;
}

/** The text sent for a take of several paragraphs: one paragraph per block, a blank line between them */
export function joinParagraphsForTake(paragraphs: string[]): string {
  return paragraphs.map((p) => String(p || '').replace(/\s+/g, ' ').trim()).join('\n\n');
}

/** Silent runs of 16-bit mono PCM: [start, end) in seconds, at least `minSec` long */
export function silencesOfPcm16(pcm: Uint8Array, sampleRate: number, minSec = 0.12): Array<{ start: number; end: number }> {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength & ~1);
  const total = view.byteLength >> 1;
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  const n = Math.floor(total / win);
  if (n < 10) return [];
  const rms = new Float32Array(n);
  for (let w = 0; w < n; w++) {
    let sum = 0;
    const base = w * win;
    for (let k = 0; k < win; k++) {
      const v = view.getInt16((base + k) * 2, true);
      sum += v * v;
    }
    rms[w] = Math.sqrt(sum / win) / 32768;
  }
  // Against the level of the speech itself: 30 dB under its loud frames, never above -40 dBFS
  const sorted = Float32Array.from(rms).sort();
  const speech = sorted[Math.floor(sorted.length * 0.9)] || 0;
  const thr = Math.max(0.0008, Math.min(0.01, speech * 0.032));
  const out: Array<{ start: number; end: number }> = [];
  let runStart = -1;
  for (let w = 0; w <= n; w++) {
    const quiet = w < n && rms[w] < thr;
    if (quiet && runStart < 0) runStart = w;
    if (!quiet && runStart >= 0) {
      if ((w - runStart) * win >= minSec * sampleRate) out.push({ start: (runStart * win) / sampleRate, end: (w * win) / sampleRate });
      runStart = -1;
    }
  }
  return out;
}

/** A word of the aligner's answer: [text, startSec, endSec, breakFlag] (breakFlag 3 = last word of a paragraph) */
export type AlignedWord = [string, number, number, number];

/**
 * The silence each paragraph break of a take falls on, from the aligner's words. One entry per break
 * (paragraphs - 1), in order; an error when a break could not be placed on a real silence.
 */
export function paragraphCutsFromWords(
  words: AlignedWord[],
  paragraphCount: number,
  silences: Array<{ start: number; end: number }>
): { cuts: Array<{ start: number; end: number }> } | { error: string } {
  if (paragraphCount <= 1) return { cuts: [] };
  const breaks: number[] = [];
  for (let i = 0; i < words.length - 1; i++) if (Number(words[i][3]) === 3) breaks.push(i);
  if (breaks.length !== paragraphCount - 1) {
    return { error: `el alineador marcó ${breaks.length} finales de párrafo y se esperaban ${paragraphCount - 1}` };
  }
  const cuts: Array<{ start: number; end: number }> = [];
  let floor = 0;
  for (const i of breaks) {
    const lastEnd = Number(words[i][2]);
    const nextStart = Number(words[i + 1][1]);
    if (!Number.isFinite(lastEnd) || !Number.isFinite(nextStart)) return { error: 'el alineador devolvió tiempos no válidos' };
    const lo = Math.min(lastEnd, nextStart);
    const hi = Math.max(lastEnd, nextStart);
    let best: { start: number; end: number } | null = null;
    let bestScore = -Infinity;
    for (const s of silences) {
      if (s.end - s.start < 0.18 || s.start < floor) continue;
      // How much of the gap between the two words the silence covers; a silence right beside it still counts
      const overlap = Math.min(s.end, hi) - Math.max(s.start, lo);
      const dist = overlap >= 0 ? 0 : -overlap;
      if (dist > 0.3) continue;
      const score = Math.max(0, overlap) + (s.end - s.start) * 0.5 - dist * 4;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (!best) return { error: `no hay silencio en el final de párrafo del segundo ${lo.toFixed(1)}` };
    cuts.push({ start: Number(best.start.toFixed(3)), end: Number(best.end.toFixed(3)) });
    floor = best.end;
  }
  return { cuts };
}

/** The take cut at those silences: one piece per paragraph (a breath of the silence is kept at each side) */
export function slicePcm16AtCuts(pcm: Uint8Array, sampleRate: number, cuts: Array<{ start: number; end: number }>): Uint8Array[] {
  const total = (pcm.byteLength & ~1) >> 1;
  const pieces: Uint8Array[] = [];
  let from = 0;
  for (const c of cuts) {
    const pad = Math.min(0.04, (c.end - c.start) / 2);
    const to = Math.max(from + 1, Math.min(total, Math.round((c.start + pad) * sampleRate)));
    pieces.push(pcm.subarray(from * 2, to * 2));
    from = Math.max(to, Math.min(total, Math.round((c.end - pad) * sampleRate)));
  }
  pieces.push(pcm.subarray(from * 2, total * 2));
  return pieces;
}

// -- More air between sentences (English narration, 12/14/2026) ----------------------------------------------------
// English says in fewer syllables what the other languages need 10–30 % more time for, so every dubbed sentence
// (Etapa 11, YouTube's auto-dubbing) is placed on a tighter clock than with a Spanish original. Asking Gemini for a
// slower pace barely works (measured: ~4 %, and not every time), so a silence is added where the narrator already
// pauses at the end of each sentence inside a paragraph: the voice itself is untouched.

/** Extra silence after each sentence of an English narration (the pauses between paragraphs are the script's own) */
export const ENGLISH_SENTENCE_GAP_SEC = 0.5;

/**
 * Where the extra silence goes in one paragraph's audio: the middle of the silence each sentence end (aligner flag 2)
 * falls on. A sentence end with no real silence beside it (an abbreviation such as "U.S.") gets nothing.
 */
export function sentenceGapPointsFromWords(words: AlignedWord[], silences: Array<{ start: number; end: number }>): number[] {
  const points: number[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    if (Number(words[i][3]) !== 2) continue;
    const lastEnd = Number(words[i][2]);
    const nextStart = Number(words[i + 1][1]);
    if (!Number.isFinite(lastEnd) || !Number.isFinite(nextStart)) continue;
    const lo = Math.min(lastEnd, nextStart);
    const hi = Math.max(lastEnd, nextStart);
    let best: { start: number; end: number } | null = null;
    let bestScore = -Infinity;
    for (const s of silences) {
      if (s.end - s.start < 0.15) continue;
      const overlap = Math.min(s.end, hi) - Math.max(s.start, lo);
      const dist = overlap >= 0 ? 0 : -overlap;
      if (dist > 0.25) continue;
      const score = Math.max(0, overlap) + (s.end - s.start) * 0.5 - dist * 4;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (!best) continue;
    const at = Number(((best.start + best.end) / 2).toFixed(3));
    if (points.length === 0 || at - points[points.length - 1] > 0.5) points.push(at);
  }
  return points;
}

/** 16-bit mono PCM with `gapSec` of silence inserted at each point (seconds, in order) */
export function insertSilencePcm16(pcm: Uint8Array, sampleRate: number, points: number[], gapSec: number): Uint8Array {
  const total = (pcm.byteLength & ~1) >> 1;
  const gapSamples = Math.max(0, Math.round(gapSec * sampleRate));
  const at = points
    .map((p) => Math.round(p * sampleRate))
    .filter((s) => s > 0 && s < total)
    .sort((a, b) => a - b);
  if (at.length === 0 || gapSamples === 0) return pcm;
  const out = new Uint8Array((total + at.length * gapSamples) * 2);
  let from = 0;
  let to = 0;
  for (const s of at) {
    out.set(pcm.subarray(from * 2, s * 2), to * 2);
    to += s - from + gapSamples;
    from = s;
  }
  out.set(pcm.subarray(from * 2, total * 2), to * 2);
  return out;
}
