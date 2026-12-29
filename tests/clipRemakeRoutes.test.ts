// HTTP route integration tests for server/clipRemakeRoutes.ts on an ephemeral Express server.
// Run: /usr/sbin/taskpolicy -b npx tsx --test tests/clipRemakeRoutes.test.ts
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import ffmpegStatic from 'ffmpeg-static';
import { createClipRemakeManager, sha256File } from '../server/clipRemakeStaging';
import { registerClipRemakeRoutes } from '../server/clipRemakeRoutes';

const FFMPEG_BIN = String(ffmpegStatic || 'ffmpeg');
const tmpBase = fs.mkdtempSync(
  path.join(fs.realpathSync(os.tmpdir()), 'huellas-clip-remake-routes-')
);
after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

let videoV1 = '';
let videoV2 = '';
let videoV3 = '';
let posterV1 = '';
let shaV1 = '';
let shaV2 = '';
let shaV3 = '';

function makeMp4(outPath: string, sourceExpr: string): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync(
    FFMPEG_BIN,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      sourceExpr,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=44100:cl=mono',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { stdio: 'pipe' }
  );
}

before(async () => {
  const fx = path.join(tmpBase, 'fx');
  fs.mkdirSync(fx, { recursive: true });
  videoV1 = path.join(fx, 'v1.mp4');
  videoV2 = path.join(fx, 'v2.mp4');
  videoV3 = path.join(fx, 'v3.mp4');
  posterV1 = path.join(fx, 'v1.jpg');

  makeMp4(videoV1, 'testsrc2=size=320x180:duration=1:rate=24');
  makeMp4(videoV2, 'smptebars=size=320x180:duration=1:rate=24');
  makeMp4(videoV3, 'rgbtestsrc=size=320x180:duration=1:rate=24');
  execFileSync(
    FFMPEG_BIN,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoV1, '-frames:v', '1', '-q:v', '2', posterV1],
    { stdio: 'pipe' }
  );

  [shaV1, shaV2, shaV3] = await Promise.all([
    sha256File(videoV1),
    sha256File(videoV2),
    sha256File(videoV3),
  ]);
});

