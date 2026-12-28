// The sheets of the characters in a whole production (12/24/2026), with a Flow and a Gemini made of paper: which ones are
// there, which are made first, what is asked for with them, what happens when Flow does not make a picture with its sheet, and
// what Gemini compares each picture with.
// No Chrome, no ffmpeg, nothing of the user's, no network beyond this Mac.
// Run: npx tsx --test tests/characterSheetsProduction.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { FlowCdpDriver, buildFlowInitialImagesBatchPrompt } from '../server/flowCdpDriver';
import { GEMINI_PROD_REVIEW_STAGE, imageReviewPrompt, registerGeminiProductionRoutes } from '../server/geminiProduction';
import { NO_SHEET_NOTE } from '../server/turnScenes';

process.env.HUELLAS_SIN_VISION = '1';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'produccion-fichas-'));
const at = (f: string) => path.join(base, f);
const openForReal = FlowCdpDriver.open;
const warn = console.warn;
const jpg = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, 7)]).toString('base64')}`;
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, 9)]);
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
saver.keepAliveTimeout = 65000; // as the real server: with the Mac busy, five seconds go by between two files
before(async () => {
  console.warn = () => {}; // nothing can be measured without ffmpeg, and it says so each time
  await new Promise<void>((r) => saver.listen(0, '127.0.0.1', r));
  port = (saver.address() as AddressInfo).port;
});
after(() => {
  console.warn = warn;
  (FlowCdpDriver as any).open = openForReal;
  saver.close();
  fs.rmSync(base, { recursive: true, force: true });
});

const sheet = (tag: string, who: string, category = 'persona'): any => ({
  id: tag, tag, category, description: tag,
  prompt: `Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet (6 distinct views in a single 3x2 grid image), depicting ${who} against a clean neutral studio background.`,
});
const GOVERNOR = '@Colonial_Governor_1720';
const PRINTER = '@Kingston_Colonial_Printer_1721';
const REFS = [
  sheet(GOVERNOR, 'a 55-year-old white English-born male colonial governor, fair ruddy skin, short white powdered wig, clean-shaven'),
  sheet(PRINTER, 'a 42-year-old white Scottish-born male printer, pale skin, brown hair tied back, short brown beard'),
  sheet('@Nassau_Harbor_1718', 'the wooden wharves of a small harbour', 'lugar'),
];
const clip = (n: number, who: string, more: object = {}): any => ({
  id: `clip-cs-${n}`,
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of ${who} beside a wide wooden table in a quiet colonial room at noon in 1720`,
  videoPrompt: `Clip ${n}: Generate a video of ${who}, who slowly turns his head to the window, calm light, static camera`,
  ...more,
});
const HARBOUR = { clipNumber: 1, imagePrompt: 'Image 1: Create an image in 16-9 of a wide quiet harbour at sunrise with zero people present', videoPrompt: 'Clip 1: a slow dolly along the empty pier' };
const governor = (n: number, more?: object) => clip(n, 'the 55-year-old colonial governor', more);
const printer = (n: number, more?: object) => clip(n, 'the 42-year-old printer', more);

