import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeParityTokens,
  checkCaptionFontOldstyle,
  checkVoiceCaptionParity,
  extractVisibleAssTokens,
  verifyAssSubtitlesCoverWords,
} from '../server/verticalQualityChecks';

test('Skeptic #1, #2, #3: checkVoiceCaptionParity validates exact numeric values, language separation, apostrophes, and EN/ES number phrases', () => {
  // Valid number-to-digit conversions MUST pass
  const okRecipe = {
    lines: [
      {
        text: 'En mil novecientos diez, dos millones de personas miraban el mar.',
        display: 'En 1910, 2 000 000 personas miraban el mar.',
        en: {
          text: 'A thousand ships sailed in nineteen ten with forty-six thousand tons.',
          display: '1,000 ships sailed in 1910 with 46,000 tons.',
        },
      },
      {
        text: 'En julio de mil setecientos quince.',
        display: 'En julio de 1715.',
        en: {
          text: 'Once he left in seventeen sixteen, the fort fell.',
          display: 'Once he left in 1716, the fort fell.',
        },
      },
    ],
  };
  const okRes = checkVoiceCaptionParity(okRecipe);
  assert.equal(okRes.ok, true, `unexpected mismatches: ${JSON.stringify(okRes.mismatches)}`);

  // Wrong year (1910 vs 1911) MUST fail (Skeptic #1)
  const wrongYear = checkVoiceCaptionParity({
    lines: [{ text: 'En mil novecientos diez.', display: 'En 1911.' }],
  });
  assert.equal(wrongYear.ok, false);

  // Dropped English "Once" MUST fail (never treated as Spanish 11) (Skeptic #3)
  const droppedOnce = checkVoiceCaptionParity({
    lines: [{ text: 'ok', display: 'ok', en: { text: 'Once he left.', display: 'He left.' } }],
  });
  assert.equal(droppedOnce.ok, false);

  // Apostrophe contrast ("We're lost" vs "Were lost") MUST fail (Skeptic #3)
  const apostrophe = checkVoiceCaptionParity({
    lines: [{ text: 'ok', display: 'ok', en: { text: "We're lost.", display: 'Were lost.' } }],
  });
  assert.equal(apostrophe.ok, false);

  assert.deepEqual(canonicalizeParityTokens('A thousand ships', 'en'), ['#1000', 'ships']);
  assert.deepEqual(canonicalizeParityTokens('Dos millones de personas', 'es'), ['#2000000', 'personas']);
});

test('Skeptic #4 & #5: verifyAssSubtitlesCoverWords enforces multiplicity, layer >= 2, and cumulative alpha visibility', () => {
  // Cumulative alpha: `{\alpha&HFF&}{\b1}HIDDEN` MUST stay invisible!
  assert.deepEqual(
    extractVisibleAssTokens('{\\an2}WATCHED {\\alpha&HFF&}{\\b1}HIDDEN {\\alpha&H00&}SILVER'),
    ['watched', 'silver']
  );

  // Repeated word "never never again": single "NEVER AGAIN" MUST fail (Skeptic #4)
  const repWords = [{ word: 'never' }, { word: 'never' }, { word: 'again' }];
  const singleNeverAss = [
    '[Events]',
    'Dialogue: 2,0:00:01.00,0:00:02.00,OpusMain,,0,0,0,,{\\an2}NEVER AGAIN',
  ].join('\n');
  const repRes = verifyAssSubtitlesCoverWords(singleNeverAss, repWords);
  assert.equal(repRes.ok, false);
  assert.deepEqual(repRes.missingWords, ['never']);

  // Layer 1 (underlay) or hidden alpha MUST NOT count as visible (Skeptic #5)
  const hiddenAss = [
    '[Events]',
    'Dialogue: 1,0:00:01.00,0:00:02.00,OpusMain,,0,0,0,,{\\an2}WATCHED OVER',
    'Dialogue: 2,0:00:01.00,0:00:02.00,OpusMain,,0,0,0,,{\\an2}WATCHED {\\alpha&HFF&}{\\b1}OVER',
  ].join('\n');
  const hidRes = verifyAssSubtitlesCoverWords(hiddenAss, [{ word: 'watched' }, { word: 'over' }]);
  assert.equal(hidRes.ok, false);
  assert.deepEqual(hidRes.missingWords, ['over']);

  // Complete visible layer 2 ASS passes
  const goodAss = [
    '[Events]',
    'Dialogue: 2,0:00:01.00,0:00:01.50,OpusMain,,0,0,0,,{\\an2}NEVER NEVER AGAIN',
  ].join('\n');
  assert.equal(verifyAssSubtitlesCoverWords(goodAss, repWords).ok, true);
});

test('checkCaptionFontOldstyle warns on im_fell and accepts aligned fonts', () => {
  assert.equal(checkCaptionFontOldstyle('im_fell').ok, false);
  assert.equal(checkCaptionFontOldstyle('fjalla_one').ok, true);
});
