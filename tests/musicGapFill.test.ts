import assert from 'node:assert/strict';
import test from 'node:test';
import { musicTracksWithGapFills, songLengthMatters } from '../server/musicGapFill';

const tracks = [
  { trackNumber: 1, startSec: 0, durationSec: 120 },
  { trackNumber: 2, startSec: 200, durationSec: 100 },
];

test('a gap between two songs is filled when the length of both is known', () => {
  const r = musicTracksWithGapFills(tracks, new Map([[1, 200], [2, 180]]), 300, 0.12589, { edges: true, minGapSec: 3 });
  assert.ok(r.fills.length > 0);
  assert.ok(r.fills[0].mixStart <= 121 && r.fills[r.fills.length - 1].mixEnd >= 199);
});

test('the songs the documentary uses need their length, also the one that does not sound in this clip', () => {
  assert.equal(songLengthMatters(1, tracks, false), true);
  assert.equal(songLengthMatters(2, tracks, false), true);
});

test('a song of the folder the documentary does not use is not brought down', () => {
  assert.equal(songLengthMatters(3, tracks, false), false);
  assert.equal(songLengthMatters(0, tracks, false), false);
  assert.equal(songLengthMatters(NaN, tracks, false), false);
});

test('without any song block, the folder\'s songs are needed to place them, unless the published mix is the sound', () => {
  assert.equal(songLengthMatters(3, [], false), true);
  assert.equal(songLengthMatters(3, [], true), false);
});
