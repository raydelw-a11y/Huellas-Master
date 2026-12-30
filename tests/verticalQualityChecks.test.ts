import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeParityTokens,
  checkCaptionFontOldstyle,
  checkSplitCaptionBreaks,
  checkVoiceCaptionParity,
  extractVisibleAssTokens,
  runMusicBedCheck,
  runTrailingBlackCheck,
  runVerticalCaptionCheck,
  runVoiceMusicBalanceCheck,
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
  // Skeptic R2 #3: ranges ("entre dos y tres días" / "between two and three days") MUST NOT sum to 5!
  assert.deepEqual(canonicalizeParityTokens('Entre dos y tres días', 'es'), ['entre', '#2', 'y', '#3', 'dias']);
  assert.deepEqual(canonicalizeParityTokens('Between two and three days', 'en'), ['between', '#2', 'and', '#3', 'days']);
  assert.equal(
    checkVoiceCaptionParity({ lines: [{ text: 'Entre dos y tres días.', display: 'Entre 2 y 3 días.' }] }).ok,
    true
  );
  assert.equal(
    checkVoiceCaptionParity({ lines: [{ text: 'Entre dos y tres días.', display: 'Entre 5 días.' }] }).ok,
    false
  );
  // Skeptic R2 #4: Spanish long scale ("mil millones" = 1e9, "un billón" = 1e12)
  assert.deepEqual(canonicalizeParityTokens('Mil millones de reales', 'es'), ['#1000000000', 'reales']);
  assert.deepEqual(canonicalizeParityTokens('Un billón', 'es'), ['#1000000000000']);
  assert.equal(
    checkVoiceCaptionParity({ lines: [{ text: 'Mil millones de reales.', display: '1 000 000 000 reales.' }] }).ok,
    true
  );
});

