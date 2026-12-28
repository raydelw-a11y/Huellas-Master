// Gancho (Opción C del Intro Oficial): una apertura corta al principio del video, antes del Intro, hecha de
// piezas sueltas — planos de las escenas del documental, pantallas negras, frases de voz, sonido ambiente,
// música y texto en pantalla. Es tranquilo (no es el tráiler de Viral Clips): unos segundos de solo imagen,
// planos largos que se funden entre sí, tres frases dichas con calma, una progresión con el año en una esquina
// y una sola palabra al final; se va a negro, queda un silencio breve y entra el Intro. El documental arranca
// después con la voz, sin apertura muda.
//
// Este archivo es lo que comparten la página y el servidor: las piezas, su limpieza y el plan que las coloca
// la primera vez a partir del guion. El reloj del documental (voz, subtítulos, canciones, capítulos) no cuenta
// el gancho: el gancho va delante y su duración se suma solo al video final.

import { captionTextWords, spellOutCaptionTextNumbers } from './viralClipCuts';

/** Valor de `promptConfig.UBICACION_INTRO_MARCA` para la Opción C. */
export const INTRO_PLACEMENT_HOOK = 'INTRO_POST_GANCHO';

/** True when the documentary opens with a gancho (Opción C). */
export function isHookIntroPlacement(docOrCfg: any): boolean {
  const cfg = docOrCfg?.promptConfig ?? docOrCfg;
  return cfg?.UBICACION_INTRO_MARCA === INTRO_PLACEMENT_HOOK;
}

/**
 * `promptConfig` switch of the gancho (true = it goes in front of the video, false = left out; missing = on). Like the
 * Intro / Outro switches: turning it off leaves the documentary's clock as it is, the preview does not play it first and
 * the export does not put it in front.
 */
export const SHOW_HOOK_KEY = 'MOSTRAR_GANCHO';

/** True when the documentary is Opción C and its gancho is switched on. */
export function isHookBlockShown(doc: any): boolean {
  return isHookIntroPlacement(doc) && doc?.promptConfig?.[SHOW_HOOK_KEY] !== false;
}

export const HOOK_FPS = 30;
/** Largest gancho the page lets build (seconds) */
export const HOOK_MAX_SEC = 75;
/** A shot of one of the documentary's scenes lasts this at most */
const HOOK_SHOT_MAX_SEC = 20;
/** From this number on, a «scene» is a video of the gancho's own, made outside the app (server/hookOwnVideo.ts) */
export const HOOK_OWN_CLIP_FROM = 9001;
export const isHookOwnClip = (clip: any): boolean => Number(clip) >= HOOK_OWN_CLIP_FROM && Number(clip) <= 99999;
/** How long a picture piece may last: a video of the gancho's own can be the whole gancho */
export const hookPieceMaxSec = (piece: { type?: string; clip?: number } | null | undefined): number =>
  piece?.type !== 'black' && isHookOwnClip(piece?.clip) ? HOOK_MAX_SEC : HOOK_SHOT_MAX_SEC;

export type HookSfxKind = 'boom' | 'hit' | 'riser' | 'whoosh' | 'braam' | 'subdrop';
export const HOOK_SFX_KINDS: HookSfxKind[] = ['boom', 'hit', 'riser', 'whoosh', 'braam', 'subdrop'];
export const HOOK_SFX_LABEL: Record<HookSfxKind, string> = {
  boom: 'Golpe grave',
  hit: 'Impacto',
  riser: 'Subida de tensión',
  whoosh: 'Silbido de corte',
  braam: 'Bramido',
  subdrop: 'Caída de graves',
};

/** A piece of picture. Pieces play one after another; the gancho lasts what they add up to. */
export interface HookVideoPiece {
  id: string;
  type: 'clip' | 'black';
  /** Scene of the documentary (its clip number) */
  clip?: number;
  /** Second of the scene's file where the shot starts */
  fromSec?: number;
  /** Seconds on screen */
  durSec: number;
  /** 1 = as filmed; 0.5 = half speed */
  speed?: number;
  /** The scene's own sound, 0–1 (0 = silent) */
  volume?: number;
  /** Picture fades from / to black, seconds */
  fadeInSec?: number;
  fadeOutSec?: number;
  /** Seconds this shot takes to dissolve in over the shot before it (which keeps running underneath) */
  mixInSec?: number;
  /** 1 calm opening · 2 rise · 3 climax (sets how much of the provisional music plays under it) */
  act?: 1 | 2 | 3;
}

