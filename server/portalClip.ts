// «Portal» scenes of CINEMA_DIRECTION_V2 (12/23/2026).
//
// A portal scene is two still plates (A: this side of the glass / mirror / eye / water / keyhole, B: what is beyond) and
// NEVER a Flow video: Veo and Omni deform glass, reflections and faces on that move. The page marks the clip with
// `vfxEngine: 'LAB2_BLENDER'` and a `portalType`, keeps plate A in `imagePrompt` and plate B in `endImagePrompt`, and
// leaves `videoPrompt` empty.
//
// The 3D render the prompts call «Lab 2.0 + Blender» does not exist in this repository yet. Until it does, the scene's
// clip is put together here from the two plates with ffmpeg: a push towards the centre of plate A, the crossing, and
// the arrival in plate B. No refraction and no real depth: a clip the editor and the exporter read like any other
// one, so the documentary has no hole where the portal goes. A real render saved later under the same scene number
// simply takes its place.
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
  /** h264_videotoolbox (the Mac's encoder, as the B-Roll clips) or libx264 when that one is not there */
  encoder?: 'videotoolbox' | 'x264';
}

export interface PortalRenderPlan {
  durationSec: number;
  fps: number;
  /** seconds the two plates are on screen together */
  crossSec: number;
  /** second at which the crossing starts */
  crossAt: number;
  framesA: number;
  framesB: number;
  transition: string;
  zoomA: number;
  filter: string;
  args: string[];
}

/** How each kind of portal is crossed: how far the camera pushes into plate A and how plate B takes the frame. */
const PORTAL_LOOK: Record<PortalType | 'DEFAULT', { zoomA: number; transition: string }> = {
  // through the pane: a long push and the far side comes up through it
  GLASS_PASS: { zoomA: 2.4, transition: 'fade' },
  // into the reflection
  MIRROR_PASS: { zoomA: 2.0, transition: 'fade' },
  // into the pupil: the far side opens from the centre
  EYE_PORTAL: { zoomA: 4.0, transition: 'circleopen' },
  // down through the surface: the water line climbs the frame
  WATER_BREACH: { zoomA: 1.5, transition: 'smoothup' },
  // through the hole: the far side opens from the centre
  KEYHOLE_PASS: { zoomA: 3.4, transition: 'circleopen' },
  DEFAULT: { zoomA: 2.2, transition: 'fade' },
};

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * The ffmpeg order for one portal clip (pure: nothing is read or run).
 *
 * Plate A is pushed in with an accelerating zoom towards its centre (the prompt puts the portal surface there);
 * plate B arrives still moving forward and slows to a stop. The two share the frame for `crossSec`.
 * Same picture as the B-Roll clips: a 2x canvas, 1080p, 60 fps, H.264, a silent stereo track.
 */
