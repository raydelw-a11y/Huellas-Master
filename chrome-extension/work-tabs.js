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
// - The work window (12/17/2026): work tabs open in a Chrome window of their own, on a screen without the Huellas
//   window, never taking the focus while someone is at the Mac (see «the work window» below).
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
// Background tabs opened by agents via DevTools (`new_page({ background: true })` -> active:false & no openerTabId)
// on work or social-publishing sites stay automatically muted (Raydel 12/31/2026: «SILENCIO AUTOMÁTICO»).
const HUELLAS_PENDING_BG_TAB_TTL_MS = 60 * 1000;
const huellasAutoMutedAgentTabs = new Set(); // tabId
const huellasPendingBgNoOpenerTabs = new Map(); // tabId -> createdAt (for about:blank -> social/work navigation)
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

// When Google redirects a work tab (e.g. Gemini or Vids) to google.com/sorry/index?continue=...,
// keep recognizing its service so the tab is NEVER untagged and orphaned forever (Raydel 12/30/2026 07:59 PM).
function huellasWorkSorrySvcOf(url) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return '';
  }
  if (!/^(?:www\.)?google\.com$/i.test(u.hostname)) return '';
  if (!/^\/sorry(?:\/|$)/i.test(u.pathname)) return '';
  const cont = u.searchParams.get('continue') || '';
  return cont ? huellasWorkSvcOf(cont) : '';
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

// Sites where agent-opened work or social-upload tabs must always stay muted (Raydel 12/28 & 12/31/2026).
const HUELLAS_AUTO_MUTE_EXTRA_RE =
  /^https:\/\/(?:[a-z0-9-]+\.)?(?:flow\.google\.com|labs\.google|rumble\.com|facebook\.com|instagram\.com|tiktok\.com|studio\.youtube\.com)(?:\/|$)/i;

function huellasAutoMuteUrl(url) {
  const u = String(url || '').trim();
  if (!u || huellasIsAppTabUrl(u)) return false;
  if (huellasWorkSvcOf(u) || huellasWorkSorrySvcOf(u)) return true;
  return HUELLAS_AUTO_MUTE_EXTRA_RE.test(u);
}

function huellasIsTabProtectedFromMute(t) {
  if (!t || typeof t.id !== 'number') return true;
  if (t.incognito || t.pinned || huellasTabInGroup(t)) return true;
  if (huellasIsAppTabUrl(t.url || '') || huellasIsAppTabUrl(t.pendingUrl || '')) return true;
  return false;
}

function huellasIsManagedWorkWindowId(windowId) {
  if (typeof windowId !== 'number') return false;
  if (typeof huellasWorkWindow !== 'undefined' && huellasWorkWindow && huellasWorkWindow.id === windowId) return true;
  if (typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(windowId)) return true;
  return false;
}

// Fail-CLOSED window check: returns true ONLY when chrome.tabs.query succeeds AND no tab in the window is the app tab.
async function huellasWindowIsSafeForAutoMute(windowId) {
  if (!huellasIsManagedWorkWindowId(windowId)) return false;
  const tabs = await chrome.tabs.query({ windowId }).catch(() => null);
  if (!Array.isArray(tabs)) return false;
  if (tabs.some((x) => x && (huellasIsAppTabUrl(x.url || '') || huellasIsAppTabUrl(x.pendingUrl || '')))) return false;
  return true;
}

async function huellasEnsureTabMuted(t, reason) {
  if (huellasIsTabProtectedFromMute(t)) return false;
  if (t.mutedInfo && t.mutedInfo.muted === true) return false;
  const updateTab =
    typeof huellasOrigTabsUpdate === 'function'
      ? huellasOrigTabsUpdate
      : chrome.tabs && typeof chrome.tabs.update === 'function'
        ? chrome.tabs.update.bind(chrome.tabs)
        : null;
  if (!updateTab) return false;
  const updated = await updateTab(t.id, { muted: true }).catch(() => null);
  if (updated) {
    try {
      huellasDebugLog('bg:work-tab-auto-muted', {
        tabId: t.id,
        windowId: t.windowId,
        reason: String(reason || ''),
        url: String(t.pendingUrl || t.url || '').slice(0, 80),
      });
    } catch {}
    return true;
  }
  return false;
}

async function huellasHandleTabCreatedForAutoMute(tab, now = Date.now()) {
  if (!tab || typeof tab.id !== 'number' || huellasIsTabProtectedFromMute(tab)) return false;
  const url = String(tab.pendingUrl || tab.url || '').trim();
  const inManagedWin = huellasIsManagedWorkWindowId(tab.windowId);
  if (inManagedWin) {
    if (await huellasWindowIsSafeForAutoMute(tab.windowId)) {
      return huellasEnsureTabMuted(tab, 'created-in-work-window');
    }
    return false;
  }
  // Background tab with NO openerTabId (DevTools new_page({ background: true }) — human middle-clicks carry openerTabId)
  const isBgNoOpener = tab.active === false && typeof tab.openerTabId !== 'number';
  if (!isBgNoOpener) return false;
  if (huellasAutoMuteUrl(url)) {
    huellasAutoMutedAgentTabs.add(tab.id);
    huellasPendingBgNoOpenerTabs.delete(tab.id);
    return huellasEnsureTabMuted(tab, 'created-bg-agent-tab');
  }
  if (!url || /^(?:about:blank|chrome:\/\/newtab\/?)$/i.test(url)) {
    huellasPendingBgNoOpenerTabs.set(tab.id, now);
  }
  return false;
}