interface Paper {
  /** what Flow does not make, by the text of the item in its order */
  refuses?: (item: string) => boolean;
  /** the sheets that are in the project from before (in the folder, with Gemini and Vids) */
  sheets?: string[];
  engine?: 'GEMINI' | 'VIDS';
  review?: boolean;
  /** Gemini's answer to a review */
  says?: (prompt: string) => string;
  /** … and the orders it does not make */
  geminiRefuses?: (cmd: any) => boolean;
}
function studio(name: string, clips: any[], o: Paper = {}) {
  const folder = at(`${name}-carpeta`);
  const dataDir = at(`${name}-datos`);
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  if (o.engine) {
    fs.mkdirSync(path.join(folder, '04_Referencias'), { recursive: true });
    for (const tag of o.sheets || []) fs.writeFileSync(path.join(folder, '04_Referencias', `${tag}.jpg`), Buffer.from(jpg.split(',')[1], 'base64'));
  }
  const doc: any = { id: `doc-${name}`, title: name, clips, references: REFS };
  const orders: string[] = [];
  const library = new Set<string>(o.sheets || []);
  const looked: string[][] = [];
  const asked: any[] = [];
  const brought: string[] = [];
  /**
   * `thinksAhead`: the order sent ahead is still at work when its pictures are looked for. `slow`: Flow answers before its
   * pictures are finished. `misses`: so many looks for the sheets that do not see them. `sameTake`: asked to make a clip
   * again, Flow answers with the take it had.
   */
  const paper = { ...o, lookFails: false, bringsSheets: true, thinksAhead: false, slow: false, misses: 0, sameTake: false };
  const drawing = new Set<string>();
  /** how many takes of each thing there have been: another take of a clip is another file, as in the real Flow */
  const takes = new Map<string, number>();
  const finish = () => {
    for (const n of drawing) library.add(n);
    drawing.clear();
  };
  const make = (prompt: string, later = paper.slow) => {
    orders.push(prompt);
    if (/^First, permanently delete/.test(prompt)) for (const m of prompt.matchAll(/^REDO (\S+)/gm)) library.delete(m[1]);
    for (const item of prompt.split('\n\n').slice(1)) {
      const made = nameIn(item);
      if (!made || paper.refuses?.(item)) continue;
      (later ? drawing : library).add(made);
      if (!(paper.sameTake && takes.has(made))) takes.set(made, (takes.get(made) || 0) + 1);
    }
    return { ok: true, projectUrl: 'https://flow.google.com/project/papel', chatUrl: '' };
  };
  const look = (names: string[]) => {
    looked.push(names);
    if (paper.lookFails && names.some((n) => n.startsWith('@'))) throw new Error('CDP timeout');
    if (paper.misses && names.some((n) => n.startsWith('@'))) return paper.misses--, { ok: true, found: new Set<string>(), missing: names, activePercentCount: 0 };
    return { ok: true, found: new Set(names.filter((n) => library.has(n))), missing: names.filter((n) => !library.has(n)), activePercentCount: 0 };
  };
  const flow: any = {
    refuseCredits: false, creditsRefused: false, creditsQuestionOpen: false, approveOnce: false,
    attachToFlowTab: async () => ({ targetId: 't', url: '' }),
    ensureProject: async () => ({ projectUrl: 'https://flow.google.com/project/papel', chatUrl: '' }),
    sendPromptAndWait: async (p: string) => make(p),
    sendPromptNonBlocking: async (p: string) => make(p, paper.thinksAhead),
    waitForAgentIdle: async () => (finish(), { ok: true }),
    // (`also`: other names seen on the way, as the real look does: the pictures of the next batch)
    findExistingMediaNames: async (names: string[], o?: { also?: string[] }) => {
      const r = look(names);
      for (const n of o?.also || []) if (library.has(n)) r.found.add(n);
      return r;
    },
    waitForMediaItemsReady: async (names: string[]) => (paper.slow && finish(), look(names)),
    fetchMediaImageDataUrl: async (n: string) => (brought.push(n), library.has(n) && (paper.bringsSheets || !n.startsWith('@')) ? jpg : ''),
    triggerVideo1080pDownload: async (n: string, dir: string) => {
      if (!library.has(n)) return { ok: false, error: `no está ${n}` };
      // (the same pictures with other bytes: a box that nothing plays, at the end of the file)
      const take = takes.get(n) || 1;
      fs.writeFileSync(path.join(dir, `${n}_ab12_1080p.mp4`), take > 1 ? Buffer.concat([mp4, Buffer.from([0, 0, 0, 16]), Buffer.from('free'), Buffer.alloc(8, take)]) : mp4);
      return { ok: true, beforeFiles: new Map() };
    },
    waitForDownloadedFile: async (n: string, dir: string) => ({ ok: true, filePath: path.join(dir, `${n}_ab12_1080p.mp4`) }),
    downloadVideo1080p: async (n: string, dir: string) => {
      const r = await flow.triggerVideo1080pDownload(n, dir);
      return r.ok ? flow.waitForDownloadedFile(n, dir) : r;
    },
    close: () => {},
  };
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const api: any = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir, port, readDocumentaries: () => [doc], resolveDocFolder: () => folder, dropGeminiOrder: () => {}, extensionSeenAgoMs: () => 0,
      ffmpegPath: () => '/usr/bin/true', orderClaimedAt: () => Date.now(), isLocalCaller: () => true, linkClipVideo: () => {},
      enqueueGeminiOrder: (cmd: any) => {
        asked.push(cmd);
        for (const f of cmd.attachPaths) assert.ok(fs.existsSync(f), `no está el adjunto ${f}`);
        if (cmd.prodKind !== 'REVIEW') {
          const dataUrl = cmd.prodKind === 'IMAGE' ? jpg : `data:video/mp4;base64,${mp4.toString('base64')}`;
          const result = paper.geminiRefuses?.(cmd) ? { ok: false, error: 'Gemini no devolvió la imagen.' } : { ok: true, dataUrl };
          return void setTimeout(() => call('POST /api/gemini-prod/order-result', { commandId: cmd.commandId, ...result }), 5);
        }
        const text = paper.says?.(cmd.prompt) || 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
        setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text }), 5);
      },
    } as any
  );
  const call = async (key: string, body: any) => {
    let status = 200;
    let json: any = null;
    const res: any = { status: (c: number) => ((status = c), res), json: (j: any) => ((json = j), res) };
    await routes.get(key)({ body, query: body, headers: {} }, res);
    return { status, json };
  };
  const stateFile = path.join(dataDir, 'gemini-production', `${doc.id}.json`);
  const produce = async (more: Record<string, unknown> = {}) => {
    (FlowCdpDriver as any).open = async () => flow;
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: o.engine || 'FLOW_AUTO' });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: Boolean(paper.review), ...more });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    for (let i = 0; i < 3000 && api.anyRunning(); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(api.anyRunning(), false, 'la producción no terminó');
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  };
  const putVideo = (n: number) => fs.writeFileSync(path.join(folder, '05_Clips_Video', `${n}_Clip_Flow_1080p_hecho.mp4`), mp4);
  return { doc, orders, library, looked, asked, brought, paper, call, produce, putVideo, dataDir, folder };
}
/** the name of what an item of an order makes (a sheet says it only at its beginning) */
const nameIn = (item: string) => (/fix the name to (\S+)\s*$/.exec(item) || /\[Image Name: ([^\]]+)\]/.exec(item))?.[1] || '';
/** «Inicial_2[Governor]»: what an order makes, and with which sheets */
const itemsOf = (order: string) =>
  order.split('\n\n').slice(1).map((item) => {
    const name = nameIn(item).replace(/_(?:create|generate)_.*$/, '');
    const label = /\[Reference images: ([^\]]*)\]/.exec(item)?.[1];
    return label ? `${name}[${label.split('; ').map((x) => x.replace(/^@(?:\w+_)?Colonial_(\w+?)_\d+ = .*/, '$1')).join('+')}]` : name;
  }).filter(Boolean); // (the last words of an order make nothing)
const people = (job: any) => (job.log || []).map((l: any) => String(l.text || l).replace(/^\d+:\d+ /, '')).filter((l: string) => /👤|ficha/.test(l) && !/^👤 Mirando si están en Flow las fichas de \d personaje\(s\)…$/.test(l));
const refs = (job: any) => Object.fromEntries(Object.entries<any>(job.refs).map(([k, v]) => [k, v.status]));

