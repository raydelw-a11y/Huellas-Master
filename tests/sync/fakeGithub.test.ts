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
/**
 * How long a tsx child may take to start: the suite runs at background priority (taskpolicy -b) with its files in
 * parallel, where compiling and starting tsx took more than 30 s on this Mac.
 */
const TSX_START_MS = 120_000;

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

test('failNext hooks: 409/422 refuse without moving the ref, apply-then-502 moves it, blob GET 5xx, blob POST reset; times', async () => {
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
    // blob-post-reset (ensayo §20): no answer, the connection closed — fetch throws «fetch failed», as on a network
    // failure; logged with status 0, and the next POST works
    fake.failNext('blob-post-reset');
    await assert.rejects(gh(fake, 'POST', 'git/blobs', { content: 'x', encoding: 'utf-8' }), /fetch failed/);
    assert.equal(fake.requests().at(-1)?.status, 0);
    assert.equal(fake.requests().at(-1)?.path.endsWith('/git/blobs'), true);
    assert.equal((await gh(fake, 'POST', 'git/blobs', { content: 'x', encoding: 'utf-8' })).status, 201);
    assert.throws(() => fake.failNext('bogus' as any));
    assert.deepEqual([...FAIL_KINDS].sort(), ['blob-get-5xx', 'blob-post-reset', 'patch-409', 'patch-422', 'patch-apply-then-502']);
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

test('setContentsSha: the Contents API (listing and file) reports the given sha while set; trees, blobs, fileSha and the PUT check keep the real one', async () => {
  await withFake(async (fake) => {
    const docs = '[{"id":"doc-1"}]';
    fake.seed({ 'data/documentaries.json': docs, 'data/other.json': '{}' });
    const real = gitBlobSha(docs);
    assert.equal(fake.fileSha('data/documentaries.json'), real);
    assert.equal(fake.fileSha('data/missing.json'), null);
    const stale = 'c'.repeat(40);
    fake.setContentsSha('data/documentaries.json', stale);
    // getServerGitHubFileSha (the 4.5 s tick) reads the folder listing: it now sees a version it does not know
    const dir = await gh(fake, 'GET', `contents/data?ref=main&t=${Date.now()}`);
    assert.equal(dir.json.find((it: any) => it.name === 'documentaries.json').sha, stale);
    assert.equal(dir.json.find((it: any) => it.name === 'other.json').sha, gitBlobSha('{}'), 'only that path');
    const file = await gh(fake, 'GET', 'contents/data/documentaries.json');
    assert.equal(file.json.sha, stale);
    assert.equal(Buffer.from(file.json.content, 'base64').toString('utf8'), docs, "the bytes stay the head's");
    // The pull still reads the real head: same tree entry, same blob
    const { remoteRawText, tree } = await pullLikeServer(fake);
    assert.equal(remoteRawText, docs);
    assert.equal(tree.tree.find((e: any) => e.path === 'data/documentaries.json').sha, real, 'the trees keep the real sha');
    assert.equal(fake.fileSha('data/documentaries.json'), real);
    // PUT compares with the real sha, as GitHub does
    const content = Buffer.from('[]', 'utf8').toString('base64');
    assert.equal((await gh(fake, 'PUT', 'contents/data/documentaries.json', { message: 'm', content, sha: stale })).status, 409);
    fake.setContentsSha('data/documentaries.json', null);
    assert.equal((await gh(fake, 'GET', 'contents/data')).json.find((it: any) => it.name === 'documentaries.json').sha, real, 'null restores it');
    assert.throws(() => fake.setContentsSha('data/documentaries.json', 'not-a-sha'));
    assert.throws(() => fake.setContentsSha('../x', stale));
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
    while (!out.includes('\n') && child.exitCode === null && Date.now() - t0 < TSX_START_MS) await new Promise((r) => setTimeout(r, 50));
    assert.ok(out.includes('\n'), `no url line after ${Date.now() - t0} ms (stderr: ${err})`);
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
    const stale = 'd'.repeat(40);
    const setSha = (body: unknown) => fetch(`${url}/__fake/contents-sha`, { method: 'POST', body: JSON.stringify(body) });
    assert.equal((await setSha({ path: 'data/documentaries.json', sha: stale })).status, 200);
    assert.equal((await (await fetch(`${url}/repos/a/b/contents/data`)).json())[0].sha, stale, 'a stale Contents answer for the rehearsal');
    assert.equal((await setSha({ path: 'data/documentaries.json', sha: 'nope' })).status, 400);
    assert.equal((await setSha({ path: 'data/documentaries.json', sha: null })).status, 200);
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
    const r = spawnSync(process.execPath, [tsxCli, path.join(HERE, 'fakeGithub.ts'), ...args], { encoding: 'utf8', timeout: TSX_START_MS });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
  }
});

// ── the E2E harness's own helpers (scripts/test-sync-e2e.mjs, imported without running the E2E) ──

let harnessModule: Promise<any> | null = null;
/** The harness module; the flag keeps its main() from starting a run. */
function loadHarness(): Promise<any> {
  if (!harnessModule) {
    (globalThis as any).__HUELLAS_E2E_IMPORT_ONLY__ = true;
    harnessModule = import('../../scripts/test-sync-e2e.mjs');
  }
  return harnessModule;
}

test('E2E harness: heavy children start under taskpolicy -b (nice 15 only without it), and waits then default to ×3', async () => {
  const e2e = await loadHarness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-prioridad-'));
  try {
    const taskpolicy = path.join(dir, 'taskpolicy');
    const nice = path.join(dir, 'nice');
    fs.writeFileSync(taskpolicy, '');
    fs.writeFileSync(nice, '');
    const missing = path.join(dir, 'no-existe');
    const argv = ['/ruta/node', 'node_modules/tsx/dist/cli.mjs', 'server.ts'];
    assert.deepEqual(e2e.lowPriorityCommand(argv, { taskpolicy, nice }), { argv: [taskpolicy, '-b', ...argv], how: 'taskpolicy -b' });
    assert.deepEqual(e2e.lowPriorityCommand(argv, { taskpolicy: missing, nice }), { argv: [nice, '-n', '15', ...argv], how: 'nice 15' });
    assert.deepEqual(e2e.lowPriorityCommand(argv, { taskpolicy: missing, nice: missing }), { argv, how: 'normal' });
    if (fs.existsSync('/usr/sbin/taskpolicy')) assert.equal(e2e.lowPriorityCommand(argv).how, 'taskpolicy -b', 'the default on this Mac');
    assert.equal(e2e.defaultTimeoutScale('taskpolicy -b'), 3);
    assert.equal(e2e.defaultTimeoutScale('nice 15'), 1);
    assert.equal(e2e.defaultTimeoutScale('normal'), 1);
    assert.equal(e2e.parseArgs([]).timeoutScale, null, 'without --timeout-scale main() takes the default for the priority');
    assert.equal(e2e.parseArgs(['--timeout-scale', '2']).timeoutScale, 2);
    assert.throws(() => e2e.parseArgs(['--timeout-scale', '0']), /--timeout-scale/);
    assert.deepEqual([e2e.parseArgs([]).loadWaitMin, e2e.parseArgs(['--load-wait', '0']).loadWaitMin], [20, 0]);
    assert.equal(e2e.parseArgs(['--load-log', dir]).loadLog, dir);
    assert.throws(() => e2e.parseArgs(['--load-wait', '-1']), /--load-wait/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'E2E harness: under taskpolicy -b the child keeps its pid (taskpolicy execs it) and runs at background priority (ps PRI 4), and so does its own child',
  { skip: process.platform !== 'darwin' || !fs.existsSync('/usr/sbin/taskpolicy') },
  async (t) => {
    const e2e = await loadHarness();
    // Like tsx: a parent that starts the real work as its child
    const script = "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>{},8000)";
    const { argv, how } = e2e.lowPriorityCommand([process.execPath, '-e', script]);
    assert.equal(how, 'taskpolicy -b');
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
    // Control: a plain child of this test runner, at whatever priority the runner has
    const control = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { stdio: 'ignore' });
    let grandchild = 0;
    try {
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const t0 = Date.now();
      while (!out.includes('\n') && child.exitCode === null && Date.now() - t0 < TSX_START_MS) await new Promise((r) => setTimeout(r, 50));
      grandchild = Number(out.trim());
      assert.ok(grandchild > 0, 'the child printed its own child pid');
      const ps = (pid: number) => spawnSync('ps', ['-o', 'pri=,comm=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
      const own = ps(child.pid as number);
      assert.match(own, /^\d+\s+\S*node$/, `taskpolicy exec'd node under the same pid (signals and kills reach it): ${own}`);
      const controlPri = Number(ps(control.pid as number).split(/\s+/)[0]);
      if (controlPri > 4) {
        assert.match(own, /^4\s/, `background priority: ${own} (a plain child runs at ${controlPri})`);
        assert.match(ps(grandchild), /^4\s/, 'its child inherits background priority');
      } else {
        // The runner itself runs at background priority (taskpolicy -b npm …): every child is at 4 anyway, so only the
        // exec part above proves something here; the command line itself is checked by the test before this one
        t.diagnostic(`the test runner runs at priority ${controlPri}: the priority part is not distinguishable here`);
      }
    } finally {
      child.kill('SIGKILL');
      control.kill('SIGKILL');
      if (grandchild > 0) {
        try {
          process.kill(grandchild, 'SIGKILL');
        } catch {}
      }
    }
  }
);

test("E2E harness: the baseline compares inventories without the run's UTC day (compare-YYYY-MM-DD.jsonl recorded on another day)", async () => {
  const e2e = await loadHarness();
  const rec = (recordedAt: string, startedAt: string | undefined, almacen: string[]) => ({
    fixture: 'f',
    ...(startedAt ? { startedAt } : {}),
    recordedAt,
    entries: [],
    files: {},
    inventory: { datos: ['data/config.json', 'data/documentaries.json'], almacen },
  });
  // As baseline-c1 recorded it on 12/13 (before this normalization: the day in the name, no startedAt)
  const old = rec('2026-12-13T21:48:55.832Z', undefined, ['doc-backups/#T#Z-boot.json.gz', 'doc-store/shadow/compare-2026-12-13.jsonl', 'doc-store/tombstones.json']);
  // A run two days later, recorded by this harness
  const names = ['doc-backups/20261215T014012345Z-boot.json.gz', 'doc-store/shadow/compare-2026-12-15.jsonl', 'doc-store/tombstones.json'];
  const days = e2e.utcDays(Date.parse('2026-12-15T01:40:00Z'), Date.parse('2026-12-15T01:41:00Z'));
  assert.deepEqual(days, ['2026-12-15']);
  const fresh = rec('2026-12-15T01:41:00.000Z', '2026-12-15T01:40:00.000Z', e2e.inventoryNames(names, days));
  assert.deepEqual(fresh.inventory.almacen, ['doc-backups/#T#Z-boot.json.gz', 'doc-store/shadow/compare-<día-utc>.jsonl', 'doc-store/tombstones.json']);
  assert.deepEqual(e2e.compareBaseline(old, fresh), { failures: [], warnings: [] }, 'no inventory warning for the day in the name');
  // A record made the old way on another day (the day still in the name) matches too
  const oldWay = rec('2026-12-15T01:41:00.000Z', undefined, ['doc-backups/#T#Z-boot.json.gz', 'doc-store/shadow/compare-2026-12-15.jsonl', 'doc-store/tombstones.json']);
  assert.deepEqual(e2e.compareBaseline(old, oldWay).warnings, []);
  // A run across UTC midnight writes two daily logs: one name after the normalization
  const across = e2e.utcDays(Date.parse('2026-12-15T23:59:30Z'), Date.parse('2026-12-16T00:00:40Z'));
  assert.deepEqual(across, ['2026-12-15', '2026-12-16']);
  assert.deepEqual(
    e2e.inventoryNames(['doc-store/shadow/compare-2026-12-15.jsonl', 'doc-store/shadow/compare-2026-12-16.jsonl'], across),
    ['doc-store/shadow/compare-<día-utc>.jsonl']
  );
  // Real differences still warn, and other dates are left alone
  const extra = rec('2026-12-15T01:41:00.000Z', '2026-12-15T01:40:00.000Z', [...fresh.inventory.almacen, 'doc-store/meta.json']);
  assert.deepEqual(e2e.compareBaseline(old, extra).warnings, ['almacen: archivos nuevos doc-store/meta.json']);
  assert.deepEqual(e2e.inventoryNames(['foreign/copia-2026-01-02.json'], days), ['foreign/copia-2026-01-02.json']);
});

test("E2E harness: the load check reads the logger's last line (swap per 20 s, apiMs errors) and falls back to os.loadavg without a fresh one", async () => {
  const e2e = await loadHarness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-carga-'));
  try {
    const line = (o: object) => `${JSON.stringify(o)}\n`;
    fs.writeFileSync(path.join(dir, 'carga-2026-12-13.jsonl'), line({ t: '2026-12-13 23:59:40', load: [99, 99, 99] }));
    fs.writeFileSync(
      path.join(dir, 'carga-2026-12-14.jsonl'),
      line({ t: '2026-12-14 23:18:19', gapS: 20, load: [30, 20, 10], pressure: 1, apiMs: 2 }) +
        line({
          t: '2026-12-14 23:18:39',
          gapS: 40,
          load: [7.98, 16.58, 22.17],
          pressure: 1,
          memMB: { free: 544, active: 5260, inactive: 5248, wired: 3576, compressor: 1745 },
          vmDelta: { pageins: 9, pageouts: 1, swapins: 7328, swapouts: 2912 },
          apiMs: { error: 'TimeoutError', ms: 15001 },
        }) +
        // a line still being written
        '{"t":"2026-12-14 23:18:59","load":[1'
    );
    const s = e2e.readLoadSample(dir, { now: Date.now(), pageSize: 4096 });
    assert.equal(s.source, 'registro');
    assert.deepEqual(s.load, [7.98, 16.58, 22.17], 'the last complete line of the newest file');
    assert.deepEqual([s.apiMs, s.apiError, s.pressure], [15001, 'TimeoutError', 1]);
    // (7328 + 2912) pages of 4 KB = 40 MB in 40 s → 20 MB per 20 s
    assert.equal(s.swapMB20s, 20);
    assert.deepEqual(e2e.loadVerdict(s), { ok: false, reasons: ['el servidor real tarda 15001 ms en /api/version (TimeoutError) (límite 200)'] });
    const text = e2e.describeLoad(s);
    for (const part of ['carga 7.98 / 16.58 / 22.17', 'presión 1', 'swap 20 MB/20 s', 'servidor real 15001 ms', 'libre 544 MB', 'inactiva 5.1 GB', 'comprimida 1.7 GB', '23:18:39']) {
      assert.ok(text.includes(part), `${part} in «${text}»`);
    }
    // The newer logger writes swapMB itself (with the real page size) and memLevel: swapMB wins over vmDelta. ('0]}'
    // ends the line that was still being written; the new line comes after it.)
    fs.appendFileSync(
      path.join(dir, 'carga-2026-12-14.jsonl'),
      '0]}\n' +
        line({
          t: '2026-12-14 23:19:19',
          gapS: 20,
          load: [3, 4, 5],
          pressure: 1,
          memLevel: 61,
          swapMB: 150,
          vmDelta: { swapins: 1, swapouts: 0 },
          apiMs: 3,
        })
    );
    const s2 = e2e.readLoadSample(dir, { now: Date.now(), pageSize: 4096 });
    assert.deepEqual([s2.load, s2.swapMB20s, s2.memLevel, s2.apiMs], [[3, 4, 5], 150, 61, 3]);
    assert.deepEqual(e2e.loadVerdict(s2).reasons, ['tráfico de swap 150 MB en 20 s (límite 100)']);
    assert.match(e2e.describeLoad(s2), /presión 1, memoria disponible 61 %, swap 150 MB\/20 s/);
    // A stale log (the logger stopped) or none at all: os.loadavg(), and the memory signals read directly
    const osReaders = () => ({ osPressure: () => 1, osSwap: () => ({ swapins: 1000, swapouts: 1000 }), swapState: { at: 0, counters: null }, sleepSync: () => {} });
    const stale = e2e.readLoadSample(dir, { now: Date.now() + 10 * 60 * 1000, osLoad: () => [1.5, 1, 0.5], ...osReaders() });
    assert.deepEqual([stale.source, stale.load, stale.pressure, stale.swapMB20s], ['os', [1.5, 1, 0.5], 1, 0]);
    assert.match(stale.why, /no se actualiza/);
    assert.match(e2e.describeLoad(stale), /^carga 1\.50 \/ 1\.00 \/ 0\.50, presión 1, swap 0 MB\/20 s \(os\.loadavg, sysctl y vm_stat; el registro de carga no se actualiza/);
    assert.equal(e2e.readLoadSample(path.join(dir, 'no-existe'), { osLoad: () => [2, 2, 2], ...osReaders() }).source, 'os');
    // Neither sysctl nor vm_stat readable: the load alone, said so
    const loadOnly = e2e.readLoadSample(path.join(dir, 'no-existe'), { osLoad: () => [2, 2, 2], osPressure: () => null, osSwap: () => null, swapState: { at: 0, counters: null }, sleepSync: () => {} });
    assert.deepEqual([loadOnly.pressure, loadOnly.swapMB20s], [null, null]);
    assert.match(e2e.describeLoad(loadOnly), /^carga 2\.00 \/ 2\.00 \/ 2\.00 \(os\.loadavg; no hay registro de carga/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E harness: a scenario starts only with the 1-min load < 16, pressure 1, swap < 100 MB in 20 s and apiMs < 200 (the start rule, pruebas-4)', async () => {
  const e2e = await loadHarness();
  assert.deepEqual({ ...e2e.LOAD_LIMITS }, { load1: 16, apiMs: 200, swapMB20s: 100, pressure: 2 });
  const quiet = { source: 'registro', load: [15.99, 30, 30], pressure: 1, apiMs: 199, apiError: '', swapMB20s: 99 };
  assert.deepEqual(e2e.loadVerdict(quiet), { ok: true, reasons: [] });
  assert.deepEqual(e2e.loadVerdict({ ...quiet, load: [16, 1, 1] }).reasons, ['carga de 1 min 16.0 (límite 16)']);
  assert.deepEqual(e2e.loadVerdict({ ...quiet, apiMs: 200 }).reasons, ['el servidor real tarda 200 ms en /api/version (límite 200)']);
  assert.deepEqual(e2e.loadVerdict({ ...quiet, apiMs: 499 }).reasons, ['el servidor real tarda 499 ms en /api/version (límite 200)']);
  assert.deepEqual(e2e.loadVerdict({ ...quiet, swapMB20s: 100 }).reasons, ['tráfico de swap 100 MB en 20 s (límite 100)']);
  assert.deepEqual(e2e.loadVerdict({ ...quiet, pressure: 2 }).reasons, ['presión de memoria 2 (aviso o crítica)']);
  // A refused connection to the live server (it is restarting) answers at once: not a load signal
  assert.equal(e2e.loadVerdict({ ...quiet, apiMs: 1, apiError: 'URLError' }).ok, true);
  // Without the logger: the load, and the pressure and swap read directly (apiMs unknown); an unread value is no reason
  const osQuiet = { source: 'os', load: [3, 2, 1], pressure: 1, apiMs: null, swapMB20s: 0 };
  assert.equal(e2e.loadVerdict(osQuiet).ok, true);
  assert.equal(e2e.loadVerdict({ ...osQuiet, load: [17, 2, 1] }).ok, false);
  assert.deepEqual(e2e.loadVerdict({ ...osQuiet, pressure: 4 }).reasons, ['presión de memoria 4 (aviso o crítica)']);
  assert.deepEqual(e2e.loadVerdict({ ...osQuiet, swapMB20s: 1600 }).reasons, ['tráfico de swap 1600 MB en 20 s (límite 100)']);
  assert.equal(e2e.loadVerdict({ ...osQuiet, pressure: null, swapMB20s: null }).ok, true);
});

test("E2E harness: without the logger, swap traffic is vm_stat's swap-ins plus swap-outs across the poll, else across two readings 2 s apart", async () => {
  const e2e = await loadHarness();
  const none = path.join(os.tmpdir(), `e2e-sin-registro-${process.pid}`);
  // 4 KB pages: 25 600 pages are 100 MB
  const readings: Array<{ swapins: number; swapouts: number }> = [];
  const sleeps: number[] = [];
  const swapState = { at: 0, counters: null };
  const sample = (now: number) =>
    e2e.readLoadSample(none, { now, pageSize: 4096, osLoad: () => [1, 1, 1], osPressure: () => 1, osSwap: () => readings.shift() ?? null, swapState, sleepSync: (ms: number) => sleeps.push(ms) });
  // First sample: no previous reading, so two readings 2 s apart (12 800 pages in 2 s → 500 MB per 20 s)
  readings.push({ swapins: 1000, swapouts: 2000 }, { swapins: 1000 + 6400, swapouts: 2000 + 6400 });
  const t0 = 1_000_000;
  const s1 = sample(t0);
  assert.deepEqual([s1.swapMB20s, sleeps], [500, [2000]]);
  assert.match(e2e.loadVerdict(s1).reasons.join(), /tráfico de swap 500 MB en 20 s/);
  // 30 s later (waitForQuietMac's poll): the delta since the previous reading, 2560 pages in 30 s → 7 MB per 20 s
  readings.push({ swapins: 1000 + 6400 + 2560, swapouts: 2000 + 6400 });
  const s2 = sample(t0 + 2000 + 30_000);
  assert.deepEqual([s2.swapMB20s, sleeps.length], [7, 1]);
  assert.equal(e2e.loadVerdict(s2).ok, true);
  // 5 min later the previous reading is too old for the delta: two readings again
  readings.push({ swapins: 50_000, swapouts: 50_000 }, { swapins: 50_000, swapouts: 50_000 });
  assert.deepEqual([sample(t0 + 5 * 60_000).swapMB20s, sleeps.length], [0, 2]);
  // vm_stat unreadable: unknown, never a reason to wait
  assert.equal(sample(t0 + 6 * 60_000).swapMB20s, null);
  // The real readers on this Mac
  if (process.platform === 'darwin') {
    const p = e2e.osMemoryPressure();
    assert.ok(p === null || [1, 2, 4].includes(p), `kern.memorystatus_vm_pressure_level: ${p}`);
    const c = e2e.osSwapCounters();
    assert.ok(c === null || (Number.isInteger(c.swapins) && Number.isInteger(c.swapouts)), `vm_stat: ${JSON.stringify(c)}`);
  }
});

test('E2E harness: before a scenario it waits for the load to drop, says why, and stops the run after --load-wait', async () => {
  const e2e = await loadHarness();
  let clock = 0;
  const now = () => clock;
  const sleepFn = async (ms: number) => {
    clock += ms;
  };
  const high = { source: 'registro', load: [40, 30, 20], pressure: 1, apiMs: 2, apiError: '', swapMB20s: 0 };
  const low = { ...high, load: [5, 10, 20] };
  const logs: string[] = [];
  const seq = [high, high, high, low];
  const r = await e2e.waitForQuietMac({ sample: () => seq.shift(), maxWaitMs: 20 * 60 * 1000, pollMs: 30_000, sleepFn, now, log: (m: string) => logs.push(m), what: 'i6' });
  assert.deepEqual([r.waitedMs, r.sample.load, r.ignored], [90_000, [5, 10, 20], false]);
  assert.match(logs[0], /^carga alta antes de i6: carga de 1 min 40\.0 \(límite 16\) — espera hasta 20\.0 min/);
  assert.match(logs[logs.length - 1], /^la carga bajó tras 1\.5 min: carga 5\.00/);
  // Never drops: LoadTooHighError after the limit, with the reasons; a reminder every 2 min meanwhile
  clock = 0;
  const waiting: string[] = [];
  await assert.rejects(
    e2e.waitForQuietMac({ sample: () => high, maxWaitMs: 5 * 60 * 1000, pollMs: 30_000, sleepFn, now, log: (m: string) => waiting.push(m), what: 'i6' }),
    (err: any) => err instanceof e2e.LoadTooHighError && /siguió cargada 5\.0 min antes de i6/.test(err.message) && err.reasons.length === 1 && err.sample === high
  );
  assert.equal(waiting.filter((m) => m.startsWith('sigue la carga alta')).length, 2);
  // A quiet Mac starts at once; --load-wait 0 records the load and goes on
  clock = 0;
  assert.deepEqual(await e2e.waitForQuietMac({ sample: () => low, maxWaitMs: 60_000, sleepFn, now }), { sample: low, waitedMs: 0, ignored: false });
  const ignored = await e2e.waitForQuietMac({ sample: () => high, maxWaitMs: 0, sleepFn, now });
  assert.deepEqual([ignored.waitedMs, ignored.ignored, clock], [0, true, 0]);
});

test("E2E harness (i6, G04): the tick's pull of the server's own head is told apart from a push reading it", async () => {
  const e2e = await loadHarness();
  const blob = 'a'.repeat(40);
  const req = (method: string, rest: string) => ({ method, path: `/repos/o/r/${rest}`, status: 200, at: 1 });
  const contents = req('GET', 'contents/data');
  const read = [req('GET', 'git/ref/heads/main'), req('GET', 'git/commits/c1'), req('GET', 'git/trees/t1'), req('GET', `git/blobs/${blob}`)];
  assert.equal(e2e.ownHeadPullSeen([], blob), 'waiting');
  assert.equal(e2e.ownHeadPullSeen([contents, ...read], blob), 'waiting', 'the pull counts once the next tick reads Contents (its merge is written)');
  assert.equal(e2e.ownHeadPullSeen([contents, ...read, contents], blob), 'pulled');
  assert.equal(e2e.ownHeadPullSeen([contents, ...read, req('POST', 'git/blobs'), contents], blob), 'push', 'a push reads the head too');
  assert.equal(e2e.ownHeadPullSeen([contents, req('PATCH', 'git/refs/heads/main')], blob), 'push');
  assert.equal(e2e.ownHeadPullSeen([contents, ...read.slice(0, 3), req('GET', `git/blobs/${'b'.repeat(40)}`), contents], blob), 'waiting', 'another head');
  assert.equal(e2e.ownHeadPullSeen([...read, contents], blob), 'waiting', 'a read before any Contents answer does not count');
});
