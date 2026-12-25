// The whole documentary checked before it is exported (12/24/2026). The owner: «mandar a chequear el documental entero
// con Gemini antes de exportar». Gemini reviews every clip on its own while it is made; nobody looked at the whole: the
// clips as they follow one another, the files the export will really take, the frozen tails, the voice it will use.
//
// Part 1, here: the Mac's own check, without rendering anything and without Gemini. It reads the montage as the editor
// would export it (or, without the editor, the montage kept on the Mac), finds every clip's file exactly as the exporter
// finds it, and looks inside the stretch of each file that is used for frozen or black pictures. It writes nothing in
// the documentary's folder and changes no data: the answer is a list for the user («arreglar» / «dejar así»).
//
// In <store>/doc-review: <docId>.tech.json (the last check) and scan-cache.json (what was already measured in each file).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isOfficialIntroShown, isOfficialOutroShown } from '../src/utils/brandClips';

export type ReviewSeverity = 'grave' | 'aviso' | 'info';

export interface ReviewFinding {
  /** stable within one check: the kind and where */
  id: string;
  severity: ReviewSeverity;
  kind: string;
  /** the clip it is about (none for the voice or the switches) */
  clipNumber?: number;
  /** second of the documentary's timeline (the editor's clock, Intro and Outro included) */
  atSec?: number;
  title: string;
  detail: string;
}

/** A clip as the editor sends it for the export (or as the montage kept on the Mac has it). */
export interface ReviewClipIn {
  id?: string;
  clipNumber?: number;
  fileName?: string;
  videoUrl?: string;
  start?: number;
  end?: number;
  durationSec?: number;
  duration?: number;
  trimStart?: number;
  trimEnd?: number;
  sourceDuration?: number;
  speed?: number;
  partLabel?: string;
  opticalFlowUrl?: string;
  originalVideoUrlBeforeSeparation?: string;
}

export const isBrandReviewClip = (c: ReviewClipIn): boolean =>
  Number(c?.clipNumber) === 0 ||
  Number(c?.clipNumber) === 999 ||
  c?.id === 'fixed-doc-intro' ||
  c?.id === 'fixed-doc-outro' ||
  /intro_huellas|outro_huellas/i.test(String(c?.fileName || ''));

/** Copies the editor plays that are never a clip's own file (the exporter skips them too). */
const CACHE_MARKS = ['huellas-preview-cache', '.preview_cache', '.foley_only_cache', '.vocals_cache', '.music_cache', '.vocals_clean_cache', '.music_clean_cache'];

/** The file a served address points to (…/serve-folder-file?filePath=…), or ''. Never a preview or sound copy. */
export function servedFilePath(url: unknown): string {
  const raw = String(url || '');
  if (!raw || /^(data|blob):/i.test(raw)) return '';
  try {
    const u = new URL(raw, 'http://localhost:4200');
    const f = u.searchParams.get('filePath') || '';
    if (!f || !path.isAbsolute(f)) return '';
    if (CACHE_MARKS.some((m) => f.includes(m))) return '';
    return f;
  } catch {
    return '';
  }
}

/** The clip's own file as the editor shows it (before a sound separation replaced its address), or ''. */
export function editorFileOf(clip: ReviewClipIn): string {
  return servedFilePath(clip.originalVideoUrlBeforeSeparation) || servedFilePath(clip.videoUrl);
}

/**
 * The slow-motion file made for the clip (optical flow) that the 16:9 export takes instead of the clip's own, or ''
 * (the same rule as render-ffmpeg: in .optical_flow_cache only the «_of3»/«_of4» ones).
 */
export function opticalFlowFileOf(clip: ReviewClipIn, exists: (p: string) => boolean): string {
  try {
    if (!clip.opticalFlowUrl) return '';
    const f = new URL(String(clip.opticalFlowUrl), 'http://localhost:4200').searchParams.get('filePath') || '';
    if (!f || !exists(f) || f.includes('.foley_only_cache') || f.includes('_foley_')) return '';
    if (f.includes('.optical_flow_cache') && !/_of[34]/.test(f)) return '';
    return f;
  } catch {
    return '';
  }
}

/** Seconds each clip takes on the timeline, and where it starts (the editor's own numbers when it sent them). */
export function reviewTimeline(clips: ReviewClipIn[]): Array<{ start: number; end: number; dur: number }> {
  let clock = 0;
  return clips.map((c) => {
    const dur = Math.max(0, Number(c.durationSec ?? c.duration) || 0);
    const hasOwn = Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)) && Number(c.end) > Number(c.start);
    const start = hasOwn ? Number(c.start) : clock;
    const end = hasOwn ? Number(c.end) : clock + dur;
    clock = end;
    return { start, end, dur: end - start };
  });
}

export interface DirLister {
  exists: (p: string) => boolean;
  list: (dir: string) => string[];
  mtimeMs: (p: string) => number;
}