test('the sheets of the project are looked for once, and go in the orders of pictures and never in the ones of videos', async () => {
  const s = studio('estan', [HARBOUR, governor(2), printer(3)], { sheets: [GOVERNOR, PRINTER] });
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.deepEqual(s.orders.slice(0, 1).map(itemsOf), [['Inicial_1', 'Inicial_2[Governor]', 'Inicial_3[Printer]']]);
  assert.match(s.orders[0], /Image 2 \[Reference images: @Colonial_Governor_1720 = the 55-year-old colonial governor\] \[Image Name: Inicial_2_/);
  for (const o of s.orders.slice(1)) assert.doesNotMatch(o, /Reference images|@Colonial_Governor|@Kingston/);
  assert.deepEqual(people(job), ['👤 Fichas de personajes en Flow: 2 de 2.']);
  assert.equal(s.looked.filter((names) => names.some((n) => n.startsWith('@'))).length, 1);
  assert.deepEqual(refs(job), { [GOVERNOR]: 'done', [PRINTER]: 'done' });
  assert.deepEqual([job.clips['2'].video, job.clips['2'].note], ['done', '']);
  // nobody in its clips: nothing is looked for, and the order is the one of always
  const empty = studio('nadie', [HARBOUR]);
  const j = await empty.produce();
  assert.deepEqual([people(j), empty.looked.flat().filter((n) => n.startsWith('@'))], [[], []]);
  assert.equal(empty.orders[0], buildFlowInitialImagesBatchPrompt([{ clipNumber: 1, imagePrompt: HARBOUR.imagePrompt.replace('Image 1: ', '') }], '16:9'));
});

test('a character nobody has seen yet gets the sheet first; one who is in clips already made does not, and it is said', async () => {
  const fresh = studio('nuevo', [HARBOUR, governor(2), printer(3)], { sheets: [GOVERNOR] });
  const a = await fresh.produce();
  assert.deepEqual(fresh.orders.slice(0, 2).map(itemsOf), [[PRINTER], ['Inicial_1', 'Inicial_2[Governor]', 'Inicial_3[Printer]']]);
  assert.deepEqual(people(a), ['👤 Faltan en Flow las fichas de Kingston Colonial Printer 1721, que todavía no salen en ningún clip: se crean ahora (0 cr)…', '👤 Fichas de personajes en Flow: 2 de 2.']);
  assert.equal(a.phase, 'done');

  const known = studio('ya-sale', [governor(2), printer(3), governor(4)], { sheets: [PRINTER] });
  known.putVideo(4);
  const b = await known.produce();
  assert.deepEqual(itemsOf(known.orders[0]), ['Inicial_2', 'Inicial_3[Printer]']);
  assert.deepEqual(people(b), ['👤 Fichas de personajes en Flow: 1 de 2. No están: Colonial Governor 1720 (clips 2): ahí se pide sin ficha y la cara puede cambiar.']);
  // … in the order of the documentary, whatever step makes each one
  const mixed = studio('ya-sale-y-giro', [governor(2), turn(3, 'a quarter of a circle, 90 degrees', 'his right side in clean profile'), governor(4), governor(5)]);
  mixed.putVideo(5);
  assert.match(people(await mixed.produce())[0], /0 de 1\. No están: Colonial Governor 1720 \(clips 2, 3, 4\)/);
  // without any sheet, the order is letter by letter the one of always
  const none = studio('ninguna', [governor(2), governor(4)]);
  none.putVideo(4);
  await none.produce();
  assert.equal(none.orders[0], buildFlowInitialImagesBatchPrompt([{ clipNumber: 2, imagePrompt: governor(2).imagePrompt.replace('Image 2: ', '') }], '16:9'));
  // a sheet that Flow does not make is not named either
  const never = studio('no-la-hace', [governor(2)], { refuses: (item) => /6-view/.test(item) });
  const c = await never.produce();
  assert.deepEqual(never.orders.slice(0, 2).map(itemsOf), [[GOVERNOR], ['Inicial_2']]);
  assert.match(people(c).at(-1)!, /0 de 1\. No están: Colonial Governor 1720 \(clips 2\)/);
  // … nor counted as made, with the review of pictures off and nothing said by Flow's filter
  assert.deepEqual([refs(c), c.refs[GOVERNOR].note], [{ [GOVERNOR]: 'error' }, 'Flow no hizo esta ficha.']);
  assert.match(JSON.stringify(c.log), /de @Referencias listo en Flow \(0 hojas\)/);
});

test('a sheet made in a run of clips is waited for before the pictures that need it, and never made twice for a bad look', async () => {
  const s = studio('ficha-lenta', [printer(3)], { review: true });
  s.paper.slow = true;
  const job = await s.produce();
  assert.deepEqual(s.orders.slice(0, 2).map(itemsOf), [[PRINTER], ['Inicial_3[Printer]']]);
  assert.deepEqual(people(job).slice(-1), ['👤 Fichas de personajes en Flow: 1 de 1.']);
  // … and Gemini has looked at it
  assert.match(textsOf(s, 'REVIEW')[0], /una hoja de referencia histórica de 6 vistas/);
  // the first look did not see it, for its picture was still loading: another one with the same name would have another face
  const t = studio('ficha-que-no-se-vio', [printer(3)], { sheets: [PRINTER] });
  t.paper.misses = 1;
  const other = await t.produce();
  assert.deepEqual(itemsOf(t.orders[0]), ['Inicial_3[Printer]']);
  assert.deepEqual(people(other).slice(-1), ['👤 Fichas de personajes en Flow: 1 de 1.']);
});

test('once a run has looked, the panel says which sheets Flow has, whatever was made in Gemini', async () => {
  const s = studio('panel', [governor(2), printer(3), governor(4)], { sheets: [PRINTER] });
  fs.mkdirSync(path.join(s.folder, '04_Referencias'), { recursive: true });
  fs.writeFileSync(path.join(s.folder, '04_Referencias', `${GOVERNOR}.jpg`), Buffer.from(jpg.split(',')[1], 'base64'));
  const panel = async () => {
    const { json } = await s.call('GET /api/gemini-prod/status', { docId: s.doc.id });
    return { clips: json.clips.map((c: any) => c.sheets), refs: json.refs.filter((r: any) => r.category === 'persona').map((r: any) => [r.tag, r.status, r.hasFile]) };
  };
  await s.call('POST /api/gemini-prod/engine', { docId: s.doc.id, engine: 'FLOW_AUTO' });
  assert.deepEqual((await panel()).clips, [[GOVERNOR], [PRINTER], [GOVERNOR]]);
  s.putVideo(4); // seen already: no sheet is made for him now
  await s.produce();
  assert.deepEqual((await panel()).refs, [[GOVERNOR, 'pending', false], [PRINTER, 'done', true]]);
});

test('when the project cannot be looked at, only the sheets this production made in it are named', async () => {
  const s = studio('sin-mirar', [governor(2), printer(3)], { sheets: [GOVERNOR] });
  await s.produce({ scope: 'refs' });
  assert.deepEqual(s.orders.map(itemsOf), [[PRINTER, '@Nassau_Harbor_1718']]);
  // one that was made in Gemini has its file, and is not in Flow
  const state = path.join(s.dataDir, 'gemini-production', `${s.doc.id}.json`);
  s.paper.lookFails = true;
  const job = await s.produce();
  assert.deepEqual(itemsOf(s.orders[1]), ['Inicial_2[Governor]', 'Inicial_3[Printer]']);
  assert.deepEqual(people(job).slice(-1), ['👤 Fichas de personajes en Flow: 2 de 2.']);

  const t = studio('sin-mirar-gemini', [governor(2), printer(3)]);
  fs.mkdirSync(path.join(t.dataDir, 'gemini-production'), { recursive: true });
  fs.writeFileSync(state.replace(/sin-mirar/g, 'sin-mirar-gemini'), JSON.stringify({ docId: t.doc.id, engine: 'FLOW_AUTO', running: false, phase: 'idle', step: '', clips: {}, log: [], refs: { [GOVERNOR]: { tag: GOVERNOR, status: 'done', file: `${GOVERNOR}.jpg`, updatedAt: 1 }, [PRINTER]: { tag: PRINTER, status: 'done', updatedAt: 1 } } }));
  t.paper.lookFails = true;
  const other = await t.produce();
  assert.deepEqual(itemsOf(t.orders[0]), ['Inicial_2', 'Inicial_3[Printer]']);
  assert.deepEqual(people(other), ['👤 Fichas de personajes en Flow: 1 de 2. No se pudo mirar si están: Colonial Governor 1720 (clips 2): ahí se pide sin ficha y la cara puede cambiar.']);
});

test('Stage 4 in Flow does not make again the sheets that are in the project, whatever its own state says', async () => {
  const s = studio('etapa4', [], { sheets: [GOVERNOR] });
  const job = await s.produce({ scope: 'refs' });
  assert.deepEqual(s.orders.map(itemsOf), [[PRINTER, '@Nassau_Harbor_1718']]);
  assert.deepEqual(refs(job), { [GOVERNOR]: 'done', [PRINTER]: 'done', '@Nassau_Harbor_1718': 'done' });
  assert.match((job.log || []).map((l: any) => l.text || l).join('\n'), /♻️ 1 @Referencia\(s\) ya están en el proyecto de Flow: no se piden otra vez\./);
});

test('a picture that Flow does not make with its sheet is asked for once more without it, and its clip says so for good', async () => {
  const s = studio('rechaza', [HARBOUR, governor(2), printer(3)], { sheets: [GOVERNOR, PRINTER], refuses: (item) => item.includes(`${GOVERNOR} =`) });
  const job = await s.produce();
  assert.deepEqual(s.orders.slice(0, 2).map(itemsOf), [['Inicial_1', 'Inicial_2[Governor]', 'Inicial_3[Printer]'], ['Inicial_2']]);
  assert.doesNotMatch(s.orders[1], /Reference images/);
  assert.match(people(job).join('\n'), /🔁 Flow no hizo 1 imagen\(es\) con la ficha de su personaje \(clips 2\): se piden otra vez sin ella/);
  // its video is there, and the warning stays; the user is told that there is something to decide
  assert.deepEqual([job.clips['2'].video, job.clips['2'].note, job.clips['3'].note], ['done', NO_SHEET_NOTE, '']);
  assert.match(String(job.log.at(-1).text || job.log.at(-1)), /1 con ⚠️ para decidir/);
  // «Rehacer video» keeps that picture, and with it the warning
  const video = await s.produce({ onlyClips: [2], redo: true });
  assert.deepEqual([video.clips['2'].video, video.clips['2'].noSheet, video.clips['2'].note], ['done', true, NO_SHEET_NOTE]);
  assert.match(String(video.log.at(-1).text || video.log.at(-1)), /1 con ⚠️ para decidir/);
  // … also when Flow answers the order with the take it had: that one stays, it is said, and the warning is not lost
  s.paper.sameTake = true;
  const same = await s.produce({ onlyClips: [2], redo: true });
  s.paper.sameTake = false;
  assert.deepEqual([same.clips['2'].video, same.clips['2'].noSheet, same.clips['2'].note], ['error', true, `Flow no hizo otro video: se queda el que había. ${NO_SHEET_NOTE}`]);
  assert.match(String(same.log.at(-1).text || same.log.at(-1)), /Quedan 1 clip\(s\) con ❌ o error, 0 con ⚠️ para decidir/);
  // made again by hand, it is tried with its sheet once more
  s.library.delete('Inicial_2_create_an_image_in_16_9');
  s.paper.refuses = undefined;
  const count = s.orders.length;
  const again = await s.produce({ onlyClips: [2], redo: true, redoImage: true });
  assert.deepEqual(itemsOf(s.orders[count]), ['Inicial_2[Governor]']);
  // (and its clip is another one, made from that picture: nothing is left to say)
  assert.deepEqual([again.clips['2'].video, again.clips['2'].noSheet, again.clips['2'].note], ['done', undefined, '']);
});

test('the pictures of the next batch, sent ahead while the clips are brought, have the same second chance', async () => {
  const clips = Array.from({ length: 12 }, (_, i) => (i === 11 ? governor(12) : { ...HARBOUR, clipNumber: i + 1, imagePrompt: HARBOUR.imagePrompt.replace('Image 1', `Image ${i + 1}`), videoPrompt: HARBOUR.videoPrompt.replace('Clip 1', `Clip ${i + 1}`) }));
  const s = studio('por-delante', clips, { sheets: [GOVERNOR], refuses: (item) => item.includes(`${GOVERNOR} =`) });
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  const pictures = s.orders.map(itemsOf).filter((x) => /^Inicial/.test(x[0]));
  assert.deepEqual(pictures.slice(1), [['Inicial_11', 'Inicial_12[Governor]'], ['Inicial_12']]);
  assert.deepEqual([job.clips['12'].video, job.clips['12'].note], ['done', NO_SHEET_NOTE]);
  // … but Flow is let finish with that order first
  const slow = studio('por-delante-despacio', clips, { sheets: [GOVERNOR] });
  slow.paper.thinksAhead = true;
  const other = await slow.produce();
  assert.deepEqual(slow.orders.map(itemsOf).filter((x) => /^Inicial/.test(x[0])).slice(1), [['Inicial_11', 'Inicial_12[Governor]']]);
  assert.deepEqual([other.clips['12'].video, other.clips['12'].note], ['done', '']);
  // only what Flow lacked went ahead (the picture of 11 was there from a run before), and Flow makes nothing of that order:
  // it is asked for once more as it was, and not blamed on the sheet because the rest of the batch is there
  let times = 0;
  const part = studio('por-delante-solo-una', clips, { sheets: [GOVERNOR], refuses: (item) => /Image Name: Inicial_12_/.test(item) && times++ === 0 });
  part.library.add('Inicial_11_create_an_image_in_16_9');
  const third = await part.produce();
  assert.equal(third.phase, 'done', third.lastError);
  assert.deepEqual(part.orders.map(itemsOf).filter((x) => /^Inicial/.test(x[0])).slice(1), [['Inicial_12[Governor]'], ['Inicial_12[Governor]']]);
  assert.deepEqual([third.clips['12'].video, third.clips['12'].note, third.clips['12'].noSheet], ['done', '', undefined]);
});

const portal = (n: number) => ({
  clipNumber: n, vfxEngine: 'LAB2_BLENDER', portalType: 'GLASS_PASS',
  imagePrompt: `Image ${n}A: Create an image in 16-9 of the 42-year-old printer behind a rain-streaked window, centred, 1720`,
  endImagePrompt: `Image ${n}B: Create an image in 16-9 of the 55-year-old colonial governor alone in a panelled room beyond the glass, 1720`,
});
const turn = (n: number, words: string, side: string) => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of the 55-year-old colonial governor in a navy coat, seen exactly from the FRONT on a round stone terrace, 1720`,
  endImagePrompt: `Image ${n}_END: Create an image in 16-9 of the same man seen from ${side}, the open sea beyond him`,
  videoPrompt: `Clip ${n}: showing a full shot, the camera orbits ${words}, around the governor to the camera's right while he waves his hat`,
});