async function huellasHandleTabUpdatedForAutoMute(tabId, changeInfo, tab, now = Date.now()) {
  if (typeof tabId !== 'number') return false;
  const t = tab || (await chrome.tabs.get(tabId).catch(() => null));
  if (!t) return false;
  if (huellasIsTabProtectedFromMute(t)) {
    huellasAutoMutedAgentTabs.delete(tabId);
    huellasPendingBgNoOpenerTabs.delete(tabId);
    return false;
  }
  const url = String(t.pendingUrl || t.url || '').trim();
  const isTransient = !url || /^(?:about:blank|chrome:\/\/newtab\/?)$/i.test(url) || t.status === 'loading';

  // Promote pending about:blank background no-opener tab once it navigates to a work/social URL
  const pendingAt = huellasPendingBgNoOpenerTabs.get(tabId);
  if (pendingAt) {
    if (now - pendingAt > HUELLAS_PENDING_BG_TAB_TTL_MS) {
      huellasPendingBgNoOpenerTabs.delete(tabId);
    } else if (huellasAutoMuteUrl(url)) {
      huellasAutoMutedAgentTabs.add(tabId);
      huellasPendingBgNoOpenerTabs.delete(tabId);
    } else if (!isTransient) {
      huellasPendingBgNoOpenerTabs.delete(tabId);
    }
  }

  // Release tracked background agent tab if it left work/social domains (e.g. user took over and browsed elsewhere)
  if (huellasAutoMutedAgentTabs.has(tabId) && !isTransient && !huellasAutoMuteUrl(url)) {
    huellasAutoMutedAgentTabs.delete(tabId);
  }

  const relevantChange =
    !changeInfo ||
    'url' in changeInfo ||
    changeInfo.status === 'loading' ||
    changeInfo.audible === true ||
    Boolean(changeInfo.mutedInfo && changeInfo.mutedInfo.muted === false);
  if (!relevantChange) return false;

  const isTracked = huellasWorkTabs.has(tabId) || huellasAutoMutedAgentTabs.has(tabId);
  if (isTracked) {
    return huellasEnsureTabMuted(t, changeInfo && changeInfo.audible ? 'audible-tracked' : 'updated-tracked');
  }
  if (huellasIsManagedWorkWindowId(t.windowId) && (await huellasWindowIsSafeForAutoMute(t.windowId))) {
    return huellasEnsureTabMuted(t, changeInfo && changeInfo.audible ? 'audible-work-window' : 'updated-work-window');
  }
  return false;
}

async function huellasSweepAutoMuteWorkTabs(now = Date.now()) {
  for (const [id, at] of Array.from(huellasPendingBgNoOpenerTabs.entries())) {
    if (now - at > HUELLAS_PENDING_BG_TAB_TTL_MS) huellasPendingBgNoOpenerTabs.delete(id);
  }
  const all = await chrome.tabs.query({}).catch(() => null);
  if (!Array.isArray(all)) return 0;
  const appWindowIds = new Set();
  for (const t of all) {
    if (t && (huellasIsAppTabUrl(t.url || '') || huellasIsAppTabUrl(t.pendingUrl || ''))) {
      appWindowIds.add(t.windowId);
    }
  }
  let count = 0;
  for (const t of all) {
    if (!t || typeof t.id !== 'number') continue;
    if (huellasIsTabProtectedFromMute(t)) {
      huellasAutoMutedAgentTabs.delete(t.id);
      huellasPendingBgNoOpenerTabs.delete(t.id);
      continue;
    }
    const inSafeManagedWin = huellasIsManagedWorkWindowId(t.windowId) && !appWindowIds.has(t.windowId);
    const isTracked = huellasWorkTabs.has(t.id) || huellasAutoMutedAgentTabs.has(t.id);
    if (!inSafeManagedWin && !isTracked) continue;
    if (await huellasEnsureTabMuted(t, 'sweep')) count += 1;
  }
  return count;
}

function huellasMatchesUrlPrefix(url, prefix) {
  const u = String(url || '').trim();
  const p = String(prefix || '').trim();
  if (!u || !p) return false;
  if (!u.startsWith(p)) return false;
  if (u.length === p.length || p.endsWith('/')) return true;
  const next = u.charAt(p.length);
  return next === '/' || next === '?' || next === '#';
}

// Explicit mute helper callable from /api/extension/work-window/mute when SMM passes urlPrefix.
// Strictly mutes ONLY tracked work/agent tabs, safe managed work-window tabs, or unowned background no-opener social/work tabs.
async function huellasMuteMatchingAgentTabs(opts) {
  const urlPrefix = String((opts && opts.urlPrefix) || '').trim();
  if (!urlPrefix || huellasIsAppTabUrl(urlPrefix)) return [];
  const all = await chrome.tabs.query({}).catch(() => null);
  if (!Array.isArray(all)) return [];
  const appWindowIds = new Set();
  for (const t of all) {
    if (t && (huellasIsAppTabUrl(t.url || '') || huellasIsAppTabUrl(t.pendingUrl || ''))) {
      appWindowIds.add(t.windowId);
    }
  }
  const mutedIds = [];
  for (const t of all) {
    if (!t || typeof t.id !== 'number' || huellasIsTabProtectedFromMute(t)) continue;
    const url = String(t.pendingUrl || t.url || '').trim();
    if (!huellasMatchesUrlPrefix(url, urlPrefix)) continue;
    const inSafeManagedWin = huellasIsManagedWorkWindowId(t.windowId) && !appWindowIds.has(t.windowId);
    const isTracked = huellasWorkTabs.has(t.id) || huellasAutoMutedAgentTabs.has(t.id);
    const isBgNoOpenerWork = t.active === false && typeof t.openerTabId !== 'number' && huellasAutoMuteUrl(url);
    if (!inSafeManagedWin && !isTracked && !isBgNoOpenerWork) continue;
    if (isBgNoOpenerWork) huellasAutoMutedAgentTabs.add(t.id);
    if (t.mutedInfo && t.mutedInfo.muted === true) {
      mutedIds.push(t.id);
    } else if (await huellasEnsureTabMuted(t, 'api-mute-prefix')) {
      mutedIds.push(t.id);
    }
  }
  return mutedIds;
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
  huellasAutoMutedAgentTabs.clear();
  huellasPendingBgNoOpenerTabs.clear();
  huellasAppPreexisting = new Set();
  chrome.storage.local.remove([HUELLAS_WORK_TABS_KEY, HUELLAS_APP_PREEXISTING_KEY]).catch(() => {});
});

