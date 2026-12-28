import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  buildPreAnimateImagePrompt,
  computePreAnimateFingerprint,
  extractPrevClipLastFrame,
  parsePreAnimateImageReview,
} from '../server/clipReviewTools';
import { FlowCdpDriver } from '../server/flowCdpDriver';
import {
  GEMINI_PROD_REVIEW_STAGE,
  buildNonBlockingPreAnimateResult,
  registerGeminiProductionRoutes,
} from '../server/geminiProduction';

process.env.HUELLAS_SIN_VISION = '1';

const openForReal = FlowCdpDriver.open;
const warnForReal = console.warn;
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-p1-suite-'));
const jpgA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, 7)]);
const jpgB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_017, 42)]);
const jpgADataUrl = `data:image/jpeg;base64,${jpgA.toString('base64')}`;
const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, 9)]);

function resolveTestFfmpeg(): string {
  for (const c of [
    path.resolve('node_modules', 'ffmpeg-static', 'ffmpeg'),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
  ]) {
    try {
      if (fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {}
  }
  return 'ffmpeg';
}

const FFMPEG = resolveTestFfmpeg();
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

function makeRedBlueMp4(outPath: string): string {
  execFileSync(
    FFMPEG,
    [
      '-hide_banner',
      '-nostdin',
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x90:r=10:d=1.5',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x90:r=10:d=0.5',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map',
      '[v]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { timeout: 30_000 }
  );
  return outPath;
}

function readSinglePixelRgb(imgPath: string): { r: number; g: number; b: number } {
  const raw = execFileSync(
    FFMPEG,
    ['-hide_banner', '-nostdin', '-v', 'error', '-i', imgPath, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { timeout: 15_000 }
  );
  assert.equal(raw.length, 3, 'expected 3 RGB bytes');
  return { r: raw[0], g: raw[1], b: raw[2] };
}

interface HarnessOpts {
  name: string;
  clips: any[];
  engine?: 'GEMINI' | 'VIDS' | 'FLOW_AUTO';
  references?: any[];
  ffmpegPath?: () => string;
  externalGeminiBusyReason?: () => string;
  seedJob?: (dataDir: string, docId: string, folder: string) => void;
  onOrder?: (cmd: any, ctx: HarnessCtx) => void;
  onFlowVideoSend?: (prompt: string, ctx: HarnessCtx) => void;
  flowVideoRenderMs?: number;
}

interface HarnessCtx {
  doc: any;
  dataDir: string;
  folder: string;
  clipsDir: string;
  orders: any[];
  flowOrders: Array<{ prompt: string; at: number }>;
  api: any;
  call: (key: string, body?: any) => Promise<{ status: number; json: any }>;
  replyReview: (commandId: string, text: string, extra?: Record<string, any>) => boolean;
  replyMedia: (commandId: string, dataUrl: string, extra?: Record<string, any>) => Promise<void>;
  startAndWait: (opts?: Record<string, any>) => Promise<any>;
  readJobFile: () => any;
}

function createHarness(opts: HarnessOpts): HarnessCtx {
  const dataDir = path.join(baseTmp, `${opts.name}-data`);
  const folder = path.join(baseTmp, `${opts.name}-doc`);
  const clipsDir = path.join(folder, '05_Clips_Video');
  const refsDir = path.join(folder, '04_Referencias');
  fs.mkdirSync(clipsDir, { recursive: true });
  fs.mkdirSync(refsDir, { recursive: true });
  const doc: any = {
    id: `doc-${opts.name}`,
    title: opts.name,
    clips: opts.clips,
    references: opts.references || [],
  };
  if (opts.seedJob) opts.seedJob(dataDir, doc.id, folder);

  const orders: any[] = [];
  const flowOrders: Array<{ prompt: string; at: number }> = [];
  const library = new Set<string>();
  const takes = new Map<string, number>();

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

  let api: any;
  const ctx: HarnessCtx = {
    doc,
    dataDir,
    folder,
    clipsDir,
    orders,
    flowOrders,
    api: null,
    call,
    replyReview: (commandId, text, extra = {}) =>
      api.handleRemoteResult({
        stageNumber: GEMINI_PROD_REVIEW_STAGE,
        remoteCommandId: commandId,
        text,
        ...extra,
      }),
    replyMedia: async (commandId, dataUrl, extra = {}) => {
      await call('POST /api/gemini-prod/order-result', {
        commandId,
        ok: Boolean(dataUrl),
        dataUrl,
        ...extra,
      });
    },
    readJobFile: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8')),
    startAndWait: async (startOpts = {}) => {
      const flowNameIn = (item: string) =>
        (/fix the name to (\S+)\s*$/.exec(item) || /\[Image Name: ([^\]]+)\]/.exec(item))?.[1] || '';
      const flowDriver: any = {
        refuseCredits: false,
        creditsRefused: false,
        creditsQuestionOpen: false,
        approveOnce: false,
        attachToFlowTab: async () => ({ targetId: 't', url: '' }),
        ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/p1', chatUrl: '' }),
        sendPromptAndWait: async (prompt: string) => {
          const isVideoOrder = /^Generate .* video|Omni 1\.2 Flash|Veo 3\.1/i.test(prompt);
          if (isVideoOrder) {
            flowOrders.push({ prompt, at: Date.now() });
            opts.onFlowVideoSend?.(prompt, ctx);
          }
          for (const item of prompt.split('\n\n').slice(1)) {
            const made = flowNameIn(item);
            if (!made) continue;
            library.add(made);
            takes.set(made, (takes.get(made) || 0) + 1);
          }
          for (const m of prompt.matchAll(/Clip_(\d+)_16x9/g)) {
            const name = m[0];
            library.add(name);
            takes.set(name, (takes.get(name) || 0) + 1);
          }
          return { ok: true, projectUrl: 'https://flow.google.com/project/p1', chatUrl: '' };
        },
        sendPromptNonBlocking: async (prompt: string) => flowDriver.sendPromptAndWait(prompt),
        waitForAgentIdle: async () => ({ ok: true }),
        findExistingMediaNames: async (names: string[]) => ({
          ok: true,
          found: new Set(names.filter((n) => library.has(n))),
          missing: names.filter((n) => !library.has(n)),
          activePercentCount: 0,
        }),
        waitForMediaItemsReady: async (names: string[]) => {
          if (opts.flowVideoRenderMs && names.some((n) => n.startsWith('Clip_'))) {
            await new Promise((r) => setTimeout(r, opts.flowVideoRenderMs));
          }
          return {
            ok: true,
            found: new Set(names.filter((n) => library.has(n))),
            missing: names.filter((n) => !library.has(n)),
            activePercentCount: 0,
          };
        },
        fetchMediaImageDataUrl: async (n: string) => (library.has(n) ? jpgADataUrl : ''),
        triggerVideo1080pDownload: async (n: string, dir: string) => {
          if (!library.has(n)) return { ok: false, error: `missing ${n}` };
          fs.writeFileSync(path.join(dir, `${n}_ab12_1080p.mp4`), mp4Bytes);
          return { ok: true, beforeFiles: new Map() };
        },
        waitForDownloadedFile: async (n: string, dir: string) => ({
          ok: true,
          filePath: path.join(dir, `${n}_ab12_1080p.mp4`),
        }),
        downloadVideo1080p: async (n: string, dir: string) => {
          const r = await flowDriver.triggerVideo1080pDownload(n, dir);
          return r.ok ? flowDriver.waitForDownloadedFile(n, dir) : r;
        },
        close: () => {},
      };
      (FlowCdpDriver as any).open = async () => flowDriver;
      await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: opts.engine || 'GEMINI' });
      const r = await call('POST /api/gemini-prod/start', {
        docId: doc.id,
        scope: 'clips',
        review: true,
        ...startOpts,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      for (let i = 0; i < 600 && api.anyRunning(); i++) {
        await new Promise((ok) => setTimeout(ok, 10));
      }
      assert.equal(api.anyRunning(), false, `${opts.name}: production did not finish in time`);
      return ctx.readJobFile();
    },
  };

  api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: saverPort,
      readDocumentaries: () => [doc],
      peekDocumentary: () => doc,
      resolveDocFolder: () => folder,
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: opts.ffmpegPath || (() => '/usr/bin/true'),
      orderClaimedAt: () => Date.now(),
      isLocalCaller: () => true,
      linkClipVideo: () => {},
      ...(opts.externalGeminiBusyReason ? { externalGeminiBusyReason: opts.externalGeminiBusyReason } : {}),
      enqueueGeminiOrder: (cmd: any) => {
        orders.push(cmd);
        if (opts.onOrder) {
          opts.onOrder(cmd, ctx);
          return;
        }
        if (cmd.prodKind === 'IMAGE') {
          setTimeout(() => void ctx.replyMedia(cmd.commandId, jpgADataUrl), 5);
        } else if (cmd.prodKind === 'VIDEO' || cmd.prodKind === 'VIDS') {
          setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 25);
        } else if (cmd.prodKind === 'REVIEW') {
          setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
        }
      },
    } as any
  );
  ctx.api = api;
  return ctx;
}

