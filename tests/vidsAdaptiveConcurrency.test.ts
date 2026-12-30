import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVidsLaneController } from '../server/vidsLaneLock';
import { registerGeminiProductionRoutes, type PovRunSpec } from '../server/geminiProduction';

test('createVidsLaneController defaults to 1 slot (legacy single-lane backwards compatibility)', () => {
  const pending = new Map<string, any>();
  const lane = createVidsLaneController({ pendingCommands: pending });
  assert.equal(lane.limit(), 1);
  const c1 = lane.acquire('owner-1');
  assert.equal(c1.ok, true);
  const c2 = lane.acquire('owner-2');
  assert.equal(c2.ok, false);
  assert.match(String(c2.busyReason), /owner-1/);
  c1.release?.();
  assert.equal(lane.busyReason(), '');
});

test('createVidsLaneController adaptive 2 -> 3 on clean streak and immediately drops to 1 on first issue', () => {
  const pending = new Map<string, any>();
  const lane = createVidsLaneController({
    pendingCommands: pending,
    initialLimit: 2,
    maxLimit: 3,
    promoteAfterCleanStreak: 4,
  });
  assert.equal(lane.limit(), 2);

  // 2 simultaneous slots succeed; 3rd is blocked
  const a1 = lane.acquire('shot-1');
  const a2 = lane.acquire('shot-2');
  assert.equal(a1.ok, true);
  assert.equal(a2.ok, true);
  // Adding matching live Vids commands in pendingCommands must NOT double-count beyond 2
  pending.set('cmd-1', { vidsOrder: true });
  pending.set('cmd-2', { vidsOrder: true });
  assert.equal(lane.status().activeCount, 2);
  const a3 = lane.acquire('shot-3');
  assert.equal(a3.ok, false);

  pending.clear();
  a1.release?.();
  a2.release?.();

  // 4 consecutive clean completions promote 2 -> 3
  for (let k = 0; k < 3; k++) assert.equal(lane.noteSuccess(), 2);
  assert.equal(lane.noteSuccess(), 3);
  assert.equal(lane.limit(), 3);

  // 3 simultaneous slots now succeed
  const b1 = lane.acquire('shot-a');
  const b2 = lane.acquire('shot-b');
  const b3 = lane.acquire('shot-c');
  assert.equal(b1.ok && b2.ok && b3.ok, true);
  assert.equal(lane.acquire('shot-d').ok, false);
  b1.release?.();
  b2.release?.();
  b3.release?.();

  // First failure or warning IMMEDIATELY drops concurrency to 1
  assert.equal(lane.noteIssue('aviso de prueba'), 1);
  assert.equal(lane.limit(), 1);
  assert.equal(lane.status().cleanStreak, 0);
  const d1 = lane.acquire('shot-solo');
  assert.equal(d1.ok, true);
  assert.equal(lane.acquire('shot-extra').ok, false);
  d1.release?.();

  // 4 clean completions at 1 cautiously recover 1 -> 2
  for (let k = 0; k < 3; k++) assert.equal(lane.noteSuccess(), 1);
  assert.equal(lane.noteSuccess(), 2);
});

test('createVidsLaneController prunes dead owners across multiple slots without blind time expiry', () => {
  const pending = new Map<string, any>();
  let alive1 = true;
  const lane = createVidsLaneController({
    pendingCommands: pending,
    initialLimit: 2,
    maxLimit: 3,
  });
  const c1 = lane.acquire('dead-soon', { isAlive: () => alive1 });
  const c2 = lane.acquire('stays-alive', { isAlive: () => true });
  assert.equal(c1.ok && c2.ok, true);
  assert.equal(lane.acquire('waiter').ok, false);

  alive1 = false;
  const c3 = lane.acquire('waiter', { isAlive: () => true });
  assert.equal(c3.ok, true);
  assert.equal(lane.status().activeCount, 2);
  c2.release?.();
  c3.release?.();
});

