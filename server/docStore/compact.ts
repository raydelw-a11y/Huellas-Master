/**
 * Burst compaction and retention of the journal (sync plan §3.3).
 *
 * A burst is consecutive changes to one path by one origin (same origin key, lineage and source) with less than 10
 * minutes between them, where each change starts from the value the one before it left (prev hash = previous new
 * hash) and no other change to an enclosing or enclosed path came in between. Lines with a mark (create, delete,
 * undelete, restore, migration) never join a burst. Once a burst is closed (its last change is 10 minutes old, or
 * another change of the path came after it), only its first previous value and its last new value keep their bytes;
 * every intermediate value is dropped but its hashes stay on its op, so stale echoes of an intermediate value are
 * still caught and hash checks at any rev stay exact. docAtRev inside a compacted burst reports the boundary.
 *
 * Replay safety: forward replay needs the NEW value of every line above the doc's checkpoint. So a new value is
 * dropped only from lines at or below `protectNvAboveRev` (the older of the checkpoint's and its .bak's revs);
 * previous values are never needed by replay.
 *
 * Retention: a whole month file (never the newest) whose lines are all older than 30 days and at or below the
 * protected rev is deleted.
 *
 * A month file is rewritten atomically (temp file, fsync, rename, fsync of the directory): a crash leaves the old
 * file or the new one, never a mix. Unreferenced blobs are deleted only after every rewrite, and only blobs that no
 * journal file mentions at all (a damaged line still keeps its blobs; a journal that cannot be read completely keeps
 * them all).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from '../../src/sync/core/paths';
import type { BlobStore } from './blobs';
import { Journal, type DocJournalRead, type JournalLine, type JournalOp } from './journal';
import { originKeyOf, JOURNAL_HORIZON_MS } from './index';
import { fsyncDir } from './fsx';

export const BURST_GAP_MS = 10 * 60 * 1000;

export interface CompactOptions {
  /** no new value is dropped from a line whose rev is above this (default 0: none is) */
  protectNvAboveRev?: (docId: string) => number;
  /** journal retention (default 30 days); 0 or less disables it */
  retentionMs?: number;
}

interface Ref {
  file: string;
  line: JournalLine;
  op: JournalOp;
  key: string;
  burstKey: string;
}

/** One origin for bursts: origin key, lineage and source. */
export function burstKeyOf(line: Pick<JournalLine, 'origin'>): string {
  const o = line.origin;
  return `${originKeyOf(o)}|${o?.lin || ''}|${o?.src || ''}`;
}

function dropValue(op: JournalOp, which: 'pv' | 'nv'): boolean {
  if (op[which] === undefined) return false;
  if (op.dropped?.includes(which)) return false;
  delete op[which];
  op.dropped = [...(op.dropped || []), which];
  return true;
}

function related(a: string, b: string): boolean {
  return a !== b && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
}

