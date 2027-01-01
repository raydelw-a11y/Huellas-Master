/**
 * Safe manual recipe saving (`POST /api/viral-clips/original/recipe`) and default-muted
 * scene audio resolution for `originals/` viral clips (Autonomy rule: 2nd-time fix for
 * Atocha v2 & Mohawk Escena_01).
 *
 * - Strict 3-environment fail-closed authorization passed via `deps.authorize`.
 * - Strict ID validation & symlink-safe confinement under `deps.originalsDir`.
 * - Strict CAS (`baseAt`) when modifying an existing recipe (prevents silent overwrites).
 * - Preserves `originalAt`, `shotsFolder`, `video` and `olderVideos` unless `resetAssets === true`.
 * - Atomic writes (`tmp + fsync + renameSync`) + backup in `anteriores/`.
 * - Scene base audio defaults to **`0` (MUTED)** to prevent Vids screams/voices from leaking in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  markEditedShots,
  normalizeViralOriginal,
  viralOriginalFolder,
  type ViralOriginalRecipe,
} from './shortOriginals';
import { validateShortOnScreenTitle } from '../src/utils/viralTitle';

export const ORIGINAL_SAFE_ID_RE = /^[A-Za-z0-9_-]{3,100}$/;
export const MAX_SCENE_NAT_GAIN = 0.35;
const DEFAULT_UNMUTED_GAIN = 0.18;

export const isSafeOriginalDocId = (v: unknown): v is string => typeof v === 'string' && ORIGINAL_SAFE_ID_RE.test(v.trim());
export const isSafeOriginalClipId = (v: unknown): v is string => typeof v === 'string' && ORIGINAL_SAFE_ID_RE.test(v.trim());

export interface OriginalSceneAudioOptions {
  keepAll?: boolean;
  keepScenes?: number[];
  muteScenes?: number[];
  natGain?: number;
}

const clampNatGain = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  if (typeof v !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_SCENE_NAT_GAIN, n));
};

const toShotIntList = (v: unknown): number[] => {
  if (!Array.isArray(v)) return [];
  const out = new Set<number>();
  for (const item of v) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= 199) out.add(n);
  }
  return [...out];
};

export function parseOriginalSceneAudioOptions(raw: unknown): OriginalSceneAudioOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: OriginalSceneAudioOptions = {};
  if (src.keepAll === true) out.keepAll = true;
  const keepScenes = toShotIntList(src.keepScenes);
  if (keepScenes.length > 0) out.keepScenes = keepScenes;
  const muteScenes = toShotIntList(src.muteScenes);
  if (muteScenes.length > 0) out.muteScenes = muteScenes;
  if (typeof src.natGain === 'number' && Number.isFinite(src.natGain)) {
    out.natGain = clampNatGain(src.natGain, 0);
  }
  return out;
}

/**
 * Resolves the natural base audio volume (`natGain`) for one Vids scene in `original/render`.
 * Defaults strictly to **`0` (MUTED)** so leaked voices/screams never spoil a render.
 */
export function resolveOriginalSceneNatGain(params: {
  shotNum: number;
  recipe?: Pick<ViralOriginalRecipe, 'shots' | 'keepSceneAudio'> | null;
  sceneAudio?: OriginalSceneAudioOptions;
}): number {
  const n = Number(params.shotNum);
  const sa = params.sceneAudio;
  const shot = params.recipe?.shots?.find((s) => Number(s.n) === n);
  const shotGain =
    typeof shot?.natGain === 'number' && Number.isFinite(shot.natGain) && shot.natGain > 0
      ? clampNatGain(shot.natGain, DEFAULT_UNMUTED_GAIN)
      : undefined;
  const requestGain =
    typeof sa?.natGain === 'number' && Number.isFinite(sa.natGain)
      ? clampNatGain(sa.natGain, DEFAULT_UNMUTED_GAIN)
      : undefined;

  if (sa?.muteScenes?.includes(n)) return 0;
  if (sa?.keepScenes?.includes(n)) return requestGain ?? shotGain ?? DEFAULT_UNMUTED_GAIN;
  if (sa?.keepAll === true) return requestGain ?? shotGain ?? DEFAULT_UNMUTED_GAIN;
  if (shot?.keepAudio === false) return 0;
  if (shot?.keepAudio === true) return shotGain ?? DEFAULT_UNMUTED_GAIN;
  if (params.recipe?.keepSceneAudio === true) return shotGain ?? DEFAULT_UNMUTED_GAIN;
  return 0;
}