test('runPovShots 9:16 dispatches 2 Vids scenes concurrently in separate freshDocs, pairs out-of-order downloads by commandId, and drops to 1 on first warning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-par-'));
  const outDir = path.join(dir, 'short-916');
  fs.mkdirSync(outDir, { recursive: true });
  // Pre-seed opening images so shots go straight to Vids
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.alloc(24000, 0x11), Buffer.from([0xff, 0xd9])]);
  fs.writeFileSync(path.join(outDir, 'Escena_01_Imagen.jpg'), fakeJpg);
  fs.writeFileSync(path.join(outDir, 'Escena_02_Imagen.jpg'), fakeJpg);

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({
    pendingCommands: pending,
    initialLimit: 2,
    maxLimit: 3,
    promoteAfterCleanStreak: 4,
  });

  const routes = new Map<string, (req: any, res: any) => any>();
  const app = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
  };

  const vidsCmds: Array<Record<string, any>> = [];
  let twoActiveAtOnce = false;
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

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: dir,
    port: 4200,
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: dir, clips: [] }],
    resolveDocFolder: () => dir,
    enqueueGeminiOrder: (cmd) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'VIDS') {
        vidsCmds.push(cmd);
        if (vidsCmds.length === 2) {
          twoActiveAtOnce = true;
          // Deliver scene 2 BEFORE scene 1 with distinct video payloads to prove exact commandId pairing!
          const [c1, c2] = vidsCmds;
          setImmediate(async () => {
            const mp4Hdr = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
            const mp4Two = `data:video/mp4;base64,${Buffer.concat([mp4Hdr, Buffer.from('MP4_PAYLOAD_SCENE_TWO_'), Buffer.alloc(260000, 0x32)]).toString('base64')}`;
            const mp4One = `data:video/mp4;base64,${Buffer.concat([mp4Hdr, Buffer.from('MP4_PAYLOAD_SCENE_ONE_'), Buffer.alloc(260000, 0x31)]).toString('base64')}`;
            await postOrderResult({ commandId: c2.commandId, ok: true, dataUrl: mp4Two, vidsDocUrl: 'https://docs.google.com/videos/d/docTwo123456789012345/edit' });
            await postOrderResult({ commandId: c1.commandId, ok: true, dataUrl: mp4One, vidsDocUrl: 'https://docs.google.com/videos/d/docOne123456789012345/edit' });
          });
        }
      } else if (cmd.prodKind === 'IMAGE') {
        setImmediate(async () => {
          await postOrderResult({
            commandId: cmd.commandId,
            ok: true,
            dataUrl: `data:image/jpeg;base64,${fakeJpg.toString('base64')}`,
          });
        });
      } else if (cmd.prodKind === 'REVIEW') {
        // Return a clean OK for scene 1 and a WARN for scene 2 (to verify demote to 1 on first warning!)
        setImmediate(() => {
          const isSecond = String(cmd.prompt || '').includes('SCENE_TWO_MARKER');
          const isVideoReview = Array.isArray(cmd.attachPaths) && cmd.attachPaths.some((p: string) => String(p).endsWith('.mp4'));
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: !isVideoReview
              ? 'RESUMEN: imagen correcta.\nVEREDICTO: ✅'
              : isSecond
                ? 'RESUMEN: aviso menor en escena 2.\nVEREDICTO: ⚠️\nCAUSA: video'
                : 'RESUMEN: perfecto.\nVEREDICTO: ✅\nCAUSA: ninguna',
          });
        });
      }
    },
    dropGeminiOrder: (id) => pending.delete(id),
    extensionSeenAgoMs: () => 500,
    ffmpegPath: () => 'ffmpeg',
    acquireVidsLane: (owner, o) => vidsLane.acquire(owner, o),
    vidsConcurrencyLimit: () => vidsLane.limit(),
    noteVidsSuccess: () => {
      vidsLane.noteSuccess();
    },
    noteVidsIssue: (reason) => {
      vidsLane.noteIssue(reason);
    },
  });

  try {
    const spec: PovRunSpec = {
      tid: 'tid-vids-par-916',
      docId: 'doc-prueba',
      outDir,
      stateFile: path.join(outDir, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Viral Prueba', about: 'Prueba 9:16' },
      shots: [
        { n: 1, seconds: 6, imagePrompt: 'SCENE_ONE_MARKER empty lighthouse', videoPrompt: 'SCENE_ONE_MARKER slow push' },
        { n: 2, seconds: 6, imagePrompt: 'SCENE_TWO_MARKER antique compass', videoPrompt: 'SCENE_TWO_MARKER slow drift' },
      ],
      cancelled: () => false,
      progress: () => {},
    };

    const res = await handlers.runPovShots(spec);
    assert.equal(res.ok, true, `runPovShots failed: ${JSON.stringify(res)}`);
    assert.equal(twoActiveAtOnce, true, 'both 9:16 Vids scenes must be dispatched simultaneously');
    assert.equal(vidsCmds.length, 2);
    for (const c of vidsCmds) {
      assert.equal(c.aspectRatio, '9:16');
      assert.equal(c.freshDoc, true, 'parallel Vids orders must each open a fresh Vids document');
      assert.equal(c.maxConcurrent, 2, 'parallel Vids orders must pass server maxConcurrent cap to extension');
      assert.equal(c.vidsDocUrl, '', 'parallel Vids orders must never share a cached vidsDocUrl');
    }

    // Verify out-of-order downloads landed in their EXACT scenes by commandId!
    const f1 = fs.readFileSync(path.join(outDir, 'Escena_01.mp4')).toString();
    const f2 = fs.readFileSync(path.join(outDir, 'Escena_02.mp4')).toString();
    assert.ok(f1.includes('MP4_PAYLOAD_SCENE_ONE_'), 'Escena_01 must contain scene 1 payload');
    assert.ok(f2.includes('MP4_PAYLOAD_SCENE_TWO_'), 'Escena_02 must contain scene 2 payload');

    // Warning on scene 2 must have dropped adaptive Vids concurrency back to 1!
    assert.equal(vidsLane.limit(), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skeptic #1: runPovShots with engine FLOW never parallelizes even when a shot has hasPeople: true', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  const m = src.match(/const canParallelizeVidsShots =[\s\S]{0,220};/);
  assert.ok(m, 'canParallelizeVidsShots must exist');
  assert.match(m[0], /spec\.engine === 'VIDS'/);
  assert.doesNotMatch(m[0], /hasPeople/);
});

test('Skeptic #3: when scene 1 hits Vids usage limit (fatalAbortError), waiting scene 2 aborts without sending and releases Vids slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-abort-'));
  const outDir = path.join(dir, 'short-abort');
  fs.mkdirSync(outDir, { recursive: true });
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.alloc(24000, 0x11), Buffer.from([0xff, 0xd9])]);
  fs.writeFileSync(path.join(outDir, 'Escena_01_Imagen.jpg'), fakeJpg);
  fs.writeFileSync(path.join(outDir, 'Escena_02_Imagen.jpg'), fakeJpg);
  fs.writeFileSync(path.join(outDir, 'Escena_03_Imagen.jpg'), fakeJpg);

  const pending = new Map<string, any>();
  const vidsLane = createVidsLaneController({
    pendingCommands: pending,
    initialLimit: 2,
    maxLimit: 3,
  });

  const routes = new Map<string, (req: any, res: any) => any>();
  const app = {
    get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
  };

  let vidsSent = 0;
  const postOrderResult = async (body: Record<string, any>) => {
    const fn = routes.get('POST /api/gemini-prod/order-result');
    assert.ok(fn);
    const res = { status: () => res, json: () => res };
    await fn({ body, headers: {} }, res);
  };

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: dir,
    port: 4200,
    readDocumentaries: () => [{ id: 'doc-prueba', title: 'Prueba', downloadFolderPath: dir, clips: [] }],
    resolveDocFolder: () => dir,
    enqueueGeminiOrder: (cmd) => {
      pending.set(String(cmd.commandId), cmd);
      if (cmd.prodKind === 'VIDS') {
        vidsSent += 1;
        // Immediately return usage limit (fatal abort) on the first Vids order
        setImmediate(async () => {
          await postOrderResult({ commandId: cmd.commandId, ok: false, rateLimited: true, error: 'You have reached your usage limit' });
        });
      } else if (cmd.prodKind === 'IMAGE') {
        setImmediate(async () => {
          await postOrderResult({ commandId: cmd.commandId, ok: true, dataUrl: `data:image/jpeg;base64,${fakeJpg.toString('base64')}` });
        });
      } else if (cmd.prodKind === 'REVIEW') {
        setImmediate(() => {
          handlers.handleRemoteResult({
            stageNumber: cmd.stageNumber,
            remoteCommandId: cmd.commandId,
            text: 'RESUMEN: imagen correcta.\nVEREDICTO: ✅',
          });
        });
      }
    },
    dropGeminiOrder: (id) => pending.delete(id),
    extensionSeenAgoMs: () => 500,
    ffmpegPath: () => 'ffmpeg',
    acquireVidsLane: (owner, o) => vidsLane.acquire(owner, o),
    vidsConcurrencyLimit: () => vidsLane.limit(),
    noteVidsSuccess: () => {
      vidsLane.noteSuccess();
    },
    noteVidsIssue: (reason) => {
      vidsLane.noteIssue(reason);
    },
  });

  try {
    const res = await handlers.runPovShots({
      tid: 'tid-vids-abort',
      docId: 'doc-prueba',
      outDir,
      stateFile: path.join(outDir, 'state.json'),
      person: '',
      refPrompt: '',
      engine: 'VIDS',
      own: { label: 'Viral Abort', about: 'Abort test' },
      shots: [
        { n: 1, seconds: 6, imagePrompt: 'S1', videoPrompt: 'S1' },
        { n: 2, seconds: 6, imagePrompt: 'S2', videoPrompt: 'S2' },
        { n: 3, seconds: 6, imagePrompt: 'S3', videoPrompt: 'S3' },
      ],
      cancelled: () => false,
      progress: () => {},
    });
    assert.equal(res.ok, false);
    assert.ok(vidsSent <= 2, `scene 3 must NOT be sent after fatal usage limit, got ${vidsSent}`);
    assert.equal(vidsLane.limit(), 1, 'usage limit must drop concurrency to 1');
    assert.equal(vidsLane.status().activeCount, 0, 'all Vids slots must be cleanly released after fatal abort');
    // Skeptic R2 #1: GET /api/gemini-prod/order-alive reports alive: false once cancelled
    const aliveFn = routes.get('GET /api/gemini-prod/order-alive');
    assert.ok(aliveFn, 'GET /api/gemini-prod/order-alive must be registered');
    let aliveBody: any = null;
    const resObj = { status: () => resObj, json: (b: any) => { aliveBody = b; return resObj; } };
    await aliveFn({ query: { commandId: 'cancelled-cmd-id' }, headers: {} }, resObj);
    assert.equal(aliveBody?.ok, true);
    assert.equal(aliveBody?.alive, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skeptic R2 #2: documentary VIDS review limit calls noteVidsIssue BEFORE giveUpOnLimit returns', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  const idx = src.indexOf('// Skeptic R2 #2: report Vids issue BEFORE giveUpOnLimit(rev) can return early!');
  assert.ok(idx > 0);
  const block = src.slice(idx, idx + 260);
  const issuePos = block.indexOf('deps.noteVidsIssue?.');
  const giveUpPos = block.indexOf('if (giveUpOnLimit(rev))');
  assert.ok(issuePos > 0 && giveUpPos > issuePos, 'noteVidsIssue must execute before giveUpOnLimit');
});

