// Pure server-side freshness checks preventing stale open file descriptors and outdated
// optical-flow exports when a clip file is replaced with the exact same filename.

export interface CachedFdMeta {
  ino: number;
  size: number;
  mtimeMs: number;
  expiresAt: number;
  checkedAt: number;
  closed: boolean;
}

export interface DiskStatMeta {
  ino: number;
  size: number;
  mtimeMs: number;
}

export const CACHED_FD_RECHECK_INTERVAL_MS = 2_000;

/**
 * Decides whether a cached open iCloud/local file descriptor can still be reused:
 * - `'evict'`: closed, expired, `?v=` mismatch, or disk stat (`ino`, `size`, `mtimeMs`) changed.
 * - `'recheck_stat'`: cached metadata hasn't been verified against disk in >= 2 s (catches same-name external replacements even with no `?v=`).
 * - `'reuse'`: safe to stream from the cached file descriptor right now.
 */
export function shouldReuseCachedFd(
  cached: CachedFdMeta,
  opts: { now: number; expectedVersionMs?: number; diskStat?: DiskStatMeta | null }
): 'reuse' | 'recheck_stat' | 'evict' {
  if (cached.closed || cached.expiresAt <= opts.now) return 'evict';
  if (opts.diskStat) {
    if (
      opts.diskStat.ino !== cached.ino ||
      opts.diskStat.size !== cached.size ||
      Math.floor(opts.diskStat.mtimeMs) !== Math.floor(cached.mtimeMs)
    ) {
      return 'evict';
    }
    return 'reuse';
  }
  const expected = opts.expectedVersionMs;
  if (typeof expected === 'number' && Number.isFinite(expected) && expected > 0) {
    if (Math.floor(cached.mtimeMs) !== Math.floor(expected)) return 'recheck_stat';
  }
  if (opts.now - cached.checkedAt >= CACHED_FD_RECHECK_INTERVAL_MS) {
    return 'recheck_stat';
  }
  return 'reuse';
}

/**
 * Ensures final export NEVER substitutes a pre-baked optical-flow file generated from an older
 * version of the clip when the source file on disk was replaced with the same filename.
 */
export function shouldUseOpticalFlowForExport(opts: {
  sourceMtimeMs: number;
  optMtimeMs: number;
  videoSavedAt?: number;
}): boolean {
  const optMs = Number(opts.optMtimeMs || 0);
  const srcMs = Number(opts.sourceMtimeMs || 0);
  const savedMs = Number(opts.videoSavedAt || 0);
  if (!Number.isFinite(optMs) || optMs <= 0) return false;
  if (Number.isFinite(srcMs) && srcMs > 0 && optMs < srcMs) return false;
  if (Number.isFinite(savedMs) && savedMs > 0 && optMs < savedMs) return false;
  return true;
}
