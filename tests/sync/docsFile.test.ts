import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DocsFileGuard,
  writeAtomicDurable,
  appendNotSaved,
  readNotSavedIndex,
  NOT_SAVED_REMOVED,
  replyWithClientLocalAudio,
  getHuellasStoreRoot,
} from '../../server/docsFile';

function tmpDir(prefix = 'huellas-docsfile-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const GOOD: any[] = [
  { id: 'doc-1', title: 'Prueba' },
  { id: 'doc-2', title: 'Otra' },
];

test('a good file is read as is and health stays ok', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD, null, 2));
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {} });
  const r = guard.read();
  assert.equal(r.health, 'ok');
  assert.equal(r.source, 'disk');
  assert.deepEqual(r.list, GOOD);
  assert.equal(guard.canWrite(), true);
});

test('a partial file gives the last good copy, never an empty list, and pauses writes', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  const text = JSON.stringify(GOOD, null, 2);
  fs.writeFileSync(file, text);
  const logs: string[] = [];
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: (m) => logs.push(m) });
  guard.read();
  fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2)));
  const r = guard.read();
  assert.equal(r.health, 'degraded');
  assert.equal(r.source, 'last-good');
  assert.deepEqual(r.list, GOOD);
  assert.equal(guard.canWrite(), false);
  assert.match(r.error || '', /invalid JSON/);
  assert.equal(logs.length, 1);
  // The returned list is a fresh copy: mutating it does not change the next fallback.
  r.list.push({ id: 'intruder' });
  assert.equal(guard.read().list.length, 2);
  // The file becomes valid again: writes resume.
  fs.writeFileSync(file, text);
  const back = guard.read();
  assert.equal(back.health, 'ok');
  assert.equal(guard.canWrite(), true);
});

test('git conflict markers are reported as such', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {} });
  guard.read();
  fs.writeFileSync(file, '[\n<<<<<<< HEAD\n{"id":"a"}\n=======\n{"id":"b"}\n>>>>>>> theirs\n]\n');
  const r = guard.read();
  assert.equal(r.health, 'degraded');
  assert.equal(r.error, 'git conflict markers');
  assert.deepEqual(r.list, GOOD);
});

test('a missing file after a good read keeps the last good copy', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {} });
  guard.read();
  fs.unlinkSync(file);
  const r = guard.read();
  assert.equal(r.health, 'degraded');
  assert.deepEqual(r.list, GOOD);
});

test('at boot a corrupt file falls back to the newest backup, read-only', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, '[{"id": "doc-1", "ti');
  const guard = new DocsFileGuard(file, {
    retryDelayMs: 1,
    bootRetryMs: 30,
    log: () => {},
    loadNewestBackupText: () => JSON.stringify(GOOD),
    hasAnyBackup: () => true,
  });
  const r = guard.read();
  assert.equal(r.source, 'backup');
  assert.equal(r.health, 'degraded');
  assert.deepEqual(r.list, GOOD);
  assert.equal(guard.canWrite(), false);
});

test('a missing file on a fresh install (no backups) is an empty, writable list', () => {
  const guard = new DocsFileGuard(path.join(tmpDir(), 'documentaries.json'), {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    hasAnyBackup: () => false,
  });
  const r = guard.read();
  assert.equal(r.health, 'ok');
  assert.deepEqual(r.list, []);
  assert.equal(guard.canWrite(), true);
});

test('a missing file at boot with backups present is degraded, never an empty writable list', () => {
  const guard = new DocsFileGuard(path.join(tmpDir(), 'documentaries.json'), {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    hasAnyBackup: () => true,
    loadNewestBackupText: () => JSON.stringify(GOOD),
  });
  const r = guard.read();
  assert.equal(r.health, 'degraded');
  assert.deepEqual(r.list, GOOD);
  assert.equal(guard.canWrite(), false);
});

test('an unchanged broken file does not wait again on every read', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const guard = new DocsFileGuard(file, { retryDelayMs: 200, bootRetryMs: 0, log: () => {} });
  guard.read();
  fs.writeFileSync(file, '[{');
  guard.read(); // the first failure waits once
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) guard.read();
  assert.ok(Date.now() - t0 < 150, 'repeated reads of the same broken file must not sleep');
});

