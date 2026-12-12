/**
 * Burst compaction of the journal (sync plan §3.3).
 *
 * A burst is consecutive changes to one path by one origin with less than 10 minutes between them. Once it is
 * closed (its last change is 10 minutes old, or another origin changed the path after it), only its first previous
 * value and its last new value keep their bytes; every intermediate value is dropped but its hashes stay on its op,
 * so stale echoes of an intermediate value are still caught and hash checks at any rev stay exact. docAtRev inside a
 * compacted burst reports the boundary.
 *
 * A month file is rewritten atomically (temp file, fsync, rename, fsync of the directory): a crash leaves the old
 * file or the new one, never a mix. Unreferenced blobs are deleted only after every rewrite.
 */
import fs from 'node:fs';
import { pathKey } from '../../src/sync/core/paths';
import { isBlobRef, type BlobStore } from './blobs';
import { Journal, type JournalLine, type JournalOp } from './journal';
import { originKeyOf } from './index';

export const BURST_GAP_MS = 10 * 60 * 1000;
const LEAF_KINDS = new Set(['set', 'del', 'line']);

interface Ref {
  file: string;
  line: JournalLine;
  op: JournalOp;
  originKey: string;
}

function dropValue(op: JournalOp, which: 'pv' | 'nv'): boolean {
  if (op[which] === undefined) return false;
  if (op.dropped?.includes(which)) return false;
  delete op[which];
  op.dropped = [...(op.dropped || []), which];
  return true;
}

/** Compacts one doc's journal; returns how many values were dropped and which files were rewritten. */
export function compactDocJournal(journal: Journal, docId: string, nowMs: number): { dropped: number; filesRewritten: string[] } {
  const files = journal.files(docId);
  const byFile = new Map<string, JournalLine[]>();
  const refsByPath = new Map<string, Ref[]>();
  for (const file of files) {
    const out = { lines: [] as JournalLine[], torn: [] as any[], corrupt: [] as any[] };
    Journal.parseFile(file, fs.readFileSync(file, 'utf8'), out);
    if (out.corrupt.length || out.torn.length) {
      // Never rewrite a file we could not read completely.
      return { dropped: 0, filesRewritten: [] };
    }
    byFile.set(file, out.lines);
    for (const line of out.lines) {
      for (const op of line.ops) {
        if (!LEAF_KINDS.has(op.k)) continue;
        const key = pathKey(op.p);
        let list = refsByPath.get(key);
        if (!list) {
          list = [];
          refsByPath.set(key, list);
        }
        list.push({ file, line, op, originKey: originKeyOf(line.origin) });
      }
    }
  }
  const dirty = new Set<string>();
  let dropped = 0;
  for (const refs of refsByPath.values()) {
    refs.sort((a, b) => a.line.seq - b.line.seq);
    let start = 0;
    while (start < refs.length) {
      let end = start;
      while (
        end + 1 < refs.length &&
        refs[end + 1].originKey === refs[start].originKey &&
        refs[end + 1].line.at - refs[end].line.at < BURST_GAP_MS
      ) {
        end++;
      }
      const closed = end + 1 < refs.length || nowMs - refs[end].line.at >= BURST_GAP_MS;
      if (closed && end > start) {
        for (let i = start; i <= end; i++) {
          const r = refs[i];
          let changed = false;
          if (i > start) changed = dropValue(r.op, 'pv') || changed;
          if (i < end) changed = dropValue(r.op, 'nv') || changed;
          if (changed) {
            dropped++;
            dirty.add(r.file);
          }
        }
      }
      start = end + 1;
    }
  }
  for (const file of dirty) journal.rewriteFile(file, byFile.get(file)!);
  return { dropped, filesRewritten: [...dirty] };
}

/** Blob shas referenced by any journal line (garbage collection runs after every rewrite). */
export function referencedBlobs(journal: Journal): Set<string> {
  const refs = new Set<string>();
  for (const id of journal.docIds()) {
    for (const line of journal.readDoc(id).lines) {
      for (const op of line.ops) {
        if (isBlobRef(op.pv)) refs.add(op.pv.$blob);
        if (isBlobRef(op.nv)) refs.add(op.nv.$blob);
      }
    }
  }
  return refs;
}

export function compactAll(journal: Journal, blobs: BlobStore, nowMs: number) {
  let dropped = 0;
  const filesRewritten: string[] = [];
  for (const id of journal.docIds()) {
    const r = compactDocJournal(journal, id, nowMs);
    dropped += r.dropped;
    filesRewritten.push(...r.filesRewritten);
  }
  let blobsDeleted = 0;
  if (filesRewritten.length) {
    const keep = referencedBlobs(journal);
    for (const sha of blobs.list()) {
      if (!keep.has(sha)) {
        blobs.delete(sha);
        blobsDeleted++;
      }
    }
  }
  return { dropped, filesRewritten, blobsDeleted };
}
