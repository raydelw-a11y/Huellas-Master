import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePathArg, formatPathArg, PathSyntaxError } from '../../src/sync/core/pathParse';
import { pathKey, pathLabel } from '../../src/sync/core/paths';

test('plan syntax (§6.4): every documented example', () => {
  assert.deepEqual(parsePathArg('promptConfig.TEMA_VIDEO'), ['promptConfig', 'TEMA_VIDEO']);
  assert.deepEqual(parsePathArg('clips#12.videoPrompt'), ['clips', { n: 12 }, 'videoPrompt']);
  assert.deepEqual(parsePathArg('clips#34@2.timeRange'), ['clips', { n: 34, occ: 1 }, 'timeRange']);
  assert.deepEqual(parsePathArg('references[id=ref-1].imageUrl'), ['references', { id: 'ref-1' }, 'imageUrl']);
  assert.deepEqual(parsePathArg('clipFaces["a.mp4"]'), ['clipFaces', 'a.mp4']);
  assert.deepEqual(parsePathArg('["clips",{"n":12},"videoPrompt"]'), ['clips', { n: 12 }, 'videoPrompt']);
});

test('@1 is the first occurrence (no occ), map keys keep their dots', () => {
  assert.deepEqual(parsePathArg('clips#34@1.timeRange'), ['clips', { n: 34 }, 'timeRange']);
  assert.deepEqual(parsePathArg('clipFaces.Video_33_clip_012_4K.mp4'), ['clipFaces', 'Video_33_clip_012_4K.mp4']);
  assert.deepEqual(parsePathArg("clipFaces['a.mp4']"), ['clipFaces', 'a.mp4']);
  assert.deepEqual(parsePathArg('references[id="ref-1"].imageUrl'), ['references', { id: 'ref-1' }, 'imageUrl']);
  assert.deepEqual(parsePathArg('rawClipsText["Image 7"]'), ['rawClipsText', { line: 'Image 7' }]);
});

test('top-level fields and whole slots', () => {
  assert.deepEqual(parsePathArg('topic'), ['topic']);
  assert.deepEqual(parsePathArg('clips#12'), ['clips', { n: 12 }]);
  assert.deepEqual(parsePathArg('references[id=ref-1]'), ['references', { id: 'ref-1' }]);
  assert.deepEqual(parsePathArg('clips.@order'), ['clips', '@order']);
});

test('a path printed by history (pathLabel) parses back to the same key', () => {
  const paths = [
    ['promptConfig', 'TEMA_VIDEO'],
    ['clips', { n: 12 }, 'videoPrompt'],
    ['clips', { n: 34, occ: 1 }, 'timeRange'],
    ['references', { id: 'ref-1' }, 'imageUrl'],
    ['rawClipsText', { line: 'Image 7' }],
  ] as const;
  for (const p of paths) {
    const label = pathLabel(p as any);
    assert.equal(pathKey(parsePathArg(label)), pathKey(p as any), label);
  }
});

test('formatPathArg round-trips through parsePathArg', () => {
  for (const arg of [
    'promptConfig.TEMA_VIDEO',
    'clips#12.videoPrompt',
    'clips#34@2.timeRange',
    'references[id=ref-1].imageUrl',
    'clipFaces["a.mp4"]',
    'rawClipsText["Image 7"]',
    'topic',
  ]) {
    assert.equal(pathKey(parsePathArg(formatPathArg(parsePathArg(arg)))), pathKey(parsePathArg(arg)), arg);
  }
});

test('mistakes give a Spanish PathSyntaxError, never a wrong path', () => {
  for (const bad of [
    '',
    'clips#x.videoPrompt',
    'clips#34@0.timeRange',
    'topic.sub',
    'references.imageUrl',
    'rawClipsText.Image7',
    '[1,2]',
    '["clips",{"n":"12"}]',
    'clipFaces["a.mp4"',
    'clips#12.videoPrompt.extra',
    '9field',
  ]) {
    assert.throws(() => parsePathArg(bad), PathSyntaxError, bad);
  }
});
