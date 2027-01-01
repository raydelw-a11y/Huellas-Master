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
import { trailerTimePoint } from '../src/utils/trailerTime';
import { checkTextsForForbiddenWords } from '../src/utils/brandSafeWords';
import { SHORT_TITLE_MAX_CHARS, SHORT_TITLE_MAX_LINES, splitViralTitleLines, validateShortOnScreenTitle } from '../src/utils/viralTitle';
import { trailerTitleLines } from './viralTrailer';
import { checkVoiceCaptionParity } from './verticalQualityChecks';
import {
  normalizeVerticalArchiveDisclosure,
  normalizeVerticalArchiveImages,
  validateVerticalArchiveRequirement,
  type VerticalArchiveDisclosure,
  type VerticalArchiveItem,
} from './verticalArchive';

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
    out.push({
      n,
      image,
      motion: oneLine(sh?.motion, 700),
      hasPeople: sh?.hasPeople === true || /^(true|yes|s[ií])$/i.test(String(sh?.hasPeople ?? '')),
      ...(sh?.keepAudio === true ? { keepAudio: true } : sh?.keepAudio === false ? { keepAudio: false } : {}),
      ...(typeof sh?.natGain === 'number' && Number.isFinite(sh.natGain) && sh.natGain > 0 ? { natGain: Math.min(0.35, sh.natGain) } : {}),
      ...(Number(sh?.editedAt) > 0 ? { editedAt: Number(sh.editedAt) } : {}),
    });
  }
  return out.sort((a, b) => a.n - b.n);
}

/**
 * The scenes of an edited script, against the ones it had: one whose picture or movement is another needs its file made
 * again, unless the person editing it says the one there still serves (`sceneOk`).
 */
