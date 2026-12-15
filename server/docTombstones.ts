/**
 * Deleted documentaries (sync plan, phase P0.3 "soft delete").
 *
 * A delete no longer just drops the doc from the list: it records a tombstone {id, deletedAt, title, by} in
 * `doc-store/tombstones.json` and keeps the doc's last content gzipped in `deleted/<id>-<ms>.json.gz`. Every read,
 * merge and PUT then refuses that id, so a stale copy (an old tab, GitHub, another device) can never bring it back.
 * Undelete is an explicit owner action on the Mac: it records {id, undeletedAt}, and an id is deleted only while its
 * newest tombstone is newer than its newest undelete. Both lists are kept forever (they are tiny) and saved as an
 * on-disk union, so a second process or an old copy in memory never drops an entry.
 *
 * The same shape is published on GitHub as `data/doc-tombstones.json` and `docs/data/doc-tombstones.json`, so
 * GitHub Pages tabs learn about deletes, and a Pages tab can add one there (ingestRemote).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeAtomicDurable } from './docsFile';

export interface DocTombstone {
  id: string;
  deletedAt: string;
  title?: string;
  by?: string;
}

export interface DocUndelete {
  id: string;
  undeletedAt: string;
}

export interface TombstonesFileShape {
  tombstones: DocTombstone[];
  undeleted: DocUndelete[];
}

// Undeletes stay listed for a year, so a device that was away for weeks still shows the doc again.
const UNDELETED_IN_ANSWERS_MS = 365 * 24 * 3600 * 1000;

function ms(iso: unknown): number {
  const n = Date.parse(String(iso || ''));
  return Number.isFinite(n) ? n : 0;
}

function cleanId(raw: unknown): string {
  const id = String(raw || '').trim();
  return /^[\w.-]{1,120}$/.test(id) ? id : '';
}

/** Parses either the file shape or a bare list of tombstones; anything else gives empty lists. */
export function parseTombstonesFile(raw: unknown): TombstonesFileShape {
  const out: TombstonesFileShape = { tombstones: [], undeleted: [] };
  const src: any = Array.isArray(raw) ? { tombstones: raw } : raw && typeof raw === 'object' ? raw : {};
  for (const t of Array.isArray(src.tombstones) ? src.tombstones : []) {
    const id = cleanId(t?.id);
    if (!id || !ms(t?.deletedAt)) continue;
    out.tombstones.push({
      id,
      deletedAt: new Date(ms(t.deletedAt)).toISOString(),
      ...(typeof t.title === 'string' && t.title ? { title: t.title.slice(0, 300) } : {}),
      ...(typeof t.by === 'string' && t.by ? { by: t.by.slice(0, 80) } : {}),
    });
  }
  for (const u of Array.isArray(src.undeleted) ? src.undeleted : []) {
    const id = cleanId(u?.id);
    if (!id || !ms(u?.undeletedAt)) continue;
    out.undeleted.push({ id, undeletedAt: new Date(ms(u.undeletedAt)).toISOString() });
  }
  return out;
}

export class DocTombstones {
  private tombs = new Map<string, DocTombstone>();
  private undels = new Map<string, DocUndelete>();
  private versionValue = 0;

  constructor(
    private readonly filePath: string,
    private readonly deletedDir: string,
    private readonly opts: { now?: () => number; log?: (msg: string) => void } = {}
  ) {
    this.mergeIn(this.readDisk());
  }

  /**
   * +1 on every change of the lists in memory (add, undelete, ingest, a disk union that brought entries): the store
   * caches its projection per version, since a tombstone hides a doc without any store write (P1.3 §9.23).
   */
  get version(): number {
    return this.versionValue;
  }

