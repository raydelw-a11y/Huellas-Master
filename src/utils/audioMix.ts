/**
 * Shared audio mix model: the editor preview (media elements + Web Audio) and the FFmpeg export import the same
 * constants and maths from here, so what is heard in the editor is what the exported MP4 carries.
 *
 * Volumes are STORED as a linear amplitude percentage (100 = 0 dB, 20 = -14 dB), exactly as saved documentaries
 * always did, and are SHOWN and edited in dB.
 *
 * Clip audio (foley) is first levelled per clip: generated clips arrive anywhere between -20 and -60 LUFS, so a
 * plain percentage of the original left most of them inaudible. Every clip is brought to FOLEY_REFERENCE_LUFS
 * (0 dB on its slider) and then the track / clip level is applied on top.
 */

// ---------------------------------------------------------------------------------------------------------------
// dB <-> stored percentage
// ---------------------------------------------------------------------------------------------------------------

/** Bottom of every volume slider: at or below this the track is silent (stored as 0%). */
export const VOLUME_DB_FLOOR = -40;
/** Top of every volume slider: the levelled source at full level (stored as 100%). */
export const VOLUME_DB_CEIL = 0;
export const VOLUME_DB_STEP = 0.5;

export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export function linearToDb(linear: number): number {
  return linear > 0 ? 20 * Math.log10(linear) : -Infinity;
}

/** Stored percentage (0-100) -> dB. 0% is -Infinity. */
export function volumePctToDb(pct: number): number {
  const p = Number(pct);
  return Number.isFinite(p) && p > 0 ? 20 * Math.log10(p / 100) : -Infinity;
}

/** dB -> stored percentage (0-100, three decimals). At or below the slider floor it is silence (0%). */
export function volumeDbToPct(db: number): number {
  const d = Number(db);
  if (!Number.isFinite(d) || d <= VOLUME_DB_FLOOR) return 0;
  return Number((100 * dbToLinear(Math.min(VOLUME_DB_CEIL, d))).toFixed(3));
}

/** Position of a stored percentage on a dB slider (the floor stands for silence). */
export function volumePctToSliderDb(pct: number): number {
  const db = volumePctToDb(pct);
  if (!Number.isFinite(db)) return VOLUME_DB_FLOOR;
  return Math.max(VOLUME_DB_FLOOR, Math.min(VOLUME_DB_CEIL, Number(db.toFixed(1))));
}

