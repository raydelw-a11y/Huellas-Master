// Gancho (Opción C del Intro Oficial): un tráiler corto al principio del video, antes del Intro, hecho de piezas
// sueltas — planos de las escenas del documental, pantallas negras, frases de voz, efectos de cine, música y
// palabras grandes. Empieza despacio y sube de intensidad hasta un golpe final; después entra el Intro y el
// documental arranca con la voz, sin apertura muda.
//
// Este archivo es lo que comparten la página y el servidor: las piezas, su limpieza y el plan que las coloca
// la primera vez a partir del guion. El reloj del documental (voz, subtítulos, canciones, capítulos) no cuenta
// el gancho: el gancho va delante y su duración se suma solo al video final.

/** Valor de `promptConfig.UBICACION_INTRO_MARCA` para la Opción C. */
export const INTRO_PLACEMENT_HOOK = 'INTRO_POST_GANCHO';

/** True when the documentary opens with a gancho (Opción C). */
export function isHookIntroPlacement(docOrCfg: any): boolean {
  const cfg = docOrCfg?.promptConfig ?? docOrCfg;
  return cfg?.UBICACION_INTRO_MARCA === INTRO_PLACEMENT_HOOK;
}

export const HOOK_FPS = 30;
/** Largest gancho the page lets build (seconds) */
export const HOOK_MAX_SEC = 60;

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

/** A big word on screen (the climax carries a few of them). */
export interface HookWordPiece {
  id: string;
  text: string;
  startSec: number;
  durSec: number;
}

/** The gancho's script, as Gemini writes it (or as edited on the page). */
export interface HookRecipe {
  /** Spoken lines, in order: the first one calm over the opening, the last one an open question */
  lines: Array<{ text: string; display?: string; clips: number[] }>;
  /** Two or three scenes for the slow opening */
  opening: number[];
  /** Scenes of the fast run at the end */
  burst: number[];
  /** Big words of the climax */
  words: string[];
  /** Order in English for the gancho's own song */
  musicPrompt?: string;
}

