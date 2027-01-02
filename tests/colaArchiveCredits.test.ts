import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeColaCreditsFingerprint,
  normalizeArchiveAssets,
  resolveColaDescriptionText,
  validateColaDescriptionAndCredits,
} from '../server/colaArchiveCredits';
import {
  approveColaVideoItem,
  computeFileSha256Async,
  readColaVideosSnapshot,
} from '../server/colaVideosRead';

test('Skeptic #1: blocks omitted archive list, missing version tags, and swapped authors across photos', () => {
  // 1) Omitting archiveAssets WITHOUT explicit noArchiveAssets=true MUST block (Cuba v13 without list)
  const omittedList = validateColaDescriptionAndCredits({
    description: 'Cuba 1940-1961 documentary short description.',
    archiveAssets: [],
    noArchiveAssets: false,
    version: 'v13',
    descriptionVersion: 'v13',
  });
  assert.equal(omittedList.ok, false);
  assert.equal(omittedList.archiveDeclared, false);
  assert.ok(omittedList.missing.some((m) => m.includes('lista de imágenes/clips de archivo')));

  // 2) Explicit noArchiveAssets=true WITH matching version tags passes
  const noArchiveOk = validateColaDescriptionAndCredits({
    description: '100% AI contemplative short with no archive imagery.',
    archiveAssets: [],
    noArchiveAssets: true,
    version: 'v13',
    descriptionVersion: 'v13',
    archiveAssetsVersion: 'v13',
  });
  assert.equal(noArchiveOk.ok, true);

  // 3) Missing descriptionVersion or archiveAssetsVersion MUST block when version is set
  const missingVer = validateColaDescriptionAndCredits({
    description: '100% AI contemplative short with no archive imagery.',
    archiveAssets: [],
    noArchiveAssets: true,
    version: 'v13',
  });
  assert.equal(missingVer.ok, false);
  assert.ok(missingVer.missing.some((m) => m.includes('descripción no tiene versión')));
  assert.ok(missingVer.missing.some((m) => m.includes('material de archivo no tiene versión')));

  // 4) Swapped authors between two archive photos MUST block (line-level co-occurrence check)
  const assets = normalizeArchiveAssets([
    {
      title: 'Constitución de 1940',
      author: 'Archivo Nacional de Cuba',
      source: 'Wikimedia Commons',
      license: 'Public Domain',
    },
    {
      title: 'Bahía de Cochinos 1961',
      author: 'US Navy',
      source: 'National Archives',
      license: 'Public Domain',
    },
  ]);

  const swappedAuthors = validateColaDescriptionAndCredits({
    description:
      'Cuba 1940-1961.\nCredits:\n' +
      '- Constitucion de 1940 — US Navy, Wikimedia Commons (Public Domain)\n' +
      '- Bahia de Cochinos 1961 — Archivo Nacional de Cuba, National Archives (Public Domain)',
    archiveAssets: assets,
    version: 'v13',
    descriptionVersion: 'v13',
    archiveAssetsVersion: 'v13',
  });
  assert.equal(swappedAuthors.ok, false);
  assert.equal(swappedAuthors.verifiedCount, 0);
  assert.ok(swappedAuthors.missing.some((m) => m.includes('Constitución de 1940') && m.includes('Archivo Nacional de Cuba')));
  assert.ok(swappedAuthors.missing.some((m) => m.includes('Bahía de Cochinos 1961') && m.includes('US Navy')));

  // 5) Properly paired credits pass (accent-insensitive)
  const proper = validateColaDescriptionAndCredits({
    description:
      'Cuba 1940-1961.\nCredits:\n' +
      '- Constitucion de 1940 — Archivo Nacional de Cuba, Wikimedia Commons (Public Domain)\n' +
      '- Bahia de Cochinos 1961 — US Navy, National Archives (Public Domain)',
    archiveAssets: assets,
    version: 'v13',
    descriptionVersion: 'v13',
    archiveAssetsVersion: 'v13',
  });
  assert.equal(proper.ok, true);
  assert.equal(proper.verifiedCount, 2);
});

test('Skeptic #2: binds description+credits fingerprint to OK and rejects mid-flight edits with 409', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-cola-cred-'));
  try {
    const mp4Path = path.join(tmpDir, 'cuba_v13.mp4');
    const fakeMp4 = Buffer.alloc(2048, 0x41);
    fakeMp4.write('ftypisom', 4, 'latin1');
    fs.writeFileSync(mp4Path, fakeMp4);
    const sha = await computeFileSha256Async(mp4Path);

    const colaFile = path.join(tmpDir, 'cola.json');
    const assets = [
      {
        title: 'Havana Harbor 1958',
        author: 'John Doe',
        source: 'Library of Congress',
        license: 'Public Domain',
      },
    ];
    const baseItem = {
      id: 'cuba-mural',
      order: 1,
      docLabel: 'Cuba Mural',
      pieceType: 'viral',
      lang: 'en',
      title: 'Cuba Mural v13',
      version: 'v13',
      status: 'pendiente_ok',
      mp4Path,
      filename: 'cuba_v13.mp4',
      targetNetworks: ['rumble', 'facebook'],
      networks: {},
      description: 'Why Cuba changed.\nCredit: Havana Harbor 1958 — John Doe, Library of Congress (Public Domain).',
      descriptionVersion: 'v13',
      archiveAssets: assets,
      archiveAssetsVersion: 'v13',
    };
    fs.writeFileSync(colaFile, JSON.stringify({ updatedAt: '', updatedBy: '', items: [baseItem] }, null, 2));

    const snap1 = await readColaVideosSnapshot({
      colaFile,
      allowedRoots: [tmpDir],
      persistInvalidations: false,
    });
    assert.equal(snap1.items[0].creditsCheck.ok, true);
    const seenFp = snap1.items[0].creditsFingerprint;
    assert.equal(seenFp.length, 64);

    // Someone edits description BEFORE Raydel clicks Confirm -> MUST fail with 409 Conflict!
    baseItem.description =
      'Tampered hook.\nCredit: Havana Harbor 1958 — John Doe, Library of Congress (Public Domain).';
    fs.writeFileSync(colaFile, JSON.stringify({ updatedAt: '', updatedBy: '', items: [baseItem] }, null, 2));

    const tampered = await approveColaVideoItem({
      colaDir: tmpDir,
      allowedRoots: [tmpDir],
      id: 'cuba-mural',
      expectedVersion: 'v13',
      expectedSha256: sha,
      expectedCreditsSha256: seenFp,
      expectedNetworks: ['rumble', 'facebook'],
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.status, 409);

    // Re-read fresh fingerprint -> approval succeeds!
    const freshFp = computeColaCreditsFingerprint(baseItem.description, assets, 'v13', false);
    const approved = await approveColaVideoItem({
      colaDir: tmpDir,
      allowedRoots: [tmpDir],
      id: 'cuba-mural',
      expectedVersion: 'v13',
      expectedSha256: sha,
      expectedCreditsSha256: freshFp,
      expectedNetworks: ['rumble', 'facebook'],
    });
    assert.equal(approved.ok, true);

    // Sidecar <mp4_stem>.description.txt fallback works inside allowedRoots
    const sidecarPath = path.join(tmpDir, 'cuba_v13.description.txt');
    fs.writeFileSync(sidecarPath, 'Sidecar description with Havana Harbor 1958 — John Doe, Library of Congress, Public Domain.');
    const resolved = resolveColaDescriptionText({ description: '' }, mp4Path, [tmpDir]);
    assert.ok(resolved.description.includes('Sidecar description'));
    assert.equal(resolved.descriptionPath, sidecarPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
