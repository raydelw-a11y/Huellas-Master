// A finished MP4 checked by Gemini on request (12/23/2026): which file may be given to it, the light copy, the question,
// and the route's turn with Gemini. Only decoys in a temporary folder; ffmpeg is a small script that writes a file.
// Run: npx tsx --test tests/reviewFile.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkReviewFile, fileReviewPrompt, hasVerdict, lightCopyArgs, runInBackground, sceneRequestOf, REVIEW_COPY_MAX_BYTES } from '../server/reviewFile';
import { registerGeminiProductionRoutes, parseReview, cleanFlowPrompt, GEMINI_PROD_REVIEW_STAGE } from '../server/geminiProduction';

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'huellas-review-file-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const mp4 = (file: string, bytes = 60_000) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const b = Buffer.alloc(bytes, 7);
  b.write('ftypisom', 4, 'latin1');
  fs.writeFileSync(file, b);
  return file;
};
const videos = path.join(base, 'Videos');
const root = path.join(videos, 'Video 90 Señuelo');
const other = path.join(videos, 'Video 91 Otro');
for (const r of [root, other]) fs.mkdirSync(path.join(r, '05_Clips_Video'), { recursive: true });
const good = mp4(path.join(root, '05_Clips_Video', '12_Portal_Lab_4K.mp4'));

test('a real mp4 of the documentary is accepted, by the name the disk gives it', () => {
  assert.deepEqual(checkReviewFile(root, good), { ok: true, file: good, status: 200, why: '' });
  const deep = mp4(path.join(root, 'Lab', 'salida', 'escena 3.MP4'));
  assert.equal(checkReviewFile(root, deep).file, deep);
  // the disk does not tell capitals apart: the same file, opened by its real name
  if (fs.existsSync(good.toUpperCase())) assert.equal(checkReviewFile(root, good.replace('Portal', 'PORTAL')).file, good);
  // accents written the other way are the same folder
  assert.equal(checkReviewFile(root, good.normalize('NFD')).ok, true);
});

test('nothing outside this documentary, however the path is written', () => {
  const secret = mp4(path.join(base, 'fuera', 'secreto.mp4'));
  const neighbour = mp4(path.join(other, '05_Clips_Video', '1.mp4'));
  // a folder whose name only begins the same
  const twin = mp4(path.join(`${root} copia`, 'x.mp4'));
  for (const f of [secret, neighbour, twin, path.join(base, 'no-existe.mp4')]) {
    const r = checkReviewFile(root, f);
    assert.equal(r.ok, false, f);
    assert.equal(r.status, 403, f);
    assert.equal(r.file, '');
  }
  // what is not there and what is somewhere else get the same answer
  assert.equal(checkReviewFile(root, secret).why, checkReviewFile(root, path.join(base, 'no-existe.mp4')).why);
  for (const f of [
    `${root}/05_Clips_Video/../../../fuera/secreto.mp4`,
    `${root}/./05_Clips_Video/12_Portal_Lab_4K.mp4`,
    `${root}/05_Clips_Video/%2e%2e/12_Portal_Lab_4K.mp4`,
    '05_Clips_Video/12_Portal_Lab_4K.mp4',
    '~/secreto.mp4',
    `file://${good}`,
    `${good}\0.mp4`,
    '',
    '   ',
    null,
    undefined,
    42,
    { path: good },
    [good],
  ]) {
    assert.equal(checkReviewFile(root, f).ok, false, String(f));
  }
});

