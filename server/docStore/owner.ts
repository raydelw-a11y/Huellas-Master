/**
 * Owner lock of the real store (sync plan §3.10): doc-store/OWNER.json.
 *
 * - Only a main-checkout process (`.git` is a directory) may open the default store; a worktree never reads or
 *   writes OWNER.json.
 * - The recorded owner is alive only when its pid exists AND its process start time, the boot session
 *   (kern.bootsessionuuid) and a command line containing that checkout's server.ts all match: a pid reused after a
 *   reboot, or by another program, is not alive.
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

export function ownerIsAlive(owner: OwnerInfo, probes: OwnerProbes): boolean {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!probes.pidAlive(owner.pid)) return false;
  if (probes.procStartTime(owner.pid) !== owner.procStartTime) return false;
  if (owner.bootSessionUuid && probes.bootSessionUuid() !== owner.bootSessionUuid) return false;
  const cmd = probes.commandLine(owner.pid) || '';
  return cmd.includes(path.join(owner.checkoutPath, 'server.ts'));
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
    startedAt: opts.now ? opts.now() : Date.now(),
    storeVersion: opts.storeVersion,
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
