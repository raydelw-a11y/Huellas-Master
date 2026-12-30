// P6.0: Single pure source of truth for the 9-line Flow operational header cleanup.
// Shared across client (src/utils/smartParsers.ts, src/utils/cloudSync.ts, src/App.tsx)
// and ready for server.ts / src/types.ts delegation. Zero Node, DOM, React, or app imports.

export type FlowOperationalEngine =
  | 'HYBRID_PEOPLE_OMNI_REST_LOWER'
  | 'VEO_3_1_LITE_LOWER_PRIORITY'
  | 'OMNI_1_1_FLASH';

export const FLOW_BATCH_CREATE_LINE =
  'Work in batches of 10 scenes: create the 10 initial images of the batch first, then the video clips of those same 10 scenes ONLY for scenes that include a "Clip XX:" prompt (using each corresponding image as the starting frame), and only then move on to the next 10 scenes.';

export const FLOW_BATCH_DIVIDE_LINE =
  'Divide creation into batches of 10 scenes in this exact order: the initial images of the first 10 scenes of this list, then the video clips of those same 10 scenes, then the initial images of the next 10 scenes, then their video clips, and so on until the last scene of the list. Run every batch back-to-back in ONE continuous run: right after the pre-generation report and right after each batch, start the next step immediately. NEVER pause, stop, ask "shall I continue?" or wait for my confirmation, approval, "go" or any other reply at any point until every image and clip of the list is done: you already have my approval for the whole list.';

export function applyFlowBatchOrder(header: string): string {
  return String(header || '')
    .replace(
      /Create the images first and then create video clips ONLY for scenes that include a "Clip XX:" prompt \(using each corresponding image as the starting frame\)\./g,
      FLOW_BATCH_CREATE_LINE
    )
    .replace(/^Divide (?:creation|the generation) into batches of \d+[^\n]*$/gim, FLOW_BATCH_DIVIDE_LINE);
}

// Unified 9-line operational header merging the two newer historical updates verified in git history:
// - 2fd79da9b (2026-11-15, Video 77): "Use the reference images of locations and anonymous role sheets" (no @Reference tag).
// - 67bfdce23 (2026-11-21): two-shot clip rule ("two shots joined by one hard cut ... Static B-Roll plates, historical support shots and Clip 1 are always a single shot").
// Both legacy src/types.ts:sanitizeOperationalHeader and server.ts:sanitizeOperationalHeaderServer
// preserve a complete header carrying these two sentences byte-for-byte.
export const DEFAULT_OPERATIONAL_HEADER_CORE = `Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether people/human subjects are present or whether the scene is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) how many video clips will be made with Omni (Omni 1.2 Flash), (3) how many video clips will be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]), and (4) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.
Rename every generated image and video clip using these exact prefixes followed by the 2-digit scene number (01 to 09 for 1 to 9) and the first 6 words of the prompt: start initial clip images with "Inicial_##_" (e.g., Inicial_01_create_an_image_in_16_9), start [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates with "Broll_##_" (e.g., Broll_18_create_an_image_in_16_9), and start video clips with "Clip_##_" (e.g., Clip_01_generate_a_video_in_16_9).
Use Omni 1.2 Flash exclusively for video clips featuring people and use Veo 3.1 - Lite [Lower Priority] for all remaining video clips without people; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.
Work in batches of 10 scenes: create the 10 initial images of the batch first, then the video clips of those same 10 scenes ONLY for scenes that include a "Clip XX:" prompt (using each corresponding image as the starting frame), and only then move on to the next 10 scenes. STRICT RULE FOR STATIC B-ROLL PLATES: Whenever an "Image XX:" prompt is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] (with no "Clip XX:" prompt), generate ONLY the still image with Nano Banana 3 and DO NOT generate any video clip for that scene number (4K 60fps camera motion is applied locally in our video editor).
Use the reference images of locations and anonymous role sheets ONLY when generating the initial images ("Inicial_##") with Nano Banana 3 to maintain visual fidelity; when generating each video clip ("Clip_##")—especially with Omni 1.2 Flash—use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame and STRICTLY NEVER include any real or fictional person proper names, surnames, or @Reference tags in any image or video prompt (describe people and locations solely by anonymous period role, adult age, attire, and architectural setting).
Never make shot changes in any clip (except in a clip the prompt explicitly writes as a two-shot clip — two shots joined by one hard cut — because that row's narration moves to another place, subject or moment; Static B-Roll plates, historical support shots and Clip 1 are always a single shot) and ensure video clips have no disappearances or transformations; the created initial image will be used as the start of each video clip.
Divide creation into batches of 10 scenes in this exact order: the initial images of the first 10 scenes of this list, then the video clips of those same 10 scenes, then the initial images of the next 10 scenes, then their video clips, and so on until the last scene of the list. Run every batch back-to-back in ONE continuous run: right after the pre-generation report and right after each batch, start the next step immediately. NEVER pause, stop, ask "shall I continue?" or wait for my confirmation, approval, "go" or any other reply at any point until every image and clip of the list is done: you already have my approval for the whole list.
rename everything adding _ as the blank spaces between words and replacing any colons (:) or hyphens with _ (never use : in filenames)
from 1 to 9 change the scene number to 01 to 09 (e.g., Inicial_01, Clip_01, Broll_08)`;

