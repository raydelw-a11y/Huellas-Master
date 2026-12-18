/**
 * Raw data blobs of main (sync plan P4 §2) and the durable own-push log (decision D14).
 *
 * MainBlobs: the last `ownMax` (20) own and `foreignMax` (10) foreign data blobs of main, under
 * <storeDir>/main-blobs/<blobSha>.json.gz, indexed by main-blobs/index.json =
 * {v:1, own:[{blob,commit,seq,at}], foreign:[{blob,commit,ingestedSeq,at}]} (newest first in both lists).
 * Eviction is FIFO per class. A blob held in both classes keeps a single file: the file is removed only once
 * neither class still references it. On read the bytes are checked against the git blob sha
 * (sha1("blob "+byteLength+"\0"+bytes)); a mismatch, an unreadable gzip or a missing file is a miss, and the entry
 * and file are dropped. A missing or corrupt index is rebuilt empty, and blob files it does not reference are
 * swept. Only ENOSPC (from writeAtomicDurable) escapes; everything else becomes false/null.
 *
 * OwnPushLog: append-only <storeDir>/github-own-pushes.jsonl, one JSON line per push of the Mac to main
 * ({commit, blob, seq, at, by}), written by both the legacy pusher and the canonical push. The shadow report fails
 * on any pages-push or foreign-git unit whose commit is in this log.
 *
 * Gaps the author could not check from the context given:
 * - The patch changes StoreMeta.ingestedMainCommits from Record<string, number> to the ring array. Any use of the
 *   old shape outside store.ts lines 1-130, 1230-1380, 2020-2060, 2395-2415 and 2525-2605 must be updated (grep
 *   `ingestedMainCommits`).
 * - Reading `lastIngestedMainCommit` / `canonicalSwitch` and setting `canonicalSwitch` rely on whatever meta access
 *   store.ts already has; the patch only adds the four methods that were asked for.
 * - The fsx `isEnospc(err: unknown): boolean` signature is assumed from its import in store.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { isEnospc, shouldSync, writeAtomicDurable } from './fsx';

export const MAIN_BLOBS_DIR = 'main-blobs';
export const MAIN_BLOBS_INDEX = 'index.json';
export const OWN_PUSH_LOG_FILE = 'github-own-pushes.jsonl';
const DEFAULT_OWN_MAX = 20;
const DEFAULT_FOREIGN_MAX = 10;
const SHA_RE = /^[0-9a-f]{40}$/;
const BLOB_FILE_RE = /^([0-9a-f]{40})\.json\.gz$/;

export interface OwnBlobEntry {
  blob: string;
  commit: string;
  seq: number;
  at: number;
}

export interface ForeignBlobEntry {
  blob: string;
  commit: string;
  ingestedSeq: number;
  at: number;
}

interface MainBlobsIndex {
  v: 1;
  own: OwnBlobEntry[];
  foreign: ForeignBlobEntry[];
}

export interface MainBlobsOptions {
  now?: () => number;
  ownMax?: number;
  foreignMax?: number;
  log?: (msg: string) => void;
}

/** The git blob sha of raw bytes: sha1("blob " + byteLength + "\0" + bytes). */
export function gitBlobShaOfBytes(bytes: Buffer | Uint8Array): string {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const h = crypto.createHash('sha1');
  h.update(`blob ${buf.byteLength}\0`, 'utf8');
  h.update(buf);
  return h.digest('hex');
}

function normSha(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const l = s.trim().toLowerCase();
  return SHA_RE.test(l) ? l : null;
}

function normCommit(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const l = s.trim().toLowerCase();
  return l ? l : null;
}

function posInt(v: unknown, dflt: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : dflt;
}

function toBuffer(bytes: unknown): Buffer | null {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  return null;
}

function emptyIndex(): MainBlobsIndex {
  return { v: 1, own: [], foreign: [] };
}

