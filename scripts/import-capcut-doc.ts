/**
 * Imports a documentary that was edited in CapCut (never produced in this app) so Viral Clips and the two trailers
 * work on it like on any other documentary (12/07/2026, Video 73 first).
 *
 * What it does, without touching a single file of the documentary's folder:
 *  1. Rebuilds the CapCut montage from a final video: every frame of it is matched (5 per second, small greyscale
 *     thumbnails) against every clip of 05_Clips_Video and every crop of it, which gives for each scene its clip,
 *     its place on the video's clock, its trim, its speed and, on a vertical final, its 9:16 framing.
 *  2. Keeps the documentary's whole original sound (voice, music and effects as published) among the viral masters
 *     (data/viral-clips/masters/<docId>_mezcla_original.m4a): the clips' own sound is muted in the montage.
 *  3. Creates the documentary record, locked (PRODUCTION_LOCKED), marked `capcutImport` (the server then never
 *     renames or copies its clips, and only this importer writes its 9:16 recipe), with the text of each scene
 *     taken from the corrected subtitles.
 *  4. Saves the 9:16 recipe through the local-only route /api/capcut-import/recipe.
 *  5. Makes the sound again from the folder's own voice, songs and scenes, with music where CapCut left none
 *     (scripts/capcut-remix-audio.ts, 12/08/2026); --no-remix keeps CapCut's mix as it is.
 *
 * Usage (the server must be running on this Mac):
 *   npx tsx scripts/import-capcut-doc.ts --folder "<…/Videos/Video 73 Cruzadas de Antioquia>" \
 *     --reference "06_Video_Final/<final used to rebuild the montage>.mp4" \
 *     --final "06_Video_Final/<16:9 final on the subtitles' clock>.mp4" \
 *     --srt "01_Guion_y_SEO/<corrected subtitles>.srt" --youtube "https://youtu.be/…" \
 *     [--location "Ciudad, País"] [--era "Año …"] [--topic "…"] [--match-cache file.jsonl] [--dry-run]
 *     [--alias "<text in a file name>=<clip number>|…"]   (a second take of a clip used in another place)
 *     [--clips-dir "."]   (where the clips are, inside the folder: 05_Clips_Video by default; Reel 72 keeps them
 *                          loose in the folder itself, named "Clip_01_(00_00_-_00_06)…")
 *     [--outro-from 835.4] (the second where the final's end card starts: no scene is looked for from there on)
 *     [--auto-number]     (the clips' file names have no clip number, or the numbers repeat: the importer numbers
 *                          the clips itself, by the order in which each first appears in the video — Ep. 07
 *                          Tsunami 2004, 12/23/2026; see src/utils/capcutClipNumbers.ts)
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  clipNumberFromName,
  finalClipNumbers,
  readNamedClipNumbers,
  sortClipFilesByName,
  outroFromSecond,
  wideFinalBandFilter,
  workingClipNumbers,
} from '../src/utils/capcutClipNumbers';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FF = path.join(APP, 'node_modules', 'ffmpeg-static', 'ffmpeg');
const SERVER = 'http://127.0.0.1:4200';
const MASTERS = path.join(APP, 'data', 'viral-clips', 'masters');
const SAVED = path.join(APP, 'data', 'viral-clips', 'saved');

const arg = (name: string, def = ''): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const ROOT = path.resolve(arg('folder'));
const REFERENCE = arg('reference');
const FINAL = arg('final');
const SRT = arg('srt');
const YOUTUBE = arg('youtube');
const DRY = flag('dry-run');
if (!ROOT || !fs.existsSync(ROOT) || !REFERENCE || !SRT) {
  console.error('Faltan --folder, --reference o --srt (ver el comentario del principio).');
  process.exit(1);
}
const FOLDER_NAME = path.basename(ROOT);
const TITLE = arg('title', FOLDER_NAME);

const run = (args: string[], max = 1 << 30) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: max });
const probe = (file: string): { dur: number; w: number; h: number } => {
  let err = '';
  try {
    execFileSync(FF, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e: any) {
    err = String(e.stderr || '');
  }
  const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const s = err.match(/Video:[^\n]*?(\d{3,5})x(\d{3,5})/);
  return {
    dur: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    w: s ? Number(s[1]) : 0,
    h: s ? Number(s[2]) : 0,
  };
};

// ---------------------------------------------------------------------------------------------------------
// 1. Matching
// ---------------------------------------------------------------------------------------------------------
const FPS = 5;
const H = 32;
const CW = 56; // a 16:9 clip at H
const refPath = path.join(ROOT, REFERENCE);
const ref = probe(refPath);
const vertical = ref.h > ref.w;
const W = vertical ? 18 : CW; // a 9:16 final shows a full-height crop of the 16:9 clip
const OFFS = CW - W + 1;
// A final WIDER than its 16:9 clips (12/23/2026: Ep. 07's is 2.35:1, 5082x2160) shows a full-width band of each clip.
// The clips are then compared through that same band, taken from their middle: compared whole against the stretched
// band, a clip would still be found, but a slow zoom would match at a later moment than the one shown and the
// scene's trim would be off. A 16:9 or a vertical final compares exactly as before.
const refAspect = ref.w > 0 && ref.h > 0 ? ref.w / ref.h : 16 / 9;
const clipBand = wideFinalBandFilter(refAspect);

const clipsDir = path.join(ROOT, arg('clips-dir', '05_Clips_Video'));
// --alias "text=number": a file whose name has that text is taken as that clip number (Reel 66 uses both files
// of its clip 132, two takes of one scene, in different places: one of them goes in as a number of its own)
const aliases = arg('alias')
  .split('|')
  .map((a) => a.split('='))
  .filter((a) => a.length === 2 && a[0] && Number.isFinite(Number(a[1])))
  .map(([text, num]) => ({ text, num: Number(num) }));
// "01_…", "78._…" or "Clip_01_…"
const clipNumberOf = (f: string): number => clipNumberFromName(f, aliases);
const videoFiles = fs
  .readdirSync(clipsDir)
  .filter((f) => /\.(mp4|mov)$/i.test(f) && !f.startsWith('.'))
  // --ignore "text": a file whose name has it is left out (Reel 70 keeps a second, vertical "Clip_01");
  // several texts go separated by "|" (Reel 68 keeps four "Clip_1" files)
  .filter((f) => !arg('ignore').split('|').some((t) => t && f.includes(t)));
// --auto-number: the names carry no clip number (or the numbers repeat), so the importer numbers the clips itself.
// Until the montage is known they go by a working number (by name, the same on every run); main() then gives each
// its number in the documentary. Without the flag nothing changes: the number is the one the name starts with.
const AUTO_NUMBER = flag('auto-number');
const named = readNamedClipNumbers(videoFiles, aliases);
const workingNumber = AUTO_NUMBER ? workingClipNumbers(videoFiles) : null;
const numberOfFile = (f: string): number => (workingNumber ? workingNumber.get(f)! : clipNumberOf(f));
if (AUTO_NUMBER) {
  console.log(
    `--auto-number: ${videoFiles.length} archivos de video; ${named.unnumbered.length} sin número en el nombre y ${named.repeated.length} número(s) repetido(s). Los numera el importador (los números del nombre no se usan).`
  );
  if (aliases.length) console.log('  (--alias no hace falta con --auto-number: no se usa)');
} else if (named.unnumbered.length) {
  console.log(
    `Aviso: ${named.unnumbered.length} archivo(s) sin número al principio del nombre NO entran en la importación (p. ej. «${named.unnumbered[0]}»). Con --auto-number los numera el importador.`
  );
}
const clipFiles = AUTO_NUMBER
  ? sortClipFilesByName(videoFiles)
  : videoFiles.filter((f) => Number.isFinite(clipNumberOf(f))).sort((a, b) => clipNumberOf(a) - clipNumberOf(b));
if (!clipFiles.length) {
  console.error(`No hay clips que importar en ${clipsDir}${named.unnumbered.length ? ' (ningún nombre empieza por un número: prueba con --auto-number)' : ''}.`);
  process.exit(1);
}
const clipInfo = new Map<number, { file: string; dur: number }>();
for (const f of clipFiles) {
  const n = numberOfFile(f);
  if (clipInfo.has(n)) {
    console.error(
      `Hay dos archivos para el clip ${n}: ${clipInfo.get(n)!.file} y ${f}. Deja uno solo, o usa --auto-number para que el importador numere los clips él mismo.`
    );
    process.exit(1);
  }
  clipInfo.set(n, { file: f, dur: probe(path.join(clipsDir, f)).dur });
}
{
  const unread = [...clipInfo.values()].filter((i) => !(i.dur > 0)).map((i) => i.file);
  if (unread.length) {
    console.log(
      `Aviso: no se pudo leer la duración de ${unread.length} archivo(s) (¿sin bajar de iCloud o dañados?): ${unread.slice(0, 5).join(', ')}${unread.length > 5 ? '…' : ''}`
    );
  }
}
/** How a clip is named in the messages printed before it has its number in the documentary */
const clipLabel = (n: number): string => (AUTO_NUMBER ? `«${clipInfo.get(n)?.file || n}»` : String(n));
console.log(`Clips: ${clipInfo.size}. Video de referencia: ${REFERENCE} (${ref.w}x${ref.h}, ${ref.dur.toFixed(1)} s).`);
if (clipBand) console.log(`  El video es más ancho que 16:9 (${refAspect.toFixed(2)}:1): cada clip se compara por su franja central.`);

