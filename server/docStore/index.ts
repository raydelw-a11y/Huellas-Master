/**
 * Leaf index in memory (sync plan §3.3): per doc, path → the journal changes of that path within the 30-day
 * horizon {rev, ph, nh, originKey, lin, lseq, src, mids}. Built after `listen` (a long journal never lengthens the
 * restart window), one doc at a time (beginBuild → [beginDoc →] addDocLines per doc → finishBuild, P1.3 J27), and
 * updated on every commit to a doc already indexed (a doc being read over several steps keeps its commits for
 * addDocLines). Used by the agent half of the stale-echo rule and the revert detector (P1.3, log
 * mode) and from P2 by the stale-echo rule and auto-over-user; until a doc is indexed those checks skip and count.
 */
import { pathKey, type Path } from '../../src/sync/core/paths';
import type { OpKind } from '../../src/sync/core/leaves';
import type { JournalLine, MidChange, Origin } from './journal';

export interface LeafIndexEntry {
  rev: number;
  at: number;
  ph: string;
  nh: string;
  originKey: string;
  k?: OpKind;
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
  /** docs whose journal is in the index while a build runs (once ready, every doc is) */
  private indexedDocs = new Set<string>();
  /** docs the async build is reading over several steps: lines committed meanwhile wait here for addDocLines */
  private building = new Map<string, JournalLine[]>();
  private buildNowMs = 0;
  private buildHorizonMs = JOURNAL_HORIZON_MS;
  private serial = 0;
  ready = false;
  /** why the last build failed (null when it did not): shown in /api/status (P1.3 J28) */
  error: string | null = null;

  /** +1 on each beginBuild: an async build whose serial changed stops (another build took over). */
  get buildSerial(): number {
    return this.serial;
  }

  addLine(line: JournalLine) {
    const waiting = this.building.get(line.docId);
    if (waiting) {
      waiting.push(line);
      return;
    }
    this.addEntries(line);
  }

