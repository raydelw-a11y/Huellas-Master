/**
 * Automatic and named backups of the documentaries file (sync plan, phase P0.2, §3.9).
 *
 * Backups are gzip files in <store root>/doc-backups/, outside git and iCloud:
 * - "boot": before the first write after the server starts;
 * - "auto": every 30 minutes while writes happen;
 * - "daily": the first backup of each calendar day;
 * - named ones (any other label), taken by hand before risky steps. Named backups are never pruned.
 * Retention of the automatic ones: everything from the last 48 h, the newest per day for 30 days,
 * the newest per week for 6 months.
 *
 * Pure module: no imports from server.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeAtomicDurable } from './docsFile';

const AUTO_LABELS = new Set(['boot', 'auto', 'daily']);
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A backup write cut short (a kill, a crash) leaves `<name>.json.gz.tmp.<pid>.<…>` (async writer, writeAtomicDurable). */
const TEMP_NAME_RE = /\.json\.gz\.tmp\.\d+(?:\.\d+)*$/;
/** Far longer than any write takes (≈ 25 ms), so a write in progress is never swept. */
const TEMP_SWEEP_AGE_MS = 10 * 60 * 1000;
let asyncWriteSeq = 0;

/**
 * The backup payload without parsing or re-stringifying the 9 MB docs text (J29): with tombstones, the two JSON texts
 * concatenated inside the {documentaries, tombstones} wrapper that readText understands.
 */
function payloadOf(docsText: string, tombstonesText: string | null | undefined): string {
  return tombstonesText ? `{"documentaries":${docsText},"tombstones":${tombstonesText}}` : docsText;
}

export interface BackupEntry {
  file: string;
  name: string;
  label: string;
  at: number;
}

export function sanitizeBackupLabel(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'manual';
}

/** A label given by hand never collides with the automatic ones (which are pruned). */
export function namedBackupLabel(raw: unknown): string {
  const safe = sanitizeBackupLabel(raw);
  return AUTO_LABELS.has(safe) ? `named-${safe}` : safe;
}