export function originalFileMark(clipId: string): string {
  const safe = clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe === clipId ? safe : `${safe}.${crypto.createHash('sha1').update(clipId).digest('hex').slice(0, 8)}`;
}

function resolveRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function isConfinedInside(root: string, target: string): boolean {
  try {
    const realRoot = resolveRealAncestor(root);
    const realTarget = resolveRealAncestor(target);
    const rel = path.relative(realRoot, realTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

export interface SaveManualOriginalRecipeDeps {
  originalsDir: string;
  docExists: (docId: string) => boolean;
  /** Optional resolver matching `resolveViralOriginalFile` (supports texto-* aliases and fails closed on duplicates). */
  resolveOriginalFilePath?: (
    docId: string,
    clipId: string
  ) => { ok: true; filePath: string } | { ok: false; ambiguous: true; matches: string[] };
  /** Effective poster font widthFactor for `docId` (so save-time validation matches render-time validation). */
  titleWidthFactorForDoc?: (docId: string) => number;
  sanitizeText?: (t: string) => string;
  now?: () => number;
}

export function saveManualViralOriginalRecipe(
  params: {
    docId: unknown;
    clipId: unknown;
    recipe: unknown;
    baseAt?: unknown;
    resetAssets?: unknown;
  },
  deps: SaveManualOriginalRecipeDeps
):
  | { ok: true; at: number; saved: Record<string, any> }
  | { ok: false; status: number; conflict?: boolean; error: string } {
  const docId = String(params.docId ?? '').trim();
  const clipId = String(params.clipId ?? '').trim();
  if (!isSafeOriginalDocId(docId)) return { ok: false, status: 400, error: 'docId inválido.' };
  if (!isSafeOriginalClipId(clipId)) return { ok: false, status: 400, error: 'clipId inválido.' };
  if (!deps.docExists(docId)) return { ok: false, status: 404, error: 'No se encontró el documental.' };
  if (!params.recipe || typeof params.recipe !== 'object' || Array.isArray(params.recipe)) {
    return { ok: false, status: 400, error: 'Falta el objeto recipe.' };
  }

  const root = path.resolve(deps.originalsDir);
  if (fs.existsSync(root)) {
    try {
      const rst = fs.lstatSync(root);
      if (rst.isSymbolicLink() || !rst.isDirectory()) {
        return { ok: false, status: 403, error: 'La carpeta originals/ no es un directorio regular seguro.' };
      }
    } catch {
      return { ok: false, status: 403, error: 'No se pudo comprobar la carpeta originals/.' };
    }
  }

  let filePath = path.join(root, docId, `${originalFileMark(clipId)}.json`);
  if (deps.resolveOriginalFilePath) {
    const resolved = deps.resolveOriginalFilePath(docId, clipId);
    if (!resolved.ok) {
      return {
        ok: false,
        status: 409,
        conflict: true,
        error: `Receta ambigua para ${docId} · ${clipId} en múltiples fuentes texto-*.`,
      };
    }
    filePath = path.resolve(resolved.filePath);
  }
  const docDir = path.dirname(filePath);
  if (!isConfinedInside(root, docDir) || !isConfinedInside(root, filePath)) {
    return { ok: false, status: 403, error: 'Ruta de receta fuera de originals/.' };
  }

  let previous: Record<string, any> | null = null;
  if (fs.existsSync(filePath)) {
    try {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, status: 403, error: 'El archivo de receta no es un archivo regular seguro.' };
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        previous = parsed;
      } else {
        return { ok: false, status: 500, error: 'La receta guardada está dañada; se conserva intacta.' };
      }
    } catch {
      return { ok: false, status: 500, error: 'La receta guardada está dañada o ilegible; se conserva intacta.' };
    }
  }

  // Strict CAS (`baseAt`) prevents silent overwrites across tabs/agents.
  const hasPrevRecipe = Boolean(previous?.recipe);
  const prevAt = Number(previous?.at) || 0;
  if (hasPrevRecipe) {
    const provided = params.baseAt !== undefined && params.baseAt !== null && params.baseAt !== '' ? Number(params.baseAt) : NaN;
    if (prevAt <= 0 || !Number.isFinite(provided) || provided !== prevAt) {
      return {
        ok: false,
        status: 409,
        conflict: true,
        error: 'La receta cambió en otra pestaña o falta baseAt: recarga antes de guardar.',
      };
    }
  } else if (params.baseAt !== undefined && params.baseAt !== null && params.baseAt !== '' && Number(params.baseAt) !== 0) {
    return {
      ok: false,
      status: 409,
      conflict: true,
      error: 'El clip no tiene receta previa con ese baseAt: recarga antes de guardar.',
    };
  }

  const now = deps.now ? deps.now() : Date.now();
  const rawRecipe = params.recipe as Record<string, any>;
  const keepExistingAssets = hasPrevRecipe && params.resetAssets !== true;
  const effectiveOriginalAt =
    keepExistingAssets && Number(previous!.recipe.originalAt) > 0
      ? Number(previous!.recipe.originalAt)
      : now;
  const effectiveFolder =
    keepExistingAssets && typeof previous!.recipe.shotsFolder === 'string' && previous!.recipe.shotsFolder
      ? String(previous!.recipe.shotsFolder)
      : viralOriginalFolder(effectiveOriginalAt);

  const normalized = normalizeViralOriginal(
    { ...rawRecipe, originalAt: effectiveOriginalAt, shotsFolder: effectiveFolder },
    deps.sanitizeText || ((t) => t)
  );
  normalized.shots = markEditedShots(normalized.shots, rawRecipe.shots, previous?.recipe?.shots, now);

  if (!normalized.title || normalized.lines.length < 5 || normalized.shots.length < 8) {
    return {
      ok: false,
      status: 400,
      error: 'La receta del viral está incompleta: necesita título, al menos 5 frases y al menos 8 escenas.',
    };
  }
  const titleWf = deps.titleWidthFactorForDoc ? deps.titleWidthFactorForDoc(docId) : 1;
  const titleCheckEs = validateShortOnScreenTitle(normalized.title, { widthFactor: titleWf, where: 'El título en pantalla' });
  if (!titleCheckEs.ok) {
    return { ok: false, status: 400, error: titleCheckEs.error || 'El título en pantalla es demasiado largo.' };
  }
  if (normalized.textsEn?.title) {
    const titleCheckEn = validateShortOnScreenTitle(normalized.textsEn.title, { widthFactor: titleWf, where: 'El título en inglés en pantalla' });
    if (!titleCheckEn.ok) {
      return { ok: false, status: 400, error: titleCheckEn.error || 'El título en inglés en pantalla es demasiado largo.' };
    }
  }

  if (previous?.recipe) {
    const oldDir = path.join(docDir, 'anteriores');
    let oldFile = path.join(oldDir, `${path.basename(filePath, '.json')}_${prevAt || now}.json`);
    if (fs.existsSync(oldFile)) {
      oldFile = path.join(oldDir, `${path.basename(filePath, '.json')}_${prevAt || now}_${crypto.randomBytes(3).toString('hex')}.json`);
    }
    if (isConfinedInside(root, oldDir) && isConfinedInside(root, oldFile)) {
      writeJsonAtomicSync(oldFile, previous);
    }
  }

  const prevOlderVideos = Array.isArray(previous?.olderVideos) ? previous.olderVideos : [];
  const nextOlderVideos = !keepExistingAssets && previous?.video
    ? [previous.video, ...prevOlderVideos].slice(0, 30)
    : prevOlderVideos;

  const nextSaved: Record<string, any> = {
    clipId,
    recipe: normalized,
    at: now,
    ...(keepExistingAssets && previous?.video ? { video: previous.video } : {}),
    ...(nextOlderVideos.length > 0 ? { olderVideos: nextOlderVideos } : {}),
  };
  writeJsonAtomicSync(filePath, nextSaved);
  return { ok: true, at: now, saved: nextSaved };
}

export interface RegisterViralOriginalRecipeRouteDeps extends SaveManualOriginalRecipeDeps {
  authorize: (req: any) => boolean;
}

export function registerViralOriginalRecipeRoute(app: any, deps: RegisterViralOriginalRecipeRouteDeps) {
  app.post('/api/viral-clips/original/recipe', (req: any, res: any) => {
    if (!deps.authorize(req)) {
      return res.status(401).json({ ok: false, error: 'Acceso no autorizado.' });
    }
    const r = saveManualViralOriginalRecipe(
      {
        docId: req.body?.docId,
        clipId: req.body?.clipId,
        recipe: req.body?.recipe,
        baseAt: req.body?.baseAt,
        resetAssets: req.body?.resetAssets,
      },
      deps
    );
    if (r.ok === false) {
      return res.status(r.status).json({
        ok: false,
        ...(r.conflict ? { conflict: true } : {}),
        error: r.error,
      });
    }
    return res.json({ ok: true, at: r.at, saved: r.saved });
  });
}