export const realDirLister: DirLister = {
  exists: (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },
  list: (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  },
  mtimeMs: (p) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  },
};

/**
 * The file the editor really plays for that address. When the file is gone (a clip regenerated under a new name) the
 * app's file route (/api/flow/serve-folder-file in server.ts) plays «<name>_4K», «<name>_Broll_4K», else the first file
 * of the folder, in its listing order, numbered like it and ending in _4K. '' when it finds none. (The Video 33 test,
 * 12/24/2026: nine clips regenerated on 12/06 kept their old names in the montage; editor and export both play the new
 * file, so that is no «other file».)
 */
export function editorShownFile(file: string, fsl: DirLister = realDirLister): string {
  if (!file) return '';
  if (fsl.exists(file)) return file;
  const ext = path.extname(file);
  if (!/^\.(?:mp4|mov|webm)$/i.test(ext)) return '';
  const dir = path.dirname(file);
  const baseNoExt = path
    .basename(file, ext)
    .replace(/[_\-](?:(?:broll|1080p|720p|2k|hd)[_\-])?4k$/i, '')
    .replace(/[_\-](?:1080p|720p|2k|hd)$/i, '');
  for (const cand of [path.join(dir, `${baseNoExt}_4K${ext}`), path.join(dir, `${baseNoExt}_Broll_4K${ext}`)]) {
    if (fsl.exists(cand)) return cand;
  }
  const mNum = path.basename(file).match(/^(?:(?:clip|broll|b[\-_]?roll|video|scene|escena)[_\-\s.]*)?0*(\d+)[_\-\s.(]/i);
  if (!mNum) return '';
  const re4k = new RegExp(`^0*${parseInt(mNum[1], 10)}_.*(?:_Broll)?_4K\\.(?:mp4|mov|webm)$`, 'i');
  // (the route's own rule for files being written or downloaded)
  const transient = (name: string) =>
    !name || /^(?:\.|_|~incoming_)/.test(name) || /\.(?:tmp|part|crdownload|download)(?:\.(?:mp4|webm|mov|jpg|jpeg|png|webp))?$/i.test(name);
  const hit = fsl.list(dir).find((name) => !transient(name) && re4k.test(name));
  return hit ? path.join(dir, hit) : '';
}

/**
 * The file the export will take for this clip: the very order of render-ffmpeg in server.ts (the name kept with the
 * clip in 05_Clips_Video, the folder, Clips_Aprobados; then the newest file with the clip's number, «_4K» first; then
 * the editor's own address). '' when it finds none.
 */
export function exportSourceFor(
  clip: ReviewClipIn,
  index: number,
  root: string,
  fsl: DirLister = realDirLister,
  filesAreNumbered = true
): string {
  const dirs = [path.join(root, '05_Clips_Video'), root, path.join(root, 'Clips_Aprobados')];
  const fileName = clip.fileName || `${String(clip.clipNumber || index + 1).padStart(2, '0')}_Clip.mp4`;
  for (const d of dirs) {
    const p = path.join(d, fileName);
    if (fsl.exists(p)) return p;
  }
  const num = Number(clip.clipNumber || index + 1);
  const prefix = !filesAreNumbered ? null : new RegExp(`^(?:(?:clip|broll|b[\\-_]?roll|video)[_\\-\\s.]*)?0*${num}[_\\-\\s.]`, 'i');
  for (const d of prefix ? dirs : []) {
    if (!fsl.exists(d)) continue;
    const matches = fsl
      .list(d)
      .filter((f) => prefix!.test(f) && /\.(mp4|mov|webm)$/i.test(f))
      .sort((a, b) => {
        const a4k = /[_\-]4k\.(mp4|mov|webm)$/i.test(a) ? 1 : 0;
        const b4k = /[_\-]4k\.(mp4|mov|webm)$/i.test(b) ? 1 : 0;
        if (b4k !== a4k) return b4k - a4k;
        return fsl.mtimeMs(path.join(d, b)) - fsl.mtimeMs(path.join(d, a));
      });
    if (matches.length) return path.join(d, matches[0]);
  }
  const own = servedFilePath(clip.videoUrl);
  return own && fsl.exists(own) ? own : '';
}

// ---------------------------------------------------------------- frozen and black pictures
export interface PictureScan {
  /** seconds from the start of the scanned stretch */
  freezes: Array<{ start: number; end: number }>;
  blacks: Array<{ start: number; end: number }>;
}

/** What ffmpeg's freezedetect and blackdetect said, read from its log (times from the start of the stretch). */
export function parsePictureScan(stderr: string, stretchSec: number): PictureScan {
  const freezes: Array<{ start: number; end: number }> = [];
  const blacks: Array<{ start: number; end: number }> = [];
  let open: number | null = null;
  for (const line of String(stderr || '').split(/\r?\n/)) {
    const fs1 = line.match(/freeze_start:\s*(-?[\d.]+)/);
    if (fs1) {
      open = Math.max(0, Number(fs1[1]));
      continue;
    }
    const fe = line.match(/freeze_end:\s*(-?[\d.]+)/);
    if (fe && open !== null) {
      freezes.push({ start: open, end: Math.min(stretchSec, Math.max(open, Number(fe[1]))) });
      open = null;
      continue;
    }
    const bl = line.match(/black_start:\s*(-?[\d.]+)\s+black_end:\s*(-?[\d.]+)/);
    if (bl) blacks.push({ start: Math.max(0, Number(bl[1])), end: Math.min(stretchSec, Number(bl[2])) });
  }
  // a freeze still going when the stretch ended has no end line
  if (open !== null) freezes.push({ start: open, end: stretchSec });
  return { freezes, blacks };
}

/** ffmpeg's arguments to look for frozen and black pictures inside [from, from + seconds] of a file. */
export function pictureScanArgs(file: string, from: number, seconds: number): string[] {
  return [
    '-hide_banner', '-nostdin', '-nostats',
    // (the Mac's video engine decodes the 4K file; ffmpeg falls back to the processor by itself when it cannot)
    ...(process.platform === 'darwin' ? ['-hwaccel', 'videotoolbox'] : []),
    '-ss', Math.max(0, from).toFixed(3),
    '-t', Math.max(0.2, seconds).toFixed(3),
    '-i', file,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    // 8 pictures a second are enough to see half a second without motion; small, so it costs little
    '-vf', 'fps=8,scale=320:-2,freezedetect=n=-60dB:d=0.4,blackdetect=d=0.25:pix_th=0.10:picture_black_ratio_th=0.98',
    '-f', 'null', '-',
  ];
}

// ---------------------------------------------------------------- the findings
export interface ClipProbe {
  index: number;
  clipNumber: number;
  /** the file the export takes ('' = none) */
  exportFile: string;
  /** the file the editor shows ('' = unknown, or none) */
  editorFile: string;
  /** the montage's own file, when it is gone (the editor then plays editorFile in its place) */
  editorFileGone?: string;
  /** its content is only in iCloud */
  onlyInIcloud: boolean;
  /** length of the export's file (0 = unknown) */
  fileSec: number;
  usedFrom: number;
  usedTo: number;
  scan: PictureScan | null;
}

export interface TechInput {
  /** what the editor says the export still needs (its own list, before any file is opened) */
  missing?: string[];
  clips: ReviewClipIn[];
  probes: ClipProbe[];
  voice: { file: string; seconds: number; onlyInIcloud?: boolean } | null;
  /** where the voice starts on the timeline (only the editor knows it; null = not checked) */
  voiceStartSec: number | null;
  captionsOn: boolean;
  introShown: boolean;
  outroShown: boolean;
}

const mmss = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const round1 = (n: number) => Math.round(n * 10) / 10;
const nfc = (p: string) => String(p || '').normalize('NFC');

/** What the user is told. Pure: everything measured comes in `input`. */
export function buildTechFindings(input: TechInput): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  const add = (f: ReviewFinding) => {
    if (!out.some((x) => x.id === f.id)) out.push(f);
  };
  const tl = reviewTimeline(input.clips);
  const body = input.clips.map((c, i) => ({ c, i })).filter(({ c }) => !isBrandReviewClip(c));

  for (const m of (input.missing || []).slice(0, 20)) {
    const what = String(m || '').trim();
    if (what) add({ id: `export-missing-${what.slice(0, 60)}`, severity: 'grave', kind: 'export', title: `Falta para exportar: ${what.slice(0, 160)}`, detail: 'El editor no deja exportar sin esto.' });
  }
  // the switches that change the video itself
  if (input.captionsOn) {
    add({ id: 'captions-on', severity: 'grave', kind: 'switch', title: 'Subtítulos encendidos', detail: 'Quedarían escritos dentro de la imagen y no se podrían quitar después (en YouTube van los subtítulos de cada idioma).' });
  }
  if (input.introShown) add({ id: 'intro-on', severity: 'aviso', kind: 'switch', title: 'Intro encendida', detail: 'Se añaden sus 8 segundos al video.' });
  if (input.outroShown) add({ id: 'outro-on', severity: 'aviso', kind: 'switch', title: 'Outro encendido', detail: 'Se añaden sus 8 segundos al final del video.' });

  // numbers used twice
  const seenNumber = new Map<number, number>();
  for (const { c } of body) {
    const n = Number(c.clipNumber);
    if (!Number.isFinite(n) || c.partLabel) continue;
    seenNumber.set(n, (seenNumber.get(n) || 0) + 1);
  }
  for (const [n, times] of seenNumber) {
    if (times > 1) add({ id: `number-twice-${n}`, severity: 'aviso', kind: 'montage', clipNumber: n, title: `El número ${n} está ${times} veces`, detail: 'Dos clips con el mismo número: la exportación busca el archivo por número y puede tomar el mismo para los dos.' });
  }

  const byIndex = new Map(input.probes.map((p) => [p.index, p]));
  let prevFile = '';
  let prevNumber = 0;
  for (const { c, i } of body) {
    const p = byIndex.get(i);
    const n = Number(c.clipNumber) || 0;
    const at = tl[i]?.start ?? 0;
    if (!p) continue;
    const tag = path.basename(p.exportFile || String(c.fileName || '')).normalize('NFC');
    if (!p.exportFile) {
      add({ id: `missing-${n}-${tag}`, severity: 'grave', kind: 'file', clipNumber: n, atSec: at, title: `Clip ${n}: sin archivo`, detail: `La exportación no encuentra su video (${c.fileName || 'sin nombre'}) en 05_Clips_Video ni por su número.` });
      prevFile = '';
      continue;
    }
    if (p.editorFileGone && !p.editorFile) {
      add({
        id: `editor-missing-${n}-${tag}`,
        severity: 'grave',
        kind: 'file',
        clipNumber: n,
        atSec: at,
        title: `Clip ${n}: el editor no encuentra su video`,
        detail: `El montaje guarda «${path.basename(p.editorFileGone)}», que ya no está, y no hay otro con su número terminado en _4K; la exportación tomaría «${path.basename(p.exportFile)}».`,
      });
    } else if (p.editorFile && nfc(p.editorFile) !== nfc(p.exportFile)) {
      add({
        id: `other-file-${n}-${tag}`,
        severity: 'grave',
        kind: 'file',
        clipNumber: n,
        atSec: at,
        title: `Clip ${n}: la exportación usaría otro archivo`,
        detail: `El editor muestra «${path.basename(p.editorFile)}», pero la exportación tomaría «${path.basename(p.exportFile)}».`,
      });
    } else if (p.editorFileGone) {
      add({
        id: `replaced-${n}-${tag}`,
        severity: 'info',
        kind: 'file',
        clipNumber: n,
        atSec: at,
        title: `Clip ${n}: clip regenerado`,
        detail: `El montaje guarda «${path.basename(p.editorFileGone)}», que ya no está; el editor y la exportación usan el nuevo, «${path.basename(p.exportFile)}».`,
      });
    }
    if (p.onlyInIcloud) {
      add({ id: `icloud-${n}-${tag}`, severity: 'aviso', kind: 'file', clipNumber: n, atSec: at, title: `Clip ${n}: solo en iCloud`, detail: `«${path.basename(p.exportFile)}» no está descargado en la Mac: ábrelo una vez en el Finder antes de exportar.` });
    }
    if (prevFile && nfc(prevFile) === nfc(p.exportFile)) {
      add({ id: `same-file-${n}-${tag}`, severity: 'aviso', kind: 'montage', clipNumber: n, atSec: at, title: `Clips ${prevNumber} y ${n}: el mismo video seguido`, detail: `Los dos toman «${path.basename(p.exportFile)}».` });
    }
    prevFile = p.exportFile;
    prevNumber = n;

    const slot = tl[i]?.dur || 0;
    const used = Math.max(0, p.usedTo - p.usedFrom);
    const screenPerSource = used > 0.05 ? slot / used : 1;
    if (p.fileSec > 0 && p.usedTo > p.fileSec + 0.15) {
      const short = (p.usedTo - p.fileSec) * screenPerSource;
      add({
        id: `past-end-${n}-${tag}`,
        severity: short >= 1 ? 'grave' : 'aviso',
        kind: 'picture',
        clipNumber: n,
        atSec: at + Math.max(0, (p.fileSec - p.usedFrom) * screenPerSource),
        title: `Clip ${n}: el tramo pasa del final del archivo`,
        detail: `Se usa hasta el segundo ${round1(p.usedTo)} y el archivo dura ${round1(p.fileSec)} s: unos ${round1(short)} s de imagen quieta.`,
      });
    }
    if (screenPerSource > 1.8 && used > 0.05) {
      add({ id: `slow-${n}-${tag}`, severity: 'info', kind: 'picture', clipNumber: n, atSec: at, title: `Clip ${n}: cámara lenta fuerte`, detail: `${round1(used)} s del video estirados a ${round1(slot)} s (×${round1(screenPerSource)}).` });
    }
    const scan = p.scan;
    if (!scan || used <= 0.05) continue;
    for (const fz of scan.freezes) {
      const lenSrc = Math.max(0, fz.end - fz.start);
      // (a black stretch is also a frozen one: it is told once, as black)
      const blackInside = scan.blacks.reduce((sum, bk) => sum + Math.max(0, Math.min(bk.end, fz.end) - Math.max(bk.start, fz.start)), 0);
      if (lenSrc > 0 && blackInside >= lenSrc * 0.8) continue;
      const lenScreen = lenSrc * screenPerSource;
      const where = at + fz.start * screenPerSource;
      if (lenSrc >= used * 0.85) {
        add({ id: `still-${n}-${tag}`, severity: 'info', kind: 'picture', clipNumber: n, atSec: at, title: `Clip ${n}: imagen fija todo el clip`, detail: '¿Es una lámina, un rótulo o una cámara quieta a propósito? Si no, el video no se mueve.' });
        continue;
      }
      const atEnd = fz.end >= used - 0.15;
      const atStart = fz.start <= 0.1;
      if ((atEnd && lenScreen >= 0.4) || (atStart && lenScreen >= 0.6) || lenScreen >= 0.8) {
        add({
          id: `freeze-${n}-${tag}-${Math.round(fz.start * 10)}`,
          severity: lenScreen >= 1.5 ? 'grave' : 'aviso',
          kind: 'picture',
          clipNumber: n,
          atSec: where,
          title: `Clip ${n}: imagen congelada ${round1(lenScreen)} s${atEnd ? ' al final' : atStart ? ' al principio' : ''}`,
          detail: `En el ${mmss(where)} del documental la imagen deja de moverse durante ${round1(lenScreen)} s.`,
        });
      }
    }
    for (const bk of scan.blacks) {
      const lenScreen = Math.max(0, bk.end - bk.start) * screenPerSource;
      if (lenScreen < 0.25) continue;
      const where = at + bk.start * screenPerSource;
      add({
        id: `black-${n}-${tag}-${Math.round(bk.start * 10)}`,
        severity: lenScreen >= 1 ? 'grave' : 'aviso',
        kind: 'picture',
        clipNumber: n,
        atSec: where,
        title: `Clip ${n}: imagen en negro ${round1(lenScreen)} s`,
        detail: `En el ${mmss(where)} del documental.`,
      });
    }
  }

  // the voice the export will take, and where it ends
  if (!input.voice || !input.voice.file) {
    add({ id: 'voice-missing', severity: 'grave', kind: 'voice', title: 'Sin voz narrativa', detail: 'La exportación no encuentra la voz del documental en 02_Audio.' });
  } else {
    const name = path.basename(input.voice.file).normalize('NFC');
    if (input.voice.onlyInIcloud) {
      add({ id: 'voice-icloud', severity: 'aviso', kind: 'voice', title: 'La voz está solo en iCloud', detail: `«${name}» no está descargada en la Mac: no se midió. Ábrela una vez en el Finder antes de exportar.` });
    }
    if (/(?:canci[oó_]n|song|suno|tr[aá_]iler|teaser|gancho|hook)/i.test(name)) {
      add({ id: 'voice-name', severity: 'grave', kind: 'voice', title: 'La voz elegida no parece la narración', detail: `La exportación tomaría «${name}».` });
    }
    const lastBody = body.length ? tl[body[body.length - 1].i] : null;
    if (input.voiceStartSec !== null && lastBody && input.voice.seconds > 0) {
      const voiceEnd = input.voiceStartSec + input.voice.seconds;
      const tail = lastBody.end - voiceEnd;
      if (tail < -0.2) {
        add({ id: 'voice-past-picture', severity: 'grave', kind: 'voice', atSec: lastBody.end, title: 'La voz sigue cuando ya no hay imagen', detail: `La voz acaba en el ${mmss(voiceEnd)} y el último clip en el ${mmss(lastBody.end)} (${round1(-tail)} s después).` });
      } else if (tail < 1.9) {
        add({ id: 'voice-tail', severity: 'aviso', kind: 'voice', atSec: voiceEnd, title: `La voz acaba ${round1(Math.max(0, tail))} s antes del final`, detail: 'Lo pedido son al menos 2 s de imagen después de la última palabra.' });
      }
    }
  }

  const rank: Record<ReviewSeverity, number> = { grave: 0, aviso: 1, info: 2 };
  return out.sort((a, b) => (a.atSec ?? -1) - (b.atSec ?? -1) || rank[a.severity] - rank[b.severity]);
}

