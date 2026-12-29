/**
 * Reusable dynamic asymmetric split-screen compositor for Format Explorer (e.g. FE-001 «SPLIT WIRE»).
 *
 * - Vertical 9:16 canvas (`1080×1920` default, supports `1440×2560`, any even 9:16 size).
 * - Moving razor-white divider bar driven by timestamped `dividerKeyframes` (`linear` or `hold`).
 * - Top telemetry band (`6–11 % Y`) & bottom ledger stamps (`83–89 % Y`) with mobile-legible `capH >= 2.2 % H`.
 * - Text is NEVER inlined in the FFmpeg filtergraph: written to private temp files (`textfile=...`).
 * - Zero shell execution (always `execFileText` from `./childPriority` at background nice).
 * - Atomic output write (`<output>.<pid>.<rand>.tmp.mp4` -> `renameSync`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { execFileText } from './childPriority';
import { findForbiddenEditorialWords, suggestBrandSafeReplacement } from '../src/utils/brandSafeWords';

export interface SplitScreenClip {
  path: string;
  durationSec: number;
  startSec?: number;
  isImage?: boolean;
}

export interface DividerKeyframe {
  atSec: number;
  topRatio: number;
  ease?: 'linear' | 'hold';
}

export type SplitScreenTextZone = 'top_telemetry' | 'bottom_stamp';

export interface TextCue {
  text: string;
  startSec: number;
  endSec: number;
  zone: SplitScreenTextZone;
  fontFile?: string;
  fontSizePx?: number;
  colorHex?: string;
  bgColorHex?: string;
  bgOpacity?: number;
}

export interface ShutterBlink {
  atSec: number;
  durationSec?: number;
  colorHex?: string;
}

export interface SplitScreenSpec {
  width?: number;
  height?: number;
  fps?: number;
  totalDurationSec: number;
  topClips: SplitScreenClip[];
  bottomClips: SplitScreenClip[];
  dividerKeyframes: DividerKeyframe[];
  dividerColorHex?: string;
  dividerThicknessPx?: number;
  textCues?: TextCue[];
  minCapHPct?: number;
  shutterBlinks?: ShutterBlink[];
  outputPath: string;
  allowShortForTest?: boolean;
}

export interface SplitScreenExecOptions {
  allowedInputRoots: string[];
  allowedOutputRoots: string[];
  ffmpegBin?: string;
  timeoutMs?: number;
}

export interface SplitScreenPlan {
  args: string[];
  filterComplex: string;
  textFilesToWrite: Array<{ filePath: string; content: string }>;
  width: number;
  height: number;
  fps: number;
  bottomPaneHeight: number;
  dividerThicknessPx: number;
  minFontSizePx: number;
  resolvedOutputPath: string;
}

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const MIN_PRODUCTION_DURATION_SEC = 63;
const CAP_HEIGHT_RATIO = 0.7;

export const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm']);
export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
export const ALLOWED_AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus']);

export function resolveSafeTimeoutMs(raw: unknown, fallbackMs: number, maxMs = 600_000): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.max(1000, Math.min(maxMs, Math.round(n)));
}

export function assertAllowedMediaExtension(filePath: string, allowed: Set<string>, kind: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext || !allowed.has(ext)) {
    return `Formato de ${kind} no permitido ("${ext || 'sin extensión'}"). Solo se admiten medios autónomos (${[...allowed].join(', ')}).`;
  }
  return null;
}

const DEFAULT_TELEMETRY_FONT = '/System/Library/Fonts/Supplemental/Courier New Bold.ttf';
const DEFAULT_STAMP_FONT = '/System/Library/Fonts/Supplemental/Georgia Bold.ttf';
const SYSTEM_FONT_ROOTS = ['/System/Library/Fonts', '/Library/Fonts'];

const roundEven = (n: number): number => {
  const v = Math.max(2, Math.round(n));
  return v % 2 === 0 ? v : v + 1;
};

const fmtNum = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  return Number(n.toFixed(4)).toString();
};

export function resolveSplitScreenFfmpegBin(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  const candidates = [
    String(ffmpegStatic || ''),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg',
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

export function computeMinFontSizeForCapH(canvasH: number, minCapHPct = 0.022): number {
  const safeH = Math.max(100, Number(canvasH) || 1920);
  const safePct = Math.max(0.01, Math.min(0.2, Number(minCapHPct) || 0.022));
  return Math.ceil((safeH * safePct) / CAP_HEIGHT_RATIO);
}

/** Escapes a path for FFmpeg filter option values inside single quotes. */
export function escFfmpegFilterPath(p: string): string {
  return String(p)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\\\''")
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function resolveRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function resolveSafeConfinedPath(
  candidate: unknown,
  allowedRoots: string[],
  kind: 'input' | 'output'
): { ok: true; path: string } | { ok: false; error: string } {
  const raw = String(candidate ?? '').trim();
  if (!raw) return { ok: false, error: `Ruta de ${kind} vacía.` };
  if (raw.includes('\0')) return { ok: false, error: `Ruta de ${kind} contiene byte nulo.` };
  if (raw.startsWith('-') || path.basename(raw).startsWith('-')) {
    return { ok: false, error: `Ruta de ${kind} no puede empezar con '-': ${raw}` };
  }
  const abs = path.resolve(raw);
  const realCandidate = resolveRealAncestor(abs);
  const inside = (allowedRoots || []).some((root) => {
    if (!root) return false;
    try {
      const realRoot = resolveRealAncestor(root);
      const rel = path.relative(realRoot, realCandidate);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  });
  if (!inside) {
    return { ok: false, error: `Ruta de ${kind} fuera de las carpetas permitidas: ${raw}` };
  }
  if (kind === 'input') {
    let st: fs.Stats;
    try {
      st = fs.statSync(realCandidate);
    } catch {
      return { ok: false, error: `Archivo de entrada no encontrado: ${raw}` };
    }
    if (!st.isFile()) {
      return { ok: false, error: `La entrada no es un archivo regular: ${raw}` };
    }
  }
  return { ok: true, path: realCandidate };
}

/**
 * Generates a nested FFmpeg expression computing the divider Y coordinate (in pixels)
 * from timestamped keyframes, clamped to `[0, canvasH]`.
 */
export function buildDividerYExpr(
  keyframes: DividerKeyframe[],
  canvasH: number
): { ok: true; expr: string; minTopRatio: number } | { ok: false; error: string } {
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    return { ok: false, error: 'dividerKeyframes debe tener al menos 1 keyframe.' };
  }
  const H = Math.max(2, Math.round(canvasH));
  let minTopRatio = 1;
  const norm: Array<{ atSec: number; yPx: number; ease: 'linear' | 'hold' }> = [];
  for (let i = 0; i < keyframes.length; i += 1) {
    const kf = keyframes[i];
    const atSec = Number(kf?.atSec);
    const ratio = Number(kf?.topRatio);
    const ease: 'linear' | 'hold' = kf?.ease === 'hold' ? 'hold' : 'linear';
    if (!Number.isFinite(atSec) || atSec < 0) {
      return { ok: false, error: `Keyframe ${i}: atSec inválido (${String(kf?.atSec)}).` };
    }
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      return { ok: false, error: `Keyframe ${i}: topRatio debe estar entre 0 y 1 (recibido ${String(kf?.topRatio)}).` };
    }
    if (i > 0 && atSec <= norm[i - 1].atSec) {
      return { ok: false, error: `dividerKeyframes debe estar ordenado con atSec estrictamente creciente (índice ${i}).` };
    }
    if (ratio < minTopRatio) minTopRatio = ratio;
    norm.push({ atSec, yPx: Math.max(0, Math.min(H, ratio * H)), ease });
  }

  // Last value for t >= last.atSec
  let expr = fmtNum(norm[norm.length - 1].yPx);
  for (let i = norm.length - 2; i >= 0; i -= 1) {
    const a = norm[i];
    const b = norm[i + 1];
    const span = b.atSec - a.atSec;
    const seg =
      a.ease === 'hold' || Math.abs(b.yPx - a.yPx) < 0.01
        ? fmtNum(a.yPx)
        : `(${fmtNum(a.yPx)}+(${fmtNum(b.yPx - a.yPx)})*(t-${fmtNum(a.atSec)})/${fmtNum(span)})`;
    expr = `if(lt(t,${fmtNum(b.atSec)}),${seg},${expr})`;
  }
  if (norm[0].atSec > 0) {
    expr = `if(lt(t,${fmtNum(norm[0].atSec)}),${fmtNum(norm[0].yPx)},${expr})`;
  }
  return { ok: true, expr, minTopRatio };
}