test('the plates of a portal and the pictures of a turn: each side with its own people, nobody from behind, and the same second chance', async () => {
  const s = studio('portal-y-giros', [portal(7), turn(8, 'a quarter of a circle, 90 degrees', 'his right side in clean profile'), turn(9, 'half a circle, 180 degrees', 'BEHIND')], { sheets: [GOVERNOR, PRINTER] });
  await s.produce();
  const made = s.orders.map(itemsOf);
  assert.deepEqual(made.slice(0, 4), [['PlacaA_7[Printer]', 'PlacaB_7[Governor]'], ['Inicial_8[Governor]', 'Inicial_9[Governor]'], ['Final_8[Governor]', 'Perfil_9[Governor]', 'Final_9'], ['Clip_8', 'Clip_9', 'ClipB_9']]);

  const t = studio('portal-y-giros-no', [portal(7), turn(8, 'a quarter of a circle, 90 degrees', 'his right side in clean profile')], { sheets: [GOVERNOR, PRINTER], refuses: (item) => /^(?:Image 7B|Image 8 )/.test(item) && item.includes('[Reference images') });
  const job = await t.produce();
  assert.deepEqual(t.orders.map(itemsOf).slice(0, 5), [['PlacaA_7[Printer]', 'PlacaB_7[Governor]'], ['PlacaB_7'], ['Inicial_8[Governor]'], ['Inicial_8[Governor]'], ['Inicial_8']]);
  // the scene goes on without its sheet: the ending picture is made from a starting one that does not have that face
  assert.deepEqual(itemsOf(t.orders[5]), ['Final_8']);
  assert.ok(t.library.has('PlacaB_7_create_an_image_in_16_9'));
  assert.match(job.clips['8'].note, /comprueba que la cara sea la misma/);
});

