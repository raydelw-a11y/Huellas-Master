/**
 * Unified standard audio loudness & voice-over-music balance specification for ALL videos
 * (Raydel's order, 01/01/2027 2:52 PM — see `sonido-de-clips/SKILL.md`):
 *
 *  - Final rendered file: -14.0 LUFS integrated (accepted range [-15.0, -13.0] LUFS),
 *    maximum true peak -1.0 dBTP (hard reject above -0.9 dBTP).
 *  - Music under active voice: -18 dB under voice (accepted range 17–19 dB).
 *  - Dynamic swells in pauses and hits MUST be preserved (fixed linear gain + peak limiter,
 *    NEVER flat dynamic compression across the whole track).
 */
import { execFile } from 'node:child_process';

export const STANDARD_TARGET_LUFS = -14.0;
export const STANDARD_LUFS_TOLERANCE_DB = 1.0; // [-15.0, -13.0] LUFS
export const STANDARD_MAX_TRUE_PEAK_DBTP = -1.0;
export const STANDARD_TRUE_PEAK_REJECT_DBTP = -0.9; // 0.1 dB measurement margin above -1.0 dBTP
export const STANDARD_PEAK_LIMITER_DBFS = -1.2;
export const STANDARD_PEAK_LIMITER_LINEAR = 0.87; // -1.21 dBFS (~0.2 dB headroom below -1.0 dBTP for AAC inter-sample true peaks)

export const STANDARD_VOICE_OVER_MUSIC_TARGET_DB = 18.0;
export const STANDARD_VOICE_OVER_MUSIC_MIN_DB = 17.0;
export const STANDARD_VOICE_OVER_MUSIC_MAX_DB = 19.0;

export interface FinalFileLoudnessMetrics {
  integratedLufs: number;
  truePeakDbtp: number;
}

export interface StandardVolumeEvaluation {
  ok: boolean;
  blockingReasons: string[];
  warnings: string[];
  metrics: {
    integratedLufs: number | null;
    truePeakDbtp: number | null;
    voiceOverMusicDb: number | null;
  };
}

/** Parses `I:` (LUFS) and `Peak:` (dBFS / dBTP) from `ffmpeg -af ebur128=peak=true` stderr. */
export function parseEbur128Summary(stderr: string): FinalFileLoudnessMetrics | null {
  const s = String(stderr || '');
  const idx = s.lastIndexOf('Summary:');
  const tail = idx >= 0 ? s.slice(idx) : s;
  const mI = tail.match(/\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i);
  const mTp = tail.match(/\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i);
  if (!mI || !mTp) return null;
  const integratedLufs = Number(mI[1]);
  const truePeakDbtp = Number(mTp[1]);
  if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDbtp)) return null;
  return { integratedLufs, truePeakDbtp };
}

/** Measures integrated loudness (LUFS) and True Peak (dBTP) directly on the finished MP4 file.
 * Skeptic #3: fails closed on ANY non-zero FFmpeg exit or timeout (never parses partial stderr) and uses
 * a 5-minute default timeout suitable for long 30-40 min 4K documentaries. */
export function measureFinalFileLoudness(
  ffmpegBin: string,
  filePath: string,
  timeoutMs = 300_000
): Promise<FinalFileLoudnessMetrics | null> {
  return new Promise((resolve) => {
    execFile(
      ffmpegBin,
      ['-hide_banner', '-nostats', '-i', filePath, '-vn', '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, _out, stderr) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(parseEbur128Summary(String(stderr || '')));
      }
    );
  });
}

/**
 * Evaluates a finished video's audio metrics against Raydel's standard volume policy.
 * Rejects (`ok: false`) if:
 *  - Integrated loudness is outside [-15.0, -13.0] LUFS (or unreadable).
 *  - True peak exceeds -0.9 dBTP (ceiling -1.0 dBTP).
 *  - Voice-over-music separation (when measured on a voiced video) is below 17.0 dB (target 18 dB).
 */
export function evaluateStandardVolumeCompliance(input: {
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  voiceOverMusicDb?: number | null;
  hasVoice?: boolean;
}): StandardVolumeEvaluation {
  const blockingReasons: string[] = [];
  const warnings: string[] = [];
  const lufs = input.integratedLufs;
  const tp = input.truePeakDbtp;
  const vom = input.voiceOverMusicDb ?? null;

  if (lufs === null || !Number.isFinite(lufs)) {
    blockingReasons.push('No se pudo medir el volumen integrado (LUFS) del archivo final.');
  } else if (Math.abs(lufs - STANDARD_TARGET_LUFS) > STANDARD_LUFS_TOLERANCE_DB) {
    blockingReasons.push(
      `Volumen integrado fuera de norma: ${lufs.toFixed(1)} LUFS (objetivo ${STANDARD_TARGET_LUFS.toFixed(0)} LUFS ± ${STANDARD_LUFS_TOLERANCE_DB.toFixed(1)} dB).`
    );
  }

  if (tp === null || !Number.isFinite(tp)) {
    blockingReasons.push('No se pudo medir el pico máximo real (dBTP) del archivo final.');
  } else if (tp > STANDARD_TRUE_PEAK_REJECT_DBTP) {
    blockingReasons.push(
      `Pico máximo real supera el límite: ${tp.toFixed(2)} dBTP (máximo permitido ${STANDARD_MAX_TRUE_PEAK_DBTP.toFixed(1)} dBTP).`
    );
  }

  if (input.hasVoice !== false && vom !== null && Number.isFinite(vom)) {
    if (vom < STANDARD_VOICE_OVER_MUSIC_MIN_DB) {
      blockingReasons.push(
        `Música demasiado alta bajo la voz: separación de ${vom.toFixed(1)} dB (norma ${STANDARD_VOICE_OVER_MUSIC_TARGET_DB.toFixed(0)} dB, rango ${STANDARD_VOICE_OVER_MUSIC_MIN_DB}–${STANDARD_VOICE_OVER_MUSIC_MAX_DB} dB).`
      );
    } else if (vom > STANDARD_VOICE_OVER_MUSIC_MAX_DB) {
      blockingReasons.push(
        `Música demasiado baja bajo la voz: separación de ${vom.toFixed(1)} dB (norma ${STANDARD_VOICE_OVER_MUSIC_TARGET_DB.toFixed(0)} dB, rango ${STANDARD_VOICE_OVER_MUSIC_MIN_DB}–${STANDARD_VOICE_OVER_MUSIC_MAX_DB} dB).`
      );
    }
  }

  return {
    ok: blockingReasons.length === 0,
    blockingReasons,
    warnings,
    metrics: {
      integratedLufs: lufs !== null && Number.isFinite(lufs) ? Number(lufs.toFixed(2)) : null,
      truePeakDbtp: tp !== null && Number.isFinite(tp) ? Number(tp.toFixed(2)) : null,
      voiceOverMusicDb: vom !== null && Number.isFinite(vom) ? Number(vom.toFixed(2)) : null,
    },
  };
}
