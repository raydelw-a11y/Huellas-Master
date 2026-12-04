// Is this the same sound? Two files that should carry the same mix (a finished video and a new run of its
// export) are compared at a few points along their length. Each point is a short stretch of both, brought to
// mono at a low rate and matched by normalized cross-correlation, so a small offset between the files (a
// container's start delay, a gancho joined in front) and a different overall volume do not count as a difference.
import { execFile } from 'child_process';

const RATE = 4000;

function decodeStretch(ffmpegBin: string, file: string, fromSec: number, durSec: number): Promise<Float32Array> {
  return new Promise((resolve) => {
    execFile(
      ffmpegBin,
      ['-v', 'error', '-ss', Math.max(0, fromSec).toFixed(3), '-t', durSec.toFixed(3), '-i', file, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000 },
      (_err, stdout) => {
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
        const n = buf.length >> 1;
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
        resolve(out);
      }
    );
  });
}

/** Best normalized correlation of `a` inside `b` (b is longer: a may sit anywhere in it) and where it sits. */
export function bestCorrelation(a: Float32Array, b: Float32Array): { corr: number; at: number } {
  const n = a.length;
  const lags = b.length - n;
  if (n < 16 || lags < 0) return { corr: 0, at: 0 };
  let ea = 0;
  for (let i = 0; i < n; i++) ea += a[i] * a[i];
  if (!(ea > 0)) return { corr: 0, at: 0 };
  // running energy of b under the window
  let eb = 0;
  for (let i = 0; i < n; i++) eb += b[i] * b[i];
  let best = -1;
  let bestAt = 0;
  for (let lag = 0; lag <= lags; lag++) {
    if (lag > 0) eb += b[lag + n - 1] * b[lag + n - 1] - b[lag - 1] * b[lag - 1];
    if (eb > 1e-9) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += a[i] * b[lag + i];
      const c = dot / Math.sqrt(ea * eb);
      if (c > best) {
        best = c;
        bestAt = lag;
      }
    }
  }
  return { corr: Math.max(0, best), at: bestAt };
}

export interface AudioMatchResult {
  /** 'same' = the same sound · 'different' = it is not · 'unknown' = it could not be told (too little sound read) */
  verdict: 'same' | 'different' | 'unknown';
  /** Points with sound in both files, and how many of them matched */
  checked: number;
  alike: number;
  /** Seconds `other` runs behind `mine` beyond the expected offset (median of the matching points) */
  lagSec: number;
  points: Array<{ atSec: number; corr: number; lagSec: number }>;
}

/**
 * `mine` (second 0 = its start) against `other`, where the same moment sits `otherOffsetSec` later.
 * `totalSec` is the length of `mine`.
 */
export async function compareAudioAtPoints(opts: {
  ffmpegBin: string;
  mine: string;
  other: string;
  otherOffsetSec: number;
  totalSec: number;
  points?: number;
  windowSec?: number;
  maxLagSec?: number;
}): Promise<AudioMatchResult> {
  const windowSec = opts.windowSec ?? 8;
  const maxLagSec = opts.maxLagSec ?? 0.35;
  const wanted = Math.max(3, opts.points ?? 9);
  const usable = opts.totalSec - windowSec - 1;
  const points: AudioMatchResult['points'] = [];
  if (!(usable > windowSec)) return { verdict: 'unknown', checked: 0, alike: 0, lagSec: 0, points };
  for (let k = 0; k < wanted; k++) {
    const atSec = 0.5 + (usable - 0.5) * ((k + 0.5) / wanted);
    const otherFrom = atSec + opts.otherOffsetSec - maxLagSec;
    // (a stretch that would start before the other file does is read from its start)
    const lead = otherFrom < 0 ? -otherFrom : 0;
    const [a, b] = await Promise.all([
      decodeStretch(opts.ffmpegBin, opts.mine, atSec, windowSec),
      decodeStretch(opts.ffmpegBin, opts.other, Math.max(0, otherFrom), windowSec + 2 * maxLagSec - lead),
    ]);
    if (a.length < RATE * windowSec * 0.9 || b.length < a.length) continue;
    let ea = 0;
    for (let i = 0; i < a.length; i++) ea += a[i] * a[i];
    // Silence in the new run at this point says nothing either way
    if (Math.sqrt(ea / a.length) < 0.002) continue;
    const { corr, at } = bestCorrelation(a, b);
    points.push({ atSec: Number(atSec.toFixed(2)), corr: Number(corr.toFixed(3)), lagSec: Number(((at / RATE) - (maxLagSec - lead)).toFixed(3)) });
    // (the correlation loops are long: let the server answer other requests between points)
    await new Promise((r) => setImmediate(r));
  }
  const checked = points.length;
  if (checked < 3) return { verdict: 'unknown', checked, alike: 0, lagSec: 0, points };
  const good = points.filter((p) => p.corr >= 0.85);
  const lags = good.map((p) => p.lagSec).sort((x, y) => x - y);
  const lagSec = lags.length > 0 ? lags[Math.floor(lags.length / 2)] : 0;
  // The same sound sits at the same offset all along: a point that matches somewhere else is a moved piece
  const alike = good.filter((p) => Math.abs(p.lagSec - lagSec) <= 0.08).length;
  return { verdict: alike >= Math.ceil(checked * 0.8) ? 'same' : 'different', checked, alike, lagSec, points };
}
