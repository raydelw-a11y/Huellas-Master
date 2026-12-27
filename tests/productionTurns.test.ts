// The whole «Flow (automático)» production, from its button to the folder of the clips, with a Flow made of paper: an
// ordinary scene, a half turn and a full turn. The measures, the frames and the joining are the real ones (ffmpeg).
// No Chrome, nothing of the user's, no network beyond this Mac.
// Run: npx tsx --test tests/productionTurns.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import ffmpegStatic from 'ffmpeg-static';
import { FlowCdpDriver } from '../server/flowCdpDriver';
import { GEMINI_PROD_REVIEW_STAGE, registerGeminiProductionRoutes } from '../server/geminiProduction';

process.env.HUELLAS_SIN_VISION = '1'; // nobody walks in these drawn clips
const ffmpeg = String(ffmpegStatic);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'produccion-giros-'));
const at = (f: string) => path.join(base, f);
const openForReal = FlowCdpDriver.open;
let port = 0;
const saver = http.createServer((req, res) => {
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

before(async () => {
  const run = (...args: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
  run('-f', 'lavfi', '-i', 'mandelbrot=s=2560x360:start_scale=1.6', '-frames:v', '1', at('panorama.png'));
  const slide = (name: string, x: string) =>
    run('-loop', '1', '-framerate', '24', '-i', at('panorama.png'), '-f', 'lavfi', '-i', 'sine=frequency=220', '-t', '3', '-vf', `crop=640:360:'${x}':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'aac', at(name));
  // the window goes to the right: the place slides to the left, one width in each part of the half turn, and three quarters
  // of one in each part of the full turn
  slide('primera.mp4', '320+640*t/2.96');
  slide('segunda.mp4', '960+640*t/2.96');
  for (const k of [0, 1, 2, 3]) slide(`cuarto${k}.mp4`, `${480 * k}+480*t/2.96`);
  run('-i', at('panorama.png'), '-frames:v', '1', '-vf', 'crop=640:360:1600:0,scale=1920:1080', '-q:v', '2', at('delante.jpg'));
  run('-i', at('panorama.png'), '-frames:v', '1', '-vf', 'crop=640:360:300:0,scale=1920:1080', '-q:v', '2', at('detras.jpg'));
  run('-i', at('panorama.png'), '-frames:v', '1', '-vf', 'crop=640:360:960:0,scale=1920:1080', '-q:v', '2', at('perfil.jpg'));
  run('-i', at('panorama.png'), '-frames:v', '1', '-vf', 'crop=640:360:1920:0,scale=1920:1080', '-q:v', '2', at('otro-perfil.jpg'));
  await new Promise<void>((r) => saver.listen(0, '127.0.0.1', r));
  port = (saver.address() as AddressInfo).port;
});
after(() => {
  (FlowCdpDriver as any).open = openForReal;
  saver.close();
  fs.rmSync(base, { recursive: true, force: true });
});

/** A production of its own: a documentary, its folder, a Flow that makes what each order names, and a Gemini that says yes. */
function studio(name: string, clips: any[], more: Record<string, unknown> = {}) {
  const folder = at(`${name}-carpeta`);
  const dataDir = at(`${name}-datos`);
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  const doc = { id: `doc-${name}`, title: name, clips, ...more };
  const orders: string[] = [];
  /** in each order, how a question about credits would be answered: for the whole project, for that time only, or no */
  const credits: string[] = [];
  const library = new Set<string>();
  /** how many times each thing was made: another take of a video is another file, as in the real Flow */
  const takes = new Map<string, number>();
  const make = (prompt: string) => {
    orders.push(prompt);
    credits.push(flow.refuseCredits ? 'no' : flow.approveOnce ? 'esta vez' : 'todo el proyecto');
    for (const m of prompt.matchAll(/fix the name to (\S+)/g)) library.add(m[1]), takes.set(m[1], (takes.get(m[1]) || 0) + 1);
    return { ok: true, projectUrl: 'https://flow.google.com/project/papel', chatUrl: '' };
  };
  const ready = (names: string[]) => ({ ok: true, found: new Set(names.filter((n) => library.has(n))), missing: names.filter((n) => !library.has(n)), activePercentCount: 0 });
  const picture = (f: string) => `data:image/jpeg;base64,${fs.readFileSync(at(f)).toString('base64')}`;
  const flow: any = {
    refuseCredits: false, creditsRefused: false, creditsQuestionOpen: false, approveOnce: false,
    attachToFlowTab: async () => ({ targetId: 't', url: '' }),
    ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/papel', chatUrl: '' }),
    sendPromptAndWait: async (p: string) => make(p),
    sendPromptNonBlocking: async (p: string) => make(p),
    waitForAgentIdle: async () => ({ ok: true }),
    findExistingMediaNames: async (names: string[]) => ready(names),
    waitForMediaItemsReady: async (names: string[]) => ready(names),
    fetchMediaImageDataUrl: async (n: string) => (library.has(n) ? picture(/^Final_/.test(n) ? 'detras.jpg' : /^Perfil_/.test(n) ? 'perfil.jpg' : /^PerfilB_/.test(n) ? 'otro-perfil.jpg' : 'delante.jpg') : ''),
    triggerVideo1080pDownload: async (n: string, dir: string) => {
      const part = 'ABCD'.indexOf(n.match(/^Clip([B-D])_/)?.[1] || 'A');
      const source = /^Clip[B-D]?_3_/.test(n) ? `cuarto${part}.mp4` : part ? 'segunda.mp4' : 'primera.mp4';
      fs.copyFileSync(at(source), path.join(dir, `${n}_ab12_1080p.mp4`));
      // (the same pictures with other bytes: a box that nothing plays, at the end of the file)
      const take = takes.get(n) || 1;
      if (take > 1) fs.appendFileSync(path.join(dir, `${n}_ab12_1080p.mp4`), Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('free'), Buffer.alloc(8, take)]));
      return library.has(n) ? { ok: true, beforeFiles: new Map() } : { ok: false, error: `no está ${n}` };
    },
    waitForDownloadedFile: async (n: string, dir: string) => ({ ok: true, filePath: path.join(dir, `${n}_ab12_1080p.mp4`) }),
    downloadVideo1080p: async (n: string, dir: string) => {
      const r = await flow.triggerVideo1080pDownload(n, dir);
      return r.ok ? flow.waitForDownloadedFile(n, dir) : r;
    },
    close: () => {},
  };
  (FlowCdpDriver as any).open = async () => flow;
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const asked: any[] = [];
  /** what Gemini answers, one after another; then, that everything is fine */
  const answers: string[] = [];
  const linked: Array<[number, string]> = [];
  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir, port, readDocumentaries: () => [doc], resolveDocFolder: () => folder, dropGeminiOrder: () => {}, extensionSeenAgoMs: () => 0,
      ffmpegPath: () => ffmpeg, orderClaimedAt: () => Date.now(), isLocalCaller: () => true,
      linkClipVideo: (_d: string, _r: string, n: number, f: string) => void linked.push([n, f]),
      enqueueGeminiOrder: (cmd: any) => {
        if (cmd.preAnimate) {
          setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text: 'RESUMEN: Todo estable.\nVEREDICTO: ✅' }), 20);
          return;
        }
        asked.push(cmd);
        if (cmd.prodKind === 'VIDS') {
          const mp4 = fs.readFileSync(at('primera.mp4'));
          setTimeout(() => void call('POST /api/gemini-prod/order-result', { commandId: cmd.commandId, ok: true, dataUrl: `data:video/mp4;base64,${mp4.toString('base64')}` }), 20);
          return;
        }
        const text = answers.shift() || 'Objetos: estables\nRESUMEN: Todo estable.\nVEREDICTO: ✅\nCAUSA: ninguna';
        setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text }), 20);
      },
    } as any
  );
  const call = async (key: string, body: any) => {
    let status = 200;
    let json: any = null;
    const res: any = { status: (c: number) => ((status = c), res), json: (j: any) => ((json = j), res) };
    await routes.get(key)({ body, query: {}, headers: {} }, res);
    return { status, json };
  };
  const produce = async (o: Record<string, unknown> = {}, engine = 'FLOW_AUTO') => {
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', ...o });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // (twenty minutes: at background priority and on a busy Mac the joining of each turn takes minutes; this only bounds a hang)
    for (const until = Date.now() + 20 * 60_000; Date.now() < until && api.anyRunning(); ) await new Promise((ok) => setTimeout(ok, 40));
    assert.equal(api.anyRunning(), false, 'la producción no terminó');
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8'));
  };
  return { doc, produce, orders, credits, asked, answers, linked, flow, dataDir, saved: () => fs.readdirSync(path.join(folder, '05_Clips_Video')).sort() };
}

const harbour = { clipNumber: 1, imagePrompt: 'Image 01: Create an image in 16-9 of a wide quiet harbour at sunrise, empty wooden piers, still water', videoPrompt: 'Clip 01: a slow dolly along the empty pier, calm water' };
const turn = (n: number, words: string) => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of one anonymous man, a keeper, seen exactly from the FRONT on a round stone terrace`,
  endImagePrompt: `Image ${n}_END: Create an image in 16-9 of the same keeper seen from BEHIND, the open sea beyond him`,
  videoPrompt: `Clip ${n}: showing a full shot, the camera orbits ${words}, around the keeper to the camera's left`,
});
// four seconds each: joining ten at full quality takes this Mac minutes, and turnJoin.test.ts already looks at how it joins
const HALF = { ...turn(2, 'half a circle, 180 degrees'), timeRange: '0:10 - 0:14' };
const FULL = { ...turn(3, 'a full circle, 360 degrees'), timeRange: '0:20 - 0:24' };
const namesIn = (order: string) => [...new Set([...order.matchAll(/fix the name to (\S+)/g)].map((m) => m[1].replace(/_(create|generate).*/, '')))].join(' ');

test('an ordinary scene, a half turn and a full turn go from the button to the folder', async () => {
  const s = studio('tres', [harbour, HALF, FULL]);
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  // the ordinary scene first, as always, and nothing of the turns in its orders
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_1', 'Clip_1', 'Inicial_2 Inicial_3', 'Perfil_2 Final_2 Perfil_3 Final_3', 'PerfilB_3', 'Clip_2 ClipB_2 Clip_3 ClipB_3 ClipC_3 ClipD_3']);
  // the two parts of the half turn and the four of the full one, of four seconds each
  assert.deepEqual([...s.orders[5].matchAll(/^Clip (\w+) .*?\[Duration: (\d+)s\]/gm)].map((m) => m.slice(1)), [['2', '4'], ['2B', '4'], ['3', '4'], ['3B', '4'], ['3C', '4'], ['3D', '4']]);
  assert.deepEqual(['1', '2', '3'].map((n) => [job.clips[n].image, job.clips[n].video, job.clips[n].review?.verdict]), Array(3).fill(['done', 'done', 'ok']));
  assert.equal(s.saved().length, 3, s.saved().join(' '));
  assert.deepEqual(s.linked.map(([n]) => n), [1, 2, 3]);
  // each turn is one clip made of its parts, at 1080p and as long as its scene
  for (const [, name] of s.linked.slice(1)) {
    let said = '';
    try {
      execFileSync(ffmpeg, ['-hide_banner', '-i', path.join(at('tres-carpeta'), '05_Clips_Video', name)], { stdio: 'pipe' });
    } catch (e: any) {
      said = String(e.stderr);
    }
    assert.match(said, /Duration: 00:00:0(3\.9|4\.0)/);
    assert.match(said, /1920x1080/);
  }
  assert.match(job.log.map((l: any) => l.text || l).join('\n'), /📐 Clip 2[\s\S]*el fondo corre/);
  assert.deepEqual(s.credits, ['esta vez', 'esta vez', 'no', 'no', 'no', 'no']);
  // free of credits while the turns were made, and as before afterwards; no working file is left
  assert.equal(s.flow.refuseCredits, false);
  for (const d of ['flow-tmp', 'flow-downloads']) assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'gemini-production', d, 'doc-tres')), []);
});

test('the switch leaves the turns out of their own step: they are made as ordinary scenes', async () => {
  const s = studio('apagado', [harbour, HALF]);
  fs.mkdirSync(path.join(s.dataDir, 'gemini-production'), { recursive: true });
  fs.writeFileSync(path.join(s.dataDir, 'gemini-production', 'giros-apagados'), '');
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_1 Inicial_2', 'Clip_1 Clip_2']);
  assert.equal(s.saved().length, 2);
  assert.deepEqual(s.credits, ['esta vez', 'esta vez']);
});

test('a documentary with turns never leaves Flow without asking about credits, whatever is being made', async () => {
  // one ordinary scene made again, or the documentary gone on with from a scene after the turns: no turn in the run
  const one = studio('uno', [harbour, HALF]);
  await one.produce({ onlyClips: [1] });
  assert.deepEqual([one.orders.map(namesIn), one.credits], [['Inicial_1', 'Clip_1'], ['esta vez', 'esta vez']]);
  const later = studio('desde', [HALF, { ...harbour, clipNumber: 9 }]);
  await later.produce({ fromClip: 9 });
  assert.deepEqual([later.orders.map(namesIn), later.credits], [['Inicial_9', 'Clip_9'], ['esta vez', 'esta vez']]);
  // and one without turns is approved as always
  const plain = studio('normal', [harbour]);
  await plain.produce();
  assert.deepEqual(plain.credits, ['todo el proyecto', 'todo el proyecto']);
  // … unless its super close-ups are to come: from before the turns, and with only their setting
  const [createdAt, V2] = ['2026-12-20T16:00:00.000Z', { CINEMA_DIRECTION_V2: 'SI' }];
  for (const [name, promptConfig, answer] of [['con-acercamientos', { ...V2, ACERCAMIENTOS_INTERVALO_MIN: '8' }, 'esta vez'], ['sin-ellos', V2, 'todo el proyecto']] as const) {
    const older = studio(name, [harbour], { createdAt, promptConfig });
    await older.produce();
    assert.deepEqual(older.credits, [answer, answer], name);
  }
});

const asked = { createdAt: '2026-12-24T16:00:00.000Z', promptConfig: { CINEMA_DIRECTION_V2: 'SI' } };
const said = (job: any) => job.log.map((l: any) => l.text || l).join('\n');

test('a turn that came without its ending picture is not sent with one picture alone, and is made when it has it', async () => {
  const { endImagePrompt, ...half } = HALF;
  const s = studio('sin-final', [harbour, half], asked);
  const job = await s.produce();
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_1', 'Clip_1']);
  assert.deepEqual([job.phase, job.clips['1'].video, job.clips['2'].video], ['done', 'done', 'error']);
  assert.match(job.clips['2'].note, /no trae su imagen final \(«Image NN_END»\)/);
  assert.match(said(job), /⚠️ Clip 2: pide un giro de cámara[\s\S]*Terminado\. Quedan 1 clip/);
  // its turn is to come: Flow must go on asking about credits in this project
  assert.deepEqual(s.credits, ['esta vez', 'esta vez']);
  s.doc.clips[1] = { ...half, endImagePrompt };
  // it has it now: also with an engine that does not make it, nothing goes on saying that it lacks it
  const other = await s.produce({}, 'GEMINI');
  assert.deepEqual([other.clips['2'].video, other.clips['2'].note], ['pending', '']);
  const then = await s.produce();
  assert.deepEqual(s.orders.slice(2).map(namesIn), ['Inicial_2', 'Perfil_2 Final_2', 'Clip_2 ClipB_2']);
  assert.deepEqual([then.clips['2'].video, then.clips['2'].note], ['done', '']);
  // nor is one around somebody who does nothing, until it is written again
  const quarter = { ...turn(4, 'a quarter of a circle, 90 degrees,'), timeRange: '0:30 - 0:38' };
  const does = (what: string) => ({ ...quarter, videoPrompt: `${quarter.videoPrompt}, while he ${what}` });
  const statue = studio('sin-accion', [harbour, does('stays in place and only his coat moves')], asked);
  const waits = await statue.produce();
  assert.deepEqual([statue.orders.map(namesIn), waits.clips['4'].video], [['Inicial_1', 'Clip_1'], 'error']);
  assert.match(waits.clips['4'].note, /alguien que no hace nada/);
  await assert.rejects(statue.produce({ onlyClips: [4], redo: true }), /El clip 4 es un giro alrededor de alguien que no hace nada/);
  statue.doc.clips[1] = does('keeps waving his hat');
  const acts = await statue.produce();
  assert.deepEqual(statue.orders.slice(2).map(namesIn), ['Inicial_4', 'Final_4', 'Clip_4']);
  assert.deepEqual([acts.clips['4'].video, acts.clips['4'].note], ['done', '']);
  // what Flow already had under its names is of somebody standing still: it is not taken for the new text
  const before4 = studio('sin-accion-hecho', [does('stays in place and only his coat moves')], asked);
  await before4.flow.sendPromptAndWait(['Inicial_4_create_an_image', 'Final_4_create_an_image', 'Clip_4_generate_a_video'].map((n) => `fix the name to ${n}_in_16_9`).join('\n'));
  assert.equal((await before4.produce()).clips['4'].video, 'error');
  before4.doc.clips[0] = does('keeps waving his hat');
  assert.equal((await before4.produce()).clips['4'].video, 'done');
  assert.deepEqual(before4.orders.slice(1).map((o) => [namesIn(o), /^REDO /m.test(o)]), [['Inicial_4', true], ['Final_4', true], ['Clip_4', true]]);
  // written again as an ordinary scene, it is made like any other
  const plain = studio('ya-no-gira', [half], asked);
  await plain.produce();
  assert.deepEqual(plain.orders, []);
  plain.doc.clips[0] = { ...harbour, clipNumber: 2 };
  const last = await plain.produce();
  assert.deepEqual([plain.orders.map(namesIn), last.clips['2'].video, last.clips['2'].note || ''], [['Inicial_2', 'Clip_2'], 'done', '']);
  // a documentary from before the rule follows the current rule: people clip attempt 1 goes free to Vids, never Flow Omni
  const older = studio('de-antes', [harbour, half], { ...asked, createdAt: '2026-12-20T16:00:00.000Z' });
  const olderJob = await older.produce();
  assert.deepEqual(older.orders.map(namesIn), ['Inicial_1 Inicial_2', 'Clip_1']);
  assert.equal(older.asked.filter((c) => c.prodKind === 'VIDS').length, 1);
  assert.equal(older.orders.filter((o) => /Omni 1\.2 Flash/.test(o)).length, 0);
  assert.deepEqual([olderJob.clips['1'].video, olderJob.clips['2'].video], ['done', 'done']);
});

test('what Gemini says of the pictures of a turn goes into the order that makes them again', async () => {
  const s = studio('lado', [HALF], asked);
  s.answers.push('7) El mar sigue recto detrás de él.\nLADO: the calm sea\nRESUMEN: el mar no ha pasado a la izquierda.\nVEREDICTO: ❌\nCAUSA: segunda y tercera');
  const job = await s.produce();
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_2', 'Perfil_2 Final_2', 'Perfil_2 Final_2', 'Clip_2 ClipB_2']);
  assert.match(s.orders[2], /el mar no ha pasado a la izquierda[\s\S]*The calm sea must run straight across[\s\S]*The calm sea must be ONLY on the LEFT side of the frame/);
  assert.deepEqual([job.clips['2'].video, job.clips['2'].review.verdict], ['done', 'ok']);
});

test('the other engines, that only take the starting picture, leave the turns alone and say so', async () => {
  const { endImagePrompt: _, ...half } = { ...HALF, clipNumber: 4 };
  for (const engine of ['GEMINI', 'VIDS']) {
    const s = studio(`motor-${engine}`, [HALF, FULL, half], asked);
    const job = await s.produce({}, engine);
    assert.deepEqual([job.phase, s.orders.length, s.asked.length, s.saved().length], ['done', 0, 0, 0], engine);
    assert.match(said(job), /🎥 3 giro\(s\) de cámara \(clips 2, 3, 4\) no se producen con este motor/);
  }
});

const MARKS = ['redoAsked', 'redoPictures', 'redoReason', 'redoSent', 'replaceVideo', 'stays'];
const marksOf = (st: any) => MARKS.filter((k) => st[k] !== undefined);

test('«Rehacer» makes another clip of an ordinary scene: what Flow still has from before is deleted, not downloaded again', async () => {
  const s = studio('rehacer', [harbour, { ...harbour, clipNumber: 4, videoPrompt: 'Clip 04: a slow pan over the calm water' }]);
  await s.produce();
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_1 Inicial_4', 'Clip_1 Clip_4']);
  const first = fs.readFileSync(path.join(at('rehacer-carpeta'), '05_Clips_Video', s.saved()[1]));
  // only its video: one order, that deletes and makes again that clip and nothing else, with the picture it has
  const video = await s.produce({ onlyClips: [4], redo: true });
  assert.deepEqual(s.orders.slice(2).map(namesIn), ['Clip_4']);
  assert.match(s.orders[2], /permanently delete[^\n]*: Clip_4_[^\n,]*\.\n[\s\S]*REDO Clip_4_[^\n]*\[Starting Frame: @Inicial_4_[^\n]*El usuario pidió otra versión/);
  assert.deepEqual([video.clips['4'].video, video.clips['4'].redoAsked, video.clips['4'].replaceVideo], ['done', undefined, undefined]);
  // … and the clip of the folder is the other one: nothing is left marked
  assert.ok(!fs.readFileSync(path.join(at('rehacer-carpeta'), '05_Clips_Video', s.saved()[1])).equals(first));
  assert.deepEqual([marksOf(video.clips['4']), video.clips['4'].note, video.clips['4'].review.verdict], [[], '', 'ok']);
  // its picture too: first the picture, then the clip
  const both = await s.produce({ onlyClips: [4], redo: true, redoImage: true });
  assert.deepEqual(s.orders.slice(3).map(namesIn), ['Inicial_4', 'Clip_4']);
  assert.match(s.orders[3], /permanently delete[^\n]*Inicial_4_/);
  assert.deepEqual([both.clips['4'].redoAsked, both.clips['4'].redoPictures, both.clips['4'].review.verdict], [undefined, undefined, 'ok']);
  assert.deepEqual([marksOf(both.clips['4']), both.clips['4'].video, both.clips['4'].image], [[], 'done', 'done']);
  // what comes after «Rehacer» is an ordinary production again: nothing is left to make
  await s.produce({ onlyClips: [4] });
  assert.deepEqual(s.orders.slice(5), []);
  assert.equal(s.saved().length, 2, s.saved().join(' '));
});

test('a clip made again, and paid for, is not deleted and paid for once more if the run stops before saving it', async () => {
  const s = studio('pagado', [harbour]);
  const fine = 'RESUMEN: Todo bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
  s.answers.push(fine, 'Objetos: el muelle se dobla\nRESUMEN: El muelle se dobla.\nVEREDICTO: ❌\nCAUSA: video');
  const download = s.flow.triggerVideo1080pDownload;
  // the new one is in Flow, and its download fails: the production pauses
  s.flow.triggerVideo1080pDownload = async (n: string, dir: string) => (s.orders.length > 2 ? { ok: false, error: 'corte' } : download(n, dir));
  const paused = await s.produce();
  assert.deepEqual(s.orders.map(namesIn), ['Inicial_1', 'Clip_1', 'Clip_1']);
  assert.match(s.orders[2], /permanently delete[^\n]*: Clip_1_/);
  assert.deepEqual([paused.phase, paused.clips['1'].review, paused.clips['1'].reviews.length, Boolean(paused.clips['1'].replaceVideo)], ['error', undefined, 1, true]);
  // (what its review said waits with the order, and is not lost)
  assert.deepEqual([paused.clips['1'].redoSent.review.verdict, paused.clips['1'].redoSent.review.summary], ['bad', 'El muelle se dobla.']);
  // «Retomar»: it is only brought
  s.flow.triggerVideo1080pDownload = download;
  const then = await s.produce();
  assert.deepEqual(s.orders.slice(3), []);
  assert.deepEqual([then.phase, then.clips['1'].video, then.clips['1'].review.verdict, then.clips['1'].replaceVideo, s.saved().length], ['done', 'done', 'ok', undefined, 1]);
  assert.deepEqual([marksOf(then.clips['1']), then.clips['1'].note], [[], '']);
});