export interface HookBlock {
  version: 1;
  video: HookVideoPiece[];
  audio: HookAudioPiece[];
  words: HookWordPiece[];
  recipe?: HookRecipe;
  /** Documentary whose scenes are used when it is not this one (tests) */
  scenesFrom?: string;
  /** True once a piece was changed by hand: building it again from the script asks first */
  editedByHand?: boolean;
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
    const durSec = hookFrameSec(clamp(num(p?.durSec, 0), 0, 20));
    if (!(durSec >= 1 / HOOK_FPS)) continue;
    const clip = Math.round(num(p?.clip, 0));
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
    words.push({ id: String(w?.id || newHookId('w')), text, startSec: r3(clamp(num(w?.startSec, 0), 0, Math.max(0, total))), durSec });
  }
  audio.sort((a, b) => a.startSec - b.startSec);
  words.sort((a, b) => a.startSec - b.startSec);
  return {
    version: 1,
    video,
    audio,
    words,
    ...(raw?.recipe ? { recipe: normalizeHookRecipe(raw.recipe) } : {}),
    ...(raw?.scenesFrom ? { scenesFrom: String(raw.scenesFrom).slice(0, 80) } : {}),
    ...(raw?.editedByHand ? { editedByHand: true } : {}),
    updatedAt: num(raw?.updatedAt, Date.now()),
  };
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
  return {
    lines,
    opening: keep(raw?.opening).slice(0, 4),
    burst: keep(raw?.burst).slice(0, 14),
    words: (Array.isArray(raw?.words) ? raw.words : [])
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

/**
 * Lays a script out as pieces, the first time. The shape is fixed: a calm opening of two or three long shots
 * with the first line, a rise of shorter and shorter shots with the middle lines and black beats between
 * them, and a fast run of very short shots with the big words that ends on one hit and black.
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

  const pushShot = (clip: number, wantSec: number, role: 'body' | 'burst', act: 1 | 2 | 3, extra: Partial<HookVideoPiece> = {}) => {
    const durSec = hookFrameSec(wantSec);
    const win = windowFor(clip, durSec, role);
    // A scene shorter than the shot is slowed down to fill it
    const speed = win.srcDurSec < durSec - 0.02 ? r3(clamp(win.srcDurSec / durSec, 0.25, 1)) : 1;
    video.push({ id: newHookId('v'), type: 'clip', clip, fromSec: r3(win.fromSec), durSec, speed, volume: 0, act, ...extra });
    used.add(clip);
    t = r3(t + durSec);
  };
  const pushBlack = (sec: number, act: 1 | 2 | 3) => {
    const durSec = hookFrameSec(sec);
    video.push({ id: newHookId('v'), type: 'black', durSec, act });
    t = r3(t + durSec);
  };
  const sfx = (kind: HookSfxKind, at: number, volume: number, extra: Partial<HookAudioPiece> = {}) => {
    audio.push({ id: newHookId('a'), kind: 'sfx', sfx: kind, startSec: r3(Math.max(0, at)), volume: r3(volume), pan: 0, ...extra });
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
  const fresh = (list: number[]) => list.filter((n) => !used.has(n));

  // ACT 1 — the calm opening: long shots, a low drop, the first line spoken without hurry
  const line0 = recipe.lines[0];
  const openPool = [...recipe.opening, ...(line0?.clips || [])].filter((n, i, a) => a.indexOf(n) === i);
  const openDurs = [3.4, 2.8, 2.4];
  const voice0Dur = voice[0]?.durSec || 0;
  const voice0At = 1.2;
  const openNeed = voice0Dur > 0 ? voice0At + voice0Dur + 0.5 : 0;
  const openShots = openPool.slice(0, Math.max(2, Math.min(3, openPool.length)));
  let openPlanned = openShots.map((_, i) => openDurs[i] ?? 3);
  let openSum = openPlanned.reduce((a, b) => a + b, 0);
  if (openShots.length > 0 && openSum < openNeed) {
    // The line is longer than the shots: the last ones stretch (up to 5.5 s each) to hold it
    let missing = openNeed - openSum;
    for (let i = openPlanned.length - 1; i >= 0 && missing > 0.01; i--) {
      const add = Math.min(missing, 5.5 - openPlanned[i]);
      if (add > 0) {
        openPlanned[i] += add;
        missing -= add;
      }
    }
    openSum = openPlanned.reduce((a, b) => a + b, 0);
  }
  openShots.forEach((clip, i) => pushShot(clip, openPlanned[i], 'body', 1, i === 0 ? { fadeInSec: 0.8 } : {}));
  if (openShots.length > 0) {
    sfx('subdrop', 0.05, 0.55, { sfxDurSec: 2.4 });
    say(0, voice0At);
  }

  // ACT 2 — the rise: every line gets shorter shots than the one before, with a black beat and a hit in front
  const middle = recipe.lines.map((l, i) => ({ l, i })).slice(1);
  const act2Shots = middle.length;
  middle.forEach(({ l, i }, k) => {
    const v = voice[i];
    if (!v) return;
    const blackSec = 0.4;
    sfx('hit', t, 0.6 + 0.1 * k, { pan: k % 2 === 0 ? -0.25 : 0.25 });
    pushBlack(blackSec, 2);
    const lineStart = t;
    say(i, lineStart + 0.15);
    const need = hookFrameSec(v.durSec + 0.45);
    // Shots of this line: 2.2 s on the first line of the rise down to 1.3 s on the last
    const shotSec = act2Shots > 1 ? 2.2 - (0.9 * k) / (act2Shots - 1) : 1.8;
    let pool = fresh(l.clips);
    if (pool.length === 0) pool = fresh([...recipe.burst].reverse());
    let covered = 0;
    let shotIdx = 0;
    while (covered < need - 0.01 && pool.length > 0) {
      const left = need - covered;
      // The last shot takes what is left (never a sliver: a remainder under 0.7 s goes to the shot before)
      let d = pool.length === 1 || left < shotSec + 0.7 ? left : shotSec;
      d = Math.max(0.5, d);
      const clip = pool.shift() as number;
      if (shotIdx > 0 && shotIdx % 2 === 0) sfx('whoosh', t, 0.5, { pan: shotIdx % 4 === 0 ? 1 : -1 });
      pushShot(clip, d, 'body', 2);
      covered += d;
      shotIdx += 1;
    }
  });

  // ACT 3 — the climax: a riser into a run of shots that get shorter and shorter, a hit on every cut, the big
  // words over it, and one last blow into black
  const burstPool = fresh(recipe.burst).slice(0, 10);
  const burstStart = t;
  if (burstPool.length > 0) {
    const n = burstPool.length;
    const first = 0.8;
    const last = 0.34;
    sfx('riser', Math.max(0, burstStart - 2.4), 0.8, { sfxDurSec: Math.min(2.4, Math.max(0.6, burstStart)) });
    burstPool.forEach((clip, k) => {
      const d = n > 1 ? first * Math.pow(last / first, k / (n - 1)) : first;
      sfx('hit', t, r3(0.6 + (0.4 * k) / Math.max(1, n - 1)), { pan: k % 2 === 0 ? -0.35 : 0.35, ...(k % 3 === 2 ? { metal: true } : {}) });
      pushShot(clip, d, 'burst', 3);
    });
    const burstEnd = t;
    const shown = recipe.words.slice(0, 5);
    if (shown.length > 0) {
      const span = (burstEnd - burstStart) / shown.length;
      shown.forEach((text, k) => {
        words.push({ id: newHookId('w'), text, startSec: r3(hookFrameSec(burstStart + span * k)), durSec: r3(hookFrameSec(Math.max(0.3, span - 0.04))) });
      });
    }
  }
  // The end: one blow, black and silence before the Intro
  const endAt = t;
  sfx('boom', endAt, 1);
  sfx('braam', endAt, 0.7, { sfxDurSec: 2 });
  pushBlack(1.6, 3);

  const total = t;
  audio.push({
    id: newHookId('a'),
    kind: 'music',
    startSec: 0,
    volume: 0.9,
    durSec: r3(Math.max(1, endAt + 0.5)),
    fromSec: 0,
    fadeInSec: 1.5,
    fadeOutSec: 0.5,
  });
  return normalizeHookBlock({
    version: 1,
    video,
    audio,
    words,
    recipe,
    ...(opts.scenesFrom ? { scenesFrom: opts.scenesFrom } : {}),
    updatedAt: Date.now(),
    _total: total,
  });
}

/** Hook's seconds as mm:ss.d */
export function formatHookClock(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}
