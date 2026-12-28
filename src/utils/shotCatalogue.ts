// Cinematography catalogue, historical support shots and era-appropriate archival media for the
// Stage 8 clip prompts. The page fixes the quotas and checks them afterwards; Gemini decides which
// scene gets each resource, because only Gemini reads the narration.
import {
  CAMERA_TURN_KINDS,
  CAMERA_TURN_LABELS,
  CAMERA_TURN_LABELS_PLURAL,
  CAMERA_TURNS_INTERVAL_KEY,
  asksForCameraTurns,
  cameraTurnOf,
  cameraTurnOfText,
  getCameraTurnQuota,
  turnOfSomebodyIdle,
  type CameraTurnKind,
} from './cameraTurns';
import { CLOSE_UPS_INTERVAL_KEY, closeUpOfText, isObjectCloseUp } from './objectCloseUps';
import {
  PORTALS_INTERVAL_KEY,
  pendingScenes,
  quotaByMinutes,
  sceneIntervalMin,
  scenesForBatch,
  turnsByKind,
  type PlannedScene,
  type SpecialSceneKind,
} from './sceneQuotas';

/** Signature portal transitions rendered in Lab 2.0 + Blender Cycles (CPU on this Mac; Metal on future M6 Mac) from 2 Nano Banana 3 plates (0 cr). */
export const PORTAL_SHOT_TYPES = [
  'GLASS_PASS',
  'MIRROR_PASS',
  'EYE_PORTAL',
  'WATER_BREACH',
  'KEYHOLE_PASS',
] as const;
export type PortalShotType = (typeof PORTAL_SHOT_TYPES)[number];

export const PORTAL_SHOT_DESCRIPTIONS: Record<PortalShotType, string> = {
  GLASS_PASS: 'camera pushes straight through a rain-streaked or frosted glass window/porthole from origin plate into destination plate with physical refraction',
  MIRROR_PASS: 'camera glides into an antique mirror or polished reflective surface and crosses cleanly into the reflected scene or another era',
  EYE_PORTAL: 'extreme close-up pushing smoothly into an anonymous witness eye/pupil to emerge inside the historical memory, danger or era narrated',
  WATER_BREACH: 'camera plunges cleanly across the ocean/river surface from stormy air/deck above into the underwater hull, reef or submerged world (or rises back out)',
  KEYHOLE_PASS: 'camera threads through a keyhole, iron grille, ship porthole or narrow doorway slit into the hidden interior beyond',
};

/** 2 to 4 signature Lab 2.0 portal scenes per documentary (1 on very short docs), never exceeding 4. */
export function getPortalShotQuota(totalDocSec: number): number {
  if (!Number.isFinite(totalDocSec) || totalDocSec < 120) return 0;
  if (totalDocSec < 360) return 1;
  if (totalDocSec < 900) return 2;
  if (totalDocSec < 1500) return 3;
  return 4;
}

export interface SceneQuotas {
  portals: number;
  turns: number;
  /** super close-ups of one object: only in a documentary with their own setting */
  closeUps: number;
  /** the documentary has its own settings: its order and its audit go by them */
  byMinutes: boolean;
}

/**
 * Portals, camera turns and super close-ups a documentary has to carry: one every so many minutes when it has its own
 * settings (12/24/2026), and what it always had when it has none, so an older one does not change by itself.
 */
export function sceneQuotasOf(
  doc: { createdAt?: string; promptConfig?: Record<string, any> } | null | undefined,
  cinemaV2: boolean,
  totalDocSec: number
): SceneQuotas {
  if (!cinemaV2) return { portals: 0, turns: 0, closeUps: 0, byMinutes: false };
  const portalsEvery = sceneIntervalMin(doc?.promptConfig, PORTALS_INTERVAL_KEY);
  const turnsEvery = sceneIntervalMin(doc?.promptConfig, CAMERA_TURNS_INTERVAL_KEY);
  const closeUpsEvery = sceneIntervalMin(doc?.promptConfig, CLOSE_UPS_INTERVAL_KEY);
  return {
    portals: portalsEvery === null ? getPortalShotQuota(totalDocSec) : quotaByMinutes(totalDocSec, portalsEvery, 1),
    turns:
      turnsEvery !== null
        ? quotaByMinutes(totalDocSec, turnsEvery, CAMERA_TURN_KINDS.length)
        : asksForCameraTurns(doc, cinemaV2)
        ? getCameraTurnQuota(totalDocSec)
        : 0,
    closeUps: closeUpsEvery === null ? 0 : quotaByMinutes(totalDocSec, closeUpsEvery, 1),
    byMinutes: portalsEvery !== null || turnsEvery !== null || closeUpsEvery !== null,
  };
}

// ---------------------------------------------------------------- camera turns (12/24/2026)
const CAMERA_TURN_NAMES: Record<CameraTurnKind, string> = { QUARTER: 'ONE QUARTER TURN', HALF: 'ONE HALF TURN', FULL: 'ONE FULL TURN' };
/** The sentence each turn's Clip NN must carry: the page and the production read its degrees. */
const CAMERA_TURN_SENTENCES: Record<CameraTurnKind, string> = {
  QUARTER:
    '"the camera orbits a quarter of a circle, 90 degrees, around [the subject] to the camera\'s left, from exactly in front to the right side in clean profile, while [the subject] keeps [one continuous action] from the first to the last instant, always facing the same way and never turning toward the camera"',
  HALF: '"the camera orbits half a circle, 180 degrees, around [the subject] to the camera\'s left, from exactly in front, past the right side, to exactly behind, while [the subject] keeps [one continuous action] from the first to the last instant, always facing the same way and never turning toward the camera"',
  FULL: '"the camera orbits a full circle, 360 degrees, around [the subject] to the camera\'s left, from exactly in front, past the right side, to exactly behind and on past the left side to the front again, while [the subject] keeps [one continuous action] from the first to the last instant, always facing the same way and never turning toward the camera"',
};
const CAMERA_TURN_END_VIEWS: Record<CameraTurnKind, string> = {
  QUARTER:
    "QUARTER = from the subject's RIGHT side, in clean profile, facing the RIGHT of the frame, what lay along the RIGHT side of Image NN (the open fields, the sea) now straight across the whole frame beyond the subject, from edge to edge, LEVEL, never in a slant, and the low sun now coming from beyond the subject, the long shadow falling toward the camera",
  HALF: 'HALF = the exact REVERSE ANGLE, from BEHIND, no face visible, with LEFT and RIGHT swapped: what ran along the RIGHT side of Image NN now ONLY on the LEFT side of the frame, running away in perspective, what ran along its LEFT side now ONLY on the RIGHT, the low sun now coming from the opposite side of the frame, the long shadow falling to the opposite side, and what the subject holds in the right hand now on the RIGHT side of the frame',
  FULL: 'FULL = the exact REVERSE ANGLE, from BEHIND, no face visible, with LEFT and RIGHT swapped: what ran along the RIGHT side of Image NN now ONLY on the LEFT side of the frame, running away in perspective, what ran along its LEFT side now ONLY on the RIGHT, and with them the sun, the shadow and the hands (the turn passes through this view half way and comes back to Image NN)',
};

/**
 * Around whom, where and in which light each kind of turn is asked for. Measured in Flow with real clips (12/24 and
 * 12/25/2026): they work with one person in the open. Around a ship, in a forum full of buildings or in a furnished room it
 * dissolves one picture into the other.
 *
 * The first ones showed people as still as statues and the user turned them down; the next ones were all seated, and the
 * user asked for people who walk and do their everyday things, with others around when the place has them. Half and whole
 * turns are made of quarters now (server/turnScenes.ts), and so they go round somebody who walks better than round anybody
 * else: a woman along a beach with a bundle on her head (all the way round), another with a yoke and two buckets, a major at
 * the head of a file of six. Google Flow goes to its left, past the person's right side. The ones that failed:
 * - with a grill fixed in front, it was the man who went round the grill; seated, the seat went round by itself;
 * - thin or soft things changed in the hands: a rope came off its bucket, a needle fell, a sheet of paper rolled itself up;
 * - a boat near and cut by the edge of the profile came out bent; a fort that looked like some rocks melted into them; what
 *   only shows in the last picture, small and far away, comes in well;
 * - a file that was not counted grew by itself, and people that only one of the pictures had vanished in the middle.
 *
 * Every long thing has its side. The bay of a fisherman (12/24/2026) was at the right edge of his first picture and was told
 * as «behind the camera» and «beyond him» too: from behind he had it straight across, as in profile. Between those two only
 * the man turned, the camera had nowhere to go, and Google Flow dissolved the take three times of three; with the sea only
 * on the left and the beach going on straight ahead, it came out clean at the first try.
 */
