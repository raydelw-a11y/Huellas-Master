/**
 * Native support for 2 verified real archive images per vertical video
 * (virals, trailers, Did You Know, Format Explorer) — Raydel, 12/29/2026 9:22 PM:
 *
 * - Every vertical video carries 2 real archive images (public domain or verified license),
 *   confirmed by the Historian for that exact story & era, with on-screen credit and
 *   gentle camera motion WITHOUT altering the photograph.
 * - Mounted archive photos are verified by real file path AND SHA-256 against the
 *   Historian-approved record, and the on-screen credit comes strictly from that record.
 * - If 2 real archive images do not exist, an explicit Historian-confirmed disclosure is
 *   recorded instead of inventing or passing off an AI-generated image as archive.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REQUIRED_VERTICAL_ARCHIVE_COUNT = 2;

export type VerticalVideoKind = 'viral' | 'trailer' | 'dyk' | 'format_explorer';
export type ArchiveMotionPreset = 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right';

export interface VerticalArchiveItem {
  /** Optional scene number in viral/trailer/DYK recipes where this archive photo is placed */
  sceneNumber?: number;
  /** Optional clip ID in Format Explorer specs */
  clipId?: string;
  /** Local path to the verified archive photograph (autonomous image extension only) */
  filePath?: string;
  /** Lowercase 64-hex SHA-256 of the verified archive photograph bytes */
  sha256?: string;
  /** On-screen credit text (e.g. "Library of Congress · 1906") */
  credit: string;
  /** Full recognized license string (e.g. "Public Domain", "Dominio público", "CC0", "CC BY 4.0") */
  license: string;
  /** Verifiable http(s) provenance URL */
  sourceUrl: string;
  /** Strict explicit origin guard: MUST be explicitly 'archive' */
  origin: 'archive';
  /** Historian confirmation that the photograph belongs to this exact story and era */
  historianVerified: boolean;
  /** Optional short verification note from the Historian */
  historianNote?: string;
  /** Gentle motion preset without altering the photo (default 'zoom_in') */
  motion?: ArchiveMotionPreset;
}

export interface VerticalArchiveDisclosure {
  /** Explicit explanation when fewer than 2 real archive images exist for this topic/era */
  unavailableReason: string;
  /** Confirmed by the Historian (never substitute AI-generated images as archive) */
  historianConfirmed: boolean;
}

export interface VerticalArchiveIssue {
  code: 'archivo';
  stops: boolean;
  must?: boolean;
  text: string;
}

export interface VerticalArchiveAuditResult {
  ok: boolean;
  verifiedCount: number;
  requiredCount: number;
  validItems: VerticalArchiveItem[];
  issues: VerticalArchiveIssue[];
}

/**
 * Independent server-side Historian approval record bound to a specific story (`storyKey`)
 * and verified archive photographs (by realPath + SHA-256). Recipes CANNOT forge this record.
 */
export interface HistorianApprovalRecord {
  storyKey: string;
  approvedAt: number;
  approvedBy: 'historian';
  items: VerticalArchiveItem[];
  disclosure?: VerticalArchiveDisclosure;
}

const ARCHIVE_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp)$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DISALLOWED_ORIGIN_RE = /\b(ai|ia|generated|generad[ao]|synthetic|gemini|flow|vids|nano|midjourney|dalle|sora|veo|omni|fake|inventad[ao])\b/i;
const VALID_MOTIONS = new Set<ArchiveMotionPreset>(['zoom_in', 'zoom_out', 'pan_left', 'pan_right']);

/**
 * Full-string allowlist of recognized public-domain / open archive licenses (Skeptic #2).
 * Substring matching is forbidden so phrases like "Not public domain" are strictly rejected.
 */
const EXACT_ALLOWED_LICENSES_RE =
  /^(?:public\s+domain(?:\s*\((?:pd-us|pd-old|us-gov|cc0|usa)\))?|dominio\s+p[uú]blico(?:\s*\((?:ee\.?\s*uu\.?|pd-us|pd-old|cc0)\))?|pd-(?:us|old|old-\d+|gov|usgov|art|scan|1923)|cc0(?:\s+1\.0)?|cc[- ]by(?:[- ]sa)?\s+(?:1\.0|2\.0|2\.5|3\.0|4\.0)(?:\s+(?:deed|unported|international))?|no\s+known\s+(?:copyright\s+)?restrictions|sin\s+restricciones(?:\s+de\s+derechos)?\s+conocidas|libre\s+de\s+derechos|smithsonian\s+open\s+access|library\s+of\s+congress\s+public\s+domain|nara\s+public\s+domain|national\s+archives\s+public\s+domain|wikimedia\s+commons\s+public\s+domain)$/i;

