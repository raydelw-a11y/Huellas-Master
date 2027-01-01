// The words of the captions in capitals (Viral Clips, trailers, the 9:16 editor and the hook), without their punctuation.
// Run: npx tsx --test tests/viralCaptionWords.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VIRAL_CAPTION_SAFE_CHARS,
  buildViralCaptionChunks,
  captionTextWords,
  cleanViralCaptionWord,
  separateJoinedCaptionWords,
  shownCaptionWordStarts,
  viralCaptionLineShrink,
  viralCaptionWords,
} from '../src/utils/viralClipCuts';
import { hookCaptions } from '../src/utils/hookBlock';

const spoken = (text: string) => text.split(' ').map((word, i) => ({ word, start: i * 0.3, end: i * 0.3 + 0.3 }));
const shown = (text: string, lang = 'en') =>
  buildViralCaptionChunks(spoken(text), { wordsPerLine: 3, lang }).map((l) => l.map((w) => w.word).join(' ').toUpperCase()).join(' / ');

test('the four captions Gemini found wrong in the viral of 12/25 (Video 30, in English)', () => {
  assert.match(shown("the Louvre's aristocracy fell"), /^THE LOUVRE'S/);
  assert.match(shown('of their diet—80% wild game'), /THEIR DIET 80%|DIET \/ 80%|DIET 80%/);
  assert.match(shown('and sweet wines—gave them gout'), /WINES (?:\/ )?GAVE/);
  assert.match(shown('the peasant women’s bread'), /PEASANT (?:\/ )?WOMEN'S/);
});

test('two joined words share the time they had, in order, and the rest do not change', () => {
  const words = [{ word: 'their', start: 1, end: 1.2 }, { word: 'diet—80%', start: 1.2, end: 1.8, extra: 1 }, { word: 'game.', start: 1.8, end: 2 }];
  const apart = separateJoinedCaptionWords(words as any);
  assert.deepEqual(apart.map((w) => [w.word, w.start, w.end]), [['their', 1, 1.2], ['diet—', 1.2, 1.6], ['80%', 1.6, 1.8], ['game.', 1.8, 2]]);
  assert.equal((apart[2] as any).extra, 1);
  assert.equal(apart[0], words[0]);
});

test('what is one word stays one, and the signs still go', () => {
  for (const [word, caption] of [
    ["didn't", "didn't"], ['O’Higgins', "O'Higgins"], ["1920's", "1920's"], ["'sal'", 'sal'], ["sailors'", "sailors'"], ['makers’.', "makers'"], ["'nobles'", 'nobles'], ["sal'", 'sal'], ['«sal»,', 'sal'],
    ['¿Quién', 'Quién'], ['¡Tierra!', 'Tierra'], ['corazón.', 'corazón'], ['pingüino', 'pingüino'], ['$15.40', '$15.40'], ['1,500', '1,500'],
    ['5:30', '5:30'], ['well-known', 'well-known'], ['—', ''], ['...', ''], ['1715–1716', '1715-1716'], ['3.5', '3.5'],
  ]) {
    assert.equal(cleanViralCaptionWord(word), caption, word);
    assert.deepEqual(captionTextWords(word), caption ? [caption] : [], word);
  }
  for (const [text, words] of [
    ['hambre—murió de sed', ['hambre', 'murió', 'de', 'sed']],
    ['«la sal»—dijo—era cara', ['la', 'sal', 'dijo', 'era', 'cara']],
    ['wait...what', ['wait', 'what']], ['espera…¿quién', ['espera', 'quién']],
    ['ships — eleven', ['ships', 'eleven']], ['the 1712–1715 fleet', ['the', '1712-1715', 'fleet']], ['1716—December 27', ['1716', 'December', '27']],
    ['—and then', ['and', 'then']], ['and then—', ['and', 'then']],
  ] as const) assert.deepEqual(captionTextWords(text), words, text);
});

test('figures joined by a dash come apart once they are in words, and years stay together', () => {
  assert.match(shown('sank in 1924—204 years after the wreck').replace(/ \/ /g, ' '), /IN 1924 TWO HUNDRED FOUR YEARS/);
  assert.match(shown('with 20–30 ships').replace(/ \/ /g, ' '), /TWENTY THIRTY SHIPS/);
  assert.match(shown('the 1712–1715 fleet').replace(/ \/ /g, ' '), /THE 1712-1715 FLEET/);
  const timed = viralCaptionWords(spoken('in 1924—204 years after'), 'en');
  timed.forEach((w, i) => assert.ok(w.end >= w.start && (i === 0 || w.start >= timed[i - 1].end - 0.002), `${w.word} ${w.start}`));
});

test('a line never joins two sentences written with a dash and no space, and a Spanish quote closes', () => {
  assert.equal(shown('he said.—Then she left'), 'HE SAID / THEN SHE LEFT');
  assert.deepEqual(captionTextWords("'las dos hermanas'", 'es'), ['las', 'dos', 'hermanas']);
  assert.deepEqual(captionTextWords("the sailors' ears", 'en'), ['the', "sailors'", 'ears']);
  assert.ok(captionTextWords('—'.repeat(5000)).length <= 1);
});

test('the 9:16 editor keeps the real moments of the other words when one is split', () => {
  assert.deepEqual(shownCaptionWordStarts('their diet—80% wild', [0, 2, 2.7], 3.2).map((t) => Number(t.toFixed(2))), [0, 2, 2.4, 2.7]);
  assert.deepEqual(shownCaptionWordStarts('ships — eleven', [1, 1.5, 2], 3), [1, 2]);
  assert.deepEqual(shownCaptionWordStarts('one two', [1], 3), [1]);
});

test('the hook and the 9:16 editor write them the same way', () => {
  const hook: any = { audio: [{ kind: 'voice', volume: 1, startSec: 0, durSec: 4, text: "The Louvre's diet—80% wild game." }] };
  assert.equal(hookCaptions(hook, { plain: true, maxChars: 60, lang: 'en' }).map((c) => c.text).join(' '), "THE LOUVRE'S DIET 80% WILD GAME");
});

test('#11/24 regression: a figure and its scale word never split across two caption lines ("10 / thousand-gallon")', () => {
  const showWith = (text: string, opts: { wordsPerLine?: number; maxChars?: number; lang?: string } = {}) =>
    buildViralCaptionChunks(spoken(text), { wordsPerLine: opts.wordsPerLine ?? 3, maxChars: opts.maxChars, lang: opts.lang ?? 'en' })
      .map((l) => l.map((w) => w.word).join(' ').toUpperCase())
      .join(' / ');

  assert.equal(showWith('building 10,000-gallon tanks'), 'BUILDING / 10 THOUSAND-GALLON / TANKS');
  assert.equal(showWith('building 10,000-gallon tanks', { maxChars: 15 }), 'BUILDING / 10 THOUSAND-GALLON / TANKS');
  assert.equal(showWith('building 10 thousand-gallon tanks'), 'BUILDING / 10 THOUSAND-GALLON / TANKS');
  assert.equal(showWith('nearly 11,000 sailors', { maxChars: 15 }), 'NEARLY / 11 THOUSAND / SAILORS');
  assert.equal(showWith('over 5 million dollars', { wordsPerLine: 2 }), 'OVER / 5 MILLION / DOLLARS');
  assert.equal(showWith('aproximadamente 11 mil marineros', { lang: 'es' }), 'APROXIMADAMENTE / 11 MIL MARINEROS');
  // A sentence break after a year still breaks before "Thousands"
  assert.equal(showWith('in 1924. Thousands died'), 'IN 1924 / THOUSANDS DIED');
});

test('#21 Mariel ASS safe-margin shrink: glyph-weighted + active-scale aware (>=14% margins without over-shrinking narrow lines)', () => {
  assert.equal(VIRAL_CAPTION_SAFE_CHARS, 10.5);
  // Short lines stay at full font size
  assert.equal(viralCaptionLineShrink([{ word: 'IN' }, { word: '1980' }], 1), 1);
  assert.equal(viralCaptionLineShrink([{ word: 'THE' }, { word: 'HARBOR' }], 1), 1);
  // #21 Mariel wide 2-word chunks (14.6 weighted units: previously 88.6% width / R=5.89%) shrink to ~64% width (>=18% side margins)
  const shrinkMariel1 = viralCaptionLineShrink([{ word: 'VOYAGE' }, { word: 'DEMANDED' }], 1);
  const shrinkMariel2 = viralCaptionLineShrink([{ word: 'THOUSAND' }, { word: 'CUBANS' }], 1);
  assert.ok(shrinkMariel1 > 0.68 && shrinkMariel1 < 0.75, `expected ~0.718, got ${shrinkMariel1}`);
  assert.ok(shrinkMariel2 > 0.68 && shrinkMariel2 < 0.75, `expected ~0.719, got ${shrinkMariel2}`);
  // Skeptic #1/#2: narrow-letter 16-char line stays significantly larger than wide-letter 11-char line
  const narrowShrink = viralCaptionLineShrink([{ word: 'MILLIONS' }, { word: 'ILLICIT' }], 1);
  const wide11Shrink = viralCaptionLineShrink([{ word: 'WMWMWMWMWMW' }], 1);
  assert.ok(narrowShrink > 0.9, `narrow line should stay large, got ${narrowShrink}`);
  assert.ok(wide11Shrink < 0.76, `all-wide 11-char line must shrink inside >=14% margin, got ${wide11Shrink}`);
  // Pop animation (1.26x peak) shrinks tighter than default (1.08x) so peak frame stays inside >=14% margins
  const popShrink = viralCaptionLineShrink([{ word: 'VOYAGE' }, { word: 'DEMANDED' }], 1, 1.26);
  assert.ok(popShrink < shrinkMariel1, 'pop 1.26x peak must shrink tighter than 1.08x');
  // Larger user fontSizeScale (1.25x) shrinks proportionally tighter
  const shrinkScaled = viralCaptionLineShrink([{ word: 'THOUSAND' }, { word: 'CUBANS' }], 1.25);
  assert.ok(shrinkScaled < shrinkMariel2, 'fontSizeScale > 1 must shrink tighter to preserve >=14% side margins');
});
