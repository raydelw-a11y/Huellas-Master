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
  assert.equal(badDesc.checked.subtitles, false, 'empty srt must report subtitles as unchecked');
  assert.equal(badDesc.checked.voice, true);
  assert.equal(badDesc.checked.description, true);

  // 5. Skeptic R1 #2: Good subtitles MUST NOT mask a bad primary voice script!
  const goodSrtBadVoice = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a trace. Here, we follow its trail.\n',
    docLang: 'en',
    docScript: 'Every story leaves a mark. Here, we follow its trail.',
  });
  assert.equal(goodSrtBadVoice.ok, false, 'bad voice narration must fail even when subtitles are official');
  assert.ok(goodSrtBadVoice.issues.some((i) => i.where === 'voice'));
  assert.equal(goodSrtBadVoice.checked.voice, true);
  assert.equal(goodSrtBadVoice.checked.subtitles, true);

  // 6. Skeptic R2 #2: Spanish primary narration with altered slogan + good English subtitles (otherVoice:false) MUST still catch bad Spanish narration!
  const crossLangBadVoice = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nThis is the full documentary. Every story leaves a trace. Here, we follow its trail.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una marca. Aquí seguimos sus rastros.',
    otherVoice: false,
  });
  assert.equal(crossLangBadVoice.ok, false, 'cross-language good subtitles MUST NOT mask bad primary voice script');
  assert.ok(crossLangBadVoice.issues.some((i) => i.where === 'voice'));
  assert.equal(crossLangBadVoice.checked.voice, true);
  assert.equal(crossLangBadVoice.checked.subtitles, true);

  // 7. Skeptic R3 #3: Good Spanish primary narration + good English subtitles (otherVoice:false) MUST NOT be blocked by an unused bad EN voice track!
  const crossLangCleanPrimary = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nThis is the full documentary. Every story leaves a trace. Here, we follow its trail.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
    otherVoice: false,
    savedTrackStatus: () => ({
      state: 'warning',
      warning: 'OLD UNUSED EN VOICE TRACK WARNING',
      checked: { voice: true, subtitles: true, description: false },
    }),
  });
  assert.equal(crossLangCleanPrimary.ok, true, 'unused EN voice track must NEVER block an export carrying clean ES primary voice');

  // 8. Skeptic R4 #1: Missing/unverified saved track on otherVoice:true MUST fail closed (`ok: false`, `checked.voice: false`) even when subtitles are present!
  const missingOtherTrack = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nThis is the full documentary. Every story leaves a trace. Here, we follow its trail.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
    otherVoice: true,
    savedTrackStatus: () => ({
      state: 'missing',
      warning: '',
      checked: { voice: false, subtitles: false, description: false },
    }),
  });
  assert.equal(missingOtherTrack.ok, false, 'unverified otherVoice track MUST fail closed even with good subtitles');
  assert.equal(missingOtherTrack.checked.voice, false, 'missing saved track must report checked.voice=false');
  assert.equal(missingOtherTrack.checked.subtitles, true);

  // 9. Skeptic R4 #3: Two different EN voice files — matching verified saved track passes, non-matching external file fails closed!
  const matchedVoice = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a trace. Here, we follow its trail.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
    otherVoice: true,
    savedTrackStatus: () => ({
      state: 'ok',
      warning: '',
      checked: { voice: true, subtitles: true, description: true },
    }),
  });
  assert.equal(matchedVoice.ok, true);
  assert.equal(matchedVoice.checked.voice, true);

  const unmatchedVoice = verifyExportOfficialSlogan({
    srt: '1\n00:00:01,000 --> 00:00:05,000\nEvery story leaves a trace. Here, we follow its trail.\n',
    docLang: 'es',
    docScript: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
    otherVoice: true,
    savedTrackStatus: () => ({
      state: 'warning',
      warning: 'El archivo de voz seleccionado no coincide con la pista guardada comprobada de ese idioma.',
      checked: { voice: false, subtitles: true, description: true },
    }),
  });
  assert.equal(unmatchedVoice.ok, false, 'non-matching external EN voice file must fail closed');
  assert.equal(unmatchedVoice.checked.voice, false);

  // 10. extractPlaqueTexts collects text fields safely
  assert.deepEqual(extractPlaqueTexts([{ line1: 'Hello', line2: 'World', ignored: 123 }, null]), ['Hello', 'World']);
});
