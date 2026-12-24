// «Portal» scenes of CINEMA_DIRECTION_V2 (12/23/2026).
//
// A portal scene is two still plates (A: this side of the glass / mirror / eye / water / keyhole, B: what is beyond) and
// NEVER a Flow video: Veo and Omni deform glass, reflections and faces on that move. The page marks the clip with
// `vfxEngine: 'LAB2_BLENDER'` and a `portalType`, keeps plate A in `imagePrompt` and plate B in `endImagePrompt`, and
// leaves `videoPrompt` empty.
//
// The 3D render the prompts call «Lab 2.0 + Blender» does not exist in this repository yet. Until it does, the scene's
// clip is drawn from the two plates on this Mac: the camera goes through the opening of plate A and comes out in plate B
// (server/portalRender.mjs, a program of its own in background priority). The editor and the exporter read it like any
// other clip, so the documentary has no hole where the portal goes. A real render saved later under the same scene
// number simply takes its place.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

export const PORTAL_TYPES = ['GLASS_PASS', 'MIRROR_PASS', 'EYE_PORTAL', 'WATER_BREACH', 'KEYHOLE_PASS'] as const;
export type PortalType = (typeof PORTAL_TYPES)[number];

/** A V2 «portal» scene: its two plates are pictures and it never gets a Flow video. */
export function isPortalClip(clip: any): boolean {
  return String(clip?.vfxEngine || '').trim().toUpperCase() === 'LAB2_BLENDER' || Boolean(String(clip?.portalType || '').trim());
}

/** The clip's portal type, or '' when it names none of the five (the montage then uses a plain crossing). */
export function portalTypeOf(clip: any): PortalType | '' {
  const t = String(clip?.portalType || '').trim().toUpperCase();
  return (PORTAL_TYPES as readonly string[]).includes(t) ? (t as PortalType) : '';
}

