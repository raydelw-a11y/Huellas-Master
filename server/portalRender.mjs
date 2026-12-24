// Draws the clip of a «portal» scene (CINEMA_DIRECTION_V2): the camera goes THROUGH the opening of plate A and comes
// out in plate B. A program of its own, run by server/portalClip.ts as a child process in background priority: the
// server never does this work itself.
//
//   node server/portalRender.mjs '{"plateA":"…","plateB":"…","out":"…","portalType":"GLASS_PASS","durationSec":8,"ffmpeg":"…"}'
//
// 12/24/2026: the first montage was a push into plate A and a crossfade over the whole picture. Both plates were seen
// at once and the second one ended up still: it did not read as going through anything (the owner and Gemini agreed).
// Here plate A is a wall with a hole in it:
//   · the opening (the pane, the pupil, the keyhole) is looked for around the centre of plate A, where the prompt puts it;
//   · plate B is behind that hole, far away: it is seen only through it, and hardly grows while the wall comes closer;
//   · the wall grows as a real one does when a camera moves towards it (1 / distance), goes out of focus and leaves the
//     frame by its edges; thin dark bars on the pane (a leaded window) stay in front of plate B until they are passed;
//   · the same movement goes on in plate B, slower and slower but never still.
// When no opening is found, a soft oval at the centre does its work. «WATER_BREACH» has no hole: the water line climbs.
//
// `draft: true` makes a small, quick version to look at; `sheet` instead of `out` puts a few moments in one picture.
// Last line on stdout: a JSON with what was made. Exit code 0 only with the whole file on disk.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

export const FPS = 60;
/** how far plate B is, when the wall of plate A is at 1: the bigger, the less it grows while the camera moves */
const FAR = 7;

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * What each kind of portal needs.
 *  · look: how its opening is looked for — an even patch (`area`), the four sides of a frame (`frame`) — in that order;
 *  · seen: when plate B starts to be seen in the opening, as parts of the approach ([-1, 0]: from the first picture);
 *  · oval: half width and half height of the soft oval used when no opening is found, as parts of the short side.
 */
const KINDS = {
  GLASS_PASS: { look: ['area', 'frame'], bars: true, haze: 0.14, ripple: 4.5, seen: [-1, 0], oval: [0.17, 0.3] },
  // never the even patch, and no small frame: in a mirror they could be a face
  MIRROR_PASS: { look: ['frame'], atLeast: 0.09, bars: false, haze: 0.06, ripple: 2, seen: [0.12, 0.5], oval: [0.17, 0.3] },
  EYE_PORTAL: { look: ['area'], dark: true, bars: false, haze: 0, ripple: 0, seen: [0.05, 0.45], oval: [0.07, 0.07] },
  KEYHOLE_PASS: { look: ['area'], bars: false, haze: 0, ripple: 0, seen: [-1, 0], oval: [0.035, 0.08] },
  DEFAULT: { look: ['area', 'frame'], bars: false, haze: 0, ripple: 0, seen: [-1, 0], oval: [0.17, 0.3] },
};

export function kindOf(portalType) {
  return KINDS[String(portalType || '').trim().toUpperCase()] || KINDS.DEFAULT;
}

// ---- the camera ----

/**
 * The movement, from the opening's place and size (parts of the frame). `s` is the way covered: 0 at the start, 1 on
 * the wall, more beyond it.
 */
export function portalTimeline(durationSec, opening) {
  const D = clamp(Number(durationSec) || 8, 3, 30);
  const { cx, cy, box, zFill } = opening;
  // the opening fills the frame in the middle of the clip, be it a keyhole or a doorway: `u` is when, on the way to the
  // wall (see cameraAt), and `tc` the second in which the camera is on it
  const sFill = 1 - 1 / zFill;
  const uFill = (-0.35 + Math.sqrt(0.1225 + 2.6 * sFill)) / 1.3;
  const tc = clamp((D * 0.5) / uFill, D * 0.5, D * 0.8);
  // plate B fills the frame from the moment the opening touches one of its sides
  const side = (whole, part) => whole / Math.max(1e-3, part * 1.04);
  const zTouch = Math.max(1, Math.min(side(cx, cx - box.x0), side(1 - cx, box.x1 - cx), side(cy, cy - box.y0), side(1 - cy, box.y1 - cy)));
  const sTouch = 1 - 1 / zTouch;
  return { D, tc, cx, cy, zFill, crossAt: tc * uFill, k: (FAR - sTouch) / FAR };
}

export function cameraAt(tl, t) {
  let s;
  const u = t / tl.tc;
  if (u < 1) s = 0.35 * u + 0.65 * u * u;
  else {
    const x = t - tl.tc;
    const rest = tl.D - tl.tc;
    const tau = 0.27 * rest;
    s = 1 + (1.65 / tl.tc) * (0.42 * x + 0.58 * tau * (1 - Math.exp(-x / tau)));
  }
  return { u, s, zA: s < 0.999 ? 1 / (1 - s) : 1000, zB: (tl.k * FAR) / (FAR - s) };
}

// ---- pictures in memory ----

function boxBlur(src, w, h, ch, radius, passes = 3) {
  let a = src;
  const r = Math.max(0, Math.round(radius));
  if (!r) return Float32Array.from(src);
  const n = 2 * r + 1;
  for (let p = 0; p < passes; p++) {
    const b = new Float32Array(w * h * ch);
    for (let y = 0; y < h; y++) {
      for (let c = 0; c < ch; c++) {
        let sum = 0;
        for (let i = -r; i <= r; i++) sum += a[(y * w + clamp(i, 0, w - 1)) * ch + c];
        for (let x = 0; x < w; x++) {
          b[(y * w + x) * ch + c] = sum / n;
          sum += a[(y * w + Math.min(w - 1, x + r + 1)) * ch + c] - a[(y * w + Math.max(0, x - r)) * ch + c];
        }
      }
    }
    const d = new Float32Array(w * h * ch);
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < ch; c++) {
        let sum = 0;
        for (let i = -r; i <= r; i++) sum += b[(clamp(i, 0, h - 1) * w + x) * ch + c];
        for (let y = 0; y < h; y++) {
          d[(y * w + x) * ch + c] = sum / n;
          sum += b[(Math.min(h - 1, y + r + 1) * w + x) * ch + c] - b[(Math.max(0, y - r) * w + x) * ch + c];
        }
      }
    }
    a = d;
  }
  return a;
}

