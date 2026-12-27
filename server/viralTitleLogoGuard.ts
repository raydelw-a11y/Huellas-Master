/**
 * Vertical clearance guards between the top-left gold planet logo and the Viral Clips small title (12/26/2026).
 *
 * Why this exists:
 * `hookBannerTopPct` previously left only 2.5% from `logoBottomPct` to bare letter ink (`titleTopY`), which after
 * subtracting the title's upward outline + soft-shadow halo (`~0.8-1.0%`) shrank visual separation to ~1.7-1.9%
 * (~48 px at 2560h / ~18 px in 720p review copies). Wide fonts like `special_elite` wrapping into 2 small lines
 * ("OXFORD, 1941: THE MYTH / OF THE FIRST PATIENT") sat directly underneath the logo's lower edge.
 *
 * Keeping `hookBannerTopPct >= max(15.0, logoBottomPct + 4.0)` and computing `smallTitleTopY` from the actual
 * rendered halo padding (`smallTopPadPx`) + explicit gap (3.4% for 1 line, 4.0% for 2+ lines) guarantees clean
 * visual breathing room across all fonts and line counts while staying well above people's heads (~22% bottom).
 */

export const VIRAL_TITLE_MIN_TOP_PCT = 15.0;
export const VIRAL_TITLE_LOGO_CLEARANCE_PCT = 4.0;
export const VIRAL_SMALL_TITLE_GAP_1LINE_FRAC = 0.034;
export const VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC = 0.04;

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
