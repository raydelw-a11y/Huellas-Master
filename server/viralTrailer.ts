import type { TrailerMusicDrop, TrailerScoreSection, TrailerSfxEvent } from './trailerSound';
import { STANDARD_PEAK_LIMITER_LINEAR } from './standardVolume';
import { VERTICAL_SAFE_ZONES } from './verticalSafeZones';
import {
  buildArchiveCreditAss,
  buildArchivePhotoMotionFilter,
  matchMountedArchiveAgainstHistorian,
  type ArchiveMotionPreset,
  type HistorianApprovalRecord,
  type VerticalArchiveDisclosure,
  type VerticalArchiveItem,
} from './verticalArchive';
import {
  TRAILER_CARD_FADE_OUT_MS,
  trailerCardLeagueSize,
  trailerCardMotion,
  trailerFontSizeFor,
  type TrailerTextLook,
} from '../src/utils/trailerLook';
import { applyViralTitleCaseToLine, viralHexToAss } from '../src/utils/viralStyle';
import { buildViralTitleWordFilters, type ViralTitleWordsArt } from './viralTitleArt';
import type { ViralTitleAnim } from '../src/utils/viralStyle';
import {
  finerTrailerPrecision,
  formatTrailerTime,
  parseTrailerTime,
  TRAILER_COUNTER_BACK,
  trailerTimeFromIndex,
  trailerTimeIndex,
  trailerTimeKey,
  trailerTimeLabels,
  trailerTimePoint,
  trailerTimesAreYears,
  type TrailerTimePoint,
} from '../src/utils/trailerTime';

// Trailer of a documentary for Viral Clips: its own narration over fast cuts of the documentary's best scenes,
// black cards between blocks, a burst of very short shots, a question and an end card with the title.
// This file is the plan (what is on screen and what sounds at every second) and the ffmpeg graph that builds
// it; the voice, the files and the job live in server.ts.

export interface TrailerRecipeLine {
  /** What the voice says */
  text: string;
  /** The same sentence as it is written on screen when it differs (figures as numerals: "3.439 hombres") */
  display?: string;
  /** Scenes of the documentary shown under this line, the strongest first */
  clips: number[];
  /**
   * «Línea del tiempo» only: the year shown big when this line comes in ("1521"; "-480" before Christ).
   * The dates and the climax have one; the question has "HOY" (or the epilogue's year when the documentary does not reach the present); the closing line none.
   */
  year?: string;
  /** «Línea del tiempo»: where the date comes from when the documentary's narration does not name it (12/28/2026) */
  dateSource?: string;
  /** The date that was checked against its source: another date written here has to be checked again */
  dateOk?: string;
  /** The same line in English (12/09/2026: every trailer can be made in either language) */
  en?: { text: string; display?: string };
}

/**
 * The two kinds of trailer. 'epic': cards, burst, question and end card (the first one made). 'timeline': the
 * story told by its dates, a counter that runs to the key year and freezes there, the climax and «HOY».
 * Documentaries take turns, so two in a row never get the same one.
 */
export type TrailerTemplate = 'epic' | 'timeline' | 'pov' | 'mystery';

/**
 * «Tú estás ahí» (Tráiler 3, 12/18/2026): the person whose eyes the camera is, and the trailer's own first-person
 * shots. The lines' `clips` and `hero` name these shots by their number, not the documentary's scenes.
 */
export interface TrailerPov {
  /** Who the viewer is, in Spanish, as a card would say it ("Pescador de Anjer, 34 años") */
  person: string;
  personEn?: string;
  /** English: how the person looks from their own eyes (hands, skin, sleeves, clothes, what they carry) */
  sheet: string;
  /** English: the reference picture of their hands and clothes */
  refPrompt: string;
  /** Place and year where the viewer wakes up */
  place?: string;
  year?: string;
  shots: Array<{
    n: number;
    /** English: the opening frame, seen through the person's eyes */
    image: string;
    /** English: what happens during the shot (camera = their eyes) */
    motion: string;
  }>;
}

/** One scene made for the trailer itself (12/28/2026: a trailer no longer uses the documentary's) */
export interface TrailerOwnShot {
  n: number;
  /** English: its opening frame */
  image: string;
  /** English: what happens during the shot and how the camera moves */
  motion: string;
  /** Somebody is seen in it, even far away */
  hasPeople: boolean;
  /** Optional opt-in for keeping this scene's own base audio in `original/render` (default false = muted). */
  keepAudio?: boolean;
  /** Optional base audio gain in `(0, 0.35]` when `keepAudio` is true (default 0.18). */
  natGain?: number;
  /** Its picture or its movement was changed then (ms): a file older than that is another scene */
  editedAt?: number;
}

export interface TrailerRecipe {
  /** Which kind of trailer this script is for (none: 'epic', the scripts made before there were two) */
  template?: TrailerTemplate;
  /** «Tú estás ahí» only: the person and the trailer's own shots */
  pov?: TrailerPov;
  /**
   * The trailer's own scenes, numbered from 1: `clips`, `rush`, `burst` and `hero` name them. A script without them is
   * from before 12/28/2026 and names the documentary's scenes (server/shortOriginals.ts)
   */
  shots?: TrailerOwnShot[];
  /** Folder of those scenes inside 07_Viral_Clips */
  shotsFolder?: string;
  /** When Gemini wrote it, or its scenes (ms). For good: a recipe that has it never goes back to the documentary's scenes */
  originalAt?: number;
  /** Verified real archive images (2 required per vertical video unless Historian disclosure is recorded) */
  archiveImages?: VerticalArchiveItem[];
  /** Explicit Historian-confirmed disclosure when fewer than 2 real archive images exist for this topic/era */
  archiveDisclosure?: VerticalArchiveDisclosure;
  /** A song older than this is another script's (none: `originalAt`) */
  songSince?: number;
  /** «Línea del tiempo» only: scenes of the run of years before the climax, in story order */
  rush?: number[];
  /** Title of the end card */
  title: string;
  /**
   * Narration, in order. The last line is the closing one (spoken over the end card) and the one before it is
   * the question the trailer leaves open; the rest are the body.
   */
  lines: TrailerRecipeLine[];
  /** Black cards: `afterLine` is the number (1 = first) of the body line each one follows */
  cards: Array<{ afterLine: number; text: string; textEn?: string }>;
  /** The end card's title in English */
  titleEn?: string;
  /** The publication texts in English */
  textsEn?: { socialCaption?: string; hashtags?: string; pinnedComment?: string };
  /** Scenes of the fast run before the question (no voice) */
  burst: number[];
  /** Scene of the end card (first one that exists) */
  hero: number[];
  bpm?: number;
  /** Line under the title on the end card */
  notice?: string;
  /** Prompt for the trailer's own music track (kept with the recipe) */
  musicPrompt?: string;
  /** Publication texts, as every viral clip has them: description, its 3 hashtags and the comment to pin */
  socialCaption?: string;
  hashtags?: string;
  pinnedComment?: string;
}

export interface TrailerWord {
  word: string;
  start: number;
  end: number;
}

export interface TrailerVoiceLine {
  durSec: number;
  /** Times from the start of the line's own audio */
  words: TrailerWord[];
}

export type TrailerSegment =
  | {
      type: 'shot';
      clip: number;
      startSec: number;
      durSec: number;
      role: 'body' | 'burst' | 'question' | 'end';
      zoom: number;
    }
  | { type: 'black'; startSec: number; durSec: number; text: string };

/** A year on screen in a «Línea del tiempo» trailer */
export interface TrailerYearMark {
  /** What is written ("1521", "480 A. C.", "HOY"; with days or times, «14 ABR», «23:40») */
  text: string;
  /**
   * The same in English («APR 14», «11:40 PM»), only for dates with months, days or times (12/23/2026): a plain
   * year is turned into English at the montage, as it always was
   */
  textEn?: string;
  startSec: number;
  endSec: number;
  /** Big in the middle until this second, then it shrinks into the corner and stays there (none: big throughout) */
  cornerAtSec?: number;
  /** 'mark': a date's year · 'step': one value of the running counter (cut hard) · 'freeze': the year it stops on */
  kind: 'mark' | 'step' | 'freeze';
}

export interface TrailerTimeline {
  bpm: number;
  beatSec: number;
  totalSec: number;
  segments: TrailerSegment[];
  /** Where each narration line starts */
  voice: Array<{ line: number; startSec: number; durSec: number }>;
  sfx: TrailerSfxEvent[];
  sections: TrailerScoreSection[];
  endCard: { startSec: number; durSec: number; titleAtSec: number; noticeAtSec: number };
  template?: TrailerTemplate;
  /** «Línea del tiempo»: the years on screen */
  years?: TrailerYearMark[];
  /** «Línea del tiempo»: the second the climax hits (the boom after the frozen counter) */
  climaxSec?: number;
  /** Stretches of total silence (no effect, no score, not even a reverb tail): the frozen counter */
  silences?: Array<{ startSec: number; endSec: number }>;
  /** «El misterio»: darker, less saturated pictures · 'plain': the scenes as they are (viral clips) */
  look?: 'dark' | 'plain';
  /** «Tú estás ahí»: the music comes in slowly from silence (seconds when it is at its full level) */
  musicFadeInSec?: number;
  /** Seconds the shots were lengthened so the trailer reaches its minimum length */
  stretchedSec?: number;
}

export const TRAILER_FPS = 30;

/** The beat as a whole, even number of frames (so half a beat is whole frames too). */
export function trailerBeatSec(bpm?: number): number {
  const b = Math.max(84, Math.min(126, Number(bpm) || 100));
  const frames = Math.round((TRAILER_FPS * 60) / b / 2) * 2;
  return frames / TRAILER_FPS;
}

const uniqueClips = (list: number[] | undefined, used: Set<number>): number[] => {
  const out: number[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const n = Number(raw);
    if (!Number.isFinite(n) || used.has(n) || out.includes(n)) continue;
    out.push(n);
  }
  return out;
};

/**
 * Lays the epic trailer out on its beat grid. Every cut falls on a beat (or half a beat in the burst), so the
 * score, the impacts and the picture move together. With `minTotalSec`, a trailer that would come out shorter
 * gets longer shots in its body (one beat more per block, in turn, the hook last); the voice never changes.
 */
export function planTrailerTimeline(recipe: TrailerRecipe, voice: TrailerVoiceLine[], opts: { minTotalSec?: number } = {}): TrailerTimeline {
  const first = planEpicTrailer(recipe, voice, []);
  const min = Number(opts.minTotalSec) || 0;
  if (!(min > 0) || first.totalSec >= min - 1e-6) return first;
  const nBody = recipe.lines.length - 2;
  const deficit = Math.ceil((min - first.totalSec) / first.beatSec - 1e-6);
  const extra: number[] = new Array(nBody).fill(0);
  const order = nBody > 1 ? [...Array.from({ length: nBody - 1 }, (_, k) => k + 1), 0] : [0];
  for (let k = 0; k < deficit; k++) extra[order[k % order.length]]++;
  const longer = planEpicTrailer(recipe, voice, extra);
  return { ...longer, stretchedSec: Number((longer.totalSec - first.totalSec).toFixed(3)) };
}

