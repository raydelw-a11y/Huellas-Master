import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  createThreeLaneDispatcher,
  findInFlightOrder,
  pairDownloadToOrder,
  readJournalEntry,
  recordOrderBeforeSend,
  computeOrderFingerprint,
} from '../server/threeLaneDispatcher';
import { registerGeminiProductionRoutes } from '../server/geminiProduction';
import { createVidsLaneController } from '../server/vidsLaneLock';

function makeFakeMp4(tag = 'test-mp4'): Buffer {
  // >= 260 KB with valid ftyp box header so video validation accepts it
  const head = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp
    0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00, // mp42
    0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d, // mp42isom
  ]);
  const tagBuf = Buffer.from(tag, 'utf8');
  const pad = Buffer.alloc(280 * 1024, 0x11);
  tagBuf.copy(pad, 0);
  return Buffer.concat([head, pad]);
}

function makeFakeJpeg(seed = 0x22): Buffer {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const body = Buffer.alloc(30 * 1024, seed);
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([head, body, tail]);
}

function setupDocFixture(root: string, docId: string, opts: { isPeople?: boolean; prompt?: string } = {}) {
  const docFolder = path.join(root, 'doc-folder');
  const clipsDir = path.join(docFolder, '05_Clips_Video');
  const refsDir = path.join(docFolder, '02_Referencias');
  fs.mkdirSync(clipsDir, { recursive: true });
  fs.mkdirSync(refsDir, { recursive: true });

  const imgBytes = makeFakeJpeg(0x33);
  const imgName = '01_Imagen_Inicial_Puerto_1883.jpg';
  const imgPath = path.join(clipsDir, imgName);
  fs.writeFileSync(imgPath, imgBytes);
  const startFrameHash = crypto.createHash('sha256').update(imgBytes).digest('hex').slice(0, 24);

  const prompt =
    opts.prompt ||
    (opts.isPeople
      ? '@Capitan_Rojas looks out over the wooden pier at dawn, slow dolly.'
      : 'Wide cinematic shot of an empty misty harbor at dawn, slow camera drift.');

  const doc = {
    id: docId,
    title: 'Prueba',
    topic: 'Prueba',
    downloadFolderPath: docFolder,
    references: opts.isPeople
      ? [{ tag: '@Capitan_Rojas', category: 'persona', description: 'Captain in 1883 coat' }]
      : [],
    clips: [
      {
        clipNumber: 1,
        imagePrompt: prompt,
        videoPrompt: prompt,
      },
    ],
  };

  return { docFolder, clipsDir, imgPath, imgName, startFrameHash, prompt, doc };
}

