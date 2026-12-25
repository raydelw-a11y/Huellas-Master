// Super close-ups of one object (12/24/2026, asked by the user: one every 8 minutes). The starting picture shows ONE
// object whole and by itself; the ending one («Image NN_END»), one detail of it that fills the whole frame; and the camera
// only travels straight toward it.
//
// The user turned down the first ones because the object moved by itself: the ending picture of the pistol had been drawn
// from another angle, and Google Flow turned the pistol to get to it. Asked for as an exact enlargement of the starting
// picture, with nothing moving but the camera, a sextant came out clean with the free model. The server measures that
// enlargement in the scenes whose words say that they go straight in (goesStraightIn in server/turnScenes.ts), and the
// words of these ones always say so.
//
// As a camera turn, the scene is known by the words that stay in its own prompts and not by a new field: see cameraTurns.ts.
// Used by the page (what is asked to Gemini, how its answer is read, the audit of Etapa 6) and by the server (new
// documentaries).
import { cameraTurnOf, isFramePairClip } from './cameraTurns';

/** promptConfig key: minutes between super close-ups (src/utils/sceneQuotas.ts). */
export const CLOSE_UPS_INTERVAL_KEY = 'ACERCAMIENTOS_INTERVALO_MIN';

/** Is a documentary to have them? Only with its own setting, and with Dirección V2. */
export function asksForCloseUps(doc: { promptConfig?: Record<string, any> } | null | undefined, cinemaV2: boolean): boolean {
  return cinemaV2 && Boolean(String(doc?.promptConfig?.[CLOSE_UPS_INTERVAL_KEY] ?? '').trim());
}

/** Its tag, in the «Image NN_END» line: «[CloseUp: OBJECT]». */
export const CLOSE_UP_TAG_RE = /\[Close[- ]?Up\s*:[^\[\]]*\]/i;

/** The camera goes straight in… (what goesStraightIn looks for) */
const GOES_IN_RE = /\bpush(?:es|ing)?[ -]?in\b|\btravels? straight (?:toward|into)\b/i;
/** … until a detail fills the frame… */
const FILLS_RE = /\bfills? the (?:(?:whole|entire|full) )?frame\b/i;
/** … of a thing that does not move. A push-in toward a house or along a deck does not say this. */
const STILL_RE = /\bnothing moves except\b|\bkeeps exactly the position it has in the first frame\b|\bonly the camera moves\b/i;
/** The ending picture is asked for as an enlargement of the starting one… */
const ENLARGED_RE = /\bmagnified\b/i;
/** … or as seen from much closer, when the starting one shows one thing alone: a castle or a ship that the camera comes up to is not one of these. */
const CLOSER_RE = /\bextremely close\b|\bextreme (?:macro|close-?up)\b/i;
const ALONE_RE = /\bone single\b/i;
/** With somebody in it (the eyes of a captain, a hand on a sword) it is not one of these, however close the camera gets. */
const SOMEBODY_RE = /\bportrayed\s+by\b|\breenactment\s+actors?\b|\banonymous\s+(?:man|woman|men|women|person|people)\b/i;

/** A video prompt whose camera goes straight in to a detail of a thing that stays as it was. */
export function closeUpOfText(videoPrompt: string | undefined | null): boolean {
  const text = String(videoPrompt || '').replace(/[\u2010-\u2013]/g, '-');
  return GOES_IN_RE.test(text) && FILLS_RE.test(text) && STILL_RE.test(text);
}

/** A super close-up of an object, with its two pictures: any other pair of pictures is not one. */
export function isObjectCloseUp(clip: Parameters<typeof isFramePairClip>[0]): boolean {
  if (!clip || !isFramePairClip(clip) || cameraTurnOf(clip)) return false;
  const ending = clip.endImagePrompt || '';
  return (
    closeUpOfText(clip.videoPrompt) &&
    (ENLARGED_RE.test(ending) || (CLOSER_RE.test(ending) && ALONE_RE.test(clip.imagePrompt || ''))) &&
    !SOMEBODY_RE.test(`${clip.imagePrompt} ${clip.endImagePrompt} ${clip.videoPrompt}`)
  );
}

const ANY_DETAIL = 'one detail of the object';
/** What the camera goes to, as its video prompt says it: «the chipped grey flint of the flintlock pistol». */
const goalOf = (videoPrompt: string | undefined) => {
  const text = (videoPrompt || '').toLowerCase();
  const goal = text.match(/\b(?:towards?|into)\s+([^,.;]+?)(?=\s+until\b|[,.;])/)?.[1] || ANY_DETAIL;
  // (said by the page and not by Gemini, it does not tell which object: then nothing else in the text may have changed)
  return goal === ANY_DETAIL ? text : goal;
};

/** The super close-up a clip already was, with its words corrected: another object needs its own ending picture. */
export function isSameCloseUp(videoPrompt: string | undefined, before: Parameters<typeof isFramePairClip>[0]): boolean {
  return closeUpOfText(videoPrompt) && isObjectCloseUp(before) && goalOf(videoPrompt) === goalOf(before?.videoPrompt);
}

const VIDEO_WORDS =
  `one slow and steady push-in, the camera travels straight toward ${ANY_DETAIL} until that detail fills the whole frame, nothing moves except the camera; every part of the object keeps exactly the position it has in the first frame, like a photograph, with zero people present`;
const ENDING_WORDS =
  'an exact magnified crop of the first frame centred on one detail of the SAME object, the same line of sight, the same angle and the same light, every edge running in the same direction as in the first frame, only extremely close, so that this detail fills the whole frame, with zero people present';

/** What the format of Etapa 6 says of every clip («vivid natural physical motion», water, wind…): here nothing moves. */
const MOTION_SENTENCES_RE = /\s*\b(?:Coherent 3D spatial perspective|Environmental elements)\b[^.]*\./gi;

/**
 * The video prompt of a super close-up as Gemini wrote it, without those sentences and, when only its tag says what it is,
 * saying it in words.
 */
export function sayCloseUp(videoPrompt: string): string {
  const text = videoPrompt.replace(MOTION_SENTENCES_RE, '');
  if (closeUpOfText(text)) return text;
  return /\bshowing\s+/i.test(text)
    ? text.replace(/\bshowing\s+/i, (m) => `${m}${VIDEO_WORDS}, `)
    : `${text.replace(/[.\s]+$/, '')}, ${VIDEO_WORDS}.`;
}

/**
 * The words of its ending picture, after «Create an image … aspect ratio of», when it does not say them. «Extremely close»
 * is not enough for Flow: that is how the ending picture of the pistol came from another angle.
 */
export function sayCloserPicture(endImagePrompt: string): string {
  if (ENLARGED_RE.test(endImagePrompt)) return endImagePrompt;
  const opening = endImagePrompt.match(/^\s*Create an image(?: in [^,.;]*? aspect ratio)?(?: of)?\s+/i)?.[0] || '';
  return `${opening}${ENDING_WORDS}, ${endImagePrompt.slice(opening.length)}`;
}