// Any scene prompt line (any scene number, including portals "Image 01A", "Image 12_END", "VFX 01", "Final 13").
// A line matching this is NEVER classified as an operational header line.
export const ANY_SCENE_PROMPT_LINE_RE =
  /^\s*(?:[#*\-\d.)\s]*)(?:Image|Imagen|Clip|VFX|Final)\s*\[?0*\d+(?:[AB]|_END)?\]?\s*(?:\([^)]*\))?(?:\s*\[[^\]\n]*\])*\s*[:(\[\-–]/i;

// Matches a scene-1 prompt line (legacy helper; stripping uses line-by-line header recognition instead).
export const FIRST_SCENE_PROMPT_RE =
  /(?:^|\n)\s*(?:Image|Imagen|Clip|VFX)\s*\[?0*1(?:[AB]|_END)?\]?\s*[:(\[\-]/i;

// Strict full-line recognizers (^...$) for known operational header lines (current 9-line English + legacy English/Spanish).
// Every pattern must match the COMPLETE line end-to-end; lines with extra narrative/unknown text are preserved verbatim.
const KNOWN_HEADER_LINE_PATTERNS: ReadonlyArray<RegExp> = [
  /^Act\s+as\s+a\s+(?:(?:professional|master)\s+)?historian,\s+film\s+director,\s+and\s+(?:investigative\s+)?journalist\.\s+Before\s+starting\s+the\s+generation\s+of\s+any\s+images\s+or\s+video\s+clips,[^\n]*only\s+after\s+delivering\s+that\s+report\s+proceed\s+with\s+generation\.?$/i,
  /^Act\s+as\s+a\s+(?:(?:professional|master)\s+)?historian,\s+an\s+old\s+header\.?$/i,
  /^Act\s+as\s+a\s+(?:(?:professional|master)\s+)?historian(?:\s+and\s+film\s+director)?\.?$/i,
  /^Act[uú]a\s+como\s+un\s+historiador(?:\s+(?:profesional|experto|maestro))?(?:,\s*director\s+de\s+cine(?:\s+y\s+periodista)?)?\.?$/i,
  /^Cambia\s+los\s+nombres\s+de\s+los\s+(?:clips|archivos|im[áa]genes)[^\n]*?(?:Inicial_|Broll_|Clip_|del\s+1\s+al\s+10|01\s+al\s+09)\.?$/i,
  /^Cuando\s+se\s+hayan\s+generado\s+todas\s+las\s+im[áa]genes\s+me\s+avisas\.?$/i,
  /^Rename\s+every\s+generated\s+image\s+and\s+video\s+clip\s+using\s+these\s+exact\s+prefixes[^\n]*Clip_##_[^\n]*$/i,
  /^(?:Usa|Use)\s+(?:Omni\s*1\.[12]\s*Flash|Veo\s*3\.1\s*(?:-\s*Lite\s*\[Lower\s*Priority\])?|Lower\s*Priority)\s+(?:exclusively\s+|strictly\s+)?for\s+(?:video\s+clips|100%\s+of\s+all\s+video\s+clips|all\s+video\s+clips)[^\n]*Nano\s+Banana\s+(?:2\.1|3)[^\n]*\.?$/i,
  /^(?:Work\s+in\s+batches\s+of\s+\d+\s+scenes:\s+create\s+the\s+\d+\s+initial\s+images|Create\s+the\s+images\s+first\s+and\s+then\s+create\s+video\s+clips\s+ONLY\s+for\s+scenes\s+that\s+include\s+a\s+"Clip\s+XX:"\s+prompt)[^\n]*(?:starting\s+frame\)\.|next\s+\d+\s+scenes\.|video\s+editor\)\.?)$/i,
  /^STRICT\s+RULE\s+FOR\s+STATIC\s+B-ROLL\s+PLATES:[^\n]*(?:video\s+editor\)\.?|scene\s+number\.?)$/i,
  /^Use\s+the\s+(?:@?Reference|reference)\s+images\s+of\s+locations\s+and\s+anonymous\s+role\s+sheets\s+ONLY\s+when\s+generating\s+the\s+initial\s+images[^\n]*(?:starting\s+frame|(?:attire|architectural\s+setting)\)\.?)$/i,
  /^Never\s+make\s+shot\s+changes\s+in\s+any\s+clip[^\n]*used\s+as\s+the\s+start\s+of\s+each\s+video\s+clip\.?$/i,
  /^Divide\s+(?:creation|the\s+generation)\s+into\s+batches\s+of\s+\d+\s+scenes[^\n]*(?:whole\s+list\.|done\.?|continuing\.?)$/i,
  /^rename\s+everything\s+adding\s+_\s+as\s+the\s+blank\s+spaces\s+between\s+words[^\n]*never\s+use\s+:\s+in\s+filenames\)?\.?$/i,
  /^from\s+1\s+to\s+9\s+change\s+the\s+scene\s+number\s+to\s+01\s+to\s+09(?:\s*\([^)]*\))?\.?$/i,
  /^keep\s+the\s+starting\s+image\s+100%\s+frozen\s+as\s+a\s+still\s+documentary\s+B-roll\s+plate\.?$/i,
];

