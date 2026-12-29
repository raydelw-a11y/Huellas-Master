// Transactional engine, crash recovery (real SIGKILL), Skeptic guards, security allowlist,
// failure-injection atomicity, concurrency, archive credits, and Prueba E2E tests.
// Run: /usr/sbin/taskpolicy -b npx tsx --test tests/clipRemakeStaging.test.ts
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';
import {
  containsHtmlTags,
  createClipRemakeManager,
  normalizeClipRemakeOrigin,
  normalizeClipRemakeReviewResult,
  readClipRemakeState,
  readDocRemakeOrigins,
  sha256File,
  validateCompleteArchiveCredit,
  type ClipRemakeDeps,
} from '../server/clipRemakeStaging';
import { buildArchiveCreditsBlock, usedArchiveImages } from '../src/utils/archiveImages';

const FFMPEG_BIN = String(ffmpegStatic || 'ffmpeg');
const tmpBase = fs.mkdtempSync(
  path.join(fs.realpathSync(os.tmpdir()), 'huellas-clip-remake-engine-')
);
after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

let videoV1 = '';
let videoV2 = '';
let videoV3 = '';
let posterV1 = '';
let shaV1 = '';
let shaV2 = '';
let shaV3 = '';
let posterV1Bytes: Buffer;

// --- Tiny Test-Only Helpers ---

function assertOk<T extends { ok: boolean }>(
  res: T,
  msg?: string
): asserts res is Extract<T, { ok: true }> {
  assert.equal(res.ok, true, msg);
}

function assertErr<T extends { ok: boolean }>(
  res: T,
  msg?: string
): asserts res is Extract<T, { ok: false }> {
  assert.equal(res.ok, false, msg);
}

function testClipLock(): <T>(
  docRoot: string,
  clipNumber: number,
  fn: () => Promise<T>
) => Promise<T> {
  const queues = new Map<string, Promise<unknown>>();
  return async <T>(docRoot: string, clipNumber: number, fn: () => Promise<T>): Promise<T> => {
    const key = `${path.resolve(docRoot)}::${clipNumber}`;
    const prev = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = prev.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    queues.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(key) === next) {
        queues.delete(key);
      }
    }
  };
}

function testMatchVideo(entry: string): number {
  const re =
    /^(?:(?:clip|broll|b[\-_]?roll|video|scene|escena)[_\-\s.]*)?0*(\d+)[_\-\s.(].*\.(mp4|webm|mov)$/i;
  const m = String(entry || '').match(re);
  return m ? Number.parseInt(m[1], 10) : 0;
}

function testMatchFrame(entry: string): { clipNumber: number; tier: number } {
  if (/(?:_broll_source\.|\.meta\.json$)/i.test(entry)) {
    return { clipNumber: 0, tier: 0 };
  }
  const t2 =
    entry.match(/^0*(\d+)_Imagen_Inicial_.*\.(png|jpg|jpeg|webp)$/i) ||
    entry.match(/^(?:inicial|initial)[_\-\s.]*0*(\d+)[_\-\s.(].*\.(png|jpg|jpeg|webp)$/i);
  if (t2) {
    return { clipNumber: Number.parseInt(t2[1], 10), tier: 2 };
  }
  if (/^(?:Ref_|miniatura|thumbnail)/i.test(entry)) {
    return { clipNumber: 0, tier: 0 };
  }
  const t1 = entry.match(
    /^(?:(?:broll|b[\-_]?roll|image|imagen|clip)[_\-\s.]*)?0*(\d+)[_\-\s.(].*\.(png|jpg|jpeg|webp)$/i
  );
  return t1 ? { clipNumber: Number.parseInt(t1[1], 10), tier: 1 } : { clipNumber: 0, tier: 0 };
}

function testIsDataless(entry: string, st: fs.Stats): boolean {
  if (!entry || entry.endsWith('.icloud')) {
    return true;
  }
  return Boolean(st?.isFile()) && st.size > 0 && typeof (st as any).blocks === 'number' && (st as any).blocks === 0;
}

function testCleanupCaches(clipsDir: string, clipNumber: number): void {
  if (!clipsDir || !clipNumber || clipNumber <= 0) {
    return;
  }
  const p1 = `${String(clipNumber).padStart(2, '0')}_`;
  const p2 = `${clipNumber}_`;
  const cacheDirs = [
    '.optical_flow_cache',
    '.foley_only_cache',
    '.vocals_clean_cache',
    '.music_clean_cache',
  ];
  for (const sub of cacheDirs) {
    const dir = path.join(clipsDir, sub);
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(p1) || f.startsWith(p2)) {
          fs.unlinkSync(path.join(dir, f));
        }
      }
    } catch {}
  }
}

function makeTestMp4(outPath: string, sourceExpr: string): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync(
    FFMPEG_BIN,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      sourceExpr,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=44100:cl=mono',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { stdio: 'pipe' }
  );
}

before(async () => {
  const fx = path.join(tmpBase, 'fixtures');
  fs.mkdirSync(fx, { recursive: true });
  videoV1 = path.join(fx, 'v1.mp4');
  videoV2 = path.join(fx, 'v2.mp4');
  videoV3 = path.join(fx, 'v3.mp4');
  posterV1 = path.join(fx, 'v1.jpg');

  makeTestMp4(videoV1, 'testsrc2=size=320x180:duration=1:rate=24');
  makeTestMp4(videoV2, 'smptebars=size=320x180:duration=1:rate=24');
  makeTestMp4(videoV3, 'rgbtestsrc=size=320x180:duration=1:rate=24');
  execFileSync(
    FFMPEG_BIN,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoV1, '-frames:v', '1', '-q:v', '2', posterV1],
    { stdio: 'pipe' }
  );

  [shaV1, shaV2, shaV3] = await Promise.all([
    sha256File(videoV1),
    sha256File(videoV2),
    sha256File(videoV3),
  ]);
  posterV1Bytes = fs.readFileSync(posterV1);
  assert.notEqual(shaV1, shaV2);
  assert.notEqual(shaV2, shaV3);
  assert.ok(posterV1Bytes.length > 500);
});

