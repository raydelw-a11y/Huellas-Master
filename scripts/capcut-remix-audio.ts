/**
 * The sound of a documentary imported from CapCut, made again from its own parts (12/08/2026), so its viral clips
 * sound like the ones of a documentary made in the app: the voice, the documentary's songs at the usual level
 * (−18 dB) and every scene's own sound (its effects), mixed by the editor's exporter.
 *
 * The importer (scripts/import-capcut-doc.ts) kept CapCut's whole mix as the "voice" of the 9:16 recipe and
 * muted the scenes. That mix has long stretches with no music at all (Reel 71: 3:00–5:06, where its clip 1 is),
 * so a clip cut there had voice only. Here:
 *  1. The narration file of the folder ("… Voz Narrativa.wav", "tts-merged-….wav") is found inside CapCut's mix,
 *     phrase by phrase (waveform cross-correlation): its speed in CapCut (Reel 72: ×0.98) and every cut CapCut
 *     made in it (Reel 71: 0.6 s less at 10:37). The voice is rebuilt on the video's clock from that.
 *  2. The voice is taken out of the mix and every song of the folder ("Pista 1…", "Canción 2…") is looked for in
 *     what is left: where it plays and from which second of the song.
 *  3. The stretches without music get some (the user's choice, 12/08/2026): first the parts of the songs CapCut
 *     did not use and, when that is not enough, the song before the gap again from its start, with crossfades.
 *  4. A new 9:16 recipe: that voice, those songs at −18 dB, the scenes' own sound on (level 0.2, as in the app).
 *     The previous recipe is kept beside it (…_9x16_receta.antes_remezcla.json) and CapCut's mix stays where it
 *     was. The viral clips' stretches are made again on their own (the recipe changed).
 * The documentary as published is not touched, nor any file of its folder. Trailers have their own music (Suno).
 *
 * Usage (the server must be running on this Mac):
 *   npx tsx scripts/capcut-remix-audio.ts --doc <docId> [--dry-run] [--voice "<file in the folder>"]
 * The importer runs it by itself after an import (unless --no-remix).
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FF = path.join(APP, 'node_modules', 'ffmpeg-static', 'ffmpeg');
const SERVER = 'http://127.0.0.1:4200';
const MASTERS = path.join(APP, 'data', 'viral-clips', 'masters');

const arg = (name: string, def = ''): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
};
const DOC_ID = arg('doc');
const DRY = process.argv.includes('--dry-run');
/** The app's song level: −18 dB (memory "Música por defecto a −18 dB", 12/04/2026) */
const MUSIC_VOLUME = 0.12589;
/** The app's voice and scene-sound levels (what the editor sends for a documentary made in it) */
const VOICE_GAIN_DB = 5;
const SCENE_SOUND_LEVEL = 0.2;
const CROSSFADE_SEC = 3;
/** A stretch without music shorter than this is left as it is */
const MIN_GAP_SEC = 8;
/** Pieces of a song used to fill a gap are never shorter than this */
const MIN_FILL_PIECE_SEC = 15;

// ---------------------------------------------------------------------------------------------------------
// Sound helpers
// ---------------------------------------------------------------------------------------------------------
const decode = (file: string, sr: number, filter = ''): Float32Array => {
  const buf = execFileSync(
    FF,
    ['-v', 'error', '-i', file, ...(filter ? ['-af', filter] : []), '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-'],
    { maxBuffer: 1 << 30 }
  );
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)).slice();
};
const probeAudio = (file: string): { dur: number; sr: number } => {
  let err = '';
  try {
    execFileSync(FF, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e: any) {
    err = String(e.stderr || '');
  }
  const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const s = err.match(/Audio:[^\n]*?(\d{4,6}) Hz/);
  return { dur: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0, sr: s ? Number(s[1]) : 44100 };
};

function fft(re: Float64Array, im: Float64Array, inv = false) {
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
    const ang = ((inv ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) {
    re[i] /= n;
    im[i] /= n;
  }
}
const pow2 = (n: number) => {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
};
/** A long signal ready to be searched: its spectrum once, and its running energy */
function searchable(hay: Float32Array, maxPiece: number) {
  const N = pow2(hay.length + maxPiece);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  re.set(hay);
  fft(re, im);
  const cum = new Float64Array(hay.length + 1);
  for (let i = 0; i < hay.length; i++) cum[i + 1] = cum[i] + hay[i] * hay[i];
  return { hay, N, re, im, cum };
}
/** Normalised cross-correlation of `piece` at every place of the searchable signal */
function correlate(s: ReturnType<typeof searchable>, piece: Float32Array): Float32Array {
  const pr = new Float64Array(s.N);
  const pi = new Float64Array(s.N);
  pr.set(piece);
  fft(pr, pi);
  for (let i = 0; i < s.N; i++) {
    const a = s.re[i];
    const b = s.im[i];
    const c = pr[i];
    const d = -pi[i];
    pr[i] = a * c - b * d;
    pi[i] = a * d + b * c;
  }
  fft(pr, pi, true);
  let pe = 0;
  for (let k = 0; k < piece.length; k++) pe += piece[k] * piece[k];
  const L = piece.length;
  const out = new Float32Array(Math.max(0, s.hay.length - L + 1));
  for (let lag = 0; lag < out.length; lag++) {
    const we = s.cum[lag + L] - s.cum[lag];
    out[lag] = we > 1e-12 && pe > 1e-12 ? pr[lag] / Math.sqrt(we * pe) : 0;
  }
  return out;
}
/** The same, for a short stretch of a signal (a phrase near where it is expected) */
function correlateIn(hay: Float32Array, lo: number, hi: number, piece: Float32Array): { lag: number; r: number } {
  const a = Math.max(0, lo);
  const b = Math.min(hay.length, hi);
  if (b - a < piece.length) return { lag: a, r: 0 };
  const c = correlate(searchable(hay.subarray(a, b), piece.length), piece);
  let best = -1;
  let bl = 0;
  for (let l = 0; l < c.length; l++) if (c[l] > best) {
    best = c[l];
    bl = l;
  }
  return { lag: a + bl, r: best };
}
const levelDb = (x: Float32Array, a = 0, b = x.length) => {
  let s = 0;
  for (let k = a; k < b; k++) s += x[k] * x[k];
  return 10 * Math.log10(s / Math.max(1, b - a) + 1e-12);
};

// ---------------------------------------------------------------------------------------------------------
// The documentary's files
// ---------------------------------------------------------------------------------------------------------
const SONG_RE = /(?:canci[oó_]n|suno|flowmusic|flow_music|musica|pista|track)[_\-\s]*0*(\d+)/i;
const VOICE_RE = /(?:voz[_\-\s]*narrativa|tts[-_]merged|narraci[oó]n|voiceover|voz_master)/i;

/** The folders the exporter takes the songs from, in its order (server.ts: audioDirs) */
const audioDirsOf = (root: string) => [path.join(root, '02_Audio'), path.join(root, 'Audio'), root];

function findSongs(root: string): Map<number, string> {
  // The exporter takes, for song N, the first file named "… N" of the first folder that has one
  const songs = new Map<number, string>();
  for (const dir of audioDirsOf(root)) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(mp3|m4a|wav)$/i.test(f)) continue;
      const m = f.normalize('NFC').match(SONG_RE);
      if (!m) continue;
      const n = parseInt(m[1], 10);
      if (!songs.has(n)) songs.set(n, path.join(dir, f));
    }
  }
  return songs;
}
function findVoice(root: string): string {
  const given = arg('voice');
  if (given) return path.isAbsolute(given) ? given : path.join(root, given);
  const found: Array<{ file: string; dur: number }> = [];
  for (const dir of audioDirsOf(root)) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      const nf = f.normalize('NFC');
      if (!/\.(wav|mp3|m4a)$/i.test(nf) || !VOICE_RE.test(nf) || SONG_RE.test(nf)) continue;
      found.push({ file: path.join(dir, f), dur: probeAudio(path.join(dir, f)).dur });
    }
  }
  found.sort((a, b) => b.dur - a.dur);
  return found[0]?.file || '';
}

