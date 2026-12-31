/**
 * Reusable multi-voice + dual-music + exact dead-stop silence + timestamped SFX mixer
 * for Format Explorer (e.g. FE-001 «SPLIT WIRE»).
 *
 * - Accepts alternating voice segments (pre-rendered audio files OR `text` synthesized via `opts.synthesizeTts`).
 * - Strictly rejects overlapping voice segments (`checkVoiceOverlaps`).
 * - Supports multiple music tracks with exact zero-gain silence windows (`volume=volume=0:enable='between(t,...)'`).
 * - Supports timestamped SFX events (also muted during silence windows unless `muteSfx: false`).
 * - Zero shell execution (`execFileText` from `./childPriority` at background nice) and strict path confinement.
 * - Atomic output write (`<output>.<pid>.<rand>.tmp<ext>` -> `renameSync`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { execFileText } from './childPriority';
import { findForbiddenEditorialWords, suggestBrandSafeReplacement } from '../src/utils/brandSafeWords';
import {
  ALLOWED_AUDIO_EXTENSIONS,
  ALLOWED_VIDEO_EXTENSIONS,
  assertAllowedMediaExtension,
  resolveSafeConfinedPath,
  resolveSafeTimeoutMs,
} from './formatSplitScreen';

import { hasSlogan } from '../src/utils/officialSlogan';

export type VoiceFilterPreset = 'none' | 'radioTelegraph';

export interface LoudnormTarget {
  i?: number;
  tp?: number;
  lra?: number;
}

export interface VoiceSegment {
  id: string;
  voiceId: string;
  startSec: number;
  endSec?: number;
  audioPath?: string;
  text?: string;
  gainDb?: number;
  filterPreset?: VoiceFilterPreset;
}

export interface MusicTrackSpec {
  id: string;
  audioPath: string;
  startSec: number;
  endSec: number;
  sourceOffsetSec?: number;
  gainDb?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

export interface SilenceWindow {
  startSec: number;
  endSec: number;
  muteMusic?: boolean;
  muteSfx?: boolean;
  muteVoice?: boolean;
}

export interface SfxEvent {
  id: string;
  audioPath: string;
  atSec: number;
  maxDurationSec?: number;
  gainDb?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

export interface MultiAudioSpec {
  totalDurationSec: number;
  sampleRate?: number;
  voiceSegments: VoiceSegment[];
  musicTracks?: MusicTrackSpec[];
  silenceWindows?: SilenceWindow[];
  /** Optional explicit slogan intervals where music and SFX must keep playing (never hard-muted). */
  sloganRanges?: Array<{ startSec: number; endSec: number }>;
  sfxEvents?: SfxEvent[];
  masterLimiterLimit?: number;
  loudnormTarget?: LoudnormTarget;
  outputPath: string;
  allowShortForTest?: boolean;
  /** Must be explicitly `true` before `opts.synthesizeTts` is ever invoked (prevents accidental spend). */
  allowTtsSpend?: boolean;
}

export interface MultiAudioExecOptions {
  allowedInputRoots: string[];
  allowedOutputRoots: string[];
  ffmpegBin?: string;
  ffprobeBin?: string;
  synthesizeTts?: (req: { voiceId: string; text: string; outPath: string }) => Promise<void>;
  timeoutMs?: number;
}

export interface ResolvedVoiceSegment {
  id: string;
  voiceId: string;
  startSec: number;
  endSec: number;
  audioPath: string;
  text?: string;
  gainDb: number;
  filterPreset?: VoiceFilterPreset;
}

export interface MultiAudioPlan {
  args: string[];
  filterComplex: string;
  resolvedOutputPath: string;
  totalDurationSec: number;
  sampleRate: number;
}

const MIN_PRODUCTION_DURATION_SEC = 63;

const fmtNum = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  return Number(n.toFixed(4)).toString();
};

export function resolveMultiAudioFfmpegBin(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  for (const c of [String(ffmpegStatic || ''), '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']) {
    if (!c) continue;
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

export function resolveMultiAudioFfprobeBin(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  for (const c of ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe']) {
    if (c === 'ffprobe' || fs.existsSync(c)) return c;
  }
  return 'ffprobe';
}

export function checkVoiceOverlaps(
  segments: Array<{ id: string; voiceId: string; startSec: number; endSec: number }>
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(segments) || segments.length <= 1) return { ok: true };
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.startSec < prev.endSec - 0.005) {
      return {
        ok: false,
        error: `Las voces se solapan entre «${prev.id}» (${prev.startSec.toFixed(2)}–${prev.endSec.toFixed(2)} s) y «${cur.id}» (${cur.startSec.toFixed(2)}–${cur.endSec.toFixed(2)} s).`,
      };
    }
  }
  return { ok: true };
}

