/**
 * Leaf diffs between two versions of a documentary (sync plan §2.2, §3.3, §3.6). Pure; shared.
 *
 * `diffLeaves(a, b)` returns the ops that turn `a` into `b`. Every op keeps its previous and its new value
 * (`pv`, `nv`; absent = undefined), so the same list can be undone exactly (apply.ts `invertOps`).
 *
 * Granularity by family (paths.ts):
 * - map fields (promptConfig, timelineSettings, capcutImport, clipFaces): one leaf per key, value whole;
 * - keyed collections (references, …): membership by `id` (insert/remove/order) and one leaf per element field;
 *   an element without a string id, or two elements with the same id, make the collection one whole value;
 * - clips: membership by slot {n, occ} and one leaf per clip field (the clip id is an ordinary leaf). Duplicated
 *   clip numbers (the locked CapCut docs) are diffed field by field only while the number sequence is unchanged,
 *   otherwise as one whole value;
 * - rawClipsText: one leaf per labelled entry (rawLines.ts); whole-field mode when a key repeats;
 * - everything else: the whole top-level value.
 */
import { canonicalJson } from './canonical';
import {
  CLIPS_FIELD,
  ORDER_SEGMENT,
  RAW_CLIPS_FIELD,
  fieldFamily,
  segmentKey,
  type ClipSelector,
  type Path,
  type PathSegment,
} from './paths';
import { parseRawClipsText, rawEntriesMap, type RawLineEntry } from './rawLines';

export type OpKind = 'set' | 'del' | 'insert' | 'remove' | 'order' | 'line';

export interface LeafOp {
  k: OpKind;
  /** set/del/line: the leaf; insert/remove: the element; order: [field, '@order'] */
  p: Path;
  /** previous value (undefined = absent). order: the key list before; line: the entry text before */
  pv?: unknown;
  /** new value (undefined = absent) */
  nv?: unknown;
  /** insert/remove/line: segment key of the predecessor in the list where the element sits (null = first) */
  after?: string | null;
  /**
   * line ops only: what the op does, stated explicitly (never inferred from which values are present, because
   * compaction may drop a value while the op still replaces a line).
   */
  lk?: 'insert' | 'delete' | 'replace';
}

type AnyObj = Record<string, unknown>;

export function isPlainObject(v: unknown): v is AnyObj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return canonicalJson(a) === canonicalJson(b);
}

function pushSetOrDel(ops: LeafOp[], path: Path, pv: unknown, nv: unknown) {
  if (same(pv, nv)) return;
  if (nv === undefined) ops.push({ k: 'del', p: path, pv });
  else ops.push(pv === undefined ? { k: 'set', p: path, nv } : { k: 'set', p: path, pv, nv });
}

/** Keys of an object's own enumerable fields whose value is not undefined. */
function definedKeys(o: AnyObj | undefined): string[] {
  if (!o) return [];
  return Object.keys(o).filter((k) => o[k] !== undefined);
}

function diffObjectFields(ops: LeafOp[], base: Path, a: AnyObj | undefined, b: AnyObj | undefined) {
  const keys = new Set<string>([...definedKeys(a), ...definedKeys(b)]);
  for (const k of keys) pushSetOrDel(ops, [...base, k], a?.[k], b?.[k]);
}

// ---------------------------------------------------------------------------------------------------------------
// Element identity for collections
// ---------------------------------------------------------------------------------------------------------------

export interface ElementSlot {
  key: string; // segmentKey of `seg`
  seg: PathSegment;
  value: AnyObj;
}

