// Work tabs close when their job is over; Huellas Master always has exactly one tab (12/16/2026).
//
// The user: «necesitamos que no se queden ventanas abiertas luego de terminar, como gemini, suno, vids, huellas master
// (solo una), que cuando se vayan a usar se abran y se cierren al terminar» and «pueden haber varias abiertas si se
// están usando, pero huellas master que siempre haya una abierta».
//
// - Work tabs: every tab this extension opens in the background on Gemini, Suno / Flow Music, Google Vids or the chat
//   sites of the external questions is noted here (chrome.tabs.create / chrome.windows.create are wrapped). It is
//   closed a few minutes after its job ended (the next order of a queue takes it in the meantime), never while it
//   works. Several can work at once. Never closed: a tab the user opened (also when an order used it), a pinned tab,
//   a tab inside a tab group (Claude in Chrome) and, for a while, the one the user is looking at. Closing the last
//   tab of a window the extension opened closes that window too.
// - Huellas Master: one tab of the app (the Mac's localhost:4200 or GitHub Pages). An extra one is closed after
//   1.5 minutes, but never the one in view, a pinned one, one playing sound, one still loading, or one whose order
//   (Gemini, Suno) is still running. When there is none, one is opened in the background in a window of the user's
//   (never a new window), at the address the last one had. The Huellas tabs that were already open when this rule
//   first ran are never closed by it (the user closes them).
//
// Loaded by background.js with importScripts, after its own wrappers of chrome.tabs.create (the front lock): the
// wrappers here see the call as the code made it. The names used at run time (huellasDebugLog, sleep,
// isGeminiTabCurrentlyBusy, huellasGeminiTabAssignedAt, activeExternalAskMap, huellasSunoDrawOrders, huellasVidsBusy…)
// live in background.js and vids-producer.js.

// Kept in storage.local (storage.session is wiped by every reload of the extension, which the Mac does on each code
// change: on 12/16/2026 a reload right after a question to Gemini forgot the tab). Tab ids only mean something
// during one run of Chrome: the list is emptied when Chrome starts (runtime.onStartup) and old entries are dropped.
const HUELLAS_WORK_TABS_KEY = 'huellasWorkTabsV2';
const HUELLAS_WORK_TABS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const HUELLAS_WORK_TABS_STARTED_AT = Date.now();
// After a job: the next order of a queue (pictures, songs, clips) reuses the tab in the meantime
const HUELLAS_WORK_TAB_GRACE_MS = 3 * 60 * 1000;
// After an error: a language thumbnail is still looked for in its tab at minutes 4, 6 and 8 (server/langVersions.ts)
const HUELLAS_WORK_TAB_ERROR_GRACE_MS = 10 * 60 * 1000;
// An order given and never reported as ended (a thumbnail Gemini draws for up to 9 minutes does not say it is busy)
const HUELLAS_WORK_TAB_ORDER_MAX_MS = 20 * 60 * 1000;
// A Deep Research report can take this long
const HUELLAS_WORK_TAB_RESEARCH_MAX_MS = 90 * 60 * 1000;
// The tab the user is looking at waits this long after its job before it is closed anyway (an unattended Mac
// keeps a raised window in front)
const HUELLAS_WORK_TAB_IN_VIEW_MAX_MS = 10 * 60 * 1000;
const HUELLAS_APP_HOME_DEFAULT = 'https://raydelw-a11y.github.io/Huellas-Master/';
const HUELLAS_APP_HOME_KEY = 'huellasAppHomeUrl';
const HUELLAS_APP_EXTRA_WAIT_MS = 90 * 1000;
// A Huellas tab that sent an order a short while ago keeps working with its answer
const HUELLAS_APP_RECENT_ORDER_MS = 10 * 60 * 1000;

