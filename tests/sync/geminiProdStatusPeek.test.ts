// 12/22/2026: the status of a production (asked for every 4 seconds by its panel) reads its documentary without
// copying it. What it reads is the store's own frozen object: this proves the answer is the same as with a full read
// and that nothing is written to the documentary (a write to a frozen object throws in this module).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerGeminiProductionRoutes } from '../../server/geminiProduction.ts';

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as any)) deepFreeze(v);
  }
  return o;
}

function fakeApp() {
  const routes = new Map<string, (req: any, res: any) => any>();
  const add = (m: string) => (p: string, ...h: any[]) => routes.set(`${m} ${p}`, h[h.length - 1]);
  return { routes, get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE'), use: () => {} };
}

async function call(handler: (req: any, res: any) => any, req: any) {
  let status = 200;
  let body: any;
  const res = {
    status(n: number) {
      status = n;
      return res;
    },
    json(b: any) {
      body = b;
      return res;
    },
  };
  await handler(req, res);
  return { status, body };
}

function setUp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gprod-peek-'));
  const folder = path.join(root, 'Video Prueba');
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  fs.mkdirSync(path.join(folder, '04_Referencias'), { recursive: true });
  fs.writeFileSync(path.join(folder, '05_Clips_Video', '02_Clip_Flow_1080p_a_harbour.mp4'), 'video');
  const doc = {
    id: 'doc-prueba',
    title: 'Video Prueba',
    topic: 'prueba',
    downloadFolderPath: folder,
    // out of order on purpose: the status sorts a copy, never the documentary's own list
    clips: [
      { id: 'c3', clipNumber: 3, isStaticBroll: true, brollOrigin: 'archive', archiveStatus: 'found' },
      { id: 'c1', clipNumber: 1, videoPrompt: 'a quay at dawn' },
      { id: 'c2', clipNumber: 2, videoPrompt: 'a harbour' },
      { id: 'c0', clipNumber: 0 },
    ],
    references: [{ tag: '@Capitán', category: 'person' }, { tag: '' }],
  };
  return { root, folder, doc };
}

test('gprodStatus.readsItsDocumentaryWithoutCopyingOrChangingIt', async () => {
  const { root, folder, doc } = setUp();
  const frozen = deepFreeze(JSON.parse(JSON.stringify(doc)));
  const before = JSON.stringify(frozen);
  let fullReads = 0;
  let peeks = 0;
  const depsBase = {
    port: 0,
    resolveDocFolder: () => folder,
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    extensionSeenAgoMs: () => null,
    ffmpegPath: () => 'ffmpeg',
  };
  // as the server registers it now: the frozen object for reading
  const appPeek = fakeApp();
  const withPeek: any = registerGeminiProductionRoutes(appPeek, {
    ...depsBase,
    dataDir: path.join(root, 'store-a'),
    readDocumentaries: () => {
      fullReads++;
      return [JSON.parse(JSON.stringify(doc))];
    },
    peekDocumentary: (id: string) => {
      peeks++;
      return id === frozen.id ? frozen : null;
    },
  } as any);
  // as before this change: every status read the whole list
  const appFull = fakeApp();
  registerGeminiProductionRoutes(appFull, {
    ...depsBase,
    dataDir: path.join(root, 'store-b'),
    readDocumentaries: () => [JSON.parse(JSON.stringify(doc))],
  } as any);

  const a = await call(appPeek.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  const b = await call(appFull.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  assert.equal(a.status, 200);
  assert.equal(a.body.ok, true);
  assert.deepEqual(a.body, b.body, 'the same answer as with the full read');
  // what the panel shows: the clips in order, the one whose video is in the folder, the reference
  assert.deepEqual(a.body.clips.map((c: any) => c.n), [1, 2, 3]);
  assert.equal(a.body.clips[1].hasVideo, true);
  assert.equal(a.body.clips[2].archive, true);
  assert.equal(a.body.refs.length, 1);
  assert.equal(a.body.folderFound, true);
  // not one full read for a status, and the documentary untouched (its clips still in its own order)
  assert.equal(fullReads, 0, 'the 25 documentaries are not parsed to look at one');
  assert.ok(peeks >= 1);
  assert.equal(JSON.stringify(frozen), before);
  assert.deepEqual(frozen.clips.map((c: any) => c.clipNumber), [3, 1, 2, 0]);
  // a documentary that does not exist: the same answer either way, and still no full read
  const none = await call(appPeek.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-otro' } });
  assert.equal(none.body.ok, true);
  assert.deepEqual(none.body.clips, []);
  assert.equal(fullReads, 0);
  // nothing is running in a module that was only asked for its status
  assert.equal(withPeek.anyRunning(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('gprodIdle.theProductionSaysWhenItStops', async () => {
  // the push to GitHub held back while a production runs goes out when it stops: the module must say so, whatever
  // way the job ends (here its folder is not on this Mac, so it ends at once with an error)
  const { root, doc } = setUp();
  let idle = 0;
  const app = fakeApp();
  const mod: any = registerGeminiProductionRoutes(app, {
    dataDir: path.join(root, 'store-c'),
    port: 0,
    readDocumentaries: () => [JSON.parse(JSON.stringify(doc))],
    peekDocumentary: (id: string) => (id === doc.id ? deepFreeze(JSON.parse(JSON.stringify(doc))) : null),
    resolveDocFolder: () => path.join(root, 'no-such-folder'),
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    extensionSeenAgoMs: () => null,
    ffmpegPath: () => 'ffmpeg',
    onProductionIdle: () => {
      idle++;
    },
  } as any);
  assert.equal(mod.anyRunning(), false);
  const engine = await call(app.routes.get('POST /api/gemini-prod/engine')!, { body: { docId: 'doc-prueba', engine: 'GEMINI' } });
  assert.equal(engine.status, 200);
  assert.equal(idle, 0, 'looking at a production or choosing its engine is not a production stopping');
  // the answer of «start» is written while the job runs (it ends a moment later, on its own)
  let answer: any;
  let runningAtAnswer: boolean | null = null;
  const res: any = {
    status: () => res,
    json: (body: any) => {
      answer = body;
      runningAtAnswer = mod.anyRunning();
      return res;
    },
  };
  app.routes.get('POST /api/gemini-prod/start')!({ body: { docId: 'doc-prueba', scope: 'clips' } }, res);
  assert.equal(answer?.running, true);
  assert.equal(runningAtAnswer, true, 'running: the pushes are spaced out from here');
  assert.equal(idle, 0);
  for (let i = 0; i < 80 && idle === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(idle, 1, 'said once, when the job ended');
  assert.equal(mod.anyRunning(), false, 'and by then nothing is running');
  const after = await call(app.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  assert.equal(after.body.running, false);
  assert.equal(after.body.phase, 'error');
  fs.rmSync(root, { recursive: true, force: true });
});

test('gprodStatus.theServerGivesItsOwnReadOnlyCopy', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  assert.match(src, /peekDocumentary: \(docId: string\) => liveDocs\.peekAll\(\)\.find\(\(d: any\) => d && d\.id === docId\) \|\| null,/);
  const mod = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/geminiProduction.ts'), 'utf8');
  // the status and the two "does it exist" checks read without copying; the job itself still gets its own copy
  assert.match(mod, /const summary = \(job: ProdJob\) => \{\s*const doc = peekDoc\(job\.docId\);/);
  assert.match(mod, /async function runJob\([\s\S]{0,220}const doc = findDoc\(job\.docId\);/);
  assert.match(mod, /if \(!anyRunning\(\)\) deps\.onProductionIdle\?\.\(\);/);
});
