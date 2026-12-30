import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  SHORT_PACKAGE_KILL_SWITCH_FILE,
  checkShortProvenance,
  computeFileSha256,
  computeLook916Boxes,
  evaluateShortMeasurements,
  extractShortCovers,
  isShortPackageDisabled,
  markShortPublishedIdempotent,
  readShortReviewShaRecord,
  recordShortReviewCompletedSha,
  resolveColaItemClipId,
  runAvFoundationLastFrame,
  runShortPackage,
  upsertColaWithContentIdentity,
  validateShortColaMetadata,
  type LastFrameExtractorFn,
  type Look916Config,
  type ShortProvenanceRecord,
} from '../server/shortPackage';

const BASE_LOOK_916: Look916Config = {
  logoWPct: 12.96, // ~140 px @1080
  logoXPct: 11.39, // ~123 px @1080
  logoYPct: 3.75, // ~72 px @1920
  captionBottomPct: 20,
  captionFontSize: 21,
  captionEmOfHeight: 0.0306923,
  logoAspectHW: 1.0,
  hdBadgeAspectHW: 103 / 152,
};

function makeTempEnv(prefix = 'hm-shortpkg-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const storeRoot = path.join(root, 'store');
  const colaDir = path.join(storeRoot, 'cola-videos');
  const coversDir = path.join(root, 'covers');
  const refsDir = path.join(root, 'refs');
  fs.mkdirSync(storeRoot, { recursive: true });
  fs.mkdirSync(colaDir, { recursive: true });
  fs.mkdirSync(coversDir, { recursive: true });
  fs.mkdirSync(refsDir, { recursive: true });
  const ref1 = path.join(refsDir, 'Penicilina_VC4.mp4');
  const ref2 = path.join(refsDir, 'Louvre_VC9.mp4');
  fs.writeFileSync(ref1, 'fake-ref-1-bytes');
  fs.writeFileSync(ref2, 'fake-ref-2-bytes');
  return { root, storeRoot, colaDir, coversDir, refsDir, ref1, ref2 };
}

