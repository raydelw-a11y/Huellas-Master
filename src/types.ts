export interface TTSSegmentTiming {
  type: 'text' | 'pause';
  text?: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  /** The pause after the opening slogan, kept short (≤ 2 s) although the story then starts inside the slogan's
   *  clip: the Stage 8 table closes that clip where the story starts (buildOpeningSloganStoryGridBlocks) */
  openingSloganShortPause?: boolean;
}

export interface TTSRecord {
  id: string;
  text: string;
  voice: string;
  style: string;
  speed: string;
  language: string;
  consistencyMode?: boolean;
  filename: string;
  audioUrl: string;
  createdAt: string;
  storageMode?: 'gcs' | 'local';
  wordCount: number;
  pauseCount?: number;
  duration: number;
  providerUsed?: string;
  label?: string;
  segmentTimings?: TTSSegmentTiming[];
}

export interface ServerStatus {
  hasGeminiKey: boolean;
  maskedKey?: string;
  gcsBucket: string | null;
  storageMode: 'gcs' | 'local';
  authMethod?: string;
  hasElevenLabsKey?: boolean;
  hasGoogleTts?: boolean;
  ffmpegAvailable?: boolean;
}

export interface SavedVoice {
  id: string;
  name: string;
  styleDescription: string;
  baseVoice: VoiceName;
  speed: 'slow' | 'medium' | 'fast';
  prompt?: string;
  createdAt: string;
  updatedAt?: string;
}

export type VoiceName =
  | 'Kore'
  | 'Aoede'
  | 'Puck'
  | 'Charon'
  | 'Fenrir'
  | 'Zephyr'
  | 'Adam'
  | 'Antoni'
  | 'Bella'
  | 'Domi'
  | 'Grace'
  | 'Michael'
  | 'Rachel'
  | 'Serena'
  | 'Journey_F'
  | 'Journey_M'
  | 'Wavenet_A'
  | 'Wavenet_B'
  | 'Neural2_F'
  | 'Neural2_M'
  | 'Coqui_Default'
  | 'Coqui_Custom';

export interface VoiceOption {
  value: VoiceName;
  label: string;
  provider: 'Gemini' | 'ElevenLabs' | 'Google Cloud' | 'Coqui';
  gender: 'Femenino' | 'Masculino' | 'Neutro';
  description: string;
}

export const AVAILABLE_VOICES: VoiceOption[] = [
  { value: 'Charon', label: 'Charon (Documental)', provider: 'Gemini', gender: 'Masculino', description: 'Voz oficial madura y profunda, ideal para documentales e historias solemnes.' },
  { value: 'Fenrir', label: 'Fenrir (Dramático)', provider: 'Gemini', gender: 'Masculino', description: 'Voz oficial robusta y con cuerpo, perfecta para contenidos dramáticos o intensos.' },
  { value: 'Zephyr', label: 'Zephyr (Calmada)', provider: 'Gemini', gender: 'Masculino', description: 'Voz oficial equilibrada, cálida y calmada, óptima para explicaciones y reflexiones.' },
  { value: 'Puck', label: 'Puck (Dinámico)', provider: 'Gemini', gender: 'Masculino', description: 'Voz oficial juvenil, enérgica y carismática.' },
  { value: 'Kore', label: 'Kore', provider: 'Gemini', gender: 'Femenino', description: 'Voz oficial clara, brillante e ideal para narraciones y guías.' },
  { value: 'Aoede', label: 'Aoede', provider: 'Gemini', gender: 'Femenino', description: 'Voz oficial sumamente expresiva y cálida para historias.' },
  { value: 'Adam', label: 'Adam', provider: 'ElevenLabs', gender: 'Masculino', description: 'Voz profunda estilo narrador de documental, imponente y madura.' },
  { value: 'Antoni', label: 'Antoni', provider: 'ElevenLabs', gender: 'Masculino', description: 'Voz suave, templada y sumamente profesional.' },
  { value: 'Michael', label: 'Michael', provider: 'ElevenLabs', gender: 'Masculino', description: 'Voz clásica de locución con absoluta claridad.' },
  { value: 'Bella', label: 'Bella', provider: 'ElevenLabs', gender: 'Femenino', description: 'Voz femenina acogedora y natural.' },
  { value: 'Rachel', label: 'Rachel', provider: 'ElevenLabs', gender: 'Femenino', description: 'Voz femenina articulada y fresca.' },
  { value: 'Serena', label: 'Serena', provider: 'ElevenLabs', gender: 'Femenino', description: 'Voz femenina elegante, analítica y profunda.' },
  { value: 'Journey_M', label: 'Journey-M', provider: 'Google Cloud', gender: 'Masculino', description: 'Voz masculina con alta solidez y excelente resonancia.' },
  { value: 'Journey_F', label: 'Journey-F', provider: 'Google Cloud', gender: 'Femenino', description: 'Voz femenina moderna, fluida y natural.' },
  { value: 'Wavenet_B', label: 'Wavenet-B', provider: 'Google Cloud', gender: 'Masculino', description: 'Voz de locución periodística tradicional con cadencia limpia.' },
  { value: 'Neural2_M', label: 'Neural2-M', provider: 'Google Cloud', gender: 'Masculino', description: 'Voz masculina estable y neutra.' },
  { value: 'Coqui_Default', label: 'Coqui Local', provider: 'Coqui', gender: 'Neutro', description: 'Voz 100% local ultra-realista.' },
  { value: 'Coqui_Custom', label: 'Coqui Clon (Custom)', provider: 'Coqui', gender: 'Neutro', description: 'Voz clonada local.' },
];