export function planPortalClip(o: PortalRenderOptions): PortalRenderPlan {
  const durationSec = Math.max(3, Math.min(30, Number(o.durationSec) || 8));
  const fps = 60;
  const vertical = o.aspect === '9:16';
  const preW = vertical ? 2160 : 3840;
  const preH = vertical ? 3840 : 2160;
  const outW = vertical ? 1080 : 1920;
  const outH = vertical ? 1920 : 1080;
  const type = String(o.portalType || '').trim().toUpperCase();
  const look = (PORTAL_LOOK as Record<string, { zoomA: number; transition: string }>)[type] || PORTAL_LOOK.DEFAULT;

  const crossSec = round3(Math.max(0.6, Math.min(1.4, durationSec * 0.16)));
  // A is on screen until the crossing ends; B from the moment it starts
  const secA = round3(durationSec / 2 + crossSec / 2);
  const crossAt = round3(secA - crossSec);
  const secB = round3(durationSec - crossAt);
  // two spare frames each: xfade must never run out of pictures before -t cuts
  const framesA = Math.round(secA * fps) + 2;
  const framesB = Math.round(secB * fps) + 2;

  const canvas = `scale=${preW}:${preH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${preW}:${preH},setsar=1,format=yuv420p`;
  const centre = `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  // `on` is 0-based in zoompan (as verified for the B-Roll clips)
  const pA = `clip(on/${framesA - 1},0,1)`;
  const pB = `clip(on/${framesB - 1},0,1)`;
  const zA = `'1+${round3(look.zoomA - 1)}*pow(${pA},2.4)'`;
  const zB = `'1+0.10*(1-pow(1-${pB},2.2))'`;
  const tail = `settb=AVTB,setpts=PTS-STARTPTS`;
  const filter = [
    `[0:v]${canvas},zoompan=z=${zA}:${centre}:d=${framesA}:s=${outW}x${outH}:fps=${fps},${tail}[pa]`,
    `[1:v]${canvas},zoompan=z=${zB}:${centre}:d=${framesB}:s=${outW}x${outH}:fps=${fps},${tail}[pb]`,
    `[pa][pb]xfade=transition=${look.transition}:duration=${crossSec}:offset=${crossAt},unsharp=3:3:0.35:3:3:0.0,format=yuv420p[v]`,
  ].join(';');

  const video =
    o.encoder === 'x264'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17']
      : ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-b:v', '10M', '-maxrate', '14M', '-bufsize', '20M'];
  const args = [
    '-nostdin',
    '-y',
    '-threads',
    '0',
    '-i',
    o.plateA,
    '-i',
    o.plateB,
    '-f',
    'lavfi',
    '-i',
    'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-filter_complex',
    filter,
    '-map',
    '[v]',
    '-map',
    '2:a:0',
    ...video,
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-t',
    durationSec.toFixed(3),
    '-movflags',
    '+faststart',
    o.out,
  ];
  return { durationSec, fps, crossSec, crossAt, framesA, framesB, transition: look.transition, zoomA: look.zoomA, filter, args };
}

/** `ok` with the file and its plan, or not `ok` with the reason. */
export interface PortalRenderResult {
  ok: boolean;
  file?: string;
  plan?: PortalRenderPlan;
  error?: string;
  /** stopped on purpose (shouldStop), not a failure */
  stopped?: boolean;
}

const TASKPOLICY = '/usr/sbin/taskpolicy';

function runFfmpeg(ffmpegBin: string, args: string[], out: string, timeoutMs: number, shouldStop?: () => boolean): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    // background priority on this Mac (a production, an export or a viral clip may be running beside it)
    const inBackground = process.platform === 'darwin' && fs.existsSync(TASKPOLICY);
    const proc = inBackground
      ? spawn(TASKPOLICY, ['-b', ffmpegBin, ...args], { stdio: 'ignore' })
      : spawn(ffmpegBin, args, { stdio: 'ignore' });
    const killTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
      reject(Object.assign(new Error(`el montaje del portal pasó de ${Math.round(timeoutMs / 60000)} min`), { final: true }));
    }, timeoutMs);
    // «Parar» in the middle of a montage: ffmpeg is stopped at once instead of holding the production for minutes
    const stopTimer = shouldStop
      ? setInterval(() => {
          if (settled || !shouldStop()) return;
          settled = true;
          clearTimeout(killTimer);
          clearInterval(stopTimer);
          try {
            proc.kill('SIGKILL');
          } catch {}
          reject(Object.assign(new Error('montaje parado'), { final: true, stopped: true }));
        }, 1000)
      : undefined;
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (stopTimer) clearInterval(stopTimer);
      reject(err);
    });
    proc.on('close', (code) => {
      if (stopTimer) clearInterval(stopTimer);
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 50000) resolve();
      else reject(new Error(`ffmpeg terminó con código ${code}`));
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
  opts: { timeoutMs?: number; shouldStop?: () => boolean } = {}
): Promise<PortalRenderResult> {
  // Measured on this Mac (12/23/2026, background priority): 30 to 70 s of work per second of clip, so an 8 s scene
  // takes 4 to 9 minutes. The limit leaves room for a busy Mac: 2.5 min per second of clip, never under 15 min.
  const seconds = Math.min(30, Math.max(3, Number(o.durationSec) || 8));
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : Math.max(15, Math.ceil(seconds * 2.5)) * 60 * 1000;
  for (const f of [o.plateA, o.plateB]) {
    if (!f || !fs.existsSync(f) || fs.statSync(f).size < 5000) return { ok: false, error: `Falta una placa del portal: ${path.basename(f || '')}` };
  }
  const tmp = path.join(path.dirname(o.out), `.${path.basename(o.out)}.tmp`);
  let lastError = '';
  for (const encoder of ['videotoolbox', 'x264'] as const) {
    const plan = planPortalClip({ ...o, out: tmp, encoder });
    // the temporary name has no .mp4 at the end: the container is named
    const args = [...plan.args.slice(0, -1), '-f', 'mp4', tmp];
    try {
      fs.rmSync(tmp, { force: true });
      await runFfmpeg(ffmpegBin, args, tmp, timeoutMs, opts.shouldStop);
      fs.renameSync(tmp, o.out);
      return { ok: true, file: o.out, plan: { ...plan, args: [...plan.args.slice(0, -1), o.out] } };
    } catch (e: any) {
      lastError = String(e?.message || e).slice(0, 200);
      fs.rmSync(tmp, { force: true });
      // out of time or stopped: the other encoder would only take longer
      if (e?.final) return { ok: false, error: lastError, stopped: Boolean(e?.stopped) };
    }
  }
  return { ok: false, error: lastError || 'ffmpeg no pudo montar el portal.' };
}
