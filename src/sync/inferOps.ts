// Pure client-side op inference from a patch object and provenance tags (Plan §4.3, steps 0-5 & 7).

import { TAGGED_MAPS, srcFor, tagOf, type SrcTag } from './provenance';
import {
  CLIPS_FIELD,
  KEYED_FIELDS,
  ORDER_SEGMENT,
  SERVER_OWNED_TOP,
  isServerOwnedPromptKey,
  segmentKey,
  type ClipSelector,
  type Path,
  type PathSegment,
} from './core/paths';
import { canonicalEqual } from './core/canonical';
import { collectionSlots, isPlainObject, type ElementSlot } from './core/leaves';

export const UNKNOWN: unique symbol = Symbol('huellas.unknown');

export interface InferredOp {
  op: 'set' | 'del' | 'insert' | 'remove' | 'order';
  path: Path;
  prev: unknown | typeof UNKNOWN;
  value?: unknown;
  srcRev: number | null;
}

export interface InferredGroup {
  src: string;
  ops: InferredOp[];
}

export interface InferDiag {
  drop?: 'stand-in' | 'cross-doc' | 'cross-doc-closure';
  carried: number;
  unknownPrev: number;
  untaggedArrays: string[];
  deepCopies: string[];
  massRemovalSuppressed: number;
  closureLagRevs?: number;
  closureStaleMs?: number;
}

export interface InferContext {
  options?: { src?: string; source?: string; allowClearFields?: string[] };
  closureDoc?: Record<string, unknown> | null;
  workingDoc?: Record<string, unknown> | null;
  targetDocId: string;
  chosenDocId?: string;
  now: number;
  replacedAt?: (doc: unknown) => number | undefined;
}

const MASS_REMOVAL_THRESHOLD = 3;

function hasMember(collection: ReadonlySet<string> | readonly string[], key: string): boolean {
  return collection instanceof Set ? collection.has(key) : (collection as readonly string[]).includes(key);
}

function isIgnoredTopKey(key: string): boolean {
  return key.startsWith('_') || hasMember(SERVER_OWNED_TOP, key);
}

function isIgnoredContainerKey(field: string, key: string): boolean {
  if (key.startsWith('_')) return true;
  if (field === 'promptConfig' && isServerOwnedPromptKey(key)) return true;
  return false;
}

function isCollectionField(field: string): boolean {
  return field === CLIPS_FIELD || hasMember(KEYED_FIELDS, field);
}

function isOlderTag(a: SrcTag, b: SrcTag): boolean {
  if (typeof a.ver === 'number' && typeof b.ver === 'number' && a.ver !== b.ver) {
    return a.ver < b.ver;
  }
  return a.rev < b.rev;
}

function pickOldestTag(tags: readonly SrcTag[]): SrcTag | undefined {
  let oldest: SrcTag | undefined;
  for (const t of tags) {
    if (!oldest || isOlderTag(t, oldest)) {
      oldest = t;
    }
  }
  return oldest;
}

function resolveDocTag(srcTag: SrcTag | undefined): SrcTag | undefined {
  if (!srcTag) return undefined;
  if (srcTag.docTag) return srcTag.docTag;
  return isPlainObject(srcTag.view) ? srcTag : undefined;
}

// Step 5: read copy-stamp floor from workingDoc._k.c[container]; never use workingDoc.rev.
function floorFromCopyStamp(
  workingDoc: Record<string, unknown> | null | undefined,
  container: string,
): number | undefined {
  if (!workingDoc) return undefined;
  const k = workingDoc._k;
  if (!isPlainObject(k)) return undefined;
  const c = k.c;
  if (!isPlainObject(c)) return undefined;
  const entry = c[container];
  if (typeof entry === 'number' && Number.isFinite(entry)) return entry;
  if (isPlainObject(entry) && typeof entry.r === 'number' && Number.isFinite(entry.r)) {
    return entry.r;
  }
  return undefined;
}

