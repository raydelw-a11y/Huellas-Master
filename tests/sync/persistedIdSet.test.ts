import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersistedIdSet } from '../../server/persistedIdSet';

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-ids-')), 'doc-store', 'processed-commands.json');
}

test('ids survive a restart', () => {
  const file = tmpFile();
  const a = new PersistedIdSet(file);
  a.add('cmd-1').add('cmd-2');
  a.flush();
  const b = new PersistedIdSet(file);
  assert.equal(b.has('cmd-1'), true);
  assert.equal(b.has('cmd-2'), true);
  assert.equal(b.has('cmd-3'), false);
});

test('ids older than the retention are dropped', () => {
  const file = tmpFile();
  let now = 1_000_000_000;
  const a = new PersistedIdSet(file, { now: () => now, retentionMs: 1000 });
  a.add('old');
  now += 2000;
  a.add('new');
  a.flush();
  const b = new PersistedIdSet(file, { now: () => now, retentionMs: 1000 });
  assert.equal(b.has('old'), false);
  assert.equal(b.has('new'), true);
});

test('saving keeps ids another process saved meanwhile (on-disk union)', () => {
  const file = tmpFile();
  const a = new PersistedIdSet(file);
  const b = new PersistedIdSet(file);
  a.add('from-a');
  a.flush();
  b.add('from-b');
  b.flush();
  const c = new PersistedIdSet(file);
  assert.equal(c.has('from-a'), true);
  assert.equal(c.has('from-b'), true);
});

test('a missing or broken file starts empty', () => {
  const file = tmpFile();
  assert.equal(new PersistedIdSet(file).size, 0);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{broken');
  assert.equal(new PersistedIdSet(file).size, 0);
});

test('adds are saved shortly after, without an explicit flush', async () => {
  const file = tmpFile();
  const a = new PersistedIdSet(file, { saveDelayMs: 10 });
  a.add('cmd-9');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(new PersistedIdSet(file).has('cmd-9'), true);
});
