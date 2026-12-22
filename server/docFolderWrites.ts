/**
 * Where the server may save a file that a caller sends (12/22/2026).
 *
 * The routes that save a clip, a picture or a song «into the documentary's folder» took that folder from the caller
 * and wrote there whatever bytes came, under almost any name. Any folder of the disk would do — the one with the
 * programs that start with the Mac, the server's own code — so whoever could reach the server could run anything.
 *
 * A file is now saved only inside the folders where the documentaries live: iCloud's 0YouTube, and any other folder
 * the owner names in HUELLAS_DOC_FOLDER_ROOTS of the .env file (absolute paths, separated by «:»). A folder is judged
 * by the name the disk gives it — links followed, capitals as stored — so no way of writing a path leads out; and
 * the route writes into the very path that was judged, normalized (no «..» left in it).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface DocFolderWriteOptions {
  /** the folders whose inside may be written (absolute paths) */
  roots: string[];
}

export interface DocFolderTarget {
  /** '' when a file may be saved there; else why not, in a few words */
  why: string;
  /** the documentary's folder, normalized: the one to work with ('' when refused) */
  root: string;
  /** the folder the file goes into (the documentary's folder + the subfolder), normalized ('' when refused) */
  dir: string;
}

export interface DocFolderWriteCheck {
  /** '' when a file may be saved in that folder; else why not */
  why(rawDir: unknown): string;
  /** The folder that was judged, normalized — the one to write into — or '' when it is refused. */
  resolve(rawDir: unknown): string;
  /** The documentary's folder and the subfolder a file goes into, both judged. */
  target(rawRoot: unknown, subFolder?: unknown): DocFolderTarget;
}

/**
 * The name the disk gives a path: links followed, capitals as stored. The parts that do not exist yet (a folder about
 * to be created) stay as written — there is no link in what is not there. '' when it cannot be told.
 */
export function diskNameOf(absPath: string): string {
  let cur = absPath;
  const tail: string[] = [];
  for (let i = 0; i < 512; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e: any) {
      const code = e?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return '';
      // a link that leads nowhere is not «a part that does not exist yet»: writing through it would follow it
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return '';
      } catch {}
      const parent = path.dirname(cur);
      if (parent === cur) return '';
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return '';
}

/** HUELLAS_DOC_FOLDER_ROOTS → folders. Only absolute paths; never the whole disk. */
export function parseExtraDocFolderRoots(raw: unknown): string[] {
  const out: string[] = [];
  for (const part of String(raw ?? '').split(path.delimiter)) {
    const p = part.trim();
    if (!p || p.includes('\0') || !path.isAbsolute(p)) continue;
    const r = path.resolve(p);
    if (r === path.parse(r).root) continue;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** A plain file name: one name, of this folder — never «.», «..» or a path. */
export function isPlainFileName(name: unknown): boolean {
  const n = String(name ?? '');
  return n !== '' && n !== '.' && n !== '..' && !n.includes('/') && !n.includes('\0') && n === path.basename(n);
}

export function makeDocFolderWriteCheck(opts: DocFolderWriteOptions): DocFolderWriteCheck {
  const roots = (opts.roots || [])
    .map((r) => String(r ?? '').trim())
    .filter((r) => r && !r.includes('\0') && path.isAbsolute(r))
    .map((r) => path.resolve(r))
    .filter((r) => r !== path.parse(r).root);
  const judge = (rawDir: unknown): { dir: string; why: string } => {
    try {
      // as it came: nothing is decoded, «~» is not a folder of the user
      const s = String(rawDir ?? '').trim();
      if (!s) return { dir: '', why: 'sin carpeta' };
      if (s.includes('\0')) return { dir: '', why: 'ruta con un carácter nulo' };
      if (!path.isAbsolute(s)) return { dir: '', why: 'ruta relativa' };
      const dir = path.resolve(s);
      const onDisk = diskNameOf(dir).normalize('NFC');
      if (!onDisk) return { dir: '', why: 'no se pudo comprobar la carpeta' };
      for (const root of roots) {
        const r = diskNameOf(root).normalize('NFC');
        if (!r) continue;
        if (onDisk === r || onDisk.startsWith(r + path.sep)) return { dir, why: '' };
      }
      return { dir: '', why: 'fuera de las carpetas de los documentales' };
    } catch {
      return { dir: '', why: 'no se pudo comprobar la carpeta' };
    }
  };
  const target = (rawRoot: unknown, subFolder?: unknown): DocFolderTarget => {
    const root = judge(rawRoot);
    if (root.why) return { why: root.why, root: '', dir: '' };
    const sub = String(subFolder ?? '').trim();
    if (!sub) return { why: '', root: root.dir, dir: root.dir };
    // the subfolder is judged too: «..» (or a link) must not lead out of the documentaries' folders
    const dir = judge(path.join(root.dir, sub));
    if (dir.why) return { why: `subcarpeta: ${dir.why}`, root: '', dir: '' };
    return { why: '', root: root.dir, dir: dir.dir };
  };
  return {
    why: (rawDir) => judge(rawDir).why,
    resolve: (rawDir) => judge(rawDir).dir,
    target,
  };
}

/** The line for the log when a save is refused: what was asked for, never what was sent. */
export function describeFolderWriteRefusal(route: string, why: string, asked: { folderPath?: unknown; subFolder?: unknown; fileName?: unknown }): string {
  const q = (v: unknown, max: number) => {
    let s = '';
    try {
      s = String(v ?? '');
    } catch {}
    return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
  };
  return (
    `[GuardarEnCarpeta] ${String(route).replace(/[^\w./-]/g, '').slice(0, 60)}: NO se guardó (${String(why).slice(0, 80)}). ` +
    `Carpeta pedida: ${q(asked?.folderPath, 400)} · subcarpeta: ${q(asked?.subFolder, 80)} · archivo: ${q(asked?.fileName, 160)}`
  );
}