export function buildSilenceMuteExpr(windows: SilenceWindow[]): string {
  const valid = (windows || []).filter((w) => Number.isFinite(w.startSec) && Number.isFinite(w.endSec) && w.endSec > w.startSec);
  if (valid.length === 0) return '';
  return valid.map((w) => `between(t,${fmtNum(w.startSec)},${fmtNum(w.endSec)})`).join('+');
}

function outputCodecArgs(filePath: string): { ok: true; args: string[] } | { ok: false; error: string } {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') return { ok: true, args: ['-c:a', 'pcm_s16le'] };
  if (ext === '.m4a' || ext === '.aac') return { ok: true, args: ['-c:a', 'aac', '-b:a', '192k'] };
  if (ext === '.mp3') return { ok: true, args: ['-c:a', 'libmp3lame', '-b:a', '192k'] };
  return { ok: false, error: `Extensión de audio no soportada: "${ext}". Usa .wav, .m4a, .aac o .mp3.` };
}

async function probeAudioDurationSec(audioPath: string, ffprobeBin?: string): Promise<number | null> {
  const r = await execFileText(
    resolveMultiAudioFfprobeBin(ffprobeBin),
    ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', '-i', audioPath],
    { timeout: 20_000 }
  );
  if (!r.ok) return null;
  const val = Number(r.stdout.trim());
  return Number.isFinite(val) && val > 0 ? val : null;
}

function resolveLoudnormTarget(
  target?: LoudnormTarget
): { ok: true; chain: string } | { ok: false; error: string } {
  if (!target || typeof target !== 'object') return { ok: true, chain: '' };
  const lnI = target.i !== undefined ? Number(target.i) : -16;
  const lnTp = target.tp !== undefined ? Number(target.tp) : -1.5;
  const lnLra = target.lra !== undefined ? Number(target.lra) : 11;
  if (!Number.isFinite(lnI) || lnI < -30 || lnI > -8) {
    return { ok: false, error: `loudnormTarget.i fuera de rango [-30, -8]: ${String(target.i)}` };
  }
  if (!Number.isFinite(lnTp) || lnTp < -6 || lnTp > -0.5) {
    return { ok: false, error: `loudnormTarget.tp fuera de rango [-6, -0.5]: ${String(target.tp)}` };
  }
  if (!Number.isFinite(lnLra) || lnLra < 1 || lnLra > 20) {
    return { ok: false, error: `loudnormTarget.lra fuera de rango [1, 20]: ${String(target.lra)}` };
  }
  return { ok: true, chain: `,loudnorm=I=${fmtNum(lnI)}:TP=${fmtNum(lnTp)}:LRA=${fmtNum(lnLra)}` };
}

/**
 * Raydel (12/31 5:52 PM): music and SFX MUST keep playing under the channel slogan, never paused or hard-muted.
 * Carves protected slogan intervals out of any silence windows that mute music or SFX.
 */
export function excludeSloganRangesFromSilenceWindows(
  windows: SilenceWindow[],
  protectedRanges: ReadonlyArray<{ startSec: number; endSec: number }>
): SilenceWindow[] {
  const ex = (Array.isArray(protectedRanges) ? protectedRanges : [])
    .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  if (windows.length === 0 || ex.length === 0) return windows;

  const out: SilenceWindow[] = [];
  for (const w of windows) {
    if ((!w.muteMusic && !w.muteSfx) || !ex.some((r) => r.endSec > w.startSec && r.startSec < w.endSec)) {
      out.push(w);
      continue;
    }
    // Skeptic R1 #1: preserve `muteVoice: true` across the full original window; ONLY carve slogan ranges out of music/SFX!
    if (w.muteVoice) {
      out.push({ startSec: w.startSec, endSec: w.endSec, muteMusic: false, muteSfx: false, muteVoice: true });
    }
    let pieces: Array<{ startSec: number; endSec: number }> = [{ startSec: w.startSec, endSec: w.endSec }];
    for (const r of ex) {
      const next: Array<{ startSec: number; endSec: number }> = [];
      for (const p of pieces) {
        if (r.endSec <= p.startSec || r.startSec >= p.endSec) {
          next.push(p);
        } else {
          if (r.startSec > p.startSec + 0.05) next.push({ startSec: p.startSec, endSec: r.startSec });
          if (r.endSec < p.endSec - 0.05) next.push({ startSec: r.endSec, endSec: p.endSec });
        }
      }
      pieces = next;
    }
    for (const p of pieces) {
      if (p.endSec - p.startSec > 0.05) {
        out.push({
          startSec: Number(p.startSec.toFixed(3)),
          endSec: Number(p.endSec.toFixed(3)),
          muteMusic: Boolean(w.muteMusic),
          muteSfx: Boolean(w.muteSfx),
          muteVoice: false,
        });
      }
    }
  }
  return out;
}

