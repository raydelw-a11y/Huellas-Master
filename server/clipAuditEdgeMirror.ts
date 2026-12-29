/**
 * Async TypeScript port of Video Auditor's `edge_mirror_check.mjs` (0 credits, 6/6 TP, 0/18 FP).
 * Detects artificial symmetric lateral mirror borders in t=0..1.6 s using `taskpolicy -c utility` + `-nostdin -threads 1`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { EdgeMirrorPeak, EdgeMirrorReport } from './clipAvisoCatalog';

const W = 480;
const H = 270;

function extractGrayFramesAsync(
  ffmpegBin: string,
  videoPath: string,
  durationSec = 1.6,
  fps = 4,
  timeoutMs = 25_000
): Promise<Buffer[]> {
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
    const done = (val: Buffer[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
      done([]);
    }, timeoutMs);
    proc.stdout.on('data', (c: Buffer) => {
      if (total + c.length > maxBytes) {
        try {
          proc.kill('SIGKILL');
        } catch {}
        return done([]);
      }
      chunks.push(c);
      total += c.length;
    });
    proc.on('error', () => done([]));
    proc.on('close', (code) => {
      const frameBytes = W * H;
      if (code !== 0 || total < frameBytes) return done([]);
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.length / frameBytes);
      const frames: Buffer[] = [];
      for (let i = 0; i < count; i++) frames.push(buf.subarray(i * frameBytes, (i + 1) * frameBytes));
      done(frames);
    });
  });
}

function computeGx(frame: Buffer): Int16Array {
  const gx = new Int16Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 1; x < W - 1; x++) {
      gx[row + x] = frame[row + x + 1] - frame[row + x - 1];
    }
  }
  return gx;
}

function evalSeam(
  frame: Buffer,
  gx: Int16Array,
  seamX: number,
  k: number,
  evenSeam: boolean
): Omit<EdgeMirrorPeak, 'side'> | null {
  const y0 = 12;
  const y1 = H - 12;
  const bandH = Math.floor((y1 - y0) / 3);
  let sumA = 0;
  let sumB = 0;
  let sumA2 = 0;
  let sumB2 = 0;
  let sumAB = 0;
  let sumGA2 = 0;
  let sumGB2 = 0;
  let sumGAB = 0;
  let nI = 0;
  let nG = 0;
  const bands = [
    { ga2: 0, gb2: 0, gab: 0, n: 0 },
    { ga2: 0, gb2: 0, gab: 0, n: 0 },
    { ga2: 0, gb2: 0, gab: 0, n: 0 },
  ];

  for (let y = y0; y < y1; y++) {
    const row = y * W;
    const bs = bands[Math.min(2, Math.floor((y - y0) / bandH))];
    for (let d = 1; d <= k; d++) {
      const xl = seamX - d;
      const xr = evenSeam ? seamX + d - 1 : seamX + d;
      if (xl < 1 || xr >= W - 1) continue;
      const a = frame[row + xl];
      const b = frame[row + xr];
      sumA += a;
      sumB += b;
      sumA2 += a * a;
      sumB2 += b * b;
      sumAB += a * b;
      nI++;
      if (d >= 2 && xl >= 2 && xr <= W - 3) {
        const ga = gx[row + xl];
        const gb = gx[row + xr];
        sumGA2 += ga * ga;
        sumGB2 += gb * gb;
        sumGAB += -ga * gb;
        nG++;
        bs.ga2 += ga * ga;
        bs.gb2 += gb * gb;
        bs.gab += -ga * gb;
        bs.n++;
      }
    }
  }
  if (nI < 200 || nG < 150) return null;

  const meanA = sumA / nI;
  const meanB = sumB / nI;
  const stdA = Math.sqrt(Math.max(0, sumA2 / nI - meanA * meanA));
  const stdB = Math.sqrt(Math.max(0, sumB2 / nI - meanB * meanB));
  const corrI = stdA > 1 && stdB > 1 ? (sumAB / nI - meanA * meanB) / (stdA * stdB) : 0;

  const minRmsG = Math.min(Math.sqrt(sumGA2 / nG), Math.sqrt(sumGB2 / nG));
  const denomG = Math.sqrt(sumGA2 * sumGB2);
  const corrGxAnti = denomG > 1e-6 ? sumGAB / denomG : 0;

  let bandsStrong = 0;
  for (const bs of bands) {
    const rA = bs.n > 0 ? Math.sqrt(bs.ga2 / bs.n) : 0;
    const rB = bs.n > 0 ? Math.sqrt(bs.gb2 / bs.n) : 0;
    const den = Math.sqrt(bs.ga2 * bs.gb2);
    const c = den > 1e-6 && Math.min(rA, rB) >= 3.5 ? bs.gab / den : 0;
    if (c >= 0.45) bandsStrong++;
  }
  const textured = minRmsG >= 4.0 && Math.min(stdA, stdB) >= 8.0;
  const score = textured ? corrGxAnti * Math.max(0, corrI) : 0;
  return {
    seamX,
    seamPct: Math.round((seamX / W) * 1000) / 10,
    stripWidthPx: k,
    corrI: Math.round(corrI * 1000) / 1000,
    corrGxAnti: Math.round(corrGxAnti * 1000) / 1000,
    score: Math.round(score * 1000) / 1000,
    bandsStrong,
  };
}

function analyzeFrame(frame: Buffer): EdgeMirrorPeak | null {
  const gx = computeGx(frame);
  const minS = Math.round(W * 0.03);
  const maxS = Math.round(W * 0.2);
  const maxK = 48;
  let bestLeft: Omit<EdgeMirrorPeak, 'side'> | null = null;
  for (let s = minS; s <= maxS; s++) {
    const k = Math.min(s - 2, maxK);
    if (k < 10) continue;
    for (const evenSeam of [true, false]) {
      const m = evalSeam(frame, gx, s, k, evenSeam);
      if (m && (!bestLeft || m.score > bestLeft.score)) bestLeft = m;
    }
  }
  let bestRight: Omit<EdgeMirrorPeak, 'side'> | null = null;
  for (let s = W - maxS; s <= W - minS; s++) {
    const k = Math.min(W - 1 - s - 2, maxK);
    if (k < 10) continue;
    for (const evenSeam of [true, false]) {
      const m = evalSeam(frame, gx, s, k, evenSeam);
      if (m && (!bestRight || m.score > bestRight.score)) bestRight = m;
    }
  }
  if (!bestRight) return bestLeft ? { side: 'left', ...bestLeft } : null;
  if (!bestLeft) return { side: 'right', ...bestRight };
  return bestLeft.score >= bestRight.score ? { side: 'left', ...bestLeft } : { side: 'right', ...bestRight };
}

export async function analyzeEdgeMirrorFile(
  ffmpegBin: string,
  videoPath: string,
  opts: { durationSec?: number; fps?: number; thresholdScore?: number; timeoutMs?: number } = {}
): Promise<EdgeMirrorReport> {
  const file = path.basename(videoPath || '');
  if (!videoPath || !fs.existsSync(videoPath)) {
    return { file, flaggedFrames: 0, mirrorDetected: false, error: 'file_missing' };
  }
  const fps = opts.fps ?? 4;
  const thresholdScore = opts.thresholdScore ?? 0.55;
  const frames = await extractGrayFramesAsync(ffmpegBin, videoPath, opts.durationSec ?? 1.6, fps, opts.timeoutMs ?? 25_000);
  if (!frames.length) {
    return { file, framesAnalyzed: 0, flaggedFrames: 0, mirrorDetected: false, error: 'no_frames_extracted' };
  }
  let peak: EdgeMirrorPeak | null = null;
  let peakFrameIdx = -1;
  let flaggedFrames = 0;
  for (let i = 0; i < frames.length; i++) {
    const best = analyzeFrame(frames[i]);
    if (best && (!peak || best.score > peak.score)) {
      peak = best;
      peakFrameIdx = i;
    }
    if (best && best.score >= thresholdScore && best.corrGxAnti >= 0.6 && best.bandsStrong >= 2) {
      flaggedFrames++;
    }
  }
  return {
    file,
    framesAnalyzed: frames.length,
    flaggedFrames,
    mirrorDetected: flaggedFrames >= 1,
    peakFrameTimeSec: peakFrameIdx >= 0 ? Math.round((peakFrameIdx / fps) * 100) / 100 : null,
    peak,
  };
}
