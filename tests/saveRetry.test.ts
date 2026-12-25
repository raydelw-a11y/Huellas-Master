// A save that does not go through (12/25/2026): what is sent again, when, and what the page says. The requests are
// answered by a fake `fetch`; the page's own code is taken from src/App.tsx and run with stubs (the page has no other
// way to be run in node), so a change there is tested here too.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import ts from 'typescript';

register('./sync/assetStubHooks.mjs', import.meta.url);

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: (i: number) => Array.from(store.keys())[i] ?? null,
  get length() {
    return store.size;
  },
};
(globalThis as any).window = globalThis;
(globalThis as any).location = { hostname: 'example.github.io', origin: 'https://example.github.io', protocol: 'https:', host: 'example.github.io', href: 'https://example.github.io/x/', pathname: '/x/', search: '', hash: '' };

const sync = await import('../src/utils/cloudSync');
const notices = await import('../src/sync/saveNotices');
const { putWithRetry } = await import('../src/sync/putRetry');

// ---- the fake GitHub and the fake Mac ----------------------------------------------------------------------------
type Fail = number | 'no-network' | null;
let gitHubFails: (method: string, path: string) => Fail = () => null;
let docsOnGitHub = '[]';
let macAnswers: (body: any) => { status: number; body: unknown } = (body) => ({ status: 200, body });
let calls: Array<{ method: string; path: string; token: string }> = [];
let macPuts: any[] = [];
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const method = init.method || 'GET';
  const json = (body: unknown, status = 200) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (String(url).startsWith('/api/documentaries/')) {
    const sent = JSON.parse(init.body);
    macPuts.push(sent);
    const a = macAnswers(sent);
    return json(a.body, a.status);
  }
  const path = new URL(String(url)).pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
  calls.push({ method, path, token: String(init.headers?.Authorization || '').replace('token ', '') });
  const fail = gitHubFails(method, path);
  if (fail === 'no-network') throw new TypeError('Failed to fetch');
  if (fail) return json({ message: 'x' }, fail);
  if (path === '/contents/data') return json([{ name: 'documentaries.json', sha: 'docs' }]);
  if (path.startsWith('/git/ref/heads/')) return json({ object: { sha: 'c0' } });
  if (path === '/git/commits/c0') return json({ tree: { sha: 't0' } });
  if (path === '/git/trees/t0') return json({ tree: [{ path: 'data/documentaries.json', sha: 'docs' }] });
  if (path === '/git/blobs/docs') return json(docsOnGitHub);
  if (method === 'POST') return json({ sha: `new${path.replace(/\//g, '-')}` });
  if (method === 'PATCH') return json({ ok: true });
  return json({}, 404);
};
const docs = (): any[] => [{ id: 'doc-a', title: 'A', topic: 'nuevo', updatedAt: '2026-12-25T10:00:00Z' }];
const uploads = () => calls.filter((c) => c.method === 'PATCH').length;

beforeEach(() => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [], undeleted: [] });
  sync.saveBrowserCredentials('', 'prueba-1'); // (also clears the mark of the test before)
  gitHubFails = () => null;
  macAnswers = (body) => ({ status: 200, body });
  docsOnGitHub = '[]';
  calls = [];
  macPuts = [];
});

// ---- 1. a credential GitHub refuses ------------------------------------------------------------------------------
test('401: one attempt, the credential is marked, and it is not sent again', async () => {
  gitHubFails = () => 401;
  const first = await sync.pushDocumentariesToGitHub(docs());
  assert.equal(first.synced, false);
  assert.equal(first.credentialRejected, true);
  assert.ok(!first.transient);
  assert.equal(calls.length, 1);
  assert.equal(sync.isBrowserGitHubTokenRejected(), true);
  const second = await sync.pushDocumentariesToGitHub(docs());
  assert.equal(second.credentialRejected, true);
  assert.equal(calls.length, 1, 'the second upload asked GitHub again');
});

