/**
 * Projections and external edits (sync plan §3.5).
 *
 * - The live projection is today's file format (a JSON array pretty-printed with 2 spaces, sorted by updatedAt
 *   descending), built by joining cached per-doc strings: `buildProjectionText` gives exactly the bytes
 *   JSON.stringify(list, null, 2) would.
 * - The two tracked data files (git) are watched, never written: on a change the watcher waits for the file to
 *   settle, then computes its git blob sha. A sha the Mac pushed or ingested, or equal to HEAD's or origin/main's
 *   blob for that path, came from git and is silent. Anything else is quarantined (a copy) and reported.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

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
