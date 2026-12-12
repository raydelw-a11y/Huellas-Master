/**
 * Per-doc checkpoints (sync plan §3.1, §3.4): docs/<docId>.json (+ .bak), atomic + fsync, including the doc's rev.
 * A checkpoint that will not parse is retried 3 times 500 ms apart, then its .bak is used (the journal replays the
 * rest); if neither parses, the doc is unavailable (the store keeps the others working).
 */
import fs from 'node:fs';
import path from 'node:path';
import { sleepSync } from '../docsFile';
import { ensureDir, readTextIfExists, writeAtomicDurable } from './fsx';
import { docDirName } from './journal';

export interface Checkpoint {
  docId: string;
  rev: number;
  docHash: string;
  savedAt: number;
  doc: Record<string, unknown>;
}

export type CheckpointRead =
  | { ok: true; cp: Checkpoint; source: 'main' | 'bak'; error?: string }
  | { ok: false; error: string };

export interface CheckpointOptions {
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => void;
}

function parseCheckpoint(text: string, docId: string): Checkpoint {
  const cp = JSON.parse(text) as Checkpoint;
  if (!cp || typeof cp !== 'object' || cp.docId !== docId || typeof cp.rev !== 'number' || typeof cp.doc !== 'object' || !cp.doc) {
    throw new Error('checkpoint sin docId/rev/doc');
  }
  return cp;
}

export class Checkpoints {
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => void;

  constructor(private readonly dir: string, opts: CheckpointOptions = {}) {
    this.retries = opts.retries ?? 3;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.sleep = opts.sleep ?? sleepSync;
  }

  fileFor(docId: string): string {
    return path.join(this.dir, `${docDirName(docId)}.json`);
  }

  /** Writes the checkpoint; the previous file becomes .bak first. */
  write(cp: Checkpoint) {
    ensureDir(this.dir);
    const file = this.fileFor(cp.docId);
    const previous = readTextIfExists(file);
    if (previous !== null) writeAtomicDurable(`${file}.bak`, previous);
    writeAtomicDurable(file, JSON.stringify(cp));
  }

  read(docId: string): CheckpointRead {
    const file = this.fileFor(docId);
    let lastError = '';
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) this.sleep(this.retryDelayMs);
      try {
        const text = readTextIfExists(file);
        if (text === null) {
          lastError = 'no existe';
          break;
        }
        return { ok: true, cp: parseCheckpoint(text, docId), source: 'main' };
      } catch (e: any) {
        lastError = String(e?.message || e);
      }
    }
    try {
      const bak = readTextIfExists(`${file}.bak`);
      if (bak !== null) return { ok: true, cp: parseCheckpoint(bak, docId), source: 'bak', error: lastError };
    } catch (e: any) {
      return { ok: false, error: `${lastError}; .bak: ${String(e?.message || e)}` };
    }
    return { ok: false, error: lastError || 'no existe' };
  }

  /** The revs of the main checkpoint and of its .bak that parse (compaction keeps every value replay may need). */
  revs(docId: string): number[] {
    const file = this.fileFor(docId);
    const out: number[] = [];
    for (const f of [file, `${file}.bak`]) {
      try {
        const text = readTextIfExists(f);
        if (text !== null) out.push(parseCheckpoint(text, docId).rev);
      } catch {}
    }
    return out;
  }

  /** Doc ids with a checkpoint (main or .bak). */
  docIds(): string[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const ids = new Set<string>();
    for (const f of files) {
      const m = /^(.+)\.json(\.bak)?$/.exec(f);
      if (m) ids.add(decodeURIComponent(m[1]));
    }
    return [...ids];
  }

  remove(docId: string) {
    const file = this.fileFor(docId);
    for (const f of [file, `${file}.bak`]) {
      try {
        fs.unlinkSync(f);
      } catch {}
    }
  }
}
