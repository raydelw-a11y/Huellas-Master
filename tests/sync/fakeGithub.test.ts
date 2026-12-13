import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FAIL_KINDS, gitBlobSha, startFakeGithub, type FakeGithub } from './fakeGithub.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

interface Answer {
  status: number;
  json: any;
  text: string;
  bytes: Buffer;
  headers: Headers;
}

/** One call to the fake's REST API, as server.ts makes it (token header, GitHub Accept). */
async function gh(fake: FakeGithub, method: string, rest: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${fake.url}/repos/raydelw-a11y/Huellas-Master/${rest}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'token test-mode-fake-token',
      'Content-Type': 'application/json',
      'User-Agent': 'HuellasMaster-Studio',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, bytes, headers: res.headers };
}

function gitAvailable(): boolean {
  return spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
}

async function withFake<T>(fn: (fake: FakeGithub) => Promise<T>, opts: Parameters<typeof startFakeGithub>[0] = {}): Promise<T> {
  const fake = await startFakeGithub(opts);
  try {
    return await fn(fake);
  } finally {
    await fake.close();
  }
}

/** server.ts's pull (fetchRemoteDocsBlobFromTree): ref → commit → recursive tree → raw blob. */
async function pullLikeServer(fake: FakeGithub) {
  const ref = await gh(fake, 'GET', `git/ref/heads/main?t=${Date.now()}`);
  if (ref.status === 404) return { latestCommitSha: null, baseTreeSha: null, remoteRawText: null, tree: null };
  assert.equal(ref.status, 200);
  const latestCommitSha = ref.json.object.sha;
  const commit = await gh(fake, 'GET', `git/commits/${latestCommitSha}?t=${Date.now()}`);
  assert.equal(commit.status, 200);
  const baseTreeSha = commit.json.tree.sha;
  const tree = await gh(fake, 'GET', `git/trees/${baseTreeSha}?recursive=1&t=${Date.now()}`);
  assert.equal(tree.status, 200);
  const entry = tree.json.tree.find((t: any) => t?.path === 'data/documentaries.json' && t?.sha);
  let remoteRawText: string | null = null;
  if (entry) {
    const blob = await gh(fake, 'GET', `git/blobs/${entry.sha}?t=${Date.now()}`, undefined, { Accept: 'application/vnd.github.raw+json' });
    assert.equal(blob.status, 200);
    remoteRawText = blob.text;
  }
  return { latestCommitSha, baseTreeSha, remoteRawText, tree: tree.json };
}

/** server.ts's push (CAS loop of syncDocumentariesWithGitHubServer(false)), with a hook before the ref PATCH. */
async function pushLikeServer(fake: FakeGithub, jsonStr: string, beforePatch?: (attempt: number) => void) {
  const statuses: number[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { latestCommitSha, baseTreeSha, remoteRawText } = await pullLikeServer(fake);
    if (remoteRawText !== null && remoteRawText.trim() === jsonStr.trim()) return { synced: true, statuses, unchanged: true };
    const blob = await gh(fake, 'POST', 'git/blobs', { content: jsonStr, encoding: 'utf-8' });
    assert.equal(blob.status, 201);
    const tree = await gh(fake, 'POST', 'git/trees', {
      base_tree: baseTreeSha,
      tree: [
        { path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: blob.json.sha },
        { path: 'docs/data/documentaries.json', mode: '100644', type: 'blob', sha: blob.json.sha },
      ],
    });
    assert.equal(tree.status, 201);
    const commit = await gh(fake, 'POST', 'git/commits', { message: 'Sync documentaries.json (1 documentales)', tree: tree.json.sha, parents: [latestCommitSha] });
    assert.equal(commit.status, 201);
    beforePatch?.(attempt);
    const patch = await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: commit.json.sha, force: false });
    statuses.push(patch.status);
    if (patch.status === 200) return { synced: true, statuses, unchanged: false };
    if (patch.status !== 409 && patch.status !== 422) return { synced: false, statuses, unchanged: false };
  }
  return { synced: false, statuses, unchanged: false };
}