// ---------------------------------------------------------------------------------------------------------
// 1. The voice inside CapCut's mix
// ---------------------------------------------------------------------------------------------------------
const SR = 4000;
const SR_MUSIC = 2000;

/** Tempo CapCut gave the voice: its loudness curve matched against the mix's, faster and slower */
function findVoiceTempo(mix: Float32Array, voice: Float32Array): { tempo: number; r: number } {
  const FR = SR / 100;
  const envOf = (x: Float32Array) => {
    const e = new Float32Array(Math.floor(x.length / FR));
    for (let i = 0; i < e.length; i++) {
      let s = 0;
      for (let k = 0; k < FR; k++) s += x[i * FR + k] ** 2;
      e[i] = Math.log10(s / FR + 1e-8);
    }
    return e;
  };
  const me = envOf(mix);
  const ve = envOf(voice);
  const meanOf = (x: Float32Array) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
  const mm = meanOf(me);
  const meC = me.map((v) => v - mm);
  const s = searchable(meC, 2000);
  const tests = [0.25, 0.5, 0.75].map((f) => Math.floor((ve.length - 1500) * f));
  let best = { tempo: 1, r: -1 };
  for (let tempo = 0.9; tempo <= 1.1001; tempo += 0.0025) {
    let sum = 0;
    for (const start of tests) {
      const len = Math.round(1500 / tempo);
      const piece = new Float32Array(len);
      for (let i = 0; i < len; i++) piece[i] = ve[Math.min(ve.length - 1, Math.round(start + i * tempo))];
      const pm = meanOf(piece);
      for (let i = 0; i < len; i++) piece[i] -= pm;
      const c = correlate(s, piece);
      let b = -1;
      for (let l = 0; l < c.length; l++) if (c[l] > b) b = c[l];
      sum += b;
    }
    const r = sum / tests.length;
    if (r > best.r) best = { tempo: Number(tempo.toFixed(4)), r };
  }
  if (Math.abs(best.tempo - 1) < 0.004) best.tempo = 1;
  return best;
}

