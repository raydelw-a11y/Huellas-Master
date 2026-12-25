// Joins the parts of a turn of the camera into one clip (12/24/2026): the two quarters of a HALF turn, the four of a FULL
// one. Called by server/turnScenes.ts.
//
//   node server/turnJoin.mjs '{"ffmpeg":…,"parts":["1.mp4","2.mp4",…],"out":…,"durationSec":10}'
//   node server/turnJoin.mjs '{"ffmpeg":…,"measure":"clip.mp4"}'          did the camera really go round, and without two
//                                                                       pictures at once? (writes nothing). With "body"
//                                                                       (scripts/body-turn.swift, built) and "degrees":
//                                                                       was it the camera or the person who turned? With
//                                                                       "degrees": does the seat turn by itself?
//   node server/turnJoin.mjs '{"ffmpeg":…,"pictures":["a.jpg","b.jpg"]}'  is the ground of both a copy? (idem). With
//                                                                       "closer": is b a piece of a, seen from closer?
//
// Flow makes a turn as several clips: from the front picture to the side one, from there to the back, and so on. Each two
// show the same picture where they meet, but each one starts slowly and ends at its own speed, so put one after the other
// the camera brakes at every quarter. Here the turning speed of every frame is measured (how far the background slides),
// the frames are laid out in time so the camera turns at ONE speed from beginning to end (with a soft start and a soft
// stop), and two clips meet on the frame of the first that shows the same as the second's start.
// Only real frames are used: they are shown for a shorter time where the camera went slowly. Nothing is invented between
// them, so it takes a few minutes in background priority, nearly all of them to compress.
//
// Its last line is a JSON with what it did. It writes nothing but `out`.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const W = 320;
const H = 180;
const OUT_FPS = 60;
/** soft start and soft stop, in seconds */
const EASE = 1.2;
/** a frame is never shown longer than this times its own time (the turn would look jerky) … */
const SLOWEST = 1.12;
/** … nor shorter than this part of it: the person is doing something all along, and faster than this it looks like an old film */
const FASTEST = 0.3;
/**
 * How long two clips are seen at once where they meet: two frames when both show the same, for in a longer cross-fade the
 * legs of who walks and the pole in somebody's hands are seen double; a little more when they do not, to soften the step.
 */
const CROSS = 0.034;
const CROSS_APART = 0.12;
/** Up to this difference they show the same (0.5 to 5.6 in the good turns of 12/25/2026, looked at one by one). */
const SAME_PICTURE = 6;

const children = new Set();
function start(bin, args, stdio) {
  const p = spawn(bin, args, { stdio });
  children.add(p);
  p.on('close', () => children.delete(p));
  return p;
}

/** Small grey frames of a clip, all of them, one after another (of a picture, its only one). */
export function readFrames(ffmpeg, file, least = 24) {
  return new Promise((resolve, reject) => {
    const args = ['-nostdin', '-v', 'error', '-threads', '2', '-i', file, '-an', '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'];
    const p = start(ffmpeg, args, ['ignore', 'pipe', 'pipe']);
    const parts = [];
    let bad = '';
    p.stdout.on('data', (c) => parts.push(c));
    p.stderr.on('data', (c) => (bad = (bad + c).slice(-400)));
    p.on('error', reject);
    p.on('close', (code) => {
      const all = Buffer.concat(parts);
      const n = Math.floor(all.length / (W * H));
      if (code !== 0 || n < least) return reject(new Error(`no se pudo leer una de las partes (${n} fotogramas) ${bad.trim().split('\n').pop() || ''}`));
      resolve({ all, n });
    });
  });
}

/** Frames per second of a clip, from what ffmpeg says of it. */
function readFps(ffmpeg, file) {
  return new Promise((resolve) => {
    const p = start(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], ['ignore', 'ignore', 'pipe']);
    let said = '';
    p.stderr.on('data', (c) => (said += c));
    p.on('error', () => resolve(24));
    p.on('close', () => {
      const m = said.match(/(\d+(?:\.\d+)?) fps/);
      const fps = m ? Number(m[1]) : 24;
      resolve(fps >= 10 && fps <= 120 ? fps : 24);
    });
  });
}

/**
 * How far the background slides between one frame and the next, in pixels of the small picture. Measured in the upper
 * half, where what is beyond the subject is, and at both sides, away from the subject, on edges only (a plain sky or a
 * plain wall says nothing). `blind`: the frames where no position fits better than the others (all of it plain: a black
 * night, a burnt sky, fog); nothing is seen to move there. In real clips the best one is at least a third below the
 * worst, and in plain ones not even a twentieth.
 */
export function slides(clip, blind = []) {
  const y0 = Math.round(H * 0.1);
  const y1 = Math.round(H * 0.52);
  const cols = [];
  for (let x = 2; x < W - 2; x++) if (x < W * 0.36 || x > W * 0.64) cols.push(x);
  const edges = new Int16Array(clip.n * W * H);
  for (let i = 0; i < clip.n; i++) {
    const o = i * W * H;
    for (let y = y0; y < y1; y += 2) for (let x = 1; x < W - 1; x++) edges[o + y * W + x] = clip.all[o + y * W + x + 1] - clip.all[o + y * W + x - 1];
  }
  const REACH = 14;
  const out = [0];
  for (let i = 1; i < clip.n; i++) {
    const a = (i - 1) * W * H;
    const b = i * W * H;
    const cost = [];
    let best = Infinity;
    let at = 0;
    for (let s = -REACH; s <= REACH; s++) {
      let sum = 0;
      let k = 0;
      for (let y = y0; y < y1; y += 2) {
        for (const x of cols) {
          const xs = x + s;
          if (xs < 1 || xs >= W - 1) continue;
          const d = edges[a + y * W + x] - edges[b + y * W + xs];
          sum += Math.min(40, d < 0 ? -d : d);
          k++;
        }
      }
      const c = sum / k;
      cost.push(c);
      if (c < best) {
        best = c;
        at = s;
      }
    }
    if (best >= 0.85 * Math.max(...cost)) {
      blind.push(i);
      out.push(0);
      continue;
    }
    const j = at + REACH;
    let fine = at;
    if (j > 0 && j < cost.length - 1) {
      const d = cost[j - 1] - 2 * cost[j] + cost[j + 1];
      if (d > 0) fine += (0.5 * (cost[j - 1] - cost[j + 1])) / d;
    }
    out.push(fine);
  }
  return out;
}