function createHarness(
  label: string,
  opts: { cloneDocOnResolve?: boolean; seedClip2Files?: boolean } = {}
) {
  const root = fs.mkdtempSync(path.join(tmpBase, `case-${label}-`));
  const storeDir = path.join(root, 'store');
  const allowedDir = path.join(root, 'allowed');
  const outsideDir = path.join(root, 'outside');
  const docId = `doc-test-${label}`;
  const docRoot = path.join(root, '0YouTube', 'Video_Test');
  const clipsDir = path.join(docRoot, '05_Clips_Video');
  const seoDir = path.join(docRoot, '01_Guion_y_SEO');
  const promptsTxtPath = path.join(seoDir, 'Prompts_Clips_Flow.txt');

  for (const d of [storeDir, allowedDir, outsideDir, clipsDir, seoDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const activeVideoName = '01_Escena_Original_4K.mp4';
  const activeFrameName = '01_Imagen_Inicial_Escena_Original.jpg';
  fs.copyFileSync(videoV1, path.join(clipsDir, activeVideoName));
  fs.copyFileSync(posterV1, path.join(clipsDir, activeFrameName));
  if (opts.seedClip2Files) {
    fs.copyFileSync(videoV1, path.join(clipsDir, '02_Escena_Dos_4K.mp4'));
    fs.copyFileSync(posterV1, path.join(clipsDir, '02_Imagen_Inicial_Escena_Dos.jpg'));
  }

  const initialRawClipsText = [
    '=== HEADER ===',
    'Image 01 (00:00 - 00:08): imagen original del clip 1',
    'Clip 01 (00:00 - 00:08): prompt original del clip 1',
    'Image 02 (00:08 - 00:16): imagen del clip 2 intacta',
    'Clip 02 (00:08 - 00:16): prompt del clip 2 intacto',
    '',
  ].join('\n');
  fs.writeFileSync(promptsTxtPath, initialRawClipsText, 'utf8');

  const frameUrl1 =
    `/api/flow/serve-folder-file?filePath=${encodeURIComponent(path.join(clipsDir, activeFrameName))}&v=1`;
  const origVideoFrames = [frameUrl1, `${frameUrl1}&f=2`, `${frameUrl1}&f=3`];

  const doc: any = {
    id: docId,
    title: 'Documental Prueba',
    rawClipsText: initialRawClipsText,
    clips: [
      {
        id: 'clip-1-orig',
        clipNumber: 1,
        imagePrompt: 'Image 01 (00:00 - 00:08): imagen original del clip 1',
        videoPrompt: 'Clip 01 (00:00 - 00:08): prompt original del clip 1',
        visualExplanation: 'Explicación original',
        narrationSegment: 'Narración original',
        videoSavedFileName: activeVideoName,
        videoSavedAt: 1700000000000,
        videoReady: true,
        imageReady: true,
        imagePreviewUrl: frameUrl1,
        videoFrames: [...origVideoFrames],
        auditStatus: 'mismatch',
        auditReason: 'Error original',
        videoAuditStatus: 'rejected',
        videoAuditReason: 'Objeto desaparece',
        videoAuditIssues: ['objeto'],
        recreated: false,
        videoAttempts: 1,
        reviewedForEditor: false,
        reviewedUpdatedAt: 1700000000000,
        discardedVideoFileName: '01_old.mp4',
        videoDiscardedAt: 1700000000500,
      },
      {
        id: 'clip-2-orig',
        clipNumber: 2,
        imagePrompt: 'Image 02 (00:08 - 00:16): imagen del clip 2 intacta',
        videoPrompt: 'Clip 02 (00:08 - 00:16): prompt del clip 2 intacto',
        videoSavedFileName: '02_Escena_Dos_4K.mp4',
        videoReady: true,
        imageReady: true,
      },
    ],
  };

  const lock = testClipLock();
  const cacheInvalidations: string[] = [];

  const makeManager = (overrides: Partial<ClipRemakeDeps> = {}) =>
    createClipRemakeManager({
      storeDir,
      allowedSourceRoots: [allowedDir, docRoot],
      ffmpegPath: () => FFMPEG_BIN,
      withClipLock: lock,
      matchVideoClipNumber: testMatchVideo,
      matchFrameClipNumber: testMatchFrame,
      isDatalessStub: testIsDataless,
      cleanupDerivedCaches: testCleanupCaches,
      invalidateDirCache: (dir) => cacheInvalidations.push(dir),
      resolveDocContext: async (args) => {
        if (args.docId && args.docId !== docId) {
          return { ok: false, status: 404, error: 'Documental no encontrado.' };
        }
        if (!args.docId && args.docTitle && args.docTitle !== doc.title) {
          return { ok: false, status: 404, error: 'Documental no encontrado.' };
        }
        return {
          ok: true,
          docId,
          docRoot,
          clipsDir,
          doc: opts.cloneDocOnResolve ? structuredClone(doc) : doc,
        };
      },
      applyDocClipUpdate: async ({ clipNumber, clipPatch, rawClipsText }) => {
        const idx = doc.clips.findIndex((c: any) => Number(c.clipNumber) === clipNumber);
        if (idx === -1) {
          return { ok: false, error: 'Clip no encontrado en doc.' };
        }
        const next = { ...doc.clips[idx] };
        for (const [k, v] of Object.entries(clipPatch)) {
          if (v === undefined) {
            delete next[k];
          } else {
            next[k] = v;
          }
        }
        doc.clips[idx] = next;
        if (typeof rawClipsText === 'string') {
          doc.rawClipsText = rawClipsText;
        }
        return { ok: true, updatedClip: next };
      },
      ...overrides,
    });

  return {
    root,
    storeDir,
    allowedDir,
    outsideDir,
    docRoot,
    clipsDir,
    promptsTxtPath,
    docId,
    doc,
    activeVideoName,
    activeFrameName,
    origVideoFrames,
    cacheInvalidations,
    makeManager,
  };
}

describe('normalize helpers', () => {
  test('normalizeClipRemakeOrigin & review normalizer handle aliases cleanly', () => {
    const cases = [
      ['vids', 'vids'],
      ['Google Flow', 'flow'],
      ['GEMINI WEB', 'gemini'],
      ['Blender', 'lab'],
      ['archivo', 'archivo'],
      ['archive', 'archivo'],
      ['ARCHIVAL', 'archivo'],
      ['upload', 'manual'],
      ['file', 'manual'],
      ['local', 'manual'],
      ['desconocido', 'manual'],
    ] as const;
    for (const [inp, exp] of cases) {
      assert.equal(normalizeClipRemakeOrigin(inp), exp);
    }

    assert.deepEqual(
      normalizeClipRemakeReviewResult({
        status: '✅',
        summary: '  Todo en orden ',
        visualOk: true,
        audioOk: false,
        soundScore: 0.92,
        checkedBy: 'Gemini Web',
        checkedAt: 1735000000000,
        issues: ['  leve eco ', ''],
      }),
      {
        status: 'approved',
        summary: 'Todo en orden',
        visualOk: true,
        audioOk: false,
        soundScore: 0.92,
        checkedBy: 'Gemini Web',
        checkedAt: 1735000000000,
        issues: ['leve eco'],
      }
    );
    assert.deepEqual(normalizeClipRemakeReviewResult(undefined), { status: 'unreviewed' });
  });
});

describe('Happy path: stage → list → approve → autoApprove → rollback & discard/archive', () => {
  test('full multi-version lifecycle preserves SHA-256, posters, prompts, state, caches & backups', async () => {
    const h = createHarness('happy');
    const srcV2 = path.join(h.allowedDir, 'clip01_v2_vids.mp4');
    const srcV3 = path.join(h.allowedDir, 'clip01_v3_flow.mp4');
    fs.copyFileSync(videoV2, srcV2);
    fs.copyFileSync(videoV3, srcV3);

    const optDir = path.join(h.clipsDir, '.optical_flow_cache');
    const foleyDir = path.join(h.clipsDir, '.foley_only_cache');
    fs.mkdirSync(optDir, { recursive: true });
    fs.mkdirSync(foleyDir, { recursive: true });
    fs.writeFileSync(path.join(optDir, '01_Escena_Original_of4.mp4'), 's1');
    fs.writeFileSync(path.join(optDir, '02_Other_of4.mp4'), 'k2');
    fs.writeFileSync(path.join(foleyDir, '01_Escena_Original_foley_v3.mp4'), 'sf1');

    const mgr = h.makeManager();
    const sRes = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcV2,
      installedBy: 'Video 36',
      origin: 'vids',
      reviewResult: { status: 'approved', visualOk: true, audioOk: true, summary: 'Sin fallos' },
      note: 'Rehecho en Vids',
      textPatch: { videoPrompt: 'Clip 01: nuevo prompt', imagePrompt: 'Image 01: nueva imagen' },
    });
    assertOk(sRes);
    assert.equal(sRes.autoApproved, false);
    assert.equal(sRes.candidate.sha256, shaV2);
    assert.equal(sRes.candidate.origin, 'vids');
    assert.equal(sRes.candidate.clipId, 'clip-1-orig');
    assert.equal(sRes.candidate.mediaInfo.width, 320);
    assert.equal(sRes.candidate.mediaInfo.hasAudio, true);
    assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1);

    const listRes = await mgr.listSlots({ docId: h.docId });
    assertOk(listRes);
    assert.equal(listRes.slots.length, 1);
    assert.equal(listRes.byClip[1].candidate?.candidateId, sRes.candidate.candidateId);

    const appRes = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: sRes.candidate.candidateId,
      approvedBy: 'Raydel',
    });
    assertOk(appRes);
    assert.equal(appRes.sha256, shaV2);
    assert.equal(await sha256File(path.join(h.clipsDir, appRes.fileName)), shaV2);
    assert.ok(fs.statSync(path.join(h.clipsDir, appRes.frameFileName)).size > 500);
    assert.equal(h.doc.clips[0].videoPrompt, 'Clip 01: nuevo prompt');
    assert.equal(h.doc.clips[0].recreated, true);
    assert.equal(h.doc.clips[0].discardedVideoFileName, undefined);
    assert.match(h.doc.rawClipsText, /Image 01: nueva imagen/);
    assert.match(h.doc.rawClipsText, /Clip 02 \(00:08 - 00:16\): prompt del clip 2 intacto/);
    assert.match(fs.readFileSync(h.promptsTxtPath, 'utf8'), /Clip 01: nuevo prompt/);
    assert.equal(fs.existsSync(path.join(optDir, '01_Escena_Original_of4.mp4')), false);
    assert.equal(fs.existsSync(path.join(foleyDir, '01_Escena_Original_foley_v3.mp4')), false);
    assert.equal(fs.existsSync(path.join(optDir, '02_Other_of4.mp4')), true);
    assert.ok(h.cacheInvalidations.includes(h.clipsDir));

    const stV2 = readClipRemakeState(h.storeDir, h.docId, 1);
    assert.equal(stV2?.origin, 'vids');
    assert.equal(stV2?.installedBy, 'Video 36');
    assert.equal(stV2?.videoSha256, shaV2);
    assert.equal(readDocRemakeOrigins(h.storeDir, h.docId)[1]?.origin, 'vids');
    const bkpV1 = appRes.slot.backups[0];
    assert.equal(bkpV1.videoSha256, shaV1);
    assert.equal(bkpV1.hasPoster, true);
    assert.equal(bkpV1.clipId, 'clip-1-orig');

    const dirRes = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcV3,
      installedBy: 'Agente Flow',
      origin: 'flow',
      reviewResult: { status: 'approved', visualOk: true, audioOk: true },
      textPatch: { videoPrompt: 'Clip 01: v3 flow' },
      autoApprove: true,
    });
    assertOk(dirRes);
    assert.equal(dirRes.autoApproved, true);
    if (!dirRes.autoApproved) throw new Error('expected autoApproved');
    assert.equal(await sha256File(path.join(h.clipsDir, dirRes.applied.fileName)), shaV3);
    assert.equal(dirRes.slot.backups.length, 2);
    assert.equal(dirRes.slot.backups[0].videoSha256, shaV2);
    assert.equal(dirRes.slot.backups[1].backupId, bkpV1.backupId);

    const rbV1 = await mgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: bkpV1.backupId,
      rolledBackBy: 'Raydel',
    });
    assertOk(rbV1);
    assert.equal(rbV1.sha256, shaV1);
    assert.equal(await sha256File(path.join(h.clipsDir, rbV1.fileName)), shaV1);
    assert.deepEqual(fs.readFileSync(path.join(h.clipsDir, rbV1.frameFileName)), posterV1Bytes);
    assert.equal(h.doc.clips[0].videoPrompt, 'Clip 01 (00:00 - 00:08): prompt original del clip 1');
    assert.deepEqual(h.doc.clips[0].videoFrames, h.origVideoFrames);
    assert.equal(h.doc.clips[0].recreated, false);
    assert.equal(rbV1.slot.backups.length, 3);
    assert.equal(rbV1.slot.backups[0].reason, 'replaced_by_rollback');

    const rbToV3 = await mgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: rbV1.savedCurrentAsBackupId,
    });
    assertOk(rbToV3);
    assert.equal(rbToV3.restoredBackupId, rbV1.savedCurrentAsBackupId);
    assert.equal(await sha256File(path.join(h.clipsDir, rbToV3.fileName)), shaV3);
    assert.equal(rbToV3.slot.backups.length, 4);
  });

  test('discardCandidate & superseding archive previous candidate without deleting bytes', async () => {
    const h = createHarness('archive');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    const srcV3 = path.join(h.allowedDir, 'v3.mp4');
    fs.copyFileSync(videoV2, srcV2);
    fs.copyFileSync(videoV3, srcV3);

    const mgr = h.makeManager();
    const s1 = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(s1);
    const s2 = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV3 });
    assertOk(s2);

    const archV2 = path.join(
      h.storeDir,
      'clip-remakes',
      h.docId,
      'clip-01',
      'archived',
      s1.candidate.candidateId,
      'candidate.mp4'
    );
    assert.equal(await sha256File(archV2), shaV2);

    const disc = await mgr.discardCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: s2.candidate.candidateId,
      reason: 'Prefiero el anterior',
    });
    assertOk(disc);
    assert.equal(disc.slot.candidate, null);
    assert.equal(await sha256File(path.join(disc.archivedDir, 'candidate.mp4')), shaV3);
  });
});