function makeMp4(dir: string, name: string, bytes: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function makeFakeExtractor(opts?: {
  width?: number;
  height?: number;
  durationSec?: number;
  hdRoiHasSignal?: boolean;
  fail?: boolean;
}): LastFrameExtractorFn {
  return async ({ out9x16Path, out3x4Path }) => {
    if (opts?.fail) return { ok: false, error: 'simulated_avfoundation_error' };
    const width = opts?.width ?? 1080;
    const height = opts?.height ?? 1920;
    const crop3x4Height = Math.min(height, Math.round((width * 4) / 3));
    fs.mkdirSync(path.dirname(out9x16Path), { recursive: true });
    fs.writeFileSync(out9x16Path, 'fake-9x16-jpeg-data');
    fs.writeFileSync(out3x4Path, 'fake-3x4-jpeg-data');
    return {
      ok: true,
      durationSec: opts?.durationSec ?? 64.5,
      width,
      height,
      crop3x4Width: width,
      crop3x4Height,
      hdRoiHasSignal: opts?.hdRoiHasSignal ?? true,
    };
  };
}

function makeCleanMetadata(docId = 'doc-krakatoa-1883') {
  return {
    docId,
    clipId: 'vc-101',
    rumbleLongVideoId: 'v7abcde',
    youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    copyEn: 'Krakatoa shook the planet in 1883. Full documentary out now.',
    hashtags: ['#Krakatoa', '#History', '#TracesOfHumanity'],
    commentEn: 'Which clue surprised you most? Watch the full documentary on Rumble.',
  };
}

function makeCleanProvenance(pieceId: string, docId = 'doc-krakatoa-1883', musicTrackId = 'track-new-01'): ShortProvenanceRecord {
  return {
    pieceId,
    docId,
    clips: [
      { clipIndex: 1, origin: 'new', clipAssetId: `${pieceId}-s01`, label: 'Escena 1' },
      { clipIndex: 2, origin: 'new', clipAssetId: `${pieceId}-s02`, label: 'Escena 2' },
    ],
    voiceText: 'On August twenty-seven, sailors heard a blast thousands of miles away across quiet tropical waters.',
    musicTrackId,
    docNarrationTexts: ['The volcanic island collapsed beneath the Sunda Strait as ash darkened the sky for days.'],
    docMusicTrackId: 'doc-ost-main',
    docClipIds: ['doc-clip-01', 'doc-clip-02'],
  };
}

/** Simulates Raydel approving a piece from the Panel (tests NEVER use upsert to approve). */
function simulateRaydelPanelApproval(colaDir: string, pieceId: string, approvedSha256: string) {
  const file = path.join(colaDir, 'cola.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = store.items.find((x: any) => x.id === pieceId);
  assert.ok(item, `Expected item ${pieceId} in cola.json`);
  item.status = 'aprobado';
  item.approvedAt = '12/28/2026 9:20 PM';
  item.approvedVersion = item.version || 'v1';
  item.approvedFilename = item.filename || '';
  item.approvedSha256 = approvedSha256;
  item.approvedBy = 'Raydel (Panel)';
  item.approvedQuote = 'OK desde Panel Lateral';
  item.approvedNetworks = ['rumble', 'facebook', 'instagram', 'tiktok'];
  fs.writeFileSync(file, JSON.stringify(store, null, 2));
}

// ---------------------------------------------------------------------------------------------------
// Good Case 1: New >= 62s short (1080x1920 & 1440x2560), same docId allowed when 100% new material
// ---------------------------------------------------------------------------------------------------
test('Good 1: new >=62s short from SAME docId creates 9:16 + 3:4 covers, complete cola.json, 1 sheet and enqueues shortReview', async () => {
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'krakatoa_new_v1.mp4', 'video-bytes-v1-clean');
    const priorShort = makeCleanProvenance('vc-prior-01', 'doc-krakatoa-1883', 'track-prior-01');
    priorShort.voiceText = 'Far offshore, captains checked trembling barometers under a strangely copper horizon.';

    const enqueued: any[] = [];
    const res = await runShortPackage({
      storeRoot: env.storeRoot,
      colaDir: env.colaDir,
      coversDir: env.coversDir,
      actor: 'Viral Clips (test)',
      pieceId: 'vc-new-02',
      kind: 'viral',
      pieceType: 'dyk',
      lang: 'en',
      title: 'The Barometer Spike Nobody Explained',
      version: 'v1',
      mp4Path: mp4,
      look916: BASE_LOOK_916,
      metadata: makeCleanMetadata('doc-krakatoa-1883'),
      provenance: makeCleanProvenance('vc-new-02', 'doc-krakatoa-1883', 'track-new-02'),
      existingProvenanceRecords: [priorShort],
      measurements: {
        subtitles: { alignment: 2, fontSize: 122, outline: 11, shadow: 6, centerY: 1474 },
        textBoxes: [
          { kind: 'cover_poster', text: 'THE SPIKE', capHPx: 86, x: 90, y: 340, w: 880, h: 300, onCover: true },
          { kind: 'dyk_label', text: '1/3 · AIR WAVE', capHPx: 52, x: 100, y: 320, w: 720, h: 120 },
          { kind: 'general', text: 'DID YOU KNOW?', capHPx: 43, x: 300, y: 222, w: 480, h: 68 },
        ],
        faceBoxes: [{ x: 320, y: 720, w: 320, h: 360, label: 'Captain' }],
      },
      referenceVideos: [
        { label: 'Penicilina VC4', mp4Path: env.ref1 },
        { label: 'Louvre VC9', mp4Path: env.ref2 },
      ],
      extractor: makeFakeExtractor({ width: 1080, height: 1920, durationSec: 64.5, hdRoiHasSignal: true }),
      comparisonBuilder: async ({ outPath }) => {
        fs.writeFileSync(outPath, 'fake-comparison-sheet-jpg');
        return { ok: true, outPath, sizeBytes: 25 };
      },
      shortReview: {
        add: (piece) => {
          enqueued.push(piece);
          return { ok: true, position: 1, already: false };
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.needsHelp, false);
    assert.ok(res.mp4Sha256 && res.mp4Sha256.length === 64);
    assert.equal(res.covers?.ok, true);
    assert.equal(res.covers?.crop3x4Width, 1080);
    assert.equal(res.covers?.crop3x4Height, 1440);
    assert.equal(res.covers?.boxes?.hdBadge.source, 'fallback');
    assert.equal(res.covers?.boxes?.hdBadge.w, 152);
    assert.equal(res.comparison?.ok, true);
    assert.equal(enqueued.length, 1);

    // Enqueueing must NOT stamp reviewSha256 yet (only reviewEnqueuedSha256 until Gemini completes!)
    const revRec = readShortReviewShaRecord(env.storeRoot, 'vc-new-02');
    assert.equal(revRec?.reviewEnqueuedSha256, res.mp4Sha256);
    assert.equal(revRec?.reviewSha256, null);
    assert.equal(revRec?.status, 'enqueued');
    assert.equal(res.cola?.item?.reviewSha256, null);
    assert.equal(res.cola?.item?.reviewEnqueuedSha256, res.mp4Sha256);

    // Once Gemini completes, recordShortReviewCompletedSha stamps reviewSha256 in both places
    const completed = recordShortReviewCompletedSha({
      storeRoot: env.storeRoot,
      colaDir: env.colaDir,
      pieceId: 'vc-new-02',
      mp4Sha256: res.mp4Sha256,
    });
    assert.equal(completed.ok, true);
    assert.equal(readShortReviewShaRecord(env.storeRoot, 'vc-new-02')?.reviewSha256, res.mp4Sha256);

    // cola.json complete & NEVER auto-approved
    const colaItem = res.cola?.item!;
    assert.equal(colaItem.status, 'pendiente_ok');
    assert.equal(colaItem.approvedAt, null);
    assert.equal(colaItem.mp4Sha256, res.mp4Sha256);
    assert.equal(colaItem.docId, 'doc-krakatoa-1883');
    assert.equal(colaItem.clipId, 'vc-101');
    assert.equal(colaItem.rumbleLongVideoId, 'v7abcde');
    assert.equal(colaItem.youtubeUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.deepEqual(colaItem.hashtags, ['#Krakatoa', '#History', '#TracesOfHumanity']);
    assert.ok((colaItem.commentEn || '').length <= 150);

    // Verify normalized HD box passed to extractor does NOT hardcode 1080x1920 when video is 1440x2560
    let capturedNorm: { xFrac: number; yFrac: number; wFrac: number; hFrac: number } | undefined;
    const cov1440 = await extractShortCovers({
      mp4Path: mp4,
      out9x16Path: path.join(env.coversDir, 'c1440_9x16.jpg'),
      out3x4Path: path.join(env.coversDir, 'c1440_3x4.jpg'),
      look916: BASE_LOOK_916,
      extractor: async ({ out9x16Path, out3x4Path, hdBoxNorm }) => {
        capturedNorm = hdBoxNorm;
        fs.writeFileSync(out9x16Path, 'fake-9x16-1440');
        fs.writeFileSync(out3x4Path, 'fake-3x4-1440');
        return { ok: true, durationSec: 65, width: 1440, height: 2560, crop3x4Width: 1440, crop3x4Height: 1920, hdRoiHasSignal: true };
      },
    });
    assert.equal(cov1440.ok, true);
    assert.ok(capturedNorm && Math.abs(capturedNorm.wFrac - 152 / 1080) < 0.002);
    assert.ok(capturedNorm && Math.abs(capturedNorm.xFrac - 805 / 1080) < 0.002);

    // Also verify 1440x2560 boxes and explicit look.hdBadge
    const boxes1440 = computeLook916Boxes(
      { ...BASE_LOOK_916, hdBadge: { x: 1074, y: 122, w: 202, h: 136 } },
      1440,
      2560
    );
    assert.equal(boxes1440.hdBadge.source, 'look-916');
    assert.equal(boxes1440.hdBadge.x, 1074);
    assert.equal(boxes1440.hdBadge.w, 202);
    assert.equal(boxes1440.crop3x4H, 1920);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Good Case 2: Confirmed network-by-network publishing with matching approved SHA-256 (zero dupes)
// ---------------------------------------------------------------------------------------------------
test('Good 2: marks rumble -> facebook -> instagram -> tiktok individually without duplicates', async () => {
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'short_v1.mp4', 'approved-bytes-exact');
    const sha = await computeFileSha256(mp4);
    upsertColaWithContentIdentity({
      colaDir: env.colaDir,
      id: 'vc-pub-01',
      actor: 'builder',
      docId: 'doc-krakatoa-1883',
      mp4Path: mp4,
      mp4Sha256: sha,
      metadata: { ...makeCleanMetadata(), mp4Sha256: sha },
      version: 'v1',
    });
    simulateRaydelPanelApproval(env.colaDir, 'vc-pub-01', sha);

    const serverNets = new Set<string>();
    const applyLocalPublishedMark = async ({ network }: any) => {
      serverNets.add(network);
      return { ok: true, publishedNetworks: [...serverNets] };
    };

    const order: Array<[string, string]> = [
      ['rumble', 'https://rumble.com/shorts/v111111'],
      ['facebook', 'https://www.facebook.com/reel/222222'],
      ['instagram', 'https://www.instagram.com/reel/333333'],
      ['tiktok', 'https://www.tiktok.com/@traces/video/444444'],
    ];

    for (const [net, url] of order) {
      const r = await markShortPublishedIdempotent({
        colaDir: env.colaDir,
        pieceId: 'vc-pub-01',
        network: net,
        publishedUrl: url,
        mp4Path: mp4,
        applyLocalPublishedMark,
      });
      assert.equal(r.ok, true, `Failed marking ${net}: ${r.error}`);
      assert.equal(r.statusCode, 200);
    }

    // Re-marking an already published network is a clean no-op without duplicates
    const repeat = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-pub-01',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v111111',
      mp4Path: mp4,
      applyLocalPublishedMark,
    });
    assert.equal(repeat.ok, true);
    assert.equal(repeat.alreadyComplete, true);
    assert.equal(serverNets.size, 4);
    assert.equal(repeat.item?.networks.rumble.published, true);
    assert.equal(repeat.item?.networks.facebook.published, true);
    assert.equal(repeat.item?.networks.instagram.published, true);
    assert.equal(repeat.item?.networks.tiktok.published, true);
    assert.equal(repeat.item?.networks.youtube.published, false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Bad Case 1: Replacing MP4 after OK while keeping `v3` expires OK & review and blocks mark (409)
// ---------------------------------------------------------------------------------------------------
test('Bad 1: replacing MP4 under same v3 changes SHA-256, invalidates OK & review, and blocks mark-published (409)', async () => {
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'short_v3.mp4', 'original-v3-bytes');
    const oldSha = await computeFileSha256(mp4);
    const up1 = upsertColaWithContentIdentity({
      colaDir: env.colaDir,
      id: 'vc-swap-01',
      actor: 'builder',
      docId: 'doc-krakatoa-1883',
      mp4Path: mp4,
      mp4Sha256: oldSha,
      metadata: { ...makeCleanMetadata(), mp4Sha256: oldSha },
      version: 'v3',
      reviewSha256: oldSha,
    });
    assert.equal(up1.ok, true);
    simulateRaydelPanelApproval(env.colaDir, 'vc-swap-01', oldSha);

    // Replace file content keeping the EXACT same path and version v3!
    fs.writeFileSync(mp4, 'silently-replaced-v3-bytes');
    const newSha = await computeFileSha256(mp4);
    assert.notEqual(newSha, oldSha);

    // mark-published must reject with 409 and MUST NOT mutate/erase existing approval fields in cola.json
    const mark = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-swap-01',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v999999',
      mp4Path: mp4,
      colaOnly: true,
    });
    assert.equal(mark.ok, false);
    assert.equal(mark.statusCode, 409);
    assert.equal(mark.needsHelp, true);
    assert.equal(mark.item?.status, 'aprobado');
    assert.ok(mark.item?.approvedAt, '409 must never erase approvedAt');
    assert.equal(mark.item?.approvedSha256, oldSha);
    assert.equal(mark.item?.reviewSha256, oldSha);
    const persistedAfter409 = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    const persistedItem = persistedAfter409.items.find((x: any) => x.id === 'vc-swap-01');
    assert.equal(persistedItem?.status, 'aprobado');
    assert.ok(persistedItem?.approvedAt);
    assert.equal(persistedItem?.approvedSha256, oldSha);

    // Regression (fo9-v15-t4): legacy approval with approvedAt set but approvedSha256=null returns 409 WITHOUT erasing approvedAt/status
    const rawCola = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    const legacyTarget = rawCola.items.find((x: any) => x.id === 'vc-swap-01');
    legacyTarget.approvedSha256 = null;
    fs.writeFileSync(path.join(env.colaDir, 'cola.json'), JSON.stringify(rawCola, null, 2), 'utf8');
    const markLegacy = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-swap-01',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v999999',
      mp4Path: mp4,
      colaOnly: true,
    });
    assert.equal(markLegacy.ok, false);
    assert.equal(markLegacy.statusCode, 409);
    const persistedLegacy = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    const legacyAfter = persistedLegacy.items.find((x: any) => x.id === 'vc-swap-01');
    assert.equal(legacyAfter?.status, 'aprobado', '409 must preserve status=aprobado when approvedSha256 is null');
    assert.ok(legacyAfter?.approvedAt, '409 must preserve approvedAt when approvedSha256 is null');

    // Re-upserting with a new SHA also clears approval & review flags
    const up2 = upsertColaWithContentIdentity({
      colaDir: env.colaDir,
      id: 'vc-swap-02',
      actor: 'builder',
      docId: 'doc-krakatoa-1883',
      mp4Path: mp4,
      mp4Sha256: oldSha,
      metadata: { ...makeCleanMetadata(), mp4Sha256: oldSha },
      version: 'v3',
      reviewSha256: oldSha,
    });
    assert.equal(up2.ok, true);
    simulateRaydelPanelApproval(env.colaDir, 'vc-swap-02', oldSha);
    const up3 = upsertColaWithContentIdentity({
      colaDir: env.colaDir,
      id: 'vc-swap-02',
      actor: 'builder',
      docId: 'doc-krakatoa-1883',
      mp4Path: mp4,
      mp4Sha256: newSha,
      metadata: { ...makeCleanMetadata(), mp4Sha256: newSha },
      version: 'v3',
    });
    assert.equal(up3.ok, true);
    assert.equal(up3.approvalInvalidated, true);
    assert.equal(up3.reviewInvalidated, true);
    assert.equal(up3.item?.status, 'pendiente_ok');
    assert.equal(up3.item?.approvedAt, null);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Bad Case 2: Failed/partial upload & interrupted sync between :4200 and cola.json
// ---------------------------------------------------------------------------------------------------
test('Bad 2: rejects unconfirmed mark (400), handles partial 2/4 networks, and retries interrupted sync without dupes', async () => {
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'short_partial.mp4', 'partial-bytes-ok');
    const sha = await computeFileSha256(mp4);
    upsertColaWithContentIdentity({
      colaDir: env.colaDir,
      id: 'vc-partial-01',
      actor: 'builder',
      docId: 'doc-krakatoa-1883',
      mp4Path: mp4,
      mp4Sha256: sha,
      metadata: { ...makeCleanMetadata(), mp4Sha256: sha },
      version: 'v1',
    });
    simulateRaydelPanelApproval(env.colaDir, 'vc-partial-01', sha);

    // No URL and no postId -> rejected 400
    const unconfirmed = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-partial-01',
      network: 'rumble',
      mp4Path: mp4,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.statusCode, 400);

    // Cut between :4200 and cola.json: attempt 1 fails on :4200, writes cola.json partial sync
    let serverCalls = 0;
    const serverNets = new Set<string>();
    const attempt1 = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-partial-01',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v555',
      mp4Path: mp4,
      applyLocalPublishedMark: async ({ network }) => {
        serverCalls++;
        if (serverCalls === 1) return { ok: false, error: 'connection_reset' };
        serverNets.add(network);
        return { ok: true, publishedNetworks: [...serverNets] };
      },
    });
    assert.equal(attempt1.ok, false);
    assert.equal(attempt1.partial, true);
    assert.deepEqual(attempt1.pendingTargets, ['server4200']);
    assert.equal(attempt1.item?.status, 'aprobado'); // not yet marked publicado until both sides succeed

    // Retry completes only :4200 without duplicating cola.json or touching other networks
    const attempt2 = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-partial-01',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v555',
      mp4Path: mp4,
      applyLocalPublishedMark: async ({ network }) => {
        serverCalls++;
        serverNets.add(network);
        return { ok: true, publishedNetworks: [...serverNets] };
      },
    });
    assert.equal(attempt2.ok, true);
    assert.equal(attempt2.item?.status, 'publicado');
    assert.equal(attempt2.item?.networks.rumble.published, true);
    assert.equal(attempt2.item?.networks.facebook.published, false);
    assert.equal(attempt2.item?.networks.instagram.published, false);
    assert.equal(attempt2.item?.networks.tiktok.published, false);
    assert.equal(serverCalls, 2);

    // Reverse cut: :4200 succeeds, cola.json write fails -> retry finishes cleanly without duplicating in serverNets
    const attempt3 = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-partial-01',
      network: 'facebook',
      publishedUrl: 'https://www.facebook.com/reel/777',
      mp4Path: mp4,
      failColaWrite: true,
      applyLocalPublishedMark: async ({ network }) => {
        serverNets.add(network);
        return { ok: true, publishedNetworks: [...serverNets] };
      },
    });
    assert.equal(attempt3.ok, false);
    assert.equal(attempt3.partial, true);
    assert.deepEqual(attempt3.pendingTargets, ['colaJson']);

    const attempt4 = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-partial-01',
      network: 'facebook',
      publishedUrl: 'https://www.facebook.com/reel/777',
      mp4Path: mp4,
      applyLocalPublishedMark: async ({ network }) => {
        serverNets.add(network);
        return { ok: true, publishedNetworks: [...serverNets] };
      },
    });
    assert.equal(attempt4.ok, true);
    assert.deepEqual([...serverNets].sort(), ['facebook', 'rumble']);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Bad Case 3: Trimmed/re-encoded documentary clip (different SHA, same provenance), voice & music