/** A smaller copy by averaging blocks (RGBX bytes in, floats out, `ch` channels kept). */
function shrink(px, w, h, tw, th, ch) {
  const out = new Float32Array(tw * th * ch);
  for (let y = 0; y < th; y++) {
    const y0 = Math.floor((y * h) / th);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / th));
    for (let x = 0; x < tw; x++) {
      const x0 = Math.floor((x * w) / tw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / tw));
      const n = (y1 - y0) * (x1 - x0);
      for (let c = 0; c < ch; c++) {
        let sum = 0;
        for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) sum += px[(j * w + i) * 4 + c];
        out[(y * tw + x) * ch + c] = sum / n;
      }
    }
  }
  return out;
}

function sampleGray(g, w, h, x, y) {
  const fx = clamp(x, 0, w - 1.001);
  const fy = clamp(y, 0, h - 1.001);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const dx = fx - x0;
  const dy = fy - y0;
  const i = y0 * w + x0;
  return (g[i] * (1 - dx) + g[i + 1] * dx) * (1 - dy) + (g[i + w] * (1 - dx) + g[i + w + 1] * dx) * dy;
}

// ---- the opening in plate A ----

/** Grows or shrinks a yes/no picture by `r` points. */
function dilate(m, w, h, r, value) {
  let a = m;
  for (let k = 0; k < r; k++) {
    const b = Uint8Array.from(a);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (a[i] === value) continue;
        if ((x > 0 && a[i - 1] === value) || (x < w - 1 && a[i + 1] === value) || (y > 0 && a[i - w] === value) || (y < h - 1 && a[i + w] === value)) b[i] = value;
      }
    a = b;
  }
  return a;
}

/** Everything the outside cannot reach belongs to the region (a post seen through the pane, a glint in the pupil). */
function fillHoles(m, w, h) {
  const out = new Uint8Array(w * h);
  const stack = [];
  const push = (i) => {
    if (!m[i] && !out[i]) {
      out[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < (h - 1) * w) push(i + w);
  }
  const r = new Uint8Array(w * h);
  for (let i = 0; i < r.length; i++) r[i] = out[i] ? 0 : 1;
  return r;
}

/**
 * The opening as an even patch: the region around the centre of plate A whose edge is the clearest. Works on a small
 * copy (`rgb`, floats, w×h). `dark`: a round patch darker than what surrounds it (a pupil). Returns null when nothing
 * around the centre has a clear edge.
 */
export function findPatch(rgb, w, h, dark = false) {
  const soft = boxBlur(rgb, w, h, 3, 1, 2);
  const big = Math.max(w, h);
  const seedR = Math.max(2, Math.round(big * 0.018));
  const off = Math.round(big * 0.03);
  let best = null;
  for (const [ox, oy] of [[0, 0], [off, 0], [-off, 0], [0, off], [0, -off]]) {
    const sx = Math.round(w / 2) + ox;
    const sy = Math.round(h / 2) + oy;
    const mean = [0, 0, 0];
    let n = 0;
    for (let y = sy - seedR; y <= sy + seedR; y++)
      for (let x = sx - seedR; x <= sx + seedR; x++) {
        if ((x - sx) ** 2 + (y - sy) ** 2 > seedR * seedR) continue;
        for (let c = 0; c < 3; c++) mean[c] += soft[(y * w + x) * 3 + c];
        n++;
      }
    for (let c = 0; c < 3; c++) mean[c] /= n;
    const dist = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const dr = soft[i * 3] - mean[0];
      const dg = soft[i * 3 + 1] - mean[1];
      const db = soft[i * 3 + 2] - mean[2];
      const dy = 0.3 * dr + 0.59 * dg + 0.11 * db;
      dist[i] = Math.sqrt(dy * dy + 0.35 * ((dr - dy) ** 2 + (db - dy) ** 2));
    }
    for (let tau = 8; tau <= 110; tau += 4) {
      const m = new Uint8Array(w * h);
      const stack = [];
      for (let y = sy - seedR; y <= sy + seedR; y++)
        for (let x = sx - seedR; x <= sx + seedR; x++) {
          const i = y * w + x;
          if (dist[i] < tau && !m[i]) {
            m[i] = 1;
            stack.push(i);
          }
        }
      while (stack.length) {
        const i = stack.pop();
        const x = i % w;
        const step = (j) => {
          if (!m[j] && dist[j] < tau) {
            m[j] = 1;
            stack.push(j);
          }
        };
        if (x > 0) step(i - 1);
        if (x < w - 1) step(i + 1);
        if (i >= w) step(i - w);
        if (i < (h - 1) * w) step(i + w);
      }
      const whole = fillHoles(dilate(dilate(m, w, h, 2, 1), w, h, 2, 0), w, h);
      let area = 0;
      let x0 = w, x1 = -1, y0 = h, y1 = -1, rim = 0;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          if (!whole[y * w + x]) continue;
          area++;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (x < 2 || y < 2 || x > w - 3 || y > h - 3) rim++;
        }
      const part = area / (w * h);
      if (part < 0.0025 || part > 0.6 || rim > 4) continue;
      const solid = area / ((x1 - x0 + 1) * (y1 - y0 + 1));
      if (solid < 0.5) continue;
      // a patch that spilled out of its opening has a long, ragged edge (1 = a circle, 0.7 = a tall window)
      let edge = 0;
      for (let i = w; i < w * (h - 1); i++) if (whole[i] && (!whole[i - 1] || !whole[i + 1] || !whole[i - w] || !whole[i + w])) edge++;
      if ((4 * Math.PI * area) / (edge * edge) < 0.42) continue;
      // how much the picture changes on each side of the edge
      const outer = dilate(whole, w, h, 3, 1);
      const inner = dilate(whole, w, h, 3, 0);
      let so = 0, no = 0, si = 0, ni = 0;
      for (let i = 0; i < w * h; i++) {
        if (outer[i] && !whole[i]) { so += dist[i]; no++; }
        else if (whole[i] && !inner[i]) { si += dist[i]; ni++; }
      }
      const contrast = so / Math.max(1, no) - si / Math.max(1, ni);
      if (dark) {
        const shape = (x1 - x0 + 1) / (y1 - y0 + 1);
        if (part > 0.12 || shape < 0.6 || shape > 1.6 || solid > 0.93) continue;
        let lo = 0, li = 0;
        for (let i = 0; i < w * h; i++) {
          const v = 0.3 * soft[i * 3] + 0.59 * soft[i * 3 + 1] + 0.11 * soft[i * 3 + 2];
          if (outer[i] && !whole[i]) lo += v;
          else if (whole[i] && !inner[i]) li += v;
        }
        if (li / Math.max(1, ni) > lo / Math.max(1, no) - 12) continue;
      }
      const score = contrast * Math.min(1, solid / 0.75);
      if (!best || score > best.score) best = { score, contrast, mask: whole, part, solid, tau, box: { x0: x0 / w, y0: y0 / h, x1: (x1 + 1) / w, y1: (y1 + 1) / h } };
    }
  }
  return best && best.contrast >= 20 ? best : null;
}

