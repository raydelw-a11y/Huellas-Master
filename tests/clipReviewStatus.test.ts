import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendClipAgentReview,
  getClipReviewBadgeState,
  getClipReviewVersionKey,
  mergeClipAgentReviews,
  normalizeClipAgentReviews,
  parseStrictPositiveClipNumber,
  verifyClipReviewTargetVersion,
} from '../src/utils/clipReviewStatus';

test('clipReviewStatus never invents reviews: old/empty clips show Sin revisar', () => {
  const st = getClipReviewBadgeState({ reviewedForEditor: false });
  assert.equal(st.kind, 'unreviewed');
  assert.equal(st.label, 'Sin revisar');
  assert.equal(st.archiveLabel, '— Sin revisar');
  assert.deepEqual(st.reviews, []);
});

test('clipReviewStatus shows Falta tu OK · Revisado por with names and NY date when agent reviews are recorded', () => {
  const t1 = Date.UTC(2026, 11, 31, 4, 15, 0); // 12/30/2026 11:15 PM EST
  const t2 = Date.UTC(2026, 11, 31, 5, 5, 0);  // 12/31/2026 12:05 AM EST
  const clipBase = { videoSavedFileName: 'Clip_07.mp4', videoSavedAt: t1 };
  const vKey = getClipReviewVersionKey(clipBase);
  const st = getClipReviewBadgeState({
    ...clipBase,
    reviewedForEditor: false,
    agentReviews: [
      { by: 'Historiador', atMs: t1, note: 'Fuente verificada', versionKey: vKey },
      { by: 'Video 36', atMs: t2, versionKey: vKey },
    ],
  });
  assert.equal(st.kind, 'agent_reviewed');
  assert.match(st.label, /^Falta tu OK · Revisado por: Historiador, Video 36 \(12\/31\/2026 12:05 AM\)$/);
  assert.equal(st.archiveLabel, `— ${st.label}`);
  assert.match(st.tooltip, /Fuente verificada/);
});

test('clipReviewStatus preserves Raydel approved state and blocks spoofing Raydel as an agent reviewer', () => {
  const t1 = Date.UTC(2026, 11, 31, 4, 15, 0);
  const clipBase = { videoSavedFileName: 'Clip_07.mp4', videoSavedAt: t1 };
  const vKey = getClipReviewVersionKey(clipBase);
  const st = getClipReviewBadgeState({
    ...clipBase,
    reviewedForEditor: true,
    agentReviews: [{ by: 'Historiador', atMs: t1, versionKey: vKey }],
  });
  assert.equal(st.kind, 'approved');
  assert.equal(st.label, '☑️ Revisado');
  assert.equal(st.archiveLabel, '— aceptada');
  assert.match(st.tooltip, /Historiador/);

  const spoof = appendClipAgentReview([], { by: 'Raydel', atMs: t1 }, { nowMs: t1 });
  assert.equal(spoof.ok, false);
  const empty = appendClipAgentReview([], { by: '   ', atMs: t1 }, { nowMs: t1 });
  assert.equal(empty.ok, false);
  // Skeptic R1 #3: even +1 second in the future MUST be rejected in BOTH append and normalize!
  const future1s = appendClipAgentReview([], { by: 'Historiador', atMs: t1 + 1000 }, { nowMs: t1 });
  assert.equal(future1s.ok, false);
  assert.deepEqual(
    normalizeClipAgentReviews(
      [
        { by: 'Raydel', atMs: t1 },
        { by: 'Historiador', atMs: t1 + 1000 },
        { by: 'Video 36', atMs: t1 },
      ],
      { nowMs: t1 }
    ),
    [{ by: 'Video 36', atMs: t1 }]
  );
});

test('mergeClipAgentReviews deduplicates by reviewer name keeping latest timestamp without losing concurrent reviews', () => {
  const t1 = Date.UTC(2026, 11, 30, 20, 0, 0);
  const t2 = Date.UTC(2026, 11, 30, 21, 0, 0);
  const t3 = Date.UTC(2026, 11, 30, 22, 0, 0);
  const merged = mergeClipAgentReviews(
    [
      { by: 'Historiador', atMs: t1 },
      { by: 'Video 36', atMs: t2 },
    ],
    [
      { by: 'historiador', atMs: t3, note: 'Segunda pasada' },
      { by: 'Video Auditor', atMs: t2 },
    ],
    { nowMs: t3 }
  );
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((r) => r.by),
    ['Video 36', 'Video Auditor', 'historiador']
  );
  assert.equal(merged[2].atMs, t3);
  assert.equal(merged[2].note, 'Segunda pasada');

  // Invalid entries are stripped cleanly
  assert.deepEqual(normalizeClipAgentReviews([null, { by: '', atMs: t1 }, { by: 'OK', atMs: -1 }], { nowMs: t3 }), []);
});