export const AVAILABLE_LANGUAGES = [
  { value: 'es-la', label: 'Español Latino', flag: '🌎', localeCode: 'es-MX' },
  { value: 'es', label: 'Español (España)', flag: '🇪🇸', localeCode: 'es-ES' },
  { value: 'en', label: 'Inglés', flag: '🇺🇸', localeCode: 'en-US' },
  { value: 'pt', label: 'Portugués', flag: '🇧🇷', localeCode: 'pt-BR' },
  { value: 'fr', label: 'Francés', flag: '🇫🇷', localeCode: 'fr-FR' },
  { value: 'de', label: 'Alemán', flag: '🇩🇪', localeCode: 'de-DE' },
];

export const AVAILABLE_STYLES = [
  { value: 'dramatic', label: 'Dramático', emoji: '🎭', description: 'Énfasis emocional profundo y pausas expresivas.' },
  { value: 'formal', label: 'Formal / Solemne', emoji: '🏛️', description: 'Voz pausada, seria y documental.' },
  { value: 'standard', label: 'Estándar', emoji: '🎙️', description: 'Entonación neutral y profesional.' },
  { value: 'whisper', label: 'Susurro / Misterio', emoji: '🤫', description: 'Tono suave, lento e intrigante.' },
  { value: 'cheerful', label: 'Alegre', emoji: '✨', description: 'Tono entusiasta y enérgico.' },
];

export const AVAILABLE_SPEEDS = [
  { value: 'slow' as const, label: 'Lento', description: 'Hablar pausadamente' },
  { value: 'medium' as const, label: 'Normal', description: 'Velocidad estándar' },
  { value: 'fast' as const, label: 'Rápido', description: 'Velocidad acelerada' },
];

// Timeline Extractor Types
export interface Sentence {
  index?: number;
  start: number;
  end: number;
  start_formatted?: string;
  end_formatted?: string;
  text: string;
}

export type TimelineFormatStyle = 'MM:SS' | 'HH:MM:SS' | 'HH:MM:SS,mmm';
export type OutputStyleOption = 'timeline' | 'plain' | 'srt' | 'vtt' | 'csv' | 'json';
export type SentenceModeOption =
  | 'split-10-seconds'
  | 'split-8-seconds'
  | 'split-4-seconds'
  | 'one-sentence-per-line'
  | 'combine-short'
  | 'original-segments';

export interface ExtractorSettings {
  language: string;
  customLanguage: string;
  quality: 'fast' | 'balanced' | 'high';
  outputStyle: OutputStyleOption;
  timestampFormat: TimelineFormatStyle;
  sentenceMode: SentenceModeOption;
  noBlankLines: boolean;
  strictNarration: boolean;
  removeFiller: boolean;
  mergeShort: boolean;
  preservePunctuation: boolean;
  includeLineNumbers: boolean;
}

// Documentary Project Entities
export type ReferenceCategory = 'persona' | 'lugar' | 'objeto' | 'entorno_hero';

export interface ReferenceAsset {
  id: string;
  tag: string; // e.g., "@Jack_El_Destripador" or "Whitechapel_1888"
  category: ReferenceCategory;
  description: string;
  prompt: string;
  imageUrl?: string;
  isCreated: boolean;
  legacyTags?: string[];
  historicalIdentityNote?: string;
}

export type ClipVfxEngine = 'FLOW' | 'LAB2_BLENDER';

export type ClipPortalType =
  | 'GLASS_PASS'
  | 'MIRROR_PASS'
  | 'EYE_PORTAL'
  | 'WATER_BREACH'
  | 'KEYHOLE_PASS';

export type ClipMotionEnergy = 'calm' | 'mystery' | 'action' | 'portal';

/** Opt-in flag for documentaries using expanded Nano Banana 3 references, dynamic camera moods, and Lab 2.0 + Blender M6 portal shots. */
export const CINEMA_DIRECTION_V2_KEY = 'CINEMA_DIRECTION_V2';

export function isCinemaDirectionV2Doc(promptConfig?: Record<string, any> | null): boolean {
  const raw = String(promptConfig?.[CINEMA_DIRECTION_V2_KEY] ?? '').trim().toUpperCase();
  return raw === 'SI' || raw === 'YES' || raw === '1' || raw === 'TRUE';
}

export type BrollCameraMotion =
  | 'zoom_in'
  | 'zoom_out'
  | 'pan_right'
  | 'pan_left'
  | 'tilt_up'
  | 'tilt_down';

