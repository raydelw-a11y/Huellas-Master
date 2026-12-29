import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { isPortalClip } from './portalClip';

export const GRAY_FRAME_WIDTH = 320;
export const GRAY_FRAME_HEIGHT = 180;
export const GRAY_FRAME_FPS = 6;
export const CLOSEUP_SELF_MOTION_THRESHOLD_PX = 1.8;
export const SKY_LOCK_CORR_THRESHOLD = 0.72;
export const SKY_LOCK_TEXTURE_MIN = 0.6;

export interface GrayFrames {
  buf: Buffer;
  n: number;
  fps: number;
}

export type ReadGrayFramesFn = (ffmpeg: string, file: string, fps?: number) => Promise<GrayFrames>;

export interface SkyLockMetrics {
  skyTexturedRatio: number;
  skyRollRangePx: number;
  objRollRangePx: number;
  skyDyRangePx: number;
  objDyRangePx: number;
  rollCorr: number;
  dyCorr: number;
}

export interface CloseupSelfMotionMetrics {
  maxLocalResidualPx: number;
  maxResidualAtSec: number;
  p90ResidualPx: number;
}

const OBJECT_CLOSEUP_RE =
  /\b(?:extreme\s+close[- ]?up|super\s+close[- ]?up|macro\s+(?:shot|view|close[- ]?up)|close[- ]?up\s+(?:shot|view|insert|of)|insert\s+shot\s+of)\b/i;
const NEGATED_PEOPLE_RE =
  /\b(?:with\s+)?(?:zero|no)\s+(?:live\s+|visible\s+(?:close-up\s+)?)?(?:people|persons|human\s+figures?|humans?|actors?|crew)\b(?:\s+present)?/gi;
const PEOPLE_IN_CLOSEUP_RE =
  /\b(?:person|people|man|men|woman|women|captain|sailor|pirate|soldier|crowd|face|faces|portrait|(?:eye(?!-level\b)|eyes)|hands?|fingers?|actor|crew|speaking|walking|holding|pouring|writing|smiling|looking)\b/i;
const SEA_HORIZON_RE =
  /\b(?:ship|ships|sloop|schooner|frigate|galleon|vessel|vessels|boat|boats|brig|barque|caravel|hull|mast|sail|sails|ocean|sea|seas|waves?|horizon|offshore|open water|open deck|naval|barco|buque|velero|balandra|gale[oó]n|mar|oc[eé]ano|olas?|horizonte)\b/i;
const INDOOR_ONLY_RE =
  /\b(?:boardroom|office|study|library|bedroom|kitchen|tavern|cellar|dungeon|corridor|hallway|courtroom|classroom)\b/i;
const OPEN_DECK_RE = /\b(?:open deck|upper deck|main deck|at sea|open water|offshore|aerial)\b/i;

/** True only for object close-ups/macros without people or hand action (scope validated by Video Auditor for F02). */
export function isObjectCloseupWithoutPeople(clip: any, opts: { skipCutCheck?: boolean } = {}): boolean {
  if (!clip || clip.isStaticBroll || isPortalClip(clip) || opts.skipCutCheck) return false;
  if (clip.hasPeople === true || clip.noPeople === false) return false;
  const text = `${String(clip.imagePrompt || '')} ${String(clip.videoPrompt || '')}`;
  const cleaned = text.replace(NEGATED_PEOPLE_RE, ' ');
  if (clip.isObjectCloseUp === true) return !PEOPLE_IN_CLOSEUP_RE.test(cleaned);
  return OBJECT_CLOSEUP_RE.test(text) && !PEOPLE_IN_CLOSEUP_RE.test(cleaned);
}

/** True only for exterior sea/ship/horizon scenes (scope validated by Video Auditor for F20, excluding indoor rooms). */
export function isSeaHorizonClip(clip: any): boolean {
  if (!clip || clip.isStaticBroll || isPortalClip(clip)) return false;
  const text = `${String(clip.imagePrompt || '')} ${String(clip.videoPrompt || '')}`;
  if (!SEA_HORIZON_RE.test(text)) return false;
  if (INDOOR_ONLY_RE.test(text) && !OPEN_DECK_RE.test(text)) return false;
  return true;
}

/** Reads lightweight 320x180 grayscale frames at 6 fps under background priority (`taskpolicy -b` on macOS). */
export function readGrayFrames(ffmpeg: string, file: string, fps = GRAY_FRAME_FPS): Promise<GrayFrames> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-nostdin', '-v', 'error', '-threads', '2',
      '-i', file, '-an',
      '-vf', `fps=${fps},scale=${GRAY_FRAME_WIDTH}:${GRAY_FRAME_HEIGHT}:flags=area,format=gray`,
      '-f', 'rawvideo', '-',
    ];
    const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const proc = spawn(useTp ? '/usr/sbin/taskpolicy' : ffmpeg, useTp ? ['-b', ffmpeg, ...args] : args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let err = '';
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => (err = (err + String(c)).slice(-300)));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / (GRAY_FRAME_WIDTH * GRAY_FRAME_HEIGHT));
      if (code !== 0 || n < 6) return reject(new Error(`readGrayFrames falló (${n} frames): ${err}`));
      resolve({ buf, n, fps });
    });
  });
}