/** Clip slots {n, occ} in array order, or null when a clip has no integer clipNumber or is not an object. */
export function clipSlots(clips: unknown): ElementSlot[] | null {
  if (!Array.isArray(clips)) return null;
  const occ = new Map<number, number>();
  const out: ElementSlot[] = [];
  for (const c of clips) {
    if (!isPlainObject(c)) return null;
    const n = (c as AnyObj).clipNumber;
    if (typeof n !== 'number' || !Number.isInteger(n)) return null;
    const o = occ.get(n) ?? 0;
    occ.set(n, o + 1);
    const seg: ClipSelector = o === 0 ? { n } : { n, occ: o };
    out.push({ key: segmentKey(seg), seg, value: c as AnyObj });
  }
  return out;
}

export function hasDuplicateClipNumbers(slots: ElementSlot[]): boolean {
  return slots.some((s) => ((s.seg as ClipSelector).occ ?? 0) > 0);
}

/** Elements keyed by a unique string id, or null (missing id, duplicate id, or not an object). */
export function idSlots(list: unknown): ElementSlot[] | null {
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const out: ElementSlot[] = [];
  for (const el of list) {
    if (!isPlainObject(el)) return null;
    const id = (el as AnyObj).id;
    if (typeof id !== 'string' || !id || seen.has(id)) return null;
    seen.add(id);
    const seg = { id };
    out.push({ key: segmentKey(seg), seg, value: el as AnyObj });
  }
  return out;
}

/** The slots of a collection field, by family; null means "treat as one whole value". */
export function collectionSlots(field: string, value: unknown): ElementSlot[] | null {
  if (field === CLIPS_FIELD) return clipSlots(value);
  if (fieldFamily(field) === 'keyed') return idSlots(value);
  return null;
}

/**
 * Membership diff for one collection: removes (last first, so their inverses re-insert in order), then inserts
 * (in b order, each after its predecessor in b), then one `order` op if the common elements changed order; then
 * one leaf op per changed element field.
 */
function diffCollection(
  ops: LeafOp[],
  field: string,
  aSlots: ElementSlot[],
  bSlots: ElementSlot[],
  elementPath: (s: ElementSlot) => Path
) {
  const aByKey = new Map(aSlots.map((s) => [s.key, s]));
  const bByKey = new Map(bSlots.map((s) => [s.key, s]));

  // Removes, last first; `after` is the predecessor in a (for undo).
  for (let i = aSlots.length - 1; i >= 0; i--) {
    const s = aSlots[i];
    if (bByKey.has(s.key)) continue;
    ops.push({ k: 'remove', p: elementPath(s), pv: s.value, after: i > 0 ? aSlots[i - 1].key : null });
  }
  // Order of the common elements.
  const commonA = aSlots.filter((s) => bByKey.has(s.key)).map((s) => s.key);
  const commonB = bSlots.filter((s) => aByKey.has(s.key)).map((s) => s.key);
  const reordered = commonA.join('\u0000') !== commonB.join('\u0000');
  // Inserts in b order. With the common order unchanged, inserting each after its b predecessor rebuilds b's order.
  const afterInserts: string[] = reordered ? [...commonA] : [];
  for (let i = 0; i < bSlots.length; i++) {
    const s = bSlots[i];
    if (aByKey.has(s.key)) continue;
    const after = i > 0 ? bSlots[i - 1].key : null;
    ops.push({ k: 'insert', p: elementPath(s), nv: s.value, after });
    if (reordered) {
      const at = after === null ? 0 : afterInserts.indexOf(after) + 1;
      afterInserts.splice(at <= 0 && after !== null ? afterInserts.length : at, 0, s.key);
    }
  }
  if (reordered) {
    ops.push({ k: 'order', p: [field, ORDER_SEGMENT], pv: afterInserts, nv: bSlots.map((s) => s.key) });
  }
  // Field leaves of the elements present on both sides.
  for (const s of bSlots) {
    const prev = aByKey.get(s.key);
    if (!prev) continue;
    if (prev.value === s.value) continue;
    diffObjectFields(ops, elementPath(s), prev.value, s.value);
  }
}

