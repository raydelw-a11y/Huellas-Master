/**
 * Main's newer copies of unavailable docs (P1.3 §7, G02 option 2). No imports from server.ts.
 *
 * While a doc is unavailable (R101) the store cannot take main's copy in: the GitHub merge writes drop it (J6) and the
 * pushes carry main's copy instead of the last good bytes. The Mac's pushes stay its own (I6), so once one of them is
 * main's head nothing would ever merge that copy into the store again. The copy is therefore kept here, one file per
 * doc (doc-store/main-copies/<docId>.json, outside meta.json: a doc can be megabytes), and the first boot that finds
 * the doc again merges it in with a pull's rules (LiveDocs.applyMainCopies). A copy that boot could not merge (writes
 * paused, a refused write, a failed merge) is merged before the next write or push (LiveDocs.retryMainCopies), and
 * until then the pushes carry main's copy of that doc, never the store's older one (LiveDocs.pushListFor). A copy kept
 * before the store's first boot belongs to a retired store (§21) and is dropped, never merged.
 *
 * A record is `{docId, commit, blob, savedAt, doc}`: the head of main the copy was read from, that head's data blob,
 * when it was kept, and main's doc exactly as pushed or as the pull left it out. Written atomically and fsynced
 * (fsx); a copy that is newer (by updatedAt) replaces the kept one, an equal or older one never does: successive pulls
 * would have kept the newer copy too (LWW).
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicTempTarget, ensureDir, fsyncDir, readTextIfExists, writeAtomicDurable, type TempSweepTarget } from './fsx';
import { docDirName } from './journal';

/** doc-store/<this>/ */
export const MAIN_COPIES_DIR = 'main-copies';

export interface MainCopyRecord {
  docId: string;
  /** the head of main the copy was read from */
  commit: string;
  /** that head's data blob (data/documentaries.json) */
  blob: string;
  /** when it was kept (ISO) */
  savedAt: string;
  /** main's copy of the doc, as pushed or as the pull's J6 drop left it out */
  doc: Record<string, unknown>;
}

export interface MainCopyEntry {
  docId: string;
  file: string;
  /** null when the file cannot be read or is not a record (it stays on disk) */
  record: MainCopyRecord | null;
  error?: string;
}

export type MainCopySave = 'saved' | 'kept';

/** A pull's merge of one doc (server.ts mergeMainCopyAsPull): the store's doc (undefined: none) and main's kept copy. */
export type MainCopyMerge = (local: any | undefined, mainCopy: any) => any;

/** What a pass over the kept copies did (LiveDocs.applyMainCopies at boot, retryMainCopies at runtime). */
export interface MainCopiesResult {
  applied: string[];
  kept: string[];
  dropped: string[];
  failed: string[];
}

function msOf(iso: unknown): number {
  const n = Date.parse(String(iso || ''));
  return Number.isFinite(n) ? n : 0;
}

function isRecord(v: any, docId: string): v is MainCopyRecord {
  return (
    !!v &&
    typeof v === 'object' &&
    v.docId === docId &&
    typeof v.commit === 'string' &&
    typeof v.blob === 'string' &&
    typeof v.savedAt === 'string' &&
    // a real date: the boot compares it with the store's first boot (§21: a retired store's copies are dropped)
    Number.isFinite(Date.parse(v.savedAt)) &&
    !!v.doc &&
    typeof v.doc === 'object' &&
    !Array.isArray(v.doc) &&
    v.doc.id === docId
  );
}

/** The doc id a record file belongs to (its name is docDirName(id) + '.json'); null for any other name (temps too). */
function docIdOfFile(name: string): string | null {
  if (!name.endsWith('.json')) return null;
  try {
    const id = decodeURIComponent(name.slice(0, -'.json'.length));
    return id && docDirName(id) === name.slice(0, -'.json'.length) ? id : null;
  } catch {
    return null;
  }
}

export class MainCopies {
  readonly dir: string;

  /** No I/O. */
  constructor(storeDir: string, private readonly opts: { now?: () => number } = {}) {
    this.dir = path.join(storeDir, MAIN_COPIES_DIR);
  }

  /** writeAtomicDurable's temps of the record files (the boot's G11 sweep). */
  static tempSweepTarget(storeDir: string): TempSweepTarget {
    return atomicTempTarget(path.join(storeDir, MAIN_COPIES_DIR), (b) => docIdOfFile(b) !== null);
  }

  fileOf(docId: string): string {
    return path.join(this.dir, `${docDirName(docId)}.json`);
  }

  /** The kept record of one doc; null when there is none. */
  read(docId: string): MainCopyEntry | null {
    const file = this.fileOf(docId);
    let text: string | null;
    try {
      text = readTextIfExists(file);
    } catch (err) {
      return { docId, file, record: null, error: String((err as any)?.message || err) };
    }
    if (text === null) return null;
    try {
      const v = JSON.parse(text);
      return isRecord(v, docId) ? { docId, file, record: v } : { docId, file, record: null, error: 'no es una copia de main válida' };
    } catch (err) {
      return { docId, file, record: null, error: String((err as any)?.message || err) };
    }
  }

  /** The ids that have a record file, in name order, without reading them (/api/status). */
  ids(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .sort()
        .map(docIdOfFile)
        .filter((id): id is string => id !== null);
    } catch {
      return [];
    }
  }

  /** Every record file, in name order (none when the folder does not exist). */
  entries(): MainCopyEntry[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    const out: MainCopyEntry[] = [];
    for (const name of names.sort()) {
      const docId = docIdOfFile(name);
      if (docId === null) continue;
      const e = this.read(docId);
      if (e) out.push(e);
    }
    return out;
  }

  /**
   * Keeps main's copy of `docId` read from `head`, unless the kept copy is at least as new (by updatedAt): an equal or
   * older copy never replaces it. An unreadable kept file is replaced. Throws when the write fails (the caller logs).
   */
  save(docId: string, doc: Record<string, unknown>, head: { commit: string; blob: string }): MainCopySave {
    const kept = this.read(docId);
    if (kept?.record && msOf(doc?.updatedAt) <= msOf(kept.record.doc.updatedAt)) return 'kept';
    const record: MainCopyRecord = {
      docId,
      commit: head.commit,
      blob: head.blob,
      savedAt: new Date(this.opts.now ? this.opts.now() : Date.now()).toISOString(),
      doc,
    };
    const created = !fs.existsSync(this.dir);
    ensureDir(this.dir);
    // A new folder's own entry is made durable too (its parent fsynced), before the first record inside it.
    if (created) fsyncDir(path.dirname(this.dir));
    writeAtomicDurable(this.fileOf(docId), JSON.stringify(record));
    return 'saved';
  }

  /** Deletes the record of `docId` (none: nothing to do); the folder is fsynced so the delete survives a crash. */
  remove(docId: string): void {
    try {
      fs.unlinkSync(this.fileOf(docId));
    } catch (err: any) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    fsyncDir(this.dir);
  }
}
