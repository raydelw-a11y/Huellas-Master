// Scenes Flow makes between a STARTING and an ENDING picture (12/24/2026): above all, the camera turns of
// src/utils/cameraTurns.ts (a quarter, a half and a full turn around someone or something).
//
// What was learnt in Flow with four real clips: with the starting picture alone the camera barely moved and the man
// turned round by himself; with both pictures the turn came out clean, with people too, and with the free model
// (Veo 3.1 - Lite [Lower Priority], 0 credits). So each scene here is:
//   1. `Inicial_N`, and `Final_N` made from it (Nano Banana 3): the same action seen from the other side;
//   2. Gemini looks at the two together (same person, right point of view) and what is wrong is made again;
//   3. `Clip_N`, from the first picture to the last. In one take of more than a quarter of a turn the pictures dissolved
//      half way, or whoever walked left the path instead of the camera going round. So a HALF turn is made of two videos,
//      with a third picture, `Perfil_N`, where they meet; and a FULL one of four, with `PerfilB_N` too, the profile from the
//      other side, on the way back to the first picture. They are joined on this Mac at one steady speed (turnJoin.mjs);
//   4. the clip is saved in 1080p and reviewed like any other, knowing that the background changes on purpose.
//
// The first ones were good turns around people as still as statues, and the user turned them down the same day: the person
// has to walk or work all along, and it is the camera that turns, never the person (whom Flow likes to turn round while
// the place hardly moves). Hence what is asked about the action below, and what this Mac measures in each clip.
//
// It is a step of its own, after the normal batches and the portals: a documentary without any of these scenes sends
// Flow and Gemini exactly the same orders as before. Everything it needs from the production comes in `PairRun`, so it
// can be tested without Flow, Gemini or a documentary.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { closeUpOfText } from '../src/utils/objectCloseUps';
import { CAMERA_TURN_LABELS, cameraGoesLeft, cameraTurnOf, isFramePairClip, type CameraTurnKind } from '../src/utils/cameraTurns';
import { sheetsLabel, sheetsRule, type PictureSheet } from '../src/utils/characterSheets';
import { FLOW_FILTER_NOTE, buildFlowDeleteAndRedoPrompt, buildFlowInitialImagesBatchPrompt, flowDeleteFirst, flowInitialImageName, flowVideoClipName } from './flowCdpDriver';
import { MODERN_FROM, closeLookLines, farQuestion, type Pieces } from './closeLook';
import { runDrawing } from './portalClip';
import { visionProgram } from './visionSubjects';

export { isFramePairClip };

type Aspect = '16:9' | '9:16';
type StepState = 'pending' | 'working' | 'done' | 'error' | 'skipped';

/** The only model of this step: free, and the one that holds a first and a last frame. */
export const PAIR_VIDEO_MODEL = 'Veo 3.1 - Lite [Lower Priority]';
/** what that model makes */
export const PAIR_VIDEO_SECONDS = 8;
/**
 * Each of the two videos of a HALF turn. The two together last as long as the scene, so nobody moves at twice their speed:
 * the model also makes 4 seconds with a first and a last frame, for 0 credits (7 of 7 on 12/24/2026)…
 */
export const HALF_PART_SECONDS = 4;
/** … and in the scenes of more than 9 seconds, that two of 4 cannot fill. NOT TRIED in Flow yet: change it here. */
export const LONG_HALF_PART_SECONDS = 6;
/**
 * Each of the four videos of a FULL turn (12/25/2026: a woman who walks along a beach, all the way round, clean). In halves,
 * of 4 seconds or of 8, the pictures dissolved. The four together are longer than the scene: the action is asked for slow.
 */
export const FULL_PART_SECONDS = 4;
/** What the four of them last, up to the picture where each one meets the next. */
const FULL_SECONDS = 14.7;
/** How long each video is asked for in a scene of so many seconds (above 13, two of 6 would leave it short). */
const partSeconds = (kind: CameraTurnKind | '', scene: number): number =>
  kind === 'FULL' ? FULL_PART_SECONDS : kind !== 'HALF' || scene > 13 ? PAIR_VIDEO_SECONDS : scene > 9 ? LONG_HALF_PART_SECONDS : HALF_PART_SECONDS;
/** files that Gemini takes in one question */
const MAX_REVIEW_FILES = 10;
/** scenes sent to Flow in one order … */
const SCENES_PER_ORDER = 4;
/** … and videos: a full turn has four */
const VIDEOS_PER_ORDER = 8;

const suffixOf = (aspect: Aspect) => (aspect === '9:16' ? '9_16' : '16_9');
export const flowFinalImageName = (n: number, aspect: Aspect) => `Final_${n}_create_an_image_in_${suffixOf(aspect)}`;
/** half way through a half turn: seen in profile (see `endingsOf`) */
export const flowMiddleImageName = (n: number, aspect: Aspect) => `Perfil_${n}_create_an_image_in_${suffixOf(aspect)}`;
/** three quarters of the way round a full turn: the profile from the other side */
export const flowOtherSideImageName = (n: number, aspect: Aspect) => `PerfilB_${n}_create_an_image_in_${suffixOf(aspect)}`;
/** The videos of a turn made in several: the first one carries the scene's usual name, and the others are B, C and D. */
export const flowTurnPartName = (n: number, part: number, aspect: Aspect) =>
  part ? `Clip${'BCD'[part - 1]}_${n}_generate_a_video_in_${suffixOf(aspect)}` : flowVideoClipName(n, aspect);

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

/**
 * Somebody else in a scene: a turn goes round ONE person, so whoever is told in the plural is far away («two porters…», «the
 * reapers keep to their own task»). Not the «reenactment actors», who only play that one.
 */
const OTHER_PEOPLE_RE = new RegExp(
  String.raw`\b(?:(?!(?:o|speci|abdo|regi)men\b)[a-z]*(?:men|folk)|people|every(?:one|body) else|(?:tiny|small|distant|other|few|several) figures|crowds?|crews?|famil(?:y|ies)|children|sentries|laundresses` +
    String.raw`|(?:boy|girl|servant|maid|slave|captive|prisoner|peasant|merchant|monk|friar|nun|priest|pilgrim|troop|native|smith|mason|stonemason|blacksmith|shipwright|neighbou?r|pirate|corsair|mariner|emigrant|passenger|convict|knight|noble|shepherd|artisan)s` +
    String.raw`|[a-z]*(?:work|labou?r|port|farm|carri|sail|row|soldi|rid|cart|drov|herd|reap|harvest|mow|sow|glean|weav|trad|vend|sell|settl|travell?|build|carpent|coop|caulk|dock|min|hunt|trapp|warri|arch|musket|gunn|offic|drumm|danc|bak|pott|villag|buccan|privat|plant|woodcutt|stonecutt|onlook|bystand|strang|gather)(?:ers|ors|eers))\b`,
  'i'
);
/**
 * «behind the camera, not seen in this frame: the same path going on toward a long tobacco barn». The page keeps every picture
 * prompt with its colons turned into commas («…, not seen in this frame, the same path…»), so both are read; a bare «behind the
 * camera, …» is not (the comma alone says nothing), nor what goes on with the style or with what there is not.
 */
const BEHIND_STOP = String.raw`(?:no|not|without|zero|with (?:no|zero)|cinematic|photo|documentary|anonymous|portrayed|sharp|8k)\b`;
const BEHIND_OPENS = String.raw`behind the camera(?:,? (?:and )?(?:not|never) seen(?: in (?:this|the) (?:frame|picture|image))?\s*[:,]|\s*:)`;
const BEHIND_CAMERA_RE = new RegExp(
  String.raw`\b${BEHIND_OPENS}(?!\s*${BEHIND_STOP})\s*((?:(?!,\s*${BEHIND_STOP}|(?:,\s*(?:and\s+)?|\s+and\s+)(?:also\s+)?${BEHIND_OPENS})[^.;:]){8,240})`,
  'i'
);
/** … every time a picture says it («…, and also behind the camera, not seen in this frame, four porters…»): each one ends where the next begins. */
const BEHIND_CAMERA_ALL_RE = new RegExp(BEHIND_CAMERA_RE.source, 'gi');
/** What a prompt says that is not there, or not in this picture. */
const NOT_THERE_RE = /\b(?:no|zero|without|nobody|never|not|behind the camera)\b[^,.;]*/gi;
/** Tiny and far away, they came out in blue and red jackets of today: nothing said how they are dressed (12/24/2026). */
const SAME_CLOTHES = 'Everybody far away wears the same period clothes as the rest of the scene.';
/** The three prompts of a turn, saying how the other people are dressed where there are some (in the video, all of them). */
export function dressOthers(prompts: string[]): string[] {
  // (what the starting picture says there is behind its camera is not in it)
  const has = prompts.map((t, i) => OTHER_PEOPLE_RE.test((i ? t : t.replace(BEHIND_CAMERA_ALL_RE, ' ')).replace(NOT_THERE_RE, ' ')));
  return prompts.map((t, i) => (has[i] || (i === 2 && has.includes(true)) ? `${t.replace(/[,;.\s]+$/, '')}. ${SAME_CLOTHES}` : t));
}

/**
 * Two white sailing boats, a motorboat with its wake and some houses of today were far behind two turns that the user had
 * already approved (12/25/2026): nothing said how the place is down to the horizon. It is told as what there is, never as a
 * list of what there is not, which Flow draws; and only of what each picture has: a boat that is named comes out.
 */
