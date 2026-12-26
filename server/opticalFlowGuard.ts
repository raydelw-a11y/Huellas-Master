/**
 * Safety guards for CapCut-style Smooth Slow Motion (`/api/video/optical-flow`) (12/26/2026).
 *
 * Why this exists:
 * 1. Trimming a clip whose timeline slot had a corrupted/huge duration (e.g. 1542.72 s from 4 s -> 385.71x,
 *    46,282 frames at 4K) launched `minterpolate` with unbounded `setpts`, growing +50 MB/s to >7 GB RSS and
 *    spiking swap/memory pressure. Normal editor slow-motion stays within 6x and <= 120 s (3,600 frames @ 30 fps).
 * 2. On a 24 GB Mac, `totalmem * 0.25 / memoryPerPart` allowed 2 parallel 4K `minterpolate` processes at once
 *    (~6.5-7.2 GB RSS combined). 4K optical flow must stay capped at 1 simultaneous process.
 * 3. `nice 10` alone does not lower QoS on Apple Silicon; optical-flow ffmpeg children run under `taskpolicy -b`.
 * 4. Killing an optical-flow child via signal (SIGTERM/SIGKILL/SIGINT) must cancel the bake instead of falling
 *    through the 4 sequential single-pass fallback encoders.
 */
import fs from 'fs';

export const OPTICAL_FLOW_MAX_STRETCH_FACTOR = 6;
export const OPTICAL_FLOW_MAX_DURATION_SEC = 120;
export const OPTICAL_FLOW_OUTPUT_FPS = 30;
export const OPTICAL_FLOW_MAX_FRAMES = OPTICAL_FLOW_MAX_DURATION_SEC * OPTICAL_FLOW_OUTPUT_FPS; // 3600

export const OPTICAL_FLOW_4K_MIN_WIDTH = 3000;
export const OPTICAL_FLOW_4K_MIN_HEIGHT = 2000;
export const OPTICAL_FLOW_4K_MIN_PIXELS = 3000 * 1600;

export const OPTICAL_FLOW_PART_MIN_FRAMES = 40;
export const OPTICAL_FLOW_BYTES_PER_PIXEL = 300;
export const OPTICAL_FLOW_MEMORY_SHARE = 0.25;

export const TASKPOLICY_BIN = '/usr/sbin/taskpolicy';

const LIMIT_EPSILON = 1e-3;
const ABORT_SIGNALS = new Set(['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP']);

export type OpticalFlowLimitReason = 'invalid-duration' | 'stretch-limit' | 'duration-limit';

export type OpticalFlowLimitCheck =
  | {
      ok: true;
      stretchFactor: number;
      targetDurationSec: number;
      totalFrames: number;
    }
  | {
      ok: false;
      reason: OpticalFlowLimitReason;
      rejectedReason: 'optical-flow-limit-exceeded';
      stretchFactor: number;
      targetDurationSec: number;
      totalFrames: number;
      maxStretchFactor: number;
      maxDurationSec: number;
      maxFrames: number;
      error: string;
    };

