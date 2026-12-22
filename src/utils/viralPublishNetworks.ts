/**
 * Social networks tracked for each Viral Clip and Documentary Trailer.
 * Shared between client UI and server persistence so network keys, order,
 * and backward-compatible legacy "published" handling always stay in sync.
 */

export const VIRAL_SOCIAL_NETWORKS = ['youtube', 'facebook', 'instagram', 'tiktok', 'rumble'] as const;

export type ViralSocialNetwork = (typeof VIRAL_SOCIAL_NETWORKS)[number];

export const VIRAL_SOCIAL_NETWORK_LABEL: Record<ViralSocialNetwork, string> = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  rumble: 'Rumble',
};

/**
 * Deduplicates and orders a raw network list into canonical order.
 * Accepts missing/undefined values safely for legacy records that only have `published: true`.
 */
export function normalizePublishedNetworks(raw: unknown): ViralSocialNetwork[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<ViralSocialNetwork>();
  for (const item of raw) {
    const key = String(item || '').trim().toLowerCase() as ViralSocialNetwork;
    if ((VIRAL_SOCIAL_NETWORKS as readonly string[]).includes(key)) {
      seen.add(key);
    }
  }
  return VIRAL_SOCIAL_NETWORKS.filter((n) => seen.has(n));
}

/** True when either the legacy boolean or at least one social network is marked as published. */
export function isViralItemPublished(item: { published?: boolean; publishedNetworks?: unknown } | null | undefined): boolean {
  if (!item) return false;
  return Boolean(item.published) || normalizePublishedNetworks(item.publishedNetworks).length > 0;
}

/** Human-readable tooltip list of published networks (or legacy fallback label). */
export function formatPublishedNetworksTooltip(published?: boolean, publishedNetworks?: unknown): string {
  const nets = normalizePublishedNetworks(publishedNetworks);
  if (nets.length > 0) {
    return `Publicado en: ${nets.map((n) => VIRAL_SOCIAL_NETWORK_LABEL[n]).join(', ')}`;
  }
  return published ? 'Publicado (marca anterior sin redes especificadas)' : 'Sin publicar';
}