function bandShift(
  buf: Buffer,
  iA: number,
  iB: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  reachX = 8,
  reachY = 6
) {
  const W = GRAY_FRAME_WIDTH;
  const H = GRAY_FRAME_HEIGHT;
  const oA = iA * W * H;
  const oB = iB * W * H;
  let best = Infinity;
  let worst = 0;
  let bestDx = 0;
  let bestDy = 0;
  for (let dy = -reachY; dy <= reachY; dy++) {
    for (let dx = -reachX; dx <= reachX; dx++) {
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y += 3) {
        const y2 = y + dy;
        if (y2 < 1 || y2 >= H - 1) continue;
        for (let x = x0; x < x1; x += 3) {
          const x2 = x + dx;
          if (x2 < 1 || x2 >= W - 1) continue;
          const gxA = buf[oA + y * W + x + 1] - buf[oA + y * W + x - 1];
          const gyA = buf[oA + (y + 1) * W + x] - buf[oA + (y - 1) * W + x];
          const gxB = buf[oB + y2 * W + x2 + 1] - buf[oB + y2 * W + x2 - 1];
          const gyB = buf[oB + (y2 + 1) * W + x2] - buf[oB + (y2 - 1) * W + x2];
          sum += Math.min(50, Math.abs(gxA - gxB)) + Math.min(50, Math.abs(gyA - gyB));
          cnt++;
        }
      }
      const c = cnt > 0 ? sum / cnt : 999;
      if (c > worst) worst = c;
      if (c < best) {
        best = c;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  const textured = worst > 2 && best < 0.85 * worst;
  return { dx: bestDx, dy: bestDy, textured, contrast: worst > 0 ? 1 - best / worst : 0 };
}

/**
 * Medida local F20 — Cielo/horizonte pegado al barco o sujeto (validada por Video Auditor: 1/1 malo 0.80/0.80, 0/30 buenos).
 * Umbral: rollCorr >= 0.72 && dyCorr >= 0.72 && skyTexturedRatio >= 0.6 (solo en escenas exteriores de barco/mar/horizonte).
 */
export function measureSkyLock(frames: GrayFrames): SkyLockMetrics {
  const { buf, n } = frames;
  const skyRoll: number[] = [];
  const objRoll: number[] = [];
  const skyDy: number[] = [];
  const objDy: number[] = [];
  let skyTexturedCount = 0;

  for (let i = 1; i < n; i++) {
    const sL = bandShift(buf, i - 1, i, 12, 148, 8, 56, 6, 6);
    const sR = bandShift(buf, i - 1, i, 172, 308, 8, 56, 6, 6);
    const oL = bandShift(buf, i - 1, i, 20, 150, 75, 155, 8, 6);
    const oR = bandShift(buf, i - 1, i, 170, 300, 75, 155, 8, 6);

    if (sL.textured || sR.textured) skyTexturedCount++;
    skyRoll.push(sR.dy - sL.dy);
    objRoll.push(oR.dy - oL.dy);
    skyDy.push((sL.dy + sR.dy) / 2);
    objDy.push((oL.dy + oR.dy) / 2);
  }

  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const corr = (a: number[], b: number[]) => {
    const ma = mean(a);
    const mb = mean(b);
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < a.length; i++) {
      const xa = a[i] - ma;
      const xb = b[i] - mb;
      num += xa * xb;
      da += xa * xa;
      db += xb * xb;
    }
    return da > 1e-6 && db > 1e-6 ? num / Math.sqrt(da * db) : 0;
  };
  const cumAbsRange = (arr: number[]) => {
    let cur = 0;
    let mn = 0;
    let mx = 0;
    for (const v of arr) {
      cur += v;
      if (cur < mn) mn = cur;
      if (cur > mx) mx = cur;
    }
    return mx - mn;
  };

  return {
    skyTexturedRatio: Number((skyTexturedCount / Math.max(1, n - 1)).toFixed(2)),
    skyRollRangePx: Number(cumAbsRange(skyRoll).toFixed(2)),
    objRollRangePx: Number(cumAbsRange(objRoll).toFixed(2)),
    skyDyRangePx: Number(cumAbsRange(skyDy).toFixed(2)),
    objDyRangePx: Number(cumAbsRange(objDy).toFixed(2)),
    rollCorr: Number(corr(skyRoll, objRoll).toFixed(2)),
    dyCorr: Number(corr(skyDy, objDy).toFixed(2)),
  };
}

/**
 * Medida local F02 — Movimiento local anómalo en acercamiento a objeto inmóvil sin personas
 * (validada por Video Auditor: malos 6.59/2.48 px vs buenos 0.83/0.98 px; umbral maxLocalResidualPx >= 1.8).
 */
export function measureCloseupSelfMotion(frames: GrayFrames): CloseupSelfMotionMetrics {
  const { buf, n } = frames;
  const W = GRAY_FRAME_WIDTH;
  const H = GRAY_FRAME_HEIGHT;
  const cols = 4;
  const rows = 3;
  const bw = Math.floor((W - 24) / cols);
  const bh = Math.floor((H - 24) / rows);
  let maxResidual = 0;
  let maxResidualAt = 0;
  const stepResiduals: number[] = [];

  for (let i = 1; i < n; i++) {
    const pts: Array<{ cx: number; cy: number; dx: number; dy: number }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x0 = 12 + c * bw;
        const y0 = 12 + r * bh;
        const sh = bandShift(buf, i - 1, i, x0, x0 + bw, y0, y0 + bh, 8, 8);
        if (sh.textured) {
          pts.push({ cx: x0 + bw / 2 - W / 2, cy: y0 + bh / 2 - H / 2, dx: sh.dx, dy: sh.dy });
        }
      }
    }
    if (pts.length < 5) continue;
    const mx = pts.reduce((s, p) => s + p.cx, 0) / pts.length;
    const my = pts.reduce((s, p) => s + p.cy, 0) / pts.length;
    const mdx = pts.reduce((s, p) => s + p.dx, 0) / pts.length;
    const mdy = pts.reduce((s, p) => s + p.dy, 0) / pts.length;
    let num = 0;
    let den = 0;
    for (const p of pts) {
      const rx = p.cx - mx;
      const ry = p.cy - my;
      num += rx * (p.dx - mdx) + ry * (p.dy - mdy);
      den += rx * rx + ry * ry;
    }
    const scale = den > 1 ? num / den : 0;
    const tx = mdx - scale * mx;
    const ty = mdy - scale * my;

    const res = pts.map((p) => {
      const ex = p.dx - (tx + scale * p.cx);
      const ey = p.dy - (ty + scale * p.cy);
      return Math.hypot(ex, ey);
    });
    res.sort((a, b) => a - b);
    const median = res[Math.floor(res.length / 2)] || 0;
    const peak = res[res.length - 1] || 0;
    const excess = Math.max(0, peak - median);
    stepResiduals.push(excess);
    if (excess > maxResidual) {
      maxResidual = excess;
      maxResidualAt = i / frames.fps;
    }
  }

  const p90 = stepResiduals.length
    ? [...stepResiduals].sort((a, b) => a - b)[Math.floor(stepResiduals.length * 0.9)]
    : 0;
  return {
    maxLocalResidualPx: Number(maxResidual.toFixed(2)),
    maxResidualAtSec: Number(maxResidualAt.toFixed(2)),
    p90ResidualPx: Number(p90.toFixed(2)),
  };
}

