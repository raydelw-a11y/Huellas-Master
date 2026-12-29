// Isolation of parallel stage 980 (SHORT_SCRIPT_REVIEW / standaloneNewChat) and per-commandId remote routing (12/28/2026).
// Runs real code slices from chrome-extension/background.js and chrome-extension/gemini-content.js inside vm.
// Run: npx tsx --test tests/geminiStage980ParallelIsolation.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const extensionFile = (name: string) => fs.readFileSync(path.join(HERE, '..', 'chrome-extension', name), 'utf8');

function piece(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `una sola vez: ${from}`);
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `falta: ${to}`);
  return source.slice(start, end);
}

const BACKGROUND = extensionFile('background.js');
const CONTENT = extensionFile('gemini-content.js');

function buildRoutingHarness() {
  const st = {
    at: Date.parse('2026-12-29T03:37:22Z'),
    nextTabId: 700,
    tabs: new Map<number, { id: number; windowId: number; url: string; active: boolean }>(),
    storage: {} as Record<string, any>,
    posted: [] as Array<{ url: string; body: any }>,
    sentToTab: [] as Array<{ tabId: number; msg: any }>,
    pingBusy: new Map<number, boolean | 'timeout'>(),
    serverDown: false,
  };

  const listeners: any[] = [];
  const chrome: any = {
    tabs: {
      query: async () => Array.from(st.tabs.values()).map((t) => ({ ...t })),
      get: async (id: number) => {
        const t = st.tabs.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        return { ...t };
      },
      update: async (id: number, props: any) => {
        const t = st.tabs.get(id);
        if (t && props.url) t.url = props.url;
        return t ? { ...t } : null;
      },
      sendMessage: async (tabId: number, msg: any) => {
        if (msg && msg.action === 'PING_GEMINI_BUSY') {
          const mode = st.pingBusy.get(tabId);
          if (mode === 'timeout') return new Promise(() => {});
          return { ok: true, busy: Boolean(mode) };
        }
        st.sentToTab.push({ tabId, msg });
        return { ok: true };
      },
    },
    scripting: {
      executeScript: async () => [{ result: false }],
    },
    storage: {
      local: {
        get: async (k: any) => {
          if (k === null) return structuredClone(st.storage);
          const keys = [k].flat();
          return Object.fromEntries(keys.filter((x: string) => x in st.storage).map((x: string) => [x, structuredClone(st.storage[x])]));
        },
        getKeys: async () => Object.keys(st.storage),
        set: async (o: any) => void Object.assign(st.storage, structuredClone(o)),
        remove: async (k: any) => void [k].flat().forEach((x: string) => delete st.storage[x]),
      },
    },
    runtime: {
      onMessage: { addListener: (fn: any) => void listeners.push(fn) },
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
    Map,
    Set,
    Promise,
    sleep: async () => {},
    fetch: async (url: string, init: any = {}) => {
      if (st.serverDown) throw new Error('ECONNREFUSED');
      st.posted.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    huellasDebugLog: () => {},
    activeExternalAskTabId: null,
    activeExternalAskMap: new Map(),
    huellasWorkWindow: { id: 10 },
    huellasTabsOutsideAppWindows: async (list: any[]) => list,
    filterOutExternalAskTabs: async (list: any[]) => list,
    getStandaloneImageWindowIds: async () => new Set(),
    getStandaloneImageTabIds: async () => new Set([500]),
    registerStandaloneImageTabId: async () => {},
    waitForGeminiTabLoadComplete: async () => {},
    resolveDesiredGeminiChatTarget: async () => ({ isDeepResearch: false, targetChatId: '' }),
    prePositionGeminiTabForOrder: async (_t: any, p: any) => p,
    huellasOpenWorkTab: async (url: string) => {
      const id = st.nextTabId++;
      const tab = { id, windowId: 10, url, active: false };
      st.tabs.set(id, tab);
      return { ...tab };
    },
    huellasForgetGeminiOrderOrigin: async () => {},
    huellasShowGeminiOrderTab: async () => {},
    huellasEnsureGeminiTabAwake: async () => ({}),
    ensureScriptInjected: async () => {},
    huellasStartGeminiTicks: () => {},
    huellasWorkTabUsed: () => {},
    huellasGeminiTickTabs: new Set(),
    huellasMarkWorkTabEnded: () => {},
    getHuellasBrowserProfilePresence: async () => ({ anchorWindowId: 1 }),
  });

  const busyAndAcquire = piece(
    BACKGROUND,
    'function isStandaloneCreateImageOrder(payload) {',
    '  // CASE B: Documentary chat calls'
  );
  const forwarder = piece(
    BACKGROUND,
    'async function forwardRemoteStageResultIfAny(message, sender) {',
    'async function inspectGeminiTabLatestResponse(tabId) {'
  );
  const closedAndSilent = piece(
    BACKGROUND,
    'async function huellasFailRemoteOrderOfClosedTab(closedTabId) {',
    'setInterval(() => {\n  void huellasCheckSilentOrderTabs().catch(() => {});'
  );
  const msgBranches = piece(
    BACKGROUND,
    "  if (message.type === 'GEMINI_ORDER_RETRYING' && sender?.tab?.id) {",
    "  if (message.type === 'GEMINI_ORDER_TAB_FRONT' && sender?.tab?.id) {"
  );

  // Close the CASE B tail cleanly so acquireGeminiTargetTabWithWindowPolicyInner falls back to opening a new work tab
  const caseBFallback = `
  for (const t of geminiTabs) {
    if (!(await isGeminiTabCurrentlyBusy(t))) {
      return { targetTab: t, finalPayload: payload, openedNewWindow: false, skipPrePosition: true };
    }
  }
  const created = await huellasOpenWorkTab('https://gemini.google.com/app');
  return { targetTab: created, finalPayload: payload, openedNewWindow: false, skipPrePosition: true };
}
`;

  vm.runInContext(
    `${busyAndAcquire}${caseBFallback}\n${forwarder}\n${closedAndSilent}\n` +
      `chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {\n${msgBranches}\n  return false;\n});\n` +
      `globalThis.api = {\n` +
      `  isStandaloneRemoteTextOrder,\n` +
      `  isGeminiTabCurrentlyBusy,\n` +
      `  acquire: acquireGeminiTargetTabWithWindowPolicy,\n` +
      `  forward: forwardRemoteStageResultIfAny,\n` +
      `  closed: huellasFailRemoteOrderOfClosedTab,\n` +
      `  checkSilent: huellasCheckSilentOrderTabs,\n` +
      `  reservedUntil: huellasGeminiTabReservedUntil,\n` +
      `};`,
    context
  );

  const sendMsg = (tabId: number, message: any) =>
    new Promise<any>((resolve) => {
      const tab = st.tabs.get(tabId) || { id: tabId, url: 'https://gemini.google.com/app', active: false };
      let asyncReply = false;
      for (const fn of listeners) {
        const ret = fn(message, { tab: { ...tab } }, (r: any) => resolve(r === undefined ? undefined : structuredClone(r)));
        if (ret === true) asyncReply = true;
      }
      if (!asyncReply) resolve(undefined);
    });

  return { st, api: (context as any).api, sendMsg };
}

test('3 concurrent stage 980 SHORT_SCRIPT_REVIEW (standaloneNewChat, remoteStage) orders open 3 distinct dedicated tabs and never collide', async () => {
  const { st, api } = buildRoutingHarness();
  // Seed one idle standalone tab (the exact condition that caused fo6/fo9/fo8 to pile onto one tab!)
  st.tabs.set(500, { id: 500, windowId: 10, url: 'https://gemini.google.com/app', active: false });

  const makeOrder = (id: string) => ({
    commandId: id,
    remoteCommandId: id,
    docId: 'doc-1',
    action: 'SEND_PROMPT',
    stageNumber: 980,
    taskType: 'SHORT_SCRIPT_REVIEW',
    standaloneNewChat: true,
    noNotebook: true,
    remoteStage: true,
  });

  const [r1, r2, r3] = await Promise.all([
    api.acquire(makeOrder('docask-fo6')),
    api.acquire(makeOrder('docask-fo9')),
    api.acquire(makeOrder('docask-fo8')),
  ]);

  const tabIds = [r1.targetTab.id, r2.targetTab.id, r3.targetTab.id];
  assert.equal(new Set(tabIds).size, 3, `expected 3 distinct tabs, got ${JSON.stringify(tabIds)}`);
  assert.equal(tabIds.includes(500), false, 'standalone remote text orders must NOT reuse existing standalone tab 500');
  for (const r of [r1, r2, r3]) {
    assert.equal(r.finalPayload.parallelNewTab, true);
    assert.equal(r.finalPayload.closeTabAfterAnswer, true);
    const pa = st.storage[`huellasParallelAnalysis_${r.targetTab.id}`];
    assert.ok(pa, `parallel reservation missing for tab ${r.targetTab.id}`);
    assert.equal(pa.closeAfterAnswer, true);
    assert.equal(pa.stageNumber, 980);
  }
});

test('serialized acquire + in-flight reservation prevents 2 concurrent non-parallel orders from picking the same idle tab', async () => {
  const { st, api } = buildRoutingHarness();
  st.tabs.set(501, { id: 501, windowId: 10, url: 'https://gemini.google.com/app/chat-doc', active: false });

  const o1 = { commandId: 'docask-1', stageNumber: 980, remoteStage: true, standaloneNewChat: false };
  const o2 = { commandId: 'docask-2', stageNumber: 980, remoteStage: true, standaloneNewChat: false };
  const [r1, r2] = await Promise.all([api.acquire(o1), api.acquire(o2)]);

  assert.equal(r1.targetTab.id, 501);
  assert.notEqual(r2.targetTab.id, 501, 'second concurrent order must NOT grab the tab reserved in-flight by the first');
});

test('isGeminiTabCurrentlyBusy stays true past 60 s (up to 15 min) for unanswered stage 980/975/992/970 even when PING times out', async () => {
  const { st, api } = buildRoutingHarness();
  st.tabs.set(601, { id: 601, windowId: 10, url: 'https://gemini.google.com/app/chat-fo6', active: false });
  st.pingBusy.set(601, 'timeout');
  st.storage.huellasRemoteStage_601 = {
    commandId: 'docask-fo6',
    tabId: 601,
    docId: 'doc-fo6',
    stageNumber: 980,
    startedAt: st.at - 120 * 1000, // 2 minutes ago (> old 60 s limit!)
  };

  assert.equal(await api.isGeminiTabCurrentlyBusy({ id: 601 }), true, 'must stay busy at 120 s while stage 980 is unanswered');

  // Past 15 min TTL, no longer held solely by stale marker
  st.storage.huellasRemoteStage_601.startedAt = st.at - 16 * 60 * 1000;
  assert.equal(await api.isGeminiTabCurrentlyBusy({ id: 601 }), false);
});

test('per-commandId routing prevents cross-delivery even if multiple remote orders share one tab, and rejects stale commandIds', async () => {
  const { st, api } = buildRoutingHarness();
  const tabId = 602;
  st.tabs.set(tabId, { id: tabId, windowId: 10, url: 'https://gemini.google.com/app/shared', active: false });

  // Simulate worst-case: 3 commands recorded on the same tab (fo6, fo9, fo8), with tabKey overwritten by fo8
  for (const id of ['docask-fo6', 'docask-fo9', 'docask-fo8']) {
    const info = { commandId: id, tabId, docId: `doc-${id}`, stageNumber: 980, startedAt: st.at };
    st.storage[`huellasRemoteStageCmd_${id}`] = info;
    st.storage[`huellasRemoteStage_${tabId}`] = info;
  }

  // fo6 finishes FIRST: MUST deliver to docask-fo6 (NEVER docask-fo8!) and keep fo9/fo8 intact!
  const outFo6 = await api.forward(
    { stageNumber: 980, remoteCommandId: 'docask-fo6', text: 'VEREDICTO ÉXODO ESPAÑOL' },
    { tab: { id: tabId, url: 'https://gemini.google.com/app/shared' } }
  );
  assert.equal(outFo6.saved, true);
  assert.equal(st.posted.length, 1);
  assert.equal(st.posted[0].body.remoteCommandId, 'docask-fo6');
  assert.equal(st.posted[0].body.text, 'VEREDICTO ÉXODO ESPAÑOL');
  assert.equal('huellasRemoteStageCmd_docask-fo6' in st.storage, false);
  assert.equal('huellasRemoteStageCmd_docask-fo9' in st.storage, true);
  assert.equal('huellasRemoteStageCmd_docask-fo8' in st.storage, true);
  assert.equal(st.storage[`huellasRemoteStage_${tabId}`].commandId, 'docask-fo8', 'tabKey belonging to fo8 must stay intact');

  // Stale/unknown commandId NEVER hijacks fo8!
  const stale = await api.forward(
    { stageNumber: 980, remoteCommandId: 'docask-fo6', text: 'DUPLICADO TARDE' },
    { tab: { id: tabId, url: 'https://gemini.google.com/app/shared' } }
  );
  assert.equal(stale.isRemote, false, 'already-consumed commandId must NEVER hijack fo8');
  assert.equal(st.posted.length, 1);

  // fo9 and fo8 each get their exact answer
  await api.forward({ stageNumber: 980, remoteCommandId: 'docask-fo9', text: 'VEREDICTO KRAKATOA' }, { tab: { id: tabId, url: 'https://gemini.google.com/app/shared' } });
  await api.forward({ stageNumber: 980, remoteCommandId: 'docask-fo8', text: 'VEREDICTO ATOCHA' }, { tab: { id: tabId, url: 'https://gemini.google.com/app/shared' } });
  assert.deepEqual(
    st.posted.map((p) => [p.body.remoteCommandId, p.body.text]),
    [
      ['docask-fo6', 'VEREDICTO ÉXODO ESPAÑOL'],
      ['docask-fo9', 'VEREDICTO KRAKATOA'],
      ['docask-fo8', 'VEREDICTO ATOCHA'],
    ]
  );
  assert.equal(`huellasRemoteStage_${tabId}` in st.storage, false, 'tabKey cleaned once fo8 finishes');
});

test('closing a tab with multiple per-commandId orders fails EVERY order on that tab exactly once', async () => {
  const { st, api } = buildRoutingHarness();
  const tabId = 603;
  st.storage.huellasRemoteStageCmd_docask_a = { commandId: 'docask_a', tabId, docId: 'd1', stageNumber: 980, startedAt: st.at };
  st.storage.huellasRemoteStageCmd_docask_b = { commandId: 'docask_b', tabId, docId: 'd2', stageNumber: 980, startedAt: st.at };
  st.storage[`huellasRemoteStage_${tabId}`] = { commandId: 'docask_b', tabId, docId: 'd2', stageNumber: 980, startedAt: st.at };

  await api.closed(tabId);
  assert.equal(st.posted.length, 2);
  assert.deepEqual(
    st.posted.map((p) => p.body.remoteCommandId).sort(),
    ['docask_a', 'docask_b']
  );
  assert.equal(st.posted.every((p) => p.body.failed === true), true);
  assert.equal('huellasRemoteStageCmd_docask_a' in st.storage, false);
  assert.equal('huellasRemoteStageCmd_docask_b' in st.storage, false);
  assert.equal(`huellasRemoteStage_${tabId}` in st.storage, false);
});

test('gemini-content.js attaches remoteCommandId on GEMINI_RESPONSE_READY, GEMINI_ORDER_FAILED, GEMINI_RATE_LIMITED, and GEMINI_ORDER_RETRYING', () => {
  assert.match(CONTENT, /function remoteCommandIdOf\(obj\)/);
  assert.match(CONTENT, /type:\s*'GEMINI_ORDER_FAILED'[\s\S]{0,160}remoteCommandId:/);
  assert.match(CONTENT, /type:\s*'GEMINI_RATE_LIMITED'[\s\S]{0,160}remoteCommandId:/);
  assert.match(CONTENT, /type:\s*'GEMINI_ORDER_RETRYING'[\s\S]{0,160}remoteCommandId:/);
  const readyMatches = CONTENT.match(/type:\s*'GEMINI_RESPONSE_READY'[\s\S]{0,220}remoteCommandId:/g) || [];
  assert.ok(readyMatches.length >= 4, `expected remoteCommandId on all >=4 GEMINI_RESPONSE_READY sends, found ${readyMatches.length}`);
});

test('Skeptic #1: unidentified responses, failures, rate limits, and retries are REJECTED when tab has >1 live order (records preserved)', async () => {
  const { st, api, sendMsg } = buildRoutingHarness();
  const tabId = 610;
  st.tabs.set(tabId, { id: tabId, windowId: 10, url: 'https://gemini.google.com/app/multi', active: false });

  st.storage.huellasRemoteStageCmd_docask_A = { commandId: 'docask_A', tabId, docId: 'dA', stageNumber: 980, startedAt: st.at };
  st.storage.huellasRemoteStageCmd_docask_B = { commandId: 'docask_B', tabId, docId: 'dB', stageNumber: 980, startedAt: st.at };
  st.storage[`huellasRemoteStage_${tabId}`] = { commandId: 'docask_B', tabId, docId: 'dB', stageNumber: 980, startedAt: st.at };

  // Unidentified response (no remoteCommandId) MUST be rejected and NOT delivered to B!
  const resp = await api.forward(
    { stageNumber: 980, text: 'RESPUESTA TARDÍA DE A SIN ID' },
    { tab: { id: tabId, url: 'https://gemini.google.com/app/multi' } }
  );
  assert.equal(resp.isRemote, false);
  assert.equal(resp.ambiguous, true);
  assert.equal(st.posted.length, 0);

  // Unidentified GEMINI_ORDER_FAILED, GEMINI_RATE_LIMITED, GEMINI_ORDER_RETRYING MUST all be rejected!
  const failRes = await sendMsg(tabId, { type: 'GEMINI_ORDER_FAILED', stageNumber: 980, immediate: true, error: 'error sin id' });
  const rlRes = await sendMsg(tabId, { type: 'GEMINI_RATE_LIMITED', stageNumber: 980 });
  const retryRes = await sendMsg(tabId, { type: 'GEMINI_ORDER_RETRYING', stageNumber: 980, model: 'HELIUM' });
  assert.equal(failRes.ambiguous, true);
  assert.equal(rlRes.ambiguous, true);
  assert.equal(retryRes.ambiguous, true);
  assert.equal(st.posted.length, 0);

  // Both order records MUST still be intact and deliverable when proper remoteCommandId arrives
  assert.equal('huellasRemoteStageCmd_docask_A' in st.storage, true);
  assert.equal('huellasRemoteStageCmd_docask_B' in st.storage, true);
  assert.equal(`huellasRemoteStage_${tabId}` in st.storage, true);

  const okA = await api.forward(
    { stageNumber: 980, remoteCommandId: 'docask_A', text: 'OK_A' },
    { tab: { id: tabId, url: 'https://gemini.google.com/app/multi' } }
  );
  assert.equal(okA.saved, true);
  assert.equal(st.posted[0].body.remoteCommandId, 'docask_A');
  assert.equal(st.posted[0].body.text, 'OK_A');
});

test('Skeptic #2: server outage during delivery keeps records + saved result (even across tab close) and retries delivery without re-asking Gemini', async () => {
  const { st, api } = buildRoutingHarness();
  const tabId = 611;
  st.tabs.set(tabId, { id: tabId, windowId: 10, url: 'https://gemini.google.com/app/restart', active: false });
  st.storage.huellasRemoteStageCmd_docask_srv = { commandId: 'docask_srv', tabId, docId: 'dS', stageNumber: 980, startedAt: st.at };
  st.storage[`huellasRemoteStage_${tabId}`] = { commandId: 'docask_srv', tabId, docId: 'dS', stageNumber: 980, startedAt: st.at };

  // Server is restarting when Gemini finishes!
  st.serverDown = true;
  const first = await api.forward(
    { stageNumber: 980, remoteCommandId: 'docask_srv', text: 'VEREDICTO COMPLETO YA CAPTURADO' },
    { tab: { id: tabId, url: 'https://gemini.google.com/app/restart' } }
  );
  assert.equal(first.isRemote, true);
  assert.equal(first.saved, false);
  assert.equal(first.pendingRetry, true);
  assert.equal(st.posted.length, 0);

  // Records and saved answer MUST still be persisted!
  assert.equal('huellasRemoteStageCmd_docask_srv' in st.storage, true);
  assert.equal(st.storage.huellasRemoteStageCmd_docask_srv.pendingDeliveryBody.text, 'VEREDICTO COMPLETO YA CAPTURADO');
  assert.equal(`huellasRemoteStage_${tabId}` in st.storage, true);

  // Even if the Gemini tab closes while server is still down, the saved answer is NOT overwritten by "tab closed"!
  await api.closed(tabId);
  assert.equal('huellasRemoteStageCmd_docask_srv' in st.storage, true);
  assert.equal(st.storage.huellasRemoteStageCmd_docask_srv.pendingDeliveryBody.text, 'VEREDICTO COMPLETO YA CAPTURADO');
  assert.equal(st.storage.huellasRemoteStageCmd_docask_srv.pendingDeliveryBody.failed, undefined);

  // Server comes back up: watchdog tick delivers the exact saved answer WITHOUT re-asking Gemini, then cleans up!
  st.serverDown = false;
  await api.checkSilent();
  assert.equal(st.posted.length, 1);
  assert.equal(st.posted[0].body.remoteCommandId, 'docask_srv');
  assert.equal(st.posted[0].body.text, 'VEREDICTO COMPLETO YA CAPTURADO');
  assert.equal(st.posted[0].body.failed, undefined);
  assert.equal('huellasRemoteStageCmd_docask_srv' in st.storage, false, 'cmdKey cleaned only after server confirmed r.ok');
});
