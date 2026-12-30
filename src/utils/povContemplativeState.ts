/**
 * Pure state-reconciliation helpers for `PovContemplativePanel.tsx` (tested directly in `tests/povContemplative.test.ts`):
 * 1. Discards responses from another documentary or superseded loads.
 * 2. Never replaces a dirty draft or its original `baseVersion` during background polls.
 * 3. Preserves edits typed while a save request is in flight (bumps only `draftBaseVersion`).
 */

export interface ContemplativeDraftSnapshot<T> {
  draft: T | null;
  draftDocId: string;
  draftBaseVersion: number;
  dirty: boolean;
}

export function reconcileContemplativeLoad<T extends { version?: number }>(params: {
  activeDocId: string;
  reqDocId: string;
  responseDocId?: string;
  reqSeq: number;
  latestSeq: number;
  current: ContemplativeDraftSnapshot<T>;
  incomingRecipe: T | null;
}): { accept: boolean; next?: ContemplativeDraftSnapshot<T> } {
  if (params.activeDocId !== params.reqDocId) return { accept: false };
  if (params.reqSeq !== params.latestSeq) return { accept: false };
  if (params.responseDocId && params.responseDocId !== params.reqDocId) return { accept: false };
  if (params.current.dirty) {
    // Keep both the dirty draft AND its original baseVersion untouched so stale saves still hit 409!
    return { accept: true, next: params.current };
  }
  return {
    accept: true,
    next: {
      draft: params.incomingRecipe,
      draftDocId: params.reqDocId,
      draftBaseVersion: Number(params.incomingRecipe?.version) || 0,
      dirty: false,
    },
  };
}

export function reconcileContemplativeSave<T extends { version?: number }>(params: {
  activeDocId: string;
  reqDocId: string;
  responseDocId?: string;
  sentEpoch: number;
  currentEpoch: number;
  sentBaseVersion: number;
  currentDraft: T | null;
  savedRecipe: T | null;
}): { accept: boolean; next?: ContemplativeDraftSnapshot<T>; preservedNewerEdits: boolean } {
  if (params.activeDocId !== params.reqDocId) return { accept: false, preservedNewerEdits: false };
  if (params.responseDocId && params.responseDocId !== params.reqDocId) return { accept: false, preservedNewerEdits: false };
  const savedVersion = Number(params.savedRecipe?.version) || params.sentBaseVersion + 1;
  if (params.currentEpoch !== params.sentEpoch) {
    // User typed more changes while the save was in flight: keep their newer draft & stay dirty!
    return {
      accept: true,
      preservedNewerEdits: true,
      next: {
        draft: params.currentDraft,
        draftDocId: params.reqDocId,
        draftBaseVersion: savedVersion,
        dirty: true,
      },
    };
  }
  return {
    accept: true,
    preservedNewerEdits: false,
    next: {
      draft: params.savedRecipe,
      draftDocId: params.reqDocId,
      draftBaseVersion: savedVersion,
      dirty: false,
    },
  };
}