  private addEntries(line: JournalLine) {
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
      const entry: LeafIndexEntry = { rev: line.rev, at: line.at, ph: op.ph, nh: op.nh, originKey, k: op.k };
      if (line.origin?.lin) entry.lin = line.origin.lin;
      if (typeof line.origin?.lseq === 'number') entry.lseq = line.origin.lseq;
      if (line.origin?.src) entry.src = line.origin.src;
      if (op.mids?.length) entry.mids = op.mids;
      list.push(entry);
    }
  }

  /** Builds from journal lines (any order); keeps only lines inside the horizon. A plain loop: no spread (J28). */
  build(lines: Iterable<JournalLine>, nowMs: number, horizonMs = JOURNAL_HORIZON_MS) {
    this.beginBuild(nowMs, horizonMs);
    const kept: JournalLine[] = [];
    for (const l of lines) if (nowMs - l.at <= horizonMs) kept.push(l);
    kept.sort((a, b) => a.seq - b.seq);
    for (const l of kept) this.addLine(l);
    this.finishBuild();
  }

  /** Starts a build one doc at a time: the index is emptied and is not ready until finishBuild. Returns its serial. */
  beginBuild(nowMs: number, horizonMs = JOURNAL_HORIZON_MS): number {
    this.byDoc.clear();
    this.indexedDocs.clear();
    this.building.clear();
    this.ready = false;
    this.error = null;
    this.buildNowMs = nowMs;
    this.buildHorizonMs = horizonMs;
    return ++this.serial;
  }

  /**
   * The async build starts reading a doc over several steps (J27): from now on lines committed to it wait (addLine)
   * until addDocLines merges them with what was read, so none falls between a read and the next step.
   */
  beginDoc(docId: string) {
    if (this.isIndexed(docId) || this.building.has(docId)) return;
    this.byDoc.delete(docId);
    this.building.set(docId, []);
  }

  /**
   * Adds lines[from, to) of a doc being read over several steps (lines read from disk, sorted by seq, the chunks in
   * order), inside the build's horizon; the doc's commits keep waiting until finishDoc.
   */
  addReadLines(docId: string, lines: ReadonlyArray<JournalLine>, from: number, to: number) {
    if (!this.building.has(docId)) return;
    for (let i = from; i < to; i++) {
      const l = lines[i];
      if (this.buildNowMs - l.at <= this.buildHorizonMs) this.addEntries(l);
    }
  }

  /**
   * Ends a doc read over several steps: the lines committed since beginDoc that the read did not see (seq above the
   * highest seq read: a commit lands in the newest file, after every line read before it) are added, and the doc is
   * indexed. A line both read and committed counts once.
   */
  finishDoc(docId: string, maxReadSeq: number) {
    const waiting = this.building.get(docId);
    if (!waiting) return;
    this.building.delete(docId);
    for (const l of waiting) if (l.seq > maxReadSeq) this.addEntries(l);
    this.indexedDocs.add(docId);
  }

  isBuilding(docId: string): boolean {
    return this.building.has(docId);
  }

  /** A failed async build: no doc keeps collecting lines for a read that will not end (they stay unindexed). */
  cancelDocReads() {
    this.building.clear();
  }

  /**
   * One doc's whole journal as read from disk (any order): its lines inside the build's horizon, by seq, merged with
   * the lines committed since beginDoc (a line both read and committed counts once). Replaces whatever the index
   * held for that doc; from now on commits to it are added with addLine.
   */
  addDocLines(docId: string, lines: ReadonlyArray<JournalLine>) {
    const waiting = this.building.get(docId);
    this.building.delete(docId);
    this.byDoc.delete(docId);
    const kept: JournalLine[] = [];
    for (const l of lines) if (this.buildNowMs - l.at <= this.buildHorizonMs) kept.push(l);
    if (waiting?.length) {
      const seen = new Set<number>();
      for (const l of kept) seen.add(l.seq);
      for (const l of waiting) if (!seen.has(l.seq) && this.buildNowMs - l.at <= this.buildHorizonMs) kept.push(l);
    }
    kept.sort((a, b) => a.seq - b.seq);
    for (const l of kept) this.addEntries(l);
    this.indexedDocs.add(docId);
  }

  /** True when the doc's journal is in the index (every doc once the build finished). */
  isIndexed(docId: string): boolean {
    return this.ready || this.indexedDocs.has(docId);
  }

  finishBuild() {
    this.ready = true;
    this.indexedDocs.clear();
    this.building.clear();
  }

  /** Drops entries older than the horizon (compaction deleted their month files; it never rebuilds the index). */
  prune(nowMs: number, horizonMs = JOURNAL_HORIZON_MS) {
    for (const [docId, paths] of this.byDoc) {
      for (const [key, list] of paths) {
        if (!list.some((e) => nowMs - e.at > horizonMs)) continue;
        const inside = list.filter((e) => nowMs - e.at <= horizonMs);
        if (inside.length) paths.set(key, inside);
        else paths.delete(key);
      }
      if (!paths.size) this.byDoc.delete(docId);
    }
  }

  entries(docId: string, path: Path): LeafIndexEntry[] {
    return this.byDoc.get(docId)?.get(pathKey(path)) ?? [];
  }

  /** Changes of a path with rev > afterRev, oldest first. */
  entriesAfter(docId: string, path: Path, afterRev: number): LeafIndexEntry[] {
    return this.entries(docId, path).filter((e) => e.rev > afterRev);
  }

  /**
   * Membership changes for a keyed collection field (insert/remove under the collection, or whole-container replacement),
   * sorted oldest first by rev. Used by P6.1 `auto-over-user` checks when re-created elements get fresh ids.
   */
  membershipEntries(docId: string, field: string): LeafIndexEntry[] {
    const paths = this.byDoc.get(docId);
    if (!paths) return [];
    const base = pathKey([field]);
    const prefix = `${base}/`;
    const out: LeafIndexEntry[] = [];
    for (const [key, list] of paths) {
      if (key === base) {
        for (const e of list) out.push(e);
      } else if (key.startsWith(prefix)) {
        for (const e of list) {
          if (e.k === 'insert' || e.k === 'remove') out.push(e);
        }
      }
    }
    out.sort((a, b) => a.rev - b.rev);
    return out;
  }

  /**
   * All indexed changes strictly under `path` (descendants), sorted oldest first by rev.
   * Used by P6.1 `auto-over-user` so removing/replacing a container or element never wipes recent manual edits to its fields.
   */
  descendantEntries(docId: string, path: Path): LeafIndexEntry[] {
    const paths = this.byDoc.get(docId);
    if (!paths) return [];
    const prefix = `${pathKey(path)}/`;
    const out: LeafIndexEntry[] = [];
    for (const [key, list] of paths) {
      if (key.startsWith(prefix)) {
        for (const e of list) out.push(e);
      }
    }
    out.sort((a, b) => a.rev - b.rev);
    return out;
  }

  dropDoc(docId: string) {
    this.byDoc.delete(docId);
    this.building.delete(docId);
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