export function isAllowedArchiveLicense(license: string): boolean {
  const s = String(license || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  return EXACT_ALLOWED_LICENSES_RE.test(s);
}

export function isValidArchiveSourceUrl(rawUrl: string): boolean {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (!u.hostname || !u.hostname.includes('.')) return false;
    return true;
  } catch {
    return false;
  }
}

export function computeArchiveFileSha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function resolveSafeArchiveFilePath(
  candidate: string,
  allowedRoots?: string[]
): { ok: true; realPath: string } | { ok: false; error: string } {
  const raw = String(candidate || '').trim();
  if (!raw) return { ok: false, error: 'Ruta de imagen de archivo vacía.' };
  if (raw.includes('\0')) return { ok: false, error: 'Ruta de imagen de archivo inválida.' };
  // Skeptic R2 #3: NEVER touch disk or compute hashes without an explicit non-empty allowedRoots list.
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return { ok: false, error: 'Faltan carpetas autorizadas (allowedFileRoots) para leer imágenes de archivo.' };
  }
  const ext = path.extname(raw).toLowerCase();
  if (!ARCHIVE_IMAGE_EXT_RE.test(ext)) {
    return { ok: false, error: `Formato de imagen de archivo no permitido («${ext || 'sin extensión'}»): solo .jpg, .png o .webp.` };
  }
  const abs = path.resolve(raw);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(abs);
  } catch {
    return { ok: false, error: `No existe la imagen de archivo en disco (${path.basename(abs)}).` };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, error: `La imagen de archivo debe ser un archivo regular (sin enlaces simbólicos): ${path.basename(abs)}.` };
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(abs);
  } catch {
    return { ok: false, error: `No se pudo resolver la ruta real de la imagen de archivo (${path.basename(abs)}).` };
  }
  const inside = allowedRoots.some((root) => {
    if (!root) return false;
    try {
      const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
      return realPath === realRoot || realPath.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  });
  if (!inside) {
    return { ok: false, error: `Imagen de archivo fuera de las carpetas permitidas (${path.basename(abs)}).` };
  }
  return { ok: true, realPath };
}

function safeStoryKeyFile(storyKey: string): string {
  const clean = String(storyKey || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '_');
  if (!clean || clean === '.' || clean === '..') throw new Error('storyKey inválido para registro del Historiador.');
  return `${clean}.json`;
}

/**
 * Independent server-side registry where ONLY the Historian records verified archive photographs
 * (bound to `storyKey`, `realPath`, and `sha256`). Recipes cannot forge approvals.
 */
