/**
 * scripts/docs.ts (npm run docs) against a mini Express app with registerDocRoutes on an ephemeral port
 * (HUELLAS_URL), a real temp store behind a LiveDocs-shaped stub (P1.3 design §17, §19 Set 3, §23.5): every command,
 * backup and undelete included (J25), each exit code; export-live's refusals and a real export with --mirror (J8),
 * whose mirror is the public docs/data copy (F28, export-1) and whose two blobs the store keeps as its own, so an `on`
 * boot without the retire step stays on (G03), and which first sweeps the stale temps next to both files (export-3);
 * backup with the server down copies data/live only once the store has been on, plus a newer tracked file (J5).
 * Nothing here talks to :4200 or touches the real store: every run has HUELLAS_URL and HUELLAS_STORE_DIR set,
 * export-live runs on test copies (HUELLAS_TEST_MODE=1 from a fake worktree, with --port), and the runs outside test
 * mode that name a copy are refused before any store is read.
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
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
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
import { TEST_TMP_MARKER } from '../../server/testMode.ts';
import { buildPublicDocsJson } from '../../server/publicDocs.ts';
import { blobOf, fixture as liveDocsFixture } from './liveDocsKit.ts';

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
    // 300 s: the suite runs at background priority (taskpolicy -b), where a loaded Mac can starve a CLI start for long
    const timer = setTimeout(() => child.kill('SIGKILL'), 300_000);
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

/** One TMPDIR made for the test-mode runs of this file (with the marker), so tsx keeps one cache for all of them. */
const markedTmp = path.join(scratch, 'tmp-marcado');
fs.mkdirSync(markedTmp, { recursive: true });
fs.writeFileSync(path.join(markedTmp, TEST_TMP_MARKER), '');

/**
 * A test copy as the E2E and the rehearsal lay it out (server/testMode.ts gate): the copy's store root and data files
 * in one folder under the marked TMPDIR, and a fake worktree (its .git file names a fake main checkout, whose .git is
 * a folder) as the working directory.
 */
function testCopy(name: string) {
  const base = path.join(markedTmp, `${name}-${++dirSeq}`);
  const root = path.join(base, 'copia');
  const main = path.join(base, 'principal');
  const worktree = path.join(main, '.claude', 'worktrees', name);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(main, '.git', 'worktrees', name), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', name)}\n`);
  const env = { HUELLAS_TEST_MODE: '1', TMPDIR: markedTmp, HUELLAS_TEST_DATA_DIR: root, HUELLAS_STORE_DIR: root };
  return { base, root, main, worktree, env };
}

const sha256Of = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');
const exists = (p: string) => fs.existsSync(p);

/**
 * The public docs/data copy of a data/documentaries.json text, as export-live --mirror and the GitHub push build it
 * (F28, with the audio-URL sanitizer: export-1); on guard-chain output, what the legacy writer puts in docs/data.
 */
const publicCopyOf = (text: string) => buildPublicDocsJson(JSON.parse(text), { fullLength: text.length });