test('no link on the way: to the outside, back inside, to a file or as a second name', () => {
  const secret = mp4(path.join(base, 'fuera', 'enlazado.mp4'));
  const link = path.join(root, '05_Clips_Video', 'enlace.mp4');
  fs.symlinkSync(secret, link);
  assert.equal(checkReviewFile(root, link).ok, false);
  const inside = path.join(root, '05_Clips_Video', 'enlace-dentro.mp4');
  fs.symlinkSync(good, inside);
  assert.equal(checkReviewFile(root, inside).ok, false);
  fs.symlinkSync(path.join(base, 'fuera'), path.join(root, 'carpeta-enlace'));
  assert.equal(checkReviewFile(root, path.join(root, 'carpeta-enlace', 'enlazado.mp4')).ok, false);
  fs.symlinkSync(path.join(root, '05_Clips_Video'), path.join(root, 'alias'));
  assert.equal(checkReviewFile(root, path.join(root, 'alias', path.basename(good))).ok, false);
  // a link that comes back to the folder itself, from inside or from somewhere else
  fs.symlinkSync(root, path.join(root, 'vuelta'));
  fs.symlinkSync(root, path.join(base, 'entrada'));
  for (const way of [path.join(root, 'vuelta'), path.join(base, 'entrada')]) {
    assert.equal(checkReviewFile(root, path.join(way, '05_Clips_Video', path.basename(good))).ok, false, way);
  }
  // the server's own name for the folder may be a link (iCloud's are): that name and the disk's both do
  assert.equal(checkReviewFile(path.join(base, 'entrada'), path.join(base, 'entrada', '05_Clips_Video', path.basename(good))).file, good);
  assert.equal(checkReviewFile(path.join(base, 'entrada'), good).file, good);
  const second = path.join(root, '05_Clips_Video', 'segundo-nombre.mp4');
  fs.linkSync(secret, second);
  assert.equal(checkReviewFile(root, second).ok, false);
});

test('only a whole .mp4 that is one, and only in the folder of one documentary', () => {
  const dir = path.join(root, '05_Clips_Video');
  const txt = path.join(dir, 'notas.txt');
  fs.copyFileSync(good, txt);
  assert.equal(checkReviewFile(root, txt).status, 400);
  const list = path.join(dir, 'lista.mp4');
  fs.writeFileSync(list, `#EXTM3U\n${'#EXTINF:1,\n/etc/hosts\n'.repeat(3000)}`);
  assert.equal(checkReviewFile(root, list).ok, false);
  assert.equal(checkReviewFile(root, mp4(path.join(dir, 'corto.mp4'), 500)).ok, false);
  fs.mkdirSync(path.join(dir, 'carpeta.mp4'));
  assert.equal(checkReviewFile(root, path.join(dir, 'carpeta.mp4')).ok, false);
  // the folder that holds every documentary is not the folder of one; no folder is no folder
  assert.equal(checkReviewFile(videos, good).ok, false);
  assert.equal(checkReviewFile('', good).status, 404);
  assert.equal(checkReviewFile(path.join(base, 'nada'), good).status, 404);
});

test('the light copy: read as an MP4 from the disk only, 1080p at most, under the limit for its length', () => {
  for (const seconds of [3, 8, 45, 90]) {
    const a = lightCopyArgs('/x/a.mp4', '/t/b.mp4', seconds);
    const i = a.indexOf('-i');
    assert.deepEqual(a.slice(i - 4, i), ['-protocol_whitelist', 'file', '-f', 'mov']);
    const kbps = Number(String(a[a.indexOf('-maxrate') + 1]).replace('k', ''));
    assert.ok((kbps * 1000 * seconds) / 8 <= REVIEW_COPY_MAX_BYTES * 0.86, `${seconds} s a ${kbps}k`);
    assert.ok(a.includes('-an'));
    // (output options: after the input)
    assert.ok(a.indexOf('-t') > i && Number(a[a.indexOf('-t') + 1]) === seconds + 1);
    assert.equal(a[a.indexOf('-fpsmax') + 1], '30');
    const vf = a[a.indexOf('-vf') + 1];
    assert.match(vf, /min\(1920,iw\).*min\(1920,ih\)/);
    assert.equal(a.at(-1), '/t/b.mp4');
    assert.ok(!a.some((x) => /videotoolbox/i.test(x)));
  }
});

