/**
 * «POV Contemplativo» — vertical 9:16 short format (12/30/2026).
 *
 * Ordered by Raydel (12/30 ~1:00 AM; spec at ~/claude/autonomia/encargo-pov-contemplativo.md):
 * - 1 per documentary, completely separate from Tráiler 3 (`Trailer3_POV`).
 * - 7 contemplative scenes x 10 s (~70 s), 9:16 vertical, eye-level camera (slow or still).
 * - NO voice, NO music, NO subtitles, NO end notice/CTA, NO channel globe/logo in v1.
 * - ONE opening text overlay (~4 s) describing what the video is about.
 * - Continuous ambient sound across scenes with smooth crossfades.
 * - Editable Gemini web recipe -> 7 opening images (0 cr) -> group consistency review of ALL 7
 *   images together (hard gate before animating) -> 7 animated 10 s vertical videos (riskiest scene
 *   first, default Vids 0 cr; people follow Vids 1-2 -> Flow Lower Priority 3) -> wordless assembly
 *   -> technical + fresh-chat viewer Gemini reviews -> ready summary for Cola de Videos (Raydel OK).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import { checkTextsForForbiddenWords } from '../src/utils/brandSafeWords';
import { sceneFileMark, type PovRunResult, type PovRunSpec } from './geminiProduction';
import type { ShortPiece, ShortReviewResult } from './shortReview';
import type { ViewerReviewResult, ViewerReviewTarget } from './viewerReview';

export const POV_CONTEMPLATIVE_SCENE_COUNT = 7;
export const POV_CONTEMPLATIVE_MIN_SCENES = 7;
export const POV_CONTEMPLATIVE_MAX_SCENES = 16;
export const POV_CONTEMPLATIVE_DEFAULT_SCENE_COUNT = 14;
export const POV_CONTEMPLATIVE_MIN_EFFECTIVE_SEC = 62;
export const POV_CONTEMPLATIVE_SCENE_SEC = 10;
export const POV_CONTEMPLATIVE_V2_SCENE_SEC = 5;
export const POV_CONTEMPLATIVE_TOTAL_SEC = POV_CONTEMPLATIVE_SCENE_COUNT * POV_CONTEMPLATIVE_SCENE_SEC;
export const POV_CONTEMPLATIVE_TITLE_SEC = 4;
export const POV_CONTEMPLATIVE_MIN_SCENE_SEC = 9.5;
export const POV_CONTEMPLATIVE_V2_MIN_SCENE_SEC = 4.5;
export const POV_CONTEMPLATIVE_CROSSFADE_SEC = 0.4;
export const POV_CONTEMPLATIVE_V2_CROSSFADE_SEC = 0.18;
export const POV_CONTEMPLATIVE_WIDTH = 1080;
export const POV_CONTEMPLATIVE_HEIGHT = 1920;
export const POV_CONTEMPLATIVE_FPS = 30;
export const POV_CONTEMPLATIVE_FOLDER = 'POV_Contemplativo';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_OUTPUT_FILE_RE = /^v\d+\.mp4$/;
const SAFE_IMAGE_FILE_RE = /^Escena_(?:0[1-9]|1[0-6])_Imagen\.jpg$/;
const SAFE_VIDEO_FILE_RE = /^Escena_(?:0[1-9]|1[0-6])\.mp4$/;
const SLOGAN_RE = /\b(every story leaves a trace|cada historia deja una huella|follow its trail|in the next few minutes|en los pr[oó]ximos minutos|full documentary out now|documental completo)\b/i;

export type PovContemplativeEngine = 'VIDS' | 'FLOW' | 'GEMINI';

export interface PovContemplativeScene {
  n: number;
  image: string;
  motion: string;
  interaction: string;
  hasPeople: boolean;
  sound: string;
  risky?: boolean;
  editedAt?: number;
}

export interface PovContemplativeRecipe {
  place: string;
  dayArc: string;
  openingText: string;
  openingTextSec: number;
  /** Target duration per scene in seconds (e.g. 5 for v2 12-scene recipes, 10 for legacy 7-scene recipes). */
  sceneSec?: number;
  riskyFirst: number | null;
  scenes: PovContemplativeScene[];
  notes?: string;
  updatedAt: number;
  version: number;
}

/** Returns the active scene count for a recipe (`7..16`), defaulting to `7` for legacy callers without a recipe. */
export function povSceneCount(recipe: Pick<PovContemplativeRecipe, 'scenes'> | null | undefined): number {
  const len = Array.isArray(recipe?.scenes) ? recipe!.scenes.length : 0;
  if (len >= POV_CONTEMPLATIVE_MIN_SCENES && len <= POV_CONTEMPLATIVE_MAX_SCENES) return len;
  return POV_CONTEMPLATIVE_SCENE_COUNT;
}

/** Returns the target duration per scene (`4..12 s`): explicit `recipe.sceneSec`, or `5 s` for >= 10 scenes, `10 s` for legacy 7-scene recipes. */
export function povTargetSceneSec(recipe: Pick<PovContemplativeRecipe, 'scenes' | 'sceneSec'> | null | undefined): number {
  const raw = Number(recipe?.sceneSec);
  if (Number.isFinite(raw) && raw >= 4 && raw <= 12) return Math.round(raw * 10) / 10;
  return povSceneCount(recipe) >= 10 ? POV_CONTEMPLATIVE_V2_SCENE_SEC : POV_CONTEMPLATIVE_SCENE_SEC;
}

/** Returns the minimum valid clip duration on disk for a recipe (allows 0.5 s tolerance below target). */
export function povMinSceneSec(
  recipe: Pick<PovContemplativeRecipe, 'scenes' | 'sceneSec'> | null | undefined,
  explicitMinSec?: number
): number {
  if (typeof explicitMinSec === 'number' && Number.isFinite(explicitMinSec) && explicitMinSec > 0) return explicitMinSec;
  const target = povTargetSceneSec(recipe);
  return Math.max(3.5, Math.round((target - 0.5) * 10) / 10);
}

/** Returns the crossfade duration between scenes (shorter `0.18 s` for v2 >= 10-scene recipes so each scene's distinct foley stands out). */
export function povCrossfadeSec(sceneCount: number, explicitCrossfadeSec?: number): number {
  if (typeof explicitCrossfadeSec === 'number' && Number.isFinite(explicitCrossfadeSec)) {
    return Math.max(0, Math.min(1.5, explicitCrossfadeSec));
  }
  return sceneCount >= 10 ? POV_CONTEMPLATIVE_V2_CROSSFADE_SEC : POV_CONTEMPLATIVE_CROSSFADE_SEC;
}

export interface PovContemplativeGroupReview {
  ok: boolean;
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  imagesSeen: number[];
  inconsistentScenes: number[];
  notes: string[];
  imageMarks: Record<string, string>;
  recipeVersion: number;
  at: number;
}

export interface PovContemplativeClipReview {
  n: number;
  ok: boolean;
  verdict: 'ok' | 'warn' | 'bad';
  hasVoice: boolean;
  hasMusic: boolean;
  hasExtraText: boolean;
  summary: string;
  videoMark: string;
  imageMark: string;
  promptMark: string;
  recipeVersion: number;
  at: number;
}

export interface PovContemplativeMinorWarnOverride {
  reviewedBy: string;
  note?: string;
  at: number;
  scenes: Array<{ n: number; summary: string; videoMark: string; reviewAt: number }>;
}

export interface PovContemplativeRenderMeta {
  version: number;
  fileName: string;
  filePath: string;
  fileSha256: string;
  durationSec: number;
  width: number;
  height: number;
  audioStream: boolean;
  renderedAt: number;
  recipeVersion: number;
  minorWarnOverride?: PovContemplativeMinorWarnOverride;
}

export interface PovContemplativeGroupWarnOverride {
  at: number;
  by: string;
  reason: string;
  reviewAt: number;
  summary: string;
  recipeVersion: number;
  /** Independent reviewer who did NOT generate the images (e.g. Video Auditor, Continuity Director) when approving minor `inconsistentScenes` in a `warn` review. */
  reviewedBy?: string;
  /** Exact sorted scene numbers (`1..7`) explicitly approved when `groupReview.inconsistentScenes.length > 0`. */
  approvedInconsistentScenes?: number[];
}

export interface PovContemplativeState {
  docId: string;
  recipe: PovContemplativeRecipe | null;
  groupReview: PovContemplativeGroupReview | null;
  groupWarnOverride?: PovContemplativeGroupWarnOverride | null;
  /** Opening image mark (`sceneFileMark`) used to animate each scene MP4, so replacing an opening image triggers re-animation. */
  animatedImageMarks?: Record<string, string>;
  clipReviews: Record<string, PovContemplativeClipReview>;
  renders: PovContemplativeRenderMeta[];
  updatedAt: number;
}

export interface PovContemplativeClipProbe {
  exists: boolean;
  seconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export interface PovContemplativeJob {
  docId: string;
  kind: 'images' | 'scenes' | 'render';
  status: 'running' | 'done' | 'error';
  step: string;
  pct: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  cancelRequested?: boolean;
}

export interface PovContemplativeRouteDeps {
  storeDir: string;
  authorize: (req: any) => boolean;
  getDoc: (docId: string) => any | null;
  docFolderOf: (docId: string) => string;
  docNarrationOf?: (doc: any) => string;
  askGemini: (
    docId: string,
    prompt: string,
    timeoutMs?: number,
    opts?: { newChat?: boolean; attachPaths?: string[]; taskType?: string }
  ) => Promise<{ ok: boolean; response?: string; error?: string }>;
  runPovShots: (spec: PovRunSpec) => Promise<PovRunResult>;
  stopPovShots: (tid: string) => void;
  isVidsQuotaExhausted?: () => boolean;
  shortReview: {
    add: (piece: ShortPiece) => { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string };
    where?: (kind: ShortPiece['kind'], id: string) => { running: boolean; step: string; waitingFor: string; position: number };
  };
  viewerReview: {
    add: (target: ViewerReviewTarget) => { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string };
    where?: (kind: ViewerReviewTarget['kind'], scope: string, pieceId: string) => { running: boolean; step: string; waitingFor: string; position: number };
  };
  readShortReviewResult?: (file: string) => ShortReviewResult | null;
  readViewerReviewResult?: (file: string) => ViewerReviewResult | null;
  ffmpegBin?: () => string;
  now?: () => number;
  /** Test seam overrides for render tolerances */
  minSceneSec?: number;
  sceneSec?: number;
  crossfadeSec?: number;
}

// ---------------------------------------------------------------------------
// Path & filesystem safety helpers
// ---------------------------------------------------------------------------

export const isSafeDocId = (v: unknown): v is string =>
  typeof v === 'string' && SAFE_ID_RE.test(v.trim());

export const isSafeOutputFileName = (v: unknown): v is string =>
  typeof v === 'string' && SAFE_OUTPUT_FILE_RE.test(v.trim());

export const isSafeMediaFileName = (v: unknown): v is string => {
  const s = String(v ?? '').trim();
  return SAFE_IMAGE_FILE_RE.test(s) || SAFE_VIDEO_FILE_RE.test(s) || SAFE_OUTPUT_FILE_RE.test(s);
};

export function sceneImageFileName(n: number): string {
  return `Escena_${String(n).padStart(2, '0')}_Imagen.jpg`;
}

export function sceneVideoFileName(n: number): string {
  return `Escena_${String(n).padStart(2, '0')}.mp4`;
}

export function sha256File(file: string): string {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * Ensures `targetDir` is inside `rootDir` with NO symlinks along any ancestor segment created/traversed.
 */
export function ensureSafeDirectoryChain(rootDir: string, targetDir: string): string {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetDir);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Ruta fuera de la carpeta permitida.');
  }
  fs.mkdirSync(absRoot, { recursive: true });
  const rootStat = fs.lstatSync(absRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('La carpeta raíz no es un directorio regular seguro.');
  }
  const realRoot = fs.realpathSync(absRoot);
  let cursor = absRoot;
  if (rel) {
    for (const seg of rel.split(path.sep)) {
      if (!seg || seg === '.') continue;
      if (seg === '..') throw new Error('Ruta inválida.');
      cursor = path.join(cursor, seg);
      if (fs.existsSync(cursor)) {
        const st = fs.lstatSync(cursor);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          throw new Error('Se rechazó un enlace simbólico o archivo en la ruta de salida.');
        }
      } else {
        fs.mkdirSync(cursor, { recursive: false });
      }
    }
  }
  const realTarget = fs.realpathSync(absTarget);
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error('La ruta real escapa de la carpeta permitida.');
  }
  return realTarget;
}

