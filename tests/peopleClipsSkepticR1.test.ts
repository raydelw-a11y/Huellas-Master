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
import { applyPaidReservationPolicy, decideClipVideoRoute } from '../server/peopleClipRouting';
import { createVidsLaneController } from '../server/vidsLaneLock';

process.env.HUELLAS_SIN_VISION = '1';

const openForReal = FlowCdpDriver.open;
const warnForReal = console.warn;
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-skeptic-r1-'));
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

const peopleClip = (n: number, id = `clip-people-${n}`, suffix = '') => ({
  id,
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of the 55-year-old colonial governor beside a wooden table${suffix}`,
  videoPrompt: `Clip ${n}: The 55-year-old colonial governor turns slowly toward the window${suffix}.`,
  narrationSegment: `El gobernador habla en la sala${suffix}.`,
});

const emptyClip = (n: number, id = `clip-empty-${n}`) => ({
  id,
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of a wide empty harbour at sunrise with zero people present`,
  videoPrompt: `Clip ${n}: Slow dolly along the empty pier at sunrise.`,
  narrationSegment: `El puerto vacío amanece en silencio.`,
});

interface RigOpts {
  name: string;
  dataDir?: string;
  folder?: string;
  clips: any[];
  references?: any[];
  library?: Set<string>;
  vidsReply?: (cmd: any, nth: number) => { ok: boolean; error?: string; rateLimited?: boolean; tag?: number };
  reviewReply?: (prompt: string, attachPaths: string[]) => string;
  reviewFail?: (prompt: string) => { failed?: boolean; rateLimited?: boolean; error?: string } | null;
  fetchImage?: (name: string) => Promise<string>;
  onFlowSend?: (prompt: string, opts: any, dataDir: string, docId: string) => Promise<{ ok: boolean; blocked?: boolean; blockedReason?: string } | null>;
  onLink?: (clipNumber: number, fileName: string) => void;
  acquireVidsLane?: (owner: string) => { ok: boolean; busyReason?: string; release?: () => void };
  seedJob?: (dataDir: string, docId: string, clipsDir: string) => void;
}

