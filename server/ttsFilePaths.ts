/**
 * /tts-files: the .mp3 that stands in for a voice asked as .wav (12/22/2026).
 *
 * The voices are served without the Acceso Privado key (the published page and the iPhone play them). A voice saved
 * as .mp3 is still asked by its old .wav name, so the server answers that name with the .mp3. That answer used to
 * join the folder and the asked path as they came: a path with «..» in it left the voices folder, and any .mp3 of the
 * Mac could be asked for. Now the file must be inside the voices folder, by its path and by where it really is (a
 * link inside the folder that leads out of it is not followed either).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RequestHandler } from 'express';

/** The .mp3 to send for `reqPath` (the path after /tts-files, as it came), or '' when there is none to send. */
export function ttsMp3StandIn(baseDir: string, reqPath: unknown): string {
  try {
    const rel = String(reqPath || '');
    if (!/\.wav$/i.test(rel) || rel.includes('\0')) return '';
    const base = path.resolve(baseDir);
    // path.join folds every «..»: what is left must still be inside the folder
    const wavPath = path.join(base, rel);
    if (!wavPath.startsWith(base + path.sep)) return '';
    const mp3Path = wavPath.replace(/\.wav$/i, '.mp3');
    // (a .wav that is there is served as it is, by the static handler that comes next)
    if (fs.existsSync(wavPath) || !fs.existsSync(mp3Path)) return '';
    const realBase = fs.realpathSync(base);
    const realMp3 = fs.realpathSync(mp3Path);
    if (!realMp3.startsWith(realBase + path.sep)) return '';
    if (!fs.statSync(realMp3).isFile()) return '';
    return mp3Path;
  } catch {
    return '';
  }
}

/** The first step of /tts-files: the .wav → .mp3 answer, from the first of the folders that has the .mp3. */
export function makeTtsWavFallback(baseDirs: string[]): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    if (String(req.path || '').toLowerCase().endsWith('.wav')) {
      for (const baseDir of baseDirs) {
        const mp3Path = ttsMp3StandIn(baseDir, req.path);
        if (mp3Path) {
          res.sendFile(mp3Path);
          return;
        }
      }
    }
    next();
  };
}