test('blob ids are git ids (utf-8 and base64 uploads), and blobs read back raw or as JSON base64', async () => {
  await withFake(async (fake) => {
    const samples: Array<[Buffer, boolean]> = [
      [Buffer.alloc(0), true],
      [Buffer.from('hello\n'), true],
      [Buffer.from('Ñandú — «prueba» ✓\n'), true],
      [crypto.randomBytes(3000), false],
    ];
    for (const [bytes, isText] of samples) {
      const up = await gh(
        fake,
        'POST',
        'git/blobs',
        isText ? { content: bytes.toString('utf8'), encoding: 'utf-8' } : { content: bytes.toString('base64'), encoding: 'base64' }
      );
      assert.equal(up.status, 201);
      assert.equal(up.json.sha, gitBlobSha(bytes));
      if (gitAvailable()) {
        const real = spawnSync('git', ['hash-object', '--stdin'], { input: bytes, cwd: os.tmpdir() });
        assert.equal(real.status, 0, String(real.stderr));
        assert.equal(up.json.sha, String(real.stdout).trim(), 'same id as git hash-object');
      }
      const raw = await gh(fake, 'GET', `git/blobs/${up.json.sha}?t=1`, undefined, { Accept: 'application/vnd.github.raw+json' });
      assert.equal(raw.status, 200);
      assert.ok(raw.bytes.equals(bytes), 'raw Accept gives the bytes');
      const asJson = await gh(fake, 'GET', `git/blobs/${up.json.sha}`);
      assert.equal(asJson.status, 200);
      assert.equal(asJson.json.encoding, 'base64');
      assert.ok(Buffer.from(asJson.json.content, 'base64').equals(bytes));
      assert.equal(asJson.json.size, bytes.length);
    }
    assert.equal((await gh(fake, 'GET', `git/blobs/${'0'.repeat(40)}`)).status, 404);
    assert.equal((await gh(fake, 'POST', 'git/blobs', { encoding: 'utf-8' })).status, 422);
  });
});

