import { execFile } from 'node:child_process';

// How short of memory the Mac is (macOS's own level: 1 green, 2 yellow, 4 red), looked at every 10 seconds at most.
let level = 1;
let lookedAt = 0;
const look = () => {
  if (process.platform !== 'darwin' || Date.now() - lookedAt < 10_000) return;
  lookedAt = Date.now();
  execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 5000 }, (err, out) => {
    const n = Number(String(out || '').trim());
    if (!err && n > 0) level = n;
  });
};
look();

/** Gemini tabs that may be open at once: 5 (the user, 12/28/2026); in yellow no more than the 3 of before, in red one. */
export function geminiTabsNow(): number {
  look();
  return level >= 4 ? 1 : level >= 2 ? 3 : 5;
}
