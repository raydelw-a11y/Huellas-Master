// Cinematography catalogue, historical support shots and era-appropriate archival media for the
// Stage 8 clip prompts. The page fixes the quotas and checks them afterwards; Gemini decides which
// scene gets each resource, because only Gemini reads the narration.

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
  DOCUMENT: 'a period letter, decree, ledger or open book on a desk by candlelight',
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

/** Rules appended to the Stage 8 request. `brollSceneNumbers` are the rows the page already marked as static B-roll. */
export function buildShotDirectionClause(opts: {
  totalDocSec: number;
  expectedTotalClips: number;
  brollSceneNumbers: number[];
}): string {
  const quota = getSupportShotQuota(opts.totalDocSec);
  const hasBroll = opts.brollSceneNumbers.length > 0;
  const eraTable = ARCHIVE_MEDIA_BY_ERA.map((m) => {
    const range =
      m.from < 0 ? `before ${m.to + 1}` : m.to > 9000 ? `${m.from} onward` : `${m.from}-${m.to}`;
    return `${range}: ${m.english} [Archive: ${m.key}]`;
  }).join('; ');

  const catalogue = `
- CINEMATOGRAPHY CATALOGUE (VARY IT ACROSS THE WHOLE DOCUMENTARY): Open every Clip NN description, right after "showing", with the shot size and the single camera movement, then the subject and its one action. Choose from: SHOT SIZES extreme wide shot, wide establishing shot, full ensemble shot, medium shot, cowboy shot, close-up, extreme close-up, insert shot of hands at work; ANGLES eye-level, low angle, high angle, overhead top-down, ground-level, aerial bird's-eye view, over-the-shoulder, point-of-view of a witness, shot through a doorway, grille or window, backlit silhouette; CAMERA MOVEMENTS slow dolly-in, slow dolly-out reveal, lateral tracking shot, crane up, crane down, slow pan, slow tilt, following shot from behind, slow orbit, handheld immersive, static locked-off tripod shot, parallax past a foreground object. Never use the same shot size, the same angle or the same camera movement in two consecutive scenes, and do not let any single camera movement exceed one quarter of all clips. Use the slow orbit and the dolly-out reveal sparingly (at most once every 15 clips each). Never use a dolly zoom, a camera roll, a whip pan or a rack focus.
- OPTICS IN IMAGE NN ONLY (the clip inherits them from its starting image): add exactly ONE short lens phrase, written as the phrase alone and never with its reason. Allowed phrases: "wide-angle lens" (architecture and landscapes), "35mm lens" or "50mm lens" (scenes with people), "85mm portrait lens, shallow depth of field" (one face), "telephoto lens" (crowds and distant ranks), "macro lens" (textures such as ink, cloth or metal), "deep focus" (when the setting matters as much as the subject). The words in parentheses are guidance for you and must NOT be copied into the prompt. Never name a camera brand or model.
- ONE OR TWO SHOTS PER CLIP (DECIDE SCENE BY SCENE FROM THE NARRATION): By default a Clip NN is ONE continuous shot. Write a TWO-SHOT clip only when that row's narration clearly holds two distinct beats — it moves to another place, another subject or another moment, or a [pausa] splits the row into two ideas — so that a single shot cannot honestly cover both. Decide it by the scene and the narration, never for variety or to reach a quota. Clip 01, every row marked ★ (Static B-Roll) and every historical support shot are ALWAYS one shot. Format of a two-shot clip: right after "showing" write "first shot, [shot size + one camera movement + subject + its one action], then a hard cut to a second shot, [a DIFFERENT shot size and camera movement + subject + its one action]", each shot filling about half of the clip. The first shot starts exactly on Image NN; the second shot has no starting image, so describe it fully in words (subject age, anonymous role, period attire, setting) and keep it in the same year and wardrobe. Add the tag "[Shots: 2]" immediately before "[Duration:", and in that clip replace the closing words "single continuous shot, strictly no shot changes" with "exactly two shots joined by one hard cut, each shot one continuous take". One-shot clips keep "single continuous shot, strictly no shot changes" and carry no tag. PACE: in the first minute after Clip 01 and in the scenes that lead into the climax, use a two-shot clip on every row whose narration offers two beats (so the cuts land every 4–5 seconds there); calm and reflective passages keep one shot per clip.
- DESCRIBE WHAT IS THERE, NOT WHAT IS MISSING: inside the scene description prefer positive wording ("an empty stone hall", "a deserted quay at dawn") over lists of exclusions. Keep every mandatory closing phrase and safety phrase of this stage exactly as specified.`;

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
        } When the story narrates a journey (a voyage, a march, a migration, a trade route), one of the support shots MUST be the ROUTE_MAP of that journey, placed on the scene whose narration tells it. A ROUTE_MAP is the exception to the camera rule: its Clip NN is "a static locked-off tripod shot, the camera does not move at all and the map does not move", because the editor draws the moving route over the map; in its Image NN write the tag "[Route: Place > Place]" immediately before "[Support:", with 2 to 4 real place names of the journey in English, in the order of travel (departure first, arrival last), each one a place that is drawn inside the map.`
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

  return `${catalogue}${support}${archive}${selectiveColour}${sceneAccuracy}`;
}

export interface ShotPlanClipLike {
  clipNumber: number;
  imagePrompt?: string;
  videoPrompt?: string;
  isStaticBroll?: boolean;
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

export interface ShotPlanStoredTags {
  support: ShotPlanSupportTag[];
  archive: ShotPlanArchiveTag[];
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
  const re = /^\s*(?:\*\*)?(?:Image|Clip)\s+0*(\d{1,3})\b/gim;
  const marks: Array<{ num: number; idx: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawText || ''))) marks.push({ num: Number(m[1]), idx: m.index });
  marks.forEach((mk, i) => {
    const chunk = rawText.slice(mk.idx, i + 1 < marks.length ? marks[i + 1].idx : rawText.length);
    byScene.set(mk.num, `${byScene.get(mk.num) || ''} ${chunk}`);
  });
  return byScene;
}

/** Extracts [Support: TYPE] / [Archive: KEY] / [Era: YYYY] and selective colour from raw Stage 8 text. */
export function extractShotPlanTags(rawText: string): ShotPlanStoredTags {
  const support: ShotPlanSupportTag[] = [];
  const archive: ShotPlanArchiveTag[] = [];
  let hasSelectiveColour = false;
  for (const [num, txt] of extractShotPlanTextByScene(rawText || '')) {
    const eraM = txt.match(/\[Era:\s*(-?\d{1,5})\s*\]/i);
    const era = eraM ? Number(eraM[1]) : null;
    const supM = txt.match(/\[Support:\s*([A-Z_]+)\s*\]/i);
    if (supM) support.push({ num, type: supM[1].toUpperCase(), era });
    const archM = txt.match(/\[Archive:\s*([A-Z_]+)\s*\]/i);
    if (archM) archive.push({ num, key: archM[1].toUpperCase(), era });
    if (SHOT_CATALOGUE_SELECTIVE_COLOUR_REGEX.test(txt)) hasSelectiveColour = true;
  }
  support.sort((a, b) => a.num - b.num);
  archive.sort((a, b) => a.num - b.num);
  return { support, archive, hasSelectiveColour };
}

/** Merges previously stored shot-plan tags with a newly arrived continuation batch covering `coveredClipNums`. */
export function mergeShotPlanTags(
  prev: ShotPlanStoredTags | null | undefined,
  incoming: ShotPlanStoredTags,
  coveredClipNums: Set<number>
): ShotPlanStoredTags {
  const keptSupport = (prev?.support || []).filter((s) => s.num > 0 && !coveredClipNums.has(s.num));
  const keptArchive = (prev?.archive || []).filter((a) => a.num > 0 && !coveredClipNums.has(a.num));
  return {
    support: [...keptSupport, ...incoming.support].sort((a, b) => a.num - b.num),
    archive: [...keptArchive, ...incoming.archive].sort((a, b) => a.num - b.num),
    hasSelectiveColour: Boolean(prev?.hasSelectiveColour || incoming.hasSelectiveColour),
  };
}

/**
 * Compact Stage 8 continuation clause: keeps the full cinematography catalogue, optics, two-shot rule,
 * and remaining historical support shots (including mandatory SCALE_MODEL) active on batches 2..N.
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
}): string {
  const quota = getSupportShotQuota(opts.totalDocSec);
  const usedUnique = Array.from(
    new Set((opts.usedSupportTypes || []).map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))
  );
  const remainingSupport = Math.max(0, quota - usedUnique.length);
  const isLastBatch = opts.batchEndClip >= opts.expectedTotalClips;
  const remainingBroll = opts.brollSceneNumbers.filter(
    (n) => n >= opts.nextStartClip && n <= opts.batchEndClip
  );
  const needsScaleModel = quota >= 2 && !usedUnique.includes('SCALE_MODEL');
  const needsRouteMap = quota >= 1 && !usedUnique.includes('ROUTE_MAP');
  const unusedTypes = SUPPORT_SHOT_TYPES.filter((t) => !usedUnique.includes(t));

  const parts: string[] = [
    `- KEEP THE FULL CINEMATOGRAPHY CATALOGUE & OPTICS IN THIS BATCH (CLIPS ${opts.nextStartClip}..${opts.batchEndClip}): Open EVERY Clip NN right after "showing" with a shot size and ONE camera movement (vary shot size, angle, and camera movement across consecutive scenes; never collapse into repetitive locked-off static prompts). In EVERY Image NN include ONE short lens phrase ("wide-angle lens", "35mm lens", "50mm lens", "85mm portrait lens, shallow depth of field", "telephoto lens", "macro lens", or "deep focus"). Keep the ONE OR TWO SHOTS PER CLIP rule (write "[Shots: 2]" + "first shot, ..., then a hard cut to a second shot, ..." when a row's narration holds two distinct beats; never on ★, ◆, or support shots).`,
  ];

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
            ? ' If a remaining scene narrates a journey, one remaining support shot MUST be [Support: ROUTE_MAP] with "[Route: Place > Place]" (static locked-off tripod shot, the camera does not move at all and the map does not move).'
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
