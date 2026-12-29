// Tests for stale-clip refresh across viewer, editor, phone bridge, server FD cache, and export.
// Run: npx tsx --test tests/clipMediaFreshness.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clipSavedVersionSignature,
  replaceManagedBlobUrl,
  stampClipMediaUrl,
  type ManagedBlobCacheEntry,
} from '../src/utils/clipMediaFreshness';
import {
  CACHED_FD_RECHECK_INTERVAL_MS,
  shouldReuseCachedFd,
  shouldUseOpticalFlowForExport,
} from '../server/clipFreshness';

test('stampClipMediaUrl upgrades ?v= when videoSavedAt is newer, preserves hash, and ignores data/blob URLs', () => {
  assert.equal(
    stampClipMediaUrl('/api/flow/serve-folder-file?filePath=clip.mp4&v=1000', 2500),
    '/api/flow/serve-folder-file?filePath=clip.mp4&v=2500'
  );
  assert.equal(
    stampClipMediaUrl('/api/flow/serve-folder-file?filePath=clip.mp4&v=3000#t=0.5', 2500),
    '/api/flow/serve-folder-file?filePath=clip.mp4&v=3000#t=0.5'
  );
  assert.equal(
    stampClipMediaUrl('/api/flow/serve-folder-file?filePath=clip.mp4#t=0.001', 4200),
    '/api/flow/serve-folder-file?filePath=clip.mp4&v=4200#t=0.001'
  );
  assert.equal(stampClipMediaUrl('blob:http://localhost/abc', 9999), 'blob:http://localhost/abc');
  assert.equal(stampClipMediaUrl('data:video/mp4;base64,AAAA', 9999), 'data:video/mp4;base64,AAAA');
  assert.equal(stampClipMediaUrl('', 9999), '');
});

test('replaceManagedBlobUrl reuses identical URL and revokes old blob URL on size, mtime, or videoSavedAt change', () => {
  const cache = new Map<string, ManagedBlobCacheEntry>();
  const revoked: string[] = [];
  let seq = 0;
  const api = {
    createObjectURL: () => `blob:mock-${++seq}`,
    revokeObjectURL: (u: string) => revoked.push(u),
  };

  const u1 = replaceManagedBlobUrl(cache, 'doc:4', { size: 1000, lastModified: 500 }, 100, api);
  const u1Again = replaceManagedBlobUrl(cache, 'doc:4', { size: 1000, lastModified: 500 }, 100, api);
  assert.equal(u1Again, u1);
  assert.deepEqual(revoked, []);

  // Same filename, same size and mtime, newer videoSavedAt -> revoke old blob and issue new URL
  const u2 = replaceManagedBlobUrl(cache, 'doc:4', { size: 1000, lastModified: 500 }, 200, api);
  assert.notEqual(u2, u1);
  assert.deepEqual(revoked, [u1]);

  // Size changed -> revoke u2 and issue u3
  const u3 = replaceManagedBlobUrl(cache, 'doc:4', { size: 1024, lastModified: 500 }, 200, api);
  assert.notEqual(u3, u2);
  assert.deepEqual(revoked, [u1, u2]);
});

test('clipSavedVersionSignature detects same-filename videoSavedAt bumps', () => {
  const s1 = clipSavedVersionSignature([
    { clipNumber: 4, videoSavedFileName: '04_Clip.mp4', videoSavedAt: 1000 },
    { clipNumber: 12, videoSavedFileName: '12_Clip.mp4', videoSavedAt: 1000 },
  ]);
  const s2 = clipSavedVersionSignature([
    { clipNumber: 12, videoSavedFileName: '12_Clip.mp4', videoSavedAt: 1000 },
    { clipNumber: 4, videoSavedFileName: '04_Clip.mp4', videoSavedAt: 2000 },
  ]);
  assert.notEqual(s1, s2);
});

test('shouldReuseCachedFd evicts on ino/size/mtime/version mismatch and forces stat recheck after 2 s even without ?v=', () => {
  const base = { ino: 101, size: 5000, mtimeMs: 1000, expiresAt: 100_000, checkedAt: 10_000, closed: false };

  // Within 2 s and matching -> reuse
  assert.equal(shouldReuseCachedFd(base, { now: 10_500 }), 'reuse');
  // After 2 s with NO expectedVersionMs -> must recheck disk stat!
  assert.equal(shouldReuseCachedFd(base, { now: 10_000 + CACHED_FD_RECHECK_INTERVAL_MS }), 'recheck_stat');
  // Matching disk stat -> reuse
  assert.equal(
    shouldReuseCachedFd(base, { now: 15_000, diskStat: { ino: 101, size: 5000, mtimeMs: 1000 } }),
    'reuse'
  );
  // Replaced same-name file (different inode, same size & mtime) -> EVICT!
  assert.equal(
    shouldReuseCachedFd(base, { now: 15_000, diskStat: { ino: 202, size: 5000, mtimeMs: 1000 } }),
    'evict'
  );
  // Different size -> EVICT!
  assert.equal(
    shouldReuseCachedFd(base, { now: 15_000, diskStat: { ino: 101, size: 5001, mtimeMs: 1000 } }),
    'evict'
  );
  // Explicit ?v= mismatch -> forces disk stat recheck (avoids blind reopen storms if videoSavedAt != mtimeMs by seconds)
  assert.equal(shouldReuseCachedFd(base, { now: 10_100, expectedVersionMs: 2000 }), 'recheck_stat');
  // If disk stat matches cached FD -> safe to reuse; if disk stat changed -> evict
  assert.equal(
    shouldReuseCachedFd(base, { now: 10_100, expectedVersionMs: 2000, diskStat: { ino: 101, size: 5000, mtimeMs: 1000 } }),
    'reuse'
  );
  assert.equal(
    shouldReuseCachedFd(base, { now: 10_100, expectedVersionMs: 2000, diskStat: { ino: 303, size: 5000, mtimeMs: 2000 } }),
    'evict'
  );
});

test('shouldUseOpticalFlowForExport rejects older optical-flow files when source clip or videoSavedAt is newer', () => {
  assert.equal(shouldUseOpticalFlowForExport({ sourceMtimeMs: 1000, optMtimeMs: 2000, videoSavedAt: 1500 }), true);
  // Source clip replaced on disk with newer mtime (even 500 ms newer!) -> MUST NOT use old optical flow!
  assert.equal(shouldUseOpticalFlowForExport({ sourceMtimeMs: 2500, optMtimeMs: 2000, videoSavedAt: 1500 }), false);
  // Documentary videoSavedAt bumped after optical flow was baked -> MUST NOT use old optical flow!
  assert.equal(shouldUseOpticalFlowForExport({ sourceMtimeMs: 0, optMtimeMs: 2000, videoSavedAt: 2500 }), false);
});
