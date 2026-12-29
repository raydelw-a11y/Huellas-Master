import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_CONTINUITY_SHEETS_PER_PICTURE,
  continuitySheetsInText,
  continuitySheetsOfPicture,
  continuitySheetsRule,
  readContinuitySheets,
  readSheets,
  sheetTagsIn,
  sheetsInText,
  validateShipSheet,
} from '../src/utils/characterSheets';
import {
  CONTINUITY_HOLD_KILL_SWITCH_FILE,
  REF_CACHE_INDEX_FILE,
  auditDocumentContinuitySheets,
  legacySafeDocKey,
  listManualIndividualSheets,
  migrateLegacyRefCacheDir,
  readRefCacheIndex,
  refCacheDirFor,
  resolveRefFile,
  safeDocKey,
  saveRefToCache,
} from '../server/refCache';
import {
  MAX_CONTINUITY_ATTACHMENTS,
  buildContinuityPreAnimatePrompt,
  buildContinuityVideoReviewPrompt,
  buildReferenceStrip,
  computeContinuityPreAnimateFingerprint,
  selectPreAnimateAttachments,
  selectVideoReviewAttachments,
} from '../server/continuityCheck';

function resolveFfmpeg(): string {
  for (const c of [
    path.resolve('node_modules', 'ffmpeg-static', 'ffmpeg'),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
  ]) {
    try {
      if (fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {}
  }
  return 'ffmpeg';
}

const FFMPEG = resolveFfmpeg();

const REFS = [
  {
    tag: '@Female_Pirate_Boarder_A_1720',
    category: 'persona',
    prompt:
      'Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet, depicting a 24-year-old female coastal pirate crew member, wind-tanned face, coarse wool jacket.',
  },
  {
    tag: '@Female_Pirate_Boarder_B_1720',
    category: 'persona',
    prompt:
      'Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet, depicting a 30-year-old female coastal pirate crew member, weathered face, linen kerchief.',
  },
  {
    tag: '@Pirate_Sloop_William_1720',
    category: 'barco',
    prompt:
      'Create a 6-view reference sheet of a 35-foot single-mast pirate sloop, gaff-rigged main sail and two jibs, dark weathered wood hull with cream canvas sails, tiller steering, flying a black period flag.',
  },
  {
    tag: '@Bad_Tiny_Boat_1720',
    category: 'barco',
    prompt: 'Create a modest 12-ton cramped boat on water.',
  },
  {
    tag: '@Nassau_Harbor_1718',
    category: 'lugar',
    prompt: 'Wooden wharves and shallow turquoise cove of a 1718 coastal harbor, zero people present.',
  },
  {
    tag: '@Governor_Wax_Seal_1720',
    category: 'objeto',
    prompt: 'Brass colonial seal stamp beside two parchment discs on a mahogany desk.',
  },
];

// ---------------------------------------------------------------------------------------------------
// 1. Multi-entity sheets & Doc 36 regressions (#59 "and one", ship validation, readSheets compat)
// ---------------------------------------------------------------------------------------------------
test('readSheets stays persona-only while readContinuitySheets adds barco, lugar and objeto', () => {
  assert.equal(readSheets(REFS).length, 2);
  const all = readContinuitySheets(REFS);
  assert.equal(all.length, 6);
  assert.deepEqual(
    all.map((s) => s.category),
    ['persona', 'persona', 'barco', 'barco', 'lugar', 'objeto']
  );

  // Doc 36 #59 regression: "and one 30-year-old female crew member" shares words with the first mention
  const p59 = 'the 24-year-old and one 30-year-old female crew member bracing on deck';
  const matched59 = sheetsInText(p59, readSheets(REFS)).map((x) => x.tag);
  assert.ok(matched59.includes('@Female_Pirate_Boarder_A_1720'));
  assert.ok(matched59.includes('@Female_Pirate_Boarder_B_1720'));

  // Ship sheet validation catches incomplete / scale-shrinking wording
  const goodShip = validateShipSheet(REFS[2]);
  assert.equal(goodShip.ok, true, `Expected valid ship sheet, got: ${goodShip.issues.join('; ')}`);
  assert.match(goodShip.details.steering, /tiller/i);

  const badShip = validateShipSheet(REFS[3]);
  assert.equal(badShip.ok, false);
  assert.ok(badShip.issues.some((i) => /modest 12-ton|cramped/i.test(i)));
  assert.ok(badShip.issues.some((i) => /mástiles/i.test(i)));
  assert.ok(badShip.issues.some((i) => /bandera/i.test(i)));

  // sheetTagsIn respects includeAllCategories flag (false by default for backwards compat)
  assert.deepEqual(sheetTagsIn('View of @Nassau_Harbor_1718 and @Female_Pirate_Boarder_A_1720', REFS), [
    '@Female_Pirate_Boarder_A_1720',
  ]);
  assert.deepEqual(
    sheetTagsIn('View of @Nassau_Harbor_1718 and @Female_Pirate_Boarder_A_1720', REFS, { includeAllCategories: true }),
    ['@Nassau_Harbor_1718', '@Female_Pirate_Boarder_A_1720']
  );

  // Matching ships, places, objects in text + rule text
  const pic = continuitySheetsOfPicture(
    {
      imagePrompt:
        'A 1720 deck view of the 24-year-old female crew member aboard @Pirate_Sloop_William_1720 entering Nassau Harbor with the governor wax seal.',
    },
    'start',
    all
  );
  assert.ok(pic.length <= MAX_CONTINUITY_SHEETS_PER_PICTURE);
  assert.ok(pic.some((x) => x.tag === '@Pirate_Sloop_William_1720' && x.category === 'barco'));
  assert.ok(pic.some((x) => x.tag === '@Nassau_Harbor_1718' && x.category === 'lugar'));
  assert.ok(pic.some((x) => x.tag === '@Governor_Wax_Seal_1720' && x.category === 'objeto'));
  assert.ok(continuitySheetsRule([{ sheets: pic }])[0].includes('tiller vs wheel'));
  assert.deepEqual(continuitySheetsInText('An empty table in 1899.', all), []);
});

// ---------------------------------------------------------------------------------------------------
// 2. Persistent ref-cache/ (atomic save, WebP conversion, coexistence with Doc 36, audit modes)
// ---------------------------------------------------------------------------------------------------
test('refCache saves atomically, coexists with Doc 36 manual dirs, converts WebP and handles legacy vs strict audit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-refcache-'));
  try {
    const storeRoot = path.join(root, 'store');
    const docFolder = path.join(root, 'doc');
    fs.mkdirSync(path.join(docFolder, '04_Referencias'), { recursive: true });
    const docId = 'doc-36-test';

    // Simulate Doc 36 manual directory that MUST remain untouched
    const cacheDir = refCacheDirFor(storeRoot, docId);
    const indivDir = path.join(cacheDir, 'fichas_individuales');
    fs.mkdirSync(indivDir, { recursive: true });
    fs.writeFileSync(path.join(indivDir, 'Ficha_Manual.jpg'), Buffer.alloc(1024, 5));
    fs.writeFileSync(path.join(cacheDir, 'Canon_Deck.jpg'), Buffer.alloc(1024, 6));

    // Legacy in-progress doc with EMPTY ref-cache index -> legacy-warn (does NOT block Doc 36!)
    const legacyAudit = auditDocumentContinuitySheets({
      docId,
      storeRoot,
      docFolder,
      references: REFS,
      clipTags: [{ clipNumber: 40, tags: ['@Female_Pirate_Boarder_A_1720'] }],
      isLegacyInProgress: true,
      validateShip: validateShipSheet,
    });
    assert.equal(legacyAudit.mode, 'legacy-warn');
    assert.deepEqual(legacyAudit.blockedClips, []);
    assert.equal(legacyAudit.missingTags.length, 1);
    assert.equal(legacyAudit.shipIssues.length, 1);
    assert.equal(legacyAudit.shipIssues[0].tag, '@Bad_Tiny_Boat_1720');

    // Path traversal rejected cleanly
    assert.throws(() => refCacheDirFor(storeRoot, '../escape'));

    // Empty data rejected cleanly
    const emptySave = await saveRefToCache({
      storeRoot,
      docId,
      tag: '@Empty_Test',
      category: 'persona',
      source: 'flow',
      data: Buffer.alloc(0),
    });
    assert.equal(emptySave.ok, false);

    // Save real JPG sheet atomically
    const jpgData = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4096, 11)]);
    const saved = await saveRefToCache({
      storeRoot,
      docId,
      tag: '@Female_Pirate_Boarder_A_1720',
      category: 'persona',
      source: 'flow',
      data: jpgData,
    });
    assert.equal(saved.ok, true);
    assert.equal(fs.existsSync(path.join(cacheDir, REF_CACHE_INDEX_FILE)), true);
    assert.equal(readRefCacheIndex(storeRoot, docId).entries['@Female_Pirate_Boarder_A_1720']?.source, 'flow');
    // Doc 36 manual files stay completely untouched
    assert.equal(listManualIndividualSheets(storeRoot, docId).length, 1);
    assert.equal(fs.existsSync(path.join(cacheDir, 'Canon_Deck.jpg')), true);

    // WebP input converted via injected converter
    const webpBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(64, 3)]);
    const webpSaved = await saveRefToCache({
      storeRoot,
      docId,
      tag: '@Pirate_Sloop_William_1720',
      category: 'barco',
      source: 'flow',
      data: webpBytes,
      convertWebpToJpg: async (_src, out) => {
        fs.writeFileSync(out, jpgData);
        return true;
      },
    });
    assert.equal(webpSaved.ok, true);

    // Resolve falls back to ref-cache when 04_Referencias is empty, and prefers 04_Referencias when present
    const fromCache = resolveRefFile({ storeRoot, docId, tag: '@Female_Pirate_Boarder_A_1720', docFolder });
    assert.equal(fromCache.ok, true);
    assert.equal(fromCache.origin, 'refCache');

    const docRefFile = path.join(docFolder, '04_Referencias', '@Female_Pirate_Boarder_A_1720.jpg');
    fs.writeFileSync(docRefFile, jpgData);
    const fromDoc = resolveRefFile({ storeRoot, docId, tag: '@Female_Pirate_Boarder_A_1720', docFolder });
    assert.equal(fromDoc.origin, 'docFolder');
    const cacheFirst = resolveRefFile({ storeRoot, docId, tag: '@Female_Pirate_Boarder_A_1720', docFolder, preferCache: true });
    assert.equal(cacheFirst.origin, 'refCache');

    // Even after saving ONE sheet, a legacy in-progress doc (Doc 36) stays in legacy-warn until all sheets exist or forceStrict
    const stillLegacyAudit = auditDocumentContinuitySheets({
      docId,
      storeRoot,
      docFolder,
      references: REFS,
      clipTags: [
        { clipNumber: 40, tags: ['@Female_Pirate_Boarder_A_1720'] },
        { clipNumber: 55, tags: ['@Female_Pirate_Boarder_B_1720'] },
      ],
      isLegacyInProgress: true,
    });
    assert.equal(stillLegacyAudit.mode, 'legacy-warn');
    assert.deepEqual(stillLegacyAudit.blockedClips, []);

    // With forceStrict: true (or a non-legacy doc), missing sheets block strictly unless kill switch is on
    const strictAudit = auditDocumentContinuitySheets({
      docId,
      storeRoot,
      docFolder,
      references: REFS,
      clipTags: [
        { clipNumber: 40, tags: ['@Female_Pirate_Boarder_A_1720'] },
        { clipNumber: 55, tags: ['@Female_Pirate_Boarder_B_1720'] },
      ],
      isLegacyInProgress: true,
      forceStrict: true,
    });
    assert.equal(strictAudit.mode, 'strict-hold');
    assert.deepEqual(strictAudit.blockedClips, [55]);

    // Reject non-image HTML/error payloads & preserve corrupt index safely
    const htmlRejected = await saveRefToCache({
      storeRoot,
      docId,
      tag: '@Html_Error',
      category: 'persona',
      source: 'flow',
      data: Buffer.from('<html>403 Forbidden</html>'),
    });
    assert.equal(htmlRejected.ok, false);

    // Concurrent saves for different tags must NOT lose updates in refs-canon.json
    const [c1, c2] = await Promise.all([
      saveRefToCache({ storeRoot, docId, tag: '@Concurrent_One', category: 'lugar', source: 'flow', data: jpgData }),
      saveRefToCache({ storeRoot, docId, tag: '@Concurrent_Two', category: 'objeto', source: 'flow', data: jpgData }),
    ]);
    assert.equal(c1.ok && c2.ok, true);
    const afterConcurrent = readRefCacheIndex(storeRoot, docId);
    assert.ok(afterConcurrent.entries['@Concurrent_One']);
    assert.ok(afterConcurrent.entries['@Concurrent_Two']);

    // Corrupt refs-canon.json (entries: null) must NOT crash or get overwritten silently
    const badDocId = 'doc-bad-idx';
    const badDir = refCacheDirFor(storeRoot, badDocId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, REF_CACHE_INDEX_FILE), JSON.stringify({ entries: null }));
    assert.deepEqual(readRefCacheIndex(storeRoot, badDocId).entries, {});
    const refusedBadIdx = await saveRefToCache({
      storeRoot,
      docId: badDocId,
      tag: '@Should_Not_Overwrite',
      category: 'persona',
      source: 'flow',
      data: jpgData,
    });
    assert.equal(refusedBadIdx.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(badDir, REF_CACHE_INDEX_FILE), 'utf8')).entries, null);

    fs.writeFileSync(path.join(storeRoot, CONTINUITY_HOLD_KILL_SWITCH_FILE), 'off');
    const ksAudit = auditDocumentContinuitySheets({
      docId,
      storeRoot,
      docFolder,
      references: REFS,
      clipTags: [{ clipNumber: 55, tags: ['@Female_Pirate_Boarder_B_1720'] }],
    });
    assert.equal(ksAudit.mode, 'legacy-warn');
    assert.deepEqual(ksAudit.blockedClips, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// 2b. Skeptic blocker regression: APFS case-insensitive docId collision, strict owner check & migration
// ---------------------------------------------------------------------------------------------------
test('refCache isolates case-differing docIds, blocks foreign docId indexes on read/write, and safely migrates legacy dirs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-refcache-owner-'));
  try {
    const storeRoot = path.join(root, 'store');
    const jpgA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024, 21)]);
    const jpgB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024, 42)]);

    // Always append hash so Video36 and video36 never share a folder even on APFS
    assert.notEqual(safeDocKey('Video36'), safeDocKey('video36'));
    const dirUpper = refCacheDirFor(storeRoot, 'Video36');
    const dirLower = refCacheDirFor(storeRoot, 'video36');
    assert.notEqual(dirUpper.toLowerCase(), dirLower.toLowerCase());

    const saveUpper = await saveRefToCache({
      storeRoot,
      docId: 'Video36',
      tag: '@Capitan',
      category: 'persona',
      source: 'flow',
      data: jpgA,
    });
    const saveLower = await saveRefToCache({
      storeRoot,
      docId: 'video36',
      tag: '@Capitan',
      category: 'persona',
      source: 'flow',
      data: jpgB,
    });
    assert.equal(saveUpper.ok && saveLower.ok, true);
    assert.notEqual(saveUpper.entry?.sha256, saveLower.entry?.sha256);

    const resUpper = resolveRefFile({ storeRoot, docId: 'Video36', tag: '@Capitan' });
    const resLower = resolveRefFile({ storeRoot, docId: 'video36', tag: '@Capitan' });
    assert.equal(resUpper.ok && resLower.ok, true);
    assert.deepEqual(fs.readFileSync(resUpper.filePath!), jpgA);
    assert.deepEqual(fs.readFileSync(resLower.filePath!), jpgB);

    // Foreign refs-canon.json (different docId) blocks BOTH read (no direct fallback!) and write
    const victimId = 'victim-doc';
    const victimDir = refCacheDirFor(storeRoot, victimId);
    fs.mkdirSync(victimDir, { recursive: true });
    fs.writeFileSync(path.join(victimDir, 'Capitan.jpg'), jpgA);
    fs.writeFileSync(
      path.join(victimDir, REF_CACHE_INDEX_FILE),
      JSON.stringify({ schemaVersion: 1, docId: 'other-doc', updatedAt: '', entries: {} })
    );

    const leakedRead = resolveRefFile({ storeRoot, docId: victimId, tag: '@Capitan' });
    assert.equal(leakedRead.ok, false);
    const blockedWrite = await saveRefToCache({
      storeRoot,
      docId: victimId,
      tag: '@Capitan',
      category: 'persona',
      source: 'flow',
      data: jpgB,
    });
    assert.equal(blockedWrite.ok, false);
    assert.deepEqual(fs.readFileSync(path.join(victimDir, 'Capitan.jpg')), jpgA);
    const auditOwner = auditDocumentContinuitySheets({
      docId: victimId,
      storeRoot,
      references: [],
      clipTags: [{ clipNumber: 1, tags: ['@Capitan'] }],
    });
    assert.ok(auditOwner.indexError);
    assert.match(auditOwner.warningBanner, /otro documental/i);

    // Legacy migration: exact-case matching + SHA-256 verification + preserves legacy folder
    const legacyDocId = 'doc-1797699974934-35rs';
    const legacyDir = path.join(storeRoot, 'ref-cache', legacySafeDocKey(legacyDocId));
    fs.mkdirSync(path.join(legacyDir, 'fichas_individuales'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'Canon_Test.jpg'), jpgA);
    fs.writeFileSync(path.join(legacyDir, 'fichas_individuales', 'Ficha_1.jpg'), jpgB);

    // Wrong casing must NOT see or migrate the lowercase legacy folder on APFS
    const wrongCase = await migrateLegacyRefCacheDir({ storeRoot, docId: 'DOC-1797699974934-35RS' });
    assert.equal(wrongCase.status, 'no-legacy');
    assert.deepEqual(listManualIndividualSheets(storeRoot, 'DOC-1797699974934-35RS'), []);
    assert.equal(listManualIndividualSheets(storeRoot, legacyDocId).length, 1);

    const dry = await migrateLegacyRefCacheDir({ storeRoot, docId: legacyDocId, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.status, 'dry-run');
    assert.equal(dry.copiedFiles.length, 2);

    const mig = await migrateLegacyRefCacheDir({ storeRoot, docId: legacyDocId });
    assert.equal(mig.ok, true);
    assert.equal(mig.status, 'migrated');
    assert.equal(mig.copiedFiles.length, 2);
    // Legacy folder stays intact
    assert.equal(fs.existsSync(path.join(legacyDir, 'Canon_Test.jpg')), true);
    // New hashed folder has verified copies and strict ownership index
    const newDir = refCacheDirFor(storeRoot, legacyDocId);
    assert.deepEqual(fs.readFileSync(path.join(newDir, 'Canon_Test.jpg')), jpgA);
    assert.deepEqual(fs.readFileSync(path.join(newDir, 'fichas_individuales', 'Ficha_1.jpg')), jpgB);
    assert.equal(JSON.parse(fs.readFileSync(path.join(newDir, REF_CACHE_INDEX_FILE), 'utf8')).docId, legacyDocId);

    // Legacy folder owned by a different docId must be refused
    const foreignLegacyId = 'legacy-foreign';
    const foreignLegacyDir = path.join(storeRoot, 'ref-cache', legacySafeDocKey(foreignLegacyId));
    fs.mkdirSync(foreignLegacyDir, { recursive: true });
    fs.writeFileSync(path.join(foreignLegacyDir, 'Capitan.jpg'), jpgA);
    fs.writeFileSync(
      path.join(foreignLegacyDir, REF_CACHE_INDEX_FILE),
      JSON.stringify({ schemaVersion: 1, docId: 'someone-else', updatedAt: '', entries: {} })
    );
    const refusedLegacy = await migrateLegacyRefCacheDir({ storeRoot, docId: foreignLegacyId });
    assert.equal(refusedLegacy.ok, false);
    assert.equal(refusedLegacy.status, 'refused');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. Continuity comparison before & after animating (<= 4 attachments, real FFmpeg strip, prompts)
// ---------------------------------------------------------------------------------------------------
test('continuityCheck caps attachments <= 4, updates fingerprint on ref changes, builds real strip and preserves prompt formats', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contcheck-'));
  try {
    const mkImg = (name: string, color: string) => {
      const p = path.join(root, name);
      execFileSync('/usr/sbin/taskpolicy', [
        '-b',
        FFMPEG,
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=320x180:d=1`,
        '-frames:v',
        '1',
        p,
      ]);
      return p;
    };
    const imgInit = mkImg('init.jpg', '0x1e3a5f');
    const imgPrev = mkImg('prev.jpg', '0x3a2e1e');
    const imgRef1 = mkImg('ref1.jpg', '0x5f1e1e');
    const imgRef2 = mkImg('ref2.jpg', '0x1e5f3a');
    const imgRef3 = mkImg('ref3.jpg', '0x5f4b1e');
    const fakeVideo = path.join(root, 'clip.mp4');
    fs.writeFileSync(fakeVideo, Buffer.alloc(1024, 9));
    const fakeSheet = mkImg('contact.jpg', '0x222222');

    // Build REAL horizontal JPEG strip with ffmpeg
    const stripPath = path.join(root, 'ficha_refs_clip.jpg');
    const strip = await buildReferenceStrip({
      refs: [
        { tag: '@Female_Pirate_Boarder_A_1720', category: 'persona', filePath: imgRef1 },
        { tag: '@Pirate_Sloop_William_1720', category: 'barco', filePath: imgRef2 },
        { tag: '@Nassau_Harbor_1718', category: 'lugar', filePath: imgRef3 },
      ],
      outJpgPath: stripPath,
      ffmpegBin: FFMPEG,
    });
    assert.equal(strip.ok, true, strip.error);
    assert.equal(strip.includedTags.length, 3);
    assert.ok((strip.sizeBytes || 0) > 500);

    // Attachment caps strictly <= 4 everywhere
    const preStrip = selectPreAnimateAttachments({
      initialImagePath: imgInit,
      prevClipLastFramePath: imgPrev,
      refStripPath: stripPath,
    });
    assert.deepEqual(preStrip.roles, ['initial', 'prev', 'ref_strip']);
    assert.ok(preStrip.paths.length <= MAX_CONTINUITY_ATTACHMENTS);

    const preRaw = selectPreAnimateAttachments({
      initialImagePath: imgInit,
      prevClipLastFramePath: imgPrev,
      rawRefPaths: [imgRef1, imgRef2, imgRef3],
      sharesSubjectWithPrev: true,
    });
    assert.equal(preRaw.paths.length, 4);

    const vidSel = selectVideoReviewAttachments({
      videoPath: fakeVideo,
      initialImagePath: imgInit,
      contactSheetPath: fakeSheet,
      refStripPath: stripPath,
    });
    assert.deepEqual(vidSel.roles, ['video', 'initial', 'contact_sheet', 'ref_strip']);
    assert.equal(vidSel.paths.length, 4);
    assert.equal(vidSel.omittedInitial, false);

    // Fingerprint changes immediately when a reference sheet file changes size/mtime
    const fp1 = computeContinuityPreAnimateFingerprint({
      imageHash: 'abc123',
      videoPrompt: 'Sailor climbs rigging.',
      refPaths: [imgRef1],
    });
    fs.writeFileSync(imgRef1, Buffer.concat([fs.readFileSync(imgRef1), Buffer.alloc(64, 1)]));
    const fp2 = computeContinuityPreAnimateFingerprint({
      imageHash: 'abc123',
      videoPrompt: 'Sailor climbs rigging.',
      refPaths: [imgRef1],
    });
    assert.notEqual(fp1, fp2);

    // Pre-animate prompt preserves all 7 points + LUZ_VELA/RESUMEN/VEREDICTO and adds exact age + ropes rule
    const prePrompt = buildContinuityPreAnimatePrompt({
      videoPrompt: 'Sailor holds a rope on deck.',
      hasPrevFrame: true,
      refs: [
        { tag: '@Female_Pirate_Boarder_A_1720', category: 'persona' },
        { tag: '@Pirate_Sloop_William_1720', category: 'barco' },
      ],
    });
    assert.match(prePrompt, /LUZ_VELA:/);
    assert.match(prePrompt, /RESUMEN:/);
    assert.match(prePrompt, /VEREDICTO:/);
    assert.match(prePrompt, /edad aparente exacta/i);
    assert.match(prePrompt, /cuerdas o jarcia/i);
    assert.match(prePrompt, /ropa.*mandan el prompt/i);

    // Deduplicate paths so duplicate refs never waste the <=4 cap
    const preDup = selectPreAnimateAttachments({
      initialImagePath: imgInit,
      prevClipLastFramePath: imgInit,
      rawRefPaths: [imgRef1, imgRef1, imgRef2, imgRef3],
      sharesSubjectWithPrev: false,
    });
    assert.equal(new Set(preDup.paths).size, preDup.paths.length);
    assert.ok(preDup.paths.length <= MAX_CONTINUITY_ATTACHMENTS);

    const vidNoStripPrompt = buildContinuityVideoReviewPrompt({
      sceneRequest: 'The sloop sails upwind.',
      seconds: 8,
      refs: [{ tag: '@Pirate_Sloop_William_1720', category: 'barco' }],
      stripAttached: false,
    });
    assert.match(vidNoStripPrompt, /Sin tira de fichas adjunta/);

    // Video review prompt compares 0–2 s, 3–5 s, 6–7 s + wind/flags, keeping VEREDICTO at(-2)
    const vidPrompt = buildContinuityVideoReviewPrompt({
      sceneRequest: 'The sloop sails upwind.',
      seconds: 8,
      refs: [{ tag: '@Pirate_Sloop_William_1720', category: 'barco' }],
    });
    assert.match(vidPrompt, /0–2 s/);
    assert.match(vidPrompt, /3–5 s/);
    assert.match(vidPrompt, /6–7 s/);
    assert.match(vidPrompt, /viento/i);
    const tail = vidPrompt.trim().split('\n');
    assert.ok(tail.at(-2)?.startsWith('VEREDICTO:'));
    assert.ok(tail.at(-1)?.startsWith('CAUSA:'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