function cameraTurnSubjects(kinds: readonly CameraTurnKind[]): string {
  const quarter = kinds.includes('QUARTER');
  const wide = kinds.filter((k) => k !== 'QUARTER');
  const both = quarter && wide.length > 0;
  const full = kinds.includes('FULL');
  const names = wide.join(' and ');
  return [
    'NEVER A STILL PERSON: in every turn the person does ONE continuous action that belongs to the narration and goes on, always the same, from the first to the last instant, seen from the front and from behind alike: better than any other, something of their EVERYDAY work or life (carrying water home on a yoke, coming back from the market with a basket on the head, sowing with a wide sweep of the arm, leading a file of porters). NEVER someone who only stands, looks, waits, thinks or poses, nor an action that ends or changes something (tying a ribbon, opening a chest, filling a basket, putting a load down).',
    // (in a round enclosure the wall of the ending picture ended up across the legs of the one who walked: 12/24/2026)
    `WALKING is the best of all, in every kind of turn, and MOST of them go round somebody who WALKS or marches: slowly, along the middle of ONE STRAIGHT, wide, flat path (a cart road, a beach along the waterline, a towpath along a river, a raised river road with a low bank along its LEFT side), ALWAYS in the same direction, which every picture says with the path: in Image NN it runs away straight behind the person to a far vanishing point${
      quarter ? `; in the Image NN_END of a QUARTER it crosses the whole frame, level, under the feet` : ''
    }${
      wide.length > 0 ? `; in the one of ${wide.length > 1 ? 'a HALF or a FULL' : `a ${names}`} it opens straight ahead of the person, who walks away from the camera` : ''
    }. The TWO SIDES OF THE PATH ARE CLEARLY DIFFERENT and run parallel to it: along the RIGHT side of the frame the WIDE OPEN LAND (fields, a valley, the sea, a river) or ONE long even thing (a fence with the harvested field beyond it, a wall of sugarcane)${
      quarter ? ', which ends up as the whole background' : ''
    }, and along the LEFT side something LOW and well away from the person (low dunes, a low wall, a hedge, a ditch, open grassland), never a house front, a high wall or trees, because the camera passes along that side${
      full ? ' (in a FULL turn it passes along BOTH: on both, some metres of flat bare ground)' : ''
    }. Alike on both sides (an avenue of palms) or without sides (a lawn), Google Flow turns the person and not the camera. NEVER inside a ring or an enclosure, whose wall would end up across the legs.`,
    // (the user, 12/25/2026, of a walk with the shoes half hidden by the hem: «se le cruzan los pies al caminar»)
    'THE FEET of whoever walks are seen WHOLE or not at all: clothes that leave BOTH legs in sight from the middle of the calf down (breeches and stockings, a skirt that ends at mid-calf, rolled-up trousers), or a gown that reaches the ground and hides both feet all the way; never the tips of the shoes under a hem, where the feet cross as the person walks.',
    `When nobody can walk in that scene, somebody who STANDS in the same spot of a wide, flat, open ground, with a thing HELD IN THE HANDS, in one gesture of the arms and the back that repeats all the way from one end to the other, about once a second: waves a hat over the head, swings a lit lantern from side to side, sweeps a cane across the land to point it out, beats the drum hung from the neck. NOTHING else fixed in front of the person or around (no grill, anvil, table, post, cart, rail or wall): Google Flow would move the person round it. ONE turn at the most in the whole documentary goes round somebody SEATED, on ONE low thing fixed on the ground (a log, a flat stone, a crate), "lying straight across the frame under the person with both its ends showing" and with nothing loose beside it, doing with both hands a work that repeats stroke after stroke (sharpens a long knife on the stone held in the other hand).${
      wide.length > 0
        ? ` A gesture that points, calls or waves goes toward what is BEHIND THE CAMERA in Image NN (the open fields, a far village, a cart on its way), which comes into view as the camera goes round. When no person suits ${names}, one narrow upright thing (a statue, a column, a stone cross) with something alive around it (a flag, smoke, grass in the wind).`
        : ''
    }`,
    // (what the user saw at once: «se transforma el papel que está escribiendo», 12/24/2026)
    'WHAT THE HANDS HOLD never changes: ONE thing, or none, thick and of a plain shape (a basket, a tied bundle, a staff, a spade, a yoke with its two buckets, a musket on the shoulder), the same one, in the same hand and in the same state in the three lines. NEVER anything thin (a thread, a needle, a cord, reins, a strap), nor paper, cloths, nets or leaves that fold, nor liquids poured.',
    'NOTHING IN THE WAY: no steps, thresholds, doorways, kerbs, furniture, low walls or other people on the path of whoever walks, nor (except what is held in the hands) between the person and the camera all the way round, where there is only bare open ground and clear air; nobody goes through anything.',
    `EVERY LONG THING ON ITS SIDE: whatever is long in the place (the sea, a river, a road, a wall, the edge of a wood, a row of houses), except the path under whoever walks, runs along ONE side of Image NN, better the RIGHT one, and Image NN says it in so many words ("the calm sea ONLY along the RIGHT side of the frame"); it is NEVER told as behind the camera too, nor as what is far away behind the subject.${
      quarter ? `${both ? ' In a QUARTER, what' : ' What'} ran along the RIGHT side runs in Image NN_END straight across behind the subject, from edge to edge.` : ''
    }${
      wide.length > 0
        ? `${both ? ` In ${names}, what` : ' What'} ran along the RIGHT side is in Image NN_END "now ONLY on the LEFT side of the frame", running away in perspective from the left edge toward the horizon, and NEVER straight across behind the subject: that is how it is seen from the side, half way round, and between two pictures with the same view Google Flow has nowhere to go and dissolves one into the other. Straight ahead, beyond the subject, is what was behind the camera, which is ANOTHER thing (the same flat beach going on and on, "only the beach straight ahead").`
        : ''
    }`,
    'EVERYTHING ELSE IS FAR, SMALL AND WHOLE: nothing big or near beside the person, and nothing near cut by an edge of the frame (a boat, a cart, a house, a tree); never two things that can be taken for each other (a fort on a hill and rocks of the same colour). Say what there IS, and count it ("ONE small far barn, the only building"): a list of what there is not makes Google Flow draw it.',
    // (two white sailing boats and a motorboat with its wake, far behind two turns that were already approved: 12/25/2026)
    'WHAT IS FAR AWAY IS OF ITS TIME TOO, down to the horizon: Image NN and Image NN_END say of what and how the boats, the houses, the walls and the fences seen there are made ("two small fishing boats of dark weathered wood with patched brown sails"), or that the place is open and empty ("the open sea, empty all the way to the horizon"). Where nothing is said, Google Flow puts the boats and the houses of today.',
    // (asked by the user, 12/24/2026: «que haya más personas en la escena si es necesario, no tienen que estar solas siempre»)
    `OTHER PEOPLE belong in the scene when the place would have them (a wharf, a camp, a field, a beach where a boat is unloaded): small groups, never a crowd; a lonely traveller is alone. WHO they are is what the narration says of that minute (trade, origin, clothes), never "people" nor "figures". They are FAR from the main person and small in the frame, each one keeping to their own spot with the small movements of their own task, never beside the main person, nor on the circle the camera draws, nor between that person and the camera. They are dressed like the main one, and every line that names them says "in the same period clothes": tiny and far away, Google Flow gives them jackets of today when nothing tells it. ${
      quarter
        ? `${both ? 'In a QUARTER the' : 'The'} ones who end up beyond the subject are the ones far away along the RIGHT side of Image NN; and others may follow the one who walks in ONE single file, COUNTED and always in the same order ("four porters and, closing the file, two soldiers; behind the last one, the empty road"). `
        : ''
    }${wide.length > 0 ? `${both ? 'In HALF and FULL the' : 'The'} ones BEHIND THE CAMERA, who come into view as it goes round, are told with what is behind the camera in Image NN, and in Image NN_END.` : ''}`.trim(),
    wide.length > 0
      ? `BEHIND THE CAMERA${both ? ' (only HALF and FULL)' : ''}: Image NN itself says, just before its closing words, what there is behind the camera and is not seen in it ("behind the camera, not seen in this frame: the same flat beach going on toward low grassy dunes"): another part of the same place, clearly different from what is behind the subject and from what runs along its sides. That is exactly what Image NN_END shows, never the view of Image NN flipped as in a mirror.`
      : '',
    'The subject is NEVER a ship, a vehicle, a building, an animal or anything long.',
    // (the walks of 12/25/2026 came out in a soft light; with a low sun, its side and the shadow's have to change in every picture)
    'THE PLACE AND THE LIGHT decide whether it works. Outdoors and open, flat ground with a drawing of its own (stone slabs, planks, wet sand, packed earth with tufts of grass) and far away ONE landmark behind the subject (good places: a broad wharf, a wide flat hilltop, the top of a beach with the sea along one side, a field of stubble). The light, one of these two: a LOW SUN from one side, at the start or the end of the day, that throws the long shadow of the subject across the ground, or a SOFT EVEN light in which everything is clearly seen (a pale sky before sunrise, a bright haze), with "only a faint soft shadow right under" the subject. NEVER a furnished room, a street, a square or a forum with different buildings, where Google Flow dissolves one picture into the other; NEVER a bare plain of snow, sand or fog, nor a night, where it turns the person instead of the camera.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** How a turn is written. The same words in the first batch and in the following ones. */
function cameraTurnFormat(kinds: readonly CameraTurnKind[]): string {
  const quarter = kinds.includes('QUARTER');
  const wide = kinds.filter((k) => k !== 'QUARTER').join(' and ');
  return `Choose for each one a scene whose narration rests on ONE main subject with free space around it. ${cameraTurnSubjects(kinds)} NEVER on Clip 01, a ★ row, a ◆ row, a [Support: ...] scene, an [Engine: LAB2_VFX] scene, a two-shot clip, the opening slogan desk or the final vista; never a second person near the camera, never a close-up of hands with small objects, never readable text. Name the subject the same way in the three lines, a person always as "one anonymous man" or "one anonymous woman" plus the trade and the clothes (an @Tag, if there is one, only in Image NN and Image NN_END, never in Clip NN). In these scenes the rule that Clip NN never shows what Image NN does not contain does not apply to the VIEW nor to the people far away in it: going around shows another side of the place, and Image NN_END describes it. Google Flow holds a turn only when it has BOTH its first and its last frame, so every turn scene is THREE lines:
  Image NN: (the normal line of this stage, with its colon right after the number, and as long as it needs: the ~25-40 words do not count here) the START of the turn: the subject in the exact centre of the frame, caught in the action (one who walks, straight toward the camera at mid-stride; one who stays in the spot, at ONE END of the gesture), seen exactly from the FRONT, full body with free ground below the feet and free space on both sides, a low sun from the RIGHT of the frame, a little behind the subject, whose long shadow falls to the LEFT over the ground (or the soft even light), no shadow of the camera, of its operator or of anybody who is not in the picture, camera at chest height, 35mm lens; whatever the subject carries goes in the RIGHT hand (on the LEFT side of the frame) or in both, never in the left one alone; every long thing of the place told on its side${wide ? `; and, just before the closing words${quarter ? ` (${wide})` : ''}, what is behind the camera` : ''}.
  Image NN_END [Frames: START_END] [Turn: ${kinds.join(' | ')}]: Create an image in 16-9 horizontal aspect ratio ... fix the name to Final_NN_create_an_image_in_16_9 — the SAME action a moment later (one who walks, at mid-stride with the other foot forward; one who stays in the spot, at the OTHER END of the gesture, the arm that was up now down or the other way round, with the thing in the hands in the same state), NEVER "the same pose", with the same subject, clothes, size in the frame, camera height and lens, seen from where the turn takes the camera: ${kinds
    .map((k) => CAMERA_TURN_END_VIEWS[k])
    .join('; ')}. Say LITERALLY where the sun and the shadow are now (in a soft light, that it is the same one), and describe what is NOW beyond the subject, and only that: ${[
    quarter
      ? 'QUARTER = only the open land that lay along the RIGHT side of Image NN, level from edge to edge; the landmark is out of the frame and what ran along the LEFT side is behind the camera ("beyond him only the open sea, level from edge to edge, his long shadow falling toward the camera")'
      : '',
    wide
      ? `${wide} = what Image NN said is behind the camera, a clearly DIFFERENT view, with the two sides of the place swapped and WITHOUT the landmark of Image NN, which is now behind the camera ("the sea now ONLY on the LEFT side of the frame, its shoreline running away from the left edge toward the horizon; straight ahead beyond him only the same flat beach going on toward low grassy dunes")`
      : '',
  ]
    .filter(Boolean)
    .join('; ')}.
  Clip NN: (the normal line of this stage, always one single shot, with [Model: Veo 3.1 - Lite [Lower Priority]] also when there is a person: it is the exception to the Omni rule) right after "showing" write the shot size and then, LITERALLY and with its degrees, the sentence of its kind: ${kinds
    .map((k) => `${k} = ${CAMERA_TURN_SENTENCES[k]}`)
    .join('; ')}. For one who walks, the word "walking" goes in that action. Clip NN names only the main person, what they do and the ground under them${
    quarter ? `; in a QUARTER, the people far away may go after that sentence and a semicolon ("; far away, small, the porters, in the same period clothes, keep to their own task")` : ''
  }${wide ? `; in ${wide}, neither the people far away nor the landmark, for each part of the turn sees other ones` : ''}.`;
}

/** Historical support shot types (a clip with camera movement only; nothing inside the frame moves). */
export const SUPPORT_SHOT_TYPES = [
  'MAP',
  'SCALE_MODEL',
  'INK_DRAWING',
  'DOCUMENT',
  'MUSEUM_OBJECT',
  'ROUTE_MAP',
  'ARCHITECTURAL_SECTION',
  'PERIOD_ARTWORK',
  'WALL_SHADOWS',
  'REFLECTION',
] as const;
export type SupportShotType = (typeof SUPPORT_SHOT_TYPES)[number];

const SUPPORT_SHOT_DESCRIPTIONS: Record<SupportShotType, string> = {
  MAP: 'an antique map or atlas page of the place being narrated',
  SCALE_MODEL: 'a hand-built architectural, maritime or tactical scale model (diorama) of the building, ship, fleet, harbor, city or battlefield',
  INK_DRAWING: 'a black-and-white ink, charcoal or engraved drawing on paper',
  DOCUMENT:
    'a period letter, decree, ledger or open book on a desk in natural window daylight with no lit candles (or by candle/oil lamp only when the scene explicitly specifies nighttime or a windowless interior)',
  MUSEUM_OBJECT: 'one single period artifact (crown, seal, weapon, coin, tool) isolated on a dark background',
  // The editor animates the route over this map (src/utils/docGraphics.ts), so the map itself carries no route
  ROUTE_MAP:
    'an antique map of the region of a journey with its departure and arrival both inside the frame, coastlines and rivers drawn, plain parchment with no route line, no markers and no lettering (the editor animates the route on top)',
  ARCHITECTURAL_SECTION: 'a hand-drawn cutaway section or construction plan of the building',
  PERIOD_ARTWORK: 'the scene told in an artwork of its own era (tapestry, stained glass, fresco or mosaic)',
  WALL_SHADOWS: 'silhouettes cast by firelight on a stone wall',
  REFLECTION: 'the place seen as a still reflection in water, polished metal or a mirror',
};

export const MAX_SUPPORT_SHOTS_PER_DOC = 5;
export const SUPPORT_SHOT_INTERVAL_SEC = 180;
export const SUPPORT_SHOT_MIN_GAP_FROM_BROLL = 3;

/** One support shot every 3 minutes of documentary, never more than 5. */
export function getSupportShotQuota(totalDocSec: number): number {
  if (!Number.isFinite(totalDocSec) || totalDocSec < SUPPORT_SHOT_INTERVAL_SEC) return 0;
  return Math.min(MAX_SUPPORT_SHOTS_PER_DOC, Math.floor(totalDocSec / SUPPORT_SHOT_INTERVAL_SEC));
}

/** Archival image medium that existed in each period (avoids anachronisms such as a photograph in 1250). */
export const ARCHIVE_MEDIA_BY_ERA: Array<{
  from: number;
  to: number;
  key: string;
  label: string;
  english: string;
}> = [
  {
    from: -100000,
    to: 499,
    key: 'ANCIENT_ART',
    label: 'Relieve, mosaico o pintura mural',
    english: 'a carved stone relief, mosaic, wall painting or painted pottery',
  },
  {
    from: 500,
    to: 1449,
    key: 'MANUSCRIPT_MINIATURE',
    label: 'Miniatura de manuscrito, tapiz o vitral',
    english:
      'a full-page illuminated manuscript miniature in tempera and gold leaf on vellum whose painted scene and decorative border fill the whole page, a woven tapestry or a stained-glass panel',
  },
  {
    from: 1450,
    to: 1599,
    key: 'WOODCUT',
    label: 'Xilografía o dibujo a pluma',
    english: 'a woodcut print with bold carved black lines on aged laid paper with plain unlettered margins, or a pen drawing',
  },
  {
    from: 1600,
    to: 1799,
    key: 'COPPER_ENGRAVING',
    label: 'Grabado en cobre o aguafuerte',
    english: 'a copperplate engraving or etching with fine cross-hatched lines and plain unlettered margins, or an ink-and-wash drawing',
  },
  {
    from: 1800,
    to: 1839,
    key: 'LITHOGRAPH',
    label: 'Litografía o acuarela',
    english: 'a lithograph with soft crayon-like grey tones and plain unlettered margins, or a watercolour',
  },
  {
    from: 1840,
    to: 1859,
    key: 'DAGUERREOTYPE',
    label: 'Daguerrotipo',
    english: 'a daguerreotype on a silvered plate with a mirror-like surface and dark tarnished edges',
  },
  {
    from: 1860,
    to: 1899,
    key: 'ALBUMEN_PHOTO',
    label: 'Fotografía en albúmina (sepia)',
    english: 'a warm sepia albumen print photograph mounted on a plain unlettered card with worn corners',
  },
  {
    from: 1900,
    to: 1949,
    key: 'BW_PHOTO',
    label: 'Fotografía en blanco y negro',
    english: 'a black-and-white press photograph with visible film grain',
  },
  {
    from: 1950,
    to: 100000,
    key: 'LATE_PHOTO',
    label: 'Fotografía tardía',
    english: 'a late black-and-white or faded colour photograph',
  },
];

export function getArchiveMediumForYear(year: number) {
  return ARCHIVE_MEDIA_BY_ERA.find((m) => year >= m.from && year <= m.to) || null;
}

const portalsIn = (scenes: PlannedScene[]) => scenes.filter((s) => s.kind === 'PORTAL').length;
const closeUpsIn = (scenes: PlannedScene[]) => scenes.filter((s) => s.kind === 'CLOSE_UP').length;
const turnKindsIn = (scenes: PlannedScene[]) => CAMERA_TURN_KINDS.filter((k) => scenes.some((s) => s.kind === k));
const specialNamesIn = (scenes: PlannedScene[]) =>
  [turnKindsIn(scenes).length > 0 ? 'CAMERA TURNS' : '', portalsIn(scenes) > 0 ? 'PORTAL SCENES' : '', closeUpsIn(scenes) > 0 ? 'SUPER CLOSE-UPS' : '']
    .filter(Boolean)
    .join(', ')
    .replace(/, (?=[^,]*$)/, ' AND ');
/** «ONE QUARTER TURN, 2 HALF TURNS»: the turns among the scenes of a plan. */
const turnNamesIn = (scenes: PlannedScene[]) =>
  turnKindsIn(scenes)
    .map((k) => {
      const many = scenes.filter((s) => s.kind === k).length;
      return many === 1 ? CAMERA_TURN_NAMES[k] : `${many} ${k} TURNS`;
    })
    .join(', ');

/** The three lines of a portal scene, in the short words of the continuations. */
const PORTAL_LINES =
  'Format (NO Flow "Clip NN:" line): output "Image NNA [Engine: LAB2_VFX] [Portal: TYPE] ... [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] ... fix the name to PlacaA_NN_create_an_image_in_16_9", "Image NNB [Engine: LAB2_VFX] [Portal: TYPE] ... [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] ... fix the name to PlacaB_NN_create_an_image_in_16_9", and "VFX NN (MM:SS - MM:SS) [Engine: LAB2_VFX] [Portal: TYPE] [Duration: Xs]: ...".';
const describePortals = (types: readonly PortalShotType[]) => types.map((t) => `${t} (${PORTAL_SHOT_DESCRIPTIONS[t]})`).join('; ');

/**
 * How a super close-up is written (12/24/2026), the same words in the first batch and in the following ones. The
 * sentences in quotes are the ones of a real clip that came out clean in Flow: with the ending picture drawn from another
 * angle, or with the parts of the thing described in the video, a pistol moved its own parts to get there.
 */
const CLOSE_UP_FORMAT = `For each one choose a row whose narration NAMES one object that matters in the story (a weapon, a tool, an instrument, a key, a coin, a bell, a chain), a DIFFERENT object each time; when no row of its range names one, the row of that range where an object of that moment of the story fits best. The scene shows ONLY that object, whole and by itself, on ONE simple surface that is not a table or a desk (ship's planks, a stone floor, packed earth, dry sand). NEVER people, hands or animals; NEVER a table, papers, books, documents or maps; no readable text, numbers or inscriptions; no water, smoke, flames or anything else that moves by itself. Name the object the same way in the three lines, by its material, its kind and its age ("one single old brass marine sextant from the 18th century"), never by its owner nor by its @Tag (when it has a reference, say in words the object that the reference shows). Never write in the three lines the words powder, needle, syringe, bomb, artillery, crystal, mold, tablet, blood, dead, death, die, naked, wound, execution, torture or murder: they are changed before Google Flow reads them and another thing would appear, so an object that cannot be named without them is not the one to choose. NEVER on Clip 01, a ★ row, a ◆ row, a [Support: ...] scene, an [Engine: LAB2_VFX] scene, a two-shot clip, the one scene in selective colour, the opening slogan desk or the final vista, nor right before or after a portal or a camera turn. Every super close-up is THREE lines, and in their sentences in quotes you only change what is in brackets:
  Image NN: (the normal line of this stage, with its colon right after the number, and as long as its sentence is: the ~25-40 words do not count here) the object WHOLE: "one single [object: material, kind and age] resting on [the surface], seen whole from the front, a little from above, in the exact centre of the frame with free space around it, nothing else in the frame, [the light of the place, such as the low warm light of a window] from the LEFT, 50mm lens, with zero people present".
  Image NN_END [Frames: START_END] [CloseUp: OBJECT]: Create an image in 16-9 horizontal aspect ratio ... fix the name to Final_NN_create_an_image_in_16_9 — ONE small detail of that object, asked for LITERALLY as an enlargement of Image NN: "an exact magnified crop of the first frame centred on [the detail] of the SAME [object]: the same line of sight, the same angle and the same light, every edge running in the same direction as in the first frame, only extremely close, so that this detail fills the whole frame, [the scratches, stains and grain of its material] visible, 100mm macro lens, with zero people present". Never seen from another side, nor with a part of it in another position.
  Clip NN: (the normal line of this stage, always one single shot, with [Model: Veo 3.1 - Lite [Lower Priority]] and no [Motion: ...] tag) right after "showing" write, LITERALLY: "a full shot, one slow and steady push-in, the camera travels straight toward [the detail] of [the object] until that detail fills the whole frame, nothing moves except the camera; every part of the object keeps exactly the position it has in the first frame, like a photograph, with zero people present". Say nothing about how its parts are placed nor about any change of light. Leave out of this clip the two general sentences about motion ("Coherent 3D spatial perspective ... natural physical motion ..." and "Environmental elements ... move naturally ..."): here nothing moves. Its Ambient Foley is only the place around it (creaking timbers, distant wind), never a sound that the object would have to move to make.`;

/**
 * The places of these scenes, one line each. The extension reads these lines when it writes the next batch by itself
 * (stage8ScenesForBatch in chrome-extension/gemini-content.js): a change here goes there too.
 */
function scenePlanClause(scenes: PlannedScene[], left = false): string {
  const clip = (n: number) => String(n).padStart(2, '0');
  return `- THE PLAN OF THE ${specialNamesIn(scenes)}${left ? ', WHAT IS LEFT OF IT' : ''} (MANDATORY: ONE SCENE PER LINE, NONE MISSING AND NONE ADDED): every line below is ONE scene and the range of clips where it goes. Read the narration of the whole range and choose the clip that suits that scene best, never one outside its range, so that these scenes are spread over the documentary and two of them are never in consecutive clips; never a row marked ★ or ◆, a [Support: ...] scene, the opening slogan desk or the final vista:${scenes
    .map(
      (s) =>
        `\n  ${s.kind === 'PORTAL' ? `portal ${s.n} of ${s.of}:` : s.kind === 'CLOSE_UP' ? `close-up ${s.n} of ${s.of}:` : `turn ${s.n} of ${s.of}: ${s.kind},`} between Clip ${clip(s.from)} and Clip ${clip(s.to)}`
    )
    .join('')}`;
}

/** Rules appended to the Stage 8 request. `brollSceneNumbers` are the rows the page already marked as static B-roll. */
export function buildShotDirectionClause(opts: {
  totalDocSec: number;
  expectedTotalClips: number;
  brollSceneNumbers: number[];
  cinemaV2?: boolean;
  /** a V2 documentary that asks for its three camera turns (asksForCameraTurns) */
  cameraTurns?: boolean;
  /** the special scenes of a V2 documentary with its own settings, each with its place (planScenes) */
  plan?: PlannedScene[] | null;
}): string {
  const quota = getSupportShotQuota(opts.totalDocSec);
  const plan = opts.cinemaV2 ? opts.plan : null;
  const portalQuota = plan ? portalsIn(plan) : opts.cinemaV2 ? getPortalShotQuota(opts.totalDocSec) : 0;
  const closeUpQuota = plan ? closeUpsIn(plan) : 0;
  const turnQuota = plan
    ? plan.length - portalQuota - closeUpQuota
    : opts.cinemaV2 && opts.cameraTurns
    ? getCameraTurnQuota(opts.totalDocSec)
    : 0;
  const otherPairs = [turnQuota > 0 ? 'the camera turns' : '', closeUpQuota > 0 ? 'the super close-ups' : ''].filter(Boolean).join(' and ');
  const hasBroll = opts.brollSceneNumbers.length > 0;
  const eraTable = ARCHIVE_MEDIA_BY_ERA.map((m) => {
    const range =
      m.from < 0 ? `before ${m.to + 1}` : m.to > 9000 ? `${m.from} onward` : `${m.from}-${m.to}`;
    return `${range}: ${m.english} [Archive: ${m.key}]`;
  }).join('; ');

  const catalogue = opts.cinemaV2
    ? `
- DYNAMIC CINEMATOGRAPHY CATALOGUE V2 (ADAPT CAMERA ENERGY TO EVERY SCENE — ACTION, MYSTERY, CALM & PORTALS): Open every Clip NN description, right after "showing", with the shot size and the single camera movement, then the subject and its action. Choose SHOT SIZES from: extreme wide shot, wide establishing shot, full ensemble shot, medium shot, cowboy shot, close-up, extreme close-up, insert shot of hands/mechanism at work; ANGLES from: eye-level, low angle, high angle, overhead top-down, ground-level, aerial bird's-eye view, over-the-shoulder, point-of-view of a witness, shot through a doorway, grille, porthole or window, backlit silhouette. Match CAMERA MOVEMENTS to the narration's emotional pulse:
  • CALM / REFLECTIVE scenes ([Motion: CALM]): static locked-off shot, slow dolly-in, slow dolly-out reveal, slow pan, slow tilt, crane up, crane down, aerial bird's-eye drift.
  • ACTION / DANGER / CATASTROPHE scenes ([Motion: ACTION]): fast lateral tracking shot, urgent following shot from behind, aggressive push-in, dynamic handheld pursuit or storm sway, low-angle rushing dolly, descending crane dive into action, motivated swish pan (on an abrupt physical impact or sudden turn). In ACTION scenes, give the environment and subjects vivid, urgent real-world motion (crashing waves, heeling decks, swaying lamps, flying sparks/smoke, rushing crowds/crews bracing) while keeping architectural geometry and anatomy solid.
  • MYSTERY / SUSPENSE / REVELATION scenes ([Motion: MYSTERY]): tense slow push-in toward a hidden clue, parallax glide past foreground silhouettes, bars or doorframes, motivated rack focus (foreground clue snapping to background figure or vice versa), ${turnQuota > 0 ? 'a slow arc of a few degrees past a witness/map/evidence (a real turn around someone is only made as one of the CAMERA TURNS asked for below)' : 'controlled orbital shot around a witness/map/evidence'}, peeking camera through doorway/grille/keyhole, and subtle dolly-zoom / Vertigo effect (sparingly: at most 1–2 times per documentary, reserved for psychological shock or major turning points).
  Add the tag "[Motion: ACTION]" or "[Motion: MYSTERY]" right before "[Duration:" on dynamic action/mystery clips (calm clips need no Motion tag). Never use the same shot size, angle or camera movement in two consecutive scenes, and do not let any single camera movement exceed one quarter of all clips. Never use uncontrolled camera roll.
- OPTIONAL FLOW START→END FRAME PAIRS ([Frames: START_END]): ${otherPairs ? `Besides ${otherPairs} asked for below, for` : 'For'} up to 3–5 demanding Google Flow camera/action moves (WITHOUT passing through mirrors, glass reflections or eyes) where you want exact start-to-end visual continuity without morphing, you may output an extra Nano Banana 3 end-frame line right after Image NN: "Image NN_END [Frames: START_END]: Create an image in 16-9 horizontal aspect ratio ... fix the name to Final_NN_create_an_image_in_16_9", followed by the normal "Clip NN:" prompt bridging from Image NN to Image NN_END.
- OPTICS IN IMAGE NN ONLY (the clip inherits them from its starting image): add exactly ONE short lens phrase, written as the phrase alone and never with its reason. Allowed phrases: "wide-angle lens" (architecture and landscapes), "35mm lens" or "50mm lens" (scenes with people), "85mm portrait lens, shallow depth of field" (one face), "telephoto lens" (crowds and distant ranks), "macro lens" (textures such as ink, cloth, eye iris or metal), "deep focus" (when the setting matters as much as the subject). The words in parentheses are guidance for you and must NOT be copied into the prompt. Never name a camera brand or model.
- ONE OR TWO SHOTS PER CLIP (DECIDE SCENE BY SCENE FROM THE NARRATION): By default a Clip NN is ONE continuous shot. Write a TWO-SHOT clip only when that row's narration clearly holds two distinct beats — it moves to another place, another subject or another moment, or a [pausa] splits the row into two ideas — so that a single shot cannot honestly cover both. Decide it by the scene and the narration, never for variety or to reach a quota. Clip 01, every row marked ★ (Static B-Roll), every ◆ archive row, every historical support shot and every [Engine: LAB2_VFX] portal scene are ALWAYS one shot. Format of a two-shot clip: right after "showing" write "first shot, [shot size + one camera movement + subject + its one action], then a hard cut to a second shot, [a DIFFERENT shot size and camera movement + subject + its one action]", each shot filling about half of the clip. The first shot starts exactly on Image NN; the second shot has no starting image, so describe it fully in words (subject age, anonymous role, period attire, setting) and keep it in the same year and wardrobe. Add the tag "[Shots: 2]" immediately before "[Duration:", and in that clip replace the closing words "single continuous shot, strictly no shot changes" with "exactly two shots joined by one hard cut, each shot one continuous take". One-shot clips keep "single continuous shot, strictly no shot changes" and carry no tag. PACE: in the first minute after Clip 01 and in the scenes that lead into the climax, use a two-shot clip on every row whose narration offers two beats (so the cuts land every 4–5 seconds there); calm and reflective passages keep one shot per clip.
- DESCRIBE WHAT IS THERE, NOT WHAT IS MISSING: inside the scene description prefer positive wording ("an empty stone hall", "a deserted quay at dawn") over lists of exclusions. Keep every mandatory closing phrase and safety phrase of this stage exactly as specified.`
    : `
- CINEMATOGRAPHY CATALOGUE (VARY IT ACROSS THE WHOLE DOCUMENTARY): Open every Clip NN description, right after "showing", with the shot size and the single camera movement, then the subject and its one action. Choose from: SHOT SIZES extreme wide shot, wide establishing shot, full ensemble shot, medium shot, cowboy shot, close-up, extreme close-up, insert shot of hands at work; ANGLES eye-level, low angle, high angle, overhead top-down, ground-level, aerial bird's-eye view, over-the-shoulder, point-of-view of a witness, shot through a doorway, grille or window, backlit silhouette; CAMERA MOVEMENTS slow dolly-in, slow dolly-out reveal, lateral tracking shot, crane up, crane down, slow pan, slow tilt, following shot from behind, slow orbit, handheld immersive, static locked-off shot, parallax past a foreground object. Never use the same shot size, the same angle or the same camera movement in two consecutive scenes, and do not let any single camera movement exceed one quarter of all clips. Use the slow orbit and the dolly-out reveal sparingly (at most once every 15 clips each). Never use a dolly zoom, a camera roll, a whip pan or a rack focus.
- OPTICS IN IMAGE NN ONLY (the clip inherits them from its starting image): add exactly ONE short lens phrase, written as the phrase alone and never with its reason. Allowed phrases: "wide-angle lens" (architecture and landscapes), "35mm lens" or "50mm lens" (scenes with people), "85mm portrait lens, shallow depth of field" (one face), "telephoto lens" (crowds and distant ranks), "macro lens" (textures such as ink, cloth or metal), "deep focus" (when the setting matters as much as the subject). The words in parentheses are guidance for you and must NOT be copied into the prompt. Never name a camera brand or model.
- ONE OR TWO SHOTS PER CLIP (DECIDE SCENE BY SCENE FROM THE NARRATION): By default a Clip NN is ONE continuous shot. Write a TWO-SHOT clip only when that row's narration clearly holds two distinct beats — it moves to another place, another subject or another moment, or a [pausa] splits the row into two ideas — so that a single shot cannot honestly cover both. Decide it by the scene and the narration, never for variety or to reach a quota. Clip 01, every row marked ★ (Static B-Roll) and every historical support shot are ALWAYS one shot. Format of a two-shot clip: right after "showing" write "first shot, [shot size + one camera movement + subject + its one action], then a hard cut to a second shot, [a DIFFERENT shot size and camera movement + subject + its one action]", each shot filling about half of the clip. The first shot starts exactly on Image NN; the second shot has no starting image, so describe it fully in words (subject age, anonymous role, period attire, setting) and keep it in the same year and wardrobe. Add the tag "[Shots: 2]" immediately before "[Duration:", and in that clip replace the closing words "single continuous shot, strictly no shot changes" with "exactly two shots joined by one hard cut, each shot one continuous take". One-shot clips keep "single continuous shot, strictly no shot changes" and carry no tag. PACE: in the first minute after Clip 01 and in the scenes that lead into the climax, use a two-shot clip on every row whose narration offers two beats (so the cuts land every 4–5 seconds there); calm and reflective passages keep one shot per clip.
- DESCRIBE WHAT IS THERE, NOT WHAT IS MISSING: inside the scene description prefer positive wording ("an empty stone hall", "a deserted quay at dawn") over lists of exclusions. Keep every mandatory closing phrase and safety phrase of this stage exactly as specified.`;

  const portalClause =
    portalQuota > 0
      ? `
- SIGNATURE PORTAL / COMPLEX VFX SCENES FOR LAB 2.0 + BLENDER CYCLES (EXACTLY ${portalQuota} IN THIS DOCUMENTARY — ZERO FLOW VIDEO): Choose exactly ${portalQuota} high-impact scene${
          portalQuota === 1 ? '' : 's'
        }${plan ? `, ${portalQuota === 1 ? 'inside its' : 'each one inside its own'} range of THE PLAN below` : ''} (ideal for act transitions, mystery reveals, time jumps, or the climax; NEVER on a ★ Static B-Roll row, ◆ Real Archive row, [Support: ...] row, opening slogan desk, or final panoramic vista) where a complex physical camera passage would deform reflections, glass or faces in Veo/Omni. ${
          portalQuota > PORTAL_SHOT_TYPES.length
            ? 'Use the five portal types before repeating any of them, and never the same type in two portal scenes in a row, from'
            : 'Use a DIFFERENT portal type on each chosen scene from'
        }: ${describePortals(PORTAL_SHOT_TYPES)}. ROUTING RULE: For each chosen portal scene NN, DO NOT output a Google Flow "Clip NN:" prompt! Instead output EXACTLY these 3 lines so Google Flow generates ONLY 2 clean 4K Nano Banana 3 still plates (0 credits) while Lab 2.0 + Blender Cycles renders the physical 3D camera push, refraction/reflection and depth-of-field:
  Image NNA [Engine: LAB2_VFX] [Portal: TYPE] [Time: MM:SS - MM:SS] [Duration: Xs] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio ... (origin plate with the portal surface — rain window, mirror, eye/iris, water horizon, or porthole/keyhole — centered cleanly in frame) ... fix the name to PlacaA_NN_create_an_image_in_16_9
  Image NNB [Engine: LAB2_VFX] [Portal: TYPE] [Time: MM:SS - MM:SS] [Duration: Xs] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio ... (destination plate immediately beyond the portal with matching focal perspective and coherent lighting) ... fix the name to PlacaB_NN_create_an_image_in_16_9
  VFX NN (MM:SS - MM:SS) [Engine: LAB2_VFX] [Portal: TYPE] [Duration: Xs]: <concise English 3D camera, refraction/reflection shader, focus pull, and ambient Foley direction for Lab 2.0 + Blender Cycles bridging PlacaA_NN into PlacaB_NN>.`
      : '';

  const support =
    quota > 0
      ? `
- HISTORICAL SUPPORT SHOTS (EXACTLY ${quota} IN THIS DOCUMENTARY, NEVER MORE): Choose exactly ${quota} scene${
          quota === 1 ? '' : 's'
        } whose narration is best served by a support shot, spread evenly from the beginning to the end of the documentary (roughly one every 3 minutes), each of a DIFFERENT type, never two in consecutive scenes${
          hasBroll
            ? `, and each at least ${SUPPORT_SHOT_MIN_GAP_FROM_BROLL} scenes away from every row marked ★ (Static B-Roll scenes: ${opts.brollSceneNumbers.join(
                ', '
              )})`
            : ''
        }. Never choose Clip 01, the slogan scene or the final scene. Types: ${SUPPORT_SHOT_TYPES.map(
          (t) => `${t} (${SUPPORT_SHOT_DESCRIPTIONS[t]})`
        ).join('; ')}. A support shot is a normal Image NN + Clip NN pair with zero people. Its Clip NN is camera movement ONLY: write "a static, locked-off scene in which nothing inside the frame moves" plus ONE slow camera movement (slow dolly-in, slow pan, slow tilt or slow dolly-out), and use [Model: Veo 3.1 - Lite [Lower Priority]]. In BOTH its Image NN and its Clip NN write the tags "[Support: TYPE] [Era: YYYY]" immediately before "[Duration:" (for Image NN, immediately before "fix the name"), where YYYY is the approximate year narrated in that scene (negative for BC). Every map, drawing, document or artwork in a support shot must be of a medium that already existed in that year, with plain unlettered margins.${
          quota >= 2
            ? ' MANDATORY SCALE MODEL: one of the support shots MUST be SCALE_MODEL (a hand-built architectural, maritime or tactical scale model / diorama of the key building, ship, fleet, harbor, city, structure or site of the story), placed on a scene whose narration introduces or explains that place, vessel or structure.'
            : ''
        } When the story narrates a journey (a voyage, a march, a migration, a trade route), one of the support shots MUST be the ROUTE_MAP of that journey, placed on the scene whose narration tells it. A ROUTE_MAP is the exception to the camera rule: its Clip NN is "a static locked-off shot, the camera does not move at all and the map does not move", because the editor draws the moving route over the map; in its Image NN write the tag "[Route: Place > Place]" immediately before "[Support:", with 2 to 4 real place names of the journey in English, in the order of travel (departure first, arrival last), each one a place that is drawn inside the map.`
      : '';

  const archive = hasBroll
    ? `
- ONE PERIOD ARCHIVAL IMAGE PER DOCUMENTARY (EXACTLY ONE): Choose exactly ONE of the rows marked ★ — the one whose narration suits it best — and design its Static B-Roll plate as an archival image made in the medium that existed in the year narrated IN THAT SCENE (decide by the scene, not by the documentary as a whole): ${eraTable}. Add the tags "[Archive: KEY] [Era: YYYY]" immediately before "[Time:" in that Image NN. Never use a photograph of any kind for a scene narrated before 1840. The archival image is picture only: plain unlettered margins and mount, the image area filled by the scene itself (tested in Nano Banana: when margins are left undescribed it invents captions, dates and lines of script). All the other ★ rows stay regular Static B-Roll plates without an [Archive:] tag. The archival image shows anonymous period figures, places or objects only: never a recognizable portrait of a real historical person made to pass as a genuine surviving picture.`
    : '';

  const selectiveColour = `
- SELECTIVE COLOUR AT THE CLIMAX (EXACTLY ONE SCENE): Choose the ONE scene with the highest dramatic tension (the climax of the story; never Clip 01, a row marked ★, a historical support shot, the slogan scene or the final scene) and design it in monochrome with selective colour: in its Image NN write "black-and-white image with selective colour, only the [one key element: a flame, a seal, a banner, a blade, a document, a garment] keeps its natural colour", and in its Clip NN write "the black-and-white look with only the [same element] in colour is kept for the whole clip". Every other scene keeps full natural colour.`;

  // Mistakes found when reviewing a finished Stage 8 answer by hand (Video 31): every rule below names one of them
  const sceneAccuracy = `
- SCENE ACCURACY CHECKS (REVIEW EVERY SCENE AGAINST THEM BEFORE WRITING IT):
  1. IMAGE NN IS FRAME ONE OF CLIP NN: both describe the same subject, age, wardrobe, props and place. The clip's action starts from the exact pose Image NN shows: never begin Clip NN with a step Image NN already shows finished, and never bring into Clip NN a person, an object or a view that Image NN does not contain.
  2. SMALL GROUPS, NEVER CROWDS: show at most 8 visible people in a scene. When the narration speaks of dozens, hundreds or thousands, show one small representative group of 6 to 8 people and write that exact number.
  3. EVERYONE THE NARRATION NAMES TOGETHER IS IN THE FRAME: when a row speaks of two or more people acting together (brothers, partners, a pair of workers), show all of them, each by anonymous role, age and attire.
  4. REAL AGES AND REAL FIGURES: when an anonymous role stands for a real historical person, give the age that person really had in the year narrated in that scene and keep the same person's age consistent from scene to scene. Every weight, height, count and date written in Image NN or Clip NN equals the one in that row's narration.
  5. AN @LOCATION TAG ONLY WHERE IT IS TRUE: use an @Location tag only when the scene happens in that exact place and at a date when the place already looked as its reference sheet shows it. For another room, another building, or an earlier state of the same building (a part not built yet, a building not demolished yet), write the place in words with no tag and say what is not there yet.
  6. OPENING SLOGAN SCENE AND FINAL SCENE: the scene whose narration holds the LAST words of the channel slogan that closes the opening call to action (even when the slogan began in the scene before) shows an antique historian's desk with parchment scrolls, quill pens and an inkpot, with no people. The story starts in the next scene. The very last scene of the documentary is a sweeping wide panoramic vista, never a close-up.`;

  const turnClause =
    turnQuota > 0
      ? `
- CAMERA TURNS AROUND ONE SUBJECT (MANDATORY, EXACTLY ${turnQuota} SCENES IN THIS DOCUMENTARY: ${plan ? turnNamesIn(plan) : CAMERA_TURN_KINDS.map((k) => CAMERA_TURN_NAMES[k]).join(', ')}): ${
          plan ? `${turnQuota} different scenes, each one inside its own range of THE PLAN below` : 'three different scenes, spread over the documentary'
        }, never two in consecutive scenes. ${cameraTurnFormat(plan ? turnKindsIn(plan) : CAMERA_TURN_KINDS)}`
      : '';
  const closeUpClause =
    closeUpQuota > 0
      ? `
- SUPER CLOSE-UPS OF ONE OBJECT (MANDATORY, EXACTLY ${closeUpQuota} SCENE${closeUpQuota === 1 ? '' : 'S'} IN THIS DOCUMENTARY): ${
          closeUpQuota === 1 ? 'one scene, inside its' : `${closeUpQuota} different scenes, each one inside its own`
        } range of THE PLAN below. ${CLOSE_UP_FORMAT}`
      : '';
  const planClause = plan && plan.length > 0 ? `\n${scenePlanClause(plan)}` : '';

  return `${catalogue}${turnClause}${portalClause}${closeUpClause}${planClause}${support}${archive}${selectiveColour}${sceneAccuracy}`;
}

export interface ShotPlanClipLike {
  clipNumber: number;
  imagePrompt?: string;
  videoPrompt?: string;
  endImagePrompt?: string;
  isStaticBroll?: boolean;
  vfxEngine?: string;
  portalType?: string;
}

export interface ShotPlanSupportTag {
  num: number;
  type: string;
  era: number | null;
}

export interface ShotPlanArchiveTag {
  num: number;
  key: string;
  era: number | null;
}

export interface ShotPlanPortalTag {
  num: number;
  type: string;
}

export interface ShotPlanStoredTags {
  support: ShotPlanSupportTag[];
  archive: ShotPlanArchiveTag[];
  lab2Portals?: ShotPlanPortalTag[];
  hasSelectiveColour?: boolean;
}

export const SHOT_CATALOGUE_OPTICS_REGEX =
  /\b(?:wide-angle lens|35mm lens|50mm lens|85mm portrait lens|telephoto lens|macro lens|deep focus)\b/i;

export const SHOT_CATALOGUE_SELECTIVE_COLOUR_REGEX =
  /black-and-white image with selective colou?r|monochrome with selective colou?r/i;

/**
 * The page's prompt parser rewrites every prompt and drops unknown tags, so the support / archive / era
 * tags are read from Gemini's raw answer, scene by scene, before that happens.
 */
export function extractShotPlanTextByScene(rawText: string): Map<number, string> {
  const byScene = new Map<number, string>();
  const re = /^\s*(?:\*\*)?(?:Image|Imagen|Clip|VFX)\s+0*(\d{1,3})(?:[AB]|_END)?\b/gim;
  const marks: Array<{ num: number; idx: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawText || ''))) marks.push({ num: Number(m[1]), idx: m.index });
  marks.forEach((mk, i) => {
    const chunk = rawText.slice(mk.idx, i + 1 < marks.length ? marks[i + 1].idx : rawText.length);
    byScene.set(mk.num, `${byScene.get(mk.num) || ''} ${chunk}`);
  });
  return byScene;
}