export type RunFileFn = (
  bin: string,
  args: string[],
  timeoutMs?: number
) => Promise<{ code: number; stderr: string }>;

/** Run ffmpeg in background CPU/IO priority on macOS so clip inspection never slows the UI or Flow. */
export const runBackgroundProcess: RunFileFn = (bin, args, timeoutMs = 45000) =>
  new Promise((resolve) => {
    const cmd = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy') ? '/usr/sbin/taskpolicy' : bin;
    const cmdArgs = cmd === bin ? args : ['-b', bin, ...args];
    execFile(cmd, cmdArgs, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err: any, _out, stderr) =>
      resolve({ code: err ? Number(err.code) || 1 : 0, stderr: String(stderr || '') })
    );
  });

const MULTI_SHOT_RE = /\b(two shots|second shot|hard cut|cuts? to|shot 2|cut to a second shot|split screen|montage)\b/i;
const FLASH_ACTION_RE =
  /\b(explos\w*|blast|flash|lightning|cannon\w*|gunshot\w*|muzzle|fireball|thunder|impact|detonat\w*|disparo\w*|cañ[oó]n\w*|explosi[oó]n\w*|rel[aá]mpago\w*|rayo\w*)\b/i;

/** True when the clip prompt or type legitimately allows mid-clip cuts (two-shot, portal, static B-roll). */
export function clipAllowsCuts(clip: any): boolean {
  if (!clip) return false;
  if (clip.isStaticBroll) return true;
  if (isPortalClip(clip)) return true;
  const text = `${String(clip.videoPrompt || '')} ${String(clip.imagePrompt || '')}`;
  return MULTI_SHOT_RE.test(text);
}

/** True when the prompt describes bright flashes/explosions that can trigger a single scene-score spike without being a camera cut. */
export function clipHasFlashAction(clip: any): boolean {
  if (!clip) return false;
  const text = `${String(clip.videoPrompt || '')} ${String(clip.imagePrompt || '')}`;
  return FLASH_ACTION_RE.test(text);
}

export interface LocalScanInterval {
  start: number;
  end: number;
  duration: number;
}

export interface LocalScanParsed {
  durationSec: number;
  freezes: LocalScanInterval[];
  blacks: LocalScanInterval[];
  cuts: number[];
}

/** Parse Duration, freezedetect, blackdetect and showinfo scene cuts from a single ffmpeg stderr output. */
export function parseLocalScanStderr(stderr: string): LocalScanParsed {
  const s = String(stderr || '');
  const dm = s.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;

  const freezes: LocalScanInterval[] = [];
  let freezeStart: number | null = null;
  const blacks: LocalScanInterval[] = [];
  let blackStart: number | null = null;
  const cuts: number[] = [];

  for (const line of s.split(/\r?\n/)) {
    const fsM = line.match(/freeze_start:\s*(\d+(?:\.\d+)?)/);
    if (fsM) freezeStart = Number(fsM[1]);
    const feM = line.match(/freeze_end:\s*(\d+(?:\.\d+)?)/);
    const fdM = line.match(/freeze_duration:\s*(\d+(?:\.\d+)?)/);
    if (feM) {
      const end = Number(feM[1]);
      const start = freezeStart != null ? freezeStart : fdM ? Math.max(0, end - Number(fdM[1])) : end;
      const duration = fdM ? Number(fdM[1]) : Math.max(0, end - start);
      freezes.push({ start, end, duration });
      freezeStart = null;
    }

    const bsM = line.match(/black_start:\s*(\d+(?:\.\d+)?)/);
    const beM = line.match(/black_end:\s*(\d+(?:\.\d+)?)/);
    const bdM = line.match(/black_duration:\s*(\d+(?:\.\d+)?)/);
    if (bsM && beM) {
      const start = Number(bsM[1]);
      const end = Number(beM[1]);
      blacks.push({ start, end, duration: bdM ? Number(bdM[1]) : Math.max(0, end - start) });
      blackStart = null;
    } else if (bsM) {
      blackStart = Number(bsM[1]);
    } else if (beM && blackStart != null) {
      const end = Number(beM[1]);
      blacks.push({ start: blackStart, end, duration: bdM ? Number(bdM[1]) : Math.max(0, end - blackStart) });
      blackStart = null;
    }

    if (line.includes('showinfo') && line.includes('pts_time:')) {
      const pm = line.match(/pts_time:\s*(\d+(?:\.\d+)?)/);
      if (pm) cuts.push(Number(pm[1]));
    }
  }

  if (freezeStart != null && durationSec > freezeStart) {
    freezes.push({ start: freezeStart, end: durationSec, duration: durationSec - freezeStart });
  }
  if (blackStart != null && durationSec > blackStart) {
    blacks.push({ start: blackStart, end: durationSec, duration: durationSec - blackStart });
  }

  return { durationSec, freezes, blacks, cuts };
}

