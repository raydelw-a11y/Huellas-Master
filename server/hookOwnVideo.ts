/**
 * A gancho made outside the app (user, 12/25/2026: the «mural» of Video 36, and the Titanic after it). Its finished
 * video is a file in the gancho's own folder, data/hook-blocks/<documentary>/propio_9001.mp4, and the gancho uses it as
 * one more scene, by that number. Everything else stays as in any gancho: the spoken lines and the song are its own
 * pieces, so the subtitles' text, the other languages and the logo keep working. No such file: nothing changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isHookOwnClip } from '../src/utils/hookBlock';

export interface HookOwnVideo {
  clip: number;
  file: string;
}

export const hookOwnVideoName = (clip: number) => `propio_${Math.round(clip)}.mp4`;
export const isHookOwnVideoFile = (file: string) => /^propio_\d{4,5}\.mp4$/.test(path.basename(String(file || '')));

/** The videos of its own that a gancho's folder holds, by their number. */
export function listHookOwnVideos(dir: string): HookOwnVideo[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: HookOwnVideo[] = [];
  for (const name of names) {
    const m = name.match(/^propio_(\d{4,5})\.mp4$/);
    const clip = m ? Number(m[1]) : 0;
    if (!isHookOwnClip(clip)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).size > 1000) out.push({ clip, file });
    } catch {}
  }
  return out.sort((a, b) => a.clip - b.clip);
}
