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

test('Pre-R2 #2: staged Vids candidate whose Gemini review fails (!rev.ok) leaves original intact, cleans tmp, and resets to pending', async () => {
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
  const stageDir = path.join(r.dataDir, 'gemini-production', 'vids-candidates', r.doc.id);
  const leftover = fs.existsSync(stageDir) ? fs.readdirSync(stageDir) : [];
  assert.deepEqual(leftover, [], `staged candidate tmp must be deleted on review error, found: ${leftover.join(', ')}`);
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
