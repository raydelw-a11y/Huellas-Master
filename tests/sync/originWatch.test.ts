/**
 * Which web page is calling the server (server/originWatch.ts).
 * Run: npx tsx --test tests/sync/originWatch.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyOrigin, isOwnHostHeader, makeOriginWatch, normalizeOrigin, type OriginRules } from '../../server/originWatch';

const rules: OriginRules = {
  exact: ['https://raydelw-a11y.github.io', 'https://huellasdelahumanidad.com'],
  httpsHostSuffixes: ['.trycloudflare.com', '.onrender.com', '.huellasdelahumanidad.com'],
  localPorts: [4200],
  extensionIds: ['*'],
};
const kind = (h: Record<string, string>) => classifyOrigin({ host: 'localhost:4200', ...h }, rules).kind;

test('the app\'s own page, its other homes and its extension are told apart from any other page', () => {
  assert.equal(kind({ origin: 'http://localhost:4200' }), 'own');
  assert.equal(kind({ origin: 'http://127.0.0.1:4200' }), 'own');
  assert.equal(kind({ origin: 'http://[::1]:4200' }), 'own');
  assert.equal(kind({ origin: 'HTTP://LOCALHOST:4200' }), 'own');
  assert.equal(kind({ origin: 'https://localhost:4200' }), 'own'); // the same address: nothing else can serve it
  assert.equal(kind({ origin: 'https://raydelw-a11y.github.io' }), 'allowed');
  assert.equal(kind({ origin: 'https://abc-def-123.trycloudflare.com' }), 'allowed');
  assert.equal(kind({ origin: 'https://huellas.onrender.com' }), 'allowed');
  assert.equal(kind({ origin: 'https://huellasdelahumanidad.com' }), 'allowed');
  assert.equal(kind({ origin: 'https://www.huellasdelahumanidad.com' }), 'allowed');
  assert.equal(kind({ origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }), 'extension');

  for (const o of [
    'https://evil.example',
    'http://localhost:3000', // another program of this Mac
    'http://localhost', // port 80
    'http://raydelw-a11y.github.io', // not https
    'https://raydelw-a11y.github.io.evil.example',
    'https://evil-raydelw-a11y.github.io',
    'https://other.github.io',
    'https://trycloudflare.com', // the bare suffix is nobody's tunnel
    'https://eviltrycloudflare.com',
    'https://x.trycloudflare.com.evil.example',
    'https://xhuellasdelahumanidad.com',
    'null',
    'file://',
    'data:text/html,x',
    'https://user:pw@raydelw-a11y.github.io',
    'garbage',
  ]) {
    assert.equal(kind({ origin: o }), 'foreign', o);
  }
});

test('the page served by the very address the request came by is the app\'s own (the tunnel, a local name)', () => {
  const v = classifyOrigin({ host: 'mi-mac.local:4200', origin: 'http://mi-mac.local:4200' }, rules);
  assert.equal(v.kind, 'own');
  assert.equal(classifyOrigin({ host: 'mi-mac.local:4200', origin: 'http://mi-mac.local:3000' }, rules).kind, 'foreign');
  // a page cannot pick the Host header of its request: another origin with our host is still foreign
  assert.equal(classifyOrigin({ host: 'localhost:4200', origin: 'https://evil.example' }, rules).kind, 'foreign');
});

test('a request addressed to a name of the internet is not the app, whatever its page says (a name pointed at this Mac)', () => {
  const at = (host: string, h: Record<string, string> = {}) => classifyOrigin({ host, ...h }, rules);
  // the page «of the same site»: same Origin as its Host, or no Origin at all
  assert.equal(at('evil.example:4200', { origin: 'http://evil.example:4200' }).kind, 'foreign');
  assert.equal(at('evil.example:4200', { origin: 'http://evil.example:4200' }).via, 'host');
  assert.equal(at('evil.example:4200').kind, 'foreign');
  assert.equal(at('evil.example:4200', { 'sec-fetch-site': 'same-origin' }).kind, 'foreign');
  assert.equal(at('localhost.evil.example:4200').kind, 'foreign');
  assert.equal(at('evil.example:4200/x').kind, 'foreign');
  // the names only this Mac or its network can give, and the app's homes
  assert.equal(at('localhost:4200').kind, 'none');
  assert.equal(at('127.0.0.1:4200').kind, 'none');
  assert.equal(at('[::1]:4200').kind, 'none');
  assert.equal(at('192.168.1.20:4200', { origin: 'http://192.168.1.20:4200' }).kind, 'own');
  assert.equal(at('mi-mac.local:4200', { origin: 'http://mi-mac.local:4200' }).kind, 'own');
  assert.equal(at('macbook:4200').kind, 'none');
  assert.equal(at('abc-123.trycloudflare.com').kind, 'none');
  assert.equal(at('abc-123.trycloudflare.com', { origin: 'https://abc-123.trycloudflare.com' }).kind, 'allowed');
  assert.equal(at('').kind, 'none');
  assert.equal(isOwnHostHeader('trycloudflare.com', rules), false);
  assert.equal(isOwnHostHeader('huellasdelahumanidad.com', rules), true);
});

test('no browser page behind the request: curl, a command, the server itself, a same-origin read', () => {
  assert.equal(kind({}), 'none');
  assert.equal(kind({ 'sec-fetch-site': 'same-origin' }), 'none');
  assert.equal(kind({ 'sec-fetch-site': 'none' }), 'none'); // typed in the address bar
  assert.equal(kind({ 'sec-fetch-site': 'same-site' }), 'none'); // no Referer: too little to say
});

test('a picture, a video or a link of another page carries no Origin: Sec-Fetch-Site and the Referer tell', () => {
  assert.equal(kind({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/page?x=1' }), 'foreign');
  // crossing and nobody named: a read nobody can see the answer of (a picture, a sound, a «noreferrer» link)
  assert.equal(kind({ 'sec-fetch-site': 'cross-site' }), 'blind');
  assert.equal(classifyOrigin({ host: 'localhost:4200', 'sec-fetch-site': 'cross-site' }, rules, 'HEAD').kind, 'blind');
  // …but a call that changes something is never nameless in a browser: nameless, it is nobody's
  assert.equal(classifyOrigin({ host: 'localhost:4200', 'sec-fetch-site': 'cross-site' }, rules, 'POST').kind, 'foreign');
  assert.equal(classifyOrigin({ host: 'localhost:4200', 'sec-fetch-site': 'cross-site' }, rules, 'DELETE').kind, 'foreign');
  // a link to the app followed from a mail or another site opens the app itself
  const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', referer: 'https://mail.example/' };
  assert.equal(kind(nav), 'none');
  assert.equal(classifyOrigin({ host: 'localhost:4200', ...nav }, rules, 'POST').kind, 'foreign', 'a form posted from another site is a call');
  // the app inside a frame of another page is that page's doing
  assert.equal(kind({ ...nav, 'sec-fetch-dest': 'iframe' }), 'foreign');
  assert.equal(kind({ 'sec-fetch-site': 'cross-site', referer: 'https://raydelw-a11y.github.io/Huellas-Master/' }), 'allowed');
  assert.equal(kind({ 'sec-fetch-site': 'same-site', referer: 'http://localhost:3000/x' }), 'foreign');
  assert.equal(kind({ 'sec-fetch-site': 'same-site', referer: 'http://localhost:4200/' }), 'own');
  const v = classifyOrigin({ host: 'localhost:4200', 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/a/b?k=secret' }, rules);
  assert.equal(v.origin, 'https://evil.example', 'only the origin of the Referer is kept, never its path or query');
  assert.equal(v.via, 'referer');
});

test('an extension id list can be closed to the app\'s own extension', () => {
  const closed = { ...rules, extensionIds: ['abcdefghijklmnopabcdefghijklmnop'] };
  assert.equal(classifyOrigin({ origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }, closed).kind, 'extension');
  assert.equal(classifyOrigin({ origin: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }, closed).kind, 'foreign');
});

test('normalizeOrigin keeps scheme and host only, and refuses what is not an origin', () => {
  assert.equal(normalizeOrigin('https://Example.COM:443'), 'https://example.com');
  assert.equal(normalizeOrigin('http://localhost:4200/path?q=1'), 'http://localhost:4200');
  assert.equal(normalizeOrigin('ftp://example.com'), '');
  assert.equal(normalizeOrigin('https://a b.com'), '');
  assert.equal(normalizeOrigin('x'.repeat(400)), '');
  assert.equal(normalizeOrigin(''), '');
});

test('odd headers never throw', () => {
  assert.equal(classifyOrigin({ origin: ['https://evil.example', 'http://localhost:4200'] as any }, rules).kind, 'foreign');
  assert.equal(classifyOrigin({ origin: undefined, host: undefined } as any, rules).kind, 'none');
  assert.equal(classifyOrigin(null as any, rules).kind, 'none');
});

test('shadow counts and lists, and refuses nothing; enforce refuses the foreign page only', () => {
  let t = 1000;
  const lines: string[] = [];
  const shadow = makeOriginWatch({ rules, mode: 'shadow', now: () => t, onForeign: (l) => lines.push(l), noticeEveryMs: 60_000 });
  const h = (o: Record<string, string>) => ({ host: 'localhost:4200', ...o });
  assert.equal(shadow.see(h({}), 'GET', '/api/status').refuse, false);
  assert.equal(shadow.see(h({ origin: 'http://localhost:4200' }), 'PUT', '/api/documentaries/x').refuse, false);
  assert.equal(shadow.see(h({ origin: 'https://raydelw-a11y.github.io' }), 'GET', '/api/documentaries').refuse, false);
  for (let i = 0; i < 5; i++) {
    t += 1000;
    assert.equal(shadow.see(h({ origin: 'https://evil.example' }), 'POST', '/api/flow/save-asset-to-folder?token=abc').refuse, false);
  }
  const st = shadow.status();
  assert.equal(st.mode, 'shadow');
  assert.deepEqual(st.counts, { none: 1, own: 1, allowed: 1, extension: 0, blind: 0, foreign: 5 });
  assert.equal(st.refused, 0);
  assert.deepEqual(st.homes, { 'http://localhost:4200': 1, 'https://raydelw-a11y.github.io': 1 });
  assert.equal(st.foreign.length, 1);
  assert.equal(st.foreign[0].origin, 'https://evil.example');
  assert.equal(st.foreign[0].count, 5);
  assert.equal(st.foreign[0].last, 'POST /api/flow/save-asset-to-folder', 'the query is never kept');
  assert.equal(lines.length, 1, 'one line per page and period');
  assert.match(lines[0], /aviso, no se bloquea.*https:\/\/evil\.example.*POST \/api\/flow\/save-asset-to-folder$/);
  assert.ok(!lines[0].includes('token'));
  t += 60_001;
  shadow.see(h({ origin: 'https://evil.example' }), 'GET', '/x');
  assert.equal(lines.length, 2);

  const enforce = makeOriginWatch({ rules, mode: 'enforce', now: () => t });
  assert.equal(enforce.see(h({ origin: 'https://evil.example' }), 'GET', '/api/status').refuse, true);
  assert.equal(enforce.see(h({ 'sec-fetch-site': 'cross-site' }), 'GET', '/tts-files/a.mp3').refuse, false, 'a sound loaded by a page');
  assert.equal(enforce.see(h({ 'sec-fetch-site': 'cross-site' }), 'POST', '/api/x').refuse, true);
  assert.equal(enforce.see(h({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/' }), 'GET', '/tts-files/a.mp3').refuse, true);
  assert.equal(enforce.see(h({ origin: 'http://localhost:4200' }), 'GET', '/api/status').refuse, false);
  assert.equal(enforce.see(h({ origin: 'https://x.trycloudflare.com' }), 'GET', '/api/status').refuse, false);
  assert.equal(enforce.see(h({ origin: 'chrome-extension://abc' }), 'POST', '/api/x').refuse, false);
  assert.equal(enforce.see(h({}), 'POST', '/api/x').refuse, false);
  assert.equal(enforce.status().refused, 3);
  assert.equal(enforce.status().counts.blind, 1);

  const off = makeOriginWatch({ rules, mode: 'off' });
  assert.equal(off.see(h({ origin: 'https://evil.example' }), 'GET', '/').refuse, false);
  assert.deepEqual(off.status().counts, { none: 0, own: 0, allowed: 0, extension: 0, blind: 0, foreign: 0 });
});

test('the lists are bounded and a page name with odd bytes is cleaned', () => {
  const lines: string[] = [];
  const w = makeOriginWatch({ rules, mode: 'shadow', onForeign: (l) => lines.push(l), now: () => 1 });
  for (let i = 0; i < 200; i++) w.see({ host: 'localhost:4200', origin: `https://evil${i}.example` }, 'GET', '/');
  assert.equal(lines.length, 20, 'a caller that keeps changing its name cannot fill the log');
  assert.equal(w.status().foreign.length, 40);
  assert.equal(w.status().counts.foreign, 200);
  const w2 = makeOriginWatch({ rules, mode: 'shadow' });
  w2.see({ host: 'localhost:4200', origin: 'garbage\u0007\u00e9' }, 'GE\nT', '/a\nb');
  const f = w2.status().foreign[0];
  assert.ok(!/[^\x20-\x7e]/.test(f.origin + f.last));
});