export function buildMultiAudioPlan(
  spec: {
    totalDurationSec: number;
    sampleRate?: number;
    voiceSegments: ResolvedVoiceSegment[];
    musicTracks?: MusicTrackSpec[];
    silenceWindows?: SilenceWindow[];
    sloganRanges?: Array<{ startSec: number; endSec: number }>;
    sfxEvents?: SfxEvent[];
    masterLimiterLimit?: number;
    loudnormTarget?: LoudnormTarget;
    outputPath: string;
    allowShortForTest?: boolean;
  },
  opts: MultiAudioExecOptions
): { ok: true; plan: MultiAudioPlan } | { ok: false; error: string } {
  const totalDurationSec = Number(spec.totalDurationSec);
  const minDur = spec.allowShortForTest ? 0.2 : MIN_PRODUCTION_DURATION_SEC;
  if (!Number.isFinite(totalDurationSec) || totalDurationSec < minDur) {
    return { ok: false, error: `totalDurationSec debe ser >= ${minDur} s (recibido ${String(spec.totalDurationSec)}).` };
  }
  const sampleRate = Math.round(Number(spec.sampleRate ?? 48000));
  if (!Number.isFinite(sampleRate) || sampleRate < 16000 || sampleRate > 96000) {
    return { ok: false, error: `sampleRate inválido: ${sampleRate}` };
  }
  const limiter = spec.masterLimiterLimit !== undefined ? Number(spec.masterLimiterLimit) : 0.95;
  if (!Number.isFinite(limiter) || limiter < 0.1 || limiter > 1) {
    return { ok: false, error: `masterLimiterLimit debe estar en [0.1, 1] (recibido ${String(spec.masterLimiterLimit)}).` };
  }
  const lnPreflight = resolveLoudnormTarget(spec.loudnormTarget);
  if (lnPreflight.ok === false) return lnPreflight;
  const outRes = resolveSafeConfinedPath(spec.outputPath, opts.allowedOutputRoots, 'output');
  if (outRes.ok === false) return outRes;
  const codecRes = outputCodecArgs(outRes.path);
  if (codecRes.ok === false) return codecRes;

  const overlapCheck = checkVoiceOverlaps(spec.voiceSegments || []);
  if (overlapCheck.ok === false) return overlapCheck;

  const rawSilenceWindows: SilenceWindow[] = [];
  for (let i = 0; i < (spec.silenceWindows || []).length; i += 1) {
    const w = spec.silenceWindows![i];
    const s = Number(w?.startSec);
    const e = Number(w?.endSec);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s || e > totalDurationSec + 0.05) {
      return { ok: false, error: `silenceWindows[${i}]: rango [${s}, ${e}] fuera de [0, ${totalDurationSec}].` };
    }
    rawSilenceWindows.push({
      startSec: s,
      endSec: e,
      muteMusic: w.muteMusic !== false,
      muteSfx: w.muteSfx !== false,
      muteVoice: Boolean(w.muteVoice),
    });
  }
  // Skeptic R1 #2: prefer explicit `spec.sloganRanges` when provided; fall back to text-based detection on `voiceSegments` only when absent.
  const explicitSloganRanges = (Array.isArray(spec.sloganRanges) ? spec.sloganRanges : []).filter(
    (r) => Number.isFinite(r?.startSec) && Number.isFinite(r?.endSec) && r.endSec > r.startSec
  );
  const sloganProtectedRanges: Array<{ startSec: number; endSec: number }> =
    explicitSloganRanges.length > 0
      ? explicitSloganRanges
      : (spec.voiceSegments || [])
          .filter((seg) => hasSlogan(seg?.text) && Number.isFinite(seg.startSec) && Number.isFinite(seg.endSec))
          .map((seg) => ({ startSec: Number(seg.startSec), endSec: Number(seg.endSec) }));
  const silenceWindows = excludeSloganRangesFromSilenceWindows(rawSilenceWindows, sloganProtectedRanges);

  const args: string[] = [];
  const filters: string[] = [];
  let inputIdx = 0;

  // --- Voice bus ---
  const voiceLabels: string[] = [];
  for (let i = 0; i < (spec.voiceSegments || []).length; i += 1) {
    const seg = spec.voiceSegments[i];
    if (!Number.isFinite(seg.startSec) || !Number.isFinite(seg.endSec) || seg.startSec < 0 || seg.endSec <= seg.startSec || seg.endSec > totalDurationSec + 0.1) {
      return { ok: false, error: `voiceSegments[${i}] («${seg.id}»): rango [${seg.startSec}, ${seg.endSec}] inválido.` };
    }
    const pRes = resolveSafeConfinedPath(seg.audioPath, opts.allowedInputRoots, 'input');
    if (pRes.ok === false) return pRes;
    const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'audio de voz');
    if (extErr) return { ok: false, error: `voiceSegments[${i}] («${seg.id}»): ${extErr}` };
    const dur = Math.max(0.02, seg.endSec - seg.startSec);
    const delayMs = Math.max(0, Math.round(seg.startSec * 1000));
    const gainDb = Number.isFinite(Number(seg.gainDb)) ? Number(seg.gainDb) : 0;
    args.push('-protocol_whitelist', 'file', '-i', pRes.path);
    const lbl = `v${i}`;
    const fadeOutStart = Math.max(0, dur - 0.01);
    const eqChain = seg.filterPreset === 'radioTelegraph' ? 'highpass=f=420,lowpass=f=2700,' : '';
    filters.push(
      `[${inputIdx}:a]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,${eqChain}atrim=0:${fmtNum(dur)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.008,afade=t=out:st=${fmtNum(fadeOutStart)}:d=0.008,volume=${fmtNum(gainDb)}dB${delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : ''}[${lbl}]`
    );
    voiceLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }
  const voiceSilenceExpr = buildSilenceMuteExpr(silenceWindows.filter((w) => w.muteVoice));
  if (voiceLabels.length === 0) {
    filters.push(`anullsrc=r=${sampleRate}:cl=stereo:d=${fmtNum(totalDurationSec)}[voiceBus]`);
  } else {
    const base = voiceLabels.length === 1
      ? `${voiceLabels[0]}apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`
      : `${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0:dropout_transition=0,apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`;
    filters.push(`${base}${voiceSilenceExpr ? `,volume=volume=0:enable='${voiceSilenceExpr}'` : ''}[voiceBus]`);
  }

  // --- Music bus ---
  const musicLabels: string[] = [];
  for (let i = 0; i < (spec.musicTracks || []).length; i += 1) {
    const mt = spec.musicTracks![i];
    const startSec = Number(mt?.startSec);
    const endSec = Number(mt?.endSec);
    const offset = Math.max(0, Number(mt?.sourceOffsetSec ?? 0));
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec > totalDurationSec + 0.1) {
      return { ok: false, error: `musicTracks[${i}]: rango [${startSec}, ${endSec}] inválido.` };
    }
    const pRes = resolveSafeConfinedPath(mt?.audioPath, opts.allowedInputRoots, 'input');
    if (pRes.ok === false) return pRes;
    const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'música');
    if (extErr) return { ok: false, error: `musicTracks[${i}]: ${extErr}` };
    const dur = endSec - startSec;
    const delayMs = Math.max(0, Math.round(startSec * 1000));
    const gainDb = Number.isFinite(Number(mt?.gainDb)) ? Number(mt.gainDb) : -14;
    const fadeIn = Math.max(0, Math.min(dur / 2, Number(mt?.fadeInSec ?? 0)));
    const fadeOut = Math.max(0, Math.min(dur / 2, Number(mt?.fadeOutSec ?? 0)));
    args.push('-protocol_whitelist', 'file', '-i', pRes.path);
    const lbl = `m${i}`;
    const chain = [
      `[${inputIdx}:a]aresample=${sampleRate}`,
      `aformat=sample_fmts=fltp:channel_layouts=stereo`,
      `atrim=start=${fmtNum(offset)}:duration=${fmtNum(dur)}`,
      `asetpts=PTS-STARTPTS`,
    ];
    if (fadeIn > 0) chain.push(`afade=t=in:st=0:d=${fmtNum(fadeIn)}`);
    if (fadeOut > 0) chain.push(`afade=t=out:st=${fmtNum(Math.max(0, dur - fadeOut))}:d=${fmtNum(fadeOut)}`);
    chain.push(`volume=${fmtNum(gainDb)}dB`);
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);
    filters.push(`${chain.join(',')}[${lbl}]`);
    musicLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }
  const musicSilenceExpr = buildSilenceMuteExpr(silenceWindows.filter((w) => w.muteMusic));
  if (musicLabels.length === 0) {
    filters.push(`anullsrc=r=${sampleRate}:cl=stereo:d=${fmtNum(totalDurationSec)}[musicBus]`);
  } else {
    const base = musicLabels.length === 1
      ? `${musicLabels[0]}apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`
      : `${musicLabels.join('')}amix=inputs=${musicLabels.length}:normalize=0:dropout_transition=0,apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`;
    filters.push(`${base}${musicSilenceExpr ? `,volume=volume=0:enable='${musicSilenceExpr}'` : ''}[musicBus]`);
  }

  // --- SFX bus ---
  const sfxLabels: string[] = [];
  for (let i = 0; i < (spec.sfxEvents || []).length; i += 1) {
    const sfx = spec.sfxEvents![i];
    const atSec = Number(sfx?.atSec);
    if (!Number.isFinite(atSec) || atSec < 0 || atSec >= totalDurationSec) {
      return { ok: false, error: `sfxEvents[${i}]: atSec (${String(sfx?.atSec)}) fuera de [0, ${totalDurationSec}).` };
    }
    const pRes = resolveSafeConfinedPath(sfx?.audioPath, opts.allowedInputRoots, 'input');
    if (pRes.ok === false) return pRes;
    const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'SFX');
    if (extErr) return { ok: false, error: `sfxEvents[${i}]: ${extErr}` };
    const delayMs = Math.max(0, Math.round(atSec * 1000));
    const gainDb = Number.isFinite(Number(sfx?.gainDb)) ? Number(sfx.gainDb) : -8;
    const maxDur = sfx.maxDurationSec !== undefined ? Math.max(0.02, Number(sfx.maxDurationSec)) : undefined;
    args.push('-protocol_whitelist', 'file', '-i', pRes.path);
    const lbl = `s${i}`;
    const chain = [
      `[${inputIdx}:a]aresample=${sampleRate}`,
      `aformat=sample_fmts=fltp:channel_layouts=stereo`,
    ];
    if (maxDur !== undefined) {
      chain.push(`atrim=0:${fmtNum(maxDur)}`, `asetpts=PTS-STARTPTS`);
    }
    if (sfx.fadeInSec && sfx.fadeInSec > 0) chain.push(`afade=t=in:st=0:d=${fmtNum(sfx.fadeInSec)}`);
    if (sfx.fadeOutSec && sfx.fadeOutSec > 0) {
      if (maxDur === undefined) {
        return { ok: false, error: `sfxEvents[${i}] («${sfx.id}»): fadeOutSec requiere maxDurationSec definido.` };
      }
      const fo = Math.min(maxDur, Number(sfx.fadeOutSec));
      chain.push(`afade=t=out:st=${fmtNum(Math.max(0, maxDur - fo))}:d=${fmtNum(fo)}`);
    }
    chain.push(`volume=${fmtNum(gainDb)}dB`);
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);
    filters.push(`${chain.join(',')}[${lbl}]`);
    sfxLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }
  const sfxSilenceExpr = buildSilenceMuteExpr(silenceWindows.filter((w) => w.muteSfx));
  if (sfxLabels.length === 0) {
    filters.push(`anullsrc=r=${sampleRate}:cl=stereo:d=${fmtNum(totalDurationSec)}[sfxBus]`);
  } else {
    const base = sfxLabels.length === 1
      ? `${sfxLabels[0]}apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`
      : `${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:normalize=0:dropout_transition=0,apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}`;
    filters.push(`${base}${sfxSilenceExpr ? `,volume=volume=0:enable='${sfxSilenceExpr}'` : ''}[sfxBus]`);
  }

  // --- Master bus ---
  const lnRes = resolveLoudnormTarget(spec.loudnormTarget);
  if (lnRes.ok === false) return lnRes;
  filters.push(
    `[voiceBus][musicBus][sfxBus]amix=inputs=3:normalize=0:dropout_transition=0,apad=whole_dur=${fmtNum(totalDurationSec)},atrim=0:${fmtNum(totalDurationSec)}${lnRes.chain},alimiter=limit=${fmtNum(limiter)}:attack=5:release=50[masterOut]`
  );

  const filterComplex = filters.join(';');
  args.push(
    '-filter_complex', filterComplex,
    '-map', '[masterOut]',
    '-ar', String(sampleRate),
    '-ac', '2',
    '-t', fmtNum(totalDurationSec),
    ...codecRes.args
  );

  return {
    ok: true,
    plan: {
      args,
      filterComplex,
      resolvedOutputPath: outRes.path,
      totalDurationSec,
      sampleRate,
    },
  };
}