  /** Where this instance writes: the tombstones file and the deleted docs' copies (the store's boot sweep of temps, G11). */
  get paths(): { file: string; deletedDir: string } {
    return { file: this.filePath, deletedDir: this.deletedDir };
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(msg: string) {
    (this.opts.log || console.log)(msg);
  }

  private readDisk(): TombstonesFileShape {
    try {
      return parseTombstonesFile(JSON.parse(fs.readFileSync(this.filePath, 'utf8')));
    } catch {
      return { tombstones: [], undeleted: [] };
    }
  }

  /** Union by id: the newest tombstone and the newest undelete of each id are kept. */
  private mergeIn(shape: TombstonesFileShape) {
    let changed = false;
    for (const t of shape.tombstones) {
      const cur = this.tombs.get(t.id);
      if (!cur || ms(t.deletedAt) > ms(cur.deletedAt)) {
        this.tombs.set(t.id, { ...(cur || {}), ...t });
        changed = true;
      }
    }
    for (const u of shape.undeleted) {
      const cur = this.undels.get(u.id);
      if (!cur || ms(u.undeletedAt) > ms(cur.undeletedAt)) {
        this.undels.set(u.id, u);
        changed = true;
      }
    }
    if (changed) this.versionValue++;
  }

  private save() {
    // On-disk union first: entries another process (or a worktree test) saved meanwhile are kept.
    this.mergeIn(this.readDisk());
    writeAtomicDurable(this.filePath, JSON.stringify(this.toFileShape(), null, 2) + '\n');
  }

  /**
   * Sets one entry and saves. If the file cannot be written (a full disk) the entry is taken back and the error
   * thrown, so memory never hides a doc that the file (and the next restart) would not.
   */
  private setAndSave<V>(map: Map<string, V>, id: string, value: V) {
    const before = map.get(id);
    map.set(id, value);
    try {
      this.save();
    } catch (err) {
      if (before === undefined) map.delete(id);
      else map.set(id, before);
      this.versionValue++;
      throw err;
    }
    this.versionValue++;
  }

  private toFileShape(): TombstonesFileShape {
    const tombstones = [...this.tombs.values()].sort((a, b) => ms(a.deletedAt) - ms(b.deletedAt));
    const undeleted = [...this.undels.values()].sort((a, b) => ms(a.undeletedAt) - ms(b.undeletedAt));
    return { tombstones, undeleted };
  }

  /** True while the id's newest tombstone is newer than its newest undelete. */
  has(id: unknown): boolean {
    const key = String(id || '');
    if (!key) return false;
    const t = this.tombs.get(key);
    if (!t) return false;
    const u = this.undels.get(key);
    return !u || ms(t.deletedAt) > ms(u.undeletedAt);
  }

  /** The ids deleted now. */
  ids(): string[] {
    return [...this.tombs.keys()].filter((id) => this.has(id));
  }

  /** What the answers of /api/version, /api/status and /api/cloud/sync carry (§2.9). */
  forAnswers(): { tombstones: Array<{ id: string; deletedAt: string }>; undeleted: string[] } {
    const cutoff = this.now() - UNDELETED_IN_ANSWERS_MS;
    return {
      tombstones: this.ids().map((id) => ({ id, deletedAt: this.tombs.get(id)!.deletedAt })),
      undeleted: [...this.undels.values()]
        .filter((u) => !this.has(u.id) && ms(u.undeletedAt) >= cutoff)
        .map((u) => u.id),
    };
  }

  /** The file published on GitHub (both data paths): live tombstones plus the undeletes of the last year. */
  toPublicJson(): string {
    const cutoff = this.now() - UNDELETED_IN_ANSWERS_MS;
    const shape: TombstonesFileShape = {
      tombstones: this.ids()
        .map((id) => this.tombs.get(id)!)
        .sort((a, b) => ms(a.deletedAt) - ms(b.deletedAt))
        .map((t) => ({ id: t.id, deletedAt: t.deletedAt, ...(t.title ? { title: t.title } : {}) })),
      undeleted: [...this.undels.values()]
        .filter((u) => !this.has(u.id) && ms(u.undeletedAt) >= cutoff)
        .sort((a, b) => ms(a.undeletedAt) - ms(b.undeletedAt)),
    };
    return JSON.stringify(shape, null, 2) + '\n';
  }

  /**
   * Deletes a doc: keeps its last content (when given) in deleted/ and records the tombstone.
   * Returns false for an invalid id.
   */
  add(entry: { id: string; title?: string; by?: string; deletedAt?: string }, content?: unknown): boolean {
    const id = cleanId(entry.id);
    if (!id) return false;
    const atMs = Math.max(this.now(), ms(this.undels.get(id)?.undeletedAt) + 1, ms(entry.deletedAt));
    if (content !== undefined && content !== null) {
      try {
        // Atomic and fsynced like the tombstone itself: a crash never leaves a torn or empty copy (F06).
        writeAtomicDurable(this.keptFile(id, atMs), zlib.gzipSync(Buffer.from(JSON.stringify(content), 'utf8')));
      } catch (err: any) {
        this.log(`[DocTombstones] Could not keep the content of ${id}: ${err?.message || err}`);
      }
    }
    const title = typeof entry.title === 'string' ? entry.title.slice(0, 300) : '';
    this.setAndSave(this.tombs, id, {
      id,
      deletedAt: new Date(atMs).toISOString(),
      ...(title ? { title } : {}),
      ...(entry.by ? { by: String(entry.by).slice(0, 80) } : {}),
    });
    return true;
  }

  /** Undeletes an id. Returns the newest kept content (or null), or undefined when the id is not deleted. */
  undelete(rawId: string): { content: any | null } | undefined {
    const id = cleanId(rawId);
    if (!id || !this.has(id)) return undefined;
    const t = this.tombs.get(id)!;
    const atMs = Math.max(this.now(), ms(t.deletedAt) + 1);
    this.setAndSave(this.undels, id, { id, undeletedAt: new Date(atMs).toISOString() });
    return { content: this.newestKeptContent(id) };
  }

  /** deleted/<id>-<ms>.json.gz: the copy a delete at `atMs` keeps (its tombstone's deletedAt is the same ms). */
  private keptFile(id: string, atMs: number): string {
    return path.join(this.deletedDir, `${id}-${atMs}.json.gz`);
  }

  /**
   * The content kept by the delete that the id's current tombstone records (the copy named by its deletedAt), or null
   * when that copy is missing or unreadable: never an older delete's copy (the store then takes the journal's exact
   * record of the delete, F06).
   */
  keptContentOfCurrentDelete(rawId: string): any | null {
    const id = cleanId(rawId);
    if (!id || !this.has(id)) return null;
    const atMs = ms(this.tombs.get(id)!.deletedAt);
    if (!atMs) return null;
    try {
      return JSON.parse(zlib.gunzipSync(fs.readFileSync(this.keptFile(id, atMs))).toString('utf8'));
    } catch {
      return null;
    }
  }

  /** The newest content kept for a deleted id (deleted/<id>-<ms>.json.gz), or null. */
  newestKeptContent(rawId: string): any | null {
    const id = cleanId(rawId);
    if (!id) return null;
    try {
      const files = fs
        .readdirSync(this.deletedDir)
        .filter((f) => f.startsWith(`${id}-`) && f.endsWith('.json.gz'))
        .map((f) => ({ f, at: Number(f.slice(id.length + 1, -'.json.gz'.length)) || 0 }))
        .sort((a, b) => b.at - a.at);
      for (const { f } of files) {
        try {
          return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.deletedDir, f))).toString('utf8'));
        } catch {}
      }
    } catch {}
    return null;
  }

  /**
   * Tombstones published on GitHub that this Mac does not have yet (a delete made on GitHub Pages) become local
   * tombstones, unless the Mac undeleted that id after the remote delete. `contentOf` gives the doc's current
   * content so it is kept in deleted/. Returns the ids that were deleted now.
   */
  ingestRemote(remote: unknown, contentOf: (id: string) => unknown = () => undefined): string[] {
    const shape = parseTombstonesFile(remote);
    const added: string[] = [];
    for (const t of shape.tombstones) {
      if (this.has(t.id)) continue;
      const u = this.undels.get(t.id);
      if (u && ms(u.undeletedAt) >= ms(t.deletedAt)) continue;
      const known = this.tombs.get(t.id);
      if (known && ms(known.deletedAt) >= ms(t.deletedAt)) continue;
      const content = contentOf(t.id);
      if (this.add({ id: t.id, title: t.title, by: t.by || 'github', deletedAt: t.deletedAt }, content)) {
        added.push(t.id);
        this.log(`[DocTombstones] ${t.id} («${t.title || ''}») was deleted on another device (GitHub); deleted here too.`);
      }
    }
    return added;
  }
}
