import type { ChildProcess } from 'node:child_process';

/**
 * Asks a program we launched to finish, and ends it if it has not a few seconds later (a busy ffmpeg, or one that is
 * waiting for a file of iCloud, may not answer the first signal).
 */
export function stopChild(proc: ChildProcess, graceMs = 5000): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {}
  const timer = setTimeout(() => {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }, graceMs);
  proc.once('close', () => clearTimeout(timer));
}
