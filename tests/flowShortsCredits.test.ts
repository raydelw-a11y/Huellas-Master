import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSafeDirectModeOption, verifyFlowCreditsBudgetSnapshot } from '../server/flowCdpDriver';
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

test('Skeptic #3 & #4: requireVideoMode rejects Image/Nano Banana paid screens, and isSafeDirectModeOption never matches Generate buttons', () => {
  // Skeptic #3: Image / Nano Banana showing 20 credits MUST be rejected when requireVideoMode=true
  const imgPaid = verifyFlowCreditsBudgetSnapshot(
    { buttonText: 'Generate 20 credits', buttonAriaLabel: 'Start generation', selectedModeText: 'Image · Nano Banana 3', requireVideoMode: true },
    { maxCredits: 24 }
  );
  assert.equal(imgPaid.ok, false);
  assert.match(String((imgPaid as any).reason), /modo Video/);

  // Confirmed Video / Frames to Video / Omni / Veo passes
  assert.deepEqual(
    verifyFlowCreditsBudgetSnapshot(
      { buttonText: 'Generate 20 credits', buttonAriaLabel: 'Start generation', selectedModeText: 'Frames to Video · Omni 1.2 Flash', requireVideoMode: true },
      { maxCredits: 24 }
    ),
    { ok: true, credits: 20 }
  );

  // Skeptic #4: NEVER click Generate video / Start generation / arrow_forward as a mode option
  assert.equal(isSafeDirectModeOption('Generate video', 'Generate video', 'video'), false);
  assert.equal(isSafeDirectModeOption('arrow_forward', 'Start generation', 'video'), false);
  assert.equal(isSafeDirectModeOption('Video', 'Settings trigger', 'video'), false);
  assert.equal(isSafeDirectModeOption('Video', '', 'video'), true);
  assert.equal(isSafeDirectModeOption('Frames to Video', '', 'video'), true);
  assert.equal(isSafeDirectModeOption('Image', '', 'image'), true);
  assert.equal(isSafeDirectModeOption('Frames to Video', '', 'image'), false);
});

