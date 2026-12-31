import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SimilarSceneClipInput {
  clipNumber: number;
  imagePrompt?: string;
  videoPrompt?: string;
  title?: string;
}

export type SimilarSceneAxis = 'sujeto' | 'lugar' | 'encuadre';

export interface SimilarScenePairWarning {
  clipNumber: number;
  neighborClipNumber: number;
  distance: number;
  axes: SimilarSceneAxis[];
  sharedSubjects: string[];
  sharedSettings: string[];
  framingA: string;
  framingB: string;
  score: number;
  message: string;
  suggestion: string;
}

export interface SimilarScenesCheckResult {
  enabled: boolean;
  windowSize: number;
  warnings: SimilarScenePairWarning[];
}

export const SIMILAR_SCENES_DEFAULT_WINDOW = 5;

export function similarScenesKillSwitchPath(): string {
  return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'aviso-escenas-parecidas-apagado');
}

export function isSimilarScenesCheckEnabled(killSwitchPath = similarScenesKillSwitchPath()): boolean {
  try {
    return !fs.existsSync(killSwitchPath);
  } catch {
    return true;
  }
}

const BOILERPLATE_PATTERNS: RegExp[] = [
  /\b(?:image|clip)\s+\d+\s*:/gi,
  /\bcreate\s+an?\s+(?:photorealistic\s+)?image\s+in\s+16[-:x]9\s+(?:horizontal|widescreen|landscape)(?:\s+landscape)?\s+(?:aspect\s+ratio|format)\b/gi,
  /\bgenerate\s+a\s+video\s+in\s+16[-:x]9\s+(?:horizontal|widescreen|landscape)\s+(?:aspect\s+ratio|format)\s+across\s+\d+\s+seconds\b/gi,
  /\bstructured\s+as\s+a\s+completely\s+still\s+archival\s+documentary\s+b-?roll\s+plate\b/gi,
  /\bcinematic\s+documentary\s+realism\b/gi,
  /\bsafe\s+framing\s+composition\b/gi,
  /\b8k\s+resolution\b/gi,
  /\bsharp\s+focus\b/gi,
  /\bno\s+modern\s+objects\b/gi,
  /\bno\s+cgi\s+look\b/gi,
  /\bno\s+text\b/gi,
  /\bno\s+spoken\s+voice\b/gi,
  /\bno\s+human\s+speech\b/gi,
  /\bno\s+music\b/gi,
  /\bwith\s+(?:zero|no)\s+people\s+present(?:\s+and\s+(?:zero|no)\s+human\s+figures)?\b/gi,
  /\ball\s+background\s+furniture,\s+architectural\s+fixtures,\s+and\s+tabletop\s+props\s+remain\s+100%\s+gravity-locked\s+and\s+stationary\b/gi,
  /\bfixed\s+subject\s+count\s+(?:from\s+0s\s+to\s+8s|within\s+each\s+shot)\b/gi,
  /\bsingle\s+continuous\s+shot,\s+strictly\s+no\s+shot\s+changes\b/gi,
  /\b\[IMAGE\s+ONLY[^\]]*\]/gi,
  /\bfix\s+the\s+name\s+to\s+\S+/gi,
  /\bzero\s+candles,\s+zero\s+lamps(?:,\s+zero\s+modern\s+antennas[^.,;]*)?/gi,
  /\bwith\s+subtle\s+ambient\s+foley\s+of\b[^.]*\./gi,
];

