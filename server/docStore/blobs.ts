/**
 * Content-addressed blobs for journal values over 4 KB (sync plan §3.1, §3.3): blobs/<aa>/<sha256>.json.gz.
 * The key is the full SHA-256 of the value's canonical JSON, so equal values are stored once.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJson } from '../../src/sync/core/canonical';
import { ensureDir, gunzipText, gzipText, writeAtomicDurable } from './fsx';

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

export class BlobStore {
  constructor(private readonly dir: string) {}

  private fileFor(sha: string): string {
    return path.join(this.dir, sha.slice(0, 2), `${sha}.json.gz`);
  }

  /** Stores a value (if not stored yet) and returns its sha. `json` may be passed when already computed. */
  put(value: unknown, json: string = canonicalJson(value)): string {
    const sha = crypto.createHash('sha256').update(json, 'utf8').digest('hex');
    const file = this.fileFor(sha);
    if (!fs.existsSync(file)) {
      ensureDir(path.dirname(file));
      writeAtomicDurable(file, gzipText(json));
    }
    return sha;
  }

  get(sha: string): unknown {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`Blob inválido: ${sha}`);
    return JSON.parse(gunzipText(fs.readFileSync(this.fileFor(sha))));
  }

  has(sha: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha) && fs.existsSync(this.fileFor(sha));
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
