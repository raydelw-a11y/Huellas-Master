// Focused unit tests for keeping the dedicated Flow Chrome hidden behind the user's screen on macOS
// (including multi-monitor setups) unless explicitly opened interactively or shown for login / CAPTCHA.
// Uses a fake Chrome process on an ephemeral port — NEVER touches real :9223 or the user's Chrome.
// Run: npx tsx --test tests/flowChromeKeepBehind.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const canRun = process.platform === 'darwin' && fs.existsSync(path.join(root, 'node_modules', 'ws'));

let dir = '';
let profile = '';
let port = 0;
let driver: typeof import('../server/flowCdpDriver');
let prod: typeof import('../server/geminiProduction');

const FAKE = `
import http from 'node:http';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(${JSON.stringify(path.join(root, 'package.json'))})('ws');
const arg = (n) => (process.argv.find((a) => a.startsWith('--' + n + '=')) || '').slice(n.length + 3);
const port = Number(arg('remote-debugging-port'));
const pages = () => [{ targetId: 'T1', id: 'T1', type: 'page', url: 'https://flow.google.com/', title: 'Flow' }];
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/json/version') return res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/' + process.pid }));
  res.end(JSON.stringify(pages()));
});
new WebSocketServer({ server }).on('connection', (ws) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    const say = (result) => ws.send(JSON.stringify({ id: m.id, result }));
    if (m.method === 'Target.getTargets') return say({ targetInfos: pages() });
    if (m.method === 'Browser.close') return setTimeout(() => process.exit(0), 30);
    say({});
  });
});
server.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 120000);
`;

before(async () => {
  if (!canRun) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-keep-behind-'));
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
  prod = await import('../server/geminiProduction');
  assert.equal(driver.FLOW_DEDICATED_CDP_PORT, port);
  assert.notEqual(port, 9223);
});

