/**
 * Projections and external edits (sync plan §3.5).
 *
 * - The live projection is today's file format (a JSON array pretty-printed with 2 spaces, sorted by updatedAt
 *   descending), built by joining cached per-doc strings: `buildProjectionText` gives exactly the bytes
 *   JSON.stringify(list, null, 2) would.
 * - The two tracked data files (git) are watched, never written: on a change the watcher waits for the file to
 *   settle, then computes its git blob sha. A sha the Mac pushed or ingested, or equal to HEAD's or origin/main's
 *   blob for that path, came from git and is silent. Anything else is quarantined (a copy) and reported.
 * - writeForeignCopy is the one helper for every copy kept in foreign/ (gzip, never applied).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { ensureDir, writeAtomicDurable } from './fsx';

export function prettyDocJson(doc: unknown): string {
  return JSON.stringify(doc, null, 2);
}

function indent2(text: string): string {
  return `  ${text.replace(/\n/g, '\n  ')}`;
}

/** The bytes of JSON.stringify(list, null, 2), from each doc's JSON.stringify(doc, null, 2). */
export function buildProjectionText(prettyDocs: ReadonlyArray<string>): string {
  if (prettyDocs.length === 0) return '[]';
  return `[\n${prettyDocs.map(indent2).join(',\n')}\n]`;
}

export interface ProjectionItem {
  id: string;
  updatedAt: string;
  pretty: string;
}

/** updatedAt descending (the legacy order), ties by id, so the output is deterministic. */
export function sortForProjection<T extends ProjectionItem>(items: T[]): T[] {
  const ms = (s: string) => {
    const n = Date.parse(s);
    return Number.isFinite(n) ? n : 0;
  };
  return [...items].sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** git's blob sha (sha1 of "blob <len>\0" + bytes). */
export function gitBlobSha(data: string | Buffer): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export function statStamp(file: string): FileStamp | null {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

export function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The newest copy kept with a label: `<label>-<ms>[-<sha12>][-<n>].json.gz`. */
function newestForeignCopy(foreignDir: string, label: string): { file: string; sha12: string | null } | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(foreignDir);
  } catch {
    return null;
  }
  const re = new RegExp(`^${escapeRegExp(label)}-(\\d+)(?:-([0-9a-f]{12}))?(?:-(\\d+))?\\.json\\.gz$`);
  let best: { file: string; sha12: string | null; at: number; n: number } | null = null;
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    const at = Number(m[1]);
    const n = Number(m[3] || 0);
    if (!best || at > best.at || (at === best.at && n > best.n)) best = { file: path.join(foreignDir, name), sha12: m[2] || null, at, n };
  }
  return best ? { file: best.file, sha12: best.sha12 } : null;
}

/**
 * Keeps a gzip copy in foreign/ and returns its path (sync plan §3.5; P1.3 §9.5): store quarantines, the legacy
 * file before a three-way import, import-foreign copies, tracked-file quarantines, leftovers of a first boot.
 * Atomic and fsynced; never overwrites an earlier copy. `dedupe`: the name carries the first 12 hex of the bytes'
 * sha256, and when the newest copy with this label has the same bytes nothing is written (its path is returned).
 */
export function writeForeignCopy(
  foreignDir: string,
  data: string | Buffer,
  label: string,
  opts: { now?: () => number; dedupe?: boolean } = {}
): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const at = opts.now ? opts.now() : Date.now();
  let base = `${label}-${at}`;
  if (opts.dedupe) {
    const sha12 = sha256Hex(buf).slice(0, 12);
    const newest = newestForeignCopy(foreignDir, label);
    if (newest && newest.sha12 === sha12) return newest.file;
    base = `${base}-${sha12}`;
  }
  ensureDir(foreignDir);
  let file = path.join(foreignDir, `${base}.json.gz`);
  for (let n = 1; fs.existsSync(file); n++) file = path.join(foreignDir, `${base}-${n}.json.gz`);
  writeAtomicDurable(file, zlib.gzipSync(buf));
  return file;
}

export interface TrackedFileDeps {
  /** blob shas the Mac pushed or ingested (meta.knownMainBlobs) */
  knownBlobs: () => ReadonlySet<string>;
  /** this path's blob sha at HEAD and at origin/main in the checkout ('' when unknown) */
  gitBlobShas: () => string[];
  quarantine: (info: { file: string; sha: string; bytes: Buffer; reason: string }) => void;
  /** shas already quarantined in an earlier run (persisted by the caller): not quarantined and reported again */
  alreadyQuarantined?: (sha: string) => boolean;
  now?: () => number;
  settleMs?: number;
}

export type TrackedFileVerdict = 'unchanged' | 'settling' | 'git' | 'quarantined' | 'missing';

/** Watches one tracked data file. Call `poll()` every couple of seconds; it never writes the file. */
export class TrackedFileWatcher {
  private lastStamp: FileStamp | null;
  private changedAt = 0;
  private pendingStamp: FileStamp | null = null;
  private quarantinedShas = new Set<string>();

  constructor(private readonly file: string, private readonly deps: TrackedFileDeps) {
    // No baseline: the file as found at boot is examined too (an edit made while the server was down).
    this.lastStamp = null;
  }

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  poll(): TrackedFileVerdict {
    const stamp = statStamp(this.file);
    if (!stamp) {
      this.lastStamp = null;
      return 'missing';
    }
    if (!this.pendingStamp && sameStamp(stamp, this.lastStamp)) return 'unchanged';
    if (!this.pendingStamp || !sameStamp(stamp, this.pendingStamp)) {
      // A change (or a further change while settling): wait for the file to settle.
      this.pendingStamp = stamp;
      this.changedAt = this.now();
      return 'settling';
    }
    if (this.now() - this.changedAt < (this.deps.settleMs ?? 10_000)) return 'settling';
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.file);
    } catch {
      // Not examined yet: try again on the next poll (the change is not dropped).
      this.changedAt = this.now();
      return 'settling';
    }
    this.pendingStamp = null;
    this.lastStamp = stamp;
    const sha = gitBlobSha(bytes);
    if (this.deps.knownBlobs().has(sha) || this.deps.gitBlobShas().includes(sha)) {
      // Back to a known version: the same foreign content written again later is reported again.
      this.quarantinedShas.clear();
      return 'git';
    }
    if (!this.quarantinedShas.has(sha) && !this.deps.alreadyQuarantined?.(sha)) {
      this.quarantinedShas.add(sha);
      this.deps.quarantine({ file: this.file, sha, bytes, reason: 'Edición externa ignorada (archivo del repositorio)' });
    }
    return 'quarantined';
  }
}
