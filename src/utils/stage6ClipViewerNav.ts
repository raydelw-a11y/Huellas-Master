import {
  hasClipReviewProblem,
  matchesPorRevisarFilter,
  type ClipReviewFilterLike,
} from './clipReviewFilter';

export type Stage6ViewerQuickFilter = 'SIN_REVISAR' | 'ALL';

export interface Stage6ClipLike extends ClipReviewFilterLike {
  clipNumber: number;
  reviewedForEditor?: boolean;
}

/**
 * Counts clips for the per-clip viewer quick filters ("Por revisar" / "Todos").
 * Uses the unified `matchesPorRevisarFilter` semantics (including remade clips and problem-flagged clips)
 * and never mutates any clip.
 */
export function computeStage6QuickFilterCounts<T extends Stage6ClipLike>(
  clips: T[],
  isCreated: (clip: T) => boolean
): { allCount: number; pendingReviewCount: number } {
  let pendingReviewCount = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if (matchesPorRevisarFilter(c, isCreated(c), hasClipReviewProblem(c))) {
      pendingReviewCount += 1;
    }
  }
  return {
    allCount: clips.length,
    pendingReviewCount,
  };
}

/** Builds an `O(1)` lookup map (`clipNumber -> index`) for `filteredClips`. */
export function buildFilteredClipIndexMap(filteredClips: Array<{ clipNumber: number }>): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i < filteredClips.length; i++) {
    const num = Number(filteredClips[i].clipNumber);
    if (!map.has(num)) map.set(num, i);
  }
  return map;
}

/**
 * Returns the previous (`-1`) or next (`+1`) clip strictly inside `filteredClips`.
 * No wrap-around; returns `null` at boundaries or if `currentClipNumber` is absent.
 * Pass `indexMap` (from `buildFilteredClipIndexMap`) for `O(1)` lookup across 250–380 clips.
 */
export function getAdjacentFilteredClip<T extends { clipNumber: number }>(
  filteredClips: T[],
  currentClipNumber: number,
  direction: -1 | 1,
  indexMap?: Map<number, number>
): T | null {
  const targetNum = Number(currentClipNumber);
  const idx = indexMap
    ? (indexMap.get(targetNum) ?? -1)
    : filteredClips.findIndex((c) => Number(c.clipNumber) === targetNum);
  if (idx < 0) return null;
  const nextIdx = idx + direction;
  if (nextIdx < 0 || nextIdx >= filteredClips.length) return null;
  return filteredClips[nextIdx];
}

/**
 * Picks the clip to keep in view after switching filter (e.g. from a reviewed clip
 * into "Por revisar"): returns the first clip with `clipNumber >= referenceClipNumber`,
 * or falls back to the last clip in `filteredClips`, or `null` when empty.
 */
export function findNearestClipNumberInList(
  filteredClips: Array<{ clipNumber: number }>,
  referenceClipNumber: number
): number | null {
  if (!filteredClips.length) return null;
  const refNum = Number(referenceClipNumber);
  const ahead = filteredClips.find((c) => Number(c.clipNumber) >= refNum);
  return Number((ahead ?? filteredClips[filteredClips.length - 1]).clipNumber);
}

/**
 * Returns the 1-indexed batch number containing `clipNumber` inside `filteredClips`
 * (or `0` when `batchSize <= 0` or `currentBatchFilter === 0` "Todos los lotes").
 */
export function getBatchForClipInList(
  filteredClips: Array<{ clipNumber: number }>,
  clipNumber: number,
  batchSize: number,
  currentBatchFilter: number
): number {
  if (currentBatchFilter === 0 || batchSize <= 0) return 0;
  const idx = filteredClips.findIndex((c) => Number(c.clipNumber) === Number(clipNumber));
  if (idx < 0) return 0;
  return Math.floor(idx / batchSize) + 1;
}