/** A change from one frame to the next that is not this much more than the usual one is not a jump of the camera. */
const LEAST_JUMP = 3;

/** Three parts of the picture: what is beyond the subject, the ground beside it, and the subject. */
const PARTS = [
  (x, y) => y >= H * 0.08 && y < H * 0.52 && (x < W * 0.36 || x > W * 0.64),
  (x, y) => y >= H * 0.55 && y < H * 0.97 && (x < W * 0.36 || x > W * 0.64),
  (x, y) => y >= H * 0.15 && y < H * 0.92 && x >= W * 0.36 && x <= W * 0.64,
];

/**
 * Two pictures seen at once: Flow sometimes dissolves one view into the other instead of taking the camera there. Two
 * signs, from the frames alone (its first and last moments, when nothing moves, do not count):
 * - `keeps`, for a quick one: the mean of two pictures has edges half as strong as either, and what is measured is their
 *   strength squared, which falls to a half however few they are (their plain sum does not fall at all when the edges of
 *   the two pictures are in different places: the walls of a terrace, 12/24/2026). The part of it that the weakest moment
 *   keeps, against the best of the three quarters of a second before and after it, in at least two of the three parts of
 *   the picture (a view that passes over the open sea loses them in one).
 * - `mixed`, for a slow one: how much of the picture is better explained as the sum of what was there a third of a second
 *   before and will be a third of a second later, without moving, than as either of them moved. A piece where
 *   only the brightness changes (the light on somebody who stays there) says nothing.
 */
export function blendOf(clip, fps = 24) {
  const N = W * H;
  const edges = PARTS.map(() => new Float32Array(clip.n));
  const where = PARTS.map((inside) => {
    const at = [];
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) if (inside(x, y)) at.push(y * W + x);
    return at;
  });
  for (let i = 0; i < clip.n; i++) {
    const o = i * N;
    where.forEach((at, z) => {
      let sum = 0;
      for (const k of at) sum += (clip.all[o + k + 1] - clip.all[o + k - 1]) ** 2 + (clip.all[o + k + W] - clip.all[o + k - W]) ** 2;
      edges[z][i] = sum / at.length;
    });
  }
  const AROUND = Math.round(0.75 * fps);
  const ENDS = Math.round(0.4 * fps);
  let keeps = 1;
  let keepsAt = 0;
  for (let i = ENDS; i < clip.n - ENDS; i++) {
    const kept = edges
      .map((e) => {
        let before = 1e-6;
        let after = 1e-6;
        for (let j = 1; j <= AROUND; j++) {
          if (i - j >= 0) before = Math.max(before, e[i - j]);
          if (i + j < clip.n) after = Math.max(after, e[i + j]);
        }
        // a part that is plain all along (a burnt sky, a black night) has no drawing to lose
        const usual = Math.min(before, after);
        return usual < 3 ? 1 : e[i] / usual;
      })
      .sort((a, b) => a - b)[1];
    if (kept < keeps) {
      keeps = kept;
      keepsAt = i;
    }
  }
  const FAR = Math.round(0.3 * fps);
  const BW = 32;
  const BH = 20;
  let mixed = 0;
  let mixedAt = 0;
  for (let i = ENDS + FAR; i < clip.n - ENDS - FAR; i += 3) {
    const now = i * N;
    const past = (i - FAR) * N;
    const next = (i + FAR) * N;
    let summed = 0;
    let told = 0;
    for (let by = 0; by + BH <= H; by += BH) {
      for (let bx = 0; bx + BW <= W; bx += BW) {
        const at = [];
        for (let y = by; y < by + BH; y += 2) for (let x = bx; x < bx + BW; x += 2) at.push(y * W + x);
        const meanOf = (from) => {
          let m = 0;
          for (const k of at) m += clip.all[from + k];
          return m / at.length;
        };
        const mean = meanOf(now);
        const light = meanOf(past) - meanOf(next);
        let texture = 0;
        let change = 0;
        let drawing = 0;
        for (const k of at) {
          const d = clip.all[past + k] - clip.all[next + k];
          texture += Math.abs(clip.all[now + k] - mean) / at.length;
          change += Math.abs(d) / at.length;
          drawing += Math.abs(d - light) / at.length;
        }
        // plain or still: it says nothing
        if (texture < 6 || change < 6) continue;
        told++;
        if (drawing < 6) continue;
        let moved = Infinity;
        for (const other of [past, next]) {
          for (let dy = -4; dy <= 4; dy += 2) {
            if (by + dy < 0 || by + dy + BH > H) continue;
            for (let dx = -24; dx <= 24; dx += 2) {
              if (bx + dx < 0 || bx + dx + BW > W) continue;
              let d = 0;
              for (const k of at) d += Math.abs(clip.all[now + k] - clip.all[other + k + dy * W + dx]);
              if (d < moved) moved = d;
            }
          }
        }
        let sum = Infinity;
        for (const p of [0.3, 0.4, 0.5, 0.6, 0.7]) {
          let d = 0;
          for (const k of at) d += Math.abs(clip.all[now + k] - p * clip.all[past + k] - (1 - p) * clip.all[next + k]);
          if (d < sum) sum = d;
        }
        if (sum < 0.55 * moved && sum / at.length < 0.4 * change) summed++;
      }
    }
    const part = told >= 8 && summed >= 4 ? summed / told : 0;
    if (part > mixed) {
      mixed = part;
      mixedAt = i;
    }
  }
  return { keeps, keepsAt: keepsAt / fps, mixed, mixedAt: mixedAt / fps };
}

/**
 * A hidden cut: from one frame to the next the place jumps some degrees, and the person with it. Seen twice in the same
 * quarter of a turn (12/25/2026): at a few pictures a second nobody sees it, but the change from one frame to the next is
 * there almost twice the usual one of the six before and the six after it. `jump`: how many times, at the worst moment, and
 * its second. (The free clips have a small peak every second, of their compression; and where hardly anything moves, any
 * hand that sets off is many times the usual: what does not stand out by itself does not count.)
 */