/** A piece of sound, placed on the gancho's own clock. */
export interface HookAudioPiece {
  id: string;
  kind: 'voice' | 'sfx' | 'music';
  /** Voice and music: where they start. Effects: the instant they strike (a riser starts here and ends `sfxDurSec` later) */
  startSec: number;
  /** 0–1.5 */
  volume: number;
  // Voice
  text?: string;
  /** What is written on screen when it differs from what is said (figures as digits) */
  display?: string;
  /** File of the spoken line (set by the Mac once the voice exists) */
  voiceKey?: string;
  durSec?: number;
  // Effect
  sfx?: HookSfxKind;
  /** Riser, braam and sub drop: how long they last */
  sfxDurSec?: number;
  /** -1 left … 1 right */
  pan?: number;
  metal?: boolean;
  // Music
  /** Second of the song where it starts playing */
  fromSec?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

/** Text on screen: the word in the middle of the frame, or a small label (a year) in a corner. */
export interface HookWordPiece {
  id: string;
  text: string;
  startSec: number;
  durSec: number;
  /** 'corner' = small, top right (the year of a shot). Absent = the word in the middle */
  place?: 'corner';
}

/** The gancho's script, as Gemini writes it (or as edited on the page). */
export interface HookRecipe {
  /** Spoken lines, in order: all calm, the last one an open question */
  lines: Array<{ text: string; display?: string; clips: number[] }>;
  /** The scene (or two) of the silent start: an object or a gesture, before any voice */
  opening: number[];
  /** Scenes of the same kind of view moving forward in time, each with the year shown in a corner */
  progress: Array<{ clip: number; label: string }>;
  /** Spare scenes, used when a line runs out of its own */
  burst: number[];
  /** The word at the end (only the first one is shown) */
  words: string[];
  /** Order in English for the gancho's own song */
  musicPrompt?: string;
}

/** A quiet break applied ONLY to the music mix (never modifying the song file or voice/effects), pinned to the hook clock. */
export interface HookMusicSilence {
  id: string;
  /** Start second on the gancho's clock */
  fromSec: number;
  /** End second on the gancho's clock */
  toSec: number;
  /** Smooth cosine entry/exit fade duration in seconds (1.6–2.0 s, default 1.8 s) */
  fadeSec?: number;
  /** Target attenuation in dB (6–36 dB, default 20 dB) */
  dropDb?: number;
}

export interface HookBlock {
  version: 1;
  video: HookVideoPiece[];
  audio: HookAudioPiece[];
  words: HookWordPiece[];
  recipe?: HookRecipe;
  /** Song prompt kept directly on the hook so own-video hooks (without a script recipe) keep it visible and saved */
  musicPrompt?: string;
  /** Music-only silence breaks pinned to the gancho's clock */
  musicSilences?: HookMusicSilence[];
  /** Documentary whose scenes are used when it is not this one (tests) */
  scenesFrom?: string;
  /** True once a piece was changed by hand: building it again from the script asks first */
  editedByHand?: boolean;
  /** True = the spoken lines are NOT written on screen (by default they are, as the documentary's subtitles) */
  captionsOff?: boolean;
  /** True = the channel's gold logo gets a soft dark edge while this gancho plays (pale pictures, as a paper mural) */
  logoEdge?: boolean;
  updatedAt: number;
}

const num = (v: any, fb: number) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Seconds snapped to whole frames */
export const hookFrameSec = (sec: number) => Math.round(sec * HOOK_FPS) / HOOK_FPS;
const r3 = (v: number) => Number(v.toFixed(3));

let hookIdSeq = 0;
export function newHookId(prefix: string): string {
  hookIdSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${hookIdSeq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** Seconds the gancho lasts: its picture pieces one after another. */
export function hookDurationSec(hook: Pick<HookBlock, 'video'> | null | undefined): number {
  if (!hook || !Array.isArray(hook.video)) return 0;
  return r3(hook.video.reduce((acc, p) => acc + Math.max(0, num(p?.durSec, 0)), 0));
}

/** Where each picture piece starts. */
export function hookVideoStarts(video: HookVideoPiece[]): number[] {
  const out: number[] = [];
  let t = 0;
  for (const p of video) {
    out.push(r3(t));
    t += Math.max(0, num(p.durSec, 0));
  }
  return out;
}

/**
 * When the channel's logo shows during the gancho (top left, as in the documentary): it comes in with the first
 * shot and goes out with the last one, so it is never on the gancho's black. Null = the gancho has no shot.
 */
export function hookLogoWindow(
  hook: Pick<HookBlock, 'video'> | null | undefined,
  fadeInSec = 1.5
): { startSec: number; endSec: number; fadeInSec: number; fadeOutSec: number } | null {
  if (!hook || !Array.isArray(hook.video) || hook.video.length === 0) return null;
  const starts = hookVideoStarts(hook.video);
  const shots = hook.video.map((p, k) => ({ p, k })).filter(({ p }) => p.type === 'clip');
  if (shots.length === 0) return null;
  const first = shots[0];
  const last = shots[shots.length - 1];
  const startSec = starts[first.k];
  const endSec = r3(starts[last.k] + Math.max(0, num(last.p.durSec, 0)));
  if (endSec - startSec < 0.2) return null;
  const span = endSec - startSec;
  const fadeIn = Math.min(Math.max(0, fadeInSec), span / 2);
  const lastFade = Math.max(0, num(last.p.fadeOutSec, 0));
  const fadeOut = Math.min(lastFade > 0.1 ? lastFade : 1, span / 2);
  return { startSec, endSec, fadeInSec: r3(fadeIn), fadeOutSec: r3(fadeOut) };
}

/** The logo's strength (0–1) at second `t` of the gancho, following hookLogoWindow. */
export function hookLogoAlphaAt(win: ReturnType<typeof hookLogoWindow>, t: number): number {
  if (!win || t < win.startSec || t > win.endSec) return 0;
  const inA = win.fadeInSec > 0.01 ? (t - win.startSec) / win.fadeInSec : 1;
  const outA = win.fadeOutSec > 0.01 ? (win.endSec - t) / win.fadeOutSec : 1;
  return Math.max(0, Math.min(1, inA, outA));
}

/** Natural length of an effect once it strikes (what the lane draws and the preview plays). */
export function hookSfxSpan(piece: Pick<HookAudioPiece, 'sfx' | 'sfxDurSec' | 'startSec'>): { startSec: number; durSec: number } {
  const t = num(piece.startSec, 0);
  switch (piece.sfx) {
    case 'boom':
      return { startSec: t, durSec: 3.6 };
    case 'riser':
      return { startSec: t, durSec: clamp(num(piece.sfxDurSec, 1.8), 0.3, 8) };
    case 'whoosh':
      return { startSec: t - 0.25, durSec: 0.5 };
    case 'braam':
      return { startSec: t, durSec: clamp(num(piece.sfxDurSec, 2.8), 0.8, 6) + 0.4 };
    case 'subdrop':
      return { startSec: t, durSec: clamp(num(piece.sfxDurSec, 1.6), 0.5, 5) };
    default:
      return { startSec: t, durSec: 1.3 };
  }
}

/** Where a sound piece sits on its lane. */
export function hookAudioSpan(piece: HookAudioPiece): { startSec: number; durSec: number } {
  if (piece.kind === 'sfx') return hookSfxSpan(piece);
  return { startSec: num(piece.startSec, 0), durSec: Math.max(0.1, num(piece.durSec, 1)) };
}

/**
 * How much of the provisional music plays along the gancho (the levels of server/trailerSound): the calm
 * opening carries only the drone, the rise adds pulse and chords, the climax everything; black pieces at the
 * very end are silence.
 */
export function hookScoreSections(hook: Pick<HookBlock, 'video'>): Array<{ startSec: number; endSec: number; level: number }> {
  const starts = hookVideoStarts(hook.video);
  const out: Array<{ startSec: number; endSec: number; level: number }> = [];
  const lastShot = (() => {
    for (let i = hook.video.length - 1; i >= 0; i--) if (hook.video[i].type === 'clip') return i;
    return -1;
  })();
  let act2Seen = 0;
  const act2Total = hook.video.filter((p) => (p.act || 2) === 2 && p.type === 'clip').length;
  let lastLevel = 1;
  hook.video.forEach((p, i) => {
    const act = p.act || 2;
    let level = act === 1 ? 1 : act === 3 ? 5 : 3;
    if (act === 2 && p.type === 'clip') {
      act2Seen += 1;
      level = act2Seen <= Math.ceil(act2Total / 2) ? 2 : 3;
    }
    if (act === 3 && p.type === 'clip') level = i >= lastShot - 3 ? 5 : 4;
    // A black beat between shots keeps the music where it was; only the black at the very end is silence
    if (p.type === 'black') level = lastLevel;
    if (i > lastShot) level = 0;
    lastLevel = level;
    const startSec = starts[i];
    const endSec = r3(startSec + p.durSec);
    const prev = out[out.length - 1];
    if (prev && prev.level === level) prev.endSec = endSec;
    else out.push({ startSec, endSec, level });
  });
  return out;
}

/** A gancho as it comes from a file or from the page, cleaned: nothing outside its limits, nothing malformed. */
export function normalizeHookBlock(raw: any): HookBlock {
  const video: HookVideoPiece[] = [];
  for (const p of Array.isArray(raw?.video) ? raw.video : []) {
    const type = p?.type === 'black' ? 'black' : 'clip';
    const clip = Math.round(num(p?.clip, 0));
    const durSec = hookFrameSec(clamp(num(p?.durSec, 0), 0, hookPieceMaxSec({ type, clip })));
    if (!(durSec >= 1 / HOOK_FPS)) continue;
    if (type === 'clip' && !(clip > 0)) continue;
    const act = p?.act === 1 || p?.act === 3 ? p.act : 2;
    video.push({
      id: String(p?.id || newHookId('v')),
      type,
      ...(type === 'clip'
        ? {
            clip,
            fromSec: r3(clamp(num(p?.fromSec, 0), 0, 600)),
            speed: r3(clamp(num(p?.speed, 1), 0.25, 2)),
            volume: r3(clamp(num(p?.volume, 0), 0, 1)),
          }
        : {}),
      durSec,
      fadeInSec: r3(clamp(num(p?.fadeInSec, 0), 0, Math.min(3, durSec))),
      fadeOutSec: r3(clamp(num(p?.fadeOutSec, 0), 0, Math.min(3, durSec))),
      ...(type === 'clip' && num(p?.mixInSec, 0) > 0.02 ? { mixInSec: r3(clamp(num(p?.mixInSec, 0), 0, Math.min(2, durSec))) } : {}),
      act,
    });
  }
  const total = video.reduce((a, p) => a + p.durSec, 0);
  const audio: HookAudioPiece[] = [];
  for (const p of Array.isArray(raw?.audio) ? raw.audio : []) {
    const kind = p?.kind === 'voice' || p?.kind === 'music' ? p.kind : p?.kind === 'sfx' ? 'sfx' : '';
    if (!kind) continue;
    const base = {
      id: String(p?.id || newHookId('a')),
      startSec: r3(clamp(num(p?.startSec, 0), -1, Math.max(0, total))),
      volume: r3(clamp(num(p?.volume, 1), 0, 1.5)),
    };
    if (kind === 'voice') {
      const text = String(p?.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const display = String(p?.display || '').replace(/\s+/g, ' ').trim();
      audio.push({
        ...base,
        kind,
        startSec: Math.max(0, base.startSec),
        text,
        ...(display && display !== text ? { display } : {}),
        ...(p?.voiceKey ? { voiceKey: String(p.voiceKey).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) } : {}),
        durSec: r3(clamp(num(p?.durSec, 0), 0, 30)),
      });
    } else if (kind === 'sfx') {
      const sfx = HOOK_SFX_KINDS.includes(p?.sfx) ? (p.sfx as HookSfxKind) : 'hit';
      audio.push({
        ...base,
        kind,
        sfx,
        ...(sfx === 'riser' || sfx === 'braam' || sfx === 'subdrop' ? { sfxDurSec: r3(clamp(num(p?.sfxDurSec, sfx === 'riser' ? 2.2 : sfx === 'braam' ? 2.4 : 1.6), 0.3, 8)) } : {}),
        pan: r3(clamp(num(p?.pan, 0), -1, 1)),
        ...(sfx === 'hit' && p?.metal ? { metal: true } : {}),
      });
    } else {
      audio.push({
        ...base,
        kind,
        startSec: Math.max(0, base.startSec),
        durSec: r3(clamp(num(p?.durSec, total), 0.5, HOOK_MAX_SEC)),
        fromSec: r3(clamp(num(p?.fromSec, 0), 0, 3600)),
        fadeInSec: r3(clamp(num(p?.fadeInSec, 0), 0, 10)),
        fadeOutSec: r3(clamp(num(p?.fadeOutSec, 0), 0, 10)),
      });
    }
  }
  const words: HookWordPiece[] = [];
  for (const w of Array.isArray(raw?.words) ? raw.words : []) {
    const text = String(w?.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const durSec = r3(clamp(num(w?.durSec, 0), 0, 10));
    if (!text || !(durSec > 0.05)) continue;
    words.push({
      id: String(w?.id || newHookId('w')),
      text,
      startSec: r3(clamp(num(w?.startSec, 0), 0, Math.max(0, total))),
      durSec,
      ...(w?.place === 'corner' ? { place: 'corner' as const } : {}),
    });
  }
  const musicSilences: HookMusicSilence[] = [];
  if (total > 0.5 && Array.isArray(raw?.musicSilences)) {
    for (const s of raw.musicSilences) {
      const fromSec = r3(clamp(num(s?.fromSec, 0), 0, Math.max(0, total - 0.5)));
      const toSec = r3(clamp(num(s?.toSec, fromSec + 6), fromSec + 0.5, total));
      if (!(toSec > fromSec + 0.2)) continue;
      const fadeSec = r3(clamp(num(s?.fadeSec, 1.8), 1.6, 2));
      const dropDb = r3(clamp(num(s?.dropDb, 20), 6, 36));
      musicSilences.push({
        id: String(s?.id || newHookId('ms')),
        fromSec,
        toSec,
        fadeSec,
        dropDb,
      });
      if (musicSilences.length >= 8) break;
    }
    musicSilences.sort((a, b) => a.fromSec - b.fromSec);
  }
  const musicPrompt = String(raw?.musicPrompt || '').trim().slice(0, 1200);
  audio.sort((a, b) => a.startSec - b.startSec);
  words.sort((a, b) => a.startSec - b.startSec);
  return {
    version: 1,
    video,
    audio,
    words,
    ...(raw?.recipe ? { recipe: normalizeHookRecipe(raw.recipe) } : {}),
    ...(musicPrompt ? { musicPrompt } : {}),
    ...(musicSilences.length > 0 ? { musicSilences } : {}),
    ...(raw?.scenesFrom ? { scenesFrom: String(raw.scenesFrom).slice(0, 80) } : {}),
    ...(raw?.editedByHand ? { editedByHand: true } : {}),
    ...(raw?.captionsOff ? { captionsOff: true } : {}),
    ...(raw?.logoEdge ? { logoEdge: true } : {}),
    updatedAt: num(raw?.updatedAt, Date.now()),
  };
}

const PAUSE_CUE_RE =
  /\?|\.{2,}|…|\b(silencio|pausa|nadie|missing|should be|nobody|wait|espera|desaparec|gone|empty|vac[ií]o|secreto|secret)\b/i;

/**
 * Proposes where the gancho's music should dip quietly based on the spoken voice lines:
 * prefers gaps between lines (>= 2.5 s) especially right after a line asking for a pause or mystery question.
 */
export function suggestHookMusicSilences(
  hook: Pick<HookBlock, 'audio' | 'video'> | null | undefined
): Array<{ fromSec: number; toSec: number; reason: string }> {
  if (!hook) return [];
  const total = hookDurationSec(hook);
  if (total < 6) return [];
  const voices = (Array.isArray(hook.audio) ? hook.audio : [])
    .filter((p) => p.kind === 'voice' && num(p.durSec, 0) > 0.2)
    .sort((a, b) => a.startSec - b.startSec);
  if (voices.length === 0) return [];

  const candidates: Array<{ fromSec: number; toSec: number; score: number; reason: string }> = [];
  for (let i = 0; i < voices.length - 1; i++) {
    const cur = voices[i];
    const next = voices[i + 1];
    const gapStart = Math.max(0, cur.startSec + num(cur.durSec, 0));
    const gapEnd = Math.min(total, next.startSec);
    const gap = gapEnd - gapStart;
    if (gap < 2.5) continue;
    const rawFrom = gapStart + 0.3;
    const rawTo = gapEnd - 0.3;
    const len = rawTo - rawFrom;
    const fromSec = len > 8 ? rawFrom + (len - 6) / 2 : rawFrom;
    const toSec = len > 8 ? fromSec + 6 : rawTo;
    const cue = PAUSE_CUE_RE.test(String(cur.text || ''));
    const score = (cue ? 10 : 0) + Math.min(gap, 8);
    const reason = cue
      ? `Pausa tras la frase ${i + 1} (pregunta o misterio).`
      : `Respiro natural entre la frase ${i + 1} y la ${i + 2}.`;
    candidates.push({ fromSec: r3(fromSec), toSec: r3(toSec), score, reason });
  }
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > 0) {
    return candidates.slice(0, 2).map(({ fromSec, toSec, reason }) => ({ fromSec, toSec, reason }));
  }

  const cueIdx = voices.findIndex((v) => PAUSE_CUE_RE.test(String(v.text || '')));
  const anchorIdx = cueIdx >= 0 ? cueIdx : Math.floor((voices.length - 1) / 2);
  const anchor = voices[anchorIdx];
  const rawStart = anchor.startSec + num(anchor.durSec, 0) + 0.4;
  const fromSec = r3(clamp(rawStart, 2, Math.max(2, total - 3.5)));
  const toSec = r3(clamp(fromSec + 6, fromSec + 1.5, Math.max(fromSec + 1.5, total - 2)));
  if (toSec <= fromSec + 1) return [];
  return [
    {
      fromSec,
      toSec,
      reason:
        cueIdx >= 0
          ? `Silencio sugerido tras la frase ${anchorIdx + 1} (pregunta o pausa).`
          : `Silencio sugerido tras la frase ${anchorIdx + 1}.`,
    },
  ];
}

/** 'en' when the gancho's lines read as English, else 'es' (counted by their most common short words). */
function hookLinesLang(text: string): 'es' | 'en' {
  const words = String(text || '').toLowerCase().match(/\p{L}+/gu) || [];
  const en = words.filter((w) => /^(the|and|of|in|on|to|an|was|were|is|their|they|with|before|while|what|into|still)$/.test(w)).length;
  const es = words.filter((w) => /^(el|la|los|las|de|del|que|y|en|un|una|por|con|se|su|sus|al|como|qué)$/.test(w)).length;
  return en > es ? 'en' : 'es';
}

export interface HookCaption {
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * The gancho's subtitles: every spoken line written on screen while it sounds, in the documentary's subtitle
 * style. One line each; a sentence longer than `maxChars` is cut into parts of similar length at a word
 * boundary, each shown for its share of the time. `textCase` and `plain` follow the documentary's settings
 * (`plain` = capitals without punctuation, as the 9:16 subtitles).
 */
export function hookCaptions(
  hook: Pick<HookBlock, 'audio' | 'captionsOff'> | null | undefined,
  opts: { maxChars?: number; textCase?: string; plain?: boolean; /** 'es' | 'en'; absent, read from the lines */ lang?: string } = {}
): HookCaption[] {
  if (!hook || hook.captionsOff) return [];
  const maxChars = Math.max(12, Math.round(num(opts.maxChars, 54)));
  const out: HookCaption[] = [];
  // Numbers go in words, as the documentary's captions (user, 12/18/2026: Video 35 showed "11 Spanish"):
  // years, the day of a date, money and percentages stay in digits. The language comes from the spoken lines.
  const lang = opts.lang || hookLinesLang(hook.audio.map((p) => (p.kind === 'voice' ? p.text : '')).join(' '));
  for (const p of hook.audio) {
    if (p.kind !== 'voice' || !(p.volume > 0.001)) continue;
    const dur = num(p.durSec, 0);
    if (!(dur > 0.2)) continue;
    let text = String(p.display || p.text || '').replace(/\s+/g, ' ').trim();
    // (heardKnown: the voice's own words are known, so a figure is written the way it is spoken)
    text = spellOutCaptionTextNumbers(text, lang, { sentenceStart: true, heardKnown: true });
    if (opts.plain) {
      text = captionTextWords(text, lang).join(' ').toLocaleUpperCase('es-ES');
    } else if (opts.textCase === 'uppercase') text = text.toLocaleUpperCase('es-ES');
    else if (opts.textCase === 'lowercase') text = text.toLocaleLowerCase('es-ES');
    if (!text) continue;
    const wordsList = text.split(' ');
    const parts = Math.max(1, Math.ceil(text.length / maxChars));
    const chunks: string[] = [];
    if (parts === 1) chunks.push(text);
    else {
      // Parts of similar length: a new one starts once the running length passes its share
      const target = text.length / parts;
      let cur = '';
      for (const w of wordsList) {
        if (cur && chunks.length < parts - 1 && cur.length + 1 + w.length > target + 3) {
          chunks.push(cur);
          cur = w;
        } else cur = cur ? `${cur} ${w}` : w;
      }
      if (cur) chunks.push(cur);
    }
    const totalChars = chunks.reduce((a, c) => a + c.length, 0) || 1;
    let t = Math.max(0, p.startSec);
    const end = t + dur + 0.25;
    chunks.forEach((c, i) => {
      const share = i === chunks.length - 1 ? end - t : (dur * c.length) / totalChars;
      out.push({ startSec: r3(t), endSec: r3(t + share), text: c });
      t += share;
    });
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

/** The script as it arrives (from Gemini or from the page), cleaned. `hasScene` says which scenes exist. */
export function normalizeHookRecipe(raw: any, hasScene: (n: number) => boolean = () => true, tidy: (t: string) => string = (t) => t): HookRecipe {
  const keep = (list: any): number[] => {
    const out: number[] = [];
    for (const v of Array.isArray(list) ? list : []) {
      const n = Math.round(Number(v));
      if (Number.isFinite(n) && n > 0 && hasScene(n) && !out.includes(n)) out.push(n);
    }
    return out;
  };
  const clean = (t: any) => tidy(String(t || '').replace(/\s+/g, ' ').trim());
  const lines = (Array.isArray(raw?.lines) ? raw.lines : [])
    .map((l: any) => {
      const text = clean(l?.text);
      // Figures on screen go without thousands separators ("3439", never "3,439")
      const display = clean(l?.display).replace(/(\d)[.,](?=\d{3}(?:\D|$))/g, '$1');
      return { text, ...(display && display !== text ? { display } : {}), clips: keep(l?.clips) };
    })
    .filter((l: any) => l.text)
    .slice(0, 6);
  const progress: Array<{ clip: number; label: string }> = [];
  for (const it of Array.isArray(raw?.progress) ? raw.progress : []) {
    const clip = Math.round(Number(it?.clip ?? it));
    if (!Number.isFinite(clip) || !(clip > 0) || !hasScene(clip) || progress.some((x) => x.clip === clip)) continue;
    progress.push({ clip, label: clean(it?.label ?? it?.year).toUpperCase().slice(0, 14) });
    if (progress.length >= 4) break;
  }
  // Gemini writes the last word as "word"; older scripts carry a list
  const wordList = [...(typeof raw?.word === 'string' ? [raw.word] : []), ...(Array.isArray(raw?.words) ? raw.words : [])];
  return {
    lines,
    opening: keep(raw?.opening).slice(0, 4),
    progress,
    burst: keep(raw?.burst).slice(0, 14),
    words: wordList
      .map((w: any) => clean(w).toUpperCase().slice(0, 22))
      .filter(Boolean)
      .slice(0, 6),
    ...(String(raw?.musicPrompt || '').trim() ? { musicPrompt: String(raw.musicPrompt).trim().slice(0, 900) } : {}),
  };
}

export interface HookPlanVoice {
  key: string;
  durSec: number;
}

/** Seconds of only picture and ambience before the first line */
export const HOOK_SILENT_OPEN_SEC = 3.5;
/** Seconds a shot takes to dissolve over the one before it (short: the tour cuts quickly, but never jumps) */
export const HOOK_DISSOLVE_SEC = 0.35;
/** The end: the last shot goes to black over this long, then this much black and silence before the Intro */
export const HOOK_END_FADE_SEC = 2.5;
export const HOOK_END_SILENCE_SEC = 1;
/** Seconds each quick shot of the tour stays on screen (about) */
const HOOK_TOUR_SHOT_SEC = 2.5;
/** Shots of the music-only moment of awe before the last line */
const HOOK_AWE_SHOT_SEC = 1.9;

/**
 * Lays a script out as pieces, the first time: a quick tour through the documentary of about a minute
 * (user, 12/06/2026: "un recorrido rápido por el documental, que despierte interés, curiosidad, asombro").
 * One striking scene alone for a few seconds; then every line over two to four quick shots of that part of the
 * story, which change every two or three seconds with a short dissolve (the line of the years over the scenes
 * that move forward in time, each with its year in a corner); before the last line a few seconds of the most
 * awe-inspiring scenes with only the music; after the last line the closing word over the last shot, which goes
 * to black; a short silence, and the Intro comes next. There are no hits between shots: the sound is the
 * scenes' own ambience, the voice and the music.
 *
 * `voice` holds the spoken lines in order (their real length decides how long each stretch is) and
 * `windowFor` says where inside a scene's file a shot of a given length is taken from.
 */
export function planHookBlock(
  recipeIn: HookRecipe,
  voice: HookPlanVoice[],
  windowFor: (clip: number, shotSec: number, role: 'body' | 'burst') => { fromSec: number; srcDurSec: number },
  opts: { scenesFrom?: string } = {}
): HookBlock {
  const recipe = normalizeHookRecipe(recipeIn);
  const video: HookVideoPiece[] = [];
  const audio: HookAudioPiece[] = [];
  const words: HookWordPiece[] = [];
  const used = new Set<number>();
  let t = 0;

  const pushShot = (clip: number, wantSec: number, act: 1 | 2 | 3, extra: Partial<HookVideoPiece> = {}, role: 'body' | 'burst' = 'body') => {
    const durSec = hookFrameSec(wantSec);
    const dissolve = video.length > 0 && video[video.length - 1].type === 'clip' ? Math.min(HOOK_DISSOLVE_SEC, durSec / 2) : 0;
    // The window leaves room for the shot to keep running under the next one's dissolve
    const win = windowFor(clip, durSec + HOOK_DISSOLVE_SEC, role);
    // A scene shorter than the shot is slowed down to fill it
    const speed = win.srcDurSec < durSec - 0.02 ? r3(clamp(win.srcDurSec / durSec, 0.25, 1)) : 1;
    video.push({
      id: newHookId('v'),
      type: 'clip',
      clip,
      fromSec: r3(win.fromSec),
      durSec,
      speed,
      // The scene's own sound is the gancho's ambience (low: the shots change often)
      volume: 0.3,
      act,
      ...(dissolve > 0.02 ? { mixInSec: r3(dissolve) } : {}),
      ...extra,
    });
    used.add(clip);
    const at = t;
    t = r3(t + durSec);
    return { at, durSec };
  };
  const pushBlack = (sec: number, act: 1 | 2 | 3) => {
    const durSec = hookFrameSec(sec);
    video.push({ id: newHookId('v'), type: 'black', durSec, act });
    t = r3(t + durSec);
  };
  const say = (lineIdx: number, at: number) => {
    const line = recipe.lines[lineIdx];
    const v = voice[lineIdx];
    if (!line || !v) return 0;
    audio.push({
      id: newHookId('a'),
      kind: 'voice',
      startSec: r3(at),
      volume: 1,
      text: line.text,
      ...(line.display ? { display: line.display } : {}),
      voiceKey: v.key,
      durSec: r3(v.durSec),
    });
    return v.durSec;
  };
  const fresh = (list: number[]) => list.filter((n, i, a) => !used.has(n) && a.indexOf(n) === i);
  const spare = () => fresh([...recipe.burst, ...recipe.opening, ...recipe.lines.flatMap((l) => l.clips)]);
  /** Quick shots that fill `needSec`: two to four of them, about HOOK_TOUR_SHOT_SEC each */
  const tourShots = (pool: number[], needSec: number, act: 1 | 2 | 3, maxShots = 4) => {
    const shots = Math.max(1, Math.min(pool.length, maxShots, Math.round(needSec / HOOK_TOUR_SHOT_SEC) || 1));
    const each = Math.max(1.6, needSec / shots);
    for (let k = 0; k < shots; k++) pushShot(pool[k], each, act);
  };

  const lineCount = Math.min(recipe.lines.length, voice.length);
  // The scenes that move forward in time go under a middle line (the second of the tour)
  const progressLine = recipe.progress.length >= 2 && lineCount >= 3 ? 1 : -1;
  // The tour rises (act 2); the moment of awe and the last line are the climax (act 3), where the song's peak
  // is placed (placeHookSong lines it up with the first act-3 shot)

  // 1. The opening: one striking scene with its own sound, the music coming in
  const openClip = recipe.opening[0] ?? recipe.lines[0]?.clips[0] ?? recipe.progress[0]?.clip;
  if (openClip) {
    pushShot(openClip, HOOK_SILENT_OPEN_SEC, 1, { fadeInSec: 0.8, volume: 0.45 });
    audio.push({ id: newHookId('a'), kind: 'sfx', sfx: 'subdrop', startSec: 0.05, volume: 0.22, pan: 0, sfxDurSec: 2.2 });
  }

  // 2. The tour: every line over the quick shots of its part of the documentary
  let lastVoiceEnd = t;
  for (let i = 0; i < lineCount; i++) {
    const v = voice[i];
    const isLast = i === lineCount - 1;
    // Before the last line: the moment of awe, the most spectacular scenes with only the music
    if (isLast && lineCount >= 3) {
      const awe = fresh(recipe.burst).slice(0, 4);
      awe.forEach((clip) => pushShot(clip, HOOK_AWE_SHOT_SEC, 3, {}, 'burst'));
    }
    const lineStart = t;
    const leadSec = 0.5;
    const voiceAt = lineStart + leadSec;
    say(i, voiceAt);
    lastVoiceEnd = voiceAt + v.durSec;
    const act = isLast ? 3 : 2;
    if (i === progressLine) {
      const steps = recipe.progress.filter((s) => !used.has(s.clip)).slice(0, 3);
      // The line is spoken over the first year; the years after it pass quickly with the music
      steps.forEach((step, k) => {
        const shot = pushShot(step.clip, k === 0 ? Math.max(2.6, leadSec + v.durSec + 0.4) : 2.3, act);
        if (step.label) {
          words.push({ id: newHookId('w'), text: step.label, place: 'corner', startSec: r3(hookFrameSec(shot.at + 0.4)), durSec: r3(hookFrameSec(Math.max(1, shot.durSec - 0.6))) });
        }
      });
      if (steps.length > 0) continue;
    }
    let pool = fresh(recipe.lines[i].clips);
    if (pool.length === 0) pool = spare();
    if (pool.length === 0) pool = [recipe.lines[i].clips[0] ?? openClip ?? 0].filter((n) => n > 0);
    if (!isLast) {
      // The line, and a breath before the next one
      tourShots(pool, hookFrameSec(leadSec + v.durSec + 0.9), act);
      continue;
    }
    // The last line: quick shots while it is said, then one long last shot that carries the closing word and
    // goes to black
    const closing = pool.length > 1 ? pool[pool.length - 1] : 0;
    const spoken = closing ? pool.slice(0, -1) : pool;
    if (closing) {
      tourShots(spoken, hookFrameSec(leadSec + v.durSec), 3, 3);
      pushShot(closing, 5.5, 3, { fadeOutSec: HOOK_END_FADE_SEC });
    } else {
      pushShot(spoken[0], hookFrameSec(leadSec + v.durSec + 5.5), 3, { fadeOutSec: HOOK_END_FADE_SEC });
    }
  }

  // 3. The closing word, small, over the last shot before it goes to black
  const picEnd = t;
  const word = recipe.words[0];
  if (word && picEnd - lastVoiceEnd > 1.2) {
    const at = hookFrameSec(lastVoiceEnd + 1.2);
    words.push({ id: newHookId('w'), text: word, startSec: r3(at), durSec: r3(hookFrameSec(Math.max(1.2, picEnd - at - 0.5))) });
  }
  // The end: black and silence before the Intro
  pushBlack(HOOK_END_SILENCE_SEC, 3);

  audio.push({
    id: newHookId('a'),
    kind: 'music',
    startSec: 0,
    volume: 0.8,
    durSec: r3(Math.max(1, picEnd)),
    fromSec: 0,
    fadeInSec: 1.5,
    fadeOutSec: HOOK_END_FADE_SEC + 0.4,
  });
  return normalizeHookBlock({
    version: 1,
    video,
    audio,
    words,
    recipe,
    ...(opts.scenesFrom ? { scenesFrom: opts.scenesFrom } : {}),
    updatedAt: Date.now(),
  });
}

/** Hook's seconds as mm:ss.d */
export function formatHookClock(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}
