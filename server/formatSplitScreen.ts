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
import { computeVerticalSafeZonesPx } from './verticalSafeZones';
import { findForbiddenEditorialWords, suggestBrandSafeReplacement } from '../src/utils/brandSafeWords';
import {
  buildArchivePhotoMotionFilter,
  matchMountedArchiveAgainstHistorian,
  validateVerticalArchiveRequirement,
  type ArchiveMotionPreset,
  type HistorianApprovalRecord,
  type VerticalArchiveDisclosure,
  type VerticalArchiveItem,
} from './verticalArchive';

export interface SplitScreenClip {
  path: string;
  durationSec: number;
  startSec?: number;
  isImage?: boolean;
  /** True when this still is a verified real archive photograph (gentle motion, unaltered photo, on-screen credit). */
  isArchivePhoto?: boolean;
  /** On-screen archive credit text (e.g. "Library of Congress · 1906"). */
  archiveCredit?: string;
  /** Gentle motion preset for unaltered archive photos (default 'zoom_in'). */
  archiveMotion?: ArchiveMotionPreset;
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

export type SubtitleSpeaker = 'VOICE_A' | 'VOICE_B';

export interface SubtitleCue {
  text: string;
  startSec: number;
  endSec: number;
  speaker?: SubtitleSpeaker;
  /** Vertical center ratio of the subtitle pill in `[0.55, 0.88]` (default `0.74` full / `0.81` split). */
  yPct?: number;
  maxCharsPerLine?: number;
  fontFile?: string;
  fontSizePx?: number;
  colorHex?: string;
  bgColorHex?: string;
  bgOpacity?: number;
  borderColorHex?: string;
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
  subtitleCues?: SubtitleCue[];
  minSubtitleCapHPct?: number;
  shutterBlinks?: ShutterBlink[];
  outputPath: string;
  allowShortForTest?: boolean;
  /** Verified real archive images (2 required per vertical video unless Historian disclosure is provided). */
  archiveImages?: VerticalArchiveItem[];
  /** Explicit Historian-confirmed disclosure when fewer than 2 real archive images exist. */
  archiveDisclosure?: VerticalArchiveDisclosure;
  /** When true, enforces 2 verified archive images (or Historian-confirmed disclosure) at preflight. */
  requireArchiveImages?: boolean;
}

export interface SplitScreenExecOptions {
  allowedInputRoots: string[];
  allowedOutputRoots: string[];
  ffmpegBin?: string;
  timeoutMs?: number;
  /** Independent server-side Historian approval record bound to this story (never supplied by the recipe). */
  historianApproval?: HistorianApprovalRecord | null;
  /** Expected story key (docId / experimentId) that `historianApproval.storyKey` must match. */
  storyKey?: string;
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
const DEFAULT_SUBTITLE_FONT_A = '/System/Library/Fonts/Supplemental/Arial Bold.ttf';
const DEFAULT_SUBTITLE_FONT_B = '/System/Library/Fonts/Supplemental/Courier New Bold.ttf';
const SYSTEM_FONT_ROOTS = ['/System/Library/Fonts', '/Library/Fonts'];

/** Converts layout/ratio labels (`FULL_TOP`, `SPLIT_55_45`, `70/30`, `100/0`) to `topRatio` in `[0, 1]`. */
export function layoutToTopRatio(layoutOrRatio?: string | null): number {
  const raw = String(layoutOrRatio ?? '').trim().toUpperCase();
  if (!raw) return 0.55;
  if (raw === 'FULL_TOP' || raw === 'FULL_FINAL' || raw === 'FULL' || raw === '100' || raw === '100/0') return 1.0;
  if (raw === 'SPLIT_55_45' || raw === '55/45') return 0.55;
  if (raw === 'SPLIT_70_30' || raw === '70/30') return 0.7;
  const slash = raw.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a + b > 0) {
      return Math.max(0, Math.min(1, a / (a + b)));
    }
  }
  const splitMatch = raw.match(/^SPLIT_(\d+)_(\d+)$/);
  if (splitMatch) {
    const a = Number(splitMatch[1]);
    const b = Number(splitMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a + b > 0) {
      return Math.max(0, Math.min(1, a / (a + b)));
    }
  }
  return 0.55;
}