test('Skeptic #4/#5 & R2 #1/#2/#5: verifyAssSubtitlesCoverWords handles reveal suffix, distinct same-text blocks, and maxDurSec', () => {
  // Cumulative alpha: `{\alpha&HFF&}{\b1}HIDDEN` MUST stay invisible!
  assert.deepEqual(
    extractVisibleAssTokens('{\\an2}WATCHED {\\alpha&HFF&}{\\b1}HIDDEN {\\alpha&H00&}SILVER'),
    ['watched', 'silver']
  );

  // Skeptic R2 #1: progressive reveal "NEVER" -> "NEVER AGAIN" MUST NOT satisfy "never never again"
  const repWords = [{ word: 'never' }, { word: 'never' }, { word: 'again' }];
  const revealAss = [
    '[Events]',
    'Dialogue: 2,0:00:01.00,0:00:01.50,OpusMain,,0,0,0,,{\\an2}NEVER {\\alpha&HFF&}AGAIN',
    'Dialogue: 2,0:00:01.50,0:00:02.00,OpusMain,,0,0,0,,{\\an2}NEVER AGAIN',
  ].join('\n');
  const repRes = verifyAssSubtitlesCoverWords(revealAss, repWords);
  assert.equal(repRes.ok, false);
  assert.deepEqual(repRes.missingWords, ['never']);

  // Skeptic R2 #2: two independent "NO" blocks at 1 s and 5 s MUST both be counted!
  const twoNosAss = [
    '[Events]',
    'Dialogue: 2,0:00:01.00,0:00:01.50,OpusMain,,0,0,0,,{\\an2}NO',
    'Dialogue: 2,0:00:05.00,0:00:05.50,OpusMain,,0,0,0,,{\\an2}NO',
  ].join('\n');
  assert.equal(verifyAssSubtitlesCoverWords(twoNosAss, [{ word: 'no' }, { word: 'no' }]).ok, true);

  // Skeptic R2 #5: a word starting after maxDurSec (10.02 s in a 10.0 s video) MUST NOT count as painted!
  const pastEndAss = [
    '[Events]',
    'Dialogue: 2,0:00:09.90,0:00:10.00,OpusMain,,0,0,0,,{\\an2}WATCHED',
    'Dialogue: 2,0:00:10.02,0:00:10.06,OpusMain,,0,0,0,,{\\an2}SILVER',
  ].join('\n');
  const pastRes = verifyAssSubtitlesCoverWords(pastEndAss, [{ word: 'watched' }, { word: 'silver' }], { maxDurSec: 10.0 });
  assert.equal(pastRes.ok, false);
  assert.deepEqual(pastRes.missingWords, ['silver']);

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

test('checkVoiceCaptionParity supports spoken/written decimals in ES (coma/punto) and EN (point)', () => {
  // Exact real-world case reported by Viral Clips on #9 San José v2 (Line 3)
  const sanJoseRes = checkVoiceCaptionParity({
    lines: [
      {
        text: 'El galeón medía treinta y ocho coma nueve metros de eslora.',
        display: 'El galeón medía 38,9 metros de eslora.',
        en: {
          text: 'The galleon measured thirty-eight point nine meters long.',
          display: 'The galleon measured 38.9 meters long.',
        },
      },
      {
        text: 'Costó uno punto cinco millones de reales y cero coma cero cinco gramos.',
        display: 'Costó 1,5 millones de reales y 0,05 gramos.',
        en: {
          text: 'It weighed three point one four tons and one point five million coins.',
          display: 'It weighed 3.14 tons and 1.5 million coins.',
        },
      },
    ],
  });
  assert.equal(sanJoseRes.ok, true, `unexpected decimal mismatches: ${JSON.stringify(sanJoseRes.mismatches)}`);

  // Skeptic #3: exact decimal scaling ("four point one million" === "4,100,000", no IEEE-754 float drift!)
  assert.equal(
    checkVoiceCaptionParity({
      lines: [
        {
          text: 'Cuarenta y seis mil toneladas y tres coma uno cuatro uno metros.',
          display: '46,000 toneladas y 3,141 metros.',
          en: {
            text: 'Four point one million coins weighed forty-six thousand tons.',
            display: '4,100,000 coins weighed 46,000 tons.',
          },
        },
      ],
    }).ok,
    true
  );
  // Skeptic #4: "cuarenta y seis" (46) MUST NOT match "46,000"!
  assert.equal(
    checkVoiceCaptionParity({
      lines: [{ text: 'Cuarenta y seis toneladas.', display: '46,000 toneladas.' }],
    }).ok,
    false
  );

  // Skeptic R2 #3: "cinco metros" MUST NOT match "0,005 metros" (leading 0 is never thousands);
  // "uno coma dos tres cuatro millones" MUST match "1,234 millones" (original decimal preserved before scaling)!
  assert.equal(
    checkVoiceCaptionParity({
      lines: [{ text: 'Cinco metros.', display: '0,005 metros.' }],
    }).ok,
    false
  );
  // Skeptic R3 #4: "cinco metros" MUST ALSO fail against "0.005 metros" (dot with leading zero is never thousands!)
  assert.equal(
    checkVoiceCaptionParity({
      lines: [{ text: 'Cinco metros.', display: '0.005 metros.' }],
    }).ok,
    false
  );
  assert.equal(
    checkVoiceCaptionParity({
      lines: [{ text: 'Uno coma dos tres cuatro millones.', display: '1,234 millones.' }],
    }).ok,
    true
  );

  // Wrong decimal digit MUST still fail!
  assert.equal(
    checkVoiceCaptionParity({
      lines: [
        {
          text: 'Medía treinta y ocho coma nueve metros.',
          display: 'Medía 38,8 metros.',
        },
      ],
    }).ok,
    false
  );
  assert.equal(
    checkVoiceCaptionParity({
      lines: [
        {
          text: 'ok',
          display: 'ok',
          en: { text: 'It was thirty-eight point nine meters.', display: 'It was 38.7 meters.' },
        },
      ],
    }).ok,
    false
  );
  // Non-numeric "point" / "punto" MUST stay as a real word (never silently dropped)
  assert.equal(
    checkVoiceCaptionParity({
      lines: [
        {
          text: 'En ese punto salió.',
          display: 'En ese momento salió.',
          en: { text: 'At that point he left.', display: 'At that moment he left.' },
        },
      ],
    }).ok,
    false
  );
});

test('checkCaptionFontOldstyle warns on all 9 Video Auditor CoreText oldstyle fonts and accepts aligned fonts', () => {
  const oldstyleCases = [
    'im_fell',
    'IMFeENsc28P.ttf',
    'cinzel_decorative',
    'CinzelDecorative-Bold.ttf',
    'uncial_antiqua',
    'UncialAntiqua-Regular.ttf',
    'playfair',
    'PlayfairDisplay-Bold.ttf',
    'almendra',
    'Almendra-Bold.ttf',
    'georgia',
    'Georgia.ttf',
    'Georgia-Bold.ttf',
    'zilla_slab',
    'ZillaSlab-Bold.ttf',
    'metamorphous',
    'Metamorphous-Regular.ttf',
  ];
  for (const font of oldstyleCases) {
    const res = checkCaptionFontOldstyle(font);
    assert.equal(res.ok, false, `expected oldstyle warning for ${font}`);
    assert.match(res.warning, /AVISO/i);
  }
  // Aligned lining-figure fonts (including regular cinzel, distinct from cinzel_decorative!) MUST pass
  for (const okFont of ['fjalla_one', 'bebas_neue', 'cinzel', 'Cinzel-Bold.ttf', 'montserrat']) {
    assert.equal(checkCaptionFontOldstyle(okFont).ok, true, `unexpected warning for ${okFont}`);
  }
});

test('runVerticalCaptionCheck parses smallCaptionDigits JSON in AVISO mode and skips cleanly when missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vcc-'));
  try {
    const dummyVideo = path.join(tmpDir, 'dummy.mp4');
    fs.writeFileSync(dummyVideo, 'fake');
    const flaggedScript = path.join(tmpDir, 'flagged.py');
    fs.writeFileSync(
      flaggedScript,
      `import json\nprint(json.dumps({"ok": True, "file": "dummy.mp4", "smallCaptionDigits": {"flagged": True, "threshold": 0.8, "mixedSampleCount": 5, "medianInkRatio": 0.537}}))\n`
    );
    const cleanScript = path.join(tmpDir, 'clean.py');
    fs.writeFileSync(
      cleanScript,
      `import json\nprint(json.dumps({"ok": True, "file": "dummy.mp4", "smallCaptionDigits": {"flagged": False, "threshold": 0.8, "mixedSampleCount": 5, "medianInkRatio": 1.0}}))\n`
    );

    const flaggedRes = await runVerticalCaptionCheck(dummyVideo, { scriptPath: flaggedScript });
    assert.equal(flaggedRes.ok, false);
    assert.equal(flaggedRes.smallCaptionDigits, true);
    assert.equal(flaggedRes.medianInkRatio, 0.537);
    assert.equal(flaggedRes.mixedSampleCount, 5);
    assert.equal(flaggedRes.warnings.length, 1);
    assert.match(flaggedRes.warnings[0], /AVISO/);

    const cleanRes = await runVerticalCaptionCheck(dummyVideo, { scriptPath: cleanScript });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.smallCaptionDigits, false);
    assert.equal(cleanRes.warnings.length, 0);

    const missingRes = await runVerticalCaptionCheck(path.join(tmpDir, 'nope.mp4'), { scriptPath: flaggedScript });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.skipped, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkSplitCaptionBreaks flags FE-003 v3 sentence/dash/quote breaks and ignores abbreviations & clean cues', () => {
  const bad = checkSplitCaptionBreaks([
    '[0:01.0] "We are all',
    '[0:02.0] alone." Graveley, England.',
    '[0:03.0] — and no',
    '[0:04.0] No relations! No',
    '[0:05.0] — "George and',
    '[0:06.0] Charles" — to',
  ]);
  assert.equal(bad.ok, false);
  assert.equal(bad.flagged, true);
  assert.ok(bad.issues.some((i) => i.kind === 'split_short_quote'));
  assert.ok(bad.issues.some((i) => i.kind === 'mid_cue_sentence_break'));
  assert.ok(bad.issues.some((i) => i.kind === 'leading_dash_fragment'));
  assert.match(bad.warnings[0], /AVISO/);

  const clean = checkSplitCaptionBreaks([
    { t: '0:01', text: 'St. Botolph Church, c. 1873.' },
    { t: '0:02', text: 'Mr. Smith walked home.' },
    { t: '0:03', text: '"We are all alone."' },
    { t: '0:04', text: 'Titanic' },
  ]);
  assert.equal(clean.ok, true);
  assert.equal(clean.flagged, false);
  assert.equal(clean.issues.length, 0);

  // Skeptic R1 #3 & Duda: closing quote followed by a brand-new opening quote MUST NOT be flagged as split_short_quote,
  // and Spanish accented/inverted-punctuation breaks MUST be caught!
  const twoQuotes = checkSplitCaptionBreaks([
    '[0:01.0] "This is a long quotation that spans across',
    '[0:02.0] several words and ends cleanly here."',
    '[0:03.0] "And here starts another long quotation that also',
    '[0:04.0] spans more than six words before ending."',
  ]);
  assert.equal(twoQuotes.issues.some((i) => i.kind === 'split_short_quote'), false);

  const esBreak = checkSplitCaptionBreaks([
    '[0:05.0] Terminó. Él volvió',
    '[0:06.0] ¿Qué pasó? ¿Por qué?',
  ]);
  assert.equal(esBreak.ok, false);
  assert.equal(esBreak.affectedCueCount, 2);

  // Skeptic R2 #3/#4: middle cue closes one short quote and opens a second short quote -> BOTH detected, all 3 cues counted
  const chainedQuotes = checkSplitCaptionBreaks([
    '[0:01.0] “Buenos',
    '[0:02.0] días” y “Hasta',
    '[0:03.0] mañana”',
  ]);
  assert.equal(chainedQuotes.issues.filter((i) => i.kind === 'split_short_quote').length, 2);
  assert.equal(chainedQuotes.affectedCueCount, 3);
});

