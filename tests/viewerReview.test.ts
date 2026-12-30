import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VIEWER_REVIEW_MIN_SPACING_MS,
  aggregateViewerChunks,
  buildViewerReviewPrompt,
  compareViewerReviews,
  createViewerReview,
  formatViewerReviewForCola,
  isViewerReviewEnabledFor,
  parseViewerReviewAnswer,
  planViewerChunks,
  readViewerReviewConfig,
  readViewerReviewResult,
  readViewerReviewVersions,
  resolveViewerReviewTarget,
  viewerReviewVersionsDir,
  writeViewerReviewConfig,
  writeViewerReviewResult,
} from '../server/viewerReview';
import { registerViewerReviewRoutes } from '../server/viewerReviewRoutes';
import { makeTunnelAccessFilter, readCookieValue, tunnelKeyMatches } from '../server/tunnelAccessPaths';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';

test('Prompt contains all 7 exact first-time viewer questions and ZERO agent/script context', () => {
  const shortPrompt = buildViewerReviewPrompt({ kind: 'viral' });
  assert.match(shortPrompt, /primera vez/i);
  assert.match(shortPrompt, /teléfono/i);
  assert.match(shortPrompt, /¿De qué trata\?/);
  assert.match(shortPrompt, /¿Dónde te aburriste o te habrías ido \(segundo exacto\)\?/);
  assert.match(shortPrompt, /¿Lo verías completo\?/);
  assert.match(shortPrompt, /¿Qué no entendiste\?/);
  assert.match(shortPrompt, /¿Qué te habría gustado ver\?/);
  assert.match(shortPrompt, /¿Lo compartirías\?/);
  assert.match(shortPrompt, /Nota del 1 al 10/);
  assert.doesNotMatch(shortPrompt, /EXPECTED_TRANSCRIPT|LAST_WORDS|eslogan|Every story leaves a trace|Cada historia deja una huella/i);

  const chunkPrompt = buildViewerReviewPrompt({ kind: 'documental', chunkIndex: 1, chunkCount: 3, chunkStartSec: 290, chunkEndSec: 580 });
  assert.match(chunkPrompt, /tramo 2 de 3/i);
  assert.match(chunkPrompt, /4:50/);
  assert.match(chunkPrompt, /9:40/);
});

test('Parser extracts all 7 viewer answers, timestamps, Yes/No, score clamp & cola-videos summary', () => {
  const answer = [
    'Me enganchó desde el primer segundo, aunque al medio baja un poco el ritmo.',
    '**TEMA:** Trabajadores Mohawk construyendo rascacielos en Nueva York en 1930.',
    '**ABURRIMIENTO:** 0:38 — la explicación técnica se alarga un poco.',
    '**COMPLETO:** Sí — quiero saber cómo termina la historia.',
    '**CONFUSO:** No quedó claro cuánto cobraban.',
    '**FALTO:** Un plano final mostrando el edificio terminado hoy.',
    '**COMPARTIR:** No — le falta un cierre más fuerte.',
    '**NOTA_ESPECTADOR:** 8.5/10',
  ].join('\n');

  const p = parseViewerReviewAnswer(answer);
  assert.equal(p.complete, true);
  assert.equal(p.score, 8.5);
  assert.equal(p.wouldWatchFull, true);
  assert.equal(p.wouldShare, false);
  assert.deepEqual(p.boredTimestamps, ['0:38']);
  assert.match(p.about, /Mohawk/);
  assert.match(p.unclear, /cuánto cobraban/);
  assert.match(p.wantedMore, /edificio terminado/);

  // Out-of-range scores and non-numeric range phrases are rejected as null (incomplete)
  assert.equal(parseViewerReviewAnswer('NOTA_ESPECTADOR: 15/10').score, null);
  assert.equal(parseViewerReviewAnswer('NOTA_ESPECTADOR: 0/10').score, null);
  assert.equal(parseViewerReviewAnswer('NOTA_ESPECTADOR: En el tramo 2 le pongo 8/10').score, 8);
  assert.equal(parseViewerReviewAnswer('NOTA_ESPECTADOR: No puedo puntuar del 1 al 10').score, null);
  assert.equal(parseViewerReviewAnswer('NOTA_ESPECTADOR: 8').score, 8);
  const noScoreAllElse = parseViewerReviewAnswer([
    'TEMA: Prueba.',
    'ABURRIMIENTO: Ninguno',
    'COMPLETO: Sí',
    'CONFUSO: Todo claro',
    'FALTO: Nada',
    'COMPARTIR: Sí',
    'NOTA_ESPECTADOR: No puedo puntuar del 1 al 10',
  ].join('\n'));
  assert.equal(noScoreAllElse.score, null);
  assert.equal(noScoreAllElse.complete, false);

  const cola = formatViewerReviewForCola({ ...p, status: 'done', error: '' });
  assert.match(cola, /Espectador 8\.5\/10/);
  assert.match(cola, /¿Completo\?: Sí/);
  assert.match(cola, /¿Comparte\?: No/);
  assert.match(cola, /0:38/);
  assert.match(cola, /Confuso:/);
  assert.match(cola, /Faltó:/);

  // Chunk aggregation shifts timestamps onto full-video clock
  const agg = aggregateViewerChunks([
    { parsed: p, startSec: 0, endSec: 295, answer: 'a1' },
    {
      parsed: {
        ...p,
        boredAt: '0:15 — transición lenta',
        boredTimestamps: ['0:15'],
        wouldWatchFull: false,
        wouldShare: false,
        score: 6.5,
      },
      startSec: 295,
      endSec: 590,
      answer: 'a2',
    },
  ]);
  assert.equal(agg.score, 7.5);
  assert.equal(agg.wouldWatchFull, false);
  assert.equal(agg.wouldShare, false);
  assert.ok(agg.boredAt.includes('5:10'), `expected shifted timestamp 5:10 in ${agg.boredAt}`);
  assert.deepEqual(planViewerChunks(600), [
    { startSec: 0, endSec: 200 },
    { startSec: 200, endSec: 400 },
    { startSec: 400, endSec: 600 },
  ]);
});

