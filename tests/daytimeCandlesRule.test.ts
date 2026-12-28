import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { buildPreAnimateImagePrompt, parsePreAnimateImageReview } from '../server/clipReviewTools';
import {
  GEMINI_PROD_REVIEW_STAGE,
  buildNonBlockingPreAnimateResult,
  imageReviewPrompt,
  registerGeminiProductionRoutes,
  reviewPromptFor,
} from '../server/geminiProduction';
import { fileReviewPrompt } from '../server/reviewFile';

const readRepoFile = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

test('shotCatalogue DOCUMENT defaults to natural window daylight instead of forcing candlelight', () => {
  const src = readRepoFile('src/utils/shotCatalogue.ts');
  const match = src.match(/DOCUMENT:\s*\n?\s*('[\s\S]*?'),/);
  assert.ok(match, 'DOCUMENT entry must exist in shotCatalogue.ts');
  const desc = match[1];
  assert.ok(!/on a desk by candlelight/i.test(desc), 'must not unconditionally force "by candlelight"');
  assert.match(desc, /natural window daylight/i);
  assert.match(desc, /no lit candles/i);
  assert.match(desc, /nighttime or a windowless interior/i);
});

test('PromptGenerator.jsx clarifies period interiors are not dark by default', () => {
  const src = readRepoFile('src/components/PromptGenerator.jsx');
  assert.match(src, /Un interior de época NO es oscuro por defecto/i);
  assert.match(src, /Intimidad y Oscuridad \(NO usar por defecto en interiores de época\)/i);
  assert.match(src, /windowless interior, zero windows, zero daylight/i);
  assert.match(src, /de día, ambient daylight \/ luz natural de ventana sin velas, faroles, lámparas ni antorchas de luz de ambiente encendidos/i);
  assert.match(src, /de día, luz natural de ventana con velas\/faroles\/lámparas\/antorchas de luz de ambiente apagados o ninguno/i);
  assert.match(src, /fire that belongs to the action/i);
  assert.match(src, /habitación oscura iluminada solo por las llamas declaradas/i);
  assert.doesNotMatch(src, /Intimidad y Oscuridad: Torchlight, candlelight, oil lamp, gaslight\. Esenciales para interiores de época\./);
});

test('cloudSync.ts enforces explicit DAY / NIGHT / WINDOWLESS rules across thumbnail, Stage 6 location refs, and Stage 8', () => {
  const src = readRepoFile('src/utils/cloudSync.ts');
  assert.match(src, /daytime interiors are NOT dark by default/i);
  assert.match(src, /ONE explicit lighting state in English — DAY = natural window daylight/i);
  assert.match(src, /MANDATORY INTERIOR LIGHTING & TIME-OF-DAY RULE/);
  assert.match(src, /EVERY interior Image NN, Image NN_END, Clip NN, and location @Reference MUST declare ONE lighting state/);
  assert.match(src, /ZERO ambient lighting flames/i);
  assert.match(src, /fire that belongs to the action/i);
  assert.match(src, /dark room lit only by the declared flames/i);
  assert.doesNotMatch(src, /dark unlit room/i);
  assert.match(src, /unlit/);
  assert.match(src, /closed wooden shutters beyond any window, ZERO daylight in BOTH the image prompt \(Image NN \/ Image NN_END\) and the video prompt \(Clip NN\)/);
  assert.match(src, /windowless interior, zero windows, zero daylight/);
  assert.match(src, /vague standalone "dusk", "shadowed", or "candlelit"/i);
});

test('buildPreAnimateImagePrompt includes imagePrompt lighting cues alongside videoPrompt and asks bidirectional point 7', () => {
  const prompt = buildPreAnimateImagePrompt({
    imagePrompt: 'Interior of @Parish_Desk_1721 in DAY natural window daylight, unlit brass candlestick.',
    videoPrompt: 'Slow dolly push-in on @Governor_1721 writing with a quill.',
    narration: 'Durante la mañana redactó la carta.',
    hasPrevFrame: false,
  });
  assert.ok(prompt.includes('Slow dolly push-in on Governor_1721 writing with a quill.'));
  assert.ok(prompt.includes('Interior of Parish_Desk_1721 in DAY natural window daylight, unlit brass candlestick.'));
  assert.ok(!prompt.includes('@'), 'must strip @ from both prompts');
  assert.match(prompt, /7\) LUZ \(solo aviso, bidireccional\)/);
  assert.match(prompt, /vela, farol, lámpara de aceite o antorcha encendida/i);
  assert.match(prompt, /apagada o «unlit» = OK/i);
  assert.match(prompt, /fuego que pertenece a la acción como forja, hoguera, cañonazo, incendio o barco ardiendo = OK/i);
  assert.match(prompt, /luz de ambiente/i);
  assert.match(prompt, /calabozo, bodega de barco o sótano = OK/i);
  assert.match(prompt, /luz de día fuerte por ventana en una escena nocturna con vela encendida/i);
  assert.match(prompt, /LUZ_VELA:\s*OK\s*\|\s*FAIL/);

  const onlyImg = buildPreAnimateImagePrompt({
    imagePrompt: 'Fallback @Prop image in daylight',
    hasPrevFrame: false,
  });
  assert.ok(onlyImg.includes('Fallback Prop image in daylight'));
  assert.ok(!onlyImg.includes('Prompt de la imagen inicial (luz/hora esperada):'), 'must not duplicate imagePrompt when videoPrompt is empty');
});

