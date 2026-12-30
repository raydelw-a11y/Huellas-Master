import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyFlowCreditsBudgetSnapshot } from '../server/flowCdpDriver';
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

test('verifyFlowCreditsBudgetSnapshot: allows 0..24 cr, blocks >24 cr, blocks unreadable/Agent/ambiguous price, and enforces 0 cr when maxCredits=0', () => {
  // 0 cr passes
  assert.deepEqual(
    verifyFlowCreditsBudgetSnapshot(
      { buttonText: 'Generate', buttonAriaLabel: 'Start generation', selectedModeText: 'Veo 3.1 - Lite [Lower Priority]', settingsPopupText: 'Generating will use 0 credits' },
      { maxCredits: 24 }
    ),
    { ok: true, credits: 0 }
  );

  // 20 cr and 24 cr pass when maxCredits=24
  assert.deepEqual(
    verifyFlowCreditsBudgetSnapshot(
      { buttonText: 'Generate 20 credits', buttonAriaLabel: 'Start generation', selectedModeText: 'Omni 1.2 Flash' },
      { maxCredits: 24 }
    ),
    { ok: true, credits: 20 }
  );
  assert.deepEqual(
    verifyFlowCreditsBudgetSnapshot(
      { buttonText: 'Generate', buttonAriaLabel: 'Start generation', selectedModeText: 'Omni 1.2 Flash', settingsPopupText: 'Generating will use 24 credits' },
      { maxCredits: 24 }
    ),
    { ok: true, credits: 24 }
  );

  // >24 cr MUST be blocked
  const over = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'Generate 25 credits', buttonAriaLabel: 'Start generation', selectedModeText: 'Veo Quality' },
    { maxCredits: 24 }
  );
  assert.equal(over.ok, false);
  assert.equal(over.credits, 25);

  // Unreadable / missing price MUST be blocked (fail closed)
  const missing = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'Generate', buttonAriaLabel: 'Start generation', selectedModeText: 'Omni 1.2 Flash' },
    { maxCredits: 24 }
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.credits, null);

  // Agent mode without price MUST be blocked
  const agent = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'arrow_forward', buttonAriaLabel: 'Start generation', selectedModeText: '', inAgentModeWithoutPrice: true },
    { maxCredits: 24 }
  );
  assert.equal(agent.ok, false);
  assert.equal(agent.credits, null);

  // Ambiguous multi-price MUST be blocked
  const ambig = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'Generate 10 credits', buttonAriaLabel: 'Start generation', selectedModeText: '', settingsPopupText: 'Generating will use 20 credits' },
    { maxCredits: 24 }
  );
  assert.equal(ambig.ok, false);
  assert.equal(ambig.credits, null);

  // maxCredits=0 strictly rejects 20 cr
  const zeroOnly = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'Generate 20 credits', buttonAriaLabel: 'Start generation', selectedModeText: 'Omni 1.2 Flash' },
    { maxCredits: 0 }
  );
  assert.equal(zeroOnly.ok, false);
});

test('runPovShots FLOW short: switches to direct mode (Lower Priority first), allows <=24 cr with credit counter, blocks >24 cr or unreadable cost without generating', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-short-cr-'));
  const dir1 = path.join(root, 'paid20');
  const dir2 = path.join(root, 'over25');
  const dir3 = path.join(root, 'unreadable');
  for (const d of [dir1, dir2, dir3]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const flowLane = createFlowLaneController();
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };

  let currentVideoCheck: any = { ok: true, credits: 20 };
  let directModeCalls: any[] = [];
  let sendPromptOptsSeen: any[] = [];
  let videoSendCount = 0;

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
            text: 'RESUMEN: escena correcta.\nVEREDICTO: ✅\nCAUSA: ninguna',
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
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/short-cr' }),
        ensureDirectPromptMode: async (opts: any) => {
          directModeCalls.push(opts);
          return { ok: true, directMode: true, lowerPrioritySelected: Boolean(opts.preferLowerPriority) };
        },
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        verifyCreditsDisplayed: async (opts: any) => {
          if ((opts?.maxCredits ?? 0) === 0) return { ok: true, credits: 0 };
          return currentVideoCheck;
        },
        sendPromptAndWait: async (_prompt: string, opts: any) => {
          sendPromptOptsSeen.push(opts);
          if (opts?.beforeClickCheck) {
            const chk = await opts.beforeClickCheck({ x: 100, y: 100 });
            if (!chk.ok) return { ok: false, error: chk.reason, sent: false };
          }
          if ((opts?.maxCreditsPerItem ?? 0) > 0) videoSendCount += 1;
          return { ok: true, sent: true };
        },
        waitForMediaItemsReady: async () => ({ ok: true }),
        fetchMediaImageDataUrl: async () => `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
        downloadVideo1080p: async (_name: string, dlDir: string) => {
          fs.mkdirSync(dlDir, { recursive: true });
          const target = path.join(dlDir, 'flow_clip.mp4');
          fs.writeFileSync(target, makeFakeMp4Buffer('FLOW_20CR'));
          return { ok: true, filePath: target };
        },
        close: () => {},
      } as any),
  });

  try {
    // 1) 20 cr video succeeds, switches to direct mode with preferLowerPriority=true, and counts 20 cr in state & result
    const r1 = await handlers.runPovShots({
      tid: 'tid-flow-20cr',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir1, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Flow 20cr', about: 'Flow 20cr' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img 1', videoPrompt: 'Vid 1' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r1.ok, true, `Expected ok, got ${(r1 as any).error}`);
    assert.equal(r1.flowCreditsSpent, 20);
    const savedState = JSON.parse(fs.readFileSync(path.join(dir1, 'state.json'), 'utf8'));
    assert.equal(savedState.flowCreditsSpent, 20);
    assert.ok(directModeCalls.some((c) => c.mode === 'video' && c.preferLowerPriority === true));
    assert.ok(sendPromptOptsSeen.every((o) => o.preferDirectMode === true));
    assert.equal(videoSendCount, 1);

    // 2) >24 cr (25 cr) MUST stop without sending video generation
    currentVideoCheck = { ok: false, credits: 25, reason: 'Flow pide 25 créditos por este clip (máximo autorizado: 24 cr): se detiene para avisar al dueño.' };
    const r2 = await handlers.runPovShots({
      tid: 'tid-flow-25cr',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Flow 25cr', about: 'Flow 25cr' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img 2', videoPrompt: 'Vid 2' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r2.ok, false);
    assert.match(String((r2 as any).error), /25 créditos/);
    assert.equal(videoSendCount, 1, 'must NOT send video when cost > 24 cr');

    // 3) Unreadable cost MUST stop without sending video generation
    currentVideoCheck = { ok: false, credits: null, reason: 'No se pudo leer el costo en créditos en Flow (máx. 24 cr): se detiene por seguridad sin generar.' };
    const r3 = await handlers.runPovShots({
      tid: 'tid-flow-unreadable',
      docId: 'doc-prueba',
      outDir: dir3,
      stateFile: path.join(dir3, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'Flow Unreadable', about: 'Flow Unreadable' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img 3', videoPrompt: 'Vid 3' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r3.ok, false);
    assert.match(String((r3 as any).error), /No se pudo leer el costo/);
    assert.equal(videoSendCount, 1, 'must NOT send video when cost is unreadable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
