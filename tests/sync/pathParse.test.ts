import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePathArg, formatPathArg, PathSyntaxError } from '../../src/sync/core/pathParse';
import { diffField, diffLeaves } from '../../src/sync/core/leaves';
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

test('the order paths (@order) parse in every printed form, rawClipsText included', () => {
  for (const field of ['clips', 'references', 'rawClipsText']) {
    const want = pathKey([field, '@order']);
    for (const arg of [`${field}.@order`, `${field}/@order`, formatPathArg([field, '@order']), pathLabel([field, '@order'])]) {
      assert.equal(pathKey(parsePathArg(arg)), want, arg);
    }
  }
  // A line whose label is «@order» stays a line (the bracket form), never the order path.
  assert.deepEqual(parsePathArg('rawClipsText["@order"]'), ['rawClipsText', { line: '@order' }]);
});

test('every path a diff journals prints in a form that parses back to the same path (history, restore, import)', () => {
  const a = {
    title: 'A',
    promptConfig: { TEMA_VIDEO: 'x', 'clave con espacio': 'y' },
    clipFaces: { 'a.mp4': ['f1'] },
    clips: [
      { id: 'c1', clipNumber: 1, videoPrompt: 'v1' },
      { id: 'c2', clipNumber: 2, videoPrompt: 'v2' },
      { id: 'c3', clipNumber: 3, videoPrompt: 'v3' },
    ],
    references: [
      { id: 'ref-1', imageUrl: 'u1' },
      { id: 'ref-2', imageUrl: 'u2' },
    ],
    rawClipsText: 'Cabecera\nImage 1: uno\nClip 1: uno\nImage 2: dos\nClip 2: dos\n',
  };
  const b = {
    title: 'B',
    promptConfig: { TEMA_VIDEO: 'z', 'clave con espacio': 'w' },
    clipFaces: { 'a.mp4': ['f2'] },
    clips: [
      { id: 'c3', clipNumber: 3, videoPrompt: 'v3' },
      { id: 'c2', clipNumber: 2, videoPrompt: 'v2' },
      { id: 'c1', clipNumber: 1, videoPrompt: 'v1-b' },
    ],
    references: [
      { id: 'ref-2', imageUrl: 'u2' },
      { id: 'ref-1', imageUrl: 'u1-b' },
    ],
    // Two entries change places: the journal gets rawClipsText's own order path.
    rawClipsText: 'Cabecera\nImage 2: dos\nClip 2: dos\nImage 1: uno cambiado\nClip 1: uno\n',
  };
  // A locked CapCut doc: two clips share a number (the second one is clips#34@2).
  const dupA = { clips: [{ id: 'd1', clipNumber: 34, videoPrompt: 'x' }, { id: 'd2', clipNumber: 34, videoPrompt: 'y' }] };
  const dupB = { clips: [{ id: 'd1', clipNumber: 34, videoPrompt: 'x' }, { id: 'd2', clipNumber: 34, videoPrompt: 'y2' }] };
  const ops = [...diffLeaves(a, b), ...diffField('rawClipsText', a.rawClipsText, b.rawClipsText), ...diffLeaves(dupA, dupB)];
  const keys = new Set(ops.map((op) => pathKey(op.p)));
  for (const p of [['rawClipsText', '@order'], ['clips', '@order'], ['references', '@order'], ['clips', { n: 34, occ: 1 }, 'videoPrompt']]) {
    assert.ok(keys.has(pathKey(p as any)), `the diff journals ${pathKey(p as any)}`);
  }
  for (const op of ops) {
    const printed = formatPathArg(op.p);
    assert.equal(pathKey(parsePathArg(printed)), pathKey(op.p), `formatPathArg: ${printed}`);
    const label = pathLabel(op.p);
    assert.equal(pathKey(parsePathArg(label)), pathKey(op.p), `pathLabel: ${label}`);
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
    'rawClipsText.@orderx',
    'rawClipsText/@order/x',
    'rawClipsText.',
    '[1,2]',
    '["clips",{"n":"12"}]',
    'clipFaces["a.mp4"',
    'clips#12.videoPrompt.extra',
    '9field',
  ]) {
    assert.throws(() => parsePathArg(bad), PathSyntaxError, bad);
  }
});
