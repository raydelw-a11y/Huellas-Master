import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  chooseLaneForClip,
  computeOrderFingerprint,
  createThreeLaneDispatcher,
  findInFlightOrder,
  pairDownloadToOrder,
  readJournalEntry,
  readThreeLaneSwitch,
  recordOrderBeforeSend,
  type VideoLane,
} from '../server/threeLaneDispatcher';

function mkEnv(switchContent = 'prueba') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-three-lane-'));
  const switchPath = path.join(dir, 'reparto-vias-activo');
  if (switchContent) fs.writeFileSync(switchPath, switchContent);
  return { dir, switchPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('Hoja 1 Bueno #1: dos tareas simultáneas (Flow Lower 0 cr + Vids) sin 409 cruzado y emparejamiento exacto', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    let releaseFlow!: () => void;
    let flowEntered!: () => void;
    const flowRunning = new Promise<void>((r) => {
      flowEntered = r;
    });

    const pFlow = disp.dispatchClip(
      {
        docId: 'prueba-doc',
        docTitle: 'Prueba',
        clipNumber: 1,
        prompt: 'Wide shot of wooden ship at sea',
        isPeopleClip: false,
        preferredLanes: ['flow'],
        flowMode: 'I2V',
        flowChatNewLoaded: true,
        flowDeepThinkingOn: true,
        flowLowerPriorityOn: true,
        flowVisibleCredits: 0,
      },
      async (lane) => {
        assert.equal(lane, 'flow');
        flowEntered();
        await new Promise<void>((r) => {
          releaseFlow = r;
        });
        return { ok: true, fileName: 'video.mp4', bytes: Buffer.from('FLOW_BYTES_1') };
      }
    );

    await flowRunning;
    // While Flow is active, Vids runs concurrently with zero 409 cross-block
    const rVids = await disp.dispatchClip(
      {
        docId: 'prueba-doc',
        docTitle: 'Prueba',
        clipNumber: 2,
        prompt: 'Short clean prompt on deck',
        isPeopleClip: true,
        peopleFailedAttempts: 0,
        vidsFreshDoc: true,
      },
      async (lane) => {
        assert.equal(lane, 'vids');
        return { ok: true, fileName: 'video.mp4', bytes: Buffer.from('VIDS_BYTES_2') };
      }
    );
    releaseFlow();
    const rFlow = await pFlow;

    assert.equal(rFlow.ok, true);
    assert.equal(rVids.ok, true);
    assert.equal(rFlow.lane, 'flow');
    assert.equal(rVids.lane, 'vids');
    assert.notEqual(rFlow.savedPath, rVids.savedPath);
    assert.equal(fs.readFileSync(rFlow.savedPath!).toString(), 'FLOW_BYTES_1');
    assert.equal(fs.readFileSync(rVids.savedPath!).toString(), 'VIDS_BYTES_2');
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Bueno #2: Vids y Gemini descargan el mismo nombre de archivo en orden inverso y cada uno cae en su clip exacto', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    let releaseVids!: () => void;
    let vidsEntered!: () => void;
    const vidsStarted = new Promise<void>((r) => {
      vidsEntered = r;
    });

    const pVids = disp.dispatchClip(
      {
        docId: 'prueba-doc',
        docTitle: 'Prueba',
        clipNumber: 10,
        prompt: 'Short prompt for Vids clip 10',
        isPeopleClip: false,
        preferredLanes: ['vids'],
        vidsFreshDoc: true,
      },
      async () => {
        vidsEntered();
        await new Promise<void>((r) => {
          releaseVids = r;
        });
        return { ok: true, fileName: 'download.mp4', bytes: Buffer.from('CLIP_10_VIDS') };
      }
    );

    await vidsStarted;
    // Gemini finishes FIRST with the exact same filename "download.mp4"
    const rGemini = await disp.dispatchClip(
      {
        docId: 'prueba-doc',
        docTitle: 'Prueba',
        clipNumber: 11,
        prompt: 'Prompt for Gemini clip 11',
        isPeopleClip: false,
        preferredLanes: ['gemini'],
      },
      async () => ({ ok: true, fileName: 'download.mp4', bytes: Buffer.from('CLIP_11_GEMINI') })
    );
    // Vids finishes SECOND
    releaseVids();
    const rVids = await pVids;

    assert.equal(rGemini.ok, true);
    assert.equal(rVids.ok, true);
    assert.match(rGemini.savedPath!, /lane-downloads\/gemini\/prueba-doc_clip11_/);
    assert.match(rVids.savedPath!, /lane-downloads\/vids\/prueba-doc_clip10_/);
    assert.equal(fs.readFileSync(rGemini.savedPath!).toString(), 'CLIP_11_GEMINI');
    assert.equal(fs.readFileSync(rVids.savedPath!).toString(), 'CLIP_10_VIDS');
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Bueno #3: dos vías guardan dos clips distintos del mismo docId a la vez con 0 errores CAS', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    const savedClips: number[] = [];

    const onSaveClip = async (info: { clipNumber: number }) => {
      activeWriters += 1;
      maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
      await new Promise((r) => setTimeout(r, 35));
      savedClips.push(info.clipNumber);
      activeWriters -= 1;
    };

    const [a, b] = await Promise.all([
      disp.dispatchClip(
        {
          docId: 'prueba-same-doc',
          docTitle: 'Prueba',
          clipNumber: 3,
          prompt: 'Sea horizon',
          isPeopleClip: false,
          preferredLanes: ['flow'],
          flowChatNewLoaded: true,
          flowDeepThinkingOn: true,
          flowLowerPriorityOn: true,
          flowVisibleCredits: 0,
        },
        async () => ({ ok: true, fileName: 'a.mp4', bytes: Buffer.from('A') }),
        { onSaveClip }
      ),
      disp.dispatchClip(
        {
          docId: 'prueba-same-doc',
          docTitle: 'Prueba',
          clipNumber: 4,
          prompt: 'Harbor lantern',
          isPeopleClip: false,
          preferredLanes: ['gemini'],
        },
        async () => ({ ok: true, fileName: 'b.mp4', bytes: Buffer.from('B') }),
        { onSaveClip }
      ),
    ]);

    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(maxConcurrentWriters, 1);
    assert.deepEqual(savedClips.sort((x, y) => x - y), [3, 4]);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Bueno #4: error genérico suelto de Gemini -> 1 reintento único; 2.º fallo salta a vía libre 0 cr (solo sin personas)', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const calls: VideoLane[] = [];
    const res = await disp.dispatchClip(
      {
        docId: 'prueba-doc',
        docTitle: 'Prueba',
        clipNumber: 20,
        prompt: 'Wooden compass on desk',
        isPeopleClip: false,
        preferredLanes: ['gemini', 'vids', 'flow'],
        vidsFreshDoc: true,
      },
      async (lane) => {
        calls.push(lane);
        if (lane === 'gemini') return { ok: false, definiteFailure: true, error: 'Transient error generating video' };
        return { ok: true, fileName: 'vids_ok.mp4', bytes: Buffer.from('VIDS_FAILOVER') };
      }
    );

    assert.equal(res.ok, true);
    assert.deepEqual(calls, ['gemini', 'gemini', 'vids']);
    assert.equal(res.lane, 'vids');
    assert.equal(res.retriesUsed, 1);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Malo #1: clips con personas (4 intentos + Vids ocupado) nunca saltan a otra vía ni disparan intento 3 pagado', () => {
  const reqBase = { docId: 'prueba', clipNumber: 5, prompt: 'Two sailors talking', isPeopleClip: true };
  // Attempt 1 & 2 when Vids busy -> WAIT on Vids (NEVER jump to flow/gemini)
  assert.deepEqual(
    chooseLaneForClip({ ...reqBase, peopleFailedAttempts: 0 }, (l) => l === 'vids').action,
    'wait'
  );
  assert.deepEqual(
    chooseLaneForClip({ ...reqBase, peopleFailedAttempts: 1 }, (l) => l === 'vids').action,
    'wait'
  );
  // Attempt 3 -> out of scope for free Entrega 1 (never triggers paid Flow)
  assert.equal(
    chooseLaneForClip({ ...reqBase, peopleFailedAttempts: 2, flowPaidFailed: false }, () => false).action,
    'out_of_scope_paid'
  );
  // Attempt 4+ or flowPaidFailed -> back to Vids (0 cr)
  const att4 = chooseLaneForClip({ ...reqBase, peopleFailedAttempts: 3, flowPaidFailed: true }, () => false);
  assert.equal(att4.action, 'dispatch');
  if (att4.action === 'dispatch') assert.equal(att4.lane, 'vids');
});

