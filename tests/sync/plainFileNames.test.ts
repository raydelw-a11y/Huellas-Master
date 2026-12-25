// 12/25/2026: the name of a clip, a song or a thumbnail a route receives is one plain name of the documentary's folder
// (isPlainFileName, server/docFolderWrites.ts). The routes are run here as they are written in server.ts, on folders
// made for the test, with everything else they use replaced: no server is started and nothing real is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import { describeFolderWriteRefusal, isPlainFileName, makeDocFolderWriteCheck } from '../../server/docFolderWrites';
import { makeFolderConfiner } from '../../server/docFolderConfine';

const SERVER = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');

/** Names as the app, Flow, Gemini, CapCut and the user write them. */
const REAL_NAMES = [
  '01_El_muelle_de_la_despedida_4K.mp4',
  '07_Create_an_image_in_16_9_Broll_4K.mp4',
  '00_Intro_Huellas_de_la_Humanidad_8K.mp4',
  '78._Clip final (2).mp4',
  'Clip 7, toma 3 [definitiva].mp4',
  'Reel #1 — el día cero.mp4',
  'Año 1715, la niña y el señor Muñoz.mp4'.normalize('NFC'),
  'Año 1715, la niña y el señor Muñoz.mp4'.normalize('NFD'),
  "O'Brien & Co.mp4",
  'Oʼahu 1941.mp4',
  'Versión... casi final.v2.mp4',
  '..raro.mp4',
  '_sin_clip_video.mp4',
  '¿Quién fue? 100% real.mp4',
];
/** What is not one name of the folder. */
const OTHER_NAMES = ['.', '..', '../x.mp4', '../../Otro/05_Clips_Video/01_x.mp4', '/x.mp4', '05_Clips_Video/01_x.mp4', './01_x.mp4', '01_x.mp4/', 'x\0.mp4'];

/** The code of a route (or of a function) of server.ts, as JavaScript. */
function codeOf(head: string, end: string): string {
  const i = SERVER.indexOf(head);
  assert.ok(i !== -1 && SERVER.indexOf(head, i + 1) === -1, `una sola vez: ${head}`);
  const j = SERVER.indexOf(end, i);
  assert.ok(j !== -1, head);
  return SERVER.slice(i, j + end.length);
}
const toJs = (code: string) => transformSync(code, { loader: 'ts', target: 'node20' }).code;
const run = (code: string, deps: Record<string, unknown>, result = '') => new Function('deps', `with (deps) {\n${code}\n${result}}`)(deps);

interface Answer {
  status: number;
  body: any;
}
type Handler = (req: { body?: any; query?: any }) => Promise<Answer>;

/** The handler of a route of server.ts, with what it uses given by the test. */
function routeOf(head: string, deps: Record<string, unknown>): Handler {
  let handler: any = null;
  const take = (_path: string, ...handlers: any[]) => {
    handler = handlers[handlers.length - 1];
  };
  const own = ['function refuseFolderWrite(', 'function exportClipFileName('].map((f) => codeOf(f, '\n}\n')).join('\n');
  run(toJs(`${own}\n${codeOf(head, '\n});\n')}`), {
    app: { get: take, post: take },
    fs,
    path,
    os,
    URL,
    describeFolderWriteRefusal,
    isPlainFileName,
    refusedInTestMode: () => false,
    console: { ...console, warn: () => {}, error: () => {}, log: () => {} },
    ...deps,
  });
  return async (req) => {
    const out: Answer = { status: 200, body: undefined };
    const res: any = {
      status: (n: number) => ((out.status = n), res),
      json: (b: any) => ((out.body = b), res),
      setHeader: () => res,
    };
    await handler({ body: {}, query: {}, ...req }, res);
    return out;
  };
}

/** Said by the first thing a route asks for once it has found its file. */
const FOUND = 'archivo encontrado';
const found = () => {
  throw new Error(FOUND);
};