test('Skeptic #1 & #2: 24 cr cap includes retries (never 48 cr), write-ahead reservation survives timeout/lost response (sent:true) and releases only when sent:false', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-sk12-'));
  const dir1 = path.join(root, 'retry-cap');
  const dir2 = path.join(root, 'lost-resp');
  for (const d of [dir1, dir2]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const flowLane = createFlowLaneController();
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };

  let videoCalls = 0;
  let simulateLostResponse = false;

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      if (cmd.prodKind === 'REVIEW') {
        const isVideo = Array.isArray(cmd.attachPaths) && cmd.attachPaths.some((p: string) => String(p).endsWith('.mp4'));
        setImmediate(() =>
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            // Image passes; Video fails so Scene 1 retries!
            text: isVideo ? 'RESUMEN: fallo.\nVEREDICTO: ❌\nCAUSA: video' : 'RESUMEN: ok.\nVEREDICTO: ✅\nCAUSA: ninguna',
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
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/sk12' }),
        ensureDirectPromptMode: async () => ({ ok: true, directMode: true, lowerPrioritySelected: false }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        verifyCreditsDisplayed: async (opts: any) => {
          const max = opts?.maxCredits ?? 0;
          if (max < 24) {
            return { ok: false, credits: 24, reason: `Flow pide 24 créditos (máximo autorizado: ${max} cr): se detiene.` };
          }
          return { ok: true, credits: 24 };
        },
        sendPromptAndWait: async (_prompt: string, opts: any) => {
          if (opts?.beforeClickCheck) {
            const chk = await opts.beforeClickCheck({ x: 100, y: 100 });
            if (!chk.ok) return { ok: false, error: chk.reason, sent: false };
          }
          if ((opts?.maxCreditsPerItem ?? 0) > 0) {
            videoCalls += 1;
            if (simulateLostResponse) {
              // Click WAS sent, but response timed out / lost!
              return { ok: false, error: 'Timeout esperando respuesta de Flow', sent: true };
            }
          }
          return { ok: true, sent: true };
        },
        waitForMediaItemsReady: async () => ({ ok: true }),
        fetchMediaImageDataUrl: async () => `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
        downloadVideo1080p: async (_name: string, dlDir: string) => {
          fs.mkdirSync(dlDir, { recursive: true });
          const target = path.join(dlDir, 'flow_clip.mp4');
          fs.writeFileSync(target, makeFakeMp4Buffer('FLOW_24CR'));
          return { ok: true, filePath: target };
        },
        close: () => {},
      } as any),
  });

  try {
    // Skeptic #1: Attempt 1 spends 24 cr -> rejected in video review -> Attempt 2 sees remainingShotBudget=0 and STOPS (never 48 cr!)
    const r1 = await handlers.runPovShots({
      tid: 'tid-sk1-retry',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir1, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'SK1', about: 'SK1' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r1.ok, false);
    assert.equal(videoCalls, 1, 'attempt 2 must NOT spend another 24 cr (max 24 cr per clip including retries)');
    const st1 = JSON.parse(fs.readFileSync(path.join(dir1, 'state.json'), 'utf8'));
    assert.equal(st1.flowCreditsSpent, 24);

    // Skeptic #2: Attempt 1 sends click (sent:true) then loses response -> 24 cr STAY persisted in state.json and block a second 24 cr charge!
    simulateLostResponse = true;
    const r2 = await handlers.runPovShots({
      tid: 'tid-sk2-lost',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'SK2', about: 'SK2' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(r2.ok, false);
    assert.equal(videoCalls, 2, 'lost-response retry must NOT spend a second 24 cr');
    const st2 = JSON.parse(fs.readFileSync(path.join(dir2, 'state.json'), 'utf8'));
    assert.equal(st2.flowCreditsSpent, 24, '24 cr reserved before click MUST remain persisted when sent:true');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic R2 #1/#2/#3: forbids 2nd paid click with unresolved reservation, rejects submit/Crear video buttons with exact selector allowlist, and keeps per-shot spent ledger across prompt/duration edits', async () => {
  // Skeptic R2 #2: submit buttons and "Crear video" NEVER match; only explicit selector controls with exact allowed labels pass
  assert.equal(isSafeDirectModeOption('Crear video', '', 'video', { tagName: 'button', type: 'submit' }), false);
  assert.equal(isSafeDirectModeOption('Crear video', '', 'video', { tagName: 'button', type: 'button', hasSelectionAttr: true }), false);
  assert.equal(isSafeDirectModeOption('Video', '', 'video', { tagName: 'button', type: 'submit' }), false);
  assert.equal(isSafeDirectModeOption('Video', '', 'video', { tagName: 'button', type: '' }), false);
  assert.equal(isSafeDirectModeOption('Video', '', 'video', { tagName: 'div', role: 'tab' }), true);
  assert.equal(isSafeDirectModeOption('Frames to Video', '', 'video', { tagName: 'button', type: 'button', hasSelectionAttr: true }), true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-skr2-'));
  const dir1 = path.join(root, 'double-click');
  const dir2 = path.join(root, 'edit-resume');
  for (const d of [dir1, dir2]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Escena_01_Imagen.jpg'), FAKE_JPG);
  }

  const flowLane = createFlowLaneController();
  const routes = new Map<string, (req: any, res: any) => any>();
  const app = { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };

  let doubleClickMode = true;
  let secondClickCheckResult: any = null;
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
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/skr2' }),
        ensureDirectPromptMode: async () => ({ ok: true, directMode: true, lowerPrioritySelected: false }),
        verifyZeroCreditsDisplayed: async () => ({ ok: true, credits: 0 }),
        verifyCreditsDisplayed: async (opts: any) => {
          const max = opts?.maxCredits ?? 0;
          if (max < 24) return { ok: false, credits: 24, reason: `Flow pide 24 créditos (máximo autorizado: ${max} cr).` };
          return { ok: true, credits: 24 };
        },
        sendPromptAndWait: async (_prompt: string, opts: any) => {
          if (opts?.beforeClickCheck) {
            const first = await opts.beforeClickCheck({ x: 100, y: 100 });
            if (!first.ok) return { ok: false, error: first.reason, sent: false };
            if (doubleClickMode && (opts?.maxCreditsPerItem ?? 0) > 0) {
              // Simulate driver attempting a 2nd click while 1st reservation is unresolved!
              secondClickCheckResult = await opts.beforeClickCheck({ x: 100, y: 100 });
              return { ok: false, error: secondClickCheckResult.reason || 'blocked', sent: true };
            }
          }
          if ((opts?.maxCreditsPerItem ?? 0) > 0) paidVideoSends += 1;
          return { ok: true, sent: true };
        },
        waitForMediaItemsReady: async () => ({ ok: true }),
        fetchMediaImageDataUrl: async () => `data:image/jpeg;base64,${FAKE_JPG.toString('base64')}`,
        downloadVideo1080p: async (_name: string, dlDir: string) => {
          fs.mkdirSync(dlDir, { recursive: true });
          const target = path.join(dlDir, 'flow_clip.mp4');
          fs.writeFileSync(target, makeFakeMp4Buffer('FLOW_R2'));
          return { ok: true, filePath: target };
        },
        close: () => {},
      } as any),
  });

  try {
    // Skeptic R2 #1: 2nd beforeClickCheck while reservation is unresolved MUST be rejected!
    await handlers.runPovShots({
      tid: 'tid-r2-doubleclick',
      docId: 'doc-prueba',
      outDir: dir1,
      stateFile: path.join(dir1, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'R2-1', about: 'R2-1' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Img', videoPrompt: 'Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(secondClickCheckResult?.ok, false, '2nd paid click with unresolved reservation MUST be blocked');
    assert.match(String(secondClickCheckResult?.reason), /reserva sin resolver/);

    // Skeptic R2 #3: Spend 24 cr on Scene 1, then edit prompt + duration and resume -> budget MUST stay 0 (NO refund!)
    doubleClickMode = false;
    const firstRun = await handlers.runPovShots({
      tid: 'tid-r2-edit',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'R2-3', about: 'R2-3' },
      shots: [{ n: 1, seconds: 6, imagePrompt: 'Original Img', videoPrompt: 'Original Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(firstRun.ok, true);
    assert.equal(paidVideoSends, 1);

    // Edit prompt & duration of Scene 1 and resume on same stateFile
    const editedRun = await handlers.runPovShots({
      tid: 'tid-r2-edit',
      docId: 'doc-prueba',
      outDir: dir2,
      stateFile: path.join(dir2, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      own: { label: 'R2-3', about: 'R2-3' },
      shots: [{ n: 1, seconds: 8, imagePrompt: 'Edited Img', videoPrompt: 'Edited Vid' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(editedRun.ok, false, 'resuming edited Scene 1 after spending 24 cr MUST NOT refund budget');
    assert.equal(paidVideoSends, 1, 'no second paid video send allowed for Scene 1');
    const stEdit = JSON.parse(fs.readFileSync(path.join(dir2, 'state.json'), 'utf8'));
    assert.equal(stEdit.flowShotCredits['1'], 24);

    // Skeptic head-flow-reroute R1 #1: people scene with 0 prior attempts under manualFlowPeopleOverride MUST enforce 0 cr (Lower Priority only)
    // and block if Flow displays 24 credits (0 paid sends, 0 credits spent)!
    const dir3 = path.join(root, 'people-early-24cr');
    fs.mkdirSync(dir3, { recursive: true });
    const paidBeforePeople = paidVideoSends;
    const earlyPeopleRun = await handlers.runPovShots({
      tid: 'tid-r1-people-early-24cr',
      docId: 'doc-prueba',
      outDir: dir3,
      stateFile: path.join(dir3, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'FLOW',
      vidsQuotaExhausted: true,
      manualFlowPeopleOverride: true,
      own: { label: 'R1-People', about: 'R1-People' },
      shots: [{ n: 1, seconds: 8, hasPeople: true, imagePrompt: 'Worker on beam', videoPrompt: 'Worker walks carefully' }],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(earlyPeopleRun.ok, false, 'people scene on attempt 1 via manualFlowPeopleOverride MUST block when Flow shows 24 credits');
    assert.equal(paidVideoSends, paidBeforePeople, 'ZERO paid video sends allowed on attempt 1-2 of people scene');
    assert.equal(earlyPeopleRun.flowCreditsSpent ?? 0, 0, 'ZERO credits spent when Flow shows 24 cr on early people attempt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
