// Files that live only in iCloud (12/26/2026). macOS shows them in their folder with their name and size, but their
// content is not on this Mac and the server cannot read them. Exporting, the gancho and Trailer 3 used to take them for
// present (and fail halfway) or for absent (and go on without them). Here they are asked to iCloud and waited for, and
// whoever asked is told when they did not come.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { exportSourceFor, isBrandReviewClip, opticalFlowFileOf, realDirLister, type DirLister, type ReviewClipIn } from './docReview';

type FileSize = { size: number; blocks: number };

export interface IcloudWaitOptions {
  /** Every time there are fewer left */
  progress?: (left: number, total: number) => void;
  cancelled?: () => boolean;
  /** Nothing has come down for this long: it stops waiting */
  quietMs?: number;
  pollMs?: number;
  /** For the tests: what the disk says, how iCloud is asked, the clock and the room left */
  sizeOf?: (file: string) => FileSize | null;
  ask?: (file: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  freeBytes?: (file: string) => number;
}

export interface IcloudWaitResult {
  /** Files still only in iCloud (empty = all of them are on this Mac) */
  missing: string[];
  cancelled: boolean;
  /** They do not fit on this disk: none was asked for */
  noRoom: boolean;
}

/** A file that did not come is asked for again: iCloud forgets some when it is busy. */
const ASK_AGAIN_MS = 60_000;
/** What has to be left free on the disk after they come down */
const ROOM_LEFT_BYTES = 10 * 1024 ** 3;

function sizeOnDisk(file: string): FileSize | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? { size: st.size, blocks: st.blocks } : null;
  } catch {
    return null;
  }
}

/** True for a file that is in its folder without its content on this Mac. An absent file is not one of these. */
export function isOnlyInIcloud(file: string, sizeOf: (file: string) => FileSize | null = sizeOnDisk): boolean {
  const st = file ? sizeOf(file) : null;
  return Boolean(st && st.size > 0 && st.blocks === 0);
}

function askIcloud(file: string): void {
  if (process.platform !== 'darwin' || process.env.HUELLAS_TEST_MODE === '1') return;
  // «brctl download» only asks: it answers at once and macOS brings the file down in the background
  execFile('brctl', ['download', file], { timeout: 20_000 }, () => {});
}

function freeOnDisk(file: string): number {
  try {
    const st = fs.statfsSync(path.dirname(file));
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return Infinity;
  }
}

/** Asks iCloud for the files that are only there and waits for them. The ones already here (or absent) cost nothing. */
export async function bringFromIcloud(files: Iterable<string>, opts: IcloudWaitOptions = {}): Promise<IcloudWaitResult> {
  const sizeOf = opts.sizeOf || sizeOnDisk;
  const ask = opts.ask || askIcloud;
  const now = opts.now || Date.now;
  const sleep = opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const quietMs = opts.quietMs ?? 5 * 60_000;
  const still = (list: string[]) => list.filter((f) => isOnlyInIcloud(f, sizeOf));

  let left = still([...new Set(files)]);
  const total = left.length;
  if (total === 0) return { missing: [], cancelled: false, noRoom: false };
  const bytes = left.reduce((sum, f) => sum + (sizeOf(f)?.size || 0), 0);
  if ((opts.freeBytes || freeOnDisk)(left[0]) - bytes < ROOM_LEFT_BYTES) return { missing: left, cancelled: false, noRoom: true };

  const askedAt = new Map<string, number>();
  let lastNews = now();
  opts.progress?.(total, total);
  for (;;) {
    if (opts.cancelled?.()) return { missing: left, cancelled: true, noRoom: false };
    for (const f of left) {
      if (now() - (askedAt.get(f) ?? -Infinity) < ASK_AGAIN_MS) continue;
      askedAt.set(f, now());
      ask(f);
    }
    await sleep(opts.pollMs ?? 2000);
    const rest = still(left);
    if (rest.length < left.length) {
      left = rest;
      lastNews = now();
      if (left.length > 0) opts.progress?.(left.length, total);
    }
    if (left.length === 0) return { missing: [], cancelled: false, noRoom: false };
    if (now() - lastNews >= quietMs) return { missing: left, cancelled: false, noRoom: false };
  }
}

/** Why it stopped, for the page. `what` says what was left undone: «No se ha exportado nada». */
export function icloudMissingText(r: IcloudWaitResult, what: string): string {
  const names = r.missing.slice(0, 4).map((f) => path.basename(f)).join(', ');
  const more = r.missing.length > 4 ? ` y ${r.missing.length - 4} más` : '';
  const files = r.missing.length === 1 ? 'Un archivo está solo en iCloud' : `${r.missing.length} archivos están solo en iCloud`;
  return r.noRoom
    ? `${files} y no hay sitio para bajarlos en esta Mac: ${names}${more}. ${what}; libera espacio y vuelve a intentarlo.`
    : `${files} y no terminan de bajar a esta Mac: ${names}${more}. ${what}; comprueba la conexión y vuelve a intentarlo.`;
}

/**
 * The files an export reads for its clips, each found as render-ffmpeg finds it: its slow motion already made instead of
 * its own file (16:9), else the first folder that has it, by its name or by its number. Not the Intro nor the Outro (the
 * app's own ones are used), nor the clips that are never opened (`unread`).
 */
export function exportClipFiles(
  clips: ReviewClipIn[],
  root: string,
  opts: { horizontal: boolean; filesAreNumbered: boolean; unread?: (clip: ReviewClipIn) => boolean; fsl?: DirLister }
): string[] {
  const fsl = opts.fsl || realDirLister;
  return clips.flatMap((c, i) => {
    if (isBrandReviewClip(c) || opts.unread?.(c)) return [];
    const file = (opts.horizontal && opticalFlowFileOf(c, fsl.exists)) || exportSourceFor(c, i, root, fsl, opts.filesAreNumbered);
    return file ? [file] : [];
  });
}

/** The files an ffmpeg order reads (what follows each `-i`). */
export function ffmpegInputs(args: string[]): string[] {
  return args.filter((_, i) => args[i - 1] === '-i');
}