export interface LocalPrefilterDecision {
  reject: boolean;
  reason: string;
  fix: string;
  notes: string[];
  durationSec: number;
  cuts: number[];
  frozenSec: number;
  blackSec: number;
}

/** Pure decision engine for the local ffmpeg pre-filter (zero credits, <2 s). Fails open on unknown duration. */
export function evaluateLocalPrefilter(
  scan: LocalScanParsed,
  clip: any,
  opts: { skipCutCheck?: boolean } = {}
): LocalPrefilterDecision {
  const dur = Number(scan.durationSec) || 0;
  const interiorCuts = (scan.cuts || []).filter((t) => t > 0.7 && t < dur - 0.7);
  const frozenSec = (scan.freezes || []).reduce((acc, x) => acc + Math.max(0, x.duration), 0);
  const maxFreeze = (scan.freezes || []).reduce((m, x) => Math.max(m, x.duration), 0);
  const blackSec = (scan.blacks || []).reduce((acc, x) => acc + Math.max(0, x.duration), 0);
  const maxBlack = (scan.blacks || []).reduce((m, x) => Math.max(m, x.duration), 0);
  const base: LocalPrefilterDecision = {
    reject: false,
    reason: '',
    fix: '',
    notes: [],
    durationSec: dur,
    cuts: interiorCuts,
    frozenSec: Math.round(frozenSec * 10) / 10,
    blackSec: Math.round(blackSec * 10) / 10,
  };
  if (dur < 1.5) return base;

  // 1. Long black / blank screen
  if (maxBlack >= Math.max(1.2, dur * 0.25) || blackSec >= dur * 0.35) {
    return {
      ...base,
      reject: true,
      reason: `Pre-filtro local: pantalla en negro durante ${base.blackSec.toFixed(1)} s de ${dur.toFixed(1)} s.`,
      fix: 'Eliminate black or blank frames; maintain continuous properly lit footage across the entire clip.',
    };
  }

  // 2. Frozen / near-static clip (never reject static B-roll plates)
  if (!clip?.isStaticBroll && dur >= 3.0) {
    if (maxFreeze >= Math.max(2.8, dur * 0.45) || frozenSec >= dur * 0.65) {
      return {
        ...base,
        reject: true,
        reason: `Pre-filtro local: el video queda congelado casi sin movimiento (${base.frozenSec.toFixed(1)} s de ${dur.toFixed(1)} s).`,
        fix: 'Avoid frozen or static frames; animate continuous natural body motion, environment movement, and smooth camera motion throughout the full clip.',
      };
    }
    if (maxFreeze >= 1.8) {
      base.notes.push(
        `Pre-filtro local detectó un tramo casi inmóvil de ${maxFreeze.toFixed(1)} s: comprueba si las personas o la escena quedaron congeladas.`
      );
    }
  }

  // 3. Unexpected hard camera cut when the prompt asks for a single continuous take
  if (!opts.skipCutCheck && !clipAllowsCuts(clip) && interiorCuts.length > 0) {
    if (clipHasFlashAction(clip) && interiorCuts.length === 1) {
      base.notes.push(
        `Pre-filtro local detectó un cambio brusco en ${interiorCuts[0].toFixed(1)} s: verifica en la hoja 4×4 si es un corte de cámara indebido o un fogonazo/explosión pedido por el prompt.`
      );
    } else {
      const list = interiorCuts.slice(0, 3).map((t) => `${t.toFixed(1)} s`).join(', ');
      return {
        ...base,
        reject: true,
        reason: `Pre-filtro local: corte de cámara inesperado en ${list} (el prompt pide una sola toma continua).`,
        fix: 'Single continuous unbroken take from start to finish with NO camera cuts, NO angle jumps, and NO scene restarts.',
      };
    }
  }

  return base;
}

