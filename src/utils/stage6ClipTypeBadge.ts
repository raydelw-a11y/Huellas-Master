// Pure, 100% read-only Stage 6 scene classification badge calculator.
// Implements the closed taxonomy from 2-propuesta-clasificacion.md:
//   - 12 scene types + 'sin_clasificar' (never invents a type when data is empty/ambiguous)
//   - 'regresion' (⏳ Regresión) and 'maqueta' (🏗️ Maqueta) are top-level visible types
//   - camera movement kept separate from scene type (derived from prompts or brollCameraMotion, never stored)
//   - maker/origin chip ('Flow' | 'Vids' | 'Lab' | 'Archivo' | null)
//   - rich tooltip (real archive metadata with archiveDisplayYear, or brief basis/camera/origin/engine)
// Strictly read-only: NEVER writes, persists, or mutates doc, clip, references, promptConfig, or updatedAt.

import type {
  ArchiveImageCredit,
  BrollCameraMotion,
  DocumentaryClip,
  ReferenceAsset,
} from '../types';
import { archiveDisplayYear } from './archiveImages';
import { CAMERA_TURN_LABELS, cameraTurnOf, isFramePairClip, type CameraTurnKind } from './cameraTurns';
import { isObjectCloseUp } from './objectCloseUps';
import {
  ARCHIVE_MEDIA_BY_ERA,
  PORTAL_SHOT_TYPES,
  SUPPORT_SHOT_TYPES,
  isTwoShotClipText,
  type PortalShotType,
  type ShotPlanStoredTags,
  type SupportShotType,
} from './shotCatalogue';
import {
  BROLL_MOTION_UI_LABEL_ES,
  detectClipHasHumanSubjects,
  isActiveStaticBroll,
  isAutoSkeletonPromptText,
  isImageOnlyBrollPrompt,
  resolveClipFlowVideoEngine,
  type FlowProjectEngineMode,
} from './smartParsers';

export const STAGE6_SCENE_TYPES = [
  'apertura',
  'personas',
  'lugar',
  'lamina',
  'archivo',
  'apoyo',
  'portal',
  'regresion',
  'maqueta',
  'eslogan',
  'final',
  'rotulo',
  'sin_clasificar',
] as const;
export type Stage6SceneType = (typeof STAGE6_SCENE_TYPES)[number];

export const STAGE6_CAMERA_MOVES = [
  'fija',
  'acercar',
  'alejar',
  'lateral',
  'vertical',
  'seguir',
  'en_mano',
  'orbita',
  'aerea',
  'giro_90',
  'giro_180',
  'giro_360',
  'paso_portal',
] as const;
export type Stage6CameraMoveKey = (typeof STAGE6_CAMERA_MOVES)[number];

export type Stage6ClipMaker = 'Flow' | 'Vids' | 'Lab' | 'Archivo';

export interface Stage6ClipBadgeInput {
  clipNumber?: number;
  timeRange?: string;
  imagePrompt?: string;
  videoPrompt?: string;
  endImagePrompt?: string;
  visualExplanation?: string;
  narrationSegment?: string;
  isStaticBroll?: boolean;
  brollCameraMotion?: BrollCameraMotion;
  brollOrigin?: 'ai' | 'archive' | string;
  archiveStatus?: 'pending' | 'found' | 'none' | 'rejected' | 'error' | string;
  archiveImage?: ArchiveImageCredit | null;
  vfxEngine?: string;
  portalType?: string;
  flowClipEngine?: 'OMNI_1_1_FLASH' | 'VEO_3_1_LITE_LOWER_PRIORITY';
  videoSavedFileName?: string;
  discardedVideoFileName?: string;
  videoAuditStatus?: string;
  /** Optional future/legacy fields (read-only; never written by this helper). */
  madeBy?: string;
  sceneType?: string;
  sceneSubtype?: string;
  sceneTypeBy?: 'gemini' | 'pagina' | 'usuario' | string;
}

export interface Stage6ClipTypeDocLike {
  clips?: ReadonlyArray<Stage6ClipBadgeInput> | null;
  promptConfig?: Readonly<Record<string, unknown>> | null;
  references?: ReadonlyArray<ReferenceAsset> | null;
  flowVideoEngine?: FlowProjectEngineMode;
}

export interface Stage6ClipTypeDocContext {
  supportByNum: ReadonlyMap<number, { type: string; era: number | null }>;
  epochByNum: ReadonlyMap<number, { key: string; era: number | null }>;
  routeClipNums: ReadonlySet<number>;
  maxClipNumber: number;
  clipCount: number;
  sloganClipNumber: number | null;
  references?: ReadonlyArray<ReferenceAsset>;
  projectEngineMode: FlowProjectEngineMode;
}

export interface Stage6ClipTypeBadge {
  type: Stage6SceneType;
  subtype: string | null;
  subtypeLabel: string | null;
  emoji: string;
  label: string;
  displayText: string;
  toneClass: string;
  cameraMoves: Stage6CameraMoveKey[];
  cameraLabel: string | null;
  maker: Stage6ClipMaker | null;
  makerToneClass: string | null;
  marks: string[];
  tooltip: string;
}

const VALID_SCENE_TYPE_SET = new Set<string>(STAGE6_SCENE_TYPES);
const VALID_SUPPORT_SET = new Set<string>(SUPPORT_SHOT_TYPES);
const VALID_PORTAL_SET = new Set<string>(PORTAL_SHOT_TYPES);
const ERA_BY_KEY = new Map(ARCHIVE_MEDIA_BY_ERA.map((m) => [m.key, m]));

const SCENE_TYPE_META: Record<
  Stage6SceneType,
  { emoji: string; label: string; fullLabel: string; toneClass: string }
