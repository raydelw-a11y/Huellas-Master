// The Chrome dedicated to Flow closes by itself when nobody uses it and opens when it is needed (12/24/2026).
// A make-believe Chrome on a port of its own does the talking: the real one (9223) and the user's are never touched.
// Run: npx tsx --test tests/flowChromeKeeper.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createFlowChromeKeeper, FLOW_CHROME_LOOK_MS, FLOW_CHROME_QUIET_MS, isFlowOrEmptyTab, whyFlowChromeStays } from '../server/flowChromeKeeper';

const quiet = { pid: 500, tabs: ['https://flow.google.com/project/abc'], frontPid: 77, untouchedMs: 0, clients: [900], downloads: 0 };

test('any doubt counts as being used', () => {
  assert.equal(whyFlowChromeStays(quiet, 900), '');
  assert.equal(whyFlowChromeStays({ ...quiet, tabs: ['chrome://newtab/', 'about:blank', ''] }, 900), '');
  assert.match(whyFlowChromeStays({ ...quiet, tabs: [...quiet.tabs, 'https://accounts.google.com/v3/signin'] }, 900), /no es de Flow/);
  assert.match(whyFlowChromeStays({ ...quiet, tabs: ['https://studio.youtube.com/'] }, 900), /no es de Flow/);
  assert.match(whyFlowChromeStays({ ...quiet, frontPid: 500 }, 900), /al frente/);
  assert.match(whyFlowChromeStays({ ...quiet, frontPid: 0 }, 900), /no se sabe/);
  // in front, but nobody has touched the Mac for a while: nobody is looking at it
  assert.equal(whyFlowChromeStays({ ...quiet, frontPid: 500, untouchedMs: 5 * 60_000 }, 900), '');
  assert.match(whyFlowChromeStays({ ...quiet, frontPid: 500, untouchedMs: 90_000 }, 900), /al frente/);
  assert.match(whyFlowChromeStays({ ...quiet, clients: [900, 901] }, 900), /otro programa/);
  assert.match(whyFlowChromeStays({ ...quiet, downloads: 1 }, 900), /descarga/);
  assert.ok(isFlowOrEmptyTab('https://labs.google/fx/tools/flow'));
  assert.ok(isFlowOrEmptyTab('https://labs.google/fx/es/tools/flow/project/1'));
  assert.ok(!isFlowOrEmptyTab('https://flow.google.com.example.org/'));
  assert.ok(!isFlowOrEmptyTab('https://labs.google/fx/tools/whisk'));
});

/** A keeper with a clock of its own: `minute()` moves it and looks once, as the timer would. */
function clockwork(over: Partial<{ enabled: boolean; busy: string; lastUsed: number; closes: boolean }> = {}) {
  const st = { at: 1_000_000_000, enabled: true, busy: '', lastUsed: 0, closes: true, blind: false, seen: { ...quiet }, closed: 0, log: [] as string[], ...over };
  const keeper = createFlowChromeKeeper({
    enabled: () => st.enabled,
    busy: () => st.busy,
    lastUsedAt: () => st.lastUsed,
    look: async () => {
      if (st.blind) throw new Error('lsof tardó demasiado');
      return st.seen;
    },
    close: async (stillQuiet) => {
      if (!stillQuiet()) return { closed: false, why: 'se acaba de usar' };
      if (!st.closes) return { closed: false, why: 'no contesta' };
      st.closed++;
      st.seen = { ...st.seen, pid: 0 };
      return { closed: true };
    },
    log: (l) => st.log.push(l),
    now: () => st.at,
    ownPid: 900,
  });
  const minute = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      st.at += FLOW_CHROME_LOOK_MS;
      await keeper.look();
    }
  };
  return { st, minute, keeper };
}

test('it closes after 8 minutes unused, and only once', async () => {
  const { st, minute } = clockwork();
  await minute(8);
  assert.equal(st.closed, 0);
  await minute(1);
  assert.equal(st.closed, 1);
  assert.match(st.log[0], /cerrado: 8 min/);
  await minute(60);
  assert.equal(st.closed, 1); // it is not open any more: nothing to close, nothing to say
  assert.equal(st.log.length, 1);
});

