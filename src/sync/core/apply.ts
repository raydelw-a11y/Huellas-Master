/**
 * Applying and undoing leaf ops (sync plan §2.4, §3.3). Pure; shared.
 *
 * `applyOps(doc, ops)` never mutates its input (copy-on-write). An op that cannot apply to the given doc (its
 * element is gone, its key is taken, rawClipsText cannot be parsed) is returned in `skipped` and changes nothing:
 * the legacy commit logs those as `would-conflict`, and `apply(a, diffLeaves(a, b))` never skips.
 *
 * `invertOps(ops)` gives the ops that undo `ops` (exact undo, `docAtRev`).
 * `alignKeyOrder(value, template)` orders object keys like a template (the writer's own object), so a legacy
 * whole-doc write that met no concurrent change serializes byte-identically to what the writer sent.
 */
import { canonicalJson } from './canonical';
import { RAW_CLIPS_FIELD, fieldFamily, isLineSelector, segmentKey } from './paths';
import { collectionSlots, isPlainObject, type ElementSlot, type LeafOp } from './leaves';
import { HEADER_KEY, joinRawClipsText, parseRawClipsText, type RawLineEntry } from './rawLines';

type AnyObj = Record<string, unknown>;

export interface ApplyResult<T> {
  doc: T;
  applied: LeafOp[];
  skipped: Array<{ op: LeafOp; reason: string }>;
}

class Cow {
  private owned = new WeakSet<object>();
  own<T extends object>(v: T): T {
    if (this.owned.has(v)) return v;
    const copy = (Array.isArray(v) ? [...v] : { ...(v as object) }) as T;
    this.owned.add(copy);
    return copy;
  }
  fresh<T extends object>(v: T): T {
    this.owned.add(v);
    return v;
  }
}

function insertAfter<T>(list: T[], keys: string[], key: string, item: T, after: string | null | undefined) {
  let at: number;
  if (after === null || after === undefined) at = 0;
  else {
    const idx = keys.indexOf(after);
    at = idx === -1 ? list.length : idx + 1;
  }
  list.splice(at, 0, item);
  keys.splice(at, 0, key);
}

function reorderByKeys<T>(list: T[], keys: string[], order: string[]): T[] {
  const pos = new Map(order.map((k, i) => [k, i]));
  const listed: Array<[number, T]> = [];
  const rest: T[] = [];
  list.forEach((item, i) => {
    const p = pos.get(keys[i]);
    if (p === undefined) rest.push(item);
    else listed.push([p, item]);
  });
  listed.sort((x, y) => x[0] - y[0]);
  return [...listed.map((x) => x[1]), ...rest];
}

const HEADER_SEGMENT_KEY = segmentKey({ line: HEADER_KEY });

/** What a line op does: its explicit kind, else (older journal lines) inferred from the values present. */
export function lineOpKind(op: LeafOp): 'insert' | 'delete' | 'replace' {
  if (op.lk) return op.lk;
  if (op.nv === undefined) return 'delete';
  if (op.pv === undefined) return 'insert';
  return 'replace';
}

function slotsOf(field: string, arr: unknown[]): ElementSlot[] | null {
  return collectionSlots(field, arr);
}

