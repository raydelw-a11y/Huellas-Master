/**
 * Tests for server/docGitHub/voiceRejected.ts and its use in voice.ts: a voice file GitHub refused (413/422) is
 * held by name and size instead of being read and sent again on every push.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createVoiceRejected, isPermanentVoiceReject, VOICE_REJECT_RETRY_AFTER_MS } from '../../server/docGitHub/voiceRejected.ts';
import { collectMissingVoice, uploadVoiceBlobs } from '../../server/docGitHub/voice.ts';
import type { GithubApi, VoiceDeps } from '../../server/docGitHub/types.ts';

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), 'voice-rejected-'));
}

test('voiceRejected.onlyContentRefusalsArePermanent', () => {
  for (const s of [413, 422]) assert.equal(isPermanentVoiceReject(s), true, String(s));
  for (const s of [0, 200, 401, 403, 404, 409, 429, 500, 502, 503]) assert.equal(isPermanentVoiceReject(s), false, String(s));
});

test('voiceRejected.holdsByNameAndSizeAndExpires', () => {
  let t = 1_000_000;
  const r = createVoiceRejected({ now: () => t });
  assert.equal(r.has('a.mp3', 10), false);
  assert.equal(r.add('a.mp3', 10, 422, 'too large'), true, 'the first refusal is news');
  assert.equal(r.has('a.mp3', 10), true);
  assert.equal(r.has('a.mp3', 11), false, 'a changed file is tried again at once');
  assert.equal(r.has('b.mp3', 10), false);
  assert.equal(r.add('a.mp3', 10, 422), false, 'a repeated refusal within the hold is not news');
  t += VOICE_REJECT_RETRY_AFTER_MS - 1;
  assert.equal(r.has('a.mp3', 10), true);
  t += 2;
  assert.equal(r.has('a.mp3', 10), false, 'after the hold it is tried once more');
  assert.equal(r.add('a.mp3', 10, 422), true, 'and a new refusal is logged again');
  assert.equal(r.has('a.mp3', 10), true);
  r.clear('a.mp3');
  assert.equal(r.has('a.mp3', 10), false);
  assert.deepEqual(r.entries(), []);
});

test('voiceRejected.survivesARestartAndABrokenFile', () => {
  const d = tmp();
  try {
    const file = path.join(d, 'sub', 'voice-rejected.json');
    const a = createVoiceRejected({ file, now: () => 5000 });
    a.add('/any/dir/big.mp3', 61710765, 422, 'x'.repeat(500));
    assert.ok(existsSync(file));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, 'big.mp3', 'only the base name is kept');
    assert.equal(saved[0].message.length, 200, 'the message is cut');
    const b = createVoiceRejected({ file, now: () => 6000 });
    assert.equal(b.has('big.mp3', 61710765), true, 'the hold is read back after a restart');
    assert.equal(b.has('big.mp3', 1), false);
    writeFileSync(file, '{ not json');
    const c = createVoiceRejected({ file, now: () => 6000 });
    assert.equal(c.has('big.mp3', 61710765), false, 'a broken file means no holds, never a crash');
    assert.equal(c.add('big.mp3', 61710765, 413), true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1, 'and the next save repairs it');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

function voiceDeps(dirs: string[], over: Partial<VoiceDeps> = {}): VoiceDeps {
  return { dirs, maxFile: 1000, maxBatch: 10000, reupload: new Set<string>(), saveReupload: () => {}, blobShaCache: new Map(), ...over };
}

test('voice.aRefusedFileIsNotCollectedAgainAndOthersStillAre', async () => {
  const d = tmp();
  try {
    writeFileSync(path.join(d, 'big.mp3'), 'B'.repeat(600));
    writeFileSync(path.join(d, 'ok.mp3'), 'ok');
    const rejected = createVoiceRejected({ now: () => 1000 });
    const v = voiceDeps([d], { rejected });
    const listing = { commit: 'c', docsTreeSha: null, treeSha: null, names: new Set<string>() };
    const wanted = new Set(['big.mp3', 'ok.mp3']);
    const first = collectMissingVoice(v, wanted, listing, new Set());
    assert.deepEqual(first.map((f) => f.name), ['big.mp3', 'ok.mp3']);

    let posts = 0;
    const api = {
      postBlob: async (bytes: Buffer) => {
        posts++;
        return bytes.length > 100
          ? { ok: false, status: 422, transient: false, error: 'Validation Failed' }
          : { ok: true, status: 201, data: { sha: 'a'.repeat(40) } };
      },
    } as unknown as GithubApi;
    const up = await uploadVoiceBlobs(api, v, first);
    assert.equal(posts, 2);
    assert.deepEqual(up.uploaded, ['ok.mp3'], 'the small file still goes up');
    assert.equal(up.failed.length, 1);
    assert.match(up.failed[0].error, /422/);
    assert.match(up.failed[0].error, /no se vuelve a intentar/);
    assert.equal(rejected.has('big.mp3', 600), true);

    const second = collectMissingVoice(v, wanted, listing, new Set());
    assert.deepEqual(second.map((f) => f.name), ['ok.mp3'], 'the refused file is not read and sent again');

    writeFileSync(path.join(d, 'big.mp3'), 'B'.repeat(50));
    const third = collectMissingVoice(v, wanted, listing, new Set());
    assert.deepEqual(third.map((f) => f.name), ['big.mp3', 'ok.mp3'], 'a smaller version of it is tried at once');
    const up3 = await uploadVoiceBlobs(api, voiceDeps([d], { rejected }), third);
    assert.deepEqual(up3.uploaded, ['big.mp3', 'ok.mp3']);
    assert.deepEqual(rejected.entries(), [], 'and once it is accepted the hold is gone');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('voice.aTransientFailureIsNeverHeld', async () => {
  const d = tmp();
  try {
    writeFileSync(path.join(d, 'v.mp3'), 'V'.repeat(10));
    const rejected = createVoiceRejected({ now: () => 1000 });
    const v = voiceDeps([d], { rejected });
    const listing = { commit: 'c', docsTreeSha: null, treeSha: null, names: new Set<string>() };
    for (const status of [401, 403, 429, 503, 0]) {
      const api = { postBlob: async () => ({ ok: false, status, transient: true, error: 'x' }) } as unknown as GithubApi;
      const up = await uploadVoiceBlobs(api, v, collectMissingVoice(v, new Set(['v.mp3']), listing, new Set()));
      assert.equal(up.failed.length, 1, String(status));
      assert.doesNotMatch(up.failed[0].error, /no se vuelve a intentar/);
    }
    assert.deepEqual(rejected.entries(), []);
    assert.equal(collectMissingVoice(v, new Set(['v.mp3']), listing, new Set()).length, 1, 'it is retried on the next push, as before');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