function planEpicTrailer(recipe: TrailerRecipe, voice: TrailerVoiceLine[], extraBeats: number[]): TrailerTimeline {
  const beat = trailerBeatSec(recipe.bpm);
  const bpm = 60 / beat;
  const lines = recipe.lines;
  if (lines.length < 4) throw new Error('El tráiler necesita al menos cuatro líneas de narración.');
  if (voice.length !== lines.length) throw new Error('Falta la voz de alguna línea del tráiler.');
  const closing = lines.length - 1;
  const question = lines.length - 2;
  const nBody = question;
  const segments: TrailerSegment[] = [];
  const voiceAt: TrailerTimeline['voice'] = [];
  const sfx: TrailerSfxEvent[] = [];
  const sections: TrailerScoreSection[] = [];
  const used = new Set<number>();
  // The end card's scene is kept for the end card
  const hero = uniqueClips(recipe.hero, used)[0];
  if (hero !== undefined) used.add(hero);
  let t = 0;
  let afterBlack = false;
  let cutSide = 1;
  // Cuts inside a block since the last one that had a sound: only one cut in three gets a soft whoosh,
  // so the picture can change fast without the sound hammering every change
  let quietCuts = 0;

  const pushShots = (clips: number[], beatsList: number[], role: 'body' | 'burst' | 'question', zoomOf?: (k: number) => number) => {
    clips.forEach((clip, k) => {
      const durSec = beatsList[k] * beat;
      segments.push({ type: 'shot', clip, startSec: t, durSec, role, zoom: zoomOf ? zoomOf(k) : 1 });
      used.add(clip);
      t = Number((t + durSec).toFixed(6));
    });
  };
  const spread = (beats: number, n: number): number[] => {
    const base = Math.floor(beats / n);
    const extra = beats - base * n;
    return Array.from({ length: n }, (_, k) => base + (k < extra ? 1 : 0));
  };

  for (let i = 0; i < nBody; i++) {
    const blockStart = t;
    const lead = i === 0 ? 0.5 : 0.25;
    const beats = Math.max(4, Math.ceil((lead + voice[i].durSec + 0.3) / beat - 1e-6)) + Math.max(0, Math.round(extraBeats[i] || 0));
    const p = nBody > 1 ? i / (nBody - 1) : 0;
    const per = p < 0.3 ? 4 : p < 0.7 ? 3 : 2;
    const clips = uniqueClips(lines[i].clips, used);
    if (clips.length === 0) throw new Error(`La línea ${i + 1} del tráiler no tiene escenas disponibles.`);
    const n = Math.max(1, Math.min(clips.length, Math.round(beats / per)));
    const beatsList = spread(beats, n);
    // Impacts and air on the cuts
    let cutT = blockStart;
    for (let k = 0; k < n; k++) {
      if (k === 0) {
        if (i === 0) {
          // The opening: one soft boom, nothing metallic
          sfx.push({ kind: 'boom', t: 0, gain: 0.6 });
        } else {
          // A new sentence, or the picture back after a card: one whoosh, never a blow
          sfx.push({ kind: 'whoosh', t: cutT, gain: 0.5, pan: cutSide });
          cutSide = -cutSide;
        }
        quietCuts = 0;
      } else if (++quietCuts >= 3) {
        sfx.push({ kind: 'whoosh', t: cutT, gain: 0.38, pan: cutSide });
        cutSide = -cutSide;
        quietCuts = 0;
      }
      cutT += beatsList[k] * beat;
    }
    pushShots(clips.slice(0, n), beatsList, 'body');
    voiceAt.push({ line: i, startSec: blockStart + lead, durSec: voice[i].durSec });
    sections.push({ startSec: blockStart, endSec: t, level: i === 0 ? 1 : p < 0.3 ? 2 : p < 0.7 ? 3 : 4 });
    afterBlack = false;
    const card = (recipe.cards || []).find((c) => Number(c.afterLine) === i + 1 && String(c.text || '').trim());
    if (card) {
      const riserDur = Math.min(t - blockStart - 0.2, 3 * beat);
      if (riserDur > 0.6) sfx.push({ kind: 'riser', t: t - riserDur, dur: riserDur, gain: 0.8 });
      sfx.push({ kind: 'boom', t, gain: 1 });
      segments.push({ type: 'black', startSec: t, durSec: 2 * beat, text: String(card.text).trim().toLocaleUpperCase('es-ES') });
      sections.push({ startSec: t, endSec: t + 2 * beat, level: 1 });
      t = Number((t + 2 * beat).toFixed(6));
      afterBlack = true;
    }
  }

  // The burst (the climax): very short shots, faster in its second half, each one coming in with its own boom
  const burst = uniqueClips(recipe.burst, used);
  if (burst.length >= 4) {
    const burstStart = t;
    const nLong = Math.max(1, Math.min(4, Math.floor(burst.length / 3)));
    const beatsList = burst.map((_, k) => (k < nLong ? 1 : 0.5));
    let cutT = burstStart;
    burst.forEach((_, k) => {
      sfx.push({ kind: 'boom', t: cutT, gain: 0.5 + 0.5 * (k / Math.max(1, burst.length - 1)) });
      cutT += beatsList[k] * beat;
    });
    pushShots(burst, beatsList, 'burst', (k) => (k % 2 === 1 ? 1.12 : 1));
    sfx.push({ kind: 'riser', t: burstStart, dur: t - burstStart, gain: 1 });
    sections.push({ startSec: burstStart, endSec: t, level: 5 });
    // Slam to black and silence
    sfx.push({ kind: 'boom', t, gain: 1.12 }, { kind: 'subdrop', t: t + 0.04, dur: 1.6, gain: 0.75 });
    // The silence after the burst: two beats and half a second more, so the question lands on a held breath
    const hush = Number((2 * beat + 15 / TRAILER_FPS).toFixed(6));
    segments.push({ type: 'black', startSec: t, durSec: hush, text: '' });
    sections.push({ startSec: t, endSec: t + hush, level: 0 });
    t = Number((t + hush).toFixed(6));
  }

  // The question, over slow shots and an almost bare score
  {
    const blockStart = t;
    // The picture comes back from the black, the boom lands and the question's first word starts, all three at
    // the same instant (12/12/2026; until then the voice and the boom came 0.3 s after the picture). Under the
    // voice the effects give way (sidechain), so the boom is as strong as the slam to black: at 0.45 it was
    // barely heard. With no burst (and so no black) before it, the question keeps a breath after the last line
    const lead = burst.length >= 4 ? 0 : 0.3;
    // A boom is mostly sub, which a phone speaker barely plays and the voice covers: a drum hit (its skin and
    // click are in the mids) makes it heard there too
    // `accent`: kept whole under the voice (the effects give way to it, and this one landed on a word unheard)
    sfx.push({ kind: 'boom', t: blockStart + lead, gain: 1.12, accent: true }, { kind: 'hit', t: blockStart + lead, gain: 0.7, accent: true });
    const beats = Math.max(6, Math.ceil((lead + voice[question].durSec + 0.5) / beat - 1e-6));
    const clips = uniqueClips(lines[question].clips, used);
    if (clips.length === 0) throw new Error('La pregunta del tráiler no tiene escenas disponibles.');
    const n = Math.max(1, Math.min(clips.length, Math.round(beats / 5.5)));
    pushShots(clips.slice(0, n), spread(beats, n), 'question');
    voiceAt.push({ line: question, startSec: blockStart + lead, durSec: voice[question].durSec });
    sections.push({ startSec: blockStart, endSec: t, level: 1 });
    const riserDur = Math.min(t - blockStart - 0.2, 2 * beat);
    if (riserDur > 0.6) sfx.push({ kind: 'riser', t: t - riserDur, dur: riserDur, gain: 0.7 });
  }

  // End card: the title lands with the brass; the closing line waits for the brass to pass
  const endStart = t;
  const endLead = 1.6;
  const endBeats = Math.ceil((endLead + voice[closing].durSec + 1.6) / beat - 1e-6);
  const endDur = endBeats * beat;
  if (hero === undefined) throw new Error('El tráiler no tiene escena para la pantalla final.');
  segments.push({ type: 'shot', clip: hero, startSec: endStart, durSec: endDur, role: 'end', zoom: 1 });
  voiceAt.push({ line: closing, startSec: endStart + endLead, durSec: voice[closing].durSec });
  sfx.push(
    { kind: 'braam', t: endStart, dur: 2.4, gain: 1 },
    { kind: 'boom', t: endStart, gain: 0.8 },
    { kind: 'boom', t: Math.min(endStart + endDur - 1.3, endStart + endLead + voice[closing].durSec + 0.15), gain: 1 }
  );
  sections.push({ startSec: endStart, endSec: endStart + endDur, level: 1 });
  t = Number((endStart + endDur).toFixed(6));

  return {
    bpm,
    beatSec: beat,
    totalSec: t,
    segments,
    voice: voiceAt,
    sfx,
    sections,
    endCard: { startSec: endStart, durSec: endDur, titleAtSec: endStart + 0.1, noticeAtSec: endStart + endLead },
    template: 'epic',
  };
}

// ---------------------------------------------------------------------------------------------------
// «El misterio» (Tráiler 4, 12/18/2026)
// A teaser that never answers: the enigma over slow, dark shots; then four or five clues, each with its black card
// and two or three slow shots, under a low drone with a heartbeat that grows; one second of total silence; the
// question, landing with a boom; and the end card («La respuesta, en el documental completo»).
// ---------------------------------------------------------------------------------------------------
export function planMysteryTrailer(recipe: TrailerRecipe, voice: TrailerVoiceLine[], opts: { minTotalSec?: number } = {}): TrailerTimeline {
  const first = planMystery(recipe, voice, []);
  const min = Number(opts.minTotalSec) || 0;
  if (!(min > 0) || first.totalSec >= min - 1e-6) return first;
  const nBody = recipe.lines.length - 2;
  const deficit = Math.ceil((min - first.totalSec) / first.beatSec - 1e-6);
  const extra: number[] = new Array(nBody).fill(0);
  for (let k = 0; k < deficit; k++) extra[k % nBody]++;
  const longer = planMystery(recipe, voice, extra);
  return { ...longer, stretchedSec: Number((longer.totalSec - first.totalSec).toFixed(3)) };
}

function planMystery(recipe: TrailerRecipe, voice: TrailerVoiceLine[], extraBeats: number[]): TrailerTimeline {
  // Slower than the other trailers: 84 BPM
  const beat = trailerBeatSec(Math.min(88, Number(recipe.bpm) || 84));
  const bpm = 60 / beat;
  const lines = recipe.lines;
  if (lines.length < 5) throw new Error('El tráiler «El misterio» necesita el enigma, al menos dos pistas, la pregunta y el cierre.');
  if (voice.length !== lines.length) throw new Error('Falta la voz de alguna línea del tráiler.');
  const closing = lines.length - 1;
  const question = lines.length - 2;
  const nBody = question;
  const segments: TrailerSegment[] = [];
  const voiceAt: TrailerTimeline['voice'] = [];
  const sfx: TrailerSfxEvent[] = [];
  const sections: TrailerScoreSection[] = [];
  const silences: Array<{ startSec: number; endSec: number }> = [];
  const used = new Set<number>();
  const hero = uniqueClips(recipe.hero, used)[0];
  if (hero !== undefined) used.add(hero);
  let t = 0;
  const spread = (beats: number, n: number): number[] => {
    const base = Math.floor(beats / n);
    const extra = beats - base * n;
    return Array.from({ length: n }, (_, k) => base + (k < extra ? 1 : 0));
  };
  // The opening: no boom, only the floor falling away under the first picture
  sfx.push({ kind: 'subdrop', t: 0.05, dur: 2.2, gain: 0.55 });
  let lastBlockStart = 0;
  for (let i = 0; i < nBody; i++) {
    // The black card that opens this clue (the enigma has none: a trailer never opens on a still picture)
    const card = i > 0 ? (recipe.cards || []).find((c) => Number(c.afterLine) === i && String(c.text || '').trim()) : undefined;
    if (card) {
      const dur = 3 * beat;
      segments.push({ type: 'black', startSec: t, durSec: dur, text: String(card.text).trim().toLocaleUpperCase('es-ES') });
      sfx.push({ kind: 'toll', t, gain: 0.5 }, { kind: 'subdrop', t: t + 0.02, dur: 1.8, gain: 0.45 });
      sections.push({ startSec: t, endSec: t + dur, level: 1 });
      t = Number((t + dur).toFixed(6));
    }
    const blockStart = t;
    if (i === nBody - 1) lastBlockStart = blockStart;
    const lead = i === 0 ? 0.7 : 0.45;
    const beats = Math.max(i === 0 ? 9 : 7, Math.ceil((lead + voice[i].durSec + 0.9) / beat - 1e-6)) + Math.max(0, Math.round(extraBeats[i] || 0));
    const clips = uniqueClips(lines[i].clips, used);
    if (clips.length === 0) throw new Error(`La línea ${i + 1} del tráiler no tiene escenas disponibles.`);
    // Slow shots: about five beats each (three and a half seconds), never more than three per block
    const n = Math.max(1, Math.min(clips.length, 3, Math.floor(beats / 5)));
    const beatsList = spread(beats, n);
    clips.slice(0, n).forEach((clip, k) => {
      const durSec = beatsList[k] * beat;
      // a slight push in, alternating, so the picture creeps
      segments.push({ type: 'shot', clip, startSec: t, durSec, role: 'body', zoom: k % 2 === 0 ? 1.06 : 1.1 });
      used.add(clip);
      t = Number((t + durSec).toFixed(6));
    });
    voiceAt.push({ line: i, startSec: blockStart + lead, durSec: voice[i].durSec });
    sections.push({ startSec: blockStart, endSec: t, level: i < nBody / 2 ? 1 : 2 });
  }
  // Heartbeat (12/20/2026): starts at 0:00 (every two beats, then every beat in the last clue) and rises smoothly
  // in dB beat by beat until reaching its peak right before the silent black screen
  {
    const silenceStart = t;
    const lastBeat = Math.round(lastBlockStart / beat);
    const pulseTimes: number[] = [];
    for (let b = 0; b < lastBeat; b += 2) {
      const pt = b * beat;
      if (pt < silenceStart - 0.2) pulseTimes.push(pt);
    }
    for (let b = lastBeat; b * beat < silenceStart - 0.2; b += 1) {
      pulseTimes.push(b * beat);
    }
    const lastPulseT = pulseTimes.length ? pulseTimes[pulseTimes.length - 1] : 1;
    const gStart = 0.34;
    const gEnd = 1.05;
    for (const pt of pulseTimes) {
      const u = lastPulseT > 0 ? Math.max(0, Math.min(1, pt / lastPulseT)) : 1;
      const g = Number((gStart * Math.pow(gEnd / gStart, u)).toFixed(4));
      sfx.push({ kind: 'pulse', t: Number(pt.toFixed(6)), gain: g, accent: true });
    }
  }
  // One second of total silence on black, then the question lands with a boom on its first word
  {
    const hush = Number((1.2).toFixed(6));
    segments.push({ type: 'black', startSec: t, durSec: hush, text: '' });
    sections.push({ startSec: t, endSec: t + hush, level: 0 });
    silences.push({ startSec: t + 0.03, endSec: t + hush });
    t = Number((t + hush).toFixed(6));
  }
  {
    const blockStart = t;
    sfx.push({ kind: 'boom', t: blockStart, gain: 1.05, accent: true }, { kind: 'hit', t: blockStart, gain: 0.6, accent: true });
    const beats = Math.max(7, Math.ceil((voice[question].durSec + 1.2) / beat - 1e-6));
    const clips = uniqueClips(lines[question].clips, used);
    if (clips.length === 0) throw new Error('La pregunta del tráiler no tiene escenas disponibles.');
    const n = Math.max(1, Math.min(clips.length, 2, Math.round(beats / 5)));
    const beatsList = spread(beats, n);
    clips.slice(0, n).forEach((clip, k) => {
      const durSec = beatsList[k] * beat;
      segments.push({ type: 'shot', clip, startSec: t, durSec, role: 'question', zoom: 1.08 });
      used.add(clip);
      t = Number((t + durSec).toFixed(6));
    });
    voiceAt.push({ line: question, startSec: blockStart, durSec: voice[question].durSec });
    sections.push({ startSec: blockStart, endSec: t, level: 1 });
  }
  // End card: the title, and «La respuesta, en el documental completo»
  const endStart = t;
  const endLead = 1.5;
  const endBeats = Math.ceil((endLead + voice[closing].durSec + 1.6) / beat - 1e-6);
  const endDur = endBeats * beat;
  if (hero === undefined) throw new Error('El tráiler no tiene escena para la pantalla final.');
  segments.push({ type: 'shot', clip: hero, startSec: endStart, durSec: endDur, role: 'end', zoom: 1 });
  voiceAt.push({ line: closing, startSec: endStart + endLead, durSec: voice[closing].durSec });
  sfx.push({ kind: 'braam', t: endStart, dur: 2.6, gain: 0.75 }, { kind: 'boom', t: Math.min(endStart + endDur - 1.3, endStart + endLead + voice[closing].durSec + 0.15), gain: 0.85 });
  sections.push({ startSec: endStart, endSec: endStart + endDur, level: 1 });
  t = Number((endStart + endDur).toFixed(6));
  return {
    bpm,
    beatSec: beat,
    totalSec: t,
    segments,
    voice: voiceAt,
    sfx,
    sections,
    endCard: { startSec: endStart, durSec: endDur, titleAtSec: endStart + 0.1, noticeAtSec: endStart + endLead },
    template: 'mystery',
    silences,
    look: 'dark',
  };
}

