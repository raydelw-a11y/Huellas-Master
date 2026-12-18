// A clip shortened to its own cut keeps that slot when the editor lays out the timeline (Video 35, Clip 7 at 4 s,
// 12/18/2026). Run: npx tsx --test tests/clipSlots.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isClipShortenedToItsCut } from '../src/utils/clipSlots';

const std = 10;

test('a clip cut only at its end, whose slot is its cut, keeps that slot', () => {
  // Video 35's Clip 7 in the Mac's montage
  assert.equal(
    isClipShortenedToItsCut({ trimStart: 0, trimEnd: 4, speed: 1, sourceDuration: 10, duration: 4 }, std),
    true
  );
  // Without a known source length, and with the small rounding of the fit to the voice
  assert.equal(isClipShortenedToItsCut({ trimStart: 0, trimEnd: 6, speed: 1, duration: 6.1 }, std), true);
  // 8 s documentaries
  assert.equal(isClipShortenedToItsCut({ trimStart: 0, trimEnd: 3.5, speed: 1, sourceDuration: 8, duration: 3.5 }, 8), true);
});

test('a clip cut a little and stretched to cover its slot stays as before (back to the regular slot)', () => {
  // The copy on GitHub Pages after the rebuild: 4 s of video over a 9.9 s slot
  assert.equal(
    isClipShortenedToItsCut({ trimStart: 0, trimEnd: 4, speed: 1, sourceDuration: 10, duration: 9.9 }, std),
    false
  );
  // A bad tail trimmed away, the slot still the regular one
  assert.equal(
    isClipShortenedToItsCut({ trimStart: 0, trimEnd: 9.5, speed: 1, sourceDuration: 10, duration: 9.91 }, std),
    false
  );
});

test('clips that are not a plain end cut are left to the rules they had', () => {
  const base = { trimEnd: 4, sourceDuration: 10, duration: 4 };
  assert.equal(isClipShortenedToItsCut({ ...base, trimStart: 1, speed: 1 }, std), false);
  assert.equal(isClipShortenedToItsCut({ ...base, trimStart: 0, speed: 0.5 }, std), false);
  assert.equal(isClipShortenedToItsCut({ ...base, trimStart: 0, speed: 1, partLabel: 'Parte A' }, std), false);
  assert.equal(isClipShortenedToItsCut({ ...base, trimStart: 0, speed: 1, isStaticBroll: true }, std), false);
  // Not cut at all: the whole video
  assert.equal(isClipShortenedToItsCut({ trimStart: 0, trimEnd: 10, speed: 1, sourceDuration: 10, duration: 10 }, std), false);
  assert.equal(isClipShortenedToItsCut({ trimStart: 0, speed: 1, sourceDuration: 10, duration: 4 }, std), false);
});