export async function renderMultiAudio(
  spec: MultiAudioSpec,
  opts: MultiAudioExecOptions
): Promise<{ ok: true; outputPath: string; plan: MultiAudioPlan; resolvedVoices: ResolvedVoiceSegment[] } | { ok: false; error: string }> {
  // Preflight: validate ALL checkable parameters, paths, extensions, overlaps, and TTS spend approval
  // BEFORE creating temp dirs or invoking `opts.synthesizeTts`.
  const totalDurationSec = Number(spec?.totalDurationSec);
  const minDur = spec?.allowShortForTest ? 0.2 : MIN_PRODUCTION_DURATION_SEC;
  if (!Number.isFinite(totalDurationSec) || totalDurationSec < minDur) {
    return { ok: false, error: `totalDurationSec debe ser >= ${minDur} s (recibido ${String(spec?.totalDurationSec)}).` };
  }
  const sampleRate = Math.round(Number(spec.sampleRate ?? 48000));
  if (!Number.isFinite(sampleRate) || sampleRate < 16000 || sampleRate > 96000) {
    return { ok: false, error: `sampleRate inválido: ${sampleRate}` };
  }
  const limiter = spec.masterLimiterLimit !== undefined ? Number(spec.masterLimiterLimit) : 0.95;
  if (!Number.isFinite(limiter) || limiter < 0.1 || limiter > 1) {
    return { ok: false, error: `masterLimiterLimit debe estar en [0.1, 1] (recibido ${String(spec.masterLimiterLimit)}).` };
  }
  const lnPreflight = resolveLoudnormTarget(spec.loudnormTarget);
  if (lnPreflight.ok === false) return lnPreflight;
  const outRes = resolveSafeConfinedPath(spec.outputPath, opts.allowedOutputRoots, 'output');
  if (outRes.ok === false) return outRes;
  const outCodec = outputCodecArgs(outRes.path);
  if (outCodec.ok === false) return outCodec;

  for (let i = 0; i < (spec.silenceWindows || []).length; i += 1) {
    const w = spec.silenceWindows![i];
    const s = Number(w?.startSec);
    const e = Number(w?.endSec);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s || e > totalDurationSec + 0.05) {
      return { ok: false, error: `silenceWindows[${i}]: rango [${s}, ${e}] fuera de [0, ${totalDurationSec}].` };
    }
  }
  for (let i = 0; i < (spec.musicTracks || []).length; i += 1) {
    const mt = spec.musicTracks![i];
    const s = Number(mt?.startSec);
    const e = Number(mt?.endSec);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s || e > totalDurationSec + 0.1) {
      return { ok: false, error: `musicTracks[${i}]: rango [${s}, ${e}] inválido.` };
    }
    const pRes = resolveSafeConfinedPath(mt?.audioPath, opts.allowedInputRoots, 'input');
    if (pRes.ok === false) return pRes;
    const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'música');
    if (extErr) return { ok: false, error: `musicTracks[${i}]: ${extErr}` };
  }
  for (let i = 0; i < (spec.sfxEvents || []).length; i += 1) {
    const sfx = spec.sfxEvents![i];
    const atSec = Number(sfx?.atSec);
    if (!Number.isFinite(atSec) || atSec < 0 || atSec >= totalDurationSec) {
      return { ok: false, error: `sfxEvents[${i}]: atSec (${String(sfx?.atSec)}) fuera de [0, ${totalDurationSec}).` };
    }
    const pRes = resolveSafeConfinedPath(sfx?.audioPath, opts.allowedInputRoots, 'input');
    if (pRes.ok === false) return pRes;
    const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'SFX');
    if (extErr) return { ok: false, error: `sfxEvents[${i}]: ${extErr}` };
  }

  let needsTts = false;
  const knownIntervals: Array<{ id: string; voiceId: string; startSec: number; endSec: number }> = [];
  for (let i = 0; i < (spec.voiceSegments || []).length; i += 1) {
    const seg = spec.voiceSegments[i];
    const id = String(seg?.id || `seg_${i}`).trim();
    const voiceId = String(seg?.voiceId || '').trim();
    const startSec = Number(seg?.startSec);
    if (!voiceId) return { ok: false, error: `voiceSegments[${i}] («${id}»): falta voiceId.` };
    if (!Number.isFinite(startSec) || startSec < 0 || startSec >= totalDurationSec) {
      return { ok: false, error: `voiceSegments[${i}] («${id}»): startSec (${String(seg?.startSec)}) fuera de [0, ${totalDurationSec}).` };
    }
    if (seg.endSec !== undefined) {
      const e = Number(seg.endSec);
      if (!Number.isFinite(e) || e <= startSec || e > totalDurationSec + 0.1) {
        return {
          ok: false,
          error: `voiceSegments[${i}] («${id}»): endSec (${String(seg.endSec)}) inválido para startSec ${startSec} y duración ${totalDurationSec}.`,
        };
      }
      knownIntervals.push({ id, voiceId, startSec, endSec: e });
    }
    const text = String(seg.text || '').trim();
    if (text) {
      const badWords = findForbiddenEditorialWords(text);
      if (badWords.length > 0) {
        return {
          ok: false,
          error: `voiceSegments[${i}] («${id}»): usa palabras prohibidas (${badWords.join(', ')}). Propuesta equivalente: «${suggestBrandSafeReplacement(text)}».`,
        };
      }
    }
    if (seg.audioPath) {
      const pRes = resolveSafeConfinedPath(seg.audioPath, opts.allowedInputRoots, 'input');
      if (pRes.ok === false) return pRes;
      const extErr = assertAllowedMediaExtension(pRes.path, ALLOWED_AUDIO_EXTENSIONS, 'audio de voz');
      if (extErr) return { ok: false, error: `voiceSegments[${i}] («${id}»): ${extErr}` };
    } else {
      const text = String(seg.text || '').trim();
      if (!text) return { ok: false, error: `voiceSegments[${i}] («${id}»): indica audioPath o text.` };
      needsTts = true;
    }
  }
  const preOverlap = checkVoiceOverlaps(knownIntervals);
  if (preOverlap.ok === false) return preOverlap;
  if (needsTts) {
    if (!opts.synthesizeTts) {
      return { ok: false, error: 'Falta synthesizeTts para generar voz desde texto.' };
    }
    if (spec.allowTtsSpend !== true) {
      return { ok: false, error: 'Se requiere allowTtsSpend: true antes de sintetizar voces desde texto.' };
    }
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-maudio-'));
  let tmpOut = '';
  try {
    const resolvedVoices: ResolvedVoiceSegment[] = [];
    for (let i = 0; i < (spec.voiceSegments || []).length; i += 1) {
      const seg = spec.voiceSegments[i];
      const id = String(seg?.id || `seg_${i}`).trim();
      const voiceId = String(seg?.voiceId || '').trim();
      const startSec = Number(seg?.startSec);

      let audioPath = seg.audioPath ? String(seg.audioPath) : '';
      let rootForSeg = opts.allowedInputRoots;
      if (!audioPath) {
        const text = String(seg.text || '').trim();
        audioPath = path.join(tempDir, `tts_${i}.wav`);
        await opts.synthesizeTts!({ voiceId, text, outPath: audioPath });
        if (!fs.existsSync(audioPath) || fs.statSync(audioPath).size === 0) {
          return { ok: false, error: `synthesizeTts no generó audio para «${id}».` };
        }
        rootForSeg = [...opts.allowedInputRoots, tempDir];
      }
      const pRes = resolveSafeConfinedPath(audioPath, rootForSeg, 'input');
      if (pRes.ok === false) return pRes;
      let endSec: number;
      if (seg.endSec !== undefined) {
        endSec = Number(seg.endSec);
      } else {
        const probed = await probeAudioDurationSec(pRes.path, opts.ffprobeBin);
        if (!probed) return { ok: false, error: `No se pudo medir la duración de la voz «${id}».` };
        endSec = startSec + probed;
      }
      resolvedVoices.push({
        id,
        voiceId,
        startSec,
        endSec,
        audioPath: pRes.path,
        ...(seg.text ? { text: seg.text } : {}),
        gainDb: Number.isFinite(Number(seg.gainDb)) ? Number(seg.gainDb) : 0,
        ...(seg.filterPreset === 'radioTelegraph' ? { filterPreset: 'radioTelegraph' as const } : {}),
      });
    }

    // Auto-probe duration for SFX events that request fadeOutSec without explicit maxDurationSec
    const resolvedSfxEvents: SfxEvent[] = [];
    for (let i = 0; i < (spec.sfxEvents || []).length; i += 1) {
      const sfx = spec.sfxEvents![i];
      if (sfx.fadeOutSec && sfx.fadeOutSec > 0 && sfx.maxDurationSec === undefined) {
        const pRes = resolveSafeConfinedPath(sfx.audioPath, opts.allowedInputRoots, 'input');
        if (pRes.ok === false) return pRes;
        const probed = await probeAudioDurationSec(pRes.path, opts.ffprobeBin);
        if (!probed) return { ok: false, error: `No se pudo medir la duración del SFX «${sfx.id}» para aplicar fadeOutSec.` };
        resolvedSfxEvents.push({ ...sfx, maxDurationSec: probed });
      } else {
        resolvedSfxEvents.push(sfx);
      }
    }

    const effectiveOpts: MultiAudioExecOptions = {
      ...opts,
      allowedInputRoots: [...opts.allowedInputRoots, tempDir],
    };
    const built = buildMultiAudioPlan({ ...spec, voiceSegments: resolvedVoices, sfxEvents: resolvedSfxEvents }, effectiveOpts);
    if (built.ok === false) return built;
    const plan = built.plan;

    fs.mkdirSync(path.dirname(plan.resolvedOutputPath), { recursive: true });
    const ext = path.extname(plan.resolvedOutputPath) || '.wav';
    tmpOut = `${plan.resolvedOutputPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp${ext}`;
    const r = await execFileText(
      resolveMultiAudioFfmpegBin(opts.ffmpegBin),
      ['-hide_banner', '-y', ...plan.args, tmpOut],
      { timeout: resolveSafeTimeoutMs(opts.timeoutMs, 180_000), maxBuffer: 32 * 1024 * 1024 }
    );
    if (!r.ok) {
      return { ok: false, error: `FFmpeg falló al mezclar audio multipista: ${r.stderr.slice(-800)}` };
    }
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
      return { ok: false, error: 'FFmpeg terminó sin generar archivo de audio válido.' };
    }
    fs.renameSync(tmpOut, plan.resolvedOutputPath);
    tmpOut = '';
    return { ok: true, outputPath: plan.resolvedOutputPath, plan, resolvedVoices };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    if (tmpOut && fs.existsSync(tmpOut)) {
      try { fs.unlinkSync(tmpOut); } catch {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

export async function muxSplitVideoAndAudio(
  params: { videoPath: string; audioPath: string; outputPath: string },
  opts: MultiAudioExecOptions
): Promise<{ ok: true; outputPath: string } | { ok: false; error: string }> {
  const vRes = resolveSafeConfinedPath(params.videoPath, opts.allowedInputRoots, 'input');
  if (vRes.ok === false) return vRes;
  const vExtErr = assertAllowedMediaExtension(vRes.path, ALLOWED_VIDEO_EXTENSIONS, 'video');
  if (vExtErr) return { ok: false, error: vExtErr };
  const aRes = resolveSafeConfinedPath(params.audioPath, opts.allowedInputRoots, 'input');
  if (aRes.ok === false) return aRes;
  const aExtErr = assertAllowedMediaExtension(aRes.path, ALLOWED_AUDIO_EXTENSIONS, 'audio');
  if (aExtErr) return { ok: false, error: aExtErr };
  const oRes = resolveSafeConfinedPath(params.outputPath, opts.allowedOutputRoots, 'output');
  if (oRes.ok === false) return oRes;
  const oExtErr = assertAllowedMediaExtension(oRes.path, new Set(['.mp4']), 'salida de video');
  if (oExtErr) return { ok: false, error: oExtErr };

  let tmpOut = '';
  try {
    fs.mkdirSync(path.dirname(oRes.path), { recursive: true });
    tmpOut = `${oRes.path}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.mp4`;
    const r = await execFileText(
      resolveMultiAudioFfmpegBin(opts.ffmpegBin),
      [
        '-hide_banner', '-y',
        '-protocol_whitelist', 'file',
        '-i', vRes.path,
        '-protocol_whitelist', 'file',
        '-i', aRes.path,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-movflags', '+faststart',
        tmpOut,
      ],
      { timeout: resolveSafeTimeoutMs(opts.timeoutMs, 120_000), maxBuffer: 16 * 1024 * 1024 }
    );
    if (!r.ok) {
      return { ok: false, error: `FFmpeg falló al unir video y audio: ${r.stderr.slice(-600)}` };
    }
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
      return { ok: false, error: 'FFmpeg no generó el video final con audio.' };
    }
    fs.renameSync(tmpOut, oRes.path);
    tmpOut = '';
    return { ok: true, outputPath: oRes.path };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    if (tmpOut && fs.existsSync(tmpOut)) {
      try { fs.unlinkSync(tmpOut); } catch {}
    }
  }
}
