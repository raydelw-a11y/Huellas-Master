// Helpers ensuring clips replaced with the same filename immediately refresh across
// the Stage 6 viewer, Stage 8/Editor, phone remote bridge, and managed blob URL caches.

export interface ClipVersionLike {
  clipNumber?: number;
  videoSavedAt?: number;
  videoSavedFileName?: string;
}

export interface ManagedBlobCacheEntry {
  fingerprint: string;
  url: string;
}

export interface BlobUrlApi {
  createObjectURL: (file: any) => string;
  revokeObjectURL: (url: string) => void;
}

/**
 * Ensures non-data/non-blob clip URLs carry `?v=<videoSavedAt>` whenever `videoSavedAt` is newer
 * than any existing `v` query parameter, preserving hash fragments (`#t=...`).
 */
export function stampClipMediaUrl(rawUrl: string, videoSavedAt?: number): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (clean.startsWith('data:') || clean.startsWith('blob:')) return clean;
  const savedTs = Math.floor(Number(videoSavedAt || 0));
  if (!Number.isFinite(savedTs) || savedTs <= 0) return clean;

  const hashIdx = clean.indexOf('#');
  const withoutHash = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
  const hashPart = hashIdx >= 0 ? clean.slice(hashIdx) : '';

  const qIdx = withoutHash.indexOf('?');
  const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '';
  const params = new URLSearchParams(query);
  const existingV = Math.floor(Number(params.get('v') || 0));
  if (Number.isFinite(existingV) && existingV >= savedTs) {
    return clean;
  }
  params.set('v', String(savedTs));
  const nextQuery = params.toString();
  return `${base}${nextQuery ? `?${nextQuery}` : ''}${hashPart}`;
}

/**
 * Deterministic signature of every clip's saved version (`clipNumber:videoSavedAt:videoSavedFileName`)
 * so the viewer detects external same-filename replacements and triggers a fresh folder scan.
 */
export function clipSavedVersionSignature(clips?: ClipVersionLike[] | null): string {
  if (!Array.isArray(clips) || clips.length === 0) return '';
  return clips
    .filter((c) => c && (Number(c.videoSavedAt || 0) > 0 || String(c.videoSavedFileName || '').trim()))
    .map((c) => `${Number(c.clipNumber || 0)}:${Math.floor(Number(c.videoSavedAt || 0))}:${String(c.videoSavedFileName || '').trim()}`)
    .sort()
    .join('|');
}

/**
 * Reuses a cached `blob:` URL only when `size`, `lastModified`, and `versionHint` (`videoSavedAt`)
 * all match. Otherwise revokes the old `blob:` URL immediately and creates a new one.
 */
export function replaceManagedBlobUrl(
  cache: Map<string, ManagedBlobCacheEntry>,
  cacheKey: string,
  file: { size: number; lastModified: number },
  versionHint?: number,
  api?: BlobUrlApi
): string {
  const urlApi: BlobUrlApi = api || {
    createObjectURL: (f: any) => URL.createObjectURL(f),
    revokeObjectURL: (u: string) => URL.revokeObjectURL(u),
  };
  const fp = `${Number(file.size || 0)}:${Math.floor(Number(file.lastModified || 0))}:${Math.floor(Number(versionHint || 0))}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.fingerprint === fp) {
    return cached.url;
  }
  // Create the new blob URL FIRST so a failure never leaves a dead revoked URL in cache,
  // and defer revoking the old URL briefly so in-flight consumers don't get cut off mid-render.
  const nextUrl = urlApi.createObjectURL(file);
  const prevUrl = cached?.url || '';
  cache.set(cacheKey, { fingerprint: fp, url: nextUrl });
  if (prevUrl && prevUrl !== nextUrl) {
    const revoke = () => {
      try {
        urlApi.revokeObjectURL(prevUrl);
      } catch {}
    };
    if (api) {
      // Deterministic synchronous revoke for unit tests with injected fake api
      revoke();
    } else if (typeof setTimeout === 'function') {
      const t = setTimeout(revoke, 5_000);
      (t as any)?.unref?.();
    } else {
      revoke();
    }
  }
  return nextUrl;
}

/** Canonical lookup key for a clip's verified `(videoUrl, opticalFlowUrl)` pair in the editor. */
export function opticalFlowVerificationKey(videoUrl?: string, opticalFlowUrl?: string): string {
  const src = String(videoUrl || '').trim();
  const opt = String(opticalFlowUrl || '').trim();
  if (!src || !opt) return '';
  return `${src}|${opt}`;
}

/**
 * Fails closed in the editor: a pre-baked optical-flow MP4 may ONLY be played instead of the
 * original clip after the server confirmed its SHA-256 sidecar matches the current source clip.
 */
export function shouldUseOpticalFlowInEditor(opts: {
  videoUrl?: string;
  opticalFlowUrl?: string;
  verifiedByKey?: Record<string, boolean | undefined> | null;
}): boolean {
  const key = opticalFlowVerificationKey(opts.videoUrl, opts.opticalFlowUrl);
  if (!key || !opts.verifiedByKey) return false;
  return opts.verifiedByKey[key] === true;
}