interface VoiceChunk {
  s: number; // seconds of the voice as CapCut played it (after its tempo)
  e: number;
  at: number; // seconds of the mix
  r: number;
}
function speechChunks(voice: Float32Array): Array<{ s: number; e: number }> {
  const FR = SR / 100;
  const env: number[] = [];
  for (let i = 0; i + FR <= voice.length; i += FR) {
    let s = 0;
    for (let k = 0; k < FR; k++) s += voice[i + k] ** 2;
    env.push(10 * Math.log10(s / FR + 1e-12));
  }
  const chunks: Array<{ s: number; e: number }> = [];
  for (let i = 0; i < env.length; ) {
    while (i < env.length && env[i] < -50) i++;
    if (i >= env.length) break;
    const s = i;
    let last = i;
    while (i < env.length) {
      if (env[i] >= -50) last = i;
      else if (i - last >= 35) break;
      i++;
    }
    chunks.push({ s: s / 100, e: (last + 1) / 100 });
  }
  return chunks.filter((c) => c.e - c.s >= 0.25);
}
function alignVoice(mix: Float32Array, voice: Float32Array, chunks: Array<{ s: number; e: number }>) {
  const placed: VoiceChunk[] = [];
  const dropped: Array<{ s: number; e: number; r: number }> = [];
  let whole: ReturnType<typeof searchable> | null = null;
  const globalSearch = (piece: Float32Array) => {
    whole = whole || searchable(mix, 60 * SR);
    const c = correlate(whole, piece);
    let best = -1;
    let bl = 0;
    for (let l = 0; l < c.length; l++) if (c[l] > best) {
      best = c[l];
      bl = l;
    }
    return { lag: bl, r: best };
  };
  let expect: number | null = null; // mix sample - voice sample
  for (const c of chunks) {
    const a = Math.round(c.s * SR);
    const b = Math.round(c.e * SR);
    const piece = voice.subarray(a, b);
    let hit = expect === null ? globalSearch(piece) : correlateIn(mix, a + expect - 20 * SR, b + expect + 20 * SR, piece);
    if (hit.r < 0.6) {
      const g = globalSearch(piece);
      if (g.r > hit.r) hit = g;
    }
    if (hit.r < 0.5) {
      dropped.push({ ...c, r: Number(hit.r.toFixed(3)) });
      continue;
    }
    expect = hit.lag - a;
    placed.push({ s: c.s, e: c.e, at: hit.lag / SR, r: Number(hit.r.toFixed(3)) });
  }
  return { placed, dropped };
}
/** Loudness curve, 100 values a second (log energy of every 10 ms) */
function loudnessCurve(x: Float32Array): Float32Array {
  const FR = SR / 100;
  const e = new Float32Array(Math.floor(x.length / FR));
  for (let i = 0; i < e.length; i++) {
    let s = 0;
    for (let k = 0; k < FR; k++) s += x[i * FR + k] ** 2;
    e[i] = Math.log10(s / FR + 1e-8);
  }
  return e;
}
/**
 * The phrases placed by their loudness curve, to 10 ms: when CapCut stretched the voice with its own method the
 * waveforms no longer match ours, but the rhythm of the syllables does (Reel 72, ×0.98).
 */
function alignVoiceByLoudness(mix: Float32Array, voice: Float32Array, chunks: Array<{ s: number; e: number }>) {
  const me = loudnessCurve(mix);
  const ve = loudnessCurve(voice);
  const pearsonAt = (piece: Float32Array, off: number) => {
    let sa = 0;
    let sb = 0;
    const n = piece.length;
    for (let i = 0; i < n; i++) {
      sa += piece[i];
      sb += me[off + i];
    }
    const ma = sa / n;
    const mb = sb / n;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < n; i++) {
      const x = piece[i] - ma;
      const y = me[off + i] - mb;
      num += x * y;
      da += x * x;
      db += y * y;
    }
    return num / Math.sqrt(da * db + 1e-12);
  };
  const placed: VoiceChunk[] = [];
  const dropped: Array<{ s: number; e: number; r: number }> = [];
  let expect: number | null = null;
  for (const c of chunks) {
    const a = Math.round(c.s * 100);
    const b = Math.round(c.e * 100);
    if (b - a < 30) {
      // too short to place on its own: it goes with the distance of the phrase before
      if (expect !== null) placed.push({ s: c.s, e: c.e, at: (a + expect) / 100, r: 0 });
      continue;
    }
    const piece = ve.subarray(a, b);
    const scan = (lo: number, hi: number) => {
      let best = { off: 0, r: -1 };
      for (let off = Math.max(0, lo); off + piece.length <= me.length && off <= hi; off++) {
        const r = pearsonAt(piece, off);
        if (r > best.r) best = { off, r };
      }
      return best;
    };
    let hit = expect === null ? scan(0, me.length) : scan(a + expect - 2000, a + expect + 2000);
    if (hit.r < 0.6 && expect !== null) {
      const g = scan(0, me.length);
      if (g.r > hit.r) hit = g;
    }
    if (hit.r < 0.6) {
      dropped.push({ ...c, r: Number(hit.r.toFixed(3)) });
      continue;
    }
    expect = hit.off - a;
    placed.push({ s: c.s, e: c.e, at: hit.off / 100, r: Number(hit.r.toFixed(3)) });
  }
  return { placed, dropped };
}
/** Average spectrum of a stretch (log magnitude, 80–1800 Hz), to tell a voice with its pitch kept from one without */
function averageSpectrum(x: Float32Array, a: number, b: number): Float64Array {
  const N = 2048;
  const lo = Math.round((80 * N) / SR);
  const hi = Math.round((1800 * N) / SR);
  const acc = new Float64Array(hi - lo);
  let frames = 0;
  for (let p = a; p + N <= b; p += N / 2) {
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    for (let k = 0; k < N; k++) re[k] = x[p + k] * (0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (N - 1)));
    fft(re, im);
    for (let k = lo; k < hi; k++) acc[k - lo] += Math.hypot(re[k], im[k]);
    frames++;
  }
  for (let k = 0; k < acc.length; k++) acc[k] = Math.log10(acc[k] / Math.max(1, frames) + 1e-9);
  return acc;
}
const pearson = (x: Float64Array, y: Float64Array) => {
  const n = Math.min(x.length, y.length);
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return num / Math.sqrt(dx * dy + 1e-12);
};

