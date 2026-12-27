// Dedicated background Chrome work window per session (SMM, Video Auditor, etc. — 12/27/2026).
// Raydel's rules (12/26/2026):
// - Never connect ad-hoc scripts directly to Chrome :9222 / DevToolsActivePort (Chrome 159 asks permission on every new
//   WebSocket). Everything runs through :4200 + this extension.
// - Each session (`owner`, e.g. `smm`) uses ONE single normal background window (`type: 'normal', focused: false`),
//   opens all its tabs inside THAT SAME `windowId` (`active: false` by default), never touches Raydel's window or
//   Google Flow, and closes that single window when finished.
//
// Loaded by background.js via importScripts right after work-tabs.js and long-asks.js.

const HUELLAS_SESSION_WINDOWS_KEY = 'huellasSessionWorkWindowsV1';
const HUELLAS_SESSION_FLOW_RE = /^https:\/\/(?:[a-z0-9-]+\.)?flow\.google\.com(?:\/|$)|^https:\/\/labs\.google(?:\/|$)/i;

function huellasCreateSessionWorkWindowManager(world) {
  const storageKey = HUELLAS_SESSION_WINDOWS_KEY;
  const windowsByOwner = new Map(); // owner -> { windowId, updatedAt }
  const chainsByOwner = new Map(); // owner -> Promise<void>
  let chromeStarted = false;

  const normalizeOwner = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(s) ? s : 'smm';
  };

  const isFlowUrl = (u) => HUELLAS_SESSION_FLOW_RE.test(String(u || '').trim());

  const isAllowedUrl = (u) => {
    const s = String(u || '').trim();
    if (!s || isFlowUrl(s)) return false;
    if (/^about:blank$/i.test(s)) return true;
    try {
      const parsed = new URL(s);
      if (parsed.protocol === 'https:') return !isFlowUrl(parsed.href);
      if (parsed.protocol === 'http:') {
        const h = parsed.hostname.toLowerCase();
        return h === 'localhost' || h === '127.0.0.1';
      }
      return false;
    } catch {
      return false;
    }
  };

  const formatTabs = (tabs) =>
    (Array.isArray(tabs) ? tabs : [])
      .filter((t) => t && typeof t.id === 'number')
      .map((t) => ({
        tabId: t.id,
        url: String(t.pendingUrl || t.url || ''),
        title: String(t.title || ''),
        active: Boolean(t.active),
      }));

  const save = async () => {
    const obj = {};
    for (const [owner, rec] of windowsByOwner.entries()) {
      if (rec && typeof rec.windowId === 'number') obj[owner] = rec;
    }
    await world.saveStorage(storageKey, obj).catch(() => {});
  };

  const loaded = world
    .loadStorage(storageKey)
    .then((saved) => {
      if (chromeStarted || !saved || typeof saved !== 'object') return;
      for (const [owner, rec] of Object.entries(saved)) {
        const id = Number(rec && rec.windowId);
        if (Number.isInteger(id) && id > 0 && !windowsByOwner.has(owner)) {
          windowsByOwner.set(owner, { windowId: id, updatedAt: Number(rec.updatedAt) || world.now() });
        }
      }
    })
    .catch(() => {});

  const serializeOwner = (owner, fn) => {
    const prev = chainsByOwner.get(owner) || Promise.resolve();
    const next = prev.then(fn, fn);
    chainsByOwner.set(
      owner,
      next.then(
        () => undefined,
        () => undefined
      )
    );
    return next;
  };

  const isSafeSessionWindow = (w) => {
    if (!w || typeof w.id !== 'number') return false;
    if (w.type !== 'normal' || w.incognito) return false;
    if (typeof world.geminiWorkWindowId === 'function' && w.id === world.geminiWorkWindowId()) return false;
    const tabs = Array.isArray(w.tabs) ? w.tabs : [];
    // Never hijack or close a window if Raydel dragged Huellas Master into it
    if (tabs.some((t) => world.isAppTabUrl(t && (t.pendingUrl || t.url)))) return false;
    return true;
  };

  const getAliveWindow = async (owner) => {
    await loaded;
    const rec = windowsByOwner.get(owner);
    if (!rec || typeof rec.windowId !== 'number') return null;
    const w = await world.getWindow(rec.windowId).catch(() => null);
    if (!isSafeSessionWindow(w)) {
      windowsByOwner.delete(owner);
      await save();
      return null;
    }
    return w;
  };

  const isSessionWindowId = (windowId) => {
    if (typeof windowId !== 'number') return false;
    for (const rec of windowsByOwner.values()) {
      if (rec && rec.windowId === windowId) return true;
    }
    return false;
  };

  const onWindowRemoved = (windowId) => {
    let changed = false;
    for (const [owner, rec] of Array.from(windowsByOwner.entries())) {
      if (rec && rec.windowId === windowId) {
        windowsByOwner.delete(owner);
        changed = true;
      }
    }
    if (changed) void save();
  };

  const onChromeStartup = () => {
    chromeStarted = true;
    windowsByOwner.clear();
    void world.removeStorage(storageKey).catch(() => {});
  };

  const rectsOverlap = (a, b) =>
    Boolean(a && b) &&
    typeof a.left === 'number' &&
    typeof b.left === 'number' &&
    a.left < b.left + b.width &&
    b.left < a.left + a.width &&
    a.top < b.top + b.height &&
    b.top < a.top + a.height;

  const openTab = (task) => {
    const owner = normalizeOwner(task && task.owner);
    return serializeOwner(owner, async () => {
      const url = String((task && task.url) || '').trim();
      if (!isAllowedUrl(url)) {
        return {
          ok: false,
          owner,
          error: isFlowUrl(url)
            ? 'Google Flow nunca se opera desde la extensión de Chrome.'
            : 'URL no permitida en ventana de trabajo.',
        };
      }
      const existing = await getAliveWindow(owner);
      if (existing) {
        const tabsNow = Array.isArray(existing.tabs) ? existing.tabs : [];
        if (task && task.reuseUrl === true) {
          const match = tabsNow.find((t) => String(t && (t.pendingUrl || t.url || '')) === url);
          if (match && typeof match.id === 'number') {
            windowsByOwner.set(owner, { windowId: existing.id, updatedAt: world.now() });
            await save();
            return {
              ok: true,
              owner,
              windowId: existing.id,
              tabId: match.id,
              url: String(match.pendingUrl || match.url || url),
              createdWindow: false,
              reusedTab: true,
              tabs: formatTabs(tabsNow),
            };
          }
        }
        const tab = await world.createTab({
          windowId: existing.id,
          url,
          active: task && task.active === true,
        });
        if (!tab || typeof tab.id !== 'number') {
          return { ok: false, owner, windowId: existing.id, error: 'No se pudo crear la pestaña en la ventana de trabajo.' };
        }
        windowsByOwner.set(owner, { windowId: existing.id, updatedAt: world.now() });
        await save();
        const refreshed = await world.getWindow(existing.id).catch(() => existing);
        world.log('tab-opened', { owner, windowId: existing.id, tabId: tab.id, url: url.slice(0, 80) });
        return {
          ok: true,
          owner,
          windowId: existing.id,
          tabId: tab.id,
          url,
          createdWindow: false,
          reusedTab: false,
          tabs: formatTabs(refreshed && refreshed.tabs),
        };
      }

      // First tab for this owner: create ONE single normal Chrome window in the background (never steals focus).
      const before = await world.getLastFocusedWindow().catch(() => null);
      const created = await world.createWindow({
        url,
        type: 'normal',
        focused: false,
      });
      if (!created || typeof created.id !== 'number') {
        return { ok: false, owner, error: 'No se pudo abrir la ventana de trabajo en segundo plano.' };
      }
      windowsByOwner.set(owner, { windowId: created.id, updatedAt: world.now() });
      await save();
      if (before && before.focused && before.id !== created.id && rectsOverlap(created, before)) {
        await world.restoreWindowFocus(before.id).catch(() => {});
      }
      const tabs = Array.isArray(created.tabs) ? created.tabs : [];
      const firstTab = tabs[0] || null;
      world.log('window-opened', {
        owner,
        windowId: created.id,
        tabId: firstTab ? firstTab.id : null,
        url: url.slice(0, 80),
      });
      return {
        ok: true,
        owner,
        windowId: created.id,
        tabId: firstTab && typeof firstTab.id === 'number' ? firstTab.id : null,
        url,
        createdWindow: true,
        reusedTab: false,
        tabs: formatTabs(tabs),
      };
    });
  };

  const closeWindowOrTab = (task) => {
    const owner = normalizeOwner(task && task.owner);
    return serializeOwner(owner, async () => {
      const w = await getAliveWindow(owner);
      if (!w) {
        return { ok: true, owner, closed: false, alreadyClosed: true, windowId: null };
      }
      const reqTabId = task && typeof task.tabId === 'number' ? task.tabId : null;
      const tabs = Array.isArray(w.tabs) ? w.tabs : [];
      if (reqTabId !== null) {
        const target = tabs.find((t) => t && t.id === reqTabId);
        if (!target) {
          return {
            ok: false,
            owner,
            windowId: w.id,
            tabId: reqTabId,
            error: 'Esa pestaña no pertenece a la ventana de trabajo de esta sesión.',
          };
        }
        if (target.pinned) {
          return {
            ok: false,
            owner,
            windowId: w.id,
            tabId: reqTabId,
            error: 'No se cierra una pestaña fijada.',
          };
        }
        await world.removeTab(reqTabId);
        const remaining = tabs.length - 1;
        if (remaining <= 0) {
          windowsByOwner.delete(owner);
          await save();
        }
        world.log('tab-closed', { owner, windowId: w.id, tabId: reqTabId, remainingTabs: Math.max(0, remaining) });
        return {
          ok: true,
          owner,
          windowId: remaining > 0 ? w.id : null,
          tabId: reqTabId,
          closed: true,
          remainingTabs: Math.max(0, remaining),
        };
      }

      if (tabs.some((t) => t && t.pinned)) {
        return {
          ok: false,
          owner,
          windowId: w.id,
          error: 'La ventana tiene pestañas fijadas por el usuario; no se cierra automáticamente.',
        };
      }
      await world.removeWindow(w.id);
      windowsByOwner.delete(owner);
      await save();
      world.log('window-closed', { owner, windowId: w.id, closedTabs: tabs.length });
      return {
        ok: true,
        owner,
        windowId: w.id,
        closed: true,
        remainingTabs: 0,
      };
    });
  };

  const statusOf = async (task) => {
    await loaded;
    const raw = String((task && task.owner) || '').trim().toLowerCase();
    if (raw === 'all') {
      const out = {};
      for (const owner of Array.from(windowsByOwner.keys())) {
        const w = await getAliveWindow(owner);
        out[owner] = {
          open: Boolean(w),
          windowId: w ? w.id : null,
          tabs: w ? formatTabs(w.tabs) : [],
        };
      }
      return { ok: true, owner: 'all', open: Object.values(out).some((x) => x.open), windows: out };
    }
    const owner = normalizeOwner(raw);
    const w = await getAliveWindow(owner);
    return {
      ok: true,
      owner,
      open: Boolean(w),
      windowId: w ? w.id : null,
      tabs: w ? formatTabs(w.tabs) : [],
    };
  };

  const runTask = async (task) => {
    const action = String((task && task.action) || '').toUpperCase();
    if (action === 'OPEN') return openTab(task);
    if (action === 'CLOSE') return closeWindowOrTab(task);
    if (action === 'STATUS') return statusOf(task);
    return { ok: false, owner: normalizeOwner(task && task.owner), error: `Acción no soportada: ${action}` };
  };

  return {
    loaded,
    openTab,
    closeWindowOrTab,
    statusOf,
    runTask,
    isSessionWindowId,
    onWindowRemoved,
    onChromeStartup,
  };
}