/** Wraps subtitle text cleanly on word boundaries into at most `maxLines` lines. */
export function wrapSubtitleText(raw: string, maxCharsPerLine = 22, maxLines = 2): string {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const limit = Math.max(10, Math.min(48, Math.round(maxCharsPerLine)));
  const capLines = Math.max(1, Math.min(4, Math.round(maxLines)));
  const words = cleaned.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length <= limit || lines.length === capLines - 1) {
        cur = w;
      } else {
        let rest = w;
        while (rest.length > limit && lines.length < capLines - 1) {
          lines.push(rest.slice(0, limit));
          rest = rest.slice(limit);
        }
        cur = rest;
      }
    } else if (cur.length + 1 + w.length <= limit) {
      cur = `${cur} ${w}`;
    } else if (lines.length < capLines - 1) {
      lines.push(cur);
      cur = w;
    } else {
      cur = `${cur} ${w}`;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, capLines).join('\n');
}

export interface AlignedWordTimingInput {
  word?: string;
  text?: string;
  start?: number;
  end?: number;
  startSec?: number;
  endSec?: number;
}

function normalizeAlignedWords(raw?: ReadonlyArray<AlignedWordTimingInput>): Array<{ word: string; startSec: number; endSec: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ word: string; startSec: number; endSec: number }> = [];
  for (const w of raw) {
    const word = String(w?.word ?? w?.text ?? '').replace(/\s+/g, ' ').trim();
    const s = Number(w?.startSec ?? w?.start);
    const e = Number(w?.endSec ?? w?.end);
    if (!word || !Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    out.push({ word, startSec: s, endSec: e });
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Derives concise, mobile-legible subtitle cues (5–7 words each) directly from timeline beats.
 * Raydel 12/31 10:22 AM: when real word-level voice timestamps (`beat.words` or `opts.alignedWords`) are provided,
 * uses EXACT real spoken start/end timestamps per chunk instead of character-count interpolation!
 */
export function deriveSubtitleCuesFromBeats(
  beats: Array<{
    beat?: number;
    line?: string;
    startSec?: number;
    endSec?: number;
    speechStart?: number;
    speechEnd?: number;
    voice?: string;
    layout?: string;
    splitRatio?: string;
    words?: AlignedWordTimingInput[];
    wordsTimebase?: 'relative' | 'absolute';
  }>,
  opts: {
    maxWordsPerCue?: number;
    maxCharsPerLine?: number;
    alignedWords?: AlignedWordTimingInput[];
    /** Optional collector receiving the exact absolute-time aligned words actually applied during subtitle derivation. */
    usedAlignedWordsOut?: Array<{ word: string; startSec: number; endSec: number }>;
  } = {}
): SubtitleCue[] {
  const maxWords = Math.max(3, Math.min(10, Math.round(opts.maxWordsPerCue ?? 6)));
  const maxCharsPerLine = opts.maxCharsPerLine ?? 22;
  const globalAligned = normalizeAlignedWords(opts.alignedWords);
  let globalWordCursor = 0;
  const cues: SubtitleCue[] = [];
  for (const b of beats || []) {
    const line = String(b?.line ?? '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const t0 = Number(b.speechStart ?? b.startSec);
    const t1 = Number(b.speechEnd ?? b.endSec);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) continue;
    const speaker: SubtitleSpeaker = String(b.voice || '').toUpperCase() === 'VOICE_B' ? 'VOICE_B' : 'VOICE_A';
    const topRatio = layoutToTopRatio(b.layout || b.splitRatio);
    const yPct = topRatio >= 0.99 ? 0.74 : 0.81;
    const approvedWords = line.split(' ');

    // Skeptic R1 #2 + R2 #1: prefer real voice-aligned word timestamps ONLY when they cover the approved line completely
    // (same word count AND >= 75% normalized word agreement), consume globalAligned monotonically so a word is NEVER
    // duplicated across consecutive beats, and ALWAYS preserve the approved `beat.line` text!
    const normWord = (w: string) =>
      String(w || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '');
    const wordsMatchApproved = (cand: Array<{ word: string; startSec: number; endSec: number }>): boolean => {
      if (cand.length !== approvedWords.length || cand.length === 0) return false;
      let hits = 0;
      for (let k = 0; k < cand.length; k += 1) {
        const a = normWord(cand[k].word);
        const b = normWord(approvedWords[k]);
        if (a && b && a === b) hits += 1;
      }
      return hits / cand.length >= 0.75;
    };
    const beatSpan = t1 - t0;
    const withinBeatBounds = (cand: Array<{ word: string; startSec: number; endSec: number }>): boolean =>
      cand.length > 0 && cand[0].startSec >= t0 - 0.35 && cand[cand.length - 1].endSec <= t1 + 0.35;

    // Skeptic R3 #2 + R4 #3: support explicit `wordsTimebase` ('relative'|'absolute') and handle leading silence > 1.0 s!
    const rawBeatWords = normalizeAlignedWords(b.words);
    const isRelativeBeatWords =
      rawBeatWords.length > 0 &&
      (b.wordsTimebase === 'relative' ||
        (b.wordsTimebase !== 'absolute' &&
          t0 >= 1.5 &&
          rawBeatWords[0].startSec >= 0 &&
          rawBeatWords[0].startSec < beatSpan &&
          rawBeatWords[0].startSec < t0 - 0.5 &&
          rawBeatWords[rawBeatWords.length - 1].endSec <= beatSpan + 0.5));
    const beatWords = isRelativeBeatWords
      ? rawBeatWords.map((w) => ({
          word: w.word,
          startSec: Number((w.startSec + t0).toFixed(3)),
          endSec: Number((w.endSec + t0).toFixed(3)),
        }))
      : rawBeatWords;

    let aligned: Array<{ word: string; startSec: number; endSec: number }> = [];
    if (wordsMatchApproved(beatWords) && withinBeatBounds(beatWords)) {
      aligned = beatWords;
    } else if (globalAligned.length > 0) {
      const sliced: Array<{ word: string; startSec: number; endSec: number }> = [];
      let nextCursor = globalWordCursor;
      while (nextCursor < globalAligned.length && globalAligned[nextCursor].endSec <= t0 - 0.15) {
        nextCursor += 1;
      }
      const startCursor = nextCursor;
      while (nextCursor < globalAligned.length && globalAligned[nextCursor].startSec < t1 + 0.15 && sliced.length < approvedWords.length) {
        sliced.push(globalAligned[nextCursor]);
        nextCursor += 1;
      }
      if (wordsMatchApproved(sliced) && withinBeatBounds(sliced)) {
        aligned = sliced;
        globalWordCursor = nextCursor;
      } else {
        globalWordCursor = startCursor;
      }
    }

    if (aligned.length === approvedWords.length && approvedWords.length > 0) {
      if (Array.isArray(opts.usedAlignedWordsOut)) {
        for (let k = 0; k < approvedWords.length; k += 1) {
          opts.usedAlignedWordsOut.push({
            word: approvedWords[k],
            startSec: aligned[k].startSec,
            endSec: aligned[k].endSec,
          });
        }
      }
      for (let i = 0; i < approvedWords.length; i += maxWords) {
        const text = approvedWords.slice(i, i + maxWords).join(' ').trim();
        const groupTiming = aligned.slice(i, i + maxWords);
        const startSec = Number(Math.max(0, groupTiming[0].startSec).toFixed(3));
        const endSec = Number(Math.max(startSec + 0.15, groupTiming[groupTiming.length - 1].endSec).toFixed(3));
        if (text && endSec > startSec) {
          cues.push({ text, startSec, endSec, speaker, yPct, maxCharsPerLine });
        }
      }
      continue;
    }

    const words = approvedWords;
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += maxWords) {
      chunks.push(words.slice(i, i + maxWords).join(' '));
    }
    const totalChars = Math.max(1, chunks.reduce((s, c) => s + c.length, 0));
    const totalSpan = t1 - t0;
    let cursor = t0;
    for (let i = 0; i < chunks.length; i += 1) {
      const share = (chunks[i].length / totalChars) * totalSpan;
      const startSec = Number(cursor.toFixed(3));
      const endSec = i === chunks.length - 1 ? Number(t1.toFixed(3)) : Number(Math.min(t1, cursor + Math.max(0.25, share)).toFixed(3));
      cursor = endSec;
      if (endSec > startSec) {
        cues.push({ text: chunks[i], startSec, endSec, speaker, yPct, maxCharsPerLine });
      }
    }
  }
  return cues;
}

function defaultSubtitleFont(speaker: SubtitleSpeaker): string {
  const preferred = speaker === 'VOICE_B' ? DEFAULT_SUBTITLE_FONT_B : DEFAULT_SUBTITLE_FONT_A;
  if (fs.existsSync(preferred)) return preferred;
  const repoFont = path.resolve(process.cwd(), 'src/assets/fonts/LeagueGothic.ttf');
  if (fs.existsSync(repoFont)) return repoFont;
  return preferred;
}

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
  subtitleCues: Array<{
    wrappedText: string;
    lineCount: number;
    startSec: number;
    endSec: number;
    speaker: SubtitleSpeaker;
    yPct: number;
    fontFile: string;
    fontSizePx: number;
    colorHex: string;
    bgColorHex: string;
    bgOpacity: number;
    borderColorHex?: string;
  }>;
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
      const isStill = Boolean(c?.isImage || c?.isArchivePhoto);
      const extErr = assertAllowedMediaExtension(
        pRes.path,
        isStill ? ALLOWED_IMAGE_EXTENSIONS : ALLOWED_VIDEO_EXTENSIONS,
        isStill ? 'imagen' : 'video'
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

  const hasArchiveClip =
    topRes.resolved.some((c) => Boolean(c.isArchivePhoto)) || botRes.resolved.some((c) => Boolean(c.isArchivePhoto));
  if (hasArchiveClip || spec.requireArchiveImages) {
    // Skeptic R2 #2: approval NEVER comes from `spec.archiveImages` — it MUST come from the independent server-side
    // `opts.historianApproval` record bound to `opts.storyKey` and verified by realPath + SHA-256.
    const approval = opts.historianApproval;
    if (!approval || approval.approvedBy !== 'historian') {
      return {
        ok: false,
        error: 'Falta el registro independiente de aprobación del Historiador para montar o validar imágenes de archivo.',
      };
    }
    if (opts.storyKey && approval.storyKey !== opts.storyKey) {
      return {
        ok: false,
        error: `El registro del Historiador pertenece a otra historia («${approval.storyKey}» ≠ «${opts.storyKey}»).`,
      };
    }
    const archiveAudit = validateVerticalArchiveRequirement({
      archiveImages: approval.items,
      archiveDisclosure: approval.disclosure,
      enforce: Boolean(spec.requireArchiveImages),
      requireFileVerification: true,
      allowedFileRoots: opts.allowedInputRoots,
      kind: 'format_explorer',
    });
    const blocker = archiveAudit.issues.find((x) => x.stops);
    if (blocker) return { ok: false, error: blocker.text };

    const mountedArchiveShas = new Set<string>();
    for (const [side, list] of [
      ['topClips', topRes.resolved],
      ['bottomClips', botRes.resolved],
    ] as const) {
      for (let i = 0; i < list.length; i += 1) {
        const c = list[i];
        if (!c.isArchivePhoto) continue;
        const matched = matchMountedArchiveAgainstHistorian({
          filePath: c.resolvedPath,
          allowedRoots: opts.allowedInputRoots,
          historianApproval: approval,
          expectedStoryKey: opts.storyKey,
        });
        if (matched.ok === false) {
          return { ok: false, error: `${side}[${i}]: ${matched.error}` };
        }
        // Strictly overwrite credit & motion from the independent Historian-verified record.
        c.archiveCredit = matched.item.credit;
        c.archiveMotion = matched.item.motion || c.archiveMotion;
        mountedArchiveShas.add(matched.sha256);
      }
    }
    if (spec.requireArchiveImages && archiveAudit.validItems.length >= 2 && mountedArchiveShas.size < 2) {
      return {
        ok: false,
        error: `requireArchiveImages exige montar en el video al menos 2 imágenes de archivo reales distintas aprobadas por el Historiador (montadas: ${mountedArchiveShas.size}/2).`,
      };
    }
  }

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

  const subtitleCues: Array<{
    wrappedText: string;
    lineCount: number;
    startSec: number;
    endSec: number;
    speaker: SubtitleSpeaker;
    yPct: number;
    fontFile: string;
    fontSizePx: number;
    colorHex: string;
    bgColorHex: string;
    bgOpacity: number;
    borderColorHex?: string;
  }> = [];
  const rawSubs = spec.subtitleCues || [];
  if (rawSubs.length > 200) {
    return { ok: false, error: `Máximo 200 subtítulos por montaje (recibidos ${rawSubs.length}).` };
  }
  const minSubCapHPct = spec.minSubtitleCapHPct !== undefined ? Number(spec.minSubtitleCapHPct) : 0.026;
  const minSubFontPx = computeMinFontSizeForCapH(height, minSubCapHPct);
  for (let i = 0; i < rawSubs.length; i += 1) {
    const sc = rawSubs[i];
    const rawText = String(sc?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!rawText) return { ok: false, error: `subtitleCues[${i}]: texto vacío.` };
    if (rawText.length > 240) {
      return { ok: false, error: `subtitleCues[${i}]: texto supera 240 caracteres (${rawText.length}).` };
    }
    const startSec = Number(sc.startSec);
    const endSec = Number(sc.endSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec > totalDurationSec + 0.05) {
      return { ok: false, error: `subtitleCues[${i}]: rango [${startSec}, ${endSec}] fuera de [0, ${totalDurationSec}].` };
    }
    const speaker: SubtitleSpeaker = sc.speaker === 'VOICE_B' ? 'VOICE_B' : 'VOICE_A';
    const yPct = sc.yPct !== undefined ? Number(sc.yPct) : 0.78;
    if (!Number.isFinite(yPct) || yPct < 0.55 || yPct > 0.88) {
      return { ok: false, error: `subtitleCues[${i}]: yPct (${String(sc.yPct)}) debe estar en [0.55, 0.88].` };
    }
    const fontSizePx = sc.fontSizePx !== undefined ? Math.round(Number(sc.fontSizePx)) : minSubFontPx;
    if (!Number.isFinite(fontSizePx) || fontSizePx < minSubFontPx) {
      return {
        ok: false,
        error: `subtitleCues[${i}]: fontSizePx (${fontSizePx}) por debajo del mínimo legible ${minSubFontPx} px (capH >= ${(minSubCapHPct * 100).toFixed(1)}% H).`,
      };
    }
    const rawFont = sc.fontFile ? String(sc.fontFile) : defaultSubtitleFont(speaker);
    const fontRes = resolveSafeConfinedPath(rawFont, allowedFontRoots, 'input');
    if (fontRes.ok === false) return { ok: false, error: `subtitleCues[${i}]: ${fontRes.error}` };
    const colorHex = String(sc.colorHex || (speaker === 'VOICE_B' ? '#FADE9E' : '#FCFCFC')).trim();
    const bgColorHex = String(sc.bgColorHex || (speaker === 'VOICE_B' ? '#24170D' : '#0A121C')).trim();
    const borderRaw = sc.borderColorHex !== undefined ? String(sc.borderColorHex).trim() : (speaker === 'VOICE_B' ? '#D6BA8A' : '');
    if (!HEX_COLOR_RE.test(colorHex) || !HEX_COLOR_RE.test(bgColorHex) || (borderRaw && !HEX_COLOR_RE.test(borderRaw))) {
      return { ok: false, error: `subtitleCues[${i}]: color hex inválido.` };
    }
    const bgOpacity = sc.bgOpacity !== undefined ? Math.max(0, Math.min(1, Number(sc.bgOpacity))) : (speaker === 'VOICE_B' ? 0.86 : 0.8);
    const wrappedText = wrapSubtitleText(rawText, sc.maxCharsPerLine ?? (speaker === 'VOICE_B' ? 20 : 22), 2);
    const lineCount = wrappedText.split('\n').length;
    subtitleCues.push({
      wrappedText,
      lineCount,
      startSec,
      endSec,
      speaker,
      yPct,
      fontFile: fontRes.path,
      fontSizePx,
      colorHex,
      bgColorHex,
      bgOpacity,
      ...(borderRaw ? { borderColorHex: borderRaw } : {}),
    });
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
    subtitleCues,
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
    if (clip.isImage || clip.isArchivePhoto) {
      args.push('-loop', '1', '-framerate', String(v.fps), '-t', fmtNum(clip.durationSec), '-i', clip.resolvedPath);
    } else {
      if (clip.startSec && clip.startSec > 0) {
        args.push('-ss', fmtNum(clip.startSec));
      }
      args.push('-t', fmtNum(clip.durationSec), '-i', clip.resolvedPath);
    }
    if (clip.isArchivePhoto) {
      filters.push(
        buildArchivePhotoMotionFilter({
          inputIdx,
          outW: targetW,
          outH: targetH,
          fps: v.fps,
          durSec: clip.durationSec,
          motion: clip.archiveMotion,
          outLabel: label,
        })
      );
    } else {
      filters.push(
        `[${inputIdx}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},fps=${v.fps},setsar=1,trim=duration=${fmtNum(clip.durationSec)},setpts=PTS-STARTPTS,format=yuv420p[${label}]`
      );
    }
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

  // Automatic on-screen archive credit for every verified archive photo clip (via textfile + expansion=none).
  // Skeptic #3: top-pane credits sit in the top half (6.5% H), bottom-pane credits in the bottom half (89.5% H) so they NEVER overlap.
  const archiveCreditCues: Array<{ startSec: number; endSec: number; credit: string; pane: 'top' | 'bottom' }> = [];
  for (const [pane, track] of [
    ['top', v.topClips],
    ['bottom', v.bottomClips],
  ] as const) {
    let cursor = 0;
    for (const c of track) {
      if (c.isArchivePhoto && c.archiveCredit && c.archiveCredit.trim()) {
        const label = /^archivo\s*:/i.test(c.archiveCredit.trim())
          ? c.archiveCredit.trim()
          : `Archivo: ${c.archiveCredit.trim()}`;
        archiveCreditCues.push({ startSec: cursor, endSec: cursor + c.durationSec, credit: label, pane });
      }
      cursor += c.durationSec;
    }
  }
  const safePx = computeVerticalSafeZonesPx(v.width, v.height);
  const creditFontSize = Math.max(22, Math.round(v.height * 0.0155));
  const creditFont = defaultSubtitleFont('VOICE_A');
  const creditX = safePx.safeLeftPx;
  const topCreditY = safePx.safeTopPx;
  const bottomCreditY = Math.max(safePx.safeTopPx + creditFontSize + 16, safePx.safeBottomPx - creditFontSize - 16);
  for (let i = 0; i < archiveCreditCues.length; i += 1) {
    const ac = archiveCreditCues[i];
    const creditFilePath = path.join(textDir, `arch_credit_${ac.pane}_${i}.txt`);
    textFilesToWrite.push({ filePath: creditFilePath, content: ac.credit });
    const enableExpr = `between(t,${fmtNum(ac.startSec)},${fmtNum(ac.endSec)})`;
    const creditY = ac.pane === 'top' ? topCreditY : bottomCreditY;
    const nextLabel = `archc${stepIdx++}`;
    filters.push(
      `[${currentLabel}]drawtext=fontfile='${escFfmpegFilterPath(creditFont)}':textfile='${escFfmpegFilterPath(creditFilePath)}':reload=0:expansion=none:fontsize=${creditFontSize}:fontcolor=#F2F2F2:box=1:boxcolor=#000000@0.58:boxborderw=8:x=${creditX}:y=${creditY}:enable='${enableExpr}'[${nextLabel}]`
    );
    currentLabel = nextLabel;
  }

  // Mobile-legible subtitles (capH >= 2.6% H, rendered via textfile + expansion=none, kept visible on freezes).
  const pillX = Math.round(v.width * 0.05);
  const pillW = Math.round(v.width * 0.9);
  for (let i = 0; i < v.subtitleCues.length; i += 1) {
    const sc = v.subtitleCues[i];
    const subFilePath = path.join(textDir, `sub_${i}.txt`);
    textFilesToWrite.push({ filePath: subFilePath, content: sc.wrappedText });

    const lineGap = 10;
    const pillH = sc.lineCount * sc.fontSizePx + Math.max(0, sc.lineCount - 1) * lineGap + 34;
    const centerY = Math.round(v.height * sc.yPct);
    const pillTop = Math.max(
      Math.round(v.height * 0.5),
      Math.min(v.height - pillH - Math.round(v.height * 0.04), centerY - Math.round(pillH / 2))
    );
    const enableExpr = `between(t,${fmtNum(sc.startSec)},${fmtNum(sc.endSec)})`;

    const bgLabel = `subbg${stepIdx++}`;
    filters.push(
      `[${currentLabel}]drawbox=x=${pillX}:y=${pillTop}:w=${pillW}:h=${pillH}:color=${sc.bgColorHex}@${fmtNum(sc.bgOpacity)}:t=fill:enable='${enableExpr}'[${bgLabel}]`
    );
    currentLabel = bgLabel;

    if (sc.borderColorHex) {
      const bdLabel = `subbd${stepIdx++}`;
      filters.push(
        `[${currentLabel}]drawbox=x=${pillX}:y=${pillTop}:w=${pillW}:h=${pillH}:color=${sc.borderColorHex}@0.95:t=3:enable='${enableExpr}'[${bdLabel}]`
      );
      currentLabel = bdLabel;
    }

    const subLabel = `subtx${stepIdx++}`;
    const totalTextH = sc.lineCount * sc.fontSizePx + Math.max(0, sc.lineCount - 1) * lineGap;
    const textY = pillTop + Math.max(8, Math.round((pillH - totalTextH) / 2));
    filters.push(
      `[${currentLabel}]drawtext=fontfile='${escFfmpegFilterPath(sc.fontFile)}':textfile='${escFfmpegFilterPath(subFilePath)}':reload=0:expansion=none:fontsize=${sc.fontSizePx}:fontcolor=${sc.colorHex}:borderw=4:bordercolor=#000000@0.9:line_spacing=${lineGap}:x=(w-text_w)/2:y=${textY}:enable='${enableExpr}'[${subLabel}]`
    );
    currentLabel = subLabel;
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