const huellasWorkTabs = new Map(); // tabId -> { svc, openedAt, usedAt, endedAt, endedWithError, touchedAt, busyAt, lookedAt, seeded }
const huellasAppExtraSince = new Map(); // Huellas tabId -> first seen as an extra tab
const huellasAppOrderAt = new Map(); // Huellas tabId -> last order sent from it
// The Huellas tabs already open the first time this rule ran (2.9.98) are left for the user to close: one of them
// had the editor of a documentary under review (Video 35, 12/16/2026). Only extras that appear later are closed.
// (V2 since 2.9.99: the first list, in storage.session, was lost at the next reload of the extension)
const HUELLAS_APP_KEEP_ONE_SINCE_KEY = 'huellasAppKeepOneSinceV2';
const HUELLAS_APP_PREEXISTING_KEY = 'huellasAppPreexistingTabsV2';
let huellasAppPreexisting = null; // Set of tab ids
let huellasAppLastCount = -1;
let huellasAppMissingSince = 0;
let huellasAppOpenedAt = 0;
let huellasAppHomeUrl = '';
let huellasWorkTabsSweeping = false;

function huellasWorkSvcOf(url) {
  const u = String(url || '');
  if (/^https:\/\/gemini\.google\.com(\/|$)/i.test(u)) return 'gemini';
  if (/^https:\/\/([a-z0-9-]+\.)?(suno\.com|flowmusic\.app|producer\.ai)(\/|$)/i.test(u)) return 'music';
  if (/^https:\/\/docs\.google\.com\/videos(\/|$)/i.test(u)) return 'vids';
  if (
    /^https:\/\/([a-z0-9-]+\.)?(chatgpt\.com|chat\.openai\.com|claude\.ai|grok\.com|copilot\.com|copilot\.microsoft\.com)(\/|$)/i.test(
      u
    )
  ) {
    return 'chat';
  }
  return '';
}

// The app itself (its page, any #view or ?query), not a file or an API address of the same server
function huellasIsAppTabUrl(url) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return false;
  }
  const path = u.pathname.replace(/\/index\.html$/i, '/');
  if (/^(localhost|127\.0\.0\.1)$/i.test(u.hostname) && u.port === '4200') return path === '/';
  if (u.hostname.toLowerCase() === 'raydelw-a11y.github.io') return /^\/huellas-master\/?$/i.test(path);
  if (/\.onrender\.com$/i.test(u.hostname) && /huellas/i.test(u.hostname)) return path === '/';
  return false;
}

function huellasTabInGroup(t) {
  return Boolean(t && typeof t.groupId === 'number' && t.groupId !== -1);
}

let huellasWorkTabsSaveTimer = null;
function huellasWorkTabsSave() {
  if (huellasWorkTabsSaveTimer) return;
  huellasWorkTabsSaveTimer = setTimeout(() => {
    huellasWorkTabsSaveTimer = null;
    chrome.storage.local.set({ [HUELLAS_WORK_TABS_KEY]: Object.fromEntries(huellasWorkTabs) }).catch(() => {});
  }, 300);
}
let huellasWorkTabsChromeStarted = false;
const huellasWorkTabsLoaded = chrome.storage.local
  .get(HUELLAS_WORK_TABS_KEY)
  .then((o) => {
    if (huellasWorkTabsChromeStarted) return;
    const saved = (o && o[HUELLAS_WORK_TABS_KEY]) || {};
    const now = Date.now();
    for (const [k, rec] of Object.entries(saved)) {
      const id = Number(k);
      const age = now - Math.max(Number(rec && rec.openedAt) || 0, Number(rec && rec.usedAt) || 0, Number(rec && rec.endedAt) || 0);
      if (Number.isFinite(id) && rec && rec.svc && age < HUELLAS_WORK_TABS_MAX_AGE_MS && !huellasWorkTabs.has(id)) huellasWorkTabs.set(id, rec);
    }
  })
  .catch(() => {});
// Chrome itself started (not a reload of the extension): the tab ids of its last run mean nothing now
chrome.runtime.onStartup.addListener(() => {
  huellasWorkTabsChromeStarted = true;
  huellasWorkTabs.clear();
  huellasAppPreexisting = new Set();
  chrome.storage.local.remove([HUELLAS_WORK_TABS_KEY, HUELLAS_APP_PREEXISTING_KEY]).catch(() => {});
});