/** A parsed index, or null when the text is not a valid v1 index (bad entries are dropped one by one). */
function parseIndex(text: string): MainBlobsIndex | null {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || raw.v !== 1 || !Array.isArray(raw.own) || !Array.isArray(raw.foreign)) return null;
  const own: OwnBlobEntry[] = [];
  const seenOwn = new Set<string>();
  for (const e of raw.own) {
    const blob = normSha(e?.blob);
    const commit = normCommit(e?.commit);
    if (!blob || !commit || !Number.isFinite(e?.seq) || seenOwn.has(blob)) continue;
    seenOwn.add(blob);
    own.push({ blob, commit, seq: e.seq, at: Number.isFinite(e?.at) ? e.at : 0 });
  }
  const foreign: ForeignBlobEntry[] = [];
  const seenForeign = new Set<string>();
  for (const e of raw.foreign) {
    const blob = normSha(e?.blob);
    const commit = normCommit(e?.commit);
    if (!blob || !commit || !Number.isFinite(e?.ingestedSeq) || seenForeign.has(blob)) continue;
    seenForeign.add(blob);
    foreign.push({ blob, commit, ingestedSeq: e.ingestedSeq, at: Number.isFinite(e?.at) ? e.at : 0 });
  }
  return { v: 1, own, foreign };
}

export class MainBlobs {
  readonly dir: string;
  readonly indexPath: string;
  private readonly now: () => number;
  private readonly ownMax: number;
  private readonly foreignMax: number;
  private readonly log: (msg: string) => void;
  private index: MainBlobsIndex | null = null;

  constructor(storeDir: string, opts: MainBlobsOptions = {}) {
    this.dir = path.join(storeDir, MAIN_BLOBS_DIR);
    this.indexPath = path.join(this.dir, MAIN_BLOBS_INDEX);
    this.now = opts.now || Date.now;
    this.ownMax = posInt(opts.ownMax, DEFAULT_OWN_MAX);
    this.foreignMax = posInt(opts.foreignMax, DEFAULT_FOREIGN_MAX);
    this.log = opts.log || (() => {});
  }

  /** An own push's data blob (commit pushed by the Mac, `seq` = store seq of the pushed bytes). False: not stored. */
  putOwn(blob: string, commit: string, seq: number, bytes: Buffer | Uint8Array): boolean {
    return this.put('own', blob, commit, seq, bytes);
  }

  /** A foreign commit's data blob (`ingestedSeq` = store seq right after its ingestion). False: not stored. */
  putForeign(blob: string, commit: string, ingestedSeq: number, bytes: Buffer | Uint8Array): boolean {
    return this.put('foreign', blob, commit, ingestedSeq, bytes);
  }

  /** The raw bytes of a stored blob, verified against its sha; null is a miss (the caller fetches it again). */
  get(blobIn: string): Buffer | null {
    try {
      const blob = normSha(blobIn);
      if (!blob) return null;
      this.ensureLoaded();
      if (!this.referenced(blob)) return null;
      let gz: Buffer;
      try {
        gz = fs.readFileSync(this.fileOf(blob));
      } catch (err: any) {
        if (err?.code === 'ENOENT') this.drop(blob, 'archivo ausente');
        return null;
      }
      let raw: Buffer;
      try {
        raw = zlib.gunzipSync(gz);
      } catch {
        this.drop(blob, 'gzip ilegible');
        return null;
      }
      if (gitBlobShaOfBytes(raw) !== blob) {
        this.drop(blob, 'sha no coincide');
        return null;
      }
      return raw;
    } catch (err) {
      this.log(`main-blobs: get falló (${String((err as any)?.message || err)})`);
      return null;
    }
  }

  /** Indexed and its file present (the bytes are only verified by get). */
  has(blobIn: string): boolean {
    try {
      const blob = normSha(blobIn);
      if (!blob) return false;
      this.ensureLoaded();
      return this.referenced(blob) && fs.existsSync(this.fileOf(blob));
    } catch {
      return false;
    }
  }

  list(): { own: OwnBlobEntry[]; foreign: ForeignBlobEntry[] } {
    try {
      const idx = this.ensureLoaded();
      return { own: idx.own.map((e) => ({ ...e })), foreign: idx.foreign.map((e) => ({ ...e })) };
    } catch {
      return { own: [], foreign: [] };
    }
  }

  // ---------------------------------------------------------------------------------------------------------------