test('8 minutes in a row: any use starts the count again', async () => {
  const uses: Array<(st: any) => () => void> = [
    (st) => ((st.busy = 'hay una producción en marcha'), () => (st.busy = '')),
    (st) => ((st.seen.frontPid = 500), () => (st.seen.frontPid = 77)),
    (st) => ((st.seen.tabs = ['https://accounts.google.com/']), () => (st.seen.tabs = quiet.tabs)),
    (st) => ((st.seen.clients = [900, 3]), () => (st.seen.clients = [900])),
    (st) => ((st.seen.downloads = 1), () => (st.seen.downloads = 0)),
    (st) => ((st.enabled = false), () => (st.enabled = true)),
    (st) => ((st.blind = true), () => (st.blind = false)), // it could not be looked at
    (st) => ((st.seen = { ...st.seen, tabs: ['https://flow.google.com/project/def'] }), () => (st.seen = { ...st.seen, tabs: quiet.tabs })),
  ];
  for (const use of uses) {
    const { st, minute } = clockwork();
    await minute(7);
    const over = use(st);
    await minute(1);
    over();
    await minute(8);
    assert.equal(st.closed, 0);
    await minute(1);
    assert.equal(st.closed, 1);
  }
});

test('a forgotten tab that keeps it open is said, once', async () => {
  const { st, minute } = clockwork();
  st.seen.tabs = [...quiet.tabs, 'https://studio.youtube.com/'];
  await minute(8);
  assert.deepEqual(st.log, []);
  await minute(200);
  assert.deepEqual(st.log, ['El Chrome de Flow no se cierra: tiene abierta una pestaña que no es de Flow.']);
  assert.equal(st.closed, 0);
});

test('the server working in it counts too, and the switch works without a restart', async () => {
  const a = clockwork();
  await a.minute(6);
  a.st.lastUsed = a.st.at; // a production opened and ended between two looks
  await a.minute(7);
  assert.equal(a.st.closed, 0);
  await a.minute(1);
  assert.equal(a.st.closed, 1);

  const b = clockwork({ enabled: false });
  await b.minute(200);
  assert.equal(b.st.closed, 0);
  b.st.enabled = true;
  await b.minute(9);
  assert.equal(b.st.closed, 1);
});

test('left in front by a production asked for from the iPhone, it still closes; one touch starts the count again', async () => {
  const { st, minute } = clockwork();
  st.seen.frontPid = 500;
  for (let m = 1; m <= 6; m++) {
    st.seen.untouchedMs = m * FLOW_CHROME_LOOK_MS;
    await minute(1);
  }
  st.seen.untouchedMs = 20_000; // somebody moved the mouse
  await minute(1);
  for (let m = 1; m <= 9; m++) {
    st.seen.untouchedMs = 20_000 + m * FLOW_CHROME_LOOK_MS;
    await minute(1);
  }
  assert.equal(st.closed, 0);
  st.seen.untouchedMs = 20_000 + 10 * FLOW_CHROME_LOOK_MS;
  await minute(1);
  assert.equal(st.closed, 1);
});

test('minutes nobody looked at do not count: the Mac was asleep', async () => {
  const { st, minute } = clockwork();
  await minute(4);
  st.at += 8 * 60 * 60 * 1000;
  await minute(8);
  assert.equal(st.closed, 0);
  await minute(1);
  assert.equal(st.closed, 1);
});

test('if it does not close, it is said and tried again 8 minutes later', async () => {
  const { st, minute } = clockwork({ closes: false });
  await minute(9);
  assert.equal(st.log.length, 1);
  assert.match(st.log[0], /sigue abierto \(no contesta\)/);
  await minute(8);
  assert.equal(st.log.length, 1);
  await minute(1);
  assert.equal(st.log.length, 2);
  assert.equal(FLOW_CHROME_QUIET_MS, 8 * FLOW_CHROME_LOOK_MS);
});

// ---- with a make-believe Chrome ----

const root = process.cwd();
const canRun = process.platform === 'darwin' && fs.existsSync(path.join(root, 'node_modules', 'ws'));
let dir = '';
let profile = '';
let port = 0;
let driver: typeof import('../server/flowCdpDriver');