// ---------------------------------------------------------------------------------------------------
test('Bad 3: blocks repeated doc clip, repeated short clip, 8+ word voice overlap, slogan, and reused musicTrackId', () => {
  const existing: ShortProvenanceRecord[] = [
    {
      pieceId: 'vc-other-short',
      docId: 'doc-krakatoa-1883',
      clips: [{ clipIndex: 1, origin: 'new', clipAssetId: 'shared-asset-99' }],
      voiceText: 'Fishermen along the Java coast watched the tide pull back in eerie silence before dawn.',
      musicTrackId: 'track-used-short',
    },
  ];

  // Re-encoded clip from the documentary (different SHA doesn't bypass provenance check!)
  const docClipRes = checkShortProvenance(
    {
      pieceId: 'vc-bad-doc',
      docId: 'doc-krakatoa-1883',
      clips: [{ clipIndex: 1, origin: 'doc', originDocId: 'doc-krakatoa-1883', originClipId: 'doc-clip-07' }],
      voiceText: 'A completely original voice line here with no overlap whatsoever.',
      musicTrackId: 'track-fresh-01',
    },
    existing
  );
  assert.equal(docClipRes.blocked, true);
  assert.ok(docClipRes.issues.some((i) => i.code === 'repeated_doc_clip'));

  // Reused clip from another short
  const shortClipRes = checkShortProvenance(
    {
      pieceId: 'vc-bad-short',
      docId: 'doc-krakatoa-1883',
      clips: [{ clipIndex: 1, origin: 'new', clipAssetId: 'shared-asset-99' }],
      voiceText: 'Another original line telling a distinct fact about the blast.',
      musicTrackId: 'track-fresh-02',
    },
    existing
  );
  assert.equal(shortClipRes.blocked, true);
  assert.ok(shortClipRes.issues.some((i) => i.code === 'repeated_short_clip'));

  // 8+ consecutive words from doc + slogan + reused doc music
  const voiceMusicRes = checkShortProvenance(
    {
      pieceId: 'vc-bad-vm',
      docId: 'doc-krakatoa-1883',
      clips: [{ clipIndex: 1, origin: 'new', clipAssetId: 'brand-new-asset' }],
      voiceText: 'The volcanic island collapsed beneath the Sunda Strait as ash darkened everything. Every story leaves a trace.',
      musicTrackId: 'doc-ost-main',
      docNarrationTexts: ['The volcanic island collapsed beneath the Sunda Strait as ash darkened the sky for days.'],
      docMusicTrackId: 'doc-ost-main',
    },
    existing
  );
  assert.equal(voiceMusicRes.blocked, true);
  assert.ok(voiceMusicRes.issues.some((i) => i.code === 'repeated_doc_voice'));
  assert.ok(voiceMusicRes.issues.some((i) => i.code === 'forbidden_slogan'));
  assert.ok(voiceMusicRes.issues.some((i) => i.code === 'repeated_doc_music'));

  // Music reused from another short
  const shortMusicRes = checkShortProvenance(
    {
      pieceId: 'vc-bad-music-short',
      docId: 'doc-krakatoa-1883',
      clips: [{ clipIndex: 1, origin: 'new', clipAssetId: 'brand-new-asset-2' }],
      voiceText: 'Brand new words with zero shared phrases from anywhere.',
      musicTrackId: 'track-used-short',
    },
    existing
  );
  assert.equal(shortMusicRes.blocked, true);
  assert.ok(shortMusicRes.issues.some((i) => i.code === 'repeated_short_music'));
});

