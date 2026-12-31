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

test('work-tabs auto-mute: mutes ONLY verified work/session windows and tracked tabs outside app windows; NEVER touches Raydel window or unowned tabs', async () => {
  const { sandbox, tabs, mutedCalls } = loadWorkTabsSandbox(
    [
      // Window 10: Raydel's window containing Huellas Master app tab (id 1)
      { id: 1, windowId: 10, url: 'http://localhost:4200/', active: true },
      { id: 2, windowId: 10, url: 'https://www.instagram.com/reel/abc', active: true },
      { id: 3, windowId: 10, url: 'https://rumble.com/v123', active: false, openerTabId: 2 },
      // Blank background tab in Raydel's window that becomes active and navigates to Instagram (Skeptic #2)
      { id: 501, windowId: 10, url: 'about:blank', active: false },
      // Even a tracked work tab sitting inside Raydel's app window MUST NOT be muted (Skeptic #1)
      { id: 502, windowId: 10, url: 'https://gemini.google.com/app', active: false },
      // Unowned background tab in a non-app user window (windowId 40) -> MUST NOT be muted (no heuristic guessing!)
      { id: 503, windowId: 40, url: 'about:blank', active: false },
      // SMM tab in dedicated session window (windowId 30, app-free)
      { id: 601, windowId: 30, url: 'https://www.tiktok.com/tiktokstudio/upload', active: true },
      // Pinned and grouped tabs in dedicated work window (20) -> MUST NOT be muted
      { id: 701, windowId: 20, url: 'https://gemini.google.com/app', active: false, pinned: true },
      { id: 702, windowId: 20, url: 'https://gemini.google.com/app', active: false, groupId: 7 },
      // Normal tab in dedicated work window (20, app-free) -> MUST be muted
      { id: 703, windowId: 20, url: 'https://docs.google.com/videos/d/xyz/edit', active: false },
    ],
    20
  );
  sandbox.huellasIsSessionWorkWindowId = (wid: number) => wid === 30;

  // Register 502 as a tracked work tab in window 10 (which hosts the app tab): MUST still be protected!
  sandbox.huellasWorkTabOpened(502, 'gemini', 'tab');

  // 1. Blank background tabs 501 & 503 become active and navigate to Instagram -> NEVER muted!
  await sandbox.huellasHandleTabCreatedForAutoMute(tabs.get(501));
  await sandbox.huellasHandleTabCreatedForAutoMute(tabs.get(503));
  tabs.get(501)!.active = true;
  tabs.get(501)!.url = 'https://www.instagram.com/reel/xyz';
  tabs.get(503)!.active = true;
  tabs.get(503)!.url = 'https://www.instagram.com/reel/zzz';
  await sandbox.huellasHandleTabUpdatedForAutoMute(501, { url: tabs.get(501)!.url, audible: true }, tabs.get(501));
  await sandbox.huellasHandleTabUpdatedForAutoMute(503, { url: tabs.get(503)!.url, audible: true }, tabs.get(503));
  await sandbox.huellasHandleTabUpdatedForAutoMute(502, { audible: true }, tabs.get(502));
  assert.equal(mutedCalls.length, 0, 'Raydel window tabs (even tracked 502) and unowned tabs 501/503 must NEVER be muted');

  // 2. Session work window tab 601 and dedicated work window tab 703 are muted on sweep; pinned 701, grouped 702, app 1, Raydel 2/3/501/502/503 untouched!
  await sandbox.huellasSweepAutoMuteWorkTabs();
  const mutedIds = new Set(mutedCalls.map((c) => c.id));
  assert.deepEqual(Array.from(mutedIds).sort((a, b) => a - b), [601, 703]);

  // 3. If 601 unmutes and becomes audible inside session window 30 -> immediately re-muted!
  tabs.get(601)!.mutedInfo = { muted: false };
  await sandbox.huellasHandleTabUpdatedForAutoMute(601, { audible: true }, tabs.get(601));
  assert.equal(tabs.get(601)!.mutedInfo.muted, true);

  // 4. Fail-CLOSED if window 30 gets an app tab (even in pendingUrl) OR if chrome.tabs.query fails!
  tabs.get(601)!.mutedInfo = { muted: false };
  tabs.set(699, { id: 699, windowId: 30, url: 'https://example.com/', pendingUrl: 'http://localhost:4200/', groupId: -1, pinned: false, incognito: false, active: false });
  const beforeLen = mutedCalls.length;
  await sandbox.huellasHandleTabUpdatedForAutoMute(601, { audible: true }, tabs.get(601));
  await sandbox.huellasSweepAutoMuteWorkTabs();
  assert.equal(mutedCalls.length, beforeLen, 'Window containing Huellas Master app tab must NEVER be auto-muted');

  // Remove app tab 699, simulate chrome.tabs.query failure -> fail-CLOSED!
  tabs.delete(699);
  const origQuery = sandbox.chrome.tabs.query;
  sandbox.chrome.tabs.query = async () => {
    throw new Error('tabs.query failed');
  };
  await sandbox.huellasHandleTabUpdatedForAutoMute(601, { audible: true }, tabs.get(601));
  assert.equal(mutedCalls.length, beforeLen, 'tabs.query failure must fail CLOSED and never mute');
  sandbox.chrome.tabs.query = origQuery;

  // 5. Skeptic R2 #2: Raydel drags tracked work tab 703 out of work window 20 into his personal non-app window 40 -> NEVER re-muted!
  sandbox.huellasWorkTabOpened(703, 'vids', 'tab');
  tabs.get(703)!.windowId = 40;
  tabs.get(703)!.mutedInfo = { muted: false };
  const beforeDragLen = mutedCalls.length;
  await sandbox.huellasHandleTabUpdatedForAutoMute(703, { audible: true }, tabs.get(703));
  await sandbox.huellasSweepAutoMuteWorkTabs();
  assert.equal(tabs.get(703)!.mutedInfo.muted, false, 'Tracked tab dragged to a personal non-app window must stay unmuted');
  assert.equal(
    mutedCalls.slice(beforeDragLen).some((c) => c.id === 703),
    false,
    'Tracked tab dragged to a personal non-app window must NEVER be re-muted'
  );

  // 6. Skeptic R3 #2: tab 601 is dragged from session window 30 to personal window 40 WHILE tabs.query is in-flight -> MUST NOT mute!
  tabs.get(601)!.windowId = 30;
  tabs.get(601)!.mutedInfo = { muted: false };
  const origQueryRace = sandbox.chrome.tabs.query;
  let raceTriggered = false;
  sandbox.chrome.tabs.query = async (q: any) => {
    const res = await origQueryRace(q);
    if (!raceTriggered && q && q.windowId === 30) {
      raceTriggered = true;
      tabs.get(601)!.windowId = 40; // Raydel moves tab 601 while tabs.query is pending
    }
    return res;
  };
  const beforeRaceLen = mutedCalls.length;
  await sandbox.huellasEnsureTabMuted({ ...tabs.get(601) }, 'race-test');
  sandbox.chrome.tabs.query = origQueryRace;
  assert.equal(raceTriggered, true);
  assert.equal(mutedCalls.length, beforeRaceLen, 'Tab moved out of managed window during async query must NEVER be muted');
  assert.equal(tabs.get(601)!.mutedInfo.muted, false);
});

