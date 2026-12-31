import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { hookDurationSec, hookScoreSections, hookVideoStarts, type HookAudioPiece, type HookBlock, type HookMusicSilence } from '../src/utils/hookBlock';
import { renderTrailerSound, writeStereoWav, writeTrailerMusicStem, TRAILER_SR, type TrailerSfxEvent } from './trailerSound';
import { docGraphicsFontById } from '../src/utils/docGraphicsDesign';
import { hasSlogan } from '../src/utils/officialSlogan';

// Gancho (Opción C del Intro): the sound and the ffmpeg graph of the short trailer that opens a documentary.
// The pieces and their plan are in src/utils/hookBlock.ts; the voice, the files and the routes live in
// server.ts. The sound is built as three stems on the gancho's own clock (voice, effects, music) and mixed
// with the same chain as the Viral Clips trailer, so what the page plays is what the export carries.

type Stereo = [Float32Array, Float32Array];

/** The gancho's effects as events of the trailer's sound engine. */
export function hookSfxEvents(hook: HookBlock): TrailerSfxEvent[] {
  const out: TrailerSfxEvent[] = [];
  for (const p of hook.audio) {
    if (p.kind !== 'sfx' || !p.sfx || !(p.volume > 0.001)) continue;
    out.push({
      kind: p.sfx,
      t: Math.max(0, p.startSec),
      gain: p.volume,
      ...(p.sfxDurSec ? { dur: p.sfxDurSec } : {}),
      // A whoosh always crosses the picture; its `pan` only says which way
      pan: p.sfx === 'whoosh' ? (Number(p.pan) < 0 ? -1 : 1) : Number(p.pan) || 0,
      ...(p.metal ? { metal: true } : {}),
    });
  }
  return out;
}

function readStereoWav16(file: string): Stereo {
  const data = fs.readFileSync(file);
  const n = Math.max(0, Math.floor((data.length - 44) / 4));
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = data.readInt16LE(44 + i * 4) / 32767;
    right[i] = data.readInt16LE(46 + i * 4) / 32767;
  }
  return [left, right];
}

/** Gain of a music piece at a second of the gancho (its volume and its two fades; 0 outside it). */
function musicPieceGain(p: HookAudioPiece, t: number): number {
  const start = p.startSec;
  const dur = Math.max(0.05, Number(p.durSec) || 0);
  if (t < start || t >= start + dur) return 0;
  const fi = Math.max(0, Number(p.fadeInSec) || 0);
  const fo = Math.max(0, Number(p.fadeOutSec) || 0);
  let g = p.volume;
  if (fi > 0 && t - start < fi) g *= (t - start) / fi;
  if (fo > 0 && start + dur - t < fo) g *= (start + dur - t) / fo;
  return g;
}

export interface HookMusicSilenceReport {
  id: string;
  fromSec: number;
  toSec: number;
  fadeSec: number;
  dropDb: number;
  coreDb: number | null;
  aroundDb: number | null;
  alreadyDropDb: number | null;
  alreadyQuiet: boolean;
  applied: boolean;
}

const rmsToDb = (rms: number): number | null => (rms > 1e-7 ? Number((20 * Math.log10(rms)).toFixed(1)) : null);

function stereoRmsRange(music: Stereo, sr: number, fromSec: number, toSec: number): { rms: number; count: number } {
  const n = Math.min(music[0].length, music[1].length);
  const a = Math.max(0, Math.floor(fromSec * sr));
  const b = Math.min(n, Math.ceil(toSec * sr));
  if (b <= a) return { rms: 0, count: 0 };
  // Measure left and right energies separately so opposite-phase stereo never cancels into false silence.
  let sumL = 0;
  let sumR = 0;
  for (let i = a; i < b; i++) {
    const l = music[0][i];
    const r = music[1][i];
    sumL += l * l;
    sumR += r * r;
  }
  const count = b - a;
  return { rms: Math.sqrt((sumL + sumR) / (2 * count)), count };
}

/**
 * Finds the natural end of a song by scanning backwards in 0.25 s RMS blocks until audio rises above -45 dBFS.
 */
export function detectSongNaturalEndSec(mono: Float32Array, sr: number): number {
  const durationSec = mono.length / Math.max(1, sr);
  const step = Math.max(1, Math.round(sr * 0.25));
  const blocks = Math.floor(mono.length / step);
  if (blocks < 1) return Number(durationSec.toFixed(3));
  const floorRms = Math.pow(10, -45 / 20);
  for (let b = blocks - 1; b >= 0; b--) {
    let sum = 0;
    const start = b * step;
    for (let i = start; i < start + step; i++) sum += mono[i] * mono[i];
    if (Math.sqrt(sum / step) > floorRms) {
      return Number(Math.min(durationSec, (b + 1) * 0.25).toFixed(3));
    }
  }
  return Number(durationSec.toFixed(3));
}

/**
 * Aligns the song's natural ending to the end of the hook's music piece instead of shifting a climax to 70%.
 */
export function pickHookSongStartSec(opts: {
  songDurationSec: number;
  playSec: number;
  naturalEndSec?: number;
}): number {
  const endSec = Math.min(
    Math.max(0, opts.songDurationSec),
    opts.naturalEndSec !== undefined && Number.isFinite(opts.naturalEndSec) && opts.naturalEndSec > 0
      ? opts.naturalEndSec
      : opts.songDurationSec
  );
  return Number(Math.max(0, endSec - Math.max(0, opts.playSec)).toFixed(3));
}

/**
 * Measures how much quieter `[fromSec, toSec]` already is relative to surrounding music (6 s on each side).
 */
