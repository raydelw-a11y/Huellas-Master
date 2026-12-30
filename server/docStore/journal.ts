/**
 * The journal: one line per commit, per doc and month (sync plan §3.1, §3.3): journal/<docId>/<YYYY-MM>.jsonl.
 * Every op keeps its previous and new value (inline up to 4 KB, a blob reference above), plus both hashes, so
 * `docAtRev` can undo exactly and hash checks stay exact even after burst compaction (`mids`).
 *
 * A line is appended and fsynced before the commit is visible (store.ts). A crash can leave the last line of a
 * file half-written: it is ignored on read and reported as `torn`. Any other unreadable line is `corrupt`, and the
 * store makes that doc unavailable instead of replaying past it.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { OpKind } from '../../src/sync/core/leaves';
import type { Path } from '../../src/sync/core/paths';
import { appendDurable, ensureDir, writeAtomicDurable } from './fsx';

export type OriginKind =
  | 'tab'
  | 'agent'
  | 'extension'
  | 'job'
  | 'github-pages'
  | 'github-pull'
  | 'mailbox'
  | 'migration'
  | 'external-import'
  | 'restore'
  | 'server';

export interface Origin {
  kind: OriginKind;
  lin?: string;
  lseq?: number;
  src?: string;
  /** True when the write used `force: true` (kept separate so `src: 'user'` stays intact). */
  forced?: true;
  deviceKey?: string;
  route?: string;
  actor?: string;
  clientBuild?: string;
  ua?: 'browser' | 'agent';
  commit?: string;
  transport?: 'local' | 'tunnel' | 'lan';
}

/** An intermediate change of a compacted burst: hashes only. */
export interface MidChange {
  rev: number;
  ph: string;
  nh: string;
}

export interface JournalOp {
  p: Path;
  k: OpKind;
  /** hash of the previous value ('-' = absent) */
  ph: string;
  /** hash of the new value ('-' = absent) */
  nh: string;
  /** previous value: inline, a {$blob} reference, or absent (hash-only after compaction) */
  pv?: unknown;
  nv?: unknown;
  after?: string | null;
  /** line ops: what the op does (replace, insert, delete), never inferred from which values remain */
  lk?: 'insert' | 'delete' | 'replace';
  /** set when a burst was compacted into this op: the intermediate changes, hashes only */
  mids?: MidChange[];
  /** values dropped by burst compaction (their hashes stay): docAtRev inside the burst reports the boundary */
  dropped?: Array<'pv' | 'nv'>;
}

export type JournalMark = 'migration:init' | 'create' | 'delete' | 'undelete' | 'restore';

export interface JournalLine {
  seq: number;
  rev: number;
  docId: string;
  at: number;
  txId?: string;
  g?: string[];
  origin: Origin;
  ops: JournalOp[];
  mark?: JournalMark;
  /** guard rewrites, skipped legacy ops, etc. (telemetry; never replayed) */
  notes?: string[];
}

export interface DocJournalRead {
  lines: JournalLine[];
  torn: Array<{ file: string; lineNo: number }>;
  corrupt: Array<{ file: string; lineNo: number; error: string }>;
  /** files whose last line is whole but lacks its '\n' (the next append would glue onto it) */
  unterminated: string[];
}