/** Extracts [Support: TYPE] / [Archive: KEY] / [Portal: TYPE] / [Era: YYYY] and selective colour from raw Stage 8 text. */
export function extractShotPlanTags(rawText: string): ShotPlanStoredTags {
  const support: ShotPlanSupportTag[] = [];
  const archive: ShotPlanArchiveTag[] = [];
  const lab2Portals: ShotPlanPortalTag[] = [];
  let hasSelectiveColour = false;
  for (const [num, txt] of extractShotPlanTextByScene(rawText || '')) {
    const eraM = txt.match(/\[Era:\s*(-?\d{1,5})\s*\]/i);
    const era = eraM ? Number(eraM[1]) : null;
    const supM = txt.match(/\[Support:\s*([A-Z_]+)\s*\]/i);
    if (supM) support.push({ num, type: supM[1].toUpperCase(), era });
    const archM = txt.match(/\[Archive:\s*([A-Z_]+)\s*\]/i);
    if (archM) archive.push({ num, key: archM[1].toUpperCase(), era });
    const portalM = txt.match(/\[Portal:\s*([A-Z_]+)\s*\]/i);
    if (portalM || /\[Engine:\s*LAB2_VFX\s*\]/i.test(txt)) {
      lab2Portals.push({ num, type: portalM ? portalM[1].toUpperCase() : 'GLASS_PASS' });
    }
    if (SHOT_CATALOGUE_SELECTIVE_COLOUR_REGEX.test(txt)) hasSelectiveColour = true;
  }
  support.sort((a, b) => a.num - b.num);
  archive.sort((a, b) => a.num - b.num);
  lab2Portals.sort((a, b) => a.num - b.num);
  return {
    support,
    archive,
    ...(lab2Portals.length > 0 ? { lab2Portals } : {}),
    hasSelectiveColour,
  };
}