export function measureHookSilenceDropDb(
  music: Stereo,
  sr: number,
  fromSec: number,
  toSec: number
): { coreDb: number | null; aroundDb: number | null; alreadyDropDb: number | null; alreadyQuiet: boolean } {
  const span = Math.max(0, toSec - fromSec);
  const margin = Math.min(1, span * 0.2);
  const core = stereoRmsRange(music, sr, fromSec + margin, toSec - margin);
  const before = stereoRmsRange(music, sr, Math.max(0, fromSec - 6), Math.max(0, fromSec - 0.5));
  const after = stereoRmsRange(music, sr, toSec + 0.5, toSec + 6);
  const aroundCount = before.count + after.count;
  const aroundRms =
    aroundCount > 0
      ? Math.sqrt((before.rms * before.rms * before.count + after.rms * after.rms * after.count) / aroundCount)
      : 0;
  const coreDb = rmsToDb(core.rms);
  const aroundDb = rmsToDb(aroundRms);
  const alreadyDropDb =
    coreDb !== null && aroundDb !== null ? Number((aroundDb - coreDb).toFixed(1)) : null;
  const alreadyQuiet =
    core.count > 0 &&
    ((aroundDb !== null && coreDb !== null && aroundDb - coreDb >= 12) ||
      (coreDb !== null && coreDb < -34) ||
      core.rms <= 1e-7);
  return { coreDb, aroundDb, alreadyDropDb, alreadyQuiet };
}

/**
 * Raydel (12/31 5:52 PM): music and SFX MUST keep playing (ducked gently under the voice) during the channel slogan,
 * never paused or cut. Subtracts protected slogan intervals from any `musicSilences` windows.
 */
export function trimMusicSilencesExcludingRanges(
  silences: HookMusicSilence[] | undefined,
  excludeRanges: ReadonlyArray<{ startSec: number; endSec: number }>
): HookMusicSilence[] {
  const list = Array.isArray(silences) ? silences : [];
  const ex = (Array.isArray(excludeRanges) ? excludeRanges : [])
    .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  if (list.length === 0 || ex.length === 0) return list;

  const out: HookMusicSilence[] = [];
  for (const w of list) {
    const wFrom = Number(w.fromSec) || 0;
    const wTo = Number(w.toSec) || 0;
    // Skeptic R2 #2: leave non-overlapping silence windows completely untouched!
    if (!ex.some((r) => r.endSec > wFrom && r.startSec < wTo)) {
      out.push(w);
      continue;
    }
    let pieces: Array<{ fromSec: number; toSec: number }> = [{ fromSec: wFrom, toSec: wTo }];
    for (const r of ex) {
      const next: Array<{ fromSec: number; toSec: number }> = [];
      for (const p of pieces) {
        if (r.endSec <= p.fromSec || r.startSec >= p.toSec) {
          next.push(p);
        } else {
          if (r.startSec > p.fromSec + 0.25) next.push({ fromSec: p.fromSec, toSec: r.startSec });
          if (r.endSec < p.toSec - 0.25) next.push({ fromSec: r.endSec, toSec: p.toSec });
        }
      }
      pieces = next;
    }
    for (const p of pieces) {
      if (p.toSec - p.fromSec > 0.25) {
        out.push({ ...w, fromSec: Number(p.fromSec.toFixed(3)), toSec: Number(p.toSec.toFixed(3)) });
      }
    }
  }
  return out;
}

/**
 * Applies smooth half-cosine attenuation windows directly to the stereo music mix buffer (hook clock seconds).
 * Skips any window that is already quiet enough so existing song pauses are left untouched.
 */
export function applyHookMusicSilences(
  music: Stereo,
  sr: number,
  silences: HookMusicSilence[] | undefined
): HookMusicSilenceReport[] {
  const list = Array.isArray(silences) ? silences : [];
  if (list.length === 0) return [];
  const totalSamples = Math.min(music[0].length, music[1].length);
  const totalSec = totalSamples / sr;
  const gain = new Float32Array(totalSamples);
  gain.fill(1);
  const reports: HookMusicSilenceReport[] = [];

  for (const raw of list) {
    const fromSec = Math.max(0, Math.min(totalSec, Number(raw?.fromSec) || 0));
    const toSec = Math.max(0, Math.min(totalSec, Number(raw?.toSec) || 0));
    const dropDb = Math.max(6, Math.min(36, Number(raw?.dropDb) || 20));
    const span = toSec - fromSec;
    if (!(span > 0.2)) continue;
    const requestedFade = Math.max(1.6, Math.min(2, Number(raw?.fadeSec) || 1.8));
    const fadeSec = Math.min(requestedFade, span / 2);
    const measured = measureHookSilenceDropDb(music, sr, fromSec, toSec);
    if (measured.alreadyQuiet) {
      reports.push({
        id: String(raw?.id || ''),
        fromSec,
        toSec,
        fadeSec: Number(fadeSec.toFixed(3)),
        dropDb,
        ...measured,
        applied: false,
      });
      continue;
    }

    const minGain = Math.pow(10, -dropDb / 20);
    const a = Math.max(0, Math.floor(fromSec * sr));
    const b = Math.min(totalSamples, Math.ceil(toSec * sr));
    const fadeSamples = Math.max(1, Math.round(fadeSec * sr));
    for (let i = a; i < b; i++) {
      let env = minGain;
      if (i - a < fadeSamples) {
        const u = (i - a) / fadeSamples;
        env = 1 - (1 - minGain) * 0.5 * (1 - Math.cos(Math.PI * u));
      } else if (b - i < fadeSamples) {
        const u = (b - i) / fadeSamples;
        env = 1 - (1 - minGain) * 0.5 * (1 - Math.cos(Math.PI * u));
      }
      gain[i] *= env;
    }
    reports.push({
      id: String(raw?.id || ''),
      fromSec,
      toSec,
      fadeSec: Number(fadeSec.toFixed(3)),
      dropDb,
      ...measured,
      applied: true,
    });
  }

  if (reports.some((r) => r.applied)) {
    for (let i = 0; i < totalSamples; i++) {
      const g = gain[i];
      if (g !== 1) {
        music[0][i] *= g;
        music[1][i] *= g;
      }
    }
  }
  return reports;
}

/**
 * Writes the three stems of a gancho, each as long as the gancho.
 *  - voice: 24 kHz mono, every spoken line at its second (`voiceFileOf` gives the line's WAV, '' if missing)
 *  - effects: 48 kHz stereo, from the trailer's sound engine
 *  - music: 48 kHz stereo. With a song of its own (`decodeSong`) each music piece plays the stretch of the
 *    song it asks for, brought to the gancho's arc; without one, the provisional score plays where the
 *    music pieces are. `hook.musicSilences` dips only this music buffer on the gancho's clock.
 */