test('the question carries what the scene asks, and its answer is read like the clips’', () => {
  const portal = {
    clipNumber: 12,
    portalType: 'GLASS_PASS',
    imagePrompt: 'Image 12A: Create an image in 16-9 horizontal aspect ratio of a cabin window at night. fix the name to PlacaA_12_create_an_image_in_16_9',
    endImagePrompt: 'Image 12B: Create an image in 16-9 horizontal aspect ratio of the boat deck. fix the name to PlacaB_12_create_an_image_in_16_9',
    vfxNote: 'Slow push through the @glass',
  };
  const asked = sceneRequestOf(portal, cleanFlowPrompt);
  assert.match(asked, /cabin window at night/);
  assert.match(asked, /boat deck/);
  assert.match(asked, /Slow push through the glass/);
  assert.doesNotMatch(asked, /PlacaA_12|fix the name|@/);
  assert.equal(sceneRequestOf({ clipNumber: 4 }, cleanFlowPrompt), '');
  assert.match(sceneRequestOf({ clipNumber: 4, videoPrompt: 'A slow dolly along the empty deck at dawn' }, cleanFlowPrompt), /empty deck at dawn/);
  const q = fileReviewPrompt({ request: asked, portal: true, seconds: 8.02, frameTimes: [0.15, 7.9] });
  assert.match(q, /transición «portal»/);
  assert.match(q, /del 0 al 8/);
  assert.ok(q.trim().split('\n').at(-2)!.startsWith('VEREDICTO:'));
  assert.doesNotMatch(fileReviewPrompt({ request: asked, portal: false, seconds: 8, frameTimes: [] }), /portal/);
  assert.equal(parseReview('Objetos: ventana, estable\nRESUMEN: bien\nVEREDICTO: ❌\nCAUSA: video').verdict, 'bad');
  // only the wording parseReview reads counts as a verdict: any other would turn a ✅ into a ⚠️ or a ❌
  for (const [line, v] of [['VEREDICTO: ✅', 'ok'], ['**VEREDICTO:** ⚠️', 'warn'], ['VEREDICTO : ❌', 'bad']] as const) {
    assert.equal(hasVerdict(`RESUMEN: x\n${line}`), true, line);
    assert.equal(parseReview(`RESUMEN: x\n${line}`).verdict, v, line);
  }
  for (const line of ['Veredicto: ✅', 'VEREDICTO final: ✅', 'VEREDICTO: Aprobado ✅', 'El veredicto sería bueno']) assert.equal(hasVerdict(line), false, line);
});

// ---------------------------------------------------------------- the route, with a decoy ffmpeg and a decoy Gemini
const fakeFfmpeg = path.join(base, 'ffmpeg-senuelo.sh');
fs.writeFileSync(
  fakeFfmpeg,
  `#!/bin/sh
for a in "$@"; do last="$a"; done
case "$*" in *LENTO*) [ "$last" != "-" ] && case "$last" in *.mp4) case "$*" in *-maxrate*) sleep 20;; esac;; esac;; esac
echo "  Duration: 00:00:08.00, start: 0" >&2
case "$*" in *FALLA*-maxrate*) exit 1;; esac
case "$last" in *revision.mp4|*.jpg) case "$*" in *-y*) head -c 30000 /dev/zero > "$last";; esac;; esac
# (the enlarged pieces: several files in one go, and the steps numbered by itself)
case "$*" in *lupa*) for a in "$@"; do case "$a" in *%d.jpg) head -c 30000 /dev/zero > "\${a%\\%d.jpg}1.jpg"; rm -f "$a";; *.jpg) head -c 30000 /dev/zero > "$a";; esac; done;; esac
exit 0
`,
  { mode: 0o755 }
);
const slow = mp4(path.join(root, '05_Clips_Video', '12_LENTO.mp4'));
const broken = mp4(path.join(root, '05_Clips_Video', '12_FALLA.mp4'));

