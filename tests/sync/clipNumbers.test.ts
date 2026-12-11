import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextClipNumber, newClipId } from '../../src/sync/core/clipNumbers';

test('a sparse doc (r5vg shape: #1, #2, #48) gets #49, not #4', () => {
  assert.equal(nextClipNumber([{ clipNumber: 1 }, { clipNumber: 2 }, { clipNumber: 48 }]), 49);
});

test('duplicated numbers (CapCut imports, 6d98 shape) give max + 1', () => {
  assert.equal(nextClipNumber([{ clipNumber: 24 }, { clipNumber: 24 }, { clipNumber: 25 }, { clipNumber: 3 }]), 26);
});

test('no clips, empty slots and junk numbers', () => {
  assert.equal(nextClipNumber([]), 1);
  assert.equal(nextClipNumber(undefined), 1);
  assert.equal(nextClipNumber([null, { clipNumber: 'x' }, { clipNumber: 2.7 }]), 3);
});

test('ids carry the number, the time and a random suffix', () => {
  assert.equal(newClipId(7, 1797000000000, () => 0.5), 'clip-7-1797000000000-8000');
  assert.match(newClipId(3), /^clip-3-\d+-[0-9a-f]{4}$/);
  assert.notEqual(newClipId(3, 1, Math.random), newClipId(3, 1, () => 0.999999));
});
