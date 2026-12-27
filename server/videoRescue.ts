import fs from 'node:fs';
import path from 'node:path';

/**
 * Keeps a temporary rescue copy of a received MP4 on disk before processing/saving it,
 * so a generated video (e.g. Google Vids / Flow) is never lost if validation, upscale,
 * atomic write, or finalization throws. Call `removeVideoRescueCopy` ONLY after the
 * final file is safely saved on disk.
 */
export interface VideoRescueCopy {
  rescuePath: string;
  bytes: number;
  rssMB: number;
}

export function currentRssMB(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

export function saveVideoRescueCopy(rescueDir: string, baseName: string, buffer: Buffer): VideoRescueCopy {
  fs.mkdirSync(rescueDir, { recursive: true });
  const safeStem = String(baseName || 'video')
    .replace(/\.(mp4|mov|webm)$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80) || 'video';
  const fileName = `resguardo_${safeStem}_${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 6)}.mp4`;
  const rescuePath = path.join(rescueDir, fileName);
  fs.writeFileSync(rescuePath, buffer);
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