// ---------------------------------------------------------------- running it
const TASKPOLICY = '/usr/sbin/taskpolicy';

/**
 * Subtitles written on the 16:9 picture: the editor's own rule (resolveDocCaptionsOn in components/CapCutEditor.tsx,
 * which the server cannot import): off unless turned on by hand, and on in a locked (finished) documentary.
 */
export function captionsOn16x9(doc: any): boolean {
  const c: Record<string, any> = doc?.promptConfig || {};
  if (c.CAPTIONS_ON_16X9 === 'YES') return true;
  if (c.CAPTIONS_ON_16X9 === 'NO') return false;
  return c.PRODUCTION_LOCKED === 'YES';
}

/** How low a program of the review runs: in the Mac's background (taskpolicy -b, the default) or at utility priority
 * (taskpolicy -c utility), about five times faster (12/24/2026: 1.9 s against 9.8 s a clip's scan), only while the
 * Mac has nothing else heavy (no export, no production, a low load). */
export type RunPriority = 'background' | 'utility';

/** A program at the Mac's background priority (taskpolicy -b, or -c utility when asked), stopped when asked. Never throws. */
export function runLow(bin: string, args: string[], timeoutMs: number, shouldStop?: () => boolean, priority: RunPriority = 'background'): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const low = process.platform === 'darwin' && fs.existsSync(TASKPOLICY);
    let proc: ReturnType<typeof spawn>;
    try {
      const policy = priority === 'utility' ? ['-c', 'utility'] : ['-b'];
      proc = low ? spawn(TASKPOLICY, [...policy, bin, ...args], { stdio: ['ignore', 'ignore', 'pipe'] }) : spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      resolve({ code: 127, stderr: '' });
      return;
    }
    let stderr = '';
    let done = false;
    const end = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      clearInterval(stopTimer);
      resolve({ code, stderr });
    };
    const kill = () => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    };
    const killTimer = setTimeout(() => {
      kill();
      end(124);
    }, timeoutMs);
    const stopTimer = setInterval(() => {
      if (shouldStop?.()) {
        kill();
        end(130);
      }
    }, 500);
    proc.stderr?.on('data', (d) => {
      if (stderr.length < 400_000) stderr += String(d);
    });
    proc.on('error', () => end(127));
    proc.on('close', (code) => end(code ?? 1));
  });
}