// ---------------------------------------------------------------------------------------------------
// «Tú estás ahí» (Tráiler 3, 12/18/2026)
// The viewer is someone of the documentary: first-person shots (made for this trailer), a voice that speaks to
// them in the present («Es 1883. Abres los ojos.»), the place's own sound loud, the music coming in slowly from
// silence, no booms until one at the end card. Each line has one shot (two when it does not fit in one).
// ---------------------------------------------------------------------------------------------------
export function planPovTrailer(
  recipe: TrailerRecipe,
  voice: TrailerVoiceLine[],
  opts: { minTotalSec?: number; maxShotSec?: number } = {}
): TrailerTimeline {
  const first = planPov(recipe, voice, [], opts.maxShotSec);
  const min = Number(opts.minTotalSec) || 0;
  if (!(min > 0) || first.totalSec >= min - 1e-6) return first;
  const nBody = recipe.lines.length - 2;
  const deficit = Math.ceil((min - first.totalSec) / first.beatSec - 1e-6);
  // Each line can only grow while its shots stay within what Vids or Gemini makes (its free beats); the end card too
  const room = povLineRoom(recipe, voice, opts.maxShotSec);
  const extra: number[] = new Array(nBody + 1).fill(0);
  for (let k = 0, i = 0, idle = 0; k < deficit && idle <= nBody; i = (i + 1) % (nBody + 1)) {
    if (extra[i] < room[i]) {
      extra[i]++;
      k++;
      idle = 0;
    } else idle++;
  }
  const longer = planPov(recipe, voice, extra, opts.maxShotSec);
  return { ...longer, stretchedSec: Number((longer.totalSec - first.totalSec).toFixed(3)) };
}

/** How many beats each line (and, last, the end card) of a «Tú estás ahí» trailer can still grow. */
function povLineRoom(recipe: TrailerRecipe, voice: TrailerVoiceLine[], maxShotSecIn?: number): number[] {
  const beat = trailerBeatSec(Math.min(96, Number(recipe.bpm) || 90));
  const maxBeats = Math.max(1, Math.floor(Math.max(4, Number(maxShotSecIn) || 14) / beat + 1e-6));
  const lines = recipe.lines;
  const nBody = lines.length - 2;
  const out: number[] = [];
  for (let i = 0; i < nBody; i++) {
    const clips = (lines[i].clips || []).filter((n) => Number(n) > 0).length;
    out.push(Math.max(0, clips * maxBeats - povBodyBeats(i, voice, beat)));
  }
  const closing = lines.length - 1;
  out.push(Math.max(0, maxBeats - Math.ceil((1.5 + (voice[closing]?.durSec || 0) + 1.6) / beat - 1e-6)));
  return out;
}
/** Beats a body line of a «Tú estás ahí» trailer takes before any stretching: its voice and the air around it. */
function povBodyBeats(i: number, voice: TrailerVoiceLine[], beat: number): number {
  const lead = i === 0 ? 1.6 : 0.55;
  return Math.max(i === 0 ? 8 : 6, Math.ceil((lead + (voice[i]?.durSec || 0) + 1.3) / beat - 1e-6));
}