const seedInitImage = (clipsDir: string, n: number, bytes = jpgA) => {
  const fileName = `${String(n).padStart(2, '0')}_Imagen_Inicial_Gemini_Test.jpg`;
  fs.writeFileSync(path.join(clipsDir, fileName), bytes);
  return fileName;
};

const clipFixture = (n: number, extra: Record<string, any> = {}) => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of an empty quiet wooden pier at sunrise with zero people present`,
  videoPrompt: `Clip ${n}: Slow steady camera push along the wooden pier at sunrise`,
  narrationSegment: `Narración del clip ${n}.`,
  ...extra,
});

// ============================================================================
// Unit Tests
// ============================================================================

test('buildPreAnimateImagePrompt includes all 7 points, does not truncate Shot 2, warns about different scene, and strips @', () => {
  const shot1 = 'Shot 1 (0-5s): Wide view of @Mary_Read holding @Cutlass on the quarterdeck. '.repeat(20);
  const shot2 = 'Shot 2 (5-10s): UNIQUE_SHOT_TWO_ACTION lantern falls into the hatch and shatters planks.';
  assert.ok(shot1.length > 1300);
  const full = buildPreAnimateImagePrompt({
    videoPrompt: `${shot1}${shot2}`,
    imagePrompt: 'Fallback image prompt',
    narration: 'En 1720 la balandra se preparaba para el abordaje.',
    hasPrevFrame: true,
  });
  for (const n of ['1)', '2)', '3)', '4)', '5)', '6)', '7)']) {
    assert.ok(full.includes(n), `missing point ${n}`);
  }
  assert.ok(full.includes('UNIQUE_SHOT_TWO_ACTION'), 'must not truncate Shot 2 after 1200 chars');
  assert.ok(full.includes('puede ser otra escena o lugar distinto'));
  assert.ok(full.includes('NO compares ni marques fallo aquí'));
  assert.ok(full.includes('Voz del narrador: «En 1720 la balandra se preparaba para el abordaje.»'));
  assert.ok(!full.includes('@'));
  assert.ok(full.includes('RESUMEN:'));
  assert.ok(full.includes('VEREDICTO:'));

  const minimal = buildPreAnimateImagePrompt({ imagePrompt: 'Fallback @Prop image', hasPrevFrame: false });
  assert.ok(!minimal.includes('2 = último fotograma'));
  assert.ok(!minimal.includes('Voz del narrador:'));
  assert.ok(minimal.includes('Fallback Prop image'));
});

test('computePreAnimateFingerprint changes on image, videoPrompt, imagePrompt, narration, or prevClipHash', () => {
  const base = {
    imageHash: 'img-1',
    videoPrompt: 'vp-1',
    imagePrompt: 'ip-1',
    narration: 'nar-1',
    prevClipHash: 'prev-1',
  };
  const fp0 = computePreAnimateFingerprint(base);
  assert.ok(fp0.length === 40);
  assert.equal(computePreAnimateFingerprint({ ...base, imageHash: '' }), '');
  assert.notEqual(computePreAnimateFingerprint({ ...base, imageHash: 'img-2' }), fp0);
  assert.notEqual(computePreAnimateFingerprint({ ...base, videoPrompt: 'vp-2' }), fp0);
  assert.notEqual(computePreAnimateFingerprint({ ...base, imagePrompt: 'ip-2' }), fp0);
  assert.notEqual(computePreAnimateFingerprint({ ...base, narration: 'nar-2' }), fp0);
  assert.notEqual(computePreAnimateFingerprint({ ...base, prevClipHash: 'prev-2' }), fp0);
});

test('parsePreAnimateImageReview & buildNonBlockingPreAnimateResult always stay warn-only and non-blocking', () => {
  assert.deepEqual(parsePreAnimateImageReview('RESUMEN: Escala correcta.\nVEREDICTO: ✅'), {
    verdict: 'ok',
    summary: 'Escala correcta.',
  });
  assert.deepEqual(parsePreAnimateImageReview('**RESUMEN:** Duda menor.\n**VEREDICTO:** ⚠️'), {
    verdict: 'warn',
    summary: 'Duda menor.',
  });
  assert.deepEqual(parsePreAnimateImageReview('RESUMEN: Muy estrecho.\nVEREDICTO: ❌'), {
    verdict: 'bad',
    summary: 'Muy estrecho.',
  });
  assert.equal(parsePreAnimateImageReview('Sin veredicto explícito.').verdict, 'warn');

  const res = buildNonBlockingPreAnimateResult('RESUMEN: El barco parece bote.\nVEREDICTO: ❌', {
    hasPrevFrame: true,
    file: 'Inicial_10.png',
    hash: 'fp123',
    imageHash: 'img123',
    at: 1700000000000,
    ms: 4200,
  });
  assert.equal(res.verdict, 'bad');
  assert.equal(res.mode, 'warn-only');
  assert.equal(res.blocked, false);
  assert.equal(res.hasPrevFrame, true);
  assert.equal(res.imageHash, 'img123');
});

test('extractPrevClipLastFrame returns null safely on missing/corrupt files and extracts the ACTUAL last frame (blue, not red)', async () => {
  const dir = fs.mkdtempSync(path.join(baseTmp, 'lastframe-'));
  const out = path.join(dir, 'nb.jpg');
  assert.equal(await extractPrevClipLastFrame(path.join(dir, 'nope.mp4'), out, FFMPEG), null);
  assert.equal(fs.existsSync(out), false);

  const badFile = path.join(dir, 'bad.mp4');
  fs.writeFileSync(badFile, 'not a real video');
  assert.equal(await extractPrevClipLastFrame(badFile, out, FFMPEG), null);

  const redBlueMp4 = makeRedBlueMp4(path.join(dir, 'red_then_blue.mp4'));
  const extracted = await extractPrevClipLastFrame(redBlueMp4, out, FFMPEG);
  assert.equal(extracted, out);
  const px = readSinglePixelRgb(out);
  assert.ok(px.b > 200 && px.r < 60, `expected blue last frame, got rgb(${px.r},${px.g},${px.b})`);
});

test('pre-animate-check route enforces guards, HELIUM MEDIUM, protected temp dir, composite hash, and warning-only output', () => {
  const src = fs.readFileSync(path.resolve('server/geminiProduction.ts'), 'utf8');
  const start = src.indexOf("app.post('/api/gemini-prod/pre-animate-check'");
  assert.ok(start > 0);
  const end = src.indexOf('app.post(', start + 10);
  const block = src.slice(start, end > 0 ? end : start + 5000);
  assert.ok(block.includes('isDirectLocalRequest'));
  assert.ok(block.includes('validateAuditAttachPaths'));
  assert.ok(block.includes("preferredModel: 'HELIUM'"));
  assert.ok(block.includes("thinkingLevel: 'MEDIUM'"));
  assert.ok(block.includes('closeTabAfterAnswer: true'));
  assert.ok(block.includes('computePreAnimateFingerprint'));
  assert.ok(block.includes('buildNonBlockingPreAnimateResult'));
  assert.ok(block.includes("mode: 'warn-only'"));
  assert.ok(block.includes('blocked: false'));
  const tryIdx = block.indexOf('try {');
  const mkIdx = block.indexOf('fs.mkdtempSync');
  assert.ok(tryIdx > 0 && mkIdx > tryIdx, 'mkdtempSync must be inside try');
  assert.ok(/finally\s*\{[\s\S]*try\s*\{\s*fs\.rmSync/.test(block), 'rmSync must be wrapped in try inside finally');
});

// ============================================================================
// Real-Loop Tests (all execute real runJob and assert video generation proceeds)
// ============================================================================

test('real loop (a): slow/hung Gemini pre-animate never blocks or delays video generation', async () => {
  let checkImageDoneAt = 0;
  let videoStartedAt = 0;
  let preAnimateCount = 0;
  const tStart = Date.now();
  const h = createHarness({
    name: 'slow-gemini',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        preAnimateCount += 1;
        // Intentionally never resolves (simulating hung Gemini tab)
        return;
      }
      if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => {
          checkImageDoneAt = Date.now();
          ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna');
        }, 5);
      } else if (cmd.prodKind === 'VIDEO') {
        videoStartedAt = Date.now();
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 20);
      }
    },
  });
  seedInitImage(h.clipsDir, 1);
  const job = await h.startAndWait();
  const elapsedMs = Date.now() - tStart;
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(job.clips['1'].video, 'done');
  assert.ok(preAnimateCount <= 1, `expected at most 1 pre-animate attempt, got ${preAnimateCount}`);
  assert.ok(videoStartedAt - checkImageDoneAt < 300, `video waited ${videoStartedAt - checkImageDoneAt} ms`);
  assert.ok(elapsedMs < 3000, `job took too long: ${elapsedMs} ms`);
  assert.equal(job.clips['1'].preAnimateCheck, undefined);
});

test('real loop (b): failed Gemini pre-animate clears stale warning, tries once, and generates video', async () => {
  let preAnimateCount = 0;
  const h = createHarness({
    name: 'down-gemini',
    clips: [clipFixture(1)],
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'GEMINI',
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
              updatedAt: Date.now(),
              preAnimateCheck: {
                verdict: 'bad',
                summary: 'Aviso viejo obsoleto',
                mode: 'warn-only',
                blocked: false,
                hasPrevFrame: false,
                file: '01_Imagen_Inicial_Gemini_Test.jpg',
                hash: 'stale-old-hash',
                at: Date.now() - 60_000,
                ms: 1000,
              },
            },
          },
        })
      );
    },
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        preAnimateCount += 1;
        setTimeout(() => ctx.replyReview(cmd.commandId, '', { failed: true, error: 'Gemini caído' }), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 30);
      }
    },
  });
  seedInitImage(h.clipsDir, 1);
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(job.clips['1'].video, 'done');
  assert.equal(preAnimateCount, 1);
  assert.equal(job.clips['1'].preAnimateCheck, undefined);
  const status = await h.call('GET /api/gemini-prod/status', { docId: h.doc.id });
  assert.equal(status.json.clips[0].preAnimateCheck, null);
});

test('real loop (c): rate-limited Gemini pre-animate tries once, never enters limit phase, and generates video', async () => {
  let preAnimateCount = 0;
  const h = createHarness({
    name: 'ratelimit-gemini',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        preAnimateCount += 1;
        setTimeout(() => ctx.replyReview(cmd.commandId, '', { rateLimited: true }), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 30);
      }
    },
  });
  seedInitImage(h.clipsDir, 1);
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.notEqual(job.phase, 'limit');
  assert.equal(job.clips['1'].video, 'done');
  assert.equal(preAnimateCount, 1);
  assert.equal(job.clips['1'].preAnimateCheck, undefined);
});

test('real loop (d1 & d2): failing mkdtempSync and failing rmSync never break production', async () => {
  // d1: TMPDIR points to a regular file -> mkdtempSync throws ENOTDIR
  const origTmpDir = process.env.TMPDIR;
  const fileAsTmp = path.join(baseTmp, 'not-a-dir-file');
  fs.writeFileSync(fileAsTmp, 'x');
  try {
    process.env.TMPDIR = fileAsTmp;
    const h1 = createHarness({
      name: 'tmpdir-mkdtemp-fail',
      clips: [clipFixture(1), clipFixture(2)],
      ffmpegPath: () => FFMPEG,
    });
    fs.writeFileSync(path.join(h1.clipsDir, '01_Clip_Flow_1080p_Prev.mp4'), mp4Bytes);
    seedInitImage(h1.clipsDir, 2);
    const job1 = await h1.startAndWait();
    assert.equal(job1.phase, 'done', job1.lastError);
    assert.equal(job1.clips['2'].video, 'done');
  } finally {
    if (origTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = origTmpDir;
  }

  // d2: read-only nested directory inside preTmp -> rmSync throws EACCES in finally
  const writableTmp = path.join(baseTmp, 'tmpdir-rm-fail-root');
  fs.mkdirSync(writableTmp, { recursive: true });
  const lockedDirs: string[] = [];
  try {
    process.env.TMPDIR = writableTmp;
    const h2 = createHarness({
      name: 'tmpdir-rm-fail',
      clips: [clipFixture(1), clipFixture(2)],
      ffmpegPath: () => FFMPEG,
      onOrder: (cmd, ctx) => {
        if (cmd.preAnimate) {
          if (cmd.attachPaths.length > 1) {
            const pTmp = path.dirname(cmd.attachPaths[1]);
            const nested = path.join(pTmp, 'locked');
            fs.mkdirSync(nested, { recursive: true });
            fs.writeFileSync(path.join(nested, 'keep'), '1');
            fs.chmodSync(nested, 0o555);
            lockedDirs.push(nested);
          }
          setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Duda menor.\nVEREDICTO: ⚠️'), 5);
        } else if (cmd.prodKind === 'REVIEW') {
          setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
        } else if (cmd.prodKind === 'VIDEO') {
          setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 40);
        }
      },
    });
    makeRedBlueMp4(path.join(h2.clipsDir, '01_Clip_Flow_1080p_Prev.mp4'));
    seedInitImage(h2.clipsDir, 2);
    const job2 = await h2.startAndWait();
    assert.equal(job2.phase, 'done', job2.lastError);
    assert.equal(job2.clips['2'].video, 'done');
  } finally {
    for (const d of lockedDirs) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {}
    }
    if (origTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = origTmpDir;
  }
});

test('real loop (e): image changing mid-query discards stale warning; mutating prompt/narration invalidates status', async () => {
  // Mid-query image change
  let preCalls1 = 0;
  const h1 = createHarness({
    name: 'mid-change',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        preCalls1 += 1;
        if (preCalls1 === 1) {
          // Overwrite initial image with bytes B before Gemini responds with ❌ for bytes A
          fs.writeFileSync(path.join(ctx.clipsDir, '01_Imagen_Inicial_Gemini_Test.jpg'), jpgB);
          setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Viejo ❌.\nVEREDICTO: ❌'), 5);
        } else {
          // Any follow-up check for bytes B fails safely without saving a warning
          setTimeout(() => ctx.replyReview(cmd.commandId, '', { failed: true, error: 'skip bytes B' }), 5);
        }
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 50);
      }
    },
  });
  seedInitImage(h1.clipsDir, 1, jpgA);
  const job1 = await h1.startAndWait();
  assert.equal(job1.phase, 'done', job1.lastError);
  assert.equal(job1.clips['1'].video, 'done');
  assert.ok(preCalls1 >= 1);
  assert.equal(job1.clips['1'].preAnimateCheck, undefined);
  assert.equal((await h1.call('GET /api/gemini-prod/status', { docId: h1.doc.id })).json.clips[0].preAnimateCheck, null);

  // Positive save on ❌ (non-blocking) + immediate invalidation when prompt or narration changes
  const h2 = createHarness({
    name: 'invalidate-status',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Barco pequeño.\nVEREDICTO: ❌'), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 60);
      }
    },
  });
  seedInitImage(h2.clipsDir, 1, jpgA);
  const job2 = await h2.startAndWait();
  assert.equal(job2.phase, 'done', job2.lastError);
  assert.equal(job2.clips['1'].video, 'done');
  assert.equal(job2.clips['1'].preAnimateCheck?.verdict, 'bad');
  assert.equal(job2.clips['1'].preAnimateCheck?.mode, 'warn-only');
  assert.equal(job2.clips['1'].preAnimateCheck?.blocked, false);
  const stValid = await h2.call('GET /api/gemini-prod/status', { docId: h2.doc.id });
  assert.equal(stValid.json.clips[0].preAnimateCheck?.verdict, 'bad');

  const origVp = h2.doc.clips[0].videoPrompt;
  h2.doc.clips[0].videoPrompt = `${origVp} cambiado`;
  assert.equal((await h2.call('GET /api/gemini-prod/status', { docId: h2.doc.id })).json.clips[0].preAnimateCheck, null);
  h2.doc.clips[0].videoPrompt = origVp;
  assert.equal((await h2.call('GET /api/gemini-prod/status', { docId: h2.doc.id })).json.clips[0].preAnimateCheck?.verdict, 'bad');
  h2.doc.clips[0].narrationSegment = 'Otra narración';
  assert.equal((await h2.call('GET /api/gemini-prod/status', { docId: h2.doc.id })).json.clips[0].preAnimateCheck, null);
});

test('real loop (f): two-shot clip (>1200 chars) keeps full Shot 2 + narration + real blue last frame of Clip 1', async () => {
  const shot1 = 'Shot 1 (0-5s): Wide view of the colonial square under dawn clouds. '.repeat(22);
  const shot2 = 'Shot 2 (5-10s): TWO_SHOT_TAIL_MARKER the clerk breaks the wax seal.';
  assert.ok(shot1.length > 1300);
  let capturedPrompt = '';
  let capturedPixel: { r: number; g: number; b: number } | null = null;
  const h = createHarness({
    name: 'two-shot-lastframe',
    clips: [
      clipFixture(1),
      clipFixture(2, {
        videoPrompt: `${shot1}${shot2}`,
        narrationSegment: 'El escribano rompió el sello antes del amanecer.',
      }),
    ],
    ffmpegPath: () => FFMPEG,
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        capturedPrompt = cmd.prompt;
        assert.equal(cmd.attachPaths.length, 2);
        capturedPixel = readSinglePixelRgb(cmd.attachPaths[1]);
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Lista para animar.\nVEREDICTO: ✅'), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 120);
      }
    },
  });
  makeRedBlueMp4(path.join(h.clipsDir, '01_Clip_Flow_1080p_Prev.mp4'));
  seedInitImage(h.clipsDir, 2, jpgA);
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(job.clips['2'].video, 'done');
  assert.ok(capturedPrompt.includes('TWO_SHOT_TAIL_MARKER'));
  assert.ok(capturedPrompt.includes('El escribano rompió el sello antes del amanecer.'));
  assert.ok(capturedPrompt.includes('puede ser otra escena o lugar distinto'));
  assert.ok(capturedPixel && capturedPixel.b > 200 && capturedPixel.r < 60, `expected blue last frame, got ${JSON.stringify(capturedPixel)}`);
  assert.equal(job.clips['2'].preAnimateCheck?.hasPrevFrame, true);
  assert.equal(job.clips['2'].preAnimateCheck?.mode, 'warn-only');
  assert.equal(job.clips['2'].preAnimateCheck?.blocked, false);
});

test('real loop (g): MAX_VIDEO_ATTEMPTS is checked before launching preAnimateCheck', async () => {
  const [origTimer, origNow] = [globalThis.setTimeout, Date.now];
  let ahead = 0;
  Date.now = () => origNow() + ahead;
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...args: any[]) =>
    origTimer(ms === 1000 ? () => ((ahead += 30_000), fn(...args)) : fn, ms === 1000 ? 1 : ms);
  try {
    let videoCalls = 0;
    let preAnimateCalls = 0;
    const h = createHarness({
      name: 'max-video-attempts',
      clips: [clipFixture(1)],
      onOrder: (cmd, ctx) => {
        if (cmd.preAnimate) {
          preAnimateCalls += 1;
          origTimer(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅'), 5);
        } else if (cmd.prodKind === 'REVIEW') {
          origTimer(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
        } else if (cmd.prodKind === 'VIDEO') {
          videoCalls += 1;
          origTimer(
            () => void ctx.call('POST /api/gemini-prod/order-result', { commandId: cmd.commandId, ok: false, error: 'fallo temporal' }),
            10
          );
        }
      },
    });
    seedInitImage(h.clipsDir, 1, jpgA);
    const job = await h.startAndWait();
    assert.equal(videoCalls, 3);
    assert.equal(preAnimateCalls, 1, 'should not re-trigger pre-animate after attempts are exhausted');
    assert.equal(job.clips['1'].videoAttempts, 3);
  } finally {
    globalThis.setTimeout = origTimer;
    Date.now = origNow;
  }
});

test('real loop (h): busy Gemini queue skips pre-animate cleanly, clears stale warning, and finishes video', async () => {
  let preAnimateCalls = 0;
  const h = createHarness({
    name: 'busy-queue',
    clips: [clipFixture(1)],
    externalGeminiBusyReason: () => 'revisión de un viral',
    seedJob: (dataDir, docId) => {
      const dir = path.join(dataDir, 'gemini-production');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${docId}.json`),
        JSON.stringify({
          docId,
          engine: 'GEMINI',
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
              updatedAt: Date.now(),
              preAnimateCheck: {
                verdict: 'bad',
                summary: 'Viejo',
                mode: 'warn-only',
                blocked: false,
                hasPrevFrame: false,
                file: '01_Imagen_Inicial_Gemini_Test.jpg',
                hash: 'old-hash-busy',
                at: Date.now() - 60_000,
                ms: 500,
              },
            },
          },
        })
      );
    },
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) preAnimateCalls += 1;
      else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 20);
      }
    },
  });
  seedInitImage(h.clipsDir, 1, jpgA);
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(job.clips['1'].video, 'done');
  assert.equal(preAnimateCalls, 0);
  // Busy queue skips BEFORE stat-ing files; status immediately discards stale warnings
  assert.equal((await h.call('GET /api/gemini-prod/status', { docId: h.doc.id })).json.clips[0].preAnimateCheck, null);
});