test('createVidsLaneController live disk switch: absent=1, adaptive=2->3->1 without restart, noteIssue stays at 1, switch back to 1 clamps immediately, rejects symlinks/corrupt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-switch-'));
  const switchFilePath = path.join(dir, 'vids-pool-adaptativo');
  const pending = new Map<string, any>();
  try {
    const lane = createVidsLaneController({
      pendingCommands: pending,
      switchFilePath,
      initialLimit: 1,
      maxLimit: 1,
      promoteAfterCleanStreak: 4,
    });

    // Absent file -> safe single mode (1)
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().mode, 'single');
    assert.equal(lane.status().switchPath, switchFilePath);

    // Enable adaptive via JSON without restart -> immediately 2 (max 3)
    fs.writeFileSync(switchFilePath, JSON.stringify({ mode: 'adaptive' }), 'utf8');
    assert.equal(lane.limit(), 2);
    assert.equal(lane.status().mode, 'adaptive');
    assert.equal(lane.status().maxLimit, 3);
    const s1 = lane.acquire('shot-1');
    const s2 = lane.acquire('shot-2');
    assert.equal(s1.ok && s2.ok, true);
    assert.equal(lane.acquire('shot-3').ok, false);
    s1.release?.();
    s2.release?.();

    // First failure drops to 1 and MUST stay at 1 even while switch file remains adaptive
    assert.equal(lane.noteIssue('beforeunload hang'), 1);
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().limit, 1);
    assert.equal(lane.status().mode, 'adaptive');
    const solo = lane.acquire('solo-after-demote');
    assert.equal(solo.ok, true);
    assert.equal(lane.acquire('blocked-after-demote').ok, false);
    solo.release?.();

    // 4 clean completions recover 1 -> 2, 4 more promote 2 -> 3
    for (let i = 0; i < 3; i++) assert.equal(lane.noteSuccess(), 1);
    assert.equal(lane.noteSuccess(), 2);
    for (let i = 0; i < 3; i++) assert.equal(lane.noteSuccess(), 2);
    assert.equal(lane.noteSuccess(), 3);

    // Switching back to single clamps immediately to 1 while active owners finish
    const active1 = lane.acquire('in-flight-1');
    const active2 = lane.acquire('in-flight-2');
    assert.equal(active1.ok && active2.ok, true);
    fs.writeFileSync(switchFilePath, JSON.stringify({ mode: 'single' }), 'utf8');
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().mode, 'single');
    assert.equal(lane.status().maxLimit, 1);
    assert.equal(lane.acquire('blocked-by-single').ok, false);
    active1.release?.();
    assert.equal(lane.acquire('still-blocked-by-active2').ok, false);
    active2.release?.();
    const afterDrain = lane.acquire('clean-single');
    assert.equal(afterDrain.ok, true);
    afterDrain.release?.();

    // Plain-text 'adaptive' works; corrupt JSON, >4KB, and symlink all fall back safely to 1
    fs.writeFileSync(switchFilePath, 'adaptive\n', 'utf8');
    assert.equal(lane.limit(), 2);
    fs.writeFileSync(switchFilePath, '{bad json', 'utf8');
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().mode, 'single');
    fs.writeFileSync(switchFilePath, 'a'.repeat(5000), 'utf8');
    assert.equal(lane.limit(), 1);
    const targetFile = path.join(dir, 'target.json');
    fs.writeFileSync(targetFile, JSON.stringify({ mode: 'adaptive' }), 'utf8');
    fs.unlinkSync(switchFilePath);
    fs.symlinkSync(targetFile, switchFilePath);
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().mode, 'single');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skeptic #1/#2/#3 on vids-pool-toggle: enabled:false wins, adaptive start capped at 2, transient read failure never erases safety demotion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-skeptic-'));
  const switchFilePath = path.join(dir, 'vids-pool-adaptativo');
  const pending = new Map<string, any>();
  try {
    const lane = createVidsLaneController({
      pendingCommands: pending,
      switchFilePath,
      initialLimit: 1,
      maxLimit: 1,
      promoteAfterCleanStreak: 4,
    });

    // Skeptic #1: contradictory {"mode":"adaptive","enabled":false} MUST stay at 1
    fs.writeFileSync(switchFilePath, JSON.stringify({ mode: 'adaptive', enabled: false }), 'utf8');
    assert.equal(lane.limit(), 1);
    assert.equal(lane.status().mode, 'single');

    // Skeptic #2: {"mode":"adaptive","initialLimit":3} MUST start at 2 (3 only after 4 clean completions)
    fs.writeFileSync(switchFilePath, JSON.stringify({ mode: 'adaptive', initialLimit: 3, maxLimit: 3 }), 'utf8');
    assert.equal(lane.limit(), 2);
    assert.equal(lane.status().initialLimit, 2);
    assert.equal(lane.status().maxLimit, 3);

    // Skeptic #3: after noteIssue -> 1, transient unreadable/deleted file followed by adaptive re-read MUST stay at 1
    assert.equal(lane.noteIssue('fallo de prueba'), 1);
    assert.equal(lane.limit(), 1);
    fs.unlinkSync(switchFilePath); // transient missing/unreadable
    assert.equal(lane.limit(), 1);
    fs.writeFileSync(switchFilePath, JSON.stringify({ mode: 'adaptive' }), 'utf8');
    assert.equal(lane.limit(), 1, 're-reading adaptive after transient error MUST NOT erase safety demotion');
    assert.equal(lane.status().mode, 'adaptive');
    // Only 4 clean completions recover 1 -> 2
    for (let i = 0; i < 3; i++) assert.equal(lane.noteSuccess(), 1);
    assert.equal(lane.noteSuccess(), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
