/**
 * Durable file operations for the document store (sync plan §3.3, §3.5). No imports from server.ts.
 *
 * - writeAtomicDurable: temp file, fsync, rename, fsync of the directory (from P0.2's docsFile.ts).
 * - appendDurable: append + fsync (journal lines).
 * - A fault injector lets tests simulate a full disk (ENOSPC) on any write.
 * - sweepStaleTemps: the temp files a kill mid-write left behind (G11), only an earlier process's.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { writeAllSync, writeAtomicDurable as writeAtomicDurableRaw } from '../docsFile';

export { writeAllSync };

export type FsOp = 'write' | 'append' | 'mkdir';
type FaultInjector = (op: FsOp, filePath: string) => void;

let faultInjector: FaultInjector | null = null;

/** Tests only: called before every store write; throw to simulate a failure (e.g. an ENOSPC error). */
export function setFsFaultInjector(fn: FaultInjector | null) {
  faultInjector = fn;
}

/** Lets other store modules honour the test fault injector. */
export function faultCheck(op: FsOp, filePath: string) {
  faultInjector?.(op, filePath);
}

export function enospcError(filePath: string): NodeJS.ErrnoException {
  const err = new Error(`ENOSPC: no space left on device, write '${filePath}'`) as NodeJS.ErrnoException;
  err.code = 'ENOSPC';
  return err;
}

/** A full disk, a quota or a file-size limit: no more bytes can be written. */
export function isEnospc(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT' || code === 'EFBIG';
}

export function ensureDir(dir: string) {
  faultInjector?.('mkdir', dir);
  fs.mkdirSync(dir, { recursive: true });
}

const noSyncRoots: string[] = [];

/**
 * A throwaway store (compare mode's shadow, in a temp dir) skips fsync under `dir`: nothing there has to survive a
 * crash, and F_FULLFSYNC costs tens of ms each. Never registered for the real store's directories.
 */
export function setNoSyncRoot(dir: string) {
  noSyncRoots.push(path.resolve(dir) + path.sep);
}

/** False under a no-sync root (see setNoSyncRoot). */
export function shouldSync(filePath: string): boolean {
  if (!noSyncRoots.length) return true;
  const r = path.resolve(filePath);
  return !noSyncRoots.some((root) => r.startsWith(root));
}

export function writeAtomicDurable(targetPath: string, content: string | Buffer) {
  faultInjector?.('write', targetPath);
  if (!shouldSync(targetPath)) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, targetPath);
    return;
  }
  writeAtomicDurableRaw(targetPath, content);
}

/**
 * Appends text and fsyncs the file before returning. A short or failed write is cut back to the size the file had,
 * so a half line is never left for the next append to glue onto; a new file also fsyncs its directory.
 */
export function appendDurable(filePath: string, text: string) {
  faultInjector?.('append', filePath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (!shouldSync(filePath)) {
    fs.appendFileSync(filePath, text, 'utf8');
    return;
  }
  const existed = fs.existsSync(filePath);
  const fd = fs.openSync(filePath, 'a');
  let sizeBefore = 0;
  try {
    sizeBefore = fs.fstatSync(fd).size;
    try {
      writeAllSync(fd, Buffer.from(text, 'utf8'));
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.ftruncateSync(fd, sizeBefore);
        fs.fsyncSync(fd);
      } catch {}
      throw err;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) fsyncDir(dir);
}

export function readTextIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function gzipText(text: string): Buffer {
  return zlib.gzipSync(Buffer.from(text, 'utf8'));
}

export function gunzipText(buf: Buffer): string {
  return zlib.gunzipSync(buf).toString('utf8');
}

export function fsyncDir(dir: string) {
  if (!shouldSync(path.join(dir, 'x'))) return;
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some file systems refuse fsync on a directory.
  }
}

// -------------------------------------------------------------------------------------------------------------------
// temp files left by a killed write (G11)
// -------------------------------------------------------------------------------------------------------------------