  private put(cls: 'own' | 'foreign', blobIn: string, commitIn: string, n: number, bytes: Buffer | Uint8Array): boolean {
    try {
      const blob = normSha(blobIn);
      const commit = normCommit(commitIn);
      const buf = toBuffer(bytes);
      if (!blob || !commit || !buf || typeof n !== 'number' || !Number.isFinite(n)) return false;
      if (gitBlobShaOfBytes(buf) !== blob) {
        this.log(`main-blobs: bytes que no son el blob ${blob} (${cls}, ${commit}): no se guardan`);
        return false;
      }
      const idx = this.ensureLoaded();
      if (!this.writeBlobFile(blob, buf)) return false;
      const at = this.now();
      let evicted: string[];
      if (cls === 'own') {
        const next = [{ blob, commit, seq: n, at }, ...idx.own.filter((e) => e.blob !== blob)];
        evicted = next.slice(this.ownMax).map((e) => e.blob);
        idx.own = next.slice(0, this.ownMax);
      } else {
        const next = [{ blob, commit, ingestedSeq: n, at }, ...idx.foreign.filter((e) => e.blob !== blob)];
        evicted = next.slice(this.foreignMax).map((e) => e.blob);
        idx.foreign = next.slice(0, this.foreignMax);
      }
      // Index first, then the evicted files: a crash in between leaves orphans (swept at load), never dangling refs.
      this.saveIndex(false);
      for (const b of evicted) if (!this.referenced(b)) this.unlinkBlob(b);
      return true;
    } catch (err) {
      if (isEnospc(err)) throw err;
      this.log(`main-blobs: put ${cls} falló (${String((err as any)?.message || err)})`);
      return false;
    }
  }

  /** The gzip file, written unless an indexed copy already exists (get verifies it anyway). */
  private writeBlobFile(blob: string, buf: Buffer): boolean {
    const file = this.fileOf(blob);
    if (this.referenced(blob) && fs.existsSync(file)) return true;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {}
    try {
      writeAtomicDurable(file, zlib.gzipSync(buf));
      return true;
    } catch (err) {
      if (isEnospc(err)) throw err;
      this.log(`main-blobs: no se pudo escribir ${blob} (${String((err as any)?.message || err)})`);
      return false;
    }
  }

  /** `quiet`: nothing escapes, ENOSPC included (a read path must not throw). */
  private saveIndex(quiet: boolean) {
    const idx = this.ensureLoaded();
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {}
    try {
      writeAtomicDurable(this.indexPath, JSON.stringify(idx));
    } catch (err) {
      if (!quiet && isEnospc(err)) throw err;
      this.log(`main-blobs: no se pudo guardar index.json (${String((err as any)?.message || err)})`);
    }
  }

  /** A blob found bad: out of both classes, file removed. */
  private drop(blob: string, reason: string) {
    const idx = this.ensureLoaded();
    idx.own = idx.own.filter((e) => e.blob !== blob);
    idx.foreign = idx.foreign.filter((e) => e.blob !== blob);
    this.unlinkBlob(blob);
    this.saveIndex(true);
    this.log(`main-blobs: ${blob} descartado (${reason})`);
  }

  private referenced(blob: string): boolean {
    const idx = this.ensureLoaded();
    return idx.own.some((e) => e.blob === blob) || idx.foreign.some((e) => e.blob === blob);
  }

  private fileOf(blob: string): string {
    return path.join(this.dir, `${blob}.json.gz`);
  }

  private unlinkBlob(blob: string) {
    try {
      fs.unlinkSync(this.fileOf(blob));
    } catch {}
  }

  private ensureLoaded(): MainBlobsIndex {
    if (this.index) return this.index;
    let text: string | null = null;
    let sweep = true;
    try {
      text = fs.readFileSync(this.indexPath, 'utf8');
    } catch (err: any) {
      // ENOENT: a fresh dir (or a crash before the first index). Any other read error: work empty, but sweep
      // nothing (the files may still be valid once the index is readable again).
      if (err?.code !== 'ENOENT') sweep = false;
    }
    let idx: MainBlobsIndex | null = null;
    if (text !== null) {
      idx = parseIndex(text);
      if (!idx) this.log('main-blobs: index.json corrupto: se reconstruye vacío');
    }
    this.index = idx || emptyIndex();
    if (sweep) this.sweepOrphans();
    return this.index;
  }