export interface DocumentaryClip {
  id: string;
  clipNumber: number;
  timeRange: string; // e.g., "00:06 - 00:16"
  cameraSelection: string;
  visualExplanation: string;
  imagePrompt: string; // "Image 1: Create an image..."
  videoPrompt: string; // "Clip 1 (00:00 - 00:04): Create a video..."
  narrationSegment: string;
  pauseNotes?: string;
  imageReady: boolean;
  videoReady: boolean;
  recreated?: boolean;
  reviewedForEditor?: boolean;
  reviewedUpdatedAt?: number;
  imagePreviewUrl?: string;
  auditStatus?: 'ok' | 'warning' | 'mismatch';
  auditReason?: string;
  suggestedImagePrompt?: string;
  suggestedVideoPrompt?: string;
  // Auditoría Visual Automática del Video Real de Google Flow
  videoAuditStatus?: 'idle' | 'generating' | 'auditing' | 'approved' | 'warning' | 'rejected';
  videoAuditScore?: number;
  videoAuditReason?: string;
  videoAuditIssues?: string[];
  videoFrames?: string[];
  videoAttempts?: number;
  videoSavedFileName?: string;
  discardedVideoFileName?: string;
  videoDiscardedAt?: number;
  videoDiscardOverriddenAt?: number;
  videoSavedAt?: number;
  promptUpdatedAt?: number;
  // Smart Auto-Reframe 9:16 (Vertical Dual Format)
  reframe9x16Mode?: 'auto_center' | 'auto_focus' | 'auto_pan' | 'manual' | 'fit_blur';
  reframeFocusXStart?: number; // 0 to 100 (50 = center)
  reframeFocusXEnd?: number;   // 0 to 100 (50 = center)
  reframeFocusY?: number;      // 0 to 100 (50 = center)
  frameZoom16x9?: number;     // clip size in the 16:9 frame, percent (100 = normal, >100 enlarges, <100 shrinks)
  frameZoom9x16?: number;     // clip size in the 9:16 frame, percent
  frameOffsetX16x9?: number;  // clip position in the 16:9 frame, percent of the frame (0 = centred)
  frameOffsetY16x9?: number;
  frameOffsetX9x16?: number;  // clip position in the 9:16 frame, percent of the frame
  frameOffsetY9x16?: number;
  frameTransformAt?: number;  // when the size/position was last saved (ms)
  frameZoomInSec16x9?: number; // gradual zoom: seconds from 100% to the set size/position (0 = off)
  frameZoomInSec9x16?: number;
  frameKeys16x9?: Array<{ t: number; z: number; x: number; y: number }>; // framing points (16:9)
  frameKeys9x16?: Array<{ t: number; z: number; x: number; y: number; f?: number }>; // framing points (9:16); f = horizontal focus 0..100
  reframeConfidence?: number;
  reframeReason?: string;
  // Motor de video específico de este clip (Omni 1.2 Flash si hay personas, Veo 3.1 - Lite [Lower Priority] para el resto)
  flowClipEngine?: 'OMNI_1_1_FLASH' | 'VEO_3_1_LITE_LOWER_PRIORITY';
  // Clip B-Roll de Imagen Estática (~cada 2 min) con movimiento óptico puro de cámara local en 4K 60fps
  isStaticBroll?: boolean;
  brollCameraMotion?: BrollCameraMotion;
  previousVideoPrompt?: string;
  durationSeconds?: number;
  // Imagen REAL de archivo (dominio público / licencia libre) usada como B-Roll en lugar de la imagen de IA.
  // Se trata igual que un B-Roll de IA (movimiento de cámara, 4K 60fps, 9:16, revisión); solo cambia el origen.
  brollOrigin?: 'ai' | 'archive';
  /** Imagen real elegida para este hueco (crédito completo para la Etapa 9 y el crédito corto en pantalla). */
  archiveImage?: ArchiveImageCredit;
  /** Otras imágenes reales encontradas para el mismo hueco (para «Cambiar»). */
  archiveCandidates?: ArchiveImageCredit[];
  /** Términos de búsqueda propuestos por Gemini (Etapa 8, «[Real Archive Search: ...]»). */
  archiveSearchTerms?: string[];
  /** pending = aún sin buscar · found = imagen real puesta (pendiente de revisión) · none = no se encontró nada
   *  adecuado (queda B-Roll de IA) · rejected = descartada por el usuario (queda B-Roll de IA) · error = falló. */
  archiveStatus?: 'pending' | 'found' | 'none' | 'rejected' | 'error';
  /** Última vez (ms) que cambió cualquier campo archive*: entre dos copias del clip gana la más nueva. */
  archiveUpdatedAt?: number;
  // Dirección Cinematográfica V2: cámara dinámica, pares Start/End en Flow y planos portal Lab 2.0 + Blender Cycles Metal (M6)
  vfxEngine?: ClipVfxEngine;
  /** '' = fue un portal y ya no lo es (vacío a propósito: gana a la copia que aún lo trae). Igual en endImagePrompt y vfxNote. */
  portalType?: ClipPortalType | '';
  motionEnergy?: ClipMotionEnergy;
  /** Segunda placa Nano Banana 3 (0 cr): PlacaB_NN para Lab 2.0 Portal VFX o Final_NN para Flow Frames-to-Video. */
  endImagePrompt?: string;
  /** Dirección técnica de transición/cámara 3D física para Lab 2.0 + Blender Cycles Metal (M6). */
  vfxNote?: string;
  /** The @sheets of the people Gemini named in each picture, tied to its text (src/utils/characterSheets.ts) */
  imageSheets?: { tags: string[]; of: string };
  endImageSheets?: { tags: string[]; of: string };
  /** Revisiones registradas por agentes o la página antes del OK final de Raydel (nunca toca `reviewedForEditor`). */
  agentReviews?: Array<{ by: string; atMs: number; note?: string; versionKey?: string }>;
  /** Marca de tiempo (ms) de última invalidación de `agentReviews` (al rechazar/reemplazar el clip); descarta revisiones anteriores en merges. */
  agentReviewsClearedAt?: number;
}

