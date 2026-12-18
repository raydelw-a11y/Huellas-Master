import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { MainBlobs, OwnPushLog, gitBlobShaOfBytes } from '../../server/docStore/mainBlobs.ts';

function tmpStore(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-mainblobs-'));
}

function blobOf(n: number): { bytes: Buffer; sha: string } {
  const bytes = Buffer.from(`${JSON.stringify([{ id: `doc-${n}`, n }], null, 2)}\n`, 'utf8');
  return { bytes, sha: gitBlobShaOfBytes(bytes) };
}

function commitOf(n: number): string {
  return String(n).padStart(40, '0');
}

function clock(start = 1_000): () => number {
  let t = start;
  return () => ++t;
}

function fileOf(dir: string, sha: string): string {
  return path.join(dir, 'main-blobs', `${sha}.json.gz`);
}

test('git blob sha matches git', () => {
  assert.equal(gitBlobShaOfBytes(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});

test('eviction is FIFO per class', () => {
  const dir = tmpStore();
  const mb = new MainBlobs(dir, { now: clock(), ownMax: 3, foreignMax: 2 });
  const own = [0, 1, 2, 3, 4].map(blobOf);
  const foreign = [10, 11, 12].map(blobOf);
  own.forEach((b, i) => assert.equal(mb.putOwn(b.sha, commitOf(i), 100 + i, b.bytes), true));
  foreign.forEach((b, i) => assert.equal(mb.putForeign(b.sha, commitOf(10 + i), 200 + i, b.bytes), true));

  const l = mb.list();
  assert.deepEqual(l.own.map((e) => e.blob), [own[4].sha, own[3].sha, own[2].sha]);
  assert.deepEqual(l.foreign.map((e) => e.blob), [foreign[2].sha, foreign[1].sha]);
  assert.equal(l.foreign[0].ingestedSeq, 202);
  assert.equal(l.own[0].seq, 104);

  assert.equal(mb.get(own[0].sha), null);
  assert.equal(mb.has(own[1].sha), false);
  assert.equal(mb.has(foreign[0].sha), false);
  assert.equal(fs.existsSync(fileOf(dir, own[0].sha)), false);
  assert.equal(fs.existsSync(fileOf(dir, foreign[0].sha)), false);
  assert.deepEqual(mb.get(own[4].sha), own[4].bytes);
  assert.deepEqual(mb.get(foreign[1].sha), foreign[1].bytes);

  // persisted
  const again = new MainBlobs(dir, { ownMax: 3, foreignMax: 2 });
  assert.deepEqual(again.list(), l);

  // the same blob again (another commit) moves to the front without a duplicate
  assert.equal(mb.putOwn(own[2].sha, commitOf(99), 199, own[2].bytes), true);
  assert.deepEqual(mb.list().own.map((e) => e.blob), [own[2].sha, own[4].sha, own[3].sha]);
  assert.equal(mb.list().own[0].commit, commitOf(99));
});

test('a blob both own and foreign keeps one file until both classes drop it', () => {
  const dir = tmpStore();
  const mb = new MainBlobs(dir, { now: clock(), ownMax: 1, foreignMax: 1 });
  const x = blobOf(1);
  const y = blobOf(2);
  const z = blobOf(3);
  assert.equal(mb.putOwn(x.sha, commitOf(1), 10, x.bytes), true);
  assert.equal(mb.putForeign(x.sha, commitOf(1), 11, x.bytes), true);
  assert.equal(fs.readdirSync(path.join(dir, 'main-blobs')).filter((n) => n.endsWith('.json.gz')).length, 1);

  assert.equal(mb.putOwn(y.sha, commitOf(2), 12, y.bytes), true);
  assert.deepEqual(mb.list().own.map((e) => e.blob), [y.sha]);
  assert.equal(fs.existsSync(fileOf(dir, x.sha)), true);
  assert.deepEqual(mb.get(x.sha), x.bytes);

  assert.equal(mb.putForeign(z.sha, commitOf(3), 13, z.bytes), true);
  assert.equal(fs.existsSync(fileOf(dir, x.sha)), false);
  assert.equal(mb.get(x.sha), null);
  assert.deepEqual(mb.get(y.sha), y.bytes);
  assert.deepEqual(mb.get(z.sha), z.bytes);
});

test('sha mismatch is a miss and the file is removed', () => {
  const dir = tmpStore();
  const mb = new MainBlobs(dir, { now: clock() });
  const a = blobOf(1);
  const other = blobOf(2);

  // bytes that are not the named blob are refused
  assert.equal(mb.putOwn(a.sha, commitOf(1), 10, other.bytes), false);
  assert.equal(mb.has(a.sha), false);

  assert.equal(mb.putOwn(a.sha, commitOf(1), 10, a.bytes), true);
  fs.writeFileSync(fileOf(dir, a.sha), zlib.gzipSync(other.bytes));
  assert.equal(mb.get(a.sha), null);
  assert.equal(fs.existsSync(fileOf(dir, a.sha)), false);
  assert.equal(mb.has(a.sha), false);
  assert.deepEqual(mb.list().own, []);

  // not gzip at all: also a miss
  assert.equal(mb.putForeign(a.sha, commitOf(1), 11, a.bytes), true);
  fs.writeFileSync(fileOf(dir, a.sha), 'not gzip');
  assert.equal(mb.get(a.sha), null);
  assert.deepEqual(mb.list().foreign, []);

  // fetched again: stored again
  assert.equal(mb.putOwn(a.sha, commitOf(1), 12, a.bytes), true);
  assert.deepEqual(mb.get(a.sha), a.bytes);
  assert.deepEqual(new MainBlobs(dir).get(a.sha), a.bytes);
});

test('a corrupt index recovers empty and keeps going', () => {
  const dir = tmpStore();
  const a = blobOf(1);
  const b = blobOf(2);
  const first = new MainBlobs(dir, { now: clock() });
  assert.equal(first.putOwn(a.sha, commitOf(1), 10, a.bytes), true);

  fs.writeFileSync(path.join(dir, 'main-blobs', 'index.json'), '{"v":1,"own":[{');
  const mb = new MainBlobs(dir, { now: clock() });
  assert.deepEqual(mb.list(), { own: [], foreign: [] });
  assert.equal(mb.get(a.sha), null);
  assert.equal(mb.has(a.sha), false);
  assert.equal(fs.existsSync(fileOf(dir, a.sha)), false, 'orphan swept');

  assert.equal(mb.putOwn(b.sha, commitOf(2), 20, b.bytes), true);
  const reopened = new MainBlobs(dir);
  assert.deepEqual(reopened.list().own.map((e) => e.blob), [b.sha]);
  assert.deepEqual(reopened.get(b.sha), b.bytes);

  // a wrong version is corrupt too
  fs.writeFileSync(path.join(dir, 'main-blobs', 'index.json'), JSON.stringify({ v: 2, own: [], foreign: [] }));
  assert.deepEqual(new MainBlobs(dir).list(), { own: [], foreign: [] });
});

test('OwnPushLog.has() after reopen, torn tail tolerated', () => {
  const dir = tmpStore();
  const log = new OwnPushLog(dir, { now: clock() });
  assert.equal(log.has(commitOf(1)), false);
  log.append({ commit: commitOf(1), blob: blobOf(1).sha, seq: 10, by: 'legacy' });
  log.append({ commit: commitOf(2), blob: blobOf(2).sha, seq: 11, by: 'canonical' });
  assert.equal(log.has(commitOf(1)), true);

  const reopened = new OwnPushLog(dir);
  assert.equal(reopened.has(commitOf(1)), true);
  assert.equal(reopened.has(commitOf(2)), true);
  assert.equal(reopened.has(commitOf(3)), false);
  assert.deepEqual(reopened.entries().map((e) => e.by), ['legacy', 'canonical']);

  // a crash mid-append leaves a half line: the next append starts on a new line
  fs.appendFileSync(path.join(dir, 'github-own-pushes.jsonl'), '{"commit":"dead');
  const afterCrash = new OwnPushLog(dir);
  afterCrash.append({ commit: commitOf(3), blob: blobOf(3).sha, seq: 12, by: 'canonical' });
  const last = new OwnPushLog(dir);
  assert.equal(last.has(commitOf(3)), true);
  assert.equal(last.has(commitOf(1)), true);
  assert.equal(last.entries().length, 3);
});
