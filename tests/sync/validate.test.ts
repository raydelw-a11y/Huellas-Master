import test from 'node:test';
import assert from 'node:assert/strict';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { isServerOwnedOpPath, resolveClipPath, validateGroup } from '../../src/sync/core/validate.ts';

const LONG = 'x'.repeat(120);
const base = () => ({
  id: 'd',
  topic: 'Roma',
  voiceoverScript: LONG,
  rawClipsText: 'Image 1: a\nClip 1: b\nImage 2: c\nClip 2: d\nImage 3: e\nClip 3: f',
  promptConfig: { TEMA_VIDEO: 'Roma' } as Record<string, unknown>,
  clips: [
    { id: 'c1', clipNumber: 1, imagePrompt: 'Image 1: ' + LONG, videoPrompt: 'Clip 1: ' + LONG },
    { id: 'c2', clipNumber: 2, imagePrompt: 'Image 2: x', videoPrompt: '' },
  ],
});
const opsFor = (a: any, edit: (d: any) => void) => {
  const b = JSON.parse(JSON.stringify(a));
  edit(b);
  return diffLeaves(a, b);
};

test('clip selectors: one clip resolves with its id; a different id is clip-replaced; none is clip-missing', () => {
  const d = base();
  const r = resolveClipPath(d, ['clips', { n: 1 }, 'videoPrompt']);
  assert.ok(r.ok && (r.path[1] as any).id === 'c1');
  assert.deepEqual(resolveClipPath(d, ['clips', { n: 1, id: 'old' }, 'videoPrompt']), { ok: false, reason: 'clip-replaced' });
  assert.deepEqual(resolveClipPath(d, ['clips', { n: 9 }, 'videoPrompt']), { ok: false, reason: 'clip-missing' });
  assert.ok(resolveClipPath(d, ['clips', { n: 9 }], true).ok, 'an insert may name a new clip');
});

test('clip selectors: duplicate numbers need @occ', () => {
  const d = { clips: [{ id: 'a', clipNumber: 34 }, { id: 'b', clipNumber: 34 }] };
  assert.deepEqual(resolveClipPath(d, ['clips', { n: 34 }, 'timeRange']), { ok: false, reason: 'ambiguous-selector' });
  const r = resolveClipPath(d, ['clips', { n: 34, occ: 1 }, 'timeRange']);
  assert.ok(r.ok && (r.path[1] as any).id === 'b' && (r.path[1] as any).occ === 1);
});

test('locked: a frozen field or a clip structure change is refused; other fields pass; unlock needs intent', () => {
  const d = base();
  d.promptConfig.PRODUCTION_LOCKED = 'YES';
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.voiceoverScript = LONG + 'y'))), ['locked']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.clips[0].videoPrompt = 'Clip 1: z'))), ['locked']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => x.clips.pop())), ['locked']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.topic = 'Roma antigua'))), [], 'metadata stays editable');
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.clips[0].reviewedForEditor = true))), [], 'review marks stay editable');
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.promptConfig.PRODUCTION_LOCKED = 'NO'))), ['locked']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.promptConfig.PRODUCTION_LOCKED = 'NO')), { unlock: true }), []);
});

test('needs-intent: emptying a protected text, gutting rawClipsText or blanking an authored prompt', () => {
  const d = base();
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.voiceoverScript = ''))), ['needs-intent']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.voiceoverScript = '')), { clear: ['voiceoverScript'] }), []);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.rawClipsText = 'Image 1: a'))), ['needs-intent']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.clips[0].videoPrompt = ''))), ['needs-intent']);
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.clips[1].imagePrompt = ''))), [], 'a short prompt is not authored');
  assert.deepEqual(validateGroup(d, opsFor(d, (x) => (x.topic = ''))), [], 'topic is not a protected text');
});

test('server-owned paths', () => {
  assert.equal(isServerOwnedOpPath(['rev']), true);
  assert.equal(isServerOwnedOpPath(['updatedAt']), true);
  assert.equal(isServerOwnedOpPath(['promptConfig', 'REMOTE_GEMINI_STAGE_STATUS']), true);
  assert.equal(isServerOwnedOpPath(['promptConfig', 'TEMA_VIDEO']), false);
  assert.equal(isServerOwnedOpPath(['topic']), false);
});