/** Fast local ffmpeg inspection (<2 s, 0 credits). Fails open when ffmpeg cannot decode synthetic test files. */
export async function inspectClipLocally(
  ffmpeg: string,
  video: string,
  clip: any,
  runFile: RunFileFn = runBackgroundProcess,
  opts: { skipCutCheck?: boolean; minBytes?: number; readGray?: ReadGrayFramesFn } = {}
): Promise<LocalPrefilterDecision> {
  const minBytes = opts.minBytes ?? 4096;
  try {
    if (!video || !fs.existsSync(video)) {
      return {
        reject: true,
        reason: 'Pre-filtro local: no existe el archivo de video en disco.',
        fix: 'Regenerate and save a complete valid 1080p MP4 clip.',
        notes: [],
        durationSec: 0,
        cuts: [],
        frozenSec: 0,
        blackSec: 0,
      };
    }
    const size = fs.statSync(video).size;
    if (size < minBytes) {
      return {
        reject: true,
        reason: `Pre-filtro local: archivo de video vacío o corrupto (${size} bytes).`,
        fix: 'Regenerate a complete valid 1080p MP4 clip.',
        notes: [],
        durationSec: 0,
        cuts: [],
        frozenSec: 0,
        blackSec: 0,
      };
    }
    const vf =
      "fps=8,scale=256:-2,freezedetect=n=-50dB:d=1.8,blackdetect=d=0.4:pix_th=0.10:picture_black_ratio_th=0.98,select='gt(scene,0.38)',showinfo";
    const r = await runFile(ffmpeg, ['-hide_banner', '-nostdin', '-threads', '2', '-i', video, '-vf', vf, '-an', '-f', 'null', '-'], 35000);
    if (r.code !== 0) {
      return { reject: false, reason: '', fix: '', notes: [], durationSec: 0, cuts: [], frozenSec: 0, blackSec: 0 };
    }
    const scan = parseLocalScanStderr(r.stderr);
    const decision = evaluateLocalPrefilter(scan, clip, opts);
    if (decision.reject) return decision;

    // Scoped validated Mac-only local checks (0 credits): F02 object close-up self-motion & F20 sky/horizon lock.
    const checkCloseup = isObjectCloseupWithoutPeople(clip, opts);
    const checkSky = isSeaHorizonClip(clip);
    if (checkCloseup || checkSky) {
      const readGray = opts.readGray ?? (runFile === runBackgroundProcess ? readGrayFrames : null);
      if (readGray) {
        try {
          const frames = await readGray(ffmpeg, video, GRAY_FRAME_FPS);
          if (checkCloseup) {
            const close = measureCloseupSelfMotion(frames);
            if (close.maxLocalResidualPx >= CLOSEUP_SELF_MOTION_THRESHOLD_PX) {
              return {
                ...decision,
                reject: true,
                reason: `Pre-filtro local: en este acercamiento una pieza del objeto se mueve sola (desvío local ${close.maxLocalResidualPx.toFixed(2)} px en ${close.maxResidualAtSec.toFixed(1)} s).`,
                fix: 'Keep the object completely rigid and motionless throughout the shot; allow only smooth camera motion with zero moving triggers, hammers, lids, or floating parts.',
              };
            }
          }
          if (checkSky) {
            const sky = measureSkyLock(frames);
            if (
              sky.rollCorr >= SKY_LOCK_CORR_THRESHOLD &&
              sky.dyCorr >= SKY_LOCK_CORR_THRESHOLD &&
              sky.skyTexturedRatio >= SKY_LOCK_TEXTURE_MIN
            ) {
              return {
                ...decision,
                reject: true,
                reason: `Pre-filtro local: el cielo/horizonte se inclina pegado al barco o sujeto (correlación giro ${sky.rollCorr.toFixed(2)}, vertical ${sky.dyCorr.toFixed(2)}).`,
                fix: 'Keep the sky and horizon level and physically independent of the ship rolling motion; only the hull and sea surface pitch and roll while the distant horizon stays steady.',
              };
            }
          }
        } catch {
          // Fail open cleanly if grayscale frame extraction cannot decode this file.
        }
      }
    }

    return decision;
  } catch {
    return { reject: false, reason: '', fix: '', notes: [], durationSec: 0, cuts: [], frozenSec: 0, blackSec: 0 };
  }
}

/** 16 evenly spaced timestamps (cell centers matching ffmpeg fps=16/dur) from start through end of a clip. */
export function buildContactSheetTimes(durationSec: number, count = 16): number[] {
  const dur = Math.max(0.5, Number(durationSec) || 10);
  const n = Math.max(1, Math.round(count));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = ((i + 0.5) / n) * dur;
    out.push(Math.round(Math.min(dur, Math.max(0, t)) * 10) / 10);
  }
  return out;
}

export interface ContactSheetResult {
  file: string;
  times: number[];
  durationSec: number;
  withTimestamps: boolean;
}

/**
 * Extract a single lightweight 4×4 contact-sheet JPEG (~200–350 KB) covering 16 moments from start to finish.
 * Burns second timestamps into each cell when ffmpeg supports drawtext, and falls back cleanly without drawtext.
 */
export async function buildContactSheet(
  ffmpeg: string,
  video: string,
  outDir: string,
  runFile: RunFileFn = runBackgroundProcess,
  opts: { durationSec?: number; cols?: number; rows?: number; tileWidth?: number; tileHeight?: number } = {}
): Promise<ContactSheetResult | null> {
  const cols = opts.cols ?? 4;
  const rows = opts.rows ?? 4;
  const count = cols * rows;
  const tileW = opts.tileWidth ?? 384;
  const tileH = opts.tileHeight ?? 216;
  try {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    let dur = Number(opts.durationSec) || 0;
    if (dur <= 0) {
      const probe = await runFile(ffmpeg, ['-hide_banner', '-nostdin', '-i', video, '-an', '-f', 'null', '-'], 30000);
      const dm = probe.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      dur = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 10;
    }
    if (dur < 0.4) dur = 10;
    const rate = Math.max(0.2, count / dur);
    const scalePad = `fps=${rate.toFixed(4)},scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:black`;
    const draw = "drawtext=text='%{pts\\:flt}s':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.68:boxborderw=4";
    const tile = `tile=${cols}x${rows}:padding=4:margin=4:color=black`;
    const file = path.join(outDir, 'hoja_contacto_4x4.jpg');
    const valid = () => fs.existsSync(file) && fs.statSync(file).size > 2000;

    // Try with burnt-in timestamp badges first; fall back cleanly if this ffmpeg build lacks libfreetype/drawtext.
    const rDraw = await runFile(
      ffmpeg,
      ['-hide_banner', '-nostdin', '-y', '-threads', '2', '-i', video, '-vf', `${scalePad},${draw},${tile}`, '-frames:v', '1', '-q:v', '4', file],
      45000
    );
    if (rDraw.code === 0 && valid()) {
      return { file, times: buildContactSheetTimes(dur, count), durationSec: dur, withTimestamps: true };
    }
    fs.rmSync(file, { force: true });
    const rPlain = await runFile(
      ffmpeg,
      ['-hide_banner', '-nostdin', '-y', '-threads', '2', '-i', video, '-vf', `${scalePad},${tile}`, '-frames:v', '1', '-q:v', '4', file],
      45000
    );
    if (rPlain.code === 0 && valid()) {
      return { file, times: buildContactSheetTimes(dur, count), durationSec: dur, withTimestamps: false };
    }
    return null;
  } catch {
    return null;
  }
}