function diffRawLines(ops: LeafOp[], aEntries: RawLineEntry[], bEntries: RawLineEntry[]) {
  const aMap = rawEntriesMap(aEntries);
  const bMap = rawEntriesMap(bEntries);
  const lineSeg = (key: string) => ({ line: key });
  const lk = (key: string) => segmentKey(lineSeg(key));
  for (let i = aEntries.length - 1; i >= 0; i--) {
    const e = aEntries[i];
    if (bMap.has(e.key)) continue;
    ops.push({ k: 'line', lk: 'delete', p: [RAW_CLIPS_FIELD, lineSeg(e.key)], pv: e.text, after: i > 0 ? lk(aEntries[i - 1].key) : null });
  }
  const commonA = aEntries.filter((e) => bMap.has(e.key)).map((e) => lk(e.key));
  const commonB = bEntries.filter((e) => aMap.has(e.key)).map((e) => lk(e.key));
  const reordered = commonA.join('\u0000') !== commonB.join('\u0000');
  const afterInserts: string[] = reordered ? [...commonA] : [];
  for (let i = 0; i < bEntries.length; i++) {
    const e = bEntries[i];
    if (aMap.has(e.key)) continue;
    const after = i > 0 ? lk(bEntries[i - 1].key) : null;
    ops.push({ k: 'line', lk: 'insert', p: [RAW_CLIPS_FIELD, lineSeg(e.key)], nv: e.text, after });
    if (reordered) {
      const at = after === null ? 0 : afterInserts.indexOf(after) + 1;
      afterInserts.splice(at <= 0 && after !== null ? afterInserts.length : at, 0, lk(e.key));
    }
  }
  if (reordered) {
    ops.push({ k: 'order', p: [RAW_CLIPS_FIELD, ORDER_SEGMENT], pv: afterInserts, nv: bEntries.map((e) => lk(e.key)) });
  }
  for (const e of bEntries) {
    const prev = aMap.get(e.key);
    if (prev === undefined || prev === e.text) continue;
    ops.push({ k: 'line', lk: 'replace', p: [RAW_CLIPS_FIELD, lineSeg(e.key)], pv: prev, nv: e.text });
  }
}

/** Ops for one top-level field. */
export function diffField(field: string, av: unknown, bv: unknown): LeafOp[] {
  const ops: LeafOp[] = [];
  if (av === bv) return ops;
  const family = fieldFamily(field);
  if (av !== undefined && bv !== undefined) {
    if (family === 'map' && isPlainObject(av) && isPlainObject(bv)) {
      diffObjectFields(ops, [field], av, bv);
      return ops;
    }
    if (family === 'lines') {
      const ae = parseRawClipsText(av);
      const be = parseRawClipsText(bv);
      if (ae && be) {
        diffRawLines(ops, ae, be);
        return ops;
      }
    }
    if (family === 'clips' || family === 'keyed') {
      const as = collectionSlots(field, av);
      const bs = collectionSlots(field, bv);
      if (as && bs) {
        let usable = true;
        if (family === 'clips' && (hasDuplicateClipNumbers(as) || hasDuplicateClipNumbers(bs))) {
          // Duplicated numbers: occ is stable only while the number sequence is unchanged (locked CapCut docs).
          const seqA = as.map((s) => (s.seg as ClipSelector).n).join(',');
          const seqB = bs.map((s) => (s.seg as ClipSelector).n).join(',');
          usable = seqA === seqB;
        }
        if (usable) {
          diffCollection(ops, field, as, bs, (s) => [field, s.seg]);
          return ops;
        }
      }
    }
  }
  pushSetOrDel(ops, [field], av, bv);
  return ops;
}

/**
 * The value an op's path addresses in `doc` (undefined = absent): a top-level value, a map key, a collection
 * element or one of its fields, a rawClipsText entry's text, or a collection's key list for '@order'.
 */
/**
 * A reader of many leaves of one doc: rawClipsText is parsed and each collection's slots are keyed once, however
 * many paths are read (getLeafValue re-parses on every call). The doc must not change while the reader is used.
 */