export function isKnownOperationalHeaderLine(line: string): boolean {
  const trimmed = String(line || '').trim();
  if (!trimmed) return false;
  if (ANY_SCENE_PROMPT_LINE_RE.test(trimmed)) return false;
  return KNOWN_HEADER_LINE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Strips ONLY leading blank lines and complete lines explicitly recognized as operational header lines.
 * Splits on CRLF, CR, and LF so classic CR line breaks never merge scenes into a header line.
 * Stops at the first unknown line or scene prompt line (any scene number, including scenes before 01),
 * preserving all unknown text and all scenes verbatim.
 */
export function stripLeadingKnownHeaderLines(rawText: string): string {
  const raw = String(rawText || '');
  if (!raw.trim()) return '';
  const lines = raw.split(/\r\n|\r|\n/);
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (isKnownOperationalHeaderLine(trimmed)) {
      i++;
      continue;
    }
    break;
  }
  return lines.slice(i).join('\n').trim();
}

const REPORT_LINE_RE =
  /^Act\s+as\s+a\s+(?:(?:professional|master)\s+)?historian[^\n]*only\s+after\s+delivering\s+that\s+report\s+proceed\s+with\s+generation\.?/im;

const ENGINE_LINE_RE =
  /^(?:Usa|Use)\s+(?:Omni\s*1\.[12]\s*Flash|Veo\s*3\.1\s*(?:-\s*Lite\s*\[Lower\s*Priority\])?|Lower\s*Priority)[^\n]*$/im;

const REF_CLAUSE_RE =
  /when\s+generating\s+each\s+video\s+clip\s*\("Clip_##"\)(?:\s*(?:[—–-]\s*especially\s+with\s+Omni\s+1\.[12]\s+Flash\s*[—–-]|with\s+(?:Veo\s+3\.1\s*-\s*Lite\s*\[Lower\s+Priority\]|Omni\s+1\.[12]\s+Flash),?))?\s*use\s+ONLY\s+its\s+corresponding\s+generated\s+initial\s+image\s*\("Inicial_##"\)\s+as\s+the\s+starting\s+frame/gi;