test('parsePreAnimateImageReview parses LUZ_VELA OK / FAIL and omits key when absent', () => {
  assert.deepEqual(parsePreAnimateImageReview('LUZ_VELA: OK\nRESUMEN: Todo bien.\nVEREDICTO: ✅'), {
    verdict: 'ok',
    summary: 'Todo bien.',
    luzVela: 'ok',
  });
  assert.deepEqual(parsePreAnimateImageReview('**LUZ_VELA:** FAIL\nRESUMEN: Vela encendida de día.\nVEREDICTO: ⚠️'), {
    verdict: 'warn',
    summary: 'Vela encendida de día.',
    luzVela: 'fail',
  });
  const missing = parsePreAnimateImageReview('RESUMEN: Sin línea de luz.\nVEREDICTO: ✅');
  assert.deepEqual(missing, { verdict: 'ok', summary: 'Sin línea de luz.' });
  assert.ok(!('luzVela' in missing), 'must omit luzVela when absent for backward compatibility');

  const echoed = parsePreAnimateImageReview('LUZ_VELA: OK | FAIL\nRESUMEN: Eco literal.\nVEREDICTO: ✅');
  assert.equal(echoed.luzVela, undefined);
});

test('geminiProduction.ts and reviewFile.ts stay warn-only, preserve peekDoc count (4), and mirror bidirectional check', () => {
  const gpSrc = readRepoFile('server/geminiProduction.ts');
  const peekMatches = gpSrc.match(/\bpeekDoc\(/g) || [];
  assert.equal(peekMatches.length, 4, 'peekDoc( count in server/geminiProduction.ts must stay strictly 4');
  assert.match(gpSrc, /export function buildNonBlockingPreAnimateResult[\s\S]{0,400}mode:\s*'warn-only'[\s\S]{0,80}blocked:\s*false/);

  const imgP = imageReviewPrompt({
    what: 'el primer fotograma',
    imagePrompt: 'Desk by sunlit window.',
    videoPrompt: 'Hand writes a letter.',
    refNames: [],
  });
  assert.match(imgP, /\d+\) Coherencia de iluminación, hora del día y realismo histórico/);
  assert.match(imgP, /solo como aviso por ahora/i);
  assert.match(imgP, /apagada o «unlit» = OK/i);
  assert.match(imgP, /calabozo, bodega o sótano = OK/i);
  assert.match(imgP, /nada de luz de día entrando por una ventana en una escena nocturna a la luz de velas/i);
  const imgLines = imgP.trim().split('\n');
  assert.ok(imgLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(imgLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(imgLines.at(-1)!.startsWith('CAUSA:'));

  const revP = reviewPromptFor(
    { clipNumber: 1, videoPrompt: 'Desk by sunlit window.' },
    [0, 2, 4, 6, 8],
    { durationSec: 8, contactSheet: true }
  );
  assert.match(revP, /luz de día entrando por una ventana en escena nocturna de velas/i);
  assert.match(revP, /solo como aviso por ahora/i);
  assert.match(revP, /calabozo, bodega o sótano = OK/i);
  const revLines = revP.trim().split('\n');
  assert.ok(revLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(revLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(revLines.at(-1)!.startsWith('CAUSA:'));

  const fileP = fileReviewPrompt({
    request: 'Prompt de la escena: «Escritorio junto a la ventana.»',
    portal: false,
    seconds: 8,
    frameTimes: [0, 2, 4, 6, 8],
    contactSheet: true,
  });
  assert.match(fileP, /sin luz de día entrando por ventana en escena nocturna de velas/i);
  assert.match(fileP, /solo como aviso por ahora/i);
  assert.match(fileP, /calabozo, bodega o sótano = OK/i);
  const fileLines = fileP.trim().split('\n');
  assert.ok(fileLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(fileLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(fileLines.at(-1)!.startsWith('CAUSA:'));
  assert.match(imgP, /fuego que pertenece a la acción/i);
  assert.match(revP, /fuego que pertenece a la acción/i);
  assert.match(fileP, /fuego que pertenece a la acción/i);
});

test('LUZ_VELA: FAIL with VEREDICTO: ✅ surfaces warning in log, status, and UI without changing verdict or redoing', async () => {
  const built = buildNonBlockingPreAnimateResult(
    'LUZ_VELA: FAIL\nRESUMEN: Vela encendida con ventana de día.\nVEREDICTO: ✅',
    { hasPrevFrame: false, file: 'Inicial_1.jpg', hash: 'h1', imageHash: '100:1', ms: 1200 }
  );
  assert.equal(built.verdict, 'ok');
  assert.equal(built.luzVela, 'fail');
  assert.equal(built.mode, 'warn-only');
  assert.equal(built.blocked, false);

  const panelSrc = readRepoFile('src/components/GeminiProductionPanel.tsx');
  assert.match(panelSrc, /c\.preAnimateCheck\.luzVela === 'fail'/);
  assert.match(panelSrc, /Aviso de luz\/velas \(solo aviso, veredicto ✅\)/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luz-vela-warn-'));
  const saver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const { folderPath, subFolder, fileName, dataUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const savedPath = path.join(folderPath, subFolder, fileName);
        fs.mkdirSync(path.dirname(savedPath), { recursive: true });
        fs.writeFileSync(savedPath, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, savedPath, fileName }));
      } catch (e: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });
  await new Promise<void>((r) => saver.listen(0, '127.0.0.1', () => r()));
  const saverPort = (saver.address() as any).port;
  try {
    const dataDir = path.join(tmp, 'data');
    const folder = path.join(tmp, 'doc');
    const clipsDir = path.join(folder, '05_Clips_Video');
    fs.mkdirSync(clipsDir, { recursive: true });
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, 7)]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, 9)]);
    fs.writeFileSync(path.join(clipsDir, '01_Imagen_Inicial_Gemini_Test.jpg'), jpg);
    const doc = {
      id: 'doc-luz-vela',
      title: 'Luz Vela',
      clips: [
        {
          id: 'c1',
          clipNumber: 1,
          imagePrompt: 'Interior desk in natural daylight, with zero people present.',
          videoPrompt: 'Slow push across the desk, with zero people present.',
        },
      ],
      references: [],
    };
    let imageOrders = 0;
    let videoOrders = 0;
    const routes = new Map<string, any>();
    const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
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
        enqueueGeminiOrder: (cmd: any) => {
          if (cmd.preAnimate) {
            setTimeout(
              () =>
                api.handleRemoteResult({
                  stageNumber: GEMINI_PROD_REVIEW_STAGE,
                  remoteCommandId: cmd.commandId,
                  text: 'LUZ_VELA: FAIL\nRESUMEN: Vela encendida con ventana de día.\nVEREDICTO: ✅',
                }),
              5
            );
          } else if (cmd.prodKind === 'IMAGE') {
            imageOrders += 1;
          } else if (cmd.prodKind === 'VIDEO') {
            videoOrders += 1;
            setTimeout(() => {
              const res: any = { status: () => res, json: () => res };
              void routes.get('POST /api/gemini-prod/order-result')(
                { body: { commandId: cmd.commandId, ok: true, dataUrl: `data:video/mp4;base64,${mp4.toString('base64')}` } },
                res
              );
            }, 80);
          } else if (cmd.prodKind === 'REVIEW') {
            setTimeout(
              () =>
                api.handleRemoteResult({
                  stageNumber: GEMINI_PROD_REVIEW_STAGE,
                  remoteCommandId: cmd.commandId,
                  text: 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna',
                }),
              5
            );
          }
        },
      } as any
    );
    const call = async (key: string, body: any) => {
      let out: any;
      const res: any = { status: () => res, json: (j: any) => ((out = j), res) };
      await routes.get(key)({ body, query: body, headers: {} }, res);
      return out;
    };
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'GEMINI' });
    await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: true });
    for (let i = 0; i < 600 && api.anyRunning(); i++) await new Promise((r) => setTimeout(r, 10));
    const status = await call('GET /api/gemini-prod/status', { docId: doc.id });
    const c1 = status.clips[0];
    assert.equal(status.phase, 'done');
    assert.equal(imageOrders, 0, 'must NEVER redo the image on LUZ_VELA: FAIL');
    assert.equal(videoOrders, 1, 'must generate the video once directly');
    assert.equal(c1.video, 'done');
    assert.equal(c1.preAnimateCheck?.verdict, 'ok');
    assert.equal(c1.preAnimateCheck?.luzVela, 'fail');
    assert.equal(c1.preAnimateCheck?.blocked, false);
    assert.ok(
      (status.log || []).some((l: string) => /aviso de luz\/velas.*veredicto ✅.*Vela encendida/.test(l)),
      `expected luz/velas warning in log, got: ${JSON.stringify(status.log)}`
    );
  } finally {
    await new Promise<void>((r) => saver.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