describe('Skeptic #1-#5: SIGKILL crash recovery, truthful rollback, clipId, required IDs & canonical docLock', () => {
  test('Skeptic #1: REAL SIGKILL mid-swap crash is automatically recovered on fresh manager startup', async () => {
    const h = createHarness('sigkill-crash');
    const srcV2 = path.join(h.allowedDir, 'v2_crash.mp4');
    fs.copyFileSync(videoV2, srcV2);

    const mgr = h.makeManager();
    const staged = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcV2,
      installedBy: 'Agente Vids',
      origin: 'vids',
      textPatch: { videoPrompt: 'Clip 01: despues de recuperar' },
    });
    assertOk(staged);
    const candidateId = staged.candidate.candidateId;

    const moduleUrl = pathToFileURL(
      path.resolve(process.cwd(), 'server/clipRemakeStaging.ts')
    ).href;
    const runnerPath = path.join(h.root, 'sigkill_runner.ts');
    const runnerSrc = [
      `import { createClipRemakeManager } from ${JSON.stringify(moduleUrl)};`,
      `const doc = ${JSON.stringify(h.doc)};`,
      `const mgr = createClipRemakeManager({`,
      `  storeDir: ${JSON.stringify(h.storeDir)},`,
      `  allowedSourceRoots: [${JSON.stringify(h.allowedDir)}, ${JSON.stringify(h.docRoot)}],`,
      `  ffmpegPath: () => ${JSON.stringify(FFMPEG_BIN)},`,
      `  withClipLock: async (_r, _n, fn) => fn(),`,
      `  matchVideoClipNumber: (e) => {`,
      `    const re = /^(?:(?:clip|broll|video|scene)[_\\-\\s.]*)?0*(\\d+)[_\\-\\s.(].*\\.(mp4|webm|mov)$/i;`,
      `    const m = String(e || '').match(re);`,
      `    return m ? Number.parseInt(m[1], 10) : 0;`,
      `  },`,
      `  matchFrameClipNumber: (e) => {`,
      `    const m = String(e || '').match(/^0*(\\d+)_Imagen_Inicial_.*\\.(png|jpg|jpeg|webp)$/i);`,
      `    return m ? { clipNumber: Number.parseInt(m[1], 10), tier: 2 } : { clipNumber: 0, tier: 0 };`,
      `  },`,
      `  resolveDocContext: async () => ({`,
      `    ok: true,`,
      `    docId: ${JSON.stringify(h.docId)},`,
      `    docRoot: ${JSON.stringify(h.docRoot)},`,
      `    clipsDir: ${JSON.stringify(h.clipsDir)},`,
      `    doc,`,
      `  }),`,
      `  applyDocClipUpdate: async () => ({ ok: true, updatedClip: doc.clips[0] }),`,
      `  beforeCommitRename: async () => {`,
      `    process.stdout.write('CRASH_READY\\n');`,
      `    await new Promise(() => {});`,
      `  },`,
      `});`,
      `mgr.approveCandidate({`,
      `  docId: ${JSON.stringify(h.docId)},`,
      `  clipNumber: 1,`,
      `  candidateId: ${JSON.stringify(candidateId)},`,
      `}).catch((err) => {`,
      `  console.error(err);`,
      `  process.exit(2);`,
      `});`,
      '',
    ].join('\n');
    fs.writeFileSync(runnerPath, runnerSrc, 'utf8');

    const tsxLoaderUrl = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/tsx/dist/loader.mjs')
    ).href;
    const child = spawn(process.execPath, ['--import', tsxLoaderUrl, runnerPath], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let killed = false;

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          if (!killed) {
            child.kill('SIGKILL');
          }
          reject(new Error(`SIGKILL child timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`));
        }, 15_000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          if (!killed && stdoutBuf.includes('CRASH_READY')) {
            killed = true;
            child.kill('SIGKILL');
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      }
    );

    assert.equal(exitResult.signal, 'SIGKILL', `stderr: ${stderrBuf}`);

    const activeVideoPath = path.join(h.clipsDir, h.activeVideoName);
    const activeFramePath = path.join(h.clipsDir, h.activeFrameName);
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const txPath = path.join(slotDir, 'tx-pending.json');

    // Immediately after SIGKILL: old active files were moved aside, new .part not yet renamed!
    assert.equal(fs.existsSync(activeVideoPath), false);
    assert.equal(fs.existsSync(activeFramePath), false);
    assert.equal(fs.existsSync(txPath), true);

    // Simulate server restart: instantiating a brand-new manager recovers automatically!
    const mgrAfterRestart = h.makeManager();

    assert.equal(fs.existsSync(activeVideoPath), true);
    assert.equal(await sha256File(activeVideoPath), shaV1);
    assert.equal(fs.existsSync(activeFramePath), true);
    assert.deepEqual(fs.readFileSync(activeFramePath), posterV1Bytes);
    assert.deepEqual(
      fs.readdirSync(h.clipsDir).sort(),
      [h.activeVideoName, h.activeFrameName].sort()
    );
    assert.equal(fs.existsSync(txPath), false);

    // Backup copy was preserved (never deleted) in archived/recovered_*!
    const archivedEntries = fs.readdirSync(path.join(slotDir, 'archived'));
    const recoveredDirName = archivedEntries.find((e) => e.startsWith('recovered_'));
    assert.ok(recoveredDirName, 'Expected backup to be preserved in archived/recovered_*');
    const preservedVideo = path.join(slotDir, 'archived', recoveredDirName, 'previous.mp4');
    assert.equal(await sha256File(preservedVideo), shaV1);

    // Staging is still intact so a subsequent approveCandidate succeeds cleanly!
    const appAfter = await mgrAfterRestart.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId,
      approvedBy: 'Raydel',
    });
    assertOk(appAfter);
    assert.equal(await sha256File(path.join(h.clipsDir, appAfter.fileName)), shaV2);
  });

  test(
    'Skeptic #2: unrecoverable restore keeps backup & tx-pending.json and returns rolledBack: false',
    async () => {
    const h = createHarness('double-fail');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);

    const mgr = h.makeManager({
      beforeCommitRename: ({ movedPrev }) => {
        for (const item of movedPrev) {
          if (fs.existsSync(item.tempPath)) {
            fs.unlinkSync(item.tempPath);
          }
        }
        fs.chmodSync(h.clipsDir, 0o555);
        throw new Error('Fallo con carpeta solo lectura');
      },
    });

    const staged = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(staged);

    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const txPath = path.join(slotDir, 'tx-pending.json');
    let res: Awaited<ReturnType<typeof mgr.approveCandidate>>;

    try {
      res = await mgr.approveCandidate({
        docId: h.docId,
        clipNumber: 1,
        candidateId: staged.candidate.candidateId,
      });

      assertErr(res);
      assert.equal(res.status, 500);
      assert.equal(res.rolledBack, false);
      assert.ok(res.backupId, 'Expected backupId in unrecoverable error result');
      assert.match(res.error, /tampoco se pudo restaurar/i);
      assert.match(res.error, /copia de respaldo/i);
      assert.equal(fs.existsSync(txPath), true);

      const backupVideo = path.join(slotDir, 'backups', res.backupId, 'previous.mp4');
      assert.equal(fs.existsSync(backupVideo), true);
      assert.equal(await sha256File(backupVideo), shaV1);
    } finally {
      fs.chmodSync(h.clipsDir, 0o755);
    }

    // Bonus: once permissions are restored, a fresh manager recovers automatically!
    h.makeManager();
    assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1);
    assert.deepEqual(fs.readFileSync(path.join(h.clipsDir, h.activeFrameName)), posterV1Bytes);
    assert.equal(fs.existsSync(txPath), false);
  });

  test('Skeptic #3: clipId mismatch aborts both approve and rollback with 409 and zero mutations', async () => {
    const h = createHarness('clip-id-guard');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const mgr = h.makeManager();

    const staged = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(staged);
    assert.equal(staged.candidate.clipId, 'clip-1-orig');

    // Simulate scene insertion renumbering clip 1 to a different clip id
    h.doc.clips[0].id = 'clip-1-inserted';
    const badApprove = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assertErr(badApprove);
    assert.equal(badApprove.status, 409);
    assert.equal(badApprove.rolledBack, false);
    assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1);

    // Restore original id and approve cleanly
    h.doc.clips[0].id = 'clip-1-orig';
    const goodApprove = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assertOk(goodApprove);
    assert.equal(await sha256File(path.join(h.clipsDir, goodApprove.fileName)), shaV2);

    // Now renumber clip 1 again and attempt rollback -> must abort with 409!
    h.doc.clips[0].id = 'clip-1-shifted';
    const badRollback = await mgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: goodApprove.backupId,
    });
    assertErr(badRollback);
    assert.equal(badRollback.status, 409);
    assert.equal(badRollback.rolledBack, false);
    assert.equal(await sha256File(path.join(h.clipsDir, goodApprove.fileName)), shaV2);
  });

  test(
    'Skeptic #4: omitting candidateId on approve or backupId on rollback returns 400',
    async () => {
    const h = createHarness('required-ids');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const mgr = h.makeManager();

    const staged = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(staged);

    const noCandApprove = await mgr.approveCandidate({ docId: h.docId, clipNumber: 1 });
    assertErr(noCandApprove);
    assert.equal(noCandApprove.status, 400);
    assert.equal(noCandApprove.rolledBack, false);
    assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1);

    const emptyCandApprove = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: '',
    });
    assertErr(emptyCandApprove);
    assert.equal(emptyCandApprove.status, 400);

    const approved = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assertOk(approved);
    assert.equal(await sha256File(path.join(h.clipsDir, approved.fileName)), shaV2);

    const noBkpRollback = await mgr.rollbackToPrevious({ docId: h.docId, clipNumber: 1 });
    assertErr(noBkpRollback);
    assert.equal(noBkpRollback.status, 400);
    assert.equal(noBkpRollback.rolledBack, false);
    assert.equal(await sha256File(path.join(h.clipsDir, approved.fileName)), shaV2);

    const emptyBkpRollback = await mgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: '',
    });
    assertErr(emptyBkpRollback);
    assert.equal(emptyBkpRollback.status, 400);
  });
});

