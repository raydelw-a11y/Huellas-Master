// 12/22/2026: looking at the documentaries without copying them (server/docLooks.ts). Every look that replaced a
// readDocumentaries() is run here on deep-frozen documentaries, as the store holds them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DocLooker,
  docExists,
  docIdsOf,
  fillFolderHints,
  findDocIndexForFolder,
  isFrozenWriteError,
  gatherTtsOwnership,
  pipelineContextFromDocs,
} from '../../server/docLooks';

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function sampleDocs(): any[] {
  return [
    {
      id: 'doc-1',
      title: 'Video 36 El puerto',
      topic: 'Puerto viejo',
      downloadFolderPath: '/vol/Videos/Video 36 El puerto',
      downloadFolderName: 'Video 36 El puerto',
      productionType: 'DOCUMENTAL_16X9',
      promptConfig: { DURACION_CLIP_1: '6', DURACION_CLIPS_SEGUNDOS: '8' },
      masterAudioUrl: '/tts-files/tts-1797000000001-11.mp3',
      audioTracks: [{ audioUrl: 'https://x.test/tts-files/tts-1797000000002-22.wav?v=3', filename: 'Pista Final.MP3' }],
      clips: [
        { clipNumber: 1, imagePrompt: 'a', videoPrompt: 'b', narrationSegment: 'n1', videoSavedFileName: 'Clip_1.mp4', videoSavedAt: 5, videoAuditStatus: 'approved', videoFrames: ['x'] },
        { clipNumber: 2, imagePrompt: 'c', videoPrompt: 'd', narrationSegment: 'n2', isStaticBroll: true, brollCameraMotion: 'pan_left', auditStatus: 'ok' },
      ],
    },
    {
      id: 'doc-2',
      title: 'Reel 72 Louvre',
      topic: '',
      downloadFolderPath: '',
      downloadFolderName: '',
      productionType: 'REEL_9X16',
      promptConfig: { DURACION_CLIP_1: '99', DURACION_CLIPS: '1' },
      masterAudioUrl: '/tts-files/tts-1797000000003-33.mp3',
      clips: [
        { clipNumber: 1, imagePreviewUrl: '/api/flow/serve-folder-file?filePath=%2Fvol%2FVideos%2FReel%2072%2F05_Clips_Video%2FInicial_1.png&v=2' },
        { clipNumber: 2, videoFrames: ['/api/flow/serve-folder-file?filePath=%2Fvol%2FiCloud%2FMobile%20Documents%2FReel%2072%2F02_Imagenes%2Ff.png'] },
      ],
    },
    { id: 'doc-3', title: 'Sin carpeta', clips: 'no es una lista' },
    null,
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The looker: no copy while the store is on; the net when a look fails on the shared documentaries
// ---------------------------------------------------------------------------------------------------------------------

test('docLooks.noCopyIsAskedWhileTheSharedDocumentariesServe', () => {
  const shared = deepFreeze(sampleDocs());
  let copies = 0;
  const looker = new DocLooker({ shared: () => shared, copies: () => (copies++, clone(shared)) });
  // what the watcher's tick, the folder's list and the two small routes ask, many times over: not one whole copy
  for (let i = 0; i < 200; i++) {
    assert.equal(looker.look('contexto-de-carpeta', (docs) => pipelineContextFromDocs(docs, 0)).clips.length, 2);
    assert.equal(looker.look('hook-block', (docs) => docExists(docs, 'doc-2')), true);
    assert.equal(looker.look('viral-published-summary', (docs) => docIdsOf(docs)).length, 4);
  }
  assert.equal(copies, 0);
  // the look is handed the very list the store holds (no copy of it either)
  assert.equal(looker.look('x', (docs) => docs), shared);
  assert.deepEqual(looker.status(), { total: 0, by: {}, lastSite: '', lastError: '', lastAt: 0 });
});

test('docLooks.withoutTheStoreItReadsCopiesAsBefore', () => {
  let copies = 0;
  const own = sampleDocs();
  const off = new DocLooker({ shared: () => null, copies: () => (copies++, own) });
  assert.equal(off.look('x', (docs) => docs), own);
  assert.equal(copies, 1);
  // a store that cannot even say is treated the same, and nothing is counted as a failure of the look
  const broken = new DocLooker({
    shared: () => {
      throw new Error('store not ready');
    },
    copies: () => (copies++, own),
  });
  assert.equal(broken.look('x', (docs) => docs.length), 4);
  assert.equal(copies, 2);
  assert.equal(broken.status().total, 0);
});

test('docLooks.aLookThatWritesIsRepeatedOnCopiesCountedAndLoggedOnce', () => {
  const shared = deepFreeze(sampleDocs());
  const before = JSON.stringify(shared);
  let copies = 0;
  const warned: string[] = [];
  const looker = new DocLooker({ shared: () => shared, copies: () => (copies++, clone(shared)), warn: (m) => warned.push(m), now: () => 1234 });
  // the mistake the net is for: a "look" that writes into the documentary
  const writes = (docs: ReadonlyArray<any>) => {
    (docs[0] as any).title = 'cambiado';
    return (docs[0] as any).title;
  };
  // (this is what makes the net work at all: a write into a frozen documentary throws here, as in the server)
  assert.throws(() => writes(shared), TypeError);
  assert.equal(looker.look('vigilante-4k', writes), 'cambiado');
  assert.equal(copies, 1);
  // the store's documentaries are as they were
  assert.equal(JSON.stringify(shared), before);
  let st = looker.status();
  assert.equal(st.total, 1);
  assert.deepEqual(st.by, { 'vigilante-4k': 1 });
  assert.equal(st.lastSite, 'vigilante-4k');
  assert.match(st.lastError, /read only|read-only|not extensible|Cannot assign/i);
  assert.equal(st.lastAt, 1234);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /vigilante-4k/);
  // again and again: it keeps working on copies, the count says how often, the log is not filled
  for (let i = 0; i < 5; i++) assert.equal(looker.look('vigilante-4k', writes), 'cambiado');
  looker.look('list-folder-media:voces', writes);
  st = looker.status();
  assert.equal(st.total, 7);
  assert.deepEqual(st.by, { 'vigilante-4k': 6, 'list-folder-media:voces': 1 });
  assert.equal(warned.length, 2);
  assert.equal(copies, 7);
});

test('docLooks.anyOtherErrorOfALookGoesToItsCallerAsBefore', () => {
  const shared = deepFreeze(sampleDocs());
  let copies = 0;
  const warned: string[] = [];
  const looker = new DocLooker({ shared: () => shared, copies: () => (copies++, clone(shared)), warn: (m) => warned.push(m) });
  // an error that has nothing to do with the documentaries being frozen: a disk that fails, a null where a text was expected
  for (const fail of [
    () => {
      throw new Error("ENOENT: no such file or directory, stat '/Users/alguien/Videos/x'");
    },
    () => (null as any).title,
    () => {
      throw new TypeError('algo no es una función');
    },
    () => {
      throw 'texto suelto';
    },
  ]) {
    assert.throws(() => looker.look('list-folder-media:carpeta', fail));
  }
  // it would have failed on copies just the same: no copy is made, nothing is counted, nothing is logged, and no path
  // of the disk reaches /api/status
  assert.equal(copies, 0);
  assert.deepEqual(looker.status(), { total: 0, by: {}, lastSite: '', lastError: '', lastAt: 0 });
  assert.equal(warned.length, 0);
});

test('docLooks.whatCountsAsAWriteIntoAFrozenDocumentary', () => {
  const doc = deepFreeze({ title: 't', clips: [{ n: 2 }, { n: 1 }], promptConfig: { A: '1' } }) as any;
  const writes: Array<() => unknown> = [
    () => (doc.title = 'x'),
    () => (doc.nuevo = 1),
    () => delete doc.title,
    () => (doc.promptConfig.A = '2'),
    () => doc.clips.push({ n: 3 }),
    () => doc.clips.pop(),
    () => doc.clips.shift(),
    () => doc.clips.unshift({ n: 0 }),
    () => doc.clips.splice(0, 1),
    () => doc.clips.sort((a: any, b: any) => a.n - b.n),
    () => doc.clips.reverse(),
    () => (doc.clips[0].n = 9),
    () => (doc.clips.length = 0),
    () => Object.assign(doc, { title: 'x' }),
    () => Object.defineProperty(doc, 'title', { value: 'x' }),
  ];
  for (const w of writes) {
    let err: unknown = null;
    try {
      w();
    } catch (e) {
      err = e;
    }
    assert.ok(err, `no lanzó: ${w}`);
    assert.equal(isFrozenWriteError(err), true, `${w} → ${(err as any)?.message}`);
  }
  assert.equal(JSON.stringify(doc), '{"title":"t","clips":[{"n":2},{"n":1}],"promptConfig":{"A":"1"}}');
  for (const other of [new Error('ENOENT'), new TypeError("Cannot read properties of null (reading 'title')"), new RangeError('x'), 'texto', null, undefined, { message: 'read only' }]) {
    assert.equal(isFrozenWriteError(other), false);
  }
});

test('docLooks.theCountOfSitesNeverGrowsWithoutLimit', () => {
  const shared = deepFreeze(sampleDocs());
  let warns = 0;
  const looker = new DocLooker({ shared: () => shared, copies: () => clone(shared), warn: () => void warns++ });
  for (let round = 0; round < 2; round++)
    for (let i = 0; i < 300; i++)
      looker.look(`sitio-${i}`, (docs) => {
        (docs[0] as any).x = 1;
        return 0;
      });
  const st = looker.status();
  assert.equal(st.total, 600);
  assert.equal(Object.keys(st.by).length, 50);
  // …and the log is never filled either: one line per site that is counted, none for the rest
  assert.equal(warns, 50);
  // a hostile name or a failing logger never breaks the look
  const loud = new DocLooker({
    shared: () => shared,
    copies: () => clone(shared),
    warn: () => {
      throw new Error('log full');
    },
  });
  assert.equal(
    loud.look('x'.repeat(10_000), (docs) => {
      (docs[0] as any).x = 1;
      return 7;
    }),
    7
  );
  assert.equal(Object.keys(loud.status().by)[0].length, 80);
});

// ---------------------------------------------------------------------------------------------------------------------
// The looks, on frozen documentaries: same answers as on private copies, and nothing written
// ---------------------------------------------------------------------------------------------------------------------

const resolveFolder = (folderPath: string, folderName: string, hint: string) =>
  folderPath || (folderName ? `/vol/Videos/${folderName}` : /Louvre/i.test(hint) ? '/vol/Videos/Reel 72' : '');

function eachWay<T>(run: (docs: ReadonlyArray<any>) => T): T {
  const frozen = deepFreeze(sampleDocs());
  const before = JSON.stringify(frozen);
  const onFrozen = run(frozen);
  assert.equal(JSON.stringify(frozen), before, 'the look wrote into the documentaries');
  const onCopies = run(sampleDocs());
  assert.deepEqual(clone(onFrozen), clone(onCopies));
  return onFrozen;
}

test('docLooks.folderHintsOnFrozenDocumentaries', () => {
  const io = { icloudReady: false, isDirectory: (p: string) => p === '/vol/Videos/Reel 72' };
  // what the request already says is kept; only what is missing is filled
  const a = eachWay((docs) => {
    const h = { folderPath: '', folderName: 'Dicho por la página', docTitle: '' };
    fillFolderHints(docs, 'doc-1', h, io);
    return h;
  });
  assert.deepEqual(a, { folderPath: '/vol/Videos/Video 36 El puerto', folderName: 'Dicho por la página', docTitle: 'Video 36 El puerto' });
  // no folder saved: the root comes from the path of a clip's preview, if that folder exists
  const b = eachWay((docs) => {
    const h = { folderPath: '', folderName: '', docTitle: '' };
    fillFolderHints(docs, 'doc-2', h, io);
    return h;
  });
  assert.deepEqual(b, { folderPath: '/vol/Videos/Reel 72', folderName: '', docTitle: 'Reel 72 Louvre' });
  // …or, for an iCloud path, if iCloud is ready (the first clip's folder does not exist here, the second is in iCloud)
  const c = eachWay((docs) => {
    const h = { folderPath: '', folderName: '', docTitle: '' };
    fillFolderHints(docs, 'doc-2', h, { icloudReady: true, isDirectory: () => false });
    return h;
  });
  assert.equal(c.folderPath, '/vol/iCloud/Mobile Documents/Reel 72');
  // a documentary with strange clips, an unknown one, a check of the disk that fails: nothing breaks, nothing is filled
  for (const id of ['doc-3', 'no-existe']) {
    const d = eachWay((docs) => {
      const h = { folderPath: '', folderName: '', docTitle: 'T' };
      fillFolderHints(docs, id, h, io);
      return h;
    });
    assert.deepEqual(d, { folderPath: '', folderName: '', docTitle: 'T' });
  }
  const e = { folderPath: '', folderName: '', docTitle: '' };
  fillFolderHints(deepFreeze(sampleDocs()), 'doc-2', e, {
    icloudReady: false,
    isDirectory: () => {
      throw new Error('disco');
    },
  });
  assert.deepEqual(e, { folderPath: '', folderName: '', docTitle: 'Reel 72 Louvre' });
  // run twice (the net repeats a look): the same
  const twice = { folderPath: '', folderName: '', docTitle: '' };
  fillFolderHints(deepFreeze(sampleDocs()), 'doc-1', twice, io);
  fillFolderHints(sampleDocs(), 'doc-1', twice, io);
  assert.deepEqual(twice, { folderPath: '/vol/Videos/Video 36 El puerto', folderName: 'Video 36 El puerto', docTitle: 'Video 36 El puerto' });
});

test('docLooks.voiceOwnershipOnFrozenDocumentaries', () => {
  const deps = {
    ttsBaseName: (url: any) => {
      const m = String(url || '').match(/tts-files\/([^/?#]+\.(?:mp3|wav))/i);
      return m ? decodeURIComponent(m[1]).toLowerCase() : '';
    },
    videoNumberOf: (text: string) => (text.match(/video\s*0*(\d+)/i) || [])[1] || '',
  };
  const got = eachWay((docs) => {
    const out = { claimedByOthers: new Set<string>(), ownedByThis: new Set<string>(), thisDocVideoNum: '' };
    gatherTtsOwnership(docs, 'doc-1', out, deps);
    return { claimed: [...out.claimedByOthers].sort(), owned: [...out.ownedByThis].sort(), num: out.thisDocVideoNum };
  });
  assert.deepEqual(got, {
    claimed: ['tts-1797000000003-33.mp3'],
    // its master voice, each track's address and a track's bare file name
    owned: ['pista final.mp3', 'tts-1797000000001-11.mp3', 'tts-1797000000002-22.wav'],
    num: '36',
  });
  // run twice into the same sets (the net repeats a look): the same
  const out = { claimedByOthers: new Set<string>(), ownedByThis: new Set<string>(), thisDocVideoNum: '' };
  gatherTtsOwnership(deepFreeze(sampleDocs()), 'doc-1', out, deps);
  gatherTtsOwnership(sampleDocs(), 'doc-1', out, deps);
  assert.deepEqual([...out.claimedByOthers], ['tts-1797000000003-33.mp3']);
  assert.equal(out.ownedByThis.size, 3);
  // what was gathered before a failure stays, as it did
  const part = { claimedByOthers: new Set<string>(), ownedByThis: new Set<string>(), thisDocVideoNum: '' };
  let calls = 0;
  assert.throws(() =>
    gatherTtsOwnership(deepFreeze(sampleDocs()), 'doc-2', part, {
      ...deps,
      ttsBaseName: (u) => {
        if (++calls > 2) throw new Error('dirección ilegible');
        return deps.ttsBaseName(u);
      },
    })
  );
  assert.deepEqual([...part.claimedByOthers].sort(), ['tts-1797000000001-11.mp3', 'tts-1797000000002-22.wav']);
});

test('docLooks.folderContextOnFrozenDocumentaries', () => {
  // which documentary a folder belongs to: by id, by its resolved folder, by the video number, by name
  const find = (root: string, id?: string, title?: string) => eachWay((docs) => findDocIndexForFolder(docs, root, id, title, resolveFolder));
  assert.equal(find('/otra/carpeta', 'doc-2'), 1);
  assert.equal(find('/vol/Videos/Video 36 El puerto'), 0);
  assert.equal(find('/vol/Videos/Reel 72'), 1);
  assert.equal(find('/disco/Video 036 copia'), 0);
  assert.equal(find('/disco/x', undefined, 'documental 36'), 0);
  assert.equal(find('/disco/SIN CARPETA'), 2);
  assert.equal(find('/disco/nada'), -1);
  assert.equal(find('/disco/nada', 'no-existe'), -1);
  assert.equal(findDocIndexForFolder([], '/x', 'doc-1', '', resolveFolder), -1);
  assert.equal(findDocIndexForFolder(null as any, '/x', 'doc-1', '', resolveFolder), -1);

  const frozen = deepFreeze(sampleDocs());
  const ctx = pipelineContextFromDocs(frozen, findDocIndexForFolder(frozen, '/vol/Videos/Video 36 El puerto', undefined, undefined, resolveFolder));
  // the documentary is the store's own (no copy), frozen: its callers only read it
  assert.equal(ctx.doc, frozen[0]);
  assert.ok(Object.isFrozen(ctx.doc));
  assert.equal(ctx.aspectRatio, '16:9');
  assert.deepEqual(ctx.clips, [
    {
      clipNumber: 1, imagePrompt: 'a', videoPrompt: 'b', narrationSegment: 'n1', isStaticBroll: false, brollCameraMotion: 'zoom_in', durationSeconds: 6,
      videoSavedFileName: 'Clip_1.mp4', videoSavedAt: 5, discardedVideoFileName: undefined, videoDiscardedAt: undefined, videoDiscardOverriddenAt: undefined,
      videoAuditStatus: 'approved', auditStatus: undefined,
    },
    {
      clipNumber: 2, imagePrompt: 'c', videoPrompt: 'd', narrationSegment: 'n2', isStaticBroll: true, brollCameraMotion: 'pan_left', durationSeconds: 8,
      videoSavedFileName: undefined, videoSavedAt: undefined, discardedVideoFileName: undefined, videoDiscardedAt: undefined, videoDiscardOverriddenAt: undefined,
      videoAuditStatus: undefined, auditStatus: 'ok',
    },
  ]);
  // the clips are the caller's own: it may change them, and the documentary does not move
  const before = JSON.stringify(frozen);
  assert.ok(!Object.isFrozen(ctx.clips) && !Object.isFrozen(ctx.clips[0]));
  ctx.clips[0].videoSavedFileName = 'otro.mp4';
  ctx.clips.push({ ...ctx.clips[0], clipNumber: 3 });
  assert.equal(JSON.stringify(frozen), before);
  // every value of a clip is a text, a number or a yes/no: nothing of the documentary is shared through them
  for (const c of ctx.clips.slice(0, 2)) for (const v of Object.values(c)) assert.ok(v === undefined || typeof v !== 'object');

  // a vertical one, lengths kept between 2 and 30 s; a documentary with strange clips; none
  const reel = pipelineContextFromDocs(frozen, 1);
  assert.equal(reel.aspectRatio, '9:16');
  assert.deepEqual(reel.clips.map((c) => c.durationSeconds), [30, 2]);
  assert.deepEqual(pipelineContextFromDocs(frozen, 2), { doc: frozen[2], aspectRatio: '16:9', clips: [] });
  assert.deepEqual(pipelineContextFromDocs(frozen, -1), { doc: null, aspectRatio: '16:9', clips: [] });
  assert.equal(eachWay((docs) => pipelineContextFromDocs(docs, 0)).clips.length, 2);
});

test('docLooks.theTwoSmallRoutesOnFrozenDocumentaries', () => {
  assert.equal(eachWay((docs) => docExists(docs, 'doc-3')), true);
  assert.equal(eachWay((docs) => docExists(docs, 'doc-9')), false);
  assert.equal(docExists(deepFreeze(sampleDocs()), ''), false);
  // the ids in the documentaries' order; '' for an entry with none (the route skips it, as it did)
  assert.deepEqual(eachWay((docs) => docIdsOf(docs)), ['doc-1', 'doc-2', 'doc-3', '']);
  assert.deepEqual(docIdsOf(null as any), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The server: the sites that only look no longer ask for whole copies
// ---------------------------------------------------------------------------------------------------------------------

test('docLooks.theSitesThatOnlyLookAskForNoWholeCopy', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const between = (from: string, to: string) => {
    const i = src.indexOf(from);
    assert.ok(i !== -1, `no está: ${from}`);
    const j = src.indexOf(to, i + from.length);
    assert.ok(j !== -1, `no está: ${to}`);
    return src.slice(i, j);
  };
  const fullRead = /\breadDocumentaries\s*\(/;
  // the watcher's tick (every 3.5 s) and everything of the server it runs while no clip is waiting
  const tick = between('async function runAutonomousClipsWatcherTick() {', '\nif (TEST_MODE) {');
  assert.ok(!fullRead.test(tick));
  assert.match(tick, /liveDocs\.peekAll\(\)/);
  assert.match(tick, /await hasPendingRawClipsInFolder\(rootFolder\)/);
  const pending = between('async function hasPendingRawClipsInFolder(', '\nasync function runAutonomousClipsWatcherTick() {');
  assert.ok(!fullRead.test(pending));
  assert.match(pending, /resolveDocPipelineContext\(resolvedRoot\)/);
  const context = between('function resolveDocPipelineContext(', '\nfunction syncUpscaledClipsToDocumentariesJson(');
  assert.ok(!fullRead.test(context));
  assert.match(context, /docLooker\.look\('contexto-de-carpeta'/);
  assert.ok(!fullRead.test(between('function capcutImportDocForRoot(', '\n}\n')));
  // the list of a folder's files, asked by the page every few seconds
  const list = between("app.get('/api/flow/list-folder-media'", "app.get('/api/flow/serve-folder-file'");
  assert.ok(!fullRead.test(list));
  assert.match(list, /docLooker\.look\('list-folder-media:carpeta'/);
  assert.match(list, /docLooker\.look\('list-folder-media:voces'/);
  // what the two looks find is kept even when one fails half way, as before
  assert.match(list, /\} finally \{\s*folderPath = hints\.folderPath;\s*folderName = hints\.folderName;\s*docTitle = hints\.docTitle;\s*\}/);
  assert.match(list, /\} finally \{\s*thisDocVideoNum = own\.thisDocVideoNum;\s*\}/);
  assert.match(list, /const own = \{ claimedByOthers: ttsClaimedByOtherDocs, ownedByThis: ttsOwnedByThisDoc, thisDocVideoNum: '' \};/);
  assert.match(list, /resolveDocPipelineContext\(resolvedRoot, reqDocId, docTitle\)/);
  // the two small routes
  const hook = between("app.get('/api/hook-block', (req, res) => {", '\n});');
  assert.ok(!fullRead.test(hook));
  assert.match(hook, /docLooker\.look\('hook-block'/);
  const summary = between("app.get('/api/viral-clips/published-summary'", '\n});');
  assert.ok(!fullRead.test(summary));
  assert.match(summary, /docLooker\.look\('viral-published-summary'/);

  // what they look at: the store's own documentaries — the available ones, as readDocumentaries() copies them (never
  // the projection, which also shows unavailable ones) — and private copies whenever the store is not on
  assert.match(src, /const docLooker = new DocLooker\(\{\s*shared: \(\) => \(liveDocs\.storeOn \? liveDocs\.store\?\.peekAll\(\) \?\? null : null\),\s*copies: \(\) => readDocumentaries\(\),/);
  // the count of looks repeated on copies is shown
  assert.match(src, /docLooks: docLooker\.status\(\),/);
  // the documentary that comes with a folder's context is the store's own: nobody writes into it
  for (const name of ['hydrated', 'hydratedMeta', 'ctx']) {
    for (const line of src.split('\n')) {
      if (!line.includes(`${name}.doc`)) continue;
      // (a line that only reads it into something else is fine: `const x = String(hydrated.doc?.title || '')`)
      const after = line.slice(line.indexOf(`${name}.doc`));
      assert.ok(!/^[\w.?\[\]'"]*\s*(?:[+\-*/]?=(?!=)|\+\+|--)/.test(after), `escribe en ${name}.doc: ${line.trim()}`);
      assert.ok(!/^[\w.?\[\]'"]*\.(?:push|splice|sort|reverse|pop|shift|unshift)\(/.test(after), `cambia ${name}.doc: ${line.trim()}`);
    }
  }
});
