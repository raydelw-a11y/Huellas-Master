import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGithub, gitBlobSha } from './fakeGithubMem.ts';

const BASE = 'https://api.github.com/repos/o/r';
const j = async (r: Response) => ({ status: r.status, body: r.status === 304 ? null : await r.json(), etag: r.headers.get('etag') });

test('fakeGithub: ref with ETag and 304, a device commit, the commit listing by path, blobs and contents', async () => {
  const gh = createFakeGithub({ seed: { 'data/documentaries.json': '[]', 'docs/tts-files/a.mp3': 'x' } });
  const ref = await j(await gh.fetch(`${BASE}/git/ref/heads/main`));
  assert.equal(ref.status, 200);
  assert.equal(ref.body.object.sha, gh.head());
  assert.equal((await gh.fetch(`${BASE}/git/ref/heads/main`, { headers: { 'If-None-Match': ref.etag! } })).status, 304);
  const c1 = gh.commit({ 'data/documentaries.json': '[{"id":"d"}]' }, 'Sync documentaries.json (1 documentales) [tab t1]');
  const c2 = gh.commit({ 'docs/tts-files/b.mp3': 'y' }, 'Sync audio de voz (1 archivo(s))');
  assert.equal(gh.head(), c2);
  const list = await j(await gh.fetch(`${BASE}/commits?sha=${c2}&path=data/documentaries.json&per_page=100`));
  assert.deepEqual(list.body.map((c: any) => c.sha).slice(0, 1), [c1], 'newest data commit first; the voice-only commit is not listed');
  const info = await j(await gh.fetch(`${BASE}/commits/${c1}`));
  assert.equal(info.body.files[0].filename, 'data/documentaries.json');
  assert.equal(info.body.files[0].sha, gitBlobSha('[{"id":"d"}]'));
  const blob = await j(await gh.fetch(`${BASE}/git/blobs/${info.body.files[0].sha}`));
  assert.equal(Buffer.from(blob.body.content, 'base64').toString(), '[{"id":"d"}]');
  const dir = await j(await gh.fetch(`${BASE}/contents/docs/tts-files?ref=main`));
  assert.deepEqual(dir.body.map((e: any) => e.name).sort(), ['a.mp3', 'b.mp3']);
  assert.equal(gh.read('data/documentaries.json', c1), '[{"id":"d"}]');
});

test('fakeGithub: blob, tree, commit and PATCH; a non fast-forward is 422; interleave and failNext', async () => {
  const gh = createFakeGithub({ seed: { 'data/documentaries.json': '[]' } });
  const head = gh.head();
  const headCommit = (await j(await gh.fetch(`${BASE}/git/commits/${head}`))).body;
  const post = (p: string, b: unknown, method = 'POST') => gh.fetch(`${BASE}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const blob = (await j(await post('/git/blobs', { content: '[1]', encoding: 'utf-8' }))).body.sha;
  const tree = (await j(await post('/git/trees', { base_tree: headCommit.tree.sha, tree: [{ path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: blob }, { path: 'docs/data/documentaries.json', mode: '100644', type: 'blob', sha: blob }] }))).body.sha;
  const commit = (await j(await post('/git/commits', { message: 'Huellas canon seq 7', tree, parents: [head] }))).body.sha;
  gh.interleave(() => gh.commit({ 'README.md': 'otro' }, 'unrelated'));
  const refused = await post('/git/refs/heads/main', { sha: commit, force: false }, 'PATCH');
  assert.equal(refused.status, 422, 'an unrelated commit landed first');
  const commit2 = (await j(await post('/git/commits', { message: 'Huellas canon seq 7', tree, parents: [gh.head()] }))).body.sha;
  assert.equal((await post('/git/refs/heads/main', { sha: commit2, force: false }, 'PATCH')).status, 200);
  assert.equal(gh.read('docs/data/documentaries.json'), '[1]');
  gh.failNext(/^GET \/git\/ref/, 'throw');
  await assert.rejects(gh.fetch(`${BASE}/git/ref/heads/main`));
  gh.failNext(/^GET \/git\/ref/, 500);
  assert.equal((await gh.fetch(`${BASE}/git/ref/heads/main`)).status, 500);
  assert.ok(gh.calls.length > 8);
});
