/**
 * Which files /api/flow/serve-folder-file may hand out (12/22/2026; the check lived in server.ts).
 *
 * It serves files from the app's own folders, by a path the caller gives, and it refuses the few files in them that
 * hold secrets. Those were refused by their exact name. This Mac's disk does not tell capitals apart, and the path
 * was kept as the caller wrote it: «data/Config.json» is the same file as «data/config.json», was not the refused
 * name, and was served — the Gemini key, the voice keys and the GitHub token with it.
 *
 * Now a refused name is refused however it is written: compared without capitals, in every part of the path (a file
 * reached «through» a secret one, as macOS allows with «file/..namedfork/data», is refused too), and against the
 * name the disk itself gives for the file.
 *
 * And the path that is checked is the path that is served. The check used to undo the address's codes (%2F…) a second
 * time — Express has already done it once — while the route went on with the text as it came: «a%2Fb/../../x» was one
 * path for the check and another for the disk, and a file outside every served folder went out. The check now reads
 * the text exactly as the route does, and hands back the one normalized path the route must use from then on.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Files of data/ that hold secrets (the second one would hold the Instagram token once that account is connected). */
const SECRET_DATA_FILES = ['config.json', 'viral_clips_store.json'];
/** Folders of data/ that are never served. */
const SECRET_DATA_DIRS = ['flow-pc'];

export interface ServableMediaOptions {
  /** the project folder (process.cwd()) */
  cwd: string;
  home: string;
  /** the folders files may be served from */
  roots: string[];
}

const fold = (p: string) => p.normalize('NFC').toLowerCase();

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Is `folded` (no capitals) a path that must never be served? `dataDirs` are data/ as written and as it really is. */
function isRefused(folded: string, dataDirs: string[]): boolean {
  const parts = folded.split(path.sep);
  // .env files, *.local.json and anything under .git — at any depth, and as a file or as a «folder» on the way
  if (parts.some((seg) => seg.startsWith('.env') || seg.endsWith('.local.json') || seg === '.git')) return true;
  for (const dataDir of dataDirs) {
    for (const name of [...SECRET_DATA_FILES, ...SECRET_DATA_DIRS]) {
      const secret = path.join(dataDir, name);
      // (the file itself, anything «inside» it, and a copy beside it: config.json.tmp.123, config.json.bak…)
      if (folded === secret || folded.startsWith(secret + path.sep) || folded.startsWith(secret + '.')) return true;
    }
  }
  return false;
}

export interface ServableMediaCheck {
  (rawPath: unknown): boolean;
  /**
   * The absolute, normalized path that was checked — the only one the caller may open — or '' when it is refused.
   * (Links are not followed in it: an iCloud path stays as the app writes it.)
   */
  resolve(rawPath: unknown): string;
}

export function makeServableMediaPathCheck(opts: ServableMediaOptions): ServableMediaCheck {
  const roots = opts.roots.map((r) => realOrResolved(r).normalize('NFC'));
  const dataDirs = [...new Set([path.join(opts.cwd, 'data'), realOrResolved(path.join(opts.cwd, 'data'))].map(fold))];
  const resolve = (rawPath: unknown): string => {
    try {
      // exactly as it came (the web server has already undone the address's codes, once): never decoded again here
      let p = String(rawPath || '').trim();
      if (!p || p.includes('\0')) return '';
      if (p.startsWith('~')) p = path.join(opts.home, p.slice(1));
      if (!path.isAbsolute(p)) p = path.join(opts.cwd, p);
      // (handed back as it is written — accents composed or not, as the caller had them; compared composed)
      const asWritten = path.resolve(p);
      const lexical = asWritten.normalize('NFC');
      let resolved = lexical;
      try {
        resolved = fs.realpathSync(lexical).normalize('NFC');
      } catch {
        // the file does not exist yet: the normalized path is checked
      }
      // the three ways the same file can be named: as asked, with its links followed, and as the disk names it
      const names = [lexical, resolved];
      try {
        names.push(fs.realpathSync.native(lexical).normalize('NFC'));
      } catch {}
      if (names.some((n) => isRefused(fold(n), dataDirs))) return '';
      return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep)) ? asWritten : '';
    } catch {
      return '';
    }
  };
  const check = ((rawPath: unknown) => resolve(rawPath) !== '') as ServableMediaCheck;
  check.resolve = resolve;
  return check;
}
