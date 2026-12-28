/**
 * Trailers and viral clips made only with new material (12/28/2026, Raydel: «que no use los clips del documental, ni
 * use la voz narrativa textual del documental, ni la música, pero sí […] que cada trailer siga teniendo sus
 * especificaciones de diseño»). A script asked from now on brings its own scenes in `shots`, numbered from 1, and its
 * lines, its burst, its run of years and its end card name those numbers. The montage is the same as ever: only the
 * files behind the numbers change.
 *
 * A script without `shots` is one from before: its numbers are the documentary's scenes and it is read, edited and
 * mounted exactly as it was.
 *
 * Only plain functions here (no files, no server), so they can be tested alone.
 */
import {
  planMysteryTrailer,
  planTimelineTrailer,
  planTrailerTimeline,
  type TrailerOwnShot,
  type TrailerRecipe,
  type TrailerTemplate,
  type TrailerVoiceLine,
} from './viralTrailer';

/** An epic trailer cuts at least this many times (measured on the published ones; the rejected one had 12). */
export const EPIC_MIN_CUTS = 40;
/** This many words in a row said by the documentary (or by another short) are the same sentence. */
export const REPEATED_WORDS = 8;

const oneLine = (t: unknown, max: number) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The trailer's own scenes as they arrive (from Gemini or from the page), cleaned: one per number, with its picture. */
export function normalizeOwnShots(raw: unknown): TrailerOwnShot[] {
  const seen = new Set<number>();
  const out: TrailerOwnShot[] = [];
  for (const sh of Array.isArray(raw) ? (raw as any[]) : []) {
    const n = Number(sh?.n);
    const image = oneLine(sh?.image, 900);
    if (!Number.isInteger(n) || n < 1 || n > 199 || image.length < 12 || seen.has(n)) continue;
    seen.add(n);
    out.push({ n, image, motion: oneLine(sh?.motion, 700), hasPeople: sh?.hasPeople === true || /^(true|yes|s[ií])$/i.test(String(sh?.hasPeople ?? '')) });
  }
  return out.sort((a, b) => a.n - b.n);
}

/** Folder of one script's scenes, inside 07_Viral_Clips. Each script has its own: scene 1 of another is another. */
export const ownShotsFolder = (slot: number, at: number): string => `Trailer${slot}_Escenas_${Math.round(at)}`;
export const isOwnShotsFolder = (name: unknown): name is string => /^Trailer[1-9]_Escenas_\d{10,16}$/.test(String(name ?? ''));
export const ownShotFileName = (n: number): string => `Escena_${String(n).padStart(2, '0')}.mp4`;