async function startTestServer() {
  const root = fs.mkdtempSync(path.join(tmpBase, 'srv-'));
  const storeDir = path.join(root, 'store');
  const allowedDir = path.join(root, 'allowed');
  const docRoot = path.join(root, '0YouTube', 'Video_HTTP');
  const clipsDir = path.join(docRoot, '05_Clips_Video');
  const seoDir = path.join(docRoot, '01_Guion_y_SEO');
  for (const d of [storeDir, allowedDir, clipsDir, seoDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const activeVideoName = '01_HTTP_Original_4K.mp4';
  const activeFrameName = '01_Imagen_Inicial_HTTP_Original.jpg';
  fs.copyFileSync(videoV1, path.join(clipsDir, activeVideoName));
  fs.copyFileSync(posterV1, path.join(clipsDir, activeFrameName));

  const rawClipsText =
    'Image 01 (00:00 - 00:08): imagen inicial http\n' +
    'Clip 01 (00:00 - 00:08): clip inicial http\n';
  fs.writeFileSync(path.join(seoDir, 'Prompts_Clips_Flow.txt'), rawClipsText, 'utf8');

  const docId = 'doc-http-1';
  const doc: any = {
    id: docId,
    title: 'HTTP Test',
    rawClipsText,
    clips: [
      {
        id: 'http-clip-1',
        clipNumber: 1,
        imagePrompt: 'Image 01 (00:00 - 00:08): imagen inicial http',
        videoPrompt: 'Clip 01 (00:00 - 00:08): clip inicial http',
        videoSavedFileName: activeVideoName,
        videoReady: true,
        imageReady: true,
        recreated: false,
      },
    ],
  };

  const lockQueues = new Map<string, Promise<unknown>>();
  const manager = createClipRemakeManager({
    storeDir,
    allowedSourceRoots: [allowedDir, docRoot],
    ffmpegPath: () => FFMPEG_BIN,
    withClipLock: async (r, n, fn) => {
      const key = `${path.resolve(r)}::${n}`;
      const prev = lockQueues.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = prev.then(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          })
      );
      lockQueues.set(key, next);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (lockQueues.get(key) === next) {
          lockQueues.delete(key);
        }
      }
    },
    matchVideoClipNumber: (entry) => {
      const m = String(entry || '').match(
        /^(?:(?:clip|broll|video|scene)[_\-\s.]*)?0*(\d+)[_\-\s.(].*\.(mp4|webm|mov)$/i
      );
      return m ? Number.parseInt(m[1], 10) : 0;
    },
    matchFrameClipNumber: (entry) => {
      const m = String(entry || '').match(/^0*(\d+)_Imagen_Inicial_.*\.(png|jpg|jpeg|webp)$/i);
      return m ? { clipNumber: Number.parseInt(m[1], 10), tier: 2 } : { clipNumber: 0, tier: 0 };
    },
    resolveDocContext: async (args) => {
      if (args.docId && args.docId !== docId) {
        return { ok: false, status: 404, error: 'Documental no encontrado.' };
      }
      return { ok: true, docId, docRoot, clipsDir, doc };
    },
    applyDocClipUpdate: async ({ clipNumber, clipPatch, rawClipsText: nextRaw }) => {
      const idx = doc.clips.findIndex((c: any) => c.clipNumber === clipNumber);
      const next = { ...doc.clips[idx] };
      for (const [k, v] of Object.entries(clipPatch)) {
        if (v === undefined) {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      doc.clips[idx] = next;
      if (typeof nextRaw === 'string') {
        doc.rawClipsText = nextRaw;
      }
      return { ok: true, updatedClip: next };
    },
  });

  const app = express();
  app.use(express.json());
  registerClipRemakeRoutes(app, {
    manager,
    isLocal: (req) => req.headers['x-test-remote'] !== '1',
    authorize: (req) => req.headers['x-test-unauth'] !== '1',
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    docId,
    storeDir,
    allowedDir,
    clipsDir,
    activeVideoName,
    doc,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('Clip Remake Express routes', () => {
  test(
    'authorize 401 before multer, list, remote 403, multipart, Range, IDs, credits, rollback & discard',
    async () => {
    const srv = await startTestServer();
    const postJson = (route: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${srv.baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

    try {
      // 1) Empty list & authorize=false rejects multipart /stage with 401 BEFORE multer writes temp file
      const rList0 = await fetch(`${srv.baseUrl}/api/clip-remakes/list?docId=${srv.docId}`);
      assert.equal(rList0.status, 200);
      assert.deepEqual((await rList0.json()).slots, []);

      const rUnauthList = await fetch(`${srv.baseUrl}/api/clip-remakes/list?docId=${srv.docId}`, {
        headers: { 'x-test-unauth': '1' },
      });
      assert.equal(rUnauthList.status, 401);

      const v2Bytes = fs.readFileSync(videoV2);
      const tmpBefore = new Set(
        fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('huellas_clip_remake_up_'))
      );
      const unauthForm = new FormData();
      unauthForm.append('file', new Blob([v2Bytes.subarray(0, 2048)], { type: 'video/mp4' }), 'unauth.mp4');
      unauthForm.append('docId', srv.docId);
      unauthForm.append('clipNumber', '1');
      const rUnauthStage = await fetch(`${srv.baseUrl}/api/clip-remakes/stage`, {
        method: 'POST',
        headers: { 'x-test-unauth': '1' },
        body: unauthForm,
      });
      assert.equal(rUnauthStage.status, 401);
      const tmpAdded = fs
        .readdirSync(os.tmpdir())
        .filter((f) => f.startsWith('huellas_clip_remake_up_') && !tmpBefore.has(f));
      assert.deepEqual(tmpAdded, []);
      assert.equal(fs.existsSync(path.join(srv.storeDir, 'clip-remakes', srv.docId)), false);

      // 2) Remote JSON filePath -> 403
      const localV2 = path.join(srv.allowedDir, 'local_v2.mp4');
      fs.copyFileSync(videoV2, localV2);
      const rRemoteJson = await postJson(
        '/api/clip-remakes/stage',
        { docId: srv.docId, clipNumber: 1, filePath: localV2 },
        { 'x-test-remote': '1' }
      );
      assert.equal(rRemoteJson.status, 403);

      // 3) Authorized remote multipart upload works (iPhone over tunnel)
      const form = new FormData();
      form.append('file', new Blob([v2Bytes], { type: 'video/mp4' }), 'uploaded_v2.mp4');
      form.append('docId', srv.docId);
      form.append('clipNumber', '1');
      form.append('installedBy', 'Raydel iPhone');
      form.append('origin', 'archivo');
      form.append('reviewResult', JSON.stringify({ status: 'approved', summary: 'Subido OK' }));
      form.append('textPatch', JSON.stringify({ videoPrompt: 'Clip 01: subido por multipart' }));
      const rUpload = await fetch(`${srv.baseUrl}/api/clip-remakes/stage`, {
        method: 'POST',
        headers: { 'x-test-remote': '1' },
        body: form,
      });
      assert.equal(rUpload.status, 200);
      const jUpload = await rUpload.json();
      assert.equal(jUpload.ok, true);
      assert.equal(jUpload.autoApproved, false);
      assert.equal(jUpload.candidate.sha256, shaV2);
      assert.equal(jUpload.candidate.origin, 'archivo');

      // 4) GET /api/clip-remakes/media: Range 206, out-of-bounds 416, poster 200, traversal 403
      const rRange = await fetch(`${srv.baseUrl}${jUpload.candidate.videoUrl}`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(rRange.status, 206);
      assert.equal(rRange.headers.get('accept-ranges'), 'bytes');
      assert.equal(rRange.headers.get('cache-control'), 'private, no-cache, must-revalidate');
      assert.equal(rRange.headers.get('content-range'), `bytes 0-1023/${v2Bytes.length}`);
      assert.deepEqual(Buffer.from(await rRange.arrayBuffer()), v2Bytes.subarray(0, 1024));

      const rOob = await fetch(`${srv.baseUrl}${jUpload.candidate.videoUrl}`, {
        headers: { Range: `bytes=${v2Bytes.length + 50}-${v2Bytes.length + 100}` },
      });
      assert.equal(rOob.status, 416);

      const rPoster = await fetch(`${srv.baseUrl}${jUpload.candidate.posterUrl}`);
      assert.equal(rPoster.status, 200);
      assert.equal(rPoster.headers.get('content-type'), 'image/jpeg');
      assert.ok((await rPoster.arrayBuffer()).byteLength > 500);

      const candPosterUrl =
        `${srv.baseUrl}/api/clip-remakes/media` +
        `?docId=${srv.docId}&clipNumber=1&kind=candidate_poster&id=${jUpload.candidate.candidateId}`;
      assert.equal((await fetch(candPosterUrl)).status, 200);

      const traversalUrl =
        `${srv.baseUrl}/api/clip-remakes/media` +
        '?docId=..%2Fetc&clipNumber=1&kind=staging&asset=video&id=cand_1';
      assert.equal((await fetch(traversalUrl)).status, 403);

      // 5) Explicit candidateId required (Skeptic #4) + archive credit enforcement via HTTP
      const rMissingCandId = await postJson('/api/clip-remakes/approve', {
        docId: srv.docId,
        clipNumber: 1,
      });
      assert.equal(rMissingCandId.status, 400);

      const rMissingCredit = await postJson('/api/clip-remakes/approve', {
        docId: srv.docId,
        clipNumber: 1,
        candidateId: jUpload.candidate.candidateId,
      });
      assert.equal(rMissingCredit.status, 400);

      const rHtmlCredit = await postJson('/api/clip-remakes/approve', {
        docId: srv.docId,
        clipNumber: 1,
        candidateId: jUpload.candidate.candidateId,
        archiveCredit: {
          author: '<b>Autor</b>',
          year: '1720',
          institution: 'Library of Congress',
          license: 'Public domain',
          sourceUrl: 'https://www.loc.gov/item/2001695810/',
        },
      });
      assert.equal(rHtmlCredit.status, 400);
      assert.equal(await sha256File(path.join(srv.clipsDir, srv.activeVideoName)), shaV1);

      const rApprove = await postJson('/api/clip-remakes/approve', {
        docId: srv.docId,
        clipNumber: 1,
        candidateId: jUpload.candidate.candidateId,
        archiveCredit: {
          author: 'Herman Moll',
          year: '1720',
          institution: 'Library of Congress',
          license: 'Public domain',
          sourceUrl: 'https://www.loc.gov/item/2001695810/',
        },
      });
      assert.equal(rApprove.status, 200);
      const jApprove = await rApprove.json();
      assert.equal(await sha256File(path.join(srv.clipsDir, jApprove.fileName)), shaV2);
      assert.equal(srv.doc.clips[0].brollOrigin, 'archive');
      assert.equal(srv.doc.clips[0].archiveImage.institution, 'Library of Congress');

      const rBkpRange = await fetch(`${srv.baseUrl}${jApprove.slot.backups[0].videoUrl}`, {
        headers: { Range: 'bytes=0-511' },
      });
      assert.equal(rBkpRange.status, 206);
      assert.equal((await rBkpRange.arrayBuffer()).byteLength, 512);

      // 6) Local JSON autoApprove: true -> 200; rollback requires explicit backupId (400 if omitted)
      const localV3 = path.join(srv.allowedDir, 'local_v3.mp4');
      fs.copyFileSync(videoV3, localV3);
      const rAuto = await postJson('/api/clip-remakes/stage', {
        docId: srv.docId,
        clipNumber: 1,
        filePath: localV3,
        installedBy: 'Agente Vids',
        origin: 'vids',
        reviewResult: { status: 'approved' },
        autoApprove: true,
      });
      assert.equal(rAuto.status, 200);
      const jAuto = await rAuto.json();
      assert.equal(jAuto.autoApproved, true);
      assert.equal(await sha256File(path.join(srv.clipsDir, jAuto.applied.fileName)), shaV3);
      assert.equal(jAuto.slot.backups.length, 2);

      const rMissingBkpId = await postJson('/api/clip-remakes/rollback', {
        docId: srv.docId,
        clipNumber: 1,
      });
      assert.equal(rMissingBkpId.status, 400);

      const rRb = await postJson('/api/clip-remakes/rollback', {
        docId: srv.docId,
        clipNumber: 1,
        backupId: jAuto.applied.backupId,
      });
      assert.equal(rRb.status, 200);
      const jRb = await rRb.json();
      assert.equal(jRb.sha256, shaV2);
      assert.equal(srv.doc.clips[0].brollOrigin, 'archive');
      assert.equal(
        srv.doc.clips[0].archiveImage.sourceUrl,
        'https://www.loc.gov/item/2001695810/'
      );

      // 7) Stage & discard -> archived (not deleted), final list confirms 3 backups & active v2
      const rStageDisc = await postJson('/api/clip-remakes/stage', {
        docId: srv.docId,
        clipNumber: 1,
        filePath: localV3,
      });
      const jStageDisc = await rStageDisc.json();
      const rDisc = await postJson('/api/clip-remakes/discard', {
        docId: srv.docId,
        clipNumber: 1,
        candidateId: jStageDisc.candidate.candidateId,
        reason: 'Descartado HTTP',
      });
      const jDisc = await rDisc.json();
      assert.equal(jDisc.ok, true);
      assert.equal(jDisc.slot.candidate, null);
      assert.equal(await sha256File(path.join(jDisc.archivedDir, 'candidate.mp4')), shaV3);

      const rFinal = await fetch(`${srv.baseUrl}/api/clip-remakes/list?docId=${srv.docId}&clipNumber=1`);
      const jFinal = await rFinal.json();
      assert.equal(jFinal.slot.candidate, null);
      assert.equal(jFinal.slot.current.videoSha256, shaV2);
      assert.equal(jFinal.slot.backups.length, 3);
      assert.ok(jFinal.slot.backups.find((b: any) => b.videoSha256 === shaV1));
    } finally {
      await srv.close();
    }
  });
});