> = {
  apertura: {
    emoji: '🎬',
    label: 'Apertura',
    fullLabel: 'Apertura (Clip 01)',
    toneClass: 'bg-amber-500/20 border-amber-400/50 text-amber-200',
  },
  personas: {
    emoji: '🧑',
    label: 'Personas',
    fullLabel: 'Personas',
    toneClass: 'bg-orange-500/20 border-orange-400/50 text-orange-200',
  },
  lugar: {
    emoji: '🏞️',
    label: 'Lugar u objeto',
    fullLabel: 'Lugar u objeto',
    toneClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
  },
  lamina: {
    emoji: '🖼️',
    label: 'Lámina',
    fullLabel: 'Lámina (★)',
    toneClass: 'bg-sky-500/20 border-sky-400/50 text-sky-200',
  },
  archivo: {
    emoji: '🏛️',
    label: 'Archivo real',
    fullLabel: 'Archivo real (◆)',
    toneClass: 'bg-yellow-500/20 border-yellow-400/55 text-yellow-100',
  },
  apoyo: {
    emoji: '🧭',
    label: 'Apoyo',
    fullLabel: 'Apoyo',
    toneClass: 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200',
  },
  portal: {
    emoji: '🌀',
    label: 'Portal',
    fullLabel: 'Portal',
    toneClass: 'bg-fuchsia-500/20 border-fuchsia-400/55 text-fuchsia-200',
  },
  regresion: {
    emoji: '⏳',
    label: 'Regresión',
    fullLabel: 'Regresión temporal',
    toneClass: 'bg-cyan-500/20 border-cyan-400/55 text-cyan-200',
  },
  maqueta: {
    emoji: '🏗️',
    label: 'Maqueta',
    fullLabel: 'Maqueta',
    toneClass: 'bg-violet-500/20 border-violet-400/55 text-violet-200',
  },
  eslogan: {
    emoji: '✒️',
    label: 'Eslogan',
    fullLabel: 'Eslogan',
    toneClass: 'bg-stone-500/25 border-stone-400/50 text-stone-200',
  },
  final: {
    emoji: '🌅',
    label: 'Final',
    fullLabel: 'Panorámica final',
    toneClass: 'bg-rose-500/20 border-rose-400/50 text-rose-200',
  },
  rotulo: {
    emoji: '🔤',
    label: 'Rótulo',
    fullLabel: 'Rótulo (solo CapCut)',
    toneClass: 'bg-slate-600/35 border-slate-400/50 text-slate-200',
  },
  sin_clasificar: {
    emoji: '❔',
    label: 'Sin clasificar',
    fullLabel: 'Sin clasificar',
    toneClass: 'bg-slate-800/90 border-slate-600/70 text-slate-300',
  },
};

export const SUPPORT_SUBTYPE_LABELS_ES: Record<SupportShotType, string> = {
  MAP: 'Mapa',
  SCALE_MODEL: 'Maqueta',
  INK_DRAWING: 'Tinta',
  DOCUMENT: 'Documento',
  MUSEUM_OBJECT: 'Objeto',
  ROUTE_MAP: 'Ruta',
  ARCHITECTURAL_SECTION: 'Corte',
  PERIOD_ARTWORK: 'Obra de época',
  WALL_SHADOWS: 'Sombras',
  REFLECTION: 'Reflejo',
};

export const PORTAL_SUBTYPE_LABELS_ES: Record<PortalShotType, string> = {
  GLASS_PASS: 'Cristal',
  MIRROR_PASS: 'Espejo',
  EYE_PORTAL: 'Ojo',
  WATER_BREACH: 'Agua',
  KEYHOLE_PASS: 'Cerradura',
};

const CAMERA_MOVE_LABEL_ES: Record<Stage6CameraMoveKey, string> = {
  fija: 'fija',
  acercar: 'acercar',
  alejar: 'alejar',
  lateral: 'lateral',
  vertical: 'vertical',
  seguir: 'seguir',
  en_mano: 'en mano',
  orbita: 'órbita',
  aerea: 'aérea',
  giro_90: 'giro ¼',
  giro_180: 'giro ½',
  giro_360: 'giro 360°',
  paso_portal: 'paso de portal',
};

const CAMERA_MOVE_FULL_ES: Record<Stage6CameraMoveKey, string> = {
  fija: 'fija',
  acercar: 'acercamiento',
  alejar: 'alejamiento',
  lateral: 'lateral',
  vertical: 'vertical',
  seguir: 'seguir',
  en_mano: 'en mano',
  orbita: 'órbita',
  aerea: 'aérea',
  giro_90: 'giro de 90° (cuarto de vuelta)',
  giro_180: 'giro de 180° (media vuelta)',
  giro_360: 'giro de 360° (vuelta completa)',
  paso_portal: 'paso de portal',
};

const TURN_KIND_TO_MOVE: Record<CameraTurnKind, Stage6CameraMoveKey> = {
  QUARTER: 'giro_90',
  HALF: 'giro_180',
  FULL: 'giro_360',
};

const BROLL_MOTION_TO_MOVE: Record<BrollCameraMotion, Stage6CameraMoveKey> = {
  zoom_in: 'acercar',
  zoom_out: 'alejar',
  pan_right: 'lateral',
  pan_left: 'lateral',
  tilt_up: 'vertical',
  tilt_down: 'vertical',
};

const MAKER_TONE_CLASS: Record<Stage6ClipMaker, string> = {
  Flow: 'bg-sky-950/90 border-sky-500/45 text-sky-200',
  Vids: 'bg-teal-950/90 border-teal-500/45 text-teal-200',
  Lab: 'bg-purple-950/90 border-purple-500/50 text-purple-200',
  Archivo: 'bg-yellow-950/90 border-yellow-500/50 text-yellow-200',
};

const PROVIDER_LABEL: Record<ArchiveImageCredit['provider'], string> = {
  wikimedia_commons: 'Wikimedia Commons',
  library_of_congress: 'Library of Congress',
  openverse: 'Openverse',
};

const SUPPORT_PHRASE_RE =
  /static,?\s*locked-off\s+scene\s+in\s+which\s+nothing\s+inside\s+the\s+frame\s+moves/i;