function makeRoutes(name: string, opts: { local?: boolean; noCheck?: boolean } = {}) {
  const dataDir = path.join(base, name);
  const routes = new Map<string, (req: any, res: any) => any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const orders: any[] = [];
  const doc = {
    id: 'doc-senuelo',
    clips: [
      { clipNumber: 12, videoPrompt: 'A slow dolly along the empty deck at dawn, calm sea' },
      { clipNumber: 13 },
      { clipNumber: 14, imagePrompt: 'A wide quiet harbour at sunrise, empty wooden piers, still water' },
      { clipNumber: 15, videoPrompt: 'The first of two scenes that carry the same number' },
      { clipNumber: 15, videoPrompt: 'The second of two scenes that carry the same number' },
      {
        clipNumber: 16,
        imagePrompt: 'A sailor of 1720 walks along a beach, seen exactly from the front',
        endImagePrompt: 'Image 16_END: the same sailor of 1720 seen from behind',
        videoPrompt: 'Clip 16: the camera orbits half a circle, 180 degrees, around the sailor while he keeps walking along the beach',
      },
    ],
  };
  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: 1,
      readDocumentaries: () => [doc],
      resolveDocFolder: () => root,
      enqueueGeminiOrder: (cmd: any) => void orders.push(cmd),
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => fakeFfmpeg,
      orderClaimedAt: () => 1,
      ...(opts.noCheck ? {} : { isLocalCaller: () => opts.local !== false }),
    }
  );
  const call = async (key: string, body: any = {}) => {
    let status = 200;
    let json: any = null;
    const res: any = { status: (c: number) => ((status = c), res), json: (j: any) => ((json = j), res) };
    await routes.get(key)!({ body, query: {}, headers: {} }, res);
    return { status, json };
  };
  const ask = (body: any) => call('POST /api/gemini-prod/review-file', { docId: 'doc-senuelo', clipNumber: 12, file: good, ...body });
  const answer = (text: string, extra: any = {}) =>
    api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: orders.at(-1).commandId, text, ...extra });
  const tmp = path.join(dataDir, 'gemini-production', 'revision-archivo');
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(ok(), 'no llegó a tiempo');
  };
  return { api, call, ask, answer, orders, tmp, until, dataDir };
}
const before = () => fs.readdirSync(path.join(root, '05_Clips_Video')).sort().join('|');

test('the verdict comes back, the temporary copy goes, and the documentary is not touched', async () => {
  const r = makeRoutes('datos-1');
  const files = before();
  const going = r.ask({});
  await r.until(() => r.orders.length === 1);
  const cmd = r.orders[0];
  assert.equal(cmd.prodKind, 'REVIEW');
  // Gemini is given the copy and its frames, never the file itself
  assert.ok(cmd.attachPaths.length >= 1 && cmd.attachPaths.every((f: string) => f.startsWith(r.tmp + path.sep) && fs.existsSync(f)));
  // the same file is not reviewed twice at once
  assert.equal((await r.ask({})).status, 409);
  assert.equal((await r.call('GET /api/gemini-prod/review-file')).json.running.step, 'gemini');
  r.answer('Objetos: cubierta, estable\nPersonas: 0, 0, 0\nRESUMEN: Todo estable.\nVEREDICTO: ✅\nCAUSA: ninguna');
  const { status, json } = await going;
  assert.equal(status, 200);
  assert.equal(json.verdict, 'ok');
  assert.equal(json.icon, '✅');
  assert.equal(json.summary, 'Todo estable.');
  assert.deepEqual(fs.existsSync(r.tmp) ? fs.readdirSync(r.tmp) : [], []);
  assert.equal(before(), files);
  const state = (await r.call('GET /api/gemini-prod/review-file')).json;
  assert.equal(state.running, null);
  assert.equal(state.last.verdict, 'ok');
  // no production state is written for the documentary
  assert.equal(fs.existsSync(path.join(r.dataDir, 'gemini-production', 'doc-senuelo.json')), false);
});