test('an order of which Flow makes nothing is not blamed on the sheets: it is asked for once more as it was', async () => {
  /** `refuses` also knows how many orders there have been */
  const tired = (name: string, clips: any[], refuses: (item: string, nth: number) => boolean): any => {
    const s: any = studio(name, clips, { sheets: [GOVERNOR, PRINTER], refuses: (item) => refuses(item, s.orders.length) });
    return s;
  };
  // only the first time: every picture comes with its sheet, and no clip has anything to say
  const once = tired('se-cae', [HARBOUR, governor(2), printer(3)], (_item, nth) => nth === 1);
  const a = await once.produce();
  assert.deepEqual(once.orders.slice(0, 2).map(itemsOf), Array(2).fill(['Inicial_1', 'Inicial_2[Governor]', 'Inicial_3[Printer]']));
  assert.deepEqual(['1', '2', '3'].map((n) => [a.clips[n].video, a.clips[n].note, a.clips[n].noSheet]), Array(3).fill(['done', '', undefined]));
  assert.match(JSON.stringify(a.log), /🔁 Flow no hizo 3 imagen\(es\) de ese pedido \(clips 1, 2, 3\): se piden otra vez igual/);
  // … and if one of them does not come with its sheet that time either, it is for the sheet
  const both = tired('se-cae-y-rechaza', [HARBOUR, governor(2), printer(3)], (item, nth) => nth === 1 || item.includes(`${GOVERNOR} =`));
  const b = await both.produce();
  assert.deepEqual(both.orders.slice(1, 3).map(itemsOf), [['Inicial_1', 'Inicial_2[Governor]', 'Inicial_3[Printer]'], ['Inicial_2']]);
  assert.deepEqual([b.clips['2'].note, b.clips['3'].note], [NO_SHEET_NOTE, '']);
  // Flow makes no picture at all: they are tried without the sheets too, but the next run starts with them again
  const never = tired('no-hace-nada', [governor(2), printer(3)], (item) => /^(?:Image|REDO) /.test(item));
  const c = await never.produce();
  const asked = ['Inicial_2[Governor]', 'Inicial_3[Printer]'];
  assert.deepEqual(never.orders.slice(0, 3).map(itemsOf), [asked, asked, ['Inicial_2', 'Inicial_3']]);
  assert.deepEqual([c.clips['2'].noSheet, c.clips['3'].noSheet], [undefined, undefined]);
  assert.doesNotMatch(JSON.stringify([c.clips, c.log.at(-1)]), /comprueba que la cara|para decidir/);
});