function huellasWorkTabOpened(tabId, svc, how) {
  if (typeof tabId !== 'number' || !svc) return;
  const now = Date.now();
  huellasWorkTabs.set(tabId, { svc, openedAt: now, usedAt: 0, endedAt: 0, endedWithError: false, touchedAt: 0, busyAt: 0, lookedAt: 0 });
  huellasWorkTabsSave();
  try {
    huellasDebugLog('bg:work-tab-opened', { tabId, svc, how: String(how || '') });
  } catch {}
}
// An order was given to the tab (only tabs this extension opened are followed)
function huellasWorkTabUsed(tabId) {
  const rec = huellasWorkTabs.get(tabId);
  if (!rec) return;
  rec.usedAt = Date.now();
  huellasWorkTabsSave();
}

// chrome.tabs.create / chrome.windows.create: a tab opened in the background (never one opened to be shown, as
// «Abrir Gemini» / «Abrir Suno» from the app) on a work site is a work tab
const huellasWorkPrevTabsCreate = chrome.tabs.create.bind(chrome.tabs);
chrome.tabs.create = async (props, ...rest) => {
  const tab = await huellasWorkPrevTabsCreate(props, ...rest);
  try {
    const svc = props && props.active === false ? huellasWorkSvcOf(props.url) : '';
    if (svc && tab && typeof tab.id === 'number') huellasWorkTabOpened(tab.id, svc, 'tab');
  } catch {}
  return tab;
};
const huellasWorkPrevWindowsCreate = chrome.windows.create.bind(chrome.windows);
chrome.windows.create = async (props, ...rest) => {
  const win = await huellasWorkPrevWindowsCreate(props, ...rest);
  try {
    const url = props && (Array.isArray(props.url) ? props.url[0] : props.url);
    const svc = props && props.focused === false ? huellasWorkSvcOf(url) : '';
    if (svc && win && Array.isArray(win.tabs)) {
      for (const t of win.tabs) if (t && typeof t.id === 'number') huellasWorkTabOpened(t.id, svc, 'window');
    }
  } catch {}
  return win;
};

chrome.tabs.onRemoved.addListener((tabId) => {
  if (huellasWorkTabs.delete(tabId)) huellasWorkTabsSave();
  huellasAppExtraSince.delete(tabId);
  huellasAppOrderAt.delete(tabId);
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const rec = huellasWorkTabs.get(removedTabId);
  if (!rec) return;
  huellasWorkTabs.delete(removedTabId);
  huellasWorkTabs.set(addedTabId, rec);
  huellasWorkTabsSave();
});

// What the tabs report: the end of a job, a job still working, an order sent from a Huellas tab
// The last end of an order seen in each tab (also the user's tabs an order used): a reload waits for the open ones
const huellasTabOrderEndedAt = new Map(); // tabId -> time
chrome.tabs.onRemoved.addListener((tabId) => huellasTabOrderEndedAt.delete(tabId));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  try {
    if (message && message.type === 'HUELLAS_RELOAD_HOLD') {
      // reloader.html asks before reloading the extension for new code
      huellasReloadHeld('')
        .then((held) => sendResponse({ held, why: huellasReloadHeldWhy }))
        .catch(() => sendResponse({ held: false }));
      return true;
    }
    const tab = sender && sender.tab;
    if (!message || !tab || typeof tab.id !== 'number') return;
    const type = String(message.type || '');
    if (type === 'HUELLAS_COMMAND') {
      // a real order (not the page's own scans and checks)
      const action = String((message.payload && message.payload.action) || '');
      if (action === 'SEND_PROMPT' && huellasIsAppTabUrl(tab.url)) huellasAppOrderAt.set(tab.id, Date.now());
      return;
    }
    const failed =
      (type === 'BRIDGE_STATUS' && message.status === 'ERROR') ||
      type === 'FLOW_GENERATION_FAILED' ||
      type === 'GEMINI_RATE_LIMITED' ||
      (type === 'GEMINI_PROD_RESULT' && message.ok !== true);
    const ended =
      failed ||
      (type === 'GEMINI_RESPONSE_READY' &&
        !message.isPartialContinuation &&
        !/THUMBNAIL|IMAGE/i.test(String(message.taskType || ''))) ||
      type === 'GEMINI_THUMBNAIL_CAPTURED' ||
      type === 'FLOW_THUMBNAIL_CAPTURED' ||
      type === 'GEMINI_PROD_RESULT' ||
      (type === 'SUNO_AUDIO_CAPTURED' && !message.fromPassiveScan) ||
      /^EXTERNAL_[A-Z]+_ASK_RESULT$/.test(type);
    if (ended) huellasTabOrderEndedAt.set(tab.id, Date.now());
    const rec = huellasWorkTabs.get(tab.id);
    if (!rec) return;
    if (ended) {
      rec.endedAt = Date.now();
      rec.endedWithError = failed;
      huellasWorkTabsSave();
    } else if (type === 'BRIDGE_STATUS' && message.status === 'WORKING') {
      rec.touchedAt = Date.now();
    }
  } catch {}
});