function planPov(recipe: TrailerRecipe, voice: TrailerVoiceLine[], extraBeats: number[], maxShotSecIn?: number): TrailerTimeline {
  const beat = trailerBeatSec(Math.min(96, Number(recipe.bpm) || 90));
  const bpm = 60 / beat;
  const lines = recipe.lines;
  const maxShot = Math.max(4, Number(maxShotSecIn) || 14);
  // Whole beats: no shot may be longer than this
  const maxBeats = Math.max(1, Math.floor(maxShot / beat + 1e-6));
  if (lines.length < 5) throw new Error('El tráiler «Tú estás ahí» necesita al menos tres líneas, la pregunta y el cierre.');
  if (voice.length !== lines.length) throw new Error('Falta la voz de alguna línea del tráiler.');
  const closing = lines.length - 1;
  const question = lines.length - 2;
  const nBody = question;
  const segments: TrailerSegment[] = [];
  const voiceAt: TrailerTimeline['voice'] = [];
  const sfx: TrailerSfxEvent[] = [];
  const sections: TrailerScoreSection[] = [];
  let t = 0;
  const shotsOfLine = (i: number, beats: number, role: 'body' | 'question') => {
    const clips = (lines[i].clips || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (clips.length === 0) throw new Error(`La línea ${i + 1} del tráiler no tiene escenas.`);
    const total = beats * beat;
    const n = Math.min(clips.length, Math.max(1, Math.ceil(beats / maxBeats)));
    if (Math.ceil(beats / n) > maxBeats) throw new Error(`La línea ${i + 1} del tráiler dura ${total.toFixed(1)} s y necesita otra escena (cada escena dura como mucho ${maxShot} s).`);
    const base = Math.floor(beats / n);
    clips.slice(0, n).forEach((clip, k) => {
      const durSec = (base + (k < beats - base * n ? 1 : 0)) * beat;
      segments.push({ type: 'shot', clip, startSec: t, durSec, role, zoom: 1 });
      t = Number((t + durSec).toFixed(6));
    });
  };
  for (let i = 0; i < nBody; i++) {
    const blockStart = t;
    // The first shot breathes before the voice: the place is heard first
    const lead = i === 0 ? 1.6 : 0.55;
    const beats = povBodyBeats(i, voice, beat) + Math.max(0, Math.round(extraBeats[i] || 0));
    shotsOfLine(i, beats, 'body');
    voiceAt.push({ line: i, startSec: blockStart + lead, durSec: voice[i].durSec });
    const p = nBody > 1 ? i / (nBody - 1) : 0;
    sections.push({ startSec: blockStart, endSec: t, level: p < 0.35 ? 1 : p < 0.7 ? 2 : 3 });
  }
  {
    const blockStart = t;
    const lead = 0.6;
    const beats = Math.max(6, Math.ceil((lead + voice[question].durSec + 1.8) / beat - 1e-6));
    shotsOfLine(question, beats, 'question');
    voiceAt.push({ line: question, startSec: blockStart + lead, durSec: voice[question].durSec });
    sections.push({ startSec: blockStart, endSec: t, level: 2 });
  }
  // End card: its one boom, and the title
  const endStart = t;
  const endLead = 1.5;
  const endBeats = Math.ceil((endLead + voice[closing].durSec + 1.6) / beat - 1e-6) + Math.max(0, Math.round(extraBeats[nBody] || 0));
  const endDur = endBeats * beat;
  const hero = (recipe.hero || []).map(Number).find((n) => Number.isFinite(n) && n > 0);
  if (hero === undefined) throw new Error('El tráiler no tiene escena para la pantalla final.');
  segments.push({ type: 'shot', clip: hero, startSec: endStart, durSec: endDur, role: 'end', zoom: 1 });
  voiceAt.push({ line: closing, startSec: endStart + endLead, durSec: voice[closing].durSec });
  sfx.push({ kind: 'boom', t: endStart, gain: 1 });
  sections.push({ startSec: endStart, endSec: endStart + endDur, level: 1 });
  t = Number((endStart + endDur).toFixed(6));
  return {
    bpm,
    beatSec: beat,
    totalSec: t,
    segments,
    voice: voiceAt,
    sfx,
    sections,
    endCard: { startSec: endStart, durSec: endDur, titleAtSec: endStart + 0.1, noticeAtSec: endStart + endLead },
    template: 'pov',
    musicFadeInSec: 9,
  };
}

/**
 * How long each of a «Tú estás ahí» trailer's shots must be (its longest use, plus the margins the montage trims
 * off its ends): the length each one is asked for.
 */
export function povShotSecondsNeeded(timeline: TrailerTimeline): Map<number, number> {
  const out = new Map<number, number>();
  for (const sg of timeline.segments) {
    if (sg.type !== 'shot') continue;
    out.set(sg.clip, Math.max(out.get(sg.clip) || 0, sg.durSec));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// «Línea del tiempo»
// The story told by its dates: the first year alone on black with a slow clock; each date with its year big
// on screen (it then shrinks into the top right corner, level with the logo), two or three shots and one sentence; the years then run faster
// and faster towards the key year while the clock speeds up; the counter freezes on that year over black with
// a second of total silence; the climax hits (a boom, the strongest shot and the key sentence, then a short
// burst with a boom on every shot); the counter jumps to «HOY» for the question; the end card closes.
// ---------------------------------------------------------------------------------------------------

/** A year as a number, for the counter (negative before Christ), or null when it is not one ("HOY"). */
export function trailerYearNumber(year: unknown): number | null {
  const s = String(year ?? '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(-)?\s*(\d{1,4})(?:\s*(a\.?\s*(?:de\s*)?c\.?|d\.?\s*(?:de\s*)?c\.?))?$/i);
  if (!m) return null;
  const n = Number(m[2]);
  return m[1] || /^a/i.test(m[3] || '') ? -n : n;
}

/** A year as it is written on screen: its digits ("480 A. C." before Christ); anything else in capitals. */
export function trailerYearText(year: unknown): string {
  const n = typeof year === 'number' ? year : trailerYearNumber(year);
  if (n !== null && Number.isFinite(n)) return n < 0 ? `${-n} A. C.` : String(n);
  return String(year ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleUpperCase('es-ES')
    .slice(0, 12);
}

/** Lengths (in beats, whole or half) of the run of years' shots: ever shorter, adding up to `beats`. */
function rushShotBeats(count: number, beats: number): number[] {
  const halves = Math.max(1, Math.round(beats * 2));
  const m = Math.max(1, Math.min(count, halves));
  const w = Array.from({ length: m }, (_, k) => Math.pow(1 - k / m, 1.4) + 0.15);
  const sw = w.reduce((a, b) => a + b, 0);
  const d = w.map((x) => Math.max(1, Math.round((x / sw) * halves)));
  let diff = halves - d.reduce((a, b) => a + b, 0);
  // The difference goes to (or comes from) the first, longest shots
  for (let k = 0; diff !== 0 && k < 10000; k++) {
    const j = k % m;
    if (diff > 0) {
      d[j]++;
      diff--;
    } else if (d[j] > 1) {
      d[j]--;
      diff++;
    }
  }
  return d.map((h) => h / 2);
}

export interface TimelinePlanOptions {
  /**
   * Second where the climax should hit (the song's big impact). The dates and the run of years stretch or
   * shrink, in whole beats, to bring it there; `climaxSec` in the result says where it landed.
   */
  climaxAtSec?: number;
  /** The trailer never comes out shorter than this: what comes after the climax gets longer first, then the dates */
  minTotalSec?: number;
  /** Bringing the climax later never makes the trailer longer than this (Facebook takes reels of up to 90 s) */
  maxTotalSec?: number;
}

/** Lays a «Línea del tiempo» trailer out on its beat grid. */
export function planTimelineTrailer(recipe: TrailerRecipe, voice: TrailerVoiceLine[], opts: TimelinePlanOptions = {}): TrailerTimeline {
  const beat = trailerBeatSec(recipe.bpm);
  const bpm = 60 / beat;
  const lines = recipe.lines;
  if (lines.length < 6) throw new Error('El tráiler «Línea del tiempo» necesita al menos tres fechas, el clímax, la pregunta y el cierre.');
  if (voice.length !== lines.length) throw new Error('Falta la voz de alguna línea del tráiler.');
  const closing = lines.length - 1;
  const question = lines.length - 2;
  const climax = lines.length - 3;
  const nDates = climax;
  let prevPoint: TrailerTimePoint | null = null;
  let prevYearIdx = -1;
  for (let i = 0; i <= climax; i++) {
    if (!String(lines[i].year || '').trim()) throw new Error(`A la línea ${i + 1} del tráiler le falta su año.`);
    const parsed = parseTrailerTime(lines[i].year);
    if (parsed && 'error' in parsed) throw new Error(`Fecha ${i + 1} del tráiler: ${parsed.error}`);
    if (parsed && 'point' in parsed) {
      if (prevPoint && trailerTimeKey(parsed.point) < trailerTimeKey(prevPoint)) {
        throw new Error(
          `Fecha ${i + 1} del tráiler («${String(lines[i].year).trim()}») es anterior a la fecha ${prevYearIdx + 1} («${String(lines[prevYearIdx].year).trim()}»).`
        );
      }
      prevPoint = parsed.point;
      prevYearIdx = i;
    }
  }
  // Dates with months, days or times (12/23/2026): their labels, in Spanish and English. A trailer whose dates are
  // all plain years (every one made until then) is laid out exactly as it always was
  const timeValues = [...lines.slice(0, climax + 1).map((l) => l.year), String(lines[question].year || '').trim() || 'HOY'];
  const classicYears = trailerTimesAreYears(timeValues);
  const labelsEs = classicYears ? null : trailerTimeLabels(timeValues, 'es');
  const labelsEn = classicYears ? null : trailerTimeLabels(timeValues, 'en');
  const markText = (i: number, year: unknown) =>
    labelsEs && labelsEn ? { text: labelsEs[i], textEn: labelsEn[i] } : { text: trailerYearText(year) };
  const hero = uniqueClips(recipe.hero, new Set())[0];
  if (hero === undefined) throw new Error('El tráiler no tiene escena para la pantalla final.');
  // The climax's and the question's scenes are never taken by the run of years
  const reserved = new Set<number>([hero, ...lines[climax].clips, ...lines[question].clips]);

  // Raydel 12/30/2026 03:40 PM + Skeptic R1 #1: crisp 1-beat opening (~0.6 s) and BPM-normalized agile rush (3.2–5.2 s)
  const openBeats = 1;
  // Close to one second of silence, in whole beats
  const freezeBeats = Math.max(1, Math.round(1 / beat));
  const dateLead = (i: number) => (i === 0 ? 0.25 : 0.9);
  const dateNeed = lines.slice(0, nDates).map((_, i) => Math.ceil((dateLead(i) + voice[i].durSec + 0.35) / beat - 1e-6));
  // Skeptic R2 #1: do not pad the last pre-rush date with an 11-beat floor (would add 3.7 s of dead air right before rush)
  const dateWant = dateNeed.map((need, i) =>
    i === nDates - 1
      ? Math.max(need, Math.ceil((dateLead(i) + voice[i].durSec + 0.5) / beat - 1e-6))
      : Math.max(need, i === 0 ? 8 : 11, Math.ceil((dateLead(i) + voice[i].durSec + 1.1) / beat - 1e-6))
  );
  const rushCount = uniqueClips(recipe.rush, new Set([...reserved, ...lines.slice(0, nDates).flatMap((l) => l.clips)])).length;
  const rushMinBeats = Math.max(4, Math.ceil(3.2 / beat - 1e-6));
  const rushMaxBeats = Math.max(rushMinBeats + 1, Math.floor(5.2 / beat + 1e-6));
  const rushTargetBeats = Math.round(4.2 / beat);
  const rushWant = Math.max(rushMinBeats, Math.min(rushMaxBeats, rushCount >= 8 ? rushTargetBeats : Math.round(rushCount * 0.9)));
  const dateBeats = [...dateWant];
  let rushBeats = rushWant;

  let hoyExtra = 0;
  let endExtra = 0;
  let climaxExtra = 0;
  const r6 = (x: number) => Number(x.toFixed(6));
  const spread = (beats: number, n: number): number[] => {
    const base = Math.floor(beats / n);
    const extra = beats - base * n;
    return Array.from({ length: n }, (_, k) => base + (k < extra ? 1 : 0));
  };

  // The climax brought to its second: more (or less) run of years and air in the dates, taking turns
  const flexToward = (target: number, naturalTotal: number) => {
    const maxTotal = Number(opts.maxTotalSec) || 88;
    const pre = () => openBeats + dateBeats.reduce((a, b) => a + b, 0) + rushBeats + freezeBeats;
    let delta = Math.round(target / beat) - pre();
    let turn = 0;
    let grown = 0;
    while (delta > 0) {
      // Never past the longest a reel may last
      if (naturalTotal + (grown + 1) * beat > maxTotal + 1e-6) break;
      const rushRoom = rushBeats < rushMaxBeats;
      let date = -1;
      for (let i = 1; i < nDates - 1; i++) {
        if (dateBeats[i] - dateWant[i] >= 4) continue;
        if (date < 0 || dateBeats[i] - dateWant[i] < dateBeats[date] - dateWant[date]) date = i;
      }
      if (date < 0 && dateBeats[0] - dateWant[0] < 3) date = 0;
      if (date < 0 && nDates > 1 && dateBeats[nDates - 1] - dateWant[nDates - 1] < 2) date = nDates - 1;
      if (!rushRoom && date < 0) break;
      if (rushRoom && (turn % 2 === 0 || date < 0)) rushBeats++;
      else dateBeats[date]++;
      grown++;
      delta--;
      turn++;
    }
    while (delta < 0) {
      let date = -1;
      for (let i = 0; i < nDates; i++) {
        if (dateBeats[i] <= dateNeed[i]) continue;
        if (date < 0 || dateBeats[i] - dateNeed[i] > dateBeats[date] - dateNeed[date]) date = i;
      }
      const rushRoom = rushBeats > rushMinBeats;
      if (!rushRoom && date < 0) break;
      if (date >= 0 && (turn % 2 === 0 || !rushRoom)) dateBeats[date]--;
      else rushBeats--;
      delta++;
      turn++;
    }
  };

  const build = (): TrailerTimeline => {
    const segments: TrailerSegment[] = [];
    const voiceAt: TrailerTimeline['voice'] = [];
    const sfx: TrailerSfxEvent[] = [];
    const sections: TrailerScoreSection[] = [];
    const years: TrailerYearMark[] = [];
    const used = new Set<number>([hero]);
    let t = 0;
    let side = 1;
    let tickN = 0;
    // Second from which the clock ticks on every beat (the first of the later dates)
    let clockFasterFrom = Infinity;
    const tick = (at: number, gain: number) => sfx.push({ kind: 'tick', t: at, gain, tock: tickN++ % 2 === 1 });
    const pushShots = (clips: number[], beatsList: number[], role: 'body' | 'burst' | 'question', zoomOf?: (k: number) => number) => {
      clips.forEach((clip, k) => {
        const durSec = beatsList[k] * beat;
        segments.push({ type: 'shot', clip, startSec: t, durSec, role, zoom: zoomOf ? zoomOf(k) : 1 });
        used.add(clip);
        t = r6(t + durSec);
      });
    };

    // 1. The first year, alone on black, over a slow clock (short 1-beat opening)
    const openDur = openBeats * beat;
    segments.push({ type: 'black', startSec: 0, durSec: openDur, text: '' });
    sections.push({ startSec: 0, endSec: openDur, level: 1 });
    sfx.push({ kind: 'toll', t: 0.1, gain: 0.85 });
    // (the clock's ticks are laid further down, all of them on the beat grid)
    t = r6(openDur);

    // 2. The dates: the year (with its low note), two or three shots and the sentence
    for (let i = 0; i < nDates; i++) {
      const blockStart = t;
      const beats = dateBeats[i];
      const clips = uniqueClips(lines[i].clips, used);
      if (clips.length === 0) throw new Error(`La fecha ${i + 1} del tráiler no tiene escenas disponibles.`);
      const n = Math.max(1, Math.min(clips.length, 3, Math.max(2, Math.round(beats / 4.5))));
      const beatsList = spread(beats, n);
      if (i > 0) sfx.push({ kind: 'toll', t: blockStart, gain: 0.8 });
      let cutT = blockStart;
      for (let k = 0; k < n; k++) {
        if (k > 0) {
          sfx.push({ kind: 'whoosh', t: cutT, gain: 0.3, pan: side });
          side = -side;
        }
        cutT += beatsList[k] * beat;
      }
      pushShots(clips.slice(0, n), beatsList, 'body');
      voiceAt.push({ line: i, startSec: blockStart + dateLead(i), durSec: voice[i].durSec });
      // From the later dates on the clock ticks on every beat (see the clock below)
      if (i === Math.ceil(nDates / 2)) clockFasterFrom = blockStart;
      const p = nDates > 1 ? i / (nDates - 1) : 0;
      sections.push({ startSec: blockStart, endSec: t, level: i === 0 ? 1 : p < 0.55 ? 2 : 3 });
      years.push({
        ...markText(i, lines[i].year),
        // The first year already came in on black
        startSec: i === 0 ? 0.1 : blockStart,
        endSec: t,
        cornerAtSec: i === 0 ? blockStart + 0.1 : blockStart + Math.min(1.3, (t - blockStart) * 0.35),
        kind: 'mark',
      });
    }

    // 3. The run of years: ever shorter shots, the clock speeding up, the counter running towards the key year
    const rushStart = t;
    const pool = uniqueClips(recipe.rush, new Set([...used, ...reserved]));
    // Too few scenes of its own: the ones the dates did not show
    for (let i = 0; i < nDates && pool.length < 8; i++) {
      for (const c of uniqueClips(lines[i].clips, new Set([...used, ...reserved]))) if (!pool.includes(c) && pool.length < 8) pool.push(c);
    }
    if (pool.length < 3) throw new Error('La carrera de años necesita al menos tres escenas más (campo «Carrera de años» del guion).');
    const rushClips = pool.slice(0, Math.min(12, rushBeats * 2));
    pushShots(rushClips, rushShotBeats(rushClips.length, rushBeats), 'burst', (k) => (k % 2 === 1 ? 1.08 : 1));
    const rushDur = t - rushStart;
    // The riser stops dead where the silence begins
    sfx.push({ kind: 'riser', t: rushStart, dur: rushDur, gain: 0.95 });
    sections.push({ startSec: rushStart, endSec: t, level: 4 });
    // The clock (12/12/2026, the user's rule: «que no haya contratiempos, que sea un sonido constante y a tiempo
    // pero que sí aumente la velocidad con la intensidad del tráiler»): every tick falls on the trailer's beat
    // grid, counted from its first frame, and the clock gets faster in steps, never between two beats: one tick
    // every two beats (the opening and the first dates), one on every beat (the later dates), two per beat (the
    // first third of the run of years) and four per beat (the rest of it, up to the silence). Until then the run
    // of years sped up continuously, off the grid, and each date began its own count
    const beatsBefore = Math.round(rushStart / beat);
    const fasterBeat = Math.round(clockFasterFrom / beat);
    for (let b = 0; b < beatsBefore; b++) {
      if (b < fasterBeat && b % 2 === 1) continue;
      tick(r6(b * beat), 0.55 + 0.07 * (b / Math.max(1, beatsBefore)));
    }
    const rushBeatsNow = Math.round(rushDur / beat);
    const doubleBeats = Math.max(1, Math.ceil(rushBeatsNow / 3));
    const ticks: number[] = [];
    for (let b = 0; b < rushBeatsNow; b++) {
      const per = b < doubleBeats ? 2 : 4;
      for (let k = 0; k < per; k++) ticks.push(Number(((b + k / per) * beat).toFixed(4)));
    }
    for (const at of ticks) tick(r6(rushStart + at), 0.62 + 0.34 * (at / rushDur));
    // The counter runs up to the key year without ever rewinding before the last date already shown;
    // when there is no intermediate room (diff <= 1), steps are omitted and the last date stays in the corner until freeze
    const yearsBeforeRush = years.length;
    const pLast = classicYears ? null : trailerTimePoint(lines[nDates - 1].year);
    const p1 = classicYears ? null : trailerTimePoint(lines[climax].year);
    if (pLast && p1) {
      // With months, days or times (12/23/2026): the counter runs in the finer unit of the last date and the
      // climax (months, days or minutes), over the last stretch before the climax: from the last date when it
      // is near enough, otherwise the last twelve months, ten days or two hours
      const unit = finerTrailerPrecision(pLast.precision, p1.precision);
      const back = TRAILER_COUNTER_BACK[unit];
      const a = trailerTimeIndex(pLast, unit);
      const b = trailerTimeIndex(p1, unit);
      const c0 = b - a >= 2 ? (b - a <= back * 3 ? a : b - back) : null;
      if (c0 !== null && b - c0 >= 2 && ticks.length >= 2) {
        const K = Math.min(b - c0 - 1, 28, ticks.length);
        for (let k = 0; k < K; k++) {
          const from = ticks[Math.floor((k * ticks.length) / K)];
          const to = k + 1 < K ? ticks[Math.floor(((k + 1) * ticks.length) / K)] : rushDur;
          const p = trailerTimeFromIndex(c0 + Math.round(((k + 1) * (b - c0)) / (K + 1)), unit);
          years.push({
            text: formatTrailerTime(p, 'es'),
            textEn: formatTrailerTime(p, 'en'),
            startSec: r6(rushStart + from),
            endSec: r6(rushStart + to),
            kind: 'step',
          });
        }
      }
    }
    const yLast = classicYears ? trailerYearNumber(lines[nDates - 1].year) : null;
    const y1 = classicYears ? trailerYearNumber(lines[climax].year) : null;
    // Never rewind before the last year already shown on screen:
    // - diff >= 20: same as before (starts at yLast)
    // - 2 <= diff < 20 (e.g. 1920 -> 1931): counts upward from yLast (1921, 1922, ...)
    // - diff <= 1 (1 or 0): omit counter steps (avoids rewinding or weird blank/repeat frames)
    const y0 = yLast !== null && y1 !== null && y1 - yLast >= 2 ? yLast : null;
    if (y0 !== null && y1 !== null && y1 - y0 >= 2 && ticks.length >= 2) {
      // Historical calendar has no year 0: skip 0 when stepping from BC (< 0) to AD (> 0)
      const stepYears: number[] = [];
      for (let yr = y0 + 1; yr < y1; yr++) {
        if (yr !== 0) stepYears.push(yr);
      }
      if (stepYears.length >= 1) {
        // The counter changes on the clock's ticks, so it speeds up with them
        const K = Math.min(stepYears.length, 28, ticks.length);
        for (let k = 0; k < K; k++) {
          const from = ticks[Math.floor((k * ticks.length) / K)];
          const to = k + 1 < K ? ticks[Math.floor(((k + 1) * ticks.length) / K)] : rushDur;
          const idx = Math.max(
            0,
            Math.min(stepYears.length - 1, Math.round(((k + 1) * (stepYears.length + 1)) / (K + 1)) - 1)
          );
          years.push({
            text: trailerYearText(stepYears[idx]),
            startSec: r6(rushStart + from),
            endSec: r6(rushStart + to),
            kind: 'step',
          });
        }
      }
    }
    if (years.length === yearsBeforeRush && years.length > 0) {
      years[years.length - 1].endSec = t;
    }

    // 4. The counter stops on the key year: black and total silence
    const freezeStart = t;
    const freezeDur = freezeBeats * beat;
    segments.push({ type: 'black', startSec: t, durSec: freezeDur, text: '' });
    sections.push({ startSec: t, endSec: t + freezeDur, level: 0 });
    t = r6(t + freezeDur);
    const climaxAt = t;

    // 5. The climax: a boom, the strongest shot and the key sentence; then a short burst, a boom on every shot.
    // Out of the black the picture, the boom and the sentence's first word come in at the same instant
    // (12/12/2026; until then the voice came 0.35 s later). The boom is an accent (kept whole under the voice,
    // which now speaks over it) and has a drum hit with it: a boom alone is sub, which a phone barely plays
    sfx.push(
      { kind: 'boom', t: climaxAt, gain: 1.15, accent: true },
      { kind: 'hit', t: climaxAt, gain: 0.7, accent: true },
      { kind: 'subdrop', t: climaxAt + 0.04, dur: 1.8, gain: 0.8 }
    );
    {
      const blockStart = t;
      const beats = Math.max(4, Math.ceil((voice[climax].durSec + 0.6) / beat - 1e-6)) + climaxExtra;
      const clips = uniqueClips(lines[climax].clips, used);
      if (clips.length === 0) throw new Error('El clímax del tráiler no tiene escenas disponibles.');
      const n = Math.max(1, Math.min(clips.length, beats >= 7 ? 2 : 1));
      pushShots(clips.slice(0, n), spread(beats, n), 'body');
      voiceAt.push({ line: climax, startSec: blockStart, durSec: voice[climax].durSec });
      sections.push({ startSec: blockStart, endSec: t, level: 5 });
    }
    const burst = uniqueClips(recipe.burst, used).slice(0, 6);
    if (burst.length >= 3) {
      const burstStart = t;
      // Whole beats in all (an even number of half-beat shots), so what follows stays on the grid
      let nShort = Math.floor(burst.length / 2);
      if (nShort % 2 === 1) nShort--;
      const list = burst.map((_, k) => (k < burst.length - nShort ? 1 : 0.5));
      let cutT = burstStart;
      burst.forEach((_, k) => {
        sfx.push({ kind: 'boom', t: cutT, gain: 0.55 + 0.45 * (k / Math.max(1, burst.length - 1)) });
        cutT += list[k] * beat;
      });
      pushShots(burst, list, 'burst', (k) => (k % 2 === 1 ? 1.12 : 1));
      sections.push({ startSec: burstStart, endSec: t, level: 5 });
    }
    years.push({ ...markText(climax, lines[climax].year), startSec: freezeStart, endSec: t, cornerAtSec: climaxAt, kind: 'freeze' });

    // 6. The counter jumps to «HOY» (or the epilogue's year): the music drops, a shot of what remains and the question
    {
      const blockStart = t;
      // The jump to «HOY»: the picture, the bell, the boom and the question's first word, all at the same
      // instant (12/12/2026; until then the boom and the voice came a second after the picture)
      const lead = 0;
      // (stronger than the others: under the voice the effects give way)
      // (with a drum hit: the boom alone is sub, which a phone barely plays)
      sfx.push(
        { kind: 'toll', t: blockStart, gain: 0.9 },
        { kind: 'boom', t: blockStart + lead, gain: 1.12, accent: true },
        { kind: 'hit', t: blockStart + lead, gain: 0.7, accent: true }
      );
      const beats = Math.max(8, Math.ceil((lead + voice[question].durSec + 0.7) / beat - 1e-6)) + hoyExtra;
      const clips = uniqueClips(lines[question].clips, used);
      if (clips.length === 0) throw new Error('La pregunta del tráiler no tiene escenas disponibles.');
      const n = Math.max(1, Math.min(clips.length, 3, Math.round(beats / 5.5)));
      pushShots(clips.slice(0, n), spread(beats, n), 'question');
      voiceAt.push({ line: question, startSec: blockStart + lead, durSec: voice[question].durSec });
      sections.push({ startSec: blockStart, endSec: t, level: 1 });
      years.push({
        ...markText(climax + 1, String(lines[question].year || '').trim() || 'HOY'),
        startSec: blockStart,
        endSec: t,
        cornerAtSec: blockStart + 1.3,
        kind: 'mark',
      });
      const riserDur = Math.min(t - blockStart - 0.2, 2 * beat);
      if (riserDur > 0.6) sfx.push({ kind: 'riser', t: t - riserDur, dur: riserDur, gain: 0.6 });
    }

    // 7. End card: the title with the low note and a boom; the closing line waits for them to pass
    const endStart = t;
    const endLead = 1.6;
    const endBeats = Math.ceil((endLead + voice[closing].durSec + 1.6) / beat - 1e-6) + endExtra;
    const endDur = endBeats * beat;
    segments.push({ type: 'shot', clip: hero, startSec: endStart, durSec: endDur, role: 'end', zoom: 1 });
    voiceAt.push({ line: closing, startSec: endStart + endLead, durSec: voice[closing].durSec });
    sfx.push(
      { kind: 'toll', t: endStart, gain: 1 },
      { kind: 'boom', t: endStart, gain: 0.8 },
      { kind: 'boom', t: Math.min(endStart + endDur - 1.3, endStart + endLead + voice[closing].durSec + 0.15), gain: 1 }
    );
    sections.push({ startSec: endStart, endSec: endStart + endDur, level: 1 });
    t = r6(endStart + endDur);

    return {
      bpm,
      beatSec: beat,
      totalSec: t,
      segments,
      voice: voiceAt,
      sfx,
      sections,
      endCard: { startSec: endStart, durSec: endDur, titleAtSec: endStart + 0.1, noticeAtSec: endStart + endLead },
      template: 'timeline',
      years,
      climaxSec: climaxAt,
      silences: [{ startSec: freezeStart, endSec: climaxAt }],
    };
  };

  let timeline = build();
  const target = Number(opts.climaxAtSec);
  if (Number.isFinite(target) && target > 0 && Math.abs(target - Number(timeline.climaxSec)) > beat / 2) {
    flexToward(target, timeline.totalSec);
    timeline = build();
  }
  const min = Number(opts.minTotalSec) || 0;
  if (min > 0 && timeline.totalSec < min - 1e-6) {
    const before = timeline.totalSec;
    let deficit = Math.ceil((min - timeline.totalSec) / beat - 1e-6);
    // After the climax first, so it keeps its place on the song's impact; the dates only when that is not enough
    while (deficit > 0 && (hoyExtra < 6 || endExtra < 4 || climaxExtra < 3)) {
      if (hoyExtra < 6) {
        hoyExtra++;
        deficit--;
      }
      if (deficit > 0 && endExtra < 4) {
        endExtra++;
        deficit--;
      }
      if (deficit > 0 && climaxExtra < 3) {
        climaxExtra++;
        deficit--;
      }
    }
    for (let k = 0; deficit > 0 && k < 400; k++) {
      dateBeats[nDates > 1 ? 1 + (k % (nDates - 1)) : 0]++;
      deficit--;
    }
    timeline = build();
    timeline.stretchedSec = Number((timeline.totalSec - before).toFixed(3));
  }
  return timeline;
}

export interface TimelineMusicFit {
  /** Second of the song (at the trailer's speed) under the trailer's first frame; negative: the song comes in that late */
  fromSec: number;
  /** Where the climax should hit in the trailer */
  climaxAtSec: number;
  drop: TrailerMusicDrop;
}

/**
 * Where the song goes under a «Línea del tiempo» trailer, so that its big impact falls on the climax. Of the
 * song's impacts (`drops`, in seconds at the trailer's speed) the best one is picked: strong, close to where the
 * climax falls by itself, and reachable by moving the climax within [minClimaxSec, maxClimaxSec] and letting the
 * song come in up to `maxLateSec` after the first frame — always with song left for everything after the
 * climax (`tailSec`). Null when none fits.
 */
export function pickTimelineMusicFit(opts: {
  drops: TrailerMusicDrop[];
  songSec: number;
  naturalClimaxSec: number;
  minClimaxSec: number;
  maxClimaxSec: number;
  tailSec: number;
  maxLateSec?: number;
}): TimelineMusicFit | null {
  const maxLate = opts.maxLateSec ?? 6;
  let best: TimelineMusicFit | null = null;
  let bestCost = Infinity;
  for (const d of opts.drops) {
    // Song left after the impact for the climax, the burst, «HOY» and the end card
    if (d.sec + opts.tailSec > opts.songSec + 0.5) continue;
    const climaxAtSec = Math.max(opts.minClimaxSec, Math.min(opts.maxClimaxSec, d.sec));
    const fromSec = d.sec - climaxAtSec;
    if (fromSec < -maxLate) continue;
    const cost = -d.strength + 0.25 * Math.abs(climaxAtSec - opts.naturalClimaxSec) + (fromSec < 0 ? 0.6 * -fromSec : 0.08 * fromSec);
    if (cost < bestCost) {
      bestCost = cost;
      best = { fromSec: Number(fromSec.toFixed(4)), climaxAtSec: Number(climaxAtSec.toFixed(4)), drop: d };
    }
  }
  return best;
}

/**
 * The years of a «Línea del tiempo» trailer as an ASS style and its events (added to the captions' file): big
 * in the middle of the picture, then small in the top right corner, level with the logo; the counter's values cut hard.
 */
export function trailerYearAss(opts: {
  outW: number;
  outH: number;
  marks: TrailerYearMark[];
  /** Where the small year rests, in pixels: its right edge, the height of its middle (the logo's), optional left bound right of the logo, and optional Y below the logo */
  corner: { rightX: number; centerY: number; minLeftX?: number; belowLogoY?: number };
  /** The documentary's design (Etapa 12): its poster letters in «Destacado»; absent, the classic look */
  look?: TrailerTextLook | null;
}): { style: string; events: string[] } {
  const { outW, outH } = opts;
  const look = opts.look || null;
  // A design's letters: sizes are worked out as League Gothic's and turned into the font's own (capitals as tall)
  const wf = look ? look.font.widthFactor : 1;
  const fsOf = (leagueSize: number) => Math.round(trailerFontSizeFor(look ? look.font : null, leagueSize));
  const big = Math.round(outH * 0.16);
  // Corner size target in League Gothic units (~7.8% of frame height ≈ 150 px on 1920p, ~102 px cap height):
  // clearly legible on phones while staying balanced with the top-left logo and inside top/right safe zones.
  const cornerTarget = Math.round(outH * 0.078);
  const safeLeftMargin = Math.round(outW * (VERTICAL_SAFE_ZONES.safeContentBoxPct.left / 100));
  const safeRightMargin = Math.round(outW * (VERTICAL_SAFE_ZONES.platformUiMarginsPct.right / 100));
  const safeRightX = Math.max(Math.round(outW * 0.5), Math.min(outW - safeRightMargin, Math.round(opts.corner.rightX)));
  const requestedMinLeftX = opts.corner.minLeftX !== undefined ? Math.round(opts.corner.minLeftX) : Math.round(outW * 0.30);
  const minUsableCornerW = Math.round(outW * 0.22);
  // Respect minLeftX strictly: if the logo leaves less than 22% width to safeRightX, place the date BELOW the logo instead of pulling it over the logo.
  const placeBelowLogo = safeRightX - requestedMinLeftX < minUsableCornerW;
  const effectiveMinLeftX = placeBelowLogo ? safeLeftMargin : Math.max(safeLeftMargin, requestedMinLeftX);
  const availCornerW = Math.max(1, safeRightX - effectiveMinLeftX);
  // Top safe zone (2.5% from top of frame) or below-logo floor when placed underneath a wide logo
  const minTopY = Math.round(outH * 0.025);
  const minPlacementTopY = placeBelowLogo
    ? Math.max(minTopY, opts.corner.belowLogoY !== undefined ? Math.round(opts.corner.belowLogoY) : Math.round(opts.corner.centerY + outH * 0.06))
    : minTopY;
  const cx = Math.round(outW / 2);
  const cy = Math.round(outH * 0.44);
  // League Gothic is narrow: a digit or a capital takes about 0.42 of the letter size
  const widthOf = (text: string, size: number) =>
    [...text].reduce((w, ch) => w + (/\s/.test(ch) ? 0.2 : ch === '.' ? 0.16 : 0.42), 0) * size * wf;
  // What the drawn text really measures (League Gothic at libass's size, measured 12/12/2026: "1962" is 0.98
  // of the size wide, "TODAY" 1.41, "480 A. C." 1.9), to rest its right edge on the margin
  const inkWidthOf = (text: string, size: number) =>
    [...text].reduce((w, ch) => w + (/\s/.test(ch) ? 0.12 : ch === '.' ? 0.14 : ch === '1' ? 0.18 : /\d/.test(ch) ? 0.27 : 0.28), 0) * size * wf;
  const events: string[] = [];
  for (const m of opts.marks) {
    const text = String(m.text || '')
      .replace(/[{}\\]/g, '')
      .trim();
    if (!text || !(m.endSec > m.startSec + 0.02)) continue;
    // A long one ("480 A. C.") is made smaller, never wider than 80% of the picture
    const size = Math.round(Math.min(m.kind === 'freeze' ? big * 1.12 : big, (outW * 0.8) / Math.max(0.5, widthOf(text, 1))));
    let tags = `\\an5\\fs${fsOf(size)}\\blur1.5`;
    if (m.kind === 'step') {
      tags += `\\pos(${cx},${cy})`;
    } else {
      const fadeIn = m.kind === 'freeze' ? 0 : 140;
      const pop = m.kind === 'freeze' ? '' : `\\fscx92\\fscy92\\t(0,260,\\fscx100\\fscy100)`;
      if (m.cornerAtSec !== undefined && m.cornerAtSec < m.endSec - 0.25) {
        const t1 = Math.max(0, Math.round((m.cornerAtSec - m.startSec) * 1000));
        const t2 = t1 + 380;
        // Size the corner date directly from the available band (never double-shrinking long dates)
        const maxSizeByWidth = availCornerW / Math.max(0.5, widthOf(text, 1));
        const cornerSize = Math.max(1, Math.round(Math.min(cornerTarget, size * 0.85, maxSizeByWidth)));
        const smallPct = Math.max(5, Math.min(85, Math.floor((cornerSize / Math.max(1, size)) * 100)));
        const small = smallPct / 100;
        const renderedSize = size * small;
        const halfInkW = (inkWidthOf(text, size) * small) / 2;
        const halfBoxW = (widthOf(text, size) * small) / 2;
        const kx = Math.round(Math.max(effectiveMinLeftX + halfBoxW, safeRightX - halfInkW));
        // Adjust vertical position to the final rendered text height so the top edge NEVER clips above minPlacementTopY
        const halfVisH = Math.ceil(renderedSize * 0.4);
        const preferredKy = Math.round(opts.corner.centerY - renderedSize * 0.024);
        const ky = Math.max(minPlacementTopY + halfVisH, preferredKy);
        tags +=
          `\\move(${cx},${cy},${kx},${ky},${t1},${t2})\\fad(${fadeIn},160)${pop}` +
          (m.kind === 'freeze' && t1 > 0 ? `\\t(0,${t1},\\fscx106\\fscy106)` : '') +
          `\\t(${t1},${t2},\\fscx${smallPct}\\fscy${smallPct})`;
      } else {
        const dur = Math.round((m.endSec - m.startSec) * 1000);
        tags += `\\pos(${cx},${cy})\\fad(${fadeIn},160)${pop || `\\t(0,${dur},\\fscx106\\fscy106)`}`;
      }
    }
    events.push(`Dialogue: 7,${assTime(m.startSec)},${assTime(m.endSec)},TrailerYear,,0,0,0,,{${tags}}${text}`);
  }
  return {
    style: look
      ? `Style: TrailerYear,${look.font.ass},${fsOf(big)},${viralHexToAss(look.yearHex).replace(/&$/, '')},${viralHexToAss(look.yearHex).replace(/&$/, '')},&H5A000000,&H00000000,${look.font.bold ? -1 : 0},0,0,0,100,100,4,0,1,4,0,5,40,40,40,1`
      : `Style: TrailerYear,League Gothic,${big},&H00E9F1F6,&H00E9F1F6,&H5A000000,&H00000000,0,0,0,0,100,100,4,0,1,4,0,5,40,40,40,1`,
    events,
  };
}

// ---------------------------------------------------------------------------------------------------
// Captions
// ---------------------------------------------------------------------------------------------------

const foldWord = (w: string) =>
  String(w || '')
    .toLocaleLowerCase('es-ES')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]/g, '');

/** Times for a sentence's words when no alignment is at hand: shared out by the length of each word. */
export function spreadWordsEvenly(text: string, durSec: number): TrailerWord[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const a = Math.min(0.06, durSec * 0.05);
  const b = Math.max(a + 0.1, durSec - Math.min(0.12, durSec * 0.08));
  const weights = words.map((w) => 1.5 + foldWord(w).length + (/[.,;:?!]$/.test(w) ? 2.5 : 0));
  const total = weights.reduce((x, y) => x + y, 0);
  let acc = 0;
  return words.map((w, i) => {
    const start = a + ((b - a) * acc) / total;
    acc += weights[i];
    const end = a + ((b - a) * acc) / total;
    return { word: w, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) };
  });
}

/**
 * The words shown on screen with the times of the words spoken, when the two are written differently
 * ("3.439 hombres" on screen, "tres mil cuatrocientos treinta y nueve hombres" in the voice). Words that
 * match keep their own time; the ones in between share the time of what was said in between.
 */
export function mapDisplayWords(spoken: TrailerWord[], display: string): TrailerWord[] {
  const shown = String(display || '').split(/\s+/).filter(Boolean);
  if (shown.length === 0 || spoken.length === 0) return spoken;
  const a = spoken.map((w) => foldWord(w.word));
  const b = shown.map(foldWord);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] && a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairOf: number[] = new Array(m).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] && a[i] === b[j]) {
      pairOf[j] = i;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  const out: TrailerWord[] = [];
  let k = 0;
  while (k < m) {
    if (pairOf[k] >= 0) {
      out.push({ word: shown[k], start: spoken[pairOf[k]].start, end: spoken[pairOf[k]].end });
      k++;
      continue;
    }
    let e = k;
    while (e < m && pairOf[e] < 0) e++;
    const prevSpoken = k > 0 ? pairOf[k - 1] : -1;
    const nextSpoken = e < m ? pairOf[e] : n;
    const from = prevSpoken >= 0 ? spoken[prevSpoken].end : spoken[0].start;
    const to = nextSpoken < n ? spoken[nextSpoken].start : spoken[n - 1].end;
    // What was said in between (the figure spelled out) gives the real span when there is one
    const span0 = prevSpoken + 1 <= nextSpoken - 1 ? spoken[prevSpoken + 1].start : from;
    const span1 = prevSpoken + 1 <= nextSpoken - 1 ? spoken[nextSpoken - 1].end : to;
    const s0 = Math.min(span0, span1);
    const s1 = Math.max(span0, span1, s0 + 0.12);
    const count = e - k;
    for (let q = 0; q < count; q++) {
      out.push({
        word: shown[k + q],
        start: Number((s0 + ((s1 - s0) * q) / count).toFixed(3)),
        end: Number((s0 + ((s1 - s0) * (q + 1)) / count).toFixed(3)),
      });
    }
    k = e;
  }
  return out;
}

