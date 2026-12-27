import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
  FlowCdpDriver,
  checkFlowCreditsBudget,
} from '../server/flowCdpDriver';
import { GEMINI_PROD_REVIEW_STAGE, registerGeminiProductionRoutes } from '../server/geminiProduction';
import { decideClipVideoRoute } from '../server/peopleClipRouting';

process.env.HUELLAS_SIN_VISION = '1';

const openForReal = FlowCdpDriver.open;
const warnForReal = console.warn;
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-first-'));
const jpgA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, 7)]);
const jpgADataUrl = `data:image/jpeg;base64,${jpgA.toString('base64')}`;
const mp4Bytes = (tag: number) =>
  Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, tag)]);

let saverPort = 0;
let saverServer: http.Server;

before(async () => {
  console.warn = () => {};
  saverServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const { folderPath, subFolder, fileName, dataUrl } = JSON.parse(body);
      const savedPath = path.join(folderPath, subFolder, fileName);
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, savedPath, fileName }));
    });
  });
  saverServer.keepAliveTimeout = 65_000;
  await new Promise<void>((r) => saverServer.listen(0, '127.0.0.1', r));
  saverPort = (saverServer.address() as AddressInfo).port;
});

after(() => {
  console.warn = warnForReal;
  (FlowCdpDriver as any).open = openForReal;
  saverServer?.close();
  fs.rmSync(baseTmp, { recursive: true, force: true });
});

const GOVERNOR_REF: any = {
  id: '@Colonial_Governor_1720',
  tag: '@Colonial_Governor_1720',
  category: 'persona',
  description: 'Governor',
  prompt: 'Create a 6-view character reference sheet of a 55-year-old colonial governor.',
};

const peopleClip = (n: number) => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of the 55-year-old colonial governor beside a wooden table in 1720`,
  videoPrompt: `Clip ${n}: The 55-year-old colonial governor turns slowly toward the window.`,
});

const emptyClip = (n: number) => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of a wide empty harbour at sunrise with zero people present`,
  videoPrompt: `Clip ${n}: Slow dolly along the empty pier at sunrise.`,
});

interface StudioOpts {
  name: string;
  clips: any[];
  references?: any[];
  externalVidsBusyReason?: () => string;
  creditCardText?: string;
  vidsReply?: (cmd: any, nth: number) => { ok: boolean; error?: string; rateLimited?: boolean; tag?: number };
  reviewReply?: (prompt: string) => string;
}