/**
 * The opening as a frame: the rectangle around the centre whose four sides follow edges of the picture (a doorway, a
 * mirror, a window with a busy view). Of several one inside the other, the outer one: a hole cut short by a beam seen
 * through it would show both plates at once. Null without four clear sides.
 */
export function findFrame(rgb, w, h, atLeast = 0.045) {
  const soft = boxBlur(rgb, w, h, 3, 1, 1);
  const far = (i, j) => {
    const dr = soft[i * 3] - soft[j * 3];
    const dg = soft[i * 3 + 1] - soft[j * 3 + 1];
    const db = soft[i * 3 + 2] - soft[j * 3 + 2];
    return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
  };
  // running counts of edge points: down each column for the upright sides, along each row for the others
  const up = new Float32Array(w * (h + 1));
  const along = new Float32Array((w + 1) * h);
  const point = (d) => smooth(9, 26, d);
  for (let x = 0; x < w; x++)
    for (let y = 0; y < h; y++) {
      const e = x < 2 || x > w - 3 ? 0 : point(far(y * w + x - 2, y * w + x + 1));
      up[(y + 1) * w + x] = up[y * w + x] + e;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const e = y < 2 || y > h - 3 ? 0 : point(far((y - 2) * w + x, (y + 1) * w + x));
      along[y * (w + 1) + x + 1] = along[y * (w + 1) + x] + e;
    }
  // in a picture full of texture (a stone wall) any line crosses edges: a side counts for what it has over that
  const clear = (part, usual) => clamp((part - usual) / (1 - usual), 0, 1);
  let usualUp = 0;
  let usualAlong = 0;
  for (let x = 0; x < w; x++) usualUp += up[h * w + x] / (w * h);
  for (let y = 0; y < h; y++) usualAlong += along[y * (w + 1) + w] / (w * h);
  const minW = Math.round(w * 0.1);
  const minH = Math.round(h * 0.2);
  const reach = 0.06; // the centre of the frame, this near the centre of the picture
  const list = [];
  let top = 0;
  for (let x0 = 3; x0 < w * 0.46; x0++)
    for (let x1 = Math.max(x0 + minW, Math.round(w * 0.54)); x1 < w - 3; x1++) {
      if (Math.abs((x0 + x1) / 2 / w - 0.5) > reach) continue;
      const wide = x1 - x0;
      for (let y0 = 3; y0 < h * 0.42; y0 += 1)
        for (let y1 = Math.max(y0 + minH, Math.round(h * 0.55)); y1 < h - 2; y1 += 1) {
          if (Math.abs((y0 + y1) / 2 / h - 0.5) > reach * 2) continue;
          const tall = y1 - y0;
          if (wide * tall < atLeast * w * h) continue;
          const l = clear((up[y1 * w + x0] - up[y0 * w + x0]) / tall, usualUp);
          if (l < 0.5) continue;
          const r = clear((up[y1 * w + x1] - up[y0 * w + x1]) / tall, usualUp);
          if (r < 0.5) continue;
          const t = clear((along[y0 * (w + 1) + x1] - along[y0 * (w + 1) + x0]) / wide, usualAlong);
          if (t < 0.45) continue;
          const b = clear((along[y1 * (w + 1) + x1] - along[y1 * (w + 1) + x0]) / wide, usualAlong);
          if (b < 0.4) continue;
          const score = (l + r + t + b) / 4;
          if (score > top) top = score;
          if (score >= 0.72) list.push({ score, x0, y0, x1, y1, size: wide * tall });
        }
    }
  if (!list.length) return null;
  const good = list.filter((q) => q.score >= top - 0.12).sort((p, q) => q.size - p.size)[0];
  // a doorway often ends on a floor much like the one beyond it: its foot is where the two upright sides end
  const goesOn = (x, y) => clear((up[Math.min(h, y + 6) * w + x] - up[y * w + x]) / 6, usualUp) >= 0.6;
  while (good.y1 < h - 7 && goesOn(good.x0, good.y1) && goesOn(good.x1, good.y1)) good.y1++;
  const mask = new Uint8Array(w * h);
  for (let y = good.y0; y < good.y1; y++) for (let x = good.x0; x < good.x1; x++) mask[y * w + x] = 1;
  return {
    mask,
    score: good.score,
    contrast: Math.round(good.score * 100),
    part: ((good.x1 - good.x0) * (good.y1 - good.y0)) / (w * h),
    box: { x0: good.x0 / w, y0: good.y0 / h, x1: good.x1 / w, y1: good.y1 / h },
  };
}

/** The opening of plate A as its kind of portal looks for it, or null (then a soft oval does its work). */
export function findOpening(rgb, w, h, kind) {
  for (const how of kind.look) {
    const got = how === 'frame' ? findFrame(rgb, w, h, kind.atLeast) : findPatch(rgb, w, h, Boolean(kind.dark));
    if (!got) continue;
    // the camera heads for the middle of the opening: an odd shape with no hole there is of no use
    const mx = Math.floor(((got.box.x0 + got.box.x1) / 2) * w);
    const my = Math.floor(((got.box.y0 + got.box.y1) / 2) * h);
    if (got.mask[my * w + mx]) return { ...got, how };
  }
  return null;
}