test('Skeptic R1 #1, #2, #4: clearedAt watermark prevents resurrection, version check returns 409 after regeneration, and clipNumber rejects decimals', () => {
  const tOld = Date.UTC(2026, 11, 30, 20, 0, 0);
  const tDiscarded = Date.UTC(2026, 11, 30, 21, 0, 0);
  const tNew = Date.UTC(2026, 11, 30, 22, 0, 0);

  // #1: Stale copy brings back old review (tOld <= tDiscarded) -> watermark MUST drop it while keeping newer tNew review!
  const afterMerge = mergeClipAgentReviews(
    [{ by: 'Historiador', atMs: tOld }],
    [{ by: 'Video 36', atMs: tNew }],
    { nowMs: tNew, clearedAt: tDiscarded }
  );
  assert.deepEqual(afterMerge, [{ by: 'Video 36', atMs: tNew }]);

  // Stale append from before discard MUST fail with 409
  const staleAppend = appendClipAgentReview([], { by: 'Historiador', atMs: tOld }, { nowMs: tNew, clearedAt: tDiscarded });
  assert.equal(staleAppend.ok, false);
  if (staleAppend.ok === false) assert.equal(staleAppend.status, 409);

  // #2: Clip regenerated keeping the EXACT SAME filename (`Clip_05.mp4`) with new `videoSavedAt` -> late review for old version MUST fail with 409!
  const clipV1 = { videoSavedFileName: 'Clip_05.mp4', videoSavedAt: tOld };
  const clipV2 = { videoSavedFileName: 'Clip_05.mp4', videoSavedAt: tNew };
  const keyV1 = getClipReviewVersionKey(clipV1);
  const keyV2 = getClipReviewVersionKey(clipV2);
  assert.notEqual(keyV1, keyV2, 'Same filename with newer videoSavedAt MUST produce a distinct versionKey');
  assert.equal(verifyClipReviewTargetVersion(clipV1, { expectedVersionKey: keyV1 }).ok, true);
  const lateCheck = verifyClipReviewTargetVersion(clipV2, { expectedVersionKey: keyV1 });
  assert.equal(lateCheck.ok, false);
  if (lateCheck.ok === false) assert.equal(lateCheck.status, 409);
  const missingVer = verifyClipReviewTargetVersion(clipV2, {});
  assert.equal(missingVer.ok, false);
  if (missingVer.ok === false) assert.equal(missingVer.status, 400);

  // Skeptic R2 #2: Direct replacement (no prior rejection) drops reviews bound to the old versionKey in BOTH merge and badge rendering!
  const mergedOnReplace = mergeClipAgentReviews(
    [{ by: 'Historiador', atMs: tOld, versionKey: keyV1 }],
    [{ by: 'Video 36', atMs: tNew, versionKey: keyV2 }],
    { nowMs: tNew, expectedVersionKey: keyV2 }
  );
  assert.deepEqual(mergedOnReplace, [{ by: 'Video 36', atMs: tNew, versionKey: keyV2 }]);
  const badgeAfterReplace = getClipReviewBadgeState({
    ...clipV2,
    reviewedForEditor: false,
    agentReviews: [{ by: 'Historiador', atMs: tOld, versionKey: keyV1 }],
  });
  assert.equal(badgeAfterReplace.kind, 'unreviewed');
  assert.equal(badgeAfterReplace.label, 'Sin revisar');

  // Skeptic R3 #1: long 400-char archive URL versionKey MUST NOT be truncated or silently dropped!
  const longArchiveClip = {
    archiveImage: { imageUrl: `https://upload.wikimedia.org/wikipedia/commons/${'a'.repeat(380)}.jpg` },
    archiveUpdatedAt: tNew,
  };
  const longKey = getClipReviewVersionKey(longArchiveClip);
  assert.ok(longKey.length > 400);
  const appendedLong = appendClipAgentReview(
    [],
    { by: 'Historiador', atMs: tNew, versionKey: longKey },
    { nowMs: tNew, expectedVersionKey: longKey }
  );
  assert.equal(appendedLong.ok, true);
  if (appendedLong.ok) {
    assert.equal(appendedLong.reviews.length, 1);
    const longBadge = getClipReviewBadgeState({ ...longArchiveClip, reviewedForEditor: false, agentReviews: appendedLong.reviews });
    assert.equal(longBadge.kind, 'agent_reviewed');
    assert.match(longBadge.label, /Historiador/);
  }

  // Skeptic R3 #2: if media disappears (empty versionKey), old reviews MUST NOT appear in badge or merge!
  const missingMediaBadge = getClipReviewBadgeState({
    reviewedForEditor: false,
    agentReviews: [{ by: 'Historiador', atMs: tOld, versionKey: keyV1 }],
  });
  assert.equal(missingMediaBadge.kind, 'unreviewed');
  assert.equal(missingMediaBadge.label, 'Sin revisar');
  assert.deepEqual(
    mergeClipAgentReviews([{ by: 'Historiador', atMs: tOld, versionKey: keyV1 }], [], { nowMs: tNew, expectedVersionKey: '' }),
    []
  );

  // #4: Strict positive integer clipNumber rejects "3.9", "0", "-2", "abc"
  assert.equal(parseStrictPositiveClipNumber('3'), 3);
  assert.equal(parseStrictPositiveClipNumber('3.9'), null);
  assert.equal(parseStrictPositiveClipNumber('0'), null);
  assert.equal(parseStrictPositiveClipNumber('-2'), null);
  assert.equal(parseStrictPositiveClipNumber('abc'), null);
});