export function createHistorianArchiveRegistry(registryDir: string) {
  const rootDir = path.resolve(registryDir);

  const ensureSafeDir = () => {
    if (fs.existsSync(rootDir)) {
      const st = fs.lstatSync(rootDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('El directorio del registro del Historiador no es una carpeta regular segura.');
      }
    } else {
      fs.mkdirSync(rootDir, { recursive: true });
    }
  };

  const registerApproval = (opts: {
    storyKey: string;
    items: Array<Omit<VerticalArchiveItem, 'sha256'> & { filePath: string; sha256?: string }>;
    disclosure?: VerticalArchiveDisclosure;
    allowedRoots: string[];
  }): { ok: true; record: HistorianApprovalRecord } | { ok: false; error: string } => {
    const storyKey = String(opts.storyKey || '').trim();
    if (!storyKey) return { ok: false, error: 'storyKey es obligatorio para registrar la aprobación del Historiador.' };
    if (!Array.isArray(opts.allowedRoots) || opts.allowedRoots.length === 0) {
      return { ok: false, error: 'allowedRoots es obligatorio para registrar imágenes de archivo.' };
    }
    const prepared: VerticalArchiveItem[] = [];
    for (let i = 0; i < (opts.items || []).length; i++) {
      const raw = opts.items[i];
      const safe = resolveSafeArchiveFilePath(raw.filePath, opts.allowedRoots);
      if (safe.ok === false) return { ok: false, error: `item[${i}]: ${safe.error}` };
      const sha256 = computeArchiveFileSha256(safe.realPath);
      if (raw.sha256 && raw.sha256.trim().toLowerCase() !== sha256) {
        return { ok: false, error: `item[${i}]: la huella SHA-256 proporcionada no coincide con el archivo en disco.` };
      }
      prepared.push({
        ...raw,
        filePath: safe.realPath,
        sha256,
        origin: raw.origin,
        historianVerified: raw.historianVerified === true,
      });
    }
    const audit = validateVerticalArchiveRequirement({
      archiveImages: prepared,
      archiveDisclosure: opts.disclosure,
      enforce: true,
      requireFileVerification: true,
      allowedFileRoots: opts.allowedRoots,
      kind: 'viral',
    });
    const blocker = audit.issues.find((x) => x.stops);
    if (blocker) return { ok: false, error: blocker.text };

    ensureSafeDir();
    const record: HistorianApprovalRecord = {
      storyKey,
      approvedAt: Date.now(),
      approvedBy: 'historian',
      items: audit.validItems,
      ...(opts.disclosure ? { disclosure: normalizeVerticalArchiveDisclosure(opts.disclosure) } : {}),
    };
    const target = path.join(rootDir, safeStoryKeyFile(storyKey));
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return { ok: true, record };
  };

  const readApproval = (storyKey: string): HistorianApprovalRecord | null => {
    try {
      const target = path.join(rootDir, safeStoryKeyFile(storyKey));
      if (!fs.existsSync(target)) return null;
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as HistorianApprovalRecord;
      if (!parsed || parsed.approvedBy !== 'historian' || parsed.storyKey !== String(storyKey).trim()) return null;
      if (!Array.isArray(parsed.items)) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  return { registryDir: rootDir, registerApproval, readApproval };
}

/**
 * Matches a mounted archive file (by realPath AND SHA-256) strictly against an independent
 * server-side `HistorianApprovalRecord` bound to the expected `storyKey`.
 */
export function matchMountedArchiveAgainstHistorian(opts: {
  filePath: string;
  allowedRoots: string[];
  historianApproval: HistorianApprovalRecord | null | undefined;
  expectedStoryKey?: string;
}): { ok: true; realPath: string; sha256: string; item: VerticalArchiveItem } | { ok: false; error: string } {
  const safe = resolveSafeArchiveFilePath(opts.filePath, opts.allowedRoots);
  if (safe.ok === false) return safe;
  const approval = opts.historianApproval;
  if (!approval || approval.approvedBy !== 'historian' || !Array.isArray(approval.items) || approval.items.length === 0) {
    return {
      ok: false,
      error: 'Falta el registro independiente de aprobación del Historiador para montar imágenes de archivo.',
    };
  }
  if (opts.expectedStoryKey && approval.storyKey !== opts.expectedStoryKey) {
    return {
      ok: false,
      error: `El registro del Historiador pertenece a otra historia («${approval.storyKey}» ≠ «${opts.expectedStoryKey}»).`,
    };
  }
  const actualSha = computeArchiveFileSha256(safe.realPath);
  const normReal = path.resolve(safe.realPath).toLowerCase();
  const matched = approval.items.find(
    (item) =>
      item.historianVerified === true &&
      item.origin === 'archive' &&
      item.filePath &&
      item.sha256 &&
      path.resolve(item.filePath).toLowerCase() === normReal &&
      item.sha256.toLowerCase() === actualSha
  );
  if (!matched) {
    return {
      ok: false,
      error: `La imagen de archivo (${path.basename(safe.realPath)}) no coincide por ruta real y SHA-256 con el registro independiente del Historiador.`,
    };
  }
  return { ok: true, realPath: safe.realPath, sha256: actualSha, item: matched };
}

export function normalizeArchiveMotion(raw: unknown): ArchiveMotionPreset {
  const s = String(raw || '').trim().toLowerCase() as ArchiveMotionPreset;
  return VALID_MOTIONS.has(s) ? s : 'zoom_in';
}

export function normalizeVerticalArchiveDisclosure(raw: unknown): VerticalArchiveDisclosure | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const unavailableReason = String(o.unavailableReason || o.reason || '').trim().slice(0, 400);
  if (!unavailableReason) return undefined;
  return {
    unavailableReason,
    historianConfirmed: o.historianConfirmed === true,
  };
}

/**
 * Normalizes raw archive image entries WITHOUT defaulting omitted `origin` to `'archive'` (Skeptic #2),
 * preserving missing/invalid fields so `validateVerticalArchiveRequirement` rejects them explicitly.
 */
export function normalizeVerticalArchiveImages(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => {
      const o = item as Record<string, unknown>;
      const sceneNumber = Number(o.sceneNumber);
      const sha = typeof o.sha256 === 'string' ? o.sha256.trim().toLowerCase().slice(0, 64) : '';
      return {
        ...(Number.isInteger(sceneNumber) && sceneNumber > 0 ? { sceneNumber } : {}),
        ...(typeof o.clipId === 'string' && o.clipId.trim() ? { clipId: o.clipId.trim().slice(0, 80) } : {}),
        ...(typeof o.filePath === 'string' && o.filePath.trim() ? { filePath: o.filePath.trim().slice(0, 500) } : {}),
        ...(sha ? { sha256: sha } : {}),
        credit: String(o.credit || '').trim().slice(0, 180),
        license: String(o.license || '').trim().slice(0, 140),
        sourceUrl: String(o.sourceUrl || '').trim().slice(0, 500),
        origin: String(o.origin ?? '').trim().toLowerCase().slice(0, 60),
        historianVerified: o.historianVerified === true,
        ...(typeof o.historianNote === 'string' && o.historianNote.trim()
          ? { historianNote: o.historianNote.trim().slice(0, 300) }
          : {}),
        motion: normalizeArchiveMotion(o.motion),
      };
    });
}

