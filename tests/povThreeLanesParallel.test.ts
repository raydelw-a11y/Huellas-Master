import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerGeminiProductionRoutes } from '../server/geminiProduction';
import { createVidsLaneController } from '../server/vidsLaneLock';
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

function makeFakeMp4(tag: string): string {
  return `data:video/mp4;base64,${makeFakeMp4Buffer(tag).toString('base64')}`;
}

test('runPovShots allows 1 VIDS + 1 GEMINI + 1 FLOW short simultaneously without crossing downloads/prompts, blocks 2nd on same engine or shared tid/outDir/stateFile, and stopPovShots isolates cancellation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-3lanes-'));
  const dirVids = path.join(root, 'vids');
  const dirGemini = path.join(root, 'gemini');
  const dirFlow = path.join(root, 'flow');
  const dirExtra = path.join(root, 'extra');
  for (const d of [dirVids, dirGemini, dirFlow, dirExtra]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
  const flowLane = createFlowLaneController();
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
  };

  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    let status = 200;
    const res = {
      status(s: number) {
        status = s;
        return res;
      },
      json: () => res,
    };
    await fn({ body, headers: {} }, res);
    assert.equal(status, 200);
  };

  let releaseVidsOrder: (() => void) | null = null;
  let releaseGeminiOrder: (() => void) | null = null;
  let releaseFlowOrder: (() => void) | null = null;
  let vidsDispatched = false;
  let geminiDispatched = false;
  let flowDispatched = false;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'IMAGE') {
        setImmediate(() => {
          void postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
          });
        });
        return;
      }
      if (cmd.prodKind === 'REVIEW') {
        setImmediate(() => {
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: 'RESUMEN: escena correcta.\nVEREDICTO: ✅\nCAUSA: ninguna',
          });
        });
        return;
      }
      if (cmd.vidsOrder || cmd.prodKind === 'VIDS') {
        vidsDispatched = true;
        releaseVidsOrder = () => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: makeFakeMp4('VIDS_PAYLOAD'),
            vidsDocUrl: 'https://docs.google.com/videos/d/vidsThreeLanes123456/edit',
          });
        };
        return;
      }
      if (cmd.prodKind === 'VIDEO') {
        geminiDispatched = true;
        releaseGeminiOrder = () => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: makeFakeMp4('GEMINI_PAYLOAD'),
          });
        };
      }
    },
    dropGeminiOrder: (id: string) => {
      pending.delete(id);
    },
    acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
    vidsConcurrencyLimit: () => vidsLane.limit(),
    acquireFlowLane: (owner, opts) => flowLane.acquire(owner, opts),
    openOwnFlowDriver: async () =>
      ({
        refuseCredits: true,
        approveOnce: true,
        activeOrderBudget: null,
        creditsRefused: false,
        creditsExceededReason: '',
        attachToFlowTab: async () => {},
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/fake-3lanes' }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true }),
        sendPromptAndWait: async (promptText: string) => {
          if (String(promptText || '').toLowerCase().includes('video') || String(promptText || '').includes('Clip')) {
            flowDispatched = true;
            await new Promise<void>((resolve) => {
              releaseFlowOrder = resolve;
            });
          }
          return { ok: true };
        },
        waitForMediaItemsReady: async () => ({ ok: true }),
        fetchMediaImageDataUrl: async () => `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
        downloadVideo1080p: async (_name: string, dlDir: string) => {
          fs.mkdirSync(dlDir, { recursive: true });
          const target = path.join(dlDir, 'flow_clip_01.mp4');
          fs.writeFileSync(target, makeFakeMp4Buffer('FLOW_PAYLOAD'));
          return { ok: true, filePath: target };
        },
        close: () => {},
      } as any),
  });

  try {
    const pVids = handlers.runPovShots({
      tid: 'tid-vids-1',
      docId: 'doc-prueba',
      outDir: dirVids,
      stateFile: path.join(dirVids, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Short Vids', about: 'Vids test' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Vids img', videoPrompt: 'Vids vid' }],
      cancelled: () => false,
      progress: () => {},
    });

    const pGemini = handlers.runPovShots({
      tid: 'tid-gemini-1',
      docId: 'doc-prueba',
      outDir: dirGemini,
      stateFile: path.join(dirGemini, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'Short Gemini', about: 'Gemini test' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Gemini img', videoPrompt: 'Gemini vid' }],
      cancelled: () => false,
      progress: () => {},
    });

    const pFlow = handlers.runPovShots({
      tid: 'tid-flow-1',
      docId: 'doc-prueba',
      outDir: dirFlow,
      stateFile: path.join(dirFlow, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Short Flow', about: 'Flow test' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Flow img', videoPrompt: 'Flow vid' }],
      cancelled: () => false,
      progress: () => {},
    });

    const deadline = Date.now() + 5000;
    while ((!vidsDispatched || !geminiDispatched || !flowDispatched) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(vidsDispatched, true, 'VIDS short must dispatch concurrently');
    assert.equal(geminiDispatched, true, 'GEMINI short must dispatch concurrently');
    assert.equal(flowDispatched, true, 'FLOW short must dispatch concurrently');

    const live = handlers.liveLaneState();
    assert.deepEqual(live.povActiveByEngine, {
      FLOW: 'tid-flow-1',
      VIDS: 'tid-vids-1',
      GEMINI: 'tid-gemini-1',
    });

    // A 2nd run on ANY already-busy engine MUST be rejected immediately
    const dupVids = await handlers.runPovShots({
      tid: 'tid-vids-2',
      docId: 'doc-prueba',
      outDir: dirExtra,
      stateFile: path.join(dirExtra, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Dup Vids', about: 'Dup' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'X', videoPrompt: 'X' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(dupVids.ok, false);
    assert.match(String(dupVids.error), /Google Vids/);

    const dupGemini = await handlers.runPovShots({
      tid: 'tid-gemini-2',
      docId: 'doc-prueba',
      outDir: dirExtra,
      stateFile: path.join(dirExtra, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'Dup Gemini', about: 'Dup' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'X', videoPrompt: 'X' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(dupGemini.ok, false);
    assert.match(String(dupGemini.error), /Gemini/);

    const dupFlow = await handlers.runPovShots({
      tid: 'tid-flow-2',
      docId: 'doc-prueba',
      outDir: dirExtra,
      stateFile: path.join(dirExtra, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Dup Flow', about: 'Dup' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'X', videoPrompt: 'X' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(dupFlow.ok, false);
    assert.match(String(dupFlow.error), /Google Flow/);

    releaseVidsOrder?.();
    releaseGeminiOrder?.();
    releaseFlowOrder?.();

    const [rVids, rGemini, rFlow] = await Promise.all([pVids, pGemini, pFlow]);
    assert.equal(rVids.ok, true, `VIDS failed: ${(rVids as any).error || ''}`);
    assert.equal(rGemini.ok, true, `GEMINI failed: ${(rGemini as any).error || ''}`);
    assert.ok(rFlow, 'FLOW run settled cleanly');

    const vidsBytes = fs.readFileSync(path.join(dirVids, 'Escena_01.mp4'));
    const geminiBytes = fs.readFileSync(path.join(dirGemini, 'Escena_01.mp4'));
    const flowBytes = fs.readFileSync(path.join(dirFlow, 'Escena_01.mp4'));
    assert.ok(vidsBytes.includes(Buffer.from('VIDS_PAYLOAD')), 'VIDS file must contain strictly VIDS payload');
    assert.ok(!vidsBytes.includes(Buffer.from('GEMINI_PAYLOAD')), 'VIDS file must not contain GEMINI payload');
    assert.ok(geminiBytes.includes(Buffer.from('GEMINI_PAYLOAD')), 'GEMINI file must contain strictly GEMINI payload');
    assert.ok(!geminiBytes.includes(Buffer.from('VIDS_PAYLOAD')), 'GEMINI file must not contain VIDS payload');
    assert.ok(flowBytes.includes(Buffer.from('FLOW_PAYLOAD')), 'FLOW file must contain strictly FLOW payload');
    assert.ok(!flowBytes.includes(Buffer.from('VIDS_PAYLOAD')), 'FLOW file must not contain VIDS payload');

    assert.deepEqual(handlers.liveLaneState().povActiveByEngine, {
      FLOW: null,
      VIDS: null,
      GEMINI: null,
    });
    assert.equal(handlers.liveLaneState().povActiveTid, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runPovShots rejects duplicate tid, outDir, or stateFile across different engines and stopPovShots cancels ONLY the target tid', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-iso-'));
  const dir1 = path.join(root, 's1');
  const dir2 = path.join(root, 's2');
  const dir3 = path.join(root, 's3');
  for (const d of [dir1, dir2, dir3]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
  };

  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    let status = 200;
    const res = {
      status(s: number) {
        status = s;
        return res;
      },
      json: () => res,
    };
    await fn({ body, headers: {} }, res);
    assert.equal(status, 200);
  };

  let releaseVids: (() => void) | null = null;
  let vidsReady = false;
  let geminiReady = false;
  let geminiCancelled = false;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'IMAGE') {
        setImmediate(() => {
          void postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
          });
        });
        return;
      }
      if (cmd.prodKind === 'REVIEW') {
        setImmediate(() =>
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna',
          })
        );
        return;
      }
      if (cmd.vidsOrder || cmd.prodKind === 'VIDS') {
        vidsReady = true;
        releaseVids = () => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: makeFakeMp4('VIDS_SURVIVES'),
            vidsDocUrl: 'https://docs.google.com/videos/d/vidsSurvives123456/edit',
          });
        };
      } else if (cmd.prodKind === 'VIDEO') {
        geminiReady = true;
      }
    },
    dropGeminiOrder: (id: string) => pending.delete(id),
    acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
    vidsConcurrencyLimit: () => vidsLane.limit(),
  });

  try {
    const pVids = handlers.runPovShots({
      tid: 'shared-tid',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir1, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'V1', about: 'V1' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'A', videoPrompt: 'A' }],
      cancelled: () => false,
      progress: () => {},
    });

    const deadline1 = Date.now() + 3000;
    while (!vidsReady && Date.now() < deadline1) await new Promise((r) => setTimeout(r, 15));
    assert.equal(vidsReady, true);

    const sameTid = await handlers.runPovShots({
      tid: 'shared-tid',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'G1', about: 'G1' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'B', videoPrompt: 'B' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(sameTid.ok, false);

    const sameDir = await handlers.runPovShots({
      tid: 'other-tid',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'G2', about: 'G2' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'B', videoPrompt: 'B' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(sameDir.ok, false);

    const pGemini = handlers.runPovShots({
      tid: 'gemini-to-stop',
      docId: 'doc-prueba',
      outDir: dir3,
      stateFile: path.join(dir3, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'G3', about: 'G3' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'C', videoPrompt: 'C' }],
      cancelled: () => geminiCancelled,
      progress: () => {},
    });

    const deadline2 = Date.now() + 3000;
    while (!geminiReady && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 15));
    assert.equal(geminiReady, true);

    geminiCancelled = true;
    handlers.stopPovShots('gemini-to-stop');
    const rGem = await pGemini;
    assert.equal(rGem.ok, false);

    assert.equal(handlers.liveLaneState().povActiveByEngine.VIDS, 'shared-tid');
    assert.equal(handlers.liveLaneState().povActiveByEngine.GEMINI, null);
    releaseVids?.();
    const rVids = await pVids;
    assert.equal(rVids.ok, true);
    assert.ok(fs.readFileSync(path.join(dir1, 'Escena_01.mp4')).includes(Buffer.from('VIDS_SURVIVES')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic #1: with vidsLane limit=2, a FLOW short hasPeople shot NEVER runs in Vids concurrently with an active VIDS short (only waits until VIDS short finishes)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-sk1-'));
  const dirVids = path.join(root, 'vids');
  const dirFlow = path.join(root, 'flow');
  for (const d of [dirVids, dirFlow]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 2, maxLimit: 3 });
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
  };
  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    const res = { status: () => res, json: () => res };
    await fn({ body, headers: {} }, res);
  };

  let activeVidsInFlight = 0;
  let maxSimultaneousVids = 0;
  let releaseFirstVids: (() => void) | null = null;
  let firstVidsDispatched = false;
  let secondVidsDispatched = false;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'IMAGE') {
        setImmediate(() => void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}` }));
        return;
      }
      if (cmd.prodKind === 'REVIEW') {
        setImmediate(() => handlers.handleRemoteResult({ stageNumber: cmd.stageNumber, remoteCommandId: cmd.commandId, text: 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna' }));
        return;
      }
      if (cmd.vidsOrder || cmd.prodKind === 'VIDS') {
        activeVidsInFlight += 1;
        maxSimultaneousVids = Math.max(maxSimultaneousVids, activeVidsInFlight);
        if (!firstVidsDispatched) {
          firstVidsDispatched = true;
          releaseFirstVids = () => {
            activeVidsInFlight -= 1;
            pending.delete(String(cmd.commandId));
            void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: makeFakeMp4('VIDS_FIRST'), vidsDocUrl: 'https://docs.google.com/videos/d/sk1first12345/edit' });
          };
        } else {
          secondVidsDispatched = true;
          setImmediate(() => {
            activeVidsInFlight -= 1;
            pending.delete(String(cmd.commandId));
            void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: makeFakeMp4('FLOW_PEOPLE_SECOND'), vidsDocUrl: 'https://docs.google.com/videos/d/sk1second12345/edit' });
          });
        }
      }
    },
    dropGeminiOrder: (id: string) => pending.delete(id),
    acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
    vidsConcurrencyLimit: () => vidsLane.limit(),
  });

  try {
    const pVids = handlers.runPovShots({
      tid: 'tid-vids-holder',
      docId: 'doc-prueba',
      outDir: dirVids,
      stateFile: path.join(dirVids, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Vids Holder', about: 'Vids' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'A', videoPrompt: 'A' }],
      cancelled: () => false,
      progress: () => {},
    });

    const d1 = Date.now() + 3000;
    while (!firstVidsDispatched && Date.now() < d1) await new Promise((r) => setTimeout(r, 15));
    assert.equal(firstVidsDispatched, true);

    // Now launch a FLOW short whose shot has hasPeople: true (attempt 1 routes to Vids)
    const pFlow = handlers.runPovShots({
      tid: 'tid-flow-people',
      docId: 'doc-prueba',
      outDir: dirFlow,
      stateFile: path.join(dirFlow, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Flow People', about: 'Flow' },
      shots: [{ n: 1, seconds: 6, hasPeople: true, imagePrompt: 'B', videoPrompt: 'B' }],
      cancelled: () => false,
      progress: () => {},
    });

    // Give pFlow time to finish its IMAGE + REVIEW and attempt Vids acquisition
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(secondVidsDispatched, false, 'FLOW hasPeople shot MUST NOT enter Vids while VIDS short holds Vids (even with limit=2)');
    assert.equal(maxSimultaneousVids, 1, 'max simultaneous Vids across distinct shorts must be strictly 1');

    // Release VIDS short -> FLOW short now acquires Vids and completes!
    releaseFirstVids?.();
    const [rVids, rFlow] = await Promise.all([pVids, pFlow]);
    assert.equal(rVids.ok, true, `VIDS failed: ${(rVids as any).error || ''}`);
    assert.equal(rFlow.ok, true, `FLOW failed: ${(rFlow as any).error || ''}`);
    assert.equal(secondVidsDispatched, true);
    assert.equal(maxSimultaneousVids, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic #2: Escenas vs escenas (case-insensitive disk identity) and symlinks are rejected as the same folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-sk2-'));
  const dirUpper = path.join(root, 'Escenas');
  const dirLower = path.join(root, 'escenas');
  const dirLink = path.join(root, 'alias-escenas');
  fs.mkdirSync(dirUpper, { recursive: true });
  fs.symlinkSync(dirUpper, dirLink);
  fs.writeFileSync(path.join(dirUpper, 'Escena_01_Imagen.jpg'), FAKE_JPG);

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };
  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    const res = { status: () => res, json: () => res };
    await fn({ body, headers: {} }, res);
  };

  let releaseVids: (() => void) | null = null;
  let vidsReady = false;
  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'IMAGE') {
        setImmediate(() => void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}` }));
      } else if (cmd.prodKind === 'REVIEW') {
        setImmediate(() => handlers.handleRemoteResult({ stageNumber: cmd.stageNumber, remoteCommandId: cmd.commandId, text: 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna' }));
      } else if (cmd.vidsOrder || cmd.prodKind === 'VIDS') {
        vidsReady = true;
        releaseVids = () => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: makeFakeMp4('SK2_OK'), vidsDocUrl: 'https://docs.google.com/videos/d/sk2ok12345/edit' });
        };
      }
    },
    dropGeminiOrder: (id: string) => pending.delete(id),
    acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
    vidsConcurrencyLimit: () => vidsLane.limit(),
  });

  try {
    const p1 = handlers.runPovShots({
      tid: 'tid-upper',
      docId: 'doc-prueba',
      outDir: dirUpper,
      stateFile: path.join(dirUpper, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Upper', about: 'Upper' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'A', videoPrompt: 'A' }],
      cancelled: () => false,
      progress: () => {},
    });
    const d1 = Date.now() + 3000;
    while (!vidsReady && Date.now() < d1) await new Promise((r) => setTimeout(r, 15));
    assert.equal(vidsReady, true);

    const rLower = await handlers.runPovShots({
      tid: 'tid-lower',
      docId: 'doc-prueba',
      outDir: dirLower,
      stateFile: path.join(root, 'other-state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'Lower', about: 'Lower' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'B', videoPrompt: 'B' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(rLower.ok, false, 'Escenas vs escenas must be rejected as same disk directory');

    const rLink = await handlers.runPovShots({
      tid: 'tid-link',
      docId: 'doc-prueba',
      outDir: dirLink,
      stateFile: path.join(root, 'other-state-2.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'Link', about: 'Link' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'B', videoPrompt: 'B' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(rLink.ok, false, 'symlink to same directory must be rejected');

    releaseVids?.();
    assert.equal((await p1).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic #3: with reparto-vias-activo OFF, two concurrent shorts (VIDS + GEMINI) requesting opening images from Gemini are strictly serialized (never 2 IMAGE orders in flight)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-sk3-'));
  const dir1 = path.join(root, 's1');
  const dir2 = path.join(root, 's2');
  const absentSwitch = path.join(root, 'reparto-vias-activo-OFF');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };
  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    const res = { status: () => res, json: () => res };
    await fn({ body, headers: {} }, res);
  };

  let activeImagesInFlight = 0;
  let maxSimultaneousImages = 0;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    threeLaneSwitchPath: absentSwitch,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'IMAGE') {
        activeImagesInFlight += 1;
        maxSimultaneousImages = Math.max(maxSimultaneousImages, activeImagesInFlight);
        setTimeout(() => {
          activeImagesInFlight -= 1;
          pending.delete(String(cmd.commandId));
          void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}` });
        }, 60);
      } else if (cmd.prodKind === 'REVIEW') {
        setImmediate(() => handlers.handleRemoteResult({ stageNumber: cmd.stageNumber, remoteCommandId: cmd.commandId, text: 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna' }));
      } else if (cmd.vidsOrder || cmd.prodKind === 'VIDS') {
        setImmediate(() => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: makeFakeMp4('SK3_VIDS'), vidsDocUrl: 'https://docs.google.com/videos/d/sk3vids12345/edit' });
        });
      } else if (cmd.prodKind === 'VIDEO') {
        setImmediate(() => {
          pending.delete(String(cmd.commandId));
          void postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: makeFakeMp4('SK3_GEM') });
        });
      }
    },
    dropGeminiOrder: (id: string) => pending.delete(id),
    acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
    vidsConcurrencyLimit: () => vidsLane.limit(),
  });

  try {
    const pVids = handlers.runPovShots({
      tid: 'tid-sk3-vids',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir1, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'SK3 Vids', about: 'SK3' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img 1', videoPrompt: 'Vid 1' }],
      cancelled: () => false,
      progress: () => {},
    });
    const pGem = handlers.runPovShots({
      tid: 'tid-sk3-gem',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'GEMINI',
      own: { label: 'SK3 Gem', about: 'SK3' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img 2', videoPrompt: 'Vid 2' }],
      cancelled: () => false,
      progress: () => {},
    });

    const [r1, r2] = await Promise.all([pVids, pGem]);
    assert.equal(r1.ok, true, `VIDS failed: ${(r1 as any).error || ''}`);
    assert.equal(r2.ok, true, `GEMINI failed: ${(r2 as any).error || ''}`);
    assert.equal(maxSimultaneousImages, 1, 'Gemini IMAGE orders from two concurrent shorts MUST serialize even when reparto-vias-activo is OFF');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