const assTime = (sec: number): string => {
  const c = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(c / 360000);
  const m = Math.floor((c % 360000) / 6000);
  const s = Math.floor((c % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`;
};

/** The black cards' text as an ASS style and its events (added to the captions' file). */
export function trailerCardAss(opts: {
  outW: number;
  outH: number;
  cards: Array<{ startSec: number; durSec: number; text: string }>;
  /** The documentary's design (Etapa 12): its poster letters in «Papel», its title's animation; absent, the classic look */
  look?: TrailerTextLook | null;
}): { style: string; events: string[] } {
  const { outW, outH } = opts;
  const look = opts.look || null;
  const spacingEm = 0.07;
  const events: string[] = [];
  const cx = Math.round(outW / 2);
  const cy = Math.round(outH * 0.47);
  const m = trailerCardMotion(look ? look.cardAnim : 'fade');
  const f1 = (n: number) => Math.round(n * 10) / 10;
  for (const c of opts.cards) {
    const raw = String(c.text || '').trim();
    if (!raw) continue;
    // Blackletter and script letters are written with capitals only at the start of the words (as the title)
    const text = look && look.font.titleCase === 'capitalized' ? applyViralTitleCaseToLine(raw, 'capitalized', true) : raw;
    // As League Gothic, then the design's letters with their capitals as tall
    const leagueSize = trailerCardLeagueSize(text, outW, outH, look ? look.font.widthFactor : 1, look ? look.cardScale : 1);
    const size = Math.round(trailerFontSizeFor(look ? look.font : null, leagueSize));
    const ms = Math.round(c.durSec * 1000);
    let motion: string;
    if (m.inMs <= 0) {
      motion = `\\fad(${m.fadeInMs},${TRAILER_CARD_FADE_OUT_MS})\\blur0.8\\fscx93\\fscy93\\t(0,${ms},\\fscx101\\fscy101)`;
    } else {
      const inMs = Math.min(m.inMs, Math.max(60, ms - 200));
      const sx = (k: number) => f1(96 * k);
      let scale = '';
      if (m.peak) {
        const at = Math.round(inMs * m.peak.at);
        scale = `\\fscx${sx(m.fromScale)}\\fscy${sx(m.fromScale * m.fromScaleY)}\\t(0,${at},\\fscx${sx(m.peak.scale)}\\fscy${sx(m.peak.scale)})\\t(${at},${inMs},\\fscx96\\fscy96)`;
      } else {
        scale = `\\fscx${sx(m.fromScale)}\\fscy${sx(m.fromScale * m.fromScaleY)}\\t(0,${inMs},\\fscx96\\fscy96)`;
      }
      scale += `\\t(${inMs},${ms},\\fscx101\\fscy101)`;
      const blur = m.fromBlurEm > 0 ? `\\blur${f1(size * m.fromBlurEm)}\\t(0,${inMs},\\blur0.8)` : '\\blur0.8';
      const place =
        m.fromDxFrac || m.fromDyFrac
          ? `\\move(${Math.round(cx + m.fromDxFrac * outW)},${Math.round(cy + m.fromDyFrac * outW)},${cx},${cy},0,${inMs})`
          : `\\pos(${cx},${cy})`;
      let clip = '';
      if (m.wipe) {
        // Revealed from the left edge of the text to its right edge
        const half = Math.min(outW / 2, (leagueSize * (Array.from(text).length * 0.28 * (look ? look.font.widthFactor : 1) + Array.from(text).length * spacingEm)) / 2 + 20);
        clip = `\\clip(${Math.round(cx - half)},0,${Math.round(cx - half)},${outH})\\t(0,${inMs},\\clip(${Math.round(cx - half)},0,${Math.round(cx + half)},${outH}))`;
      }
      motion = `\\fad(${m.fadeInMs},${TRAILER_CARD_FADE_OUT_MS})${blur}${scale}${clip}`;
      events.push(
        `Dialogue: 6,${assTime(c.startSec + 0.03)},${assTime(c.startSec + c.durSec - 0.02)},TrailerCard,,0,0,0,,` +
          `{\\an5${place}\\fs${size}\\fsp${Math.round(size * spacingEm)}${motion}}${text.replace(/[{}\\]/g, '')}`
      );
      continue;
    }
    events.push(
      `Dialogue: 6,${assTime(c.startSec + 0.03)},${assTime(c.startSec + c.durSec - 0.02)},TrailerCard,,0,0,0,,` +
        `{\\an5\\pos(${cx},${cy})\\fs${size}\\fsp${Math.round(size * spacingEm)}${motion}}${text.replace(/[{}\\]/g, '')}`
    );
  }
  const colour = look ? viralHexToAss(look.cardHex).replace(/&$/, '') : '&H00E9F1F6';
  return {
    style: `Style: TrailerCard,${look ? look.font.ass : 'League Gothic'},120,${colour},${colour},&H00000000,&H00000000,${look && look.font.bold ? -1 : 0},0,0,0,100,100,6,0,1,0,0,5,40,40,40,1`,
    events,
  };
}

/**
 * Lines of the end card's title. A title with a colon ("EMPIRE STATE: EL PRECIO DEL CIELO") breaks
 * there, so the name stays whole on its line; any other title is split by `split` as usual.
 */
export function trailerTitleLines(title: string, split: (text: string) => string[], maxOneLine = 24): string[] {
  const clean = String(title || '').replace(/\s+/g, ' ').trim();
  const m = clean.match(/^(.{2,40}?):\s+(.{2,})$/);
  if (!m) return split(clean);
  // Each half stays on one line while it is short enough to read there; only a long half is split again.
  // `maxOneLine` is that length: the cover asks for shorter lines, so its letters come out bigger
  const half = (text: string) => (text.length <= maxOneLine ? [text.replace(/[{}\\|]/g, '').toUpperCase()] : split(text));
  return [...half(`${m[1].trim()}:`), ...half(m[2].trim())];
}

/** Adds a style and events to an ASS file's text. */
export function mergeAssParts(ass: string, style: string, events: string[]): string {
  if (!events.length) return ass;
  const lines = ass.split('\n');
  let lastStyle = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i].startsWith('Style:')) lastStyle = i;
  if (lastStyle >= 0) lines.splice(lastStyle + 1, 0, style);
  return `${lines.join('\n').replace(/\n+$/, '')}\n${events.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------
// Picture and sound graph
// ---------------------------------------------------------------------------------------------------

export interface TrailerShotSource {
  file: string;
  /** Second of the file where the shot starts */
  fromSec: number;
  /** Seconds of the file it uses (shorter than the shot when the scene has to be slowed to fill it) */
  srcDurSec: number;
  hasAudio: boolean;
  /** Volume of the scene's own sound (0 = silent) */
  natGain: number;
  /** Where the vertical frame looks, 0–1 across and down the scene */
  focusX: number;
  focusY: number;
  /** True when this shot is a real archive still photograph (rendered unaltered with gentle motion + credit) */
  isArchiveImage?: boolean;
  /** On-screen archive credit text (e.g. "Library of Congress · 1906") */
  archiveCredit?: string;
  /** Gentle motion preset for unaltered archive photos (default 'zoom_in') */
  archiveMotion?: ArchiveMotionPreset;
}

/**
 * Generates on-screen archive credit ASS events aligned to every archive-photo segment in the trailer timeline.
 * Skeptic R2 #1: credit comes strictly from the independent server-side `historianApproval` record matched by realPath + SHA-256.
 */
export function trailerArchiveCreditAss(
  timeline: TrailerTimeline,
  sources: TrailerShotSource[],
  outW = 1080,
  outH = 1920,
  opts?: { allowedArchiveRoots?: string[]; historianApproval?: HistorianApprovalRecord | null; storyKey?: string }
): string {
  const cues: Array<{ startSec: number; endSec: number; credit: string }> = [];
  let cursor = 0;
  let shotIdx = 0;
  for (const seg of timeline.segments) {
    if (seg.type !== 'black') {
      const src = sources[shotIdx++];
      if (src?.isArchiveImage) {
        const matched = matchMountedArchiveAgainstHistorian({
          filePath: src.file,
          allowedRoots: opts?.allowedArchiveRoots || [],
          historianApproval: opts?.historianApproval,
          expectedStoryKey: opts?.storyKey,
        });
        if (matched.ok === false) {
          throw new Error(matched.error);
        }
        cues.push({ startSec: cursor, endSec: cursor + seg.durSec, credit: matched.item.credit });
      }
    }
    cursor += seg.durSec;
  }
  return buildArchiveCreditAss(cues, outW, outH);
}

/**
 * Which stretch of a scene's file a shot shows: around its middle (a little before it), away from the first and
 * last instants, where a scene may open or close on a stray shot. A shot longer than what the file holds is
 * slowed down to fill its time.
 */
export function pickTrailerShotWindow(opts: {
  fileDurSec: number;
  leadSec: number;
  tailSec: number;
  shotDurSec: number;
  role: 'body' | 'burst' | 'question' | 'end';
}): { fromSec: number; srcDurSec: number } {
  const margin = 0.35;
  const u0 = Math.max(opts.leadSec + 0.15, margin);
  const u1 = Math.max(u0 + 0.3, opts.fileDurSec - Math.max(opts.tailSec + 0.15, margin));
  const usable = u1 - u0;
  if (opts.shotDurSec >= usable) return { fromSec: Number(u0.toFixed(3)), srcDurSec: Number(usable.toFixed(3)) };
  // Long, calm shots start early (they have time to breathe); short ones sit near the middle of the action
  const where = opts.role === 'end' || opts.role === 'question' ? 0.15 : opts.role === 'burst' ? 0.5 : 0.4;
  return { fromSec: Number((u0 + (usable - opts.shotDurSec) * where).toFixed(3)), srcDurSec: opts.shotDurSec };
}

const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");

export interface TrailerGraphInput {
  outW: number;
  outH: number;
  timeline: TrailerTimeline;
  /** One per 'shot' segment, in order */
  sources: TrailerShotSource[];
  assFile: string;
  fontsDir: string;
  logo?: { file: string; xPct: number; yPct: number; wPct: number; opacity: number } | null;
  /** End card images (transparent PNGs laid at x, y); `hideOnCover` ones leave before the cover frame */
  endArt: Array<{ file: string; x: number; y: number; atSec: number; hideOnCover?: boolean; onlyOnCover?: boolean }>;
  /**
   * The end card's title word by word, coming in with the design's title animation (Etapa 12; before, the title was
   * one image that only faded in): its letters' top at `topY`, from `atSec`, gone before the cover frame.
   */
  titleWords?: { art: ViralTitleWordsArt; topY: number; atSec: number; anim: ViralTitleAnim } | null;
  /**
   * Cover: one more frame after the trailer — the end card's picture with the title and the logo, without
   * the notice, and the gold HD badge — so it can be picked as the cover on any network. With a cover the
   * picture does not fade to black at the end.
   */
  cover?: { badgeFile: string; x: number; y: number; w: number } | null;
  voiceFile: string;
  sfxFile: string;
  /** Effects kept whole under the voice (they do not give way to it); absent when there are none */
  accentFile?: string;
  /** The score stem, or the trailer's own music track */
  scoreFile: string;
  scoreGain: number;
  sfxGain: number;
  /** Gain of the whole mix, in dB (worked out from a first pass so every trailer is as loud) */
  mixGainDb: number;
  /** Allowed local roots for archive still photographs (Skeptic #4: confines src.file for isArchiveImage). */
  allowedArchiveRoots?: string[];
  /** Independent server-side Historian approval record (Skeptic R2 #1 & #2: mandatory whenever any isArchiveImage is mounted). */
  historianApproval?: HistorianApprovalRecord | null;
  /** Expected story key (docId) bound to `historianApproval`. */
  storyKey?: string;
}

/**
 * Threads of each input of the montage. ffmpeg gives every input a decoder with as many threads as the Mac has, and each
 * thread keeps pictures in memory: a trailer has 50 inputs or more, so that was some 480 threads and 3.7 GB, enough to
 * leave the Mac without memory (12/25/2026). Each input gives only a few seconds: two threads are plenty, and the
 * pictures that come out are the same.
 */
export const TRAILER_INPUT_THREADS = 2;

/**
 * The inputs of a montage's order as they were written in it (trabajo/orden.json), in order: the file, where it starts and
 * how long it is. Each one is read by the options before its «-i», not by their place: with and without the threads above.
 */
export function trailerInputsOf(args: string[]): Array<{ file: string; ss: number; t: number }> {
  const inputs: Array<{ file: string; ss: number; t: number }> = [];
  let own: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-i') {
      own.push(args[i]);
      continue;
    }
    const said = (name: string) => (own.lastIndexOf(name) >= 0 ? Number(own[own.lastIndexOf(name) + 1]) : NaN);
    inputs.push({ file: String(args[++i]), ss: said('-ss'), t: said('-t') });
    own = [];
  }
  return inputs;
}

/** ffmpeg inputs and filter graph for the audio alone (the loudness pass) or the whole trailer. */
/**
 * Deeper blacks for the cinema look: the black point moves up 4%, on luma and chroma alike so
 * the colour keeps its weight. A lookup table on the YUV picture — `colorlevels` did the same
 * on RGB, but next to `tpad` it brings ffmpeg 6.1 down with a segmentation fault.
 */
export const TRAILER_CRUSH_BLACKS =
  "lutyuv=y='clip(16+(val-24.76)/0.96,16,235)':u='clip(128+(val-128)/0.96,16,240)':v='clip(128+(val-128)/0.96,16,240)'";

export function buildTrailerFfmpeg(input: TrailerGraphInput, audioOnly: boolean): { args: string[]; graph: string; maps: string[] } {
  const { outW, outH, timeline } = input;
  const total = timeline.totalSec;
  const args: string[] = [];
  const parts: string[] = [];
  let idx = 0;
  let natLabel = '';

  if (!audioOnly) {
    const pieceLabels: string[] = [];
    let shotIdx = 0;
    timeline.segments.forEach((seg, k) => {
      const frames = Math.round(seg.durSec * TRAILER_FPS);
      if (seg.type === 'black') {
        parts.push(`color=c=black:s=${outW}x${outH}:r=${TRAILER_FPS},trim=end_frame=${frames},format=yuv420p,setsar=1[v${k}]`);
        parts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${seg.durSec.toFixed(4)}[a${k}]`);
      } else {
        const src = input.sources[shotIdx++];
        const d = seg.durSec;
        if (src.isArchiveImage) {
          // Skeptic R2 #1 & #4: ALWAYS require non-empty allowedArchiveRoots AND an independent Historian approval matching realPath + SHA-256.
          const matched = matchMountedArchiveAgainstHistorian({
            filePath: src.file,
            allowedRoots: input.allowedArchiveRoots || [],
            historianApproval: input.historianApproval,
            expectedStoryKey: input.storyKey,
          });
          if (matched.ok === false) {
            throw new Error(matched.error);
          }
          // Real archive photo: rendered with gentle Ken Burns motion WITHOUT altering the photograph (no crush/eq/vignette)
          args.push('-protocol_whitelist', 'file', '-loop', '1', '-framerate', String(TRAILER_FPS), '-t', d.toFixed(3), '-i', matched.realPath);
          parts.push(
            buildArchivePhotoMotionFilter({
              inputIdx: idx,
              outW,
              outH,
              fps: TRAILER_FPS,
              durSec: d,
              motion: matched.item.motion || src.archiveMotion,
              outLabel: `v${k}`,
            })
          );
          parts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${d.toFixed(4)}[a${k}]`);
          idx++;
        } else {
          args.push('-ss', src.fromSec.toFixed(3), '-t', (src.srcDurSec + 0.25).toFixed(3), '-i', src.file);
          const slow = seg.durSec / Math.max(0.2, src.srcDurSec);
          const w2 = 2 * Math.round((outW * seg.zoom) / 2);
          const h2 = 2 * Math.round((outH * seg.zoom) / 2);
          const fx = Math.max(0, Math.min(1, src.focusX)).toFixed(4);
          const fy = Math.max(0, Math.min(1, src.focusY)).toFixed(4);
          const look =
            timeline.look === 'plain'
              ? ''
              : seg.role === 'end'
              ? // The end card is darkened so the title reads on any picture
                `,eq=contrast=1.06:saturation=0.9:brightness=-0.05,drawbox=x=0:y=0:w=iw:h=ih:color=black@0.42:t=fill`
              : timeline.look === 'dark'
                ? // «El misterio»: darker and colder, the corners sinking into black
                  `,eq=contrast=1.1:saturation=0.62:brightness=-0.06,vignette=angle=PI/4.2`
                : `,eq=contrast=1.06:saturation=0.94`;
          parts.push(
            `[${idx}:v]setpts=${slow > 1.01 ? `${slow.toFixed(4)}*` : ''}(PTS-STARTPTS),fps=${TRAILER_FPS},` +
              `scale=${w2}:${h2}:force_original_aspect_ratio=increase:flags=lanczos,` +
              `crop=${outW}:${outH}:'(iw-ow)*${fx}':'(ih-oh)*${fy}',tpad=stop_mode=clone:stop_duration=1,` +
              `trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p,${timeline.look === 'plain' ? '' : `${TRAILER_CRUSH_BLACKS}${look},`}` +
              `format=yuv420p,setsar=1[v${k}]`
          );
          if (src.hasAudio && src.natGain > 0.001 && slow <= 1.01) {
            parts.push(
              `[${idx}:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
                `volume=${src.natGain.toFixed(3)},afade=t=in:st=0:d=0.03,afade=t=out:st=${Math.max(0, d - 0.06).toFixed(3)}:d=0.06,` +
                `apad,atrim=0:${d.toFixed(4)},asetpts=PTS-STARTPTS[a${k}]`
            );
          } else {
            parts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${d.toFixed(4)}[a${k}]`);
          }
          idx++;
        }
      }
      pieceLabels.push(`[v${k}][a${k}]`);
    });
    parts.push(`${pieceLabels.join('')}concat=n=${timeline.segments.length}:v=1:a=1[vcat0][anat]`);
    // The cover is the end card's last frame held one frame longer
    parts.push(`[vcat0]${input.cover ? 'tpad=stop=1:stop_mode=clone' : 'null'}[vcat]`);
    natLabel = '[anat]';
    let v = 'vcat';
    if (input.logo?.file) {
      args.push('-loop', '1', '-framerate', String(TRAILER_FPS), '-t', (total + 0.2).toFixed(3), '-i', input.logo.file);
      // (also over the black cards: the user, 12/19/2026, «during the black screens our logo was missing»)
      const lw = 2 * Math.round((outW * input.logo.wPct) / 200);
      parts.push(
        `[${idx}:v]scale=${lw}:-1:flags=lanczos,format=rgba,colorchannelmixer=aa=${input.logo.opacity.toFixed(2)}[lg]`,
        `[${v}][lg]overlay=${Math.round((outW * input.logo.xPct) / 100)}:${Math.round((outH * input.logo.yPct) / 100)}[vlg]`
      );
      v = 'vlg';
      idx++;
    }
    parts.push(`[${v}]ass='${esc(input.assFile)}':fontsdir='${esc(input.fontsDir)}'[vass]`);
    v = 'vass';
    if (input.titleWords) {
      const tw = input.titleWords;
      const wf = buildViralTitleWordFilters({
        art: tw.art,
        firstInputIdx: idx,
        inLabel: v,
        titleTopY: tw.topY,
        totalDurSec: total + 0.1,
        morph: null,
        anim: tw.anim,
        frameW: outW,
        startAtSec: tw.atSec,
        // (with a cover the title leaves on its frame: the cover has its own, bigger title)
        untilSec: input.cover ? total - 0.002 : undefined,
      });
      args.push(...wf.inputArgs);
      if (wf.chain) parts.push(wf.chain.replace(/^;/, ''));
      v = wf.outLabel;
      idx += wf.inputCount;
    }
    input.endArt.forEach((art, k) => {
      args.push('-loop', '1', '-framerate', String(TRAILER_FPS), '-t', (total + 0.2).toFixed(3), '-i', art.file);
      const shown = art.onlyOnCover
        ? `gte(t,${(total - 0.002).toFixed(3)})`
        : input.cover && art.hideOnCover
          ? `between(t,${art.atSec.toFixed(3)},${(total - 0.002).toFixed(3)})`
          : `gte(t,${art.atSec.toFixed(3)})`;
      parts.push(
        `[${idx}:v]format=rgba${art.onlyOnCover ? '' : `,fade=t=in:st=${art.atSec.toFixed(3)}:d=0.35:alpha=1`}[ea${k}]`,
        `[${v}][ea${k}]overlay=${Math.round(art.x)}:${Math.round(art.y)}:enable='${shown}'[ve${k}]`
      );
      v = `ve${k}`;
      idx++;
    });
    if (input.cover) {
      args.push('-loop', '1', '-framerate', String(TRAILER_FPS), '-t', (total + 0.2).toFixed(3), '-i', input.cover.badgeFile);
      parts.push(
        `[${idx}:v]scale=${Math.max(24, Math.round(input.cover.w))}:-1:flags=lanczos,format=rgba[hd]`,
        `[${v}][hd]overlay=${Math.round(input.cover.x)}:${Math.round(input.cover.y)}:enable='gte(t,${(total - 0.002).toFixed(3)})'[vhd]`
      );
      v = 'vhd';
      idx++;
      parts.push(`[${v}]format=yuv420p[vout]`);
    } else if (timeline.look === 'plain') {
      parts.push(`[${v}]format=yuv420p[vout]`);
    } else {
      parts.push(`[${v}]fade=t=out:st=${Math.max(0, total - 0.45).toFixed(3)}:d=0.45,format=yuv420p[vout]`);
    }
  }

  const voiceIdx = idx++;
  const scoreIdx = idx++;
  const sfxIdx = idx++;
  args.push('-i', input.voiceFile, '-i', input.scoreFile, '-i', input.sfxFile);
  const accIdx = input.accentFile ? idx++ : -1;
  if (input.accentFile) {
    args.push('-i', input.accentFile);
    parts.push(`[${accIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${input.sfxGain.toFixed(3)}[fxacc]`);
  }
  parts.push(
    // The voice: a little weight and presence, held level, and a short dark room behind it
    `[${voiceIdx}:a]aresample=48000,highpass=f=75,equalizer=f=125:t=q:w=0.9:g=2.5,equalizer=f=3100:t=q:w=1.2:g=1.5,` +
      `acompressor=threshold=0.1:ratio=3:attack=6:release=140:makeup=2,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=4[vdry][vkey][vkey2][vsend]`,
    `[vsend]aecho=0.8:0.7:70|113:0.26|0.17,highpass=f=220,lowpass=f=3600,volume=0.5[vwet]`,
    `[vdry][vwet]amix=inputs=2:normalize=0:duration=first[voc]`,
    // The score ducks under the voice and comes back up in the gaps — by 20 dB at most (`mix`), so a dense
    // sentence does not push the music out of hearing. Measured on the pilot, the voice stays 9 dB or more
    // over the music at its loudest and about 20 dB over it at its quietest
    `[${scoreIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${input.scoreGain.toFixed(3)}[sc0]`,
    `[sc0][vkey]sidechaincompress=threshold=0.012:ratio=10:attack=15:release=600:mix=0.95[scd]`,
    // The effects give way too, more gently: a hit between two words still lands, its tail does not cover the next one
    `[${sfxIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${input.sfxGain.toFixed(3)}[fx0]`,
    `[fx0][vkey2]sidechaincompress=threshold=0.03:ratio=3:attack=10:release=250[fx]`
  );
  const accLabel = input.accentFile ? '[fxacc]' : '';
  const mixIn = `[voc][scd][fx]${natLabel}${accLabel}`;
  parts.push(
    `${mixIn}amix=inputs=${3 + (natLabel ? 1 : 0) + (accLabel ? 1 : 0)}:normalize=0:duration=longest,volume=${input.mixGainDb.toFixed(2)}dB,` +
      `alimiter=limit=${STANDARD_PEAK_LIMITER_LINEAR}:attack=3:release=120:level=disabled,atrim=0:${total.toFixed(4)},` +
      `afade=t=out:st=${Math.max(0, total - 0.45).toFixed(3)}:d=0.45[aout]`
  );
  const inputs = args.flatMap((a) => (a === '-i' ? ['-threads', String(TRAILER_INPUT_THREADS), a] : [a]));
  return { args: inputs, graph: parts.join(';'), maps: audioOnly ? ['[aout]'] : ['[vout]', '[aout]'] };
}

