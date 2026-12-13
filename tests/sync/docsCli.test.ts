/**
 * scripts/docs.ts (npm run docs) against a mini Express app with registerDocRoutes on an ephemeral port
 * (HUELLAS_URL), a real temp store behind a LiveDocs-shaped stub (P1.3 design §17, §19 Set 3, §23.5): every command,
 * backup and undelete included (J25), each exit code; export-live's refusals and a real export with --mirror (J8);
 * backup with the server down copies data/live only once the store has been on, plus a newer tracked file (J5).
 * Nothing here talks to :4200 or touches the real store: every run has HUELLAS_URL, HUELLAS_STORE_DIR and --port set.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { DocStore, type CommitCtx } from '../../server/docStore/store.ts';
import { gitBlobSha } from '../../server/docStore/projection.ts';
import { setNoSyncRoot } from '../../server/docStore/fsx.ts';
import { DocTombstones } from '../../server/docTombstones.ts';
import { DocBackups, namedBackupLabel } from '../../server/docBackups.ts';
import { originMiddleware } from '../../server/docStore/origin.ts';
import { registerDocRoutes, type DocRoutesLive } from '../../server/docRoutes.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const TSX_CLI = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const DOCS_CLI = path.join(repoRoot, 'scripts', 'docs.ts');
const BACKUP_SCRIPT = path.join(repoRoot, 'scripts', 'docs-backup.mjs');
const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const ctxTab: CommitCtx = { origin: { kind: 'tab', actor: 'tab' } };

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docs-cli-')));
setNoSyncRoot(scratch);
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let dirSeq = 0;
const freshDir = (name: string) => {
  const d = path.join(scratch, `${name}-${++dirSeq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

function seedDocs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', promptConfig: { TEMA_VIDEO: 'tema' }, clips: [{ id: 'c1', clipNumber: 1, videoPrompt: 'v1' }] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', promptConfig: {}, clips: [] },
    { id: 'doc-c', title: 'C', topic: 'Lima', updatedAt: '2026-12-08T10:00:00.000Z', promptConfig: {}, clips: [] },
  ];
}

/** A booted temp store under `root` (doc-store/, data/live/, foreign/, deleted/), seeded from data/documentaries.json. */
function bootStore(root: string, clock: { t: number }) {
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const trackedPath = path.join(root, 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(trackedPath), { recursive: true });
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs(), null, 2));
  const tombstones = new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(root, 'deleted'), { now: () => clock.t, log: () => {} });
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
  store.boot({ readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: T0 - 5000 } as any);
  const edit = (id: string, change: (d: any) => void) => {
    clock.t += 1000;
    const list = store.readClones();
    change(list.find((d) => d.id === id));
    store.commitLegacyList(list, ctxTab);
    return store.getDoc(id)!.rev;
  };
  return { storeDir, projectionPath, trackedPath, tombstones, store, edit };
}

async function listen(server: http.Server | net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as net.AddressInfo).port;
}

