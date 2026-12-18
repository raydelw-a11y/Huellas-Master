/**
 * Provenance of a tab's working copy (sync plan §2.10, §4.2; P2.2a): container tags, the copy stamp's floors, the
 * `src` label of a save and the build a body comes from. No React; the browser globals it reads (sessionStorage) are
 * optional, so it also runs under plain Node in tests.
 *
 * Tags: `SRC` is an own enumerable Symbol property `{docId, rev}` on a doc, its map containers, every clip and every
 * element of the keyed collections. Object spread copies it, so a value built from a stale closure carries the rev it
 * was read at. The `activeDoc` memo tags only what carries no tag yet (fresh server copies, values built fresh); a
 * tag is never raised. The floors a save writes into `_k.c` are the minimum tag of each container it ships.
 */
import { KEYED_FIELDS, MAP_FIELDS } from './core/paths';
import { clipSlots, idSlots } from './core/leaves';
import { minFloor, nextStamp, type CopyStamp, type StampFloor } from './core/copyStamp';

export const SRC: unique symbol = Symbol.for('huellas.src');

export interface SrcTag {
  docId: string;
  rev: number;
  ver?: number;
  view?: unknown;
  work?: unknown;
  docTag?: SrcTag;
  at?: number;
}

export interface FullTagOptions {
  ver: number;
  now: number;
  raw?: { rev: number; doc: Record<string, unknown> } | null;
}

/** The containers tagged besides the doc itself, the clips and the keyed collections. */
export const TAGGED_MAPS: readonly string[] = [...MAP_FIELDS, 'docGraphicsAuto'];
const TOP = '@top';

function isObj(v: unknown): v is Record<string | symbol, unknown> {
  return !!v && typeof v === 'object';
}

export function tagOf(v: unknown): SrcTag | undefined {
  if (!isObj(v)) return undefined;
  const t = (v as Record<symbol, unknown>)[SRC] as Partial<SrcTag> | null | undefined;
  return !!t && typeof t === 'object' && typeof t.docId === 'string' && typeof t.rev === 'number' ? (t as SrcTag) : undefined;
}

function setTag(v: unknown, tag: SrcTag): void {
  if (!isObj(v) || tagOf(v) || Object.isFrozen(v)) return;
  try {
    Object.defineProperty(v, SRC, { value: tag, enumerable: true, writable: true, configurable: true });
  } catch {
    /* a sealed or exotic object: left untagged */
  }
}

/**
 * Tags the doc and its containers that carry no tag yet with `{docId, rev}` (the doc's current rev). Returns the same
 * doc (tags are added in place: they are invisible to JSON and to key listings). A doc without a numeric rev is left
 * alone.
 */
function shallowFreeze(obj: Record<string | symbol, unknown>): Record<string | symbol, unknown> {
  return Object.freeze({ ...obj });
}

export function tagUntagged<T>(doc: T, full?: FullTagOptions): T {
  const d = doc as unknown as Record<string, unknown>;
  if (!isObj(d) || typeof d.id !== 'string' || typeof d.rev !== 'number') return doc;
  if (!full) {
    const tag: SrcTag = { docId: d.id, rev: d.rev };
    setTag(d, tag);
    for (const k of TAGGED_MAPS) if (isObj(d[k]) && !Array.isArray(d[k])) setTag(d[k], tag);
    for (const k of ['clips', ...KEYED_FIELDS]) {
      const arr = d[k];
      if (Array.isArray(arr)) for (const el of arr) setTag(el, tag);
    }
    return doc;
  }

  try {
    return tagFull(doc, d as Record<string, unknown> & { id: string; rev: number }, full);
  } catch {
    // P5 is observation only: a failure here falls back to the P2 tags (never raised, never replaced)
    return tagUntagged(doc);
  }
}