export function jumpOf(clip, fps = 24) {
  const N = W * H;
  const change = [];
  for (let i = 1; i < clip.n; i++) {
    let sum = 0;
    for (let k = 0; k < N; k++) {
      const d = clip.all[i * N + k] - clip.all[(i - 1) * N + k];
      sum += d < 0 ? -d : d;
    }
    change.push(sum / N);
  }
  let jump = 1;
  let jumpAt = 0;
  change.forEach((c, i) => {
    const near = [...change.slice(Math.max(0, i - 6), i), ...change.slice(i + 1, i + 7)];
    if (near.length < 6) return;
    const usual = middle(near);
    if (c - usual < LEAST_JUMP || c <= jump * usual) return;
    jump = c / Math.max(0.1, usual);
    jumpAt = (i + 1) / fps;
  });
  return { jump, jumpAt };
}

/**
 * How much the ground and the walls close to the subject are one and the same in two pictures, 0 to 1: the drawing of
 * their upright edges at both sides of the subject, in the lower part, allowing for a small shift. 1 = copied stone by
 * stone. What goes from side to side (the horizon, the top of a low wall) is in both by right, and is left out: with it,
 * two different floors gave up to 0.9. Measured in 18 pairs from Flow: the copied ones 0.72 or more, the others 0.23 or less.
 * With the second one flipped from left to right it tells a picture that is the first one seen in a mirror: Flow then goes
 * half way round and the person does the rest (12/24/2026: those gave 0.80 and 0.92; the real reverse angles 0.36 or less).
 */
export function sameGround(a, b) {
  const edges = (p) => {
    const o = new Float32Array(W * H);
    for (let y = 1; y < H - 1; y++) {
      let row = 0;
      let k = 0;
      for (let x = 1; x < W - 1; x++) {
        o[y * W + x] = Math.abs(p[y * W + x + 1] - p[y * W + x - 1]);
        if (x < 12 || x >= W - 12 || (x > W * 0.36 && x < W * 0.64)) continue;
        row += o[y * W + x];
        k++;
      }
      for (let x = 1; x < W - 1; x++) o[y * W + x] -= row / k;
    }
    return o;
  };
  const A = edges(a);
  const B = edges(b);
  let best = 0;
  for (let dy = -6; dy <= 6; dy += 2) {
    for (let dx = -10; dx <= 10; dx++) {
      let n = 0;
      let sa = 0;
      let sb = 0;
      let saa = 0;
      let sbb = 0;
      let sab = 0;
      for (let y = Math.round(H * 0.42) + 6; y < Math.round(H * 0.97) - 6; y++) {
        for (let x = 12; x < W - 12; x++) {
          if (x > W * 0.36 && x < W * 0.64) continue;
          const p = A[y * W + x];
          const q = B[(y + dy) * W + x + dx];
          n++;
          sa += p;
          sb += q;
          saa += p * p;
          sbb += q * q;
          sab += p * q;
        }
      }
      const spread = Math.sqrt(Math.max(1e-6, (saa / n - (sa / n) ** 2) * (sbb / n - (sb / n) ** 2)));
      best = Math.max(best, (sab / n - (sa / n) * (sb / n)) / spread);
    }
  }
  return best;
}

/** A picture as seen in a mirror. */
function flipped(p) {
  const o = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) o[y * W + x] = p[y * W + W - 1 - x];
  return o;
}

/**
 * How well the second picture fits in the first one as a piece of it seen from closer, 0 to 1, and how many times closer.
 * When it was drawn again from another angle, Flow turns the thing on its way there: a pistol that moved by itself. On the
 * real pairs of 12/24/2026: 0.86 and 0.87 the exact enlargements; that pistol, 0.51 (0.61 when turned every way).
 */
export function fitsInside(a, b) {
  const [w, h] = [40, 22];
  // the middle of the second picture, small and soft: the grain and the scratches it adds are not in the first one
  const piece = new Float32Array(w * h);
  const step = (W / w) * 0.8;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cx = Math.round(W / 2 + (x - w / 2 + 0.5) * step);
      const cy = Math.round(H / 2 + (y - h / 2 + 0.5) * step);
      let sum = 0;
      for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) sum += b[(cy + j) * W + cx + i];
      piece[y * w + x] = sum / 49;
    }
  }
  const n = w * h;
  const mean = piece.reduce((s, v) => s + v, 0) / n;
  const spread = piece.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  let best = { fits: 0, closer: 1 };
  for (let z = 1.25; z <= 8; z *= 1.07) {
    // the whole first picture at the size at which that piece would be as big as the second one
    const across = Math.round(w * z);
    const down = Math.round((across * H) / W);
    if (down < h) continue;
    const small = new Float32Array(across * down);
    for (let y = 0; y < down; y++) {
      const [y0, y1] = [Math.floor((y * H) / down), Math.max(Math.floor((y * H) / down) + 1, Math.floor(((y + 1) * H) / down))];
      for (let x = 0; x < across; x++) {
        const [x0, x1] = [Math.floor((x * W) / across), Math.max(Math.floor((x * W) / across) + 1, Math.floor(((x + 1) * W) / across))];
        let sum = 0;
        for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) sum += a[j * W + i];
        small[y * across + x] = sum / ((y1 - y0) * (x1 - x0));
      }
    }
    const hop = z > 5 ? 2 : 1;
    for (let y = 0; y + h <= down; y += hop) {
      for (let x = 0; x + w <= across; x += hop) {
        let s = 0;
        let ss = 0;
        let both = 0;
        for (let j = 0; j < h; j++) {
          for (let i = 0; i < w; i++) {
            const v = small[(y + j) * across + x + i];
            s += v;
            ss += v * v;
            both += v * piece[j * w + i];
          }
        }
        const like = (both / n - (s / n) * mean) / Math.sqrt(Math.max(1e-6, (ss / n - (s / n) ** 2) * spread));
        if (like > best.fits) best = { fits: like, closer: z * 0.8 };
      }
    }
  }
  return best;
}

