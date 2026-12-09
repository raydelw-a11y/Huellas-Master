/**
 * Viral clips always last more than one minute (TikTok only pays from one minute; user rule, 12/09/2026).
 * Gemini is asked for 62 s or more, but the clip that is finally played is shorter: its long pauses are
 * taken out, the documentary's clip speed (×1.2, ×1.25…) plays it faster, and in the other language its pieces
 * move onto that track's sentences. This measures the clip as it is really played and, when it is short, adds
 * whole sentences of the documentary after it (or before it) until it passes the minimum.
 */
import { computeViralClipCuts, normalizeViralSegments, type ViralCutWord } from './viralClipCuts';
import { adaptViralClipTimesToLang } from './viralLang';

/** What a clip is lengthened to */
export const VIRAL_CLIP_MIN_SEC = 62;
/** Under this a clip is too short ("more than one minute", with a little margin) and is lengthened */
export const VIRAL_CLIP_SHORT_SEC = 61;

export interface ViralMinSentence {
  start: number;
  end: number;
  text: string;
  words?: ViralCutWord[];
}

export interface ViralClipTimes {
  startSec: number;
  endSec: number;
  segments?: Array<{ startSec: number; endSec: number }>;
}

/** The words of the sentences inside [st, en]; null when a sentence has no word times (nothing is tightened then) */
function wordsIn(sentences: ViralMinSentence[], st: number, en: number): ViralCutWord[] | null {
  const out: ViralCutWord[] = [];
  for (const s of sentences) {
    if (!(s.end > st && s.start < en)) continue;
    if (!Array.isArray(s.words) || s.words.length === 0) return null;
    for (const w of s.words) if (w.end > st && w.start < en) out.push(w);
  }
  return out;
}

/** Seconds the clip lasts when played: in the documentary's language, or on another language's track */
export function viralClipPlayedSec(
  times: ViralClipTimes,
  docSentences: ViralMinSentence[],
  speed = 1,
  otherLang: ViralMinSentence[] | null = null
): number {
  let t: ViralClipTimes = times;
  let sents = docSentences;
  if (otherLang && otherLang.length > 0) {
    t = adaptViralClipTimesToLang(times, otherLang) as ViralClipTimes;
    sents = otherLang;
  }
  const ws = wordsIn(sents, t.startSec, t.endSec);
  const cuts = computeViralClipCuts({
    startSec: t.startSec,
    endSec: t.endSec,
    segments: t.segments,
    words: ws || [],
    tightenPauses: Boolean(ws && ws.length > 0),
  });
  const total = cuts.parts.reduce((acc, p) => acc + p.dur, 0);
  return total / (Number(speed) > 0 ? Number(speed) : 1);
}

/**
 * The clip lengthened with whole sentences until it lasts VIRAL_CLIP_MIN_SEC in the language it is published in
 * (`playedOn`: that language's track when it is not the documentary's; null when it already does). Only that
 * language counts: an English track is much shorter than the Spanish voice it replaces. The sentences come after its last piece; a forbidden line there (the channel call, the
 * farewell) or the end of the documentary sends it to the sentences before its first piece. `reached` false:
 * no more sentences could be added and it is still short.
 */
export function lengthenViralClipToMin(
  times: ViralClipTimes,
  opts: {
    docSentences: ViralMinSentence[];
    playedOn?: ViralMinSentence[] | null;
    speed?: number;
    isForbidden?: (text: string) => boolean;
    minSec?: number;
  }
): { times: ViralClipTimes; playedSec: number; reached: boolean } | null {
  const minSec = opts.minSec ?? VIRAL_CLIP_MIN_SEC;
  const speed = opts.speed ?? 1;
  const sentences = (opts.docSentences || [])
    .filter((s) => s && Number(s.end) > Number(s.start))
    .slice()
    .sort((a, b) => a.start - b.start);
  if (sentences.length === 0) return null;
  const forbidden = opts.isForbidden || (() => false);
  const measure = (t: ViralClipTimes) => viralClipPlayedSec(t, sentences, speed, opts.playedOn || null);
  if (measure(times) >= VIRAL_CLIP_SHORT_SEC) return null;
  const pieces = normalizeViralSegments(times).map((p) => ({ startSec: p.startSec, endSec: p.endSec }));
  if (pieces.length === 0) return null;
  const pack = (): ViralClipTimes => ({
    startSec: Number(pieces[0].startSec.toFixed(2)),
    endSec: Number(pieces[pieces.length - 1].endSec.toFixed(2)),
    segments: pieces.length > 1 ? pieces.map((p) => ({ startSec: Number(p.startSec.toFixed(2)), endSec: Number(p.endSec.toFixed(2)) })) : undefined,
  });
  let forwardOpen = true;
  let played = 0;
  for (let guard = 0; guard < 40; guard++) {
    const last = pieces[pieces.length - 1];
    const first = pieces[0];
    let grew = false;
    if (forwardOpen) {
      const k = sentences.findIndex((s) => s.start >= last.endSec - 0.3 && s.end > last.endSec + 0.3);
      if (k >= 0 && !forbidden(sentences[k].text)) {
        const s = sentences[k];
        const after = sentences[k + 1];
        // The same air around the voice as Gemini's pieces get, never reaching the next line
        last.endSec = after ? Math.max(s.end, Math.min(s.end + 0.45, after.start - 0.1)) : s.end + 0.45;
        grew = true;
      } else forwardOpen = false;
    }
    if (!grew) {
      let k = -1;
      for (let i = sentences.length - 1; i >= 0; i--) {
        if (sentences[i].end <= first.startSec + 0.3 && sentences[i].start < first.startSec - 0.3) {
          k = i;
          break;
        }
      }
      if (k < 0 || forbidden(sentences[k].text)) break;
      const s = sentences[k];
      const before = sentences[k - 1];
      first.startSec = Math.max(0, before ? Math.max(before.end + 0.05, s.start - 0.15) : s.start - 0.15);
      grew = true;
    }
    played = measure(pack());
    if (played >= minSec) return { times: pack(), playedSec: played, reached: true };
  }
  const t = pack();
  if (t.startSec === times.startSec && t.endSec === times.endSec) return null;
  return { times: t, playedSec: played || measure(t), reached: false };
}
