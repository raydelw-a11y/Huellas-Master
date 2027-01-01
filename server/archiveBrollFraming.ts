/**
 * Shared framing helper for archive / static B-Roll images that do not naturally fill the target frame
 * (Raydel's rule, 01/01/2027: "Archivo que no llene la pantalla: alejado, sobre sí mismo desenfocado").
 *
 * Used by both `prepareArchiveImageForFormat` (still prep) and `renderStaticBrollImageTo4K60OnDisk`
 * (direct static B-Roll video render), so any non-16:9 (or non-9:16) archive image is automatically
 * placed centered and zoomed-out (88% max bounding box) over a softened, blurred copy of itself.
 *
 * Because the prepared output has exact target aspect ratio (e.g. 3840x2160), a second pass through
 * `renderStaticBrollImageTo4K60OnDisk` sees `ratioDiff === 0` and stays in `'cover'` mode without
 * double-shrinking or double-blurring.
 */

/** Tight 3% tolerance: absorbs pixel rounding (e.g. 1366x768) while catching 16:10, 3:2, 4:3, 1:1, portrait & ultrawide. */
export const ARCHIVE_ASPECT_TOLERANCE = 0.03;
/**
 * Maximum fraction of the canvas width/height occupied by the sharp foreground image in `contain` mode.
 * 0.88 leaves clear visual breathing room ("alejado") over the blurred self-backdrop.
 */
export const ARCHIVE_CONTAIN_FOREGROUND_SCALE = 0.88;
/**
 * Peak zoom allowed for centered Ken Burns over a `contain` frame (`0.88 * 1.08 = 0.9504 < 1.0`),
 * guaranteeing >= 2.48% margin on every side so no edge of the archive photo is ever clipped.
 */
export const ARCHIVE_CONTAIN_MAX_ZOOM = 1.08;

const evenDim = (n: number): number => Math.max(2, Math.round(n) & ~1);

/**
 * Parses visual dimensions from `ffmpeg -i <image>` stderr, accounting for EXIF 90°/270° rotation metadata
 * (`displaymatrix: rotation of ±90.00 degrees` or `rotate : 90|270`).
 */
export function parseFfmpegImageDims(stderr: string): { width: number; height: number } {
  const s = String(stderr || '');
  const m = s.match(/Video:[^\n]*?,\s*(\d{2,6})x(\d{2,6})\b/);
  if (!m) return { width: 0, height: 0 };
  const rawW = Number(m[1]);
  const rawH = Number(m[2]);
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) {
    return { width: 0, height: 0 };
  }
  const hasQuarterTurn =
    /displaymatrix:\s*rotation of\s*-?(?:90|270)(?:\.0+)?\s*degrees/i.test(s) ||
    /\brotate\s*:\s*-?(?:90|270)\b/i.test(s);
  return hasQuarterTurn ? { width: rawH, height: rawW } : { width: rawW, height: rawH };
}

export function shouldUseBlurredBackdropForArchive(
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number
): boolean {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    !Number.isFinite(targetWidth) ||
    !Number.isFinite(targetHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    targetWidth <= 0 ||
    targetHeight <= 0
  ) {
    return false;
  }
  const srcRatio = srcWidth / srcHeight;
  const targetRatio = targetWidth / targetHeight;
  return Math.abs(srcRatio / targetRatio - 1) > ARCHIVE_ASPECT_TOLERANCE;
}

export interface ArchivePreparedFilterResult {
  mode: 'contain' | 'cover';
  filterComplex: string;
  outputLabel: '[out]';
  fgMaxW: number;
  fgMaxH: number;
}

export function buildArchivePreparedFilterComplex(
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number,
  pixelFormat: 'yuvj420p' | 'yuv420p' = 'yuvj420p'
): ArchivePreparedFilterResult {
  const W = evenDim(targetWidth);
  const H = evenDim(targetHeight);
  const contain = shouldUseBlurredBackdropForArchive(srcWidth, srcHeight, W, H);
  if (!contain) {
    return {
      mode: 'cover',
      filterComplex: `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},setsar=1,format=${pixelFormat}[out]`,
      outputLabel: '[out]',
      fgMaxW: W,
      fgMaxH: H,
    };
  }
  const bgW = evenDim(W / 8);
  const bgH = evenDim(H / 8);
  const fgMaxW = evenDim(W * ARCHIVE_CONTAIN_FOREGROUND_SCALE);
  const fgMaxH = evenDim(H * ARCHIVE_CONTAIN_FOREGROUND_SCALE);
  // Keep foreground in rgba so transparent PNGs composite cleanly over the blurred backdrop (Skeptic review).
  const filterComplex = [
    '[0:v]split=2[srcbg][srcfg]',
    `[srcbg]scale=${bgW}:${bgH}:force_original_aspect_ratio=increase,crop=${bgW}:${bgH},format=yuv444p,gblur=sigma=7,eq=brightness=-0.3:saturation=0.6,scale=${W}:${H}:flags=bicubic[bg]`,
    `[srcfg]scale=${fgMaxW}:${fgMaxH}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba[fg]`,
    `[bg][fg]overlay=x=(main_w-overlay_w)/2:y=(main_h-overlay_h)/2:format=auto,setsar=1,format=${pixelFormat}[out]`,
  ].join(';');
  return {
    mode: 'contain',
    filterComplex,
    outputLabel: '[out]',
    fgMaxW,
    fgMaxH,
  };
}

/**
 * Returns centered, edge-safe zoompan expressions for `contain` archive frames so pan/tilt or excessive zoom
 * can never push any edge of the zoomed-out archive photo outside the canvas.
 */
export function buildArchiveContainZoompanExprs(
  motion: string,
  progressExpr: string
): { zExpr: string; xExpr: string; yExpr: string } {
  const delta = (ARCHIVE_CONTAIN_MAX_ZOOM - 1).toFixed(2);
  const maxZ = ARCHIVE_CONTAIN_MAX_ZOOM.toFixed(2);
  const isZoomOut = motion === 'zoom_out';
  return {
    zExpr: isZoomOut ? `'${maxZ}-${delta}*${progressExpr}'` : `'1.0+${delta}*${progressExpr}'`,
    xExpr: `'iw/2-(iw/zoom/2)'`,
    yExpr: `'ih/2-(ih/zoom/2)'`,
  };
}
