import test from 'node:test';
import assert from 'node:assert/strict';
import {
  withNewerArchiveFields,
  hasValidArchiveImage,
  findIncompleteArchiveClips,
  shouldResetReviewOnClipPurge,
} from '../src/utils/archiveImages';

test('withNewerArchiveFields preserves real archive metadata on equal timestamp tie, respects rejection in BOTH directions, and rejects invalid URLs', () => {
  const sampleImg = {
    provider: 'wikimedia_commons',
    title: 'A New Map of the Island of Jamaica',
    imageUrl: 'https://upload.wikimedia.org/example.jpg',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Example.jpg',
    license: 'Public domain',
  };

  assert.equal(hasValidArchiveImage(null), false);
  assert.equal(hasValidArchiveImage({}), false);
  assert.equal(hasValidArchiveImage({ imageUrl: '   ' }), false);
  assert.equal(hasValidArchiveImage({ imageUrl: 'error' }), false, 'non-URL string must fail');
  assert.equal(hasValidArchiveImage({ imageUrl: {} }), false, 'non-string imageUrl must fail');
  assert.equal(hasValidArchiveImage({ imageUrl: 'javascript:alert(1)' }), false, 'non-http(s) protocol must fail');
  assert.equal(hasValidArchiveImage(sampleImg), true);

  // Tie (both archiveUpdatedAt === 0): base lacks archiveImage, other has real archive -> MUST preserve other + set archiveStatus='found'
  const baseAi: Record<string, any> = { clipNumber: 16, isStaticBroll: true, archiveUpdatedAt: 0 };
  const otherArch = {
    clipNumber: 16,
    isStaticBroll: true,
    brollOrigin: 'archive',
    archiveImage: sampleImg,
    archiveUpdatedAt: 0,
  };
  const merged = withNewerArchiveFields(baseAi, otherArch);
  assert.equal(merged.brollOrigin, 'archive');
  assert.deepEqual(merged.archiveImage, sampleImg);
  assert.equal(merged.archiveStatus, 'found');

  // Tie when base was explicitly rejected -> MUST NOT resurrect archive
  const baseRejected = { clipNumber: 145, brollOrigin: 'ai', archiveStatus: 'rejected', archiveUpdatedAt: 1000 };
  const otherOldArch = { clipNumber: 145, brollOrigin: 'archive', archiveImage: sampleImg, archiveStatus: 'found', archiveUpdatedAt: 1000 };
  const mergedRej1 = withNewerArchiveFields(baseRejected, otherOldArch);
  assert.equal(mergedRej1.brollOrigin, 'ai');
  assert.equal(mergedRej1.archiveStatus, 'rejected');

  // Tie REVERSED (Skeptic R1 #2): base has archive image, other has explicit rejection -> explicit rejection MUST win!
  const mergedRej2 = withNewerArchiveFields(otherOldArch, baseRejected);
  assert.equal(mergedRej2.brollOrigin, 'ai');
  assert.equal(mergedRej2.archiveStatus, 'rejected');

  // Base already has valid archiveImage + brollOrigin='archive' with missing archiveStatus -> normalized to 'found'
  const halfSet: Record<string, any> = { clipNumber: 61, brollOrigin: 'archive', archiveImage: sampleImg, archiveUpdatedAt: 5000 };
  const normalized = withNewerArchiveFields(halfSet, null);
  assert.equal(normalized.archiveStatus, 'found');

  // Empty/invalid archiveImage MUST NOT be normalized to 'found' (Skeptic R1/R2 #3)
  const emptyObj: Record<string, any> = { clipNumber: 62, brollOrigin: 'archive', archiveImage: {}, archiveUpdatedAt: 5000 };
  assert.equal(withNewerArchiveFields(emptyObj, null).archiveStatus, undefined);
  const badUrlObj: Record<string, any> = { clipNumber: 63, brollOrigin: 'archive', archiveImage: { imageUrl: 'error' }, archiveUpdatedAt: 5000 };
  assert.equal(withNewerArchiveFields(badUrlObj, null).archiveStatus, undefined);
});

test('findIncompleteArchiveClips catches missing/invalid archiveImage, brollOrigin, or archiveStatus including archiveStatus=found alone', () => {
  const img = { imageUrl: 'https://example.org/photo.jpg' };
  const issues = findIncompleteArchiveClips([
    { clipNumber: 11, brollOrigin: 'archive', archiveImage: img, archiveStatus: 'found' }, // OK
    { clipNumber: 16, brollOrigin: 'archive', archiveImage: img }, // missing_archive_status
    { clipNumber: 61, brollOrigin: 'archive' }, // missing_archive_image
    { clipNumber: 62, brollOrigin: 'archive', archiveImage: {} }, // missing_archive_image (empty object)
    { clipNumber: 63, archiveStatus: 'found' }, // missing_archive_image (Skeptic R2 #2: archiveStatus='found' without image or brollOrigin)
    { clipNumber: 166, brollOrigin: 'ai', archiveImage: img, archiveStatus: 'found' }, // missing_broll_origin
    { clipNumber: 145, brollOrigin: 'ai', archiveImage: img, archiveStatus: 'rejected' }, // OK (legitimately rejected)
    { clipNumber: 200, brollOrigin: 'ai' }, // OK (regular AI clip)
  ]);
  assert.deepEqual(issues, [
    { clipNumber: 16, reason: 'missing_archive_status' },
    { clipNumber: 61, reason: 'missing_archive_image' },
    { clipNumber: 62, reason: 'missing_archive_image' },
    { clipNumber: 63, reason: 'missing_archive_image' },
    { clipNumber: 166, reason: 'missing_broll_origin' },
  ]);
});

test('shouldResetReviewOnClipPurge keeps valid approval when only cleaning old discarded files, and resets on real replacement or active discard', () => {
  const same = (a: string, b: string) => a === b;
  // Skeptic R2/R3 #1: cleaning an old discarded file (no active discard, no new video, even with later savedAt=6000 > prevSavedAt=5000)
  // MUST NOT revoke valid approval OR bump videoSavedAt
  assert.equal(
    shouldResetReviewOnClipPurge({
      hadDiscard: false,
      prevFileName: '19_Clip.mp4',
      nextFileName: '',
      prevSavedAt: 5000,
      savedAt: 6000,
      isSameFile: same,
    }),
    false
  );
  // Same file with identical timestamp -> MUST NOT revoke
  assert.equal(
    shouldResetReviewOnClipPurge({
      hadDiscard: false,
      prevFileName: '19_Clip.mp4',
      nextFileName: '19_Clip.mp4',
      prevSavedAt: 5000,
      savedAt: 5000,
      isSameFile: same,
    }),
    false
  );
  // Same filename overwritten with newer file (even within 1ms) -> MUST reset
  assert.equal(
    shouldResetReviewOnClipPurge({
      hadDiscard: false,
      prevFileName: '19_Clip.mp4',
      nextFileName: '19_Clip.mp4',
      prevSavedAt: 5000,
      savedAt: 5001,
      isSameFile: same,
    }),
    true
  );
  // Active discard -> MUST reset
  assert.equal(
    shouldResetReviewOnClipPurge({
      hadDiscard: true,
      prevFileName: '19_Clip.mp4',
      nextFileName: '19_Clip.mp4',
      prevSavedAt: 5000,
      savedAt: 5000,
      isSameFile: same,
    }),
    true
  );
});