test('… nor in the plates of a portal, nor in the pictures of a turn', async () => {
  const WALK = 'half a circle, 180 degrees, while he walks along the wharf';
  const kindOf = (order: string) => itemsOf(order)[0].replace(/_.*/, '');
  /** Flow makes nothing of the first order of these pictures */
  const tired = (name: string, clips: any[], first: RegExp): any => {
    const s: any = studio(name, clips, { sheets: [GOVERNOR], refuses: () => first.test(kindOf(s.orders.at(-1))) && s.orders.filter((o: string) => kindOf(o) === kindOf(s.orders.at(-1))).length === 1 });
    return s;
  };
  const window = { ...portal(7), imagePrompt: 'Image 7A: Create an image in 16-9 of a rain-streaked window in an empty street, centred, 1720' };
  const s = tired('se-cae-la-mitad', [window, turn(9, WALK, 'BEHIND')], /Placa|Perfil/);
  const job = await s.produce();
  const plates = ['PlacaA_7', 'PlacaB_7[Governor]'];
  const ends = ['Perfil_9[Governor]', 'Final_9'];
  assert.deepEqual(s.orders.map(itemsOf).slice(0, 5), [plates, plates, ['Inicial_9[Governor]'], ends, ends]);
  assert.deepEqual([job.clips['7'].noSheet, job.clips['9'].noSheet, job.clips['9'].image], [undefined, undefined, 'done']);
  // an order where every picture has a sheet, too: only one that fails twice is tried without it
  const quarter = turn(8, 'a quarter of a circle, 90 degrees', 'his right side in clean profile');
  const first = ['Inicial_8[Governor]'];
  const t = tired('se-cae-la-primera', [quarter], /Inicial/);
  assert.equal((await t.produce()).clips['8'].noSheet, undefined);
  assert.deepEqual(t.orders.map(itemsOf).slice(0, 3), [first, first, ['Final_8[Governor]']]);
  const never: any = studio('ni-la-primera', [quarter], { sheets: [GOVERNOR], refuses: () => true });
  const state = (await never.produce()).clips['8'];
  assert.deepEqual([never.orders.map(itemsOf), state.noSheet, state.note], [[first, first, ['Inicial_8']], undefined, 'Flow no hizo la imagen inicial.']);
});

// ---- Gemini web and Google Vids: the sheets are files that go with the order

/** «IMAGE 02 @Colonial_Governor_1720.jpg»: the orders to Gemini or Vids of one kind, each with its files */
const filesOf = (s: any, kind: string) =>
  s.asked.filter((c: any) => c.prodKind === kind).map((c: any) => c.attachPaths.map((f: string) => path.basename(f).replace(/^(\d+)_Imagen_Inicial_.*/, '$1')));
const textsOf = (s: any, kind: string): string[] => s.asked.filter((c: any) => c.prodKind === kind).map((c: any) => c.prompt);
const WHARF = {
  clipNumber: 4,
  imagePrompt: 'Image 4: Create an image in 16-9 of the wooden wharves of @Nassau_Harbor_1718 at dawn with zero people present',
  videoPrompt: 'Clip 4: a slow dolly along the wharves where a colonial printer from Kingston once landed',
};

test('in Gemini each picture goes with the files of its sheets, named by who they are, and the video too', async () => {
  const two = governor(2);
  two.videoPrompt += ', then a hard cut to a second shot, the 42-year-old printer reads a broadsheet';
  const s = studio('gemini', [HARBOUR, two, WHARF], { engine: 'GEMINI', sheets: [GOVERNOR, PRINTER, '@Nassau_Harbor_1718'] });
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.deepEqual(filesOf(s, 'IMAGE'), [[], [`${GOVERNOR}.jpg`], ['@Nassau_Harbor_1718.jpg']]);
  const [harbour, first, wharf] = textsOf(s, 'IMAGE');
  assert.match(first, /^Attached reference images: image 1 = the 55-year-old colonial governor\. Each of those people is the very same person as in the attached image: the same face, skin tone, hair or wig, beard, age and build/);
  assert.match(first, /draw that person once, inside one single full-frame scene, never a grid and never that background\. .* of the 55-year-old colonial governor beside a wide wooden table/);
  // nobody in them: letter by letter the orders of always
  assert.equal(harbour, 'Create an image in 16-9 of a wide quiet harbour at sunrise with zero people present No tables, chairs or furniture the prompt does not mention. Landscape 16:9 image, photorealistic, no text.');
  assert.equal(wharf, "Attached reference images: image 1 = Nassau Harbor 1718. Keep every person's face, age, hair and costume, and every place's architecture, exactly as in its reference image. Create an image in 16-9 of the wooden wharves of Nassau Harbor 1718 (reference image 1) at dawn with zero people present No tables, chairs or furniture the prompt does not mention. Landscape 16:9 image, photorealistic, no text.");
  // the video: whoever is in its picture and whoever comes in with the second shot; a printer the words only mention is not taken along
  assert.deepEqual(filesOf(s, 'VIDEO'), [['01'], ['02', `${GOVERNOR}.jpg`, `${PRINTER}.jpg`], ['04', '@Nassau_Harbor_1718.jpg']]);
  const [, second, along] = textsOf(s, 'VIDEO');
  assert.match(second, / Images 2, 3 are references of the 55-year-old colonial governor, the 42-year-old printer: those people are the very same ones wherever they appear \(also in a second shot\), with the same face/);
  assert.match(along, /lighting\. Images 2 are references of Nassau Harbor 1718: keep their faces, costumes and architecture identical wherever they appear \(also in a second shot\)\. a slow dolly along the wharves/);
  assert.deepEqual(people(job), ['👤 Fichas de personajes en la carpeta: 1 de 1.']);
});