/** Compacts one doc's journal; returns how many values were dropped and which files were rewritten or deleted. */
export function compactDocJournal(
  journal: Journal,
  docId: string,
  nowMs: number,
  opts: CompactOptions = {}
): { dropped: number; filesRewritten: string[]; filesDeleted: string[] } {
  const files = journal.files(docId);
  const protect = opts.protectNvAboveRev ? opts.protectNvAboveRev(docId) : 0;
  const byFile = new Map<string, JournalLine[]>();
  const refsByPath = new Map<string, Ref[]>();
  const allOps: Array<{ seq: number; key: string }> = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const out: DocJournalRead = { lines: [], torn: [], corrupt: [], unterminated: [] };
    Journal.parseFile(file, fs.readFileSync(file, 'utf8'), out, i === files.length - 1);
    if (out.corrupt.length || out.torn.length) {
      // Never rewrite a file of a journal we could not read completely.
      return { dropped: 0, filesRewritten: [], filesDeleted: [] };
    }
    byFile.set(file, out.lines);
    for (const line of out.lines) {
      const burstKey = burstKeyOf(line);
      for (const op of line.ops) {
        const key = pathKey(op.p);
        allOps.push({ seq: line.seq, key });
        let list = refsByPath.get(key);
        if (!list) {
          list = [];
          refsByPath.set(key, list);
        }
        list.push({ file, line, op, key, burstKey });
      }
    }
  }
  allOps.sort((a, b) => a.seq - b.seq);
  const firstAfter = (seq: number) => {
    let lo = 0;
    let hi = allOps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (allOps[mid].seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  /** A change to an enclosing or enclosed path strictly between two changes of `key`. */
  const touchedBetween = (key: string, a: number, b: number) => {
    for (let i = firstAfter(a); i < allOps.length && allOps[i].seq < b; i++) {
      if (related(allOps[i].key, key)) return true;
    }
    return false;
  };

  const dirty = new Set<string>();
  let dropped = 0;
  for (const refs of refsByPath.values()) {
    refs.sort((a, b) => a.line.seq - b.line.seq);
    let start = 0;
    while (start < refs.length) {
      let end = start;
      if (!refs[start].line.mark) {
        while (end + 1 < refs.length) {
          const cur = refs[end];
          const next = refs[end + 1];
          if (
            next.line.mark ||
            next.burstKey !== cur.burstKey ||
            next.line.at - cur.line.at >= BURST_GAP_MS ||
            next.op.ph !== cur.op.nh ||
            touchedBetween(cur.key, cur.line.seq, next.line.seq)
          ) {
            break;
          }
          end++;
        }
      }
      const closed = end + 1 < refs.length || nowMs - refs[end].line.at >= BURST_GAP_MS;
      if (closed && end > start) {
        for (let i = start; i <= end; i++) {
          const r = refs[i];
          let changed = false;
          if (i > start) changed = dropValue(r.op, 'pv') || changed;
          if (i < end && r.line.rev <= protect) changed = dropValue(r.op, 'nv') || changed;
          if (changed) {
            dropped++;
            dirty.add(r.file);
          }
        }
      }
      start = end + 1;
    }
  }

  // Retention: whole old month files below the protected rev (never the newest file).
  const filesDeleted: string[] = [];
  const retentionMs = opts.retentionMs ?? JOURNAL_HORIZON_MS;
  if (retentionMs > 0) {
    for (const file of files.slice(0, -1)) {
      const lines = byFile.get(file) || [];
      if (lines.every((l) => l.at < nowMs - retentionMs && l.rev <= protect)) filesDeleted.push(file);
    }
  }
  const filesRewritten: string[] = [];
  for (const file of dirty) {
    if (filesDeleted.includes(file)) continue;
    journal.rewriteFile(file, byFile.get(file)!);
    filesRewritten.push(file);
  }
  for (const file of filesDeleted) {
    fs.unlinkSync(file);
    fsyncDir(path.dirname(file));
  }
  return { dropped, filesRewritten, filesDeleted };
}

const BLOB_REF_RE = /"\$blob":"([0-9a-f]{64})"/g;

/**
 * Blob shas mentioned anywhere in the journal, read as raw text (a line that will not parse still keeps the blobs
 * it names, so a doc being recovered by hand never loses them). Fails closed (F05): a folder that cannot be listed
 * or a month file that cannot be read (EACCES, EIO, a file too big for one string) throws, because it may name any
 * blob; only a file gone since the listing is skipped (it names nothing any more).
 */
export function referencedBlobs(journal: Journal): Set<string> {
  const refs = new Set<string>();
  for (const file of journal.monthFilesStrict()) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    for (const m of text.matchAll(BLOB_REF_RE)) refs.add(m[1]);
  }
  return refs;
}

/**
 * Blob garbage collection alone: deletes every blob no journal file mentions. Synchronous from the scan to the
 * last delete, so a blob written by a commit (whose journal line names it before the commit returns) is never
 * collected; compactAsync runs it as its one final step (P1.3 J27). When the journal cannot be read completely,
 * nothing is deleted and `skipped` says why (F05).
 */
export function gcBlobs(journal: Journal, blobs: BlobStore): { deleted: number; skipped?: string } {
  const all = blobs.list();
  // No blob on disk: nothing to collect, and no journal scan.
  if (!all.length) return { deleted: 0 };
  let keep: Set<string>;
  try {
    keep = referencedBlobs(journal);
  } catch (err) {
    return { deleted: 0, skipped: String((err as any)?.message || err) };
  }
  let deleted = 0;
  for (const sha of all) {
    if (!keep.has(sha)) {
      blobs.delete(sha);
      deleted++;
    }
  }
  return { deleted };
}

export interface CompactResult {
  dropped: number;
  filesRewritten: string[];
  filesDeleted: string[];
  blobsDeleted: number;
  /** the blob GC deleted nothing because the journal could not be read completely (F05) */
  gcSkipped?: string;
}

export function compactAll(journal: Journal, blobs: BlobStore, nowMs: number, opts: CompactOptions = {}): CompactResult {
  let dropped = 0;
  const filesRewritten: string[] = [];
  const filesDeleted: string[] = [];
  for (const id of journal.docIds()) {
    const r = compactDocJournal(journal, id, nowMs, opts);
    dropped += r.dropped;
    for (const f of r.filesRewritten) filesRewritten.push(f);
    for (const f of r.filesDeleted) filesDeleted.push(f);
  }
  const out: CompactResult = { dropped, filesRewritten, filesDeleted, blobsDeleted: 0 };
  if (filesRewritten.length || filesDeleted.length) {
    const gc = gcBlobs(journal, blobs);
    out.blobsDeleted = gc.deleted;
    if (gc.skipped) out.gcSkipped = gc.skipped;
  }
  return out;
}
