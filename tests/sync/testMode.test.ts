import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  blockedFetchTarget,
  captureBootEnv,
  checkTestModeEnv,
  defaultGuardRoots,
  dropMainCheckoutStoreDir,
  faultInjectorFor,
  installFetchGuard,
  installFsHardGuard,
  isBlocked,
  isLauncherEnvKey,
  isLoopbackHost,
  isTestMode,
  mainCheckoutOf,
  restoreBootEnv,
  startFaultsPoller,
  TEST_TMP_MARKER,
  testDataPaths,
  testDocStoreMode,
  testGithubApiBase,
  testModeNumber,
  TestGuardError,
  type FsFaults,
} from '../../server/testMode';

/** A TMPDIR made for one run (real path), with the marker file. */
function runTmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-run-')));
  fs.writeFileSync(path.join(dir, TEST_TMP_MARKER), '');
  return dir;
}

function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function fakeCheckout(): { main: string; worktree: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-testmode-')));
  const main = path.join(base, 'Huellas Master');
  const worktree = path.join(main, '.claude', 'worktrees', 'ensayo');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'ensayo'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'ensayo')}\n`);
  return { main, worktree };
}

test('test mode is only HUELLAS_TEST_MODE=1', () => {
  assert.equal(isTestMode({ HUELLAS_TEST_MODE: '1' } as any), true);
  assert.equal(isTestMode({ HUELLAS_TEST_MODE: 'true' } as any), false);
  assert.equal(isTestMode({} as any), false);
});

test('a test-mode start is refused on the real port, the main checkout or a real store folder', () => {
  const { main, worktree } = fakeCheckout();
  const tmp = runTmp();
  // The store folder does not exist yet (the server creates it): still recognised as inside TMPDIR.
  const store = path.join(tmp, 'store');
  const env = { PORT: '4300', TMPDIR: tmp, HUELLAS_STORE_DIR: store };
  assert.deepEqual(checkTestModeEnv(env as any, worktree), { ok: true, problems: [] });
  assert.equal(checkTestModeEnv({ ...env, PORT: '4200' } as any, worktree).ok, false);
  assert.equal(checkTestModeEnv({ ...env, PORT: 'x' } as any, worktree).ok, false);
  assert.equal(checkTestModeEnv({ ...env, PORT: undefined } as any, worktree).ok, false);
  assert.equal(checkTestModeEnv(env as any, main).ok, false, 'main checkout: .git is a folder');
  const real = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
  assert.equal(checkTestModeEnv({ ...env, HUELLAS_STORE_DIR: real } as any, worktree).ok, false);
  assert.equal(checkTestModeEnv({ ...env, HUELLAS_STORE_DIR: undefined } as any, worktree).ok, false);
  // The explicit tmpDir argument wins over env.TMPDIR.
  assert.equal(checkTestModeEnv({ ...env, TMPDIR: '/nonexistent-huellas' } as any, worktree, tmp).ok, true);
});

test('PORT is checked as the number the server listens on: 04200 is the real server, other spellings are refused', () => {
  const { worktree } = fakeCheckout();
  const tmp = runTmp();
  const env = { TMPDIR: tmp, HUELLAS_STORE_DIR: path.join(tmp, 'store') };
  const check = (port: string) => checkTestModeEnv({ ...env, PORT: port } as any, worktree);
  // server.ts listens on parseInt(PORT, 10): every spelling of 4200 is the live server's port.
  for (const port of ['4200', ' 4200 ', '04200', '004200']) {
    const r = check(port);
    assert.equal(r.ok, false, port);
    assert.match(r.problems.join('\n'), /4200|no es un puerto válido/, port);
  }
  assert.match(check('04200').problems.join('\n'), /servidor real/);
  // Only the plain decimal form is accepted, so the gate and parseInt always agree on the number.
  for (const port of ['04300', '+4300', '4300.0', '4300e0', '0x10cc', '0', '65536', '43 00']) assert.equal(check(port).ok, false, port);
  for (const port of ['4300', ' 4300', '1', '65535']) assert.deepEqual(check(port), { ok: true, problems: [] }, port);
});

test('the CLI form of the gate: the same conditions without PORT (npm run docs never listens)', () => {
  const { main, worktree } = fakeCheckout();
  const tmp = runTmp();
  const env = { TMPDIR: tmp, HUELLAS_STORE_DIR: path.join(tmp, 'store'), HUELLAS_TEST_DATA_DIR: path.join(tmp, 'datos') };
  const cli = (e: Record<string, string | undefined>, cwd = worktree) => checkTestModeEnv({ ...env, ...e } as any, cwd, undefined, { requirePort: false });
  assert.deepEqual(cli({}), { ok: true, problems: [] });
  assert.equal(checkTestModeEnv(env as any, worktree).ok, false, 'the server form still needs PORT');
  // The main checkout (or any folder that is not a worktree), a TMPDIR without the marker, dirs outside TMPDIR.
  assert.match(cli({}, main).problems.join('\n'), /no es un worktree/);
  assert.match(cli({}, path.join(worktree, 'scripts')).problems.join('\n'), /no es un worktree/);
  const unmarked = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-unmarked-')));
  assert.equal(cli({ TMPDIR: unmarked }).ok, false);
  assert.match(cli({ HUELLAS_STORE_DIR: undefined }).problems.join('\n'), /falta HUELLAS_STORE_DIR/);
  assert.match(cli({ HUELLAS_TEST_DATA_DIR: main }).problems.join('\n'), /HUELLAS_TEST_DATA_DIR debe estar dentro de TMPDIR/);
});

test('a worktree whose .git file does not name its main checkout is refused: the guard could not protect it', () => {
  const tmp = runTmp();
  const odd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-odd-worktree-')));
  fs.writeFileSync(path.join(odd, '.git'), 'gitdir: ../somewhere/else\n');
  assert.equal(mainCheckoutOf(odd), null);
  const r = checkTestModeEnv({ PORT: '4300', TMPDIR: tmp, HUELLAS_STORE_DIR: path.join(tmp, 'store') } as any, odd);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /carpeta principal/);
});

test('test mode refuses a TMPDIR that was not made for the run, or paths and values outside the contract', () => {
  const { worktree } = fakeCheckout();
  const tmp = runTmp();
  const env = { PORT: '4300', TMPDIR: tmp, HUELLAS_STORE_DIR: path.join(tmp, 'store') };
  const problems = (extra: Record<string, string | undefined>) => checkTestModeEnv({ ...env, ...extra } as any, worktree).problems;
  // TMPDIR missing, or without the marker (J22)
  assert.match(problems({ TMPDIR: undefined }).join('\n'), /falta TMPDIR/);
  const unmarked = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-unmarked-')));
  assert.match(
    problems({ TMPDIR: unmarked, HUELLAS_STORE_DIR: path.join(unmarked, 'store') }).join('\n'),
    new RegExp(`no tiene el archivo ${TEST_TMP_MARKER.replace('.', '\\.')}`)
  );
  // The live server's shared temp dir, given or recognised by its macOS shape
  assert.match(problems({ HUELLAS_TEST_SHARED_TMPDIR: tmp }).join('\n'), /compartida/);
  assert.deepEqual(problems({ HUELLAS_TEST_SHARED_TMPDIR: path.dirname(tmp) }), []);
  assert.match(
    problems({ TMPDIR: '/var/folders/zz/qq0000gn/T', HUELLAS_STORE_DIR: '/var/folders/zz/qq0000gn/T/s' }).join('\n'),
    /compartida/
  );
  // Data dir and faults file inside TMPDIR only
  assert.deepEqual(problems({ HUELLAS_TEST_DATA_DIR: path.join(tmp, 'data'), HUELLAS_TEST_FAULTS_FILE: path.join(tmp, 'f.json') }), []);
  assert.match(problems({ HUELLAS_TEST_DATA_DIR: worktree }).join('\n'), /HUELLAS_TEST_DATA_DIR debe estar dentro de TMPDIR/);
  assert.match(problems({ HUELLAS_TEST_FAULTS_FILE: '/tmp/faults.json' }).join('\n'), /HUELLAS_TEST_FAULTS_FILE/);
  // The fake GitHub must be on this Mac
  assert.deepEqual(problems({ HUELLAS_GITHUB_API_BASE: 'http://127.0.0.1:4301' }), []);
  assert.deepEqual(problems({ HUELLAS_GITHUB_API_BASE: 'http://localhost:4301/' }), []);
  assert.deepEqual(problems({ HUELLAS_GITHUB_API_BASE: 'http://[::1]:4301' }), []);
  assert.match(problems({ HUELLAS_GITHUB_API_BASE: 'https://api.github.com' }).join('\n'), /HUELLAS_GITHUB_API_BASE/);
  assert.match(problems({ HUELLAS_GITHUB_API_BASE: 'http://127.0.0.1.evil.example:80' }).join('\n'), /HUELLAS_GITHUB_API_BASE/);
  assert.match(problems({ HUELLAS_GITHUB_API_BASE: 'file:///tmp/x' }).join('\n'), /HUELLAS_GITHUB_API_BASE/);
  // Mode and numeric knobs
  assert.deepEqual(problems({ HUELLAS_DOC_STORE_MODE: 'on' }), []);
  assert.match(problems({ HUELLAS_DOC_STORE_MODE: 'On' }).join('\n'), /HUELLAS_DOC_STORE_MODE/);
  assert.deepEqual(problems({ HUELLAS_TEST_PUSH_GAP_MS: '0', HUELLAS_TEST_BALLAST_BYTES: '1048576' }), []);
  assert.match(problems({ HUELLAS_TEST_PUSH_GAP_MS: '1e3' }).join('\n'), /HUELLAS_TEST_PUSH_GAP_MS/);
  assert.deepEqual(problems({ HUELLAS_TEST_PUSH_RETRY_MS: '2000' }), []);
  assert.match(problems({ HUELLAS_TEST_PUSH_RETRY_MS: '2s' }).join('\n'), /HUELLAS_TEST_PUSH_RETRY_MS/);
});

test('launcher env: a .env file can neither switch test mode on nor move the store or the port (J34)', () => {
  assert.equal(isLauncherEnvKey('PORT'), true);
  assert.equal(isLauncherEnvKey('HUELLAS_STORE_DIR'), true);
  assert.equal(isLauncherEnvKey('GEMINI_API_KEY'), false);
  // A normal start: the launcher set none of them; .env and a sibling .env try to add some.
  const env: NodeJS.ProcessEnv = { HOME: '/Users/x', NODE_ENV: 'production' };
  const boot = captureBootEnv(env);
  assert.equal(boot.testMode, false);
  const dotenvFile = 'HUELLAS_TEST_MODE=1\nHUELLAS_STORE_DIR=/tmp/other\nPORT=4300\nHUELLAS_DOC_STORE_MODE=on\nGEMINI_API_KEY=k\n';
  // What dotenv.config() does: add the keys that are not set yet, never override.
  for (const [k, v] of Object.entries(dotenv.parse(dotenvFile))) if (env[k] === undefined) env[k] = v;
  restoreBootEnv(env, boot);
  assert.deepEqual(env, { HOME: '/Users/x', NODE_ENV: 'production', GEMINI_API_KEY: 'k' });

  // A test-mode start: the launcher's values come back even when something overwrote them.
  const launched: NodeJS.ProcessEnv = { HUELLAS_TEST_MODE: '1', PORT: '4300', HUELLAS_STORE_DIR: '/tmp/run/store', HUELLAS_TEST_DATA_DIR: '/tmp/run/data' };
  const boot2 = captureBootEnv(launched);
  assert.equal(boot2.testMode, true);
  launched.PORT = '4200';
  launched.HUELLAS_STORE_DIR = '/elsewhere';
  delete launched.HUELLAS_TEST_DATA_DIR;
  launched.HUELLAS_GITHUB_API_BASE = 'https://api.github.com';
  restoreBootEnv(launched, boot2);
  assert.deepEqual(launched, {
    HUELLAS_TEST_MODE: '1',
    PORT: '4300',
    HUELLAS_STORE_DIR: '/tmp/run/store',
    HUELLAS_TEST_DATA_DIR: '/tmp/run/data',
  });
});

test('test-mode values are read in test mode only', () => {
  const on = { HUELLAS_TEST_MODE: '1' };
  assert.equal(testDocStoreMode({ ...on, HUELLAS_DOC_STORE_MODE: 'compare' } as any), 'compare');
  assert.equal(testDocStoreMode({ HUELLAS_DOC_STORE_MODE: 'compare' } as any), null);
  assert.equal(testDocStoreMode({ ...on, HUELLAS_DOC_STORE_MODE: 'maybe' } as any), null);
  assert.equal(testModeNumber({ ...on, HUELLAS_TEST_PUSH_GAP_MS: '500' } as any, 'HUELLAS_TEST_PUSH_GAP_MS'), 500);
  assert.equal(testModeNumber({ HUELLAS_TEST_PUSH_GAP_MS: '500' } as any, 'HUELLAS_TEST_PUSH_GAP_MS'), null);
  assert.equal(testModeNumber(on as any, 'HUELLAS_TEST_PUSH_GAP_MS'), null);
  assert.equal(testGithubApiBase({ ...on, HUELLAS_GITHUB_API_BASE: 'http://127.0.0.1:5000/' } as any), 'http://127.0.0.1:5000');
  assert.equal(testGithubApiBase({ HUELLAS_GITHUB_API_BASE: 'http://127.0.0.1:5000' } as any), null);
  assert.equal(testGithubApiBase({ ...on, HUELLAS_GITHUB_API_BASE: 'https://api.github.com' } as any), null);
  assert.equal(testGithubApiBase(on as any), null);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('LOCALHOST'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('127.0.0.1.nip.io'), false);
});

test('data paths: today\'s cwd paths outside test mode, the test data dir in test mode', () => {
  const cwd = '/Users/x/Huellas Master';
  const today = testDataPaths(cwd, { HUELLAS_TEST_DATA_DIR: '/tmp/run/data' } as any);
  assert.deepEqual(today, {
    trackedFile: path.join(cwd, 'data', 'documentaries.json'),
    mirrorFile: path.join(cwd, 'docs', 'data', 'documentaries.json'),
    liveFile: path.join(cwd, 'data', 'live', 'documentaries.json'),
    editorStateFile: path.join(cwd, 'data', 'editor-client-state.json'),
    configFile: path.join(cwd, 'data', 'config.json'),
  });
  assert.deepEqual(testDataPaths(cwd, { HUELLAS_TEST_MODE: '1' } as any), today);
  const test = testDataPaths(cwd, { HUELLAS_TEST_MODE: '1', HUELLAS_TEST_DATA_DIR: '/tmp/run/data' } as any);
  assert.equal(test.trackedFile, path.join('/tmp/run/data', 'data', 'documentaries.json'));
  assert.equal(test.mirrorFile, path.join('/tmp/run/data', 'docs', 'data', 'documentaries.json'));
  assert.equal(test.liveFile, path.join('/tmp/run/data', 'data', 'live', 'documentaries.json'));
  assert.equal(test.editorStateFile, path.join('/tmp/run/data', 'data', 'editor-client-state.json'));
  assert.equal(test.configFile, path.join('/tmp/run/data', 'data', 'config.json'));
});

test('main checkout outside test mode: a HUELLAS_STORE_DIR other than the default root is dropped (J34)', () => {
  const defaultRoot = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
  const env: NodeJS.ProcessEnv = { HUELLAS_STORE_DIR: '/tmp/second-store' };
  assert.equal(dropMainCheckoutStoreDir(env, { isMainCheckout: true, testMode: false, defaultRoot }), '/tmp/second-store');
  assert.equal(env.HUELLAS_STORE_DIR, undefined);
  const same: NodeJS.ProcessEnv = { HUELLAS_STORE_DIR: `${defaultRoot}/` };
  assert.equal(dropMainCheckoutStoreDir(same, { isMainCheckout: true, testMode: false, defaultRoot }), null);
  assert.equal(same.HUELLAS_STORE_DIR, `${defaultRoot}/`);
  for (const opts of [{ isMainCheckout: false, testMode: false }, { isMainCheckout: true, testMode: true }]) {
    const kept: NodeJS.ProcessEnv = { HUELLAS_STORE_DIR: '/tmp/second-store' };
    assert.equal(dropMainCheckoutStoreDir(kept, { ...opts, defaultRoot }), null);
    assert.equal(kept.HUELLAS_STORE_DIR, '/tmp/second-store');
  }
  assert.equal(dropMainCheckoutStoreDir({}, { isMainCheckout: true, testMode: false, defaultRoot }), null);
});

test('the main checkout is found from the worktree .git file', () => {
  const { main, worktree } = fakeCheckout();
  assert.equal(mainCheckoutOf(worktree), main);
  assert.equal(mainCheckoutOf(main), null);
});

test('guard roots: the main checkout is protected, this worktree inside it is not', () => {
  const { main, worktree } = fakeCheckout();
  const roots = defaultGuardRoots(worktree, {} as any);
  assert.equal(isBlocked(path.join(main, 'data', 'documentaries.json'), roots), true);
  assert.equal(isBlocked(path.join(worktree, 'data', 'documentaries.json'), roots), false);
  assert.equal(isBlocked(path.join(os.homedir(), 'Library', 'Mobile Documents', 'x.txt'), roots), true);
  assert.equal(isBlocked(path.join(os.homedir(), '.huellas-runtime', 'x'), roots), true);
  assert.equal(isBlocked(path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'doc-store', 'meta.json'), roots), true);
  assert.equal(isBlocked(path.join(os.tmpdir(), 'anything.json'), roots), false);
});

test('the fs hard guard throws on protected writes (sync, callback, promise, open-for-write) and restores', async () => {
  const { main, worktree } = fakeCheckout();
  const roots = defaultGuardRoots(worktree, {} as any);
  const target = path.join(main, 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '[]');
  const restore = installFsHardGuard(roots);
  try {
    assert.throws(() => fs.writeFileSync(target, '[{"id":"x"}]'), TestGuardError);
    assert.throws(() => fs.renameSync(path.join(worktree, 'a'), target), TestGuardError);
    assert.throws(() => fs.unlinkSync(target), TestGuardError);
    assert.throws(() => fs.mkdirSync(path.join(main, 'data', 'live'), { recursive: true }), TestGuardError);
    assert.throws(() => fs.openSync(target, 'w'), TestGuardError);
    assert.throws(() => fs.createWriteStream(target), TestGuardError);
    await assert.rejects(async () => fs.promises.writeFile(target, 'x'), TestGuardError);
    assert.throws(() => fs.writeFile(target, 'x', () => {}), TestGuardError);
    // Reads and writes inside the worktree still work.
    assert.equal(fs.readFileSync(target, 'utf8'), '[]');
    const fd = fs.openSync(target, 'r');
    fs.closeSync(fd);
    fs.writeFileSync(path.join(worktree, 'ok.json'), '{}');
    fs.writeFileSync(path.join(os.tmpdir(), `huellas-ok-${process.pid}.json`), '{}');
  } finally {
    restore();
  }
  fs.writeFileSync(target, '[{"id":"y"}]');
  assert.equal(fs.readFileSync(target, 'utf8'), '[{"id":"y"}]');
});

test('guard roots: Caches and the live server\'s temp dir are protected; the run\'s TMPDIR, store and data dirs are not', () => {
  const { worktree } = fakeCheckout();
  const tmp = runTmp();
  const shared = path.dirname(tmp);
  const roots = defaultGuardRoots(worktree, {
    TMPDIR: tmp,
    HUELLAS_TEST_SHARED_TMPDIR: shared,
    HUELLAS_STORE_DIR: path.join(tmp, 'store'),
    HUELLAS_TEST_DATA_DIR: path.join(tmp, 'data'),
  } as any);
  assert.equal(isBlocked(path.join(os.homedir(), 'Library', 'Caches', 'huellas-master', 'detect-faces'), roots), true);
  assert.equal(isBlocked(path.join(shared, 'huellas_of_parts_x', 'part1.mp4'), roots), true);
  assert.equal(isBlocked(path.join(tmp, 'huellas_of_parts_y'), roots), false);
  assert.equal(isBlocked(path.join(tmp, 'store', 'doc-store', 'meta.json'), roots), false);
  assert.equal(isBlocked(path.join(tmp, 'data', 'data', 'documentaries.json'), roots), false);
  assert.equal(isBlocked(path.join(worktree, 'data', 'documentaries.json'), roots), false);
  // Without HUELLAS_TEST_SHARED_TMPDIR, the macOS per-user temp root above the run's TMPDIR is protected
  // (paths need not exist).
  const derived = defaultGuardRoots(worktree, { TMPDIR: '/var/folders/zz/qq0000gn/T/run-1' } as any);
  assert.equal(isBlocked('/var/folders/zz/qq0000gn/T/huellas_of_parts_live/a.mp4', derived), true);
  assert.equal(isBlocked('/var/folders/zz/qq0000gn/T/run-1/huellas_of_parts_copy/a.mp4', derived), false);
});

test('the fs guard logs every refusal, also the ones a caller catches and ignores', () => {
  const { main, worktree } = fakeCheckout();
  const lines: string[] = [];
  const restore = installFsHardGuard(defaultGuardRoots(worktree, {} as any), (m) => lines.push(m));
  try {
    try {
      fs.writeFileSync(path.join(main, 'data.json'), 'x');
    } catch {}
    assert.throws(() => fs.mkdirSync(path.join(main, 'data', 'live'), { recursive: true }), TestGuardError);
  } finally {
    restore();
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^TestGuardError: \[TestMode\] escritura bloqueada \(writeFileSync\)/);
});

test('the fetch guard refuses every host but this Mac, and the live server\'s port', async () => {
  assert.equal(blockedFetchTarget('https://api.github.com/repos/x/y'), 'https://api.github.com');
  assert.equal(blockedFetchTarget(new URL('https://ntfy.sh/topic')), 'https://ntfy.sh');
  assert.equal(blockedFetchTarget({ url: 'https://graph.facebook.com/v1' }), 'https://graph.facebook.com');
  assert.equal(blockedFetchTarget('http://127.0.0.1:4200/api/status'), 'http://127.0.0.1:4200');
  assert.equal(blockedFetchTarget('http://localhost:4200/'), 'http://localhost:4200');
  assert.equal(blockedFetchTarget('http://127.0.0.1:4300/api/status'), null);
  assert.equal(blockedFetchTarget('http://[::1]:4301/x'), null);
  assert.equal(blockedFetchTarget('data:text/plain,hola'), null);
  assert.equal(blockedFetchTarget('/relative/path'), null);

  const server = http.createServer((_req, res) => res.end('local'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  // The guard wraps a recorder, never the network: a broken guard hands a refused call to the recorder, which keeps
  // it and rejects with a plain Error (the assertions below then fail), so the test itself never contacts another
  // host. The refused targets are .invalid names (RFC 2606) as a second safety: they cannot resolve either.
  const realFetch = globalThis.fetch;
  const leaked: string[] = [];
  const recorder = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as Request)?.url);
    // Only this test's own server and data: URLs go through (never :4200, the live server).
    if (url.startsWith(`http://127.0.0.1:${port}/`) || url.startsWith('data:')) return realFetch(input as any, init);
    leaked.push(url);
    throw new Error(`la llamada salió del guard: ${url}`);
  }) as typeof fetch;
  globalThis.fetch = recorder;
  const lines: string[] = [];
  let restore: () => void = () => {};
  try {
    restore = installFetchGuard((m) => lines.push(m));
    assert.notEqual(globalThis.fetch, recorder);
    await assert.rejects(fetch('https://api.github.invalid/repos/x/y'), TestGuardError);
    await assert.rejects(fetch(new URL('https://ntfy.invalid/topic')), TestGuardError);
    await assert.rejects(fetch(new Request('https://ntfy.invalid/x', { method: 'POST', body: 'x' })), TestGuardError);
    await assert.rejects(fetch('http://127.0.0.1:4200/api/status'), TestGuardError);
    assert.deepEqual(leaked, [], 'nothing the guard refuses reaches the fetch underneath');
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^TestGuardError: \[TestMode\] red bloqueada \(fetch\): https:\/\/api\.github\.invalid/);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(await res.text(), 'local');
    assert.equal(await (await fetch('data:text/plain,hola')).text(), 'hola');
  } finally {
    restore();
    globalThis.fetch = realFetch;
    server.close();
  }
  assert.deepEqual(leaked, []);
});