test('runMusicBedCheck parses synthetic drone vs nearly_silent_audio vs real music JSON in AVISO mode and skips cleanly when missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mbc-'));
  try {
    const dummyVideo = path.join(tmpDir, 'dummy.mp4');
    fs.writeFileSync(dummyVideo, 'fake');
    const flaggedScript = path.join(tmpDir, 'flagged.mjs');
    fs.writeFileSync(
      flaggedScript,
      `console.log(JSON.stringify({ ok: true, file: "dummy.mp4", mode: "mp4", flagged: true, reasons: ["pause_bed_mostly_subbass", "narrow_mono_drone_bed"], metrics: { lowPct: 95.2, midPct: 3.0 } }));\n`
    );
    const silentScript = path.join(tmpDir, 'silent.mjs');
    fs.writeFileSync(
      silentScript,
      `console.log(JSON.stringify({ ok: true, file: "dummy.mp4", mode: "mp4", flagged: true, reason: "nearly_silent_audio" }));\n`
    );
    const cleanScript = path.join(tmpDir, 'clean.mjs');
    fs.writeFileSync(
      cleanScript,
      `console.log(JSON.stringify({ ok: true, file: "dummy.mp4", mode: "mp4", flagged: false, reasons: [], metrics: { lowPct: 38.0, midPct: 48.0 } }));\n`
    );

    const flaggedRes = await runMusicBedCheck(dummyVideo, { mode: 'mp4', scriptPath: flaggedScript });
    assert.equal(flaggedRes.ok, false);
    assert.equal(flaggedRes.noRealMusicBed, true);
    assert.deepEqual(flaggedRes.reasons, ['pause_bed_mostly_subbass', 'narrow_mono_drone_bed']);
    assert.match(flaggedRes.warnings[0], /zumbido sintético/i);

    const silentRes = await runMusicBedCheck(dummyVideo, { mode: 'mp4', scriptPath: silentScript });
    assert.equal(silentRes.ok, false);
    assert.match(silentRes.warnings[0], /casi silencioso/i);

    const cleanRes = await runMusicBedCheck(dummyVideo, { mode: 'mp4', scriptPath: cleanScript });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.noRealMusicBed, false);
    assert.equal(cleanRes.warnings.length, 0);

    const missingRes = await runMusicBedCheck(path.join(tmpDir, 'nope.mp4'), { mode: 'mp4', scriptPath: flaggedScript });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.skipped, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runVoiceMusicBalanceCheck parses alta/media/clean/silent JSON in AVISO mode and skips cleanly with reason when missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vmb-'));
  try {
    const dummyVideo = path.join(tmpDir, 'dummy.mp4');
    fs.writeFileSync(dummyVideo, 'fake');
    const altaScript = path.join(tmpDir, 'alta.mjs');
    fs.writeFileSync(
      altaScript,
      `console.log(JSON.stringify({ ok: true, mode: "mp4", file: "dummy.mp4", method: "calibrated_mid_side", minDb: 14, flagged: true, severity: "alta", estimatedVoiceOverMusicDb: 4.3, metrics: { duckDb: 2.7 } }));\n`
    );
    const mediaScript = path.join(tmpDir, 'media.mjs');
    fs.writeFileSync(
      mediaScript,
      `console.log(JSON.stringify({ ok: true, mode: "mp4", file: "dummy.mp4", method: "calibrated_mid_side", minDb: 14, flagged: true, severity: "media", estimatedVoiceOverMusicDb: 12.8, metrics: { duckDb: -1.2 } }));\n`
    );
    const cleanScript = path.join(tmpDir, 'clean.mjs');
    fs.writeFileSync(
      cleanScript,
      `console.log(JSON.stringify({ ok: true, mode: "mp4", file: "dummy.mp4", method: "calibrated_mid_side", minDb: 14, flagged: false, severity: null, estimatedVoiceOverMusicDb: 16.9, metrics: { duckDb: -1.4 } }));\n`
    );
    const silentScript = path.join(tmpDir, 'silent.mjs');
    fs.writeFileSync(
      silentScript,
      `console.log(JSON.stringify({ ok: true, mode: "mp4", file: "dummy.mp4", flagged: false, reason: "nearly_silent_audio" }));\n`
    );

    const altaRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: altaScript });
    assert.equal(altaRes.ok, false);
    assert.equal(altaRes.musicTooLoud, true);
    assert.equal(altaRes.severity, 'alta');
    assert.equal(altaRes.estimatedVoiceOverMusicDb, 4.3);
    assert.match(altaRes.warnings[0], /AVISO ALTA/);
    assert.match(altaRes.warnings[0], /la música aumenta \+2\.7 dB/);

    const mediaRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: mediaScript });
    assert.equal(mediaRes.ok, false);
    assert.equal(mediaRes.severity, 'media');
    assert.match(mediaRes.warnings[0], /AVISO MEDIA/);

    const cleanRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: cleanScript });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.musicTooLoud, false);
    assert.equal(cleanRes.warnings.length, 0);

    const silentRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: silentScript });
    assert.equal(silentRes.ok, true);
    assert.equal(silentRes.skipped, true);
    assert.equal(silentRes.reason, 'nearly_silent_audio');

    // Skeptic R1 #1: mono envelope_gap_fallback MUST be marked indeterminate (skipped), NEVER false ALTA on solo voice
    const monoScript = path.join(tmpDir, 'mono.mjs');
    fs.writeFileSync(
      monoScript,
      `console.log(JSON.stringify({ ok: true, mode: "mp4", file: "dummy.mp4", method: "envelope_gap_fallback", minDb: 14, flagged: true, severity: "alta", estimatedVoiceOverMusicDb: 5.1 }));\n`
    );
    const monoRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: monoScript });
    assert.equal(monoRes.skipped, true);
    assert.equal(monoRes.musicTooLoud, false);
    assert.equal(monoRes.reason, 'cannot_separate_voice_music');

    // Skeptic R1 #2 + R2 #2: musicGain === 0 MUST be forwarded explicitly as --music-gain 0 in stems mode and produce a real non-skipped measurement
    const dummyMusic = path.join(tmpDir, 'music.mp3');
    fs.writeFileSync(dummyMusic, 'fake');
    const gainEchoScript = path.join(tmpDir, 'gain.mjs');
    fs.writeFileSync(
      gainEchoScript,
      `const idx = process.argv.indexOf('--music-gain'); const g = idx >= 0 ? process.argv[idx + 1] : 'MISSING'; console.log(JSON.stringify({ ok: true, mode: "stems", flagged: g !== '0', estimatedVoiceOverMusicDb: g === '0' ? 99 : 0 }));\n`
    );
    const zeroGainRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'stems', musicPath: dummyMusic, musicGain: 0, scriptPath: gainEchoScript });
    assert.equal(zeroGainRes.ok, true);
    assert.equal(zeroGainRes.skipped, undefined);
    assert.equal(zeroGainRes.musicTooLoud, false);
    assert.equal(zeroGainRes.estimatedVoiceOverMusicDb, 99);

    // Skeptic R1 #3: incomplete { ok: true } without flagged/measurement MUST return skipped with reason
    const incompleteScript = path.join(tmpDir, 'incomplete.mjs');
    fs.writeFileSync(incompleteScript, `console.log(JSON.stringify({ ok: true }));\n`);
    const incompleteRes = await runVoiceMusicBalanceCheck(dummyVideo, { mode: 'mp4', scriptPath: incompleteScript });
    assert.equal(incompleteRes.skipped, true);
    assert.ok(incompleteRes.error);

    const missingRes = await runVoiceMusicBalanceCheck(path.join(tmpDir, 'nope.mp4'), { mode: 'mp4', scriptPath: altaScript });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.skipped, true);
    assert.ok(missingRes.error);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runTrailingBlackCheck parses alta/media/clean/incomplete JSON in AVISO mode and skips cleanly when missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tbc-'));
  try {
    const dummyVideo = path.join(tmpDir, 'dummy.mp4');
    fs.writeFileSync(dummyVideo, 'fake');
    const altaScript = path.join(tmpDir, 'alta.mjs');
    fs.writeFileSync(
      altaScript,
      `console.log(JSON.stringify({ ok: false, flagged: true, severity: "alta", rule: "trailingBlack", trailingBlackSec: 3.8, blackStartSec: 102.4, maxAllowedSec: 0.5 }));\n`
    );
    const mediaScript = path.join(tmpDir, 'media.mjs');
    fs.writeFileSync(
      mediaScript,
      `console.log(JSON.stringify({ ok: false, flagged: true, severity: "media", rule: "trailingBlack", trailingBlackSec: 0.8, blackStartSec: 59.2, maxAllowedSec: 0.5 }));\n`
    );
    const cleanScript = path.join(tmpDir, 'clean.mjs');
    fs.writeFileSync(
      cleanScript,
      `console.log(JSON.stringify({ ok: true, flagged: false, severity: "ninguna", rule: "trailingBlack", trailingBlackSec: 0, blackStartSec: null, maxAllowedSec: 0.5 }));\n`
    );
    const badJsonScript = path.join(tmpDir, 'bad.mjs');
    fs.writeFileSync(badJsonScript, `console.log(JSON.stringify({ ok: true }));\n`);

    const altaRes = await runTrailingBlackCheck(dummyVideo, { scriptPath: altaScript });
    assert.equal(altaRes.ok, false);
    assert.equal(altaRes.trailingBlack, true);
    assert.equal(altaRes.severity, 'alta');
    assert.equal(altaRes.trailingBlackSec, 3.8);
    assert.equal(altaRes.blackStartSec, 102.4);
    assert.match(altaRes.warnings[0], /AVISO ALTA \(final en negro\)/);
    assert.match(altaRes.warnings[0], /3\.80 s en negro/);

    const mediaRes = await runTrailingBlackCheck(dummyVideo, { scriptPath: mediaScript });
    assert.equal(mediaRes.ok, false);
    assert.equal(mediaRes.severity, 'media');
    assert.match(mediaRes.warnings[0], /AVISO MEDIA \(final en negro\)/);

    const cleanRes = await runTrailingBlackCheck(dummyVideo, { scriptPath: cleanScript });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.trailingBlack, false);
    assert.equal(cleanRes.severity, null);
    assert.equal(cleanRes.warnings.length, 0);

    const badRes = await runTrailingBlackCheck(dummyVideo, { scriptPath: badJsonScript });
    assert.equal(badRes.ok, true);
    assert.equal(badRes.skipped, true);

    const missingRes = await runTrailingBlackCheck(path.join(tmpDir, 'nope.mp4'), { scriptPath: altaScript });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.skipped, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