export function isRegularFileConfined(rootDir: string, candidate: string): boolean {
  try {
    const absRoot = path.resolve(rootDir);
    const absCand = path.resolve(candidate);
    const rst = fs.lstatSync(absRoot);
    if (!rst.isDirectory() || rst.isSymbolicLink()) return false;
    const cst = fs.lstatSync(absCand);
    if (!cst.isFile() || cst.isSymbolicLink()) return false;
    const realRoot = fs.realpathSync(absRoot);
    const realCand = fs.realpathSync(absCand);
    const rel = path.relative(realRoot, realCand);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJsonSafe(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Publishes `tmpFile` into `outputDir/v<N>.mp4` exclusively (never overwrites an existing version).
 * Uses `fs.linkSync` (EEXIST-safe) and removes `tmpFile` afterward.
 */
export function publishExclusiveVersionFile(outputDir: string, tmpFile: string): { version: number; fileName: string; filePath: string } {
  let maxV = 0;
  try {
    for (const entry of fs.readdirSync(outputDir)) {
      const m = /^v(\d+)\.mp4$/.exec(entry);
      if (m) maxV = Math.max(maxV, Number(m[1]));
    }
  } catch {}
  let next = maxV + 1;
  for (let tries = 0; tries < 200; tries++) {
    const fileName = `v${next}.mp4`;
    const dest = path.join(outputDir, fileName);
    try {
      fs.linkSync(tmpFile, dest);
      fs.rmSync(tmpFile, { force: true });
      return { version: next, fileName, filePath: dest };
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        next += 1;
        continue;
      }
      throw err;
    }
  }
  throw new Error('No se pudo asignar un número de versión libre para el render.');
}

// ---------------------------------------------------------------------------
// Recipe normalization, prompts & parsers
// ---------------------------------------------------------------------------

const oneLine = (v: unknown, max: number): string =>
  String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function normalizeContemplativeRecipe(
  raw: unknown,
  prevRecipe: PovContemplativeRecipe | null = null,
  now = Date.now()
): PovContemplativeRecipe {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const place = oneLine(obj.place, 160);
  const dayArc = oneLine(obj.dayArc, 160) || 'De amanecer a atardecer';
  const openingText = oneLine(obj.openingText, 200);
  const openingTextSecRaw = Number(obj.openingTextSec);
  const openingTextSec = Number.isFinite(openingTextSecRaw)
    ? Math.max(POV_CONTEMPLATIVE_TITLE_SEC, Math.min(8, Math.round(openingTextSecRaw * 10) / 10))
    : 4.6;
  const notes = oneLine(obj.notes, 400);

  if (place.length < 3) throw new Error('Falta el lugar en la receta POV Contemplativo.');
  if (openingText.length < 8) throw new Error('Falta el texto único inicial (mínimo 8 caracteres).');
  if (SLOGAN_RE.test(openingText)) {
    throw new Error('El texto único inicial no puede llevar el eslogan del canal ni avisos finales.');
  }

  const rawScenes = Array.isArray(obj.scenes) ? obj.scenes : [];
  if (rawScenes.length < POV_CONTEMPLATIVE_MIN_SCENES || rawScenes.length > POV_CONTEMPLATIVE_MAX_SCENES) {
    throw new Error(
      `La receta debe tener entre ${POV_CONTEMPLATIVE_MIN_SCENES} y ${POV_CONTEMPLATIVE_MAX_SCENES} escenas (llegaron ${rawScenes.length}).`
    );
  }
  const sceneCount = rawScenes.length;
  const rawSceneSec = Number(obj.sceneSec);
  const sceneSec =
    Number.isFinite(rawSceneSec) && rawSceneSec >= 4 && rawSceneSec <= 12
      ? Math.round(rawSceneSec * 10) / 10
      : sceneCount >= 10
        ? POV_CONTEMPLATIVE_V2_SCENE_SEC
        : POV_CONTEMPLATIVE_SCENE_SEC;

  const effectiveTotalSec = sceneCount * sceneSec - Math.max(0, sceneCount - 1) * povCrossfadeSec(sceneCount);
  if (effectiveTotalSec < POV_CONTEMPLATIVE_MIN_EFFECTIVE_SEC) {
    throw new Error(
      `La duración efectiva estimada (${effectiveTotalSec.toFixed(1)} s) queda por debajo del mínimo de ${POV_CONTEMPLATIVE_MIN_EFFECTIVE_SEC} s para verticales monetizables: usa al menos 13-14 escenas de 5 s o aumenta los segundos por escena.`
    );
  }

  const prevByN = new Map((prevRecipe?.scenes || []).map((s) => [s.n, s]));
  const seen = new Set<number>();
  const scenes: PovContemplativeScene[] = [];
  for (let i = 0; i < rawScenes.length; i++) {
    const r = rawScenes[i] || {};
    const n = Number(r.n ?? i + 1);
    if (!Number.isInteger(n) || n < 1 || n > sceneCount || seen.has(n)) {
      throw new Error(`Número de escena inválido o repetido: ${r.n}.`);
    }
    seen.add(n);
    const image = oneLine(r.image, 900);
    const motion = oneLine(r.motion, 700);
    const interaction = oneLine(r.interaction, 260) || 'No';
    const sound = oneLine(r.sound, 260);
    const hasPeople =
      r.hasPeople === true || /^(true|yes|s[ií])$/i.test(String(r.hasPeople ?? ''));
    const risky = r.risky === true || /^(true|yes|s[ií])$/i.test(String(r.risky ?? ''));

    if (image.length < 12) throw new Error(`La escena ${n} necesita una descripción de imagen más clara.`);
    if (motion.length < 8) throw new Error(`La escena ${n} necesita una descripción de movimiento.`);
    if (sound.length < 3) throw new Error(`La escena ${n} necesita describir su sonido ambiente.`);

    const prev = prevByN.get(n);
    const changed = Boolean(prev && (prev.image !== image || prev.motion !== motion || prev.interaction !== interaction));
    const editedAt = changed ? now : prev?.editedAt;
    scenes.push({
      n,
      image,
      motion,
      interaction,
      hasPeople,
      sound,
      ...(risky ? { risky: true } : {}),
      ...(editedAt ? { editedAt } : {}),
    });
  }
  scenes.sort((a, b) => a.n - b.n);

  // Skeptic #1 (POV v2): in >= 10-scene v2 recipes, forbid identical consecutive scene sound descriptions
  // so every cut has its own distinct diegetic audio plan.
  if (sceneCount >= 10) {
    const normSound = (s: string) => s.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/gi, ' ').trim();
    for (let i = 1; i < scenes.length; i++) {
      if (normSound(scenes[i].sound) === normSound(scenes[i - 1].sound)) {
        throw new Error(
          `Las escenas ${scenes[i - 1].n} y ${scenes[i].n} repiten exactamente el mismo sonido («${scenes[i].sound}»): cada escena debe tener su propio audio diegético.`
        );
      }
    }
  }

  const brandFindings = checkTextsForForbiddenWords([{ where: 'openingText', text: openingText }]);
  if (brandFindings.length > 0) {
    const words = brandFindings.flatMap((f) => f.words);
    throw new Error(`El texto inicial contiene palabras no seguras para redes: ${words.join(', ')}.`);
  }

  let riskyFirst: number | null = null;
  if (obj.riskyFirst !== undefined && obj.riskyFirst !== null && obj.riskyFirst !== '') {
    const rf = Number(obj.riskyFirst);
    if (Number.isInteger(rf) && rf >= 1 && rf <= sceneCount) riskyFirst = rf;
  }
  if (riskyFirst === null) {
    const flagged = scenes.find((s) => s.risky);
    riskyFirst = flagged ? flagged.n : null;
  }

  return {
    place,
    dayArc,
    openingText,
    openingTextSec,
    sceneSec,
    riskyFirst,
    scenes,
    ...(notes ? { notes } : {}),
    updatedAt: now,
    version: (prevRecipe?.version || 0) + 1,
  };
}

/** Moves `riskyFirst` scene to index 0 so the hardest scene is attempted first; preserves ascending order for the rest. */
export function orderScenesRiskyFirst<T extends { n: number }>(scenes: readonly T[], riskyFirst: number | null | undefined): T[] {
  const sorted = [...scenes].sort((a, b) => a.n - b.n);
  if (!riskyFirst) return sorted;
  const idx = sorted.findIndex((s) => s.n === riskyFirst);
  if (idx <= 0) return sorted;
  const [picked] = sorted.splice(idx, 1);
  return [picked, ...sorted];
}

export function buildContemplativeRecipePrompt(opts: {
  docTitle: string;
  narrationSummary: string;
  placeHint?: string;
  sceneCount?: number;
  sceneSec?: number;
}): string {
  const cleanTitle = oneLine(opts.docTitle, 140).replace(/[|"]/g, "'");
  const cleanSummary = oneLine(opts.narrationSummary, 3000).replace(/[|"]/g, "'");
  const hint = opts.placeHint ? `Suggested place/moment: "${oneLine(opts.placeHint, 160)}".` : '';
  const count =
    typeof opts.sceneCount === 'number' &&
    Number.isInteger(opts.sceneCount) &&
    opts.sceneCount >= POV_CONTEMPLATIVE_MIN_SCENES &&
    opts.sceneCount <= POV_CONTEMPLATIVE_MAX_SCENES
      ? opts.sceneCount
      : POV_CONTEMPLATIVE_DEFAULT_SCENE_COUNT;
  const sec =
    typeof opts.sceneSec === 'number' && Number.isFinite(opts.sceneSec) && opts.sceneSec >= 4 && opts.sceneSec <= 12
      ? Math.round(opts.sceneSec * 10) / 10
      : POV_CONTEMPLATIVE_V2_SCENE_SEC;
  const effectiveTotalSec = Math.round(count * sec - Math.max(0, count - 1) * povCrossfadeSec(count));
  const minInteractions = Math.ceil(count * 0.6);
  return [
    `Design a NEW vertical 9:16 "POV Contemplativo" short video based ONLY on the historical facts of the documentary "${cleanTitle}".`,
    hint,
    `FORMAT (UNBREAKABLE):`,
    `- Exactly ${count} brisk, varied contemplative scenes of ~${sec} seconds each (~${effectiveTotalSec} s effective total, always >= ${POV_CONTEMPLATIVE_MIN_EFFECTIVE_SEC} s) — shorter cuts and richer progression, NEVER long static drags.`,
    `- NO voice narration, NO music, NO subtitles, NO end notice/CTA, NO channel slogan.`,
    `- ONE single opening text ("openingText", English, max 160 chars, shown for ~${POV_CONTEMPLATIVE_TITLE_SEC} s at 0:00 describing the place/date/tension). If an exact day is uncertain in the facts, write only month/year.`,
    `- Camera is strictly first-person eye-level (natural walking/observing POV, NO violent pans or impossible angles).`,
    `- Scene 1 MUST be the strongest visual hook (since there is no voice).`,
    `- RICH INTERACTIONS (MANDATORY): At least ${minInteractions} of the ${count} scenes MUST feature a concrete, tangible first-person or gesture-only interaction with people or objects (e.g. pushing open a heavy wooden latch, receiving a folded paper/coin/lantern, stepping aside as a loaded cart passes, lifting a clay cup, nodding to a guard who waves you through, touching wet stone/rope/parchment). Still ZERO intelligible spoken words.`,
    `- Hands may appear naturally during interactions, with consistent skin tone and period sleeve fabric across all scenes.`,
    `- DISTINCT PER-SCENE DIEGETIC AUDIO (CRITICAL): Every single scene MUST define 2-3 specific, action-synced local foley sounds unique to that shot (e.g. "crujido de puerta de madera al abrirse, pasos sobre adoquín húmedo y tintineo de llaves" vs "chisporroteo de leña, golpe seco de taza de barro sobre mesa y roce de lino"). NEVER repeat the same generic wind/sea hiss or flat ambient noise bed across consecutive scenes — each cut must bring a distinct acoustic shift tied to what happens on screen.`,
    `- All ${count} scenes share the EXACT same place, historical period, weather, architecture, and a coherent single-day light arc (e.g. dawn to dusk).`,
    `- Zero modern objects, zero violence/blood/disasters, zero text/signs/watermarks inside images.`,
    `- Mark the single hardest/riskiest scene (e.g. hands handing an object) with "risky": true and set "riskyFirst" to its scene number.`,
    `- Every image and motion prompt MUST be completely NEW (never repeat any shot from the documentary).`,
    `Return ONLY valid JSON (no markdown, no commentary):`,
    `{"povContemplative":{"place":"...","dayArc":"...","openingText":"...","openingTextSec":4.6,"sceneSec":${sec},"riskyFirst":3,"scenes":[{"n":1,"image":"English 25-45 words, vertical 9:16 opening frame, period-accurate","motion":"English 12-25 words, natural POV motion with concrete physical/gesture action, no speech","interaction":"Short Spanish description of physical/gesture interaction (or No)","hasPeople":false,"sound":"Spanish description of 2-3 distinct action-synced diegetic foley sounds for THIS scene (no generic wind/hiss bed)","risky":false}]}}`,
    `DOCUMENTARY FACTS (do NOT repeat wording or framing): ${cleanSummary || cleanTitle}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function extractJsonObject(text: string): any {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Gemini devolvió una respuesta vacía.');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {}
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  throw new Error('No se encontró JSON válido en la respuesta de Gemini.');
}

export function parseContemplativeRecipeAnswer(
  text: string,
  prevRecipe: PovContemplativeRecipe | null = null,
  now = Date.now()
): PovContemplativeRecipe {
  const parsed = extractJsonObject(text);
  const payload = parsed?.povContemplative ?? parsed;
  return normalizeContemplativeRecipe(payload, prevRecipe, now);
}

export function buildContemplativeMotionPrompt(
  scene: Pick<PovContemplativeScene, 'motion' | 'sound'> & { interaction?: string }
): string {
  const motion = oneLine(scene.motion, 700);
  const sound = oneLine(scene.sound, 260);
  const interaction = oneLine(scene.interaction, 260);
  const hasInteraction = Boolean(interaction && !/^(no|ningun[ao]?|none|-)$/i.test(interaction));
  const interactionPart = hasInteraction
    ? ` Visible wordless physical/gesture interaction: ${interaction}.`
    : '';
  return `${motion}${interactionPart} Distinct action-synced diegetic foley for this scene only: ${sound} (crisp, natural local sounds tied to the visible action; NO generic continuous wind/hiss white-noise bed). NO spoken words, NO intelligible speech, NO narration, NO music, NO singing, NO subtitles, NO on-screen text, NO logos.`.trim();
}

export function contemplativeScenePromptMark(
  scene: Pick<PovContemplativeScene, 'image' | 'motion' | 'sound'> & { interaction?: string }
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([oneLine(scene.image, 900), buildContemplativeMotionPrompt(scene)]))
    .digest('hex')
    .slice(0, 24);
}

export function buildClipAudioVisualReviewPrompt(scene: PovContemplativeScene, sceneSec?: number): string {
  const sec = Number.isFinite(Number(sceneSec)) && Number(sceneSec) > 0 ? Math.round(Number(sceneSec)) : POV_CONTEMPLATIVE_V2_SCENE_SEC;
  const hasInteraction = Boolean(scene.interaction && !/^(no|ningun[ao]?|none|-)$/i.test(scene.interaction.trim()));
  return [
    `Revisa con audio y video completos este clip de la escena ${scene.n} de «POV Contemplativo» (~${sec} s, vertical 9:16).`,
    `Debe contener sonido diegético propio y concreto de esta escena: "${scene.sound}" (NO un simple ruido blanco o zumbido genérico continuo).`,
    ...(hasInteraction ? [`Interacción esperada (sin hablar): "${scene.interaction}".`] : []),
    `Comprueba estrictamente:`,
    `1. ¿Se oye alguna voz hablada entendible o narración?`,
    `2. ¿Se oye música, melodía o canto?`,
    `3. ¿Aparecen subtítulos, textos, marcas de agua o logotipos incrustados en el video?`,
    `4. ¿Se ven manos/objetos deformados o saltos raros?`,
    `5. ¿El sonido coincide con la acción concreta de esta escena en lugar de sonar a ruido blanco/estático genérico?`,
    '',
    'Responde en español claro y termina EXACTAMENTE con estas 5 líneas (sin markdown):',
    'VEREDICTO | OK  (o AVISOS o MAL)',
    'VOZ | NO  (o SI)',
    'MUSICA | NO  (o SI)',
    'TEXTO_EXTRA | NO  (o SI)',
    'RESUMEN | una frase concreta sobre lo que se ve y se oye',
  ].join('\n');
}

export function parseClipAudioVisualReviewAnswer(
  text: string,
  meta: { n: number; videoMark: string; imageMark: string; promptMark: string; recipeVersion: number; now?: number }
): PovContemplativeClipReview {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let verdictCount = 0;
  let verdict: 'ok' | 'warn' | 'bad' = 'bad';
  let sawVoice = false;
  let sawMusic = false;
  let sawExtraText = false;
  let sawSummary = false;
  let hasVoice = true;
  let hasMusic = true;
  let hasExtraText = true;
  let summary = '';

  const parseBool = (raw: string): boolean | null => {
    const t = raw.trim().toUpperCase();
    if (/^(NO)\b/.test(t)) return false;
    if (/^(S[IÍ]|YES)\b/.test(t)) return true;
    return null;
  };

  for (const line of lines) {
    const clean = line.replace(/^[«"'*]+|[»"'*]+$/g, '').trim();
    const vm = /^VEREDICTO\s*[|:]\s*(OK|AVISOS?|WARN|MAL|BAD)\b/i.exec(clean);
    if (vm) {
      verdictCount += 1;
      const token = vm[1].toUpperCase();
      verdict = token === 'OK' ? 'ok' : token === 'MAL' || token === 'BAD' ? 'bad' : 'warn';
      continue;
    }
    const vox = /^VOZ\s*[|:]\s*(.+)$/i.exec(clean);
    if (vox) {
      const b = parseBool(vox[1]);
      if (b !== null) { sawVoice = true; hasVoice = b; }
      continue;
    }
    const mus = /^MUSICA\s*[|:]\s*(.+)$/i.exec(clean);
    if (mus) {
      const b = parseBool(mus[1]);
      if (b !== null) { sawMusic = true; hasMusic = b; }
      continue;
    }
    const txt = /^TEXTO_EXTRA\s*[|:]\s*(.+)$/i.exec(clean);
    if (txt) {
      const b = parseBool(txt[1]);
      if (b !== null) { sawExtraText = true; hasExtraText = b; }
      continue;
    }
    const sm = /^RESUMEN\s*[|:]\s*(.+)$/i.exec(clean);
    if (sm && sm[1].trim()) {
      sawSummary = true;
      summary = oneLine(sm[1], 300);
    }
  }

  const complete = verdictCount === 1 && sawVoice && sawMusic && sawExtraText && sawSummary;
  if (!complete) {
    return {
      n: meta.n,
      ok: false,
      verdict: 'bad',
      hasVoice,
      hasMusic,
      hasExtraText,
      summary: 'Revisión de clip incompleta o ambigua: repite la revisión de audio y contenido.',
      videoMark: meta.videoMark,
      imageMark: meta.imageMark,
      promptMark: meta.promptMark,
      recipeVersion: meta.recipeVersion,
      at: meta.now ?? Date.now(),
    };
  }
  const cleanAudioAndText = !hasVoice && !hasMusic && !hasExtraText;
  if (!cleanAudioAndText) verdict = 'bad';
  return {
    n: meta.n,
    ok: verdict === 'ok' && cleanAudioAndText,
    verdict,
    hasVoice,
    hasMusic,
    hasExtraText,
    summary,
    videoMark: meta.videoMark,
    imageMark: meta.imageMark,
    promptMark: meta.promptMark,
    recipeVersion: meta.recipeVersion,
    at: meta.now ?? Date.now(),
  };
}

export function isClipReviewValidFor(
  review: PovContemplativeClipReview | undefined | null,
  params: { videoMark: string; imageMark: string; promptMark: string; recipeVersion: number }
): boolean {
  if (!review) return false;
  if (!review.ok || review.verdict !== 'ok') return false;
  if (review.hasVoice || review.hasMusic || review.hasExtraText) return false;
  if (review.recipeVersion !== params.recipeVersion) return false;
  return Boolean(
    params.videoMark &&
    params.imageMark &&
    params.promptMark &&
    review.videoMark === params.videoMark &&
    review.imageMark === params.imageMark &&
    review.promptMark === params.promptMark
  );
}

/**
 * Explicit manual override gate for `POST /api/pov-contemplative/:docId/render` (`allowMinorWarn: true`).
 * Strictly accepts ONLY `verdict === 'warn'` with ZERO voice, ZERO music, ZERO extra text, and fresh
 * video/image/prompt/recipe marks. NEVER accepts `bad`, missing reviews, or audio/text violations.
 */
export function isClipReviewMinorWarnOverrideEligible(
  review: PovContemplativeClipReview | undefined | null,
  params: { videoMark: string; imageMark: string; promptMark: string; recipeVersion: number }
): boolean {
  if (!review) return false;
  if (review.verdict !== 'warn') return false;
  if (review.hasVoice !== false || review.hasMusic !== false || review.hasExtraText !== false) return false;
  if (review.recipeVersion !== params.recipeVersion) return false;
  return Boolean(
    params.videoMark &&
    params.imageMark &&
    params.promptMark &&
    review.videoMark === params.videoMark &&
    review.imageMark === params.imageMark &&
    review.promptMark === params.promptMark
  );
}

/** Hard attachment ceiling of Gemini web per message; batches > 10 are split automatically with Scene 1 anchor. */
export const POV_GROUP_REVIEW_MAX_ATTACHMENTS = 10;

export interface PovGroupReviewBatchPlan {
  batchIndex: number;
  totalBatches: number;
  anchorScenes: number[];
  targetScenes: number[];
  attachScenes: number[];
}

/**
 * Splits a POV Contemplative group image review into Gemini-web-safe batches (<= 10 attachments each).
 * - For <= 10 scenes: 1 single batch `[1..N]` (zero change for legacy 7-scene recipes).
 * - For 11..16+ scenes (POV v2): splits into <= 7 target scenes per batch and includes BOTH Scene 1
 *   AND the last scene of the previous batch as visual continuity anchors (Skeptic #2: checks the 7->8
 *   and 14->15 boundaries! E.g. 14 scenes -> Batch 1: [1..7] = 7, Batch 2: [1, 7, 8..14] = 9 <= 10).
 */
export function planPovGroupReviewBatches(sceneCount: number): PovGroupReviewBatchPlan[] {
  const count = Math.max(1, Math.floor(sceneCount));
  const all = Array.from({ length: count }, (_, i) => i + 1);
  if (count <= POV_GROUP_REVIEW_MAX_ATTACHMENTS) {
    return [{ batchIndex: 1, totalBatches: 1, anchorScenes: [], targetScenes: all, attachScenes: all }];
  }
  const chunkSize = 7;
  const chunks: number[][] = [];
  for (let i = 0; i < all.length; i += chunkSize) {
    chunks.push(all.slice(i, i + chunkSize));
  }
  return chunks.map((targetScenes, idx) => {
    const prevLast = idx > 0 ? chunks[idx - 1][chunks[idx - 1].length - 1] : null;
    const anchorScenes =
      idx > 0
        ? [...new Set([1, ...(prevLast ? [prevLast] : [])])].filter((n) => !targetScenes.includes(n)).sort((a, b) => a - b)
        : [];
    const attachScenes = [...anchorScenes, ...targetScenes];
    return {
      batchIndex: idx + 1,
      totalBatches: chunks.length,
      anchorScenes,
      targetScenes,
      attachScenes,
    };
  });
}

export function buildGroupImagesReviewPrompt(
  recipe: PovContemplativeRecipe,
  batch?: PovGroupReviewBatchPlan
): string {
  const count = povSceneCount(recipe);
  const attachScenes = batch ? batch.attachScenes : Array.from({ length: count }, (_, i) => i + 1);
  const anchorSet = new Set(batch?.anchorScenes || []);
  const numsList = attachScenes.join(', ');
  const sceneMap = new Map(recipe.scenes.map((s) => [s.n, s]));
  const list = attachScenes
    .map((n) => {
      const s = sceneMap.get(n);
      if (!s) return `Imagen ${n}: (sin descripción)`;
      const anchorTag = anchorSet.has(n) ? ' [REFERENCIA DE CONTINUIDAD DE TANDA ANTERIOR]' : '';
      return `Imagen ${s.n}${anchorTag}: ${s.image}${s.interaction && s.interaction !== 'No' ? ` (interacción: ${s.interaction})` : ''}`;
    })
    .join('\n');
  const isMulti = Boolean(batch && batch.totalBatches > 1);
  const headerLine = isMulti
    ? `Estás revisando la TANDA ${batch!.batchIndex} de ${batch!.totalBatches} (escenas ${batch!.targetScenes.join(', ')}${batch!.anchorScenes.length ? `, adjuntando primero ${batch!.anchorScenes.map((a) => `Escena ${a}`).join(' y ')} como referencia de continuidad visual` : ''}) de un video vertical 9:16 «POV Contemplativo» de ${count} escenas ambientado en: "${recipe.place}" (${recipe.dayArc}). Las ${attachScenes.length} imágenes adjuntas en este mensaje corresponden EN ORDEN a las escenas: ${numsList}.`
    : `Estás revisando las ${count} imágenes iniciales JUNTAS (en orden 1 a ${count}) de un video vertical 9:16 «POV Contemplativo» ambientado en: "${recipe.place}" (${recipe.dayArc}).`;
  const lightArcLine = isMulti
    ? `2. ¿El arco de luz / hora del día fluye de forma creíble entre las escenas adjuntas (${numsList})${batch!.anchorScenes.length ? ' y en la transición desde las referencias anteriores' : ''}?`
    : `2. ¿El arco de luz / hora del día fluye de forma creíble de la imagen 1 a la ${count}?`;
  return [
    headerLine,
    `Antes de animarlas, comprueba la coherencia visual DEL CONJUNTO:`,
    `1. ¿Pertenecen todas al MISMO lugar, arquitectura, clima y época histórica (sin saltos raros de ciudad ni edificios modernos)?`,
    lightArcLine,
    `3. ¿Las manos, mangas y vestuario (cuando aparecen) se ven compatibles entre sí y realistas?`,
    `4. ¿La imagen 1 es un gancho visual fuerte (recuerda que el video NO lleva voz ni música)?`,
    `5. ¿Hay texto colado, marcas de agua, objetos modernos o deformaciones graves en alguna?`,
    '',
    'Escenas adjuntas en este mensaje:',
    list,
    '',
    'Responde en español claro y termina EXACTAMENTE con estas 5 líneas (sin markdown):',
    `IMAGENES_VISTAS | ${numsList}`,
    'VEREDICTO | OK  (o AVISOS o MAL)',
    'INCONSISTENTES | ninguno  (o números separados por coma, ej: 3, 6)',
    'RESUMEN | una o dos frases',
    'NOTAS | detalles breves a vigilar antes de animar (o ninguna)',
  ].join('\n');
}

export function parseGroupImagesReviewAnswer(
  text: string,
  imageMarks: Record<string, string>,
  recipeVersion: number,
  now = Date.now(),
  expectedSceneCount?: number,
  expectedSceneNumbers?: readonly number[]
): PovContemplativeGroupReview {
  const inferredCount =
    typeof expectedSceneCount === 'number' &&
    expectedSceneCount >= POV_CONTEMPLATIVE_MIN_SCENES &&
    expectedSceneCount <= POV_CONTEMPLATIVE_MAX_SCENES
      ? expectedSceneCount
      : (() => {
          const markKeys = Object.keys(imageMarks || {}).length;
          return markKeys >= POV_CONTEMPLATIVE_MIN_SCENES && markKeys <= POV_CONTEMPLATIVE_MAX_SCENES
            ? markKeys
            : POV_CONTEMPLATIVE_SCENE_COUNT;
        })();
  // Skeptic #2: expand explicit numeric ranges (`8-12`, `8–12`, `8 a 12`, `8 to 12`) and reject malformed/out-of-range
  // scene specs fail-closed so `INCONSISTENTES | 8-12` never silently drops 9, 10, 11!
  const extractSceneNumsStrict = (raw: string): { nums: number[]; ambiguous: boolean } => {
    const set = new Set<number>();
    let ambiguous = false;
    const withoutRanges = raw.replace(/\b(\d+)\s*(?:-|–|—|\ba\b|\bal\b|\bto\b)\s*(\d+)\b/gi, (_m, aStr, bStr) => {
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > inferredCount || a > b) {
        ambiguous = true;
        return ' ';
      }
      for (let k = a; k <= b; k++) set.add(k);
      return ' ';
    });
    for (const m of withoutRanges.matchAll(/\b(\d+)\b/g)) {
      const n = Number(m[1]);
      if (!Number.isInteger(n) || n < 1 || n > inferredCount) {
        ambiguous = true;
      } else {
        set.add(n);
      }
    }
    return { nums: [...set].sort((a, b) => a - b), ambiguous };
  };
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let verdict: 'ok' | 'warn' | 'bad' = 'bad';
  let verdictCount = 0;
  let sawImagesSeen = false;
  let imagesSeen: number[] = [];
  let sawInconsistent = false;
  let inconsistentScenes: number[] = [];
  let sawAmbiguousNumbers = false;
  let sawSummary = false;
  let summary = '';
  let sawNotes = false;
  const notes: string[] = [];

  for (const line of lines) {
    const clean = line.replace(/^[«"'*]+|[»"'*]+$/g, '').trim();
    const imgLine = /^IMAGENES_VISTAS\s*[|:]\s*(.+)$/i.exec(clean);
    if (imgLine) {
      sawImagesSeen = true;
      const parsedNums = extractSceneNumsStrict(imgLine[1]);
      imagesSeen = parsedNums.nums;
      if (parsedNums.ambiguous) sawAmbiguousNumbers = true;
      continue;
    }
    const vm = /^VEREDICTO\s*[|:]\s*(OK|AVISOS?|WARN|MAL|BAD)\b/i.exec(clean);
    if (vm) {
      verdictCount += 1;
      const token = vm[1].toUpperCase();
      verdict = token === 'OK' ? 'ok' : token === 'MAL' || token === 'BAD' ? 'bad' : 'warn';
      continue;
    }
    const im = /^INCONSISTENTES\s*[|:]\s*(.+)$/i.exec(clean);
    if (im) {
      sawInconsistent = true;
      if (!/ningun/i.test(im[1])) {
        const parsedNums = extractSceneNumsStrict(im[1]);
        inconsistentScenes = parsedNums.nums;
        if (parsedNums.ambiguous || inconsistentScenes.length === 0) sawAmbiguousNumbers = true;
      } else {
        inconsistentScenes = [];
      }
      continue;
    }
    const sm = /^RESUMEN\s*[|:]\s*(.+)$/i.exec(clean);
    if (sm && sm[1].trim()) {
      sawSummary = true;
      summary = oneLine(sm[1], 360);
      continue;
    }
    const nm = /^NOTAS\s*[|:]\s*(.+)$/i.exec(clean);
    if (nm && nm[1].trim()) {
      sawNotes = true;
      if (!/ningun/i.test(nm[1])) notes.push(oneLine(nm[1], 360));
    }
  }

  const requiredNums =
    Array.isArray(expectedSceneNumbers) && expectedSceneNumbers.length > 0
      ? [...new Set(expectedSceneNumbers)].sort((a, b) => a - b)
      : Array.from({ length: inferredCount }, (_, i) => i + 1);
  // Skeptic #1: require EXACT equality between attached scenes and IMAGENES_VISTAS (reject hallucinated extra scenes)
  // AND reject any INCONSISTENTES number that was not attached in this batch!
  const sawExactExpected =
    imagesSeen.length === requiredNums.length && requiredNums.every((n, idx) => imagesSeen[idx] === n);
  const inconsistentOutsideBatch = inconsistentScenes.some((n) => !requiredNums.includes(n));
  if (
    verdictCount !== 1 ||
    !sawImagesSeen ||
    !sawExactExpected ||
    !sawInconsistent ||
    inconsistentOutsideBatch ||
    sawAmbiguousNumbers ||
    !sawSummary ||
    !sawNotes
  ) {
    return {
      ok: false,
      verdict: 'bad',
      summary: `La respuesta de Gemini llegó incompleta, ambigua o con escenas distintas a las adjuntas (${requiredNums.join(', ')}): repite la revisión conjunta.`,
      imagesSeen,
      inconsistentScenes,
      notes,
      imageMarks,
      recipeVersion,
      at: now,
    };
  }
  if (inconsistentScenes.length > 0 && verdict === 'ok') {
    verdict = 'warn';
  }
  const ok = verdict === 'ok' && inconsistentScenes.length === 0;
  return {
    ok,
    verdict,
    summary,
    imagesSeen,
    inconsistentScenes,
    notes,
    imageMarks,
    recipeVersion,
    at: now,
  };
}

/** Merges multiple Gemini batch reviews (used when POV Contemplativo has > 10 scenes) into one fail-closed group verdict. */
export function mergePovGroupReviewBatches(
  batchReviews: readonly PovContemplativeGroupReview[],
  imageMarks: Record<string, string>,
  recipeVersion: number,
  now: number,
  sceneCount: number
): PovContemplativeGroupReview {
  const seenSet = new Set<number>();
  const inconsistentSet = new Set<number>();
  const notesSet = new Set<string>();
  const summaries: string[] = [];
  let worst: 'ok' | 'warn' | 'bad' = batchReviews.length > 0 ? 'ok' : 'bad';
  for (let i = 0; i < batchReviews.length; i++) {
    const r = batchReviews[i];
    for (const n of r.imagesSeen || []) seenSet.add(n);
    for (const n of r.inconsistentScenes || []) inconsistentSet.add(n);
    for (const note of r.notes || []) if (note.trim()) notesSet.add(note.trim());
    if (r.summary) summaries.push(batchReviews.length > 1 ? `Tanda ${i + 1}: ${r.summary}` : r.summary);
    if (r.verdict === 'bad' || !r.imagesSeen?.length) worst = 'bad';
    else if (r.verdict === 'warn' && worst === 'ok') worst = 'warn';
  }
  const imagesSeen = [...seenSet].sort((a, b) => a - b);
  const inconsistentScenes = [...inconsistentSet].sort((a, b) => a - b);
  const allSeen = Array.from({ length: sceneCount }, (_, i) => i + 1).every((n) => seenSet.has(n));
  if (!allSeen) worst = 'bad';
  if (inconsistentScenes.length > 0 && worst === 'ok') worst = 'warn';
  const ok = worst === 'ok' && inconsistentScenes.length === 0 && allSeen;
  return {
    ok,
    verdict: worst,
    summary: oneLine(
      !allSeen
        ? `Revisión incompleta: solo se confirmaron ${imagesSeen.length} de ${sceneCount} imágenes (${summaries.join(' | ')}).`
        : summaries.join(' | '),
      480
    ),
    imagesSeen,
    inconsistentScenes,
    notes: [...notesSet],
    imageMarks,
    recipeVersion,
    at: now,
  };
}

export function isGroupReviewValidFor(
  review: PovContemplativeGroupReview | null,
  recipe: PovContemplativeRecipe | null,
  currentMarks: Record<string, string>
): boolean {
  if (!review || !recipe) return false;
  if (!review.ok || review.verdict !== 'ok') return false;
  if (Array.isArray(review.inconsistentScenes) && review.inconsistentScenes.length > 0) return false;
  const count = povSceneCount(recipe);
  if (!Array.isArray(review.imagesSeen) || !Array.from({ length: count }, (_, i) => i + 1).every((n) => review.imagesSeen.includes(n))) return false;
  if (review.recipeVersion !== recipe.version) return false;
  for (let n = 1; n <= count; n++) {
    const k = String(n);
    const cur = currentMarks[k];
    if (!cur || review.imageMarks[k] !== cur) return false;
  }
  return true;
}

/**
 * Returns true when Gemini group review ALREADY ran against this exact `recipe.version` and
 * all 7 current image marks, and the result was NOT a clean `ok` (i.e. `warn`, `bad`, or inconsistent).
 * Used to keep a strict manual gate and prevent infinite auto-review loops.
 */
export function hasUnapprovedGroupReviewForCurrentImages(
  review: PovContemplativeGroupReview | null,
  recipe: PovContemplativeRecipe | null,
  currentMarks: Record<string, string>
): boolean {
  if (!review || !recipe) return false;
  if (isGroupReviewValidFor(review, recipe, currentMarks)) return false;
  if (review.recipeVersion !== recipe.version) return false;
  const count = povSceneCount(recipe);
  for (let n = 1; n <= count; n++) {
    const k = String(n);
    const cur = currentMarks[k];
    if (!cur || review.imageMarks?.[k] !== cur) return false;
  }
  return true;
}

/**
 * Canonical allowlist of independent reviewers who NEVER generate POV opening images.
 * Rejects arbitrary strings ("123", "Viral Clips 2", "Generador principal") fail-closed.
 */
const INDEPENDENT_POV_REVIEWER_RE =
  /^(?:video\s+auditor|continuity\s+director|historiador|skeptic|raydel|despachador(?:\s+(?:agy|antigravity|claude))?)(?:\s*\([^)]{1,40}\))?$/i;

/**
 * Returns true ONLY for a recognized independent reviewer identity (never the image generator
 * and never arbitrary unverified strings).
 */
export function isIndependentPovReviewer(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const clean = raw.trim();
  if (clean.length < 3 || clean.length > 120) return false;
  return INDEPENDENT_POV_REVIEWER_RE.test(clean);
}

/**
 * Normalizes and validates a strict scene-number list (`1..7`, finite integers, sorted unique).
 * When `rejectDuplicates` is true, any duplicate entry causes rejection (`null`).
 */
function normalizeStrictSceneNumberList(
  raw: unknown,
  opts: { rejectDuplicates?: boolean; maxScene?: number } = {}
): number[] | null {
  if (!Array.isArray(raw)) return null;
  const maxScene = opts.maxScene ?? POV_CONTEMPLATIVE_MAX_SCENES;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > maxScene) {
      return null;
    }
    if (out.includes(item)) {
      if (opts.rejectDuplicates) return null;
      continue;
    }
    out.push(item);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Despachador 12/30/2026 12:05 PM + 01/01/2027 7:27 AM:
 * - Default (`allowMinorInconsistent` false/omitted): a `warn` group review with ZERO `inconsistentScenes`,
 *   all images seen, and matching SHA-256 marks + `recipeVersion` is eligible for explicit confirmation.
 * - With `{ allowMinorInconsistent: true }`: a `warn` group review WITH minor `inconsistentScenes` (`1..N`)
 *   is eligible ONLY for an explicit audited override carrying an independent `reviewedBy`, exact
 *   `approvedInconsistentScenes`, non-empty `reason`, and matching `confirmedReviewAt`.
 * - A `bad` (fail) verdict is NEVER eligible for override.
 */
export function isGroupReviewWarnEligibleFor(
  review: PovContemplativeGroupReview | null,
  recipe: PovContemplativeRecipe | null,
  currentMarks: Record<string, string>,
  opts: { allowMinorInconsistent?: boolean } = {}
): boolean {
  if (!review || !recipe) return false;
  if (review.verdict !== 'warn') return false;
  const count = povSceneCount(recipe);
  // Skeptic #3: require inconsistentScenes to be an explicit array of valid scene integers
  const normalizedInconsistent = normalizeStrictSceneNumberList(review.inconsistentScenes, { maxScene: count });
  if (!normalizedInconsistent) return false;
  if (!opts.allowMinorInconsistent && normalizedInconsistent.length > 0) return false;
  if (!Array.isArray(review.imagesSeen) || !Array.from({ length: count }, (_, i) => i + 1).every((n) => review.imagesSeen.includes(n))) return false;
  if (review.recipeVersion !== recipe.version) return false;
  for (let n = 1; n <= count; n++) {
    const k = String(n);
    const cur = currentMarks[k];
    if (!cur || review.imageMarks[k] !== cur) return false;
  }
  return true;
}

export function isGroupReviewApprovedWithOverride(
  review: PovContemplativeGroupReview | null,
  override: PovContemplativeGroupWarnOverride | null | undefined,
  recipe: PovContemplativeRecipe | null,
  currentMarks: Record<string, string>
): boolean {
  if (isGroupReviewValidFor(review, recipe, currentMarks)) return true;
  if (!override || !review || !recipe) return false;
  if (override.reviewAt !== review.at) return false;
  if (override.recipeVersion !== recipe.version) return false;
  // Skeptic #2: require real strings (never String({}) -> "[object Object]")
  if (typeof override.by !== 'string' || typeof override.reason !== 'string') return false;
  if (!override.by.trim() || override.reason.trim().length < 10) return false;

  const count = povSceneCount(recipe);
  const reviewInconsistent = normalizeStrictSceneNumberList(review.inconsistentScenes, { maxScene: count });
  if (!reviewInconsistent) return false;
  if (reviewInconsistent.length === 0) {
    return isGroupReviewWarnEligibleFor(review, recipe, currentMarks);
  }
  // Minor inconsistentScenes override: strictly `warn` (never `bad`), independent `reviewedBy`, and exact scene list match.
  if (!isGroupReviewWarnEligibleFor(review, recipe, currentMarks, { allowMinorInconsistent: true })) return false;
  if (!isIndependentPovReviewer(override.reviewedBy)) return false;
  const approved = normalizeStrictSceneNumberList(override.approvedInconsistentScenes, { rejectDuplicates: true, maxScene: count });
  if (!approved || approved.length !== reviewInconsistent.length) return false;
  return reviewInconsistent.every((n, i) => approved[i] === n);
}

// ---------------------------------------------------------------------------
// FFmpeg probe, validation & wordless contemplative assembly
// ---------------------------------------------------------------------------

export function resolveContemplativeFfmpegBin(explicit?: string): string {
  const candidates = [
    explicit || '',
    String(ffmpegStatic || ''),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

export function resolveContemplativeFontFile(): string {
  const candidates = [
    '/System/Library/Fonts/Supplemental/Georgia.ttf',
    '/System/Library/Fonts/Supplemental/Times New Roman.ttf',
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

function escFilterPath(p: string): string {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\\\''");
}

function execFileStderr(bin: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err: any, _stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stderr: String(stderr || '') });
    });
  });
}

export async function probeContemplativeClip(ffmpegBin: string, file: string): Promise<PovContemplativeClipProbe> {
  if (!file || !fs.existsSync(file)) {
    return { exists: false, seconds: 0, width: 0, height: 0, hasAudio: false };
  }
  const r = await execFileStderr(ffmpegBin, ['-hide_banner', '-nostdin', '-i', file], 30_000);
  const dm = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const seconds = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
  const vm = r.stderr.match(/Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
  const width = vm ? Number(vm[1]) : 0;
  const height = vm ? Number(vm[2]) : 0;
  const hasAudio = /Stream #[^\n]*Audio:/.test(r.stderr);
  return { exists: true, seconds: Math.round(seconds * 100) / 100, width, height, hasAudio };
}

export function validateContemplativeClip(
  probe: PovContemplativeClipProbe,
  minSec = POV_CONTEMPLATIVE_MIN_SCENE_SEC,
  opts: { requireAudio?: boolean } = {}
): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!probe.exists) {
    return { ok: false, errors: ['Falta el archivo de video.'], warnings };
  }
  if (!probe.width || !probe.height) {
    errors.push('No se pudo leer la resolución del video.');
  } else if (probe.height <= probe.width) {
    errors.push(`No es vertical 9:16 (${probe.width}x${probe.height}).`);
  }
  if (probe.seconds < minSec) {
    errors.push(`Dura ${probe.seconds.toFixed(1)} s (mínimo ${minSec.toFixed(1)} s).`);
  }
  if (!probe.hasAudio) {
    if (opts.requireAudio) {
      errors.push('No trae pista de sonido propio (POV v2 exige audio diegético en cada escena).');
    } else {
      warnings.push('No trae pista de sonido ambiente; se usará silencio en ese tramo.');
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function wrapOpeningText(text: string, maxChars = 30): string {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= maxChars) cur += ` ${w}`;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

export interface ContemplativeFfmpegPlan {
  args: string[];
  filterComplex: string;
  totalDurationSec: number;
  drawtextCount: number;
}

/**
 * Pure FFmpeg plan builder for POV Contemplativo:
 * - ONLY the 7 scene videos (ZERO voice, ZERO music, ZERO subtitles, ZERO CTA, ZERO logo).
 * - ONE single drawtext overlay strictly at `[0, openingTextSec]`.
 * - Smooth `xfade` + `acrossfade` between consecutive scenes (injects `anullsrc` if a scene lacks audio).
 */
export function buildContemplativeFfmpegPlan(opts: {
  clips: Array<{ filePath: string; hasAudio: boolean; durationSec?: number }>;
  openingText: string;
  openingTextFilePath: string;
  openingTextSec?: number;
  fontFilePath?: string;
  sceneSec?: number;
  crossfadeSec?: number;
  width?: number;
  height?: number;
  fps?: number;
}): ContemplativeFfmpegPlan {
  if (opts.clips.length < POV_CONTEMPLATIVE_MIN_SCENES || opts.clips.length > POV_CONTEMPLATIVE_MAX_SCENES) {
    throw new Error(
      `Se necesitan entre ${POV_CONTEMPLATIVE_MIN_SCENES} y ${POV_CONTEMPLATIVE_MAX_SCENES} clips para montar POV Contemplativo.`
    );
  }
  const W = opts.width ?? POV_CONTEMPLATIVE_WIDTH;
  const H = opts.height ?? POV_CONTEMPLATIVE_HEIGHT;
  const fps = opts.fps ?? POV_CONTEMPLATIVE_FPS;
  const targetSceneSec =
    opts.sceneSec ?? (opts.clips.length >= 10 ? POV_CONTEMPLATIVE_V2_SCENE_SEC : POV_CONTEMPLATIVE_SCENE_SEC);
  const fade = povCrossfadeSec(opts.clips.length, opts.crossfadeSec);
  // Raydel 12/31: opening card must stay SOLID/STILL for at least 4.0 s NOT counting fade-in (0.4 s) or fade-out (0.6 s).
  const rawOpeningSec = Number(opts.openingTextSec);
  const solidTextSec = Math.max(
    POV_CONTEMPLATIVE_TITLE_SEC,
    Math.min(8, Number.isFinite(rawOpeningSec) && rawOpeningSec > 0 ? rawOpeningSec : 4.6)
  );

  const durations = opts.clips.map((c) => {
    const raw = Number(c.durationSec);
    return Number.isFinite(raw) && raw > 0 ? Math.min(targetSceneSec, raw) : targetSceneSec;
  });

  const args: string[] = [];
  for (const c of opts.clips) {
    args.push('-i', c.filePath);
  }

  const filters: string[] = [];
  for (let i = 0; i < opts.clips.length; i++) {
    const d = durations[i];
    filters.push(
      `[${i}:v]trim=0:${d.toFixed(3)},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${fps},format=yuv420p[v${i}]`
    );
    if (opts.clips[i].hasAudio) {
      // POV v2 (01/01/2027): process each scene's diegetic foley individually (gentle rumble highpass +
      // broadband hiss denoise + clean peak limiter) and DO NOT apply global loudnorm across the merged track
      // so quiet floors are never pumped up into a single continuous white-noise wall.
      filters.push(
        `[${i}:a]atrim=0:${d.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,highpass=f=65,afftdn=nr=10:nf=-32,alimiter=limit=0.89[a${i}]`
      );
    } else {
      filters.push(
        `anullsrc=r=48000:cl=stereo,atrim=0:${d.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`
      );
    }
  }

  // Chain video (xfade) and per-scene diegetic audio (short acrossfade) in lockstep
  let curV = 'v0';
  let curA = 'a0';
  let timelineLen = durations[0];
  for (let i = 1; i < opts.clips.length; i++) {
    const nextV = `vx${i}`;
    const nextA = `ax${i}`;
    const effectiveFade = Math.min(fade, Math.max(0.05, Math.min(durations[i - 1], durations[i]) * 0.25));
    const offset = Math.max(0, timelineLen - effectiveFade);
    filters.push(`[${curV}][v${i}]xfade=transition=fade:duration=${effectiveFade.toFixed(3)}:offset=${offset.toFixed(3)}[${nextV}]`);
    filters.push(`[${curA}][a${i}]acrossfade=d=${effectiveFade.toFixed(3)}:c1=tri:c2=tri[${nextA}]`);
    curV = nextV;
    curA = nextA;
    timelineLen = offset + durations[i];
  }

  const fadeOutStart = Math.max(0.5, timelineLen - 0.8);
  filters.push(
    `[${curA}]afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.8[aout]`
  );

  // EXACTLY ONE text overlay: opening card with >= 4.0 s SOLID/STILL (not counting 0.4 s fade-in / 0.6 s fade-out)
  // and centered text with symmetric horizontal & vertical box padding (Video Auditor #18 v1 fix).
  const fontSize = Math.round(W * 0.044);
  const fadeInTxt = 0.4;
  const fadeOutTxt = 0.6;
  const solidStart = fadeInTxt;
  const solidEnd = solidStart + solidTextSec;
  const totalEnd = solidEnd + fadeOutTxt;
  const padV = Math.max(18, Math.round(W * 0.026));
  const padH = Math.max(28, Math.round(W * 0.042));
  const alphaExpr = `if(lt(t,${solidStart.toFixed(3)}),t/${fadeInTxt.toFixed(3)},if(lt(t,${solidEnd.toFixed(3)}),1,if(lt(t,${totalEnd.toFixed(3)}),(${totalEnd.toFixed(3)}-t)/${fadeOutTxt.toFixed(3)},0)))`;
  const fontPart = opts.fontFilePath ? `fontfile='${escFilterPath(opts.fontFilePath)}':` : '';
  filters.push(
    `[${curV}]drawtext=${fontPart}textfile='${escFilterPath(opts.openingTextFilePath)}':reload=0:expansion=none:fontsize=${fontSize}:fontcolor=white:text_align=C:line_spacing=${Math.round(fontSize * 0.32)}:borderw=3:bordercolor=black@0.75:shadowx=2:shadowy=3:shadowcolor=black@0.65:box=1:boxcolor=black@0.38:boxborderw=${padV}|${padH}:x=(w-text_w)/2:y=(h-text_h)*0.40:alpha='${alphaExpr}':enable='between(t,0,${totalEnd.toFixed(3)})'[vout]`
  );

  const filterComplex = filters.join(';');
  args.push(
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart'
  );

  return {
    args,
    filterComplex,
    totalDurationSec: Math.round(timelineLen * 100) / 100,
    drawtextCount: 1,
  };
}

export async function renderContemplativeVideo(opts: {
  outputDir: string;
  clips: Array<{ filePath: string; hasAudio: boolean; durationSec?: number }>;
  openingText: string;
  openingTextSec?: number;
  ffmpegBin?: string;
  fontFilePath?: string;
  sceneSec?: number;
  crossfadeSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  recipeVersion: number;
  now?: () => number;
}): Promise<PovContemplativeRenderMeta> {
  const ffmpeg = resolveContemplativeFfmpegBin(opts.ffmpegBin);
  const fontFile = opts.fontFilePath !== undefined ? opts.fontFilePath : resolveContemplativeFontFile();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-'));
  const textFile = path.join(tmpDir, 'opening.txt');
  const tmpOut = path.join(opts.outputDir, `.render_${process.pid}_${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    fs.writeFileSync(textFile, wrapOpeningText(opts.openingText, 30), 'utf8');
    const plan = buildContemplativeFfmpegPlan({
      clips: opts.clips,
      openingText: opts.openingText,
      openingTextFilePath: textFile,
      openingTextSec: opts.openingTextSec,
      fontFilePath: fontFile,
      sceneSec: opts.sceneSec,
      crossfadeSec: opts.crossfadeSec,
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
    });
    const res = await execFileStderr(ffmpeg, ['-hide_banner', '-y', ...plan.args, tmpOut], 10 * 60 * 1000);
    if (res.code !== 0 || !fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 10_000) {
      throw new Error(`Falló el montaje FFmpeg: ${res.stderr.slice(-400)}`);
    }
    const probe = await probeContemplativeClip(ffmpeg, tmpOut);
    if (!probe.exists || probe.height <= probe.width) {
      throw new Error('El video montado no salió en vertical 9:16 válido.');
    }
    const published = publishExclusiveVersionFile(opts.outputDir, tmpOut);
    return {
      version: published.version,
      fileName: published.fileName,
      filePath: published.filePath,
      fileSha256: sha256File(published.filePath),
      durationSec: probe.seconds || plan.totalDurationSec,
      width: probe.width,
      height: probe.height,
      audioStream: probe.hasAudio,
      renderedAt: (opts.now || Date.now)(),
      recipeVersion: opts.recipeVersion,
    };
  } finally {
    try {
      fs.rmSync(tmpOut, { force: true });
    } catch {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

export function buildContemplativeColaSummary(
  state: PovContemplativeState,
  docTitle: string,
  techReview: ShortReviewResult | null,
  viewerReview: ViewerReviewResult | null,
  opts?: { techMatchesCurrent?: boolean; viewerMatchesCurrent?: boolean }
): string {
  const latest = state.renders[state.renders.length - 1] || null;
  if (!latest || !state.recipe) return '';
  const techValid = Boolean(techReview && techReview.status === 'done' && (opts?.techMatchesCurrent ?? (Boolean(latest.fileSha256) && techReview.fileSha256 === latest.fileSha256)));
  const viewerValid = Boolean(viewerReview && viewerReview.status === 'done' && (opts?.viewerMatchesCurrent ?? (Boolean(latest.fileSha256) && viewerReview.fileSha256 === latest.fileSha256)));
  const techLine = techValid && techReview
    ? `Técnica Gemini: ${techReview.score ?? 's/n'}/10 (${techReview.verdict || 'sin veredicto'})`
    : 'Técnica Gemini: pendiente para esta versión';
  const viewerLine = viewerValid && viewerReview
    ? `Espectador: ${viewerReview.score ?? 's/n'}/10`
    : 'Espectador: pendiente para esta versión';
  return [
    `POV Contemplativo — ${docTitle || state.docId} (${state.recipe.place})`,
    `Texto inicial: «${state.recipe.openingText}»`,
    `Archivo: ${latest.fileName} (${latest.width}x${latest.height}, ${latest.durationSec.toFixed(1)} s, sin voz ni música, solo ambiente)`,
    `${techLine} | ${viewerLine}`,
    `Estado: Pendiente de OK de Raydel antes de publicar.`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Express Routes
// ---------------------------------------------------------------------------

export const POV_CONTEMPLATIVE_QUEUE_CLIP_ID = '__pov_contemplative__';

export interface PovContemplativeQueueCandidate {
  docId: string;
  baseAt: number;
  recipeVersion: number;
  label: string;
  pendingCount: number;
  hasPeoplePending: boolean;
  isRunning: boolean;
  alreadyMountedForBaseAt: boolean;
  /** True when the documentary folder on this Mac could not be resolved yet (e.g. startup/iCloud warmup). */
  dirUnavailable?: boolean;
  /** Opening image scene numbers missing on disk that the queue can auto-generate before animating. */
  needsAutoImages?: number[];
  /** True when all 7 opening images exist but have not yet been group-reviewed for the current recipe/marks. */
  needsAutoGroupReview?: boolean;
  notReadyReason?: string;
}

export interface PovContemplativeQueueController {
  inspectForQueue: (docId: string) => Promise<PovContemplativeQueueCandidate | null>;
  inspectForQueueSync: (docId: string) => PovContemplativeQueueCandidate | null;
  launchScenesForQueue: (
    docId: string,
    engine: PovContemplativeEngine,
    baseAt: number,
    opts?: { only?: number[]; what?: 'review'; vidsQuotaExhausted?: boolean; manualFlowPeopleOverride?: boolean }
  ) => Promise<
    | { ok: true; waitCompletion: Promise<{ ok: boolean; error?: string; nonRetryable?: boolean }> }
    | { ok: false; error: string; retryable?: boolean; deferred?: boolean }
  >;
  stopForQueue: (docId: string) => void;
}

export function registerPovContemplativeRoutes(app: any, deps: PovContemplativeRouteDeps): PovContemplativeQueueController {
  const nowFn = deps.now || Date.now;
  const jobs = new Map<string, PovContemplativeJob>();
  const activeGroupReviews = new Map<string, number>();
  const activeGroupReviewPromises = new Map<string, Promise<void>>();
  const groupReviewSeq = new Map<string, number>();
  const activeClipReviews = new Set<string>();
  let renderingDocId = '';

  const stateFileFor = (docId: string): string =>
    path.join(deps.storeDir, 'pov-contemplative', docId, 'state.json');

  const techResultFileFor = (docId: string): string =>
    path.join(deps.storeDir, 'pov-contemplative', docId, 'review_technical.json');

  const viewerResultFileFor = (docId: string): string =>
    path.join(deps.storeDir, 'viewer-review', 'results', 'pov_contemplative', docId, 'pov.json');

  const loadState = (docId: string): PovContemplativeState => {
    const raw = readJsonSafe(stateFileFor(docId));
    if (raw && raw.docId === docId) {
      return {
        docId,
        recipe: raw.recipe || null,
        groupReview: raw.groupReview || null,
        groupWarnOverride: raw.groupWarnOverride && typeof raw.groupWarnOverride === 'object' ? raw.groupWarnOverride : null,
        animatedImageMarks: raw.animatedImageMarks && typeof raw.animatedImageMarks === 'object' ? raw.animatedImageMarks : {},
        clipReviews: raw.clipReviews && typeof raw.clipReviews === 'object' ? raw.clipReviews : {},
        renders: Array.isArray(raw.renders) ? raw.renders : [],
        updatedAt: Number(raw.updatedAt) || 0,
      };
    }
    return { docId, recipe: null, groupReview: null, groupWarnOverride: null, animatedImageMarks: {}, clipReviews: {}, renders: [], updatedAt: 0 };
  };

  const saveState = (st: PovContemplativeState): void => {
    st.updatedAt = nowFn();
    writeJsonAtomic(stateFileFor(st.docId), st);
  };

  const guard = (req: any, res: any): boolean => {
    if (deps.authorize(req)) return true;
    res.status(401).json({ ok: false, error: 'Acceso no autorizado.' });
    return false;
  };

  const requireDoc = (req: any, res: any): { docId: string; doc: any } | null => {
    const docId = String(req.params?.docId || '').trim();
    if (!isSafeDocId(docId)) {
      res.status(400).json({ ok: false, error: 'docId inválido.' });
      return null;
    }
    const doc = deps.getDoc(docId);
    if (!doc) {
      res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
      return null;
    }
    return { docId, doc };
  };

  const getContemplativeDir = (docId: string, create = false): { root: string; dir: string; outputDir: string } | { error: string; status: number } => {
    const folder = deps.docFolderOf(docId);
    if (!folder) return { status: 409, error: 'No se encontró la carpeta del documental en esta Mac.' };
    const viralRoot = path.join(folder, '07_Viral_Clips');
    const dir = path.join(viralRoot, POV_CONTEMPLATIVE_FOLDER);
    const outputDir = path.join(dir, 'output');
    if (create) {
      try {
        ensureSafeDirectoryChain(folder, viralRoot);
        ensureSafeDirectoryChain(viralRoot, dir);
        ensureSafeDirectoryChain(dir, outputDir);
      } catch (err: any) {
        return { status: 403, error: err?.message || 'Ruta de salida insegura.' };
      }
    }
    return { root: folder, dir, outputDir };
  };

  /** Unified image fingerprint format matching `runPovShots` (`sceneFileMark`). */
  const readImageMarks = (dir: string, count = POV_CONTEMPLATIVE_SCENE_COUNT): Record<string, string> => {
    const marks: Record<string, string> = {};
    for (let n = 1; n <= count; n++) {
      const f = path.join(dir, sceneImageFileName(n));
      if (isRegularFileConfined(dir, f)) {
        const m = sceneFileMark(f);
        if (m) marks[String(n)] = m;
      }
    }
    return marks;
  };

  const buildPayload = async (docId: string, doc: any) => {
    const state = loadState(docId);
    const sceneCount = povSceneCount(state.recipe);
    const dirs = getContemplativeDir(docId, false);
    const hasDir = !('error' in dirs);
    const ffmpeg = resolveContemplativeFfmpegBin(deps.ffmpegBin ? deps.ffmpegBin() : undefined);
    const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
    const requireAudio = sceneCount >= 10;
    const imageMarks = hasDir ? readImageMarks(dirs.dir, sceneCount) : {};
    const scenesStatus = [];
    for (let n = 1; n <= sceneCount; n++) {
      const imgExists = Boolean(imageMarks[String(n)]);
      const vidFile = hasDir ? path.join(dirs.dir, sceneVideoFileName(n)) : '';
      const vidSafe = Boolean(hasDir && isRegularFileConfined(dirs.dir, vidFile));
      const probe = vidSafe
        ? await probeContemplativeClip(ffmpeg, vidFile)
        : { exists: false, seconds: 0, width: 0, height: 0, hasAudio: false };
      const check = vidSafe ? validateContemplativeClip(probe, minSec, { requireAudio }) : { ok: false, errors: ['Falta el video.'], warnings: [] };
      const vidMark = vidSafe && probe.exists ? sceneFileMark(vidFile) : '';
      const sceneDef = state.recipe?.scenes.find((s) => s.n === n) || null;
      const clipReview = state.clipReviews[String(n)] || null;
      const clipReviewValid = Boolean(
        sceneDef &&
        state.recipe &&
        vidMark &&
        imageMarks[String(n)] &&
        isClipReviewValidFor(clipReview, {
          videoMark: vidMark,
          imageMark: imageMarks[String(n)],
          promptMark: contemplativeScenePromptMark(sceneDef),
          recipeVersion: state.recipe.version,
        })
      );
      scenesStatus.push({
        n,
        hasImage: imgExists,
        imageFile: imgExists ? sceneImageFileName(n) : null,
        imageMark: imageMarks[String(n)] || '',
        hasVideo: vidSafe && probe.exists,
        videoFile: vidSafe && probe.exists ? sceneVideoFileName(n) : null,
        probe,
        valid: check.ok,
        clipReview,
        clipReviewValid,
        errors: check.errors,
        warnings: check.warnings,
      });
    }
    const groupReviewValid = isGroupReviewApprovedWithOverride(state.groupReview, state.groupWarnOverride, state.recipe, imageMarks);
    const techReview = deps.readShortReviewResult
      ? deps.readShortReviewResult(techResultFileFor(docId))
      : (readJsonSafe(techResultFileFor(docId)) as ShortReviewResult | null);
    const viewerReview = deps.readViewerReviewResult
      ? deps.readViewerReviewResult(viewerResultFileFor(docId))
      : (readJsonSafe(viewerResultFileFor(docId)) as ViewerReviewResult | null);
    const latestRender = state.renders[state.renders.length - 1] || null;
    const latestSha =
      latestRender && hasDir && isRegularFileConfined(dirs.outputDir, latestRender.filePath)
        ? sha256File(latestRender.filePath)
        : '';
    const techMatchesCurrent = Boolean(
      techReview &&
      techReview.status === 'done' &&
      latestSha &&
      techReview.fileSha256 &&
      techReview.fileSha256 === latestSha
    );
    const viewerMatchesCurrent = Boolean(
      viewerReview &&
      viewerReview.status === 'done' &&
      latestSha &&
      viewerReview.fileSha256 &&
      viewerReview.fileSha256 === latestSha
    );
    const techWhere = deps.shortReview.where ? deps.shortReview.where('pov_contemplative', docId) : null;
    const viewerWhere = deps.viewerReview.where ? deps.viewerReview.where('pov_contemplative', docId, 'pov') : null;
    return {
      ok: true,
      docId,
      docTitle: String(doc.publishTitle || doc.title || ''),
      hasFolder: hasDir,
      folder: hasDir ? `07_Viral_Clips/${POV_CONTEMPLATIVE_FOLDER}` : '',
      recipe: state.recipe,
      groupReview: state.groupReview,
      groupReviewValid,
      scenesStatus,
      allImagesReady: scenesStatus.every((s) => s.hasImage),
      allVideosReady: scenesStatus.every((s) => s.hasVideo && s.valid),
      allClipsApproved: groupReviewValid && scenesStatus.every((s) => s.hasVideo && s.valid && s.clipReviewValid),
      renders: state.renders,
      job: jobs.get(docId) || null,
      reviews: {
        technical: { where: techWhere, result: techMatchesCurrent ? techReview : null, staleResult: !techMatchesCurrent && techReview ? { fileSha256: techReview.fileSha256 || '', score: techReview.score, at: techReview.at } : null, matchesCurrentVideo: techMatchesCurrent },
        viewer: { where: viewerWhere, result: viewerMatchesCurrent ? viewerReview : null, staleResult: !viewerMatchesCurrent && viewerReview ? { fileSha256: viewerReview.fileSha256 || '', score: viewerReview.score, at: viewerReview.at } : null, matchesCurrentVideo: viewerMatchesCurrent },
      },
      colaSummary: buildContemplativeColaSummary(state, String(doc.publishTitle || doc.title || ''), techReview, viewerReview, {
        techMatchesCurrent,
        viewerMatchesCurrent,
      }),
    };
  };

  app.get('/api/pov-contemplative/:docId', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    try {
      res.json(await buildPayload(ctx.docId, ctx.doc));
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo leer POV Contemplativo.' });
    }
  });

  app.post('/api/pov-contemplative/:docId/recipe/generate', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const beforeState = loadState(ctx.docId);
    const baseVersion = beforeState.recipe?.version || 0;
    const narration = deps.docNarrationOf
      ? deps.docNarrationOf(ctx.doc)
      : String(ctx.doc.rawClipsText || ctx.doc.script || '').slice(0, 3000);
    const prompt = buildContemplativeRecipePrompt({
      docTitle: String(ctx.doc.publishTitle || ctx.doc.title || ''),
      narrationSummary: narration,
      placeHint: typeof req.body?.placeHint === 'string' ? req.body.placeHint : undefined,
      sceneCount: typeof req.body?.sceneCount === 'number' ? req.body.sceneCount : undefined,
      sceneSec: typeof req.body?.sceneSec === 'number' ? req.body.sceneSec : undefined,
    });
    const out = await deps.askGemini(ctx.docId, prompt, 300_000, { newChat: true, taskType: 'POV_CONTEMPLATIVE_RECIPE' });
    if (!out.ok || !out.response) {
      return res.status(502).json({ ok: false, error: out.error || 'Gemini no devolvió la receta.' });
    }
    try {
      const latest = loadState(ctx.docId);
      if ((latest.recipe?.version || 0) !== baseVersion) {
        return res.status(409).json({ ok: false, error: 'La receta cambió mientras Gemini respondía: recarga antes de reemplazarla.' });
      }
      const recipe = parseContemplativeRecipeAnswer(out.response, latest.recipe, nowFn());
      latest.recipe = recipe;
      latest.groupReview = null;
      latest.clipReviews = {};
      saveState(latest);
      res.json(await buildPayload(ctx.docId, ctx.doc));
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || 'La receta de Gemini no es válida.' });
    }
  });

  app.put('/api/pov-contemplative/:docId/recipe', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const state = loadState(ctx.docId);
    if (req.body?.baseVersion !== undefined && Number(req.body.baseVersion) !== (state.recipe?.version || 0)) {
      return res.status(409).json({ ok: false, conflict: true, error: 'La receta cambió en otra pestaña: recarga antes de guardar.' });
    }
    try {
      const prevImgs = (state.recipe?.scenes || []).map((s) => `${s.n}:${s.image}`).join('|');
      const prevPrompts = (state.recipe?.scenes || []).map((s) => `${s.n}:${s.image}|${s.motion}|${s.interaction}|${s.sound}`).join('||');
      const next = normalizeContemplativeRecipe(req.body?.recipe ?? req.body, state.recipe, nowFn());
      const nextImgs = next.scenes.map((s) => `${s.n}:${s.image}`).join('|');
      const nextPrompts = next.scenes.map((s) => `${s.n}:${s.image}|${s.motion}|${s.interaction}|${s.sound}`).join('||');
      state.recipe = next;
      if (prevImgs !== nextImgs) state.groupReview = null;
      if (prevPrompts !== nextPrompts) state.clipReviews = {};
      saveState(state);
      res.json(await buildPayload(ctx.docId, ctx.doc));
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || 'Receta inválida.' });
    }
  });

  app.post('/api/pov-contemplative/:docId/images/generate', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const state = loadState(ctx.docId);
    if (!state.recipe) return res.status(400).json({ ok: false, error: 'Primero pide o guarda la receta de escenas.' });
    const sceneCount = povSceneCount(state.recipe);
    const targetSec = povTargetSceneSec(state.recipe);
    if (req.body?.baseVersion !== undefined && Number(req.body.baseVersion) !== state.recipe.version) {
      return res.status(409).json({ ok: false, conflict: true, error: 'La receta cambió en otra pestaña: recarga antes de crear imágenes.' });
    }
    if (renderingDocId === ctx.docId) {
      return res.status(409).json({ ok: false, error: 'Se está montando este video ahora mismo: espera a que termine.' });
    }
    const running = jobs.get(ctx.docId);
    if (running?.status === 'running') return res.json({ ok: true, alreadyRunning: true, job: running });
    const dirs = getContemplativeDir(ctx.docId, true);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });

    const onlyRaw = Array.isArray(req.body?.only) ? req.body.only.map(Number).filter((n: number) => n >= 1 && n <= sceneCount) : [];
    const requested = onlyRaw.length > 0 ? state.recipe.scenes.filter((s) => onlyRaw.includes(s.n)) : state.recipe.scenes;
    const ordered = orderScenesRiskyFirst(requested, state.recipe.riskyFirst);
    const requestedEngine: PovContemplativeEngine =
      req.body?.engine === 'FLOW' ? 'FLOW' : req.body?.engine === 'GEMINI' ? 'GEMINI' : 'VIDS';
    // Skeptic R1 #4: if VIDS monthly quota is exhausted, NEVER send a manual launch to exhausted VIDS;
    // automatically redirect to FLOW (Lower Priority 0 cr first, <= 24 cr cap)!
    const vidsQuotaActive = deps.isVidsQuotaExhausted?.() === true;
    const engine: PovContemplativeEngine = requestedEngine === 'VIDS' && vidsQuotaActive ? 'FLOW' : requestedEngine;
    const tid = `povc-${ctx.docId}`;
    const stateFile = path.join(dirs.dir, 'escenas_estado.json');

    const job: PovContemplativeJob = { docId: ctx.docId, kind: 'images', status: 'running', step: `Creando las ${sceneCount} imágenes iniciales…`, pct: 0, startedAt: nowFn() };
    jobs.set(ctx.docId, job);

    void deps
      .runPovShots({
        tid,
        docId: ctx.docId,
        engine,
        ...(vidsQuotaActive ? { vidsQuotaExhausted: true } : {}),
        own: { label: 'POV Contemplativo (imágenes)', about: `${state.recipe.place}`.slice(0, 120) },
        outDir: dirs.dir,
        stateFile,
        refPrompt: '',
        person: '',
        shots: ordered.map((s) => ({
          n: s.n,
          imagePrompt: s.image,
          videoPrompt: buildContemplativeMotionPrompt(s),
          seconds: targetSec,
          hasPeople: s.hasPeople,
          imageOnly: true,
        })),
        progress: (step, pct) => {
          if (!job.cancelRequested) job.step = step;
          if (pct >= 0) job.pct = pct;
        },
        cancelled: () => Boolean(job.cancelRequested),
      })
      .then(
        (r) => ('error' in r ? { error: r.error } : { warnings: r.warnings || [] }),
        (e: any) => ({ error: String(e?.message || 'No se pudieron crear las imágenes.') })
      )
      .then((r: { error?: string; warnings?: string[] }) => {
        job.finishedAt = nowFn();
        job.status = r.error ? 'error' : 'done';
        if (r.error) job.error = r.error;
        else {
          job.pct = 100;
          job.step = r.warnings?.length ? `Imágenes listas con avisos: ${r.warnings.join(' ')}`.slice(0, 400) : `${sceneCount} imágenes listas para revisión conjunta`;
        }
      });

    res.json({ ok: true, job });
  });

  const runGroupImagesReviewInternal = async (
    docId: string,
    opts?: { expectedBaseAt?: number }
  ): Promise<{ ok: true; review: PovContemplativeGroupReview } | { ok: false; status: number; error: string }> => {
    // Skeptic #5: strictly ONE active group review per documentary so an old OK can never overwrite a newer rejection.
    if (activeGroupReviews.has(docId)) {
      return { ok: false, status: 409, error: 'Ya hay una revisión conjunta en curso para este documental: espera a que termine.' };
    }
    const state = loadState(docId);
    if (!state.recipe) return { ok: false, status: 400, error: 'Primero pide o guarda la receta.' };
    if (opts?.expectedBaseAt !== undefined) {
      const liveBaseAt = Number(state.recipe.updatedAt) || Number(state.updatedAt) || 0;
      if (Number(opts.expectedBaseAt) !== liveBaseAt) {
        return { ok: false, status: 409, error: 'La receta de POV Contemplativo cambió antes de revisar las imágenes.' };
      }
    }
    const dirs = getContemplativeDir(docId, false);
    if ('error' in dirs) return { ok: false, status: dirs.status, error: dirs.error };

    const sceneCount = povSceneCount(state.recipe);
    const marksBefore = readImageMarks(dirs.dir, sceneCount);
    const missing: number[] = [];
    const paths: string[] = [];
    for (let n = 1; n <= sceneCount; n++) {
      if (!marksBefore[String(n)]) missing.push(n);
      else paths.push(path.join(dirs.dir, sceneImageFileName(n)));
    }
    if (missing.length > 0) {
      return { ok: false, status: 409, error: `Faltan las imágenes iniciales de las escenas: ${missing.join(', ')}.` };
    }
    const recipeVersion = state.recipe.version;
    const mySeq = (groupReviewSeq.get(docId) || 0) + 1;
    groupReviewSeq.set(docId, mySeq);
    activeGroupReviews.set(docId, mySeq);
    let resolveActive: () => void = () => {};
    const activePromise = new Promise<void>((res) => {
      resolveActive = res;
    });
    activeGroupReviewPromises.set(docId, activePromise);
    try {
      const batches = planPovGroupReviewBatches(sceneCount);
      const batchReviews: PovContemplativeGroupReview[] = [];
      for (const batch of batches) {
        const prompt = buildGroupImagesReviewPrompt(state.recipe, batch);
        const batchPaths = batch.attachScenes.map((n) => path.join(dirs.dir, sceneImageFileName(n)));
        const out = await deps.askGemini(docId, prompt, 300_000, {
          newChat: true,
          attachPaths: batchPaths,
          taskType: 'POV_CONTEMPLATIVE_GROUP_IMAGES',
        });
        if (!out.ok || !out.response) {
          return {
            ok: false,
            status: 502,
            error:
              out.error ||
              `Gemini no respondió a la revisión conjunta${batches.length > 1 ? ` (tanda ${batch.batchIndex}/${batches.length})` : ''}.`,
          };
        }
        if (groupReviewSeq.get(docId) !== mySeq) {
          return { ok: false, status: 409, error: 'Se descartó esta revisión porque había una solicitud más reciente.' };
        }
        batchReviews.push(
          parseGroupImagesReviewAnswer(
            out.response,
            marksBefore,
            recipeVersion,
            nowFn(),
            sceneCount,
            batch.attachScenes
          )
        );
      }
      const marksAfter = readImageMarks(dirs.dir, sceneCount);
      const changed = Object.keys(marksBefore).some((k) => marksBefore[k] !== marksAfter[k]);
      const latest = loadState(docId);
      if (changed || (latest.recipe?.version || 0) !== recipeVersion) {
        return { ok: false, status: 409, error: 'Una imagen o la receta cambió durante la revisión conjunta: vuelve a revisarla.' };
      }
      if (opts?.expectedBaseAt !== undefined) {
        const latestBaseAt = Number(latest.recipe?.updatedAt) || Number(latest.updatedAt) || 0;
        if (Number(opts.expectedBaseAt) !== latestBaseAt) {
          return { ok: false, status: 409, error: 'La receta de POV Contemplativo cambió durante la revisión conjunta.' };
        }
      }
      const parsed =
        batchReviews.length === 1
          ? batchReviews[0]
          : mergePovGroupReviewBatches(batchReviews, marksBefore, recipeVersion, nowFn(), sceneCount);
      const wasApprovedBefore = isGroupReviewValidFor(latest.groupReview, latest.recipe, marksBefore);
      latest.groupReview = parsed;
      // Skeptic R4 #1: atomically mark any scene whose existing MP4 wasn't already verified against `marksBefore`
      // as `pending-reanimation` in the EXACT SAME saveState as `groupReview`, so a crash between Phase B & C
      // or an `only` filter can NEVER mistake an old MP4 for a video animated from the new opening images!
      if (parsed.ok && parsed.verdict === 'ok' && !wasApprovedBefore) {
        latest.animatedImageMarks = { ...(latest.animatedImageMarks || {}) };
        for (let n = 1; n <= sceneCount; n++) {
          const k = String(n);
          if (latest.animatedImageMarks[k] !== marksBefore[k]) {
            latest.animatedImageMarks[k] = 'pending-reanimation';
          }
        }
      }
      saveState(latest);
      return { ok: true, review: parsed };
    } finally {
      if (activeGroupReviews.get(docId) === mySeq) activeGroupReviews.delete(docId);
      if (activeGroupReviewPromises.get(docId) === activePromise) activeGroupReviewPromises.delete(docId);
      resolveActive();
    }
  };

  app.post('/api/pov-contemplative/:docId/images/review-group', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const r = await runGroupImagesReviewInternal(ctx.docId);
    if (r.ok === false) return res.status(r.status).json({ ok: false, error: r.error });
    res.json(await buildPayload(ctx.docId, ctx.doc));
  });

  app.post('/api/pov-contemplative/:docId/scenes/generate', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const state = loadState(ctx.docId);
    if (!state.recipe) return res.status(400).json({ ok: false, error: 'Primero pide o guarda la receta.' });
    if (req.body?.baseVersion !== undefined && Number(req.body.baseVersion) !== state.recipe.version) {
      return res.status(409).json({ ok: false, conflict: true, error: 'La receta cambió en otra pestaña: recarga antes de animar.' });
    }
    if (renderingDocId === ctx.docId) {
      return res.status(409).json({ ok: false, error: 'Se está montando este video ahora mismo: espera a que termine.' });
    }
    const running = jobs.get(ctx.docId);
    if (running?.status === 'running') return res.json({ ok: true, alreadyRunning: true, job: running });
    const dirs = getContemplativeDir(ctx.docId, true);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });

    // HARD GATE: require all opening images present AND passing group review with matching SHA-256 marks
    const sceneCount = povSceneCount(state.recipe);
    const targetSec = povTargetSceneSec(state.recipe);
    const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
    const currentMarks = readImageMarks(dirs.dir, sceneCount);
    const missingImages = [];
    for (let n = 1; n <= sceneCount; n++) {
      if (!currentMarks[String(n)]) missingImages.push(n);
    }
    if (missingImages.length > 0) {
      return res.status(409).json({ ok: false, error: `Faltan imágenes iniciales (${missingImages.join(', ')}): créalas antes de animar.` });
    }
    // Skeptic #1: EVERY scenes/generate call against a `warn` MUST confirm explicitly (never reuse saved groupWarnOverride silently)
    if (!isGroupReviewValidFor(state.groupReview, state.recipe, currentMarks)) {
      const warnEligibleClean = isGroupReviewWarnEligibleFor(state.groupReview, state.recipe, currentMarks);
      const warnEligibleMinorInconsistent =
        !warnEligibleClean &&
        isGroupReviewWarnEligibleFor(state.groupReview, state.recipe, currentMarks, { allowMinorInconsistent: true });
      const warnEligible = warnEligibleClean || warnEligibleMinorInconsistent;
      const reviewInconsistent = normalizeStrictSceneNumberList(state.groupReview?.inconsistentScenes, { maxScene: sceneCount }) || [];

      const hasMinorInconsistentPayload =
        req.body?.reviewedBy !== undefined || req.body?.approvedInconsistentScenes !== undefined;

      if (warnEligible && req.body?.anyway === true && (!warnEligibleMinorInconsistent || hasMinorInconsistentPayload)) {
        const rawReason = req.body?.confirmedReason !== undefined ? req.body.confirmedReason : req.body?.reason;
        const rawBy = req.body?.confirmedBy !== undefined ? req.body.confirmedBy : req.body?.reviewedBy;
        if (typeof rawBy !== 'string' || typeof rawReason !== 'string') {
          return res.status(400).json({
            ok: false,
            error: 'confirmedBy/reviewedBy y reason/confirmedReason deben ser cadenas de texto reales.',
          });
        }
        const confirmedBy = rawBy.trim().slice(0, 120);
        const confirmedReason = rawReason.trim().slice(0, 500);
        const confirmedReviewAt = Number(req.body?.confirmedReviewAt);
        if (!confirmedBy || confirmedReason.length < 10) {
          return res.status(400).json({
            ok: false,
            error: 'Para continuar con un warn de revisión conjunta debes indicar confirmedBy/reviewedBy y reason (mín. 10 caracteres tras leer el aviso y revisar las imágenes).',
          });
        }
        if (!Number.isFinite(confirmedReviewAt) || confirmedReviewAt !== state.groupReview!.at) {
          return res.status(409).json({
            ok: false,
            conflict: true,
            reviewAt: state.groupReview!.at,
            error: 'confirmedReviewAt no coincide con la revisión conjunta actual: lee el motivo actual del warn antes de confirmar.',
          });
        }

        if (warnEligibleMinorInconsistent) {
          if (typeof req.body?.reviewedBy !== 'string' || !isIndependentPovReviewer(req.body.reviewedBy)) {
            return res.status(400).json({
              ok: false,
              error:
                'Para aprobar escenas inconsistentes menores en un warn debes indicar reviewedBy de un revisor independiente (p. ej. Video Auditor o Continuity Director, nunca quien generó las imágenes).',
            });
          }
          const approvedScenes = normalizeStrictSceneNumberList(req.body?.approvedInconsistentScenes, { rejectDuplicates: true, maxScene: sceneCount });
          const exactMatch =
            Boolean(approvedScenes) &&
            approvedScenes!.length === reviewInconsistent.length &&
            reviewInconsistent.every((n, i) => approvedScenes![i] === n);
          if (!exactMatch) {
            return res.status(409).json({
              ok: false,
              conflict: true,
              inconsistentScenes: reviewInconsistent,
              error: `approvedInconsistentScenes debe coincidir exactamente con las escenas inconsistentes de la revisión actual (${reviewInconsistent.join(', ')}).`,
            });
          }
          state.groupWarnOverride = {
            at: nowFn(),
            by: confirmedBy,
            reviewedBy: req.body.reviewedBy.trim().slice(0, 120),
            approvedInconsistentScenes: approvedScenes!,
            reason: confirmedReason,
            reviewAt: state.groupReview!.at,
            summary: String(state.groupReview!.summary || '').slice(0, 300),
            recipeVersion: state.recipe.version,
          };
          saveState(state);
        } else {
          state.groupWarnOverride = {
            at: nowFn(),
            by: confirmedBy,
            reason: confirmedReason,
            reviewAt: state.groupReview!.at,
            summary: String(state.groupReview!.summary || '').slice(0, 300),
            recipeVersion: state.recipe.version,
          };
          saveState(state);
        }
      } else {
        return res.status(409).json({
          ok: false,
          warnEligible,
          ...(warnEligible
            ? {
                reviewAt: state.groupReview!.at,
                reviewSummary: state.groupReview!.summary,
                ...(reviewInconsistent.length > 0 ? { inconsistentScenes: reviewInconsistent } : {}),
              }
            : {}),
          error: warnEligibleMinorInconsistent
            ? `La revisión conjunta dio «warn» con escenas inconsistentes menores (${reviewInconsistent.join(', ')}): requiere override explícito auditado con anyway: true + reviewedBy (revisor independiente) + approvedInconsistentScenes + reason + confirmedReviewAt, o rehacer las imágenes.`
            : warnEligibleClean
              ? 'La revisión conjunta dio «warn» (0 escenas inconsistentes): lee el motivo, revisa las imágenes y confirma con anyway: true + confirmedBy + confirmedReason + confirmedReviewAt, o rehace la imagen si es fallo real.'
              : `Primero ejecuta «Revisar las ${sceneCount} imágenes juntas» y confirma coherencia con las imágenes y receta actuales.`,
        });
      }
    }

    const onlyRaw = Array.isArray(req.body?.only) ? req.body.only.map(Number).filter((n: number) => n >= 1 && n <= sceneCount) : [];
    const requested = onlyRaw.length > 0 ? state.recipe.scenes.filter((s) => onlyRaw.includes(s.n)) : state.recipe.scenes;
    const ordered = orderScenesRiskyFirst(requested, state.recipe.riskyFirst);
    const requestedEngine: PovContemplativeEngine =
      req.body?.engine === 'FLOW' ? 'FLOW' : req.body?.engine === 'GEMINI' ? 'GEMINI' : 'VIDS';
    // Skeptic R1 #4: if VIDS monthly quota is exhausted, NEVER send a manual launch to exhausted VIDS;
    // automatically redirect to FLOW (Lower Priority 0 cr first, <= 24 cr cap)!
    const vidsQuotaActive = deps.isVidsQuotaExhausted?.() === true;
    const engine: PovContemplativeEngine = requestedEngine === 'VIDS' && vidsQuotaActive ? 'FLOW' : requestedEngine;
    const tid = `povc-${ctx.docId}`;
    const stateFile = path.join(dirs.dir, 'escenas_estado.json');

    const job: PovContemplativeJob = {
      docId: ctx.docId,
      kind: 'scenes',
      status: 'running',
      step: ordered[0] ? `Animando escena ${ordered[0].n} primero (${engine})…` : 'Animando escenas…',
      pct: 0,
      startedAt: nowFn(),
    };
    jobs.set(ctx.docId, job);

    const videoMarksBefore = new Map<number, string>();
    for (const s of ordered) {
      videoMarksBefore.set(s.n, sceneFileMark(path.join(dirs.dir, sceneVideoFileName(s.n))));
    }

    void deps
      .runPovShots({
        tid,
        docId: ctx.docId,
        engine,
        ...(vidsQuotaActive ? { vidsQuotaExhausted: true } : {}),
        own: { label: 'POV Contemplativo', about: `${state.recipe.place}`.slice(0, 120) },
        outDir: dirs.dir,
        stateFile,
        refPrompt: '',
        person: '',
        shots: ordered.map((s) => ({
          n: s.n,
          imagePrompt: s.image,
          videoPrompt: buildContemplativeMotionPrompt(s),
          seconds: targetSec,
          hasPeople: s.hasPeople,
          imageOnly: false,
          // Skeptic #3: pass the SAVED mark from the approved groupReview directly (never recompute after validation!).
          approvedImageMark: state.groupReview!.imageMarks[String(s.n)],
        })),
        progress: (step, pct) => {
          if (!job.cancelRequested) job.step = step;
          if (pct >= 0) job.pct = pct;
        },
        cancelled: () => Boolean(job.cancelRequested),
      })
      .then(
        (r) => ('error' in r ? { error: r.error } : { warnings: r.warnings || [] }),
        (e: any) => ({ error: String(e?.message || 'No se pudieron animar las escenas.') })
      )
      .then(async (r: { error?: string; warnings?: string[] }) => {
        // Skeptic R5 #2 + R6 #1 + R7 #1/#2: record animatedImageMarks for every scene whose MP4 actually
        // changed/appeared and validated cleanly (even on partial batch failure so retries never repeat succeeded scenes),
        // and surface any scene that needed replacement yet produced no new valid MP4!
        const savedMarks = state.groupReview!.imageMarks;
        const unreplaced: number[] = [];
        if (!job.cancelRequested) {
          const verifiedNums: number[] = [];
          for (const s of ordered) {
            const vidPath = path.join(dirs.dir, sceneVideoFileName(s.n));
            const markBefore = videoMarksBefore.get(s.n) || '';
            const markAfter = sceneFileMark(vidPath);
            const expectedMark = savedMarks[String(s.n)] || '';
            const neededReplacement = !markBefore || state.animatedImageMarks?.[String(s.n)] !== expectedMark;
            const isValid = Boolean(markAfter) && (await hasValidSceneVideoOnDiskAsync(dirs.dir, s.n, minSec, sceneCount >= 10));
            if (isValid && markAfter !== markBefore) {
              verifiedNums.push(s.n);
            } else if (!isValid || neededReplacement) {
              unreplaced.push(s.n);
            }
          }
          if (verifiedNums.length > 0 && !job.cancelRequested) {
            const latest = loadState(ctx.docId);
            const liveMarks = readImageMarks(dirs.dir, sceneCount);
            if (latest.recipe && latest.recipe.version === state.recipe!.version) {
              latest.animatedImageMarks = { ...(latest.animatedImageMarks || {}) };
              let dirty = false;
              for (const n of verifiedNums) {
                const expectedMark = savedMarks[String(n)];
                if (expectedMark && liveMarks[String(n)] === expectedMark) {
                  if (latest.animatedImageMarks[String(n)] !== expectedMark) {
                    latest.animatedImageMarks[String(n)] = expectedMark;
                    dirty = true;
                  }
                } else {
                  unreplaced.push(n);
                }
              }
              if (dirty) saveState(latest);
            } else {
              unreplaced.push(...verifiedNums);
            }
          }
        }
        job.finishedAt = nowFn();
        const finalErr = job.cancelRequested
          ? 'Producción cancelada.'
          : r.error || (unreplaced.length > 0 ? `Escenas sin video nuevo válido tras generar: ${unreplaced.join(', ')}.` : '');
        job.status = finalErr ? 'error' : 'done';
        if (finalErr) job.error = finalErr;
        else {
          job.pct = 100;
          job.step = r.warnings?.length ? `Escenas listas con avisos: ${r.warnings.join(' ')}`.slice(0, 400) : `${sceneCount} escenas animadas`;
        }
      });

    res.json({ ok: true, job, order: ordered.map((s) => s.n), engine });
  });

  app.post('/api/pov-contemplative/:docId/scenes/stop', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const docId = String(req.params?.docId || '').trim();
    if (!isSafeDocId(docId)) return res.status(400).json({ ok: false, error: 'docId inválido.' });
    const job = jobs.get(docId);
    if (job?.status === 'running') {
      job.cancelRequested = true;
      job.step = 'Parando…';
      deps.stopPovShots(`povc-${docId}`);
    }
    res.json({ ok: true, job: job || null });
  });

  // Skeptic #6: review each animated MP4 for audio cleanliness (ambient ONLY: NO voice, NO music) and NO extra text/subtitles.
  app.post('/api/pov-contemplative/:docId/scenes/review', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    if (activeClipReviews.has(ctx.docId)) {
      return res.status(409).json({ ok: false, error: 'Ya se están revisando las escenas de este documental: espera a que termine.' });
    }
    const state = loadState(ctx.docId);
    if (!state.recipe) return res.status(400).json({ ok: false, error: 'Primero pide o guarda la receta.' });
    const dirs = getContemplativeDir(ctx.docId, false);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });

    const sceneCount = povSceneCount(state.recipe);
    const targetSec = povTargetSceneSec(state.recipe);
    const currentMarks = readImageMarks(dirs.dir, sceneCount);
    if (!isGroupReviewApprovedWithOverride(state.groupReview, state.groupWarnOverride, state.recipe, currentMarks)) {
      return res.status(409).json({ ok: false, error: `La revisión conjunta de las ${sceneCount} imágenes no está vigente.` });
    }
    const onlyRaw = Array.isArray(req.body?.only) ? req.body.only.map(Number).filter((n: number) => n >= 1 && n <= sceneCount) : [];
    const targetScenes = onlyRaw.length > 0 ? state.recipe.scenes.filter((s) => onlyRaw.includes(s.n)) : state.recipe.scenes;
    const recipeVersion = state.recipe.version;
    activeClipReviews.add(ctx.docId);
    try {
      for (const s of targetScenes) {
        const vidFile = path.join(dirs.dir, sceneVideoFileName(s.n));
        if (!isRegularFileConfined(dirs.dir, vidFile)) continue;
        const vidMarkBefore = sceneFileMark(vidFile);
        const imgMarkBefore = state.groupReview!.imageMarks[String(s.n)];
        const promptMark = contemplativeScenePromptMark(s);
        const existing = state.clipReviews[String(s.n)];
        if (onlyRaw.length === 0 && isClipReviewValidFor(existing, { videoMark: vidMarkBefore, imageMark: imgMarkBefore, promptMark, recipeVersion })) {
          continue;
        }
        const out = await deps.askGemini(ctx.docId, buildClipAudioVisualReviewPrompt(s, targetSec), 300_000, {
          newChat: true,
          attachPaths: [vidFile],
          taskType: 'POV_CONTEMPLATIVE_CLIP_REVIEW',
        });
        if (!out.ok || !out.response) {
          return res.status(502).json({ ok: false, error: `Escena ${s.n}: ${out.error || 'Gemini no respondió a la revisión del clip.'}` });
        }
        const vidMarkAfter = sceneFileMark(vidFile);
        const latest = loadState(ctx.docId);
        if ((latest.recipe?.version || 0) !== recipeVersion || vidMarkAfter !== vidMarkBefore) {
          return res.status(409).json({ ok: false, error: `La escena ${s.n} o la receta cambió durante la revisión: vuelve a revisar.` });
        }
        latest.clipReviews[String(s.n)] = parseClipAudioVisualReviewAnswer(out.response, {
          n: s.n,
          videoMark: vidMarkBefore,
          imageMark: imgMarkBefore,
          promptMark,
          recipeVersion,
          now: nowFn(),
        });
        saveState(latest);
      }
      res.json(await buildPayload(ctx.docId, ctx.doc));
    } finally {
      activeClipReviews.delete(ctx.docId);
    }
  });

  app.post('/api/pov-contemplative/:docId/render', async (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    if (renderingDocId) {
      return res.status(409).json({ ok: false, error: 'Ya hay un montaje POV Contemplativo en marcha: espera a que termine.' });
    }
    if (jobs.get(ctx.docId)?.status === 'running') {
      return res.status(409).json({ ok: false, error: 'Hay imágenes o escenas generándose ahora mismo: espera a que termine antes de montar.' });
    }
    const state = loadState(ctx.docId);
    if (!state.recipe) return res.status(400).json({ ok: false, error: 'Primero pide o guarda la receta.' });
    const sceneCount = povSceneCount(state.recipe);
    const targetSec = deps.sceneSec ?? povTargetSceneSec(state.recipe);
    const allowMinorWarn = req.body?.allowMinorWarn === true;
    const rawReviewedBy = req.body?.reviewedBy;
    const rawReviewNote = req.body?.reviewNote;
    const reviewedBy =
      typeof rawReviewedBy === 'string' ? rawReviewedBy.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const reviewNote =
      typeof rawReviewNote === 'string' ? rawReviewNote.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
    const approvedWarnByScene = new Map<number, { videoMark: string; reviewAt: number }>();
    if (allowMinorWarn) {
      if (typeof rawReviewedBy !== 'string' || reviewedBy.length < 3) {
        return res.status(400).json({
          ok: false,
          error: 'Para montar con avisos menores (allowMinorWarn), debes indicar quién revisó las escenas (reviewedBy como texto, mínimo 3 caracteres).',
        });
      }
      const rawApproved = req.body?.approvedWarnScenes;
      if (!Array.isArray(rawApproved) || rawApproved.length === 0) {
        return res.status(400).json({
          ok: false,
          error: 'Para montar con avisos menores (allowMinorWarn), debes pasar la lista explícita approvedWarnScenes ([{ n, videoMark, reviewAt }]).',
        });
      }
      for (const entry of rawApproved) {
        const n = Number(entry?.n);
        const videoMark = typeof entry?.videoMark === 'string' ? entry.videoMark.trim() : '';
        const reviewAt = typeof entry?.reviewAt === 'number' && Number.isFinite(entry.reviewAt) && entry.reviewAt > 0 ? entry.reviewAt : 0;
        if (!Number.isInteger(n) || n < 1 || n > sceneCount || !videoMark || !reviewAt || approvedWarnByScene.has(n)) {
          return res.status(400).json({
            ok: false,
            error: 'approvedWarnScenes contiene una escena inválida, repetida o sin videoMark/reviewAt.',
          });
        }
        approvedWarnByScene.set(n, { videoMark, reviewAt });
      }
    }
    const dirs = getContemplativeDir(ctx.docId, true);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });

    // Lock synchronously BEFORE any await so concurrent requests cannot race past the check.
    renderingDocId = ctx.docId;
    const job: PovContemplativeJob = { docId: ctx.docId, kind: 'render', status: 'running', step: 'Comprobando clips…', pct: 10, startedAt: nowFn() };
    jobs.set(ctx.docId, job);
    let snapshotDir = '';
    try {
      const ffmpeg = resolveContemplativeFfmpegBin(deps.ffmpegBin ? deps.ffmpegBin() : undefined);
      const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
      const currentMarks = readImageMarks(dirs.dir, sceneCount);
      // Skeptic #4: require valid, approved groupReview (or explicitly confirmed warn) before mounting!
      if (!isGroupReviewApprovedWithOverride(state.groupReview, state.groupWarnOverride, state.recipe, currentMarks)) {
        job.status = 'error';
        job.error = `La revisión conjunta de las ${sceneCount} imágenes no está vigente o no está en OK: repítela antes de montar.`;
        job.finishedAt = nowFn();
        return res.status(409).json({ ok: false, error: job.error });
      }
      snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-render-snap-'));
      const clips: Array<{ filePath: string; hasAudio: boolean; durationSec: number }> = [];
      const problems: string[] = [];
      const warnOverrideScenes: Array<{ n: number; summary: string; videoMark: string; reviewAt: number }> = [];
      const checkedReviewParams = new Map<number, { videoMark: string; imageMark: string; promptMark: string; recipeVersion: number }>();
      for (let n = 1; n <= sceneCount; n++) {
        const sceneDef = state.recipe.scenes.find((s) => s.n === n);
        const f = path.join(dirs.dir, sceneVideoFileName(n));
        if (!sceneDef || !isRegularFileConfined(dirs.dir, f)) {
          problems.push(`Escena ${n}: falta el archivo ${sceneVideoFileName(n)}.`);
          continue;
        }
        const vidMarkBefore = sceneFileMark(f);
        // Copy to immutable temp snapshot before probing/rendering so concurrent replacement can never alter the mounted file (Skeptic R1 #2)
        const snapFile = path.join(snapshotDir, sceneVideoFileName(n));
        fs.copyFileSync(fs.realpathSync(f), snapFile);
        const vidMarkAfter = sceneFileMark(f);
        if (!vidMarkBefore || vidMarkAfter !== vidMarkBefore) {
          problems.push(`Escena ${n}: el archivo cambió en disco durante la comprobación; vuelve a intentar.`);
          continue;
        }
        const probe = await probeContemplativeClip(ffmpeg, snapFile);
        const check = validateContemplativeClip(probe, minSec, { requireAudio: sceneCount >= 10 });
        if (!check.ok) {
          problems.push(`Escena ${n}: ${check.errors.join(' ')}`);
          continue;
        }
        const vidMark = vidMarkBefore;
        const imgMark = state.groupReview!.imageMarks[String(n)];
        const promptMark = contemplativeScenePromptMark(sceneDef);
        const clipRev = state.clipReviews[String(n)];
        const reviewParams = { videoMark: vidMark, imageMark: imgMark, promptMark, recipeVersion: state.recipe.version };
        checkedReviewParams.set(n, reviewParams);
        if (!isClipReviewValidFor(clipRev, reviewParams)) {
          const explicitApproval = approvedWarnByScene.get(n);
          const approvalMatches = Boolean(
            explicitApproval &&
            explicitApproval.videoMark === vidMark &&
            explicitApproval.reviewAt === clipRev?.at
          );
          if (allowMinorWarn && approvalMatches && isClipReviewMinorWarnOverrideEligible(clipRev, reviewParams)) {
            warnOverrideScenes.push({
              n,
              summary: String(clipRev!.summary || '').slice(0, 240),
              videoMark: vidMark,
              reviewAt: clipRev!.at,
            });
          } else {
            problems.push(
              `Escena ${n}: falta revisión vigente de audio/contenido sin voz, música ni texto (o aprobación explícita vigente) para la receta e imagen actuales.`
            );
            continue;
          }
        }
        clips.push({ filePath: snapFile, hasAudio: probe.hasAudio, durationSec: probe.seconds });
      }
      if (problems.length > 0) {
        job.status = 'error';
        job.error = problems.join(' | ');
        job.finishedAt = nowFn();
        return res.status(409).json({ ok: false, error: job.error, problems });
      }

      job.step = 'Montando video sin voz ni música…';
      job.pct = 20;
      const rendered = await renderContemplativeVideo({
        outputDir: dirs.outputDir,
        clips,
        openingText: state.recipe.openingText,
        openingTextSec: state.recipe.openingTextSec,
        ffmpegBin: ffmpeg,
        sceneSec: targetSec,
        crossfadeSec: deps.crossfadeSec,
        recipeVersion: state.recipe.version,
        now: nowFn,
      });
      if (warnOverrideScenes.length > 0) {
        rendered.minorWarnOverride = {
          reviewedBy,
          ...(reviewNote ? { note: reviewNote } : {}),
          at: nowFn(),
          scenes: warnOverrideScenes,
        };
      }
      const latest = loadState(ctx.docId);
      // Re-verify recipe version and clip reviews before persisting render so a mid-render adverse review cannot be bypassed (Skeptic R2)
      let staleDuringRender = (latest.recipe?.version || 0) !== state.recipe.version;
      if (!staleDuringRender) {
        for (let n = 1; n <= sceneCount; n++) {
          const rp = checkedReviewParams.get(n);
          const latestRev = latest.clipReviews[String(n)];
          if (!rp) { staleDuringRender = true; break; }
          if (!isClipReviewValidFor(latestRev, rp)) {
            const explicitApproval = approvedWarnByScene.get(n);
            const stillApproved = Boolean(
              allowMinorWarn &&
              explicitApproval &&
              explicitApproval.videoMark === rp.videoMark &&
              explicitApproval.reviewAt === latestRev?.at &&
              isClipReviewMinorWarnOverrideEligible(latestRev, rp)
            );
            if (!stillApproved) { staleDuringRender = true; break; }
          }
        }
      }
      if (staleDuringRender) {
        try { if (rendered.filePath && fs.existsSync(rendered.filePath)) fs.unlinkSync(rendered.filePath); } catch {}
        job.status = 'error';
        job.error = 'La receta o la revisión de alguna escena cambió durante el montaje: vuelve a comprobar antes de montar.';
        job.finishedAt = nowFn();
        return res.status(409).json({ ok: false, error: job.error });
      }
      latest.renders.push(rendered);
      saveState(latest);
      job.status = 'done';
      job.pct = 100;
      job.step = `Listo: ${rendered.fileName} (${rendered.durationSec.toFixed(1)} s)`;
      job.finishedAt = nowFn();
      res.json({ ok: true, render: rendered, payload: await buildPayload(ctx.docId, ctx.doc) });
    } catch (err: any) {
      job.status = 'error';
      job.error = String(err?.message || 'Falló el montaje.');
      job.finishedAt = nowFn();
      res.status(500).json({ ok: false, error: job.error });
    } finally {
      if (snapshotDir) {
        try { fs.rmSync(snapshotDir, { recursive: true, force: true }); } catch {}
      }
      if (renderingDocId === ctx.docId) renderingDocId = '';
    }
  });

  app.post('/api/pov-contemplative/:docId/review/technical', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const state = loadState(ctx.docId);
    const latest = state.renders[state.renders.length - 1];
    if (!latest || !state.recipe) {
      return res.status(409).json({ ok: false, error: 'Primero monta el video final POV Contemplativo.' });
    }
    const dirs = getContemplativeDir(ctx.docId, false);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });
    if (!isRegularFileConfined(dirs.outputDir, latest.filePath)) {
      return res.status(403).json({ ok: false, error: 'El archivo montado no está dentro de la carpeta segura.' });
    }
    const curSha = sha256File(latest.filePath);
    if (!curSha || (latest.fileSha256 && latest.fileSha256 !== curSha)) {
      return res.status(409).json({ ok: false, error: 'El video montado cambió en disco desde el render: vuelve a montarlo.' });
    }
    const targetSec = povTargetSceneSec(state.recipe);
    const scenesText = state.recipe.scenes
      .map((s) => `- Escena ${s.n} (~${targetSec} s): ${s.image} | Interacción: ${s.interaction} | Sonido: ${s.sound}`)
      .join('\n');
    const added = deps.shortReview.add({
      kind: 'pov_contemplative',
      id: ctx.docId,
      docId: ctx.docId,
      lang: 'en',
      title: `POV Contemplativo — ${state.recipe.place}`,
      file: latest.filePath,
      fileSha256: curSha,
      resultFile: techResultFileFor(ctx.docId),
      langAsked: true,
      questionFields: {
        DURATION_SEC: String(Math.round(latest.durationSec || POV_CONTEMPLATIVE_TOTAL_SEC)),
        DOC_TITLE: String(ctx.doc.publishTitle || ctx.doc.title || ctx.docId),
        PLACE: state.recipe.place,
        OPENING_TEXT: state.recipe.openingText,
        EXPECTED_SCENES_LIST: scenesText,
      },
    });
    if (added.ok === false) return res.status(added.status).json({ ok: false, error: added.error });
    res.json({ ok: true, position: added.position, already: added.already });
  });

  app.post('/api/pov-contemplative/:docId/review/viewer', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const state = loadState(ctx.docId);
    const latest = state.renders[state.renders.length - 1];
    if (!latest || !state.recipe) {
      return res.status(409).json({ ok: false, error: 'Primero monta el video final POV Contemplativo.' });
    }
    const dirs = getContemplativeDir(ctx.docId, false);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });
    if (!isRegularFileConfined(dirs.outputDir, latest.filePath)) {
      return res.status(403).json({ ok: false, error: 'El archivo montado no está dentro de la carpeta segura.' });
    }
    const curSha = sha256File(latest.filePath);
    if (!curSha || (latest.fileSha256 && latest.fileSha256 !== curSha)) {
      return res.status(409).json({ ok: false, error: 'El video montado cambió en disco desde el render: vuelve a montarlo.' });
    }
    const added = deps.viewerReview.add({
      kind: 'pov_contemplative',
      docId: ctx.docId,
      pieceId: 'pov',
      scope: ctx.docId,
      title: `POV Contemplativo — ${state.recipe.place}`,
      file: latest.filePath,
      resultFile: viewerResultFileFor(ctx.docId),
    });
    if (added.ok === false) return res.status(added.status).json({ ok: false, error: added.error });
    res.json({ ok: true, position: added.position, already: added.already });
  });

  app.get('/api/pov-contemplative/:docId/media/:fileName', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const ctx = requireDoc(req, res);
    if (!ctx) return;
    const fileName = String(req.params?.fileName || '').trim();
    if (!isSafeMediaFileName(fileName)) {
      return res.status(400).json({ ok: false, error: 'Nombre de archivo inválido.' });
    }
    const dirs = getContemplativeDir(ctx.docId, false);
    if ('error' in dirs) return res.status(dirs.status).json({ ok: false, error: dirs.error });
    const isOutput = isSafeOutputFileName(fileName);
    const baseDir = isOutput ? dirs.outputDir : dirs.dir;
    const target = path.join(baseDir, fileName);
    if (!isRegularFileConfined(baseDir, target)) {
      return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    }
    const stat = fs.statSync(target);
    const contentType = fileName.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4';
    const range = req.headers?.range;
    if (range && contentType === 'video/mp4') {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
        if (start <= end && start < stat.size) {
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
          });
          fs.createReadStream(target, { start, end }).pipe(res);
          return;
        }
      }
    }
    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(target).pipe(res);
  });

  // Skeptic R1 #1 (pov-queue): auto-refill requires a clean `ok` group review (NEVER silently reuse a prior `groupWarnOverride`!)
  const isQueueGroupApproved = (state: PovContemplativeState, currentMarks: Record<string, string>): boolean => {
    if (!state.recipe || !state.groupReview) return false;
    return isGroupReviewValidFor(state.groupReview, state.recipe, currentMarks);
  };

  // Skeptic R1 #3 + R2 #1: validate scene MP4 via `probeContemplativeClip` + `validateContemplativeClip`
  // (catches truncated/corrupt/wrong-orientation MP4s even if > 8 KB!), cached by (path, mtimeMs, size, minSec).
  const clipProbeCache = new Map<string, { fp: string; ok: boolean }>();
  const getFfmpeg = () => deps.ffmpegBin?.() || 'ffmpeg';
  const hasValidSceneVideoOnDiskAsync = async (
    dir: string,
    sceneN: number,
    minSec = POV_CONTEMPLATIVE_MIN_SCENE_SEC,
    requireAudio = false
  ): Promise<boolean> => {
    if (!dir) return false;
    const vidPath = path.join(dir, sceneVideoFileName(sceneN));
    let fp = '';
    try {
      const st = fs.statSync(vidPath);
      if (!st.isFile() || st.size < 8192) return false;
      fp = `${Math.floor(st.mtimeMs)}:${st.size}:${minSec}:${requireAudio ? 1 : 0}`;
    } catch {
      return false;
    }
    const cached = clipProbeCache.get(vidPath);
    if (cached && cached.fp === fp) return cached.ok;
    const probe = await probeContemplativeClip(getFfmpeg(), vidPath);
    const val = validateContemplativeClip(probe, minSec, { requireAudio });
    clipProbeCache.set(vidPath, { fp, ok: val.ok });
    return val.ok;
  };
  const hasValidSceneVideoCachedSync = (
    dir: string,
    sceneN: number,
    minSec = POV_CONTEMPLATIVE_MIN_SCENE_SEC,
    requireAudio = false
  ): boolean => {
    if (!dir) return false;
    const vidPath = path.join(dir, sceneVideoFileName(sceneN));
    try {
      const st = fs.statSync(vidPath);
      if (!st.isFile() || st.size < 8192) return false;
      const fp = `${Math.floor(st.mtimeMs)}:${st.size}:${minSec}:${requireAudio ? 1 : 0}`;
      const cached = clipProbeCache.get(vidPath);
      return cached && cached.fp === fp ? cached.ok : false;
    } catch {
      return false;
    }
  };

  const buildQueueCandidate = (
    docId: string,
    state: PovContemplativeState,
    dir: string,
    missingVideos: PovContemplativeScene[],
    dirError?: string
  ): PovContemplativeQueueCandidate => {
    const baseAt = Number(state.recipe!.updatedAt) || Number(state.updatedAt) || 0;
    const isRunning = jobs.get(docId)?.status === 'running' || renderingDocId === docId;
    const alreadyMountedForBaseAt = Boolean(
      Array.isArray(state.renders) && state.renders.some((r) => r.recipeVersion === state.recipe!.version)
    );
    if (dirError || !dir) {
      return {
        docId,
        baseAt,
        recipeVersion: state.recipe!.version,
        label: `POV Contemplativo · ${String(state.recipe!.place || docId).slice(0, 80)}`,
        pendingCount: missingVideos.length,
        hasPeoplePending: missingVideos.some((s) => Boolean(s.hasPeople)),
        isRunning,
        alreadyMountedForBaseAt,
        dirUnavailable: true,
        notReadyReason: dirError || 'No se encontró la carpeta del documental en esta Mac.',
      };
    }
    const sceneCount = povSceneCount(state.recipe);
    const currentMarks = readImageMarks(dir, sceneCount);
    const missingImages: number[] = [];
    for (const s of state.recipe!.scenes) {
      if (!currentMarks[String(s.n)]) missingImages.push(s.n);
    }
    const alreadyApproved = isQueueGroupApproved(state, currentMarks);
    // Skeptic R1 #1 + R2 #2: a scene video is valid for its opening image ONLY when its opening image exists AND
    // either `animatedImageMarks[n]` matches `currentMarks[n]` OR (legacy pre-tracking) the group review was already approved.
    const effectiveMissingVideos = state.recipe!.scenes.filter((s) => {
      if (missingVideos.some((m) => m.n === s.n)) return true;
      const curMark = currentMarks[String(s.n)];
      if (!curMark) return true;
      const prevAnimMark = state.animatedImageMarks?.[String(s.n)];
      if (prevAnimMark) return prevAnimMark !== curMark;
      return !alreadyApproved;
    });
    let notReadyReason: string | undefined;
    let needsAutoGroupReview = false;
    if (missingImages.length === 0 && !alreadyApproved) {
      if (hasUnapprovedGroupReviewForCurrentImages(state.groupReview, state.recipe!, currentMarks)) {
        notReadyReason =
          state.groupReview?.verdict === 'warn'
            ? 'La revisión conjunta de POV Contemplativo dio «warn»: requiere confirmación manual explícita desde su pestaña.'
            : 'La revisión conjunta de POV Contemplativo rechazó alguna imagen: reház las escenas señaladas en su pestaña.';
      } else {
        needsAutoGroupReview = true;
      }
    }
    // Skeptic R2 #1: when only group review is pending (all 7 videos match their animatedImageMarks),
    // keep pendingCount >= 1 so colaOrderRefill treats it as executable work rather than `unavailable`.
    const pendingCount = effectiveMissingVideos.length > 0 ? effectiveMissingVideos.length : needsAutoGroupReview ? 1 : 0;
    return {
      docId,
      baseAt,
      recipeVersion: state.recipe!.version,
      label: `POV Contemplativo · ${String(state.recipe!.place || docId).slice(0, 80)}`,
      pendingCount,
      hasPeoplePending: effectiveMissingVideos.some((s) => Boolean(s.hasPeople)),
      isRunning,
      alreadyMountedForBaseAt,
      ...(missingImages.length > 0 ? { needsAutoImages: missingImages } : {}),
      ...(needsAutoGroupReview ? { needsAutoGroupReview: true } : {}),
      ...(notReadyReason ? { notReadyReason } : {}),
    };
  };

  const inspectForQueue = async (docId: string): Promise<PovContemplativeQueueCandidate | null> => {
    if (!isSafeDocId(docId)) return null;
    const state = loadState(docId);
    if (!state.recipe || !Array.isArray(state.recipe.scenes) || state.recipe.scenes.length === 0) return null;
    const baseAt = Number(state.recipe.updatedAt) || Number(state.updatedAt) || 0;
    if (!(baseAt > 0)) return null;
    const dirs = getContemplativeDir(docId, false);
    if ('error' in dirs) {
      return buildQueueCandidate(docId, state, '', state.recipe.scenes, dirs.error);
    }
    const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
    const requireAudio = povSceneCount(state.recipe) >= 10;
    const missingVideos: PovContemplativeScene[] = [];
    for (const s of state.recipe.scenes) {
      if (!(await hasValidSceneVideoOnDiskAsync(dirs.dir, s.n, minSec, requireAudio))) missingVideos.push(s);
    }
    return buildQueueCandidate(docId, state, dirs.dir, missingVideos);
  };

  const inspectForQueueSync = (docId: string): PovContemplativeQueueCandidate | null => {
    if (!isSafeDocId(docId)) return null;
    const state = loadState(docId);
    if (!state.recipe || !Array.isArray(state.recipe.scenes) || state.recipe.scenes.length === 0) return null;
    const baseAt = Number(state.recipe.updatedAt) || Number(state.updatedAt) || 0;
    if (!(baseAt > 0)) return null;
    const dirs = getContemplativeDir(docId, false);
    if ('error' in dirs) {
      return buildQueueCandidate(docId, state, '', state.recipe.scenes, dirs.error);
    }
    const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
    const requireAudio = povSceneCount(state.recipe) >= 10;
    const missingVideos = state.recipe.scenes.filter((s) => !hasValidSceneVideoCachedSync(dirs.dir, s.n, minSec, requireAudio));
    return buildQueueCandidate(docId, state, dirs.dir, missingVideos);
  };

  const launchScenesForQueue: PovContemplativeQueueController['launchScenesForQueue'] = async (docId, engine, baseAt, opts) => {
    if (!isSafeDocId(docId)) return { ok: false, error: 'docId inválido.', retryable: false };
    // Skeptic R1 #2: explicitly reject `what === 'review'` instead of launching scene generation!
    if (opts?.what === 'review') {
      return { ok: false, error: 'POV Contemplativo no admite what=review desde la cola automática.', retryable: false };
    }
    const state = loadState(docId);
    if (!state.recipe) return { ok: false, error: 'No hay receta en POV Contemplativo.', retryable: false };
    const liveBaseAt = Number(state.recipe.updatedAt) || Number(state.updatedAt) || 0;
    if (Number(baseAt) !== liveBaseAt) {
      return { ok: false, error: 'La receta de POV Contemplativo cambió en disco.', retryable: false };
    }
    if (renderingDocId === docId || jobs.get(docId)?.status === 'running') {
      return { ok: false, error: 'POV Contemplativo ya está corriendo para este documental.', retryable: true };
    }
    const dirs = getContemplativeDir(docId, true);
    if ('error' in dirs) {
      return dirs.status === 409
        ? { ok: false, deferred: true, error: dirs.error }
        : { ok: false, error: dirs.error, retryable: false };
    }
    // Skeptic R1 #4: if a manual group review is already running in Gemini, defer cleanly (0 attempts consumed).
    if (activeGroupReviews.has(docId)) {
      return {
        ok: false,
        deferred: true,
        error: 'Ya hay una revisión conjunta en curso para este documental: esperando a que termine.',
      };
    }
    const sceneCount = povSceneCount(state.recipe);
    const targetSec = povTargetSceneSec(state.recipe);
    const minSec = povMinSceneSec(state.recipe, deps.minSceneSec);
    const requireAudio = sceneCount >= 10;
    const onlySet = Array.isArray(opts?.only) && opts!.only.length > 0 ? new Set(opts!.only.map(Number)) : null;
    const initialMarks = readImageMarks(dirs.dir, sceneCount);
    const approvedBeforeRun = isQueueGroupApproved(state, initialMarks);
    const pendingScenes: PovContemplativeScene[] = [];
    for (const s of state.recipe.scenes) {
      if (onlySet && !onlySet.has(s.n)) continue;
      const curMark = initialMarks[String(s.n)];
      const prevAnimMark = state.animatedImageMarks?.[String(s.n)];
      const imageUnverifiedOrChanged = !curMark || (prevAnimMark ? prevAnimMark !== curMark : !approvedBeforeRun);
      if (imageUnverifiedOrChanged || !(await hasValidSceneVideoOnDiskAsync(dirs.dir, s.n, minSec, requireAudio))) {
        pendingScenes.push(s);
      }
    }
    const initialMissingImages = state.recipe.scenes.filter((s) => !initialMarks[String(s.n)]);
    const needsPrepOnly = pendingScenes.length === 0 && (initialMissingImages.length > 0 || !approvedBeforeRun);
    if (!pendingScenes.length && !needsPrepOnly) {
      return { ok: false, error: 'Todas las escenas solicitadas de POV Contemplativo ya tienen video válido.', retryable: false };
    }
    // Raydel & Despachador (12/31 6:06–6:07 PM) + Skeptic R5: if VIDS monthly quota is already exhausted when
    // engine === 'VIDS', defer cleanly (0 attempts) so the queue immediately reassigns to FLOW/GEMINI; otherwise
    // allow BOTH FLOW (Lower Priority 0 cr first, <= 24 cr cap) and GEMINI (0 cr) for people scenes!
    const effectiveVidsQuotaExhausted = opts?.vidsQuotaExhausted === true || deps.isVidsQuotaExhausted?.() === true;
    if (engine === 'VIDS' && effectiveVidsQuotaExhausted) {
      return {
        ok: false,
        deferred: true,
        error: 'Cuota mensual de Google Vids agotada: esperando reasignación a Flow o Gemini.',
      };
    }
    const allowPeopleNonVidsOnQuota =
      effectiveVidsQuotaExhausted && (engine === 'FLOW' || engine === 'GEMINI');
    if (engine !== 'VIDS' && !allowPeopleNonVidsOnQuota && pendingScenes.some((s) => Boolean(s.hasPeople))) {
      return {
        ok: false,
        deferred: true,
        error: `Hay escenas pendientes con personas en POV Contemplativo y la vía elegida es ${engine} (se requiere VIDS).`,
      };
    }
    // Skeptic R4 #2: synchronously re-verify recipe version, running state, and any prior rejected group review
    // AFTER all async probes and immediately before registering `jobs.set(docId, job)` so a recipe edit or manual launch can never race!
    const freshState = loadState(docId);
    if (!freshState.recipe) {
      return { ok: false, error: 'La receta de POV Contemplativo desapareció durante la inspección.', retryable: false };
    }
    const freshBaseAt = Number(freshState.recipe.updatedAt) || Number(freshState.updatedAt) || 0;
    if (Number(baseAt) !== freshBaseAt) {
      return { ok: false, error: 'La receta de POV Contemplativo cambió mientras se comprobaban los clips.', retryable: false };
    }
    if (renderingDocId === docId || jobs.get(docId)?.status === 'running') {
      return { ok: false, error: 'POV Contemplativo ya está corriendo para este documental.', retryable: true };
    }
    if (activeGroupReviews.has(docId)) {
      return {
        ok: false,
        deferred: true,
        error: 'Ya hay una revisión conjunta en curso para este documental: esperando a que termine.',
      };
    }
    const freshMarks = readImageMarks(dirs.dir, sceneCount);
    const missingImageScenes = freshState.recipe.scenes.filter((s) => !freshMarks[String(s.n)]);
    if (
      missingImageScenes.length === 0 &&
      !isQueueGroupApproved(freshState, freshMarks) &&
      hasUnapprovedGroupReviewForCurrentImages(freshState.groupReview, freshState.recipe, freshMarks)
    ) {
      const errMsg =
        freshState.groupReview?.verdict === 'warn'
          ? 'La revisión conjunta de POV Contemplativo dio «warn»: requiere confirmación manual explícita desde su pestaña.'
          : 'La revisión conjunta de POV Contemplativo rechazó alguna imagen: reház las escenas señaladas en su pestaña.';
      return { ok: false, error: errMsg, retryable: false };
    }
    const ordered = orderScenesRiskyFirst(pendingScenes, freshState.recipe.riskyFirst);
    const tid = `povc-${docId}`;
    const stateFile = path.join(dirs.dir, 'escenas_estado.json');
    const job: PovContemplativeJob = {
      docId,
      kind: missingImageScenes.length > 0 || !isQueueGroupApproved(freshState, freshMarks) ? 'images' : 'scenes',
      status: 'running',
      step:
        missingImageScenes.length > 0
          ? `Creando ${missingImageScenes.length} imagen(es) inicial(es) faltante(s) (${engine})…`
          : !isQueueGroupApproved(freshState, freshMarks)
            ? `Revisando las ${sceneCount} imágenes iniciales juntas en Gemini…`
            : ordered[0]
              ? `Animando escena ${ordered[0].n} primero (${engine})…`
              : 'Animando escenas…',
      pct: 0,
      startedAt: nowFn(),
    };
    jobs.set(docId, job);

    const failJob = (errMsg: string): { ok: false; error: string } => {
      job.finishedAt = nowFn();
      job.status = 'error';
      job.error = errMsg;
      return { ok: false, error: errMsg };
    };

    const waitCompletion = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const generatedImageNums = new Set<number>();
        // Phase A: Auto-generate any genuinely missing opening images (0 cr) before animating.
        if (missingImageScenes.length > 0) {
          const orderedImages = orderScenesRiskyFirst(missingImageScenes, freshState.recipe!.riskyFirst);
          const imgRes = await deps
            .runPovShots({
              tid,
              docId,
              engine,
              ...(effectiveVidsQuotaExhausted ? { vidsQuotaExhausted: true } : {}),
              ...(opts?.manualFlowPeopleOverride ? { manualFlowPeopleOverride: true } : {}),
              own: { label: 'POV Contemplativo (imágenes)', about: `${freshState.recipe!.place}`.slice(0, 120) },
              outDir: dirs.dir,
              stateFile,
              refPrompt: '',
              person: '',
              shots: orderedImages.map((s) => ({
                n: s.n,
                imagePrompt: s.image,
                videoPrompt: buildContemplativeMotionPrompt(s),
                seconds: targetSec,
                hasPeople: s.hasPeople,
                imageOnly: true,
              })),
              progress: (step, pct) => {
                if (!job.cancelRequested) job.step = step;
                if (pct >= 0) job.pct = Math.min(40, Math.round(pct * 0.4));
              },
              cancelled: () => Boolean(job.cancelRequested),
            })
            .then(
              (r) => ('error' in r ? { ok: false as const, error: r.error } : { ok: true as const }),
              (e: any) => ({ ok: false as const, error: String(e?.message || 'No se pudieron crear las imágenes iniciales.') })
            );
          if (job.cancelRequested) return failJob('Producción cancelada durante la generación de imágenes iniciales.');
          if (!imgRes.ok) return failJob(imgRes.error);
          for (const s of orderedImages) generatedImageNums.add(s.n);
        }

        // Verify recipe unchanged & all opening images now exist on disk.
        let curState = loadState(docId);
        if (!curState.recipe) return failJob('La receta de POV Contemplativo desapareció antes de revisar imágenes.');
        const curBaseAt = Number(curState.recipe.updatedAt) || Number(curState.updatedAt) || 0;
        if (Number(baseAt) !== curBaseAt) return failJob('La receta de POV Contemplativo cambió durante la preparación de imágenes.');
        let curMarks = readImageMarks(dirs.dir, sceneCount);
        const stillMissingImgs: number[] = [];
        for (let n = 1; n <= sceneCount; n++) {
          if (!curMarks[String(n)]) stillMissingImgs.push(n);
        }
        if (stillMissingImgs.length > 0) {
          return failJob(`No se pudieron generar todas las imágenes iniciales faltantes (${stillMissingImgs.join(', ')}).`);
        }

        // Phase B: Hard gate — auto-run Gemini group review of ALL images together if not yet cleanly approved.
        if (!isQueueGroupApproved(curState, curMarks)) {
          // Skeptic R1 #4: if a manual review started while Phase A ran, wait for it and reuse its result!
          const inFlight = activeGroupReviewPromises.get(docId);
          if (inFlight) {
            job.kind = 'images';
            job.step = 'Esperando a que termine la revisión conjunta en curso…';
            await inFlight;
            if (job.cancelRequested) return failJob('Producción cancelada esperando la revisión conjunta de imágenes.');
            curState = loadState(docId);
            if (!curState.recipe) return failJob('La receta de POV Contemplativo desapareció durante la revisión conjunta.');
            curMarks = readImageMarks(dirs.dir, sceneCount);
          }
        }
        if (!isQueueGroupApproved(curState, curMarks)) {
          if (hasUnapprovedGroupReviewForCurrentImages(curState.groupReview, curState.recipe, curMarks)) {
            const errMsg =
              curState.groupReview?.verdict === 'warn'
                ? 'La revisión conjunta de POV Contemplativo dio «warn»: requiere confirmación manual explícita desde su pestaña.'
                : 'La revisión conjunta de POV Contemplativo rechazó alguna imagen: reház las escenas señaladas en su pestaña.';
            return failJob(errMsg);
          }
          if (job.cancelRequested) return failJob('Producción cancelada antes de la revisión conjunta de imágenes.');
          job.kind = 'images';
          job.step = `Revisando las ${sceneCount} imágenes iniciales juntas en Gemini…`;
          job.pct = Math.max(job.pct, 42);
          const rev = await runGroupImagesReviewInternal(docId, { expectedBaseAt: baseAt });
          if (job.cancelRequested) return failJob('Producción cancelada durante la revisión conjunta de imágenes.');
          if (rev.ok === false) return failJob(rev.error);
          curState = loadState(docId);
          curMarks = readImageMarks(dirs.dir, sceneCount);
          if (!isQueueGroupApproved(curState, curMarks)) {
            const verdict = rev.review.verdict;
            const summary = rev.review.summary ? ` (${String(rev.review.summary).slice(0, 160)})` : '';
            const errMsg =
              verdict === 'warn'
                ? `La revisión conjunta de las ${sceneCount} imágenes dio «warn»${summary}: requiere confirmación manual explícita en su pestaña.`
                : `La revisión conjunta de las ${sceneCount} imágenes rechazó alguna escena${summary}: revísalas en su pestaña antes de animar.`;
            return failJob(errMsg);
          }
        }

        // Phase C: All opening images exist AND clean `ok` group review is verified -> animate pending/stale video scenes!
        if (job.cancelRequested) return failJob('Producción cancelada antes de animar las escenas.');
        const animState = loadState(docId);
        if (!animState.recipe) return failJob('La receta de POV Contemplativo desapareció antes de animar.');
        const animBaseAt = Number(animState.recipe.updatedAt) || Number(animState.updatedAt) || 0;
        if (Number(baseAt) !== animBaseAt) return failJob('La receta de POV Contemplativo cambió antes de animar.');
        const animMarks = readImageMarks(dirs.dir, sceneCount);
        if (!isQueueGroupApproved(animState, animMarks)) {
          return failJob('Las imágenes aprobadas de POV Contemplativo cambiaron antes de animar.');
        }

        // Skeptic R1 #1 + R2 #2: re-compute scenes to animate including any scene whose opening image was generated
        // in Phase A, whose recorded animatedImageMarks differs from the approved image, or (unverified legacy MP4)
        // that lacked both animatedImageMarks and a pre-existing approved groupReview.
        const scenesToAnimate: PovContemplativeScene[] = [];
        const staleSceneNums = new Set<number>();
        for (const s of animState.recipe.scenes) {
          if (onlySet && !onlySet.has(s.n)) continue;
          const prevAnimMark = animState.animatedImageMarks?.[String(s.n)];
          const staleImage =
            generatedImageNums.has(s.n) ||
            (prevAnimMark ? prevAnimMark !== animMarks[String(s.n)] : !approvedBeforeRun);
          if (staleImage) {
            staleSceneNums.add(s.n);
            scenesToAnimate.push(s);
          } else if (!(await hasValidSceneVideoOnDiskAsync(dirs.dir, s.n, minSec, requireAudio))) {
            scenesToAnimate.push(s);
          }
        }

        // Skeptic R3 #3 + R6 #2: synchronously re-verify cancellation, recipe/baseAt, and approved image marks
        // IMMEDIATELY after the async video probes and BEFORE BOTH the early review-only exit and Phase C launch!
        if (job.cancelRequested) return failJob('Producción cancelada justo antes de finalizar/animar las escenas.');
        const preLaunchState = loadState(docId);
        if (!preLaunchState.recipe) return failJob('La receta de POV Contemplativo desapareció antes de finalizar la preparación.');
        const preLaunchBaseAt = Number(preLaunchState.recipe.updatedAt) || Number(preLaunchState.updatedAt) || 0;
        if (Number(baseAt) !== preLaunchBaseAt) return failJob('La receta de POV Contemplativo cambió durante la inspección.');
        const preLaunchMarks = readImageMarks(dirs.dir, sceneCount);
        if (!isQueueGroupApproved(preLaunchState, preLaunchMarks)) {
          return failJob('Las imágenes aprobadas de POV Contemplativo cambiaron durante la inspección.');
        }

        // Skeptic R1 #2 + R2 #2: if all requested videos already match their verified opening images
        // and we only needed group review, finish cleanly WITHOUT stamping un-animated scenes.
        if (scenesToAnimate.length === 0) {
          job.finishedAt = nowFn();
          job.status = 'done';
          job.pct = 100;
          job.step = `${sceneCount} imágenes aprobadas y escenas verificadas`;
          return { ok: true };
        }

        // Skeptic R5: if VIDS monthly quota became exhausted while Phase A/B were running, stop BEFORE Phase C
        // with the canonical quota error so ShortLaneQueue automatically reroutes to FLOW/GEMINI (0 attempts)!
        if (engine === 'VIDS' && deps.isVidsQuotaExhausted?.() === true) {
          return failJob('Cuota mensual de Google Vids agotada: se detiene antes de animar en VIDS para reasignar a Flow/Gemini.');
        }

        // Skeptic R2 #4: check people-on-VIDS guard BEFORE touching disk or launching Phase C!
        if (engine !== 'VIDS' && !allowPeopleNonVidsOnQuota && scenesToAnimate.some((s) => Boolean(s.hasPeople))) {
          return failJob(
            `Hay escenas con personas pendientes de animar en POV Contemplativo y la vía elegida es ${engine} (se requiere VIDS).`
          );
        }

        // Skeptic R3 #1: persist an explicit `pending-reanimation` marker for every stale scene BEFORE
        // starting Phase C so that even if Phase C fails or the server restarts after groupReview became `ok`,
        // subsequent inspections NEVER mistake the old MP4 for a video animated from the new opening image!
        if (staleSceneNums.size > 0) {
          preLaunchState.animatedImageMarks = { ...(preLaunchState.animatedImageMarks || {}) };
          let dirty = false;
          for (const n of staleSceneNums) {
            if (preLaunchState.animatedImageMarks[String(n)] !== preLaunchMarks[String(n)]) {
              if (!preLaunchState.animatedImageMarks[String(n)]) {
                preLaunchState.animatedImageMarks[String(n)] = 'pending-reanimation';
                dirty = true;
              }
            } else {
              preLaunchState.animatedImageMarks[String(n)] = 'pending-reanimation';
              dirty = true;
            }
          }
          if (dirty) saveState(preLaunchState);
        }

        // Skeptic R3 #2 + R5 #3: ALWAYS render Phase C outputs into an isolated temporary staging directory so
        // partial/cancelled files never leak into `dirs.dir` and originals stay untouched until each replacement is validated!
        const animOutDir = path.join(dirs.dir, `_reanim_tmp_${nowFn()}`);
        const orderedToAnimate = orderScenesRiskyFirst(scenesToAnimate, preLaunchState.recipe.riskyFirst);
        fs.mkdirSync(animOutDir, { recursive: true });
        for (const s of orderedToAnimate) {
          const srcImg = path.join(dirs.dir, sceneImageFileName(s.n));
          if (fs.existsSync(srcImg)) {
            fs.copyFileSync(srcImg, path.join(animOutDir, sceneImageFileName(s.n)));
          }
        }

        job.kind = 'scenes';
        job.step = orderedToAnimate[0] ? `Animando escena ${orderedToAnimate[0].n} primero (${engine})…` : 'Animando escenas…';
        let r: { ok: boolean; error?: string; warnings?: string[] } = { ok: false, error: 'No se pudieron animar las escenas.' };
        const succeededNums: number[] = [];
        const stillMissing: number[] = [];
        try {
          r = await deps
            .runPovShots({
              tid,
              docId,
              engine,
              ...(effectiveVidsQuotaExhausted ? { vidsQuotaExhausted: true } : {}),
              ...(opts?.manualFlowPeopleOverride ? { manualFlowPeopleOverride: true } : {}),
              own: { label: 'POV Contemplativo', about: `${preLaunchState.recipe.place}`.slice(0, 120) },
              outDir: animOutDir,
              stateFile,
              refPrompt: '',
              person: '',
              shots: orderedToAnimate.map((s) => ({
                n: s.n,
                imagePrompt: s.image,
                videoPrompt: buildContemplativeMotionPrompt(s),
                seconds: targetSec,
                hasPeople: s.hasPeople,
                imageOnly: false,
                approvedImageMark: preLaunchState.groupReview!.imageMarks[String(s.n)],
              })),
              progress: (step, pct) => {
                if (!job.cancelRequested) job.step = step;
                if (pct >= 0) job.pct = pct;
              },
              cancelled: () => Boolean(job.cancelRequested),
            })
            .then(
              (res) => ('error' in res ? { ok: false, error: res.error } : { ok: true, warnings: res.warnings || [] }),
              (e: any) => ({ ok: false, error: String(e?.message || 'No se pudieron animar las escenas.') })
            );

          // Skeptic R1 #3 + R2 #1 + R2 #3 + R3 #2 + R4 #2/#3/#4 + R5 #1:
          // Validate the candidate MP4 FIRST (async), THEN synchronously re-verify cancellation, recipe/baseAt,
          // and approved image marks with ZERO async gap before atomic install & state persistence!
          for (const s of orderedToAnimate) {
            const candidateValid = await hasValidSceneVideoOnDiskAsync(animOutDir, s.n, minSec, requireAudio);
            if (!candidateValid || job.cancelRequested) {
              stillMissing.push(s.n);
              continue;
            }
            const curInstallState = loadState(docId);
            const curInstallBaseAt = Number(curInstallState.recipe?.updatedAt) || Number(curInstallState.updatedAt) || 0;
            const curInstallMarks = readImageMarks(dirs.dir, sceneCount);
            if (
              !curInstallState.recipe ||
              Number(baseAt) !== curInstallBaseAt ||
              !isQueueGroupApproved(curInstallState, curInstallMarks) ||
              curInstallMarks[String(s.n)] !== preLaunchMarks[String(s.n)]
            ) {
              stillMissing.push(s.n);
              continue;
            }
            const candidateVid = path.join(animOutDir, sceneVideoFileName(s.n));
            const finalVid = path.join(dirs.dir, sceneVideoFileName(s.n));
            if (fs.existsSync(finalVid)) {
              const bakDir = path.join(dirs.dir, '_reemplazados');
              fs.mkdirSync(bakDir, { recursive: true });
              fs.copyFileSync(finalVid, path.join(bakDir, `${path.basename(finalVid, '.mp4')}_${nowFn()}.mp4`));
            }
            fs.renameSync(candidateVid, finalVid);
            clipProbeCache.delete(finalVid);
            curInstallState.animatedImageMarks = { ...(curInstallState.animatedImageMarks || {}) };
            if (preLaunchMarks[String(s.n)]) {
              curInstallState.animatedImageMarks[String(s.n)] = preLaunchMarks[String(s.n)];
            }
            saveState(curInstallState);
            succeededNums.push(s.n);
          }
        } finally {
          try {
            fs.rmSync(animOutDir, { recursive: true, force: true });
          } catch {}
        }

        job.finishedAt = nowFn();
        if (job.cancelRequested) {
          return failJob('Producción cancelada durante la animación de escenas.');
        }
        if (!r.ok || stillMissing.length > 0) {
          const errMsg = r.error || `Escenas sin video válido tras generar: ${stillMissing.join(', ')}.`;
          job.status = 'error';
          job.error = errMsg;
          return { ok: false, error: errMsg };
        }

        job.status = 'done';
        job.pct = 100;
        let allDone = true;
        for (const s of animState.recipe.scenes) {
          if (!(await hasValidSceneVideoOnDiskAsync(dirs.dir, s.n, minSec, requireAudio))) {
            allDone = false;
            break;
          }
        }
        job.step = r.warnings?.length
          ? `Escenas listas con avisos: ${r.warnings.join(' ')}`.slice(0, 400)
          : allDone
            ? `${sceneCount} escenas animadas`
            : `${orderedToAnimate.length} escena(s) animada(s)`;
        return { ok: true };
      } catch (err: any) {
        return failJob(String(err?.message || err || 'Error inesperado en POV Contemplativo.'));
      }
    })();
    return { ok: true, waitCompletion };
  };

  const stopForQueue = (docId: string): void => {
    const job = jobs.get(docId);
    if (job?.status === 'running') {
      job.cancelRequested = true;
      job.step = 'Parando…';
    }
    deps.stopPovShots(`povc-${docId}`);
  };

  return { inspectForQueue, inspectForQueueSync, launchScenesForQueue, stopForQueue };
}