/** "-14.0 dB", "0.0 dB", "-∞ dB" (silence). */
export function formatVolumeDb(pct: number): string {
  const db = volumePctToDb(pct);
  if (!Number.isFinite(db) || db <= VOLUME_DB_FLOOR - 20) return '-∞ dB';
  const rounded = Math.abs(db) < 0.05 ? 0 : Number(db.toFixed(1));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

/** A plain gain in dB with its sign: "+5.0 dB", "-3.5 dB". */
export function formatGainDb(db: number): string {
  const d = Number(db);
  if (!Number.isFinite(d)) return '-∞ dB';
  const rounded = Math.abs(d) < 0.05 ? 0 : Number(d.toFixed(1));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

// ---------------------------------------------------------------------------------------------------------------
// Default levels (stored percentages)
// ---------------------------------------------------------------------------------------------------------------

/** Music under the narration: -18 dB (user request 2026-12-04; it was -10 dB until then). */
export const DEFAULT_MUSIC_VOLUME_PCT = 12.589;
/** Earlier music defaults (31.623 = the -10 dB one): a song still carrying one of them was never set by hand. */
export const LEGACY_MUSIC_DEFAULT_PCTS: readonly number[] = [10, 20, 24, 31.623];
/** Clip audio while the narrator speaks: -14 dB. */
export const DEFAULT_FOLEY_DUCKED_PCT = 20;
/** Clip audio without narration (Clip 1 and pauses): -1.9 dB. */
export const DEFAULT_FOLEY_HIGH_PCT = 80;

// ---------------------------------------------------------------------------------------------------------------
// Closing of the documentary: the music rises under the call to the audience (user request 12/18/2026)
// ---------------------------------------------------------------------------------------------------------------

/**
 * From the moment the narration says "Let us know in the comments…" (Spanish: "Déjanos saber en los
 * comentarios…") the music fades up to -16 dB and stays there to the end. A song set louder by hand is left as it is.
 */
export const CLOSING_MUSIC_VOLUME_PCT = 15.849;
/** Length of the fade up (smooth, from the first word of the call). */
export const CLOSING_MUSIC_RAMP_SEC = 3;
/** How the closing call to the audience starts in the narration (the last one in the narration counts). */
export const CLOSING_CALL_PHRASES: readonly string[] = [
  'let us know in the comments',
  'let me know in the comments',
  'tell us in the comments',
  'déjanos saber en los comentarios',
  'déjanos en los comentarios',
  'cuéntanos en los comentarios',
  'dinos en los comentarios',
];
/** The call is only taken this close to the end of the narration (it opens the closing paragraph). */
export const CLOSING_CALL_MAX_BEFORE_END_SEC = 150;

/** Level (stored percentage) of a song at a timeline second, with the closing rise applied. */
export function closingMusicPct(basePct: number, t: number, closingStartSec: number | null | undefined): number {
  const s = Number(closingStartSec);
  const b = Number(basePct);
  if (closingStartSec === null || closingStartSec === undefined || !Number.isFinite(s)) return basePct;
  if (!(b > 0) || b >= CLOSING_MUSIC_VOLUME_PCT || !(t >= s)) return basePct;
  const p = Math.min(1, (t - s) / CLOSING_MUSIC_RAMP_SEC);
  const smooth = p * p * (3 - 2 * p);
  return b + (CLOSING_MUSIC_VOLUME_PCT - b) * smooth;
}

/** A level change of a song block for the export: linear volume and its ramp, in seconds local to the block. */
export interface MusicBlockRamp {
  volume: number;
  rampStartSec: number;
  rampEndSec: number;
}

/**
 * FFmpeg volume filter of a song block (same curves as the editor): its level, the Clip 1 rise (louder until the
 * ramp, then down to the level) and the closing rise (the level until the ramp, then up, kept to the end).
 */
export function musicBlockVolumeFilter(
  trackVol: number,
  clip1?: MusicBlockRamp | null,
  closing?: MusicBlockRamp | null
): string {
  // A song silenced by hand stays silent, as in the editor
  if (!(trackVol > 0)) return `volume=${(0).toFixed(4)}`;
  const B = trackVol.toFixed(4);
  const num = (v: number) => v.toFixed(3);
  const since = (a: number) => (a >= 0 ? `(t-${num(a)})` : `(t+${num(-a)})`);
  const smooth = (a: number, b: number) => {
    const x = `(${since(a)}/${num(b - a)})`;
    return `${x}*${x}*(3-2*${x})`;
  };
  let clip1Expr = '';
  if (clip1 && clip1.volume > trackVol && Number.isFinite(clip1.rampEndSec)) {
    const a = Math.max(0, Number(clip1.rampStartSec) || 0);
    const b = Math.max(a + 0.1, clip1.rampEndSec);
    const P = clip1.volume.toFixed(4);
    clip1Expr = `if(lt(t,${num(a)}),${P},if(lt(t,${num(b)}),${P}+(${B}-${P})*${smooth(a, b)},${B}))`;
  }
  let closingExpr = '';
  if (closing && closing.volume > trackVol && Number.isFinite(closing.rampStartSec)) {
    // Times on the block's clock: a block that starts after the call (or during its fade) takes the curve from
    // where it is, the same as the editor
    const a = closing.rampStartSec;
    const b = Number.isFinite(closing.rampEndSec) && closing.rampEndSec > a ? closing.rampEndSec : a + CLOSING_MUSIC_RAMP_SEC;
    const C = closing.volume.toFixed(4);
    if (b <= 0) closingExpr = C;
    else {
      const rising = `if(lt(t,${num(b)}),${B}+(${C}-${B})*${smooth(a, b)},${C})`;
      closingExpr = a > 0 ? `if(lt(t,${num(a)}),${B},${rising})` : rising;
    }
  }
  // Both in one block (a short documentary): the louder of the two at each moment
  const expr = clip1Expr && closingExpr ? `max(${clip1Expr},${closingExpr})` : clip1Expr || closingExpr;
  return expr ? `volume='${expr}':eval=frame` : `volume=${B}`;
}

/**
 * Value a timeline clip carries in `foleyVolume` when nobody set its volume by hand. It only marks "automatic":
 * the level actually used then comes from the two foley sliders.
 */
export function defaultClipFoleyPct(clip: { clipNumber?: number; id?: string }): number {
  const n = Number(clip?.clipNumber);
  if (n === 0 || n === 999 || clip?.id === 'fixed-doc-intro' || clip?.id === 'fixed-doc-outro') return 100;
  return n === 1 ? 80 : 20;
}

// ---------------------------------------------------------------------------------------------------------------
// Per-clip foley levelling
// ---------------------------------------------------------------------------------------------------------------

export interface ClipLoudness {
  /** Integrated loudness of the clip's audio (EBU R128), in LUFS. -70 or lower = silence. */
  lufs: number;
  /** Sample peak in dBFS. */
  peakDb: number;
}

/** Loudness every clip is brought to before its level is applied (0 dB on the foley sliders). */
export const FOLEY_REFERENCE_LUFS = -22;
/** Option B (12/29/2026): quiet clips are raised at most +15 dB (was +26 dB, which inflated quiet rooms into noise). */
export const FOLEY_NORM_MAX_GAIN_DB = 15;
/** Quiet-room linear ramp starts rolling off positive gain below -48 LUFS... */
export const FOLEY_NORM_QUIET_START_LUFS = -48;
/** ...and reaches 0 dB at or below -62 LUFS (true silence / near-silent rooms are never boosted). */
export const FOLEY_NORM_SILENCE_LUFS = -62;
export const FOLEY_NORM_MIN_GAIN_DB = -12;
/** After levelling, a clip's peak may reach this (dBFS); the limiter takes the excess down to the ceiling. */
export const FOLEY_NORM_PEAK_ALLOWANCE_DB = 6;
/** Peak ceiling of a levelled clip, before its level is applied. */
export const FOLEY_LIMITER_CEILING_DB = -2;

/** Maximum positive gain (dB) allowed at a given integrated loudness under Option B's linear quiet ramp. */
export function foleyMaxPositiveGainForLufs(lufs: number): number {
  if (!Number.isFinite(lufs) || lufs <= FOLEY_NORM_SILENCE_LUFS) return 0;
  if (lufs >= FOLEY_NORM_QUIET_START_LUFS) return FOLEY_NORM_MAX_GAIN_DB;
  const span = FOLEY_NORM_QUIET_START_LUFS - FOLEY_NORM_SILENCE_LUFS;
  return (FOLEY_NORM_MAX_GAIN_DB * (lufs - FOLEY_NORM_SILENCE_LUFS)) / span;
}

function toFiniteNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** Gain (dB) that levels a clip under Option B. Returns 0 when unmeasured or at/below silence. */
export function computeFoleyNormGainDb(loud?: Partial<ClipLoudness> | null): number {
  if (!loud) return 0;
  const lufs = toFiniteNumber(loud.lufs);
  if (!Number.isFinite(lufs)) return 0;
  let gain = FOLEY_REFERENCE_LUFS - lufs;
  if (gain > 0) {
    const peak = toFiniteNumber(loud.peakDb);
    if (Number.isFinite(peak)) {
      // A clip made of a few loud hits over near silence: do not push the hits far past the limiter
      gain = Math.min(gain, Math.max(0, FOLEY_NORM_PEAK_ALLOWANCE_DB - peak));
    }
    gain = Math.min(gain, foleyMaxPositiveGainForLufs(lufs));
  }
  gain = Math.max(FOLEY_NORM_MIN_GAIN_DB, Math.min(FOLEY_NORM_MAX_GAIN_DB, gain));
  // Avoid returning -0
  const rounded = Number(gain.toFixed(2));
  return rounded === 0 ? 0 : rounded;
}

// ---------------------------------------------------------------------------------------------------------------
// Web Audio DynamicsCompressorNode make-up gain
// ---------------------------------------------------------------------------------------------------------------

/**
 * A DynamicsCompressorNode always adds its own make-up gain, derived from threshold / knee / ratio (Web Audio
 * spec; same code in Chromium, WebKit and Gecko). The preview compensates it and the export reproduces it, so
 * both carry the same level.
 */
export function webAudioCompressorMakeupDb(thresholdDb: number, kneeDb: number, ratio: number): number {
  const lin = (db: number) => Math.pow(10, db / 20);
  const toDb = (x: number) => (x > 0 ? 20 * Math.log10(x) : -1000);
  const linearThreshold = lin(thresholdDb);
  const kneeThresholdDb = thresholdDb + kneeDb;
  const kneeThreshold = lin(kneeThresholdDb);
  const kneeCurve = (x: number, k: number) =>
    x < linearThreshold ? x : linearThreshold + (1 - Math.exp(-k * (x - linearThreshold))) / k;
  const slopeAt = (x: number, k: number) => {
    if (x < linearThreshold) return 1;
    const x2 = x * 1.001;
    return (toDb(kneeCurve(x2, k)) - toDb(kneeCurve(x, k))) / (toDb(x2) - toDb(x));
  };
  const desiredSlope = 1 / Math.max(1, ratio);
  let minK = 0.1;
  let maxK = 10000;
  let k = 5;
  for (let i = 0; i < 15; i++) {
    if (slopeAt(kneeThreshold, k) < desiredSlope) maxK = k;
    else minK = k;
    k = Math.sqrt(minK * maxK);
  }
  const yKneeThresholdDb = toDb(kneeCurve(kneeThreshold, k));
  const fullRange =
    1 < kneeThreshold ? kneeCurve(1, k) : lin(yKneeThresholdDb + desiredSlope * (0 - kneeThresholdDb));
  return Number((0.6 * -toDb(fullRange)).toFixed(3));
}

/** Narration limiter of the preview (soft knee). The export adds the same make-up to the voice gain. */
export const VOICE_PREVIEW_LIMITER = { thresholdDb: -1.5, kneeDb: 6, ratio: 12, attackSec: 0.003, releaseSec: 0.15 };
export const VOICE_PREVIEW_MAKEUP_DB = webAudioCompressorMakeupDb(
  VOICE_PREVIEW_LIMITER.thresholdDb,
  VOICE_PREVIEW_LIMITER.kneeDb,
  VOICE_PREVIEW_LIMITER.ratio
);

/** Clip-audio limiter of the preview (hard knee at the ceiling); its make-up is taken back out after it. */
export const FOLEY_PREVIEW_LIMITER = {
  thresholdDb: FOLEY_LIMITER_CEILING_DB,
  kneeDb: 0,
  ratio: 20,
  attackSec: 0.003,
  releaseSec: 0.1,
};
export const FOLEY_PREVIEW_MAKEUP_DB = webAudioCompressorMakeupDb(
  FOLEY_PREVIEW_LIMITER.thresholdDb,
  FOLEY_PREVIEW_LIMITER.kneeDb,
  FOLEY_PREVIEW_LIMITER.ratio
);

// ---------------------------------------------------------------------------------------------------------------
// Clip audio level over time (auto-ducking)
// ---------------------------------------------------------------------------------------------------------------

export interface FoleyLevelClip {
  id?: string;
  clipNumber?: number;
  start: number;
  end: number;
  foleyVolume?: number;
  customVolumeSet?: boolean;
  audioMuted?: boolean;
  narrationSegment?: string;
}

export interface FoleyLevelSettings {
  autoDuckingEnabled: boolean;
  foleyHighPct: number;
  foleyDuckedPct: number;
  /** Timeline second the narration enters. */
  voiceStartSec: number;
  /** Caption cues on the timeline (a clip without narration text is ducked only while one is on screen). */
  captions?: ReadonlyArray<{ start: number; end: number; text?: string }>;
}

export function isBrandClip(clip: { id?: string; clipNumber?: number }): boolean {
  const n = Number(clip?.clipNumber);
  return n === 0 || n === 999 || clip?.id === 'fixed-doc-intro' || clip?.id === 'fixed-doc-outro';
}

/** true when this clip's own `foleyVolume` rules (set by hand), false when the two foley sliders do. */
export function isClipFoleyVolumeExplicit(clip: FoleyLevelClip): boolean {
  if (clip.customVolumeSet) return true;
  return typeof clip.foleyVolume === 'number' && clip.foleyVolume !== defaultClipFoleyPct(clip);
}

/** Whether the narrator counts as speaking at timeline second `t` over this clip. */
export function isNarratorSpeakingOverClip(clip: FoleyLevelClip, t: number, s: FoleyLevelSettings): boolean {
  if (t < s.voiceStartSec) return false;
  if ((Number(clip.clipNumber) <= 1 || isBrandClip(clip)) && s.voiceStartSec > 0) return false;
  if (String(clip.narrationSegment || '').trim()) return true;
  const caps = s.captions || [];
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i];
    if (t >= cap.start && t <= cap.end && String(cap.text || '').trim()) return true;
  }
  return false;
}