/** Merges previously stored shot-plan tags with a newly arrived continuation batch covering `coveredClipNums`. */
export function mergeShotPlanTags(
  prev: ShotPlanStoredTags | null | undefined,
  incoming: ShotPlanStoredTags,
  coveredClipNums: Set<number>
): ShotPlanStoredTags {
  const keptSupport = (prev?.support || []).filter((s) => s.num > 0 && !coveredClipNums.has(s.num));
  const keptArchive = (prev?.archive || []).filter((a) => a.num > 0 && !coveredClipNums.has(a.num));
  const keptPortals = (prev?.lab2Portals || []).filter((p) => p.num > 0 && !coveredClipNums.has(p.num));
  const mergedPortals = [...keptPortals, ...(incoming.lab2Portals || [])].sort((a, b) => a.num - b.num);
  return {
    support: [...keptSupport, ...incoming.support].sort((a, b) => a.num - b.num),
    archive: [...keptArchive, ...incoming.archive].sort((a, b) => a.num - b.num),
    ...(mergedPortals.length > 0 ? { lab2Portals: mergedPortals } : {}),
    hasSelectiveColour: Boolean(prev?.hasSelectiveColour || incoming.hasSelectiveColour),
  };
}

/** A portal, a camera turn or a super close-up a documentary already has. */
export interface PlacedScene {
  num: number;
  kind: SpecialSceneKind;
  portalType?: string;
}

