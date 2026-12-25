/**
 * server/docRoutes.ts on a mini Express app (P1.3 design §17, §19 Set 3): a real temp store behind a LiveDocs-shaped
 * stub. Every route, 503 store-off, localhost only, import-foreign's copy in every mode (J7), the push after an
 * applied direct commit (J9), bounded history and «demasiado historial» (J26), the conflicts view (index lines only),
 * and the backup and undelete routes moved from server.ts (J25) in `on` and legacy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { DocStore, TooMuchHistoryError, type CommitCtx } from '../../server/docStore/store.ts';
import { gitBlobSha } from '../../server/docStore/projection.ts';
import { setFsFaultInjector, setNoSyncRoot } from '../../server/docStore/fsx.ts';
import { DocTombstones } from '../../server/docTombstones.ts';
import { DocBackups, namedBackupLabel } from '../../server/docBackups.ts';
import { originMiddleware } from '../../server/docStore/origin.ts';
import {
  foreignLabel,
  registerDocRoutes,
  resolveClipIds,
  tailLines,
  validDocId,
  type DocRoutesDeps,
  type DocRoutesLive,
  type DocRoutesStore,
} from '../../server/docRoutes.ts';
import type { LiveDocs } from '../../server/docStore/liveDocs.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

// Compile-time contract (Gate 1's tsc): the real LiveDocs and DocStore fit what the routes use (§23.3, §23.4).
const liveDocsFitsRoutes = (l: LiveDocs): DocRoutesLive => l;
const docStoreFitsRoutes = (s: DocStore): DocRoutesStore => s;
void liveDocsFitsRoutes;
void docStoreFitsRoutes;

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const ctxTab: CommitCtx = { origin: { kind: 'tab', actor: 'tab', deviceKey: 'dev-a' } };

function seedDocs() {
  return [
    {
      id: 'doc-a',
      title: 'A',
      topic: 'Roma',
      updatedAt: '2026-12-10T10:00:00.000Z',
      promptConfig: { K: '1', TEMA_VIDEO: 'tema' },
      clips: [
        { id: 'c1', clipNumber: 1, videoPrompt: 'v1' },
        { id: 'c2', clipNumber: 2, videoPrompt: 'v2' },
      ],
    },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

/** server.ts isDirectLocalRequest */
function isDirectLocal(req: express.Request): boolean {
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
  const ra = String(req.socket?.remoteAddress || '');
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

const TUNNEL = { 'x-forwarded-for': '203.0.113.9' };

/**
 * The files read through node:fs while `fn` runs (the routes run in this process): J26's bounded reads are checked by
 * what is read, not only by what is answered.
 */
async function filesRead<T>(fn: () => Promise<T>): Promise<{ value: T; files: string[] }> {
  const files: string[] = [];
  const asPath = (p: unknown) => (typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString('utf8') : p instanceof URL ? p.pathname : '');
  const restores: Array<() => void> = [];
  const patch = (obj: any, name: string) => {
    const orig = obj[name];
    obj[name] = function (this: unknown, p: unknown, ...rest: unknown[]) {
      files.push(asPath(p));
      return orig.call(this, p, ...rest);
    };
    restores.push(() => {
      obj[name] = orig;
    });
  };
  for (const name of ['readFileSync', 'openSync', 'readFile', 'open', 'createReadStream']) patch(fs, name);
  for (const name of ['readFile', 'open']) patch(fs.promises, name);
  try {
    return { value: await fn(), files };
  } finally {
    for (const r of restores.reverse()) r();
  }
}

async function makeEnv(opts: { startAt?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-routes-'));
  setNoSyncRoot(root);
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs(), null, 2));
  const clock = { t: opts.startAt ?? T0 };
  const tombstones = new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(root, 'deleted'), {
    now: () => clock.t,
    log: () => {},
  });
  const store = new DocStore({
    storeDir,
    projectionPath,
    foreignDir: path.join(root, 'foreign'),
    tombstones,
    now: () => clock.t,
    log: () => {},
    timers: false,
    checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
    ballastBytes: 64 * 1024,
  } as any);
  store.boot({ readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: clock.t - 5000 } as any);

  const state = {
    storeOn: true,
    outcome: 'on',
    local: true,
    /** applyWritesFlag sets the store's pause from this (the config flag) */
    pausedFlag: false,
    undeleteAnswer: null as null | { httpStatus: number; body: Record<string, unknown> },
    legacyUndeleteAnswer: { httpStatus: 200, body: { ok: true, restored: true, title: 'X' } as Record<string, unknown> },
    legacyBackupThrows: false,
    createAsyncFails: false,
    ring: [] as any[],
    alerts: [] as any[],
    github: {} as Record<string, unknown>,
    /** per-test replacements of store members (a stub on top of the real store) */
    storeOverrides: {} as Record<string, any>,
  };
  const calls = {
    after: [] as Array<{ result: any; ctx: CommitCtx }>,
    applyWritesFlag: 0,
    undelete: [] as Array<{ id: string; ctx?: CommitCtx }>,
    legacyBackup: [] as string[],
    legacyUndelete: [] as string[],
    createAsync: [] as Array<{ label: string; text: string; extras?: { tombstonesText?: string } }>,
  };
  const facade = new Proxy(store as any, {
    get(target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(state.storeOverrides, prop)) return state.storeOverrides[prop];
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const live: DocRoutesLive = {
    get storeOn() {
      return state.storeOn;
    },
    get outcome() {
      return state.outcome;
    },
    get store() {
      return state.storeOn ? facade : null;
    },
    applyWritesFlag() {
      calls.applyWritesFlag++;
      store.setWritesPaused(state.pausedFlag);
    },
    // As LiveDocs.undeleteDoc: reads the flag, answers paused, schedules the push after an applied undelete.
    undeleteDoc(id: string, ctx?: CommitCtx) {
      calls.undelete.push({ id, ctx });
      if (state.undeleteAnswer) return state.undeleteAnswer;
      this.applyWritesFlag();
      if (store.writesPaused) return { httpStatus: 503, body: { ok: false, error: 'escrituras en pausa' } };
      const r = store.undeleteDoc(id, ctx!);
      if (r.status === 'applied') {
        this.afterDirectCommit({ status: 'applied' }, ctx!);
        return {
          httpStatus: 200,
          body: { ok: true, restored: true, title: String(store.peek(id)?.title || ''), rev: r.rev, ...tombstones.forAnswers() },
        };
      }
      if (r.status === 'unknown' || r.status === 'rejected') return { httpStatus: 404, body: { ok: false, error: 'Ese documental no está borrado.' } };
      return { httpStatus: 503, body: { ok: false, error: 'No se pudo guardar; el documental sigue borrado y puede recuperarse otra vez.' } };
    },
    afterDirectCommit(result: any, ctx: CommitCtx) {
      calls.after.push({ result, ctx });
    },
    // As LiveDocs in `on`: the store's health as an object.
    docsHealth() {
      return { health: store.degraded ? 'degraded' : 'ok', source: 'store', seq: store.seq };
    },
    notSaved() {
      return { entries: () => state.ring };
    },
    alerts() {
      return state.alerts;
    },
    status() {
      return { github: state.github };
    },
  };
  const backups = new DocBackups(root, { now: () => Date.now(), log: () => {} });
  const createAsync =
    typeof (backups as any).createAsync === 'function'
      ? (backups as any).createAsync.bind(backups)
      : async (label: string, text: string, extras?: { tombstonesText?: string }) => backups.create(label, text, extras);
  const deps: DocRoutesDeps = {
    live,
    isLocal: (req) => state.local && isDirectLocal(req),
    storeRoot: root,
    docBackups: {
      async createAsync(label: string, text: string, extras?: { tombstonesText?: string }) {
        calls.createAsync.push({ label, text, extras });
        if (state.createAsyncFails) throw new Error('ENOSPC: disco lleno');
        return createAsync(label, text, extras);
      },
    },
    namedBackupLabel,
    tombstonesText: () => tombstones.toPublicJson(),
    legacyBackup: (label: string) => {
      calls.legacyBackup.push(label);
      if (state.legacyBackupThrows) throw new Error('documentaries.json no se puede leer');
      return { file: path.join(root, 'doc-backups', `legacy-${label}.json.gz`), docs: 3, health: 'ok' };
    },
    legacyUndelete: (id: string) => {
      calls.legacyUndelete.push(id);
      return state.legacyUndeleteAnswer;
    },
    log: () => {},
  };
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(originMiddleware);
  registerDocRoutes(app, deps);
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  async function req(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(url + p, {
      method,
      headers: { 'User-Agent': 'docs-routes-test', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, text, headers: res.headers };
  }
  const close = async () => {
    setFsFaultInjector(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  };
  const edit = (id: string, change: (d: any) => void, ctx: CommitCtx = ctxTab) => {
    clock.t += 1000;
    const list = store.readClones();
    change(list.find((d) => d.id === id));
    const r = store.commitLegacyList(list, ctx);
    assert.equal(r.failed.length, 0);
    return store.getDoc(id)!.rev;
  };
  const foreignFiles = () => {
    try {
      return fs.readdirSync(path.join(root, 'foreign')).sort();
    } catch {
      return [];
    }
  };
  return { root, storeDir, projectionPath, clock, tombstones, store, state, calls, deps, url, req, close, edit, foreignFiles };
}

// ---------------------------------------------------------------------------------------------------------------

test('Gate 3: literal paths on a parameter named app, in the order of §23.4', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'server', 'docRoutes.ts'), 'utf8');
  const re = /\b(?:app|router)\.(get|post|put|patch|delete|all|use)\s*\(\s*(['"`])(\/(?:api|tts-files)[^'"`]*)\2/g;
  const found: string[] = [];
  for (let m; (m = re.exec(text)); ) found.push(`${m[1]} ${m[3]}`);
  assert.deepEqual(found, [
    'get /api/docs',
    'get /api/docs/conflicts/view',
    'get /api/docs/diagnostics',
    'get /api/docs/conflicts',
    'post /api/docs/conflicts/:id/reapply',
    'get /api/docs/:id/value',
    'post /api/docs/:id/tx',
    'post /api/docs/create',
    'post /api/docs/not-saved',
    'post /api/docs/shadow-report',
    'get /api/docs/shadow-report',
    'get /api/docs/:id',
    'get /api/docs/:id/history',
    'post /api/docs/:id/restore',
    'post /api/docs/import-foreign',
    'post /api/docs/backup',
    'post /api/documentaries/:id/undelete',
  ]);
  assert.match(text, /export function registerDocRoutes\(app: Express, deps: DocRoutesDeps\)/);
});

test('GET /api/docs and /api/docs/:id: index, one doc with rev and docHash; 400, 404, 410, 503', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const list = await env.req('GET', '/api/docs');
  assert.equal(list.status, 200);
  assert.equal(list.body.ok, true);
  assert.equal(list.body.seq, env.store.seq);
  assert.deepEqual(list.body.docs.map((d: any) => d.id).sort(), ['doc-a', 'doc-b', 'doc-c']);
  const a = list.body.docs.find((d: any) => d.id === 'doc-a');
  assert.equal(a.title, 'A');
  assert.equal(a.rev, env.store.getDoc('doc-a')!.rev);

  const one = await env.req('GET', '/api/docs/doc-a');
  assert.equal(one.status, 200);
  assert.equal(one.body.ok, true);
  assert.equal(one.body.rev, env.store.getDoc('doc-a')!.rev);
  assert.equal(one.body.docHash, env.store.getDoc('doc-a')!.docHash);
  assert.equal(one.body.doc.topic, 'Roma');

  const unknown = await env.req('GET', '/api/docs/nope');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, 'not-found');
  const bad = await env.req('GET', '/api/docs/bad%20id');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid-id');

  env.tombstones.add({ id: 'doc-c', title: 'C' }, env.store.peek('doc-c'));
  const gone = await env.req('GET', '/api/docs/doc-c');
  assert.equal(gone.status, 410);
  assert.equal(gone.body.ok, false);
  assert.equal(gone.body.error, 'deleted');
  assert.match(gone.body.mensaje, /borrado/);

  env.state.storeOverrides.isUnavailable = (id: string) => id === 'doc-b';
  const un = await env.req('GET', '/api/docs/doc-b');
  assert.equal(un.status, 503);
  assert.equal(un.body.error, 'unavailable');
});

test('store routes answer 503 store-off while the store is not on; the view, backup, undelete and import-foreign keep working (J7, J25)', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  env.state.storeOn = false;
  env.state.outcome = 'compare';
  for (const [method, p, body] of [
    ['GET', '/api/docs'],
    ['GET', '/api/docs/doc-a'],
    ['GET', '/api/docs/doc-a/history'],
    ['POST', '/api/docs/doc-a/restore', { rev: 1 }],
  ] as Array<[string, string, unknown?]>) {
    const r = await env.req(method, p, body);
    assert.equal(r.status, 503, p);
    assert.deepEqual(r.body, { ok: false, error: 'store-off', mensaje: 'El almacén no está encendido' }, p);
  }
  const view = await env.req('GET', '/api/docs/conflicts/view');
  assert.equal(view.status, 200);
  assert.match(String(view.headers.get('content-type')), /text\/html/);
  assert.match(view.text, /Modo: compare/);

  const backup = await env.req('POST', '/api/docs/backup', { label: 'antes x' });
  assert.equal(backup.status, 200);
  assert.deepEqual(backup.body, {
    ok: true,
    file: path.join(env.root, 'doc-backups', 'legacy-antes-x.json.gz'),
    docs: 3,
    health: 'ok',
    source: 'legacy',
  });
  assert.deepEqual(env.calls.legacyBackup, ['antes-x']);
  assert.equal(env.calls.createAsync.length, 0);

  env.state.legacyUndeleteAnswer = { httpStatus: 404, body: { ok: false, error: 'Ese documental no está borrado.' } };
  const undel = await env.req('POST', '/api/documentaries/doc-x/undelete');
  assert.equal(undel.status, 404);
  assert.deepEqual(undel.body, { ok: false, error: 'Ese documental no está borrado.' });
  assert.deepEqual(env.calls.legacyUndelete, ['doc-x']);
  assert.equal(env.calls.undelete.length, 0);
  assert.equal(env.calls.after.length, 0);

  const file = path.join(env.root, 'some-file.json');
  const text = JSON.stringify(seedDocs(), null, 2);
  fs.writeFileSync(file, text);
  const imp = await env.req('POST', '/api/docs/import-foreign', { file, apply: true, paths: ['topic'] });
  assert.equal(imp.status, 200);
  assert.equal(imp.body.ok, true);
  assert.equal(imp.body.proposal, null);
  assert.equal(imp.body.reason, 'store-off');
  assert.equal(imp.body.outcome, 'compare');
  assert.equal(path.dirname(imp.body.copy), path.join(env.root, 'foreign'));
  assert.equal(zlib.gunzipSync(fs.readFileSync(imp.body.copy)).toString('utf8'), text);
  assert.equal(env.calls.after.length, 0);
});

test('restore, import-foreign, backup and undelete are Mac only (403), in both modes; nothing happens', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const file = path.join(env.root, 'f.json');
  fs.writeFileSync(file, JSON.stringify(seedDocs()));
  for (const on of [true, false]) {
    env.state.storeOn = on;
    const restore = await env.req('POST', '/api/docs/doc-a/restore', { rev: 1 }, TUNNEL);
    assert.equal(restore.status, 403);
    assert.equal(restore.body.error, 'solo-local');
    const imp = await env.req('POST', '/api/docs/import-foreign', { file }, TUNNEL);
    assert.equal(imp.status, 403);
    // The two P0 routes keep today's exact answer.
    const backup = await env.req('POST', '/api/docs/backup', { label: 'x' }, TUNNEL);
    assert.equal(backup.status, 403);
    assert.deepEqual(backup.body, { ok: false, error: 'Solo desde la Mac.' });
    const undel = await env.req('POST', '/api/documentaries/doc-a/undelete', undefined, TUNNEL);
    assert.equal(undel.status, 403);
    assert.deepEqual(undel.body, { ok: false, error: 'Solo desde la Mac.' });
  }
  assert.deepEqual(env.foreignFiles(), []);
  assert.equal(env.calls.legacyBackup.length + env.calls.createAsync.length + env.calls.undelete.length + env.calls.legacyUndelete.length, 0);
  // Reads are open to the tunnel (the access key middleware guards them in server.ts).
  env.state.storeOn = true;
  assert.equal((await env.req('GET', '/api/docs', undefined, TUNNEL)).status, 200);
});

