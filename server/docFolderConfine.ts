/**
 * The documentary's folder, kept inside the folders where the documentaries live (12/22/2026).
 *
 * Some forty places of the server ask one function for «the folder of this documentary», and most of them pass on
 * what the caller sent: a path, a folder name, a title. Whatever that function answered — any folder of the disk that
 * exists, even one written relative to the server's own folder — was then listed, cleaned up, written with fixed
 * names, or had its files moved and deleted. The answer is now judged in one place with the rule of the saves
 * (server/docFolderWrites.ts): inside iCloud's 0YouTube or a folder the owner named, by the name the disk gives it.
 * A folder outside is answered as «no folder», which every caller already handles.
 *
 * The verdict of a path is kept for a few seconds. The function is asked every few seconds by the watchers and once
 * per documentary by the searches, and judging a folder means asking the disk, which iCloud can make slow. Whoever
 * could swap a judged folder for a link in those seconds can already write inside the documentaries' folders.
 */

export interface FolderConfinerOptions {
  /** the folder as judged, normalized, or '' when it is outside (docFolderWrites.resolve) */
  resolve: (dir: string) => string;
  /** why it is outside, for the log (docFolderWrites.why) */
  why?: (dir: string) => string;
  /** how long a verdict is kept, in ms (0 = judged every time) */
  ttlMs?: number;
  /** how many verdicts are kept */
  max?: number;
  now?: () => number;
  /** told when a folder is refused: once per folder every `noticeEveryMs`, and never more than `maxNoticesPerMinute` */
  onRefused?: (dir: string, why: string) => void;
  noticeEveryMs?: number;
  maxNoticesPerMinute?: number;
  /** a refusal that is the disk failing to answer, not the folder being outside: never kept (default: «no se pudo comprobar») */
  isPassing?: (why: string) => boolean;
}

export interface FolderConfiner {
  /** The folder to work with (normalized), or '' when it is not one of the documentaries'. */
  (dir: unknown): string;
  stats(): { asked: number; judged: number; refused: number; kept: number };
}

export function makeFolderConfiner(opts: FolderConfinerOptions): FolderConfiner {
  const ttlMs = Math.max(0, Number(opts.ttlMs ?? 30_000) || 0);
  const max = Math.max(1, Math.floor(Number(opts.max ?? 400) || 400));
  const noticeEveryMs = Math.max(0, Number(opts.noticeEveryMs ?? 600_000) || 0);
  const now = opts.now || Date.now;
  const verdicts = new Map<string, { dir: string; at: number }>();
  const noticed = new Map<string, number>();
  const counts = { asked: 0, judged: 0, refused: 0 };
  const maxPerMinute = Math.max(1, Math.floor(Number(opts.maxNoticesPerMinute ?? 20) || 20));
  const isPassing = opts.isPassing || ((why: string) => /no se pudo comprobar/i.test(why));
  let minuteStart = -Infinity;
  let minuteLines = 0;
  const whyOf = (asked: string): string => {
    try {
      return opts.why ? String(opts.why(asked) || '') : '';
    } catch {
      return '';
    }
  };

  const notice = (asked: string, why: string) => {
    if (!opts.onRefused) return;
    const t = now();
    const last = noticed.get(asked);
    if (last !== undefined && t - last < noticeEveryMs) return;
    // (a caller that keeps changing the folder it asks for must not fill the log)
    if (t - minuteStart >= 60_000 || t < minuteStart) {
      minuteStart = t;
      minuteLines = 0;
    }
    if (minuteLines >= maxPerMinute) return;
    minuteLines++;
    if (noticed.size >= max) noticed.delete(noticed.keys().next().value as string);
    noticed.set(asked, t);
    try {
      opts.onRefused(asked, why || 'fuera de las carpetas de los documentales');
    } catch {}
  };

  const confine = ((raw: unknown): string => {
    let asked = '';
    try {
      asked = typeof raw === 'string' ? raw : String(raw ?? '');
    } catch {
      return '';
    }
    if (!asked.trim()) return '';
    counts.asked++;
    const t = now();
    const kept = ttlMs > 0 ? verdicts.get(asked) : undefined;
    if (kept && t - kept.at < ttlMs && t >= kept.at) {
      if (!kept.dir) counts.refused++;
      return kept.dir;
    }
    counts.judged++;
    let dir = '';
    try {
      dir = String(opts.resolve(asked) || '');
    } catch {
      dir = '';
    }
    const why = dir ? '' : whyOf(asked);
    // (the disk failing to answer is not «outside»: asked again next time — and neither is a refusal with no reason:
    // the folder was refused and, asked why a moment later, the disk answered «nothing wrong»)
    if (ttlMs > 0 && (dir || (opts.why ? Boolean(why) && !isPassing(why) : true))) {
      verdicts.delete(asked);
      if (verdicts.size >= max) verdicts.delete(verdicts.keys().next().value as string);
      verdicts.set(asked, { dir, at: t });
    }
    if (!dir) {
      counts.refused++;
      notice(asked, why);
    }
    return dir;
  }) as FolderConfiner;
  confine.stats = () => ({ ...counts, kept: verdicts.size });
  return confine;
}

/** The line for the log when a folder is not one of the documentaries': the folder asked for, cut short. */
export function describeFolderOutside(dir: string, why: string): string {
  let s = '';
  try {
    s = String(dir ?? '');
  } catch {}
  return `[FolderGuard] No es la carpeta de un documental (${String(why).slice(0, 80)}): ${JSON.stringify(s.length > 300 ? `${s.slice(0, 300)}…` : s)}`;
}