/** Which portal types come next: none is repeated until the five have been used, and never two equal ones in a row. */
function nextPortalTypes(portals: number, used: string[]): string {
  const times = PORTAL_SHOT_TYPES.map((t) => used.filter((u) => u === t).length);
  const next = PORTAL_SHOT_TYPES.filter((_, i) => times[i] === Math.min(...times));
  const last = used[used.length - 1];
  return `with types from this list, none of them twice: ${describePortals(next)}${
    portals > next.length ? `; once they are used, the five start again (${PORTAL_SHOT_TYPES.join(', ')})` : ''
  }; and never the same type in two portal scenes in a row${next.some((t) => t === last) ? ` (the last one placed was ${last})` : ''}`;
}

/**
 * What is left of the plan of a documentary with its own settings, for one batch. Its scenes are counted one by one: a
 * portal type or a kind of turn may be in it more than once.
 */
function plannedScenesLeft(opts: {
  plan: PlannedScene[];
  freeClips: number[];
  placedScenes: PlacedScene[];
  nextStartClip: number;
  batchEndClip: number;
  isLastBatch: boolean;
}): string[] {
  const placed = opts.placedScenes.filter((s) => s.num < opts.nextStartClip).sort((a, b) => a.num - b.num);
  const pending = pendingScenes(opts.plan, placed.map((s) => s.kind));
  if (pending.length === 0) {
    return [`- ${specialNamesIn(opts.plan)}: all the ones of this documentary were already placed in earlier clips; do NOT add more.`];
  }
  // the clip right after one of these scenes cannot be another one
  const free = opts.freeClips.filter(
    (n) => n >= opts.nextStartClip && n <= opts.batchEndClip && !placed.some((s) => s.num === n - 1)
  );
  const now = scenesForBatch(pending, free, opts.batchEndClip);
  if (now.length === 0) {
    // (in the last batch: no clip is left to place one in)
    return opts.isLastBatch ? [] : [`- ${specialNamesIn(opts.plan)}: none goes in this batch, the ones left come in later clips; do NOT add any here.`];
  }
  const portals = portalsIn(now);
  const closeUps = closeUpsIn(now);
  const turns = now.length - portals - closeUps;
  const parts: string[] = [];
  if (portals > 0) {
    const used = placed.filter((s) => s.kind === 'PORTAL' && s.portalType).map((s) => String(s.portalType).toUpperCase());
    parts.push(
      `- LAB 2.0 + BLENDER CYCLES PORTAL SCENES STILL PENDING (${portalsIn(pending)} OF ${portalsIn(opts.plan)} LEFT): Already used before Clip ${opts.nextStartClip}: ${
        used.length > 0 ? used.join(', ') : 'none yet'
      }. Place ${portals} more portal scene${portals === 1 ? ' in this batch, inside its' : 's in this batch, each one inside its own'} range of THE PLAN below, ${nextPortalTypes(portals, used)}. ${PORTAL_LINES}`
    );
  }
  if (turns > 0) {
    parts.push(
      `- CAMERA TURNS AROUND ONE SUBJECT STILL PENDING (MANDATORY: ${turnNamesIn(now)}): place ${
        turns === 1 ? 'it inside its range of THE PLAN below' : `these ${turns} scenes, each one inside its own range of THE PLAN below, never two in consecutive scenes`
      }. ${cameraTurnFormat(turnKindsIn(now))}`
    );
  }
  if (closeUps > 0) {
    parts.push(
      `- SUPER CLOSE-UPS OF ONE OBJECT STILL PENDING (MANDATORY, ${closeUpsIn(pending)} OF ${closeUpsIn(opts.plan)} LEFT): place ${
        closeUps === 1 ? 'one in this batch, inside its' : `${closeUps} in this batch, each one inside its own`
      } range of THE PLAN below, of an object that no earlier one shows. ${CLOSE_UP_FORMAT}`
    );
  }
  return [...parts, scenePlanClause(now, true)];
}

/**
 * Compact Stage 8 continuation clause: keeps the full cinematography catalogue, optics, two-shot rule,
 * Lab 2.0 portal quota (when cinemaV2 is enabled), and remaining historical support shots active on batches 2..N.
 */
export function buildShotDirectionContinuationClause(opts: {
  totalDocSec: number;
  expectedTotalClips: number;
  nextStartClip: number;
  batchEndClip: number;
  brollSceneNumbers: number[];
  usedSupportTypes?: string[];
  hasArchiveAlready?: boolean;
  hasSelectiveColourAlready?: boolean;
  cinemaV2?: boolean;
  usedPortalTypes?: string[];
  /** a V2 documentary that asks for its three camera turns (asksForCameraTurns) */
  cameraTurns?: boolean;
  /** kinds of camera turn already placed before `nextStartClip` */
  usedCameraTurns?: string[];
  /** the special scenes of a V2 documentary with its own settings, each with its place (planScenes) */
  plan?: PlannedScene[] | null;
  /** with a plan: the clips that may be one of its scenes, and the ones already there */
  freeClips?: number[];
  placedScenes?: PlacedScene[];
}): string {
  const quota = getSupportShotQuota(opts.totalDocSec);
  const plan = opts.cinemaV2 ? opts.plan : null;
  const portalQuota = opts.cinemaV2 && !plan ? getPortalShotQuota(opts.totalDocSec) : 0;
  const usedUnique = Array.from(
    new Set((opts.usedSupportTypes || []).map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))
  );
  const usedPortalUnique = Array.from(
    new Set((opts.usedPortalTypes || []).map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))
  );
  const remainingSupport = Math.max(0, quota - usedUnique.length);
  const remainingPortals = Math.max(0, portalQuota - usedPortalUnique.length);
  const isLastBatch = opts.batchEndClip >= opts.expectedTotalClips;
  const remainingBroll = opts.brollSceneNumbers.filter(
    (n) => n >= opts.nextStartClip && n <= opts.batchEndClip
  );
  const needsScaleModel = quota >= 2 && !usedUnique.includes('SCALE_MODEL');
  const needsRouteMap = quota >= 1 && !usedUnique.includes('ROUTE_MAP');
  const unusedTypes = SUPPORT_SHOT_TYPES.filter((t) => !usedUnique.includes(t));
  const unusedPortalTypes = PORTAL_SHOT_TYPES.filter((t) => !usedPortalUnique.includes(t));

  const turnsAsked = plan
    ? turnKindsIn(plan).length > 0
    : Boolean(opts.cinemaV2 && opts.cameraTurns) && getCameraTurnQuota(opts.totalDocSec) > 0;
  // the last scene is the final vista: nothing special goes there
  const lastFreeClip = opts.expectedTotalClips - 1;

  const parts: string[] = [
    opts.cinemaV2
      ? `- KEEP THE DYNAMIC CINEMATOGRAPHY CATALOGUE V2 & OPTICS IN THIS BATCH (CLIPS ${opts.nextStartClip}..${opts.batchEndClip}): Open EVERY Clip NN right after "showing" with a shot size and ONE camera movement matched to the narration's energy (CALM, ACTION with "[Motion: ACTION]", or MYSTERY with "[Motion: MYSTERY]" — fast lateral tracking, urgent following, aggressive push-in, storm sway/handheld, rack focus, parallax, ${turnsAsked ? '' : 'orbital, '}or sparing dolly-zoom; never collapse into repetitive locked-off static prompts). Optional "[Frames: START_END]" ("Image NN_END:" -> Final_NN) may be paired on demanding directed Flow moves. In EVERY Image NN include ONE short lens phrase ("wide-angle lens", "35mm lens", "50mm lens", "85mm portrait lens, shallow depth of field", "telephoto lens", "macro lens", or "deep focus"). Keep the ONE OR TWO SHOTS PER CLIP rule (never on ★, ◆, support shots or [Engine: LAB2_VFX] portals).`
      : `- KEEP THE FULL CINEMATOGRAPHY CATALOGUE & OPTICS IN THIS BATCH (CLIPS ${opts.nextStartClip}..${opts.batchEndClip}): Open EVERY Clip NN right after "showing" with a shot size and ONE camera movement (vary shot size, angle, and camera movement across consecutive scenes; never collapse into repetitive locked-off static prompts). In EVERY Image NN include ONE short lens phrase ("wide-angle lens", "35mm lens", "50mm lens", "85mm portrait lens, shallow depth of field", "telephoto lens", "macro lens", or "deep focus"). Keep the ONE OR TWO SHOTS PER CLIP rule (write "[Shots: 2]" + "first shot, ..., then a hard cut to a second shot, ..." when a row's narration holds two distinct beats; never on ★, ◆, or support shots).`,
  ];

  if (portalQuota > 0) {
    if (remainingPortals > 0 && opts.nextStartClip > lastFreeClip) {
      // no scene left to place one in
    } else if (remainingPortals > 0) {
      parts.push(
        `- LAB 2.0 + BLENDER CYCLES PORTAL SCENES STILL PENDING (${remainingPortals} OF ${portalQuota} LEFT): Already used before Clip ${opts.nextStartClip}: ${
          usedPortalUnique.length > 0 ? usedPortalUnique.join(', ') : 'none yet'
        }. Place ${remainingPortals} more distinct portal scene${
          remainingPortals === 1 ? '' : 's'
        } across Clips ${opts.nextStartClip}..${opts.expectedTotalClips - 1} using unused types from: ${unusedPortalTypes
          .map((t) => `${t} (${PORTAL_SHOT_DESCRIPTIONS[t]})`)
          .join('; ')}. ${PORTAL_LINES}${
          isLastBatch
            ? ` THIS IS THE LAST BATCH: place ALL ${remainingPortals} remaining portal scene${
                remainingPortals === 1 ? '' : 's'
              } inside Clips ${opts.nextStartClip}..${opts.batchEndClip - 1}.`
            : ''
        }`
      );
    } else {
      parts.push(
        `- LAB 2.0 PORTAL SCENES: All ${portalQuota} portal scenes (${usedPortalUnique.join(', ')}) were already placed in earlier clips.`
      );
    }
  }

  if (plan && plan.length > 0) {
    parts.push(
      ...plannedScenesLeft({
        plan,
        freeClips: opts.freeClips || [],
        placedScenes: opts.placedScenes || [],
        nextStartClip: opts.nextStartClip,
        batchEndClip: opts.batchEndClip,
        isLastBatch,
      })
    );
  } else if (turnsAsked) {
    const placed = new Set((opts.usedCameraTurns || []).map((t) => String(t || '').trim().toUpperCase()));
    const missing = CAMERA_TURN_KINDS.filter((k) => !placed.has(k));
    // never two in consecutive scenes: only the ones that fit in what is left
    const room = Math.max(0, Math.ceil((lastFreeClip - opts.nextStartClip + 1) / 2));
    const pending = missing.slice(0, room);
    if (missing.length === 0 || pending.length > 0) parts.push(
      pending.length > 0
        ? `- CAMERA TURNS AROUND ONE SUBJECT STILL PENDING (MANDATORY: ${pending.map((k) => CAMERA_TURN_NAMES[k]).join(', ')}): place ${
            pending.length === 1 ? 'it' : `these ${pending.length} scenes, never two in consecutive scenes,`
          } in Clips ${opts.nextStartClip}..${lastFreeClip}${
            isLastBatch ? ' (THIS IS THE LAST BATCH: none may be left out)' : ''
          }. ${cameraTurnFormat(pending)}`
        : '- CAMERA TURNS AROUND ONE SUBJECT: the quarter, the half and the full turn were already placed in earlier clips; do NOT add more.'
    );
  }

  if (quota > 0) {
    if (remainingSupport > 0) {
      parts.push(
        `- HISTORICAL SUPPORT SHOTS STILL PENDING (${remainingSupport} OF ${quota} LEFT): Already used before Clip ${opts.nextStartClip}: ${
          usedUnique.length > 0 ? usedUnique.join(', ') : 'none yet'
        } (NEVER repeat any already-used type). Spread ${remainingSupport} more distinct support shot${
          remainingSupport === 1 ? '' : 's'
        } across Clips ${opts.nextStartClip}..${opts.expectedTotalClips - 1} using unused types from: ${unusedTypes
          .map((t) => `${t} (${SUPPORT_SHOT_DESCRIPTIONS[t]})`)
          .join('; ')}.${
          remainingBroll.length > 0
            ? ` Keep every support shot at least ${SUPPORT_SHOT_MIN_GAP_FROM_BROLL} scenes away from ★/◆ rows (${remainingBroll.join(', ')}).`
            : ''
        } Format: zero people, Clip NN = "a static, locked-off scene in which nothing inside the frame moves" + ONE slow camera move + [Model: Veo 3.1 - Lite [Lower Priority]], and write "[Support: TYPE] [Era: YYYY]" in BOTH Image NN and Clip NN.${
          needsScaleModel
            ? ' MANDATORY PENDING — SCALE_MODEL: no scale model has appeared yet, so one of the remaining support shots MUST be [Support: SCALE_MODEL] [Era: YYYY] (a hand-built architectural, maritime or tactical scale model / diorama of the key building, ship, fleet, harbor, city or battlefield).'
            : ''
        }${
          needsRouteMap
            ? ' If a remaining scene narrates a journey, one remaining support shot MUST be [Support: ROUTE_MAP] with "[Route: Place > Place]" (static locked-off shot, the camera does not move at all and the map does not move).'
            : ''
        }${
          isLastBatch
            ? ` THIS IS THE LAST BATCH: you MUST place ALL ${remainingSupport} remaining support shot${
                remainingSupport === 1 ? '' : 's'
              } inside Clips ${opts.nextStartClip}..${opts.batchEndClip - 1}.`
            : ''
        }`
      );
    } else {
      parts.push(
        `- HISTORICAL SUPPORT SHOTS: All ${quota} support shots (${usedUnique.join(', ')}) were already placed in earlier clips; do NOT add extra [Support: ...] shots.`
      );
    }
  }

  if (opts.brollSceneNumbers.length > 0 && !opts.hasArchiveAlready) {
    parts.push(
      `- ONE PERIOD ARCHIVAL IMAGE STILL PENDING: choose ONE ★ Static B-Roll row in the remaining clips and design it in the authentic period medium for that scene's year with tags "[Archive: KEY] [Era: YYYY]" right before "[Time:" (plain unlettered margins).${
        isLastBatch ? ' THIS IS THE LAST BATCH: place it on one of the remaining ★ rows.' : ''
      }`
    );
  }

  if (!opts.hasSelectiveColourAlready) {
    parts.push(
      `- SELECTIVE COLOUR AT THE CLIMAX STILL PENDING: on the single highest-tension climax scene (never ★, ◆, support shot, or the final scene), use "black-and-white image with selective colour, only the [one key element] keeps its natural colour" in Image NN and keep that look in Clip NN.`
    );
  }

  return `\n${parts.join('\n')}`;
}

