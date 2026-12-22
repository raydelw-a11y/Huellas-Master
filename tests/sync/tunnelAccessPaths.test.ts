// 12/22/2026: the Acceso Privado key could be skipped by writing the path in capitals. The real filter
// (server/tunnelAccessPaths.ts), in a real Express app, with real requests. The key here is a test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  TUNNEL_PROTECTED_PATH_PREFIXES,
  TUNNEL_PUBLIC_PATH_PREFIXES,
  makeTunnelAccessFilter,
  readCookieValue,
  tunnelKeyMatches,
  tunnelPathNeedsKey,
} from '../../server/tunnelAccessPaths';

const KEY = 'a1'.repeat(32);
const OUT = { 'x-test-outside': '1' };

async function withServer(expected: string, fn: (get: (p: string, headers?: Record<string, string>, method?: string) => Promise<{ status: number; text: string; cookie: string | null }>) => Promise<void>) {
  const app = express();
  // «from this Mac» is decided by the server's own function; here a header stands for «it came from outside»
  app.use(makeTunnelAccessFilter({ expectedToken: () => expected, isDirectLocal: (req) => !req.headers['x-test-outside'] }));
  app.get('/api/status', (_q, r) => r.json({ ok: true, inside: 'STATUS' }));
  app.put('/api/documentaries/:id', (_q, r) => r.json({ ok: true, inside: 'SAVED' }));
  app.get('/api/flow-pc/hello', (_q, r) => r.json({ ok: true, inside: 'FLOWPC' }));
  app.get('/api/instagram/webhook', (_q, r) => r.send('HOOK'));
  app.use('/viral-clips-media', (_q, r) => r.send('MEDIA'));
  app.use('/flow-cap', (_q, r) => r.send('CAP'));
  app.get('*', (_q, r) => r.send('PAGE'));
  const server = http.createServer(app);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const get = async (p: string, headers: Record<string, string> = {}, method = 'GET') => {
    const r = await fetch(base + p, { method, headers: { connection: 'close', ...headers } });
    return { status: r.status, text: await r.text(), cookie: r.headers.get('set-cookie') };
  };
  try {
    await fn(get);
  } finally {
    (server as any).closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
  }
}

test('tunnelAccess.fromOutsideWithNoKeyItIsRefusedWhateverTheCase', async () => {
  await withServer(KEY, async (get) => {
    // the premise of the hole: Express answers a path in capitals with the same route
    const local = await get('/API/STATUS');
    assert.equal(local.status, 200);
    assert.match(local.text, /STATUS/);
    for (const p of ['/api/status', '/API/status', '/Api/Status', '/aPi/sTaTuS', '/API/STATUS', '/viral-clips-media/a.mp4', '/VIRAL-CLIPS-MEDIA/a.mp4', '/Viral-Clips-Media/a.mp4', '/flow-cap/x', '/FLOW-CAP/x', '/Flow-Cap/x']) {
      const r = await get(p, OUT);
      assert.equal(r.status, 401, p);
      assert.doesNotMatch(r.text, /STATUS|MEDIA|CAP|PAGE/, p);
      assert.equal(r.cookie, null, p);
    }
    // with a slash at the end too
    assert.equal((await get('/api/status/', OUT)).status, 401);
    assert.equal((await get('/API/Status/', OUT)).status, 401);
    // written in ways the router does not read as that route (it compares the path as it comes, undecoded), the
    // request never reaches it: it gets the page, not the data
    for (const p of ['/%61pi/status', '/%41PI/status', '//api/status', '/api%2Fstatus']) {
      const r = await get(p, OUT);
      assert.equal(r.status, 200, p);
      assert.equal(r.text, 'PAGE', p);
    }
    // …and it cannot write either
    for (const p of ['/api/documentaries/doc-1', '/API/documentaries/doc-1', '/Api/Documentaries/doc-1']) {
      const r = await get(p, OUT, 'PUT');
      assert.equal(r.status, 401, p);
      assert.doesNotMatch(r.text, /SAVED/, p);
    }
  });
});

