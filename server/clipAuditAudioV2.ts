/**
 * Async TypeScript port of Video Auditor's `medida-sonido-v2.mjs` (v2.1, 0 credits).
 * Uses `/usr/sbin/taskpolicy -c utility` + ffmpeg `-nostdin -threads 1` so the server event loop never stalls.
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import type { AudioV2Metrics } from './clipAvisoCatalog';

const SR = 16000;

function makeHann(N: number): Float64Array {
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
  return w;
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
}

function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[s.length >> 1];
}

function percentile(arr: Float64Array, p: number): number {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const idx = Math.max(0, Math.min(s.length - 1, Math.floor(s.length * p)));
  return s[idx];
}

const HANN_1024 = makeHann(1024);
const HANN_2048 = makeHann(2048);

function decodeMonoPcm16k(ffmpegBin: string, file: string, timeoutMs = 30_000): Promise<Float32Array | null> {
  return new Promise((resolve) => {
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
    const maxBytes = 64 * 1024 * 1024;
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
      if (code !== 0 || total < 4) return done(null);
      const buf = Buffer.concat(chunks);
      const out = new Float32Array(Math.floor(buf.length / 4));
      for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
      done(out);
    });
  });
}

export async function measureAudioV2File(ffmpegBin: string, file: string, timeoutMs = 30_000): Promise<AudioV2Metrics | null> {
  if (!file || !fs.existsSync(file)) return null;
  const sig = await decodeMonoPcm16k(ffmpegBin, file, timeoutMs);
  if (!sig || sig.length < 1024) return null;
  const durSec = sig.length / SR;

  let sumSq = 0;
  let peakAbs = 0;
  let clipSamples = 0;
  for (let i = 0; i < sig.length; i++) {
    const a = Math.abs(sig[i]);
    sumSq += sig[i] * sig[i];
    if (a > peakAbs) peakAbs = a;
    if (a >= 0.98) clipSamples++;
  }
  const rmsDb = 10 * Math.log10(sumSq / Math.max(1, sig.length) + 1e-12);
  const peakDb = 20 * Math.log10(peakAbs + 1e-12);
  let normGainDb = -22 - Math.max(-70, rmsDb);
  if (normGainDb > 0) normGainDb = Math.min(normGainDb, Math.max(0, 6 - peakDb));
  normGainDb = Math.max(-12, Math.min(26, normGainDb));
  const normLin = Math.pow(10, normGainDb / 20);
  const nsig = new Float32Array(sig.length);
  for (let i = 0; i < sig.length; i++) {
    const v = sig[i] * normLin;
    nsig[i] = v > 0.794 ? 0.794 : v < -0.794 ? -0.794 : v;
  }
  const effRmsDb = rmsDb + normGainDb;

  const N1 = 1024;
  const HOP1 = 512;
  const hop1Sec = HOP1 / SR;
  const nF1 = Math.max(0, Math.floor((sig.length - N1) / HOP1));
  const re1 = new Float64Array(N1);
  const im1 = new Float64Array(N1);
  const mag1 = new Float64Array(N1 >> 1);

  const bSub0 = Math.max(1, Math.floor((25 * N1) / SR));
  const bSub1 = Math.ceil((120 * N1) / SR);
  const bMid0 = Math.floor((500 * N1) / SR);
  const bMid1 = Math.ceil((2000 * N1) / SR);
  const bHi0 = Math.floor((480 * N1) / SR);
  const bHi1 = Math.ceil((2050 * N1) / SR);
  const bBr0 = Math.floor((500 * N1) / SR);
  const bBr1 = Math.ceil((3000 * N1) / SR);
  const bSp0 = Math.floor((300 * N1) / SR);
  const bSp1 = Math.ceil((3200 * N1) / SR);
  const b3938 = Math.round((3938 * N1) / SR);

  let subSum = 0;
  let midSum = 0;
  let spur3938Frames = 0;
  let maxPromDb = 0;
  let maxPromHz = 0;
  let maxPromAt = 0;
  let tonal16 = 0;
  let tonal20 = 0;
  let curSt18 = 0;
  let maxSt18 = 0;
  let shortBurstCount = 0;
  let curBurstLen = 0;
  const burstTimes: number[] = [];
  const brEnvDb = new Float64Array(nF1);
  const loEnvDb = new Float64Array(nF1);
  const spEnv = new Float64Array(nF1);
  const flatnessArr = new Float64Array(nF1);

  for (let f = 0; f < nF1; f++) {
    const off = f * HOP1;
    let energy = 0;
    for (let i = 0; i < N1; i++) {
      const v = nsig[off + i] * HANN_1024[i];
      re1[i] = v;
      im1[i] = 0;
      energy += v * v;
    }
    fft(re1, im1);
    let eSub = 0;
    let eMid = 0;
    let eBr = 0;
    let eSp = 0;
    let logBrSum = 0;
    let brBins = 0;
    for (let k = 0; k < N1 >> 1; k++) {
      const p = re1[k] * re1[k] + im1[k] * im1[k];
      mag1[k] = 10 * Math.log10(p + 1e-12);
      if (k >= bSub0 && k <= bSub1) eSub += p;
      if (k >= bMid0 && k <= bMid1) eMid += p;
      if (k >= bBr0 && k <= bBr1) {
        eBr += p;
        logBrSum += Math.log(p + 1e-12);
        brBins++;
      }
      if (k >= bSp0 && k <= bSp1) eSp += p;
    }
    subSum += eSub;
    midSum += eMid;
    brEnvDb[f] = 10 * Math.log10(eBr / Math.max(1, brBins) + 1e-12);
    loEnvDb[f] = 10 * Math.log10(eSub / Math.max(1, bSub1 - bSub0 + 1) + 1e-12);
    spEnv[f] = Math.sqrt(eSp / Math.max(1, bSp1 - bSp0 + 1));
    flatnessArr[f] = Math.exp(logBrSum / Math.max(1, brBins)) / (eBr / Math.max(1, brBins) + 1e-12);

    const spurNeighbors: number[] = [];
    for (let d = -10; d <= 10; d++) {
      if (Math.abs(d) > 2 && b3938 + d >= 0 && b3938 + d < N1 >> 1) spurNeighbors.push(mag1[b3938 + d]);
    }
    if (mag1[b3938] - median(spurNeighbors) > 10) spur3938Frames++;

    if (energy < 1e-4) {
      if (curBurstLen * hop1Sec >= 0.12) {
        shortBurstCount++;
        burstTimes.push(Number(((f - curBurstLen) * hop1Sec).toFixed(2)));
      }
      curSt18 = 0;
      curBurstLen = 0;
      continue;
    }
    let bestP = 0;
    let bestHz = 0;
    for (let k = bHi0; k <= bHi1; k++) {
      const nb: number[] = [];
      for (let d = -20; d <= 20; d++) {
        if (Math.abs(d) <= 2) continue;
        const j = k + d;
        if (j >= bHi0 && j <= bHi1) nb.push(mag1[j]);
      }
      const p = mag1[k] - median(nb);
      if (p > bestP) {
        bestP = p;
        bestHz = Math.round((k * SR) / N1);
      }
    }
    const t = off / SR;
    if (bestP > maxPromDb) {
      maxPromDb = bestP;
      maxPromHz = bestHz;
      maxPromAt = t;
    }
    if (bestP >= 16) tonal16++;
    if (bestP >= 20) tonal20++;
    if (bestP >= 18) {
      curSt18++;
      if (curSt18 > maxSt18) maxSt18 = curSt18;
      curBurstLen++;
    } else {
      if (curBurstLen * hop1Sec >= 0.12) {
        shortBurstCount++;
        burstTimes.push(Number(((f - curBurstLen) * hop1Sec).toFixed(2)));
      }
      curSt18 = 0;
      curBurstLen = 0;
    }
  }
  if (curBurstLen * hop1Sec >= 0.12) {
    shortBurstCount++;
    burstTimes.push(Number(((nF1 - curBurstLen) * hop1Sec).toFixed(2)));
  }

  const subTiltDb =
    10 *
    Math.log10(
      (subSum / Math.max(1, bSub1 - bSub0 + 1) + 1e-12) / (midSum / Math.max(1, bMid1 - bMid0 + 1) + 1e-12)
    );
  const loP90 = percentile(loEnvDb, 0.9);
  let subSustFrames = 0;
  for (let f = 0; f < nF1; f++) if (loEnvDb[f] >= loP90 - 10) subSustFrames++;
  const subSustainedRatio = subSustFrames / Math.max(1, nF1);

  const N2 = 2048;
  const HOP2 = 1024;
  const hop2Sec = HOP2 / SR;
  const nF2 = Math.max(0, Math.floor((sig.length - N2) / HOP2));
  const re2 = new Float64Array(N2);
  const im2 = new Float64Array(N2);
  const mag2 = new Float64Array(N2 >> 1);
  const bLo0 = Math.max(2, Math.floor((45 * N2) / SR));
  const bLo1 = Math.ceil((480 * N2) / SR);
  let lowMaxPromDb = 0;
  let lowMaxPromHz = 0;
  let lowTonal16Sec = 0;
  let curLowSt = 0;
  let maxLowSt = 0;
  for (let f = 0; f < nF2; f++) {
    const off = f * HOP2;
    let energy = 0;
    for (let i = 0; i < N2; i++) {
      const v = nsig[off + i] * HANN_2048[i];
      re2[i] = v;
      im2[i] = 0;
      energy += v * v;
    }
    if (energy < 1e-4) {
      curLowSt = 0;
      continue;
    }
    fft(re2, im2);
    for (let k = 0; k <= bLo1 + 14; k++) mag2[k] = 10 * Math.log10(re2[k] * re2[k] + im2[k] * im2[k] + 1e-12);
    let bestP = 0;
    let bestHz = 0;
    for (let k = bLo0; k <= bLo1; k++) {
      const nb: number[] = [];
      for (let d = -12; d <= 12; d++) {
        if (Math.abs(d) <= 2) continue;
        const j = k + d;
        if (j >= 2 && j <= bLo1 + 12) nb.push(mag2[j]);
      }
      const p = mag2[k] - median(nb);
      if (p > bestP) {
        bestP = p;
        bestHz = Math.round((k * SR) / N2);
      }
    }
    if (bestP > lowMaxPromDb) {
      lowMaxPromDb = bestP;
      lowMaxPromHz = bestHz;
    }
    if (bestP >= 16) lowTonal16Sec += hop2Sec;
    if (bestP >= 16) {
      curLowSt++;
      if (curLowSt > maxLowSt) maxLowSt = curLowSt;
    } else curLowSt = 0;
  }

  const winImp = 256;
  const nImp = Math.floor((sig.length - 1) / winImp);
  const impDb = new Float64Array(nImp);
  for (let w = 0; w < nImp; w++) {
    let e = 0;
    const base = w * winImp;
    for (let i = 1; i < winImp; i++) {
      const d = nsig[base + i] - nsig[base + i - 1];
      e += d * d;
    }
    impDb[w] = 10 * Math.log10(e / winImp + 1e-12);
  }
  const impulseTimes: number[] = [];
  let maxImpPromDb = 0;
  let lastImpW = -99;
  for (let w = 0; w < nImp; w++) {
    const nb: number[] = [];
    for (let d = -10; d <= 10; d++) {
      if (Math.abs(d) <= 1) continue;
      const j = w + d;
      if (j >= 0 && j < nImp) nb.push(impDb[j]);
    }
    const prom = impDb[w] - median(nb);
    if (prom > maxImpPromDb) maxImpPromDb = prom;
    if (prom >= 14 && impDb[w] > -42 && w - lastImpW >= 4) {
      impulseTimes.push(Number(((w * winImp) / SR).toFixed(2)));
      lastImpW = w;
    }
  }
  let periodicPairs = 0;
  if (impulseTimes.length >= 3) {
    const iois: number[] = [];
    for (let i = 1; i < impulseTimes.length; i++) iois.push(impulseTimes[i] - impulseTimes[i - 1]);
    for (let i = 1; i < iois.length; i++) {
      if (iois[i] >= 0.2 && iois[i] <= 2.5 && Math.abs(iois[i] - iois[i - 1]) / Math.max(iois[i], iois[i - 1]) < 0.25) {
        periodicPairs++;
      }
    }
  }

  const brFloor = percentile(brEnvDb, 0.1);
  const brP90 = percentile(brEnvDb, 0.9);
  const brDynDb = brP90 - brFloor;
  let sighCount = 0;
  let sighDurSum = 0;
  let curSigh = 0;
  let sighFlatSum = 0;
  for (let f = 0; f < nF1; f++) {
    if (brEnvDb[f] - brFloor >= 10 && brEnvDb[f] > -46) {
      curSigh++;
      sighFlatSum += flatnessArr[f];
    } else {
      const sd = curSigh * hop1Sec;
      if (sd >= 0.4 && sd <= 2.4 && sighFlatSum / Math.max(1, curSigh) >= 0.14) {
        sighCount++;
        sighDurSum += sd;
      }
      curSigh = 0;
      sighFlatSum = 0;
    }
  }
  if (curSigh * hop1Sec >= 0.4 && curSigh * hop1Sec <= 2.4 && sighFlatSum / Math.max(1, curSigh) >= 0.14) {
    sighCount++;
    sighDurSum += curSigh * hop1Sec;
  }

  const M = 256;
  const spRe = new Float64Array(M);
  const spIm = new Float64Array(M);
  let spMean = 0;
  const spN = Math.min(M, nF1);
  for (let i = 0; i < spN; i++) spMean += spEnv[i];
  spMean /= Math.max(1, spN);
  for (let i = 0; i < spN; i++) spRe[i] = (spEnv[i] - spMean) * (0.5 * (1 - Math.cos((2 * Math.PI * i) / (M - 1))));
  fft(spRe, spIm);
  const modFs = 1 / hop1Sec;
  let mod37 = 0;
  let modAll = 0;
  for (let k = 1; k < M >> 1; k++) {
    const hz = (k * modFs) / M;
    const p = spRe[k] * spRe[k] + spIm[k] * spIm[k];
    modAll += p;
    if (hz >= 3.0 && hz <= 7.0) mod37 += p;
  }
  const speechModRatio = modAll > 1e-12 ? mod37 / modAll : 0;

  return {
    durSec: Number(durSec.toFixed(2)),
    rmsDb: Number(rmsDb.toFixed(1)),
    effRmsDb: Number(effRmsDb.toFixed(1)),
    peakDb: Number(peakDb.toFixed(1)),
    clipSamples,
    subTiltDb: Number(subTiltDb.toFixed(1)),
    subSustainedRatio: Number(subSustainedRatio.toFixed(2)),
    maxPromDb: Number(maxPromDb.toFixed(1)),
    maxPromHz,
    maxPromAt: Number(maxPromAt.toFixed(2)),
    maxStreak18Sec: Number((maxSt18 * hop1Sec).toFixed(2)),
    tonal16Sec: Number((tonal16 * hop1Sec).toFixed(2)),
    tonal20Sec: Number((tonal20 * hop1Sec).toFixed(2)),
    shortBurstCount,
    burstTimes: burstTimes.slice(0, 8),
    lowMaxPromDb: Number(lowMaxPromDb.toFixed(1)),
    lowMaxPromHz,
    lowStreak16Sec: Number((maxLowSt * hop2Sec).toFixed(2)),
    lowTonal16Sec: Number(lowTonal16Sec.toFixed(2)),
    maxImpPromDb: Number(maxImpPromDb.toFixed(1)),
    impulseCount: impulseTimes.length,
    periodicPairs,
    impulseTimes: impulseTimes.slice(0, 8),
    sighCount,
    sighDurSec: Number(sighDurSum.toFixed(2)),
    brDynDb: Number(brDynDb.toFixed(1)),
    speechModRatio: Number(speechModRatio.toFixed(3)),
    spur3938Ratio: Number((spur3938Frames / Math.max(1, nF1)).toFixed(2)),
  };
}
