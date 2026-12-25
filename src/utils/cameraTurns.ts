// Scenes where the camera goes around someone or something (12/24/2026, asked by the user: every documentary has at
// least one portal, one quarter turn, one half turn and one full turn).
//
// Tried in Google Flow that day: with only the starting picture the camera barely moved and the man turned round by
// himself; with a starting AND an ending picture the quarter and the half turn came out clean with the free model. So a
// turn is always a scene with `endImagePrompt` («Image NN_END»), and its kind is read from the words of its own video
// prompt, not from a new field: a tab that was not reloaded would drop a field it does not know, and a turn written by
// hand works the same.
//
// Used by the page (what is asked to Gemini, the Stage 6 audit) and by the server (server/turnScenes.ts). No imports.

export const CAMERA_TURN_KINDS = ['QUARTER', 'HALF', 'FULL'] as const;
export type CameraTurnKind = (typeof CAMERA_TURN_KINDS)[number];

export const CAMERA_TURN_LABELS: Record<CameraTurnKind, string> = {
  QUARTER: 'cuarto de vuelta',
  HALF: 'media vuelta',
  FULL: 'vuelta completa',
};
export const CAMERA_TURN_LABELS_PLURAL: Record<CameraTurnKind, string> = {
  QUARTER: 'cuartos de vuelta',
  HALF: 'medias vueltas',
  FULL: 'vueltas completas',
};

/** Documentaries shorter than this carry no compulsory turns (nor portals). */
export const CAMERA_TURN_MIN_DOC_SEC = 120;

/** promptConfig key: minutes between camera turns (src/utils/sceneQuotas.ts). */
export const CAMERA_TURNS_INTERVAL_KEY = 'GIROS_INTERVALO_MIN';

/** The beginning of 12/24/2026 in New York, the day of the rule. */
export const CAMERA_TURNS_SINCE = '2026-12-24T05:00:00.000Z';
/**
 * The rule is for the documentaries begun since then: one from before does not suddenly miss scenes that nobody asked
 * for, not even when Dirección V2 is switched on in it by hand. It does carry them once the user picks in it how often
 * they come.
 */
export function asksForCameraTurns(
  doc: { createdAt?: string; promptConfig?: Record<string, any> } | null | undefined,
  cinemaV2: boolean
): boolean {
  if (!cinemaV2) return false;
  if (String(doc?.promptConfig?.[CAMERA_TURNS_INTERVAL_KEY] ?? '').trim()) return true;
  return Date.parse(String(doc?.createdAt || '')) >= Date.parse(CAMERA_TURNS_SINCE);
}

export function getCameraTurnQuota(totalDocSec: number): number {
  return Number.isFinite(totalDocSec) && totalDocSec >= CAMERA_TURN_MIN_DOC_SEC ? CAMERA_TURN_KINDS.length : 0;
}

// Only what the CAMERA does counts: a man may walk in a full circle, a lens may revolve 360 degrees and twelve monks may
// stand in a half circle in front of a camera that does not move.
const SLOWLY = String.raw`(?:(?:[a-z]+ly|then|now|itself|that|is|keeps|begins to|starts to)\s+){0,4}`;
/** Verbs that already mean going round something. */
const ORBITS_RE = new RegExp(String.raw`\bcamera(?:,[^,.;]{0,70},)?\s+${SLOWLY}(?:orbits?|orbiting|arcs?|arcing|circles|circling|revolves?|revolving)\b`, 'gi');
/** Verbs that only mean it with «around» or the figure they draw. */
const MOVES_RE = new RegExp(
  String.raw`\bcamera\s+${SLOWLY}(?:rotat(?:es|ing)|sweeps?|sweeping|swings?|swinging|goes|going|travels?|travell?ing|moves?|moving|glides?|gliding|flies|flying|turns?|turning|makes?|making|traces?|tracing|draws?|drawing|completes?|completing|describes?|describing)\b`,
  'gi'
);
/** The movement as the name of the shot: «a 90-degree arc around…», «orbital shot, 180 degrees, around…». */
const SHOT_RE = /\b(?:90|180|360)\s*(?:°|-?\s*degrees?)\s+(?:(?:slow|smooth|steady)\s+)?(?:camera\s+)?(?:arc|orbit|turn)\w*(?=[^.;,]{0,25}\baround\b)|\b(?:orbit(?:al|ing)?|arc)(?:\s+shot)?(?=(?:\s+of|,)\s+[^.;]{0,40}\baround\b)/gi;
/** What the camera goes straight in to is a thing, also when it is round: «straight toward the full circle of the compass rose until it fills the frame». */
const GOAL_RE = /\bstraight (?:in |forward )?(?:towards?|into)\b[^,.;]*?\buntil\b(?=[^,.;]{0,90}?\bfills? the\b)/gi;