export function stripPromptBoilerplate(raw: string): string {
  let s = String(raw || '');
  for (const re of BOILERPLATE_PATTERNS) {
    s = s.replace(re, ' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

interface AxisExtraction {
  cleanText: string;
  subjects: Set<string>;
  settings: Set<string>;
  framing: 'insert_hand' | 'macro_close' | 'medium' | 'wide_establishing' | 'aerial' | 'unknown';
  environment: 'interior' | 'exterior' | 'mixed' | 'unknown';
  shipZone: 'open_deck' | 'hold' | 'cabin' | 'none';
  isEmptyStillLife: boolean;
  isModelDiorama: boolean;
  contentTokens: Set<string>;
}

const SUBJECT_RULES: Array<[string, RegExp]> = [
  [
    'books_papers',
    /\b(?:books?|volumes?|manuscripts?|pamphlets?|folios?|rag[- ]?papers?|rag\s+sheets?|news\s+sheets?|printed\s+sheets?|sheets?|pages?|biograph(?:y|ies)|antholog(?:y|ies)|folders?|ledgers?|letters?|documents?|notebooks?|scrolls?|diar(?:y|ies)|index\s+cards?|inkpots?|quills?|fountain\s+pens?|bookmarks?|loupes?|magnifying\s+glass(?:es)?|compass(?:es)?|calipers?|spectacles?|desk\s+globes?|globes?|encyclopedias?|newspapers?|archives?|papers?)\b/i,
  ],
  [
    'coins_money',
    /\b(?:coins?|gold\s+coins?|silver\s+coins?|doubloons?|banknotes?|currency|cash|bills?|treasure|bullion|ingots?|mint|money|piles?\s+of\s+coins?|stacks?\s+of\s+(?:coins?|bills?|cash))\b/i,
  ],
  [
    'ship_vessel',
    /\b(?:galleons?|warships?|ships?|vessels?|frigates?|liners?|boats?|schooners?|brigs?|caravels?|steamers?|submarines?|fleets?|masts?|sails?)\b/i,
  ],
  [
    'printing_plate',
    /\b(?:copper\s+(?:printing\s+)?plates?|printing\s+press(?:es)?|burin|ink\s+roller|typeset|woodcut\s+press|engraving\s+plate)\b/i,
  ],
  [
    'casks_cargo',
    /\b(?:casks?|barrels?|crates?|sacks?|cargo|cannons?|rope\s+coils?|chests?)\b/i,
  ],
  [
    'model_diorama',
    /\b(?:scale\s+model|miniature|diorama|maquette|cutaway|architectural\s+model|tabletop\s+model)\b/i,
  ],
  [
    'digitization_equipment',
    /\b(?:scanner|digitiz(?:ation|ing)|camera\s+cradle|microfilm|monitor|computer|overhead\s+rig)\b/i,
  ],
  [
    'person_worker_clerk',
    /\b(?:accountants?|clerks?|bankers?|officers?|nobleman|nobles?|captains?|sailors?|pirates?|soldiers?|workers?|men|woman|women|man|child|children|prisoners?|guards?|passengers?|scholars?|researchers?|crowds?|pedestrians?|figures?|people)\b/i,
  ],
  [
    'sea_water',
    /\b(?:open[- ]?ocean|ocean|sea|waves?|surf|horizon|water|wake|stormy\s+sea|swell)\b/i,
  ],
  [
    'courtyard_campus',
    /\b(?:courtyards?|quadrangles?|campus|university\s+grounds?)\b/i,
  ],
  [
    'street_alley',
    /\b(?:alleys?|streets?|sidewalks?|lanes?|avenues?|cobbl(?:ed|estone)\s+(?:street|alley|lane))\b/i,
  ],
  [
    'harbor_dock_bridge',
    /\b(?:docks?|piers?|harbors?|wharfs?|quays?|bridges?)\b/i,
  ],
  [
    'skyline_tower',
    /\b(?:skyscrapers?|skylines?|towers?|rooftops?)\b/i,
  ],
];

const SETTING_RULES: Array<[string, RegExp]> = [
  [
    'desk_table',
    /\b(?:oak\s+(?:archive\s+|research\s+|study\s+|writing\s+)?(?:desk|table)|writing\s+(?:garret\s+)?desk|study\s+desk|research\s+table|archive\s+(?:desk|table)|reading\s+table|mahogany(?:\s+table|\s+desk)?|dark[- ]?wood(?:\s+reading\s+table)?|walnut\s+(?:library\s+)?(?:shelf|shelves|desk|table)|tabletop|empty\s+(?:desk|table)|desk|table|counter|workbench)\b/i,
  ],
  [
    'library_archive_office',
    /\b(?:librar(?:y|ies)|archives?|stud(?:y|ies)|reading\s+room|garret|office|bookshelves?|oak\s+shelves|walnut\s+library\s+shelf|empty\s+(?:library|study|hall)|counting\s+house)\b/i,
  ],
  [
    'terrace_balcony',
    /\b(?:terrace|balcony|rooftop|veranda|parapet|overlook)\b/i,
  ],
  [
    'exterior_courtyard_campus',
    /\b(?:courtyard|quadrangle|campus|university\s+quadrangle|cloister)\b/i,
  ],
  [
    'exterior_street_alley',
    /\b(?:alley|street|sidewalk|lane|plaza|square|exterior\s+street|cobbled|promenade)\b/i,
  ],
  [
    'exterior_harbor_dock',
    /\b(?:dockside|wharf|harbor|pier|quay)\b/i,
  ],
  [
    'exterior_ocean_coast',
    /\b(?:open[- ]?ocean|open\s+sea|coastline|coast|shore|beach|bay|harbor|cliff|island|at\s+sea|across\s+.*?\bwaves\b)\b/i,
  ],
  [
    'ship_open_deck',
    /\b(?:open\s+(?:main\s+)?deck|main\s+deck|upper\s+deck|quarterdeck|weather\s+deck|foredeck|stern\s+deck)\b/i,
  ],
  [
    'ship_hold',
    /\b(?:dim\s+hold|cargo\s+hold|ship'?s\s+hold|below\s+deck|lower\s+deck|bilge|\bthe\s+hold\s+of\b)\b/i,
  ],
  [
    'ship_cabin',
    /\b(?:stern\s+cabin|captain'?s\s+cabin|ship\s+cabin|cabin|stateroom)\b/i,
  ],
  [
    'interior_printing_press',
    /\b(?:printing[- ]?house|pressroom|printing\s+press|typesetting\s+shop|print\s+shop)\b/i,
  ],
  [
    'interior_digitization_lab',
    /\b(?:digitization\s+(?:room|studio|lab)|conservation\s+lab|scanning\s+room|microfilm\s+room|modern\s+archive\s+lab|camera\s+cradle)\b/i,
  ],
  [
    'interior_workshop_studio',
    /\b(?:workshop|factory|foundry|forge|studio|laboratory|lab)\b/i,
  ],
  [
    'interior_room_hall',
    /\b(?:ballroom|salon|lounge|dining\s+room|corridor|hallway|cell|courtroom|church|cathedral|vault|chamber|parlor|lobby|grand\s+hall|central\s+aisle)\b/i,
  ],
];

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'beside', 'near', 'past', 'down', 'across',
  'through', 'between', 'showing', 'holding', 'resting', 'covered', 'only', 'blurred', 'illegible', 'lines', 'soft',
  'warm', 'bright', 'crisp', 'quiet', 'still', 'steady', 'light', 'daylight', 'morning', 'afternoon', 'natural',
  'shot', 'view', 'lens', 'deep', 'focus', 'empty', 'room', 'scene', 'angle', 'slow', 'gentle', 'rigid', 'stationary',
  'close', 'medium', 'wide', 'high', 'low', 'front', 'left', 'right', 'side', 'back', 'open', 'closed', 'dark',
  'brown', 'cream', 'green', 'white', 'black', 'grey', 'gray', 'yellowed', 'old', 'antique', 'worn', 'thick', 'slim',
  'tall', 'small', 'large', 'neat', 'row', 'two', 'three', 'one', 'first', 'second', 'each', 'very', 'subtle',
  'image', 'video', 'clip', 'seconds', 'camera', 'parallax', 'tracking', 'pan', 'tilt', 'dolly', 'crane', 'drift',
  'del', 'las', 'los', 'una', 'con', 'por', 'para', 'sobre', 'entre', 'hacia', 'sin', 'como', 'mas', 'pero',
]);

function extractAxes(clip: SimilarSceneClipInput): AxisExtraction {
  const rawImg = String(clip.imagePrompt || '');
  const rawVid = String(clip.videoPrompt || '');
  const cleanImg = stripPromptBoilerplate(rawImg);
  const cleanVid = stripPromptBoilerplate(rawVid);
  const cleanText = `${cleanImg} ${cleanVid}`.trim();
  const primaryText = cleanImg || cleanVid;

  const subjects = new Set<string>();
  for (const [tag, re] of SUBJECT_RULES) {
    if (re.test(primaryText) || re.test(cleanText)) {
      subjects.add(tag);
    }
  }

  const settings = new Set<string>();
  for (const [tag, re] of SETTING_RULES) {
    if (re.test(primaryText) || re.test(cleanText)) {
      settings.add(tag);
    }
  }

  // Ship zone specificity
  let shipZone: AxisExtraction['shipZone'] = 'none';
  if (settings.has('ship_open_deck')) shipZone = 'open_deck';
  else if (settings.has('ship_hold')) shipZone = 'hold';
  else if (settings.has('ship_cabin')) shipZone = 'cabin';

  // Model / diorama detection
  const isModelDiorama = subjects.has('model_diorama');

  // Empty still life detection
  const isEmptyStillLife =
    /\bempty\s+(?:desk|table|study|library|hall|room|office)\b/i.test(rawImg) ||
    /\b(?:zero|no)\s+people\s+present\b/i.test(rawImg);

  // Framing classification (prefer imagePrompt cues first, then videoPrompt)
  let framing: AxisExtraction['framing'] = 'unknown';
  if (/\b(?:insert\s+(?:view|shot)|(?:gloved\s+)?hands?\s+(?:sets?|pouring|holding|writing|signing|turning)|close[- ]?up\s+of\s+(?:a\s+|the\s+)?(?:gloved\s+)?hands?)\b/i.test(primaryText)) {
    framing = 'insert_hand';
  } else if (/\b(?:aerial|bird'?s[- ]?eye|high[- ]?altitude|top[- ]?down\s+(?:city|street|aerial)|(?:82nd|80th|high)\s+floor\s+(?:aerial|view|overlook))\b/i.test(primaryText)) {
    framing = 'aerial';
  } else if (/\b(?:wide\s+(?:architectural\s+)?(?:establishing|exterior|street|open[- ]?ocean|maritime|shot|view)|establishing\s+shot|panoramic|long\s+shot)\b/i.test(primaryText)) {
    framing = 'wide_establishing';
  } else if (/\b(?:macro\s+lens|macro|extreme\s+close[- ]?up|close[- ]?up|top[- ]?down|overhead)\b/i.test(primaryText)) {
    framing = 'macro_close';
  } else if (/\b(?:50mm\s+lens|medium\s+shot|peering\s+through|shot\s+through\s+a\s+window)\b/i.test(primaryText)) {
    framing = 'medium';
  } else if (/\b(?:wide\s+establishing|wide\s+shot)\b/i.test(cleanVid)) {
    framing = 'wide_establishing';
  } else if (/\b(?:extreme\s+close[- ]?up|close[- ]?up|overhead\s+top[- ]?down)\b/i.test(cleanVid)) {
    framing = 'macro_close';
  } else if (/\b(?:medium\s+shot)\b/i.test(cleanVid)) {
    framing = 'medium';
  }

  // Interior vs exterior classification
  const hasExterior =
    settings.has('exterior_courtyard_campus') ||
    settings.has('exterior_street_alley') ||
    settings.has('exterior_harbor_dock') ||
    settings.has('exterior_ocean_coast') ||
    settings.has('ship_open_deck') ||
    settings.has('terrace_balcony') ||
    framing === 'aerial' ||
    /\b(?:exterior|outdoors?|open\s+sky|overcast\s+sky|open\s+air|street\s+view)\b/i.test(primaryText);
  const hasInterior =
    settings.has('desk_table') ||
    settings.has('library_archive_office') ||
    settings.has('ship_hold') ||
    settings.has('ship_cabin') ||
    settings.has('interior_printing_press') ||
    settings.has('interior_digitization_lab') ||
    settings.has('interior_workshop_studio') ||
    settings.has('interior_room_hall') ||
    /\b(?:interior|indoors?|inside\s+a|empty\s+(?:room|study|library|hall|desk|table))\b/i.test(primaryText);

  let environment: AxisExtraction['environment'] = 'unknown';
  if (hasExterior && !hasInterior) environment = 'exterior';
  else if (hasInterior && !hasExterior) environment = 'interior';
  else if (hasExterior && hasInterior) {
    // Peering through a window onto an indoor desk is still an interior scene
    environment = settings.has('desk_table') || settings.has('library_archive_office') ? 'interior' : 'mixed';
  }

  const contentTokens = new Set<string>();
  const words = primaryText
    .toLowerCase()
    .replace(/[^a-z0-9áéíóúüñ]+/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  for (const w of words) contentTokens.add(w);

  return {
    cleanText,
    subjects,
    settings,
    framing,
    environment,
    shipZone,
    isEmptyStillLife,
    isModelDiorama,
    contentTokens,
  };
}

function intersect(a: Set<string>, b: Set<string>): string[] {
  const out: string[] = [];
  for (const x of a) if (b.has(x)) out.push(x);
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function buildSuggestion(axes: SimilarSceneAxis[], sharedSettings: string[], framingA: string): string {
  if (sharedSettings.includes('desk_table') || sharedSettings.includes('library_archive_office')) {
    return 'Cambia de escenario (p. ej. exterior, calle, barco o taller) o cambia a un plano general arquitectónico o con acción humana.';
  }
  if (axes.includes('lugar') && axes.includes('encuadre')) {
    return framingA === 'wide_establishing'
      ? 'Pasa a un plano detalle/inserto de objeto o mano, o cambia a otro lugar distinto.'
      : 'Cambia de escenario o abre a un plano general exterior para romper la repetición.';
  }
  return 'Cambia el sujeto central, el lugar o el tipo de plano respecto al clip vecino.';
}

export function compareScenePair(
  clipA: SimilarSceneClipInput,
  clipB: SimilarSceneClipInput,
  opts?: { maxDistance?: number }
): SimilarScenePairWarning | null {
  const maxDist = Math.min(SIMILAR_SCENES_DEFAULT_WINDOW, Math.max(1, Number(opts?.maxDistance ?? SIMILAR_SCENES_DEFAULT_WINDOW)));
  const dist = Math.abs(Number(clipA.clipNumber) - Number(clipB.clipNumber));
  if (dist === 0 || dist > maxDist) return null;

  const a = extractAxes(clipA);
  const b = extractAxes(clipB);

  // Contrast guards: deliberate visual shifts MUST NOT trigger false alarms
  // 1. Scale/model vs real scene
  if (a.isModelDiorama !== b.isModelDiorama) return null;
  // 2. Deliberate interior <-> exterior shift (e.g. library interior -> sunny courtyard exterior)
  if (
    (a.environment === 'interior' && b.environment === 'exterior') ||
    (a.environment === 'exterior' && b.environment === 'interior')
  ) {
    return null;
  }
  // 3. Deliberate ship zone shift (e.g. open sunlit deck -> dark hold below deck, or cabin -> open deck)
  if (a.shipZone !== 'none' && b.shipZone !== 'none' && a.shipZone !== b.shipZone) {
    return null;
  }
  // 4. Deliberate insert-hand shift (e.g. wide/medium cabin shot -> gloved-hand insert shot)
  if ((a.framing === 'insert_hand') !== (b.framing === 'insert_hand')) {
    return null;
  }
  // 5. Deliberate aerial <-> street-level shift
  if ((a.framing === 'aerial') !== (b.framing === 'aerial')) {
    return null;
  }
  // 6. Specialized workspace contrast (e.g. modern digitization studio vs 1720s printing press vs quiet archive desk)
  const hasSpecA = a.subjects.has('digitization_equipment') || a.subjects.has('printing_plate') || a.settings.has('interior_digitization_lab') || a.settings.has('interior_printing_press');
  const hasSpecB = b.subjects.has('digitization_equipment') || b.subjects.has('printing_plate') || b.settings.has('interior_digitization_lab') || b.settings.has('interior_printing_press');
  if (hasSpecA !== hasSpecB) {
    return null;
  }
  if (
    hasSpecA &&
    hasSpecB &&
    a.settings.has('interior_digitization_lab') !== b.settings.has('interior_digitization_lab') &&
    a.settings.has('interior_printing_press') !== b.settings.has('interior_printing_press')
  ) {
    return null;
  }

  // 7. Deliberate macro/close-up <-> wide establishing shift (unless BOTH are empty library/desk still-lifes with books!)
  const bothLibraryDeskBooks =
    !hasSpecA &&
    !hasSpecB &&
    a.isEmptyStillLife &&
    b.isEmptyStillLife &&
    a.subjects.has('books_papers') &&
    b.subjects.has('books_papers') &&
    (a.settings.has('desk_table') || a.settings.has('library_archive_office')) &&
    (b.settings.has('desk_table') || b.settings.has('library_archive_office'));

  const extremeScaleContrast =
    (a.framing === 'wide_establishing' && b.framing === 'macro_close') ||
    (a.framing === 'macro_close' && b.framing === 'wide_establishing');
  if (extremeScaleContrast && !bothLibraryDeskBooks) {
    return null;
  }
  // 8. Empty ocean vs ship on ocean (distinct primary subject)
  if (
    a.settings.has('exterior_ocean_coast') &&
    b.settings.has('exterior_ocean_coast') &&
    a.subjects.has('ship_vessel') !== b.subjects.has('ship_vessel')
  ) {
    return null;
  }

  const sharedSubjects = intersect(a.subjects, b.subjects);
  const sharedSettings = intersect(a.settings, b.settings);
  const tokenSim = jaccard(a.contentTokens, b.contentTokens);
  const sameOrEquivFraming =
    a.framing === b.framing ||
    a.framing === 'unknown' ||
    b.framing === 'unknown' ||
    ((a.framing === 'macro_close' || a.framing === 'medium') && (b.framing === 'macro_close' || b.framing === 'medium'));

  const axes: SimilarSceneAxis[] = [];
  if (sharedSubjects.length > 0) axes.push('sujeto');
  if (sharedSettings.length > 0) axes.push('lugar');
  if (sameOrEquivFraming && (sharedSubjects.length > 0 || sharedSettings.length > 0)) axes.push('encuadre');

  const bothEmptySameSubject =
    a.isEmptyStillLife &&
    b.isEmptyStillLife &&
    sharedSubjects.length > 0 &&
    (sharedSettings.length > 0 || tokenSim >= 0.32) &&
    sameOrEquivFraming;

  // Autonomy Engineer full-doc noise guard:
  // - At distance 3..5: warn ONLY on empty archive/library/desk still-life repetition OR strong lexical overlap (>= 0.36).
  // - At distance 1..2: require lexical overlap >= 0.25 unless both are empty library/desk still-lifes.
  const passesDistanceLexicalGuard =
    bothLibraryDeskBooks ||
    (dist <= 2 ? tokenSim >= 0.25 : tokenSim >= 0.36);

  const shouldWarn =
    bothLibraryDeskBooks ||
    (bothEmptySameSubject && passesDistanceLexicalGuard) ||
    (sharedSubjects.length > 0 && sharedSettings.length > 0 && sameOrEquivFraming && passesDistanceLexicalGuard) ||
    (tokenSim >= 0.52 && sharedSettings.length > 0 && sameOrEquivFraming);

  if (!shouldWarn) return null;

  const score = Number(
    Math.min(
      1,
      (bothLibraryDeskBooks ? 0.5 : 0) +
        Math.min(0.35, sharedSubjects.length * 0.2) +
        Math.min(0.35, sharedSettings.length * 0.2) +
        (sameOrEquivFraming ? 0.15 : 0) +
        tokenSim * 0.3
    ).toFixed(2)
  );

  const axisList = axes.join(' + ');
  const suggestion = buildSuggestion(axes, sharedSettings, a.framing);
  const message = `AVISO (escena parecida a #${clipB.clipNumber}, a ${dist} clip${dist === 1 ? '' : 's'}): repite ${axisList}. ${suggestion}`;

  return {
    clipNumber: Number(clipA.clipNumber),
    neighborClipNumber: Number(clipB.clipNumber),
    distance: dist,
    axes,
    sharedSubjects,
    sharedSettings,
    framingA: a.framing,
    framingB: b.framing,
    score,
    message,
    suggestion,
  };
}

export function checkSimilarNeighborScenes(
  clips: SimilarSceneClipInput[],
  opts?: { targetClipNumber?: number; windowSize?: number; killSwitchPath?: string }
): SimilarScenesCheckResult {
  const windowSize = Math.min(SIMILAR_SCENES_DEFAULT_WINDOW, Math.max(1, Number(opts?.windowSize ?? SIMILAR_SCENES_DEFAULT_WINDOW)));
  if (!isSimilarScenesCheckEnabled(opts?.killSwitchPath)) {
    return { enabled: false, windowSize, warnings: [] };
  }
  const sorted = [...clips]
    .filter((c) => Number.isFinite(Number(c?.clipNumber)))
    .sort((a, b) => Number(a.clipNumber) - Number(b.clipNumber));

  const warnings: SimilarScenePairWarning[] = [];
  const target = opts?.targetClipNumber !== undefined ? Number(opts.targetClipNumber) : null;

  if (target !== null && Number.isFinite(target)) {
    const cur = sorted.find((c) => Number(c.clipNumber) === target);
    if (!cur) return { enabled: true, windowSize, warnings: [] };
    for (const other of sorted) {
      if (Number(other.clipNumber) === target) continue;
      const w = compareScenePair(cur, other, { maxDistance: windowSize });
      if (w) warnings.push(w);
    }
    return { enabled: true, windowSize, warnings };
  }

  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const dist = Number(sorted[j].clipNumber) - Number(sorted[i].clipNumber);
      if (dist > windowSize) break;
      const w = compareScenePair(sorted[i], sorted[j], { maxDistance: windowSize });
      if (w) warnings.push(w);
    }
  }
  return { enabled: true, windowSize, warnings };
}

export interface SimilarImageInput {
  clipNumber: number;
  filePath: string;
}

export interface SimilarImagePairWarning {
  clipNumber: number;
  neighborClipNumber: number;
  distance: number;
  similarity: number;
  message: string;
}

const imageRgbCache = new Map<string, Uint8Array>();

async function decodeImage16x9Rgb(ffmpegBin: string, filePath: string, timeoutMs = 8000): Promise<Uint8Array | null> {
  let cacheKey = '';
  try {
    const st = fs.statSync(filePath);
    cacheKey = `${path.resolve(filePath)}:${st.mtimeMs}:${st.size}`;
    const cached = imageRgbCache.get(cacheKey);
    if (cached) return cached;
  } catch {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      ffmpegBin,
      ['-nostdin', '-v', 'error', '-i', filePath, '-vf', 'scale=16:9:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-frames:v', '1', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024, timeout: timeoutMs }
    );
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    if (buf.length < 16 * 9 * 3) return null;
    const rgb = new Uint8Array(buf.subarray(0, 16 * 9 * 3));
    if (cacheKey) {
      if (imageRgbCache.size > 2000) imageRgbCache.clear();
      imageRgbCache.set(cacheKey, rgb);
    }
    return rgb;
  } catch {
    return null;
  }
}

export function rgbNormalizedSimilarity(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let diffSum = 0;
  for (let i = 0; i < n; i += 1) diffSum += Math.abs(a[i] - b[i]);
  return Number((1 - diffSum / (n * 255)).toFixed(4));
}

/**
 * Momento 3 (0 cr, local): compares generated neighbor images (`Inicial_N` / `Broll_N`) within ±windowSize clips
 * using downscaled 16x9 RGB layout similarity (cached by mtime+size, bounded sequential execution). Advisory AVISO only.
 */
export async function compareGeneratedNeighborImages(
  images: SimilarImageInput[],
  opts?: { ffmpegBin?: string; windowSize?: number; similarityThreshold?: number; targetClipNumber?: number; killSwitchPath?: string }
): Promise<{
  enabled: boolean;
  analyzedCount: number;
  failedCount: number;
  failedClips: number[];
  comparedPairs: number;
  targetImageMissing: boolean;
  warnings: SimilarImagePairWarning[];
}> {
  const windowSize = Math.min(SIMILAR_SCENES_DEFAULT_WINDOW, Math.max(1, Number(opts?.windowSize ?? SIMILAR_SCENES_DEFAULT_WINDOW)));
  const threshold = Number(opts?.similarityThreshold ?? 0.90);
  if (!isSimilarScenesCheckEnabled(opts?.killSwitchPath)) {
    return {
      enabled: false,
      analyzedCount: 0,
      failedCount: 0,
      failedClips: [],
      comparedPairs: 0,
      targetImageMissing: false,
      warnings: [],
    };
  }
  const ffmpegBin = opts?.ffmpegBin || 'ffmpeg';
  const sorted = [...images]
    .filter((x) => Number.isFinite(Number(x.clipNumber)) && x.filePath && fs.existsSync(x.filePath))
    .sort((a, b) => Number(a.clipNumber) - Number(b.clipNumber));

  const target = opts?.targetClipNumber !== undefined ? Number(opts.targetClipNumber) : null;
  const relevant =
    target !== null && Number.isFinite(target)
      ? sorted.filter((x) => Math.abs(Number(x.clipNumber) - target) <= windowSize)
      : sorted;

  const sigs = new Map<number, Uint8Array>();
  const failedClips: number[] = [];
  for (const item of relevant) {
    const rgb = await decodeImage16x9Rgb(ffmpegBin, item.filePath);
    if (rgb) sigs.set(Number(item.clipNumber), rgb);
    else failedClips.push(Number(item.clipNumber));
  }

  let comparedPairs = 0;
  const warnings: SimilarImagePairWarning[] = [];
  const checkPair = (a: SimilarImageInput, b: SimilarImageInput) => {
    const dist = Math.abs(Number(a.clipNumber) - Number(b.clipNumber));
    if (dist === 0 || dist > windowSize) return;
    const ra = sigs.get(Number(a.clipNumber));
    const rb = sigs.get(Number(b.clipNumber));
    if (!ra || !rb) return;
    comparedPairs += 1;
    const sim = rgbNormalizedSimilarity(ra, rb);
    if (sim >= threshold) {
      warnings.push({
        clipNumber: Number(a.clipNumber),
        neighborClipNumber: Number(b.clipNumber),
        distance: dist,
        similarity: sim,
        message: `AVISO (imagen muy parecida a #${b.clipNumber}, a ${dist} clip${dist === 1 ? '' : 's'}, similitud ${(sim * 100).toFixed(0)} %): considera variar el encuadre o escenario antes de animar.`,
      });
    }
  };

  if (target !== null && Number.isFinite(target)) {
    const cur = relevant.find((x) => Number(x.clipNumber) === target);
    const targetImageMissing = !cur || !sigs.has(target);
    if (cur && !targetImageMissing) {
      for (const other of relevant) {
        if (Number(other.clipNumber) !== target) checkPair(cur, other);
      }
    }
    return {
      enabled: true,
      analyzedCount: sigs.size,
      failedCount: failedClips.length,
      failedClips,
      comparedPairs,
      targetImageMissing,
      warnings,
    };
  }

  for (let i = 0; i < relevant.length; i += 1) {
    for (let j = i + 1; j < relevant.length; j += 1) {
      if (Number(relevant[j].clipNumber) - Number(relevant[i].clipNumber) > windowSize) break;
      checkPair(relevant[i], relevant[j]);
    }
  }
  return {
    enabled: true,
    analyzedCount: sigs.size,
    failedCount: failedClips.length,
    failedClips,
    comparedPairs,
    targetImageMissing: false,
    warnings,
  };
}