/** Zoom at which the opening covers the whole frame, seen from (cx, cy). `at(x, y)`: how much of the opening is there. */
export function zoomToFill(at, cx, cy) {
  let need = 1;
  const N = 24;
  for (let k = 0; k < 4 * N; k++) {
    const p = (k % N) / N;
    const side = Math.floor(k / N);
    const px = side === 0 ? p : side === 1 ? 1 : side === 2 ? 1 - p : 0;
    const py = side === 0 ? 0 : side === 1 ? p : side === 2 ? 1 : 1 - p;
    let r = 0;
    for (let q = 0.005; q <= 1; q += 0.005) {
      if (at(cx + (px - cx) * q, cy + (py - cy) * q) < 0.5) break;
      r = q;
    }
    need = Math.max(need, 1 / Math.max(0.03, r));
  }
  return clamp(need, 1.6, 26);
}

// ---- the wall of plate A, ready to draw ----

/** Dark lines thinner than `r` points on a brighter pane (the lead of a window): 1 on the line, 0 on the glass. */
function thinDarkLines(gray, w, h, r) {
  const slide = (src, horizontal, pick, r) => {
    const out = new Float32Array(w * h);
    const len = horizontal ? w : h;
    const rows = horizontal ? h : w;
    const at = horizontal ? (row, i) => row * w + i : (row, i) => i * w + row;
    const q = new Int32Array(len);
    for (let row = 0; row < rows; row++) {
      let head = 0;
      let tail = 0;
      for (let i = 0; i < len + r; i++) {
        if (i < len) {
          const v = src[at(row, i)];
          while (tail > head && pick(v, src[at(row, q[tail - 1])])) tail--;
          q[tail++] = i;
        }
        if (i >= r) {
          while (q[head] < i - 2 * r) head++;
          out[at(row, i - r)] = src[at(row, q[head])];
        }
      }
    }
    return out;
  };
  const more = (a, b) => a >= b;
  const less = (a, b) => a <= b;
  const closed = slide(slide(slide(slide(gray, true, more, r), false, more, r), true, less, r), false, less, r);
  // a bar has a really dark core and only its own soft edge around it: drops and most of plate A's own view are not that dark
  const out = new Float32Array(w * h);
  const core = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) {
    out[i] = (closed[i] - gray[i]) / Math.max(24, closed[i]);
    core[i] = out[i] > 0.6 ? 1 : 0;
  }
  const rim = Math.max(1, Math.round(r / 4));
  const near = slide(slide(core, true, more, rim), false, more, rim);
  for (let i = 0; i < out.length; i++) out[i] = near[i] ? smooth(0.1, 0.34, out[i]) : 0;
  return out;
}

/**
 * The bars of a window are spread evenly over it. Ropes, hats or branches of plate A's own view are thick in one place
 * and missing in another: taken for bars, they would float cut out over plate B. Looked at in nine parts of the opening.
 */
export function evenlySpread(lines, hole, w, h, box) {
  const share = [];
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 3; col++) {
      const x0 = Math.floor((box.x0 + ((box.x1 - box.x0) * col) / 3) * w);
      const x1 = Math.floor((box.x0 + ((box.x1 - box.x0) * (col + 1)) / 3) * w);
      const y0 = Math.floor((box.y0 + ((box.y1 - box.y0) * row) / 3) * h);
      const y1 = Math.floor((box.y0 + ((box.y1 - box.y0) * (row + 1)) / 3) * h);
      let bars = 0;
      let open = 0;
      let all = 0;
      for (let y = y0; y < y1; y += 2)
        for (let x = x0; x < x1; x += 2) {
          const i = y * w + x;
          all++;
          open += hole[i];
          bars += hole[i] * lines[i];
        }
      if (open > all / 2) share.push(bars / open); // the corners of an arched window are wall
    }
  return share.length >= 5 && Math.min(...share) >= 0.5 * Math.max(...share);
}

/** A layer as the frames read it: colour already multiplied by how much of the wall is there, and how much is hole. */
function layerFrom(colour, hole, w, h) {
  const data = new Uint8Array(new SharedArrayBuffer(w * h * 4));
  for (let i = 0; i < w * h; i++) {
    const keep = 1 - hole[i];
    data[i * 4] = colour[i * 3] * keep + 0.5;
    data[i * 4 + 1] = colour[i * 3 + 1] * keep + 0.5;
    data[i * 4 + 2] = colour[i * 3 + 2] * keep + 0.5;
    data[i * 4 + 3] = hole[i] * 255 + 0.5;
  }
  return { data, w, h };
}

function blurredLayer(layer, tw, th, radius) {
  const small = shrink(layer.data, layer.w, layer.h, tw, th, 4);
  const b = boxBlur(small, tw, th, 4, radius, 3);
  const data = new Uint8Array(new SharedArrayBuffer(tw * th * 4));
  for (let i = 0; i < data.length; i++) data[i] = b[i] + 0.5;
  return { data, w: tw, h: th };
}

/**
 * Everything the frames need of plate A: the opening, its place, and the wall in four states — sharp, out of focus with
 * its bars, more out of focus without them, and gone.
 */