// Why a work tab cannot be closed now ('' = it can)
async function huellasWorkTabBusyReason(t, rec, now) {
  const id = t.id;
  // (a Gemini tab reloads to pick up an answer)
  if (t.status === 'loading') return 'loading';
  if (activeExternalAskTabId === id || Array.from(activeExternalAskMap.values()).some((v) => v && v.tabId === id)) {
    return 'external-question';
  }
  if (huellasAwakeHolds.has(id)) return 'kept-awake';
  if (rec.svc === 'music') {
    if (huellasSunoDrawOrders.has(id)) return 'song';
    if (huellasFrontLock && huellasFrontLock.tabId === id) return 'song-front';
  }
  if (rec.svc === 'vids' && (huellasVidsBusy || huellasVidsQueue.length > 0)) return 'vids-clip';
  if (rec.svc === 'gemini') {
    if (huellasGeminiAcquiringCount > 0 && now - huellasGeminiAcquiringSince < 3 * 60 * 1000) return 'order-choosing-tab';
    const assignedAt = Math.max(Number(rec.usedAt) || 0, Number(huellasGeminiTabAssignedAt.get(id)) || 0);
    const inFlight = assignedAt > (Number(rec.endedAt) || 0);
    if (inFlight) {
      let research = false;
      try {
        const st = await chrome.storage.local.get(['huellasDeepResearchActiveUntil', 'huellasActiveDeepResearch']);
        if (Number(st && st.huellasDeepResearchActiveUntil) > now) {
          const chatPath = String((st.huellasActiveDeepResearch && st.huellasActiveDeepResearch.chatPath) || '');
          research = !chatPath || String(t.url || '').includes(chatPath);
        }
      } catch {}
      if (now - assignedAt < (research ? HUELLAS_WORK_TAB_RESEARCH_MAX_MS : HUELLAS_WORK_TAB_ORDER_MAX_MS)) {
        return research ? 'deep-research' : 'order';
      }
    }
    if (await isGeminiTabCurrentlyBusy(t)) return 'gemini-working';
  } else {
    const inFlight = (Number(rec.usedAt) || 0) > (Number(rec.endedAt) || 0);
    if (inFlight && now - rec.usedAt < HUELLAS_WORK_TAB_ORDER_MAX_MS) return 'order';
  }
  return '';
}

