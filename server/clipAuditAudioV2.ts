/**
 * Async TypeScript wrapper for Video Auditor's `medida-sonido-v2.mjs` (v2.1, 0 credits).
 * Decodes up to `MAX_AUDIO_V2_DURATION_SEC` via `/usr/sbin/taskpolicy -c utility` + ffmpeg `-nostdin -threads 1`,
 * then runs all FFT/median analysis inside an isolated, serialized `Worker` with a hard timeout.
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import type { AudioV2Metrics } from './clipAvisoCatalog';
import { runClipAuditWorker } from './clipAuditWorkerHost';

const SR = 16000;
export const MAX_AUDIO_V2_DURATION_SEC = 120;

export interface MeasureAudioV2Options {
  timeoutMs?: number;
  maxDurationSec?: number;
  workerTimeoutMs?: number;
}

function decodeMonoPcm16k(
  ffmpegBin: string,
  file: string,
  timeoutMs = 30_000,
  maxDurationSec = MAX_AUDIO_V2_DURATION_SEC
): Promise<Float32Array | null> {
  return new Promise((resolve) => {
    const capSec = Math.max(1, Math.min(MAX_AUDIO_V2_DURATION_SEC, Math.floor(Number(maxDurationSec) || MAX_AUDIO_V2_DURATION_SEC)));
    const args = [
      '-hide_banner',
      '-nostdin',
      '-v',
      'error',
      '-threads',
      '1',
      '-i',
      file,
      '-vn',
      '-t',
      String(capSec),
      '-ac',
      '1',
      '-ar',
      String(SR),
      '-f',
      'f32le',
      '-',
    ];
    const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const cmd = useTp ? '/usr/sbin/taskpolicy' : ffmpegBin;
    const cmdArgs = useTp ? ['-c', 'utility', ffmpegBin, ...args] : args;
    const proc = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let total = 0;
    const maxBytes = 16 * 1024 * 1024;
    let settled = false;
    const done = (val: Float32Array | null) => {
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
      if (code !== 0 || total < 4096) return done(null);
      const buf = Buffer.concat(chunks, total);
      const sampleCount = Math.floor(buf.length / 4);
      const out = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) out[i] = buf.readFloatLE(i * 4);
      done(out);
    });
  });
}

export async function measureAudioV2File(
  ffmpegBin: string,
  file: string,
  optsOrTimeout: number | MeasureAudioV2Options = 30_000
): Promise<AudioV2Metrics | null> {
  if (!file || !fs.existsSync(file)) return null;
  const opts: MeasureAudioV2Options =
    typeof optsOrTimeout === 'number' ? { timeoutMs: optsOrTimeout } : optsOrTimeout || {};
  const sig = await decodeMonoPcm16k(ffmpegBin, file, opts.timeoutMs ?? 30_000, opts.maxDurationSec ?? MAX_AUDIO_V2_DURATION_SEC);
  if (!sig || sig.length < 1024) return null;

  return runClipAuditWorker<AudioV2Metrics>(
    { kind: 'audio_v2', pcm: sig },
    { transferList: [sig.buffer], timeoutMs: opts.workerTimeoutMs ?? 25_000 }
  );
}
