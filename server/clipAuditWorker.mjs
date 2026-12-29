/**
 * Isolated Worker thread for CPU-heavy local AVISO analyzers (`audio_v2` and `edge_mirror`, 0 credits).
 * Matches `server/portalRender.mjs` (pure ESM `.mjs`) so Node v22 executes it natively without `tsx`.
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

const SR = 16000;
const EDGE_W = 480;
const EDGE_H = 270;

function makeHann(N) {
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
  return w;
}

function fft(re, im) {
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

function median(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[s.length >> 1];
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const idx = Math.max(0, Math.min(s.length - 1, Math.floor(s.length * p)));
  return s[idx];
}

const HANN_1024 = makeHann(1024);
const HANN_2048 = makeHann(2048);

export function analyzeAudioV2Pcm(sigInput) {
  const sig = sigInput instanceof Float32Array ? sigInput : new Float32Array(sigInput);
  if (sig.length < 1024) return null;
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
  const burstTimes = [];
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

    const spurNeighbors = [];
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
      const nb = [];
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
      const nb = [];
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
  const impulseTimes = [];
  let maxImpPromDb = 0;
  let lastImpW = -99;
  for (let w = 0; w < nImp; w++) {
    const nb = [];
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
    const iois = [];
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

function computeGx(frame) {
  const gx = new Int16Array(EDGE_W * EDGE_H);
  for (let y = 0; y < EDGE_H; y++) {
    const row = y * EDGE_W;
    for (let x = 1; x < EDGE_W - 1; x++) {
      gx[row + x] = frame[row + x + 1] - frame[row + x - 1];
    }
  }
  return gx;
}

function evalSeam(frame, gx, seamX, k, evenSeam) {
  const y0 = 12;
  const y1 = EDGE_H - 12;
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
    const row = y * EDGE_W;
    const bs = bands[Math.min(2, Math.floor((y - y0) / bandH))];
    for (let d = 1; d <= k; d++) {
      const xl = seamX - d;
      const xr = evenSeam ? seamX + d - 1 : seamX + d;
      if (xl < 1 || xr >= EDGE_W - 1) continue;
      const a = frame[row + xl];
      const b = frame[row + xr];
      sumA += a;
      sumB += b;
      sumA2 += a * a;
      sumB2 += b * b;
      sumAB += a * b;
      nI++;
      if (d >= 2 && xl >= 2 && xr <= EDGE_W - 3) {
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
    seamPct: Math.round((seamX / EDGE_W) * 1000) / 10,
    stripWidthPx: k,
    corrI: Math.round(corrI * 1000) / 1000,
    corrGxAnti: Math.round(corrGxAnti * 1000) / 1000,
    score: Math.round(score * 1000) / 1000,
    bandsStrong,
  };
}

function analyzeFrame(frame) {
  const gx = computeGx(frame);
  const minS = Math.round(EDGE_W * 0.03);
  const maxS = Math.round(EDGE_W * 0.2);
  const maxK = 48;
  let bestLeft = null;
  for (let s = minS; s <= maxS; s++) {
    const k = Math.min(s - 2, maxK);
    if (k < 10) continue;
    for (const evenSeam of [true, false]) {
      const m = evalSeam(frame, gx, s, k, evenSeam);
      if (m && (!bestLeft || m.score > bestLeft.score)) bestLeft = m;
    }
  }
  let bestRight = null;
  for (let s = EDGE_W - maxS; s <= EDGE_W - minS; s++) {
    const k = Math.min(EDGE_W - 1 - s - 2, maxK);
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

export function analyzeEdgeMirrorFrames(bufInput, opts = {}) {
  const file = String(opts.file || '');
  const fps = Number(opts.fps) || 4;
  const thresholdScore = Number(opts.thresholdScore) || 0.55;
  const buf = bufInput instanceof Uint8Array ? bufInput : new Uint8Array(bufInput);
  const frameBytes = EDGE_W * EDGE_H;
  const count = Math.floor(buf.byteLength / frameBytes);
  if (count < 1) {
    return { file, framesAnalyzed: 0, flaggedFrames: 0, mirrorDetected: false, error: 'no_frames_extracted' };
  }
  let peak = null;
  let peakFrameIdx = -1;
  let flaggedFrames = 0;
  for (let i = 0; i < count; i++) {
    const frame = buf.subarray(i * frameBytes, (i + 1) * frameBytes);
    const best = analyzeFrame(frame);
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
    framesAnalyzed: count,
    flaggedFrames,
    mirrorDetected: flaggedFrames >= 1,
    peakFrameTimeSec: peakFrameIdx >= 0 ? Math.round((peakFrameIdx / fps) * 100) / 100 : null,
    peak,
  };
}

if (!isMainThread && parentPort) {
  try {
    if (workerData?.kind === 'audio_v2') {
      parentPort.postMessage({ ok: true, result: analyzeAudioV2Pcm(workerData.pcm) });
    } else if (workerData?.kind === 'edge_mirror') {
      parentPort.postMessage({ ok: true, result: analyzeEdgeMirrorFrames(workerData.buf, workerData) });
    } else {
      parentPort.postMessage({ ok: false, error: `unknown_kind:${String(workerData?.kind || '')}` });
    }
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err?.message || err) });
  }
}