test('tunnelAccess.withTheKeyItEnters', async () => {
  await withServer(KEY, async (get) => {
    // in the header (the page), in the address (media), in the cookie (the app opened through the tunnel)
    const byHeader = await get('/api/status', { ...OUT, 'x-huellas-access': KEY });
    assert.equal(byHeader.status, 200);
    assert.match(byHeader.text, /STATUS/);
    assert.match(String(byHeader.cookie), /^huellas_hk=a1a1[a1]+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
    const byQuery = await get(`/viral-clips-media/a.mp4?hk=${KEY}`, OUT);
    assert.equal(byQuery.status, 200);
    assert.equal(byQuery.text, 'MEDIA');
    const byCookie = await get('/api/status', { ...OUT, cookie: `other=1; huellas_hk=${KEY}` });
    assert.equal(byCookie.status, 200);
    assert.equal(byCookie.cookie, null, 'the cookie is not sent again');
    // in capitals too, with the key
    assert.equal((await get('/API/status', { ...OUT, 'x-huellas-access': KEY })).status, 200);
    assert.equal((await get('/api/documentaries/doc-1', { ...OUT, 'x-huellas-access': KEY }, 'PUT')).status, 200);
    // spaces around the key are ignored, as before (in the address: a header loses them on the way)
    assert.equal((await get(`/api/status?hk=%20%20${KEY}%20`, OUT)).status, 200);
  });
});

test('tunnelAccess.aWrongKeyIsRefusedAndNeverAnError', async () => {
  await withServer(KEY, async (get) => {
    const wrong = [
      'b2'.repeat(32), // same length
      KEY.slice(0, 63),
      KEY + 'a',
      KEY.toUpperCase(),
      '\u00f1'.repeat(64), // same length as text, not as bytes: it used to end in an error
      '',
    ];
    for (const k of wrong) {
      const r = await get('/api/status', { ...OUT, 'x-huellas-access': k });
      assert.equal(r.status, 401, JSON.stringify(k));
      assert.doesNotMatch(r.text, /STATUS/);
    }
    assert.equal((await get(`/api/status?hk=${encodeURIComponent('\u00f1'.repeat(64))}`, OUT)).status, 401);
    assert.equal((await get('/api/status?hk=a&hk=b', OUT)).status, 401);
    // a cookie that cannot be read is no cookie
    assert.equal((await get('/api/status', { ...OUT, cookie: 'huellas_hk=%zz' })).status, 401);
    assert.equal((await get('/api/status', { ...OUT, cookie: `huellas_hk=%zz`, 'x-huellas-access': KEY })).status, 200);
  });
});

test('tunnelAccess.withNoPasswordSetNobodyFromOutsideGetsIn', async () => {
  await withServer('', async (get) => {
    for (const k of ['', KEY, 'x']) assert.equal((await get('/api/status', { ...OUT, 'x-huellas-access': k })).status, 401, k);
    assert.equal((await get('/API/status', OUT)).status, 401);
    // this Mac still does
    assert.equal((await get('/api/status')).status, 200);
  });
});

test('tunnelAccess.thisMacIsNeverAskedAndWhatWasOpenStaysOpen', async () => {
  await withServer(KEY, async (get) => {
    // this Mac itself: no key, no cookie, any case
    for (const p of ['/api/status', '/API/status', '/viral-clips-media/a.mp4', '/flow-cap/x']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.cookie, null, p);
    }
    assert.equal((await get('/api/documentaries/doc-1', {}, 'PUT')).status, 200);
    // from outside with no key: the page and its files, and the two paths that carry their own check
    for (const [p, body] of [
      ['/', 'PAGE'],
      ['/index.html', 'PAGE'],
      ['/assets/index-abc.js', 'PAGE'],
      ['/data/viral_clips_doc-1.json', 'PAGE'],
      ['/apiary', 'PAGE'],
      ['/api/flow-pc/hello', 'FLOWPC'],
      ['/API/Flow-PC/hello', 'FLOWPC'],
      ['/api/instagram/webhook', 'HOOK'],
      ['/API/INSTAGRAM/WEBHOOK', 'HOOK'],
    ]) {
      const r = await get(p, OUT);
      assert.equal(r.status, 200, p);
      assert.match(r.text, new RegExp(body), p);
    }
  });
});