// Live browser singleton when running inside background.js service worker
const huellasClaimedWorkWindowTaskIds = new Set();
let huellasSessionWorkWindowMgr = null;

if (typeof chrome !== 'undefined' && chrome.windows && chrome.tabs && chrome.storage) {
  const rawCreateTab =
    typeof huellasOrigTabsCreate === 'function' ? huellasOrigTabsCreate : chrome.tabs.create.bind(chrome.tabs);
  const rawCreateWindow =
    typeof huellasOrigWindowsCreate === 'function'
      ? huellasOrigWindowsCreate
      : chrome.windows.create.bind(chrome.windows);
  const rawUpdateWindow =
    typeof huellasOrigWindowsUpdate === 'function'
      ? huellasOrigWindowsUpdate
      : chrome.windows.update.bind(chrome.windows);

  huellasSessionWorkWindowMgr = huellasCreateSessionWorkWindowManager({
    now: () => Date.now(),
    log: (ev, data) => {
      try {
        if (typeof huellasDebugLog === 'function') huellasDebugLog(`bg:session-window-${ev}`, data);
      } catch {}
    },
    loadStorage: async (k) => {
      const o = await chrome.storage.local.get(k);
      return o ? o[k] : null;
    },
    saveStorage: (k, v) => chrome.storage.local.set({ [k]: v }),
    removeStorage: (k) => chrome.storage.local.remove(k),
    getWindow: (id) => chrome.windows.get(id, { populate: true }),
    getLastFocusedWindow: () => chrome.windows.getLastFocused({ windowTypes: ['normal'] }),
    createWindow: (props) => rawCreateWindow(props),
    createTab: (props) => rawCreateTab(props),
    removeTab: (tabId) => chrome.tabs.remove(tabId),
    removeWindow: (windowId) => chrome.windows.remove(windowId),
    restoreWindowFocus: (windowId) => rawUpdateWindow(windowId, { focused: true }),
    isAppTabUrl: (url) => (typeof huellasIsAppTabUrl === 'function' ? huellasIsAppTabUrl(url) : false),
    geminiWorkWindowId: () =>
      typeof huellasWorkWindow !== 'undefined' && huellasWorkWindow && typeof huellasWorkWindow.id === 'number'
        ? huellasWorkWindow.id
        : null,
  });

  chrome.windows.onRemoved.addListener((windowId) => {
    huellasSessionWorkWindowMgr.onWindowRemoved(windowId);
  });
  chrome.runtime.onStartup.addListener(() => {
    huellasSessionWorkWindowMgr.onChromeStartup();
  });
}

