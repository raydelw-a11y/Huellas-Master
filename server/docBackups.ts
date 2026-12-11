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

  /** Deletes automatic backups outside the retention windows. Named backups are kept. */
  prune() {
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