async function huellasCloseFinishedWorkTabs(now, focusedWin) {
  for (const [id, rec] of Array.from(huellasWorkTabs.entries())) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) {
      huellasWorkTabs.delete(id);
      huellasWorkTabsSave();
      continue;
    }
    const url = t.pendingUrl || t.url || '';
    if (!url) continue;
    // The tab went to another site (a Google sign-in, or the user took it): it is not a work tab any more
    if (huellasWorkSvcOf(url) !== rec.svc) {
      huellasWorkTabs.delete(id);
      huellasWorkTabsSave();
      huellasDebugLog('bg:work-tab-released', { tabId: id, svc: rec.svc, url: url.slice(0, 80) });
      continue;
    }
    if (t.pinned || huellasTabInGroup(t)) continue;
    const busy = await huellasWorkTabBusyReason(t, rec, now).catch(() => 'check-failed');
    if (busy) {
      rec.busyAt = now;
      continue;
    }
    const assignedAt = rec.svc === 'gemini' ? Number(huellasGeminiTabAssignedAt.get(id)) || 0 : 0;
    const quietSince = Math.max(
      Number(rec.openedAt) || 0,
      Number(rec.usedAt) || 0,
      assignedAt,
      Number(rec.endedAt) || 0,
      Number(rec.touchedAt) || 0,
      Number(rec.busyAt) || 0
    );
    const grace = rec.endedWithError && rec.endedAt >= quietSince ? HUELLAS_WORK_TAB_ERROR_GRACE_MS : HUELLAS_WORK_TAB_GRACE_MS;
    if (now - quietSince < grace) continue;
    const inView = Boolean(t.active && focusedWin && focusedWin.focused && focusedWin.id === t.windowId);
    if (inView && now - quietSince < HUELLAS_WORK_TAB_IN_VIEW_MAX_MS) continue;
    huellasWorkTabs.delete(id);
    huellasWorkTabsSave();
    await chrome.tabs.remove(id).catch(() => {});
    huellasDebugLog('bg:work-tab-closed', {
      tabId: id,
      svc: rec.svc,
      quietMin: Math.round((now - quietSince) / 6000) / 10,
      afterError: Boolean(rec.endedWithError),
      inView,
      seeded: Boolean(rec.seeded),
      url: url.slice(0, 80),
    });
  }
}

// A window of the user's for a new Huellas tab: the one in use, else any that is not only work tabs
async function huellasWindowForAppTab(focusedWin) {
  const wins = (await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }).catch(() => [])).filter(
    (w) => w && !w.incognito
  );
  const onlyWork = (w) => (w.tabs || []).length > 0 && (w.tabs || []).every((t) => huellasWorkTabs.has(t.id));
  const lastId = focusedWin && focusedWin.id;
  return (
    wins.find((w) => w.id === lastId && !onlyWork(w)) ||
    wins.find((w) => !onlyWork(w)) ||
    wins.find((w) => w.id === lastId) ||
    wins[0] ||
    null
  );
}

async function huellasAppPreexistingTabs(apps) {
  if (huellasAppPreexisting) return huellasAppPreexisting;
  const loc = await chrome.storage.local.get([HUELLAS_APP_PREEXISTING_KEY, HUELLAS_APP_KEEP_ONE_SINCE_KEY]).catch(() => null);
  if (huellasAppPreexisting) return huellasAppPreexisting; // (Chrome started meanwhile)
  if (!huellasWorkTabsChromeStarted && loc && Array.isArray(loc[HUELLAS_APP_PREEXISTING_KEY])) {
    huellasAppPreexisting = new Set(loc[HUELLAS_APP_PREEXISTING_KEY]);
    return huellasAppPreexisting;
  }
  const firstRun = !(loc && loc[HUELLAS_APP_KEEP_ONE_SINCE_KEY]);
  huellasAppPreexisting = new Set(firstRun ? apps.map((t) => t.id) : []);
  if (firstRun) await chrome.storage.local.set({ [HUELLAS_APP_KEEP_ONE_SINCE_KEY]: Date.now() }).catch(() => {});
  await chrome.storage.local.set({ [HUELLAS_APP_PREEXISTING_KEY]: Array.from(huellasAppPreexisting) }).catch(() => {});
  if (firstRun) huellasDebugLog('bg:huellas-tabs-preexisting', { tabIds: Array.from(huellasAppPreexisting) });
  return huellasAppPreexisting;
}