/** Datos de una imagen real de archivo y de su licencia (lo que hace falta para el crédito). */
export interface ArchiveImageCredit {
  provider: 'wikimedia_commons' | 'library_of_congress' | 'openverse';
  title: string;
  /** Autor o fotógrafo, si se conoce. */
  author?: string;
  /** Institución que conserva el original (p. ej. «Library of Congress», «National Archives»). */
  institution?: string;
  /** Año o fecha aproximada del original («1931», «c. 1900»). */
  year?: string;
  /** Licencia legible: «Public domain», «CC0», «CC BY 4.0», «CC BY-SA 3.0», «No known restrictions». */
  license: string;
  licenseUrl?: string;
  /** Página de la imagen (para el crédito y para comprobarla). */
  sourceUrl: string;
  /** Archivo que se descarga para el B-Roll. */
  imageUrl: string;
  thumbUrl?: string;
  width?: number;
  height?: number;
  /** Término de búsqueda con el que apareció. */
  searchTerm?: string;
  /**
   * Optional offset (seconds from start of source clip) when the real archive image begins on screen
   * in a mixed AI + archive clip (e.g. V36 #181 where archive starts at 4.000 s after an AI intro).
   */
  creditStartOffsetSec?: number;
  /**
   * Optional offset (seconds from start of source clip) when the real archive image ends on screen
   * in a mixed archive + AI clip.
   */
  creditEndOffsetSec?: number;
}

export interface SunoTrack {
  id: string;
  trackNumber: number;
  title: string;
  duration: string; // e.g. "3:30 min"
  videoTimeRange: string; // e.g. "00:00 - 03:30"
  lyricsPrompt: string;
  stylePrompt: string;
  explanation: string;
  audioUrl?: string;
  isGenerated: boolean;
  ready?: boolean;
  /** Nombre real del archivo en 02_Audio (p. ej. Canción_01_El_Muelle.mp3). Rehidrata el audio por nombre, no por número. */
  audioFileName?: string;
  /** Motor con el que se creó el audio de esta canción. */
  musicEngine?: MusicEngine;
}

export type MusicEngine = 'FLOWMUSIC' | 'SUNO';

export type ProductionFormatType =
  | 'DOCUMENTAL_16X9'
  | 'REEL_9X16'
  | 'INMERSIVO'
  | 'TIMELAPSE'
  | 'NOTEBOOKLM'
  | 'POST_3X4';

export function normalizeProductionType(
  raw: unknown,
  promptConfig?: Record<string, any> | null
): ProductionFormatType {
  const v = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (v === 'REEL_9X16' || v === 'REELS_9X16' || v === 'SHORT_9X16') return 'REEL_9X16';
  if (
    v === 'DOCUMENTAL_16X9' ||
    v === 'INMERSIVO' ||
    v === 'TIMELAPSE' ||
    v === 'NOTEBOOKLM' ||
    v === 'POST_3X4'
  ) {
    return v as ProductionFormatType;
  }
  if (promptConfig?.SUB_OPCION_REELS === '9X16') return 'REEL_9X16';
  return 'DOCUMENTAL_16X9';
}

export function isVerticalProductionDoc(
  doc?: { productionType?: unknown; promptConfig?: Record<string, any> | null } | null
): boolean {
  if (!doc) return false;
  return (
    normalizeProductionType(doc.productionType, doc.promptConfig) === 'REEL_9X16' ||
    doc.promptConfig?.SUB_OPCION_REELS === '9X16'
  );
}

export function mapProductionTypeToTipoProduccion(prodType: ProductionFormatType): string {
  switch (prodType) {
    case 'REEL_9X16':
      return 'REELS';
    case 'POST_3X4':
      return 'POST_EXPECTATIVA';
    case 'NOTEBOOKLM':
      return 'NOTEBOOKLM_VIDEO';
    case 'TIMELAPSE':
      return 'TIMELAPSE';
    case 'DOCUMENTAL_16X9':
    case 'INMERSIVO':
    default:
      return 'INMERSIVO_CONTEMPLATIVO';
  }
}

export type DocumentaryStatusType =
  | 'planificacion'
  | 'guion'
  | 'locucion'
  | 'clips'
  | 'edicion_capcut'
  | 'publicado';

export interface AudienceCommentReply {
  id: string;
  author?: string;
  commentText: string;
  replyConcise: string;
  replyAlternative?: string;
  historicalContextNote?: string;
  imagePreviewUrl?: string;
  createdAt: string;
}

export interface DocumentaryProject {
  id: string;
  title: string;
  subtitle: string;
  productionType: ProductionFormatType;
  status: DocumentaryStatusType;
  createdAt: string;
  updatedAt: string;