test('several at once: each verdict goes to its own clip whatever comes first, and there are five at most', async () => {
  const r = makeRoutes('datos-varios');
  const files = [1, 2, 3, 4, 5, 6].map((i) => mp4(path.join(root, '05_Clips_Video', `12_V${i}.mp4`)));
  // (one after another, for the order N to be the file N's)
  const going: Array<ReturnType<typeof r.ask>> = [];
  for (const file of files.slice(0, 5)) {
    going.push(r.ask({ file }));
    await r.until(() => r.orders.length === going.length);
  }
  const full = await r.ask({ file: files[5] });
  assert.equal(full.status, 409);
  assert.equal(full.json.busy, true);
  const state = (await r.call('GET /api/gemini-prod/review-file')).json;
  assert.equal(state.runningAll.length, 5);
  // each order carries its own copy: its folder tells which file it is of
  const own = r.orders.map((o) => path.dirname(o.attachPaths[0]));
  assert.equal(new Set(own).size, 5);
  assert.equal(new Set(r.orders.map((o) => o.commandId)).size, 5);
  // (another file is put in the place of the third while it is reviewed)
  fs.appendFileSync(files[2], 'x');
  for (const o of [...r.orders].reverse()) {
    const verdict = o === r.orders[0] ? '❌' : '✅';
    r.api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: o.commandId, text: `RESUMEN: pedido ${o.commandId}\nVEREDICTO: ${verdict}\nCAUSA: ninguna` });
  }
  const out = await Promise.all(going);
  assert.deepEqual(out.map((o) => o.json.fileName), files.slice(0, 5).map((f) => path.basename(f)));
  assert.equal(out[2].json.changed, true);
  for (const i of [0, 1, 3, 4]) assert.ok(String(out[i].json.summary).includes(r.orders[i].commandId), `archivo ${i + 1}`);
  assert.deepEqual([0, 1, 3, 4].map((i) => out[i].json.verdict), ['bad', 'ok', 'ok', 'ok']);
  for (const f of files) fs.rmSync(f, { force: true });
});

test('refused before anything starts: from outside the Mac, without its scene, or a file that is not its own', async () => {
  const outside = makeRoutes('datos-2', { local: false });
  assert.equal((await outside.ask({})).status, 403);
  assert.equal((await outside.call('GET /api/gemini-prod/review-file')).status, 403);
  // a server that does not say who is local answers nobody
  assert.equal((await makeRoutes('datos-2b', { noCheck: true }).ask({})).status, 403);
  const r = makeRoutes('datos-3');
  assert.equal((await r.ask({ clipNumber: 15 })).status, 409);
  assert.equal((await r.ask({ docId: 'otro' })).status, 404);
  assert.equal((await r.ask({ clipNumber: 99 })).status, 404);
  assert.equal((await r.ask({ clipNumber: 13 })).status, 409);
  assert.equal((await r.ask({ clipNumber: 'x' })).status, 400);
  assert.equal((await r.ask({ file: path.join(other, '05_Clips_Video', '1.mp4') })).status, 403);
  assert.equal(r.orders.length + outside.orders.length, 0);
});

test('a limit, an answer without a verdict: said as they are, and the next one can go in', async () => {
  const r = makeRoutes('datos-4');
  let going = r.ask({});
  await r.until(() => r.orders.length === 1);
  r.answer('', { rateLimited: true });
  let out = await going;
  assert.equal(out.status, 429);
  assert.equal(out.json.limit, true);
  going = r.ask({});
  await r.until(() => r.orders.length === 2);
  r.answer(`Objetos: cubierta. ${'x'.repeat(300)}`);
  out = await going;
  assert.equal(out.status, 502);
  assert.equal(out.json.ok, false);
  assert.match(out.json.text, /^Objetos: cubierta/);
  // ffmpeg fails: said, nothing sent, nothing left behind
  out = await r.ask({ file: broken });
  assert.equal(out.status, 500);
  assert.equal(r.orders.length, 2);
  assert.deepEqual(fs.existsSync(r.tmp) ? fs.readdirSync(r.tmp) : [], []);
});