test('Hoja 1 Malo #2: corte justo tras enviar (write-ahead) impide duplicar y respuesta tardía se ignora', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const dlDir = path.join(env.dir, 'lane-downloads', 'vids', 'prueba-doc_clip7_ord-prev');
    const req7 = { docId: 'prueba-doc', docTitle: 'Prueba', clipNumber: 7, prompt: 'Short prompt', isPeopleClip: false };
    recordOrderBeforeSend(disp.journalDir, {
      orderId: 'ord-prev',
      docId: 'prueba-doc',
      clipNumber: 7,
      orderFingerprint: computeOrderFingerprint(req7),
      lane: 'vids',
      status: 'sent',
      sentAt: Date.now(),
      downloadDir: dlDir,
    });
    assert.ok(findInFlightOrder(disp.journalDir, 'prueba-doc', 7));

    let executed = false;
    const blocked = await disp.dispatchClip(
      req7,
      async () => {
        executed = true;
        return { ok: true, fileName: 'x.mp4', bytes: Buffer.from('DUP') };
      }
    );
    assert.equal(executed, false);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsHelp, true);

    // Pair first delivery cleanly, then verify a late duplicate delivery is ignored
    const firstPair = pairDownloadToOrder(disp.journalDir, {
      orderId: 'ord-prev',
      fileName: 'clip7.mp4',
      bytes: Buffer.from('REAL_VIDEO'),
    });
    assert.equal(firstPair.ok, true);
    const latePair = pairDownloadToOrder(disp.journalDir, {
      orderId: 'ord-prev',
      fileName: 'clip7.mp4',
      bytes: Buffer.from('LATE_STALE'),
    });
    assert.equal(latePair.ok, false);
    assert.equal(latePair.ignoredLate, true);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Malo #3: Flow con 24 cr, costo ilegible, mezcla de modos o /chat/new sin cargar NO pulsa generar', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    let clicked = false;
    const exec = async () => {
      clicked = true;
      return { ok: true, fileName: 'bad.mp4', bytes: Buffer.from('PAID') };
    };

    const r24 = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 1, prompt: 'Ship', isPeopleClip: false, preferredLanes: ['flow'], flowVisibleCredits: 24 },
      exec
    );
    const rNull = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 2, prompt: 'Ship', isPeopleClip: false, preferredLanes: ['flow'], flowVisibleCredits: null },
      exec
    );
    const rMix = await disp.dispatchClip(
      {
        docId: 'prueba',
        docTitle: 'Prueba',
        clipNumber: 3,
        prompt: 'Ship',
        isPeopleClip: false,
        preferredLanes: ['flow'],
        flowVisibleCredits: 0,
        activeFlowBatchMode: 'I2V',
        flowMode: 'F2V',
      },
      exec
    );
    const rChat = await disp.dispatchClip(
      {
        docId: 'prueba',
        docTitle: 'Prueba',
        clipNumber: 4,
        prompt: 'Ship',
        isPeopleClip: false,
        preferredLanes: ['flow'],
        flowVisibleCredits: 0,
        flowChatNewLoaded: false,
      },
      exec
    );

    assert.equal(clicked, false);
    for (const r of [r24, rNull, rMix, rChat]) {
      assert.equal(r.ok, false);
      assert.equal(r.needsHelp, true);
    }
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Malo #4: texto largo en doc nuevo de Vids y CAPTCHA/login frenan limpio y avisan', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const longPrompt = 'A'.repeat(700);
    const rLong = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 8, prompt: longPrompt, isPeopleClip: true, vidsFreshDoc: true },
      async () => ({ ok: true, fileName: 'x.mp4', bytes: Buffer.from('X') })
    );
    assert.equal(rLong.ok, false);
    assert.equal(rLong.needsHelp, true);

    let attempts = 0;
    const rCap = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 9, prompt: 'Ship at dawn', isPeopleClip: false, preferredLanes: ['gemini', 'vids'] },
      async () => {
        attempts += 1;
        return { ok: false, error: 'Please complete CAPTCHA to verify you are human' };
      }
    );
    assert.equal(attempts, 1);
    assert.equal(rCap.ok, false);
    assert.equal(rCap.needsHelp, true);
    assert.equal(rCap.captchaOrLogin, true);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Malo #5: apagar interruptor con 3 trabajos activos bloquea nuevos y drena los 3 en curso', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const resolvers: Array<() => void> = [];
    let entered = 0;
    let allEntered!: () => void;
    const ready3 = new Promise<void>((r) => {
      allEntered = r;
    });

    const mkOrder = (clipNumber: number, lane: VideoLane) =>
      disp.dispatchClip(
        {
          docId: 'prueba',
          docTitle: 'Prueba',
          clipNumber,
          prompt: `Clip ${clipNumber}`,
          isPeopleClip: false,
          preferredLanes: [lane],
          flowChatNewLoaded: true,
          flowDeepThinkingOn: true,
          flowLowerPriorityOn: true,
          flowVisibleCredits: 0,
          vidsFreshDoc: true,
        },
        async () => {
          entered += 1;
          if (entered === 3) allEntered();
          await new Promise<void>((r) => resolvers.push(r));
          return { ok: true, fileName: `c${clipNumber}.mp4`, bytes: Buffer.from(`OK_${clipNumber}`) };
        }
      );

    const p1 = mkOrder(1, 'flow');
    const p2 = mkOrder(2, 'vids');
    const p3 = mkOrder(3, 'gemini');
    await ready3;

    // Flip switch OFF while 3 jobs are active
    fs.writeFileSync(env.switchPath, 'off');
    assert.equal(disp.isDraining(), true);
    assert.equal(disp.status().activeOrders, 3);

    // New order MUST be rejected with draining: true
    const rejected = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 4, prompt: 'New clip', isPeopleClip: false },
      async () => ({ ok: true, fileName: 'c4.mp4', bytes: Buffer.from('NO') })
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.draining, true);

    // Finish the 3 active jobs cleanly
    for (const r of resolvers) r();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.ok && r2.ok && r3.ok, true);
    assert.equal(disp.isDraining(), false);
    assert.equal(disp.status().activeOrders, 0);

    // Switch defaults to Prueba only when enabled as plain text
    fs.writeFileSync(env.switchPath, 'prueba');
    assert.equal(readThreeLaneSwitch(env.switchPath, 'doc-1797699974934-35rs', 'Video 36').allowedForDoc, false);
    assert.equal(readThreeLaneSwitch(env.switchPath, 'doc-prueba', 'Prueba').allowedForDoc, true);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1: POST /api/gemini-prod/audit-prompt queda desacoplado de povActiveTid', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  const m = src.match(/app\.post\('\/api\/gemini-prod\/audit-prompt',[\s\S]{0,1600}/);
  assert.ok(m, 'audit-prompt route must exist');
  assert.doesNotMatch(m[0], /povActiveTid/);
});