/** Phrases that keep the same distance to the mix, joined: each run is one piece of the voice on the video */
function voiceRuns(placed: VoiceChunk[], tol: number) {
  const runs: Array<{ vs: number; ve: number; at: number; chunks: number; minR: number; deltas: number[] }> = [];
  for (const c of placed) {
    const delta = c.at - c.s;
    const last = runs[runs.length - 1];
    const lastDelta = last ? last.deltas[Math.floor(last.deltas.length / 2)] : 0;
    if (last && Math.abs(lastDelta - delta) <= tol && c.s >= last.ve - 0.05) {
      last.ve = c.e;
      last.chunks += 1;
      last.minR = Math.min(last.minR, c.r);
      last.deltas.push(delta);
      last.deltas.sort((x, y) => x - y);
    } else {
      runs.push({ vs: c.s, ve: c.e, at: c.at, chunks: 1, minR: c.r, deltas: [delta] });
    }
  }
  // Every run at its middle distance (phrases placed by their loudness curve wobble by 10 ms)
  for (const r of runs) r.at = r.vs + r.deltas[Math.floor(r.deltas.length / 2)];
  // A little air on both sides of every run, never reaching into the neighbouring one
  return runs.map((r, i) => {
    const prev = runs[i - 1];
    const next = runs[i + 1];
    const vs = Math.max(prev ? (prev.ve + r.vs) / 2 : 0, r.vs - 0.2);
    const ve = Math.min(next ? (r.ve + next.vs) / 2 : Infinity, r.ve + 0.2);
    const { deltas: _d, ...rest } = r;
    return { ...rest, at: Number((r.at - (r.vs - vs)).toFixed(4)), vs: Number(vs.toFixed(4)), ve: Number(ve.toFixed(4)) };
  });
}

// ---------------------------------------------------------------------------------------------------------
// 2. The songs in what is left
// ---------------------------------------------------------------------------------------------------------
interface Placement {
  track: number;
  file: string;
  mixStart: number;
  mixEnd: number;
  srcStart: number;
  fill?: boolean;
  /** Where the song was really heard (first and last 8-second window that matched), on the video's clock */
  heardStart?: number;
  heardEnd?: number;
  /** How many 8-second windows of the song matched there */
  hits?: number;
}
function findSongPlacements(
  rest: Float32Array,
  track: number,
  file: string,
  song: Float32Array,
  songDur: number,
  /** How alike two seconds must be to count as the song (lower when the voice is still in the mix) */
  edgeR = 0.1
): Placement[] {
  const W = 8 * SR_MUSIC;
  const STEP = 6 * SR_MUSIC;
  const s = searchable(rest, W);
  const hits: Array<{ src: number; delta: number; r: number; z: number }> = [];
  for (let a = 0; a + W <= song.length; a += STEP) {
    const piece = song.subarray(a, a + W);
    if (levelDb(piece) < -55) continue;
    const c = correlate(s, piece);
    let best = -1;
    let bl = 0;
    let sum = 0;
    let sum2 = 0;
    for (let l = 0; l < c.length; l++) {
      const v = c[l];
      sum += v;
      sum2 += v * v;
      if (v > best) {
        best = v;
        bl = l;
      }
    }
    const m = sum / c.length;
    const sd = Math.sqrt(Math.max(1e-12, sum2 / c.length - m * m));
    const z = (best - m) / sd;
    if (z >= 12 && best >= 0.12) hits.push({ src: a / SR_MUSIC, delta: (bl - a) / SR_MUSIC, r: best, z });
  }
  // Hits that keep the same distance are one use of the song
  const groups: Array<typeof hits> = [];
  for (const h of hits) {
    // (the first window of a song can come out a few hundredths off the rest: still the same use)
    const g = groups.find((gr) => Math.abs(gr[0].delta - h.delta) <= 0.15);
    if (g) g.push(h);
    else groups.push([h]);
  }
  const out: Placement[] = [];
  for (const g of groups) {
    if (g.length < 2 && !(g[0].z >= 20)) continue;
    const delta = g.reduce((acc, h) => acc + h.delta, 0) / g.length;
    let srcStart = Math.min(...g.map((h) => h.src));
    let srcEnd = Math.max(...g.map((h) => h.src)) + 8;
    const heardStart = srcStart + delta;
    const heardEnd = srcEnd + delta;
    // The edges: the song at that same distance, outwards, two seconds at a time and then half a second
    const presentAt = (src: number, winSec: number) => {
      const a = Math.round(src * SR_MUSIC);
      const b = a + Math.round(winSec * SR_MUSIC);
      const ma = Math.round((src + delta) * SR_MUSIC);
      if (a < 0 || b > song.length || ma < 0 || ma + (b - a) > rest.length) return false;
      let num = 0;
      let da = 0;
      let db = 0;
      for (let k = 0; k < b - a; k++) {
        num += song[a + k] * rest[ma + k];
        da += song[a + k] ** 2;
        db += rest[ma + k] ** 2;
      }
      return da > 1e-9 && db > 1e-12 && num / Math.sqrt(da * db) >= edgeR;
    };
    while (srcStart - 2 >= 0 && presentAt(srcStart - 2, 2)) srcStart -= 2;
    while (srcStart - 0.5 >= 0 && presentAt(srcStart - 0.5, 1.5)) srcStart -= 0.5;
    while (srcEnd + 2 <= songDur && presentAt(srcEnd, 2)) srcEnd += 2;
    while (srcEnd + 0.5 <= songDur && presentAt(srcEnd - 1, 1.5)) srcEnd += 0.5;
    srcStart = Math.max(0, srcStart);
    srcEnd = Math.min(songDur, srcEnd);
    // The very start of the video: a song heard from its first seconds starts with it
    if (srcStart + delta < 1 && srcStart + delta > 0) srcStart = Math.max(0, -delta);
    // A song heard from its first few seconds starts at its beginning (a soft opening is not found by the
    // search, and CapCut keeps it: Reel 70)
    if (srcStart > 0 && srcStart <= 5 && delta >= 0) srcStart = 0;
    const mixStart = Math.max(0, srcStart + delta);
    out.push({
      track,
      file,
      mixStart,
      mixEnd: Math.min(rest.length / SR_MUSIC, srcEnd + delta),
      srcStart: mixStart - delta,
      heardStart,
      heardEnd,
      hits: g.length,
    });
  }
  return out;
}