const SAME_TIME = 'Everything far away, down to the horizon, is of the same years as the rest of the scene';
const BOAT_RE = /\b(?:(?:row|sail|long|fishing|jolly|ship's)?[- ]?boats?|(?:war|flag)?ships?|sloops?|schooners?|brigs?|brigantines?|canoes?|vessels?|rafts?|galleons?|frigates?|barges?|skiffs?|merchantm[ae]n|harbou?rs?|anchorage|roadstead)\b/i;
/** (a harbour has its ships, named or not; «Port Royal» may be only the name of the town) */
const PORT_RE = /\bport\b/;
const WATER_RE = /\b(?:sea|ocean|bay|river|lake|lagoon|cove|strait|estuary)\b/i;
const HOUSE_RE = /\b(?:houses?|villages?|towns?|city|forts?|fortress|church|barns?|buildings?|streets?|walls?(?! of (?:[a-z-]+ ){0,2}(?:sugar[ -]?cane|canes?|reeds?|rocks?|trees|palms|mangroves?|jungle|forest|bamboo|maize|corn|wheat|grass|vegetation|fog|mist|water|smoke|flames?)\b)|huts?|cottages?|sheds?|warehouses?|quays?|wharf|wharves|jetty|pier|farms?|mills?|plantations?|fences?)\b/i;
/** The three prompts of a turn (its two pictures and its video), saying of what time is what is far away. `year`: 0 when it is not known. */
export function ofItsTime(prompts: string[], year = 0): string[] {
  const said = prompts.map((t, i) => (i ? t : t.replace(BEHIND_CAMERA_ALL_RE, ' ')).replace(NOT_THERE_RE, ' '));
  const ships = said.map((t) => BOAT_RE.test(t) || PORT_RE.test(t));
  const old = Boolean(year) && year < MODERN_FROM;
  return prompts.map((t, i) => {
    const far =
      i === 2
        ? '; between the two views there is only more of the same place'
        : [
            WATER_RE.test(said[i]) && !ships.includes(true) ? 'the water is open and empty all the way out' : '',
            old && ships[i] ? 'every boat and ship is of dark weathered wood, with patched brown sails' : '',
            old && HOUSE_RE.test(said[i]) ? 'every house, wall and fence is of old timber, rough stone or thatch' : '',
          ]
            .filter(Boolean)
            .map((w, k) => (k ? `, and ${w}` : `: ${w}`))
            .join('');
    return `${t.replace(/[,;.\s]+$/, '')}. ${SAME_TIME}${far}.`;
  });
}
/** Those sentences about what is far away, wherever they are in a prompt. */
const SAID_OF_FAR_RE = /\s*\b(?:Everybody far away wears|Everything far away, down to the horizon,)[^.]*\./g;
const saidOfFar = (text: string) => (text.match(SAID_OF_FAR_RE) || []).map((t) => t.trim());

const CENTURIES = 'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth'.split(' ');
/**
 * The year that some texts say the most («1720», «1720s»; «18th-century» counts as its middle). 0 when they say none, or when
 * they speak of times far from one another (a city founded in 1325, conquered in 1521 and dug up today).
 */
export function yearSaidMost(texts: Array<string | undefined | null>): number {
  const times = new Map<number, number>();
  const add = (y: number) => times.set(y, (times.get(y) || 0) + 1);
  for (const t of texts.map((x) => String(x || ''))) {
    for (const m of t.matchAll(/\b(1[0-9]{3}|20[0-2][0-9])s?\b(?!\s*(?:x|×|px|pixels|mm|feet|men|women|people|souls|tons|miles|met(?:er|re)s|workers|pounds)\b)/gi)) add(Number(m[1]));
    for (const m of t.matchAll(/\b(?:(\d{1,2})(?:st|nd|rd|th)|([a-z]+(?:th|st|nd|rd)))[- ]centur(?:y|ies)\b/gi)) {
      const nth = m[1] ? Number(m[1]) : CENTURIES.indexOf(m[2].toLowerCase()) + 1;
      if (nth) add((nth - 1) * 100 + 50);
    }
  }
  const most = [...times].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
  const said = [...times].reduce((sum, [, many]) => sum + many, 0);
  const near = [...times].reduce((sum, [y, many]) => sum + (Math.abs(y - most) <= 60 ? many : 0), 0);
  return near >= said * 0.75 ? most : 0;
}

/** What the page adds after a scene's own words: how still everything is, the sound and the style. */
const PAGE_ENDING =
  /,?\s*(?:with\s+(?:no|zero)\s+people\s+present\s+and\s+zero\s+human\s+figures,\s*)?(?:all\s+background\s+furniture,\s+architectural\s+fixtures|solid\s+non-deforming\s+architectural\s+walls|the\s+whole\s+place\s+stays\s+solid\s+and\s+still)\b[\s\S]*$/i;

const ON_FOOT = 'walk|march|strid|stroll|trudg|plod|wad|pac|patrol|hik|tramp|limp|hobbl|shuffl';
const WALKS_RE = new RegExp(String.raw`\b(?:${ON_FOOT})l?(?:e?s|ing)\b|\bstep (?:after|by) step\b|\b(?:one|a) step at a time\b|\bclimb(?:s|ing)\s+(?:up\s+|down\s+)?(?:the|an?|his|her|their)\s+(?:[\w-]+\s+){0,3}(?:steps|stairs|staircase|stairway|slope|hill|path|ramp)\b|\bstep(?:s|ping) (?:forward|onward|along)\b|\bmak(?:es|ing) (?:his|her|their|its) way\b|\bat a (?:slow |steady |calm )?walk\b`, 'i');
const NOT_WALKING_RE = new RegExp(String.raw`\b(?:(?:never|not|without|nobody|no one|instead of)\s+(?:\w+\s+)?|no\s+(?:\w+\s+){0,3})(?:${ON_FOOT})\w*`, 'gi');
/** The same words when nobody walks: a walking stick, a marching rhythm, «a few paces from the edge». */
const NO_WALK_RE =
  /\bwalking[ -](?:cane|stick|staff|boots?|shoes?)\b|\b(?:walking|marching)[ -](?:pace|rhythm|beat|cadence|tune|song|band|drums?|order)\b|\b(?:few|some|several|many|two|three|four|five|six|ten|twenty|\d+)\s+(?:\w+\s+)?paces\b|\bpaces\s+(?:from|away|ahead|behind|beyond|apart|off)\b/gi;
/** What goes along only when it says along what: «pushes a handcart along the road», and not «hauls up the net». */
const ALONG_RE = new RegExp(
  String.raw`\b(?:push|pull|drag|haul|tow|roll|wheel|carr(?:y|i)|bear|lead|guid|follow|driv|herd|rid|runn?|advanc|go|com|mov|head|proceed|travel|pass|progress)(?:e?s|ing)\b[^.;]{0,70}\b(?:along|down|up)\s+(?:the|an?|one|his|her|their|its)\s+(?:[\w-]+\s+){0,3}` +
    String.raw`(?:road|path|way|track|trail|lane|street|avenue|bridge|causeway|beach|shore|shoreline|waterline|bank|riverbank|jetty|pier|quay|wharf|deck|rampart|terrace|walk|wall|ridge|embankment|dike|dyke|furrow|field|slope|hill)s?\b`,
  'i'
);

/** Where the action of the person ends: what comes after it is about the place, or about the ones far away. */
const ACTION_ENDS_RE = /[;.]|\bfrom the first to the last instant\b/i;
/** A piece between commas that is about somebody else: «two porters…», «the porters carrying sacks…», «… far beyond her». */
const OTHERS_RE =
  /^\s*(?:(?:and|with|while)\s+)?(?:(?:far|beyond|behind|around|two|three|four|five|six|some|several|a few|other|others|another|many|more|people|men|women)\b|(?!(?:his|her|its|their|both|always)\b)(?:the\s+)?(?:[\w-]+\s+){0,3}?[\w-]+s\s+(?:go(?:ing)?\s+on\s+|keep(?:ing)?\s+)?[\w-]+ing\b)|\b(?:far (?:away|beyond|behind|off)|in the (?:distance|(?:back|fore)ground))\b/i;
/** The verb with which an action goes on: before it, only who does it («the water carrier, two full buckets on her yoke, keeps…»). */
const GOES_ON_RE = /\b(?:keeps?|goes on|continues?|carries on|(?:does not|never) stops?)\b/i;

/** The words about the person of the scene in what comes after «while». */
function ownAction(action: string): string {
  const at = Math.max(0, action.search(GOES_ON_RE));
  const pieces = action.slice(at).split(ACTION_ENDS_RE)[0].split(',');
  const others = pieces.findIndex((p, i) => i > 0 && OTHERS_RE.test(p));
  return `${action.slice(0, at)} ${(others < 0 ? pieces : pieces.slice(0, others)).join(',')}`;
}

/**
 * Does the person of the scene go along (true), or work in the same spot? Read in the words of its video prompt, where
 * its action comes after «while»; what comes after another «while» or «as», or after its action is told, is somebody
 * else's («…waves his hat while two women walk along the shore», «…, two porters carrying sacks along the wharf»), except
 * when it goes on with «he» or «she».
 */
export function goesAlong(videoPrompt: string): boolean {
  const own = String(videoPrompt || '')
    // (the page ends every turn with «…stays solid and still while only the camera goes around the subject»)
    .replace(PAGE_ENDING, ' ')
    .replace(/\bwith\s+subtle\s+ambient\s+foley\s+of\s+[^.]*\./gi, ' ')
    .replace(NO_WALK_RE, ' ')
    .replace(NOT_WALKING_RE, ' ');
  const action = (own.match(/\bwhile\b([\s\S]*)/i)?.[1] || own).split(/\b(?:while|as)\b(?!\s+(?:he|she|they|it)\b)/i);
  // (without «while» there is no telling whose words these are: all of them count)
  const words = /\bwhile\b/i.test(own) ? ownAction(action[0]) : own.replace(/\b(?:statue|figure|relief|carving|painting) of [^,.;]*/gi, ' ');
  if (/\b(?:in place|on the spot|(?:in|on) the same spot)\b/i.test(words)) return false;
  return WALKS_RE.test(words) || ALONG_RE.test(words);
}

/** The turn goes round a thing («around the old bronze statue to the camera's left»), and not round a person. */
export const roundAThing = (videoPrompt: string): boolean =>
  /\baround\s+(?:(?:the|an?|one)\s+)?(?:(?!(?:of|by|beside|near|next|with|in|at|on|under|before|who|that|and|to|man|woman|person)\b)[\w'’-]+\s+){0,5}(?:statue|column|cross|monument|obelisk|pillar|bust|sculpture)\b/i.test(
    String(videoPrompt || '')
  );

/**
 * Where the camera is when the turn ends (for a full turn, when it is half way), said the same way every time. What makes
 * Flow travel is the light: with the sun and the shadow on the other side, the ground comes out seen from the other side.
 * The person is never asked for the same pose: it was read as «stay still», and the turns came out around statues.
 * `left`: the camera goes to its own left (cameraGoesLeft), and what was on the right of the frame ends behind the subject
 * in a quarter, and only on the left in half a turn. With the sea straight across in both, only the subject had turned
 * between them, and Flow dissolved one into the other (12/24/2026).
 */
export function endingViewOf(kind: CameraTurnKind | '', firstName: string, goes = false, left = true, thing = false, soft = false): string {
  const [seen, faces, other] = left ? ['right', 'RIGHT', 'LEFT'] : ['left', 'LEFT', 'RIGHT'];
  const same = `${
    thing
      ? 'the thing itself exactly as it was, and what is alive around it (a flag, smoke, the grass) a moment later'
      : goes
      ? 'a moment later in the same walk, at mid-stride with the other foot forward, on the same straight path with nothing in the way'
      : // (at the same instant in both pictures Flow left the arm where it was: a town crier with his bell held up for 8 s)
        'a person at the OTHER END of the same gesture, in full movement and not posing (an arm that was up is now down, or the other way round), with what the hands hold in exactly the same state'
  }, the same size and position in the frame, the same camera height, distance and lens, and no shadow of the camera, of its operator or of anybody who is not in the picture`;
  if (kind === 'QUARTER') {
    return `The camera has gone a quarter of a circle around the subject of @${firstName}, to the camera's ${left ? 'left' : 'right'}: the subject is now seen from its ${seen} side, in clean profile, facing the ${faces} of the frame, ${same}. It is another part of the same place: do not copy the ground, the walls or the background of @${firstName}. What lay along the ${faces} side of @${firstName} now runs straight across the whole frame beyond the subject, from its left edge to its right edge, LEVEL, parallel to the lower edge of the picture and with no vanishing point (what still runs away in a slant is only half of the way), and never across the legs; ${goes ? 'the path itself crosses the frame under the feet; ' : ''}what ran along the ${other} side is behind the camera and not seen, and what was far behind the subject is out of the frame, beyond its ${other} edge. ${
      soft
        ? `The light is the same soft even light as in @${firstName}, from no side, with only the same faint shadow right under the subject.`
        : `The light that came from the ${faces} there now comes from beyond the subject, a soft rim on the head and the shoulders, with the long shadow falling toward the camera (one that came from the ${other}, from behind the camera).`
    }`;
  }
  if (kind === 'HALF' || kind === 'FULL') {
    return `The camera has gone half a circle around the subject of @${firstName}: the exact REVERSE ANGLE. The subject is now seen from its opposite side (a person, exactly from BEHIND: the back of the head and of the clothes, no face), ${same}. LEFT and RIGHT are swapped: whatever is long in the place (the sea, a river, a road, a wall, a row of houses, the edge of a wood) and lay along the ${faces} side of @${firstName} is now ONLY on the ${other} side of the frame, running away in perspective from the ${other.toLowerCase()} edge toward the horizon, and what lay along its ${other} side is now ONLY on the ${faces}. Whatever else is said here, neither of them runs straight across behind the subject: that is how they are seen from the side, half way round. The light that came from one side of the frame (the sun, when there is one) now comes from the OTHER side, the shadows fall to the OTHER side, and what the subject holds in the right hand is now on the RIGHT side of the frame. The ground is another stretch of the same place: do not copy its stones, joints and cracks from @${firstName}. Straight ahead, beyond the subject, is what was behind the camera; everything that stood behind the subject there (buildings, trees, hills) is behind the camera and not visible.`;
  }
  return '';
}

/** Told to Flow when the ending picture only turned the subject round. */
const copiedGround = (kind: CameraTurnKind | '', firstName: string, goes?: boolean, soft?: boolean) =>
  `It copied the ground and the walls of @${firstName} stone by stone and only turned the subject round, as if the camera had not moved. Draw the place again seen from the new position: ${
    kind === 'QUARTER'
      ? `${goes ? 'the path crosses the frame under the feet, ' : ''}what lay along that side runs level beyond the subject, and ${soft ? 'the light is the same soft even one' : 'the light comes from beyond the subject'}`
      : 'left and right swapped, the sun and the long shadow on the OTHER side of the frame'
  }; no stone, joint, crack or plant may be where it is in @${firstName}.`;
// The words that worked in Flow with real clips (12/24/2026)
// (`slow`: a take that shares the length of the scene with another one is played at twice its speed)
const turnRules = (left: boolean, thing: boolean, slow: boolean, goes: boolean) =>
  `It is the camera that goes around, to the camera's ${left ? 'left' : 'right'}, not the subject that turns. The camera sets off in the very first second and keeps exactly the same distance, the same height and the same lens, so the subject's size in the frame never changes; constant speed from the first to the last instant, no zoom, no pause; the background slides steadily from ${left ? 'right to left' : 'left to right'} behind the subject. ${
    thing
      ? 'The thing itself never moves nor turns: only what is alive around it (a flag, smoke, the grass in the wind) keeps moving from the first to the last instant.'
      : `A person is never still like a statue: the action goes on from the first to the last instant, ${
          slow
            ? 'calm and slow, the whole gesture from one end to the other again and again, about once every two seconds, or one long slow step after another, about one each second'
            : 'the whole gesture from one end to the other again and again, at least once every second, or step after step'
        }, always facing the same way in the place and never turning toward the camera.${
          // (Flow took a sailor's needle out of his hand, rolled a paper up, and once let branches cross in front of a woman)
          ' What the hands hold stays in them from the first to the last instant, always the same one and with the same shape.'
        }${goes ? ' Left foot, right foot, each one on its own side of the path: every foot steps firmly on the ground, heel first, and stays there until the next step. Between the camera and the person there is only bare open ground and clear air.' : ''}`
  } Nobody and nothing goes through a wall, a step or an object, and no shadow of the camera, of its operator or of anybody who is not in the picture falls on the ground. The first and the last frame are two views of ONE real place: the camera travels all the way between them; never a dissolve, a cross-fade or a morph from one picture to the other.`;
const TURN_ENDING = 'Single continuous shot, strictly no shot changes, cinematic documentary realism, no text, no spoken voice, no human speech, no music.';

/** A turn's own words with the ending of a turn: the page's one says that the background does not move. */
function turnText(body: string, left: boolean, slow = false): string {
  const sound = body.match(/\bwith\s+subtle\s+ambient\s+foley\s+of\s+[^.]{3,160}\./i)?.[0] || '';
  const others = saidOfFar(body).join(' ');
  const own = body.replace(SAID_OF_FAR_RE, '').replace(PAGE_ENDING, '').replace(/[,;.\s]+$/, '');
  return [`${own}.`, turnRules(left, roundAThing(body), slow, goesAlong(body)), others, sound && sound[0].toUpperCase() + sound.slice(1), TURN_ENDING].filter(Boolean).join(' ');
}

/** Where the page goes on after the last of the scene's own words, with only a comma between them («…beyond him, single continuous shot…»). */
const PAGE_GOES_ON = String.raw`,?\s*\b(?:single continuous|with subtle|fixed subject|the whole place|cinematic documentary|all background furniture|solid non-deforming|with (?:no|zero) people present)\b`;
/**
 * What comes into view behind the person («; as the camera comes round behind him, the beach…», or «; the beach comes into view as
 * the camera…»): only for the part that ends there.
 */
const COMES_BEHIND_RE = new RegExp(
  String.raw`\s*[;,]\s*(?:and\s+)?(?:[^;.,]*\b(?:into view|appears?)\b[^;.,]*\s)?(?:as|when|once) (?:the camera (?:is|comes|goes|gets|moves|swings|sweeps|passes|travels|circles|arrives)|it (?:comes|goes|gets)) (?:a?round )?(?:(?:to|right|exactly) )*behind ` +
    String.raw`(?:him|her|them|it|the\s+[\w-]+)\b(?:(?!${PAGE_GOES_ON})[^;.])*(?=[;.]|${PAGE_GOES_ON}|$)`,
  'i'
);

/** The people far away, told after the sentence of the turn («; far away, small, the porters, in the same period clothes, keep to their own task»). */
const FAR_PEOPLE_RE = new RegExp(String.raw`\s*;\s*(?:and\s+)?(?:far|further) away\b(?:(?!${PAGE_GOES_ON})[^;.])*(?=[;.]|${PAGE_GOES_ON}|$)`, 'i');

/** The way of a whole half turn, however it is told: «from exactly in front of him, past the man's right side, to exactly behind him». */
const WHOLE_PATH_RE = /\b(?:from|starting|beginning)\b[^,.;]{0,24}\bfront\b(?:(?!\bwhile\b)[^.;]){0,130}?\bbehind\b(?:\s+(?:him|her|them|it)\b|\s+the\s+[\w-]+(?:\s+[\w-]+)?(?=\s*,))?/i;
/** … or without that last word: «from the front, passing his right flank, to the back view». */
const TO_THE_BACK_RE = /\bfrom\b[^,.;]{0,24}\bfront(?:al)?\b(?:(?!\bwhile\b)[^.;]){0,130}?\bto (?:the|his|her|its|their|an?) (?:back|rear)\b(?: view\b)?/i;
/** Half a circle in the words that cameraTurnOf reads: «a half turn», «half of a circle», «a slow semicircular path». */
const HALF_CIRCLE_RE =
  /\b(?:an? )?(?:(?:slow|smooth|steady|wide|gentle),? )?(?:semi-?circle|semi-?circular (?:path|arc|orbit|turn|move(?:ment)?)|half[ -](?:of )?(?:an? |the )?(?:full )?(?:circle|turn|orbit|revolution|arc))\b(?! of [a-z])/gi;

/** Changes what a text says of its camera, which comes before «while»: after it, a sailor may give the capstan a half turn to its right. */
function ofTheCamera(text: string, change: (own: string) => string): string {
  const at = text.search(/\bwhile\b/i);
  return /\bcamera\b/i.test(text.slice(0, Math.max(0, at))) ? change(text.slice(0, at)) + text.slice(at) : change(text);
}

/** … and the way back of a full one («…, behind her and all the way round to the front again»). */
const WAY_BACK_RE = /,?\s*\b(?:and|then)\s+(?:then\s+)?(?:all the way\s+)?(?:back|on|round|around)\b[^,.;]{0,60}\b(?:front|starts?|started|began|begins|first (?:frame|view|picture|image))\b(?:\s+again\b)?/i;
/** … which may also come right after the way that is told, wherever that is («…while she walks, from exactly in front, past the right side, to exactly behind and on past the left side to the front again»). */
const WAY_BACK_NEXT_RE = new RegExp(`^${WAY_BACK_RE.source}`, 'i');
/** The words of a scene for one part of its turn: only the way made in it, where the whole one was told. */
function onlyThisWay(own: string, way: string, path: string): string {
  // (the way back is the camera's, and is told before «while»: after it, a cook may stir her pot round and round in front of her)
  const once = ofTheCamera(own, (t) => t.replace(WAY_BACK_RE, ''));
  const told = [WHOLE_PATH_RE, TO_THE_BACK_RE].find((re) => re.test(once));
  if (told) {
    const m = once.match(told)!;
    return once.slice(0, m.index) + path + once.slice(m.index! + m[0].length).replace(WAY_BACK_NEXT_RE, '');
  }
  // («… around the woman to the camera's left, past her right side, while…»)
  return once.replace(
    /\bto the camera's (?:own )?(?:left|right)\b(?:,?\s+past (?:his|her|its|their|the(?: [\w-]+){0,2}(?:'s)?) (?:left|right) side\b)?/i,
    `to the camera's ${way}, ${path}`
  );
}

/** Part of that ending. In a scene that shows one object alone, a thing that is named may come out (12/24/2026). */
const FURNITURE_RE = /,?\s*all\s+background\s+furniture,\s+architectural\s+fixtures,\s+and\s+tabletop\s+props\s+remain\s+100%\s+gravity-locked\s+and\s+stationary\b/i;

export interface PairVideo {
  name: string;
  from: string;
  to: string;
  prompt: string;
  /** how far the camera goes round in it */
  degrees: 90 | 180;
  /** how long it is asked for */
  seconds: number;
  /** to its own left (cameraGoesLeft): the place slides from right to left */
  left?: boolean;
}

/**
 * Does the camera go to its own left? A full turn shows the same views whichever way it goes, and Flow goes to its left: told
 * to go to the right, its two halves came out well to the left and were turned down (12/24/2026). So it always goes left. And
 * so does half a turn around somebody who stays in the spot: it ends behind them either way, the picture of half way is made
 * here, and the good ones of that night went to the left. For somebody who walks the words rule: the open side is there.
 */
const goesLeft = (kind: CameraTurnKind | '', clip: { videoPrompt: string; endImagePrompt?: string }) =>
  kind === 'FULL' || (kind === 'HALF' && !goesAlong(clip.videoPrompt)) || cameraGoesLeft(clip);
