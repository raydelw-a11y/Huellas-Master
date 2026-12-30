import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickUniqueNewDirectGalleryItem } from '../server/flowCdpDriver';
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

  // Only old cards -> waiting (NEVER picks an old card)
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

  // Single new card still loading -> waiting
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

  // Exact single new ready card of matching kind -> ok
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

  // 2 new cards -> ambiguous (STOP, NEVER guess!)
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

  // Mismatched kind (image when expecting video) -> ambiguous
  const wrongKind = pickUniqueNewDirectGalleryItem(
    before,
    [{ key: 'https://flow.test/new-1.png', label: 'New 1', kind: 'image', ready: true }],
    'video'
  );
  assert.equal(wrongKind.status, 'ambiguous');

  // Ready card with empty key -> ambiguous
  const noKey = pickUniqueNewDirectGalleryItem(
    before,
    [{ key: '', label: 'Ghost', kind: 'video', ready: true }],
    'video'
  );
  assert.equal(noKey.status, 'ambiguous');
});

test('runPovShots FLOW direct gallery: happy path (0 cr img + 20 cr vid), stops on ambiguous image card, and NEVER resends a paid video order if card fails to arrive', async () => {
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
        verifyCreditsDisplayed: async (opts: any) => {
          const max = opts?.maxCredits ?? 0;
          if (max === 0) return { ok: true, credits: 0 };
          return { ok: true, credits: 20 };
        },
        snapshotDirectGalleryKeys: async () => ['https://flow.test/old-existing.png'],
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
    // 1) Happy path: 0 cr direct image + 20 cr direct video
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
    assert.ok(fs.readFileSync(path.join(dirOk, 'Escena_01.mp4')).includes(Buffer.from('DIRECT_VID_20CR')));

    // 2) Ambiguous >1 new image card -> stops immediately without retrying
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
    assert.equal(imageSends - imgBefore, 1, 'must stop immediately on ambiguous gallery without retrying');

    // 3) Paid video order (20 cr) whose card does NOT arrive -> stops immediately, NEVER resends, keeps 20 cr recorded!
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
    assert.equal(paidVideoSends - vidBefore, 1, 'NEVER resend a paid order when card does not arrive');
    const stMiss = JSON.parse(fs.readFileSync(path.join(dirMissingPaidVid, 'state.json'), 'utf8'));
    assert.equal(stMiss.flowCreditsSpent, 20);
    assert.equal(stMiss.flowShotCredits['1'], 20);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