test('Hoja 1 Skeptic #1: resultado incierto (desconexión/excepción) conserva pedido pendiente y NO reenvía ni salta de vía', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    let calls = 0;
    const res = await disp.dispatchClip(
      { docId: 'prueba', docTitle: 'Prueba', clipNumber: 31, prompt: 'Ship sailing', isPeopleClip: false, preferredLanes: ['gemini', 'vids'], vidsFreshDoc: true },
      async () => {
        calls += 1;
        throw new Error('socket hang up');
      }
    );
    assert.equal(calls, 1);
    assert.equal(res.ok, false);
    assert.equal(res.uncertain, true);
    assert.equal(res.needsHelp, true);
    const entry = readJournalEntry(disp.journalDir, res.orderId!);
    assert.equal(entry?.status, 'sent');
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Skeptic #2: si falla onSaveClip tras descargar, queda downloaded_pending_save y el siguiente intento recupera sin regenerar', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const req = { docId: 'prueba', docTitle: 'Prueba', clipNumber: 32, prompt: 'Lighthouse beam', isPeopleClip: false, preferredLanes: ['gemini'] as VideoLane[] };
    let execCalls = 0;
    let saveCalls = 0;

    await assert.rejects(
      () =>
        disp.dispatchClip(
          req,
          async () => {
            execCalls += 1;
            return { ok: true, fileName: 'lh.mp4', bytes: Buffer.from('LIGHTHOUSE_VIDEO') };
          },
          {
            onSaveClip: async () => {
              saveCalls += 1;
              throw new Error('disk_busy');
            },
          }
        ),
      /disk_busy/
    );
    assert.equal(execCalls, 1);
    assert.equal(saveCalls, 1);
    const pending = findInFlightOrder(disp.journalDir, 'prueba', 32);
    assert.equal(pending?.status, 'downloaded_pending_save');

    // Next attempt recovers downloaded file and runs ONLY onSaveClip (0 new generation!)
    const recovered = await disp.dispatchClip(
      req,
      async () => {
        execCalls += 1;
        return { ok: true, fileName: 'dup.mp4', bytes: Buffer.from('DUP') };
      },
      {
        onSaveClip: async () => {
          saveCalls += 1;
        },
      }
    );
    assert.equal(execCalls, 1);
    assert.equal(saveCalls, 2);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.savePendingRecovered, true);
    assert.equal(readJournalEntry(disp.journalDir, recovered.orderId!)?.status, 'completed');
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Skeptic #3: si cambia escena/prompt/referencias del clip pendiente, marca superseded y NUNCA recupera el video viejo', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const reqA = { docId: 'prueba', docTitle: 'Prueba', clipNumber: 12, sceneKey: 's1', prompt: 'Old scene A', referenceHashes: ['refA'], isPeopleClip: false };
    const dlDir = path.join(env.dir, 'lane-downloads', 'gemini', 'prueba_clip12_ord-old');
    recordOrderBeforeSend(disp.journalDir, {
      orderId: 'ord-old',
      docId: 'prueba',
      clipNumber: 12,
      orderFingerprint: computeOrderFingerprint(reqA),
      lane: 'gemini',
      status: 'sent',
      sentAt: Date.now(),
      downloadDir: dlDir,
    });

    const reqB = { ...reqA, prompt: 'Brand new scene B', preferredLanes: ['gemini'] as VideoLane[] };
    const res = await disp.dispatchClip(reqB, async () => ({ ok: true, fileName: 'newB.mp4', bytes: Buffer.from('NEW_B') }));
    assert.equal(res.ok, true);
    assert.equal(readJournalEntry(disp.journalDir, 'ord-old')?.status, 'superseded');
    assert.equal(fs.readFileSync(res.savedPath!).toString(), 'NEW_B');
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Skeptic #4: si falla recordOrderBeforeSend (disco lleno), el finally libera la vía y limpia activeOrders', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    // Create a regular file at lane-journal so mkdirSync/write fails (simulating disk/write error)
    fs.writeFileSync(disp.journalDir, 'not-a-directory');
    await assert.rejects(() =>
      disp.dispatchClip(
        { docId: 'prueba', docTitle: 'Prueba', clipNumber: 40, prompt: 'Harbor', isPeopleClip: false, preferredLanes: ['gemini'] },
        async () => ({ ok: true, fileName: 'x.mp4', bytes: Buffer.from('X') })
      )
    );
    assert.equal(disp.lanes.gemini.busyReason(), '');
    assert.equal(disp.status().activeOrders, 0);
    assert.equal(disp.isDraining(), false);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Skeptic R2 #1: firma conserva orden y función de cada imagen (invertir inicial/referencia genera firma distinta)', () => {
  const base = { docId: 'prueba', docTitle: 'Prueba', clipNumber: 12, sceneKey: 's1', prompt: 'Harbor scene', isPeopleClip: false };
  const fpStartA = computeOrderFingerprint({ ...base, startFrameHash: 'A', referenceHashes: ['B'] });
  const fpStartB = computeOrderFingerprint({ ...base, startFrameHash: 'B', referenceHashes: ['A'] });
  assert.notEqual(fpStartA, fpStartB);

  const fpOrderAB = computeOrderFingerprint({ ...base, referenceHashes: ['A', 'B'] });
  const fpOrderBA = computeOrderFingerprint({ ...base, referenceHashes: ['B', 'A'] });
  assert.notEqual(fpOrderAB, fpOrderBA);

  const fpRole1 = computeOrderFingerprint({
    ...base,
    referenceHashes: [
      { role: 'start_frame', hash: 'A' },
      { role: 'reference', hash: 'B' },
    ],
  });
  const fpRole2 = computeOrderFingerprint({
    ...base,
    referenceHashes: [
      { role: 'start_frame', hash: 'B' },
      { role: 'reference', hash: 'A' },
    ],
  });
  assert.notEqual(fpRole1, fpRole2);
});