export function prepareWall(a, w, h, portalType) {
  const kind = kindOf(portalType);
  const sw = w >= h ? 240 : Math.round((240 * w) / h);
  const sh = w >= h ? Math.round((240 * h) / w) : 240;
  const small = shrink(a, w, h, sw, sh, 3);
  const found = findOpening(small, sw, sh, kind);
  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) gray[i] = 0.3 * a[i * 4] + 0.59 * a[i * 4 + 1] + 0.11 * a[i * 4 + 2];
  const hole = new Float32Array(w * h);
  let cx = 0.5;
  let cy = 0.5;
  let box;
  if (found) {
    // the edge a little inside the real one, soft over about a point of the small copy
    const edge = boxBlur(Float32Array.from(found.mask), sw, sh, 1, 1, 2);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) hole[y * w + x] = smooth(0.42, 0.86, sampleGray(edge, sw, sh, ((x + 0.5) * sw) / w - 0.5, ((y + 0.5) * sh) / h - 0.5));
    box = found.box;
    cx = (box.x0 + box.x1) / 2;
    cy = (box.y0 + box.y1) / 2;
  } else {
    // sizes are parts of the frame's short side, so the oval is the same shape in 16:9 and 9:16
    const rx = (kind.oval[0] * Math.min(w, h)) / w;
    const ry = (kind.oval[1] * Math.min(w, h)) / h;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(((x + 0.5) / w - cx) / rx, ((y + 0.5) / h - cy) / ry);
        hole[y * w + x] = 1 - smooth(0.62, 1.12, d);
      }
    box = { x0: cx - rx * 1.1, x1: cx + rx * 1.1, y0: cy - ry * 1.1, y1: cy + ry * 1.1 };
  }
  const zFill = zoomToFill((x, y) => sampleGray(hole, w, h, x * w - 0.5, y * h - 0.5), cx, cy);
  const colour = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) colour[i * 3 + c] = a[i * 4 + c];
  const open = hole;
  let pane = hole;
  let glass = [0, 0, 0];
  if (found) {
    let n = 0;
    for (let i = 0; i < w * h; i += 7)
      if (hole[i] > 0.9) {
        for (let c = 0; c < 3; c++) glass[c] += colour[i * 3 + c];
        n++;
      }
    glass = glass.map((v) => v / Math.max(1, n));
  }
  if (found?.how === 'area' && kind.bars) {
    const lines = thinDarkLines(gray, w, h, Math.max(3, Math.round(Math.max(w, h) * 0.0042)));
    if (evenlySpread(lines, hole, w, h, box)) {
      pane = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) pane[i] = hole[i] * (1 - lines[i]);
    }
  }
  const tw = Math.round(w / 3);
  const th = Math.round(h / 3);
  const sharp = layerFrom(colour, pane, w, h);
  const solid = layerFrom(colour, open, w, h);
  return {
    found: found ? found.how : '',
    contrast: found ? Math.round(found.contrast) : 0,
    cx,
    cy,
    box,
    zFill,
    glass,
    seen: found ? kind.seen : [Math.max(0.1, kind.seen[0]), 0.5],
    haze: found ? kind.haze : 0,
    ripple: found ? kind.ripple : 0,
    layers: [sharp, blurredLayer(sharp, tw, th, 1), blurredLayer(solid, tw, th, 3)],
  };
}

/** A smooth, uneven field (old glass is never flat): two values per point, between -1 and 1. Always the same one. */
function unevenGlass(gw, gh) {
  const field = new Float32Array(new SharedArrayBuffer(gw * gh * 2 * 4));
  let seed = 12241;
  const raw = new Float32Array(gw * gh * 2);
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 16807) % 2147483647;
    raw[i] = (seed / 2147483647) * 2 - 1;
  }
  const b = boxBlur(raw, gw, gh, 2, 1, 2);
  let top = 0;
  for (const v of b) top = Math.max(top, Math.abs(v));
  for (let i = 0; i < b.length; i++) field[i] = b[i] / top;
  return field;
}

// ---- one frame ----

/** Which two states of the wall are mixed at a zoom, and how much of the second one. 3 = the wall is gone. */
export function wallStateAt(z, zFill) {
  const l = Math.log(z);
  const f = Math.log(zFill);
  const steps = [f * 0.22, f * 0.58, f * 0.62, f * 0.92, f * 0.86, f * 1.14];
  if (l < steps[1]) return { i: 0, mix: smooth(steps[0], steps[1], l) };
  if (l < steps[3]) return { i: 1, mix: smooth(steps[2], steps[3], l) };
  return { i: 2, mix: smooth(steps[3], steps[5], l) };
}

function axis(n, size, centre, zoom) {
  // where each output point falls in a picture `size` wide, for a camera that looks at `centre` (parts of the frame)
  const i0 = new Int32Array(n);
  const f = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    const at = (centre + ((p + 0.5) / n - centre) / zoom) * size - 0.5;
    const x = clamp(at, 0, size - 1.001);
    i0[p] = Math.floor(x);
    f[p] = x - i0[p];
  }
  return { i0, f };
}

/** One line of a picture at a height: the two nearest lines mixed, only between the points the output needs. */
function lineOf(pic, ay, y, ax, W, buf) {
  const D = pic.data;
  const from = ax.i0[0] * 4;
  const to = (ax.i0[W - 1] + 1) * 4 + 4;
  const p = ay.i0[y] * pic.w * 4;
  const q = p + pic.w * 4;
  const v = ay.f[y];
  for (let i = from; i < to; i++) {
    const c = D[p + i];
    buf[i] = c + (D[q + i] - c) * v;
  }
}

