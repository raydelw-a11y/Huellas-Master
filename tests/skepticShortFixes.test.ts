// Dedicated tests for Skeptic findings A–G and anyway override audit on claude/revisiones-cortos.
// Run: npx tsx --test tests/skepticShortFixes.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCdpDriver, verifyFlowZeroCreditsSnapshot } from '../server/flowCdpDriver';
import { createFlowLaneController } from '../server/flowLaneLock';
import {
  GEMINI_PROD_REVIEW_STAGE,
  registerGeminiProductionRoutes,
  sceneFileMark,
  shotPromptMark,
} from '../server/geminiProduction';
import { createShortReview, readShortResult, type ShortPiece } from '../server/shortReview';
import { fileContentSha256 } from '../server/shortChecks';

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'huellas-skeptic-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const ffmpeg = path.join(base, 'ffmpeg.sh');
fs.writeFileSync(
  ffmpeg,
  '#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "  Duration: 00:00:08.00, start: 0" >&2\ncase "$last" in *.jpg) head -c 30000 /dev/zero > "$last";; esac\nexit 0\n',
  { mode: 0o755 }
);
const film = (fillByte: number, size = 200_000) =>
  Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(size, fillByte)]);
const photoBuf = (fillByte: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, fillByte)]);
const photoUrl = (fillByte: number) => `data:image/jpeg;base64,${photoBuf(fillByte).toString('base64')}`;
const says = (mark: string, cause = 'ninguna') =>
  `Objetos: iguales\nPersonas: ninguna\nRESUMEN: Se ve ${mark}.\nVEREDICTO: ${mark}\nCAUSA: ${cause}`;

type Answer = { text?: string; dataUrl?: string; error?: string; rateLimited?: boolean } | null;
function makeProdHarness(
  name: string,
  reply: (cmd: any, nth: number, ctx: { outDir: string; stateFile: string; setCancel: () => void }) => Answer | undefined,
  extraDeps: Record<string, any> = {}
) {
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const orders: any[] = [];
  const dataDir = path.join(base, name, 'datos');
  const outDir = path.join(base, name, 'Viral_Escenas_1');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const stateFile = path.join(base, name, 'estado.json');
  let cancelled = false;
  let films = 0;

  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: 1,
      readDocumentaries: () => [{ id: 'doc-x', clips: [] }],
      resolveDocFolder: () => base,
      enqueueGeminiOrder: (cmd: any) => {
        orders.push(cmd);
        const nth = orders.filter((o) => o.prodKind === cmd.prodKind).length;
        setTimeout(() => {
          const isReview = cmd.prodKind === 'REVIEW';
          const a =
            reply(cmd, nth, { outDir, stateFile, setCancel: () => (cancelled = true) }) ??
            (isReview
              ? { text: says('✅') }
              : {
                  dataUrl:
                    cmd.prodKind === 'IMAGE'
                      ? photoUrl(nth)
                      : `data:video/mp4;base64,${film(++films).toString('base64')}`,
                });
          if (isReview) {
            api.handleRemoteResult({
              stageNumber: GEMINI_PROD_REVIEW_STAGE,
              remoteCommandId: cmd.commandId,
              text: a.text || '',
              ...a,
            });
          } else {
            const res: any = { status: () => res, json: () => res };
            routes.get('POST /api/gemini-prod/order-result')(
              { body: { commandId: cmd.commandId, ok: Boolean(a.dataUrl), ...a }, query: {}, headers: {} },
              res
            );
          }
        }, 5);
      },
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => ffmpeg,
      orderClaimedAt: () => 1,
      isLocalCaller: () => true,
      ...extraDeps,
    }
  );

  const run = (shots: any[], engine: 'FLOW' | 'GEMINI' | 'VIDS' = 'GEMINI') =>
    api.runPovShots({
      tid: `doc-x#${name}`,
      docId: 'doc-x',
      engine,
      own: { label: 'Viral', about: 'A storm at sea in 1622' },
      outDir,
      stateFile,
      refPrompt: '',
      person: '',
      shots: shots.map((s) => ({
        imagePrompt: `Image of scene ${s.n}: grey waves over a reef`,
        videoPrompt: 'The waves break slowly',
        seconds: 8,
        ...s,
      })),
      progress: () => {},
      cancelled: () => cancelled,
    }) as Promise<any>;

  const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {});
  return { api, orders, dataDir, outDir, stateFile, run, readState, setCancel: () => (cancelled = true) };
}