function tagFull<T>(doc: T, d: Record<string, unknown> & { id: string; rev: number }, full: FullTagOptions): T {
  const rawMatch = !!full.raw && full.raw.rev === d.rev && isObj(full.raw.doc);
  const rawDoc = rawMatch ? full.raw!.doc : undefined;
  // a doc already tagged keeps its tag: its children reuse it instead of a phantom one
  const existing = tagOf(d);
  let docTag: SrcTag;
  if (existing) {
    docTag = existing;
  } else {
    docTag = {
      docId: d.id,
      rev: d.rev,
      ver: full.ver,
      view: shallowFreeze(d),
      work: rawDoc,
      at: full.now,
    };
    docTag.docTag = docTag;
    setTag(d, docTag);
  }

  for (const k of TAGGED_MAPS) {
    const map = d[k];
    if (isObj(map) && !Array.isArray(map) && !tagOf(map)) {
      const rawMap = rawDoc && isObj(rawDoc[k]) && !Array.isArray(rawDoc[k]) ? rawDoc[k] : undefined;
      setTag(map, {
        docId: d.id,
        rev: d.rev,
        ver: full.ver,
        view: shallowFreeze(map),
        work: rawMap,
        docTag,
        at: full.now,
      });
    }
  }

  for (const k of ['clips', ...KEYED_FIELDS]) {
    const arr = d[k];
    if (!Array.isArray(arr)) continue;
    if (tagOf(arr) && arr.every((el) => !isObj(el) || tagOf(el))) continue;
    const rawArr = rawDoc && Array.isArray(rawDoc[k]) ? rawDoc[k] : undefined;
    if (!tagOf(arr)) {
      setTag(arr, {
        docId: d.id,
        rev: d.rev,
        ver: full.ver,
        view: Object.freeze([...arr]),
        work: rawArr,
        docTag,
        at: full.now,
      });
    }

    const rawBySlot = new Map<string, Record<string | symbol, unknown>>();
    const curKeyByEl = new Map<unknown, string>();
    const rawByNumId = new Map<string, Record<string | symbol, unknown>>();
    const rawById = new Map<string, Record<string | symbol, unknown>>();

    if (k === 'clips') {
      if (rawArr) {
        for (const r of rawArr) {
          if (isObj(r) && typeof r.clipNumber === 'number' && typeof r.id === 'string' && r.id) {
            const pairKey = `${r.clipNumber}\0${r.id}`;
            if (!rawByNumId.has(pairKey)) rawByNumId.set(pairKey, r);
          }
        }
        const rSlots = clipSlots(rawArr);
        if (rSlots) for (const s of rSlots) rawBySlot.set(s.key, s.value);
      }
      const cSlots = clipSlots(arr);
      if (cSlots) for (const s of cSlots) curKeyByEl.set(s.value, s.key);
    } else {
      if (rawArr) {
        for (const r of rawArr) {
          if (isObj(r) && typeof r.id === 'string' && r.id && !rawById.has(r.id)) {
            rawById.set(r.id, r);
          }
        }
        const rSlots = idSlots(rawArr);
        if (rSlots) for (const s of rSlots) rawBySlot.set(s.key, s.value);
      }
      const cSlots = idSlots(arr);
      if (cSlots) for (const s of cSlots) curKeyByEl.set(s.value, s.key);
    }

    for (const el of arr) {
      if (!isObj(el) || tagOf(el)) continue;
      let workEl: Record<string | symbol, unknown> | undefined;
      if (k === 'clips') {
        if (typeof el.clipNumber === 'number' && typeof el.id === 'string' && el.id) {
          workEl = rawByNumId.get(`${el.clipNumber}\0${el.id}`);
        }
        if (workEl === undefined) {
          const slotKey = curKeyByEl.get(el);
          if (slotKey !== undefined) workEl = rawBySlot.get(slotKey);
        }
      } else {
        const slotKey = curKeyByEl.get(el);
        if (slotKey !== undefined) {
          workEl = rawBySlot.get(slotKey);
        } else if (typeof el.id === 'string' && el.id) {
          workEl = rawById.get(el.id);
        }
      }
      setTag(el, {
        docId: d.id,
        rev: d.rev,
        ver: full.ver,
        view: shallowFreeze(el),
        work: workEl,
        docTag,
        at: full.now,
      });
    }
  }

  return doc;
}

/** The lowest tag rev in a container (its own tag and, for arrays, its elements'), counting only tags of `docId`. */
function minTagRev(v: unknown, docId: string): { rev?: number; foreign: boolean } {
  let rev: number | undefined;
  let foreign = false;
  const look = (x: unknown) => {
    const t = tagOf(x);
    if (!t) return;
    if (t.docId !== docId) {
      foreign = true;
      return;
    }
    if (rev === undefined || t.rev < rev) rev = t.rev;
  };
  // P5 also tags whole arrays (for inference only): the floors keep reading only elements, as in P2
  if (!Array.isArray(v)) look(v);
  if (Array.isArray(v)) for (const el of v) look(el);
  return { rev, foreign };
}

/**
 * The floors one save writes into `_k.c` (§4.2 «Tags only move down»): for each top-level container the save ships,
 * the minimum tag rev found in it (a container with no tag at all lowers nothing). A patch object that itself carries
 * a doc tag (a spread of a whole doc) lowers '@top' for the top-level scalars it ships.
 */
export function patchFloors(
  updated: Record<string, unknown>,
  keys: readonly string[],
  patch?: unknown
): { floors: Record<string, StampFloor | undefined>; crossDoc: string[] } {
  const docId = String(updated?.id || '');
  const floors: Record<string, StampFloor | undefined> = {};
  const crossDoc: string[] = [];
  let scalars = false;
  for (const k of keys) {
    const v = updated?.[k];
    if (!isObj(v)) {
      scalars = true;
      continue;
    }
    const m = minTagRev(v, docId);
    if (m.rev !== undefined) floors[k] = m.rev;
    if (m.foreign) crossDoc.push(k);
  }
  const pt = tagOf(patch);
  if (pt && scalars) {
    if (pt.docId === docId) floors[TOP] = pt.rev;
    else crossDoc.push(TOP);
  }
  return { floors, crossDoc };
}