function stamp(ms: number) {
  const d = new Date(ms);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(
    d.getUTCMinutes()
  )}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}Z`;
}

function parseStamp(name: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(name);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
}

export class DocBackups {
  readonly dir: string;
  private lastBackupAt = 0;
  private wroteSinceBackup = false;
  private bootBackupDone = false;
  private lastDailyDay = '';

  constructor(
    storeRoot: string,
    private readonly opts: { now?: () => number; log?: (m: string) => void } = {}
  ) {
    this.dir = path.join(storeRoot, 'doc-backups');
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(m: string) {
    (this.opts.log || ((x: string) => console.log(x)))(m);
  }

  list(): BackupEntry[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: BackupEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.json.gz')) continue;
      const at = parseStamp(name);
      if (!at) continue;
      const label = name.replace(/^\d{8}T\d{9}Z-/, '').replace(/\.json\.gz$/, '');
      out.push({ file: path.join(this.dir, name), name, label, at });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  hasAny(): boolean {
    return this.list().length > 0;
  }

  /** Writes a backup of the given file text. Returns the file path. */
  create(label: string, docsText: string, extras?: { tombstonesText?: string }): string {
    const safe = sanitizeBackupLabel(label);
    const at = this.now();
    const target = path.join(this.dir, `${stamp(at)}-${safe}.json.gz`);
    const payload = extras?.tombstonesText
      ? JSON.stringify({ documentaries: JSON.parse(docsText), tombstones: JSON.parse(extras.tombstonesText) })
      : docsText;
    writeAtomicDurable(target, zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 6 }));
    this.lastBackupAt = at;
    this.wroteSinceBackup = false;
    return target;
  }

  /** Reads a backup back as the documentaries list text. */
  readText(file: string): string {
    const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return raw;
    if (parsed && Array.isArray(parsed.documentaries)) return JSON.stringify(parsed.documentaries);
    throw new Error('not a documentaries backup');
  }

  newestText(): string | null {
    const all = this.list();
    for (let i = all.length - 1; i >= 0; i--) {
      try {
        return this.readText(all[i].file);
      } catch {}
    }
    return null;
  }

  /**
   * The newest AUTOMATIC backup (boot / auto / daily) as a list, for the store's first-boot seed checks (§3.4 step
   * 5.3). Named backups are skipped: one taken by hand from an older copy must not decide the checks.
   */
  newestAutomaticList(): any[] | null {
    const auto = this.list().filter((b) => AUTO_LABELS.has(b.label));
    for (let i = auto.length - 1; i >= 0; i--) {
      try {
        const list = JSON.parse(this.readText(auto[i].file));
        if (Array.isArray(list)) return list;
      } catch {}
    }
    return null;
  }

  /**
   * Like beforeWrite, for writers that have no file text at hand (the store, P1.3): the label is decided and the texts
   * are taken synchronously, only when a backup is due (boot, daily or every 30 minutes), so a write that needs none
   * costs nothing; the gzip, the write, the fsync and the rename run off the event loop (J29). Returns the promise of
   * the file (null when no backup was due or it failed); it never rejects and never throws.
   */
  beforeWriteLazy(docsTextFn: () => string | null, tombstonesTextFn?: () => string | null): Promise<string | null> {
    try {
      const nowMs = this.now();
      const day = new Date(nowMs).toISOString().slice(0, 10);
      let label: 'boot' | 'daily' | 'auto' | null = null;
      if (!this.bootBackupDone) label = 'boot';
      else if (day !== this.lastDailyDay && !this.hasDailyFor(day)) {
        // Marked before trying, so a failing daily backup is not retried on every write of the day.
        this.lastDailyDay = day;
        label = 'daily';
      } else if (nowMs - this.lastBackupAt >= 30 * 60 * 1000) label = 'auto';
      this.wroteSinceBackup = true;
      if (!label) return Promise.resolve(null);
      const docsText = docsTextFn();
      if (!docsText) return Promise.resolve(null);
      const tombstonesText = tombstonesTextFn ? tombstonesTextFn() : null;
      if (label === 'boot') {
        this.bootBackupDone = true;
        this.lastDailyDay = this.lastDailyDay || day;
      }
      return this.writeInBackground(label, docsText, tombstonesText, nowMs);
    } catch (err: any) {
      this.log(`[DocBackups] backup failed: ${err?.message || err}`);
      return Promise.resolve(null);
    }
  }

  /**
   * The boot backup of the store (P1.3 §10): the caller snapshots the texts at the end of the boot, before any write;
   * it is marked taken at once (no write after it takes another 'boot'), then written like beforeWriteLazy's.
   */
  bootBackupAsync(docsText: string, tombstonesText?: string | null): Promise<string | null> {
    try {
      const nowMs = this.now();
      this.bootBackupDone = true;
      this.lastDailyDay = this.lastDailyDay || new Date(nowMs).toISOString().slice(0, 10);
      if (!docsText) return Promise.resolve(null);
      return this.writeInBackground('boot', docsText, tombstonesText ?? null, nowMs);
    } catch (err: any) {
      this.log(`[DocBackups] backup failed: ${err?.message || err}`);
      return Promise.resolve(null);
    }
  }

  /** A named backup written off the event loop (POST /api/docs/backup in `on`). Rejects when it cannot be written. */
  createAsync(label: string, docsText: string, extras?: { tombstonesText?: string }): Promise<string> {
    const at = this.now();
    this.lastBackupAt = at;
    this.wroteSinceBackup = false;
    const target = path.join(this.dir, `${stamp(at)}-${sanitizeBackupLabel(label)}.json.gz`);
    return this.writeGzipAsync(target, payloadOf(docsText, extras?.tombstonesText));
  }

  /**
   * A named backup unless the newest backup with that label holds exactly these bytes (the store's first boot, J5: a
   * first boot retried after a failure does not pile up identical named backups, which are never pruned). Returns the
   * file, or null when it was skipped. Synchronous; throws when the write fails.
   */
  createUnlessSame(label: string, docsText: string): string | null {
    const safe = sanitizeBackupLabel(label);
    const same = this.list().filter((b) => b.label === safe);
    const newest = same[same.length - 1];
    if (newest) {
      try {
        if (zlib.gunzipSync(fs.readFileSync(newest.file)).equals(Buffer.from(docsText, 'utf8'))) return null;
      } catch {}
    }
    return this.create(label, docsText);
  }

  /** Marks the backup taken now (so later writes do not start another), then writes it; resolves null on failure. */
  private writeInBackground(label: string, docsText: string, tombstonesText: string | null, at: number): Promise<string | null> {
    this.lastBackupAt = at;
    const target = path.join(this.dir, `${stamp(at)}-${sanitizeBackupLabel(label)}.json.gz`);
    return this.writeGzipAsync(target, payloadOf(docsText, tombstonesText)).then(
      (file) => {
        try {
          this.prune();
        } catch {}
        return file;
      },
      (err: any) => {
        this.log(`[DocBackups] backup failed: ${err?.message || err}`);
        return null;
      }
    );
  }

  /** zlib.gzip on the threadpool, then temp file, fsync, rename and directory fsync, all asynchronous. */
  private async writeGzipAsync(target: string, payload: string): Promise<string> {
    const gz = await new Promise<Buffer>((resolve, reject) =>
      zlib.gzip(Buffer.from(payload, 'utf8'), { level: 6 }, (err, out) => (err ? reject(err) : resolve(out)))
    );
    await fs.promises.mkdir(this.dir, { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${++asyncWriteSeq}`;
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(tmp, 'w');
      let off = 0;
      while (off < gz.length) {
        const { bytesWritten } = await fh.write(gz, off, gz.length - off);
        if (!(bytesWritten > 0)) {
          const err = new Error(`ENOSPC: escritura incompleta de ${target}`) as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        }
        off += bytesWritten;
      }
      await fh.sync();
      await fh.close();
      fh = null;
      await fs.promises.rename(tmp, target);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
    try {
      const dh = await fs.promises.open(this.dir, 'r');
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch {
      // Some file systems refuse fsync on a directory; the rename already happened.
    }
    return target;
  }

  /**
   * Called right before each real write of the documentaries file, with the text currently on disk.
   * Takes the boot backup before the first write, the daily one on a new day, and an automatic one
   * when the last is 30 minutes old. Never throws.
   */
  beforeWrite(currentDiskText: string | null) {
    try {
      if (!currentDiskText) return;
      const nowMs = this.now();
      const day = new Date(nowMs).toISOString().slice(0, 10);
      if (!this.bootBackupDone) {
        this.create('boot', currentDiskText);
        this.bootBackupDone = true;
        this.lastDailyDay = this.lastDailyDay || day;
      } else if (day !== this.lastDailyDay && !this.hasDailyFor(day)) {
        // Marked before trying, so a failing daily backup is not retried on every write of the day.
        this.lastDailyDay = day;
        this.create('daily', currentDiskText);
      } else if (nowMs - this.lastBackupAt >= 30 * 60 * 1000) {
        this.create('auto', currentDiskText);
      }
      this.wroteSinceBackup = true;
      this.prune();
    } catch (err: any) {
      this.log(`[DocBackups] backup failed: ${err?.message || err}`);
    }
  }

  private hasDailyFor(day: string) {
    return this.list().some((b) => b.label === 'daily' && new Date(b.at).toISOString().slice(0, 10) === day);
  }

  /** Real time, never the injected clock: it is compared with file mtimes, which are real time too. */
  private sweepTempFiles(nowMs = Date.now()) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!TEMP_NAME_RE.test(name)) continue;
      const file = path.join(this.dir, name);
      try {
        if (nowMs - fs.statSync(file).mtimeMs > TEMP_SWEEP_AGE_MS) fs.unlinkSync(file);
      } catch {}
    }
  }

  /**
   * Deletes automatic backups outside the retention windows, and the temp files of backup writes cut short more than
   * 10 minutes ago (F26: list() never sees them, so nothing else would ever delete them). Named backups are kept.
   */
  prune() {
    this.sweepTempFiles();
    const nowMs = this.now();
    const auto = this.list().filter((b) => AUTO_LABELS.has(b.label));
    const keep = new Set<string>();
    const newestPerDay = new Map<string, BackupEntry>();
    const newestPerWeek = new Map<string, BackupEntry>();
    for (const b of auto) {
      const age = nowMs - b.at;
      if (age <= 48 * HOUR_MS) {
        keep.add(b.file);
        continue;
      }
      if (age <= 30 * DAY_MS) {
        const day = new Date(b.at).toISOString().slice(0, 10);
        const cur = newestPerDay.get(day);
        if (!cur || b.at > cur.at) newestPerDay.set(day, b);
        continue;
      }
      if (age <= 183 * DAY_MS) {
        const week = String(Math.floor(b.at / (7 * DAY_MS)));
        const cur = newestPerWeek.get(week);
        if (!cur || b.at > cur.at) newestPerWeek.set(week, b);
      }
    }
    for (const b of newestPerDay.values()) keep.add(b.file);
    for (const b of newestPerWeek.values()) keep.add(b.file);
    for (const b of auto) {
      if (keep.has(b.file)) continue;
      try {
        fs.unlinkSync(b.file);
      } catch {}
    }
  }
}
