/**
 * People in a clip, found with Apple's Vision framework on the Mac (12/18/2026). The 9:16 window used to be guessed
 * from skin tones, edges and motion, and it left people out of the frame (Video 32, scenes 52 and 56): now faces
 * and bodies are found in a few frames of the shot and the window follows them. No network, no quota.
 *
 * The detector is a small Swift program (scripts/vision-subjects.swift), built once with swiftc into
 * ~/.huellas-runtime (a new build whenever its source changes). Without swiftc (not a Mac, no Command Line Tools)
 * nothing is found and the old analysis is used.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';

const RUNTIME_DIR = path.join(os.homedir(), '.huellas-runtime');

const programs = new Map<string, Promise<string | null>>();
const failedAt = new Map<string, number>();

/**
 * One of the small Vision programs of scripts/ (`name`.swift), built the first time it is needed; null without swiftc.
 * HUELLAS_SIN_VISION=1 leaves them out (the tests with drawn clips: nobody to find in them, and a minute of this Mac each).
 */
export function visionProgram(name: string): Promise<string | null> {
  if (process.platform !== 'darwin' || process.env.HUELLAS_SIN_VISION === '1') return Promise.resolve(null);
  // A failed build is tried again after 10 minutes (not on every clip)
  if (Date.now() - (failedAt.get(name) || 0) < 10 * 60 * 1000) return Promise.resolve(null);
  const ready = programs.get(name);
  if (ready) return ready;
  const building = (async () => {
    const source = path.join(process.cwd(), 'scripts', `${name}.swift`);
    const src = fs.readFileSync(source, 'utf8');
    const tag = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
    const bin = path.join(RUNTIME_DIR, `${name}-${tag}`);
    if (fs.existsSync(bin)) return bin;
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const tmp = `${bin}.${process.pid}.tmp`;
    const built = await new Promise<boolean>((resolve) =>
      execFile('/usr/sbin/taskpolicy', ['-b', '/usr/bin/swiftc', '-O', source, '-o', tmp], { timeout: 5 * 60 * 1000 }, (err) =>
        resolve(!err)
      )
    );
    if (!built || !fs.existsSync(tmp)) throw new Error('swiftc');
    fs.renameSync(tmp, bin);
    console.log(`[Vision] Programa listo: ${path.basename(bin)}`);
    return bin;
  })().catch(() => {
    failedAt.set(name, Date.now());
    programs.delete(name);
    console.warn(`[Vision] No se pudo preparar «${name}»: se sigue sin él.`);
    return null;
  });
  programs.set(name, building);
  return building;
}

type Box = number[]; // [x, y, w, h, confidence?] as fractions of the frame, origin at the top left
interface VisionFrame {
  faces: Box[];
  humans: Box[];
}

/** Where the person the shot is about sits across the frame (0..1, centre of the subject), or null with nobody. */
export function subjectCenterX(frame: VisionFrame): number | null {
  const faces = (frame.faces || []).filter((b) => (b[4] ?? 1) >= 0.5);
  const humans = (frame.humans || []).filter((b) => (b[4] ?? 1) >= 0.45);
  // A face says best where someone is; a body only when no face was found
  const items = (faces.length ? faces : humans).map((b) => ({ cx: b[0] + b[2] / 2, w: b[2] * b[3] * (b[4] ?? 1) }));
  if (!items.length) return null;
  const main = items.reduce((a, b) => (b.w > a.w ? b : a));
  // A crowd (a full dining room, Reel 68 scene 51): several people spread across the frame and nobody clearly
  // bigger than the rest. There is no one to follow, so the frame counts as having nobody
  const others = items.filter((it) => it !== main).sort((a, b) => b.w - a.w);
  const xsAll = items.map((it) => it.cx);
  if (items.length >= 4 && Math.max(...xsAll) - Math.min(...xsAll) > 0.45 && (others[0]?.w || 0) > main.w * 0.5) return null;
  // The main person and whoever stands close enough to share the 9:16 window with them (a small figure far in
  // the background, Video 32 scene 56, does not pull the window away)
  const group = items.filter((it) => Math.abs(it.cx - main.cx) <= 0.22 && it.w >= main.w * 0.15);
  const total = group.reduce((s, it) => s + it.w, 0);
  return group.reduce((s, it) => s + it.cx * it.w, 0) / total;
}

/**
 * The subject's place in each of up to 6 frames of the clip (or of one shot of it). Null when the detector or the
 * frames are not available; an entry is null for a frame with nobody in it.
 */
export async function findPeopleInClip(
  ffmpegBin: string,
  mp4Path: string,
  range?: { startSec: number; durSec: number }
): Promise<Array<number | null> | null> {
  const bin = await visionProgram('vision-subjects');
  if (!bin) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-vision-'));
  try {
    const fps = range ? Math.max(0.75, Math.min(4, 6 / Math.max(0.5, range.durSec))) : 0.75;
    await new Promise<void>((resolve) => {
      const proc = spawn(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          ...(range ? ['-ss', range.startSec.toFixed(3), '-t', range.durSec.toFixed(3)] : []),
          '-i',
          mp4Path,
          '-vf',
          `fps=${fps.toFixed(3)},scale=640:-2`,
          '-frames:v',
          '6',
          '-q:v',
          '4',
          path.join(dir, 'f_%02d.jpg'),
        ],
        { stdio: ['ignore', 'ignore', 'ignore'] }
      );
      proc.on('close', () => resolve());
      proc.on('error', () => resolve());
    });
    const frames = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jpg'))
      .sort()
      .map((f) => path.join(dir, f));
    if (frames.length === 0) return null;
    const out = await new Promise<string>((resolve) =>
      execFile(bin, frames, { timeout: 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)))
    );
    const parsed = JSON.parse(out.trim() || 'null');
    if (!Array.isArray(parsed)) return null;
    return parsed.map((f: any) => subjectCenterX({ faces: f?.faces || [], humans: f?.humans || [] }));
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

/** Width of a 9:16 window inside a 16:9 frame, as a fraction of the frame's width. */
const WINDOW_W = 9 / 16 / (16 / 9);

/** The window's place (0..100, as the crop reads it: (iw-ow)·focus) that puts `cx` in its middle. */
export function focusPctForCenter(cx: number): number {
  return Math.round(Math.max(0, Math.min(100, ((cx - WINDOW_W / 2) / (1 - WINDOW_W)) * 100)));
}

/**
 * The 9:16 window that follows the people found in the frames: fixed on them, or a pan when they move across the
 * frame. Null when too few frames show someone (then the shot is left to the older analysis).
 */
export function reframeFromPeople(xs: Array<number | null>): { start: number; end: number } | null {
  const seen = xs.filter((x): x is number => x !== null);
  if (seen.length < Math.max(2, Math.ceil(xs.length * 0.4))) return null;
  const median = (a: number[]) => {
    const s = [...a].sort((p, q) => p - q);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  };
  // Places that jump from one side to the other (a different face in each frame) are not one person to follow; a
  // single odd frame (someone else for a moment) is left out
  const mid = median(seen);
  const steady = seen.filter((x) => Math.abs(x - mid) <= 0.2);
  if (steady.length < Math.max(2, Math.ceil(seen.length * 0.7))) return null;
  seen.splice(0, seen.length, ...steady);
  const half = Math.ceil(seen.length / 2);
  const start = focusPctForCenter(median(seen.slice(0, half)));
  const end = focusPctForCenter(median(seen.slice(seen.length - half)));
  if (Math.abs(end - start) < 10) {
    const all = focusPctForCenter(median(seen));
    return { start: all, end: all };
  }
  return { start, end };
}
