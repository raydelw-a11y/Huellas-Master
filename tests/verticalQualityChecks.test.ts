import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCaptionFontOldstyle,
  checkVoiceCaptionParity,
  extractNonNumericWords,
} from '../server/verticalQualityChecks';

test('checkVoiceCaptionParity allows converting spoken numbers to digits in EN and ES', () => {
  const recipe = {
    lines: [
      {
        text: 'En mil novecientos diez, un lápiz recortó veintiocho botes del Titanic.',
        display: 'En 1910, un lápiz recortó 28 botes del Titanic.',
        en: {
          text: 'In nineteen ten, a pencil cut twenty-eight lifeboats from forty-six thousand tons.',
          display: 'In 1910, a pencil cut 28 lifeboats from 46,000 tons.',
        },
      },
      {
        text: 'Solo once personas sobrevivieron de seiscientos tripulantes.',
        display: 'Solo 11 personas sobrevivieron de 600 tripulantes.',
      },
    ],
  };
  const res = checkVoiceCaptionParity(recipe);
  assert.equal(res.ok, true, `unexpected mismatches: ${JSON.stringify(res.mismatches)}`);
  assert.equal(res.mismatches.length, 0);
});

test('checkVoiceCaptionParity catches real word changes (Palmar v4 / Titanic display drift)', () => {
  const recipe = {
    lines: [
      {
        text: 'En mil novecientos diez, un lápiz recortó veintiocho botes del Titanic por una cubierta despejada.',
        display: 'En 1911, un lápiz tachó 28 botes del Titanic por una vista.',
        en: {
          text: 'At dawn in seventeen sixteen, privateers stormed the Spanish camp.',
          display: 'At dawn in 1716, pirates raided the Spanish beach camp.',
        },
      },
    ],
  };
  const res = checkVoiceCaptionParity(recipe);
  assert.equal(res.ok, false);
  assert.equal(res.mismatches.length, 2);
  assert.equal(res.mismatches[0].lang, 'es');
  assert.ok(res.mismatches[0].removedWords.includes('recorto'));
  assert.ok(res.mismatches[0].addedWords.includes('tacho'));
  assert.equal(res.mismatches[1].lang, 'en');
  assert.ok(res.mismatches[1].addedWords.includes('pirates'));
});

test('checkCaptionFontOldstyle warns on im_fell and accepts aligned fonts', () => {
  const bad = checkCaptionFontOldstyle('im_fell');
  assert.equal(bad.ok, false);
  assert.match(bad.warning, /oldstyle/i);

  const ok = checkCaptionFontOldstyle('fjalla_one');
  assert.equal(ok.ok, true);
  assert.equal(ok.warning, '');
});

test('extractNonNumericWords strips number connectors only between numbers', () => {
  assert.deepEqual(
    extractNonNumericWords('one hundred and twenty ships and cannons'),
    ['ships', 'and', 'cannons']
  );
});
