// 12/22/2026: the count of who reads the documentaries whole (server/fullReadCounter.ts), shown in /api/status.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FullReadCounter, serverFullReads, unnamedCallerFromFrames } from '../../server/fullReadCounter';

test('fullReads.countedByTheRouteOrTheJobThatAsked', () => {
  const c = new FullReadCounter();
  assert.deepEqual(c.status().by, {});
  assert.equal(c.status().total, 0);
  for (let i = 0; i < 5; i++) c.note({ actor: 'server:tick' });
  for (let i = 0; i < 3; i++) c.note({ route: '/api/flow/list-folder-media', method: 'get' });
  // one name per route, whatever the documentary
  c.note({ route: '/api/documentaries/doc-1797699974934-35rs', method: 'PUT', actor: 'tab' });
  c.note({ route: '/api/documentaries/doc-1795222673241-r5vg', method: 'PUT', actor: 'tab' });
  for (const nothing of [undefined, null, {}]) c.note(nothing as any);
  const st = c.status();
  assert.equal(st.total, 13);
  assert.equal(st.callers, 4);
  // most first; a request is named by its route even when it also has an actor; no request and no job at all is
  // «servidor:» and the function that asked (here, this test: the three come from the same place)
  const unnamed = Object.keys(st.by).filter((k) => k.startsWith('servidor'));
  assert.equal(unnamed.length, 1);
  assert.match(unnamed[0], /^servidor:\S+/);
  assert.deepEqual(Object.entries(st.by), [
    ['server:tick', 5],
    ['GET /api/flow/list-folder-media', 3],
    [unnamed[0], 3],
    ['PUT /api/documentaries/:doc', 2],
  ]);
  // …but a route that merely has «doc-» in its name keeps it
  const g = new FullReadCounter();
  g.note({ route: '/api/doc-graphics/design-answer', method: 'POST' });
  g.note({ route: '/api/viral-clips/resolve-doc-source', method: 'POST' });
  g.note({ route: '/api/viral-clips/doc-1796692321074-6d98/trailer', method: 'GET' });
  assert.deepEqual(Object.keys(g.status().by).sort(), ['GET /api/viral-clips/:doc/trailer', 'POST /api/doc-graphics/design-answer', 'POST /api/viral-clips/resolve-doc-source']);
  // other long numbers in a path (a job, a file) are taken out too
  const n = new FullReadCounter();
  n.note({ route: '/api/tts-files/tts-1797546101145-143.mp3', method: 'GET' });
  assert.deepEqual(Object.keys(n.status().by), ['GET /api/tts-files/tts-:n-143.mp3']);
  assert.deepEqual(Object.keys(c.status(2).by), ['server:tick', 'GET /api/flow/list-folder-media']);
  assert.ok(st.sinceMs <= Date.now());
});

test('fullReads.itNeverGrowsWithoutLimit', () => {
  // a route that carried an id in its name would be a new caller every time: past the cap they are counted together
  const c = new FullReadCounter(3);
  for (let i = 0; i < 50; i++) c.note({ route: `/raro/${i}`, method: 'GET' });
  const st = c.status();
  assert.equal(st.total, 50);
  assert.equal(st.callers, 4);
  assert.equal(st.by['(otros)'], 47);
  // a very long name is cut
  const d = new FullReadCounter();
  d.note({ route: 'x'.repeat(5000) });
  assert.equal(Object.keys(d.status().by)[0].length, 120);
});

test('fullReads.aStrangeCallerNeverBreaksTheRead', () => {
  const c = new FullReadCounter();
  const hostile: any[] = [
    { route: 12345 },
    { route: { toString: () => { throw new Error('no name'); } } },
    { route: '/x', method: { toString: () => { throw new Error('no method'); } } },
    { actor: Symbol('job') },
    { route: ['/a', '/b'], method: null },
    'texto',
    42,
  ];
  for (const h of hostile) assert.doesNotThrow(() => c.note(h));
  // every one of them is in the total, named or not
  assert.equal(c.status().total, hostile.length);
  assert.ok(c.status().callers <= hostile.length);
  // a route of any length is cut before it is looked at
  const long = new FullReadCounter();
  assert.doesNotThrow(() => long.note({ route: '/' + '9'.repeat(1_000_000), method: 'GET' }));
  assert.ok(Object.keys(long.status().by)[0].length <= 120);
});

