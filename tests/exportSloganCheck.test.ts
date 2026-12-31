import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyExportOfficialSlogan, extractPlaqueTexts } from '../server/exportSlogan';

test('verifyExportOfficialSlogan checks voice, plaques, subtitles, and description per language', () => {
  // 1. Wrong EN slogan on closing plaque -> caught even when subtitles are official!
  const badPlaque = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a trace. Here, we follow its trail.\n',
    docLang: 'en',
    docScript: 'Every story leaves a trace. Here, we follow its trail.',
    docGraphics: [{ type: 'closing_card', line1: 'Every story leaves a mark.', line2: 'Here, we follow its tracks.' }],
  });
  assert.equal(badPlaque.ok, false);
  assert.ok(badPlaque.issues.some((i) => i.where === 'plaque'), 'must catch altered slogan on closing plaque');
  assert.match(badPlaque.warning, /placa en pantalla/i);

  // 2. Wrong EN slogan in subtitles AND saved EN track on a Spanish documentary -> catches both
  const badEnDub = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a mark. Here, we follow its traces.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
    otherVoice: true,
    savedTrack: (lang) =>
      lang === 'en' ? 'El eslogan oficial está cambiado en la voz en inglés: dice «Every story leaves a mark».' : '',
  });
  assert.equal(badEnDub.ok, false);
  assert.equal(badEnDub.lang, 'en');
  assert.ok(badEnDub.issues.some((i) => i.where === 'subtitles'));
  assert.ok(badEnDub.issues.some((i) => i.where === 'voice'));

  // 3. Official EN slogan everywhere (voice, plaque, subtitles, description) -> ok: true
  const allGood = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a trace. Here, we follow its trail.\n',
    docLang: 'en',
    docScript: 'Every story leaves a trace. Here, we follow its trail.',
    docDescription: 'Full documentary. Every story leaves a trace. Here, we follow its trail.',
    docGraphics: [{ type: 'closing_card', line1: 'Every story leaves a trace.', line2: 'Here, we follow its trail.' }],
  });
  assert.equal(allGood.ok, true);
  assert.equal(allGood.issues.length, 0);

  // 4. Wrong primary description -> caught
  const badDesc = verifyExportOfficialSlogan({
    srt: '',
    docLang: 'en',
    docScript: 'Every story leaves a trace. Here, we follow its trail.',
    docDescription: 'Every story leaves a mark. Here, we follow its trail.',
  });
  assert.equal(badDesc.ok, false);
  assert.ok(badDesc.issues.some((i) => i.where === 'description'));

  // 5. extractPlaqueTexts collects text fields safely
  assert.deepEqual(extractPlaqueTexts([{ line1: 'Hello', line2: 'World', ignored: 123 }, null]), ['Hello', 'World']);
});