describe('Transactional atomicity, post-commit isolation, per-clip rollback & concurrency', () => {
  test('failure in backup creation or Phase 0 poster extraction aborts with zero mutations', async () => {
    const h1 = createHarness('fail-bkp');
    const src1 = path.join(h1.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, src1);
    const mgr1 = h1.makeManager({
      beforeBackupCommit: () => {
        throw new Error('Disco lleno');
      },
    });
    const s1 = await mgr1.stageCandidate({
      docId: h1.docId,
      clipNumber: 1,
      filePath: src1,
      textPatch: { videoPrompt: 'NO' },
    });
    assertOk(s1);
    const r1 = await mgr1.approveCandidate({
      docId: h1.docId,
      clipNumber: 1,
      candidateId: s1.candidate.candidateId,
    });
    assertErr(r1);
    assert.equal(r1.rolledBack, false);
    assert.equal(await sha256File(path.join(h1.clipsDir, h1.activeVideoName)), shaV1);
    const bkpDir1 = path.join(h1.storeDir, 'clip-remakes', h1.docId, 'clip-01', 'backups');
    assert.deepEqual(fs.readdirSync(bkpDir1), []);

    const h2 = createHarness('fail-poster');
    const src2 = path.join(h2.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, src2);
    const s2 = await h2.makeManager().stageCandidate({
      docId: h2.docId,
      clipNumber: 1,
      filePath: src2,
    });
    assertOk(s2);
    const posterPath = path.join(
      h2.storeDir,
      'clip-remakes',
      h2.docId,
      'clip-01',
      'staging',
      'candidate_poster.jpg'
    );
    fs.unlinkSync(posterPath);
    const mgr2 = h2.makeManager({
      extractPoster: async () => ({ ok: false, error: 'Fallo poster' }),
    });
    const r2 = await mgr2.approveCandidate({
      docId: h2.docId,
      clipNumber: 1,
      candidateId: s2.candidate.candidateId,
    });
    assertErr(r2);
    assert.equal(r2.rolledBack, false);
    assert.equal(await sha256File(path.join(h2.clipsDir, h2.activeVideoName)), shaV1);
  });

  test(
    'failures in beforeCommitRename, afterCommitRename, SHA verify & applyDocClipUpdate roll back',
    async () => {
    const cases: Array<[string, Partial<ClipRemakeDeps>]> = [
      [
        'beforeRename',
        {
          beforeCommitRename: () => {
            throw new Error('beforeCommitRename');
          },
        },
      ],
      [
        'afterRename',
        {
          afterCommitRename: () => {
            throw new Error('afterCommitRename');
          },
        },
      ],
      ['shaMismatch', { verifyFinalVideoSha: async () => false }],
      ['docFalse', { applyDocClipUpdate: async () => ({ ok: false, error: 'Conflicto' }) }],
      [
        'docThrow',
        {
          applyDocClipUpdate: async () => {
            throw new Error('Excepción doc-store');
          },
        },
      ],
    ];

    for (const [label, overrides] of cases) {
      const h = createHarness(`fail-${label}`);
      const origTxt = fs.readFileSync(h.promptsTxtPath, 'utf8');
      const src = path.join(h.allowedDir, 'v2.mp4');
      fs.copyFileSync(videoV2, src);

      const mgr = h.makeManager(overrides);
      const st = await mgr.stageCandidate({
        docId: h.docId,
        clipNumber: 1,
        filePath: src,
        textPatch: { imagePrompt: 'Image 01: revertir', videoPrompt: 'Clip 01: revertir' },
      });
      assertOk(st, label);

      const app = await mgr.approveCandidate({
        docId: h.docId,
        clipNumber: 1,
        candidateId: st.candidate.candidateId,
      });
      assertErr(app, label);
      assert.equal(app.rolledBack, true, label);
      assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1, label);
      assert.deepEqual(
        fs.readFileSync(path.join(h.clipsDir, h.activeFrameName)),
        posterV1Bytes,
        label
      );
      assert.deepEqual(
        fs.readdirSync(h.clipsDir).sort(),
        [h.activeVideoName, h.activeFrameName].sort(),
        label
      );
      assert.equal(fs.readFileSync(h.promptsTxtPath, 'utf8'), origTxt, label);
      assert.equal(
        h.doc.clips[0].videoPrompt,
        'Clip 01 (00:00 - 00:08): prompt original del clip 1',
        label
      );

      const listed = await mgr.listSlots({ docId: h.docId });
      assertOk(listed, label);
      assert.equal(listed.byClip[1].candidate?.candidateId, st.candidate.candidateId);
      assert.equal(listed.byClip[1].backups.length, 0);

      // Backup copy was preserved under archived/failed_* (never deleted)
      const archivedDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01', 'archived');
      const failedEntry = fs.readdirSync(archivedDir).find((e) => e.startsWith('failed_'));
      assert.ok(failedEntry, `${label}: expected backup preserved in archived/failed_*`);
    }
  });

  test(
    'rollback doc failure preserves v2; stale candidateId (409) & dataless stub (503) abort',
    async () => {
    const h = createHarness('fail-rb-stale');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const mgr = h.makeManager();

    const staged = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(staged);

    const staleRes = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: 'cand_stale_999',
    });
    assert.equal(staleRes.status, 409);

    const datalessMgr = h.makeManager({
      isDatalessStub: (e) => e === h.activeVideoName,
    });
    const datalessRes = await datalessMgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assert.equal(datalessRes.status, 503);

    const stubFile = path.join(h.clipsDir, '.01_Otro_4K.mp4.icloud');
    fs.writeFileSync(stubFile, 'stub');
    const stubRes = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assert.equal(stubRes.status, 503);
    fs.unlinkSync(stubFile);

    const app = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
      textPatch: { videoPrompt: 'Clip 01: v2 activo' },
    });
    assertOk(app);
    const v2Poster = fs.readFileSync(path.join(h.clipsDir, app.frameFileName));
    const v2Txt = fs.readFileSync(h.promptsTxtPath, 'utf8');

    const failRbMgr = h.makeManager({
      applyDocClipUpdate: async () => ({ ok: false, error: 'Fallo rollback' }),
    });
    const rbFail = await failRbMgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: app.backupId,
    });
    assertErr(rbFail);
    assert.equal(rbFail.rolledBack, true);
    assert.equal(await sha256File(path.join(h.clipsDir, app.fileName)), shaV2);
    assert.deepEqual(fs.readFileSync(path.join(h.clipsDir, app.frameFileName)), v2Poster);
    assert.equal(fs.readFileSync(h.promptsTxtPath, 'utf8'), v2Txt);

    const listed = await mgr.listSlots({ docId: h.docId });
    assertOk(listed);
    assert.equal(listed.byClip[1].backups.length, 1);
  });

  test('Regression Fallo #1: post-commit cleanup/state.json failure NEVER triggers disk rollback', async () => {
    const h = createHarness('post-commit');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);

    const mgr = h.makeManager({
      cleanupDerivedCaches: () => {
        throw new Error('cleanup err');
      },
      invalidateDirCache: () => {
        throw new Error('cache err');
      },
    });
    const staged = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcV2,
      textPatch: { videoPrompt: 'Clip 01: guardado' },
    });
    assertOk(staged);

    fs.mkdirSync(path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01', 'state.json'), {
      recursive: true,
    });
    const app = await mgr.approveCandidate({
      docId: h.docId,
      clipNumber: 1,
      candidateId: staged.candidate.candidateId,
    });
    assertOk(app);
    assert.equal(await sha256File(path.join(h.clipsDir, app.fileName)), shaV2);
    assert.equal(h.doc.clips[0].videoPrompt, 'Clip 01: guardado');
  });

  test('Regression Fallo #3: rollback patches ONLY clip 1 lines, preserving edits on clip 2', async () => {
    const h = createHarness('per-clip-rb');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const mgr = h.makeManager();

    const staged = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcV2,
      textPatch: { videoPrompt: 'Clip 01: temporal v2' },
      autoApprove: true,
    });
    assertOk(staged);
    if (!staged.autoApproved) throw new Error('expected autoApproved');

    h.doc.rawClipsText = h.doc.rawClipsText.replace(
      'prompt del clip 2 intacto',
      'PROMPT CLIP 2 EDITADO DESPUES'
    );
    h.doc.clips[1].videoPrompt = 'Clip 02 (00:08 - 00:16): PROMPT CLIP 2 EDITADO DESPUES';
    fs.writeFileSync(
      h.promptsTxtPath,
      fs
        .readFileSync(h.promptsTxtPath, 'utf8')
        .replace('prompt del clip 2 intacto', 'PROMPT CLIP 2 EDITADO DESPUES'),
      'utf8'
    );

    const rb = await mgr.rollbackToPrevious({
      docId: h.docId,
      clipNumber: 1,
      backupId: staged.applied.backupId,
    });
    assertOk(rb);
    assert.equal(h.doc.clips[0].videoPrompt, 'Clip 01 (00:00 - 00:08): prompt original del clip 1');
    assert.deepEqual(h.doc.clips[0].videoFrames, h.origVideoFrames);
    assert.match(h.doc.rawClipsText, /prompt original del clip 1/);
    assert.match(h.doc.rawClipsText, /PROMPT CLIP 2 EDITADO DESPUES/);

    const txt = fs.readFileSync(h.promptsTxtPath, 'utf8');
    assert.match(txt, /prompt original del clip 1/);
    assert.match(txt, /PROMPT CLIP 2 EDITADO DESPUES/);
  });

  test(
    'Regression Fallo #4 + Skeptic #5: canonical docLock serializes docId vs docTitle approves',
    async () => {
    const h = createHarness('concurrency', { cloneDocOnResolve: true, seedClip2Files: true });
    const srcA = path.join(h.allowedDir, 'c1.mp4');
    const srcB = path.join(h.allowedDir, 'c2.mp4');
    fs.copyFileSync(videoV2, srcA);
    fs.copyFileSync(videoV3, srcB);

    const mgr = h.makeManager({
      applyDocClipUpdate: async ({ clipNumber, clipPatch, rawClipsText }) => {
        await new Promise((r) => setTimeout(r, 25));
        const idx = h.doc.clips.findIndex((c: any) => Number(c.clipNumber) === clipNumber);
        const next = { ...h.doc.clips[idx] };
        for (const [k, v] of Object.entries(clipPatch)) {
          if (v === undefined) {
            delete next[k];
          } else {
            next[k] = v;
          }
        }
        h.doc.clips[idx] = next;
        if (typeof rawClipsText === 'string') {
          h.doc.rawClipsText = rawClipsText;
        }
        return { ok: true, updatedClip: next };
      },
    });

    const s1 = await mgr.stageCandidate({
      docId: h.docId,
      clipNumber: 1,
      filePath: srcA,
      textPatch: { videoPrompt: 'Clip 01: concurrent A' },
    });
    assertOk(s1);
    const s2 = await mgr.stageCandidate({
      docTitle: h.doc.title,
      clipNumber: 2,
      filePath: srcB,
      textPatch: { videoPrompt: 'Clip 02: concurrent B' },
    });
    assertOk(s2);

    // One caller identifies the doc by docId, the other by docTitle only -> same canonical docLock!
    const [r1, r2] = await Promise.all([
      mgr.approveCandidate({
        docId: h.docId,
        clipNumber: 1,
        candidateId: s1.candidate.candidateId,
      }),
      mgr.approveCandidate({
        docTitle: h.doc.title,
        clipNumber: 2,
        candidateId: s2.candidate.candidateId,
      }),
    ]);
    assertOk(r1);
    assertOk(r2);
    assert.match(h.doc.rawClipsText, /Clip 01: concurrent A/);
    assert.match(h.doc.rawClipsText, /Clip 02: concurrent B/);

    const txt = fs.readFileSync(h.promptsTxtPath, 'utf8');
    assert.match(txt, /Clip 01: concurrent A/);
    assert.match(txt, /Clip 02: concurrent B/);

    const sAgain = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcB });
    assertOk(sAgain);
    const [a1, a2] = await Promise.all([
      mgr.approveCandidate({
        docId: h.docId,
        clipNumber: 1,
        candidateId: sAgain.candidate.candidateId,
      }),
      mgr.approveCandidate({
        docTitle: h.doc.title,
        clipNumber: 1,
        candidateId: sAgain.candidate.candidateId,
      }),
    ]);
    assert.equal([a1.ok, a2.ok].filter(Boolean).length, 1);
    assert.equal([a1, a2].find((r) => !r.ok)?.status, 404);
  });
});