export function applyOps<T extends AnyObj>(doc: T, ops: ReadonlyArray<LeafOp>): ApplyResult<T> {
  const cow = new Cow();
  let root = cow.own(doc) as AnyObj;
  const applied: LeafOp[] = [];
  const skipped: Array<{ op: LeafOp; reason: string }> = [];
  // Parsed rawClipsText entries while ops on it run (joined back at the end).
  let lines: RawLineEntry[] | null = null;
  /** segment keys of `lines`, kept in step with it (never recomputed per op: 600 line ops stay linear) */
  let lineKeys: string[] = [];
  let linesBroken = false;

  const flushLines = () => {
    if (lines) {
      // Every entry but the last ends with '\n', so the next label stays at the start of its line (a merged insert
      // after an entry that was last, without a newline, would otherwise glue onto it). Never changes a text that
      // came from a parse, where this always holds.
      for (let i = 0; i < lines.length - 1; i++) {
        if (lines[i].text && !lines[i].text.endsWith('\n')) lines[i] = { ...lines[i], text: `${lines[i].text}\n` };
      }
      root[RAW_CLIPS_FIELD] = joinRawClipsText(lines);
      lines = null;
    }
  };

  for (const op of ops) {
    const [field, seg, leaf] = op.p as [string, unknown, unknown];
    if (typeof field !== 'string' || !field) {
      skipped.push({ op, reason: 'bad-path' });
      continue;
    }
    // An op that sets a value whose bytes compaction dropped cannot be applied (never sets `undefined`).
    if ((op.k === 'set' || op.k === 'insert' || op.k === 'order') && op.nv === undefined) {
      skipped.push({ op, reason: 'value-dropped' });
      continue;
    }

    // rawClipsText line ops and their order.
    if (field === RAW_CLIPS_FIELD && op.p.length === 2 && (op.k === 'line' || op.k === 'order')) {
      if (!lines && !linesBroken) {
        const parsed = parseRawClipsText(root[RAW_CLIPS_FIELD] ?? '');
        if (parsed) {
          lines = parsed.map((e) => ({ ...e }));
          lineKeys = lines.map((e) => segmentKey({ line: e.key }));
        } else linesBroken = true;
      }
      if (!lines) {
        skipped.push({ op, reason: 'raw-unparsable' });
        continue;
      }
      if (op.k === 'order') {
        const order = Array.isArray(op.nv) ? (op.nv as string[]) : [];
        lines = reorderByKeys(lines, lineKeys, order);
        lineKeys = lines.map((e) => segmentKey({ line: e.key }));
        applied.push(op);
        continue;
      }
      if (!isLineSelector(seg as any)) {
        skipped.push({ op, reason: 'bad-path' });
        continue;
      }
      const lineKey = (seg as { line: string }).line;
      const k = segmentKey({ line: lineKey });
      const idx = lineKeys.indexOf(k);
      const kind = lineOpKind(op);
      if (kind === 'delete') {
        if (idx === -1) {
          skipped.push({ op, reason: 'missing' });
          continue;
        }
        lines.splice(idx, 1);
        lineKeys.splice(idx, 1);
      } else {
        if (op.nv === undefined) {
          // The new text was dropped (compaction): the op cannot be replayed.
          skipped.push({ op, reason: 'value-dropped' });
          continue;
        }
        if (kind === 'insert') {
          if (idx !== -1) {
            skipped.push({ op, reason: 'exists' });
            continue;
          }
          // A line never goes before the header: no known predecessor means right after it.
          const after = op.after ?? (lineKeys[0] === HEADER_SEGMENT_KEY ? HEADER_SEGMENT_KEY : null);
          insertAfter(lines, lineKeys, k, { key: lineKey, text: String(op.nv) }, after);
        } else {
          if (idx === -1) {
            skipped.push({ op, reason: 'missing' });
            continue;
          }
          lines[idx] = { key: lineKey, text: String(op.nv) };
        }
      }
      applied.push(op);
      continue;
    }
    if (field === RAW_CLIPS_FIELD) {
      // A whole-field op on rawClipsText ends any line editing in progress.
      flushLines();
      linesBroken = false;
    }

    // Top-level whole value.
    if (op.p.length === 1) {
      if (op.k === 'set') root[field] = op.nv;
      else if (op.k === 'del') delete root[field];
      else {
        skipped.push({ op, reason: 'bad-kind' });
        continue;
      }
      applied.push(op);
      continue;
    }

    const family = fieldFamily(field);

    // Map key: [field, key].
    if (family === 'map' && op.p.length === 2 && typeof seg === 'string' && (op.k === 'set' || op.k === 'del')) {
      const cur = root[field];
      if (op.k === 'del') {
        if (!isPlainObject(cur) || !(seg in cur)) {
          skipped.push({ op, reason: 'missing' });
          continue;
        }
        const next = cow.own(cur);
        delete next[seg];
        root[field] = next;
      } else {
        const next = isPlainObject(cur) ? cow.own(cur) : cow.fresh({} as AnyObj);
        next[seg] = op.nv;
        root[field] = next;
      }
      applied.push(op);
      continue;
    }

    // Collections: [field, elementSeg] insert/remove, [field, '@order'] order, [field, elementSeg, key] set/del.
    if (family !== 'clips' && family !== 'keyed') {
      skipped.push({ op, reason: 'bad-path' });
      continue;
    }
    let curArr = root[field];
    if (curArr === undefined && op.k === 'insert') {
      curArr = cow.fresh([] as unknown[]);
      root[field] = curArr;
    }
    if (!Array.isArray(curArr)) {
      skipped.push({ op, reason: 'not-a-collection' });
      continue;
    }
    const arr = cow.own(curArr as unknown[]);
    root[field] = arr;
    const slots = slotsOf(field, arr);
    if (!slots) {
      skipped.push({ op, reason: 'collection-unkeyed' });
      continue;
    }
    const keys = slots.map((s) => s.key);

    if (op.k === 'order') {
      const order = Array.isArray(op.nv) ? (op.nv as string[]) : [];
      root[field] = cow.fresh(reorderByKeys(arr, keys, order));
      applied.push(op);
      continue;
    }
    const elKey = segmentKey(seg as any);
    const idx = keys.indexOf(elKey);
    if (op.k === 'insert') {
      if (idx !== -1) {
        skipped.push({ op, reason: 'exists' });
        continue;
      }
      insertAfter(arr, keys, elKey, op.nv, op.after);
      applied.push(op);
      continue;
    }
    if (op.k === 'remove') {
      if (idx === -1) {
        skipped.push({ op, reason: 'missing' });
        continue;
      }
      arr.splice(idx, 1);
      applied.push(op);
      continue;
    }
    if ((op.k === 'set' || op.k === 'del') && op.p.length === 3 && typeof leaf === 'string') {
      if (idx === -1) {
        skipped.push({ op, reason: 'missing-element' });
        continue;
      }
      const el = cow.own(arr[idx] as AnyObj);
      if (op.k === 'del') delete el[leaf];
      else el[leaf] = op.nv;
      arr[idx] = el;
      applied.push(op);
      continue;
    }
    skipped.push({ op, reason: 'bad-path' });
  }
  flushLines();
  return { doc: root as T, applied, skipped };
}