// ---------------------------------------------------------------------------------------------------
// Bad Case 4: Missing HD, <62s, \an5 subs, micro-text / capH, overlaps, shadow edge, and "youtube"
// ---------------------------------------------------------------------------------------------------
test('Bad 4: rejects missing HD, <62s, \\an5 subtitles, micro-text, capH violations, overlaps, shadow edge, and youtube mark', async () => {
  const m = evaluateShortMeasurements(
    {
      durationSec: 58.4,
      outW: 1080,
      outH: 1920,
      hdBadgePresent: false,
      subtitles: { alignment: 5, assTag: '\\an5\\pos(540,1536)', fontSize: 60, outline: 3, centerY: 1536 },
      textBoxes: [
        { kind: 'general', text: 'TINY', capHPx: 24 }, // micro-text 18-30 px
        { kind: 'dyk_label', text: '1/3 · FACT', capHPx: 45 }, // < 50 px (2.6%)
        { kind: 'cover_poster', text: 'COVER', capHPx: 68, x: 110, y: 70, w: 900, h: 120, onCover: true }, // < 81 px (4.2%) + over globe & HD
        { kind: 'general', text: 'LABEL', capHPx: 48, x: 350, y: 650, w: 200, h: 60 }, // over face
      ],
      faceBoxes: [{ x: 330, y: 620, w: 250, h: 250, label: 'Subject' }],
      hasStraightShadowEdgeOnLightSky: true,
    },
    BASE_LOOK_916
  );

  assert.equal(m.ok, false);
  const codes = new Set(m.issues.map((i) => i.code));
  assert.ok(codes.has('duration_under_62s'));
  assert.ok(codes.has('missing_hd_badge'));
  assert.ok(codes.has('subtitle_alignment_an5'));
  assert.ok(codes.has('subtitle_shifted_down'));
  assert.ok(codes.has('subtitle_too_small'));
  assert.ok(codes.has('subtitle_outline_thin'));
  assert.ok(codes.has('micro_text'));
  assert.ok(codes.has('text_below_cap_h_min'));
  assert.ok(codes.has('text_over_globe'));
  assert.ok(codes.has('text_over_hd_badge'));
  assert.ok(codes.has('text_over_face'));
  assert.ok(codes.has('straight_shadow_edge_light_sky'));

  // youtube mark strictly rejected with 400
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'short_yt.mp4', 'yt-check-bytes');
    const ytRes = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-yt',
      network: 'youtube',
      publishedUrl: 'https://www.youtube.com/shorts/abcdef',
      mp4Path: mp4,
    });
    assert.equal(ytRes.ok, false);
    assert.equal(ytRes.statusCode, 400);

    // Metadata validator rejects YouTube mention in copy/comment, malformed youtubeUrl, and wrong hashtag count
    const badMeta = validateShortColaMetadata({
      ...makeCleanMetadata(),
      mp4Sha256: await computeFileSha256(mp4),
      youtubeUrl: 'javascript:alert(1)',
      copyEn: 'Watch more on YouTube!',
      hashtags: ['#One', '#Two'],
      commentEn: 'x'.repeat(160),
    });
    assert.equal(badMeta.ok, false);
    assert.ok(badMeta.issues.length >= 4);

    // Missing mp4Path and missing mp4Sha256 rejected cleanly with 400
    const missingShaRes = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'vc-yt',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v123',
      mp4Path: path.join(env.root, 'does_not_exist.mp4'),
      colaOnly: true,
    });
    assert.equal(missingShaRes.ok, false);
    assert.equal(missingShaRes.statusCode, 400);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Extras: Kill switch, missing references / AVFoundation failure -> needsHelp, never auto-approves