test('Suno / Flow Music finished tabs close at 15s in dedicated/session work windows while protecting active, error, reused, and user-window tabs', async () => {
  const now = Date.now();
  const { sandbox, removed } = loadWorkTabsSandbox(
    [
      // 801: Finished song in dedicated work window 20 (20s ago) -> MUST close
      { id: 801, windowId: 20, active: true, url: 'https://suno.com/create' },
      // 802: Finished song in session work window 30 (20s ago) -> MUST close
      { id: 802, windowId: 30, active: true, url: 'https://www.flowmusic.app/session' },
      // 803: Active song still generating in dedicated work window 20 -> MUST stay open
      { id: 803, windowId: 20, active: false, url: 'https://suno.com/create' },
      // 804: Failed song in session work window 30 (60s ago) -> MUST stay open (< 10m error grace)
      { id: 804, windowId: 30, active: false, url: 'https://suno.com/create' },
      // 805: Failed song in session work window 30 (11m ago) -> MUST close (> 10m error grace, Skeptic R2 #3)
      { id: 805, windowId: 30, active: false, url: 'https://suno.com/create' },
      // 806: Reused Suno tab (usedAt > endedAt, 10s ago) -> MUST stay open
      { id: 806, windowId: 20, active: false, url: 'https://suno.com/create' },
      // 807: Finished Suno tab moved to Raydel's own window 10 (11 min ago, even in background, Skeptic R3 #2) -> MUST stay open & be released!
      { id: 807, windowId: 10, active: false, url: 'https://suno.com/create' },
    ],
    20
  );
  sandbox.huellasIsSessionWorkWindowId = (winId: number) => winId === 30;
  sandbox.chrome.windows.getLastFocused = async () => ({ id: 10, focused: true });

  // Register all 7 tabs as extension-opened music work tabs
  const setRec = (id: number, patch: Record<string, any>) => {
    sandbox.huellasWorkTabOpened(id, 'music', 'tab');
    const full = { openedAt: now - 15 * 60_000, usedAt: now - 14 * 60_000, touchedAt: 0, busyAt: 0, ...patch };
    vm.runInContext(`Object.assign(huellasWorkTabs.get(${id}), ${JSON.stringify(full)});`, sandbox);
  };
  setRec(801, { endedAt: now - 20_000, endedWithError: false });
  setRec(802, { endedAt: now - 20_000, endedWithError: false });
  setRec(803, { endedAt: now - 20_000, endedWithError: false });
  sandbox.huellasSunoDrawOrders.set(803, { until: now + 60_000 }); // active song!
  setRec(804, { endedAt: now - 60_000, endedWithError: true });
  setRec(805, { endedAt: now - 11 * 60_000, endedWithError: true });
  setRec(806, { endedAt: now - 30_000, usedAt: now - 10_000, endedWithError: false }); // reused!
  setRec(807, { endedAt: now - 11 * 60_000, endedWithError: false });

  await sandbox.huellasCloseFinishedWorkTabs(now, { id: 10, focused: true });

  assert.ok(removed.includes(801), 'finished Suno tab in dedicated work window must close after 15s');
  assert.ok(removed.includes(802), 'finished Flow Music tab in session work window must close after 15s');
  assert.ok(!removed.includes(803), 'active Suno generation must stay open');
  assert.ok(!removed.includes(804), 'failed Suno tab in session work window must keep 10m error grace');
  assert.ok(removed.includes(805), 'failed Suno tab in session work window must close after 10m error grace');
  assert.ok(!removed.includes(806), 'reused Suno tab must stay open');
  assert.ok(!removed.includes(807), 'Suno tab moved to Raydel personal window must NEVER close even after 11 min');
  assert.equal(vm.runInContext('huellasWorkTabs.has(807)', sandbox), false, 'Suno tab moved to personal window must be released from tracking');
});