function huellasIsSessionWorkWindowId(windowId) {
  return Boolean(huellasSessionWorkWindowMgr && huellasSessionWorkWindowMgr.isSessionWindowId(windowId));
}

async function huellasReportSessionWorkWindowResult(requestId, payload) {
  try {
    await fetch('http://localhost:4200/api/extension/work-window/task-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, ...(payload || {}) }),
    });
  } catch {}
}

function huellasHandleSessionWorkWindowTasks(tasks, presence) {
  if (!huellasSessionWorkWindowMgr || !Array.isArray(tasks) || tasks.length === 0) return;
  for (const task of tasks) {
    if (!task || !task.id || huellasClaimedWorkWindowTaskIds.has(task.id)) continue;
    huellasClaimedWorkWindowTaskIds.add(task.id);
    fetch('http://localhost:4200/api/extension/work-window/task-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        hasAppWindow: Boolean(presence && presence.hasAppWindow),
        hasWorkspace: Boolean(presence && presence.hasWorkspace),
      }),
    })
      .then((r) => r.json())
      .catch(() => null)
      .then((claimRes) => {
        if (!claimRes || !claimRes.ok) {
          huellasClaimedWorkWindowTaskIds.delete(task.id);
          return;
        }
        return huellasSessionWorkWindowMgr
          .runTask(task)
          .then((result) => huellasReportSessionWorkWindowResult(task.id, result))
          .catch((err) =>
            huellasReportSessionWorkWindowResult(task.id, {
              ok: false,
              owner: task.owner,
              error: String((err && err.message) || err),
            })
          );
      });
  }
}
