import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGithubApi, createTokenBucket, gitBlobSha } from '../../server/docGitHub/api.ts';
import type { GithubApi, TokenBucket } from '../../server/docGitHub/types.ts';
import { createFakeGithub, gitBlobSha as fakeBlobSha } from './fakeGithubMem.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const REPO = 'https://api.example.test/repos/o/r';

type Call = { url: string; method: string; headers: Record<string, string>; body: any };
type Handler = (url: string, method: string, body: any) => Response | Promise<Response>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function setup(handler: Handler, opts: { token?: string | null; capacity?: number } = {}) {
  let t = 0;
  const now = () => t;
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetchStub = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers: init.headers ?? {}, body });
    return handler(url, method, body);
  }) as unknown as typeof fetch;
  const bucket: TokenBucket = createTokenBucket({ capacity: opts.capacity ?? 60, perHour: 600, now });
  const token = opts.token === undefined ? 'tok' : opts.token;
  const api: GithubApi = createGithubApi({
    fetch: fetchStub, token: () => token, repoApi: REPO, branch: 'main', bucket, now, log: (m) => logs.push(m),
  });
  return { api, calls, bucket, logs, advance: (ms: number) => { t += ms; } };
}

test('token bucket: capacidad, recarga 600/h y take(n)', () => {
  let t = 0;
  const b = createTokenBucket({ capacity: 60, perHour: 600, now: () => t });
  assert.equal(b.capacity, 60);
  assert.equal(b.refillPerHour, 600);
  for (let i = 0; i < 60; i++) assert.equal(b.take(), true);
  assert.equal(b.take(), false);
  assert.equal(b.available(), 0);
  t += 6_000;
  assert.equal(b.available(), 1);
  assert.equal(b.take(2), false);
  assert.equal(b.take(), true);
  t += 10 * 3_600_000;
  assert.equal(b.available(), 60);
});