test('real loop (i): FLOW_AUTO never waits for pre-animate (neither paid Omni nor free Lower Priority) and keeps single queue', async () => {
  const governorRef = {
    id: '@Governor',
    tag: '@Governor',
    category: 'persona',
    description: 'Governor',
    prompt: 'Create a 6-view character reference sheet of a 55-year-old colonial governor.',
  };
  const paidClip = clipFixture(1, {
    imagePrompt: 'Image 1: Create an image in 16-9 of the 55-year-old colonial governor beside a wooden table',
    videoPrompt: 'Clip 1: The 55-year-old colonial governor turns his head toward the window.',
    hasPeople: true,
  });
  const freeClip = clipFixture(2, {
    imagePrompt: 'Image 2: Create an image in 16-9 of a wide empty harbour at sunrise with zero people present',
    videoPrompt: 'Clip 2: Slow dolly along the empty pier.',
    hasPeople: false,
  });

  // i1: mixed batch (paid Omni + free Lower Priority) with hung pre-animate:
  // at most 1 pre-animate runs at a time, and NEITHER paid nor free clip waits to send its video prompt.
  let preCalls = 0;
  let preStartedAt = 0;
  let firstFlowVideoAt = 0;
  const h1 = createHarness({
    name: 'flow-mixed-nowait',
    engine: 'FLOW_AUTO',
    clips: [paidClip, freeClip],
    references: [governorRef],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        preCalls += 1;
        preStartedAt = Date.now();
        // Hung forever: neither clip may wait for it
      } else if (cmd.prodKind === 'VIDS') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      }
    },
    onFlowVideoSend: () => {
      if (!firstFlowVideoAt) firstFlowVideoAt = Date.now();
    },
  });
  const job1 = await h1.startAndWait();
  assert.equal(job1.phase, 'done', job1.lastError);
  assert.equal(job1.clips['1'].video, 'done');
  assert.equal(job1.clips['2'].video, 'done');
  assert.equal(preCalls, 1, 'single queue must keep at most 1 in-flight pre-animate');
  // (its own wait would be minutes: a loaded Mac takes some tenths of a second)
  assert.ok(firstFlowVideoAt - preStartedAt < 5000, `Flow waited ${firstFlowVideoAt - preStartedAt} ms`);
  assert.equal(job1.clips['1'].preAnimateCheck, undefined);

  // i2: when pre-animate answers quickly in FLOW_AUTO:
  // - WHILE the batch's live temp image exists, status exposes the warning;
  // - ONCE the batch closes and deletes the temp image, status discards it (never validates against its own saved hash!).
  let statusDuringBatch: any = null;
  const h2 = createHarness({
    name: 'flow-fast-status',
    engine: 'FLOW_AUTO',
    clips: [paidClip],
    references: [governorRef],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        setTimeout(() => {
          ctx.replyReview(cmd.commandId, 'RESUMEN: Revisar escala.\nVEREDICTO: ⚠️');
          // (asked until it is noted: how long that takes depends on how busy the Mac is)
          const look = setInterval(() => {
            void ctx.call('GET /api/gemini-prod/status', { docId: ctx.doc.id }).then((r) => {
              statusDuringBatch = statusDuringBatch || (r.json.clips[0]?.preAnimateCheck ?? null);
              if (statusDuringBatch) clearInterval(look);
            });
          }, 5);
          setTimeout(() => clearInterval(look), 550);
        }, 2);
      } else if (cmd.prodKind === 'VIDS') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 600);
      }
    },
  });
  const job2 = await h2.startAndWait();
  assert.equal(job2.phase, 'done', job2.lastError);
  assert.equal(job2.clips['1'].video, 'done');
  assert.equal(job2.clips['1'].preAnimateCheck?.verdict, 'warn');
  assert.ok(job2.clips['1'].preAnimateCheck?.imageHash?.includes(':'), 'expected size:mtimeMs signature');
  assert.equal(statusDuringBatch?.verdict, 'warn', 'warning must show while live temp image exists');
  // After batch finishes and removes Flow temp image, status MUST discard it (never self-validate).
  assert.equal((await h2.call('GET /api/gemini-prod/status', { docId: h2.doc.id })).json.clips[0].preAnimateCheck, null);
});