test('401 half-way through an upload, at any step: not repeated either', async () => {
  for (const [m, p] of [['POST', '/git/blobs'], ['POST', '/git/trees'], ['POST', '/git/commits'], ['PATCH', '/git/refs/heads/main']]) {
    sync.saveBrowserCredentials('', 'prueba-1');
    calls = [];
    gitHubFails = (method, path) => (method === m && path === p ? 401 : null);
    const res = await sync.pushDocumentariesToGitHub(docs());
    assert.equal(res.credentialRejected, true, `${m} ${p}`);
    assert.equal(calls.filter((c) => c.method === m && c.path === p).length, 1, `${m} ${p}`);
    assert.equal(sync.isBrowserGitHubTokenRejected(), true);
  }
});

test('another credential goes up at once; the same one typed again is tried once more', async () => {
  gitHubFails = () => 401;
  await sync.pushDocumentariesToGitHub(docs());
  sync.saveBrowserCredentials('', 'prueba-1');
  assert.equal(sync.isBrowserGitHubTokenRejected(), false);
  await sync.pushDocumentariesToGitHub(docs());
  assert.equal(calls.length, 2);
  gitHubFails = () => null;
  // (saved by another tab of the same browser: this one only sees it in localStorage)
  store.set('huellas_master_gh_token', 'prueba-2');
  assert.equal(sync.isBrowserGitHubTokenRejected(), false);
  assert.deepEqual(await sync.pushDocumentariesToGitHub(docs()), { synced: true });
  assert.equal(calls[calls.length - 1].token, 'prueba-2');
  assert.equal(uploads(), 1);
});

test('a 401 GitHub gave by mistake heals by itself: the poll asks again after ten minutes and the mark goes', async () => {
  gitHubFails = () => 401;
  await sync.pushDocumentariesToGitHub(docs());
  gitHubFails = () => null;
  const realNow = Date.now;
  try {
    calls = [];
    await sync.fetchRemoteDocumentariesFromGitHub({ periodic: true });
    assert.ok(calls.length > 0 && calls.every((c) => c.token === ''), 'the poll sent the refused credential');
    assert.equal(sync.isBrowserGitHubTokenRejected(), true);
    const later = realNow() + 11 * 60 * 1000;
    Date.now = () => later;
    await sync.fetchRemoteDocumentariesFromGitHub({ periodic: true });
    assert.equal(sync.isBrowserGitHubTokenRejected(), false);
  } finally {
    Date.now = realNow;
  }
});

test('403 and 429 are not a refused credential: no mark, and the next upload asks GitHub', async () => {
  for (const status of [403, 429]) {
    gitHubFails = () => status;
    const res = await sync.pushDocumentariesToGitHub(docs());
    assert.equal(res.synced, false);
    assert.ok(!res.credentialRejected && !res.transient, String(status));
    assert.equal(sync.isBrowserGitHubTokenRejected(), false);
    gitHubFails = () => null;
    assert.deepEqual(await sync.pushDocumentariesToGitHub(docs()), { synced: true });
  }
});

test('no network and a 5xx can pass; a broken file on GitHub cannot (it would be downloaded every minute)', async () => {
  for (const fail of ['no-network', 500, 503] as Fail[]) {
    gitHubFails = () => fail;
    const res = await sync.pushDocumentariesToGitHub(docs());
    assert.equal(res.transient, true, String(fail));
    assert.ok(!res.credentialRejected);
  }
  gitHubFails = (method, path) => (method === 'PATCH' ? 502 : null);
  assert.equal((await sync.pushDocumentariesToGitHub(docs())).transient, true);
  gitHubFails = () => null;
  docsOnGitHub = '{"no":"es una lista"}';
  const res = await sync.pushDocumentariesToGitHub(docs());
  assert.equal(res.synced, false);
  assert.ok(!res.transient && !res.credentialRejected);
});