/** Combine an actionable ARREGLO: instruction with summary for Flow redo prompts without duplicating text. */
export function redoReasonFrom(review: { summary?: string; fix?: string } | null | undefined, fallback = ''): string {
  const fix = String(review?.fix || '').trim();
  const summary = String(review?.summary || '').trim();
  if (fix && summary) {
    if (summary.toLowerCase().includes(fix.toLowerCase())) return summary.slice(0, 360);
    if (fix.toLowerCase().includes(summary.toLowerCase())) return fix.slice(0, 360);
    return `${fix} (${summary})`.slice(0, 360);
  }
  return (fix || summary || fallback).slice(0, 360);
}

export interface ReviewSemaphore {
  acquire(shouldStop?: () => boolean): Promise<(() => void) | null>;
  noteRateLimit(cooldownMs?: number): void;
  noteSuccess(): void;
  snapshot(): {
    inFlight: number;
    queued: number;
    maxConcurrent: number;
    effectiveLimit: number;
    cooldownUntil: number;
  };
}

/**
 * Bounded concurrency semaphore for Gemini web reviews (5 parallel tabs, 0 API).
 * `capNow`: how many the Mac can have right now (fewer while its memory is short).
 * On any rate limit, drops effective concurrency to 1 and holds new acquisitions through a shared cooldown so
 * parallel workers do not stampede Gemini with fresh tabs; restores full concurrency once a review succeeds.
 */
export function createReviewSemaphore(
  maxConcurrent = 5,
  opts: { capNow?: () => number; rateLimitCooldownMs?: number; now?: () => number; sleepMs?: (ms: number) => Promise<void> } = {}
): ReviewSemaphore {
  const cap = Math.max(1, Math.min(5, Math.floor(maxConcurrent)));
  const defaultCooldown = Math.max(0, opts.rateLimitCooldownMs ?? 60_000);
  const now = opts.now ?? (() => Date.now());
  const sleepMs = opts.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let inFlight = 0;
  let effectiveLimit = cap;
  const limitNow = () => Math.min(effectiveLimit, Math.max(1, Math.floor(opts.capNow?.() ?? cap)));
  let cooldownUntil = 0;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  const waiters: Array<() => void> = [];

  const pump = () => {
    const remaining = cooldownUntil - now();
    if (remaining > 0) {
      if (waiters.length > 0 && !cooldownTimer) {
        cooldownTimer = setTimeout(() => {
          cooldownTimer = null;
          pump();
        }, Math.min(remaining + 5, 1000));
      }
      return;
    }
    while (inFlight < limitNow() && waiters.length > 0) {
      const wake = waiters.shift()!;
      wake();
    }
  };

  return {
    async acquire(shouldStop?: () => boolean): Promise<(() => void) | null> {
      for (;;) {
        if (shouldStop?.()) return null;
        const waitMs = cooldownUntil - now();
        if (waitMs > 0) {
          await sleepMs(Math.min(waitMs, 1000));
          continue;
        }
        if (inFlight < limitNow()) {
          inFlight += 1;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            inFlight = Math.max(0, inFlight - 1);
            pump();
          };
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
    },
    noteRateLimit(cooldownMs?: number) {
      effectiveLimit = 1;
      cooldownUntil = Math.max(cooldownUntil, now() + Math.max(0, cooldownMs ?? defaultCooldown));
      pump();
    },
    noteSuccess() {
      if (effectiveLimit < cap && now() >= cooldownUntil) {
        effectiveLimit = cap;
        pump();
      }
    },
    snapshot() {
      return { inFlight, queued: waiters.length, maxConcurrent: cap, effectiveLimit, cooldownUntil };
    },
  };
}

export interface PreAnimateImagePromptOptions {
  videoPrompt?: string;
  imagePrompt?: string;
  narration?: string;
  hasPrevFrame?: boolean;
}

export interface PreAnimateReviewParsed {
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  luzVela?: 'ok' | 'fail';
}

export interface PreAnimateFingerprintInput {
  imageHash: string;
  videoPrompt?: string;
  imagePrompt?: string;
  narration?: string;
  prevClipHash?: string;
}

/** Composite fingerprint invalidating warnings whenever image, prompts, narration, or previous clip change. */
export function computePreAnimateFingerprint(input: PreAnimateFingerprintInput): string {
  const imageHash = String(input.imageHash || '').trim();
  if (!imageHash) return '';
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify([
        imageHash,
        String(input.videoPrompt || ''),
        String(input.imagePrompt || ''),
        String(input.narration || '').trim(),
        String(input.prevClipHash || ''),
      ])
    )
    .digest('hex');
}