/** Which way the background slides in a clip (1 or -1), and how clearly: 0 = it does not move, 1 = always that way. */
export function wayOf(slide) {
  let sum = 0;
  let all = 0;
  for (const s of slide) {
    sum += s;
    all += Math.abs(s);
  }
  return { dir: sum < 0 ? -1 : 1, clear: all > slide.length * 0.05 ? Math.abs(sum) / all : 0 };
}

/**
 * Degrees turned up to each frame, from 0 to 180, always growing. `end` is the last frame that counts; `blind`, the frames
 * where nothing could be seen to move: the camera goes on through them as in the rest.
 */
export function turnOf(slide, end, blind = []) {
  const n = slide.length;
  // the camera goes round one way: what slides the other way is noise
  const { dir } = wayOf(slide);
  const step = slide.map((s) => Math.max(0, s * dir));
  const seen = n - 1 - blind.length;
  const usual = seen > 0 ? step.reduce((a, b) => a + b, 0) / seen : 0;
  for (const i of blind) step[i] = usual;
  const soft = step.map((_, i) => {
    let a = 0;
    let k = 0;
    for (let j = i - 5; j <= i + 5; j++) {
      if (j < 1 || j > n - 1) continue;
      a += step[j];
      k++;
    }
    return i && k ? a / k : 0;
  });
  let mean = 0;
  for (let i = 1; i <= end; i++) mean += soft[i] / end;
  // where nothing was seen to move, a tenth of the usual step: the clip goes on and the frame is not lost
  const deg = [0];
  for (let i = 1; i < n; i++) deg.push(deg[i - 1] + Math.max(soft[i], mean * 0.1, 1e-6));
  return deg.map((d) => (d / deg[end]) * 180);
}

/** What the Mac sees of the person along the clip (scripts/body-turn.swift); null when it cannot look. */
function readBody(program, file) {
  return new Promise((resolve) => {
    const p = start(program, [file, '0.25'], ['ignore', 'pipe', 'ignore']);
    // (its first look takes half a minute on this Mac, and more with other work beside it)
    const tired = setTimeout(() => p.kill('SIGKILL'), 5 * 60 * 1000);
    let said = '';
    p.stdout.on('data', (c) => (said += c));
    p.on('error', () => {
      clearTimeout(tired);
      resolve(null);
    });
    p.on('close', () => {
      clearTimeout(tired);
      try {
        resolve(JSON.parse(said));
      } catch {
        resolve(null);
      }
    });
  });
}

const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/**
 * Without the looks in which the detector took the left for the right, or somebody else for the person: shoulders and hips
 * change side at once, wide as they are, and come back in half a second (two looks). Nobody turns round that fast.
 */
function steadyLooks(body) {
  const wide = [1, 2].map((k) => Math.max(0, ...body.map((r) => Math.abs(r?.[k]) || 0)) / 2);
  const faces = body.map((r) => (r?.[1] > wide[0] && r?.[2] > wide[1] ? 1 : r?.[1] < -wide[0] && r?.[2] < -wide[1] ? -1 : 0));
  const out = new Set();
  for (let i = 0, j; i < faces.length; i = j) {
    for (j = i + 1; j < faces.length && faces[j] === faces[i]; ) j++;
    const against = (k) => faces[k] === undefined || faces[k] === -faces[i];
    if (faces[i] && j - i <= 2 && against(i - 1) && against(j)) for (let k = i; k < j; k++) out.add(k);
  }
  return body.filter((_, i) => !out.has(i));
}

/**
 * How far the person gets ahead of the camera, in degrees, at the worst moment, and its second. When the camera goes round
 * somebody who minds their own business, they are seen to turn exactly as much as the camera has travelled; when they turn
 * by themselves, they are already in profile, or from behind, while the place has hardly begun to slide.
 *
 * `body`: [second, shoulders, hips] along the clip (how wide they look, against the trunk: + from the front, − from behind);
 * `turned`: the degrees of `turnOf` for each frame, which here are the share of the way made; `whole`: the degrees of the
 * whole clip, 90 or 180. Null when there is no person to follow, or the clip shows too little of them.
 */
export function leadOf(body, turned, fps, whole) {
  if (!Array.isArray(body) || !turned.length) return null;
  body = steadyLooks(body);
  const angles = new Map();
  for (const k of [1, 2]) {
    const seen = body.filter((r) => Number.isFinite(r?.[k]));
    if (seen.length < Math.max(8, body.length * 0.6)) continue;
    // as wide as this person ever looks is facing the camera, or with the back to it
    const widest = seen.map((r) => Math.abs(r[k])).sort((a, b) => b - a).slice(0, 4).reduce((a, b) => a + b, 0) / 4;
    if (widest < 0.12) continue;
    for (const r of seen) {
      const deg = (Math.acos(Math.max(-1, Math.min(1, r[k] / widest))) * 180) / Math.PI;
      angles.set(r[0], [...(angles.get(r[0]) || []), deg]);
    }
  }
  const row = [...angles].sort((a, b) => a[0] - b[0]).map(([t, d]) => [t, d.reduce((a, b) => a + b, 0) / d.length]);
  if (row.length < 8) return null;
  // the clip begins in front of the person, at one side or behind
  const begins = middle(row.slice(0, 3).map((r) => r[1]));
  const from = begins < 45 ? 0 : begins > 135 ? 180 : 90;
  const last = turned.length - 1;
  let lead = -Infinity;
  let leadAt = 0;
  let behind = Infinity;
  for (let i = 0; i < row.length; i++) {
    const [t] = row[i];
    if (t < 0.3 || t > (last + 1) / fps - 0.3) continue;
    const made = Math.abs(middle(row.slice(Math.max(0, i - 1), i + 2).map((r) => r[1])) - from);
    const by = made - (turned[Math.min(last, Math.round(t * fps))] / turned[last]) * whole;
    if (by > lead) {
      lead = by;
      leadAt = t;
    }
    behind = Math.min(behind, by);
  }
  return Number.isFinite(lead) ? { lead, leadAt, behind } : null;
}

