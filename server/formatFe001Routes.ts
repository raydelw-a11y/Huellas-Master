/**
 * HTTP routes connecting Format Explorer's reusable assembly pieces
 * (`server/formatSplitScreen.ts` + `server/formatMultiAudio.ts`) with clear,
 * mobile-legible subtitles (`capH >= 2.6% H`) directly to the `:4200` page.
 *
 * Security invariants:
 * - Fail-closed 3-environment authorization passed via `deps.authorize` (shared with `formatExplorer.ts`).
 * - Strict `SAFE_ID_RE` validation on `runId` & `sharedAssetsRunId`.
 * - Strict symlink-safe confinement under `<dataDir>/format-explorer/runs/<runId>/` (and optional shared run).
 * - Never overwrites prior renders: writes to `output/v<N>.mp4`.
 * - Strict `allowTtsSpend === true` before any TTS synthesis can run.
 * - Single active assembly job at a time (default `maxConcurrent: 1`) so the Mac stays cool.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAlignedVoiceWordsFromDir, type AlignedVoiceWordRecord } from './verticalQualityChecks';
import {
  ALLOWED_AUDIO_EXTENSIONS,
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_VIDEO_EXTENSIONS,
  deriveSubtitleCuesFromBeats,
  layoutToTopRatio,
  renderSplitScreen,
  resolveSafeConfinedPath,
  validateSplitScreenSpec,
  type DividerKeyframe,
  type SplitScreenClip,
  type SplitScreenSpec,
  type SubtitleCue,
  type TextCue,
} from './formatSplitScreen';
import {
  muxSplitVideoAndAudio,
  renderMultiAudio,
  type MultiAudioSpec,
  type MusicTrackSpec,
  type SilenceWindow,
  type VoiceSegment,
} from './formatMultiAudio';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const isSafeId = (v: unknown): v is string => typeof v === 'string' && SAFE_ID_RE.test(v.trim());

export interface Fe001RenderJob {
  jobId: string;
  runId: string;
  status: 'idle' | 'running' | 'done' | 'error';
  phase: string;
  startedAt: number;
  finishedAt?: number;
  outputFileName?: string;
  outputPath?: string;
  durationSec?: number;
  subtitlesCount?: number;
  usedExistingMasterAudio?: boolean;
  error?: string;
}

export interface TimelineBeatInput {
  beat?: number;
  startSec?: number;
  endSec?: number;
  speechStart?: number;
  speechEnd?: number;
  layout?: string;
  splitRatio?: string;
  voice?: string;
  line?: string;
  labelTop?: string;
  topBanner?: string;
  labelBottom?: string;
  bottomStamp?: string;
  topClipId?: string | null;
  bottomClipId?: string | null;
  voiceFile?: string;
}

export interface TimelineJsonInput {
  totalDurationSec?: number;
  silenceStart?: number;
  silenceEnd?: number;
  beats?: TimelineBeatInput[];
  musicTracks?: Array<{ id?: string; file?: string; startSec?: number; endSec?: number; gainDb?: number }>;
}

export interface FormatFe001RouteDeps {
  dataDir: string;
  authorize: (req: any) => boolean;
  ffmpegBin?: string;
  ffprobeBin?: string;
  maxConcurrent?: number;
  synthesizeTts?: (req: { voiceId: string; text: string; outPath: string }) => Promise<void>;
}

function listDirSafe(dirPath: string, allowedExts?: Set<string>): string[] {
  try {
    if (!fs.existsSync(dirPath)) return [];
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    return fs
      .readdirSync(dirPath)
      .filter((name) => {
        if (!name || name.startsWith('.') || name.startsWith('-')) return false;
        const full = path.join(dirPath, name);
        try {
          const fst = fs.lstatSync(full);
          if (!fst.isFile() || fst.isSymbolicLink()) return false;
        } catch {
          return false;
        }
        if (allowedExts && !allowedExts.has(path.extname(name).toLowerCase())) return false;
        return true;
      })
      .sort();
  } catch {
    return [];
  }
}

const loadRunAlignedWords = (runDir: string, audioFilePath?: string | null) => {
  // Skeptic R4 #2: only load run-level aligned words when we have the exact existing master audio file + its SHA-256!
  if (!audioFilePath || !fs.existsSync(audioFilePath)) return [];
  let expectedAudioSha256 = '';
  try {
    expectedAudioSha256 = crypto.createHash('sha256').update(fs.readFileSync(audioFilePath)).digest('hex');
  } catch {
    return [];
  }
  if (!expectedAudioSha256) return [];
  return loadAlignedVoiceWordsFromDir(runDir, {
    expectedAudioFile: path.basename(audioFilePath),
    expectedAudioSha256,
  });
};

function findMediaFile(
  roots: string[],
  subDir: string,
  clipId: string,
  exts: string[]
): { path: string; isImage: boolean } | null {
  const safeClip = String(clipId || '').trim();
  if (!safeClip || !/^[A-Za-z0-9_.-]{1,80}$/.test(safeClip) || safeClip.includes('..')) return null;
  for (const root of roots) {
    for (const ext of exts) {
      const candidate = path.join(root, subDir, `${safeClip}${ext}`);
      const checked = resolveSafeConfinedPath(candidate, roots, 'input');
      if (checked.ok === true) {
        const isImage = ALLOWED_IMAGE_EXTENSIONS.has(ext.toLowerCase());
        return { path: checked.path, isImage };
      }
    }
  }
  return null;
}

function ensureSafeOutputDir(
  runDir: string,
  create = false
): { ok: true; dir: string } | { ok: false; error: string } {
  const realRunDir = resolveSafeConfinedPath(runDir, [path.dirname(path.resolve(runDir))], 'output');
  if (realRunDir.ok === false) return realRunDir;
  const rawOutDir = path.join(realRunDir.path, 'output');
  let exists = false;
  try {
    const lst = fs.lstatSync(rawOutDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, error: 'La carpeta output/ no puede ser un enlace simbólico ni un archivo.' };
    }
    exists = true;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, error: `No se pudo comprobar output/: ${String(err?.message || err)}` };
    }
  }
  if (!exists && create) {
    fs.mkdirSync(rawOutDir, { recursive: true });
    const lst = fs.lstatSync(rawOutDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, error: 'La carpeta output/ creada no es un directorio regular seguro.' };
    }
  }
  const checked = resolveSafeConfinedPath(rawOutDir, [realRunDir.path], 'output');
  if (checked.ok === false) return checked;
  return { ok: true, dir: checked.path };
}

function detectNextOutputVersion(runDir: string): { ok: true; version: number; fileName: string; fullPath: string; existing: string[]; outDir: string } | { ok: false; error: string } {
  const dirRes = ensureSafeOutputDir(runDir, false);
  if (dirRes.ok === false) return dirRes;
  const outDir = dirRes.dir;
  const existing = listDirSafe(outDir, new Set(['.mp4']));
  let maxV = 0;
  for (const name of existing) {
    const m = name.match(/^v(\d+)\.mp4$/i);
    if (m) maxV = Math.max(maxV, Number(m[1]));
  }
  const version = maxV + 1;
  const fileName = `v${version}.mp4`;
  return { ok: true, version, fileName, fullPath: path.join(outDir, fileName), existing, outDir };
}

/** Atomically publishes `tmpFile` into `runDir/output/v<N>.mp4` using exclusive hard-link (`EEXIST` never overwrites). */
export function publishExclusiveOutputVersion(
  tmpFile: string,
  runDir: string
): { ok: true; fileName: string; fullPath: string } | { ok: false; error: string } {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const nextRes = detectNextOutputVersion(runDir);
    if (nextRes.ok === false) return nextRes;
    const candidatePath = path.join(nextRes.outDir, nextRes.fileName);
    try {
      fs.linkSync(tmpFile, candidatePath);
      try { fs.unlinkSync(tmpFile); } catch {}
      return { ok: true, fileName: nextRes.fileName, fullPath: candidatePath };
    } catch (err: any) {
      if (err?.code === 'EEXIST') continue;
      return { ok: false, error: `No se pudo publicar ${nextRes.fileName}: ${String(err?.message || err)}` };
    }
  }
  return { ok: false, error: 'Demasiadas colisiones al asignar versión en output/.' };
}