/**
 * Two uses of songs that overlap on the video (CapCut cut a song and went on a moment later, and the edges reach
 * past the cut): each plays until the other's place where both were really heard, never both at once.
 */
function separateOverlaps(placements: Placement[]): Placement[] {
  // A use heard only in a window or two that falls inside a well-heard use of another song is a false match
  // (Video 73: a moment of song 2 "found" inside song 1)
  const overlaps = (p: Placement, o: Placement) => p.mixStart < o.mixEnd && o.mixStart < p.mixEnd;
  const solid = placements.filter(
    (p) =>
      !placements.some(
        (o) =>
          o !== p &&
          (o.hits || 0) >= 4 * Math.max(1, p.hits || 0) &&
          // inside it, or a stray match of the same song over it
          (((p.heardStart ?? p.mixStart) >= (o.heardStart ?? o.mixStart) - 10 &&
            (p.heardEnd ?? p.mixEnd) <= (o.heardEnd ?? o.mixEnd) + 10) ||
            (o.track === p.track && (p.hits || 0) <= 2 && overlaps(p, o)))
      )
  );
  const list = solid.map((p) => ({ ...p })).sort((a, b) => a.mixStart - b.mixStart);
  for (let i = 0; i + 1 < list.length; i++) {
    const p = list[i];
    for (let j = i + 1; j < list.length; j++) {
      const q = list[j];
      if (q.mixStart >= p.mixEnd) break;
      const lo = Math.min(p.heardEnd ?? p.mixEnd, q.heardStart ?? q.mixStart);
      const hi = Math.max(p.heardEnd ?? p.mixEnd, q.heardStart ?? q.mixStart);
      const cut = Math.max(q.mixStart, Math.min(p.mixEnd, (lo + hi) / 2));
      p.mixEnd = cut;
      q.srcStart += cut - q.mixStart;
      q.mixStart = cut;
    }
  }
  return list.filter((p) => p.mixEnd - p.mixStart >= 1);
}

// ---------------------------------------------------------------------------------------------------------
// 3. Music where CapCut left none
// ---------------------------------------------------------------------------------------------------------
function fillGaps(placements: Placement[], songs: Map<number, { file: string; dur: number }>, mixDur: number) {
  const sorted = placements.slice().sort((a, b) => a.mixStart - b.mixStart);
  // What of each song is already heard
  const used = new Map<number, Array<[number, number]>>();
  const markUsed = (track: number, a: number, b: number) => {
    const list = used.get(track) || [];
    list.push([a, b]);
    used.set(track, list);
  };
  for (const p of sorted) markUsed(p.track, p.srcStart, p.srcStart + (p.mixEnd - p.mixStart));
  const unusedOf = (track: number): Array<[number, number]> => {
    const dur = songs.get(track)!.dur;
    const list = (used.get(track) || []).slice().sort((a, b) => a[0] - b[0]);
    const free: Array<[number, number]> = [];
    let cur = 0;
    for (const [a, b] of list) {
      if (a - cur >= MIN_FILL_PIECE_SEC) free.push([cur, a]);
      cur = Math.max(cur, b);
    }
    if (dur - cur >= MIN_FILL_PIECE_SEC) free.push([cur, dur]);
    return free;
  };
  // The stretches without music
  const gaps: Array<[number, number]> = [];
  let cur = 0;
  for (const p of sorted) {
    if (p.mixStart - cur >= MIN_GAP_SEC) gaps.push([cur, p.mixStart]);
    cur = Math.max(cur, p.mixEnd);
  }
  if (mixDur - cur >= MIN_GAP_SEC) gaps.push([cur, mixDur]);
  const fills: Placement[] = [];
  for (const [ga, gb] of gaps) {
    const before = sorted.filter((p) => p.mixEnd <= ga + 0.5).pop();
    const after = sorted.find((p) => p.mixStart >= gb - 0.5);
    let t = ga;
    while (gb - t >= 1) {
      const need = gb - t;
      // The longest part of a song not heard yet, else the song before the gap again from its start
      let pick: { track: number; a: number; b: number } | null = null;
      for (const tr of songs.keys()) {
        for (const [a, b] of unusedOf(tr)) if (!pick || b - a > pick.b - pick.a) pick = { track: tr, a, b };
      }
      if (!pick) {
        const tr = (before || after || sorted[0])?.track ?? [...songs.keys()][0];
        pick = { track: tr, a: 0, b: songs.get(tr)!.dur };
      }
      let len = Math.min(need, pick.b - pick.a);
      // Never a last piece too short to be worth it: the one before stretches into it instead
      if (need - len > 0 && need - len < MIN_FILL_PIECE_SEC && pick.b - pick.a >= need) len = need;
      fills.push({ track: pick.track, file: songs.get(pick.track)!.file, mixStart: t, mixEnd: t + len, srcStart: pick.a, fill: true });
      markUsed(pick.track, pick.a, pick.a + len);
      t += len;
    }
  }
  return { fills, gaps };
}

