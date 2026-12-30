import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FlowCdpDriver,
  doesFlowSettingsTriggerMatchMode,
  isSafeDirectModeOption,
  pickUniqueNewDirectGalleryItem,
  shouldOpenFlowSettingsPopup,
  verifyFlowCreditsBudgetSnapshot,
} from '../server/flowCdpDriver';
import { registerGeminiProductionRoutes } from '../server/geminiProduction';
import { createFlowLaneController } from '../server/flowLaneLock';

const FAKE_JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.alloc(24000, 0x11),
  Buffer.from([0xff, 0xd9]),
]);

function makeFakeMp4Buffer(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
    Buffer.from(tag.padEnd(64, '_')),
    Buffer.alloc(260000, tag.charCodeAt(0) & 0xff),
  ]);
}

test('pickUniqueNewDirectGalleryItem: ignores old cards, waits while pending, picks unique new card, stops on >=2 new cards or wrong/unknown kind', () => {
  const before = new Set(['https://flow.test/old-1.png', 'https://flow.test/old-2.mp4']);

  assert.deepEqual(
    pickUniqueNewDirectGalleryItem(
      before,
      [
        { key: 'https://flow.test/old-1.png', label: 'Old 1', kind: 'image', ready: true },
        { key: 'https://flow.test/old-2.mp4', label: 'Old 2', kind: 'video', ready: true },
      ],
      'image'
    ),
    { status: 'waiting' }
  );

  assert.deepEqual(
    pickUniqueNewDirectGalleryItem(
      before,
      [
        { key: 'https://flow.test/old-1.png', label: 'Old 1', kind: 'image', ready: true },
        { key: 'https://flow.test/new-1.png', label: 'New 1', kind: 'image', ready: false },
      ],
      'image'
    ),
    { status: 'waiting' }
  );

  const picked = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'https://flow.test/old-1.png', label: 'Old 1', kind: 'image', ready: true },
      { key: 'https://flow.test/new-1.png', label: 'New 1', kind: 'image', ready: true, imgSrc: 'https://flow.test/new-1.png' },
    ],
    'image'
  );
  assert.equal(picked.status, 'ok');
  if (picked.status === 'ok') assert.equal(picked.item.key, 'https://flow.test/new-1.png');

  const twoNew = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'https://flow.test/new-1.png', label: 'New 1', kind: 'image', ready: true },
      { key: 'https://flow.test/new-2.png', label: 'New 2', kind: 'image', ready: true },
    ],
    'image'
  );
  assert.equal(twoNew.status, 'ambiguous');
  if (twoNew.status === 'ambiguous') assert.equal(twoNew.newKeys.length, 2);

  assert.equal(
    pickUniqueNewDirectGalleryItem(before, [{ key: 'https://flow.test/new-1.png', label: 'New 1', kind: 'image', ready: true }], 'video').status,
    'ambiguous'
  );
  assert.equal(
    pickUniqueNewDirectGalleryItem(before, [{ key: '', label: 'Ghost', kind: 'video', ready: true }], 'video').status,
    'ambiguous'
  );
});

