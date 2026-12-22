// 12/22/2026: the count of who reads the documentaries whole (server/fullReadCounter.ts), shown in /api/status.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FullReadCounter, serverFullReads } from '../../server/fullReadCounter';

test('fullReads.countedByTheRouteOrTheJobThatAsked', () => {
  const c = new FullReadCounter();
  assert.deepEqual(c.status().by, {});
  assert.equal(c.status().total, 0);
  for (let i = 0; i < 5; i++) c.note({ actor: 'server:tick' });
  for (let i = 0; i < 3; i++) c.note({ route: '/api/flow/list-folder-media', method: 'get' });
  // one name per route, whatever the documentary
  c.note({ route: '/api/documentaries/doc-1797699974934-35rs', method: 'PUT', actor: 'tab' });
  c.note({ route: '/api/documentaries/doc-1795222673241-r5vg', method: 'PUT', actor: 'tab' });
  c.note(undefined);
  c.note(null);
  c.note({});
  const st = c.status();
  assert.equal(st.total, 13);
  assert.equal(st.callers, 4);
  // most first; a request is named by its route even when it also has an actor; no request at all is the server
  assert.deepEqual(Object.entries(st.by), [
    ['server:tick', 5],
    ['GET /api/flow/list-folder-media', 3],
    ['servidor', 3],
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