const DEGREES_RE = /\b(90|180|360)\s*(?:°|-?\s*degrees?\b|(?=\s+around\b))/i;
const OF_CIRCLE = String.raw`[ -](?:of )?(?:an? |the )?(?:full )?(?:circle|turn|orbit|revolution)\b`;
const QUARTER_RE = new RegExp(String.raw`\bquarter${OF_CIRCLE}`, 'i');
// (not «the half circle of seated judges»)
const HALF_RE = new RegExp(String.raw`\bhalf${OF_CIRCLE}(?!\s+of\b)|\bsemi-?circ(?:le|ular)\b(?!\s+of\b)`, 'i');
const FULL_RE = /\b(?:full|complete|whole|entire)[ -](?:circle|turn|orbit|revolution)\b|\ball the way (?:a)?round\b/i;

/** The degrees first; then the words, the smaller figure before «a quarter of a full circle» reads as a full one. */
function measureOf(words: string): CameraTurnKind | '' {
  const degrees = words.match(DEGREES_RE)?.[1];
  if (degrees) return degrees === '90' ? 'QUARTER' : degrees === '180' ? 'HALF' : 'FULL';
  return QUARTER_RE.test(words) ? 'QUARTER' : HALF_RE.test(words) ? 'HALF' : FULL_RE.test(words) ? 'FULL' : '';
}

/** How much the camera goes round in a video prompt, or '' when it does not say so. A clip of two shots never is a turn. */
export function cameraTurnOfText(videoPrompt: string | undefined | null): CameraTurnKind | '' {
  const text = String(videoPrompt || '')
    .replace(/[\u2010-\u2013]/g, '-')
    .replace(/[\u00a0\u202f]/g, ' ')
    .replace(/º/g, '°')
    .replace(/\bone[ -]hundred(?: and|-and)?[ -]eighty\b/gi, '180')
    .replace(/\bthree[ -]hundred(?: and|-and)?[ -]sixty\b/gi, '360')
    .replace(/\bninety\b/gi, '90')
    .replace(GOAL_RE, 'straight until');
  if (/\bcut to a second shot\b/i.test(text)) return '';
  for (const re of [ORBITS_RE, MOVES_RE, SHOT_RE]) {
    for (const m of text.matchAll(re)) {
      // from the verb to the end of its own phrase: what the subject does meanwhile comes after «while»
      const phrase = text.slice(m.index + (re === SHOT_RE ? 0 : m[0].length), m.index + m[0].length + 260).split(/[.;]|\bwhile\b/i)[0];
      const near = phrase.slice(0, re === SHOT_RE ? m[0].length + 60 : 90);
      if (re === MOVES_RE && !/\b(?:a?round|circle|semi-?circ\w+|arc|orbit)\b/i.test(near)) continue;
      // what comes after «as», up to the next comma, is somebody else's («… as the key makes a half turn»)
      const kind = measureOf(near.replace(/\bas\b[^,]*/gi, ''));
      if (kind) return kind;
      if (re === ORBITS_RE && /\bin front\b.*\bto (?:exactly )?behind\b/i.test(phrase)) return 'HALF';
      if (re === ORBITS_RE && /\bin front\b.*\bto the (?:left|right) side\b/i.test(phrase)) return 'QUARTER';
    }
  }
  return '';
}