test('never beside a production or a Tráiler 3 that is already running', async () => {
  const r = makeRoutes('datos-6');
  await r.call('POST /api/gemini-prod/engine', { docId: 'doc-senuelo', engine: 'GEMINI' });
  await r.call('POST /api/gemini-prod/start', { docId: 'doc-senuelo', scope: 'clips', onlyClips: [14] });
  await r.until(() => r.orders.length === 1);
  assert.equal(r.orders[0].prodKind, 'IMAGE');
  assert.equal((await r.ask({})).status, 409);
  await r.call('POST /api/gemini-prod/stop', { docId: 'doc-senuelo' });
  await r.until(() => !r.api.anyRunning());
  // a Tráiler 3: the review under way is let go, and none goes in until it ends
  let over = false;
  const going = r.ask({});
  await r.until(() => r.orders.length === 2);
  const pov = r.api.runPovShots({
    tid: 'doc-senuelo~3', docId: 'doc-senuelo', engine: 'GEMINI', outDir: path.join(base, 'pov'), stateFile: path.join(base, 'pov', 'estado.json'),
    refPrompt: 'The hands of a sailor, worn linen sleeves', person: 'a sailor',
    shots: [{ n: 1, imagePrompt: 'Hands on a wet rope at night on deck', videoPrompt: 'The hands pull the rope', seconds: 5 }],
    progress: () => {}, cancelled: () => over,
  });
  const out = await going;
  assert.equal(out.json.cancelled, true);
  await r.until(() => r.orders.length === 3);
  assert.equal((await r.ask({})).status, 409);
  over = true;
  r.api.stopPovShots('doc-senuelo~3');
  await pov;
  const again = r.ask({});
  await r.until(() => r.orders.length === 4);
  r.answer('Objetos: cubierta\nRESUMEN: Bien.\nVEREDICTO: ⚠️\nCAUSA: ninguna');
  assert.equal((await again).json.verdict, 'warn');
});

test('the extension restarts with the order in its hands: asked again, unless a production started meanwhile', async () => {
  const r = makeRoutes('datos-7');
  let going = r.ask({});
  await r.until(() => r.orders.length === 1);
  assert.equal(r.api.onExtensionRestart({ startedAt: Date.now(), fresh: true }), 1);
  for (let i = 0; i < 100 && r.orders.length < 2; i++) await new Promise((s) => setTimeout(s, 250));
  assert.equal(r.orders.length, 2);
  r.api.onExtensionRestart({ startedAt: Date.now(), fresh: true });
  await new Promise((s) => setTimeout(s, 300));
  const t0 = Date.now();
  await r.call('POST /api/gemini-prod/engine', { docId: 'doc-senuelo', engine: 'GEMINI' });
  await r.call('POST /api/gemini-prod/start', { docId: 'doc-senuelo', scope: 'clips', onlyClips: [99] });
  assert.equal((await going).json.cancelled, true);
  assert.ok(Date.now() - t0 < 5000, 'no espera la pausa entera');
  assert.equal(r.orders.length, 2);
});

test('a production that starts goes first: the review is let go, in Gemini’s hands or while the copy is made', async () => {
  const r = makeRoutes('datos-5');
  const start = async () => {
    await r.call('POST /api/gemini-prod/engine', { docId: 'doc-senuelo', engine: 'GEMINI' });
    // nothing for it to do (no references, only clip 99): it ends at once
    await r.call('POST /api/gemini-prod/start', { docId: 'doc-senuelo', scope: 'clips', onlyClips: [99] });
  };
  let going = r.ask({});
  await r.until(() => r.orders.length === 1);
  await start();
  let out = await going;
  assert.equal(out.status, 409);
  assert.equal(out.json.cancelled, true);
  await new Promise((s) => setTimeout(s, 200));
  going = r.ask({ file: slow });
  // (the copy's folder is there: ffmpeg is about to start or running)
  await r.until(() => fs.existsSync(r.tmp) && fs.readdirSync(r.tmp).length === 1);
  await new Promise((s) => setTimeout(s, 400));
  const t0 = Date.now();
  await start();
  out = await going;
  assert.equal(out.json.cancelled, true);
  assert.ok(Date.now() - t0 < 5000, 'ffmpeg se para enseguida');
  assert.equal(r.orders.length, 1);
  assert.deepEqual(fs.existsSync(r.tmp) ? fs.readdirSync(r.tmp) : [], []);
});