async function closedPort(): Promise<number> {
  const srv = net.createServer();
  const port = await listen(srv);
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function makeServer() {
  const root = freshDir('server');
  const clock = { t: T0 };
  const s = bootStore(root, clock);
  const state = {
    storeOn: true,
    outcome: 'on',
    local: true,
    pausedFlag: false,
    legacyUndelete: { httpStatus: 200, body: { ok: true, restored: true, title: 'Viejo' } as Record<string, unknown> },
    storeOverrides: {} as Record<string, any>,
  };
  const calls = { after: [] as any[], legacyBackup: [] as string[] };
  const facade = new Proxy(s.store as any, {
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
      s.store.setWritesPaused(state.pausedFlag);
    },
    // As LiveDocs.undeleteDoc: reads the flag, answers paused, schedules the push after an applied undelete.
    undeleteDoc(id: string, ctx?: CommitCtx) {
      this.applyWritesFlag();
      if (s.store.writesPaused) return { httpStatus: 503, body: { ok: false, error: 'escrituras en pausa' } };
      const r = s.store.undeleteDoc(id, ctx!);
      if (r.status === 'applied') {
        this.afterDirectCommit({ status: 'applied' }, ctx!);
        return { httpStatus: 200, body: { ok: true, restored: true, title: String(s.store.peek(id)?.title || ''), rev: r.rev, ...s.tombstones.forAnswers() } };
      }
      return { httpStatus: 404, body: { ok: false, error: 'Ese documental no está borrado.' } };
    },
    afterDirectCommit(result: any, ctx: CommitCtx) {
      calls.after.push({ result, ctx });
    },
    docsHealth: () => 'ok',
    notSaved: () => ({ entries: () => [] }),
    alerts: () => [],
    status: () => ({ github: {} }),
  };
  const backups = new DocBackups(root, { log: () => {} });
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(originMiddleware);
  registerDocRoutes(app, {
    live,
    isLocal: () => state.local,
    storeRoot: root,
    docBackups: {
      createAsync: (label: string, text: string, extras?: { tombstonesText?: string }) =>
        typeof (backups as any).createAsync === 'function'
          ? (backups as any).createAsync(label, text, extras)
          : Promise.resolve(backups.create(label, text, extras)),
    },
    namedBackupLabel,
    tombstonesText: () => s.tombstones.toPublicJson(),
    legacyBackup: (label: string) => {
      calls.legacyBackup.push(label);
      return { file: path.join(root, 'doc-backups', `legacy-${label}.json.gz`), docs: 3, health: 'ok' };
    },
    legacyUndelete: () => state.legacyUndelete,
    log: () => {},
  });
  const server = http.createServer(app);
  const port = await listen(server);
  return { root, clock, ...s, state, calls, port, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** The environment of every CLI run: no inherited HUELLAS_* or PORT, a scratch store root, never :4200. */
function cliEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^HUELLAS_|^PORT$|^INIT_CWD$/.test(k)) env[k] = v;
  return { ...env, HUELLAS_STORE_DIR: path.join(scratch, 'no-store-root'), ...extra };
}

function run(
  cmd: 'docs' | 'docs-backup',
  args: string[],
  opts: { url?: string; cwd?: string; env?: Record<string, string> } = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const argv = cmd === 'docs' ? [TSX_CLI, DOCS_CLI, ...args] : [BACKUP_SCRIPT, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd: opts.cwd || scratch,
      env: cliEnv({ ...(opts.url ? { HUELLAS_URL: opts.url } : {}), ...(opts.env || {}) }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const docs = (args: string[], opts: { url?: string; cwd?: string; env?: Record<string, string> } = {}) => run('docs', args, opts);

function gitRepo(): string {
  const dir = freshDir('repo');
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

// ---------------------------------------------------------------------------------------------------------------

test('list, get, history: output, --json and exit codes 0 / 1 / 3 / 4 / 5', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  srv.edit('doc-a', (d) => (d.topic = 'Roma 2'));
  srv.edit('doc-a', (d) => (d.topic = 'Roma 3'));
  const url = srv.url;

  const list = await docs(['list'], { url });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /^seq \d+ · 3 documentales/);
  assert.match(list.stdout, /doc-a {2}rev \d+ .*«A»/);

  const get = await docs(['get', 'doc-a', 'promptConfig.TEMA_VIDEO', '--json'], { url });
  assert.equal(get.code, 0, get.stderr);
  const got = JSON.parse(get.stdout);
  assert.equal(got.value, 'tema');
  assert.equal(got.rev, srv.store.getDoc('doc-a')!.rev);
  assert.equal(got.path, 'promptConfig.TEMA_VIDEO');
  assert.equal(got.docHash, srv.store.getDoc('doc-a')!.docHash);
  const whole = await docs(['get', 'doc-a'], { url });
  assert.equal(JSON.parse(whole.stdout).value.topic, 'Roma 3');

  assert.equal((await docs(['get', 'nope'], { url })).code, 3);
  const badPath = await docs(['get', 'doc-a', 'clips#x'], { url });
  assert.equal(badPath.code, 3);
  assert.match(badPath.stderr, /Ruta no válida «clips#x»/);
  srv.tombstones.add({ id: 'doc-c', title: 'C' }, srv.store.peek('doc-c'));
  const deleted = await docs(['get', 'doc-c'], { url });
  assert.equal(deleted.code, 4);
  assert.match(deleted.stderr, /borrado/);

  const hist = await docs(['history', 'doc-a', 'topic', '--limit', '1'], { url });
  assert.equal(hist.code, 0, hist.stderr);
  assert.match(hist.stdout, /rev \d+ · .* · tab · 1 cambio\(s\)/);
  assert.match(hist.stdout, /topic: "Roma 2" → "Roma 3"/);
  assert.match(hist.stdout, /hay más líneas/);
  assert.equal((await docs(['history', 'doc-a', '--limit', 'abc'], { url })).code, 3);

  assert.equal((await docs(['frobnicate'], { url })).code, 3);
  const wrongFlag = await docs(['list', '--rev', '3'], { url });
  assert.equal(wrongFlag.code, 3);
  assert.match(wrongFlag.stderr, /list no acepta --rev/);

  srv.state.storeOn = false;
  const off = await docs(['list'], { url });
  assert.equal(off.code, 1);
  assert.match(off.stderr, /El almacén no está encendido/);
  srv.state.storeOn = true;

  const down = await docs(['list'], { url: `http://127.0.0.1:${await closedPort()}` });
  assert.equal(down.code, 5);
  assert.match(down.stderr, /el servidor no responde/);

  const html = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html>app</html>');
  });
  const htmlPort = await listen(html);
  try {
    const bad = await docs(['list'], { url: `http://127.0.0.1:${htmlPort}` });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /no es JSON/);
  } finally {
    await new Promise<void>((r) => html.close(() => r()));
  }
});

test('restore and undelete: dry run, applied (push scheduled), no-op, conflict 2, horizon 3, paused 1, off the Mac 1, missing --rev 3', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const url = srv.url;
  const r0 = srv.store.getDoc('doc-a')!.rev;
  srv.edit('doc-a', (d) => (d.topic = 'Roma 2'));
  srv.edit('doc-a', (d) => (d.clips[0].videoPrompt = 'v1-b'));

  const dry = await docs(['restore', 'doc-a', '--rev', String(r0), '--dry-run'], { url });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Prueba \(no se guardó nada\): 2 cambio\(s\)/);
  assert.match(dry.stdout, /topic: "Roma 2" → "Roma"/);
  assert.equal(srv.calls.after.length, 0);

  // --paths takes every argument up to the next option.
  const one = await docs(['restore', 'doc-a', '--paths', 'clips#1.videoPrompt', 'promptConfig.TEMA_VIDEO', '--rev', String(r0)], { url });
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /Restaurado: rev nueva \d+ · 1 cambio\(s\)/);
  assert.equal((srv.store.peek('doc-a') as any).clips[0].videoPrompt, 'v1');
  assert.equal(srv.store.peek('doc-a')!.topic, 'Roma 2');
  assert.equal(srv.calls.after.length, 1);
  const noop = await docs(['restore', 'doc-a', '--rev', String(r0), '--paths', 'clips#1.videoPrompt'], { url });
  assert.equal(noop.code, 0);
  assert.match(noop.stdout, /Nada que restaurar/);
  assert.equal(srv.calls.after.length, 1);

  assert.equal((await docs(['restore', 'doc-a', '--rev', '1'], { url })).code, 3, 'beyond the journal horizon');
  assert.equal((await docs(['restore', 'doc-a'], { url })).code, 3, 'no --rev');
  srv.state.storeOverrides.restore = () => ({
    ops: [{ k: 'set', p: ['topic'], pv: 'Roma 2', nv: 'Roma' }],
    inexactPaths: [],
    result: { status: 'rejected', conflicts: [{ path: ['topic'], current: 'otra' }] },
  });
  const conflict = await docs(['restore', 'doc-a', '--rev', String(r0)], { url });
  assert.equal(conflict.code, 2);
  assert.match(conflict.stdout, /conflicto en topic: ahora "otra"/);
  delete srv.state.storeOverrides.restore;
  srv.state.pausedFlag = true;
  const paused = await docs(['restore', 'doc-a', '--rev', String(r0)], { url });
  assert.equal(paused.code, 1);
  assert.match(paused.stderr, /escrituras en pausa/);
  srv.state.pausedFlag = false;
  srv.state.local = false;
  assert.equal((await docs(['restore', 'doc-a', '--rev', String(r0)], { url })).code, 1, '403');
  srv.state.local = true;

  (srv.store as any).deleteDoc('doc-b', { ...ctxTab, title: 'B', by: 'mac' });
  const undel = await docs(['undelete', 'doc-b'], { url });
  assert.equal(undel.code, 0, undel.stderr);
  assert.match(undel.stdout, /Recuperado: «B» \(rev \d+\)/);
  assert.equal(srv.store.peek('doc-b')!.topic, 'Paris');
  assert.equal(srv.calls.after.length, 2);
  const notDeleted = await docs(['undelete', 'doc-a'], { url });
  assert.equal(notDeleted.code, 3);
  assert.match(notDeleted.stderr, /no está borrado/);
  srv.state.storeOn = false;
  const legacy = await docs(['undelete', 'doc-z'], { url });
  assert.equal(legacy.code, 0);
  assert.match(legacy.stdout, /Recuperado: «Viejo»/);
});