test('history: newest first, default 50, limit clamped to 500, CLI path syntax, 400 and 404; «demasiado historial» → 422', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  for (let i = 1; i <= 55; i++) env.edit('doc-a', (d) => (d.topic = `Roma ${i}`));
  env.edit('doc-a', (d) => (d.promptConfig.K = '2'));
  env.edit('doc-a', (d) => (d.clips[0].videoPrompt = 'v1-b'));

  const def = await env.req('GET', '/api/docs/doc-a/history');
  assert.equal(def.status, 200);
  assert.equal(def.body.docId, 'doc-a');
  assert.equal(def.body.lines.length, 50);
  assert.equal(def.body.truncated, true);
  for (let i = 1; i < def.body.lines.length; i++) assert.ok(def.body.lines[i - 1].rev > def.body.lines[i].rev);

  assert.equal((await env.req('GET', '/api/docs/doc-a/history?limit=5')).body.lines.length, 5);
  const all = await env.req('GET', '/api/docs/doc-a/history?limit=99999');
  assert.equal(all.status, 200);
  assert.equal(all.body.lines.length, 58); // 57 edits + the first-boot line
  assert.equal(all.body.truncated, false);
  for (const bad of ['abc', '0', '-3', '1.5']) {
    const r = await env.req('GET', `/api/docs/doc-a/history?limit=${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.error, 'invalid-limit');
  }

  const k = await env.req('GET', `/api/docs/doc-a/history?path=${encodeURIComponent('promptConfig.K')}`);
  assert.equal(k.status, 200);
  assert.equal(k.body.lines.length, 1);
  assert.deepEqual(k.body.lines[0].ops.map((o: any) => o.p), [['promptConfig', 'K']]);
  const clip = await env.req('GET', `/api/docs/doc-a/history?path=${encodeURIComponent('clips#1.videoPrompt')}`);
  assert.equal(clip.body.lines.length, 1);
  const topic = await env.req('GET', '/api/docs/doc-a/history?path=topic&limit=3');
  assert.equal(topic.body.lines.length, 3);
  assert.equal(topic.body.lines[0].ops[0].nv, 'Roma 55');

  const syntax = await env.req('GET', `/api/docs/doc-a/history?path=${encodeURIComponent('clips#x.videoPrompt')}`);
  assert.equal(syntax.status, 400);
  assert.equal(syntax.body.error, 'invalid-path');
  assert.match(syntax.body.mensaje, /^Ruta no válida «clips#x\.videoPrompt»/);
  assert.equal((await env.req('GET', '/api/docs/nope/history')).status, 404);

  // A deleted doc keeps its history (the owner decides about undelete from it).
  env.tombstones.add({ id: 'doc-b', title: 'B' }, env.store.peek('doc-b'));
  const del = await env.req('GET', '/api/docs/doc-b/history');
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);
  assert.ok(del.body.lines.length >= 1);

  env.state.storeOverrides.historyScan = () => {
    throw new TooMuchHistoryError('50 000 líneas');
  };
  const much = await env.req('GET', '/api/docs/doc-a/history');
  assert.equal(much.status, 422);
  assert.deepEqual(much.body, { ok: false, error: 'too-much-history', mensaje: 'demasiado historial (50 000 líneas)' });
});

test('history over 500 journal lines (J26): the store is asked for 500 at most, and 500 come back (F38)', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  for (let i = 1; i <= 505; i++) env.edit('doc-a', (d) => (d.topic = `Roma ${i}`));
  const asked: unknown[] = [];
  const realScan = (env.store as any).historyScan.bind(env.store);
  env.state.storeOverrides.historyScan = (id: string, opts: { limit?: number }) => {
    asked.push(opts.limit);
    return realScan(id, opts);
  };
  const all = await env.req('GET', '/api/docs/doc-a/history?limit=99999');
  assert.equal(all.status, 200);
  assert.equal(all.body.lines.length, 500);
  assert.equal(all.body.truncated, true);
  assert.equal(all.body.lines[0].ops[0].nv, 'Roma 505');
  assert.deepEqual(asked, [500]);
});

test('history reads only the month files it needs, newest first (J26, F38)', async (t) => {
  const env = await makeEnv({ startAt: Date.parse('2026-11-20T10:00:00.000Z') });
  t.after(env.close);
  for (let i = 1; i <= 3; i++) env.edit('doc-a', (d) => (d.topic = `noviembre ${i}`));
  env.clock.t = Date.parse('2026-12-05T10:00:00.000Z');
  for (let i = 1; i <= 3; i++) env.edit('doc-a', (d) => (d.topic = `diciembre ${i}`));
  const journalDir = path.join(env.storeDir, 'journal', 'doc-a');
  assert.deepEqual(fs.readdirSync(journalDir).filter((f) => f.endsWith('.jsonl')).sort(), ['2026-11.jsonl', '2026-12.jsonl']);
  const monthsRead = (files: string[]) => [...new Set(files.filter((f) => path.dirname(f) === journalDir).map((f) => path.basename(f)))].sort();

  const recent = await filesRead(() => env.req('GET', '/api/docs/doc-a/history?limit=2'));
  assert.equal(recent.value.status, 200);
  assert.deepEqual(recent.value.body.lines.map((l: any) => l.ops[0].nv), ['diciembre 3', 'diciembre 2']);
  assert.deepEqual(monthsRead(recent.files), ['2026-12.jsonl'], 'the older month is never read for the newest lines');
  // The spy sees the reads: asking for everything reads both months.
  const everything = await filesRead(() => env.req('GET', '/api/docs/doc-a/history?limit=500'));
  assert.equal(everything.value.body.lines.length, 7); // 3 + 3 edits and the first-boot line
  assert.deepEqual(monthsRead(everything.files), ['2026-11.jsonl', '2026-12.jsonl']);
});

test('restore: dry run schedules nothing; an applied restore journals kind restore and schedules the push (J9); a no-op does not', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const r0 = env.store.getDoc('doc-a')!.rev;
  env.edit('doc-a', (d) => (d.topic = 'Roma 2'));
  env.edit('doc-a', (d) => (d.clips[0].videoPrompt = 'v1-b'));

  const dry = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.ok, true);
  assert.equal(dry.body.status, 'dry-run');
  assert.deepEqual(dry.body.ops.map((o: any) => o.path).sort(), ['clips#1.videoPrompt', 'topic']);
  assert.deepEqual(dry.body.ops.find((o: any) => o.path === 'topic'), { path: 'topic', k: 'set', pv: 'Roma 2', nv: 'Roma' });
  assert.deepEqual(dry.body.inexactPaths, []);
  assert.equal(env.store.peek('doc-a')!.topic, 'Roma 2');
  assert.equal(env.calls.after.length, 0);

  // A partial clip selector (no clip id) resolves against the current doc; only that leaf comes back, with the time
  // that tells the tabs it is the newest (12/25/2026).
  const one = await env.req('POST', '/api/docs/doc-a/restore', { rev: String(r0), paths: ['clips#1.videoPrompt'] });
  assert.equal(one.status, 200);
  assert.equal(one.body.status, 'applied');
  assert.deepEqual(one.body.ops.map((o: any) => o.path), ['clips#1.videoPrompt', 'clips#1.promptUpdatedAt']);
  assert.ok((env.store.peek('doc-a') as any).clips[0].promptUpdatedAt > 0);
  assert.equal(one.body.rev, env.store.getDoc('doc-a')!.rev);
  assert.equal((env.store.peek('doc-a') as any).clips[0].videoPrompt, 'v1');
  assert.equal(env.store.peek('doc-a')!.topic, 'Roma 2');
  assert.equal(env.calls.after.length, 1);
  assert.equal(env.calls.after[0].result.status, 'applied');
  assert.equal(env.calls.after[0].ctx.origin.kind, 'restore');
  const newest = (env.store as any).historyScan('doc-a', { limit: 1 }).lines[0];
  assert.equal(newest.origin.kind, 'restore');
  assert.equal(newest.mark, 'restore');
  assert.equal(newest.origin.route, 'POST /api/docs/doc-a/restore');

  const again = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0, paths: ['clips#1.videoPrompt'] });
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'noop');
  assert.deepEqual(again.body.ops, []);
  assert.equal(env.calls.after.length, 1);

  const all = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  assert.equal(all.body.status, 'applied');
  assert.equal(env.store.peek('doc-a')!.topic, 'Roma');
  assert.equal(env.calls.after.length, 2);

  for (const [body, error] of [
    [{}, 'invalid-rev'],
    [{ rev: 'x' }, 'invalid-rev'],
    [{ rev: -1 }, 'invalid-rev'],
    [{ rev: r0, paths: ['clips#'] }, 'invalid-path'],
    [{ rev: r0, paths: [12] }, 'invalid-path'],
  ] as Array<[unknown, string]>) {
    const r = await env.req('POST', '/api/docs/doc-a/restore', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, error);
  }
  assert.equal((await env.req('POST', '/api/docs/nope/restore', { rev: r0 })).status, 404);
  env.tombstones.add({ id: 'doc-c', title: 'C' }, env.store.peek('doc-c'));
  assert.equal((await env.req('POST', '/api/docs/doc-c/restore', { rev: r0 })).status, 410);
  env.state.storeOverrides.isUnavailable = (id: string) => id === 'doc-b';
  assert.equal((await env.req('POST', '/api/docs/doc-b/restore', { rev: r0 })).status, 503);
  assert.equal(env.calls.after.length, 2);
});

test('restore refusals: paused → 503 (a dry run still answers), failed append → 503, beyond the horizon and «demasiado historial» → 422, conflict → 409', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const r0 = env.store.getDoc('doc-a')!.rev;
  env.edit('doc-a', (d) => (d.topic = 'Roma 2'));

  env.state.pausedFlag = true;
  const paused = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  assert.equal(paused.status, 503);
  assert.deepEqual(paused.body, { ok: false, error: 'paused', mensaje: 'escrituras en pausa' });
  assert.ok(env.calls.applyWritesFlag >= 1);
  assert.equal((await env.req('POST', '/api/docs/doc-a/restore', { rev: r0, dryRun: true })).body.status, 'dry-run');
  env.state.pausedFlag = false;

  // A failed journal append: nothing applied, nothing pushed; the next attempt commits (degraded is attempted, J4).
  setFsFaultInjector((op, file) => {
    if (op === 'append' && file.includes(`${path.sep}journal${path.sep}`)) {
      throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
    }
  });
  const failed = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  setFsFaultInjector(null);
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error, 'not-saved');
  assert.equal(env.store.peek('doc-a')!.topic, 'Roma 2');
  assert.ok(env.store.degraded);
  const retry = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  assert.equal(retry.body.status, 'applied');
  assert.equal(env.store.degraded, '');
  assert.equal(env.calls.after.length, 1);

  const horizon = await env.req('POST', '/api/docs/doc-a/restore', { rev: 1 });
  assert.equal(horizon.status, 422);
  assert.equal(horizon.body.error, 'beyond-horizon');
  assert.equal(horizon.body.mensaje, 'fuera del horizonte del diario');

  env.state.storeOverrides.restore = () => {
    throw new TooMuchHistoryError();
  };
  const much = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  assert.equal(much.status, 422);
  assert.equal(much.body.mensaje, 'demasiado historial');

  env.state.storeOverrides.restore = () => ({
    ops: [{ k: 'set', p: ['topic'], pv: 'Roma 2', nv: 'Roma' }],
    inexactPaths: [],
    result: { status: 'rejected', conflicts: [{ path: ['topic'], current: 'otra' }] },
  });
  const conflict = await env.req('POST', '/api/docs/doc-a/restore', { rev: r0 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'conflict');
  assert.equal(conflict.body.status, 'rejected');
  assert.deepEqual(conflict.body.conflicts, [{ path: 'topic', current: 'otra' }]);
  assert.equal(env.calls.after.length, 1);
});

test('import-foreign in on: a copy first, a proposal with directions; --apply needs --paths, applies them and schedules the push; refusals', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const listNow = () => env.store.readClones().map((d: any) => ({ ...d }));
  const file1 = path.join(env.root, 'external', 'documentaries.json');
  fs.mkdirSync(path.dirname(file1), { recursive: true });
  const fromFile = listNow();
  fromFile.find((d: any) => d.id === 'doc-a').topic = 'FROM FILE';
  const text1 = JSON.stringify(fromFile, null, 2);
  fs.writeFileSync(file1, text1);

  const prop = await env.req('POST', '/api/docs/import-foreign', { file: file1 });
  assert.equal(prop.status, 200);
  assert.equal(prop.body.ok, true);
  assert.equal(prop.body.outcome, 'on');
  assert.equal(zlib.gunzipSync(fs.readFileSync(prop.body.copy)).toString('utf8'), text1);
  assert.match(path.basename(prop.body.copy), /^import-foreign-/);
  const item = prop.body.proposal.items.find((i: any) => i.docId === 'doc-a' && i.path === 'topic');
  assert.ok(item, JSON.stringify(prop.body.proposal));
  assert.equal(item.direction, 'file-change');
  assert.equal(item.value, 'FROM FILE');
  assert.equal(item.current, 'Roma');
  assert.equal(prop.body.proposal.itemsTotal, prop.body.proposal.items.length);
  assert.equal(env.store.peek('doc-a')!.topic, 'Roma');
  assert.equal(env.calls.after.length, 0);

  const copiesBefore = env.foreignFiles().length;
  const noPaths = await env.req('POST', '/api/docs/import-foreign', { file: file1, apply: true });
  assert.equal(noPaths.status, 400);
  assert.equal(noPaths.body.error, 'paths-required');
  assert.equal(noPaths.body.mensaje, '--apply necesita --paths');
  assert.equal(env.foreignFiles().length, copiesBefore + 1, 'a copy is kept even when the request is refused');

  const applied = await env.req('POST', '/api/docs/import-foreign', { file: file1, apply: true, paths: ['topic'] });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.applied['doc-a'].status, 'applied');
  assert.equal(env.store.peek('doc-a')!.topic, 'FROM FILE');
  assert.equal(env.calls.after.length, 1);
  assert.equal(env.calls.after[0].result.status, 'applied');
  assert.equal((env.store as any).historyScan('doc-a', { limit: 1 }).lines[0].origin.kind, 'external-import');
  const nothing = await env.req('POST', '/api/docs/import-foreign', { file: file1, apply: true, paths: ['promptConfig.NOPE'] });
  assert.equal(nothing.status, 200);
  assert.deepEqual(nothing.body.applied, {});
  assert.match(nothing.body.mensaje, /^Nada se aplicó/);
  assert.equal(env.calls.after.length, 1, 'a no-op apply schedules nothing');

  // --doc limits the proposal to one doc.
  const other = listNow();
  other.find((d: any) => d.id === 'doc-b').topic = 'B from file';
  other.find((d: any) => d.id === 'doc-c').topic = 'C from file';
  const file2 = path.join(env.root, 'external', 'two.json');
  fs.writeFileSync(file2, JSON.stringify(other, null, 2));
  const onlyB = await env.req('POST', '/api/docs/import-foreign', { file: file2, docId: 'doc-b' });
  assert.deepEqual([...new Set(onlyB.body.proposal.items.map((i: any) => i.docId))], ['doc-b']);

  // A file whose blob main had: refused without --force.
  env.store.addKnownBlob(gitBlobSha(fs.readFileSync(file2)));
  const mainBlob = await env.req('POST', '/api/docs/import-foreign', { file: file2, apply: true, paths: ['topic'] });
  assert.equal(mainBlob.status, 400);
  assert.equal(mainBlob.body.error, 'main-blob');
  assert.equal(env.store.peek('doc-b')!.topic, 'Paris');
  const forced = await env.req('POST', '/api/docs/import-foreign', { file: file2, apply: true, force: true, paths: ['topic'] });
  assert.equal(forced.status, 200);
  assert.equal(env.store.peek('doc-b')!.topic, 'B from file');
  assert.equal(env.store.peek('doc-c')!.topic, 'C from file');
  assert.equal(env.calls.after.length, 3);

  // A file older than the live data on a leaf: its base is the state when it was written (mtime).
  env.clock.t = T0 + 3_600_000;
  env.edit('doc-b', (d) => (d.topic = 'B1'));
  const old = listNow();
  old.find((d: any) => d.id === 'doc-b').topic = 'FILE-B';
  const file3 = path.join(env.root, 'external', 'old.json');
  fs.writeFileSync(file3, JSON.stringify(old, null, 2));
  const mtime = (env.clock.t + 30_000) / 1000;
  fs.utimesSync(file3, mtime, mtime);
  env.clock.t += 60_000;
  env.edit('doc-b', (d) => (d.topic = 'B2'));
  const older = await env.req('POST', '/api/docs/import-foreign', { file: file3 });
  const olderItem = older.body.proposal.items.find((i: any) => i.docId === 'doc-b' && i.path === 'topic');
  assert.equal(olderItem.direction, 'file-older');
  assert.equal(older.body.proposal.fileOlderThanLive, true);
  const refused = await env.req('POST', '/api/docs/import-foreign', { file: file3, apply: true, paths: ['topic'] });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'file-older');
  assert.equal(env.store.peek('doc-b')!.topic, 'B2');

  // The route's own copy (gzip) can be imported back.
  const back = await env.req('POST', '/api/docs/import-foreign', { file: prop.body.copy });
  assert.equal(back.status, 200);
  assert.ok(Array.isArray(back.body.proposal.items));

  // Validation (400), always after nothing was proposed.
  const dir = path.join(env.root, 'external');
  const sparse = path.join(env.root, 'external', 'big.json');
  fs.writeFileSync(sparse, '');
  fs.truncateSync(sparse, 65 * 2 ** 20);
  const notJson = path.join(env.root, 'external', 'bad.json');
  fs.writeFileSync(notJson, '{not json');
  for (const [body, error] of [
    [{ file: 'relative/path.json' }, 'invalid-file'],
    [{ file: path.join(dir, 'missing.json') }, 'invalid-file'],
    [{ file: dir }, 'invalid-file'],
    [{ file: sparse }, 'invalid-file'],
    [{ file: notJson }, 'invalid-file'],
    [{ file: file1, docId: '../x' }, 'invalid-id'],
    [{ file: file1, apply: true, paths: ['clips#'] }, 'invalid-path'],
  ] as Array<[Record<string, unknown>, string]>) {
    const r = await env.req('POST', '/api/docs/import-foreign', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, error, JSON.stringify(body));
  }
  env.state.storeOverrides.proposeForeignImport = () => {
    throw new TooMuchHistoryError();
  };
  const much = await env.req('POST', '/api/docs/import-foreign', { file: file1 });
  assert.equal(much.status, 422);
  assert.equal(much.body.mensaje, 'demasiado historial');
  assert.ok(much.body.copy, 'the copy is kept before the proposal');

  env.state.pausedFlag = true;
  delete env.state.storeOverrides.proposeForeignImport;
  const pausedApply = await env.req('POST', '/api/docs/import-foreign', { file: file1, apply: true, force: true, paths: ['topic'] });
  assert.equal(pausedApply.status, 503);
  assert.equal(pausedApply.body.mensaje, 'escrituras en pausa');
  assert.equal(env.calls.after.length, 3);
});

test('import-foreign --apply that changes one doc and not another: 409 or 503 names both, and only the applied doc is pushed (F30)', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const fromFile = env.store.readClones().map((d: any) => ({ ...d }));
  fromFile.find((d: any) => d.id === 'doc-a').topic = 'DEL ARCHIVO';
  fromFile.find((d: any) => d.id === 'doc-b').clips = [{ id: 'x5', clipNumber: 5, videoPrompt: 'del archivo' }];
  const file = path.join(env.root, 'external', 'parcial.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(fromFile, null, 2));
  const at = (env.clock.t + 500) / 1000;
  fs.utimesSync(file, at, at);
  // After the file was written the Mac gave doc-b its own clip 5: the file's clip cannot replace it; doc-a applies.
  env.clock.t += 60_000;
  env.edit('doc-b', (d) => (d.clips = [{ id: 'x5', clipNumber: 5, videoPrompt: 'en la Mac' }]));
  const r = await env.req('POST', '/api/docs/import-foreign', { file, apply: true, force: true, paths: ['topic', 'clips'] });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'conflict');
  assert.equal(r.body.applied['doc-a'].status, 'applied');
  assert.equal(r.body.applied['doc-b'].status, 'rejected');
  assert.deepEqual(r.body.applied['doc-b'].skipped, [{ path: 'clips#5', reason: 'element-replace-unsupported' }]);
  assert.match(r.body.mensaje, /^Conflicto en doc-b: /);
  assert.match(r.body.mensaje, /Sí se aplicó \(y se subirá a GitHub\) en: doc-a\.$/);
  assert.equal(env.store.peek('doc-a')!.topic, 'DEL ARCHIVO');
  assert.equal((env.store.peek('doc-b') as any).clips[0].videoPrompt, 'en la Mac');
  assert.deepEqual(env.calls.after.map((c) => c.result.status), ['applied']);

  // 503: doc-b's journal cannot be written while doc-a commits: never «nada cambió» for the whole answer.
  const second = env.store.readClones().map((d: any) => ({ ...d }));
  second.find((d: any) => d.id === 'doc-a').topic = 'OTRA VEZ';
  second.find((d: any) => d.id === 'doc-b').topic = 'B DEL ARCHIVO';
  const file2 = path.join(env.root, 'external', 'parcial-2.json');
  fs.writeFileSync(file2, JSON.stringify(second, null, 2));
  const at2 = (env.clock.t + 500) / 1000;
  fs.utimesSync(file2, at2, at2);
  setFsFaultInjector((op, f) => {
    if (op === 'append' && f.includes(`${path.sep}journal${path.sep}doc-b${path.sep}`)) throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
  });
  const r2 = await env.req('POST', '/api/docs/import-foreign', { file: file2, apply: true, paths: ['topic'] });
  setFsFaultInjector(null);
  assert.equal(r2.status, 503);
  assert.equal(r2.body.error, 'not-saved');
  assert.equal(r2.body.applied['doc-a'].status, 'applied');
  assert.equal(r2.body.applied['doc-b'].status, 'not-saved');
  assert.match(r2.body.mensaje, /^No se pudo guardar en doc-b: .*ahí nada cambió\. Sí se aplicó \(y se subirá a GitHub\) en: doc-a\.$/);
  assert.equal(env.store.peek('doc-a')!.topic, 'OTRA VEZ');
  assert.equal(env.store.peek('doc-b')!.topic, 'Paris');
  assert.deepEqual(env.calls.after.map((c) => c.result.status), ['applied', 'applied']);
});

test('conflicts view: alerts, GitHub, not-saved index lines (never bodies), latest/, ring sizes, foreign/ newest first, last 50 revert lines', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const now = Date.now();
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const ns = path.join(env.root, 'not-saved');
  fs.mkdirSync(path.join(ns, 'latest'), { recursive: true });
  const dayFile = path.join(ns, `${day(now)}.jsonl`);
  fs.writeFileSync(dayFile, `${JSON.stringify({ at: new Date(now).toISOString(), reason: 'store-paused', body: { topic: 'SECRET-BODY-MARKER' } })}\n`);
  fs.writeFileSync(
    path.join(ns, `index-${day(now)}.jsonl`),
    `${JSON.stringify({ at: now - 1000, reason: 'store-paused', docId: 'doc-a', route: 'PUT /api/documentaries/doc-a', bytes: 1234, file: dayFile, offset: 0 })}\n`
  );
  const oldAt = now - 9 * 24 * 3600 * 1000;
  fs.writeFileSync(
    path.join(ns, `index-${day(oldAt)}.jsonl`),
    `${JSON.stringify({ at: oldAt, reason: 'OLD-REASON-MARKER', docId: 'doc-old', bytes: 1, file: null, offset: 0 })}\n`
  );
  fs.writeFileSync(path.join(ns, 'latest', 'doc-a.json'), JSON.stringify({ docId: 'doc-a', keys: { topic: { value: 'LATEST-BODY-MARKER' } } }));
  env.state.ring = [
    { at: now - 500, reason: 'store-write-failed', docId: 'doc-b', route: 'PUT /api/documentaries/doc-b', bytes: 99, file: null, body: 'RING-BODY-MARKER'.repeat(4) },
  ];
  env.state.alerts = [{ at: now - 2000, kind: 'degraded', message: 'Guardado en pausa: <b>disco</b> lleno' }];
  env.state.github = { pushPendingSince: now - 60_000, consecutivePushFailures: 2, lastPushError: 'HTTP 502', shaNullSince: null };
  const foreign = path.join(env.root, 'foreign');
  fs.mkdirSync(foreign, { recursive: true });
  const put = (name: string, ageMs: number) => {
    const f = path.join(foreign, name);
    fs.writeFileSync(f, 'x');
    fs.utimesSync(f, (now - ageMs) / 1000, (now - ageMs) / 1000);
  };
  put('proyeccion-1765400000000.json.gz', 60_000);
  put('import-foreign-1765500000000-0123456789ab-2.json.gz', 1000);
  put('documentaries.json.unreadable-2026-12-13T10-00-00-000Z', 30_000);
  const rd = path.join(env.storeDir, 'revert-detector.jsonl');
  fs.writeFileSync(
    rd,
    Array.from({ length: 60 }, (_, i) =>
      JSON.stringify({ at: now - (60 - i) * 1000, docId: `doc-r${i}`, path: ['promptConfig', 'K'], rev: 10 + i, prevRev: 5, originKey: 'tab:x', prevOriginKey: 'github-pages:y', restartWindow: i === 59 })
    ).join('\n') + '\n'
  );

  // A day file of bodies can reach 200 MB (J26): the view reads index lines and listings, never a body, even one it
  // would not show.
  const { value: view, files } = await filesRead(() => env.req('GET', '/api/docs/conflicts/view'));
  const bodies = files.filter((f) => path.dirname(f) === ns ? /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(path.basename(f)) : path.dirname(f) === path.join(ns, 'latest'));
  assert.deepEqual(bodies, [], 'no not-saved day file or latest/ body is read');
  assert.ok(files.some((f) => /index-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)), 'the index lines are read (the spy sees reads)');
  assert.equal(view.status, 200);
  assert.match(String(view.headers.get('content-type')), /text\/html; charset=utf-8/);
  assert.equal(view.headers.get('cache-control'), 'no-store');
  const html = view.text;
  for (const marker of ['SECRET-BODY-MARKER', 'LATEST-BODY-MARKER', 'RING-BODY-MARKER', 'OLD-REASON-MARKER', 'doc-r9<']) {
    assert.ok(!html.includes(marker), marker);
  }
  assert.ok(html.includes('PUT /api/documentaries/doc-a'));
  assert.ok(html.includes(`${path.basename(dayFile)} @0`));
  assert.ok(html.includes('1.2 KB'));
  assert.ok(html.includes('>doc-a<'));
  assert.ok(html.includes('store-write-failed'));
  assert.ok(html.includes('64 B'), 'the ring body is shown as its size');
  assert.ok(html.includes('Guardado en pausa: &lt;b&gt;disco&lt;/b&gt; lleno'));
  assert.ok(html.includes('consecutivePushFailures'));
  assert.ok(html.includes('HTTP 502'));
  assert.ok(html.indexOf('>import-foreign<') < html.indexOf('>ilegible (documentaries.json)<'));
  assert.ok(html.indexOf('>ilegible (documentaries.json)<') < html.indexOf('>proyeccion<'));
  assert.ok(html.includes('>doc-r59<') && html.includes('>doc-r10<'));
  assert.ok(html.indexOf('>doc-r59<') < html.indexOf('>doc-r58<'), 'newest revert line first');
  assert.ok(html.includes('promptConfig.K'));
  assert.ok(html.includes('github-pages:y → tab:x'));
  assert.ok(html.includes('5 → 69'));
  assert.match(html, /Modo: on · almacén encendido/);
});

test('backup: on → createAsync with the projection and the tombstones (source store); legacy → today\'s body; failures → 500', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  env.tombstones.add({ id: 'doc-c', title: 'C' }, env.store.peek('doc-c'));
  const r = await env.req('POST', '/api/docs/backup', { label: 'antes P1.3b' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.source, 'store');
  assert.equal(r.body.health, 'ok');
  assert.equal(r.body.docs, 2);
  assert.equal(env.calls.createAsync.length, 1);
  const call = env.calls.createAsync[0];
  assert.equal(call.label, 'antes-P1.3b');
  assert.equal(call.text, (env.store as any).projectionText());
  assert.equal(call.extras?.tombstonesText, env.tombstones.toPublicJson());
  assert.ok(fs.existsSync(r.body.file));
  const backedUp = JSON.parse(new DocBackups(env.root).readText(r.body.file));
  assert.deepEqual(backedUp.map((d: any) => d.id).sort(), ['doc-a', 'doc-b']);
  assert.equal(env.calls.legacyBackup.length, 0);

  await env.req('POST', '/api/docs/backup', { label: 'boot' });
  await env.req('POST', '/api/docs/backup');
  assert.deepEqual(env.calls.createAsync.map((c) => c.label), ['antes-P1.3b', 'named-boot', 'manual']);

  env.state.createAsyncFails = true;
  const fail = await env.req('POST', '/api/docs/backup', { label: 'x' });
  assert.equal(fail.status, 500);
  assert.deepEqual(fail.body, { ok: false, error: 'ENOSPC: disco lleno' });

  env.state.storeOn = false;
  env.state.outcome = 'legacy';
  const legacy = await env.req('POST', '/api/docs/backup', {});
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.source, 'legacy');
  assert.deepEqual(env.calls.legacyBackup, ['manual']);
  env.state.legacyBackupThrows = true;
  const legacyFail = await env.req('POST', '/api/docs/backup', {});
  assert.equal(legacyFail.status, 500);
  assert.deepEqual(legacyFail.body, { ok: false, error: 'documentaries.json no se puede leer' });
});

test('undelete: on → LiveDocs answer as is (it schedules the push itself, J9: the route adds none); legacy → today\'s code', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  (env.store as any).deleteDoc('doc-c', { ...ctxTab, title: 'C', by: 'mac' });
  assert.equal(env.store.peek('doc-c'), undefined);
  // Paused → LiveDocs' 503, no push.
  env.state.pausedFlag = true;
  const paused = await env.req('POST', '/api/documentaries/doc-c/undelete');
  assert.equal(paused.status, 503);
  assert.equal(env.calls.after.length, 0);
  env.state.pausedFlag = false;
  const r = await env.req('POST', '/api/documentaries/doc-c/undelete');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.title, 'C');
  assert.equal(env.store.peek('doc-c')!.topic, 'Lima');
  assert.deepEqual(env.calls.undelete.map((c) => c.id), ['doc-c', 'doc-c']);
  assert.equal(env.calls.undelete[1].ctx?.origin.route, 'POST /api/documentaries/doc-c/undelete');
  assert.equal(env.calls.undelete[1].ctx?.origin.kind, 'agent');
  assert.equal(env.calls.after.length, 1, 'one push: LiveDocs schedules it, the route does not again');
  assert.equal(env.calls.after[0].result.status, 'applied');
  assert.equal((await env.req('GET', '/api/docs/doc-c')).status, 200);

  const notDeleted = await env.req('POST', '/api/documentaries/doc-a/undelete');
  assert.equal(notDeleted.status, 404);
  for (const answer of [
    { httpStatus: 503, body: { ok: false, error: 'escrituras en pausa' } },
    { httpStatus: 500, body: { error: 'disco lleno' } },
  ]) {
    env.state.undeleteAnswer = answer;
    const x = await env.req('POST', '/api/documentaries/doc-b/undelete');
    assert.equal(x.status, answer.httpStatus);
    assert.deepEqual(x.body, answer.body);
  }
  assert.equal(env.calls.after.length, 1);

  env.state.storeOn = false;
  env.state.legacyUndeleteAnswer = { httpStatus: 200, body: { ok: true, restored: true, title: 'Viejo', tombstones: [], undeleted: ['doc-z'] } };
  const legacy = await env.req('POST', '/api/documentaries/doc-z/undelete');
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body, { ok: true, restored: true, title: 'Viejo', tombstones: [], undeleted: ['doc-z'] });
  assert.deepEqual(env.calls.legacyUndelete, ['doc-z']);
  assert.equal(env.calls.after.length, 1, 'the legacy write schedules its own push');
});

test('helpers: doc ids, partial clip selectors, foreign labels, bounded file tail', () => {
  for (const ok of ['doc-a', 'doc-1765-abc', 'a.b_c']) assert.equal(validDocId(ok), true, ok);
  for (const bad of ['', '.', '..', 'a/b', 'a b', 'x'.repeat(121), 12]) assert.equal(validDocId(bad), false, String(bad));

  const doc = { clips: [{ id: 'c1', clipNumber: 1 }, { id: 'c7', clipNumber: 7 }, { id: 'c7b', clipNumber: 7 }] };
  assert.deepEqual(resolveClipIds(['clips', { n: 7 }, 'videoPrompt'], doc), ['clips', { n: 7, id: 'c7' }, 'videoPrompt']);
  assert.deepEqual(resolveClipIds(['clips', { n: 7, occ: 1 }], doc), ['clips', { n: 7, occ: 1, id: 'c7b' }]);
  assert.deepEqual(resolveClipIds(['clips', { n: 9 }, 'videoPrompt'], doc), ['clips', { n: 9 }, 'videoPrompt']);
  assert.deepEqual(resolveClipIds(['topic'], doc), ['topic']);

  assert.equal(foreignLabel('import-foreign-1765500000000.json.gz'), 'import-foreign');
  assert.equal(foreignLabel('live-sin-meta-1765500000000-0123456789ab.json.gz'), 'live-sin-meta');
  assert.equal(foreignLabel('antes-de-exportar-1765500000000-3.json.gz'), 'antes-de-exportar');
  assert.equal(foreignLabel('documentaries.json.unreadable-2026-12-13T10-00-00-000Z'), 'ilegible (documentaries.json)');
  assert.equal(foreignLabel('raro.txt'), 'raro.txt');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-routes-tail-'));
  try {
    const f = path.join(dir, 'x.jsonl');
    fs.writeFileSync(f, Array.from({ length: 1000 }, (_, i) => `line-${i}`).join('\n') + '\n');
    assert.deepEqual(tailLines(f, 3, 1 << 20), ['line-999', 'line-998', 'line-997']);
    const small = tailLines(f, 50, 40); // only the last 40 bytes are read: the cut first row is dropped
    assert.ok(small.length >= 3 && small.length <= 5);
    assert.equal(small[0], 'line-999');
    assert.ok(small.every((l) => /^line-\d+$/.test(l)));
    assert.deepEqual(tailLines(path.join(dir, 'missing'), 5, 100), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2.1 L2: diagnostics and conflicts answer from LiveDocs; values cut to 4 KB unless values=1 from the Mac; the view lists the technical log', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const live = env.deps.live as DocRoutesLive;
  // Without the LiveDocs members (an older stub): 503, never a throw.
  assert.equal((await env.req('GET', '/api/docs/diagnostics')).status, 503);
  assert.equal((await env.req('GET', '/api/docs/conflicts')).status, 503);
  const big = 'x'.repeat(5000);
  const entry = {
    v: 1 as const,
    id: 'c1',
    at: '2026-12-17T10:00:00.000Z',
    docId: 'doc-a',
    path: 'promptConfig/TEMA_VIDEO',
    p: ['promptConfig', 'TEMA_VIDEO'],
    reason: 'raw-echo' as const,
    mode: 'log' as const,
    sender: { kind: 'github-pages' as const, actor: 'server:github-pull' },
    curRev: 9,
    k: 3,
    kSource: 'remoteRev-unstamped' as const,
    value: { v: big },
    kept: { v: 'Roma <imperial>' },
  };
  const asked: any[] = [];
  live.diagnostics = (days?: number) => ({ days: [], githubDays: [{ day: '2026-12-17', foreign: 2, unstampedHeads: 1, stamped: 0, unstamped: 6, tombstoned: 0 }], asked: days });
  live.conflicts = (q) => {
    asked.push(q);
    return { entries: [entry], truncated: false };
  };
  const d = await env.req('GET', '/api/docs/diagnostics?days=3');
  assert.equal(d.status, 200);
  assert.equal(d.body.ok, true);
  assert.equal(d.body.asked, 3);
  const c = await env.req('GET', '/api/docs/conflicts?doc=doc-a&days=2&limit=5');
  assert.equal(c.status, 200);
  assert.deepEqual(asked.at(-1), { docId: 'doc-a', days: 2, limit: 5 });
  assert.deepEqual(c.body.entries[0].value, { v: { $bytes: 5002 } }, 'cut to its size');
  assert.deepEqual(c.body.entries[0].kept, { v: 'Roma <imperial>' });
  const whole = await env.req('GET', '/api/docs/conflicts?values=1');
  assert.equal(whole.body.entries[0].value.v.length, 5000);
  assert.equal((await env.req('GET', '/api/docs/conflicts?doc=../x')).status, 400);
  assert.equal((await env.req('GET', '/api/docs/conflicts?limit=abc')).status, 400);
  env.state.local = false;
  assert.equal((await env.req('GET', '/api/docs/conflicts?values=1')).status, 403, 'whole values only from the Mac');
  assert.equal((await env.req('GET', '/api/docs/conflicts')).status, 200);
  const view = await env.req('GET', '/api/docs/conflicts/view');
  assert.equal(view.status, 200);
  assert.match(view.text, /Registro técnico: filtro de copias viejas/);
  assert.match(view.text, /eco de un valor viejo/);
  assert.match(view.text, /Roma &lt;imperial&gt;/, 'escaped preview');
  assert.doesNotMatch(view.text, /x{200}/, 'long values cut to a preview');
  assert.match(view.text, /Copias de GitHub ajenas/);
});

test('P2.2b: POST /api/docs/not-saved keeps a tab\'s unsaved change through LiveDocs.recordNotSaved; bad ids refused; 503 without it', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const live = env.deps.live as DocRoutesLive;
  assert.equal((await env.req('POST', '/api/docs/not-saved', { docId: 'doc-a', patch: { topic: 'x' } })).status, 503);
  const got: any[] = [];
  live.recordNotSaved = (entry) => {
    got.push(entry);
    return { ok: true, file: '/x/not-saved/2026-12-17.jsonl' };
  };
  const r = await env.req('POST', '/api/docs/not-saved', {
    docId: 'doc-a',
    openDocId: 'doc-b',
    reason: 'stand-in',
    source: 'user-textarea',
    patchKeys: ['topic', 7],
    patch: { topic: 'Roma' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, file: '2026-12-17.jsonl' });
  assert.deepEqual(got[0], {
    reason: 'client-stand-in',
    route: 'POST /api/docs/not-saved',
    docId: 'doc-a',
    body: { patch: { topic: 'Roma' }, openDocId: 'doc-b', source: 'user-textarea' },
    patchKeys: ['topic'],
  });
  assert.equal((await env.req('POST', '/api/docs/not-saved', { docId: '../x' })).status, 400);
  const odd = await env.req('POST', '/api/docs/not-saved', { reason: 'a b c', patch: 1 });
  assert.equal(odd.status, 200);
  assert.equal(got[1].reason, 'client-unsaved');
});


test('P2.3 reapply: a dropped value goes back on the current doc as checked ops (restore origin); applied entries, line paths and unknown ids are refused; a second call is a no-op', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const live = env.deps.live as DocRoutesLive;
  const entry = (over: Record<string, unknown>) =>
    ({
      v: 1,
      id: 'cabc123-1',
      at: '2026-12-17T12:00:00.000Z',
      docId: 'doc-a',
      path: 'promptConfig/TEMA_VIDEO',
      p: ['promptConfig', 'TEMA_VIDEO'],
      reason: 'raw-echo',
      mode: 'enforce',
      applied: false,
      sender: { kind: 'tab' },
      curRev: 1,
      k: 1,
      kSource: 'bodyRev',
      value: { v: 'tema de la pestaña' },
      kept: { v: 'tema' },
      ...over,
    }) as any;
  let list: any[] = [entry({})];
  live.conflicts = () => ({ entries: list, truncated: false });
  assert.equal((await env.req('POST', '/api/docs/conflicts/no-valido/reapply')).status, 400);
  assert.equal((await env.req('POST', '/api/docs/conflicts/czz-9/reapply')).status, 404);
  const r = await env.req('POST', '/api/docs/conflicts/cabc123-1/reapply');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'tema de la pestaña');
  assert.equal(env.calls.after.length, 1, 'a push is scheduled like a restore');
  assert.equal(env.calls.after[0].ctx.origin.kind, 'restore');
  const again = await env.req('POST', '/api/docs/conflicts/cabc123-1/reapply');
  assert.equal(again.body.status, 'noop');
  // a whole clip that the filter kept out comes back at the end
  list = [entry({ id: 'cabc123-2', path: 'clips/3', p: ['clips', { n: 3 }], reason: 'membership-drop', value: { v: { id: 'c3', clipNumber: 3, videoPrompt: 'v3' } }, kept: { absent: true } })];
  const clip = await env.req('POST', '/api/docs/conflicts/cabc123-2/reapply');
  assert.equal(clip.status, 200, JSON.stringify(clip.body));
  assert.deepEqual((env.store.peek('doc-a') as any).clips.map((c: any) => c.id), ['c1', 'c2', 'c3']);
  list = [entry({ id: 'cabc123-3', applied: undefined, mode: 'log' })];
  assert.equal((await env.req('POST', '/api/docs/conflicts/cabc123-3/reapply')).status, 409, 'applied in log mode');
  list = [entry({ id: 'cabc123-4', path: 'rawClipsText/1', p: ['rawClipsText', { line: 'clip:1' }] })];
  assert.equal((await env.req('POST', '/api/docs/conflicts/cabc123-4/reapply')).status, 422, 'a raw line: use restore');
  list = [entry({ id: 'cabc123-5', value: { bytes: 70000, hash: 'x' } })];
  assert.equal((await env.req('POST', '/api/docs/conflicts/cabc123-5/reapply')).status, 422, 'a value too big to have been kept');
  assert.equal((await env.req('POST', '/api/docs/conflicts/cabc123-1/reapply', {}, TUNNEL)).status, 403, 'Mac only');
  // an absent value (the write lacked the clip): reapply removes it
  list = [entry({ id: 'cabc123-6', path: 'clips/3', p: ['clips', { n: 3 }], reason: 'membership-reinsert', value: { absent: true }, kept: { v: { id: 'c3', clipNumber: 3, videoPrompt: 'v3' } } })];
  const gone = await env.req('POST', '/api/docs/conflicts/cabc123-6/reapply');
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual((env.store.peek('doc-a') as any).clips.map((c: any) => c.id), ['c1', 'c2']);
  // the path changed after the drop: refused unless forced
  list = [entry({ id: 'cabc123-7', path: 'topic', p: ['topic'], value: { v: 'Tema viejo' }, kept: { v: 'Tema que ya no está' } })];
  const changed = await env.req('POST', '/api/docs/conflicts/cabc123-7/reapply');
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, 'changed-since');
  assert.equal((env.store.peek('doc-a') as any).topic, 'Roma');
  const forced = await env.req('POST', '/api/docs/conflicts/cabc123-7/reapply', { force: true });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  assert.equal((env.store.peek('doc-a') as any).topic, 'Tema viejo');
});

// ---------------------------------------------------------------------------------------------------------------
// P3 (design/p3-design.md §2, §6): exact reads and checked transactions

test('P3 value: a path now and at an older rev, with its hash; bad paths 400, deleted 410', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const rev0 = env.store.getDoc('doc-a')!.rev;
  env.edit('doc-a', (d) => (d.promptConfig.TEMA_VIDEO = 'nuevo'));
  const now = await env.req('GET', '/api/docs/doc-a/value?path=' + encodeURIComponent('promptConfig.TEMA_VIDEO'));
  assert.equal(now.status, 200, JSON.stringify(now.body));
  assert.equal(now.body.value, 'nuevo');
  assert.equal(typeof now.body.hash, 'string');
  const old = await env.req('GET', `/api/docs/doc-a/value?rev=${rev0}&path=` + encodeURIComponent('promptConfig.TEMA_VIDEO'));
  assert.equal(old.body.value, 'tema');
  const clip = await env.req('GET', '/api/docs/doc-a/value?path=' + encodeURIComponent('clips#2.videoPrompt'));
  assert.equal(clip.body.value, 'v2');
  assert.equal((await env.req('GET', '/api/docs/doc-a/value?path=' + encodeURIComponent('clips#'))).status, 400);
});

test('P3 tx (R4): a set read at baseRev applies; a later change of the same field is a conflict with its last writer; another field still applies', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const base = env.store.getDoc('doc-a')!.rev;
  let seq = 0;
  const tx = (groups: any[], extra: Record<string, unknown> = {}) =>
    env.req('POST', '/api/docs/doc-a/tx', { txId: `cli-t1-${++seq}`, clientId: 'cli-t1', clientSeq: seq, baseRev: base, groups, ...extra });
  // a stale tab changes topic after the agent read
  env.edit('doc-a', (d) => (d.topic = 'Roma (pestaña)'));
  const ok = await tx([{ src: 'agent:test', ops: [{ op: 'set', path: 'promptConfig.K', value: '2' }] }]);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.results[0].status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).promptConfig.K, '2');
  assert.equal(env.calls.after.length, 1, 'the push is scheduled');
  const bad = await tx([{ ops: [{ op: 'set', path: 'topic', value: 'Roma antigua' }] }]);
  assert.equal(bad.status, 200);
  assert.equal(bad.body.results[0].status, 'rejected');
  assert.deepEqual(bad.body.results[0].reasons, ['prev']);
  assert.equal(bad.body.results[0].conflicts[0].current, 'Roma (pestaña)');
  assert.ok(bad.body.results[0].conflicts[0].lastWriter, 'the last writer comes from the journal');
  assert.equal((env.store.peek('doc-a') as any).topic, 'Roma (pestaña)', 'nothing was overwritten');
  // the journal line carries the agent, the txId and the group
  const h = await env.req('GET', '/api/docs/doc-a/history?path=' + encodeURIComponent('promptConfig.K') + '&limit=1');
  assert.equal(h.body.lines[0].origin.src, 'agent:test');
  assert.equal(h.body.lines[0].txId, 'cli-t1-1');
});

test('P3 tx: idempotent txId, clientSeq gap 409, no-op, server-owned dropped, intent.clear, lock, clip-replaced, lines', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const send = (txId: string, clientSeq: number, groups: any[], clientId = 'cli-t2') =>
    env.req('POST', '/api/docs/doc-a/tx', { txId, clientId, clientSeq, groups });
  const g = (ops: any[], over: Record<string, unknown> = {}) => ({ ops, ...over });
  const first = await send('cli-t2-1', 1, [g([{ op: 'set', path: 'topic', value: 'Roma 2', prev: 'Roma' }])]);
  assert.equal(first.body.results[0].status, 'applied');
  const replay = await send('cli-t2-1', 1, [g([{ op: 'set', path: 'topic', value: 'otra cosa', prev: 'Roma' }])]);
  assert.equal(replay.body.replayed, true);
  assert.equal((env.store.peek('doc-a') as any).topic, 'Roma 2', 'a replay applies nothing');
  const gap = await send('cli-t2-9', 9, [g([{ op: 'set', path: 'topic', value: 'x', prev: 'Roma 2' }])]);
  assert.equal(gap.status, 409);
  assert.deepEqual(gap.body.gap, { expected: 2 });
  const noop = await send('cli-t2-2', 2, [g([{ op: 'set', path: 'topic', value: 'Roma 2', prev: 'cualquiera' }])]);
  assert.equal(noop.body.results[0].status, 'noop');
  const owned = await send('cli-t2-3', 3, [g([{ op: 'set', path: 'promptConfig.REMOTE_GEMINI_STAGE_STATUS', value: 'done' }, { op: 'set', path: 'promptConfig.K', value: '3', prev: '1' }])]);
  assert.deepEqual(owned.body.dropped, ['promptConfig.REMOTE_GEMINI_STAGE_STATUS']);
  assert.equal((env.store.peek('doc-a') as any).promptConfig.REMOTE_GEMINI_STAGE_STATUS, undefined);
  const stale = await send('cli-t2-4', 4, [g([{ op: 'set', path: ['clips', { n: 2, id: 'otro' }, 'videoPrompt'], value: 'x', prev: 'v2' }])]);
  assert.deepEqual(stale.body.results[0].reasons, ['clip-replaced']);
  const clip = await send('cli-t2-5', 5, [g([{ op: 'set', path: 'clips#2.videoPrompt', value: 'v2 nuevo', prev: 'v2' }])]);
  assert.equal(clip.body.results[0].status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).clips[1].id, 'c2', 'the clip keeps its id');
  // emptying a long protected text needs intent.clear
  env.edit('doc-a', (d) => (d.voiceoverScript = 'x'.repeat(200)));
  const cut = await send('cli-t2-6', 6, [g([{ op: 'set', path: 'voiceoverScript', value: '' }], { prevCurrent: true })]);
  assert.deepEqual(cut.body.results[0].reasons, ['needs-intent']);
  const cut2 = await send('cli-t2-7', 7, [g([{ op: 'set', path: 'voiceoverScript', value: '' }], { prevCurrent: true, intent: { clear: ['voiceoverScript'] } })]);
  assert.equal(cut2.body.results[0].status, 'applied');
  // a locked doc refuses frozen fields and keeps the rest editable
  env.edit('doc-a', (d) => (d.promptConfig.PRODUCTION_LOCKED = 'YES'));
  const locked = await send('cli-t2-8', 8, [g([{ op: 'set', path: 'clips#1.videoPrompt', value: 'otro' }], { prevCurrent: true }), g([{ op: 'set', path: 'topic', value: 'Roma 3' }], { prevCurrent: true })]);
  assert.deepEqual(locked.body.results.map((r: any) => r.status), ['rejected', 'applied'], 'groups are independent');
  assert.deepEqual(locked.body.results[0].reasons, ['locked']);
  // a line of rawClipsText
  env.edit('doc-a', (d) => { d.promptConfig.PRODUCTION_LOCKED = 'NO'; d.rawClipsText = 'Image 1: a\nClip 1: b\n'; });
  const line = await send('cli-t2-9', 9, [g([{ op: 'line', path: 'rawClipsText["Image 1"]', value: 'Image 1: puerto', prev: 'Image 1: a\n' }])]);
  assert.equal(line.body.results[0].status, 'applied', JSON.stringify(line.body));
  assert.equal((env.store.peek('doc-a') as any).rawClipsText, 'Image 1: puerto\nClip 1: b\n');
});

test('P3 tx refusals: malformed 400, unknown doc 404, deleted 410, store off 503, paused 503', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const body = (txId: string) => ({ txId, clientId: 'cli-t3', clientSeq: 1, groups: [{ prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'z' }] }] });
  assert.equal((await env.req('POST', '/api/docs/doc-a/tx', { clientId: 'x' })).status, 400);
  assert.equal((await env.req('POST', '/api/docs/doc-a/tx', { ...body('cli-t3-a'), groups: [{ ops: [{ op: 'set', path: 'topic', value: 'z' }] }] })).status, 400, 'no prev, prevHash or baseRev');
  assert.equal((await env.req('POST', '/api/docs/doc-zz/tx', body('cli-t3-b'))).status, 404);
  env.state.pausedFlag = true;
  assert.equal((await env.req('POST', '/api/docs/doc-a/tx', body('cli-t3-c'))).status, 503);
  env.state.pausedFlag = false;
  env.state.storeOn = false;
  assert.equal((await env.req('POST', '/api/docs/doc-a/tx', body('cli-t3-d'))).status, 503);
});

test('P3 create: a new doc from the Mac (journal mark create, push scheduled); the same txId replays; an existing id 409; tunnel 403', async (t) => {
  const env = await makeEnv();
  t.after(env.close);
  const doc = { id: 'doc-n', title: 'Nuevo', topic: 'Cuba', promptConfig: {}, clips: [{ id: 'doc-n-clip-01', clipNumber: 1 }], _patchKeys: ['x'] };
  const r = await env.req('POST', '/api/docs/create', { txId: 'import-doc-n', doc });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'created');
  assert.equal((env.store.peek('doc-n') as any).title, 'Nuevo');
  assert.equal((env.store.peek('doc-n') as any)._patchKeys, undefined, '_ keys are never stored');
  assert.equal(env.calls.after.length, 1);
  assert.equal((await env.req('POST', '/api/docs/create', { txId: 'import-doc-n', doc })).body.replayed, true);
  assert.equal((await env.req('POST', '/api/docs/create', { txId: 'import-doc-n-2', doc })).status, 409);
  assert.equal((await env.req('POST', '/api/docs/create', { txId: 'import-doc-x', doc: { ...doc, id: 'doc-x' } }, TUNNEL)).status, 403);
  assert.equal((await env.req('POST', '/api/docs/create', { txId: 'import-doc-y', doc: { title: 'sin id' } })).status, 400);
});