after(async () => {
  if (!canRun) return;
  driver.__setFlowChromeMacUiHooksForTest(null);
  const pid = await driver.dedicatedFlowChromePid();
  if (pid) {
    try {
      process.kill(pid);
    } catch {}
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('JXA AppKit scripts use performSelector hide/unhide by PID and never tell application "Google Chrome"', async () => {
  const mod = driver || (await import('../server/flowCdpDriver'));

  const hideJs = mod.buildHideAppByPidJxa(59441);
  assert.match(hideJs, /ObjC\.import\('AppKit'\)/);
  assert.match(hideJs, /ObjC\.import\('Foundation'\)/);
  assert.match(hideJs, /runningApplicationWithProcessIdentifier\(59441\)/);
  assert.match(hideJs, /performSelector\(\$\.NSSelectorFromString\('hide'\)\)/);
  assert.ok(!/\.hide\s*\(/.test(hideJs), 'direct a.hide() fails in JXA');
  assert.ok(!/tell application/i.test(hideJs));

  const showJs = mod.buildShowAppByPidJxa(59441);
  assert.match(showJs, /ObjC\.import\('AppKit'\)/);
  assert.match(showJs, /ObjC\.import\('Foundation'\)/);
  assert.match(showJs, /runningApplicationWithProcessIdentifier\(59441\)/);
  assert.match(showJs, /performSelector\(\$\.NSSelectorFromString\('unhide'\)\)/);
  assert.match(showJs, /activateWithOptions\(3\)/);
  assert.ok(
    showJs.indexOf("NSSelectorFromString('unhide')") < showJs.indexOf('activateWithOptions(3)'),
    'unhide must run before activateWithOptions(3)'
  );
  assert.ok(!/\.unhide\s*\(/.test(showJs), 'direct a.unhide() fails in JXA');
  assert.ok(!/tell application/i.test(showJs));

  assert.equal(mod.buildHideAppByPidJxa(0), '');
  assert.equal(mod.buildShowAppByPidJxa(-7), '');
  assert.equal(mod.buildBringToFrontJxa(NaN), '');
  assert.equal(mod.buildIsAppHiddenByPidJxa(0), '');

  if (process.platform === 'darwin') {
    // Syntax & runtime verification on a nonexistent PID (touches zero real windows).
    const hideOut = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mod.buildHideAppByPidJxa(9999999)], {
      encoding: 'utf8',
    });
    const showOut = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mod.buildShowAppByPidJxa(9999999)], {
      encoding: 'utf8',
    });
    assert.equal(hideOut.trim(), '');
    assert.equal(showOut.trim(), '');
  }
});

test('source guards: flowCdpDriver never uses AppleScript tell application or a.hide(), and UI button sends interactive: true', () => {
  const driverSrc = fs.readFileSync(path.join(root, 'server/flowCdpDriver.ts'), 'utf8');
  const driverCode = driverSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.ok(!/tell application/i.test(driverCode), 'never use AppleScript tell application');
  assert.ok(!/\ba\.hide\s*\(/.test(driverCode), 'never call a.hide() directly in JXA');
  assert.ok(!/\ba\.unhide\s*\(/.test(driverCode), 'never call a.unhide() directly in JXA');
  assert.ok(driverCode.includes("NSSelectorFromString('hide')"));
  assert.ok(driverCode.includes("NSSelectorFromString('unhide')"));
  assert.ok(driverCode.includes('buildDedicatedFlowChromeSpawnSpec('));

  const panelSrc = fs.readFileSync(path.join(root, 'src/components/GeminiProductionPanel.tsx'), 'utf8');
  const launchIdx = panelSrc.indexOf('/api/gemini-prod/flow-chrome/launch');
  assert.ok(launchIdx > 0, 'manual button calls /api/gemini-prod/flow-chrome/launch');
  const snippet = panelSrc.slice(launchIdx, launchIdx + 260);
  assert.match(snippet, /interactive:\s*true/, 'manual UI button must send interactive: true');
});

test('launchDedicatedFlowChrome with keepBehind: true hides PID on open, restores front app, and handles multi-monitor re-show', { skip: !canRun }, async () => {
  const events: string[] = [];
  let hidden = false;
  let frontPid = 4242;
  let flowPidRef = 0;

  driver.__setFlowChromeMacUiHooksForTest({
    platform: () => 'darwin',
    frontAppPid: async () => frontPid,
    hidePid: async (pid) => {
      flowPidRef = pid;
      events.push(`hide:${pid}`);
      hidden = true;
    },
    showPid: async (pid) => {
      events.push(`show:${pid}`);
      hidden = false;
    },
    bringToFront: async (pid) => {
      events.push(`front:${pid}`);
      frontPid = pid;
    },
    isHiddenPid: async () => hidden,
    tickMs: 60,
  });

  try {
    const res = await driver.launchDedicatedFlowChrome('https://flow.google.com/', { keepBehind: true });
    assert.equal(res.ok, true);
    assert.equal(res.alreadyRunning, false);
    assert.ok(flowPidRef > 0, 'hidePid must have received the dedicated Flow Chrome PID immediately on open');
    assert.ok(events.includes(`hide:${flowPidRef}`), `expected immediate hide:${flowPidRef}, got ${events.join(', ')}`);

    // Simulate multi-monitor: Chrome finishes mapping a visible window without becoming frontmost.
    hidden = false;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hidden, true, 'multi-monitor visible window should be re-hidden');
    assert.ok(!events.includes(`front:4242`), 'should not yank focus if another app already has focus');

    // Now simulate Chrome stealing focus: hide + giveFrontBack(4242) must run.
    frontPid = flowPidRef;
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(events.includes('front:4242'), `expected front:4242 when Flow stole focus, got ${events.join(', ')}`);

    // Calling showDedicatedFlowChrome() must unhide+activate and cancel further background hiding.
    const hidesBeforeShow = events.filter((e) => e === `hide:${flowPidRef}`).length;
    await driver.showDedicatedFlowChrome();
    assert.equal(hidden, false);
    assert.ok(events.includes(`show:${flowPidRef}`), `expected show:${flowPidRef}`);
    frontPid = flowPidRef;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      events.filter((e) => e === `hide:${flowPidRef}`).length,
      hidesBeforeShow,
      'showDedicatedFlowChrome must stop giveFrontBack from re-hiding the window'
    );
  } finally {
    driver.__setFlowChromeMacUiHooksForTest(null);
    await driver.closeDedicatedFlowChrome(() => true);
  }
});

test('FlowCdpDriver.open(..., { keepBehind: true }) hides Flow Chrome on auto-launch; keepBehind: false does not hide', { skip: !canRun }, async () => {
  const hiddenPids: number[] = [];
  driver.__setFlowChromeMacUiHooksForTest({
    platform: () => 'darwin',
    frontAppPid: async () => 5555,
    hidePid: async (pid) => void hiddenPids.push(pid),
    showPid: async () => {},
    bringToFront: async () => {},
    isHiddenPid: async () => true,
    tickMs: 25,
  });

  try {
    const d = await driver.FlowCdpDriver.open(dir, { keepBehind: true });
    const pid = await driver.dedicatedFlowChromePid();
    assert.ok(pid > 0);
    assert.ok(hiddenPids.includes(pid), 'FlowCdpDriver.open with keepBehind: true must hide newly launched Flow Chrome');
    d.close(true);
    await driver.closeDedicatedFlowChrome(() => true);

    hiddenPids.length = 0;
    const r = await driver.launchDedicatedFlowChrome('https://flow.google.com/', { keepBehind: false });
    assert.equal(r.ok, true);
    assert.deepEqual(hiddenPids, [], 'keepBehind: false must never hide Flow Chrome');
  } finally {
    driver.__setFlowChromeMacUiHooksForTest(null);
    await driver.closeDedicatedFlowChrome(() => true);
  }
});

test('POST /api/gemini-prod/flow-chrome/launch defaults to keepBehind: true and respects interactive: true', { skip: !canRun }, async () => {
  const events: string[] = [];
  driver.__setFlowChromeMacUiHooksForTest({
    platform: () => 'darwin',
    frontAppPid: async () => 7777,
    hidePid: async (pid) => void events.push(`hide:${pid}`),
    showPid: async (pid) => void events.push(`show:${pid}`),
    bringToFront: async (pid) => void events.push(`front:${pid}`),
    isHiddenPid: async () => true,
    tickMs: 25,
  });

  const routes = new Map<string, any>();
  const add = (method: string) => (url: string, handler: any) => void routes.set(`${method} ${url}`, handler);
  prod.registerGeminiProductionRoutes({ get: add('GET'), post: add('POST') } as any, {
    dataDir: path.join(dir, 'data-route'),
    port: 1,
    readDocumentaries: () => [],
    resolveDocFolder: () => '',
    enqueueGeminiOrder: () => {},
    dropGeminiOrder: () => {},
    extensionSeenAgoMs: () => 0,
    ffmpegPath: () => '/usr/bin/true',
    closeIdleFlowChrome: false,
  } as any);

  const postLaunch = async (body: Record<string, unknown>) => {
    let statusCode = 200;
    let payload: any;
    const res: any = {
      status: (c: number) => ((statusCode = c), res),
      json: (j: any) => ((payload = j), res),
    };
    await routes.get('POST /api/gemini-prod/flow-chrome/launch')({ body, query: {}, headers: {} }, res);
    return { statusCode, payload };
  };

  try {
    // 1. Default (no `interactive` flag) => keepBehind: true => hides newly opened Flow Chrome.
    const r1 = await postLaunch({ docId: 'doc-test' });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.payload.ok, true);
    assert.equal(r1.payload.keepBehind, true);
    const pid1 = await driver.dedicatedFlowChromePid();
    assert.ok(events.includes(`hide:${pid1}`), `default launch must hide PID ${pid1}; got ${events.join(', ')}`);
    assert.ok(!events.some((e) => e.startsWith('show:')), 'default launch must not call showDedicatedFlowChrome');

    // 2. While already running & hidden, human clicks button (`interactive: true`) => unhides & activates.
    events.length = 0;
    const r2 = await postLaunch({ docId: 'doc-test', interactive: true });
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.payload.ok, true);
    assert.equal(r2.payload.alreadyRunning, true);
    assert.equal(r2.payload.keepBehind, false);
    assert.ok(events.includes(`show:${pid1}`), `interactive: true on running hidden Chrome must show PID ${pid1}`);
    assert.ok(!events.some((e) => e.startsWith('hide:')), 'interactive: true must never hide Chrome');

    // 3. Fresh launch with `interactive: true` => does NOT hide, DOES show.
    await driver.closeDedicatedFlowChrome(() => true);
    events.length = 0;
    const r3 = await postLaunch({ docId: 'doc-test', interactive: true });
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.payload.ok, true);
    assert.equal(r3.payload.alreadyRunning, false);
    assert.equal(r3.payload.keepBehind, false);
    const pid3 = await driver.dedicatedFlowChromePid();
    assert.ok(events.includes(`show:${pid3}`), `interactive: true fresh launch must show PID ${pid3}`);
    assert.ok(!events.some((e) => e.startsWith('hide:')), 'interactive: true fresh launch must never hide');

    // 4. Explicit `interactive: false` fresh launch => behaves like default (keepBehind: true).
    await driver.closeDedicatedFlowChrome(() => true);
    events.length = 0;
    const r4 = await postLaunch({ docId: 'doc-test', interactive: false });
    assert.equal(r4.statusCode, 200);
    assert.equal(r4.payload.ok, true);
    assert.equal(r4.payload.keepBehind, true);
    const pid4 = await driver.dedicatedFlowChromePid();
    assert.ok(events.includes(`hide:${pid4}`), `interactive: false must hide PID ${pid4}`);
  } finally {
    driver.__setFlowChromeMacUiHooksForTest(null);
    await driver.closeDedicatedFlowChrome(() => true);
  }
});