// ---- the page's own code -----------------------------------------------------------------------------------------
const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const slice = (from: string, to: string): string => {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a);
  assert.ok(a > 0 && b > a, `App.tsx changed: ${from}`);
  assert.equal(app.indexOf(from, a + 1), -1, `twice in App.tsx: ${from}`);
  return app.slice(a, b);
};
const pageSource = `
function page(deps, React, window, setTimeout, clearTimeout) {
  const { isCloudMode, sync, notices, putWithRetry, state } = deps;
  const { pushDocumentariesToGitHub, isBrowserGitHubTokenRejected, hasPendingRemoteTombstones } = sync;
  const { isUploadNotice, macNotSavedNotice, shouldSendAgain, uploadFailureNotice } = notices, Date = deps.Date;
  const set = (k) => (v) => { state[k] = typeof v === 'function' ? v(state[k]) : v; };
  const setSavingStatus = set('status'), setCloudUnsaved = set('unsaved'), setNotSavedNotice = set('notice');
  const setDocumentaries = set('docs');
  const saveLocalCachedDocumentaries = () => { state.cacheWrites++; };
  const docsReconciledRef = { current: true }, lastLocalEditAtRef = { current: 0 }, cloudPushTimerRef = { current: null };
  const latestRenderDocumentariesRef = { get current() { return state.docs; } };
  const latestDocSeqRef = { current: new Map() }, owedPatchKeysRef = { current: new Map() };
  const localDocMutationSeqRef = { current: 0 }, activeDocRef = { get current() { return state.docs[0]; }, set current(d) {} };
  const serverCodeVersionRef = { current: 0 }, serverDocsVersionRef = { current: 0 };
  const clientBuild = () => 'test', noteRawServerDoc = () => {}, normalizeDocumentaryVoiceoverAudio = (d) => d;
  const getRawClipsQualityTier = () => 0, saveSrc = 'user', crossDocKeys = [];
  ${slice('  const uploadWaitingRef = React.useRef(false);', '  // Si la fusión periódica no cambió nada')}
  const startTimer = () => {
    ${slice('    const flushPendingUploads = () => {', '    return () => {\n      window.clearTimeout(firstTimer);')}
  };
  const save = async (patch) => {
    const mutationSeq = ++localDocMutationSeqRef.current;
    const updated = { ...state.docs[0], ...patch };
    const effectivePatchKeys = Object.keys(patch);
    state.docs = [updated];
    const computedNextList = state.docs;
    if (isCloudMode) return triggerDebouncedCloudPush(state.docs);
    ${slice('    latestDocSeqRef.current.set(updated.id, mutationSeq);', '  // Etapa 12: the replies to the viewers')}
  return { save, startTimer, tellMacDidNotSave };
}`;
const page = new Function(`${ts.transpileModule(pageSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}; return page;`)();

function openPage(isCloudMode: boolean) {
  const state = { status: 'idle', unsaved: false, notice: '', docs: docs(), cacheWrites: 0 };
  let tick = () => {};
  let debounced: (() => Promise<void>) | null = null;
  const clock = { now: 1_800_000_000_000 };
  const win: any = { setTimeout: () => 0, setInterval: (fn: () => void, ms: number) => ((tick = fn), assert.equal(ms, 60000)) };
  const api = page(
    { isCloudMode, sync, notices, putWithRetry, state, Date: { now: () => clock.now } },
    { useRef: (v: unknown) => ({ current: v }) },
    win,
    (fn: () => Promise<void>) => ((debounced = fn), 1),
    () => (debounced = null)
  );
  api.startTimer();
  const goUp = async () => {
    const fn = debounced;
    debounced = null;
    if (fn) await fn();
    return Boolean(fn);
  };
  // what the header shows (the same expression as the page's)
  const header = () => (state.status === 'saving' ? 'Guardando...' : state.unsaved ? '⚠️ Sin subir' : '✓ Guardado');
  return {
    state,
    win,
    clock,
    header,
    save: async (patch: object) => (await api.save(patch), goUp()),
    /** one pass of the 60 s timer; true when it sent the list */
    minute: async () => (tick(), goUp()),
  };
}