test('tree ids are git ids, including git ordering of folders against similar file names', { skip: !gitAvailable() }, async () => {
  const files: Record<string, string> = {
    'a.txt': 'a\n',
    'dir/b.txt': 'b\n',
    'dir/sub/c.txt': 'c\n',
    'dir-x.txt': 'x\n',
    'dir.txt': '.\n',
    'docs/data/documentaries.json': '[]',
    'data/documentaries.json': '[]',
  };
  await withFake(async (fake) => {
    const commit = fake.seed(files);
    const c = await gh(fake, 'GET', `git/commits/${commit}`);
    assert.equal(c.status, 200);
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-tree-'));
    try {
      for (const [p, v] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repoDir, p)), { recursive: true });
        fs.writeFileSync(path.join(repoDir, p), v);
      }
      const run = (args: string[]) => {
        const r = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repoDir, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim();
      };
      run(['init', '-q']);
      run(['add', '-A']);
      assert.equal(c.json.tree.sha, run(['write-tree']), 'root tree id equals git write-tree');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

test('POST /git/trees overlays by path on base_tree (replace, add, delete), and an overlay that changes nothing keeps the tree id', async () => {
  await withFake(async (fake) => {
    const root = fake.seed({ 'data/documentaries.json': '[]', 'docs/data/documentaries.json': '[]', 'README.md': 'x\n' });
    const base = (await gh(fake, 'GET', `git/commits/${root}`)).json.tree.sha;
    const blob = await gh(fake, 'POST', 'git/blobs', { content: '[{"id":"a"}]', encoding: 'utf-8' });
    const t = await gh(fake, 'POST', 'git/trees', {
      base_tree: base,
      tree: [
        { path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: blob.json.sha },
        { path: 'docs/tts-files/a.mp3', mode: '100644', type: 'blob', content: 'mp3 bytes' },
        { path: 'README.md', mode: '100644', type: 'blob', sha: null },
      ],
    });
    assert.equal(t.status, 201);
    assert.notEqual(t.json.sha, base);
    const listed = await gh(fake, 'GET', `git/trees/${t.json.sha}?recursive=1`);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.truncated, false);
    const byPath = new Map<string, any>(listed.json.tree.map((e: any) => [e.path, e]));
    assert.equal(byPath.get('data/documentaries.json').sha, blob.json.sha);
    assert.equal(byPath.get('data/documentaries.json').type, 'blob');
    assert.equal(byPath.get('docs/data/documentaries.json').sha, gitBlobSha('[]'));
    assert.equal(byPath.get('docs/tts-files/a.mp3').sha, gitBlobSha('mp3 bytes'));
    assert.equal(byPath.get('docs').type, 'tree', 'folders are listed too, like GitHub');
    assert.equal(byPath.has('README.md'), false, 'sha null deletes');
    // ls-tree -r -t order: a folder before its contents
    const paths = listed.json.tree.map((e: any) => e.path);
    assert.ok(paths.indexOf('docs') < paths.indexOf('docs/data') && paths.indexOf('docs/data') < paths.indexOf('docs/data/documentaries.json'));
    // The flow-pc envelope writer treats tree.sha === base_tree as "nothing to commit".
    const same = await gh(fake, 'POST', 'git/trees', {
      base_tree: base,
      tree: [{ path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: gitBlobSha('[]') }],
    });
    assert.equal(same.status, 201);
    assert.equal(same.json.sha, base);
    // Validation
    assert.equal((await gh(fake, 'POST', 'git/trees', { base_tree: 'f'.repeat(40), tree: [] })).status, 422);
    assert.equal((await gh(fake, 'POST', 'git/trees', { base_tree: base, tree: [{ path: 'x', mode: '100644', type: 'blob', sha: 'e'.repeat(40) }] })).status, 422);
    assert.equal((await gh(fake, 'POST', 'git/trees', { base_tree: base, tree: [{ path: '../x', mode: '100644', type: 'blob', content: 'x' }] })).status, 422);
  });
});

test('refs: 404 before the branch exists; PATCH is a fast-forward only (422 «Update is not a fast forward»), force allowed', async () => {
  await withFake(async (fake) => {
    assert.equal((await gh(fake, 'GET', 'git/ref/heads/main')).status, 404);
    assert.equal(fake.headCommit(), '');
    const h0 = fake.seed({ 'data/documentaries.json': '[]' });
    const ref = await gh(fake, 'GET', `git/ref/heads/main?t=${Date.now()}`);
    assert.equal(ref.status, 200);
    assert.equal(ref.json.object.sha, h0);
    assert.equal((await gh(fake, 'GET', 'git/refs/heads/main')).json.object.sha, h0, 'plural form too');
    assert.equal((await gh(fake, 'GET', 'git/ref/heads/other')).status, 404);
    const tree0 = (await gh(fake, 'GET', `git/commits/${h0}`)).json.tree.sha;
    const mk = async (parents: string[], msg: string) => (await gh(fake, 'POST', 'git/commits', { message: msg, tree: tree0, parents })).json.sha as string;
    const c1 = await mk([h0], 'c1');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1, force: false })).status, 200);
    assert.equal(fake.headCommit(), c1);
    const stale = await mk([h0], 'stale');
    const refused = await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: stale, force: false });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.message, 'Update is not a fast forward');
    assert.equal(fake.headCommit(), c1);
    const c3 = await mk([c1], 'c3');
    const c4 = await mk([c3], 'c4');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c4, force: false })).status, 200, 'a descendant, not only a child');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: stale, force: true })).status, 200, 'force');
    assert.equal(fake.headCommit(), stale);
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: 'a'.repeat(40) })).status, 422);
    assert.equal((await gh(fake, 'POST', 'git/commits', { message: 'x', tree: 'b'.repeat(40), parents: [] })).status, 422);
    assert.equal((await gh(fake, 'POST', 'git/commits', { message: 'x', tree: tree0, parents: ['c'.repeat(40)] })).status, 422);
    const cj = await gh(fake, 'GET', `git/commits/${c4}`);
    assert.deepEqual(cj.json.parents.map((p: any) => p.sha), [c3]);
    assert.equal(cj.json.message, 'c4');
    assert.equal((await gh(fake, 'GET', `git/commits/${'d'.repeat(40)}`)).status, 404);
  });
});

