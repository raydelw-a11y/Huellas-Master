// The light copy (720p, ~2.5 Mbps) that the page plays of a finished trailer or gancho: the montage itself runs at
// ~15 Mbps, far more than the tunnel carries to an iPhone. Made after each montage, and on demand for one without it.
//
// `turned` is the same copy turned 90° clockwise: the iPhone's full-screen player only goes landscape when the phone
// itself rotates (never with its rotation lock on), so a horizontal gancho is played from a file that is already
// sideways and fills the upright screen.
//
// One at a time and with few threads (12/24/2026: a trailer's new cover and its light copy, two whole encodes of the
// same video at once and a thread per core in each, took this Mac's load to 217). `ffmpeg` gives the program to run:
// the server passes the one at background priority.
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export const lightVideoName = (fileName: string, turned = false) => fileName.replace(/\.mp4$/i, turned ? '_ligero_girado.mp4' : '_ligero.mp4');

/** Threads for an encode nobody should notice: x264 takes one and a half per core if it is not told. */
export const FEW_THREADS = '4';

function makeLightVideo(bin: string, src: string, out: string, turned: boolean, timeoutMs: number): Promise<boolean> {
  if (fs.existsSync(out)) return Promise.resolve(true);
  if (!fs.existsSync(src)) return Promise.resolve(false); // another montage took its place while it waited for its turn
  const tmp = out.replace(/\.mp4$/i, '.haciendo.mp4');
  return new Promise<boolean>((resolve) => {
    const proc = spawn(
      bin,
      [
        '-y', '-v', 'error', '-threads', FEW_THREADS, '-i', src,
        '-vf', `scale=w=1280:h=1280:force_original_aspect_ratio=decrease:force_divisible_by=2${turned ? ',transpose=1' : ''}`,
        '-metadata:s:v:0', 'rotate=0',
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-crf', '25', '-maxrate', '2500k', '-bufsize', '5000k', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-threads', FEW_THREADS, tmp,
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] }
    );
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, timeoutMs);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      try {
        ok = ok && fs.existsSync(src); // nobody will ask for the copy of a video that is gone
        if (ok) fs.renameSync(tmp, out);
        else if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        ok = false;
      }
      resolve(ok);
    };
    proc.on('close', (code) => done(code === 0));
    proc.on('error', () => done(false));
  });
}

/** Makes the light copy of `dir/fileName` if it is missing. Resolves true once it exists; asked for twice, it is made once. */
export function createLightVideoMaker(ffmpeg: () => string, timeoutMs = 20 * 60_000) {
  const runs = new Map<string, Promise<boolean>>();
  let last: Promise<unknown> = Promise.resolve();
  return (dir: string, fileName: string, turned = false): Promise<boolean> => {
    const src = path.join(dir, fileName);
    const out = path.join(dir, lightVideoName(fileName, turned));
    if (fs.existsSync(out)) return Promise.resolve(true);
    if (!fs.existsSync(src)) return Promise.resolve(false);
    const running = runs.get(out);
    if (running) return running;
    const run = last
      .then(() => makeLightVideo(ffmpeg(), src, out, turned, timeoutMs))
      .catch(() => false)
      .finally(() => runs.delete(out));
    last = run;
    runs.set(out, run);
    return run;
  };
}