  private sweepOrphans() {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const m = BLOB_FILE_RE.exec(name);
      if (!m || this.referenced(m[1])) continue;
      try {
        fs.unlinkSync(path.join(this.dir, name));
      } catch {}
    }
  }
}

// -----------------------------------------------------------------------------------------------------------------
// Durable own-push log (D14)
// -----------------------------------------------------------------------------------------------------------------

export interface OwnPushEntry {
  commit: string;
  blob: string;
  seq: number;
  at: number;
  by: 'legacy' | 'canonical' | 'voice';
}

function fsyncDirQuiet(dir: string) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

export class OwnPushLog {
  readonly path: string;
  private readonly now: () => number;
  private commits: Set<string> | null = null;

  constructor(storeDir: string, opts: { now?: () => number } = {}) {
    this.path = path.join(storeDir, OWN_PUSH_LOG_FILE);
    this.now = opts.now || Date.now;
  }

  /** The commit was pushed by the Mac (legacy or canonical). Never throws. */
  has(commit: string): boolean {
    const c = normCommit(commit);
    if (!c) return false;
    return this.load().has(c);
  }

  /** Every readable line, oldest first (torn or bad lines skipped). */
  entries(): OwnPushEntry[] {
    let text: string;
    try {
      text = fs.readFileSync(this.path, 'utf8');
    } catch {
      return [];
    }
    const out: OwnPushEntry[] = [];
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const o = JSON.parse(t);
        const commit = normCommit(o?.commit);
        if (!commit) continue;
        out.push({
          commit,
          blob: typeof o.blob === 'string' ? o.blob : '',
          seq: Number.isFinite(o.seq) ? o.seq : 0,
          at: Number.isFinite(o.at) ? o.at : 0,
          by: o.by === 'canonical' ? 'canonical' : 'legacy',
        });
      } catch {}
    }
    return out;
  }

  /**
   * One line, appended and fsynced before returning. A torn last line (crash mid-append) gets a newline first, so
   * the new line is never glued onto it; a failed write is cut back to the previous size. Throws on I/O errors and
   * on an invalid entry: the caller decides (the push itself already happened).
   */
  append(entry: { commit: string; blob: string; seq: number; at?: number; by: 'legacy' | 'canonical' | 'voice' }): OwnPushEntry {
    const commit = normCommit(entry?.commit);
    if (!commit) throw new TypeError('OwnPushLog.append: commit vacío');
    if (entry.by !== 'legacy' && entry.by !== 'canonical') throw new TypeError(`OwnPushLog.append: by inválido (${String(entry.by)})`);
    const rec: OwnPushEntry = {
      commit,
      blob: typeof entry.blob === 'string' ? entry.blob.trim().toLowerCase() : '',
      seq: Number.isFinite(entry.seq) ? entry.seq : 0,
      at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : this.now(),
      by: entry.by,
    };
    const dir = path.dirname(this.path);
    fs.mkdirSync(dir, { recursive: true });
    const existed = fs.existsSync(this.path);
    const fd = fs.openSync(this.path, 'a+');
    try {
      const size = fs.fstatSync(fd).size;
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      try {
        fs.appendFileSync(fd, `${prefix}${JSON.stringify(rec)}\n`, 'utf8');
        if (shouldSync(this.path)) fs.fsyncSync(fd);
      } catch (err) {
        try {
          fs.ftruncateSync(fd, size);
          if (shouldSync(this.path)) fs.fsyncSync(fd);
        } catch {}
        throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!existed && shouldSync(this.path)) fsyncDirQuiet(dir);
    this.load().add(rec.commit);
    return rec;
  }

  private load(): Set<string> {
    if (this.commits) return this.commits;
    let text: string;
    try {
      text = fs.readFileSync(this.path, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        this.commits = new Set();
        return this.commits;
      }
      return new Set(); // unreadable for now: not cached, read again next time
    }
    const set = new Set<string>();
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const c = normCommit(JSON.parse(t)?.commit);
        if (c) set.add(c);
      } catch {}
    }
    this.commits = set;
    return set;
  }
}
