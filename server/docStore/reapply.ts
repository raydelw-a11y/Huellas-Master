/**
 * P2.3 (design/p2.3-design.md §4): a value the stale-echo filter dropped, put back on the CURRENT doc. One op is built
 * for the dropped path (set/del of a field, a map key or an element field; insert or removal of a whole element),
 * applied to the current doc, and turned into the leaf ops from the current doc to the result, which the caller
 * commits as checked ops. Raw-line and order paths are not handled (use restore).
 */
import { applyOps } from '../../src/sync/core/apply';
import { canonicalJson } from '../../src/sync/core/canonical';
import { collectionSlots, diffLeaves, isPlainObject, type LeafOp } from '../../src/sync/core/leaves';
import { isLineSelector, MAP_FIELDS, ORDER_SEGMENT, segmentKey, type Path } from '../../src/sync/core/paths';

export type ReapplyPlan =
  | { ok: true; ops: LeafOp[] }
  | { ok: false; why: 'unsupported' | 'gone' | 'exists' | 'skipped' };

type AnyObj = Record<string, unknown>;

export function reapplyOps(current: AnyObj, p: Path, value: unknown): ReapplyPlan {
  if (!p.length || p.some((s) => isLineSelector(s) || s === ORDER_SEGMENT)) return { ok: false, why: 'unsupported' };
  const [field] = p;
  if (typeof field !== 'string') return { ok: false, why: 'unsupported' };
  let op: LeafOp;
  if (p.length === 1) {
    op = { k: value === undefined ? 'del' : 'set', p, pv: current[field], nv: value };
  } else if (MAP_FIELDS.has(field) && p.length === 2 && typeof p[1] === 'string') {
    const m = current[field];
    const pv = isPlainObject(m) ? (m as AnyObj)[p[1] as string] : undefined;
    op = { k: value === undefined ? 'del' : 'set', p, pv, nv: value };
  } else {
    const slots = collectionSlots(field, current[field]);
    if (!slots || typeof p[1] !== 'object') return { ok: false, why: 'unsupported' };
    const key = segmentKey(p[1]);
    const i = slots.findIndex((s) => s.key === key);
    if (p.length === 2) {
      if (value === undefined) {
        if (i < 0) return { ok: true, ops: [] };
        op = { k: 'remove', p, pv: slots[i].value, after: i > 0 ? slots[i - 1].key : null };
      } else {
        if (i >= 0) return canonicalJson(slots[i].value) === canonicalJson(value) ? { ok: true, ops: [] } : { ok: false, why: 'exists' };
        if (!isPlainObject(value)) return { ok: false, why: 'unsupported' };
        op = { k: 'insert', p, nv: value, after: slots.length ? slots[slots.length - 1].key : null };
      }
    } else if (p.length === 3 && typeof p[2] === 'string') {
      if (i < 0) return { ok: false, why: 'gone' };
      op = { k: value === undefined ? 'del' : 'set', p, pv: slots[i].value[p[2]], nv: value };
    } else {
      return { ok: false, why: 'unsupported' };
    }
  }
  const res = applyOps(current, [op]);
  if (res.skipped.length) return { ok: false, why: 'skipped' };
  return { ok: true, ops: diffLeaves(current, res.doc) };
}
