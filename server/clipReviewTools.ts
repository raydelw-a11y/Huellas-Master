import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isPortalClip } from './portalClip';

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
  opts: { skipCutCheck?: boolean; minBytes?: number } = {}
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
    return evaluateLocalPrefilter(scan, clip, opts);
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
 * Bounded concurrency semaphore for Gemini web reviews (default 3 parallel tabs, 0 API).
 * On any rate limit, drops effective concurrency to 1 and holds new acquisitions through a shared cooldown so
 * parallel workers do not stampede Gemini with fresh tabs; restores full concurrency once a review succeeds.
 */
export function createReviewSemaphore(
  maxConcurrent = 3,
  opts: { rateLimitCooldownMs?: number; now?: () => number; sleepMs?: (ms: number) => Promise<void> } = {}
): ReviewSemaphore {
  const cap = Math.max(1, Math.min(4, Math.floor(maxConcurrent)));
  const defaultCooldown = Math.max(0, opts.rateLimitCooldownMs ?? 60_000);
  const now = opts.now ?? (() => Date.now());
  const sleepMs = opts.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let inFlight = 0;
  let effectiveLimit = cap;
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
    while (inFlight < effectiveLimit && waiters.length > 0) {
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
        if (inFlight < effectiveLimit) {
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