/** The scene numbers a script names anywhere, in order. */
export function recipeSceneNumbers(recipe: Pick<TrailerRecipe, 'lines' | 'burst' | 'rush' | 'hero'>): number[] {
  const all = [...(recipe.lines || []).flatMap((l) => l.clips || []), ...(recipe.rush || []), ...(recipe.burst || []), ...(recipe.hero || [])];
  return [...new Set(all.map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------------
// The order
// ---------------------------------------------------------------------------------------------------

/** What every order says first about its material. */
export const ORIGINAL_MATERIAL_RULE =
  `NEW MATERIAL ONLY (unbreakable: a short that repeats the documentary is disqualified by the networks): every picture, every spoken sentence and the song of this piece are made new for it. The documentary below is only your SOURCE OF FACTS. ` +
  `Never use its scenes and never describe a picture that copies one of them (same subject with the same framing). Never copy or lightly reword its narrator: no ${REPEATED_WORDS} words in a row may be the same as in a VOICE text; tell the same facts from another angle, with other verbs and another order.`;

/** The channel's slogan and the hook of its long videos never go in a short. */
export const NO_SLOGAN_RULE =
  `NO SLOGAN: never write the channel's slogan or anything like it ("Every story leaves a trace", "Cada historia deja una huella", "follow its trail"), nor "in the next few minutes", in any line, card, title or text. The piece ends on its question.`;

const SCENE_COUNTS: Record<'epic' | 'timeline' | 'mystery', string> = {
  epic: `about 45 shots in all`,
  timeline: `about 38 shots in all`,
  mystery: `about 21 shots in all`,
};

/** How the order asks for the piece's own scenes. */
export function ownShotsRule(template: 'epic' | 'timeline' | 'mystery'): string {
  const look =
    template === 'mystery'
      ? `The whole trailer is dark: night, dusk, fog, lamplight, half-lit places; details rather than wide views.`
      : `Vary them: a face, hands at work, a wide view, an object in close-up, something moving fast; never two alike in a row.`;
  return (
    `SHOTS: "shots" is the list of ALL the pictures of the trailer (${SCENE_COUNTS[template]}), numbered from 1 with no gaps ("n"); every number used in "clips", "burst", "rush" and "hero" is one of them, and every shot is used exactly once. For each one: ` +
    `"image" (English, 25 to 45 words) is its opening frame: who or what, doing what, where, the light, the lens and the period details; "motion" (English, 10 to 25 words) is the one thing that happens and how the camera moves; "hasPeople" is true when any person is seen, even far away or from behind. ` +
    `Each shot stands on its own (never "the same man as before": describe him again), photorealistic, one continuous take, no text, no captions, no logos. ${look} ` +
    `FRAMING: a vertical 9:16 picture with its subject in the middle; the upper third stays calm, with no mast, pole, trunk, rope or roof edge crossing it (the title and the logo go there). ` +
    `PERIOD: every building, ship, vehicle, tool, garment and lamp belongs to the place and the year of that shot; name them exactly. Nothing modern anywhere, also far in the background (harbours, skylines, streets), and lamps or candles are lit only where there is no daylight. ` +
    `NEVER: blood, wounds, injured or lifeless bodies, people on fire, children suffering or anyone hurt in close-up; a disaster is shown by its force and by what it leaves.`
  );
}

export interface OtherShort {
  /** «Tráiler 1 (Épico)», «Viral Clip 3» */
  name: string;
  title: string;
  hook?: string;
  question?: string;
  comment?: string;
  music?: string;
  /** What its own scenes showed */
  shots?: string[];
}

/** The other shorts of the same documentary, so this one does not come out like any of them. */
export function otherShortsRule(others: OtherShort[]): string {
  if (!others.length) return '';
  const q = (t: unknown, max: number) => oneLine(t, max).replace(/[|"]/g, "'");
  const list = others.slice(0, 24).map((o) => {
    const parts = [
      `${o.name}: title "${q(o.title, 90)}"`,
      o.hook ? `opens with "${q(o.hook, 150)}"` : '',
      o.question ? `asks "${q(o.question, 170)}"` : '',
      o.comment ? `its pinned comment is "${q(o.comment, 130)}"` : '',
      o.music ? `its song was "${q(o.music, 130)}"` : '',
      o.shots?.length ? `its pictures were: ${o.shots.slice(0, 12).map((s) => q(s, 70)).join('; ')}` : '',
    ].filter(Boolean);
    return parts.join(', ');
  });
  return (
    `OTHER SHORTS OF THIS DOCUMENTARY, already made and posted apart. This one must feel like a DIFFERENT piece: another title, another opening (another person, moment or contradiction), another closing question that points at another unknown, another pinned comment, a song with other lead instruments and mood, other pictures, and never one of their sentences: ` +
    `${list.join('  ///  ')}.`
  );
}

// ---------------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------------

const wordsOf = (t: unknown): string[] =>
  String(t ?? '')
    .replace(/\[pausa:[^\]]*\]/gi, ' ')
    .replace(/\([^)]*sin\s+voz[^)]*\)/gi, ' ')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

/** The longest run of words `text` shares with any of the `sources`, when it is REPEATED_WORDS or more ('' if none). */
export function repeatedPhrase(text: string, sources: string[], min = REPEATED_WORDS): string {
  const words = wordsOf(text);
  if (words.length < min) return '';
  const body = ` ${sources.map((s) => wordsOf(s).join(' ')).join(' / ')} `;
  let best: string[] = [];
  for (let i = 0; i + min <= words.length; i++) {
    let len = Math.max(min, best.length + 1);
    while (i + len <= words.length && body.includes(` ${words.slice(i, i + len).join(' ')} `)) {
      best = words.slice(i, i + len);
      len++;
    }
  }
  return best.join(' ');
}

const SLOGAN_RE =
  /(cada historia (deja|tiene) (una |su )?huella|(aqui )?segui(mos|remos) (sus|su|el) (rastros?|huellas?)|every story leaves (a|its) (trace|mark|trail)|(here )?we follow (its|the|their) (trail|trace)s?|en los proximos minutos|in the next (few )?minutes)/;
/** The channel's slogan (or the long videos' hook) in a text. */
export const hasSlogan = (text: unknown): boolean => SLOGAN_RE.test(wordsOf(text).join(' '));

/** Seconds a line takes to say, from its words (measured on the trailers already made). */
const WORDS_PER_SEC: Record<TrailerTemplate, number> = { epic: 2.05, timeline: 2, mystery: 1.6, pov: 2.4 };
export function estimatedVoice(recipe: TrailerRecipe): TrailerVoiceLine[] {
  const rate = WORDS_PER_SEC[recipe.template || 'epic'];
  return recipe.lines.map((l, i) => ({
    durSec: i === recipe.lines.length - 1 ? 2.6 : Math.max(1.2, wordsOf(l.text).length / rate),
    words: [],
  }));
}

/** How the piece would be laid out, with its voice estimated. `error` when the script cannot be laid out at all. */
export function estimateTrailerPlan(recipe: TrailerRecipe, minTotalSec: number): { cuts: number; shots: number; totalSec: number; burstShots: number; error?: string } {
  try {
    const voice = estimatedVoice(recipe);
    const plan =
      recipe.template === 'timeline'
        ? planTimelineTrailer(recipe, voice, { minTotalSec })
        : recipe.template === 'mystery'
          ? planMysteryTrailer(recipe, voice, { minTotalSec })
          : planTrailerTimeline(recipe, voice, { minTotalSec });
    const shots = plan.segments.filter((s) => s.type === 'shot');
    return {
      cuts: plan.segments.length,
      shots: shots.length,
      burstShots: shots.filter((s) => s.type === 'shot' && s.role === 'burst').length,
      totalSec: plan.totalSec,
    };
  } catch (e: any) {
    return { cuts: 0, shots: 0, burstShots: 0, totalSec: 0, error: String(e?.message || e) };
  }
}

export interface ShortIssue {
  code: 'documental' | 'frase' | 'eslogan' | 'cortes' | 'diseno' | 'escenas' | 'fechas';
  text: string;
  /** It stops the montage (until it is put right, or it is asked for anyway) */
  stops: boolean;
  /** Not even asked for anyway */
  must?: boolean;
}

/** Every text a trailer says or shows, with the place it is in. */
function trailerTexts(recipe: TrailerRecipe): Array<{ where: string; text: string }> {
  const spoken = recipe.lines.slice(0, -1);
  return [
    { where: 'el título', text: recipe.title },
    { where: 'el título en inglés', text: recipe.titleEn || '' },
    ...recipe.lines.flatMap((l, i) => [
      { where: i < spoken.length ? `la frase ${i + 1}` : 'el cierre', text: l.text },
      { where: i < spoken.length ? `la frase ${i + 1} en inglés` : 'el cierre en inglés', text: l.en?.text || '' },
    ]),
    ...recipe.cards.flatMap((c, i) => [
      { where: `la pantalla negra ${i + 1}`, text: c.text },
      { where: `la pantalla negra ${i + 1} en inglés`, text: c.textEn || '' },
    ]),
    { where: 'la descripción', text: recipe.socialCaption || '' },
    { where: 'el comentario fijado', text: recipe.pinnedComment || '' },
    { where: 'la descripción en inglés', text: recipe.textsEn?.socialCaption || '' },
    { where: 'el comentario fijado en inglés', text: recipe.textsEn?.pinnedComment || '' },
  ].filter((t) => t.text.trim());
}

/**
 * What is wrong with a trailer script before it is mounted. `narration` is what the documentary's narrator says (in
 * every language there is) and `otherShorts` what the other shorts of the documentary say. A script from before
 * (without its own scenes) only gets the notice that it uses the documentary's; it is mounted as it always was.
 */
export function trailerIssues(recipe: TrailerRecipe, ctx: { narration: string[]; otherShorts?: string[]; minTotalSec: number; voiceYears?: number[] }): ShortIssue[] {
  const out: ShortIssue[] = [];
  const template: TrailerTemplate = recipe.template || 'epic';
  const own = Boolean(recipe.shots?.length) || template === 'pov';
  if (!own) {
    out.push({
      code: 'documental',
      stops: false,
      text: 'Este guion es de antes y usa planos del documental. Para publicarlo en redes, pide otro a Gemini: vendrá con escenas nuevas.',
    });
  }
  // (a «Tú estás ahí» from before 12/28/2026 has no `originalAt`: it is only told, never stopped)
  const stops = Boolean(recipe.shots?.length || recipe.originalAt);
  for (const t of trailerTexts(recipe)) {
    if (hasSlogan(t.text)) out.push({ code: 'eslogan', stops, text: `Lleva el eslogan del canal en ${t.where}: los cortos van sin él.` });
  }
  recipe.lines.slice(0, -1).forEach((l, i) => {
    for (const [lang, text] of [['', l.text], [' en inglés', l.en?.text || '']] as const) {
      const same = repeatedPhrase(text, ctx.narration);
      if (same) out.push({ code: 'frase', stops, text: `La frase ${i + 1}${lang} repite la narración del documental: «${same}».` });
      const sameShort = same ? '' : repeatedPhrase(text, ctx.otherShorts || []);
      if (sameShort) out.push({ code: 'frase', stops, text: `La frase ${i + 1}${lang} repite la de otro corto de este documental: «${sameShort}».` });
    }
  });
  if (!recipe.shots?.length) return out;

  // The design of each kind (the user, 12/28/2026)
  const known = new Set(recipe.shots.map((s) => s.n));
  const missing = recipeSceneNumbers(recipe).filter((n) => !known.has(n));
  if (missing.length) out.push({ code: 'escenas', stops: true, text: `El guion nombra escenas que no describe: ${missing.join(', ')}.` });
  if (!(recipe.hero || []).length) out.push({ code: 'diseno', stops: true, text: 'Falta la escena de la pantalla final.' });
  const cards = recipe.cards.filter((c) => c.text.trim()).length;
  if (template === 'epic') {
    if (recipe.burst.length < 10) out.push({ code: 'diseno', stops: true, text: `Al épico le falta la ráfaga: trae ${recipe.burst.length} planos y lleva de 12 a 14.` });
    if (cards < 3) out.push({ code: 'diseno', stops: false, text: `El épico lleva 3 pantallas negras y este trae ${cards}.` });
  }
  if (template === 'timeline') {
    recipe.lines.slice(0, -1).forEach((l, i) => {
      if (!l.year || /^hoy$/i.test(l.year)) return;
      if (l.dateSource) {
        if (!l.dateOk) out.push({ code: 'fechas', stops: true, must: true, text: `La fecha ${l.year} no la nombra la narración y falta tu visto bueno. Fuente: ${l.dateSource}.` });
        return;
      }
      const year = Number(l.year.match(/^\d{3,4}/)?.[0]);
      if (year && ctx.voiceYears?.length && !ctx.voiceYears.includes(year)) {
        out.push({ code: 'fechas', stops: false, text: `El año ${year} (frase ${i + 1}) no está en la narración y llegó sin fuente: compruébalo.` });
      }
    });
    if ((recipe.rush || []).length < 8) out.push({ code: 'diseno', stops: true, text: `A la línea del tiempo le falta la carrera del contador: trae ${(recipe.rush || []).length} planos y lleva 9 o 10.` });
    if (recipe.burst.length < 5) out.push({ code: 'diseno', stops: true, text: `A la línea del tiempo le falta su ráfaga corta: trae ${recipe.burst.length} planos y lleva 6.` });
  }
  if (template === 'mystery') {
    const clues = recipe.lines.length - 3;
    if (cards < Math.min(3, clues)) out.push({ code: 'diseno', stops: false, text: `El misterio lleva una pantalla negra antes de cada pista: hay ${clues} pistas y ${cards} pantallas.` });
  }
  const plan = estimateTrailerPlan(recipe, ctx.minTotalSec);
  if (plan.error) out.push({ code: template === 'timeline' ? 'fechas' : 'diseno', stops: true, text: plan.error });
  else if (template === 'epic' && plan.cuts < EPIC_MIN_CUTS) {
    out.push({ code: 'cortes', stops: true, text: `Un épico lleva al menos ${EPIC_MIN_CUTS} cortes y este saldría con unos ${plan.cuts}: añade escenas a las frases o a la ráfaga.` });
  }
  return out;
}
