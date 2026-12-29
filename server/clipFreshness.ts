// Pure server-side freshness checks preventing stale open file descriptors and outdated
// optical-flow exports when a clip file is replaced with the exact same filename.
import fs from 'node:fs';
import crypto from 'node:crypto';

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

export interface OpticalFlowSourceMeta {
  sourceSha256: string;
  sourceSize: number;
  sourceMtimeMs: number;
  sourcePath?: string;
  createdAt?: number;
}

export const CACHED_FD_RECHECK_INTERVAL_MS = 2_000;

export const isMutableClipPath = (filePath: string): boolean =>
  /(?:^|\/|\\)(?:05_Clips_Video|Clips_Aprobados|_Descartados_Auditoria)(?:\/|\\)/i.test(String(filePath || ''));

export const opticalFlowSidecarPath = (optFile: string): string => `${optFile}.src.json`;

/** Full SHA-256 hex digest of a file's bytes ('' if missing or unreadable). */
export function computeFileSha256(filePath: string): string {
  try {
    if (!filePath || !fs.statSync(filePath).isFile()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

export function captureOpticalFlowSourceMeta(sourceFile: string): OpticalFlowSourceMeta | null {
  try {
    const st = fs.statSync(sourceFile);
    if (!st.isFile()) return null;
    const sha = computeFileSha256(sourceFile);
    if (!sha) return null;
    return {
      sourceSha256: sha,
      sourceSize: st.size,
      sourceMtimeMs: st.mtimeMs,
      sourcePath: sourceFile,
      createdAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export function writeOpticalFlowSourceMetaDirect(optFile: string, meta: OpticalFlowSourceMeta): boolean {
  try {
    if (!meta?.sourceSha256) return false;
    const sidecar = opticalFlowSidecarPath(optFile);
    const tmp = `${sidecar}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta));
    fs.renameSync(tmp, sidecar);
    return true;
  } catch {
    return false;
  }
}

export function writeOpticalFlowSourceMeta(optFile: string, sourceFile: string): boolean {
  const meta = captureOpticalFlowSourceMeta(sourceFile);
  if (!meta) return false;
  return writeOpticalFlowSourceMetaDirect(optFile, meta);
}

/**
 * Verifies the source file still matches the fingerprint captured BEFORE processing started.
 * Only if unchanged does it atomically install `tmpOutPath -> outFullPath` and persist `initialMeta`.
 * If the source changed or disappeared mid-bake, discards `tmpOutPath` and returns `false`.
 */
export function installOpticalFlowIfSourceUnchanged(opts: {
  sourceFile: string;
  initialMeta: OpticalFlowSourceMeta | null;
  tmpOutPath: string;
  outFullPath: string;
}): boolean {
  const removeTmp = () => {
    try {
      if (fs.existsSync(opts.tmpOutPath)) fs.unlinkSync(opts.tmpOutPath);
    } catch {}
  };
  if (!opts.initialMeta?.sourceSha256) {
    removeTmp();
    return false;
  }
  const afterSha = computeFileSha256(opts.sourceFile);
  if (!afterSha || afterSha !== opts.initialMeta.sourceSha256) {
    removeTmp();
    return false;
  }
  fs.renameSync(opts.tmpOutPath, opts.outFullPath);
  if (!writeOpticalFlowSourceMetaDirect(opts.outFullPath, opts.initialMeta)) {
    try {
      if (fs.existsSync(opts.outFullPath)) fs.unlinkSync(opts.outFullPath);
    } catch {}
    return false;
  }
  return true;
}

export function readOpticalFlowSourceMeta(optFile: string): OpticalFlowSourceMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(opticalFlowSidecarPath(optFile), 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.sourceSha256 !== 'string' || !raw.sourceSha256) return null;
    return raw as OpticalFlowSourceMeta;
  } catch {
    return null;
  }
}

/**
 * Decides whether a cached open iCloud/local file descriptor can still be reused:
 * - `'evict'`: closed, expired, `?v=` mismatch with different disk stat, or disk stat (`ino`, `size`, `mtimeMs`) changed.
 * - `'recheck_stat'`: mutable clip path (`alwaysRecheckStat: true`), `?v=` mismatch, or cached metadata >= 2 s old.
 * - `'reuse'`: safe to stream from the cached file descriptor right now.
 */
export function shouldReuseCachedFd(
  cached: CachedFdMeta,
  opts: { now: number; expectedVersionMs?: number; alwaysRecheckStat?: boolean; diskStat?: DiskStatMeta | null }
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
  if (opts.alwaysRecheckStat) {
    return 'recheck_stat';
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
 * version of the clip (even if the replacement clip kept an older mtime from e.g. 9 AM):
 * - Fails CLOSED if the source file is missing (`sourceSha256` empty).
 * - Fails CLOSED if the optical-flow sidecar (`<optFile>.src.json`) is missing or its `sourceSha256`
 *   does not match the exact bytes of the current source file on disk.
 */
export function shouldUseOpticalFlowForExport(opts: {
  sourceSha256: string;
  optMeta: OpticalFlowSourceMeta | null;
}): boolean {
  if (!opts.sourceSha256 || !opts.optMeta?.sourceSha256) return false;
  return opts.optMeta.sourceSha256 === opts.sourceSha256;
}