// ---------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------
const main = async () => {
  if (!DOC_ID) throw new Error('Falta --doc <id del documental>.');
  const safe = DOC_ID.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const recipeFile = path.join(MASTERS, `${safe}_9x16_receta.json`);
  const recipe = JSON.parse(fs.readFileSync(recipeFile, 'utf8'));
  if (recipe?.source !== 'capcut') throw new Error('Ese documental no es uno traído de CapCut (su receta no es de la importación).');
  const body = recipe.body;
  const root = String(body.folderPath || '');
  if (!root || !fs.existsSync(root)) throw new Error(`No se encuentra la carpeta del documental: ${root}`);
  const mixFile = path.join(MASTERS, `${DOC_ID}_mezcla_original.m4a`);
  if (!fs.existsSync(mixFile)) throw new Error('No está la mezcla original de CapCut guardada por el importador.');
  const voiceFile = findVoice(root);
  if (!voiceFile) throw new Error('No hay voz narrativa en la carpeta (un archivo "… Voz Narrativa.wav" o "tts-merged-….wav").');
  const songFiles = findSongs(root);
  if (songFiles.size === 0) throw new Error('No hay canciones en la carpeta ("Pista 1 …", "Canción 1 …").');
  const t0 = Date.now();
  const say = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${m}`);
  say(`Documental: ${path.basename(root)}`);
  say(`Voz: ${path.basename(voiceFile)}; canciones: ${[...songFiles].map(([n, f]) => `${n}=${path.basename(f)}`).join(' · ')}`);

  const mix = decode(mixFile, SR);
  const mixDur = mix.length / SR;
  const voiceProbe = probeAudio(voiceFile);
  // Tempo: CapCut can slow the voice down or speed it up (Reel 72: ×0.98)
  const plain = decode(voiceFile, SR);
  const tempoFound = findVoiceTempo(mix, plain);
  // Pitch kept (atempo) or not (the whole sound played faster or slower): whichever matches the mix
  const tempoFilters =
    tempoFound.tempo === 1
      ? [{ kind: 'ninguno', filter: '' }]
      : [
          { kind: 'tono igual', filter: `atempo=${tempoFound.tempo}` },
          { kind: 'tono cambiado', filter: `asetrate=${Math.round(voiceProbe.sr * tempoFound.tempo)},aresample=${voiceProbe.sr}` },
        ];
  let best: {
    kind: string;
    filter: string;
    voice: Float32Array;
    placed: VoiceChunk[];
    dropped: any[];
    byWaveform: boolean;
  } | null = null;
  const rendered = tempoFilters.map((tf) => ({ ...tf, voice: tf.filter ? decode(voiceFile, SR, tf.filter) : plain }));
  for (const tf of rendered) {
    const chunks = speechChunks(tf.voice);
    const { placed, dropped } = alignVoice(mix, tf.voice, chunks);
    say(`Voz ${tf.kind}${tempoFound.tempo !== 1 ? ` ×${tempoFound.tempo}` : ''}: ${placed.length} frases en su sitio, ${dropped.length} sin encontrar`);
    if (!best || placed.length > best.placed.length) best = { ...tf, placed, dropped, byWaveform: true };
  }
  // CapCut stretched the voice its own way: the waveforms do not match, the rhythm of the syllables does
  if (!best || best.placed.length < 0.8 * (best.placed.length + best.dropped.length)) {
    const base = rendered[0];
    const chunks = speechChunks(base.voice);
    const { placed, dropped } = alignVoiceByLoudness(mix, base.voice, chunks);
    say(`Voz por su curva de volumen: ${placed.length} frases en su sitio, ${dropped.length} sin encontrar`);
    // Pitch kept or not: the one whose average spectrum is closest to the mix's in the same phrases
    let pick = base;
    if (rendered.length > 1) {
      const sample = placed.filter((c) => c.e - c.s > 3).filter((_, i) => i % 3 === 0).slice(0, 12);
      const score = (v: Float32Array) =>
        sample.reduce(
          (acc, c) =>
            acc +
            pearson(
              averageSpectrum(mix, Math.round(c.at * SR), Math.round((c.at + c.e - c.s) * SR)),
              averageSpectrum(v, Math.round(c.s * SR), Math.round(c.e * SR))
            ),
          0
        ) / Math.max(1, sample.length);
      const scored = rendered.map((r) => ({ r, s: score(r.voice) }));
      scored.sort((x, y) => y.s - x.s);
      say(`Tono de la voz en CapCut: ${scored.map((x) => `${x.r.kind} ${x.s.toFixed(3)}`).join(' · ')}`);
      pick = scored[0].r;
    }
    best = { ...pick, placed, dropped, byWaveform: false };
  }
  const { voice, placed, dropped } = best!;
  if (placed.length < 5) throw new Error('La voz de la carpeta no aparece en la mezcla de CapCut: no es la misma grabación.');
  const runs = voiceRuns(placed, best!.byWaveform ? 0.004 : 0.03);
  say(
    `Voz en el video: ${runs.length} pieza(s): ` +
      runs.map((r) => `${r.vs.toFixed(2)}–${r.ve.toFixed(2)} s → ${r.at.toFixed(3)} s`).join('; ')
  );
  if (dropped.length) say(`Frases que CapCut no dejó en el video: ${dropped.map((d) => `${d.s.toFixed(1)}–${d.e.toFixed(1)} s`).join(', ')}`);

  // What is left without the voice (each phrase at its least-squares level). A voice placed by its loudness
  // does not match CapCut's waveform: it cannot be taken out, and the songs are looked for under it.
  const rest = mix.slice();
  for (const c of best!.byWaveform ? placed : []) {
    const a = Math.round(c.s * SR);
    const b = Math.round(c.e * SR);
    const at = Math.round(c.at * SR);
    let num = 0;
    let den = 0;
    for (let k = 0; k < b - a && at + k < rest.length; k++) {
      num += mix[at + k] * voice[a + k];
      den += voice[a + k] ** 2;
    }
    const g = den > 0 ? num / den : 0;
    for (let k = 0; k < b - a && at + k < rest.length; k++) rest[at + k] -= g * voice[a + k];
  }
  say(`Voz quitada de la mezcla: ${levelDb(mix).toFixed(1)} dB → ${levelDb(rest).toFixed(1)} dB`);
  const rest2 = new Float32Array(Math.floor(rest.length / 2));
  for (let i = 0; i < rest2.length; i++) rest2[i] = (rest[2 * i] + rest[2 * i + 1]) / 2;

  const songs = new Map<number, { file: string; dur: number }>();
  const found: Placement[] = [];
  for (const [n, file] of [...songFiles].sort((a, b) => a[0] - b[0])) {
    const song = decode(file, SR_MUSIC);
    const dur = song.length / SR_MUSIC;
    songs.set(n, { file, dur });
    const own = findSongPlacements(rest2, n, file, song, dur, best!.byWaveform ? 0.1 : 0.05);
    found.push(...own);
    if (own.length === 0) say(`Canción ${n} (${dur.toFixed(0)} s): no suena en el video`);
  }
  const placements = separateOverlaps(found);
  for (const p of placements) {
    say(`Canción ${p.track}: ${p.mixStart.toFixed(1)}–${p.mixEnd.toFixed(1)} s del video, desde su segundo ${p.srcStart.toFixed(1)}`);
  }
  const { fills, gaps } = fillGaps(placements, songs, mixDur);
  say(`Sin música en CapCut: ${gaps.map(([a, b]) => `${a.toFixed(0)}–${b.toFixed(0)} s`).join(', ') || 'ningún tramo'}`);
  for (const f of fills) say(`  relleno: canción ${f.track} desde su segundo ${f.srcStart.toFixed(1)} en ${f.mixStart.toFixed(1)}–${f.mixEnd.toFixed(1)} s`);

  // The music of the recipe: every block with a crossfade into the next one when they touch
  const all = [...placements, ...fills].sort((a, b) => a.mixStart - b.mixStart);
  const musicTracks = all.map((p, i) => {
    const prev = all[i - 1];
    const next = all[i + 1];
    const touchPrev = Boolean(prev && p.mixStart - prev.mixEnd < 1);
    const touchNext = Boolean(next && next.mixStart - p.mixEnd < 1);
    // A filler reaches into its neighbours by the crossfade (a song taken from its very start simply begins a
    // little earlier)
    // (two fillers in a row: only the second reaches back, so both fades fall on the same three seconds)
    const leadIn = p.fill && touchPrev ? Math.min(CROSSFADE_SEC, p.mixStart) : 0;
    const tailOut = p.fill && touchNext && !next!.fill ? CROSSFADE_SEC : 0;
    const songDur = songs.get(p.track)!.dur;
    const startSec = p.mixStart - leadIn;
    const sourceStartSec = Math.max(0, p.srcStart - leadIn);
    const durationSec = Math.min(songDur - sourceStartSec, p.mixEnd - p.mixStart + leadIn + tailOut);
    // Joins: a crossfade when a filler is involved; where CapCut itself cut a song and went straight on, a clean
    // cut as it did (no dip); a song alone fades in and out
    const crossPrev = touchPrev && (p.fill || prev!.fill);
    const crossNext = touchNext && (p.fill || next!.fill);
    return {
      trackNumber: p.track,
      title: path.basename(p.file).replace(/\.(mp3|m4a|wav)$/i, ''),
      startSec: Number(startSec.toFixed(3)),
      durationSec: Number(Math.max(10, durationSec).toFixed(3)),
      sourceStartSec: Number(Math.max(0, sourceStartSec).toFixed(3)),
      volume: MUSIC_VOLUME,
      fadeInSec: startSec < 0.5 ? 0 : crossPrev ? CROSSFADE_SEC : touchPrev ? 0 : 3,
      fadeOutSec: crossNext ? CROSSFADE_SEC : touchNext ? 0 : 4,
      ...(p.fill ? { fillsCapcutGap: true } : {}),
      audioDataUrl: '',
    };
  });

  // The voice on the video's clock, from the narration file itself (full quality)
  const planStamp = crypto
    .createHash('sha1')
    .update(JSON.stringify({ voiceFile, size: fs.statSync(voiceFile).size, tempo: tempoFound.tempo, kind: best!.kind, runs }))
    .digest('hex')
    .slice(0, 10);
  const alignedFile = path.join(MASTERS, `${safe}_voz_alineada_${planStamp}.wav`);
  const report = {
    docId: DOC_ID,
    at: Date.now(),
    voiceFile,
    tempo: tempoFound.tempo,
    tempoKind: best!.kind,
    tempoMatch: Number(tempoFound.r.toFixed(3)),
    runs,
    droppedPhrases: dropped,
    songs: Object.fromEntries([...songs].map(([n, s]) => [n, { file: s.file, dur: Number(s.dur.toFixed(2)) }])),
    capcutMusic: placements,
    capcutMusicFound: found,
    gaps,
    fills,
    musicTracks,
    alignedVoiceFile: alignedFile,
  };
  if (DRY) {
    const out = path.join(MASTERS, `${safe}_remezcla_prueba.json`);
    fs.writeFileSync(out, JSON.stringify(report, null, 1));
    say(`Prueba: nada guardado (ver ${path.relative(APP, out)}).`);
    return;
  }

  if (!fs.existsSync(alignedFile)) {
    const tf = best!.filter;
    const OUT_SR = 44100;
    const parts: string[] = [`[0:a]${tf ? `${tf},` : ''}aresample=${OUT_SR},aformat=sample_fmts=fltp:channel_layouts=mono,asplit=${runs.length}${runs.map((_, i) => `[s${i}]`).join('')}`];
    // Every piece is real silence followed by its stretch of voice, counted in samples: a delay made with
    // adelay alone was lost when the voice was then padded to the video's length (Reel 70 and 72 came out
    // 8.5 and 6.1 s early, 12/08/2026)
    runs.forEach((r, i) => {
      const lead = Math.max(0, Math.round(r.at * OUT_SR));
      const d = r.ve - r.vs;
      parts.push(
        `[s${i}]atrim=start=${r.vs.toFixed(4)}:end=${r.ve.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.01,afade=t=out:st=${Math.max(0, d - 0.01).toFixed(4)}:d=0.01[p${i}]`,
        lead > 0
          ? `anullsrc=r=${OUT_SR}:cl=mono,atrim=end_sample=${lead},aformat=sample_fmts=fltp:channel_layouts=mono[z${i}];[z${i}][p${i}]concat=n=2:v=0:a=1,asetpts=N/SR/TB[r${i}]`
          : `[p${i}]asetpts=N/SR/TB[r${i}]`
      );
    });
    const total = Math.round(mixDur * OUT_SR);
    parts.push(
      `${runs.map((_, i) => `[r${i}]`).join('')}amix=inputs=${runs.length}:normalize=0:duration=longest,apad=whole_len=${total},atrim=end_sample=${total}[out]`
    );
    const tmp = `${alignedFile}.tmp.wav`;
    execFileSync(FF, ['-v', 'error', '-y', '-i', voiceFile, '-filter_complex', parts.join(';'), '-map', '[out]', '-c:a', 'pcm_s16le', tmp], {
      maxBuffer: 1 << 26,
    });
    fs.renameSync(tmp, alignedFile);
  }
  // Check: the rebuilt voice against CapCut's mix, as it is, phrase by phrase (by the waveform, or by the
  // loudness curve when CapCut stretched the voice its own way)
  const rebuilt = decode(alignedFile, SR);
  const rebuiltCurve = loudnessCurve(rebuilt);
  const mixCurve = loudnessCurve(mix);
  const checks: number[] = [];
  for (const c of placed.filter((_, i) => i % 4 === 0)) {
    if (best!.byWaveform) {
      const a = Math.round(c.at * SR);
      const b = Math.round(Math.min(c.at + (c.e - c.s), mixDur) * SR);
      let num = 0;
      let da = 0;
      let db = 0;
      for (let k = a; k < b && k < rebuilt.length; k++) {
        num += rebuilt[k] * mix[k];
        da += rebuilt[k] ** 2;
        db += mix[k] ** 2;
      }
      if (da > 0 && db > 0) checks.push(num / Math.sqrt(da * db));
    } else {
      const a = Math.round(c.at * 100);
      const b = Math.min(Math.round((c.at + c.e - c.s) * 100), rebuiltCurve.length, mixCurve.length);
      if (b - a < 30) continue;
      const x = Float64Array.from(rebuiltCurve.subarray(a, b));
      const y = Float64Array.from(mixCurve.subarray(a, b));
      checks.push(pearson(x, y));
    }
  }
  checks.sort((x, y) => x - y);
  const median = checks[Math.floor(checks.length / 2)] || 0;
  say(`Comprobación de la voz rehecha contra la mezcla de CapCut: mediana r=${median.toFixed(3)} (${checks.length} frases)`);
  if (median < 0.7) {
    // (not kept: a later run makes it again instead of finding this one)
    try {
      fs.unlinkSync(alignedFile);
    } catch {}
    throw new Error('La voz rehecha no coincide con la de CapCut: no se cambia nada.');
  }

  // The recipe: the previous one kept once beside it
  const backup = path.join(MASTERS, `${safe}_9x16_receta.antes_remezcla.json`);
  if (!fs.existsSync(backup)) fs.copyFileSync(recipeFile, backup);
  const newBody = {
    ...body,
    voiceoverFilePath: alignedFile,
    voiceoverStartSec: 0,
    voiceoverVolume: 1,
    voiceoverGainDb: VOICE_GAIN_DB,
    sunoMasterVolume: MUSIC_VOLUME,
    musicTracks,
    clips: (Array.isArray(body.clips) ? body.clips : []).map((c: any) => ({
      ...c,
      audioMuted: false,
      foleyVolume: SCENE_SOUND_LEVEL,
      customVolumeSet: false,
    })),
    capcutRemix: { version: 1, stamp: planStamp, at: report.at },
  };
  const rec = await fetch(`${SERVER}/api/capcut-import/recipe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ docId: DOC_ID, body: newBody }),
  });
  const recJson: any = await rec.json().catch(() => ({}));
  if (!rec.ok || !recJson.ok) throw new Error(`No se pudo guardar la receta nueva: ${JSON.stringify(recJson)}`);
  fs.writeFileSync(path.join(MASTERS, `${safe}_remezcla.json`), JSON.stringify(report, null, 1));
  // Older rebuilt voices of this documentary are no longer used by anything
  for (const f of fs.readdirSync(MASTERS)) {
    if (f.startsWith(`${safe}_voz_alineada_`) && path.join(MASTERS, f) !== alignedFile) {
      try {
        fs.unlinkSync(path.join(MASTERS, f));
      } catch {}
    }
  }
  say(`Listo: receta 9:16 nueva (${musicTracks.length} bloques de música, ${runs.length} pieza(s) de voz, sonido de las escenas activado).`);
};

main().catch((e) => {
  console.error(String(e?.message || e));
  process.exit(1);
});