export function drawFrame(out, W, H, t, scene) {
  if (scene.water) return drawWaterFrame(out, W, H, t, scene);
  const { tl, wall, b, field } = scene;
  const cam = cameraAt(tl, t);
  const st = cam.zA >= 900 ? { i: 2, mix: 1 } : wallStateAt(cam.zA, wall.zFill);
  const gone = st.i === 2 && st.mix >= 0.999;
  // the pane: a veil and an uneven glass that end as the camera reaches it
  const near = gone ? 1 : clamp(Math.log(cam.zA) / Math.log(wall.zFill), 0, 1);
  // the eye takes a moment to get used to the light on the other side
  const light = 1 + 0.05 * smooth(0.55, 1, near) * (1 - smooth(0, 0.35, cam.u - 1));
  const axB = axis(W, b.w, tl.cx, cam.zB);
  const ayB = axis(H, b.h, tl.cy, cam.zB);
  const lineB = new Float64Array(b.w * 4 + 8);
  if (gone) {
    let o = 0;
    for (let y = 0; y < H; y++) {
      lineOf(b, ayB, y, axB, W, lineB);
      for (let x = 0; x < W; x++, o += 3) {
        const i = axB.i0[x] * 4;
        const u = axB.f[x];
        const r = (lineB[i] + (lineB[i + 4] - lineB[i]) * u) * light + 0.5;
        const g = (lineB[i + 1] + (lineB[i + 5] - lineB[i + 1]) * u) * light + 0.5;
        const bl = (lineB[i + 2] + (lineB[i + 6] - lineB[i + 2]) * u) * light + 0.5;
        out[o] = r > 255 ? 255 : r;
        out[o + 1] = g > 255 ? 255 : g;
        out[o + 2] = bl > 255 ? 255 : bl;
      }
    }
    return;
  }
  const one = wall.layers[st.i];
  const two = st.mix <= 0.001 || st.i === 2 ? null : wall.layers[st.i + 1];
  const fade = st.i === 2 ? 1 - st.mix : 1; // the last state only fades away
  const m2 = two ? st.mix : 0;
  const m1 = 1 - m2;
  const ax1 = axis(W, one.w, tl.cx, cam.zA);
  const ay1 = axis(H, one.h, tl.cy, cam.zA);
  const ax2 = two && axis(W, two.w, tl.cx, cam.zA);
  const ay2 = two && axis(H, two.h, tl.cy, cam.zA);
  // how much of plate B is already seen in the opening (before that, plate A keeps its own view there)
  const seen = wall.seen[1] <= 0 ? 1 : smooth(wall.seen[0], wall.seen[1], cam.u);
  const plain = seen < 0.999 ? wall.whole : null;
  const axP = plain && axis(W, plain.w, tl.cx, cam.zA);
  const ayP = plain && axis(H, plain.h, tl.cy, cam.zA);
  const veil = wall.haze * (1 - smooth(0.35, 0.95, near));
  const wave = (wall.ripple * W * (1 - smooth(0.45, 1, near))) / 1920;
  const fx = wave > 0.05 ? axis(W, field.w, tl.cx, cam.zA) : null;
  const fy = wave > 0.05 ? axis(H, field.h, tl.cy, cam.zA) : null;
  const F = field.data;
  const fw = field.w * 2;
  const line1 = new Float64Array(one.w * 4 + 8);
  const line2 = two ? new Float64Array(two.w * 4 + 8) : null;
  const lineP = plain ? new Float64Array(plain.w * 4 + 8) : null;
  const B = b.data;
  const bw = b.w * 4;
  const bMaxX = b.w - 1.001;
  const bMaxY = b.h - 1.001;
  const veilR = wall.glass[0] * veil;
  const veilG = wall.glass[1] * veil;
  const veilB = wall.glass[2] * veil;
  const clear = (1 - veil) * light;
  const rest = 1 - seen;
  let o = 0;
  for (let y = 0; y < H; y++) {
    lineOf(one, ay1, y, ax1, W, line1);
    if (two) lineOf(two, ay2, y, ax2, W, line2);
    if (plain) lineOf(plain, ayP, y, axP, W, lineP);
    lineOf(b, ayB, y, axB, W, lineB);
    for (let x = 0; x < W; x++, o += 3) {
      let i = ax1.i0[x] * 4;
      let u = ax1.f[x];
      let r = line1[i] + (line1[i + 4] - line1[i]) * u;
      let g = line1[i + 1] + (line1[i + 5] - line1[i + 1]) * u;
      let bl = line1[i + 2] + (line1[i + 6] - line1[i + 2]) * u;
      let hole = line1[i + 3] + (line1[i + 7] - line1[i + 3]) * u;
      if (two) {
        i = ax2.i0[x] * 4;
        u = ax2.f[x];
        r = r * m1 + (line2[i] + (line2[i + 4] - line2[i]) * u) * m2;
        g = g * m1 + (line2[i + 1] + (line2[i + 5] - line2[i + 1]) * u) * m2;
        bl = bl * m1 + (line2[i + 2] + (line2[i + 6] - line2[i + 2]) * u) * m2;
        hole = hole * m1 + (line2[i + 3] + (line2[i + 7] - line2[i + 3]) * u) * m2;
      }
      hole /= 255;
      if (fade < 1) {
        r *= fade;
        g *= fade;
        bl *= fade;
        hole = 1 - (1 - hole) * fade;
      }
      if (hole > 0.004) {
        let br, bg, bb;
        if (fx) {
          const k = (fy.i0[y] * field.w + fx.i0[x]) * 2;
          const l = k + fw;
          const fu = fx.f[x];
          const fv = fy.f[y];
          const bx = clamp(axB.i0[x] + axB.f[x] + wave * ((F[k] * (1 - fu) + F[k + 2] * fu) * (1 - fv) + (F[l] * (1 - fu) + F[l + 2] * fu) * fv), 0, bMaxX);
          const by = clamp(ayB.i0[y] + ayB.f[y] + wave * ((F[k + 1] * (1 - fu) + F[k + 3] * fu) * (1 - fv) + (F[l + 1] * (1 - fu) + F[l + 3] * fu) * fv), 0, bMaxY);
          const x0 = bx | 0;
          const y0 = by | 0;
          const p = y0 * bw + x0 * 4;
          const q = p + bw;
          const du = bx - x0;
          const dv = by - y0;
          const a00 = (1 - du) * (1 - dv), a10 = du * (1 - dv), a01 = (1 - du) * dv, a11 = du * dv;
          br = B[p] * a00 + B[p + 4] * a10 + B[q] * a01 + B[q + 4] * a11;
          bg = B[p + 1] * a00 + B[p + 5] * a10 + B[q + 1] * a01 + B[q + 5] * a11;
          bb = B[p + 2] * a00 + B[p + 6] * a10 + B[q + 2] * a01 + B[q + 6] * a11;
        } else {
          i = axB.i0[x] * 4;
          u = axB.f[x];
          br = lineB[i] + (lineB[i + 4] - lineB[i]) * u;
          bg = lineB[i + 1] + (lineB[i + 5] - lineB[i + 1]) * u;
          bb = lineB[i + 2] + (lineB[i + 6] - lineB[i + 2]) * u;
        }
        br = br * clear + veilR;
        bg = bg * clear + veilG;
        bb = bb * clear + veilB;
        if (plain) {
          // plate A's own view in the opening, until plate B has taken its place
          i = axP.i0[x] * 4;
          u = axP.f[x];
          br = br * seen + (lineP[i] + (lineP[i + 4] - lineP[i]) * u) * rest;
          bg = bg * seen + (lineP[i + 1] + (lineP[i + 5] - lineP[i + 1]) * u) * rest;
          bb = bb * seen + (lineP[i + 2] + (lineP[i + 6] - lineP[i + 2]) * u) * rest;
        }
        r += br * hole;
        g += bg * hole;
        bl += bb * hole;
      }
      out[o] = r > 254.5 ? 255 : r + 0.5;
      out[o + 1] = g > 254.5 ? 255 : g + 0.5;
      out[o + 2] = bl > 254.5 ? 255 : bl + 0.5;
    }
  }
}

