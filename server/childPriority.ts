/**
 * Priority of the heavy tools the server starts (12/13/2026).
 *
 * With Etapa 11, Viral Clips, voices and Gemini orders running at once, the Mac reached a load of 547 on 8 cores:
 * FFmpeg and the Python recognisers ran at the server's own priority, the server barely got the CPU, its listen
 * queue filled up (local /api/version timed out) and the Cloudflare tunnel was recreated because the server was
 * slow, which changed the iPhone's address.
 *
 * Every heavy tool (FFmpeg, the Python aligners/recognisers, sips, unzip, the face detector…) started through
 * these spawn/execFile/exec wrappers runs at nice BACKGROUND_TOOL_NICE, so the server and cloudflared keep
 * getting the CPU. Their children (FFmpeg started by a Python script) inherit it. The one exception is the user's
 * own export from the editor (`/api/editor/render-ffmpeg`, user lane): it runs inside runAtFullPriority and keeps
 * the priority it always had. Light tools (osascript, brctl, git, ioreg…) are left alone.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import * as cp from 'child_process';
import os from 'os';
import path from 'path';

export const BACKGROUND_TOOL_NICE = 10;

const fullPriority = new AsyncLocalStorage<boolean>();

/** Runs fn (and everything it starts, sync or async) with the heavy tools at their normal priority */
export function runAtFullPriority<T>(fn: () => T): T {
  return fullPriority.run(true, fn);
}
/** Runs fn with the heavy tools lowered again (inside a runAtFullPriority context) */
export function runAtBackgroundPriority<T>(fn: () => T): T {
  return fullPriority.run(false, fn);
}

const HEAVY_TOOL = /^(ffmpeg|ffprobe|python(\d+(\.\d+)*)?|sips|unzip|zip|ditto|swiftc|detect-faces[\w.-]*)$/i;
const HEAVY_IN_SHELL = /(^|[\s"'/])(ffmpeg|ffprobe|python3?|sips|unzip)(["'\s]|$)/i;

export function isHeavyTool(file: unknown): boolean {
  return HEAVY_TOOL.test(path.basename(String(file || '')));
}

/** Lowers a started child to `level` (never raises it: a child already lower stays where it is) */
export function lowerChildPriority(child: { pid?: number } | null | undefined, level = BACKGROUND_TOOL_NICE): void {
  const pid = child?.pid;
  if (!pid) return;
  try {
    if (os.getPriority(pid) < level) os.setPriority(pid, level);
  } catch {}
}

function maybeLower<C extends { pid?: number }>(child: C, heavy: boolean): C {
  if (heavy && fullPriority.getStore() !== true) lowerChildPriority(child);
  return child;
}

export const spawn = ((file: any, ...rest: any[]) => maybeLower((cp.spawn as any)(file, ...rest), isHeavyTool(file))) as typeof cp.spawn;
export const execFile = ((file: any, ...rest: any[]) =>
  maybeLower((cp.execFile as any)(file, ...rest), isHeavyTool(file))) as typeof cp.execFile;
export const exec = ((command: any, ...rest: any[]) =>
  maybeLower((cp.exec as any)(command, ...rest), HEAVY_IN_SHELL.test(String(command || '')))) as typeof cp.exec;

/** Async execFile for a heavy tool: resolves with stdout as a Buffer (rejects on error / non-zero exit) */
export function execFileBuffer(file: string, args: string[], opts: { timeout?: number; maxBuffer?: number } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'buffer', timeout: opts.timeout ?? 0, maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout as Buffer)
    );
  });
}
/** Async execFile resolving with stdout/stderr as text and whether it exited cleanly; never rejects */
export function execFileText(
  file: string,
  args: string[],
  opts: { timeout?: number; maxBuffer?: number } = {}
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: opts.timeout ?? 0, maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}
/** `chflags nohidden` without waiting for it (the flag only keeps Finder from hiding a file) */
export function unhideFileLater(file: string): void {
  try {
    cp.execFile('/usr/bin/chflags', ['nohidden', file], { timeout: 20000 }, () => {});
  } catch {}
}