test('after the settle time the unreadable bytes are kept in foreign/ and the last good copy written back', () => {
  const dir = tmpDir();
  const foreignDir = path.join(tmpDir('huellas-store-'), 'foreign');
  const file = path.join(dir, 'documentaries.json');
  const text = JSON.stringify(GOOD);
  fs.writeFileSync(file, text);
  let now = 1_000_000;
  const alerts: any[] = [];
  const guard = new DocsFileGuard(file, {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    now: () => now,
    healAfterMs: 30000,
    foreignDir,
    onAlert: (a) => alerts.push(a),
  });
  guard.read();
  fs.writeFileSync(file, '[{"id": "doc-1"');
  assert.equal(guard.read().health, 'degraded');
  now += 5000;
  assert.equal(guard.read().health, 'degraded');
  assert.equal(alerts.length, 0);
  now += 6000; // 11 s unreadable: one alert
  guard.read();
  guard.read();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].healed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '[{"id": "doc-1"');
  now += 20000; // past the 30 s settle
  const healed = guard.read();
  assert.equal(healed.health, 'ok');
  assert.equal(guard.canWrite(), true);
  assert.equal(guard.heals, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  const kept = fs.readdirSync(foreignDir);
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(foreignDir, kept[0]), 'utf8'), '[{"id": "doc-1"');
  assert.deepEqual(fs.readdirSync(dir), ['documentaries.json']);
});

test('git conflict markers heal at once', () => {
  const dir = tmpDir();
  const foreignDir = path.join(tmpDir('huellas-store-'), 'foreign');
  const file = path.join(dir, 'documentaries.json');
  const text = JSON.stringify(GOOD);
  fs.writeFileSync(file, text);
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {}, healAfterMs: 30000, foreignDir });
  guard.read();
  fs.writeFileSync(file, '[\n<<<<<<< HEAD\n{"id":"a"}\n=======\n{"id":"b"}\n>>>>>>> theirs\n]\n');
  const r = guard.read();
  assert.equal(r.health, 'ok');
  assert.deepEqual(r.list, GOOD);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.readdirSync(foreignDir).length, 1);
});

test('no heal while git is merging or rebasing; it heals once git is done', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'documentaries.json');
  const text = JSON.stringify(GOOD);
  fs.writeFileSync(file, text);
  let gitBusy = true;
  let now = 5_000_000;
  const guard = new DocsFileGuard(file, {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    now: () => now,
    healAfterMs: 30000,
    foreignDir: path.join(dir, 'foreign'),
    isGitOperationInProgress: () => gitBusy,
  });
  guard.read();
  fs.writeFileSync(file, '[\n<<<<<<< HEAD\n{"id":"a"}\n=======\n{"id":"b"}\n>>>>>>> theirs\n]\n');
  assert.equal(guard.read().health, 'degraded');
  assert.match(fs.readFileSync(file, 'utf8'), /<<<<<<< HEAD/);
  gitBusy = false;
  now += 1000;
  assert.equal(guard.read().health, 'ok');
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('a failing write-back is tried at most once a minute and the bad bytes are kept once', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'documentaries.json');
  const foreignDir = path.join(tmpDir('huellas-store-'), 'foreign');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  let now = 9_000_000;
  const guard = new DocsFileGuard(file, {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    now: () => now,
    healAfterMs: 0,
    foreignDir,
  });
  guard.read();
  fs.writeFileSync(file, '[{');
  fs.chmodSync(dir, 0o555); // the folder cannot be written: the write-back fails
  try {
    guard.read();
    now += 5000;
    guard.read();
    guard.read();
    assert.equal(fs.readdirSync(foreignDir).length, 1);
    assert.equal(guard.health, 'degraded');
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  now += 61000;
  assert.equal(guard.read().health, 'ok');
  assert.equal(fs.readdirSync(foreignDir).length, 1);
});

test('an unchanged unreadable file is not read again', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {} });
  guard.read();
  fs.writeFileSync(file, '[{' + ' '.repeat(5_000_000));
  guard.read();
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) guard.read();
  assert.ok(Date.now() - t0 < 200, 'reads of an unchanged broken file must not re-read 5 MB each time');
});