export function inferOperationalHeaderEngine(text: string): FlowOperationalEngine {
  if (!text) return 'HYBRID_PEOPLE_OMNI_REST_LOWER';
  if (
    /^(?:Usa|Use)\s+Veo\s*3\.1\s*(?:-\s*Lite\s*\[Lower\s*Priority\])?\s+(?:exclusively\s+)?for\s+(?:100%\s+of\s+(?:all\s+)?video\s+clips|all\s+video\s+clips|videos)\b/im.test(
      text
    )
  ) {
    return 'VEO_3_1_LITE_LOWER_PRIORITY';
  }
  if (
    /^(?:Usa|Use)\s+Omni\s*(?:1\.[12]\s*)?Flash\s+(?:exclusively\s+)?for\s+(?:100%\s+of\s+(?:all\s+)?video\s+clips|all\s+video\s+clips|videos)\b/im.test(
      text
    ) &&
    !/featuring\s+people/i.test(text)
  ) {
    return 'OMNI_1_1_FLASH';
  }
  const hasOmni = /\bOmni\s*(?:1\.[12]\s*)?Flash\b/i.test(text);
  const hasLower = /\b(?:Veo\s*3\.1|Lower\s+Priority)\b/i.test(text);
  if (hasLower && !hasOmni) return 'VEO_3_1_LITE_LOWER_PRIORITY';
  if (hasOmni && !hasLower) return 'OMNI_1_1_FLASH';
  return 'HYBRID_PEOPLE_OMNI_REST_LOWER';
}

export function isOperationalHeaderIncompleteOrLegacy(trimmed: string): boolean {
  return (
    !trimmed ||
    /^Act[uú]a como un historiador/im.test(trimmed) ||
    /^Cambia\s+los\s+nombres\s+de\s+los\s+(?:clips|archivos|im[áa]genes)\b/im.test(trimmed) ||
    /^Cambia\s+los\s+nombres\b.*\bdel\s+1\s+al\s+10\b/im.test(trimmed) ||
    /^Cuando\s+se\s+hayan\s+generado\s+todas\s+las\s+im[áa]genes\s+me\s+avisas/im.test(trimmed) ||
    /^keep\s+the\s+starting\s+image\s+100%\s+frozen\s+as\s+a\s+still\s+documentary\s+B-roll\s+plate/im.test(
      trimmed
    ) ||
    !/^Act as a (?:(?:professional|master)\s+)?historian/i.test(trimmed) ||
    !/pre-generation\s+report/i.test(trimmed) ||
    !/IMAGE\s+ONLY\s*[—–-]?\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP/i.test(trimmed) ||
    !/STRICTLY NEVER include any real or fictional person proper names/i.test(trimmed) ||
    !/Inicial_/i.test(trimmed) ||
    !/Broll_/i.test(trimmed) ||
    !/Clip_/i.test(trimmed) ||
    !/(?:literal first 6 words|first 6 literal words|first 6 words)/i.test(trimmed) ||
    !/never use : in filenames/i.test(trimmed) ||
    !/batches of 10/i.test(trimmed) ||
    !trimmed.includes('01 to 09')
  );
}

function buildReportLine(engine: FlowOperationalEngine): string {
  if (engine === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
    return 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether people/human subjects are present or whether the scene is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) how many video clips will be made with Omni (Omni 1.2 Flash), (3) how many video clips will be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]), and (4) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.';
  }
  if (engine === 'OMNI_1_1_FLASH') {
    return 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether the scene is a standard video clip or tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) exact total number of video clips to be made with Omni (Omni 1.2 Flash) — 100% of all video clips, and (3) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.';
  }
  return 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether the scene is a standard video clip or tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) exact total number of video clips to be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]) — 100% of all video clips regardless of whether people are present, and (3) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.';
}

function buildEngineLine(engine: FlowOperationalEngine): string {
  if (engine === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
    return 'Use Omni 1.2 Flash exclusively for video clips featuring people and use Veo 3.1 - Lite [Lower Priority] for all remaining video clips without people; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.';
  }
  if (engine === 'OMNI_1_1_FLASH') {
    return 'Use Omni 1.2 Flash exclusively for 100% of all video clips; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.';
  }
  return 'Use Veo 3.1 - Lite [Lower Priority] exclusively for 100% of all video clips (both with and without people); use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.';
}

function buildStartingFrameClause(engine: FlowOperationalEngine): string {
  if (engine === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
    return 'when generating each video clip ("Clip_##")—especially with Omni 1.2 Flash—use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame';
  }
  if (engine === 'OMNI_1_1_FLASH') {
    return 'when generating each video clip ("Clip_##") with Omni 1.2 Flash, use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame';
  }
  return 'when generating each video clip ("Clip_##") with Veo 3.1 - Lite [Lower Priority], use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame';
}

