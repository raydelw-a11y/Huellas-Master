/**
 * Native support for 2 verified real archive images per vertical video
 * (virals, trailers, Did You Know, Format Explorer) — Raydel, 12/29/2026 9:22 PM:
 *
 * - Every vertical video carries 2 real archive images (public domain or verified license),
 *   confirmed by the Historian for that exact story & era, with on-screen credit and
 *   gentle camera motion WITHOUT altering the photograph.
 * - If 2 real archive images do not exist, an explicit Historian-confirmed disclosure is
 *   recorded instead of inventing or passing off an AI-generated image as archive.
 */
import path from 'node:path';

export const REQUIRED_VERTICAL_ARCHIVE_COUNT = 2;

export type VerticalVideoKind = 'viral' | 'trailer' | 'dyk' | 'format_explorer';
export type ArchiveMotionPreset = 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right';

export interface VerticalArchiveItem {
  /** Optional scene number in viral/trailer/DYK recipes where this archive photo is placed */
  sceneNumber?: number;
  /** Optional clip ID in Format Explorer specs */
  clipId?: string;
  /** Optional local path to the archive photograph (autonomous image extension only) */
  filePath?: string;
  /** On-screen credit text (e.g. "Library of Congress · 1906") */
  credit: string;
  /** Verified license (e.g. "Public Domain", "Dominio público", "CC0", "CC BY 4.0") */
  license: string;
  /** Provenance URL or archival catalog reference */
  sourceUrl: string;
  /** Strict origin guard: MUST be 'archive' (AI/generated origins are rejected) */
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

const ARCHIVE_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp)$/i;
const DISALLOWED_ORIGIN_RE = /\b(ai|ia|generated|generad[ao]|synthetic|gemini|flow|vids|nano|midjourney|dalle|sora|veo|omni|fake|inventad[ao])\b/i;
const ALLOWED_LICENSE_RE =
  /\b(public\s*domain|dominio\s*p[uú]blico|cc0|cc[- ]?by(?:[- ]?sa)?(?:\s*\d(?:\.\d)?)?|wikimedia|commons|library\s+of\s+congress|loc\.gov|national\s+archives|nara|smithsonian|open\s+access|no\s+known\s+restrictions|libre\s+de\s+derechos|sin\s+restricciones)\b/i;
const DISALLOWED_LICENSE_RE = /\b(all\s+rights\s+reserved|todos\s+los\s+derechos\s+reservados|copyright\s+only|sin\s+licencia|unknown|desconocida|getty|shutterstock|alamy|istock)\b/i;
const VALID_MOTIONS = new Set<ArchiveMotionPreset>(['zoom_in', 'zoom_out', 'pan_left', 'pan_right']);

export function isAllowedArchiveLicense(license: string): boolean {
  const s = String(license || '').trim();
  if (!s) return false;
  if (DISALLOWED_LICENSE_RE.test(s)) return false;
  return ALLOWED_LICENSE_RE.test(s);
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
 * Normalizes raw archive image entries while preserving invalid origin/license fields
 * so `validateVerticalArchiveRequirement` can reject them explicitly (never silently drop fake AI entries).
 */
export function normalizeVerticalArchiveImages(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => {
      const o = item as Record<string, unknown>;
      const sceneNumber = Number(o.sceneNumber);
      return {
        ...(Number.isInteger(sceneNumber) && sceneNumber > 0 ? { sceneNumber } : {}),
        ...(typeof o.clipId === 'string' && o.clipId.trim() ? { clipId: o.clipId.trim().slice(0, 80) } : {}),
        ...(typeof o.filePath === 'string' && o.filePath.trim() ? { filePath: o.filePath.trim().slice(0, 500) } : {}),
        credit: String(o.credit || '').trim().slice(0, 180),
        license: String(o.license || '').trim().slice(0, 140),
        sourceUrl: String(o.sourceUrl || '').trim().slice(0, 500),
        origin: String(o.origin ?? 'archive').trim().toLowerCase().slice(0, 60),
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
  kind: VerticalVideoKind;
}): VerticalArchiveAuditResult {
  const rawItems = normalizeVerticalArchiveImages(opts.archiveImages);
  const disclosure = normalizeVerticalArchiveDisclosure(opts.archiveDisclosure);
  const issues: VerticalArchiveIssue[] = [];
  const validItems: VerticalArchiveItem[] = [];
  const seenSources = new Set<string>();
  const seenFiles = new Set<string>();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const label = `imagen de archivo #${i + 1}`;
    const origin = String(item.origin || '').trim().toLowerCase();
    const credit = String(item.credit || '').trim();
    const license = String(item.license || '').trim();
    const sourceUrl = String(item.sourceUrl || '').trim();
    const filePath = typeof item.filePath === 'string' ? item.filePath.trim() : '';
    const historianVerified = item.historianVerified === true;

    let itemBad = false;
    if (origin !== 'archive' || DISALLOWED_ORIGIN_RE.test(origin) || DISALLOWED_ORIGIN_RE.test(credit)) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} no es una foto de archivo real (origen «${origin || 'desconocido'}»): nunca se hace pasar una imagen generada por archivo.`,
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
        text: `La ${label} no tiene licencia de dominio público o comprobada («${license || 'sin licencia'}»).`,
      });
      itemBad = true;
    }
    if (!sourceUrl || sourceUrl.length < 6) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `A la ${label} le falta la fuente verificable (URL o referencia de archivo).`,
      });
      itemBad = true;
    }
    if (filePath && !ARCHIVE_IMAGE_EXT_RE.test(path.extname(filePath))) {
      issues.push({
        code: 'archivo',
        stops: true,
        must: true,
        text: `La ${label} usa un formato de archivo no válido («${path.extname(filePath) || 'sin extensión'}»): solo .jpg, .png o .webp.`,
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

    const srcKey = sourceUrl.toLowerCase();
    const fileKey = filePath ? path.resolve(filePath).toLowerCase() : '';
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

    if (!itemBad) {
      if (srcKey) seenSources.add(srcKey);
      if (fileKey) seenFiles.add(fileKey);
      validItems.push({
        ...(typeof item.sceneNumber === 'number' ? { sceneNumber: item.sceneNumber } : {}),
        ...(typeof item.clipId === 'string' ? { clipId: item.clipId } : {}),
        ...(filePath ? { filePath } : {}),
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