/** Length of a media file in seconds (0 = unknown). */
export async function mediaSeconds(ffmpeg: string, file: string, shouldStop?: () => boolean): Promise<number> {
  const r = await runLow(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], 60_000, shouldStop);
  const m = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

export interface TechDeps {
  storeDir: string;
  /** where the montages are kept (data/editor-montages) */
  montagesDir: string;
  ffmpegPath: () => string;
  peekDoc: (docId: string) => any | null;
  resolveDocFolder: (doc: any) => string;
  /** the voice file the exporter takes in that folder ('' = none) */
  pickVoiceFileIn: (dir: string) => string;
  /** false for a folder whose clip files carry no numbers (a CapCut import): the exporter never looks them up by number */
  filesAreNumbered?: (root: string) => boolean;
  /** a 720p preview copy of that file that is already made ('' = none): scanned instead of the 4K original */
  previewCopyOf?: (file: string) => string;
  /** true while the Mac has nothing else heavy (no export, no production, a low load): that clip's scan then runs at
   * utility priority instead of the background (asked again before every clip) */
  utilityOk?: () => boolean;
  /** (tests) the documentary's switches; by default the same rules as the editor's */
  captionsOn?: (doc: any) => boolean;
  introShown?: (doc: any) => boolean;
  outroShown?: (doc: any) => boolean;
  log?: (line: string) => void;
}