test('Skeptic A: verifyFlowZeroCreditsSnapshot inspects button aria-label, ignores balance counters, and enforces Lower Priority', () => {
  // Footer says "0 credits used", button text says "Generate", button aria-label hides "24 credits"
  const hiddenCharge = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate',
    buttonAriaLabel: 'Start generation · 24 credits',
    buttonContainerText: '0 credits used today',
    modeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.equal(hiddenCharge.ok, false);
  if (!hiddenCharge.ok) assert.equal(hiddenCharge.credits, 24);

  // Only balance counter "0 credits used" with no explicit 0 on generation button itself
  const balanceOnly = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate',
    buttonAriaLabel: 'Start generation',
    buttonContainerText: '0 credits used',
    modeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.equal(balanceOnly.ok, false);

  // Explicit 0 credits on button, but Lower Priority missing when required for video
  const missingLp = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate · 0 credits',
    buttonAriaLabel: 'Start generation (0 credits)',
    modeText: 'Veo 3.1 - Fast',
    requireLowerPriority: true,
  });
  assert.equal(missingLp.ok, false);

  // Explicit 0 credits on button + Lower Priority mode -> PASS
  const valid = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate · 0 credits',
    buttonAriaLabel: 'Start generation (0 cr)',
    modeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.deepEqual(valid, { ok: true, credits: 0 });
});