test('Target resolver handles all 5 video kinds safely, rejects symlinks and unmounted originals', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-viewer-resolve-'));
  try {
    const storeDir = path.join(root, 'store');
    const viralDir = path.join(root, 'viral');
    const exportsDir = path.join(viralDir, 'exports');
    const outsideDir = path.join(root, 'outside');
    const docFolder = path.join(root, 'doc-folder');
    for (const d of [storeDir, viralDir, exportsDir, outsideDir, docFolder]) fs.mkdirSync(d, { recursive: true });

    // 1. Documental (real `<storeDir>/doc-review/<docId>.copia.json` schema)
    const docRevRoot = path.join(storeDir, 'doc-review');
    fs.mkdirSync(docRevRoot, { recursive: true });
    const docCopy = path.join(docRevRoot, 'doc-1.mp4');
    fs.writeFileSync(docCopy, 'doc-copy');
    fs.writeFileSync(path.join(docRevRoot, 'doc-1.copia.json'), JSON.stringify({ docId: 'doc-1', at: Date.now() - 5000, copyFile: docCopy }));
    const rDoc = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'documental', docId: 'doc-1' });
    assert.equal(rDoc.ok, true);
    if (rDoc.ok) assert.equal(rDoc.target.file, fs.realpathSync(docCopy));

    // 2. Viral (original with mounted video + unmounted original refuses saved/ fallback!)
    const origDir = path.join(viralDir, 'originals', 'doc-1');
    const savedDir = path.join(viralDir, 'saved');
    fs.mkdirSync(origDir, { recursive: true });
    fs.mkdirSync(savedDir, { recursive: true });
    const origMp4 = path.join(exportsDir, 'orig.mp4');
    const legacyMp4 = path.join(exportsDir, 'legacy.mp4');
    fs.writeFileSync(origMp4, 'orig-mp4');
    fs.writeFileSync(legacyMp4, 'legacy-mp4');
    fs.writeFileSync(path.join(origDir, 'vc-1.json'), JSON.stringify({ clipId: 'vc-1', video: { fileName: 'orig.mp4', title: 'Orig 1' } }));
    const rViral = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'viral', docId: 'doc-1', pieceId: 'vc-1' });
    assert.equal(rViral.ok, true);
    if (rViral.ok) assert.equal(rViral.target.file, fs.realpathSync(origMp4));

    // Unmounted original must NOT fall back to legacy saved/
    fs.writeFileSync(path.join(origDir, 'vc-unmounted.json'), JSON.stringify({ clipId: 'vc-unmounted', recipe: {} }));
    fs.writeFileSync(
      path.join(savedDir, 'doc-1.json'),
      JSON.stringify({ docId: 'doc-1', clips: [{ id: 'vc-unmounted', renderedReelUrl: '/viral-clips-media/exports/legacy.mp4' }] })
    );
    const rUnmounted = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'viral', docId: 'doc-1', pieceId: 'vc-unmounted' });
    assert.equal(rUnmounted.ok, false);
    if (!rUnmounted.ok) assert.equal(rUnmounted.status, 409);

    // 3. Trailer
    const trDir = path.join(viralDir, 'trailers', 'doc-1_2');
    fs.mkdirSync(trDir, { recursive: true });
    const trMp4 = path.join(trDir, 'trailer_2.mp4');
    fs.writeFileSync(trMp4, 'tr-mp4');
    fs.writeFileSync(path.join(trDir, 'trailer.json'), JSON.stringify({ fileName: 'trailer_2.mp4', mountedTitle: 'Trailer 2' }));
    const rTr = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'trailer', pieceId: 'doc-1_2' });
    assert.equal(rTr.ok, true);
    if (rTr.ok) {
      assert.equal(rTr.target.docId, 'doc-1');
      assert.equal(rTr.target.file, fs.realpathSync(trMp4));
    }

    // 4. Did You Know
    const dykDir = path.join(viralDir, 'dyk', 'doc-1');
    fs.mkdirSync(dykDir, { recursive: true });
    const dykMp4 = path.join(dykDir, 'dyk-01.mp4');
    fs.writeFileSync(dykMp4, 'dyk-mp4');
    const rDyk = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'dyk', docId: 'doc-1', pieceId: 'dyk-01' });
    assert.equal(rDyk.ok, true);
    if (rDyk.ok) assert.equal(rDyk.target.file, fs.realpathSync(dykMp4));

    // 5. Format Explorer (selects highest v<N>.mp4 and rejects symlink escape)
    const feOut = path.join(storeDir, 'format-explorer', 'runs', 'FE-001', 'output');
    fs.mkdirSync(feOut, { recursive: true });
    fs.writeFileSync(path.join(feOut, 'v1.mp4'), 'v1');
    fs.writeFileSync(path.join(feOut, 'v2.mp4'), 'v2');
    const rFe = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'format_explorer', runId: 'FE-001' });
    const rFeExplicit = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'format_explorer', runId: 'FE-001', fileName: 'v2.mp4' });
    assert.equal(rFe.ok, true);
    assert.equal(rFeExplicit.ok, true);
    if (rFe.ok && rFeExplicit.ok) {
      assert.equal(path.basename(rFe.target.file), 'v2.mp4');
      assert.equal(rFe.target.pieceId, 'v2');
      assert.equal(rFe.target.resultFile, rFeExplicit.target.resultFile);
    }

    const secretMp4 = path.join(outsideDir, 'secret.mp4');
    fs.writeFileSync(secretMp4, 'secret');
    fs.symlinkSync(secretMp4, path.join(feOut, 'v99.mp4'));
    const rSym = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'format_explorer', runId: 'FE-001', fileName: 'v99.mp4' });
    assert.equal(rSym.ok, false);

    // Path traversal rejected
    assert.equal(resolveViewerReviewTarget({ storeDir, viralDir, kind: 'format_explorer', runId: '../escape' }).ok, false);
    assert.equal(resolveViewerReviewTarget({ storeDir, viralDir, kind: 'viral', docId: '../escape', pieceId: 'vc-1' }).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Queue enforces strict >= 5s spacing, fresh-chat flags, SHA verification, and saves cola-videos summary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-viewer-queue-'));
  try {
    const storeDir = path.join(root, 'store');
    const vidA = path.join(root, 'a.mp4');
    const vidB = path.join(root, 'b.mp4');
    fs.writeFileSync(vidA, 'video-a-bytes');
    fs.writeFileSync(vidB, 'video-b-bytes');

    let fakeNow = 1_798_600_000_000;
    const dispatchedAt: number[] = [];
    const orders: any[] = [];
    const sleepCalls: number[] = [];

    const engine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      now: () => fakeNow,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        fakeNow += ms;
      },
      probeDuration: async () => 65,
      busyReason: () => '',
      minSpacingMs: VIEWER_REVIEW_MIN_SPACING_MS,
      enqueueOrder: (cmd) => {
        dispatchedAt.push(fakeNow);
        orders.push(cmd);
        // Simulate Gemini answering asynchronously
        setImmediate(() => {
          engine.handleRemoteResult({
            remoteCommandId: cmd.commandId,
            text: [
              'Buen video, directo al punto.',
              'TEMA: Historia breve de prueba.',
              'ABURRIMIENTO: Ninguno',
              'COMPLETO: Sí — mantiene intriga',
              'CONFUSO: Todo claro',
              'FALTO: Nada',
              'COMPARTIR: Sí — curioso',
              'NOTA_ESPECTADOR: 9/10',
            ].join('\n'),
          });
        });
      },
      dropOrder: () => {},
      log: () => {},
    });

    const resAFile = path.join(storeDir, 'results', 'a.json');
    const resBFile = path.join(storeDir, 'results', 'b.json');
    assert.equal(engine.add({ kind: 'viral', docId: 'doc-1', pieceId: 'a', scope: 'doc-1', title: 'A', file: vidA, resultFile: resAFile }).ok, true);
    assert.equal(engine.add({ kind: 'viral', docId: 'doc-1', pieceId: 'b', scope: 'doc-1', title: 'B', file: vidB, resultFile: resBFile }).ok, true);

    // Wait until both finish
    for (let i = 0; i < 60; i += 1) {
      if (readViewerReviewResult(resAFile) && readViewerReviewResult(resBFile)) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(orders.length, 2);
    assert.ok(dispatchedAt[1] - dispatchedAt[0] >= VIEWER_REVIEW_MIN_SPACING_MS, `expected >= 5000ms spacing, got ${dispatchedAt[1] - dispatchedAt[0]}`);
    for (const cmd of orders) {
      assert.equal(cmd.standaloneNewChat, true);
      assert.equal(cmd.focusTab, false);
      assert.equal(cmd.noNotebook, true);
      assert.equal(cmd.parallelNewTab, true);
      assert.equal(cmd.preferredModel, 'HELIUM');
      assert.equal(cmd.thinkingLevel, 'HIGH');
      assert.equal(cmd.stageNumber, 975);
      assert.equal(cmd.taskType, 'VIEWER_REVIEW');
      assert.ok(Array.isArray(cmd.attachPaths) && cmd.attachPaths.length === 1);
    }

    const savedA = readViewerReviewResult(resAFile);
    assert.ok(savedA);
    assert.equal(savedA.status, 'done');
    assert.equal(savedA.score, 9);
    assert.equal(savedA.wouldWatchFull, true);
    assert.match(savedA.colaSummary, /Espectador 9\/10/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Routes enforce fail-closed 3-env auth and per-document / global switches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-viewer-routes-'));
  try {
    const storeDir = path.join(root, 'store');
    const viralDir = path.join(root, 'viral');
    const docRevRoot = path.join(storeDir, 'doc-review');
    fs.mkdirSync(docRevRoot, { recursive: true });
    const copyA = path.join(docRevRoot, 'doc-a.mp4');
    fs.writeFileSync(copyA, 'doc-a-video');
    fs.writeFileSync(path.join(docRevRoot, 'doc-a.copia.json'), JSON.stringify({ docId: 'doc-a', at: Date.now() - 5000, copyFile: copyA }));

    const secret = 'vr-secret-999';
    const isDirectLocal = (req: any) => {
      if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
      const ra = String(req.socket?.remoteAddress || '');
      return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    };
    const authorize = (req: any) => {
      if (isDirectLocal(req)) return isOwnPageOrLocalTool(req, true);
      const provided = String(req.headers['x-huellas-access'] || req.query?.hk || readCookieValue(req, 'huellas_hk') || '').trim();
      return tunnelKeyMatches(provided, secret);
    };
    const globalFilter = makeTunnelAccessFilter({ expectedToken: () => secret, isDirectLocal });

    const routes = new Map<string, any>();
    const app = {
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
    };
    const fakeReview: any = {
      add: () => ({ ok: true, position: 1, already: false }),
      where: () => ({ running: false, position: 0, step: '', waitingFor: '' }),
      cancel: () => true,
      list: () => ({ active: null, queue: [] }),
    };
    registerViewerReviewRoutes(app, { storeDir, viralDir, review: fakeReview, authorize });

    const call = (key: string, req: any, useGlobal = false) => {
      let status = 200;
      let body: any = null;
      const res: any = {
        status(s: number) { status = s; return res; },
        json(b: any) { body = b; return res; },
        append() {},
      };
      const pathOnly = key.split(' ')[1];
      const fullReq = {
        path: pathOnly,
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:4200' },
        query: {},
        body: {},
        ...req,
      };
      let nexted = !useGlobal;
      if (useGlobal) globalFilter(fullReq, res, () => { nexted = true; });
      if (nexted) routes.get(key)(fullReq, res);
      return { status, body };
    };

    // Fail-closed 3-env auth across routes
    for (const useGlobal of [true, false]) {
      assert.equal(call('GET /api/viewer-review/config', { socket: { remoteAddress: '203.0.113.10' }, headers: {} }, useGlobal).status, 401);
      assert.equal(call('POST /api/viewer-review/run', { socket: { remoteAddress: '203.0.113.10' }, headers: { 'x-huellas-access': 'bad' }, body: { kind: 'documental', docId: 'doc-a' } }, useGlobal).status, 401);
      assert.equal(call('POST /api/viewer-review/config', { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:4200', origin: 'https://evil.example' }, body: { enabled: false } }, useGlobal).status, 401);
    }

    // Default enabled, and HTTP response never leaks absolute server resultFile path
    assert.equal(call('GET /api/viewer-review/config', { query: { docId: 'doc-a' } }).body.enabledForDoc, true);
    const runOk = call('POST /api/viewer-review/run', { body: { kind: 'documental', docId: 'doc-a' } });
    assert.equal(runOk.status, 200);
    assert.equal(runOk.body.target.resultFile, undefined);

    // Missing docId when toggling docEnabled -> 400
    assert.equal(call('POST /api/viewer-review/config', { body: { docId: '', docEnabled: false } }).status, 400);

    // Disable only doc-a -> blocks doc-a with 409 disabled:true, leaves doc-b enabled
    const offRes = call('POST /api/viewer-review/config', {
      socket: { remoteAddress: '203.0.113.10' },
      headers: { 'x-huellas-access': secret },
      body: { docId: 'doc-a', docEnabled: false },
    });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.enabledForDoc, false);

    const blocked = call('POST /api/viewer-review/run', { body: { kind: 'documental', docId: 'doc-a' } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.disabled, true);
    assert.equal(isViewerReviewEnabledFor(readViewerReviewConfig(storeDir), 'doc-b'), true);

    // Global switch off blocks everything
    assert.equal(writeViewerReviewConfig(storeDir, { enabled: false }).ok, true);
    assert.equal(isViewerReviewEnabledFor(readViewerReviewConfig(storeDir), 'doc-b'), false);
    assert.equal(call('POST /api/viewer-review/run', { body: { kind: 'documental', docId: 'doc-a' } }).status, 409);

    // Status clears colaSummary when video SHA no longer matches (prevents copying stale review)
    const staleResFile = path.join(storeDir, 'viewer-review', 'results', 'documental', 'doc-a', 'doc-a.json');
    fs.mkdirSync(path.dirname(staleResFile), { recursive: true });
    fs.writeFileSync(
      staleResFile,
      JSON.stringify({
        kind: 'documental',
        docId: 'doc-a',
        pieceId: 'doc-a',
        file: 'copy.mp4',
        fileSha256: 'deadbeef-old-sha',
        via: 'Gemini web (espectador)',
        status: 'done',
        complete: true,
        score: 9,
        colaSummary: 'Espectador 9/10',
      })
    );
    const staleStatus = call('GET /api/viewer-review/status', { query: { kind: 'documental', docId: 'doc-a' } });
    assert.equal(staleStatus.status, 200);
    assert.equal(staleStatus.body.matchesCurrentVideo, false);
    assert.equal(staleStatus.body.colaSummary, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Skeptic fixes: strict ownership, stale light copy rejection, incomplete answers, mid-flight swap, preserve valid review & switch re-check', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-viewer-skeptic-'));
  try {
    const storeDir = path.join(root, 'store');
    const viralDir = path.join(root, 'viral');
    const exportsDir = path.join(viralDir, 'exports');
    const docFolder = path.join(root, 'doc-folder');
    for (const d of [storeDir, viralDir, exportsDir, docFolder]) fs.mkdirSync(d, { recursive: true });

    // #1: DYK must NOT accept arbitrary fileName from shared exports/ of another doc
    fs.writeFileSync(path.join(exportsDir, 'docB_secret.mp4'), 'doc-b');
    const dykLeak = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'dyk', docId: 'doc-a', pieceId: 'dyk-1', fileName: 'docB_secret.mp4' });
    assert.equal(dykLeak.ok, false);

    // #1: Documental must NOT accept arbitrary MP4 from docFolder without registered copia_ligera.json
    fs.writeFileSync(path.join(docFolder, 'random.mp4'), 'random');
    const docLeak = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'documental', docId: 'doc-a', fileName: 'random.mp4', docFolderOf: () => docFolder });
    assert.equal(docLeak.ok, false);
    if (!docLeak.ok) assert.equal(docLeak.status, 409);

    // #2: Trailer owned by doc-B must reject request claiming docId: doc-A
    const trB = path.join(viralDir, 'trailers', 'doc-B_2');
    fs.mkdirSync(trB, { recursive: true });
    fs.writeFileSync(path.join(trB, 'tr.mp4'), 'tr-b');
    fs.writeFileSync(path.join(trB, 'trailer.json'), JSON.stringify({ docId: 'doc-B', fileName: 'tr.mp4' }));
    const trMismatch = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'trailer', docId: 'doc-A', pieceId: 'doc-B_2' });
    assert.equal(trMismatch.ok, false);
    if (!trMismatch.ok) assert.equal(trMismatch.status, 400);

    // #3: Documental <docId>.copia.json with mismatched copySha256 is rejected with 409
    const revRoot = path.join(storeDir, 'doc-review');
    fs.mkdirSync(revRoot, { recursive: true });
    const copyA = path.join(revRoot, 'doc-a.mp4');
    fs.writeFileSync(copyA, 'newer-copy-bytes');
    fs.writeFileSync(path.join(revRoot, 'doc-a.copia.json'), JSON.stringify({ docId: 'doc-a', at: Date.now() - 5000, copyFile: copyA, copySha256: 'stale-sha-123' }));
    const staleCopy = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'documental', docId: 'doc-a' });
    assert.equal(staleCopy.ok, false);
    if (!staleCopy.ok) assert.equal(staleCopy.status, 409);

    // Skeptic r2 #2: documental copy rejected if newer MP4 exists in 06_Video_Final/ or sourceSha256 mismatches
    const oldAt = Date.now() - 60_000;
    const finalDir = path.join(docFolder, '06_Video_Final');
    fs.mkdirSync(finalDir, { recursive: true });
    const finalMp4 = path.join(finalDir, 'export_v2.mp4');
    fs.writeFileSync(finalMp4, 'v2-export');
    fs.writeFileSync(path.join(revRoot, 'doc-a.copia.json'), JSON.stringify({ docId: 'doc-a', at: oldAt, copyFile: copyA }));
    const staleByNewerExport = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'documental', docId: 'doc-a', docFolderOf: () => docFolder });
    assert.equal(staleByNewerExport.ok, false);
    if (!staleByNewerExport.ok) assert.equal(staleByNewerExport.status, 409);

    fs.writeFileSync(path.join(revRoot, 'doc-a.copia.json'), JSON.stringify({ docId: 'doc-a', at: Date.now() + 5000, copyFile: copyA, sourceFile: finalMp4, sourceSha256: 'old-source-sha' }));
    const staleBySourceSha = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'documental', docId: 'doc-a', docFolderOf: () => docFolder });
    assert.equal(staleBySourceSha.ok, false);
    if (!staleBySourceSha.ok) assert.equal(staleBySourceSha.status, 409);

    // Skeptic r2 #6: DYK metadata pointing to missing v2.mp4 returns 409 even when stale dyk-1.mp4 exists
    const dykDocDir = path.join(viralDir, 'dyk', 'doc-a');
    fs.mkdirSync(dykDocDir, { recursive: true });
    fs.writeFileSync(path.join(dykDocDir, 'dyk-1.mp4'), 'stale-old-dyk');
    fs.writeFileSync(path.join(dykDocDir, 'dyk-1.json'), JSON.stringify({ docId: 'doc-a', pieceId: 'dyk-1', fileName: 'v2.mp4' }));
    const dykMissingV2 = resolveViewerReviewTarget({ storeDir, viralDir, kind: 'dyk', docId: 'doc-a', pieceId: 'dyk-1' });
    assert.equal(dykMissingV2.ok, false);
    if (!dykMissingV2.ok) assert.equal(dykMissingV2.status, 409);

    // #4, #5, #6 & #7: runtime engine guarantees
    const vid = path.join(root, 'clip.mp4');
    fs.writeFileSync(vid, 'v1-content');
    const resultFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-a', 'c1.json');

    let mode: 'good' | 'incomplete' | 'limit' | 'swap_midflight' | 'disable_before_send' = 'good';
    let sendCount = 0;
    const engine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      minSpacingMs: 0,
      pollMs: 10,
      busyReason: () => '',
      probeDuration: async () => 60,
      enqueueOrder: (cmd) => {
        sendCount += 1;
        setImmediate(() => {
          if (mode === 'good') {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              text: [
                'TEMA: Historia inicial.',
                'ABURRIMIENTO: Ninguno',
                'COMPLETO: Sí — claro',
                'CONFUSO: Todo claro',
                'FALTO: Nada',
                'COMPARTIR: Sí — bueno',
                'NOTA_ESPECTADOR: 8/10',
              ].join('\n'),
            });
          } else if (mode === 'incomplete') {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              text: 'Me pareció interesante y bien editado, con buen ritmo en general y buenas imágenes.',
            });
          } else if (mode === 'limit') {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              rateLimited: true,
              text: 'Demasiadas solicitudes',
            });
          } else if (mode === 'swap_midflight') {
            fs.writeFileSync(vid, 'v2-replaced-midflight');
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              text: [
                'TEMA: Video viejo.',
                'ABURRIMIENTO: Ninguno',
                'COMPLETO: Sí — bueno',
                'CONFUSO: Todo claro',
                'FALTO: Nada',
                'COMPARTIR: Sí — bueno',
                'NOTA_ESPECTADOR: 9/10',
              ].join('\n'),
            });
          }
        });
      },
      dropOrder: () => {},
      log: () => {},
    });

    const waitIdle = async () => {
      for (let i = 0; i < 60; i += 1) {
        if (!engine.list().active && engine.list().queue.length === 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // Seed valid `done` review first
    engine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'c1', scope: 'doc-a', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const first = readViewerReviewResult(resultFile);
    assert.ok(first && first.status === 'done' && first.complete && first.score === 8);

    // #5: Incomplete answer (missing 7 fields) must NOT be saved as `done` and MUST preserve `first`
    mode = 'incomplete';
    engine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'c1', scope: 'doc-a', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const afterInc = readViewerReviewResult(resultFile);
    assert.ok(afterInc && afterInc.status === 'done' && afterInc.score === 8);
    assert.match(afterInc.lastAttempt?.error || '', /7 preguntas completas/);

    // #6: Rate-limit failure preserves entire valid review intact and records `lastAttempt`
    mode = 'limit';
    engine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'c1', scope: 'doc-a', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const afterLim = readViewerReviewResult(resultFile);
    assert.ok(afterLim && afterLim.status === 'done' && afterLim.score === 8 && afterLim.about === 'Historia inicial.');
    assert.equal(afterLim.lastAttempt?.status, 'limit');

    // #4: Mid-flight video swap refuses to save `done` for the replaced file
    mode = 'swap_midflight';
    engine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'c1', scope: 'doc-a', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const afterSwap = readViewerReviewResult(resultFile);
    assert.ok(afterSwap && afterSwap.status === 'done' && afterSwap.score === 8);
    assert.match(afterSwap.lastAttempt?.error || '', /cambió mientras Gemini respondía/);

    // #7: Turning doc switch OFF before dispatch blocks sending completely
    const prevSends = sendCount;
    writeViewerReviewConfig(storeDir, { docId: 'doc-a', docEnabled: false });
    mode = 'disable_before_send';
    engine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'c1', scope: 'doc-a', title: 'C1', file: vid, resultFile });
    await waitIdle();
    assert.equal(sendCount, prevSends, 'must NOT dispatch when per-doc switch was turned off');
    const afterOff = readViewerReviewResult(resultFile);
    assert.match(afterOff?.lastAttempt?.error || '', /desactivada/);

    // Skeptic r2 #1: purgeDisabled drops already-enqueued pending command and isCommandAllowed returns false
    writeViewerReviewConfig(storeDir, { docId: 'doc-a', docEnabled: true });
    const droppedIds: string[] = [];
    let pendingCmd: any = null;
    const purgeEngine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      minSpacingMs: 0,
      pollMs: 10,
      busyReason: () => '',
      probeDuration: async () => 60,
      enqueueOrder: (cmd) => { pendingCmd = cmd; },
      dropOrder: (id) => { droppedIds.push(id); },
      log: () => {},
    });
    const purgeResFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-a', 'p1.json');
    purgeEngine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'p1', scope: 'doc-a', title: 'P1', file: vid, resultFile: purgeResFile });
    for (let i = 0; i < 40 && !pendingCmd; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(pendingCmd);
    assert.equal(purgeEngine.isCommandAllowed(pendingCmd), true);
    writeViewerReviewConfig(storeDir, { docId: 'doc-a', docEnabled: false });
    assert.equal(purgeEngine.isCommandAllowed(pendingCmd), false);
    assert.equal(purgeEngine.purgeDisabled('doc-a'), 1);
    assert.deepEqual(droppedIds, [pendingCmd.commandId]);
    await new Promise((r) => setTimeout(r, 30));

    // Skeptic r2 #3: multi-chunk run aborts chunk 2 BEFORE enqueueOrder when source file changes mid-run
    writeViewerReviewConfig(storeDir, { docId: 'doc-a', docEnabled: true });
    const multiVid = path.join(root, 'multi.mp4');
    fs.writeFileSync(multiVid, 'multi-v1');
    let multiSends = 0;
    const multiEngine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      minSpacingMs: 0,
      pollMs: 10,
      busyReason: () => '',
      probeDuration: async () => 600,
      splitChunks: async (src, wd) => {
        const c1 = path.join(wd, 'mc1.mp4');
        const c2 = path.join(wd, 'mc2.mp4');
        fs.copyFileSync(src, c1);
        fs.copyFileSync(src, c2);
        return [{ file: c1, startSec: 0, endSec: 300 }, { file: c2, startSec: 300, endSec: 600 }];
      },
      enqueueOrder: (cmd) => {
        multiSends += 1;
        setImmediate(() => {
          fs.writeFileSync(multiVid, 'multi-v2-swapped');
          multiEngine.handleRemoteResult({
            remoteCommandId: cmd.commandId,
            text: ['TEMA: Tramo 1.', 'ABURRIMIENTO: Ninguno', 'COMPLETO: Sí', 'CONFUSO: Todo claro', 'FALTO: Nada', 'COMPARTIR: Sí', 'NOTA_ESPECTADOR: 8/10'].join('\n'),
          });
        });
      },
      dropOrder: () => {},
      log: () => {},
    });
    const multiResFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-a', 'm1.json');
    multiEngine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'm1', scope: 'doc-a', title: 'M1', file: multiVid, resultFile: multiResFile });
    for (let i = 0; i < 60; i += 1) {
      if (!multiEngine.list().active && multiEngine.list().queue.length === 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(multiSends, 1, 'chunk 2 must NOT be dispatched after source file changed');
    assert.match(readViewerReviewResult(multiResFile)?.error || '', /cambió antes de enviar/);

    // Skeptic r2 #4: oversized short (>70 MB) always generates light copy from snapshot, ignoring stale lightFile
    const bigVid = path.join(root, 'big.mp4');
    const staleLight = path.join(root, 'big_ligero.mp4');
    fs.writeFileSync(staleLight, 'stale-wrong-video');
    fs.writeFileSync(bigVid, '');
    fs.truncateSync(bigVid, 71 * 1024 * 1024);
    let lightMade = false;
    let attachedPath = '';
    const bigEngine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      minSpacingMs: 0,
      pollMs: 10,
      busyReason: () => '',
      probeDuration: async () => 65,
      makeLightCopy: async (_src, out) => {
        lightMade = true;
        fs.writeFileSync(out, 'fresh-light-copy');
        return true;
      },
      enqueueOrder: (cmd) => {
        attachedPath = cmd.attachPaths[0];
        setImmediate(() => {
          bigEngine.handleRemoteResult({
            remoteCommandId: cmd.commandId,
            text: ['TEMA: Big.', 'ABURRIMIENTO: Ninguno', 'COMPLETO: Sí', 'CONFUSO: Todo claro', 'FALTO: Nada', 'COMPARTIR: Sí', 'NOTA_ESPECTADOR: 8/10'].join('\n'),
          });
        });
      },
      dropOrder: () => {},
      log: () => {},
    });
    const bigResFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-a', 'big1.json');
    bigEngine.add({ kind: 'viral', docId: 'doc-a', pieceId: 'big1', scope: 'doc-a', title: 'Big', file: bigVid, lightFile: staleLight, resultFile: bigResFile });
    for (let i = 0; i < 80; i += 1) {
      if (!bigEngine.list().active && bigEngine.list().queue.length === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(lightMade, true, 'must always regenerate light copy from immutable snapshot');
    assert.notEqual(attachedPath, staleLight);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Segundo espectador (Raydel 06:09 PM): archives every round immutably, keeps prompt blind, compares old vs new & preserves on failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-segundo-espectador-'));
  try {
    const storeDir = path.join(root, 'store');
    const viralDir = path.join(root, 'viral');
    const docRevRoot = path.join(storeDir, 'doc-review');
    fs.mkdirSync(docRevRoot, { recursive: true });
    const vid = path.join(root, 'short.mp4');
    fs.writeFileSync(vid, 'version-1-before-fixes');
    const resultFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-s', 'c1.json');

    const sentPrompts: string[] = [];
    const sentFlags: Array<{ standaloneNewChat: boolean; noNotebook: boolean; parallelNewTab: boolean }> = [];
    let roundMode: 'r1' | 'r2' | 'fail3' = 'r1';

    const engine = createViewerReview({
      storeDir,
      workDir: path.join(storeDir, 'work'),
      ffmpegPath: () => 'ffmpeg',
      minSpacingMs: 0,
      pollMs: 10,
      busyReason: () => '',
      probeDuration: async () => 62,
      enqueueOrder: (cmd) => {
        sentPrompts.push(cmd.prompt);
        sentFlags.push({
          standaloneNewChat: cmd.standaloneNewChat,
          noNotebook: cmd.noNotebook,
          parallelNewTab: cmd.parallelNewTab,
        });
        setImmediate(() => {
          if (roundMode === 'r1') {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              text: [
                'TEMA: Historia inicial en el puente.',
                'ABURRIMIENTO: 0:25 — pausa larga',
                'COMPLETO: No — pierde ritmo',
                'CONFUSO: Falta contexto del año',
                'FALTO: Mostrar el final del puente',
                'COMPARTIR: No — cierre flojo',
                'NOTA_ESPECTADOR: 6/10',
              ].join('\n'),
            });
          } else if (roundMode === 'r2') {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              text: [
                'TEMA: Historia ágil en el puente.',
                'ABURRIMIENTO: Ninguno',
                'COMPLETO: Sí — mantiene tensión',
                'CONFUSO: Todo claro',
                'FALTO: Nada',
                'COMPARTIR: Sí — sorprendente',
                'NOTA_ESPECTADOR: 8.5/10',
              ].join('\n'),
            });
          } else {
            engine.handleRemoteResult({
              remoteCommandId: cmd.commandId,
              rateLimited: true,
              text: 'Demasiadas solicitudes',
            });
          }
        });
      },
      dropOrder: () => {},
      log: () => {},
    });

    const waitIdle = async () => {
      for (let i = 0; i < 60; i += 1) {
        if (!engine.list().active && engine.list().queue.length === 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // Round 1 on version 1
    engine.add({ kind: 'viral', docId: 'doc-s', pieceId: 'c1', scope: 'doc-s', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const r1 = readViewerReviewResult(resultFile);
    assert.ok(r1 && r1.status === 'done' && r1.round === 1 && r1.score === 6);
    assert.equal(r1.previousReview, null);
    assert.equal(readViewerReviewVersions(resultFile).length, 1);

    // Replace video with version 2 (after Raydel approved fixes)
    fs.writeFileSync(vid, 'version-2-after-approved-fixes');

    // Round 2 on version 2: MUST be a fresh blind chat with exact same prompt (no leak of Round 1 or fixes!)
    roundMode = 'r2';
    engine.add({ kind: 'viral', docId: 'doc-s', pieceId: 'c1', scope: 'doc-s', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const r2 = readViewerReviewResult(resultFile);
    assert.ok(r2 && r2.status === 'done' && r2.round === 2 && r2.score === 8.5);
    assert.ok(r2.previousReview);
    assert.equal(r2.previousReview.round, 1);
    assert.equal(r2.previousReview.score, 6);
    assert.notEqual(r2.previousReview.fileSha256, r2.fileSha256);
    assert.match(r2.colaSummary, /Espectador #2 8\.5\/10 \(antes 6\/10, \+2\.5\)/);

    // Fresh chat flags + byte-identical blind prompt
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentPrompts[1], sentPrompts[0], 'second viewer prompt must NOT leak first opinion or fixes');
    for (const fl of sentFlags) {
      assert.deepEqual(fl, { standaloneNewChat: true, noNotebook: true, parallelNewTab: true });
    }

    // Both rounds archived immutably WITH full literal `answer` preserved!
    const versions = readViewerReviewVersions(resultFile);
    assert.equal(versions.length, 2);
    assert.equal(versions[0].round, 2);
    assert.equal(versions[1].round, 1);
    assert.match(versions[0].answer || '', /Historia ágil en el puente/);
    assert.match(versions[1].answer || '', /Historia inicial en el puente/);

    // Comparison helper
    const cmp = compareViewerReviews(r2.previousReview, r2);
    assert.equal(cmp.scoreDelta, 2.5);
    assert.equal(cmp.sameVideo, false);
    assert.equal(cmp.watchFullChanged, 'improved');
    assert.equal(cmp.shareChanged, 'improved');
    assert.equal(cmp.boredChanged, true);

    // Route exposes `versions` and `comparison`
    const routes = new Map<string, any>();
    registerViewerReviewRoutes(
      { get: (p: string, fn: any) => routes.set(`GET ${p}`, fn), post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) },
      { storeDir, viralDir, review: engine, authorize: () => true }
    );
    let statusBody: any = null;
    routes.get('GET /api/viewer-review/status')(
      { query: { kind: 'viral', docId: 'doc-s', pieceId: 'c1' } },
      { status() { return this; }, json(b: any) { statusBody = b; return this; } }
    );
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.versions.length, 2);
    assert.equal(statusBody.comparison.scoreDelta, 2.5);

    // Round 3 rate-limit failure preserves Round 2 + previousReview (Round 1) + both archived versions
    roundMode = 'fail3';
    engine.add({ kind: 'viral', docId: 'doc-s', pieceId: 'c1', scope: 'doc-s', title: 'C1', file: vid, resultFile });
    await waitIdle();
    const afterFail = readViewerReviewResult(resultFile);
    assert.ok(afterFail && afterFail.status === 'done' && afterFail.round === 2 && afterFail.score === 8.5);
    assert.equal(afterFail.previousReview?.round, 1);
    assert.equal(afterFail.lastAttempt?.status, 'limit');
    assert.equal(readViewerReviewVersions(resultFile).length, 2);

    // Symlinks inside `.versions/` are ignored safely
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ round: 99, at: Date.now() }));
    fs.symlinkSync(outside, path.join(viewerReviewVersionsDir(resultFile), 'round_99_aaaaaaaaaaaa.json'));
    assert.equal(readViewerReviewVersions(resultFile).length, 2);

    // Legacy migration: pre-versioning `done` review (no `round`, empty `.versions/`) is archived as Round 1 when Round 2 lands
    const legacyFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-s', 'legacy1.json');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        kind: 'viral',
        docId: 'doc-s',
        pieceId: 'legacy1',
        title: 'Legacy',
        file: 'short.mp4',
        fileSha256: 'aaaaaaaaaaaaaaaaaaaa',
        sent: 'original',
        chunksCount: 1,
        via: 'Gemini web (espectador)',
        model: 'Helium (High)',
        at: 1000,
        atText: '12/29/2026 5:00 PM',
        tookMs: 500,
        status: 'done',
        error: '',
        about: 'Tema viejo',
        boredAt: '0:12',
        boredTimestamps: ['0:12'],
        wouldWatchFull: false,
        watchFullReason: 'lento',
        unclear: 'Todo claro',
        wantedMore: 'más ritmo',
        wouldShare: false,
        shareReason: 'no',
        score: 5,
        complete: true,
        answer: 'legacy',
        colaSummary: 'Espectador 5/10',
      })
    );
    roundMode = 'r2';
    engine.add({ kind: 'viral', docId: 'doc-s', pieceId: 'legacy1', scope: 'doc-s', title: 'Legacy', file: vid, resultFile: legacyFile });
    await waitIdle();
    const legVersions = readViewerReviewVersions(legacyFile);
    assert.equal(legVersions.length, 2, 'legacy Round 1 must be migrated into .versions/ before Round 2');
    assert.equal(legVersions[0].round, 2);
    assert.equal(legVersions[1].round, 1);
    assert.equal(legVersions[1].score, 5);
    assert.equal(legVersions[1].answer, 'legacy');

    // Skeptic #2: symlinked doc folder inside `viewer-review/results/viral/` MUST reject writes (no escape!)
    const symEscapeTarget = path.join(root, 'escape-dir');
    fs.mkdirSync(symEscapeTarget, { recursive: true });
    const viralResultsRoot = path.join(storeDir, 'viewer-review', 'results', 'viral');
    fs.mkdirSync(viralResultsRoot, { recursive: true });
    const symDocDir = path.join(viralResultsRoot, 'doc-sym');
    fs.symlinkSync(symEscapeTarget, symDocDir);
    assert.throws(
      () =>
        writeViewerReviewResult(path.join(symDocDir, 'c1.json'), {
          ...afterFail,
          docId: 'doc-sym',
          answer: 'should never escape',
        }),
      /insegura|enlace simbólico|fuera/i
    );
    assert.equal(fs.existsSync(path.join(symEscapeTarget, 'c1.json')), false);

    // Skeptic #3: if `<piece>.versions` exists as a regular file, archiving throws and main file stays untouched!
    const blockedFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-s', 'blocked.json');
    const origBlocked = writeViewerReviewResult(blockedFile, { ...afterFail, pieceId: 'blocked', round: undefined, previousReview: null, answer: 'original-intact' });
    // Replace `.versions` dir with a regular file to force archive failure
    fs.rmSync(viewerReviewVersionsDir(blockedFile), { recursive: true, force: true });
    fs.writeFileSync(viewerReviewVersionsDir(blockedFile), 'not-a-directory');
    assert.throws(
      () =>
        writeViewerReviewResult(blockedFile, { ...afterFail, pieceId: 'blocked', score: 9.5, answer: 'new-should-not-write' }),
      /directorio regular seguro/i
    );
    assert.equal(readViewerReviewResult(blockedFile)?.answer, origBlocked.answer);

    // Skeptic #4: if Round 2 is archived in `.versions/` while main file stayed at Round 1, Round 3 compares against Round 2!
    const driftFile = path.join(storeDir, 'viewer-review', 'results', 'viral', 'doc-s', 'drift.json');
    const d1 = writeViewerReviewResult(driftFile, { ...afterFail, pieceId: 'drift', score: 5, at: 1000, fileSha256: '111111111111', answer: 'r1' });
    // Simulate archived Round 2 written while main file stayed on Round 1
    const d2Snap = { ...d1, round: 2, score: 7, at: 2000, fileSha256: '222222222222', answer: 'r2' };
    fs.writeFileSync(path.join(viewerReviewVersionsDir(driftFile), 'round_2_222222222222.json'), JSON.stringify(d2Snap));
    const d3 = writeViewerReviewResult(driftFile, { ...afterFail, pieceId: 'drift', score: 9, at: 3000, fileSha256: '333333333333', answer: 'r3' });
    assert.equal(d3.round, 3);
    assert.equal(d3.previousReview?.round, 2, 'must compare against latest valid archived Round 2, not stale main Round 1');
    assert.equal(d3.previousReview?.score, 7);
    assert.equal(d3.previousReview?.answer, 'r2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
