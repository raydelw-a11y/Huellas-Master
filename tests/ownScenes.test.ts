// The new scenes of a short, made and reviewed by the page (12/28/2026). A decoy extension answers the orders; ffmpeg is
// a small script. Nothing of a real documentary and no Gemini.
// Run: npx tsx --test tests/ownScenes.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GEMINI_PROD_REVIEW_STAGE, registerGeminiProductionRoutes, sceneFileMark, wideSceneOrder } from '../server/geminiProduction';
import { classifyFlowDisplayedCreditCost } from '../server/flowCdpDriver';

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'huellas-escenas-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const ffmpeg = path.join(base, 'ffmpeg.sh');
fs.writeFileSync(
  ffmpeg,
  '#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "  Duration: 00:00:08.00, start: 0" >&2\ncase "$last" in *.jpg) head -c 30000 /dev/zero > "$last";; esac\nexit 0\n',
  { mode: 0o755 }
);
const film = (n: number) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000 + n, 9)]);
const photo = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, 7)]).toString('base64')}`;
const says = (mark: string, cause = 'ninguna') => `Objetos: iguales\nPersonas: ninguna\nRESUMEN: Se ve ${mark}.\nVEREDICTO: ${mark}\nCAUSA: ${cause}`;

type Answer = { text?: string; dataUrl?: string; error?: string; rateLimited?: boolean; contentRefused?: boolean } | null;
function setup(
  name: string,
  reply: (cmd: any, nth: number) => Answer | undefined,
  extraDeps: Record<string, any> = {}
) {
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const orders: any[] = [];
  const outDir = path.join(base, name, 'Viral_Escenas_1');
  fs.mkdirSync(outDir, { recursive: true });
  let films = 0;
  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir: path.join(base, name, 'datos'),
      port: 1,
      readDocumentaries: () => [{ id: 'doc-x', clips: [] }],
      resolveDocFolder: () => base,
      enqueueGeminiOrder: (cmd: any) => {
        orders.push(cmd);
        const nth = orders.filter((o) => o.prodKind === cmd.prodKind).length;
        setTimeout(() => {
          const isReview = cmd.prodKind === 'REVIEW';
          const a = reply(cmd, nth) ?? (isReview ? { text: says('✅') } : { dataUrl: cmd.prodKind === 'IMAGE' ? photo : `data:video/mp4;base64,${film(++films).toString('base64')}` });
          if (isReview) api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text: a.text || '', ...a });
          else {
            const res: any = { status: () => res, json: () => res };
            routes.get('POST /api/gemini-prod/order-result')({ body: { commandId: cmd.commandId, ok: Boolean(a.dataUrl), ...a }, query: {}, headers: {} }, res);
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
  const stateFile = path.join(base, name, 'estado.json');
  const run = (shots: any[], engine: 'FLOW' | 'GEMINI' | 'VIDS' = 'GEMINI') =>
    api.runPovShots({
      tid: 'doc-x#c1', docId: 'doc-x', engine, own: { label: 'Viral', about: 'A storm at sea in 1622' }, outDir, stateFile, refPrompt: '', person: '',
      shots: shots.map((s) => ({ imagePrompt: `Image of scene ${s.n}: grey waves over a reef`, videoPrompt: 'The waves break slowly', seconds: 8, ...s })),
      progress: () => {}, cancelled: () => false,
    }) as Promise<any>;
  const file = (n: number) => path.join(outDir, `Escena_0${n}.mp4`);
  const verdicts = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).verdicts || {};
  return { orders, run, file, verdicts, outDir, kinds: () => orders.map((o) => o.prodKind).join(' ') };
}

test('a scene: its picture, that picture checked, its video, that video checked, and the verdict tied to the file', async () => {
  const r = setup('una', () => undefined);
  const out = await r.run([{ n: 1 }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(r.kinds(), 'IMAGE REVIEW VIDEO REVIEW');
  assert.ok(fs.existsSync(r.file(1)));
  assert.equal(r.verdicts()['1'].verdict, 'ok');
  assert.equal(r.verdicts()['1'].mark, sceneFileMark(r.file(1)));
  // seen by a camera: nothing of the hands of the person of Tráiler 3
  for (const o of r.orders) assert.doesNotMatch(String(o.prompt || o.promptText || JSON.stringify(o)).slice(0, 6000), /first-person|primera persona|their hands|las manos y la ropa/i);
  // another file in its place is not the one Gemini saw
  fs.writeFileSync(r.file(1), film(77));
  assert.notEqual(r.verdicts()['1'].mark, sceneFileMark(r.file(1)));
});

test('with people, always in Vids; without them, where it was asked', async () => {
  const r = setup('personas', () => undefined);
  const out = await r.run([{ n: 1, hasPeople: true }, { n: 2 }]);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(r.orders.filter((o) => o.prodKind === 'VIDS' || o.prodKind === 'VIDEO').map((o) => o.prodKind), ['VIDS', 'VIDEO']);
});

test('one that never comes out right is left out and told; the others go on, and what was there stays', async () => {
  let current = 0;
  const r = setup('mala', (cmd) => {
    const m = JSON.stringify(cmd).match(/Image of scene (\d)/);
    if (m) current = Number(m[1]);
    if (cmd.prodKind === 'REVIEW' && current === 1 && /Revisa el video adjunto/.test(JSON.stringify(cmd))) return { text: says('❌', 'video') };
  });
  fs.writeFileSync(r.file(1), film(500));
  const was = sceneFileMark(r.file(1));
  const out = await r.run([{ n: 1 }, { n: 2 }]);
  assert.equal(out.ok, true, out.error);
  assert.match(out.warnings.join(' '), /Escena 1: sigue mal tras \d intentos/);
  assert.equal(sceneFileMark(r.file(1)), was);
  assert.ok(fs.existsSync(r.file(2)));
  assert.equal(r.verdicts()['1'], undefined);
  assert.deepEqual(fs.readdirSync(r.outDir).filter((f) => /nuevo/.test(f)), []);
});

test('only reviewed: a bad one is told and its file is not touched', async () => {
  const r = setup('revisar', () => ({ text: says('❌', 'video') }));
  fs.writeFileSync(r.file(3), film(9));
  const was = sceneFileMark(r.file(3));
  const out = await r.run([{ n: 3, reviewOnly: true }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(r.kinds(), 'REVIEW');
  assert.equal(sceneFileMark(r.file(3)), was);
  assert.equal(r.verdicts()['3'].verdict, 'bad');
});

test('somebody puts the scene there while it is being made: theirs stays', async () => {
  const r = setup('ajena', (cmd) => {
    if (cmd.prodKind === 'VIDEO') fs.writeFileSync(r.file(1), film(900));
    return undefined;
  });
  const out = await r.run([{ n: 1 }]);
  assert.match(out.warnings.join(' '), /se queda el suyo/);
  assert.equal(fs.statSync(r.file(1)).size, film(900).length);
  assert.equal(r.verdicts()['1'], undefined);
});

test('no review came back: the new scene is parked as pendiente and does not overwrite or appear approved', async () => {
  const r = setup('sin-veredicto', (cmd) => (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd)) ? { text: 'No puedo ver el video.' } : undefined));
  const out = await r.run([{ n: 1 }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(fs.existsSync(r.file(1)), false, 'unreviewed video must NOT be installed as Escena_01.mp4');
  assert.equal(fs.existsSync(path.join(r.outDir, 'Escena_01.pendiente.mp4')), true, 'unreviewed video must be kept as pendiente');
  assert.equal(r.verdicts()['1'], undefined);
  assert.match(out.warnings.join(' '), /pendiente/i);
});

test('a script that says «vertical 9:16» is asked for as a wide picture, and nothing else of it changes', () => {
  assert.equal(wideSceneOrder('Vertical 9:16 photorealistic close-up of a pocket watch'), 'Photorealistic close-up of a pocket watch');
  assert.equal(wideSceneOrder('A reef at dawn, 9:16 vertical framing, calm sky'), 'A reef at dawn, calm sky');
  assert.equal(wideSceneOrder('Steep vertical cliffs over the sea'), 'Steep vertical cliffs over the sea');
});

test('classifyFlowDisplayedCreditCost allows ONLY explicit 0 credits with no positive charge', () => {
  assert.deepEqual(classifyFlowDisplayedCreditCost('Veo 3.1 - Lite [Lower Priority] · 0 credits'), { ok: true, credits: 0 });
  assert.deepEqual(classifyFlowDisplayedCreditCost('0 cr · Nano Banana 3'), { ok: true, credits: 0 });
  assert.equal(classifyFlowDisplayedCreditCost('Generate video · 24 credits').ok, false);
  assert.equal(classifyFlowDisplayedCreditCost('0 credits free, total 20 cr').ok, false);
  assert.equal(classifyFlowDisplayedCreditCost('Veo 3.1 - Lite [Lower Priority]').ok, false);
  assert.equal(classifyFlowDisplayedCreditCost('').ok, false);
});

function makeFakeFlow(creditResult: { ok: true; credits: 0 } | { ok: false; credits: number | null; reason: string }) {
  const sentPrompts: string[] = [];
  const aspects: string[] = [];
  let creditChecks = 0;
  let closed = false;
  let dlCount = 0;
  const driver: any = {
    refuseCredits: false,
    approveOnce: false,
    activeOrderBudget: undefined,
    creditsRefused: false,
    creditsExceededReason: '',
    attachToFlowTab: async () => ({ targetId: 't1', url: 'https://flow.google.com/project/p1' }),
    ensureProject: async (_title: string, aspect: string) => {
      aspects.push(aspect);
      return { projectUrl: 'https://flow.google.com/project/p1', chatUrl: 'https://flow.google.com/project/p1/chat/c1' };
    },
    verifyZeroCreditsDisplayed: async () => {
      creditChecks += 1;
      return creditResult;
    },
    sendPromptAndWait: async (prompt: string) => {
      sentPrompts.push(prompt);
      return { ok: true, projectUrl: 'https://flow.google.com/project/p1', chatUrl: 'https://flow.google.com/project/p1/chat/c1' };
    },
    waitForMediaItemsReady: async () => ({ found: new Set(), missing: [] }),
    fetchMediaImageDataUrl: async () => photo,
    downloadVideo1080p: async (_name: string, dlDir: string) => {
      const f = path.join(dlDir, `flow_${++dlCount}.mp4`);
      fs.writeFileSync(f, film(dlCount));
      return { ok: true, filePath: f };
    },
    close: () => {
      closed = true;
    },
  };
  return { driver, sentPrompts, aspects, getCreditChecks: () => creditChecks, isClosed: () => closed };
}

test('Flow 9:16 Lower Priority checks visible 0 cr before image and video, preserves vertical prompt, and reviews both in Gemini', async () => {
  const fake = makeFakeFlow({ ok: true, credits: 0 });
  const r = setup('flow-ok', () => undefined, { openOwnFlowDriver: async () => fake.driver });
  const out = await r.run(
    [{ n: 1, imagePrompt: 'Vertical 9:16 close-up of an old brass compass', videoPrompt: 'Vertical 9:16 slow push toward the needle' }],
    'FLOW'
  );
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(fake.aspects, ['9:16']);
  assert.equal(fake.driver.refuseCredits, true);
  assert.equal(fake.getCreditChecks(), 2);
  assert.equal(fake.sentPrompts.length, 2);
  assert.match(fake.sentPrompts[0], /Vertical 9:16/);
  assert.doesNotMatch(fake.sentPrompts[0], /Landscape 16:9/i);
  assert.match(fake.sentPrompts[1], /Lower Priority/i);
  assert.match(fake.sentPrompts[1], /Vertical 9:16/);
  assert.equal(r.kinds(), 'REVIEW REVIEW');
  assert.equal(r.verdicts()['1'].verdict, 'ok');
  assert.equal(fake.isClosed(), true);
});

test('Flow 9:16 stops without generating when 0 credits cannot be confirmed or a positive charge appears', async () => {
  const creditStops: Array<[string, { ok: false; credits: number | null; reason: string }]> = [
    ['unreadable', { ok: false, credits: null, reason: 'No se pudo leer «0 créditos»' }],
    ['24cr', { ok: false, credits: 24, reason: 'Flow muestra 24 créditos' }],
  ];
  for (const [label, check] of creditStops) {
    const fake = makeFakeFlow(check);
    const r = setup(`flow-stop-${label}`, () => undefined, { openOwnFlowDriver: async () => fake.driver });
    const out = await r.run([{ n: 1 }], 'FLOW');
    assert.equal(out.ok, false);
    assert.equal(fake.sentPrompts.length, 0, `${label}: no debe enviar prompts`);
    assert.equal(fake.isClosed(), true);
  }
});

test('with people and engine FLOW: attempts 1 and 2 stay on Vids (vertical 9:16), only attempt 3 tries Flow Lower Priority (0 cr)', async () => {
  const fake = makeFakeFlow({ ok: true, credits: 0 });
  let vidCount = 0;
  const r = setup(
    'flow-people',
    (cmd) => {
      if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
        vidCount += 1;
        return { text: says(vidCount <= 2 ? '❌' : '✅', vidCount <= 2 ? 'video' : 'ninguna') };
      }
      return undefined;
    },
    { openOwnFlowDriver: async () => fake.driver }
  );
  const out = await r.run(
    [{ n: 1, hasPeople: true, imagePrompt: 'Vertical 9:16 portrait of a sailor at the helm', videoPrompt: 'Vertical 9:16 the sailor looks ahead' }],
    'FLOW'
  );
  assert.equal(out.ok, true, out.error);
  const vidsOrders = r.orders.filter((o) => o.prodKind === 'VIDS');
  assert.equal(vidsOrders.length, 2, 'attempts 1 and 2 must run on Vids');
  for (const vo of vidsOrders) {
    assert.equal(vo.aspectRatio, '9:16', 'own short scenes on Vids must request vertical 9:16');
  }
  const firstImgOrder = r.orders.find((o) => o.prodKind === 'IMAGE');
  const firstImgPrompt = String(firstImgOrder.promptText || firstImgOrder.prompt || JSON.stringify(firstImgOrder));
  assert.match(firstImgPrompt, /Vertical 9:16/);
  assert.doesNotMatch(firstImgPrompt, /Landscape 16:9/i);
  assert.equal(fake.sentPrompts.length, 2, 'attempt 3 runs fresh 9:16 image + video on Flow Lower Priority');
  assert.equal(fake.getCreditChecks(), 2);
});

test('own vertical short on Gemini passes aspectRatio 9:16 on both IMAGE and VIDEO orders', async () => {
  const r = setup('gemini-own-916', () => undefined);
  const out = await r.run(
    [{ n: 1, imagePrompt: 'Vertical 9:16 brass astrolabe on dark wood', videoPrompt: 'Slow push toward the astrolabe' }],
    'GEMINI'
  );
  assert.equal(out.ok, true, out.error);
  const imgOrder = r.orders.find((o) => o.prodKind === 'IMAGE');
  const vidOrder = r.orders.find((o) => o.prodKind === 'VIDEO');
  assert.equal(imgOrder?.aspectRatio, '9:16');
  assert.equal(vidOrder?.aspectRatio, '9:16');
});

test('Vids content/policy refusal stops that shot immediately (0 retries, 0 Flow fallback) while other shots continue', async () => {
  const fake = makeFakeFlow({ ok: true, credits: 0 });
  const r = setup(
    'vids-content-refusal',
    (cmd) => {
      if (cmd.prodKind === 'VIDS') {
        return { error: 'Vids: This goes against our terms. Try a different prompt.' };
      }
      return undefined;
    },
    { openOwnFlowDriver: async () => fake.driver }
  );
  const out = await r.run(
    [
      { n: 1, hasPeople: true, imagePrompt: 'Vertical 9:16 crowd on pier', videoPrompt: 'The crowd watches the ship' },
      { n: 2, hasPeople: false, imagePrompt: 'Vertical 9:16 wooden ship hull', videoPrompt: 'Waves hit the hull' },
    ],
    'FLOW'
  );
  assert.equal(out.ok, true, out.error);
  const vidsOrders = r.orders.filter((o) => o.prodKind === 'VIDS');
  assert.equal(vidsOrders.length, 1, 'must NOT retry a content/policy refusal on Vids');
  assert.equal(fake.sentPrompts.length, 2, 'shot 2 (Flow) still runs, shot 1 never escalates to Flow');
  const warningsText = JSON.stringify(out.warnings || out.failed || out);
  assert.match(warningsText, /rechazó el pedido por contenido/i);
});

test('Gemini IMAGE content/policy refusal stops that shot immediately (strictly 1 IMAGE call, 0 retries)', async () => {
  const r = setup('gemini-img-refusal', (cmd) => {
    if (cmd.prodKind === 'IMAGE') {
      return { error: 'That violates our safety policy. Try asking something else.' };
    }
    return undefined;
  });
  const out = await r.run(
    [{ n: 1, imagePrompt: 'Vertical 9:16 portrait scene', videoPrompt: 'Slow push in' }],
    'GEMINI'
  );
  assert.equal(out.ok, true, out.error);
  const imgOrders = r.orders.filter((o) => o.prodKind === 'IMAGE');
  const vidOrders = r.orders.filter((o) => o.prodKind === 'VIDEO');
  assert.equal(imgOrders.length, 1, 'must NOT retry a content/policy refusal on IMAGE');
  assert.equal(vidOrders.length, 0, 'must NOT proceed to VIDEO after refused IMAGE');
  assert.match(JSON.stringify(out.warnings || out.failed || out), /rechazó la imagen por contenido/i);
});

test('contentRefused: true from order-result stops immediately even with generic error text, and runJob guards retries + vidsFailsInARow', async () => {
  const fake = makeFakeFlow({ ok: true, credits: 0 });
  const r = setup(
    'vids-content-refused-flag',
    (cmd) => {
      if (cmd.prodKind === 'VIDS') {
        return { error: 'Vids: solicitud rechazada', contentRefused: true, rateLimited: false };
      }
      return undefined;
    },
    { openOwnFlowDriver: async () => fake.driver }
  );
  const out = await r.run(
    [{ n: 1, hasPeople: true, imagePrompt: 'Vertical 9:16 portrait scene', videoPrompt: 'The character blinks' }],
    'FLOW'
  );
  assert.equal(out.ok, true, out.error);
  assert.equal(r.orders.filter((o) => o.prodKind === 'VIDS').length, 1, 'contentRefused flag must prevent retries');
  assert.equal(fake.sentPrompts.length, 0, 'contentRefused flag must never escalate to Flow');
  assert.match(JSON.stringify(out.warnings || out.failed || out), /rechazó el pedido por contenido/i);

  const src = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  assert.match(src, /contentRefused: !ok && req\.body\?\.contentRefused === true/);
  assert.match(src, /if \(!isContentRefusalOutcome\(out\)\) \{\s*vidsFailsInARow =/);
  assert.match(src, /if \(giveUpOnLimit\(out\)\) return;\s*if \(isContentRefusalOutcome\(out\)\)/);
});