/**
 * Builds the 7-point pre-animation initial-image review prompt (0 video credits, HELIUM MEDIUM),
 * adapted from Video Auditor's validated `paso1-antes.mjs`, without truncating multi-shot prompts.
 */
export function buildPreAnimateImagePrompt(opts: PreAnimateImagePromptOptions): string {
  const desc = ['1 = imagen inicial (antes de animar)'];
  if (opts.hasPrevFrame) desc.push('2 = último fotograma del clip anterior (puede ser otra escena o lugar distinto)');
  const narration = String(opts.narration || '').trim();
  const videoPrompt = String(opts.videoPrompt || '')
    .replace(/@/g, '')
    .trim();
  const imagePrompt = String(opts.imagePrompt || '')
    .replace(/@/g, '')
    .trim();
  const promptText = videoPrompt || imagePrompt;
  const extraImagePrompt = videoPrompt && imagePrompt && imagePrompt !== videoPrompt ? imagePrompt : '';
  return [
    'PASO 1 (ANTES de generar el video, 0 créditos): revisa si esta imagen inicial sirve para animar el prompt de video de abajo sin desperdiciar créditos.',
    `Adjuntos: ${desc.join('; ')}.`,
    ...(narration ? [`Voz del narrador: «${narration}»`] : []),
    `Prompt del video (lo que deberá pasar después): «${promptText}»`,
    ...(extraImagePrompt ? [`Prompt de la imagen inicial (luz/hora esperada): «${extraImagePrompt}»`] : []),
    'Comprueba estos 7 puntos exactos (solo sobre lo visible en la imagen inicial + lo que pide el prompt):',
    '1) TAMAÑO/ESCALA: si hay barcos, cubiertas, barriles, anclas o edificios, estima la MANGA de borda a borda en personas hombro con hombro (~3,6–4 m = 5–6 personas en balandra de 35 pies; si 1–2 personas casi tocan ambas bordas o las barandas cierran en V tras el mástil como bote de 1,8–2,5 m, es ❌), la ESLORA, y barcos/objetos frente a palmeras (~10 m) o chozas.',
    '2) TIPO DE OBJETO VS VOZ: si la voz pide un tipo concreto (p. ej. goleta de 2 mástiles), ¿lo es en la imagen?',
    '3) CLONES Y DETALLES VACÍOS: ¿hay personas/jueces/barcos casi idénticos clonados? ¿Hay libros, cartas, edictos o expedientes oficiales completamente en blanco sin escritura visible? ¿Hay cera ya sellada antes de bajar el cuño?',
    '4) CONTINUIDAD Y ROPA: si hay clip anterior adjunto, comprueba primero si corresponde a la misma escena/continuación directa; puede ser otra escena, época, lugar o personaje distinto, y en ese caso NO compares ni marques fallo aquí. Solo si claramente continúa la misma escena, ¿son las mismas personas con la misma ropa/color de chaqueta? (si cambia claramente dentro de la misma escena, es ❌).',
    '5) ESTADO INICIAL Y POSE: si la voz narra que algo se rompe, cae o abre, ¿empieza intacto/sin hacer en esta foto? (si ya empieza roto, es ❌). ¿Alguien posa mirando fijo a la cámara sin motivo?',
    '6) VIABILIDAD FÍSICA DE LA ACCIÓN: ¿lo que pide hacer cada persona en el video (señalar, apoyar un brazo, sacar papel de una prensa, levantar un único objeto dejando la mesa vacía) se puede hacer físicamente desde esta foto sin atravesar personas ni muros?',
    '7) LUZ (solo aviso, bidireccional): comprueba ambos sentidos — (a) ¿hay vela, farol, lámpara de aceite o antorcha encendida como luz de ambiente para alumbrar (llama visible, brasa o halo cálido) en una escena diurna, soleada o con ventana luminosa de día? (excepción: vela/lámpara apagada o «unlit» = OK; fuego que pertenece a la acción como forja, hoguera, cañonazo, incendio o barco ardiendo = OK; noche explícita — habitación oscura iluminada solo por las llamas declaradas — o interior sin ventanas como calabozo, bodega de barco o sótano = OK), y (b) ¿entra luz de día fuerte por ventana en una escena nocturna con vela encendida?',
    'Termina exactamente con estas líneas (prohibido ✅ si encontraste fallo en 1–6; el punto 7 es solo aviso en LUZ_VELA, aunque puedes mencionarlo en RESUMEN):',
    'LUZ_VELA: OK | FAIL (FAIL solo si falla el punto 7 — llama de luz de ambiente encendida de día o luz de día fuerte en escena nocturna con vela; OK en caso contrario, incluyendo utilería apagada, fuego que pertenece a la acción como forja/hoguera/cañonazo/barco ardiendo, noche coherente e interiores sin ventanas como calabozo/bodega/sótano).',
    'RESUMEN: una frase clara con el fallo principal o por qué sirve para animar.',
    'VEREDICTO: ❌ si hay que arreglar la imagen inicial antes de animar, ⚠️ si hay duda menor, ✅ si está lista para generar video.',
  ].join('\n');
}

