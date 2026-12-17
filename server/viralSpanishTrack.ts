/**
 * English documentaries (12/08/2026): their Viral Clips stay in Spanish, so they are cut with the Spanish track the
 * app made in Etapa 11 (08_Idiomas/Español (es)). That track is on the clock of the FINISHED video (the gancho in
 * front, a hidden Intro / Outro left out), while the clips work on the documentary's own (editor's) clock. This
 * module only does the clock arithmetic and finds the files; server.ts builds the voice and reads the words.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { LANG_OUTPUT_FOLDER, langDir, readLangBaseTiming } from './langVersions';

export interface FinalVideoClock {
  /** Seconds of gancho in front of the documentary in the finished video (0 = none) */
  hookSec: number;
  /** Ranges of the documentary's clock left out of the finished video, sorted and without overlaps */
  hidden: Array<{ start: number; end: number }>;
}

/** How the exporter lays the documentary's voice on its timeline (see server.ts render-ffmpeg). */
export interface VoiceTimelineClock {
  /** Where the voice starts on the timeline */
  voStart: number;
  /** An Intro in the middle of the voice: where it starts and how long the voice waits (-1 / 0 = none) */
  introStart: number;
  introDur: number;
}

export function normalizeHiddenRanges(raw: unknown): Array<{ start: number; end: number }> {
  const list = (Array.isArray(raw) ? raw : [])
    .map((r: any) => ({ start: Math.max(0, Number(r?.start) || 0), end: Math.max(0, Number(r?.end) || 0) }))
    .filter((r) => r.end > r.start + 0.001)
    .sort((a, b) => a.start - b.start);
  const out: Array<{ start: number; end: number }> = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** A second of the documentary's clock on the finished video's clock. */
export function docToFinalSec(t: number, clock: FinalVideoClock): number {
  let hiddenBefore = 0;
  for (const r of clock.hidden) {
    if (r.start >= t) break;
    hiddenBefore += Math.min(t, r.end) - r.start;
  }
  return t - hiddenBefore + clock.hookSec;
}

/** A second of the finished video on the documentary's clock; null inside the gancho. */
export function finalToDocSec(f: number, clock: FinalVideoClock): number | null {
  let t = f - clock.hookSec;
  if (t < -0.0005) return null;
  t = Math.max(0, t);
  for (const r of clock.hidden) {
    // Each left-out range before this point pushes it further along the documentary's clock
    if (r.start <= t + 0.0005) t += r.end - r.start;
    else break;
  }
  return t;
}

/** A second of the voice file on the documentary's timeline (the voice waits out an Intro placed in its middle). */
export function voiceAudioToDocSec(a: number, vc: VoiceTimelineClock): number {
  const split = vc.introStart >= 0 ? vc.introStart - vc.voStart : Infinity;
  return vc.voStart + a + (a >= split - 0.001 ? vc.introDur : 0);
}

export interface SpanishVoicePiece {
  /** Where the piece goes in the voice file being built (seconds) */
  audioStart: number;
  len: number;
  /** Where it is taken from in the Spanish track (finished video's clock); null = silence */
  finalStart: number | null;
}

/**
 * The Spanish track cut into pieces that, laid end to end, make a voice file on the clock of the documentary's own
 * voice file: the exporter then places it exactly as it places the original voice (same start, same wait for the
 * Intro). Inside a left-out range there is nothing to take, so the piece is silence.
 */
export function spanishVoicePieces(vc: VoiceTimelineClock, clock: FinalVideoClock, voiceDurSec: number): SpanishVoicePiece[] {
  const dur = Math.max(0, voiceDurSec);
  const split = vc.introStart >= 0 && vc.introDur > 0.05 ? vc.introStart - vc.voStart : Infinity;
  const audioSpans: Array<[number, number]> =
    split > 0.08 && split < dur - 0.08 ? [[0, split], [split, dur]] : [[0, dur]];
  const out: SpanishVoicePiece[] = [];
  for (const [a0, a1] of audioSpans) {
    const d0 = voiceAudioToDocSec(a0, vc);
    const d1 = d0 + (a1 - a0);
    // Split the span at every left-out range it crosses
    const cuts = [d0, d1];
    for (const r of clock.hidden) {
      if (r.start > d0 && r.start < d1) cuts.push(r.start);
      if (r.end > d0 && r.end < d1) cuts.push(r.end);
    }
    cuts.sort((x, y) => x - y);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const s = cuts[i];
      const e = cuts[i + 1];
      if (e - s < 0.0005) continue;
      const mid = (s + e) / 2;
      const hidden = clock.hidden.some((r) => mid > r.start && mid < r.end);
      out.push({
        audioStart: Number((a0 + (s - d0)).toFixed(4)),
        len: Number((e - s).toFixed(4)),
        finalStart: hidden ? null : Number(docToFinalSec(s, clock).toFixed(4)),
      });
    }
  }
  return out;
}

// (08_Idiomas folders are named in English since 12/13/2026: «Spanish (es)», «English (en)»; see langDir)
export const spanishTrackDir = (root: string) => langDir(root, 'es');
/** Viral Clips and trailers in either language (12/09/2026): the folder of a language's Etapa 11 track. */
export const VIRAL_TRACK_LANG_NAME: Record<'es' | 'en', string> = { es: 'Español', en: 'Inglés' };
export const langTrackDir = (root: string, code: 'es' | 'en') => langDir(root, code);

export type SpanishTrack =
  | {
      ok: true;
      voiceFile: string;
      srtFile: string;
      clock: FinalVideoClock;
      /** Changes when the voice, the subtitles or the montage's clock change */
      stamp: string;
      /** The montage's clock was saved again after the voice was made (the editor changed since) */
      stale: boolean;
    }
  | { ok: false; problem: string; /** the track is there, but only in iCloud */ inIcloud?: boolean };