/**
 * How much the person of the clip does: how far the hand or the foot that moves the most goes up and down, in lengths of
 * the trunk for each second. Null when none of them is seen for long enough. (A tremble of less than an eighth of the
 * trunk is not a movement; and what goes from side to side would also be seen of a statue, as the camera goes round it.)
 */
export function busyOf(body, seconds) {
  if (!Array.isArray(body) || !(seconds > 0)) return null;
  let most = null;
  for (const part of [3, 4]) {
    for (const side of [0, 1]) {
      const heights = body.map((r) => r?.[part]?.[side]).filter((h) => Number.isFinite(h));
      if (heights.length < Math.max(8, body.length * 0.5)) continue;
      const ends = [heights[0]];
      let way = 0;
      for (const h of heights) {
        const gone = h - ends[ends.length - 1];
        if (way * gone > 0) ends[ends.length - 1] = h;
        else if (Math.abs(gone) > 0.12) {
          way = Math.sign(gone);
          ends.push(h);
        }
      }
      let path = 0;
      for (let i = 1; i < ends.length; i++) path += Math.abs(ends[i] - ends[i - 1]);
      // (in the seconds in which it is seen: hidden for a while, nobody knows what it did)
      most = Math.max(most ?? 0, path / (seconds * (heights.length / body.length)));
    }
  }
  return most;
}

/** Are the feet seen for long enough to tell whether somebody walks? (under a habit or behind the grass they are not) */
export const feetSeen = (body) =>
  Array.isArray(body) && [0, 1].some((side) => body.filter((r) => Number.isFinite(r?.[4]?.[side])).length >= Math.max(8, body.length * 0.5));

/** The spots of the lower part of the picture that are followed, and the row of the horizon (28 rows up or down, much the same comes out). */
const SPOT_W = 16;
const SPOT_H = 12;
const HORIZON = 57;

/**
 * How many pixels a spot (its upper left corner is now at x, y) has sunk in the picture in the last `back` frames, to a part
 * of a pixel: when the camera is about to stop, nothing moves a whole one. Null when it is plain, or when it is not found up
 * to `reach` pixels to each side.
 */
function sunk(clip, i, back, x, y, reach) {
  const all = clip.all;
  const now = i * W * H + y * W + x;
  const past = (i - back) * W * H + y * W + x;
  const n = SPOT_W * SPOT_H;
  let mean = 0;
  let drawing = 0;
  for (let v = 0; v < SPOT_H; v++) for (let u = 0; u < SPOT_W; u++) mean += all[now + v * W + u] / n;
  for (let v = 0; v < SPOT_H; v++) for (let u = 0; u < SPOT_W; u++) drawing += Math.abs(all[now + v * W + u] - mean) / n;
  if (drawing < 2.5) return null;
  // where it was, in whole pixels: one of every four is enough to find it
  let best = Infinity;
  let atX = 0;
  let atY = 0;
  for (let dy = -8; dy <= 8; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      if (y + dy + SPOT_H > H || x + dx < 0 || x + dx + SPOT_W > W) continue;
      let sum = 0;
      for (let v = 0; v < SPOT_H && sum < best; v += 2) {
        for (let u = 0; u < SPOT_W; u += 2) {
          const d = all[now + v * W + u] - all[past + (v + dy) * W + u + dx];
          sum += d < 0 ? -d : d;
        }
      }
      if (sum < best) {
        best = sum;
        atX = dx;
        atY = dy;
      }
    }
  }
  if (best > (n / 4) * Math.max(8, 0.8 * drawing)) return null;
  // the rest, from how steep the picture is there, without counting a change of the light on it
  let fx = atX;
  let fy = atY;
  for (let k = 0; k < 4; k++) {
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    if (x + x0 < 1 || x + x0 + SPOT_W + 1 >= W || y + y0 + SPOT_H + 1 >= H) return null;
    const ax = fx - x0;
    const ay = fy - y0;
    const seen = (p) => (1 - ay) * ((1 - ax) * all[p] + ax * all[p + 1]) + ay * ((1 - ax) * all[p + W] + ax * all[p + W + 1]);
    let sx = 0;
    let sy = 0;
    let sd = 0;
    let xx = 0;
    let xy = 0;
    let yy = 0;
    let xd = 0;
    let yd = 0;
    for (let v = 0; v < SPOT_H; v++) {
      for (let u = 0; u < SPOT_W; u++) {
        const p = past + (y0 + v) * W + x0 + u;
        const gx = (seen(p + 1) - seen(p - 1)) / 2;
        const gy = (seen(p + W) - seen(p - W)) / 2;
        const d = all[now + v * W + u] - seen(p);
        sx += gx;
        sy += gy;
        sd += d;
        xx += gx * gx;
        xy += gx * gy;
        yy += gy * gy;
        xd += gx * d;
        yd += gy * d;
      }
    }
    xx -= (sx * sx) / n;
    xy -= (sx * sy) / n;
    yy -= (sy * sy) / n;
    xd -= (sx * sd) / n;
    yd -= (sy * sd) / n;
    const whole = xx * yy - xy * xy;
    fx += (xd * yy - yd * xy) / whole;
    fy += (yd * xx - xd * xy) / whole;
    if (!(Math.abs(fx - atX) <= 2 && Math.abs(fy - atY) <= 2)) return null;
  }
  return -fy;
}

/**
 * The slope of the line that most of some points ([across, how much]) make, whatever the rest of them do: a hand at work, a
 * wave, the grass in the wind. Null without enough of them at both sides.
 */
function slopeOf(points) {
  const left = points.filter((p) => p[0] < 0);
  const right = points.filter((p) => p[0] > 0);
  if (Math.min(left.length, right.length) < 4) return null;
  const [ax, ay, bx, by] = [left, right].flatMap((side) => [0, 1].map((k) => middle(side.map((p) => p[k]))));
  let slope = (by - ay) / (bx - ax);
  let base = ay - slope * ax;
  for (let k = 0; k < 8; k++) {
    const off = points.map((p) => Math.abs(p[1] - base - slope * p[0]));
    const far = 4.5 * middle(off) + 1e-7;
    let w = 0;
    let x = 0;
    let y = 0;
    let xx = 0;
    let xy = 0;
    points.forEach((p, i) => {
      const g = off[i] < far ? (1 - (off[i] / far) ** 2) ** 2 : 0;
      w += g;
      x += g * p[0];
      y += g * p[1];
      xx += g * p[0] * p[0];
      xy += g * p[0] * p[1];
    });
    const spread = w * xx - x * x;
    if (!(spread > 0)) break;
    slope = (w * xy - x * y) / spread;
    base = (y - slope * x) / w;
  }
  return slope;
}