test('runPovShots FLOW direct gallery: happy path (0 cr img + attach approved img + 20 cr vid), stops on ambiguous image card, and NEVER resends paid video order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-dirgal-'));
  const dirOk = path.join(root, 'ok');
  const dirAmbigImg = path.join(root, 'ambig-img');
  const dirMissingPaidVid = path.join(root, 'missing-paid-vid');
  for (const d of [dirOk, dirAmbigImg, dirMissingPaidVid]) fs.mkdirSync(d, { recursive: true });

  const flowLane = createFlowLaneController();
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };

  let mode: 'ok' | 'ambig-img' | 'missing-paid-vid' = 'ok';
  let imageSends = 0;
  let paidVideoSends = 0;
  let attachedPaths: string[] = [];

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      if (cmd.prodKind === 'REVIEW') {
        setImmediate(() =>
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: 'RESUMEN: escena limpia.\nVEREDICTO: ✅\nCAUSA: ninguna',
          })
        );
      }
    },
    dropGeminiOrder: () => {},
    acquireFlowLane: (owner, opts) => flowLane.acquire(owner, opts),
    openOwnFlowDriver: async () =>
      ({
        refuseCredits: true,
        approveOnce: true,
        activeOrderBudget: null,
        creditsRefused: false,
        creditsExceededReason: '',
        attachToFlowTab: async () => {},
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/direct-gal' }),
        ensureDirectPromptMode: async () => ({ ok: true, directMode: true, lowerPrioritySelected: false }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        verifyCreditsDisplayed: async (opts: any) => ((opts?.maxCredits ?? 0) === 0 ? { ok: true, credits: 0 } : { ok: true, credits: 20 }),
        snapshotDirectGalleryKeys: async () => ({ ok: true, keys: ['https://flow.test/old-existing.png'] }),
        attachApprovedOpeningImageDirect: async (imgPath: string) => {
          attachedPaths.push(imgPath);
          return { ok: true, attachedName: path.basename(imgPath) };
        },
        sendPromptAndWait: async (_prompt: string, opts: any) => {
          if (opts?.beforeClickCheck) {
            const chk = await opts.beforeClickCheck({ x: 100, y: 100 });
            if (!chk.ok) return { ok: false, error: chk.reason, sent: false };
          }
          if ((opts?.maxCreditsPerItem ?? 0) === 0) imageSends += 1;
          else paidVideoSends += 1;
          return { ok: true, sent: true };
        },
        waitAndFetchNewDirectImage: async (beforeKeys: string[]) => {
          assert.deepEqual(beforeKeys, ['https://flow.test/old-existing.png']);
          if (mode === 'ambig-img') {
            return { ok: false, ambiguous: true, error: 'Aparecieron 2 tarjetas nuevas en Flow a la vez: se detiene sin adivinar.' };
          }
          return {
            ok: true,
            dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
            label: 'Auto Flow Direct Title',
            key: 'https://flow.test/new-img-1.png',
          };
        },
        waitAndDownloadNewDirectVideo1080p: async (beforeKeys: string[], dlDir: string) => {
          assert.deepEqual(beforeKeys, ['https://flow.test/old-existing.png']);
          if (mode === 'missing-paid-vid') {
            return { ok: false, error: 'Flow no devolvió ningún video nuevo en modo directo dentro del tiempo límite.' };
          }
          fs.mkdirSync(dlDir, { recursive: true });
          const target = path.join(dlDir, 'direct_vid_1080p.mp4');
          fs.writeFileSync(target, makeFakeMp4Buffer('DIRECT_VID_20CR'));
          return { ok: true, filePath: target, label: 'Auto Flow Direct Video', key: 'https://flow.test/new-vid-1.mp4' };
        },
        close: () => {},
      } as any),
  });

  try {
    const rOk = await handlers.runPovShots({
      tid: 'tid-dg-ok',
      docId: 'doc-prueba',
      outDir: dirOk,
      stateFile: path.join(dirOk, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'DG OK', about: 'DG OK' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(rOk.ok, true, `Expected ok, got ${(rOk as any).error}`);
    assert.equal(rOk.flowCreditsSpent, 20);
    assert.equal(attachedPaths.length, 1);
    assert.ok(attachedPaths[0].endsWith('Escena_01_Imagen.jpg'), 'must attach approved Escena_01_Imagen.jpg before animating');
    assert.ok(fs.readFileSync(path.join(dirOk, 'Escena_01.mp4')).includes(Buffer.from('DIRECT_VID_20CR')));

    mode = 'ambig-img';
    const imgBefore = imageSends;
    const rAmbig = await handlers.runPovShots({
      tid: 'tid-dg-ambig',
      docId: 'doc-prueba',
      outDir: dirAmbigImg,
      stateFile: path.join(dirAmbigImg, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'DG Ambig', about: 'DG Ambig' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(rAmbig.ok, false);
    assert.match(String((rAmbig as any).error), /tarjetas nuevas/);
    assert.equal(imageSends - imgBefore, 1);

    mode = 'missing-paid-vid';
    const vidBefore = paidVideoSends;
    const rMiss = await handlers.runPovShots({
      tid: 'tid-dg-miss',
      docId: 'doc-prueba',
      outDir: dirMissingPaidVid,
      stateFile: path.join(dirMissingPaidVid, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'DG Miss', about: 'DG Miss' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(rMiss.ok, false);
    assert.match(String((rMiss as any).error), /sin reenviar/);
    assert.equal(paidVideoSends - vidBefore, 1);
    const stMiss = JSON.parse(fs.readFileSync(path.join(dirMissingPaidVid, 'state.json'), 'utf8'));
    assert.equal(stMiss.flowCreditsSpent, 20);
    assert.ok(stMiss.flowPendingDirectOrder, 'unresolved timed-out order must remain recorded in state.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic #1/#2/#4: blocks Order B while Order A is unresolved (late card protection), aborts on failed initial gallery read, and aborts before paying if approved image attachment fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-sk124-'));
  const dirPending = path.join(root, 'pending-order');
  const dirSnapFail = path.join(root, 'snap-fail');
  const dirAttachFail = path.join(root, 'attach-fail');
  for (const d of [dirPending, dirSnapFail, dirAttachFail]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }
  // Seed unresolved Order A in dirPending/state.json
  fs.writeFileSync(
    path.join(dirPending, 'state.json'),
    JSON.stringify({ flowPendingDirectOrder: { id: 'vid_1_t1', kind: 'video', at: Date.now() }, shots: {} }),
    'utf8'
  );

  const flowLane = createFlowLaneController();
  const app = { get: () => {}, post: () => {} };
  let snapShouldFail = false;
  let attachShouldFail = false;
  let anyPromptSent = 0;
  let paidVideoSent = 0;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      if (cmd.prodKind === 'REVIEW') {
        setImmediate(() =>
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna',
          })
        );
      }
    },
    dropGeminiOrder: () => {},
    acquireFlowLane: (owner, opts) => flowLane.acquire(owner, opts),
    openOwnFlowDriver: async () =>
      ({
        refuseCredits: true,
        approveOnce: true,
        activeOrderBudget: null,
        creditsRefused: false,
        creditsExceededReason: '',
        attachToFlowTab: async () => {},
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/sk124' }),
        ensureDirectPromptMode: async () => ({ ok: true, directMode: true, lowerPrioritySelected: false }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        verifyCreditsDisplayed: async () => ({ ok: true, credits: 20 }),
        snapshotDirectGalleryKeys: async () =>
          snapShouldFail ? { ok: false, error: 'Falló la lectura de la galería de Flow.' } : { ok: true, keys: [] },
        attachApprovedOpeningImageDirect: async () =>
          attachShouldFail ? { ok: false, error: 'No se pudo confirmar que la imagen aprobada quedó adjunta.' } : { ok: true, attachedName: 'Escena_01_Imagen.jpg' },
        sendPromptAndWait: async (_prompt: string, opts: any) => {
          anyPromptSent += 1;
          if ((opts?.maxCreditsPerItem ?? 0) > 0) paidVideoSent += 1;
          return { ok: true, sent: true };
        },
        waitAndFetchNewDirectImage: async () => ({ ok: true, dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`, label: 'L', key: 'k' }),
        waitAndDownloadNewDirectVideo1080p: async (_k: any, dlDir: string) => {
          const p = path.join(dlDir, 'v.mp4');
          fs.writeFileSync(p, makeFakeMp4Buffer('V'));
          return { ok: true, filePath: p, label: 'L', key: 'k' };
        },
        close: () => {},
      } as any),
  });

  try {
    // Skeptic #1: unresolved Order A blocks Order B completely
    const r1 = await handlers.runPovShots({
      tid: 'tid-sk1-pending',
      docId: 'doc-prueba',
      outDir: dirPending,
      stateFile: path.join(dirPending, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'SK1', about: 'SK1' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r1.ok, false);
    assert.match(String((r1 as any).error), /pedido directo previo sin resolver/);
    assert.equal(anyPromptSent, 0);

    // Skeptic #2: failed initial gallery snapshot aborts BEFORE sending
    snapShouldFail = true;
    const r2 = await handlers.runPovShots({
      tid: 'tid-sk2-snap',
      docId: 'doc-prueba',
      outDir: dirSnapFail,
      stateFile: path.join(dirSnapFail, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'SK2', about: 'SK2' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r2.ok, false);
    assert.match(String((r2 as any).error), /Falló la lectura de la galería/);
    assert.equal(anyPromptSent, 0);

    // Skeptic #4: failed approved opening-image attachment aborts BEFORE sending/paying
    snapShouldFail = false;
    attachShouldFail = true;
    const r4 = await handlers.runPovShots({
      tid: 'tid-sk4-attach',
      docId: 'doc-prueba',
      outDir: dirAttachFail,
      stateFile: path.join(dirAttachFail, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'SK4', about: 'SK4' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r4.ok, false);
    assert.match(String((r4 as any).error), /imagen aprobada/);
    assert.equal(paidVideoSent, 0, 'failed opening image attachment MUST abort before sending/paying video');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic #3 & #5: duplicate "Video" label never calls label-based downloadVideo1080p (downloads strictly by verified key), and paid/direct sendPromptAndWait disables internal second-click retry', async () => {
  // Skeptic #3: 2 tiles both labeled "Video" with distinct keys -> MUST NOT call downloadVideo1080p("Video")!
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-sk3-'));
  try {
    let labelDownloadCalled = false;
    let fetchedUrl = '';
    const fakeDriver = Object.create(FlowCdpDriver.prototype);
    fakeDriver.readDirectGalleryTiles = async () => ({
      ok: true,
      tiles: [
        { key: 'https://flow.test/old-vid.mp4', label: 'Video', kind: 'video', ready: true },
        { key: 'https://flow.test/new-vid.mp4', label: 'Video', kind: 'video', ready: true },
      ],
    });
    fakeDriver.downloadVideo1080p = async () => {
      labelDownloadCalled = true;
      return { ok: true, filePath: path.join(dlDir, 'wrong.mp4') };
    };
    fakeDriver.evalJson = async (expr: string) => {
      if (expr.includes('https://flow.test/new-vid.mp4')) {
        fetchedUrl = 'https://flow.test/new-vid.mp4';
        return makeFakeMp4Buffer('EXACT_NEW_KEY_VIDEO').toString('base64');
      }
      return '';
    };
    const res = await fakeDriver.downloadVideoByDirectKey1080p('https://flow.test/new-vid.mp4', 'Video', dlDir);
    assert.equal(res.ok, true);
    assert.equal(labelDownloadCalled, false, 'duplicate label "Video" MUST NOT invoke label-based downloadVideo1080p');
    assert.equal(fetchedUrl, 'https://flow.test/new-vid.mp4');
    if (res.ok) {
      assert.ok(fs.readFileSync(res.filePath).includes(Buffer.from('EXACT_NEW_KEY_VIDEO')));
    }
  } finally {
    fs.rmSync(dlDir, { recursive: true, force: true });
  }

  // Skeptic #5: paid / direct-mode sendPromptAndWaitInner executes strictly ONE nativeClickPoint (internal retryPt disabled)
  let clickCount = 0;
  const fakeSendDriver = Object.create(FlowCdpDriver.prototype);
  fakeSendDriver.creditsExceededReason = '';
  fakeSendDriver.creditsQuestionOpen = false;
  fakeSendDriver.blockedSeen = 0;
  fakeSendDriver.checkGateOrLogin = async () => ({ blocked: false });
  fakeSendDriver.answerOldCreditsQuestion = async () => {};
  fakeSendDriver.ensureDeepThinkingOn = async () => ({ ok: true });
  fakeSendDriver.sleep = async () => {};
  fakeSendDriver.nativeClickPoint = async () => {
    clickCount += 1;
  };
  fakeSendDriver.evalJson = async (expr: string) => {
    if (expr.includes('insertedLen')) return { ok: true, insertedLen: 100, rect: { x: 50, y: 50 } };
    if (expr.includes('Summary')) return 0;
    return 100;
  };
  const sendRes = await (fakeSendDriver as any).sendPromptAndWaitInner('Animate vertical scene', {
    preferDirectMode: true,
    maxCreditsPerItem: 24,
    maxTotalCredits: 24,
    beforeClickCheck: async () => ({ ok: true, credits: 24 }),
  });
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.sent, true);
  assert.equal(clickCount, 1, 'paid/direct-mode sendPromptAndWait MUST execute strictly 1 click (zero internal retry click)');
});

test('Live Flow DOM fixes: Material-icon radio labels ("image Image", "videocam Video") match cleanly, unconfirmed Image mode aborts with 0 sends, and video tile when expecting image is rejected as ambiguous', async () => {
  // Real Flow radio button labels include Material icon ligatures
  assert.equal(isSafeDirectModeOption('image Image', '', 'image', { tagName: 'button', type: 'button', role: 'radio' }), true);
  assert.equal(isSafeDirectModeOption('videocam Video', '', 'video', { tagName: 'button', type: 'button', role: 'radio' }), true);
  assert.equal(isSafeDirectModeOption('videocam Video', '', 'image', { tagName: 'button', type: 'button', role: 'radio' }), false);
  assert.equal(isSafeDirectModeOption('image Image', '', 'video', { tagName: 'button', type: 'button', role: 'radio' }), false);
  assert.equal(isSafeDirectModeOption('arrow_forward', 'Start generation', 'video', { tagName: 'button', type: 'submit' }), false);

  // Video tile arriving when expecting image MUST return ambiguous
  const mismatch = pickUniqueNewDirectGalleryItem(
    new Set(),
    [{ key: 'https://flow.google.com/asb/abc123', label: 'Spanish carrack', kind: 'video', ready: true }],
    'image'
  );
  assert.equal(mismatch.status, 'ambiguous');

  // If ensureDirectPromptMode({ mode: 'image' }) fails, runPovShots MUST abort with 0 sends (never generate a video!)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-imgmode-'));
  const dir = path.join(root, 's');
  fs.mkdirSync(dir, { recursive: true });
  const flowLane = createFlowLaneController();
  const app = { get: () => {}, post: () => {} };
  let sends = 0;
  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    acquireFlowLane: (owner, opts) => flowLane.acquire(owner, opts),
    openOwnFlowDriver: async () =>
      ({
        refuseCredits: true,
        approveOnce: true,
        attachToFlowTab: async () => {},
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/img-mode-guard' }),
        ensureDirectPromptMode: async () => ({ ok: false, directMode: true, lowerPrioritySelected: false, reason: 'No se pudo confirmar la selección de modo image en el panel de Flow.' }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        snapshotDirectGalleryKeys: async () => ({ ok: true, keys: [] }),
        sendPromptAndWait: async () => {
          sends += 1;
          return { ok: true, sent: true };
        },
        waitAndFetchNewDirectImage: async () => ({ ok: false, error: 'should not be called' }),
        close: () => {},
      } as any),
  });
  try {
    const r = await handlers.runPovShots({
      tid: 'tid-img-mode-abort',
      docId: 'doc-prueba',
      outDir: dir,
      stateFile: path.join(dir, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'ImgMode', about: 'ImgMode' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r.ok, false);
    assert.match(String((r as any).error), /modo image/i);
    assert.equal(sends, 0, 'unconfirmed Image mode MUST abort BEFORE sending prompt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic DOM #1/#2/#3/#4: Start empty-chip uniqueness, Start-scoped file input uniqueness, stable tile identity across thumbnail->video transition, and mandatory Frames confirmation', async () => {
  // Skeptic #3: old tile captured by thumbnail URL then switching primary key to video URL with altKeys containing thumbnail URL MUST stay ignored as OLD!
  const before = new Set(['https://flow.google.com/asb/OLD_THUMB_1']);
  const transitioned = pickUniqueNewDirectGalleryItem(
    before,
    [
      {
        key: 'https://flow.google.com/media/OLD_VIDEO_1.mp4',
        altKeys: ['https://flow.google.com/asb/OLD_THUMB_1'],
        label: 'Old video',
        kind: 'video',
        ready: true,
      },
    ],
    'video'
  );
  assert.deepEqual(transitioned, { status: 'waiting' }, 'old card transitioning from thumbnail to video URL MUST NOT look like a new card');

  // Skeptic #4: ensureDirectPromptMode({ mode: 'video' }) MUST return ok:false when Video is selected but Frames is NOT confirmed
  const fakeFramesDrv = Object.create(FlowCdpDriver.prototype);
  fakeFramesDrv.ensureDeepThinkingOn = async () => ({ ok: true });
  fakeFramesDrv.evalJson = async (expr: string) => {
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    // modeConfirmed: true, framesConfirmed: false!
    return { hasSettings: true, modeConfirmed: true, framesConfirmed: false, lowerSelected: true };
  };
  const dmRes = await fakeFramesDrv.ensureDirectPromptMode({ projectUrl: 'https://flow.google.com/project/p1', mode: 'video', preferLowerPriority: true, aspectRatio: '9:16' });
  assert.equal(dmRes.ok, false, 'Video mode without confirmed Frames MUST return ok:false');
  assert.match(String(dmRes.reason), /Frames/i);

  // Skeptic #1 & #2: attachApprovedOpeningImageDirect aborts if Start empty-chip count != 1 OR Start-scoped file input count != 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-skdom-'));
  const imgFile = path.join(tmpDir, 'Escena_01_Imagen.jpg');
  fs.writeFileSync(imgFile, FAKE_JPG);
  try {
    const fakeAtt1 = Object.create(FlowCdpDriver.prototype);
    fakeAtt1.sleep = async () => {};
    fakeAtt1.evalJson = async (expr: string) => {
      if (expr.includes('startChips.length !== 1')) {
        return { ok: false, error: 'Se esperaba exactamente 1 control Start (empty-chip) visible en el compositor activo y aparecieron 2: se detiene sin adjuntar.' };
      }
      return undefined;
    };
    const r1 = await fakeAtt1.attachApprovedOpeningImageDirect(imgFile);
    assert.equal(r1.ok, false);
    assert.match(String((r1 as any).error), /1 control Start/);

    const fakeAtt2 = Object.create(FlowCdpDriver.prototype);
    fakeAtt2.sleep = async () => {};
    fakeAtt2.evalJson = async (expr: string) => {
      if (expr.includes('unique.length !== 1')) {
        return { ok: false, error: 'Se esperaba exactamente 1 selector de archivo asociado al fotograma inicial Start y aparecieron 0: se detiene sin pagar.' };
      }
      return undefined;
    };
    const r2 = await fakeAtt2.attachApprovedOpeningImageDirect(imgFile);
    assert.equal(r2.ok, false);
    assert.match(String((r2 as any).error), /1 selector de archivo/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('flow-mode-guard: doesFlowSettingsTriggerMatchMode, requireImageMode rejects Veo Lower Priority 0 cr, and ensureDirectPromptMode retries once on stale trigger', async () => {
  assert.equal(doesFlowSettingsTriggerMatchMode('image Nano Banana 3 · x1', 'image'), true);
  assert.equal(doesFlowSettingsTriggerMatchMode('Veo 3.1 - Lite [Lower Priority] · x1', 'image'), false);
  assert.equal(doesFlowSettingsTriggerMatchMode('Veo 3.1 - Lite [Lower Priority] · x1', 'video'), true);
  assert.equal(doesFlowSettingsTriggerMatchMode('Frames to Video · Veo 3.1 · x1', 'video'), true);
  assert.equal(doesFlowSettingsTriggerMatchMode('image Nano Banana 3 · x1', 'video'), false);

  // Image request MUST be rejected if Flow stayed on Veo 3.1 Lite Lower Priority (0 credits!)
  const stuckOnVideo = verifyFlowCreditsBudgetSnapshot(
    {
      buttonText: 'Start generation',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Veo 3.1 - Lite [Lower Priority] · x1',
      buttonTooltipText: 'Generating will use 0 credits',
      requireLowerPriority: false,
      requireImageMode: true,
    },
    { maxCredits: 0 }
  );
  assert.equal(stuckOnVideo.ok, false);
  if (!stuckOnVideo.ok) assert.match(stuckOnVideo.reason, /Imagen/i);

  // Image request passes when Nano Banana 3 is confirmed at 0 credits
  const imageOk = verifyFlowCreditsBudgetSnapshot(
    {
      buttonText: 'Start generation',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'image Nano Banana 3 · x1',
      buttonTooltipText: 'Generating will use 0 credits',
      requireLowerPriority: false,
      requireImageMode: true,
    },
    { maxCredits: 0 }
  );
  assert.equal(imageOk.ok, true);

  // Contradictory flags fail closed
  const bothFlags = verifyFlowCreditsBudgetSnapshot(
    {
      buttonText: 'Start generation',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'image Nano Banana 3 · x1',
      buttonTooltipText: 'Generating will use 0 credits',
      requireImageMode: true,
      requireVideoMode: true,
    },
    { maxCredits: 0 }
  );
  assert.equal(bothFlags.ok, false);

  // shouldOpenFlowSettingsPopup opens popup if requireImageMode isn't confirmed yet
  assert.equal(
    shouldOpenFlowSettingsPopup({
      inlineHasCredits: false,
      tooltipHasCredits: true,
      requireLowerPriority: false,
      requireImageMode: true,
      selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    }),
    true
  );

  assert.equal(doesFlowSettingsTriggerMatchMode('Lower Priority · x1', 'video'), false, 'Lower Priority alone without video/veo/omni MUST NOT confirm video');
  assert.equal(doesFlowSettingsTriggerMatchMode('', 'image'), false);

  // ensureDirectPromptMode retries once when closed Settings trigger still shows old mode, then succeeds on 2nd attempt
  const retryDrv = Object.create(FlowCdpDriver.prototype);
  const sleepCalls: number[] = [];
  retryDrv.sleep = async (ms: number) => {
    sleepCalls.push(ms);
  };
  retryDrv.ensureDeepThinkingOn = async () => ({ ok: true });
  let cfgCalls = 0;
  retryDrv.evalJson = async (expr: string) => {
    if (expr.includes('hm_pre_direct_')) {
      cfgCalls += 1;
      if (cfgCalls === 1) {
        return { hasSettings: true, modeConfirmed: true, framesConfirmed: true, x1Confirmed: true, lowerSelected: false, finalStTxt: 'Veo 3.1 - Lite [Lower Priority] x1' };
      }
      return { hasSettings: true, modeConfirmed: true, framesConfirmed: true, x1Confirmed: true, lowerSelected: false, finalStTxt: 'Nano Banana 3 x1' };
    }
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    return true;
  };
  const retryRes = await retryDrv.ensureDirectPromptMode({ projectUrl: 'https://flow.google.com/project/p1', mode: 'image', aspectRatio: '9:16' });
  assert.equal(retryRes.ok, true);
  assert.equal(cfgCalls, 2);
  assert.ok(sleepCalls.includes(400), 'retry MUST wait 400 ms before second configure attempt');

  // Empty finalStTxt fails closed (never confirms mode without reading visible Settings trigger text)
  const emptyTrigDrv = Object.create(FlowCdpDriver.prototype);
  emptyTrigDrv.sleep = async () => {};
  emptyTrigDrv.ensureDeepThinkingOn = async () => ({ ok: true });
  emptyTrigDrv.evalJson = async (expr: string) => {
    if (expr.includes('hm_pre_direct_')) {
      return { hasSettings: true, modeConfirmed: true, framesConfirmed: true, x1Confirmed: true, lowerSelected: false, finalStTxt: '' };
    }
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    return true;
  };
  const emptyRes = await emptyTrigDrv.ensureDirectPromptMode({ projectUrl: 'https://flow.google.com/project/p1', mode: 'image', aspectRatio: '9:16' });
  assert.equal(emptyRes.ok, false);

  // Hydration tolerance: video tile initially looks like image for 1 poll then mounts <video> on poll 2 (same key) -> succeeds
  const hydDrv = Object.create(FlowCdpDriver.prototype);
  hydDrv.sleep = async () => {};
  hydDrv.checkGateOrLogin = async () => ({ blocked: false });
  let polls = 0;
  hydDrv.readDirectGalleryTiles = async () => {
    polls += 1;
    return {
      ok: true,
      tiles: [
        { key: 'https://flow.test/old-1.png', label: 'Old', kind: 'image', ready: true },
        {
          key: 'https://flow.test/new-vid-1',
          label: 'New Vid',
          kind: polls === 1 ? 'image' : 'video',
          ready: true,
        },
      ],
    };
  };
  hydDrv.downloadVideoByDirectKey1080p = async (key: string) => ({ ok: true, filePath: `/tmp/${path.basename(key)}.mp4` });
  const hydRes = await hydDrv.waitAndDownloadNewDirectVideo1080p(['https://flow.test/old-1.png'], '/tmp');
  assert.equal(hydRes.ok, true);
  assert.equal(polls, 2);

  // Skeptic R1 #1: Card A (wrong kind) disappears and Card B (expected kind) appears -> MUST abort ambiguous (never download B)
  const swapDrv = Object.create(FlowCdpDriver.prototype);
  swapDrv.sleep = async () => {};
  swapDrv.checkGateOrLogin = async () => ({ blocked: false });
  let swapPolls = 0;
  let swapDlCalled = false;
  swapDrv.readDirectGalleryTiles = async () => {
    swapPolls += 1;
    if (swapPolls === 1) {
      return { ok: true, tiles: [{ key: 'https://flow.test/card-A', label: 'A', kind: 'image', ready: true }] };
    }
    return { ok: true, tiles: [{ key: 'https://flow.test/card-B', label: 'B', kind: 'video', ready: true }] };
  };
  swapDrv.downloadVideoByDirectKey1080p = async () => {
    swapDlCalled = true;
    return { ok: true, filePath: '/tmp/wrong.mp4' };
  };
  const swapRes = await swapDrv.waitAndDownloadNewDirectVideo1080p([], '/tmp');
  assert.equal(swapRes.ok, false);
  assert.equal((swapRes as any).ambiguous, true);
  assert.equal(swapDlCalled, false, 'MUST NOT download a different card B after wrong-kind card A');

  // Skeptic R1 #3: waitAndFetchNewDirectImage requires 1 stability re-poll so a video thumbnail briefly seen as image is NOT downloaded as image
  const imgThumbDrv = Object.create(FlowCdpDriver.prototype);
  imgThumbDrv.sleep = async () => {};
  imgThumbDrv.checkGateOrLogin = async () => ({ blocked: false });
  let imgPolls = 0;
  let imgDlCalled = false;
  imgThumbDrv.readDirectGalleryTiles = async () => {
    imgPolls += 1;
    return {
      ok: true,
      tiles: [{ key: 'https://flow.test/vid-thumb-1', label: 'V', kind: imgPolls === 1 ? 'image' : 'video', ready: true }],
    };
  };
  imgThumbDrv.downloadDirectImageFullResDataUrl = async () => {
    imgDlCalled = true;
    return 'data:image/jpeg;base64,AAAA';
  };
  const imgThumbRes = await imgThumbDrv.waitAndFetchNewDirectImage([]);
  assert.equal(imgThumbRes.ok, false);
  assert.equal((imgThumbRes as any).ambiguous, true);
  assert.equal(imgDlCalled, false, 'MUST NOT download a video thumbnail that turns into video on the 2 s stability re-poll');

  // Skeptic R2 #1: Card A (image) disappears and Card B (image) appears -> MUST abort ambiguous (never download B)
  const imgSwapDrv = Object.create(FlowCdpDriver.prototype);
  imgSwapDrv.sleep = async () => {};
  imgSwapDrv.checkGateOrLogin = async () => ({ blocked: false });
  let imgSwapPolls = 0;
  let imgSwapDl = false;
  imgSwapDrv.readDirectGalleryTiles = async () => {
    imgSwapPolls += 1;
    if (imgSwapPolls === 1) {
      return { ok: true, tiles: [{ key: 'https://flow.test/img-A', label: 'A', kind: 'image', ready: true }] };
    }
    return { ok: true, tiles: [{ key: 'https://flow.test/img-B', label: 'B', kind: 'image', ready: true }] };
  };
  imgSwapDrv.downloadDirectImageFullResDataUrl = async () => {
    imgSwapDl = true;
    return 'data:image/jpeg;base64,AAAA';
  };
  const imgSwapRes = await imgSwapDrv.waitAndFetchNewDirectImage([]);
  assert.equal(imgSwapRes.ok, false);
  assert.equal((imgSwapRes as any).ambiguous, true);
  assert.equal(imgSwapDl, false, 'MUST NOT download card B after card A was first observed as image');

  // Skeptic R2 #2: A image -> A video -> A image (non-consecutive) MUST reset consecutive stability and NOT download on the 3rd poll
  const flickerDrv = Object.create(FlowCdpDriver.prototype);
  flickerDrv.sleep = async () => {};
  flickerDrv.checkGateOrLogin = async () => ({ blocked: false });
  let flickerPolls = 0;
  const seq: Array<'image' | 'video'> = ['image', 'video', 'image', 'video', 'video'];
  let flickerDl = false;
  flickerDrv.readDirectGalleryTiles = async () => {
    const kind = seq[Math.min(flickerPolls, seq.length - 1)];
    flickerPolls += 1;
    return { ok: true, tiles: [{ key: 'https://flow.test/flicker-A', label: 'F', kind, ready: true }] };
  };
  flickerDrv.downloadDirectImageFullResDataUrl = async () => {
    flickerDl = true;
    return 'data:image/jpeg;base64,AAAA';
  };
  const flickerRes = await flickerDrv.waitAndFetchNewDirectImage([]);
  assert.equal(flickerRes.ok, false);
  assert.equal((flickerRes as any).ambiguous, true);
  assert.equal(flickerDl, false, 'non-consecutive image->video->image MUST NOT download');

  // Skeptic R3 #1: Pending A (ready: false) disappears and finished B (ready: true) appears -> MUST abort ambiguous with 0 downloads (image & video)
  const pendImgDrv = Object.create(FlowCdpDriver.prototype);
  pendImgDrv.sleep = async () => {};
  pendImgDrv.checkGateOrLogin = async () => ({ blocked: false });
  let pendImgPolls = 0;
  let pendImgDl = false;
  pendImgDrv.readDirectGalleryTiles = async () => {
    pendImgPolls += 1;
    if (pendImgPolls === 1) {
      return { ok: true, tiles: [{ key: 'https://flow.test/pend-img-A', label: 'A', kind: 'image', ready: false }] };
    }
    return { ok: true, tiles: [{ key: 'https://flow.test/ready-img-B', label: 'B', kind: 'image', ready: true }] };
  };
  pendImgDrv.downloadDirectImageFullResDataUrl = async () => {
    pendImgDl = true;
    return 'data:image/jpeg;base64,AAAA';
  };
  const pendImgRes = await pendImgDrv.waitAndFetchNewDirectImage([]);
  assert.equal(pendImgRes.ok, false);
  assert.equal((pendImgRes as any).ambiguous, true);
  assert.equal(pendImgDl, false, 'pending image A -> ready image B MUST abort with 0 downloads');

  const pendVidDrv = Object.create(FlowCdpDriver.prototype);
  pendVidDrv.sleep = async () => {};
  pendVidDrv.checkGateOrLogin = async () => ({ blocked: false });
  let pendVidPolls = 0;
  let pendVidDl = false;
  pendVidDrv.readDirectGalleryTiles = async () => {
    pendVidPolls += 1;
    if (pendVidPolls === 1) {
      return { ok: true, tiles: [{ key: 'https://flow.test/pend-vid-A', label: 'A', kind: 'video', ready: false }] };
    }
    return { ok: true, tiles: [{ key: 'https://flow.test/ready-vid-B', label: 'B', kind: 'video', ready: true }] };
  };
  pendVidDrv.downloadVideoByDirectKey1080p = async () => {
    pendVidDl = true;
    return { ok: true, filePath: '/tmp/wrong.mp4' };
  };
  const pendVidRes = await pendVidDrv.waitAndDownloadNewDirectVideo1080p([], '/tmp');
  assert.equal(pendVidRes.ok, false);
  assert.equal((pendVidRes as any).ambiguous, true);
  assert.equal(pendVidDl, false, 'pending video A -> ready video B MUST abort with 0 downloads');

  // Persistent wrong kind (3 consecutive polls still image when expecting video) -> still aborts cleanly with ambiguous:true
  const badDrv = Object.create(FlowCdpDriver.prototype);
  badDrv.sleep = async () => {};
  badDrv.checkGateOrLogin = async () => ({ blocked: false });
  let badPolls = 0;
  badDrv.readDirectGalleryTiles = async () => {
    badPolls += 1;
    return {
      ok: true,
      tiles: [{ key: 'https://flow.test/wrong-img', label: 'Wrong', kind: 'image', ready: true }],
    };
  };
  const badRes = await badDrv.waitAndDownloadNewDirectVideo1080p([], '/tmp');
  assert.equal(badRes.ok, false);
  assert.equal((badRes as any).ambiguous, true);
  assert.equal(badPolls, 3);
});