describe('Security & confinement (filePath, initialFramePath, resolveMediaFile)', () => {
  test('rejects outside roots, escaping symlinks, bad extensions, fake mp4s, dotfiles & traversal', async () => {
    const h = createHarness('security');
    const mgr = h.makeManager();

    const outVid = path.join(h.outsideDir, 'secret.mp4');
    fs.copyFileSync(videoV2, outVid);
    assert.equal((await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: outVid })).status, 403);

    const symEscape = path.join(h.allowedDir, 'escape.mp4');
    fs.symlinkSync(outVid, symEscape);
    assert.equal(
      (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: symEscape })).status,
      403
    );

    const dirSym = path.join(h.allowedDir, 'dir_escape');
    fs.symlinkSync(h.outsideDir, dirSym);
    assert.equal(
      (
        await mgr.stageCandidate({
          docId: h.docId,
          clipNumber: 1,
          filePath: path.join(dirSym, 'secret.mp4'),
        })
      ).status,
      403
    );

    for (const bad of ['notes.txt', 'config.json', 'script.js']) {
      const p = path.join(h.allowedDir, bad);
      fs.copyFileSync(videoV2, p);
      assert.equal(
        (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: p })).status,
        400,
        bad
      );
    }

    const fake = path.join(h.allowedDir, 'fake.mp4');
    fs.writeFileSync(fake, 'Texto plano.\n'.repeat(100));
    assert.equal((await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: fake })).status, 400);

    const dot = path.join(h.allowedDir, '.secret.mp4');
    fs.copyFileSync(videoV2, dot);
    assert.equal((await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: dot })).status, 400);
    assert.equal(
      (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: 'relative/v2.mp4' })).status,
      400
    );
    assert.equal(
      (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: `${h.allowedDir}/a\0.mp4` }))
        .status,
      400
    );

    const okVid = path.join(h.allowedDir, 'ok.mp4');
    const outImg = path.join(h.outsideDir, 'out.jpg');
    const badImg = path.join(h.allowedDir, 'f.txt');
    const okImg = path.join(h.allowedDir, 'p.jpg');
    fs.copyFileSync(videoV2, okVid);
    fs.copyFileSync(posterV1, outImg);
    fs.copyFileSync(posterV1, badImg);
    fs.copyFileSync(posterV1, okImg);

    assert.equal(
      (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: okVid, initialFramePath: outImg }))
        .status,
      403
    );
    assert.equal(
      (await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: okVid, initialFramePath: badImg }))
        .status,
      400
    );
    assertOk(
      await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: okVid, initialFramePath: okImg })
    );

    const rT1 = mgr.resolveMediaFile({
      docId: '../etc',
      clipNumber: 1,
      kind: 'staging',
      asset: 'video',
      id: 'cand_1',
    });
    assertErr(rT1);
    assert.equal(rT1.status, 403);

    const rT2 = mgr.resolveMediaFile({
      docId: h.docId,
      clipNumber: 1,
      kind: 'backup',
      asset: 'video',
      id: '../../secret',
    });
    assertErr(rT2);
    assert.equal(rT2.status, 403);

    const rBad = mgr.resolveMediaFile({
      docId: h.docId,
      clipNumber: 1,
      kind: 'staging',
      asset: 'video',
      id: 'bad id!',
    });
    assertErr(rBad);
    assert.equal(rBad.status, 400);
  });
});