/** The ops that undo `ops` (applied to the result of `ops`, they give back the original). */
export function invertOps(ops: ReadonlyArray<LeafOp>): LeafOp[] {
  const out: LeafOp[] = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    switch (op.k) {
      case 'set':
        out.push(op.pv === undefined ? { k: 'del', p: op.p, pv: op.nv } : { k: 'set', p: op.p, pv: op.nv, nv: op.pv });
        break;
      case 'del':
        out.push({ k: 'set', p: op.p, nv: op.pv });
        break;
      case 'insert':
        out.push({ k: 'remove', p: op.p, pv: op.nv, after: op.after });
        break;
      case 'remove':
        out.push({ k: 'insert', p: op.p, nv: op.pv, after: op.after });
        break;
      case 'order':
        out.push({ k: 'order', p: op.p, pv: op.nv, nv: op.pv });
        break;
      case 'line': {
        const kind = lineOpKind(op);
        const lk = kind === 'insert' ? 'delete' : kind === 'delete' ? 'insert' : 'replace';
        out.push({ k: 'line', lk, p: op.p, pv: op.nv, nv: op.pv, after: op.after });
        break;
      }
    }
  }
  return out;
}

/**
 * The value with object keys in the template's order (keys the template lacks keep their order, after).
 * Collections are matched by slot key, other arrays by index. Values are not changed, only key order.
 */
export function alignKeyOrder<T>(doc: T, template: unknown): T {
  return alignObject(doc, template, true);
}

function alignObject<T>(value: T, template: unknown, isDoc: boolean): T {
  if (!isPlainObject(value) || !isPlainObject(template)) return value;
  const vKeys = Object.keys(value);
  const tKeys = Object.keys(template).filter((k) => k in value);
  const rest = vKeys.filter((k) => !(k in template));
  const order = [...tKeys, ...rest];
  let changed = order.some((k, i) => k !== vKeys[i]);
  const out: AnyObj = {};
  for (const k of order) {
    const v = (value as AnyObj)[k];
    const t = (template as AnyObj)[k];
    const aligned = Array.isArray(v) ? alignArray(v, t, isDoc ? k : undefined) : alignObject(v, t, false);
    if (aligned !== v) changed = true;
    out[k] = aligned;
  }
  return (changed ? out : value) as T;
}

function alignArray<T extends unknown[]>(value: T, template: unknown, field: string | undefined): T {
  if (!Array.isArray(template)) return value;
  let tByKey: Map<string, unknown> | null = null;
  let vSlots: ElementSlot[] | null = null;
  if (field && (fieldFamily(field) === 'clips' || fieldFamily(field) === 'keyed')) {
    vSlots = collectionSlots(field, value);
    const tSlots = collectionSlots(field, template);
    if (vSlots && tSlots) tByKey = new Map(tSlots.map((s) => [s.key, s.value]));
  }
  let changed = false;
  const out = value.map((item, i) => {
    const t = tByKey && vSlots ? tByKey.get(vSlots[i].key) : template[i];
    if (t === undefined) return item;
    const aligned = Array.isArray(item) ? alignArray(item, t, undefined) : alignObject(item, t, false);
    if (aligned !== item) changed = true;
    return aligned;
  });
  return (changed ? out : value) as T;
}

/** True when two docs are equal as canonical JSON. */
export function sameDoc(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
