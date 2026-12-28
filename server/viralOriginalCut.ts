import { TRAILER_FPS, type TrailerSegment, type TrailerTimeline } from './viralTrailer';

/**
 * The cut of a viral clip made with new material (12/28/2026): its voice sentence by sentence, each one over its own
 * scenes. The title, the captions, the notice and the cover are put afterwards by the export every viral clip goes
 * through, on the finished vertical video.
 */
export interface ViralOriginalCut {
  timeline: TrailerTimeline;
  /** Where each sentence starts */
  voice: Array<{ line: number; startSec: number; durSec: number }>;
}

/** The voice comes in at once (the hook), breathes between sentences, and leaves the last question a moment. */
const LEAD_SEC = 0.1;
const GAP_SEC = 0.3;
const TAIL_SEC = 1.2;
/** What the breaths may grow to reach the minimum length */
const EXTRA_GAP_SEC = 0.45;
const EXTRA_TAIL_SEC = 1.3;

export function planViralOriginal(lines: Array<{ clips: number[]; durSec: number }>, minTotalSec: number): ViralOriginalCut {
  if (!lines.length || !lines[0].clips.length) throw new Error('La primera frase no tiene escena.');
  const frames = (sec: number) => Math.round(sec * TRAILER_FPS);
  const natural = LEAD_SEC + lines.reduce((sum, l) => sum + l.durSec, 0) + GAP_SEC * (lines.length - 1) + TAIL_SEC;
  const short = Math.max(0, minTotalSec - natural);
  const extraTail = Math.min(EXTRA_TAIL_SEC, short / 3);
  const extraGap = lines.length > 1 ? Math.min(EXTRA_GAP_SEC, (short - extraTail) / (lines.length - 1)) : 0;
  const segments: Array<Extract<TrailerSegment, { type: 'shot' }>> = [];
  const voice: ViralOriginalCut['voice'] = [];
  let at = 0;
  lines.forEach((l, i) => {
    const last = i === lines.length - 1;
    const lead = i === 0 ? LEAD_SEC : 0;
    voice.push({ line: i, startSec: Number((at / TRAILER_FPS + lead).toFixed(4)), durSec: l.durSec });
    const slot = Math.ceil((lead + l.durSec + (last ? TAIL_SEC + extraTail : GAP_SEC + extraGap)) * TRAILER_FPS - 1e-6);
    // (a sentence without a scene of its own goes on over the one before)
    if (!l.clips.length) {
      const before = segments[segments.length - 1];
      before.durSec = (frames(before.durSec) + slot) / TRAILER_FPS;
    }
    l.clips.forEach((clip, k) => {
      const from = Math.round((slot * k) / l.clips.length);
      const to = Math.round((slot * (k + 1)) / l.clips.length);
      segments.push({ type: 'shot', clip, startSec: (at + from) / TRAILER_FPS, durSec: (to - from) / TRAILER_FPS, role: 'body', zoom: 1 });
    });
    at += slot;
  });
  const totalSec = at / TRAILER_FPS;
  return {
    voice,
    timeline: {
      bpm: 100,
      beatSec: 0.6,
      totalSec,
      segments,
      voice,
      sfx: [],
      sections: [{ startSec: 0, endSec: totalSec, level: 3 }],
      endCard: { startSec: totalSec, durSec: 0, titleAtSec: totalSec, noticeAtSec: totalSec },
      look: 'plain',
    },
  };
}