export function markEditedShots(shots: TrailerOwnShot[], raw: unknown, before: TrailerOwnShot[] | undefined, at: number): TrailerOwnShot[] {
  const old = new Map((before || []).map((s) => [s.n, s]));
  const still = new Set((Array.isArray(raw) ? (raw as any[]) : []).filter((s) => s?.sceneOk === true).map((s) => Number(s.n)));
  return shots.map(({ editedAt: _said, ...s }) => {
    const was = old.get(s.n);
    if (!was || still.has(s.n)) return s;
    const editedAt = was.image !== s.image || was.motion !== s.motion ? at : was.editedAt;
    return editedAt ? { ...s, editedAt } : s;
  });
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

/** How every picture of a short is asked for, whatever the piece. */
const SHOT_CARE_RULE =
  `Each shot stands on its own (never "the same man as before": describe him again), photorealistic, one continuous take, no text, no captions, no logos. ` +
  `FRAMING: a vertical 9:16 picture with its subject in the middle; the upper third stays calm, with no mast, pole, trunk, rope or roof edge crossing it (the title and the logo go there). ` +
  `PERIOD: every building, ship, vehicle, tool, garment and lamp belongs to the place and the year of that shot; name them exactly. Nothing modern anywhere, also far in the background (harbours, skylines, streets), and lamps or candles are lit only where there is no daylight. ` +
  `NEVER: blood, wounds, injured or lifeless bodies, people on fire, children suffering or anyone hurt in close-up; a disaster is shown by its force and by what it leaves.`;

/** How the order asks for the piece's own scenes. */
export function ownShotsRule(template: 'epic' | 'timeline' | 'mystery'): string {
  const look =
    template === 'mystery'
      ? `The whole trailer is dark: night, dusk, fog, lamplight, half-lit places; details rather than wide views.`
      : `Vary them: a face, hands at work, a wide view, an object in close-up, something moving fast; never two alike in a row.`;
  return (
    `SHOTS: "shots" is the list of ALL the pictures of the trailer (${SCENE_COUNTS[template]}), numbered from 1 with no gaps ("n"); every number used in "clips", "burst", "rush" and "hero" is one of them, and every shot is used exactly once. For each one: ` +
    `"image" (English, 25 to 45 words) is its opening frame: who or what, doing what, where, the light, the lens and the period details; "motion" (English, 10 to 25 words) is the one thing that happens and how the camera moves; "hasPeople" is true when any person is seen, even far away or from behind. ` +
    `${look} ${SHOT_CARE_RULE}`
  );
}

/** How many scenes each spoken line of a design has, for its cuts to be the ones it always had. */
export function sceneCountsFor(template: TrailerTemplate, spoken: number): number[] {
  return Array.from({ length: spoken }, (_, i) => {
    const question = i === spoken - 1;
    if (template === 'epic') return question ? 2 : i < 2 ? 3 : i >= spoken - 3 ? 5 : 4;
    return template === 'mystery' && question ? 2 : 3;
  });
}
const EXTRA_SCENES: Record<'epic' | 'timeline' | 'mystery', { rush: number; burst: number; hero: number }> = {
  epic: { rush: 0, burst: 14, hero: 1 },
  timeline: { rush: 10, burst: 6, hero: 1 },
  mystery: { rush: 0, burst: 0, hero: 1 },
};

/** The order for the new scenes of a script that is already written: its sentences stay word for word. */
export function buildOwnScenesOrder(o: {
  token: string;
  slot: number;
  template: 'epic' | 'timeline' | 'mystery';
  docTitle: string;
  recipe: Pick<TrailerRecipe, 'title' | 'lines' | 'cards'>;
  others: OtherShort[];
  story: string[];
}): string {
  const q = (t: unknown, max: number) => oneLine(t, max).replace(/[|"]/g, "'");
  const spoken = o.recipe.lines.slice(0, -1);
  const counts = sceneCountsFor(o.template, spoken.length);
  const extra = EXTRA_SCENES[o.template];
  const total = counts.reduce((a, b) => a + b, 0) + extra.rush + extra.burst + extra.hero;
  return [
    `Act as the director of photography of a cinema trailer for vertical short video (Reels, Shorts, TikTok) of the history documentary "${q(o.docTitle, 120)}". Its script is ALREADY WRITTEN AND CHECKED: do not write, change or translate any sentence. Your work is only its pictures.`,
    ORIGINAL_MATERIAL_RULE,
    `THE SCRIPT ("${q(o.recipe.title, 90)}"): ${spoken.map((l, i) => `LINE ${i + 1}${l.year ? ` (${q(l.year, 20)})` : ''}, ${counts[i]} shots: "${q(l.text, 400)}"`).join('  ')}`,
    otherShortsRule(o.others),
    ownShotsRule(o.template).replace(/\([^)]*\)/, `(exactly ${total})`),
    `WHERE EACH SHOT GOES: "lineClips" has one list per line, in order, with exactly the number of shots said above, each one showing what its line says, most striking first; the first shot of line 1 has strong movement.${extra.rush ? ` "rush": ${extra.rush} other shots in story order, each readable in half a second, for the run of the counter.` : ''}${extra.burst ? ` "burst": ${extra.burst} other shots, the most striking, each readable in a third of a second.` : ''} "hero": ONE other shot that shows the subject whole, calm and wide, for the closing title. Every shot is used exactly once.`,
    `Return ONLY a valid JSON object (no markdown, no commentary) with this single top-level key: {"trailer":{"order":"${o.token}","slot":${o.slot},"template":"${o.template}","only":"scenes","shots":[{"n":1,"image":"...","motion":"...","hasPeople":true}],"lineClips":[[1,2,3],[4,5,6]],${extra.rush ? '"rush":[7,8],' : ''}${extra.burst ? '"burst":[9,10],' : ''}"hero":[11]}}`,
    `THE DOCUMENTARY, SCENE BY SCENE (only for its facts and its period: IMAGE is a picture already used, never repeat it): ${o.story.join('   ')}`,
  ]
    .filter(Boolean)
    .join('   |   ');
}

/** The script with the scenes Gemini gave for it, and its sentences as they were. */
export function withOwnScenes<T extends Pick<TrailerRecipe, 'lines'>>(recipe: T, answer: any): T & Pick<TrailerRecipe, 'shots' | 'rush' | 'burst' | 'hero'> {
  const shots = normalizeOwnShots(answer?.shots);
  const known = new Set(shots.map((s) => s.n));
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map(Number).filter((n) => known.has(n));
  const lineClips: unknown[] = Array.isArray(answer?.lineClips) ? answer.lineClips : [];
  const spoken = recipe.lines.length - 1;
  if (!shots.length || lineClips.length < spoken || !recipe.lines.slice(0, spoken).every((_, i) => list(lineClips[i]).length > 0)) {
    throw new Error('Las escenas llegaron incompletas o no casan con las frases del guion: pídelas otra vez.');
  }
  return {
    ...recipe,
    shots,
    lines: recipe.lines.map((l, i) => ({ ...l, clips: i < spoken ? list(lineClips[i]) : [] })),
    rush: list(answer?.rush),
    burst: list(answer?.burst),
    hero: list(answer?.hero),
  };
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

/** The words of a text as they are written, without the marks that are not spoken. */
const writtenWords = (t: unknown): string[] =>
  String(t ?? '')
    .normalize('NFC')
    .replace(/\[pausa:[^\]]*\]/gi, ' ')
    .replace(/\([^)]*sin\s+voz[^)]*\)/gi, ' ')
    .replace(/[’']/g, '')
    .match(/[\p{L}\p{N}]+/gu) || [];
const foldWord = (w: string) =>
  w
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
const wordsOf = (t: unknown): string[] => writtenWords(t).map(foldWord);

/** What dates, hours and amounts are said with, and the small words that join them (without accents). */
const FIGURE_WORDS = new Set(
  (
    'cero un uno una dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciseis diecisiete dieciocho diecinueve veinte veintiun veintiuno veintiuna ' +
    'veintidos veintitres veinticuatro veinticinco veintiseis veintisiete veintiocho veintinueve treinta cuarenta cincuenta sesenta setenta ochenta noventa cien ciento ' +
    'doscientos trescientos cuatrocientos quinientos seiscientos setecientos ochocientos novecientos doscientas trescientas cuatrocientas quinientas seiscientas setecientas ' +
    'ochocientas novecientas mil millon millones media cuarto primero enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre ' +
    'ano anos dia dias hora horas minuto minutos manana tarde noche madrugada mediodia medianoche a al antes de del el en la las los mas menos punto que y ' +
    'zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy ' +
    'eighty ninety hundred thousand million first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth ' +
    'eighteenth nineteenth twentieth thirtieth january february march april june july august october november december ' +
    'year years day days hour hours minute minutes morning afternoon evening night noon midnight oclock am pm and at by half in more of on past quarter than the to'
  ).split(' ')
);
/** A run that is only a date, an hour or an amount: there is no other way of saying it, so it is not a copied sentence. */
const onlyFigures = (words: string[]): boolean => words.filter((w) => !FIGURE_WORDS.has(w) && !/^\d/.test(w)).length < 2;

/**
 * Where a piece says the same as any of the `sources`: every run of REPEATED_WORDS or more, also when it is spread over
 * several of its sentences (`first` and `last` are their places in `parts`).
 */
export function repeatedRuns(parts: string[], sources: string[], min = REPEATED_WORDS): Array<{ phrase: string; first: number; last: number }> {
  const words = parts.flatMap((p, part) => writtenWords(p).map((w) => ({ w, f: foldWord(w), part })));
  const body = ` ${sources.map((s) => wordsOf(s).join(' ')).join(' / ')} `;
  const has = (from: number, len: number) =>
    body.includes(
      ` ${words
        .slice(from, from + len)
        .map((x) => x.f)
        .join(' ')} `
    );
  const out: Array<{ phrase: string; first: number; last: number }> = [];
  for (let i = 0; i + min <= words.length; ) {
    let len = min;
    if (!has(i, len)) {
      i++;
      continue;
    }
    while (i + len < words.length && has(i, len + 1)) len++;
    const run = words.slice(i, i + len);
    if (!onlyFigures(run.map((x) => x.f))) out.push({ phrase: run.map((x) => x.w).join(' '), first: run[0].part, last: run[len - 1].part });
    i += len;
  }
  return out;
}

/** What is said word for word as the documentary, or as another of its shorts. Never let through. */
function repeatedIssues(lines: Array<{ text: string; en?: { text: string } }>, ctx: { narration: string[]; otherShorts?: string[] }, stops: boolean, closing = -1): ShortIssue[] {
  const out: ShortIssue[] = [];
  const name = (i: number) => (i === closing ? 'el cierre' : `la frase ${i + 1}`);
  for (const [lang, parts] of [['', lines.map((l) => l.text)], [' en inglés', lines.map((l) => l.en?.text || '')]] as const) {
    for (const [sources, whose] of [[ctx.narration, 'la narración del documental'], [ctx.otherShorts || [], 'la de otro corto de este documental']] as const) {
      for (const r of repeatedRuns([...parts], [...sources])) {
        const where = r.first === r.last ? name(r.first) : `${name(r.first)} y ${name(r.last)} juntas`;
        out.push({ code: 'frase', stops, must: stops, text: `${where[0].toUpperCase()}${where.slice(1)}${lang}: repite ${whose}, «${r.phrase}».` });
      }
      // A short sentence said whole just as there is only told
      const heard = ` ${wordsOf(sources.join(' ')).join(' ')} `;
      parts.forEach((t, i) => {
        const w = wordsOf(t);
        if (w.length >= 5 && w.length <= 7 && heard.includes(` ${w.join(' ')} `)) {
          const where = name(i);
          out.push({ code: 'frase', stops: false, text: `${where[0].toUpperCase()}${where.slice(1)}${lang} es igual que una de ${whose}: «${t}».` });
        }
      });
    }
  }
  return out;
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
  code: 'documental' | 'frase' | 'eslogan' | 'palabras' | 'cortes' | 'diseno' | 'escenas' | 'guion' | 'fechas' | 'archivo' | 'titulo';
  text: string;
  /** It stops the montage (until it is put right, or it is asked for anyway) */
  stops: boolean;
  /** Not even asked for anyway */
  must?: boolean;
  /** The line it is about (1 = first) */
  line?: number;
}

/** The slogan split between two sentences that are heard one after the other. */
function sloganAcross(lines: Array<{ text: string; display?: string; en?: { text: string; display?: string } }>): boolean {
  const ways: Array<(l: (typeof lines)[number]) => string | undefined> = [(l) => l.text, (l) => l.display, (l) => l.en?.text, (l) => l.en?.display];
  return ways.some((way) => hasSlogan(lines.map((l) => way(l) || '').join(' ')) && !lines.some((l) => hasSlogan(way(l))));
}

/** Scenes that are shown more than once. */
const repeatedScenes = (numbers: number[]): number[] => [...new Set(numbers.filter((n, i) => numbers.indexOf(n) !== i))].sort((a, b) => a - b);

/** Every text a trailer says or shows, with the place it is in. */
function trailerTexts(recipe: TrailerRecipe): Array<{ where: string; text: string }> {
  const spoken = recipe.lines.slice(0, -1);
  return [
    { where: 'el título', text: recipe.title },
    { where: 'el título en inglés', text: recipe.titleEn || '' },
    ...recipe.lines.flatMap((l, i) => [
      { where: i < spoken.length ? `la frase ${i + 1}` : 'el cierre', text: l.text },
      { where: i < spoken.length ? `la frase ${i + 1} en inglés` : 'el cierre en inglés', text: l.en?.text || '' },
      { where: `el subtítulo de la frase ${i + 1}`, text: l.display || '' },
      { where: `el subtítulo en inglés de la frase ${i + 1}`, text: l.en?.display || '' },
      { where: `el año de la frase ${i + 1}`, text: l.year || '' },
    ]),
    ...recipe.cards.flatMap((c, i) => [
      { where: `la pantalla negra ${i + 1}`, text: c.text },
      { where: `la pantalla negra ${i + 1} en inglés`, text: c.textEn || '' },
    ]),
    { where: 'la descripción', text: recipe.socialCaption || '' },
    { where: 'los hashtags', text: recipe.hashtags || '' },
    { where: 'el comentario fijado', text: recipe.pinnedComment || '' },
    { where: 'la descripción en inglés', text: recipe.textsEn?.socialCaption || '' },
    { where: 'los hashtags en inglés', text: recipe.textsEn?.hashtags || '' },
    { where: 'el comentario fijado en inglés', text: recipe.textsEn?.pinnedComment || '' },
  ].filter((t) => t.text.trim());
}

/**
 * What is wrong with a trailer script before it is mounted. `narration` is what the documentary's narrator says (in
 * every language there is) and `otherShorts` what the other shorts of the documentary say. A script from before
 * (without its own scenes) only gets the notice that it uses the documentary's; it is mounted as it always was.
 */
export function trailerIssues(
  recipe: TrailerRecipe,
  ctx: {
    narration: string[];
    otherShorts?: string[];
    minTotalSec: number;
    voiceYears?: number[];
    requireArchiveImages?: boolean;
    allowedFileRoots?: string[];
    titleWidthFactor?: number;
  }
): ShortIssue[] {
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
  // One made with scenes of its own never goes back to the documentary's, whatever was taken out of it
  if (!own && recipe.originalAt) {
    return [{ code: 'escenas', stops: true, must: true, text: 'A este guion le faltan sus escenas nuevas, y los tráileres ya no usan las del documental: pídelas otra vez.' }];
  }
  // (a «Tú estás ahí» from before 12/28/2026 has no `originalAt`: it is only told, never stopped)
  const stops = Boolean(recipe.shots?.length || recipe.originalAt);
  const allTexts = trailerTexts(recipe);
  for (const t of allTexts) {
    if (hasSlogan(t.text)) out.push({ code: 'eslogan', stops, must: stops, text: `Lleva el eslogan del canal en ${t.where}: los cortos van sin él.` });
  }
  const titleWf = Number(ctx.titleWidthFactor) > 0 ? Number(ctx.titleWidthFactor) : 1;
  for (const [where, rawTitle] of [
    ['El título del tráiler', recipe.title],
    ['El título en inglés del tráiler', recipe.titleEn || ''],
  ] as const) {
    if (!rawTitle.trim()) continue;
    const check = validateShortOnScreenTitle(rawTitle, {
      widthFactor: titleWf,
      where,
      splitLines: (text) => trailerTitleLines(text, (s) => splitViralTitleLines(s, titleWf)),
    });
    if (!check.ok && check.error) {
      out.push({ code: 'titulo', stops, must: stops, text: check.error });
    }
  }
  for (const bad of checkTextsForForbiddenWords(allTexts)) {
    out.push({
      code: 'palabras',
      stops: true,
      must: true,
      text: `Usa palabras prohibidas (${bad.words.join(', ')}) en ${bad.where}. Propuesta equivalente: «${bad.suggestion}».`,
    });
  }
  if (sloganAcross(recipe.lines)) out.push({ code: 'eslogan', stops, must: stops, text: 'Lleva el eslogan del canal repartido entre dos frases: los cortos van sin él.' });
  out.push(...repeatedIssues(recipe.lines, ctx, stops, recipe.lines.length - 1));
  if (!recipe.shots?.length) return out;

  // The design of each kind (the user, 12/28/2026)
  const known = new Set(recipe.shots.map((s) => s.n));
  const missing = recipeSceneNumbers(recipe).filter((n) => !known.has(n));
  const twice = repeatedScenes([...recipe.lines.flatMap((l) => l.clips), ...(recipe.rush || []), ...recipe.burst, ...(recipe.hero || [])]);
  if (twice.length) out.push({ code: 'escenas', stops: false, text: `Hay escenas que salen más de una vez: ${twice.join(', ')}.` });
  if (missing.length) out.push({ code: 'escenas', stops: true, must: true, text: `El guion nombra escenas que no describe: ${missing.join(', ')}.` });
  if (!(recipe.hero || []).length) out.push({ code: 'diseno', stops: true, text: 'Falta la escena de la pantalla final.' });
  const cards = recipe.cards.filter((c) => c.text.trim()).length;
  if (template === 'epic') {
    if (recipe.burst.length < 10) out.push({ code: 'diseno', stops: true, text: `Al épico le falta la ráfaga: trae ${recipe.burst.length} planos y lleva de 12 a 14.` });
    if (cards < 3) out.push({ code: 'diseno', stops: false, text: `El épico lleva 3 pantallas negras y este trae ${cards}.` });
  }
  if (template === 'timeline') {
    const unsourced: string[] = [];
    recipe.lines.slice(0, -1).forEach((l, i) => {
      if (!l.year || /^hoy$/i.test(l.year)) return;
      const point = trailerTimePoint(l.year);
      const said = Boolean(point && ctx.voiceYears?.includes(point.year));
      if (said && !l.dateSource) {
        // (its year is in the narration; a day or a time that may not be is only told)
        if (!/^\s*(año\s+)?\d{1,4}(\s*[ad]\.?\s*c\.?)?\s*$/i.test(l.year)) {
          unsourced.push(`${l.year} (frase ${i + 1})`);
        }
        return;
      }
      // (checked: with its source, and that very date)
      if (l.dateSource && l.dateOk === l.year) return;
      out.push({
        code: 'fechas',
        stops: true,
        must: true,
        line: i + 1,
        text: l.dateSource
          ? `La fecha ${l.year} (frase ${i + 1}) no la nombra la narración y falta revisarla. Fuente: ${l.dateSource}.`
          : `La fecha ${l.year} (frase ${i + 1}) no está en la narración y no trae fuente: escríbela en el guion y márcala como revisada.`,
      });
    });
    if (unsourced.length) out.push({ code: 'fechas', stops: false, text: `Estas fechas no traen fuente: ${unsourced.join(', ')}. Comprueba que la narración las dice.` });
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
  if (ctx.requireArchiveImages || recipe.archiveImages !== undefined || recipe.archiveDisclosure !== undefined) {
    const archiveAudit = validateVerticalArchiveRequirement({
      archiveImages: recipe.archiveImages,
      archiveDisclosure: recipe.archiveDisclosure,
      enforce: Boolean(ctx.requireArchiveImages),
      allowedFileRoots: ctx.allowedFileRoots,
      kind: 'trailer',
    });
    out.push(...archiveAudit.issues);
  }
  const parity = checkVoiceCaptionParity(recipe);
  for (const m of parity.mismatches) {
    out.push({
      code: 'guion',
      stops: true,
      must: true,
      text: `${m.message} La voz y el subtítulo deben decir exactamente las mismas palabras (solo se permite convertir números a cifras).`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Viral clips made with new material
// ---------------------------------------------------------------------------------------------------

/** A viral clip told again with its own words, scenes and song. The clip it starts from stays as it is. */
export interface ViralOriginalRecipe {
  /** Scenes its sentences named and it did not describe */
  lostScenes?: number[];
  /** Piece kind when saved from a specific vertical format (e.g. 'did_you_know'). */
  pieceKind?: 'viral_clip' | 'did_you_know';
  title: string;
  hook: string;
  /** What the voice says, sentence by sentence, each with the scenes seen under it */
  lines: Array<{
    text: string;
    display?: string;
    clips: number[];
    /** For Did You Know shorts: 1-based fact number (1, 2, 3...) rendered as an on-screen badge. */
    factNumber?: number;
    en?: { text: string; display?: string };
  }>;
  shots: TrailerOwnShot[];
  musicPrompt: string;
  socialCaption: string;
  hashtags: string;
  pinnedComment: string;
  textsEn?: { title?: string; socialCaption?: string; hashtags?: string; pinnedComment?: string };
  /** When Gemini wrote it (ms) and the folder of its scenes inside 07_Viral_Clips */
  originalAt?: number;
  shotsFolder?: string;
  /** Default false/omitted: Vids scene base audio stays muted unless explicitly enabled. */
  keepSceneAudio?: boolean;
  /** Verified real archive images (2 required per vertical video unless Historian disclosure is recorded). */
  archiveImages?: VerticalArchiveItem[];
  /** Explicit Historian-confirmed disclosure when fewer than 2 real archive images exist. */
  archiveDisclosure?: VerticalArchiveDisclosure;
}

/** TikTok only pays for videos of more than a minute */
export const VIRAL_ORIGINAL_MIN_SEC = 62;
const VIRAL_WORDS_PER_SEC = 2.5;
export const viralOriginalFolder = (at: number): string => `Viral_Escenas_${Math.round(at)}`;
export const isViralOriginalFolder = (name: unknown): name is string => /^Viral_Escenas_\d{10,16}$/.test(String(name ?? ''));
/** Seconds its voice takes, in the language where it is shorter. */
export function viralOriginalSec(r: Pick<ViralOriginalRecipe, 'lines'>): number {
  const secOf = (texts: string[]) => texts.reduce((sum, t) => sum + wordsOf(t).length / VIRAL_WORDS_PER_SEC + 0.35, 0);
  const es = secOf(r.lines.map((l) => l.text));
  const en = r.lines.every((l) => l.en?.text) ? secOf(r.lines.map((l) => l.en?.text || '')) : es;
  return Math.round(Math.min(es, en));
}

/** The recipe as it arrives, cleaned. `safe` applies the channel's word rule to what is said and shown in Spanish. */
export function normalizeViralOriginal(raw: any, safe: (t: string) => string = (t) => t): ViralOriginalRecipe {
  const shots = normalizeOwnShots(raw?.shots);
  const known = new Set(shots.map((s) => s.n));
  // Scenes a sentence names and the recipe does not describe
  const lost = new Set<number>((Array.isArray(raw?.lostScenes) ? raw.lostScenes : []).map(Number).filter((n: number) => n > 0));
  const en = raw?.en && typeof raw.en === 'object' ? raw.en : {};
  const es = (t: unknown, max: number) => safe(oneLine(t, max));
  const lines = (Array.isArray(raw?.lines) ? (raw.lines as any[]) : [])
    .map((l, i) => {
      const enText = oneLine(l?.en?.text ?? en.lines?.[i]?.text, 500);
      const enDisplay = oneLine(l?.en?.display ?? en.lines?.[i]?.display, 500);
      const display = es(l?.display, 500);
      const rawFactNum = Number(l?.factNumber);
      const factNumber =
        Number.isInteger(rawFactNum) && rawFactNum >= 1 && rawFactNum <= 12 ? rawFactNum : undefined;
      return {
        text: es(l?.text, 500),
        ...(display ? { display } : {}),
        clips: (Array.isArray(l?.clips) ? (l.clips as unknown[]) : []).map(Number).filter((n) => known.has(n) || (n > 0 && lost.add(n) && false)),
        ...(factNumber !== undefined ? { factNumber } : {}),
        ...(enText ? { en: { text: enText, ...(enDisplay ? { display: enDisplay } : {}) } } : {}),
      };
    })
    .filter((l) => l.text);
  const kept = raw?.textsEn && typeof raw.textsEn === 'object' ? raw.textsEn : en;
  const textsEn = {
    title: oneLine(kept.title, 120) || undefined,
    socialCaption: oneLine(kept.socialCaption, 900) || undefined,
    hashtags: oneLine(kept.hashtags, 200) || undefined,
    pinnedComment: oneLine(kept.pinnedComment, 300) || undefined,
  };
  const pieceKind = raw?.pieceKind === 'did_you_know' || raw?.pieceKind === 'viral_clip' ? raw.pieceKind : undefined;
  return {
    ...(pieceKind ? { pieceKind } : {}),
    title: es(raw?.title, 120),
    hook: es(raw?.hook, 300) || lines[0]?.text || '',
    lines,
    shots,
    musicPrompt: oneLine(raw?.musicPrompt, 600),
    socialCaption: es(raw?.socialCaption, 900),
    hashtags: oneLine(raw?.hashtags, 200),
    pinnedComment: es(raw?.pinnedComment, 300),
    ...(Object.values(textsEn).some(Boolean) ? { textsEn } : {}),
    ...(lost.size ? { lostScenes: [...lost] } : {}),
    ...(Number(raw?.originalAt) > 0 ? { originalAt: Number(raw.originalAt) } : {}),
    ...(isViralOriginalFolder(raw?.shotsFolder) ? { shotsFolder: String(raw.shotsFolder) } : {}),
    ...(raw?.keepSceneAudio === true ? { keepSceneAudio: true } : {}),
    ...(Array.isArray(raw?.archiveImages) ? { archiveImages: normalizeVerticalArchiveImages(raw.archiveImages) as unknown as VerticalArchiveItem[] } : {}),
    ...(normalizeVerticalArchiveDisclosure(raw?.archiveDisclosure)
      ? { archiveDisclosure: normalizeVerticalArchiveDisclosure(raw?.archiveDisclosure) }
      : {}),
  };
}

/** True when a clipId or recipe belongs to the "Did You Know" vertical format. */
export function isDidYouKnowClip(clipId: string, recipe?: { pieceKind?: unknown } | null): boolean {
  if (String(recipe?.pieceKind || '').trim().toLowerCase() === 'did_you_know') return true;
  return /(?:^|[-_])(dyk|did[_-]?you[_-]?know|sabias[_-]?que)(?:[-_\d]|$)/i.test(String(clipId || '').trim());
}

/**
 * Checks whether a Did You Know opening hook line explicitly teases the LAST fact
 * (Raydel, 01/01/2027 2:29 PM: "estamos diciendo al principio the last one will shock you?").
 * Skeptic 0101-144732: never accept generic "will shock you" without referencing the last/final fact,
 * and only accept "number N" / "número N" when N matches `lastFactNumber` (when known).
 */
export function hasDykLastFactHook(text: unknown, lastFactNumber?: number): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  if (
    /\b(?:last\s+(?:one|fact)|final\s+(?:one|fact)|wait\s+(?:until|till|for)\s+(?:the\s+)?(?:last|final|end)|save(?:d|ing)?\s+the\s+best|best\s+(?:one\s+)?(?:for\s+)?last)\b/i.test(
      s
    ) ||
    /\b(?:el\s+[uú]ltimo|la\s+[uú]ltima|espera\s+al\s+(?:[uú]ltimo|final)|hasta\s+el\s+(?:[uú]ltimo|final)|lo\s+mejor\s+(?:al|para\s+el)\s+final)\b/i.test(
      s
    )
  ) {
    return true;
  }
  const wordToNum: Record<string, number> = {
    three: 3, tres: 3, four: 4, cuatro: 4, five: 5, cinco: 5, six: 6, seis: 6, seven: 7, siete: 7,
  };
  const m = s.match(/\b(?:number|n[uú]mero|#)\s*(three|four|five|six|seven|tres|cuatro|cinco|seis|siete|\d{1,2})\b/i);
  if (m) {
    const raw = m[1].toLowerCase();
    const mentioned = wordToNum[raw] ?? Number(raw);
    if (Number.isInteger(mentioned) && mentioned >= 3) {
      if (lastFactNumber && lastFactNumber >= 3) return mentioned === lastFactNumber;
      return true;
    }
  }
  return false;
}

/**
 * Builds ASS content rendering on-screen fact number badges (#1, #2, #3...) for Did You Know shorts
 * in the upper safe zone so each fact is clearly enumerated on screen (Raydel, 01/01/2027 2:29 PM).
 */
export function buildDykFactNumberAss(
  outW: number,
  outH: number,
  placed: ReadonlyArray<{ line: number; startSec: number; endSec: number }>,
  lines: ReadonlyArray<{ factNumber?: number }>,
  opts?: { fontName?: string; accentBgr?: string }
): string {
  const fmtAssTime = (secRaw: number): string => {
    const sec = Math.max(0, Number(secRaw) || 0);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const cs = Math.min(99, Math.round((sec - Math.floor(sec)) * 100));
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };
  const spans = new Map<number, { start: number; end: number }>();
  for (const p of placed) {
    const fn = Number(lines[p.line]?.factNumber);
    if (!Number.isInteger(fn) || fn < 1) continue;
    const prev = spans.get(fn);
    if (!prev) spans.set(fn, { start: p.startSec, end: p.endSec });
    else {
      prev.start = Math.min(prev.start, p.startSec);
      prev.end = Math.max(prev.end, p.endSec);
    }
  }
  const fontName = String(opts?.fontName || 'Montserrat').replace(/[\r\n,]/g, '');
  const accentBgr = String(opts?.accentBgr || '00D7FF').replace(/[^0-9A-Fa-f]/g, '').slice(0, 6) || '00D7FF';
  const fontSize = Math.round(outH * 0.036); // ~92px at 2560H, crisp and well inside top safe zone
  const posX = Math.round(outW / 2);
  const posY = Math.round(outH * 0.28); // Strictly below 24% title safe zone (+ border/margin) and well above 64% captions (Skeptic #3)
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${outW}`,
    `PlayResY: ${outH}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: DykNum,${fontName},${fontSize},&H00${accentBgr},&H00FFFFFF,&H00101010,&H80000000,-1,0,0,0,100,100,2,0,3,18,0,5,80,80,80,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events: string[] = [];
  for (const [fn, span] of [...spans.entries()].sort((a, b) => a[0] - b[0])) {
    if (!(span.end > span.start + 0.1)) continue;
    events.push(
      `Dialogue: 2,${fmtAssTime(span.start)},${fmtAssTime(span.end)},DykNum,,0,0,0,,{\\an5\\pos(${posX},${posY})\\fad(140,140)}#${fn}`
    );
  }
  return `${[...header, ...events].join('\n')}\n`;
}

/** The order for a viral clip's new recipe: one line, as every order to Gemini's box. */
export function buildViralOriginalOrder(o: {
  clipId: string;
  /** The order's mark, which the answer brings back (server/geminiOrders.ts) */
  token: string;
  docTitle: string;
  topic: string;
  title: string;
  hook: string;
  /** What the clip of the documentary says now: the thread to tell again, never to copy */
  now: string;
  story: string[];
  others: OtherShort[];
  wordRules: string;
  /** Optional format override ('dyk' activates numbered facts + last-fact hook + best fact last). */
  kind?: 'viral' | 'dyk';
}): string {
  const q = (t: unknown, max: number) => oneLine(t, max).replace(/[|"]/g, "'");
  const isDyk = o.kind === 'dyk' || isDidYouKnowClip(o.clipId);
  const dykRule = isDyk
    ? `DID YOU KNOW FORMAT (MANDATORY): (1) LINE 1 MUST open with a strong hook teasing the final fact — e.g. in English "The last one will shock you" / "Wait until number three", and in Spanish "El último te va a sorprender" / "Espera al último". (2) Present AT LEAST 3 distinct historical facts ordered in ASCENDING impact so the strongest, most surprising fact is ALWAYS the LAST one. (3) ENUMERATE every fact explicitly and tag EVERY line belonging to fact 1, 2, 3... with "factNumber": 1, "factNumber": 2, "factNumber": 3 (sequential integers without gaps; omit "factNumber" on the opening hook line and closing question line) so the page renders the on-screen #1, #2, #3 badges automatically. Include "pieceKind":"did_you_know" in the JSON.`
    : '';
  return [
    `Act as the writer and director of a viral short video for Reels, Shorts and TikTok. Write the COMPLETE RECIPE of an ORIGINAL vertical short, 65 to 80 seconds long, about one thread of the history documentary "${q(o.docTitle, 120)}", in neutral Latin American Spanish.`,
    `THE SHORT: its subject is "${q(o.topic || o.title, 200)}"; its on-screen title starts from "${q(o.title, 120)}"${o.hook ? ` and its opening idea is "${q(o.hook, 240)}"` : ''}. Keep that promise and tell it better.`,
    `GOAL: stop the thumb in the first two seconds and hold the viewer to the last one. One single story with a beginning, a turn and a consequence, that a person who knows nothing of the channel understands.`,
    dykRule,
    ORIGINAL_MATERIAL_RULE,
    NO_SLOGAN_RULE,
    o.now ? `THE STRETCH OF THE DOCUMENTARY THAT TELLS IT NOW (its facts are useful; its sentences are forbidden): "${q(o.now, 2600)}".` : '',
    otherShortsRule(o.others),
    `VOICE: "lines" is the whole narration, 12 to 16 sentences, 175 to 195 words in all, one sentence per line, spoken by a close and tense narrator. LINE 1 is the hook: a person in danger, a contradiction or a question that hurts. The last line is an open question for the comments.`,
    `FACTS: only facts, figures and names that appear in the VOICE texts below. Never invent.`,
    `NUMBERS: in "text" write every number in words as it is spoken; when a line has numbers add "display" with the same sentence using digits, without thousands separators.`,
    `SHOTS: "shots" is the list of ALL the pictures of the short, 22 to 28, numbered from 1 with no gaps ("n"); each line has 1 or 2 of them in "clips", in order, and every shot is used exactly once. For each one: "image" (English, 25 to 45 words) is its opening frame: who or what, doing what, where, the light, the lens and the period details; "motion" (English, 10 to 25 words) is the one thing that happens and how the camera moves; "hasPeople" is true when any person is seen. ${SHOT_CARE_RULE}`,
    `TITLE: "title" in Spanish, STRICTLY at most ${SHORT_TITLE_MAX_CHARS} characters AND fitting on at most ${SHORT_TITLE_MAX_LINES} lines on screen at normal poster size (NEVER write a long title expecting smaller letters), with one concrete fact and no clickbait. "hook" is the sentence shown at the start, at most 12 words.`,
    `MUSIC: "musicPrompt" is an order in English, under 300 characters, for a new instrumental piece (no vocals) with instruments of the story's time and place, that starts sparse, grows and leaves room for a voice.`,
    `PUBLICATION TEXTS (Spanish): "socialCaption" is 2 or 3 short sentences ending in an open question; "hashtags" are EXACTLY 3, each of two Spanish words in CamelCase, no word repeated; "pinnedComment" starts with one emoji and asks a concrete question.`,
    `ENGLISH VERSION: add "en" with "title" (STRICTLY at most ${SHORT_TITLE_MAX_CHARS} characters AND fitting on at most ${SHORT_TITLE_MAX_LINES} lines on screen at normal poster size), "lines" (the SAME lines in the SAME order, each {"text","display"}, written natively in American English for a narrator, at least 175 words in all), "socialCaption", "hashtags" (3, two English words each) and "pinnedComment".`,
    oneLine(o.wordRules, 6000).replace(/\|/g, '/'),
    `Return ONLY a valid JSON object (no markdown, no commentary) with this single top-level key: {"viralOriginal":{"order":"${o.token}","clipId":"${o.clipId}",${isDyk ? '"pieceKind":"did_you_know",' : ''}"title":"...","hook":"...","shots":[{"n":1,"image":"...","motion":"...","hasPeople":true}],"lines":[${isDyk ? '{"text":"Hook teasing the last fact...","display":"...","clips":[1,2]},{"text":"First fact...","display":"...","clips":[3,4],"factNumber":1}' : '{"text":"...","display":"...","clips":[1,2]}'}],"musicPrompt":"...","socialCaption":"...","hashtags":"...","pinnedComment":"...","en":{"title":"...","lines":[{"text":"...","display":"..."}],"socialCaption":"...","hashtags":"...","pinnedComment":"..."}}}`,
    `THE DOCUMENTARY, SCENE BY SCENE (only for its facts: IMAGE is a picture already used, never repeat it; VOICE is a sentence already said, never repeat it): ${o.story.join('   ')}`,
  ]
    .filter(Boolean)
    .join('   |   ');
}

/** What is wrong with a viral clip's recipe before it is made. */
/**
 * Centralized on-screen title selector for viral original recipes (Skeptic 0101-134552):
 * - Trims whitespace before deciding.
 * - For `lang === 'en'`, prefers `textsEn.title`, then legacy/text-source `en.title`, and returns `''`
 *   when neither has non-whitespace text (NEVER silently falling back to Spanish in an English render).
 * - For `lang !== 'en'`, returns trimmed `recipe.title`.
 */
export function resolveViralOriginalTitle(
  recipe: { title?: unknown; textsEn?: { title?: unknown }; en?: { title?: unknown } } | null | undefined,
  lang: 'es' | 'en'
): string {
  if (!recipe || typeof recipe !== 'object') return '';
  if (lang === 'en') {
    const fromTextsEn = typeof recipe.textsEn?.title === 'string' ? recipe.textsEn.title.trim() : '';
    if (fromTextsEn) return fromTextsEn;
    const fromEn = typeof (recipe as any).en?.title === 'string' ? String((recipe as any).en.title).trim() : '';
    return fromEn;
  }
  return typeof recipe.title === 'string' ? recipe.title.trim() : '';
}

export function viralOriginalIssues(
  r: ViralOriginalRecipe,
  ctx: {
    narration: string[];
    otherShorts?: string[];
    requireArchiveImages?: boolean;
    kind?: 'viral' | 'dyk';
    allowedFileRoots?: string[];
    titleWidthFactor?: number;
  }
): ShortIssue[] {
  const out: ShortIssue[] = [];
  const titleWf = Number(ctx.titleWidthFactor) > 0 ? Number(ctx.titleWidthFactor) : 1;
  const titleEs = resolveViralOriginalTitle(r, 'es');
  const titleEn = resolveViralOriginalTitle(r, 'en');
  for (const [where, rawTitle] of [
    ['El título en pantalla', titleEs],
    ['El título en inglés en pantalla', titleEn],
  ] as const) {
    if (!rawTitle) continue;
    const check = validateShortOnScreenTitle(rawTitle, { widthFactor: titleWf, where });
    if (!check.ok && check.error) {
      out.push({ code: 'titulo', stops: true, must: true, text: check.error });
    }
  }
  const texts: Array<[string, string]> = [
    ['el título', titleEs],
    ['el gancho', r.hook],
    ['el título en inglés', titleEn],
    ...r.lines.flatMap((l, i): Array<[string, string]> => [[`la frase ${i + 1}`, l.text], [`la frase ${i + 1} en inglés`, l.en?.text || ''], [`el subtítulo de la frase ${i + 1}`, l.display || ''], [`el subtítulo en inglés de la frase ${i + 1}`, l.en?.display || '']]),
    ['la descripción', r.socialCaption],
    ['los hashtags', r.hashtags],
    ['el comentario fijado', r.pinnedComment],
    ['la descripción en inglés', r.textsEn?.socialCaption || ''],
    ['los hashtags en inglés', r.textsEn?.hashtags || ''],
    ['el comentario fijado en inglés', r.textsEn?.pinnedComment || ''],
  ];
  for (const [where, text] of texts) if (hasSlogan(text)) out.push({ code: 'eslogan', stops: true, must: true, text: `Lleva el eslogan del canal en ${where}: los cortos van sin él.` });
  for (const bad of checkTextsForForbiddenWords(texts.map(([where, text]) => ({ where, text })))) {
    out.push({
      code: 'palabras',
      stops: true,
      must: true,
      text: `Usa palabras prohibidas (${bad.words.join(', ')}) en ${bad.where}. Propuesta equivalente: «${bad.suggestion}».`,
    });
  }
  if (sloganAcross(r.lines)) out.push({ code: 'eslogan', stops: true, must: true, text: 'Lleva el eslogan del canal repartido entre dos frases: los cortos van sin él.' });
  out.push(...repeatedIssues(r.lines, ctx, true));
  if (r.lostScenes?.length) out.push({ code: 'escenas', stops: false, text: `La receta nombra escenas que no describe: ${r.lostScenes.join(', ')}.` });
  const noEnglish = r.lines.map((l, i) => (l.en?.text ? 0 : i + 1)).filter(Boolean);
  if (noEnglish.length) out.push({ code: 'diseno', stops: false, text: `Estas frases llegaron sin su versión en inglés: ${noEnglish.join(', ')}. En inglés no se puede usar hasta tenerlas.` });
  const twice = repeatedScenes(r.lines.flatMap((l) => l.clips));
  if (twice.length) out.push({ code: 'escenas', stops: false, text: `Hay escenas que salen más de una vez: ${twice.join(', ')}.` });
  const sec = viralOriginalSec(r);
  if (sec < VIRAL_ORIGINAL_MIN_SEC) out.push({ code: 'diseno', stops: true, text: `El guion da unos ${sec} s y hacen falta ${VIRAL_ORIGINAL_MIN_SEC}: TikTok solo paga desde un minuto.` });
  const bare = r.lines.map((l, i) => (l.clips.length ? 0 : i + 1)).filter(Boolean);
  if (bare.length) out.push({ code: 'escenas', stops: true, text: `Hay frases sin escena: ${bare.join(', ')}.` });
  if (!r.musicPrompt) out.push({ code: 'diseno', stops: false, text: 'La receta llegó sin el pedido de su canción.' });
  if (ctx.requireArchiveImages || r.archiveImages !== undefined || r.archiveDisclosure !== undefined) {
    const archiveAudit = validateVerticalArchiveRequirement({
      archiveImages: r.archiveImages,
      archiveDisclosure: r.archiveDisclosure,
      enforce: Boolean(ctx.requireArchiveImages),
      allowedFileRoots: ctx.allowedFileRoots,
      kind: ctx.kind || 'viral',
    });
    out.push(...archiveAudit.issues);
  }
  const parity = checkVoiceCaptionParity(r);
  for (const m of parity.mismatches) {
    out.push({
      code: 'guion',
      stops: true,
      must: true,
      text: `${m.message} La voz y el subtítulo deben decir exactamente las mismas palabras (solo se permite convertir números a cifras).`,
    });
  }
  const isDyk = ctx.kind === 'dyk' || r.pieceKind === 'did_you_know';
  if (isDyk) {
    // Skeptic 0101-144732 #2: opening line (0) and closing question (last) MUST NOT carry factNumber;
    // EVERY middle line MUST carry a contiguous, non-decreasing factNumber 1..K (K >= 3, zero unnumbered holes).
    const firstLine = r.lines[0];
    const lastLine = r.lines.length > 1 ? r.lines[r.lines.length - 1] : undefined;
    const middleLines = r.lines.length >= 3 ? r.lines.slice(1, -1) : [];
    const openingHasNum = firstLine?.factNumber !== undefined;
    const closingHasNum = lastLine?.factNumber !== undefined;
    const distinctOrdered: number[] = [];
    let bodyValid = middleLines.length >= 3;
    for (const ml of middleLines) {
      const fn = ml.factNumber;
      if (!Number.isInteger(fn) || Number(fn) < 1) {
        bodyValid = false;
        break;
      }
      const prev = distinctOrdered[distinctOrdered.length - 1];
      if (prev === undefined) distinctOrdered.push(Number(fn));
      else if (Number(fn) < prev) {
        bodyValid = false;
        break;
      } else if (Number(fn) !== prev) {
        distinctOrdered.push(Number(fn));
      }
    }
    const lastFactNum = distinctOrdered.length ? distinctOrdered[distinctOrdered.length - 1] : undefined;
    const sequentialFromOne =
      !openingHasNum &&
      !closingHasNum &&
      bodyValid &&
      distinctOrdered.length >= 3 &&
      distinctOrdered.every((fn, idx) => fn === idx + 1);
    if (!sequentialFromOne) {
      out.push({
        code: 'guion',
        stops: true,
        text: 'Este Did You Know debe dejar apertura y cierre sin número y enumerar en orden todos los bloques intermedios (factNumber 1, 2, 3...) para mostrar el número en pantalla y dejar el mejor para el final.',
      });
    }
    // Skeptic 0101-144732 #1: validate Spanish AND English opening hooks independently, requiring explicit reference to the last fact.
    const hasEsHook = hasDykLastFactHook(firstLine?.text, lastFactNum) || hasDykLastFactHook(r.hook, lastFactNum);
    if (!hasEsHook) {
      out.push({
        code: 'guion',
        stops: true,
        text: 'Falta el gancho inicial del último dato en español en este Did You Know (ej. «El último te va a sorprender»).',
      });
    }
    if (firstLine?.en?.text && !hasDykLastFactHook(firstLine.en.text, lastFactNum)) {
      out.push({
        code: 'guion',
        stops: true,
        text: 'La primera frase en inglés de este Did You Know debe incluir el gancho del último dato (ej. «The last one will shock you»).',
      });
    }
  }
  return out;
}