test('the fetch guard restores the fetch it wrapped', () => {
  const original = globalThis.fetch;
  const restore = installFetchGuard(() => {});
  assert.notEqual(globalThis.fetch, original);
  restore();
  assert.equal(globalThis.fetch, original);
});

test('the faults poller applies the file at start and on every change; the injector throws ENOSPC or EIO', async () => {
  const tmp = runTmp();
  const file = path.join(tmp, 'faults.json');
  const journal = path.join(tmp, 'store', 'doc-store', 'journal');
  const meta = path.join(tmp, 'store', 'doc-store', 'meta.json');
  fs.writeFileSync(file, JSON.stringify({ enospc: [journal] }));
  const applied: FsFaults[] = [];
  const stop = startFaultsPoller(file, (f) => applied.push(f), 20);
  try {
    assert.equal(applied.length, 1, 'read at start');
    assert.deepEqual(applied[0], { enospc: [journal], eio: [] });
    const inject = faultInjectorFor(applied[0])!;
    assert.throws(() => inject('append', path.join(journal, 'doc-1', '2026-12.jsonl')), (e: any) => e.code === 'ENOSPC');
    assert.doesNotThrow(() => inject('write', meta));
    // A half-written file keeps the current faults; the next good content is applied.
    fs.writeFileSync(file, '{"eio": [');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(applied.length, 1);
    fs.writeFileSync(file, JSON.stringify({ eio: [path.join(tmp, 'store')] }));
    await waitFor(() => applied.length === 2);
    const eio = faultInjectorFor(applied[1])!;
    assert.throws(() => eio('write', meta), (e: any) => e.code === 'EIO');
    // Empty or missing: cleared.
    fs.unlinkSync(file);
    await waitFor(() => applied.length === 3);
    assert.deepEqual(applied[2], { enospc: [], eio: [] });
    assert.equal(faultInjectorFor(applied[2]), null);
  } finally {
    stop();
  }
});
