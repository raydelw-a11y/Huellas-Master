/**
 * Async TypeScript wrapper for Video Auditor's `edge_mirror_check.mjs` (0 credits, 6/6 TP, 0/18 FP).
 * Extracts raw grayscale frames (`t=0..1.6 s`) via `taskpolicy -c utility` + ffmpeg `-nostdin -threads 1`,
 * then runs all gradient/symmetry calculations inside an isolated, serialized `Worker` with a hard timeout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { EdgeMirrorReport } from './clipAvisoCatalog';
import { runClipAuditWorker } from './clipAuditWorkerHost';

const W = 480;
const H = 270;

function extractGrayRawAsync(
  ffmpegBin: string,
  videoPath: string,
  durationSec = 1.6,
  fps = 4,
  timeoutMs = 25_000
): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const args = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-ss',
      '0',
      '-t',
      String(durationSec),
      '-i',
      videoPath,
      '-vf',
      `fps=${fps},scale=${W}:${H},format=gray`,
      '-f',
      'rawvideo',
      'pipe:1',
    ];
    const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const cmd = useTp ? '/usr/sbin/taskpolicy' : ffmpegBin;
    const cmdArgs = useTp ? ['-c', 'utility', ffmpegBin, ...args] : args;
    const proc = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let total = 0;
    const maxBytes = 32 * 1024 * 1024;
    let settled = false;
    const done = (val: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
      done(null);
    }, timeoutMs);
    proc.stdout.on('data', (c: Buffer) => {
      if (total + c.length > maxBytes) {
        try {
          proc.kill('SIGKILL');
        } catch {}
        return done(null);
      }
      chunks.push(c);
      total += c.length;
    });
    proc.on('error', () => done(null));
    proc.on('close', (code) => {
      const frameBytes = W * H;
      if (code !== 0 || total < frameBytes) return done(null);
      const exact = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        exact.set(c, off);
        off += c.length;
      }
      done(exact);
    });
  });
}

export async function analyzeEdgeMirrorFile(
  ffmpegBin: string,
  videoPath: string,
  opts: { durationSec?: number; fps?: number; thresholdScore?: number; timeoutMs?: number; workerTimeoutMs?: number } = {}
): Promise<EdgeMirrorReport> {
  const file = path.basename(videoPath || '');
  if (!videoPath || !fs.existsSync(videoPath)) {
    return { file, flaggedFrames: 0, mirrorDetected: false, error: 'file_missing' };
  }
  const fps = opts.fps ?? 4;
  const thresholdScore = opts.thresholdScore ?? 0.55;
  const raw = await extractGrayRawAsync(ffmpegBin, videoPath, opts.durationSec ?? 1.6, fps, opts.timeoutMs ?? 25_000);
  if (!raw || raw.byteLength < W * H) {
    return { file, framesAnalyzed: 0, flaggedFrames: 0, mirrorDetected: false, error: 'no_frames_extracted' };
  }
  const report = await runClipAuditWorker<EdgeMirrorReport>(
    { kind: 'edge_mirror', buf: raw, file, fps, thresholdScore },
    { transferList: [raw.buffer], timeoutMs: opts.workerTimeoutMs ?? 25_000 }
  );
  return report || { file, framesAnalyzed: 0, flaggedFrames: 0, mirrorDetected: false, error: 'worker_failed' };
}
