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

/**
 * Picks where a new session work window (SMM, Video Auditor, etc.) should open so it NEVER covers Raydel's screen:
 * 1. Left half of `S2-L` when present (Gemini/Suno/Vids occupy the right half of `S2-L`; `S2-R` holds Antigravity/Claude).
 * 2. Any secondary display that does not contain Raydel's window (preferring external displays left-to-right).
 * 3. Single-screen fallback: normal unfocused side window (`single-screen-side`) so Suno/Flow Music keep running
 *    without stalling behind a minimized state and never inside Raydel's window.
 */
function huellasComputeSessionWorkBounds(displays, avoidRect) {
  const list = (Array.isArray(displays) ? displays : []).filter(
    (d) => d && d.workArea && Number(d.workArea.width) > 600 && Number(d.workArea.height) > 400
  );
  if (!list.length) return { place: 'single-screen-side' };

  const rectCenterIn = (r, area) => {
    if (!r || !area) return false;
    const cx = Number(r.left) + Number(r.width) / 2;
    const cy = Number(r.top) + Number(r.height) / 2;
    return cx >= area.left && cx < area.left + area.width && cy >= area.top && cy < area.top + area.height;
  };

  // 1. Prefer the left half of S2-L (leaving the right half free for Gemini/Suno/Vids and keeping off S2-R/main).
  const s2l = list.find((d) => String(d.name || '').trim().toUpperCase() === 'S2-L');
  if (s2l) {
    const a = s2l.workArea;
    const halfW = Math.floor(a.width / 2);
    return {
      left: Math.round(a.left),
      top: Math.round(a.top),
      width: Math.round(halfW),
      height: Math.round(a.height),
      place: 's2l-left-half',
    };
  }

  // 2. Any display without Raydel's Huellas Master / focused Chrome window (prefer external left-to-right).
  const avoidDisplay =
    (avoidRect && list.find((d) => rectCenterIn(avoidRect, d.workArea))) ||
    list.find((d) => Boolean(d.isPrimary)) ||
    null;
  const others = list.filter((d) => d !== avoidDisplay);
  if (others.length) {
    others.sort((a, b) => {
      const extDiff = Number(Boolean(a.isInternal)) - Number(Boolean(b.isInternal));
      if (extDiff !== 0) return extDiff;
      return a.workArea.left - b.workArea.left;
    });
    const a = others[0].workArea;
    const width = a.width >= 1600 ? Math.floor(a.width / 2) : a.width;
    return {
      left: Math.round(a.left),
      top: Math.round(a.top),
      width: Math.round(width),
      height: Math.round(a.height),
      place: 'other-screen',
    };
  }

  // 3. Single-screen fallback: open a normal unfocused window on one side (never minimized, so Suno/Flow Music do not stall).
  const single = list[0];
  const a = single.workArea;
  const width = Math.min(a.width, Math.max(760, Math.floor(a.width * 0.5)));
  const avoidOnRight = Boolean(avoidRect && Number.isFinite(Number(avoidRect.left)) && Number(avoidRect.left) >= a.left + a.width * 0.45);
  const left = avoidOnRight ? Math.round(a.left) : Math.round(a.left + a.width - width);
  return {
    left,
    top: Math.round(a.top),
    width: Math.round(width),
    height: Math.round(a.height),
    place: 'single-screen-side',
  };
}