/** true when a clip prompt (raw from Gemini or already cleaned by the page) is a two-shot clip. */
export function isTwoShotClipText(text: string | undefined | null): boolean {
  const t = String(text || '');
  return (
    /\[Shots:\s*2\s*\]/i.test(t) ||
    /\bthen\s+a\s+hard\s+cut\s+to\s+a\s+second\s+shot\b/i.test(t) ||
    /\bexactly\s+two\s+shots\s+joined\s+by\s+one\b/i.test(t)
  );
}

/** Counts what Gemini actually delivered and returns one Spanish warning per broken rule. */
export function auditShotPlan(
  clips: ShotPlanClipLike[],
  opts: { totalDocSec: number; rawText?: string; previousTags?: ShotPlanStoredTags | null }
): {
  supportCount: number;
  archiveCount: number;
  quota: number;
  warnings: string[];
  twoShotCount: number;
  twoShotClips: number[];
  hasScaleModel: boolean;
} {
  const rawByScene = extractShotPlanTextByScene(opts.rawText || '');
  const warnings: string[] = [];
  const quota = getSupportShotQuota(opts.totalDocSec);
  const sorted = [...clips].sort((a, b) => a.clipNumber - b.clipNumber);
  const textOf = (c: ShotPlanClipLike) =>
    `${rawByScene.get(c.clipNumber) || ''} ${c.imagePrompt || ''} ${c.videoPrompt || ''}`;
  const eraOf = (txt: string): number | null => {
    const m = txt.match(/\[Era:\s*(-?\d{1,5})\s*\]/i);
    return m ? Number(m[1]) : null;
  };
  const brollNums = sorted.filter((c) => c.isStaticBroll).map((c) => c.clipNumber);
  const prevSupportByNum = new Map<number, ShotPlanSupportTag>(
    (opts.previousTags?.support || []).map((s) => [s.num, s])
  );
  const prevArchiveByNum = new Map<number, ShotPlanArchiveTag>(
    (opts.previousTags?.archive || []).map((a) => [a.num, a])
  );

  const support = sorted
    .map((c) => {
      const txt = textOf(c);
      const m = txt.match(/\[Support:\s*([A-Z_]+)\s*\]/i);
      if (m) return { num: c.clipNumber, type: m[1].toUpperCase(), era: eraOf(txt), clip: c };
      const prev = prevSupportByNum.get(c.clipNumber);
      if (prev) return { num: c.clipNumber, type: prev.type.toUpperCase(), era: prev.era, clip: c };
      return null;
    })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const archive = sorted
    .map((c) => {
      const txt = textOf(c);
      const m = txt.match(/\[Archive:\s*([A-Z_]+)\s*\]/i);
      if (m) return { num: c.clipNumber, key: m[1].toUpperCase(), era: eraOf(txt) };
      const prev = prevArchiveByNum.get(c.clipNumber);
      if (prev) return { num: c.clipNumber, key: prev.key.toUpperCase(), era: prev.era };
      return null;
    })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));

  if (quota > 0 && support.length !== quota) {
    warnings.push(
      `Tomas de apoyo: se pidieron ${quota} y llegaron ${support.length}${
        support.length ? ` (clips ${support.map((s) => s.num).join(', ')})` : ''
      }.`
    );
  }
  const seenTypes = new Map<string, number>();
  for (const s of support) {
    if (seenTypes.has(s.type)) {
      warnings.push(`Toma de apoyo repetida: ${s.type} en los clips ${seenTypes.get(s.type)} y ${s.num}.`);
    } else {
      seenTypes.set(s.type, s.num);
    }
    if (!(SUPPORT_SHOT_TYPES as readonly string[]).includes(s.type)) {
      warnings.push(`Clip ${s.num}: tipo de toma de apoyo desconocido (${s.type}).`);
    }
    const nearBroll = brollNums.find((b) => Math.abs(b - s.num) < SUPPORT_SHOT_MIN_GAP_FROM_BROLL && b !== s.num);
    if (nearBroll !== undefined) {
      warnings.push(`Clip ${s.num}: la toma de apoyo queda demasiado cerca del B-roll del clip ${nearBroll}.`);
    }
    if (s.clip.isStaticBroll) {
      warnings.push(`Clip ${s.num}: la toma de apoyo llegó como B-roll estático en vez de clip.`);
    }
    if (s.era === null) {
      warnings.push(`Clip ${s.num}: la toma de apoyo no indica el año ([Era: ...]).`);
    } else if (s.era < 1840 && /photograph|daguerreotype|albumen/i.test(textOf(s.clip))) {
      warnings.push(`Clip ${s.num}: usa fotografía en una escena de ${s.era} (anacronismo).`);
    }
  }
  const hasScaleModel =
    seenTypes.has('SCALE_MODEL') ||
    sorted.some((c) => /\bscale model\b|\bdiorama\b/i.test(`${c.imagePrompt || ''} ${c.videoPrompt || ''}`));
  if (quota >= 2 && !hasScaleModel) {
    warnings.push('Tomas de apoyo: faltó el clip tipo maqueta (SCALE_MODEL).');
  }
  for (let i = 1; i < support.length; i++) {
    if (support[i].num - support[i - 1].num === 1) {
      warnings.push(`Tomas de apoyo seguidas en los clips ${support[i - 1].num} y ${support[i].num}.`);
    }
  }

  // Detect catalogue drop-off across continuation batches (e.g. Video 35 clips 39..139 missing lens optics)
  const regularWithPrompt = sorted.filter((c) => !c.isStaticBroll && Boolean((c.imagePrompt || '').trim()));
  if (regularWithPrompt.length >= 20) {
    const missingLens = regularWithPrompt.filter((c) => !SHOT_CATALOGUE_OPTICS_REGEX.test(c.imagePrompt || ''));
    if (missingLens.length >= Math.ceil(regularWithPrompt.length * 0.25)) {
      warnings.push(
        `Catálogo de cinematografía: ${missingLens.length} de ${regularWithPrompt.length} clips normales llegaron sin óptica del catálogo (posible pérdida en un lote de continuación).`
      );
    }
  }

  if (brollNums.length > 0 && archive.length !== 1) {
    warnings.push(
      `Imagen de archivo de época: debe haber una sola y llegaron ${archive.length}${
        archive.length ? ` (clips ${archive.map((a) => a.num).join(', ')})` : ''
      }.`
    );
  }
  for (const a of archive) {
    if (a.era === null) {
      warnings.push(`Clip ${a.num}: la imagen de archivo no indica el año ([Era: ...]).`);
      continue;
    }
    const expected = getArchiveMediumForYear(a.era);
    if (expected && expected.key !== a.key) {
      warnings.push(
        `Clip ${a.num}: para el año ${a.era} corresponde "${expected.label}" y llegó ${a.key} (posible anacronismo).`
      );
    }
  }

  // Clips de dos tomas: los decide Gemini por escena; nunca en el Clip 01, en B-roll ni en tomas de apoyo
  const supportNums = new Set(support.map((s) => s.num));
  const twoShotNums = sorted.filter((c) => isTwoShotClipText(textOf(c))).map((c) => c.clipNumber);
  for (const n of twoShotNums) {
    if (n === 1) warnings.push('Clip 1: llegó con dos tomas y debe ser de una sola.');
    else if (brollNums.includes(n)) warnings.push(`Clip ${n}: es B-roll y llegó con dos tomas (debe ser una sola).`);
    else if (supportNums.has(n)) warnings.push(`Clip ${n}: es toma de apoyo y llegó con dos tomas (debe ser una sola).`);
  }

  return {
    supportCount: support.length,
    archiveCount: archive.length,
    quota,
    warnings,
    twoShotCount: twoShotNums.length,
    twoShotClips: twoShotNums,
    hasScaleModel,
  };
}

export interface RouteMapPlan {
  clipNumber: number;
  /** Places of the journey in order of travel, as Gemini wrote them in the [Route: ...] tag. */
  places: string[];
}

