/**
 * Durable file operations for the document store (sync plan §3.3, §3.5). No imports from server.ts.
 *
 * - writeAtomicDurable: temp file, fsync, rename, fsync of the directory (from P0.2's docsFile.ts).
 * - appendDurable: append + fsync (journal lines).
 * - A fault injector lets tests simulate a full disk (ENOSPC) on any write.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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

export function writeAtomicDurable(targetPath: string, content: string | Buffer) {
  faultInjector?.('write', targetPath);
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