function huellasWorkTabOpened(tabId, svc, how) {
  if (typeof tabId !== 'number' || !svc) return;
  const now = Date.now();
  huellasWorkTabs.set(tabId, { svc, openedAt: now, usedAt: 0, endedAt: 0, endedWithError: false, touchedAt: 0, busyAt: 0, lookedAt: 0 });
  huellasWorkTabsSave();
  void chrome.tabs
    .get(tabId)
    .then((t) => huellasEnsureTabMuted(t, 'work-tab-opened'))
    .catch(() => {});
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
  huellasAutoMutedAgentTabs.delete(tabId);
  huellasPendingBgNoOpenerTabs.delete(tabId);
  huellasAppExtraSince.delete(tabId);
  huellasAppOrderAt.delete(tabId);
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  if (huellasAutoMutedAgentTabs.delete(removedTabId)) huellasAutoMutedAgentTabs.add(addedTabId);
  const pendingAt = huellasPendingBgNoOpenerTabs.get(removedTabId);
  if (pendingAt) {
    huellasPendingBgNoOpenerTabs.delete(removedTabId);
    huellasPendingBgNoOpenerTabs.set(addedTabId, pendingAt);
  }
  const rec = huellasWorkTabs.get(removedTabId);
  if (!rec) return;
  huellasWorkTabs.delete(removedTabId);
  huellasWorkTabs.set(addedTabId, rec);
  huellasWorkTabsSave();
});
if (chrome.tabs && chrome.tabs.onCreated && typeof chrome.tabs.onCreated.addListener === 'function') {
  chrome.tabs.onCreated.addListener((tab) => {
    void huellasHandleTabCreatedForAutoMute(tab).catch(() => {});
  });
}
if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    void huellasHandleTabUpdatedForAutoMute(tabId, changeInfo, tab).catch(() => {});
  });
}

// ---------------------------------------------------------------- the work window (12/17/2026)
// «es mejor que gemini y suno se abran en una ventana aparte de donde está huellas master, para poder seguir trabajando
// mientras hacen sus trabajos». Gemini, Suno and Vids tabs open in one Chrome window of their own, never in the Huellas
// Master window (before, the order tab became the one in view there and the user lost the page). It is opened without
// focus on a screen where the Huellas window is not (the Mac has three), so nothing covers it: a covered window is not
// drawn and Gemini stalls on its pictures (Video 35, clips 62-66). It is kept where the user moves it, never raised
// over the user's window while someone is at the Mac, and it closes by itself with its last work tab (above).
const HUELLAS_WORK_WINDOW_KEY = 'huellasWorkWindow';
let huellasWorkWindow = { id: null, bounds: null }; // bounds: where it was last (the user may move it)
let huellasWorkWindowOpening = null;
let huellasMacUnattended = false;
const huellasWorkWindowLoaded = chrome.storage.local
  .get(HUELLAS_WORK_WINDOW_KEY)
  .then((o) => {
    const saved = o && o[HUELLAS_WORK_WINDOW_KEY];
    if (saved && !huellasWorkTabsChromeStarted) huellasWorkWindow = { id: Number(saved.id) || null, bounds: saved.bounds || null };
    else if (saved) huellasWorkWindow = { id: null, bounds: saved.bounds || null };
  })
  .catch(() => {});
function huellasSaveWorkWindow() {
  chrome.storage.local.set({ [HUELLAS_WORK_WINDOW_KEY]: huellasWorkWindow }).catch(() => {});
}
chrome.runtime.onStartup.addListener(() => {
  // window ids of Chrome's last run mean nothing now; the place is kept
  huellasWorkWindow = { id: null, bounds: huellasWorkWindow.bounds };
  huellasSaveWorkWindow();
});
chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === huellasWorkWindow.id) {
    huellasWorkWindow = { id: null, bounds: huellasWorkWindow.bounds };
    huellasSaveWorkWindow();
  }
});

// The work window as it is now, or null (gone, or the user put Huellas Master in it: then it is theirs)
async function huellasWorkWindowAlive() {
  await huellasWorkWindowLoaded;
  const id = huellasWorkWindow.id;
  if (typeof id !== 'number') return null;
  const w = await chrome.windows.get(id, { populate: true }).catch(() => null);
  if (!w || w.type !== 'normal' || w.incognito || w.state === 'minimized') return null;
  if ((w.tabs || []).some((t) => huellasIsAppTabUrl(t.pendingUrl || t.url))) return null;
  // a window whose work tabs are all gone (a tab that would not close, or the user's own tabs) is left as it is
  if (!(w.tabs || []).some((t) => huellasWorkTabs.has(t.id))) return null;
  return w;
}

