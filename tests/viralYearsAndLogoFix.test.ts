import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveAlignedWordTimes,
  spokenLetterCountForAlignToken,
  type AlignWordLike,
} from '../server/viralAlignSpoken';
import {
  VIRAL_SMALL_TITLE_GAP_1LINE_FRAC,
  VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC,
  computeHookBannerTopPct,
  computeViralSmallTitleTopY,
} from '../server/viralTitleLogoGuard';
import { computeViralClipCuts } from '../src/utils/viralClipCuts';

test('Bug 1 (#19/24): los 4 años de 4 cifras (1897, 1921, 1941, 1929) nunca se recortan ni crean pausas falsas en tightenPauses', () => {
  // Timestamps reales de data/viral-spanish-track/doc-video-77-huellas/alineacion_en.json
  const alignWords: AlignWordLike[] = [
    ['in', 84.84, 84.99, 0],
    ['1897', 84.99, 86.085, 0],
    ['who', 86.515, 86.64, 0],
    ['in', 87.51, 87.69, 0],
    ['1921.', 87.69, 88.695, 2],
    ['For', 93.355, 93.48, 0],
    ['January', 120.03, 120.57, 0],
    ['1941,', 120.57, 121.635, 1],
    ['a', 122.095, 122.22, 0],
    ['since', 149.19, 149.49, 0],
    ['1929', 149.52, 150.715, 0],
    ['and', 150.955, 151.08, 0],
    ['years?', 153.0, 153.425, 2],
  ];

  const times = resolveAlignedWordTimes(alignWords, 'en');
  // Ninguno de los 4 años fue recortado a 0.36 s
  assert.deepEqual(times[1], [84.99, 86.085], '1897 conserva su duración real de 1.095 s');
  assert.deepEqual(times[4], [87.69, 88.695], '1921. conserva su duración real de 1.005 s');
  assert.deepEqual(times[7], [120.57, 121.635], '1941, conserva su duración real de 1.065 s');
  assert.deepEqual(times[10], [149.52, 150.715], '1929 conserva su duración real de 1.195 s');

  // Al pasar por computeViralClipCuts con tightenPauses=true, SOLO corta la pausa real de 4.66 s después de 1921.,
  // y el corte queda en 88.695 + 0.35 = 89.045 s (íntegro tras "twenty-one"), jamás dentro de 1897, 1941 o 1929.
  const cutWords = alignWords.map((w, i) => ({ word: w[0], start: times[i][0], end: times[i][1] }));
  const cuts = computeViralClipCuts({ startSec: 84.5, endSec: 153.6, words: cutWords, tightenPauses: true });
  // Pausa real entre 1921.(88.695) y For(93.355), y entre For(93.48) y January(120.03), etc.
  // Verificar que los 4 años están 100 % contenidos en alguna pieza del clip (ni 1 ms cortado):
  for (const [label, ws, we] of [
    ['1897', 84.99, 86.085],
    ['1921.', 87.69, 88.695],
    ['1941,', 120.57, 121.635],
    ['1929', 149.52, 150.715],
  ] as const) {
    const covered = cuts.parts.some((p) => p.srcStart <= ws + 0.001 && p.srcEnd >= we - 0.001);
    assert.equal(covered, true, `${label} (${ws}..${we}) debe quedar íntegro dentro de un corte`);
  }
});