test('real loop (j): if statSync fails on initial image before saving video, keptPicture is still restored byte-for-byte', async () => {
  const origStatSync = fs.statSync;
  let injectedFail = false;
  let sawVideoSave = false;
  const h = createHarness({
    name: 'stat-fail-kept',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.prodKind === 'VIDEO') {
        sawVideoSave = true;
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 20);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      }
    },
  });
  const imgFile = seedInitImage(h.clipsDir, 1, jpgA);
  const imgPath = path.join(h.clipsDir, imgFile);
  (fs as any).statSync = function (p: any, ...rest: any[]) {
    if (sawVideoSave && !injectedFail && String(p) === imgPath) {
      injectedFail = true;
      throw new Error('EIO simulated statSync failure');
    }
    return (origStatSync as any).call(fs, p, ...rest);
  };
  try {
    const job = await h.startAndWait();
    assert.equal(job.phase, 'done', job.lastError);
    assert.equal(job.clips['1'].video, 'done');
    assert.equal(injectedFail, true, 'must have hit statSync failure right before saveChecked');
    assert.equal(fs.readFileSync(imgPath).equals(jpgA), true, 'keptPicture must stay byte-for-byte identical');
  } finally {
    (fs as any).statSync = origStatSync;
  }
});

test('real loop (k): 10-clip batch drains FIFO queue strictly 1-at-a-time and checks all 10 without dropping any', async () => {
  const clips10 = Array.from({ length: 10 }, (_, idx) =>
    clipFixture(idx + 1, {
      imagePrompt: `Image ${idx + 1}: Create an image in 16-9 of an empty harbour pier ${idx + 1} with zero people present`,
      videoPrompt: `Clip ${idx + 1}: Slow dolly along empty pier ${idx + 1}.`,
      hasPeople: false,
    })
  );
  let active = 0;
  let maxConcurrent = 0;
  const seenClips: number[] = [];
  const h = createHarness({
    name: 'ten-clip-fifo',
    engine: 'FLOW_AUTO',
    clips: clips10,
    flowVideoRenderMs: 180,
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        const m = /empty pier (\d+)/.exec(cmd.prompt);
        if (m) seenClips.push(Number(m[1]));
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        setTimeout(() => {
          active -= 1;
          ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅');
        }, 4);
      } else if (cmd.prodKind === 'REVIEW') {
        // Keep the batch alive long enough (~120 ms total across video reviews) for all 10 queued warnings to drain 1-by-1
        const delay = /^Revisa el video/.test(cmd.prompt) ? 20 : 5;
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), delay);
      }
    },
  });
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(maxConcurrent, 1, `expected max concurrency 1, got ${maxConcurrent}`);
  assert.deepEqual(seenClips, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (let n = 1; n <= 10; n++) {
    assert.equal(job.clips[String(n)].video, 'done');
    assert.equal(job.clips[String(n)].preAnimateCheck?.verdict, 'ok');
  }
});

