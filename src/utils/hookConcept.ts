// Bespoke per-documentary hook concept (Option 1 — 100% artisanal per documentary, 12/20/2026).
// Instead of locking Gemini into a fixed template or closed list of presets, Gemini designs a unique
// cold-open concept tailored to THIS documentary's story, era, place, visuals and scenes (while seeing
// previous documentaries' hook concepts so it never repeats an idea). The concept is saved in
// data/hook-blocks/<docId>/concepto.json and shown in HookBlockPanel so the team can craft it bespoke.

import { jsonInAnswer } from './geminiJson';

export interface HookConceptBeat {
  timeRange: string;
  visual: string;
  textOnScreen?: string;
  voiceLine?: string;
  sound?: string;
  clips?: number[];
}

export interface HookConcept {
  /** Short evocative title for this bespoke hook concept */
  title: string;
  /** Free-form structural/narrative hook type invented for this story (not a closed preset) */
  hookType: string;
  /** Why this exact opening belongs only to this story, era and place */
  whyThisDoc: string;
  /** Bespoke visual/editing design: composition, framing, cards, color/light shifts, pacing, transitions */
  visualDevice: string;
  /** Bespoke sound design: voice tone(s), ambient sounds, silences, SFX and music direction */
  soundAndMusic: string;
  /** Special bespoke visual/graphic element to craft specifically for this documentary */
  customNotes?: string;
  /** Closing word or title card on screen before the Intro */
  closingWord?: string;
  /** Target duration in seconds */
  estimatedSec?: number;
  /** Beat-by-beat blueprint */
  beats: HookConceptBeat[];
}

export interface HookConceptRecord {
  concept?: HookConcept;
  at?: number;
  source?: 'gemini' | 'manual';
  error?: string;
  errorAt?: number;
}

export interface PriorHookSummary {
  docTitle: string;
  title?: string;
  hookType?: string;
  visualDevice?: string;
  openingLine?: string;
}

const cleanOneLine = (v: any, maxLen = 600): string =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);

/** Cleans and validates a bespoke hook concept from Gemini or manual input. */
export function normalizeHookConcept(raw: any): HookConcept | null {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanOneLine(raw.title || raw.titulo || raw.name, 120);
  const hookType = cleanOneLine(raw.hookType || raw.tipo || raw.type || raw.estructura, 140);
  const whyThisDoc = cleanOneLine(raw.whyThisDoc || raw.porQue || raw.reason || raw.justificacion, 600);
  const visualDevice = cleanOneLine(raw.visualDevice || raw.disenoVisual || raw.visualDesign || raw.visual, 900);
  const soundAndMusic = cleanOneLine(raw.soundAndMusic || raw.sonidoYMusica || raw.sound || raw.music, 900);
  const customNotes = cleanOneLine(raw.customNotes || raw.recursoEspecial || raw.specialElement || raw.notas, 700);
  const closingWord = cleanOneLine(raw.closingWord || raw.palabraFinal || raw.word, 60);
  const rawSec = Number(raw.estimatedSec ?? raw.durationSec ?? raw.duracionSeg);
  const estimatedSec = Number.isFinite(rawSec) && rawSec >= 15 && rawSec <= 90 ? Math.round(rawSec) : undefined;

  const rawBeats = Array.isArray(raw.beats)
    ? raw.beats
    : Array.isArray(raw.escaleta)
    ? raw.escaleta
    : Array.isArray(raw.bloques)
    ? raw.bloques
    : [];

  const beats: HookConceptBeat[] = rawBeats
    .map((b: any) => {
      if (!b || typeof b !== 'object') return null;
      const timeRange = cleanOneLine(b.timeRange || b.tiempo || b.time, 32);
      const visual = cleanOneLine(b.visual || b.imagen || b.escena || b.descripcion, 500);
      const textOnScreen = cleanOneLine(b.textOnScreen || b.textoEnPantalla || b.text, 160);
      const voiceLine = cleanOneLine(b.voiceLine || b.voz || b.linea || b.voice, 320);
      const sound = cleanOneLine(b.sound || b.sonido || b.audio, 240);
      const clips = Array.isArray(b.clips)
        ? b.clips
            .map((n: any) => Math.round(Number(n)))
            .filter((n: number) => Number.isFinite(n) && n > 0)
            .filter((n: number, i: number, arr: number[]) => arr.indexOf(n) === i)
            .slice(0, 8)
        : [];
      if (!visual && !voiceLine && !textOnScreen) return null;
      return {
        timeRange: timeRange || '—',
        visual: visual || '—',
        ...(textOnScreen ? { textOnScreen } : {}),
        ...(voiceLine ? { voiceLine } : {}),
        ...(sound ? { sound } : {}),
        ...(clips.length > 0 ? { clips } : {}),
      } as HookConceptBeat;
    })
    .filter((b: HookConceptBeat | null): b is HookConceptBeat => Boolean(b))
    .slice(0, 12);

  if (!title && !hookType && !visualDevice && beats.length === 0) return null;
  return {
    title: title || hookType || 'Concepto único de gancho',
    hookType: hookType || 'Apertura a medida',
    whyThisDoc: whyThisDoc || '',
    visualDevice: visualDevice || '',
    soundAndMusic: soundAndMusic || '',
    ...(customNotes ? { customNotes } : {}),
    ...(closingWord ? { closingWord } : {}),
    ...(estimatedSec ? { estimatedSec } : {}),
    beats,
  };
}