function makeFlowAutoStudio(opts: StudioOpts) {
  const dataDir = path.join(baseTmp, `${opts.name}-data`);
  const folder = path.join(baseTmp, `${opts.name}-doc`);
  const clipsDir = path.join(folder, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const doc: any = {
    id: `doc-${opts.name}`,
    title: opts.name,
    clips: opts.clips,
    references: opts.references || [],
  };
  const library = new Set<string>();
  const flowVideoOrders: Array<{ prompt: string; maxCreditsPerItem?: number }> = [];
  const vidsOrders: any[] = [];
  let vidsCalls = 0;

  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);

  const call = async (key: string, body: any = {}) => {
    let status = 200;
    let json: any = null;
    const res: any = {
      status: (c: number) => ((status = c), res),
      json: (j: any) => ((json = j), res),
      on: () => {},
      writableEnded: false,
    };
    await routes.get(key)({ body, query: body, headers: {} }, res);
    return { status, json };
  };

  const api: any = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: saverPort,
      readDocumentaries: () => [doc],
      peekDocumentary: () => doc,
      resolveDocFolder: () => folder,
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => '/usr/bin/true',
      orderClaimedAt: () => Date.now(),
      isLocalCaller: () => true,
      linkClipVideo: () => {},
      ...(opts.externalVidsBusyReason ? { externalVidsBusyReason: opts.externalVidsBusyReason } : {}),
      enqueueGeminiOrder: (cmd: any) => {
        if (cmd.prodKind === 'VIDS') {
          vidsCalls += 1;
          vidsOrders.push(cmd);
          const reply = opts.vidsReply
            ? opts.vidsReply(cmd, vidsCalls)
            : { ok: true, tag: 10 + vidsCalls };
          setTimeout(() => {
            if (reply.ok) {
              void call('POST /api/gemini-prod/order-result', {
                commandId: cmd.commandId,
                ok: true,
                dataUrl: `data:video/mp4;base64,${mp4Bytes(reply.tag || 10 + vidsCalls).toString('base64')}`,
              });
            } else {
              void call('POST /api/gemini-prod/order-result', {
                commandId: cmd.commandId,
                ok: false,
                error: reply.error || 'Vids falló.',
                rateLimited: Boolean(reply.rateLimited),
              });
            }
          }, 5);
          return;
        }
        if (cmd.prodKind === 'REVIEW') {
          const text = cmd.preAnimate
            ? 'RESUMEN: Bien.\nVEREDICTO: ✅'
            : opts.reviewReply?.(cmd.prompt) || 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
          setTimeout(
            () =>
              api.handleRemoteResult({
                stageNumber: GEMINI_PROD_REVIEW_STAGE,
                remoteCommandId: cmd.commandId,
                text,
              }),
            5
          );
        }
      },
    } as any
  );

  const flowNameIn = (item: string) =>
    (/fix the name to (\S+)\s*$/.exec(item) || /\[Image Name: ([^\]]+)\]/.exec(item))?.[1] || '';

  let takeCounter = 50;
  const driver: any = {
    refuseCredits: false,
    creditsRefused: false,
    creditsQuestionOpen: false,
    approveOnce: false,
    attachToFlowTab: async () => ({ targetId: 't', url: '' }),
    ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/p1', chatUrl: '' }),
    sendPromptAndWait: async (prompt: string, o: any = {}) => {
      const isVideo = /\bOmni\s+1\.2\s+Flash\b|\bVeo\s+3\.1\b/i.test(prompt);
      if (isVideo) {
        flowVideoOrders.push({ prompt, maxCreditsPerItem: o.maxCreditsPerItem });
        if (/\bOmni\s+1\.2\s+Flash\b/i.test(prompt) && opts.creditCardText) {
          const chk = checkFlowCreditsBudget(opts.creditCardText, {
            expectedFree: false,
            maxCreditsPerItem: o.maxCreditsPerItem ?? FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
          });
          if (!chk.allowed) {
            return { ok: false, blocked: true, blockedReason: chk.reason || 'Excede 24 cr' };
          }
        }
      }
      for (const item of prompt.split('\n\n').slice(1)) {
        const made = flowNameIn(item);
        if (made) library.add(made);
      }
      for (const m of prompt.matchAll(/Clip_\d+_generate_a_video_in_16_9/g)) library.add(m[0]);
      for (const m of prompt.matchAll(/Inicial_\d+_create_an_image_in_16_9/g)) library.add(m[0]);
      return { ok: true, projectUrl: 'https://flow.google.com/project/p1', chatUrl: '' };
    },
    sendPromptNonBlocking: async (prompt: string) => driver.sendPromptAndWait(prompt),
    waitForAgentIdle: async () => ({ ok: true }),
    findExistingMediaNames: async (names: string[]) => ({
      ok: true,
      found: new Set(names.filter((n) => library.has(n))),
      missing: names.filter((n) => !library.has(n)),
      activePercentCount: 0,
    }),
    waitForMediaItemsReady: async (names: string[]) => ({
      ok: true,
      found: new Set(names.filter((n) => library.has(n))),
      missing: names.filter((n) => !library.has(n)),
      activePercentCount: 0,
    }),
    fetchMediaImageDataUrl: async (n: string) => (library.has(n) ? jpgADataUrl : ''),
    triggerVideo1080pDownload: async (n: string, dir: string) => {
      if (!library.has(n)) return { ok: false, error: `missing ${n}` };
      takeCounter += 1;
      fs.writeFileSync(path.join(dir, `${n}_ab12_1080p.mp4`), mp4Bytes(takeCounter));
      return { ok: true, beforeFiles: new Map() };
    },
    waitForDownloadedFile: async (n: string, dir: string) => ({
      ok: true,
      filePath: path.join(dir, `${n}_ab12_1080p.mp4`),
    }),
    downloadVideo1080p: async (n: string, dir: string) => {
      const r = await driver.triggerVideo1080pDownload(n, dir);
      return r.ok ? driver.waitForDownloadedFile(n, dir) : r;
    },
    close: () => {},
  };

  const produce = async (more: Record<string, any> = {}) => {
    (FlowCdpDriver as any).open = async () => driver;
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'FLOW_AUTO' });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: true, ...more });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    for (let i = 0; i < 600 && api.anyRunning(); i++) {
      await new Promise((ok) => setTimeout(ok, 10));
    }
    assert.equal(api.anyRunning(), false, `${opts.name}: production did not finish`);
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8'));
  };

  return { doc, clipsDir, library, flowVideoOrders, vidsOrders, produce, call };
}

