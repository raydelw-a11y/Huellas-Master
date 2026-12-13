/**
 * Content-addressed blobs for journal values over 4 KB (sync plan §3.1, §3.3): blobs/<aa>/<sha256>.json.gz.
 * The key is the full SHA-256 of the value's canonical JSON, so equal values are stored once (consecutive journal
 * lines share them: one line's new value is the next line's previous value).
 *
 * Durability: the gzip is written to a temp name, fsynced and renamed; the directories that got a new blob are
 * fsynced once per commit (syncNewDirs, called before the journal line that names them is appended). If a crash
 * still loses a rename, the temp file is found by `get`, checked against its hash and renamed.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJson } from '../../src/sync/core/canonical';
import { faultCheck, fsyncDir, gunzipText, gzipText, shouldSync, writeAllSync } from './fsx';

/** Values whose canonical JSON is longer than this go to a blob (inline otherwise). */
export const INLINE_VALUE_LIMIT = 4096;

export type BlobRef = { $blob: string };

export function isBlobRef(v: unknown): v is BlobRef {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as BlobRef).$blob === 'string' &&
    Object.keys(v as object).length === 1
  );
}

let tmpSeq = 0;

function sha256(text: string) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export class BlobStore {
  /** directories with a new entry since the last syncNewDirs() */
  private newDirs = new Set<string>();

  constructor(private readonly dir: string) {}

  /** Fsyncs the directories that got a new blob (and the store's blob dir when a subdirectory was created). */
  syncNewDirs() {
    for (const d of this.newDirs) fsyncDir(d);
    this.newDirs.clear();
  }

  private fileFor(sha: string): string {
    return path.join(this.dir, sha.slice(0, 2), `${sha}.json.gz`);
  }

  /** Stores a value (if not stored yet) and returns its sha. `json` may be passed when already computed. */
  put(value: unknown, json: string = canonicalJson(value)): string {
    const sha = sha256(json);
    const file = this.fileFor(sha);
    if (fs.existsSync(file)) return sha;
    faultCheck('write', file);
    if (!fs.existsSync(path.dirname(file))) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.newDirs.add(this.dir);
    }
    const tmp = `${file}.tmp.${process.pid}.${++tmpSeq}`;
    const data = gzipText(json);
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        writeAllSync(fd, data);
        if (shouldSync(file)) fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      this.newDirs.add(path.dirname(file));
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
    return sha;
  }

  /** A temp file left by a crash before its rename, with the right content: renamed into place. */
  private recover(sha: string): boolean {
    const dir = path.dirname(this.fileFor(sha));
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith(`${sha}.json.gz.tmp.`));
    } catch {
      return false;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        const json = gunzipText(fs.readFileSync(p));
        if (sha256(json) === sha) {
          fs.renameSync(p, this.fileFor(sha));
          return true;
        }
      } catch {}
    }
    return false;
  }

  get(sha: string): unknown {
    return JSON.parse(this.getJson(sha));
  }

  /** The value's canonical JSON text (callers that count what they decode, P1.3 J26). */
  getJson(sha: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`Blob inválido: ${sha}`);
    const file = this.fileFor(sha);
    if (!fs.existsSync(file) && !this.recover(sha)) throw new Error(`Falta el blob ${sha}`);
    return gunzipText(fs.readFileSync(file));
  }

  has(sha: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha) && (fs.existsSync(this.fileFor(sha)) || this.recover(sha));
  }

  delete(sha: string) {
    try {
      fs.unlinkSync(this.fileFor(sha));
    } catch {}
  }

  /** Every stored sha (for compaction's garbage collection). */
  list(): string[] {
    const out: string[] = [];
    let subdirs: string[] = [];
    try {
      subdirs = fs.readdirSync(this.dir);
    } catch {
      return out;
    }
    for (const sub of subdirs) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(this.dir, sub));
      } catch {
        continue;
      }
      for (const f of files) {
        const m = /^([0-9a-f]{64})\.json\.gz$/.exec(f);
        if (m) out.push(m[1]);
      }
    }
    return out;
  }

  /** A value inline when small, a blob reference otherwise. */
  externalize(value: unknown): unknown {
    if (value === undefined) return undefined;
    const json = canonicalJson(value);
    // A real value shaped like a reference always goes to a blob, so it is never mistaken for one.
    if (json.length <= INLINE_VALUE_LIMIT && !isBlobRef(value)) return value;
    return { $blob: this.put(value, json) } satisfies BlobRef;
  }

  /** The value behind a possible blob reference. */
  internalize(value: unknown): unknown {
    return isBlobRef(value) ? this.get(value.$blob) : value;
  }
}