export async function buildHookSoundStems(opts: {
  hook: HookBlock;
  workDir: string;
  voiceFileOf: (key: string) => string;
  /** Interleaved stereo at 48 kHz of a stretch of the gancho's song; absent = provisional score */
  decodeSong?: (fromSec: number, durSec: number) => Promise<Float32Array>;
  /** Optional explicit slogan intervals where music must never be dropped/paused (preferred over voice-text fallback). */
  sloganRanges?: Array<{ startSec: number; endSec: number }>;
  seed?: number;
}): Promise<{
  voiceFile: string;
  sfxFile: string;
  musicFile: string;
  totalSec: number;
  missingVoice: number;
  silenceReport: HookMusicSilenceReport[];
}> {
  const { hook, workDir } = opts;
  fs.mkdirSync(workDir, { recursive: true });
  const totalSec = Math.max(0.5, hookDurationSec(hook));
  const sections = hookScoreSections(hook);

  // Voice
  const voiceTrack = Buffer.alloc(Math.ceil(totalSec * 24000) * 2);
  let missingVoice = 0;
  for (const p of hook.audio) {
    if (p.kind !== 'voice' || !(p.volume > 0.001)) continue;
    const file = p.voiceKey ? opts.voiceFileOf(p.voiceKey) : '';
    if (!file || !fs.existsSync(file)) {
      missingVoice += 1;
      continue;
    }
    const pcm = fs.readFileSync(file).subarray(44);
    const at = Math.round(Math.max(0, p.startSec) * 24000) * 2;
    const len = Math.min(pcm.length - (pcm.length % 2), voiceTrack.length - at);
    for (let i = 0; i + 1 < len; i += 2) {
      const v = pcm.readInt16LE(i) * p.volume + voiceTrack.readInt16LE(at + i);
      voiceTrack.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v))), at + i);
    }
  }
  const voiceFile = path.join(workDir, 'voz.wav');
  {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + voiceTrack.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(24000, 24);
    header.writeUInt32LE(48000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(voiceTrack.length, 40);
    fs.writeFileSync(voiceFile, Buffer.concat([header, voiceTrack]));
  }

  // Effects (and the provisional score, when there is no song)
  const sfxFile = path.join(workDir, 'efectos.wav');
  const musicFile = path.join(workDir, 'musica.wav');
  const musicPieces = hook.audio.filter((p) => p.kind === 'music' && p.volume > 0.001);
  const provisional = !opts.decodeSong;
  renderTrailerSound({
    durationSec: totalSec,
    bpm: 100,
    events: hookSfxEvents(hook),
    sections,
    sfxFile,
    scoreFile: provisional && musicPieces.length > 0 ? musicFile : undefined,
    seed: opts.seed ?? 33,
  });

  // Music
  const total = Math.ceil(totalSec * TRAILER_SR);
  const music: Stereo = [new Float32Array(total), new Float32Array(total)];
  if (musicPieces.length > 0 && provisional) {
    const [l, r] = readStereoWav16(musicFile);
    let g = 0;
    for (let i = 0; i < total && i < l.length; i++) {
      // The gain is read every 64 samples: a fade of tenths of a second does not need more
      if (i % 64 === 0) {
        const t = i / TRAILER_SR;
        g = 0;
        for (const p of musicPieces) g = Math.max(g, musicPieceGain(p, t));
      }
      music[0][i] = l[i] * g;
      music[1][i] = r[i] * g;
    }
  } else if (musicPieces.length > 0 && opts.decodeSong) {
    for (const [k, p] of musicPieces.entries()) {
      const dur = Math.min(Math.max(0.5, Number(p.durSec) || totalSec), totalSec - p.startSec);
      if (!(dur > 0.2)) continue;
      const pcm = await opts.decodeSong(Math.max(0, Number(p.fromSec) || 0), dur + 0.5);
      const frames = pcm.length >> 1;
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        left[i] = pcm[2 * i];
        right[i] = pcm[2 * i + 1];
      }
      // The stretch follows the gancho's arc (quiet opening, full climax), whatever the song does there
      const stemFile = path.join(workDir, `musica_tramo_${k}.wav`);
      writeTrailerMusicStem({
        left,
        right,
        durationSec: dur,
        sections: sections
          .map((s) => ({ startSec: Math.max(0, s.startSec - p.startSec), endSec: Math.min(dur, s.endSec - p.startSec), level: s.level }))
          .filter((s) => s.endSec > s.startSec + 0.01),
        file: stemFile,
      });
      const [l, r] = readStereoWav16(stemFile);
      const at = Math.round(p.startSec * TRAILER_SR);
      for (let i = 0; i < l.length && at + i < total; i++) {
        const g = musicPieceGain(p, (at + i) / TRAILER_SR);
        music[0][at + i] += l[i] * g;
        music[1][at + i] += r[i] * g;
      }
      try {
        fs.unlinkSync(stemFile);
      } catch {}
    }
  }
  const explicitSloganRanges = (Array.isArray(opts.sloganRanges) ? opts.sloganRanges : []).filter(
    (r) => Number.isFinite(r?.startSec) && Number.isFinite(r?.endSec) && r.endSec > r.startSec
  );
  const sloganRanges =
    explicitSloganRanges.length > 0
      ? explicitSloganRanges
      : hook.audio
          .filter((p) => p.kind === 'voice' && (p.durSec || 0) > 0.05 && hasSlogan(p.text))
          .map((p) => ({ startSec: Math.max(0, p.startSec), endSec: Math.max(0, p.startSec + (p.durSec || 0)) }));
  const effectiveSilences = trimMusicSilencesExcludingRanges(hook.musicSilences, sloganRanges);
  const silenceReport = applyHookMusicSilences(music, TRAILER_SR, effectiveSilences);
  writeStereoWav(musicFile, music);
  return { voiceFile, sfxFile, musicFile, totalSec, missingVoice, silenceReport };
}

