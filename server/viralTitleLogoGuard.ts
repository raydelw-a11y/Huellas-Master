/**
 * Re-exports vertical title/logo clearance helpers from the single canonical vertical safe-zone module
 * (`server/verticalSafeZones.ts`) so all vertical formats and Format Explorer share one source of truth.
 */
export {
  VIRAL_TITLE_MIN_TOP_PCT,
  VIRAL_TITLE_LOGO_CLEARANCE_PCT,
  VIRAL_SMALL_TITLE_GAP_1LINE_FRAC,
  VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC,
  VERTICAL_SAFE_ZONES,
  computeVerticalSafeZonesPx,
  computeHookBannerTopPct,
  computeViralSmallTitleTopY,
  type VerticalSafeZonesSpec,
  type VerticalSafeZonesPx,
} from './verticalSafeZones';
