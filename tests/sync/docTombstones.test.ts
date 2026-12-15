import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DocTombstones, parseTombstonesFile } from '../../server/docTombstones';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-tombs-'));
  return { file: path.join(dir, 'doc-store', 'tombstones.json'), deletedDir: path.join(dir, 'deleted') };
}

test('a delete keeps the content and the id stays deleted after a restart', () => {
  const s = tmpStore();
  let now = 1_800_000_000_000;
  const a = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  assert.equal(a.add({ id: 'doc-1', title: 'Uno' }, { id: 'doc-1', title: 'Uno', clips: [1, 2] }), true);
  assert.equal(a.has('doc-1'), true);
  const b = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  assert.equal(b.has('doc-1'), true);
  assert.deepEqual(b.newestKeptContent('doc-1'), { id: 'doc-1', title: 'Uno', clips: [1, 2] });
  assert.deepEqual(b.forAnswers().tombstones.map((t) => t.id), ['doc-1']);
});

test('undelete gives the content back, is listed as undeleted, and a later delete wins again', () => {
  const s = tmpStore();
  let now = 1_800_000_000_000;
  const t = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  t.add({ id: 'doc-2' }, { id: 'doc-2', title: 'Dos' });
  now += 1000;
  assert.deepEqual(t.undelete('doc-2'), { content: { id: 'doc-2', title: 'Dos' } });
  assert.equal(t.has('doc-2'), false);
  assert.deepEqual(t.forAnswers(), { tombstones: [], undeleted: ['doc-2'] });
  assert.equal(t.undelete('doc-2'), undefined);
  now += 1000;
  t.add({ id: 'doc-2' });
  assert.equal(t.has('doc-2'), true);
  assert.deepEqual(t.forAnswers().undeleted, []);
});

test('saving is an on-disk union: a second process never drops entries', () => {
  const s = tmpStore();
  const now = () => 1_800_000_000_000;
  const a = new DocTombstones(s.file, s.deletedDir, { now, log: () => {} });
  const b = new DocTombstones(s.file, s.deletedDir, { now, log: () => {} });
  a.add({ id: 'doc-a' });
  b.add({ id: 'doc-b' });
  const c = new DocTombstones(s.file, s.deletedDir, { now, log: () => {} });
  assert.deepEqual(c.ids().sort(), ['doc-a', 'doc-b']);
});

test('a remote tombstone is ingested unless the Mac undeleted that id afterwards', () => {
  const s = tmpStore();
  let now = 1_800_000_000_000;
  const t = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  const remoteOld = { tombstones: [{ id: 'doc-x', deletedAt: new Date(now - 5000).toISOString(), title: 'X' }] };
  t.add({ id: 'doc-x' });
  now += 1000;
  t.undelete('doc-x');
  // The GitHub file still has the old tombstone (the Mac has not pushed yet): ignored.
  assert.deepEqual(t.ingestRemote(remoteOld), []);
  assert.equal(t.has('doc-x'), false);
  // A Pages tab deletes another doc: it becomes a tombstone here, and its current content is kept.
  now += 1000;
  const added = t.ingestRemote(
    { tombstones: [{ id: 'doc-y', deletedAt: new Date(now).toISOString(), title: 'Y' }] },
    (id) => ({ id, title: 'Y' })
  );
  assert.deepEqual(added, ['doc-y']);
  assert.equal(t.has('doc-y'), true);
  assert.deepEqual(t.newestKeptContent('doc-y'), { id: 'doc-y', title: 'Y' });
  // A Pages tab deleting the undeleted doc again, after the undelete, wins.
  now += 1000;
  assert.deepEqual(t.ingestRemote({ tombstones: [{ id: 'doc-x', deletedAt: new Date(now).toISOString() }] }), ['doc-x']);
});

test('the public file lists live tombstones and recent undeletes, and parses back', () => {
  const s = tmpStore();
  let now = 1_800_000_000_000;
  const t = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  t.add({ id: 'doc-1', title: 'Uno' });
  t.add({ id: 'doc-2' });
  now += 10;
  t.undelete('doc-2');
  const shape = parseTombstonesFile(JSON.parse(t.toPublicJson()));
  assert.deepEqual(shape.tombstones.map((x) => [x.id, x.title]), [['doc-1', 'Uno']]);
  assert.deepEqual(shape.undeleted.map((x) => x.id), ['doc-2']);
  now += 366 * 24 * 3600 * 1000;
  assert.deepEqual(parseTombstonesFile(JSON.parse(t.toPublicJson())).undeleted, []);
});