const FAKE = `
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(${JSON.stringify(path.join(root, 'package.json'))})('ws');
const arg = (n) => (process.argv.find((a) => a.startsWith('--' + n + '=')) || '').slice(n.length + 3);
const port = Number(arg('remote-debugging-port'));
const dir = arg('user-data-dir');
const plan = JSON.parse(fs.readFileSync(dir + '/plan.json', 'utf8'));
const starts = fs.existsSync(dir + '/starts.txt') ? fs.readFileSync(dir + '/starts.txt', 'utf8').length : 0;
fs.appendFileSync(dir + '/starts.txt', 'x');
if (plan.dieFirst && starts === 0) process.exit(21);
const born = Date.now();
const there = () => Date.now() - born > (plan.answerAfterMs || 0) + (plan.pageAfterMs || 0);
const url = () => (there() ? plan.url || 'https://flow.google.com/' : '');
const pages = () => [{ targetId: 'T1', id: 'T1', type: 'page', url: url(), title: 'Flow' }, { targetId: 'W', id: 'W', type: 'iframe', url: 'https://accounts.google.com/x', title: '' }];
const server = http.createServer((req, res) => {
  if (fs.existsSync(dir + '/deaf')) return; // too busy to answer
  res.setHeader('content-type', 'application/json');
  if (req.url === '/json/version') return res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/' + process.pid }));
  res.end(JSON.stringify(pages()));
});
const note = (o) => fs.appendFileSync(dir + '/orders.txt', o + '\\n');
new WebSocketServer({ server }).on('connection', (ws) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    note(m.method);
    const say = (result) => ws.send(JSON.stringify({ id: m.id, result }));
    if (m.method === 'Target.getTargets') return say({ targetInfos: pages() });
    if (m.method === 'Target.attachToTarget') return say({ sessionId: 'S1' });
    if (m.method === 'Browser.close') return setTimeout(() => process.exit(0), plan.closeTakesMs || 50);
    if (m.method === 'Runtime.evaluate') {
      const e = String(m.params.expression);
      if (e.includes('ClipboardEvent')) note('PEGA');
      if (e.includes('challengeFrames')) return say({ result: { value: plan.gate || { blocked: false, reason: '' } } });
      if (e.includes('Boolean(document.querySelector(')) return say({ result: { value: plan.box === true } });
      if (e.includes('readyState')) return say({ result: { value: { url: url(), whole: there(), buttons: there() ? 4 : 0 } } });
      return say({ result: { value: e.includes('location.href') ? url() : null } });
    }
    say({});
  });
});
setTimeout(() => server.listen(port, '127.0.0.1'), plan.answerAfterMs || 0);
setTimeout(() => process.exit(0), 180000);
`;

const plan = (p: Record<string, unknown>) => {
  fs.writeFileSync(path.join(profile, 'plan.json'), JSON.stringify(p));
  for (const f of ['starts.txt', 'orders.txt']) fs.rmSync(path.join(profile, f), { force: true });
};
const starts = () => (fs.existsSync(path.join(profile, 'starts.txt')) ? fs.readFileSync(path.join(profile, 'starts.txt'), 'utf8').length : 0);
const orders = () => (fs.existsSync(path.join(profile, 'orders.txt')) ? fs.readFileSync(path.join(profile, 'orders.txt'), 'utf8').split('\n') : []);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