export function validateOpticalFlowLimits(input: {
  realSpanSec: number;
  targetDurationSec: number;
  useOpticalFlow: boolean;
  fps?: number;
}): OpticalFlowLimitCheck {
  const span = Number(input.realSpanSec);
  const targetDur = Number(input.targetDurationSec);
  const fps = Number.isFinite(input.fps) && (input.fps as number) > 0 ? (input.fps as number) : OPTICAL_FLOW_OUTPUT_FPS;

  if (!Number.isFinite(span) || span <= 0 || !Number.isFinite(targetDur) || targetDur <= 0) {
    return {
      ok: false,
      reason: 'invalid-duration',
      rejectedReason: 'optical-flow-limit-exceeded',
      stretchFactor: 0,
      targetDurationSec: Number.isFinite(targetDur) ? targetDur : 0,
      totalFrames: 0,
      maxStretchFactor: OPTICAL_FLOW_MAX_STRETCH_FACTOR,
      maxDurationSec: OPTICAL_FLOW_MAX_DURATION_SEC,
      maxFrames: OPTICAL_FLOW_MAX_FRAMES,
      error: 'Smooth Slow Motion rechazado: duración de clip o tramo de origen no válida.',
    };
  }

  const stretchFactor = targetDur / span;
  const totalFrames = Math.ceil(targetDur * fps - 1e-6);

  if (stretchFactor > OPTICAL_FLOW_MAX_STRETCH_FACTOR + LIMIT_EPSILON) {
    return {
      ok: false,
      reason: 'stretch-limit',
      rejectedReason: 'optical-flow-limit-exceeded',
      stretchFactor: Number(stretchFactor.toFixed(2)),
      targetDurationSec: Number(targetDur.toFixed(3)),
      totalFrames,
      maxStretchFactor: OPTICAL_FLOW_MAX_STRETCH_FACTOR,
      maxDurationSec: OPTICAL_FLOW_MAX_DURATION_SEC,
      maxFrames: OPTICAL_FLOW_MAX_FRAMES,
      error: `Smooth Slow Motion rechazado por seguridad: estiramiento de ${stretchFactor.toFixed(2)}× (${span.toFixed(
        2
      )}s → ${targetDur.toFixed(2)}s) supera el tope seguro de ${OPTICAL_FLOW_MAX_STRETCH_FACTOR}×.`,
    };
  }

  if (targetDur > OPTICAL_FLOW_MAX_DURATION_SEC + LIMIT_EPSILON || totalFrames > OPTICAL_FLOW_MAX_FRAMES) {
    return {
      ok: false,
      reason: 'duration-limit',
      rejectedReason: 'optical-flow-limit-exceeded',
      stretchFactor: Number(stretchFactor.toFixed(2)),
      targetDurationSec: Number(targetDur.toFixed(3)),
      totalFrames,
      maxStretchFactor: OPTICAL_FLOW_MAX_STRETCH_FACTOR,
      maxDurationSec: OPTICAL_FLOW_MAX_DURATION_SEC,
      maxFrames: OPTICAL_FLOW_MAX_FRAMES,
      error: `Smooth Slow Motion rechazado por seguridad: duración destino de ${targetDur.toFixed(
        2
      )}s (${totalFrames} fotogramas) supera el tope seguro de ${OPTICAL_FLOW_MAX_DURATION_SEC}s (${OPTICAL_FLOW_MAX_FRAMES} fotogramas).`,
    };
  }

  return {
    ok: true,
    stretchFactor: Number(stretchFactor.toFixed(4)),
    targetDurationSec: Number(targetDur.toFixed(3)),
    totalFrames,
  };
}

export function is4KResolution(width: number, height: number): boolean {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  return w >= OPTICAL_FLOW_4K_MIN_WIDTH || h >= OPTICAL_FLOW_4K_MIN_HEIGHT || w * h >= OPTICAL_FLOW_4K_MIN_PIXELS;
}

/**
 * Computes how many parallel ffmpeg pieces `runParallelMci` may run simultaneously.
 * Strictly capped at 1 for 4K (landscape or portrait) regardless of system RAM so 4K optical flow
 * never spawns two 3+ GB `minterpolate` processes side by side.
 */
export function computeOpticalFlowPartCount(input: {
  outW: number;
  outH: number;
  totalFrames: number;
  workerCount: number;
  totalMemBytes: number;
}): number {
  const outW = Number(input.outW) || 0;
  const outH = Number(input.outH) || 0;
  const totalFrames = Number(input.totalFrames) || 0;
  const workerCount = Math.max(1, Math.floor(Number(input.workerCount) || 1));
  const totalMemBytes = Number(input.totalMemBytes) || 0;

  if (outW <= 0 || outH <= 0 || totalFrames < OPTICAL_FLOW_PART_MIN_FRAMES * 2) return 1;
  if (is4KResolution(outW, outH)) return 1;

  const memoryPerPart = outW * outH * OPTICAL_FLOW_BYTES_PER_PIXEL + 200 * 1024 * 1024;
  if (memoryPerPart <= 0 || totalMemBytes <= 0) return 1;

  const parts = Math.min(
    workerCount,
    Math.floor(totalFrames / OPTICAL_FLOW_PART_MIN_FRAMES),
    Math.floor((totalMemBytes * OPTICAL_FLOW_MEMORY_SHARE) / memoryPerPart)
  );
  return Math.max(1, parts);
}