test('a clip left without its sheet in Flow is no longer so when Gemini makes its picture', async () => {
  const s = studio('de-flow-a-gemini', [governor(2)], { engine: 'GEMINI', sheets: [GOVERNOR] });
  const state = path.join(s.dataDir, 'gemini-production', `${s.doc.id}.json`);
  fs.mkdirSync(path.dirname(state), { recursive: true });
  const left = { n: 2, image: 'pending', video: 'pending', imageAttempts: 1, videoAttempts: 0, updatedAt: 1, noSheet: true, note: NO_SHEET_NOTE };
  fs.writeFileSync(state, JSON.stringify({ docId: s.doc.id, engine: 'FLOW_AUTO', running: false, phase: 'idle', step: '', clips: { 2: left }, log: [], refs: {} }));
  const job = await s.produce();
  assert.deepEqual(filesOf(s, 'IMAGE'), [[`${GOVERNOR}.jpg`]]);
  assert.deepEqual([job.clips['2'].video, job.clips['2'].noSheet, job.clips['2'].note], ['done', undefined, '']);
  assert.match(String(job.log.at(-1).text || job.log.at(-1)), /no queda nada por hacer/);
});

test('what «Rehacer» in Flow left asked of a clip is not owed any more when Gemini makes it, or when it is in the folder', async () => {
  const marks = { redoAsked: true, redoPictures: true, redoReason: 'El muelle se dobla.', redoSent: { redoAsked: true } };
  const left = (s: ReturnType<typeof studio>) => {
    const state = path.join(s.dataDir, 'gemini-production', `${s.doc.id}.json`);
    fs.mkdirSync(path.dirname(state), { recursive: true });
    const clip = { n: 2, image: 'pending', video: 'pending', imageAttempts: 0, videoAttempts: 0, updatedAt: 1, ...marks };
    fs.writeFileSync(state, JSON.stringify({ docId: s.doc.id, engine: 'FLOW_AUTO', running: false, phase: 'idle', step: '', clips: { 2: clip }, log: [], refs: {} }));
  };
  const still = (job: any) => Object.keys(marks).filter((k) => job.clips['2'][k] !== undefined);
  // made by Gemini
  const g = studio('marcas-gemini', [governor(2)], { engine: 'GEMINI', sheets: [GOVERNOR] });
  left(g);
  const made = await g.produce();
  assert.deepEqual([made.clips['2'].video, still(made)], ['done', []]);
  // put in the folder by hand: Flow is asked for nothing, and no run after this one deletes anything
  const f = studio('marcas-carpeta', [governor(2)], { sheets: [GOVERNOR] });
  left(f);
  f.putVideo(2);
  const there = await f.produce();
  assert.deepEqual([there.clips['2'].video, still(there), f.orders], ['done', [], []]);
});

test('a picture that Gemini does not make with the sheet is made without it, and its clip says so', async () => {
  // the thirty seconds between two tries go by at once
  const [timer, now] = [globalThis.setTimeout, Date.now];
  let ahead = 0;
  Date.now = () => now() + ahead;
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => timer(ms === 1000 ? () => ((ahead += 30_000), fn(...a)) : fn, ms === 1000 ? 1 : ms);
  try {
    const s = studio('gemini-rechaza', [HARBOUR, governor(2)], { engine: 'GEMINI', sheets: [GOVERNOR], review: true, geminiRefuses: (cmd) => cmd.prodKind === 'IMAGE' && cmd.attachPaths.length > 0 });
    const job = await s.produce();
    assert.deepEqual(filesOf(s, 'IMAGE'), [[], [`${GOVERNOR}.jpg`], [`${GOVERNOR}.jpg`], []]);
    assert.match(people(job).join('\n'), /🔁 Clip 2: su imagen no sale con la ficha del personaje; se pide sin ella/);
    // nor is it compared with the sheet, nor its video asked for with another face
    assert.deepEqual(textsOf(s, 'REVIEW').filter((t) => /ESA misma persona/.test(t)), []);
    assert.deepEqual(filesOf(s, 'VIDEO').at(-1), ['02']);
    assert.deepEqual([job.clips['2'].video, job.clips['2'].note], ['done', NO_SHEET_NOTE]);
    assert.match(String(job.log.at(-1).text || job.log.at(-1)), /1 con ⚠️ para decidir/);
    // the same when its prompt names the character by its @Tag: without the sheet is without it, in the picture, the review and the video
    const tagged = studio('gemini-rechaza-con-etiqueta', [clip(2, `the 55-year-old colonial governor ${GOVERNOR}`)], { engine: 'GEMINI', sheets: [GOVERNOR], review: true, geminiRefuses: (cmd) => cmd.prodKind === 'IMAGE' && cmd.attachPaths.length > 0 });
    const t = await tagged.produce();
    assert.deepEqual(filesOf(tagged, 'IMAGE'), [[`${GOVERNOR}.jpg`], [`${GOVERNOR}.jpg`], []]);
    assert.deepEqual(textsOf(tagged, 'REVIEW').filter((x) => /ESA misma persona/.test(x)), []);
    assert.deepEqual(filesOf(tagged, 'VIDEO').at(-1), ['02']);
    assert.deepEqual([t.clips['2'].video, t.clips['2'].note], ['done', NO_SHEET_NOTE]);
    // not even without it: it was not for the sheet
    const never = studio('gemini-no-hace-nada', [governor(2)], { engine: 'GEMINI', sheets: [GOVERNOR], geminiRefuses: (cmd) => cmd.prodKind === 'IMAGE' });
    assert.equal((await never.produce()).clips['2'].noSheet, undefined);
  } finally {
    Object.assign(globalThis, { setTimeout: timer });
    Date.now = now;
  }
});

test('in Vids the sheets go with the picture, and the video starts from that picture alone', async () => {
  const s = studio('vids', [governor(2)], { engine: 'VIDS', sheets: [GOVERNOR] });
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  assert.deepEqual([filesOf(s, 'IMAGE'), filesOf(s, 'VIDS'), filesOf(s, 'VIDEO')], [[[`${GOVERNOR}.jpg`]], [['02']], []]);
});