function makeRig(opts: RigOpts) {
  const dataDir = opts.dataDir || path.join(baseTmp, `${opts.name}-data`);
  const folder = opts.folder || path.join(baseTmp, `${opts.name}-doc`);
  const clipsDir = path.join(folder, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const doc: any = {
    id: `doc-${opts.name}`,
    title: opts.name,
    clips: opts.clips,
    references: opts.references || [],
  };
  if (opts.seedJob) opts.seedJob(dataDir, doc.id, clipsDir);
  const library = opts.library || new Set<string>();
  const flowVideoOrders: Array<{ prompt: string; maxCreditsPerItem?: number; maxTotalCredits?: number; again?: string[] }> = [];
  const vidsOrders: any[] = [];
  let vidsCalls = 0;
  let takeCounter = 80;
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
      linkClipVideo: (_d: string, _r: string, n: number, f: string) => opts.onLink?.(n, f),
      ...(opts.acquireVidsLane ? { acquireVidsLane: opts.acquireVidsLane } : {}),
      enqueueGeminiOrder: (cmd: any) => {
        if (cmd.prodKind === 'VIDS') {
          vidsCalls += 1;
          vidsOrders.push(cmd);
          const reply = opts.vidsReply ? opts.vidsReply(cmd, vidsCalls) : { ok: true, tag: 20 + vidsCalls };
          setTimeout(() => {
            if (reply.ok) {
              void call('POST /api/gemini-prod/order-result', {
                commandId: cmd.commandId,
                ok: true,
                dataUrl: `data:video/mp4;base64,${mp4Bytes(reply.tag || 20 + vidsCalls).toString('base64')}`,
              });
            } else {
              void call('POST /api/gemini-prod/order-result', {
                commandId: cmd.commandId,
                ok: false,
                error: reply.error || 'Vids en límite.',
                rateLimited: Boolean(reply.rateLimited),
              });
            }
          }, 5);
          return;
        }
        if (cmd.prodKind === 'REVIEW') {
          const failObj = cmd.preAnimate ? null : opts.reviewFail?.(cmd.prompt) || null;
          if (failObj) {
            setTimeout(
              () =>
                api.handleRemoteResult({
                  stageNumber: GEMINI_PROD_REVIEW_STAGE,
                  remoteCommandId: cmd.commandId,
                  ...failObj,
                }),
              5
            );
            return;
          }
          const text = cmd.preAnimate
            ? 'RESUMEN: Bien.\nVEREDICTO: ✅'
            : opts.reviewReply?.(cmd.prompt, cmd.attachPaths || []) || 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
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
        flowVideoOrders.push({
          prompt,
          maxCreditsPerItem: o.maxCreditsPerItem,
          maxTotalCredits: o.maxTotalCredits,
          again: o.again,
        });
      }
      if (opts.onFlowSend) {
        const override = await opts.onFlowSend(prompt, o, dataDir, doc.id);
        if (override) return override;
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
    fetchMediaImageDataUrl: async (n: string) =>
      opts.fetchImage ? opts.fetchImage(n) : library.has(n) ? jpgADataUrl : '',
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

  const produce = async (more: Record<string, any> = {}, engine = 'FLOW_AUTO') => {
    (FlowCdpDriver as any).open = async () => driver;
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: true, ...more });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    for (let i = 0; i < 600 && api.anyRunning(); i++) {
      await new Promise((ok) => setTimeout(ok, 10));
    }
    assert.equal(api.anyRunning(), false, `${opts.name}: production did not finish`);
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8'));
  };

  return { doc, dataDir, folder, clipsDir, library, flowVideoOrders, vidsOrders, produce, call, api, driver };
}

test('Skeptic #1: landscape clip coming from GEMINI/VIDS without Flow copy retries in FREE Lower Priority, NEVER Omni 24 cr', async () => {
  let reviews = 0;
  const r = makeRig({
    name: 's1-landscape-gemini',
    clips: [emptyClip(1)],
    seedJob: (dataDir, docId, clipsDir) => {
      const file = '01_Gemini_empty_harbour.mp4';
      fs.writeFileSync(path.join(clipsDir, file), mp4Bytes(11));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'stopped',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              image: 'done',
              video: 'done',
              videoFile: file,
              lastVideoEngine: 'GEMINI',
              imageAttempts: 1,
              videoAttempts: 1,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        reviews += 1;
        if (reviews === 1) return 'RESUMEN: Temblor.\nVEREDICTO: ❌\nCAUSA: video';
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  r.library.add('Inicial_1_create_an_image_in_16_9');
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.flowVideoOrders.filter((o) => /Omni 1\.2 Flash/i.test(o.prompt)).length, 0, 'landscape MUST NEVER use Omni 24 cr');
  const lower = r.flowVideoOrders.filter((o) => /Lower Priority/i.test(o.prompt));
  assert.equal(lower.length, 1, 'landscape from GEMINI must retry in Veo Lower Priority (0 cr)');
  assert.equal(lower[0].maxTotalCredits, 0);
});

test('Skeptic #2: crash between sending Omni attempt 3 and saving writes reservation first, and resume NEVER repays', async () => {
  const sharedDataDir = path.join(baseTmp, 's2-crash-data');
  const sharedFolder = path.join(baseTmp, 's2-crash-doc');
  let sawReservationOnDiskDuringSend = false;
  let crashOnce = true;

  const r1 = makeRig({
    name: 's2-crash',
    dataDir: sharedDataDir,
    folder: sharedFolder,
    clips: [peopleClip(1, 'clip-s2')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-s2',
              image: 'done',
              video: 'pending',
              imageAttempts: 1,
              videoAttempts: 0,
              peopleFailedAttempts: 2,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    onFlowSend: async (prompt, _o, dataDir, docId) => {
      if (/\bOmni\s+1\.2\s+Flash\b/i.test(prompt) && crashOnce) {
        crashOnce = false;
        const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${docId}.json`), 'utf8'));
        const resv = onDisk.clips?.['1']?.paidAttemptReservation;
        sawReservationOnDiskDuringSend = Boolean(
          resv && resv.clipKey && resv.clipNumber === 1 && resv.attempt === 3 && resv.at > 0
        );
        throw new Error('CRASH_MID_SEND');
      }
      return null;
    },
  });
  const crashedJob = await r1.produce();
  assert.equal(crashedJob.phase, 'error');
  assert.equal(sawReservationOnDiskDuringSend, true, 'paidAttemptReservation MUST be persisted on disk BEFORE sending Omni');

  // 2a: video IS present in Flow -> download without sending another Omni order
  const r2a = makeRig({
    name: 's2-crash',
    dataDir: sharedDataDir,
    folder: sharedFolder,
    clips: [peopleClip(1, 'clip-s2')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9', 'Clip_1_generate_a_video_in_16_9']),
  });
  const foundJob = await r2a.produce();
  assert.equal(foundJob.phase, 'done', foundJob.lastError);
  assert.equal(r2a.flowVideoOrders.length, 0, 'resume must download existing Flow Omni clip instead of repaying');

  // 2b: video is NOT present in Flow -> NEVER repay; fall back to free Vids and warn
  const dataDir2b = path.join(baseTmp, 's2b-crash-data');
  const folder2b = path.join(baseTmp, 's2b-crash-doc');
  fs.cpSync(sharedDataDir, dataDir2b, { recursive: true });
  // Restore pre-download crashed job state
  fs.writeFileSync(
    path.join(dataDir2b, 'gemini-production', 'doc-s2-crash.json'),
    JSON.stringify(crashedJob, null, 2)
  );
  const r2b = makeRig({
    name: 's2-crash',
    dataDir: dataDir2b,
    folder: folder2b,
    clips: [peopleClip(1, 'clip-s2')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
  });
  const missJob = await r2b.produce();
  assert.equal(missJob.phase, 'done', missJob.lastError);
  assert.equal(r2b.flowVideoOrders.length, 0, 'missing clip after unresolved paid reservation MUST NOT repay Omni');
  assert.equal(r2b.vidsOrders.length, 1, 'missing clip after unresolved paid reservation must go FREE to Vids');
  assert.equal(missJob.clips['1'].flowPaidFailed, true);
  assert.ok(missJob.clips['1'].paidAttemptReservation, 'unresolved missing reservation MUST be kept (Skeptic R2 #2)');
});

test('Skeptic #3: renumbering clips preserves paid failure history by permanent clip identity', async () => {
  const sharedDataDir = path.join(baseTmp, 's3-renum-data');
  const sharedFolder = path.join(baseTmp, 's3-renum-doc');
  const clipA1 = peopleClip(1, 'clip-gov-a', ' — scene A');
  let rev = 0;

  const r1 = makeRig({
    name: 's3-renum',
    dataDir: sharedDataDir,
    folder: sharedFolder,
    clips: [clipA1],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag]),
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        rev += 1;
        if (rev <= 3) return `RESUMEN: Malo ${rev}.\nVEREDICTO: ❌\nCAUSA: video`;
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  const job1 = await r1.produce();
  assert.equal(job1.clips['1'].flowPaidFailed, true);
  assert.equal(r1.flowVideoOrders.length, 1);

  // Renumber: new clip B takes #1, old clip A moves to #2
  const clipB1 = peopleClip(1, 'clip-new-b', ' — brand new scene B');
  const clipA2 = peopleClip(2, 'clip-gov-a', ' — scene A');
  const r2 = makeRig({
    name: 's3-renum',
    dataDir: sharedDataDir,
    folder: sharedFolder,
    clips: [clipB1, clipA2],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag]),
  });
  const job2 = await r2.produce({ onlyClips: [1, 2], redo: true });
  assert.equal(job2.phase, 'done', job2.lastError);
  assert.equal(r2.flowVideoOrders.length, 0, 'neither new clip B (#1) nor moved clip A (#2) may pay Omni here');
  assert.equal(job2.clips['1'].flowPaidFailed, undefined, 'brand new clip B at #1 must NOT inherit clip A flowPaidFailed');
  assert.equal(job2.clips['2'].flowPaidFailed, true, 'moved clip A at #2 MUST keep its flowPaidFailed across renumbering');
});

test('Skeptic #4: Vids rate-limit exposes visible vidsPendingClips list and retry button clears it when Vids recovers', async () => {
  let limitOn = true;
  const r = makeRig({
    name: 's4-vids-list',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag]),
    vidsReply: () => (limitOn ? { ok: false, error: 'Too many requests', rateLimited: true } : { ok: true, tag: 55 }),
  });
  const job1 = await r.produce();
  assert.equal(job1.phase, 'done', job1.lastError);
  const st1 = (await r.call('GET /api/gemini-prod/status', { docId: r.doc.id })).json;
  assert.deepEqual(st1.vidsPendingClips, [2]);
  assert.match(String(st1.vidsPendingReason || ''), /Too many requests|límite/i);
  assert.ok(st1.clips.find((c: any) => c.n === 2)?.waitingForVids);

  limitOn = false;
  const job2 = await r.produce({ onlyClips: st1.vidsPendingClips });
  assert.equal(job2.phase, 'done', job2.lastError);
  const st2 = (await r.call('GET /api/gemini-prod/status', { docId: r.doc.id })).json;
  assert.deepEqual(st2.vidsPendingClips, []);

  const uiSrc = fs.readFileSync(path.resolve('src/components/GeminiProductionPanel.tsx'), 'utf8');
  assert.match(uiSrc, /vidsPendingClips/);
  assert.match(uiSrc, /Reintentar.*Vids/i);
});

test('Skeptic #5: Vids lane is reserved BEFORE preparing image (no TOCTOU) and server.ts has no blind 15-min expiry', async () => {
  let laneOwner = '';
  let sawConcurrentReject = false;
  let releaseCalled = false;
  const r = makeRig({
    name: 's5-vids-lock',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId) => {
      // Seed an already-approved imageCheck so Step B skips prefetching and runVidsClipInFlowAuto itself fetches/prepares the image!
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              image: 'done',
              video: 'pending',
              imageCheck: { verdict: 'ok', summary: 'ok', mustSee: '', mustNot: '', at: Date.now() },
              imageAttempts: 1,
              videoAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    acquireVidsLane: (owner: string) => {
      if (laneOwner) return { ok: false, busyReason: `ocupado por ${laneOwner}` };
      laneOwner = owner;
      return {
        ok: true,
        release: () => {
          releaseCalled = true;
          if (laneOwner === owner) laneOwner = '';
        },
      };
    },
    fetchImage: async () => {
      await new Promise((ok) => setTimeout(ok, 40));
      // A second caller trying to grab Vids while image is being prepared MUST see busy!
      sawConcurrentReject = laneOwner !== '';
      return jpgADataUrl;
    },
  });
  const job = await r.produce({ review: false });
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(sawConcurrentReject, true, 'Vids lane MUST be acquired BEFORE fetching/preparing the image');
  assert.equal(releaseCalled, true, 'Vids lane MUST be released in finally');
  assert.equal(laneOwner, '');

  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const idx = serverSrc.indexOf('registerGeminiProductionRoutes(app,');
  const block = serverSrc.slice(idx, idx + 2500);
  assert.doesNotMatch(block, /15\s*\*\s*60\s*\*\s*1000/, 'must NOT expire live Vids commands after 15 minutes');
  assert.match(block, /acquireVidsLane/);
});

test('Skeptic #6: failed download of corrected image does NOT animate the old image or spend an attempt', async () => {
  let rev = 0;
  let allowFreshFetch = true;
  const r = makeRig({
    name: 's6-fresh-img',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag]),
    fetchImage: async () => {
      if (!allowFreshFetch) return '';
      return jpgADataUrl;
    },
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        rev += 1;
        if (rev === 1) {
          allowFreshFetch = false;
          return 'RESUMEN: Fondo mal.\nVEREDICTO: ❌\nCAUSA: imagen';
        }
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.vidsOrders.length, 1, 'MUST NOT animate the old image in Vids when corrected image download failed');
  assert.equal(job.clips['1'].video, 'pending');
  assert.match(job.clips['1'].note || '', /imagen inicial corregida/i);
  assert.equal(job.clips['1'].videoAttempts, 1, 'must NOT spend another video attempt without fresh image');
});

test('Skeptic #7: Vids replacement keeps good video until review passes, and credit guard refuses ambiguous credits BEFORE clicking Approve', async () => {
  // 7a: staging preserves existing good file & avoids linkClipVideo until review says OK
  const linkedFiles: string[] = [];
  const goodBytes = mp4Bytes(42);
  let rev = 0;
  let origIntactWhenRetrying = false;
  let linkedWhenRetrying = -1;
  const r = makeRig({
    name: 's7-keep-good',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag]),
    onLink: (_n, f) => linkedFiles.push(f),
    onFlowSend: async (prompt) => {
      if (/\bOmni\s+1\.2\s+Flash\b/i.test(prompt)) {
        const origPath = path.join(baseTmp, 's7-keep-good-doc', '05_Clips_Video', '01_Clip_Good_Original.mp4');
        origIntactWhenRetrying = fs.existsSync(origPath) && fs.readFileSync(origPath).equals(goodBytes);
        linkedWhenRetrying = linkedFiles.length;
      }
      return null;
    },
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '01_Clip_Good_Original.mp4'), goodBytes);
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-people-1',
              image: 'done',
              video: 'done',
              videoFile: '01_Clip_Good_Original.mp4',
              review: { verdict: 'bad', cause: 'video', summary: 'prev', at: Date.now(), videoFile: '01_Clip_Good_Original.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        rev += 1;
        if (rev === 1) return 'RESUMEN: Candidato malo.\nVEREDICTO: ❌\nCAUSA: video';
      }
      return 'RESUMEN: Candidato bueno.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  const job = await r.produce({ onlyClips: [1], redo: true });
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.vidsOrders.length, 1);
  assert.equal(r.flowVideoOrders.length, 1);
  assert.equal(origIntactWhenRetrying, true, 'original good video MUST remain intact in 05_Clips_Video while rejected candidate retries');
  assert.equal(linkedWhenRetrying, 0, 'linkClipVideo MUST NOT be called for rejected candidate');
  assert.equal(linkedFiles.length, 1, `linkClipVideo must ONLY be called after passing review (got ${linkedFiles.length}: ${linkedFiles.join(', ')})`);

  // 7b: real FlowCdpDriver.tryApproveCreditsPrompt refuses unparseable credit card and >24 cr BEFORE clicking Approve
  const unparseable = checkFlowCreditsBudget('Spend extra credits to proceed?', {
    expectedFree: false,
    maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
    maxTotalCredits: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
  });
  assert.equal(unparseable.allowed, false, 'ambiguous credits card MUST be refused before clicking Approve');

  const over24 = checkFlowCreditsBudget('Generate 1 video, costing 25 credits?', {
    expectedFree: false,
    maxCreditsPerItem: 24,
    maxTotalCredits: 24,
  });
  assert.equal(over24.allowed, false, '25 credits MUST be refused when max is 24');

  const esUnparseable = checkFlowCreditsBudget('¿Gastar créditos extra para continuar?', {
    expectedFree: false,
    maxCreditsPerItem: 24,
    maxTotalCredits: 24,
  });
  assert.equal(esUnparseable.allowed, false, 'unparseable Spanish credit card MUST be refused');
  const costUnparseable = checkFlowCreditsBudget('This will cost more than usual', {
    expectedFree: true,
    maxCreditsPerItem: 0,
    maxTotalCredits: 0,
  });
  assert.equal(costUnparseable.allowed, false, 'unparseable cost wording on free step MUST be refused');
});

test('Pre-R2 #1: vidsBusyOnlySkip retries inside Step D, reviews staged replacement candidate, and promotes it', async () => {
  const linkedFiles: string[] = [];
  const origBytes = mp4Bytes(31);
  let laneCalls = 0;
  const r = makeRig({
    name: 'pre-r2-busy-retry',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    library: new Set([
      GOVERNOR_REF.tag,
      'Inicial_1_create_an_image_in_16_9',
      'Inicial_2_create_an_image_in_16_9',
    ]),
    acquireVidsLane: () => {
      laneCalls += 1;
      if (laneCalls === 1) return { ok: false, busyReason: 'otro clip en Vids' };
      return { ok: true, release: () => {} };
    },
    onLink: (n, f) => linkedFiles.push(`${n}:${f}`),
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '02_Clip_Old.mp4'), origBytes);
      const stat = fs.statSync(path.join(clipsDir, '02_Clip_Old.mp4'));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            2: {
              n: 2,
              clipKey: 'id:clip-people-2',
              image: 'done',
              video: 'pending',
              videoFile: '02_Clip_Old.mp4',
              replaceVideo: { file: '02_Clip_Old.mp4', size: stat.size, mtimeMs: stat.mtimeMs },
              review: { verdict: 'bad', cause: 'video', summary: 'old', at: Date.now(), videoFile: '02_Clip_Old.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(laneCalls, 2, 'Vids lane must be tried in Step C (busy) and retried once inside Step D');
  assert.equal(r.vidsOrders.length, 1);
  assert.equal(r.flowVideoOrders.length, 1, 'only empty Clip 1 should go to Flow Lower');
  assert.equal(job.clips['2'].video, 'done', 'staged Vids candidate retried after busy MUST be reviewed & promoted to done');
  assert.match(String(job.clips['2'].videoFile || ''), /^02_Clip_Vids_1080p_/);
  assert.ok(linkedFiles.some((x) => x.startsWith('2:02_Clip_Vids_1080p_')), `Clip 2 must be linked after promotion: ${linkedFiles.join(', ')}`);
});

test('Pre-R2 #2 (updated for Skeptic R2 #5): staged Vids candidate whose Gemini review fails (!rev.ok) leaves original intact, KEEPS candidate as unreviewed, and resets to pending', async () => {
  const origBytes = mp4Bytes(44);
  const linkedFiles: string[] = [];
  const r = makeRig({
    name: 'pre-r2-staged-rev-fail',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    onLink: (n, f) => linkedFiles.push(`${n}:${f}`),
    reviewFail: (prompt) =>
      /^Revisa el video/.test(prompt) ? { failed: true, error: 'Error de red simulado.' } : null,
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '01_Clip_Good_Orig.mp4'), origBytes);
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-people-1',
              image: 'done',
              video: 'done',
              videoFile: '01_Clip_Good_Orig.mp4',
              review: { verdict: 'ok', cause: 'ninguna', summary: 'good', at: Date.now(), videoFile: '01_Clip_Good_Orig.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const job = await r.produce({ onlyClips: [1], redo: true });
  assert.equal(r.vidsOrders.length, 1);
  assert.equal(linkedFiles.length, 0, 'unreviewed replacement MUST NOT call linkClipVideo');
  const origPath = path.join(r.clipsDir, '01_Clip_Good_Orig.mp4');
  assert.equal(fs.existsSync(origPath) && fs.readFileSync(origPath).equals(origBytes), true, 'original video MUST stay untouched');
  assert.equal(job.clips['1'].video, 'pending', `failed staged review must reset video from working to pending, got ${job.clips['1'].video}`);
  const pending = job.clips['1'].pendingCandidate;
  assert.ok(pending && pending.verdict === 'unreviewed' && pending.path, 'unreviewed candidate MUST be recorded in pendingCandidate');
  assert.equal(fs.existsSync(pending.path), true, 'unreviewed candidate file MUST be kept on disk (never deleted)');
});

test('Pre-R2 #3: Flow clip followed by staged Vids replacement NEVER pre-kicks Flow 1080p upscale for the Vids clip', async () => {
  const upscaled: string[] = [];
  const origBytes = mp4Bytes(55);
  const r = makeRig({
    name: 'pre-r2-no-prekick-vids',
    clips: [emptyClip(1), peopleClip(2)],
    references: [GOVERNOR_REF],
    library: new Set([
      GOVERNOR_REF.tag,
      'Inicial_1_create_an_image_in_16_9',
      'Inicial_2_create_an_image_in_16_9',
    ]),
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '02_Clip_Orig.mp4'), origBytes);
      const stat = fs.statSync(path.join(clipsDir, '02_Clip_Orig.mp4'));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            2: {
              n: 2,
              clipKey: 'id:clip-people-2',
              image: 'done',
              video: 'pending',
              videoFile: '02_Clip_Orig.mp4',
              replaceVideo: { file: '02_Clip_Orig.mp4', size: stat.size, mtimeMs: stat.mtimeMs },
              review: { verdict: 'bad', cause: 'video', summary: 'old bad', at: Date.now(), videoFile: '02_Clip_Orig.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const origTrigger = r.driver.triggerVideo1080pDownload;
  r.driver.triggerVideo1080pDownload = async (n: string, dir: string) => {
    upscaled.push(n);
    return origTrigger(n, dir);
  };
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.ok(upscaled.includes('Clip_1_generate_a_video_in_16_9'), `Flow Clip 1 should upscale, got: ${upscaled.join(', ')}`);
  assert.equal(
    upscaled.some((x) => /Clip_2_/.test(x)),
    false,
    `staged Vids Clip 2 MUST NEVER trigger Flow 1080p upscale, got: ${upscaled.join(', ')}`
  );
  assert.equal(job.clips['2'].video, 'done');
  assert.match(String(job.clips['2'].videoFile || ''), /^02_Clip_Vids_1080p_/);
});

test('Pre-R2 #4: recovered paidAttemptReservation with replaceVideo and bad review downloads Flow video without re-sending or using old Vids file', async () => {
  const oldBytes = mp4Bytes(11);
  const linkedFiles: string[] = [];
  const r = makeRig({
    name: 'pre-r2-recover-paid-bad',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([
      GOVERNOR_REF.tag,
      'Inicial_1_create_an_image_in_16_9',
      'Clip_1_generate_a_video_in_16_9',
    ]),
    onLink: (n, f) => linkedFiles.push(`${n}:${f}`),
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '01_Clip_Old_Vids.mp4'), oldBytes);
      const stat = fs.statSync(path.join(clipsDir, '01_Clip_Old_Vids.mp4'));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-people-1',
              image: 'done',
              video: 'working',
              videoFile: '01_Clip_Old_Vids.mp4',
              replaceVideo: { file: '01_Clip_Old_Vids.mp4', size: stat.size, mtimeMs: stat.mtimeMs },
              review: { verdict: 'bad', cause: 'video', summary: 'old bad', at: Date.now(), videoFile: '01_Clip_Old_Vids.mp4' },
              imageAttempts: 1,
              videoAttempts: 3,
              peopleFailedAttempts: 2,
              lastVideoEngine: 'FLOW_OMNI',
              paidAttemptReservation: {
                clipKey: 'id:clip-people-1',
                clipNumber: 1,
                attempt: 3,
                at: Date.now(),
                projectUrl: 'https://flow.google.com/project/p1',
              },
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.flowVideoOrders.length, 0, 'must NOT resend Flow video when recovered reservation is found in Flow');
  assert.equal(r.vidsOrders.length, 0, 'must NOT route recovered Flow Omni video to staleVids');
  assert.equal(job.clips['1'].paidAttemptReservation, undefined, 'reservation must be cleared after download');
  assert.equal(job.clips['1'].video, 'done');
  assert.match(String(job.clips['1'].videoFile || ''), /^01_Clip_Flow_1080p_/);
  assert.equal(linkedFiles.length, 1);
  const newPath = path.join(r.clipsDir, String(job.clips['1'].videoFile));
  assert.equal(fs.readFileSync(newPath).equals(oldBytes), false, 'downloaded Flow video must replace the old Vids bytes');
});

// ============================================================================
// Skeptic R2 Comprehensive Regression Tests (all 6 findings)
// ============================================================================

test('Skeptic R2 #1: unknown price is ALWAYS refused and tryApproveCreditsPrompt captures cards > 600 chars without truncating', async () => {
  // No credit word at all -> MUST still refuse when a budget or expectedFree applies
  assert.equal(
    checkFlowCreditsBudget('Cancel Approve Always approve in project', {
      expectedFree: false,
      maxCreditsPerItem: 24,
      maxTotalCredits: 24,
    }).allowed,
    false
  );
  assert.equal(
    checkFlowCreditsBudget('', {
      expectedFree: true,
      maxCreditsPerItem: 0,
      maxTotalCredits: 0,
    }).allowed,
    false
  );

  const longPadding = 'Detailed generation summary text. '.repeat(30); // > 1,000 chars
  const runCard = async (cardText: string) => {
    const clicks: string[] = [];
    let open = true;
    const card: any = { innerText: cardText, textContent: cardText, parentElement: null };
    const btns = ['Cancel', 'Approve', 'Always approve in project'].map((t, i) => ({
      innerText: t,
      textContent: t,
      disabled: false,
      parentElement: card,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: i * 120, top: 100, width: 100, height: 32 }),
    }));
    card.querySelectorAll = (q: string) => (q === 'button' && open ? btns : []);
    const doc = {
      body: { innerText: cardText, textContent: cardText },
      documentElement: {},
      querySelectorAll: (q: string) => (q === 'button' && open ? btns : []),
    };
    const driver: any = Object.create(FlowCdpDriver.prototype);
    Object.assign(driver, {
      refuseCredits: false,
      creditsRefused: false,
      creditsQuestionOpen: false,
      approveOnce: true,
      maxCreditsPerItem: 24,
      activeOrderBudget: { expectedFree: false, expectedCount: 1, maxCreditsPerItem: 24, maxTotalCredits: 24 },
      creditsExceededReason: '',
      logLine: () => {},
    });
    driver.evalJson = async (code: string) => new Function('document', `return ${code}`)(doc);
    driver.sleep = async () => {};
    driver.nativeClickPoint = async (x: number) => {
      const hit = btns.find((b) => {
        const r = b.getBoundingClientRect();
        return x >= r.left && x <= r.left + r.width;
      });
      if (hit) {
        clicks.push(hit.innerText);
        open = false;
      }
    };
    const approved = await driver.tryApproveCreditsPrompt();
    return { approved, clicks, reason: driver.creditsExceededReason };
  };

  assert.ok(longPadding.length > 900);
  const okLong = await runCard(`${longPadding} Generate 1 video, costing 24 credits?`);
  assert.equal(okLong.approved, true, 'card >900 chars costing 24 credits must approve');
  assert.deepEqual(okLong.clicks, ['Approve']);

  const highLong = await runCard(`${longPadding} Generate 1 video, costing 36 credits?`);
  assert.equal(highLong.approved, false, 'card >900 chars costing 36 credits must refuse');
  assert.deepEqual(highLong.clicks, ['Cancel']);

  const blankLong = await runCard(`${longPadding} Confirm action now?`);
  assert.equal(blankLong.approved, false, 'card >900 chars with no readable price must refuse');
  assert.deepEqual(blankLong.clicks, ['Cancel']);
});

test('Skeptic R2 #2: applyPaidReservationPolicy clears ONLY on proven_unsent or saved_to_disk, and ALL 4 Omni send sites + upscale exits never repay', async () => {
  // Unit test of the single policy function
  const mkResv = () => ({
    clipKey: 'id:c1',
    clipNumber: 1,
    mediaName: 'Clip_1_generate_a_video_in_16_9',
    projectUrl: 'https://flow.google.com/project/p1',
    attempt: 3,
    at: Date.now(),
  });
  const sUnsent: any = { paidAttemptReservation: mkResv(), peopleFailedAttempts: 2 };
  applyPaidReservationPolicy(sUnsent, { kind: 'proven_unsent' });
  assert.equal(sUnsent.paidAttemptReservation, undefined);
  assert.ok(!sUnsent.flowPaidFailed);

  const sSaved: any = { paidAttemptReservation: mkResv(), peopleFailedAttempts: 2 };
  applyPaidReservationPolicy(sSaved, { kind: 'saved_to_disk' });
  assert.equal(sSaved.paidAttemptReservation, undefined);

  const sUncertain: any = { paidAttemptReservation: mkResv(), peopleFailedAttempts: 2 };
  applyPaidReservationPolicy(sUncertain, { kind: 'uncertain_or_failed' });
  assert.ok(sUncertain.paidAttemptReservation, 'uncertain_or_failed MUST keep reservation');
  assert.equal(sUncertain.flowPaidFailed, true);
  assert.equal(sUncertain.peopleFailedAttempts, 3);

  // Full matrix across ALL 4 Omni send sites:
  //   1) omniClips (missingVideos)
  //   2) staleOmni (staleBadVideos)
  //   3) redoFlowFreshOmni (Step D redo without Flow copy)
  //   4) redoFlowDeleteOmni (Step D redo deleting existing Flow copy)
  type Site = 'omniClips' | 'staleOmni' | 'redoFlowFreshOmni' | 'redoFlowDeleteOmni';
  type Mode =
    | 'blocked_unsent'
    | 'blocked_sent'
    | 'fail_sent'
    | 'throw_mid_send'
    | 'kick_missing'
    | 'kick_transient'
    | 'wait_dl_fail';

  const sites: Site[] = ['omniClips', 'staleOmni', 'redoFlowFreshOmni', 'redoFlowDeleteOmni'];
  const modes: Mode[] = [
    'blocked_unsent',
    'blocked_sent',
    'fail_sent',
    'throw_mid_send',
    'kick_missing',
    'kick_transient',
    'wait_dl_fail',
  ];

  for (const site of sites) {
    for (const mode of modes) {
      const label = `r2m-${site}-${mode}`;
      const dataDir = path.join(baseTmp, `${label}-data`);
      const folder = path.join(baseTmp, `${label}-doc`);
      const lib = new Set<string>([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']);
      if (site === 'staleOmni') lib.add('Clip_1_generate_a_video_in_16_9');
      let firedOnce = false;
      let vidRev = 0;

      const r = makeRig({
        name: label,
        dataDir,
        folder,
        clips: [peopleClip(1, `id-${label}`)],
        references: [GOVERNOR_REF],
        library: lib,
        seedJob: (dd, docId, clipsDir) => {
          const jDir = path.join(dd, 'gemini-production');
          fs.mkdirSync(jDir, { recursive: true });
          const seedClip: any = {
            n: 1,
            clipKey: `id:id-${label}`,
            image: 'done',
            video: 'pending',
            imageAttempts: 1,
            videoAttempts: 0,
            peopleFailedAttempts: site === 'omniClips' || site === 'staleOmni' ? 2 : site === 'redoFlowDeleteOmni' ? 1 : 0,
            updatedAt: Date.now(),
          };
          if (site === 'staleOmni') {
            fs.writeFileSync(path.join(clipsDir, '01_Old.mp4'), mp4Bytes(19));
            const st = fs.statSync(path.join(clipsDir, '01_Old.mp4'));
            seedClip.videoFile = '01_Old.mp4';
            seedClip.replaceVideo = { file: '01_Old.mp4', mtimeMs: st.mtimeMs };
            seedClip.review = { verdict: 'bad', cause: 'video', summary: 'old bad', at: Date.now(), videoFile: '01_Old.mp4' };
          }
          if (site === 'redoFlowDeleteOmni') {
            // Seed existing video on disk & Flow copy so Step D takes redoFlowDeleteOmni
            seedClip.lastVideoEngine = 'FLOW_LOWER';
          }
          fs.writeFileSync(
            path.join(jDir, `${docId}.json`),
            JSON.stringify({ docId, engine: 'FLOW_AUTO', running: false, phase: 'idle', step: '', refs: {}, log: [], clips: { 1: seedClip } })
          );
        },
        reviewReply: (prompt) => {
          if (/^Revisa el video/.test(prompt)) {
            vidRev += 1;
            if ((site === 'redoFlowFreshOmni' && vidRev <= 2) || (site === 'redoFlowDeleteOmni' && vidRev <= 1)) {
              return `RESUMEN: Bad ${vidRev}.\nVEREDICTO: ❌\nCAUSA: video`;
            }
          }
          return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
        },
        onFlowSend: async (prompt) => {
          if (!/\bOmni\s+1\.2\s+Flash\b/i.test(prompt) || firedOnce) return null;
          firedOnce = true;
          if (mode === 'blocked_unsent') return { ok: false, blocked: true, blockedReason: 'Pre-send gate', sent: false };
          if (mode === 'blocked_sent') return { ok: false, blocked: true, blockedReason: 'Post-send gate', sent: true } as any;
          if (mode === 'fail_sent') return { ok: false, error: 'Timeout post-send', sent: true } as any;
          if (mode === 'throw_mid_send') throw new Error('BOOM_MID_SEND');
          return null;
        },
      });
      if (site === 'redoFlowDeleteOmni') {
        const origSend = r.driver.sendPromptAndWait;
        r.driver.sendPromptAndWait = async (prompt: string, o: any) => {
          // On the delete-and-redo Omni prompt, mark library copy present only when send did NOT fail post-send
          if (/\bOmni\s+1\.2\s+Flash\b/i.test(prompt) && mode !== 'fail_sent') {
            r.library.add('Clip_1_generate_a_video_in_16_9');
          }
          return origSend(prompt, o);
        };
      }
      if (site === 'staleOmni' && mode === 'fail_sent') {
        // Simulate Flow returning the OLD take bytes after a post-send timeout -> sameTake triggers notRemade(),
        // so the reservation MUST be kept and flowPaidFailed set (never cleared on doubt).
        r.driver.triggerVideo1080pDownload = async (n: string, d: string) => {
          fs.writeFileSync(path.join(d, `${n}_ab12_1080p.mp4`), mp4Bytes(19));
          return { ok: true, beforeFiles: new Map() };
        };
      }
      if (mode === 'kick_missing' || mode === 'kick_transient') {
        const origTrig = r.driver.triggerVideo1080pDownload;
        r.driver.triggerVideo1080pDownload = async (n: string, d: string) => {
          if (r.flowVideoOrders.some((x) => /\bOmni\s+1\.2\s+Flash\b/i.test(x.prompt))) {
            return { ok: false, missing: mode === 'kick_missing', error: `kick-${mode}` };
          }
          return origTrig(n, d);
        };
      }
      if (mode === 'wait_dl_fail') {
        const origWait = r.driver.waitForDownloadedFile;
        r.driver.waitForDownloadedFile = async (n: string, d: string) => {
          if (r.flowVideoOrders.some((x) => /\bOmni\s+1\.2\s+Flash\b/i.test(x.prompt))) {
            return { ok: false, error: 'dl-failed' };
          }
          return origWait(n, d);
        };
      }

      const job1 = await r.produce();
      assert.equal(firedOnce, true, `${label}: Omni send site MUST have been reached`);
      const st1 = job1.clips['1'];

      if (mode === 'blocked_unsent') {
        assert.equal(st1.paidAttemptReservation, undefined, `${label}: proven unsent must clear reservation`);
        assert.ok(!st1.flowPaidFailed, `${label}: proven unsent must not mark flowPaidFailed`);
      } else {
        assert.ok(st1.paidAttemptReservation, `${label}: MUST keep reservation on ${mode}`);
        assert.equal(st1.flowPaidFailed, true, `${label}: MUST mark flowPaidFailed on ${mode}`);
        // Resume with NO video in Flow -> MUST NEVER send a second Omni order!
        const omniCountBefore = r.flowVideoOrders.filter((x) => /\bOmni\s+1\.2\s+Flash\b/i.test(x.prompt)).length;
        r.library.delete('Clip_1_generate_a_video_in_16_9');
        const r2 = makeRig({
          name: label,
          dataDir,
          folder,
          clips: [peopleClip(1, `id-${label}`)],
          references: [GOVERNOR_REF],
          library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
        });
        await r2.produce();
        const omniCountAfter = r2.flowVideoOrders.filter((x) => /\bOmni\s+1\.2\s+Flash\b/i.test(x.prompt)).length;
        assert.equal(omniCountBefore, 1, `${label}: expected exactly 1 Omni send in run 1`);
        assert.equal(omniCountAfter, 0, `${label}: resume after ${mode} MUST NEVER send a second Omni order`);
      }
    }
  }
});

test('Skeptic R2 #3: recovery looks up mediaName & projectUrl SAVED in reservation after renumbering & project change; no clip.id blocks paid Omni', async () => {
  assert.deepEqual(
    decideClipVideoRoute({
      clip: { imagePrompt: peopleClip(1).imagePrompt, videoPrompt: peopleClip(1).videoPrompt },
      references: [GOVERNOR_REF],
      peopleFailedAttempts: 2,
    }),
    { route: 'VIDS', isPeopleClip: true, attemptNumber: 3, maxCreditsPerVideo: 0 }
  );

  const oldProj = 'https://flow.google.com/project/OLD_PROJ';
  const newProj = 'https://flow.google.com/project/NEW_PROJ';
  const lookedIn: Array<{ names: string[]; proj?: string }> = [];
  const upscaledFrom: Array<{ name: string; proj?: string }> = [];

  const r = makeRig({
    name: 'r2-resv-old-proj',
    clips: [peopleClip(2, 'clip-renum-id')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_2_create_an_image_in_16_9']),
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          flowProjectUrl: newProj,
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            2: {
              n: 2,
              clipKey: 'id:clip-renum-id',
              image: 'done',
              video: 'working',
              imageAttempts: 1,
              videoAttempts: 3,
              peopleFailedAttempts: 2,
              lastVideoEngine: 'FLOW_OMNI',
              paidAttemptReservation: {
                clipKey: 'id:clip-renum-id',
                clipNumber: 1,
                mediaName: 'Clip_1_generate_a_video_in_16_9',
                projectUrl: oldProj,
                attempt: 3,
                at: Date.now(),
              },
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const origFind = r.driver.findExistingMediaNames;
  r.driver.findExistingMediaNames = async (names: string[], o: any = {}) => {
    lookedIn.push({ names, proj: o.projectUrl });
    if (o.projectUrl === oldProj && names.includes('Clip_1_generate_a_video_in_16_9')) {
      return { ok: true, found: new Set(['Clip_1_generate_a_video_in_16_9']), missing: [], activePercentCount: 0 };
    }
    return origFind(names, o);
  };
  const origTrig = r.driver.triggerVideo1080pDownload;
  r.driver.triggerVideo1080pDownload = async (name: string, dir: string, o: any = {}) => {
    upscaledFrom.push({ name, proj: o.projectUrl });
    if (o.projectUrl === oldProj && name === 'Clip_1_generate_a_video_in_16_9') {
      r.library.add(name);
    }
    return origTrig(name, dir);
  };
  const job = await r.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.ok(lookedIn.some((x) => x.proj === oldProj && x.names.includes('Clip_1_generate_a_video_in_16_9')));
  assert.ok(upscaledFrom.some((x) => x.proj === oldProj && x.name === 'Clip_1_generate_a_video_in_16_9'));
  assert.equal(r.flowVideoOrders.length, 0);
  assert.equal(r.vidsOrders.length, 0);
  assert.equal(job.clips['2'].paidAttemptReservation, undefined, 'cleared only after saving recovered video to disk');
  assert.equal(job.clips['2'].video, 'done');
  assert.match(String(job.clips['2'].videoFile || ''), /^02_Clip_Flow_1080p_/);
});

test('Skeptic R2 #4 & #5: ⚠️ warn NEVER overwrites existing video (but enters if none existed) and batch stop KEEPS candidate as unreviewed', async () => {
  // 4a: replacement with existing video + ⚠️ warn -> original untouched, candidate saved aside with verdict 'warn'
  const origBytes = mp4Bytes(61);
  const linksWarn: string[] = [];
  const rWarnRep = makeRig({
    name: 'r2-warn-replace',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    onLink: (n, f) => linksWarn.push(`${n}:${f}`),
    reviewReply: (prompt) =>
      /^Revisa el video/.test(prompt)
        ? 'RESUMEN: Leve parpadeo.\nVEREDICTO: ⚠️\nCAUSA: video'
        : 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna',
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '01_Orig.mp4'), origBytes);
      const st = fs.statSync(path.join(clipsDir, '01_Orig.mp4'));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-people-1',
              image: 'done',
              video: 'pending',
              videoFile: '01_Orig.mp4',
              replaceVideo: { file: '01_Orig.mp4', mtimeMs: st.mtimeMs },
              review: { verdict: 'bad', cause: 'video', summary: 'old', at: Date.now(), videoFile: '01_Orig.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const warnRepJob = await rWarnRep.produce();
  assert.equal(warnRepJob.phase, 'done', warnRepJob.lastError);
  assert.equal(linksWarn.length, 0, '⚠️ replacement MUST NOT call linkClipVideo');
  assert.equal(fs.readFileSync(path.join(rWarnRep.clipsDir, '01_Orig.mp4')).equals(origBytes), true);
  assert.equal(warnRepJob.clips['1'].videoFile, '01_Orig.mp4');
  assert.equal(warnRepJob.clips['1'].pendingCandidate?.verdict, 'warn');
  assert.equal(fs.existsSync(warnRepJob.clips['1'].pendingCandidate?.path || ''), true);

  // 4b: brand-new clip with NO existing video + ⚠️ warn -> enters 05_Clips_Video with its warning
  const linksNew: string[] = [];
  const rWarnNew = makeRig({
    name: 'r2-warn-new',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    onLink: (n, f) => linksNew.push(`${n}:${f}`),
    reviewReply: (prompt) =>
      /^Revisa el video/.test(prompt)
        ? 'RESUMEN: Leve parpadeo.\nVEREDICTO: ⚠️\nCAUSA: video'
        : 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna',
  });
  const warnNewJob = await rWarnNew.produce();
  assert.equal(warnNewJob.phase, 'done', warnNewJob.lastError);
  assert.equal(warnNewJob.clips['1'].video, 'done');
  assert.equal(warnNewJob.clips['1'].review?.verdict, 'warn');
  assert.equal(linksNew.length, 1);

  // 5b: batch stopped BEFORE review runs -> staged candidate is KEPT on disk as 'unreviewed'
  const rStop = makeRig({
    name: 'r2-stop-keep-cand',
    clips: [peopleClip(1)],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId, clipsDir) => {
      fs.writeFileSync(path.join(clipsDir, '01_Orig_Keep.mp4'), origBytes);
      const st = fs.statSync(path.join(clipsDir, '01_Orig_Keep.mp4'));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-people-1',
              image: 'done',
              video: 'pending',
              videoFile: '01_Orig_Keep.mp4',
              replaceVideo: { file: '01_Orig_Keep.mp4', mtimeMs: st.mtimeMs },
              review: { verdict: 'bad', cause: 'video', summary: 'old', at: Date.now(), videoFile: '01_Orig_Keep.mp4' },
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 0,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        // Stop right AFTER the Vids replacement candidate is staged on disk, while review is in flight
        void rStop.call('POST /api/gemini-prod/stop', { docId: rStop.doc.id });
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  const stopJob = await rStop.produce();
  assert.equal(stopJob.clips['1'].video, 'pending');
  assert.equal(stopJob.clips['1'].pendingCandidate?.verdict, 'unreviewed');
  assert.equal(fs.existsSync(stopJob.clips['1'].pendingCandidate?.path || ''), true);
});

test('Skeptic R2 #6: createVidsLaneController keeps live orders regardless of age and prunes dead owners immediately', () => {
  const pending = new Map<string, any>();
  let liveOrder = true;
  let pidAlive = true;
  let connAlive = true;

  const lane = createVidsLaneController({
    pendingCommands: pending,
    isProdOrderAlive: () => liveOrder,
    isPidAlive: () => pidAlive,
  });

  // Live order created 30 minutes ago MUST still block (no blind 15-min expiry)
  pending.set('ord-old-live', {
    vidsOrder: true,
    prodOrder: true,
    createdAt: Date.now() - 30 * 60 * 1000,
  });
  assert.equal(lane.acquire('doc-b').ok, false);

  // Once the owning production order disappears -> pruned immediately
  liveOrder = false;
  const acq1 = lane.acquire('doc-b', { ownerPid: 99999, isAlive: () => connAlive });
  assert.equal(acq1.ok, true);
  assert.equal(pending.has('ord-old-live'), false);

  // While owner is alive -> still blocks
  assert.equal(lane.acquire('doc-c').ok, false);

  // Owner process dead (ESRCH) -> pruned immediately
  pidAlive = false;
  const acq2 = lane.acquire('doc-c', { isAlive: () => connAlive });
  assert.equal(acq2.ok, true);
  acq2.release?.();

  // Orphaned HTTP command whose connection closed -> pruned immediately
  connAlive = false;
  pending.set('ord-http-orphan', {
    vidsOrder: true,
    __isOwnerAlive: () => connAlive,
  });
  const acq3 = lane.acquire('doc-d');
  assert.equal(acq3.ok, true);
  assert.equal(pending.has('ord-http-orphan'), false);
  acq3.release?.();
});

test('Skeptic R3 #1: parseFlowCreditsPrompt picks the MAXIMUM credit amount when multiple prices appear', () => {
  assert.equal(
    checkFlowCreditsBudget('Precio anterior: 24 créditos. Total: 48 créditos', {
      expectedFree: false,
      maxCreditsPerItem: 24,
      maxTotalCredits: 24,
    }).allowed,
    false
  );
  assert.equal(
    checkFlowCreditsBudget('Previous estimate: 24 credits. Updated total: 48 credits?', {
      expectedFree: false,
      maxCreditsPerItem: 24,
      maxTotalCredits: 24,
    }).credits,
    48
  );
  assert.equal(
    checkFlowCreditsBudget('Generate 2 videos (24 cr each). Total: 48 cr', {
      expectedFree: false,
      maxCreditsPerItem: 24,
      maxTotalCredits: 48,
    }).allowed,
    true
  );
});

test('Skeptic R3 #2: missing `sent` field on failed Omni send is treated as PAID (reservation kept)', async () => {
  const r = makeRig({
    name: 'r3-missing-sent',
    clips: [peopleClip(1, 'clip-r3-missing-sent')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-r3-missing-sent',
              image: 'done',
              video: 'pending',
              imageAttempts: 1,
              videoAttempts: 0,
              peopleFailedAttempts: 2,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    onFlowSend: async (prompt) => {
      if (/\bOmni\s+1\.2\s+Flash\b/i.test(prompt)) {
        // Deliberately omit `sent` field to prove runtime treats undefined as PAID/uncertain
        return { ok: false, blocked: true, blockedReason: 'Ambiguous no-sent-flag block' } as any;
      }
      return null;
    },
  });
  const job = await r.produce();
  assert.ok(job.clips['1'].paidAttemptReservation, 'omitted `sent` MUST keep reservation');
  assert.equal(job.clips['1'].flowPaidFailed, true, 'omitted `sent` MUST mark flowPaidFailed');
});

test('Skeptic R3 #3: legacy clip record WITHOUT clipKey is NOT trusted and routes FREE to Vids (never auto-pays Omni)', async () => {
  const r = makeRig({
    name: 'r3-no-clipkey',
    clips: [peopleClip(1, 'clip-r3-new-id')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              // No clipKey! Legacy record without verifiable identity
              image: 'done',
              video: 'pending',
              imageAttempts: 1,
              videoAttempts: 0,
              peopleFailedAttempts: 2,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
  });
  const job = await r.produce({ onlyClips: [1], redo: true });
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.flowVideoOrders.length, 0, 'unverified legacy record without clipKey MUST NEVER auto-pay Omni');
  assert.equal(r.vidsOrders.length, 1, 'unverified legacy record must route FREE to Vids');
  assert.equal(job.clips['1'].flowPaidFailed, true);
});

test('Skeptic R4 #1 (R5): clip B moving into clip A slot with A video still on disk does NOT count A file as B failed attempt (stays FREE in Vids after 1 real fail)', async () => {
  let vidsRev = 0;
  const r = makeRig({
    name: 'r5-slot-hijack',
    clips: [peopleClip(1, 'clip-B-new-occupant', ' — scene B')],
    references: [GOVERNOR_REF],
    library: new Set([GOVERNOR_REF.tag, 'Inicial_1_create_an_image_in_16_9']),
    seedJob: (dataDir, docId, clipsDir) => {
      // Clip A's old video file is STILL sitting in 05_Clips_Video at clip number 1
      fs.writeFileSync(path.join(clipsDir, '01_Clip_Vids_1080p_old_clip_A.mp4'), mp4Bytes(33));
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'FLOW_AUTO',
          running: false,
          phase: 'idle',
          step: '',
          refs: {},
          log: [],
          clips: {
            1: {
              n: 1,
              clipKey: 'id:clip-A-previous-occupant',
              image: 'done',
              video: 'done',
              videoFile: '01_Clip_Vids_1080p_old_clip_A.mp4',
              imageAttempts: 1,
              videoAttempts: 1,
              peopleFailedAttempts: 1,
              updatedAt: Date.now(),
            },
          },
        })
      );
    },
    reviewReply: (prompt) => {
      if (/^Revisa el video/.test(prompt)) {
        vidsRev += 1;
        // 1st real Vids attempt for B fails; 2nd real Vids attempt for B passes
        if (vidsRev === 1) return 'RESUMEN: B intento 1 mal.\nVEREDICTO: ❌\nCAUSA: video';
      }
      return 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
    },
  });
  // Manual redo on slot 1 now occupied by B (with A's file still on disk)
  const job = await r.produce({ onlyClips: [1], redo: true });
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(r.flowVideoOrders.length, 0, 'B must NOT escalate to paid Omni after only 1 real failure');
  assert.equal(r.vidsOrders.length, 2, 'B must take BOTH free Vids attempts (1st fails, 2nd passes)');
  assert.equal(job.clips['1'].lastVideoEngine, 'VIDS');
});
