import test from 'node:test';
import assert from 'node:assert/strict';
import { trimMusicSilencesExcludingRanges } from '../server/hookBlock';
import { excludeSloganRangesFromSilenceWindows } from '../server/formatMultiAudio';

test('hookBlock: trimMusicSilencesExcludingRanges never cuts or drops music over a slogan voice line', () => {
  const silences = [
    { id: 's1', fromSec: 10, toSec: 20, fadeSec: 1.8, dropDb: 20 },
    { id: 's2', fromSec: 30, toSec: 35, fadeSec: 1.8, dropDb: 20 },
  ];
  // Slogan spans 14..17 (middle of s1) and 29..36 (covers all of s2)
  const out = trimMusicSilencesExcludingRanges(silences, [
    { startSec: 14, endSec: 17 },
    { startSec: 29, endSec: 36 },
  ]);
  assert.equal(out.length, 2, 's1 splits around slogan (10..14 and 17..20), s2 is dropped completely');
  assert.equal(out[0].fromSec, 10);
  assert.equal(out[0].toSec, 14);
  assert.equal(out[1].fromSec, 17);
  assert.equal(out[1].toSec, 20);
});

test('formatMultiAudio: excludeSloganRangesFromSilenceWindows never hard-mutes music or SFX during the slogan', () => {
  const windows = [
    { startSec: 5, endSec: 15, muteMusic: true, muteSfx: true, muteVoice: false },
    { startSec: 20, endSec: 24, muteMusic: true, muteSfx: false, muteVoice: false },
  ];
  const out = excludeSloganRangesFromSilenceWindows(windows, [
    { startSec: 8, endSec: 12 },
    { startSec: 19.5, endSec: 24.5 },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((w) => [w.startSec, w.endSec]),
    [
      [5, 8],
      [12, 15],
    ]
  );
});