test('backup: through the route; with the server down the direct copy follows J5 (data/live once the store was on, plus a newer tracked file)', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const viaRoute = await docs(['backup', 'antes', 'P1.3b'], { url: srv.url });
  assert.equal(viaRoute.code, 0, viaRoute.stderr);
  assert.match(viaRoute.stdout, /^3 documentales -> .*antes-P1\.3b\.json\.gz \(fuente: store\)/);

  const down = `http://127.0.0.1:${await closedPort()}`;
  const repo = gitRepo();
  const tracked = path.join(repo, 'data', 'documentaries.json');
  const live = path.join(repo, 'data', 'live', 'documentaries.json');
  fs.mkdirSync(path.dirname(live), { recursive: true });
  const trackedText = JSON.stringify([{ id: 'doc-a', title: 'del repositorio' }], null, 2);
  const liveText = JSON.stringify([{ id: 'doc-a', title: 'vivo' }, { id: 'doc-b', title: 'vivo 2' }], null, 2);
  fs.writeFileSync(tracked, trackedText);
  fs.writeFileSync(live, liveText);
  const setMtime = (f: string, s: number) => fs.utimesSync(f, s, s);
  setMtime(tracked, 1_000_000);
  setMtime(live, 2_000_000);
  const storeRoot = freshDir('store-root');
  const backupsIn = () =>
    fs
      .readdirSync(path.join(storeRoot, 'doc-backups'))
      .filter((n) => n.endsWith('.json.gz'))
      .sort()
      .map((n) => ({ name: n, text: zlib.gunzipSync(fs.readFileSync(path.join(storeRoot, 'doc-backups', n))).toString('utf8') }));

  // (a) the store has never been on: the tracked file is the live file (a data/live there is only a leftover).
  const a = await docs(['backup', 'antes-x'], { url: down, cwd: repo, env: { HUELLAS_STORE_DIR: storeRoot } });
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stderr, /copia directa/);
  let files = backupsIn();
  assert.equal(files.length, 1);
  assert.match(files[0].name, /^\d{8}T\d{9}Z-antes-x\.json\.gz$/);
  assert.equal(files[0].text, trackedText);
  assert.ok(new DocBackups(storeRoot).list().some((b) => b.label === 'antes-x'), 'docBackups.ts lists it');

  // (b) once doc-store/meta.json exists: data/live.
  fs.mkdirSync(path.join(storeRoot, 'doc-store'), { recursive: true });
  fs.writeFileSync(path.join(storeRoot, 'doc-store', 'meta.json'), '{}');
  fs.rmSync(path.join(storeRoot, 'doc-backups'), { recursive: true });
  const b = await docs(['backup', 'antes-y'], { url: down, cwd: repo, env: { HUELLAS_STORE_DIR: storeRoot } });
  assert.equal(b.code, 0, b.stderr);
  files = backupsIn();
  assert.equal(files.length, 1);
  assert.equal(files[0].text, liveText);

  // (c) only meta.json.bak, and the tracked file newer than data/live (a reverted code wrote it): both copies.
  fs.renameSync(path.join(storeRoot, 'doc-store', 'meta.json'), path.join(storeRoot, 'doc-store', 'meta.json.bak'));
  fs.rmSync(path.join(storeRoot, 'doc-backups'), { recursive: true });
  setMtime(tracked, 3_000_000);
  const c = await docs(['backup', 'antes-z', '--json'], { url: down, cwd: repo, env: { HUELLAS_STORE_DIR: storeRoot } });
  assert.equal(c.code, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout).copies.map((x: any) => x.kind), ['live', 'tracked-newer']);
  files = backupsIn();
  assert.equal(files.length, 2);
  assert.equal(files.find((f) => /-antes-z\.json\.gz$/.test(f.name))!.text, liveText);
  assert.equal(files.find((f) => /-antes-z-archivo-repo\.json\.gz$/.test(f.name))!.text, trackedText);

  // npm run docs:backup (the script run directly) keeps working, with the same rule.
  fs.rmSync(path.join(storeRoot, 'doc-backups'), { recursive: true });
  const legacyScript = await run('docs-backup', ['viejo'], {
    cwd: repo,
    env: { HUELLAS_STORE_DIR: storeRoot, PORT: String(new URL(down).port) },
  });
  assert.equal(legacyScript.code, 0, legacyScript.stderr);
  assert.match(legacyScript.stdout, /\[docs:backup\] 2 documentales -> .*-viejo\.json\.gz/);
  assert.equal(backupsIn().length, 2);
});

