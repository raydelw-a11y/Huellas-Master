export interface ReconcileSaveDraftInput<T extends { id: string; updatedAt: number }> {
  reqExpId: string;
  reqVersion: number;
  selectedId: string;
  currentVersion: number;
  currentDraft: T | null;
  serverUpdated: T;
}

export interface ReconcileSaveDraftResult<T extends { id: string; updatedAt: number }> {
  draft: T | null;
  dirty: boolean;
  chainAllowed: boolean;
  bumpVersion: boolean;
}

/**
 * Reconciles the local editor draft after a PUT /experiments/:id succeeds.
 * - If nothing changed while saving, replaces the draft with the server copy and allows chained actions.
 * - If the user kept editing the SAME experiment while saving, preserves every edited field,
 *   advances `updatedAt` (avoiding permanent 409 on the next save), keeps `dirty: true`, and stops chained actions.
 * - If the user switched to another experiment, leaves the active draft untouched and stops chained actions.
 */
export function reconcileSaveDraft<T extends { id: string; updatedAt: number }>(
  input: ReconcileSaveDraftInput<T>
): ReconcileSaveDraftResult<T> {
  const { reqExpId, reqVersion, selectedId, currentVersion, currentDraft, serverUpdated } = input;
  if (selectedId === reqExpId && currentVersion === reqVersion) {
    return {
      draft: JSON.parse(JSON.stringify(serverUpdated)),
      dirty: false,
      chainAllowed: true,
      bumpVersion: true,
    };
  }
  if (selectedId === reqExpId && currentDraft && currentDraft.id === reqExpId) {
    return {
      draft: {
        ...currentDraft,
        updatedAt: Math.max(Number(currentDraft.updatedAt || 0), Number(serverUpdated.updatedAt || 0)),
      },
      dirty: true,
      chainAllowed: false,
      bumpVersion: false,
    };
  }
  return {
    draft: currentDraft,
    dirty: true,
    chainAllowed: false,
    bumpVersion: false,
  };
}