function loadRunTimelineFile(runDir: string): { fileName: string; data: TimelineJsonInput } | null {
  for (const name of ['timeline_v4.json', 'timeline.json']) {
    const p = path.join(runDir, name);
    const checked = resolveSafeConfinedPath(p, [runDir], 'input');
    if (checked.ok === false) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(checked.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.beats)) {
        return { fileName: name, data: parsed as TimelineJsonInput };
      }
    } catch {}
  }
  return null;
}

function findExistingMasterAudio(runDir: string): string | null {
  const candidates = [
    path.join(runDir, 'master_audio_v4.m4a'),
    path.join(runDir, 'audio', 'master_audio.m4a'),
    path.join(runDir, 'audio', 'master_audio.wav'),
  ];
  for (const c of candidates) {
    const checked = resolveSafeConfinedPath(c, [runDir], 'input');
    if (checked.ok === true) return checked.path;
  }
  return null;
}

function buildDividerKeyframesFromBeats(beats: TimelineBeatInput[], totalDurationSec: number): DividerKeyframe[] {
  const kfs: DividerKeyframe[] = [];
  const pushUnique = (atSec: number, topRatio: number, ease: 'linear' | 'hold' = 'hold') => {
    const t = Math.max(0, Math.min(totalDurationSec, Number(atSec.toFixed(3))));
    const ratio = Math.max(0, Math.min(1, Number(topRatio.toFixed(4))));
    if (kfs.length > 0 && t <= kfs[kfs.length - 1].atSec) return;
    kfs.push({ atSec: t, topRatio: ratio, ease });
  };
  for (const b of beats) {
    const t0 = Number(b.startSec);
    if (!Number.isFinite(t0)) continue;
    const ratio = layoutToTopRatio(b.layout || b.splitRatio);
    if (kfs.length === 0 && t0 > 0) pushUnique(0, ratio, 'hold');
    if (kfs.length === 0 || Math.abs(kfs[kfs.length - 1].topRatio - ratio) > 0.001) {
      pushUnique(t0, ratio, 'hold');
    }
  }
  if (kfs.length === 0) pushUnique(0, 0.55, 'hold');
  return kfs;
}

