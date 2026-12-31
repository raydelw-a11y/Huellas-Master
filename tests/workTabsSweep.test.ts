import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

function loadWorkTabsSandbox(initialTabs: Array<Record<string, any>>, workWindowId: number | null) {
  const src = fs.readFileSync(path.join(process.cwd(), 'chrome-extension', 'work-tabs.js'), 'utf8');
  const tabs = new Map<number, Record<string, any>>();
  for (const t of initialTabs) tabs.set(t.id, { groupId: -1, pinned: false, incognito: false, status: 'complete', active: false, ...t });
  const removed: number[] = [];
  const mutedCalls: Array<{ id: number; muted: boolean }> = [];
  const logs: Array<{ ev: string; data: any }> = [];
  const storageLocal = new Map<string, any>();

  const sandbox: any = {
    console,
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Promise,
    setTimeout: (fn: any) => {
      // Do not keep event loop alive for background save/remember timers
      return { unref() {} };
    },
    clearTimeout: () => {},
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    sleep: async () => {},
    fetch: async () => ({ json: async () => ({ unattended: false }) }),
    huellasDebugLog: (ev: string, data: any) => logs.push({ ev, data }),
    isGeminiTabCurrentlyBusy: async () => false,
    huellasGeminiTabAssignedAt: new Map<number, number>(),
    huellasGeminiAcquiringCount: 0,
    huellasGeminiAcquiringSince: 0,
    activeExternalAskTabId: null,
    activeExternalAskMap: new Map<string, any>(),
    huellasAwakeHolds: new Map<number, any>(),
    huellasSunoDrawOrders: new Map<number, any>(),
    huellasFrontLock: null,
    huellasVidsBusy: false,
    huellasVidsQueue: [],
    huellasGeminiOrderOrigins: new Map<number, any>(),
    HUELLAS_ORDER_ORIGINS_KEY: 'huellasOrderOrigins',
    huellasFrontLockLive: async () => null,
    huellasIsSessionWorkWindowId: () => false,
    cdpSendWithTimeout: async () => false,
    chrome: {
      storage: {
        local: {
          get: async (k: any) => {
            if (typeof k === 'string') return { [k]: storageLocal.get(k) };
            const out: Record<string, any> = {};
            for (const key of Array.isArray(k) ? k : []) out[key] = storageLocal.get(key);
            return out;
          },
          set: async (obj: Record<string, any>) => {
            for (const [k, v] of Object.entries(obj)) storageLocal.set(k, v);
          },
          remove: async (keys: any) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) storageLocal.delete(k);
          },
        },
        session: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      runtime: {
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      tabs: {
        create: async (props: any) => ({ id: 999, ...props }),
        get: async (id: number) => {
          const t = tabs.get(id);
          if (!t) throw new Error('No tab');
          return t;
        },
        query: async (q: any = {}) => {
          return Array.from(tabs.values()).filter((t) => {
            if (typeof q.windowId === 'number' && t.windowId !== q.windowId) return false;
            return true;
          });
        },
        remove: async (id: number) => {
          if (tabs.delete(id)) removed.push(id);
        },
        update: async (id: number, props: any) => {
          const t = tabs.get(id);
          if (!t) throw new Error('No tab');
          if (typeof props?.muted === 'boolean') {
            mutedCalls.push({ id, muted: props.muted });
            t.mutedInfo = { ...(t.mutedInfo || {}), muted: props.muted };
          }
          return t;
        },
        onCreated: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onReplaced: { addListener: () => {} },
      },
      windows: {
        create: async (props: any) => ({ id: 888, tabs: [], ...props }),
        update: async () => ({}),
        get: async () => null,
        getAll: async () => [],
        getLastFocused: async () => null,
        onRemoved: { addListener: () => {} },
      },
      scripting: {
        executeScript: async () => [],
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'work-tabs.js' });
  if (typeof workWindowId === 'number') {
    vm.runInContext(`huellasWorkWindow = { id: ${workWindowId}, bounds: null };`, sandbox);
  }
  return { sandbox, tabs, removed, mutedCalls, logs };
}

test('work-tabs: google.com/sorry/index redirects for Gemini/Vids stay tracked and close after idle grace', async () => {
  const sorryUrl =
    'https://www.google.com/sorry/index?continue=https%3A%2F%2Fgemini.google.com%2Fapp%2Fa66cbc723013355d&q=abc';
  const { sandbox, removed } = loadWorkTabsSandbox(
    [
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      { id: 101, windowId: 20, url: sorryUrl, active: true },
      { id: 102, windowId: 20, url: 'https://youtube.com/watch?v=123', active: false },
    ],
    20
  );

  assert.equal(sandbox.huellasWorkSorrySvcOf(sorryUrl), 'gemini');
  assert.equal(sandbox.huellasWorkSorrySvcOf('https://www.google.com/sorry/index?continue=https://example.com'), '');

  const t0 = 1_700_000_000_000;
  sandbox.huellasWorkTabOpened(101, 'gemini', 'tab');
  sandbox.huellasWorkTabOpened(102, 'gemini', 'tab');
  vm.runInContext(`huellasWorkTabs.get(101).openedAt = ${t0}; huellasWorkTabs.get(102).openedAt = ${t0};`, sandbox);

  // After 4 min (> 3 min grace): sorry/index tab 101 MUST be closed; user-navigated youtube tab 102 MUST be released (NOT closed); app tab 1 untouched!
  await sandbox.huellasCloseFinishedWorkTabs(t0 + 4 * 60 * 1000, { id: 10, focused: true });
  assert.deepEqual(removed, [101]);
  assert.equal(vm.runInContext('huellasWorkTabs.has(102)', sandbox), false);
});

test('work-tabs: recovers ONLY /sorry/ redirects in dedicated work window (even with Vids busy), never normal unrecorded chats', async () => {
  const sorryGem = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=xyz';
  const sorryVids = 'https://www.google.com/sorry/index?continue=https://docs.google.com/videos/d/abc/edit&q=xyz';
  const { sandbox, removed } = loadWorkTabsSandbox(
    [
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      { id: 2, windowId: 10, url: 'https://gemini.google.com/app/user-chat', active: false },
      { id: 201, windowId: 20, url: 'https://gemini.google.com/app/unrecorded-personal-chat', active: false },
      { id: 202, windowId: 20, url: sorryGem, active: true },
      { id: 205, windowId: 20, url: sorryVids, active: false },
      { id: 203, windowId: 20, url: sorryGem, pinned: true },
      { id: 204, windowId: 20, url: sorryGem, groupId: 5 },
    ],
    20
  );
  // Global Vids queue busy MUST NOT block closing a dead Vids /sorry/ tab (Skeptic R1 #3)
  sandbox.huellasVidsBusy = true;

  const t0 = 1_700_000_000_000;
  // Pass 1: adopts ONLY 202 & 205 (/sorry/); NEVER adopts unrecorded normal Gemini chat 201, user tab 2, pinned 203, or grouped 204
  await sandbox.huellasCloseFinishedWorkTabs(t0, { id: 10, focused: true });
  assert.deepEqual(removed, []);
  assert.equal(vm.runInContext('huellasWorkTabs.has(201)', sandbox), false);
  assert.equal(vm.runInContext('huellasWorkTabs.has(202)', sandbox), true);
  assert.equal(vm.runInContext('huellasWorkTabs.has(205)', sandbox), true);
  assert.equal(vm.runInContext('huellasWorkTabs.has(2)', sandbox), false);
  assert.equal(vm.runInContext('huellasWorkTabs.has(203)', sandbox), false);
  assert.equal(vm.runInContext('huellasWorkTabs.has(204)', sandbox), false);

  // Pass 2 (after 4 min): ONLY 202 & 205 closed; normal chat 201, user tab 2, app tab 1, pinned 203, grouped 204 preserved!
  await sandbox.huellasCloseFinishedWorkTabs(t0 + 4 * 60 * 1000, { id: 10, focused: true });
  assert.deepEqual(removed.sort((a, b) => a - b), [202, 205]);
});

test('work-tabs: preserves adopted /sorry/ tab if Raydel moves it to his window, navigates it, or opens the app tab in that window', async () => {
  const sorryGem = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=xyz';
  const { sandbox, tabs, removed } = loadWorkTabsSandbox(
    [
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      { id: 301, windowId: 20, url: sorryGem, active: false },
      { id: 302, windowId: 20, url: sorryGem, active: false },
      { id: 303, windowId: 20, url: sorryGem, active: false },
    ],
    20
  );

  const t0 = 1_700_000_000_000;
  await sandbox.huellasCloseFinishedWorkTabs(t0, { id: 10, focused: true });
  assert.equal(vm.runInContext('huellasWorkTabs.has(301)', sandbox), true);
  assert.equal(vm.runInContext('huellasWorkTabs.has(302)', sandbox), true);
  assert.equal(vm.runInContext('huellasWorkTabs.has(303)', sandbox), true);

  // Case A: Raydel moves 301 to his own window (10)
  tabs.get(301)!.windowId = 10;
  // Case B: Raydel navigates 302 to another site
  tabs.get(302)!.url = 'https://example.com/';
  // Case C: App tab opens in window 20 (even with a pendingUrl navigating away!)
  tabs.set(399, { id: 399, windowId: 20, url: 'http://localhost:4200/', pendingUrl: 'https://example.org/', groupId: -1, pinned: false, incognito: false, status: 'complete', active: true });

  await sandbox.huellasCloseFinishedWorkTabs(t0 + 4 * 60 * 1000, { id: 10, focused: true });
  assert.deepEqual(removed, [], 'All 3 tabs MUST be preserved when moved, navigated, or when app tab is in the window');
});

test('work-tabs: Skeptic R2 — adopted /sorry/ tab recovered to normal Gemini chat is released, and tabs.query failure fails CLOSED', async () => {
  const sorryGem = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=xyz';
  const { sandbox, tabs, removed } = loadWorkTabsSandbox(
    [
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      { id: 401, windowId: 20, url: sorryGem, active: false },
      { id: 402, windowId: 20, url: sorryGem, active: false },
    ],
    20
  );

  const t0 = 1_700_000_000_000;
  await sandbox.huellasCloseFinishedWorkTabs(t0, { id: 10, focused: true });
  assert.equal(vm.runInContext('huellasWorkTabs.has(401)', sandbox), true);
  assert.equal(vm.runInContext('huellasWorkTabs.has(402)', sandbox), true);

  // 401 is recovered by Raydel into a normal Gemini conversation -> MUST be released and NOT closed!
  tabs.get(401)!.url = 'https://gemini.google.com/app/recovered-by-raydel';
  // Simulate chrome.tabs.query failure -> 402 MUST NOT be closed (fail CLOSED) while 401 is released!
  const origQuery = sandbox.chrome.tabs.query;
  sandbox.chrome.tabs.query = async () => {
    throw new Error('tabs.query transient error');
  };
  await sandbox.huellasCloseFinishedWorkTabs(t0 + 4 * 60 * 1000, { id: 10, focused: true });
  assert.deepEqual(removed, [], 'Neither recovered 401 nor unverified 402 may close when tabs.query fails');
  assert.equal(vm.runInContext('huellasWorkTabs.has(401)', sandbox), false, 'Recovered 401 must be released');
  assert.equal(vm.runInContext('huellasWorkTabs.has(402)', sandbox), true, 'Unverified 402 stays tracked for retry');

  // Once chrome.tabs.query succeeds again, idle /sorry/ tab 402 closes while recovered 401 stays open!
  sandbox.chrome.tabs.query = origQuery;
  await sandbox.huellasCloseFinishedWorkTabs(t0 + 5 * 60 * 1000, { id: 10, focused: true });
  assert.deepEqual(removed, [402]);
});

test('work-tabs auto-mute: mutes work-window, session-window, and DevTools bg-no-opener social tabs; NEVER mutes app or Raydel tabs', async () => {
  const { sandbox, tabs, mutedCalls } = loadWorkTabsSandbox(
    [
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      // Raydel's own active Instagram tab (active:true -> MUST NOT be muted)
      { id: 2, windowId: 10, url: 'https://www.instagram.com/reel/abc', active: true },
      // Raydel's own middle-clicked Rumble tab (has openerTabId -> MUST NOT be muted)
      { id: 3, windowId: 10, url: 'https://rumble.com/v123', active: false, openerTabId: 2 },
      // SMM DevTools new_page({ background: true }) -> active:false, no openerTabId, starts on about:blank
      { id: 501, windowId: 10, url: 'about:blank', active: false },
      // SMM tab in dedicated session window (windowId 30)
      { id: 601, windowId: 30, url: 'https://www.tiktok.com/tiktokstudio/upload', active: true },
      // Pinned and grouped tabs in work window (20) -> MUST NOT be muted
      { id: 701, windowId: 20, url: 'https://gemini.google.com/app', active: false, pinned: true },
      { id: 702, windowId: 20, url: 'https://gemini.google.com/app', active: false, groupId: 7 },
      // Normal tab in dedicated work window (20) -> MUST be muted
      { id: 703, windowId: 20, url: 'https://docs.google.com/videos/d/xyz/edit', active: false },
    ],
    20
  );
  sandbox.huellasIsSessionWorkWindowId = (wid: number) => wid === 30;

  const t0 = 1_700_000_000_000;
  // 1. onCreated: Raydel's active tab 2 and middle-clicked tab 3 are ignored
  await sandbox.huellasHandleTabCreatedForAutoMute(tabs.get(2), t0);
  await sandbox.huellasHandleTabCreatedForAutoMute(tabs.get(3), t0);
  assert.equal(mutedCalls.length, 0);

  // 2. onCreated: SMM's about:blank background no-opener tab 501 is recorded as pending; onUpdated to Rumble -> muted!
  await sandbox.huellasHandleTabCreatedForAutoMute(tabs.get(501), t0);
  assert.equal(mutedCalls.length, 0);
  tabs.get(501)!.url = 'https://rumble.com/upload.php';
  await sandbox.huellasHandleTabUpdatedForAutoMute(501, { url: 'https://rumble.com/upload.php' }, tabs.get(501), t0 + 1000);
  assert.deepEqual(mutedCalls, [{ id: 501, muted: true }]);

  // 3. If site/user unmutes 501 and it becomes audible -> immediately re-muted!
  tabs.get(501)!.mutedInfo = { muted: false };
  await sandbox.huellasHandleTabUpdatedForAutoMute(501, { audible: true }, tabs.get(501), t0 + 2000);
  assert.equal(mutedCalls.length, 2);
  assert.equal(tabs.get(501)!.mutedInfo.muted, true);

  // 4. Session work window tab 601 and dedicated work window tab 703 are muted on sweep; pinned 701, grouped 702, app 1, Raydel 2 & 3 untouched!
  await sandbox.huellasSweepAutoMuteWorkTabs(t0 + 5000);
  const mutedIds = new Set(mutedCalls.map((c) => c.id));
  assert.equal(mutedIds.has(501), true);
  assert.equal(mutedIds.has(601), true);
  assert.equal(mutedIds.has(703), true);
  assert.equal(mutedIds.has(1), false, 'App tab must NEVER be muted');
  assert.equal(mutedIds.has(2), false, 'Raydel active tab must NEVER be muted');
  assert.equal(mutedIds.has(3), false, 'Raydel middle-clicked tab must NEVER be muted');
  assert.equal(mutedIds.has(701), false, 'Pinned tab must NEVER be muted');
  assert.equal(mutedIds.has(702), false, 'Grouped tab must NEVER be muted');

  // 5. Explicit API helper huellasMuteMatchingAgentTabs: matches exact domain prefix, rejects prefix spoof & Raydel tabs
  tabs.set(801, { id: 801, windowId: 10, url: 'https://rumble.com.evil.example/v1', active: false, groupId: -1, pinned: false, incognito: false });
  tabs.set(802, { id: 802, windowId: 10, url: 'https://rumble.com/upload.php', active: false, groupId: -1, pinned: false, incognito: false });
  const matched = await sandbox.huellasMuteMatchingAgentTabs({ urlPrefix: 'https://rumble.com' });
  assert.equal(matched.includes(802), true);
  assert.equal(matched.includes(501), true);
  assert.equal(matched.includes(801), false, 'Domain prefix spoof must NOT match');
  assert.equal(matched.includes(3), false, 'Raydel openerTabId tab must NOT be muted');

  // 6. Fail-CLOSED if window 30 gets an app tab (even in pendingUrl): session window 30 stops auto-muting
  tabs.get(601)!.mutedInfo = { muted: false };
  tabs.set(699, { id: 699, windowId: 30, url: 'https://example.com/', pendingUrl: 'http://localhost:4200/', groupId: -1, pinned: false, incognito: false, active: false });
  const beforeLen = mutedCalls.length;
  await sandbox.huellasSweepAutoMuteWorkTabs(t0 + 10000);
  assert.equal(mutedCalls.length, beforeLen, 'Window containing Huellas Master app tab must NEVER be auto-muted');
});
