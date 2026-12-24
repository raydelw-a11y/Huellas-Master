// Scenes Flow makes between a STARTING and an ENDING picture (12/24/2026): above all, the camera turns of
// src/utils/cameraTurns.ts (a quarter, a half and a full turn around someone or something).
//
// What was learnt in Flow with four real clips: with the starting picture alone the camera barely moved and the man
// turned round by himself; with both pictures the turn came out clean, with people too, and with the free model
// (Veo 3.1 - Lite [Lower Priority], 0 credits). So each scene here is:
//   1. `Inicial_N`, and `Final_N` made from it (Nano Banana 3): the same instant seen from the other side;
//   2. Gemini looks at the two together (same person, right point of view) and what is wrong is made again;
//   3. `Clip_N`, from the first picture to the last. A FULL turn needs a second clip, `ClipB_N`, that goes on from the
//      last picture back to the first, and both are joined on this Mac at one steady speed (server/turnJoin.mjs);
//   4. the clip is saved in 1080p and reviewed like any other, knowing that the background changes on purpose.
//
// It is a step of its own, after the normal batches and the portals: a documentary without any of these scenes sends
// Flow and Gemini exactly the same orders as before. Everything it needs from the production comes in `PairRun`, so it
// can be tested without Flow, Gemini or a documentary.
import fs from 'fs';
import path from 'path';
import { CAMERA_TURN_LABELS, cameraTurnOf, isFramePairClip, type CameraTurnKind } from '../src/utils/cameraTurns';
import { buildFlowDeleteAndRedoPrompt, buildFlowInitialImagesBatchPrompt, flowInitialImageName, flowVideoClipName } from './flowCdpDriver';
import { runDrawing } from './portalClip';

export { isFramePairClip };

type Aspect = '16:9' | '9:16';
type StepState = 'pending' | 'working' | 'done' | 'error' | 'skipped';

/** The only model of this step: free, and the one that holds a first and a last frame. */
export const PAIR_VIDEO_MODEL = 'Veo 3.1 - Lite [Lower Priority]';
/** what that model makes */
export const PAIR_VIDEO_SECONDS = 8;
/** scenes sent to Flow in one order (two pictures each) */
const SCENES_PER_ORDER = 4;

const suffixOf = (aspect: Aspect) => (aspect === '9:16' ? '9_16' : '16_9');
export const flowFinalImageName = (n: number, aspect: Aspect) => `Final_${n}_create_an_image_in_${suffixOf(aspect)}`;
/** the second half of a full turn; the first one carries the scene's usual name */
export const flowSecondHalfName = (n: number, aspect: Aspect) => `ClipB_${n}_generate_a_video_in_${suffixOf(aspect)}`;

/** A picture's or clip's prompt as Flow should get it: without its name (each order writes it) nor «Image 21_END:». */
export function pairPrompt(raw: string, clean: (s: string) => string): string {
  return clean(
    String(raw || '')
      .replace(/^\s*(?:image|imagen)\s*0*\d+_END\s*(?:\[[^\]]*\]\s*)*:\s*/i, '')
      .replace(/\bfix\s+the\s+name\s+to\s+[^\n]+$/i, '')
  );
}

const NOBODY = /,?\s*\b(?:with\s+)?(?:no|zero)\s+people\s+present\b(?:\s+and\s+zero\s+human\s+figures\b)?/gi;
const SOMEBODY = /\b(?:reenactment\s+actors?|man|woman|men|women|boy|girl|person|he|him|his)\b/i;
/**
 * The three prompts of a scene show the same subject. The page writes «with no people present» in each one on its own,
 * when it does not know the trade in it (a lighthouse keeper, 12/24/2026): if any of the three has a person, that
 * sentence goes from all of them.
 */
export function agreeOnPeople(prompts: string[]): string[] {
  const somebody = prompts.some((t) => SOMEBODY.test(t.replace(NOBODY, ' ')));
  return somebody ? prompts.map((t) => t.replace(NOBODY, '')) : prompts;
}

/** What the page adds after a scene's own words: how still everything is, the sound and the style. */
const PAGE_ENDING =
  /,?\s*(?:with\s+(?:no|zero)\s+people\s+present\s+and\s+zero\s+human\s+figures,\s*)?(?:all\s+background\s+furniture,\s+architectural\s+fixtures|solid\s+non-deforming\s+architectural\s+walls|the\s+whole\s+place\s+stays\s+solid\s+and\s+still)\b[\s\S]*$/i;

/**
 * Where the camera is when the turn ends (for a full turn, when it is half way), said the same way every time. What makes
 * Flow travel is the light: with the sun and the shadow on the other side, the ground comes out seen from the other side.
 */
export function endingViewOf(kind: CameraTurnKind | '', firstName: string): string {
  const same = 'with the same pose, the same size and position in the frame, the same camera height, distance and lens';
  if (kind === 'QUARTER') {
    return `The camera has gone a quarter of a circle around the subject of @${firstName}, to the camera's right: the subject is now seen from its left side, in clean profile, facing the LEFT of the frame, ${same}. It is another part of the same place: do not copy the ground, the walls or the background of @${firstName}. A wall or a path that ran away from the camera there now runs across the frame, beyond the subject, and the light that came from one side now comes from beyond the subject, a soft rim on the head and the shoulders.`;
  }
  if (kind === 'HALF' || kind === 'FULL') {
    return `The camera has gone half a circle around the subject of @${firstName}: the exact REVERSE ANGLE at the same instant. The subject is now seen from its opposite side (a person, exactly from BEHIND: the back of the head and of the clothes, no face), ${same}. LEFT and RIGHT are swapped: the light that came from one side of the frame (the sun, when there is one) now comes from the OTHER side, the shadows fall to the OTHER side, and what the subject holds in the right hand is now on the RIGHT side of the frame. The ground and the wall are the ones of the other side of the place: do not copy their stones, joints and cracks from @${firstName}. What was behind the camera is now the background; everything that stood behind the subject there (buildings, trees, hills) is behind the camera and not visible.`;
  }
  return '';
}

/** Told to Flow when the ending picture only turned the subject round. */
const copiedGround = (kind: CameraTurnKind | '', firstName: string) =>
  `It copied the ground and the walls of @${firstName} stone by stone and only turned the subject round, as if the camera had not moved. Draw the place again seen from the new position: ${
    kind === 'QUARTER'
      ? 'the paving and the wall run across the frame and the light comes from beyond the subject'
      : 'left and right swapped, the sun and the long shadow on the OTHER side of the frame'
  }; no stone, joint, crack or plant may be where it is in @${firstName}.`;

// The words that worked in Flow with real clips (12/24/2026)
const TURN_RULES =
  "It is the camera that goes around, not the subject that turns. The camera keeps exactly the same distance, the same height and the same lens, so the subject's size in the frame never changes; constant speed from the first to the last instant, no zoom, no pause; the background slides steadily from left to right behind the subject. The first and the last frame are two views of ONE real place: the camera travels all the way between them, passing the side of the subject; never a dissolve, a cross-fade or a morph from one picture to the other.";
const TURN_ENDING = 'Single continuous shot, strictly no shot changes, cinematic documentary realism, no text, no spoken voice, no human speech, no music.';

/** A turn's own words with the ending of a turn: the page's one says that the background does not move. */
function turnText(body: string): string {
  const sound = body.match(/\bwith\s+subtle\s+ambient\s+foley\s+of\s+[^.]{3,160}\./i)?.[0] || '';
  const own = body.replace(PAGE_ENDING, '').replace(/[,;.\s]+$/, '');
  return [`${own}.`, TURN_RULES, sound && sound[0].toUpperCase() + sound.slice(1), TURN_ENDING].filter(Boolean).join(' ');
}

export interface PairVideo {
  name: string;
  from: string;
  to: string;
  prompt: string;
}