/**
 * Where a 16:9 scene is cropped for the vertical picture, from the people seen in it. `subjects` are
 * boxes in fractions of the frame (people, or faces when no whole person was found), from one or more
 * frames of the shot; `cropW` is the crop's width as a fraction of the frame's. With one person the
 * crop centres on them; with several it takes the window that holds the most of them (by area, whole
 * people before cut ones), and between equal windows the one nearest the middle. Returns the crop's
 * position from 0 (left) to 1 (right), or null when there is nobody to frame.
 */
export function pickTrailerFocusX(subjects: Array<{ x: number; w: number; h: number }>, cropW: number): number | null {
  const list = subjects.filter((b) => b.w > 0.015 && b.h > 0.04);
  if (list.length === 0 || cropW >= 0.999) return null;
  const span = 1 - cropW;
  const clampLeft = (centre: number) => Math.max(0, Math.min(span, centre - cropW / 2));
  const centres = list.map((b) => b.x + b.w / 2);
  const candidates = new Set<number>([clampLeft(0.5)]);
  for (let i = 0; i < list.length; i++) {
    candidates.add(clampLeft(centres[i]));
    for (let j = i + 1; j < list.length; j++) candidates.add(clampLeft((centres[i] + centres[j]) / 2));
  }
  let best = clampLeft(0.5);
  let bestScore = -1;
  for (const left of candidates) {
    let score = 0;
    for (const b of list) {
      const inside = Math.max(0, Math.min(b.x + b.w, left + cropW) - Math.max(b.x, left)) / b.w;
      // A person cut by the edge counts for little: half a body in frame is worse than none
      score += b.w * b.h * (inside >= 0.98 ? 1 : inside * inside * 0.5);
    }
    score -= Math.abs(left + cropW / 2 - 0.5) * 0.002;
    if (score > bestScore) {
      bestScore = score;
      best = left;
    }
  }
  return Number((best / span).toFixed(4));
}