test('failNext hooks: 409/422 refuse without moving the ref, apply-then-502 moves it, blob GET 5xx; times', async () => {
  await withFake(async (fake) => {
    const h0 = fake.seed({ 'data/documentaries.json': '[]' });
    const tree0 = (await gh(fake, 'GET', `git/commits/${h0}`)).json.tree.sha;
    const c1 = (await gh(fake, 'POST', 'git/commits', { message: 'c1', tree: tree0, parents: [h0] })).json.sha;
    fake.failNext('patch-409');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1 })).status, 409);
    assert.equal(fake.headCommit(), h0);
    fake.failNext('patch-422', 2);
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1 })).status, 422);
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1 })).status, 422);
    assert.equal(fake.headCommit(), h0);
    fake.failNext('patch-apply-then-502');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1 })).status, 502);
    assert.equal(fake.headCommit(), c1, 'applied, answer lost');
    assert.equal((await gh(fake, 'PATCH', 'git/refs/heads/main', { sha: c1 })).status, 200, 'hooks are used up');
    const blobSha = gitBlobSha('[]');
    fake.failNext('blob-get-5xx');
    assert.equal((await gh(fake, 'GET', `git/blobs/${blobSha}`, undefined, { Accept: 'application/vnd.github.raw+json' })).status, 502);
    assert.equal((await gh(fake, 'GET', `git/blobs/${blobSha}`, undefined, { Accept: 'application/vnd.github.raw+json' })).status, 200);
    assert.throws(() => fake.failNext('bogus' as any));
    assert.deepEqual([...FAIL_KINDS].sort(), ['blob-get-5xx', 'patch-409', 'patch-422', 'patch-apply-then-502']);
  });
});

test('truncated trees answer truncated:true (server.ts then uploads no voice files)', async () => {
  await withFake(async (fake) => {
    const h = fake.seed({ 'data/documentaries.json': '[]', 'docs/tts-files/v.mp3': 'x' });
    const tree = (await gh(fake, 'GET', `git/commits/${h}`)).json.tree.sha;
    assert.equal((await gh(fake, 'GET', `git/trees/${tree}?recursive=1`)).json.truncated, false);
    fake.setTruncatedTrees(true);
    const t = await gh(fake, 'GET', `git/trees/${tree}?recursive=1`);
    assert.equal(t.json.truncated, true);
    assert.ok(t.json.tree.some((e: any) => e.path === 'data/documentaries.json'), 'the docs entry is still listed');
    fake.setTruncatedTrees(false);
    assert.equal((await gh(fake, 'GET', `git/trees/${tree}?recursive=1`)).json.truncated, false);
  });
});