function defaultFontForZone(zone: SplitScreenTextZone): string {
  const preferred = zone === 'top_telemetry' ? DEFAULT_TELEMETRY_FONT : DEFAULT_STAMP_FONT;
  if (fs.existsSync(preferred)) return preferred;
  const repoFont = path.resolve(process.cwd(), 'src/assets/fonts/LeagueGothic.ttf');
  if (fs.existsSync(repoFont)) return repoFont;
  return preferred;
}

export function validateSplitScreenSpec(
  spec: SplitScreenSpec,
  opts: SplitScreenExecOptions
): {
  ok: true;
  width: number;
  height: number;
  fps: number;
  totalDurationSec: number;
  dividerColorHex: string;
  dividerThicknessPx: number;
  minFontSizePx: number;
  dividerExpr: string;
  bottomPaneHeight: number;
  topClips: Array<SplitScreenClip & { resolvedPath: string }>;
  bottomClips: Array<SplitScreenClip & { resolvedPath: string }>;
  textCues: Array<Required<Pick<TextCue, 'text' | 'startSec' | 'endSec' | 'zone' | 'fontFile' | 'fontSizePx' | 'colorHex' | 'bgColorHex' | 'bgOpacity'>>>;
  shutterBlinks: Array<{ startSec: number; endSec: number; colorHex: string }>;
  outputPath: string;
} | { ok: false; error: string } {
  if (!spec || typeof spec !== 'object') return { ok: false, error: 'SplitScreenSpec inválido.' };
  const width = Math.round(Number(spec.width ?? 1080));
  const height = Math.round(Number(spec.height ?? 1920));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 180 || height < 320 || width % 2 !== 0 || height % 2 !== 0) {
    return { ok: false, error: `Dimensiones inválidas (${width}×${height}): deben ser pares y al menos 180×320.` };
  }
  const ratio = width / height;
  if (Math.abs(ratio - 9 / 16) > 0.01) {
    return { ok: false, error: `Se exige formato vertical 9:16 (recibido ${width}×${height}).` };
  }
  const fps = Math.round(Number(spec.fps ?? 30));
  if (!Number.isFinite(fps) || fps < 12 || fps > 60) {
    return { ok: false, error: `fps inválido (${fps}): debe estar entre 12 y 60.` };
  }
  const totalDurationSec = Number(spec.totalDurationSec);
  const minDur = spec.allowShortForTest ? 0.2 : MIN_PRODUCTION_DURATION_SEC;
  if (!Number.isFinite(totalDurationSec) || totalDurationSec < minDur) {
    return {
      ok: false,
      error: `totalDurationSec debe ser >= ${minDur} s (recibido ${String(spec.totalDurationSec)}).`,
    };
  }
  const dividerColorHex = String(spec.dividerColorHex || '#F4F7F9').trim();
  if (!HEX_COLOR_RE.test(dividerColorHex)) {
    return { ok: false, error: `dividerColorHex inválido: ${dividerColorHex}` };
  }
  const dividerThicknessPx = roundEven(
    spec.dividerThicknessPx !== undefined ? Number(spec.dividerThicknessPx) : Math.max(4, Math.round(height * 0.003))
  );
  if (!Number.isFinite(dividerThicknessPx) || dividerThicknessPx < 2 || dividerThicknessPx > Math.round(height * 0.05)) {
    return { ok: false, error: `dividerThicknessPx fuera de rango: ${dividerThicknessPx}` };
  }

  const div = buildDividerYExpr(spec.dividerKeyframes, height);
  if (div.ok === false) return div;

  const minCapHPct = spec.minCapHPct !== undefined ? Number(spec.minCapHPct) : 0.022;
  const minFontSizePx = computeMinFontSizeForCapH(height, minCapHPct);

  const checkClips = (list: SplitScreenClip[], side: string) => {
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false as const, error: `${side} debe contener al menos 1 clip.` };
    }
    const resolved: Array<SplitScreenClip & { resolvedPath: string }> = [];
    for (let i = 0; i < list.length; i += 1) {
      const c = list[i];
      const dur = Number(c?.durationSec);
      const startSec = Number(c?.startSec ?? 0);
      if (!Number.isFinite(dur) || dur <= 0) {
        return { ok: false as const, error: `${side}[${i}]: durationSec inválido.` };
      }
      if (!Number.isFinite(startSec) || startSec < 0) {
        return { ok: false as const, error: `${side}[${i}]: startSec inválido.` };
      }
      const pRes = resolveSafeConfinedPath(c?.path, opts.allowedInputRoots, 'input');
      if (pRes.ok === false) return pRes;
      const extErr = assertAllowedMediaExtension(
        pRes.path,
        c?.isImage ? ALLOWED_IMAGE_EXTENSIONS : ALLOWED_VIDEO_EXTENSIONS,
        c?.isImage ? 'imagen' : 'video'
      );
      if (extErr) return { ok: false as const, error: `${side}[${i}]: ${extErr}` };
      resolved.push({ ...c, durationSec: dur, startSec, resolvedPath: pRes.path });
    }
    return { ok: true as const, resolved };
  };

  const topRes = checkClips(spec.topClips, 'topClips');
  if (topRes.ok === false) return topRes;
  const botRes = checkClips(spec.bottomClips, 'bottomClips');
  if (botRes.ok === false) return botRes;

  const outRes = resolveSafeConfinedPath(spec.outputPath, opts.allowedOutputRoots, 'output');
  if (outRes.ok === false) return outRes;
  const outExtErr = assertAllowedMediaExtension(outRes.path, new Set(['.mp4']), 'salida de video');
  if (outExtErr) return { ok: false, error: outExtErr };

  const allowedFontRoots = [
    ...(opts.allowedInputRoots || []),
    ...SYSTEM_FONT_ROOTS,
    path.resolve(process.cwd(), 'src/assets/fonts'),
  ];

  const textCues: Array<Required<Pick<TextCue, 'text' | 'startSec' | 'endSec' | 'zone' | 'fontFile' | 'fontSizePx' | 'colorHex' | 'bgColorHex' | 'bgOpacity'>>> = [];
  for (let i = 0; i < (spec.textCues || []).length; i += 1) {
    const cue = spec.textCues![i];
    const text = String(cue?.text ?? '').trim();
    if (!text) return { ok: false, error: `textCues[${i}]: texto vacío.` };
    const badWords = findForbiddenEditorialWords(text);
    if (badWords.length > 0) {
      return {
        ok: false,
        error: `textCues[${i}]: usa palabras prohibidas (${badWords.join(', ')}). Propuesta equivalente: «${suggestBrandSafeReplacement(text)}».`,
      };
    }
    const startSec = Number(cue.startSec);
    const endSec = Number(cue.endSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec > totalDurationSec + 0.05) {
      return { ok: false, error: `textCues[${i}]: rango [${startSec}, ${endSec}] fuera de [0, ${totalDurationSec}].` };
    }
    const zone: SplitScreenTextZone = cue.zone === 'bottom_stamp' ? 'bottom_stamp' : 'top_telemetry';
    const fontSizePx = cue.fontSizePx !== undefined ? Math.round(Number(cue.fontSizePx)) : minFontSizePx;
    if (!Number.isFinite(fontSizePx) || fontSizePx < minFontSizePx) {
      return {
        ok: false,
        error: `textCues[${i}]: fontSizePx (${fontSizePx}) por debajo del mínimo legible ${minFontSizePx} px (capH >= ${(minCapHPct * 100).toFixed(1)}% H).`,
      };
    }
    const rawFont = cue.fontFile ? String(cue.fontFile) : defaultFontForZone(zone);
    const fontRes = resolveSafeConfinedPath(rawFont, allowedFontRoots, 'input');
    if (fontRes.ok === false) return { ok: false, error: `textCues[${i}]: ${fontRes.error}` };
    const colorHex = String(cue.colorHex || (zone === 'top_telemetry' ? '#F4F7F9' : '#F4F7F9')).trim();
    const bgColorHex = String(cue.bgColorHex || (zone === 'top_telemetry' ? '#1B2A38' : '#2D2218')).trim();
    if (!HEX_COLOR_RE.test(colorHex) || !HEX_COLOR_RE.test(bgColorHex)) {
      return { ok: false, error: `textCues[${i}]: color hex inválido.` };
    }
    const bgOpacity = cue.bgOpacity !== undefined ? Math.max(0, Math.min(1, Number(cue.bgOpacity))) : 0.78;
    textCues.push({ text, startSec, endSec, zone, fontFile: fontRes.path, fontSizePx, colorHex, bgColorHex, bgOpacity });
  }

  const extraSubtitleCues = (spec as { subtitleCues?: Array<{ text?: unknown }> }).subtitleCues;
  if (Array.isArray(extraSubtitleCues)) {
    for (let i = 0; i < extraSubtitleCues.length; i += 1) {
      const subText = String(extraSubtitleCues[i]?.text ?? '').trim();
      if (!subText) continue;
      const badWords = findForbiddenEditorialWords(subText);
      if (badWords.length > 0) {
        return {
          ok: false,
          error: `subtitleCues[${i}]: usa palabras prohibidas (${badWords.join(', ')}). Propuesta equivalente: «${suggestBrandSafeReplacement(subText)}».`,
        };
      }
    }
  }

  const shutterBlinks: Array<{ startSec: number; endSec: number; colorHex: string }> = [];
  for (let i = 0; i < (spec.shutterBlinks || []).length; i += 1) {
    const b = spec.shutterBlinks![i];
    const atSec = Number(b?.atSec);
    const dur = Number(b?.durationSec ?? 0.06);
    const colorHex = String(b?.colorHex || '#F4F7F9').trim();
    if (!Number.isFinite(atSec) || atSec < 0 || atSec >= totalDurationSec) {
      return { ok: false, error: `shutterBlinks[${i}]: atSec fuera de rango.` };
    }
    if (!Number.isFinite(dur) || dur <= 0 || dur > 0.5) {
      return { ok: false, error: `shutterBlinks[${i}]: durationSec debe estar en (0, 0.5].` };
    }
    if (!HEX_COLOR_RE.test(colorHex)) {
      return { ok: false, error: `shutterBlinks[${i}]: colorHex inválido.` };
    }
    shutterBlinks.push({ startSec: atSec, endSec: Math.min(totalDurationSec, atSec + dur), colorHex });
  }

  const bottomPaneHeight = roundEven(Math.max(2, Math.round(height * Math.max(0.1, 1 - div.minTopRatio))));

  return {
    ok: true,
    width,
    height,
    fps,
    totalDurationSec,
    dividerColorHex,
    dividerThicknessPx,
    minFontSizePx,
    dividerExpr: div.expr,
    bottomPaneHeight,
    topClips: topRes.resolved,
    bottomClips: botRes.resolved,
    textCues,
    shutterBlinks,
    outputPath: outRes.path,
  };
}