  /**
   * Language the documentary is written and narrated in ('es' | 'en'). Only documentaries created after
   * the selector existed carry it; a missing value means an older documentary (Spanish, old graphics rules).
   * See src/utils/docLanguage.ts.
   */
  primaryLanguage?: 'es' | 'en';
  /** Set when Etapa 1 is first sent to Gemini; "Limpiar Etapa 1" clears it. */
  primaryLanguageLocked?: boolean;

  // Etapa 1: Configuración, Carpeta de Descarga Obligatoria y Prompt Maestro
  downloadFolderName?: string;
  downloadFolderPath?: string;
  geminiChatUrl?: string;
  geminiChatTitle?: string;
  geminiDeepResearchChatUrl?: string;
  geminiDeepResearchChatTitle?: string;
  promptConfig: Record<string, any>;
  compiledMasterPrompt: string;

  // Etapa 2: Tema, Tipología y Duración
  topic: string;
  typology: string;
  historicalTime: string;
  historicalLocation: string;
  /** "Ciudad, País" where the story happens, shown (and edited by hand) in Viral Clips (12/07/2026) */
  viralStoryPlace?: string;
  targetDurationSeconds: number;
  clipDurationMode: '10_SEGUNDOS' | '8_SEGUNDOS';
  clip1SyncMode: 'RALENTIZAR_CAPCUT' | 'VOZ_EN_CLIP_2';
  clip1DurationSeconds: number;

  // Etapa 3: Estructura e Investigación Profunda
  sectionsStructure: string;
  deepResearchPrompt: string;
  deepResearchResult: string;

  // Etapa 4: Guion de Voz en Off + VoxFlow + Timeline Extractor
  voiceoverScript: string;
  selectedVoice: VoiceName;
  selectedStyle: string;
  selectedSpeed: 'slow' | 'medium' | 'fast';
  selectedLanguage: string;
  audioTracks: TTSRecord[];
  masterAudioUrl: string;
  timelineSentences: Sentence[];
  timelineFormattedText: string;
  timelineSettings: ExtractorSettings;

  // Etapa 5: Imágenes Modelo de Referencia (@Personas y Lugares)
  rawReferencePrompts: string;
  references: ReferenceAsset[];

  // Etapa 6: Texto en Pantalla del Clip 1 (Primeros 6s)
  clip1TextMode: 'IA_CLIP_1' | 'CAPCUT_MANUAL';
  clip1Line1LocationTime: string;
  clip1Line2Hook: string;
  clip1OptionsRaw: string;

  // Editor: date / place cards, source quote cards and routes over maps (src/utils/docGraphics.ts),
  // in timeline seconds. Burned into the export by server/docGraphicsAss.ts.
  docGraphics?: import('./utils/docGraphics').DocGraphic[];
  // What the editor already created by itself (so deleted graphics are not created again)
  docGraphicsAuto?: import('./utils/docGraphics').DocGraphicsAutoState;
  // Own look of the documentary's graphics (colours + fonts, src/utils/docGraphicsDesign.ts); absent = today's look
  docGraphicsDesign?: import('./utils/docGraphicsDesign').SavedDocGraphicsDesign | null;
  // Faces in each clip file (found on the Mac with Apple's face detector, by /api/clip-faces/scan), keyed by the
  // clip's file name: the editor keeps graphics off them
  clipFaces?: Record<string, import('./utils/docGraphics').ClipFacesEntry>;

  // Etapa 7: Prompts de Imágenes Iniciales y Clips
  operationalHeader: string;
  rawClipsText: string;
  clips: DocumentaryClip[];

  // Etapa 8: Corrección de Captions .SRT de CapCut
  capcutRawSrt: string;
  correctedSrt: string;
  srtFileName: string;

  // Etapa 9: Banda Sonora (Suno)
  confirmedFinalDuration: string;
  rawSunoText: string;
  sunoTracks: SunoTrack[];
  /** Etapa 8: motor elegido para crear las canciones (Flow Music por defecto). */
  musicEngine?: MusicEngine;

  // Etapa 10: Miniatura Oficial (Nano Banana 3)
  thumbnailOrientation?: 'HORIZONTAL_16X9' | 'VERTICAL_9X16';
  thumbnailPsychVariant?: ThumbnailOptionId;
  /** Prueba A/B de YouTube (hasta 3 parejas): cada miniatura elegida va con su título. */
  abTestPairs?: ThumbnailAbTestPair[];
  thumbnailPsychTriggers?: ThumbnailPsychTriggerOption[];
  thumbnailTextOptions?: string[];
  thumbnailPrompt: string;
  thumbnailTextOverlay: string;
  thumbnailImageUrl: string;
  thumbnailHorizontalImageUrl?: string;
  thumbnailVerticalImageUrl?: string;
  thumbnailReady: boolean;

  // Etapa 11: Metadata de Publicación
  platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK_TIKTOK';
  rawMetadataText: string;
  rawYoutubeMetadata?: string;
  rawFacebookMetadata?: string;
  publishTitle: string;
  publishDescription: string;
  youtubeChapters: string;
  aiNote: string;
  slogan: string;
  hashtags: string;
  youtubeTags: string;
  pinnedComment: string;