test('Contents API: folder listing (the tick), one file in base64, PUT create/update with the sha rules (viral texts, envelope)', async () => {
  await withFake(async (fake) => {
    assert.equal((await gh(fake, 'GET', 'contents/data?ref=main')).status, 404, 'empty repository');
    const docs = '[{"id":"doc-1"}]';
    fake.seed({ 'data/documentaries.json': docs, 'docs/data/documentaries.json': docs, 'docs/data/viral_clips_doc-1.json': '{"v":1}\n' });
    // getServerGitHubFileSha: the folder listing gives each file's blob sha
    const dir = await gh(fake, 'GET', `contents/data?ref=main&t=${Date.now()}`);
    assert.equal(dir.status, 200);
    assert.ok(Array.isArray(dir.json));
    const item = dir.json.find((it: any) => it.name === 'documentaries.json');
    assert.equal(item.sha, gitBlobSha(docs));
    assert.equal(item.type, 'file');
    assert.equal(item.path, 'data/documentaries.json');
    const rootList = await gh(fake, 'GET', 'contents');
    assert.deepEqual(rootList.json.map((e: any) => `${e.type}:${e.name}`).sort(), ['dir:data', 'dir:docs']);
    // pushViralPublicCopy: GET the file (sha + base64 content), then PUT with that sha
    const fileUrl = 'contents/docs/data/viral_clips_doc-1.json';
    const got = await gh(fake, 'GET', `${fileUrl}?ref=main&t=${Date.now()}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.encoding, 'base64');
    assert.equal(Buffer.from(got.json.content, 'base64').toString('utf8'), '{"v":1}\n');
    assert.equal(got.json.sha, gitBlobSha('{"v":1}\n'));
    const before = fake.headCommit();
    const content = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const noSha = await gh(fake, 'PUT', fileUrl, { message: 'Sync textos de viral clips', content: content('{"v":2}'), branch: 'main' });
    assert.equal(noSha.status, 422, 'an existing file needs its sha');
    const stale = await gh(fake, 'PUT', fileUrl, { message: 'Sync textos de viral clips', content: content('{"v":2}'), branch: 'main', sha: gitBlobSha('old') });
    assert.equal(stale.status, 409);
    assert.equal(fake.headCommit(), before);
    const ok = await gh(fake, 'PUT', fileUrl, { message: 'Sync textos de viral clips', content: content('{"v":2}'), branch: 'main', sha: got.json.sha });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.content.sha, gitBlobSha('{"v":2}'));
    assert.notEqual(fake.headCommit(), before);
    assert.equal(fake.readFile('docs/data/viral_clips_doc-1.json'), '{"v":2}');
    assert.equal(fake.history()[0].message, 'Sync textos de viral clips');
    assert.deepEqual(fake.history()[0].parents, [before]);
    // A new file: no sha needed (201)
    const created = await gh(fake, 'PUT', 'contents/docs/data/flow_pc_tunnel.enc.json', {
      message: 'chore(flow-pc): update AES-256-GCM encrypted tunnel envelope',
      content: content('{"enc":"x"}'),
      branch: 'main',
    });
    assert.equal(created.status, 201);
    assert.equal(fake.readFile('docs/data/flow_pc_tunnel.enc.json'), '{"enc":"x"}');
    assert.equal(fake.readFile('data/documentaries.json'), docs, 'other files kept');
    assert.equal((await gh(fake, 'GET', 'contents/docs/data/missing.json')).status, 404);
    assert.equal((await gh(fake, 'PUT', 'contents/x.json', { content: content('x') })).status, 422, 'message is required');
  });
});

test('commitAsPages puts a docs list given once at both doc paths (and tombstones), on top of the head', async () => {
  await withFake(async (fake) => {
    const h0 = fake.seed({ 'data/documentaries.json': '[]', 'docs/data/documentaries.json': '[]', 'README.md': 'r' });
    const list = JSON.stringify([{ id: 'doc-1', title: 'A' }], null, 2);
    const tombs = `${JSON.stringify({ version: 1, tombstones: [] }, null, 2)}\n`;
    const h1 = fake.commitAsPages({ 'data/documentaries.json': list, 'docs/data/doc-tombstones.json': tombs });
    assert.notEqual(h1, h0);
    const head = fake.head();
    assert.equal(head.commit, h1);
    assert.equal(head.files['data/documentaries.json'], list);
    assert.equal(head.files['docs/data/documentaries.json'], list);
    assert.equal(head.files['data/doc-tombstones.json'], tombs);
    assert.equal(head.files['docs/data/doc-tombstones.json'], tombs);
    assert.equal(head.files['README.md'], 'r');
    assert.deepEqual(fake.history()[0].parents, [h0]);
    assert.equal(fake.history()[0].author, 'GitHub Pages (fake)');
    // Both paths point at one blob, as a Pages push does.
    const tree = (await gh(fake, 'GET', `git/commits/${h1}`)).json.tree.sha;
    const entries = (await gh(fake, 'GET', `git/trees/${tree}?recursive=1`)).json.tree;
    const shaOf = (p: string) => entries.find((e: any) => e.path === p).sha;
    assert.equal(shaOf('data/documentaries.json'), shaOf('docs/data/documentaries.json'));
    // null deletes; readFile at an older commit
    const h2 = fake.commitAsPages({ 'README.md': null });
    assert.equal(fake.readFile('README.md'), null);
    assert.equal(fake.readFile('README.md', h1), 'r');
    assert.equal(fake.history().length, 3);
    assert.equal(fake.headCommit(), h2);
    // seed starts a new history (a root commit)
    const s = fake.seed({ 'x.txt': 'x' });
    assert.deepEqual(fake.history().map((h) => h.commit), [s]);
    assert.deepEqual(Object.keys(fake.head().files), ['x.txt']);
  });
});

test('the legacy server sequence works end to end: pull, push, a concurrent Pages push (CAS retry) and a lost PATCH answer', async () => {
  await withFake(async (fake) => {
    fake.seed({ 'data/documentaries.json': '[]', 'docs/data/documentaries.json': '[]' });
    // A plain push.
    const v1 = JSON.stringify([{ id: 'doc-1', title: 'v1' }], null, 2);
    const p1 = await pushLikeServer(fake, v1);
    assert.deepEqual(p1, { synced: true, statuses: [200], unchanged: false });
    assert.equal(fake.readFile('data/documentaries.json'), v1);
    assert.equal(fake.readFile('docs/data/documentaries.json'), v1);
    // A Pages push lands between the commit and the PATCH: 422, then the retry rebuilds on the new head.
    const v2 = JSON.stringify([{ id: 'doc-1', title: 'v2' }], null, 2);
    let pagesHead = '';
    const p2 = await pushLikeServer(fake, v2, (attempt) => {
      if (attempt === 1) pagesHead = fake.commitAsPages({ 'data/doc-tombstones.json': '{"tombstones":[]}\n' });
    });
    assert.deepEqual(p2.statuses, [422, 200]);
    assert.equal(fake.readFile('data/documentaries.json'), v2);
    assert.equal(fake.readFile('docs/data/doc-tombstones.json'), '{"tombstones":[]}\n', 'the Pages commit survives');
    assert.deepEqual(fake.history()[0].parents, [pagesHead]);
    // The PATCH is applied but its answer is lost: the next attempt finds GitHub already equal (no new commit).
    const v3 = JSON.stringify([{ id: 'doc-1', title: 'v3' }], null, 2);
    fake.failNext('patch-apply-then-502');
    const p3 = await pushLikeServer(fake, v3);
    assert.equal(p3.statuses[0], 502);
    const headAfterLost = fake.headCommit();
    assert.equal(fake.readFile('data/documentaries.json'), v3);
    const again = await pushLikeServer(fake, v3);
    assert.deepEqual(again, { synced: true, statuses: [], unchanged: true });
    assert.equal(fake.headCommit(), headAfterLost);
    // The request log counts calls by route.
    const reqs = fake.requests();
    assert.ok(reqs.some((r) => r.method === 'PATCH' && r.path === '/repos/raydelw-a11y/Huellas-Master/git/refs/heads/main' && r.status === 422));
    assert.ok(reqs.every((r) => !r.path.includes('?')), 'paths are logged without the query string');
    assert.ok(reqs.every((r) => typeof r.at === 'number' && r.at > 0));
  });
});

test('unknown routes, other owners and admin routes (off by default) answer 404 JSON; the body limit answers 413', async () => {
  await withFake(
    async (fake) => {
      fake.seed({ 'data/documentaries.json': '[]' });
      const r = await fetch(`${fake.url}/repos/raydelw-a11y/Huellas-Master/pulls`);
      assert.equal(r.status, 404);
      assert.equal((await r.json()).message, 'Not Found');
      assert.equal((await fetch(`${fake.url}/repos/someone/else/git/ref/heads/main`)).status, 404);
      assert.equal((await fetch(`${fake.url}/repos/RAYDELW-A11Y/huellas-master/git/ref/heads/main`)).status, 200, 'case-insensitive');
      assert.equal((await fetch(`${fake.url}/__fake/head`)).status, 404);
      assert.equal((await fetch(`${fake.url}/`)).status, 404);
      const big = await gh(fake, 'POST', 'git/blobs', { content: 'x'.repeat(5000), encoding: 'utf-8' });
      assert.equal(big.status, 413);
      const bad = await fetch(`${fake.url}/repos/raydelw-a11y/Huellas-Master/git/blobs`, { method: 'POST', body: '{nope' });
      assert.equal(bad.status, 400);
    },
    { owner: 'raydelw-a11y', repo: 'Huellas-Master', maxBodyBytes: 1024 }
  );
});

test('standalone CLI: --seed-dir and --seed-names, prints {"url"}, serves /__fake/head, /__fake/commit and /__fake/fail', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-cli-'));
  const seedDir = path.join(base, 'seed');
  const voices = path.join(base, 'voices');
  fs.mkdirSync(path.join(seedDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(seedDir, 'docs', 'data'), { recursive: true });
  fs.mkdirSync(voices, { recursive: true });
  fs.writeFileSync(path.join(seedDir, 'data', 'documentaries.json'), '[]');
  fs.writeFileSync(path.join(seedDir, 'docs', 'data', 'documentaries.json'), '[]');
  fs.writeFileSync(path.join(voices, 'voz_1.mp3'), crypto.randomBytes(64));
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(HERE, 'fakeGithub.ts'), '--port', '0', '--seed-dir', seedDir, '--seed-names', `${voices}=docs/tts-files`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const t0 = Date.now();
    while (!out.includes('\n') && child.exitCode === null && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 50));
    assert.ok(out.includes('\n'), `no url line (stderr: ${err})`);
    const { url, head } = JSON.parse(out.split('\n')[0]);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(head, /^[0-9a-f]{40}$/);
    const list = await (await fetch(`${url}/__fake/head?list=1`)).json();
    assert.deepEqual(list.entries.map((e: any) => e.path).sort(), ['data/documentaries.json', 'docs/data/documentaries.json', 'docs/tts-files/voz_1.mp3']);
    const committed = await (
      await fetch(`${url}/__fake/commit`, { method: 'POST', body: JSON.stringify({ files: { 'docs/data/documentaries.json': '[{"id":"p"}]' }, message: 'Pages' }) })
    ).json();
    assert.match(committed.commit, /^[0-9a-f]{40}$/);
    const full = await (await fetch(`${url}/__fake/head`)).json();
    assert.equal(full.commit, committed.commit);
    assert.equal(full.files['data/documentaries.json'], '[{"id":"p"}]', 'mirrored to data/');
    assert.equal((await fetch(`${url}/__fake/fail`, { method: 'POST', body: JSON.stringify({ kind: 'patch-422' }) })).status, 200);
    assert.equal((await fetch(`${url}/__fake/fail`, { method: 'POST', body: JSON.stringify({ kind: 'bogus' }) })).status, 400);
    assert.equal((await fetch(`${url}/__fake/truncated`, { method: 'POST', body: JSON.stringify({ on: true }) })).status, 200);
    const hist = await (await fetch(`${url}/__fake/history`)).json();
    assert.equal(hist.history.length, 2);
    const reqs = await (await fetch(`${url}/__fake/requests`)).json();
    assert.ok(reqs.requests.some((r: any) => r.path === '/__fake/commit'));
    // The REST side of the same process
    const dirList = await (await fetch(`${url}/repos/a/b/contents/data?ref=main`)).json();
    assert.equal(dirList[0].sha, gitBlobSha('[{"id":"p"}]'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the standalone CLI refuses port 4200 and unknown options (exit 2)', () => {
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  for (const args of [['--port', '4200'], ['--bogus']]) {
    const r = spawnSync(process.execPath, [tsxCli, path.join(HERE, 'fakeGithub.ts'), ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
  }
});