// ---------------------------------------------------------------------------------------------------
// The song's own hits against the trailer's cuts. A Suno song lands its big hits (booms, war drums) where
// it likes, off any steady beat: the song is laid where the most of them meet a cut, each one that falls
// close to a cut takes that cut (and the boom and whoosh on it) onto itself, and the ones left alone are
// returned so the music can be softened there.
// ---------------------------------------------------------------------------------------------------

export interface TrailerHitOnTimeline {
  /** Second of the trailer */
  sec: number;
  strength: number;
}

/**
 * The trailer's cuts that may be moved: every change of segment, except inside or at a silence, and except the
 * cuts of a run of booms (the burst after the climax, a boom on every shot, and the boom that closes it with the
 * question): those keep the beat. One of them moved onto a hit of the song came 0.13 s late and was heard as an
 * off-beat against the booms before it (12/12/2026, the user's ear).
 */
function trailerMovableCuts(timeline: TrailerTimeline, keepAwayFrom: number[]): number[] {
  const out: number[] = [];
  const booms = (timeline.sfx || []).filter((e) => e.kind === 'boom').map((e) => e.t);
  const boomRun = 2 * (60 / (timeline.bpm || 100)) + 0.05;
  for (let k = 1; k < timeline.segments.length; k++) {
    const c = timeline.segments[k].startSec;
    if ((timeline.silences || []).some((s) => c >= s.startSec - 0.05 && c <= s.endSec + 0.05)) continue;
    if (keepAwayFrom.some((t) => Math.abs(t - c) < 0.5)) continue;
    if (booms.some((t) => Math.abs(t - c) < 0.03) && booms.some((t) => Math.abs(t - c) >= 0.03 && Math.abs(t - c) <= boomRun)) continue;
    out.push(k);
  }
  return out;
}