test('tunnelAccess.thePiecesOnTheirOwn', () => {
  for (const p of ['/api/status', '/API/status', '/aPi/documentaries/doc-1', '/VIRAL-CLIPS-MEDIA/a.mp4', '/Flow-Cap/x', '/api/']) assert.equal(tunnelPathNeedsKey(p), true, p);
  for (const p of ['/', '/index.html', '/apiary', '/api', '/data/x.json', '/tts-files/t.mp3', '', '/api/flow-pc/x', '/API/flow-pc/x', '/api/instagram/webhook', '/API/Instagram/Webhook/x']) {
    assert.equal(tunnelPathNeedsKey(p), false, p);
  }
  // the neighbours of the open ones are not open
  for (const p of ['/api/flow-pcx', '/api/flow-pc', '/api/instagram/other', '/api/instagram']) assert.equal(tunnelPathNeedsKey(p), true, p);
  // a path that is not text never breaks the decision
  for (const p of [undefined, null, 0, {}, []]) assert.equal(tunnelPathNeedsKey(p), false);
  assert.deepEqual(TUNNEL_PROTECTED_PATH_PREFIXES, ['/api/', '/viral-clips-media/', '/flow-cap/']);
  assert.deepEqual(TUNNEL_PUBLIC_PATH_PREFIXES, ['/api/flow-pc/', '/api/instagram/webhook']);

  assert.equal(tunnelKeyMatches(KEY, KEY), true);
  assert.equal(tunnelKeyMatches('', ''), false, 'no password set: nothing matches, not even nothing');
  assert.equal(tunnelKeyMatches(KEY, ''), false);
  assert.equal(tunnelKeyMatches('', KEY), false);
  assert.equal(tunnelKeyMatches('b2'.repeat(32), KEY), false);
  assert.equal(tunnelKeyMatches('\u00f1'.repeat(64), KEY), false);
  assert.equal(tunnelKeyMatches(undefined as any, KEY), false);

  const req = (cookie?: string) => ({ headers: { cookie } });
  assert.equal(readCookieValue(req('a=1; huellas_hk=abc; b=2'), 'huellas_hk'), 'abc');
  assert.equal(readCookieValue(req('huellas_hk=a%3Db'), 'huellas_hk'), 'a=b');
  assert.equal(readCookieValue(req('huellas_hk=x=y'), 'huellas_hk'), 'x=y');
  assert.equal(readCookieValue(req('xhuellas_hk=abc'), 'huellas_hk'), '');
  assert.equal(readCookieValue(req('huellas_hk=%zz'), 'huellas_hk'), '');
  assert.equal(readCookieValue(req(undefined), 'huellas_hk'), '');
});

test('tunnelAccess.theServerUsesThisFilterBeforeAnyRoute', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const use = 'app.use(makeTunnelAccessFilter({ expectedToken: getExpectedTunnelAccessToken, isDirectLocal: isDirectLocalRequest }));';
  assert.equal(src.split(use).length - 1, 1);
  // registered before the first route and before anything that serves files
  const at = src.indexOf(use);
  const firstRoute = src.search(/\napp\.(get|post|put|delete|patch|all)\(/);
  const firstStatic = src.indexOf('express.static(');
  assert.ok(at > 0 && firstRoute > at && firstStatic > at, `${at} < ${firstRoute}, ${firstStatic}`);
  // no second, case-bound decision left in server.ts
  assert.doesNotMatch(src, /p\.startsWith\('\/api\/'\) \|\| p\.startsWith\('\/viral-clips-media\/'\)/);
  assert.doesNotMatch(src, /const TUNNEL_PUBLIC_PATH_PREFIXES/);
  // «from this Mac» is decided as before: no Cloudflare or proxy header, and a loopback address
  assert.match(
    src,
    /function isDirectLocalRequest\(req: express\.Request\): boolean \{\s*if \(req\.headers\['cf-ray'\] \|\| req\.headers\['cf-connecting-ip'\] \|\| req\.headers\['x-forwarded-for'\]\) return false;\s*const ra = String\(req\.socket\?\.remoteAddress \|\| ''\);\s*return ra === '127\.0\.0\.1' \|\| ra === '::1' \|\| ra === '::ffff:127\.0\.0\.1';\s*\}/
  );
  // Express still finds routes ignoring case (if this ever changes, the filter stays right either way)
  assert.doesNotMatch(src, /case sensitive routing/);
});