export interface HookSongVersionEntry {
  version: number;
  file: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface HookSongVersionsMeta {
  pairId: string;
  orderId?: string;
  versions: HookSongVersionEntry[];
  activeVersion: number;
  expectedTotal?: number;
  incomplete?: boolean;
  at: number;
}

const HOOK_SONG_ACTIVE_NAMES = ['musica.mp3', 'musica.m4a', 'musica.wav'];
const HOOK_SONG_VERSIONS_META_NAME = 'musica_versiones.json';

function writeFileAtomicBytes(targetPath: string, data: Buffer): void {
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data);
    const st = fs.statSync(tmp);
    if (!st.isFile() || st.size !== data.length) {
      throw new Error('El archivo escrito no coincide con el tamaño esperado.');
    }
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

export function readHookSongVersionsMeta(dir: string): HookSongVersionsMeta | null {
  try {
    const file = path.join(dir, HOOK_SONG_VERSIONS_META_NAME);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.versions)) return null;
    const versions = raw.versions.filter(
      (v: any) =>
        v &&
        Number.isInteger(Number(v.version)) &&
        Number(v.version) >= 1 &&
        /^musica_v\d+(?:_[a-zA-Z0-9_-]+)?\.(mp3|m4a|wav)$/.test(String(v.file || ''))
    );
    if (versions.length === 0) return null;
    return {
      pairId: String(raw.pairId || 'legacy'),
      ...(raw.orderId ? { orderId: String(raw.orderId) } : {}),
      versions,
      activeVersion: Number(raw.activeVersion) || Number(versions[0].version),
      ...(Number.isFinite(Number(raw.expectedTotal)) ? { expectedTotal: Number(raw.expectedTotal) } : {}),
      ...(raw.incomplete ? { incomplete: true } : {}),
      at: Number(raw.at) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Saves a new hook song pair atomically WITHOUT deleting or overwriting previous versions until every new file
 * has been staged, verified by size & SHA-256, and committed via `musica_versiones.json`.
 */
export function saveHookSongPairAtomic(opts: {
  dir: string;
  items: Array<{ version: number; ext: 'mp3' | 'm4a' | 'wav'; data: Buffer }>;
  expectedTotal?: number;
  allowIncomplete?: boolean;
  orderId?: string;
  /** Optional audio decodability check (returns true only when the file actually decodes). */
  isDecodable?: (filePath: string) => boolean;
}):
  | { ok: true; song: string; meta: HookSongVersionsMeta }
  | { ok: false; status: number; error: string; validVersions: number[]; expectedTotal: number } {
  const dir = opts.dir;
  fs.mkdirSync(dir, { recursive: true });
  const expectedTotal = Math.max(opts.items.length, Number(opts.expectedTotal) || 0, 1);

  // Only versions 1 and 2 are allowed, and duplicate version numbers are strictly rejected.
  const seenVersions = new Set<number>();
  const validItems: Array<{ version: number; ext: 'mp3' | 'm4a' | 'wav'; data: Buffer; sha256: string }> = [];
  for (const it of opts.items) {
    if (!it || (it.version !== 1 && it.version !== 2) || it.data.length < 50000) continue;
    if (seenVersions.has(it.version)) {
      return {
        ok: false,
        status: 422,
        error: `Llegaron dos audios con el mismo número de versión (v${it.version}). Se conservó la canción anterior.`,
        validVersions: validItems.map((v) => v.version),
        expectedTotal,
      };
    }
    seenVersions.add(it.version);
    const sha256 = crypto.createHash('sha256').update(it.data).digest('hex');
    validItems.push({ ...it, sha256 });
  }
  validItems.sort((a, b) => a.version - b.version);
  const validVersions = validItems.map((it) => it.version);

  if (validItems.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'La canción llegó vacía o en un formato que no se puede usar.',
      validVersions,
      expectedTotal,
    };
  }
  // If 2 versions arrived claiming to be v1 and v2, verify they are actually distinct audio files.
  if (validItems.length === 2 && validItems[0].sha256 === validItems[1].sha256) {
    return {
      ok: false,
      status: 422,
      error: 'Las dos versiones recibidas son el mismo audio repetido. Se conservó la canción anterior.',
      validVersions,
      expectedTotal,
    };
  }
  // Validate decodability/duration of EACH version separately so a single bad/short track
  // never discards another valid track the user already paid credits for!
  let usableItems = validItems;
  if (opts.isDecodable) {
    const tmpCheckDir = path.join(dir, `.chk-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(tmpCheckDir, { recursive: true });
    const passed: typeof validItems = [];
    const failedVersions: number[] = [];
    try {
      for (const it of validItems) {
        const tmpCheck = path.join(tmpCheckDir, `v${it.version}.${it.ext}`);
        writeFileAtomicBytes(tmpCheck, it.data);
        if (opts.isDecodable(tmpCheck)) passed.push(it);
        else failedVersions.push(it.version);
      }
    } finally {
      try {
        fs.rmSync(tmpCheckDir, { recursive: true, force: true });
      } catch {}
    }
    if (passed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'Ninguna de las versiones recibidas se pudo decodificar o cubrir la duración necesaria; se conservó la canción anterior.',
        validVersions: [],
        expectedTotal,
      };
    }
    if (failedVersions.length > 0 && !opts.allowIncomplete) {
      return {
        ok: false,
        status: 422,
        error: `La versión ${failedVersions.map((v) => `v${v}`).join(', ')} salió dañada o demasiado corta, pero ${passed.map((v) => `v${v.version}`).join(', ')} sí es válida. Se conservó la canción anterior.`,
        validVersions: passed.map((v) => v.version),
        expectedTotal,
      };
    }
    usableItems = passed;
  }

  if (usableItems.length < expectedTotal && !opts.allowIncomplete) {
    return {
      ok: false,
      status: 422,
      error: `Llegó una pareja incompleta (${usableItems.length} de ${expectedTotal} versiones válidas). Se conservó la canción anterior.`,
      validVersions: usableItems.map((v) => v.version),
      expectedTotal,
    };
  }

  const prevMeta = readHookSongVersionsMeta(dir);
  const pairId = `pair_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const stagedVerFiles: string[] = [];
  const savedVersions: HookSongVersionEntry[] = [];
  const first = usableItems[0];
  const activeName = `musica.${first.ext}`;
  const activeTarget = path.join(dir, activeName);
  const activeTmp = path.join(dir, `musica.tmp.${pairId}.${first.ext}`);
  const backups: Array<{ original: string; backup: string }> = [];
  let metadataCommitted = false;
  let activeInstalled = false;

  try {
    // 1. Stage and verify integrity (size + SHA-256) of every usable version file.
    for (const it of usableItems) {
      const verFile = `musica_v${it.version}_${pairId}.${it.ext}`;
      const verPath = path.join(dir, verFile);
      writeFileAtomicBytes(verPath, it.data);
      const verifyBuf = fs.readFileSync(verPath);
      const verifySha = crypto.createHash('sha256').update(verifyBuf).digest('hex');
      if (verifyBuf.length !== it.data.length || verifySha !== it.sha256) {
        throw new Error(`No se pudo verificar la integridad de la versión ${it.version}.`);
      }
      stagedVerFiles.push(verPath);
      savedVersions.push({ version: it.version, file: verFile, sizeBytes: it.data.length, sha256: it.sha256 });
    }

    // 2. Back up any existing active song (including legacy single-file songs without metadata) before replacing it.
    if (fs.existsSync(activeTarget)) {
      const bakPath = path.join(dir, `musica.bak.${pairId}.${first.ext}`);
      fs.copyFileSync(activeTarget, bakPath);
      backups.push({ original: activeTarget, backup: bakPath });
    }

    // 3. Stage and swap active copy.
    writeFileAtomicBytes(activeTmp, first.data);
    fs.renameSync(activeTmp, activeTarget);
    activeInstalled = true;

    // 4. Commit metadata atomically pointing strictly to existing verified files and active = first.version.
    const meta: HookSongVersionsMeta = {
      pairId,
      ...(opts.orderId ? { orderId: opts.orderId } : {}),
      versions: savedVersions,
      activeVersion: first.version,
      expectedTotal,
      ...(usableItems.length < expectedTotal ? { incomplete: true } : {}),
      at: Date.now(),
    };
    const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
    writeFileAtomicBytes(path.join(dir, HOOK_SONG_VERSIONS_META_NAME), metaBuf);
    metadataCommitted = true;

    // 5. Only AFTER metadata is safely committed, clean up backups & old version files (errors here never roll back).
    for (const b of backups) {
      try {
        if (fs.existsSync(b.backup)) fs.unlinkSync(b.backup);
      } catch {}
    }
    const keepFiles = new Set<string>([activeName, ...savedVersions.map((v) => v.file)]);
    for (const n of HOOK_SONG_ACTIVE_NAMES) {
      if (!keepFiles.has(n) && fs.existsSync(path.join(dir, n))) {
        try {
          fs.unlinkSync(path.join(dir, n));
        } catch {}
      }
    }
    if (prevMeta) {
      for (const old of prevMeta.versions) {
        if (!keepFiles.has(old.file)) {
          try {
            const p = path.join(dir, old.file);
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch {}
        }
      }
    }
    for (const entry of fs.readdirSync(dir)) {
      if (/^musica_v\d+(?:_[a-zA-Z0-9_-]+)?\.(mp3|m4a|wav)$/.test(entry) && !keepFiles.has(entry)) {
        try {
          fs.unlinkSync(path.join(dir, entry));
        } catch {}
      }
    }
    return { ok: true, song: activeName, meta };
  } catch (err: any) {
    // Roll back ONLY when metadata was not committed yet; restore backed-up active song first!
    if (!metadataCommitted) {
      let restoredOriginal = false;
      for (const b of backups) {
        try {
          if (fs.existsSync(b.backup)) {
            fs.renameSync(b.backup, b.original);
            if (b.original === activeTarget) restoredOriginal = true;
          }
        } catch {}
      }
      // Format change (e.g. musica.wav existed, musica.mp3 was installed with no prior mp3 backup):
      // remove the newly installed active file so it does not stay active without committed metadata.
      if (activeInstalled && !restoredOriginal) {
        try {
          if (fs.existsSync(activeTarget)) fs.unlinkSync(activeTarget);
        } catch {}
      }
      try {
        if (fs.existsSync(activeTmp)) fs.unlinkSync(activeTmp);
      } catch {}
      for (const p of stagedVerFiles) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {}
      }
    }
    return {
      ok: false,
      status: 500,
      error: String(err?.message || 'No se pudo guardar la nueva canción; se conservó la anterior.'),
      validVersions,
      expectedTotal,
    };
  }
}

/**
 * Switches the active hook song version only when `expectedPairId` (if supplied) matches the current pair.
 */
export function selectHookSongVersionAtomic(opts: {
  dir: string;
  selectVersion: number;
  expectedPairId?: string;
}):
  | { ok: true; song: string; meta: HookSongVersionsMeta }
  | { ok: false; status: number; error: string } {
  const meta = readHookSongVersionsMeta(opts.dir);
  if (!meta) {
    return { ok: false, status: 404, error: 'No hay versiones guardadas para este gancho.' };
  }
  if (opts.expectedPairId && opts.expectedPairId !== meta.pairId) {
    return {
      ok: false,
      status: 409,
      error: 'La canción cambió antes de elegir versión. Recarga la vista para escuchar la pareja actual.',
    };
  }
  const chosen = meta.versions.find((v) => v.version === opts.selectVersion);
  if (!chosen) {
    return { ok: false, status: 404, error: 'No se encontró esa versión de la canción.' };
  }
  const chosenPath = path.join(opts.dir, chosen.file);
  if (!fs.existsSync(chosenPath)) {
    return { ok: false, status: 404, error: 'El archivo de esa versión no está en disco.' };
  }
  const data = fs.readFileSync(chosenPath);
  const actualSha = crypto.createHash('sha256').update(data).digest('hex');
  if (chosen.sha256 && actualSha !== chosen.sha256) {
    return {
      ok: false,
      status: 409,
      error: 'El archivo de esa versión está dañado o cambió en disco; no se activó.',
    };
  }
  const ext = path.extname(chosenPath).replace(/^\./, '').toLowerCase() || 'mp3';
  const activeName = `musica.${ext}`;
  writeFileAtomicBytes(path.join(opts.dir, activeName), data);
  const nextMeta: HookSongVersionsMeta = { ...meta, activeVersion: opts.selectVersion, at: Date.now() };
  writeFileAtomicBytes(path.join(opts.dir, HOOK_SONG_VERSIONS_META_NAME), Buffer.from(JSON.stringify(nextMeta), 'utf8'));
  for (const n of HOOK_SONG_ACTIVE_NAMES) {
    if (n !== activeName && fs.existsSync(path.join(opts.dir, n))) {
      try {
        fs.unlinkSync(path.join(opts.dir, n));
      } catch {}
    }
  }
  return { ok: true, song: activeName, meta: nextMeta };
}

/**
 * Patches ONLY `music.fromSec` on the freshest hook record, refusing if either the song pair OR the
 * active version changed while analyzing. Never overwrites concurrent edits saved from another device.
 */
export function patchHookMusicStartIfCurrent(opts: {
  latestHook: HookBlock | null;
  currentPairId?: string;
  expectedPairId?: string;
  currentActiveVersion?: number;
  expectedActiveVersion?: number;
  songDurationSec: number;
  naturalEndSec?: number;
}): { changed: boolean; hook: HookBlock | null } {
  if (!opts.latestHook) return { changed: false, hook: null };
  if (opts.expectedPairId && opts.currentPairId && opts.expectedPairId !== opts.currentPairId) {
    return { changed: false, hook: opts.latestHook };
  }
  if (
    opts.expectedActiveVersion != null &&
    opts.currentActiveVersion != null &&
    opts.expectedActiveVersion !== opts.currentActiveVersion
  ) {
    return { changed: false, hook: opts.latestHook };
  }
  const idx = opts.latestHook.audio.findIndex((p) => p.kind === 'music');
  if (idx < 0) return { changed: false, hook: opts.latestHook };
  const playSec = Number(opts.latestHook.audio[idx].durSec) || hookDurationSec(opts.latestHook);
  const nextFrom = pickHookSongStartSec({
    songDurationSec: opts.songDurationSec,
    playSec,
    naturalEndSec: opts.naturalEndSec,
  });
  const nextAudio = opts.latestHook.audio.map((piece, i) =>
    i === idx ? { ...piece, fromSec: nextFrom } : piece
  );
  return { changed: true, hook: { ...opts.latestHook, audio: nextAudio } };
}

const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");

const assTime = (sec: number) => {
  const c = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(c / 360000);
  const m = Math.floor((c % 360000) / 6000);
  const s = Math.floor((c % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`;
};

/** #RRGGBB as an ASS colour (&HBBGGRR&) */
const hexToAssColour = (hex: string): string => {
  const m = String(hex || '').match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  return m ? `&H${m[3]}${m[2]}${m[1]}&`.toUpperCase() : '&HF4F8FA&';
};

/**
 * The gancho's text as an ASS file, in tall condensed capitals: the word in the middle of the frame (small,
 * fading in and out slowly) and the corner labels (a year, top right). With the documentary's design (`look`)
 * both take its poster letters (same capital height, the size for its width), the word its "Papel" colour and
 * the year its "Destacado" colour; without it, exactly the usual look.
 */
export function hookWordsAss(opts: {
  outW: number;
  outH: number;
  words: Array<{ text: string; startSec: number; durSec: number; place?: 'corner' }>;
  look?: { posterFont: string; wordHex: string; yearHex: string } | null;
}): string {
  const { outW, outH } = opts;
  const spacingEm = 0.1;
  const events: string[] = [];
  const lg = docGraphicsFontById('league_gothic');
  const lookFont = opts.look ? docGraphicsFontById(opts.look.posterFont) : undefined;
  const font = lookFont && lg && lookFont.id !== lg.id ? lookFont : null;
  // Same capital height as League Gothic, and how much wider its capitals are
  const capScale = font && lg ? lg.capEm / font.capEm : 1;
  const widthScale = font && lg ? font.wUp / lg.wUp : 1;
  const tag = (hex: string | undefined) =>
    `${font ? `\\fn${font.ass}${font.bold ? '\\b1' : ''}` : ''}${opts.look && hex ? `\\1c${hexToAssColour(hex)}` : ''}`;
  for (const w of opts.words) {
    const text = String(w.text || '').replace(/[{}\\]/g, '').trim();
    if (!text) continue;
    const durMs = Math.max(100, Math.round(w.durSec * 1000));
    if (w.place === 'corner') {
      const size = Math.round(outH * 0.075 * capScale);
      const fade = Math.min(500, Math.round(durMs / 3));
      events.push(
        `Dialogue: 6,${assTime(w.startSec)},${assTime(w.startSec + w.durSec)},GanchoWord,,0,0,0,,` +
          `{\\an9\\pos(${Math.round(outW * 0.955)},${Math.round(outH * 0.06)})${tag(opts.look?.yearHex)}\\fs${size}\\fsp${Math.round(size * 0.14)}\\fad(${fade},${fade})\\blur0.5}${text}`
      );
      continue;
    }
    // League Gothic capitals measure about 0.24 em; 0.28 leaves room for wide letters
    const size = Math.round(
      Math.min(outH * 0.15 * capScale, (outW * 0.6) / (text.length * 0.28 * widthScale + Math.max(0, text.length - 1) * spacingEm))
    );
    const fadeIn = Math.min(700, Math.round(durMs / 3));
    const fadeOut = Math.min(900, Math.round(durMs / 3));
    events.push(
      `Dialogue: 6,${assTime(w.startSec)},${assTime(w.startSec + w.durSec)},GanchoWord,,0,0,0,,` +
        `{\\an5\\pos(${Math.round(outW / 2)},${Math.round(outH * 0.5)})${tag(opts.look?.wordHex)}\\fs${size}\\fsp${Math.round(size * spacingEm)}\\fad(${fadeIn},${fadeOut})\\blur0.6}${text}`
    );
  }
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${outW}`,
    `PlayResY: ${outH}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: GanchoWord,League Gothic,120,&H00F4F8FA,&H00F4F8FA,&H00101010,&H96000000,0,0,0,0,100,100,6,0,1,${Math.max(1, Math.round(outH / 540))},${Math.max(2, Math.round(outH / 360))},5,40,40,40,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

/**
 * The gancho's graph with the channel's logo on top, from its first shot to its last. `edge` (hook.logoEdge) puts a
 * soft dark edge around it, drawn once and repeated; without it the text is the one every gancho has always had.
 */
export function hookGraphWithLogo(
  graph: string,
  o: { input: number; fps: number; totalSec: number; outW: number; xPx: number; yPx: number; win: { startSec: number; endSec: number; fadeInSec: number; fadeOutSec: number }; edge?: boolean }
): string {
  const { win } = o;
  const fadeIn = win.fadeInSec > 0.01 ? `,fade=t=in:st=${win.startSec.toFixed(3)}:d=${win.fadeInSec.toFixed(3)}:alpha=1` : '';
  const fadeOut = `,fade=t=out:st=${Math.max(0, win.endSec - win.fadeOutSec).toFixed(3)}:d=${Math.max(0.04, win.fadeOutSec).toFixed(3)}:alpha=1`;
  const sigma = (o.outW / 1920) * 2.4;
  const pad = o.edge ? 2 * Math.ceil(sigma * 2) : 0;
  const edge = o.edge
    ? `format=rgba,pad=iw+${2 * pad}:ih+${2 * pad}:${pad}:${pad}:color=black@0,split[hlogo][hedge];` +
      `[hedge]colorchannelmixer=rr=0:gg=0:bb=0,gblur=sigma=${sigma.toFixed(2)},colorchannelmixer=aa=1.7[hedged];` +
      `[hedged][hlogo]overlay=0:0:format=rgb,`
    : '';
  return (
    graph.replace('[vout]', '[vnologo]') +
    `;[${o.input}:v]${edge}loop=loop=-1:size=1:start=0,fps=${o.fps},trim=duration=${o.totalSec.toFixed(4)},setpts=PTS-STARTPTS,format=rgba${fadeIn}${fadeOut}[hooklogo]` +
    `;[vnologo][hooklogo]overlay=${Math.round(o.xPx) - pad}:${Math.round(o.yPx) - pad}:format=auto,format=yuv420p[vout]`
  );
}

export interface HookShotSource {
  file: string;
  hasAudio: boolean;
  /** Where a vertical frame looks, 0–1 across and down the scene (0.5 = centre) */
  focusX: number;
  focusY: number;
  /** Shown whole in a vertical frame, with black above and below (a video of the gancho's own has text all over it) */
  whole?: boolean;
}

export interface HookGraphInput {
  hook: HookBlock;
  outW: number;
  outH: number;
  fps: number;
  sourceOf: (clip: number) => HookShotSource | null;
  voiceFile: string;
  musicFile: string;
  sfxFile: string;
  /** Big words (left out = no text) */
  assFile?: string;
  fontsDir?: string;
  /** The spoken lines as subtitles, in the documentary's style (left out = none) */
  captionAssFile?: string;
  musicGain: number;
  sfxGain: number;
  mixGainDb: number;
  /** The gancho's sound for other languages: the voice still makes the music and effects give way exactly as in
   *  the video, but it is not heard (12/07/2026: a 0.1 s silent voice cut the music and effects to 0.1 s, so the
   *  translated audios had no music under the gancho) */
  voiceAsKeyOnly?: boolean;
}

/**
 * The ffmpeg inputs and graph of a gancho: every picture piece cut from its scene's file (or black), joined,
 * with the big words over it; and the sound: the scenes' own sound where a piece asks for it, the voice with
 * a little weight and room, the music ducking under the voice, the effects giving way more gently, and a
 * limiter at -2 dBFS. `audioOnly` builds only the sound (the page's preview and the loudness pass).
 */
export function buildHookFfmpeg(input: HookGraphInput, audioOnly: boolean): { args: string[]; graph: string; maps: string[]; totalSec: number; totalFrames: number } {
  const { hook, outW, outH, fps } = input;
  const starts = hookVideoStarts(hook.video);
  const args: string[] = [];
  const parts: string[] = [];
  let idx = 0;
  const pieceLabels: string[] = [];
  const natLabels: string[] = [];
  let frameCursor = 0;
  // Frames each piece got, to know where the shot before a dissolve stopped in its file
  const pieceFrames: number[] = [];
  // How a scene fills the frame: cut to it, or (a video of the gancho's own, in a vertical frame) shown whole
  const framedAs = (s: HookShotSource, fx: string, fy: string) =>
    s.whole && outH > outW
      ? `scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,`
      : `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH}:'(iw-ow)*${fx}':'(ih-oh)*${fy}',`;
  hook.video.forEach((p, k) => {
    // Frames from the piece's own start and end, so rounding never piles up along the gancho
    const endFrame = Math.round((starts[k] + p.durSec) * fps);
    const frames = Math.max(1, endFrame - frameCursor);
    const startSec = frameCursor / fps;
    frameCursor += frames;
    pieceFrames.push(frames);
    const d = frames / fps;
    const src = p.type === 'clip' && p.clip ? input.sourceOf(p.clip) : null;
    const speed = Math.max(0.25, Math.min(2, Number(p.speed) || 1));
    const fi = Math.min(d, Math.max(0, Number(p.fadeInSec) || 0));
    const fo = Math.min(d, Math.max(0, Number(p.fadeOutSec) || 0));
    const natural = Boolean(src && src.hasAudio && (Number(p.volume) || 0) > 0.001 && Math.abs(speed - 1) < 0.011);
    // A dissolve: the shot before keeps running underneath while this one comes in
    const prev = k > 0 ? hook.video[k - 1] : null;
    const prevSrc = prev && prev.type === 'clip' && prev.clip ? input.sourceOf(prev.clip) : null;
    const mixFrames = src && prevSrc ? Math.min(frames - 1, Math.round(Math.max(0, Number(p.mixInSec) || 0) * fps)) : 0;
    const mix = mixFrames >= 2 ? mixFrames / fps : 0;
    const next = hook.video[k + 1];
    const nextMix = src && next && next.type === 'clip' ? Math.min(d / 2, Math.max(0, Number(next.mixInSec) || 0)) : 0;
    if (!src) {
      if (!audioOnly) parts.push(`color=c=black:s=${outW}x${outH}:r=${fps},trim=end_frame=${frames},format=yuv420p,setsar=1[v${k}]`);
    } else if (!audioOnly || natural) {
      args.push('-ss', Math.max(0, Number(p.fromSec) || 0).toFixed(3), '-t', (d * speed + 0.3).toFixed(3), ...(audioOnly ? ['-vn'] : []), '-i', src.file);
      if (!audioOnly) {
        const fx = Math.max(0, Math.min(1, src.focusX)).toFixed(4);
        const fy = Math.max(0, Math.min(1, src.focusY)).toFixed(4);
        const shot =
          `[${idx}:v]setpts=${Math.abs(speed - 1) > 0.011 ? `${(1 / speed).toFixed(4)}*` : ''}(PTS-STARTPTS),fps=${fps},` +
          `${framedAs(src, fx, fy)}tpad=stop_mode=clone:stop_duration=1,` +
          `trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p`;
        const fades =
          `${fi > 0.02 && !(mix > 0) ? `,fade=t=in:st=0:d=${fi.toFixed(3)}` : ''}` +
          `${fo > 0.02 ? `,fade=t=out:st=${Math.max(0, d - fo).toFixed(3)}:d=${fo.toFixed(3)}` : ''},setsar=1[v${k}]`;
        if (mix > 0 && prev && prevSrc) {
          parts.push(`${shot},setsar=1,settb=AVTB[b${k}]`);
        } else {
          parts.push(`${shot}${fades}`);
        }
      }
      if (natural) {
        const delayMs = Math.round(startSec * 1000);
        parts.push(
          `[${idx}:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `volume=${Math.min(1, Number(p.volume)).toFixed(3)},atrim=0:${d.toFixed(4)},` +
            `afade=t=in:st=0:d=${Math.max(0.03, fi, mix).toFixed(3)},afade=t=out:st=${Math.max(0, d - Math.max(0.06, fo, nextMix)).toFixed(3)}:d=${Math.max(0.06, fo, nextMix).toFixed(3)},` +
            `adelay=${delayMs}|${delayMs}[n${k}]`
        );
        natLabels.push(`[n${k}]`);
      }
      idx++;
      if (!audioOnly && mix > 0 && prev && prevSrc) {
        // The stretch of the shot before that follows its last frame
        const prevSpeed = Math.max(0.25, Math.min(2, Number(prev.speed) || 1));
        const prevEnd = Math.max(0, Number(prev.fromSec) || 0) + (pieceFrames[k - 1] / fps) * prevSpeed;
        const pfx = Math.max(0, Math.min(1, prevSrc.focusX)).toFixed(4);
        const pfy = Math.max(0, Math.min(1, prevSrc.focusY)).toFixed(4);
        args.push('-ss', prevEnd.toFixed(3), '-t', (mix * prevSpeed + 0.3).toFixed(3), '-i', prevSrc.file);
        parts.push(
          `[${idx}:v]setpts=${Math.abs(prevSpeed - 1) > 0.011 ? `${(1 / prevSpeed).toFixed(4)}*` : ''}(PTS-STARTPTS),fps=${fps},` +
            `${framedAs(prevSrc, pfx, pfy)}tpad=stop_mode=clone:stop_duration=2,` +
            `trim=end_frame=${mixFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1,settb=AVTB[t${k}]`,
          `[t${k}][b${k}]xfade=transition=fade:duration=${mix.toFixed(4)}:offset=0,trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p` +
            `${fo > 0.02 ? `,fade=t=out:st=${Math.max(0, d - fo).toFixed(3)}:d=${fo.toFixed(3)}` : ''},setsar=1[v${k}]`
        );
        idx++;
      }
    }
    if (!audioOnly) pieceLabels.push(`[v${k}]`);
  });
  const totalFrames = Math.max(1, frameCursor);
  const total = totalFrames / fps;
  if (!audioOnly) {
    parts.push(`${pieceLabels.join('')}concat=n=${pieceLabels.length}:v=1:a=0[vcat]`);
    const subs: string[] = [];
    if (input.assFile && input.fontsDir) subs.push(`ass='${esc(input.assFile)}':fontsdir='${esc(input.fontsDir)}'`);
    if (input.captionAssFile && input.fontsDir) subs.push(`subtitles=filename='${esc(input.captionAssFile)}':fontsdir='${esc(input.fontsDir)}'`);
    parts.push(`[vcat]${subs.length ? `${subs.join(',')},` : ''}format=yuv420p[vout]`);
  }