export interface TechRun {
  docId: string;
  startedAt: number;
  step: string;
  done: number;
  total: number;
  cancelled: boolean;
}

export interface TechResult {
  ok: boolean;
  docId: string;
  at: number;
  tookMs: number;
  /** where the clips came from: the editor (as it would export) or the montage kept on the Mac */
  source: 'editor' | 'montaje';
  montageAt: number;
  clips: number;
  scanned: number;
  findings: ReviewFinding[];
  counts: Record<ReviewSeverity, number>;
  error?: string;
}

type ScanCache = Record<string, { at: number; fileSec: number; scan: PictureScan | null }>;

export function createTechReview(deps: TechDeps) {
  const dir = path.join(deps.storeDir, 'doc-review');
  const log = deps.log || ((l: string) => console.log(l));
  const resultFile = (docId: string) => path.join(dir, `${docId.replace(/[^a-zA-Z0-9_-]/g, '')}.tech.json`);
  const cacheFile = path.join(dir, 'scan-cache.json');
  let running: TechRun | null = null;

  const readCache = (): ScanCache => {
    try {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {};
    } catch {
      return {};
    }
  };
  const writeJson = (file: string, data: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  };
  const writeCache = (cache: ScanCache) => {
    // the newest 6000 measurements
    const keys = Object.keys(cache).sort((a, b) => cache[b].at - cache[a].at);
    const kept: ScanCache = {};
    for (const k of keys.slice(0, 6000)) kept[k] = cache[k];
    try {
      writeJson(cacheFile, kept);
    } catch {}
  };

  const lastResult = (docId: string): TechResult | null => {
    try {
      return JSON.parse(fs.readFileSync(resultFile(docId), 'utf8'));
    } catch {
      return null;
    }
  };

  const savedMontage = (docId: string): { clips: ReviewClipIn[]; montageAt: number } | null => {
    try {
      const safe = docId.replace(/[^a-zA-Z0-9_-]/g, '');
      const data = JSON.parse(fs.readFileSync(path.join(deps.montagesDir, `${safe}.json`), 'utf8'));
      return Array.isArray(data?.clips) && data.clips.length ? { clips: data.clips, montageAt: Number(data.montageAt) || 0 } : null;
    } catch {
      return null;
    }
  };

  /** Starts a check; the answer comes from GET (lastResult) when it ends. */
  const start = (o: { docId: string; clips?: ReviewClipIn[]; voiceStartSec?: number | null; montageAt?: number; missing?: string[] }): { ok: true } | { ok: false; status: number; error: string } => {
    if (running) return { ok: false, status: 409, error: `Ya se está revisando ${running.docId === o.docId ? 'este documental' : 'otro documental'}: van de uno en uno.` };
    const doc = deps.peekDoc(o.docId);
    if (!doc) return { ok: false, status: 404, error: 'No se encontró el documental.' };
    let root = '';
    try {
      root = deps.resolveDocFolder(doc);
    } catch {}
    if (!root || !fs.existsSync(path.join(root, '05_Clips_Video'))) return { ok: false, status: 404, error: 'No se encontró la carpeta del documental (con 05_Clips_Video) en esta Mac.' };
    const fromEditor = Array.isArray(o.clips) && o.clips.length > 0;
    const kept = fromEditor ? null : savedMontage(o.docId);
    const clips = (fromEditor ? o.clips! : kept?.clips || []).slice(0, 1200);
    if (!clips.length) return { ok: false, status: 409, error: 'Este documental no tiene montaje guardado en la Mac: ábrelo una vez en el editor.' };
    const run: TechRun = { docId: o.docId, startedAt: Date.now(), step: 'archivos', done: 0, total: clips.length, cancelled: false };
    running = run;
    void (async () => {
      let result: TechResult;
      try {
        result = await check(run, doc, root, clips, {
          source: fromEditor ? 'editor' : 'montaje',
          montageAt: Number(o.montageAt) || kept?.montageAt || 0,
          voiceStartSec: fromEditor && Number.isFinite(Number(o.voiceStartSec)) ? Number(o.voiceStartSec) : null,
          missing: Array.isArray(o.missing) ? o.missing.map((x) => String(x || '')).filter(Boolean) : [],
        });
      } catch (e: any) {
        result = { ok: false, docId: o.docId, at: Date.now(), tookMs: Date.now() - run.startedAt, source: fromEditor ? 'editor' : 'montaje', montageAt: 0, clips: clips.length, scanned: 0, findings: [], counts: { grave: 0, aviso: 0, info: 0 }, error: String(e?.message || e).slice(0, 300) };
      } finally {
        running = null;
      }
      try {
        writeJson(resultFile(o.docId), result);
      } catch {}
      log(`[Revisión] ${o.docId}: repaso técnico ${result.ok ? `${result.counts.grave} graves, ${result.counts.aviso} avisos, ${result.counts.info} notas (${Math.round(result.tookMs / 1000)} s)` : `sin terminar: ${result.error}`}`);
    })();
    return { ok: true };
  };

  const check = async (
    run: TechRun,
    doc: any,
    root: string,
    clips: ReviewClipIn[],
    o: { source: 'editor' | 'montaje'; montageAt: number; voiceStartSec: number | null; missing: string[] }
  ): Promise<TechResult> => {
    const ffmpeg = deps.ffmpegPath();
    const stop = () => run.cancelled;
    const cache = readCache();
    const probes: ClipProbe[] = [];
    let numbered = true;
    try {
      numbered = deps.filesAreNumbered ? deps.filesAreNumbered(root) : true;
    } catch {}
    let scanned = 0;
    for (let i = 0; i < clips.length; i++) {
      if (stop()) throw new Error('Cancelada.');
      const c = clips[i];
      run.done = i;
      if (isBrandReviewClip(c)) continue;
      // (the clip's own file: a slow-motion file made from it is the same picture, never «another file»)
      const exportFile = exportSourceFor(c, i, root, realDirLister, numbered);
      const editorAddr = editorFileOf(c);
      const editorFile = editorShownFile(editorAddr, realDirLister);
      const editorFileGone = editorAddr && !realDirLister.exists(editorAddr) ? editorAddr : '';
      let onlyInIcloud = false;
      let fileSec = 0;
      let scan: PictureScan | null = null;
      const usedFrom = Math.max(0, Number(c.trimStart) || 0);
      let usedTo = Number(c.trimEnd);
      if (exportFile) {
        let st: fs.Stats | null = null;
        try {
          st = fs.statSync(exportFile);
        } catch {}
        onlyInIcloud = Boolean(st && st.blocks === 0 && st.size > 0);
        if (!(usedTo > usedFrom)) usedTo = Number(c.sourceDuration) || 0;
        // a file iCloud took away is never read here: reading it would make macOS download it now
        if (st && !onlyInIcloud) {
          const key = `${exportFile}|${st.size}|${Math.round(st.mtimeMs)}|${usedFrom.toFixed(2)}|${usedTo.toFixed(2)}`;
          const hit = cache[key];
          if (hit) {
            fileSec = hit.fileSec;
            scan = hit.scan;
            if (!(usedTo > usedFrom)) usedTo = fileSec;
          } else {
            run.step = `clip ${c.clipNumber ?? i + 1}`;
            fileSec = await mediaSeconds(ffmpeg, exportFile, stop);
            if (!(usedTo > usedFrom)) usedTo = fileSec;
            const scanTo = fileSec > 0 ? Math.min(usedTo, fileSec) : usedTo;
            if (scanTo - usedFrom > 0.2) {
              // the preview copy says the same about motion and costs a fraction of the 4K file
              const copy = deps.previewCopyOf?.(exportFile) || '';
              const priority: RunPriority = deps.utilityOk?.() ? 'utility' : 'background';
              const r = await runLow(ffmpeg, pictureScanArgs(copy || exportFile, usedFrom, scanTo - usedFrom), 180_000, stop, priority);
              if (stop()) throw new Error('Cancelada.');
              if (r.code === 0) {
                scan = parsePictureScan(r.stderr, scanTo - usedFrom);
                scanned++;
              }
            }
            cache[key] = { at: Date.now(), fileSec, scan };
            if (scanned % 10 === 0) writeCache(cache);
          }
        }
      }
      probes.push({ index: i, clipNumber: Number(c.clipNumber) || 0, exportFile, editorFile, editorFileGone, onlyInIcloud, fileSec, usedFrom, usedTo: usedTo > usedFrom ? usedTo : fileSec, scan });
    }
    writeCache(cache);
    run.done = clips.length;
    run.step = 'voz';
    let voice: { file: string; seconds: number; onlyInIcloud?: boolean } | null = null;
    for (const d of ['02_Audio', 'Audio', '']) {
      const folder = d ? path.join(root, d) : root;
      const name = fs.existsSync(folder) ? deps.pickVoiceFileIn(folder) : '';
      if (name) {
        const file = path.join(folder, name);
        let inIcloud = false;
        try {
          const vst = fs.statSync(file);
          inIcloud = vst.blocks === 0 && vst.size > 0;
        } catch {}
        voice = { file, seconds: inIcloud ? 0 : await mediaSeconds(ffmpeg, file, stop), onlyInIcloud: inIcloud };
        break;
      }
    }
    const findings = buildTechFindings({
      missing: o.missing,
      clips,
      probes,
      voice,
      voiceStartSec: o.voiceStartSec,
      captionsOn: (deps.captionsOn || captionsOn16x9)(doc),
      introShown: (deps.introShown || isOfficialIntroShown)(doc),
      outroShown: (deps.outroShown || isOfficialOutroShown)(doc),
    });
    const counts: Record<ReviewSeverity, number> = { grave: 0, aviso: 0, info: 0 };
    for (const f of findings) counts[f.severity]++;
    return { ok: true, docId: run.docId, at: Date.now(), tookMs: Date.now() - run.startedAt, source: o.source, montageAt: o.montageAt, clips: clips.length, scanned, findings, counts };
  };

  return {
    start,
    status: (docId: string) => ({
      running: running ? { docId: running.docId, step: running.step, done: running.done, total: running.total, startedAt: running.startedAt, thisDoc: running.docId === docId } : null,
      last: lastResult(docId),
    }),
    cancel: () => {
      if (!running) return false;
      running.cancelled = true;
      return true;
    },
  };
}

