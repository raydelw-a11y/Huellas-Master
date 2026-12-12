/**
 * Leaf index in memory (sync plan §3.3): per doc, path → the journal changes of that path within the 30-day
 * horizon {rev, ph, nh, originKey, lin, lseq, src, mids}. Built after `listen` (a long journal never lengthens the
 * restart window) and updated on every commit. Used from P2 by the stale-echo rule, auto-over-user and the
 * revert detector; until it is ready those checks wait for it.
 */
import { pathKey, type Path } from '../../src/sync/core/paths';
import type { JournalLine, MidChange, Origin } from './journal';

export interface LeafIndexEntry {
  rev: number;
  at: number;
  ph: string;
  nh: string;
  originKey: string;
  lin?: string;
  lseq?: number;
  src?: string;
  mids?: MidChange[];
}

export const JOURNAL_HORIZON_MS = 30 * 24 * 3600 * 1000;

export function originKeyOf(o: Origin | undefined): string {
  if (!o) return 'unknown';
  return [o.kind, o.actor || '', o.deviceKey || '', o.commit || ''].join('|');
}

export class LeafIndex {
  private byDoc = new Map<string, Map<string, LeafIndexEntry[]>>();
  ready = false;

  addLine(line: JournalLine) {
    if (!line.ops.length) return;
    let paths = this.byDoc.get(line.docId);
    if (!paths) {
      paths = new Map();
      this.byDoc.set(line.docId, paths);
    }
    const originKey = originKeyOf(line.origin);
    for (const op of line.ops) {
      const key = pathKey(op.p);
      let list = paths.get(key);
      if (!list) {
        list = [];
        paths.set(key, list);
      }
      const entry: LeafIndexEntry = { rev: line.rev, at: line.at, ph: op.ph, nh: op.nh, originKey };
      if (line.origin?.lin) entry.lin = line.origin.lin;
      if (typeof line.origin?.lseq === 'number') entry.lseq = line.origin.lseq;
      if (line.origin?.src) entry.src = line.origin.src;
      if (op.mids?.length) entry.mids = op.mids;
      list.push(entry);
    }
  }

  /** Builds from journal lines (any order); keeps only lines inside the horizon. */
  build(lines: Iterable<JournalLine>, nowMs: number, horizonMs = JOURNAL_HORIZON_MS) {
    this.byDoc.clear();
    const all = [...lines].filter((l) => nowMs - l.at <= horizonMs).sort((a, b) => a.seq - b.seq);
    for (const l of all) this.addLine(l);
    this.ready = true;
  }

  entries(docId: string, path: Path): LeafIndexEntry[] {
    return this.byDoc.get(docId)?.get(pathKey(path)) ?? [];
  }

  /** Changes of a path with rev > afterRev, oldest first. */
  entriesAfter(docId: string, path: Path, afterRev: number): LeafIndexEntry[] {
    return this.entries(docId, path).filter((e) => e.rev > afterRev);
  }

  dropDoc(docId: string) {
    this.byDoc.delete(docId);
  }

  stats() {
    let paths = 0;
    let entries = 0;
    for (const m of this.byDoc.values()) {
      paths += m.size;
      for (const l of m.values()) entries += l.length;
    }
    return { docs: this.byDoc.size, paths, entries, ready: this.ready };
  }
}