/**
 * Level of a clip's audio (stored percentage, before its fades) at timeline second `t`.
 * Single source of truth for the preview and for the export request.
 */
export function resolveClipFoleyLevelPct(clip: FoleyLevelClip, t: number, s: FoleyLevelSettings): number {
  if (clip.audioMuted) return 0;
  const own = typeof clip.foleyVolume === 'number' ? clip.foleyVolume : undefined;
  let pct: number;
  if (isBrandClip(clip)) {
    pct = own ?? 100;
  } else if (!s.autoDuckingEnabled || isClipFoleyVolumeExplicit(clip)) {
    pct = own ?? defaultClipFoleyPct(clip);
  } else {
    pct = isNarratorSpeakingOverClip(clip, t, s) ? s.foleyDuckedPct : s.foleyHighPct;
  }
  return Math.max(0, Math.min(100, Number(pct) || 0));
}

export interface FoleyLevelSegment {
  /** Seconds from the start of the clip on the timeline. */
  startSec: number;
  /** Linear gain 0-1 (stored percentage / 100). */
  volume: number;
}

/**
 * The clip's level as constant stretches over its own duration (seconds from the clip start), for the export.
 * One stretch for almost every clip; several only where the level changes while the clip is on screen.
 */
export function buildClipFoleyLevelSegments(clip: FoleyLevelClip, s: FoleyLevelSettings): FoleyLevelSegment[] {
  const dur = Math.max(0, clip.end - clip.start);
  const cuts = new Set<number>([0]);
  const addCut = (timelineSec: number) => {
    const local = timelineSec - clip.start;
    if (local > 0.05 && local < dur - 0.05) cuts.add(Number(local.toFixed(3)));
  };
  // The level only moves while the clip is on screen when the two foley sliders rule it
  const followsSliders =
    !clip.audioMuted && !isBrandClip(clip) && s.autoDuckingEnabled && !isClipFoleyVolumeExplicit(clip);
  if (followsSliders) {
    addCut(s.voiceStartSec);
    if (!String(clip.narrationSegment || '').trim()) {
      for (const cap of s.captions || []) {
        if (cap.end <= clip.start || cap.start >= clip.end) continue;
        addCut(cap.start);
        addCut(cap.end);
      }
    }
  }
  const sorted = Array.from(cuts).sort((a, b) => a - b);
  const out: FoleyLevelSegment[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i];
    const to = i + 1 < sorted.length ? sorted[i + 1] : dur;
    const mid = clip.start + (from + to) / 2;
    const volume = Number((resolveClipFoleyLevelPct(clip, mid, s) / 100).toFixed(4));
    if (out.length > 0 && Math.abs(out[out.length - 1].volume - volume) < 0.0005) continue;
    out.push({ startSec: from, volume });
  }
  return out.length > 0 ? out : [{ startSec: 0, volume: 0 }];
}

