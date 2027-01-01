/**
 * P11 (sync plan — «Cambios exactos en el resto del servidor»):
 * Helper for internal server routes to commit ONLY the exact fields they own via `DocStore.commitDocOps`,
 * instead of reading and rewriting the whole documentaries list with `writeDocumentaries(list)`.
 *
 * - When `liveDocs.storeOn` is true: checks `applyWritesFlag()` / `writesPaused`, applies only `ops` on `docId`,
 *   triggers `afterDirectCommit`, and returns `{ ok, mode: 'exact', rev, notSaved }`.
 * - When `docStore` is off/legacy: delegates to `legacyFallback()` for 100% backwards compatibility.
 */
import { diffLeaves, type LeafOp } from '../../src/sync/core/leaves';
import type { CommitCtx, OpsCommitResult } from './store';

export interface ServerPatchLiveDocs {
  readonly storeOn: boolean;
  readonly store: {
    readonly writesPaused: string | boolean;
    commitDocOps?(
      id: string,
      ops: ReadonlyArray<LeafOp>,
      ctx: CommitCtx,
      opts: { mode: 'checked' | 'force' }
    ): OpsCommitResult;
  } | null;
  applyWritesFlag(opts?: { mainCopies?: 'write' | 'idle' | 'never' }): void;
  afterDirectCommit(result: { status: string } | null | undefined, ctx: CommitCtx): void;
}

export interface ServerPatchResult {
  ok: boolean;
  mode: 'exact' | 'legacy';
  notSaved: boolean;
  noop?: boolean;
  rev?: number;
  reason?: string;
}

export function patchDocFieldsExact(
  liveDocs: ServerPatchLiveDocs,
  docId: string,
  ops: ReadonlyArray<LeafOp>,
  ctx: CommitCtx,
  legacyFallback: () => boolean
): ServerPatchResult {
  if (!docId || !ops.length) {
    return { ok: true, mode: liveDocs.storeOn ? 'exact' : 'legacy', notSaved: false };
  }

  if (liveDocs.storeOn && liveDocs.store && typeof liveDocs.store.commitDocOps === 'function') {
    liveDocs.applyWritesFlag();
    if (liveDocs.store.writesPaused) {
      return { ok: false, mode: 'exact', notSaved: true, reason: 'writes-paused' };
    }
    const res = liveDocs.store.commitDocOps(docId, ops, ctx, { mode: 'force' });
    if (res.status === 'applied') {
      liveDocs.afterDirectCommit(res, ctx);
      return {
        ok: true,
        mode: 'exact',
        notSaved: false,
        noop: false,
        ...(typeof (res as any).rev === 'number' ? { rev: (res as any).rev } : {}),
      };
    }
    if (res.status === 'noop') {
      return {
        ok: true,
        mode: 'exact',
        notSaved: false,
        noop: true,
        ...(typeof (res as any).rev === 'number' ? { rev: (res as any).rev } : {}),
      };
    }
    return { ok: false, mode: 'exact', notSaved: true, reason: res.status };
  }

  const saved = Boolean(legacyFallback());
  return { ok: saved, mode: 'legacy', notSaved: !saved, ...(saved ? {} : { reason: 'legacy-write-failed' }) };
}

/**
 * P11-2/P11-3/P11-6: Computes exact keyed leaf ops for mutations inside `doc.clips` and commits ONLY those
 * changed leaves via `patchDocFieldsExact`, never touching other clips or other fields of the documentary.
 */
export function patchDocClipsDiffExact(
  liveDocs: ServerPatchLiveDocs,
  docId: string,
  beforeClips: ReadonlyArray<any>,
  afterClips: ReadonlyArray<any>,
  ctx: CommitCtx,
  legacyFallback: () => boolean
): ServerPatchResult {
  const ops = diffLeaves({ clips: beforeClips }, { clips: afterClips });
  if (!ops.length) {
    return { ok: true, mode: liveDocs.storeOn ? 'exact' : 'legacy', notSaved: false, noop: true };
  }
  return patchDocFieldsExact(liveDocs, docId, ops, ctx, legacyFallback);
}

/**
 * P11-1: Computes exact leaf ops between `beforeDoc` and `afterDoc` (ignoring `updatedAt`, which DocStore
 * manages automatically) and commits ONLY those changed leaves via `patchDocFieldsExact`.
 */
export function patchDocDiffExact(
  liveDocs: ServerPatchLiveDocs,
  docId: string,
  beforeDoc: Record<string, unknown>,
  afterDoc: Record<string, unknown>,
  ctx: CommitCtx,
  legacyFallback: () => boolean
): ServerPatchResult {
  const ops = diffLeaves(beforeDoc, afterDoc).filter((op) => !(op.p.length === 1 && op.p[0] === 'updatedAt'));
  if (!ops.length) {
    return { ok: true, mode: liveDocs.storeOn ? 'exact' : 'legacy', notSaved: false, noop: true };
  }
  return patchDocFieldsExact(liveDocs, docId, ops, ctx, legacyFallback);
}