/**
 * How well the song's hits meet the cuts: a hit within `reach` of a cut counts (more the closer it is); a big
 * hit with no cut near it counts against. Used to choose where the song starts.
 */
export function scoreTrailerHitFit(timeline: TrailerTimeline, hits: TrailerHitOnTimeline[], reach = 0.3): number {
  const cuts = timeline.segments.slice(1).map((s) => s.startSec);
  let score = 0;
  for (const h of hits) {
    if (h.sec < 0.3 || h.sec > timeline.totalSec - 0.2) continue;
    let d = Infinity;
    for (const c of cuts) d = Math.min(d, Math.abs(c - h.sec));
    score += d <= reach ? h.strength * (1 - d / (2 * reach)) : -0.6 * h.strength;
  }
  return score;
}

/**
 * Moves each cut that falls within `reach` of one of the song's hits onto the hit (the strongest hits first,
 * one hit per cut), with the effects on that cut, the line that starts on it, the year that comes in on it and the end card. The shots on
 * both sides keep at least `minSegSec`. Changes the timeline in place; returns the cuts moved and the hits
 * that met no cut.
 */
export function alignTrailerCutsToHits(
  timeline: TrailerTimeline,
  hits: TrailerHitOnTimeline[],
  opts: { reach?: number; minSegSec?: number; keepAwayFrom?: number[] } = {}
): { moved: Array<{ from: number; to: number }>; alone: TrailerHitOnTimeline[] } {
  const reach = opts.reach ?? 0.3;
  const minSeg = opts.minSegSec ?? 0.45;
  const movable = new Set(trailerMovableCuts(timeline, opts.keepAwayFrom || []));
  const used = new Set<number>();
  const moved: Array<{ from: number; to: number }> = [];
  const alone: TrailerHitOnTimeline[] = [];
  const inside = hits.filter((h) => h.sec >= 0.3 && h.sec <= timeline.totalSec - 0.2);
  for (const h of [...inside].sort((a, b) => b.strength - a.strength)) {
    // The climax of «Línea del tiempo» is already on the song's impact: never moved, never softened
    if ((opts.keepAwayFrom || []).some((t) => Math.abs(t - h.sec) < 0.5)) continue;
    // Already on a cut (another hit moved it there, or it fell there by itself)
    if (timeline.segments.some((s, k) => k > 0 && Math.abs(s.startSec - h.sec) <= 0.04)) continue;
    let best = -1;
    let bestD = Infinity;
    for (const k of movable) {
      if (used.has(k)) continue;
      const d = Math.abs(timeline.segments[k].startSec - h.sec);
      if (d <= reach && d < bestD) {
        best = k;
        bestD = d;
      }
    }
    if (best < 0) {
      alone.push(h);
      continue;
    }
    const prev = timeline.segments[best - 1];
    const seg = timeline.segments[best];
    const from = seg.startSec;
    const delta = Number((Math.round(h.sec * TRAILER_FPS) / TRAILER_FPS - from).toFixed(4));
    // A shot already shorter than the minimum (the burst's) may not get shorter still
    if (prev.durSec + delta < Math.min(minSeg, prev.durSec) || seg.durSec - delta < Math.min(minSeg, seg.durSec)) {
      alone.push(h);
      continue;
    }
    const to = Number((from + delta).toFixed(4));
    prev.durSec = Number((prev.durSec + delta).toFixed(4));
    seg.startSec = to;
    seg.durSec = Number((seg.durSec - delta).toFixed(4));
    for (const e of timeline.sfx) {
      // (the clock stays on its beat: a tick moved with a cut was heard as an off-beat)
      if (e.kind === 'tick') continue;
      if (Math.abs(e.t - from) < 0.03) e.t = Number((e.t + delta).toFixed(4));
      else if (e.kind === 'riser' && e.dur && Math.abs(e.t + e.dur - from) < 0.03) e.t = Number((e.t + delta).toFixed(4));
    }
    // A line that starts on the cut itself (the question after the climax: picture, boom and voice together)
    // moves with it
    for (const v of timeline.voice) {
      if (Math.abs(v.startSec - from) < 0.03) v.startSec = Number((v.startSec + delta).toFixed(4));
    }
    for (const sec of timeline.sections) {
      if (Math.abs(sec.startSec - from) < 0.03) sec.startSec = to;
      if (Math.abs(sec.endSec - from) < 0.03) sec.endSec = to;
    }
    for (const y of timeline.years || []) {
      if (Math.abs(y.startSec - from) < 0.03) y.startSec = to;
      if (Math.abs(y.endSec - from) < 0.03) y.endSec = to;
    }
    if (Math.abs(timeline.endCard.startSec - from) < 0.03) {
      timeline.endCard.durSec = Number((timeline.endCard.durSec - delta).toFixed(4));
      timeline.endCard.startSec = to;
    }
    used.add(best);
    moved.push({ from, to });
  }
  return { moved, alone: alone.sort((a, b) => a.sec - b.sec) };
}
