import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildColaDocumentalesSnapshot,
  computeDocUploadFingerprint,
  FACEBOOK_MAX_BYTES,
  parseDocumentalesInventoryMd,
  validateAndRecordDocumentaryUploadOrder,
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
              mtimeMs: 1000,
              fileKey: 'Video_31_Facebook_16x9_4K_EN.mp4|3970000000|1000',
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
              mtimeMs: 1000,
              fileKey: 'Video_33_Facebook_16x9_4K_EN.mp4|4150000000|1000',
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
    assert.equal(v31.rumbleReadiness, 'ready');
    assert.equal(snap.counts.readyForFbOrRumble, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildColaDocumentalesSnapshot parses rumble-documentales-completos.md automatically when present', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cola-docs-rb-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'rumble-documentales-completos.md'),
      [
        '**Fecha y hora de auditoría:** `01/01/2027`',
        '| # | Fecha | Dur. | Idioma | Título | Enlace |',
        '| ---: | :--- | :---: | :---: | :--- | :--- |',
        '| 1 | 26 dic 2026 | 08:55 | EN | Construcción del Titanic | [v7kjo1g](https://rumble.com/v7kjo1g) |',
      ].join('\n')
    );
    const snap = buildColaDocumentalesSnapshot({
      docs: [
        { id: 'doc-16', title: 'Video 16 Construcción del Titanic', downloadFolderPath: '' },
        { id: 'doc-35', title: 'Video 35 1715 Treasure Fleet', downloadFolderPath: '' },
      ],
      inventoriesDir: tmpDir,
      scanCopies: () => [],
    });
    const v16 = snap.items.find((x) => x.docId === 'doc-16')!;
    assert.equal(v16.networks.rumble.status, 'published');
    assert.equal(v16.networks.rumble.url, 'https://rumble.com/v7kjo1g');
    assert.equal(v16.rumbleReadiness, 'published');
    const v35 = snap.items.find((x) => x.docId === 'doc-35')!;
    assert.equal(v35.networks.rumble.status, 'not_published');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateAndRecordDocumentaryUploadOrder enforces English-only, size limits, fileKey match, already-published block and anti-duplicate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cola-docs-up-'));
  try {
    const overridesFile = path.join(tmpDir, 'documentales-estado.json');
    const enCopy = {
      fileName: 'Fake_Doc_Facebook_16x9_4K_EN.mp4',
      network: 'facebook' as const,
      lang: 'EN' as const,
      sizeBytes: 3_500_000_000,
      sizeGb: 3.5,
      mtimeMs: 2000,
      fileKey: 'Fake_Doc_Facebook_16x9_4K_EN.mp4|3500000000|2000',
      overFbLimit: false,
      inIcloud: false,
    };
    const esOnlyCopy = {
      fileName: 'Fake_Doc_Facebook_16x9_4K.mp4',
      network: 'facebook' as const,
      lang: 'ES' as const,
      sizeBytes: 3_200_000_000,
      sizeGb: 3.2,
      mtimeMs: 2000,
      fileKey: 'Fake_Doc_Facebook_16x9_4K.mp4|3200000000|2000',
      overFbLimit: false,
      inIcloud: false,
    };
    // Seed audited empty inventories so networks are 'not_published' (not 'unverified' — Skeptic #3 blocks unverified!)
    fs.writeFileSync(path.join(tmpDir, 'facebook-documentales-completos.md'), '**Fecha y hora de auditoría:** `01/01/2027`\n## Bloque 1\n');
    fs.writeFileSync(path.join(tmpDir, 'rumble-documentales-completos.md'), '**Fecha y hora de auditoría:** `01/01/2027`\n');
    const fakeSha = 'a'.repeat(64);
    const snap = buildColaDocumentalesSnapshot({
      docs: [
        { id: 'doc-en', title: 'Synthetic EN Doc', downloadFolderPath: '/fake/en' },
        { id: 'doc-es', title: 'Synthetic ES Doc', downloadFolderPath: '/fake/es' },
      ],
      inventoriesDir: tmpDir,
      overridesFile,
      scanCopies: (f) => (f === '/fake/en' ? [enCopy] : [esOnlyCopy]),
    });

    // 0) Unverified network (YouTube has no audit file in tmpDir) MUST be rejected (Skeptic #3)
    const unverifiedRes = validateAndRecordDocumentaryUploadOrder({
      snapshot: snap,
      key: 'doc-en',
      networks: ['youtube'],
      expectedFileKeys: { youtube: enCopy.fileKey },
      contentSha256ByNet: { youtube: fakeSha },
      overridesFile,
      approvedBy: 'Raydel (página)',
    });
    assert.equal(unverifiedRes.ok, false);

    // 1) ES-only doc MUST be rejected (only English allowed on networks!)
    const esRes = validateAndRecordDocumentaryUploadOrder({
      snapshot: snap,
      key: 'doc-es',
      networks: ['facebook'],
      expectedFileKeys: { facebook: esOnlyCopy.fileKey },
      contentSha256ByNet: { facebook: fakeSha },
      overridesFile,
      approvedBy: 'Raydel (página)',
    });
    assert.equal(esRes.ok, false);

    // 2) Mismatched fileKey MUST fail closed with 409
    const staleRes = validateAndRecordDocumentaryUploadOrder({
      snapshot: snap,
      key: 'doc-en',
      networks: ['facebook'],
      expectedFileKeys: { facebook: 'wrong-key' },
      contentSha256ByNet: { facebook: fakeSha },
      overridesFile,
      approvedBy: 'Raydel (página)',
    });
    assert.equal(staleRes.ok, false);
    if (!staleRes.ok) assert.equal(staleRes.status, 409);

    // 3) Valid EN upload succeeds and writes pending order with real contentSha256 atomically
    assert.ok(computeDocUploadFingerprint(['facebook', 'rumble'], { facebook: fakeSha, rumble: fakeSha }).length === 64);
    const okRes = validateAndRecordDocumentaryUploadOrder({
      snapshot: snap,
      key: 'doc-en',
      networks: ['facebook', 'rumble'],
      expectedFileKeys: { facebook: enCopy.fileKey, rumble: enCopy.fileKey },
      contentSha256ByNet: { facebook: fakeSha, rumble: fakeSha },
      overridesFile,
      approvedBy: 'Raydel (página)',
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.orders.length, 2);
      assert.equal(okRes.orders[0].contentSha256, fakeSha);
    }

    // 4) Mark notification confirmed -> duplicate click on same network + contentSha256 MUST be rejected (409)
    const ovData = JSON.parse(fs.readFileSync(overridesFile, 'utf8'));
    ovData.docs['doc-en'].pendingOrders.facebook.notifiedAt = new Date().toISOString();
    fs.writeFileSync(overridesFile, JSON.stringify(ovData));
    const dupRes = validateAndRecordDocumentaryUploadOrder({
      snapshot: snap,
      key: 'doc-en',
      networks: ['facebook'],
      expectedFileKeys: { facebook: enCopy.fileKey },
      contentSha256ByNet: { facebook: fakeSha },
      overridesFile,
      approvedBy: 'Raydel (página)',
    });
    assert.equal(dupRes.ok, false);
    if (!dupRes.ok) assert.equal(dupRes.status, 409);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
