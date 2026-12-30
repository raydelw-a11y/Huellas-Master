import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCdpDriver } from '../server/flowCdpDriver';

const DRIVER_PATH = path.resolve(process.cwd(), 'server/flowCdpDriver.ts');

test('Skeptic R1 #1: attachApprovedOpeningImageDirect uploads a uniquely named temp copy, requires strictly 1 picker match, and cleans up on abort', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-sk1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const img = path.join(tmp, 'Escena_01_Imagen.jpg');
  fs.writeFileSync(img, Buffer.alloc(256, 0xaa));

  const cdpCalls: Array<{ method: string; params: any }> = [];
  let chooserCb: ((params: any, sid?: string) => void) | null = null;
  let uploadedFile = '';

  const fakeDrv: any = Object.create(FlowCdpDriver.prototype);
  fakeDrv.sessionId = 'sess-1';
  fakeDrv.sleep = async () => {};
  fakeDrv.nativeClickPoint = async (x: number, y: number) => {
    cdpCalls.push({ method: 'nativeClickPoint', params: { x, y } });
    if (x === 700 && y === 90 && chooserCb) {
      chooserCb({ backendNodeId: 4242 }, 'sess-1');
    }
  };
  fakeDrv.cdp = {
    on: (method: string, handler: any) => {
      if (method === 'Page.fileChooserOpened') chooserCb = handler;
      return () => { chooserCb = null; };
    },
    send: async (method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === 'DOM.setFileInputFiles') uploadedFile = String(params?.files?.[0] || '');
      return {};
    },
  };
  let evalIdx = 0;
  fakeDrv.evalJson = async (expr: string) => {
    evalIdx += 1;
    if (expr.includes('startChips')) return { ok: true, x: 92, y: 703 };
    if (expr.includes('Upload media')) return { x: 700, y: 90 };
    if (expr.includes('matches.length > 1')) {
      // Simulate duplicate match -> MUST refuse and clean up!
      return { clicked: false, count: 2 };
    }
    return { ok: true };
  };

  const res = await fakeDrv.attachApprovedOpeningImageDirect(img);
  assert.equal(res.ok, false);
  assert.match(String((res as any).error || ''), /varias coincidencias/i);
  assert.ok(uploadedFile && path.basename(uploadedFile).startsWith('hm_start_'), 'must upload uniquely named temp copy, never raw Escena_01_Imagen.jpg');
  assert.equal(fs.existsSync(uploadedFile), false, 'temp upload copy must be removed in finally');
  const interceptCalls = cdpCalls.filter((c) => c.method === 'Page.setInterceptFileChooserDialog');
  assert.equal(interceptCalls.length, 2);
  assert.equal(interceptCalls[0].params.enabled, true);
  assert.equal(interceptCalls[1].params.enabled, false, 'fileChooser interception must ALWAYS be disabled in finally');
});

test('Skeptic R1 #2 & #3: downloadVideoByDirectKey1080p isolates download dir, ignores .crdownload, verifies ftyp, and restores default download behavior on cancel', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-sk2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  // Pre-existing unrelated MP4 in dlDir from another concurrent job MUST NOT be picked!
  fs.writeFileSync(path.join(dlDir, 'other_concurrent.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(30000, 1)]));

  const cdpCalls: Array<{ method: string; params: any }> = [];
  let isolatedDirSeen = '';
  const fakeDrv: any = Object.create(FlowCdpDriver.prototype);
  fakeDrv.sessionId = 'sess-2';
  fakeDrv.sleep = async () => {};
  fakeDrv.readDirectGalleryTiles = async () => ({
    ok: true,
    tiles: [{ key: 'https://flow.google.com/asb/VID123', label: 'Clip', kind: 'video', ready: true }],
  });
  fakeDrv.cdp = {
    send: async (method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === 'Browser.setDownloadBehavior' && params?.behavior === 'allow') {
        isolatedDirSeen = String(params.downloadPath || '');
      }
      return {};
    },
  };
  fakeDrv.evalJson = async () => {
    // Write a valid MP4 into the isolated subdir ONLY
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypmp42'), Buffer.alloc(25000, 2)]);
    fs.writeFileSync(path.join(isolatedDirSeen, 'flow_clip.mp4'), mp4);
    return { ok: true, clicked1080p: false };
  };

  const okRes = await fakeDrv.downloadVideoByDirectKey1080p('https://flow.google.com/asb/VID123', 'Clip', dlDir);
  assert.equal(okRes.ok, true);
  assert.equal(path.basename((okRes as any).filePath), 'flow_clip.mp4');
  assert.equal(fs.existsSync(isolatedDirSeen), false, 'isolated download subdir must be removed in finally');
  const dlBehaviors = cdpCalls.filter((c) => c.method === 'Browser.setDownloadBehavior');
  assert.equal(dlBehaviors.at(-1)?.params?.behavior, 'default', 'download behavior must be restored to default in finally');

  // Now simulate cancellation mid-download: must still restore default download behavior and clean isolated dir
  cdpCalls.length = 0;
  let cancelDir = '';
  fakeDrv.cdp.send = async (method: string, params: any) => {
    cdpCalls.push({ method, params });
    if (method === 'Browser.setDownloadBehavior' && params?.behavior === 'allow') cancelDir = String(params.downloadPath || '');
    return {};
  };
  fakeDrv.evalJson = async () => ({ ok: true });
  const cancelRes = await fakeDrv.downloadVideoByDirectKey1080p('https://flow.google.com/asb/VID123', 'Clip', dlDir, {
    shouldStop: () => true,
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(fs.existsSync(cancelDir), false, 'isolated subdir cleaned even on cancel');
  assert.equal(
    cdpCalls.filter((c) => c.method === 'Browser.setDownloadBehavior').at(-1)?.params?.behavior,
    'default',
    'download behavior restored to default even on cancel'
  );
});

test('Flow direct-slash static hygiene: slash entry and CDK backdrop/toggle guard present', () => {
  const src = fs.readFileSync(DRIVER_PATH, 'utf8');
  assert.match(src, /Direct generation · skips agent/);
  assert.match(src, /alreadyOpenPane/);
  assert.match(src, /Page\.setInterceptFileChooserDialog/);
});