test('real loop (l): deleted clip discards its warning and never shows in status', async () => {
  const h = createHarness({
    name: 'deleted-clip',
    clips: [clipFixture(1)],
    onOrder: (cmd, ctx) => {
      if (cmd.preAnimate) {
        // Remove clip 1 from the document while pre-animate is in flight
        h.doc.clips = [];
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: No debería guardarse.\nVEREDICTO: ❌'), 5);
      } else if (cmd.prodKind === 'REVIEW') {
        setTimeout(() => ctx.replyReview(cmd.commandId, 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'), 5);
      } else if (cmd.prodKind === 'VIDEO') {
        setTimeout(() => void ctx.replyMedia(cmd.commandId, `data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 40);
      }
    },
  });
  seedInitImage(h.clipsDir, 1, jpgA);
  const job = await h.startAndWait();
  assert.equal(job.phase, 'done', job.lastError);
  assert.equal(job.clips['1'].preAnimateCheck, undefined);
  const st = await h.call('GET /api/gemini-prod/status', { docId: h.doc.id });
  assert.deepEqual(st.json.clips, []);
});

test('source check: pre-animate never reads full video/image bytes (uses statSync size:mtimeMs) and checks busy before stat', () => {
  const src = fs.readFileSync(path.resolve('server/geminiProduction.ts'), 'utf8');
  assert.ok(!src.includes('awaitPaidFlowPreAnimateBatch'));
  assert.ok(!src.includes('preAnimatePaidWaitMs'));
  assert.ok(!src.includes('FLOW_PAID_PRE_ANIMATE_WAIT_MS'));
  const start = src.indexOf('const startPreAnimateItem =');
  assert.ok(start > 0);
  const end = src.indexOf("// ---- «Flow (automático)»", start);
  assert.ok(end > start);
  const block = src.slice(start, end);
  const drainStart = block.indexOf('function drainPreAnimateQueue()');
  assert.ok(drainStart > 0);
  const drainBlock = block.slice(drainStart);
  const busyIdx = drainBlock.indexOf('isPreAnimateQueueBusy()');
  const readIdx = drainBlock.indexOf('readLivePreAnimate(');
  assert.ok(busyIdx > 0 && readIdx > busyIdx, 'must check Gemini availability before reading file stats');
  assert.ok(!block.includes('fileHash('), 'pre-animate must use size:mtimeMs stat signature, not fileHash');
  assert.ok(block.includes('parallelNewTab: true'));
  assert.ok(block.includes('closeTabAfterAnswer: true'));
  const summaryStart = src.indexOf('const liveFlowTmp = activeFlowTempImages');
  assert.ok(summaryStart > 0);
  assert.ok(!src.slice(summaryStart, summaryStart + 600).includes('st.preAnimateCheck.imageHash'), 'summary must never self-validate Flow warning against saved imageHash');
});

test('real loop (m): if peekDocumentary throws, warning is discarded and production finishes cleanly', async () => {
  const dataDir = path.join(baseTmp, 'peek-throw-data');
  const folder = path.join(baseTmp, 'peek-throw-doc');
  const clipsDir = path.join(folder, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const doc = { id: 'doc-peek-throw', title: 'peek-throw', clips: [clipFixture(1)], references: [] };
  seedInitImage(clipsDir, 1, jpgA);
  let throwPeek = false;
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const api: any = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: saverPort,
      readDocumentaries: () => [doc],
      peekDocumentary: () => {
        if (throwPeek) throw new Error('store temporarily unavailable');
        return doc;
      },
      resolveDocFolder: () => folder,
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => '/usr/bin/true',
      orderClaimedAt: () => Date.now(),
      isLocalCaller: () => true,
      linkClipVideo: () => {},
      enqueueGeminiOrder: (cmd: any) => {
        if (cmd.preAnimate) {
          throwPeek = true;
          setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text: 'RESUMEN: Malo.\nVEREDICTO: ❌' }), 5);
        } else if (cmd.prodKind === 'REVIEW') {
          setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text: 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna' }), 5);
        } else if (cmd.prodKind === 'VIDEO') {
          setTimeout(() => {
            const res: any = { status: () => res, json: () => res };
            void routes.get('POST /api/gemini-prod/order-result')({ body: { commandId: cmd.commandId, ok: true, dataUrl: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } }, res);
          }, 30);
        }
      },
    } as any
  );
  const call = async (key: string, body: any) => {
    const res: any = { status: () => res, json: () => res };
    await routes.get(key)({ body, query: body, headers: {} }, res);
  };
  await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'GEMINI' });
  await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: true });
  for (let i = 0; i < 600 && api.anyRunning(); i++) await new Promise((r) => setTimeout(r, 10));
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8'));
  assert.equal(saved.phase, 'done');
  assert.equal(saved.clips['1'].video, 'done');
  assert.equal(saved.clips['1'].preAnimateCheck, undefined);
});

test('source check (part B): Gemini busy during frame extract re-queues without marking attempted, and cooldown timer is cleared on finish', () => {
  const src = fs.readFileSync(path.resolve('server/geminiProduction.ts'), 'utf8');
  const start = src.indexOf('const clearPreAnimateCooldownTimer =');
  assert.ok(start > 0);
  const end = src.indexOf("// ---- «Flow (automático)»", start);
  assert.ok(end > start);
  const block = src.slice(start, end);
  assert.ok(block.includes('preAnimateQueue.unshift(item)'), 'must re-queue item if Gemini turns busy during frame extract');
  assert.ok(block.includes('clearPreAnimateCooldownTimer()'), 'must cancel cooldown wake timer when queue closes');
  assert.ok(block.includes('schedulePreAnimateCooldownWake()'), 'must wake queue when cooldown expires');
  const addIdx = block.indexOf('preAnimateAttempted.add(');
  const sendIdx = block.indexOf("sendOrder('REVIEW'");
  assert.ok(addIdx > 0 && sendIdx > addIdx && sendIdx - addIdx < 300, 'must mark attempted right before sendOrder');
});