before(async () => {
  if (!canRun) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome de flow ñ '));
  profile = path.join(dir, 'flow-chrome-profile');
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  fs.writeFileSync(path.join(dir, 'fake.mjs'), FAKE);
  const bin = path.join(dir, 'chrome.sh');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake.mjs')}" "$@"\n`, { mode: 0o755 });
  process.env.HUELLAS_FLOW_CDP_PORT = String(port);
  process.env.HUELLAS_FLOW_PROFILE_DIR = profile;
  process.env.HUELLAS_CHROME_BIN = bin;
  delete process.env.HUELLAS_CHROME_CDP_URL;
  driver = await import('../server/flowCdpDriver');
  // the real one is never the one of these tests
  assert.equal(driver.FLOW_DEDICATED_CDP_PORT, port);
  assert.notEqual(port, 9223);
  assert.equal(driver.getFlowDedicatedProfileDir(), profile);
});
after(async () => {
  if (!canRun) return;
  const pid = await driver.dedicatedFlowChromePid();
  if (pid) process.kill(pid);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('closed and slow to open: the order waits, works in its own tab, and it closes the normal way', { skip: !canRun }, async () => {
  plan({ answerAfterMs: 2500, pageAfterMs: 1500 });
  assert.equal(await driver.dedicatedFlowChromePid(), 0);
  assert.equal((await driver.lookAtFlowChrome()).pid, 0);
  const d = await driver.FlowCdpDriver.open(dir);
  const tab = await d.attachToFlowTab();
  assert.equal(tab.url, 'https://flow.google.com/');
  assert.ok(!orders().includes('Target.createTarget'), 'abrió otra pestaña escondida detrás');
  assert.equal(starts(), 1);

  const seen = await driver.lookAtFlowChrome();
  assert.ok(seen.pid > 0);
  assert.deepEqual(seen.tabs, ['https://flow.google.com/']);
  assert.deepEqual(seen.clients, [process.pid]);
  assert.equal(seen.downloads, 0);
  assert.ok(seen.frontPid > 0 && seen.frontPid !== seen.pid);
  assert.ok(seen.untouchedMs >= 0);
  assert.ok(Date.now() - driver.flowChromeLastUsedAt() < 60_000);

  // asked at the last moment, and somebody has just used it
  let asked = 0;
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => ++asked < 2), { closed: false, why: 'se acaba de usar' });
  assert.ok(alive(seen.pid));
  assert.ok(!orders().includes('Browser.close'));

  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
  assert.ok(!alive(seen.pid));
  assert.equal(await driver.dedicatedFlowChromePid(), 0);
});

test('an order that arrives while it closes waits for the end and opens it again', { skip: !canRun }, async () => {
  plan({ closeTakesMs: 1500 });
  const [a, b] = await Promise.all([driver.launchDedicatedFlowChrome(), driver.launchDedicatedFlowChrome()]);
  assert.ok(a.ok && b.ok);
  assert.equal(starts(), 1); // two at once open it once
  const first = await driver.dedicatedFlowChromePid();
  const closing = driver.closeDedicatedFlowChrome(() => true);
  await new Promise((r) => setTimeout(r, 400));
  const d = await driver.FlowCdpDriver.open(dir);
  assert.deepEqual(await closing, { closed: true });
  assert.ok(!alive(first));
  assert.equal(starts(), 2);
  assert.equal((await d.attachToFlowTab()).url, 'https://flow.google.com/');
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
});

test('open but too busy to answer: it is waited for, not opened twice', { skip: !canRun }, async () => {
  plan({});
  assert.ok((await driver.launchDedicatedFlowChrome()).ok);
  const deaf = path.join(profile, 'deaf');
  fs.writeFileSync(deaf, '');
  setTimeout(() => fs.rmSync(deaf, { force: true }), 4000);
  const again = await driver.launchDedicatedFlowChrome();
  assert.deepEqual([again.ok, again.alreadyRunning, starts()], [true, true, 1]);
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
});

test('«Parar» pressed while the box was on its way: nothing is sent', { skip: !canRun }, async () => {
  plan({ box: true });
  const d = await driver.FlowCdpDriver.open(dir);
  let closed: any;
  try {
    await d.attachToFlowTab();
    assert.deepEqual(await d.sendPromptAndWait('una orden', { shouldStop: () => true }), { ok: false, error: 'Parado.', sent: false });
    assert.ok(!orders().includes('PEGA'));
  } finally {
    closed = await driver.closeDedicatedFlowChrome(() => true);
  }
  assert.deepEqual(closed, { closed: true });
});