test('import-foreign: store off → copy only (0); a proposal (0); --apply without --paths → 3; applied (0); main blob without --force → 3', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const url = srv.url;
  const work = freshDir('work');
  const list = srv.store.readClones().map((d: any) => ({ ...d }));
  list.find((d: any) => d.id === 'doc-a').topic = 'DEL ARCHIVO';
  const text = JSON.stringify(list, null, 2);
  fs.writeFileSync(path.join(work, 'copia.json'), text);

  srv.state.storeOn = false;
  srv.state.outcome = 'legacy';
  const off = await docs(['import-foreign', 'copia.json'], { url, cwd: work });
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /copia guardada; el almacén no está encendido \(modo: legacy\)/);
  const copies = fs.readdirSync(path.join(srv.root, 'foreign'));
  assert.equal(copies.length, 1);
  assert.equal(zlib.gunzipSync(fs.readFileSync(path.join(srv.root, 'foreign', copies[0]))).toString('utf8'), text);

  srv.state.storeOn = true;
  srv.state.outcome = 'on';
  // A relative file resolves against INIT_CWD (where npm run was typed), else the working directory.
  const proposal = await docs(['import-foreign', 'copia.json'], { url, cwd: scratch, env: { INIT_CWD: work } });
  assert.equal(proposal.code, 0, proposal.stderr);
  assert.match(proposal.stdout, /Copia guardada: .*import-foreign-/);
  assert.match(proposal.stdout, /\[file-change\] doc-a topic: "DEL ARCHIVO"/);
  assert.match(proposal.stdout, /Para aplicar: --apply --paths/);
  assert.equal(srv.store.peek('doc-a')!.topic, 'Roma');

  const noPaths = await docs(['import-foreign', path.join(work, 'copia.json'), '--apply'], { url });
  assert.equal(noPaths.code, 3);
  assert.match(noPaths.stderr, /--apply necesita --paths/);
  const applied = await docs(['import-foreign', path.join(work, 'copia.json'), '--apply', '--paths', 'topic'], { url });
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /doc-a: aplicado \(rev \d+\)/);
  assert.equal(srv.store.peek('doc-a')!.topic, 'DEL ARCHIVO');
  assert.equal(srv.calls.after.length, 1);

  const fromMain = list.map((d: any) => (d.id === 'doc-b' ? { ...d, topic: 'de GitHub' } : d));
  const mainFile = path.join(work, 'main.json');
  fs.writeFileSync(mainFile, JSON.stringify(fromMain, null, 2));
  srv.store.addKnownBlob(gitBlobSha(fs.readFileSync(mainFile)));
  const refused = await docs(['import-foreign', mainFile, '--paths', 'topic', '--apply'], { url });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /versión de GitHub; usa --force/);
  assert.equal(srv.store.peek('doc-b')!.topic, 'Paris');
});

