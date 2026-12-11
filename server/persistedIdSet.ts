/**
 * A Set of ids that survives restarts (sync plan, phase P0.3): the remote command ids the server already ran.
 * Without it, a restart forgets them, and a command still present in a documentary (its ACK lost or rolled back
 * by an old tab) runs again and overwrites newer text. Ids older than the retention are dropped.
 */
import fs from 'node:fs';
import { writeAtomicDurable } from './docsFile';

export class PersistedIdSet {
  private readonly ids = new Map<string, number>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly filePath: string,
    private readonly opts: { retentionMs?: number; saveDelayMs?: number; now?: () => number } = {}
  ) {
    this.load();
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const entries = raw && typeof raw === 'object' && raw.ids && typeof raw.ids === 'object' ? raw.ids : {};
      const cutoff = this.now() - (this.opts.retentionMs ?? 30 * 24 * 3600 * 1000);
      for (const [id, at] of Object.entries(entries)) {
        const ms = Number(at);
        if (id && Number.isFinite(ms) && ms >= cutoff && !this.ids.has(id)) this.ids.set(id, ms);
      }
    } catch {
      // Missing or unreadable file: start empty (the ACK checks in the documents still apply).
    }
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): this {
    if (!id) return this;
    this.ids.set(id, this.now());
    this.scheduleSave();
    return this;
  }

  get size(): number {
    return this.ids.size;
  }

  /** Writes now (used by tests and at shutdown). */
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      // On-disk union: ids another process saved meanwhile are kept, never overwritten.
      this.load();
      const cutoff = this.now() - (this.opts.retentionMs ?? 30 * 24 * 3600 * 1000);
      for (const [id, ms] of this.ids) if (ms < cutoff) this.ids.delete(id);
      writeAtomicDurable(this.filePath, JSON.stringify({ ids: Object.fromEntries(this.ids) }));
    } catch (err: any) {
      console.warn('[PersistedIdSet] could not save', this.filePath, err?.message || err);
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, this.opts.saveDelayMs ?? 500);
    this.saveTimer.unref?.();
  }
}