// ============================================================================
// Pure Unit Tests
// ============================================================================

test('decideClipVideoRoute sends people clips to Vids on attempts 1, 2, 4+, Flow Omni (<=24 cr) ONLY on attempt 3, and never pays twice', () => {
  const g = peopleClip(2);
  const refs = [GOVERNOR_REF];

  assert.deepEqual(decideClipVideoRoute({ clip: emptyClip(1), references: refs }), {
    route: 'FLOW_LOWER',
    isPeopleClip: false,
    attemptNumber: 1,
    maxCreditsPerVideo: 0,
  });
  assert.deepEqual(decideClipVideoRoute({ clip: { ...g, isStaticBroll: true }, references: refs }), {
    route: 'FLOW_LOWER',
    isPeopleClip: false,
    attemptNumber: 1,
    maxCreditsPerVideo: 0,
  });
  assert.deepEqual(
    decideClipVideoRoute({ clip: { ...g, endImagePrompt: 'Image 2_END: rear view' }, references: refs }),
    { route: 'FLOW_LOWER', isPeopleClip: false, attemptNumber: 1, maxCreditsPerVideo: 0 }
  );

  // People clip attempts 1, 2 -> free Vids
  assert.deepEqual(decideClipVideoRoute({ clip: g, references: refs, peopleFailedAttempts: 0 }), {
    route: 'VIDS',
    isPeopleClip: true,
    attemptNumber: 1,
    maxCreditsPerVideo: 0,
  });
  assert.deepEqual(decideClipVideoRoute({ clip: g, references: refs, peopleFailedAttempts: 1 }), {
    route: 'VIDS',
    isPeopleClip: true,
    attemptNumber: 2,
    maxCreditsPerVideo: 0,
  });
  // Attempt 3 -> Flow Omni 1.2 Flash capped at 24 cr
  assert.deepEqual(decideClipVideoRoute({ clip: g, references: refs, peopleFailedAttempts: 2 }), {
    route: 'FLOW_OMNI',
    isPeopleClip: true,
    attemptNumber: 3,
    maxCreditsPerVideo: 24,
  });
  // Attempt 4+ -> back to free Vids
  assert.deepEqual(decideClipVideoRoute({ clip: g, references: refs, peopleFailedAttempts: 3 }), {
    route: 'VIDS',
    isPeopleClip: true,
    attemptNumber: 4,
    maxCreditsPerVideo: 0,
  });
  // Already failed in Flow paid -> NEVER pays Flow again for any failed count
  for (const failed of [0, 1, 2, 3, 4]) {
    assert.deepEqual(
      decideClipVideoRoute({ clip: g, references: refs, peopleFailedAttempts: failed, flowPaidFailed: true }),
      { route: 'VIDS', isPeopleClip: true, attemptNumber: failed + 1, maxCreditsPerVideo: 0 }
    );
  }
  // Confirm zero Titanic exception in routing module
  const routingSrc = fs.readFileSync(path.resolve('server/peopleClipRouting.ts'), 'utf8');
  assert.ok(!/titanic/i.test(routingSrc), 'Titanic pilot must not be special-cased in code');
});