/**
 * How many degrees of its turn the seat (a boat, a log, a bench, whatever is around the person) makes by itself, with the
 * place and the ground beside it already stopped, or not moving yet, and the second. The user saw it in a half turn round a
 * sailor on an overturned boat (12/24/2026): almost at the end the boat went on turning over the sand.
 *
 * When the camera goes round, what is at one side of the person comes near and sinks in the picture, and what is at the
 * other side goes away and rises: turn × how far to the side × how low, whether it is sand or boat, near or far. So what
 * each spot sinks, for how low it is, makes a straight line from one side to the other, and its slope is the turn. It is
 * read every eighth of a second around the person and in the ground at both sides, and each of them, like the place with
 * what it slides, is told by the share of its own way that it has made: when nothing turns by itself, the three go together.
 * (Two witnesses, because each has its bad days: a near wall makes the place slide unevenly, and the sea the ground.) Right to
 * 4 degrees in nine of every ten of the 72 times that the seat of a real take was played at another pace. A seat that covers
 * less than half of what is looked at around the person (a stool) is not seen.
 */
export function seatOf(clip, slide, fps, whole, blind = []) {
  const { dir } = wayOf(slide);
  const back = Math.max(1, Math.round(fps / 8));
  const made = [[0, 0, 0, 0]];
  let steps = 0;
  for (let i = back; i < clip.n; i += back) {
    steps++;
    // (where nothing can be seen moving, the open sea at the end of a turn, the place has not stopped: it says nothing)
    if (blind.some((j) => j > i - back && j <= i)) continue;
    let slid = 0;
    for (let j = i - back + 1; j <= i; j++) slid += slide[j] * dir;
    const around = [];
    const beside = [];
    for (let y = Math.round(H * 0.6); y + SPOT_H < H; y += SPOT_H) {
      for (let x = 0; x < W; x += SPOT_W) {
        const across = x + SPOT_W / 2 - W / 2;
        const far = Math.abs(across) / W;
        // (the middle is the person, and there everything rises and sinks too little)
        if (far < 0.06 || (far > 0.25 && far < 0.35)) continue;
        const down = sunk(clip, i, back, x, y, Math.min(26, Math.ceil(Math.abs(slid)) + 6));
        if (down !== null) (far < 0.3 ? around : beside).push([across, down / (y + SPOT_H / 2 - HORIZON)]);
      }
    }
    const turns = [slopeOf(beside), slopeOf(around)];
    if (turns.includes(null)) continue;
    const [, place, ground, seat] = made[made.length - 1];
    made.push([i, place + slid, ground + turns[0] * dir, seat + turns[1] * dir]);
  }
  const [, place, ground, seat] = made[made.length - 1];
  // too little seen, a camera that hardly moves, or a ground that does not turn as the place slides (four times less than
  // usual): nothing to compare
  if (made.length < steps * 0.75 || place < W / 4 || Math.min(ground, seat) < place * 3e-6) return null;
  // how much more than the ground, and than the place, it turns from there to the end (+) or from the beginning to there (−)
  const alone = made.map(([, p, g, s]) => {
    if (Math.min(p / place, g / ground) >= 0.7) return Math.max(0, Math.min((seat - s - (ground - g)) / seat, p / place - s / seat));
    if (Math.max(p / place, g / ground) <= 0.3) return -Math.max(0, Math.min((s - g) / seat, s / seat - p / place));
    return 0;
  });
  const most = alone.reduce((m, v) => (Math.abs(v) > Math.abs(m) ? v : m), 0);
  // the second in the middle of it, which is when it is seen
  const at = alone.findIndex((v, k) => (most > 0 ? k > alone.indexOf(most) && v < most / 2 : v < most / 2));
  return { seat: most * whole, seatAt: made[Math.max(0, at)][0] / fps };
}

/**
 * When each frame is shown. Every frame lasts what its own piece of the turn takes at one steady speed, within the two
 * limits above, with the soft start and stop; the speed is the one that makes the whole last `seconds`.
 */
export function layOut(degrees, fps, seconds) {
  const n = degrees.length;
  const total = degrees[n - 1];
  const own = 1 / fps;
  const lengths = (speed) => {
    const out = [];
    for (let i = 0; i < n - 1; i++) {
      const g = (degrees[i] + degrees[i + 1]) / 2;
      const ramp = Math.max(1, (speed * EASE) / 2);
      const near = Math.min(1, Math.min(g, total - g) / ramp);
      const v = speed * Math.max(0.22, Math.sqrt(near));
      out.push(Math.min(own * SLOWEST, Math.max(own * FASTEST, (degrees[i + 1] - degrees[i]) / v)));
    }
    return out;
  };
  const sum = (l) => l.reduce((a, b) => a + b, 0);
  let lo = 1;
  let hi = 2000;
  for (let k = 0; k < 60; k++) {
    const mid = Math.sqrt(lo * hi);
    if (sum(lengths(mid)) > seconds) lo = mid;
    else hi = mid;
  }
  const l = lengths(Math.sqrt(lo * hi));
  const times = [0];
  for (const x of l) times.push(times[times.length - 1] + x);
  return times;
}

/** The frame of the first half (in its last third) that shows what the second one starts with, and how alike they are. */
function meetingFrame(a, b) {
  const N = W * H;
  const from = Math.floor(a.n * 0.66);
  const diff = (i, j, A, B) => {
    let s = 0;
    for (let p = 0; p < N; p += 3) {
      const d = A[i * N + p] - B[j * N + p];
      s += d < 0 ? -d : d;
    }
    return s / Math.ceil(N / 3);
  };
  let best = Infinity;
  let at = a.n - 1;
  for (let i = from; i < a.n; i++) {
    const d = diff(i, 0, a.all, b.all);
    if (d < best) {
      best = d;
      at = i;
    }
  }
  return { at, difference: best };
}