export function validateVerticalArchiveRequirement(opts: {
  archiveImages?: unknown;
  archiveDisclosure?: unknown;
  /** When true, fewer than 2 verified archive images without Historian disclosure is a HARD blocker (`stops: true, must: true`). */
  enforce?: boolean;
  /** When true, every archive item MUST point to an existing real regular file on disk with matching SHA-256. */
  requireFileVerification?: boolean;
  /** Optional allowed directory roots for archive image files on disk. */
  allowedFileRoots?: string[];
  kind: VerticalVideoKind;
}): VerticalArchiveAuditResult {
  const rawItems = normalizeVerticalArchiveImages(opts.archiveImages);
  const disclosure = normalizeVerticalArchiveDisclosure(opts.archiveDisclosure);
  const issues: VerticalArchiveIssue[] = [];
  const validItems: VerticalArchiveItem[] = [];
  const seenSources = new Set<string>();
  const seenFiles = new Set<string>();
  const seenHashes = new Set<string>();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const label = `imagen de archivo #${i + 1}`;
    const origin = String(item.origin || '').trim().toLowerCase();
    const credit = String(item.credit || '').trim();
    const license = String(item.license || '').trim();
    const sourceUrl = String(item.sourceUrl || '').trim();
    const filePath = typeof item.filePath === 'string' ? item.filePath.trim() : '';
    const declaredSha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    const historianVerified = item.historianVerified === true;

    let itemBad = false;
    if (origin !== 'archive' || DISALLOWED_ORIGIN_RE.test(origin) || DISALLOWED_ORIGIN_RE.test(credit)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} debe declarar explícitamente origin='archive' y ser una foto real (recibido «${origin || 'vacío'}»): nunca se hace pasar una imagen generada por archivo.`,
      });
      itemBad = true;
    }
    if (!credit || credit.length < 4) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `A la ${label} le falta el crédito en pantalla (p. ej. «Library of Congress · 1906»).`,
      });
      itemBad = true;
    }
    if (!isAllowedArchiveLicense(license)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} no tiene una licencia de dominio público o abierta reconocida completa («${license || 'sin licencia'}»).`,
      });
      itemBad = true;
    }
    if (!isValidArchiveSourceUrl(sourceUrl)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `A la ${label} le falta una URL verificable http(s) de archivo («${sourceUrl || 'vacía'}»).`,
      });
      itemBad = true;
    }
    if (!historianVerified) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} («${credit || sourceUrl || 'sin título'}») aún no está confirmada por el Historiador como auténtica de esta historia y época.`,
      });
      itemBad = true;
    }

    let resolvedRealPath = '';
    let verifiedSha = '';
    if (opts.requireFileVerification || filePath) {
      if (!filePath) {
        issues.push({
          code: 'archivo',
          stops: true,
          must: true,
          text: `A la ${label} le falta la ruta al archivo real en disco.`,
        });
        itemBad = true;
      } else {
        const pathCheck = resolveSafeArchiveFilePath(filePath, opts.allowedFileRoots);
        if (pathCheck.ok === false) {
          issues.push({ code: 'archivo', stops: true, must: true, text: `${label}: ${pathCheck.error}` });
          itemBad = true;
        } else {
          resolvedRealPath = pathCheck.realPath;
          const actualSha = computeArchiveFileSha256(resolvedRealPath);
          if (!SHA256_HEX_RE.test(declaredSha)) {
            issues.push({
              code: 'archivo',
              stops: true,
              must: true,
              text: `A la ${label} le falta la huella SHA-256 registrada por el Historiador para verificar que el archivo montado no cambió.`,
            });
            itemBad = true;
          } else if (declaredSha !== actualSha) {
            issues.push({
              code: 'archivo',
              stops: true,
              must: true,
              text: `La ${label} no coincide con la huella SHA-256 aprobada por el Historiador (el archivo en disco fue alterado o sustituido).`,
            });
            itemBad = true;
          } else {
            verifiedSha = actualSha;
          }
        }
      }
    } else if (declaredSha && !SHA256_HEX_RE.test(declaredSha)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} tiene una huella SHA-256 inválida.`,
      });
      itemBad = true;
    }

    const srcKey = sourceUrl.toLowerCase();
    const fileKey = resolvedRealPath ? resolvedRealPath.toLowerCase() : '';
    const shaKey = verifiedSha || (SHA256_HEX_RE.test(declaredSha) ? declaredSha : '');
    if (srcKey && seenSources.has(srcKey)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} repite la misma fuente de archivo (${sourceUrl}): deben ser ${REQUIRED_VERTICAL_ARCHIVE_COUNT} imágenes reales distintas.`,
      });
      itemBad = true;
    }
    if (fileKey && seenFiles.has(fileKey)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} repite el mismo archivo en disco: deben ser ${REQUIRED_VERTICAL_ARCHIVE_COUNT} imágenes reales distintas.`,
      });
      itemBad = true;
    }
    if (shaKey && seenHashes.has(shaKey)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} repite la misma huella SHA-256 (misma fotografía duplicada): deben ser ${REQUIRED_VERTICAL_ARCHIVE_COUNT} imágenes reales distintas.`,
      });
      itemBad = true;
    }

    if (!itemBad) {
      if (srcKey) seenSources.add(srcKey);
      if (fileKey) seenFiles.add(fileKey);
      if (shaKey) seenHashes.add(shaKey);
      validItems.push({
        ...(typeof item.sceneNumber === 'number' ? { sceneNumber: item.sceneNumber } : {}),
        ...(typeof item.clipId === 'string' ? { clipId: item.clipId } : {}),
        ...(resolvedRealPath ? { filePath: resolvedRealPath } : filePath ? { filePath } : {}),
        ...(shaKey ? { sha256: shaKey } : {}),
        credit,
        license,
        sourceUrl,
        origin: 'archive',
        historianVerified: true,
        ...(typeof item.historianNote === 'string' ? { historianNote: item.historianNote } : {}),
        motion: normalizeArchiveMotion(item.motion),
      });
    }
  }

  if (validItems.length < REQUIRED_VERTICAL_ARCHIVE_COUNT) {
    const hasValidDisclosure = Boolean(
      disclosure && disclosure.historianConfirmed === true && disclosure.unavailableReason.length >= 15
    );
    if (hasValidDisclosure) {
      issues.push({
        code: 'archivo',
        stops: false,
        text: `Aviso de archivo (${opts.kind}): solo existen ${validItems.length}/${REQUIRED_VERTICAL_ARCHIVE_COUNT} imagen(es) de archivo reales verificadas (${disclosure!.unavailableReason}). No se inventa ni se sustituye por imagen generada.`,
      });
    } else if (disclosure && !disclosure.historianConfirmed) {
      issues.push({
        code: 'archivo',
        stops: Boolean(opts.enforce),
        must: Boolean(opts.enforce),
        text: `El aviso de falta de imágenes de archivo requiere confirmación del Historiador (lleva ${validItems.length}/${REQUIRED_VERTICAL_ARCHIVE_COUNT} verificadas).`,
      });
    } else {
      issues.push({
        code: 'archivo',
        stops: Boolean(opts.enforce),
        must: Boolean(opts.enforce),
        text: `Cada video vertical lleva ${REQUIRED_VERTICAL_ARCHIVE_COUNT} imágenes de archivo reales verificadas por el Historiador con crédito en pantalla (actualmente ${validItems.length}/${REQUIRED_VERTICAL_ARCHIVE_COUNT}). Si no existen ${REQUIRED_VERTICAL_ARCHIVE_COUNT}, regístralo con confirmación del Historiador sin inventar ni usar IA.`,
      });
    }
  }

  return {
    ok: !issues.some((x) => x.stops),
    verifiedCount: validItems.length,
    requiredCount: REQUIRED_VERTICAL_ARCHIVE_COUNT,
    validItems,
    issues,
  };
}

/**
 * Builds a gentle Ken Burns motion filter for a real archive still photograph in 9:16 vertical video
 * WITHOUT altering the photograph's colors, contrast, blacks, or grain (no eq/lutyuv/vignette).
 * Mirrors the smooth, respectful archival motion used at the end of Split Wire v9.
 */
export function buildArchivePhotoMotionFilter(opts: {
  inputIdx: number;
  outW: number;
  outH: number;
  fps: number;
  durSec: number;
  motion?: ArchiveMotionPreset;
  outLabel: string;
}): string {
  const outW = Math.max(2, Math.round(opts.outW / 2) * 2);
  const outH = Math.max(2, Math.round(opts.outH / 2) * 2);
  const fps = Math.max(12, Math.min(60, Math.round(opts.fps || 30)));
  const frames = Math.max(1, Math.round(Math.max(0.2, opts.durSec) * fps));
  const motion = normalizeArchiveMotion(opts.motion);

  // Oversample 1.12x so gentle 6% zoom or 5% pan stays crisp with zero black edges and zero photo alteration.
  const workW = Math.round((outW * 1.12) / 2) * 2;
  const workH = Math.round((outH * 1.12) / 2) * 2;
  const denom = Math.max(1, frames - 1);

  let zExpr = `1.00+0.06*(on/${denom})`;
  let xExpr = '(iw-iw/zoom)/2';
  const yExpr = '(ih-ih/zoom)/2';

  if (motion === 'zoom_out') {
    zExpr = `1.06-0.06*(on/${denom})`;
  } else if (motion === 'pan_left') {
    zExpr = '1.06';
    xExpr = `(iw-iw/zoom)*(0.85-0.70*(on/${denom}))`;
  } else if (motion === 'pan_right') {
    zExpr = '1.06';
    xExpr = `(iw-iw/zoom)*(0.15+0.70*(on/${denom}))`;
  }

  return (
    `[${opts.inputIdx}:v]scale=${workW}:${workH}:force_original_aspect_ratio=increase:flags=lanczos,` +
    `crop=${workW}:${workH},` +
    `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${outW}x${outH}:fps=${fps},` +
    `trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[${opts.outLabel}]`
  );
}

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const whole = Math.floor(r);
  const cs = Math.min(99, Math.round((r - whole) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escAssText(text: string): string {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/**
 * Generates clean ASS subtitle events for on-screen archive image credits in vertical videos
 * (positioned inside the upper-left safe zone, non-intrusive, never covering captions or top-right logo).
 */
export function buildArchiveCreditAss(
  cues: Array<{ startSec: number; endSec: number; credit: string }>,
  outW = 1080,
  outH = 1920
): string {
  const valid = cues.filter((c) => c.credit && c.credit.trim() && c.endSec > c.startSec + 0.05);
  if (!valid.length) return '';
  const fontSize = Math.max(22, Math.round(outH * 0.0155));
  const marginL = Math.round(outW * 0.05);
  const marginV = Math.round(outH * 0.065);
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${outW}`,
    `PlayResY: ${outH}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ArchiveCredit,Arial,${fontSize},&H1AF2F2F2,&H00FFFFFF,&H66000000,&H99000000,0,0,0,0,100,100,0.4,0,3,6,0,7,${marginL},${marginL},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const lines = valid.map((c) => {
    const label = escAssText(/^archivo\s*:/i.test(c.credit) ? c.credit : `Archivo: ${c.credit}`);
    return `Dialogue: 8,${assTime(c.startSec)},${assTime(c.endSec)},ArchiveCredit,,0,0,0,,{\\fad(180,180)}${label}`;
  });
  return [...header, ...lines].join('\n');
}
