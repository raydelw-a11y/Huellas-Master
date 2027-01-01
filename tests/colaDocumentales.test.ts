import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildColaDocumentalesSnapshot,
  FACEBOOK_MAX_BYTES,
  parseDocumentalesInventoryMd,
} from '../server/colaDocumentales';

test('parseDocumentalesInventoryMd extracts YouTube, Facebook and TikTok documentary tables cleanly', () => {
  const ytMd = [
    '- **Consultado:** 31 de diciembre de 2026',
    '| # | Fecha | Duración | Título | Enlace |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Dec 20, 2026 | 23:45 | Why Spain\'s 1715 Treasure Still Washes Ashore \\| Documentary | https://www.youtube.com/watch?v=3X8UjhvIjiE |',
  ].join('\n');
  const yt = parseDocumentalesInventoryMd(ytMd, 'youtube');
  assert.equal(yt.auditDate, '31 de diciembre de 2026');
  assert.equal(yt.rows.length, 1);
  assert.equal(yt.rows[0].lang, 'EN');
  assert.equal(yt.rows[0].url, 'https://www.youtube.com/watch?v=3X8UjhvIjiE');

  const fbMd = [
    '**Fecha y hora de auditoría:** `12/31/2026`',
    '## Bloque 1 — Todos los documentales largos publicados en Facebook',
    '| # | Fecha | Dur. | Idioma | Título | Enlace |',
    '| ---: | :--- | :---: | :---: | :--- | :--- |',
    '| 1 | 22 nov, 10:41 | 10:18 | ES | Fortaleza del Louvre | [1188007337516547](https://www.facebook.com/reel/1188007337516547/) |',
  ].join('\n');
  const fb = parseDocumentalesInventoryMd(fbMd, 'facebook');
  assert.equal(fb.rows.length, 1);
  assert.equal(fb.rows[0].url, 'https://www.facebook.com/reel/1188007337516547/');
  assert.equal(fb.rows[0].lang, 'ES');
});

test('buildColaDocumentalesSnapshot marks FB <= 4GB as ready, > 4GB as needs_compression, and Rumble as unverified unless verified', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cola-docs-test-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'facebook-documentales-completos.md'),
      [
        '**Fecha y hora de auditoría:** `12/31/2026`',
        '## Bloque 1 — Todos los documentales largos publicados en Facebook',
        '| # | Fecha | Dur. | Idioma | Título | Enlace |',
        '| ---: | :--- | :---: | :---: | :--- | :--- |',
        '| 1 | 16 jul | 09:02 | ES | La erupción del volcán Krakatoa | [914023390987393](https://www.facebook.com/reel/914023390987393/) |',
      ].join('\n')
    );

    const snap = buildColaDocumentalesSnapshot({
      docs: [
        { id: 'doc-31', title: 'Video 31 Construcción del Empire State', downloadFolderPath: '/fake/31' },
        { id: 'doc-33', title: 'Video 33 La Flota de Indias', downloadFolderPath: '/fake/33' },
        { id: 'doc-15', title: 'Video 15 Tsunami 1883 Krakatoa', downloadFolderPath: '/fake/15' },
        { id: 'doc-prueba', title: 'Prueba', downloadFolderPath: '/fake/p' },
      ],
      inventoriesDir: tmpDir,
      scanCopies: (folder) => {
        if (folder === '/fake/31') {
          return [
            {
              fileName: 'Video_31_Facebook_16x9_4K_EN.mp4',
              network: 'facebook',
              lang: 'EN',
              sizeBytes: 3_970_000_000,
              sizeGb: 3.97,
              overFbLimit: false,
              inIcloud: false,
            },
          ];
        }
        if (folder === '/fake/33') {
          return [
            {
              fileName: 'Video_33_Facebook_16x9_4K_EN.mp4',
              network: 'facebook',
              lang: 'EN',
              sizeBytes: 4_150_000_000, // > 4.00 GB decimal limit (Skeptic #2)
              sizeGb: 4.15,
              overFbLimit: 4_150_000_000 > FACEBOOK_MAX_BYTES,
              inIcloud: false,
            },
          ];
        }
        return [];
      },
    });

    // 'Prueba' excluded
    assert.equal(snap.items.length, 3);
    assert.equal(snap.counts.readyForFacebook, 1);
    assert.equal(snap.counts.needsCompressionForFacebook, 1);

    const v31 = snap.items.find((x) => x.docId === 'doc-31')!;
    assert.equal(v31.facebookReadiness, 'ready');
    assert.equal(v31.networks.facebook.status, 'not_published');
    assert.equal(v31.networks.rumble.status, 'unverified');
    assert.equal(v31.raydelOk, false);

    const v33 = snap.items.find((x) => x.docId === 'doc-33')!;
    assert.equal(v33.facebookReadiness, 'needs_compression');

    const v15 = snap.items.find((x) => x.docId === 'doc-15')!;
    assert.equal(v15.networks.facebook.status, 'published');
    assert.equal(v15.facebookReadiness, 'published');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