/** `rows`: for each clip, which of its frames are shown and when; `meets`: when each one gives way to the next, and how. */
function encode(ffmpeg, job, { rows, meets, seconds, lengths }) {
  const chain = (k) => {
    const t0 = k[0][1];
    const pts = k.map(([, t], i) => `eq(N\\,${i})*${(t - t0).toFixed(5)}`).join('+');
    // (always the first k.length frames of the clip, none left out)
    return `select='lt(n\\,${k.length})',settb=1/90000,setpts='(${pts})/TB'`;
  };
  const size = job.aspect === '9:16' ? '1080:1920' : '1920:1080';
  const fit = `scale=${size}:force_original_aspect_ratio=increase:flags=lanczos,crop=${size},setsar=1`;
  const end = seconds.toFixed(3);
  // (tpad after fps: before it the stream has no frame rate and nothing is added, and when two clips meet in the last
  // frame of the first one the crossfade ended the clip there, without the rest: the friar of 12/24/2026)
  const pictures = rows.map((row, k) => `[${k}:v]${chain(row)},${fit},fps=${OUT_FPS},tpad=stop_mode=clone:stop_duration=0.5,settb=1/${OUT_FPS}[p${k}];`).join('');
  const faded = meets
    .map(
      ({ at, over }, k) =>
        `[${k ? `j${k}` : 'p0'}]trim=0:${(at + over).toFixed(3)},settb=1/${OUT_FPS}[a${k}];[a${k}][p${k + 1}]xfade=transition=fade:duration=${over.toFixed(3)}:offset=${at.toFixed(3)}` +
        (k === meets.length - 1 ? `,trim=0:${end},format=yuv420p[v];` : `[j${k + 1}];`)
    )
    .join('');
  // each one's own sound while it is seen, and half a second of the two where they meet; of the last one, its end
  const cuts = [0, ...meets.map((m) => m.at), seconds];
  const heard = rows
    .map((_, k) => {
      const last = k === rows.length - 1;
      const want = cuts[k + 1] - cuts[k] + (k && !last ? 0.5 : 0.25);
      // seen for longer than its own sound lasts (its frames were slowed): its sound is slowed as much, at the same pitch.
      // Without it two parts of 4 s in a scene of 8 s left the last half second silent (12/25/2026)
      const slow = want > lengths[k] ? `atempo=${Math.max(0.5, lengths[k] / want).toFixed(4)},` : '';
      const own = `atrim=0:${want.toFixed(3)},asetpts=PTS-STARTPTS`;
      return `[${k}:a]${slow}${last ? `areverse,${own},areverse` : own}[s${k}];`;
    })
    .join('');
  const mixed = meets.map((_, k) => `[${k ? `m${k}` : 's0'}][s${k + 1}]acrossfade=d=0.5${k === meets.length - 1 ? `,apad,atrim=0:${end}[s]` : `[m${k + 1}];`}`).join('');
  const graph = pictures + faded + (job.sound ? heard + mixed : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${end}[s]`);
  const inputs = job.files.flatMap((f) => ['-threads', '2', '-i', f]);
  const args = ['-nostdin', '-v', 'error', '-y', ...inputs, '-filter_complex', graph, '-map', '[v]', '-map', '[s]', '-r', String(OUT_FPS), '-c:v', 'libx264', '-preset', job.draft ? 'ultrafast' : 'veryfast', '-crf', '17', '-threads', '4', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-f', 'mp4', job.out];
  return new Promise((resolve, reject) => {
    const p = start(ffmpeg, args, ['ignore', 'ignore', 'pipe']);
    let bad = '';
    p.stderr.on('data', (c) => (bad = (bad + c).slice(-600)));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(bad.trim().split('\n').pop() || `ffmpeg terminó con código ${code}`))));
  });
}

/** How many seconds the pictures of a clip last (its sound may last longer than them). */
function pictureSeconds(ffmpeg, file) {
  return new Promise((resolve) => {
    const p = start(ffmpeg, ['-hide_banner', '-nostdin', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'null', '-'], ['ignore', 'ignore', 'pipe']);
    let said = '';
    p.stderr.on('data', (c) => (said = (said + c).slice(-4000)));
    p.on('error', () => resolve(0));
    p.on('close', () => {
      const [, h, m, sec] = [...said.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop() || [0, 0, 0, 0];
      resolve(Number(h) * 3600 + Number(m) * 60 + Number(sec));
    });
  });
}

function hasSound(ffmpeg, file) {
  return new Promise((resolve) => {
    const p = start(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], ['ignore', 'ignore', 'pipe']);
    let said = '';
    p.stderr.on('data', (c) => (said += c));
    p.on('error', () => resolve(false));
    p.on('close', () => resolve(/Stream #.*Audio:/.test(said)));
  });
}

async function main() {
  const t0 = Date.now();
  const job = JSON.parse(process.argv[2] || '{}');
  if (job.pictures) {
    const [a, b] = await Promise.all(job.pictures.map((f) => readFrames(job.ffmpeg, f, 1)));
    if (job.closer) {
      const m = fitsInside(a.all, b.all);
      process.stdout.write(`${JSON.stringify({ fits: Number(m.fits.toFixed(2)), closer: Number(m.closer.toFixed(1)), tookMs: Date.now() - t0 })}\n`);
      return;
    }
    const alike = (p) => Number(sameGround(a.all, p).toFixed(2));
    process.stdout.write(`${JSON.stringify({ same: alike(b.all), mirrored: alike(flipped(b.all)), tookMs: Date.now() - t0 })}\n`);
    return;
  }
  if (job.measure) {
    // how far the place behind the subject slides in the whole clip, in widths of the picture (+ = to the right)
    const [clip, fps, body] = await Promise.all([
      readFrames(job.ffmpeg, job.measure),
      readFps(job.ffmpeg, job.measure),
      job.body ? readBody(job.body, job.measure) : null,
    ]);
    const none = [];
    const slide = slides(clip, none);
    const blend = { ...blendOf(clip, fps), ...jumpOf(clip, fps) };
    const blind = none.length / Math.max(1, clip.n - 1);
    // a stretch where nothing can be seen moving counts as the rest of the clip
    const widths = blind < 1 ? slide.reduce((a, b) => a + b, 0) / W / (1 - blind) : 0;
    // (half of the clip without anything seen moving, and nobody knows where the camera was at each moment)
    const busy = body ? busyOf(body, clip.n / fps) : null;
    const lead = body && blind < 0.5 ? leadOf(body, turnOf(slide, clip.n - 1, none), fps, job.degrees === 90 ? 90 : 180) : null;
    const seat = job.degrees && blind < 0.5 ? seatOf(clip, slide, fps, job.degrees === 90 ? 90 : 180, none) : null;
    process.stdout.write(
      `${JSON.stringify({
        widths: Number(widths.toFixed(2)),
        clear: Number(wayOf(slide).clear.toFixed(2)),
        blind: Number(blind.toFixed(2)),
        ...Object.fromEntries(Object.entries(blend).map(([k, v]) => [k, Number(v.toFixed(2))])),
        ...(busy === null ? {} : { busy: Number(busy.toFixed(2)), feet: feetSeen(body) }),
        ...(lead ? { lead: Math.round(lead.lead), leadAt: Number(lead.leadAt.toFixed(2)), behind: Math.round(lead.behind) } : {}),
        ...(seat ? { seat: Math.round(seat.seat), seatAt: Number(seat.seatAt.toFixed(2)) } : {}),
        tookMs: Date.now() - t0,
      })}\n`
    );
    return;
  }
  for (const k of ['ffmpeg', 'out']) if (!job[k]) throw new Error(`falta «${k}»`);
  const files = (job.parts || []).filter(Boolean);
  if (files.length < 2) throw new Error('faltan partes del giro');
  const seconds = Math.min(16, Math.max(4, Number(job.durationSec) || 10));
  const each = (what) => Promise.all(files.map((f) => what(job.ffmpeg, f)));
  const [clips, rates, sounds] = await Promise.all([each((bin, f) => readFrames(bin, f)), each(readFps), each(hasSound)]);
  const meetings = clips.slice(1).map((next, k) => meetingFrame(clips[k], next));
  /** the last frame that is shown of each clip */
  const ends = clips.map((c, k) => (k < meetings.length ? meetings[k].at : c.n - 1));
  // one row of frames: the first clip up to its meeting frame, then the next one from its second frame on, and so on
  const degrees = [];
  const ways = clips.map((c, k) => {
    const blind = [];
    const slide = slides(c, blind);
    for (const d of turnOf(slide, ends[k], blind).slice(k ? 1 : 0, ends[k] + 1)) degrees.push(180 * k + d);
    return wayOf(slide.slice(0, ends[k] + 1));
  });
  // all of them should slide the background the same way; said only when it is plain to see
  const sameWay = ways.every((w) => w.dir === ways[0].dir || Math.min(w.clear, ways[0].clear) < 0.5);
  const times = layOut(degrees, rates.reduce((a, b) => a + b, 0) / rates.length, seconds);
  const total = times[times.length - 1];
  const begins = [0];
  for (const e of ends) begins.push(begins[begins.length - 1] + e);
  const meets = meetings.map((m, k) => ({ at: times[begins[k + 1]], over: m.difference <= SAME_PICTURE ? CROSS : CROSS_APART }));
  const rows = clips.map((c, k) => {
    const row = [];
    const tEnd = times[begins[k + 1]];
    const step = Math.max(1e-3, tEnd - times[begins[k + 1] - 1]);
    for (let i = 0; i < c.n; i++) {
      // each one goes on a little under the crossfade, where it still shows almost the same
      const t = i <= ends[k] ? times[begins[k] + i] : tEnd + (i - ends[k]) * step;
      if (i > ends[k] && t > tEnd + meets[k].over + 0.02) break;
      row.push([i, t]);
    }
    return row;
  });
  await encode(job.ffmpeg, { ...job, files, sound: sounds.every(Boolean) }, { rows, meets, seconds: total, lengths: clips.map((c, k) => c.n / rates[k]) });
  const size = fs.statSync(job.out).size;
  if (size < 50_000) throw new Error(`el clip unido salió demasiado pequeño (${Math.round(size / 1000)} kB)`);
  const seen = await pictureSeconds(job.ffmpeg, job.out);
  if (seen < total - 0.25) throw new Error(`el clip unido salió incompleto (${seen.toFixed(1)} s de imagen de ${total.toFixed(1)})`);
  process.stdout.write(
    `${JSON.stringify({
      durationSec: Number(total.toFixed(2)),
      fps: OUT_FPS,
      parts: files.length,
      meetAt: meets.map((m) => Number(m.at.toFixed(2))),
      meetFrame: ends.slice(0, -1),
      // (the worst of the places where two of them meet)
      difference: Number(Math.max(...meetings.map((m) => m.difference)).toFixed(1)),
      sameWay,
      degreesPerSecond: Number(((90 * files.length) / Math.max(1, total - EASE)).toFixed(1)),
      tookMs: Date.now() - t0,
    })}\n`
  );
}

if (process.argv[1] && process.argv[1].endsWith('turnJoin.mjs')) {
  const askedBy = process.ppid;
  let out = '';
  try {
    out = String(JSON.parse(process.argv[2] || '{}').out || '');
  } catch {}
  const leave = () => {
    for (const p of children) {
      try {
        p.kill('SIGKILL');
      } catch {}
    }
    if (out) fs.rmSync(out, { force: true }); // no half file stays
    process.exit(1);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, leave);
  // whoever asked for it is gone (the server restarted): nobody will take the clip, so it stops
  setInterval(() => {
    if (process.ppid !== askedBy) leave();
  }, 2000).unref();
  main().then(
    () => process.exit(0),
    (e) => {
      process.stderr.write(`${String(e?.message || e).slice(0, 400)}\n`);
      leave();
    }
  );
}
