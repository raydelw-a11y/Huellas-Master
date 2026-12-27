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

/** The same object behind a watcher that writes down every attempt to change it, at any depth. */
function watchWrites<T extends object>(o: T, writes: string[], at = 'doc'): T {
  return new Proxy(o, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      return v && typeof v === 'object' ? watchWrites(v as any, writes, `${at}.${String(k)}`) : v;
    },
    set(t, k, v, r) {
      writes.push(`set ${at}.${String(k)}`);
      return Reflect.set(t, k, v, r);
    },
    deleteProperty(t, k) {
      writes.push(`delete ${at}.${String(k)}`);
      return Reflect.deleteProperty(t, k);
    },
    defineProperty(t, k, d) {
      writes.push(`define ${at}.${String(k)}`);
      return Reflect.defineProperty(t, k, d);
    },
  });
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
    // like the server's: the folder comes out of the documentary's own fields
    resolveDocFolder: (d: any) => String(d?.downloadFolderPath || ''),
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

  // and with a documentary that writes down every attempt to change it (this one would not throw: it would tell)
  const writes: string[] = [];
  const watched = watchWrites(JSON.parse(JSON.stringify(doc)), writes);
  const appWatched = fakeApp();
  registerGeminiProductionRoutes(appWatched, {
    ...depsBase,
    dataDir: path.join(root, 'store-w'),
    readDocumentaries: () => {
      fullReads++;
      return [JSON.parse(JSON.stringify(doc))];
    },
    peekDocumentary: (id: string) => (id === doc.id ? watched : null),
  } as any);

  const a = await call(appPeek.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  const b = await call(appFull.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  const c = await call(appWatched.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  assert.deepEqual(c.body, b.body);
  assert.deepEqual(writes, [], 'the status never tries to change the documentary it was lent');
  assert.equal(a.status, 200);
  assert.equal(a.body.ok, true);
  assert.deepEqual(a.body, b.body, 'the same answer as with the full read');
  // what the panel shows: the clips in order, the one whose video is in the folder, the reference
  assert.deepEqual(a.body.clips.map((c: any) => c.n), [1, 2, 3]);
  assert.equal(a.body.clips[1].hasVideo, true);
  assert.equal(a.body.clips[2].archive, true);
  assert.equal(a.body.refs.length, 1);
  assert.equal(a.body.folderFound, true);
  // not one full read for a status (the frozen documentary would have thrown on a write: the answer above is whole)
  assert.equal(fullReads, 0, 'the 25 documentaries are not parsed to look at one');
  assert.ok(peeks >= 1);
  assert.equal(JSON.stringify(frozen), before);
  // a documentary that does not exist: the same answer either way, and still no full read
  const none = await call(appPeek.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-otro' } });
  assert.equal(none.body.ok, true);
  assert.deepEqual(none.body.clips, []);
  assert.equal(fullReads, 0);
  // nothing is running in a module that was only asked for its status
  assert.equal(withPeek.anyRunning(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('gprodStatus.saysTheSheetsOfEachClipAndReadsThemOncePerVersion', async () => {
  // 12/24/2026: the characters' sheets that the pictures of each clip are made with
  const { root, folder } = setUp();
  let reads = 0;
  /** A version of the documentary, frozen, that counts how many times the words of its first picture are read. */
  const version = (words: string) => {
    const first = { clipNumber: 1, videoPrompt: 'he signs the order' };
    Object.defineProperty(first, 'imagePrompt', { enumerable: true, get: () => (reads++, words) });
    return deepFreeze({
      id: 'doc-prueba',
      downloadFolderPath: folder,
      clips: [first, { clipNumber: 2, imagePrompt: 'Image 2: an empty quay at dawn with zero people present' }],
      references: [
        {
          tag: '@Colonial_Governor_1720',
          category: 'persona',
          prompt: 'Create an image structured as a 6-view character reference sheet, depicting a 55-year-old white English-born male colonial governor, fair skin, against a clean neutral studio background.',
        },
      ],
    });
  };
  let lent = version('Image 1: the 55-year-old colonial governor at his desk');
  const app = fakeApp();
  registerGeminiProductionRoutes(app, {
    dataDir: path.join(root, 'store-f'),
    port: 0,
    readDocumentaries: () => assert.fail('the whole list is not read for a status'),
    peekDocumentary: () => lent,
    resolveDocFolder: (d: any) => d.downloadFolderPath,
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    extensionSeenAgoMs: () => null,
    ffmpegPath: () => 'ffmpeg',
  } as any);
  const sheets = async () => (await call(app.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } })).body.clips.map((c: any) => c.sheets);
  assert.deepEqual(await sheets(), [['@Colonial_Governor_1720'], undefined]);
  const once = reads;
  assert.ok(once > 0);
  assert.deepEqual(await sheets(), [['@Colonial_Governor_1720'], undefined]);
  assert.equal(reads, once, 'asked again every 4 seconds, the prompts are not read again');
  // the store lends another object after a change
  lent = version('Image 1: a 42-year-old printer at his press');
  assert.deepEqual(await sheets(), [undefined, undefined]);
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

test('gprodIdle.aJobThatFinishesReadsItsFolderThroughTheLentDocumentary', async () => {
  // nothing left to make: the job ends well, and its last look at the folder uses the documentary lent for reading
  const { root, folder } = setUp();
  const doc = { id: 'doc-prueba', title: 'Video Prueba', topic: 'prueba', downloadFolderPath: folder, clips: [], references: [] };
  const writes: string[] = [];
  const watched = watchWrites(JSON.parse(JSON.stringify(doc)), writes);
  let idle = 0;
  let peeks = 0;
  const app = fakeApp();
  const mod: any = registerGeminiProductionRoutes(app, {
    dataDir: path.join(root, 'store-d'),
    port: 0,
    readDocumentaries: () => [JSON.parse(JSON.stringify(doc))],
    peekDocumentary: (id: string) => {
      peeks++;
      return id === doc.id ? watched : null;
    },
    resolveDocFolder: (d: any) => String(d?.downloadFolderPath || ''),
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    extensionSeenAgoMs: () => 1000,
    ffmpegPath: () => 'ffmpeg',
    onProductionIdle: () => {
      idle++;
    },
  } as any);
  await call(app.routes.get('POST /api/gemini-prod/engine')!, { body: { docId: 'doc-prueba', engine: 'GEMINI' } });
  const res: any = { status: () => res, json: () => res };
  app.routes.get('POST /api/gemini-prod/start')!({ body: { docId: 'doc-prueba', scope: 'clips', review: false } }, res);
  for (let i = 0; i < 200 && idle === 0; i++) await new Promise((r) => setTimeout(r, 25));
  const after = await call(app.routes.get('GET /api/gemini-prod/status')!, { query: { docId: 'doc-prueba' } });
  assert.equal(after.body.phase, 'done', after.body.lastError || after.body.step);
  assert.equal(idle, 1);
  assert.equal(mod.anyRunning(), false);
  assert.ok(peeks >= 2, 'the end of the job and the status both read the lent documentary');
  assert.deepEqual(writes, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('gprodStatus.theServerGivesItsOwnReadOnlyCopy', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  // one documentary by its id, frozen, no copy; a deleted one or one that cannot be read is null, as in the full read
  assert.match(src, /peekDocumentary: \(docId: string\) => liveDocs\.getDoc\(docId\)\?\.doc \?\? null,/);
  const mod = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/geminiProduction.ts'), 'utf8');
  // the status, the job's last look at its folder, the review of a loose MP4 (review-file)
  // and readLivePreAnimate (pre-animate fingerprint check) read without copying; everything else still gets its own copy
  assert.match(mod, /const summary = \(job: ProdJob\) => \{\s*const doc = peekDoc\(job\.docId\);/);
  assert.equal(mod.split('peekDoc(').length - 1, 4, 'four readers of the lent documentary, no more');
  const readLiveMatch = mod.match(/const readLivePreAnimate = \([\s\S]*?return clipPreAnimateFingerprint\(clipsDir, files, latestClip\);\s*\};/);
  assert.ok(readLiveMatch, 'readLivePreAnimate exists');
  const readLiveBody = readLiveMatch[0];
  assert.match(readLiveBody, /const liveDoc = peekDoc\(job\.docId\);/);
  assert.doesNotMatch(
    readLiveBody,
    /\b(?:liveDoc|found|latestClip)(?:\s*(?:\?\.|\.)\s*\w+|\s*\[[^\]]*\])+\s*(?:[+\-*/%&|^]?=(?![=>])|\+\+|--)/,
    'readLivePreAnimate never assigns onto liveDoc or its clip'
  );
  assert.doesNotMatch(
    readLiveBody,
    /\bdelete\s+(?:liveDoc|found|latestClip)\b|\bObject\.assign\(\s*(?:liveDoc|found|latestClip)\b|\b(?:liveDoc|found|latestClip)(?:\?\.|\.)clips(?:\?\.|\.)(?:push|pop|shift|unshift|splice|sort|reverse)\s*\(/,
    'readLivePreAnimate never mutates liveDoc or its clip'
  );
  assert.match(mod, /if \(!docId \|\| !findDoc\(docId\)\) return res\.status\(404\)/);
  assert.match(mod, /async function runJob\([\s\S]{0,220}const doc = findDoc\(job\.docId\);/);
  assert.match(mod, /if \(!anyRunning\(\)\) deps\.onProductionIdle\?\.\(\);/);
});