test('in Gemini the sheet of a character nobody has seen yet is made first, as a sheet; the ones of clips already made are not', async () => {
  const s = studio('gemini-faltan', [governor(2), printer(3), governor(4)], { engine: 'GEMINI' });
  s.putVideo(4);
  const job = await s.produce();
  assert.deepEqual(filesOf(s, 'IMAGE'), [[], [], [`${PRINTER}.jpg`]]);
  const [made, second] = textsOf(s, 'IMAGE');
  assert.match(made, /6-view character reference sheet .* Portrait reference of this one person alone, the six views in one single picture, always the same face, on a plain smooth neutral grey studio background: no furniture/);
  assert.equal(second, 'Create an image in 16-9 of the 55-year-old colonial governor beside a wide wooden table in a quiet colonial room at noon in 1720 No tables, chairs or furniture the prompt does not mention. Landscape 16:9 image, photorealistic, no text.');
  assert.deepEqual(people(job), [
    '👤 Faltan las fichas de Kingston Colonial Printer 1721, que todavía no salen en ningún clip: se crean antes…',
    '👤 Fichas de personajes en la carpeta: 1 de 2. No están: Colonial Governor 1720 (clips 2): ahí se pide sin ficha y la cara puede cambiar.',
  ]);
  assert.deepEqual(refs(job), { [PRINTER]: 'done' });
});

// ---- the review of the pictures

/** The reviews of pictures: the files of each one, and its text */
const reviewsOf = (s: any) =>
  s.asked
    .filter((c: any) => c.prodKind === 'REVIEW' && !c.preAnimate && !/^Revisa el video/.test(c.prompt))
    .map((c: any) => ({ files: c.attachPaths.map((f: string) => path.basename(f, '.jpg').replace(/^(\d+)_Imagen_Inicial_.*/, '$1')), text: c.prompt }));

test('Gemini reviews each picture of Flow next to the sheets it was made with, brought once and deleted at the end', async () => {
  const s = studio('revisa', [HARBOUR, governor(2), governor(3), portal(7), turn(8, 'a quarter of a circle, 90 degrees', 'his right side in clean profile')], { sheets: [GOVERNOR, PRINTER], review: true });
  const job = await s.produce();
  const [G, P] = ['ficha_Colonial_Governor_1720', 'ficha_Kingston_Colonial_Printer_1721'];
  const seen = reviewsOf(s);
  assert.deepEqual(seen.map((r: any) => r.files), [['init_1_r0'], ['init_2_r0', G], ['init_3_r0', G], ['placaA_7_r0', P], ['placaB_7_r0', G], [...seen[5].files.slice(0, 2), G]]);
  assert.doesNotMatch(seen[0].text, /referencia/);
  assert.match(seen[1].text, /Adjuntos, en este orden: la imagen inicial y las imágenes de referencia de: 2 = the 55-year-old colonial governor\./);
  assert.match(seen[1].text, /5\) Cada persona que tiene imagen de referencia es ESA misma persona: la misma cara, .* Si parece otra, es un ❌\. La ropa y lo que lleva son los del prompt/);
  // over the shoulder, or only the hands: there is no face to compare, and that is no reason to make the picture again
  assert.match(seen[1].text, /Si el prompt no pide que se le vea la cara \(solo sus manos, de espaldas, .*\), compara lo que se vea de esa persona: que no se le vea la cara no es un fallo\./);
  assert.match(seen[5].text, /2 = el último; 3 = la ficha de the 55-year-old colonial governor\./);
  assert.deepEqual(s.brought.filter((n) => n.startsWith('@')), [GOVERNOR, PRINTER]);
  const left = path.join(s.dataDir, 'gemini-production', 'flow-tmp', s.doc.id);
  assert.deepEqual(fs.readdirSync(left).filter((f) => f.startsWith('ficha_')), []);
  assert.deepEqual(people(job), ['👤 Fichas de personajes en Flow: 2 de 2.']);

  // with the check of the pictures turned off (by its file, without a restart), no sheet is brought for nothing
  const off = studio('revisa-apagada', [governor(2), turn(8, 'a quarter of a circle, 90 degrees', 'his right side in clean profile')], { sheets: [GOVERNOR], review: true });
  fs.mkdirSync(path.join(off.dataDir, 'gemini-production'), { recursive: true });
  fs.writeFileSync(path.join(off.dataDir, 'gemini-production', 'revision-imagen-apagada'), '');
  await off.produce();
  assert.deepEqual([reviewsOf(off), off.brought.filter((n) => n.startsWith('@'))], [[], []]);
});

test('a picture made without its sheet is not compared with it, nor one whose sheet did not come from Flow', async () => {
  const s = studio('revisa-sin', [governor(2), printer(3)], { sheets: [GOVERNOR, PRINTER], review: true, refuses: (item) => item.includes(`${GOVERNOR} =`) });
  await s.produce();
  assert.deepEqual(reviewsOf(s).map((r: any) => r.files), [['init_2_r0'], ['init_3_r0', 'ficha_Kingston_Colonial_Printer_1721']]);
  const t = studio('no-llega', [governor(2), governor(3)], { sheets: [GOVERNOR], review: true });
  t.paper.bringsSheets = false;
  const job = await t.produce();
  assert.deepEqual(reviewsOf(t).map((r: any) => r.files), [['init_2_r0'], ['init_3_r0']]);
  assert.deepEqual(people(job), ['👤 Fichas de personajes en Flow: 1 de 1.', '⚠️ No se pudo traer de Flow la ficha de Colonial Governor 1720: Gemini revisa sus imágenes sin compararlas con ella.']);
});

test('in Gemini too, and the Tráiler 3 goes on looking at the clothes', async () => {
  const s = studio('gemini-revisa', [governor(2), WHARF], { engine: 'GEMINI', sheets: [GOVERNOR, '@Nassau_Harbor_1718'], review: true });
  await s.produce();
  const [man, wharf] = reviewsOf(s);
  assert.deepEqual([man.files, wharf.files], [['02', GOVERNOR], ['04', '@Nassau_Harbor_1718']]);
  assert.match(man.text, /2 = the 55-year-old colonial governor\..*es ESA misma persona/);
  const always = 'Cada persona, objeto o lugar que tiene imagen de referencia se parece a ella: cara, edad, pelo, ropa y complexión de las personas; forma y detalles de los objetos; arquitectura de los lugares.';
  assert.ok(wharf.text.includes('2 = Nassau Harbor 1718.') && wharf.text.includes(always) && !wharf.text.includes('ESA misma'));
  const trailer = imageReviewPrompt({ what: 'x', imagePrompt: 'a', videoPrompt: 'b', refNames: ['las manos, los brazos, las mangas y la ropa de la persona que mira'] });
  assert.ok(trailer.includes(`5) ${always} 6) Manos con cinco dedos`) && !trailer.includes('ESA misma'));
});
