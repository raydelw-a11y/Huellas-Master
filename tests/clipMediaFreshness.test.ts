// Tests for stale-clip refresh across viewer, editor, phone bridge, server FD cache, and export.
// Run: npx tsx --test tests/clipMediaFreshness.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clipSavedVersionSignature,
  replaceManagedBlobUrl,
  stampClipMediaUrl,
  type ManagedBlobCacheEntry,
} from '../src/utils/clipMediaFreshness';
import {
  CACHED_FD_RECHECK_INTERVAL_MS,
  computeFileSha256,
  isMutableClipPath,
  readOpticalFlowSourceMeta,
  shouldReuseCachedFd,
  shouldUseOpticalFlowForExport,
  writeOpticalFlowSourceMeta,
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
  // Mutable clip path (e.g. 05_Clips_Video) ALWAYS rechecks disk stat immediately — even 1 s after replacement with no ?v=!
  assert.equal(isMutableClipPath('/Users/x/05_Clips_Video/04_Clip.mp4'), true);
  assert.equal(
    shouldReuseCachedFd(base, { now: 10_100, alwaysRecheckStat: true }),
    'recheck_stat'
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

test('shouldUseOpticalFlowForExport requires existing source AND exact SHA-256 sidecar match (Skeptic R1 #1)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-opt-fresh-'));
  try {
    const src = path.join(dir, '04_Clip.mp4');
    const opt = path.join(dir, '04_Clip_of4.mp4');
    fs.writeFileSync(src, 'original-clip-bytes');
    fs.writeFileSync(opt, 'baked-slowmo-bytes');
    assert.equal(writeOpticalFlowSourceMeta(opt, src), true);
    const meta = readOpticalFlowSourceMeta(opt);
    const srcSha = computeFileSha256(src);
    assert.equal(shouldUseOpticalFlowForExport({ sourceSha256: srcSha, optMeta: meta }), true);

    // Replace clip with DIFFERENT bytes while preserving an OLDER mtime (9 AM vs baked 11 AM) -> MUST reject!
    const oldTime = new Date(Date.now() - 2 * 3600_000);
    fs.writeFileSync(src, 'replaced-clip-bytes-at-9am');
    fs.utimesSync(src, oldTime, oldTime);
    assert.equal(
      shouldUseOpticalFlowForExport({ sourceSha256: computeFileSha256(src), optMeta: meta }),
      false
    );

    // Missing sidecar metadata -> fail closed!
    assert.equal(shouldUseOpticalFlowForExport({ sourceSha256: srcSha, optMeta: null }), false);

    // Missing source file -> fail closed (stop export instead of using old slow-mo)!
    assert.equal(shouldUseOpticalFlowForExport({ sourceSha256: '', optMeta: meta }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CapCutEditor invalidates opticalFlowUrl on newer videoSavedAt without restamping stale slow-mo URL (Skeptic R1 #2)', () => {
  const editorSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CapCutEditor.tsx'), 'utf8');
  assert.match(editorSrc, /docSavedAtMs > 0 && opticalFlowTs > 0 && opticalFlowTs < docSavedAtMs/);
  const block = editorSrc.match(/const effectiveOpticalFlowUrl =[\s\S]{0,300}/);
  assert.ok(block);
  assert.doesNotMatch(block[0], /stampClipMediaUrl/);
});