/**
 * Intro Opción B (the 8s Intro in the middle of the timeline): the songs never sound during the Intro. They fade
 * out just before it, stop, and resume right after it from the point where they stopped, fading back in.
 * The editor preview and the export (render-ffmpeg) both use these, so they sound the same.
 */
export const INTRO_MUSIC_FADE_SEC = 1.5;

/**
 * Intro Opción B: the clip in front of the Intro fades to black and to silence (picture and its own sound), and
 * the Intro then fades in, picture and sound (user request 2026-11-26). Opción A (Intro at 00:00) is not
 * affected. The editor preview and the export (render-ffmpeg) both use these.
 */
export const PRE_INTRO_CLIP_FADE_OUT_SEC = 1;
export const MID_INTRO_FADE_IN_SEC = 1;

/**
 * A documentary without Outro ends on its last clip: that clip's own sound fades out over this long, together
 * with its picture, instead of stopping dead. The editor preview and the export (render-ffmpeg) both use it.
 */
export const END_WITHOUT_OUTRO_FADE_OUT_SEC = 1;

export type MidTimelineIntroWindow = { startSec: number; endSec: number } | null | undefined;

const isUsableIntroWindow = (intro: MidTimelineIntroWindow): intro is { startSec: number; endSec: number } =>
  !!intro && Number.isFinite(intro.startSec) && Number.isFinite(intro.endSec) && intro.endSec - intro.startSec > 0.05;

/** Second of the song's file heard at `timelineSec`: the part of its block covered by the Intro is not consumed. */
export function musicSourceSecAtTimeline(
  timelineSec: number,
  trackStartSec: number,
  intro: MidTimelineIntroWindow
): number {
  const raw = Math.max(0, timelineSec - trackStartSec);
  if (!isUsableIntroWindow(intro)) return raw;
  const covered = Math.max(
    0,
    Math.min(timelineSec, intro.endSec) - Math.max(trackStartSec, intro.startSec)
  );
  return Math.max(0, raw - covered);
}

/** Gain (0–1) of the songs around the Intro: linear fade out before it, silence during it, fade in after it. */
export function introMusicGainAtTimeline(timelineSec: number, intro: MidTimelineIntroWindow): number {
  if (!isUsableIntroWindow(intro)) return 1;
  const F = INTRO_MUSIC_FADE_SEC;
  if (timelineSec < intro.startSec) return Math.min(1, (intro.startSec - timelineSec) / F);
  if (timelineSec < intro.endSec) return 0;
  return Math.min(1, (timelineSec - intro.endSec) / F);
}