  // Etapa 12: Respuestas a Comentarios de la Audiencia (Post-Producción)
  commentReplies?: AudienceCommentReply[];

  // Motor de generación de video en Google Flow (Etapa 7)
  flowVideoEngine?: 'HYBRID_PEOPLE_OMNI_REST_LOWER' | 'VEO_3_1_LITE_LOWER_PRIORITY' | 'OMNI_1_1_FLASH';
}

/** Etapa 3: Gemini propone 6 miniaturas (A–F) y se escogen 3 para la prueba A/B de YouTube. */
export type ThumbnailOptionId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
export const THUMBNAIL_OPTION_IDS: ThumbnailOptionId[] = ['A', 'B', 'C', 'D', 'E', 'F'];
/** How many thumbnail + title pairs YouTube's A/B test takes. */
export const AB_TEST_PAIR_COUNT = 3;
export function normalizeThumbnailOptionId(raw: unknown): ThumbnailOptionId {
  const u = String(raw ?? '').trim().toUpperCase();
  const byNumber: Record<string, ThumbnailOptionId> = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'E', '6': 'F' };
  if (byNumber[u]) return byNumber[u];
  return (THUMBNAIL_OPTION_IDS as string[]).includes(u) ? (u as ThumbnailOptionId) : 'A';
}

/**
 * Etapa 3 switch (per documentary, 12/20/2026): stamp the channel logo (top-left) and the 8K/HD badge (top-right) on
 * new thumbnails. OFF unless the documentary's promptConfig says "ON"; with it off Gemini may use the whole picture.
 * Thumbnails already saved keep whatever they were made with.
 */
export const THUMBNAIL_BRAND_MARKS_KEY = 'THUMBNAIL_BRAND_MARKS';
export function isThumbnailBrandMarksOn(doc?: { promptConfig?: Record<string, any> | null } | null): boolean {
  return String(doc?.promptConfig?.[THUMBNAIL_BRAND_MARKS_KEY] || '').trim().toUpperCase() === 'ON';
}

/** promptConfig key saying whether the official thumbnail file of that orientation was stamped ('ON') or not ('OFF'). */
export function thumbnailMarksStampedKey(orientation: 'vertical' | 'horizontal'): string {
  return orientation === 'vertical' ? 'THUMBNAIL_MARKS_STAMPED_9X16' : 'THUMBNAIL_MARKS_STAMPED_16X9';
}

/** The official thumbnail of that orientation was saved without the logo and the badge. */
export function isOfficialThumbnailMarksOff(
  doc: { promptConfig?: Record<string, any> | null } | null | undefined,
  orientation: 'vertical' | 'horizontal'
): boolean {
  return String(doc?.promptConfig?.[thumbnailMarksStampedKey(orientation)] || '').trim().toUpperCase() === 'OFF';
}

export interface ThumbnailAbTestPair {
  option: ThumbnailOptionId;
  title: string;
}

export interface ThumbnailPsychTriggerOption {
  id: ThumbnailOptionId;
  /** Gemini decided this option works better with no text on the image. */
  noText?: boolean;
  title: string;
  description: string;
  prompt: string;
  suggestedOverlay?: string;
}

// Flow works in batches of 10 scenes: the 10 initial images, then their 10 clips, then the next 10 images
// and their clips, and so on, without stopping to ask whether to go on (user decision 12/05/2026).
// Applied to every operational header, also to the ones saved with the older wording.
const FLOW_BATCH_CREATE_LINE =
  'Work in batches of 10 scenes: create the 10 initial images of the batch first, then the video clips of those same 10 scenes ONLY for scenes that include a "Clip XX:" prompt (using each corresponding image as the starting frame), and only then move on to the next 10 scenes.';
const FLOW_BATCH_DIVIDE_LINE =
  'Divide creation into batches of 10 scenes in this exact order: the initial images of the first 10 scenes of this list, then the video clips of those same 10 scenes, then the initial images of the next 10 scenes, then their video clips, and so on until the last scene of the list. Run every batch back-to-back in ONE continuous run: right after the pre-generation report and right after each batch, start the next step immediately. NEVER pause, stop, ask "shall I continue?" or wait for my confirmation, approval, "go" or any other reply at any point until every image and clip of the list is done: you already have my approval for the whole list.';
export function applyFlowBatchOrder(header: string): string {
  return String(header || '')
    .replace(
      /Create the images first and then create video clips ONLY for scenes that include a "Clip XX:" prompt \(using each corresponding image as the starting frame\)\./g,
      FLOW_BATCH_CREATE_LINE
    )
    .replace(/^Divide (?:creation|the generation) into batches of \d+[^\n]*$/gim, FLOW_BATCH_DIVIDE_LINE);
}