interface Match {
  i: number;
  at: number;
  clip: number;
  t: number;
  off: number;
  s: number;
}

const matchFrames = (): Match[] => {
  const decode = (file: string, w: number, band = ''): Uint8Array[] => {
    const buf = run(['-i', file, '-vf', `fps=${FPS},${band}scale=${w}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-']);
    const out: Uint8Array[] = [];
    for (let i = 0; i + w * H <= buf.length; i += w * H) out.push(new Uint8Array(buf.buffer, buf.byteOffset + i, w * H));
    return out;
  };
  // Left out of the comparison: burned subtitles and title cards (lower middle band) and the logo (top left)
  const mask = new Uint8Array(W * H).fill(1);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (y >= 21 && y <= 27) mask[y * W + x] = 0;
      if (y <= 4 && x <= Math.round(W * 0.7) && x >= Math.round(W * 0.25)) mask[y * W + x] = 0;
    }
  const M = mask.reduce((a, b) => a + b, 0);
  const norm = (v: Float32Array) => {
    let m = 0;
    for (let i = 0; i < v.length; i++) m += mask[i] ? v[i] : 0;
    m /= M;
    let s = 0;
    for (let i = 0; i < v.length; i++) {
      v[i] = mask[i] ? v[i] - m : 0;
      s += v[i] * v[i];
    }
    s = Math.sqrt(s) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= s;
    return v;
  };
  const refFrames = decode(refPath, W).map((f) => norm(Float32Array.from(f)));
  console.log(`  ${refFrames.length} fotogramas del video de referencia.`);
  const cands: Array<{ clip: number; t: number; off: number; v: Float32Array }> = [];
  for (const [clip, info] of clipInfo) {
    decode(path.join(clipsDir, info.file), CW, clipBand).forEach((fr, k) => {
      for (let off = 0; off < OFFS; off++) {
        const v = new Float32Array(W * H);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) v[y * W + x] = fr[y * CW + off + x];
        cands.push({ clip, t: k / FPS, off, v: norm(v) });
      }
    });
  }
  console.log(`  ${cands.length} recortes de clip para comparar.`);
  const dot = (a: Float32Array, b: Float32Array) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  };
  // One frame per second against everything (every third crop), then every frame against the clips seen near it
  const coarse: number[] = [];
  for (let i = 0; i < refFrames.length; i += FPS) {
    let best = -2;
    let bc = -1;
    for (const c of cands) {
      if (c.off % 3) continue;
      const d = dot(refFrames[i], c.v);
      if (d > best) {
        best = d;
        bc = c.clip;
      }
    }
    coarse.push(bc);
  }
  const out: Match[] = [];
  for (let i = 0; i < refFrames.length; i++) {
    const sec = Math.floor(i / FPS);
    const near = new Set<number>();
    for (let k = Math.max(0, sec - 3); k <= Math.min(coarse.length - 1, sec + 3); k++) near.add(coarse[k]);
    let best = -2;
    let b: (typeof cands)[number] | null = null;
    for (const c of cands) {
      if (!near.has(c.clip)) continue;
      const d = dot(refFrames[i], c.v);
      if (d > best) {
        best = d;
        b = c;
      }
    }
    if (b) out.push({ i, at: +(i / FPS).toFixed(2), clip: b.clip, t: b.t, off: b.off, s: +best.toFixed(3) });
  }
  return out;
};

const cache = arg('match-cache');
// With --auto-number a saved comparison names the files by their working number, which is only good for the very
// list of files it was made with: that list is kept beside it, and another list means comparing again.
const cacheFilesNote = cache ? `${cache}.archivos.json` : '';
/** The band the saved comparison was made with ('' for none): one made another way is made again. */
const cacheBandNote = cache ? `${cache}.franja.txt` : '';
const cacheIsOfThisBand = (): boolean => {
  try {
    return fs.readFileSync(cacheBandNote, 'utf8') === clipBand;
  } catch {
    return clipBand === '';
  }
};
const cacheIsOfTheseFiles = (): boolean => {
  // (and one saved with --auto-number is of no use without it: its numbers are not the ones in the names)
  if (!AUTO_NUMBER) return !fs.existsSync(cacheFilesNote);
  try {
    const kept = JSON.parse(fs.readFileSync(cacheFilesNote, 'utf8'));
    return Array.isArray(kept) && kept.length === clipFiles.length && kept.every((f, k) => f === clipFiles[k]);
  } catch {
    return false;
  }
};
let matches: Match[];
if (cache && fs.existsSync(cache) && cacheIsOfTheseFiles() && cacheIsOfThisBand()) {
  matches = fs
    .readFileSync(cache, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  console.log(`Comparación leída de ${cache}.`);
} else {
  if (cache && fs.existsSync(cache)) {
    console.log(
      cacheIsOfTheseFiles()
        ? 'La comparación guardada se hizo con otra forma de comparar (otro formato de video final): se hace de nuevo.'
        : 'La comparación guardada es de otra lista de archivos: se hace de nuevo.'
    );
  }
  console.log('Comparando cada fotograma con los clips (unos minutos)…');
  matches = matchFrames();
  if (cache) {
    // (the old one goes first and the new one is written last: a run cut short in between leaves none, never a
    // comparison of one way of numbering beside the note of the other)
    fs.rmSync(cache, { force: true });
    if (AUTO_NUMBER) fs.writeFileSync(cacheFilesNote, JSON.stringify(clipFiles));
    else fs.rmSync(cacheFilesNote, { force: true });
    if (clipBand) fs.writeFileSync(cacheBandNote, clipBand);
    else fs.rmSync(cacheBandNote, { force: true });
    fs.writeFileSync(cache, matches.map((m) => JSON.stringify(m)).join('\n') + '\n');
  }
}

// ---------------------------------------------------------------------------------------------------------
// 2. Scenes
// ---------------------------------------------------------------------------------------------------------
const GOOD = 0.55;
type Run = { clip: number; frames: Match[] };
const runs: Run[] = [];
// --outro-from <second>: from there the video shows its end card (the channel's logo on black), not a clip. No
// scene is looked for in it, and the last real scene runs to the end, as in every import whose end card matched
// nothing. Ep. 07 (12/23/2026): its almost black logo matched two clips by chance (two false scenes of 1.6 and
// 2.2 s, without any text, that a trailer could have picked).
const OUTRO_FROM = outroFromSecond(arg('outro-from'), matches.length ? matches[matches.length - 1].at : 0);
if (OUTRO_FROM > 0) {
  console.log(`  Cierre del video desde ${OUTRO_FROM.toFixed(2)} s (--outro-from): ahí no se buscan escenas; la última llega hasta el final.`);
}
for (const m of matches) {
  if (m.s < GOOD) continue;
  if (OUTRO_FROM > 0 && m.at >= OUTRO_FROM - 1e-6) continue;
  const cur = runs[runs.length - 1];
  if (cur && cur.clip === m.clip && m.i - cur.frames[cur.frames.length - 1].i <= 6) cur.frames.push(m);
  else runs.push({ clip: m.clip, frames: [m] });
}
// A run of one or two frames is noise (a cross-fade, a flash): it goes to its neighbours
const scenesRuns: Run[] = [];
runs.forEach((r, k) => {
  if (r.frames.length <= 2 && runs.length > 1) return;
  const last = scenesRuns[scenesRuns.length - 1];
  if (last && last.clip === r.clip) last.frames.push(...r.frames);
  else scenesRuns.push(r);
  void k;
});
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const totalSec = ref.dur > 0 ? ref.dur : matches[matches.length - 1].at + 1 / FPS;
interface FrameKey {
  t: number;
  z: number;
  x: number;
  y: number;
  f: number;
}
interface Scene {
  frameKeys: FrameKey[];
  clip: number;
  start: number;
  end: number;
  dur: number;
  trimStart: number;
  trimEnd: number;
  speed: number;
  focusStart: number;
  focusEnd: number;
  score: number;
}
const scenes: Scene[] = scenesRuns.map((r) => {
  const xs = r.frames.map((f) => f.at);
  const ys = r.frames.map((f) => f.t);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const a = n > 1 && sxx > 1e-9 ? xs.reduce((acc, x, k) => acc + (x - mx) * (ys[k] - my), 0) / sxx : 1;
  const b = my - a * mx;
  const q = Math.max(1, Math.floor(n / 4));
  return {
    frameKeys: [],
    _offs: r.frames.map((f) => [f.at, f.off]),
    clip: r.clip,
    start: 0,
    end: 0,
    dur: 0,
    trimStart: 0,
    trimEnd: 0,
    speed: a,
    focusStart: median(r.frames.slice(0, q).map((f) => f.off)),
    focusEnd: median(r.frames.slice(-q).map((f) => f.off)),
    score: r.frames.reduce((acc, f) => acc + f.s, 0) / n,
    _first: xs[0],
    _last: xs[n - 1],
    _b: b,
  } as any;
});
scenes.forEach((sc: any, k) => {
  sc.start = k === 0 ? 0 : +(((scenes[k - 1] as any)._last + sc._first) / 2 + 0.1).toFixed(2);
});
// Each cut on its exact frame (12/07/2026, Reel 72): at 5 frames a second a cut can land 0.2 s off, so the second
// around it is read at the video's own rate and the cut goes where the picture changes most (a hard cut is several
// times the usual change between two frames; a dissolve has no such peak and keeps the estimate)
{
  const SW = 64;
  const SH = 36;
  let refined = 0;
  scenes.forEach((sc: any, k) => {
    if (k === 0) return;
    const from = Math.max(0, sc.start - 0.6);
    let buf: Buffer;
    try {
      buf = run(['-ss', from.toFixed(3), '-t', '1.2', '-i', refPath, '-vf', `scale=${SW}:${SH}:flags=area,format=gray`, '-f', 'rawvideo', '-']);
    } catch {
      return;
    }
    const n = Math.floor(buf.length / (SW * SH));
    if (n < 4) return;
    const fps = n / 1.2;
    const diffs: number[] = [];
    for (let i = 0; i + 1 < n; i++) {
      let d = 0;
      for (let p = 0; p < SW * SH; p++) d += Math.abs(buf[(i + 1) * SW * SH + p] - buf[i * SW * SH + p]);
      diffs.push(d / (SW * SH));
    }
    const sorted = [...diffs].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] || 0;
    let bi = 0;
    for (let i = 1; i < diffs.length; i++) if (diffs[i] > diffs[bi]) bi = i;
    if (diffs[bi] < 6 || diffs[bi] < med * 4) return;
    const cut = +(from + (bi + 1) / fps).toFixed(3);
    if (cut <= (scenes[k - 1] as any).start + 0.3) return;
    sc.start = cut;
    refined++;
  });
  console.log(`  Cortes ajustados al fotograma: ${refined} de ${Math.max(0, scenes.length - 1)}.`);
}
scenes.forEach((sc: any, k) => {
  sc.end = k + 1 < scenes.length ? scenes[k + 1].start : +totalSec.toFixed(2);
  sc.dur = +(sc.end - sc.start).toFixed(2);
  const src = clipInfo.get(sc.clip)!.dur || 10;
  let t0 = sc.speed * sc.start + sc._b;
  let t1 = sc.speed * sc.end + sc._b;
  if (Math.abs(sc.speed - 1) < 0.025) {
    // Played at its own speed: an untouched start when it is within a few frames of 0
    t0 = t0 < 0.15 ? 0 : t0;
    t1 = t0 + sc.dur;
    if (t1 > src) {
      t1 = src;
      t0 = Math.max(0, src - sc.dur);
    }
  }
  sc.trimStart = +Math.max(0, Math.min(src - 0.3, t0)).toFixed(2);
  sc.trimEnd = +Math.max(sc.trimStart + 0.3, Math.min(src, t1)).toFixed(2);
  sc.speed = +((sc.trimEnd - sc.trimStart) / sc.dur).toFixed(3);
  // 9:16 framing: where the crop sits, as the exporter reads it ((width - crop) × focus)
  sc.focusStart = vertical && OFFS > 1 ? +((sc.focusStart / (OFFS - 1)) * 100).toFixed(1) : 50;
  sc.focusEnd = vertical && OFFS > 1 ? +((sc.focusEnd / (OFFS - 1)) * 100).toFixed(1) : 50;
  // A crop that moves in CapCut (left, then back right…): its path as framing points (at most 8, the exporter's
  // limit), simplified until it fits; a still crop needs none
  if (vertical && OFFS > 1) {
    const raw: number[][] = sc._offs;
    const sm = raw.map((p: number[], k: number) => {
      const w = raw.slice(Math.max(0, k - 3), k + 4).map((q) => q[1]);
      return [p[0], median(w)];
    });
    const offs = sm.map((p) => p[1]);
    if (Math.max(...offs) - Math.min(...offs) > 6) {
      const rdp = (pts: number[][], eps: number): number[][] => {
        if (pts.length < 3) return pts;
        const [a, b] = [pts[0], pts[pts.length - 1]];
        let worst = -1;
        let wi = 0;
        for (let k = 1; k < pts.length - 1; k++) {
          const u = (pts[k][0] - a[0]) / Math.max(1e-6, b[0] - a[0]);
          const d = Math.abs(pts[k][1] - (a[1] + (b[1] - a[1]) * u));
          if (d > worst) {
            worst = d;
            wi = k;
          }
        }
        return worst <= eps ? [a, b] : [...rdp(pts.slice(0, wi + 1), eps).slice(0, -1), ...rdp(pts.slice(wi), eps)];
      };
      let eps = 2;
      let keys = rdp(sm, eps);
      while (keys.length > 8) keys = rdp(sm, (eps += 0.5));
      sc.frameKeys = keys.map((p) => ({
        t: +Math.max(0, Math.min(sc.dur, p[0] - sc.start)).toFixed(2),
        z: 100,
        x: 0,
        y: 0,
        f: +((p[1] / (OFFS - 1)) * 100).toFixed(1),
      }));
    }
  }
  delete sc._first;
  delete sc._last;
  delete sc._b;
  delete sc._offs;
});
const lowScore = scenes.filter((s) => s.score < 0.85);
console.log(`Montaje: ${scenes.length} escenas, ${totalSec.toFixed(1)} s.${lowScore.length ? ` Dudosas: ${lowScore.map((s) => clipLabel(s.clip)).join(', ')}` : ''}`);
const fmt = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const missing = [...clipInfo.keys()].filter((n) => !scenes.some((s) => s.clip === n));
if (missing.length) console.log(`Clips de la carpeta que no aparecen en el montaje: ${missing.map(clipLabel).join(', ')}`);

// ---------------------------------------------------------------------------------------------------------
// 3. Text of each scene, from the corrected subtitles (a cue goes to the scene its middle falls in)
// ---------------------------------------------------------------------------------------------------------
const srtText = fs.readFileSync(path.join(ROOT, SRT), 'utf8').replace(/^﻿/, '');
const cues = srtText
  .replace(/\r\n?/g, '\n')
  .split(/\n{2,}/)
  .map((b) => {
    const m = b.match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) return null;
    const sec = (h: string, mi: string, s: string, ms: string) => Number(h) * 3600 + Number(mi) * 60 + Number(s) + Number(ms.padEnd(3, '0').slice(0, 3)) / 1000;
    const text = b
      .split('\n')
      .slice(b.split('\n').findIndex((l) => l.includes('-->')) + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    return { start: sec(m[1], m[2], m[3], m[4]), end: sec(m[5], m[6], m[7], m[8]), text };
  })
  .filter((c): c is { start: number; end: number; text: string } => Boolean(c && c.text));
const sceneText = (sc: Scene) =>
  cues
    .filter((c) => (c.start + c.end) / 2 >= sc.start && (c.start + c.end) / 2 < sc.end)
    .map((c) => c.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

// ---------------------------------------------------------------------------------------------------------
// 4. Record, sound, recipe
// ---------------------------------------------------------------------------------------------------------
const main = async () => {
  // A real import keeps the original sound and the viral clips' file beside this program, and the documentary
  // points to them: it runs from the folder the server runs from, never from a working copy (whose `.git` is a
  // file, the test server.ts uses too), where they would sit in a folder the server never looks at.
  if (!DRY) {
    let mainCheckout = false;
    try {
      mainCheckout = fs.statSync(path.join(APP, '.git')).isDirectory();
    } catch {}
    if (!mainCheckout) {
      throw new Error(`La importación real solo corre desde la carpeta principal de la app; esta es una copia de trabajo (${APP}). Para probar aquí, usa --dry-run.`);
    }
  }
  const docs: any[] = await (await fetch(`${SERVER}/api/documentaries`)).json().catch(() => []);
  const list: any[] = Array.isArray(docs) ? docs : Array.isArray((docs as any)?.documentaries) ? (docs as any).documentaries : [];
  const existing = list.find((d) => d && (d.downloadFolderPath === ROOT || d.downloadFolderName === FOLDER_NAME));
  if (existing && !existing.capcutImport) {
    console.error(`La carpeta ya es de un documental de la app (${existing.title}): no se importa encima.`);
    process.exit(1);
  }
  if (existing?.capcutImport?.autoNumber && !AUTO_NUMBER) {
    console.error(
      `«${existing.title}» se importó con --auto-number: repite la importación con --auto-number (sin la opción, sus clips cambiarían de número y los archivos sin número en el nombre quedarían fuera).`
    );
    process.exit(1);
  }
  const now = Date.now();
  const docId = existing?.id || `doc-${now}-${crypto.randomBytes(2).toString('hex')}`;
  const mixFile = path.join(MASTERS, `${docId}_mezcla_original.m4a`);

  // --auto-number: each clip's number in the documentary. A new import numbers them as they first appear in the
  // video; a documentary imported before keeps the numbers it has (its montage and clip-sound edits point to them)
  // and only the files it did not know get a new one, after its highest.
  if (AUTO_NUMBER) {
    const known = new Map<string, number>();
    const usedBefore: number[] = [];
    for (const c of Array.isArray(existing?.clips) ? existing.clips : []) {
      const n = Number(c?.clipNumber);
      if (c?.clipNumber == null || !Number.isInteger(n) || n < 1) continue;
      usedBefore.push(n);
      const file = String(c?.videoSavedFileName || '');
      if (file && !known.has(file)) known.set(file, n);
    }
    const numberInDoc = finalClipNumbers({
      files: [...clipInfo.values()].map((i) => i.file),
      appearance: scenes.map((sc) => clipInfo.get(sc.clip)!.file),
      known,
      reserved: usedBefore,
    });
    const renumbered = [...clipInfo].map(([working, info]) => ({ working, num: numberInDoc.get(info.file)!, info }));
    const toDoc = new Map(renumbered.map((r) => [r.working, r.num] as const));
    scenes.forEach((sc) => {
      sc.clip = toDoc.get(sc.clip)!;
    });
    clipInfo.clear();
    for (const r of renumbered.sort((a, b) => a.num - b.num)) clipInfo.set(r.num, r.info);
    console.log(`Número de cada clip (${known.size ? 'los que ya tenía el documental; los nuevos, detrás' : 'por orden de aparición en el video; al final, los que no aparecen'}):`);
    console.log([...clipInfo].map(([n, info]) => `  clip ${String(n).padStart(3)} = ${info.file}`).join('\n'));
  }

  // A scene used again gets its own id (`…-clip-NN-sK`, k ≥ 2, sync plan §2.7) in a NEW import; a documentary that
  // already exists keeps the ids its montage and clip-audio edits point to. Those of the first imports repeat the
  // id of a clip used twice: only a documentary that has such repeated ids keeps them (one born with `-sK` ids
  // would otherwise lose them when it is imported again).
  const idsSeen = new Set<string>();
  const repeatsIds = (Array.isArray(existing?.clips) ? existing.clips : []).some((c: any) => {
    const id = String(c?.id || '');
    if (!id) return false;
    if (idsSeen.has(id)) return true;
    idsSeen.add(id);
    return false;
  });
  const seenScene = new Map<number, number>();
  const clips = scenes.map((sc) => {
    const info = clipInfo.get(sc.clip)!;
    const k = (seenScene.get(sc.clip) || 0) + 1;
    seenScene.set(sc.clip, k);
    const baseId = `${docId}-clip-${String(sc.clip).padStart(2, '0')}`;
    return {
      id: k >= 2 && !repeatsIds ? `${baseId}-s${k}` : baseId,
      clipNumber: sc.clip,
      timeRange: `${fmt(sc.start)} - ${fmt(sc.end)}`,
      cameraSelection: '',
      visualExplanation: '',
      imagePrompt: '',
      videoPrompt: '',
      narrationSegment: sceneText(sc),
      pauseNotes: '',
      imageReady: true,
      videoReady: true,
      reviewedForEditor: true,
      recreated: false,
      videoSavedFileName: info.file,
      durationSeconds: sc.dur,
      auditStatus: 'ok',
      auditReason: 'Importado del montaje de CapCut.',
      videoAuditStatus: 'approved',
      videoAuditReason: '',
      videoAuditIssues: [],
    };
  });

  const loc = arg('location');
  const record: any = {
    ...(existing || {}),
    id: docId,
    title: TITLE,
    subtitle: '',
    productionType: 'DOCUMENTAL_16X9',
    status: 'publicado',
    createdAt: existing?.createdAt || new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    topic: arg('topic', existing?.topic || TITLE.replace(/^video\s*\d+\s*/i, '')),
    typology: existing?.typology || '',
    historicalTime: arg('era', existing?.historicalTime || ''),
    historicalLocation: loc || existing?.historicalLocation || '',
    downloadFolderName: FOLDER_NAME,
    downloadFolderPath: ROOT,
    clipDurationMode: '10_SEGUNDOS',
    clip1SyncMode: 'VOZ_EN_CLIP_2',
    clip1DurationSeconds: scenes[0]?.dur || 10,
    targetDurationSeconds: Math.round(totalSec),
    confirmedFinalDuration: fmt(totalSec),
    promptConfig: {
      ...(existing?.promptConfig || {}),
      DURACION_CLIPS: '10_SEGUNDOS',
      DURACION_CLIPS_SEGUNDOS: '10',
      DURACION_CLIP_1: String(scenes[0]?.dur || 10),
      UBICACION_INTRO_MARCA: 'INTRO_INICIO_00',
      MOSTRAR_INTRO: false,
      MOSTRAR_OUTRO: false,
      PRODUCTION_LOCKED: 'YES',
      PRODUCTION_LOCK_AT: existing?.promptConfig?.PRODUCTION_LOCK_AT || String(now),
    },
    clips,
    correctedSrt: srtText,
    capcutRawSrt: '',
    srtFileName: path.basename(SRT),
    voiceoverScript: '',
    timelineSentences: [],
    timelineFormattedText: '',
    rawClipsText: '',
    operationalHeader: '',
    masterAudioUrl: '',
    audioTracks: [],
    sunoTracks: [],
    references: [],
    rawReferencePrompts: '',
    publishTitle: existing?.publishTitle || arg('youtube-title', ''),
    publishDescription: existing?.publishDescription || '',
    youtubeUrl: YOUTUBE || existing?.youtubeUrl || '',
    platform: 'YOUTUBE',
    capcutImport: {
      importedAt: existing?.capcutImport?.importedAt || now,
      referenceVideo: REFERENCE,
      finalVideo: FINAL || '',
      finalVideo9x16: vertical ? REFERENCE : '',
      srt: SRT,
      mixAudio: mixFile,
      scenes: scenes.length,
      // The clips' numbers are the importer's, not the ones their file names start with (a later import must ask
      // for them again, and nothing may look for a clip's file by its number)
      ...(AUTO_NUMBER ? { autoNumber: true } : {}),
      // (where the final's end card starts, when the import was told: its last scene runs over it)
      ...(OUTRO_FROM > 0 ? { outroFrom: OUTRO_FROM } : {}),
    },
  };

  const body = {
    docId,
    folderPath: ROOT,
    folderName: FOLDER_NAME,
    docTitle: TITLE,
    aspectRatio: '9:16',
    resolution: '2K_1440P',
    fps: 30,
    bitrateMbps: 35,
    clips: scenes.map((sc) => ({
      clipNumber: sc.clip,
      fileName: clipInfo.get(sc.clip)!.file,
      start: sc.start,
      end: sc.end,
      durationSec: sc.dur,
      sourceDuration: clipInfo.get(sc.clip)!.dur,
      trimStart: sc.trimStart,
      trimEnd: sc.trimEnd,
      speed: sc.speed,
      smoothSlowMo: false,
      opticalFlowUrl: '',
      videoUrl: '',
      foleyOnlyIsolated: false,
      foleyOnlyDisabled: false,
      vocalsSeparated: false,
      musicSeparated: false,
      // The original mix already carries every scene's effects
      foleyVolume: 0,
      customVolumeSet: true,
      audioMuted: true,
      transition: 'direct',
      reframe9x16Mode: 'auto_center',
      reframeFocusXStart: sc.focusStart,
      reframeFocusXEnd: sc.focusEnd,
      reframeFocusY: 50,
      userReframed9x16: vertical,
      frameZoom: 100,
      frameOffsetX: 0,
      frameOffsetY: 0,
      frameKeys: sc.frameKeys,
      videoDataUrl: '',
    })),
    voiceoverStartSec: 0,
    voiceoverVolume: 1,
    voiceoverGainDb: 0,
    voiceoverDataUrl: '',
    voiceoverFilePath: mixFile,
    sunoSilenceGapSec: 15,
    sunoMasterVolume: 0,
    musicTracks: [],
    skipRanges916: [],
    srtContent: '',
    srtCoordinateSpace: 'timeline',
    overlays: templateOverlays(),
  };

  console.log(
    scenes
      .map(
        (s, k) =>
          `${String(k + 1).padStart(3)} clip ${String(s.clip).padStart(3)}  ${s.start.toFixed(2).padStart(7)}–${s.end.toFixed(2).padEnd(7)} fuente ${s.trimStart.toFixed(2)}–${s.trimEnd.toFixed(2)} ×${s.speed.toFixed(2)}${vertical ? (s.frameKeys.length ? `  encuadre por puntos ${s.frameKeys.map((k) => `${k.t}s:${k.f}`).join(' ')}` : `  encuadre ${s.focusStart}→${s.focusEnd}`) : ''}  (${s.score.toFixed(2)})`
      )
      .join('\n')
  );
  if (DRY) {
    // (among the viral masters, as always; a copy of the app that has no such folder gets none made: the trial
    // goes to the system's temporary folder)
    const trial = path.join(fs.existsSync(MASTERS) ? MASTERS : os.tmpdir(), `${docId}_importacion_prueba.json`);
    fs.writeFileSync(trial, JSON.stringify({ record, body }, null, 1));
    console.log(`Prueba: nada guardado (ver ${trial}).`);
    return;
  }

  // The original sound, as published (taken from the reference video, which is on this Mac)
  fs.mkdirSync(MASTERS, { recursive: true });
  run(['-y', '-i', refPath, '-vn', '-c:a', 'copy', mixFile]);
  console.log(`Sonido original guardado: ${path.relative(APP, mixFile)}`);

  // Exact writes (sync plan P3): a new documentary through /api/docs/create, a new import of an existing one as one
  // checked transaction against the rev read now (a change made meanwhile is a conflict, never overwritten)
  if (!existing) {
    const created = await fetch(`${SERVER}/api/docs/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'huellas-import-capcut/1' },
      body: JSON.stringify({ txId: `import-${docId}`, doc: record }),
    });
    const cj: any = await created.json().catch(() => ({}));
    if (!created.ok || !cj.ok) throw new Error(`No se pudo crear el documental (${created.status}): ${JSON.stringify(cj)}`);
  } else {
    const cur = await fetch(`${SERVER}/api/docs/${encodeURIComponent(docId)}`);
    const curJson: any = await cur.json().catch(() => ({}));
    if (!cur.ok || !curJson.ok) throw new Error(`No se pudo leer el documental (${cur.status}): ${JSON.stringify(curJson)}`);
    const skip = new Set(['id', 'rev', 'createdAt', 'updatedAt']);
    const ops = Object.keys(record)
      .filter((k) => !skip.has(k) && !k.startsWith('_'))
      .map((k) => ({ op: 'set', path: [k], value: (record as any)[k] }));
    const clientId = `import-${crypto.randomBytes(4).toString('hex')}`;
    const tx = await fetch(`${SERVER}/api/docs/${encodeURIComponent(docId)}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'huellas-import-capcut/1' },
      body: JSON.stringify({ txId: `${clientId}-1`, clientId, clientSeq: 1, baseRev: curJson.rev, groups: [{ g: 'import', src: 'agent:import-capcut', ops }] }),
    });
    const tj: any = await tx.json().catch(() => ({}));
    const r = tj?.results?.[0];
    if (!tx.ok || !tj.ok || !r || r.status === 'rejected') {
      throw new Error(`No se pudo guardar la nueva importación (${tx.status}): ${JSON.stringify(r?.reasons || tj)}${r?.reasons?.includes('locked') ? ' — el documental está cerrado (PRODUCTION_LOCKED)' : ''}`);
    }
  }
  console.log(`Documental guardado: ${TITLE} (${docId}).`);

  // The viral clips' YouTube link, where the studio reads it
  fs.mkdirSync(SAVED, { recursive: true });
  const savedFile = path.join(SAVED, `${docId.replace(/[^a-zA-Z0-9_-]+/g, '_')}.json`);
  if (!fs.existsSync(savedFile) && YOUTUBE) {
    fs.writeFileSync(savedFile, JSON.stringify({ docId, clips: [], savedAt: now, youtubeUrl: YOUTUBE }, null, 1));
  }

  const rec = await fetch(`${SERVER}/api/capcut-import/recipe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ docId, body }),
  });
  const recJson: any = await rec.json().catch(() => ({}));
  if (!rec.ok || !recJson.ok) throw new Error(`No se pudo guardar el montaje: ${JSON.stringify(recJson)}`);
  console.log(`Montaje 9:16 guardado (${scenes.length} escenas).`);

  // The sound made again from the folder's voice, songs and scenes, with music where CapCut left none
  // (scripts/capcut-remix-audio.ts). If it cannot be done, the clips keep CapCut's mix.
  if (!flag('no-remix')) {
    console.log('Rehaciendo el sonido para los Viral Clips (voz, canciones y sonido de las escenas)...');
    try {
      execFileSync(process.execPath, [path.join(APP, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(APP, 'scripts', 'capcut-remix-audio.ts'), '--doc', docId], {
        stdio: 'inherit',
      });
    } catch {
      console.log('No se pudo rehacer el sonido: los Viral Clips usan la mezcla de CapCut tal cual. Se puede repetir con:');
      console.log(`  npx tsx scripts/capcut-remix-audio.ts --doc ${docId}`);
    }
  }
};

/** Logo and clip animation of the viral clips: the ones of the newest recipe of a documentary made in the app */
function templateOverlays(): any {
  // (a checkout that never made a viral clip has no masters folder: no template then, not an error)
  const masterNames: string[] = fs.existsSync(MASTERS) ? fs.readdirSync(MASTERS) : [];
  const files = masterNames
    .filter((f) => f.endsWith('_9x16_receta.json'))
    .map((f) => ({ f: path.join(MASTERS, f), m: fs.statSync(path.join(MASTERS, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  for (const { f } of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j?.source !== 'capcut' && j?.body?.overlays?.logo) return { ...j.body.overlays, parityV2: true };
    } catch {}
  }
  return { parityV2: true, clipAnim: {}, burnInLogo: true, logo: {} };
}

main().catch((e) => {
  console.error(String(e?.message || e));
  process.exit(1);
});