// ---------------------------------------------------------------------------------------------------------------
// tab and lineages
// ---------------------------------------------------------------------------------------------------------------

const TAB_KEY = 'huellas_sync_tab_id';
const LIN_KEY = 'huellas_sync_tab_lineage_n';
let memTabId = '';
let memLinN = 0;
/** the lineages this page instance created (a duplicated tab shares the id, never these) */
const myLineages = new Set<string>();

/** A lineage this page instance created: its copies may continue it. */
export function isMyLineage(lin: string): boolean {
  return myLineages.has(lin);
}

function session(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function randomHex(n: number): string {
  let s = '';
  try {
    const a = new Uint8Array(Math.ceil(n / 2));
    (globalThis.crypto as Crypto).getRandomValues(a);
    for (const b of a) s += b.toString(16).padStart(2, '0');
  } catch {
    while (s.length < n) s += Math.floor(Math.random() * 16).toString(16);
  }
  return s.slice(0, n);
}

/** This tab's id (kept for the tab's life in sessionStorage, which a duplicated tab copies: see newLineage). */
export function tabId(): string {
  if (memTabId) return memTabId;
  const ss = session();
  let id = '';
  try {
    id = ss?.getItem(TAB_KEY) || '';
  } catch {}
  if (!/^t[0-9a-f]{6}$/.test(id)) {
    id = `t${randomHex(6)}`;
    try {
      ss?.setItem(TAB_KEY, id);
    } catch {}
  }
  memTabId = id;
  return id;
}

/**
 * A new lineage of this tab: `<tabId>.<n>`. A duplicated tab inherits the sessionStorage id; its in-memory counter
 * starts from a random high value, so two such tabs never share a lineage.
 */
export function newLineage(): string {
  const ss = session();
  let n = memLinN;
  try {
    n = Math.max(n, Number(ss?.getItem(LIN_KEY) || 0) || 0);
  } catch {}
  // a page instance starts its lineages far from any other instance of the same tab id (a duplicated tab copies
  // sessionStorage): own-superseded (12/18/2026) must never mistake another instance's saves for this one's
  if (!memLinN) n += 1 + Math.floor(Math.random() * 1_000_000);
  n += 1;
  memLinN = n;
  try {
    ss?.setItem(LIN_KEY, String(n));
  } catch {}
  const lin = `${tabId()}.${n}`;
  myLineages.add(lin);
  return lin;
}

// ---------------------------------------------------------------------------------------------------------------
// src labels (§2.10 «Automatic writes over a user's write elsewhere»)
// ---------------------------------------------------------------------------------------------------------------

let userIntentDepth = 0;

/** Runs `fn` as a user-ordered save: every save made synchronously inside it is labelled `user`. */
export function userIntent<T>(fn: () => T): T {
  userIntentDepth++;
  try {
    return fn();
  } finally {
    userIntentDepth--;
  }
}

/** `user` only for `options.src === 'user'` or inside userIntent; otherwise `auto:<source>` (source is a label). */
export function srcFor(options?: { src?: string; source?: string }): string {
  if (options?.src === 'user' || userIntentDepth > 0) return 'user';
  const label = String(options?.source || 'update').replace(/[^\w.:-]/g, '_').slice(0, 60);
  return `auto:${label}`;
}

// ---------------------------------------------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------------------------------------------

declare const __BUILD_TIMESTAMP__: string | undefined;
declare const __NORMALIZER_ID__: string | undefined;

/** `b=<build stamp>;n=<normalizer id>`: the server runs the normalized echo only when its own id is the same. */
export function clientBuild(): string {
  const b = typeof __BUILD_TIMESTAMP__ !== 'undefined' ? String(__BUILD_TIMESTAMP__) : 'dev';
  const n = typeof __NORMALIZER_ID__ !== 'undefined' ? String(__NORMALIZER_ID__) : 'unknown';
  return `b=${b.replace(/;/g, ',')};n=${n}`;
}

// ---------------------------------------------------------------------------------------------------------------
// stamping a save
// ---------------------------------------------------------------------------------------------------------------

/**
 * The copy stamp of one save (§2.10): `prev` is the copy the save was built on, `updated` the new copy (its
 * updatedAt already set), `keys` the top-level keys it ships as changed, `patch` the caller's patch object (its doc
 * tag lowers '@top'), `extra` more sources per container (the implicit promptConfig merge: both sides). Also the
 * containers that carry another doc's tag (a closure from another documentary, logged).
 */
export function stampForSave(
  prev: Record<string, unknown> | null | undefined,
  updated: Record<string, unknown>,
  keys: readonly string[],
  opts: { patch?: unknown; src: string; extra?: Record<string, unknown[]> }
): { stamp: CopyStamp; crossDoc: string[] } {
  const { floors, crossDoc } = patchFloors(updated, keys, opts.patch);
  const docId = String(updated?.id || '');
  for (const [k, sources] of Object.entries(opts.extra || {})) {
    for (const src of sources) {
      const t = tagOf(src);
      if (!t) continue;
      if (t.docId !== docId) {
        if (!crossDoc.includes(k)) crossDoc.push(k);
        continue;
      }
      floors[k] = minFloor(floors[k], t.rev);
    }
  }
  const user = opts.src === 'user';
  const stamp = nextStamp(prev as never, {
    tabId: tabId(),
    newLineage,
    isOwnLineage: isMyLineage,
    updatedAt: String(updated?.updatedAt || ''),
    floors,
    userKeys: user ? [...keys] : [],
    autoKeys: user ? [] : [...keys],
  });
  return { stamp, crossDoc };
}

/**
 * A copy written outside updateActiveDoc (a lock, a per-doc patch): the same stamp rule. `keys` default to the
 * top-level keys whose value changed (by reference). Returns a new object.
 */
export function stampDoc<T extends object>(prev: T, next: T, keys: readonly string[] | undefined, src: string): T {
  try {
    const p = prev as Record<string, unknown>;
    const n = next as Record<string, unknown>;
    const changed =
      keys ?? Object.keys(n).filter((k) => k !== 'updatedAt' && k !== '_k' && k !== 'rev' && n[k] !== p?.[k]);
    const { stamp } = stampForSave(p, n, changed, { src, patch: undefined });
    return { ...next, _k: stamp } as T;
  } catch {
    return next;
  }
}

/** Gives a merged container the lowest tag of its sources of `docId` (spread copies only the last one, §4.2). */
export function setMinTag(target: unknown, sources: unknown[], docId: string): void {
  if (!isObj(target) || Object.isFrozen(target)) return;
  let best: SrcTag | undefined;
  for (const s of sources) {
    const t = tagOf(s);
    if (t && t.docId === docId && (!best || t.rev < best.rev)) best = t;
  }
  if (!best) return;
  try {
    Object.defineProperty(target, SRC, { value: best, enumerable: true, writable: true, configurable: true });
  } catch {}
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function forceTag(v: unknown, tag: SrcTag): void {
  if (!isObj(v) || Object.isFrozen(v)) return;
  try {
    Object.defineProperty(v, SRC, { value: tag, enumerable: true, writable: true, configurable: true });
  } catch {}
}

/**
 * §4.2: a container whose content equals the server copy's (a merge the server side won, or one that kept equal
 * values) holds exactly the server's values at its rev: its tag goes up to that rev. Spread copies of the local
 * container would otherwise keep its old tag for the rest of the session. Elements of the clips and keyed
 * collections are matched by id (else by position).
 */
export function retagLikeServer(merged: Record<string, unknown>, server: Record<string, unknown>): void {
  const rev = server?.rev;
  const docId = String(merged?.id || '');
  if (typeof rev !== 'number' || !docId || server?.id !== docId) return;
  // Preserve full SrcTag from server container/element when present for this rev.
  // the server container's own full tag when it has one for this rev; never the doc-level tag (its view is the doc)
  const pickTag = (candidate: unknown): SrcTag => {
    const ct = tagOf(candidate);
    if (ct && ct.docId === docId && ct.rev === rev && ct.ver !== undefined) return ct;
    return { docId, rev };
  };
  for (const k of TAGGED_MAPS) {
    const v = merged[k];
    if (isObj(v) && !Array.isArray(v) && sameJson(v, server[k])) forceTag(v, pickTag(server[k]));
  }
  for (const k of ['clips', ...KEYED_FIELDS]) {
    const arr = merged[k];
    const sarr = server[k];
    if (!Array.isArray(arr) || !Array.isArray(sarr)) continue;
    const byId = new Map<string, unknown>();
    for (const el of sarr) if (isObj(el) && typeof el.id === 'string') byId.set(el.id, el);
    let allInOrder = arr.length === sarr.length;
    arr.forEach((el, i) => {
      if (!isObj(el)) {
        if (el !== sarr[i]) allInOrder = false;
        return;
      }
      const twin = typeof el.id === 'string' ? byId.get(el.id) : sarr[i];
      const same = twin !== undefined && sameJson(el, twin);
      if (same) forceTag(el, pickTag(twin));
      if (!same || twin !== sarr[i]) allInOrder = false;
    });
    if (allInOrder) forceTag(arr, pickTag(sarr));
  }
}
