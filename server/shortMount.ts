// What a short is mounted with, and where its video goes (12/28/2026): what was checked is what is mounted, a song goes
// only to the order that asked for it, and no montage writes over the video of another one.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface FileMark {
  size: number;
  /** whole seconds: iCloud keeps no more */
  sec: number;
}
export const fileMark = (file: string): FileMark | null => {
  try {
    const st = fs.statSync(file);
    return { size: st.size, sec: Math.floor(st.mtimeMs / 1000) };
  } catch {
    return null;
  }
};
export const sameFile = (a: FileMark | null | undefined, b: FileMark | null | undefined): boolean =>
  Boolean(a && b && a.size === b.size && Math.abs(a.sec - b.sec) <= 1);

export interface MountSnapshot {
  at: number;
  recipe: string;
  scenes: Map<number, FileMark | null>;
  /** null: its song was still on its way */
  song: FileMark | null;
}
export const recipeMark = (recipe: unknown): string => crypto.createHash('sha1').update(JSON.stringify(recipe ?? null)).digest('hex');

export function takeSnapshot(o: { at: number; recipe: unknown; scenes: Map<number, string>; song: string }): MountSnapshot {
  return { at: o.at, recipe: recipeMark(o.recipe), scenes: new Map([...o.scenes].map(([n, f]) => [n, fileMark(f)])), song: o.song ? fileMark(o.song) : null };
}
/** '' when nothing changed since it was checked; else what did. `only`: the scenes that are used. */
export function changedSince(checked: MountSnapshot, now: MountSnapshot, only?: Set<number>): string {
  if (checked.at !== now.at || checked.recipe !== now.recipe) return 'la receta';
  const scenes = [...checked.scenes.keys()].filter((n) => (!only || only.has(n)) && !sameFile(checked.scenes.get(n), now.scenes.get(n)));
  if (scenes.length) return scenes.length === 1 ? `la escena ${scenes[0]}` : `las escenas ${scenes.join(', ')}`;
  if (checked.song && !sameFile(checked.song, now.song)) return 'la canción';
  return '';
}

/** A name nobody has in any of those folders: «x.mp4», «x_2.mp4», «x_3.mp4»… */
export function freeVideoName(name: string, dirs: string[]): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let free = name;
  for (let n = 2; dirs.some((d) => d && fs.existsSync(path.join(d, free))); n++) free = `${stem}_${n}${ext}`;
  return free;
}

/** Takes a video out of its place without losing it. Returns where it is now. */
export function setAside(file: string, folder: string): string {
  fs.mkdirSync(folder, { recursive: true });
  const ext = path.extname(file);
  const kept = path.join(folder, freeVideoName(`${path.basename(file, ext)}_${Math.round(fs.statSync(file).mtimeMs)}${ext}`, [folder]));
  fs.renameSync(file, kept);
  return kept;
}

/** Why a song cannot be used ('' when it can): it is decoded to the end, so a damaged one never takes its place. */
export function songFault(ffmpeg: string, data: Buffer, ext: string, tmpDir: string, minSec = 20): Promise<string> {
  const file = path.join(tmpDir, `cancion_${process.pid}_${crypto.randomBytes(6).toString('hex')}.${ext}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(file, data);
  } catch (e: any) {
    return Promise.resolve(`no se pudo comprobar (${String(e?.message || e).slice(0, 120)})`);
  }
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-nostdin', '-i', file, '-vn', '-f', 'null', '-'], { timeout: 90000, maxBuffer: 8 * 1024 * 1024 }, (_e, _so, se) => {
      fs.rmSync(file, { force: true });
      const times = [...String(se || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
      const t = times.length ? times[times.length - 1] : null;
      const sec = t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : 0;
      resolve(sec >= minSec ? '' : sec > 0 ? `solo suenan ${Math.round(sec)} s` : 'no se puede oír');
    });
  });
}
/** A paid song that has no place any more is kept, out of the way. */
export function keepUnusedSong(songDir: string, data: Buffer, ext: string): string {
  if (!songDir) return '';
  try {
    const dir = path.join(songDir, 'sin_usar');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, freeVideoName(`Canción_${Date.now()}.${ext}`, [dir]));
    fs.writeFileSync(file, data);
    return file;
  } catch {
    return '';
  }
}