function makeDoc() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-nombres-')));
  const youtube = path.join(base, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTube');
  const videos = path.join(youtube, 'Huellas de la Humanidad', 'Videos');
  const doc = path.join(videos, 'Video 77 — La Penicilina');
  const other = path.join(videos, 'Otro');
  for (const d of [doc, other]) for (const s of ['01_Guion_y_SEO', '02_Audio', '03_Miniaturas', '05_Clips_Video', '06_Video_Final']) fs.mkdirSync(path.join(d, s), { recursive: true });
  const clips = path.join(doc, '05_Clips_Video');
  for (const n of REAL_NAMES) fs.writeFileSync(path.join(clips, n), `VIDEO ${n}`);
  fs.writeFileSync(path.join(other, '05_Clips_Video', '01_x.mp4'), 'DE OTRO');
  fs.writeFileSync(path.join(doc, 'x.mp4'), 'SUELTO');
  const docFolderWrites = makeDocFolderWriteCheck({ roots: [youtube] });
  const deps = {
    docFolderWrites,
    confineDocFolder: makeFolderConfiner({ resolve: docFolderWrites.resolve, why: docFolderWrites.why, ttlMs: 0 }),
    resolveLocalDocumentaryFolder: () => doc,
    clipFilesAreNotNumbered: () => true,
    getFfmpegPath: found,
  };
  return { base, videos, doc, other, clips, deps, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}
/** Every file under a folder with what it holds, to see that nothing changed. */
const treeOf = (dir: string): string[] =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .map((f) => (fs.statSync(path.join(dir, f)).isFile() ? `${f} = ${fs.readFileSync(path.join(dir, f), 'utf8')}` : f));

test('plainFileNames.theNamesInUseArePlainAndTheRestAreNot', () => {
  for (const n of REAL_NAMES) {
    assert.equal(isPlainFileName(n), true, n);
    assert.equal(path.dirname(path.join('/doc/05_Clips_Video', n)), '/doc/05_Clips_Video', n);
  }
  for (const n of ['', ...OTHER_NAMES]) assert.equal(isPlainFileName(n), false, JSON.stringify(n));
});

test('plainFileNames.theExportTakesOnlyPlainNames', async () => {
  const t = makeDoc();
  try {
    const route = routeOf("app.post('/api/editor/render-ffmpeg'", {
      ...t.deps,
      exportChildPriority: null,
      isInternalRenderRequest: () => false,
      viralRenderLane: {},
      userRenderLane: { state: { running: false } },
    });
    const ask = (clips: any) => route({ body: { folderPath: t.doc, clips } });
    // the names in use get past the check, to the question about captions, Intro and Outro (428: nothing has started)
    assert.equal((await ask(REAL_NAMES.map((fileName, i) => ({ fileName, clipNumber: i + 1 })))).status, 428);
    // …and so does a clip without a name (the usual one for its number), an empty list, or none
    for (const clips of [[{ clipNumber: 3 }, {}, { fileName: '', clipNumber: 0 }], [], undefined]) assert.equal((await ask(clips)).status, 428);
    for (const n of OTHER_NAMES) {
      const r = await ask([{ fileName: REAL_NAMES[0], clipNumber: 1 }, { fileName: n, clipNumber: 2 }]);
      assert.equal(r.status, 403, JSON.stringify(n));
      assert.equal(r.body.reason, 'nombre de archivo no válido');
    }
    // the name made from the number is judged as well
    assert.equal((await ask([{ clipNumber: 'a/b' }])).status, 403);
    // the export looks for the very name that was judged
    assert.match(codeOf("app.post('/api/editor/render-ffmpeg'", '\n});\n'), /const c = clips\[i\];\s*const fileName = exportClipFileName\(c, i\);/);
  } finally {
    t.done();
  }
});

test('plainFileNames.aClipIsFoundByItsPlainName', async () => {
  const t = makeDoc();
  try {
    const heads: Array<[string, Record<string, unknown>]> = [
      ["app.post('/api/video/optical-flow'", { ensureOpticalFlowSourceOnDisk: found }],
      ["app.post('/api/flow/separate-clip-vocals'", {}],
      ["app.post('/api/flow/separate-clip-music'", {}],
      ["app.post('/api/flow/isolate-clip-foley'", {}],
      ["app.post('/api/flow/repair-choppy-zoom'", {}],
    ];
    for (const [head, more] of heads) {
      const route = routeOf(head, { ...t.deps, ...more });
      for (const fileName of REAL_NAMES) {
        const r = await route({ body: { fileName, clipNumber: 7 } });
        assert.deepEqual([r.status, r.body.error], [500, FOUND], `${head} ${fileName}`);
      }
      // no name, or a name that is not there: «no se encontró», as always
      for (const fileName of [undefined, '', 'no_existe.mp4', '.', '..', 'x\0.mp4']) {
        const r = await route({ body: { fileName, clipNumber: 7 } });
        const refused = head.includes('repair-choppy-zoom') && ['.', '..', 'x\0.mp4'].includes(String(fileName));
        assert.equal(r.status, refused ? 403 : 404, `${head} ${JSON.stringify(fileName)}`);
      }
    }
    // the repair writes over the file it finds: anything but a plain name is refused, and nothing changes
    const before = treeOf(t.videos);
    const zoom = routeOf("app.post('/api/flow/repair-choppy-zoom'", { ...t.deps, clipFilesAreNotNumbered: () => false });
    for (const fileName of OTHER_NAMES) {
      const r = await zoom({ body: { fileName, clipNumber: 7 } });
      assert.deepEqual([r.status, r.body.reason], [403, 'nombre de archivo no válido'], JSON.stringify(fileName));
    }
    assert.deepEqual(treeOf(t.videos), before);
    // without a name, the clip is still looked for by its number
    assert.equal((await zoom({ body: { clipNumber: 7 } })).body.error, FOUND);
  } finally {
    t.done();
  }
});

test('plainFileNames.aFrameIsCutFromAClipOfTheFolder', async () => {
  const t = makeDoc();
  try {
    const sources: string[] = [];
    const deps = {
      ...t.deps,
      getFfmpegPath: () => 'ffmpeg',
      execFile: (_bin: string, args: string[], _opts: any, cb: (err: any) => void) => {
        sources.push(args[args.indexOf('-i') + 1]);
        fs.writeFileSync(args[args.length - 1], 'jpg');
        cb(null);
      },
    };
    for (const head of ["app.get('/api/editor/route-map-frame'", "app.get('/api/flow/orphan-clip-frame'"]) {
      const route = routeOf(head, deps);
      for (const fileName of REAL_NAMES) {
        const r = await route({ query: { fileName } });
        assert.deepEqual([r.status, r.body.fileName, sources.pop()], [200, fileName, path.join(t.clips, fileName)], head);
      }
      for (const fileName of [undefined, '', '.', '..', '../', 'x\0.mp4', 'no_existe.mp4']) {
        assert.equal((await route({ query: { fileName } })).status, 404, `${head} ${JSON.stringify(fileName)}`);
      }
      assert.deepEqual(sources, []);
    }
  } finally {
    t.done();
  }
});

test('plainFileNames.thePackageKeepsItsSongsAndThumbnailsInTheirFolders', async () => {
  const t = makeDoc();
  try {
    const route = routeOf("app.post('/api/project/export-organized-package'", {
      ...t.deps,
      ensureDocumentarySubfolders: () => {},
      writeFileAtomicUtf8: (f: string, s: string) => fs.writeFileSync(f, s),
    });
    const data = (s: string) => `data:audio/mpeg;base64,${Buffer.from(s).toString('base64')}`;
    const songs = ['Canción_01_El_Muelle_de_la_Despedida.mp3', 'Canción 02 (versión ñ, final) [v2] #3.mp3', 'Oʼahu.mp3'];
    const ok = await route({
      body: {
        folderPath: t.doc,
        sunoTracks: [...songs.map((fileName) => ({ fileName, audioDataUrl: data(fileName) })), { audioDataUrl: data('sin nombre') }, null, { fileName: 'sin_audio.mp3' }],
        thumbnails: [{ option: 'A', fileName: 'Miniatura_Opcion_A.png', imageDataUrl: data('A') }, { option: 'B', imageDataUrl: data('B') }],
      },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.savedFiles, [
      '01_Guion_y_SEO/SEO_YouTube_Copiar_Pegar.txt',
      ...songs.map((s) => `02_Audio/${s}`),
      '02_Audio/FlowMusic_04.mp3',
      '03_Miniaturas/Miniatura_Opcion_A.png',
      '03_Miniaturas/Miniatura_Opcion_B.png',
    ]);
    for (const s of songs) assert.equal(fs.readFileSync(path.join(t.doc, '02_Audio', s), 'utf8'), s);
    assert.equal(fs.readdirSync(path.join(t.doc, '02_Audio')).length, 4);

    // one name that is not a name: nothing of the package is written
    const before = treeOf(t.videos);
    for (const fileName of ['.', '..', '/', 'x\0.mp3']) {
      for (const body of [
        { sunoTracks: [{ fileName: 'buena.mp3', audioDataUrl: data('x') }, { fileName, audioDataUrl: data('x') }] },
        { thumbnails: [{ option: 'A', fileName, imageDataUrl: data('x') }] },
      ]) {
        const r = await route({ body: { folderPath: t.doc, scriptText: 'guion', ...body } });
        assert.deepEqual([r.status, r.body.reason], [403, 'nombre de archivo no válido'], JSON.stringify(fileName));
      }
    }
    assert.deepEqual(treeOf(t.videos), before);
  } finally {
    t.done();
  }
});

test('plainFileNames.theVoicesAreTakenByTheirPlainName', async () => {
  const t = makeDoc();
  try {
    const TTS_DIR = path.join(t.base, 'tts-files');
    fs.mkdirSync(TTS_DIR);
    for (const n of ['tts-1.mp3', 'Voz narrativa (final) ñ.mp3', 'tts-2.wav']) fs.writeFileSync(path.join(TTS_DIR, n), n);
    const asked: string[] = [];
    const merge = routeOf("app.post('/api/tts/merge'", { TTS_DIR, applyMicroFade: null, extractPcmFromWav: (b: Buffer) => (asked.push(String(b)), found()) });
    const listen = routeOf("app.post('/api/transcribe-tts-file'", { TTS_DIR, runTranscriptionOnFile: async (f: string, name: string) => ({ f, name }) });
    for (const [n, file] of [['tts-1.mp3', 'tts-1.mp3'], ['Voz narrativa (final) ñ.mp3', 'Voz narrativa (final) ñ.mp3'], ['tts-2.mp3', 'tts-2.wav']]) {
      assert.equal((await merge({ body: { filenames: [n] } })).body.error, FOUND, n);
      assert.equal(asked.pop(), file);
    }
    assert.deepEqual((await listen({ body: { filename: 'tts-1.mp3' } })).body, { f: path.join(TTS_DIR, 'tts-1.mp3'), name: 'tts-1.mp3' });
    for (const n of ['.', '..', 'a/..', 'x\0.mp3', 'no-existe.mp3']) {
      assert.equal((await merge({ body: { filenames: [n] } })).status, 404, JSON.stringify(n));
      assert.equal((await listen({ body: { filename: n } })).status, 404, JSON.stringify(n));
    }
    assert.deepEqual(asked, []);
  } finally {
    t.done();
  }
});

test('plainFileNames.theNameKeptBesideABrollPictureIsPlainOrMadeAgain', () => {
  const t = makeDoc();
  try {
    const find = run(toJs(codeOf('function findArchivedBrollSourceImage(', '\n}\n')), { fs, path, isPlainFileName }, 'return findArchivedBrollSourceImage;');
    const dir = path.join(t.clips, '_broll_sources');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '07_Broll_Source.png'), 'imagen');
    const keep = (meta: unknown) => fs.writeFileSync(path.join(dir, '07_Broll_Source.meta.json'), JSON.stringify(meta));
    for (const baseName of ['07_Create_an_image_in_16_9', '07_El_señor_(Muñoz)_y_la_niña', '07_Versión_2.5']) {
      keep({ motion: 'zoom_out', baseName });
      assert.deepEqual(find(t.clips, 7), { imagePath: path.join(dir, '07_Broll_Source.png'), meta: { motion: 'zoom_out', baseName } });
    }
    // no good name: none is given (the routes make it from the clip's prompt); the rest of the note stays
    for (const baseName of [undefined, '', ...OTHER_NAMES]) {
      keep({ motion: 'zoom_out', baseName });
      const hit = find(t.clips, 7);
      assert.deepEqual([hit.meta.motion, hit.meta.baseName], ['zoom_out', undefined], JSON.stringify(baseName));
    }
    keep(null);
    assert.equal(find(t.clips, 7).meta, null);
    // the two routes that name files with it take it from here
    assert.match(SERVER, /const canonicalBase =\s*sourceImgInfo\.meta\?\.baseName \|\|\s*buildBrollSixWordBaseName\(/);
    assert.match(SERVER, /const archivedInfo = findArchivedBrollSourceImage\(clipsDir, clipNumber\);[\s\S]{0,400}?baseNameHint: archivedInfo\.meta\?\.baseName,/);
  } finally {
    t.done();
  }
});

test('plainFileNames.theViralClipsReadTheFolderOfADocumentary', async () => {
  const t = makeDoc();
  try {
    const outside = path.join(t.base, 'fuera');
    fs.mkdirSync(path.join(outside, '06_Video_Final'), { recursive: true });
    for (const d of [t.doc, t.other, outside]) fs.writeFileSync(path.join(d, '06_Video_Final', 'Video_77_YouTube_16x9_4K.mp4'), 'final');
    const ask = async (doc: any, body: any = {}) => {
      const route = routeOf("app.post('/api/viral-clips/resolve-doc-source'", {
        ...t.deps,
        os: { homedir: () => t.base },
        liveDocs: { docsAvailable: () => true, peekAll: () => [{ id: 'doc-1', ...doc }] },
        readViralSrtTranscript: async () => ({ segments: [], source: '', unreadable: false }),
        buildViralVoiceTimelineTranscript: () => [],
        isDatalessIcloudStub: () => false,
        isDocEnglish: () => false,
        viralRecipeInfoFor: () => null,
        probeVideoDurationAndDims: async () => ({ durationSec: 60, width: 1920, height: 1080 }),
      });
      const r = await route({ body: { docId: 'doc-1', ...body } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return [r.body.rootFolder, r.body.masterVideoPath];
    };
    const of = (d: string) => [d, path.join(d, '06_Video_Final', 'Video_77_YouTube_16x9_4K.mp4')];
    const name = path.basename(t.doc);
    // by the documentary's own folder or its name, or by what the page sends when it has none
    assert.deepEqual(await ask({ downloadFolderPath: t.doc }, { downloadFolderPath: t.other }), of(t.doc));
    assert.deepEqual(await ask({ downloadFolderName: name }), of(t.doc));
    assert.deepEqual(await ask({}, { downloadFolderPath: t.doc }), of(t.doc));
    assert.deepEqual(await ask({}, { downloadFolderName: name }), of(t.doc));
    assert.deepEqual(await ask({ downloadFolderPath: outside, downloadFolderName: name }), of(t.doc));
    // any other folder is no folder; and a documentary with one of its own is never given another's
    assert.deepEqual(await ask({}, { downloadFolderPath: outside }), ['', '']);
    assert.deepEqual(await ask({}, { downloadFolderName: path.relative(t.videos, outside) }), ['', '']);
    assert.deepEqual(await ask({ downloadFolderPath: outside }, { downloadFolderPath: t.other }), ['', '']);
    assert.deepEqual(await ask({}, {}), ['', '']);
  } finally {
    t.done();
  }
});

test('plainFileNames.theListOfTheFolderShowsOnlyPlainNames', () => {
  const list = codeOf("app.get('/api/flow/list-folder-media'", '\n});\n');
  const rule = list.match(/recentOrphanAssignments = readOrphanAssignmentsLog\(clipsDir\)\.filter\(\s*\(r: any\) =>([\s\S]*?)\n\s*\);/);
  assert.ok(rule);
  const t = makeDoc();
  try {
    const shown = (r: any) => Boolean(run('', { fs, path, isPlainFileName, clipsDir: t.clips, r }, `return (${toJs(`(${rule[1]})`).trim().replace(/;$/, '')});`));
    for (const to of REAL_NAMES) assert.equal(shown({ at: Date.now(), to }), true, to);
    for (const to of [undefined, '', 'no_existe.mp4', ...OTHER_NAMES]) assert.equal(shown({ at: Date.now(), to }), false, JSON.stringify(to));
    assert.equal(shown({ at: Date.now() - 7 * 3600 * 1000, to: REAL_NAMES[0] }), false);
    assert.equal(shown(null), false);
  } finally {
    t.done();
  }
});