test('Skeptic A: sendPromptAndWait aborts BEFORE nativeClickPoint when beforeClickCheck rejects', async () => {
  let clicked = false;
  const drv = Object.create(FlowCdpDriver.prototype) as any;
  drv.runActiveOp = (fn: any) => fn();
  drv.maxCreditsPerItem = 0;
  drv.creditsExceededReason = '';
  drv.checkGateOrLogin = async () => ({ blocked: false });
  drv.ensureChatOpen = async () => {};
  drv.answerOldCreditsQuestion = async () => {};
  drv.creditsQuestionOpen = false;
  drv.ensureDeepThinkingOn = async () => {};
  drv.evalJson = async (expr: string) => {
    if (expr.includes('ClipboardEvent')) {
      return { ok: true, insertedLen: 100, rect: { x: 100, y: 200 } };
    }
    return 0;
  };
  drv.nativeClickPoint = async () => {
    clicked = true;
  };
  const res = await drv.sendPromptAndWait('Generate 1 vertical 9:16 video', {
    beforeClickCheck: async () => ({
      ok: false,
      credits: 24,
      reason: 'Flow muestra 24 créditos en el control de generación',
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(clicked, false, 'must NEVER click Start generation after beforeClickCheck fails');
  assert.match(String(res.error), /24 créditos/);
});

test('Skeptic B1: cancelling a remake preserves the existing Escena_01_Imagen.jpg and cleans staging', async () => {
  const h = makeProdHarness('b1-keep-img', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'IMAGE') ctx.setCancel();
    return undefined;
  });
  const imgFile = path.join(h.outDir, 'Escena_01_Imagen.jpg');
  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  const oldImg = photoBuf(42);
  fs.writeFileSync(imgFile, oldImg);
  fs.writeFileSync(vidFile, film(1));
  const oldImgSha = fileContentSha256(imgFile);

  const out = await h.run([{ n: 1 }]);
  assert.equal(out.ok, false);
  assert.equal(fileContentSha256(imgFile), oldImgSha, 'previous Escena_01_Imagen.jpg must survive cancellation');
  assert.equal(fs.existsSync(path.join(h.outDir, 'Escena_01_Imagen.nueva.jpg')), false, 'staging image must be cleaned up');
});

test('Skeptic B2: unreviewed video parks as pendiente, old file stays intact, reviewOnly retries only review, and own image check cannot be bypassed', async () => {
  let failVideoReview = true;
  let badPending = false;
  const h = makeProdHarness('b2-pending', (cmd) => {
    if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      if (failVideoReview) return { text: 'Sin respuesta clara.' };
      return { text: says(badPending ? '❌' : '✅', badPending ? 'video' : 'ninguna') };
    }
    return undefined;
  });
  // Turn OFF documentary image checks globally; own scenes MUST still review images.
  fs.writeFileSync(path.join(h.dataDir, 'revision-imagen-apagada'), '1');

  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  const pendingFile = path.join(h.outDir, 'Escena_01.pendiente.mp4');
  const originalBytes = film(5);
  fs.writeFileSync(vidFile, originalBytes);
  const originalSha = fileContentSha256(vidFile);

  const first = await h.run([{ n: 1 }]);
  assert.equal(first.ok, true, first.error);
  // Image MUST have been reviewed even with revision-imagen-apagada present
  const reviewsSent = h.orders.filter((o) => o.prodKind === 'REVIEW');
  assert.equal(reviewsSent.length, 2, 'both image review AND video review must run for own scenes');
  assert.equal(fileContentSha256(vidFile), originalSha, 'existing Escena_01.mp4 must remain untouched');
  assert.equal(fs.existsSync(pendingFile), true, 'new unreviewed video must be saved as pendiente');
  assert.equal(h.readState().shots['1'].done, undefined, 'shot must NOT be marked done');
  assert.equal(h.readState().shots['1'].pendingFile, 'Escena_01.pendiente.mp4');

  // Case 1: retry reviewOnly and Gemini rejects pending -> pending removed, original preserved
  failVideoReview = false;
  badPending = true;
  const retryBad = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(retryBad.ok, true, retryBad.error);
  assert.equal(fs.existsSync(pendingFile), false);
  assert.equal(fileContentSha256(vidFile), originalSha);
  assert.equal(h.readState().shots['1'].pendingFile, undefined);

  // Park another pending video, then approve via reviewOnly -> promoted to Escena_01.mp4
  failVideoReview = true;
  await h.run([{ n: 1 }]);
  assert.equal(fs.existsSync(pendingFile), true);
  const pendingSha = fileContentSha256(pendingFile);
  failVideoReview = false;
  badPending = false;
  const ordersBeforePromote = h.orders.length;
  const retryOk = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(retryOk.ok, true, retryOk.error);
  assert.deepEqual(
    h.orders.slice(ordersBeforePromote).map((o) => o.prodKind),
    ['REVIEW'],
    'reviewOnly must run ONLY REVIEW'
  );
  assert.equal(fs.existsSync(pendingFile), false);
  assert.equal(fileContentSha256(vidFile), pendingSha);
  assert.equal(h.readState().verdicts['1'].verdict, 'ok');
});

test('Skeptic C1: sceneFileMark detects same-size same-mtime swaps and shotPromptMark detects prompt edits', async () => {
  const dir = path.join(base, 'c1-swap');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'Escena_01.mp4');
  const fixedTime = new Date(Date.now() - 120_000);
  fs.writeFileSync(f, film(1, 50_000));
  fs.utimesSync(f, fixedTime, fixedTime);
  const markA = sceneFileMark(f);
  assert.match(markA, /^sha256:[a-f0-9]{24}:50012$/);

  fs.writeFileSync(f, film(2, 50_000));
  fs.utimesSync(f, fixedTime, fixedTime);
  const markB = sceneFileMark(f);
  assert.notEqual(markB, markA, 'same size and identical mtime with different bytes MUST produce a different mark');

  assert.notEqual(
    shotPromptMark({ imagePrompt: 'Old reef at dawn', videoPrompt: 'Slow push' }),
    shotPromptMark({ imagePrompt: 'New ship at night', videoPrompt: 'Slow push' })
  );

  // Swap video bytes mid-review inside runPovShots -> verdict must NOT be attached
  const h = makeProdHarness('c1-mid-review', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      const target = path.join(ctx.outDir, 'Escena_01.mp4');
      const mt = fs.statSync(target).mtime;
      fs.writeFileSync(target, film(9, fs.statSync(target).size - 12));
      fs.utimesSync(target, mt, mt);
      return { text: says('✅') };
    }
    return undefined;
  });
  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  fs.writeFileSync(vidFile, film(1, 50_000));
  const out = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(h.readState().verdicts?.['1'], undefined, 'verdict must NOT attach when bytes changed during review');
  assert.match(out.warnings.join(' '), /cambió durante la revisión/i);
});

