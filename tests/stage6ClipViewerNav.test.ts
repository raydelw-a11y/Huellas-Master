// Unit tests for Stage 6 per-clip viewer quick filters ("Por revisar" / "Todos") and filtered prev/next navigation.
// Run: npx tsx --test tests/stage6ClipViewerNav.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFilteredClipIndexMap,
  computeStage6QuickFilterCounts,
  findNearestClipNumberInList,
  getAdjacentFilteredClip,
  getBatchForClipInList,
} from '../src/utils/stage6ClipViewerNav';

type MockClip = { clipNumber: number; reviewedForEditor?: boolean; created: boolean };

const SAMPLE_CLIPS: MockClip[] = [
  { clipNumber: 1, reviewedForEditor: true, created: true },
  { clipNumber: 2, reviewedForEditor: false, created: true },
  { clipNumber: 3, reviewedForEditor: true, created: true },
  { clipNumber: 4, reviewedForEditor: false, created: false }, // not created yet
  { clipNumber: 5, reviewedForEditor: false, created: true },
  { clipNumber: 6, reviewedForEditor: false, created: true },
];

test('computeStage6QuickFilterCounts reuses isCreated && !reviewedForEditor without mutating clips', () => {
  const snapshot = JSON.stringify(SAMPLE_CLIPS);
  const counts = computeStage6QuickFilterCounts(SAMPLE_CLIPS, (c) => c.created);
  assert.deepEqual(counts, { allCount: 6, pendingReviewCount: 3 });
  assert.equal(JSON.stringify(SAMPLE_CLIPS), snapshot, 'must never mutate any clip');
});

test('getAdjacentFilteredClip traverses ONLY the filtered list with no wrap-around (including O(1) indexMap)', () => {
  const pending = SAMPLE_CLIPS.filter((c) => c.created && !c.reviewedForEditor); // [2, 5, 6]
  const pendingMap = buildFilteredClipIndexMap(pending);
  assert.equal(getAdjacentFilteredClip(pending, 2, -1, pendingMap), null);
  assert.equal(getAdjacentFilteredClip(pending, 2, 1, pendingMap)?.clipNumber, 5);
  assert.equal(getAdjacentFilteredClip(pending, 5, -1, pendingMap)?.clipNumber, 2);
  assert.equal(getAdjacentFilteredClip(pending, 5, 1, pendingMap)?.clipNumber, 6);
  assert.equal(getAdjacentFilteredClip(pending, 6, 1, pendingMap), null);
  // Clip 3 is reviewed, so absent from pending list
  assert.equal(getAdjacentFilteredClip(pending, 3, 1, pendingMap), null);
  // Inside "Todos", clip 3 moves cleanly to 2 / 4
  const allMap = buildFilteredClipIndexMap(SAMPLE_CLIPS);
  assert.equal(getAdjacentFilteredClip(SAMPLE_CLIPS, 3, -1, allMap)?.clipNumber, 2);
  assert.equal(getAdjacentFilteredClip(SAMPLE_CLIPS, 3, 1, allMap)?.clipNumber, 4);
});

test('getBatchForClipInList jumps directly to target batch without forcing all-clips render', () => {
  const list = Array.from({ length: 25 }, (_, i) => ({ clipNumber: (i + 1) * 2 }));
  assert.equal(getBatchForClipInList(list, 2, 10, 0), 0); // "Todos los lotes" stays 0
  assert.equal(getBatchForClipInList(list, 2, 10, 2), 1);
  assert.equal(getBatchForClipInList(list, 22, 10, 1), 2);
  assert.equal(getBatchForClipInList(list, 50, 10, 1), 3);
  assert.equal(getBatchForClipInList(list, 999, 10, 1), 0);
});

test('findNearestClipNumberInList keeps next unreviewed clip or falls back cleanly', () => {
  const pending = SAMPLE_CLIPS.filter((c) => c.created && !c.reviewedForEditor); // [2, 5, 6]
  assert.equal(findNearestClipNumberInList(pending, 1), 2);
  assert.equal(findNearestClipNumberInList(pending, 3), 5);
  assert.equal(findNearestClipNumberInList(pending, 5), 5);
  assert.equal(findNearestClipNumberInList(pending, 9), 6);
  assert.equal(findNearestClipNumberInList([], 3), null);
});

test('App.tsx wires per-clip viewer filters and prev/next strictly without auto-marking reviewedForEditor', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.match(src, /stage6-viewer-filter-pending-\$\{clip\.clipNumber\}/);
  assert.match(src, /stage6-viewer-filter-all-\$\{clip\.clipNumber\}/);
  assert.match(src, /stage6-viewer-prev-\$\{clip\.clipNumber\}/);
  assert.match(src, /stage6-viewer-next-\$\{clip\.clipNumber\}/);
  assert.match(src, /Por revisar \(\{viewerPendingReviewCount\}\)/);
  assert.match(src, /Todos \(\{viewerAllCount\}\)/);
  assert.match(src, /getAdjacentFilteredClip\(\s*statusFilteredClips/);
  assert.match(src, /computeStage6QuickFilterCounts\(allDocClips, isCardCreated\)/);
  assert.match(src, /buildFilteredClipIndexMap\(statusFilteredClips\)/);
  assert.match(src, /pendingStage6ViewerScrollRef\.current/);
  assert.match(src, /aria-label=\{prevAria\}/);
  assert.match(src, /aria-label=\{nextAria\}/);

  // Confirm filter/nav helper blocks do not mutate reviewedForEditor
  const startIdx = src.indexOf('const handleViewerQuickFilterChange =');
  const endIdx = src.indexOf('return (', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'helper block must exist');
  const helperBlock = src.slice(startIdx, endIdx);
  assert.doesNotMatch(helperBlock, /reviewedForEditor\s*:/, 'filter/nav helpers must never mark clips');
  assert.doesNotMatch(helperBlock, /updateActiveDoc\(/, 'filter/nav helpers must never save mutations');
});

test('computeStage6QuickFilterCounts includes remade-after-review and problem-flagged clips in pendingReviewCount', () => {
  const clips = [
    { clipNumber: 1, reviewedForEditor: true, reviewedUpdatedAt: 2000, videoSavedAt: 1000, created: true }, // clean reviewed
    { clipNumber: 2, reviewedForEditor: false, created: true }, // unreviewed
    { clipNumber: 3, reviewedForEditor: true, reviewedUpdatedAt: 1000, videoSavedAt: 2000, created: true }, // remade after review
    { clipNumber: 4, reviewedForEditor: true, reviewedUpdatedAt: 2000, videoSavedAt: 1000, videoAuditStatus: 'warning', created: false }, // problem without replacement
  ];
  const counts = computeStage6QuickFilterCounts(clips, (c) => c.created);
  assert.equal(counts.allCount, 4);
  assert.equal(counts.pendingReviewCount, 3, 'unreviewed + remade-after-review + problem-flagged must all count in Por Revisar');
});