/** Down through the surface: the water line climbs the frame, uneven and with its bright edge, over plate B. */
function drawWaterFrame(out, W, H, t, scene) {
  const { tl, a, b } = scene;
  const u = t / tl.D;
  const enter = 0.36;
  const leave = 0.58;
  const p = clamp((u - enter) / (leave - enter), 0, 1);
  const line = 1.12 - 1.24 * (p * p * (3 - 2 * p)); // height of the water line, from under the frame to over it
  const zA = 1 + 0.42 * Math.pow(clamp(u / leave, 0, 1), 2);
  const zB = 1.03 + 0.17 * clamp((u - enter) / (1 - enter), 0, 1);
  const settle = 1 - smooth(leave - 0.05, 1, u);
  const axA = axis(W, a.w, 0.5, zA);
  const ayA = axis(H, a.h, 0.42, zA);
  const axB = axis(W, b.w, 0.5, zB);
  const ayB = axis(H, b.h, 0.5, zB);
  const px = H / 1080;
  const at = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const q = x / W;
    at[x] = line * H + px * (26 * Math.sin(q * 5.1 + t * 2.3) + 13 * Math.sin(q * 12.7 - t * 3.4) + 5 * Math.sin(q * 31 + t * 5.2));
  }
  let o = 0;
  for (let y = 0; y < H; y++) {
    const sway = settle * 9 * px * Math.sin(y / (H * 0.055) + t * 3.1);
    for (let x = 0; x < W; x++, o += 3) {
      const d = (y - at[x]) / px;
      const under = smooth(-3, 9, d);
      let r = 0, g = 0, bl = 0;
      if (under < 0.999) {
        const D = a.data;
        const i = (ayA.i0[y] * a.w + axA.i0[x]) * 4;
        const j = i + a.w * 4;
        const uu = axA.f[x], v = ayA.f[y];
        const c00 = (1 - uu) * (1 - v), c10 = uu * (1 - v), c01 = (1 - uu) * v, c11 = uu * v;
        r = (D[i] * c00 + D[i + 4] * c10 + D[j] * c01 + D[j + 4] * c11) * (1 - under);
        g = (D[i + 1] * c00 + D[i + 5] * c10 + D[j + 1] * c01 + D[j + 5] * c11) * (1 - under);
        bl = (D[i + 2] * c00 + D[i + 6] * c10 + D[j + 2] * c01 + D[j + 6] * c11) * (1 - under);
      }
      if (under > 0.001) {
        const D = b.data;
        const bx = clamp(axB.i0[x] + axB.f[x] + sway, 0, b.w - 1.001);
        const x0 = bx | 0;
        const i = (ayB.i0[y] * b.w + x0) * 4;
        const j = i + b.w * 4;
        const uu = bx - x0, v = ayB.f[y];
        const c00 = (1 - uu) * (1 - v), c10 = uu * (1 - v), c01 = (1 - uu) * v, c11 = uu * v;
        r += (D[i] * c00 + D[i + 4] * c10 + D[j] * c01 + D[j + 4] * c11) * under;
        g += (D[i + 1] * c00 + D[i + 5] * c10 + D[j + 1] * c01 + D[j + 5] * c11) * under;
        bl += (D[i + 2] * c00 + D[i + 6] * c10 + D[j + 2] * c01 + D[j + 6] * c11) * under;
      }
      if (d > -40 && d < 60) {
        const glint = 46 * Math.exp(-((d - 4) * (d - 4)) / 60) - 26 * Math.exp(-((d - 24) * (d - 24)) / 320);
        r += glint;
        g += glint;
        bl += glint;
      }
      out[o] = r > 254.5 ? 255 : r < 0 ? 0 : r + 0.5;
      out[o + 1] = g > 254.5 ? 255 : g < 0 ? 0 : g + 0.5;
      out[o + 2] = bl > 254.5 ? 255 : bl < 0 ? 0 : bl + 0.5;
    }
  }
}

// ---- the program ----