export function leafReader(doc: AnyObj | undefined | null): (path: Path) => unknown {
  let entries: Map<string, string> | null | undefined;
  let order: string[] | null = null;
  const slotMaps = new Map<string, { order: string[]; byKey: Map<string, any> } | null>();
  return (path: Path) => {
    if (!doc) return undefined;
    const [field, seg, leaf] = path as [string, PathSegment | undefined, unknown];
    const top = doc[field];
    if (path.length === 1) return top;
    if (field === RAW_CLIPS_FIELD) {
      if (entries === undefined) {
        const parsed = parseRawClipsText(top ?? '');
        entries = parsed ? new Map(parsed.map((e) => [e.key, e.text])) : null;
        order = parsed ? parsed.map((e) => segmentKey({ line: e.key })) : null;
      }
      if (!entries) return undefined;
      if (seg === ORDER_SEGMENT) return order ? [...order] : undefined;
      const key = typeof seg === 'object' && seg && 'line' in seg ? (seg as { line: string }).line : undefined;
      return key === undefined ? undefined : entries.get(key);
    }
    const family = fieldFamily(field);
    if (family === 'map') {
      return typeof seg === 'string' && isPlainObject(top) ? top[seg] : undefined;
    }
    if (family === 'clips' || family === 'keyed') {
      let m = slotMaps.get(field);
      if (m === undefined) {
        const slots = collectionSlots(field, top);
        m = slots ? { order: slots.map((s) => s.key), byKey: new Map(slots.map((s) => [s.key, s.value])) } : null;
        slotMaps.set(field, m);
      }
      if (!m) return undefined;
      if (seg === ORDER_SEGMENT) return [...m.order];
      const el = m.byKey.get(segmentKey(seg as PathSegment));
      if (path.length === 2) return el;
      return el && typeof leaf === 'string' ? el[leaf] : undefined;
    }
    return undefined;
  };
}

export function getLeafValue(doc: AnyObj | undefined | null, path: Path): unknown {
  if (!doc) return undefined;
  const [field, seg, leaf] = path as [string, PathSegment | undefined, unknown];
  const top = doc[field];
  if (path.length === 1) return top;
  if (field === RAW_CLIPS_FIELD) {
    const entries = parseRawClipsText(top ?? '');
    if (!entries) return undefined;
    if (seg === ORDER_SEGMENT) return entries.map((e) => segmentKey({ line: e.key }));
    const key = typeof seg === 'object' && seg && 'line' in seg ? (seg as { line: string }).line : undefined;
    return key === undefined ? undefined : entries.find((e) => e.key === key)?.text;
  }
  const family = fieldFamily(field);
  if (family === 'map') {
    return typeof seg === 'string' && isPlainObject(top) ? top[seg] : undefined;
  }
  if (family === 'clips' || family === 'keyed') {
    const slots = collectionSlots(field, top);
    if (!slots) return undefined;
    if (seg === ORDER_SEGMENT) return slots.map((s) => s.key);
    const key = segmentKey(seg as PathSegment);
    const el = slots.find((s) => s.key === key)?.value;
    if (path.length === 2) return el;
    return el && typeof leaf === 'string' ? el[leaf] : undefined;
  }
  return undefined;
}

/** Ops that turn doc `a` into doc `b` (top-level fields in b's key order, then fields only a has). */
export function diffLeaves(a: AnyObj | undefined | null, b: AnyObj | undefined | null): LeafOp[] {
  const ops: LeafOp[] = [];
  const aa = a || {};
  const bb = b || {};
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const k of definedKeys(bb)) {
    keys.push(k);
    seen.add(k);
  }
  for (const k of definedKeys(aa)) if (!seen.has(k)) keys.push(k);
  for (const k of keys) {
    const fieldOps = diffField(k, aa[k], bb[k]);
    for (const op of fieldOps) ops.push(op);
  }
  return ops;
}
