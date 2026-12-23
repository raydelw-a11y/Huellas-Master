/**
 * The documentary's folder, kept inside the documentaries' folders (server/docFolderConfine.ts).
 * Run: npx tsx --test tests/sync/docFolderConfine.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeDocFolderWriteCheck } from '../../server/docFolderWrites';
import { describeFolderOutside, makeFolderConfiner } from '../../server/docFolderConfine';

function sandbox() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'confine-')));
  const root = path.join(base, '0YouTube');
  const doc = path.join(root, 'Canal', 'Videos', 'Video 1 Uno');
  const outside = path.join(base, 'fuera');
  fs.mkdirSync(path.join(doc, '05_Clips_Video'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const check = makeDocFolderWriteCheck({ roots: [root] });
  return { base, root, doc, outside, check, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('a folder of the documentaries comes back normalized; a folder outside comes back as no folder', () => {
  const s = sandbox();
  try {
    const refused: Array<[string, string]> = [];
    const confine = makeFolderConfiner({ resolve: s.check.resolve, why: s.check.why, onRefused: (d, w) => refused.push([d, w]) });
    assert.equal(confine(s.doc), s.doc);
    assert.equal(confine(s.doc + path.sep), s.doc, 'a trailing slash is not another folder');
    assert.equal(confine(path.join(s.doc, '05_Clips_Video')), path.join(s.doc, '05_Clips_Video'));
    // a folder about to be created inside is still one of theirs
    assert.equal(confine(path.join(s.root, 'Canal', 'Videos', 'Video 2 Nuevo')), path.join(s.root, 'Canal', 'Videos', 'Video 2 Nuevo'));

    assert.equal(confine(s.outside), '');
    assert.equal(confine(os.homedir()), '');
    assert.equal(confine('/'), '');
    assert.equal(confine('data'), '', 'a path relative to the server is nobody\'s folder');
    assert.equal(confine('.'), '');
    assert.equal(confine(path.join(s.doc, '..', '..', '..', '..', 'fuera')), '', '«..» does not lead out');
    assert.equal(confine(''), '');
    assert.equal(confine('   '), '');
    assert.equal(confine(undefined), '');
    assert.equal(confine(null), '');
    assert.equal(confine({ toString() { throw new Error('no'); } }), '');
    assert.ok(refused.some(([d, w]) => d === s.outside && /fuera/.test(w)));
    assert.ok(refused.some(([d, w]) => d === 'data' && /relativa/.test(w)));
  } finally {
    s.done();
  }
});

test('a link inside the documentaries that leads outside is not a folder of theirs', () => {
  const s = sandbox();
  try {
    const link = path.join(s.root, 'Canal', 'Videos', 'Video 3 Enlace');
    fs.symlinkSync(s.outside, link);
    const confine = makeFolderConfiner({ resolve: s.check.resolve, why: s.check.why });
    assert.equal(confine(link), '');
    assert.equal(confine(path.join(link, '05_Clips_Video')), '');
    // and a link outside that leads in is one (the disk's name decides)
    const linkIn = path.join(s.base, 'atajo');
    fs.symlinkSync(s.doc, linkIn);
    assert.equal(confine(linkIn), linkIn);
  } finally {
    s.done();
  }
});

test('the verdict is kept for a while: the disk is asked once, then again when it expires', () => {
  let t = 1_000_000;
  let asked = 0;
  const confine = makeFolderConfiner({
    resolve: (d) => {
      asked++;
      return d.startsWith('/ok/') ? d : '';
    },
    ttlMs: 30_000,
    now: () => t,
  });
  for (let i = 0; i < 50; i++) assert.equal(confine('/ok/a'), '/ok/a');
  for (let i = 0; i < 50; i++) assert.equal(confine('/no/b'), '');
  assert.equal(asked, 2);
  t += 29_999;
  confine('/ok/a');
  assert.equal(asked, 2);
  t += 2;
  confine('/ok/a');
  assert.equal(asked, 3, 'an expired verdict is judged again');
  // a clock that goes back does not make an old verdict last
  t -= 3_600_000;
  confine('/ok/a');
  assert.equal(asked, 4);
  const st = confine.stats();
  assert.equal(st.asked, 103);
  assert.equal(st.judged, 4);
  assert.equal(st.refused, 50);
});

test('with no keeping, every question goes to the disk', () => {
  let asked = 0;
  const confine = makeFolderConfiner({ resolve: (d) => (asked++, d), ttlMs: 0 });
  confine('/a');
  confine('/a');
  assert.equal(asked, 2);
  assert.equal(confine.stats().kept, 0);
});

test('the kept verdicts are bounded, and a refusal is told once per folder and period', () => {
  let t = 0;
  const told: string[] = [];
  const confine = makeFolderConfiner({
    resolve: () => '',
    why: () => 'fuera de las carpetas de los documentales',
    max: 3,
    ttlMs: 1_000,
    noticeEveryMs: 10_000,
    now: () => t,
    onRefused: (d) => told.push(d),
  });
  for (const d of ['/a', '/b', '/c', '/d', '/e']) confine(d);
  assert.equal(confine.stats().kept, 3);
  assert.deepEqual(told, ['/a', '/b', '/c', '/d', '/e']);
  // the same folder again and again (a watcher): told once until the period passes
  for (let i = 0; i < 20; i++) {
    t += 1_001;
    confine('/e');
  }
  assert.equal(told.filter((d) => d === '/e').length, 1 + 2, 'once at first, then once per 10 s');
});

test('the disk failing to answer is not kept: the folder is judged again at once', () => {
  let ok = false;
  let asked = 0;
  const confine = makeFolderConfiner({
    resolve: (d) => (asked++, ok ? d : ''),
    why: () => (ok ? '' : 'no se pudo comprobar la carpeta'),
    ttlMs: 30_000,
    now: () => 5,
  });
  assert.equal(confine('/docs/a'), '');
  assert.equal(confine('/docs/a'), '');
  assert.equal(asked, 2, 'a passing failure is asked again');
  ok = true;
  assert.equal(confine('/docs/a'), '/docs/a', 'and the folder is back as soon as the disk answers');
  // a folder that IS outside stays refused for the whole period
  const out = makeFolderConfiner({ resolve: () => (asked++, ''), why: () => 'fuera de las carpetas de los documentales', now: () => 5 });
  asked = 0;
  out('/x');
  out('/x');
  assert.equal(asked, 1);
});

test('a refusal with no reason is not kept either (the disk failed, then answered «nothing wrong»)', () => {
  let asked = 0;
  let back = false;
  const confine = makeFolderConfiner({
    resolve: (d) => (asked++, back ? d : ''),
    why: () => '', // (asked why right after: the disk is fine again and finds nothing wrong)
    ttlMs: 30_000,
    now: () => 5,
  });
  assert.equal(confine('/docs/a'), '');
  back = true;
  assert.equal(confine('/docs/a'), '/docs/a', 'the good folder is not held as «outside» for the whole period');
  assert.equal(asked, 2);
  // without a `why` at all, a refusal is kept as before (nothing tells a passing failure apart)
  let n = 0;
  const plain = makeFolderConfiner({ resolve: () => (n++, ''), ttlMs: 30_000, now: () => 5 });
  plain('/x');
  plain('/x');
  assert.equal(n, 1);
});

test('a caller that keeps changing the folder cannot fill the log', () => {
  let t = 0;
  const told: string[] = [];
  const confine = makeFolderConfiner({ resolve: () => '', why: () => 'fuera', now: () => t, onRefused: (d) => told.push(d), maxNoticesPerMinute: 5 });
  for (let i = 0; i < 100; i++) confine(`/x${i}`);
  assert.equal(told.length, 5);
  t += 60_000;
  for (let i = 100; i < 200; i++) confine(`/x${i}`);
  assert.equal(told.length, 10);
});

test('a resolver that throws, or an onRefused that throws, never breaks the caller', () => {
  const a = makeFolderConfiner({ resolve: () => { throw new Error('disk'); } });
  assert.equal(a('/x'), '');
  const b = makeFolderConfiner({ resolve: () => '', onRefused: () => { throw new Error('log'); }, why: () => { throw new Error('why'); } });
  assert.equal(b('/x'), '');
});

test('the log line names the folder, cut short, and never breaks on odd input', () => {
  const line = describeFolderOutside('/tmp/' + 'x'.repeat(1000), 'fuera de las carpetas de los documentales');
  assert.match(line, /^\[FolderGuard\] No es la carpeta de un documental \(fuera de las carpetas de los documentales\): "/);
  assert.ok(line.length < 460);
  assert.match(describeFolderOutside('a"b\nc', 'x'), /"a\\"b\\nc"$/);
});
