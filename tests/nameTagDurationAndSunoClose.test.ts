import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeDocGraphics,
  assignNameTagSlots,
  nameTagStillDurationSec,
  nameTagMinTotalDurationSec,
  NAME_TAG_MIN_STILL_SEC,
  type NameTagGraphic,
} from '../src/utils/docGraphics';
import { mapGraphicToClip } from '../src/utils/viralGraphics';

test('sanitizeDocGraphics guarantees >= 4.0s still time on name_tag cards and assignNameTagSlots prevents overlap', () => {
  const input = [
    { id: 't1', kind: 'name_tag', startSec: 47.98, durationSec: 3.9, name: 'Anne Bonny', role: 'Pirate, Nassau' },
    { id: 't2', kind: 'name_tag', startSec: 49.05, durationSec: 2.9, name: 'Mary Read', role: 'Pirate, Nassau' },
    { id: 't3', kind: 'name_tag', startSec: 338.4, durationSec: 3.5, name: 'Dorothy Thomas', role: 'Witness, Jamaica' },
    { id: 't4', kind: 'name_tag', startSec: 1046.6, durationSec: 3.9, name: 'Benjamin Hornigold', role: 'Captain, Nassau' },
  ];
  const out = assignNameTagSlots(sanitizeDocGraphics(input)) as NameTagGraphic[];
  assert.equal(out.length, 4);
  for (const g of out) {
    const still = nameTagStillDurationSec(g);
    assert.ok(still >= NAME_TAG_MIN_STILL_SEC - 0.05, `${g.name} still time ${still}s must be >= ${NAME_TAG_MIN_STILL_SEC}s`);
  }
  // Concurrent Anne Bonny & Mary Read MUST sit on opposite sides (never overlap!)
  assert.notEqual(out[0].slot?.side, out[1].slot?.side, 'overlapping name tags must take opposite sides');
});

test('mapGraphicToClip in 9:16 verticals preserves >= 4.0s still time on name_tag and skips when clip has no room', () => {
  const tag: NameTagGraphic = {
    id: 'vt1',
    kind: 'name_tag',
    startSec: 10,
    durationSec: 3.5,
    name: 'Dorothy Thomas',
    role: 'Witness, Jamaica',
  };
  const minTotal = nameTagMinTotalDurationSec(tag);
  // Clip with plenty of room (20s) -> extends duration to guarantee >= 4.0s still time
  const okRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 28, dur: 20 }], 20);
  assert.ok(!('skip' in okRes), 'must keep name_tag when clip has room');
  if (!('skip' in okRes)) {
    assert.ok(okRes.durationSec >= minTotal - 0.05, `vertical name_tag duration ${okRes.durationSec}s must be >= ${minTotal}s`);
  }
  // Clip with only 3.5s remaining -> MUST skip instead of showing a too-short unreadable name_tag
  const shortRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 13.7, dur: 5.7 }], 5.7);
  assert.deepEqual(shortRes, { skip: 'ends_after' });
});