test('Hoja 1 Skeptic R2 #2: CAPTCHA/login sin fallo confirmado (ej. throw Sign in required) conserva pedido en sent y no duplica al reanudar', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const req = { docId: 'prueba', docTitle: 'Prueba', clipNumber: 41, prompt: 'Port at sunrise', isPeopleClip: false, preferredLanes: ['gemini'] as VideoLane[] };
    let execCalls = 0;

    const r1 = await disp.dispatchClip(req, async () => {
      execCalls += 1;
      throw new Error('Sign in required');
    });
    assert.equal(execCalls, 1);
    assert.equal(r1.ok, false);
    assert.equal(r1.captchaOrLogin, true);
    assert.equal(r1.uncertain, true);
    assert.equal(readJournalEntry(disp.journalDir, r1.orderId!)?.status, 'sent');

    // Resume must see pending 'sent' order and NOT send a duplicate generation
    const r2 = await disp.dispatchClip(req, async () => {
      execCalls += 1;
      return { ok: true, fileName: 'dup.mp4', bytes: Buffer.from('DUP') };
    });
    assert.equal(execCalls, 1);
    assert.equal(r2.ok, false);
    assert.equal(r2.needsHelp, true);
    assert.equal(r2.orderId, r1.orderId);
  } finally {
    env.cleanup();
  }
});