test('without a last good copy nothing is healed (a backup is never written over the file)', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, '[{');
  let now = 0;
  const guard = new DocsFileGuard(file, {
    retryDelayMs: 1,
    bootRetryMs: 0,
    log: () => {},
    now: () => now,
    healAfterMs: 1000,
    hasAnyBackup: () => true,
    loadNewestBackupText: () => JSON.stringify(GOOD),
  });
  guard.read();
  now += 5000;
  const r = guard.read();
  assert.equal(r.health, 'degraded');
  assert.equal(fs.readFileSync(file, 'utf8'), '[{');
});

test('noteWritten makes the written text the last good copy', () => {
  const file = path.join(tmpDir(), 'documentaries.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const guard = new DocsFileGuard(file, { retryDelayMs: 1, bootRetryMs: 0, log: () => {} });
  guard.read();
  const next = [...GOOD, { id: 'doc-3' }];
  const text = JSON.stringify(next);
  writeAtomicDurable(file, text);
  guard.noteWritten(text);
  fs.writeFileSync(file, '{broken');
  assert.deepEqual(guard.read().list, next);
});

test('writeAtomicDurable replaces the file and leaves no temp files', () => {
  const file = path.join(tmpDir(), 'sub', 'documentaries.json');
  writeAtomicDurable(file, 'first');
  writeAtomicDurable(file, Buffer.from('second'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'second');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['documentaries.json']);
});

test('appendNotSaved keeps the full body in a dated jsonl file', () => {
  const root = tmpDir('huellas-store-');
  const w = appendNotSaved(
    { reason: 'degraded', route: 'PUT /api/documentaries/:id', docId: 'doc-1', body: { topic: 'x' } },
    root
  );
  const dir = path.join(root, 'not-saved');
  // P1.3: next to the day's file, an index file and not-saved/latest/ (J16, J26).
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  assert.equal(files.length, 1);
  const line = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').trim());
  assert.equal(line.reason, 'degraded');
  assert.deepEqual(line.body, { topic: 'x' });
  assert.deepEqual(w, { ok: true, file: path.join(dir, files[0]), offset: 0, bytes: Buffer.byteLength(`${JSON.stringify(line)}\n`), bodyOmitted: false });
});

test('P1.3: appendNotSaved says where each line went, writes the index and not-saved/latest; the index reads newest first', () => {
  const root = tmpDir('huellas-store-');
  const w1 = appendNotSaved(
    { reason: 'store-paused', route: 'PUT /api/documentaries/:id', docId: 'doc-1', changed: { topic: 'x', clips: NOT_SAVED_REMOVED } },
    root
  );
  const w2 = appendNotSaved({ reason: 'degraded', docId: 'doc-1', body: { id: 'doc-1', topic: 'y', title: 'T', rev: 3, _patchKeys: ['topic'] } }, root);
  const w3 = appendNotSaved({ reason: 'degraded', route: 'POST /api/other' }, root);
  assert.ok(w1.ok && w2.ok && w3.ok);
  assert.equal(w1.file, w2.file);
  assert.equal(w2.offset, w1.bytes);
  assert.equal(w3.offset, w1.bytes + w2.bytes);
  const buf = fs.readFileSync(w2.file!);
  assert.equal(JSON.parse(buf.subarray(w2.offset, w2.offset + w2.bytes).toString('utf8')).body.topic, 'y', 'the line is at its offset');
  // The index: metadata only, newest first, bounded.
  const idx = readNotSavedIndex(root, { sinceMs: 0, limit: 10 });
  assert.deepEqual(
    idx.map((l) => [l.reason, l.docId, l.offset, l.file]),
    [
      ['degraded', undefined, w3.offset, w3.file],
      ['degraded', 'doc-1', w2.offset, w2.file],
      ['store-paused', 'doc-1', 0, w1.file],
    ]
  );
  assert.ok(idx.every((l) => !('body' in l)));
  assert.equal(readNotSavedIndex(root, { sinceMs: 0, limit: 1 }).length, 1);
  assert.deepEqual(readNotSavedIndex(root, { sinceMs: Date.now() + 60_000, limit: 10 }), []);
  assert.deepEqual(readNotSavedIndex(path.join(root, 'none'), { sinceMs: 0, limit: 10 }), []);
  // latest/: the newest value per top-level key; body keys limited to _patchKeys; rev and _ keys never.
  const latest = JSON.parse(fs.readFileSync(path.join(root, 'not-saved', 'latest', 'doc-1.json'), 'utf8'));
  assert.equal(latest.docId, 'doc-1');
  assert.deepEqual(Object.keys(latest.keys).sort(), ['clips', 'topic']);
  assert.deepEqual([latest.keys.topic.value, latest.keys.topic.reason], ['y', 'degraded']);
  assert.deepEqual(latest.keys.clips.value, { $removed: true });
  assert.equal(latest.keys.clips.route, 'PUT /api/documentaries/:id');
});

test('P1.3: appendNotSaved never throws; a root it cannot write gives ok:false with the error code', () => {
  const base = tmpDir('huellas-store-');
  const root = path.join(base, 'a-file');
  fs.writeFileSync(root, 'x');
  const w = appendNotSaved({ reason: 'degraded', docId: 'doc-1', body: { topic: 'kept nowhere' } }, root);
  assert.equal(w.ok, false);
  assert.equal(w.file, null);
  assert.match(String(w.error), /^(ENOTDIR|EEXIST)\b/);
});

test('the store root honours HUELLAS_STORE_DIR and otherwise lives outside the checkout', () => {
  assert.equal(getHuellasStoreRoot({ HUELLAS_STORE_DIR: '/tmp/x' } as any), '/tmp/x');
  assert.match(getHuellasStoreRoot({} as any), /Library\/Application Support\/HuellasMaster$/);
});

// R0b: the reply keeps tab-local audio that only the portability sanitizer removed.
const stripLocalAudio = (doc: any) => {
  const out = { ...doc };
  if (Array.isArray(out.sunoTracks)) {
    out.sunoTracks = out.sunoTracks.map((t: any) =>
      typeof t?.url === 'string' && t.url.startsWith('data:') && t.url.length > 60000 ? { ...t, url: '' } : t
    );
  }
  if (Array.isArray(out.audioTracks)) {
    out.audioTracks = out.audioTracks.filter((t: any) => !String(t?.id || '').startsWith('tts-folder-'));
  }
  if (typeof out.masterAudioUrl === 'string' && out.masterAudioUrl.startsWith('blob:')) out.masterAudioUrl = '';
  return out;
};

test('R0b: a fresh Suno data URL, a folder voice and a non-portable URL stay in the reply', () => {
  const bigDataUrl = 'data:audio/mpeg;base64,' + 'A'.repeat(3 * 1024 * 1024);
  const sent = {
    id: 'doc-1',
    topic: 'nuevo',
    sunoTracks: [{ id: 's1', url: bigDataUrl }],
    audioTracks: [
      { id: 'tts-folder-1', url: '/x.mp3' },
      { id: 't2', url: '/y.mp3' },
    ],
    masterAudioUrl: 'blob:http://localhost/abc',
  };
  const stored = { ...stripLocalAudio(sent), topic: 'nuevo', rev: 5 };
  const reply = replyWithClientLocalAudio(sent, stored, stripLocalAudio);
  assert.equal(reply.sunoTracks[0].url, bigDataUrl);
  assert.equal(reply.audioTracks.length, 2);
  assert.equal(reply.masterAudioUrl, 'blob:http://localhost/abc');
  assert.equal(reply.rev, 5);
});

test('R0b: a voice replaced by a guard is sent as stored', () => {
  const sent = { id: 'doc-1', masterAudioUrl: '/tts-files/otro-doc.mp3' };
  const stored = { id: 'doc-1', masterAudioUrl: '/tts-files/doc-1.mp3' };
  const reply = replyWithClientLocalAudio(sent, stored, stripLocalAudio);
  assert.equal(reply.masterAudioUrl, '/tts-files/doc-1.mp3');
});

test('R0b: fields the tab did not send come from the stored doc', () => {
  const sent = { id: 'doc-1', topic: 'a' };
  const stored = { id: 'doc-1', topic: 'b', sunoTracks: [{ id: 's' }] };
  assert.deepEqual(replyWithClientLocalAudio(sent, stored, stripLocalAudio), stored);
});