/** Parses Gemini's response containing `{"conceptoGancho": {...}}`. */
export function parseHookConceptAnswer(rawText: string): HookConcept | null {
  const txt = String(rawText || '');
  if (!/\{[\s\S]*\}/.test(txt)) return null;
  // (a concept without its key has a title or a type of its own: one of its beats does not)
  const parsed = jsonInAnswer(txt, (v) =>
    [v.conceptoGancho, v.concepto_gancho, v.hookConcept].some((c) => c && typeof c === 'object') ||
    Boolean(v.title || v.titulo || v.hookType || v.tipo)
  );
  if (!parsed) throw new Error('Gemini devolvió un concepto de gancho que no se pudo leer.');
  const inner =
    parsed && typeof parsed === 'object'
      ? parsed.conceptoGancho || parsed.concepto_gancho || parsed.hookConcept || parsed
      : null;
  return normalizeHookConcept(inner);
}

/**
 * Single-line creative-director prompt asking Gemini to invent a 100% bespoke hook type & visual/sound design
 * for THIS specific documentary (no fixed templates), passing prior documentaries' hooks so none repeats.
 */
export function buildHookConceptOrder(opts: {
  title: string;
  era?: string;
  place?: string;
  topic?: string;
  storyExcerpt?: string;
  designSummary?: string;
  isEnglishDoc: boolean;
  scenes?: Array<{ clip: number; still?: boolean; image: string; voice?: string }>;
  priorHooks?: PriorHookSummary[];
  trailerLines?: string[];
  brandSafetyRule?: string;
}): string {
  const clean = (t: any) => String(t || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  const title = clean(opts.title).replace(/^video\s*\d+\s*[—–:-]?\s*/i, '');
  const langLabel = opts.isEnglishDoc ? 'natural American English' : 'neutral Latin American Spanish';
  const scenes = Array.isArray(opts.scenes) ? opts.scenes : [];
  const hasScenes = scenes.length > 0;
  const prior = (opts.priorHooks || []).slice(0, 20);
  const trailerLines = (opts.trailerLines || []).map(clean).filter(Boolean);

  const rules = [
    `Act as the creative director and lead film editor of a prestige history documentary channel. Invent a 100% BESPOKE, ONE-OF-A-KIND COLD OPEN ("gancho de apertura", ~40 to 60 seconds, played BEFORE the channel's brand intro) designed EXCLUSIVELY for the documentary "${title}"${opts.era ? ` (${clean(opts.era)})` : ''}${opts.place ? `, ${clean(opts.place)}` : ''}.`,
    opts.topic ? `DOCUMENTARY PREMISE: ${clean(opts.topic).slice(0, 900)}` : '',
    opts.designSummary ? `DOCUMENTARY VISUAL IDENTITY (Etapa 12 fonts & palette to harmonize with): ${clean(opts.designSummary).slice(0, 400)}` : '',
    opts.storyExcerpt ? `STORY / SCRIPT MATERIAL (facts only — never invent): ${clean(opts.storyExcerpt).slice(0, 4500)}` : '',
    `CORE GOAL — ZERO TEMPLATES: Do NOT default to a generic "quick tour through the documentary" or a generic movie-trailer montage. Study THIS documentary's exact historical world, era, geography, human stakes, objects, documents, sounds and turning point, and invent a signature cold-open concept, structure and visual/sound design that could ONLY belong to THIS documentary (for example: a 1720 courtroom verdict interrupted by flashes of the sea, a rising floor/depth counter, a ship's logbook storm entry cutting to a modern artifact washing ashore, an intimate single-object reveal with stark silence, a dual-world split contrast, etc. — invent something fresh specifically for "${title}").`,
    prior.length > 0
      ? `ALREADY USED IN PREVIOUS DOCUMENTARIES — STRICTLY DO NOT REPEAT ANY OF THESE HOOK TYPES, OPENINGS OR VISUAL DEVICES: ${prior
          .map(
            (p) =>
              `[${clean(p.docTitle)}: ${clean(p.title || p.hookType || 'Recorrido rápido')}${
                p.hookType && p.hookType !== p.title ? ` (${clean(p.hookType)})` : ''
              }${p.visualDevice ? ` — ${clean(p.visualDevice).slice(0, 120)}` : ''}${
                !p.visualDevice && p.openingLine ? ` — abre: "${clean(p.openingLine).slice(0, 90)}"` : ''
              }]`
          )
          .join(' ')}`
      : '',
    trailerLines.length > 0
      ? `DO NOT REUSE these lines from the documentary's Viral Clips trailers: ${trailerLines.slice(0, 12).map((l) => `"${l}"`).join(' ')}`
      : '',
    `WHAT TO DESIGN: (1) "title": a short evocative name in Neutral Spanish for this unique hook concept. (2) "hookType": a concise description in Neutral Spanish of the structural/narrative hook approach invented for this story. (3) "whyThisDoc": 1 to 2 sentences in Neutral Spanish explaining why this exact opening fits ONLY this story, era and place. (4) "visualDevice": concrete visual and editing design in Neutral Spanish — framing/aspect (e.g. clean 16:9, letterbox, vignette, cold-open desaturation-to-color, split contrast), on-screen text/title/card styling (positions, rules, archival boxes, counters, black cards), shot pacing and transitions (hard cuts, slow dissolves, flashes to black, slow-motion). (5) "soundAndMusic": concrete audio design in Neutral Spanish — narrator voice tone per stretch (calm/intimate, urgent, investigative, etc.), key ambient sounds, intentional silences, SFX moments and the exact period music direction. (6) "customNotes": any signature bespoke graphic or visual detail we should hand-craft specifically for this documentary (e.g. a stamp, ledger line, compass bearing, courtroom header, depth gauge, etc. — feasible in 2D overlays/ASS/FFmpeg over the documentary's scenes). (7) "estimatedSec": integer target duration between 35 and 65. (8) "closingWord": one short word or proper name in capitals that closes the hook cleanly before the Intro (in ${langLabel}${opts.isEnglishDoc ? '; ideally a proper name' : ''}). (9) "beats": 5 to 8 chronological time-stamped beats from 00:00 to the end, each with "timeRange" (e.g. "00:00 - 00:05"), "visual" (in Neutral Spanish, describing what appears on screen), optional "textOnScreen" (exact on-screen words/dates/figures in ${langLabel}), optional "voiceLine" (exact spoken narrator line in ${langLabel} — vivid, concrete, never revealing the ending or using hype clichés, strictly backed by the story facts), optional "sound" (ambient/silence/SFX/music cue in Neutral Spanish)${
      hasScenes
        ? ', and "clips" (array of scene numbers from the SCENES list below that best match that beat; prefer moving scenes over [STILL] and never repeat a clip number)'
        : ''
    }.`,
    `FACTS & SAFETY: Use ONLY verified facts, dates, figures and names present in the material above. Never reveal the documentary's resolution/ending in the hook. No gore, wounds or lifeless bodies.${
      opts.brandSafetyRule ? ` ${clean(opts.brandSafetyRule)}` : ''
    }`,
    `Return ONLY a valid JSON object (no markdown fences, no commentary outside JSON) with this single top-level key: {"conceptoGancho":{"title":"...","hookType":"...","whyThisDoc":"...","visualDevice":"...","soundAndMusic":"...","customNotes":"...","closingWord":"...","estimatedSec":50,"beats":[{"timeRange":"00:00 - 00:04","visual":"...","textOnScreen":"...","voiceLine":"...","sound":"..."${
      hasScenes ? ',"clips":[1,2]' : ''
    }}]}}`,
    hasScenes
      ? `SCENES OF THE DOCUMENTARY: ${scenes
          .map((s) => `#${s.clip}${s.still ? ' [STILL]' : ''} IMAGE: ${clean(s.image).slice(0, 180)} // VOICE: ${clean(s.voice || '(none)').slice(0, 140)}`)
          .join('   ')}`
      : '',
  ].filter(Boolean);

  return rules.join('   |   ');
}

/** Formats a saved HookConcept into a crisp copyable brief for bespoke crafting. */
export function formatHookConceptBrief(concept: HookConcept, docTitle: string, docId?: string): string {
  const lines: string[] = [
    `# Concepto único de gancho — ${docTitle}${docId ? ` (${docId})` : ''}`,
    `**Concepto:** ${concept.title}`,
    `**Tipo estructural:** ${concept.hookType}${concept.estimatedSec ? ` · ~${concept.estimatedSec}s` : ''}`,
  ];
  if (concept.whyThisDoc) lines.push(`**Por qué encaja solo en este documental:** ${concept.whyThisDoc}`);
  if (concept.visualDevice) lines.push(`**Diseño visual y montaje:** ${concept.visualDevice}`);
  if (concept.soundAndMusic) lines.push(`**Sonido, voz y música:** ${concept.soundAndMusic}`);
  if (concept.customNotes) lines.push(`**Recurso especial a diseñar a medida:** ${concept.customNotes}`);
  if (concept.closingWord) lines.push(`**Palabra / título de cierre:** ${concept.closingWord}`);
  if (concept.beats.length > 0) {
    lines.push('', '## Escaleta segundo a segundo');
    for (const b of concept.beats) {
      const clipsTxt = b.clips && b.clips.length > 0 ? ` [Clips: ${b.clips.join(', ')}]` : '';
      lines.push(`- **${b.timeRange}**${clipsTxt}: ${b.visual}`);
      if (b.textOnScreen) lines.push(`  - *Texto en pantalla:* ${b.textOnScreen}`);
      if (b.voiceLine) lines.push(`  - *Voz:* «${b.voiceLine}»`);
      if (b.sound) lines.push(`  - *Sonido/Música:* ${b.sound}`);
    }
  }
  return lines.join('\n');
}
