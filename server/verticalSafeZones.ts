/**
 * Single canonical source of truth for 9:16 vertical safe zones across ALL vertical formats
 * (Viral Clips, Trailers, POV Contemplativo, Did You Know, and Format Explorer).
 *
 * Raydel's rule (12/31/2026 09:38 AM): "usa los mismos safe spaces de todos los verticales".
 *
 * Coordinates are expressed as percentages of the full 9:16 frame (width x height, e.g. 1080x1920 or 1440x2560)
 * so every renderer and overlay stays clear of TikTok, Instagram Reels, YouTube Shorts, and Rumble UI chrome.
 */

export const VIRAL_TITLE_MIN_TOP_PCT = 15.0;
export const VIRAL_TITLE_LOGO_CLEARANCE_PCT = 4.0;
export const VIRAL_SMALL_TITLE_GAP_1LINE_FRAC = 0.034;
export const VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC = 0.04;

export interface VerticalSafeZonesSpec {
  readonly aspectRatio: '9:16';
  /** Outer UI-occluded margins across TikTok / Reels / YouTube Shorts / Rumble (percent of frame). */
  readonly platformUiMarginsPct: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
  /** Top-left gold planet logo placement bounds (percent of frame). */
  readonly logo: {
    readonly topPct: number;
    readonly leftPct: number;
    readonly maxBottomPct: number;
  };
  /** Top title / hook banner safe band (percent of frame). */
  readonly title: {
    readonly minTopPct: number;
    readonly logoClearancePct: number;
    readonly smallGap1LineFrac: number;
    readonly smallGapMultilineFrac: number;
    readonly maxBottomPct: number;
  };
  /** Subtitle safe band (strictly above bottom platform caption bar and clear of right-side action buttons). */
  readonly subtitles: {
    readonly topPct: number;
    readonly bottomPct: number;
    readonly leftPct: number;
    readonly rightPct: number;
  };
  /** Safe central region where key faces, text, and graphics never collide with platform chrome. */
  readonly safeContentBoxPct: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
}

export const VERTICAL_SAFE_ZONES: VerticalSafeZonesSpec = Object.freeze({
  aspectRatio: '9:16',
  platformUiMarginsPct: Object.freeze({
    top: 12.5,
    bottom: 21.0,
    left: 5.5,
    right: 14.0,
  }),
  logo: Object.freeze({
    topPct: 4.0,
    leftPct: 5.5,
    maxBottomPct: 11.0,
  }),
  title: Object.freeze({
    minTopPct: VIRAL_TITLE_MIN_TOP_PCT,
    logoClearancePct: VIRAL_TITLE_LOGO_CLEARANCE_PCT,
    smallGap1LineFrac: VIRAL_SMALL_TITLE_GAP_1LINE_FRAC,
    smallGapMultilineFrac: VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC,
    maxBottomPct: 24.0,
  }),
  subtitles: Object.freeze({
    topPct: 64.0,
    bottomPct: 78.0,
    leftPct: 7.0,
    rightPct: 15.0,
  }),
  safeContentBoxPct: Object.freeze({
    top: 15.0,
    bottom: 78.0,
    left: 5.5,
    right: 86.0,
  }),
});

export interface VerticalSafeZonesPx {
  outW: number;
  outH: number;
  safeLeftPx: number;
  safeRightPx: number;
  safeWidthPx: number;
  safeTopPx: number;
  safeBottomPx: number;
  safeHeightPx: number;
  subtitleTopPx: number;
  subtitleBottomPx: number;
  subtitleLeftPx: number;
  subtitleRightPx: number;
  subtitleMaxWidthPx: number;
  titleMinTopPx: number;
  titleMaxBottomPx: number;
}

export function computeVerticalSafeZonesPx(outW = 1080, outH = 1920): VerticalSafeZonesPx {
  const w = Math.max(1, Math.round(Number(outW) || 1080));
  const h = Math.max(1, Math.round(Number(outH) || 1920));
  const z = VERTICAL_SAFE_ZONES;
  const safeLeftPx = Math.round((w * z.safeContentBoxPct.left) / 100);
  const safeRightPx = Math.round((w * z.safeContentBoxPct.right) / 100);
  const safeTopPx = Math.round((h * z.safeContentBoxPct.top) / 100);
  const safeBottomPx = Math.round((h * z.safeContentBoxPct.bottom) / 100);
  const subtitleLeftPx = Math.round((w * z.subtitles.leftPct) / 100);
  const subtitleRightPx = Math.round((w * (100 - z.subtitles.rightPct)) / 100);
  return {
    outW: w,
    outH: h,
    safeLeftPx,
    safeRightPx,
    safeWidthPx: Math.max(1, safeRightPx - safeLeftPx),
    safeTopPx,
    safeBottomPx,
    safeHeightPx: Math.max(1, safeBottomPx - safeTopPx),
    subtitleTopPx: Math.round((h * z.subtitles.topPct) / 100),
    subtitleBottomPx: Math.round((h * z.subtitles.bottomPct) / 100),
    subtitleLeftPx,
    subtitleRightPx,
    subtitleMaxWidthPx: Math.max(1, subtitleRightPx - subtitleLeftPx),
    titleMinTopPx: Math.round((h * z.title.minTopPct) / 100),
    titleMaxBottomPx: Math.round((h * z.title.maxBottomPct) / 100),
  };
}

export function computeHookBannerTopPct(logoBottomPct: number): number {
  const bottom = Math.max(0, Number(logoBottomPct) || 0);
  return Math.max(VIRAL_TITLE_MIN_TOP_PCT, bottom + VIRAL_TITLE_LOGO_CLEARANCE_PCT);
}

export function computeViralSmallTitleTopY(input: {
  baseTitleTopY: number;
  outH: number;
  logoBottomPct: number;
  smallLineCount: number;
  /** Upward outline/shadow padding above the first line's ink in pixels (e.g. max(-w.smallY) or small.padTop). */
  smallTopPadPx?: number;
}): number {
  const outH = Math.max(1, Number(input.outH) || 2560);
  const baseTopY = Math.round(Number(input.baseTitleTopY) || 0);
  const logoBottomY = Math.round((outH * Math.max(0, Number(input.logoBottomPct) || 0)) / 100);
  const haloTopPx = Math.max(0, Math.round(Number(input.smallTopPadPx) || 0));
  const lines = Math.max(1, Math.round(Number(input.smallLineCount) || 1));
  const minGapFrac = lines >= 2 ? VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC : VIRAL_SMALL_TITLE_GAP_1LINE_FRAC;
  const minInkTopY = logoBottomY + haloTopPx + Math.round(outH * minGapFrac);
  return Math.max(baseTopY, minInkTopY);
}