test('Bug 1: spokenLetterCountForAlignToken expande porcentajes, monedas, miles, decimales, compuestos y años EN/ES sin tocar palabras normales', () => {
  // Palabras normales: exactamente igual a norm().length
  assert.equal(spokenLetterCountForAlignToken('the', 'en'), 3);
  assert.equal(spokenLetterCountForAlignToken('Oxford,', 'en'), 6);
  assert.equal(spokenLetterCountForAlignToken('penicilina.', 'es'), 10);

  // Tokens numéricos en EN y ES
  assert.ok(spokenLetterCountForAlignToken('1897', 'en') >= 16);
  assert.ok(spokenLetterCountForAlignToken('1897', 'es') >= 22);
  assert.ok(spokenLetterCountForAlignToken('42%', 'en') >= 13);
  assert.ok(spokenLetterCountForAlignToken('83%', 'es') >= 18);
  assert.ok(spokenLetterCountForAlignToken('$16', 'en') >= 12);
  assert.ok(spokenLetterCountForAlignToken('3,439', 'en') >= 28);
  assert.ok(spokenLetterCountForAlignToken('400,000', 'en') >= 16);
  assert.ok(spokenLetterCountForAlignToken('1.50', 'en') >= 12);
  assert.ok(spokenLetterCountForAlignToken('4,500-kilogram', 'en') >= 22);
  assert.ok(spokenLetterCountForAlignToken('20th-century', 'en') >= 15);

  // Casos reales del catálogo que antes se recortaban: todos deben conservarse íntegros
  const realNumeric: AlignWordLike[] = [
    ['42%', 10.0, 11.14, 0],
    ['$16', 12.0, 13.59, 0],
    ['1,046', 15.0, 16.2, 0],
    ['3,439', 18.0, 20.145, 0],
    ['400,000', 22.0, 23.213, 0],
    ['1.50', 25.0, 26.29, 0],
  ];
  const resolved = resolveAlignedWordTimes(realNumeric, 'en');
  realNumeric.forEach((w, i) => {
    assert.deepEqual(resolved[i], [w[1], w[2]], `${w[0]} no debe recortarse`);
  });

  // Una palabra corta normal estirada sobre una pausa real de 3 s SÍ se sigue recortando como antes
  const stretched: AlignWordLike[] = [
    ['end.', 10.0, 10.3, 2],
    ['in', 10.3, 13.5, 0],
    ['1897', 20.0, 26.5, 1], // año genuinamente estirado 6.5 s -> recorta a duración hablada realista (>1.1 s), no 0.36 s
  ];
  const clamped = resolveAlignedWordTimes(stretched, 'en');
  assert.ok(clamped[1][1] - clamped[1][0] < 0.3, 'palabra normal estirada "in" se recorta a su duración nominal');
  assert.ok(clamped[1][0] > 13.0, 'tras pausa se ancla al final del tramo');
  const yearDur = clamped[2][1] - clamped[2][0];
  assert.ok(yearDur >= 1.1 && yearDur <= 2.2, `año estirado 6.5 s conserva duración hablada realista (${yearDur.toFixed(2)} s)`);
});

test('Bug 2: computeHookBannerTopPct y computeViralSmallTitleTopY garantizan margen limpio bajo el logo dorado (1 línea y 2+ líneas)', () => {
  // Logo planeta actual (logoBottomPct = 11.08%) -> >= 15.08% (antes 13.58%)
  const topPlanet = computeHookBannerTopPct(11.08);
  assert.ok(topPlanet >= 15.08 - 1e-6);

  // Logo legado más alto (logoBottomPct = 12.76%) -> >= 16.76%
  const topLegacy = computeHookBannerTopPct(12.76);
  assert.ok(topLegacy >= 16.76 - 1e-6);

  const outH = 2560;
  const logoBottomPct = 11.08;
  const logoBottomY = Math.round((outH * logoBottomPct) / 100); // 284 px
  const baseTitleTopY = Math.round((outH * topPlanet) / 100); // 386 px

  // #19/24: Special Elite 2 líneas ("OXFORD, 1941: THE MYTH / OF THE FIRST PATIENT") con halo/sombra de 22 px
  const smallTop2Lines = computeViralSmallTitleTopY({
    baseTitleTopY,
    outH,
    logoBottomPct,
    smallLineCount: 2,
    smallTopPadPx: 22,
  });
  const visualTopHalo2 = smallTop2Lines - 22;
  assert.ok(
    visualTopHalo2 - logoBottomY >= Math.round(outH * VIRAL_SMALL_TITLE_GAP_MULTILINE_FRAC) - 1,
    `halo superior (${visualTopHalo2}) debe dejar >=4% libre bajo el logo (${logoBottomY})`
  );
  // 2 líneas (~166 px) siguen terminando limpiamente por encima de caras (<23% del alto)
  assert.ok((smallTop2Lines + 166) / outH < 0.23, 'título pequeño de 2 líneas queda en el cuarto superior');

  // 1 línea con halo grande (p. ej. contorno thick / sombra heavy = 40 px) tampoco choca jamás
  const smallTop1LineThick = computeViralSmallTitleTopY({
    baseTitleTopY,
    outH,
    logoBottomPct,
    smallLineCount: 1,
    smallTopPadPx: 40,
  });
  assert.ok(
    smallTop1LineThick - 40 - logoBottomY >= Math.round(outH * VIRAL_SMALL_TITLE_GAP_1LINE_FRAC) - 1,
    'halo grueso de 1 línea deja >=3.4% libre bajo el logo'
  );
});

test('server.ts conecta ambos fixes en getViral916Look, makeTrackCueWordAligner y renderViralClipMp4Internal', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(src.includes('computeHookBannerTopPct(logoBottomPct)'));
  assert.ok(src.includes('resolveAlignedWordTimes(alignWords, lang)'));
  assert.ok(src.includes('makeTrackCueWordAligner(words, lang)'));
  assert.ok(src.includes('computeViralSmallTitleTopY('));
  assert.ok(src.includes('titleTopY: smallTitleTopY'));
});