export interface TimelineAssemblyBuildResult {
  splitSpec: SplitScreenSpec;
  audioSpec: MultiAudioSpec | null;
  existingMasterAudioPath: string | null;
  alignedWords?: AlignedVoiceWordRecord[];
  subtitleCues: SubtitleCue[];
  dividerKeyframes: DividerKeyframe[];
  allowedInputRoots: string[];
  allowedOutputRoots: string[];
  totalDurationSec: number;
}

export function buildTimelineAssemblySpecs(params: {
  runDir: string;
  sharedAssetsDir?: string;
  timeline: TimelineJsonInput;
  videoOnlyOutputPath: string;
  audioMixOutputPath: string;
  options?: {
    includeSubtitles?: boolean;
    subtitleCues?: SubtitleCue[];
    voiceBRadioFilter?: boolean;
    normalizeLoudness?: boolean;
    useExistingMasterAudio?: boolean;
    allowTtsSpend?: boolean;
    allowShortForTest?: boolean;
    fps?: number;
    width?: number;
    height?: number;
  };
}): { ok: true; result: TimelineAssemblyBuildResult } | { ok: false; error: string } {
  const opts = params.options || {};
  const beats = Array.isArray(params.timeline?.beats) ? params.timeline.beats : [];
  if (beats.length === 0) {
    return { ok: false, error: 'timeline.beats está vacío: no hay planos para montar.' };
  }
  const maxBeatEnd = beats.reduce((mx, b) => Math.max(mx, Number(b.endSec) || 0), 0);
  const totalDurationSec = Number(params.timeline.totalDurationSec ?? maxBeatEnd);
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return { ok: false, error: 'totalDurationSec inválido en timeline.' };
  }

  const assetRoots = [params.runDir, ...(params.sharedAssetsDir ? [params.sharedAssetsDir] : [])];
  const videoExts = ['.mp4', '.mov', '.m4v', '.mkv', '.webm'];
  const allVisualExts = [...videoExts, '.png', '.jpg', '.jpeg', '.webp'];

  const topClips: SplitScreenClip[] = [];
  const bottomClips: SplitScreenClip[] = [];
  const textCues: TextCue[] = [];
  const voiceSegments: VoiceSegment[] = [];

  for (let i = 0; i < beats.length; i += 1) {
    const b = beats[i];
    const t0 = Number(b.startSec ?? 0);
    const t1 = Number(b.endSec ?? t0);
    const dur = t1 - t0;
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || dur <= 0) {
      return { ok: false, error: `beat[${i}]: rango [${t0}, ${t1}] inválido.` };
    }

    const topId = b.topClipId ? String(b.topClipId).trim() : '';
    if (!topId) {
      return { ok: false, error: `beat[${i}]: falta topClipId (no se permiten huecos que descuadren el video).` };
    }
    const foundTop = findMediaFile(assetRoots, 'clips_top', topId, allVisualExts);
    if (!foundTop) return { ok: false, error: `No se encontró clip superior "${topId}" en clips_top/.` };
    topClips.push({ path: foundTop.path, durationSec: dur, isImage: foundTop.isImage });

    const botId = b.bottomClipId ? String(b.bottomClipId).trim() : '';
    if (botId) {
      const found = findMediaFile(assetRoots, 'clips_bottom', botId, allVisualExts);
      if (!found) return { ok: false, error: `No se encontró clip inferior "${botId}" en clips_bottom/.` };
      bottomClips.push({ path: found.path, durationSec: dur, isImage: found.isImage });
    } else {
      // Keep bottom timeline aligned with beat timestamps during FULL_TOP/FULL_FINAL beats.
      bottomClips.push({ path: foundTop.path, durationSec: dur, isImage: foundTop.isImage });
    }

    // Keep top telemetry & bottom ledger stamps visible throughout their beat (including freeze frames).
    const topLabel = String(b.labelTop ?? b.topBanner ?? '').trim();
    const botLabel = String(b.labelBottom ?? b.bottomStamp ?? '').trim();
    if (topLabel) {
      textCues.push({ text: topLabel, startSec: t0, endSec: t1, zone: 'top_telemetry' });
    }
    if (botLabel) {
      textCues.push({ text: botLabel, startSec: t0, endSec: t1, zone: 'bottom_stamp' });
    }

    const line = String(b.line ?? '').trim();
    const voiceId = String(b.voice || 'VOICE_A').trim().toUpperCase();
    const speechStart = Number(b.speechStart ?? t0);
    const speechEnd = Number(b.speechEnd ?? t1);
    let voicePath = '';
    // Voices are strictly looked up in the OWN run directory (never borrowed from sharedAssetsDir).
    if (b.voiceFile) {
      const rawVf = String(b.voiceFile).trim();
      const cand = path.isAbsolute(rawVf) ? rawVf : path.join(params.runDir, rawVf);
      const checked = resolveSafeConfinedPath(cand, [params.runDir], 'input');
      if (checked.ok === false) return checked;
      voicePath = checked.path;
    } else {
      const beatNum = b.beat ?? i + 1;
      for (const name of [`b${beatNum}`, `b${String(beatNum).padStart(2, '0')}`]) {
        const found = findMediaFile([params.runDir], 'voices', name, ['.wav', '.mp3', '.m4a', '.aac']);
        if (found) {
          voicePath = found.path;
          break;
        }
      }
    }
    if (voicePath || line) {
      voiceSegments.push({
        id: `b${b.beat ?? i + 1}`,
        voiceId,
        startSec: speechStart,
        ...(voicePath ? { audioPath: voicePath } : { text: line }),
        ...(Number.isFinite(speechEnd) && speechEnd > speechStart ? { endSec: speechEnd } : {}),
        ...(voiceId === 'VOICE_B' && opts.voiceBRadioFilter !== false ? { filterPreset: 'radioTelegraph' as const } : {}),
      });
    }
  }

  if (topClips.length === 0) {
    return { ok: false, error: 'Ningún beat tiene un clip superior válido en clips_top/.' };
  }
  // If all beats are FULL_TOP/FULL_FINAL, mirror top clip duration into bottom placeholder so split engine validates cleanly.
  if (bottomClips.length === 0) {
    bottomClips.push({ ...topClips[0], durationSec: totalDurationSec });
  }

  const dividerKeyframes = buildDividerKeyframesFromBeats(beats, totalDurationSec);
  const existingMasterAudioPath = opts.useExistingMasterAudio === true ? findExistingMasterAudio(params.runDir) : null;
  const includeSubtitles = opts.includeSubtitles !== false;
  const runAlignedWords = loadRunAlignedWords(params.runDir, existingMasterAudioPath);
  const usedAlignedWords: Array<{ word: string; startSec: number; endSec: number }> = [];
  const subtitleCues = includeSubtitles
    ? Array.isArray(opts.subtitleCues) && opts.subtitleCues.length > 0
      ? opts.subtitleCues
      : deriveSubtitleCuesFromBeats(beats, {
          ...(runAlignedWords.length > 0 ? { alignedWords: runAlignedWords } : {}),
          usedAlignedWordsOut: usedAlignedWords,
        })
    : [];

  const splitSpec: SplitScreenSpec = {
    width: opts.width ?? 1080,
    height: opts.height ?? 1920,
    fps: opts.fps ?? 30,
    totalDurationSec,
    topClips,
    bottomClips,
    dividerKeyframes,
    textCues,
    subtitleCues,
    minSubtitleCapHPct: 0.026,
    outputPath: params.videoOnlyOutputPath,
    ...(opts.allowShortForTest ? { allowShortForTest: true } : {}),
  };

  let audioSpec: MultiAudioSpec | null = null;
  if (!existingMasterAudioPath) {
    const musicTracks: MusicTrackSpec[] = [];
    const silenceStart = Number(params.timeline.silenceStart);
    const silenceEnd = Number(params.timeline.silenceEnd);
    const silenceWindows: SilenceWindow[] =
      Number.isFinite(silenceStart) && Number.isFinite(silenceEnd) && silenceEnd > silenceStart
        ? [{ startSec: silenceStart, endSec: silenceEnd, muteMusic: true, muteSfx: true }]
        : [];

    if (Array.isArray(params.timeline.musicTracks)) {
      for (let i = 0; i < params.timeline.musicTracks.length; i += 1) {
        const mt = params.timeline.musicTracks[i];
        if (!mt?.file) continue;
        const cand = path.isAbsolute(mt.file) ? mt.file : path.join(params.runDir, mt.file);
        const checked = resolveSafeConfinedPath(cand, [params.runDir], 'input');
        if (checked.ok === false) return checked;
        musicTracks.push({
          id: String(mt.id || `track_${i + 1}`),
          audioPath: checked.path,
          startSec: Number(mt.startSec ?? 0),
          endSec: Number(mt.endSec ?? totalDurationSec),
          gainDb: Number.isFinite(Number(mt.gainDb)) ? Number(mt.gainDb) : -14,
        });
      }
    } else {
      // Auto-discovered music stays strictly inside the OWN run directory.
      const audioFiles = listDirSafe(path.join(params.runDir, 'audio'), ALLOWED_AUDIO_EXTENSIONS)
        .filter((f) => /^track/i.test(f))
        .map((f) => path.join(params.runDir, 'audio', f));
      if (audioFiles.length > 0 && silenceWindows.length > 0) {
        musicTracks.push({
          id: 'track1',
          audioPath: audioFiles[0],
          startSec: 0,
          endSec: Math.max(0.2, silenceWindows[0].startSec),
          gainDb: -14,
        });
        if (audioFiles.length > 1 && silenceWindows[0].endSec < totalDurationSec) {
          musicTracks.push({
            id: 'track2',
            audioPath: audioFiles[1],
            startSec: silenceWindows[0].endSec,
            endSec: totalDurationSec,
            gainDb: -14,
          });
        }
      } else if (audioFiles.length > 0) {
        musicTracks.push({ id: 'track1', audioPath: audioFiles[0], startSec: 0, endSec: totalDurationSec, gainDb: -14 });
      }
    }

    audioSpec = {
      totalDurationSec,
      voiceSegments,
      musicTracks,
      silenceWindows,
      outputPath: params.audioMixOutputPath,
      allowTtsSpend: opts.allowTtsSpend === true,
      ...(opts.normalizeLoudness !== false ? { loudnormTarget: { i: -16, tp: -1.5, lra: 11 } } : {}),
      ...(opts.allowShortForTest ? { allowShortForTest: true } : {}),
    };
  }

  return {
    ok: true,
    result: {
      splitSpec,
      audioSpec,
      existingMasterAudioPath,
      // Skeptic R6 #1: when explicit opts.subtitleCues skipped deriveSubtitleCuesFromBeats, still persist verified runAlignedWords!
      alignedWords: usedAlignedWords.length > 0 ? usedAlignedWords : runAlignedWords,
      subtitleCues,
      dividerKeyframes,
      allowedInputRoots: assetRoots,
      allowedOutputRoots: [path.dirname(params.videoOnlyOutputPath), path.join(params.runDir, 'output')],
      totalDurationSec,
    },
  };
}