export type TechReview = ReturnType<typeof createTechReview>;

// ---------------------------------------------------------------- the light copy and the user's marks
const safeId = (docId: string) => String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'sin-id';

/** Where the light copy of a documentary's montage is kept (render-ffmpeg writes it there in its «reviewCopy» mode). */
export function reviewCopyPathFor(storeDir: string, docId: string): string {
  const dir = path.join(storeDir, 'doc-review');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return path.join(dir, `${safeId(docId)}.copia.mp4`);
}

export type ReviewMark = 'arreglar' | 'dejar';
export type ReviewMarks = Record<string, { mark: ReviewMark; at: number }>;

const marksFile = (storeDir: string, docId: string) => path.join(storeDir, 'doc-review', `${safeId(docId)}.marcas.json`);

/** What the user decided about each finding («arreglar» / «dejar así»), by the finding's id. */
export function readMarks(storeDir: string, docId: string): ReviewMarks {
  try {
    const data = JSON.parse(fs.readFileSync(marksFile(storeDir, docId), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/** One finding marked, or its mark taken away (''). */
export function writeMark(storeDir: string, docId: string, findingId: string, mark: ReviewMark | ''): ReviewMarks {
  const marks = readMarks(storeDir, docId);
  const id = String(findingId || '').slice(0, 300);
  if (!id) return marks;
  if (mark) marks[id] = { mark, at: Date.now() };
  else delete marks[id];
  const f = marksFile(storeDir, docId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marks));
  fs.renameSync(tmp, f);
  return marks;
}