/** ROUTE_MAP support shots with their [Route: A > B] tag, read from Gemini's raw Stage 8 answer. */
export function extractRoutePlans(rawText: string): RouteMapPlan[] {
  const out: RouteMapPlan[] = [];
  for (const [num, txt] of extractShotPlanTextByScene(rawText || '')) {
    if (!/\[Support:\s*ROUTE_MAP\s*\]/i.test(txt)) continue;
    const m = txt.match(/\[Route:\s*([^\]]+)\]/i);
    if (!m) continue;
    const places = m[1]
      .split(/\s*(?:>|→|->|–>|\|)\s*/)
      .map((p) => p.replace(/[*_"]/g, '').trim())
      .filter(Boolean)
      .slice(0, 4);
    if (places.length >= 2) out.push({ clipNumber: num, places });
  }
  return out.sort((a, b) => a.clipNumber - b.clipNumber);
}

// ============================================================================
// AUTO-AUDITORÍA COMPLETA DE PROMPTS DE ETAPA 6 (Al llegar todos los prompts)
// Cuenta clips, con/sin personas, B-Rolls, Maqueta (SCALE_MODEL), imágenes de
// Archivo Real y detecta repetición de escenas redundantes + contradicciones.
// ============================================================================

export interface RedundantScenePair {
  clipA: number;
  clipB: number;
  distance: number;
  similarity: number;
  kind: 'near' | 'global';
  previewA: string;
  previewB: string;
}

export interface Stage6AutoAuditClipLike extends ShotPlanClipLike {
  timeRange?: string;
  brollOrigin?: 'ai' | 'archive' | string;
  archiveStatus?: 'pending' | 'found' | 'none' | 'error' | 'rejected' | string;
  archiveSearchTerms?: string[];
  archiveImage?: { title?: string; sourceUrl?: string; imageUrl?: string } | null;
}

export interface Stage6AutoAuditReport {
  totalClips: number;
  authoredClips: number;
  missingClips: number[];
  isComplete: boolean;
  videoClipsCount: number;
  withPeopleCount: number;
  withoutPeopleVideoCount: number;
  brollCount: number;
  brollAiCount: number;
  brollArchiveActiveCount: number;
  lab2VfxCount: number;
  lab2VfxClips: number[];
  startEndFlowClips: number[];
  /** the camera turns that have both pictures, by kind */
  cameraTurnClips: Record<CameraTurnKind, number[]>;
  /** the super close-ups that have both pictures; only in a documentary that has to carry them */
  closeUpClips?: number[];
  totalWithoutPeopleCount: number;
  hasScaleModel: boolean;
  scaleModelClips: number[];
  supportShots: Array<{ num: number; type: string; era: number | null }>;
  supportQuota: number;
  epochArchiveShots: Array<{ num: number; key: string; era: number | null }>;
  twoShotCount: number;
  twoShotClips: number[];
  realArchive: {
    total: number;
    found: number[];
    pending: number[];
    error: number[];
    none: number[];
    rejected: number[];
  };
  redundantPairs: RedundantScenePair[];
  nearRedundantCount: number;
  globalRedundantCount: number;
  emptyWithActorsClips: number[];
  policyRiskClips: Array<{ num: number; terms: string[] }>;
  warnings: string[];
  summaryLine: string;
}

const REDUNDANCY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'across', 'along', 'beside',
  'behind', 'inside', 'outside', 'near', 'through', 'around', 'beneath', 'above', 'below', 'between',
  'toward', 'towards', 'against', 'upon', 'showing', 'depicting', 'displaying', 'holding', 'resting',
  'standing', 'seated', 'sitting', 'looking', 'viewed', 'seen', 'create', 'image', 'horizontal',
  'aspect', 'ratio', 'generate', 'video', 'seconds', 'shot', 'wide', 'angle', 'lens', 'macro', 'deep',
  'focus', 'soft', 'warm', 'pale', 'dim', 'bright', 'dark', 'light', 'lighting', 'daylight', 'sunlight',
  'moonlight', 'candlelight', 'steady', 'natural', 'cinematic', 'documentary', 'realism', 'safe',
  'framing', 'composition', 'resolution', 'sharp', 'modern', 'objects', 'cgi', 'look', 'text', 'spoken',
  'voice', 'human', 'speech', 'music', 'fix', 'name', 'people', 'present', 'zero', 'figures', 'empty',
  'completely', 'still', 'archival', 'plate', 'structured', 'broll', 'only', 'not', 'clip', 'portrayed',
  'anonymous', 'mature', 'adult', 'historical', 'reenactment', 'actors', 'authentic', 'period', 'costume',
  'attire', 'figure', 'clean', 'uncluttered', 'rigid', 'architectural', 'perspective', 'stationary',
  'props', 'clear', 'anatomical', 'separation', 'subjects', 'live', 'readable', 'strictly', 'two', 'one',
  'three', 'four', 'five', 'small', 'large', 'old', 'aged', 'weathered', 'worn', 'faded', 'quiet', 'calm',
  'heavy', 'thick', 'flat', 'open', 'closed', 'wooden', 'wood', 'stone', 'oak', 'linen', 'brass', 'iron',
  'leather', 'paper', 'parchment', 'cream', 'brown', 'black', 'white', 'grey', 'gray', 'blue', 'green',
  'red', 'crimson', 'golden', 'silver', 'table', 'desk', 'room', 'floor', 'wall', 'walls', 'water', 'sea',
  'sky', 'air', 'sunlit', 'candlelit', 'moonlit',
]);

const STAGE6_POLICY_RISK_RE =
  /\b(gallows|noose|hanging\s+(?:man|woman|body|corpse|prisoner|pirate)|bloody|bleeding|gore|corpse|dead\s+bod(?:y|ies)|decapitat(?:ed|ion)|slaughter|massacre|nude|naked|stabbed|shot\s+dead)\b/gi;

const STAGE6_EMPTY_SCENE_RE =
  /\b(zero\s+(?:live\s+|visible\s+(?:close-up\s+)?)?people|no\s+people\s+present|no\s+human\s+figures|strictly\s+empty\s+(?:environment|archival\s+documentary\s+plate)|empty\s+(?:diorama|room|shore|hall|desk|cell|wharf|street|courtroom|court|harbor|harbour|coast|coastline|deck|decks|pier|warehouse|study|vestry|stage))\b/i;