test('export-live: --target required (3); the port answering (1); a real export with --mirror (0); after it lastWriter is legacy (2); relative paths', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const root = freshDir('export-store');
  const clock = { t: T0 };
  const s = bootStore(root, clock);
  s.edit('doc-a', (d) => (d.topic = 'Roma exportada'));
  s.store.flushSync();
  const free = String(await closedPort());
  const out = freshDir('export-out');
  const target = path.join(out, 'data', 'documentaries.json');
  const mirror = path.join(out, 'docs', 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.writeFileSync(mirror, '["viejo espejo"]');
  const common = ['--store-dir', root, '--live', s.projectionPath];

  assert.equal((await docs(['export-live', '--store-dir', root, '--port', free])).code, 3);
  const up = await docs(['export-live', '--target', target, '--port', String(srv.port), ...common]);
  assert.equal(up.code, 1);
  assert.match(up.stderr, /el servidor está encendido: apágalo antes de exportar/);
  assert.equal(fs.existsSync(target), false);
  assert.equal((await docs(['export-live', '--target', target, '--mirror', target, '--port', free, ...common])).code, 3);

  const ok = await docs(['export-live', '--target', target, '--mirror', mirror, '--port', free, '--json', ...common]);
  assert.equal(ok.code, 0, ok.stderr);
  const answer = JSON.parse(ok.stdout);
  assert.equal(answer.target, target);
  assert.equal(answer.mirror, mirror);
  assert.equal(answer.docs, 3);
  assert.ok(answer.mirrorKeptCopy && fs.existsSync(answer.mirrorKeptCopy), 'the old mirror is kept in foreign/');
  assert.equal(zlib.gunzipSync(fs.readFileSync(answer.mirrorKeptCopy)).toString('utf8'), '["viejo espejo"]');
  const bytes = fs.readFileSync(target);
  assert.ok(bytes.equals(fs.readFileSync(mirror)), 'the mirror gets the same bytes');
  const exported = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(exported.map((d: any) => d.id).sort(), ['doc-a', 'doc-b', 'doc-c']);
  assert.equal(exported.find((d: any) => d.id === 'doc-a').topic, 'Roma exportada');
  assert.equal(answer.hash, crypto.createHash('sha256').update(bytes).digest('hex'));

  // exportLive records the export as the legacy writer's base: a second run is refused like after an off period.
  const again = await docs(['export-live', '--target', target, '--port', free, ...common]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /usa data\/live: el modo antiguo guardó cambios/);
  assert.equal((await docs(['export-live', '--target', target, '--port', free, '--store-dir', freshDir('empty')])).code, 1, 'no meta.json');

  // Relative paths resolve against the main checkout (git), whatever the working directory inside it.
  const repo = gitRepo();
  const root2 = freshDir('export-store-2');
  bootStore(root2, { t: T0 }).store.flushSync();
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  const rel = await docs(
    ['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free, '--store-dir', root2],
    { cwd: path.join(repo, 'sub') }
  );
  assert.equal(rel.code, 0, rel.stderr);
  assert.match(rel.stdout, /Exportado: .*data\/documentaries\.json/);
  const relTarget = fs.readFileSync(path.join(repo, 'data', 'documentaries.json'));
  assert.ok(relTarget.equals(fs.readFileSync(path.join(repo, 'docs', 'data', 'documentaries.json'))));
  assert.equal(JSON.parse(relTarget.toString('utf8')).length, 3);
});

test('test mode (E2E, rehearsal): refuses without the copy\'s URL or store root; backup and export-live use the copy\'s data files', async () => {
  // Same layout as a test-mode server: the copy's data files and its store root in one temp folder.
  const root = freshDir('test-mode');
  const s = bootStore(root, { t: T0 });
  s.edit('doc-b', (d) => (d.topic = 'Paris copia'));
  s.store.flushSync();
  const free = String(await closedPort());
  const copyEnv = { HUELLAS_TEST_MODE: '1', HUELLAS_TEST_DATA_DIR: root, HUELLAS_STORE_DIR: root };

  // `get` without an id never reaches the network: the test-mode check answers first.
  const noUrl = await docs(['get'], { env: copyEnv });
  assert.equal(noUrl.code, 3);
  assert.match(noUrl.stderr, /modo de prueba: HUELLAS_URL debe apuntar a la copia/);
  const noStore = await docs(['get'], { url: `http://127.0.0.1:${free}`, env: { ...copyEnv, HUELLAS_STORE_DIR: '' } });
  assert.equal(noStore.code, 3);
  assert.match(noStore.stderr, /falta HUELLAS_STORE_DIR/);

  // The server is down: the direct copy takes the copy's data/live (its store has meta.json), not the main checkout.
  const backup = await docs(['backup', 'ensayo', '--json'], { url: `http://127.0.0.1:${free}`, env: copyEnv });
  assert.equal(backup.code, 0, backup.stderr);
  const b = JSON.parse(backup.stdout);
  assert.equal(b.checkout, root);
  assert.deepEqual(b.copies.map((c: any) => [c.kind, c.source]), [['live', s.projectionPath]]);
  assert.equal(path.dirname(b.copies[0].file), path.join(root, 'doc-backups'));

  // The fs hard guard of test mode: a target inside the main checkout of the working directory's worktree is refused
  // (here a fake worktree whose main checkout is a temp folder), and nothing is written.
  const fakeMain = freshDir('fake-main');
  const fakeWorktree = freshDir('fake-worktree');
  fs.writeFileSync(path.join(fakeWorktree, '.git'), `gitdir: ${path.join(fakeMain, '.git', 'worktrees', 'x')}\n`);
  const blocked = await docs(['export-live', '--target', path.join(fakeMain, 'data', 'documentaries.json'), '--port', free], {
    url: `http://127.0.0.1:${free}`,
    cwd: fakeWorktree,
    env: copyEnv,
  });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /no se pudo exportar: .*escritura bloqueada/);
  assert.equal(fs.existsSync(path.join(fakeMain, 'data')), false);

  // Relative export targets resolve against the copy's data root.
  const exp = await docs(['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free], {
    url: `http://127.0.0.1:${free}`,
    env: copyEnv,
  });
  assert.equal(exp.code, 0, exp.stderr);
  const exported = fs.readFileSync(path.join(root, 'data', 'documentaries.json'));
  assert.ok(exported.equals(fs.readFileSync(path.join(root, 'docs', 'data', 'documentaries.json'))));
  assert.equal(JSON.parse(exported.toString('utf8')).find((d: any) => d.id === 'doc-b').topic, 'Paris copia');
});
