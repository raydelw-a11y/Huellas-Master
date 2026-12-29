import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerGeminiProductionRoutes, type PovRunSpec } from '../server/geminiProduction';
import { createThreeLaneDispatcher } from '../server/threeLaneDispatcher';

interface MockApp {
  routes: Map<string, (req: any, res: any) => any>;
  get: (p: string, fn: any) => void;
  post: (p: string, fn: any) => void;
  call: (method: 'GET' | 'POST', p: string, req?: { body?: any; query?: any }) => Promise<{ status: number; body: any }>;
}

function createMockApp(): MockApp {
  const routes = new Map<string, (req: any, res: any) => any>();
  return {
    routes,
    get(p: string, fn: any) {
      routes.set(`GET ${p}`, fn);
    },
    post(p: string, fn: any) {
      routes.set(`POST ${p}`, fn);
    },
    async call(method, p, req = {}) {
      const fn = routes.get(`${method} ${p}`);
      if (!fn) throw new Error(`Route not found: ${method} ${p}`);
      let status = 200;
      let body: any = null;
      const res = {
        status(s: number) {
          status = s;
          return res;
        },
        json(b: any) {
          body = b;
          return res;
        },
      };
      await fn({ body: req.body || {}, query: req.query || {}, headers: {} }, res);
      return { status, body };
    },
  };
}

function setupHarness(
  switchContent: string | null,
  opts: {
    geminiOrderGapMs?: number;
    acquireGeminiLane?: (owner: string, o?: { isAlive?: () => boolean; ownerPid?: number }) => { ok: boolean; busyReason?: string; release?: () => void };
  } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-three-lane-wire-'));
  const switchPath = path.join(dir, 'reparto-vias-activo');
  if (switchContent !== null) fs.writeFileSync(switchPath, switchContent);
  const docPruebaDir = path.join(dir, 'doc-prueba');
  const doc36Dir = path.join(dir, 'doc-36');
  fs.mkdirSync(path.join(docPruebaDir, '05_Clips_Video'), { recursive: true });
  fs.mkdirSync(path.join(doc36Dir, '05_Clips_Video'), { recursive: true });

  const docs = [
    {
      id: 'doc-prueba',
      title: 'Prueba',
      downloadFolderPath: docPruebaDir,
      clips: [
        {
          clipNumber: 1,
          imagePrompt: 'Cinematic historical harbor at dawn with wooden ships and sailors on the dock, 1883',
          videoPrompt: 'Slow dolly across the misty harbor as sailors pull ropes',
        },
      ],
    },
    {
      id: 'doc-36',
      title: 'Video 36',
      downloadFolderPath: doc36Dir,
      clips: [
        {
          clipNumber: 1,
          imagePrompt: 'Wide historical coastline of Krakatoa island smoking in the distance, 1883',
          videoPrompt: 'Slow push toward the smoking volcano across calm sea',
        },
      ],
    },
  ];

  const app = createMockApp();
  const disp = createThreeLaneDispatcher({ baseDir: dir, switchPath });
  const enqueued: Array<Record<string, any>> = [];
  const dropped: string[] = [];
  const onEnqueueListeners: Array<(cmd: Record<string, any>) => void> = [];

  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: dir,
    port: 4200,
    readDocumentaries: () => docs,
    resolveDocFolder: (d: any) => d.downloadFolderPath,
    enqueueGeminiOrder: (cmd) => {
      enqueued.push(cmd);
      for (const fn of [...onEnqueueListeners]) fn(cmd);
    },
    dropGeminiOrder: (id) => {
      dropped.push(id);
    },
    extensionSeenAgoMs: () => 500,
    ffmpegPath: () => 'ffmpeg',
    threeLaneSwitchPath: switchPath,
    acquireGeminiLane: opts.acquireGeminiLane || ((owner, o) => disp.lanes.gemini.acquire(owner, o)),
    geminiOrderGapMs: opts.geminiOrderGapMs ?? 0,
  });

  const waitForOrder = (pred: (cmd: Record<string, any>) => boolean, timeoutMs = 4000): Promise<Record<string, any>> => {
    const existing = enqueued.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for order')), timeoutMs);
      const listener = (cmd: Record<string, any>) => {
        if (pred(cmd)) {
          clearTimeout(timer);
          const idx = onEnqueueListeners.indexOf(listener);
          if (idx >= 0) onEnqueueListeners.splice(idx, 1);
          resolve(cmd);
        }
      };
      onEnqueueListeners.push(listener);
    });
  };

  const makePovSpec = (docId: string, tid: string, cancelledRef = { v: false }): PovRunSpec => {
    const outDir = path.join(dir, `pov-${tid}`);
    fs.mkdirSync(outDir, { recursive: true });
    return {
      tid,
      docId,
      outDir,
      stateFile: path.join(outDir, 'state.json'),
      person: '',
      refPrompt: '',
      shots: [
        {
          n: 1,
          seconds: 5,
          imagePrompt: 'Dramatic volcanic ash cloud rising over dark ocean waves at twilight, 1883',
          videoPrompt: 'Slow camera drift over dark waves as ash falls',
        },
      ],
      own: { label: 'Viral Prueba', about: 'Krakatoa 1883' },
      engine: 'GEMINI',
      cancelled: () => cancelledRef.v,
      progress: () => {},
    };
  };

  const waitIdle = async () => {
    const deadline = Date.now() + 2000;
    while (handlers.anyRunning() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const cleanup = async () => {
    await waitIdle();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, switchPath, app, disp, handlers, enqueued, dropped, waitForOrder, makePovSpec, cleanup };
}

test('Hoja 1 Entrega A: con interruptor APAGADO, documental y corto 9:16 se bloquean mutuamente (rollback intacto)', async () => {
  const h = setupHarness(null);
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-prueba', engine: 'GEMINI' } });
    const startRes = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-prueba', scope: 'clips' } });
    assert.equal(startRes.status, 200);
    await h.waitForOrder((c) => c.docId === 'doc-prueba');

    // While doc is running and switch is OFF, short MUST be rejected
    const povRes = await h.handlers.runPovShots(h.makePovSpec('doc-prueba', 'tid-off-1'));
    assert.equal(povRes.ok, false);
    assert.match(String(povRes.error || ''), /documental está usando Gemini/i);

    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-prueba' } });
  } finally {
    await h.cleanup();
  }
});

