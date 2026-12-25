// The words of the captions in capitals (Viral Clips, trailers, the 9:16 editor and the hook), without their punctuation.
// Run: npx tsx --test tests/viralCaptionWords.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildViralCaptionChunks, captionTextWords, cleanViralCaptionWord, separateJoinedCaptionWords } from '../src/utils/viralClipCuts';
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

test('the hook and the 9:16 editor write them the same way', () => {
  const hook: any = { audio: [{ kind: 'voice', volume: 1, startSec: 0, durSec: 4, text: "The Louvre's diet—80% wild game." }] };
  assert.equal(hookCaptions(hook, { plain: true, maxChars: 60, lang: 'en' }).map((c) => c.text).join(' '), "THE LOUVRE'S DIET 80% WILD GAME");
});