export function buildSplitScreenPlan(
  spec: SplitScreenSpec,
  opts: SplitScreenExecOptions,
  textDir: string
): { ok: true; plan: SplitScreenPlan } | { ok: false; error: string } {
  const v = validateSplitScreenSpec(spec, opts);
  if (v.ok === false) return v;

  const args: string[] = [];
  const filters: string[] = [];
  const topLabels: string[] = [];
  const botLabels: string[] = [];
  const textFilesToWrite: Array<{ filePath: string; content: string }> = [];
  let inputIdx = 0;

  const addClipInput = (clip: SplitScreenClip & { resolvedPath: string }, targetW: number, targetH: number, prefix: string, idx: number) => {
    const label = `${prefix}${idx}`;
    args.push('-protocol_whitelist', 'file');
    if (clip.isImage) {
      args.push('-loop', '1', '-t', fmtNum(clip.durationSec), '-i', clip.resolvedPath);
    } else {
      if (clip.startSec && clip.startSec > 0) {
        args.push('-ss', fmtNum(clip.startSec));
      }
      args.push('-t', fmtNum(clip.durationSec), '-i', clip.resolvedPath);
    }
    filters.push(
      `[${inputIdx}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},fps=${v.fps},setsar=1,trim=duration=${fmtNum(clip.durationSec)},setpts=PTS-STARTPTS,format=yuv420p[${label}]`
    );
    inputIdx += 1;
    return `[${label}]`;
  };

  for (let i = 0; i < v.topClips.length; i += 1) {
    topLabels.push(addClipInput(v.topClips[i], v.width, v.height, 'top', i));
  }
  for (let i = 0; i < v.bottomClips.length; i += 1) {
    botLabels.push(addClipInput(v.bottomClips[i], v.width, v.bottomPaneHeight, 'bot', i));
  }

  filters.push(
    topLabels.length === 1
      ? `${topLabels[0]}tpad=stop_mode=clone:stop_duration=${fmtNum(v.totalDurationSec)},trim=duration=${fmtNum(v.totalDurationSec)},setpts=PTS-STARTPTS[topFull]`
      : `${topLabels.join('')}concat=n=${topLabels.length}:v=1:a=0,tpad=stop_mode=clone:stop_duration=${fmtNum(v.totalDurationSec)},trim=duration=${fmtNum(v.totalDurationSec)},setpts=PTS-STARTPTS[topFull]`
  );
  filters.push(
    botLabels.length === 1
      ? `${botLabels[0]}tpad=stop_mode=clone:stop_duration=${fmtNum(v.totalDurationSec)},trim=duration=${fmtNum(v.totalDurationSec)},setpts=PTS-STARTPTS[botPane]`
      : `${botLabels.join('')}concat=n=${botLabels.length}:v=1:a=0,tpad=stop_mode=clone:stop_duration=${fmtNum(v.totalDurationSec)},trim=duration=${fmtNum(v.totalDurationSec)},setpts=PTS-STARTPTS[botPane]`
  );

  // Dynamic asymmetric overlay: bottom pane begins at divider Y expression.
  filters.push(`[topFull][botPane]overlay=x=0:y='${v.dividerExpr}':eof_action=pass[splitBase]`);

  // Razor-white moving divider bar (slides cleanly off bottom when y >= H - 1).
  const halfBar = Math.round(v.dividerThicknessPx / 2);
  filters.push(
    `color=c=${v.dividerColorHex}:s=${v.width}x${v.dividerThicknessPx}:r=${v.fps}:d=${fmtNum(v.totalDurationSec)}[divBar]`
  );
  filters.push(
    `[splitBase][divBar]overlay=x=0:y='(${v.dividerExpr})-${halfBar}':enable='lt(${v.dividerExpr},${v.height - 1})'[withBar]`
  );

  let currentLabel = 'withBar';
  let stepIdx = 0;

  // Telegraph shutter-blinks on date jumps (1–2 frames).
  for (const blink of v.shutterBlinks) {
    const nextLabel = `blink${stepIdx++}`;
    filters.push(
      `[${currentLabel}]drawbox=x=0:y=0:w=iw:h=ih:color=${blink.colorHex}@0.95:t=fill:enable='between(t,${fmtNum(blink.startSec)},${fmtNum(blink.endSec)})'[${nextLabel}]`
    );
    currentLabel = nextLabel;
  }

  // Telemetry bar (6–11% Y) & bottom ledger stamps (83–89% Y) with mobile-legible capH >= 2.2% H.
  for (let i = 0; i < v.textCues.length; i += 1) {
    const cue = v.textCues[i];
    const textFilePath = path.join(textDir, `cue_${i}.txt`);
    textFilesToWrite.push({ filePath: textFilePath, content: cue.text });

    const bandTop = cue.zone === 'top_telemetry' ? Math.round(v.height * 0.06) : Math.round(v.height * 0.83);
    const bandBot = cue.zone === 'top_telemetry' ? Math.round(v.height * 0.11) : Math.round(v.height * 0.89);
    const bandH = Math.max(cue.fontSizePx + 8, bandBot - bandTop);
    const safeBandTop = Math.max(0, Math.min(v.height - bandH, bandTop));
    const enableExpr = `between(t,${fmtNum(cue.startSec)},${fmtNum(cue.endSec)})`;

    const bandLabel = `band${stepIdx++}`;
    filters.push(
      `[${currentLabel}]drawbox=x=0:y=${safeBandTop}:w=iw:h=${bandH}:color=${cue.bgColorHex}@${fmtNum(cue.bgOpacity)}:t=fill:enable='${enableExpr}'[${bandLabel}]`
    );
    currentLabel = bandLabel;

    const textLabel = `txt${stepIdx++}`;
    const textY = safeBandTop + Math.max(0, Math.round((bandH - cue.fontSizePx) / 2));
    filters.push(
      `[${currentLabel}]drawtext=fontfile='${escFfmpegFilterPath(cue.fontFile)}':textfile='${escFfmpegFilterPath(textFilePath)}':reload=0:expansion=none:fontsize=${cue.fontSizePx}:fontcolor=${cue.colorHex}:x=(w-text_w)/2:y=${textY}:enable='${enableExpr}'[${textLabel}]`
    );
    currentLabel = textLabel;
  }

  const filterComplex = filters.join(';');
  args.push(
    '-filter_complex', filterComplex,
    '-map', `[${currentLabel}]`,
    '-an',
    '-t', fmtNum(v.totalDurationSec),
    '-r', String(v.fps),
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart'
  );

  return {
    ok: true,
    plan: {
      args,
      filterComplex,
      textFilesToWrite,
      width: v.width,
      height: v.height,
      fps: v.fps,
      bottomPaneHeight: v.bottomPaneHeight,
      dividerThicknessPx: v.dividerThicknessPx,
      minFontSizePx: v.minFontSizePx,
      resolvedOutputPath: v.outputPath,
    },
  };
}

