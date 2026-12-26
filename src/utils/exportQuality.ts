import type { ExportResolutionPreset } from '../components/CapCutEditor';

/**
 * Quality of the exported documentary (user, 12/26/2026: 16:9 goes out in 4K unless 8K is picked by hand; nearly
 * all the clips are 1080p and the same file also goes to Rumble). 9:16 stays in 2K.
 */
export type ExportRatio = '16:9' | '9:16';
export type ExportFps = 24 | 30 | 60;
export type ExportBitrateTier = 'standard' | 'recommended' | 'ultra' | 'custom';

export const DEFAULT_EXPORT_RESOLUTION: Record<ExportRatio, ExportResolutionPreset> = {
  '16:9': '4K_2160P',
  '9:16': '2K_1440P',
};

const isRes = (v: unknown): v is ExportResolutionPreset =>
  v === 'HD_1080P' || v === '2K_1440P' || v === '4K_2160P' || v === '8K_4320P';
const isFps = (v: unknown): v is ExportFps => v === 24 || v === 30 || v === 60;
const isTier = (v: unknown): v is ExportBitrateTier =>
  v === 'standard' || v === 'recommended' || v === 'ultra' || v === 'custom';

export function recommendedExportBitrates(res: ExportResolutionPreset): {
  standard: number;
  recommended: number;
  ultra: number;
} {
  switch (res) {
    case 'HD_1080P':
      return { standard: 12, recommended: 18, ultra: 28 };
    case '2K_1440P':
      return { standard: 24, recommended: 35, ultra: 50 };
    case '4K_2160P':
      return { standard: 45, recommended: 65, ultra: 95 };
    case '8K_4320P':
    default:
      return { standard: 100, recommended: 140, ultra: 200 };
  }
}

/**
 * A 16:9 "8K" that only this browser remembers is the old default written down by itself, not a choice: a quality
 * picked by hand is stored inside the documentary (EXPORT_RESOLUTION_16X9).
 */
export function isOldDefault8K(ratio: ExportRatio, rememberedByBrowser: unknown): boolean {
  return ratio === '16:9' && rememberedByBrowser === '8K_4320P';
}

/**
 * What a documentary is exported with in one format: what it has stored, else what this browser remembers for it
 * (`legacy`, already of this format), else the default.
 */
export function resolveDocExportQuality(
  promptConfig: Record<string, any> | null | undefined,
  legacy: Record<string, any> | null | undefined,
  ratio: ExportRatio
): { res: ExportResolutionPreset; fps: ExportFps; tier: ExportBitrateTier; mbps: number } {
  const cfg = promptConfig || {};
  const sfx = ratio === '9:16' ? '9X16' : '16X9';
  const chosenRes = cfg[`EXPORT_RESOLUTION_${sfx}`];
  // The bitrate remembered beside that old 8K was for 8K: it goes with it
  const dropRemembered = !isRes(chosenRes) && isOldDefault8K(ratio, legacy?.exportResolution);
  const remembered = dropRemembered ? null : legacy;
  const res: ExportResolutionPreset = isRes(chosenRes)
    ? chosenRes
    : isRes(remembered?.exportResolution)
    ? remembered.exportResolution
    : DEFAULT_EXPORT_RESOLUTION[ratio];
  const storedFps = Number(cfg[`EXPORT_FPS_${sfx}`]);
  const fps: ExportFps = isFps(storedFps)
    ? storedFps
    : ratio === '16:9' && isFps(legacy?.exportFps)
    ? legacy.exportFps
    : 30;
  const storedTier = cfg[`EXPORT_BITRATE_TIER_${sfx}`];
  const tier: ExportBitrateTier = isTier(storedTier)
    ? storedTier
    : isTier(remembered?.exportBitrateTier)
    ? remembered.exportBitrateTier
    : 'recommended';
  const tiers = recommendedExportBitrates(res);
  if (tier !== 'custom') return { res, fps, tier, mbps: tiers[tier] };
  const customMbps = Number(isTier(storedTier) ? cfg[`EXPORT_BITRATE_MBPS_${sfx}`] : remembered?.exportBitrateMbps);
  return Number.isFinite(customMbps) && customMbps >= 4 && customMbps <= 400
    ? { res, fps, tier, mbps: customMbps }
    : { res, fps, tier: 'recommended', mbps: tiers.recommended };
}