function readPlate(ffmpeg, file, w, h) {
  const r = spawnSync(
    ffmpeg,
    ['-nostdin', '-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb0', 'pipe:1'],
    { maxBuffer: w * h * 4 + 1024, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (r.status !== 0 || !r.stdout || r.stdout.length !== w * h * 4) {
    throw new Error(`no se pudo leer la placa ${file.split('/').pop()}: ${String(r.stderr || r.error || '').trim().slice(-160)}`);
  }
  const data = new Uint8Array(new SharedArrayBuffer(w * h * 4));
  data.set(r.stdout);
  return { data, w, h };
}

export function buildScene(job) {
  const vertical = job.aspect === '9:16';
  const part = job.draft ? 3 : 1; // a draft is a third as wide and as tall
  const W = (vertical ? 1080 : 1920) / part;
  const H = (vertical ? 1920 : 1080) / part;
  const a = readPlate(job.ffmpeg, job.plateA, W * 1.5, H * 1.5);
  const b = readPlate(job.ffmpeg, job.plateB, W * 1.5, H * 1.5);
  const D = clamp(Number(job.durationSec) || 8, 3, 30);
  if (String(job.portalType || '').trim().toUpperCase() === 'WATER_BREACH') {
    return { W, H, scene: { water: true, tl: { D, tc: D * 0.47 }, a, b }, info: { opening: 'línea de agua', crossAt: Math.round(D * 47) / 100 } };
  }
  const wall = prepareWall(a.data, a.w, a.h, job.portalType);
  wall.whole = a;
  const tl = portalTimeline(D, wall);
  const field = { w: 128, h: 72, data: unevenGlass(128, 72) };
  return {
    W,
    H,
    scene: { tl, wall, b, field },
    info: { opening: wall.found === 'area' ? 'hueco encontrado' : wall.found === 'frame' ? 'marco encontrado' : 'óvalo central', contrast: wall.contrast, box: wall.box, zFill: Math.round(wall.zFill * 10) / 10, crossAt: Math.round(tl.crossAt * 100) / 100 },
  };
}

async function writeClip(job) {
  const t0 = Date.now();
  const askedBy = process.ppid;
  const { W, H, scene, info } = buildScene(job);
  const D = scene.tl.D;
  const fps = job.draft ? FPS / 2 : FPS;
  const frames = Math.round(D * fps);
  const bt709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
  const enc = spawn(
    job.ffmpeg,
    ['-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0', '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map', '0:v', '-map', '1:a:0', '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,unsharp=3:3:0.35:3:3:0.0',
      // on the processor, never the Mac's video engine: that one belongs to an export
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...bt709, '-r', String(fps),
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-t', D.toFixed(3), '-movflags', '+faststart', '-f', 'mp4', job.out],
    { stdio: ['pipe', 'ignore', 'pipe'] }
  );
  // told to stop, or whoever asked for it is gone (the server restarted): its ffmpeg goes first, and no half file stays
  const leave = () => {
    enc.kill('SIGKILL');
    fs.rmSync(job.out, { force: true });
    process.exit(143);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, leave);
  setInterval(() => {
    if (process.ppid !== askedBy) leave();
  }, 2000).unref();
  let said = '';
  enc.stderr.on('data', (c) => (said = (said + c).slice(-600)));
  const closed = new Promise((resolve) => enc.on('close', resolve));
  let broken = null;
  enc.stdin.on('error', (e) => (broken = e));
  enc.on('error', (e) => (broken = e));

  const N = clamp(Number(job.workers) || 4, 1, 8);
  const size = W * H * 3;
  const ready = new Map();
  let wake = null;
  const workers = Array.from({ length: N }, (_, k) => {
    const buf = new SharedArrayBuffer(size);
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { scene, W, H, buf, first: k, step: N, frames, fps } });
    w.on('message', (i) => {
      ready.set(i, { w, buf });
      wake?.();
    });
    w.on('error', (e) => {
      broken = e;
      wake?.();
    });
    return w;
  });
  try {
    for (let i = 0; i < frames; i++) {
      while (!ready.has(i) && !broken) await new Promise((r) => { wake = r; setTimeout(r, 2000); });
      if (broken) throw broken;
      const { w, buf } = ready.get(i);
      ready.delete(i);
      // the buffer is given back only when ffmpeg has taken it
      await new Promise((resolve, reject) => enc.stdin.write(new Uint8Array(buf), (e) => (e ? reject(e) : resolve())));
      w.postMessage('next');
    }
    enc.stdin.end();
    const code = await closed;
    if (code !== 0) throw new Error(`ffmpeg terminó con código ${code}: ${said.trim().slice(-200)}`);
  } catch (e) {
    try {
      enc.kill('SIGKILL');
    } catch {}
    const why = e?.code === 'EPIPE' ? 'ffmpeg se cerró antes de terminar' : e?.message || e;
    throw new Error(said.trim() ? `${why} · ${said.trim().slice(-200)}` : why);
  } finally {
    for (const w of workers) w.terminate();
  }
  return { ok: true, durationSec: D, fps, frames, ...info, tookMs: Date.now() - t0 };
}

/** A few moments of the clip in one picture, to judge it in seconds without making it whole. */
function writeSheet(job) {
  const { W, H, scene, info } = buildScene(job);
  const D = scene.tl.D;
  const times = job.times?.length ? job.times : Array.from({ length: 12 }, (_, i) => (D * i) / 11.001);
  const cols = 3;
  const rows = Math.ceil(times.length / cols);
  const k = 3;
  const cw = W / k;
  const chh = H / k;
  const sheet = new Uint8ClampedArray(cw * cols * chh * rows * 3);
  const frame = new Uint8Array(W * H * 3);
  let ms = 0;
  times.forEach((t, n) => {
    const t0 = Date.now();
    drawFrame(frame, W, H, t, scene);
    ms += Date.now() - t0;
    const ox = (n % cols) * cw;
    const oy = Math.floor(n / cols) * chh;
    for (let y = 0; y < chh; y++)
      for (let x = 0; x < cw; x++)
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) sum += frame[((y * k + j) * W + x * k + i) * 3 + c];
          sheet[((oy + y) * cw * cols + ox + x) * 3 + c] = sum / (k * k);
        }
  });
  const r = spawnSync(job.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${cw * cols}x${chh * rows}`, '-i', 'pipe:0', '-frames:v', '1', '-q:v', '3', job.sheet], { input: Buffer.from(sheet.buffer), maxBuffer: 1 << 20 });
  if (r.status !== 0) throw new Error(`ffmpeg no guardó la hoja: ${String(r.stderr).slice(-200)}`);
  return { ok: true, ...info, msPerFrame: Math.round(ms / times.length), times: times.map((t) => Math.round(t * 100) / 100) };
}

if (!isMainThread && workerData?.scene) {
  const { scene, W, H, buf, first, step, frames, fps } = workerData;
  const out = new Uint8Array(buf);
  let i = first;
  const next = () => {
    if (i >= frames) return;
    drawFrame(out, W, H, i / fps, scene);
    parentPort.postMessage(i);
    i += step;
  };
  parentPort.on('message', next);
  next();
} else if (isMainThread && process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const job = JSON.parse(process.argv[2] || '{}');
    const made = job.sheet ? writeSheet(job) : await writeClip(job);
    console.log(JSON.stringify(made));
    process.exit(0);
  } catch (e) {
    console.error(String(e?.message || e).replace(/\s+/g, ' ').slice(0, 400)); // one line: whoever called reads the last one
    process.exit(1);
  }
}
