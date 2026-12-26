// Adapting viral clip times onto another language's track (src/utils/viralLang.ts).
// Run: npx tsx --test tests/viralLangAdapt.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adaptViralClipTimesToLang, type ViralLangSentence } from '../src/utils/viralLang';

test('#10/24 regression: a startSec that lands in the first half of an English sentence does not skip that sentence', () => {
  const sentences: ViralLangSentence[] = [
    { start: 230.0, end: 238.2 },
    // "Moreover, contrary to the myth of a filthy Middle Ages, the aristocracy practiced strict hygiene."
    { start: 239.84, end: 246.4 },
    // "In private bath chambers..."
    { start: 246.7, end: 252.0 },
    { start: 270.0, end: 277.6 },
  ];
  const adapted = adaptViralClipTimesToLang({ startSec: 240.55, endSec: 278.0 }, sentences);
  assert.equal(adapted.startSec, 240.55, 'keeps the hand-picked start instead of jumping to 246.7');
  assert.equal(adapted.endSec, 277.75);
  // Idempotent when applied twice
  const twice = adaptViralClipTimesToLang(adapted, sentences);
  assert.deepEqual(twice, adapted);
});

test('a trailing tail of the previous sentence (< half left) is still skipped to the next sentence', () => {
  const sentences: ViralLangSentence[] = [
    // Previous sentence started 8 s earlier and spills 1.2 s past startSec=100
    { start: 92.0, end: 101.2 },
    { start: 101.5, end: 107.0 },
    { start: 107.4, end: 115.0 },
  ];
  const adapted = adaptViralClipTimesToLang({ startSec: 100.0, endSec: 116.0 }, sentences);
  assert.equal(adapted.startSec, 101.42, 'skips the trailing tail of the previous sentence');
  assert.equal(adapted.endSec, 115.15);
  assert.deepEqual(adaptViralClipTimesToLang(adapted, sentences), adapted);
});

test('a startSec right before the first sentence still snaps cleanly to it', () => {
  const sentences: ViralLangSentence[] = [
    { start: 239.84, end: 246.4 },
    { start: 246.7, end: 252.0 },
  ];
  const adapted = adaptViralClipTimesToLang({ startSec: 239.7, endSec: 252.5 }, sentences);
  assert.equal(adapted.startSec, 239.76);
  assert.equal(adapted.endSec, 252.15);
});