// ---------------------------------------------------------------------------------------------------
test('Kill switch skips safely and missing references or AVFoundation failure report needsHelp', async () => {
  const env = makeTempEnv();
  try {
    const mp4 = makeMp4(env.root, 'short_ks.mp4', 'ks-bytes');
    fs.writeFileSync(path.join(env.storeRoot, SHORT_PACKAGE_KILL_SWITCH_FILE), 'off');
    assert.equal(isShortPackageDisabled(env.storeRoot), true);

    const skipped = await runShortPackage({
      storeRoot: env.storeRoot,
      colaDir: env.colaDir,
      coversDir: env.coversDir,
      actor: 'test',
      pieceId: 'vc-ks',
      title: 'Kill Switch Piece',
      mp4Path: mp4,
      look916: BASE_LOOK_916,
      metadata: makeCleanMetadata(),
      provenance: makeCleanProvenance('vc-ks'),
      extractor: makeFakeExtractor(),
    });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);
    assert.equal(fs.existsSync(path.join(env.colaDir, 'cola.json')), false);

    // Disable kill switch and test AVFoundation failure -> needsHelp: true
    fs.unlinkSync(path.join(env.storeRoot, SHORT_PACKAGE_KILL_SWITCH_FILE));
    const avFail = await extractShortCovers({
      mp4Path: mp4,
      out9x16Path: path.join(env.coversDir, 'a.jpg'),
      out3x4Path: path.join(env.coversDir, 'b.jpg'),
      look916: BASE_LOOK_916,
      extractor: makeFakeExtractor({ fail: true }),
    });
    assert.equal(avFail.ok, false);
    assert.equal(avFail.needsHelp, true);

    // Missing published references -> 207 with needsHelp: true (still writes cola.json!)
    const noRefs = await runShortPackage({
      storeRoot: env.storeRoot,
      colaDir: env.colaDir,
      coversDir: env.coversDir,
      actor: 'test',
      pieceId: 'vc-norefs',
      title: 'No Refs Piece',
      mp4Path: mp4,
      look916: BASE_LOOK_916,
      metadata: makeCleanMetadata(),
      provenance: makeCleanProvenance('vc-norefs'),
      referenceVideos: [{ label: 'Only One', mp4Path: env.ref1 }],
      extractor: makeFakeExtractor(),
    });
    assert.equal(noRefs.needsHelp, true);
    assert.ok(noRefs.helpReasons.includes('missing_published_references'));
    assert.equal(noRefs.cola?.item?.status, 'pendiente_ok');
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('markShortPublishedIdempotent resolves clipId from legacy geminiNote (v16-vc2-titanic-lifeboats pattern) and backfills root clipId', async () => {
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'viral',
      geminiNote: 'v2 100 % desde :4200. clipId=vc-1797017770709-1 | sha256=ad29d219',
    }),
    'vc-1797017770709-1'
  );
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'trailer',
      slotLabel: 'Tráiler 5 (Timeline)',
    }),
    'trailer-5'
  );
  // Skeptic #1 & R2 #1/#2: contradictory clipIds (including trailing period), conflicting trailer slotLabel,
  // or trailer clipId on a viral piece MUST return '' (triggering 409)
  // Skeptic R3 #3: root clipId contradicting geminiNote clipId MUST return '' (409)
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'viral',
      clipId: 'vc-antiguo',
      geminiNote: 'clipId=vc-nuevo',
    }),
    ''
  );
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'viral',
      geminiNote: 'clipId=vc-antiguo | corregido clipId=vc-nuevo.',
    }),
    ''
  );
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'trailer',
      slotLabel: 'Tráiler 5',
      geminiNote: 'clipId=trailer-2',
    }),
    ''
  );
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'viral',
      geminiNote: 'clipId=trailer-2',
    }),
    ''
  );
  assert.equal(
    resolveColaItemClipId({
      pieceType: 'viral',
      geminiNote: 'sin identificador de clip',
    }),
    ''
  );

  const env = makeTempEnv('hm-legacy-clipid-');
  try {
    const mp4 = path.join(env.root, 'titanic_v2.mp4');
    fs.writeFileSync(mp4, 'titanic-v2-approved-bytes');
    const sha = await computeFileSha256(mp4);

    // Write a legacy cola.json entry matching v16-vc2-titanic-lifeboats (NO root clipId, only clipId=... in geminiNote)
    fs.mkdirSync(env.colaDir, { recursive: true });
    fs.writeFileSync(
      path.join(env.colaDir, 'cola.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            id: 'v16-vc2-titanic-lifeboats',
            docId: 'doc-1797014275797-0d88',
            pieceType: 'viral',
            slotLabel: 'VC#2 EN',
            version: 'v2',
            status: 'aprobado',
            mp4Path: mp4,
            mp4Sha256: sha,
            approvedAt: '12/30 10:02 AM',
            approvedSha256: sha,
            approvedVersion: 'v2',
            geminiNote: 'v2 ok. clipId=vc-1797017770709-1 | sha256=' + sha,
            networks: {},
          },
        ],
      })
    );

    const markedCalls: Array<{ docId: string; clipId: string; network: string }> = [];
    const res = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'v16-vc2-titanic-lifeboats',
      network: 'tiktok',
      publishedUrl: 'https://www.tiktok.com/@huellas_de_la_humanidad/video/7725122009629232415',
      mp4Path: mp4,
      applyLocalPublishedMark: async ({ docId, clipId, network }) => {
        markedCalls.push({ docId, clipId, network });
        return { ok: true, publishedNetworks: [network] };
      },
    });
    assert.equal(res.ok, true, `expected 200 for legacy geminiNote clipId, got: ${res.error}`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(markedCalls, [
      { docId: 'doc-1797014275797-0d88', clipId: 'vc-1797017770709-1', network: 'tiktok' },
    ]);
    // Root clipId must be backfilled in cola.json
    const saved = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    assert.equal(saved.items[0].clipId, 'vc-1797017770709-1');

    // Caller passing a conflicting clipId MUST still get 409!
    const mismatch = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: 'v16-vc2-titanic-lifeboats',
      clipId: 'vc-wrong-999',
      network: 'rumble',
      publishedUrl: 'https://rumble.com/shorts/v7kuhmc',
      mp4Path: mp4,
      applyLocalPublishedMark: async () => ({ ok: true, publishedNetworks: ['rumble'] }),
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.statusCode, 409);

    // Skeptic #2: if another session updates clipId in cola.json while :4200 is marking,
    // markShortPublishedIdempotent MUST roll back :4200 and return 409 without writing stale clipId!
    const racePieceId = 'v16-race-clipid';
    const curCola = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    curCola.items.push({
      id: racePieceId,
      docId: 'doc-1797014275797-0d88',
      pieceType: 'viral',
      version: 'v2',
      status: 'aprobado',
      mp4Path: mp4,
      mp4Sha256: sha,
      approvedAt: '12/30 10:02 AM',
      approvedSha256: sha,
      approvedVersion: 'v2',
      geminiNote: 'clipId=vc-old-1',
      networks: {},
    });
    fs.writeFileSync(path.join(env.colaDir, 'cola.json'), JSON.stringify(curCola));
    let rolledBack = false;
    const raceRes = await markShortPublishedIdempotent({
      colaDir: env.colaDir,
      pieceId: racePieceId,
      network: 'facebook',
      publishedUrl: 'https://www.facebook.com/reel/999',
      mp4Path: mp4,
      applyLocalPublishedMark: async () => {
        // Concurrent session fixes clipId in cola.json while :4200 is in flight
        const c = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
        const target = c.items.find((x: any) => x.id === racePieceId);
        target.geminiNote = 'clipId=vc-new-2';
        fs.writeFileSync(path.join(env.colaDir, 'cola.json'), JSON.stringify(c));
        return {
          ok: true,
          publishedNetworks: ['facebook'],
          rollback: async () => {
            rolledBack = true;
          },
        };
      },
    });
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.statusCode, 409);
    assert.equal(rolledBack, true);
    const afterRace = JSON.parse(fs.readFileSync(path.join(env.colaDir, 'cola.json'), 'utf8'));
    const raceItem = afterRace.items.find((x: any) => x.id === racePieceId);
    assert.equal(raceItem.clipId, undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Optional real Swift AVFoundation test (runs only when HUELLAS_TEST_SWIFT=1 on a green Mac)
// ---------------------------------------------------------------------------------------------------
test('Real AVFoundation extract-last-frame.swift test', { skip: process.env.HUELLAS_TEST_SWIFT !== '1' }, async () => {
  const env = makeTempEnv('hm-swift-');
  try {
    const mp4 = path.join(env.root, 'synth_1080x1920.mp4');
    execFileSync('/usr/sbin/taskpolicy', [
      '-b',
      'ffmpeg',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x102030:s=1080x1920:d=1:r=30',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      mp4,
    ]);
    const out9x16 = path.join(env.coversDir, 'real_9x16.jpg');
    const out3x4 = path.join(env.coversDir, 'real_3x4.jpg');
    const boxes = computeLook916Boxes(BASE_LOOK_916, 1080, 1920);
    const raw = await runAvFoundationLastFrame({
      mp4Path: mp4,
      out9x16Path: out9x16,
      out3x4Path: out3x4,
      offsetSec: 0.01,
      hdBox: boxes.hdBadge,
    });
    assert.equal(raw.ok, true, `AVFoundation failed: ${raw.error}`);
    assert.equal(raw.width, 1080);
    assert.equal(raw.height, 1920);
    assert.equal(raw.crop3x4Width, 1080);
    assert.equal(raw.crop3x4Height, 1440);
    assert.ok(fs.statSync(out9x16).size > 0);
    assert.ok(fs.statSync(out3x4).size > 0);
    assert.equal(raw.hdRoiHasSignal, false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