test('Hoja 1 Entrega A: con interruptor en «Prueba», doc Prueba + corto Prueba 9:16 corren en paralelo y Video 36 sigue bloqueado', async () => {
  const h = setupHarness('prueba');
  const cancelShort = { v: false };
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-prueba', engine: 'GEMINI' } });
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-36', engine: 'GEMINI' } });

    // Start short on Prueba
    const povPromise = h.handlers.runPovShots(h.makePovSpec('doc-prueba', 'tid-prueba-1', cancelShort));
    const povOrder = await h.waitForOrder((c) => c.ownerTag === 'pov:tid-prueba-1');
    assert.ok(povOrder.commandId);
    assert.equal(h.handlers.liveLaneState().povActiveTid, 'tid-prueba-1');

    // Video 36 is NOT allowed in prueba_only -> MUST still 409!
    const doc36Res = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-36', scope: 'clips' } });
    assert.equal(doc36Res.status, 409);

    // Documentary Prueba IS allowed -> starts cleanly alongside the short (NO 409!)
    const docPruebaRes = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-prueba', scope: 'clips' } });
    assert.equal(docPruebaRes.status, 200);
    assert.equal(h.handlers.liveLaneState().activeDocId, 'doc-prueba');
    assert.equal(h.handlers.liveLaneState().povActiveTid, 'tid-prueba-1');

    // Gemini media lane MUST serialize: doc's IMAGE order waits until short's IMAGE order releases!
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      h.enqueued.some((c) => c.ownerTag === 'doc:doc-prueba'),
      false,
      'doc IMAGE must wait on gemini media lane while short IMAGE holds it'
    );

    // Stopping ONLY the short cancels ONLY the short's order; the documentary immediately takes the gemini lane!
    cancelShort.v = true;
    h.handlers.stopPovShots('tid-prueba-1');
    const povDone = await povPromise;
    assert.equal(povDone.ok, false);

    const docOrder = await h.waitForOrder((c) => c.ownerTag === 'doc:doc-prueba');
    assert.ok(docOrder.commandId);
    assert.equal(h.handlers.liveLaneState().activeDocId, 'doc-prueba');

    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-prueba' } });
  } finally {
    await h.cleanup();
  }
});

test('Hoja 1 Entrega A: apagar interruptor a mitad de vuelo no corta los trabajos activos (drenado limpio) y espaciado de 5 s aplica a Gemini web', async () => {
  const h = setupHarness(JSON.stringify({ enabled: true, allowAll: true }), { geminiOrderGapMs: 120 });
  const cancelShort = { v: false };
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-36', engine: 'GEMINI' } });
    const startDoc = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-36', scope: 'clips' } });
    assert.equal(startDoc.status, 200);
    const firstOrder = await h.waitForOrder((c) => c.ownerTag === 'doc:doc-36');
    const t1 = Number(firstOrder.createdAt);

    // Start short on Prueba in parallel
    const povPromise = h.handlers.runPovShots(h.makePovSpec('doc-prueba', 'tid-drain-1', cancelShort));
    assert.equal(h.handlers.liveLaneState().activeDocId, 'doc-36');
    assert.equal(h.handlers.liveLaneState().povActiveTid, 'tid-drain-1');

    // Turn switch OFF mid-flight -> NEITHER is aborted!
    fs.writeFileSync(h.switchPath, 'off');
    assert.equal(h.handlers.liveLaneState().activeDocId, 'doc-36');
    assert.equal(h.handlers.liveLaneState().povActiveTid, 'tid-drain-1');

    // Stop doc -> short acquires gemini lane after the configured gap (>= 100 ms)
    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-36' } });
    const secondOrder = await h.waitForOrder((c) => c.ownerTag === 'pov:tid-drain-1');
    const t2 = Number(secondOrder.createdAt);
    assert.ok(t2 - t1 >= 100, `expected Gemini dispatch gap >= 100ms, got ${t2 - t1}ms`);

    cancelShort.v = true;
    h.handlers.stopPovShots('tid-drain-1');
    await povPromise;
  } finally {
    await h.cleanup();
  }
});