describe('Real Prueba clip E2E copy & Archive credit enforcement (incl. Regression Fallo #5)', () => {
  test(
    'Real Prueba copy: stage → approve → verify SHA/poster/text → rollback restores original',
    async (t) => {
    const pruebaDir = path.join(
      os.homedir(),
      'Library',
      'Mobile Documents',
      'com~apple~CloudDocs',
      '0YouTube',
      'Huellas de la Humanidad',
      'Videos',
      'Prueba',
      '05_Clips_Video'
    );
    const cands = [
      {
        n: 1,
        pad: '01',
        vid: '01_Gemini_densely_inhabited_Medieval_Stone_4K.mp4',
        frm: '01_Imagen_Inicial_Gemini_densely_inhabited_Medieval_Stone.jpg',
      },
      {
        n: 2,
        pad: '02',
        vid: '02_B_Roll_STATIC_PAN_LEFT_Broll_4K.mp4',
        frm: '02_Imagen_Inicial_B_Roll_STATIC_PAN_LEFT.jpg',
      },
    ];
    const chosen = cands.find((c) => {
      try {
        const vs = fs.statSync(path.join(pruebaDir, c.vid));
        const fs2 = fs.statSync(path.join(pruebaDir, c.frm));
        return (
          vs.isFile() &&
          fs2.isFile() &&
          vs.size > 10_000 &&
          fs2.size > 500 &&
          (vs as any).blocks !== 0 &&
          (fs2 as any).blocks !== 0
        );
      } catch {
        return false;
      }
    });
    if (!chosen) {
      t.skip('Ningún clip de Prueba está descargado localmente en iCloud Drive.');
      return;
    }

    const ws = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'huellas-prueba-e2e-'));
    try {
      const srcV = path.join(pruebaDir, chosen.vid);
      const srcF = path.join(pruebaDir, chosen.frm);
      const origSha = await sha256File(srcV);
      const origPoster = fs.readFileSync(srcF);

      const storeDir = path.join(ws, 'store');
      const allowedDir = path.join(ws, 'in');
      const docRoot = path.join(ws, 'Prueba_Copy');
      const clipsDir = path.join(docRoot, '05_Clips_Video');
      const seoDir = path.join(docRoot, '01_Guion_y_SEO');
      for (const d of [storeDir, allowedDir, clipsDir, seoDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      fs.copyFileSync(srcV, path.join(clipsDir, chosen.vid));
      fs.copyFileSync(srcF, path.join(clipsDir, chosen.frm));
      const remakeSrc = path.join(allowedDir, `${chosen.pad}_Prueba_Remake_Vids.mp4`);
      fs.copyFileSync(videoV2, remakeSrc);

      const promptsPath = path.join(seoDir, 'Prompts_Clips_Flow.txt');
      const origPrompts =
        `Image ${chosen.pad} (00:00 - 00:08): Medieval stone village\n` +
        `Clip ${chosen.pad} (00:00 - 00:08): Slow aerial push\n`;
      fs.writeFileSync(promptsPath, origPrompts, 'utf8');

      const doc: any = {
        id: 'doc-prueba-copy',
        title: 'Prueba',
        rawClipsText: origPrompts,
        clips: [
          {
            id: `prueba-clip-${chosen.n}`,
            clipNumber: chosen.n,
            imagePrompt: `Image ${chosen.pad} (00:00 - 00:08): Medieval stone village`,
            videoPrompt: `Clip ${chosen.pad} (00:00 - 00:08): Slow aerial push`,
            videoSavedFileName: chosen.vid,
            videoReady: true,
            imageReady: true,
            recreated: false,
            videoAttempts: 1,
          },
        ],
      };

      const mgr = createClipRemakeManager({
        storeDir,
        allowedSourceRoots: [allowedDir, docRoot],
        ffmpegPath: () => FFMPEG_BIN,
        withClipLock: testClipLock(),
        matchVideoClipNumber: testMatchVideo,
        matchFrameClipNumber: testMatchFrame,
        isDatalessStub: testIsDataless,
        resolveDocContext: async () => ({ ok: true, docId: doc.id, docRoot, clipsDir, doc }),
        applyDocClipUpdate: async ({ clipNumber, clipPatch, rawClipsText }) => {
          const idx = doc.clips.findIndex((c: any) => c.clipNumber === clipNumber);
          const next = { ...doc.clips[idx] };
          for (const [k, v] of Object.entries(clipPatch)) {
            if (v === undefined) {
              delete next[k];
            } else {
              next[k] = v;
            }
          }
          doc.clips[idx] = next;
          if (typeof rawClipsText === 'string') {
            doc.rawClipsText = rawClipsText;
          }
          return { ok: true, updatedClip: next };
        },
      });

      const staged = await mgr.stageCandidate({
        docId: doc.id,
        clipNumber: chosen.n,
        filePath: remakeSrc,
        origin: 'vids',
        textPatch: { videoPrompt: `Clip ${chosen.pad} (00:00 - 00:08): Updated glide` },
      });
      assertOk(staged);

      const app = await mgr.approveCandidate({
        docId: doc.id,
        clipNumber: chosen.n,
        candidateId: staged.candidate.candidateId,
      });
      assertOk(app);
      assert.equal(app.fileName, chosen.vid);
      assert.equal(await sha256File(path.join(clipsDir, chosen.vid)), shaV2);
      assert.match(fs.readFileSync(promptsPath, 'utf8'), /Updated glide/);
      assert.equal(app.slot.backups[0].videoSha256, origSha);

      const rb = await mgr.rollbackToPrevious({
        docId: doc.id,
        clipNumber: chosen.n,
        backupId: app.backupId,
      });
      assertOk(rb);
      assert.equal(await sha256File(path.join(clipsDir, chosen.vid)), origSha);
      assert.deepEqual(fs.readFileSync(path.join(clipsDir, chosen.frm)), origPoster);
      assert.equal(fs.readFileSync(promptsPath, 'utf8'), origPrompts);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('archive credit enforcement (origin="archive", partial credit, HTML rejection, Stage 9, rollback)', async () => {
    assert.equal(containsHtmlTags('Autor normal (1720)'), false);
    assert.equal(containsHtmlTags('<a href="https://bnf.fr">BnF</a>'), true);
    assert.equal(validateCompleteArchiveCredit({ author: 'BnF', year: '1720' }).ok, false);

    const env = createHarness('archive-credit');
    const mgr = env.makeManager();
    const candA = path.join(env.allowedDir, 'arch_a.mp4');
    const candB = path.join(env.allowedDir, 'arch_b.mp4');
    const candFlow = path.join(env.allowedDir, 'flow_c.mp4');
    fs.copyFileSync(videoV2, candA);
    fs.copyFileSync(videoV3, candB);
    fs.copyFileSync(videoV2, candFlow);

    // Regression Fallo #5: English origin='archive' without credit -> 400; manual with partial -> 400
    assert.equal(
      (
        await mgr.stageCandidate({
          docId: env.docId,
          clipNumber: 1,
          filePath: candA,
          origin: 'archive',
          autoApprove: true,
        })
      ).status,
      400
    );
    assert.equal(
      (
        await mgr.stageCandidate({
          docId: env.docId,
          clipNumber: 1,
          filePath: candA,
          origin: 'manual',
          archiveCredit: { author: 'Solo' },
          autoApprove: true,
        })
      ).status,
      400
    );
    assert.equal(await sha256File(path.join(env.clipsDir, env.activeVideoName)), shaV1);
    assert.equal(env.doc.clips[0].brollOrigin, undefined);

    const stagedA = await mgr.stageCandidate({
      docId: env.docId,
      clipNumber: 1,
      filePath: candA,
      origin: 'archive',
      installedBy: 'Agente Archivo',
    });
    assertOk(stagedA);
    assert.equal(stagedA.candidate.origin, 'archivo');

    const badCredits = [
      undefined,
      {
        author: 'Desconocido',
        year: '1720',
        institution: 'BnF',
        sourceUrl: 'https://gallica.bnf.fr/ark:/12148/btv1b5302',
      },
      {
        author: '<b>Desconocido</b>',
        year: '1720',
        institution: 'BnF',
        license: 'Public domain',
        sourceUrl: 'https://gallica.bnf.fr/ark:/12148/btv1b5302',
      },
      {
        author: 'Desconocido',
        year: '1720',
        institution: '<a href="https://bnf.fr">BnF</a>',
        license: 'Public domain',
        sourceUrl: 'https://gallica.bnf.fr/ark:/12148/btv1b5302',
      },
      {
        author: 'Desconocido',
        year: '1720',
        institution: 'BnF',
        license: 'Public domain',
        sourceUrl: 'javascript:alert(1)',
      },
    ];
    for (const bad of badCredits) {
      const r = await mgr.approveCandidate({
        docId: env.docId,
        clipNumber: 1,
        candidateId: stagedA.candidate.candidateId,
        archiveCredit: bad,
      });
      assertErr(r);
      assert.equal(r.status, 400);
      assert.equal(await sha256File(path.join(env.clipsDir, env.activeVideoName)), shaV1);
    }

    const appA = await mgr.approveCandidate({
      docId: env.docId,
      clipNumber: 1,
      candidateId: stagedA.candidate.candidateId,
      archiveCredit: {
        author: 'Nicolas de Fer',
        year: '1720',
        institution: 'Bibliothèque nationale de France (Gallica)',
        license: 'Dominio público',
        sourceUrl: 'https://gallica.bnf.fr/ark:/12148/btv1b53027770k',
        title: 'Carte des Isles',
      },
    });
    assertOk(appA);
    assert.equal(env.doc.clips[0].brollOrigin, 'archive');
    assert.equal(env.doc.clips[0].archiveStatus, 'found');
    assert.equal(usedArchiveImages(env.doc.clips).length, 1);

    const creditsTxt = buildArchiveCreditsBlock(env.doc.clips, 'es');
    assert.ok(creditsTxt.includes('Nicolas de Fer'));
    assert.ok(creditsTxt.includes('1720'));
    assert.ok(creditsTxt.includes('https://gallica.bnf.fr/ark:/12148/btv1b53027770k'));

    const appB = await mgr.stageCandidate({
      docId: env.docId,
      clipNumber: 1,
      filePath: candB,
      origin: 'archivo',
      autoApprove: true,
      archiveCredit: {
        author: 'London Gazette',
        year: '1721',
        collection: 'The Gazette',
        license: 'OGL v3.0',
        url: 'https://www.thegazette.co.uk/London/issue/5920/page/1',
      },
    });
    assertOk(appB);
    if (!appB.autoApproved) throw new Error('expected autoApproved');
    assert.equal(env.doc.clips[0].archiveImage.institution, 'The Gazette');

    const rbToA = await mgr.rollbackToPrevious({
      docId: env.docId,
      clipNumber: 1,
      backupId: appB.applied.backupId,
    });
    assertOk(rbToA);
    assert.equal(env.doc.clips[0].archiveImage.author, 'Nicolas de Fer');

    const appFlow = await mgr.stageCandidate({
      docId: env.docId,
      clipNumber: 1,
      filePath: candFlow,
      origin: 'flow',
      autoApprove: true,
    });
    assertOk(appFlow);
    if (!appFlow.autoApproved) throw new Error('expected autoApproved');
    assert.equal(env.doc.clips[0].brollOrigin, undefined);
    assert.equal(env.doc.clips[0].archiveImage, undefined);

    const rbBackToA = await mgr.rollbackToPrevious({
      docId: env.docId,
      clipNumber: 1,
      backupId: appFlow.applied.backupId,
    });
    assertOk(rbBackToA);
    assert.equal(env.doc.clips[0].brollOrigin, 'archive');
    assert.equal(
      env.doc.clips[0].archiveImage.sourceUrl,
      'https://gallica.bnf.fr/ark:/12148/btv1b53027770k'
    );

    const rbToOrig = await mgr.rollbackToPrevious({
      docId: env.docId,
      clipNumber: 1,
      backupId: appA.backupId,
    });
    assertOk(rbToOrig);
    assert.equal(env.doc.clips[0].brollOrigin, undefined);
    assert.equal(env.doc.clips[0].archiveImage, undefined);
    assert.equal(await sha256File(path.join(env.clipsDir, env.activeVideoName)), shaV1);
  });
});

describe('Skeptic staging round 3: 7 WAL & safety regressions', () => {
  test('R3 #1: recovery refuses to delete or overwrite a foreign version installed during downtime', async () => {
    const h = createHarness('r3-foreign');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const bkpDir = path.join(slotDir, 'backups', 'bkp_1');
    fs.mkdirSync(bkpDir, { recursive: true });
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const bkpPath = path.join(bkpDir, 'previous.mp4');
    fs.copyFileSync(videoV1, bkpPath);
    fs.copyFileSync(videoV3, activePath); // foreign version installed during downtime!
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r3_1', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_1', backupDir: bkpDir, stage: 'moving',
        movedPrev: [{ originalPath: activePath, tempPath: path.join(h.clipsDir, '.prev_tmp'), backupCopyPath: bkpPath, expectedSha: shaV1 }],
        partPaths: [],
        placedFiles: [{ path: activePath, expectedSha: shaV2 }],
        textSnapshot: {},
      })
    );
    h.makeManager();
    assert.equal(await sha256File(activePath), shaV3);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), true);
  });

  test('R3 #2: Prompts_Clips_Flow.txt restore failure keeps tx-pending.json until retry succeeds', async () => {
    const h = createHarness('r3-prompts-fail');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const bkpDir = path.join(slotDir, 'backups', 'bkp_2');
    fs.mkdirSync(bkpDir, { recursive: true });
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const bkpPath = path.join(bkpDir, 'previous.mp4');
    fs.copyFileSync(videoV1, bkpPath);
    fs.copyFileSync(videoV2, activePath);
    const seoDir = path.dirname(h.promptsTxtPath);
    fs.writeFileSync(h.promptsTxtPath, 'Clip 01 (00:00 - 00:08): nuevo\n', 'utf8');
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r3_2', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_2', backupDir: bkpDir, stage: 'moving', promptsPatched: true,
        movedPrev: [{ originalPath: activePath, tempPath: path.join(h.clipsDir, '.prev_2'), backupCopyPath: bkpPath, expectedSha: shaV1 }],
        partPaths: [],
        placedFiles: [{ path: activePath, expectedSha: shaV2 }],
        clipRawLines: { video: 'Clip 01 (00:00 - 00:08): original' },
        textSnapshot: {},
      })
    );
    fs.chmodSync(seoDir, 0o555);
    try {
      h.makeManager();
      assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), true);
      assert.equal(fs.existsSync(bkpDir), true);
    } finally {
      fs.chmodSync(seoDir, 0o755);
    }
    h.makeManager();
    assert.equal(await sha256File(activePath), shaV1);
    assert.match(fs.readFileSync(h.promptsTxtPath, 'utf8'), /Clip 01 \(00:00 - 00:08\): original/);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), false);
  });

  test('R3 #3: proposedFileName belonging to another clip returns 400 and unbacked target returns 409', async () => {
    const h = createHarness('r3-wrong-clip');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const clip2Path = path.join(h.clipsDir, '02_Puerto.mp4');
    fs.copyFileSync(videoV3, clip2Path);
    const mgr = h.makeManager();

    const s1 = await mgr.stageCandidate({
      docId: h.docId, clipNumber: 1, filePath: srcV2, proposedFileName: '02_Puerto.mp4',
    });
    assertOk(s1);
    const rBad = await mgr.approveCandidate({ docId: h.docId, clipNumber: 1, candidateId: s1.candidate.candidateId });
    assertErr(rBad);
    assert.equal(rBad.status, 400);
    assert.equal(await sha256File(clip2Path), shaV3);

    // Different clip number (13_Puerto.mp4) when approving clip 1 -> 400
    const s2 = await mgr.stageCandidate({
      docId: h.docId, clipNumber: 1, filePath: srcV2, proposedFileName: '13_Puerto.mp4',
    });
    assertOk(s2);
    const rClip13 = await mgr.approveCandidate({
      docId: h.docId, clipNumber: 1, candidateId: s2.candidate.candidateId,
    });
    assertErr(rClip13);
    assert.equal(rClip13.status, 400);

    // Unbacked target already occupied on disk (e.g. frame file not matched/backed up) -> 409
    const s3 = await mgr.stageCandidate({
      docId: h.docId, clipNumber: 1, filePath: srcV2, proposedFileName: '01_Escena_Original_4K.mp4',
    });
    assertOk(s3);
    const mgrBlindFrame = h.makeManager({ matchFrameClipNumber: () => ({ clipNumber: 0, tier: 0 }) });
    const unbackedFramePath = path.join(h.clipsDir, '01_Imagen_Inicial_01_Escena_Original_4K.jpg');
    fs.writeFileSync(unbackedFramePath, posterV1Bytes);
    const rUnbacked = await mgrBlindFrame.approveCandidate({
      docId: h.docId, clipNumber: 1, candidateId: s3.candidate.candidateId,
    });
    assertErr(rUnbacked);
    assert.equal(rUnbacked.status, 409);
    assert.equal(await sha256File(path.join(h.clipsDir, h.activeVideoName)), shaV1);
  });

  test('R3 #4: listSlots during in-flight approve NEVER rolls back the active operation', async () => {
    const h = createHarness('r3-list-race');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    let releaseDoc!: () => void;
    let enteredDoc!: () => void;
    const docEntered = new Promise<void>((r) => { enteredDoc = r; });
    const docGate = new Promise<void>((r) => { releaseDoc = r; });
    const mgr = h.makeManager({
      applyDocClipUpdate: async ({ clipNumber, clipPatch, rawClipsText }) => {
        enteredDoc();
        await docGate;
        const idx = h.doc.clips.findIndex((c: any) => c.clipNumber === clipNumber);
        const next = { ...h.doc.clips[idx], ...clipPatch };
        h.doc.clips[idx] = next;
        if (typeof rawClipsText === 'string') h.doc.rawClipsText = rawClipsText;
        return { ok: true, updatedClip: next };
      },
    });
    const st = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(st);
    const approvePromise = mgr.approveCandidate({ docId: h.docId, clipNumber: 1, candidateId: st.candidate.candidateId });
    await docEntered;
    const listed = await mgr.listSlots({ docId: h.docId });
    assertOk(listed);
    releaseDoc();
    const appRes = await approvePromise;
    assertOk(appRes);
    assert.equal(await sha256File(path.join(h.clipsDir, appRes.fileName)), shaV2);
  });

  test('R3 #5: crash between doc update (remakeTxId) and doc_committed finishes forward without rollback', async () => {
    const h = createHarness('r3-txid-forward');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const bkpDir = path.join(slotDir, 'backups', 'bkp_5');
    fs.mkdirSync(bkpDir, { recursive: true });
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const bkpPath = path.join(bkpDir, 'previous.mp4');
    fs.copyFileSync(videoV1, bkpPath);
    fs.copyFileSync(videoV2, activePath);
    h.doc.clips[0].remakeTxId = 'tx_r3_5';
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r3_5', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_5', backupDir: bkpDir, stage: 'moving',
        movedPrev: [{ originalPath: activePath, tempPath: path.join(h.clipsDir, '.prev_5'), backupCopyPath: bkpPath, expectedSha: shaV1 }],
        partPaths: [],
        placedFiles: [{ path: activePath, expectedSha: shaV2 }],
        textSnapshot: {},
      })
    );
    h.makeManager({ peekDocClipTxId: () => 'tx_r3_5' });
    assert.equal(await sha256File(activePath), shaV2);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), false);
  });

  test('R3 #6: pre-registered placedFiles removes renamed new clip and restores old clip (no duplicates)', async () => {
    const h = createHarness('r3-no-dup');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const bkpDir = path.join(slotDir, 'backups', 'bkp_6');
    fs.mkdirSync(bkpDir, { recursive: true });
    const oldPath = path.join(h.clipsDir, h.activeVideoName);
    const newPath = path.join(h.clipsDir, '01_Renamed_New.mp4');
    const bkpPath = path.join(bkpDir, 'previous.mp4');
    fs.copyFileSync(videoV1, bkpPath);
    fs.unlinkSync(oldPath);
    fs.copyFileSync(videoV2, newPath);
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r3_6', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_6', backupDir: bkpDir, stage: 'moving',
        movedPrev: [{ originalPath: oldPath, tempPath: path.join(h.clipsDir, '.prev_6'), backupCopyPath: bkpPath, expectedSha: shaV1 }],
        partPaths: [],
        placedFiles: [{ path: newPath, expectedSha: shaV2 }],
        textSnapshot: {},
      })
    );
    h.makeManager();
    assert.equal(await sha256File(oldPath), shaV1);
    assert.equal(fs.existsSync(newPath), false);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), false);
  });

  test('R3 #7: missing frame in backup aborts rollback with 409 before touching active clip', async () => {
    const h = createHarness('r3-missing-frame');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const mgr = h.makeManager();
    const st = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(st);
    const app = await mgr.approveCandidate({ docId: h.docId, clipNumber: 1, candidateId: st.candidate.candidateId });
    assertOk(app);
    const activeVidPath = path.join(h.clipsDir, app.fileName);
    const activeFrmPath = path.join(h.clipsDir, app.frameFileName);
    const frmBytes = fs.readFileSync(activeFrmPath);

    // Delete frame_0 from the backup
    const bkpDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01', 'backups', app.backupId);
    const meta = JSON.parse(fs.readFileSync(path.join(bkpDir, 'meta.json'), 'utf8'));
    fs.unlinkSync(path.join(bkpDir, meta.frames[0].backupName));

    const rb = await mgr.rollbackToPrevious({ docId: h.docId, clipNumber: 1, backupId: app.backupId });
    assertErr(rb);
    assert.equal(rb.status, 409);
    assert.equal(rb.rolledBack, false);
    assert.equal(await sha256File(activeVidPath), shaV2);
    assert.deepEqual(fs.readFileSync(activeFrmPath), frmBytes);
  });

  test('R4 #1: original replaced mid-backup aborts with 409 and preserves the new version', async () => {
    const h = createHarness('r4-orig-changed');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const mgr = h.makeManager({
      beforeBackupCommit: () => { fs.copyFileSync(videoV3, activePath); },
    });
    const st = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(st);
    const app = await mgr.approveCandidate({ docId: h.docId, clipNumber: 1, candidateId: st.candidate.candidateId });
    assertErr(app);
    assert.equal(app.status, 409);
    assert.equal(await sha256File(activePath), shaV3);
  });

  test('R4 #2: crash after doc_committed repeats prompts, state.json, and staging archive before clearing tx', async () => {
    const h = createHarness('r4-postcommit');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const stagingDir = path.join(slotDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.copyFileSync(videoV2, path.join(stagingDir, 'candidate.mp4'));
    fs.writeFileSync(h.promptsTxtPath, 'Clip 01 (00:00 - 00:08): old\n', 'utf8');
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r4_2', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_r4', backupDir: path.join(slotDir, 'backups', 'bkp_r4'),
        stagingDir, stage: 'doc_committed', movedPrev: [], partPaths: [], placedFiles: [], textSnapshot: {},
        postCommit: {
          rawLinePatch: { videoLine: 'Clip 01 (00:00 - 00:08): committed_text' },
          appliedAt: 1799000000000,
          archiveStagingPrefix: 'approved_cand_r4',
          currentMeta: {
            appliedAt: 1799000000000, action: 'approve', installedBy: 'Tester', origin: 'flow',
            reviewResult: { status: 'approved' }, videoFileName: h.activeVideoName, videoSha256: shaV2,
          },
        },
      })
    );
    h.makeManager();
    assert.match(fs.readFileSync(h.promptsTxtPath, 'utf8'), /committed_text/);
    assert.equal(readClipRemakeState(h.storeDir, h.docId, 1)?.videoSha256, shaV2);
    assert.equal(fs.existsSync(stagingDir), false);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), false);
  });

  test('R4 #3: unavailable doc (peekDocClipTxId === undefined) keeps tx-pending.json and never rolls back', async () => {
    const h = createHarness('r4-doc-unavail');
    const slotDir = path.join(h.storeDir, 'clip-remakes', h.docId, 'clip-01');
    const bkpDir = path.join(slotDir, 'backups', 'bkp_r43');
    fs.mkdirSync(bkpDir, { recursive: true });
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const bkpPath = path.join(bkpDir, 'previous.mp4');
    fs.copyFileSync(videoV1, bkpPath);
    fs.copyFileSync(videoV2, activePath);
    fs.writeFileSync(
      path.join(slotDir, 'tx-pending.json'),
      JSON.stringify({
        txId: 'tx_r4_3', docId: h.docId, docRoot: h.docRoot, clipsDir: h.clipsDir, clipNumber: 1,
        action: 'approve', backupId: 'bkp_r43', backupDir: bkpDir, stage: 'moving',
        movedPrev: [{ originalPath: activePath, tempPath: path.join(h.clipsDir, '.prev_r43'), backupCopyPath: bkpPath, expectedSha: shaV1 }],
        partPaths: [], placedFiles: [{ path: activePath, expectedSha: shaV2 }], textSnapshot: {},
      })
    );
    h.makeManager({ peekDocClipTxId: () => undefined });
    assert.equal(await sha256File(activePath), shaV2);
    assert.equal(fs.existsSync(path.join(slotDir, 'tx-pending.json')), true);
  });

  test('R4 #4: clipId changing mid-swap aborts inside doc lock with 409 and rolls back video', async () => {
    const h = createHarness('r4-clipid-race');
    const srcV2 = path.join(h.allowedDir, 'v2.mp4');
    fs.copyFileSync(videoV2, srcV2);
    const activePath = path.join(h.clipsDir, h.activeVideoName);
    const mgr = h.makeManager({
      beforeBackupCommit: () => { h.doc.clips[0].id = 'clip-1-renumbered-mid-swap'; },
    });
    const st = await mgr.stageCandidate({ docId: h.docId, clipNumber: 1, filePath: srcV2 });
    assertOk(st);
    const app = await mgr.approveCandidate({ docId: h.docId, clipNumber: 1, candidateId: st.candidate.candidateId });
    assertErr(app);
    assert.equal(app.status, 409);
    assert.equal(app.rolledBack, true);
    assert.equal(await sha256File(activePath), shaV1);
  });
});