function collectPatchTags(patch: Record<string, unknown>): SrcTag[] {
  const tags: SrcTag[] = [];
  const rootTag = tagOf(patch);
  if (rootTag) tags.push(rootTag);

  for (const field of Object.keys(patch)) {
    if (isIgnoredTopKey(field)) continue;
    const val = patch[field];
    const fieldTag = tagOf(val);
    if (fieldTag) tags.push(fieldTag);
    if (Array.isArray(val)) {
      for (const el of val) {
        const elTag = tagOf(el);
        if (elTag) tags.push(elTag);
      }
    }
  }
  return tags;
}

function unionKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const seen = new Set<string>(Object.keys(a));
  for (const k of Object.keys(b)) seen.add(k);
  return Array.from(seen);
}

function buildClipSelector(slot: ElementSlot): ClipSelector {
  const seg = slot.seg as ClipSelector;
  const srcId =
    typeof slot.value.id === 'string' && slot.value.id.length > 0 ? slot.value.id : seg.id;
  return {
    n: seg.n,
    ...(seg.occ !== undefined ? { occ: seg.occ } : {}),
    ...(srcId !== undefined ? { id: srcId } : {}),
  };
}

function findMatchingClipSlot(
  slots: readonly ElementSlot[],
  byKey: ReadonlyMap<string, ElementSlot>,
  clipObj: Record<string, unknown>,
  fallbackKey?: string,
): ElementSlot | undefined {
  const num = clipObj.clipNumber;
  const id = typeof clipObj.id === 'string' && clipObj.id.length > 0 ? clipObj.id : undefined;

  if (typeof num === 'number' && id !== undefined) {
    const exact = slots.find((s) => s.value.clipNumber === num && s.value.id === id);
    if (exact) return exact;
  }
  // same number but another id is another clip (a new one in the place of an old one), never a match
  const otherId = (s: ElementSlot) =>
    id !== undefined && typeof s.value.id === 'string' && s.value.id.length > 0 && s.value.id !== id;
  if (fallbackKey !== undefined) {
    const byK = byKey.get(fallbackKey);
    if (byK && !otherId(byK)) return byK;
  }
  if (typeof num === 'number') {
    return slots.find((s) => s.value.clipNumber === num && !otherId(s));
  }
  return undefined;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function inferOps(
  patch: Record<string, unknown> | null | undefined,
  ctx: InferContext,
): { groups: InferredGroup[]; diag: InferDiag } {
  const diag: InferDiag = {
    carried: 0,
    unknownPrev: 0,
    untaggedArrays: [],
    deepCopies: [],
    massRemovalSuppressed: 0,
  };

  const closureDoc = ctx.closureDoc ?? null;
  const workingDoc = ctx.workingDoc ?? null;

  // Step 0: closure staleness & lag diagnostics.
  if (
    closureDoc &&
    workingDoc &&
    closureDoc.id === ctx.targetDocId &&
    workingDoc.id === ctx.targetDocId &&
    typeof closureDoc.rev === 'number' &&
    typeof workingDoc.rev === 'number'
  ) {
    diag.closureLagRevs = workingDoc.rev - closureDoc.rev;
  }
  if (closureDoc && closureDoc !== workingDoc && ctx.replacedAt) {
    const at = ctx.replacedAt(closureDoc);
    if (typeof at === 'number') {
      diag.closureStaleMs = Math.max(0, ctx.now - at);
    }
  }

  if (!patch || !isPlainObject(patch)) {
    return { groups: [], diag };
  }

  // Step 0: binding & cross-doc guards.
  if (ctx.chosenDocId && ctx.targetDocId !== ctx.chosenDocId) {
    diag.drop = 'stand-in';
    return { groups: [], diag };
  }

  const patchTags = collectPatchTags(patch);
  for (const t of patchTags) {
    if (t.docId !== ctx.targetDocId) {
      diag.drop = 'cross-doc';
      return { groups: [], diag };
    }
  }

  if (
    patchTags.length === 0 &&
    closureDoc &&
    typeof closureDoc.id === 'string' &&
    closureDoc.id !== ctx.targetDocId
  ) {
    diag.drop = 'cross-doc-closure';
    return { groups: [], diag };
  }

  const srcTag: SrcTag | undefined =
    patchTags.length > 0
      ? pickOldestTag(patchTags)
      : closureDoc && closureDoc.id === ctx.targetDocId
        ? tagOf(closureDoc)
        : undefined;

  const docTag = resolveDocTag(srcTag);
  const ops: InferredOp[] = [];
  const closureSameDoc = closureDoc && closureDoc.id === ctx.targetDocId ? closureDoc : null;
  const allowClearFields = ctx.options?.allowClearFields ?? [];

  const pushSetOrDel = (
    path: Path,
    val: unknown,
    prev: unknown | typeof UNKNOWN,
    srcRev: number | null,
  ): void => {
    if (prev === UNKNOWN) diag.unknownPrev++;
    if (val === undefined) {
      ops.push({ op: 'del', path, prev, srcRev });
    } else {
      ops.push({ op: 'set', path, prev, value: val, srcRev });
    }
  };

  // Step 3: top-level scalars and whole/lines fields.
  const inferWholeField = (field: string, val: unknown): void => {
    if (docTag && isPlainObject(docTag.view)) {
      if (canonicalEqual(val, docTag.view[field])) {
        diag.carried++;
        return;
      }
    }
    const prev: unknown = docTag && isPlainObject(docTag.work) ? docTag.work[field] : UNKNOWN;
    const srcRev = docTag?.rev ?? floorFromCopyStamp(workingDoc, '@top') ?? null;
    pushSetOrDel([field], val, prev, srcRev);
  };

  // Step 1: tagged plain-object container.
  const inferTaggedObjectContainer = (
    field: string,
    container: Record<string, unknown>,
    tag: SrcTag,
  ): void => {
    if (isPlainObject(tag.view)) {
      const keys = unionKeys(container, tag.view);
      for (const k of keys) {
        if (isIgnoredContainerKey(field, k)) continue;
        if (canonicalEqual(container[k], tag.view[k])) {
          diag.carried++;
          continue;
        }
        const prev: unknown = isPlainObject(tag.work) ? tag.work[k] : UNKNOWN;
        pushSetOrDel([field, k], container[k], prev, tag.rev);
      }
      return;
    }

    for (const k of Object.keys(container)) {
      if (isIgnoredContainerKey(field, k)) continue;
      pushSetOrDel([field, k], container[k], UNKNOWN, tag.rev);
    }
  };

  // Step 2: untagged plain-object container (partial patch; absent keys untouched).
  const inferUntaggedObjectContainer = (
    field: string,
    container: Record<string, unknown>,
  ): void => {
    const hasDocView = docTag !== undefined && isPlainObject(docTag.view);
    const viewContainer =
      hasDocView && isPlainObject(docTag.view[field]) ? docTag.view[field] : undefined;
    const hasDocWork = docTag !== undefined && isPlainObject(docTag.work);
    const workContainer =
      hasDocWork && isPlainObject(docTag.work[field]) ? docTag.work[field] : undefined;
    const srcRev = docTag?.rev ?? floorFromCopyStamp(workingDoc, field) ?? null;

    for (const k of Object.keys(container)) {
      if (isIgnoredContainerKey(field, k)) continue;
      if (hasDocView && canonicalEqual(container[k], viewContainer?.[k])) {
        diag.carried++;
        continue;
      }
      const prev: unknown = hasDocWork ? workContainer?.[k] : UNKNOWN;
      pushSetOrDel([field, k], container[k], prev, srcRev);
    }
  };

  // Step 4: collection arrays (clips and KEYED_FIELDS).
  const inferCollectionArray = (field: string, patchArr: unknown[]): void => {
    const arrTag = tagOf(patchArr);
    const arrAndElTags: SrcTag[] = [];
    if (arrTag) arrAndElTags.push(arrTag);
    for (const el of patchArr) {
      const et = tagOf(el);
      if (et) arrAndElTags.push(et);
    }

    const hasTargetTag = arrAndElTags.some((t) => t.docId === ctx.targetDocId);
    if (!hasTargetTag) {
      diag.untaggedArrays.push(field);
    }

    const patchSlots = collectionSlots(field, patchArr);
    if (patchSlots === null) {
      inferWholeField(field, patchArr);
      return;
    }

    const oldestTag = pickOldestTag(arrAndElTags);

    // Derive sourceArray and workArray strictly from tags (never from closureDoc).
    const fromDocView =
      oldestTag?.docTag && isPlainObject(oldestTag.docTag.view)
        ? oldestTag.docTag.view[field]
        : undefined;
    const fromArrView = arrTag && Array.isArray(arrTag.view) ? arrTag.view : undefined;
    const sourceArray: unknown[] | undefined = Array.isArray(fromDocView)
      ? fromDocView
      : fromArrView;

    const fromDocWork =
      oldestTag?.docTag && isPlainObject(oldestTag.docTag.work)
        ? oldestTag.docTag.work[field]
        : undefined;
    const fromArrWork = arrTag && Array.isArray(arrTag.work) ? arrTag.work : undefined;
    const workArray: unknown[] | undefined = Array.isArray(fromDocWork)
      ? fromDocWork
      : fromArrWork;

    const sourceSlots = sourceArray ? collectionSlots(field, sourceArray) : null;
    const workSlots = workArray ? collectionSlots(field, workArray) : null;

    const sourceByKey = new Map<string, ElementSlot>();
    const sourceByRef = new Map<unknown, ElementSlot>();
    if (sourceSlots) {
      for (const s of sourceSlots) {
        sourceByKey.set(s.key, s);
        sourceByRef.set(s.value, s);
      }
    }

    const workByKey = new Map<string, ElementSlot>();
    if (workSlots) {
      for (const w of workSlots) {
        workByKey.set(w.key, w);
      }
    }

    const matchedSourceKeys = new Set<string>();
    const sharedPatchKeys: string[] = [];
    const seenPatchShared = new Set<string>();
    const recordMatchedSourceKey = (key: string): void => {
      matchedSourceKeys.add(key);
      if (!seenPatchShared.has(key)) {
        seenPatchShared.add(key);
        sharedPatchKeys.push(key);
      }
    };

    const fallbackRev = oldestTag?.rev ?? floorFromCopyStamp(workingDoc, field) ?? null;

    for (const ps of patchSlots) {
      const refSlot = sourceByRef.get(ps.value);
      if (refSlot) {
        recordMatchedSourceKey(refSlot.key);
        diag.carried++;
        continue;
      }

      const et = tagOf(ps.value);
      if (et) {
        let selector: PathSegment = ps.seg;
        let matchedSlot: ElementSlot | undefined;

        if (field === CLIPS_FIELD) {
          if (sourceSlots && isPlainObject(et.view) && typeof et.view.clipNumber === 'number') {
            matchedSlot =
              sourceByRef.get(et.view) ??
              findMatchingClipSlot(sourceSlots, sourceByKey, et.view, ps.key);
            if (matchedSlot) {
              selector = buildClipSelector(matchedSlot);
            }
          } else if (sourceSlots) {
            matchedSlot = sourceByKey.get(ps.key);
            if (matchedSlot) {
              selector = buildClipSelector(matchedSlot);
            }
          }
        } else {
          if (sourceSlots) {
            const viewKey =
              isPlainObject(et.view) && typeof et.view.id === 'string'
                ? segmentKey({ id: et.view.id })
                : undefined;
            matchedSlot = (viewKey ? sourceByKey.get(viewKey) : undefined) ?? sourceByKey.get(ps.key);
          }
          selector = matchedSlot ? matchedSlot.seg : ps.seg;
        }

        if (matchedSlot) {
          recordMatchedSourceKey(matchedSlot.key);
        } else if (sourceByKey.has(ps.key)) {
          recordMatchedSourceKey(ps.key);
        }

        if (isPlainObject(et.view)) {
          const keys = unionKeys(ps.value, et.view);
          for (const k of keys) {
            if (k.startsWith('_')) continue;
            if (canonicalEqual(ps.value[k], et.view[k])) {
              diag.carried++;
              continue;
            }
            const prev: unknown = isPlainObject(et.work) ? et.work[k] : UNKNOWN;
            pushSetOrDel([field, selector, k], ps.value[k], prev, et.rev);
          }
        } else {
          for (const k of Object.keys(ps.value)) {
            if (k.startsWith('_')) continue;
            pushSetOrDel([field, selector, k], ps.value[k], UNKNOWN, et.rev);
          }
        }
        continue;
      }

      // Untagged element: match against sourceSlots if available.
      let srcSlot: ElementSlot | undefined;
      if (sourceSlots) {
        srcSlot =
          field === CLIPS_FIELD
            ? findMatchingClipSlot(sourceSlots, sourceByKey, ps.value, ps.key)
            : sourceByKey.get(ps.key);
      }

      if (srcSlot) {
        recordMatchedSourceKey(srcSlot.key);
        const selector: PathSegment =
          field === CLIPS_FIELD ? buildClipSelector(srcSlot) : srcSlot.seg;
        const workSlot = workSlots
          ? field === CLIPS_FIELD
            ? findMatchingClipSlot(workSlots, workByKey, srcSlot.value, srcSlot.key)
            : workByKey.get(srcSlot.key)
          : undefined;
        const workEl = workSlot?.value;

        for (const k of Object.keys(ps.value)) {
          if (k.startsWith('_')) continue;
          if (canonicalEqual(ps.value[k], srcSlot.value[k])) {
            diag.carried++;
            continue;
          }
          const prev: unknown = workEl ? workEl[k] : UNKNOWN;
          pushSetOrDel([field, selector, k], ps.value[k], prev, fallbackRev);
        }
      } else {
        ops.push({
          op: 'insert',
          path: [field, ps.seg],
          prev: undefined,
          value: ps.value,
          srcRev: fallbackRev,
        });
      }
    }

    // Removals and order: only when sourceSlots came from tags.
    if (sourceSlots) {
      const removed = sourceSlots.filter((s) => !matchedSourceKeys.has(s.key));
      if (removed.length > MASS_REMOVAL_THRESHOLD && !allowClearFields.includes(field)) {
        diag.massRemovalSuppressed += removed.length;
      } else {
        for (const s of removed) {
          const workSlot = workSlots
            ? field === CLIPS_FIELD
              ? findMatchingClipSlot(workSlots, workByKey, s.value, s.key)
              : workByKey.get(s.key)
            : undefined;
          const prev: unknown = workSlot ? workSlot.value : UNKNOWN;
          if (prev === UNKNOWN) diag.unknownPrev++;
          ops.push({
            op: 'remove',
            path: [field, field === CLIPS_FIELD ? buildClipSelector(s) : s.seg],
            prev,
            srcRev: oldestTag?.rev ?? null,
          });
        }
      }

      const sharedSourceKeys = sourceSlots
        .filter((s) => matchedSourceKeys.has(s.key))
        .map((s) => s.key);
      if (!arraysEqual(sharedSourceKeys, sharedPatchKeys)) {
        ops.push({
          op: 'order',
          path: [field, ORDER_SEGMENT],
          prev: sharedSourceKeys,
          value: sharedPatchKeys,
          srcRev: oldestTag?.rev ?? null,
        });
      }
    }
  };

  for (const field of Object.keys(patch)) {
    if (isIgnoredTopKey(field)) continue;
    const val = patch[field];

    // Deep-copy diagnostic for untagged containers matching closureDoc.
    if (closureSameDoc && (isPlainObject(val) || Array.isArray(val))) {
      const ownTag = tagOf(val);
      const anyElTag = Array.isArray(val) && val.some((el) => tagOf(el) !== undefined);
      const nonEmpty = Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0;
      if (!ownTag && !anyElTag && nonEmpty && field in closureSameDoc && canonicalEqual(val, closureSameDoc[field])) {
        diag.deepCopies.push(field);
      }
    }

    if (isCollectionField(field) && Array.isArray(val)) {
      inferCollectionArray(field, val);
      continue;
    }

    if (isPlainObject(val)) {
      const containerTag = tagOf(val);
      if (containerTag) {
        inferTaggedObjectContainer(field, val, containerTag);
        continue;
      }
      if (hasMember(TAGGED_MAPS, field)) {
        inferUntaggedObjectContainer(field, val);
        continue;
      }
    }

    inferWholeField(field, val);
  }

  if (ops.length === 0) {
    return { groups: [], diag };
  }

  return {
    groups: [{ src: srcFor(ctx.options), ops }],
    diag,
  };
}