const INLINE_SUPPORT_TAG_RE = /\[\s*Support\s*:\s*([A-Z_]+)\s*\]/i;
const SCALE_MODEL_NEGATED_RE =
  /\b(?:no|not|never|neither|without|avoid(?:ing)?|rather\s+than|instead\s+of)(?:\s+(?:a|an|any|like|looking\s+like|resembling|real|tiny|small|toy|miniature|tabletop|table-top|architectural|maritime|tactical|wooden|physical|hand-built|museum-grade|3d|plastic|cgi|painted)){0,6}\s+(?:scale\s+model|diorama|miniature\s+model|maqueta)(?:\s*(?:,|\/|\bor\b|\bnor\b|\band\b)\s*(?:not\s+)?(?:a|an|any)?(?:\s+(?:tiny|small|toy|miniature|tabletop|table-top|architectural|maritime|tactical|wooden|physical|hand-built|museum-grade|3d|plastic|cgi|painted)){0,4}\s*(?:scale\s+model|diorama|miniature\s+model|maqueta))*/gi;
function stripNegatedScaleModel(text: string): string {
  return String(text || '').replace(SCALE_MODEL_NEGATED_RE, ' ');
}
const SCALE_MODEL_RE = /\b(?:scale\s+model|diorama|miniature\s+model|maqueta)\b/i;
// Strict temporal-regression detection (grounded in Doc 36 Clip 23):
// either an explicit regression phrase, or a reverse-aging/restoration verb paired with a start/end pair or dual-era cue.
const REGRESSION_EXPLICIT_RE =
  /\b(?:(?:historical|temporal|time)\s+(?:time[- ]?lapse\s+)?regression|time[- ]?lapse\s+regression|reverse\s+time[- ]?lapse|regresi[oó]n\s+temporal)\b/i;
const REGRESSION_REVERSE_VERB_RE =
  /\b(?:un[- ]?melts?(?:\s+smoothly|\s+upward)?|heal(?:s|ing)?\s+smoothly\s+in\s+place|ages?\s+backward[s]?|reverts?\s+back\s+(?:in\s+time|to\s+(?:its|the)\s+(?:\d{3,4}|original|fresh))|transforms?\s+back\s+(?:in\s+time|into\s+(?:its\s+)?(?:\d{3,4}|freshly|newly))|rewinds?\s+(?:back\s+)?(?:in\s+time|centuries|decades|years)|restores?\s+itself\s+(?:smoothly\s+)?(?:back\s+)?(?:in\s+place|to\s+\d{3,4}))\b/i;
const REGRESSION_DUAL_ERA_CUE_RE =
  /\b(?:as\s+it\s+(?:is|stands|looks)\s+today|\d{3}\s+years\s+old|centuries\s+old|just\s+(?:printed|built|made|written)\s+in\s+1\d{3}|in\s+exactly\s+the\s+same\s+(?:place|position))\b/i;
const SELECTIVE_COLOUR_RE = /selective\s+colou?r|black-and-white\s+image\s+with/i;
const SLOGAN_SCENE_RE = /historian'?s\s+desk|quill\s+pens\s+and\s+an\s+inkpot/i;
const CAPCUT_ROTULO_TEXT_RE = /\b(?:r[oó]tulo|title[ _-]?card|placa\s+de\s+texto)\b/i;
const CAPCUT_ROTULO_FILE_RE = /(?:^|[_-])rotulo(?:[_.\-]|$)/i;
const LAB_FILE_RE = /(?:^|[_-])(?:lab2?|portal_local)(?:[_.\-]|$)/i;
const VIDS_FILE_RE = /(?:^|[_-])vids(?:[_.\-]|$)/i;
const FLOW_FILE_RE = /(?:^|[_-])flow(?:[_.\-]|$)/i;

const SUPPORT_KEYWORDS: ReadonlyArray<readonly [SupportShotType, RegExp]> = [
  ['ROUTE_MAP', /\broute\b|voyage\s+chart|maritime\s+chart/i],
  ['SCALE_MODEL', /scale\s+model|diorama|miniature\s+model/i],
  ['MAP', /\bmap\b|\batlas\b|\bchart\b/i],
  ['INK_DRAWING', /ink\s+drawing|ink\s+sketch|charcoal|pen-and-ink|ink-and-wash/i],
  ['DOCUMENT', /letter|decree|statute|ledger|register|folio|manuscript|parchment|document/i],
  ['MUSEUM_OBJECT', /museum|display\s+case|single\s+object|on\s+a\s+dark\s+background/i],
  ['ARCHITECTURAL_SECTION', /cross-section|floor\s+plan|architectural/i],
  ['PERIOD_ARTWORK', /tapestry|stained-glass|fresco|mosaic/i],
  ['WALL_SHADOWS', /shadows?\s+(?:cast|on\s+the\s+wall)|firelight\s+shadows/i],
  ['REFLECTION', /reflect/i],
];