export function registerFormatFe001Routes(app: any, deps: FormatFe001RouteDeps) {
  const runsRoot = path.join(deps.dataDir, 'format-explorer', 'runs');
  const maxConcurrent = Math.max(1, Number(deps.maxConcurrent ?? 1));
  const jobs = new Map<string, Fe001RenderJob>();
  let activeCount = 0;

  const deny = (req: any, res: any): boolean => {
    if (deps.authorize(req)) return false;
    res.status(401).json({ ok: false, error: 'Acceso no autorizado.' });
    return true;
  };

  const resolveRunDir = (rawId: unknown): { ok: true; runId: string; dir: string } | { ok: false; status: number; error: string } => {
    const id = String(rawId ?? '').trim();
    if (!isSafeId(id)) return { ok: false, status: 400, error: 'runId inválido.' };
    const candidate = path.join(runsRoot, id);
    const checked = resolveSafeConfinedPath(candidate, [runsRoot], 'output');
    if (checked.ok === false) return { ok: false, status: 403, error: checked.error };
    try {
      const st = fs.lstatSync(checked.path);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        return { ok: false, status: 403, error: 'La carpeta del run no es un directorio regular seguro.' };
      }
    } catch {
      return { ok: false, status: 404, error: `No existe la carpeta del run "${id}".` };
    }
    return { ok: true, runId: id, dir: checked.path };
  };

  app.get('/api/format-explorer/runs/:runId/assets', (req: any, res: any) => {
    if (deny(req, res)) return;
    const runRes = resolveRunDir(req.params?.runId);
    if (runRes.ok === false) return res.status(runRes.status).json({ ok: false, error: runRes.error });

    let sharedDir: string | undefined;
    if (req.query?.sharedAssetsRunId) {
      const sRes = resolveRunDir(req.query.sharedAssetsRunId);
      if (sRes.ok === false) return res.status(sRes.status).json({ ok: false, error: sRes.error });
      sharedDir = sRes.dir;
    }

    const roots = [runRes.dir, ...(sharedDir ? [sharedDir] : [])];
    const visualExts = new Set([...ALLOWED_VIDEO_EXTENSIONS, ...ALLOWED_IMAGE_EXTENSIONS]);
    const timeline = loadRunTimelineFile(runRes.dir);
    const scriptFile = ['script_v4.json', 'script.json'].find((n) => fs.existsSync(path.join(runRes.dir, n))) || null;
    const masterAudioFiles = ['master_audio_v4.m4a', 'audio/master_audio.m4a', 'audio/master_audio.wav'].filter((rel) =>
      fs.existsSync(path.join(runRes.dir, rel))
    );
    const nextOut = detectNextOutputVersion(runRes.dir);
    if (nextOut.ok === false) return res.status(403).json({ ok: false, error: nextOut.error });

    return res.json({
      ok: true,
      runId: runRes.runId,
      sharedAssetsRunId: sharedDir ? path.basename(sharedDir) : null,
      timelineFile: timeline?.fileName || null,
      scriptFile,
      topClips: [...new Set(roots.flatMap((r) => listDirSafe(path.join(r, 'clips_top'), visualExts)))],
      bottomClips: [...new Set(roots.flatMap((r) => listDirSafe(path.join(r, 'clips_bottom'), visualExts)))],
      voiceFiles: listDirSafe(path.join(runRes.dir, 'voices'), ALLOWED_AUDIO_EXTENSIONS),
      musicFiles: listDirSafe(path.join(runRes.dir, 'audio'), ALLOWED_AUDIO_EXTENSIONS),
      sfxFiles: listDirSafe(path.join(runRes.dir, 'audio', 'sfx'), ALLOWED_AUDIO_EXTENSIONS),
      masterAudioFiles,
      existingOutputs: nextOut.existing,
      nextOutputFile: nextOut.fileName,
    });
  });

  app.post('/api/format-explorer/runs/:runId/render-subtitles-preview', (req: any, res: any) => {
    if (deny(req, res)) return;
    const runRes = resolveRunDir(req.params?.runId);
    if (runRes.ok === false) return res.status(runRes.status).json({ ok: false, error: runRes.error });

    const body = req.body || {};
    const timeline =
      body.timeline && typeof body.timeline === 'object' && Array.isArray(body.timeline.beats)
        ? (body.timeline as TimelineJsonInput)
        : loadRunTimelineFile(runRes.dir)?.data;
    if (!timeline || !Array.isArray(timeline.beats) || timeline.beats.length === 0) {
      return res.status(400).json({ ok: false, error: 'No se encontró timeline válido en el run ni en el cuerpo de la petición.' });
    }
    const maxBeatEnd = timeline.beats.reduce((mx, b) => Math.max(mx, Number(b.endSec) || 0), 0);
    const totalDurationSec = Number(timeline.totalDurationSec ?? maxBeatEnd);
    const explicitCues = Array.isArray(body.subtitleCues) && body.subtitleCues.length > 0 ? (body.subtitleCues as SubtitleCue[]) : undefined;
    const runAlignedWords = loadRunAlignedWords(runRes.dir, findExistingMasterAudio(runRes.dir));
    const subtitleCues =
      explicitCues ?? deriveSubtitleCuesFromBeats(timeline.beats, runAlignedWords.length > 0 ? { alignedWords: runAlignedWords } : undefined);
    if (subtitleCues.length > 200) {
      return res.status(400).json({ ok: false, error: `Máximo 200 subtítulos por montaje (recibidos ${subtitleCues.length}).` });
    }
    const dividerKeyframes = buildDividerKeyframesFromBeats(timeline.beats, totalDurationSec);
    const nextOut = detectNextOutputVersion(runRes.dir);
    if (nextOut.ok === false) return res.status(403).json({ ok: false, error: nextOut.error });
    return res.json({
      ok: true,
      runId: runRes.runId,
      totalDurationSec,
      subtitleCues,
      dividerKeyframes,
      nextOutputFile: nextOut.fileName,
    });
  });

  app.get('/api/format-explorer/runs/:runId/render-status', (req: any, res: any) => {
    if (deny(req, res)) return;
    const runId = String(req.params?.runId ?? '').trim();
    if (!isSafeId(runId)) return res.status(400).json({ ok: false, error: 'runId inválido.' });
    const job = jobs.get(runId) || { jobId: '', runId, status: 'idle', phase: 'idle', startedAt: 0 };
    return res.json({ ok: true, job });
  });

  app.post('/api/format-explorer/runs/:runId/render-fe001', (req: any, res: any) => {
    if (deny(req, res)) return;
    const runRes = resolveRunDir(req.params?.runId);
    if (runRes.ok === false) return res.status(runRes.status).json({ ok: false, error: runRes.error });

    const existingJob = jobs.get(runRes.runId);
    if (existingJob?.status === 'running') {
      return res.status(409).json({ ok: false, error: `Ya hay un montaje en marcha para "${runRes.runId}".` });
    }
    if (activeCount >= maxConcurrent) {
      return res.status(409).json({ ok: false, error: 'Ya hay otro montaje de Format Explorer en marcha. Espera a que termine.' });
    }

    const body = req.body || {};
    let sharedDir: string | undefined;
    if (body.sharedAssetsRunId) {
      const sRes = resolveRunDir(body.sharedAssetsRunId);
      if (sRes.ok === false) return res.status(sRes.status).json({ ok: false, error: sRes.error });
      sharedDir = sRes.dir;
    }

    const timeline =
      body.timeline && typeof body.timeline === 'object' && Array.isArray(body.timeline.beats)
        ? (body.timeline as TimelineJsonInput)
        : loadRunTimelineFile(runRes.dir)?.data;
    if (!timeline) {
      return res.status(400).json({ ok: false, error: `No se encontró timeline_v4.json ni timeline.json en "${runRes.runId}".` });
    }

    const nextOut = detectNextOutputVersion(runRes.dir);
    if (nextOut.ok === false) return res.status(403).json({ ok: false, error: nextOut.error });
    const safeOutDirRes = ensureSafeOutputDir(runRes.dir, true);
    if (safeOutDirRes.ok === false) return res.status(403).json({ ok: false, error: safeOutDirRes.error });
    const safeOutDir = safeOutDirRes.dir;

    const workTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fe001-job-'));
    const videoOnlyPath = path.join(workTmp, 'video_only.mp4');
    const audioMixPath = path.join(workTmp, 'audio_mix.wav');

    const built = buildTimelineAssemblySpecs({
      runDir: runRes.dir,
      sharedAssetsDir: sharedDir,
      timeline,
      videoOnlyOutputPath: videoOnlyPath,
      audioMixOutputPath: audioMixPath,
      options: {
        includeSubtitles: body.includeSubtitles !== false,
        subtitleCues: Array.isArray(body.subtitleCues) ? body.subtitleCues : undefined,
        voiceBRadioFilter: body.voiceBRadioFilter !== false,
        normalizeLoudness: body.normalizeLoudness !== false,
        useExistingMasterAudio: body.useExistingMasterAudio === true,
        allowTtsSpend: body.allowTtsSpend === true,
        allowShortForTest: body.allowShortForTest === true,
        fps: body.fps !== undefined ? Number(body.fps) : 30,
        width: body.width !== undefined ? Number(body.width) : 1080,
        height: body.height !== undefined ? Number(body.height) : 1920,
      },
    });
    if (built.ok === false) {
      try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {}
      return res.status(400).json({ ok: false, error: built.error });
    }

    const cfg = built.result;
    // Strict preflight validation of splitScreen BEFORE accepting async job
    const splitValid = validateSplitScreenSpec(cfg.splitSpec, {
      allowedInputRoots: cfg.allowedInputRoots,
      allowedOutputRoots: [workTmp],
      ffmpegBin: deps.ffmpegBin,
    });
    if (splitValid.ok === false) {
      try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {}
      return res.status(400).json({ ok: false, error: splitValid.error });
    }

    // Strict TTS spend gate BEFORE accepting async job
    if (cfg.audioSpec && cfg.audioSpec.voiceSegments.some((s) => !s.audioPath && s.text)) {
      if (body.allowTtsSpend !== true) {
        try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {}
        return res.status(400).json({
          ok: false,
          error: 'Faltan audios de voz y no se autorizó gasto TTS (marca allowTtsSpend: true).',
        });
      }
      if (!deps.synthesizeTts) {
        try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {}
        return res.status(503).json({
          ok: false,
          error: 'El sintetizador de voz no está configurado en este entorno.',
        });
      }
    }

    const job: Fe001RenderJob = {
      jobId: `fejob_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      runId: runRes.runId,
      status: 'running',
      phase: 'Montando pantalla partida y subtítulos…',
      startedAt: Date.now(),
      outputFileName: nextOut.fileName,
      outputPath: nextOut.fullPath,
      durationSec: cfg.totalDurationSec,
      subtitlesCount: cfg.subtitleCues.length,
      usedExistingMasterAudio: Boolean(cfg.existingMasterAudioPath),
    };
    jobs.set(runRes.runId, job);
    activeCount += 1;

    // Launch background pipeline cleanly
    void (async () => {
      try {
        const videoRes = await renderSplitScreen(cfg.splitSpec, {
          allowedInputRoots: cfg.allowedInputRoots,
          allowedOutputRoots: [workTmp],
          ffmpegBin: deps.ffmpegBin,
        });
        if (videoRes.ok === false) {
          throw new Error(videoRes.error);
        }

        let finalAudioPath = cfg.existingMasterAudioPath || '';
        if (!finalAudioPath && cfg.audioSpec) {
          job.phase = 'Mezclando doble voz, música, silencio y efectos…';
          const audioRes = await renderMultiAudio(cfg.audioSpec, {
            allowedInputRoots: cfg.allowedInputRoots,
            allowedOutputRoots: [workTmp],
            ffmpegBin: deps.ffmpegBin,
            ffprobeBin: deps.ffprobeBin,
            synthesizeTts: deps.synthesizeTts,
          });
          if (audioRes.ok === false) {
            throw new Error(audioRes.error);
          }
          finalAudioPath = audioRes.outputPath;
        }

        job.phase = 'Uniendo video final y audio…';
        const recheckDir = ensureSafeOutputDir(runRes.dir, true);
        if (recheckDir.ok === false) throw new Error(recheckDir.error);
        const tmpMuxInOut = path.join(recheckDir.dir, `.tmp_mux_${process.pid}_${crypto.randomBytes(4).toString('hex')}.mp4`);
        try {
          const muxRes = await muxSplitVideoAndAudio(
            { videoPath: videoRes.outputPath, audioPath: finalAudioPath, outputPath: tmpMuxInOut },
            {
              allowedInputRoots: [...cfg.allowedInputRoots, workTmp],
              allowedOutputRoots: [recheckDir.dir],
              ffmpegBin: deps.ffmpegBin,
              ffprobeBin: deps.ffprobeBin,
            }
          );
          if (muxRes.ok === false) throw new Error(muxRes.error);
          const pub = publishExclusiveOutputVersion(tmpMuxInOut, runRes.dir);
          if (pub.ok === false) throw new Error(pub.error);
          // Skeptic R4 #2: bind the exact aligned words used during montage to the finished MP4's SHA-256 for shortReview!
          if (Array.isArray(cfg.alignedWords) && cfg.alignedWords.length > 0 && fs.existsSync(pub.fullPath)) {
            try {
              const videoSha256 = crypto.createHash('sha256').update(fs.readFileSync(pub.fullPath)).digest('hex');
              const alignOutPath = path.join(path.dirname(pub.fullPath), `${path.basename(pub.fileName, path.extname(pub.fileName))}.align.json`);
              fs.writeFileSync(
                alignOutPath,
                JSON.stringify({ videoFile: pub.fileName, videoSha256, words: cfg.alignedWords }, null, 2),
                'utf8'
              );
            } catch (alignErr: any) {
              console.warn(`[FormatExplorer] No se pudo guardar .align.json para ${pub.fileName}:`, alignErr?.message || alignErr);
            }
          }
          job.outputFileName = pub.fileName;
          job.outputPath = pub.fullPath;
        } finally {
          if (fs.existsSync(tmpMuxInOut)) {
            try { fs.unlinkSync(tmpMuxInOut); } catch {}
          }
        }

        job.status = 'done';
        job.phase = 'Listo';
        job.finishedAt = Date.now();
      } catch (err: any) {
        job.status = 'error';
        job.phase = 'Error';
        job.error = String(err?.message || err);
        job.finishedAt = Date.now();
      } finally {
        activeCount = Math.max(0, activeCount - 1);
        try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {}
      }
    })();

    return res.status(202).json({ ok: true, job });
  });

  return { getJob: (runId: string) => jobs.get(runId) || null };
}
