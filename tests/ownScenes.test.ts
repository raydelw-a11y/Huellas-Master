// The new scenes of a short, made and reviewed by the page (12/28/2026). A decoy extension answers the orders; ffmpeg is
// a small script. Nothing of a real documentary and no Gemini.
// Run: npx tsx --test tests/ownScenes.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GEMINI_PROD_REVIEW_STAGE, registerGeminiProductionRoutes, sceneFileMark, wideSceneOrder } from '../server/geminiProduction';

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

type Answer = { text?: string; dataUrl?: string; error?: string; rateLimited?: boolean } | null;
function setup(name: string, reply: (cmd: any, nth: number) => Answer | undefined) {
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
    }
  );
  const stateFile = path.join(base, name, 'estado.json');
  const run = (shots: any[], engine: 'GEMINI' | 'VIDS' = 'GEMINI') =>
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

test('no review came back: the scene stays, with no verdict of its own', async () => {
  const r = setup('sin-veredicto', (cmd) => (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd)) ? { text: 'No puedo ver el video.' } : undefined));
  const out = await r.run([{ n: 1 }]);
  assert.equal(out.ok, true, out.error);
  assert.ok(fs.existsSync(r.file(1)));
  assert.equal(r.verdicts()['1'], undefined);
});

test('a script that says «vertical 9:16» is asked for as a wide picture, and nothing else of it changes', () => {
  assert.equal(wideSceneOrder('Vertical 9:16 photorealistic close-up of a pocket watch'), 'Photorealistic close-up of a pocket watch');
  assert.equal(wideSceneOrder('A reef at dawn, 9:16 vertical framing, calm sky'), 'A reef at dawn, calm sky');
  assert.equal(wideSceneOrder('Steep vertical cliffs over the sea'), 'Steep vertical cliffs over the sea');
});
