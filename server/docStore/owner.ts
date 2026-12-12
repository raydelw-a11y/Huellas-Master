/**
 * Owner lock of the real store (sync plan §3.10): doc-store/OWNER.json.
 *
 * - Only a main-checkout process (`.git` is a directory) may open the default store; a worktree never reads or
 *   writes OWNER.json.
 * - The recorded owner is alive only when its pid exists AND its process start time, the boot session
 *   (kern.bootsessionuuid) and its exact command line (recorded at acquisition, whatever way it was launched:
 *   launchd's absolute path, `tsx server.ts` from the .command file, `npm run dev`, `dist/server.cjs`) all match: a
 *   pid reused after a reboot, or by another program, is not alive. A probe that fails (ps or sysctl timing out)
 *   counts as alive: the lock fails closed, never open.
 * - Read, decide and write happen under a small mutex (an exclusive mkdir), so two launches never both take it.
 * - A main-checkout server takes over a stale owner (or one recorded for another path) and logs it; it refuses only
 *   when a live server of the same checkout already owns the store (a second launch).
 * - Released from a synchronous process 'exit' listener (it still runs after flowPcManager's process.exit(0)).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readTextIfExists, writeAtomicDurable } from './fsx';

export interface OwnerInfo {
  checkoutPath: string;
  pid: number;
  procStartTime: string;
  bootSessionUuid: string;
  startedAt: number;
  storeVersion: number;
  /** the owner's exact command line and working directory when it took the lock */
  commandLine?: string;
  cwd?: string;
}

export interface OwnerProbes {
  pidAlive: (pid: number) => boolean;
  procStartTime: (pid: number) => string | null;
  bootSessionUuid: () => string;
  commandLine: (pid: number) => string | null;
}

function psField(pid: number, field: string): string | null {
  try {
    const out = execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export const realOwnerProbes: OwnerProbes = {
  pidAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e: any) {
      return e?.code === 'EPERM';
    }
  },
  procStartTime: (pid) => psField(pid, 'lstart'),
  bootSessionUuid: () => {
    try {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch {
      return '';
    }
  },
  commandLine: (pid) => psField(pid, 'command'),
};

/** True when `cwd` is a main checkout (`.git` is a directory), false for a worktree (`.git` is a file). */
export function isMainCheckout(cwd: string): boolean {
  try {
    return fs.statSync(path.join(cwd, '.git')).isDirectory();
  } catch {
    return false;
  }
}

export function ownerFile(storeDir: string) {
  return path.join(storeDir, 'OWNER.json');
}

/** False only when the owner is certainly gone; a probe that cannot answer keeps it alive (fail closed). */
export function ownerIsAlive(owner: OwnerInfo, probes: OwnerProbes): boolean {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!probes.pidAlive(owner.pid)) return false;
  const boot = probes.bootSessionUuid();
  if (owner.bootSessionUuid && boot && boot !== owner.bootSessionUuid) return false; // a reboot since
  const start = probes.procStartTime(owner.pid);
  if (start && owner.procStartTime && start !== owner.procStartTime) return false; // the pid was reused
  const cmd = probes.commandLine(owner.pid);
  if (cmd) {
    if (owner.commandLine) return cmd === owner.commandLine;
    // An owner file written before the command line was recorded.
    return /\bserver\.(ts|cjs|js)\b/.test(cmd);
  }
  return true;
}

/** An exclusive mkdir around read-decide-write; a mutex left by a killed process is cleared after 30 s. */
function withMutex<T>(storeDir: string, now: () => number, fn: () => T): T {
  const dir = path.join(storeDir, 'OWNER.lock.d');
  fs.mkdirSync(storeDir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e; // EACCES, ENOSPC…: the real error, not "busy"
      if (attempt >= 1) throw new Error('el candado del dueño está ocupado por otro arranque');
      let age = 0;
      try {
        age = now() - fs.statSync(dir).mtimeMs;
      } catch {}
      if (age < 30_000) throw new Error('el candado del dueño está ocupado por otro arranque');
      try {
        fs.rmdirSync(dir);
      } catch {}
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(dir);
    } catch {}
  }
}

export type OwnerLockResult =
  | { ok: true; info: OwnerInfo; tookOver?: OwnerInfo }
  | { ok: false; reason: 'worktree' | 'owned'; owner?: OwnerInfo };

export function acquireOwnerLock(opts: {
  storeDir: string;
  checkoutPath: string;
  isMain: boolean;
  storeVersion: number;
  pid?: number;
  probes?: OwnerProbes;
  now?: () => number;
  log?: (msg: string) => void;
}): OwnerLockResult {
  // A worktree never touches the real store's owner file.
  if (!opts.isMain) return { ok: false, reason: 'worktree' };
  const now = opts.now || (() => Date.now());
  return withMutex(opts.storeDir, now, () => acquireLocked(opts, now));
}

function acquireLocked(
  opts: Parameters<typeof acquireOwnerLock>[0],
  now: () => number
): OwnerLockResult {
  const probes = opts.probes || realOwnerProbes;
  const pid = opts.pid ?? process.pid;
  const file = ownerFile(opts.storeDir);
  let current: OwnerInfo | null = null;
  try {
    const text = readTextIfExists(file);
    if (text) current = JSON.parse(text) as OwnerInfo;
  } catch {
    current = null;
  }
  if (current && current.pid !== pid && current.checkoutPath === opts.checkoutPath && ownerIsAlive(current, probes)) {
    return { ok: false, reason: 'owned', owner: current };
  }
  const info: OwnerInfo = {
    checkoutPath: opts.checkoutPath,
    pid,
    procStartTime: probes.procStartTime(pid) || '',
    bootSessionUuid: probes.bootSessionUuid(),
    startedAt: now(),
    storeVersion: opts.storeVersion,
    commandLine: probes.commandLine(pid) || '',
    cwd: opts.pid === undefined ? process.cwd() : '',
  };
  writeAtomicDurable(file, JSON.stringify(info, null, 2));
  if (current && current.pid !== pid) {
    (opts.log || console.log)(
      `[DocStore] dueño anterior del almacén (pid ${current.pid}, ${current.checkoutPath}) no estaba vivo: se toma el relevo`
    );
    return { ok: true, info, tookOver: current };
  }
  return { ok: true, info };
}

/** Synchronous release (process 'exit'): only if the file still names this process. */
export function releaseOwnerLock(storeDir: string, pid: number = process.pid) {
  const file = ownerFile(storeDir);
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8')) as OwnerInfo;
    if (cur?.pid === pid) fs.unlinkSync(file);
  } catch {}
}