// ============================================================================
// Real FLOW_AUTO Loop Tests
// ============================================================================

test('attempts 1 and 2 on a people clip stay FREE in Google Vids and send zero Flow video orders', async () => {
  let videoReviews = 0;
  const s = makeFlowAutoStudio({
    name: 'vids-attempts-1-2',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        videoReviews += 1;
        if (videoReviews === 1) return 'RESUMEN: Parpadeo en intento 1.\nVEREDICTO: ❌\nCAUSA: video';
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  s.library.add(GOVERNOR_REF.tag);
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(s.vidsOrders.length, 2, 'attempts 1 and 2 must both run in Vids');
  assert.equal(s.flowVideoOrders.length, 0, 'zero Flow video orders on attempts 1 and 2');
  assert.equal(job.clips['1'].video, 'done');
  assert.equal(job.clips['1'].lastVideoEngine, 'VIDS');
  assert.equal(job.clips['1'].peopleFailedAttempts, 1);
  assert.ok(!job.clips['1'].flowPaidFailed);
});

test('attempt 3 moves to Flow Omni 1.2 Flash capped at 24 cr, and blocks when Flow asks >24 cr', async () => {
  // Happy path: Flow asks 24 cr -> allowed
  let videoReviewsOk = 0;
  const sOk = makeFlowAutoStudio({
    name: 'omni-attempt3-ok',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    creditCardText: 'Generate 1 video, costing 24 credits?',
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        videoReviewsOk += 1;
        if (videoReviewsOk <= 2) return `RESUMEN: Fallo intento ${videoReviewsOk}.\nVEREDICTO: ❌\nCAUSA: video`;
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  sOk.library.add(GOVERNOR_REF.tag);
  const jobOk = await sOk.produce();
  assert.equal(jobOk.phase, 'done', jobOk.lastError);
  assert.equal(sOk.vidsOrders.length, 2);
  assert.equal(sOk.flowVideoOrders.length, 1);
  assert.match(sOk.flowVideoOrders[0].prompt, /Omni 1\.2 Flash/);
  assert.equal(sOk.flowVideoOrders[0].maxCreditsPerItem, 24);
  assert.equal(jobOk.clips['1'].lastVideoEngine, 'FLOW_OMNI');

  // Over-budget path: Flow asks 30 cr -> blocked without paying
  let videoReviewsBlock = 0;
  const sBlock = makeFlowAutoStudio({
    name: 'omni-attempt3-over24',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    creditCardText: 'Generate 1 video, costing 30 credits?',
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        videoReviewsBlock += 1;
        if (videoReviewsBlock <= 2) return `RESUMEN: Fallo intento ${videoReviewsBlock}.\nVEREDICTO: ❌\nCAUSA: video`;
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  sBlock.library.add(GOVERNOR_REF.tag);
  const jobBlock = await sBlock.produce();
  assert.equal(jobBlock.phase, 'error');
  assert.match(jobBlock.lastError || '', /30 cr|30 créditos/i);
  assert.equal(sBlock.vidsOrders.length, 2);
  assert.equal(sBlock.flowVideoOrders.length, 1);
});

test('clip that already failed in Flow Omni NEVER pays a second time on retry or manual redo', async () => {
  let videoReviews = 0;
  const s = makeFlowAutoStudio({
    name: 'never-pay-twice',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    creditCardText: 'Generate 1 video, costing 24 credits?',
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        videoReviews += 1;
        if (videoReviews <= 3) return `RESUMEN: Fallo ${videoReviews}.\nVEREDICTO: ❌\nCAUSA: video`;
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  s.library.add(GOVERNOR_REF.tag);
  const firstRun = await s.produce();
  assert.equal(firstRun.clips['1'].flowPaidFailed, true);
  assert.equal(firstRun.clips['1'].peopleFailedAttempts, 3);
  assert.equal(s.flowVideoOrders.length, 1);

  // Manual "Rehacer video" after failed paid Flow MUST go back to FREE Vids, never Flow Omni again
  const secondRun = await s.produce({ onlyClips: [1], redo: true });
  assert.equal(secondRun.phase, 'done', secondRun.lastError);
  assert.equal(s.flowVideoOrders.length, 1, 'Flow paid must NOT be called a second time');
  assert.equal(s.vidsOrders.length, 3, 'attempt 4 must route back to free Vids');
  assert.equal(secondRun.clips['1'].lastVideoEngine, 'VIDS');

  // Pre-existing *_Clip_Flow_1080p_*.mp4 on disk + manual "Rehacer video" -> straight to free Vids
  const sExisting = makeFlowAutoStudio({
    name: 'existing-flow-file',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
  });
  sExisting.library.add(GOVERNOR_REF.tag);
  fs.writeFileSync(path.join(sExisting.clipsDir, '01_Clip_Flow_1080p_Governor.mp4'), mp4Bytes(99));
  const redoJob = await sExisting.produce({ onlyClips: [1], redo: true });
  assert.equal(redoJob.phase, 'done', redoJob.lastError);
  assert.equal(sExisting.flowVideoOrders.length, 0, 'pre-existing Flow file redo must not pay Flow again');
  assert.equal(sExisting.vidsOrders.length, 1);
  assert.equal(redoJob.clips['1'].flowPaidFailed, true);
});

test('busy, failing, or rate-limited Vids NEVER jumps to Flow paid while non-people clips continue', async () => {
  // Case A: externalVidsBusyReason
  const sBusy = makeFlowAutoStudio({
    name: 'vids-busy-no-jump',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    externalVidsBusyReason: () => 'otro documental usando Vids',
  });
  sBusy.library.add(GOVERNOR_REF.tag);
  const jobBusy = await sBusy.produce();
  assert.equal(jobBusy.phase, 'done', jobBusy.lastError);
  assert.equal(jobBusy.clips['1'].video, 'done');
  assert.equal(jobBusy.clips['2'].video, 'pending');
  assert.match(jobBusy.clips['2'].note || '', /no salta a Flow pagado/i);
  assert.equal(jobBusy.clips['2'].peopleFailedAttempts || 0, 0);
  assert.equal(sBusy.vidsOrders.length, 0);
  assert.equal(sBusy.flowVideoOrders.length, 1);
  assert.doesNotMatch(sBusy.flowVideoOrders[0].prompt, /Omni 1\.2 Flash/);

  // Case B: Vids failure
  const sFail = makeFlowAutoStudio({
    name: 'vids-fail-no-jump',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    vidsReply: () => ({ ok: false, error: 'Vids cayó' }),
  });
  sFail.library.add(GOVERNOR_REF.tag);
  const jobFail = await sFail.produce();
  assert.equal(jobFail.phase, 'done', jobFail.lastError);
  assert.equal(jobFail.clips['1'].video, 'done');
  assert.equal(jobFail.clips['2'].video, 'pending');
  assert.match(jobFail.clips['2'].note || '', /nunca salta a Flow pagado/i);
  assert.equal(jobFail.clips['2'].peopleFailedAttempts || 0, 0);
  assert.equal(sFail.vidsOrders.length, 1);
  assert.equal(sFail.flowVideoOrders.length, 1);
  assert.doesNotMatch(sFail.flowVideoOrders[0].prompt, /Omni 1\.2 Flash/);

  // Case C: Vids rate-limit
  const sLimit = makeFlowAutoStudio({
    name: 'vids-limit-no-jump',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    vidsReply: () => ({ ok: false, error: 'Too many requests', rateLimited: true }),
  });
  sLimit.library.add(GOVERNOR_REF.tag);
  const jobLimit = await sLimit.produce();
  assert.equal(jobLimit.phase, 'done', jobLimit.lastError);
  assert.equal(jobLimit.clips['1'].video, 'done');
  assert.equal(jobLimit.clips['2'].video, 'pending');
  assert.equal(jobLimit.clips['2'].peopleFailedAttempts || 0, 0);
  assert.equal(sLimit.flowVideoOrders.length, 1);
  assert.doesNotMatch(sLimit.flowVideoOrders[0].prompt, /Omni 1\.2 Flash/);
});
