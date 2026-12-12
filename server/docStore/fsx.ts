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
import { writeAtomicDurable as writeAtomicDurableRaw } from '../docsFile';

export type FsOp = 'write' | 'append' | 'mkdir';
type FaultInjector = (op: FsOp, filePath: string) => void;

let faultInjector: FaultInjector | null = null;

/** Tests only: called before every store write; throw to simulate a failure (e.g. an ENOSPC error). */
export function setFsFaultInjector(fn: FaultInjector | null) {
  faultInjector = fn;
}

export function enospcError(filePath: string): NodeJS.ErrnoException {
  const err = new Error(`ENOSPC: no space left on device, write '${filePath}'`) as NodeJS.ErrnoException;
  err.code = 'ENOSPC';
  return err;
}

export function isEnospc(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

export function ensureDir(dir: string) {
  faultInjector?.('mkdir', dir);
  fs.mkdirSync(dir, { recursive: true });
}

export function writeAtomicDurable(targetPath: string, content: string | Buffer) {
  faultInjector?.('write', targetPath);
  writeAtomicDurableRaw(targetPath, content);
}

/** Appends text and fsyncs the file before returning. */
export function appendDurable(filePath: string, text: string) {
  faultInjector?.('append', filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, text, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