export const DEFAULT_OPERATIONAL_HEADER = `Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether people/human subjects are present or whether the scene is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) how many video clips will be made with Omni (Omni 1.2 Flash), (3) how many video clips will be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]), and (4) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.
Rename every generated image and video clip using these exact prefixes followed by the 2-digit scene number (01 to 09 for 1 to 9) and the first 6 words of the prompt: start initial clip images with "Inicial_##_" (e.g., Inicial_01_create_an_image_in_16_9), start [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates with "Broll_##_" (e.g., Broll_18_create_an_image_in_16_9), and start video clips with "Clip_##_" (e.g., Clip_01_generate_a_video_in_16_9).
Use Omni 1.2 Flash exclusively for video clips featuring people and use Veo 3.1 - Lite [Lower Priority] for all remaining video clips without people; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.
Work in batches of 10 scenes: create the 10 initial images of the batch first, then the video clips of those same 10 scenes ONLY for scenes that include a "Clip XX:" prompt (using each corresponding image as the starting frame), and only then move on to the next 10 scenes. STRICT RULE FOR STATIC B-ROLL PLATES: Whenever an "Image XX:" prompt is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] (with no "Clip XX:" prompt), generate ONLY the still image with Nano Banana 3 and DO NOT generate any video clip for that scene number (4K 60fps camera motion is applied locally in our video editor).
Use the reference images of locations and anonymous role sheets ONLY when generating the initial images ("Inicial_##") with Nano Banana 3 to maintain visual fidelity; when generating each video clip ("Clip_##")—especially with Omni 1.2 Flash—use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame and STRICTLY NEVER include any real or fictional person proper names, surnames, or @Reference tags in any image or video prompt (describe people and locations solely by anonymous period role, adult age, attire, and architectural setting).
Never make shot changes in any clip (except in that specific clip where the prompt explicitly instructs making two 5-second shots each because the narration voice changed scenes) and ensure video clips have no disappearances or transformations; the created initial image will be used as the start of each video clip.
Divide creation into batches of 10 scenes in this exact order: the initial images of the first 10 scenes of this list, then the video clips of those same 10 scenes, then the initial images of the next 10 scenes, then their video clips, and so on until the last scene of the list. Run every batch back-to-back in ONE continuous run: right after the pre-generation report and right after each batch, start the next step immediately. NEVER pause, stop, ask "shall I continue?" or wait for my confirmation, approval, "go" or any other reply at any point until every image and clip of the list is done: you already have my approval for the whole list.
rename everything adding _ as the blank spaces between words and replacing any colons (:) or hyphens with _ (never use : in filenames)
from 1 to 9 change the scene number to 01 to 09 (e.g., Inicial_01, Clip_01, Broll_08)`;