/** Gate 5 (scripts/verify-no-regressions.mjs) J1, J4 and J5's header parity on a data/ list and its docs/data copy. */
function gate5Errors(data: any[], pub: any[]): string[] {
  const errors: string[] = [];
  if (data.length !== pub.length) errors.push(`J1: ${data.length} vs ${pub.length} docs`);
  for (let i = 0; i < Math.min(data.length, pub.length); i++) {
    const count = (d: any) => (Array.isArray(d?.clips) ? d.clips.length : 0);
    if (data[i]?.id !== pub[i]?.id) errors.push(`J1: id ${data[i]?.id} vs ${pub[i]?.id}`);
    if (count(data[i]) !== count(pub[i])) errors.push(`J1: clips of ${data[i]?.id}`);
    if ((data[i]?.operationalHeader || '') !== (pub[i]?.operationalHeader || '')) errors.push(`J5: operationalHeader of ${data[i]?.id}`);
  }
  const heavy = (u: unknown) => typeof u === 'string' && u.startsWith('data:') && u.length > 60000;
  for (const doc of pub) {
    for (const ref of doc?.references || []) if (heavy(ref?.imageUrl)) errors.push(`J4: ${doc.id} ref ${ref.tag}`);
    for (const c of doc?.clips || []) {
      if (heavy(c?.imagePreviewUrl)) errors.push(`J4: ${doc.id} clip ${c.clipNumber} imagePreviewUrl`);
      if (Array.isArray(c?.videoFrames) && c.videoFrames.length > 0) errors.push(`J4: ${doc.id} clip ${c.clipNumber} videoFrames`);
    }
  }
  return errors;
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
  // (the prompt and its time)
  assert.match(one.stdout, /Restaurado: rev nueva \d+ · 2 cambio\(s\)/);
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
  // F27: outside test mode the main checkout's server never uses another store root (J34); the copy says where it went.
  assert.match(a.stderr, /aviso: HUELLAS_STORE_DIR=.* fuera del modo de prueba: la copia va a esa carpeta, no al almacén de siempre/);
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
  assert.match(legacyScript.stderr, /\[docs:backup\] Aviso: HUELLAS_STORE_DIR=.* fuera del modo de prueba/);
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

test('import-foreign --apply that changes one doc and not the other: exit 2, and the CLI says which doc changed (F30)', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const work = freshDir('parcial');
  const fromFile = srv.store.readClones().map((d: any) => ({ ...d }));
  fromFile.find((d: any) => d.id === 'doc-a').topic = 'DEL ARCHIVO';
  fromFile.find((d: any) => d.id === 'doc-b').clips = [{ id: 'x5', clipNumber: 5, videoPrompt: 'del archivo' }];
  const file = path.join(work, 'parcial.json');
  fs.writeFileSync(file, JSON.stringify(fromFile, null, 2));
  const at = (srv.clock.t + 500) / 1000;
  fs.utimesSync(file, at, at);
  // After the file was written the Mac gave doc-b its own clip 5: the file's clip cannot replace it, doc-a applies.
  srv.clock.t += 60_000;
  srv.edit('doc-b', (d) => (d.clips = [{ id: 'x5', clipNumber: 5, videoPrompt: 'en la Mac' }]));
  const r = await docs(['import-foreign', file, '--apply', '--force', '--paths', 'topic', 'clips'], { url: srv.url });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stdout, /Copia guardada: /);
  assert.match(r.stdout, /^doc-a: aplicado \(rev \d+\)$/m);
  assert.match(r.stdout, /^doc-b: no se aplicó/m);
  assert.match(r.stdout, /omitida clips#5: element-replace-unsupported/);
  assert.match(r.stderr, /doc-b/);
  assert.match(r.stderr, /aplicó .*doc-a/);
  assert.equal(srv.store.peek('doc-a')!.topic, 'DEL ARCHIVO');
  assert.equal((srv.store.peek('doc-b') as any).clips[0].videoPrompt, 'en la Mac');
  assert.equal(srv.calls.after.length, 1, "doc-a's push is scheduled");
});

test('get --json prints the shape the usage text documents (F31)', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const help = await docs(['--help']);
  assert.equal(help.code, 0);
  const documented = /salvo get, que imprime \{([^}]+)\}/.exec(help.stdout);
  assert.ok(documented, `the usage text documents get --json:\n${help.stdout}`);
  const keys = documented[1].split(',').map((k) => k.trim());
  const seen = new Set<string>();
  for (const args of [['get', 'doc-a'], ['get', 'doc-a', 'topic'], ['get', 'doc-a', 'promptConfig.NO_EXISTE']]) {
    const r = await docs([...args, '--json'], { url: srv.url });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    for (const k of Object.keys(out)) {
      assert.ok(keys.includes(k), `${args.join(' ')} --json prints «${k}», which the usage text does not list`);
      seen.add(k);
    }
  }
  assert.deepEqual([...seen].sort(), [...keys].sort());
});

