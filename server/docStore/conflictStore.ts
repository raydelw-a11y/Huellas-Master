/**
 * The conflict store (P2.1 design §7 L2, sync plan §2.10 «Where drops are shown»): every value the stale-echo filter
 * would not apply, with the value itself and the value it would have kept, so the P2.3 review (and later `reapply`)
 * can see what each drop is. In log mode nothing is dropped: the entries are evidence only.
 *
 * <storeDir>/conflicts/YYYY-MM-DD.jsonl (UTC day), one line per would-drop. Bounded: a value above VALUE_MAX bytes of
 * JSON is kept as its size and hash only; at most PER_WRITE_MAX entries per write (the rest only counted in the filter
 * log); DAY_CAP_BYTES per day; files older than RETENTION_DAYS are deleted (checked once per UTC day). Never throws.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical';
import { pathLabel, type Path } from '../../src/sync/core/paths';
import type { EchoReason, EchoSender, FilterMode, KSource } from '../../src/sync/core/staleEcho';

export const CONFLICT_VALUE_MAX = 64 * 1024;
export const CONFLICT_PER_WRITE_MAX = 200;
export const CONFLICT_DAY_CAP_BYTES = 50 * 1024 * 1024;
export const CONFLICT_RETENTION_DAYS = 30;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export interface ConflictSender {
  kind: EchoSender;
  actor?: string;
  deviceKey?: string;
  route?: string;
  commit?: string;
}

/** A value as kept: inline up to VALUE_MAX bytes of JSON, else only its size and hash. */
export type KeptValue = { v: unknown } | { absent: true } | { bytes: number; hash: string };

export interface ConflictEntry {
  v: 1;
  id: string;
  at: string;
  docId: string;
  /** the path as the CLI writes it */
  path: string;
  /** the raw path */
  p: Path;
  /** the filter's reason, or `github-<decision>` for a GitHub Pages change P4's ingestion did not apply */
  reason: EchoReason | `github-${string}`;
  mode: FilterMode;
  sender: ConflictSender;
  curRev: number;
  k: number | null;
  kSource: KSource;
  matchedRev?: number;
  matchedOriginKey?: string;
  /** the value the write carried (applied in log mode) */
  value: KeptValue;
  /** the value the filter would have kept (the stored value before the write) */
  kept: KeptValue;
  /** P2.3: false when the filter dropped the value (a flag in enforce); absent = applied (log mode) */
  applied?: boolean;
  /** P4 ingestion: why, in the owner's words, and the doc's title */
  message?: string;
  title?: string;
}

export function keepValue(v: unknown): KeptValue {
  if (v === undefined) return { absent: true };
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    return { bytes: -1, hash: '' };
  }
  if (json === undefined) return { absent: true };
  const bytes = Buffer.byteLength(json, 'utf8');
  return bytes <= CONFLICT_VALUE_MAX ? { v } : { bytes, hash: hashValue(v) };
}

let idCounter = 0;

/** A short id, unique within this process and sortable by time. */
export function newConflictId(atMs: number): string {
  idCounter = (idCounter + 1) % 1_000_000;
  return `c${atMs.toString(36)}-${idCounter.toString(36)}`;
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

const prunedDays = new Map<string, string>();

/** Deletes day files older than the retention (once per UTC day per directory). */
export function pruneConflicts(storeDir: string, nowMs: number, retentionDays = CONFLICT_RETENTION_DAYS): number {
  const dir = path.join(storeDir, 'conflicts');
  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (prunedDays.get(dir) === today) return 0;
  prunedDays.set(dir, today);
  let removed = 0;
  try {
    const cutoff = new Date(nowMs - retentionDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
    for (const name of fs.readdirSync(dir)) {
      const m = DAY_FILE.exec(name);
      if (m && m[1] < cutoff) {
        try {
          fs.unlinkSync(path.join(dir, name));
          removed++;
        } catch {}
      }
    }
  } catch {}
  return removed;
}

/** Appends the entries of one write; returns how many were written (0 on a full day or an I/O error). */
export function appendConflicts(storeDir: string, entries: ConflictEntry[], nowMs: number): number {
  if (!entries.length) return 0;
  try {
    const dir = path.join(storeDir, 'conflicts');
    fs.mkdirSync(dir, { recursive: true });
    pruneConflicts(storeDir, nowMs);
    const file = path.join(dir, `${dayOf(entries[0].at)}.jsonl`);
    try {
      if (fs.statSync(file).size > CONFLICT_DAY_CAP_BYTES) return 0;
    } catch {}
    const list = entries.slice(0, CONFLICT_PER_WRITE_MAX);
    fs.appendFileSync(file, list.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
    return list.length;
  } catch {
    return 0;
  }
}

/** Builds one entry (the path label and the kept values computed here). */
export function conflictEntry(args: Omit<ConflictEntry, 'v' | 'id' | 'path' | 'at' | 'value' | 'kept'> & {
  atMs: number;
  value: unknown;
  kept: unknown;
}): ConflictEntry {
  const { atMs, value, kept, ...rest } = args;
  return {
    v: 1,
    id: newConflictId(atMs),
    at: new Date(atMs).toISOString(),
    path: pathLabel(rest.p),
    ...rest,
    value: keepValue(value),
    kept: keepValue(kept),
  };
}

export interface ConflictQuery {
  /** only this doc */
  docId?: string;
  /** days back from now (1..30, default 7) */
  days?: number;
  /** newest first, at most this many (default 100) */
  limit?: number;
  nowMs: number;
  /** read at most this many bytes from the end of each day file (default 16 MB) */
  maxBytesPerFile?: number;
}

/** The newest entries first. Unreadable lines are skipped. */
export function readConflicts(storeDir: string, q: ConflictQuery): { entries: ConflictEntry[]; truncated: boolean } {
  const dir = path.join(storeDir, 'conflicts');
  const days = Math.min(Math.max(1, Math.floor(q.days ?? 7)), CONFLICT_RETENTION_DAYS);
  const limit = Math.max(1, Math.floor(q.limit ?? 100));
  const maxBytes = q.maxBytesPerFile ?? 16 * 1024 * 1024;
  const since = new Date(q.nowMs - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => {
      const m = DAY_FILE.exec(n);
      return !!m && m[1] >= since;
    });
  } catch {
    return { entries: [], truncated: false };
  }
  names.sort().reverse();
  const out: ConflictEntry[] = [];
  let truncated = false;
  for (const name of names) {
    let text = '';
    try {
      const file = path.join(dir, name);
      const size = fs.statSync(file).size;
      if (size > maxBytes) {
        truncated = true;
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(maxBytes);
          fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
          text = buf.toString('utf8');
          text = text.slice(text.indexOf('\n') + 1);
        } finally {
          fs.closeSync(fd);
        }
      } else text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rows = text.split('\n');
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i].trim();
      if (!row) continue;
      let e: ConflictEntry;
      try {
        e = JSON.parse(row);
      } catch {
        continue;
      }
      if (q.docId && e.docId !== q.docId) continue;
      out.push(e);
      if (out.length >= limit) return { entries: out, truncated: true };
    }
  }
  return { entries: out, truncated };
}