const huellasRectCenterIn = (r, area) => {
  if (!r || !area) return false;
  const cx = Number(r.left) + Number(r.width) / 2;
  const cy = Number(r.top) + Number(r.height) / 2;
  return cx >= area.left && cx < area.left + area.width && cy >= area.top && cy < area.top + area.height;
};
const huellasRectsOverlap = (a, b) =>
  Boolean(a && b) && a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
const huellasRectsOverlapSubstantial = (a, b, pad = 16) =>
  Boolean(a && b) &&
  Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left) > pad &&
  Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top) > pad;

// The user's screens (12/17/2026 & 12/21/2026): Gemini, Suno and Vids ALWAYS belong on S2-L (the left-most external
// display, e.g. x=-1920), even when Huellas Master is also placed on S2-L. S2-R holds Claude/Antigravity and must
// NEVER receive the Gemini work window when S2-L exists.
const HUELLAS_WORK_DISPLAY_NAME = 'S2-L';
let huellasLastScreens = '';

function huellasGetDisplaysInfo() {
  return new Promise((resolve) => {
    try {
      chrome.system.display.getInfo((d) => {
        void chrome.runtime.lastError;
        resolve(Array.isArray(d) ? d : []);
      });
    } catch {
      resolve([]);
    }
  });
}

function huellasFindWorkTargetDisplay(displays) {
  const list = Array.isArray(displays) ? displays.filter((d) => d && d.workArea && d.workArea.width > 600) : [];
  return (
    list.find((d) => String(d.name || '').trim().toUpperCase() === HUELLAS_WORK_DISPLAY_NAME) ||
    list.filter((d) => !d.isInternal).sort((a, b) => a.workArea.left - b.workArea.left)[0] ||
    null
  );
}

// Right half of S2-L (leaving the left half free for Google Flow)
function huellasWorkTargetRect(display) {
  const a = display && display.workArea;
  if (!a) return null;
  const halfW = Math.floor(a.width / 2);
  return { left: a.left + (a.width - halfW), top: a.top, width: halfW, height: a.height };
}

function huellasIsInWorkRightHalf(rect, display) {
  const rightHalf = huellasWorkTargetRect(display);
  if (!rect || !rightHalf) return false;
  return (
    huellasRectCenterIn(rect, rightHalf) &&
    Number(rect.left) >= rightHalf.left - 24 &&
    Number(rect.width) <= rightHalf.width + 48
  );
}

// Where a new work window goes: ALWAYS on the right half of S2-L (leaving the left half for Flow), never on S2-R.
async function huellasWorkWindowBounds() {
  const displays = await huellasGetDisplaysInfo();
  huellasLastScreens = displays.map((d) => `${d.name || '?'}${d.isInternal ? '(int)' : ''}@${d.workArea ? d.workArea.left : '?'}`).join(' ');
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const appTab = tabs.find((t) => !t.incognito && huellasIsAppTabUrl(t.pendingUrl || t.url) && !huellasTabInGroup(t)) || null;
  const appWin = appTab ? await chrome.windows.get(appTab.windowId).catch(() => null) : null;
  const appRect = appWin && appWin.state !== 'minimized' ? { left: appWin.left, top: appWin.top, width: appWin.width, height: appWin.height } : null;
  const appDisplay = appRect ? displays.find((d) => huellasRectCenterIn(appRect, d.workArea)) : null;
  const last = huellasWorkWindow.bounds;
  const targetDisplay = huellasFindWorkTargetDisplay(displays);

  if (targetDisplay) {
    const rightHalf = huellasWorkTargetRect(targetDisplay);
    if (last && huellasIsInWorkRightHalf(last, targetDisplay)) {
      return { left: last.left, top: last.top, width: last.width, height: last.height, place: 'last-right-half' };
    }
    return {
      left: rightHalf.left,
      top: rightHalf.top,
      width: rightHalf.width,
      height: rightHalf.height,
      place: 'work-screen-right-half',
    };
  }

  const lastFree = Boolean(last) && !(appRect && huellasRectsOverlapSubstantial(last, appRect));
  if (lastFree && displays.some((d) => huellasRectCenterIn(last, d.workArea))) {
    return { left: last.left, top: last.top, width: last.width, height: last.height, place: 'last' };
  }
  const others = displays.filter((d) => d !== appDisplay && d.workArea && d.workArea.width > 600);
  if (others.length) {
    others.sort((a, b) => a.workArea.left - b.workArea.left);
    const a = others[0].workArea;
    return { left: a.left, top: a.top, width: a.width, height: a.height, place: 'other-screen' };
  }
  if (last) return { left: last.left, top: last.top, width: last.width, height: last.height, place: 'last-same-screen' };
  if (appRect) {
    return { left: appRect.left + 40, top: appRect.top + 40, width: Math.max(900, appRect.width - 80), height: Math.max(650, appRect.height - 80), place: 'same-screen' };
  }
  return { place: 'default' };
}