/** The videos a scene needs from Flow: one, or the two halves of a full turn. `text` is its clean video prompt. */
export function pairVideosOf(n: number, kind: CameraTurnKind | '', text: string, aspect: Aspect): PairVideo[] {
  const first = flowInitialImageName(n, aspect, false);
  const last = flowFinalImageName(n, aspect);
  const body = text
    .replace(/\bacross \d+ seconds\b/i, `across ${PAIR_VIDEO_SECONDS} seconds`)
    .replace(/\bfrom 0s to \d+s\b/i, `from 0s to ${PAIR_VIDEO_SECONDS}s`);
  if (kind !== 'FULL') {
    return [{ name: flowVideoClipName(n, aspect), from: first, to: last, prompt: kind ? turnText(body) : body }];
  }
  // each half says what it does before the scene's own words, where the full circle becomes the half it makes
  const halfBody = body
    .replace(/\b(?:an? )?(?:full|complete|whole|entire)[ -](?:circle|turn|orbit|revolution)\b/gi, 'half a circle')
    .replace(/\b360\s*(?:°|-?\s*degrees?\b)/gi, '180 degrees');
  const half = (opening: string) =>
    `${opening} The camera goes around to the camera's right. The subject stays in its place and does not turn. ${turnText(halfBody)}`;
  return [
    {
      name: flowVideoClipName(n, aspect),
      from: first,
      to: last,
      prompt: half('FIRST HALF of a full turn: the camera starts on the exact view of the first frame, goes half a circle around the subject and ends on the exact view of the last frame, on the opposite side.'),
    },
    {
      name: flowSecondHalfName(n, aspect),
      from: last,
      to: first,
      prompt: half('SECOND HALF of the same full turn, in the SAME direction: the camera starts on the exact view of the first frame, goes on half a circle around the subject, along the side not seen yet, and ends on the exact view of the last frame, where the full turn began.'),
    },
  ];
}