/**
 * Which way the camera goes round: to its left (true), and the subject is then seen from its right side, facing the right
 * of the frame; or to its right. The words of the video say it, or else the ones of its ending picture. Told nothing,
 * Google Flow goes to its left, and with an ending picture seen from the other side it has to dissolve into it: the same
 * walk failed three times to the right and came out at the first try to the left (12/24/2026).
 */
export function cameraGoesLeft(clip: PairClipLike | null | undefined): boolean {
  const plain = (t: unknown) => String(t || '').replace(/\u2019/g, "'");
  // what the camera does comes before «while»: after it, a horse may turn to its right
  const video = plain(clip?.videoPrompt);
  const before = video.split(/\bwhile\b/i)[0];
  const camera = /\bcamera\b/i.test(before) ? before : video;
  const last = (t: string, re: RegExp) => [...t.matchAll(re)].pop()?.[1].toLowerCase();
  // («keeping the low wall to the camera's right, to the camera's left»: the way it goes is said last)
  const way =
    last(camera, /\b(?:to|towards?|on) (?:the )?camera(?:'s)?(?: own)? (left|right)\b/gi) ||
    last(camera, /\b(?:to|towards?) its(?: own)? (left|right)\b(?! (?:side|profile|flank))/gi);
  if (way) return way === 'left';
  const side = camera.match(/\bfront\b[^.;]{0,40}?\b(?:to|past|passing|along|around|by) (?:the|its|his|her|their|the [\w' -]{2,30}'s) (left|right) (?:side|profile|flank)\b/i)?.[1];
  if (side) return side.toLowerCase() === 'right';
  const slides = camera.match(/\bbackground\b[^.;]{0,40}\bfrom (?:left|right) to (left|right)\b/i)?.[1];
  if (slides) return slides.toLowerCase() === 'left';
  const ending = plain(clip?.endImagePrompt);
  const seen = ending.match(/\bseen from (?:the|its|his|her|their) (left|right) side\b/i)?.[1];
  if (seen) return seen.toLowerCase() === 'right';
  // (the one who faces that way is the person: a shadow «falling toward the left of the frame» says nothing of the camera)
  const faces = ending.match(/\b(?:facing|walking|marching|looking|heading)(?: and [a-z]+ing)?(?: to| towards?)?(?: the)? (left|right)\b/i)?.[1];
  return faces?.toLowerCase() !== 'left';
}

const TURN_WORDS: Record<CameraTurnKind, string> = {
  QUARTER: 'the camera orbits a quarter of a circle, 90 degrees, around the subject',
  HALF: 'the camera orbits half a circle, 180 degrees, around the subject',
  FULL: 'the camera orbits a full circle, 360 degrees, around the subject',
};
/** A video prompt whose turn was only in its tag, saying it in words; one that already says how much is left alone. */
export function sayCameraTurn(videoPrompt: string, kind: CameraTurnKind): string {
  if (cameraTurnOfText(videoPrompt)) return videoPrompt;
  return /\bshowing\s+/i.test(videoPrompt)
    ? videoPrompt.replace(/\bshowing\s+/i, (m) => `${m}${TURN_WORDS[kind]}, `)
    : `${videoPrompt.replace(/[.\s]+$/, '')}, ${TURN_WORDS[kind]}.`;
}

type PairClipLike = {
  imagePrompt?: string;
  videoPrompt?: string;
  endImagePrompt?: string;
  isStaticBroll?: boolean;
  vfxEngine?: string;
  portalType?: string;
};

/**
 * A scene Flow makes between a starting and an ending picture: it has both prompts and a video prompt. A «portal» also
 * has two pictures but no video, and a still B-Roll has no video at all.
 */
export function isFramePairClip(clip: PairClipLike | null | undefined): boolean {
  if (!clip || clip.isStaticBroll) return false;
  if (String(clip.vfxEngine || '').trim().toUpperCase() === 'LAB2_BLENDER' || String(clip.portalType || '').trim()) return false;
  const enough = (s: string | undefined) => String(s || '').trim().length > 20;
  return enough(clip.imagePrompt) && enough(clip.endImagePrompt) && enough(clip.videoPrompt);
}

/** The kind of turn of a scene, or '' when it is not one (or has no ending picture, so Flow could not hold it). */
export function cameraTurnOf(clip: PairClipLike | null | undefined): CameraTurnKind | '' {
  return isFramePairClip(clip) ? cameraTurnOfText(clip?.videoPrompt) : '';
}

const STANDS_STILL_RE =
  /\bonly (?:his|her|their) (?!(?:\w+ )?(?:hands?|arms?|fingers|legs|feet)\b)[^.;]*\b(?:moves?|stirs?|sways?|flutters?|flickers?)\b|\b(?:stays?|stands?|remains?|keeps?|holds?) (?:\w+ly )?(?:standing|still|motionless)\b/i;
const IDLE_VERBS = 'standing|staying|still|looking|watching|waiting|staring|gazing|facing|holding|gripping|wearing|carrying|leaning|resting|guarding';
/** What clothes, hair and flames do by themselves. */
const BY_THEMSELVES = 'moving|stirring|swaying|fluttering|flapping|flickering|blowing|streaming|billowing|hanging';
const DOES_SOMETHING_RE = new RegExp(
  String.raw`\b(?:keeps?|goes on|continues?|carries on) (?:\w+ly )?(?!(?:${IDLE_VERBS})\b)\w+ing\b|\b(?!(?:${IDLE_VERBS})\b)\w+ing (?:his|her|the|an?)\b|\b(\w+) after \1\b|\bagain and again\b|` +
    String.raw`\band (?:\w+ly )?(?!(?:only|his|this|its|stands|stays|looks|watches|waits|stares|gazes|faces|holds|wears)\b)\w+s (?:his|her|the|an?)\b|` +
    // («hauling in the rope», «his right arm sweeping…», «and beats on his drum»: told without «keeps» it is an action too)
    String.raw`\bkeeps? on (?!(?:${IDLE_VERBS})\b)\w+ing\b|\bgoes on with\b|\b(?!(?:${IDLE_VERBS}|${BY_THEMSELVES})\b)\w{3,}ing (?:(?:in|out|up|down|away|with|and \w+ing) )?(?:his|her|the|it|them|both)\b|` +
    String.raw`\b(?:hands?|arms?|fingers) (?:\w+ly )?(?:(?!(?:${IDLE_VERBS}|${BY_THEMSELVES})\b)\w+ing|go(?:es)? (?:up|to)|sweeps?|swings?|beats?)\b|` +
    String.raw`\band (?:\w+ly )?(?!(?:only|his|this|its|stands|stays|looks|watches|waits|stares|gazes|faces|holds|wears|leans|rests|breathes|moves|stirs|sways|flutters|\w*(?:hands|arms|eyes|boots|gloves|shoulders|sleeves))\b)\w+s \w+`,
  'i'
);
/**
 * A turn around somebody who does nothing. The first recipe (the morning of 12/24/2026) asked for «stays in place and only
 * his coat moves», and the user turned those down, people like statues: there is no action to go on with, and the scene has
 * to be written again. (Only of a person: a statue or a cross does stand still.)
 */
export function turnOfSomebodyIdle(clip: PairClipLike | null | undefined): boolean {
  if (!cameraTurnOf(clip)) return false;
  const action = String(clip?.videoPrompt || '').match(/\bwhile\b([^.;]*)/i)?.[1].split(/,\s*(?:fixed subject count|single continuous shot|with subtle ambient)\b/i)[0] || '';
  return /\b(?:he|she|his|her|their)\b/i.test(action) && STANDS_STILL_RE.test(action) && !DOES_SOMETHING_RE.test(action);
}