test('escenarios reales: (a) Antigravity al frente (10:06 AM) y (b) Chrome principal de Raydel al frente (09:45 AM)', { skip: !canRun }, async () => {
  const scenarios = [
    { name: 'Antigravity al frente (10:06 AM)', ownerFrontPid: 71800 },
    { name: 'Chrome principal de Raydel al frente (09:45 AM)', ownerFrontPid: 7956 },
  ];

  for (const sc of scenarios) {
    const events: string[] = [];
    let hidden = false;
    let frontPid = sc.ownerFrontPid;
    let flowPid = 0;

    driver.__setFlowChromeMacUiHooksForTest({
      platform: () => 'darwin',
      frontAppPid: async () => frontPid,
      hidePid: async (pid) => {
        flowPid = pid;
        events.push(`hide:${pid}`);
        hidden = true;
      },
      showPid: async (pid) => {
        events.push(`show:${pid}`);
        hidden = false;
      },
      bringToFront: async (pid) => {
        events.push(`front:${pid}`);
        frontPid = pid;
      },
      isHiddenPid: async () => hidden,
      tickMs: 60,
    });

    try {
      const r = await driver.launchDedicatedFlowChrome('https://flow.google.com/', { keepBehind: true });
      assert.equal(r.ok, true, sc.name);
      assert.ok(flowPid > 0 && flowPid !== sc.ownerFrontPid, sc.name);
      assert.ok(events.includes(`hide:${flowPid}`), `${sc.name}: debe ocultar solo el PID de Flow Chrome`);
      assert.ok(!events.includes(`hide:${sc.ownerFrontPid}`), `${sc.name}: jamás debe ocultar la app de Raydel`);

      // Si Flow Chrome llegó a tomar el foco, devuelve el foco exactamente a la app que tenía Raydel al frente.
      frontPid = flowPid;
      await new Promise((r2) => setTimeout(r2, 150));
      assert.equal(frontPid, sc.ownerFrontPid, `${sc.name}: debe devolver foco a ${sc.ownerFrontPid}`);
      assert.ok(events.includes(`front:${sc.ownerFrontPid}`), `${sc.name}: bringToFront(${sc.ownerFrontPid})`);
    } finally {
      driver.__setFlowChromeMacUiHooksForTest(null);
      await driver.closeDedicatedFlowChrome(() => true);
    }
  }
});