export async function renderSplitScreen(
  spec: SplitScreenSpec,
  opts: SplitScreenExecOptions
): Promise<{ ok: true; outputPath: string; plan: SplitScreenPlan } | { ok: false; error: string }> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-split-'));
  let tmpOut = '';
  try {
    const built = buildSplitScreenPlan(spec, opts, tempDir);
    if (built.ok === false) return built;
    const plan = built.plan;

    for (const tf of plan.textFilesToWrite) {
      fs.writeFileSync(tf.filePath, tf.content, 'utf8');
    }

    fs.mkdirSync(path.dirname(plan.resolvedOutputPath), { recursive: true });
    tmpOut = `${plan.resolvedOutputPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.mp4`;
    const ffmpegBin = resolveSplitScreenFfmpegBin(opts.ffmpegBin);
    const r = await execFileText(ffmpegBin, ['-hide_banner', '-y', ...plan.args, tmpOut], {
      timeout: resolveSafeTimeoutMs(opts.timeoutMs, 240_000),
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!r.ok) {
      return { ok: false, error: `FFmpeg falló al montar pantalla partida: ${r.stderr.slice(-800)}` };
    }
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
      return { ok: false, error: 'FFmpeg terminó sin generar archivo de salida válido.' };
    }
    fs.renameSync(tmpOut, plan.resolvedOutputPath);
    tmpOut = '';
    return { ok: true, outputPath: plan.resolvedOutputPath, plan };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    if (tmpOut && fs.existsSync(tmpOut)) {
      try { fs.unlinkSync(tmpOut); } catch {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}