test('Hoja 1 Entrega A Skeptic #1: con interruptor APAGADO no aplica nueva espera de 5 s ni reserva candado gemini', async () => {
  // Use a large gap (5000ms) with switch OFF -> must NOT wait 5s and must NOT hold gemini lane!
  const h = setupHarness(null, { geminiOrderGapMs: 5000 });
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-prueba', engine: 'GEMINI' } });
    const t0 = Date.now();
    const startRes = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-prueba', scope: 'clips' } });
    assert.equal(startRes.status, 200);
    await h.waitForOrder((c) => c.ownerTag === 'doc:doc-prueba');
    assert.ok(Date.now() - t0 < 1000, 'switch OFF must not incur new 5s delay');
    assert.equal(h.disp.lanes.gemini.activeOwner(), null, 'switch OFF must not reserve gemini lane');
    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-prueba' } });
  } finally {
    await h.cleanup();
  }
});

test('Hoja 1 Entrega A Skeptic #2: «Parar» cancela de inmediato un corto esperando turno en Gemini sin esperar al documental', async () => {
  const h = setupHarness(JSON.stringify({ enabled: true, allowAll: true }));
  const cancelShort = { v: false };
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-36', engine: 'GEMINI' } });
    const startDoc = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-36', scope: 'clips' } });
    assert.equal(startDoc.status, 200);
    await h.waitForOrder((c) => c.ownerTag === 'doc:doc-36');

    // Short enters queue behind doc on gemini lane
    const povPromise = h.handlers.runPovShots(h.makePovSpec('doc-prueba', 'tid-cancel-waiter', cancelShort));
    await new Promise((r) => setTimeout(r, 30));

    // Cancel short WHILE doc still holds the gemini lane -> short MUST exit immediately (< 300ms)!
    const tCancel = Date.now();
    cancelShort.v = true;
    h.handlers.stopPovShots('tid-cancel-waiter');
    const povRes = await povPromise;
    assert.equal(povRes.ok, false);
    assert.ok(Date.now() - tCancel < 300, `expected immediate cancel of queued waiter, took ${Date.now() - tCancel}ms`);
    // Doc is still alive and unaffected
    assert.equal(h.handlers.liveLaneState().activeDocId, 'doc-36');

    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-36' } });
  } finally {
    await h.cleanup();
  }
});

test('Hoja 1 Entrega A Skeptic R2: si acquireGeminiLane lanza, retira ese pedido como cancelado y no traba al siguiente', async () => {
  const seenOwners: string[] = [];
  const h = setupHarness(JSON.stringify({ enabled: true, allowAll: true }), {
    acquireGeminiLane: (owner) => {
      seenOwners.push(owner);
      if (owner.startsWith('pov:')) throw new Error('simulated_lane_error');
      return { ok: true, release: () => {} };
    },
  });
  const cancelShort = { v: false };
  try {
    await h.app.call('POST', '/api/gemini-prod/engine', { body: { docId: 'doc-36', engine: 'GEMINI' } });
    // First caller (short) hits throwing acquireGeminiLane -> removed cleanly as cancelled without wedging queue
    const povRes = await h.handlers.runPovShots(h.makePovSpec('doc-prueba', 'tid-throw-1', cancelShort));
    assert.equal(povRes.ok, true); // runPovShots finishes cleanly with failed shot, never hangs
    assert.ok(seenOwners.some((o) => o.startsWith('pov:')), 'short must have attempted acquireGeminiLane');

    // Next caller (doc) MUST proceed cleanly without being wedged!
    const startDoc = await h.app.call('POST', '/api/gemini-prod/start', { body: { docId: 'doc-36', scope: 'clips' } });
    assert.equal(startDoc.status, 200);
    const docOrder = await h.waitForOrder((c) => c.ownerTag === 'doc:doc-36');
    assert.ok(docOrder.commandId);
    assert.ok(seenOwners.some((o) => o.startsWith('doc:')), 'doc must acquire gemini lane right after throwing waiter');

    await h.app.call('POST', '/api/gemini-prod/stop', { body: { docId: 'doc-36' } });
  } finally {
    await h.cleanup();
  }
});