test('export-live on a test copy: --target required (3); the port answering (1); a real export with --mirror (0): the mirror is the public copy (F28), both blobs the store\'s own (G03); a retry after a failed mirror (0); relative paths', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const c = testCopy('export');
  const clock = { t: T0 };
  const s = bootStore(c.root, clock);
  s.edit('doc-a', (d) => {
    d.topic = 'Roma exportada';
    // F28: what the public copy never carries (Gate 5 J4): non-empty videoFrames and data URIs over 60 KB
    d.clips[0].videoFrames = ['frame-1', 'frame-2', 'frame-3'];
    d.clips[0].imagePreviewUrl = `data:image/png;base64,${'A'.repeat(70_000)}`;
    d.references = [{ id: 'ref-1', tag: '@Ref1', imageUrl: `data:image/png;base64,${'B'.repeat(65_000)}` }];
    // export-1: values only the guard chain cleans, committed without it (as restore or import-foreign --apply do)
    d.masterAudioUrl = 'http://127.0.0.1:4200/tts-files/a.mp3';
    d.productionType = 'REELS_9X16';
  });
  s.store.flushSync();
  const free = String(await closedPort());
  const run = (args: string[]) => docs(args, { url: `http://127.0.0.1:${free}`, cwd: c.worktree, env: c.env });
  const out = path.join(c.base, 'salida');
  const target = path.join(out, 'data', 'documentaries.json');
  const mirror = path.join(out, 'docs', 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.writeFileSync(mirror, '["viejo espejo"]');

  assert.equal((await run(['export-live', '--port', free])).code, 3);
  const up = await run(['export-live', '--target', target, '--port', String(srv.port)]);
  assert.equal(up.code, 1);
  assert.match(up.stderr, /el servidor está encendido: apágalo antes de exportar/);
  assert.equal(exists(target), false);
  assert.equal((await run(['export-live', '--target', target, '--mirror', target, '--port', free])).code, 3);

  const ok = await run(['export-live', '--target', target, '--mirror', mirror, '--port', free, '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  const answer = JSON.parse(ok.stdout);
  assert.equal(answer.target, target);
  assert.equal(answer.mirror, mirror);
  assert.equal(answer.live, s.projectionPath);
  assert.equal(answer.docs, 3);
  assert.ok(answer.mirrorKeptCopy && exists(answer.mirrorKeptCopy), 'the old mirror is kept in foreign/');
  assert.equal(zlib.gunzipSync(fs.readFileSync(answer.mirrorKeptCopy)).toString('utf8'), '["viejo espejo"]');
  const bytes = fs.readFileSync(target);
  const mirrorBytes = fs.readFileSync(mirror);
  const exported = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(exported.map((d: any) => d.id).sort(), ['doc-a', 'doc-b', 'doc-c']);
  const exportedA = exported.find((d: any) => d.id === 'doc-a');
  assert.equal(exportedA.topic, 'Roma exportada');
  assert.deepEqual(exportedA.clips[0].videoFrames, ['frame-1', 'frame-2', 'frame-3'], 'the target holds the store\'s full data');
  assert.equal(answer.hash, sha256Of(bytes));
  // F28: the mirror is the public copy of these bytes (publicCopyOf), never the same bytes.
  assert.equal(mirrorBytes.toString('utf8'), publicCopyOf(bytes.toString('utf8')), 'the mirror is the public copy of the target');
  assert.ok(!mirrorBytes.equals(bytes));
  assert.equal(answer.mirrorHash, sha256Of(mirrorBytes));
  const mirrorA = JSON.parse(mirrorBytes.toString('utf8')).find((d: any) => d.id === 'doc-a');
  assert.equal(mirrorA.topic, 'Roma exportada');
  assert.equal(mirrorA.clips[0].videoFrames, undefined);
  assert.equal(mirrorA.clips[0].imagePreviewUrl, '');
  assert.equal(mirrorA.references[0].imageUrl, '');
  // export-1: the target keeps the store's bytes; the mirror runs the audio-URL sanitizer, as the GitHub push does.
  assert.equal(exportedA.masterAudioUrl, 'http://127.0.0.1:4200/tts-files/a.mp3');
  assert.equal(exportedA.productionType, 'REELS_9X16');
  assert.equal(mirrorA.masterAudioUrl, '', 'a loopback audio URL never reaches docs/data');
  assert.equal(mirrorA.productionType, 'REEL_9X16');
  assert.deepEqual(gate5Errors(exported, JSON.parse(mirrorBytes.toString('utf8'))), [], 'Gate 5 J1/J4/J5 hold on the exported pair');
  assert.equal(gate5Errors(exported, exported).filter((e) => e.startsWith('J4')).length, 3, 'the target\'s own bytes as the mirror fail J4');
  // G03: both written blobs are the store's own (R21 and the tracked-file watchers stay quiet about them).
  const metaFile = path.join(s.storeDir, 'meta.json');
  const known = JSON.parse(fs.readFileSync(metaFile, 'utf8')).knownMainBlobs;
  assert.ok(known.includes(gitBlobSha(bytes)), 'the target\'s blob is known');
  assert.ok(known.includes(gitBlobSha(mirrorBytes)), 'the mirror\'s blob is known');

  // F07: an export wrote no legacy edits, so it can be run again (the runbook's step 6 re-checked, or retried).
  const again = await run(['export-live', '--target', target, '--mirror', mirror, '--port', free, '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.ok(fs.readFileSync(target).equals(bytes));
  assert.ok(fs.readFileSync(mirror).equals(mirrorBytes));
  assert.equal(JSON.parse(again.stdout).mirrorKeptCopy, undefined, 'the same mirror bytes are not kept again');
  // A mirror that cannot be written (its folder is a file): exit 1 before anything is written; the retry with a good
  // mirror is not refused.
  const blocked = path.join(out, 'no-es-carpeta');
  fs.writeFileSync(blocked, 'x');
  const metaBefore = fs.readFileSync(metaFile);
  fs.writeFileSync(target, '["destino viejo"]');
  const badMirror = await run(['export-live', '--target', target, '--mirror', path.join(blocked, 'documentaries.json'), '--port', free]);
  assert.equal(badMirror.code, 1);
  assert.match(badMirror.stderr, /no se pudo escribir el espejo .*\(no se escribió nada\)/);
  assert.equal(fs.readFileSync(target, 'utf8'), '["destino viejo"]', 'the target is not written');
  assert.ok(fs.readFileSync(metaFile).equals(metaBefore), 'meta.json is not written');
  const retry = await run(['export-live', '--target', target, '--mirror', mirror, '--port', free]);
  assert.equal(retry.code, 0, retry.stderr);
  assert.ok(fs.readFileSync(target).equals(bytes));
  assert.equal((await run(['export-live', '--target', target, '--port', free, '--store-dir', path.join(c.base, 'vacio')])).code, 1, 'no meta.json');

  // Relative paths resolve against the copy's data root (HUELLAS_TEST_DATA_DIR), never the main checkout.
  const rel = await run(['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free]);
  assert.equal(rel.code, 0, rel.stderr);
  const relTarget = fs.readFileSync(path.join(c.root, 'data', 'documentaries.json'), 'utf8');
  assert.equal(fs.readFileSync(path.join(c.root, 'docs', 'data', 'documentaries.json'), 'utf8'), publicCopyOf(relTarget));
  assert.equal(JSON.parse(relTarget).find((d: any) => d.id === 'doc-a').topic, 'Roma exportada');
  assert.equal(exists(path.join(c.main, 'data')), false, 'nothing in the main checkout');
});

test('export-3: export-live sweeps the temps killed writes left next to --target and --mirror (a gone writer\'s, older than the CLI); never a live writer\'s or another name; a refused export sweeps nothing', async () => {
  const c = testCopy('temporales');
  bootStore(c.root, { t: T0 }).store.flushSync();
  const free = String(await closedPort());
  const targetDir = path.join(c.base, 'salida', 'data');
  const mirrorDir = path.join(c.base, 'salida', 'docs', 'data');
  const exportArgs = ['export-live', '--target', path.join(targetDir, 'documentaries.json'), '--mirror', path.join(mirrorDir, 'documentaries.json')];
  const run = (port: string) => docs([...exportArgs, '--port', port], { url: `http://127.0.0.1:${free}`, cwd: c.worktree, env: c.env });
  // The CLI asks about the writers for real (kill(pid, 0)): a pid that has just exited, and this test process (alive,
  // never the CLI's own pid). Planted before this process started: older than the CLI, newer than the system's boot.
  const gone = spawnSync('/usr/bin/true').pid;
  assert.ok(gone && gone > 0);
  const before = Math.floor(performance.timeOrigin) - 1000;
  const plant = (file: string, bytes = 64) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, 120));
    fs.utimesSync(file, new Date(before), new Date(before));
    return file;
  };
  const stale = [
    plant(path.join(targetDir, `documentaries.json.tmp.${gone}.${before}.4`), 4096),
    plant(path.join(mirrorDir, `documentaries.json.tmp.${gone}.${before}.5`)),
  ];
  const kept = [
    plant(path.join(targetDir, `documentaries.json.tmp.${process.pid}.${before}.6`)), // a live writer
    plant(path.join(mirrorDir, `documentaries.json.tmp.${process.pid}.${before}.7`)), // a live writer
    plant(path.join(targetDir, `otro.json.tmp.${gone}.${before}.8`)), // not the target's name
    plant(path.join(mirrorDir, `documentaries.json.tmp-${gone}-${before}`)), // not a temp of writeAtomicDurable
  ];

  // Refused (the port answers): nothing is swept.
  const busy = net.createServer();
  const busyPort = await listen(busy);
  const up = await run(String(busyPort));
  await new Promise<void>((resolve) => busy.close(() => resolve()));
  assert.equal(up.code, 1, up.stderr);
  for (const f of [...stale, ...kept]) assert.equal(exists(f), true, `${path.basename(f)} untouched by a refused export`);

  const ok = await run(free);
  assert.equal(ok.code, 0, ok.stderr);
  for (const f of stale) assert.equal(exists(f), false, `${path.basename(f)} swept`);
  for (const f of kept) assert.equal(exists(f), true, `${path.basename(f)} kept`);
  assert.match(ok.stderr, /temporales de escrituras interrumpidas borrados: 2 \(0\.0 MB\)/);
  assert.ok(exists(path.join(targetDir, 'documentaries.json')) && exists(path.join(mirrorDir, 'documentaries.json')), 'the export ran');
});

test('export-live J8 (F07): refused only while data/live holds legacy edits the store never wrote (or is missing)', async () => {
  const c = testCopy('j8');
  const s = bootStore(c.root, { t: T0 });
  s.edit('doc-b', (d) => (d.topic = 'Paris 2'));
  s.store.flushSync();
  const free = String(await closedPort());
  const run = (args: string[]) => docs(args, { url: `http://127.0.0.1:${free}`, cwd: c.worktree, env: c.env });
  const target = path.join(c.base, 'salida', 'documentaries.json');
  const metaOf = () => JSON.parse(fs.readFileSync(path.join(s.storeDir, 'meta.json'), 'utf8'));
  const storeOpts = { storeDir: s.storeDir, projectionPath: s.projectionPath, now: () => T0 + 60_000 } as any;

  // An `off` boot that wrote nothing (or an earlier export): lastWriter is legacy, data/live is still a projection the
  // store wrote. Exporting loses nothing.
  assert.ok(DocStore.adoptLiveAsLegacyBase(storeOpts), 'data/live is in the ring');
  assert.equal(metaOf().lastWriter, 'legacy');
  const known = await run(['export-live', '--target', target, '--port', free]);
  assert.equal(known.code, 0, known.stderr);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).find((d: any) => d.id === 'doc-b').topic, 'Paris 2');

  // The legacy writer then saved an edit in data/live: its sha256 is not in the ring, so the export would lose it.
  const list = JSON.parse(fs.readFileSync(s.projectionPath, 'utf8'));
  list.find((d: any) => d.id === 'doc-a').topic = 'Escrito por el modo antiguo';
  fs.writeFileSync(s.projectionPath, JSON.stringify(list, null, 2));
  if (!metaOf().legacyBase) DocStore.adoptLiveAsLegacyBase(storeOpts);
  DocStore.markLegacyWrite(s.storeDir, T0 + 120_000);
  assert.ok(!metaOf().projectionHashes.some((r: any) => r.hash === sha256Of(fs.readFileSync(s.projectionPath))));
  const before = fs.readFileSync(target);
  const legacy = await run(['export-live', '--target', target, '--port', free]);
  assert.equal(legacy.code, 2);
  assert.match(legacy.stderr, /usa data\/live: el modo antiguo guardó cambios/);
  assert.ok(fs.readFileSync(target).equals(before), 'the target is not touched');

  // lastWriter legacy and no data/live at all (moved away, or a wrong --live): refused too.
  fs.renameSync(s.projectionPath, `${s.projectionPath}.apartado`);
  const missing = await run(['export-live', '--target', target, '--port', free]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /no se encuentra/);
});

test('export-live outside test mode only works on the live installation: a copy\'s --store-dir, --port or HUELLAS_STORE_DIR is refused before anything is read (F12, F27)', async () => {
  // A booted copy store that WOULD export, and a git repo standing in for the main checkout.
  const copy = freshDir('copia-ensayo');
  bootStore(copy, { t: T0 }).store.flushSync();
  const repo = gitRepo();
  const free = String(await closedPort());
  const relTargets = ['--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json'];
  const untouched = () => assert.equal(exists(path.join(repo, 'data')) || exists(path.join(repo, 'docs')), false, 'the main checkout is untouched');

  // F12: the rehearsal's --store-dir and --port typed without test mode (relative targets resolve to the main checkout).
  const viaFlags = await docs(['export-live', ...relTargets, '--store-dir', copy, '--port', free], { cwd: repo });
  assert.equal(viaFlags.code, 3);
  assert.match(viaFlags.stderr, /modo de prueba/);
  untouched();
  // F27: the copy's HUELLAS_STORE_DIR left in the environment without HUELLAS_TEST_MODE=1.
  const viaEnv = await docs(['export-live', ...relTargets, '--port', free], { cwd: repo, env: { HUELLAS_STORE_DIR: copy } });
  assert.equal(viaEnv.code, 3);
  assert.match(viaEnv.stderr, /HUELLAS_STORE_DIR/);
  untouched();
  // ... or HUELLAS_TEST_MODE written with another value: never silently a run on the real data.
  const fuzzy = await docs(['export-live', ...relTargets, '--port', free], { cwd: repo, env: { HUELLAS_TEST_MODE: 'true', HUELLAS_STORE_DIR: copy } });
  assert.equal(fuzzy.code, 3);
  assert.match(fuzzy.stderr, /HUELLAS_TEST_MODE=true/);
  untouched();
});

test('test mode (E2E, rehearsal): the server\'s gate (a worktree, a marked TMPDIR holding the store and data dirs); backup and export-live use the copy\'s data files; the main checkout is never written (F10)', async () => {
  const c = testCopy('ensayo');
  const s = bootStore(c.root, { t: T0 });
  s.edit('doc-b', (d) => (d.topic = 'Paris copia'));
  s.store.flushSync();
  const free = String(await closedPort());
  const url = `http://127.0.0.1:${free}`;
  const inCopy = (args: string[], env: Record<string, string> = c.env) => docs(args, { url, cwd: c.worktree, env });

  // `get` without an id never reaches the network: the test-mode checks answer first.
  const noUrl = await docs(['get'], { cwd: c.worktree, env: c.env });
  assert.equal(noUrl.code, 3);
  assert.match(noUrl.stderr, /modo de prueba: HUELLAS_URL debe apuntar a la copia/);
  const noStore = await inCopy(['get'], { ...c.env, HUELLAS_STORE_DIR: '' });
  assert.equal(noStore.code, 3);
  assert.match(noStore.stderr, /falta HUELLAS_STORE_DIR/);
  const badTmp = await inCopy(['get'], { ...c.env, TMPDIR: freshDir('sin-marca') });
  assert.equal(badTmp.code, 3);
  assert.match(badTmp.stderr, /TMPDIR no tiene el archivo/);
  const storeOutside = await inCopy(['get'], { ...c.env, HUELLAS_STORE_DIR: freshDir('fuera-de-tmpdir') });
  assert.equal(storeOutside.code, 3);
  assert.match(storeOutside.stderr, /HUELLAS_STORE_DIR debe estar dentro de TMPDIR/);

  // F10: from the main checkout itself (npm run puts the working directory there) without HUELLAS_TEST_DATA_DIR, the
  // relative targets would be the main checkout's live files. Refused before anything is read or written; an
  // absolute target into it, or a server-down backup from it, too.
  const repo = gitRepo();
  const noDataDir: Record<string, string> = { ...c.env };
  delete noDataDir.HUELLAS_TEST_DATA_DIR;
  const metaBytes = () => fs.readFileSync(path.join(s.storeDir, 'meta.json'));
  const metaBefore = metaBytes();
  const fromMain = await docs(['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free], {
    url,
    cwd: repo,
    env: noDataDir,
  });
  assert.equal(fromMain.code, 3);
  assert.match(fromMain.stderr, /no es un worktree/);
  const absIntoMain = await docs(['export-live', '--target', path.join(repo, 'data', 'documentaries.json'), '--port', free], { url, cwd: repo, env: c.env });
  assert.equal(absIntoMain.code, 3);
  assert.equal((await docs(['backup', 'ensayo'], { url, cwd: repo, env: noDataDir })).code, 3);
  assert.equal(exists(path.join(repo, 'data')) || exists(path.join(repo, 'docs')), false, 'the main checkout is untouched');
  assert.ok(metaBytes().equals(metaBefore), "the copy's store is untouched");

  // The server is down: the direct copy takes the copy's data/live (its store has meta.json), not the main checkout.
  const backup = await inCopy(['backup', 'ensayo', '--json']);
  assert.equal(backup.code, 0, backup.stderr);
  assert.doesNotMatch(backup.stderr, /fuera del modo de prueba/, 'in test mode HUELLAS_STORE_DIR is the store root');
  const b = JSON.parse(backup.stdout);
  assert.equal(b.checkout, c.root);
  assert.deepEqual(b.copies.map((x: any) => [x.kind, x.source]), [['live', s.projectionPath]]);
  assert.equal(path.dirname(b.copies[0].file), path.join(c.root, 'doc-backups'));

  // From the worktree, a target inside its main checkout is refused (the fs guard's roots) before the store is opened.
  const blocked = await inCopy(['export-live', '--target', path.join(c.main, 'data', 'documentaries.json'), '--port', free]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /escritura bloqueada/);
  assert.equal(exists(path.join(c.main, 'data')), false);
  assert.ok(metaBytes().equals(metaBefore), "the copy's meta.json is not touched by a refused export");

  // Relative export targets resolve against the copy's data root.
  const exp = await inCopy(['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free]);
  assert.equal(exp.code, 0, exp.stderr);
  const exported = fs.readFileSync(path.join(c.root, 'data', 'documentaries.json'), 'utf8');
  assert.equal(fs.readFileSync(path.join(c.root, 'docs', 'data', 'documentaries.json'), 'utf8'), publicCopyOf(exported));
  assert.equal(JSON.parse(exported).find((d: any) => d.id === 'doc-b').topic, 'Paris copia');
});

/** liveDocsKit's fixture made under the marked TMPDIR, so the CLI's test-mode gate accepts its store and checkout. */
function liveFixtureInMarkedTmp(opts: Parameters<typeof liveDocsFixture>[0]) {
  const prev = process.env.TMPDIR;
  process.env.TMPDIR = markedTmp;
  try {
    return liveDocsFixture(opts);
  } finally {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
  }
}

test('G03: export-live --mirror over the tracked files, then an `on` boot WITHOUT the retire step stays on, and the watchers stay quiet; other bytes written by older code are still a code revert', async () => {
  const f = liveFixtureInMarkedTmp({ config: { docStore: 'on' } });
  // The tracked files as committed: HEAD and origin/main hold their blob.
  const committed = blobOf(f.trackedFile);
  for (const ref of ['HEAD', 'origin/main']) {
    for (const repoPath of ['data/documentaries.json', 'docs/data/documentaries.json']) f.gitBlobs[`${ref}:${repoPath}`] = committed;
  }
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  const list = live.readClones();
  list.find((d: any) => d.id === 'doc-a').title = 'Editado en on';
  assert.ok(live.write(list));
  live.store!.flushSync();
  const lastWriteAt = f.readMeta().lastWriteAt;

  // §21 step 6 with the server down (the kit's store has no server: the port is closed).
  const c = testCopy('g03');
  const free = String(await closedPort());
  const env = { HUELLAS_TEST_MODE: '1', TMPDIR: markedTmp, HUELLAS_STORE_DIR: f.storeRoot, HUELLAS_TEST_DATA_DIR: f.checkout };
  const exp = await docs(['export-live', '--target', 'data/documentaries.json', '--mirror', 'docs/data/documentaries.json', '--port', free], {
    url: `http://127.0.0.1:${free}`,
    cwd: c.worktree,
    env,
  });
  assert.equal(exp.code, 0, exp.stderr);
  const targetText = fs.readFileSync(f.trackedFile, 'utf8');
  const mirrorText = fs.readFileSync(f.mirrorFile, 'utf8');
  assert.equal(targetText, fs.readFileSync(f.liveFile, 'utf8'), 'the target is the store\'s projection');
  assert.equal(mirrorText, publicCopyOf(targetText));
  assert.notEqual(mirrorText, targetText, 'two different blobs (the kit\'s doc-b header is cased in the public copy)');
  // What made R21 fire before G03: both tracked files newer than the store's last write, unknown blobs.
  assert.ok(fs.statSync(f.trackedFile).mtimeMs > lastWriteAt && fs.statSync(f.mirrorFile).mtimeMs > lastWriteAt);
  assert.equal(f.readMeta().lastWriteAt, lastWriteAt, 'lastWriteAt (the R21 reference) is not stamped (F07)');
  assert.equal(f.readMeta().lastWriter, 'store');

  // P1.3 started again before the retire step (an abandoned code revert, or export-live used to refresh the files).
  const again = f.make();
  const boot = again.bootSync();
  assert.equal(boot.outcome, 'on', 'not legacy-reverted: the export\'s own writes are not a code revert');
  assert.equal(again.store!.peek('doc-a')?.title, 'Editado en on');
  again.afterListen();
  for (let i = 0; i < 2; i++) {
    again.runTwoSecondChecks();
    f.advance(11_000);
    again.runTwoSecondChecks();
  }
  assert.deepEqual(
    again.alerts().map((a) => a.kind).filter((k) => k === 'code-reverted' || k === 'tracked-file-quarantined'),
    [],
    'no alert: both blobs are the store\'s own'
  );
  const repoCopies = fs.existsSync(path.join(f.storeRoot, 'foreign')) ? fs.readdirSync(path.join(f.storeRoot, 'foreign')).filter((n) => n.startsWith('repo-')) : [];
  assert.deepEqual(repoCopies, [], 'the watchers kept no copy of the exported files');

  // A pre-P1.3 server then writes both tracked files with other bytes (the full list and its public copy, later than
  // the store's last write): still a code revert, on the tracked-files signal alone.
  again.store!.flushSync();
  const p12 = JSON.parse(targetText);
  p12.find((d: any) => d.id === 'doc-c').topic = 'Escrito por el código anterior';
  const p12Text = JSON.stringify(p12, null, 2);
  fs.writeFileSync(f.trackedFile, p12Text);
  fs.writeFileSync(f.mirrorFile, publicCopyOf(p12Text));
  const later = new Date(Math.max(f.clock.t, f.readMeta().lastWriteAt) + 60_000);
  for (const file of [f.trackedFile, f.mirrorFile]) fs.utimesSync(file, later, later);
  const third = f.make();
  assert.equal(third.bootSync().outcome, 'legacy-reverted');
  assert.ok(third.alerts().some((a) => a.kind === 'code-reverted'));
  assert.ok(f.logs.some((l) => /código revertido sin retirar el almacén \(tracked-files\)/.test(l)));
});

test('P3 writes: set --base-rev (0, then conflict 2 with the last writer), clip, line, del, get --rev, needs-intent 3, apply --dry-run, missing --base-rev 3', async (t) => {
  const srv = await makeServer();
  t.after(srv.close);
  const url = srv.url;
  const read = JSON.parse((await docs(['get', 'doc-a', 'topic', '--json'], { url })).stdout);
  // a stale tab changes topic after the agent's read: the agent's change of another field still applies
  srv.edit('doc-a', (d) => (d.promptConfig.TEMA_VIDEO = 'tema de la pestaña'));
  const ok = await docs(['set', 'doc-a', 'topic', '"Roma antigua"', '--base-rev', String(read.rev), '--as', 'prueba'], { url });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Aplicado/);
  assert.equal((srv.store.peek('doc-a') as any).topic, 'Roma antigua');
  const conflict = await docs(['set', 'doc-a', 'promptConfig.TEMA_VIDEO', '"tema del agente"', '--base-rev', String(read.rev)], { url });
  assert.equal(conflict.code, 2, conflict.stdout + conflict.stderr);
  assert.match(conflict.stderr, /conflicto/);
  assert.match(conflict.stderr, /tema de la pestaña/);
  assert.equal((srv.store.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'tema de la pestaña');
  const noBase = await docs(['set', 'doc-a', 'topic', '"x"'], { url });
  assert.equal(noBase.code, 3);
  assert.match(noBase.stderr, /--base-rev/);
  const notJson = await docs(['set', 'doc-a', 'topic', 'Roma', '--prev-current'], { url });
  assert.equal(notJson.code, 3);
  const old = await docs(['get', 'doc-a', 'topic', '--rev', String(read.rev), '--json'], { url });
  assert.equal(JSON.parse(old.stdout).value, 'Roma');
  const clip = await docs(['clip', 'doc-a', '1', 'videoPrompt', '"v1 nuevo"', '--prev-current'], { url });
  assert.equal(clip.code, 0, clip.stderr);
  assert.equal((srv.store.peek('doc-a') as any).clips[0].videoPrompt, 'v1 nuevo');
  srv.edit('doc-a', (d) => { d.rawClipsText = 'Image 1: a\nClip 1: b\n'; d.voiceoverScript = 'y'.repeat(150); d.promptConfig.PRUEBA_X = '1'; });
  const line = await docs(['line', 'doc-a', 'Image 1', 'Image 1: puerto', '--prev-current'], { url });
  assert.equal(line.code, 0, line.stderr);
  assert.equal((srv.store.peek('doc-a') as any).rawClipsText, 'Image 1: puerto\nClip 1: b\n');
  const del = await docs(['del', 'doc-a', 'promptConfig.PRUEBA_X', '--prev-current'], { url });
  assert.equal(del.code, 0, del.stderr);
  assert.equal('PRUEBA_X' in (srv.store.peek('doc-a') as any).promptConfig, false);
  const cut = await docs(['set', 'doc-a', 'voiceoverScript', '""', '--prev-current'], { url });
  assert.equal(cut.code, 3, cut.stdout + cut.stderr);
  assert.match(cut.stderr, /--clear/);
  const ops = path.join(srv.root, 'ops.json');
  fs.writeFileSync(ops, JSON.stringify({ ops: [{ op: 'set', path: 'topic', value: 'Roma 4', prev: 'Roma antigua' }] }));
  const dry = await docs(['apply', 'doc-a', ops, '--dry-run'], { url });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Se aplicaría/);
  assert.equal((srv.store.peek('doc-a') as any).topic, 'Roma antigua', 'a dry run changes nothing');
  const apply = await docs(['apply', 'doc-a', ops], { url });
  assert.equal(apply.code, 0, apply.stderr);
  assert.equal((srv.store.peek('doc-a') as any).topic, 'Roma 4');
});
