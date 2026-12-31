import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeDocGraphics,
  assignNameTagSlots,
  nameTagStillDurationSec,
  nameTagMinTotalDurationSec,
  NAME_TAG_MIN_STILL_SEC,
  type NameTagGraphic,
} from '../src/utils/docGraphics';
import { mapGraphicToClip } from '../src/utils/viralGraphics';
import {
  computeNextClipReviewToggle,
  hasClipReviewProblem,
  isClipEffectivelyReviewed,
  matchesPorRevisarFilter,
} from '../src/utils/clipReviewFilter';
import { getClipReviewBadgeState } from '../src/utils/clipReviewStatus';

test('sanitizeDocGraphics guarantees >= 4.0s exact still time (rounded UP) on name_tag cards and prevents overlap', () => {
  const input = [
    { id: 't1', kind: 'name_tag', startSec: 47.98, durationSec: 3.9, name: 'Anne Bonny', role: 'Pirate, Nassau' },
    { id: 't2', kind: 'name_tag', startSec: 49.05, durationSec: 2.9, name: 'Mary Read', role: 'Pirate, Nassau' },
    { id: 't3', kind: 'name_tag', startSec: 338.4, durationSec: 3.5, name: 'Dorothy Thomas', role: 'Witness, Jamaica' },
    { id: 't4', kind: 'name_tag', startSec: 1046.6, durationSec: 3.9, name: 'Benjamin Hornigold', role: 'Captain, Nassau' },
    { id: 't5', kind: 'name_tag', startSec: 1200, durationSec: 3.0, name: 'AB', role: '' },
  ];
  const out = assignNameTagSlots(sanitizeDocGraphics(input)) as NameTagGraphic[];
  assert.equal(out.length, 5);
  for (const g of out) {
    const still = nameTagStillDurationSec(g);
    assert.ok(still >= NAME_TAG_MIN_STILL_SEC, `${g.name} still time ${still}s must be >= ${NAME_TAG_MIN_STILL_SEC}s (zero tolerance)`);
  }
  assert.notEqual(out[0].slot?.side, out[1].slot?.side, 'overlapping name tags must take opposite sides');
});

test('mapGraphicToClip in 9:16 verticals preserves >= 4.0s still time on name_tag and skips when clip has no room', () => {
  const tag: NameTagGraphic = {
    id: 'vt1',
    kind: 'name_tag',
    startSec: 10,
    durationSec: 3.5,
    name: 'Dorothy Thomas',
    role: 'Witness, Jamaica',
  };
  const minTotal = nameTagMinTotalDurationSec(tag);
  const okRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 28, dur: 20 }], 20);
  assert.ok(!('skip' in okRes), 'must keep name_tag when clip has room');
  if (!('skip' in okRes)) {
    assert.ok(okRes.durationSec >= minTotal, `vertical name_tag duration ${okRes.durationSec}s must be >= ${minTotal}s`);
  }
  const shortRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 13.7, dur: 5.7 }], 5.7);
  assert.deepEqual(shortRes, { skip: 'ends_after' });
});

test('clipReviewFilter & getClipReviewBadgeState send pre-today remade clips and problem-flagged clips to Por Revisar without showing Revisado badge', () => {
  // 1) Remade BEFORE today: reviewedForEditor stayed true, but videoSavedAt > reviewedUpdatedAt -> Por Revisar + NOT Revisado badge!
  const remadeBeforeToday = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798348118467,
    videoSavedAt: 1798438598508,
    videoReady: true,
  };
  assert.equal(isClipEffectivelyReviewed(remadeBeforeToday), false);
  assert.equal(matchesPorRevisarFilter(remadeBeforeToday, true, false), true);
  assert.notEqual(getClipReviewBadgeState(remadeBeforeToday).kind, 'approved');

  // 2) Flagged with a problem WITHOUT replacement yet -> Por Revisar + NOT Revisado badge!
  const flaggedNoReplacement = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798500000000,
    videoSavedAt: 1798400000000,
    videoAuditStatus: 'warning',
    videoAuditIssues: ['Mano con 6 dedos'],
  };
  assert.equal(isClipEffectivelyReviewed(flaggedNoReplacement), false);
  assert.equal(matchesPorRevisarFilter(flaggedNoReplacement, false, true), true);
  assert.notEqual(getClipReviewBadgeState(flaggedNoReplacement).kind, 'approved');

  // 3) Skeptic R2 #2: reviewedForEditor:true + isIssue:true WITHOUT any other signal -> MUST leave Revisado & enter Por Revisar!
  const externalIssueOnly = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798600000000,
    videoSavedAt: 1798500000000,
  };
  assert.equal(isClipEffectivelyReviewed(externalIssueOnly, true), false);
  assert.equal(matchesPorRevisarFilter(externalIssueOnly, true, true), true);
  assert.notEqual(getClipReviewBadgeState(externalIssueOnly, 'America/New_York', true).kind, 'approved');

  // 4) Clean reviewed clip (reviewed AFTER videoSavedAt, zero issues) -> stays in Revisado + approved badge!
  const cleanReviewed = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798600000000,
    videoSavedAt: 1798500000000,
    videoAuditStatus: 'approved',
    auditStatus: 'ok',
  };
  assert.equal(isClipEffectivelyReviewed(cleanReviewed, false), true);
  assert.equal(matchesPorRevisarFilter(cleanReviewed, true, false), false);
  assert.equal(getClipReviewBadgeState(cleanReviewed).kind, 'approved');

  // 5) Clicking review toggle on a remade clip MUST mark it reviewed (NOT uncheck it!) and advance reviewedUpdatedAt > videoSavedAt
  const toggleRemade = computeNextClipReviewToggle(remadeBeforeToday, 1798400000000, hasClipReviewProblem(remadeBeforeToday));
  assert.equal(toggleRemade.nextReviewed, true, 'clicking review button on a remade clip MUST mark it reviewed');
  assert.ok(toggleRemade.reviewedUpdatedAt > remadeBeforeToday.videoSavedAt, 'reviewedUpdatedAt must advance past videoSavedAt');
  const afterToggle = {
    ...remadeBeforeToday,
    reviewedForEditor: toggleRemade.nextReviewed,
    reviewedUpdatedAt: toggleRemade.reviewedUpdatedAt,
  };
  assert.equal(isClipEffectivelyReviewed(afterToggle), true);

  // 6) Clicking review toggle on a clean reviewed clip unchecks it cleanly
  const toggleClean = computeNextClipReviewToggle(cleanReviewed, 1798700000000, false);
  assert.equal(toggleClean.blocked, false);
  assert.equal(toggleClean.nextReviewed, false);

  // 7) Skeptic R1 #1: Pending warning/issue blocks approval on consecutive clicks with explicit reason (never stuck in a silent loop)
  const click1 = computeNextClipReviewToggle(flaggedNoReplacement, 1798700000000, true);
  assert.equal(click1.blocked, true);
  assert.equal(click1.nextReviewed, false);
  assert.match(String(click1.reason), /fallo o advertencia pendiente/i);
  const click2 = computeNextClipReviewToggle(flaggedNoReplacement, 1798700001000, true);
  assert.equal(click2.blocked, true);
  assert.equal(click2.nextReviewed, false);
});
