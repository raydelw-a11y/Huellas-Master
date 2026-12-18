// rebuildsOn422 now moves main for real (interleave): with failNext(422) main does not move, so the rebuild is byte-identical (same parent, tree, message and second), and the design does not require a different sha.
/**
 * Tests for server/docGitHub/voice.ts. The GithubApi is a small stub over createFakeGithub's fetch
 * (api.ts is written in parallel). Assumption: the fake serves GitHub-shaped JSON under
 * https://api.github.com/repos/<owner>/<repo>/... for the owner/repo passed to createFakeGithub.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createFakeGithub, gitBlobSha } from './fakeGithubMem.ts';
import {
  wantedVoiceNames, listRemoteTts, collectMissingVoice, uploadVoiceBlobs, pushVoiceOnly,
} from '../../server/docGitHub/voice.ts';
import type {
  GithubApi, GhResult, TreeEntry, VoiceDeps, DocGitHubState, PushCtx, DocGitHubDeps, OwnPushEntry,
} from '../../server/docGitHub/types.ts';

const BASE = 'https://api.github.com/repos/o/r';

function makeApi(fake: ReturnType<typeof createFakeGithub>) {
  const counts: Record<string, number> = {};
  const req = async (name: string, method: string, route: string, body?: unknown): Promise<GhResult<any>> => {
    counts[name] = (counts[name] || 0) + 1;
    let res: Response;
    try {
      res = await fake.fetch(`${BASE}/${route}`, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/vnd.github+json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e: any) {
      return { ok: false, status: 0, transient: true, error: String(e?.message || e) };
    }
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if ((res.ok === false)) return { ok: false, status: res.status, transient: res.status >= 500, error: text || String(res.status) };
    return { ok: true, status: res.status, data };
  };
  const map = <T>(r: GhResult<any>, f: (d: any) => T): GhResult<T> => (r.ok === true ? { ok: true, status: r.status, data: f(r.data) } : r);
  const api: GithubApi = {
    async checkRef() { throw new Error('no usado'); },
    async getRefSha() { return map(await req('getRefSha', 'GET', 'git/ref/heads/main'), (d) => d.object.sha); },
    async listCommits() { throw new Error('no usado'); },
    async getCommit(sha) {
      return map(await req('getCommit', 'GET', `commits/${sha}`), (d) => ({
        sha: d.sha, message: d.commit?.message ?? d.message ?? '',
        parents: (d.parents || []).map((p: any) => p?.sha ?? p),
        tree: d.commit?.tree?.sha ?? d.tree?.sha ?? '', committerDate: d.commit?.committer?.date ?? '',
        files: [], filesTruncated: false,
      }));
    },
    async getBlob() { throw new Error('no usado'); },
    async postBlob(bytes) {
      return map(await req('postBlob', 'POST', 'git/blobs', { content: bytes.toString('base64'), encoding: 'base64' }), (d) => ({ sha: d.sha }));
    },
    async getTree(sha, recursive) {
      return map(await req('getTree', 'GET', `git/trees/${sha}${recursive ? '?recursive=1' : ''}`), (d) => ({
        sha: d.sha, truncated: !!d.truncated,
        entries: (d.tree || []).map((e: any) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha }) as TreeEntry),
      }));
    },
    async postTree(baseTree, entries) {
      const tree = entries.map((e) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha }));
      return map(await req('postTree', 'POST', 'git/trees', baseTree ? { base_tree: baseTree, tree } : { tree }), (d) => ({ sha: d.sha }));
    },
    async postCommit(message, tree, parents) {
      return map(await req('postCommit', 'POST', 'git/commits', { message, tree, parents }), (d) => ({ sha: d.sha }));
    },
    async patchRef(sha) {
      return map(await req('patchRef', 'PATCH', 'git/refs/heads/main', { sha, force: false }), (d) => ({ sha: d?.object?.sha ?? sha }));
    },
    stats() { return { total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }; },
  };
  return { api, counts };
}

function setupFake() {
  const fake = createFakeGithub({ owner: 'o', repo: 'r', branch: 'main' });
  fake.commit({ 'data/documentaries.json': '[]', 'docs/tts-files/a.mp3': 'AAA', 'docs/index.html': '<html>' }, 'init');
  return fake;
}

async function headTreeOf(api: GithubApi, sha: string): Promise<string> {
  const c = await api.getCommit(sha);
  assert.ok(c.ok);
  return c.data.tree;
}

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), 'voice-test-'));
}

function voiceDeps(dirs: string[], over: Partial<VoiceDeps> = {}): VoiceDeps & { saved: number } {
  const v: any = { dirs, maxFile: 1000, maxBatch: 10000, reupload: new Set<string>(), saved: 0, blobShaCache: new Map(), ...over };
  v.saveReupload = () => { v.saved++; };
  return v;
}

function mkState(): DocGitHubState {
  return {
    etag: null, head: null, headTree: null, backlog: [], backlogSince: null, backoff: new Map(),
    bucket: { capacity: 60, refillPerHour: 600, take: () => true, available: () => 60 },
    ttsListing: null, voiceQueued: new Set(), lastVoiceCheckAt: 0, viewCache: new Map(), firstTickDone: false,
    failures: { consecutive: 0, total: 0, lastError: null, noticeSent: false },
    lastPushLatencyMs: null, lastTickAt: null, lastPushAt: null, lastPush: null,
  };
}

function mkCtx(api: GithubApi, v: VoiceDeps, opts: { token?: string | null } = {}) {
  const ownBlob = gitBlobSha('[]');
  const rec = { pushed: [] as any[], forgot: [] as string[], log: [] as OwnPushEntry[], msgs: [] as string[] };
  const live: any = {
    store: { getMeta: () => ({ ownMainPushes: [{ commit: 'c0', blob: ownBlob, seq: 7 }] }) },
    seq: () => 99,
    isOwnPushBlob: (b: any) => b === ownBlob,
    recordPushedHead: (commit: string, blob: string, seq: number) => rec.pushed.push({ commit, blob, seq }),
    forgetRefusedPush: (c: string) => rec.forgot.push(c),
  };
  const deps = {
    token: () => (opts.token === undefined ? 'tok' : opts.token),
    live, voice: v, now: () => 1000,
    ownPushLog: { has: () => false, append: (e: OwnPushEntry) => rec.log.push(e) },
    log: (m: string) => rec.msgs.push(m),
  } as unknown as DocGitHubDeps;
  const state = mkState();
  const ctx: PushCtx = {
    deps, api, state,
    ingest: async () => { throw new Error('no usado'); },
    canIngest: () => false, voiceEntries: async () => null,
  };
  return { ctx, rec, state, ownBlob };
}

test('voice.wantedVoiceNames follows the legacy URL rules', () => {
  const names = wantedVoiceNames([
    { masterAudioUrl: 'https://x.io/tts-files/v1.wav?t=1', audioTracks: [{ audioUrl: 'tts-files/v2.mp3' }, { audioUrl: 'tts-files/.h.mp3' }, { audioUrl: 'other/x.mp3' }] },
    null, { audioTracks: 'nope' },
  ]);
  assert.deepEqual([...names].sort(), ['v1.align.json', 'v1.mp3', 'v1.srt', 'v2.align.json', 'v2.mp3', 'v2.srt']);
});

test('voice.reuploadExemptFromListing, queued and size limits', () => {
  const d1 = tmp(); const d2 = tmp();
  try {
    writeFileSync(path.join(d2, 'a.mp3'), 'AAAA');
    writeFileSync(path.join(d1, 'b.mp3'), 'BBB');
    writeFileSync(path.join(d2, 'c.mp3'), 'x'.repeat(2000));
    writeFileSync(path.join(d1, 'q.mp3'), 'Q');
    writeFileSync(path.join(d1, 'e.mp3'), '');
    writeFileSync(path.join(d1, 'z.mp3'), 'Z');
    const v = voiceDeps([d1, d2], { reupload: new Set(['a.mp3']) });
    const listing = { commit: 'c', docsTreeSha: null, treeSha: null, names: new Set(['a.mp3', 'z.mp3']) };
    const out = collectMissingVoice(v, new Set(['a.mp3', 'b.mp3', 'c.mp3', 'q.mp3', 'e.mp3', 'z.mp3', 'n.mp3']), listing, new Set(['q.mp3']));
    assert.deepEqual(out.map((f) => f.name), ['a.mp3', 'b.mp3']);
    assert.equal(out[0].absPath, path.join(d2, 'a.mp3'));
    assert.equal(out[1].size, 3);
    const small = voiceDeps([d1, d2], { maxBatch: 5 });
    const out2 = collectMissingVoice(small, new Set(['a.mp3', 'b.mp3']), { ...listing, names: new Set() }, new Set());
    assert.deepEqual(out2.map((f) => f.name), ['a.mp3']);
  } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
});

test('voice.listRemoteTts lists via trees and caches by commit and tree sha', async () => {
  const fake = setupFake();
  const { api, counts } = makeApi(fake);
  const h1 = fake.head();
  const l1 = await listRemoteTts(api, h1, await headTreeOf(api, h1), null);
  assert.ok(l1.ok);
  assert.deepEqual([...l1.data.names], ['a.mp3']);
  assert.ok(l1.data.treeSha && l1.data.docsTreeSha);
  const before = counts.getTree || 0;
  const again = await listRemoteTts(api, h1, 'ignored', l1.data);
  assert.ok(again.ok);
  assert.equal(counts.getTree || 0, before, 'same commit → no call');
  fake.commit({ 'data/documentaries.json': '[{"id":"x"}]' }, 'Sync documentaries.json (1 documentales)');
  const h2 = fake.head();
  const tree2 = await headTreeOf(api, h2);
  const b2 = counts.getTree || 0;
  const l2 = await listRemoteTts(api, h2, tree2, l1.data);
  assert.ok(l2.ok);
  assert.equal((counts.getTree || 0) - b2, 1, 'docs tree unchanged → only the root tree is read');
  assert.equal(l2.data.commit, h2);
  assert.deepEqual([...l2.data.names], ['a.mp3']);
});

test('voice.uploadVoiceBlobs caches shas and reports failures', async () => {
  const fake = setupFake();
  const { api, counts } = makeApi(fake);
  const d = tmp();
  try {
    writeFileSync(path.join(d, 'b.mp3'), 'BBB');
    const v = voiceDeps([d]);
    const files = [{ name: 'b.mp3', absPath: path.join(d, 'b.mp3'), size: 3 }, { name: 'gone.mp3', absPath: path.join(d, 'gone.mp3'), size: 1 }];
    const r1 = await uploadVoiceBlobs(api, v, files);
    assert.deepEqual(r1.uploaded, ['b.mp3']);
    assert.equal(r1.entries[0].path, 'docs/tts-files/b.mp3');
    assert.equal(r1.entries[0].sha, gitBlobSha('BBB'));
    assert.deepEqual(r1.failed.map((f) => f.name), ['gone.mp3']);
    const r2 = await uploadVoiceBlobs(api, v, files.slice(0, 1));
    assert.equal(r2.entries[0].sha, r1.entries[0].sha);
    assert.equal(counts.postBlob, 1, 'second upload served from the cache');
    v.blobShaCache.clear();
    fake.failNext(/git\/blobs/, 500, 1);
    const r3 = await uploadVoiceBlobs(api, v, files.slice(0, 1));
    assert.equal(r3.entries.length, 0);
    assert.equal(r3.failed.length, 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('voice.V1.uploadWithin60s: voice-only commit lands with bookkeeping', async () => {
  const fake = setupFake();
  const { api } = makeApi(fake);
  const d = tmp();
  try {
    writeFileSync(path.join(d, 'b.mp3'), 'BBB');
    const v = voiceDeps([d], { reupload: new Set(['b.mp3']) });
    const { ctx, rec, state, ownBlob } = mkCtx(api, v);
    const r = await pushVoiceOnly(ctx, [{ name: 'b.mp3', absPath: path.join(d, 'b.mp3'), size: 3 }]);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.files, 1);
    assert.equal(r.attempts, 1);
    assert.equal(r.commit, fake.head());
    assert.equal(fake.read('docs/tts-files/b.mp3'), 'BBB');
    assert.equal(fake.read('docs/tts-files/a.mp3'), 'AAA');
    assert.equal(fake.read('data/documentaries.json'), '[]');
    assert.equal(state.head, r.commit);
    assert.ok(state.ttsListing?.names.has('b.mp3'));
    assert.equal(state.voiceQueued.size, 0);
    assert.equal(v.reupload.size, 0);
    assert.equal(v.saved, 1);
    assert.deepEqual(rec.pushed, [{ commit: r.commit, blob: ownBlob, seq: 7 }]);
    assert.equal(rec.log.length, 1);
    assert.equal(rec.log[0].by, 'voice');
    assert.equal(rec.log[0].commit, r.commit);
    assert.equal(typeof rec.log[0].at, 'number');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('voice.rebuildsOn422 and forgets the refused commit', async () => {
  const fake = setupFake();
  const { api, counts } = makeApi(fake);
  const d = tmp();
  try {
    writeFileSync(path.join(d, 'c.mp3'), 'CCC');
    const v = voiceDeps([d]);
    const { ctx, rec } = mkCtx(api, v);
    // Another device moves main just before our first PATCH → a real non-fast-forward 422.
    fake.interleave(() => { fake.commit({ 'docs/index.html': '<html>2' }, 'otro dispositivo'); });
    const r = await pushVoiceOnly(ctx, [{ name: 'c.mp3', absPath: path.join(d, 'c.mp3'), size: 3 }]);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.attempts, 2);
    assert.equal(counts.patchRef, 2);
    assert.equal(rec.forgot.length, 1);
    assert.notEqual(rec.forgot[0], r.commit);
    assert.equal(r.commit, fake.head());
    assert.equal(fake.read('docs/tts-files/c.mp3'), 'CCC');
    assert.equal(fake.read('docs/index.html'), '<html>2');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('voice.holds without token and skips an empty batch', async () => {
  const fake = setupFake();
  const { api, counts } = makeApi(fake);
  const v = voiceDeps([]);
  const noTok = mkCtx(api, v, { token: null });
  const r1 = await pushVoiceOnly(noTok.ctx, [{ name: 'x.mp3', absPath: '/nope/x.mp3', size: 1 }]);
  assert.equal(r1.ok, false);
  assert.equal(r1.skipped, 'hold');
  const r2 = await pushVoiceOnly(mkCtx(api, v).ctx, []);
  assert.equal(r2.skipped, 'none-missing');
  assert.equal(Object.keys(counts).length, 0, 'no API call');
});