const BASIC_CAMERA_PATTERNS: ReadonlyArray<readonly [Stage6CameraMoveKey, RegExp]> = [
  ['aerea', /\baerial\b|bird['’]s-eye|\bdrone\b/i],
  ['orbita', /\borbit(?:s|ing|al)?\b/i],
  ['en_mano', /\bhandheld\b/i],
  ['seguir', /\bfollowing\s+shot\b|\bfollowing\s+from\s+behind\b|\bfollows?\s+(?:him|her|them)\b|\btrailing\b/i],
  ['vertical', /\btilt(?:s|ing)?\b|crane\s+(?:up|down)|\bpedestal\b|\bdescending\b|\bascending\b/i],
  ['lateral', /lateral\s+tracking|\bpan(?:s|ning)?\b|\bparallax\b|tracking\s+shot|\btruck(?:s|ing)?\b/i],
  ['acercar', /dolly[- ]in|push[- ]in|pushes\s+in|zoom[- ]in|travels?\s+straight\s+(?:toward|into)/i],
  ['alejar', /dolly[- ]out|pull(?:s|ing)?\s+back|\breveal\b|zoom[- ]out/i],
  ['fija', /\bstatic,?\s+locked-off\b|\blocked-off\s+(?:static|tripod|close|wide|medium|overhead|insert|shot)\b|\bcamera\s+does\s+not\s+move\b|\bstatic\s+camera\b/i],
];

const EXPLICIT_ZERO_PEOPLE_RE =
  /\b(?:(?:zero|no)\s+(?:people|humans?|human\s+figures?|persons?|characters?)\s+(?:present|visible|anywhere|on\s+screen|in\s+(?:the\s+)?(?:frame|scene|shot))|(?:zero|no)\s+human\s+figures?\b|with\s+zero\s+people\b)/i;
const NEGATED_HANDS_RE =
  /\b(?:zero|no|without(?:\s+any)?)\s+(?:(?:visible|close-up|live|human)\s+){0,2}hands?\b/gi;
const EXPLICIT_ACTIVE_HANDS_RE =
  /\b(?:pair\s+of\s+(?:\w+\s+){0,2}hands?|human\s+hands?|printer\s+hands?|scribe(?:'s)?\s+hands?|his\s+hands?|her\s+hands?)\b/i;
const PERSONA_TAG_RE = /@[A-Za-z0-9_]+/g;

function hasExplicitZeroPeopleInAllPrompts(
  ip: string,
  vp: string,
  visualExplanation: string | undefined,
  references: ReadonlyArray<ReferenceAsset> | undefined
): boolean {
  const hasIp = Boolean(ip.trim());
  const hasVp = Boolean(vp.trim());
  if (!hasIp && !hasVp) return false;
  if (hasIp && !EXPLICIT_ZERO_PEOPLE_RE.test(ip)) return false;
  if (hasVp && !EXPLICIT_ZERO_PEOPLE_RE.test(vp)) return false;
  const withoutNegatedHands = `${ip} ${vp}`.replace(NEGATED_HANDS_RE, ' ');
  if (EXPLICIT_ACTIVE_HANDS_RE.test(withoutNegatedHands)) return false;
  if (String(visualExplanation || '').trim()) return false;
  if (references && references.length > 0) {
    const personaTags = new Set(
      references
        .filter((r) => r?.category === 'persona' && r.tag)
        .map((r) => String(r.tag).trim().toLowerCase())
    );
    const used = `${ip} ${vp}`.match(PERSONA_TAG_RE) || [];
    if (used.some((t) => personaTags.has(t.toLowerCase()))) return false;
  }
  return true;
}

// Same pure predicate as server/portalClip.ts:isPortalClip (kept local so browser src/ never imports server/ Node modules).
function isPortalClipLocal(clip: Stage6ClipBadgeInput | null | undefined): boolean {
  return (
    String(clip?.vfxEngine || '').trim().toUpperCase() === 'LAB2_BLENDER' ||
    Boolean(String(clip?.portalType || '').trim())
  );
}

function isActiveRealArchiveClip(clip: Stage6ClipBadgeInput | null | undefined): boolean {
  if (!clip || clip.brollOrigin !== 'archive') return false;
  if (clip.archiveStatus === 'rejected') return false;
  return clip.archiveStatus === 'found' || Boolean(clip.archiveImage);
}

function isScaleModelText(text: string): boolean {
  return SCALE_MODEL_RE.test(stripNegatedScaleModel(text));
}

function isTemporalRegressionClip(
  clip: Stage6ClipBadgeInput,
  ip: string,
  vp: string,
  ep: string,
  isTurn: boolean,
  isCloseUp: boolean,
  isPair: boolean
): boolean {
  if (isTurn || isCloseUp) return false;
  const all = `${ip} ${vp} ${ep}`;
  if (REGRESSION_EXPLICIT_RE.test(all)) return true;
  if (REGRESSION_REVERSE_VERB_RE.test(vp) && (isPair || REGRESSION_DUAL_ERA_CUE_RE.test(all))) {
    return true;
  }
  return false;
}

function stripPromptWrapper(text: string): string {
  return String(text || '')
    .replace(/^\s*(?:Image|Imagen|Clip|VFX)\s*\[?\d+(?:[AB]|_END)?\]?\s*(?:\([^)]*\))?\s*:?\s*/i, '')
    .replace(/\bfix\s+the\s+name(?:\s+to\s+\S+)?\.?\s*$/i, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(?:Create\s+an\s+image|Generate\s+a\s+video)\s+in\s+[\d:\-]+\s*(?:horizontal|vertical)?\s*aspect\s+ratio(?:\s+across\s+\d+\s+seconds?)?(?:\s+showing)?/i, ' ')
    .replace(/\b(?:cinematic\s+documentary\s+realism|safe\s+framing\s+composition|8k\s+resolution|sharp\s+focus|no\s+modern\s+objects|no\s+CGI\s+look|no\s+text|no\s+spoken\s+voice|no\s+human\s+speech|no\s+music)\b/gi, ' ')
    .replace(/[\s.,;:—–-]+/g, ' ')
    .trim();
}

const TRIVIAL_PLACEHOLDER_RE =
  /^(?:placeholder|todo|tbd|n\/a|none|test|pendiente|sin\s+prompt|por\s+definir|ejemplo|draft|vac[ií]o|\.\.\.)$/i;

function isMeaningfulPromptPiece(raw: string): boolean {
  if (!raw.trim() || isAutoSkeletonPromptText(raw)) return false;
  const cleaned = stripPromptWrapper(raw);
  if (cleaned.length < 12) return false;
  if (TRIVIAL_PLACEHOLDER_RE.test(cleaned)) return false;
  return true;
}

function hasUsablePromptContent(ip: string, vp: string): boolean {
  return isMeaningfulPromptPiece(ip) || isMeaningfulPromptPiece(vp);
}

function subtypeLabelFor(type: Stage6SceneType, subtype: string | null): string | null {
  if (!subtype) return null;
  if (type === 'apoyo' && VALID_SUPPORT_SET.has(subtype)) {
    return SUPPORT_SUBTYPE_LABELS_ES[subtype as SupportShotType];
  }
  if (type === 'portal' && VALID_PORTAL_SET.has(subtype)) {
    return PORTAL_SUBTYPE_LABELS_ES[subtype as PortalShotType];
  }
  if (type === 'lamina') {
    const era = ERA_BY_KEY.get(subtype);
    return era ? era.label : null;
  }
  return null;
}

function normalizeSubtype(type: Stage6SceneType, rawSubtype: unknown): string | null {
  const upper = String(rawSubtype || '').trim().toUpperCase();
  if (!upper) return null;
  if (type === 'apoyo' && VALID_SUPPORT_SET.has(upper)) return upper;
  if (type === 'portal' && VALID_PORTAL_SET.has(upper)) return upper;
  if (type === 'lamina' && ERA_BY_KEY.has(upper)) return upper;
  return null;
}

function cameraOfSingleShot(text: string): Stage6CameraMoveKey | null {
  const cleaned = String(text || '').replace(SUPPORT_PHRASE_RE, ' ');
  if (!cleaned.trim()) return null;
  const showingMatch = cleaned.match(/showing\s+(?:first\s+shot,\s*)?(.{0,220})/i);
  const head = showingMatch ? showingMatch[1] : cleaned.slice(0, 300);
  for (const [key, re] of BASIC_CAMERA_PATTERNS) {
    if (re.test(head)) return key;
  }
  for (const [key, re] of BASIC_CAMERA_PATTERNS) {
    if (re.test(cleaned)) return key;
  }
  return null;
}

function detectCameraMoves(
  clip: Stage6ClipBadgeInput,
  type: Stage6SceneType
): { keys: Stage6CameraMoveKey[]; label: string | null; fullLabel: string | null } {
  if (type === 'portal') {
    return {
      keys: ['paso_portal'],
      label: CAMERA_MOVE_LABEL_ES.paso_portal,
      fullLabel: CAMERA_MOVE_FULL_ES.paso_portal,
    };
  }
  if (type === 'lamina' || type === 'archivo') {
    const m = clip.brollCameraMotion;
    if (m && m in BROLL_MOTION_TO_MOVE) {
      const moveKey = BROLL_MOTION_TO_MOVE[m];
      const uiLabel = BROLL_MOTION_UI_LABEL_ES[m] || CAMERA_MOVE_LABEL_ES[moveKey];
      return {
        keys: [moveKey],
        label: uiLabel,
        fullLabel: `${uiLabel} (${CAMERA_MOVE_FULL_ES[moveKey]})`,
      };
    }
    return { keys: [], label: null, fullLabel: null };
  }
  if (type === 'rotulo' || type === 'sin_clasificar') {
    return { keys: [], label: null, fullLabel: null };
  }

  const vp = String(clip.videoPrompt || '');
  if (!vp.trim()) return { keys: [], label: null, fullLabel: null };

  const turnKind = cameraTurnOf(clip);
  if (turnKind) {
    const key = TURN_KIND_TO_MOVE[turnKind];
    return {
      keys: [key],
      label: CAMERA_MOVE_LABEL_ES[key],
      fullLabel: CAMERA_MOVE_FULL_ES[key] || CAMERA_TURN_LABELS[turnKind],
    };
  }

  if (isFramePairClip(clip) && isObjectCloseUp(clip)) {
    return {
      keys: ['acercar'],
      label: CAMERA_MOVE_LABEL_ES.acercar,
      fullLabel: 'acercamiento (súper acercamiento)',
    };
  }

  if (isTwoShotClipText(vp)) {
    const parts = vp.split(/then\s+a\s+hard\s+cut\s+to\s+a\s+second\s+shot/i);
    const detected = parts
      .slice(0, 2)
      .map((part) => cameraOfSingleShot(part))
      .filter((k): k is Stage6CameraMoveKey => k !== null);
    if (detected.length > 0) {
      const unique =
        detected.length === 2 && detected[0] === detected[1] ? [detected[0]] : detected;
      return {
        keys: unique,
        label: unique.map((k) => CAMERA_MOVE_LABEL_ES[k]).join(' + '),
        fullLabel: unique.map((k) => CAMERA_MOVE_FULL_ES[k]).join(' + '),
      };
    }
  }

  const single = cameraOfSingleShot(vp);
  if (single) {
    return {
      keys: [single],
      label: CAMERA_MOVE_LABEL_ES[single],
      fullLabel: CAMERA_MOVE_FULL_ES[single],
    };
  }
  return { keys: [], label: null, fullLabel: null };
}

function detectMaker(
  clip: Stage6ClipBadgeInput,
  type: Stage6SceneType,
  effectiveFileName: string,
  hasPrompts: boolean
): Stage6ClipMaker | null {
  if (type === 'archivo') return 'Archivo';
  const explicitMadeBy = String(clip.madeBy || '').trim().toLowerCase();
  if (explicitMadeBy === 'lab' || explicitMadeBy === 'lab2' || explicitMadeBy === 'blender') return 'Lab';
  if (explicitMadeBy === 'vids') return 'Vids';
  if (explicitMadeBy === 'archivo' || explicitMadeBy === 'archive') return 'Archivo';
  if (explicitMadeBy === 'flow') return 'Flow';

  if (type === 'portal' || isPortalClipLocal(clip)) return 'Lab';
  if (effectiveFileName && LAB_FILE_RE.test(effectiveFileName)) return 'Lab';
  if (effectiveFileName && VIDS_FILE_RE.test(effectiveFileName)) return 'Vids';
  if (effectiveFileName && FLOW_FILE_RE.test(effectiveFileName)) return 'Flow';

  if (type === 'rotulo' || type === 'sin_clasificar') return null;
  return null;
}

/**
 * Precomputes read-only lookup maps from documentary metadata so Stage 6 parses
 * SHOT_PLAN_TAGS_JSON and ROUTE_MAP_PLAN at most once per render. Never mutates `doc`.
 */
export function buildStage6ClipTypeDocContext(
  doc: Stage6ClipTypeDocLike | null | undefined
): Stage6ClipTypeDocContext {
  const supportByNum = new Map<number, { type: string; era: number | null }>();
  const epochByNum = new Map<number, { key: string; era: number | null }>();
  const routeClipNums = new Set<number>();

  const rawTags = doc?.promptConfig?.SHOT_PLAN_TAGS_JSON;
  if (typeof rawTags === 'string' && rawTags.trim()) {
    try {
      const parsed = JSON.parse(rawTags) as Partial<ShotPlanStoredTags>;
      if (Array.isArray(parsed?.support)) {
        for (const s of parsed.support) {
          const num = Number(s?.num);
          if (Number.isFinite(num) && num > 0 && !supportByNum.has(num)) {
            supportByNum.set(num, {
              type: String(s?.type || '').trim().toUpperCase(),
              era: typeof s?.era === 'number' && Number.isFinite(s.era) ? s.era : null,
            });
          }
        }
      }
      if (Array.isArray(parsed?.archive)) {
        for (const a of parsed.archive) {
          const num = Number(a?.num);
          if (Number.isFinite(num) && num > 0 && !epochByNum.has(num)) {
            epochByNum.set(num, {
              key: String(a?.key || '').trim().toUpperCase(),
              era: typeof a?.era === 'number' && Number.isFinite(a.era) ? a.era : null,
            });
          }
        }
      }
    } catch {
      // Malformed JSON is ignored gracefully without throwing.
    }
  }

  const rawRoutes = doc?.promptConfig?.ROUTE_MAP_PLAN;
  if (typeof rawRoutes === 'string' && rawRoutes.trim()) {
    try {
      const parsed = JSON.parse(rawRoutes) as Array<{ clipNumber?: number }>;
      if (Array.isArray(parsed)) {
        for (const r of parsed) {
          const num = Number(r?.clipNumber);
          if (Number.isFinite(num) && num > 0) routeClipNums.add(num);
        }
      }
    } catch {
      // Malformed JSON is ignored gracefully without throwing.
    }
  }

  const clips = Array.isArray(doc?.clips) ? doc!.clips! : [];
  let maxClipNumber = 0;
  let validClipCount = 0;
  let sloganClipNumber: number | null = null;
  // Scan ascending clipNumber without mutating `clips`.
  const firstWindow: Array<{ num: number; text: string }> = [];
  for (const c of clips) {
    const num = Number(c?.clipNumber);
    if (!Number.isFinite(num) || num <= 0) continue;
    validClipCount++;
    if (num > maxClipNumber) maxClipNumber = num;
    if (num <= 20) {
      firstWindow.push({
        num,
        text: `${c?.imagePrompt || ''} ${c?.videoPrompt || ''}`,
      });
    }
  }
  firstWindow.sort((a, b) => a.num - b.num);
  for (const item of firstWindow) {
    if (SLOGAN_SCENE_RE.test(item.text)) {
      sloganClipNumber = item.num;
      break;
    }
  }

  return {
    supportByNum,
    epochByNum,
    routeClipNums,
    maxClipNumber,
    clipCount: validClipCount,
    sloganClipNumber,
    references: Array.isArray(doc?.references) ? doc!.references! : undefined,
    projectEngineMode: doc?.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
  };
}

function buildTooltip(params: {
  clip: Stage6ClipBadgeInput;
  type: Stage6SceneType;
  emoji: string;
  subtype: string | null;
  subtypeLabel: string | null;
  eraYear: number | null;
  basis: string;
  cameraFullLabel: string | null;
  maker: Stage6ClipMaker | null;
  marks: string[];
  hasPrompts: boolean;
  ctx: Stage6ClipTypeDocContext | undefined;
}): string {
  const { clip, type, emoji, subtype, subtypeLabel, eraYear, basis, cameraFullLabel, maker, marks, hasPrompts, ctx } = params;
  const meta = SCENE_TYPE_META[type];
  const lines: string[] = [];

  if (type === 'archivo' && clip.archiveImage) {
    const img = clip.archiveImage;
    lines.push(`${emoji} ${meta.fullLabel}`);
    const title = String(img.title || '').replace(/\s+/g, ' ').trim();
    if (title) lines.push(`Título: «${title.slice(0, 120)}»`);
    const institution =
      String(img.institution || '').trim() ||
      (img.provider ? PROVIDER_LABEL[img.provider] || '' : '');
    if (institution) lines.push(`Institución: ${institution}`);
    const author = String(img.author || '').trim();
    if (author && !/unknown|desconocido|anonymous/i.test(author)) {
      lines.push(`Autor: ${author}`);
    }
    const displayYear = archiveDisplayYear(img);
    if (displayYear) lines.push(`Año: ${displayYear}`);
    const license = String(img.license || '').trim();
    if (license) lines.push(`Licencia: ${license}`);
  } else {
    let heading = `${emoji} ${meta.fullLabel}`;
    if (type === 'lamina' && subtypeLabel) {
      heading = `${emoji} Lámina (★) · Época: ${subtypeLabel}${eraYear !== null ? ` (${eraYear})` : ''}`;
    } else if (type === 'maqueta' && eraYear !== null) {
      heading = `${emoji} ${meta.fullLabel} (${eraYear})`;
    } else if ((type === 'apoyo' || type === 'portal') && subtypeLabel) {
      heading = `${emoji} ${meta.fullLabel} · ${subtypeLabel}`;
    } else if (type === 'apoyo' && subtype) {
      heading = `${emoji} ${meta.fullLabel} · ${subtype}`;
    }
    lines.push(heading);
    if (basis) lines.push(`Base: ${basis}`);
  }

  if (cameraFullLabel) lines.push(`Cámara: ${cameraFullLabel}`);
  if (maker) {
    if (maker === 'Flow' && type === 'lamina') {
      lines.push('Origen: Flow (imagen fija) · movimiento local');
    } else if (maker === 'Flow' && hasPrompts && type !== 'portal' && type !== 'archivo') {
      const explicitZero =
        type === 'lugar' &&
        !clip.flowClipEngine &&
        hasExplicitZeroPeopleInAllPrompts(
          String(clip.imagePrompt || ''),
          String(clip.videoPrompt || ''),
          clip.visualExplanation,
          ctx?.references
        );
      const engine = explicitZero
        ? 'VEO_3_1_LITE_LOWER_PRIORITY'
        : resolveClipFlowVideoEngine(
            clip as DocumentaryClip,
            ctx?.projectEngineMode || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
            ctx?.references ? [...ctx.references] : undefined
          );
      const engineLabel =
        engine === 'OMNI_1_1_FLASH'
          ? 'Omni 1.2 Flash'
          : 'Veo 3.1 - Lite [Lower Priority]';
      lines.push(`Origen: Flow · ${engineLabel}`);
    } else {
      lines.push(`Origen: ${maker}`);
    }
  }

  if (marks.length > 0) {
    const markLabels = marks.map((m) => {
      switch (m) {
        case '2tomas':
          return '2 tomas';
        case 'climax':
          return 'clímax';
        case 'giro':
          return 'giro';
        case 'par_inicio_fin':
          return 'par inicio→fin';
        case 'super_acercamiento':
          return 'súper acercamiento';
        case 'plaza_archivo_sin_foto':
          return clip.archiveStatus === 'pending'
            ? 'buscando foto ◆'
            : 'plaza ◆ sin foto';
        case 'apoyo_deducido':
          return 'subtipo deducido';
        default:
          return m;
      }
    });
    lines.push(`Marcas: ${markLabels.join(' · ')}`);
  }

  return lines.join('\n');
}

/**
 * Computes the read-only Stage 6 classification badge for a single clip.
 * Never mutates `clip`, `ctx`, or any nested object.
 */
export function computeStage6ClipTypeBadge(
  clip: Stage6ClipBadgeInput | null | undefined,
  ctx?: Stage6ClipTypeDocContext,
  folderFileName?: string | null
): Stage6ClipTypeBadge {
  const safeClip: Stage6ClipBadgeInput = clip && typeof clip === 'object' ? clip : {};
  const clipNum = Number(safeClip.clipNumber);
  const validNum = Number.isFinite(clipNum) && clipNum > 0 ? clipNum : 0;
  const ip = String(safeClip.imagePrompt || '');
  const vp = String(safeClip.videoPrompt || '');
  const ep = String(safeClip.endImagePrompt || '');
  const both = `${ip} ${vp}`;
  const effectiveFileName = String(folderFileName || safeClip.videoSavedFileName || '').trim();
  const hasPrompts = hasUsablePromptContent(ip, vp);

  const isPair = isFramePairClip(safeClip);
  const isTurn = Boolean(cameraTurnOf(safeClip));
  const isCloseUp = isObjectCloseUp(safeClip);

  const marks: string[] = [];
  if (vp.trim() && isTwoShotClipText(vp)) marks.push('2tomas');
  if (both.trim() && SELECTIVE_COLOUR_RE.test(both)) marks.push('climax');
  if (isPair) marks.push('par_inicio_fin');
  if (isTurn) marks.push('giro');
  if (isCloseUp) marks.push('super_acercamiento');

  const staticBrollActive = isActiveStaticBroll(safeClip);
  const imageOnlyBroll =
    !staticBrollActive &&
    Boolean(ip.trim()) &&
    !vp.trim() &&
    isImageOnlyBrollPrompt(ip) &&
    !safeClip.videoSavedFileName;
  const isLaminaActive = staticBrollActive || imageOnlyBroll;
  const isArchiveActive = isActiveRealArchiveClip(safeClip);
  const supportEntry = validNum ? ctx?.supportByNum.get(validNum) : undefined;
  const epochEntry = validNum ? ctx?.epochByNum.get(validNum) : undefined;
  const inRoutePlan = validNum ? Boolean(ctx?.routeClipNums.has(validNum)) : false;
  const inlineSupportMatch = both.match(INLINE_SUPPORT_TAG_RE);

  let type: Stage6SceneType = 'sin_clasificar';
  let subtype: string | null = null;
  let eraYear: number | null = null;
  let basis = 'Sin texto de prompt suficiente — mejor «Sin clasificar» que inventar un tipo';

  const explicitTypeRaw = String(safeClip.sceneType || '').trim().toLowerCase();
  const hasExplicitValidType = VALID_SCENE_TYPE_SET.has(explicitTypeRaw);
  const explicitByUser = safeClip.sceneTypeBy === 'usuario';

  if (hasExplicitValidType && (explicitByUser || explicitTypeRaw !== 'sin_clasificar')) {
    const rawSub = String(safeClip.sceneSubtype || '').trim().toUpperCase();
    if (!explicitByUser && explicitTypeRaw === 'apoyo' && rawSub === 'SCALE_MODEL') {
      type = 'maqueta';
      subtype = null;
    } else {
      type = explicitTypeRaw as Stage6SceneType;
      subtype = normalizeSubtype(type, safeClip.sceneSubtype);
    }
    basis = explicitByUser
      ? 'Clasificación puesta por el usuario'
      : safeClip.sceneTypeBy === 'gemini'
      ? 'Etiqueta de escena escrita por Gemini'
      : 'Clasificación calculada por la página';
  } else if (isPortalClipLocal(safeClip)) {
    type = 'portal';
    subtype = normalizeSubtype('portal', safeClip.portalType);
    basis = 'Escena portal (vfxEngine / portalType)';
  } else if (hasPrompts && validNum === 1) {
    type = 'apertura';
    basis = 'Primera escena del documental con prompt';
  } else if (isArchiveActive) {
    type = 'archivo';
    basis = 'Imagen real de archivo verificada';
  } else if (isLaminaActive) {
    type = 'lamina';
    if (epochEntry) {
      subtype = normalizeSubtype('lamina', epochEntry.key);
      eraYear = epochEntry.era;
    }
    if (
      safeClip.archiveStatus === 'none' ||
      safeClip.archiveStatus === 'rejected' ||
      safeClip.archiveStatus === 'error' ||
      safeClip.archiveStatus === 'pending'
    ) {
      marks.push('plaza_archivo_sin_foto');
    }
    basis = subtype
      ? 'Lámina estática de época (★)'
      : 'Lámina estática de IA (★)';
  } else if (supportEntry || inRoutePlan || inlineSupportMatch || (vp.trim() && SUPPORT_PHRASE_RE.test(vp))) {
    let resolvedSupport: string | null = null;
    let deduced = false;
    if (supportEntry?.type && VALID_SUPPORT_SET.has(supportEntry.type)) {
      resolvedSupport = supportEntry.type;
      eraYear = supportEntry.era;
      basis = 'Etiqueta de apoyo en el plan de planos';
    } else if (inlineSupportMatch && VALID_SUPPORT_SET.has(inlineSupportMatch[1].toUpperCase())) {
      resolvedSupport = inlineSupportMatch[1].toUpperCase();
      basis = 'Etiqueta [Support:] en el prompt';
    } else if (inRoutePlan) {
      resolvedSupport = 'ROUTE_MAP';
      deduced = true;
      basis = 'Incluida en el plan de rutas (ROUTE_MAP_PLAN)';
    } else {
      const bothUnnegated = stripNegatedScaleModel(both);
      const kwMatch = SUPPORT_KEYWORDS.find(([key, re]) =>
        re.test(key === 'SCALE_MODEL' ? bothUnnegated : both)
      );
      resolvedSupport = kwMatch ? kwMatch[0] : null;
      deduced = true;
      basis = 'Frase fija de plano de apoyo en el prompt';
    }
    if (resolvedSupport === 'SCALE_MODEL') {
      type = 'maqueta';
      subtype = null;
      basis = deduced
        ? 'Maqueta o diorama deducida del prompt'
        : 'Maqueta o diorama (SCALE_MODEL)';
    } else {
      type = 'apoyo';
      subtype = resolvedSupport;
      if (deduced) marks.push('apoyo_deducido');
    }
  } else if (
    !hasPrompts &&
    ((safeClip.visualExplanation && CAPCUT_ROTULO_TEXT_RE.test(safeClip.visualExplanation)) ||
      (effectiveFileName && CAPCUT_ROTULO_FILE_RE.test(effectiveFileName)))
  ) {
    type = 'rotulo';
    basis = 'Rótulo o placa de texto importada de CapCut';
  } else if (!hasPrompts) {
    type = 'sin_clasificar';
    basis = 'Sin texto de prompt suficiente — mejor «Sin clasificar» que inventar un tipo';
  } else if (isTemporalRegressionClip(safeClip, ip, vp, ep, isTurn, isCloseUp, isPair)) {
    type = 'regresion';
    basis = 'El lugar u objeto vuelve a otra época en el mismo plano';
  } else if (isScaleModelText(both)) {
    type = 'maqueta';
    basis = 'Maqueta o diorama descrito en el prompt';
  } else if (
    (ctx?.sloganClipNumber && validNum === ctx.sloganClipNumber) ||
    (!ctx && validNum > 0 && validNum <= 20 && SLOGAN_SCENE_RE.test(both))
  ) {
    type = 'eslogan';
    basis = 'Escena del eslogan del canal';
  } else if (
    ctx &&
    ctx.clipCount > 1 &&
    ctx.maxClipNumber > 1 &&
    validNum === ctx.maxClipNumber
  ) {
    type = 'final';
    basis = 'Última escena del documental';
  } else if (hasExplicitZeroPeopleInAllPrompts(ip, vp, safeClip.visualExplanation, ctx?.references)) {
    type = 'lugar';
    basis = 'Escena explícitamente sin personas';
  } else {
    const hasHumans = detectClipHasHumanSubjects(
      {
        imagePrompt: ip,
        videoPrompt: vp,
        visualExplanation: safeClip.visualExplanation,
        isStaticBroll: false,
      },
      ctx?.references ? [...ctx.references] : undefined
    );
    if (hasHumans) {
      type = 'personas';
      basis = 'Personas detectadas en el prompt';
    } else {
      type = 'lugar';
      basis = 'Escena descriptiva sin personas detectadas';
    }
  }

  const meta = SCENE_TYPE_META[type];
  const subtypeLabel = subtypeLabelFor(type, subtype);
  const emoji = type === 'lamina' && subtypeLabel ? '📜' : meta.emoji;
  let label = meta.label;
  if (type === 'lamina' && subtypeLabel) {
    label = 'Lámina · Época';
  } else if (type === 'apoyo' && subtypeLabel) {
    label = `Apoyo · ${subtypeLabel}`;
  } else if (type === 'portal' && subtypeLabel) {
    label = `Portal · ${subtypeLabel}`;
  }

  const camera = detectCameraMoves(safeClip, type);
  const maker = detectMaker(safeClip, type, effectiveFileName, hasPrompts);
  const tooltip = buildTooltip({
    clip: safeClip,
    type,
    emoji,
    subtype,
    subtypeLabel,
    eraYear,
    basis,
    cameraFullLabel: camera.fullLabel,
    maker,
    marks,
    hasPrompts,
    ctx,
  });

  return {
    type,
    subtype,
    subtypeLabel,
    emoji,
    label,
    displayText: `${emoji} ${label}`,
    toneClass: meta.toneClass,
    cameraMoves: camera.keys,
    cameraLabel: camera.label,
    maker,
    makerToneClass: maker ? MAKER_TONE_CLASS[maker] : null,
    marks,
    tooltip,
  };
}