test('a tool that hangs is stopped at its time limit', async () => {
  const hang = path.join(base, 'cuelga.sh');
  fs.writeFileSync(hang, '#!/bin/sh\necho $$ > "$1"\nexec sleep 30\n', { mode: 0o755 });
  const alive = (file: string) => {
    try {
      return process.kill(Number(fs.readFileSync(file, 'utf8')), 0);
    } catch {
      return false;
    }
  };
  // really stopped, not only given up on: its process is gone
  for (const how of ['limite', 'parar'] as const) {
    const pid = path.join(base, `pid-${how}`);
    let stop = false;
    const going = runInBackground(hang, [pid], how === 'limite' ? 3000 : 60_000, () => stop);
    for (let i = 0; i < 100 && !(fs.existsSync(pid) && fs.readFileSync(pid, 'utf8').trim()); i++) await new Promise((s) => setTimeout(s, 25));
    assert.equal(alive(pid), true, how);
    stop = how === 'parar';
    const r = await going;
    assert.equal(r.code, how === 'limite' ? 124 : 130);
    assert.equal(r.stopped, how === 'parar');
    await new Promise((s) => setTimeout(s, 300));
    assert.equal(alive(pid), false, `${how}: el proceso sigue vivo`);
  }
  assert.equal((await runInBackground(path.join(base, 'no-hay'), [], 5000)).code !== 0, true);
});

test('the second look at a turn: by hand when it is asked, and after its review when it is switched on', async () => {
  const r = makeRoutes('datos-lupa');
  const say = (text: string) => r.answer(`RESUMEN: ${text}\nVEREDICTO: ${text === 'bien' ? '✅' : '❌'}\nCAUSA: video`);
  const sent = async (n: number) => {
    await r.until(() => r.orders.length === n);
    return r.orders[n - 1];
  };
  // alone, whether it is on or not, and with what the caller says of the scene
  const alone = r.ask({ clipNumber: 16, closer: 'only', walks: false, year: 1650 });
  const first = await sent(1);
  assert.equal(first.attachPaths.length, 8);
  assert.match(first.prompt, /hacia el año 1650/);
  assert.doesNotMatch(first.prompt, /«PIES:»/);
  say('dos veleros blancos');
  assert.deepEqual([(await alone).json.verdict, (await alone).json.summary, (await alone).json.pieces], ['bad', 'dos veleros blancos', 8]);

  // switched off, as it comes: the review of always and nothing else
  const off = r.ask({ clipNumber: 16 });
  await sent(2);
  say('bien');
  assert.deepEqual([(await off).json.verdict, (await off).json.closer], ['ok', undefined]);

  // switched on: the year and the steps are read in the scene, its question in the file, and the worst of the two stays
  const dir = path.join(r.dataDir, 'gemini-production');
  fs.writeFileSync(path.join(dir, 'lupa-encendida'), '');
  fs.writeFileSync(path.join(dir, 'pregunta-lupa.txt'), 'Otra manera de preguntarlo. {ADJUNTOS}. «FONDO:» {EPOCA}{EJEMPLOS}.\n[PIES] Y los pasos.');
  const on = r.ask({ clipNumber: 16 });
  assert.match((await sent(3)).prompt, /Revisa el video adjunto/);
  say('bien');
  const second = await sent(4);
  assert.match(second.prompt, /^Otra manera de preguntarlo\. 1 a 8 = [\s\S]*hacia el año 1720[\s\S]*Y los pasos\.\s+Termina con estas tres líneas/);
  assert.equal(second.attachPaths.length, 9);
  say('se le cruzan los pies');
  const both = (await on).json;
  assert.deepEqual([both.verdict, both.icon, both.summary, both.closer.verdict], ['bad', '❌', 'se le cruzan los pies', 'bad']);

  // a clip that is already wrong, and one that is no turn, are not looked at again
  const wrong = r.ask({ clipNumber: 16 });
  await sent(5);
  say('gira él');
  assert.deepEqual([(await wrong).json.verdict, (await wrong).json.closer], ['bad', undefined]);
  const deck = r.ask({});
  await sent(6);
  say('bien');
  assert.deepEqual([(await deck).json.verdict, (await deck).json.closer], ['ok', undefined]);

  // without an answer about the pieces, the review stands
  const mute = r.ask({ clipNumber: 16 });
  await sent(7);
  say('bien');
  await sent(8);
  r.answer('No puedo ayudar con eso.');
  assert.deepEqual([(await mute).json.verdict, (await mute).json.closer.ok], ['ok', false]);
  assert.deepEqual(fs.existsSync(r.tmp) ? fs.readdirSync(r.tmp) : [], []);
});
