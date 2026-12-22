// 12/22/2026: the route that hands out the keys answers only the Mac's own page (server/ownPageOnly.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { isOwnPageOrLocalTool } from '../../server/ownPageOnly';

const req = (headers: Record<string, any>) => ({ headers }) as any;

test('ownPage.onlyTheMacsOwnPageOrALocalTool', () => {
  // the Mac's own page (a same-origin fetch carries no Origin on a GET), with what Chrome adds; curl; the docs command
  for (const h of [
    { host: 'localhost:4200' },
    { host: 'localhost:4200', 'sec-fetch-site': 'same-origin' },
    { host: '127.0.0.1:4200', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:4200' },
    { host: 'LOCALHOST:4200', origin: 'HTTP://LOCALHOST:4200' },
    { host: '[::1]:4200' },
    { host: 'localhost' },
    // typed in the address bar
    { host: 'localhost:4200', 'sec-fetch-site': 'none' },
  ]) {
    assert.equal(isOwnPageOrLocalTool(req(h), true), true, JSON.stringify(h));
  }
  // a page of another site open in a browser on this Mac — the published page included: it keeps its own keys
  for (const h of [
    { host: 'localhost:4200', origin: 'https://sitio-cualquiera.example' },
    { host: 'localhost:4200', origin: 'https://raydelw-a11y.github.io', 'sec-fetch-site': 'cross-site' },
    { host: 'localhost:4200', 'sec-fetch-site': 'cross-site' },
    { host: 'localhost:4200', 'sec-fetch-site': 'same-site' },
    { host: 'localhost:4200', origin: 'null' },
    { host: 'localhost:4200', origin: 'chrome-extension://abcdefghijklmnop' },
    { host: 'localhost:4200', origin: 'http://localhost:4200.evil.example' },
    { host: 'localhost:4200', origin: 'https://localhost:4200' },
    // a page of another program of this Mac (another port), in a browser that says nothing else about the request
    { host: 'localhost:4200', origin: 'http://localhost:8080' },
    { host: 'localhost:4200', origin: 'http://127.0.0.1:4200' },
    { host: 'localhost:4200', origin: 'http://localhost' },
    { host: 'localhost:4200', origin: ['http://localhost:4200', 'https://otro.example'] },
    // a name of another site that points at this Mac: for the browser it is «the same site», for the Mac it is not its page
    { host: 'sitio-que-apunta-aqui.example:4200', 'sec-fetch-site': 'same-origin' },
    { host: 'localhost.evil.example:4200' },
    { host: '' },
    {},
  ]) {
    assert.equal(isOwnPageOrLocalTool(req(h), true), false, JSON.stringify(h));
  }
  // from outside (the tunnel, the local network): never, whatever it says about itself
  assert.equal(isOwnPageOrLocalTool(req({ host: 'localhost:4200', 'sec-fetch-site': 'same-origin' }), false), false);
  // anything strange: no, and never an error
  for (const odd of [null, undefined, {}, { headers: null }, { headers: { host: { toString: () => { throw new Error('x'); } } } }]) {
    assert.doesNotThrow(() => isOwnPageOrLocalTool(odd as any, true));
    assert.equal(isOwnPageOrLocalTool(odd as any, true), false);
  }
});

function get(port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/api/cloud/setup-link', method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

test('ownPage.theKeysRouteRefusesAPageOfAnotherSite', async () => {
  // the route as the server writes it, with a harmless answer in place of the keys
  const app = express();
  app.get('/api/cloud/setup-link', (rq, res) => {
    if (!isOwnPageOrLocalTool(rq, !rq.headers['x-forwarded-for'])) {
      res.status(403).json({ error: 'Este enlace solo se crea desde la página de la Mac.' });
      return;
    }
    res.json({ url: 'LAS-CLAVES' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as any).port;
  try {
    const own = await get(port, { host: `localhost:${port}` });
    assert.equal(own.status, 200);
    assert.match(own.body, /LAS-CLAVES/);
    for (const h of [
      { host: `localhost:${port}`, origin: 'https://sitio-cualquiera.example' },
      { host: `localhost:${port}`, 'sec-fetch-site': 'cross-site' },
      { host: `otro-nombre.example:${port}` },
      { host: `localhost:${port}`, 'x-forwarded-for': '203.0.113.7' },
    ]) {
      const r = await get(port, h);
      assert.equal(r.status, 403, JSON.stringify(h));
      assert.ok(!/LAS-CLAVES/.test(r.body));
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('ownPage.theServerGuardsTheRouteThatHandsOutTheKeys', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const i = src.indexOf("app.get('/api/cloud/setup-link'");
  assert.ok(i !== -1);
  const route = src.slice(i, src.indexOf('\n});', i));
  const guard = route.indexOf('if (!isOwnPageOrLocalTool(req, isDirectLocalRequest(req))) {');
  assert.ok(guard !== -1);
  // refused before any key is read
  for (const read of ['getSavedGeminiKey()', 'getLocalGitHubToken()', 'getGeminiTtsExtraKeys()']) {
    assert.ok(route.indexOf(read) > guard, read);
  }
  assert.match(route.slice(guard, guard + 200), /res\.status\(403\)[\s\S]*?return;/);
});