test('bad input is ignored', () => {
  assert.deepEqual(parseTombstonesFile(null), { tombstones: [], undeleted: [] });
  assert.deepEqual(parseTombstonesFile({ tombstones: [{ id: '../x', deletedAt: '2026-01-01' }, { id: 'ok' }] }), {
    tombstones: [],
    undeleted: [],
  });
  const s = tmpStore();
  const t = new DocTombstones(s.file, s.deletedDir, { log: () => {} });
  assert.equal(t.add({ id: '' }), false);
  assert.equal(t.has(undefined), false);
});

test('P1.3: a change whose save fails is taken back (memory stays equal to the file) and thrown; version moves', () => {
  const s = tmpStore();
  const now = 1_800_000_000_000;
  const t = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  const v0 = t.version;
  t.add({ id: 'doc-1' });
  assert.ok(t.version > v0, 'an add moves the version');
  const v1 = t.version;
  const dir = path.dirname(s.file);
  fs.chmodSync(dir, 0o555);
  try {
    assert.throws(() => t.add({ id: 'doc-2' }, { id: 'doc-2', title: 'Dos' }), /EACCES|EPERM/);
    assert.throws(() => t.undelete('doc-1'), /EACCES|EPERM/);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.equal(t.has('doc-2'), false, 'never hides a doc the file does not');
  assert.equal(t.has('doc-1'), true, 'the failed undelete is taken back');
  assert.ok(t.version > v1, 'caches keyed on the version are dropped either way');
  const again = new DocTombstones(s.file, s.deletedDir, { log: () => {} });
  assert.deepEqual([again.has('doc-1'), again.has('doc-2')], [true, false]);
  assert.deepEqual(t.forAnswers().undeleted, []);
});

test('F06: a delete keeps its copy atomically (a failed write leaves no torn file); keptContentOfCurrentDelete reads that copy only', () => {
  const s = tmpStore();
  let now = 1_800_000_000_000;
  const t = new DocTombstones(s.file, s.deletedDir, { now: () => now, log: () => {} });
  t.add({ id: 'doc-1' }, { id: 'doc-1', v: 1 });
  assert.deepEqual(t.keptContentOfCurrentDelete('doc-1'), { id: 'doc-1', v: 1 });
  now += 1000;
  t.undelete('doc-1');
  assert.equal(t.keptContentOfCurrentDelete('doc-1'), null, 'not deleted now');
  // The second delete's copy cannot be written (a full disk under deleted/): the delete itself still happens.
  now += 1000;
  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const fdPaths = new Map<number, string>();
  (fs as any).openSync = (p: any, ...rest: any[]) => {
    const fd = (realOpen as any)(p, ...rest);
    fdPaths.set(fd, String(p));
    return fd;
  };
  (fs as any).writeSync = (fd: number, ...rest: any[]) => {
    if ((fdPaths.get(fd) || '').startsWith(s.deletedDir)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return (realWrite as any)(fd, ...rest);
  };
  try {
    assert.equal(t.add({ id: 'doc-1' }, { id: 'doc-1', v: 2 }), true);
  } finally {
    (fs as any).openSync = realOpen;
    (fs as any).writeSync = realWrite;
  }
  assert.equal(t.has('doc-1'), true);
  const files = fs.readdirSync(s.deletedDir);
  assert.equal(files.length, 1, `no empty or temp file left: ${files.join(',')}`);
  // Never the first delete's copy for the second delete (undelete would bring back an older content).
  assert.equal(t.keptContentOfCurrentDelete('doc-1'), null);
  assert.deepEqual(t.newestKeptContent('doc-1'), { id: 'doc-1', v: 1 }, 'what the any-copy reader returns');
  // A third delete with room again: its own copy.
  now += 1000;
  t.undelete('doc-1');
  now += 1000;
  t.add({ id: 'doc-1' }, { id: 'doc-1', v: 3 });
  assert.deepEqual(t.keptContentOfCurrentDelete('doc-1'), { id: 'doc-1', v: 3 });
  assert.equal(t.keptContentOfCurrentDelete(''), null);
  assert.equal(t.keptContentOfCurrentDelete('doc-404'), null);
});