export function sanitizeOperationalHeader(
  rawHeader?: string,
  engine?: 'HYBRID_PEOPLE_OMNI_REST_LOWER' | 'VEO_3_1_LITE_LOWER_PRIORITY' | 'OMNI_1_1_FLASH'
): string {
  const trimmed = String(rawHeader || '').trim();

  const inferEngine = (
    text: string
  ): 'HYBRID_PEOPLE_OMNI_REST_LOWER' | 'VEO_3_1_LITE_LOWER_PRIORITY' | 'OMNI_1_1_FLASH' => {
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
  };

  const resolvedEngine:
    | 'HYBRID_PEOPLE_OMNI_REST_LOWER'
    | 'VEO_3_1_LITE_LOWER_PRIORITY'
    | 'OMNI_1_1_FLASH' = engine ?? inferEngine(trimmed);

  const reportLine =
    resolvedEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER'
      ? 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether people/human subjects are present or whether the scene is tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) how many video clips will be made with Omni (Omni 1.2 Flash), (3) how many video clips will be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]), and (4) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.'
      : resolvedEngine === 'OMNI_1_1_FLASH'
      ? 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether the scene is a standard video clip or tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) exact total number of video clips to be made with Omni (Omni 1.2 Flash) — 100% of all video clips, and (3) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.'
      : 'Act as a professional historian, film director, and journalist. Before starting the generation of any images or video clips, first analyze all provided prompts, check scene by scene whether the scene is a standard video clip or tagged [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP], and give me a clear pre-generation report stating: (1) exact total number of initial images (Nano Banana 3), (2) exact total number of video clips to be made with Lower Priority (Veo 3.1 - Lite [Lower Priority]) — 100% of all video clips regardless of whether people are present, and (3) how many scenes are Image-Only Static B-Roll plates ([IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...]) that require ONLY the Nano Banana 3 still image and ZERO video clip generation, and only after delivering that report proceed with generation.';

  const engineLine =
    resolvedEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER'
      ? 'Use Omni 1.2 Flash exclusively for video clips featuring people and use Veo 3.1 - Lite [Lower Priority] for all remaining video clips without people; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.'
      : resolvedEngine === 'OMNI_1_1_FLASH'
      ? 'Use Omni 1.2 Flash exclusively for 100% of all video clips; use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.'
      : 'Use Veo 3.1 - Lite [Lower Priority] exclusively for 100% of all video clips (both with and without people); use Nano Banana 3 for the initial images of each clip and for all [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] Static B-Roll plates.';

  const startingFrameClause =
    resolvedEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER'
      ? 'when generating each video clip ("Clip_##")—especially with Omni 1.2 Flash—use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame'
      : resolvedEngine === 'OMNI_1_1_FLASH'
      ? 'when generating each video clip ("Clip_##") with Omni 1.2 Flash, use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame'
      : 'when generating each video clip ("Clip_##") with Veo 3.1 - Lite [Lower Priority], use ONLY its corresponding generated initial image ("Inicial_##") as the starting frame';

  const isLegacySpanishOrIncomplete =
    !trimmed ||
    /^Act[uú]a como un historiador/i.test(trimmed) ||
    /Cambia\s+los\s+nombres/i.test(trimmed) ||
    /del\s+1\s+al\s+10/i.test(trimmed) ||
    /Cuando\s+se\s+hayan\s+generado\s+todas\s+las\s+im[áa]genes\s+me\s+avisas/i.test(trimmed) ||
    /keep\s+the\s+starting\s+image\s+100%\s+frozen\s+as\s+a\s+still\s+documentary\s+B-roll\s+plate/i.test(trimmed) ||
    !/^Act as a (?:(?:professional|master)\s+)?historian/i.test(trimmed) ||
    !/pre-generation\s+report/i.test(trimmed) ||
    !/IMAGE\s+ONLY\s*[—–-]\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP/i.test(trimmed) ||
    !/STRICTLY NEVER include any real or fictional person proper names/i.test(trimmed) ||
    !/Inicial_/i.test(trimmed) ||
    !/Broll_/i.test(trimmed) ||
    !/Clip_/i.test(trimmed) ||
    !/(?:literal first 6 words|first 6 literal words|first 6 words)/i.test(trimmed) ||
    !/never use : in filenames/i.test(trimmed) ||
    !/batches of 10/i.test(trimmed) ||
    !trimmed.includes('01 to 09');

  const base = isLegacySpanishOrIncomplete ? DEFAULT_OPERATIONAL_HEADER : trimmed;
  const reportLineRegex =
    /^Act\s+as\s+a\s+(?:(?:professional|master)\s+)?historian[^\n]*only\s+after\s+delivering\s+that\s+report\s+proceed\s+with\s+generation\.?/im;
  const engineLineRegex =
    /^(?:Usa|Use)\s+(?:Omni\s*1\.[12]\s*Flash|Veo\s*3\.1\s*(?:-\s*Lite\s*\[Lower\s*Priority\])?|Lower\s*Priority)[^\n]*$/im;
  const refClauseRegex =
    /when\s+generating\s+each\s+video\s+clip\s*\("Clip_##"\)(?:\s*(?:[—–-]\s*especially\s+with\s+Omni\s+1\.[12]\s+Flash\s*[—–-]|with\s+(?:Veo\s+3\.1\s*-\s*Lite\s*\[Lower\s+Priority\]|Omni\s+1\.[12]\s+Flash),?))?\s*use\s+ONLY\s+its\s+corresponding\s+generated\s+initial\s+image\s*\("Inicial_##"\)\s+as\s+the\s+starting\s+frame/gi;

  const sourceForTransform = engineLineRegex.test(base) ? base : DEFAULT_OPERATIONAL_HEADER;
  const outHeader = sourceForTransform
    .replace(reportLineRegex, reportLine)
    .replace(engineLineRegex, engineLine)
    .replace(refClauseRegex, startingFrameClause);

  return applyFlowBatchOrder(outHeader).replace(/\bnano\s+banana\s+(?:2\.1|3)\b/gi, 'Nano Banana 3');
}

export function isClipDiscardOverridden(
  clip?: {
    videoDiscardedAt?: unknown;
    videoDiscardOverriddenAt?: unknown;
    videoSavedAt?: unknown;
    videoSavedFileName?: unknown;
  } | null
): boolean {
  if (!clip) return false;
  const rawDiscAt = Number(clip.videoDiscardedAt || 0);
  const ovrAt = Number(clip.videoDiscardOverriddenAt || 0);
  const hasSavedFile = Boolean(String(clip.videoSavedFileName || '').trim());
  const savedAt = hasSavedFile ? Number(clip.videoSavedAt || 0) : 0;
  return (ovrAt > 0 && ovrAt >= rawDiscAt) || (savedAt > 0 && savedAt > rawDiscAt);
}

export function getEffectiveClipDiscardedFileName(
  clip?: {
    discardedVideoFileName?: unknown;
    videoDiscardedAt?: unknown;
    videoDiscardOverriddenAt?: unknown;
    videoSavedAt?: unknown;
    videoSavedFileName?: unknown;
  } | null
): string {
  if (!clip || isClipDiscardOverridden(clip)) return '';
  return String(clip.discardedVideoFileName || '').trim();
}

export function getEffectiveClipDiscardedAt(
  clip?: {
    discardedVideoFileName?: unknown;
    videoDiscardedAt?: unknown;
    videoDiscardOverriddenAt?: unknown;
    videoSavedAt?: unknown;
    videoSavedFileName?: unknown;
    videoAuditStatus?: unknown;
    auditStatus?: unknown;
  } | null
): number {
  if (!clip || isClipDiscardOverridden(clip)) return 0;
  const hasDiscFile = Boolean(String(clip.discardedVideoFileName || '').trim());
  const isRej = clip.videoAuditStatus === 'rejected' || clip.auditStatus === 'mismatch';
  if (!hasDiscFile && !isRej) return 0;
  return Number(clip.videoDiscardedAt || 0);
}

