/**
 * Revert detector, log only (sync plan R36/R37; P1.3 design §15). Nothing is blocked.
 *
 * Runs for each journal line right after its append and before the leaf index takes it (StoreOptions.onJournaled), so
 * the index still holds the previous change of every path. A line's op is a revert when it sets the leaf back to the
 * previous value of that leaf's last change (op.nh === E.ph), E came from another origin (origin keys differ: two Pages
 * heads by commit, tabs by device, timers by actor) and E is less than 24 h old. Each hit is one line of
 * doc-store/revert-detector.jsonl, so reverts can be counted per origin pair per day before P2. Exact paths only (an
 * op on a whole collection does not match its fields; recorded deviation). While the index is not ready the check is
 * skipped and counted (never waited for).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathLabel, type Path } from '../../src/sync/core/paths';
import { originKeyOf, type LeafIndex, type LeafIndexEntry } from './index';
import { monthOf, type JournalLine } from './journal';

export interface RevertHit {
  at: number;
  docId: string;
  path: Path;
  rev: number;
  prevRev: number;
  originKey: string;
  prevOriginKey: string;
  /** a Pages head ingested within 60 s of this server's boot (R37; boot time, not main's commit time) */
  restartWindow: boolean;
}

const DAY_MS = 24 * 3600 * 1000;
const RESTART_WINDOW_MS = 60 * 1000;
const MONTH_CAP_BYTES = 20 * 1024 * 1024;
/** Structural lines remove or add whole docs: their ops are not edits that set a value back. */
const STRUCTURAL_MARKS = new Set(['migration:init', 'create', 'delete', 'undelete']);

/** The newest index entry of a path older than `rev` (entries are kept in commit order; the max is taken anyway). */
function lastBefore(entries: ReadonlyArray<LeafIndexEntry>, rev: number): LeafIndexEntry | null {
  let best: LeafIndexEntry | null = null;
  for (const e of entries) if (e.rev < rev && (!best || e.rev > best.rev)) best = e;
  return best;
}

/** Pure: the reverts a journal line makes, against the index as it was before the line. */
export function detectReverts(line: JournalLine, index: LeafIndex, opts: { bootAt: number; windowMs?: number }): RevertHit[] {
  if (line.mark && STRUCTURAL_MARKS.has(line.mark)) return [];
  const windowMs = opts.windowMs ?? DAY_MS;
  const originKey = originKeyOf(line.origin);
  const hits: RevertHit[] = [];
  for (const op of line.ops || []) {
    if (op.nh === op.ph) continue;
    const prev = lastBefore(index.entries(line.docId, op.p), line.rev);
    if (!prev || op.nh !== prev.ph) continue;
    if (prev.originKey === originKey) continue;
    if (!(line.at - prev.at < windowMs)) continue;
    hits.push({
      at: line.at,
      docId: line.docId,
      path: op.p,
      rev: line.rev,
      prevRev: prev.rev,
      originKey,
      prevOriginKey: prev.originKey,
      restartWindow: line.origin?.kind === 'github-pages' && line.at - opts.bootAt < RESTART_WINDOW_MS,
    });
  }
  return hits;
}

export class RevertDetector {
  private detectedCount = 0;
  private skippedCount = 0;
  private readonly file: string;
  /** the month the active file holds, and the bytes it holds (at most 20 MB per month; past it, count only) */
  private month = '';
  private monthBytes = 0;
  private cappedLogged = false;

  constructor(private readonly opts: { storeDir: string; bootAt: number; log?: (m: string) => void }) {
    this.file = path.join(opts.storeDir, 'revert-detector.jsonl');
  }

  private log(m: string) {
    (this.opts.log || ((x: string) => console.log(x)))(m);
  }

  get detected(): number {
    return this.detectedCount;
  }

  get skipped(): number {
    return this.skippedCount;
  }

  /** StoreOptions.onJournaled. Never throws (a failure here must never touch the commit). */
  onJournaled(line: JournalLine, index: LeafIndex): void {
    try {
      if (!index.ready) {
        this.skippedCount++;
        return;
      }
      const hits = detectReverts(line, index, { bootAt: this.opts.bootAt });
      if (!hits.length) return;
      this.detectedCount += hits.length;
      for (const h of hits) {
        this.log(
          `[RevertDetector] ${h.docId} ${pathLabel(h.path)}: rev ${h.rev} devuelve el valor de antes de rev ${h.prevRev} (${h.prevOriginKey} → ${h.originKey})`
        );
      }
      this.append(hits, line.at);
    } catch (err) {
      this.log(`[RevertDetector] no se pudo registrar: ${String((err as any)?.message || err)}`);
    }
  }

  /** Appends to the active file; a file left from an earlier month is kept as revert-detector-YYYY-MM.jsonl first. */
  private append(hits: RevertHit[], atMs: number) {
    const month = monthOf(atMs);
    if (month !== this.month) this.openMonth(month);
    const text = hits.map((h) => `${JSON.stringify(h)}\n`).join('');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (this.monthBytes + bytes > MONTH_CAP_BYTES) {
      if (!this.cappedLogged) this.log('[RevertDetector] límite de 20 MB del mes alcanzado: solo se cuentan');
      this.cappedLogged = true;
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, text, 'utf8');
    this.monthBytes += bytes;
  }

  private openMonth(month: string) {
    this.month = month;
    this.cappedLogged = false;
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      this.monthBytes = 0;
      return;
    }
    const fileMonth = monthOf(st.mtimeMs);
    if (fileMonth === month) {
      this.monthBytes = st.size;
      return;
    }
    let target = path.join(path.dirname(this.file), `revert-detector-${fileMonth}.jsonl`);
    for (let i = 2; fs.existsSync(target); i++) target = path.join(path.dirname(this.file), `revert-detector-${fileMonth}-${i}.jsonl`);
    fs.renameSync(this.file, target);
    this.monthBytes = 0;
  }
}