/**
 * The pid in the name of a temp file that writeAtomicDurable creates for a file named `base`: `<base>.tmp.<pid>.<ms>.<n>`
 * (docsFile's writer) or `<base>.tmp.<pid>` (the no-sync variant above). null for any other name, and when
 * `isTarget(base)` is false: only the temps of files the caller writes itself ever match.
 */
export function atomicTempWriterPid(name: string, isTarget: (base: string) => boolean): number | null {
  const m = /^(.+)\.tmp\.([1-9]\d{0,6})(?:\.\d+\.\d+)?$/.exec(name);
  return m && isTarget(m[1]) ? Number(m[2]) : null;
}

export interface TempSweepTarget {
  dir: string;
  /** the pid that wrote `name` when it is a temp of one of the caller's own files in `dir`; null otherwise */
  writerPid: (name: string) => number | null;
}

/** A sweep target: writeAtomicDurable's temps of the files in `dir` whose names pass `isTarget`. */
export function atomicTempTarget(dir: string, isTarget: (base: string) => boolean): TempSweepTarget {
  return { dir, writerPid: (name) => atomicTempWriterPid(name, isTarget) };
}

export interface TempSweepOptions {
  /** this process (default process.pid): its own temps are never swept */
  ownPid?: number;
  /** when this process started (default performance.timeOrigin): a temp modified since then is kept */
  processStartMs?: number;
  /** when the system booted (default now − os.uptime()): a temp older than that has no live writer, whatever its pid */
  systemBootMs?: number;
  /** a live pid may still be writing its temp, which is then kept (default kill(pid, 0); EPERM counts as alive) */
  pidAlive?: (pid: number) => boolean;
}

export interface TempSweepResult {
  /** the temps deleted */
  removed: string[];
  /** their bytes */
  bytes: number;
  /** temps of the targets that were kept: this process's, a live writer's, or modified since this process started */
  kept: string[];
}

function pidAliveByKill(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/**
 * Deletes the temp files that writes cut short by a kill left behind (G11). writeAtomicDurable removes its temp only
 * when the write throws, so the temp of a write killed before its rename (tsx SIGKILLs the server 30 ms after relaying
 * a SIGTERM that lands in a synchronous flush; the .command's KILL) stays forever, up to the target's size (9.7 MB for
 * data/live). A temp is deleted only when nothing can still be writing it: its name is a temp of one of the targets'
 * files, another process wrote it, it was last modified before this process started, and its writer is gone (the pid
 * in its name is not alive, or the file predates the system's boot). Real clock only (mtimes are real time). A file
 * that cannot be checked is kept; never throws.
 */
export function sweepStaleTemps(targets: ReadonlyArray<TempSweepTarget>, opts: TempSweepOptions = {}): TempSweepResult {
  const ownPid = opts.ownPid ?? process.pid;
  const processStartMs = opts.processStartMs ?? performance.timeOrigin;
  const systemBootMs = opts.systemBootMs ?? Date.now() - os.uptime() * 1000;
  const pidAlive = opts.pidAlive ?? pidAliveByKill;
  const out: TempSweepResult = { removed: [], bytes: 0, kept: [] };
  const seen = new Set<string>();
  for (const t of targets) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(t.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(t.dir, name);
      if (seen.has(file)) continue;
      let pid: number | null = null;
      try {
        pid = t.writerPid(name);
      } catch {
        pid = null;
      }
      if (pid === null) continue;
      seen.add(file);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile()) continue;
        let writerGone = false;
        if (pid !== ownPid && st.mtimeMs < processStartMs) {
          if (st.mtimeMs < systemBootMs) writerGone = true;
          else {
            try {
              writerGone = !pidAlive(pid);
            } catch {
              writerGone = false; // unknown: kept
            }
          }
        }
        if (!writerGone) {
          out.kept.push(file);
          continue;
        }
        fs.unlinkSync(file);
        out.removed.push(file);
        out.bytes += st.size;
      } catch {}
    }
  }
  return out;
}
