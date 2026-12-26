// Stage 975 (video / documentary reviews: shortrev- and docrev-) reports errors, rate limits, closed tabs and
// frozen/silent tabs to the server right away instead of hanging 20–24 minutes (12/26/2026).
// Runs the real slices of chrome-extension/background.js inside vm with a fake Chrome/clock; no browser or live server.
// Run: npx tsx --test tests/geminiReviewOrderFail975.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const extensionFile = (name: string) => fs.readFileSync(path.join(HERE, '..', 'chrome-extension', name), 'utf8');
/** The text of a file between two marks, each of them there exactly once. */
function piece(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `una sola vez: ${from}`);
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `falta: ${to}`);
  return source.slice(start, end);
}

const BACKGROUND = extensionFile('background.js');
const CONTENT = extensionFile('gemini-content.js');
const SEC = 1000;
const MIN = 60 * SEC;

function harness() {
  const st = {
    at: Date.parse('2026-12-26T15:00:00Z'),
    tabs: new Map<number, { id: number; url: string; active: boolean }>(),
    storage: {} as Record<string, any>,
    posted: [] as Array<{ url: string; body: any }>,
    log: [] as Array<{ event: string; data: any }>,
    sleepGate: null as null | (() => Promise<void>),
  };
  const messageListeners: Array<(m: any, sender: any, sendResponse: (r: any) => void) => any> = [];
  const chrome: any = {
    tabs: {
      get: async (id: number) => {
        const t = st.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return { ...t };
      },
    },
    storage: {
      local: {
        get: async (k: any) => {
          const keys = k === null ? Object.keys(st.storage) : [k].flat();
          return Object.fromEntries(keys.filter((x: string) => x in st.storage).map((x: string) => [x, structuredClone(st.storage[x])]));
        },
        getKeys: async () => Object.keys(st.storage),
        set: async (o: any) => void Object.assign(st.storage, JSON.parse(JSON.stringify(o))),
        remove: async (k: any) => void [k].flat().forEach((x: string) => delete st.storage[x]),
      },
    },
    runtime: {
      onMessage: { addListener: (fn: any) => void messageListeners.push(fn) },
    },
  };
  class Clock extends Date {
    static now() {
      return st.at;
    }
  }
  const context = vm.createContext({
    chrome,
    console,
    Date: Clock,
    setInterval: () => 0,
    clearInterval: () => {},
    sleep: async () => {
      if (st.sleepGate) await st.sleepGate();
      await new Promise((r) => setImmediate(r));
    },
    fetch: async (url: string, init: any = {}) => {
      st.posted.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    huellasDebugLog: (event: string, data: any) => void st.log.push({ event, data }),
  });

  const messageBranches = piece(
    BACKGROUND,
    "  if (message.type === 'GEMINI_ORDER_FAILED' && sender?.tab?.id) {",
    "  if (message.type === 'GEMINI_ORDER_TAB_FRONT' && sender?.tab?.id) {"
  );
  const closedAndSilent = piece(
    BACKGROUND,
    'async function huellasFailRemoteOrderOfClosedTab(closedTabId) {',
    'setInterval(() => {\n  void huellasCheckSilentOrderTabs().catch(() => {});'
  );
  const forwarder = piece(
    BACKGROUND,
    'async function forwardRemoteStageResultIfAny(message, sender) {',
    'async function inspectGeminiTabLatestResponse(tabId) {'
  );

  vm.runInContext(
    `${forwarder}\n${closedAndSilent}\n` +
      `chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {\n${messageBranches}\n  return false;\n});\n` +
      `globalThis.api = { closed: huellasFailRemoteOrderOfClosedTab, checkSilent: huellasCheckSilentOrderTabs };`,
    context
  );
  const code = context as any;

  const markRemote = (tabId: number, commandId: string, stageNumber: number, docId = '') => {
    st.tabs.set(tabId, { id: tabId, url: `https://gemini.google.com/app/chat-${tabId}`, active: false });
    st.storage[`huellasRemoteStage_${tabId}`] = {
      commandId,
      docId,
      stageNumber,
      isDeepResearch: false,
      replacesDeletedChat: false,
      startedAt: st.at,
    };
  };

  const sendFromTab = (tabId: number, message: any): Promise<any> =>
    new Promise((resolve) => {
      const tab = st.tabs.get(tabId) || { id: tabId, url: 'https://gemini.google.com/app', active: false };
      let asyncReply = false;
      for (const fn of messageListeners) {
        const ret = fn(message, { tab: { ...tab } }, (resp: any) => resolve(resp === undefined ? undefined : structuredClone(resp)));
        if (ret === true) asyncReply = true;
      }
      if (!asyncReply) resolve(undefined);
    });

  return {
    st,
    markRemote,
    sendFromTab,
    closed: (tabId: number): Promise<void> => code.api.closed(tabId),
    checkSilent: (): Promise<void> => code.api.checkSilent(),
  };
}

test('GEMINI_ORDER_FAILED reports stage 975 (shortrev- and docrev-) right away', async () => {
  for (const commandId of ['shortrev-viral-1', 'docrev-chunk-3']) {
    const h = harness();
    h.markRemote(201, commandId, 975);
    const res = await h.sendFromTab(201, {
      type: 'GEMINI_ORDER_FAILED',
      stageNumber: 975,
      error: '⛔ No se pudieron adjuntar los archivos en Gemini Web (la subida no terminó).',
      heliumTried: true,
    });
    assert.deepEqual(res, { ok: true });
    assert.equal(h.st.posted.length, 1);
    assert.equal(h.st.posted[0].url, 'http://localhost:4200/api/gemini-web/remote-stage-result');
    assert.equal(h.st.posted[0].body.remoteCommandId, commandId);
    assert.equal(h.st.posted[0].body.stageNumber, 975);
    assert.equal(h.st.posted[0].body.failed, true);
    assert.equal(h.st.posted[0].body.heliumTried, true);
    assert.match(h.st.posted[0].body.error, /No se pudieron adjuntar/);
    assert.equal('huellasRemoteStage_201' in h.st.storage, false, 'consume el marcador remoto');
  }
});

test('GEMINI_ORDER_FAILED skips stage 975 if another order replaced it meanwhile, and ignores other stages', async () => {
  const h = harness();
  h.markRemote(202, 'shortrev-old', 975);
  h.st.sleepGate = async () => {
    h.st.storage.huellasRemoteStage_202.commandId = 'shortrev-new';
  };
  const replaced = await h.sendFromTab(202, { type: 'GEMINI_ORDER_FAILED', stageNumber: 975, error: 'fallo viejo' });
  assert.deepEqual(replaced, { ok: false, skipped: true });
  assert.equal(h.st.posted.length, 0);
  assert.equal(h.st.storage.huellasRemoteStage_202.commandId, 'shortrev-new');

  h.st.sleepGate = null;
  h.markRemote(203, 'stage5-order', 5, 'doc-1');
  const stage5 = await h.sendFromTab(203, { type: 'GEMINI_ORDER_FAILED', stageNumber: 5, error: 'error' });
  assert.deepEqual(stage5, { ok: false, skipped: true });
  assert.equal(h.st.posted.length, 0);
});

test('GEMINI_RATE_LIMITED reports stage 975 as rateLimited and prevents duplicate GEMINI_ORDER_FAILED', async () => {
  const h = harness();
  h.markRemote(204, 'docrev-chunk-7', 975);
  let releaseOrderFailedSleep!: () => void;
  h.st.sleepGate = () => new Promise<void>((r) => { releaseOrderFailedSleep = r; });

  // gemini-content.js sends GEMINI_RATE_LIMITED right before reportStatus('ERROR') (which sends GEMINI_ORDER_FAILED)
  const failedPromise = h.sendFromTab(204, { type: 'GEMINI_ORDER_FAILED', stageNumber: 975, error: 'límite de uso' });
  const rateRes = await h.sendFromTab(204, { type: 'GEMINI_RATE_LIMITED', stageNumber: 975 });
  releaseOrderFailedSleep();
  const failedRes = await failedPromise;

  assert.deepEqual(rateRes, { ok: true });
  assert.deepEqual(failedRes, { ok: false, skipped: true });
  assert.equal(h.st.posted.length, 1);
  assert.equal(h.st.posted[0].body.remoteCommandId, 'docrev-chunk-7');
  assert.equal(h.st.posted[0].body.stageNumber, 975);
  assert.equal(h.st.posted[0].body.rateLimited, true);
  assert.equal(h.st.posted[0].body.failed, undefined);
  assert.equal('huellasRemoteStage_204' in h.st.storage, false);

  h.st.sleepGate = null;
  h.markRemote(205, 'stage5-order', 5, 'doc-1');
  const stage5 = await h.sendFromTab(205, { type: 'GEMINI_RATE_LIMITED', stageNumber: 5 });
  assert.deepEqual(stage5, { ok: false, skipped: true, stageNumber: 5 });
  assert.equal(h.st.posted.length, 1);
});

test('closing a stage 975 review tab reports failure immediately; non-matching stages stay ignored', async () => {
  const h = harness();
  h.markRemote(206, 'shortrev-closed', 975);
  await h.closed(206);
  assert.equal(h.st.posted.length, 1);
  assert.equal(h.st.posted[0].url, 'http://localhost:4200/api/gemini-web/remote-stage-result');
  assert.equal(h.st.posted[0].body.remoteCommandId, 'shortrev-closed');
  assert.equal(h.st.posted[0].body.stageNumber, 975);
  assert.equal(h.st.posted[0].body.failed, true);
  assert.match(h.st.posted[0].body.error, /cerró la pestaña/);
  assert.equal('huellasRemoteStage_206' in h.st.storage, false);

  h.markRemote(207, 'stage5-closed', 5, 'doc-1');
  await h.closed(207);
  assert.equal(h.st.posted.length, 1);
  assert.equal('huellasRemoteStage_207' in h.st.storage, false);
});

test('silent-tab watchdog never kills an active 10-min stage 975 review, and fails a truly frozen tab at >150 s', async () => {
  const h = harness();
  h.markRemote(208, 'docrev-long-video', 975);
  h.markRemote(209, 'stage5-silent', 5, 'doc-1');

  // 10 minutes of an active 5-min video review with worst-case 1/min hidden-tab keep-alives: never killed
  for (let m = 0; m < 10; m++) {
    h.st.at += 30 * SEC;
    await h.checkSilent();
    h.st.at += 30 * SEC;
    await h.sendFromTab(208, { type: 'HUELLAS_KEEPALIVE' });
    await h.checkSilent();
  }
  assert.equal(h.st.posted.length, 0, 'el keep-alive mantiene viva la revisión durante toda la espera');

  // Tab freezes: still within grace at 140 s
  h.st.at += 140 * SEC;
  await h.checkSilent();
  assert.equal(h.st.posted.length, 0, 'antes de 150 s no corta');

  // Past 150 s: stage 975 fails immediately; stage 5 is still untouched
  h.st.at += 15 * SEC;
  await h.checkSilent();
  assert.equal(h.st.posted.length, 1);
  assert.equal(h.st.posted[0].body.remoteCommandId, 'docrev-long-video');
  assert.equal(h.st.posted[0].body.stageNumber, 975);
  assert.equal(h.st.posted[0].body.failed, true);
  assert.match(h.st.posted[0].body.error, /no dio señales en 155 s/);
  assert.equal('huellasRemoteStage_208' in h.st.storage, false);
  assert.equal('huellasRemoteStage_209' in h.st.storage, true);
});

test('safety invariant: gemini-content.js sends HUELLAS_KEEPALIVE every 15 s and parallelNewTab starts background ticks', () => {
  assert.match(
    CONTENT,
    /__HUELLAS_GEMINI_KEEPALIVE_TIMER__\s*=\s*setInterval\(\(\)\s*=>\s*\{[\s\S]*?type:\s*'HUELLAS_KEEPALIVE'[\s\S]*?\},\s*15000\)/,
    'el watchdog de 150 s depende de que gemini-content.js mande HUELLAS_KEEPALIVE cada 15 s'
  );
  assert.match(
    BACKGROUND,
    /if\s*\(finalCmd\.parallelNewTab\)\s*huellasStartGeminiTicks\(tabId\)/,
    'las pestañas en segundo plano de etapa 975 reciben HUELLAS_TICK para no quedar congeladas por Chrome'
  );
});