// If an open work window is outside the right half of S2-L (e.g. covering Flow on the left half or on S2-R), move it silently.
async function huellasEnsureWorkWindowOnTargetDisplay(w) {
  if (!w || w.state === 'minimized') return w;
  try {
    const displays = await huellasGetDisplaysInfo();
    const targetDisplay = huellasFindWorkTargetDisplay(displays);
    if (!targetDisplay) return w;
    const curRect = { left: w.left, top: w.top, width: w.width, height: w.height };
    if (huellasIsInWorkRightHalf(curRect, targetDisplay)) return w;
    const b = await huellasWorkWindowBounds();
    if (typeof b.left !== 'number' || typeof b.width !== 'number') return w;
    const updated = await huellasPrevWindowsUpdate(w.id, {
      state: 'normal',
      left: Math.round(b.left),
      top: Math.round(b.top),
      width: Math.round(b.width),
      height: Math.round(b.height),
    }).catch(() => null);
    if (updated) {
      huellasWorkWindow = {
        id: updated.id,
        bounds: { left: updated.left, top: updated.top, width: updated.width, height: updated.height },
      };
      huellasSaveWorkWindow();
      huellasDebugLog('bg:work-window-relocated', {
        windowId: updated.id,
        from: curRect,
        to: huellasWorkWindow.bounds,
        place: b.place,
        screens: huellasLastScreens,
      });
      return updated;
    }
  } catch {}
  return w;
}

// The work window is brought above the other apps' windows that cover it on its screen, without taking the focus: the
// server does it with the Accessibility permission the user gave node (12/17/2026: «ni siquiera veo las pestañas de
// trabajo»; two Finder windows covered all of S2-L). When it opens, when a new work tab opens in it, and while it works
// at most every 5 minutes (the user may be using those Finder windows). Never over a window with Huellas Master.
const HUELLAS_WORK_WINDOW_RAISE_GAP_MS = 5 * 60 * 1000;
let huellasWorkWindowRaisedAt = 0;
async function huellasRaiseWorkWindow(reason, minGapMs = 0) {
  try {
    const now = Date.now();
    if (minGapMs && now - huellasWorkWindowRaisedAt < minGapMs) return;
    const w = await huellasWorkWindowAlive();
    if (!w || (w.state !== 'normal' && w.state !== 'maximized')) return;
    const rect = { left: w.left, top: w.top, width: w.width, height: w.height };
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const appWindows = new Set(tabs.filter((t) => huellasIsAppTabUrl(t.pendingUrl || t.url)).map((t) => t.windowId));
    for (const id of appWindows) {
      const aw = await chrome.windows.get(id).catch(() => null);
      if (aw && aw.state !== 'minimized' && huellasRectsOverlapSubstantial(rect, aw)) return;
    }
    huellasWorkWindowRaisedAt = now;
    const r = await fetch('http://localhost:4200/api/extension/raise-window', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rect),
    });
    const j = await r.json().catch(() => null);
    huellasDebugLog('bg:work-window-raised', { reason, ok: Boolean(j && j.ok), error: j && j.error ? String(j.error).slice(0, 80) : '' });
  } catch {}
}

// A new work tab (Gemini, Suno, Vids, a chat of the external questions): in the work window, opened if there is none.
// The tab is never shown in the Huellas window and the work window never takes the focus.
// Serialized with a promise chain so 2–3 concurrent parallelNewTab review orders open tabs inside ONE work window
// instead of racing to create 2–3 separate 1-tab windows.
let huellasWorkTabOpenChain = Promise.resolve();
function huellasOpenWorkTab(url, opts = {}) {
  const run = () => huellasOpenWorkTabInner(url, opts);
  const next = huellasWorkTabOpenChain.then(run, run);
  huellasWorkTabOpenChain = next.then(() => undefined, () => undefined);
  return next;
}
async function huellasOpenWorkTabInner(url, opts = {}) {
  if (huellasWorkWindowOpening) await huellasWorkWindowOpening.catch(() => {});
  let w = await huellasWorkWindowAlive();
  if (!w) {
    // a window that only holds work tabs already (the production's Gemini window) becomes the work window, where it is
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }).catch(() => []);
    const found = wins.find(
      (x) =>
        !x.incognito &&
        x.state !== 'minimized' &&
        !(typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(x.id)) &&
        (x.tabs || []).length > 0 &&
        (x.tabs || []).every((t) => huellasWorkTabs.has(t.id) && !huellasTabInGroup(t))
    );
    if (found) {
      huellasWorkWindow = { id: found.id, bounds: { left: found.left, top: found.top, width: found.width, height: found.height } };
      huellasSaveWorkWindow();
      huellasDebugLog('bg:work-window-adopted', { windowId: found.id, bounds: huellasWorkWindow.bounds });
      w = found;
    }
  }
  if (w) {
    w = (await huellasEnsureWorkWindowOnTargetDisplay(w)) || w;
    const tab = await chrome.tabs.create({ windowId: w.id, url, active: false });
    if (opts.raise !== false) setTimeout(() => void huellasRaiseWorkWindow('new-tab'), 1500);
    return tab;
  }
  let done;
  huellasWorkWindowOpening = new Promise((r) => (done = r));
  try {
    const before = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    const b = await huellasWorkWindowBounds();
    const { place, ...rect } = b;
    let win = await chrome.windows.create({ url, focused: false, type: 'normal', ...rect }).catch(() => null);
    if (!win) win = await chrome.windows.create({ url, focused: false, type: 'normal' });
    const tab = (win && Array.isArray(win.tabs) && win.tabs[0]) || null;
    huellasWorkWindow = {
      id: win.id,
      bounds: { left: win.left, top: win.top, width: win.width, height: win.height },
    };
    huellasSaveWorkWindow();
    // A window opened without focus may still come out over the user's window on the same screen: that one goes back on top
    if (before && before.focused && before.id !== win.id && huellasRectsOverlap(huellasWorkWindow.bounds, before)) {
      // (the untouched chrome.windows.update: the front lock of an order must not keep the user's window behind)
      await huellasOrigWindowsUpdate(before.id, { focused: true }).catch(() => {});
    }
    if (opts.raise !== false) setTimeout(() => void huellasRaiseWorkWindow('opened'), 1500);
    huellasDebugLog('bg:work-window-opened', {
      windowId: win.id,
      place,
      asked: rect,
      bounds: huellasWorkWindow.bounds,
      url: String(url).slice(0, 60),
      screens: huellasLastScreens,
    });
    return tab;
  } finally {
    huellasWorkWindowOpening = null;
    done();
  }
}