// ---- 3. the timer that was already there --------------------------------------------------------------------------
test('GitHub Pages, 500: one new try at the next pass of the timer, then nothing more', async () => {
  const p = openPage(true);
  gitHubFails = () => 500;
  await p.save({ topic: 'x' });
  assert.equal(p.header(), '⚠️ Sin subir');
  assert.match(p.state.notice, /^No se subió a GitHub: GitHub ref HTTP 500\. .*Se vuelve a intentar solo durante 15 minutos; después, con el próximo cambio que hagas\.$/);
  const writes = p.state.cacheWrites;
  // still down: tried again, and a notice the user closed stays closed
  p.state.notice = '';
  assert.equal(await p.minute(), true);
  assert.equal(p.state.notice, '');
  assert.equal(p.header(), '⚠️ Sin subir');
  assert.equal(p.state.cacheWrites, writes, 'the timer wrote this browser copy again');
  gitHubFails = () => null;
  assert.equal(await p.minute(), true);
  assert.equal(p.header(), '✓ Guardado');
  assert.equal(uploads(), 1);
  assert.equal(await p.minute(), false);
});

test('GitHub Pages: after 15 minutes it is not sent by itself any more; the next change made by hand takes it', async () => {
  const p = openPage(true);
  gitHubFails = () => 'no-network';
  await p.save({ topic: 'x' });
  p.clock.now += 14 * 60 * 1000;
  assert.equal(await p.minute(), true);
  p.clock.now += 2 * 60 * 1000;
  gitHubFails = () => null;
  assert.equal(await p.minute(), false, 'an old copy went up by itself');
  assert.equal(p.header(), '⚠️ Sin subir');
  await p.save({ topic: 'y' });
  assert.equal(p.header(), '✓ Guardado');
  assert.equal(uploads(), 1);
});

test('three uploads in a row that met another one can pass', async () => {
  gitHubFails = (method) => (method === 'PATCH' ? 422 : null);
  const res = await sync.pushDocumentariesToGitHub(docs());
  assert.equal(res.synced, false);
  assert.equal(res.transient, true);
});

test('GitHub Pages, no network: it says so in Spanish, and waits while the editor plays', async () => {
  const p = openPage(true);
  gitHubFails = () => 'no-network';
  await p.save({ topic: 'x' });
  assert.match(p.state.notice, /^No se subió a GitHub: No hay conexión con GitHub\. /);
  p.win.__huellasEditorIsPlaying = true;
  assert.equal(await p.minute(), false);
  p.win.__huellasEditorIsPlaying = false;
  gitHubFails = () => null;
  assert.equal(await p.minute(), true);
  assert.equal(p.state.notice, '');
});

test('GitHub Pages, 401: the timer sends nothing until there is another credential, then the change goes up', async () => {
  const p = openPage(true);
  gitHubFails = () => 401;
  await p.save({ topic: 'x' });
  assert.match(p.state.notice, /GitHub no acepta la credencial de este navegador .* «🔑 Claves»\.$/);
  assert.equal(p.header(), '⚠️ Sin subir');
  for (let i = 0; i < 3; i++) assert.equal(await p.minute(), false);
  assert.equal(calls.length, 1);
  gitHubFails = () => null;
  store.set('huellas_master_gh_token', 'prueba-2');
  assert.equal(await p.minute(), true);
  assert.equal(uploads(), 1);
  assert.equal(p.header(), '✓ Guardado');
});

test('GitHub Pages, a delete that waits with a credential already refused: told once, without asking GitHub', async () => {
  gitHubFails = () => 401;
  await sync.pushDocumentariesToGitHub(docs());
  sync.queueRemoteTombstone('doc-gone', 'Borrado');
  calls = [];
  const p = openPage(true);
  assert.equal(await p.minute(), true);
  assert.match(p.state.notice, /GitHub no acepta la credencial/);
  assert.equal(await p.minute(), false);
  assert.equal(calls.length, 0);
});

