import test from 'node:test';
import assert from 'node:assert/strict';
import { withNewerArchiveFields, hasValidArchiveImage, findIncompleteArchiveClips } from '../src/utils/archiveImages';

test('withNewerArchiveFields preserves real archive metadata on equal timestamp tie, respects rejection in BOTH directions, and rejects empty archiveImage', () => {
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

  // Empty archiveImage `{}` MUST NOT be normalized to 'found' (Skeptic R1 #3)
  const emptyObj: Record<string, any> = { clipNumber: 62, brollOrigin: 'archive', archiveImage: {}, archiveUpdatedAt: 5000 };
  const notNormalized = withNewerArchiveFields(emptyObj, null);
  assert.equal(notNormalized.archiveStatus, undefined);
});

test('findIncompleteArchiveClips catches missing/empty archiveImage, brollOrigin, or archiveStatus while ignoring valid & rejected rows', () => {
  const img = { imageUrl: 'https://example.org/photo.jpg' };
  const issues = findIncompleteArchiveClips([
    { clipNumber: 11, brollOrigin: 'archive', archiveImage: img, archiveStatus: 'found' }, // OK
    { clipNumber: 16, brollOrigin: 'archive', archiveImage: img }, // missing_archive_status
    { clipNumber: 61, brollOrigin: 'archive' }, // missing_archive_image
    { clipNumber: 62, brollOrigin: 'archive', archiveImage: {} }, // missing_archive_image (empty object)
    { clipNumber: 166, brollOrigin: 'ai', archiveImage: img, archiveStatus: 'found' }, // missing_broll_origin
    { clipNumber: 145, brollOrigin: 'ai', archiveImage: img, archiveStatus: 'rejected' }, // OK (legitimately rejected)
    { clipNumber: 200, brollOrigin: 'ai' }, // OK (regular AI clip)
  ]);
  assert.deepEqual(issues, [
    { clipNumber: 16, reason: 'missing_archive_status' },
    { clipNumber: 61, reason: 'missing_archive_image' },
    { clipNumber: 62, reason: 'missing_archive_image' },
    { clipNumber: 166, reason: 'missing_broll_origin' },
  ]);
});