async function huellasKeepOneAppTab(now, focusedWin) {
  const all = await chrome.tabs.query({}).catch(() => null);
  if (!all) return;
  const anyApps = all.filter((t) => t && typeof t.id === 'number' && !t.incognito && huellasIsAppTabUrl(t.pendingUrl || t.url));
  // A tab inside a tab group (Claude in Chrome testing the app, or a group of the user's) counts as an open Huellas
  // tab, but it is never closed nor kept in place of the user's own
  const apps = anyApps.filter((t) => !huellasTabInGroup(t));
  for (const id of Array.from(huellasAppExtraSince.keys())) if (!apps.some((t) => t.id === id)) huellasAppExtraSince.delete(id);
  const preexisting = await huellasAppPreexistingTabs(apps);
  if (anyApps.length !== huellasAppLastCount) {
    huellasAppLastCount = anyApps.length;
    huellasDebugLog('bg:huellas-tabs', { count: anyApps.length, ungrouped: apps.length, openBefore: apps.filter((t) => preexisting.has(t.id)).length });
  }

  if (anyApps.length === 0) {
    // Seen missing twice (a reload or a move between addresses is not a missing tab), and never while Chrome
    // is still putting back the tabs of the last session
    if (!huellasAppMissingSince) {
      huellasAppMissingSince = now;
      return;
    }
    if (now - huellasAppMissingSince < 20 * 1000) return;
    if (now - HUELLAS_WORK_TABS_STARTED_AT < 60 * 1000) return;
    if (now - huellasAppOpenedAt < 3 * 60 * 1000) return;
    const win = await huellasWindowForAppTab(focusedWin);
    if (!win) return; // no Chrome window open: none is opened just for this
    if (!huellasAppHomeUrl) {
      const st = await chrome.storage.local.get(HUELLAS_APP_HOME_KEY).catch(() => null);
      huellasAppHomeUrl = (st && st[HUELLAS_APP_HOME_KEY]) || HUELLAS_APP_HOME_DEFAULT;
    }
    huellasAppOpenedAt = now;
    huellasAppMissingSince = 0;
    const created = await chrome.tabs.create({ windowId: win.id, url: huellasAppHomeUrl, active: false }).catch(() => null);
    huellasDebugLog('bg:huellas-tab-opened', { tabId: created ? created.id : null, windowId: win.id, url: huellasAppHomeUrl });
    return;
  }
  huellasAppMissingSince = 0;
  if (apps.length === 0) return;

  if (apps.length === 1) {
    // The address the user works on (the Mac or GitHub Pages) is the one a new tab gets
    try {
      const u = new URL(apps[0].url || '');
      const home = `${u.origin}${u.pathname.replace(/\/index\.html$/i, '/')}`;
      if (huellasIsAppTabUrl(home) && home !== huellasAppHomeUrl) {
        huellasAppHomeUrl = home;
        chrome.storage.local.set({ [HUELLAS_APP_HOME_KEY]: home }).catch(() => {});
      }
    } catch {}
    return;
  }

  // Several: the one in view stays, else a pinned one, one playing sound, the one shown in its window, the last used
  const inView = (t) => Boolean(t.active && focusedWin && focusedWin.focused && focusedWin.id === t.windowId);
  const rank = (t) => [inView(t), t.pinned, t.audible, t.active].map((b) => (b ? 1 : 0)).concat(Number(t.lastAccessed) || 0);
  const sorted = apps.slice().sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
    return a.id - b.id;
  });
  // Huellas tabs whose Gemini or Suno order is still open: its answer goes back only to them
  const liveTabIds = new Set(all.map((t) => t.id));
  const waitingForAnswer = new Set();
  try {
    const st = await chrome.storage.session.get(HUELLAS_ORDER_ORIGINS_KEY);
    const origins = { ...((st && st[HUELLAS_ORDER_ORIGINS_KEY]) || {}), ...Object.fromEntries(huellasGeminiOrderOrigins) };
    for (const [aiTabId, rec] of Object.entries(origins)) {
      if (rec && liveTabIds.has(Number(aiTabId)) && now - Number(rec.at || 0) < 3 * 60 * 60 * 1000) waitingForAnswer.add(Number(rec.tabId));
    }
  } catch {}
  for (const t of sorted.slice(1)) {
    if (!huellasAppExtraSince.has(t.id)) huellasAppExtraSince.set(t.id, now);
    const why = preexisting.has(t.id)
      ? 'open-before-2.9.98'
      : inView(t)
      ? 'in-view'
      : t.pinned
      ? 'pinned'
      : t.audible
      ? 'sound'
      : t.status === 'loading'
      ? 'loading'
      : waitingForAnswer.has(t.id)
      ? 'order-running'
      : now - (huellasAppOrderAt.get(t.id) || 0) < HUELLAS_APP_RECENT_ORDER_MS
      ? 'recent-order'
      : now - huellasAppExtraSince.get(t.id) < HUELLAS_APP_EXTRA_WAIT_MS
      ? 'waiting'
      : '';
    if (why) continue;
    huellasAppExtraSince.delete(t.id);
    await chrome.tabs.remove(t.id).catch(() => {});
    huellasDebugLog('bg:huellas-extra-tab-closed', { tabId: t.id, kept: sorted[0].id, url: String(t.url || '').slice(0, 80) });
  }
}