test('fullReads.everyFullReadOfTheServerIsCountedAndShown', () => {
  assert.ok(serverFullReads instanceof FullReadCounter);
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  assert.match(src, /function readDocumentaries\(\): any\[\] \{\s*\/\/[^\n]*\n\s*serverFullReads\.note\(currentRequestCtx\(\)\);\s*return liveDocs\.storeOn \? liveDocs\.readClones\(\) : legacyReadDocumentaries\(\);\s*\}/);
  assert.match(src, /docReads: serverFullReads\.status\(\),/);
  // the count exists before server.ts runs: it is made in its own module, not in a `const` of server.ts
  const mod = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/fullReadCounter.ts'), 'utf8');
  assert.match(mod, /export const serverFullReads = new FullReadCounter\(\);/);
  assert.doesNotMatch(src, /new FullReadCounter\(/);
});

test('fullReads.aReadNobodyNamesSaysWhichFunctionAskedForIt', () => {
  const f = (fn: string, file = 'server.ts', line = 1) => ({ fn, file, line });
  // this module, the looker and readDocumentaries() itself are skipped; Node's frames end the search
  assert.equal(
    unnamedCallerFromFrames([
      f('readDocumentaries'),
      f('resolveDocPipelineContext', 'server.ts', 17990),
      f('hasPendingRawClipsInFolder', 'server.ts', 20194),
      f('runAutonomousClipsWatcherTick', 'server.ts', 20372),
      f('listOnTimeout', 'node:internal/timers', 581),
    ]),
    'resolveDocPipelineContext<hasPendingRawClipsInFolder'
  );
  // a read that went through the looker (the store off, or the net repeating a look) is named by the site, not by the looker
  assert.equal(
    unnamedCallerFromFrames([f('readDocumentaries'), f('copies'), f('DocLooker.look', 'docLooks.ts', 60), f('resolveDocPipelineContext'), f('hasPendingRawClipsInFolder')]),
    'resolveDocPipelineContext<hasPendingRawClipsInFolder'
  );
  // a function with no name is told apart by its file and line; a method keeps its owner
  assert.equal(unnamedCallerFromFrames([f('readDocumentaries'), f('', 'server.ts', 41590), f('listOnTimeout', 'node:internal/timers')]), '(anónima)@server.ts~41590');
  assert.equal(unnamedCallerFromFrames([f('readDocumentaries'), f('<anonymous>', 'geminiProduction.ts', 612), f('Thing.run', 'x.ts', 3)]), '(anónima)@geminiProduction.ts~612<Thing.run');
  assert.equal(unnamedCallerFromFrames([f('readDocumentaries'), f('processTicksAndRejections', 'node:internal/process/task_queues')]), '');
  // nothing to read, or anything at all: '' and never an error; a name never carries a folder of the Mac
  for (const odd of [[], undefined, null, [null], [{}], [{ fn: 5, file: {}, line: 'x' }]] as any[]) {
    assert.doesNotThrow(() => unnamedCallerFromFrames(odd));
  }
  assert.equal(unnamedCallerFromFrames(undefined as any), '');
  assert.ok(!unnamedCallerFromFrames([f('', '/Users/alguien/carpeta (1)/server.ts', 7)]).includes('/'));

  // in the count: one name per function that asks
  const c = new FullReadCounter();
  function temporizadorSinNombre() {
    c.note(undefined);
  }
  function otroTrabajo() {
    c.note({});
  }
  for (let i = 0; i < 4; i++) temporizadorSinNombre();
  otroTrabajo();
  const by = c.status().by;
  const names = Object.keys(by);
  assert.equal(names.length, 2);
  assert.ok(names[0].startsWith('servidor:temporizadorSinNombre'), names[0]);
  assert.equal(by[names[0]], 4);
  assert.ok(names[1].startsWith('servidor:otroTrabajo'), names[1]);
  for (const n of names) assert.ok(n.length <= 120 && !n.includes('/'), n);
});

test('fullReads.namingAReadNeverWritesTheStackAsText', () => {
  // Where the server runs, writing a stack as text reads the whole source map of server.ts. The frames are asked
  // for instead, through Error.prepareStackTrace — which is put back as it was, whatever it was.
  const E = Error as any;
  const before = E.prepareStackTrace;
  try {
    let texts = 0;
    const mine = (e: unknown, sites: any[]) => {
      texts++;
      return `pila de ${sites.length}`;
    };
    E.prepareStackTrace = mine;
    const c = new FullReadCounter();
    (function quienPide() {
      c.note(null);
    })();
    // the caller was named, the program's own formatter was not used for it, and it is back in place
    assert.ok(Object.keys(c.status().by)[0].startsWith('servidor:quienPide'), Object.keys(c.status().by)[0]);
    assert.equal(texts, 0);
    assert.equal(E.prepareStackTrace, mine);
    // a read that has a name pays nothing: the formatter is never touched
    let touched = 0;
    Object.defineProperty(E, 'prepareStackTrace', { configurable: true, get: () => (touched++, mine), set: () => void touched++ });
    c.note({ actor: 'server:tick' });
    c.note({ route: '/api/x', method: 'GET' });
    assert.equal(touched, 0);
    c.note(undefined);
    assert.ok(touched > 0);
  } finally {
    delete E.prepareStackTrace;
    E.prepareStackTrace = before;
  }
});