test('a production Flow stopped with a check for the owner: it is not «finished», and its window waits for them', { skip: !canRun }, async () => {
  plan({ gate: { blocked: true, reason: 'Google Flow mostró una verificación anti-bot / CAPTCHA. Complétala manualmente en Chrome.' } });
  const { registerGeminiProductionRoutes } = await import('../server/geminiProduction');
  const folder = path.join(dir, 'Video X');
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  const clip = { clipNumber: 1, imagePrompt: 'A wide quiet harbour at sunrise, empty wooden piers, still water', videoPrompt: 'Slow push over the harbour' };
  const routes = new Map<string, any>();
  const add = (method: string) => (url: string, handler: any) => void routes.set(`${method} ${url}`, handler);
  // the keeper's own minute, moved by hand: its timer is kept here and the clock goes ahead
  const real = { setInterval: globalThis.setInterval, now: Date.now, log: console.log };
  const said: string[] = [];
  console.log = (...a: any[]) => void said.push(a.join(' '));
  let tick = async () => {};
  let ahead = 0;
  let pid = 0;
  (globalThis as any).setInterval = (fn: any, ms: number, ...rest: any[]) => {
    if (ms !== FLOW_CHROME_LOOK_MS) return (real.setInterval as any)(fn, ms, ...rest);
    tick = fn;
    return { unref() {} };
  };
  Date.now = () => real.now() + ahead;
  try {
    const api: any = registerGeminiProductionRoutes({ get: add('GET'), post: add('POST') } as any, {
      dataDir: path.join(dir, 'data'),
      port: 1,
      readDocumentaries: () => [{ id: 'doc-x', title: 'Doc X', clips: [clip], references: [] }],
      resolveDocFolder: () => folder,
      enqueueGeminiOrder: () => {},
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => '/usr/bin/true',
      closeIdleFlowChrome: true,
    } as any);
    const call = async (route: string, body: any = {}, query: any = {}) => {
      let out: any;
      const res: any = { status: () => res, json: (j: any) => ((out = j), res) };
      await routes.get(route)({ body, query, headers: {} }, res);
      return out;
    };
    await call('POST /api/gemini-prod/engine', { docId: 'doc-x', engine: 'FLOW_AUTO' });
    await call('POST /api/gemini-prod/start', { docId: 'doc-x', scope: 'clips', review: false });
    for (let i = 0; i < 300 && api.anyRunning(); i++) await new Promise((r) => setTimeout(r, 100));
    const st = await call('GET /api/gemini-prod/status', {}, { docId: 'doc-x' });
    assert.equal(st.phase, 'error');
    assert.match(st.lastError, /CAPTCHA/);
    assert.ok(said.some((l) => /\[FlowChrome\].*parada por CAPTCHA.*abierta y delante/.test(l)));

    pid = await driver.dedicatedFlowChromePid();
    assert.ok(pid > 0);
    const minutes = async (n: number) => {
      for (let m = 0; m < n && alive(pid); m += 2.5) {
        ahead += 2.5 * 60_000;
        await tick();
      }
    };
    await minutes(40);
    assert.ok(alive(pid), 'se cerró con la verificación pendiente');
    ahead += 12 * 60 * 60_000; // nobody came in half a day: then it closes
    await minutes(180); // half an hour, unless a very busy Mac takes too long to answer and the count starts again
    assert.ok(!alive(pid));
    assert.ok(orders().includes('Browser.close'));
  } finally {
    globalThis.setInterval = real.setInterval;
    Date.now = real.now;
    console.log = real.log;
    if (pid && alive(pid)) process.kill(pid);
  }
});

test('one that dies as it opens is tried once more', { skip: !canRun }, async () => {
  plan({ dieFirst: true });
  const r = await driver.launchDedicatedFlowChrome();
  assert.equal(r.ok, true);
  assert.equal(starts(), 2);
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
});

test('sent to sign in: that tab is the one looked at, not a new one', { skip: !canRun }, async () => {
  plan({ pageAfterMs: 800, url: 'https://accounts.google.com/v3/signin' });
  const d = await driver.FlowCdpDriver.open(dir);
  assert.match((await d.attachToFlowTab()).url, /accounts\.google\.com/);
  assert.ok(!orders().includes('Target.createTarget'));
  assert.match(whyFlowChromeStays({ ...(await driver.lookAtFlowChrome()), frontPid: 1 }, process.pid), /no es de Flow/);
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
});

test('another Chrome on that port, with another profile, is never closed', { skip: !canRun }, async () => {
  const theirs = path.join(dir, 'el del dueño');
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, 'plan.json'), '{}');
  const p = spawn(process.execPath, [path.join(dir, 'fake.mjs'), `--remote-debugging-port=${port}`, `--user-data-dir=${theirs}`], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(await driver.dedicatedFlowChromePid(), 0);
    assert.equal((await driver.lookAtFlowChrome()).pid, 0);
    assert.equal((await driver.closeDedicatedFlowChrome(() => true)).closed, false);
    assert.ok(alive(p.pid!));
    assert.ok(!fs.existsSync(path.join(theirs, 'orders.txt')));
  } finally {
    p.kill();
  }
});

