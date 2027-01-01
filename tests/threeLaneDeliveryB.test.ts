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
      referenceHashes: [{ role: 'durationSec', hash: '10' }],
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

test('Entrega B Skeptic #1-#5: fail-closed unknown/Spanish CAPTCHA, referenceHashes supersede, people Vids-limit guard, and switch-off cancels failover', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-deliv-b-skeptic-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, JSON.stringify({ enabled: true, allowedDocs: ['doc-prueba-sk1', 'doc-prueba-sk2'] }));
    const disp = createThreeLaneDispatcher({ baseDir: tmp, switchPath });
    const bridge = disp.liveBridge;

    // Skeptic #1a: Spanish human verification stays in 'sent' and never fails over
    const o1 = bridge.beforeSend({
      docId: 'doc-prueba-sk1',
      docTitle: 'Prueba',
      clipNumber: 11,
      lane: 'gemini',
      prompt: 'Quiet desert road at dawn',
      startFrameHash: 'h11',
      isPeopleClip: false,
    });
    assert.equal(o1.action, 'proceed');
    if (o1.action !== 'proceed') throw new Error('expected proceed');
    const rEs = bridge.recordFailure(o1.orderId, { error: 'Verifica que eres humano para continuar' });
    assert.equal(rEs.disposition, 'captcha_or_login');
    assert.equal(rEs.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, o1.orderId)?.status, 'sent');

    // Skeptic #1b: "Target closed" and arbitrary unknown error stay in 'sent' (fail-closed by default)
    const o2 = bridge.beforeSend({
      docId: 'doc-prueba-sk1',
      docTitle: 'Prueba',
      clipNumber: 12,
      lane: 'gemini',
      prompt: 'Quiet mountain lake at dawn',
      startFrameHash: 'h12',
      isPeopleClip: false,
    });
    assert.equal(o2.action, 'proceed');
    if (o2.action !== 'proceed') throw new Error('expected proceed');
    const rTarget = bridge.recordFailure(o2.orderId, { error: 'Protocol error: Target closed.' });
    assert.equal(rTarget.disposition, 'uncertain');
    assert.equal(rTarget.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, o2.orderId)?.status, 'sent');

    const o3 = bridge.beforeSend({
      docId: 'doc-prueba-sk1',
      docTitle: 'Prueba',
      clipNumber: 13,
      lane: 'gemini',
      prompt: 'Quiet lighthouse at dawn',
      startFrameHash: 'h13',
      isPeopleClip: false,
    });
    assert.equal(o3.action, 'proceed');
    if (o3.action !== 'proceed') throw new Error('expected proceed');
    const rUnk = bridge.recordFailure(o3.orderId, { error: 'Unexpected opaque response from browser' });
    assert.equal(rUnk.disposition, 'uncertain');
    assert.equal(rUnk.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, o3.orderId)?.status, 'sent');

    // Skeptic #2: changing a reference hash supersedes pending download even when prompt & startFrameHash match
    const o4 = bridge.beforeSend({
      docId: 'doc-prueba-sk1',
      docTitle: 'Prueba',
      clipNumber: 14,
      lane: 'gemini',
      prompt: '@Capitan_Rojas on deck',
      startFrameHash: 'same-img',
      referenceHashes: [{ role: '0:@Capitan_Rojas', hash: 'ref-v1' }, { role: 'durationSec', hash: '10' }],
      isPeopleClip: true,
    });
    assert.equal(o4.action, 'proceed');
    if (o4.action !== 'proceed') throw new Error('expected proceed');
    bridge.recordDownloaded(o4.orderId, '14_Deck.mp4', makeFakeMp4('old-ref'));
    bridge.releaseActiveOrder(o4.orderId);

    const o4AfterRefChange = bridge.beforeSend({
      docId: 'doc-prueba-sk1',
      docTitle: 'Prueba',
      clipNumber: 14,
      lane: 'gemini',
      prompt: '@Capitan_Rojas on deck',
      startFrameHash: 'same-img',
      referenceHashes: [{ role: '0:@Capitan_Rojas', hash: 'ref-v2-changed' }, { role: 'durationSec', hash: '10' }],
      isPeopleClip: true,
    });
    assert.equal(o4AfterRefChange.action, 'proceed', 'changed reference sheet must NOT recover old MP4');
    assert.equal(readJournalEntry(disp.journalDir, o4.orderId)?.status, 'superseded');
    if (o4AfterRefChange.action === 'proceed') {
      bridge.recordFailure(o4AfterRefChange.orderId, { cancelledBeforeSend: true });
      assert.equal(readJournalEntry(disp.journalDir, o4AfterRefChange.orderId)?.status, 'failed');
    }

    // Skeptic #4 E2E: people clip hitting Vids usage limit NEVER jumps to Gemini
    const fixturePeople = setupDocFixture(tmp, 'doc-prueba-sk1', { isPeople: true });
    const pending = new Map<string, any>();
    const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const calls: Array<{ prodKind: string; vidsOrder: boolean }> = [];

    registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data-sk1'),
      port,
      readDocumentaries: () => [fixturePeople.doc],
      resolveDocFolder: () => fixturePeople.docFolder,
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
        calls.push({ prodKind: String(cmd.prodKind || ''), vidsOrder: Boolean(cmd.vidsOrder) });
        setImmediate(() => {
          fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              commandId: String(cmd.commandId),
              ok: false,
              limit: true,
              error: 'Vids llegó a su límite diario de uso.',
            }),
          }).catch(() => {});
        });
      },
      dropGeminiOrder: (id) => pending.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-sk1', engine: 'VIDS' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-sk1',
          scope: 'clips',
          onlyClips: [1],
          review: false,
          imageCheck: false,
        }),
      });
      assert.equal(startRes.status, 200);
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=doc-prueba-sk1`).then((r) => r.json());
        if (st && st.running === false) break;
      }
      assert.equal(calls.filter((c) => c.vidsOrder).length, 1);
      assert.equal(calls.filter((c) => !c.vidsOrder && c.prodKind === 'VIDEO').length, 0, 'people clip must NEVER jump to Gemini on Vids limit');
    } finally {
      await new Promise((r) => server.close(r));
    }

    // Skeptic #5 E2E: turning off switch right after Gemini selects failover cancels Vids
    const fixtureSw = setupDocFixture(tmp, 'doc-prueba-sk2', { isPeople: false });
    const pending2 = new Map<string, any>();
    const vidsLane2 = createVidsLaneController({ pendingCommands: pending2, initialLimit: 1, maxLimit: 1 });
    const app2 = express();
    app2.use(express.json({ limit: '50mb' }));
    const server2 = await new Promise<any>((resolve) => {
      const s = app2.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port2 = server2.address().port;
    const calls2: Array<{ prodKind: string; vidsOrder: boolean }> = [];
    let gCount = 0;

    registerGeminiProductionRoutes(app2, {
      dataDir: path.join(tmp, 'data-sk2'),
      port: port2,
      readDocumentaries: () => [fixtureSw.doc],
      resolveDocFolder: () => fixtureSw.docFolder,
      threeLaneSwitchPath: switchPath,
      threeLaneBridge: disp.liveBridge,
      acquireGeminiLane: (owner, opts) => disp.lanes.gemini.acquire(owner, opts),
      acquireVidsLane: (owner, opts) => vidsLane2.acquire(owner, opts),
      externalVidsBusyReason: () => vidsLane2.busyReason(),
      extensionSeenAgoMs: () => 1000,
      ffmpegPath: () => 'ffmpeg',
      geminiOrderGapMs: 0,
      enqueueGeminiOrder: (cmd: any) => {
        pending2.set(String(cmd.commandId), cmd);
        calls2.push({ prodKind: String(cmd.prodKind || ''), vidsOrder: Boolean(cmd.vidsOrder) });
        setImmediate(() => {
          gCount += 1;
          if (gCount === 2) {
            // Turn switch OFF right as Gemini fails the 2nd time so overrideFreeLane='vids' must be invalidated!
            fs.writeFileSync(switchPath, JSON.stringify({ enabled: false }));
          }
          fetch(`http://127.0.0.1:${port2}/api/gemini-prod/order-result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              commandId: String(cmd.commandId),
              ok: false,
              limit: gCount >= 3,
              error: gCount >= 3 ? 'Gemini llegó a su límite diario.' : `Error interno de Gemini #${gCount}`,
            }),
          }).catch(() => {});
        });
      },
      dropGeminiOrder: (id) => pending2.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port2}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-sk2', engine: 'GEMINI' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port2}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-sk2',
          scope: 'clips',
          onlyClips: [1],
          review: false,
          imageCheck: false,
        }),
      });
      assert.equal(startRes.status, 200);
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port2}/api/gemini-prod/status?docId=doc-prueba-sk2`).then((r) => r.json());
        if (st && st.running === false) break;
        if (gCount >= 2 && i >= 15) {
          await fetch(`http://127.0.0.1:${port2}/api/gemini-prod/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docId: 'doc-prueba-sk2' }),
          }).catch(() => {});
        }
      }
      assert.equal(calls2.filter((c) => c.vidsOrder).length, 0, 'turning switch OFF must cancel failover to Vids');
    } finally {
      await fetch(`http://127.0.0.1:${port2}/api/gemini-prod/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-sk2' }),
      }).catch(() => {});
      await new Promise((r) => server2.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Entrega B Skeptic R2 #1-#4: download HTTP 502 stays pending, and Clip 2 with people never enters Gemini after Clip 1 sets vidsOff', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-deliv-b-r2-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, JSON.stringify({ enabled: true, allowedDocs: ['doc-prueba-r2'] }));
    const disp = createThreeLaneDispatcher({ baseDir: tmp, switchPath });
    const bridge = disp.liveBridge;

    // R2 #1: Download HTTP 502 stays 'sent' (uncertain, never retries/fails over)
    const oDl = bridge.beforeSend({
      docId: 'doc-prueba-r2',
      docTitle: 'Prueba',
      clipNumber: 9,
      lane: 'gemini',
      prompt: 'Empty wooden bridge at dusk',
      startFrameHash: 'h9',
      isPeopleClip: false,
    });
    assert.equal(oDl.action, 'proceed');
    if (oDl.action !== 'proceed') throw new Error('expected proceed');
    const rDl = bridge.recordFailure(oDl.orderId, { error: 'Error al descargar el vídeo: HTTP 502' });
    assert.equal(rDl.disposition, 'uncertain');
    assert.equal(rDl.canFailover, false);
    assert.equal(readJournalEntry(disp.journalDir, oDl.orderId)?.status, 'sent');

    // R2 #2: Clip 1 (no people) hits Vids limit -> sets vidsOff & jumps to Gemini; Clip 2 (WITH people) MUST NOT enter Gemini
    const docFolder = path.join(tmp, 'doc-r2');
    const clipsDir = path.join(docFolder, '05_Clips_Video');
    const refsDir = path.join(docFolder, '02_Referencias');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(clipsDir, '01_Imagen_Inicial_Puerto.jpg'), makeFakeJpeg(0x41));
    fs.writeFileSync(path.join(clipsDir, '02_Imagen_Inicial_Capitan.jpg'), makeFakeJpeg(0x42));

    const doc = {
      id: 'doc-prueba-r2',
      title: 'Prueba',
      topic: 'Prueba',
      downloadFolderPath: docFolder,
      references: [{ tag: '@Capitan_Rojas', category: 'persona', description: 'Captain in 1883 coat' }],
      clips: [
        {
          clipNumber: 1,
          imagePrompt: 'Wide empty harbor at dawn, slow drift.',
          videoPrompt: 'Wide empty harbor at dawn, slow drift.',
        },
        {
          clipNumber: 2,
          imagePrompt: '@Capitan_Rojas stands on the pier looking at the sea.',
          videoPrompt: '@Capitan_Rojas raises his spyglass.',
        },
      ],
    };

    const pending = new Map<string, any>();
    const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.post('/api/flow/save-asset-to-folder', (req, res) => {
      const { folderPath, subFolder, fileName, dataUrl } = req.body || {};
      const dir = path.join(String(folderPath || docFolder), String(subFolder || '05_Clips_Video'));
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
    const dispatched: Array<{ prodKind: string; vidsOrder: boolean; prompt: string }> = [];
    const mp4DataUrl = `data:video/mp4;base64,${makeFakeMp4('clip1-gemini-ok').toString('base64')}`;

    registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data-r2'),
      port,
      readDocumentaries: () => [doc],
      resolveDocFolder: () => docFolder,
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
          prompt: String(cmd.prompt || ''),
        });
        setImmediate(() => {
          const payload = cmd.vidsOrder
            ? { commandId: String(cmd.commandId), ok: false, limit: true, error: 'Vids llegó a su límite diario.' }
            : { commandId: String(cmd.commandId), ok: true, dataUrl: mp4DataUrl };
          fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => {});
        });
      },
      dropGeminiOrder: (id) => pending.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-r2', engine: 'VIDS' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-r2',
          scope: 'clips',
          onlyClips: [1, 2],
          review: false,
          imageCheck: false,
        }),
      });
      assert.equal(startRes.status, 200);
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=doc-prueba-r2`).then((r) => r.json());
        if (st && st.running === false) break;
      }
      const geminiVideoPrompts = dispatched.filter((d) => !d.vidsOrder && d.prodKind === 'VIDEO').map((d) => d.prompt);
      assert.equal(geminiVideoPrompts.length, 1, 'ONLY Clip 1 (no people) may jump to Gemini');
      assert.ok(!geminiVideoPrompts[0].includes('Capitan_Rojas'), 'Clip 2 (people) must NEVER enter Gemini when vidsOff is set');
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Entrega B E2E Skeptic: cuota Vids agotada en doc 35 salta a Flow 0 cr (0 Gemini, 0 segundo Vids), frena personas, sincroniza cortos y sobrevive reinicio', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-delivery-b-vids-flow-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, 'prueba');
    const storeDir = path.join(tmp, 'store');
    let shortQueueVidsPaused = false;
    let shortQueueUntilMs = 0;

    const disp = createThreeLaneDispatcher({
      baseDir: storeDir,
      switchPath,
      isVidsQuotaExhausted: () => shortQueueVidsPaused,
      onVidsQuotaExhausted: (_reason, untilMs) => {
        shortQueueVidsPaused = true;
        shortQueueUntilMs = untilMs;
      },
    });

    const docFolder = path.join(tmp, 'doc-35-sim');
    const clipsDir = path.join(docFolder, '05_Clips_Video');
    const refsDir = path.join(docFolder, '02_Referencias');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(clipsDir, '01_Imagen_Inicial_Muelle.jpg'), makeFakeJpeg(0x51));
    fs.writeFileSync(path.join(clipsDir, '02_Imagen_Inicial_Barco.jpg'), makeFakeJpeg(0x52));
    fs.writeFileSync(path.join(clipsDir, '03_Imagen_Inicial_Capitan.jpg'), makeFakeJpeg(0x53));

    const doc = {
      id: 'doc-prueba-vids-flow',
      title: 'Prueba',
      topic: 'Prueba',
      downloadFolderPath: docFolder,
      references: [{ tag: '@Capitan_Rojas', category: 'persona', description: 'Captain in 1883 coat' }],
      clips: [
        { clipNumber: 1, imagePrompt: 'Empty wooden pier at dawn, zero people.', videoPrompt: 'Empty wooden pier at dawn, zero people.' },
        { clipNumber: 2, imagePrompt: 'Empty wooden ship deck at sea, zero people.', videoPrompt: 'Empty wooden ship deck at sea, zero people.' },
        { clipNumber: 3, imagePrompt: '@Capitan_Rojas stands on the deck.', videoPrompt: '@Capitan_Rojas turns his head.' },
      ],
    };

    const pending = new Map<string, any>();
    const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.post('/api/flow/save-asset-to-folder', (req, res) => {
      const { folderPath, subFolder, fileName, dataUrl } = req.body || {};
      const dir = path.join(String(folderPath || docFolder), String(subFolder || '05_Clips_Video'));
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
    const vidsCalls: string[] = [];
    const geminiCalls: string[] = [];
    const flowCalls: number[] = [];

    registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data-vids-flow'),
      port,
      readDocumentaries: () => [doc],
      resolveDocFolder: () => docFolder,
      threeLaneSwitchPath: switchPath,
      threeLaneBridge: disp.liveBridge,
      acquireGeminiLane: (owner, opts) => disp.lanes.gemini.acquire(owner, opts),
      acquireVidsLane: (owner, opts) => vidsLane.acquire(owner, opts),
      externalVidsBusyReason: () => vidsLane.busyReason(),
      acquireFlowLane: (owner, opts) => disp.lanes.flow.acquire(owner, opts),
      externalFlowBusyReason: () => disp.lanes.flow.busyReason(),
      runFlowLowerPriorityDocClip: async (input) => {
        flowCalls.push(input.clipNumber);
        const mp4 = makeFakeMp4(`flow-0cr-clip-${input.clipNumber}`).toString('base64');
        return { ok: true, dataUrl: `data:video/mp4;base64,${mp4}` };
      },
      extensionSeenAgoMs: () => 1000,
      ffmpegPath: () => 'ffmpeg',
      geminiOrderGapMs: 0,
      enqueueGeminiOrder: (cmd: any) => {
        pending.set(String(cmd.commandId), cmd);
        if (cmd.vidsOrder) {
          vidsCalls.push(String(cmd.prompt || ''));
          setImmediate(() => {
            fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                commandId: String(cmd.commandId),
                ok: false,
                limit: true,
                error: 'Cuota de Google Vids agotada (You have 1s left / Exceeds your remaining quota; pre-generate)',
              }),
            }).catch(() => {});
          });
        } else {
          geminiCalls.push(String(cmd.prompt || ''));
          setImmediate(() => {
            fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                commandId: String(cmd.commandId),
                ok: true,
                dataUrl: `data:video/mp4;base64,${makeFakeMp4('unexpected-gemini').toString('base64')}`,
              }),
            }).catch(() => {});
          });
        }
      },
      dropGeminiOrder: (id) => pending.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: 'doc-prueba-vids-flow', engine: 'VIDS' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: 'doc-prueba-vids-flow',
          scope: 'clips',
          onlyClips: [1, 2, 3],
          review: false,
          imageCheck: false,
        }),
      });
      assert.equal(startRes.status, 200);
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=doc-prueba-vids-flow`).then((r) => r.json());
        if (st && st.running === false) break;
      }

      // 1. Exactly 1 Vids call (Clip 1 hits quota); 0 second Vids calls; 0 Gemini calls; Flow 0 cr completes Clips 1 & 2; Clip 3 (people) stops cleanly
      assert.equal(vidsCalls.length, 1, 'Solo Clip 1 debe tocar Vids antes de activar el bloqueo de cuota');
      assert.equal(geminiCalls.length, 0, 'Con Flow Lower Priority 0 cr libre no debe enviarse a Gemini');
      assert.deepEqual(flowCalls, [1, 2], 'Clips 1 y 2 sin personas deben completarse en Flow Lower Priority 0 cr; Clip 3 con personas NO');
      assert.equal(shortQueueVidsPaused, true, 'La detección en Hoja 1 debe propagarse bidireccionalmente a la cola de cortos');
      assert.ok(shortQueueUntilMs > Date.now(), 'La pausa mensual de Vids debe tener fecha de renovación futura');

      // 2. Restart persistence: a brand-new dispatcher on the same baseDir STILL sees vidsQuotaExhausted === true
      const dispAfterRestart = createThreeLaneDispatcher({ baseDir: storeDir, switchPath });
      assert.equal(dispAfterRestart.isVidsQuotaExhausted(), true, 'El estado de cuota mensual de Vids debe sobrevivir a un reinicio');
      assert.equal(dispAfterRestart.status().vidsQuotaExhausted, true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Entrega B E2E Skeptic R2: recupera downloaded_pending_save con cuota Vids agotada y NO incrementa videoAttempts en rechazo pre-generate con personas', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-delivery-b-r2-guards-'));
  try {
    const switchPath = path.join(tmp, 'reparto-vias-activo');
    fs.writeFileSync(switchPath, 'prueba');
    const storeDir = path.join(tmp, 'store');
    const disp = createThreeLaneDispatcher({ baseDir: storeDir, switchPath });

    const docFolder = path.join(tmp, 'doc-r2-guards');
    const clipsDir = path.join(docFolder, '05_Clips_Video');
    const refsDir = path.join(docFolder, '02_Referencias');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    const img1 = path.join(clipsDir, '01_Imagen_Inicial_CapitanA.jpg');
    const img2 = path.join(clipsDir, '02_Imagen_Inicial_CapitanB.jpg');
    fs.writeFileSync(img1, makeFakeJpeg(0x61));
    fs.writeFileSync(img2, makeFakeJpeg(0x62));

    const doc = {
      id: 'doc-prueba-r2-guards',
      title: 'Prueba',
      topic: 'Prueba',
      downloadFolderPath: docFolder,
      references: [{ tag: '@Capitan_Rojas', category: 'persona', description: 'Captain in 1883 coat' }],
      clips: [
        { clipNumber: 1, imagePrompt: '@Capitan_Rojas looks toward the horizon.', videoPrompt: '@Capitan_Rojas blinks slowly.' },
        { clipNumber: 2, imagePrompt: '@Capitan_Rojas holds a brass compass.', videoPrompt: '@Capitan_Rojas glances down.' },
      ],
    };

    // Pre-seed Clip 2 (people) with a downloaded_pending_save MP4 BEFORE Vids quota runs out!
    const img2Hash = crypto.createHash('sha256').update(fs.readFileSync(img2)).digest('hex').slice(0, 24);
    const seeded = disp.liveBridge.beforeSend({
      docId: doc.id,
      docTitle: doc.title,
      clipNumber: 2,
      lane: 'vids',
      prompt: doc.clips[1].videoPrompt,
      imagePrompt: doc.clips[1].imagePrompt,
      startFrameHash: img2Hash,
      referenceHashes: [{ role: 'durationSec', hash: '10' }],
      isPeopleClip: true,
    });
    assert.equal(seeded.action, 'proceed');
    if (seeded.action !== 'proceed') throw new Error('expected proceed');
    disp.liveBridge.recordDownloaded(seeded.orderId, '02_CapitanB.mp4', makeFakeMp4('recovered-people-clip-2'));

    const pending = new Map<string, any>();
    const vidsLane = createVidsLaneController({ pendingCommands: pending, initialLimit: 1, maxLimit: 1 });
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    const savedFiles: string[] = [];
    app.post('/api/flow/save-asset-to-folder', (req, res) => {
      const { folderPath, subFolder, fileName, dataUrl } = req.body || {};
      const dir = path.join(String(folderPath || docFolder), String(subFolder || '05_Clips_Video'));
      fs.mkdirSync(dir, { recursive: true });
      const base = String(fileName || 'clip').replace(/\.(mp4|jpg|jpeg|png|webp)$/i, '');
      const outName = `${base}.mp4`;
      const comma = String(dataUrl || '').indexOf(',');
      const buf = comma > 0 ? Buffer.from(String(dataUrl).slice(comma + 1), 'base64') : Buffer.alloc(0);
      fs.writeFileSync(path.join(dir, outName), buf);
      savedFiles.push(outName);
      res.json({ ok: true, fileName: outName });
    });

    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    let vidsOrderCount = 0;

    registerGeminiProductionRoutes(app, {
      dataDir: path.join(tmp, 'data-r2-guards'),
      port,
      readDocumentaries: () => [doc],
      resolveDocFolder: () => docFolder,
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
        vidsOrderCount += 1;
        setImmediate(() => {
          fetch(`http://127.0.0.1:${port}/api/gemini-prod/order-result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              commandId: String(cmd.commandId),
              ok: false,
              limit: true,
              error: 'Cuota de Google Vids agotada (You have 1s left / Exceeds your remaining quota; pre-generate)',
            }),
          }).catch(() => {});
        });
      },
      dropGeminiOrder: (id) => pending.delete(id),
    });

    try {
      await fetch(`http://127.0.0.1:${port}/api/gemini-prod/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: doc.id, engine: 'VIDS' }),
      });
      const startRes = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: doc.id,
          scope: 'clips',
          onlyClips: [1, 2],
          review: false,
          imageCheck: false,
        }),
      });
      assert.equal(startRes.status, 200);
      let finalSt: any = null;
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 50));
        finalSt = await fetch(`http://127.0.0.1:${port}/api/gemini-prod/status?docId=${doc.id}`).then((r) => r.json());
        if (finalSt && finalSt.running === false) break;
      }

      // 1. Clip 1 (people) hit pre-generate Vids quota -> videoAttempts MUST remain 0 (not incremented!)
      assert.equal(vidsOrderCount, 1, 'Solo Clip 1 intentó Vids; Clip 2 recuperó del disco sin llamar a ningún motor');
      const clip1State = Array.isArray(finalSt?.clips)
        ? finalSt.clips.find((c: any) => Number(c?.n ?? c?.clipNumber) === 1)
        : finalSt?.clips?.['1'];
      assert.equal(clip1State?.videoAttempts, 0, 'Un rechazo pre-generate por cuota NO debe consumir un intento en clips con personas');
      // 2. Clip 2 (people, downloaded_pending_save) STILL recovered cleanly even though Vids quota is now exhausted!
      assert.equal(savedFiles.some((f) => f.startsWith('02_')), true, 'Clip 2 pendiente de guardar debe recuperarse aunque la cuota de Vids esté agotada');
      assert.equal(readJournalEntry(disp.journalDir, seeded.orderId)?.status, 'completed');
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