function huellasCreateSessionWorkWindowManager(world) {
  const storageKey = HUELLAS_SESSION_WINDOWS_KEY;
  const windowsByOwner = new Map(); // owner -> { windowId, updatedAt }
  const chainsByOwner = new Map(); // owner -> Promise<void>
  let chromeStarted = false;

  const normalizeOwner = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(s) ? s : 'smm';
  };

  // Raydel (12/31 6:21 PM): allow Flow URLs strictly for silent tab placement/muting inside the work window;
  // zero content-script injection or chrome.debugger (kept blocked by HUELLAS_IS_FLOW_URL in background.js).
  const isAllowedUrl = (u) => {
    const s = String(u || '').trim();
    if (!s) return false;
    if (/^about:blank$/i.test(s)) return true;
    try {
      const parsed = new URL(s);
      if (parsed.protocol === 'https:') return true;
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
        muted: Boolean(t.mutedInfo && t.mutedInfo.muted),
      }));

  const isTabProtectedFromMute = (t) => {
    if (!t || typeof t.id !== 'number') return true;
    if (t.incognito || t.pinned) return true;
    if (typeof t.groupId === 'number' && t.groupId !== -1) return true;
    if (world.isAppTabUrl(t.url || '') || world.isAppTabUrl(t.pendingUrl || '')) return true;
    return false;
  };

  const isBlankOrNewTabUrl = (u) => {
    const s = String(u || '').trim();
    return !s || /^(?:about:blank|chrome:\/\/newtab\/?)$/i.test(s);
  };

  const getFreshTabInSafeWindow = async (windowId, tabId) => {
    if (typeof windowId !== 'number' || typeof tabId !== 'number') return { status: 'moved_or_unsafe' };
    let w;
    try {
      w = await world.getWindow(windowId);
    } catch {
      return { status: 'query_error' };
    }
    if (!isSafeSessionWindow(w)) return { status: 'moved_or_unsafe' };
    const tabs = Array.isArray(w.tabs) ? w.tabs : [];
    const fresh = tabs.find((t) => t && t.id === tabId && (t.windowId === undefined || t.windowId === windowId));
    return fresh ? { status: 'ok', window: w, tab: fresh } : { status: 'moved_or_unsafe' };
  };

  const muteSafeTab = async (t, expectedWindowId) => {
    if (!t || typeof t.id !== 'number') return { ok: false, skippedProtected: true, movedAway: false };
    let target = t;
    if (typeof expectedWindowId === 'number') {
      const check = await getFreshTabInSafeWindow(expectedWindowId, t.id);
      if (check.status === 'query_error') return { ok: false, skippedProtected: false, movedAway: false };
      if (check.status !== 'ok') return { ok: false, skippedProtected: true, movedAway: true };
      target = check.tab;
    }
    if (isTabProtectedFromMute(target)) return { ok: false, skippedProtected: true, movedAway: false };
    if (target.mutedInfo && target.mutedInfo.muted === true) return { ok: true, skippedProtected: false, movedAway: false };
    if (typeof world.muteTab !== 'function') return { ok: false, skippedProtected: false, movedAway: false };
    const updated = await Promise.resolve(world.muteTab(target.id)).catch(() => null);
    const confirmed = Boolean(updated && updated.mutedInfo && updated.mutedInfo.muted === true);
    return { ok: confirmed, skippedProtected: false, movedAway: false };
  };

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
    if (tabs.some((t) => t && (world.isAppTabUrl(t.url || '') || world.isAppTabUrl(t.pendingUrl || '')))) return false;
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

  const extractWindowRect = (b) => {
    if (!b || typeof b !== 'object') return {};
    const out = {};
    if (b.left !== undefined && b.left !== null && Number.isFinite(Number(b.left))) out.left = Math.round(Number(b.left));
    if (b.top !== undefined && b.top !== null && Number.isFinite(Number(b.top))) out.top = Math.round(Number(b.top));
    if (b.width !== undefined && b.width !== null && Number.isFinite(Number(b.width)) && Number(b.width) > 0) {
      out.width = Math.round(Number(b.width));
    }
    if (b.height !== undefined && b.height !== null && Number.isFinite(Number(b.height)) && Number(b.height) > 0) {
      out.height = Math.round(Number(b.height));
    }
    return out;
  };

  const openTab = (task) => {
    const owner = normalizeOwner(task && task.owner);
    return serializeOwner(owner, async () => {
      const url = String((task && task.url) || '').trim();
      if (!isAllowedUrl(url)) {
        return {
          ok: false,
          owner,
          error: 'URL no permitida en ventana de trabajo.',
        };
      }
      const existing = await getAliveWindow(owner);
      if (existing) {
        const tabsNow = Array.isArray(existing.tabs) ? existing.tabs : [];
        if (task && task.reuseUrl === true) {
          const match = tabsNow.find((t) => !isTabProtectedFromMute(t) && String(t && (t.pendingUrl || t.url || '')) === url);
          if (match && typeof match.id === 'number') {
            const muteRes = await muteSafeTab(match, existing.id);
            if (!muteRes.ok) {
              return {
                ok: false,
                owner,
                windowId: existing.id,
                tabId: match.id,
                error: 'No se pudo silenciar la pestaña de trabajo antes de reutilizarla.',
              };
            }
            windowsByOwner.set(owner, { windowId: existing.id, updatedAt: world.now() });
            await save();
            const refreshedReuse = await world.getWindow(existing.id).catch(() => existing);
            return {
              ok: true,
              owner,
              windowId: existing.id,
              tabId: match.id,
              url: String(match.pendingUrl || match.url || url),
              createdWindow: false,
              reusedTab: true,
              tabs: formatTabs(refreshedReuse && refreshedReuse.tabs),
            };
          }
        }
        const muteBeforeNavigate = typeof world.navigateTab === 'function' && !world.isAppTabUrl(url) && !/^about:blank$/i.test(url);
        const tab = await world.createTab({
          windowId: existing.id,
          url: muteBeforeNavigate ? 'about:blank' : url,
          active: task && task.active === true,
        });
        if (!tab || typeof tab.id !== 'number') {
          return { ok: false, owner, windowId: existing.id, error: 'No se pudo crear la pestaña en la ventana de trabajo.' };
        }
        const muteRes = await muteSafeTab(tab, existing.id);
        const allowProtectedApp = world.isAppTabUrl(url) && muteRes.skippedProtected && !muteRes.movedAway;
        if (!muteRes.ok && !allowProtectedApp) {
          if (muteBeforeNavigate) await cleanupCreatedBlankTab(existing.id, tab.id);
          return {
            ok: false,
            owner,
            windowId: existing.id,
            tabId: tab.id,
            error: 'No se pudo silenciar la pestaña de trabajo.',
          };
        }
        if (muteBeforeNavigate) {
          const freshCheck = await getFreshTabInSafeWindow(existing.id, tab.id);
          const freshTab = freshCheck.status === 'ok' ? freshCheck.tab : null;
          if (
            !freshTab ||
            isTabProtectedFromMute(freshTab) ||
            !(freshTab.mutedInfo && freshTab.mutedInfo.muted === true) ||
            !isBlankOrNewTabUrl(freshTab.pendingUrl || freshTab.url)
          ) {
            if (freshTab && isBlankOrNewTabUrl(freshTab.pendingUrl || freshTab.url)) {
              await cleanupCreatedBlankTab(existing.id, tab.id);
            }
            return {
              ok: false,
              owner,
              windowId: existing.id,
              tabId: null,
              error: 'La pestaña de trabajo dejó de ser segura, vacía o silenciada antes de navegar.',
            };
          }
          const navRes = await Promise.resolve(world.navigateTab(tab.id, url)).catch(() => null);
          if (!navRes) {
            await cleanupCreatedBlankTab(existing.id, tab.id);
            return {
              ok: false,
              owner,
              windowId: existing.id,
              tabId: null,
              error: 'No se pudo navegar la pestaña de trabajo a la URL solicitada.',
            };
          }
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

      // First tab for this owner: create ONE single normal Chrome window off Raydel's screen (or minimized on 1-screen Macs).
      const before = await world.getLastFocusedWindow().catch(() => null);
      const bounds =
        typeof world.getWorkBounds === 'function'
          ? await Promise.resolve(world.getWorkBounds({ owner, before })).catch(() => null)
          : null;
      const rect = extractWindowRect(bounds);
      const place = bounds && typeof bounds.place === 'string' ? bounds.place : 'default';
      const muteBeforeNavigate = typeof world.navigateTab === 'function' && !world.isAppTabUrl(url) && !/^about:blank$/i.test(url);
      const initialUrl = muteBeforeNavigate ? 'about:blank' : url;
      const attempts = [];
      if (bounds && bounds.state === 'minimized') {
        attempts.push({ url: initialUrl, type: 'normal', focused: false, state: 'minimized' });
        attempts.push({ url: initialUrl, type: 'normal', state: 'minimized' });
        attempts.push({ url: initialUrl, type: 'normal', focused: false });
      } else if (Object.keys(rect).length > 0) {
        attempts.push({ url: initialUrl, type: 'normal', focused: false, ...rect });
        attempts.push({ url: initialUrl, type: 'normal', focused: false });
      } else {
        attempts.push({ url: initialUrl, type: 'normal', focused: false });
      }

      let created = null;
      for (const props of attempts) {
        created = await world.createWindow(props).catch(() => null);
        if (created && typeof created.id === 'number') break;
      }
      if (!created || typeof created.id !== 'number') {
        return { ok: false, owner, error: 'No se pudo abrir la ventana de trabajo en segundo plano.' };
      }
      const tabs = Array.isArray(created.tabs) ? created.tabs : [];
      const allowProtectedAppWin = world.isAppTabUrl(url);
      for (const t of tabs) {
        const muteRes = await muteSafeTab(t, created.id);
        if (!muteRes.ok && !(allowProtectedAppWin && muteRes.skippedProtected && !muteRes.movedAway)) {
          for (const bt of tabs) {
            if (bt && typeof bt.id === 'number') await cleanupCreatedBlankTab(created.id, bt.id);
          }
          return {
            ok: false,
            owner,
            windowId: null,
            error: 'No se pudo silenciar la ventana de trabajo al abrirla.',
          };
        }
      }
      const firstTab = tabs[0] || null;
      if (muteBeforeNavigate) {
        const freshCheck =
          firstTab && typeof firstTab.id === 'number'
            ? await getFreshTabInSafeWindow(created.id, firstTab.id)
            : { status: 'moved_or_unsafe' };
        const freshTab = freshCheck.status === 'ok' ? freshCheck.tab : null;
        if (
          !freshTab ||
          isTabProtectedFromMute(freshTab) ||
          !(freshTab.mutedInfo && freshTab.mutedInfo.muted === true) ||
          !isBlankOrNewTabUrl(freshTab.pendingUrl || freshTab.url)
        ) {
          if (freshTab && isBlankOrNewTabUrl(freshTab.pendingUrl || freshTab.url)) {
            await cleanupCreatedBlankTab(created.id, firstTab.id);
          }
          return {
            ok: false,
            owner,
            windowId: null,
            tabId: null,
            error: 'La ventana de trabajo dejó de ser segura, vacía o silenciada antes de navegar.',
          };
        }
        const navRes = await Promise.resolve(world.navigateTab(firstTab.id, url)).catch(() => null);
        if (!navRes) {
          if (firstTab && typeof firstTab.id === 'number') await cleanupCreatedBlankTab(created.id, firstTab.id);
          return {
            ok: false,
            owner,
            windowId: null,
            tabId: null,
            error: 'No se pudo navegar la ventana de trabajo a la URL solicitada.',
          };
        }
      }
      windowsByOwner.set(owner, { windowId: created.id, updatedAt: world.now() });
      await save();
      // Only restore Chrome's own focused window if a non-minimized window overlapped it while Chrome already had focus;
      // when another app (e.g. Antigravity) has focus (`before.focused === false`), never pull Chrome to the front.
      if (
        created.state !== 'minimized' &&
        before &&
        before.focused &&
        before.id !== created.id &&
        rectsOverlap(created, before)
      ) {
        await world.restoreWindowFocus(before.id).catch(() => {});
      }
      const refreshedCreated = await world.getWindow(created.id).catch(() => created);
      const tabsAfterMute = Array.isArray(refreshedCreated && refreshedCreated.tabs) ? refreshedCreated.tabs : tabs;
      world.log('window-opened', {
        owner,
        windowId: created.id,
        tabId: firstTab ? firstTab.id : null,
        place,
        asked: bounds && bounds.state === 'minimized' ? { state: 'minimized' } : rect,
        state: created.state || 'normal',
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
        tabs: formatTabs(tabsAfterMute),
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

  const cleanupCreatedBlankTab = async (windowId, tabId) => {
    if (typeof windowId !== 'number' || typeof tabId !== 'number') return;
    const w = await world.getWindow(windowId).catch(() => null);
    const tabs = w && Array.isArray(w.tabs) ? w.tabs : [];
    const target = tabs.find((t) => t && t.id === tabId && (t.windowId === undefined || t.windowId === windowId));
    if (!target || isTabProtectedFromMute(target)) return;
    const currentUrl = String(target.pendingUrl || target.url || '').trim();
    if (currentUrl && !/^(?:about:blank|chrome:\/\/newtab\/?)$/i.test(currentUrl)) return;
    await world.removeTab(tabId).catch(() => {});
  };
  const matchesUrlPrefix = (url, prefix) => {
    const u = String(url || '').trim();
    const p = String(prefix || '').trim();
    if (!u || !p || !u.startsWith(p)) return false;
    if (u.length === p.length || p.endsWith('/')) return true;
    const next = u.charAt(p.length);
    return next === '/' || next === '?' || next === '#';
  };

  const muteWindowOrTab = (task) => {
    const owner = normalizeOwner(task && task.owner);
    return serializeOwner(owner, async () => {
      const reqTabId = task && typeof task.tabId === 'number' ? task.tabId : null;
      const urlPrefix = task && typeof task.urlPrefix === 'string' ? task.urlPrefix.trim() : '';
      const w = await getAliveWindow(owner);
      if (!w) {
        return {
          ok: false,
          owner,
          windowId: null,
          ...(reqTabId !== null ? { tabId: reqTabId } : {}),
          mutedCount: 0,
          mutedTabIds: [],
          error: 'No hay ventana de trabajo abierta para esta sesión.',
        };
      }
      const tabs = Array.isArray(w.tabs) ? w.tabs : [];
      const mutedIds = new Set();
      let failedCount = 0;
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
        if (isTabProtectedFromMute(target)) {
          return {
            ok: false,
            owner,
            windowId: w.id,
            tabId: reqTabId,
            error: 'Esa pestaña está protegida y no se silencia automáticamente.',
          };
        }
        const muteRes = await muteSafeTab(target, w.id);
        if (!muteRes.ok) failedCount += 1;
        else mutedIds.add(target.id);
      } else {
        for (const t of tabs) {
          if (!t || typeof t.id !== 'number') continue;
          if (urlPrefix && !matchesUrlPrefix(t.pendingUrl || t.url || '', urlPrefix)) continue;
          const muteRes = await muteSafeTab(t, w.id);
          if (!muteRes.ok && !muteRes.skippedProtected) failedCount += 1;
          else if (muteRes.ok) mutedIds.add(t.id);
        }
      }
      const mutedTabIds = Array.from(mutedIds);
      world.log('tabs-muted', {
        owner,
        windowId: w.id,
        mutedCount: mutedTabIds.length,
        failedCount,
        urlPrefix: urlPrefix.slice(0, 80),
      });
      if (failedCount > 0) {
        return {
          ok: false,
          owner,
          windowId: w.id,
          mutedCount: mutedTabIds.length,
          mutedTabIds,
          error: 'No se pudo silenciar una o más pestañas de trabajo.',
        };
      }
      return {
        ok: true,
        owner,
        windowId: w.id,
        mutedCount: mutedTabIds.length,
        mutedTabIds,
      };
    });
  };

  const runTask = async (task) => {
    const action = String((task && task.action) || '').toUpperCase();
    if (action === 'OPEN') return openTab(task);
    if (action === 'CLOSE') return closeWindowOrTab(task);
    if (action === 'STATUS') return statusOf(task);
    if (action === 'MUTE') return muteWindowOrTab(task);
    return { ok: false, owner: normalizeOwner(task && task.owner), error: `Acción no soportada: ${action}` };
  };

  return {
    loaded,
    openTab,
    closeWindowOrTab,
    muteWindowOrTab,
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

async function huellasSessionWorkWindowBounds(ctx) {
  try {
    const displays =
      typeof huellasGetDisplaysInfo === 'function'
        ? await huellasGetDisplaysInfo()
        : await new Promise((resolve) => {
            try {
              chrome.system.display.getInfo((d) => {
                void chrome.runtime.lastError;
                resolve(Array.isArray(d) ? d : []);
              });
            } catch {
              resolve([]);
            }
          });
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const isApp = (u) => (typeof huellasIsAppTabUrl === 'function' ? huellasIsAppTabUrl(u) : false);
    const inGroup = (t) => (typeof huellasTabInGroup === 'function' ? huellasTabInGroup(t) : false);
    const appTab = tabs.find((t) => !t.incognito && isApp(t.pendingUrl || t.url) && !inGroup(t)) || null;
    const appWin = appTab ? await chrome.windows.get(appTab.windowId).catch(() => null) : null;
    const before = ctx && ctx.before;
    const avoidWin =
      appWin && appWin.state !== 'minimized'
        ? appWin
        : before && before.state !== 'minimized'
          ? before
          : null;
    const avoidRect = avoidWin
      ? { left: avoidWin.left, top: avoidWin.top, width: avoidWin.width, height: avoidWin.height }
      : null;
    return huellasComputeSessionWorkBounds(displays, avoidRect);
  } catch {
    return { place: 'single-screen-side' };
  }
}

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
  const rawUpdateTab =
    typeof huellasOrigTabsUpdate === 'function' ? huellasOrigTabsUpdate : chrome.tabs.update.bind(chrome.tabs);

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
    getWorkBounds: (ctx) => huellasSessionWorkWindowBounds(ctx),
    createWindow: (props) => rawCreateWindow(props),
    createTab: (props) => rawCreateTab(props),
    muteTab: (tabId) => rawUpdateTab(tabId, { muted: true }),
    navigateTab: (tabId, url) => rawUpdateTab(tabId, { url }),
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