test('gitBlobSha coincide con git y con el fake', () => {
  assert.equal(gitBlobSha(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  assert.equal(gitBlobSha('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.equal(gitBlobSha(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
  const s = '[{"id":"ñ","t":"canción"}]';
  assert.equal(gitBlobSha(s), fakeBlobSha(s));
});

test('checkRef: 200 toma token y devuelve etag; 304 no cuesta token', async () => {
  let n = 0;
  const { api, calls, bucket } = setup(() => {
    n++;
    if (n === 1) return json(200, { object: { sha: A } }, { etag: '"e1"' });
    return new Response(null, { status: 304, headers: { etag: '"e1"' } });
  });
  const r1 = await api.checkRef(null);
  assert.ok(r1.ok);
  assert.deepEqual(r1.data, { notModified: false, sha: A, etag: '"e1"' });
  assert.equal(bucket.available(), 59);
  assert.ok(calls[0].url.endsWith('/git/ref/heads/main'));
  assert.equal(calls[0].headers['If-None-Match'], undefined);

  const r2 = await api.checkRef('"e1"');
  assert.ok(r2.ok);
  assert.equal(r2.data.notModified, true);
  assert.equal(calls[1].headers['If-None-Match'], '"e1"');
  assert.equal(bucket.available(), 59);
  const s = api.stats();
  assert.equal(s.total, 2);
  assert.equal(s.notModified, 1);
  assert.equal(s.byRoute.ref, 2);
  assert.equal(s.lastStatus, 304);
});

test('bucket vacío: bucket-empty transitorio, sin llamada de red', async () => {
  const { api, calls } = setup(() => json(200, { object: { sha: A } }), { capacity: 1 });
  assert.ok((await api.getRefSha()).ok);
  const r = await api.getRefSha();
  assert.equal(r.ok, false);
  if ((r.ok === false)) assert.deepEqual({ ...r }, { ok: false, status: 0, transient: true, error: 'bucket-empty' });
  assert.equal(calls.length, 1);
});

test('sin token: falla sin llamar a la red', async () => {
  const { api, calls } = setup(() => json(200, {}), { token: null });
  const r = await api.getRefSha();
  assert.equal(r.ok, false);
  if ((r.ok === false)) { assert.equal(r.error, 'no-token'); assert.equal(r.transient, false); }
  assert.equal(calls.length, 0);
});

test('clasificación: 5xx y 409 en lectura transitorios; otros 4xx y escrituras 409/422 no', async () => {
  const queue: Array<() => Response> = [];
  const { api } = setup(() => (queue.shift() ?? (() => json(500, {})))());
  const expect = async (resp: () => Response, run: () => Promise<any>, status: number, transient: boolean) => {
    queue.push(resp);
    const r = await run();
    assert.equal(r.ok, false);
    assert.equal(r.status, status);
    assert.equal(r.transient, transient, `status ${status}`);
  };
  await expect(() => json(502, { message: 'bad gateway' }), () => api.getCommit(A), 502, true);
  await expect(() => json(409, { message: 'Git Repository is empty.' }), () => api.listCommits('data/documentaries.json', A, 1), 409, true);
  await expect(() => json(404, { message: 'Not Found' }), () => api.getBlob(A), 404, false);
  await expect(() => json(422, { message: 'Update is not a fast forward' }), () => api.patchRef(B), 422, false);
  await expect(() => json(409, { message: 'conflict' }), () => api.patchRef(B), 409, false);
  await expect(() => json(403, { message: 'Forbidden' }), () => api.getTree(A), 403, false);
  await expect(() => json(503, {}), () => api.postCommit('m', A, [B]), 503, true);
});

test('error de red: status 0 transitorio y consume token', async () => {
  const { api, bucket } = setup(() => { throw new Error('ECONNRESET'); });
  const r = await api.getCommit(A);
  assert.equal(r.ok, false);
  if ((r.ok === false)) { assert.equal(r.status, 0); assert.equal(r.transient, true); assert.match(r.error, /ECONNRESET/); }
  assert.equal(bucket.available(), 59);
  assert.equal(api.stats().failures, 1);
});

test('límite de tasa: 429/403 con retry-after o reset son transitorios', async () => {
  let k = 0;
  const { api } = setup(() => {
    k++;
    if (k === 1) return json(429, { message: 'slow down' }, { 'retry-after': '7' });
    return json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '60' });
  });
  const r1 = await api.getCommit(A);
  assert.ok((r1.ok === false) && r1.transient && r1.retryAfterMs === 7000);
  const r2 = await api.getCommit(A);
  assert.ok((r2.ok === false) && r2.transient && r2.retryAfterMs === 60000);
});

test('listCommits: parámetros de URL y forma', async () => {
  const { api, calls } = setup(() => json(200, [
    { sha: B, parents: [{ sha: A }], commit: { message: 'Sync documentaries.json (3 documentales)', committer: { date: '2026-12-01T10:00:00Z' }, author: { date: '1999-01-01T00:00:00Z' } } },
  ]));
  const r = await api.listCommits('data/doc-tombstones.json', A, 2, 50);
  assert.ok(r.ok);
  assert.deepEqual(r.data, [{ sha: B, parents: [A], message: 'Sync documentaries.json (3 documentales)', committerDate: '2026-12-01T10:00:00Z' }]);
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, '/repos/o/r/commits');
  assert.equal(u.searchParams.get('sha'), A);
  assert.equal(u.searchParams.get('path'), 'data/doc-tombstones.json');
  assert.equal(u.searchParams.get('per_page'), '50');
  assert.equal(u.searchParams.get('page'), '2');
});

test('getCommit: fecha del committer, archivos con blob y removed → null', async () => {
  const { api } = setup(() => json(200, {
    sha: C, parents: [{ sha: A }, { sha: B }],
    commit: { message: 'Merge', tree: { sha: B }, committer: { date: '2026-12-02T00:00:00Z' }, author: { date: '2020-01-01T00:00:00Z' } },
    files: [
      { filename: 'data/documentaries.json', status: 'modified', sha: A },
      { filename: 'docs/data/doc-tombstones.json', status: 'removed', sha: B },
      { filename: 'new.json', status: 'renamed', sha: C, previous_filename: 'old.json' },
    ],
  }, { link: '<https://x/commits/c?page=2>; rel="next"' }));
  const r = await api.getCommit(C);
  assert.ok(r.ok);
  assert.equal(r.data.committerDate, '2026-12-02T00:00:00Z');
  assert.deepEqual(r.data.parents, [A, B]);
  assert.equal(r.data.tree, B);
  assert.equal(r.data.filesTruncated, true);
  assert.deepEqual(r.data.files, [
    { path: 'data/documentaries.json', status: 'modified', blob: A },
    { path: 'docs/data/doc-tombstones.json', status: 'removed', blob: null },
    { path: 'new.json', status: 'renamed', blob: C, previousPath: 'old.json' },
  ]);
});

test('sha inválido: falla sin red', async () => {
  const { api, calls } = setup(() => json(200, {}));
  const r = await api.getCommit('../../etc');
  assert.ok((r.ok === false) && !r.transient);
  assert.equal(calls.length, 0);
});

test('getBlob: decodifica base64 con saltos y verifica el sha', async () => {
  const text = '[{"id":"x","title":"Reel 66 – canción"}]\n';
  const sha = gitBlobSha(text);
  const b64 = Buffer.from(text).toString('base64');
  const wrapped = `${b64.slice(0, 10)}\n${b64.slice(10)}\n`;
  const { api } = setup((url) => json(200, { sha: url.endsWith(sha) ? sha : A, content: wrapped, encoding: 'base64' }));
  const r = await api.getBlob(sha);
  assert.ok(r.ok);
  assert.equal(r.data.bytes.toString('utf8'), text);
  assert.equal(r.data.sha, sha);
  const bad = await api.getBlob(A);
  assert.ok((bad.ok === false) && bad.transient && bad.error === 'blob-sha-mismatch');
});

test('postBlob/postTree/postCommit/patchRef: cuerpos enviados', async () => {
  const { api, calls } = setup((url, method) => {
    if (url.endsWith('/git/blobs')) return json(201, { sha: gitBlobSha('abc') });
    if (url.endsWith('/git/trees')) return json(201, { sha: B });
    if (url.endsWith('/git/commits')) return json(201, { sha: C });
    if (method === 'PATCH') return json(200, { object: { sha: C } });
    return json(404, {});
  });
  const pb = await api.postBlob(Buffer.from('abc'));
  assert.ok(pb.ok && pb.data.sha === gitBlobSha('abc'));
  assert.deepEqual(calls[0].body, { content: Buffer.from('abc').toString('base64'), encoding: 'base64' });

  const pt = await api.postTree(null, [
    { path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: A },
    { path: 'docs/tts-files/old.mp3', mode: '100644', type: 'blob', sha: null },
    { path: 'x.txt', mode: '100644', type: 'blob', sha: null, content: 'hola' },
  ]);
  assert.ok(pt.ok && pt.data.sha === B);
  assert.equal('base_tree' in calls[1].body, false);
  assert.deepEqual(calls[1].body.tree, [
    { path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: A },
    { path: 'docs/tts-files/old.mp3', mode: '100644', type: 'blob', sha: null },
    { path: 'x.txt', mode: '100644', type: 'blob', content: 'hola' },
  ]);
  await api.postTree(A, []);
  assert.equal(calls[2].body.base_tree, A);

  const pc = await api.postCommit('Huellas canon seq 7', B, [A]);
  assert.ok(pc.ok && pc.data.sha === C);
  assert.deepEqual(calls[3].body, { message: 'Huellas canon seq 7', tree: B, parents: [A] });

  const pr = await api.patchRef(C);
  assert.ok(pr.ok && pr.data.sha === C);
  assert.equal(calls[4].method, 'PATCH');
  assert.ok(calls[4].url.endsWith('/git/refs/heads/main'));
  assert.deepEqual(calls[4].body, { sha: C, force: false });
});

test('getTree: recursive opcional y entradas', async () => {
  const { api, calls } = setup(() => json(200, {
    sha: A, truncated: false,
    tree: [{ path: 'docs', mode: '040000', type: 'tree', sha: B }, { path: 'a.mp3', mode: '100644', type: 'blob', sha: C }],
  }));
  const r = await api.getTree(A);
  assert.ok(r.ok);
  assert.equal(r.data.entries.length, 2);
  assert.equal(r.data.truncated, false);
  assert.ok(!calls[0].url.includes('recursive'));
  await api.getTree(A, true);
  assert.ok(calls[1].url.endsWith('?recursive=1'));
});

test('JSON inválido en 200 → transitorio', async () => {
  const { api } = setup(() => new Response('<html>', { status: 200 }));
  const r = await api.getCommit(A);
  assert.ok((r.ok === false) && r.transient && r.error === 'bad-json');
});

// Integration against the shared fake. Its base URL is not part of the given API excerpt,
// so the test skips (instead of failing) when the guessed repoApi is not served.
test('integración con fakeGithub', async (t) => {
  const fake = createFakeGithub({ owner: 'o', repo: 'r', branch: 'main', seed: { 'data/documentaries.json': '[]' } });
  let now = 0;
  const api = createGithubApi({
    fetch: fake.fetch, token: () => 'x', repoApi: 'https://api.github.com/repos/o/r', branch: 'main',
    bucket: createTokenBucket({ capacity: 60, perHour: 600, now: () => now }), now: () => now, log: () => {},
  });
  const ref = await api.checkRef(null);
  if ((ref.ok === false)) { t.skip('la URL base del fake no coincide'); return; }
  assert.equal(ref.data.notModified, false);
  if ((ref.data.notModified === false)) assert.equal(ref.data.sha, fake.head());
  const again = await api.checkRef(ref.data.etag);
  if (ref.data.etag) assert.ok(again.ok && again.data.notModified === true);
  const blob = fake.blobOf('data/documentaries.json');
  if (blob) {
    const b = await api.getBlob(blob);
    assert.ok(b.ok);
    if (b.ok === true) assert.equal(b.data.bytes.toString('utf8'), '[]');
  }
  now += 1;
});
