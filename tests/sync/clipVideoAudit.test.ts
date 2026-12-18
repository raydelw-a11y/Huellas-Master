import test from 'node:test';
import assert from 'node:assert/strict';
import { clearVideoAudit, isNewVideoForClip } from '../../server/clipVideoAudit.ts';

// server.ts isSameServerClipVideoFile
const same = (a: string, b: string) => {
  const core = (v: string) => String(v || '').trim().toLowerCase().replace(/\.(?:mp4|mov|webm)$/, '').replace(/[_-]4k$/, '');
  return Boolean(a && b) && core(a) === core(b);
};
const none = { regenPromotion: false, replacedSameName: false };

test('a clip redone without review: its previous automatic review is cleared, not left «approved»', () => {
  const clip: any = { clipNumber: 4, videoSavedFileName: 'Clip_04.mp4', videoAuditStatus: 'approved', videoAuditReason: 'Todo bien', videoAuditIssues: ['x'], videoAuditScore: 92 };
  // the same name saved again with a newer file (the production keeps the name)
  assert.equal(isNewVideoForClip('Clip_04.mp4', 'Clip_04.mp4', { regenPromotion: false, replacedSameName: true }, same), true);
  clearVideoAudit(clip);
  assert.equal(clip.videoAuditStatus, 'idle');
  assert.equal(clip.videoAuditReason, '');
  assert.deepEqual(clip.videoAuditIssues, []);
  assert.equal('videoAuditScore' in clip, false);
});

test('which links replace the reviewed video', () => {
  assert.equal(isNewVideoForClip('Clip_04.mp4', 'Clip_04_v2.mp4', none, same), true, 'another file');
  assert.equal(isNewVideoForClip('Clip_04.mp4', 'Clip_04_4K.mp4', none, same), false, 'the 4K copy of the same video');
  assert.equal(isNewVideoForClip('Clip_04.mp4', 'Clip_04.mp4', none, same), false, 'the same video linked again');
  assert.equal(isNewVideoForClip('', 'Clip_04.mp4', none, same), false, 'a first link');
  assert.equal(isNewVideoForClip('', 'Clip_04.mp4', { regenPromotion: true, replacedSameName: false }, same), true, 'regenerated after a rejection');
});