export function monthOf(atMs: number): string {
  const d = new Date(atMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function docDirName(docId: string): string {
  return encodeURIComponent(docId);
}

export class Journal {
  constructor(private readonly dir: string) {}

  docDir(docId: string): string {
    return path.join(this.dir, docDirName(docId));
  }

  fileFor(docId: string, atMs: number): string {
    return path.join(this.docDir(docId), `${monthOf(atMs)}.jsonl`);
  }

  /** Appends one line and fsyncs; throws on failure (the commit then does not happen). */
  append(line: JournalLine) {
    appendDurable(this.fileFor(line.docId, line.at), `${JSON.stringify(line)}\n`);
  }

  docIds(): string[] {
    try {
      return fs
        .readdirSync(this.dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => decodeURIComponent(e.name));
    } catch {
      return [];
    }
  }

  /** Month files of a doc, oldest first. */
  files(docId: string): string[] {
    try {
      return fs
        .readdirSync(this.docDir(docId))
        .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
        .sort()
        .map((f) => path.join(this.docDir(docId), f));
    } catch {
      return [];
    }
  }

  /** Month files of a doc, newest first (bounded reads: history, the import base search; P1.3 J26). */
  filesNewestFirst(docId: string): string[] {
    return this.files(docId).reverse();
  }

  /**
   * Every month file of every doc, for the blob GC (F05). Unlike docIds() and files(), a folder that cannot be listed
   * (the journal folder itself included) throws instead of reading as empty: "unreadable" must never pass for "no
   * references", or the GC would delete blobs that a file it could not see still names.
   */
  monthFilesStrict(): string[] {
    const out: string[] = [];
    for (const e of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const docDir = path.join(this.dir, e.name);
      for (const f of fs.readdirSync(docDir)) if (/^\d{4}-\d{2}\.jsonl$/.test(f)) out.push(path.join(docDir, f));
    }
    return out;
  }

  /** One month file parsed (`isLastFile`: the doc's newest file, the only one whose last row can be torn). */
  readFile(file: string, isLastFile: boolean): DocJournalRead {
    const out: DocJournalRead = { lines: [], torn: [], corrupt: [], unterminated: [] };
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e: any) {
      out.corrupt.push({ file, lineNo: 0, error: String(e?.message || e) });
      return out;
    }
    Journal.parseFile(file, text, out, isLastFile);
    return out;
  }

  /**
   * Parses one month file. Only the last row of the newest file (`isLastFile`) can be a torn write; an unreadable
   * row anywhere else is corruption.
   */
  static parseFile(file: string, text: string, out: DocJournalRead, isLastFile = true) {
    const rows = text.split('\n');
    // A file written by append always ends with '\n', so the last row is '' unless the last write was torn.
    const lastIdx = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      try {
        const parsed = JSON.parse(row) as JournalLine;
        if (typeof parsed?.seq !== 'number' || typeof parsed?.docId !== 'string' || !Array.isArray(parsed?.ops)) {
          throw new Error('línea sin seq/docId/ops');
        }
        out.lines.push(parsed);
        if (i === lastIdx) out.unterminated.push(file);
      } catch (e: any) {
        if (i === lastIdx && isLastFile) out.torn.push({ file, lineNo: i + 1 });
        else out.corrupt.push({ file, lineNo: i + 1, error: String(e?.message || e) });
      }
    }
  }

  readDoc(docId: string): DocJournalRead {
    const out: DocJournalRead = { lines: [], torn: [], corrupt: [], unterminated: [] };
    const files = this.files(docId);
    files.forEach((file, idx) => {
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (e: any) {
        out.corrupt.push({ file, lineNo: 0, error: String(e?.message || e) });
        return;
      }
      Journal.parseFile(file, text, out, idx === files.length - 1);
    });
    out.lines.sort((a, b) => a.seq - b.seq);
    return out;
  }

  /** Ends a file whose last whole line lacks '\n' with one (boot), so the next append starts on a fresh line. */
  terminate(file: string) {
    appendDurable(file, '\n');
  }

  /** Rewrites a month file atomically (compaction). */
  rewriteFile(file: string, lines: JournalLine[]) {
    ensureDir(path.dirname(file));
    writeAtomicDurable(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  }

  /** Cuts a torn tail so the next append starts on a fresh line. */
  repairTornTail(file: string) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (!text || text.endsWith('\n')) return;
    const cut = text.lastIndexOf('\n');
    writeAtomicDurable(file, cut === -1 ? '' : text.slice(0, cut + 1));
  }
}
