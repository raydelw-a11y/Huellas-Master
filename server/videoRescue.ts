import fs from 'node:fs';
import path from 'node:path';

/**
 * Keeps a temporary rescue copy of a received MP4 on disk before processing/saving it,
 * so a generated video (e.g. Google Vids / Flow) is never lost if validation, upscale,
 * atomic write, or finalization throws. Call `removeVideoRescueCopy` ONLY after the
 * final file is safely saved on disk.
 */
export const VIDEO_RESCUE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const VIDEO_RESCUE_MAX_FILES = 12;
export const VIDEO_RESCUE_MAX_TOTAL_BYTES = 500 * 1024 * 1024;

export interface VideoRescueCopy {
  rescuePath: string;
  bytes: number;
  rssMB: number;
}

export interface VideoRescuePruneOptions {
  nowMs?: number;
  maxAgeMs?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  keepPath?: string;
}

export function currentRssMB(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

/**
 * Deletes stale `resguardo_*.mp4` copies (older than 48 h, or over 12 files / 500 MB total, oldest first)
 * so failed saves never accumulate indefinitely on disk. Never deletes `opts.keepPath`.
 */
export function pruneVideoRescueDir(rescueDir: string, opts: VideoRescuePruneOptions = {}): string[] {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? VIDEO_RESCUE_MAX_AGE_MS;
  const maxFiles = Math.max(1, opts.maxFiles ?? VIDEO_RESCUE_MAX_FILES);
  const maxTotalBytes = Math.max(1, opts.maxTotalBytes ?? VIDEO_RESCUE_MAX_TOTAL_BYTES);
  const keepResolved = opts.keepPath ? path.resolve(opts.keepPath) : '';
  const removed: string[] = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(rescueDir);
  } catch {
    return removed;
  }
  const items: Array<{ full: string; mtimeMs: number; size: number; isKeep: boolean }> = [];
  for (const name of entries) {
    if (!/^resguardo_.*\.mp4$/i.test(name)) continue;
    const full = path.join(rescueDir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      items.push({
        full,
        mtimeMs: st.mtimeMs,
        size: st.size,
        isKeep: Boolean(keepResolved && path.resolve(full) === keepResolved),
      });
    } catch {}
  }
  // Oldest first so retention always favors the newest rescue copies.
  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingCount = items.length;
  let remainingBytes = items.reduce((acc, it) => acc + it.size, 0);
  for (const it of items) {
    if (it.isKeep) continue;
    const tooOld = nowMs - it.mtimeMs > maxAgeMs;
    const tooMany = remainingCount > maxFiles;
    const tooBig = remainingBytes > maxTotalBytes;
    if (tooOld || tooMany || tooBig) {
      try {
        fs.rmSync(it.full, { force: true });
        removed.push(it.full);
        remainingCount -= 1;
        remainingBytes -= it.size;
      } catch {}
    }
  }
  return removed;
}

export function saveVideoRescueCopy(
  rescueDir: string,
  baseName: string,
  buffer: Buffer,
  pruneOpts?: VideoRescuePruneOptions
): VideoRescueCopy {
  fs.mkdirSync(rescueDir, { recursive: true });
  const safeStem = String(baseName || 'video')
    .replace(/\.(mp4|mov|webm)$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80) || 'video';
  const fileName = `resguardo_${safeStem}_${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 6)}.mp4`;
  const rescuePath = path.join(rescueDir, fileName);
  fs.writeFileSync(rescuePath, buffer);
  try {
    pruneVideoRescueDir(rescueDir, { ...pruneOpts, keepPath: rescuePath });
  } catch {}
  return {
    rescuePath,
    bytes: buffer.length,
    rssMB: currentRssMB(),
  };
}

export function removeVideoRescueCopy(rescuePath: string | undefined): void {
  if (!rescuePath) return;
  try {
    fs.rmSync(rescuePath, { force: true });
  } catch {}
}

export interface VideoSaveDiagnostic {
  context: string;
  fileName: string;
  bytes: number;
  rssMB: number;
  lastStep: string;
  rescuePath: string;
  extra?: Record<string, unknown>;
}

export function formatVideoSaveErrorLog(diag: VideoSaveDiagnostic, err: unknown): Record<string, unknown> {
  const e = err as any;
  return {
    ...(diag.extra || {}),
    fileName: diag.fileName,
    bytes: diag.bytes,
    rssMB: diag.rssMB || currentRssMB(),
    lastStep: diag.lastStep,
    rescuePath: diag.rescuePath || '',
    stack: e?.stack || String(err),
  };
}