test('GitHub Pages, 403: as before, the timer does not send it again', async () => {
  const p = openPage(true);
  gitHubFails = () => 403;
  await p.save({ topic: 'x' });
  assert.match(p.state.notice, /HTTP 403\. .*Si se repite, revisa la credencial/);
  assert.equal(await p.minute(), false);
});

// ---- 2. the Mac answers 200 but did not store it -------------------------------------------------------------------
test('the Mac, _notSaved: never «Guardado», what was typed stays, nothing is sent again; the next save carries it', async () => {
  const p = openPage(false);
  macAnswers = (body) => ({ status: 200, body: { ...body, _patchKeys: undefined, _notSaved: true, _reason: 'store-paused' } });
  await p.save({ topic: 'escrito' });
  assert.equal(p.header(), '⚠️ Sin subir');
  assert.match(p.state.notice, /^No entró en la Mac: /);
  assert.equal(p.state.docs[0].topic, 'escrito');
  assert.equal(await p.minute(), false);
  assert.equal(macPuts.length, 1);
  assert.equal(calls.length, 0, 'it fell back to GitHub');
  // the Mac stores again: it answers its own copy plus only the keys it was sent
  macAnswers = (body) => {
    const stored: any = { ...docs()[0], topic: 'viejo' };
    for (const k of body._patchKeys) stored[k] = body[k];
    return { status: 200, body: stored };
  };
  await p.save({ title: 'B' });
  assert.deepEqual([...macPuts[1]._patchKeys].sort(), ['title', 'topic']);
  assert.equal(p.state.docs[0].topic, 'escrito');
  assert.equal(p.header(), '✓ Guardado');
  assert.equal(p.state.notice, '');
  await p.save({ title: 'C' });
  assert.deepEqual(macPuts[2]._patchKeys, ['title']);
});

test('the Mac, a deleted documentary: told, and nothing is owed', async () => {
  const p = openPage(false);
  macAnswers = () => ({ status: 200, body: { deleted: true, _notSaved: true } });
  await p.save({ topic: 'escrito' });
  assert.equal(p.state.notice, 'No entró en la Mac: este documental está borrado.');
  assert.equal(p.state.docs[0].topic, 'escrito');
  await p.save({ title: 'B' });
  assert.deepEqual(macPuts[1]._patchKeys, ['title']);
});

test('the Mac, a normal save: «Guardado» as always; a 500 still falls back to GitHub', async () => {
  const p = openPage(false);
  await p.save({ topic: 'x' });
  assert.equal(p.header(), '✓ Guardado');
  assert.equal(p.state.notice, '');
  macAnswers = () => ({ status: 500, body: { error: 'disco lleno' } });
  assert.equal(await p.save({ topic: 'y' }), true);
  assert.equal(uploads(), 1);
});

test('every place of the page that sends a documentary to the Mac reads the answer', () => {
  assert.match(app, /if \(!res\.ok\) triggerDebouncedCloudPush\(nextList\);\s*else if \(!tellMacDidNotSave\(await res\.json\(\)\.catch\(\(\) => null\), 'by-hand'\)\) clearUploadNotice\(\);/);
  assert.match(app, /setMainView\('studio'\);\s*tellMacDidNotSave\(created\);\s*return;/);
  assert.match(app, /saveLocalCachedDocumentaries\(next\);\s*tellMacDidNotSave\(copy\);\s*return;/);
  assert.equal(notices.macNotSavedNotice({ id: 'doc-a', topic: 'x' }), '');
  assert.equal(notices.macNotSavedNotice(null), '');
  assert.match(notices.macNotSavedNotice({ id: 'doc-a', _notSaved: true }, 'by-hand'), /Vuelve a hacerlo en un rato\.$/);
});