/** Parses `RESUMEN:`, `VEREDICTO:`, and optional `LUZ_VELA:` from `buildPreAnimateImagePrompt`, safely defaulting to `warn`. */
export function parsePreAnimateImageReview(rawText: string): PreAnimateReviewParsed {
  const text = String(rawText || '');
  const vM = [...text.matchAll(/VEREDICTO[*_\s]*:[*_\s]*(✅|⚠️|⚠|❌)/gi)].pop();
  const sM = [...text.matchAll(/RESUMEN[*_\s]*:[*_\s]*([^\n]{0,500})/gi)].pop();
  const lM = [...text.matchAll(/LUZ_VELA[*_\s]*:[*_\s]*(OK|FAIL)\b(?!\s*\|)/gi)].pop();
  const verdict: 'ok' | 'warn' | 'bad' = vM
    ? vM[1] === '✅'
      ? 'ok'
      : vM[1] === '❌'
        ? 'bad'
        : 'warn'
    : 'warn';
  const summary = sM ? sM[1].trim() : text.replace(/\s+/g, ' ').trim().slice(0, 220);
  const luzVela: 'ok' | 'fail' | undefined = lM
    ? lM[1].toUpperCase() === 'FAIL'
      ? 'fail'
      : 'ok'
    : undefined;
  return { verdict, summary, ...(luzVela ? { luzVela } : {}) };
}

export interface DaytimeCandleOneFrameReview {
  verdict: 'ok' | 'vela_de_dia' | 'unknown';
  reason: string;
  blocking: false;
}

/**
 * Exact 1-frame daytime candle/lamp/lantern prompt validated 31/31 in HELIUM MEDIUM (`vela-dia-spec.md`, 0 credits).
 * Matches `looksLikeReview` via `VEREDICTO_LUZ:`. Strictly warning-only (`AVISO`).
 */
export function buildDaytimeCandleOneFramePrompt(): string {
  return [
    'COMPROBACIÓN ÚNICA DE LUZ (1 solo fotograma): ¿hay una vela, lámpara o farol ENCENDIDO con ventana o sol DE DÍA visibles?',
    'Regla estricta (mira SOLO esta imagen):',
    '1) ¿Se ve alguna llama ENCENDIDA (vela, lámpara o farol)? (Si están apagadas, NO es fallo.)',
    '2) ¿Se ve A LA VISTA una ventana/puerta/persiana/exterior con luz blanca brillante de pleno día, O franjas directas de sol sobre la mesa/pared?',
    '3) MUY IMPORTANTE: la luz blanca o fría de relleno sobre una mesa oscura SIN ventana ni sol directo a la vista NO basta (eso se corrige en color, responde OK). Tampoco marques anochecer/hora azul ni ventanas negras ni noche con luna/estrellas.',
    '4) Solo marca VELA_DE_DIA si hay llama encendida Y además se ve claramente ventana/puerta/persiana de pleno día o franjas de sol.',
    'Formato EXACTO en la última línea:',
    'VEREDICTO_LUZ: OK | VELA_DE_DIA — razón breve en una frase.',
  ].join('\n');
}

/** Parses `VEREDICTO_LUZ: OK | VELA_DE_DIA — razón` from the 1-frame daytime-candle prompt (`blocking: false`). */
export function parseDaytimeCandleOneFrameReview(rawText: string): DaytimeCandleOneFrameReview {
  const cleaned = String(rawText || '').replace(/\*\*/g, '').replace(/__/g, '').replace(/`/g, '');
  const matches = [...cleaned.matchAll(/VEREDICTO_LUZ\s*:\s*(OK|VELA_DE_DIA)\b(?!\s*\|)(?:\s*[—–\-:]\s*([^\n]{0,300}))?/gi)];
  const last = matches.pop();
  if (!last) {
    return { verdict: 'unknown', reason: cleaned.replace(/\s+/g, ' ').trim().slice(0, 220), blocking: false };
  }
  const tag = last[1].toUpperCase();
  return {
    verdict: tag === 'VELA_DE_DIA' ? 'vela_de_dia' : 'ok',
    reason: String(last[2] || '').trim().slice(0, 260),
    blocking: false,
  };
}

function defaultArm64FfmpegBin(): string {
  const local = path.resolve(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
  for (const c of [local, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      if (fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {}
  }
  return 'ffmpeg';
}

/**
 * Extracts the actual last frame of the previous clip (scaled to 960 px wide) using `-update 1`
 * at background priority (`taskpolicy -b` on macOS). Tries `-sseof -1.5` first, then falls back
 * to decoding without `-sseof` for short/unusual containers. Returns `null` safely on any failure.
 */
export async function extractPrevClipLastFrame(
  prevClipPath: string,
  outJpgPath: string,
  ffmpegBin?: string
): Promise<string | null> {
  try {
    if (!prevClipPath || !outJpgPath || !fs.existsSync(prevClipPath)) return null;
    const bin = ffmpegBin || defaultArm64FfmpegBin();
    const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const tailArgs = [
      '-i',
      prevClipPath,
      '-an',
      '-sn',
      '-dn',
      '-vf',
      'scale=960:-2',
      '-q:v',
      '3',
      '-update',
      '1',
      outJpgPath,
    ];
    const runPass = (seekArgs: string[]): Promise<boolean> => {
      const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-threads', '1', ...seekArgs, ...tailArgs];
      return new Promise((resolve) => {
        try {
          execFile(
            useTp ? '/usr/sbin/taskpolicy' : bin,
            useTp ? ['-b', bin, ...args] : args,
            { timeout: 30_000 },
            (err) => {
              if (err) return resolve(false);
              try {
                const st = fs.statSync(outJpgPath);
                resolve(st.isFile() && st.size > 0);
              } catch {
                resolve(false);
              }
            }
          );
        } catch {
          resolve(false);
        }
      });
    };
    if (await runPass(['-sseof', '-1.5'])) return outJpgPath;
    if (await runPass([])) return outJpgPath;
    return null;
  } catch {
    return null;
  }
}