// ---------------------------------------------------------------- reloads of the extension wait for the orders
// A reload for new code cuts every order in the extension's hands (12/16/2026, Video 35: the picture of clip 32 at
// 4:49 PM and the Vids clip 41 at 10:06 PM; the Mac waited for their time-out). The reload waits while one is open —
// the Mac's (`serverWhy`, its answer to the fingerprint check) or this background's own — up to an hour.
const HUELLAS_RELOAD_HOLD_MAX_MS = 60 * 60 * 1000;
let huellasReloadHeldSince = 0;
let huellasReloadHeldWhy = '';
async function huellasLocalReloadHoldReason(now = Date.now()) {
  if (huellasVidsBusy || huellasVidsQueue.length > 0) return 'un clip de Vids';
  if (huellasSunoDrawOrders.size > 0) return 'una canción de Suno';
  if (activeExternalAskMap.size > 0) return 'una pregunta externa';
  for (const [tabId, at] of Array.from(huellasGeminiTabAssignedAt.entries())) {
    if (now - at >= HUELLAS_WORK_TAB_ORDER_MAX_MS || (huellasTabOrderEndedAt.get(tabId) || 0) >= at) continue;
    if (await chrome.tabs.get(tabId).catch(() => null)) return 'un pedido a Gemini';
  }
  const front = await huellasFrontLockLive().catch(() => null);
  if (front) return `un pedido de ${front.owner}`;
  return '';
}
async function huellasReloadHeld(serverWhy) {
  const why = String(serverWhy || '') || (await huellasLocalReloadHoldReason().catch(() => ''));
  if (!why) {
    if (huellasReloadHeldSince) huellasDebugLog('bg:reload-hold-over', { heldMin: Math.round((Date.now() - huellasReloadHeldSince) / 6000) / 10 });
    huellasReloadHeldSince = 0;
    huellasReloadHeldWhy = '';
    return false;
  }
  const now = Date.now();
  if (!huellasReloadHeldSince) huellasReloadHeldSince = now;
  if (why !== huellasReloadHeldWhy) {
    huellasReloadHeldWhy = why;
    huellasDebugLog('bg:reload-held', { why });
  }
  if (now - huellasReloadHeldSince < HUELLAS_RELOAD_HOLD_MAX_MS) return true;
  huellasDebugLog('bg:reload-hold-expired', { why });
  return false;
}

async function huellasWorkTabsSweep() {
  if (huellasWorkTabsSweeping) return;
  huellasWorkTabsSweeping = true;
  try {
    await huellasWorkTabsLoaded;
    const now = Date.now();
    const focusedWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    await huellasCloseFinishedWorkTabs(now, focusedWin).catch(() => {});
    await huellasKeepOneAppTab(now, focusedWin).catch(() => {});
  } finally {
    huellasWorkTabsSweeping = false;
  }
}

setInterval(() => {
  void huellasWorkTabsSweep();
}, 20 * 1000);