// Orders do not use Gemini or Suno tabs that live in a window with a Huellas Master tab: the order would become
// the tab in view there and take the page away from the user; a work tab is opened (or reused) in the work window
async function huellasTabsOutsideAppWindows(list) {
  const arr = Array.isArray(list) ? list : [];
  if (!arr.length) return arr;
  const all = await chrome.tabs.query({}).catch(() => []);
  const appWindows = new Set(all.filter((t) => huellasIsAppTabUrl(t.pendingUrl || t.url)).map((t) => t.windowId));
  if (!appWindows.size) return arr;
  const winOf = new Map(all.map((t) => [t.id, t.windowId]));
  return arr.filter((t) => t && !appWindows.has(typeof t.windowId === 'number' ? t.windowId : winOf.get(t.id)));
}

// The work window (Gemini/Suno/Vids) and per-session work windows (SMM, Video Auditor, etc.) are never raised over
// the user's window while someone is at the Mac; with the Mac left alone they may be, as before.
const huellasPrevWindowsUpdate = chrome.windows.update.bind(chrome.windows);
chrome.windows.update = async (windowId, props, ...rest) => {
  try {
    const isProtectedWorkWin =
      windowId === huellasWorkWindow.id ||
      (typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(windowId));
    if (props && (props.focused === true || props.drawAttention === true) && isProtectedWorkWin && !huellasMacUnattended) {
      huellasDebugLog('bg:work-window-focus-held', { windowId });
      const { focused, drawAttention, ...others } = props;
      if (Object.keys(others).length) return huellasPrevWindowsUpdate(windowId, others, ...rest);
      return chrome.windows.get(windowId).catch(() => undefined);
    }
  } catch {}
  return huellasPrevWindowsUpdate(windowId, props, ...rest);
};

// Kept each sweep: keep the work window on S2-L, remember its position there, and check whether the Mac is attended
async function huellasRememberWorkWindow() {
  let w = await huellasWorkWindowAlive();
  if (w) {
    w = (await huellasEnsureWorkWindowOnTargetDisplay(w)) || w;
  }
  if (w && w.state === 'normal') {
    const b = { left: w.left, top: w.top, width: w.width, height: w.height };
    const displays = await huellasGetDisplaysInfo();
    const targetDisplay = huellasFindWorkTargetDisplay(displays);
    const onTargetOrNoTarget = !targetDisplay || huellasIsInWorkRightHalf(b, targetDisplay);
    const old = huellasWorkWindow.bounds || {};
    if (onTargetOrNoTarget && (b.left !== old.left || b.top !== old.top || b.width !== old.width || b.height !== old.height)) {
      huellasWorkWindow = { id: w.id, bounds: b };
      huellasSaveWorkWindow();
    }
  }
  try {
    const r = await fetch('http://localhost:4200/api/extension/mac-unattended', { cache: 'no-store' });
    const j = await r.json();
    huellasMacUnattended = Boolean(j && j.unattended);
  } catch {}
}

// What the tabs report: the end of a job, a job still working, an order sent from a Huellas tab
// The last end of an order seen in each tab (also the user's tabs an order used): a reload waits for the open ones
const huellasTabOrderEndedAt = new Map(); // tabId -> time
chrome.tabs.onRemoved.addListener((tabId) => huellasTabOrderEndedAt.delete(tabId));