test('Skeptic F: createShortReview freezes SHA-256 and questionFields at enqueue and discards review if file changes', async () => {
  const workDir = path.join(base, 'f-review');
  fs.mkdirSync(workDir, { recursive: true });
  const videoFile = path.join(workDir, 'piece.mp4');
  fs.writeFileSync(videoFile, film(7, 40_000));
  const frozenSha = fileContentSha256(videoFile);
  const orders: any[] = [];
  let dynamicTranscript = 'TRANSCRIPT_B_SHOULD_NOT_BE_USED';

  const rev = createShortReview({
    workDir: path.join(workDir, 'tmp'),
    ffmpegPath: () => ffmpeg,
    enqueueOrder: (cmd) => orders.push(cmd),
    dropOrder: () => {},
    busyReason: () => '',
    questionFor: () => ({
      question: 'viral',
      fields: {
        LANG_CODE: 'ES',
        START_SEC: '0',
        END_SEC: '10',
        EXPECTED_TRANSCRIPT: dynamicTranscript,
        LAST_WORDS: 'wrong tail',
      },
      title: 'T',
    }),
    maxParallel: 1,
    pollMs: 15,
    orderTimeoutMs: 5000,
    log: () => {},
  });

  const piece: ShortPiece = {
    kind: 'viral',
    id: 'vc-f1',
    docId: 'doc-x',
    lang: 'es',
    title: 'Frozen test',
    file: videoFile,
    fileSha256: frozenSha,
    questionFields: {
      LANG_CODE: 'ES',
      START_SEC: '0',
      END_SEC: '10',
      EXPECTED_TRANSCRIPT: 'TRANSCRIPT_A_FROZEN',
      LAST_WORDS: 'right tail',
    },
    resultFile: path.join(workDir, 'rev1.json'),
  };
  rev.add(piece);
  const waitOrder = async (count: number) => {
    const until = Date.now() + 5000;
    while (orders.length < count && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    assert.ok(orders.length >= count);
  };
  await waitOrder(1);
  assert.match(orders[0].prompt, /TRANSCRIPT_A_FROZEN/);
  assert.doesNotMatch(orders[0].prompt, /TRANSCRIPT_B_SHOULD_NOT_BE_USED/);
  rev.handleRemoteResult({
    remoteCommandId: orders[0].commandId,
    text: 'NOTA | 8/10\nVEREDICTO | publicar\nRESUMEN | Bien\nFALLO | ninguno\nFIN DEL INFORME',
  });
  const waitResult = async (f: string) => {
    const until = Date.now() + 5000;
    while (!fs.existsSync(f) && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    assert.ok(fs.existsSync(f));
  };
  await waitResult(piece.resultFile);
  assert.equal(readShortResult(piece.resultFile)?.fileSha256, frozenSha);

  // Mid-review file swap MUST discard the result
  const piece2: ShortPiece = { ...piece, id: 'vc-f2', resultFile: path.join(workDir, 'rev2.json') };
  rev.add(piece2);
  await waitOrder(2);
  fs.writeFileSync(videoFile, film(99, 40_000));
  rev.handleRemoteResult({
    remoteCommandId: orders[1].commandId,
    text: 'NOTA | 9/10\nVEREDICTO | publicar\nRESUMEN | Bien\nFALLO | ninguno\nFIN DEL INFORME',
  });
  await waitResult(piece2.resultFile);
  assert.equal(readShortResult(piece2.resultFile)?.status, 'failed');
  assert.match(String(readShortResult(piece2.resultFile)?.error), /cambió mientras Gemini lo revisaba/i);
});

test('Skeptic G: createFlowLaneController enforces single lane, prunes dead owners, and blocks concurrent own-scenes Flow runs', async () => {
  let pidAlive = true;
  const lane = createFlowLaneController({ isPidAlive: () => pidAlive });
  let aliveCb = true;
  const c1 = lane.acquire('flow-doc:v36', { isAlive: () => aliveCb });
  assert.equal(c1.ok, true);
  const c2 = lane.acquire('flow-own:t1');
  assert.equal(c2.ok, false);
  assert.match(String(c2.busyReason), /flow-doc:v36/);

  // Explicit release frees lane
  c1.release?.();
  const c3 = lane.acquire('flow-own:t2', { ownerPid: 99999 });
  assert.equal(c3.ok, true);
  // Dead PID prunes orphan
  pidAlive = false;
  assert.equal(lane.busyReason(), '');
  // Dead isAlive callback prunes orphan
  pidAlive = true;
  const c4 = lane.acquire('flow-doc:v37', { isAlive: () => aliveCb });
  assert.equal(c4.ok, true);
  aliveCb = false;
  assert.equal(lane.busyReason(), '');

  // Wired into runPovShots: held Flow lane blocks own-scene Flow run cleanly
  const busyLane = createFlowLaneController();
  const held = busyLane.acquire('flow-doc:activo');
  assert.equal(held.ok, true);
  const h = makeProdHarness('g-flow-busy', () => undefined, {
    acquireFlowLane: (o: string, opts: any) => busyLane.acquire(o, opts),
    openOwnFlowDriver: async () => {
      throw new Error('must not open Flow driver when lane is busy');
    },
  });
  const out = await h.run([{ n: 1 }], 'FLOW');
  assert.equal(out.ok, false);
  assert.match(String(out.error), /ocupado/i);
  held.release?.();
});

test('Skeptic D2, E & anyway: server.ts and UI preserve required stale-tab, failed-recheck, and forcedOverride contracts', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/OwnScenesRun.tsx'), 'utf8');
  const origSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralOriginalPanel.tsx'), 'utf8');
  const trailerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralTrailerPanel.tsx'), 'utf8');

  // D2: failed re-check keeps previous verdict AND exposes lastAttemptError
  assert.match(serverSrc, /lastAttemptError:\s*job\.error/);
  assert.match(serverSrc, /error:\s*liveErr\s*\|\|\s*persistedErr/);
  assert.match(panelSrc, /Último intento fallido \(no sustituye el anterior\)/);
  assert.match(panelSrc, /Último veredicto anterior del guion/);

  // E: stale-tab baseAt + onlyIfBad 409 conflict checks
  assert.match(serverSrc, /req\.body\?\.baseAt\s*!==\s*undefined[\s\S]{0,160}status\(409\)/);
  assert.match(serverSrc, /req\.body\?\.onlyIfBad\s*===\s*true[\s\S]{0,240}status\(409\)/);
  assert.match(panelSrc, /onlyIfBad:\s*true/);
  assert.match(panelSrc, /baseAt:\s*props\.recipeVersion/);
  assert.match(origSrc, /recipeVersion=\{info\?\.at\}/);
  assert.match(trailerSrc, /recipeVersion=\{loadedDraftAtRef\.current\}/);

  // anyway: 409 without anyway, explicit confirm + logged forcedOverride when true
  assert.match(serverSrc, /\[Viral\][\s\S]{0,120}anyway=true[\s\S]{0,220}forcedOverride/);
  assert.match(serverSrc, /\[Tráiler\][\s\S]{0,120}anyway=true[\s\S]{0,260}forcedOverride/);
  assert.match(origSrc, /window\.confirm/);
  assert.match(trailerSrc, /window\.confirm/);
});