export function sanitizeOperationalHeaderCore(
  rawHeader?: string,
  engine?: FlowOperationalEngine
): string {
  const trimmed = String(rawHeader || '').trim();
  const resolvedEngine: FlowOperationalEngine = engine ?? inferOperationalHeaderEngine(trimmed);

  const reportLine = buildReportLine(resolvedEngine);
  const engineLine = buildEngineLine(resolvedEngine);
  const startingFrameClause = buildStartingFrameClause(resolvedEngine);

  const base = isOperationalHeaderIncompleteOrLegacy(trimmed)
    ? DEFAULT_OPERATIONAL_HEADER_CORE
    : trimmed;

  const sourceForTransform = ENGINE_LINE_RE.test(base) ? base : DEFAULT_OPERATIONAL_HEADER_CORE;
  const outHeader = sourceForTransform
    .replace(REPORT_LINE_RE, reportLine)
    .replace(ENGINE_LINE_RE, engineLine)
    .replace(REF_CLAUSE_RE, startingFrameClause);

  return applyFlowBatchOrder(outHeader).replace(/\bnano\s+banana\s+(?:2\.1|3)\b/gi, 'Nano Banana 3');
}

const MAX_HEADER_CACHE_ENTRIES = 32;
const MAX_HEADER_CACHE_KEY_LEN = 16384;
const headerCleanCache = new Map<string, string>();

export function getCleanOperationalHeaderCached(
  rawHeader?: string,
  engine?: FlowOperationalEngine
): string {
  const normalizedInput = String(rawHeader || '');
  if (normalizedInput.length > MAX_HEADER_CACHE_KEY_LEN) {
    return sanitizeOperationalHeaderCore(normalizedInput, engine);
  }
  const cacheKey = `${engine || '__AUTO__'}\0${normalizedInput}`;
  const hit = headerCleanCache.get(cacheKey);
  if (hit !== undefined) {
    return hit;
  }
  const cleaned = sanitizeOperationalHeaderCore(normalizedInput, engine);
  if (headerCleanCache.size >= MAX_HEADER_CACHE_ENTRIES) {
    const oldestKey = headerCleanCache.keys().next().value;
    if (oldestKey !== undefined) {
      headerCleanCache.delete(oldestKey);
    }
  }
  headerCleanCache.set(cacheKey, cleaned);
  return cleaned;
}

export function clearOperationalHeaderCacheForTest(): void {
  headerCleanCache.clear();
}

export interface EnsureOperationalHeaderOptions {
  /** 'header' matches client smartParsers (default); 'empty' matches server ensureOperationalHeaderText. */
  emptyResult?: 'header' | 'empty';
  /** @deprecated Unknown non-header lines are always preserved verbatim to avoid dropping scenes or text. */
  unknownBodyMode?: 'prepend' | 'sanitize';
}

export function ensureOperationalHeaderInText(
  rawText: string,
  operationalHeader: string = DEFAULT_OPERATIONAL_HEADER_CORE,
  engine?: FlowOperationalEngine,
  options?: EnsureOperationalHeaderOptions
): string {
  const emptyResult = options?.emptyResult ?? 'header';
  const header = sanitizeOperationalHeaderCore(operationalHeader, engine);
  const trimmed = (rawText || '').trim();

  if (!trimmed) {
    return emptyResult === 'empty' ? '' : header;
  }

  const bodyOnly = stripLeadingKnownHeaderLines(trimmed);
  if (!bodyOnly) {
    return header;
  }

  return `${header}\n\n${bodyOnly}`;
}

export function applyFlowVideoEngineToDirectiveTextCore(
  text: string,
  engine: FlowOperationalEngine = 'HYBRID_PEOPLE_OMNI_REST_LOWER'
): string {
  const src = String(text || '').trim();
  if (!src) {
    return sanitizeOperationalHeaderCore('', engine);
  }
  const bodyOnly = stripLeadingKnownHeaderLines(src);
  if (!bodyOnly) {
    return sanitizeOperationalHeaderCore(src, engine);
  }
  const cleanHeader = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, engine);
  return `${cleanHeader}\n\n${bodyOnly}`;
}