function stripPromptBoilerplateForRedundancy(raw: string): string {
  return String(raw || '')
    .replace(/^(?:Image|Imagen)\s+\d+\s*:\s*/i, '')
    .replace(/^Create\s+an\s+image\s+in\s+(?:16-9\s+horizontal|9-16\s+vertical)\s+aspect\s+ratio\s*/i, '')
    .replace(/structured\s+as\s+a\s+completely\s+still\s+archival\s+documentary\s+B-roll\s+plate\s*/i, '')
    .replace(/,?\s*portrayed\s+by\s+anonymous\s+mature\s+adult[\s\S]*$/i, '')
    .replace(/,?\s*with\s+(?:no|zero)\s+people\s+present[\s\S]*$/i, '')
    .replace(/,?\s*cinematic\s+documentary\s+realism[\s\S]*$/i, '')
    .replace(/\[IMAGE\s+ONLY[^\]]*\]/gi, '')
    .replace(/fix\s+the\s+name\s+to\s+\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detects visually redundant scenes across Stage 6 prompts using IDF-weighted cosine similarity
 * on visual content tokens (after stripping Flow boilerplate):
 * - `near` (distance <= 3 clips): threshold >= 0.50 (adjacent/nearby repetitions notice immediately in editing)
 * - `global` (distance > 3 clips): threshold >= 0.68 (near-identical setups repeated elsewhere in the doc)
 */
export function detectRedundantPromptScenes(
  clips: Array<{ clipNumber: number; imagePrompt?: string }>,
  opts?: { nearThreshold?: number; globalThreshold?: number; nearDistance?: number; maxPairs?: number }
): RedundantScenePair[] {
  const nearThreshold = opts?.nearThreshold ?? 0.50;
  const globalThreshold = opts?.globalThreshold ?? 0.68;
  const nearDistance = opts?.nearDistance ?? 3;
  const maxPairs = opts?.maxPairs ?? 20;

  const docs = [...clips]
    .filter((c) => Number.isFinite(c?.clipNumber) && (c.imagePrompt || '').trim().length >= 25)
    .sort((a, b) => a.clipNumber - b.clipNumber)
    .map((c) => {
      const clean = stripPromptBoilerplateForRedundancy(c.imagePrompt || '');
      const tokens = clean
        .toLowerCase()
        .replace(/[^a-z0-9áéíóúñü\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !REDUNDANCY_STOPWORDS.has(w) && !/^\d+$/.test(w));
      return { n: c.clipNumber, clean, set: new Set(tokens) };
    })
    .filter((d) => d.set.size >= 4);

  if (docs.length < 2) return [];

  const df = new Map<string, number>();
  for (const d of docs) {
    for (const w of d.set) df.set(w, (df.get(w) || 0) + 1);
  }
  const N = docs.length;
  const idfSq = new Map<string, number>();
  for (const [w, count] of df.entries()) {
    const val = Math.log((N + 1) / (count + 1)) + 1;
    idfSq.set(w, val * val);
  }

  const norms = docs.map((d) => {
    let sum = 0;
    for (const w of d.set) sum += idfSq.get(w) || 1;
    return Math.sqrt(sum);
  });

  const pairs: RedundantScenePair[] = [];
  for (let i = 0; i < docs.length; i++) {
    const a = docs[i];
    const normA = norms[i];
    if (!normA) continue;
    for (let j = i + 1; j < docs.length; j++) {
      const b = docs[j];
      const normB = norms[j];
      if (!normB) continue;
      const distance = b.n - a.n;
      let inter = 0;
      for (const w of a.set) {
        if (b.set.has(w)) inter += idfSq.get(w) || 1;
      }
      if (!inter) continue;
      const similarity = inter / (normA * normB);
      if (distance <= nearDistance && similarity >= nearThreshold) {
        pairs.push({
          clipA: a.n,
          clipB: b.n,
          distance,
          similarity: Number(similarity.toFixed(2)),
          kind: 'near',
          previewA: a.clean.slice(0, 110),
          previewB: b.clean.slice(0, 110),
        });
      } else if (distance > nearDistance && similarity >= globalThreshold) {
        pairs.push({
          clipA: a.n,
          clipB: b.n,
          distance,
          similarity: Number(similarity.toFixed(2)),
          kind: 'global',
          previewA: a.clean.slice(0, 110),
          previewB: b.clean.slice(0, 110),
        });
      }
    }
  }

  return pairs
    .sort((x, y) => {
      if (x.kind !== y.kind) return x.kind === 'near' ? -1 : 1;
      return y.similarity - x.similarity;
    })
    .slice(0, maxPairs);
}

/**
 * Full automatic self-audit for Stage 6 prompts (runs automatically when all prompts arrive
 * and live in the Stage 6 UI). Reports total clips, people vs no-people split, B-Rolls,
 * scale model (maqueta), real archive images status, redundant scenes, and prompt contradictions.
 */
export function auditStage6Prompts(
  clips: Stage6AutoAuditClipLike[],
  opts: {
    totalDocSec: number;
    rawText?: string;
    previousTags?: ShotPlanStoredTags | null;
    classifyVideoClipHasPeople?: (clip: Stage6AutoAuditClipLike) => boolean;
    cinemaV2?: boolean;
    /** a V2 documentary that has to have its four compulsory scenes (asksForCameraTurns) */
    cameraTurns?: boolean;
    /** its special scenes (sceneQuotasOf): looked at one by one when they go by the minute */
    sceneQuotas?: SceneQuotas | null;
  }
): Stage6AutoAuditReport {
  const sorted = [...(Array.isArray(clips) ? clips : [])].sort((a, b) => a.clipNumber - b.clipNumber);
  const baseAudit = auditShotPlan(sorted, {
    totalDocSec: opts.totalDocSec,
    rawText: opts.rawText,
    previousTags: opts.previousTags,
  });

  const authored = sorted.filter((c) => Boolean((c.imagePrompt || '').trim() || (c.videoPrompt || '').trim()));
  const missingClips = sorted
    .filter((c) => !((c.imagePrompt || '').trim() || (c.videoPrompt || '').trim()))
    .map((c) => c.clipNumber);
  const isComplete = sorted.length > 0 && missingClips.length === 0;

  let videoClipsCount = 0;
  let withPeopleCount = 0;
  let withoutPeopleVideoCount = 0;
  let brollCount = 0;
  let brollArchiveActiveCount = 0;
  const lab2VfxClips: number[] = [];
  const lab2MissingSecondPlateClips: number[] = [];
  const startEndFlowClips: number[] = [];
  const cameraTurnClips: Record<CameraTurnKind, number[]> = { QUARTER: [], HALF: [], FULL: [] };
  const turnsWithoutEndClips: number[] = [];
  const idleTurnClips: number[] = [];
  const closeUpQuota = opts.sceneQuotas?.byMinutes ? opts.sceneQuotas.closeUps : 0;
  const closeUpClips: number[] = [];
  const closeUpsWithoutEndClips: number[] = [];
  const prevPortalNums = new Set<number>(
    (opts.previousTags?.lab2Portals || []).map((p) => Number(p.num))
  );
  const rawBySceneForKind = extractShotPlanTextByScene(opts.rawText || '');

  const defaultHasPeople = (c: Stage6AutoAuditClipLike) => {
    const txt = `${c.imagePrompt || ''} ${c.videoPrompt || ''}`;
    if (STAGE6_EMPTY_SCENE_RE.test(txt) && !/\b(standing|seated|walking|kneeling|speaking|captives|sailors|soldiers|crowd)\b/i.test(txt)) {
      return false;
    }
    return /\b(portrayed\s+by\s+anonymous|man|woman|people|person|captain|sailor|soldier|crew\s+member|crowd|actors?)\b/i.test(txt);
  };
  const checkPeople = opts.classifyVideoClipHasPeople || defaultHasPeople;

  for (const c of authored) {
    const rawChunk = rawBySceneForKind.get(c.clipNumber) || '';
    const isLab2Vfx = Boolean(
      c.vfxEngine === 'LAB2_BLENDER' ||
        c.portalType ||
        // (counted one by one, a portal written again as an ordinary scene is not one, whatever its old tag says)
        (prevPortalNums.has(c.clipNumber) && !(opts.sceneQuotas?.byMinutes && (c.videoPrompt || '').trim())) ||
        /\[Engine:\s*LAB2_VFX\s*\]|\[Portal:\s*[A-Z_]+\s*\]/i.test(rawChunk) ||
        /\bPlacaA_\d+/i.test(c.imagePrompt || '')
    );
    if (isLab2Vfx) {
      lab2VfxClips.push(c.clipNumber);
      if (!(c.endImagePrompt || '').trim() && !/\bPlacaB_\d+/i.test(rawChunk)) {
        lab2MissingSecondPlateClips.push(c.clipNumber);
      }
      continue;
    }
    const isBroll = Boolean(
      c.isStaticBroll ||
        /\[IMAGE\s+ONLY\s*[—–-]?\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP\]/i.test(c.imagePrompt || '') ||
        (!(c.videoPrompt || '').trim() && Boolean((c.imagePrompt || '').trim()))
    );
    if (isBroll) {
      brollCount++;
      if (c.brollOrigin === 'archive' && c.archiveStatus === 'found') brollArchiveActiveCount++;
    } else {
      videoClipsCount++;
      if ((c.endImagePrompt || '').trim()) startEndFlowClips.push(c.clipNumber);
      const turn = cameraTurnOf(c);
      if (turn) {
        cameraTurnClips[turn].push(c.clipNumber);
        if (turnOfSomebodyIdle(c)) idleTurnClips.push(c.clipNumber);
      } else if (opts.cinemaV2 && opts.cameraTurns && !(c.endImagePrompt || '').trim() && cameraTurnOfText(c.videoPrompt)) turnsWithoutEndClips.push(c.clipNumber);
      if (closeUpQuota > 0) {
        if (isObjectCloseUp(c)) closeUpClips.push(c.clipNumber);
        else if (!(c.endImagePrompt || '').trim() && closeUpOfText(c.videoPrompt)) closeUpsWithoutEndClips.push(c.clipNumber);
      }
      if (checkPeople(c)) withPeopleCount++;
      else withoutPeopleVideoCount++;
    }
  }
  const brollAiCount = Math.max(0, brollCount - brollArchiveActiveCount);
  const lab2VfxCount = lab2VfxClips.length;
  const totalWithoutPeopleCount = withoutPeopleVideoCount + brollCount + lab2VfxCount;

  // Support shots & Maqueta (SCALE_MODEL) exact clip numbers
  const rawByScene = extractShotPlanTextByScene(opts.rawText || '');
  const prevSupportByNum = new Map<number, ShotPlanSupportTag>(
    (opts.previousTags?.support || []).map((s) => [s.num, s])
  );
  const prevArchiveByNum = new Map<number, ShotPlanArchiveTag>(
    (opts.previousTags?.archive || []).map((a) => [a.num, a])
  );
  const eraOf = (txt: string): number | null => {
    const m = txt.match(/\[Era:\s*(-?\d{1,5})\s*\]/i);
    return m ? Number(m[1]) : null;
  };
  const supportShots: Array<{ num: number; type: string; era: number | null }> = [];
  const epochArchiveShots: Array<{ num: number; key: string; era: number | null }> = [];
  const scaleModelSet = new Set<number>();

  for (const c of sorted) {
    const txt = `${rawByScene.get(c.clipNumber) || ''} ${c.imagePrompt || ''} ${c.videoPrompt || ''}`;
    const sm = txt.match(/\[Support:\s*([A-Z_]+)\s*\]/i);
    if (sm) {
      const t = sm[1].toUpperCase();
      supportShots.push({ num: c.clipNumber, type: t, era: eraOf(txt) });
      if (t === 'SCALE_MODEL') scaleModelSet.add(c.clipNumber);
    } else if (prevSupportByNum.has(c.clipNumber)) {
      const prev = prevSupportByNum.get(c.clipNumber)!;
      supportShots.push({ num: prev.num, type: prev.type.toUpperCase(), era: prev.era });
      if (prev.type.toUpperCase() === 'SCALE_MODEL') scaleModelSet.add(c.clipNumber);
    }
    if (/\bscale\s+model\b|\bdiorama\b/i.test(`${c.imagePrompt || ''} ${c.videoPrompt || ''}`)) {
      scaleModelSet.add(c.clipNumber);
    }
    const am = txt.match(/\[Archive:\s*([A-Z_]+)\s*\]/i);
    if (am) {
      epochArchiveShots.push({ num: c.clipNumber, key: am[1].toUpperCase(), era: eraOf(txt) });
    } else if (prevArchiveByNum.has(c.clipNumber)) {
      const prev = prevArchiveByNum.get(c.clipNumber)!;
      epochArchiveShots.push({ num: prev.num, key: prev.key.toUpperCase(), era: prev.era });
    }
  }
  const scaleModelClips = [...scaleModelSet].sort((a, b) => a - b);
  const hasScaleModel = scaleModelClips.length > 0;

  // Real Archive images breakdown
  const realArchive = {
    total: 0,
    found: [] as number[],
    pending: [] as number[],
    error: [] as number[],
    none: [] as number[],
    rejected: [] as number[],
  };
  for (const c of sorted) {
    const isSlot = Boolean(
      c.archiveStatus ||
        c.brollOrigin === 'archive' ||
        c.archiveImage ||
        (Array.isArray(c.archiveSearchTerms) && c.archiveSearchTerms.length > 0)
    );
    if (!isSlot) continue;
    realArchive.total++;
    const st = String(c.archiveStatus || (c.brollOrigin === 'archive' ? 'found' : 'pending'));
    if (st === 'found') realArchive.found.push(c.clipNumber);
    else if (st === 'pending') realArchive.pending.push(c.clipNumber);
    else if (st === 'error') realArchive.error.push(c.clipNumber);
    else if (st === 'none') realArchive.none.push(c.clipNumber);
    else if (st === 'rejected') realArchive.rejected.push(c.clipNumber);
    else realArchive.pending.push(c.clipNumber);
  }

  // Redundant scenes check
  const redundantPairs = detectRedundantPromptScenes(
    // (every super close-up shows its object in the same words: only the object and where it is are compared)
    closeUpClips.length > 1
      ? authored.map((c) => (closeUpClips.includes(c.clipNumber) ? { ...c, imagePrompt: (c.imagePrompt || '').split(/,?\s*seen whole\b/i)[0] } : c))
      : authored
  );
  const nearRedundantCount = redundantPairs.filter((p) => p.kind === 'near').length;
  const globalRedundantCount = redundantPairs.filter((p) => p.kind === 'global').length;

  // Prompt contradictions & Flow safety terms
  const emptyWithActorsClips: number[] = [];
  const policyRiskClips: Array<{ num: number; terms: string[] }> = [];
  for (const c of authored) {
    const ip = c.imagePrompt || '';
    const vp = c.videoPrompt || '';
    if (/portrayed\s+by\s+anonymous\s+mature\s+adult/i.test(ip) && STAGE6_EMPTY_SCENE_RE.test(`${ip} ${vp}`)) {
      emptyWithActorsClips.push(c.clipNumber);
    }
    const pm = `${ip} ${vp}`.match(STAGE6_POLICY_RISK_RE);
    if (pm && pm.length > 0) {
      policyRiskClips.push({
        num: c.clipNumber,
        terms: [...new Set(pm.map((x) => x.toLowerCase()))],
      });
    }
  }

  const warnings: string[] = [...baseAudit.warnings];
  if (missingClips.length > 0) {
    warnings.push(
      `Faltan ${missingClips.length} clip${missingClips.length === 1 ? '' : 's'} por generar (${missingClips
        .slice(0, 8)
        .join(', ')}${missingClips.length > 8 ? '…' : ''}).`
    );
  }
  if (realArchive.error.length > 0) {
    warnings.push(
      `Archivo real: ${realArchive.error.length} búsqueda${realArchive.error.length === 1 ? '' : 's'} falló (clips ${realArchive.error.join(', ')}).`
    );
  }
  if (realArchive.pending.length > 0) {
    warnings.push(
      `Archivo real: ${realArchive.pending.length} búsqueda${realArchive.pending.length === 1 ? '' : 's'} pendiente${realArchive.pending.length === 1 ? '' : 's'} (clips ${realArchive.pending.join(', ')}).`
    );
  }
  if (redundantPairs.length > 0) {
    const topStr = redundantPairs
      .slice(0, 4)
      .map((p) => `${p.clipA}↔${p.clipB} (${Math.round(p.similarity * 100)}%)`)
      .join(', ');
    warnings.push(
      `Escenas redundantes: ${redundantPairs.length} par${redundantPairs.length === 1 ? '' : 'es'} muy similar${redundantPairs.length === 1 ? '' : 'es'} (${topStr}${redundantPairs.length > 4 ? '…' : ''}).`
    );
  }
  if (emptyWithActorsClips.length > 0) {
    warnings.push(
      `Contradicción de actores en ${emptyWithActorsClips.length} escena${emptyWithActorsClips.length === 1 ? '' : 's'} vacía${emptyWithActorsClips.length === 1 ? '' : 's'} (clips ${emptyWithActorsClips.slice(0, 6).join(', ')}${emptyWithActorsClips.length > 6 ? '…' : ''}).`
    );
  }
  if (policyRiskClips.length > 0) {
    warnings.push(
      `Palabras sensibles en Flow: ${policyRiskClips
        .slice(0, 5)
        .map((r) => `Clip ${r.num} (${r.terms.join('/')})`)
        .join(', ')}.`
    );
  }
  if (lab2MissingSecondPlateClips.length > 0) {
    warnings.push(
      `Portales Lab 2.0 sin Placa B (segunda imagen Nano Banana 3): clips ${lab2MissingSecondPlateClips.join(', ')}.`
    );
  }

  if (turnsWithoutEndClips.length > 0) {
    warnings.push(
      `Giros de cámara sin su imagen final («Image NN_END»): clips ${turnsWithoutEndClips.join(', ')}. Con una sola imagen Flow no gira, y «Flow (automático)» no los hace hasta que la tengan.`
    );
  }
  if (idleTurnClips.length > 0) {
    warnings.push(
      `Giros de cámara alrededor de alguien que no hace nada (se escribieron con la receta anterior): clips ${idleTurnClips.join(', ')}. Saldría como una estatua, y «Flow (automático)» no los hace: pídele a Gemini, en el chat de este documental, que los vuelva a escribir con una acción que no pare (remar, coser, caminar).`
    );
  }
  if (closeUpsWithoutEndClips.length > 0) {
    warnings.push(
      `Super acercamientos sin su imagen final («Image NN_END»): clips ${closeUpsWithoutEndClips.join(', ')}. Con una sola imagen la cámara no sabe a qué detalle del objeto llegar, y no cuentan hasta que la tengan.`
    );
  }
  // At least one portal, one quarter turn, one half turn and one full turn in every V2 documentary (asked by the user,
  // 12/24/2026), and all the ones of its quota when it has its own settings. Looked at only when every prompt is there.
  const byMinutes = opts.sceneQuotas?.byMinutes ? opts.sceneQuotas : null;
  const turnQuota = byMinutes ? byMinutes.turns : opts.cinemaV2 && opts.cameraTurns ? getCameraTurnQuota(opts.totalDocSec) : 0;
  const turnShare = turnsByKind(turnQuota);
  const missingTurns = CAMERA_TURN_KINDS.filter((k) => cameraTurnClips[k].length === 0);
  if (isComplete && (byMinutes || turnQuota > 0)) {
    const lacking = (have: number, asked: number, one: string, many: string) =>
      have < asked ? [`${asked - have} ${asked - have === 1 ? one : many} (hay ${have} de ${asked})`] : [];
    const missingScenes = byMinutes
      ? [
          ...lacking(lab2VfxCount, byMinutes.portals, 'escena portal', 'escenas portal'),
          ...CAMERA_TURN_KINDS.flatMap((k) => lacking(cameraTurnClips[k].length, turnShare[k], CAMERA_TURN_LABELS[k], CAMERA_TURN_LABELS_PLURAL[k])),
          ...lacking(closeUpClips.length, closeUpQuota, 'super acercamiento a un objeto', 'super acercamientos a objetos'),
        ]
      : [...(lab2VfxCount === 0 ? ['una escena portal'] : []), ...missingTurns.map((k) => `${k === 'QUARTER' ? 'un' : 'una'} ${CAMERA_TURN_LABELS[k]}`)];
    if (missingScenes.length > 0) {
      warnings.push(
        `Escenas obligatorias que faltan: ${missingScenes.join(', ')}. Si aún no has producido clips, vuelve a pulsar «Generar Prompts»; si ya los hay, pídele a Gemini, en el chat de este documental, que convierta en ellas otras tantas escenas normales, mejor las que aún no tienen video. En un giro${closeUpQuota > 0 ? ' o un super acercamiento' : ''} que salga de una escena que ya lo tenía, pulsa después «🖼️ Rehacer imagen y video» (en la lista de la producción, con «Ver todos los clips»).`
      );
    }
  }

  const maquetaLabel = hasScaleModel ? `Maqueta ✅ (Clip ${scaleModelClips.join(', ')})` : 'Maqueta ❌';
  const archiveLabel =
    realArchive.total > 0
      ? `Archivo ${realArchive.found.length}/${realArchive.total} (⏳${realArchive.pending.length} ❌${realArchive.error.length})`
      : 'Archivo 0';
  const redLabel =
    redundantPairs.length === 0 ? '0 redundantes ✅' : `${redundantPairs.length} redundante${redundantPairs.length === 1 ? '' : 's'} ⚠️`;
  const turnsLabel =
    turnQuota <= 0
      ? ''
      : byMinutes
      ? ` · 🎥 giros: ${CAMERA_TURN_KINDS.map((k) => `${cameraTurnClips[k].length}/${turnShare[k]} ${CAMERA_TURN_LABELS_PLURAL[k]}`).join(', ')}`
      : ` · 🎥 giros ${CAMERA_TURN_KINDS.map((k) => `${k === 'QUARTER' ? '¼' : k === 'HALF' ? '½' : '1'}${cameraTurnClips[k].length > 0 ? '✅' : '❌'}`).join(' ')}`;
  const closeUpsLabel = closeUpQuota > 0 ? ` · 🔎 super acercamientos: ${closeUpClips.length}/${closeUpQuota}` : '';
  const lab2Label =
    (byMinutes ? ` · 🌀 portales: ${lab2VfxCount}/${byMinutes.portals}` : lab2VfxCount > 0 || opts.cinemaV2 ? ` · 🌀${lab2VfxCount} Lab2 VFX` : '') +
    turnsLabel +
    closeUpsLabel;
  const summaryLine = `${warnings.length > 0 ? '⚠️' : '✅'} Auditoría Etapa 6: ${authored.length}/${sorted.length} clips (⚡${withPeopleCount} personas · 🟢${withoutPeopleVideoCount} sin personas · 🖼️${brollCount} B-Roll${lab2Label}) · ${maquetaLabel} · ${archiveLabel} · ${redLabel}`;

  return {
    totalClips: sorted.length,
    authoredClips: authored.length,
    missingClips,
    isComplete,
    videoClipsCount,
    withPeopleCount,
    withoutPeopleVideoCount,
    brollCount,
    brollAiCount,
    brollArchiveActiveCount,
    lab2VfxCount,
    lab2VfxClips,
    startEndFlowClips,
    cameraTurnClips,
    ...(closeUpQuota > 0 ? { closeUpClips } : {}),
    totalWithoutPeopleCount,
    hasScaleModel,
    scaleModelClips,
    supportShots,
    supportQuota: baseAudit.quota,
    epochArchiveShots,
    twoShotCount: baseAudit.twoShotCount,
    twoShotClips: baseAudit.twoShotClips,
    realArchive,
    redundantPairs,
    nearRedundantCount,
    globalRedundantCount,
    emptyWithActorsClips,
    policyRiskClips,
    warnings,
    summaryLine,
  };
}
