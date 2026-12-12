/**
 * Compare mode (sync plan P1.2, `sync.docStore: 'compare'`). The legacy writeDocumentaries stays authoritative;
 * after each legacy write, a shadow store fed the same list computes what the store would have kept, and any byte
 * difference other than `rev` is logged to doc-store/shadow/compare-<day>.jsonl. Any `updatedAt` difference counts
 * as unexplained.
 *
 * The shadow store keeps everything in memory (memoryOnly): no checkpoint, journal, blob, projection or meta.json
 * anywhere, so P1.3's first boot is always a real first boot from the legacy file and nothing grows on disk. Only
 * a doc the shadow drops is recorded, in a small temp folder (left by a killed process, it is removed at the next
 * boot). It reads the real tombstones (never writes them).
 *
 * Writer bases: the docs a request first read (readDocumentaries, recorded in its context) are the BASE of what it
 * writes, so the shadow runs the store's real three-way merge. Where the store would keep a value the legacy write
 * set back (a concurrent change the stale whole-list writer reverted), the difference is `store-would-keep`: the
 * bug class P1.3 fixes, logged with its paths. After logging a difference the shadow is realigned to the legacy result, so one
 * difference is logged once and later writes are compared on their own.
 *
 * Cost (measured on the real 9 MB file): the written text is cut into one slice per doc (~10 ms) and only docs whose
 * bytes changed since the previous write are parsed, committed and compared; the temp dir skips fsync. A write
 * that changes one doc costs a few tens of ms instead of ~0.4-1.2 s.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffLeaves, isPlainObject } from '../../src/sync/core/leaves';
import { pathLabel } from '../../src/sync/core/paths';
import { DocTombstones } from '../docTombstones';
import { BASE, DocStore, stripForStore, type CommitCtx, type Doc } from './store';
import type { Origin } from './journal';
import { setNoSyncRoot } from './fsx';

/** Reads the real tombstones; deletes made by the shadow itself stay in its temp dir. */
class MirrorTombstones extends DocTombstones {
  constructor(private readonly real: { has: (id: unknown) => boolean }, file: string, deletedDir: string) {
    super(file, deletedDir, { log: () => {} });
  }
  has(id: unknown): boolean {
    return this.real.has(id) || super.has(id);
  }
  /** Deleted by the shadow itself (a doc the legacy writer dropped), not by a real delete. */
  ownHas(id: unknown): boolean {
    return super.has(id);
  }
}

/**
 * The text of JSON.stringify(list, null, 2) cut into one JSON text per doc, or null when it does not have that shape.
 * A top-level doc boundary is the only place a line is exactly "  }," followed by "  {" (JSON strings never hold a
 * raw newline).
 */
export function splitPrettyList(text: string): string[] | null {
  if (text === '[]') return [];
  if (!text.startsWith('[\n  {\n') || !text.endsWith('\n  }\n]')) return null;
  const parts = text.slice(2, -2).split('\n  },\n  {\n');
  return parts.map((part, i) => `${i === 0 ? '' : '  {\n'}${part}${i === parts.length - 1 ? '' : '\n  }'}`);
}

export interface ShadowDiff {
  docId: string;
  kind: 'doc-bytes' | 'updatedAt' | 'store-would-keep' | 'legacy-dropped-doc' | 'shadow-missing-doc' | 'shadow-error';
  paths?: string[];
  pathCount?: number;
  detail?: string;
  /** three-way merge: leaves both sides changed, and writer changes that could not apply */
  wouldConflict?: string[];
  notApplied?: string[];
}

export interface ShadowStatus {
  mode: 'compare';
  bootedAt: number;
  writes: number;
  docsCompared: number;
  differences: number;
  unexplainedUpdatedAt: number;
  /** writes the store would have merged differently, keeping a change the legacy write set back */
  wouldKeep: number;
  lastDifferenceAt: number | null;
  errors: number;
  lastError: string;
  lastCompareMs: number;
  maxCompareMs: number;
  logFile: string;
}

export class ShadowComparer {
  private store: DocStore | null = null;
  private readonly tmpDir: string;
  private readonly logDir: string;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private stats: ShadowStatus;

  constructor(opts: {
    storeDir: string;
    realTombstones: { has: (id: unknown) => boolean };
    now?: () => number;
    log?: (msg: string) => void;
    tmpRoot?: string;
  }) {
    this.now = opts.now || (() => Date.now());
    this.log = opts.log || ((m) => console.log(`[DocStore:compare] ${m}`));
    this.logDir = path.join(opts.storeDir, 'shadow');
    this.tmpDir = path.join(opts.tmpRoot || os.tmpdir(), `huellas-docstore-shadow-${process.pid}`);
    this.stats = {
      mode: 'compare',
      bootedAt: 0,
      writes: 0,
      docsCompared: 0,
      differences: 0,
      unexplainedUpdatedAt: 0,
      wouldKeep: 0,
      lastDifferenceAt: null,
      errors: 0,
      lastError: '',
      lastCompareMs: 0,
      maxCompareMs: 0,
      logFile: '',
    };
    this.realTombstones = opts.realTombstones;
  }