/** The words of a turn that goes to the left, when they said the other way (in any of the forms that cameraGoesLeft reads). */
const leftInWords = (text: string) =>
  cameraGoesLeft({ videoPrompt: text })
    ? text
    : ofTheCamera(text, (own) => {
        // (what lay on that side goes too: «…, toward the open side of the bastion and away from the watchtower»)
        const said = own.replace(/\b(?:to|towards?|on) (?:the )?camera(?:['’]s)?(?: own)? right\b(?:,? towards?\b[^,.;]*)?/gi, "to the camera's left");
        return (said === own ? own.replace(/\b(to|towards?) its( own)? right\b(?! (?:side|profile|flank))/gi, '$1 its$2 left') : said)
          .replace(/(\bfront\b[^.;]{0,40}?\b(?:to|past|passing|along|around|by) (?:his|her|its|their|the|the [\w'’ -]{2,30}['’]s)) left (side|profile|flank)\b/gi, '$1 right $2')
          .replace(/(\bbackground\b[^.;]{0,40}\bfrom) left to right\b/gi, '$1 right to left');
      })
        .replace(/\bto the camera['’]s (?:own )?right\b/gi, "to the camera's left")
        .replace(/\bpast (his|her|its|their|the(?: [\w-]+){0,2}(?:['’]s)?) left side\b/gi, 'past $1 right side');

/**
 * The videos a scene needs from Flow: one, or the two parts of its turn. `text` is its clean video prompt, and `scene` how
 * many seconds it lasts in the documentary.
 */
export function pairVideosOf(n: number, kind: CameraTurnKind | '', text: string, aspect: Aspect, left = goesLeft(kind, { videoPrompt: text }), scene = PAIR_VIDEO_SECONDS): PairVideo[] {
  const first = flowInitialImageName(n, aspect, false);
  const last = flowFinalImageName(n, aspect);
  const seconds = partSeconds(kind, scene);
  const [way, side] = left ? ['left', 'right'] : ['right', 'left'];
  const body = (kind && left ? leftInWords(text) : text)
    .replace(/\bacross \d+ seconds\b/i, `across ${seconds} seconds`)
    .replace(/\bfrom 0s to \d+s\b/i, `from 0s to ${seconds}s`)
    .replace(/\b\d+-second shot\b/i, `${seconds}-second shot`);
  if (kind === 'HALF' || kind === 'FULL') {
    const middle = flowMiddleImageName(n, aspect);
    const goes = goesAlong(text);
    const who = roundAThing(text) ? 'the subject' : 'the person';
    const whole = kind === 'HALF' ? 'half' : 'full';
    // all of them at the pace of the scene, when they do not fit in it at their own
    const slow = kind === 'FULL' && scene < FULL_SECONDS * 0.85;
    // each part names only what its own two pictures have: told of the servants at a barn that was no longer there, Flow drew
    // two strange figures in the field (12/25/2026)
    const alone = body.replace(FAR_PEOPLE_RE, '');
    // what comes into view behind the person is only for the part that ends there
    const early = alone.replace(COMES_BEHIND_RE, '');
    const [out, inn] = left ? ['LEFT', 'RIGHT'] : ['RIGHT', 'LEFT'];
    /** a quarter of the way: how it opens, what the scene's own words say of it, and what leaves the frame and what comes in */
    const leg = (own: string, path: string, opening: string, goesOut: string, comesIn: string) =>
      `${opening} ${goes ? `The camera goes around to the camera's ${way} while the person walks straight on along the same path, and never turns. ` : ''}${goesOut} toward the ${out} while ${comesIn}, little by little and at an even pace: every frame follows from the one before, and at every instant it is one single solid picture. ${turnText(
        onlyThisWay(ofTheCamera(own, (t) => t.replace(HALF_CIRCLE_RE, 'a quarter of a circle')), way, path)
          .replace(/\b(?:a )?(?:semi-?circle|half(?: a |-| )circle)\b|\bhalf a turn\b|\b(?:an? )?(?:full|complete|whole|entire)[ -](?:circle|turn|orbit|revolution)\b/gi, 'a quarter of a circle')
          .replace(/\b(?:180|360|one[ -]hundred(?: and|-and)?[ -]eighty|three[ -]hundred(?: and|-and)?[ -]sixty)\s*(?:°|-?\s*degrees?\b)/gi, '90 degrees'),
        left,
        slow
      )}`;
    const starts = 'the camera starts on the exact view of the first frame';
    const ends = 'and ends on the exact view of the last frame';
    const across = `comes across behind ${who} from the ${inn}, until it lies LEVEL from edge to edge`;
    const legs = [
      {
        to: middle,
        prompt: leg(
          early,
          `from exactly in front to the ${side} side in clean profile`,
          `FIRST PART of a ${whole} turn: ${starts}, ${goes ? 'walking backwards ' : ''}in front of ${who}, goes a quarter of a circle around ${ends}, beside ${who}.`,
          `What is far away behind ${who} slides out of the frame`,
          `what runs along the ${inn} side of the first frame ${across}`
        ),
      },
      {
        to: last,
        prompt: leg(
          alone,
          `from the ${side} side in clean profile to exactly behind`,
          `SECOND PART of the same ${whole} turn, in the SAME direction: ${starts}, beside ${who}, goes on a quarter of a circle around ${ends}, ${goes ? 'following right behind' : `right behind ${who}`}.`,
          `What lies behind ${who} slides`,
          `what is straight ahead of ${who} comes in from the ${inn}, always far and whole`
        ),
      },
      ...(kind === 'FULL'
        ? [
            {
              to: flowOtherSideImageName(n, aspect),
              prompt: leg(
                early,
                `from exactly behind to the ${way} side in clean profile`,
                `THIRD PART of the same full turn, in the SAME direction: ${starts}, right behind ${who}, goes on a quarter of a circle around ${ends}, beside ${who} again, on the side not seen yet.`,
                `What is straight ahead of ${who} slides out of the frame`,
                `what runs along the ${inn} side of the first frame ${across}`
              ),
            },
            {
              to: first,
              prompt: leg(
                early,
                `from the ${way} side in clean profile to exactly in front`,
                `LAST PART of the same full turn, in the SAME direction: ${starts}, beside ${who}, goes on a quarter of a circle around ${ends}, ${goes ? 'walking backwards ' : ''}in front of ${who}, where the full turn began.`,
                `What lies behind ${who} slides`,
                `what is far away behind ${who} in the last frame comes in from the ${inn}, always far and whole`
              ),
            },
          ]
        : []),
    ];
    return legs.map((v, i) => ({ name: flowTurnPartName(n, i, aspect), from: i ? legs[i - 1].to : first, ...v, degrees: 90 as const, seconds, left }));
  }
  const own = kind || !closeUpOfText(body) ? body : body.replace(FURNITURE_RE, '');
  return [{ name: flowVideoClipName(n, aspect), from: first, to: last, prompt: kind ? turnText(body, left) : own, degrees: kind === 'QUARTER' ? 90 : 180, seconds, left }];
}

/** A picture of a scene made from its starting one: where the turn ends or, in a half turn, half way. */
export interface EndingPicture {
  n: number;
  kind: CameraTurnKind | '';
  prompt: string;
  /** the person of the scene goes along (goesAlong) */
  goes?: boolean;
  /** the turn goes round a thing (roundAThing) */
  thing?: boolean;
  /** half way (`Perfil_N`), and not the end (`Final_N`) */
  middle?: boolean;
  /** … and of the way back of a full turn (`PerfilB_N`): the profile from the other side */
  back?: boolean;
  /** the camera goes round to its own left (cameraGoesLeft) */
  left?: boolean;
  /** the sheets of its characters, when their face is seen in it */
  sheets?: PictureSheet[];
  /** what runs along the open side of the starting picture («the sea»), named by Gemini when this one had it out of its place */
  side?: string;
  /** of the profile: what the starting picture says there is behind its camera, which is what lies ahead of the person */
  ahead?: string;
  /** the scene is told in a soft even light, without a sun: there is no long shadow to move from picture to picture */
  soft?: boolean;
}

/** The pictures of a scene besides the starting one, in the order in which the camera reaches them. */
export function endingsOf(n: number, kind: CameraTurnKind | '', lastPrompt: string, videoPrompt: string, firstPrompt = ''): EndingPicture[] {
  const goes = Boolean(kind) && goesAlong(videoPrompt);
  const left = Boolean(kind) && goesLeft(kind, { videoPrompt, endImagePrompt: lastPrompt });
  const thing = Boolean(kind) && roundAThing(videoPrompt);
  // (a scene with a low sun keeps the words it always had)
  const soft = Boolean(kind) && /\bsoft even light\b|\bfaint soft shadow\b/i.test(firstPrompt) && !/\blow sun\b/i.test(firstPrompt);
  const last: EndingPicture = { n, kind, prompt: lastPrompt, goes, left, thing, ...(soft ? { soft } : {}) };
  // the page writes the two ends of the scene; what is half way follows from the first
  const others = [...saidOfFar(videoPrompt).filter((t) => t === SAME_CLOTHES), ...saidOfFar(lastPrompt).filter((t) => t !== SAME_CLOTHES)].join(' ');
  const ahead = firstPrompt.match(BEHIND_CAMERA_RE)?.[1].trim();
  const profile: EndingPicture = { n, kind: 'QUARTER', prompt: others, goes, middle: true, left, thing, ...(ahead ? { ahead } : {}), ...(soft ? { soft } : {}) };
  if (kind === 'FULL') return [profile, last, { ...profile, back: true, left: !left }];
  return kind === 'HALF' ? [profile, last] : [last];
}
const endingName = (c: EndingPicture, aspect: Aspect) =>
  c.back ? flowOtherSideImageName(c.n, aspect) : c.middle ? flowMiddleImageName(c.n, aspect) : flowFinalImageName(c.n, aspect);

/** The order for the ending pictures, each one made from the starting picture of its scene. */
export function buildFlowFinalImagesPrompt(items: EndingPicture[], aspect: Aspect): string {
  const names = items.map((c) => endingName(c, aspect));
  const turns = items.some((c) => c.kind);
  const others = items.some((c) => !c.kind);
  const header = [
    'Act as a historian and documentary director of photography.',
    `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${items.length} of these ENDING frames.`,
    others
      ? 'Each one belongs to the same scene as the starting frame named in it: use that picture as the visual reference for the subject, the clothes, the place and the light.'
      : 'Each one is the same scene as the starting frame named in it: use that picture as the visual reference for the subject, the clothes, the place and the light. Only the point of view changes, and the action goes on.',
    ...(others ? [`${turns ? 'In the ones marked [Camera turn] only the point of view changes, and the action goes on; in the others' : 'It is where the shot ends:'} change only what its own text says.`] : []),
    'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.',
    ...sheetsRule(items),
    `Mandatory: rename every generated image strictly to its exact name (${names.join(', ')}).`,
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
  ].join('\n');
  const body = items
    .map((c) => {
      const name = endingName(c, aspect);
      const same = c.back
        ? `[Same person as: @${flowInitialImageName(c.n, aspect, false)}] [Same place as: @${flowFinalImageName(c.n, aspect)}]`
        : `[Same scene as: @${flowInitialImageName(c.n, aspect, false)}]`;
      return `Image ${c.n}_${c.back ? 'MIDB' : c.middle ? 'MID' : 'END'}${c.kind && others ? ' [Camera turn]' : ''} ${same} ${sheetsLabel(c.sheets)}[Image Name: ${name}]: ${finalImageText(c, aspect)} fix the name to ${name}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

/**
 * The first turns (12/24/2026) were written with «the SAME instant of the same gesture» and «the same pose», which left the
 * arm up for eight seconds: the ending picture is a moment later in the action, and its order cannot say both things.
 */
export const noSameInstant = (text: string): string =>
  String(text || '')
    .replace(/\bthe same (?:instant|moment)(?: of the same (?:gesture|action|walk|stroke|movement))?\b/gi, 'a moment later in the same action')
    .replace(/,?\s*\b(?:in )?the same pose\b/gi, '')
    .replace(/,\s*(?:with )?the [\w-]+(?: [\w-]+){0,3} at the same point of (?:its|his|her|their|the) [\w-]+\b/gi, '');

const finalImageText = (c: EndingPicture, aspect: Aspect) => {
  const first = flowInitialImageName(c.n, aspect, false);
  const view = endingViewOf(c.kind, first, c.goes, c.left, c.thing, c.soft);
  const [open, shut] = c.left ? ['RIGHT', 'LEFT'] : ['LEFT', 'RIGHT'];
  const side = !c.kind || !c.side
    ? ''
    : c.back
    ? `${c.side[0].toUpperCase()}${c.side.slice(1)} is behind the camera now: no part of it is seen.`
    : `${c.side[0].toUpperCase()}${c.side.slice(1)} must ${
        c.kind === 'QUARTER'
          ? 'run straight across the whole frame behind the subject, LEVEL, from one edge to the other'
          : `be ONLY on the ${shut} side of the frame, running away in perspective from the ${shut.toLowerCase()} edge toward the horizon, and never straight across behind the subject, whatever is said above`
      }.`;
  if (!c.middle) return [c.kind ? noSameInstant(c.prompt) : c.prompt, view, side].filter(Boolean).join(' ');
  const who = c.thing ? 'subject' : 'person';
  // (what a seated person sits on, seen from its end, is what tells that it was the camera that went round)
  const now = c.thing
    ? 'with nothing in it changed, at the same hour, in the same spot'
    : `with the same face, clothes and things, at the same hour, ${
        c.goes
          ? 'further along the same walk'
          : 'still in the same spot and in the same posture as there, and still doing the same work with the same things in the hands; what the person sits on there, if anything, is the same one, now seen from its end, pointing straight away from the camera'
      }`;
  // One thing far away that is in this picture and in the next one tells Veo which way the camera goes: with it (a sloop at the
  // right edge of the profile and at the left of the view from behind) three takes of three were good; without any, two scenes
  // dissolved in all of theirs (12/24/2026).
  const next = c.back
    ? `At the ${shut} edge of the frame, far away and small, begins what is far behind the ${who} in @${first}. `
    : c.ahead
    ? `At the ${open} edge of the frame, far away and small, begins what is straight ahead of the ${who}: ${c.ahead}. `
    : '';
  // (the way back: Flow had already drawn that side of the place, away in perspective, in the picture from behind)
  const seen = c.back ? `, the same that runs along the ${open === 'LEFT' ? 'RIGHT' : 'LEFT'} side of @${flowFinalImageName(c.n, aspect)}` : '';
  return `Create an image in ${aspect === '9:16' ? '9-16 vertical' : '16-9 horizontal'} aspect ratio of the same ${who} as in @${first}, ${now}. ${view} The background is now what lies along the ${open} side of @${first}${seen}, beyond the ${who} and straight across the whole frame from one edge to the other, LEVEL${c.goes ? ' and parallel to the path' : ''}; what was far behind the ${who} there is out of the frame, beyond its ${shut} edge, and what runs along the ${shut} side is behind the camera and not seen. Nothing big is near the ${who} or cut by the edges of the frame${c.goes ? ', and there is free ground below the feet' : ''}. ${next}${[side, c.prompt].filter(Boolean).map((t) => `${t} `).join('')}Cinematic documentary realism, 8k resolution, sharp focus, no modern objects, no text, no other person near.`;
};

/** The last words of an order with videos that are not of 8 seconds: with them Flow kept to the length of each one (12/24/2026). */
const lengths = (videos: PairVideo[]) => (videos.some((v) => v.seconds !== PAIR_VIDEO_SECONDS) ? '\n\nEvery clip has exactly the length written in its own [Duration].' : '');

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
        `Clip ${v.name.replace(/^Clip([B-D]?)_(\d+)_.*$/, '$2$1')} [First Frame: @${v.from}] [Last Frame: @${v.to}] [Model: ${PAIR_VIDEO_MODEL}] [Duration: ${v.seconds}s] [Video Name: ${v.name}]: ${v.prompt} fix the name to ${v.name}`
    )
    .join('\n\n');
  return `${header}\n\n${body}${lengths(videos)}`;
}

const TURN_IN_WORDS: Record<CameraTurnKind, string> = {
  QUARTER: 'da un cuarto de vuelta (90°) alrededor del sujeto',
  HALF: 'da media vuelta (180°) alrededor del sujeto',
  FULL: 'da una vuelta completa (360°) alrededor del sujeto',
};
/** Every review of a turn has to know it, whoever asks: the reviews of a still background would turn the clip down. */
export const turnReviewNote = (kind: CameraTurnKind) =>
  `En esta escena la cámara ${TURN_IN_WORDS[kind]}: el fondo cambia entero, y que un edificio, un barco, un árbol o la gente del fondo entre o salga por los lados del cuadro es lo correcto y NO es un fallo, como tampoco que el sol y las sombras cambien de lado ni que el sujeto se vea de frente, de perfil o de espaldas.${kind === 'HALF' ? ' Que la vuelta sea hacia un lado o hacia el otro da igual.' : ''} Compara solo al sujeto, su ropa y lo que lleva.`;
const FINAL_LINES = (cause: string) => [
  'Termina con estas tres líneas exactas, en este orden y al final de todo:',
  'RESUMEN: una frase con lo más importante (si falla, qué falla).',
  'VEREDICTO: ✅ si sirve, ⚠️ si hay un detalle menor que el usuario debe decidir, ❌ si hay que rehacerlo.',
  cause,
];

/** A prompt as it is shown to Gemini. The page's «fixed subject count» is not for a turn: people far away come and go. */
const forReview = (text: string, turn: boolean) =>
  (turn ? noSameInstant(text).replace(/,?\s*\bfixed subject count from 0s to \d+s\b/i, '') : String(text || '')).replace(/@/g, '');

/**
 * What Gemini answers about the pictures besides its verdict: the one to be made again, and the long thing that has to
 * change side with the turn («LADO: the sea»), which the new order names.
 */
export function picturesAnswer(text: string): { cause: string; side: string } {
  const last = (re: RegExp) => Array.from(String(text || '').matchAll(re)).pop()?.[1] || '';
  const which = String.raw`primera|segunda|tercera|cuarta|las dos|las tres|las cuatro|ambas|todas|ninguna`;
  const side = last(/(?:^|\n)[^\p{L}\n]*LADO[ \t*_]*:[ \t*_]*([^\n]*)/giu)
    // (its name alone, without where it is: «the sea, …», «the sea - along…», «the sea on the right side»)
    .split(/[(,;.]|\s[-–—]+\s|\s(?:(?:runs?|running) )?(?:on|along|at|to|in|down|by) (?:the )?(?:far )?(?:right|left)\b|\sa la (?:derecha|izquierda)\b/i)[0]
    .replace(/["“”«»*_@[\]`]/g, '')
    .replace(/^\s*['‘]|['’]\s*$/g, '')
    .replace(/^(.{60}[^\s]*).*$/, '$1')
    .replace(/\bd[iy]kes?\b/gi, 'raised road') // (Flow's filter takes it for an insult)
    .trim();
  return {
    // (more than one: «segunda y tercera»)
    cause: last(new RegExp(String.raw`CAUSA[*_\s]*:[*_\s"“«'‘]*(?:la )?(?:imagen )?((?:${which})(?:(?: imagen)?(?:,| y| e|,? y) (?:la )?(?:imagen )?(?:${which}))*)`, 'gi')).toLowerCase(),
    side: /^(?:nada|ning[uú]n[oa]?|nothing|none|no|n\/a)\b|^[^\p{L}]*$/iu.test(side) ? '' : side,
  };
}

/** What Gemini is asked about the two pictures, before any video is made. */
export function picturesReviewPrompt(o: { kind: CameraTurnKind | ''; first: string; last: string; video: string; middle?: boolean; goes?: boolean; left?: boolean; sheets?: string[]; far?: number; year?: number; question?: string }): string {
  const side = o.left ? 'derech' : 'izquierd';
  const other = o.left ? 'izquierd' : 'derech';
  // (a full turn has the profile from the other side too, and ends where it began)
  const round = Boolean(o.middle) && o.kind === 'FULL';
  const all = round ? 'cuatro' : o.middle ? 'tres' : 'dos';
  const plain = (s: string) => forReview(s, Boolean(o.kind));
  const end = o.middle ? 'tercera' : 'segunda';
  const view =
    o.kind === 'QUARTER'
      ? `en la segunda se ve de perfil, desde su lado ${side}o, mirando hacia la ${side}a del cuadro`
      : o.kind
        ? `${o.middle ? `en la segunda se ve de perfil, desde su lado ${side}o, ${o.goes ? 'andando' : 'mirando'} hacia la ${side}a del cuadro, y lo que había a la ${side}a de la primera queda detrás, de lado a lado; ` : ''}en la ${end} se ve justo desde el lado contrario (una persona, de espaldas y sin que se le vea la cara)${
            round ? `; en la cuarta se ve otra vez de perfil, pero desde su lado ${other}o, ${o.goes ? 'andando' : 'mirando'} hacia la ${other}a del cuadro, y lo que había a la ${other}a de la primera queda detrás, de lado a lado` : ''
          }`
        : 'la segunda es a donde tiene que llegar el video';
  return [
    `Revisa las ${all} imágenes adjuntas ANTES de animarlas: son ${round ? 'los cuatro sitios por los que pasa la cámara en' : `el primer fotograma, ${o.middle ? 'el de la mitad del camino ' : ''}y el último de`} un clip de un documental histórico${o.kind ? ` en el que la cámara ${TURN_IN_WORDS[o.kind]}${round ? ' y termina donde empezó' : ''}` : ''}.`,
    `Adjuntos, en este orden: 1 = el primer fotograma${round ? ', que es también el último' : ''}; ${round ? '2 = el primer cuarto del giro; 3 = la mitad; 4 = los tres cuartos' : `${o.middle ? '2 = la mitad del camino; 3' : '2'} = el último`}${(o.sheets || []).map((who, i) => `; ${i + (round ? 5 : o.middle ? 4 : 3)} = la ficha de ${who}`).join('')}${
      o.far ? `; y las ${o.far} siguientes = lo que hay lejos en cada una de las ${all} primeras, AMPLIADO y en el mismo orden, con la mitad izquierda del cuadro arriba y la derecha abajo (que se vean borrosas no es un fallo)` : ''
    }.`,
    ...(o.sheets?.length
      ? ['Cada persona que tiene ficha es ESA misma persona en todas las imágenes en las que se le ve la cara: la misma cara, tono de piel, edad, pelo o peluca, barba y complexión. Si parece otra, es un ❌. La ropa y lo que lleva son los de los prompts, no los de la ficha, y una ficha con seis vistas es una sola persona.']
      : []),
    `Prompt de la primera: «${plain(o.first)}»`,
    `Prompt de la ${end}: «${plain(o.last)}»`,
    `Prompt del video: «${plain(o.video)}»`,
    ...(o.kind ? [`Las ${all} son la MISMA acción vista desde sitios distintos: que el paso o el gesto vayan más adelante en la segunda${round ? ', en la tercera y en la cuarta' : o.middle ? ' y en la tercera' : ''}, y hasta en el extremo contrario (el brazo que estaba arriba, abajo), es lo correcto. Que el fondo sea distinto, y que la luz, las sombras y lo que lleva en la mano hayan cambiado de sitio en la ${end}, es lo correcto cuando la cámara gira: eso no es un fallo. ${
        o.kind === 'QUARTER'
          ? `Tampoco lo es que lo que había a la ${side}a de la primera quede en la segunda detrás del sujeto, de lado a lado, ni que ya no se vea lo que estaba lejos detrás de él.`
          : 'Tampoco lo es que lo que hay a los lados del camino salga al otro lado, aunque recuerde a un espejo de la primera.'
      }`] : []),
    'Comprueba punto por punto: 1) Es la misma persona, animal, barco, edificio u objeto en todas: edad, pelo, ropa, forma, y lo que lleva en las manos' +
      (o.kind ? '. ' : ', salvo lo que el prompt de la segunda diga que ha cambiado. ') +
      (o.kind
        ? `2) El punto de vista: ${view}, con un tamaño y una altura de cámara parecidos. 3) El mismo lugar, la misma hora y la misma época. `
        : `2) ${view[0].toUpperCase()}${view.slice(1)}: enseña lo que pide su prompt. 3) El mismo lugar y la misma época. `) +
      (o.kind
        ? `4) Las personas que piden los prompts, y nadie más. La gente del fondo puede no ser la misma en todas: en la ${end} sale la que estaba ${o.kind === 'QUARTER' ? `a la ${side}a de la primera` : 'detrás de la cámara'}. Nadie junto al sujeto ni entre él y la cámara si el prompt no lo pide. `
        : '4) El número de personas que piden los prompts, y nadie más en ninguna. ') +
      '5) Sin texto, letras, logotipos ni marcas de agua que el prompt no pida, sin anacronismos, y con manos, caras y cuerpos sin deformar.' +
      (o.kind ? ' 6) Los pies están sobre el suelo, y nada atraviesa a la persona ni le corta el paso: ni un muro, ni un escalón, ni un bordillo, ni un objeto.' : ''),
    // (a sea straight across behind him in profile and from behind: nobody saw it, and three takes of three dissolved)
    ...(o.kind
      ? [
          `7) Cada cosa larga, en su lado. Di qué cosa larga del lugar (el mar, un río, un camino, un muro, una hilera de casas, el borde de un bosque${
            o.kind === 'QUARTER' ? ', el campo abierto' : ''
          }) va a lo largo del borde ${side}o de la primera, y no del otro, y dónde está en la ${end}. ${
            o.kind === 'QUARTER'
              ? 'Tiene que cruzar el cuadro detrás del sujeto, de lado a lado. Es un ❌, aunque su prompt lo pida, si lo que se ve ahí es lo que en la primera estaba al otro lado o lejos detrás del sujeto'
              : `Tiene que estar SOLO a la ${o.left ? 'izquierd' : 'derech'}a, alejándose en perspectiva hacia el horizonte. Es un ❌, aunque su prompt lo pida, si cruza el cuadro detrás del sujeto, de lado a lado: así se ve de perfil, a la mitad del camino${
                  o.middle ? '. También lo es si la tercera es la misma vista que la segunda con el sujeto vuelto de espaldas: entre las dos la cámara no tiene por dónde ir' : ''
                }`
          }. Si solo falla eso, la CAUSA es ${end}.${
            round ? ` En la cuarta cruza el cuadro detrás del sujeto lo que en la primera estaba a la ${other}a: si se ve otra vez lo mismo que en la segunda, es un ❌ y la CAUSA es cuarta.` : ''
          }`,
          'Escribe después una sola línea que empiece por «LADO:» con el nombre de esa cosa en inglés, en pocas palabras (por ejemplo «LADO: the sea»), o «LADO: nada» si no hay ninguna.',
          ...(o.far ? [`${farQuestion(o.year || 0, 'cada ampliación', o.question)} La CAUSA es entonces la primera de las imágenes en las que sale.`] : []),
        ]
      : []),
    ...FINAL_LINES(
      o.middle
        ? `CAUSA: primera si hay que rehacer la primera imagen, segunda${round ? ', tercera o cuarta' : ' o tercera'} si basta con rehacer esa, ${
            round ? 'varias de ellas («segunda y cuarta») si hay que rehacer más de una' : 'segunda y tercera si hay que rehacer las dos'
          }, ninguna si sirven.`
        : 'CAUSA: primera si hay que rehacer la primera imagen, segunda si basta con rehacer la segunda, ninguna si sirven.'
    ),
  ].join('\n');
}

/** What Gemini is asked about the finished clip. */
/** The question for the second look at a turn that passed the first one (server/closeLook.ts), with the lines the program reads. */
export const closeLookPrompt = (o: { farAt: number[]; feet: number; year: number; question?: string }): string =>
  [
    closeLookLines(o),
    ...FINAL_LINES(`CAUSA: imagen si lo que falla está en el fondo desde el primer momento, video si solo sale a mitad del clip${o.feet ? ' o son los pies' : ''}, ninguna si no hay fallo.`),
  ].join('\n');

export function clipReviewPrompt(o: { kind: CameraTurnKind | ''; video: string; seconds: number; frameTimes: number[]; middle?: boolean }): string {
  const s = Math.round(o.seconds);
  return [
    `Revisa el video adjunto (un solo clip de ${s} segundos para un documental histórico) contra el prompt con el que se creó.`,
    `Adjuntos, en este orden: el video, la imagen de su primer fotograma, ${
      o.kind === 'FULL' ? (o.middle ? 'la del primer cuarto del giro, la de la mitad y la de los tres cuartos' : 'la de la mitad del giro') : `${o.middle ? 'la de la mitad del giro, ' : ''}la imagen de su último fotograma`
    }${
      o.frameTimes.length ? ` y ${o.frameTimes.length} fotogramas sacados del video en los segundos ${o.frameTimes.map((t) => t.toFixed(1)).join(', ')}` : ''
    }.`,
    ...(o.kind ? [turnReviewNote(o.kind)] : []),
    `Prompt del video: «${forReview(o.video, Boolean(o.kind))}»`,
    `1) Describe segundo a segundo (0-1 s, 1-2 s … ${s - 1}-${s} s) lo que se ve y dónde está la cámara.`,
    '2) Escribe una sola línea que empiece por «Objetos:» con el sujeto, lo que lleva puesto y lo que lleva en las manos, y si algo de eso aparece, desaparece, cambia de forma, se deforma o se duplica.',
    '3) Escribe una sola línea que empiece por «Personas:» con cuántas personas se ven al principio, en medio y al final, y cuántas ' + (o.kind ? `hay en la imagen del primer fotograma y en la ${o.kind === 'FULL' ? 'de la mitad' : 'del último'}.` : 'pide el prompt.'),
    o.kind
      ? '4) Es ❌ si el sujeto cambia de cara, edad, ropa o cuerpo; si gira sobre sí mismo en vez de girar la cámara; si su asiento, o lo que tiene debajo (un bote, un tronco, un banco), gira o se desliza sobre el suelo, por ejemplo al final, con el suelo de al lado ya quieto; si el prompt pide una acción y la persona se queda quieta como una estatua o la deja a medias; si alguien o algo atraviesa un muro, un escalón o un objeto; si se deforma, se duplica o pierde lo que lleva; si aparece alguien junto al sujeto, o entre él y la cámara, que no está en la imagen del primer fotograma ni en la del último, o si alguien del fondo aparece o desaparece de golpe en medio del cuadro; si hay un corte, un salto o un parón; si una vista se funde con la otra (dos imágenes a la vez, una transparente) en vez de viajar la cámara entre las dos; o si la cámara vuelve atrás o casi no gira.'
      : '4) Es ❌ si algo se deforma, aparece o desaparece sin motivo, hay un corte, o el video no llega a su último fotograma.',
    ...FINAL_LINES('CAUSA: imagen si el fallo ya está en las imágenes, video si aparece al animar, ninguna si no hay fallo.'),
  ].join('\n');
}

export interface TurnJoinInfo {
  durationSec: number;
  /** the seconds at which each part gives way to the next one */
  meetAt: number[];
  /** how different two parts look where they meet, at the worst of those places (0 = the same picture) */
  difference: number;
  /** false: the background slides one way in one part and the other way in another */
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

/** The parts of a turn (two or four) as one clip at one steady speed, in background priority. `out` is whole or is not there. */
export async function joinFullTurn(
  ffmpegBin: string,
  o: { parts: string[]; out: string; durationSec: number; aspect?: Aspect; draft?: boolean },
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
 * (12/24/2026): the good ones slide from 0.75 to 1.92 widths, the bad ones 0.44 at most.
 */
export const LEAST_SLIDE = 0.6;
/**
 * Two pictures seen at once: Flow went part of the way and dissolved into the rest (half of the takes of 12/24/2026).
 * Measured on the real clips of 12/24/2026, looked at one by one: the ones with a quick cross-fade keep at most 0.59 of the
 * strength of their edges at their worst moment, and the clean ones 0.75 or more; the slow ones have 0.21 of the picture
 * mixed or more, and the clean ones 0.11 at most.
 */
export const FADE_KEEPS = 0.67;
export const FADE_MIXED = 0.15;
/**
 * From these degrees on the person turned round and the camera did not: they get that far ahead of what the place has
 * slid (see leadOf in turnJoin.mjs). The user turned down three such clips, one of them approved by Gemini. Measured on
 * the real clips of 12/24/2026. Half a turn: those three, 99 to 108; the good ones, 48 at most. A quarter: a woman who
 * turned toward the sea before the camera moved, 51; the good ones, 35 and 46.
 */
export const PERSON_LEADS: Record<90 | 180, number> = { 90: 50, 180: 70 };

/**
 * Under this, in lengths of the trunk for each second, nobody is doing anything: the user turned down the turns around
 * people like statues (12/24/2026). A town crier with his bell held up all along, 0.03; people who walk, 0.45 or more, and
 * who beat a drum, 0.86 (see busyOf in turnJoin.mjs).
 */
export const LEAST_BUSY = 0.2;
/**
 * From these degrees on, what is under the person (a boat, a log, a bench) turns by itself: it goes on when the place and
 * the ground beside it are about to stop, or sets off before them (see seatOf in turnJoin.mjs). Measured on 84 real takes
 * (12/25/2026): a boat that the user saw turn almost at the end, and neither this Mac nor Gemini had, 27; the good ones of
 * who sits or works in the same spot, 3 at most; of who walks (no seat: they are not looked at for this), 5; and the ones
 * that are bad for something else, 9.
 */
export const SEAT_ALONE = 10;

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
  /** how many times the usual change there is from one frame to the next at the worst moment, and its second */
  jump?: number;
  jumpAt?: number;
  /** the part of the clip where nothing can be seen moving (a black night, a burnt sky, fog), 0 to 1 */
  blind?: number;
  /** how many degrees the person gets ahead of the camera at the worst moment, and its second; not there without a person */
  lead?: number;
  leadAt?: number;
  /** how much the hands and the feet of the person go up and down, in lengths of the trunk for each second */
  busy?: number;
  /** its feet are seen for long enough to tell whether it walks */
  feet?: boolean;
  /** how many degrees its seat turns by itself: at the end, with the ground already still (+), or at the beginning (−), and its second */
  seat?: number;
  seatAt?: number;
}
/**
 * From here on one frame changes this many times what the ones around it do: the camera jumped (see jumpOf in turnJoin.mjs).
 * On the 62 real takes up to 12/25/2026: 1.93 and 2.02 the two that did, looked at frame by frame; the others, 1.62 at most.
 */
export const HIDDEN_CUT = 1.7;
/** The second at which two pictures are seen at once, or -1. */
export const fadeSecond = (m: TurnMeasure) => (m.keeps <= FADE_KEEPS ? m.keepsAt : m.mixed >= FADE_MIXED ? m.mixedAt : -1);

/** Did the person turn round instead of the camera? (a statue or a column has nobody to look at: never) */
const personTurned = (m: TurnMeasure, degrees: 90 | 180) => (m.lead ?? 0) >= PERSON_LEADS[degrees];

/** What a video of a turn of so many degrees does, or null when it could not be measured. */
export async function measureTurn(
  ffmpegBin: string,
  file: string,
  /** 0: the clip does not go round anybody, and only its cross-fades matter */
  degrees: 0 | 90 | 180,
  /** `person: false`: only the place is measured */
  opts: { shouldStop?: () => boolean; person?: boolean } = {}
): Promise<TurnMeasure | null> {
  try {
    // without the program that looks at the person (no swiftc), everything else is measured just the same
    const body = opts.person === false || !degrees ? undefined : (await visionProgram('body-turn')) || undefined;
    const m = await runDrawing<TurnMeasure>(turnJoinerPath(), 'la medida del giro', { ffmpeg: ffmpegBin, measure: file, body, degrees }, '', 10 * 60 * 1000, opts.shouldStop);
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

export interface Grounds {
  /** how much two pictures have the same ground and walls, 0 to 1 */
  same: number;
  /** the same with one of them flipped from left to right */
  mirrored: number;
}

/** The grounds and the walls of two pictures, one against the other; null when they could not be measured. */
export async function measureGrounds(ffmpegBin: string, first: string, last: string, opts: { shouldStop?: () => boolean } = {}): Promise<Grounds | null> {
  try {
    const m = await runDrawing<Grounds>(turnJoinerPath(), 'la comparación de los suelos', { ffmpeg: ffmpegBin, pictures: [first, last] }, '', 5 * 60 * 1000, opts.shouldStop);
    return Number.isFinite(m?.same) && Number.isFinite(m?.mirrored) ? m : null;
  } catch (e: any) {
    if (!opts.shouldStop?.()) console.warn(`[Giros] No se pudo comparar ${path.basename(first)} con ${path.basename(last)}: ${String(e?.message || e).slice(0, 200)}`);
    return null;
  }
}

/** From here on the ending picture is the starting one seen from closer, along the same line. */
export const EXACT_CLOSER = 0.74;

/** Is the ending picture a piece of the starting one, seen from closer? How well it fits (0 to 1); null: not known. */
export async function measureCloser(ffmpegBin: string, first: string, last: string, opts: { shouldStop?: () => boolean } = {}): Promise<{ fits: number; closer: number } | null> {
  try {
    const m = await runDrawing<{ fits: number; closer: number }>(turnJoinerPath(), 'la comparación del acercamiento', { ffmpeg: ffmpegBin, pictures: [first, last], closer: true }, '', 5 * 60 * 1000, opts.shouldStop);
    return Number.isFinite(m?.fits) && Number.isFinite(m?.closer) ? m : null;
  } catch (e: any) {
    if (!opts.shouldStop?.()) console.warn(`[Giros] No se pudo comparar ${path.basename(first)} con ${path.basename(last)}: ${String(e?.message || e).slice(0, 200)}`);
    return null;
  }
}

/** A scene that goes straight in, from a whole object to one detail of it that fills the frame. */
export const goesStraightIn = (videoPrompt: string, lastPrompt: string): boolean =>
  /\bpush(?:es|ing)?[ -]?in\b|\btravels? straight (?:toward|into)\b/i.test(videoPrompt || '') &&
  /\bmagnified\b|\bextremely close\b|\bextreme (?:macro|close-?up)\b/i.test(lastPrompt || '');

/** Told to Flow when that detail was drawn from another place. */
const notCloser = (firstName: string) =>
  `It is not an enlargement of @${firstName}: the thing was drawn again from another angle, in another position or with its parts placed in another way, so it would move by itself on the way there. Draw an EXACT MAGNIFIED CROP of @${firstName} around that same detail: the same line of sight, the same angle and the same light, every edge, joint and part running in exactly the same direction and in the same place with respect to the others as in @${firstName}, only bigger and with finer detail.`;

// ------------------------------------------------------------------------------------------------ the production step

export interface PairDriver {
  /** while true, a question of Flow about spending credits is never accepted */
  refuseCredits?: boolean;
  /** Flow asked for credits and was told no */
  creditsRefused?: boolean;
  /** does Flow want the user in its window (CAPTCHA, sign-in)? */
  checkGateOrLogin?(): Promise<{ blocked: boolean; reason?: string }>;
  /** `old`: the ones that are only there as they were before they were asked for again */
  findExistingMediaNames(names: string[], opts: { projectUrl?: string }): Promise<{ found: Set<string>; old?: Set<string> }>;
  /** `again`: names in the order that Flow may already have something under */
  sendPromptAndWait(
    prompt: string,
    opts: { timeoutMs: number; shouldStop: () => boolean; again?: string[]; projectUrl?: string }
  ): Promise<{ ok: boolean; blocked?: boolean; blockedReason?: string; error?: string; projectUrl?: string; chatUrl?: string }>;
  /** `filter`: what to tell the user when Flow's filter blocked something of what is missing */
  waitForMediaItemsReady(
    names: string[],
    opts: { projectUrl?: string; timeoutMs: number; shouldStop: () => boolean }
  ): Promise<{ missing: string[]; blocked?: boolean; blockedReason?: string; filter?: string }>;
  downloadVideo1080p(
    name: string,
    dir: string,
    opts: { projectUrl?: string; timeoutMs: number; shouldStop: () => boolean }
  ): Promise<{ ok: boolean; filePath?: string; error?: string }>;
}

/** What the user is told of a scene whose picture Flow did not make with the sheet of its character. */
export const NO_SHEET_NOTE = '⚠️ Su imagen no salió con la ficha del personaje y se pidió sin ella: comprueba que la cara sea la misma.';
/** A clip's note, that never loses that warning. */
export const noteWithSheet = (st: { noSheet?: boolean }, note = '') => [note.replace(NO_SHEET_NOTE, '').trim(), st.noSheet ? NO_SHEET_NOTE : ''].filter(Boolean).join(' ');

/** The part of a clip's state (in the production's own file) that this step reads and writes. */
export interface PairState {
  image: StepState;
  video: StepState;
  videoFile?: string;
  imageAttempts: number;
  videoAttempts: number;
  review?: any;
  reviews?: any[];
  /** (with the side the pictures were drawn for, see `alreadyLooked`) */
  imageCheck?: any;
  imageChecks?: number;
  note?: string;
  /** a picture of it did not come with the sheet of its character: it goes without it */
  noSheet?: boolean;
  updatedAt: number;
  replaceVideo?: any;
  /** «Rehacer» by hand: what is in Flow is not good any more, whatever its review said, until Flow takes the new order */
  redoAsked?: boolean;
  /** … «imagen y video»: both pictures are made again too. Also while a new starting picture waits for its ending one. */
  redoPictures?: boolean;
  /**
   * Its ending picture insists on copying the ground of the starting one: what the user is told of it (see `copied` below).
   * Only `true` in what was saved before the night of 12/24/2026.
   */
  copiedGround?: boolean | string;
  /** its half or full turn was asked for in videos of a quarter each (before that, see asOneTake) */
  inQuarters?: boolean;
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
  /** of the pictures: the long thing of the place that has to change side (picturesAnswer) */
  side?: string;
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
  /** the sheets of the characters of a scene's starting or ending picture that are in the Flow project */
  sheetsOf?(clip: any, side: 'start' | 'end'): PictureSheet[];
  /** those sheets as files, for Gemini to compare the pictures with them */
  sheetFiles?(sheets: PictureSheet[]): Promise<Array<{ who: string; file: string }>>;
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
  /**
   * Pieces of a picture, or of a clip of so many `seconds`, seen from closer: what is far away (of a clip, two files for each
   * moment) and, with `feet`, all the steps. None when they could not be made, or when this look is switched off.
   */
  closeUps?(file: string, stem: string, o: { seconds?: number; feet?: boolean }): Promise<Pieces>;
  /** the question of that look, as it is written now (closeLookQuestion) */
  closeQuestion?(): string;
  /** the year of a scene (or the one its documentary speaks of the most); 0 when it is not known */
  yearOf?(clip: any): number;
  /** full path of the scene's clip when it is already in the folder and only its review is missing, or '' */
  clipOnDisk(clip: any): string;
  /** full path of the clip in the folder that waits for another one to take its place, or '' */
  replaced?(clip: any): string;
  /** saves the clip in the documentary's folder under the scene's name and gives back its full path */
  saveClip(clip: any, file: string): Promise<string>;
  /** a rejected clip: a copy is kept apart and the scene is marked as waiting for a new one */
  reject(clip: any, file: string): void;
  join(o: { parts: string[]; out: string; durationSec: number; aspect: Aspect }): Promise<TurnJoinResult>;
  /**
   * What the camera and the person do in a downloaded clip that turns so many degrees, or none (measureTurn); null: not known.
   * `person` false: it goes round a thing (a statue, a well), and whoever is seen beside it is not the one to follow.
   */
  turned?(file: string, degrees: 0 | 90 | 180, person?: boolean): Promise<TurnMeasure | null>;
  /** how much two pictures of a turn have the same ground (measureGrounds); null: not known */
  sameGround?(first: string, last: string): Promise<Grounds | null>;
  /** how well the ending picture fits in the starting one as a detail seen from closer (measureCloser); null: not known */
  closer?(first: string, last: string): Promise<{ fits: number; closer: number } | null>;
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
  firstPrompt: string;
  /** its other pictures, made from the first one: where the turn ends and, sometimes, half way (see endingsOf) */
  ends: Array<EndingPicture & { name: string }>;
  lastPrompt: string;
  videoPrompt: string;
  videos: PairVideo[];
  /** the last take of each one that was downloaded (see takeOf) */
  takes: string[];
  /** something could not be made: the scene waits for the next run, with its reason in the note */
  failed: boolean;
  files: string[];
  picturesRedone: boolean;
  /** it lacks a picture, or was one take: begun again at the end of its group, first with what it lacks (see runGroup) */
  takeUp?: boolean;
  /** a clip that was good was there before «Rehacer»: a copy of it is kept apart */
  hadGood?: boolean;
  /** a picture was made in this run: a video left in Flow from the earlier ones does not match it */
  newPictures: boolean;
  /** how many times each video has been asked for again for what this Mac measured (at most MAX_TURN_REMAKES in a run) */
  turnRemakes: number[];
  /** what is saved still is not a turn: what was measured, in each of its halves (see `also`) */
  notATurn: string;
  /** … because it is the person who turns, and not the camera (in the first half that is not one: the one made again) */
  itself: boolean;
  /** what is saved is a turn, but two pictures are seen at once at some moment, or the person hardly moves */
  faded: string;
  /** nobody could tell on this Mac whether the camera goes round (the measure failed or took too long) */
  notMeasured: boolean;
  /** its ending picture insists on copying the starting one: its video is made once and not again. What the user is told, or '' */
  copied: string;
  /** the closer look turned it down once in this run (see closeLook) */
  closerBad?: boolean;
  /** some video of it was in Flow when the run began */
  inFlow: boolean;
  /** what there is of its half turn is a single take, made by an earlier version (see asOneTake) */
  oneTake?: boolean;
}

const MIN = 60 * 1000;
/** free tries of each video that turns out not to go round its subject, or that dissolves half way */
const MAX_TURN_REMAKES = 4;
/** the same for two pictures without a turn, where only a cross-fade is looked for */
const MAX_PAIR_REMAKES = 2;
/** … and of its ending picture, when it copies the ground of the starting one */
const MAX_COPIED_GROUNDS = 3;
const copiedNote = (kind: CameraTurnKind | '') =>
  `La imagen final calca el suelo y los muros de la inicial. Pide en la inicial un sol bajo desde un lado y, en la final, ${
    kind === 'QUARTER' ? 'el sol desde detrás del personaje y la sombra hacia la cámara' : 'el sol y la sombra desde el lado contrario'
  }.`;
const NO_ANSWER = 'El clip se guardó, pero Gemini no contestó a su revisión.';
/** more than this without anything seen moving, and nobody can tell whether the camera goes round */
const TOO_BLIND = 0.5;
const iconOf = (v: string) => (v === 'ok' ? '✅' : v === 'warn' ? '⚠️' : '❌');
const nameOf = (s: Scene) => (s.kind ? CAMERA_TURN_LABELS[s.kind] : closeUpOfText(s.videoPrompt) ? 'super acercamiento' : 'imagen inicial y final');
/** … and several of them, which go in the same orders whatever they are */
const namesOf = (scenes: Scene[]) =>
  scenes.every((s) => s.kind)
    ? 'Giros de cámara'
    : scenes.every((s) => !s.kind && closeUpOfText(s.videoPrompt))
    ? 'Super acercamientos'
    : 'Escenas con imagen inicial y final';

function sceneOf(x: PairRun, clip: any): Scene {
  const n = Number(clip.clipNumber);
  const kind = cameraTurnOf(clip);
  const prompts = agreeOnPeople([clip.imagePrompt, clip.endImagePrompt, clip.videoPrompt].map((t) => pairPrompt(t, x.cleanPrompt)));
  const year = kind ? x.yearOf?.(clip) || 0 : 0;
  const [firstPrompt, lastPrompt, words] = kind ? ofItsTime(dressOthers(prompts), year) : prompts;
  const left = goesLeft(kind, { videoPrompt: words, endImagePrompt: lastPrompt });
  // (what Gemini is asked about has to say the way it does go)
  const videoPrompt = kind && left ? leftInWords(words) : words;
  const st = x.stateOf(clip);
  return {
    clip,
    n,
    kind,
    st,
    first: flowInitialImageName(n, x.aspect, false),
    firstPrompt,
    ends: endingsOf(n, kind, lastPrompt, videoPrompt, firstPrompt).map((c) => ({ ...c, name: endingName(c, x.aspect) })),
    lastPrompt,
    videoPrompt,
    videos: pairVideosOf(n, kind, videoPrompt, x.aspect, left, x.secondsOf(clip)),
    failed: false,
    files: [],
    picturesRedone: false,
    newPictures: false,
    turnRemakes: [0, 0, 0, 0],
    takes: [],
    notATurn: '',
    itself: false,
    faded: '',
    notMeasured: false,
    copied: typeof st.copiedGround === 'string' ? st.copiedGround : st.copiedGround ? copiedNote(kind) : '',
    inFlow: false,
  };
}

/**
 * Until the night of 12/24/2026 a half turn around somebody who stays in the spot was one take of 8 seconds, without the
 * picture of half way. What is left of those is brought, measured and looked at as it was made: only one that is no good is
 * made again, and in two quarters.
 */
function asOneTake(s: Scene) {
  const last = s.ends[1];
  s.oneTake = true;
  s.videos = [{ ...s.videos[0], to: last.name, degrees: 180, seconds: PAIR_VIDEO_SECONDS }];
  s.ends = [last];
}
const maybeOneTake = (s: Scene) => s.kind === 'HALF' && !s.st.inQuarters && s.ends.length > 1 && !s.ends[1].goes;
/**
 * And the half turn of somebody who walks already was two videos, but of 8 seconds. Beside a new one of 4 or 6, they would go at
 * twice their pace up to the middle and at their own from there on: neither of the two is kept without the other.
 */
const ofEight = (s: Scene) => s.kind === 'HALF' && !s.oneTake && !s.st.inQuarters;
/** Is what Flow has of the scene one of those, made with its two pictures? */
const leftInOneTake = (s: Scene, found: Set<string>) =>
  maybeOneTake(s) &&
  found.has(s.videos[0].name) &&
  !found.has(s.videos[1].name) &&
  !found.has(s.ends[0].name) &&
  (found.has(s.ends[1].name) || s.st.imageCheck?.file === `${s.first} + ${s.ends[1].name}`);

/** A part of a turn as the user is told of it, after «de» or «en»: «la mitad 1 de 2», «el cuarto 3 de 4». */
const partOf = (s: Scene, i: number) => (s.videos.length > 2 ? `el cuarto ${i + 1} de ${s.videos.length}` : `la mitad ${i + 1} de 2`);
const HOW_MANY = ['', 'una', 'dos', 'tres', 'cuatro'];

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
 *
 * `why` is what the user is told of what is missing: the error or, with none, that Flow's filter blocked it (which may be for
 * the sheet of a character, so it is not an error). `old`: what is missing, and is still there as it was before a `redo`.
 */
async function ask(
  x: PairRun,
  prompt: string,
  names: string[],
  minutes: number,
  /** `redo`: what is asked for takes the place of something that has the same name in Flow */
  o: { redo?: boolean; accepted?: () => void } = {}
): Promise<{ missing: Set<string>; error: string; why: string; old: Set<string> } | 'stop'> {
  x.driver.creditsRefused = false;
  const order = await x.driver.sendPromptAndWait(prompt, { timeoutMs: minutes * MIN, shouldStop: x.stopNow, ...(o.redo ? { again: names, projectUrl: x.projectUrl() } : {}) });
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
  let old = new Set<string>();
  if (!order.ok && !/no terminó en/i.test(order.error || '')) {
    const error = order.error || 'Flow no recibió el pedido.';
    return { missing: new Set(names), error, why: error, old };
  }
  const until = Date.now() + minutes * MIN;
  let missing = names;
  let filter = '';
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
    filter = ready.filter || '';
    // blocked, all that is missing: it is not on its way
    if (filter === FLOW_FILTER_NOTE) break;
  }
  if (missing.length) {
    const seen = await x.driver.findExistingMediaNames(missing, { projectUrl: x.projectUrl() });
    missing = missing.filter((n) => !seen.found.has(n));
    old = new Set(missing.filter((n) => seen.old?.has(n)));
  }
  const error = x.driver.creditsRefused ? 'Pedía créditos y no se aceptaron: no se gastó nada.' : order.ok ? '' : order.error || '';
  // Flow may ask before deleting the old one: what there is under those names is still it
  if (o.redo && x.driver.creditsRefused) return { missing: new Set(names), error, why: error, old };
  return { missing: new Set(missing), error, why: error || filter, old };
}

/** What tells one downloaded video from another: its bytes ('' without a file). */
const takeOf = (file?: string): string => {
  try {
    return file ? crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex') : '';
  } catch {
    return '';
  }
};

/** Something could not be brought from Flow: if it is because Flow wants the user in its window, everything stops there. */
async function flowWantsUser(x: PairRun): Promise<boolean> {
  const gate = await x.driver.checkGateOrLogin?.().catch(() => null);
  if (!gate?.blocked) return false;
  x.block(gate.reason || 'Google Flow pidió verificación en Chrome.');
  return true;
}

const pairFile = (s: Scene) => [s.first, ...s.ends.map((e) => e.name)].join(' + ');
/**
 * These pictures were looked at in an earlier run (approved, or left for the user to decide). Not when the camera goes the
 * other way since then: the ending one was drawn from the other side, and its videos failed one after another.
 */
const alreadyLooked = (s: Scene) => {
  const seen = s.st.imageCheck;
  return Boolean(seen) && seen.file === pairFile(s) && (seen.left ?? s.ends[0].left) === s.ends[0].left && (seen.verdict !== 'bad' || Boolean(seen.gaveUp));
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

/** How some pictures are being asked for: the first time, once more as they were, or without the sheets of their characters. */
type Tried = '' | 'same' | 'bare';

/**
 * Of the pictures of an order that did not come, the ones to ask for again, and how. An error of Flow is not for the sheets:
 * none (its filter is not an error: it may be for the sheet, and `r.why` says it to the user when nothing else is tried).
 * Nothing of it came (`whole`), or some without a sheet are missing too: it was the order, and all of them are asked for
 * once more as they were. If not, the ones with a sheet go without it from now on, and the scene says so: a sheet that Flow
 * refuses must not leave it without its picture in every run. The scenes of the others wait for the next run.
 */
function askedAgain<T extends { s: Scene }>(x: PairRun, gone: T[], whole: boolean, hasSheet: (p: T) => boolean, why: (p: T) => string, r: { error: string; why: string }, tried: Tried): { list: T[]; tried: Tried } {
  const withSheet = r.error || tried === 'bare' ? [] : gone.filter(hasSheet);
  if (!tried && withSheet.length && (whole || withSheet.length < gone.length)) {
    x.say(`🔁 Giros de cámara: Flow no hizo ${gone.length} imagen(es) de ese pedido. Se piden otra vez igual (0 cr)…`);
    return { list: gone, tried: 'same' };
  }
  for (const p of gone) {
    if (withSheet.includes(p) || p.s.failed) continue;
    // not even without its sheet: it was not for it
    if (tried === 'bare') p.s.st.noSheet = undefined;
    fail(x, p.s, 'image', `${why(p)} ${r.why}`.trim());
  }
  const list = withSheet.filter((p) => !p.s.failed);
  for (const { s } of list) {
    s.st.noSheet = true;
    s.st.note = NO_SHEET_NOTE;
    x.say(`🔁 Clip ${s.n} (${nameOf(s)}): Flow no hizo su imagen con la ficha del personaje. Se pide otra vez sin ella (0 cr)…`);
  }
  return { list, tried: 'bare' };
}

const firstSheets = (x: PairRun, s: Scene) => x.sheetsOf?.(s.clip, 'start');

/** Asks for the starting pictures that are missing. `old`: the ones that are still in Flow as they were turned down, which leave first. */
async function makeFirstPictures(x: PairRun, scenes: Scene[], tried: Tried = '', old?: Set<string>): Promise<'stop' | void> {
  if (!scenes.length) return;
  for (const s of scenes) {
    s.st.image = 'working';
    s.st.imageAttempts += 1;
  }
  x.working('image', scenes[0].n);
  x.say(`🎥 ${namesOf(scenes)} (clips ${numbers(scenes)}): enviando ${scenes.length} imagen(es) inicial(es) a Flow (Nano Banana 3 · 0 cr)…`);
  const prompt = buildFlowInitialImagesBatchPrompt(
    scenes.map((s) => ({ clipNumber: s.n, imagePrompt: s.firstPrompt, sheets: firstSheets(x, s) })),
    x.aspect
  );
  const leave = scenes.map((s) => s.first).filter((n) => old?.has(n));
  withNewPictures(x, scenes);
  const r = await ask(x, leave.length ? `${flowDeleteFirst(leave)}\n${prompt}` : prompt, scenes.map((s) => s.first), 7);
  if (r === 'stop') return 'stop';
  return makeMissingFirsts(x, scenes, r, 'Flow no hizo la imagen inicial.', tried);
}

/** … the ones of an order that did not come, again or not. `r`: what its order gave, and what the user is told (see `ask`). */
async function makeMissingFirsts(x: PairRun, asked: Scene[], r: { missing: Set<string>; error: string; why: string; old: Set<string> }, why: string, tried: Tried): Promise<'stop' | void> {
  const gone = asked.filter((s) => r.missing.has(s.first)).map((s) => ({ s }));
  const again = askedAgain(x, gone, gone.length === asked.length, ({ s }) => Boolean(firstSheets(x, s)?.length), () => why, r, tried);
  return makeFirstPictures(x, again.list.map(({ s }) => s), again.tried, r.old);
}

/** An ending picture to be made; with a `reason`, there is one in Flow already and it is not good any more. */
interface EndingToMake {
  s: Scene;
  end: Scene['ends'][number];
  reason?: string;
}

/**
 * The sheets of an ending picture. Half way it is still the person of the starting one; from behind there is no face to keep,
 * and a sheet full of faces could turn the person round: the starting picture is enough.
 */
const endingSheets = (x: PairRun, { s, end }: EndingToMake) =>
  end.kind === 'HALF' || end.kind === 'FULL' ? undefined : x.sheetsOf?.(s.clip, end.middle ? 'start' : 'end');

/** Asks for the ending pictures: the new ones in one order and the ones that take the place of another in a second one. */
async function makeLastPictures(x: PairRun, wanted: EndingToMake[], tried: Tried = ''): Promise<'stop' | void> {
  // the profile of the way back is drawn with the picture from behind at hand: it goes once that one is there
  const later = wanted.filter((w) => w.end.back);
  if (later.length && later.length < wanted.length) {
    if ((await makeLastPictures(x, wanted.filter((w) => !w.end.back), tried)) === 'stop') return 'stop';
    const now = later.filter((w) => !w.s.failed);
    return now.length ? makeLastPictures(x, now, tried) : undefined;
  }
  const fresh = wanted.filter((w) => !w.reason);
  const again = wanted.filter((w) => w.reason);
  const scenesOf = (list: EndingToMake[]) => [...new Set(list.map((w) => w.s))];
  for (const s of scenesOf(wanted)) {
    s.st.image = 'working';
    s.st.imageAttempts += 1;
  }
  const orders: Array<{ list: EndingToMake[]; prompt: string }> = [];
  if (fresh.length) orders.push({ list: fresh, prompt: buildFlowFinalImagesPrompt(fresh.map((w) => ({ ...w.end, sheets: endingSheets(x, w) })), x.aspect) });
  if (again.length) {
    orders.push({
      list: again,
      prompt: buildFlowDeleteAndRedoPrompt(
        again.map((w) => ({
          oldName: w.end.name,
          kind: 'image' as const,
          fixReason: w.reason!,
          prompt: `The same scene as @${w.s.first}, which is the visual reference for the subject, the clothes, the place and the light${
            w.end.back ? ` (that side of the place is also in @${flowFinalImageName(w.s.n, x.aspect)})` : ''
          }. ${finalImageText(w.end, x.aspect)}`,
          modelLabel: 'Nano Banana 3',
          sheets: endingSheets(x, w),
        })),
        x.aspect
      ),
    });
  }
  for (const o of orders) {
    const scenes = scenesOf(o.list);
    x.working('image', scenes[0].n);
    x.say(`🎥 ${namesOf(scenes)} (clips ${numbers(scenes)}): ${o.list === again ? 'rehaciendo' : 'enviando'} ${o.list.length} imagen(es) final(es), hechas a partir de la inicial (Nano Banana 3 · 0 cr)…`);
    withNewPictures(x, scenes);
    const r = await ask(x, o.prompt, o.list.map((w) => w.end.name), 7, { redo: o.list === again });
    if (r === 'stop') return 'stop';
    const gone = o.list.filter((w) => r.missing.has(w.end.name));
    const more = askedAgain(
      x,
      gone,
      gone.length === o.list.length,
      (w) => Boolean(endingSheets(x, w)?.length),
      ({ s, end }) => `Flow no hizo la imagen ${end.back ? 'del otro perfil' : end.middle ? 'de la mitad' : 'final'}${s.kind ? ' del giro' : ''}.`,
      r,
      tried
    );
    // the next run must not take for good the one that is still there as it was before it was asked for again
    for (const w of gone) if (w.s.failed && r.old.has(w.end.name)) w.s.st.redoPictures = true;
    if (more.list.length && (await makeLastPictures(x, more.list, more.tried)) === 'stop') return 'stop';
  }
}

/**
 * Pictures that were rejected: all of the scene's when the fault is in the starting one, from which the others are made;
 * if not, only `ends` (their places in the scene), or every ending one when it is not known which. `found`: what there is in
 * Flow; without it, all of them are there.
 */
async function remakePictures(x: PairRun, list: Array<{ s: Scene; reason: string; all: boolean; ends?: number[]; side?: string }>, found?: Set<string>): Promise<'stop' | void> {
  // (in a new starting picture it may be another thing, or be somewhere else)
  for (const r of list) for (const end of r.s.ends) end.side = r.all ? undefined : r.side || end.side;
  const firsts = list.filter((r) => r.all);
  if (firsts.length) {
    // stopped between the new starting picture and its ending one, the two in Flow would be of different subjects
    for (const f of firsts) f.s.st.redoPictures = true;
    x.save();
    x.say(`🔁 ${namesOf(firsts.map((f) => f.s))}: borrando y rehaciendo ${firsts.length} imagen(es) inicial(es) con ❌ (Nano Banana 3 · 0 cr)…`);
    const r = await ask(
      x,
      buildFlowDeleteAndRedoPrompt(
        firsts.map((f) => ({ oldName: f.s.first, kind: 'image' as const, fixReason: f.reason, prompt: f.s.firstPrompt, modelLabel: 'Nano Banana 3', sheets: x.sheetsOf?.(f.s.clip, 'start') })),
        x.aspect
      ),
      firsts.map((f) => f.s.first),
      6,
      { redo: true }
    );
    if (r === 'stop') return 'stop';
    if ((await makeMissingFirsts(x, firsts.map((f) => f.s), r, 'Flow no rehízo la imagen inicial.', '')) === 'stop') return 'stop';
  }
  const rest = list.filter((r) => !r.s.failed);
  const endings = rest.flatMap((r) =>
    r.s.ends
      .filter((_, i) => r.all || !r.ends?.length || r.ends.includes(i))
      .map((end) => ({ s: r.s, end, reason: found && !found.has(end.name) ? undefined : r.reason || 'It has to be made again.' }))
  );
  if (endings.length && (await makeLastPictures(x, endings)) === 'stop') return 'stop';
  for (const r of rest) if (!r.s.failed) r.s.st.redoPictures = undefined;
}

/** The pictures of a scene as files in `s.files`, the starting one first; false when Flow does not give them all. */
async function picturesToFiles(x: PairRun, s: Scene, tag: string): Promise<boolean> {
  for (const f of s.files) fs.rmSync(f, { force: true });
  s.files = [];
  const names = [s.first, ...s.ends.map((e) => e.name)];
  for (const [i, name] of names.entries()) {
    const file = await x.pictureFile(name, `giro_${s.n}_${'abcd'[i]}_${tag}`);
    if (file) s.files.push(file);
  }
  return s.files.length === names.length;
}

/**
 * The pictures of each scene before any video: measured on this Mac (the ending ones must not copy the ground of the
 * starting one) and then looked at by Gemini, when the reviews are on. What is wrong is made again, a few times.
 */
async function checkPictures(x: PairRun, scenes: Scene[]): Promise<'stop' | void> {
  let toLook = alive(scenes);
  const looks = new Map<number, number>();
  const copies = new Map<string, number>();
  const allowed = Math.max(1, x.maxPictureLooks);
  for (let pass = 0; toLook.length; pass++) {
    const again: Array<{ s: Scene; reason: string; all: boolean; ends?: number[]; side?: string }> = [];
    for (const s of toLook) {
      if (x.stopNow()) return 'stop';
      if (!(await picturesToFiles(x, s, String(pass)))) {
        if (await flowWantsUser(x)) return 'stop';
        fail(x, s, 'image', `Flow no entregó las ${HOW_MANY[s.ends.length + 1]} imágenes de la escena.`);
        continue;
      }
      s.copied = '';
      s.st.copiedGround = undefined;
      const copied: Array<{ i: number; reason: string }> = [];
      for (const [i, end] of s.ends.entries()) {
        if (!s.kind || !x.sameGround) break;
        const which = s.ends.length < 2 ? 'sus dos imágenes' : `la imagen inicial y la ${end.back ? 'del otro perfil' : end.middle ? 'de perfil' : 'final'}`;
        const m = await x.sameGround(s.files[0], s.files[i + 1]);
        if (x.stopNow()) return 'stop';
        if (!m) {
          x.say(`⚠️ Clip ${s.n}: no se pudo comparar en la Mac el suelo de ${which}. Sigue sin esa comprobación.`);
          continue;
        }
        // (a place seen from behind may look like the starting picture in a mirror and be right: a house along the path, or
        // the boat somebody sits on. With the profile between the two, the way round is already told)
        x.say(`📐 Clip ${s.n}: el suelo y los muros de ${which} se parecen ${inSpanish(m.same)} de 1 (calcados: desde ${inSpanish(SAME_GROUND)}).`);
        if (m.same < SAME_GROUND) continue;
        const times = (copies.get(end.name) || 0) + 1;
        copies.set(end.name, times);
        if (times <= MAX_COPIED_GROUNDS) {
          x.say(
            `🔁 Clip ${s.n} (${nameOf(s)}): la imagen ${
              end.back ? 'del otro perfil' : end.middle ? 'de perfil' : 'final'
            } calca el suelo de la inicial y solo gira al personaje. Flow hace otra (0 cr · repetición ${times} de ${MAX_COPIED_GROUNDS} como mucho)…`
          );
          copied.push({ i, reason: copiedGround(end.kind, s.first, end.goes, end.soft) });
          continue;
        }
        // its video cannot go round, however many times it is made
        s.copied = copiedNote(end.kind);
        s.st.copiedGround = s.copied;
        s.st.note = s.copied;
        x.say(`⚠️ Clip ${s.n}: ${s.st.note}`);
      }
      if (copied.length) {
        // (the other profile is drawn with the picture from behind: it goes with it, but once, when it copies the ground too)
        for (const c of copied) again.push({ s, reason: c.reason, all: false, ends: c.i === 1 && !copied.some((o) => o.i === 2) ? [1, 2] : [c.i] });
        continue;
      }
      if (!s.kind && x.closer && goesStraightIn(s.videoPrompt, s.lastPrompt)) {
        const m = await x.closer(s.files[0], s.files[1]);
        if (x.stopNow()) return 'stop';
        if (!m) x.say(`⚠️ Clip ${s.n}: no se pudo comprobar en la Mac si la imagen final amplía la inicial. Sigue sin esa comprobación.`);
        else {
          x.say(`📐 Clip ${s.n}: la imagen final encaja ${inSpanish(m.fits)} de 1 dentro de la inicial, ${inSpanish(m.closer)} veces más cerca (una ampliación exacta: desde ${inSpanish(EXACT_CLOSER)}).`);
          const times = (copies.get(s.ends[0].name) || 0) + 1;
          if (m.fits < EXACT_CLOSER && times <= MAX_COPIED_GROUNDS) {
            copies.set(s.ends[0].name, times);
            x.say(`🔁 Clip ${s.n}: la imagen final no es una ampliación exacta de la inicial, y el objeto se movería solo. Flow hace otra (0 cr · repetición ${times} de ${MAX_COPIED_GROUNDS} como mucho)…`);
            again.push({ s, reason: notCloser(s.first), all: false, ends: [0] });
            continue;
          }
          if (m.fits < EXACT_CLOSER) x.say(`⚠️ Clip ${s.n}: Flow no logra una ampliación exacta de la imagen inicial. Mira si el objeto se mueve solo.`);
        }
      }
      const looked = looks.get(s.n) || 0;
      if (!x.reviews || looked >= allowed) {
        s.st.image = 'done';
        continue;
      }
      x.working('review', s.n);
      x.say(`🔎 Clip ${s.n} (${nameOf(s)}): Gemini compara la imagen inicial y la final (${looked + 1}/${allowed})…`);
      const people = [x.sheetsOf?.(s.clip, 'start'), ...s.ends.map((end) => endingSheets(x, { s, end }))].flatMap((l) => l || []);
      const sheets = (await x.sheetFiles?.(people.filter((p, i) => people.findIndex((q) => q.tag === p.tag) === i))) || [];
      // (Gemini takes ten files at the most: with several sheets there is no room for the enlarged ones)
      const far: string[] = [];
      if (s.kind && x.closeUps && s.files.length * 2 + sheets.length <= MAX_REVIEW_FILES) {
        for (const [i, f] of s.files.entries()) far.push(...(await x.closeUps(f, `giro_${s.n}_lejos_${i}`, {})).far.map((e) => e.file));
        if (far.length !== s.files.length) far.splice(0).forEach((f) => fs.rmSync(f, { force: true }));
      }
      const seen = await x.look(
        'pictures',
        s.n,
        picturesReviewPrompt({ kind: s.kind, first: s.firstPrompt, last: s.lastPrompt, video: s.videoPrompt, middle: s.ends.length > 1, goes: s.ends[0]?.goes, left: s.ends[0]?.left, sheets: sheets.map((f) => f.who), far: far.length, year: x.yearOf?.(s.clip) || 0, question: x.closeQuestion?.() }),
        [...s.files, ...sheets.map((f) => f.file), ...far]
      );
      for (const f of far) fs.rmSync(f, { force: true });
      if (seen === 'stop') return 'stop';
      s.st.image = 'done';
      if (!seen) continue;
      looks.set(s.n, looked + 1);
      const lastLook = looked + 1 >= allowed;
      const bad = seen.verdict === 'bad';
      s.st.imageChecks = (s.st.imageChecks || 0) + 1;
      s.st.imageCheck = { ...seen, file: pairFile(s), left: s.ends[0].left, hash: '', at: Date.now(), ...(bad && lastLook ? { gaveUp: true } : {}) };
      x.countLook?.(seen, bad && !lastLook, bad && lastLook);
      x.say(`${iconOf(seen.verdict)} Clip ${s.n} · imágenes de la escena: ${seen.summary.slice(0, 200)}`);
      // («tercera» in a scene of two pictures says nothing: every ending one. And the other profile was drawn with the picture
      // from behind: a new one of this asks for a new one of that)
      const only = ['segunda', 'tercera', 'cuarta'].flatMap((which, i) => (i < s.ends.length && seen.cause.includes(which) ? [i] : []));
      if (only.includes(1) && s.ends.length > 2 && !only.includes(2)) only.push(2);
      if (bad && !lastLook) again.push({ s, reason: seen.summary, all: /primera|dos|tres|cuatro|ambas|todas/i.test(seen.cause), ends: only, side: seen.side });
      else if (bad) {
        s.st.note = `Las imágenes siguen mal tras ${allowed} intentos: mira el clip antes de usarlo, y que su «Image NN_END» describa a la misma persona y el mismo lugar que su «Image NN».`;
        x.say(`⚠️ Clip ${s.n}: ${s.st.note}`);
      }
      x.save();
    }
    if (!again.length) return;
    if ((await remakePictures(x, again)) === 'stop') return 'stop';
    toLook = alive([...new Set(again.map((r) => r.s))]);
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
      prompt: `${buildFlowDeleteAndRedoPrompt(
        old.flatMap((s) =>
          s.videos.map((v) => ({
            oldName: v.name,
            kind: 'video' as const,
            fixReason: redo.get(s.n) || '',
            prompt: `Frames to Video with BOTH a first and a last frame, with ${PAIR_VIDEO_MODEL} (0 credits) and no other model. ${v.prompt}`,
            modelLabel: PAIR_VIDEO_MODEL,
            startingFrame: v.from,
            endingFrame: v.to,
            durationSec: v.seconds,
          }))
        ),
        x.aspect
      )}${lengths(old.flatMap((s) => s.videos))}`,
    });
  }
  for (const o of orders) {
    if (x.stopNow()) return 'stop';
    for (const s of o.list) {
      s.st.video = 'working';
      s.st.videoAttempts += 1;
      if (s.videos.length > 1) s.st.inQuarters = true;
    }
    x.working('video', o.list[0].n);
    x.say(`🎬 ${namesOf(o.list)} (clips ${numbers(o.list)}): ${o.list === old ? 'rehaciendo' : 'generando'} ${o.videos.length} video(s) entre su imagen inicial y su final con ${PAIR_VIDEO_MODEL} (0 cr)…`);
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
    // Told no before the old ones were deleted, or a new one never came and the old one is there: they still have to be made
    // again, also when it stops right here
    const undone = marks.filter((m) => o.list === old && (x.driver.creditsRefused || (r !== 'stop' && m.s.videos.some((v) => r.old.has(v.name)))));
    for (const m of undone) {
      m.s.st.review = m.review;
      m.s.st.redoAsked = m.redoAsked || !(m.s.st.replaceVideo && m.review?.verdict === 'bad') || undefined;
    }
    if (undone.length) x.save();
    if (r === 'stop') return 'stop';
    for (const s of o.list) {
      const gone = s.videos.filter((v) => r.missing.has(v.name)).length;
      if (gone) fail(x, s, 'video', `Flow no hizo ${s.videos.length > 1 ? `${gone} de las ${s.videos.length === 2 ? '2 mitades' : `${s.videos.length} partes`} del giro` : 'el video de la escena'}. ${r.why}`.trim());
    }
  }
}

const inSpanish = (n: number) => n.toFixed(2).replace('.', ',');
/** What was measured in one half beside what was measured in the other: neither hides the other. */
const also = (before: string, why: string) => (before ? `${before}; ${why}` : why);
const measured = (...whys: string[]) => `Medido en la Mac: ${whys.filter(Boolean).join('; ')}.`;

/** What was wrong with a video of a turn, from the worst to the least bad: the camera did not move, the person turned round
 * by themselves, two pictures were seen at once, the camera jumped, the seat turned by itself, the person stood like a statue. */
type TurnFault = 'still' | 'itself' | 'faded' | 'cut' | 'seat' | 'frozen';
/** A turn that is right but for that is made again this many times at most. */
const MAX_FROZEN_REMAKES = 2;

/** A video in which the camera did not go round, or that dissolves half way, is deleted in Flow and made again, on its own. */
async function remakeTurn(x: PairRun, s: Scene, i: number, fault: TurnFault): Promise<'stop' | void> {
  const v = s.videos[i];
  s.turnRemakes[i] += 1;
  const prompt = `${buildFlowDeleteAndRedoPrompt(
    [
      {
        oldName: v.name,
        kind: 'video' as const,
        fixReason: fault === 'itself'
          ? 'In that version it was the subject who turned round, not the camera: already in profile, or from behind, while the place had hardly begun to move. The subject must go on with the action facing always the same way in the place, and is seen from another side only as far as the camera has travelled: the place behind has to slide from the very first second, at the same rate as the subject is seen to turn.'
          : fault === 'faded'
          ? `In that version the first frame dissolved into the last one half way: two pictures were seen at once, one of them transparent, with two outlines of the subject. It must be ONE continuous move of the camera in which every instant is a single sharp picture: no dissolve, no cross-fade, no double exposure, no flash of light.${
              s.kind ? ' The subject must not turn, and the place behind it has to slide steadily during the whole clip.' : ''
            }`
          : fault === 'cut'
          ? `In that version there was a hidden cut: at one moment the place jumped several degrees from one frame to the next, and the subject with it. It must be ONE continuous move of the camera at a constant speed, in which every frame follows from the one before and the action never stops.${s.kind ? ' The subject must not turn.' : ''}`
          : fault === 'seat'
          ? 'In that version what is under the subject (whatever it sits or stands on) turned by itself over the ground at a moment when the ground beside it was still. It is fixed to the ground and never turns nor slides: it is seen from another side only because the camera travels, so it, the ground around it and the place behind turn together, at the same rate, and all of them come to rest at the same instant.'
          : fault === 'frozen'
          ? 'In that version the person stood almost still, like a statue. The camera went round well: keep that. But the action has to be SEEN from the first to the last instant: the whole gesture, with the arms and the body, from one end to the other and back, again and again, at least once every second (or step after step, for one who walks).'
          : 'In that version the camera did not travel around the subject: the place behind hardly moved or moved the wrong way, the subject turned round by itself, or one picture dissolved into the other. The subject must not turn, and the place behind it has to slide steadily ' + `from ${v.left ? 'right to left' : 'left to right'} during the whole clip.`,
        prompt: `Frames to Video with BOTH a first and a last frame, with ${PAIR_VIDEO_MODEL} (0 credits) and no other model. ${v.prompt}`,
        modelLabel: PAIR_VIDEO_MODEL,
        startingFrame: v.from,
        endingFrame: v.to,
        durationSec: v.seconds,
      },
    ],
    x.aspect
  )}${lengths([v])}`;
  const r = await ask(x, prompt, [v.name], 12, { redo: true });
  if (r === 'stop') return 'stop';
  if (!r.missing.has(v.name)) return;
  // one that never came is not one more try
  s.turnRemakes[i] -= 1;
  fail(x, s, 'video', `Flow no rehízo el video ${s.kind ? 'del giro' : 'de la escena'}. ${r.why}`.trim());
}

/**
 * One video of a scene, downloaded; when the camera should go round the subject and does not, or it dissolves half way,
 * another one is asked for. The best one whose place slides is kept apart meanwhile: the next may be worse, or never come.
 */
async function bringVideo(x: PairRun, s: Scene, i: number): Promise<string | 'stop'> {
  const v = s.videos[i];
  // a half turn made in one go ends behind the subject whichever way it goes: the other way is as good
  const eitherWay = s.kind === 'HALF' && s.videos.length === 1;
  const half = s.videos.length > 1 ? ` de ${partOf(s, i)}`.replace(' de el ', ' del ') : '';
  const which = s.videos.length > 1 ? ` en ${partOf(s, i).replace(/ de \d$/, '')}` : '';
  /** how far the place slides the way it should (in a half turn made in one go, whichever way it goes) */
  const asAsked = (m: TurnMeasure) => (v.left ? -m.widths : m.widths);
  const travelled = (m: TurnMeasure) => (eitherWay ? Math.abs(m.widths) : asAsked(m));
  const tries = s.kind ? MAX_TURN_REMAKES : MAX_PAIR_REMAKES;
  let best: { file: string; fault: TurnFault; score: number; why: string } | null = null;
  const drop = (file?: string) => {
    if (file) fs.rmSync(file, { force: true });
  };
  /** the video that is brought in the end; whatever was kept apart and is not it goes */
  const bring = (file: string) => {
    if (best && best.file !== file) drop(best.file);
    return file;
  };
  const useBest = () => {
    const { file, fault, why } = best!;
    // Gemini's review and the user decide about a cross-fade or a person who hardly moves; one who turns round was already
    // turned down
    if (fault !== 'itself') s.faded = also(s.faded, why);
    else {
      if (!s.notATurn) s.itself = true;
      s.notATurn = also(s.notATurn, why);
    }
    return file;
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
    // Whatever the page of Flow showed, the same bytes are the same take: it is not measured again nor counted as another one
    // (12/24/2026: four new takes in a row were the old one of another trial)
    const take = d.ok ? takeOf(d.filePath) : '';
    if (take && take === (s.takes[i] ?? (s.videos.length === 1 ? takeOf(x.replaced?.(s.clip)) : ''))) {
      drop(d.filePath);
      s.turnRemakes[i] = Math.max(0, s.turnRemakes[i] - 1);
      if (best) {
        x.say(`↩️ Clip ${s.n}${half}: Flow dio otra vez el mismo video. Me quedo con la mejor toma que ya había.`);
        return useBest();
      }
      s.st.redoAsked = true;
      fail(x, s, 'video', 'Flow no hizo otro video: dio el mismo de antes.');
      return '';
    }
    if (take) s.takes[i] = take;
    if (!d.ok || !d.filePath) {
      drop(d.filePath);
      if (await flowWantsUser(x)) return bring('stop');
      if (best) return useBest();
      fail(x, s, 'video', d.error || 'No se pudo descargar en 1080p desde Flow.');
      return '';
    }
    const m = x.turned ? await x.turned(d.filePath, s.kind ? v.degrees : 0, Boolean(s.kind) && !roundAThing(s.videoPrompt)) : null;
    // stopped while it was being measured: the video is still in Flow, and is measured when it is brought again
    if (x.stopNow()) {
      drop(d.filePath);
      return bring('stop');
    }
    if (m === null) {
      if (best && best.fault !== 'itself') {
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
    // Whether somebody stands like a statue is measured in who walks. A work of the hands goes from side to side and hardly
    // up and down (a buccaneer who sharpened his knife: 0.06, 12/24/2026): there it is Gemini who says it.
    const walks = Boolean(s.kind) && goesAlong(s.videoPrompt) && m.feet !== false;
    // (who walks has no seat: around their feet there is only the path)
    const alone = s.kind && !goesAlong(s.videoPrompt) ? m.seat : undefined;
    // always said, with its numbers: the limits can be corrected if one day they turn a good one down
    x.say(
      `📐 Clip ${s.n}${half}: ${
        s.kind ? `el fondo corre ${inSpanish(travelled(m))} veces el ancho de la imagen (en un giro, al menos ${inSpanish(LEAST_SLIDE)}); ` : ''
      }en su peor momento conserva ${inSpanish(m.keeps)} de los bordes y hay ${inSpanish(m.mixed)} de mezcla (es un fundido con ${inSpanish(FADE_KEEPS)} o menos, o con ${inSpanish(FADE_MIXED)} o más)${m.jump === undefined ? '' : `; de un fotograma al siguiente cambia hasta ${inSpanish(m.jump)} veces lo normal (es un corte escondido desde ${inSpanish(HIDDEN_CUT)})`}.${
        !s.kind || m.lead === undefined ? '' : ` La persona se adelanta a la cámara ${Math.max(0, m.lead)}° como mucho (gira ella sola desde ${PERSON_LEADS[v.degrees]}°).`
      }${
        !s.kind || m.busy === undefined ? '' : ` Sus manos o sus pies suben y bajan ${inSpanish(m.busy)} troncos por segundo${walks ? ` (quien camina: ${inSpanish(LEAST_BUSY)} o más)` : ' (el trabajo de las manos lo juzga Gemini)'}.`
      }${
        alone === undefined ? '' : ` Lo que hay bajo la persona gira por su cuenta ${Math.abs(alone)}° como mucho (es un fallo desde ${SEAT_ALONE}°).`
      }${eitherWay && asAsked(m) <= -LEAST_SLIDE ? ' Gira hacia el otro lado, que en una media vuelta vale igual.' : ''}`
    );
    const blind = (m.blind || 0) > TOO_BLIND;
    const goesRound = !s.kind || blind || travelled(m) >= LEAST_SLIDE;
    const fade = fadeSecond(m);
    const fault: TurnFault | '' = !goesRound ? 'still' : s.kind && personTurned(m, v.degrees) ? 'itself' : fade >= 0 ? 'faded' : (m.jump || 1) >= HIDDEN_CUT ? 'cut' : Math.abs(alone || 0) >= SEAT_ALONE ? 'seat' : walks && (m.busy ?? 1) < LEAST_BUSY ? 'frozen' : '';
    if (!fault) {
      // (what is seen of it is not enough on its own: it goes round only if the rest goes on the same way)
      if (s.kind && (blind || Math.abs(m.widths) * (1 - (m.blind || 0)) < LEAST_SLIDE)) {
        s.notMeasured = true;
        x.say(`⚠️ Clip ${s.n}${half}: el fondo es demasiado liso para saber si la cámara da la vuelta. Sigue adelante sin esa comprobación.`);
      }
      return bring(d.filePath);
    }
    const what = {
      still: `la cámara no da la vuelta${which}: el fondo corre ${inSpanish(travelled(m))} veces el ancho de la imagen${travelled(m) < 0 ? ' (hacia el lado contrario)' : ''}, y en un giro de verdad cerca de 1`,
      itself: `hacia el segundo ${Math.round(m.leadAt || 0)}${which} es la persona quien se gira, y no la cámara: va ${m.lead}° por delante del fondo`,
      faded: `hacia el segundo ${Math.round(fade)}${which} se ven dos imágenes a la vez (un fundido) en vez de ${s.kind ? 'una cámara que sigue girando' : 'un solo movimiento de cámara'}`,
      cut: `hacia el segundo ${(m.jumpAt || 0).toFixed(1).replace('.', ',')}${which} la cámara da un salto (un corte escondido)`,
      seat: `${(alone || 0) > 0 ? `hacia el final${half} el asiento, o lo que hay bajo la persona, sigue girando con el suelo ya quieto` : `al principio${half} el asiento, o lo que hay bajo la persona, ya gira con el suelo todavía quieto`} (${Math.abs(alone || 0)}° por su cuenta, hacia el segundo ${Math.round(m.seatAt || 0)})`,
      frozen: `la cámara gira bien, pero la persona está casi quieta${which}, como una estatua`,
    }[fault];
    if (s.oneTake || ofEight(s)) {
      // not another one like it: the scene is made again in two quarters of its own length (see runGroup)
      drop(d.filePath);
      s.takeUp = true;
      s.st.redoAsked = true;
      s.st.video = 'pending';
      x.save();
      x.say(
        `🔁 Clip ${s.n} (${nameOf(s)}): ${what}. ${
          s.oneTake ? 'Era una sola toma: ahora se hace en dos cuartos de vuelta, con una imagen de perfil en medio' : `Eran dos videos de ${PAIR_VIDEO_SECONDS} segundos: se hacen otra vez los dos, de ${v.seconds}`
        } (0 cr)…`
      );
      return '';
    }
    // a turn with a cross-fade is still a turn, better than a person who turns round; of each kind, the least bad one
    const score = fault === 'frozen' ? 2 + (m.busy || 0) : fault === 'seat' ? 2 - Math.abs(alone || 0) / 180 : fault === 'cut' ? 1 + 1 / (m.jump || 1) : fault === 'faded' ? m.keeps - m.mixed : -(m.lead || 0);
    if (fault !== 'still' && (!best || score > best.score)) {
      drop(best?.file);
      const file = path.join(x.tempDir, `giro_${s.n}_${i + 1}_mejor.mp4`);
      drop(file);
      fs.renameSync(d.filePath, file);
      // (a seat that turns by itself is kept as a cross-fade is: with its note, and Gemini decides)
      best = { file, fault: fault === 'seat' ? 'faded' : fault, score, why: what };
    } else if (fault !== 'still' || best) {
      drop(d.filePath);
    }
    // with one half that does not go round, the whole clip cannot: the other half is not made again and again. Nor one that
    // stands still because of its ending picture, that copies the starting one (when it does go round, it is as any other)
    const most = best?.fault === 'frozen' ? MAX_FROZEN_REMAKES : tries;
    if ((s.copied && fault === 'still') || s.notATurn || s.turnRemakes[i] >= most) {
      if (best) return useBest();
      s.notATurn = also(s.notATurn, what);
      return d.filePath;
    }
    drop(d.filePath);
    if (x.stopNow()) return bring('stop');
    x.say(`🔁 Clip ${s.n} (${nameOf(s)}): ${what}. Flow hace otro (0 cr · repetición ${s.turnRemakes[i] + 1} de ${most} como mucho)…`);
    const again = await remakeTurn(x, s, i, fault).catch((e: any) => fail(x, s, 'video', `No se pudo pedir otro video: ${String(e?.message || e).slice(0, 180)}`));
    if (again === 'stop') return bring('stop');
    if (s.failed) {
      if (!best) return '';
      s.failed = false;
      if (s.st.note?.includes(FLOW_FILTER_NOTE)) best.why += `. ${FLOW_FILTER_NOTE.slice(0, -1)}`;
      x.say(`↩️ Clip ${s.n}${half}: me quedo con la mejor toma que ya había.`);
      return useBest();
    }
  }
}

/**
 * A second look at a turn that passed the first one, with what is far away and the feet enlarged. What it finds counts as
 * the review's own, once in a run: if it finds it again in the new clip, that one stays and the user decides, for a blot
 * enlarged so much can be taken for a boat. Without an answer the first review stands.
 */
async function closeLook(x: PairRun, s: Scene, file: string, seconds: number): Promise<PairLook | null | 'stop'> {
  if (!s.kind || !x.closeUps) return null;
  const p = await x.closeUps(file, `giro_${s.n}_lupa`, { seconds, feet: goesAlong(s.videoPrompt) });
  try {
    if (x.stopNow()) return 'stop';
    if (!p.far.length) return null;
    x.say(`🔎 Clip ${s.n} (${nameOf(s)}): Gemini mira ampliado lo que hay lejos${p.feet.length ? ' y los pasos' : ''}…`);
    const seen = await x.look('clip', s.n, closeLookPrompt({ farAt: [...new Set(p.far.map((f) => f.t))], feet: p.feet.length, year: x.yearOf?.(s.clip) || 0, question: x.closeQuestion?.() }), [...p.far.map((f) => f.file), ...p.feet]);
    if (seen === 'stop') return 'stop';
    if (!seen) x.say(`⚠️ Clip ${s.n}: Gemini no contestó sobre las ampliaciones. Vale la primera revisión.`);
    if (seen?.verdict !== 'bad') return seen;
    if (!s.closerBad) return (s.closerBad = true), seen;
    x.say(`⚠️ Clip ${s.n} (${nameOf(s)}): las ampliaciones siguen enseñando un fallo en el clip nuevo. Se queda este, para que lo decidas: ${seen.summary}`);
    return { ...seen, verdict: 'warn', summary: `En las ampliaciones se ve todavía: ${seen.summary}` };
  } finally {
    for (const f of [...p.far.map((e) => e.file), ...p.feet]) fs.rmSync(f, { force: true });
  }
}

/** The scene's clip in the documentary's folder: downloaded in 1080p and, for a half or a full turn, joined from its parts. */
async function bringClip(x: PairRun, s: Scene): Promise<string | 'stop'> {
  const got: string[] = [];
  const joined = path.join(x.tempDir, `vuelta_${s.n}.mp4`);
  s.notATurn = '';
  s.itself = false;
  s.faded = '';
  s.notMeasured = false;
  try {
    for (let i = 0; i < s.videos.length; i++) {
      const file = await bringVideo(x, s, i);
      if (file === 'stop' || !file) return file;
      got.push(file);
    }
    // (a clip that was there is not changed either for one in which this Mac has seen something wrong)
    if (s.st.stays && s.st.replaceVideo && (s.notATurn || s.faded)) {
      const seen = s.st.stays.review;
      // no tries counted, as with one made by hand: no review of it is owed
      s.st.video = 'done';
      s.st.videoAttempts = 0;
      s.st.videoFile = s.st.replaceVideo.file;
      s.st.replaceVideo = undefined;
      s.st.stays = undefined;
      const tries = `${Math.max(...s.turnRemakes) + 1} intentos`;
      s.st.note = s.notATurn
        ? `Flow no logró otra versión en la que la cámara dé la vuelta (${tries}): se queda el clip que había. ${s.copied}`.trim()
        : `Flow no logró otra versión mejor (${tries}): se queda el clip que había. La nueva, medida en la Mac: ${s.faded}.`;
      // for the user to decide, whatever its review said: it may be from before the scene was a turn
      s.st.review = { ...seen, verdict: 'warn', summary: `${s.st.note}${seen?.summary ? ` Su última revisión decía: ${seen.summary}` : ''}`, cause: seen?.cause || '', at: Date.now(), videoFile: s.st.videoFile };
      s.st.updatedAt = Date.now();
      x.save();
      x.say(`⚠️ Clip ${s.n} (${nameOf(s)}): ${s.st.note}`);
      return '';
    }
    let file = got[0];
    const kept: string[] = [];
    if (got.length > 1) {
      const parts = `los ${HOW_MANY[got.length]} cuartos de vuelta`;
      x.say(`🔄 Clip ${s.n}: uniendo ${parts} en esta Mac, a una sola velocidad…`);
      const j = await x.join({ parts: got, out: joined, durationSec: x.secondsOf(s.clip), aspect: x.aspect });
      if (j.stopped || x.stopNow()) return 'stop';
      if (!j.ok) {
        // half a turn is not kept as the whole one: the clip that was there stays, and both halves are still in Flow
        fail(x, s, 'video', `No se pudieron unir ${parts} (${j.error || 'sin motivo'}). Siguen en Flow: al retomar solo hay que unirlas.`);
        return '';
      }
      file = joined;
      if (j.info?.sameWay === false) kept.push(got.length > 2 ? 'Una parte del giro va al revés que las otras: mira el clip.' : 'La segunda mitad gira al revés que la primera: mira el clip.');
      // one of them did not begin on the picture the one before ends with (3 is what a clean pair measures)
      else if ((j.info?.difference || 0) > 14)
        kept.push(got.length > 2 ? 'Dos partes del giro no casan bien donde se unen: mira el clip.' : 'Las dos mitades no casan bien donde se unen: mira la mitad del clip.');
    }
    if (s.faded) kept.push(`${measured(s.faded)} Mira el clip.`);
    if (s.notMeasured) kept.push('No se pudo medir en la Mac si la cámara da la vuelta: mira el clip.');
    const saved = await x.saveClip(s.clip, file);
    s.st.video = 'done';
    // brought from Flow without asking for it in this run: with no tries counted it would pass for a clip made by hand,
    // and one stopped before its review would never have it
    s.st.videoAttempts = Math.max(1, s.st.videoAttempts || 0);
    s.st.videoFile = path.basename(saved);
    s.st.replaceVideo = undefined;
    s.hadGood ||= Boolean(s.st.stays);
    s.st.stays = undefined;
    s.st.review = undefined;
    s.st.note = noteWithSheet(s.st, kept.join(' ') || (s.st.imageCheck?.gaveUp ? s.st.note : ''));
    s.st.updatedAt = Date.now();
    x.save();
    x.say(`✅ Clip ${s.n} (${nameOf(s)}): guardado en 1080p (${s.st.videoFile}).${kept.length ? ` ⚠️ ${kept.join(' ')}` : ''}`);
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
      s.st.review = { verdict: 'bad', summary: measured(s.notATurn, s.faded), cause: 'video', at: Date.now(), videoFile: path.basename(saved) };
      s.st.reviews = [...(s.st.reviews || []), s.st.review].slice(-6);
      const tries = `Son ${Math.max(...s.turnRemakes) + 1} intentos: revísalo a mano`;
      s.st.note = s.itself
        ? `❌ Se gira la persona, y no la cámara. ${tries} o cambia su acción: que esté en su sitio, en terreno abierto y sin nada delante, haciendo algo con lo que lleva en la mano.`
        : `❌ La cámara no da la vuelta. ${s.copied || `${tries} o lleva la escena a otro lugar (abierto, con los dos lados distintos).`}`;
      x.say(`❌ Clip ${s.n} (${nameOf(s)}): ${s.st.review.summary}`);
      x.save();
      return;
    }
    if (!saved || !x.reviews) return;
    if (s.files.length <= s.ends.length) await picturesToFiles(x, s, 'v');
    // (a half turn of somebody who walks saved before 12/24/2026 at night has no picture of half way, or one was deleted)
    const lacking = s.files.length <= s.ends.length;
    const frames = await x.frames(saved, s.n);
    x.working('review', s.n);
    x.say(`🔍 Clip ${s.n} (${nameOf(s)}): Gemini revisa el video segundo a segundo…`);
    // (that one is a single take, of the length Flow gives)
    const joined = s.videos.length > 1 && !(s.kind === 'HALF' && lacking && !s.st.inQuarters);
    const seconds = joined ? x.secondsOf(s.clip) : PAIR_VIDEO_SECONDS;
    let seen = await x.look('clip', s.n, clipReviewPrompt({ kind: s.kind, video: s.videoPrompt, seconds, frameTimes: frames.map((f) => f.t), middle: s.ends.length > 1 && !lacking }), [saved, ...s.files, ...frames.map((f) => f.file)]);
    if (seen === 'stop') return 'stop';
    if (!seen) {
      s.st.note = s.st.note || NO_ANSWER;
      x.save();
      return;
    }
    if (s.st.note === NO_ANSWER) s.st.note = '';
    if (seen.verdict !== 'bad') {
      const closer = await closeLook(x, s, saved, seconds);
      if (closer === 'stop') return 'stop';
      // the worst of the two verdicts, with its own words
      if (closer?.verdict === 'bad' || (closer?.verdict === 'warn' && seen.verdict === 'ok')) seen = closer;
      else if (closer?.verdict === 'warn') seen = { ...seen, summary: `${seen.summary} ${closer.summary}`.trim() };
    }
    s.st.review = { ...seen, at: Date.now(), videoFile: path.basename(saved) };
    s.st.reviews = [...(s.st.reviews || []), s.st.review].slice(-6);
    x.say(`${iconOf(seen.verdict)} Clip ${s.n} (${nameOf(s)}): ${seen.summary.slice(0, 220)}`);
    x.save();
    if (seen.verdict !== 'bad') return;
    if (s.st.videoAttempts >= x.maxVideoTries) {
      s.st.note = `❌ sigue mal tras ${x.maxVideoTries} intentos: revísalo a mano.${s.hadGood ? ' El clip que había antes está guardado en la carpeta «rechazados» de data/gemini-production.' : ''}`;
      x.save();
      return;
    }
    // the clip stays in the folder, marked, until the new one takes its place
    x.reject(s.clip, saved);
    s.st.video = 'pending';
    // (its videos cannot be asked for without the picture that is missing, and the ones that are good stay as they are)
    if (s.oneTake || lacking) {
      s.takeUp = true;
      s.st.redoAsked = true;
      if (seen.cause === 'imagen') s.st.redoPictures = true;
      x.save();
      return;
    }
    x.save();
    if (seen.cause === 'imagen' && !s.picturesRedone) {
      s.picturesRedone = true;
      // what was measured and looked at were the earlier ones
      s.st.imageCheck = undefined;
      for (const f of s.files) fs.rmSync(f, { force: true });
      s.files = [];
      if ((await remakePictures(x, [{ s, reason: seen.summary, all: true }])) === 'stop') return 'stop';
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
  // what a run cut short with the server left there (a take kept apart is 20 to 40 MB)
  const mine = new RegExp(`^\\.?(?:giro|vuelta)_(?:${scenes.map((s) => s.n).join('|')})[_.]`);
  for (const f of fs.readdirSync(x.tempDir)) if (mine.test(f)) fs.rmSync(path.join(x.tempDir, f), { force: true });
  try {
    const toMake = scenes.filter((s) => !x.clipOnDisk(s.clip));
    // (the others only wait for their review)
    for (const s of scenes) if (!toMake.includes(s) && maybeOneTake(s)) asOneTake(s);
    for (const s of toMake) s.st.note = noteWithSheet(s.st, s.st.imageCheck?.gaveUp ? s.st.note : '');
    if (toMake.length) {
      const all = toMake.flatMap((s) => [s.first, ...s.ends.map((e) => e.name), ...s.videos.map((v) => v.name)]);
      const { found } = await x.driver.findExistingMediaNames(all, { projectUrl: x.projectUrl() });
      for (const s of toMake) s.inFlow = s.videos.some((v) => found.has(v.name));
      // what is in Flow is not good any more: its review said ❌, or the user asked for another one by hand
      const byHand = (s: Scene) => Boolean(s.st.redoAsked);
      const turnedDown = (s: Scene) => (Boolean(s.st.replaceVideo) && s.st.review?.verdict === 'bad') || byHand(s);
      for (const s of toMake) if (!turnedDown(s) && leftInOneTake(s, found)) asOneTake(s);
      // … or it was made when the scene did not have all its pictures yet (if they were looked at, it was only not seen now)
      const oneFrame = (s: Scene) => s.inFlow && !s.st.inQuarters && s.ends.some((e) => !found.has(e.name)) && s.st.imageCheck?.file !== pairFile(s);
      // … or it is only one of the two videos of a half turn, and not of the length of the one that is missing
      const oneOfTwo = (s: Scene) => s.inFlow && ofEight(s) && s.videos.some((v) => !found.has(v.name));
      const again = (s: Scene) => turnedDown(s) || oneFrame(s) || oneOfTwo(s);
      const why = (s: Scene) =>
        !turnedDown(s)
          ? s.kind === 'FULL'
            ? 'That video was half of the full turn in one take: now it is made in four parts, one video for each.'
            : oneFrame(s)
            ? 'That video was made without the ending picture of the scene.'
            : 'The two videos of this turn have to be of the same length.'
          : maybeOneTake(s) && !found.has(s.videos[1].name)
          ? 'That video was the whole half turn in one take: now it is made in two parts, one video for each.'
          : byHand(s)
          ? 'El usuario pidió otra versión de esta escena.'
          : 'Corregir el fallo de la revisión anterior.';
      const redo = new Map(toMake.filter((s) => again(s) && s.videos.some((v) => found.has(v.name))).map((s) => [s.n, String(s.st.review?.summary || why(s))]));
      // (if Flow does not take that order, it is still to be made again in the next run, when nothing else would say so)
      for (const s of toMake) if (oneOfTwo(s)) s.st.redoAsked = true;
      const wanted = toMake.filter((s) => redo.has(s.n) || s.videos.some((v) => !found.has(v.name)));
      const ready = toMake.length - wanted.length;
      if (ready) x.say(`♻️ ${namesOf(toMake.filter((s) => !wanted.includes(s)))}: ${ready} escena(s) ya tienen su video en Flow (0 cr extra).`);

      const noFirst = wanted.filter((s) => !found.has(s.first));
      if ((await makeFirstPictures(x, noFirst)) === 'stop') return 'stop';
      const otherPictures = alive(wanted).filter((s) => s.st.redoPictures && !noFirst.includes(s));
      const lasts: EndingToMake[] = alive(wanted).filter((s) => !otherPictures.includes(s)).flatMap((s) =>
        s.ends
          // an ending picture left from another starting one does not match the new one
          .map((end) => ({ s, end, reason: found.has(end.name) ? 'It must match the new starting frame.' : undefined }))
          .filter((w) => !w.reason || noFirst.includes(s))
      );
      if (lasts.length && (await makeLastPictures(x, lasts)) === 'stop') return 'stop';
      if (otherPictures.length) {
        const r = await remakePictures(
          x,
          otherPictures.map((s) => ({ s, reason: (s.st.review?.cause === 'imagen' && s.st.review.summary) || 'El usuario pidió otra imagen para esta escena.', all: true })),
          found
        );
        if (r === 'stop') return 'stop';
      }
      for (const s of alive(wanted)) s.st.redoPictures = undefined;
      const made = [...noFirst, ...lasts.map((w) => w.s), ...otherPictures];
      const lookAt = alive(wanted).filter((s) => made.includes(s) || !alreadyLooked(s));
      if ((await checkPictures(x, lookAt)) === 'stop') return 'stop';
      if ((await makeVideos(x, alive(wanted), found, redo)) === 'stop') return 'stop';
    }
    for (const s of alive(scenes)) {
      if ((await finishScene(x, s)) === 'stop') return 'stop';
    }
    const again = alive(scenes).filter((s) => s.takeUp);
    if (again.length) return await runGroup(x, again.map((s) => s.clip));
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
    const videosOf = (clip: any) => ({ FULL: 4, HALF: 2, QUARTER: 1, '': 1 }[cameraTurnOf(clip)]);
    for (let i = 0; i < x.clips.length; ) {
      if (x.stopNow()) return;
      const group = [x.clips[i++]];
      let videos = videosOf(group[0]);
      while (i < x.clips.length && group.length < SCENES_PER_ORDER && videos + videosOf(x.clips[i]) <= VIDEOS_PER_ORDER) {
        videos += videosOf(x.clips[i]);
        group.push(x.clips[i++]);
      }
      if ((await runGroup(x, group)) === 'stop') return;
    }
  } finally {
    x.driver.refuseCredits = before;
  }
}