test('8-min auto-close NEVER closes Flow Chrome during active generation, download, long polling, or external CDP client', async () => {
  // 1. Active generation (busy / flowChromeActiveOps > 0) for 25 min, then closes 8 min after finishing
  const gen = clockwork({ busy: 'hay una orden o espera activa en Flow' });
  await gen.minute(25);
  assert.equal(gen.st.closed, 0, 'never close while generation/op is active');
  gen.st.busy = '';
  await gen.minute(8);
  assert.equal(gen.st.closed, 0);
  await gen.minute(1);
  assert.equal(gen.st.closed, 1);

  // 2. Active download (downloads > 0) for 25 min, then closes 8 min after download completes
  const dl = clockwork();
  dl.st.seen = { ...quiet, downloads: 1 };
  await dl.minute(25);
  assert.equal(dl.st.closed, 0, 'never close while a download is in progress');
  dl.st.seen = { ...quiet, downloads: 0 };
  await dl.minute(8);
  assert.equal(dl.st.closed, 0);
  await dl.minute(1);
  assert.equal(dl.st.closed, 1);

  // 3. Long polling wait refreshing lastUsedAt every 4 min for 25 min, then closes 8 min after polling stops
  const poll = clockwork();
  for (let m = 1; m <= 25; m++) {
    await poll.minute(1);
    if (m % 4 === 0) poll.st.lastUsed = poll.st.at;
  }
  assert.equal(poll.st.closed, 0, 'never close while long polling refreshes lastUsedAt');
  // Last refresh occurred at t(24); at m=25 it has been 1 min idle -> +6 min = 7 min (still open), +1 min = 8 min (closes)
  await poll.minute(6);
  assert.equal(poll.st.closed, 0);
  await poll.minute(1);
  assert.equal(poll.st.closed, 1);

  // 4. External CDP client connected (e.g. Video 36 / MCP) for 25 min, then closes 8 min after disconnect
  const ext = clockwork();
  ext.st.seen = { ...quiet, clients: [900, 12345] };
  await ext.minute(25);
  assert.equal(ext.st.closed, 0, 'never close while another CDP client is connected');
  ext.st.seen = { ...quiet, clients: [900] };
  await ext.minute(8);
  assert.equal(ext.st.closed, 0);
  await ext.minute(1);
  assert.equal(ext.st.closed, 1);
});

test('flowCdpDriver refreshes flowChromeLastUsedAt during CDP/sendPromptAndWait and resets flowChromeActiveOps to 0', { skip: !canRun }, async () => {
  plan({ box: true });
  const d = await driver.FlowCdpDriver.open(dir);
  await d.attachToFlowTab();
  const before = driver.flowChromeLastUsedAt();
  assert.equal(driver.flowChromeActiveOps(), 0);
  await new Promise((r) => setTimeout(r, 20));
  const res = await d.sendPromptAndWait('una orden', { shouldStop: () => true });
  assert.equal(res.ok, false);
  assert.equal(driver.flowChromeActiveOps(), 0, 'active op counter must reset even when stopped');
  assert.ok(driver.flowChromeLastUsedAt() > before, 'sendPromptAndWait/CDP activity must refresh flowChromeLastUsedAt');

  const beforeTouch = driver.flowChromeLastUsedAt();
  await new Promise((r) => setTimeout(r, 10));
  driver.touchFlowChromeActivity();
  assert.ok(driver.flowChromeLastUsedAt() > beforeTouch);

  // Wait helper must also track active ops cleanly and exit 0 on stop
  assert.equal((await d.waitForDownloadedFile('Clip_1', dir, new Set(), { shouldStop: () => true })).ok, false);
  assert.equal(driver.flowChromeActiveOps(), 0);

  // geminiProduction.ts keeper checks flowChromeActiveOps()
  const prodSrc = fs.readFileSync(path.join(root, 'server/geminiProduction.ts'), 'utf8');
  assert.ok(prodSrc.includes('flowChromeActiveOps() > 0'));
  assert.deepEqual(await driver.closeDedicatedFlowChrome(() => true), { closed: true });
});