  const voiceIdx = idx++;
  const musicIdx = idx++;
  const sfxIdx = idx++;
  args.push('-i', input.voiceFile, '-i', input.musicFile, '-i', input.sfxFile);
  parts.push(
    `[${voiceIdx}:a]aresample=48000,highpass=f=75,equalizer=f=125:t=q:w=0.9:g=2.5,equalizer=f=3100:t=q:w=1.2:g=1.5,` +
      `acompressor=threshold=0.1:ratio=3:attack=6:release=140:makeup=2,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      (input.voiceAsKeyOnly ? `apad,asplit=2[vkey][vkey2]` : `asplit=4[vdry][vkey][vkey2][vsend]`),
    ...(input.voiceAsKeyOnly
      ? []
      : [
          `[vsend]aecho=0.8:0.7:70|113:0.26|0.17,highpass=f=220,lowpass=f=3600,volume=0.5[vwet]`,
          `[vdry][vwet]amix=inputs=2:normalize=0:duration=first[voc]`,
        ]),
    `[${musicIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${input.musicGain.toFixed(3)}[sc0]`,
    `[sc0][vkey]sidechaincompress=threshold=0.012:ratio=8:attack=15:release=600:mix=0.9[scd]`,
    `[${sfxIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${input.sfxGain.toFixed(3)}[fx0]`,
    `[fx0][vkey2]sidechaincompress=threshold=0.03:ratio=3:attack=10:release=250[fx]`
  );
  const mixIn = `${input.voiceAsKeyOnly ? '' : '[voc]'}[scd][fx]${natLabels.join('')}`;
  parts.push(
    `${mixIn}amix=inputs=${(input.voiceAsKeyOnly ? 2 : 3) + natLabels.length}:normalize=0:duration=longest,volume=${input.mixGainDb.toFixed(2)}dB,` +
      `alimiter=limit=0.794:attack=3:release=120:level=disabled,apad,atrim=0:${total.toFixed(4)},` +
      `afade=t=out:st=${Math.max(0, total - 0.25).toFixed(3)}:d=0.25,asetpts=N/SR/TB[aout]`
  );
  return { args, graph: parts.join(';'), maps: audioOnly ? ['[aout]'] : ['[vout]', '[aout]'], totalSec: total, totalFrames };
}