/** The order for the ending pictures, each one made from the starting picture of its scene. */
export function buildFlowFinalImagesPrompt(items: Array<{ n: number; kind: CameraTurnKind | ''; prompt: string }>, aspect: Aspect): string {
  const names = items.map((c) => flowFinalImageName(c.n, aspect));
  const turns = items.some((c) => c.kind);
  const others = items.some((c) => !c.kind);
  const header = [
    'Act as a historian and documentary director of photography.',
    `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${items.length} of these ENDING frames.`,
    others
      ? 'Each one belongs to the same scene as the starting frame named in it: use that picture as the visual reference for the subject, the clothes, the place and the light.'
      : 'Each one is the same scene at the same instant as the starting frame named in it: use that picture as the visual reference for the subject, the clothes, the place and the light. Only the point of view changes.',
    ...(others ? [`${turns ? 'In the ones marked [Camera turn] it is the very same instant and only the point of view changes; in the others' : 'It is where the shot ends:'} change only what its own text says.`] : []),
    'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.',
    `Mandatory: rename every generated image strictly to its exact name (${names.join(', ')}).`,
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
  ].join('\n');
  const body = items
    .map((c) => {
      const name = flowFinalImageName(c.n, aspect);
      return `Image ${c.n}_END${c.kind && others ? ' [Camera turn]' : ''} [Same scene as: @${flowInitialImageName(c.n, aspect, false)}] [Image Name: ${name}]: ${finalImageText(c, aspect)} fix the name to ${name}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

const finalImageText = (c: { n: number; kind: CameraTurnKind | ''; prompt: string }, aspect: Aspect) =>
  [c.prompt, endingViewOf(c.kind, flowInitialImageName(c.n, aspect, false))].filter(Boolean).join(' ');

/** The order for the videos: both frames of each one named, and the free model or nothing. */
export function buildFlowPairVideosPrompt(videos: PairVideo[], aspect: Aspect): string {
  const header = [
    `Generate ALL ${videos.length} of these ${aspect} video clips using ${PAIR_VIDEO_MODEL} (0 credits). Do NOT use any other model: if a clip would cost credits or this model cannot make it, do not generate it and say so.`,
    'Every one is Frames to Video with BOTH a first frame and a last frame: use exactly the two images of this project named in each one.',
    `Mandatory: rename every generated video strictly to its exact name (${videos.map((v) => v.name).join(', ')}).`,
    'Each clip is one single continuous shot. No text, no spoken voice, no human speech, no music.',
  ].join('\n');
  const body = videos
    .map(
      (v) =>
        `Clip ${v.name.replace(/^Clip(B?)_(\d+)_.*$/, '$2$1')} [First Frame: @${v.from}] [Last Frame: @${v.to}] [Model: ${PAIR_VIDEO_MODEL}] [Duration: ${PAIR_VIDEO_SECONDS}s] [Video Name: ${v.name}]: ${v.prompt} fix the name to ${v.name}`
    )
    .join('\n\n');
  return `${header}\n\n${body}`;
}

const TURN_IN_WORDS: Record<CameraTurnKind, string> = {
  QUARTER: 'da un cuarto de vuelta (90°) alrededor del sujeto',
  HALF: 'da media vuelta (180°) alrededor del sujeto',
  FULL: 'da una vuelta completa (360°) alrededor del sujeto',
};
/** Every review of a turn has to know it, whoever asks: the reviews of a still background would turn the clip down. */
export const turnReviewNote = (kind: CameraTurnKind) =>
  `En esta escena la cámara ${TURN_IN_WORDS[kind]}: el fondo cambia entero, y que un edificio, un barco o un árbol entre o salga por los lados del cuadro es lo correcto y NO es un fallo, como tampoco que el sol y las sombras cambien de lado ni que el sujeto se vea de frente, de perfil o de espaldas.${kind === 'HALF' ? ' Que la vuelta sea hacia un lado o hacia el otro da igual.' : ''} Compara solo al sujeto, su ropa y lo que lleva.`;
const FINAL_LINES = (cause: string) => [
  'Termina con estas tres líneas exactas, en este orden y al final de todo:',
  'RESUMEN: una frase con lo más importante (si falla, qué falla).',
  'VEREDICTO: ✅ si sirve, ⚠️ si hay un detalle menor que el usuario debe decidir, ❌ si hay que rehacerlo.',
  cause,
];

/** What Gemini is asked about the two pictures, before any video is made. */
export function picturesReviewPrompt(o: { kind: CameraTurnKind | ''; first: string; last: string; video: string }): string {
  const plain = (s: string) => s.replace(/@/g, '');
  const view =
    o.kind === 'QUARTER'
      ? 'en la segunda se ve de perfil, desde su lado izquierdo, mirando hacia la izquierda del cuadro'
      : o.kind
        ? 'en la segunda se ve justo desde el lado contrario (una persona, de espaldas y sin que se le vea la cara)'
        : 'la segunda es a donde tiene que llegar el video';
  return [
    `Revisa las dos imágenes adjuntas ANTES de animarlas: son el primer y el último fotograma de un clip de un documental histórico${o.kind ? ` en el que la cámara ${TURN_IN_WORDS[o.kind]}${o.kind === 'FULL' ? ' (la segunda es la mitad del giro)' : ''}` : ''}.`,
    'Adjuntos, en este orden: 1 = el primer fotograma; 2 = el último.',
    `Prompt de la primera: «${plain(o.first)}»`,
    `Prompt de la segunda: «${plain(o.last)}»`,
    `Prompt del video: «${plain(o.video)}»`,
    ...(o.kind ? ['Las dos son el MISMO instante visto desde dos sitios. Que el fondo sea distinto, y que la luz, las sombras y lo que lleva en la mano estén en la segunda al otro lado del cuadro, es lo correcto cuando la cámara gira: eso no es un fallo.'] : []),
    'Comprueba punto por punto: 1) Es la misma persona, animal, barco, edificio u objeto en las dos: edad, pelo, ropa, forma, y lo que lleva en las manos' +
      (o.kind ? '. ' : ', salvo lo que el prompt de la segunda diga que ha cambiado. ') +
      (o.kind
        ? `2) El punto de vista: ${view}, con un tamaño y una altura de cámara parecidos. 3) El mismo lugar, la misma hora y la misma época. `
        : `2) ${view[0].toUpperCase()}${view.slice(1)}: enseña lo que pide su prompt. 3) El mismo lugar y la misma época. `) +
      '4) El número de personas que piden los prompts, y nadie más en ninguna de las dos. ' +
      '5) Sin texto, letras, logotipos ni marcas de agua que el prompt no pida, sin anacronismos, y con manos, caras y cuerpos sin deformar.',
    ...FINAL_LINES('CAUSA: primera si hay que rehacer la primera imagen, segunda si basta con rehacer la segunda, ninguna si sirven.'),
  ].join('\n');
}

/** What Gemini is asked about the finished clip. */
export function clipReviewPrompt(o: { kind: CameraTurnKind | ''; video: string; seconds: number; frameTimes: number[] }): string {
  const s = Math.round(o.seconds);
  return [
    `Revisa el video adjunto (un solo clip de ${s} segundos para un documental histórico) contra el prompt con el que se creó.`,
    `Adjuntos, en este orden: el video, la imagen de su primer fotograma, la imagen ${o.kind === 'FULL' ? 'de la mitad del giro' : 'de su último fotograma'}${
      o.frameTimes.length ? ` y ${o.frameTimes.length} fotogramas sacados del video en los segundos ${o.frameTimes.map((t) => t.toFixed(1)).join(', ')}` : ''
    }.`,
    ...(o.kind ? [turnReviewNote(o.kind)] : []),
    `Prompt del video: «${o.video.replace(/@/g, '')}»`,
    `1) Describe segundo a segundo (0-1 s, 1-2 s … ${s - 1}-${s} s) lo que se ve y dónde está la cámara.`,
    '2) Escribe una sola línea que empiece por «Objetos:» con el sujeto, lo que lleva puesto y lo que lleva en las manos, y si algo de eso aparece, desaparece, cambia de forma, se deforma o se duplica.',
    '3) Escribe una sola línea que empiece por «Personas:» con cuántas personas se ven al principio, en medio y al final, y cuántas pide el prompt.',
    o.kind
      ? '4) Es ❌ si el sujeto cambia de cara, edad, ropa o cuerpo; si gira sobre sí mismo en vez de girar la cámara; si se deforma, se duplica o pierde lo que lleva; si aparece otra persona; si hay un corte, un salto o un parón; si una vista se funde con la otra (dos imágenes a la vez, una transparente) en vez de viajar la cámara entre las dos; o si la cámara vuelve atrás o casi no gira.'
      : '4) Es ❌ si algo se deforma, aparece o desaparece sin motivo, hay un corte, o el video no llega a su último fotograma.',
    ...FINAL_LINES('CAUSA: imagen si el fallo ya está en las imágenes, video si aparece al animar, ninguna si no hay fallo.'),
  ].join('\n');
}

export interface TurnJoinInfo {
  durationSec: number;
  meetAt: number;
  /** how different the two halves look where they meet (0 = the same picture) */
  difference: number;
  /** false: the background slides one way in the first half and the other way in the second */
  sameWay?: boolean;
  tookMs: number;
}
export interface TurnJoinResult {
  ok: boolean;
  info?: TurnJoinInfo;
  error?: string;
  stopped?: boolean;
}

export const turnJoinerPath = () => path.join(process.cwd(), 'server', 'turnJoin.mjs');

/** The two halves of a full turn as one clip at one steady speed, in background priority. `out` is whole or is not there. */
export async function joinFullTurn(
  ffmpegBin: string,
  o: { first: string; second: string; out: string; durationSec: number; aspect?: Aspect; draft?: boolean },
  opts: { timeoutMs?: number; shouldStop?: () => boolean } = {}
): Promise<TurnJoinResult> {
  const tmp = path.join(path.dirname(o.out), `.${path.basename(o.out)}.tmp`);
  try {
    fs.rmSync(tmp, { force: true });
    const info = await runDrawing<TurnJoinInfo>(
      turnJoinerPath(),
      'la unión de la vuelta',
      { ...o, out: tmp, ffmpeg: ffmpegBin },
      tmp,
      opts.timeoutMs || 30 * 60 * 1000,
      opts.shouldStop
    );
    fs.renameSync(tmp, o.out);
    return { ok: true, info };
  } catch (e: any) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, error: String(e?.message || e).slice(0, 200), stopped: Boolean(e?.stopped) };
  }
}

/**
 * A clip whose place slides less than this, in widths of the picture and to the right, is not a turn around the subject:
 * Flow turned the person instead, dissolved one picture into the other, or went the other way. Measured on 17 real clips
 * (12/24/2026): the good ones slide from 0.91 to 1.35 widths, the bad ones 0.44 at most.
 */
export const LEAST_SLIDE = 0.6;
/**
 * Two pictures seen at once: Flow went part of the way and dissolved into the rest (half of the takes of 12/24/2026).
 * Measured on 20 real clips looked at one by one: the eleven with a cross-fade keep at most 0.74 of their edges at their
 * worst moment, or have 0.21 of the picture mixed or more; the nine clean ones keep 0.84 or more, and 0.10 is mixed at most.
 */
export const FADE_KEEPS = 0.79;
export const FADE_MIXED = 0.15;

/** What this Mac measures in a video of a turn (see turnJoin.mjs). */
export interface TurnMeasure {
  /** how far the place slides from beginning to end, in widths of the picture (+ = to the right) */
  widths: number;
  /** the part of its edges that the worst moment keeps, 0 to 1, and its second */
  keeps: number;
  keepsAt: number;
  /** how much of the picture is the sum of two others at the worst moment, 0 to 1, and its second */
  mixed: number;
  mixedAt: number;
  /** the part of the clip where nothing can be seen moving (a black night, a burnt sky, fog), 0 to 1 */
  blind?: number;
}
/** The second at which two pictures are seen at once, or -1. */
export const fadeSecond = (m: TurnMeasure) => (m.keeps <= FADE_KEEPS ? m.keepsAt : m.mixed >= FADE_MIXED ? m.mixedAt : -1);

/** What a video of a turn does, or null when it could not be measured. */
export async function measureTurn(ffmpegBin: string, file: string, opts: { shouldStop?: () => boolean } = {}): Promise<TurnMeasure | null> {
  try {
    const m = await runDrawing<TurnMeasure>(turnJoinerPath(), 'la medida del giro', { ffmpeg: ffmpegBin, measure: file }, '', 10 * 60 * 1000, opts.shouldStop);
    return [m?.widths, m?.keeps, m?.keepsAt, m?.mixed, m?.mixedAt].every((n) => Number.isFinite(n)) ? m : null;
  } catch (e: any) {
    if (!opts.shouldStop?.()) console.warn(`[Giros] No se pudo medir ${path.basename(file)}: ${String(e?.message || e).slice(0, 200)}`);
    return null;
  }
}

/**
 * From here on the ending picture copies the ground and the walls of the starting one: only the subject was turned
 * round, so for Flow the camera has not moved, whatever there is far away. Measured on 18 real pairs (12/24/2026): the
 * copies give 0.72 to 0.97, and none of them turned; the others 0.23 at most.
 */
export const SAME_GROUND = 0.4;

/** How much two pictures have the same ground and walls (0 to 1), or null when it could not be measured. */
export async function measureGrounds(ffmpegBin: string, first: string, last: string, opts: { shouldStop?: () => boolean } = {}): Promise<number | null> {
  try {
    const m = await runDrawing<{ same: number }>(turnJoinerPath(), 'la comparación de los suelos', { ffmpeg: ffmpegBin, pictures: [first, last] }, '', 5 * 60 * 1000, opts.shouldStop);
    return Number.isFinite(m?.same) ? m.same : null;
  } catch (e: any) {
    if (!opts.shouldStop?.()) console.warn(`[Giros] No se pudo comparar ${path.basename(first)} con ${path.basename(last)}: ${String(e?.message || e).slice(0, 200)}`);
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ the production step

export interface PairDriver {
  /** while true, a question of Flow about spending credits is never accepted */
  refuseCredits?: boolean;
  /** Flow asked for credits and was told no */
  creditsRefused?: boolean;
  /** does Flow want the user in its window (CAPTCHA, sign-in)? */
  checkGateOrLogin?(): Promise<{ blocked: boolean; reason?: string }>;
  findExistingMediaNames(names: string[], opts: { projectUrl?: string }): Promise<{ found: Set<string> }>;
  sendPromptAndWait(
    prompt: string,
    opts: { timeoutMs: number; shouldStop: () => boolean }
  ): Promise<{ ok: boolean; blocked?: boolean; blockedReason?: string; error?: string; projectUrl?: string; chatUrl?: string }>;
  waitForMediaItemsReady(
    names: string[],
    opts: { projectUrl?: string; timeoutMs: number; shouldStop: () => boolean }
  ): Promise<{ missing: string[]; blocked?: boolean; blockedReason?: string }>;
  downloadVideo1080p(
    name: string,
    dir: string,
    opts: { projectUrl?: string; timeoutMs: number; shouldStop: () => boolean }
  ): Promise<{ ok: boolean; filePath?: string; error?: string }>;
}

/** The part of a clip's state (in the production's own file) that this step reads and writes. */
export interface PairState {
  image: StepState;
  video: StepState;
  videoFile?: string;
  imageAttempts: number;
  videoAttempts: number;
  review?: any;
  reviews?: any[];
  imageCheck?: any;
  imageChecks?: number;
  note?: string;
  updatedAt: number;
  replaceVideo?: any;
  /** «Rehacer» by hand: what is in Flow is not good any more, whatever its review said, until Flow takes the new order */
  redoAsked?: boolean;
  /** … «imagen y video»: both pictures are made again too. Also while a new starting picture waits for its ending one. */
  redoPictures?: boolean;
  /** its ending picture insists on copying the ground of the starting one (see `copied` below) */
  copiedGround?: boolean;
  /**
   * The clip that was in the folder when «Rehacer» was pressed, if it was not a rejected one, with its review: when none
   * of the new ones goes round, it is not lost for them.
   */
  stays?: { review?: any };
}

export interface PairLook {
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  cause: string;
  [more: string]: any;
}

export interface PairRun {
  aspect: Aspect;
  /** the documentary's scenes of this kind still to be made, in order */
  clips: any[];
  driver: PairDriver;
  stateOf(clip: any): PairState;
  secondsOf(clip: any): number;
  cleanPrompt(raw: string): string;
  projectUrl(): string | undefined;
  keepUrls(r: { projectUrl?: string; chatUrl?: string }): void;
  stopNow(): boolean;
  /** Flow wants the user (CAPTCHA, sign-in): the whole production stops, with this reason */
  block(reason: string): void;
  say(line: string): void;
  save(): void;
  working(kind: 'image' | 'video' | 'review', n: number): void;
  downloadDir: string;
  tempDir: string;
  /** a picture of the Flow project as a file in `tempDir`, or '' */
  pictureFile(name: string, stem: string): Promise<string>;
  /** Gemini's look at some files; null when there is none to be had (reviews off, no answer); 'stop': the production is stopping */
  look(what: 'pictures' | 'clip', n: number, prompt: string, files: string[]): Promise<PairLook | null | 'stop'>;
  /** false: nobody looks at anything (review switched off) */
  reviews: boolean;
  frames(file: string, n: number): Promise<Array<{ t: number; file: string }>>;
  /** full path of the scene's clip when it is already in the folder and only its review is missing, or '' */
  clipOnDisk(clip: any): string;
  /** saves the clip in the documentary's folder under the scene's name and gives back its full path */
  saveClip(clip: any, file: string): Promise<string>;
  /** a rejected clip: a copy is kept apart and the scene is marked as waiting for a new one */
  reject(clip: any, file: string): void;
  join(o: { first: string; second: string; out: string; durationSec: number; aspect: Aspect }): Promise<TurnJoinResult>;
  /** how far the place slides in a downloaded turn (measureTurn); null: not known */
  turned?(file: string): Promise<TurnMeasure | null>;
  /** how much the two pictures of a turn have the same ground (measureGrounds); null: not known */
  sameGround?(first: string, last: string): Promise<number | null>;
  maxPictureLooks: number;
  maxVideoTries: number;
  countLook?(l: PairLook, again: boolean, gaveUp: boolean): void;
}

interface Scene {
  clip: any;
  n: number;
  kind: CameraTurnKind | '';
  st: PairState;
  first: string;
  last: string;
  firstPrompt: string;
  lastPrompt: string;
  videoPrompt: string;
  videos: PairVideo[];
  /** something could not be made: the scene waits for the next run, with its reason in the note */
  failed: boolean;
  files: string[];
  picturesRedone: boolean;
  /** a picture was made in this run: a video left in Flow from the earlier ones does not match it */
  newPictures: boolean;
  /** how many times each video has been asked for again for what this Mac measured (at most MAX_TURN_REMAKES in a run) */
  turnRemakes: number[];
  /** what is saved still is not a turn */
  notATurn: string;
  /** what is saved is a turn, but two pictures are seen at once at some moment */
  faded: string;
  /** nobody could tell on this Mac whether the camera goes round (the measure failed or took too long) */
  notMeasured: boolean;
  /** its ending picture insists on copying the ground: its video is made once and not again */
  copied: boolean;
  /** some video of it was in Flow when the run began */
  inFlow: boolean;
}

const MIN = 60 * 1000;
/** free tries of each video that turns out not to go round its subject, or that dissolves half way */
const MAX_TURN_REMAKES = 4;
/** … and of its ending picture, when it copies the ground of the starting one */
const MAX_COPIED_GROUNDS = 3;
const COPIED_NOTE =
  'La imagen final calca el suelo y los muros de la inicial. Pide en la inicial un sol bajo desde un lado y, en la final, el sol y la sombra desde el lado contrario.';
const NO_ANSWER = 'El clip se guardó, pero Gemini no contestó a su revisión.';
/** more than this without anything seen moving, and nobody can tell whether the camera goes round */
const TOO_BLIND = 0.5;
const iconOf = (v: string) => (v === 'ok' ? '✅' : v === 'warn' ? '⚠️' : '❌');
const nameOf = (s: Scene) => (s.kind ? CAMERA_TURN_LABELS[s.kind] : 'imagen inicial y final');

function sceneOf(x: PairRun, clip: any): Scene {
  const n = Number(clip.clipNumber);
  const kind = cameraTurnOf(clip);
  const [firstPrompt, lastPrompt, videoPrompt] = agreeOnPeople(
    [clip.imagePrompt, clip.endImagePrompt, clip.videoPrompt].map((t) => pairPrompt(t, x.cleanPrompt))
  );
  const st = x.stateOf(clip);
  return {
    clip,
    n,
    kind,
    st,
    first: flowInitialImageName(n, x.aspect, false),
    last: flowFinalImageName(n, x.aspect),
    firstPrompt,
    lastPrompt,
    videoPrompt,
    videos: pairVideosOf(n, kind, videoPrompt, x.aspect),
    failed: false,
    files: [],
    picturesRedone: false,
    newPictures: false,
    turnRemakes: [0, 0],
    notATurn: '',
    faded: '',
    notMeasured: false,
    copied: Boolean(st.copiedGround),
    inFlow: false,
  };
}

function fail(x: PairRun, s: Scene, step: 'image' | 'video', why: string) {
  s.failed = true;
  s.st[step] = 'error';
  s.st.note = why.slice(0, 240);
  s.st.updatedAt = Date.now();
  x.say(`⚠️ Clip ${s.n} (${nameOf(s)}): ${s.st.note}`);
}

/**
 * One order to Flow and the wait for what it makes. The names that never appeared, or 'stop'. An order Flow did not
 * confirm in time is not a failure yet: what it made is looked for all the same. `accepted` is called as soon as Flow
 * has taken the order, unless it was one to make something again and Flow, that asked for credits first, was told no.
 *
 * The driver gives up after a minute and a half without seeing anything move, and the free videos may wait in Flow's
 * queue for longer than that (14 of 44 waits, 12/2026): here the wait goes on for what is missing until its minutes are
 * over, and the whole project is looked at once more before saying that Flow did not make it.
 */
async function ask(
  x: PairRun,
  prompt: string,
  names: string[],
  minutes: number,
  /** `redo`: what is asked for takes the place of something that has the same name in Flow */
  o: { redo?: boolean; accepted?: () => void } = {}
): Promise<{ missing: Set<string>; error: string } | 'stop'> {
  x.driver.creditsRefused = false;
  const order = await x.driver.sendPromptAndWait(prompt, { timeoutMs: minutes * MIN, shouldStop: x.stopNow });
  if (order.blocked) {
    x.block(order.blockedReason || 'Google Flow pidió verificación en Chrome.');
    return 'stop';
  }
  if (order.ok) {
    x.keepUrls(order);
    if (!(o.redo && x.driver.creditsRefused)) o.accepted?.();
    x.save();
  }
  if (x.stopNow()) return 'stop';
  // It never got to Flow (no box, no button): there is nothing to wait for, and an old one with the same name must not
  // pass for the new one. When Flow is only slow, it was sent, and may still be on its way.
  if (!order.ok && !/no terminó en/i.test(order.error || '')) return { missing: new Set(names), error: order.error || 'Flow no recibió el pedido.' };
  const until = Date.now() + minutes * MIN;
  let missing = names;
  for (let round = 0; round < minutes && missing.length; round++) {
    const left = until - Date.now();
    if (left <= 0 || (round > 0 && x.driver.creditsRefused)) break;
    if (round === 1) x.say(`⏳ Flow va lento: sigo esperando ${missing.length} de ${names.length} (${missing.map((n) => n.replace(/_(?:create|generate)_.*$/, '')).join(', ')})…`);
    const ready = await x.driver.waitForMediaItemsReady(missing, { projectUrl: x.projectUrl(), timeoutMs: left, shouldStop: x.stopNow });
    if (ready.blocked) {
      x.block(ready.blockedReason || 'Google Flow pidió verificación en Chrome.');
      return 'stop';
    }
    if (x.stopNow()) return 'stop';
    missing = ready.missing || [];
  }
  if (missing.length) {
    const { found } = await x.driver.findExistingMediaNames(missing, { projectUrl: x.projectUrl() });
    missing = missing.filter((n) => !found.has(n));
  }
  const why = x.driver.creditsRefused ? 'Pedía créditos y no se aceptaron: no se gastó nada.' : order.ok ? '' : order.error || '';
  // Flow may ask before deleting the old one: what there is under those names is still it
  if (o.redo && x.driver.creditsRefused) return { missing: new Set(names), error: why };
  return { missing: new Set(missing), error: why };
}

/** Something could not be brought from Flow: if it is because Flow wants the user in its window, everything stops there. */
async function flowWantsUser(x: PairRun): Promise<boolean> {
  const gate = await x.driver.checkGateOrLogin?.().catch(() => null);
  if (!gate?.blocked) return false;
  x.block(gate.reason || 'Google Flow pidió verificación en Chrome.');
  return true;
}

const pairFile = (s: Scene) => `${s.first} + ${s.last}`;
/** These two pictures were looked at in an earlier run (approved, or left for the user to decide). */
const alreadyLooked = (s: Scene) => {
  const seen = s.st.imageCheck;
  return Boolean(seen) && seen.file === pairFile(s) && (seen.verdict !== 'bad' || Boolean(seen.gaveUp));
};
const alive = (list: Scene[]) => list.filter((s) => !s.failed);
const numbers = (list: Scene[]) => list.map((s) => s.n).join(', ');

/**
 * About to ask for another picture of these scenes: a video that was already in Flow comes from the earlier ones, and is
 * made again, also if everything stops before that.
 */
function withNewPictures(x: PairRun, list: Scene[]) {
  for (const s of list) {
    s.newPictures = true;
    if (s.inFlow) s.st.redoAsked = true;
  }
  x.save();
}

/** Asks for the starting pictures that are missing. */
async function makeFirstPictures(x: PairRun, scenes: Scene[]): Promise<'stop' | void> {
  if (!scenes.length) return;
  for (const s of scenes) {
    s.st.image = 'working';
    s.st.imageAttempts += 1;
  }
  x.working('image', scenes[0].n);
  x.say(`🎥 Giros de cámara (clips ${numbers(scenes)}): enviando ${scenes.length} imagen(es) inicial(es) a Flow (Nano Banana 3 · 0 cr)…`);
  const prompt = buildFlowInitialImagesBatchPrompt(
    scenes.map((s) => ({ clipNumber: s.n, imagePrompt: s.firstPrompt })),
    x.aspect
  );
  withNewPictures(x, scenes);
  const r = await ask(x, prompt, scenes.map((s) => s.first), 7);
  if (r === 'stop') return 'stop';
  for (const s of scenes) {
    if (r.missing.has(s.first)) fail(x, s, 'image', `Flow no hizo la imagen inicial. ${r.error}`.trim());
  }
}

/** Asks for the ending pictures; `stale` ones are in Flow already but no longer match their starting picture. */
async function makeLastPictures(x: PairRun, scenes: Scene[], stale: Map<number, string> = new Map()): Promise<'stop' | void> {
  const fresh = scenes.filter((s) => !stale.has(s.n));
  const again = scenes.filter((s) => stale.has(s.n));
  for (const s of scenes) {
    s.st.image = 'working';
    s.st.imageAttempts += 1;
  }
  const orders: Array<{ list: Scene[]; prompt: string }> = [];
  if (fresh.length) {
    orders.push({ list: fresh, prompt: buildFlowFinalImagesPrompt(fresh.map((s) => ({ n: s.n, kind: s.kind, prompt: s.lastPrompt })), x.aspect) });
  }
  if (again.length) {
    orders.push({
      list: again,
      prompt: buildFlowDeleteAndRedoPrompt(
        again.map((s) => ({
          oldName: s.last,
          kind: 'image' as const,
          fixReason: stale.get(s.n) || '',
          prompt: `The same scene ${s.kind ? 'at the same instant as' : 'as'} @${s.first}, which is the visual reference for the subject, the clothes, the place and the light. ${finalImageText({ n: s.n, kind: s.kind, prompt: s.lastPrompt }, x.aspect)}`,
          modelLabel: 'Nano Banana 3',
        })),
        x.aspect
      ),
    });
  }
  for (const o of orders) {
    x.working('image', o.list[0].n);
    x.say(`🎥 Giros de cámara (clips ${numbers(o.list)}): ${stale.size && o.list === again ? 'rehaciendo' : 'enviando'} ${o.list.length} imagen(es) final(es), hechas a partir de la inicial (Nano Banana 3 · 0 cr)…`);
    withNewPictures(x, o.list);
    const r = await ask(x, o.prompt, o.list.map((s) => s.last), 7, { redo: o.list === again });
    if (r === 'stop') return 'stop';
    for (const s of o.list) {
      if (r.missing.has(s.last)) fail(x, s, 'image', `Flow no hizo la imagen final${s.kind ? ' del giro' : ''}. ${r.error}`.trim());
    }
  }
}

/** Pictures Gemini rejected: the starting one too when the fault is there, and always the ending one, which is made from it. */
async function remakePictures(x: PairRun, list: Array<{ s: Scene; reason: string; both: boolean }>): Promise<'stop' | void> {
  const firsts = list.filter((r) => r.both);
  if (firsts.length) {
    // stopped between the new starting picture and its ending one, the two in Flow would be of different subjects
    for (const f of firsts) f.s.st.redoPictures = true;
    x.save();
    x.say(`🔁 Giros de cámara: borrando y rehaciendo ${firsts.length} imagen(es) inicial(es) con ❌ (Nano Banana 3 · 0 cr)…`);
    const r = await ask(
      x,
      buildFlowDeleteAndRedoPrompt(
        firsts.map((f) => ({ oldName: f.s.first, kind: 'image' as const, fixReason: f.reason, prompt: f.s.firstPrompt, modelLabel: 'Nano Banana 3' })),
        x.aspect
      ),
      firsts.map((f) => f.s.first),
      6,
      { redo: true }
    );
    if (r === 'stop') return 'stop';
    for (const f of firsts) if (r.missing.has(f.s.first)) fail(x, f.s, 'image', `Flow no rehízo la imagen inicial. ${r.error}`.trim());
  }
  const rest = list.filter((r) => !r.s.failed);
  if (rest.length && (await makeLastPictures(x, rest.map((r) => r.s), new Map(rest.map((r) => [r.s.n, r.reason])))) === 'stop') return 'stop';
  for (const r of rest) if (!r.s.failed) r.s.st.redoPictures = undefined;
}

/** Both pictures of a scene as files in `s.files`; false when Flow does not give them. */
async function picturesToFiles(x: PairRun, s: Scene, tag: string): Promise<boolean> {
  for (const f of s.files) fs.rmSync(f, { force: true });
  s.files = [];
  for (const [name, side] of [[s.first, 'a'], [s.last, 'b']] as const) {
    const file = await x.pictureFile(name, `giro_${s.n}_${side}_${tag}`);
    if (file) s.files.push(file);
  }
  return s.files.length === 2;
}

/**
 * The two pictures of each scene before any video: measured on this Mac (the ending one must not copy the ground of the
 * starting one) and then looked at by Gemini, when the reviews are on. What is wrong is made again, a few times.
 */
async function checkPictures(x: PairRun, scenes: Scene[]): Promise<'stop' | void> {
  let toLook = alive(scenes);
  const looks = new Map<number, number>();
  const copies = new Map<number, number>();
  const allowed = Math.max(1, x.maxPictureLooks);
  for (let pass = 0; toLook.length; pass++) {
    const again: Array<{ s: Scene; reason: string; both: boolean }> = [];
    for (const s of toLook) {
      if (x.stopNow()) return 'stop';
      if (!(await picturesToFiles(x, s, String(pass)))) {
        if (await flowWantsUser(x)) return 'stop';
        fail(x, s, 'image', 'Flow no entregó las dos imágenes de la escena.');
        continue;
      }
      s.copied = false;
      s.st.copiedGround = undefined;
      const same = s.kind && x.sameGround ? await x.sameGround(s.files[0], s.files[1]) : null;
      if (x.stopNow()) return 'stop';
      if (same !== null) x.say(`📐 Clip ${s.n}: el suelo y los muros de sus dos imágenes se parecen ${inSpanish(same)} de 1 (calcados: desde ${inSpanish(SAME_GROUND)}).`);
      else if (s.kind && x.sameGround) x.say(`⚠️ Clip ${s.n}: no se pudo comparar en la Mac el suelo de sus dos imágenes. Sigue sin esa comprobación.`);
      if (same !== null && same >= SAME_GROUND) {
        const times = (copies.get(s.n) || 0) + 1;
        copies.set(s.n, times);
        if (times <= MAX_COPIED_GROUNDS) {
          x.say(`🔁 Clip ${s.n} (${nameOf(s)}): la imagen final calca el suelo de la inicial y solo gira al personaje. Flow hace otra (0 cr · repetición ${times} de ${MAX_COPIED_GROUNDS} como mucho)…`);
          again.push({ s, reason: copiedGround(s.kind, s.first), both: false });
          continue;
        }
        // its video cannot go round, however many times it is made
        s.copied = true;
        s.st.copiedGround = true;
        s.st.note = COPIED_NOTE;
        x.say(`⚠️ Clip ${s.n}: ${s.st.note}`);
      }
      const looked = looks.get(s.n) || 0;
      if (!x.reviews || looked >= allowed) {
        s.st.image = 'done';
        continue;
      }
      x.working('review', s.n);
      x.say(`🔎 Clip ${s.n} (${nameOf(s)}): Gemini compara la imagen inicial y la final (${looked + 1}/${allowed})…`);
      const seen = await x.look('pictures', s.n, picturesReviewPrompt({ kind: s.kind, first: s.firstPrompt, last: s.lastPrompt, video: s.videoPrompt }), s.files);
      if (seen === 'stop') return 'stop';
      s.st.image = 'done';
      if (!seen) continue;
      looks.set(s.n, looked + 1);
      const lastLook = looked + 1 >= allowed;
      const bad = seen.verdict === 'bad';
      s.st.imageChecks = (s.st.imageChecks || 0) + 1;
      s.st.imageCheck = { ...seen, file: pairFile(s), hash: '', at: Date.now(), ...(bad && lastLook ? { gaveUp: true } : {}) };
      x.countLook?.(seen, bad && !lastLook, bad && lastLook);
      x.say(`${iconOf(seen.verdict)} Clip ${s.n} · imágenes de la escena: ${seen.summary.slice(0, 200)}`);
      if (bad && !lastLook) again.push({ s, reason: seen.summary, both: /primera|dos|ambas/i.test(seen.cause) });
      else if (bad) {
        s.st.note = `Las imágenes siguen mal tras ${allowed} intentos: mira el clip antes de usarlo, y que su «Image NN_END» describa a la misma persona y el mismo lugar que su «Image NN».`;
        x.say(`⚠️ Clip ${s.n}: ${s.st.note}`);
      }
      x.save();
    }
    if (!again.length) return;
    if ((await remakePictures(x, again)) === 'stop') return 'stop';
    toLook = alive(again.map((r) => r.s));
  }
}

/** Asks for videos: new ones, or the rejected ones again (deleted first, so no two share a name). */
async function makeVideos(x: PairRun, scenes: Scene[], has: Set<string>, redo: Map<number, string>): Promise<'stop' | void> {
  const orders: Array<{ list: Scene[]; videos: PairVideo[]; prompt: string }> = [];
  // one half made from the earlier pictures does not go with the other: both are made again
  for (const s of scenes) if (s.newPictures && !redo.has(s.n) && s.videos.some((v) => has.has(v.name))) redo.set(s.n, 'Its two frames are new: it must go from one to the other.');
  const fresh = scenes.filter((s) => !redo.has(s.n));
  const freshVideos = fresh.flatMap((s) => s.videos.filter((v) => !has.has(v.name)));
  if (freshVideos.length) orders.push({ list: fresh.filter((s) => s.videos.some((v) => !has.has(v.name))), videos: freshVideos, prompt: buildFlowPairVideosPrompt(freshVideos, x.aspect) });
  const old = scenes.filter((s) => redo.has(s.n));
  if (old.length) {
    orders.push({
      list: old,
      videos: old.flatMap((s) => s.videos),
      prompt: buildFlowDeleteAndRedoPrompt(
        old.flatMap((s) =>
          s.videos.map((v) => ({
            oldName: v.name,
            kind: 'video' as const,
            fixReason: redo.get(s.n) || '',
            prompt: `Frames to Video with BOTH a first and a last frame, with ${PAIR_VIDEO_MODEL} (0 credits) and no other model. ${v.prompt}`,
            modelLabel: PAIR_VIDEO_MODEL,
            startingFrame: v.from,
            endingFrame: v.to,
            durationSec: PAIR_VIDEO_SECONDS,
          }))
        ),
        x.aspect
      ),
    });
  }
  for (const o of orders) {
    if (x.stopNow()) return 'stop';
    for (const s of o.list) {
      s.st.video = 'working';
      s.st.videoAttempts += 1;
    }
    x.working('video', o.list[0].n);
    x.say(`🎬 Giros de cámara (clips ${numbers(o.list)}): ${o.list === old ? 'rehaciendo' : 'generando'} ${o.videos.length} video(s) entre su imagen inicial y su final con ${PAIR_VIDEO_MODEL} (0 cr)…`);
    x.save();
    const marks = o.list.map((s) => ({ s, review: s.st.review, redoAsked: s.st.redoAsked }));
    const r = await ask(x, o.prompt, o.videos.map((v) => v.name), 12, {
      redo: o.list === old,
      accepted: () => {
        // from here on Flow has the new one, or is making it: a run stopped before it is saved only has to bring it, and
        // must not take it for the rejected one (whose review stays in `reviews`)
        for (const s of o.list) {
          s.newPictures = false;
          s.st.review = undefined;
          s.st.redoAsked = undefined;
        }
      },
    });
    // Told no before the old ones were deleted: they still have to be made again, also when it stops right here
    if (o.list === old && x.driver.creditsRefused) {
      for (const m of marks) {
        m.s.st.review = m.review;
        m.s.st.redoAsked = m.redoAsked || !(m.s.st.replaceVideo && m.review?.verdict === 'bad') || undefined;
      }
      x.save();
    }
    if (r === 'stop') return 'stop';
    for (const s of o.list) {
      const gone = s.videos.filter((v) => r.missing.has(v.name)).length;
      if (gone) fail(x, s, 'video', `Flow no hizo ${s.videos.length > 1 ? `${gone} de las 2 mitades del giro` : 'el video de la escena'}. ${r.error}`.trim());
    }
  }
}

const inSpanish = (n: number) => n.toFixed(2).replace('.', ',');

/** A video in which the camera did not go round, or that dissolves half way, is deleted in Flow and made again, on its own. */
async function remakeTurn(x: PairRun, s: Scene, i: number, faded: boolean): Promise<'stop' | void> {
  const v = s.videos[i];
  s.turnRemakes[i] += 1;
  const prompt = buildFlowDeleteAndRedoPrompt(
    [
      {
        oldName: v.name,
        kind: 'video' as const,
        fixReason: faded
          ? 'In that version the first frame dissolved into the last one half way: two pictures were seen at once, one of them transparent, with two outlines of the subject. It must be ONE continuous move of the camera in which every instant is a single sharp picture: no dissolve, no cross-fade, no double exposure, no flash of light. The subject must not turn, and the place behind it has to slide steadily during the whole clip.'
          : 'In that version the camera did not travel around the subject: the place behind hardly moved or moved the wrong way, the subject turned round by itself, or one picture dissolved into the other. The subject must not turn, and the place behind it has to slide steadily from left to right during the whole clip.',
        prompt: `Frames to Video with BOTH a first and a last frame, with ${PAIR_VIDEO_MODEL} (0 credits) and no other model. ${v.prompt}`,
        modelLabel: PAIR_VIDEO_MODEL,
        startingFrame: v.from,
        endingFrame: v.to,
        durationSec: PAIR_VIDEO_SECONDS,
      },
    ],
    x.aspect
  );
  const r = await ask(x, prompt, [v.name], 12, { redo: true });
  if (r === 'stop') return 'stop';
  if (r.missing.has(v.name)) fail(x, s, 'video', `Flow no rehízo el video del giro. ${r.error}`.trim());
}

/**
 * One video of a scene, downloaded; when it should go round the subject and does not, or dissolves half way, another one
 * is asked for. The best one that goes round is kept apart meanwhile: the next may be worse, or never come.
 */
async function bringVideo(x: PairRun, s: Scene, i: number): Promise<string | 'stop'> {
  const v = s.videos[i];
  const half = s.videos.length > 1 ? ` de la mitad ${i + 1} de 2` : '';
  const which = s.videos.length > 1 ? ` en la mitad ${i + 1}` : '';
  let best: { file: string; score: number; why: string } | null = null;
  const drop = (file?: string) => {
    if (file) fs.rmSync(file, { force: true });
  };
  /** the video that is brought in the end; whatever was kept apart and is not it goes */
  const bring = (file: string) => {
    if (best && best.file !== file) drop(best.file);
    return file;
  };
  const useBest = () => {
    s.faded = `Medido en la Mac: ${best!.why}. Mira el clip.`;
    return best!.file;
  };
  for (;;) {
    x.working('video', s.n);
    x.say(`⬇️ Clip ${s.n} (${nameOf(s)}): descarga 1080p${half}…`);
    const d = await x.driver
      .downloadVideo1080p(v.name, x.downloadDir, { projectUrl: x.projectUrl(), timeoutMs: 6 * MIN, shouldStop: x.stopNow })
      .catch((e: any): { ok: boolean; filePath?: string; error?: string } => ({ ok: false, error: String(e?.message || e).slice(0, 180) }));
    if (x.stopNow()) {
      drop(d.filePath);
      return bring('stop');
    }
    if (!d.ok || !d.filePath) {
      drop(d.filePath);
      if (await flowWantsUser(x)) return bring('stop');
      if (best) return useBest();
      fail(x, s, 'video', d.error || 'No se pudo descargar en 1080p desde Flow.');
      return '';
    }
    const m = s.kind && x.turned ? await x.turned(d.filePath) : null;
    // stopped while it was being measured: the video is still in Flow, and is measured when it is brought again
    if (x.stopNow()) {
      drop(d.filePath);
      return bring('stop');
    }
    if (m === null) {
      if (best) {
        // of this one nothing is known; the one kept apart does go round
        drop(d.filePath);
        return useBest();
      }
      if (s.kind && x.turned) {
        s.notMeasured = true;
        x.say(`⚠️ Clip ${s.n}${half}: no se pudo medir en la Mac si la cámara da la vuelta. Sigue adelante sin esa comprobación.`);
      }
      return bring(d.filePath);
    }
    // always said, with its numbers: the limits can be corrected if one day they turn a good one down
    x.say(
      `📐 Clip ${s.n}${half}: el fondo corre ${inSpanish(m.widths)} veces el ancho de la imagen (en un giro, al menos ${inSpanish(LEAST_SLIDE)}); en su peor momento conserva ${inSpanish(m.keeps)} de los bordes y hay ${inSpanish(m.mixed)} de mezcla (es un fundido con ${inSpanish(FADE_KEEPS)} o menos, o con ${inSpanish(FADE_MIXED)} o más).${
        s.kind === 'HALF' && m.widths <= -LEAST_SLIDE ? ' Gira hacia el otro lado, que en una media vuelta vale igual.' : ''
      }`
    );
    const blind = (m.blind || 0) > TOO_BLIND;
    // a half turn ends behind the subject whichever way it goes: the other way is as good
    const goesRound = blind || (s.kind === 'HALF' ? Math.abs(m.widths) : m.widths) >= LEAST_SLIDE;
    const fade = fadeSecond(m);
    if (goesRound && fade < 0) {
      // (what is seen of it is not enough on its own: it goes round only if the rest goes on the same way)
      if (blind || Math.abs(m.widths) * (1 - (m.blind || 0)) < LEAST_SLIDE) {
        s.notMeasured = true;
        x.say(`⚠️ Clip ${s.n}${half}: el fondo es demasiado liso para saber si la cámara da la vuelta. Sigue adelante sin esa comprobación.`);
      }
      return bring(d.filePath);
    }
    const what = goesRound
      ? `hacia el segundo ${Math.round(fade)}${which} se ven dos imágenes a la vez (un fundido) en vez de una cámara que sigue girando`
      : `la cámara no da la vuelta${which}: el fondo corre ${inSpanish(m.widths)} veces el ancho de la imagen, y en un giro de verdad cerca de 1`;
    // a turn with a cross-fade is still a turn: of those, the least dissolved is the one to keep
    const score = m.keeps - m.mixed;
    if (goesRound && (!best || score > best.score)) {
      drop(best?.file);
      const file = path.join(x.tempDir, `giro_${s.n}_${i + 1}_mejor.mp4`);
      drop(file);
      fs.renameSync(d.filePath, file);
      best = { file, score, why: what };
    } else if (goesRound || best) {
      drop(d.filePath);
    }
    // with one half that does not go round, the whole clip cannot: the other half is not made again and again
    if (s.copied || s.notATurn || s.turnRemakes[i] >= MAX_TURN_REMAKES) {
      // Gemini's review and the user decide about a cross-fade
      if (best) return useBest();
      s.notATurn = `Medido en la Mac: ${what}.`;
      return d.filePath;
    }
    drop(d.filePath);
    if (x.stopNow()) return bring('stop');
    x.say(`🔁 Clip ${s.n} (${nameOf(s)}): ${what}. Flow hace otro (0 cr · repetición ${s.turnRemakes[i] + 1} de ${MAX_TURN_REMAKES} como mucho)…`);
    const again = await remakeTurn(x, s, i, goesRound).catch((e: any) => fail(x, s, 'video', `No se pudo pedir otro video del giro: ${String(e?.message || e).slice(0, 180)}`));
    if (again === 'stop') return bring('stop');
    if (s.failed) {
      if (!best) return '';
      s.failed = false;
      x.say(`↩️ Clip ${s.n}${half}: me quedo con la mejor toma que ya había.`);
      return useBest();
    }
  }
}

/** The scene's clip in the documentary's folder: downloaded in 1080p and, for a full turn, joined from its two halves. */
async function bringClip(x: PairRun, s: Scene): Promise<string | 'stop'> {
  const got: string[] = [];
  const joined = path.join(x.tempDir, `vuelta_${s.n}.mp4`);
  s.notATurn = '';
  s.faded = '';
  s.notMeasured = false;
  try {
    for (let i = 0; i < s.videos.length; i++) {
      const file = await bringVideo(x, s, i);
      if (file === 'stop' || !file) return file;
      got.push(file);
    }
    if (s.st.stays && s.st.replaceVideo && s.notATurn) {
      const seen = s.st.stays.review;
      // no tries counted, as with one made by hand: no review of it is owed
      s.st.video = 'done';
      s.st.videoAttempts = 0;
      s.st.videoFile = s.st.replaceVideo.file;
      s.st.replaceVideo = undefined;
      s.st.stays = undefined;
      s.st.note = `Flow no logró otra versión que dé la vuelta (${Math.max(...s.turnRemakes) + 1} intentos): se queda el clip que había. ${s.copied ? COPIED_NOTE : ''}`.trim();
      // for the user to decide, whatever its review said: it may be from before the scene was a turn
      s.st.review = { ...seen, verdict: 'warn', summary: `${s.st.note}${seen?.summary ? ` Su última revisión decía: ${seen.summary}` : ''}`, cause: seen?.cause || '', at: Date.now(), videoFile: s.st.videoFile };
      s.st.updatedAt = Date.now();
      x.save();
      x.say(`⚠️ Clip ${s.n} (${nameOf(s)}): ${s.st.note}`);
      return '';
    }
    let file = got[0];
    let kept = '';
    if (got.length === 2) {
      x.say(`🔄 Clip ${s.n}: uniendo las dos medias vueltas en esta Mac, a una sola velocidad…`);
      const j = await x.join({ first: got[0], second: got[1], out: joined, durationSec: x.secondsOf(s.clip), aspect: x.aspect });
      if (j.stopped || x.stopNow()) return 'stop';
      if (!j.ok) {
        // half a turn is not kept as the whole one: the clip that was there stays, and both halves are still in Flow
        fail(x, s, 'video', `No se pudieron unir las dos medias vueltas (${j.error || 'sin motivo'}). Siguen en Flow: al retomar solo hay que unirlas.`);
        return '';
      }
      file = joined;
      if (j.info?.sameWay === false) kept = 'La segunda media vuelta gira al revés que la primera: mira el clip.';
      // the second half did not begin on the picture the first one ends with (3 is what a clean pair measures)
      else if ((j.info?.difference || 0) > 14) kept = 'Las dos mitades no casan bien donde se unen: mira la mitad del clip.';
    }
    if (!kept) kept = s.faded;
    if (!kept && s.notMeasured) kept = 'No se pudo medir en la Mac si la cámara da la vuelta: mira el clip.';
    const saved = await x.saveClip(s.clip, file);
    s.st.video = 'done';
    // brought from Flow without asking for it in this run: with no tries counted it would pass for a clip made by hand,
    // and one stopped before its review would never have it
    s.st.videoAttempts = Math.max(1, s.st.videoAttempts || 0);
    s.st.videoFile = path.basename(saved);
    s.st.replaceVideo = undefined;
    s.st.stays = undefined;
    s.st.review = undefined;
    s.st.note = kept || (s.st.imageCheck?.gaveUp ? s.st.note : '');
    s.st.updatedAt = Date.now();
    x.save();
    x.say(`✅ Clip ${s.n} (${nameOf(s)}): guardado en 1080p (${s.st.videoFile}).${kept ? ` ⚠️ ${kept}` : ''}`);
    return saved;
  } catch (e: any) {
    fail(x, s, 'video', `No se pudo guardar el clip del giro: ${String(e?.message || e).slice(0, 180)}`);
    return '';
  } finally {
    for (const f of [...got, joined]) fs.rmSync(f, { force: true });
  }
}

/** Brings the clip, has it reviewed, and makes it again while it is ❌ and tries are left. */
async function finishScene(x: PairRun, s: Scene): Promise<'stop' | void> {
  let onDisk = x.clipOnDisk(s.clip);
  for (;;) {
    if (x.stopNow()) return 'stop';
    const saved = onDisk || (await bringClip(x, s));
    onDisk = '';
    if (saved === 'stop') return 'stop';
    if (saved && s.notATurn) {
      // measured, not a matter of opinion: Gemini is not asked, and the clip stays marked for the user
      s.st.review = { verdict: 'bad', summary: s.notATurn, cause: 'video', at: Date.now(), videoFile: path.basename(saved) };
      s.st.reviews = [...(s.st.reviews || []), s.st.review].slice(-6);
      s.st.note = `❌ La cámara no da la vuelta. ${s.copied ? COPIED_NOTE : `Son ${Math.max(...s.turnRemakes) + 1} intentos: revísalo a mano o lleva la escena a otro lugar (abierto y parecido por todos lados).`}`;
      x.say(`❌ Clip ${s.n} (${nameOf(s)}): ${s.notATurn}`);
      x.save();
      return;
    }
    if (!saved || !x.reviews) return;
    if (s.files.length < 2) await picturesToFiles(x, s, 'v');
    const frames = await x.frames(saved, s.n);
    x.working('review', s.n);
    x.say(`🔍 Clip ${s.n} (${nameOf(s)}): Gemini revisa el video segundo a segundo…`);
    const seconds = s.kind === 'FULL' ? x.secondsOf(s.clip) : PAIR_VIDEO_SECONDS;
    const seen = await x.look('clip', s.n, clipReviewPrompt({ kind: s.kind, video: s.videoPrompt, seconds, frameTimes: frames.map((f) => f.t) }), [saved, ...s.files, ...frames.map((f) => f.file)]);
    if (seen === 'stop') return 'stop';
    if (!seen) {
      s.st.note = s.st.note || NO_ANSWER;
      x.save();
      return;
    }
    if (s.st.note === NO_ANSWER) s.st.note = '';
    s.st.review = { ...seen, at: Date.now(), videoFile: path.basename(saved) };
    s.st.reviews = [...(s.st.reviews || []), s.st.review].slice(-6);
    x.say(`${iconOf(seen.verdict)} Clip ${s.n} (${nameOf(s)}): ${seen.summary.slice(0, 220)}`);
    x.save();
    if (seen.verdict !== 'bad') return;
    if (s.st.videoAttempts >= x.maxVideoTries) {
      s.st.note = `❌ sigue mal tras ${x.maxVideoTries} intentos: revísalo a mano.`;
      x.save();
      return;
    }
    // the clip stays in the folder, marked, until the new one takes its place
    x.reject(s.clip, saved);
    s.st.video = 'pending';
    x.save();
    if (seen.cause === 'imagen' && !s.picturesRedone) {
      s.picturesRedone = true;
      // what was measured and looked at were the earlier ones
      s.st.imageCheck = undefined;
      for (const f of s.files) fs.rmSync(f, { force: true });
      s.files = [];
      if ((await remakePictures(x, [{ s, reason: seen.summary, both: true }])) === 'stop') return 'stop';
      if (s.failed) return;
      if ((await checkPictures(x, [s])) === 'stop') return 'stop';
      if (s.failed) return;
    }
    if ((await makeVideos(x, [s], new Set(), new Map([[s.n, seen.summary]]))) === 'stop') return 'stop';
    if (s.failed) return;
  }
}

async function runGroup(x: PairRun, group: any[]): Promise<'stop' | void> {
  const scenes = group.map((c) => sceneOf(x, c));
  try {
    const toMake = scenes.filter((s) => !x.clipOnDisk(s.clip));
    for (const s of toMake) s.st.note = s.st.imageCheck?.gaveUp ? s.st.note : '';
    if (toMake.length) {
      const all = toMake.flatMap((s) => [s.first, s.last, ...s.videos.map((v) => v.name)]);
      const { found } = await x.driver.findExistingMediaNames(all, { projectUrl: x.projectUrl() });
      for (const s of toMake) s.inFlow = s.videos.some((v) => found.has(v.name));
      // what is in Flow is not good any more: its review said ❌, or the user asked for another one by hand
      const byHand = (s: Scene) => Boolean(s.st.redoAsked);
      // … or it was made when the scene had no ending picture yet (if the two were looked at, it was only not seen now)
      const oneFrame = (s: Scene) => s.inFlow && !found.has(s.last) && s.st.imageCheck?.file !== pairFile(s);
      const again = (s: Scene) => (Boolean(s.st.replaceVideo) && s.st.review?.verdict === 'bad') || byHand(s) || oneFrame(s);
      const redo = new Map(
        toMake
          .filter((s) => again(s) && s.videos.some((v) => found.has(v.name)))
          .map((s) => [s.n, String(s.st.review?.summary || (byHand(s) ? 'El usuario pidió otra versión de esta escena.' : oneFrame(s) ? 'That video was made without the ending picture of the scene.' : 'Corregir el fallo de la revisión anterior.'))])
      );
      const wanted = toMake.filter((s) => redo.has(s.n) || s.videos.some((v) => !found.has(v.name)));
      const ready = toMake.length - wanted.length;
      if (ready) x.say(`♻️ Giros de cámara: ${ready} escena(s) ya tienen su video en Flow (0 cr extra).`);

      const noFirst = wanted.filter((s) => !found.has(s.first));
      if ((await makeFirstPictures(x, noFirst)) === 'stop') return 'stop';
      const noLast = alive(wanted).filter((s) => !found.has(s.last));
      // an ending picture left from another starting one does not match the new one
      const stale = new Map(alive(noFirst).filter((s) => found.has(s.last)).map((s) => [s.n, 'It must match the new starting frame.']));
      const lasts = alive(wanted).filter((s) => noLast.includes(s) || stale.has(s.n));
      if (lasts.length && (await makeLastPictures(x, lasts, stale)) === 'stop') return 'stop';
      const otherPictures = alive(wanted).filter((s) => s.st.redoPictures && !noFirst.includes(s));
      if (otherPictures.length) {
        const r = await remakePictures(x, otherPictures.map((s) => ({ s, reason: 'El usuario pidió otra imagen para esta escena.', both: true })));
        if (r === 'stop') return 'stop';
      }
      for (const s of alive(wanted)) s.st.redoPictures = undefined;
      const made = [...noFirst, ...lasts, ...otherPictures];
      const lookAt = alive(wanted).filter((s) => made.includes(s) || !alreadyLooked(s));
      if ((await checkPictures(x, lookAt)) === 'stop') return 'stop';
      if ((await makeVideos(x, alive(wanted), found, redo)) === 'stop') return 'stop';
    }
    for (const s of alive(scenes)) {
      if ((await finishScene(x, s)) === 'stop') return 'stop';
    }
  } finally {
    for (const s of scenes) {
      for (const f of s.files) fs.rmSync(f, { force: true });
      // stopped half way: the scene is still to be made, without an error
      if (s.st.image === 'working') s.st.image = 'pending';
      if (s.st.video === 'working') s.st.video = 'pending';
    }
    x.save();
  }
}

/** Makes every scene of `x.clips`. What goes wrong with one scene stays in its note and does not hold the others. */
export async function runPairScenes(x: PairRun): Promise<void> {
  const before = x.driver.refuseCredits;
  x.driver.refuseCredits = true;
  try {
    for (let i = 0; i < x.clips.length; i += SCENES_PER_ORDER) {
      if (x.stopNow()) return;
      if ((await runGroup(x, x.clips.slice(i, i + SCENES_PER_ORDER))) === 'stop') return;
    }
  } finally {
    x.driver.refuseCredits = before;
  }
}
