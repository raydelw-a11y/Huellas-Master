import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildViralClipExportFileName,
  buildViralClipShortTitle,
  extractViralDocPrefix,
} from '../server/viralClipFileName';
import { viralQuestionFields } from '../server/shortReviewFields';

test('buildViralClipExportFileName genera nombres determinísticos con Viral_Clip_0N para Video, Reel, Ep. y fallback sin timestamp', () => {
  // Video_##
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'EL LUJO MORTAL DE LA NOBLEZA MEDIEVAL',
      docTitle: 'Video 30 Castillo Louvre Parte II',
      clipNumber: 1,
    }),
    'Video_30_Viral_Clip_01_EL_LUJO_MORTAL_DE_LA_NOBLEZA_MEDIEVAL.mp4'
  );

  // Reel_## (caso Reel 70)
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'Así era Nazareth antes de Cristo',
      docTitle: 'Reel 70 Así era Nazareth antes de Cristo',
      clipNumber: 1,
    }),
    'Reel_70_Viral_Clip_01_Asi_era_Nazareth_antes_de_Cristo.mp4'
  );

  // Reel con 1 dígito se rellena a 2 dígitos
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'La muralla oculta',
      downloadFolderName: 'Reel_5_Muralla',
      clipNumber: 3,
    }),
    'Reel_05_Viral_Clip_03_La_muralla_oculta.mp4'
  );

  // Ep. ## / Ep ## / Episodio ## / Episode ##
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'EL DÍA QUE EL MAR SE RETIRÓ',
      docTitle: 'Ep. 07 Tsunami 2004',
      clipNumber: 1,
    }),
    'Ep_07_Viral_Clip_01_EL_DIA_QUE_EL_MAR_SE_RETIRO.mp4'
  );
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'LA PESTE NEGRA',
      docTitle: 'Ep.13 La peste',
      clipNumber: 2,
    }),
    'Ep_13_Viral_Clip_02_LA_PESTE_NEGRA.mp4'
  );
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'NEANDERTALES',
      docTitle: 'Episodio 14 Homo Sapiens : Neandertales',
      clipNumber: 4,
    }),
    'Ep_14_Viral_Clip_04_NEANDERTALES.mp4'
  );

  // Fallback sin prefijo numerado: SIEMPRE incluye Viral_Clip_0N y NUNCA timestamp ni _Reel_9x16_
  const fallback1 = buildViralClipExportFileName({
    hookBannerText: 'Titanic en proceso',
    docTitle: 'Titanic en proceso',
    clipNumber: 2,
  });
  const fallback2 = buildViralClipExportFileName({
    hookBannerText: 'Titanic en proceso',
    docTitle: 'Titanic en proceso',
    clipNumber: 2,
  });
  assert.equal(fallback1, 'Viral_Clip_02_Titanic_en_proceso.mp4');
  assert.equal(fallback1, fallback2);
  assert.doesNotMatch(fallback1, /Reel_9x16|_\d{10,}/);

  // Si clipNumber llega en 0 o undefined, igual garantiza Viral_Clip_01 sin timestamp
  assert.equal(
    buildViralClipExportFileName({
      hookBannerText: 'La Habana de 1910',
      docTitle: 'Video Cubano 1910',
      clipNumber: 0,
    }),
    'Viral_Clip_01_La_Habana_de_1910.mp4'
  );
});

test('extractViralDocPrefix prioriza título/carpeta del doc y evita falsos positivos (Videos/, Video Cubano 1910, Reel_9x16)', () => {
  assert.equal(extractViralDocPrefix(['Video Cubano 1910']), '');
  assert.equal(extractViralDocPrefix(['/Users/x/Videos/Prueba']), '');
  assert.equal(extractViralDocPrefix(['Reel_9x16_test']), '');
  assert.equal(extractViralDocPrefix(['Epica 2004', 'Deep 14']), '');
  assert.equal(
    extractViralDocPrefix(['', '', '/Users/x/Videos/Reel 70 Así era Nazareth antes de Cristo']),
    'Reel_70'
  );
  assert.equal(
    extractViralDocPrefix(['Reel 72 Castillo', 'Video 99 Otro']),
    'Reel_72'
  );
});

test('buildViralClipShortTitle recorta a <=90 caracteres en límite de palabra y nunca devuelve vacío', () => {
  assert.equal(buildViralClipShortTitle('🔥⚡', ''), 'Viral_Clip');
  const longText =
    'ESTA ES UNA HISTORIA MUY LARGA SOBRE EL HUNDIMIENTO DE LA FLOTA DEL TESORO DE MIL SETECIENTOS QUINCE FRENTE A LA COSTA DE FLORIDA';
  const cut = buildViralClipShortTitle(longText);
  assert.ok(cut.length <= 90, `debió medir <=90, midió ${cut.length}`);
  assert.ok(cut.length > 40);
  assert.ok(!cut.endsWith('_'));
});

test('viralQuestionFields extrae CLIP_NUMBER de Video_##, Reel_##, Ep_## y del fallback Viral_Clip_0N', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-vc-name-'));
  try {
    for (const [file, expected] of [
      ['/x/Video_35_Viral_Clip_01_FOO.mp4', '1'],
      ['/x/Reel_70_Viral_Clip_02_BAR.mp4', '2'],
      ['/x/Ep_07_Viral_Clip_03_BAZ.mp4', '3'],
      ['/x/Viral_Clip_04_FALLBACK.mp4', '4'],
    ] as const) {
      const res = viralQuestionFields({ viralDir: dir }, { id: 'vc-1', docId: 'doc-1', lang: 'es', file });
      assert.equal(res.fields.CLIP_NUMBER, expected, file);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts usa buildViralClipExportFileName sin el fallback viejo _Reel_9x16_${stamp}', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('buildViralClipExportFileName('));
  assert.ok(!serverSrc.includes('_Reel_9x16_${stamp}.mp4'));
});