  private realTombstones: { has: (id: unknown) => boolean };

  private logFile(): string {
    const d = new Date(this.now());
    const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    return path.join(this.logDir, `compare-${day}.jsonl`);
  }

  private record(entry: Record<string, unknown>) {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const file = this.logFile();
      this.stats.logFile = file;
      // Bounded: at most ~50 MB of compare log per day.
      try {
        if (fs.statSync(file).size > 50 * 1024 * 1024) return;
      } catch {}
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry })}\n`);
    } catch {}
  }

  /** slice of the last written text → doc id (docs whose bytes did not change are skipped) */
  private lastSlices = new Map<string, string>();

  /** Boots the shadow from the legacy list as it is now (in a fresh temp dir, without fsync). */
  boot(list: ReadonlyArray<unknown>, legacyRevision: number) {
    this.removeStaleTempDirs();
    fs.rmSync(this.tmpDir, { recursive: true, force: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
    setNoSyncRoot(this.tmpDir);
    const tomb = new MirrorTombstones(this.realTombstones, path.join(this.tmpDir, 'tombstones.json'), path.join(this.tmpDir, 'deleted'));
    this.store = new DocStore({
      storeDir: path.join(this.tmpDir, 'doc-store'),
      projectionPath: path.join(this.tmpDir, 'live', 'documentaries.json'),
      foreignDir: path.join(this.tmpDir, 'foreign'),
      tombstones: tomb,
      now: this.now,
      log: (m) => this.log(m),
      timers: false,
      memoryOnly: true,
    });
    const text = JSON.stringify(list, null, 2);
    this.store.boot({ readTrackedText: () => text, legacyRevision });
    const slices = splitPrettyList(text);
    if (slices && slices.length === list.length) {
      slices.forEach((sl, i) => {
        const id = (list[i] as any)?.id;
        if (typeof id === 'string' && id) this.lastSlices.set(sl, id);
      });
    }
    this.stats.bootedAt = this.now();
    this.record({ event: 'boot', docs: this.store.peekAll().length });
    this.log(`modo comparación activo (${this.store.peekAll().length} documentales, sombra en ${this.tmpDir})`);
  }

  /** Temp folders of shadows whose process is gone (killed before its exit listener ran). */
  private removeStaleTempDirs() {
    const root = path.dirname(this.tmpDir);
    let names: string[] = [];
    try {
      names = fs.readdirSync(root).filter((n) => /^huellas-docstore-shadow-\d+$/.test(n));
    } catch {
      return;
    }
    for (const n of names) {
      const pid = Number(n.slice('huellas-docstore-shadow-'.length));
      if (pid === process.pid) continue;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (e: any) {
        alive = e?.code === 'EPERM';
      }
      if (!alive) {
        try {
          fs.rmSync(path.join(root, n), { recursive: true, force: true });
        } catch {}
      }
    }
  }

  /** The shadow's docs now (frozen, shared): a request's first read records them as its writer base. */
  baseSnapshot(): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const d of this.store?.peekAll() || []) out.set(String(d.id), d);
    return out;
  }

  /** Removes the temp dir (process exit). */
  dispose() {
    try {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    } catch {}
  }

  status(): ShadowStatus {
    return { ...this.stats };
  }

  /** Same as afterLegacyWriteText, from a list (tests). */
  afterLegacyWrite(legacyList: ReadonlyArray<any>, origin: Origin, bases?: Map<string, unknown>): ShadowDiff[] {
    return this.afterLegacyWriteText(JSON.stringify(legacyList, null, 2), origin, bases);
  }

  /**
   * After a legacy write, with the exact text it wrote: commit the docs whose bytes changed to the shadow, then
   * compare them with what legacy wrote. Never throws (compare mode must not affect the legacy path).
   */
  afterLegacyWriteText(text: string, origin: Origin, bases?: Map<string, unknown>): ShadowDiff[] {
    const store = this.store;
    if (!store) return [];
    const t0 = performance.now();
    const diffs: ShadowDiff[] = [];
    try {
      this.stats.writes++;
      const tomb = store.tombstones as MirrorTombstones;
      // A doc deleted through the legacy route (real tombstone) leaves the shadow too.
      for (const d of store.peekAll()) {
        const id = String(d.id);
        if (this.realTombstones.has(id)) store.deleteDoc(id, { origin: { kind: 'server', actor: 'shadow' } });
      }
      // Only the docs whose bytes changed since the previous write.
      const changed: any[] = [];
      const ids = new Set<string>();
      const slices = splitPrettyList(text);
      const nextSlices = new Map<string, string>();
      if (slices) {
        for (const sl of slices) {
          let id = this.lastSlices.get(sl);
          if (id === undefined) {
            const doc = JSON.parse(sl);
            id = isPlainObject(doc) && typeof doc.id === 'string' ? doc.id : '';
            if (id) changed.push(doc);
          }
          if (id) {
            ids.add(id);
            nextSlices.set(sl, id);
          }
        }
      } else {
        const list = JSON.parse(text);
        for (const d of Array.isArray(list) ? list : []) {
          if (isPlainObject(d) && typeof d.id === 'string' && d.id) {
            changed.push(d);
            ids.add(d.id);
          }
        }
      }
      this.lastSlices = nextSlices;
      const ctx: CommitCtx = { origin };
      // A doc the shadow dropped earlier that the legacy list has again comes back first.
      for (const d of changed) {
        if (!this.realTombstones.has(d.id) && tomb.ownHas(d.id)) {
          store.undeleteDoc(d.id, { origin: { kind: 'server', actor: 'shadow-realign' } });
        }
      }
      // The writer's base: the version this request first read, when it is not the current one (else the plain
      // "writer is the result" path runs, as in legacy).
      const threeWay = new Set<string>();
      const legacyById = new Map<string, any>();
      for (const d of changed) {
        legacyById.set(d.id, d);
        const base = bases?.get(d.id);
        if (base && base !== store.peek(d.id)) {
          // A copy carries the BASE, so the legacy doc itself stays as written (it is compared below).
          const withBase = { ...d, [BASE]: base };
          threeWay.add(d.id);
          legacyById.set(d.id, d);
          changed[changed.indexOf(d)] = withBase;
        }
      }
      const res = store.commitLegacyList(changed, ctx);
      for (const [id, legacyDoc] of legacyById) {
        if (this.realTombstones.has(id)) continue;
        this.stats.docsCompared++;
        const shadowDoc = store.peek(id);
        if (!shadowDoc) {
          diffs.push({ docId: id, kind: 'shadow-missing-doc' });
          continue;
        }
        const legacyText = JSON.stringify(legacyDoc, null, 2);
        const shadowNoRev = stripRev(shadowDoc);
        const shadowText = JSON.stringify(shadowNoRev, null, 2);
        if (legacyText === shadowText) continue;
        const ops = diffLeaves(stripForStore(legacyDoc), stripForStore(shadowNoRev));
        const paths = ops.map((o) => pathLabel(o.p));
        const kind: ShadowDiff['kind'] =
          threeWay.has(id) && ops.length ? 'store-would-keep' : paths.includes('updatedAt') ? 'updatedAt' : 'doc-bytes';
        const diff: ShadowDiff = { docId: id, kind, paths: paths.slice(0, 20), pathCount: paths.length };
        if (!ops.length) diff.detail = 'solo orden de claves o bytes';
        const wc = res.wouldConflict.filter((w) => w.docId === id).map((w) => pathLabel(w.path));
        const na = res.skipped.filter((w) => w.docId === id).map((w) => `${pathLabel(w.path)} (${w.reason})`);
        if (wc.length) diff.wouldConflict = wc.slice(0, 20);
        if (na.length) diff.notApplied = na.slice(0, 20);
        diffs.push(diff);
        // Realign: the legacy result is what is on disk (content first, then its exact bytes).
        store.commitLegacyList([legacyDoc], { origin: { kind: 'server', actor: 'shadow-realign' } });
        const after = store.peek(id);
        if (after && JSON.stringify(stripRev(after), null, 2) !== legacyText) store.adoptForCompare(id, legacyDoc);
      }
      // Docs the shadow keeps but the legacy list no longer has (the legacy writer dropped them).
      for (const d of store.peekAll()) {
        const id = String(d.id);
        if (!ids.has(id) && !this.realTombstones.has(id)) {
          diffs.push({ docId: id, kind: 'legacy-dropped-doc' });
          store.deleteDoc(id, { origin: { kind: 'server', actor: 'shadow-realign' } });
        }
      }
    } catch (err) {
      this.stats.errors++;
      this.stats.lastError = String((err as any)?.message || err).slice(0, 300);
      diffs.push({ docId: '', kind: 'shadow-error', detail: this.stats.lastError });
    }
    const ms = performance.now() - t0;
    this.stats.lastCompareMs = Math.round(ms);
    this.stats.maxCompareMs = Math.max(this.stats.maxCompareMs, Math.round(ms));
    if (diffs.length) {
      this.stats.differences += diffs.length;
      this.stats.unexplainedUpdatedAt += diffs.filter((d) => d.kind === 'updatedAt').length;
      this.stats.wouldKeep += diffs.filter((d) => d.kind === 'store-would-keep').length;
      this.stats.lastDifferenceAt = this.now();
      // The same difference repeating on every write is logged at most once an hour (still counted).
      const fresh = diffs.filter((d) => {
        const sig = `${d.docId}|${d.kind}|${(d.paths || []).join(',')}`;
        const last = this.lastLogged.get(sig) ?? -Infinity;
        if (this.now() - last < 3600_000) return false;
        this.lastLogged.set(sig, this.now());
        return true;
      });
      if (fresh.length) {
        this.record({ event: 'difference', origin: { kind: origin.kind, actor: origin.actor, route: origin.route }, diffs: fresh, ms: Math.round(ms) });
      }
    }
    return diffs;
  }

  private lastLogged = new Map<string, number>();
}

function stripRev(doc: Readonly<Doc>): Doc {
  const out: Doc = {};
  for (const k of Object.keys(doc)) if (k !== 'rev') out[k] = (doc as Doc)[k];
  return out;
}