test('Hoja 1 Skeptic R2 #3: dos solicitudes concurrentes sobre downloaded_pending_save solo ejecutan onSaveClip una vez', async () => {
  const env = mkEnv('prueba');
  try {
    const disp = createThreeLaneDispatcher({ baseDir: env.dir, switchPath: env.switchPath });
    const req = { docId: 'prueba', docTitle: 'Prueba', clipNumber: 12, prompt: 'Bridge fog', isPeopleClip: false, preferredLanes: ['gemini'] as VideoLane[] };
    const dlDir = path.join(env.dir, 'lane-downloads', 'gemini', 'prueba_clip12_ord-pend');
    fs.mkdirSync(dlDir, { recursive: true });
    const savedFile = path.join(dlDir, 'clip12.mp4');
    const bytes = Buffer.from('BRIDGE_VIDEO_12');
    fs.writeFileSync(savedFile, bytes);

    recordOrderBeforeSend(disp.journalDir, {
      orderId: 'ord-pend',
      docId: 'prueba',
      clipNumber: 12,
      orderFingerprint: computeOrderFingerprint(req),
      lane: 'gemini',
      status: 'sent',
      sentAt: Date.now(),
      downloadDir: dlDir,
    });
    pairDownloadToOrder(disp.journalDir, { orderId: 'ord-pend', fileName: 'clip12.mp4', bytes });
    assert.equal(readJournalEntry(disp.journalDir, 'ord-pend')?.status, 'downloaded_pending_save');

    let saveCalls = 0;
    let releaseSave!: () => void;
    const holdSave = new Promise<void>((r) => {
      releaseSave = r;
    });
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      enteredFirst = r;
    });

    const onSaveClip = async () => {
      saveCalls += 1;
      if (saveCalls === 1) {
        enteredFirst();
        await holdSave;
      }
    };

    const p1 = disp.dispatchClip(req, async () => ({ ok: true, fileName: 'x.mp4', bytes: Buffer.from('NO') }), { onSaveClip });
    await firstEntered;
    const p2 = disp.dispatchClip(req, async () => ({ ok: true, fileName: 'x.mp4', bytes: Buffer.from('NO') }), { onSaveClip });
    releaseSave();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(saveCalls, 1);
    assert.equal(readJournalEntry(disp.journalDir, 'ord-pend')?.status, 'completed');
  } finally {
    env.cleanup();
  }
});