/**
 * Wraps an optical-flow ffmpeg spawn in `/usr/sbin/taskpolicy -b` on macOS so it runs at true background
 * QoS (`pri = 4`, background I/O) without creating a wrapper subshell (taskpolicy execs ffmpeg directly).
 */
export function buildOpticalFlowSpawnSpec(
  ffmpegBin: string,
  args: string[],
  opts?: { platform?: string; hasTaskpolicy?: boolean }
): { command: string; args: string[]; background: boolean } {
  const platform = opts?.platform ?? process.platform;
  const hasTaskpolicy =
    opts?.hasTaskpolicy !== undefined ? opts.hasTaskpolicy : platform === 'darwin' && fs.existsSync(TASKPOLICY_BIN);
  if (platform === 'darwin' && hasTaskpolicy) {
    return { command: TASKPOLICY_BIN, args: ['-b', ffmpegBin, ...args], background: true };
  }
  return { command: ffmpegBin, args: [...args], background: false };
}

export function isOpticalFlowAbortSignal(signal: NodeJS.Signals | string | null | undefined): boolean {
  return Boolean(signal && ABORT_SIGNALS.has(String(signal)));
}

export interface KillableChild {
  pid?: number;
  kill: (signal?: NodeJS.Signals | number) => boolean | void;
}

export interface CancellableOpticalFlowJob {
  settled: boolean;
  clipKey: string;
  clipId?: string;
  clipNumber?: number;
  ctl: {
    cancelled: boolean;
    children: Set<KillableChild>;
  };
}

export interface CancelOpticalFlowFilter {
  clipId?: string;
  clipNumber?: number;
  clipKey?: string;
  excludePath?: string;
}

export interface CancelOpticalFlowResult {
  cancelledCount: number;
  killedChildren: number;
  cancelledClipKeys: string[];
}

export function cancelOpticalFlowJobs<J extends CancellableOpticalFlowJob>(
  jobs: Map<string, J>,
  strayChildren?: Set<KillableChild>,
  filter?: CancelOpticalFlowFilter
): CancelOpticalFlowResult {
  const wantClipId = String(filter?.clipId || '').trim();
  const wantClipNumber = Number(filter?.clipNumber) > 0 ? Number(filter?.clipNumber) : 0;
  const wantClipKey = String(filter?.clipKey || '').trim();
  const excludePath = filter?.excludePath;
  const cancelAll = !wantClipId && !wantClipNumber && !wantClipKey && !excludePath;

  const killedSet = new Set<KillableChild>();
  const cancelledClipKeys: string[] = [];
  let cancelledCount = 0;

  for (const [outPath, job] of jobs) {
    if (job.settled) continue;
    if (excludePath && outPath === excludePath) continue;

    let matches = cancelAll;
    if (!matches && wantClipKey) {
      matches = job.clipKey === wantClipKey;
    }
    if (!matches && wantClipId) {
      matches = job.clipId === wantClipId || job.clipKey.endsWith(`|${wantClipId}`);
    }
    if (!matches && wantClipNumber > 0) {
      matches = job.clipNumber === wantClipNumber || job.clipKey.endsWith(`|${wantClipNumber}`);
    }
    if (!matches) continue;

    job.ctl.cancelled = true;
    cancelledCount++;
    cancelledClipKeys.push(job.clipKey);

    for (const child of job.ctl.children) {
      if (killedSet.has(child)) continue;
      killedSet.add(child);
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }

  if (cancelAll && strayChildren) {
    for (const child of strayChildren) {
      if (killedSet.has(child)) continue;
      killedSet.add(child);
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }

  return {
    cancelledCount,
    killedChildren: killedSet.size,
    cancelledClipKeys,
  };
}
