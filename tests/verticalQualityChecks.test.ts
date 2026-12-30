import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCaptionFontOldstyle,
  checkVoiceCaptionParity,
  extractNonNumericWords,
  verifyAssSubtitlesCoverWords,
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

test('verifyAssSubtitlesCoverWords passes when every spoken word is painted with positive duration and catches missing words', () => {
  const words = [
    { word: 'watched' },
    { word: 'over' },
    { word: 'silver' },
    { word: 'salvaged' },
  ];
  const completeAss = [
    '[Events]',
    'Dialogue: 2,0:00:10.00,0:00:10.50,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}{\\1c&H00FFFFFF&}WATCHED{\\1c&H00FFFFFF&} OVER',
    'Dialogue: 2,0:00:10.50,0:00:11.00,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}WATCHED {\\1c&H00FFFFFF&}OVER{\\1c&H00FFFFFF&}',
    'Dialogue: 2,0:00:11.00,0:00:11.60,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}{\\1c&H00FFFFFF&}SILVER{\\1c&H00FFFFFF&} SALVAGED',
  ].join('\n');
  assert.equal(verifyAssSubtitlesCoverWords(completeAss, words).ok, true);

  // Missing "over" and zero-duration Dialogue for "silver" MUST fail!
  const brokenAss = [
    '[Events]',
    'Dialogue: 2,0:00:10.00,0:00:10.50,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}WATCHED',
    'Dialogue: 2,0:00:11.00,0:00:11.00,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}SILVER',
    'Dialogue: 2,0:00:11.10,0:00:11.60,OpusMain,,0,0,0,,{\\an2\\pos(720,1920)}SALVAGED',
  ].join('\n');
  const bad = verifyAssSubtitlesCoverWords(brokenAss, words);
  assert.equal(bad.ok, false);
  assert.ok(bad.missingWords.includes('over'));
  assert.ok(bad.missingWords.includes('silver'));
});