test('Entrega B unit: liveBridge recovers downloaded_pending_save, supersedes on fingerprint change, and fails closed on uncertain/CAPTCHA', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-deliv-b-unit-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, JSON.stringify({ enabled: true, allowedDocs: ['doc-prueba-1'] }));
    const disp = createThreeLaneDispatcher({ baseDir: tmp, switchPath });
    const bridge = disp.liveBridge;

    assert.equal(bridge.isEnabledForDoc('doc-prueba-1', 'Prueba'), true);
    assert.equal(bridge.isEnabledForDoc('doc-other', 'Otro'), false);

    // 1. Record sent -> downloaded -> recover on next beforeSend
    const p1 = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 5,
      lane: 'gemini',
      prompt: 'Empty misty canyon at sunrise',
      imagePrompt: 'Empty misty canyon at sunrise',
      startFrameHash: 'hash-aaa',
      isPeopleClip: false,
    });
    assert.equal(p1.action, 'proceed');
    if (p1.action !== 'proceed') throw new Error('expected proceed');

    const mp4 = makeFakeMp4('clip5-v1');
    const paired = bridge.recordDownloaded(p1.orderId, '05_Canyon.mp4', mp4);
    assert.equal(paired.ok, true);
    bridge.releaseActiveOrder(p1.orderId);
    assert.equal(disp.activeCount(), 0);

    // Same fingerprint -> recover_saved!
    const rec = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 5,
      lane: 'gemini',
      prompt: 'Empty misty canyon at sunrise',
      imagePrompt: 'Empty misty canyon at sunrise',
      startFrameHash: 'hash-aaa',
      isPeopleClip: false,
    });
    assert.equal(rec.action, 'recover_saved');
    if (rec.action !== 'recover_saved') throw new Error('expected recover_saved');
    assert.equal(rec.orderId, p1.orderId);
    bridge.recordCompleted(rec.orderId, rec.savedPath, rec.sha256, { recovered: true });
    assert.equal(bridge.telemetry().recoveredCount, 1);

    // 2. Changed fingerprint supersedes stale downloaded_pending_save
    const p2 = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 6,
      lane: 'vids',
      prompt: 'Old scene prompt',
      imagePrompt: 'Old scene prompt',
      startFrameHash: 'hash-old',
      isPeopleClip: false,
    });
    assert.equal(p2.action, 'proceed');
    if (p2.action !== 'proceed') throw new Error('expected proceed');
    bridge.recordDownloaded(p2.orderId, '06_Old.mp4', makeFakeMp4('clip6-old'));
    bridge.releaseActiveOrder(p2.orderId);

    const p2New = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 6,
      lane: 'vids',
      prompt: 'Brand new scene prompt',
      imagePrompt: 'Brand new scene prompt',
      startFrameHash: 'hash-new',
      isPeopleClip: false,
    });
    assert.equal(p2New.action, 'proceed');
    assert.equal(readJournalEntry(disp.journalDir, p2.orderId)?.status, 'superseded');

    // 3. Uncertain timeout leaves journal in 'sent' and blocks blind duplicate
    if (p2New.action !== 'proceed') throw new Error('expected proceed');
    const unc = bridge.recordFailure(p2New.orderId, { error: 'Gemini no terminó en 12 minutos.' });
    assert.equal(unc.disposition, 'uncertain');
    assert.equal(unc.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, p2New.orderId)?.status, 'sent');

    const dupGuard = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 6,
      lane: 'vids',
      prompt: 'Brand new scene prompt',
      imagePrompt: 'Brand new scene prompt',
      startFrameHash: 'hash-new',
      isPeopleClip: false,
    });
    assert.equal(dupGuard.action, 'needs_help');

    // 4. CAPTCHA leaves journal in 'sent' and never fails over
    const p3 = bridge.beforeSend({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 7,
      lane: 'gemini',
      prompt: 'Calm river at dusk',
      imagePrompt: 'Calm river at dusk',
      startFrameHash: 'hash-7',
      isPeopleClip: false,
    });
    assert.equal(p3.action, 'proceed');
    if (p3.action !== 'proceed') throw new Error('expected proceed');
    const cap = bridge.recordFailure(p3.orderId, { error: 'Please complete reCAPTCHA to continue' });
    assert.equal(cap.disposition, 'captcha_or_login');
    assert.equal(cap.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, p3.orderId)?.status, 'sent');

    // 5. People clip never fails over
    const peopleFail = bridge.chooseLiveFailover({
      docId: 'doc-prueba-1',
      docTitle: 'Prueba',
      clipNumber: 8,
      currentLane: 'gemini',
      isPeopleClip: true,
      rateLimited: true,
      geminiRetriesUsed: 1,
      triedLanes: new Set(),
      vidsBusy: false,
      geminiBusy: false,
      reason: 'limit',
    });
    assert.equal(peopleFail.action, 'stop');
    assert.equal(bridge.telemetry().failoverCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Entrega B E2E: non-people clip retries once in Gemini, then auto-fails over to Vids (freshDoc: true, 0 cr) and records telemetry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-deliv-b-e2e-failover-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, JSON.stringify({ enabled: true, allowedDocs: ['doc-prueba-b1'] }));
    const disp = createThreeLaneDispatcher({ baseDir: tmp, switchPath });
    const fixture = setupDocFixture(tmp, 'doc-prueba-b1', { isPeople: false });
    const pending = new Map<string, any>();
    const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.post('/api/flow/save-asset-to-folder', (req, res) => {
      const { folderPath, subFolder, fileName, dataUrl } = req.body || {};
      const dir = path.join(String(folderPath || fixture.docFolder), String(subFolder || '05_Clips_Video'));
      fs.mkdirSync(dir, { recursive: true });
      const base = String(fileName || 'clip').replace(/\.(mp4|jpg|jpeg|png|webp)$/i, '');
      const outName = `${base}.mp4`;
      const comma = String(dataUrl || '').indexOf(',');
      const buf = comma > 0 ? Buffer.from(String(dataUrl).slice(comma + 1), 'base64') : Buffer.alloc(0);
      fs.writeFileSync(path.join(dir, outName), buf);
      res.json({ ok: true, fileName: outName });
    });

    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    const dispatched: Array<{ prodKind: string; vidsOrder?: boolean; freshDoc?: boolean; vidsDocUrl?: string }> = [];
    let geminiVideoCalls = 0;
    const mp4DataUrl = `data:video/mp4;base64,${makeFakeMp4('vids-failover-ok').toString('base64')}`;

    const handlers = registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data'),
      port,
      readDocumentaries: () => [fixture.doc],
      resolveDocFolder: () => fixture.docFolder,
      threeLaneSwitchPath: switchPath,
      threeLaneBridge: disp.liveBridge,
      acquireGeminiLane: (owner, opts) => disp.lanes.gemini.acquire(owner, opts),
      acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
      externalVidsBusyReason: () => vidsLane.busyReason(),
      extensionSeenAgoMs: () => 1000,
      ffmpegPath: () => 'ffmpeg',
      geminiOrderGapMs: 0,
      enqueueGeminiOrder: (cmd: any) => {
        pending.set(String(cmd.commandId), cmd);
        dispatched.push({
          prodKind: String(cmd.prodKind || ''),
          vidsOrder: Boolean(cmd.vidsOrder),
          freshDoc: Boolean(cmd.freshDoc),
          vidsDocUrl: String(cmd.vidsDocUrl || ''),
        });
        setImmediate(() => {
          const payload =
            cmd.prodKind === 'VIDEO' && !cmd.vidsOrder
              ? {
                  commandId: String(cmd.commandId),
                  ok: false,
                  error: `Error interno de Gemini #${++geminiVideoCalls}`,
                }
              : cmd.vidsOrder
                ? {
                    commandId: String(cmd.commandId),
                    ok: true,
                    dataUrl: mp4DataUrl,
                  }
                : null;
          if (payload) {
            fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }).catch(() => {});
          }
        });
      },
      dropGeminiOrder: (id) => pending.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-b1', engine: 'GEMINI' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-b1',
          scope: 'clips',
          onlyClips: [1],
          engine: 'GEMINI',
          review: false,
          imageCheck: false,
        }),
      });
      const startBody = await startRes.json(); assert.equal(startRes.status, 200, JSON.stringify(startBody));

      // Poll until job finishes
      let job: any = null;
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=doc-prueba-b1`).then((r) => r.json());
        job = st;
        if (job && job.running === false) break;
      }

      assert.equal(job?.running, false);
      assert.equal(geminiVideoCalls, 2, 'Gemini must get 1 unique retry (2 calls total) before failover');
      const vidsCalls = dispatched.filter((d) => d.vidsOrder);
      assert.equal(vidsCalls.length, 1, 'must fail over automatically to Vids');
      assert.equal(vidsCalls[0].freshDoc, true, 'failover to Vids must use freshDoc: true');
      assert.equal(vidsCalls[0].vidsDocUrl, '', 'failover to Vids must not reuse an old Vids doc');
      assert.equal(disp.liveBridge.telemetry().failoverCount, 1);
      assert.equal(disp.liveBridge.telemetry().lastFailover?.from, 'gemini');
      assert.equal(disp.liveBridge.telemetry().lastFailover?.to, 'vids');
      assert.equal(disp.activeCount(), 0);
      assert.equal(findInFlightOrder(disp.journalDir, 'doc-prueba-b1', 1), null);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Entrega B E2E: live run recovers downloaded_pending_save MP4 at 0 engine calls and marks completed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-deliv-b-e2e-recover-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, JSON.stringify({ enabled: true, allowedDocs: ['doc-prueba-b2'] }));
    const disp = createThreeLaneDispatcher({ baseDir: tmp, switchPath });
    const fixture = setupDocFixture(tmp, 'doc-prueba-b2', { isPeople: false });

    // Pre-seed a downloaded_pending_save journal entry matching clip 1's exact fingerprint
    const fp = computeOrderFingerprint({
      docId: 'doc-prueba-b2',
      docTitle: 'Prueba',
      clipNumber: 1,
      prompt: fixture.prompt,
      imagePrompt: fixture.prompt,
      startFrameHash: fixture.startFrameHash,
      isPeopleClip: false,
    });
    const orderId = 'live-vids-seeded-recovery';
    const dlDir = path.join(tmp, 'lane-downloads', 'vids', 'doc-prueba-b2_clip1', orderId);
    recordOrderBeforeSend(disp.journalDir, {
      orderId,
      docId: 'doc-prueba-b2',
      clipNumber: 1,
      orderFingerprint: fp,
      lane: 'vids',
      status: 'sent',
      sentAt: Date.now() - 10_000,
      downloadDir: dlDir,
    });
    const paired = pairDownloadToOrder(disp.journalDir, {
      orderId,
      fileName: '01_Puerto_1883.mp4',
      bytes: makeFakeMp4('recovered-from-disk'),
    });
    assert.equal(paired.ok, true);

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.post('/api/flow/save-asset-to-folder', (req, res) => {
      const { folderPath, subFolder, fileName, dataUrl } = req.body || {};
      const dir = path.join(String(folderPath || fixture.docFolder), String(subFolder || '05_Clips_Video'));
      fs.mkdirSync(dir, { recursive: true });
      const base = String(fileName || 'clip').replace(/\.(mp4|jpg|jpeg|png|webp)$/i, '');
      const outName = `${base}.mp4`;
      const comma = String(dataUrl || '').indexOf(',');
      const buf = comma > 0 ? Buffer.from(String(dataUrl).slice(comma + 1), 'base64') : Buffer.alloc(0);
      fs.writeFileSync(path.join(dir, outName), buf);
      res.json({ ok: true, fileName: outName });
    });

    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    let engineCalls = 0;

    registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data'),
      port,
      readDocumentaries: () => [fixture.doc],
      resolveDocFolder: () => fixture.docFolder,
      threeLaneSwitchPath: switchPath,
      threeLaneBridge: disp.liveBridge,
      acquireGeminiLane: (owner, opts) => disp.lanes.gemini.acquire(owner, opts),
      extensionSeenAgoMs: () => 1000,
      ffmpegPath: () => 'ffmpeg',
      dropGeminiOrder: () => {},
      geminiOrderGapMs: 0,
      enqueueGeminiOrder: () => {
        engineCalls += 1;
      },
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-b2', engine: 'GEMINI' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-b2',
          scope: 'clips',
          onlyClips: [1],
          engine: 'GEMINI',
          review: false,
          imageCheck: false,
        }),
      });
      const startBody = await startRes.json(); assert.equal(startRes.status, 200, JSON.stringify(startBody));

      let job: any = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=doc-prueba-b2`).then((r) => r.json());
        job = st;
        if (job && job.running === false) break;
      }

      assert.equal(job?.running, false);
      assert.equal(engineCalls, 0, 'recovery must NOT call Gemini or Vids again');
      assert.equal(disp.liveBridge.telemetry().recoveredCount, 1);
      assert.equal(readJournalEntry(disp.journalDir, orderId)?.status, 'completed');
      const savedVideos = fs.readdirSync(fixture.clipsDir).filter((f) => f.endsWith('.mp4'));
      assert.equal(savedVideos.length, 1);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
