import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_EXPORT_RESOLUTION,
  recommendedExportBitrates,
  resolveDocExportQuality,
} from '../src/utils/exportQuality';

const R4K = { res: '4K_2160P', fps: 30, tier: 'recommended', mbps: 65 };

test('un documental sin calidad propia sale en 4K a 65 Mbps en 16:9 y en 2K a 35 en 9:16', () => {
  assert.deepEqual(resolveDocExportQuality({}, null, '16:9'), R4K);
  assert.deepEqual(resolveDocExportQuality(undefined, undefined, '16:9'), R4K);
  assert.deepEqual(resolveDocExportQuality({}, null, '9:16'), { res: '2K_1440P', fps: 30, tier: 'recommended', mbps: 35 });
});

test('el 8K que solo recuerda el navegador era el valor de antes: se abre en 4K, sin su bitrate', () => {
  for (const legacy of [
    { exportResolution: '8K_4320P', exportFps: 30, exportBitrateTier: 'recommended', exportBitrateMbps: 140 },
    { exportResolution: '8K_4320P', exportFps: 30, exportBitrateTier: 'ultra', exportBitrateMbps: 200 },
    { exportResolution: '8K_4320P', exportFps: 30, exportBitrateTier: 'custom', exportBitrateMbps: 180 },
  ]) {
    assert.deepEqual(resolveDocExportQuality({}, legacy, '16:9'), R4K);
  }
  // Los fotogramas por segundo no eran del 8K
  assert.equal(resolveDocExportQuality({}, { exportResolution: '8K_4320P', exportFps: 60 }, '16:9').fps, 60);
});

test('un 8K elegido a mano está en el documental y se respeta, recuerde lo que recuerde el navegador', () => {
  const cfg = { EXPORT_RESOLUTION_16X9: '8K_4320P' };
  assert.deepEqual(resolveDocExportQuality(cfg, null, '16:9'), { res: '8K_4320P', fps: 30, tier: 'recommended', mbps: 140 });
  assert.equal(resolveDocExportQuality(cfg, { exportResolution: '4K_2160P' }, '16:9').res, '8K_4320P');
  assert.deepEqual(
    resolveDocExportQuality(cfg, { exportResolution: '8K_4320P', exportBitrateTier: 'ultra' }, '16:9'),
    { res: '8K_4320P', fps: 30, tier: 'ultra', mbps: 200 }
  );
  assert.deepEqual(
    resolveDocExportQuality({ ...cfg, EXPORT_BITRATE_TIER_16X9: 'custom', EXPORT_BITRATE_MBPS_16X9: 170 }, null, '16:9'),
    { res: '8K_4320P', fps: 30, tier: 'custom', mbps: 170 }
  );
});

test('las demás elecciones siguen igual: HD, 2K, bitrate propio y 9:16', () => {
  assert.equal(resolveDocExportQuality({}, { exportResolution: 'HD_1080P' }, '16:9').res, 'HD_1080P');
  assert.equal(resolveDocExportQuality({ EXPORT_RESOLUTION_16X9: '2K_1440P' }, null, '16:9').mbps, 35);
  assert.deepEqual(
    resolveDocExportQuality({}, { exportResolution: '4K_2160P', exportBitrateTier: 'custom', exportBitrateMbps: 80 }, '16:9'),
    { res: '4K_2160P', fps: 30, tier: 'custom', mbps: 80 }
  );
  // Un bitrate sin sentido vuelve al recomendado
  assert.deepEqual(
    resolveDocExportQuality({ EXPORT_BITRATE_TIER_16X9: 'custom', EXPORT_BITRATE_MBPS_16X9: 9999 }, null, '16:9'),
    R4K
  );
  // La elección de 9:16 no pasa a 16:9, y en 9:16 nada cambia
  assert.deepEqual(resolveDocExportQuality({ EXPORT_RESOLUTION_9X16: '8K_4320P' }, null, '16:9'), R4K);
  assert.equal(resolveDocExportQuality({}, { exportResolution: '8K_4320P' }, '9:16').res, '8K_4320P');
  assert.equal(resolveDocExportQuality({}, { exportResolution: '8K_4320P', exportFps: 60 }, '9:16').fps, 30);
});

test('ningún valor por defecto del editor ni de la página vuelve a poner 8K, y el 8K sigue en la lista', () => {
  assert.equal(DEFAULT_EXPORT_RESOLUTION['16:9'], '4K_2160P');
  assert.equal(recommendedExportBitrates('4K_2160P').recommended, 65);
  const editor = fs.readFileSync(new URL('../src/components/CapCutEditor.tsx', import.meta.url), 'utf8');
  const page = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(editor, /: '8K_4320P';|exportResolution(:| =) '8K_4320P'/);
  assert.doesNotMatch(page, /'8K_4320P'/);
  assert.equal((editor.match(/\['HD_1080P', '2K_1440P', '4K_2160P', '8K_4320P'\] as ExportResolutionPreset\[\]/g) || []).length, 2);
});