/** A plate's prompt as Flow should get it: no «Image 12A:» label, no [tags], no «fix the name to …». */
export function portalPlatePrompt(raw: string): string {
  return String(raw || '')
    .replace(/\bfix\s+the\s+name\s+to\s+\S+\s*$/i, ' ')
    .replace(/\[[^\]]{0,400}\]/g, ' ')
    .replace(/\bfix the name\b\.?/gi, ' ')
    .replace(/^\s*(?:image|imagen)\s*0*\d+\s*[AB]?\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Both plates of a portal clip, ready for Flow ('' when one is missing: the scene cannot be made). */
export function portalPlatesOf(clip: any): { a: string; b: string } {
  return { a: portalPlatePrompt(clip?.imagePrompt), b: portalPlatePrompt(clip?.endImagePrompt) };
}

const IMAGE_EXT = '(?:png|jpe?g|webp)';

/**
 * A plate saved in 05_Clips_Video: ours («12_PlacaA_Flow_…») first, then one downloaded by hand from Flow under the
 * name the prompt asks for («PlacaA_12_create_an_image_in_16_9»).
 */
export function portalPlateFileOf(files: string[], n: number, plate: 'A' | 'B'): string {
  const ours = new RegExp(`^0*${n}_Placa${plate}_.*\\.${IMAGE_EXT}$`, 'i');
  const byHand = new RegExp(`^Placa${plate}_0*${n}(?:[_\\-\\s.(].*)?\\.${IMAGE_EXT}$`, 'i');
  return files.find((f) => ours.test(f)) || files.find((f) => byHand.test(f)) || '';
}

/** The montage this module made for a scene («12_Portal_Local_…mp4»). */
export function portalLocalClipOf(files: string[], n: number): string {
  const re = new RegExp(`^0*${n}_Portal_Local_.*\\.mp4$`, 'i');
  return files.find((f) => re.test(f)) || '';
}

export interface PortalRenderOptions {
  plateA: string;
  plateB: string;
  out: string;
  portalType?: string;
  durationSec: number;
  aspect?: '16:9' | '9:16';
}

/** What the drawing program says of the clip it made. */
export interface PortalRenderInfo {
  durationSec: number;
  fps: number;
  /** second in which the opening fills the frame */
  crossAt: number;
  /** how the opening of plate A was found, in Spanish, for the log («hueco encontrado», «óvalo central»…) */
  opening: string;
  /** how clear that opening was, 0–100 */
  contrast?: number;
  tookMs: number;
}

/** The program that draws the clip. Run from the repository's folder, as the server and the scripts are. */
export function portalRendererPath(): string {
  return path.join(process.cwd(), 'server', 'portalRender.mjs');
}

/** `ok` with the file and what was made, or not `ok` with the reason. */
export interface PortalRenderResult {
  ok: boolean;
  file?: string;
  info?: PortalRenderInfo;
  error?: string;
  /** stopped on purpose (shouldStop), not a failure */
  stopped?: boolean;
}

const TASKPOLICY = '/usr/sbin/taskpolicy';

/**
 * Runs a program that makes a clip (`what` it makes, in Spanish, for its messages) to its end and gives back its last
 * line (a JSON), or fails with its own words.
 */
export function runDrawing<T>(program: string, what: string, job: object, out: string, timeoutMs: number, shouldStop?: () => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    // background priority on this Mac (a production, an export or a viral clip may be running beside it)
    const inBackground = process.platform === 'darwin' && fs.existsSync(TASKPOLICY);
    const order = [program, JSON.stringify(job)];
    const proc = inBackground
      ? spawn(TASKPOLICY, ['-b', process.execPath, ...order], { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.execPath, order, { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    let complained = '';
    proc.stdout?.on('data', (c) => (said = (said + c).slice(-4000)));
    proc.stderr?.on('data', (c) => (complained = (complained + c).slice(-1000)));
    // Stopped from here (time limit or «Parar»): the reason is kept and given back only when the program is really gone,
    // so nothing of it can write in the folder afterwards.
    let why: Error | null = null;
    let insist: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try {
        proc.kill(signal);
      } catch {}
    };
    const stop = (reason: Error) => {
      if (settled || why) return;
      why = reason;
      kill('SIGTERM'); // it takes its ffmpeg with it
      insist = setTimeout(() => kill('SIGKILL'), 4000);
    };
    const killTimer = setTimeout(() => stop(new Error(`${what} pasó de ${Math.round(timeoutMs / 60000)} min`)), timeoutMs);
    // «Parar» in the middle of a montage: it is stopped at once instead of holding the production for minutes
    const stopTimer = shouldStop
      ? setInterval(() => {
          if (shouldStop()) stop(Object.assign(new Error('montaje parado'), { stopped: true }));
        }, 1000)
      : undefined;
    const finish = () => {
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(insist);
      if (stopTimer) clearInterval(stopTimer);
    };
    proc.on('error', (err) => {
      if (settled) return;
      finish();
      reject(err);
    });
    proc.on('close', (code) => {
      if (settled) return;
      finish();
      if (why) return reject(why);
      const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
      // (a program that only measures leaves no clip: it is asked for with `out` empty)
      if (code === 0 && out && size <= 50000) return reject(new Error(`el clip salió demasiado pequeño (${Math.round(size / 1000)} kB)`));
      if (code === 0) {
        try {
          return resolve(JSON.parse(said.trim().split('\n').pop() || ''));
        } catch {}
        return reject(new Error(`${what} terminó sin decir qué hizo`));
      }
      reject(new Error(complained.trim().split('\n').pop() || `${what} terminó con código ${code}`));
    });
  });
}

/**
 * Makes the portal clip on disk. It is written under a hidden name and renamed when whole, so nothing that lists the
 * folder ever takes half a file for the scene's clip.
 */
export async function renderPortalClip(
  ffmpegBin: string,
  o: PortalRenderOptions,
  opts: { timeoutMs?: number; shouldStop?: () => boolean; draft?: boolean } = {}
): Promise<PortalRenderResult> {
  // Minutes, not seconds, in background priority on a busy Mac: the limit is 2.5 min per second of clip, never under
  // 15 min, and only there for a program that got stuck.
  const seconds = Math.min(30, Math.max(3, Number(o.durationSec) || 8));
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : Math.max(15, Math.ceil(seconds * 2.5)) * 60 * 1000;
  for (const f of [o.plateA, o.plateB]) {
    if (!f || !fs.existsSync(f) || fs.statSync(f).size < 5000) return { ok: false, error: `Falta una placa del portal: ${path.basename(f || '')}` };
  }
  if (!fs.existsSync(portalRendererPath())) return { ok: false, error: 'Falta el dibujante del portal (server/portalRender.mjs).' };
  const tmp = path.join(path.dirname(o.out), `.${path.basename(o.out)}.tmp`);
  const job = { ...o, durationSec: seconds, out: tmp, ffmpeg: ffmpegBin, draft: Boolean(opts.draft) };
  try {
    fs.rmSync(tmp, { force: true });
    const info = await runDrawing<PortalRenderInfo>(portalRendererPath(), 'el montaje del portal', job, tmp, timeoutMs, opts.shouldStop);
    fs.renameSync(tmp, o.out);
    return { ok: true, file: o.out, info };
  } catch (e: any) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, error: String(e?.message || e).slice(0, 200) || 'No se pudo montar el portal.', stopped: Boolean(e?.stopped) };
  }
}