function huellasMarkWorkTabEnded(tabId, failed = false) {
  if (typeof tabId !== 'number') return;
  const now = Date.now();
  huellasTabOrderEndedAt.set(tabId, now);
  const rec = huellasWorkTabs.get(tabId);
  if (!rec) return;
  rec.endedAt = now;
  rec.endedWithError = Boolean(failed);
  huellasWorkTabsSave();
}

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
    const taskTypeStr = String(message.taskType || '');
    const failed =
      (type === 'BRIDGE_STATUS' && message.status === 'ERROR') ||
      type === 'FLOW_GENERATION_FAILED' ||
      type === 'GEMINI_RATE_LIMITED' ||
      (type === 'GEMINI_PROD_RESULT' && message.ok !== true);
    const ended =
      failed ||
      (type === 'GEMINI_RESPONSE_READY' &&
        !message.isPartialContinuation &&
        (!/THUMBNAIL|IMAGE/i.test(taskTypeStr) || /REVIEW/i.test(taskTypeStr))) ||
      type === 'GEMINI_THUMBNAIL_CAPTURED' ||
      type === 'FLOW_THUMBNAIL_CAPTURED' ||
      type === 'GEMINI_PROD_RESULT' ||
      (type === 'SUNO_AUDIO_CAPTURED' && !message.fromPassiveScan && !message.moreVersionsComing) ||
      /^EXTERNAL_[A-Z]+_ASK_RESULT$/.test(type);
    if (ended) {
      huellasMarkWorkTabEnded(tab.id, failed);
    } else if (type === 'BRIDGE_STATUS' && message.status === 'WORKING') {
      const rec = huellasWorkTabs.get(tab.id);
      if (rec) {
        rec.touchedAt = Date.now();
        huellasWorkTabsSave();
      }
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
  const sorrySvc = huellasWorkSorrySvcOf(t.pendingUrl || t.url || '');
  if (sorrySvc === rec.svc) {
    // Redirected to google.com/sorry/: never inject/solve CAPTCHA and never let global Vids queue hold a dead sorry tab.
    // Only wait while an explicit order still holds this exact tabId.
    const assignedAt = Math.max(
      Number(rec.usedAt) || 0,
      rec.svc === 'gemini' ? Number(huellasGeminiTabAssignedAt.get(id)) || 0 : 0
    );
    const inFlight = assignedAt > (Number(rec.endedAt) || 0);
    if (inFlight && now - assignedAt < HUELLAS_WORK_TAB_GRACE_MS) return 'sorry-order-grace';
    return '';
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

// A page can keep its tab open with a «Leave site?» question (Google Vids while it saves a change). A work tab is closed
// anyway: its beforeunload handlers are dropped first, and a question that still comes is answered with the debugger, so
// no tab stays behind in a work window on a screen nobody looks at (12/17/2026: a Vids tab of «Prueba» stayed open).
// Gives 'closed', 'closed-after-question' or 'still-open'.
async function huellasCloseWorkTab(id) {
  const gone = async (ms) => {
    for (let i = Math.ceil(ms / 300); i > 0; i--) {
      if (!(await chrome.tabs.get(id).catch(() => null))) return true;
      await sleep(300);
    }
    return !(await chrome.tabs.get(id).catch(() => null));
  };
  try {
    await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId: id },
        world: 'MAIN',
        func: () => {
          window.onbeforeunload = null;
          window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true);
          return true;
        },
      }),
      sleep(1500),
    ]);
  } catch {}
  await chrome.tabs.remove(id).catch(() => {});
  if (await gone(3000)) return 'closed';
  const target = { tabId: id };
  let attached = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attached = true;
  } catch {
    attached = await cdpSendWithTimeout(target, 'Runtime.evaluate', { expression: '1' }, 900);
  }
  if (!attached) return 'still-open';
  try {
    await cdpSendWithTimeout(target, 'Page.enable', {}, 1500);
    // the question already on screen; else the one a second close asks (the debugger receives it this time)
    if ((await cdpSendWithTimeout(target, 'Page.handleJavaScriptDialog', { accept: true }, 1500)) && (await gone(3000))) {
      return 'closed-after-question';
    }
    await chrome.tabs.remove(id).catch(() => {});
    for (let i = 0; i < 8; i++) {
      await cdpSendWithTimeout(target, 'Page.handleJavaScriptDialog', { accept: true }, 800);
      if (await gone(700)) return 'closed-after-question';
    }
    return 'still-open';
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// Recover ONLY untagged google.com/sorry/ redirect tabs (for Gemini/Vids/music/chat) sitting inside the extension's
// dedicated work window (Skeptic R1 #1: never adopt normal unrecorded user chats without extension provenance).
// NEVER touches Raydel's windows, any window hosting the Huellas Master app tab (checking both url and pendingUrl),
// pinned tabs, tab groups, or session work windows.
async function huellasAdoptOrphansInWorkWindow(now) {
  const workWinId = huellasWorkWindow && typeof huellasWorkWindow.id === 'number' ? huellasWorkWindow.id : null;
  if (workWinId === null) return;
  if (typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(workWinId)) return;
  const tabs = await chrome.tabs.query({ windowId: workWinId }).catch(() => null);
  if (!Array.isArray(tabs) || !tabs.length) return;
  // Never adopt from a window that hosts (or is navigating to/from) the Huellas Master app tab
  if (tabs.some((x) => x && (huellasIsAppTabUrl(x.url || '') || huellasIsAppTabUrl(x.pendingUrl || '')))) return;
  let adopted = 0;
  for (const t of tabs) {
    if (!t || typeof t.id !== 'number' || t.incognito || t.pinned || huellasTabInGroup(t)) continue;
    if (huellasWorkTabs.has(t.id)) continue;
    if (huellasIsAppTabUrl(t.url || '') || huellasIsAppTabUrl(t.pendingUrl || '')) continue;
    const svc = huellasWorkSorrySvcOf(t.pendingUrl || t.url || '');
    if (!svc) continue;
    huellasWorkTabs.set(t.id, {
      svc,
      openedAt: now,
      usedAt: 0,
      endedAt: now,
      endedWithError: false,
      touchedAt: 0,
      busyAt: 0,
      lookedAt: 0,
      seeded: true,
    });
    adopted += 1;
  }
  if (adopted > 0) {
    huellasWorkTabsSave();
    huellasDebugLog('bg:work-tabs-orphans-adopted', { windowId: workWinId, count: adopted });
  }
}

async function huellasCloseFinishedWorkTabs(now, focusedWin) {
  await huellasAdoptOrphansInWorkWindow(now).catch(() => {});
  const workWinId = huellasWorkWindow && typeof huellasWorkWindow.id === 'number' ? huellasWorkWindow.id : null;
  const workWinIsSession =
    workWinId !== null && typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(workWinId);
  let workWinTabs = null;
  if (workWinId !== null && !workWinIsSession) {
    workWinTabs = await chrome.tabs.query({ windowId: workWinId }).catch(() => null);
  }
  const workWinHasAppTab =
    Array.isArray(workWinTabs) &&
    workWinTabs.some((x) => x && (huellasIsAppTabUrl(x.url || '') || huellasIsAppTabUrl(x.pendingUrl || '')));
  const workWinVerifiedSafe = workWinId !== null && !workWinIsSession && Array.isArray(workWinTabs) && !workWinHasAppTab;
  for (const [id, rec] of Array.from(huellasWorkTabs.entries())) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) {
      huellasWorkTabs.delete(id);
      huellasWorkTabsSave();
      continue;
    }
    const url = t.pendingUrl || t.url || '';
    if (!url) continue;
    // Adopted (seeded) /sorry/ tabs:
    // - Release immediately if moved out of the dedicated work window, if the app tab opened there, if it became a
    //   session window, or if it left /sorry/ (e.g. Raydel recovered it into a normal Gemini conversation).
    // - Fail CLOSED (defer) if chrome.tabs.query failed so we never close without verifying the window is app-free.
    if (rec.seeded) {
      const stillSorry = huellasWorkSorrySvcOf(url) === rec.svc;
      if (workWinId === null || workWinIsSession || t.windowId !== workWinId || workWinHasAppTab || !stillSorry) {
        huellasWorkTabs.delete(id);
        huellasWorkTabsSave();
        huellasDebugLog('bg:work-tab-released', {
          tabId: id,
          svc: rec.svc,
          reason: !stillSorry ? 'seeded-left-sorry' : 'seeded-user-window',
        });
        continue;
      }
      if (!workWinVerifiedSafe) continue;
    }
    // The tab went to another site (a Google sign-in, or the user took it): it is not a work tab any more.
    // Never untag a brand-new 1-tab work window while Chrome is still loading about:blank or passing through brief SSO,
    // and NEVER untag a google.com/sorry/ redirect for the same service (otherwise it becomes a permanent orphan!).
    const urlSvc = huellasWorkSvcOf(url) || huellasWorkSorrySvcOf(url);
    if (urlSvc !== rec.svc) {
      const transientLoad =
        t.status === 'loading' ||
        /^(?:about:blank|chrome:\/\/newtab)/i.test(url) ||
        (rec.svc === 'gemini' && /^https:\/\/accounts\.google\.com\//i.test(url) && now - (Number(rec.openedAt) || 0) < 30000);
      if (transientLoad) continue;
      huellasWorkTabs.delete(id);
      huellasWorkTabsSave();
      huellasDebugLog('bg:work-tab-released', { tabId: id, svc: rec.svc, url: url.slice(0, 80) });
      continue;
    }
    if (t.pinned || huellasTabInGroup(t)) continue;
    if (typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(t.windowId)) continue;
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
    // In the extension's own work window (especially a 1-tab window where the sole tab is always active:true),
    // passive focus must not stretch a completed review tab from 3 min to 10 min.
    const isDedicatedWorkWin = typeof huellasWorkWindow.id === 'number' && t.windowId === huellasWorkWindow.id;
    const inView = Boolean(!isDedicatedWorkWin && t.active && focusedWin && focusedWin.focused && focusedWin.id === t.windowId);
    if (inView && now - quietSince < HUELLAS_WORK_TAB_IN_VIEW_MAX_MS) continue;
    // a tab that would not close is tried again every 2 minutes (it stays on the list meanwhile)
    if (now - (Number(rec.closeFailedAt) || 0) < 2 * 60 * 1000) continue;
    const how = await huellasCloseWorkTab(id);
    if (how === 'still-open') {
      rec.closeFailedAt = now;
      huellasWorkTabsSave();
      huellasDebugLog('bg:work-tab-close-failed', { tabId: id, svc: rec.svc, url: url.slice(0, 80) });
      continue;
    }
    huellasWorkTabs.delete(id);
    huellasWorkTabsSave();
    huellasDebugLog('bg:work-tab-closed', {
      tabId: id,
      how,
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
  const onlyWork = (w) =>
    w.id === huellasWorkWindow.id ||
    (typeof huellasIsSessionWorkWindowId === 'function' && huellasIsSessionWorkWindowId(w.id)) ||
    ((w.tabs || []).length > 0 && (w.tabs || []).every((t) => huellasWorkTabs.has(t.id)));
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
  if (typeof huellasLongBusy === 'function' && huellasLongBusy()) return 'una pregunta larga que se está enviando';
  // (a long question waiting for its answer holds nothing: long-asks.js takes it up again after the reload)
  if (Array.from(activeExternalAskMap.values()).some((v) => !(v && v.longAsk && !v.sending))) return 'una pregunta externa';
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
    await huellasSweepAutoMuteWorkTabs(now).catch(() => {});
    await huellasKeepOneAppTab(now, focusedWin).catch(() => {});
    await huellasRememberWorkWindow().catch(() => {});
    // a job going on in the work window: it comes back above covering windows now and then
    // (not for the long questions: they last hours and nobody has to see them)
    const longTabs = new Set(Array.from(activeExternalAskMap.values()).filter((v) => v && v.longAsk).map((v) => v.tabId));
    if ([...huellasWorkTabs].some(([id, r]) => r.busyAt === now && !longTabs.has(id))) {
      await huellasRaiseWorkWindow('working', HUELLAS_WORK_WINDOW_RAISE_GAP_MS).catch(() => {});
    }
  } finally {
    huellasWorkTabsSweeping = false;
  }
}

setTimeout(() => {
  void huellasRememberWorkWindow().catch(() => {});
}, 2500);

setInterval(() => {
  void huellasWorkTabsSweep();
}, 20 * 1000);