const isLocalFile = (f: string, minBytes: number): boolean => {
  try {
    const st = fs.statSync(f);
    // (a file iCloud has taken off this Mac is not asked for)
    return st.isFile() && st.size >= minBytes && st.blocks * 512 >= st.size * 0.9;
  } catch {
    return false;
  }
};

/** A file that is listed on this Mac but whose content iCloud keeps only in the cloud. */
const isIcloudOnly = (f: string): boolean => {
  try {
    const st = fs.statSync(f);
    return st.isFile() && st.size > 0 && st.blocks * 512 < st.size * 0.9;
  } catch {
    return false;
  }
};
const icloudAskedAt = new Map<string, number>();
/** Asks iCloud to bring a file back (at most once a minute per file; macOS downloads it in the background). */
const askIcloudFor = (f: string) => {
  if (process.platform !== 'darwin') return;
  const last = icloudAskedAt.get(f) || 0;
  if (Date.now() - last < 60000) return;
  icloudAskedAt.set(f, Date.now());
  try {
    execFile('/usr/bin/brctl', ['download', f], { timeout: 30000 }, () => {});
  } catch {}
};

/** The Spanish track of an English documentary, or why it cannot be used yet. */
export function readSpanishTrack(dataDir: string, docId: string, root: string): SpanishTrack {
  return readLangTrack(dataDir, docId, root, 'es');
}

/** A language's Etapa 11 track (voice + subtitles on the finished video's clock), or why it cannot be used yet. */
export function readLangTrack(
  dataDir: string,
  docId: string,
  root: string,
  code: 'es' | 'en',
  /** Ask iCloud for a track it keeps only in the cloud: only when a clip preview needs it (12/16/2026) */
  opts: { askIcloud?: boolean } = {}
): SpanishTrack {
  if (!root) return { ok: false, problem: 'El documental no tiene su carpeta en esta Mac.' };
  const dir = langTrackDir(root, code);
  const voiceFile = path.join(dir, `Voz_Narrativa_${code}.mp3`);
  const srtFile = path.join(dir, `Subtitulos_${code}.srt`);
  const inName = code === 'en' ? 'en inglés' : 'en español';
  if (!isLocalFile(voiceFile, 20000) || !isLocalFile(srtFile, 50)) {
    // The track is there but macOS left it only in iCloud (Reel 71, 12/16/2026): it is asked back, not made again
    const inCloud = [voiceFile, srtFile].filter((f) => isIcloudOnly(f));
    if (inCloud.length > 0 && [voiceFile, srtFile].every((f) => isLocalFile(f, f === voiceFile ? 20000 : 50) || inCloud.includes(f))) {
      if (opts.askIcloud) for (const f of inCloud) askIcloudFor(f);
      return {
        ok: false,
        inIcloud: true,
        problem: opts.askIcloud
          ? `La pista ${inName} de la Etapa 11 está solo en iCloud y se está bajando a esta Mac: vuelve a pedir la vista previa en un minuto (no hace falta crearla otra vez).`
          : `La pista ${inName} de la Etapa 11 está solo en iCloud: se baja sola al pedir la vista previa de un clip ${inName} (no hace falta crearla otra vez).`,
      };
    }
    return {
      ok: false,
      problem: `Falta la voz ${inName} de la Etapa 11 (Idiomas): créala y los clips ${inName} salen con esa voz.`,
    };
  }
  const timing = readLangBaseTiming(dataDir, docId);
  // No montage clock saved: Etapa 11 made the track from the subtitles the last export left. Subtitulos.srt is on
  // the documentary's own clock (no gancho, nothing hidden); a newer finished-video one (a gancho in front, Intro
  // or Outro left out) would need the montage's clock, which is not known
  let fallbackClock: FinalVideoClock | null = null;
  if (!timing) {
    const srtDir = [path.join(root, '01_Guion_y_SEO'), root].find((d) => fs.existsSync(path.join(d, 'Subtitulos.srt'))) || '';
    const mt = (f: string) => {
      try {
        return fs.statSync(f).mtimeMs;
      } catch {
        return 0;
      }
    };
    const plainAt = srtDir ? mt(path.join(srtDir, 'Subtitulos.srt')) : 0;
    const finalNewer = srtDir
      ? ['Subtitulos_video_final.srt', 'Subtitulos_con_gancho.srt'].some((n) => {
          const at = mt(path.join(srtDir, n));
          return at > 0 && at >= plainAt - 2000;
        })
      : false;
    if (plainAt > 0 && !finalNewer) fallbackClock = { hookSec: 0, hidden: [] };
  }
  if (!timing && !fallbackClock) {
    return {
      ok: false,
      problem: `Faltan los tiempos del montaje de la pista ${inName}: vuelve a crear el audio ${inName} en la Etapa 11.`,
    };
  }
  const clock: FinalVideoClock = timing
    ? {
        hookSec: Math.max(0, Number(timing.info.hookSec) || 0),
        hidden: normalizeHiddenRanges(timing.info.hiddenRanges),
      }
    : (fallbackClock as FinalVideoClock);
  const vst = fs.statSync(voiceFile);
  const sst = fs.statSync(srtFile);
  const stamp = crypto
    .createHash('sha1')
    .update(`${vst.size}|${Math.round(vst.mtimeMs)}|${sst.size}|${Math.round(sst.mtimeMs)}|${JSON.stringify(clock)}`)
    .digest('hex')
    .slice(0, 16);
  return { ok: true, voiceFile, srtFile, clock, stamp, stale: timing ? timing.info.at > vst.mtimeMs + 60000 : false };
}
