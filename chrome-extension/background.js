// ============================================================================
// BLOQUEO TOTAL DE GOOGLE FLOW (v2.9.27): Flow detecta la automatización, así que
// la extensión NO inyecta scripts ni adjunta chrome.debugger en páginas de Flow
// (flow.google.com / labs.google). Los prompts se pegan a mano en Flow.
// ============================================================================
const HUELLAS_IS_FLOW_URL = (u) =>
  /^https:\/\/(?:[a-z0-9-]+\.)?flow\.google\.com(?:\/|$)|^https:\/\/labs\.google(?:\/|$)/i.test(
    String(u || '')
  );
async function huellasTabIsFlow(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    const t = await chrome.tabs.get(tabId);
    return HUELLAS_IS_FLOW_URL(t.url) || HUELLAS_IS_FLOW_URL(t.pendingUrl);
  } catch {
    return false;
  }
}
// Hidden Gemini tabs kept awake for an order: tabId -> hold (see huellasEnsureGeminiTabAwake further down)
// Google Vids production orders (12/15/2026): their driver lives in its own file
try {
  importScripts('vids-producer.js');
} catch (e) {
  console.warn('[Huellas Bridge] vids-producer.js no cargó:', e);
}
const huellasAwakeHolds = new Map();
let huellasRawDebuggerAttach = null;
let huellasRawDebuggerDetach = null;
(() => {
  const origExec = chrome.scripting.executeScript.bind(chrome.scripting);
  chrome.scripting.executeScript = async (injection, ...rest) => {
    if (injection?.target && (await huellasTabIsFlow(injection.target.tabId))) {
      console.warn('[Huellas] Bloqueado: la extensión no actúa en Google Flow.');
      return [];
    }
    return origExec(injection, ...rest);
  };
  const origAttach = chrome.debugger.attach.bind(chrome.debugger);
  chrome.debugger.attach = async (target, ...rest) => {
    let blocked = await huellasTabIsFlow(target?.tabId);
    if (!blocked && target?.targetId) {
      try {
        const all = await chrome.debugger.getTargets();
        const info = (all || []).find((x) => x.id === target.targetId);
        blocked = !!info && (HUELLAS_IS_FLOW_URL(info.url) || (await huellasTabIsFlow(info.tabId)));
      } catch {}
    }
    if (blocked) throw new Error('[Huellas] Bloqueado: la extensión no actúa en Google Flow.');
    return origAttach(target, ...rest);
  };
  // While a hidden Gemini tab is being kept awake (see huellasEnsureGeminiTabAwake) the debugger session
  // belongs to that hold: any other step that attaches to the same tab reuses it, and its detach does not
  // end it (the hold detaches when the order has been sent).
  const guardedAttach = chrome.debugger.attach;
  const origDetach = chrome.debugger.detach.bind(chrome.debugger);
  huellasRawDebuggerAttach = guardedAttach;
  huellasRawDebuggerDetach = origDetach;
  chrome.debugger.attach = async (target, ...rest) => {
    const hold = typeof target?.tabId === 'number' ? huellasAwakeHolds.get(target.tabId) : null;
    if (hold) {
      if (hold.attaching) await hold.attaching.catch(() => {});
      if (hold.attached) {
        hold.borrowers += 1;
        return undefined;
      }
    }
    return guardedAttach(target, ...rest);
  };
  chrome.debugger.detach = async (target, ...rest) => {
    const hold = typeof target?.tabId === 'number' ? huellasAwakeHolds.get(target.tabId) : null;
    if (hold && hold.attached) {
      hold.borrowers = Math.max(0, hold.borrowers - 1);
      return undefined;
    }
    return origDetach(target, ...rest);
  };
})();

// ---- One service at a time in front (2.9.96, 12/16/2026) ----
// (12/24/2026: 'suno' is whoever makes the music, Flow Music too: with its window covered, a song took 4 minutes
// instead of 1 and finished 27 s after the window was raised.)
// Suno only works with its tab on screen (its list, Studio's export), and a Gemini order that brought its own tab
// to the front left the Suno song halfway in Studio (Video 35, song 05). Whichever of Suno, Gemini and Google Vids
// is in front for an order now holds the front: while it does, the extension does not show another tab in that
// window, nor another service's tab anywhere, nor bring another window over it. Gemini and Vids keep working
// hidden (the debugger keeps the tab drawn); Suno waits for the front (it asks again every 45 s).
// The hold ends with the order (answer, song or error), when the tab leaves its site or closes, when a Gemini or
// Vids tab stops being the one shown in its window, or after a while without news (Suno 12 min, others 15 min).
const HUELLAS_FRONT_LOCK_KEY = 'huellasFrontLock';
const HUELLAS_FRONT_LOCK_MAX_MS = { suno: 12 * 60 * 1000, gemini: 15 * 60 * 1000, vids: 15 * 60 * 1000 };
let huellasFrontLock = null; // { owner: 'suno' | 'gemini' | 'vids', tabId, windowId, at }
const huellasOrigTabsUpdate = chrome.tabs.update.bind(chrome.tabs);
const huellasOrigTabsCreate = chrome.tabs.create.bind(chrome.tabs);
const huellasOrigWindowsCreate = chrome.windows.create.bind(chrome.windows);
const huellasOrigWindowsUpdate = chrome.windows.update.bind(chrome.windows);
function huellasFrontServiceOf(url) {
  const u = String(url || '');
  if (/^https:\/\/([a-z0-9-]+\.)?(suno\.com|flowmusic\.app|producer\.ai)(\/|$)/i.test(u)) return 'suno';
  if (/^https:\/\/gemini\.google\.com(\/|$)/i.test(u)) return 'gemini';
  if (/^https:\/\/docs\.google\.com\/videos(\/|$)/i.test(u) || /^https:\/\/vids\.google\.com(\/|$)/i.test(u)) return 'vids';
  return '';
}
function huellasFrontLockSave() {
  chrome.storage.session.set({ [HUELLAS_FRONT_LOCK_KEY]: huellasFrontLock }).catch(() => {});
}
chrome.storage.session
  .get(HUELLAS_FRONT_LOCK_KEY)
  .then((o) => {
    if (!huellasFrontLock && o && o[HUELLAS_FRONT_LOCK_KEY]) huellasFrontLock = o[HUELLAS_FRONT_LOCK_KEY];
  })
  .catch(() => {});
function huellasFrontLockSet(owner, tab, why) {
  if (!tab || typeof tab.id !== 'number') return;
  const same = huellasFrontLock && huellasFrontLock.tabId === tab.id && huellasFrontLock.owner === owner;
  huellasFrontLock = { owner, tabId: tab.id, windowId: tab.windowId, at: Date.now() };
  huellasFrontLockSave();
  if (!same) huellasDebugLog('bg:front-lock', { owner, tabId: tab.id, why: String(why || '') });
}
function huellasFrontLockRelease(tabId, why) {
  if (!huellasFrontLock) return;
  if (tabId != null && huellasFrontLock.tabId !== tabId) return;
  huellasDebugLog('bg:front-lock-released', { owner: huellasFrontLock.owner, tabId: huellasFrontLock.tabId, why: String(why || '') });
  huellasFrontLock = null;
  huellasFrontLockSave();
}
async function huellasFrontLockLive() {
  const L = huellasFrontLock;
  if (!L) return null;
  if (Date.now() - (Number(L.at) || 0) > (HUELLAS_FRONT_LOCK_MAX_MS[L.owner] || 15 * 60 * 1000)) {
    huellasFrontLockRelease(L.tabId, 'expired');
    return null;
  }
  try {
    const t = await chrome.tabs.get(L.tabId);
    if (huellasFrontServiceOf(t.url || t.pendingUrl) !== L.owner) {
      huellasFrontLockRelease(L.tabId, 'left-site');
      return null;
    }
    L.windowId = t.windowId;
    return L;
  } catch {
    huellasFrontLockRelease(L.tabId, 'tab-gone');
    return null;
  }
}
// Would showing this tab take the front from the service that holds it?
async function huellasFrontBlocks(tabId) {
  const L = await huellasFrontLockLive();
  if (!L || L.tabId === tabId) return null;
  const target = await chrome.tabs.get(tabId).catch(() => null);
  if (!target) return null;
  const svc = huellasFrontServiceOf(target.url || target.pendingUrl);
  if (target.windowId === L.windowId || (svc && svc !== L.owner)) return { L, target, svc };
  return null;
}
chrome.tabs.update = async (tabId, props, ...rest) => {
  try {
    if (typeof tabId === 'number' && props && props.active === true) {
      const b = await huellasFrontBlocks(tabId);
      if (b) {
        huellasDebugLog('bg:front-lock-blocked', { holder: b.L.owner, holderTab: b.L.tabId, tabId, svc: b.svc });
        const { active, highlighted, ...others } = props;
        if (Object.keys(others).length) return huellasOrigTabsUpdate(tabId, others, ...rest);
        return b.target;
      }
      const t = await chrome.tabs.get(tabId).catch(() => null);
      const svc = t ? huellasFrontServiceOf(t.url || t.pendingUrl) : '';
      if (svc) huellasFrontLockSet(svc, t, 'shown');
    }
  } catch {}
  return huellasOrigTabsUpdate(tabId, props, ...rest);
};
chrome.tabs.create = async (props, ...rest) => {
  try {
    if (props && props.active !== false) {
      const L = await huellasFrontLockLive();
      const svc = huellasFrontServiceOf(props.url);
      if (L && (svc ? svc !== L.owner : props.windowId === L.windowId)) {
        huellasDebugLog('bg:front-lock-blocked', { holder: L.owner, holderTab: L.tabId, create: String(props.url || '').slice(0, 80) });
        return huellasOrigTabsCreate({ ...props, active: false }, ...rest);
      }
    }
  } catch {}
  return huellasOrigTabsCreate(props, ...rest);
};
chrome.windows.update = async (windowId, props, ...rest) => {
  try {
    if (props && props.focused === true) {
      const L = await huellasFrontLockLive();
      if (L && windowId !== L.windowId) {
        huellasDebugLog('bg:front-lock-blocked', { holder: L.owner, holderTab: L.tabId, windowId });
        const { focused, drawAttention, ...others } = props;
        if (Object.keys(others).length) return huellasOrigWindowsUpdate(windowId, others, ...rest);
        return chrome.windows.get(windowId).catch(() => undefined);
      }
    }
  } catch {}
  return huellasOrigWindowsUpdate(windowId, props, ...rest);
};
// A Gemini or Vids tab stops holding the front once another tab is shown in its window (its order returned to
// the user's tab, or the user moved on); Suno keeps it until its song ends
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const L = huellasFrontLock;
  if (L && L.owner !== 'suno' && L.windowId === windowId && L.tabId !== tabId) {
    huellasFrontLockRelease(L.tabId, 'other-tab-shown');
  }
});
chrome.tabs.onRemoved.addListener((closedTabId) => huellasFrontLockRelease(closedTabId, 'tab-closed'));
// Work tabs (Gemini, Suno, Vids…) close when their job is over and Huellas Master keeps one tab (12/16/2026): its own
// file, loaded after the wrappers above so that it sees each chrome.tabs.create as the code made it
try {
  importScripts('work-tabs.js');
} catch (e) {
  console.warn('[Huellas Bridge] work-tabs.js no cargó:', e);
}
// Long questions to Gemini web, each in a tab of its own (12/24/2026): code and investigations of many minutes
try {
  importScripts('long-asks.js');
} catch (e) {
  console.warn('[Huellas Bridge] long-asks.js no cargó:', e);
}
// Dedicated reusable background window per session (SMM, Video Auditor… — 12/27/2026): zero raw CDP :9222 sockets
try {
  importScripts('session-work-window.js');
} catch (e) {
  console.warn('[Huellas Bridge] session-work-window.js no cargó:', e);
}

// ============================================================================
// HUELLAS MASTER — BACKGROUND SERVICE WORKER (v2.5.4)
// 1. Inyecta el prompt en el editor inferior de Google Flow ANTES de adjuntar debugger
//    (usando el selector y ordenamiento exacto por bottom que sí pega el texto en pantalla).
// 2. Adjunta chrome.debugger, espera 350ms a que baje la barra superior, verifica que el
//    texto siga en la caja (sin Backspace ni Escape que lo borren) y hace clic físico
//    (isTrusted: true) EXCLUSIVAMENTE sobre button.generate-icon-button + Enter físico.
// 3. Desactiva la descarga automática en segundo plano de imágenes en Referencias para
//    jamás descargar imágenes antiguas de otros proyectos.
// ============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// which copy of the extension is running (a reload can be put off while an order is open)
setTimeout(() => {
  try {
    huellasDebugLog('bg:started', { version: chrome.runtime.getManifest().version, fresh: huellasSwFresh });
  } catch {}
}, 1500);

async function getConnectedAiTabsInWindow(windowId) {
  try {
    const queryOpts = typeof windowId === 'number' ? { windowId } : { currentWindow: true };
    const windowTabs = await chrome.tabs.query(queryOpts);
    const allTabs = await chrome.tabs.query({}).catch(() => windowTabs);

    const isFlowTabUrl = (url) => {
      if (!url) return false;
      const lower = url.toLowerCase();
      return (
        lower.includes('flow.google.com') ||
        (lower.includes('labs.google') && lower.includes('flow'))
      );
    };

    const mapGemini = (t) => ({
      id: t.id,
      windowId: t.windowId,
      title:
        (t.title || 'Google Gemini').replace(/ - Google Gemini$/i, '').trim() ||
        'Google Gemini',
      url: t.url,
    });

    const mapFlow = (t) => ({
      id: t.id,
      windowId: t.windowId,
      active: Boolean(t.active),
      title:
        (t.title || 'Google Flow').replace(/^Google Flow - /i, '').trim() ||
        'Google Flow',
      url: t.url,
    });

    const sortFlowTabs = (list) =>
      [...list].sort((a, b) => {
        const aAbout = /\/about(\/|$|\?)/i.test(a.url || '') ? 1 : 0;
        const bAbout = /\/about(\/|$|\?)/i.test(b.url || '') ? 1 : 0;
        if (aAbout !== bAbout) return aAbout - bAbout;
        const aProj = /\/project\//i.test(a.url || '') ? 0 : 1;
        const bProj = /\/project\//i.test(b.url || '') ? 0 : 1;
        if (aProj !== bProj) return aProj - bProj;
        if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
        return (b.id || 0) - (a.id || 0);
      });

    let geminiTabs = windowTabs
      .filter((t) => t.url && t.url.startsWith('https://gemini.google.com/') && !isGroupedForeignGeminiTab(t))
      .map(mapGemini);
    if (geminiTabs.length === 0) {
      geminiTabs = allTabs
        .filter((t) => t.url && t.url.startsWith('https://gemini.google.com/') && !isGroupedForeignGeminiTab(t))
        .map(mapGemini);
    }

    let flowTabs = sortFlowTabs(windowTabs.filter((t) => isFlowTabUrl(t.url)).map(mapFlow));
    if (flowTabs.length === 0) {
      flowTabs = sortFlowTabs(allTabs.filter((t) => isFlowTabUrl(t.url)).map(mapFlow));
    }

    const isMusicTabUrl = (url) => {
      if (!url) return false;
      const lower = url.toLowerCase();
      return (
        lower.includes('flowmusic.app') ||
        lower.includes('producer.ai') ||
        lower.includes('suno.com')
      );
    };

    const mapMusicTab = (t) => ({
      id: t.id,
      windowId: t.windowId,
      title:
        (t.title || (t.url && t.url.includes('flowmusic') ? 'Flow Music' : 'Flow Music')).trim() ||
        'Flow Music',
      url: t.url,
    });

    const sortMusicTabs = (list) =>
      [...list].sort((a, b) => {
        const aFlowMusic = (a.url || '').toLowerCase().includes('flowmusic.app') ? 0 : 1;
        const bFlowMusic = (b.url || '').toLowerCase().includes('flowmusic.app') ? 0 : 1;
        if (aFlowMusic !== bFlowMusic) return aFlowMusic - bFlowMusic;
        return (b.id || 0) - (a.id || 0);
      });

    let sunoTabs = sortMusicTabs(
      windowTabs.filter((t) => isMusicTabUrl(t.url)).map(mapMusicTab)
    );
    if (sunoTabs.length === 0) {
      sunoTabs = sortMusicTabs(
        allTabs.filter((t) => isMusicTabUrl(t.url)).map(mapMusicTab)
      );
    }

    return { geminiTabs, flowTabs, sunoTabs };
  } catch {
    return { geminiTabs: [], flowTabs: [], sunoTabs: [] };
  }
}

async function ensureFlowMusicAntiAutoplayInMainWorld(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        try {
          if (window.__HUELLAS_FLOWMUSIC_MAIN_INSTALLED__) return;
          window.__HUELLAS_FLOWMUSIC_MAIN_INSTALLED__ = true;
          window.__HUELLAS_FLOWMUSIC_ANTI_AUTOPLAY__ = true;
          window.__HUELLAS_FLOWMUSIC_NET_HOOK__ = true;
          window.__HUELLAS_FLOWMUSIC_URLS__ = window.__HUELLAS_FLOWMUSIC_URLS__ || new Set();

          const publishUrls = () => {
            try {
              document.documentElement.setAttribute(
                'data-huellas-flowmusic-urls',
                JSON.stringify(Array.from(window.__HUELLAS_FLOWMUSIC_URLS__))
              );
            } catch {}
          };

          const isBlockedNonMediaUrl = (u) => {
            if (!u || typeof u !== 'string') return true;
            const clean = u.trim().toLowerCase();
            if (!clean) return true;
            if (
              clean.includes('/cdn-cgi/') ||
              clean.includes('cloudflareinsights') ||
              (clean.includes('rum') && clean.includes('cloudflare'))
            ) {
              return true;
            }
            if (
              clean.includes('/_next/') ||
              clean.includes('/static/') ||
              clean.includes('/api/auth') ||
              clean.includes('/api/trpc')
            ) {
              return true;
            }
            const noQ = clean.split(/[?#]/)[0];
            return /\.(?:js|css|json|html|png|jpe?g|svg|ico|webp|map|txt|woff2?|ttf)$/i.test(noQ);
          };

          const isGenuineAudioUrl = (u) => {
            if (isBlockedNonMediaUrl(u)) return false;
            const clean = u.trim().toLowerCase();
            const noQ = clean.split(/[?#]/)[0];
            if (
              /\.(?:mp3|m4a|wav|aac|webm|ogg|flac|opus)$/i.test(noQ) ||
              /[?&](?:format|ext|type|mime)=(?:audio\/)?(?:mp3|m4a|mpeg|wav|aac|ogg|flac|webm)\b/i.test(
                clean
              )
            ) {
              return true;
            }
            if (clean.startsWith('blob:')) return true;
            if (
              (clean.includes('storage.googleapis.com') || clean.includes('googleusercontent.com')) &&
              (clean.includes('/clips/') ||
                clean.includes('/tracks/') ||
                clean.includes('/audio') ||
                clean.includes('producer-app-public') ||
                clean.includes('flowmusic') ||
                clean.includes('suno'))
            ) {
              return true;
            }
            if (
              (clean.includes('flowmusic.app') ||
                clean.includes('producer.ai') ||
                clean.includes('suno.com') ||
                clean.includes('suno.ai')) &&
              /\/(?:audio|stream|download|clips?|tracks?|songs?|generation|music|api\/audio)\b/i.test(
                noQ
              )
            ) {
              return true;
            }
            return false;
          };

          const addAudioUrl = (rawUrl, verifiedAudioStream = false) => {
            if (!rawUrl || typeof rawUrl !== 'string') return false;
            const candidate = rawUrl.trim();
            if (!candidate || isBlockedNonMediaUrl(candidate)) return false;
            if (!verifiedAudioStream && !isGenuineAudioUrl(candidate)) return false;
            if (!(candidate.startsWith('http') || candidate.startsWith('blob:'))) return false;
            if (window.__HUELLAS_FLOWMUSIC_URLS__.has(candidate)) return false;
            window.__HUELLAS_FLOWMUSIC_URLS__.add(candidate);
            publishUrls();
            return true;
          };

          const audioUrlRegex =
            /https?:\/\/[^\s"'<>\\]+?\.(?:m4a|mp3|wav|aac|webm|ogg|flac|opus)(?:\?[^\s"'<>\\]*)?/gi;
          const gcsAudioRegex =
            /https?:\/\/(?:storage\.googleapis\.com|[^\s"'<>\\]*googleusercontent\.com)\/(?:producer-app-public\/[^\s"'<>\\]+|[^\s"'<>\\]+?(?:\/(?:clips|tracks|audio)\/[^\s"'<>\\]+|\.(?:m4a|mp3|wav|aac|webm|ogg|flac|opus)(?:\?[^\s"'<>\\]*)?))/gi;
          const serviceAudioRegex =
            /https?:\/\/(?:cdn[12]?\.suno\.ai|[a-zA-Z0-9_.-]+\.(?:flowmusic\.app|producer\.ai|suno\.com))\/[^\s"'<>\\]+?(?:\.(?:m4a|mp3|wav|aac|webm|ogg|flac|opus)(?:\?[^\s"'<>\\]*)?|\/(?:audio|stream|download|clips?|tracks?|songs?|generation|music)\/[^\s"'<>\\]+)/gi;
          const blobRegex = /blob:https?:\/\/[^\s"'<>\\]+/gi;

          const extractClipUrlsFromText = (txt) => {
            if (!txt || typeof txt !== 'string' || txt.includes('/cdn-cgi/')) return;
            let added = false;
            for (const rx of [audioUrlRegex, gcsAudioRegex, serviceAudioRegex, blobRegex]) {
              rx.lastIndex = 0;
              let m;
              while ((m = rx.exec(txt)) !== null) {
                if (isGenuineAudioUrl(m[0]) && !window.__HUELLAS_FLOWMUSIC_URLS__.has(m[0])) {
                  window.__HUELLAS_FLOWMUSIC_URLS__.add(m[0]);
                  added = true;
                }
              }
            }
            if (added) publishUrls();
          };

          // 1. Hook URL.createObjectURL to detect audio blobs
          try {
            const origCreateObjectURL = URL.createObjectURL;
            if (typeof origCreateObjectURL === 'function') {
              URL.createObjectURL = function (obj) {
                const url = origCreateObjectURL.apply(this, arguments);
                try {
                  if (
                    url &&
                    obj &&
                    (String(obj.type || '').includes('audio') ||
                      String(obj.type || '').includes('octet-stream'))
                  ) {
                    addAudioUrl(url, true);
                  }
                } catch {}
                return url;
              };
            }
          } catch {}

          // 2. Hook window.fetch by Content-Type (binary audio URLs direct; text() only for JSON/text)
          try {
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
              window.fetch = async function (...args) {
                const res = await origFetch.apply(this, args);
                try {
                  const ct = String(res?.headers?.get?.('content-type') || '').toLowerCase();
                  if (
                    ct.startsWith('audio/') ||
                    ct === 'application/ogg' ||
                    ct.includes('audio/mpeg') ||
                    ct.includes('audio/mp4')
                  ) {
                    if (res.url) addAudioUrl(res.url, true);
                  } else if (ct.includes('json') || ct.startsWith('text/')) {
                    const clone = res.clone();
                    clone
                      .text()
                      .then((t) => extractClipUrlsFromText(t))
                      .catch(() => {});
                  }
                } catch {}
                return res;
              };
            }
          } catch {}

          // 3. Intercept HTMLMediaElement.src & .play() for URL capture + anti-autoplay
          const mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
          if (mediaProto) {
            const srcDesc = Object.getOwnPropertyDescriptor(mediaProto, 'src');
            if (srcDesc && typeof srcDesc.set === 'function') {
              Object.defineProperty(mediaProto, 'src', {
                configurable: true,
                enumerable: true,
                get: srcDesc.get,
                set(val) {
                  try {
                    if (typeof val === 'string') addAudioUrl(val, this.tagName === 'AUDIO');
                  } catch {}
                  return srcDesc.set.call(this, val);
                },
              });
            }

            const origPlay = mediaProto.play;
            if (typeof origPlay === 'function') {
              mediaProto.play = function (...playArgs) {
                try {
                  const currentUrl = this.currentSrc || this.src || '';
                  if (currentUrl) addAudioUrl(currentUrl, this.tagName === 'AUDIO');
                  const isSynthetic =
                    document.documentElement.getAttribute('data-huellas-synthetic-click') === '1';
                  const lastManual = Number(
                    document.documentElement.getAttribute('data-huellas-last-manual-play') || '0'
                  );
                  const isManualPlay = !isSynthetic && Date.now() - lastManual < 1800;
                  if (!isManualPlay) {
                    this.muted = true;
                    this.volume = 0;
                    try {
                      this.pause();
                    } catch {}
                    return Promise.resolve();
                  }
                  this.muted = false;
                  if (this.volume === 0) this.volume = 1;
                } catch {}
                return origPlay.apply(this, playArgs);
              };
            }
          }

          // 4. Lightweight shallow React props & audio element scanner (zero Fiber JSON.stringify)
          const inspectShallowAudioProps = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            const checkKeys = (target) => {
              if (!target || typeof target !== 'object') return;
              for (const propName of [
                'src',
                'audioUrl',
                'audio_url',
                'streamUrl',
                'stream_url',
                'downloadUrl',
                'download_url',
                'mediaUrl',
                'url',
              ]) {
                const v = target[propName];
                if (typeof v === 'string') addAudioUrl(v);
              }
            };
            checkKeys(obj);
            for (const nestedKey of ['clip', 'track', 'song', 'item', 'audio', 'data']) {
              if (obj[nestedKey] && typeof obj[nestedKey] === 'object') {
                checkKeys(obj[nestedKey]);
              }
            }
          };

          setInterval(() => {
            try {
              const els = document.querySelectorAll(
                'audio, source, [data-track-id], [data-clip-id], main [role="listitem"], main [role="row"]'
              );
              for (const el of els) {
                if (el.src) addAudioUrl(el.src, el.tagName === 'AUDIO' || el.tagName === 'SOURCE');
                if (el.currentSrc) {
                  addAudioUrl(el.currentSrc, el.tagName === 'AUDIO' || el.tagName === 'SOURCE');
                }
                for (const k of Object.keys(el)) {
                  if (k.startsWith('__reactProps$')) {
                    inspectShallowAudioProps(el[k]);
                  } else if (k.startsWith('__reactFiber$') && el[k]?.memoizedProps) {
                    inspectShallowAudioProps(el[k].memoizedProps);
                  }
                }
              }
            } catch {}
          }, 2200);
        } catch {}
      },
    });
  } catch {}
}

// Suno (suno.com): su diálogo Download crea un Blob MP3 y lo guarda con un <a download> oculto.
// Mientras data-huellas-suno-capture="1", se intercepta ese clic, el MP3 se entrega al content script
// por postMessage y NO se descarga a la carpeta Descargas del usuario.
async function ensureSunoDownloadInterceptorInMainWorld(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        try {
          if (window.__HUELLAS_SUNO_DL_HOOK_V2__) return;
          window.__HUELLAS_SUNO_DL_HOOK_V2__ = true;
          const blobByUrl = (window.__HUELLAS_SUNO_BLOBS__ = window.__HUELLAS_SUNO_BLOBS__ || new Map());
          if (!window.__HUELLAS_SUNO_OBJURL_WRAPPED__) {
            window.__HUELLAS_SUNO_OBJURL_WRAPPED__ = true;
            const origCreate = URL.createObjectURL;
            URL.createObjectURL = function (obj) {
              const u = origCreate.apply(this, arguments);
              try {
                if (obj && typeof obj === 'object' && 'size' in obj) {
                  blobByUrl.set(u, obj);
                  if (blobByUrl.size > 30) blobByUrl.delete(blobByUrl.keys().next().value);
                }
              } catch {}
              return u;
            };
          }
          const isCapturing = () =>
            document.documentElement.getAttribute('data-huellas-suno-capture') === '1';
          const deliver = (anchor) => {
            const href = anchor.href || '';
            const fileName = anchor.download || '';
            // Ignorar descargas no-MP3 si por algún motivo Suno disparara M4A/WAV antes del MP3
            if (/\.(m4a|wav|mp4|zip)$/i.test(fileName)) return;
            const send = (blob) => {
              if (blob && /audio\/mp4|video\/mp4/i.test(blob.type || '') && !/\.mp3$/i.test(fileName)) {
                return;
              }
              document.documentElement.removeAttribute('data-huellas-suno-capture');
              const reader = new FileReader();
              reader.onloadend = () =>
                window.postMessage(
                  {
                    source: 'HUELLAS_SUNO_DL',
                    dataUrl: typeof reader.result === 'string' ? reader.result : '',
                    fileName,
                    mime: (blob && blob.type) || '',
                    size: (blob && blob.size) || 0,
                    href: href.startsWith('blob:') ? '' : href,
                  },
                  '*'
                );
              reader.readAsDataURL(blob);
            };
            const known = blobByUrl.get(href);
            if (known) return send(known);
            fetch(href)
              .then((r) => r.blob())
              .then(send)
              .catch(() =>
                window.postMessage(
                  { source: 'HUELLAS_SUNO_DL', dataUrl: '', fileName, mime: '', size: 0, href },
                  '*'
                )
              );
          };
          window.__HUELLAS_SUNO_DELIVER__ = deliver;
          if (!window.__HUELLAS_SUNO_ANCHOR_WRAPPED__) {
            window.__HUELLAS_SUNO_ANCHOR_WRAPPED__ = true;
            const origClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
              try {
                if (isCapturing() && (this.download || String(this.href || '').startsWith('blob:'))) {
                  window.__HUELLAS_SUNO_DELIVER__(this);
                  return;
                }
              } catch {}
              return origClick.apply(this, arguments);
            };
            document.addEventListener(
              'click',
              (e) => {
                try {
                  const a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
                  if (a && isCapturing()) {
                    e.preventDefault();
                    e.stopPropagation();
                    window.__HUELLAS_SUNO_DELIVER__(a);
                  }
                } catch {}
              },
              true
            );
          }
        } catch {}
      },
    });
  } catch {}
}

async function ensureScriptInjected(tabId, scriptFile) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [scriptFile],
    });
    if (scriptFile === 'suno-content.js') {
      await ensureFlowMusicAntiAutoplayInMainWorld(tabId);
    }
  } catch {}
}

function isStrictHuellasStudioAppUrl(url, title = '') {
  if (!url) return false;
  const lowerUrl = String(url).toLowerCase();
  const lowerTitle = String(title || '').toLowerCase();
  if (/^https?:\/\/(localhost|127\.0\.0\.1):(4200|5173)(\/|$|\?|#)/i.test(lowerUrl)) {
    return true;
  }
  if (lowerUrl.startsWith('https://raydelw-a11y.github.io/huellas-master')) {
    return true;
  }
  if (
    lowerUrl.includes('.onrender.com') &&
    (lowerUrl.includes('huellas') || lowerTitle.includes('huellas'))
  ) {
    return true;
  }
  return false;
}

function isHuellasUrl(url, title = '') {
  if (!url) return false;
  if (isStrictHuellasStudioAppUrl(url, title)) return true;
  return String(url).toLowerCase().includes('huellasdelahumanidad.com');
}

async function getHuellasBrowserProfilePresence() {
  try {
    const tabs = await chrome.tabs.query({});
    const appTabs = tabs.filter((t) => t && t.id && isStrictHuellasStudioAppUrl(t.url, t.title));
    appTabs.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || (b.id || 0) - (a.id || 0));
    const appTab = appTabs[0] || null;

    const notebookTabs = tabs.filter(
      (t) => t && t.id && /^https:\/\/gemini\.google\.com\/(u\/\d+\/)?notebook\//i.test(t.url || '')
    );
    const siteTabs = tabs.filter(
      (t) => t && t.id && String(t.url || '').toLowerCase().includes('huellasdelahumanidad.com')
    );
    const workspaceTab = notebookTabs[0] || siteTabs[0] || null;
    const anchorTab = appTab || workspaceTab || null;

    return {
      hasAppWindow: Boolean(appTab),
      hasWorkspace: Boolean(appTab || workspaceTab),
      anchorTab,
      anchorWindowId: anchorTab && typeof anchorTab.windowId === 'number' ? anchorTab.windowId : null,
    };
  } catch {
    return {
      hasAppWindow: false,
      hasWorkspace: false,
      anchorTab: null,
      anchorWindowId: null,
    };
  }
}

async function createTemporaryExternalWindowInAppBrowser(targetUrl) {
  const presence = await getHuellasBrowserProfilePresence();
  if (!presence.hasAppWindow && !presence.hasWorkspace) {
    throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
  }

  let appWin = null;
  if (typeof presence.anchorWindowId === 'number') {
    appWin = await chrome.windows.get(presence.anchorWindowId).catch(() => null);
  }

  let createdWin = null;
  if (
    appWin &&
    appWin.state !== 'minimized' &&
    appWin.state !== 'fullscreen' &&
    typeof appWin.left === 'number' &&
    typeof appWin.top === 'number' &&
    typeof appWin.width === 'number' &&
    typeof appWin.height === 'number'
  ) {
    createdWin = await chrome.windows
      .create({
        url: targetUrl,
        focused: false,
        type: 'normal',
        left: Math.max(0, Math.round(appWin.left + 36)),
        top: Math.max(24, Math.round(appWin.top + 36)),
        width: Math.min(Math.max(960, Math.round(appWin.width - 72)), 1320),
        height: Math.min(Math.max(700, Math.round(appWin.height - 60)), 940),
      })
      .catch(() => null);
  }

  if (!createdWin) {
    createdWin = await chrome.windows
      .create({
        url: targetUrl,
        focused: false,
        type: 'normal',
      })
      .catch(() => null);
  }

  let createdWindowId = null;
  let tabId = null;
  if (createdWin && createdWin.id) {
    createdWindowId = createdWin.id;
    if (Array.isArray(createdWin.tabs) && createdWin.tabs[0] && createdWin.tabs[0].id) {
      tabId = createdWin.tabs[0].id;
    } else {
      const winTabs = await chrome.tabs.query({ windowId: createdWin.id }).catch(() => []);
      if (winTabs[0] && winTabs[0].id) tabId = winTabs[0].id;
    }
  }

  if (!tabId) {
    const createdTab = await chrome.tabs.create({
      url: targetUrl,
      active: false,
      ...(typeof presence.anchorWindowId === 'number' ? { windowId: presence.anchorWindowId } : {}),
    });
    tabId = createdTab.id;
  }

  return { createdWindowId, tabId, anchorWindowId: presence.anchorWindowId, hasAppWindow: presence.hasAppWindow };
}

async function createTemporaryTabInAppWindow(targetUrl, opts = {}) {
  const presence = await getHuellasBrowserProfilePresence();
  if (!presence.hasAppWindow && !presence.hasWorkspace) {
    throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
  }
  // (in the work window, never in the Huellas Master one: work-tabs.js, 12/17/2026)
  const createdTab = await huellasOpenWorkTab(targetUrl, opts);
  if (createdTab && createdTab.id) {
    await chrome.tabs.update(createdTab.id, { autoDiscardable: false }).catch(() => {});
  }
  return {
    createdWindowId: null,
    tabId: createdTab.id,
    anchorWindowId: presence.anchorWindowId,
    hasAppWindow: presence.hasAppWindow,
  };
}

async function initExistingHuellasTabsOnce() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || !tab.url) continue;
      if (isHuellasUrl(tab.url)) {
        ensureScriptInjected(tab.id, 'huellas-bridge.js');
      } else if (tab.url.startsWith('https://gemini.google.com/')) {
        ensureScriptInjected(tab.id, 'gemini-content.js');
      } else if (
        tab.url.includes('flow.google.com') ||
        (tab.url.includes('labs.google') && tab.url.toLowerCase().includes('flow'))
      ) {
        ensureScriptInjected(tab.id, 'flow-content.js');
      } else if (
        tab.url.includes('flowmusic.app') ||
        tab.url.includes('producer.ai') ||
        tab.url.includes('suno.com')
      ) {
        ensureScriptInjected(tab.id, 'suno-content.js');
      }
    }
  } catch {}
}

initExistingHuellasTabsOnce();
try {
  chrome.runtime.onInstalled.addListener(() => {
    initExistingHuellasTabsOnce();
  });
  chrome.runtime.onStartup.addListener(() => {
    initExistingHuellasTabsOnce();
  });
} catch {}

async function broadcastToHuellasTabsInSameWindow(windowId, payload) {
  try {
    const queryOpts = typeof windowId === 'number' ? { windowId } : {};
    const tabs = await chrome.tabs.query(queryOpts);
    let huellasTabs = tabs.filter((t) => t.id && isHuellasUrl(t.url));
    // Gemini may live in another window / macOS Space: fall back to every Huellas tab so results are never lost
    if (huellasTabs.length === 0 && typeof windowId === 'number') {
      const allTabs = await chrome.tabs.query({});
      huellasTabs = allTabs.filter((t) => t.id && isHuellasUrl(t.url));
    }
    for (const tab of huellasTabs) {
      chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
    }
    return huellasTabs.length;
  } catch {
    return 0;
  }
}

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (!tab || typeof tab.windowId !== 'number') return;
  if (
    tab.id &&
    tab.url &&
    (tab.url.includes('flowmusic.app') || tab.url.includes('producer.ai')) &&
    (changeInfo.status === 'loading' || changeInfo.status === 'complete')
  ) {
    ensureFlowMusicAntiAutoplayInMainWorld(tab.id);
  }
  if (changeInfo.status === 'complete' || changeInfo.title) {
    const { geminiTabs, flowTabs, sunoTabs } = await getConnectedAiTabsInWindow(tab.windowId);
    broadcastToHuellasTabsInSameWindow(tab.windowId, {
      type: 'HUELLAS_CONNECTED_TABS_UPDATE',
      geminiTabs,
      flowTabs,
      sunoTabs: sunoTabs || [],
    });
  }
});

chrome.tabs.onRemoved.addListener(async (_tabId, removeInfo) => {
  if (!removeInfo || removeInfo.isWindowClosing || typeof removeInfo.windowId !== 'number') return;
  const { geminiTabs, flowTabs, sunoTabs } = await getConnectedAiTabsInWindow(removeInfo.windowId);
  broadcastToHuellasTabsInSameWindow(removeInfo.windowId, {
    type: 'HUELLAS_CONNECTED_TABS_UPDATE',
    geminiTabs,
    flowTabs,
    sunoTabs: sunoTabs || [],
  });
});

// ============================================================================
// GOOGLE FLOW — INYECCIÓN SEGURA EN MAIN WORLD + CLIC HARDWARE EN button.generate-icon-button
// ============================================================================

/**
 * PASO 1 (Ejecutado en world: 'MAIN' ANTES de adjuntar chrome.debugger):
 * Localiza el editor de prompt inferior de Google Flow (ordenando por rect.bottom)
 * e inyecta el texto mediante execCommand('insertText') + ProseMirror + InputEvent.
 * Coloca el cursor al final sin dejar nada seleccionado.
 */
async function injectPromptIntoBottomEditor(rawPromptText, mediaType, logoDataUrl, autoSubmit = true) {
  const sleepMain = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVidPrompt =
    mediaType === 'VIDEO' || /^\s*\*?\*?Clip\s+\d+/i.test(String(rawPromptText || ''));
  let promptText =
    mediaType === 'THUMBNAILS'
      ? String(rawPromptText || '').replace(/^Thumbnail\s*:\s*/i, '').trim()
      : String(rawPromptText || '').trim();

  // Veo 3.1 - Lite [Lower Priority] admite un máximo de 8 segundos por clip:
  // normalizar cualquier referencia de 10 segundos a 8 segundos y aplicar guardia ligera anti-nombres en VIDEO.
  if (isVidPrompt) {
    promptText = promptText
      .replace(
        /(\b(?:no\s+music,\s*no\s+speech,\s*no\s+text|no\s+speech,\s*no\s+text|no\s+text,\s*no\s+watermarks(?:,\s*no\s+speech,\s*no\s+music)?|anywhere\s+in\s+the\s+frame|through\s+the\s+final\s+frame)\.|(?:no\s+unintended\s+explosions\s+or\s+flashes|steady\s+continuous\s+lighting\s+with\s+zero\s+sudden\s+flashes)\)\.)(\s+(?:(?!\b(?:STRICT|SINGLE|Smooth|Fixed|Solid|All\s+furniture|Cinematic|Ambient\s+Foley|Audio|no\s+music,\s*no\s+speech)\b)[^[\]]){12,520})(?=\s*(?:\[(?:Duration|Video\s+Model|Model|B-Roll)|fix\s+the\s+name\b|$))/i,
        (full, anchor, tail) => {
          if (
            /[áéíóúñ¿¡]/i.test(tail) ||
            /\b(?:el|la|los|las|un|una|del|para|con|que|como|hacia|desde|entre|quien|mientras|despu[eé]s|hasta|se\s+encontraba|escribi[oó]|desembarc[oó]|arrib[oó]|lleg[oó]|campamento|pesetas|barco|carta|madre|padre|doctor|m[eé]dico|poeta|gastado|boina|chamarra|gafas|junto)\b/i.test(
              tail
            )
          ) {
            return anchor;
          }
          return full;
        }
      )
      .replace(
        /@([A-Za-z0-9_ÁÉÍÓÚáéíóúÑñ]+)(?:['’]s)?\b/g,
        (full, body) =>
          /^(?:Enfermer[ií]a|Hospital|Laboratorio|Escuela|Sala|Mesa|Planta|Playas?|Boticas?|Sal[oó]n|Puerto|Muelle|Calle|Plaza|Palacio|Iglesia|Catedral|Castillo|Ciudad|Oficina|Banco|F[aá]brica|Estaci[oó]n|Tren|Barco|Puente|Valle|R[ií]o|Mina|Taller|Mercado|Archivo|Biblioteca|Tribunal|Parlamento|C[aá]mara|Universidad|Instituto|Cl[ií]nica|Farmacia|Almac[eé]n|Bodega|Cuartel|Trinchera|Campo|Costa|Isla|Bah[ií]a|Teatro|Museo)_/i.test(
            body
          )
            ? 'the historical period setting'
            : /['’]s$/i.test(full)
            ? "the adult historical figure's"
            : 'the adult historical figure in period attire'
      )
      .replace(/\b10-second\b/gi, '8-second')
      .replace(/\b10\s+seconds\b/gi, '8 seconds')
      .replace(/\bfrom\s+0s\s+to\s+10s\b/gi, 'from 0s to 8s')
      .replace(/\b0s[–-]10s\b/gi, '0s–8s')
      .replace(/\b5s[–-]10s\b/gi, '4s–8s')
      .replace(
        /^(\*?\*?Clip\s+\d+)\s*\((\d{1,2}):(\d{2})\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})\)\s*(\*?\*?\s*:)/i,
        (_m, prefix, m1, s1, m2, s2, suffix) => {
          const start = parseInt(m1, 10) * 60 + parseInt(s1, 10);
          const end = parseInt(m2, 10) * 60 + parseInt(s2, 10);
          if (end - start > 8) {
            const cappedEnd = start + 8;
            const em = String(Math.floor(cappedEnd / 60)).padStart(2, '0');
            const es = String(cappedEnd % 60).padStart(2, '0');
            return `${prefix} (${String(m1).padStart(2, '0')}:${s1} - ${em}:${es})${suffix}`;
          }
          return _m;
        }
      );
  }
  const safePrompt = promptText.endsWith(' ') ? promptText : `${promptText} `;

  function findBottomPromptEditor() {
    const rawList = [
      ...document.querySelectorAll('div.ProseMirror[contenteditable="true"]'),
      ...document.querySelectorAll('div[contenteditable="true"][role="textbox"]'),
      ...document.querySelectorAll('rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"]'),
      ...document.querySelectorAll('[contenteditable="true"]:not([aria-hidden="true"])'),
      ...document.querySelectorAll('textarea:not(.g-recaptcha-response):not([readonly])'),
    ];

    const seen = new Set();
    const allCandidates = rawList.filter((el) => {
      if (seen.has(el)) return false;
      seen.add(el);
      const r = el.getBoundingClientRect();
      return (
        r.width > 50 &&
        r.height > 12 &&
        r.bottom > 0 &&
        getComputedStyle(el).visibility !== 'hidden' &&
        !el.closest(
          '#story-studio-modal-root, .agent-panel-animation-container, .sidenav, mat-sidenav, mat-drawer'
        )
      );
    });

    if (allCandidates.length === 0) return null;

    // Ordenar por el más cercano a la parte inferior de la ventana (barra de prompt de Google Flow)
    allCandidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.bottom * 2 + rb.width - (ra.bottom * 2 + ra.width);
    });
    return allCandidates[0];
  }

  let editorEl = findBottomPromptEditor();
  if (!editorEl) {
    return { injected: false, error: 'No se encontró la caja de prompt en la página principal de Google Flow.' };
  }

  // Adjuntar logo oficial sólo cuando se están creando Miniaturas
  if (mediaType === 'THUMBNAILS' && logoDataUrl && logoDataUrl.startsWith('data:')) {
    try {
      const parts = logoDataUrl.split(',');
      const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/png';
      const bstr = atob(parts[1] || '');
      const u8arr = new Uint8Array(bstr.length);
      for (let i = 0; i < bstr.length; i++) {
        u8arr[i] = bstr.charCodeAt(i);
      }
      const logoFile = new File([u8arr], 'Logo_Huellas_de_la_Humanidad.png', { type: mime });
      const dt = new DataTransfer();
      dt.items.add(logoFile);
      const fileInputs = Array.from(
        document.querySelectorAll('input[type="file"][accept*="image" i], input[type="file"]')
      );
      for (const fi of fileInputs) {
        try {
          fi.files = dt.files;
          fi.dispatchEvent(new Event('change', { bubbles: true }));
          fi.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      }
    } catch {}
    await sleepMain(350);
    editorEl = findBottomPromptEditor() || editorEl;
  }

  const findProseMirrorView = (rootEl) => {
    if (!rootEl) return null;
    if (rootEl.pmViewDesc?.view) return rootEl.pmViewDesc.view;
    try {
      for (const ch of Array.from(rootEl.querySelectorAll('*'))) {
        if (ch.pmViewDesc?.view) return ch.pmViewDesc.view;
      }
      let p = rootEl.parentElement;
      for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
        if (p.pmViewDesc?.view) return p.pmViewDesc.view;
      }
    } catch {}
    return null;
  };

  editorEl.focus();

  if (editorEl.tagName === 'TEXTAREA' || editorEl.tagName === 'INPUT') {
    const proto =
      editorEl.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (nativeSetter) nativeSetter.call(editorEl, safePrompt);
    else editorEl.value = safePrompt;
  } else {
    // 1. Insertar directamente a través del EditorView nativo de ProseMirror (funciona incluso con la pestaña en segundo plano sin modificar atributos DOM)
    const pmView = findProseMirrorView(editorEl);
    if (pmView && pmView.state) {
      try {
        const tr = pmView.state.tr.insertText(safePrompt, 0, pmView.state.doc.content.size);
        pmView.dispatch(tr);
      } catch {}
    }

    // 2. Respaldo con execCommand('insertText') sólo si ProseMirror no actualizó el texto
    const currentLen = (editorEl.innerText || editorEl.textContent || '').trim().length;
    if (currentLen < 3) {
      try {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editorEl);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('insertText', false, safePrompt);
      } catch {}
    }
  }

  editorEl.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      composed: true,
      inputType: 'insertText',
      data: safePrompt,
    })
  );

  // Pausa humana natural para que Google Flow habilite el botón de enviar sin manipular atributos DOM
  await sleepMain(480);

  const beforeClickLen = (editorEl.innerText || editorEl.textContent || editorEl.value || '').trim()
    .length;

  let clickedGenBtnInMain = false;
  if (autoSubmit !== false && beforeClickLen >= 3) {
    const genBtn = Array.from(
      document.querySelectorAll(
        'button.generate-icon-button, flow-generate-icon-button button, span.submit-button-slot button, [submitbutton] button'
      )
    ).find((b) => {
      const r = b.getBoundingClientRect();
      return (
        r.width >= 16 &&
        r.height >= 16 &&
        !b.disabled &&
        b.getAttribute('aria-disabled') !== 'true' &&
        !b.closest('.agent-panel-animation-container, .sidenav, mat-sidenav, mat-drawer')
      );
    });

    if (genBtn) {
      try {
        genBtn.click();
        clickedGenBtnInMain = true;
      } catch {}
    }
  }

  return {
    injected: beforeClickLen >= 3,
    beforeClickLen,
    clickedGenBtnInMain,
  };
}

/**
 * Ejecutado en world: 'MAIN' DESPUÉS de adjuntar chrome.debugger y esperar 350ms:
 * 1. Verifica que el prompt siga en el editor inferior (y si se borró al abrirse la barra de debug, lo vuelve a pegar).
 * 2. Busca EXCLUSIVAMENTE el botón de enviar (button.generate-icon-button / arrow_upward / arrow_forward),
 *    con Lista Negra estricta que prohíbe tocar cualquier botón de Clear (X), Close o Download.
 */
function ensurePromptAndGetSubmitCoords(rawPromptText, mediaType) {
  const isVidPrompt =
    mediaType === 'VIDEO' || /^\s*\*?\*?Clip\s+\d+/i.test(String(rawPromptText || ''));
  let promptText =
    mediaType === 'THUMBNAILS'
      ? String(rawPromptText || '').replace(/^Thumbnail\s*:\s*/i, '').trim()
      : String(rawPromptText || '').trim();
  if (isVidPrompt) {
    promptText = promptText
      .replace(
        /(\b(?:no\s+music,\s*no\s+speech,\s*no\s+text|no\s+speech,\s*no\s+text|no\s+text,\s*no\s+watermarks(?:,\s*no\s+speech,\s*no\s+music)?|anywhere\s+in\s+the\s+frame|through\s+the\s+final\s+frame)\.|(?:no\s+unintended\s+explosions\s+or\s+flashes|steady\s+continuous\s+lighting\s+with\s+zero\s+sudden\s+flashes)\)\.)(\s+(?:(?!\b(?:STRICT|SINGLE|Smooth|Fixed|Solid|All\s+furniture|Cinematic|Ambient\s+Foley|Audio|no\s+music,\s*no\s+speech)\b)[^[\]]){12,520})(?=\s*(?:\[(?:Duration|Video\s+Model|Model|B-Roll)|fix\s+the\s+name\b|$))/i,
        (full, anchor, tail) => {
          if (
            /[áéíóúñ¿¡]/i.test(tail) ||
            /\b(?:el|la|los|las|un|una|del|para|con|que|como|hacia|desde|entre|quien|mientras|despu[eé]s|hasta|se\s+encontraba|escribi[oó]|desembarc[oó]|arrib[oó]|lleg[oó]|campamento|pesetas|barco|carta|madre|padre|doctor|m[eé]dico|poeta|gastado|boina|chamarra|gafas|junto)\b/i.test(
              tail
            )
          ) {
            return anchor;
          }
          return full;
        }
      )
      .replace(
        /@([A-Za-z0-9_ÁÉÍÓÚáéíóúÑñ]+)(?:['’]s)?\b/g,
        (full, body) =>
          /^(?:Enfermer[ií]a|Hospital|Laboratorio|Escuela|Sala|Mesa|Planta|Playas?|Boticas?|Sal[oó]n|Puerto|Muelle|Calle|Plaza|Palacio|Iglesia|Catedral|Castillo|Ciudad|Oficina|Banco|F[aá]brica|Estaci[oó]n|Tren|Barco|Puente|Valle|R[ií]o|Mina|Taller|Mercado|Archivo|Biblioteca|Tribunal|Parlamento|C[aá]mara|Universidad|Instituto|Cl[ií]nica|Farmacia|Almac[eé]n|Bodega|Cuartel|Trinchera|Campo|Costa|Isla|Bah[ií]a|Teatro|Museo)_/i.test(
            body
          )
            ? 'the historical period setting'
            : /['’]s$/i.test(full)
            ? "the adult historical figure's"
            : 'the adult historical figure in period attire'
      )
      .replace(/\b10-second\b/gi, '8-second')
      .replace(/\b10\s+seconds\b/gi, '8 seconds')
      .replace(/\bfrom\s+0s\s+to\s+10s\b/gi, 'from 0s to 8s')
      .replace(/\b0s[–-]10s\b/gi, '0s–8s')
      .replace(/\b5s[–-]10s\b/gi, '4s–8s')
      .replace(
        /^(\*?\*?Clip\s+\d+)\s*\((\d{1,2}):(\d{2})\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})\)\s*(\*?\*?\s*:)/i,
        (_m, prefix, m1, s1, m2, s2, suffix) => {
          const start = parseInt(m1, 10) * 60 + parseInt(s1, 10);
          const end = parseInt(m2, 10) * 60 + parseInt(s2, 10);
          if (end - start > 8) {
            const cappedEnd = start + 8;
            const em = String(Math.floor(cappedEnd / 60)).padStart(2, '0');
            const es = String(cappedEnd % 60).padStart(2, '0');
            return `${prefix} (${String(m1).padStart(2, '0')}:${s1} - ${em}:${es})${suffix}`;
          }
          return _m;
        }
      );
  }
  const safePrompt = promptText.endsWith(' ') ? promptText : `${promptText} `;

  const allCandidates = [
    ...document.querySelectorAll('div.ProseMirror[contenteditable="true"]'),
    ...document.querySelectorAll('div[contenteditable="true"][role="textbox"]'),
    ...document.querySelectorAll('textarea:not(.g-recaptcha-response)'),
  ].filter((el) => {
    const r = el.getBoundingClientRect();
    return (
      r.width > 60 &&
      r.height > 14 &&
      r.bottom > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      !el.closest(
        '#story-studio-modal-root, .agent-panel-animation-container, .sidenav, mat-sidenav, mat-drawer'
      )
    );
  });

  if (allCandidates.length === 0) {
    return { foundEditor: false };
  }

  allCandidates.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return rb.bottom * 2 + rb.width - (ra.bottom * 2 + ra.width);
  });

  const editorEl = allCandidates[0];
  let currentText = (editorEl.innerText || editorEl.textContent || editorEl.value || '').trim();

  const findProseMirrorView = (rootEl) => {
    if (!rootEl) return null;
    if (rootEl.pmViewDesc?.view) return rootEl.pmViewDesc.view;
    try {
      for (const ch of Array.from(rootEl.querySelectorAll('*'))) {
        if (ch.pmViewDesc?.view) return ch.pmViewDesc.view;
      }
      let p = rootEl.parentElement;
      for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
        if (p.pmViewDesc?.view) return p.pmViewDesc.view;
      }
    } catch {}
    return null;
  };

  // Si el editor está vacío, inyectar el texto ahora mismo y colocar el cursor al final
  if (currentText.length < 3 && promptText.length > 0) {
    editorEl.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editorEl);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, safePrompt);
    } catch {}

    const pmView = findProseMirrorView(editorEl);
    if (pmView && pmView.state && (pmView.state.doc.textContent || '').trim().length < 3) {
      try {
        const tr = pmView.state.tr.insertText(safePrompt, 0, pmView.state.doc.content.size);
        pmView.dispatch(tr);
      } catch {}
    }

    if ((editorEl.innerText || editorEl.textContent || '').trim().length < 3) {
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', safePrompt);
        editorEl.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: dt,
          })
        );
      } catch {}
    }

    editorEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: 'insertText',
        data: safePrompt,
      })
    );
    currentText = (editorEl.innerText || editorEl.textContent || editorEl.value || '').trim();
  }

  // Asegurar siempre que el cursor esté colapsado al final (NUNCA todo el texto seleccionado)
  if (editorEl.tagName !== 'TEXTAREA' && editorEl.tagName !== 'INPUT') {
    try {
      editorEl.focus();
      const sel = window.getSelection();
      if (sel) {
        sel.selectAllChildren(editorEl);
        sel.collapseToEnd();
      }
    } catch {}
  }

  const editorRect = editorEl.getBoundingClientRect();

  // Buscar el botón de enviar:
  // Prioridad 1: button.generate-icon-button (la clase exacta del botón de enviar en Google Flow)
  const FORBIDDEN_PATTERNS =
    /close|clear|delete|remove|cancel|reset|trash|backspace|download|file_download|save|export|cerrar|borrar|limpiar|eliminar|descargar|add|plus|attach|upload|image|mic|voice|settings|tune|sliders|aspect|ratio|model|history|expand|collapse|more_vert|more_horiz|menu/i;

  let chosenBtn = null;

  const exactButtons = Array.from(
    document.querySelectorAll(
      'button.generate-icon-button, flow-generate-icon-button button, span.submit-button-slot button, [submitbutton] button'
    )
  ).filter((b) => {
    const r = b.getBoundingClientRect();
    if (r.width < 16 || r.height < 16 || r.bottom <= 0) return false;
    if (getComputedStyle(b).visibility === 'hidden') return false;
    if (b.closest('.agent-panel-animation-container, .sidenav, mat-sidenav, mat-drawer')) {
      return false;
    }
    const cls = (b.className || '').toLowerCase();
    if (cls.includes('clear') || cls.includes('close') || cls.includes('delete')) return false;
    return true;
  });

  if (exactButtons.length > 0) {
    exactButtons.sort((a, b) => {
      const aDis = Boolean(a.disabled || a.getAttribute('aria-disabled') === 'true');
      const bDis = Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true');
      if (aDis !== bDis) return aDis ? 1 : -1;
      return b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom;
    });
    chosenBtn = exactButtons[0];
  }

  // Prioridad 2: Buscar dentro del contenedor de la barra de prompt (altura <= 340px) por ícono arrow_upward / arrow_forward
  if (!chosenBtn) {
    let composerRoot = editorEl.parentElement;
    let curr = editorEl.parentElement;
    for (let depth = 0; depth < 7 && curr && curr !== document.body; depth++) {
      const r = curr.getBoundingClientRect();
      if (r.height > 340) break;
      composerRoot = curr;
      curr = curr.parentElement;
    }

    if (composerRoot) {
      const SUBMIT_ICONS = ['arrow_upward', 'arrow_forward', 'send', 'subdirectory_arrow_left'];
      const SUBMIT_LABELS =
        /\b(send|submit|generate|create|run|enviar|generar|crear|start generation|iniciar generaci)\b/i;

      const candidateBtns = Array.from(composerRoot.querySelectorAll('button')).filter((b) => {
        const r = b.getBoundingClientRect();
        if (r.width < 16 || r.height < 16 || getComputedStyle(b).visibility === 'hidden') {
          return false;
        }
        const text = (b.textContent || '').trim().toLowerCase();
        const cls = (b.className || '').toLowerCase();
        const aria = (
          (b.getAttribute('aria-label') || '') +
          ' ' +
          (b.getAttribute('title') || '')
        ).toLowerCase();

        if (cls.includes('clear') || cls.includes('close') || cls.includes('delete')) return false;
        if (FORBIDDEN_PATTERNS.test(text) || FORBIDDEN_PATTERNS.test(aria)) return false;
        if (text === 'x' || text === '×' || text === '+') return false;

        return (
          SUBMIT_ICONS.some((ic) => text.includes(ic)) ||
          SUBMIT_LABELS.test(aria) ||
          b.type === 'submit'
        );
      });

      if (candidateBtns.length > 0) {
        chosenBtn = candidateBtns[0];
      }
    }
  }

  let btnInfo = null;
  let buttonWasDisabled = false;
  if (chosenBtn) {
    buttonWasDisabled = Boolean(
      chosenBtn.disabled ||
        chosenBtn.hasAttribute('disabled') ||
        chosenBtn.getAttribute('aria-disabled') === 'true' ||
        chosenBtn.classList.contains('disabled')
    );
    chosenBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const br = chosenBtn.getBoundingClientRect();
    btnInfo = {
      x: Math.round(br.left + br.width / 2),
      y: Math.round(br.top + br.height / 2),
      className: chosenBtn.className || '',
      text: (chosenBtn.textContent || '').trim(),
    };
  }

  return {
    foundEditor: true,
    safePrompt,
    textLength: currentText.length,
    buttonWasDisabled,
    editorX: Math.round(editorRect.left + Math.min(60, editorRect.width * 0.3)),
    editorY: Math.round(editorRect.top + Math.min(24, editorRect.height / 2)),
    button: btnInfo,
  };
}

/**
 * Verifica si el editor inferior de Google Flow ya se vació (señal de que el prompt se sometió).
 */
function checkBottomEditorSubmitted() {
  const allCandidates = [
    ...document.querySelectorAll('div.ProseMirror[contenteditable="true"]'),
    ...document.querySelectorAll('div[contenteditable="true"][role="textbox"]'),
    ...document.querySelectorAll('textarea:not(.g-recaptcha-response)'),
  ].filter((el) => {
    const r = el.getBoundingClientRect();
    return (
      r.width > 60 &&
      r.height > 14 &&
      r.bottom > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      !el.closest('.agent-panel-animation-container, .sidenav, mat-sidenav, mat-drawer')
    );
  });

  if (allCandidates.length === 0) return { submitted: false, remainingLength: -1 };

  allCandidates.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return rb.bottom * 2 + rb.width - (ra.bottom * 2 + ra.width);
  });

  const editorEl = allCandidates[0];
  const remainingText = (editorEl.innerText || editorEl.textContent || editorEl.value || '').trim();
  return {
    submitted: remainingText.length === 0,
    remainingLength: remainingText.length,
  };
}

async function cdpSendWithTimeout(target, method, params = {}, timeoutMs = 450) {
  let timer = null;
  try {
    return await Promise.race([
      chrome.debugger.sendCommand(target, method, params).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(120, Number(timeoutMs) || 450));
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dispatchHardwareClick(target, x, y) {
  const okMove = await cdpSendWithTimeout(
    target,
    'Input.dispatchMouseEvent',
    {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    },
    360
  );
  if (!okMove) return false;
  await sleep(35);
  const okDown = await cdpSendWithTimeout(
    target,
    'Input.dispatchMouseEvent',
    {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    },
    360
  );
  if (!okDown) return false;
  await sleep(45);
  return await cdpSendWithTimeout(
    target,
    'Input.dispatchMouseEvent',
    {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    },
    360
  );
}

async function sendHardwareEnterKey(target) {
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    macCharCode: 13,
    text: '\r',
    unmodifiedText: '\r',
  });
  await sleep(30);
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
    type: 'char',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    macCharCode: 13,
    text: '\r',
    unmodifiedText: '\r',
  });
  await sleep(40);
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    macCharCode: 13,
  });
}

/**
 * Obtiene todos los executionContexts (MAIN world) de un debuggee ({ tabId } o { targetId } de OOPIF).
 */
async function getCdpExecutionContexts(debuggee) {
  try {
    await chrome.debugger.attach(debuggee, '1.3');
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (!msg.includes('Already attached') && !msg.includes('Another debugger is already attached')) {
      throw err;
    }
  }

  const contexts = [];
  const onEvent = (source, method, params) => {
    const sameTarget =
      (debuggee.targetId && source.targetId === debuggee.targetId) ||
      (debuggee.tabId && source.tabId === debuggee.tabId);
    if (sameTarget && method === 'Runtime.executionContextCreated' && params?.context) {
      contexts.push(params.context);
    }
  };

  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await chrome.debugger.sendCommand(debuggee, 'Runtime.disable').catch(() => {});
    await chrome.debugger.sendCommand(debuggee, 'Runtime.enable');
    await sleep(140);
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
  }

  return contexts;
}

/**
 * Devuelve todos los targets candidatos de una pestaña de Google Flow, incluyendo:
 * 1) Todos los Out-Of-Process Iframes (OOPIF: <iframe sandbox="allow-scripts" src="https://...usercontent.goog/...">)
 *    que chrome.scripting.executeScript NO puede alcanzar por tener origen opaco null.
 * 2) El tab principal ({ tabId }) y sus subframes en el mismo proceso.
 */
async function getFlowCdpCandidateDebuggees(tabId) {
  const candidates = [];

  try {
    const allTargets = await chrome.debugger.getTargets();
    const subTargets = (allTargets || []).filter((t) => {
      if (!t || !t.id) return false;
      if (t.type === 'service_worker' || t.type === 'background_page' || t.type === 'worker') {
        return false;
      }
      const u = String(t.url || '').toLowerCase();
      if (
        u.startsWith('chrome-extension://') ||
        u.startsWith('chrome://') ||
        u.startsWith('devtools://') ||
        u.startsWith('edge://') ||
        u.includes('gemini.google.com') ||
        u.includes('suno.com') ||
        isHuellasUrl(u)
      ) {
        return false;
      }
      if (t.tabId === tabId && t.type === 'page') return false;
      if (t.tabId === tabId) return true;
      return (
        t.type === 'iframe' ||
        t.type === 'other' ||
        u.includes('usercontent.goog') ||
        u.includes('googleusercontent.com') ||
        u.includes('scf.usercontent') ||
        u.includes('aisandbox') ||
        u.includes('flow.google') ||
        u.includes('labs.google') ||
        u.includes('aistudio.google') ||
        u.startsWith('blob:') ||
        u === 'about:srcdoc'
      );
    });

    // Priorizar iframes de usercontent.goog / googleusercontent.com (donde corre Story Studio)
    subTargets.sort((a, b) => {
      const aUrl = String(a.url || '').toLowerCase();
      const bUrl = String(b.url || '').toLowerCase();
      const aScore =
        (a.type === 'iframe' ? 5 : 0) +
        (aUrl.includes('usercontent.goog') || aUrl.includes('googleusercontent.com') ? 6 : 0) +
        (a.tabId === tabId ? 3 : 0);
      const bScore =
        (b.type === 'iframe' ? 5 : 0) +
        (bUrl.includes('usercontent.goog') || bUrl.includes('googleusercontent.com') ? 6 : 0) +
        (b.tabId === tabId ? 3 : 0);
      return bScore - aScore;
    });

    for (const t of subTargets) {
      candidates.push({ debuggee: { targetId: t.id }, contextId: undefined, url: t.url, type: t.type });
    }
  } catch {}

  try {
    const mainContexts = await getCdpExecutionContexts({ tabId });
    const mainDefaults = mainContexts.filter((c) => c.auxData?.isDefault !== false);
    if (mainDefaults.length > 0) {
      for (const ctx of mainDefaults) {
        candidates.push({ debuggee: { tabId }, contextId: ctx.id });
      }
    } else {
      candidates.push({ debuggee: { tabId }, contextId: undefined });
    }
  } catch {
    candidates.push({ debuggee: { tabId }, contextId: undefined });
  }

  return candidates;
}

/**
 * Ejecuta una función asíncrona en todos los frames/OOPIFs de la pestaña de Google Flow
 * (primero vía chrome.scripting.executeScript y luego vía CDP Runtime.evaluate en todos los OOPIFs)
 * hasta encontrar el frame donde matchPredicate(result) sea verdadero.
 */
async function evaluateAcrossAllFlowFramesAndOopifs(
  tabId,
  func,
  args = [],
  matchPredicate = (r) => Boolean(r && (r.hasSdk || r.ok || r.injected || r.synced))
) {
  // 1. Intento rápido con chrome.scripting.executeScript
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      args,
      func,
    });
    const hit = (results || []).find((r) => matchPredicate(r?.result));
    if (hit && hit.result) {
      return hit.result;
    }
  } catch {}

  // 2. Intento profundo con CDP Runtime.evaluate en cada OOPIF (<iframe sandbox="allow-scripts">)
  const candidates = await getFlowCdpCandidateDebuggees(tabId);
  const serializedArgs = args
    .map((a) => (a === undefined ? 'undefined' : JSON.stringify(a)))
    .join(', ');
  const expression = `(${func.toString()})(${serializedArgs})`;

  let lastResult = null;
  for (const cand of candidates) {
    try {
      try {
        await chrome.debugger.attach(cand.debuggee, '1.3');
      } catch {}
      const evalRes = await chrome.debugger.sendCommand(cand.debuggee, 'Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        ...(cand.contextId ? { contextId: cand.contextId } : {}),
      });
      const val = evalRes?.result?.value;
      if (val) {
        lastResult = val;
        if (matchPredicate(val)) {
          return val;
        }
      }
    } catch {}
  }

  return lastResult;
}

/**
 * Verifica si algún frame o iframe OOPIF (<iframe sandbox="allow-scripts">) de la pestaña de Google Flow
 * tiene expuesto window.__HUELLAS_FLOW_SDK__ = Flow, import('flow-sdk'), o Story Studio abierto.
 */
async function checkFlowSdkAvailableInTab(tabId) {
  try {
    const probeRes = await evaluateAcrossAllFlowFramesAndOopifs(
      tabId,
      async () => {
        const sleepProbe = (ms) => new Promise((r) => setTimeout(r, ms));
        let sdk = window.__HUELLAS_FLOW_SDK__ || window.Flow || null;

        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const mod = await import('flow-sdk');
            if (mod && (mod.Flow || mod.default)) {
              sdk = mod.Flow || mod.default;
              window.__HUELLAS_FLOW_SDK__ = sdk;
            }
          } catch {}
        }

        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const imScripts = Array.from(document.querySelectorAll('script[type="importmap"]'));
            for (const s of imScripts) {
              try {
                const map = JSON.parse(s.textContent || '{}');
                const flowUrl = map?.imports?.['flow-sdk'];
                if (flowUrl) {
                  const mod = await import(flowUrl);
                  if (mod && (mod.Flow || mod.default)) {
                    sdk = mod.Flow || mod.default;
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                }
              } catch {}
            }
          } catch {}
        }

        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const resources = performance.getEntriesByType('resource') || [];
            for (const r of resources) {
              if (r.name && /flow-sdk/i.test(r.name)) {
                try {
                  const mod = await import(r.name);
                  if (mod && (mod.Flow || mod.default)) {
                    sdk = mod.Flow || mod.default;
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                } catch {}
              }
            }
          } catch {}
        }

        const isHuellasBridgeTool = Boolean(
          document.getElementById('huellas-flow-bridge-root') ||
            window.__HUELLAS_FLOW_BRIDGE__ ||
            typeof window.__HUELLAS_GENERATE_VIDEO__ === 'function'
        );

        const isStoryStudio =
          !isHuellasBridgeTool &&
          Boolean(
            document.getElementById('story-studio-modal-root') ||
              (Array.from(document.querySelectorAll('button')).some((b) =>
                /1\.\s*Script/i.test(b.textContent || '')
              ) &&
                Array.from(document.querySelectorAll('button')).some((b) =>
                  /2\.\s*Assets/i.test(b.textContent || '')
                )) ||
              Array.from(document.querySelectorAll('button')).some((b) =>
                /^get started$/i.test((b.textContent || '').trim())
              )
          );

        if (isStoryStudio && (!sdk || typeof sdk.generate?.image !== 'function')) {
          const getStartedBtn = Array.from(document.querySelectorAll('button')).find((b) =>
            /^get started$/i.test((b.textContent || '').trim())
          );
          if (getStartedBtn) {
            try {
              getStartedBtn.click();
              await sleepProbe(350);
              sdk = window.__HUELLAS_FLOW_SDK__ || window.Flow || null;
            } catch {}
          }
        }

        return {
          hasSdk: Boolean(
            isHuellasBridgeTool ||
              (sdk &&
                (typeof sdk.generate?.image === 'function' ||
                  typeof sdk.generate?.video === 'function'))
          ),
          isHuellasBridgeTool,
          isStoryStudio,
        };
      },
      [],
      (r) => Boolean(r && r.hasSdk)
    );

    if (probeRes && probeRes.hasSdk) {
      return {
        hasSdk: true,
        isHuellasBridgeTool: Boolean(probeRes.isHuellasBridgeTool),
        isStoryStudio: Boolean(probeRes.isStoryStudio),
      };
    }

    // Segunda pasada por si no tiene hasSdk pero sí tiene Story Studio abierto
    const ssRes = await evaluateAcrossAllFlowFramesAndOopifs(
      tabId,
      () => ({
        hasSdk: Boolean(
          document.getElementById('huellas-flow-bridge-root') ||
            window.__HUELLAS_FLOW_BRIDGE__ ||
            typeof window.__HUELLAS_GENERATE_VIDEO__ === 'function' ||
            (window.__HUELLAS_FLOW_SDK__ &&
              (typeof window.__HUELLAS_FLOW_SDK__.generate?.image === 'function' ||
                typeof window.__HUELLAS_FLOW_SDK__.generate?.video === 'function'))
        ),
        isStoryStudio: Boolean(
          document.getElementById('story-studio-modal-root') ||
            Array.from(document.querySelectorAll('button')).some((b) =>
              /1\.\s*Script|2\.\s*Assets|3\.\s*Storyboard/i.test(b.textContent || '')
            )
        ),
      }),
      [],
      (r) => Boolean(r && (r.hasSdk || r.isStoryStudio))
    );

    return {
      hasSdk: Boolean(ssRes?.hasSdk),
      isStoryStudio: Boolean(ssRes?.isStoryStudio),
    };
  } catch {
    return { hasSdk: false, isStoryStudio: false };
  }
}

/**
 * Genera 1 imagen directamente usando window.__HUELLAS_FLOW_SDK__.generate.image(...)
 * dentro del frame/OOPIF de Story Studio y devuelve { ok, mediaId, imageDataUrl } directamente a background.js
 * sin depender de postMessage ni de clics en el DOM.
 */
async function generateSingleImageViaFlowSdk(
  tabId,
  rawPrompt,
  aspectRatio = '16:9',
  logoDataUrl = ''
) {
  try {
    const res = await evaluateAcrossAllFlowFramesAndOopifs(
      tabId,
      async (promptText, ratio, logoData) => {
        let sdk = window.__HUELLAS_FLOW_SDK__ || window.Flow || null;
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const mod = await import('flow-sdk');
            sdk = mod?.Flow || mod?.default || null;
            if (sdk) window.__HUELLAS_FLOW_SDK__ = sdk;
          } catch {}
        }
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const imScripts = Array.from(document.querySelectorAll('script[type="importmap"]'));
            for (const s of imScripts) {
              try {
                const map = JSON.parse(s.textContent || '{}');
                const flowUrl = map?.imports?.['flow-sdk'];
                if (flowUrl) {
                  const mod = await import(flowUrl);
                  sdk = mod?.Flow || mod?.default || null;
                  if (sdk) {
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                }
              } catch {}
            }
          } catch {}
        }
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const resources = performance.getEntriesByType('resource') || [];
            for (const r of resources) {
              if (r.name && /flow-sdk/i.test(r.name)) {
                try {
                  const mod = await import(r.name);
                  sdk = mod?.Flow || mod?.default || null;
                  if (sdk) {
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                } catch {}
              }
            }
          } catch {}
        }
        if (
          typeof window.__HUELLAS_GENERATE_VIDEO__ !== 'function' &&
          (!sdk ||
            (typeof sdk.generate?.video !== 'function' &&
              typeof sdk.generate?.image !== 'function'))
        ) {
          return { hasSdk: false };
        }

        let referenceImageMediaIds = undefined;
        if (logoData && logoData.startsWith('data:') && typeof sdk.upload === 'function') {
          try {
            const base64Logo = logoData.split(',')[1];
            const up = await sdk.upload({
              base64: base64Logo,
              mimeType: 'image/png',
              name: 'Logo Huellas de la Humanidad',
            });
            if (up?.mediaId) {
              referenceImageMediaIds = [up.mediaId];
            }
          } catch (upErr) {
            console.warn('[Huellas Flow SDK] Logo upload warning:', upErr);
          }
        }

        const cleanPrompt = String(promptText || '')
          .replace(/^Thumbnail\s*:\s*/i, '')
          .replace(/^@[A-Za-z0-9_ÁÉÍÓÚáéíóúÑñ]+\s*:\s*/i, '')
          .replace(/^[A-Za-z0-9_ÁÉÍÓÚáéíóúÑñ\s]{1,35}\s*:\s*(?=Frame Description|Create an image)/i, '')
          .trim()
          .slice(0, 3950);

        // Prioridad estricta de Imagen: 1) Nano Banana 3 -> 2) Nano Banana Pro (siempre x1 item)
        const modelsToTry = [
          '🍌 Nano Banana 3',
          'Nano Banana 3',
          '🍌 Nano Banana Pro',
          'Nano Banana Pro',
        ];
        let lastError = '';
        for (const modelDisplayName of modelsToTry) {
          try {
            const imgRes = await sdk.generate.image({
              prompt: cleanPrompt,
              aspectRatio: ratio || '16:9',
              count: 1,
              sampleCount: 1,
              numOutputs: 1,
              outputsPerPrompt: 1,
              referenceImageMediaIds,
              modelDisplayName,
            });
            if (imgRes && imgRes.base64) {
              const mime = imgRes.mimeType || 'image/jpeg';
              return {
                hasSdk: true,
                ok: true,
                mediaId: imgRes.mediaId,
                mimeType: mime,
                imageDataUrl: `data:${mime};base64,${imgRes.base64}`,
                modelUsed: modelDisplayName,
              };
            }
          } catch (err) {
            lastError = String(err?.message || err || '');
            await new Promise((r) => setTimeout(r, 800));
          }
        }
        return {
          hasSdk: true,
          ok: false,
          error: lastError || 'Flow.generate.image no devolvió base64.',
        };
      },
      [rawPrompt, aspectRatio, logoDataUrl],
      (r) => Boolean(r && r.hasSdk)
    );

    return res && res.hasSdk ? res : { hasSdk: false, ok: false };
  } catch (err) {
    return { hasSdk: false, ok: false, error: String(err?.message || err) };
  }
}

let stopFlowAutoPilotRequested = false;

/**
 * Genera el cuadro inicial (Flow.generate.image) y el video (Flow.generate.video + fallback cinematográfico)
 * de un Clip de Etapa 8 directamente vía window.__HUELLAS_FLOW_SDK__ dentro del frame/OOPIF de Story Studio.
 */
async function generateSingleClipViaFlowSdk(
  tabId,
  clipItem = {},
  aspectRatio = '16:9',
  referenceAssets = []
) {
  try {
    const res = await evaluateAcrossAllFlowFramesAndOopifs(
      tabId,
      async (item, ratio, refsList) => {
        let sdk = window.__HUELLAS_FLOW_SDK__ || window.Flow || null;
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const mod = await import('flow-sdk');
            sdk = mod?.Flow || mod?.default || null;
            if (sdk) window.__HUELLAS_FLOW_SDK__ = sdk;
          } catch {}
        }
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const imScripts = Array.from(document.querySelectorAll('script[type="importmap"]'));
            for (const s of imScripts) {
              try {
                const map = JSON.parse(s.textContent || '{}');
                const flowUrl = map?.imports?.['flow-sdk'];
                if (flowUrl) {
                  const mod = await import(flowUrl);
                  sdk = mod?.Flow || mod?.default || null;
                  if (sdk) {
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                }
              } catch {}
            }
          } catch {}
        }
        if (!sdk || typeof sdk.generate?.image !== 'function') {
          try {
            const resources = performance.getEntriesByType('resource') || [];
            for (const r of resources) {
              if (r.name && /flow-sdk/i.test(r.name)) {
                try {
                  const mod = await import(r.name);
                  sdk = mod?.Flow || mod?.default || null;
                  if (sdk) {
                    window.__HUELLAS_FLOW_SDK__ = sdk;
                    break;
                  }
                } catch {}
              }
            }
          } catch {}
        }
        if (
          typeof window.__HUELLAS_GENERATE_VIDEO__ !== 'function' &&
          (!sdk ||
            (typeof sdk.generate?.video !== 'function' &&
              typeof sdk.generate?.image !== 'function'))
        ) {
          return { hasSdk: false };
        }

        window.__HUELLAS_REF_MEDIA_IDS__ = window.__HUELLAS_REF_MEDIA_IDS__ || {};
        const refCache = window.__HUELLAS_REF_MEDIA_IDS__;

        const rawImagePrompt = String(item.imagePrompt || item.prompt || '').trim();
        const rawVideoPrompt = String(item.videoPrompt || item.prompt || '').trim();
        const combinedLower = `${rawImagePrompt} ${rawVideoPrompt}`.toLowerCase();

        // 1. Resolver hasta 3 @Referencias vinculadas al clip (subiéndolas una sola vez con Flow.upload si tienen base64)
        const referenceImageMediaIds = [];
        if (Array.isArray(refsList) && refsList.length > 0 && typeof sdk.upload === 'function') {
          const matchedRefs = refsList.filter((r) => {
            const tagClean = String(r.tag || '')
              .replace(/^@+/, '')
              .toLowerCase();
            const nameClean = String(r.name || '').toLowerCase();
            return (
              (tagClean && combinedLower.includes(tagClean)) ||
              (nameClean && combinedLower.includes(nameClean))
            );
          });
          const chosenRefs = (matchedRefs.length > 0 ? matchedRefs : refsList).slice(0, 3);
          for (const ref of chosenRefs) {
            const cacheKey = ref.id || ref.tag || ref.name;
            if (cacheKey && refCache[cacheKey]) {
              referenceImageMediaIds.push(refCache[cacheKey]);
              continue;
            }
            if (ref.imageUrl && String(ref.imageUrl).startsWith('data:image/')) {
              try {
                const parts = String(ref.imageUrl).split(',');
                const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/png';
                const b64 = parts[1] || '';
                if (b64) {
                  const up = await sdk.upload({
                    base64: b64,
                    mimeType: mime,
                    name: `Ref - ${ref.name || ref.tag || 'Asset'}`,
                  });
                  if (up?.mediaId) {
                    if (cacheKey) refCache[cacheKey] = up.mediaId;
                    referenceImageMediaIds.push(up.mediaId);
                  }
                }
              } catch (upErr) {
                console.warn('[Huellas Flow SDK] Ref upload skipped:', upErr);
              }
            }
          }
        }

        const realisticStyle =
          'Hyper-realistic cinematic film still. Shallow depth of field, atmospheric lighting, ultra-high-fidelity textures. Lifelike characters exhibit visible skin pores, natural flaws, and nuanced micro-expressions within a softly focused, immersive environment. Characters ignore the camera. Uncropped full frame, textless, no letterboxing.';

        const cleanImgPromptBase = (rawImagePrompt || rawVideoPrompt)
          .replace(/^\*\*?Image\s*\d+\s*:\*\*?\s*/i, '')
          .replace(/^Image\s*\d+\s*:\s*/i, '')
          .replace(/^\*\*?Clip\s*\d+\s*(?:\([^)]*\))?\s*:\*\*?\s*/i, '')
          .replace(/^Clip\s*\d+\s*(?:\([^)]*\))?\s*:\s*/i, '')
          .trim();

        const fullImgPrompt = cleanImgPromptBase.includes('Visual Style:')
          ? cleanImgPromptBase.slice(0, 3950)
          : `${cleanImgPromptBase.slice(0, 3550)}\nVisual Style: ${realisticStyle}`.slice(0, 3950);

        const cleanVidPrompt = (rawVideoPrompt || rawImagePrompt)
          .replace(/^\*\*?Clip\s*\d+\s*(?:\([^)]*\))?\s*:\*\*?\s*/i, '')
          .replace(/^Clip\s*\d+\s*(?:\([^)]*\))?\s*:\s*/i, '')
          .replace(/^\*\*?Image\s*\d+\s*:\*\*?\s*/i, '')
          .replace(/^Image\s*\d+\s*:\s*/i, '')
          .replace(
            /(\b(?:no\s+music,\s*no\s+speech,\s*no\s+text|no\s+speech,\s*no\s+text|no\s+text,\s*no\s+watermarks(?:,\s*no\s+speech,\s*no\s+music)?|anywhere\s+in\s+the\s+frame|through\s+the\s+final\s+frame)\.|(?:no\s+unintended\s+explosions\s+or\s+flashes|steady\s+continuous\s+lighting\s+with\s+zero\s+sudden\s+flashes)\)\.)(\s+(?:(?!\b(?:STRICT|SINGLE|Smooth|Fixed|Solid|All\s+furniture|Cinematic|Ambient\s+Foley|Audio|no\s+music,\s*no\s+speech)\b)[^[\]]){12,520})(?=\s*(?:\[(?:Duration|Video\s+Model|Model|B-Roll)|fix\s+the\s+name\b|$))/i,
            (full, anchor, tail) => {
              if (
                /[áéíóúñ¿¡]/i.test(tail) ||
                /\b(?:el|la|los|las|un|una|del|para|con|que|como|hacia|desde|entre|quien|mientras|despu[eé]s|hasta|se\s+encontraba|escribi[oó]|desembarc[oó]|arrib[oó]|lleg[oó]|campamento|pesetas|barco|carta|madre|padre|doctor|m[eé]dico|poeta|gastado|boina|chamarra|gafas|junto)\b/i.test(
                  tail
                )
              ) {
                return anchor;
              }
              return full;
            }
          )
          .replace(
            /@([A-Za-z0-9_ÁÉÍÓÚáéíóúÑñ]+)(?:['’]s)?\b/g,
            (full, body) =>
              /^(?:Enfermer[ií]a|Hospital|Laboratorio|Escuela|Sala|Mesa|Planta|Playas?|Boticas?|Sal[oó]n|Puerto|Muelle|Calle|Plaza|Palacio|Iglesia|Catedral|Castillo|Ciudad|Oficina|Banco|F[aá]brica|Estaci[oó]n|Tren|Barco|Puente|Valle|R[ií]o|Mina|Taller|Mercado|Archivo|Biblioteca|Tribunal|Parlamento|C[aá]mara|Universidad|Instituto|Cl[ií]nica|Farmacia|Almac[eé]n|Bodega|Cuartel|Trinchera|Campo|Costa|Isla|Bah[ií]a|Teatro|Museo)_/i.test(
                body
              )
                ? 'the historical period setting'
                : /['’]s$/i.test(full)
                ? "the adult historical figure's"
                : 'the adult historical figure in period attire'
          )
          .trim()
          .slice(0, 3950);

        // 2. Determinar la duración exacta del clip elegida en la Etapa 1 (Clip 1 vs Clips 2+)
        const resolveClipDurationSeconds = () => {
          const explicit = Number(item.durationSeconds || item.duration);
          if (Number.isFinite(explicit) && explicit >= 1 && explicit <= 60) {
            return Math.round(explicit);
          }
          const rangeSrc = String(item.timeRange || item.videoPrompt || '');
          const rangeMatch = rangeSrc.match(/(\d{1,2}):(\d{2})\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})/);
          if (rangeMatch) {
            const startSec = parseInt(rangeMatch[1], 10) * 60 + parseInt(rangeMatch[2], 10);
            const endSec = parseInt(rangeMatch[3], 10) * 60 + parseInt(rangeMatch[4], 10);
            const diff = endSec - startSec;
            if (diff >= 1 && diff <= 60) {
              return diff;
            }
          }
          const promptSecMatch =
            String(item.videoPrompt || '').match(/across\s+the\s+full\s+(\d+)\s+seconds/i) ||
            String(item.videoPrompt || '').match(/throughout\s+the\s+(\d+)-second\s+shot/i) ||
            String(item.videoPrompt || '').match(/from\s+0s\s+to\s+(\d+)s/i);
          if (promptSecMatch) {
            const pSec = parseInt(promptSecMatch[1], 10);
            if (pSec >= 1 && pSec <= 60) {
              return pSec;
            }
          }
          return Number(item.clipNumber) === 1 ? 6 : 10;
        };

        const targetDurationSec = resolveClipDurationSeconds();

        // 3. Intentar PRIMERO generar Video nativo directo con 'Veo 3.1 - Lite [Lower Priority]' (Gratis / 0 créditos, x1 item)
        //    sin gastar créditos generando imagen previa.
        let videoDataUrl = '';
        let videoMediaId = undefined;
        let videoMode = 'FLOW_SDK';
        let startImageMediaId = undefined;
        let startImageDataUrl = '';
        let lastError = '';

        const baseVidOpts = {
          prompt: cleanVidPrompt,
          aspectRatio: ratio || '16:9',
          resolution: '720p',
          count: 1,
          sampleCount: 1,
          numOutputs: 1,
          outputsPerPrompt: 1,
          durationSeconds: targetDurationSec,
          duration: targetDurationSec,
          ...(referenceImageMediaIds.length > 0 ? { referenceImageMediaIds } : {}),
        };

        // 3A. Si el Tool dentro de Google Flow expuso window.__HUELLAS_GENERATE_VIDEO__, usarlo primero
        if (typeof window.__HUELLAS_GENERATE_VIDEO__ === 'function') {
          try {
            const customRes = await window.__HUELLAS_GENERATE_VIDEO__({
              ...baseVidOpts,
              clipNumber: item.clipNumber,
              clipId: item.id,
              modelDisplayName: 'Veo 3.1 - Lite [Lower Priority]',
            });
            if (customRes && (customRes.base64 || customRes.videoDataUrl)) {
              const vMime = customRes.mimeType || 'video/mp4';
              videoDataUrl =
                customRes.videoDataUrl || `data:${vMime};base64,${customRes.base64}`;
              videoMediaId = customRes.mediaId;
              videoMode = 'NATIVE_VIDEO_Veo 3.1 - Lite [Lower Priority]';
            }
          } catch (cErr) {
            lastError = String(cErr?.message || cErr || '');
          }
        }

        // 3B. Usar Flow.generate.video con 'Veo 3.1 - Lite [Lower Priority]' (probando primero la firma limpia exacta del SDK)
        if (!videoDataUrl && typeof sdk?.generate?.video === 'function') {
          const cleanMinimalOpts = {
            prompt: cleanVidPrompt,
            aspectRatio: ratio || '16:9',
            ...(referenceImageMediaIds.length > 0 ? { referenceImageMediaIds } : {}),
          };
          const vidAttempts = [
            {
              ...cleanMinimalOpts,
              modelDisplayName: 'Veo 3.1 - Lite [Lower Priority]',
            },
            {
              ...cleanMinimalOpts,
              resolution: '720p',
              durationSeconds: targetDurationSec,
              modelDisplayName: 'Veo 3.1 - Lite [Lower Priority]',
            },
            {
              ...baseVidOpts,
              modelDisplayName: 'Veo 3.1 - Lite [Lower Priority]',
              model: 'Veo 3.1 - Lite [Lower Priority]',
            },
            {
              ...cleanMinimalOpts,
            },
          ];
          for (const attemptOpts of vidAttempts) {
            try {
              const vidRes = await sdk.generate.video(attemptOpts);
              if (vidRes && (vidRes.base64 || vidRes.videoDataUrl)) {
                const vMime = vidRes.mimeType || 'video/mp4';
                videoDataUrl =
                  vidRes.videoDataUrl || `data:${vMime};base64,${vidRes.base64}`;
                videoMediaId = vidRes.mediaId;
                videoMode = 'NATIVE_VIDEO_Veo 3.1 - Lite [Lower Priority]';
                break;
              }
            } catch (vErr) {
              lastError = String(vErr?.message || vErr || '');
            }
          }
        }

        // 4. Extraer 3 Keyframes reales del video .MP4 generado para la auditoría en Etapa 8
        const frames = [];
        if (videoDataUrl) {
          try {
            const vidEl = document.createElement('video');
            vidEl.muted = true;
            vidEl.playsInline = true;
            vidEl.src = videoDataUrl;
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 3500);
              vidEl.onloadeddata = () => {
                clearTimeout(t);
                resolve();
              };
              vidEl.onerror = () => {
                clearTimeout(t);
                resolve();
              };
            });
            const dur = Number.isFinite(vidEl.duration) && vidEl.duration > 0.5 ? vidEl.duration : 6;
            const isVert = ratio === '9:16';
            const kfW = isVert ? 360 : 640;
            const kfH = isVert ? 640 : 360;
            const kfCanvas = document.createElement('canvas');
            kfCanvas.width = kfW;
            kfCanvas.height = kfH;
            const kfCtx = kfCanvas.getContext('2d');
            if (kfCtx) {
              for (const frac of [0.12, 0.5, 0.88]) {
                try {
                  vidEl.currentTime = Math.max(0.05, dur * frac);
                  await new Promise((r) => {
                    const st = setTimeout(r, 450);
                    vidEl.onseeked = () => {
                      clearTimeout(st);
                      r();
                    };
                  });
                  kfCtx.drawImage(vidEl, 0, 0, kfW, kfH);
                  frames.push(kfCanvas.toDataURL('image/jpeg', 0.85));
                } catch {}
              }
            }
          } catch (synthErr) {
            console.warn('[Huellas Flow SDK] Video keyframe extraction warning:', synthErr);
          }
        }

        if (!videoDataUrl && !startImageDataUrl) {
          return {
            hasSdk: true,
            ok: false,
            isNativeVideo: false,
            error: lastError || 'No se pudo generar el clip vía Flow SDK.',
          };
        }

        return {
          hasSdk: true,
          ok: true,
          isNativeVideo: Boolean(videoDataUrl && String(videoMode).startsWith('NATIVE_VIDEO')),
          mode: videoMode,
          mediaId: videoMediaId || startImageMediaId,
          startImageMediaId,
          startImageDataUrl,
          videoDataUrl: videoDataUrl || '',
          frames: frames.length > 0 ? frames : startImageDataUrl ? [startImageDataUrl] : [],
          duration: targetDurationSec,
        };
      },
      [clipItem, aspectRatio, referenceAssets],
      (r) => Boolean(r && r.hasSdk)
    );

    return res && res.hasSdk ? res : { hasSdk: false, ok: false };
  } catch (err) {
    return { hasSdk: false, ok: false, error: String(err?.message || err) };
  }
}

/**
 * Inyecta el JSON del proyecto en la interfaz visual de Story Studio (pestaña "2. Assets" o "3. Storyboard")
 * dentro del frame/OOPIF para que las tarjetas y sus imágenes generadas se vean en pantalla dentro de Story Studio.
 */
async function syncProjectJsonIntoStoryStudioUI(
  tabId,
  storyStudioJsonStr,
  triggerAutocreate = false,
  targetSection = 'ASSETS'
) {
  if (!storyStudioJsonStr) return { synced: false };
  try {
    const res = await evaluateAcrossAllFlowFramesAndOopifs(
      tabId,
      async (jsonStr, shouldAutocreate, sectionTarget) => {
        const sleepFrame = (ms) => new Promise((r) => setTimeout(r, ms));
        const isStoryStudioFrame =
          Boolean(document.getElementById('story-studio-modal-root')) ||
          (Array.from(document.querySelectorAll('button')).some((b) =>
            /1\.\s*Script/i.test(b.textContent || '')
          ) &&
            Array.from(document.querySelectorAll('button')).some((b) =>
              /2\.\s*Assets/i.test(b.textContent || '')
            )) ||
          Array.from(document.querySelectorAll('button')).some((b) =>
            /^get started$/i.test((b.textContent || '').trim())
          );

        if (!isStoryStudioFrame) return { synced: false };

        const getStartedBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          /get started/i.test((b.textContent || '').trim())
        );
        if (getStartedBtn) {
          try {
            getStartedBtn.click();
            await sleepFrame(220);
          } catch {}
        }

        const origInputClick = HTMLInputElement.prototype.click;
        let jsonInjected = false;
        HTMLInputElement.prototype.click = function () {
          if (this.type === 'file' && (this.accept === '.json' || !this.accept)) {
            HTMLInputElement.prototype.click = origInputClick;
            try {
              const file = new File([jsonStr], 'Huellas_Story_Studio.json', {
                type: 'application/json',
              });
              const dt = new DataTransfer();
              dt.items.add(file);
              this.files = dt.files;
              jsonInjected = true;
              if (typeof this.onchange === 'function') {
                this.onchange({ target: this });
              } else {
                this.dispatchEvent(new Event('change', { bubbles: true }));
              }
            } catch {}
            return;
          }
          return origInputClick.apply(this, arguments);
        };

        const headerMoreBtn = Array.from(document.querySelectorAll('header button')).find((b) =>
          (b.textContent || '').includes('more_vert')
        );
        if (headerMoreBtn) {
          headerMoreBtn.click();
          await sleepFrame(150);
          const openStoryBtn = Array.from(document.querySelectorAll('header button')).find((b) =>
            /open story/i.test((b.textContent || '').trim())
          );
          if (openStoryBtn) {
            openStoryBtn.click();
          }
        }

        setTimeout(() => {
          HTMLInputElement.prototype.click = origInputClick;
        }, 1200);

        await sleepFrame(450);

        const targetTabRegex =
          sectionTarget === 'STORYBOARD' ? /3\.\s*Storyboard/i : /2\.\s*Assets/i;
        const tabBtn = Array.from(document.querySelectorAll('header button')).find((b) =>
          targetTabRegex.test((b.textContent || '').trim())
        );
        if (tabBtn) {
          tabBtn.click();
          await sleepFrame(400);
        }

        let triggeredSections = 0;
        if (shouldAutocreate) {
          if (sectionTarget === 'STORYBOARD') {
            const moreBtns = Array.from(document.querySelectorAll('main button')).filter((b) =>
              (b.textContent || '').includes('more_vert')
            );
            for (const mb of moreBtns) {
              mb.click();
              await sleepFrame(160);
              const autoBtn = Array.from(document.querySelectorAll('main button')).find((b) =>
                /autocreate images/i.test((b.textContent || '').trim())
              );
              if (autoBtn && !autoBtn.disabled) {
                autoBtn.click();
                triggeredSections++;
                await sleepFrame(220);
              }
            }
          } else {
            const sections = Array.from(document.querySelectorAll('main section'));
            for (const sec of sections) {
              const secMoreBtn = Array.from(sec.querySelectorAll('button')).find((b) =>
                (b.textContent || '').includes('more_vert')
              );
              if (secMoreBtn) {
                secMoreBtn.click();
                await sleepFrame(150);
                const autoCreateBtn = Array.from(sec.querySelectorAll('button')).find((b) =>
                  /autocreate images/i.test((b.textContent || '').trim())
                );
                if (autoCreateBtn && !autoCreateBtn.disabled) {
                  autoCreateBtn.click();
                  triggeredSections++;
                  await sleepFrame(200);
                }
              }
            }
          }
        }

        return { synced: true, jsonInjected, triggeredSections };
      },
      [storyStudioJsonStr, triggerAutocreate, targetSection],
      (r) => Boolean(r && r.synced)
    );
    return res && res.synced ? res : { synced: false };
  } catch {
    return { synced: false };
  }
}

/**
 * Ejecuta la generación de todas las @Referencias en una cola concurrente de 2 en 2
 * llamando directamente a window.__HUELLAS_FLOW_SDK__.generate.image y enviando cada
 * imagen capturada a Huellas Master (y actualizando las tarjetas en Story Studio).
 */
async function runReferencesQueueViaDirectFlowSdk(
  tabId,
  senderWindowId,
  storyStudioJsonStr,
  referenceItems = []
) {
  // 1. Mostrar inmediatamente las tarjetas de @Personas y Lugares en la pestaña "2. Assets" de Story Studio
  if (storyStudioJsonStr) {
    await syncProjectJsonIntoStoryStudioUI(tabId, storyStudioJsonStr, false);
  }

  let parsedProject = null;
  if (storyStudioJsonStr) {
    try {
      parsedProject = JSON.parse(storyStudioJsonStr);
    } catch {}
  }

  const total = referenceItems.length;
  let completed = 0;
  let failed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(2, total);

  async function worker() {
    while (nextIdx < total) {
      const currentIdx = nextIdx++;
      const item = referenceItems[currentIdx];
      if (!item) continue;

      broadcastToHuellasTabsInSameWindow(senderWindowId, {
        type: 'BRIDGE_STATUS',
        service: 'FLOW',
        status: 'GENERATING',
        message: `🍌 Flow SDK (${completed + 1}/${total}): Generando imagen de referencia para ${item.tag} en Nano Banana 3...`,
        mediaType: 'REFERENCES',
      });

      const genRes = await generateSingleImageViaFlowSdk(
        tabId,
        item.formattedPrompt || item.prompt,
        '16:9'
      );

      if (genRes && genRes.ok && genRes.imageDataUrl) {
        completed++;
        // Enviar inmediatamente la imagen en base64 a Huellas Master para que aparezca en la tarjeta de Etapa 6 y se guarde en 04_Referencias
        broadcastToHuellasTabsInSameWindow(senderWindowId, {
          type: 'FLOW_REFERENCE_CAPTURED',
          referenceId: item.id,
          referenceTag: item.tag,
          referenceIndex: currentIdx,
          mediaId: genRes.mediaId,
          imageDataUrl: genRes.imageDataUrl,
        });

        // Actualizar también el JSON de Story Studio para que la tarjeta en Story Studio tenga la imagen
        if (parsedProject && Array.isArray(parsedProject.assets)) {
          const rawB64 = genRes.imageDataUrl.split(',')[1] || '';
          const targetAsset =
            parsedProject.assets.find((a) => a.id === item.id) || parsedProject.assets[currentIdx];
          if (targetAsset && rawB64) {
            const imgId = `img-${item.id || currentIdx}`;
            targetAsset.base64 = rawB64;
            targetAsset.referenceImageId = imgId;
            targetAsset.supportingImages = [
              { id: imgId, mediaId: genRes.mediaId, base64: rawB64 },
            ];
          }
        }
      } else {
        failed++;
        console.warn('[Huellas Flow SDK] Falló referencia:', item.tag, genRes?.error);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  // Al terminar la cola, sincronizar el proyecto con todas las imágenes dentro de Story Studio para que se vean en "2. Assets"
  if (parsedProject && completed > 0) {
    try {
      await syncProjectJsonIntoStoryStudioUI(tabId, JSON.stringify(parsedProject, null, 2), false);
    } catch {}
  }

  broadcastToHuellasTabsInSameWindow(senderWindowId, {
    type: 'BRIDGE_STATUS',
    service: 'FLOW',
    status: completed > 0 ? 'SUCCESS' : 'ERROR',
    message:
      completed > 0
        ? `✅ ¡${completed}/${total} imágenes de @Referencias generadas con Flow SDK (🍌 Nano Banana 3), guardadas en tu Media Gallery de Flow, importadas a tus tarjetas de Etapa 6 y guardadas en 04_Referencias!`
        : `⚠️ No se pudieron generar las imágenes vía Flow SDK (${failed} fallidas).`,
    mediaType: 'REFERENCES',
  });
}

/**
 * Orquestador completo para Google Flow:
 * 1. Pega el prompt en MAIN world ANTES de abrir chrome.debugger.
 * 2. Si el prompt sigue en la caja, abre chrome.debugger, espera 350ms, hace clic físico
 *    sobre button.generate-icon-button y si aún queda texto envía Enter físico.
 */
async function executeFlowPromptHardware(tabId, rawPromptText, payload = {}) {
  const mediaType = String(payload.mediaType || '');
  const logoDataUrl = String(payload.logoDataUrl || '');
  const shouldAutoSubmit = payload.autoSubmit !== false;

  // 1. Activar la pestaña de Google Flow únicamente si focusTab === true
  if (payload.focusTab === true) {
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab?.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    await sleep(150);
  }

  // 2. Modo Sigiloso y Mínimo (idéntico a Gemini y Flow Music):
  //    - Sólo en el top-frame de Google Flow (`target: { tabId }`, NUNCA `allFrames: true` para no tocar iframes de reCAPTCHA Enterprise).
  //    - Sin adjuntar `chrome.debugger` ni tocar el menú desplegable de modelos.
  //    - Un único clic limpio (`genBtn.click()`) con pausa natural tras actualizar ProseMirror.
  const mainAttempts = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [rawPromptText, mediaType, logoDataUrl, shouldAutoSubmit],
    func: injectPromptIntoBottomEditor,
  });

  const mainAttempt = (mainAttempts || [])[0];
  if (!mainAttempt?.result?.injected) {
    throw new Error(
      mainAttempt?.result?.error || 'No se encontró la caja de prompt en la página principal de Google Flow.'
    );
  }

  return {
    success: true,
    submitted: shouldAutoSubmit && Boolean(mainAttempt.result.clickedGenBtnInMain),
    method: 'STEALTH_MAIN_DIRECT',
  };
}

// ============================================================================
// MESSAGE LISTENER (HUELLAS MASTER + CONTENT SCRIPTS)
// ============================================================================

function huellasDebugLog(event, data) {
  try {
    fetch('http://localhost:4200/api/extension/debug-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: Date.now(), event, data }),
    }).catch(() => {});
  } catch {}
}

// ============================================================================
// PESTAÑA DE GEMINI OCULTA (v2.9.40)
// A Gemini page that is loaded or navigated while its tab is hidden (another tab selected in that window)
// never finishes drawing itself: no conversation, no model picker, and a Send that only flips to "Stop"
// without sending anything (measured 2026-12-03). With the debugger attached and focus emulation on, Chrome
// treats the page as visible and it draws itself in the background, so the user's tab is not taken away.
// The hold lasts from the moment the order reaches the tab until the content script confirms it was sent.
// Last resort when the page still does not draw: show the tab for a moment and go back afterwards.
// ============================================================================
const HUELLAS_AWAKE_HOLD_TTL_MS = 240000;

async function huellasGeminiPageState(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const picker = document.querySelector('[data-test-id="bard-mode-menu-button"], button.input-area-switch');
        const input = document.querySelector(
          'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]'
        );
        const path = location.pathname;
        const bodyLen = document.body ? (document.body.innerText || '').length : 0;
        return {
          hidden: document.hidden,
          complete: document.readyState === 'complete',
          picker: Boolean(picker && picker.offsetParent !== null),
          input: Boolean(input),
          turns: document.querySelectorAll('user-query, model-response').length,
          bodyLen,
          isChat: /\/app\/[0-9a-z]{6,}/i.test(path),
          path,
        };
      },
    });
    return (res && res[0] && res[0].result) || null;
  } catch {
    return null;
  }
}

async function huellasAcquireAwakeHold(tabId, reason) {
  let hold = huellasAwakeHolds.get(tabId);
  const attachHold = async (h) => {
    const target = { tabId };
    h.attaching = (async () => {
      const t0 = Date.now();
      try {
        await Promise.race([
          huellasRawDebuggerAttach(target, '1.3'),
          sleep(6000).then(() => {
            throw new Error('attach_timeout');
          }),
        ]);
        h.attached = true;
        h.attachError = '';
      } catch (err) {
        h.attachError = String(err?.message || err);
        // Already attached by an earlier step of this same extension: the session is usable as it is
        h.attached = Boolean(await cdpSendWithTimeout(target, 'Runtime.evaluate', { expression: '1' }, 900));
      }
      h.attachMs = Date.now() - t0;
      if (h.attached) {
        await cdpSendWithTimeout(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 1500);
      }
    })();
    await h.attaching.catch(() => {});
    h.attaching = null;
  };
  if (hold) {
    if (hold.attaching) await hold.attaching.catch(() => {});
    // The session was lost meanwhile (the debugging bar was closed, or a leftover clean-up): take it again
    if (!hold.attached) await attachHold(hold);
    hold.deadline = Date.now() + HUELLAS_AWAKE_HOLD_TTL_MS;
    return hold;
  }
  hold = {
    attached: false,
    attaching: null,
    borrowers: 0,
    deadline: Date.now() + HUELLAS_AWAKE_HOLD_TTL_MS,
    since: Date.now(),
    attachMs: 0,
    attachError: '',
    broughtToFront: false,
    prevActiveTabId: null,
    reason: String(reason || ''),
  };
  huellasAwakeHolds.set(tabId, hold);
  await attachHold(hold);
  hold.deadline = Date.now() + HUELLAS_AWAKE_HOLD_TTL_MS;
  huellasStartAwakeHoldWatchdog();
  return hold;
}

// A hold must never outlive its order: this check runs every few seconds while any hold exists. Its
// chrome.tabs call also keeps the service worker from going to sleep with the debugger still attached.
let huellasAwakeHoldWatchdog = null;
function huellasStartAwakeHoldWatchdog() {
  if (huellasAwakeHoldWatchdog) return;
  huellasAwakeHoldWatchdog = setInterval(async () => {
    for (const [tabId, hold] of [...huellasAwakeHolds]) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        huellasAwakeHolds.delete(tabId);
        continue;
      }
      if (Date.now() > (hold.deadline || 0)) await huellasReleaseAwakeHold(tabId, 'ttl').catch(() => {});
    }
    if (huellasAwakeHolds.size === 0 && huellasAwakeHoldWatchdog) {
      clearInterval(huellasAwakeHoldWatchdog);
      huellasAwakeHoldWatchdog = null;
    }
  }, 5000);
}

// The service worker starts with no holds in memory: a debugger session of this extension still attached
// to a Gemini or Suno tab is a leftover (the worker was stopped mid-order) and would keep that page "visible" and
// Chrome's "is debugging this browser" bar up for good. Sessions of other debuggers cannot be detached from
// here, so they are left alone.
(async () => {
  try {
    const targets = await chrome.debugger.getTargets();
    for (const t of targets || []) {
      if (!t || !t.attached || typeof t.tabId !== 'number') continue;
      if (!/^https:\/\/(gemini\.google\.com|(www\.)?suno\.com)\//i.test(String(t.url || ''))) continue;
      if (huellasAwakeHolds.has(t.tabId)) continue;
      const target = { tabId: t.tabId };
      const ours = await cdpSendWithTimeout(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 900);
      if (!ours) continue;
      await huellasRawDebuggerDetach(target).catch(() => {});
      huellasDebugLog('bg:hidden-tab-released', { tabId: t.tabId, why: 'leftover-at-startup' });
    }
  } catch {}
})();

async function huellasReleaseAwakeHold(tabId, why) {
  const hold = huellasAwakeHolds.get(tabId);
  if (!hold) return false;
  if (hold.attaching) await hold.attaching.catch(() => {});
  // A step that borrowed the debugger session is still using it: let it finish (a few seconds at most)
  for (let i = 0; i < 20 && hold.borrowers > 0; i++) await sleep(400);
  huellasAwakeHolds.delete(tabId);
  const target = { tabId };
  if (hold.attached) {
    await cdpSendWithTimeout(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 700);
    await huellasRawDebuggerDetach(target).catch(() => {});
  }
  let restoredTab = false;
  if (hold.broughtToFront && hold.prevActiveTabId) {
    try {
      // Only when the Gemini tab is still the one shown: the user may have moved on by themselves
      const cur = await chrome.tabs.get(tabId);
      if (cur && cur.active) {
        await chrome.tabs.update(hold.prevActiveTabId, { active: true });
        restoredTab = true;
      }
    } catch {}
  }
  huellasDebugLog('bg:hidden-tab-released', {
    tabId,
    why: String(why || ''),
    heldMs: Date.now() - hold.since,
    attached: hold.attached,
    broughtToFront: hold.broughtToFront,
    restoredTab,
  });
  return true;
}

// Suno while it makes a song (12/10/2026). With the Mac's screen locked (the user asks from the iPhone) Chrome
// marks every tab hidden, even the one in front: the Suno page was never drawn, so its form stayed empty for the
// 10 minutes the order waited (trailer 2 of Video 30). The same debugger hold as Gemini's keeps it drawn (measured
// with the screen locked: hidden → visible, 0 → 48 frames per second, its song list loaded). It is only taken
// while the tab is hidden (no debugging bar while the user sees Suno), and given back when the song or an
// error arrives, or after HUELLAS_SUNO_DRAW_MAX_MS.
const HUELLAS_SUNO_DRAW_MAX_MS = 12 * 60 * 1000;
const huellasSunoDrawOrders = new Map(); // Suno tabId -> { until, timer }
async function huellasTabIsHidden(tabId) {
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.hidden });
    return Boolean(r && r[0] && r[0].result);
  } catch {
    return null;
  }
}
async function huellasSunoDrawCheck(tabId) {
  const order = huellasSunoDrawOrders.get(tabId);
  if (!order) return;
  if (Date.now() > order.until) return void huellasEndSunoTabDrawn(tabId, 'time-limit');
  const hold = huellasAwakeHolds.get(tabId);
  if (hold) {
    hold.deadline = order.until;
    return;
  }
  // Hidden now (screen locked, or another tab in view): keep it drawn from here on
  if ((await huellasTabIsHidden(tabId)) === true && huellasSunoDrawOrders.has(tabId)) {
    const h = await huellasAcquireAwakeHold(tabId, 'suno-song');
    h.deadline = order.until;
    huellasDebugLog('bg:hidden-tab-hold', { tabId, reason: 'suno-song', attached: h.attached, attachMs: h.attachMs, attachError: h.attachError });
  }
}
async function huellasKeepSunoTabDrawn(tabId) {
  const old = huellasSunoDrawOrders.get(tabId);
  if (old && old.timer) clearInterval(old.timer);
  const order = { until: Date.now() + HUELLAS_SUNO_DRAW_MAX_MS, timer: null };
  huellasSunoDrawOrders.set(tabId, order);
  // Checked every few seconds: the screen may lock while the song is being made (the chrome.* calls also keep
  // the service worker awake, as the hold's own watchdog does)
  order.timer = setInterval(() => void huellasSunoDrawCheck(tabId).catch(() => {}), 4000);
  await huellasSunoDrawCheck(tabId).catch(() => {});
}
async function huellasEndSunoTabDrawn(tabId, why) {
  const order = huellasSunoDrawOrders.get(tabId);
  if (!order) return;
  huellasSunoDrawOrders.delete(tabId);
  if (order.timer) clearInterval(order.timer);
  await huellasReleaseAwakeHold(tabId, `suno:${why}`).catch(() => {});
}

// A Gemini/Suno tab brought to the front for an order remembers the tab that was in view, and that tab is
// shown again once the order ends (answer captured, song saved or error). A new order to the same tab within
// a few seconds cancels the return, so a queue of songs or of parts does not flicker between tabs.
// The Huellas tab that sent each Gemini or Suno order (12/13/2026): what the Gemini tab reports (statuses and the answer)
// also goes back to that tab when it lives in another Chrome window. The same-window relay used to hand the answer
// to whichever Huellas tab shared Gemini's window, and the tab that asked stayed on «Creando…» forever.
const HUELLAS_ORDER_ORIGINS_KEY = 'huellasGeminiOrderOrigins';
const huellasGeminiOrderOrigins = new Map(); // gemini tabId -> { tabId, windowId, at }
async function huellasSaveGeminiOrderOrigins() {
  try {
    await chrome.storage.session.set({ [HUELLAS_ORDER_ORIGINS_KEY]: Object.fromEntries(huellasGeminiOrderOrigins) });
  } catch {}
}
async function huellasRememberGeminiOrderOrigin(geminiTabId, originTab) {
  if (!geminiTabId || !originTab || !originTab.id) return;
  huellasGeminiOrderOrigins.set(String(geminiTabId), { tabId: originTab.id, windowId: originTab.windowId, at: Date.now() });
  await huellasSaveGeminiOrderOrigins();
}
async function huellasForgetGeminiOrderOrigin(geminiTabId) {
  if (!geminiTabId) return;
  if (huellasGeminiOrderOrigins.delete(String(geminiTabId))) await huellasSaveGeminiOrderOrigins();
  else {
    try {
      const st = await chrome.storage.session.get(HUELLAS_ORDER_ORIGINS_KEY);
      const saved = (st && st[HUELLAS_ORDER_ORIGINS_KEY]) || {};
      if (saved[String(geminiTabId)]) {
        delete saved[String(geminiTabId)];
        await chrome.storage.session.set({ [HUELLAS_ORDER_ORIGINS_KEY]: saved });
      }
    } catch {}
  }
}
async function huellasGetGeminiOrderOrigin(geminiTabId) {
  if (!geminiTabId) return null;
  let rec = huellasGeminiOrderOrigins.get(String(geminiTabId)) || null;
  if (!rec) {
    try {
      const st = await chrome.storage.session.get(HUELLAS_ORDER_ORIGINS_KEY);
      const saved = (st && st[HUELLAS_ORDER_ORIGINS_KEY]) || {};
      rec = saved[String(geminiTabId)] || null;
      if (rec) huellasGeminiOrderOrigins.set(String(geminiTabId), rec);
    } catch {}
  }
  if (!rec || Date.now() - Number(rec.at || 0) > 3 * 60 * 60 * 1000) return null;
  return rec;
}
// Relays what an AI tab reports. When the order's Huellas tab is in ANOTHER window, it gets the message; the answer
// itself goes only to it (another window's Huellas tab would save it "in the background" from an older copy of the
// documentary); statuses still reach the Huellas tabs of Gemini's window as before. Same window: unchanged.
async function huellasRelayFromAiTab(sender, senderWindowId, payload) {
  const fromTabId = sender?.tab?.id;
  const origin = fromTabId ? await huellasGetGeminiOrderOrigin(fromTabId) : null;
  if (origin && origin.windowId !== senderWindowId) {
    const originTab = await chrome.tabs.get(origin.tabId).catch(() => null);
    if (originTab && originTab.id && isHuellasUrl(originTab.url, originTab.title)) {
      chrome.tabs.sendMessage(originTab.id, payload).catch(() => {});
      if (payload && (payload.type === 'GEMINI_RESPONSE_READY' || (payload.type === 'SUNO_AUDIO_CAPTURED' && !payload.fromPassiveScan))) {
        huellasDebugLog('bg:result-to-origin-tab', { fromTabId, originTabId: originTab.id, type: payload.type, stage: payload.stageNumber, track: payload.trackNumber });
        return 1;
      }
      try {
        const sameWindow = typeof senderWindowId === 'number' ? await chrome.tabs.query({ windowId: senderWindowId }) : [];
        for (const t of sameWindow) {
          if (t.id && t.id !== originTab.id && isHuellasUrl(t.url)) chrome.tabs.sendMessage(t.id, payload).catch(() => {});
        }
      } catch {}
      return 1;
    }
  }
  return broadcastToHuellasTabsInSameWindow(senderWindowId, payload);
}

const huellasReturnTabs = new Map(); // order tabId -> { prevTabId, timer }
const HUELLAS_RETURN_TABS_KEY = 'huellasReturnTabs';
const HUELLAS_RETURN_TAB_DELAY_MS = 4000;
// Tabs whose chat is being renamed right now: going back to the previous tab hides the Gemini tab, and a hidden
// tab neither takes the debugger clicks nor answers page scripts reliably, so the rename stayed on its open dialog
// without pressing "Rename" (Video 34 Deep Research, 12/08/2026). The return waits for the rename (max 60 s).
const huellasRenameInProgressTabs = new Map();
async function huellasRememberTabBeforeFront(tabId, opts = {}) {
  try {
    const pending = huellasReturnTabs.get(tabId);
    if (pending && pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return;
    // The order tab's window is raised over the user's window (fromWindowId): remember the user's tab there, so it
    // comes back (with its window) when the order ends — also when the order tab was already the active one
    const fromWindowId = typeof opts.fromWindowId === 'number' && opts.fromWindowId !== tab.windowId ? opts.fromWindowId : null;
    if (!fromWindowId && tab.active) return;
    const [cur] = await chrome.tabs.query({ active: true, windowId: fromWindowId ?? tab.windowId });
    if (!cur || cur.id === tabId) return;
    huellasReturnTabs.set(tabId, { prevTabId: cur.id, timer: null });
    const st = await chrome.storage.session.get(HUELLAS_RETURN_TABS_KEY).catch(() => ({}));
    const saved = { ...((st && st[HUELLAS_RETURN_TABS_KEY]) || {}), [tabId]: cur.id };
    await chrome.storage.session.set({ [HUELLAS_RETURN_TABS_KEY]: saved }).catch(() => {});
  } catch {}
}
async function huellasReturnToPreviousTab(tabId, reason) {
  try {
    let entry = huellasReturnTabs.get(tabId);
    if (!entry) {
      // The service worker may have restarted while the order was running
      const st = await chrome.storage.session.get(HUELLAS_RETURN_TABS_KEY).catch(() => ({}));
      const prev = st && st[HUELLAS_RETURN_TABS_KEY] && st[HUELLAS_RETURN_TABS_KEY][tabId];
      if (!prev) return;
      entry = { prevTabId: prev, timer: null };
      huellasReturnTabs.set(tabId, entry);
    }
    if (entry.timer) return;
    entry.timer = setTimeout(async () => {
      huellasReturnTabs.delete(tabId);
      try {
        const st = await chrome.storage.session.get(HUELLAS_RETURN_TABS_KEY).catch(() => ({}));
        const saved = { ...((st && st[HUELLAS_RETURN_TABS_KEY]) || {}) };
        delete saved[tabId];
        await chrome.storage.session.set({ [HUELLAS_RETURN_TABS_KEY]: saved }).catch(() => {});
        for (let w = 0; w < 120 && huellasRenameInProgressTabs.has(tabId); w++) await sleep(500);
        const tab = await chrome.tabs.get(tabId);
        if (!tab || !tab.active) return; // the user already moved to another tab
        const prevTab = await chrome.tabs.get(entry.prevTabId);
        await chrome.tabs.update(entry.prevTabId, { active: true });
        // The user's tab is in another window: bring that window back too, if the order's window is still in front
        let raisedBack = false;
        if (prevTab && prevTab.windowId !== tab.windowId) {
          const w = await chrome.windows.get(tab.windowId).catch(() => null);
          if (w && w.focused) {
            await chrome.windows.update(prevTab.windowId, { focused: true }).catch(() => {});
            raisedBack = true;
          }
        }
        huellasDebugLog('bg:order-tab-returned', { tabId, prevTabId: entry.prevTabId, reason, raisedBack });
      } catch {}
    }, HUELLAS_RETURN_TAB_DELAY_MS);
  } catch {}
}

// Every order shows its Gemini / Suno tab: the tab becomes the one in view in its window, and the tab that was in
// view comes back when the order ends. When the order comes from a Huellas Master page whose window is the one in
// front (fromWindowId) and the order tab lives in another Chrome window, that window is raised too (12/06/2026: the
// doc's Gemini chat and Suno were already the active tabs of a window behind, so nothing came to the front). Orders
// that arrive through the Mac (iPhone) pass no fromWindowId and never raise a window.
async function huellasShouldRaiseOrderWindow(tab, fromWindowId) {
  if (!tab || typeof fromWindowId !== 'number' || tab.windowId === fromWindowId) return false;
  // The work window (work-tabs.js, 12/17/2026) stays where it is while someone is at the Mac: the order tab becomes
  // the one in view there, and the user keeps working in Huellas Master
  if (tab.windowId === huellasWorkWindow.id && !huellasMacUnattended) return false;
  try {
    const from = await chrome.windows.get(fromWindowId);
    const own = await chrome.windows.get(tab.windowId);
    return Boolean(from && from.focused && own && !own.focused);
  } catch {
    return false;
  }
}
// A tab of another session in the order tab's window (a tab group: Claude in Chrome, e.g. YouTube Studio) takes
// the front back within a second, and the order tab stays hidden and frozen: from 9:29 PM on 12/19/2026 no order of
// Etapa 11 even went out (48 pieces, 300 s timeouts on Neon and Helium). Such an order tab gets a window of its own,
// same place and size, without taking the focus.
async function huellasGiveOrderTabOwnWindow(tab) {
  try {
    const others = await chrome.tabs.query({ windowId: tab.windowId });
    const foreign = others.filter((t) => t.id !== tab.id && typeof t.groupId === 'number' && t.groupId !== -1);
    if (!foreign.length) return tab;
    const win = await chrome.windows.get(tab.windowId);
    const created = await chrome.windows.create({
      tabId: tab.id,
      focused: false,
      ...(win && win.state === 'normal'
        ? { left: win.left, top: win.top, width: win.width, height: win.height }
        : {}),
    });
    huellasDebugLog('bg:order-tab-own-window', { tabId: tab.id, fromWindowId: tab.windowId, windowId: created && created.id, foreignTabs: foreign.length });
    return (await chrome.tabs.get(tab.id).catch(() => null)) || tab;
  } catch (err) {
    huellasDebugLog('bg:order-tab-own-window-failed', { tabId: tab && tab.id, error: String((err && err.message) || err) });
    return tab;
  }
}

async function huellasShowOrderTab(tabId, opts = {}) {
  try {
    let tab = await chrome.tabs.get(tabId);
    if (!tab) return false;
    tab = await huellasGiveOrderTabOwnWindow(tab);
    // A new order to a tab that is still in front from the previous one cancels that order's pending return, and
    // keeps where to return to for when this order ends. Before 2.9.65 the early exit below skipped it: two
    // language orders in a row (Video 34, Etapa 11, 12/13/2026) and the tab went away 3 s after the second was
    // sent, so its answer was not drawn and timed out.
    const pendingReturn = huellasReturnTabs.get(tabId);
    if (pendingReturn && pendingReturn.timer) {
      clearTimeout(pendingReturn.timer);
      pendingReturn.timer = null;
      huellasDebugLog('bg:order-tab-return-cancelled', { tabId, stage: opts.stage, prevTabId: pendingReturn.prevTabId });
    }
    const raise = await huellasShouldRaiseOrderWindow(tab, opts.fromWindowId);
    if (tab.active && !raise) return false;
    await huellasRememberTabBeforeFront(tabId, raise ? { fromWindowId: opts.fromWindowId } : {});
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });
    if (raise) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    huellasDebugLog(opts.logEvent || 'bg:order-tab-front', { tabId, stage: opts.stage, raisedWindow: raise });
    return true;
  } catch {
    return false;
  }
}
async function huellasShowGeminiOrderTab(tabId, stage, opts = {}) {
  return huellasShowOrderTab(tabId, { ...opts, stage, logEvent: 'bg:gemini-order-tab-front' });
}

// Makes sure a Gemini tab that is about to receive (or send) an order is drawn. Does nothing for a tab the
// user can see. opts: stage, reason, waitReady (false = only start the hold), requirePicker (the model picker
// must be there), maxWaitMs, allowFront (false = never show the tab), forceFront (show it right away).
async function huellasEnsureGeminiTabAwake(tabId, opts = {}) {
  const t0 = Date.now();
  const out = { wasHidden: false, ready: false, method: 'visible', attached: false, ms: 0 };
  try {
    let st = await huellasGeminiPageState(tabId);
    if (!st) {
      await sleep(400);
      st = await huellasGeminiPageState(tabId);
    }
    // The page cannot be read at all (still loading, or not a page scripts can reach): nothing to do here
    if (!st && !opts.forceFront) return out;
    const isReady = (s) =>
      Boolean(
        s &&
          s.input &&
          (opts.requirePicker ? s.picker : s.picker || (!s.isChat && s.bodyLen > 300)) &&
          (!s.isChat || s.turns > 0 || s.pickerSince >= 3000)
      );
    let pickerSeenAt = 0;
    const readState = async () => {
      const s = await huellasGeminiPageState(tabId);
      if (s) {
        if (s.picker && !pickerSeenAt) pickerSeenAt = Date.now();
        s.pickerSince = pickerSeenAt ? Date.now() - pickerSeenAt : 0;
      }
      return s;
    };
    const existingHold = huellasAwakeHolds.get(tabId);
    if (st && !st.hidden && !existingHold && !opts.forceFront) {
      out.ready = Boolean(st.input && st.picker);
      return out;
    }
    out.wasHidden = true;
    const hold = await huellasAcquireAwakeHold(tabId, opts.reason);
    out.attached = hold.attached;
    out.method = hold.attached ? 'focus-emulation' : 'none';
    if (opts.waitReady === false) {
      huellasDebugLog('bg:hidden-tab-hold', {
        tabId,
        stage: opts.stage,
        reason: opts.reason,
        attached: hold.attached,
        attachMs: hold.attachMs,
        attachError: hold.attachError,
      });
      return out;
    }
    const waitReady = async (maxMs) => {
      const until = Date.now() + maxMs;
      while (Date.now() < until) {
        st = await readState();
        if (isReady(st)) return true;
        await sleep(350);
      }
      return false;
    };
    const showTab = async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab || tab.active) return false;
        const act = await chrome.tabs.query({ windowId: tab.windowId, active: true });
        if (!hold.broughtToFront) hold.prevActiveTabId = (act && act[0] && act[0].id) || null;
        await chrome.tabs.update(tabId, { active: true });
        hold.broughtToFront = true;
        return true;
      } catch {
        return false;
      }
    };
    if (opts.forceFront) await showTab();
    out.ready = await waitReady(hold.attached || opts.forceFront ? Number(opts.maxWaitMs) || 15000 : 1500);
    if (!out.ready && opts.allowFront !== false && !opts.forceFront && (await showTab())) {
      out.ready = await waitReady(7000);
    }
    if (hold.broughtToFront) out.method = 'brought-to-front';
    out.ms = Date.now() - t0;
    huellasDebugLog('bg:hidden-tab-awake', {
      tabId,
      stage: opts.stage,
      reason: opts.reason,
      method: out.method,
      attached: hold.attached,
      attachMs: hold.attachMs,
      attachError: hold.attachError,
      ready: out.ready,
      ms: out.ms,
      picker: Boolean(st && st.picker),
      turns: st ? st.turns : null,
      bodyLen: st ? st.bodyLen : null,
      path: st ? st.path : '',
    });
  } catch (err) {
    out.error = String(err?.message || err);
  }
  out.ms = Date.now() - t0;
  return out;
}

chrome.debugger.onDetach.addListener((source) => {
  // The user closed the "is debugging this browser" bar, or the tab went away: the hold no longer has a session
  const hold = source && typeof source.tabId === 'number' ? huellasAwakeHolds.get(source.tabId) : null;
  if (hold) hold.attached = false;
});

// Pestañas de Gemini con una orden en marcha: reciben un "tick" cada 400 ms para que sus temporizadores
// no se congelen cuando la pestaña está oculta (Chrome los frena a 1/min en segundo plano).
const huellasGeminiTickTabs = new Map(); // tabId -> startedAt
let huellasGeminiTickTimer = null;
function huellasStartGeminiTicks(tabId) {
  if (!tabId) return;
  huellasGeminiTickTabs.set(tabId, Date.now());
  if (huellasGeminiTickTimer) return;
  huellasGeminiTickTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, startedAt] of [...huellasGeminiTickTabs]) {
      if (now - startedAt > 30 * 60 * 1000) {
        huellasGeminiTickTabs.delete(id);
        continue;
      }
      chrome.tabs.sendMessage(id, { target: 'GEMINI_TICK', action: 'HUELLAS_TICK' }).catch(() => {
        huellasGeminiTickTabs.delete(id);
      });
    }
    if (huellasGeminiTickTabs.size === 0) {
      clearInterval(huellasGeminiTickTimer);
      huellasGeminiTickTimer = null;
    }
  }, 400);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return false;
  if (
    sender?.tab?.id &&
    ((message.type === 'GEMINI_RESPONSE_READY' && !/^(?:AUTO_RECOVER|MANUAL_GRAB)/.test(String(message.taskType || ''))) ||
      (message.type === 'BRIDGE_STATUS' && message.service === 'GEMINI' && message.status === 'ERROR') ||
      message.type === 'GEMINI_RATE_LIMITED')
  ) {
    huellasGeminiTickTabs.delete(sender.tab.id);
  }
  // The order of this tab ended: show again the tab that was in view before it was brought to the front
  if (sender?.tab?.id) {
    const taskTypeStr = String(message.taskType || '');
    const orderEnded =
      (message.type === 'GEMINI_RESPONSE_READY' &&
        // A batch of a long Etapa 6 (50 clips each) is not the end of the order: going back after batch 1 left
        // Gemini hidden for the rest (Video 34, 182 clips, 12/10/2026). Only the last batch ends it.
        !message.isPartialContinuation &&
        (!/THUMBNAIL|IMAGE/i.test(taskTypeStr) || /REVIEW/i.test(taskTypeStr))) ||
      message.type === 'GEMINI_THUMBNAIL_CAPTURED' ||
      (message.type === 'SUNO_AUDIO_CAPTURED' && !message.fromPassiveScan && !message.moreVersionsComing) ||
      (message.type === 'BRIDGE_STATUS' && message.status === 'ERROR');
    if (orderEnded) {
      // The order no longer holds the front (before the return below, which shows the user's tab again)
      huellasFrontLockRelease(sender.tab.id, `order-ended:${message.type}`);
      huellasReturnToPreviousTab(sender.tab.id, message.type);
    } else if (
      message.type === 'BRIDGE_STATUS' &&
      message.service === 'SUNO' &&
      huellasFrontLock &&
      huellasFrontLock.tabId === sender.tab.id
    ) {
      // A Suno song still working keeps the front
      huellasFrontLock.at = Date.now();
    }
    // A Suno song ended (its audio, or an error): its tab is no longer kept drawn
    if (orderEnded && (message.type === 'SUNO_AUDIO_CAPTURED' || message.type === 'BRIDGE_STATUS') && huellasSunoDrawOrders.has(sender.tab.id)) {
      void huellasEndSunoTabDrawn(sender.tab.id, message.type);
    }
  }
  if (message.type === 'HUELLAS_DEBUG_LOG') {
    huellasDebugLog(message.event, { ...(message.data || {}), tabUrl: sender?.tab?.url || '' });
    return false;
  }

  const senderWindowId = sender?.tab?.windowId;

  if (
    message.action === 'SEND_PROMPT' ||
    message.type === 'SEND_PROMPT' ||
    message.action === 'EXECUTE_FLOW_PROMPT' ||
    message.type === 'EXECUTE_FLOW_PROMPT'
  ) {
    const tabId = message.payload?.tabId || message.tabId || sender?.tab?.id;
    const promptText =
      message.payload?.text ||
      message.payload?.prompt ||
      message.text ||
      message.prompt;

    if (!tabId || !promptText) {
      sendResponse({ success: false, error: 'Faltan parámetros tabId o promptText.' });
      return false;
    }

    executeFlowPromptHardware(tabId, promptText, message.payload || message)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => {
        console.error('[FlowAutomator] Error:', err);
        sendResponse({ success: false, ok: false, error: String(err?.message || err) });
      });

    return true;
  }

  if (!message.type) return false;

  // 1. Ping from Huellas Master
  if (message.type === 'HUELLAS_PING_V2' || message.type === 'HUELLAS_PING') {
    getConnectedAiTabsInWindow(senderWindowId).then(
      async ({ geminiTabs, flowTabs, sunoTabs }) => {
        for (const gt of geminiTabs) {
          if (gt.id) ensureScriptInjected(gt.id, 'gemini-content.js');
        }
        for (const ft of flowTabs) {
          if (ft.id) ensureScriptInjected(ft.id, 'flow-content.js');
        }
        for (const st of sunoTabs || []) {
          if (st.id) ensureScriptInjected(st.id, 'suno-content.js');
        }
        sendResponse({
          ok: true,
          version: '2.6.3',
          windowId: senderWindowId,
          geminiTabs,
          flowTabs,
          sunoTabs: sunoTabs || [],
        });
      }
    );
    return true;
  }

  // Proxy seguro app pública (github.io / onrender) -> servidor local (evita el bloqueo Local Network Access del navegador)
  if (message.type === 'HUELLAS_LOCAL_API') {
    const apiPath = String(message.path || '');
    const method = String(message.method || 'GET').toUpperCase();
    // master-recipe: the editor's recipe for the clean 9:16 master of Viral Clips (the Mac only takes it
    // straight from its own Chrome, never through the tunnel)
    const ALLOWED_LOCAL_API_PATHS = new Set(['/api/system/rename-doc-folder', '/api/viral-clips/master-recipe']);
    if (!ALLOWED_LOCAL_API_PATHS.has(apiPath) || (method !== 'GET' && method !== 'POST')) {
      sendResponse({ ok: false, status: 403, error: 'ruta local no permitida' });
      return false;
    }
    (async () => {
      let lastErr = '';
      for (const base of ['http://localhost:4200', 'http://127.0.0.1:4200']) {
        try {
          const res = await fetch(`${base}${apiPath}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: method === 'POST' ? JSON.stringify(message.body || {}) : undefined,
            cache: 'no-store',
          });
          const ct = res.headers.get('content-type') || '';
          const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
          sendResponse({ ok: res.ok, status: res.status, data });
          return;
        } catch (e) {
          lastErr = String(e?.message || e);
        }
      }
      sendResponse({ ok: false, status: 0, error: lastErr || 'servidor local http://localhost:4200 no disponible' });
    })();
    return true;
  }

  // 2. Command execution strictly within the SAME Chrome window
  if (message.type === 'HUELLAS_COMMAND') {
    const targetService =
      message.targetService === 'FLOW'
        ? 'FLOW'
        : message.targetService === 'SUNO'
        ? 'SUNO'
        : 'GEMINI';
    const payload = message.payload || {};
    const action = payload.action;
    huellasDebugLog('bg:command', { targetService, action, stage: payload.stageNumber, docId: payload.docId });

    (async () => {
      try {
      const { geminiTabs, flowTabs, sunoTabs } = await getConnectedAiTabsInWindow(senderWindowId);

      // "Recapturar de Gemini" (Etapa 3): the thumbnail lives in its own standalone chat, not in the documentary's
      // chat, so every open Gemini tab is asked (most recently used first) until one has the image.
      if (targetService === 'GEMINI' && action === 'SCAN_GEMINI_THUMBNAILS') {
        let scanTabs = [];
        try {
          scanTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        } catch {}
        scanTabs = await filterOutExternalAskTabs(scanTabs);
        scanTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        for (const t of scanTabs) {
          if (!t || !t.id) continue;
          try {
            await ensureScriptInjected(t.id, 'gemini-content.js');
            await sleep(100);
            // target: 'GEMINI' is required: the Gemini content script ignores any message without it
            const r = await chrome.tabs.sendMessage(t.id, { target: 'GEMINI', ...payload, quietIfNone: true });
            if (r && r.handled) {
              sendResponse({ ok: true, tabId: t.id });
              return;
            }
          } catch {}
        }
        broadcastToHuellasTabsInSameWindow(senderWindowId, {
          type: 'BRIDGE_STATUS',
          service: 'GEMINI',
          status: 'ERROR',
          message:
            scanTabs.length === 0
              ? '⚠️ No hay ninguna pestaña de Gemini abierta. Abre el chat donde se creó la miniatura y vuelve a pulsar «Recapturar de Gemini».'
              : '⚠️ Ninguna pestaña de Gemini abierta tiene una miniatura con esa forma. Abre el chat donde se creó y vuelve a pulsar «Recapturar de Gemini».',
        });
        sendResponse({ ok: false, noImage: true });
        return;
      }
      // Etapa 8: el motor de música decide la pestaña (Flow Music o Suno), nunca se mezclan
      const musicEngine = String(payload.engine || '').toUpperCase() === 'FLOWMUSIC' ? 'FLOWMUSIC' : 'SUNO';
      const isEngineTab = (t) => {
        const u = String((t && t.url) || '').toLowerCase();
        return musicEngine === 'SUNO'
          ? u.includes('suno.com')
          : u.includes('flowmusic.app') || u.includes('producer.ai');
      };
      let serviceTabs =
        targetService === 'FLOW'
          ? flowTabs
          : targetService === 'SUNO'
          ? (sunoTabs || []).filter(isEngineTab)
          : geminiTabs;
      // A song goes to a Suno tab outside the Huellas Master window (work-tabs.js, 12/17/2026)
      if (targetService === 'SUNO' && action === 'SEND_PROMPT') serviceTabs = await huellasTabsOutsideAppWindows(serviceTabs);
      const defaultUrl =
        targetService === 'FLOW'
          ? 'https://flow.google.com/'
          : targetService === 'SUNO'
          ? musicEngine === 'SUNO'
            ? 'https://suno.com/create'
            : 'https://www.flowmusic.app/session?side=1' // a new side chat; /session goes to the last song's chat
          : 'https://gemini.google.com/app';
      const contentScriptFile =
        targetService === 'FLOW'
          ? 'flow-content.js'
          : targetService === 'SUNO'
          ? 'suno-content.js'
          : 'gemini-content.js';

      if (action === 'FOCUS_TAB' || action === 'OPEN_DOCKED') {
        const existing =
          serviceTabs.find((t) => t.id === payload.tabId) || serviceTabs[0] || null;
        if (existing && existing.id) {
          await chrome.tabs.update(existing.id, { active: true });
          sendResponse({ ok: true, tabId: existing.id });
        } else {
          const created = await chrome.tabs.create({
            windowId: senderWindowId,
            url: defaultUrl,
            active: true,
          });
          sendResponse({ ok: true, tabId: created.id });
        }
        return;
      }

      let preferredServiceTab = null;
      let preResolvedGeminiDispatch = null;
      if (targetService === 'GEMINI' && action === 'SEND_PROMPT') {
        preResolvedGeminiDispatch = await acquireGeminiTargetTabWithWindowPolicy(
          payload,
          senderWindowId
        );
        huellasDebugLog('bg:acquired', { stage: payload.stageNumber, tabId: preResolvedGeminiDispatch?.targetTab?.id, tabUrl: preResolvedGeminiDispatch?.targetTab?.url, openedNewWindow: Boolean(preResolvedGeminiDispatch?.openedNewWindow) });
        if (preResolvedGeminiDispatch && preResolvedGeminiDispatch.targetTab) {
          preferredServiceTab = preResolvedGeminiDispatch.targetTab;
          if (preResolvedGeminiDispatch.openedNewWindow) {
            broadcastToHuellasTabsInSameWindow(senderWindowId, {
              type: 'BRIDGE_STATUS',
              service: 'GEMINI',
              status: 'WORKING',
              message: isStandaloneCreateImageOrder(payload)
                ? '🪟 Abriendo ventana nueva en un chat limpio (sin vinculación de Notebook) para crear la imagen...'
                : '🪟 Abriendo ventana nueva directamente en el chat del documental porque las pestañas abiertas están en uso o no había ninguna...',
            });
          }
        }
      } else if (targetService === 'GEMINI') {
        serviceTabs = await filterOutExternalAskTabs(serviceTabs);
        // Prefer the Gemini tab already on the target chatId or on the Notebook "Huellas de la Humanidad"
        let nbPath = '';
        try {
          const st = await chrome.storage.local.get('huellasNotebookPath');
          nbPath = (st && st.huellasNotebookPath) || '';
        } catch {}
        const { targetChatId } = await resolveDesiredGeminiChatTarget(payload);
        const pathOf = (u) => {
          try {
            return new URL(u).pathname.replace(/^\/u\/\d+(?=\/)/, '').replace(/\/$/, '');
          } catch {
            return '';
          }
        };
        preferredServiceTab =
          (targetChatId &&
            serviceTabs.find((t) => extractGeminiAppChatId(t.url || '') === targetChatId)) ||
          serviceTabs.find((t) => t.id === payload.tabId) ||
          (nbPath &&
            serviceTabs.find(
              (t) => pathOf(t.url || '') === nbPath.replace(/^\/u\/\d+(?=\/)/, '').replace(/\/$/, '')
            )) ||
          serviceTabs.find((t) => /^\/notebook\//.test(pathOf(t.url || ''))) ||
          serviceTabs.find((t) => /^\/app\//.test(pathOf(t.url || ''))) ||
          serviceTabs.find((t) => /^\/app\/?$/.test(pathOf(t.url || ''))) ||
          null;
      }
      let targetTab =
        preferredServiceTab || serviceTabs.find((t) => t.id === payload.tabId) || serviceTabs[0] || null;

      const shouldFocusTargetTab =
        action === 'SCAN_SUNO_TRACKS' || action === 'STOP_FLOW_WATCHER'
          ? false
          : targetService === 'GEMINI' || targetService === 'FLOW'
          ? false
          : payload.focusTab === true;

      if (!targetTab) {
        if (action === 'RENAME_GEMINI_CHAT' || action === 'SCAN_SUNO_TRACKS') {
          sendResponse({ ok: false, noTab: true });
          return;
        }
        broadcastToHuellasTabsInSameWindow(senderWindowId, {
          type: 'BRIDGE_STATUS',
          service: targetService,
          status: 'WORKING',
          message: `Abriendo pestaña de ${
            targetService === 'FLOW'
              ? 'Google Flow'
              : targetService === 'SUNO'
              ? musicEngine === 'SUNO'
                ? 'Suno (suno.com/create)'
                : 'Flow Music (flowmusic.app)'
              : 'Gemini Web'
          } en segundo plano...`,
        });
        // Gemini and Suno open in the work window, never in the Huellas Master one (work-tabs.js, 12/17/2026)
        const created =
          targetService === 'GEMINI' || targetService === 'SUNO'
            ? await huellasOpenWorkTab(defaultUrl)
            : await chrome.tabs.create({
                windowId: senderWindowId,
                url: defaultUrl,
                active: false,
              });
        await sleep(4500);
        targetTab = {
          id: created.id,
          windowId: created.windowId,
          title: created.title || targetService,
          url: created.url || defaultUrl,
        };
      }

      if (targetTab && targetTab.id) {
        if (shouldFocusTargetTab) {
          await huellasShowOrderTab(targetTab.id, { fromWindowId: senderWindowId, logEvent: 'bg:order-tab-front' });
        }
        await ensureScriptInjected(targetTab.id, contentScriptFile);
        await sleep(100);

        if (targetService === 'FLOW' && action === 'STOP_FLOW_WATCHER') {
          stopFlowAutoPilotRequested = true;
        }

        if (
          targetService === 'FLOW' &&
          (action === 'SEND_PROMPT' || action === 'LOAD_STORY_STUDIO_PROJECT')
        ) {
          stopFlowAutoPilotRequested = false;
          try {
            // 1. Modo Directo en la Página Principal de Google Flow (igual que Gemini y Flow Music):
            //    Cuando action === 'SEND_PROMPT', no interceptar con Story Studio ni flow-sdk;
            //    ir directamente al compositor de la página principal de Google Flow (executeFlowPromptHardware).
            let sdkStatus = { hasSdk: false, isStoryStudio: false };
            if (action === 'LOAD_STORY_STUDIO_PROJECT') {
              sdkStatus = await checkFlowSdkAvailableInTab(targetTab.id);
            }

            // 1A. Etapa 6 (Todas las @Referencias o 1 tarjeta individual de @Referencia) vía window.__HUELLAS_FLOW_SDK__
            if (
              sdkStatus.hasSdk &&
              (payload.mediaType === 'REFERENCES' ||
                (payload.mediaType === 'IMAGE' && payload.referenceId))
            ) {
              const itemsToRun =
                Array.isArray(payload.referenceItems) && payload.referenceItems.length > 0
                  ? payload.referenceItems
                  : [
                      {
                        id: payload.referenceId,
                        tag: payload.referenceTag || '@Referencia',
                        name: payload.referenceTag || 'Referencia',
                        prompt: payload.prompt || '',
                        formattedPrompt: payload.prompt || '',
                      },
                    ];

              sendResponse({
                ok: true,
                tabId: targetTab.id,
                tabTitle: targetTab.title,
                method: 'DIRECT_FLOW_SDK_QUEUE',
                total: itemsToRun.length,
              });

              runReferencesQueueViaDirectFlowSdk(
                targetTab.id,
                senderWindowId,
                payload.storyStudioProjectJson || '',
                itemsToRun
              ).catch((e) => console.warn('[Huellas Flow SDK Queue] Error:', e));
              return;
            }

            // 1B. Etapa 5 (Miniatura Oficial con Logo) vía window.__HUELLAS_FLOW_SDK__
            if (sdkStatus.hasSdk && payload.mediaType === 'THUMBNAILS') {
              sendResponse({
                ok: true,
                tabId: targetTab.id,
                tabTitle: targetTab.title,
                method: 'DIRECT_FLOW_SDK_THUMBNAIL',
              });

              (async () => {
                const ratio = /9:16|vertical/i.test(payload.prompt || '') ? '9:16' : '16:9';
                broadcastToHuellasTabsInSameWindow(senderWindowId, {
                  type: 'BRIDGE_STATUS',
                  service: 'FLOW',
                  status: 'GENERATING',
                  message: `🍌 Flow SDK: Subiendo Logo Oficial y generando Miniatura Opción ${
                    payload.optionLabel || 'A'
                  } (${ratio})...`,
                  mediaType: 'THUMBNAILS',
                });
                const thumbRes = await generateSingleImageViaFlowSdk(
                  targetTab.id,
                  payload.prompt || '',
                  ratio,
                  payload.logoDataUrl || ''
                );
                if (thumbRes && thumbRes.ok && thumbRes.imageDataUrl) {
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'FLOW_THUMBNAIL_CAPTURED',
                    optionLabel: payload.optionLabel || 'A',
                    imageUrl: thumbRes.imageDataUrl,
                    imageDataUrl: thumbRes.imageDataUrl,
                  });
                } else {
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'BRIDGE_STATUS',
                    service: 'FLOW',
                    status: 'ERROR',
                    message: `⚠️ Error generando Miniatura vía Flow SDK: ${
                      thumbRes?.error || 'Desconocido'
                    }`,
                  });
                }
              })();
              return;
            }

            // 1C. Etapa 8 (Imagen Inicial de un Clip individual "🚀 Flow Imagen") vía window.__HUELLAS_FLOW_SDK__
            if (sdkStatus.hasSdk && payload.mediaType === 'IMAGE' && !payload.referenceId) {
              const clipNum = Number(payload.clipNumber) || 1;
              const padded = String(clipNum).padStart(2, '0');
              const ratio = payload.aspectRatio === '9:16' ? '9:16' : '16:9';

              sendResponse({
                ok: true,
                tabId: targetTab.id,
                tabTitle: targetTab.title,
                method: 'DIRECT_FLOW_SDK_CLIP_IMAGE',
              });

              (async () => {
                broadcastToHuellasTabsInSameWindow(senderWindowId, {
                  type: 'BRIDGE_STATUS',
                  service: 'FLOW',
                  status: 'GENERATING',
                  message: `🍌 Flow SDK: Generando Imagen Inicial del Clip #${padded} (${ratio}) en Nano Banana 3...`,
                  clipNumber: clipNum,
                  clipId: payload.clipId,
                  mediaType: 'IMAGE',
                });

                const imgRes = await generateSingleImageViaFlowSdk(
                  targetTab.id,
                  payload.prompt || '',
                  ratio
                );

                if (imgRes && imgRes.ok && imgRes.imageDataUrl) {
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'FLOW_CLIP_IMAGE_CAPTURED',
                    clipNumber: clipNum,
                    clipId: payload.clipId,
                    mediaId: imgRes.mediaId,
                    imageUrl: imgRes.imageDataUrl,
                    imageDataUrl: imgRes.imageDataUrl,
                  });
                } else {
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'BRIDGE_STATUS',
                    service: 'FLOW',
                    status: 'ERROR',
                    message: `⚠️ Error generando Imagen Inicial del Clip #${padded}: ${
                      imgRes?.error || 'Desconocido'
                    }`,
                  });
                }
              })();
              return;
            }

            // 1D. Etapa 8 (Video de Clip individual / Lotes de 10):
            // Si el Tool propio "Huellas Master Bridge" dentro de Google Flow está abierto (`window.__HUELLAS_GENERATE_VIDEO__` o `Flow.generate.video`),
            // ejecutar primero vía SDK directo con 'Veo 3.1 - Lite [Lower Priority]' (x1, 0 créditos).
            // Si no devuelve MP4 nativo (o el Tool no está abierto), caer automáticamente a la barra inferior de Google Flow.
            if (payload.mediaType === 'VIDEO' && sdkStatus.hasSdk) {
              try {
                const ratio = payload.aspectRatio === '9:16' ? '9:16' : '16:9';
                const refAssets = Array.isArray(payload.referenceAssetsForClips)
                  ? payload.referenceAssetsForClips
                  : Array.isArray(payload.referenceItems)
                  ? payload.referenceItems
                  : [];

                if (Array.isArray(payload.batchClipsData) && payload.batchClipsData.length > 1) {
                  const bClips = payload.batchClipsData;
                  const firstClip = bClips[0];
                  const firstRes = await generateSingleClipViaFlowSdk(
                    targetTab.id,
                    firstClip,
                    ratio,
                    refAssets
                  );
                  if (firstRes && firstRes.isNativeVideo && firstRes.videoDataUrl) {
                    sendResponse({
                      ok: true,
                      tabId: targetTab.id,
                      tabTitle: targetTab.title,
                      method: 'FLOW_SDK_NATIVE_VIDEO_BATCH',
                      total: bClips.length,
                    });
                    broadcastToHuellasTabsInSameWindow(senderWindowId, {
                      type: 'FLOW_VIDEO_CAPTURED',
                      videoUrl: firstRes.videoDataUrl,
                      videoDataUrl: firstRes.videoDataUrl,
                      frames: Array.isArray(firstRes.frames) ? firstRes.frames : [],
                      clipNumber: Number(firstClip.clipNumber) || 1,
                      clipId: firstClip.id,
                      aspectRatio: ratio,
                      timestamp: Date.now(),
                    });
                    (async () => {
                      for (let i = 1; i < bClips.length; i++) {
                        if (stopFlowAutoPilotRequested) break;
                        const cItem = bClips[i];
                        const cNum = Number(cItem.clipNumber) || i + 1;
                        broadcastToHuellasTabsInSameWindow(senderWindowId, {
                          type: 'BRIDGE_STATUS',
                          service: 'FLOW',
                          status: 'GENERATING',
                          message: `🎬 Tool Huellas Flow (${i + 1}/${bClips.length}): Generando Clip #${cNum} con Veo 3.1 - Lite [Lower Priority] (0 créditos)...`,
                          mediaType: 'VIDEO',
                          clipNumber: cNum,
                          clipId: cItem.id,
                        });
                        const cRes = await generateSingleClipViaFlowSdk(
                          targetTab.id,
                          cItem,
                          ratio,
                          refAssets
                        );
                        if (cRes && cRes.isNativeVideo && cRes.videoDataUrl) {
                          broadcastToHuellasTabsInSameWindow(senderWindowId, {
                            type: 'FLOW_VIDEO_CAPTURED',
                            videoUrl: cRes.videoDataUrl,
                            videoDataUrl: cRes.videoDataUrl,
                            frames: Array.isArray(cRes.frames) ? cRes.frames : [],
                            clipNumber: cNum,
                            clipId: cItem.id,
                            aspectRatio: ratio,
                            timestamp: Date.now(),
                          });
                        }
                      }
                    })();
                    return;
                  }
                } else {
                  const clipNum = Number(payload.clipNumber) || 1;
                  const clipPromptText = String(
                    payload.prompt || payload.videoPrompt || payload.imagePrompt || ''
                  ).slice(0, 3950);
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'BRIDGE_STATUS',
                    service: 'FLOW',
                    status: 'GENERATING',
                    message: `🎬 Generando Video Clip #${clipNum} en el Tool Huellas Flow (Veo 3.1 - Lite [Lower Priority] • x1 • 0 créditos)...`,
                    mediaType: 'VIDEO',
                    clipNumber: clipNum,
                    clipId: payload.clipId,
                  });
                  const clipRes = await generateSingleClipViaFlowSdk(
                    targetTab.id,
                    {
                      id: payload.clipId,
                      clipNumber: clipNum,
                      prompt: clipPromptText,
                      videoPrompt: clipPromptText,
                      imagePrompt: payload.imagePrompt || clipPromptText,
                      title: `Clip #${clipNum}`,
                    },
                    ratio,
                    refAssets
                  );
                  if (clipRes && clipRes.isNativeVideo && clipRes.videoDataUrl) {
                    broadcastToHuellasTabsInSameWindow(senderWindowId, {
                      type: 'FLOW_VIDEO_CAPTURED',
                      videoUrl: clipRes.videoDataUrl,
                      videoDataUrl: clipRes.videoDataUrl,
                      frames: Array.isArray(clipRes.frames) ? clipRes.frames : [],
                      clipNumber: clipNum,
                      clipId: payload.clipId,
                      aspectRatio: ratio,
                      timestamp: Date.now(),
                    });
                    broadcastToHuellasTabsInSameWindow(senderWindowId, {
                      type: 'BRIDGE_STATUS',
                      service: 'FLOW',
                      status: 'READY',
                      message: `✅ Video Clip #${clipNum} generado con Veo 3.1 - Lite [Lower Priority] (0 créditos) y enviado a Huellas Master.`,
                      mediaType: 'VIDEO',
                      clipNumber: clipNum,
                      clipId: payload.clipId,
                    });
                    sendResponse({
                      ok: true,
                      tabId: targetTab.id,
                      tabTitle: targetTab.title,
                      method: 'FLOW_SDK_NATIVE_VIDEO',
                      clipNumber: clipNum,
                    });
                    return;
                  }
                }
              } catch (sdkVidErr) {
                console.warn('[Huellas Flow SDK Video] Fallback to bottom bar:', sdkVidErr);
              }
            }

            // 1E. Si Story Studio está abierto (sólo para proyectos de imágenes / referencias, NUNCA para VIDEO), inyectar JSON y pulsar Autocreate images
            if (
              sdkStatus.isStoryStudio &&
              payload.storyStudioProjectJson &&
              payload.mediaType !== 'VIDEO'
            ) {
              const targetSection =
                payload.mediaType === 'IMAGE' && !payload.referenceId ? 'STORYBOARD' : 'ASSETS';
              const ssRes = await syncProjectJsonIntoStoryStudioUI(
                targetTab.id,
                payload.storyStudioProjectJson,
                true,
                targetSection
              );
              if (ssRes && ssRes.synced) {
                broadcastToHuellasTabsInSameWindow(senderWindowId, {
                  type: 'BRIDGE_STATUS',
                  service: 'FLOW',
                  status: 'GENERATING',
                  message: `🎬 Proyecto cargado en Story Studio (Google Flow • ${targetSection}) y ejecutando Autocreate images...`,
                  mediaType: payload.mediaType,
                });
                sendResponse({
                  ok: true,
                  tabId: targetTab.id,
                  tabTitle: targetTab.title,
                  ...ssRes,
                });
                return;
              }
            }

            // 2. Si Story Studio no está abierto y estamos en la Etapa 6 (múltiples @Referencias), enviarlas en COLA SECUENCIAL 1 por 1 (< 3,950 chars cada una)
            if (
              payload.mediaType === 'REFERENCES' &&
              Array.isArray(payload.referenceItems) &&
              payload.referenceItems.length > 1
            ) {
              const items = payload.referenceItems;
              sendResponse({
                ok: true,
                tabId: targetTab.id,
                tabTitle: targetTab.title,
                method: 'SEQUENTIAL_REFERENCE_QUEUE',
                total: items.length,
              });

              (async () => {
                for (let i = 0; i < items.length; i++) {
                  if (stopFlowAutoPilotRequested) break;
                  const item = items[i];
                  const singlePrompt = String(item.formattedPrompt || item.prompt || '').slice(
                    0,
                    3950
                  );
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'BRIDGE_STATUS',
                    service: 'FLOW',
                    status: 'GENERATING',
                    message: `🎬 Cola Flow (${i + 1}/${items.length}): Enviando y sometiendo ${item.tag} (< 3,950 chars)...`,
                    mediaType: 'REFERENCES',
                  });
                  try {
                    await executeFlowPromptHardware(targetTab.id, singlePrompt, {
                      ...payload,
                      mediaType: 'IMAGE',
                    });
                  } catch (qErr) {
                    console.warn('[Huellas Queue] Error en item:', item.tag, qErr);
                  }
                  if (i < items.length - 1) {
                    await sleep(6500);
                  }
                }
                broadcastToHuellasTabsInSameWindow(senderWindowId, {
                  type: 'BRIDGE_STATUS',
                  service: 'FLOW',
                  status: 'SUCCESS',
                  message: `✅ Cola de ${items.length} @Referencias enviada una por una a Google Flow. Usa "📥 Importar de Flow" cuando terminen de renderizar.`,
                  mediaType: 'REFERENCES',
                });
              })();
              return;
            }

            // 2B. Si Story Studio no está abierto y se envió un Lote de 10 (batchClipsData) en la barra inferior de Google Flow, enviarlos 1 por 1 (< 3,950 chars cada uno)
            if (
              payload.mediaType === 'VIDEO' &&
              Array.isArray(payload.batchClipsData) &&
              payload.batchClipsData.length > 1
            ) {
              const bClips = payload.batchClipsData;
              sendResponse({
                ok: true,
                tabId: targetTab.id,
                tabTitle: targetTab.title,
                method: 'SEQUENTIAL_BATCH_CLIPS_QUEUE',
                total: bClips.length,
              });

              (async () => {
                for (let i = 0; i < bClips.length; i++) {
                  if (stopFlowAutoPilotRequested) break;
                  const cItem = bClips[i];
                  const singleClipPrompt = String(cItem.videoPrompt || cItem.imagePrompt || '').slice(
                    0,
                    3950
                  );
                  const padded = String(cItem.clipNumber || i + 1).padStart(2, '0');
                  broadcastToHuellasTabsInSameWindow(senderWindowId, {
                    type: 'BRIDGE_STATUS',
                    service: 'FLOW',
                    status: 'GENERATING',
                    message: `🎬 Cola Lote Flow (${i + 1}/${bClips.length}): Enviando y sometiendo Clip #${padded} (< 3,950 chars)...`,
                    clipNumber: cItem.clipNumber,
                    clipId: cItem.id,
                    mediaType: 'VIDEO',
                  });
                  try {
                    await executeFlowPromptHardware(targetTab.id, singleClipPrompt, {
                      ...payload,
                      clipNumber: cItem.clipNumber,
                      clipId: cItem.id,
                      mediaType: 'VIDEO',
                    });
                    chrome.tabs
                      .sendMessage(targetTab.id, {
                        target: 'FLOW',
                        ...payload,
                        clipNumber: cItem.clipNumber,
                        clipId: cItem.id,
                        action: 'START_FLOW_WATCHER_AFTER_SUBMIT',
                      })
                      .catch(() => {});
                  } catch (bErr) {
                    console.warn('[Huellas Batch Queue] Error en Clip:', cItem.clipNumber, bErr);
                  }
                  if (i < bClips.length - 1) {
                    await sleep(9000);
                  }
                }
              })();
              return;
            }

            // 3. Envío individual normal (< 3,950 chars) en la barra inferior de Google Flow
            const safeSinglePrompt = String(payload.prompt || '').slice(0, 3950);
            const autoRes = await executeFlowPromptHardware(
              targetTab.id,
              safeSinglePrompt,
              payload
            );

            // Solo iniciar el Watcher automático para VIDEO (en Referencias/Imágenes no se autodescargan imágenes en segundo plano para evitar bajar imágenes antiguas)
            if (payload.mediaType === 'VIDEO' && payload.watchForVideo !== false) {
              chrome.tabs
                .sendMessage(targetTab.id, {
                  target: 'FLOW',
                  ...payload,
                  action: 'START_FLOW_WATCHER_AFTER_SUBMIT',
                })
                .catch(() => {});
            }

            broadcastToHuellasTabsInSameWindow(senderWindowId, {
              type: 'BRIDGE_STATUS',
              service: 'FLOW',
              status: 'GENERATING',
              message: `🎬 Prompt enviado y sometido en Google Flow (${autoRes.method}).`,
              clipNumber: payload.clipNumber,
              clipId: payload.clipId,
              mediaType: payload.mediaType,
            });
            sendResponse({
              ok: true,
              tabId: targetTab.id,
              tabTitle: targetTab.title,
              ...autoRes,
            });
          } catch (err) {
            broadcastToHuellasTabsInSameWindow(senderWindowId, {
              type: 'BRIDGE_STATUS',
              service: 'FLOW',
              status: 'ERROR',
              message: `⚠️ Error sometiendo prompt en Google Flow: ${String(err?.message || err)}`,
            });
            sendResponse({
              ok: false,
              error: String(err?.message || err),
            });
          }
          return;
        }

        let finalDispatchPayload =
          preResolvedGeminiDispatch && preResolvedGeminiDispatch.finalPayload
            ? preResolvedGeminiDispatch.finalPayload
            : payload;
        if (targetService === 'GEMINI') {
          // A hidden Gemini tab does not draw the page it is sent to: keep it awake from here until the
          // order has been sent (the content script ends the hold), so the user's own tab stays in front.
          if (action === 'SEND_PROMPT') {
            await huellasShowGeminiOrderTab(targetTab.id, finalDispatchPayload?.stageNumber, { fromWindowId: senderWindowId });
            await huellasEnsureGeminiTabAwake(targetTab.id, {
              stage: finalDispatchPayload?.stageNumber,
              reason: 'order-arrived',
              waitReady: false,
            });
          }
          if (action === 'SEND_PROMPT' && !preResolvedGeminiDispatch?.skipPrePosition) {
            finalDispatchPayload = await prePositionGeminiTabForOrder(targetTab, finalDispatchPayload);
          }
          huellasDebugLog('bg:prepositioned', { stage: finalDispatchPayload?.stageNumber, tabId: targetTab.id });
          if (action === 'SEND_PROMPT' && huellasAwakeHolds.has(targetTab.id)) {
            await huellasEnsureGeminiTabAwake(targetTab.id, {
              stage: finalDispatchPayload?.stageNumber,
              reason: 'before-delivery',
              allowFront: false,
              maxWaitMs: 12000,
            });
          }
          await ensureScriptInjected(targetTab.id, 'gemini-content.js');
        }

        if (targetService === 'SUNO') {
          // The song holds the front from now on, unless Gemini or Vids already hold it (then Suno waits for it)
          if (action === 'SEND_PROMPT') {
            const heldBy = await huellasFrontLockLive();
            if (!heldBy || heldBy.tabId === targetTab.id) {
              const st = await chrome.tabs.get(targetTab.id).catch(() => null);
              if (st) huellasFrontLockSet('suno', st, 'song-order');
            }
          }
          if (musicEngine === 'SUNO') await ensureSunoDownloadInterceptorInMainWorld(targetTab.id);
          // Drawn while it makes the song, also with the Mac's screen locked
          if (action === 'SEND_PROMPT') await huellasKeepSunoTabDrawn(targetTab.id);
        }
        // A work tab given an order is not closed until that order ends (work-tabs.js)
        if (action === 'SEND_PROMPT') huellasWorkTabUsed(targetTab.id);

        let deliveredToTab = false;
        for (let sendTry = 0; sendTry < 4 && !deliveredToTab; sendTry++) {
          if (sendTry > 0) {
            await sleep(300);
            await ensureScriptInjected(targetTab.id, contentScriptFile);
            await sleep(120);
          }
          try {
            await chrome.tabs.sendMessage(targetTab.id, {
              target: targetService,
              ...finalDispatchPayload,
            });
            deliveredToTab = true;
          } catch {}
        }
        if (targetService === 'GEMINI' && action === 'SEND_PROMPT' && deliveredToTab) {
          huellasStartGeminiTicks(targetTab.id);
          if (sender?.tab?.id && isHuellasUrl(sender.tab.url, sender.tab.title)) {
            await huellasRememberGeminiOrderOrigin(targetTab.id, sender.tab);
          } else {
            await huellasForgetGeminiOrderOrigin(targetTab.id);
          }
        }
        // Suno songs too: the queue's page may live in another window than the Suno tab
        if (targetService === 'SUNO' && action === 'SEND_PROMPT' && deliveredToTab && sender?.tab?.id && isHuellasUrl(sender.tab.url, sender.tab.title)) {
          await huellasRememberGeminiOrderOrigin(targetTab.id, sender.tab);
        }
        huellasDebugLog('bg:delivered', { targetService, action, stage: finalDispatchPayload?.stageNumber, deliveredToTab, tabId: targetTab.id, tabUrl: targetTab.url });
        if (!deliveredToTab && action === 'SEND_PROMPT' && (targetService === 'GEMINI' || targetService === 'SUNO')) {
          // Video 35 (12/15/2026): the Deep Research order went to a tab that had just been closed; the page got
          // "ok" and waited forever. Tell the page that sent it, so it shows the error and the order can be repeated.
          const tabStillThere = await chrome.tabs.get(targetTab.id).catch(() => null);
          const lostName = targetService !== 'SUNO' ? 'Gemini' : musicEngine === 'SUNO' ? 'Suno' : 'Flow Music';
          const lostMsg = {
            type: 'BRIDGE_STATUS',
            service: targetService,
            status: 'ERROR',
            stageNumber: Number(finalDispatchPayload?.stageNumber) || 0,
            docId: String(finalDispatchPayload?.docId || ''),
            message: tabStillThere
              ? `⚠️ La orden no llegó a la pestaña de ${lostName} (no respondió). Vuelve a pulsar el botón.`
              : `⚠️ La pestaña de ${lostName} se cerró antes de recibir la orden. Vuelve a pulsar el botón.`,
          };
          if (sender?.tab?.id && isHuellasUrl(sender.tab.url, sender.tab.title)) {
            await chrome.tabs.sendMessage(sender.tab.id, lostMsg).catch(() => {});
          }
          huellasDebugLog('bg:order-not-delivered', { targetService, stage: lostMsg.stageNumber, tabId: targetTab.id, tabGone: !tabStillThere, toSender: Boolean(sender?.tab?.id) });
          sendResponse({ ok: false, error: lostMsg.message });
          return;
        }

        // MAIN-world hooks already installed via ensureFlowMusicAntiAutoplayInMainWorld (no duplicate prompt injector/submitter here)
        if (targetService === 'SUNO') {
          await ensureFlowMusicAntiAutoplayInMainWorld(targetTab.id);
        }

        sendResponse({ ok: true, tabId: targetTab.id, tabTitle: targetTab.title });
      } else {
        huellasDebugLog('bg:no-tab', { targetService, action, stage: payload.stageNumber });
        sendResponse({
          ok: false,
          error: 'No se encontró la pestaña en esta ventana.',
        });
      }
      } catch (cmdErr) {
        console.error('[Huellas HUELLAS_COMMAND] Error:', cmdErr);
        huellasDebugLog('bg:error', { targetService, action, error: String(cmdErr?.message || cmdErr) });
        broadcastToHuellasTabsInSameWindow(senderWindowId, {
          type: 'BRIDGE_STATUS',
          service: targetService,
          status: 'ERROR',
          message: `⚠️ Error en puente de extensión (${targetService}): ${String(
            cmdErr?.message || cmdErr
          )}`,
        });
        sendResponse({ ok: false, error: String(cmdErr?.message || cmdErr) });
      }
    })();

    return true;
  }

  if (message.type === 'GEMINI_MAIN_WORLD_INJECT_AND_SUBMIT' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    const geminiPromptArg = String(message.prompt || '');
    const shouldAutoSubmit = message.autoSubmit !== false;
    const stageNumForInject = Number(message.stageNumber) || 0;
    const preserveNewlinesForStage =
      stageNumForInject === 4 ||
      stageNumForInject === 5 ||
      stageNumForInject === 6 ||
      stageNumForInject === 8 ||
      stageNumForInject === 80 ||
      stageNumForInject === 101 ||
      stageNumForInject === 505;
    chrome.scripting
      .executeScript({
        target: { tabId: geminiTabId },
        world: 'MAIN',
        args: [geminiPromptArg, shouldAutoSubmit, preserveNewlinesForStage],
        func: (expectedPrompt, autoSubmit, keepNewlines) => {
          try {
            const cleanExpected = keepNewlines
              ? (expectedPrompt || '')
                  .replace(/\r\n/g, '\n')
                  .split('\n')
                  .map((l) => l.trimEnd())
                  .join('\n')
                  .trim()
              : (expectedPrompt || '')
                  .replace(/\r\n/g, '\n')
                  .split('\n')
                  .map((l) => l.trim())
                  .filter(Boolean)
                  .join('   |   ')
                  .trim();
            if (!cleanExpected) return;

            // While Gemini answers, the Send button IS the Stop button (same element): clicking it cancels
            // the answer ("You stopped this response"). This script may arrive after the prompt was already
            // sent by the content script, so it must never re-type the prompt or click once Gemini is answering.
            const isStopLike = (btn) => {
              if (!btn) return false;
              try {
                const container = btn.closest('.send-button-container');
                const label = [
                  btn.getAttribute('aria-label'),
                  btn.getAttribute('mattooltip'),
                  btn.getAttribute('title'),
                  btn.getAttribute('data-test-id'),
                  typeof btn.className === 'string' ? btn.className : '',
                  container && typeof container.className === 'string' ? container.className : '',
                ]
                  .map((v) => String(v || ''))
                  .join(' ')
                  .toLowerCase();
                if (/\bstop\b|detener|interrumpir|\bcancel/.test(label)) return true;
                return Boolean(
                  btn.querySelector('.stop-icon, mat-icon[data-mat-icon-name*="stop" i], mat-icon[fonticon*="stop" i]')
                );
              } catch {
                return false;
              }
            };
            const isAnswering = () => {
              try {
                const stopSel =
                  'button[aria-label*="Stop" i], button[aria-label*="Detener" i], button[aria-label*="Interrumpir" i], button[mattooltip*="Stop" i], button[mattooltip*="Detener" i], button.stop-button, button.send-button.stop, .send-button-container.stop button';
                for (const el of document.querySelectorAll(stopSel)) {
                  if (el && el.offsetParent !== null && !el.disabled) return true;
                }
                return (
                  document.querySelectorAll(
                    'model-response[is-streaming="true"], message-content[is-streaming="true"], .markdown.streaming'
                  ).length > 0
                );
              } catch {
                return false;
              }
            };
            const sentRecently = () => {
              const at = Number(document.documentElement.getAttribute('data-huellas-sent-at') || 0);
              return at > 0 && Date.now() - at < 15000;
            };
            if (isAnswering()) return;

            const findSendBtn = () => {
              if (isAnswering()) return null;
              const sendSelectors = [
                'button.send-button:not([disabled]):not([aria-disabled="true"])',
                '.send-button-container button:not([disabled]):not([aria-disabled="true"])',
                'button[data-test-id*="send" i]:not([disabled]):not([aria-disabled="true"])',
                'button[aria-label*="Send message" i]:not([disabled]):not([aria-disabled="true"])',
                'button[aria-label*="Enviar mensaje" i]:not([disabled]):not([aria-disabled="true"])',
                'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
                'button[aria-label*="Enviar" i]:not([disabled]):not([aria-disabled="true"])',
              ];
              for (const sel of sendSelectors) {
                const btn = document.querySelector(sel);
                if (btn && btn.offsetParent !== null && !isStopLike(btn)) return btn;
              }
              return null;
            };

            const inputEl = document.querySelector(
              'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea'
            );
            if (!inputEl) return;

            const minExpectedLen = Math.max(10, Math.floor(cleanExpected.length * 0.8));
            const currentText = (
              inputEl.value ??
              inputEl.innerText ??
              inputEl.textContent ??
              ''
            ).trim();
            const existingSendBtn = findSendBtn();
            // Empty box right after the content script pressed Send = the prompt is already on its way.
            if (!currentText && sentRecently()) return;

            // Even if text is visually present, if the Send button is STILL disabled, re-inject via MAIN-world Quill/Clipboard/execCommand to wake Angular FormControl!
            if (!currentText || currentText.length < minExpectedLen || !existingSendBtn) {
              inputEl.focus();

              // 1. If Quill instance is attached on element or rich-textarea, update via Quill API
              const richHost = inputEl.closest('rich-textarea');
              const quillInst = inputEl.__quill || (richHost && richHost.__quill);
              if (quillInst && typeof quillInst.setText === 'function') {
                try {
                  quillInst.setText(cleanExpected, 'user');
                } catch {}
              }

              // 2. Dispatch MAIN-world ClipboardEvent('paste')
              try {
                const selection = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                selection.removeAllRanges();
                selection.addRange(range);

                const dt = new DataTransfer();
                dt.setData('text/plain', cleanExpected);
                inputEl.dispatchEvent(
                  new ClipboardEvent('paste', {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    clipboardData: dt,
                  })
                );
              } catch {}

              // 3. If still not enabled, try execCommand('insertText') in MAIN world
              if (!findSendBtn()) {
                try {
                  const selection = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(inputEl);
                  selection.removeAllRanges();
                  selection.addRange(range);
                  document.execCommand('insertText', false, cleanExpected);
                } catch {}
              }

              // 4. Ensure text is in existing <p> (never innerHTML = '') and fire InputEvent in MAIN world
              const afterInsert = (
                inputEl.value ??
                inputEl.innerText ??
                inputEl.textContent ??
                ''
              ).trim();
              if (!afterInsert || afterInsert.length < minExpectedLen) {
                let p = inputEl.querySelector('p');
                if (!p) {
                  p = document.createElement('p');
                  inputEl.appendChild(p);
                }
                p.textContent = cleanExpected;
              }
              inputEl.classList.remove('ql-blank');
              for (const t of [inputEl, richHost].filter(Boolean)) {
                t.dispatchEvent(
                  new InputEvent('beforeinput', {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    inputType: 'insertText',
                    data: cleanExpected,
                  })
                );
                t.dispatchEvent(
                  new InputEvent('input', {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    inputType: 'insertText',
                    data: cleanExpected,
                  })
                );
                t.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }

            if (autoSubmit) {
              let attemptsLeft = 12;
              const tryClickSend = () => {
                const remaining = (
                  inputEl?.value ??
                  inputEl?.innerText ??
                  inputEl?.textContent ??
                  ''
                ).trim();
                if (!remaining || remaining.length < 3) return;
                if (isAnswering()) return;
                // One Send per order: the content script (or an earlier run of this one) already pressed it.
                // In a hidden tab Gemini is slow to show that, and a second press went out as a second order.
                if (sentRecently()) return;
                // Never send the prompt written twice (Gemini answers a doubled long prompt with a blank
                // response): put it back once through Quill and try again on the next tick.
                try {
                  if (cleanExpected.length >= 200 && remaining.length > cleanExpected.length * 1.5) {
                    const squash = (s) => String(s || '').replace(/\s+/g, ' ');
                    const probe = squash(cleanExpected.slice(0, 60));
                    if (squash(remaining).split(probe).length - 1 >= 2) {
                      const host = inputEl.closest('rich-textarea');
                      const q = inputEl.__quill || (host && host.__quill);
                      if (q && typeof q.setText === 'function' && attemptsLeft > 1) {
                        q.setText(cleanExpected, 'user');
                        attemptsLeft -= 1;
                        setTimeout(tryClickSend, 250);
                        return;
                      }
                    }
                  }
                } catch {}
                const btn = findSendBtn();
                if (btn) {
                  try {
                    document.documentElement.setAttribute('data-huellas-sent-at', String(Date.now()));
                  } catch {}
                  btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                  btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                  btn.click();
                  return;
                }
                attemptsLeft -= 1;
                if (attemptsLeft > 0) {
                  setTimeout(tryClickSend, 220);
                } else {
                  inputEl.focus();
                  inputEl.dispatchEvent(
                    new KeyboardEvent('keydown', {
                      key: 'Enter',
                      code: 'Enter',
                      keyCode: 13,
                      which: 13,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                }
              };
              setTimeout(tryClickSend, 180);
            }
          } catch {}
        },
      })
      .then(async () => {
        if (!shouldAutoSubmit || stageNumForInject === 505) return;
        await sleep(900);
        const snapCheck = await inspectGeminiTabLatestResponse(geminiTabId);
        if (
          snapCheck &&
          snapCheck.userQueries === 0 &&
          snapCheck.count === 0 &&
          !snapCheck.generating
        ) {
          await forceSubmitPromptInGeminiTab(geminiTabId, geminiPromptArg);
        }
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === 'GEMINI_MAIN_WORLD_COMPLETE_RENAME' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    const newTitleArg = String(message.newTitle || '').trim();
    chrome.scripting
      .executeScript({
        target: { tabId: geminiTabId },
        world: 'MAIN',
        args: [newTitleArg],
        func: (targetNewTitle) => {
          try {
            if (!targetNewTitle) return;
            const activeEl = document.activeElement;
            const isActiveRenameField =
              activeEl &&
              (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
              !activeEl.closest('rich-textarea');

            const candidates = Array.from(
              document.querySelectorAll(
                'input[data-test-id="rename-input"], .mat-mdc-dialog-container input, mat-dialog-container input, [role="dialog"] input, .conversation-items-container input, bard-sidenav input, .conversation-title-container input, input[aria-label*="name" i], input[aria-label*="nombre" i], input[aria-label*="title" i], input[aria-label*="título" i], input[type="text"]:not([readonly])'
              )
            ).filter((el) => el && el.offsetParent !== null && !el.closest('rich-textarea'));

            const renameInput = isActiveRenameField ? activeEl : candidates[0];
            if (!renameInput) return;

            renameInput.focus();
            if (typeof renameInput.select === 'function') {
              try {
                renameInput.select();
              } catch {}
            }
            try {
              document.execCommand('selectAll', false);
              document.execCommand('insertText', false, targetNewTitle);
            } catch {}

            const currentVal = (renameInput.value || '').trim();
            if (currentVal !== targetNewTitle) {
              const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                'value'
              )?.set;
              if (nativeSetter) {
                nativeSetter.call(renameInput, targetNewTitle);
              } else {
                renameInput.value = targetNewTitle;
              }
            }

            renameInput.dispatchEvent(
              new InputEvent('beforeinput', {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: 'insertText',
                data: targetNewTitle,
              })
            );
            renameInput.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: 'insertText',
                data: targetNewTitle,
              })
            );
            renameInput.dispatchEvent(new Event('change', { bubbles: true }));
            renameInput.dispatchEvent(
              new KeyboardEvent('keyup', {
                key: targetNewTitle.slice(-1) || 'a',
                bubbles: true,
              })
            );

            setTimeout(() => {
              try {
                const dialogBtns = Array.from(
                  document.querySelectorAll(
                    'button[data-test-id="confirm-button"], button[data-test-id="save-button"], .mat-mdc-dialog-actions button, mat-dialog-actions button, .mat-mdc-dialog-container button, mat-dialog-container button, [role="dialog"] button'
                  )
                ).filter((b) => b && b.offsetParent !== null);

                const confirmBtn =
                  dialogBtns.find((b) => {
                    const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
                    const testId = (b.getAttribute('data-test-id') || '').toLowerCase();
                    if (/cancel|cancelar|close|cerrar/i.test(txt)) return false;
                    return (
                      testId.includes('confirm') ||
                      testId.includes('save') ||
                      /\b(rename|cambiar|renombrar|guardar|save|aceptar|ok|confirm)\b/i.test(txt)
                    );
                  }) ||
                  dialogBtns.find((b) => {
                    const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
                    return txt && !/cancel|cancelar|close|cerrar/i.test(txt);
                  });

                if (confirmBtn) {
                  confirmBtn.disabled = false;
                  confirmBtn.removeAttribute('disabled');
                  confirmBtn.setAttribute('aria-disabled', 'false');
                  confirmBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                  confirmBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                  confirmBtn.click();
                } else {
                  renameInput.dispatchEvent(
                    new KeyboardEvent('keydown', {
                      key: 'Enter',
                      code: 'Enter',
                      keyCode: 13,
                      which: 13,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  renameInput.dispatchEvent(
                    new KeyboardEvent('keyup', {
                      key: 'Enter',
                      code: 'Enter',
                      keyCode: 13,
                      which: 13,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  renameInput.blur();
                }
              } catch {}
            }, 220);
          } catch {}
        },
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  // ==========================================================================
  // GEMINI HARDWARE + MAIN-WORLD ANGULAR (__ngContext__ / NgZone) AUTOMATION
  // (Técnica combinada: ABA Matrix NgZone/__ngContext__ + CDP Input.dispatchMouseEvent)
  // ==========================================================================
  if (message.type === 'GEMINI_HARDWARE_OPEN_NOTEBOOK_NEW_CHAT' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    const notebookNameArg = String(message.notebookName || 'Huellas de la Humanidad').trim();
    (async () => {
      const target = { tabId: geminiTabId };
      let debuggerAttached = false; // not needed: clicks happen once inside the page (no CDP infobar)
      try {
        // Step 1: Ensure sidebar is open and locate the Notebook/Gem "Huellas de la Humanidad" in MAIN world
        const runNotebookStep = async (phase) => {
          const res = await chrome.scripting
            .executeScript({
              target: { tabId: geminiTabId },
              world: 'MAIN',
              args: [notebookNameArg, phase],
              func: (nbName, stepPhase) => {
                const norm = (s) =>
                  String(s || '')
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, ' ')
                    .trim();

                const findNgZone = () => {
                  const els = document.querySelectorAll('*');
                  for (let i = 0; i < Math.min(els.length, 600); i++) {
                    const c = els[i].__ngContext__;
                    if (!c) continue;
                    const arr = Array.isArray(c) ? c : [c];
                    for (const v of arr) {
                      if (v && v._zone && typeof v._zone.run === 'function') return v._zone;
                      if (v && v.ngZone && typeof v.ngZone.run === 'function') return v.ngZone;
                    }
                  }
                  return null;
                };

                const triggerInZone = (el) => {
                  if (!el) return null;
                  const zone = findNgZone();
                  const r = el.getBoundingClientRect();
                  const cx = Math.round(r.left + r.width / 2);
                  const cy = Math.round(r.top + r.height / 2);
                  const fire = () => {
                    try {
                      el.click();
                    } catch {}
                  };
                  if (zone) zone.run(fire);
                  else fire();
                  return { x: cx, y: cy, text: (el.innerText || el.textContent || '').trim() };
                };

                // Record base Gem/Notebook URL if currently inside /gem/<gemId>
                const gemUrlMatch = window.location.href.match(
                  /^(https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/gem\/[a-zA-Z0-9_-]+)/i
                );
                if (gemUrlMatch && gemUrlMatch[1]) {
                  try {
                    localStorage.setItem('huellas_gemini_notebook_url', gemUrlMatch[1]);
                  } catch {}
                }

                // Also scan any <a href*="/gem/"> matching "Huellas de la Humanidad"
                const allLinks = Array.from(document.querySelectorAll('a[href*="/gem/"]'));
                for (const a of allLinks) {
                  const t = norm(a.innerText || a.textContent || a.getAttribute('aria-label') || '');
                  if (t.includes('huellas de la humanidad')) {
                    const href = a.href || a.getAttribute('href') || '';
                    const m = href.match(/^(?:https:\/\/gemini\.google\.com)?((?:\/u\/\d+)?\/gem\/[a-zA-Z0-9_-]+)$/i);
                    if (m) {
                      try {
                        localStorage.setItem(
                          'huellas_gemini_notebook_url',
                          `https://gemini.google.com${m[1]}`
                        );
                      } catch {}
                    }
                  }
                }

                if (stepPhase === 'OPEN_SIDEBAR') {
                  const sideCandidates = document.querySelectorAll(
                    '[data-test-id="conversation"], .conversation-items-container, bard-sidenav a[href*="/gem/"], bot-list-item'
                  );
                  const visible = Array.from(sideCandidates).some((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 10 && r.height > 10 && r.right > 20;
                  });
                  if (!visible) {
                    const menuBtn = document.querySelector(
                      'button[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="Menú principal" i], button[aria-label*="Expand menu" i]'
                    );
                    if (menuBtn && menuBtn.offsetParent !== null) {
                      return { action: 'CLICKED_MENU', target: triggerInZone(menuBtn) };
                    }
                  }
                  return { action: 'SIDEBAR_ALREADY_OPEN' };
                }

                if (stepPhase === 'EXPAND_GEMS') {
                  // If Gems list in sidebar has a "More" / "Mostrar más" button, expand it
                  const moreGemBtns = Array.from(
                    document.querySelectorAll(
                      'bard-sidenav button, mat-sidenav button, [role="navigation"] button'
                    )
                  ).filter((b) => {
                    if (!b || b.offsetParent === null) return false;
                    const t = norm(b.innerText || b.textContent || b.getAttribute('aria-label') || '');
                    return /^(more|mas|mostrar mas|ver mas|show more)$/i.test(t);
                  });
                  if (moreGemBtns.length > 0) {
                    return { action: 'EXPANDED_GEMS', target: triggerInZone(moreGemBtns[0]) };
                  }
                  return { action: 'NO_EXPAND_NEEDED' };
                }

                // stepPhase === 'CLICK_NOTEBOOK':
                // Find the Notebook/Gem item "Huellas de la Humanidad" (NEVER an existing conversation item!)
                const normTarget = norm(nbName);
                const candidates = Array.from(
                  document.querySelectorAll(
                    'bot-list-item a, bot-list-item button, bot-list-item, a[href*="/gem/"], [data-test-id*="bot"], [data-test-id*="gem"], bard-sidenav a, bard-sidenav button, bard-sidenav [role="listitem"], bard-sidenav [role="button"], .bot-title, a, button'
                  )
                ).filter((el) => {
                  if (!el || el.offsetParent === null) return false;
                  // Strictly exclude conversation history rows so we NEVER click an existing chat!
                  if (
                    el.closest(
                      '[data-test-id="conversation"], .conversation-items-container, .conversations-container, .chat-history-list'
                    )
                  ) {
                    return false;
                  }
                  const href = el.getAttribute('href') || el.querySelector?.('a')?.getAttribute('href') || '';
                  // Exclude links to a specific existing chat (/app/<id> or /gem/<gemId>/<chatId>)
                  if (/\/app\/[a-zA-Z0-9_-]{6,}/i.test(href)) return false;
                  if (/\/gem\/[^/]+\/[a-zA-Z0-9_-]{6,}/i.test(href)) return false;
                  const txt = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
                  return (
                    txt === normTarget ||
                    (txt.includes('huellas de la humanidad') && txt.length <= 55)
                  );
                });

                // Prefer the most specific clickable element (<a> or <button> or smallest bounding box)
                candidates.sort((a, b) => {
                  const aIsLinkOrBtn = a.tagName === 'A' || a.tagName === 'BUTTON' ? 0 : 1;
                  const bIsLinkOrBtn = b.tagName === 'A' || b.tagName === 'BUTTON' ? 0 : 1;
                  if (aIsLinkOrBtn !== bIsLinkOrBtn) return aIsLinkOrBtn - bIsLinkOrBtn;
                  return (a.innerText || '').length - (b.innerText || '').length;
                });

                if (candidates.length > 0) {
                  const chosen = candidates[0];
                  const href =
                    chosen.getAttribute('href') ||
                    chosen.closest('a')?.getAttribute('href') ||
                    chosen.querySelector?.('a')?.getAttribute('href') ||
                    '';
                  if (href && href.includes('/gem/')) {
                    const fullUrl = href.startsWith('http')
                      ? href
                      : `https://gemini.google.com${href.startsWith('/') ? '' : '/'}${href}`;
                    try {
                      localStorage.setItem('huellas_gemini_notebook_url', fullUrl);
                    } catch {}
                  }
                  return {
                    action: 'CLICKED_NOTEBOOK',
                    target: triggerInZone(chosen),
                    savedNotebookUrl: localStorage.getItem('huellas_gemini_notebook_url') || '',
                  };
                }

                // No direct navigation here (window.location.href would reload the page and kill the in-flight order).
                // The content script asks background to navigate with chrome.tabs.update + resume instead.
                return { action: 'NOTEBOOK_NOT_FOUND' };
              },
            })
            .catch(() => []);
          return (res && res[0] && res[0].result) || null;
        };

        // triggerInZone() already clicks inside the page: NO extra hardware click (a 2nd click toggles the sidebar closed)
        await runNotebookStep('OPEN_SIDEBAR');
        await sleep(450);

        let s3 = await runNotebookStep('CLICK_NOTEBOOK');
        if (!s3 || s3.action === 'NOTEBOOK_NOT_FOUND') {
          await runNotebookStep('EXPAND_GEMS');
          await sleep(450);
          s3 = await runNotebookStep('CLICK_NOTEBOOK');
        }

        let gemRootUrl = '';
        if (s3 && s3.action === 'CLICKED_NOTEBOOK') {
          for (let i = 0; i < 20; i++) {
            await sleep(250);
            const t = await chrome.tabs.get(geminiTabId).catch(() => null);
            const m = t && String(t.url || '').match(/^(https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/gem\/[a-zA-Z0-9_-]+)/);
            if (m) {
              gemRootUrl = m[1];
              break;
            }
          }
          if (gemRootUrl) {
            await chrome.storage.local.set({ huellasNotebookUrl: gemRootUrl }).catch(() => {});
          }
        }

        sendResponse({ ok: Boolean(gemRootUrl), gemRootUrl, result: s3 });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        if (debuggerAttached) {
          await chrome.debugger.detach(target).catch(() => {});
        }
      }
    })();
    return true;
  }

  // Navigate the Gemini tab by URL (full load) and RESUME the same order after the page loads.
  // The order is persisted in chrome.storage.session so it survives the reload and service-worker restarts.
  // With the Mac lid closed or the screen locked, Chrome only repaints the selected tab: Gemini never
  // finishes an answer in a background tab. Put the working Gemini tab in front, but only when nobody
  // is at the Mac, so it never steals the screen from the user.
  if (message.type === 'GEMINI_FOCUS_TAB_IF_UNATTENDED' && sender?.tab?.id) {
    const focusTabId = sender.tab.id;
    fetch('http://localhost:4200/api/extension/mac-unattended', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d && d.unattended) {
          huellasRememberTabBeforeFront(focusTabId).finally(() =>
            chrome.tabs.update(focusTabId, { active: true }).catch(() => {})
          );
        }
      })
      .catch(() => {});
    return false;
  }

  // Deep Research plan recovery: reload the SAME Gemini chat tab (no order is resumed or resent; the content
  // script re-attaches its watcher from huellasActiveDeepResearch). Only for /app/<chatId> pages, never Flow.
  if (message.type === 'GEMINI_RELOAD_TAB_KEEP_ORDER' && sender?.tab?.id) {
    const reloadTabId = sender.tab.id;
    const reloadUrl = String(sender.tab.url || sender.url || '');
    (async () => {
      try {
        if (!/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(reloadUrl)) {
          sendResponse({ ok: false, error: 'no es un chat de Gemini' });
          return;
        }
        // A pending resume would resend an order after the load: drop it so nothing is sent again
        await chrome.storage.session.remove(huellasGeminiResumeKey(reloadTabId)).catch(() => {});
        huellasGeminiTabAssignedAt.set(reloadTabId, Date.now());
        huellasDebugLog('bg:reload-keep-order', { tabId: reloadTabId, reason: String(message.reason || '') });
        sendResponse({ ok: true });
        await chrome.tabs.reload(reloadTabId);
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message.type === 'GEMINI_NAVIGATE_AND_RESUME' && sender?.tab?.id) {
    const navTabId = sender.tab.id;
    const navUrl = String(message.url || '');
    // a picture of the automatic production that stalled is asked again in a new chat (12/16/2026)
    const prodNewChat =
      Boolean(message.order && message.order.prodOrder) && /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app$/.test(navUrl);
    (async () => {
      try {
        if (
          !prodNewChat &&
          !/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:notebook\/[a-zA-Z0-9_-]+|app\/[a-zA-Z0-9_-]{6,}|gem\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?)$/.test(
            navUrl
          )
        ) {
          sendResponse({ ok: false, error: 'URL fuera del Notebook' });
          return;
        }
        if (prodNewChat) {
          huellasGeminiTabAssignedAt.set(navTabId, Date.now());
          huellasDebugLog('bg:prod-order-new-chat', { tabId: navTabId, commandId: String(message.order.commandId || ''), resend: Number(message.order.__prodImageResends) || 0 });
        }
        await chrome.storage.session.set({
          [huellasGeminiResumeKey(navTabId)]: { order: message.order, createdAt: Date.now(), url: navUrl },
        });
        sendResponse({ ok: true });
        await chrome.tabs.update(navTabId, { url: navUrl });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  // One trusted (CDP) click on Deep Research's "Start research" button, measured AFTER attaching the debugger
  if (message.type === 'GEMINI_HARDWARE_CLICK_START_RESEARCH' && sender?.tab?.id) {
    const srTabId = sender.tab.id;
    (async () => {
      const target = { tabId: srTabId };
      let attached = false;
      try {
        try {
          await chrome.debugger.attach(target, '1.3');
          attached = true;
        } catch {}
        if (!attached) {
          sendResponse({ clicked: false, error: 'debugger no disponible' });
          return;
        }
        await sleep(450); // debugger infobar resizes the viewport
        const res = await chrome.scripting
          .executeScript({
            target: { tabId: srTabId },
            func: () => {
              const re =
                /\b((?:iniciar|empezar|comenzar)\s+(?:la\s+|a\s+)?investiga(?:ci[oó]n|r)|start\s+(?:the\s+)?research|begin\s+research)\b/i;
              const usable = (b) => {
                if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                if (b.closest('bard-sidenav, side-navigation, .cdk-overlay-container')) return false;
                const r = b.getBoundingClientRect();
                return r.width > 4 && r.height > 4;
              };
              const matches = (b) =>
                re.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()) ||
                re.test(b.getAttribute('aria-label') || '');
              const responses = document.querySelectorAll('model-response, [data-message-author-role="model"]');
              const last = responses.length ? responses[responses.length - 1] : null;
              const widgets = document.querySelectorAll('deep-research-confirmation-widget');
              const lastWidget = widgets.length ? widgets[widgets.length - 1] : null;
              let btns = lastWidget ? Array.from(lastWidget.querySelectorAll('button, [role="button"]')).filter((b) => usable(b) && matches(b)) : [];
              if (!btns.length && last) {
                btns = Array.from(last.querySelectorAll('button, [role="button"]')).filter((b) => usable(b) && matches(b));
              }
              if (!btns.length) {
                btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => usable(b) && matches(b));
              }
              const btn = btns.length ? btns[btns.length - 1] : null;
              if (!btn) return { found: false };
              btn.scrollIntoView({ block: 'center' });
              const r = btn.getBoundingClientRect();
              return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            },
          })
          .catch(() => []);
        const loc = res && res[0] && res[0].result;
        if (!loc || !loc.found) {
          sendResponse({ clicked: false, error: 'botón no encontrado' });
          return;
        }
        await dispatchHardwareClick(target, loc.x, loc.y).catch(() => {});
        await sleep(300);
        sendResponse({ clicked: true });
      } catch (err) {
        sendResponse({ clicked: false, error: String(err?.message || err) });
      } finally {
        if (attached) await chrome.debugger.detach(target).catch(() => {});
      }
    })();
    return true;
  }

  // Rename the CURRENT Gemini chat via its header menu (selectors verified live), only if it is
  // /app/<chatId> AND the notebook nbPath is the active one (aria-current) -> never a chat outside the notebook.
  if (message.type === 'GEMINI_HARDWARE_RENAME_CURRENT_CHAT' && sender?.tab?.id) {
    const rnTabId = sender.tab.id;
    huellasRenameInProgressTabs.set(rnTabId, Date.now());
    const newTitle = String(message.title || '').trim();
    const wantChatId = String(message.chatId || '');
    const wantNb = String(message.nbPath || '');
    (async () => {
      const target = { tabId: rnTabId };
      let attached = false;
      let prevActiveTabId = null;
      // Which step the rename stopped at, for the debug log (a failed rename used to leave no trace)
      const rnTrace = { title: newTitle, chatId: wantChatId, proven: Boolean(message.proven) };
      const locate = async (step, clickInDom = false) => {
        // A page that does not answer (hidden or frozen tab) must not hold the rename forever
        const res = await Promise.race([
          sleep(5000).then(() => null),
          chrome.scripting
          .executeScript({
            target: { tabId: rnTabId },
            world: 'MAIN',
            args: [step, wantChatId, wantNb, newTitle, Boolean(message.proven), Boolean(clickInDom)],
            func: (op, chatId, nbPath, title, proven, doClick) => {
              const vis = (el) => {
                if (!el) return false;
                const r = el.getBoundingClientRect();
                return r.width > 2 && r.height > 2;
              };
              const act = (el) => {
                const r = el.getBoundingClientRect();
                if (doClick) {
                  try {
                    el.click();
                  } catch {}
                }
                return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              };
              const path = location.pathname.replace(/\/$/, '');
              const curChat = (path.match(/\/app\/([a-zA-Z0-9_-]{6,})$/) || [])[1] || '';
              const activeNb = document.querySelector('a[href*="/notebook/"][aria-current="page"]');
              const activeNbHref = activeNb ? activeNb.getAttribute('href') || '' : '';
              const activeNbUuid = (activeNbHref.match(/\/notebook\/([a-zA-Z0-9_-]+)/) || [])[1] || '';
              const wantNbUuid = (String(nbPath || '').match(/\/notebook\/([a-zA-Z0-9_-]+)/) || [])[1] || '';
              const inside =
                curChat === chatId &&
                Boolean(wantNbUuid) &&
                (proven || !activeNbUuid || activeNbUuid === wantNbUuid);
              if (!inside) return { found: false, notInside: true, curChat, activeNbUuid, wantNbUuid };
              if (op === 'CLOSE_IMMERSIVE_IF_COVERING') {
                const hdrBtn = Array.from(
                  document.querySelectorAll(
                    'button[aria-label*="conversation actions" i], button[aria-label*="acciones de la conversación" i], [data-test-id="conversation-actions-button"], button[data-test-id="conversation-title"]'
                  )
                ).find(vis);
                if (hdrBtn) return { found: false, headerVisible: true };
                const closeImm = Array.from(
                  document.querySelectorAll(
                    'deep-research-immersive-panel button[aria-label*="close" i], deep-research-immersive-panel button[aria-label*="cerrar" i], [data-test-id="close-button"], button[aria-label="Close"]'
                  )
                ).find(vis);
                return closeImm ? act(closeImm) : { found: false, headerVisible: false };
              }
              if (op === 'TRIGGER') {
                const candidates = Array.from(
                  document.querySelectorAll(
                    'button[aria-label*="conversation actions" i], button[aria-label*="acciones de la conversación" i], button[aria-label*="acciones de conversación" i], button[aria-label*="opciones de conversación" i], [data-test-id="conversation-actions-button"], button[data-test-id="conversation-title"]'
                  )
                ).filter(
                  (el) =>
                    vis(el) &&
                    !el.closest('deep-research-immersive-panel, bard-sidenav, side-navigation, [role="navigation"]')
                );
                const b =
                  candidates[0] ||
                  Array.from(
                    document.querySelectorAll(
                      'button[aria-label*="conversation actions" i], button[aria-label*="acciones de la conversación" i], [data-test-id="conversation-actions-button"], button[data-test-id="conversation-title"]'
                    )
                  ).find(vis);
                return b ? act(b) : { found: false };
              }
              if (op === 'RENAME_ITEM') {
                const it = Array.from(
                  document.querySelectorAll('[data-test-id="rename-button"], [role="menuitem"]')
                ).find(
                  (el) =>
                    vis(el) &&
                    ((el.getAttribute('data-test-id') || '') === 'rename-button' ||
                      /^(rename|cambiar(?:\s+el)?\s+nombre|renombrar)$/i.test((el.innerText || '').trim()))
                );
                return it ? act(it) : { found: false };
              }
              if (op === 'INPUT') {
                const inp = Array.from(
                  document.querySelectorAll(
                    'input[aria-label="Rename this chat"], [data-test-id="edit-title-input"] input, input[aria-label*="rename" i], input[aria-label*="cambiar nombre" i], [role="dialog"] input, mat-dialog-container input'
                  )
                ).find(vis);
                if (!inp) return { found: false };
                inp.focus();
                try {
                  inp.select();
                  document.execCommand('selectAll', false, null);
                  document.execCommand('insertText', false, title);
                } catch {}
                try {
                  if (inp.value !== title) {
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                    if (setter) setter.call(inp, title);
                    else inp.value = title;
                  }
                  inp.dispatchEvent(
                    new InputEvent('input', {
                      bubbles: true,
                      cancelable: true,
                      composed: true,
                      data: title,
                      inputType: 'insertText',
                    })
                  );
                  inp.dispatchEvent(new Event('change', { bubbles: true }));
                } catch {}
                const r = inp.getBoundingClientRect();
                return {
                  found: true,
                  val: inp.value,
                  x: Math.round(r.left + r.width / 2),
                  y: Math.round(r.top + r.height / 2),
                };
              }
              if (op === 'CONFIRM') {
                const dlg =
                  document
                    .querySelector('[data-test-id="edit-title-input"], input[aria-label="Rename this chat"]')
                    ?.closest('[role="dialog"], mat-dialog-container, .mat-mdc-dialog-container') || document;
                const btn = Array.from(dlg.querySelectorAll('button')).find(
                  (b) =>
                    vis(b) &&
                    !b.disabled &&
                    b.getAttribute('aria-disabled') !== 'true' &&
                    /^(rename|cambiar(?:\s+el)?\s+nombre|renombrar|guardar|save)$/i.test((b.innerText || '').trim())
                );
                return btn ? act(btn) : { found: false };
              }
              if (op === 'CLOSE_DIALOG_PROBE') {
                const pInp = Array.from(
                  document.querySelectorAll(
                    'input[aria-label="Rename this chat"], [data-test-id="edit-title-input"] input, [data-test-id="edit-title-input"], [role="dialog"] input, mat-dialog-container input'
                  )
                ).find((el) => el && el.tagName === 'INPUT');
                if (!pInp) return { found: false, open: false };
                const normP = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
                return { found: true, open: true, valueMatches: normP(pInp.value) === normP(title) };
              }
              if (op === 'CLOSE_DIALOG') {
                // Close a rename dialog left open (Cancel button, else Escape on its input)
                const dInp = Array.from(
                  document.querySelectorAll(
                    'input[aria-label="Rename this chat"], [data-test-id="edit-title-input"] input, input[aria-label*="rename" i], input[aria-label*="cambiar nombre" i], [role="dialog"] input, mat-dialog-container input'
                  )
                ).find(vis);
                if (!dInp) return { found: false, open: false };
                const dlg = dInp.closest('[role="dialog"], mat-dialog-container, .mat-mdc-dialog-container') || document;
                const cancel = Array.from(dlg.querySelectorAll('button')).find(
                  (b) => vis(b) && /^(cancel|cancelar)$/i.test((b.innerText || '').trim())
                );
                if (cancel) {
                  const r = cancel.getBoundingClientRect();
                  try {
                    cancel.click();
                  } catch {}
                  return { found: true, open: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                }
                try {
                  dInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
                } catch {}
                return { found: true, open: true };
              }
              if (op === 'VERIFY') {
                const dlgInp = Array.from(
                  document.querySelectorAll(
                    'input[aria-label="Rename this chat"], [data-test-id="edit-title-input"] input, [role="dialog"] input, mat-dialog-container input'
                  )
                ).find(vis);
                if (dlgInp) {
                  return { found: true, done: false, dialogStillOpen: true };
                }
                const domTitleEl = Array.from(
                  document.querySelectorAll(
                    '[data-test-id="conversation-title"], button[data-test-id="conversation-actions-button"], .conversation-title'
                  )
                ).find((el) => vis(el) && !el.closest('deep-research-immersive-panel'));
                const domTitle = domTitleEl
                  ? (domTitleEl.innerText || domTitleEl.textContent || '').replace(/\s+/g, ' ').trim()
                  : '';
                const docT = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
                const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
                const targetNorm = norm(title);
                const domMatches = Boolean(domTitle) && norm(domTitle) === targetNorm;
                const docMatches = Boolean(docT) && norm(docT) === targetNorm;
                return {
                  found: true,
                  // Only the real Gemini title counts (document.title can be changed locally without saving)
                  done: domMatches,
                  domTitle,
                  docTitle: docT,
                  docMatches,
                };
              }
              return { found: false };
            },
          })
          .catch(() => []),
        ]);
        return (res && res[0] && res[0].result) || { found: false };
      };
      // Gemini no longer shows the chat title inside the chat (12/03/2026: only a nameless "conversation actions"
      // button), so the on-page check could never pass and every rename was reported as failed and repeated,
      // bringing the tab to the front each time. With no title on the page, the tab title is what is left to read:
      // it counts only after this rename's own dialog was confirmed, or when Gemini kept "Rename" disabled
      // because the chat already has that name.
      const titleSaved = (v) => Boolean(v && (v.done || (!v.domTitle && v.docMatches && !v.dialogStillOpen)));
      let renameConfirmed = false;
      let alreadyNamed = false;
      const waitLocate = async (step, tries = 10, clickInDom = false) => {
        let r = null;
        for (let i = 0; i < tries; i++) {
          r = await locate(step, clickInDom);
          if (r.found || r.notInside) return r;
          await sleep(150);
        }
        return r || { found: false };
      };
      try {
        if (!newTitle || !wantChatId || !wantNb) {
          sendResponse({ ok: false, error: 'parámetros incompletos' });
          return;
        }
        await locate('CLOSE_IMMERSIVE_IF_COVERING', true);
        await sleep(250);
        // A rename dialog left open by an earlier attempt would cover the header: close it first
        if ((await locate('CLOSE_DIALOG')).open) await sleep(400);
        const pre = await locate('VERIFY');
        rnTrace.pre = pre;
        if (pre.notInside) {
          huellasDebugLog('bg:rename', { ...rnTrace, ok: false, why: 'not-inside' });
          sendResponse({ ok: false, error: 'el chat no está dentro del Notebook' });
          return;
        }
        if (pre.done) {
          sendResponse({ ok: true, already: true });
          return;
        }

        let verified = false;
        // Primary path: Hardware CDP click (isTrusted: true) so Angular Material dialog & Google batchexecute RPC always fire
        try {
          const t = await chrome.tabs.get(rnTabId);
          if (t && !t.active) {
            const act = await chrome.tabs.query({ windowId: t.windowId, active: true });
            if (act && act[0]) prevActiveTabId = act[0].id;
            await chrome.tabs.update(rnTabId, { active: true });
            await sleep(250);
            rnTrace.broughtToFront = true;
          }
        } catch {}
        try {
          await chrome.debugger.attach(target, '1.3');
          attached = true;
          await sleep(400);
        } catch (attachErr) {
          rnTrace.attachError = String(attachErr?.message || attachErr).slice(0, 120);
          try {
            await chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: '1' });
            attached = true;
          } catch {}
        }
        rnTrace.attached = attached;

        if (attached) {
          const trig = await waitLocate('TRIGGER', 10, false);
          rnTrace.hw = 'trigger:' + Boolean(trig.found);
          if (trig.found) {
            await dispatchHardwareClick(target, trig.x, trig.y);
            await sleep(250);
            const item = await waitLocate('RENAME_ITEM', 10, false);
            rnTrace.hw = 'item:' + Boolean(item.found);
            if (item.found) {
              await dispatchHardwareClick(target, item.x, item.y);
              await sleep(300);
              const inp = await waitLocate('INPUT', 10, false);
              rnTrace.hw = 'input:' + Boolean(inp.found);
              if (inp.found) {
                await sleep(280);
                let confirm = await waitLocate('CONFIRM', 10, false);
                if (!confirm.found && inp.x != null) {
                  // "Rename" stays disabled when Angular did not register the scripted value: retype with real keys
                  await dispatchHardwareClick(target, inp.x, inp.y);
                  await sleep(120);
                  for (const type of ['rawKeyDown', 'keyUp']) {
                    await chrome.debugger
                      .sendCommand(target, 'Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4, commands: type === 'rawKeyDown' ? ['selectAll'] : [] })
                      .catch(() => {});
                  }
                  await chrome.debugger.sendCommand(target, 'Input.insertText', { text: newTitle }).catch(() => {});
                  await sleep(300);
                  confirm = await waitLocate('CONFIRM', 10, false);
                }
                rnTrace.hw = 'confirm:' + Boolean(confirm.found);
                if (!confirm.found && pre.docMatches && !pre.domTitle) alreadyNamed = true;
                if (confirm.found) {
                  await dispatchHardwareClick(target, confirm.x, confirm.y);
                  renameConfirmed = true;
                  for (let i = 0; i < 14 && !verified; i++) {
                    await sleep(250);
                    const v = await locate('VERIFY');
                    verified = titleSaved(v);
                    rnTrace.hwVerify = { done: Boolean(v.done), domTitle: v.domTitle, dialogStillOpen: v.dialogStillOpen };
                  }
                }
              }
            }
          }
        }

        // The dialog may already be open with the new name (the debugger click on "Rename" did not land, e.g. the
        // tab was hidden): press "Rename" in the page first, before opening the menu again
        if (!verified && !alreadyNamed) {
          const openDlg = await locate('CLOSE_DIALOG_PROBE');
          if (openDlg && openDlg.open && openDlg.valueMatches) {
            const dConf = await waitLocate('CONFIRM', 4, true);
            rnTrace.domConfirmOpenDialog = Boolean(dConf.found);
            if (dConf.found) {
              renameConfirmed = true;
              for (let i = 0; i < 12 && !verified; i++) {
                await sleep(250);
                verified = titleSaved(await locate('VERIFY'));
              }
            }
          }
        }

        // Fallback: MAIN-world click pass if CDP was unavailable or did not verify
        if (!verified && !alreadyNamed) {
          const mTrig = await waitLocate('TRIGGER', 8, true);
          rnTrace.dom = 'trigger:' + Boolean(mTrig.found);
          if (mTrig.found) {
            await sleep(250);
            const mItem = await waitLocate('RENAME_ITEM', 8, true);
            rnTrace.dom = 'item:' + Boolean(mItem.found);
            if (mItem.found) {
              await sleep(300);
              const mInp = await waitLocate('INPUT', 8, false);
              rnTrace.dom = 'input:' + Boolean(mInp.found);
              if (mInp.found) {
                await sleep(250);
                const mConf = await waitLocate('CONFIRM', 8, true);
                rnTrace.dom = 'confirm:' + Boolean(mConf.found);
                if (mConf.found) {
                  renameConfirmed = true;
                  for (let i = 0; i < 12 && !verified; i++) {
                    await sleep(250);
                    const v = await locate('VERIFY');
                    verified = titleSaved(v);
                  }
                }
              }
            }
          }
        }

        if (verified) {
          // Crucial: let Google's batchexecute RPC persist the title on the backend before any SPA navigation
          await sleep(1800);
        } else {
          // Never leave the rename dialog open on the page (user saw it stuck open, 11/25/2026)
          for (let i = 0; i < 3; i++) {
            const c = await locate('CLOSE_DIALOG');
            if (!c.open) break;
            if (attached && i > 0) {
              await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
              await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
            }
            await sleep(400);
          }
          // The dialog may have closed right after the last VERIFY with the new title already saved
          const late = await locate('VERIFY');
          if (late.done || ((renameConfirmed || alreadyNamed) && titleSaved(late))) verified = true;
          rnTrace.alreadyNamed = alreadyNamed;
          rnTrace.late = { done: Boolean(late.done), domTitle: late.domTitle, docTitle: late.docTitle, notInside: late.notInside };
        }
        huellasDebugLog('bg:rename', { ...rnTrace, ok: verified });
        sendResponse({ ok: verified, error: verified ? '' : 'el título no cambió' });
      } catch (err) {
        huellasDebugLog('bg:rename', { ...rnTrace, ok: false, why: 'exception', error: String(err?.message || err).slice(0, 160) });
        if (attached) {
          await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
          await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
        }
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        huellasRenameInProgressTabs.delete(rnTabId);
        if (attached) await chrome.debugger.detach(target).catch(() => {});
        if (prevActiveTabId) await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
      }
    })();
    return true;
  }

  if (message.type === 'GEMINI_HARDWARE_CONFIGURE_MODEL_AND_TOOLS' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    const rawTargetModel = String(message.targetModel || '').trim().toUpperCase();
    const rawLevel = String(message.thinkingLevel || '').trim().toUpperCase();
    const wantQuickAnswers =
      rawTargetModel === 'QUICK_ANSWERS' ||
      rawLevel === 'QUICK_ANSWERS' ||
      Boolean(message.enableQuickAnswers);
    const wantMedium = !wantQuickAnswers && rawLevel === 'MEDIUM';
    const wantHigh =
      !wantQuickAnswers &&
      !wantMedium &&
      (rawTargetModel === 'CARBON_HIGH' ||
        rawLevel === 'HIGH' ||
        (Boolean(message.enableHighModel) &&
          !Boolean(message.enableCarbonLow) &&
          !Boolean(message.enableArgonLow)));
    const enableDeepResearch = Boolean(message.enableDeepResearch);
    const enableCreateImage = Boolean(message.enableCreateImage);
    // Production in Gemini web (12/15/2026): «+ → More tools → Create video», 10 s, landscape
    const enableCreateVideo = Boolean(message.enableCreateVideo) && !enableCreateImage;
    const videoDuration = String(message.videoDuration || '10').replace(/[^0-9]/g, '') || '10';
    const aspectRatio = String(message.aspectRatio || '').trim();
    const targetLevel = wantQuickAnswers ? 'QUICK_ANSWERS' : wantHigh ? 'HIGH' : wantMedium ? 'MEDIUM' : 'LOW';
    // Every order now runs on Helium + Thinking level High (user decision 12/20/2026, Video 36 production test),
    // with Neon only if explicitly forced via targetModel === 'NEON' (e.g. diagnostic probe).
    const wantNeon = true;
    const wantModelKey = rawTargetModel === 'NEON' ? 'NEON' : 'HELIUM';
    const wantAuto = true;

    (async () => {
      const target = { tabId: geminiTabId };
      let debuggerAttached = false;
      let prevActiveTabId = null;
      let switchedTabTemporarily = false;

      try {
        // Keep external debate queries (and standard model selection without DeepResearch/Image submenus) 100% silent in background (active: false)
        const isExternalAskTab =
          activeExternalAskTabId === geminiTabId ||
          Array.from(activeExternalAskMap.values()).some((v) => v && v.tabId === geminiTabId);
        await chrome.tabs.update(geminiTabId, { autoDiscardable: false }).catch(() => {});
        if (!isExternalAskTab && (enableDeepResearch || enableCreateImage || enableCreateVideo)) {
          try {
            const gemTab = await chrome.tabs.get(geminiTabId);
            if (gemTab && !gemTab.active && gemTab.windowId) {
              const activeTabs = await chrome.tabs.query({ windowId: gemTab.windowId, active: true });
              if (activeTabs && activeTabs[0] && activeTabs[0].id !== geminiTabId) {
                prevActiveTabId = activeTabs[0].id;
              }
              await chrome.tabs.update(geminiTabId, { active: true }).catch(() => {});
              switchedTabTemporarily = true;
              await sleep(220);
            }
          } catch {}
        }

        try {
          await Promise.race([
            chrome.debugger.attach(target, '1.3'),
            sleep(600).then(() => {
              throw new Error('attach_timeout');
            }),
          ]);
          debuggerAttached = true;
        } catch {
          // Possibly already attached by this extension: probe if commands still work
          try {
            const probeOk = await cdpSendWithTimeout(target, 'Runtime.evaluate', { expression: '1' }, 350);
            if (probeOk) debuggerAttached = true;
          } catch {}
        }
        if (debuggerAttached) {
          await cdpSendWithTimeout(
            target,
            'Emulation.setFocusEmulationEnabled',
            { enabled: true },
            400
          ).catch(() => {});
        }
        // Check if the window is unfocused/occluded on macOS (CDP Input.dispatchMouseEvent stalls on occluded NSWindows)
        let cdpInputOccluded = false;
        try {
          const gemTabNow = await chrome.tabs.get(geminiTabId).catch(() => null);
          if (!gemTabNow || !gemTabNow.active) {
            cdpInputOccluded = true;
          } else if (typeof gemTabNow.windowId === 'number') {
            const gemWinNow = await chrome.windows.get(gemTabNow.windowId).catch(() => null);
            if (!gemWinNow || !gemWinNow.focused) {
              cdpInputOccluded = true;
            }
          }
        } catch {}
        // The "is debugging this browser" infobar resizes the viewport: wait before measuring coordinates
        await sleep(debuggerAttached ? 300 : 120);

        const diag = [];

        // Synthetic fallback (used when chrome.debugger is unavailable or window is occluded): ONE event sequence at a point
        const syntheticAt = async (x, y, withClick) => {
          await chrome.scripting
            .executeScript({
              target: { tabId: geminiTabId },
              world: 'MAIN',
              args: [x, y, Boolean(withClick)],
              func: (px, py, doClick) => {
                const el = document.elementFromPoint(px, py);
                if (!el) return false;
                const opts = { bubbles: true, cancelable: true, clientX: px, clientY: py, view: window };
                try {
                  el.dispatchEvent(new PointerEvent('pointerover', opts));
                  el.dispatchEvent(new PointerEvent('pointerenter', opts));
                  el.dispatchEvent(new MouseEvent('mouseover', opts));
                  el.dispatchEvent(new MouseEvent('mouseenter', opts));
                  el.dispatchEvent(new PointerEvent('pointermove', opts));
                  el.dispatchEvent(new MouseEvent('mousemove', opts));
                  if (doClick) {
                    el.dispatchEvent(new PointerEvent('pointerdown', opts));
                    el.dispatchEvent(new MouseEvent('mousedown', opts));
                    el.dispatchEvent(new PointerEvent('pointerup', opts));
                    el.dispatchEvent(new MouseEvent('mouseup', opts));
                    el.click();
                  }
                } catch {}
                return true;
              },
            })
            .catch(() => {});
        };

        const hardwareHoverOnly = async (x, y) => {
          if (!x || !y) return;
          if (!debuggerAttached || cdpInputOccluded) {
            await syntheticAt(x, y, false);
            await sleep(60);
            return;
          }
          const ok1 = await cdpSendWithTimeout(target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: Math.max(2, x - 6),
            y,
            button: 'none',
          });
          if (!ok1) {
            cdpInputOccluded = true;
            await syntheticAt(x, y, false);
            await sleep(60);
            return;
          }
          await sleep(35);
          await cdpSendWithTimeout(target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x,
            y,
            button: 'none',
          });
          await sleep(60);
        };

        // EXACTLY ONE click per target (never synthetic + hardware on the same element, which toggles menus closed)
        const hardwareHoverAndClick = async (x, y) => {
          if (!x || !y) return;
          if (!debuggerAttached || cdpInputOccluded) {
            await syntheticAt(x, y, true);
            return;
          }
          await hardwareHoverOnly(x, y);
          if (cdpInputOccluded) {
            await syntheticAt(x, y, true);
            return;
          }
          const clickedOk = await dispatchHardwareClick(target, x, y).catch(() => false);
          if (!clickedOk) {
            cdpInputOccluded = true;
            await syntheticAt(x, y, true);
          }
        };

        // Helper that executes a DOM/Angular inspection & action step inside MAIN world
        const runMainStep = async (stepName, stepArg = '') => {
          const res = await chrome.scripting
            .executeScript({
              target: { tabId: geminiTabId },
              world: 'MAIN',
              args: [stepName, stepArg],
              func: (op, argVal) => {
                // PURE LOCATOR: returns center coordinates only. All clicks/hovers are done ONCE by the caller
                // (CDP hardware events), so menus are never toggled open+closed by a double click.
                const triggerAngularElement = (el) => {
                  if (!el) return null;
                  try {
                    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                  } catch {}
                  const r = el.getBoundingClientRect();
                  return {
                    found: true,
                    x: Math.round(r.left + r.width / 2),
                    y: Math.round(r.top + r.height / 2),
                    text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
                  };
                };

                const isItemChecked = (el) => {
                  if (!el) return false;
                  if (el.getAttribute('aria-checked') === 'true') return true;
                  if (el.getAttribute('aria-selected') === 'true') return true;
                  if (el.getAttribute('aria-current') === 'true') return true;
                  const cls = String(el.className || '');
                  if (/\b(is-selected|selected|checked|active|mat-mdc-menu-item-highlighted-selected)\b/.test(cls))
                    return true;
                  const icons = Array.from(el.querySelectorAll('mat-icon, .material-symbols-outlined, .google-symbols'));
                  if (
                    icons.some((ic) => {
                      const n = (
                        ic.getAttribute('fonticon') ||
                        ic.getAttribute('data-mat-icon-name') ||
                        ic.textContent ||
                        ''
                      )
                        .trim()
                        .toLowerCase();
                      if (!/^(check|done|check_circle|radio_button_checked)$/.test(n)) return false;
                      const cs = getComputedStyle(ic);
                      return cs.visibility !== 'hidden' && cs.opacity !== '0' && cs.display !== 'none';
                    })
                  )
                    return true;
                  return /^\s*[✓✔]/.test(el.innerText || '');
                };

                const getComposerRoot = () => {
                  const input = document.querySelector(
                    'rich-textarea, div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]'
                  );
                  if (!input) return null;
                  let node = input;
                  for (let i = 0; i < 9 && node.parentElement; i++) {
                    node = node.parentElement;
                    const tag = node.tagName.toLowerCase();
                    if (tag === 'input-area-v2' || tag === 'input-container' || tag === 'fieldset') return node;
                    if (/input-area|input-container|text-input-field/i.test(String(node.className || '')) && i >= 2)
                      return node;
                  }
                  return node;
                };

                const DR_RE = /\b(deep\s*research|investigaci[oó]n\s+profunda)\b/i;

                const findActiveDeepResearchChip = () => {
                  const root = getComposerRoot() || document;
                  const nodes = Array.from(
                    root.querySelectorAll('button, [role="button"], mat-chip, mat-chip-option, [class*="chip"]')
                  ).filter(
                    (el) =>
                      el.offsetParent !== null &&
                      !el.closest('.cdk-overlay-container') &&
                      !el.closest('bard-sidenav, side-navigation, conversations-list, model-response, message-content, user-query')
                  );
                  // STRICT: only an explicit "deselect/remove Deep research" control or a pressed/checked toggle counts.
                  // (The start screen shows a SUGGESTION button "Deep Research" with an icon; that one is NOT active.)
                  for (const el of nodes) {
                    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                    const a = (el.getAttribute('aria-label') || el.getAttribute('mattooltip') || '').trim();
                    if (DR_RE.test(a) && /\b(deselect|remove|quitar|desactivar|deseleccionar|cancel)\b/i.test(a)) return el;
                    const named = /^(?:deep\s*research|investigaci[oó]n\s+profunda)$/i.test(t) || DR_RE.test(a);
                    if (!named) continue;
                    if (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true')
                      return el;
                    const holder = el.closest('mat-chip, mat-chip-option, [class*="chip"]') || el.parentElement || el;
                    const closeCtl = holder.querySelector(
                      '[aria-label*="deselect" i], [aria-label*="remove" i], [aria-label*="quitar" i], [aria-label*="deseleccionar" i], mat-icon[fonticon="close"], mat-icon[data-mat-icon-name="close"]'
                    );
                    if (closeCtl && closeCtl !== el) return holder;
                  }
                  return null;
                };

                const findDeepResearchSuggestionButton = () => {
                  const root = getComposerRoot()?.parentElement || document;
                  const nodes = Array.from(root.querySelectorAll('button, [role="button"], mat-chip, mat-chip-option')).filter(
                    (el) =>
                      el.offsetParent !== null &&
                      !el.closest('.cdk-overlay-container') &&
                      !el.closest('bard-sidenav, side-navigation, conversations-list, model-response, message-content, user-query')
                  );
                  return (
                    nodes.find((el) =>
                      /^(?:deep\s*research|investigaci[oó]n\s+profunda)$/i.test(
                        (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
                      )
                    ) || null
                  );
                };

                const dumpComposerState = () => {
                  const ed = document.querySelector('rich-textarea .ql-editor, div.ql-editor[contenteditable="true"]');
                  const root = getComposerRoot()?.parentElement || document;
                  const ctl = Array.from(root.querySelectorAll('button, [role="button"], mat-chip, [class*="chip"]'))
                    .filter((el) => el.offsetParent !== null && !el.closest('.cdk-overlay-container, bard-sidenav, model-response, user-query'))
                    .map((el) => {
                      const t = (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 24);
                      const a = (el.getAttribute('aria-label') || '').slice(0, 40);
                      return t || a ? `${t}${a ? `{${a}}` : ''}` : '';
                    })
                    .filter(Boolean)
                    .slice(0, 14);
                  return `placeholder="${(ed && (ed.getAttribute('data-placeholder') || '')) || ''}" controles=[${ctl.join(' | ')}]`;
                };

                const isResearchPlaceholder = () => {
                  const ed = document.querySelector('rich-textarea .ql-editor, div.ql-editor[contenteditable="true"]');
                  const ph = (ed && (ed.getAttribute('data-placeholder') || ed.getAttribute('aria-label'))) || '';
                  return /research|investig/i.test(ph);
                };

                // Gemini renders menus in BOTH .cdk-overlay-container (e.g. "Upload & tools") and the top-layer
                // .cdk-overlay-popover (e.g. mode picker / Thinking level) with <gem-menu-item> rows (verified live).
                const OVERLAY_ROOT_SEL = '.cdk-overlay-container, .cdk-overlay-popover';
                const getOverlayMenuItems = () => {
                  const out = [];
                  document.querySelectorAll(OVERLAY_ROOT_SEL).forEach((root) => {
                    root
                      .querySelectorAll(
                        '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="listitem"], .mat-mdc-menu-item, gem-menu-item, mat-list-item, mat-list-option, li, button'
                      )
                      .forEach((el) => {
                        if (out.includes(el)) return;
                        const r = el.getBoundingClientRect();
                        if (r.width > 10 && r.height > 10) out.push(el);
                      });
                  });
                  return out;
                };

                // Generic text search inside overlays: smallest visible element whose text matches, lifted to its clickable row
                const findOverlayItemByText = (re) => {
                  const fromItems = getOverlayMenuItems().filter((el) =>
                    re.test((el.innerText || el.textContent || '').replace(/\s+/g, ' '))
                  );
                  const pool = fromItems.length
                    ? fromItems
                    : Array.from(document.querySelectorAll('.cdk-overlay-container *, .cdk-overlay-popover *')).filter((el) => {
                        const rr = el.getBoundingClientRect();
                        if (rr.width < 3 || rr.height < 3) return false;
                        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
                        return t.length > 0 && t.length < 60 && re.test(t);
                      });
                  if (!pool.length) return null;
                  pool.sort((a, b) => {
                    const ra = a.getBoundingClientRect();
                    const rb = b.getBoundingClientRect();
                    return ra.width * ra.height - rb.width * rb.height;
                  });
                  const best = pool[0];
                  return (
                    best.closest(
                      'gem-menu-item, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, mat-list-item, li, button'
                    ) || best
                  );
                };

                const findQuickAnswersItem = (nodes) => {
                  const clean = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  const valOf = (el) =>
                    (el.getAttribute('value') || el.getAttribute('data-test-id') || '').trim().toLowerCase();
                  const visiblePool = nodes.filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 10 && r.height > 10;
                  });
                  const searchPool = visiblePool.length > 0 ? visiblePool : nodes;
                  const isExcludedSubItem = (el, txt) => {
                    if (!txt || txt.length > 160) return true;
                    const val = valOf(el);
                    if (val === 'low' || val === 'medium' || val === 'high' || val === 'thinking_level') return true;
                    if (/^(?:[✓✔]\s*)?(?:low|bajo|medium|medio|high|alto)\b/i.test(txt)) return true;
                    return /\b(thinking\s*level|nivel\s*de\s*pensamiento|carbon|argon|most\s+complex\s+work|extra\s+thorough)\b/i.test(
                      txt
                    );
                  };
                  const pickSmallest = (matches) => {
                    if (!matches.length) return null;
                    matches.sort((a, b) => {
                      const ra = a.getBoundingClientRect();
                      const rb = b.getBoundingClientRect();
                      return ra.width * ra.height - rb.width * rb.height;
                    });
                    return (
                      matches.find((el) => el.matches('button, [role="menuitemradio"], [role="menuitem"]')) ||
                      matches[0]
                    );
                  };
                  const exactMatches = searchPool.filter((el) => {
                    const txt = clean(el);
                    const val = valOf(el);
                    return (
                      !isExcludedSubItem(el, txt) &&
                      (/\bquick\s*answers?\b|\brespuestas?\s*r[aá]pidas?\b/i.test(txt) ||
                        /quick[_-]?answers?/i.test(val))
                    );
                  });
                  if (exactMatches.length > 0) return pickSmallest(exactMatches);
                  const fallbackMatches = searchPool.filter((el) => {
                    const txt = clean(el);
                    const val = valOf(el);
                    return (
                      !isExcludedSubItem(el, txt) &&
                      !/(?:fast|quick)\s+and\s+efficient|\bpro\b/i.test(txt) &&
                      (/\b(?:\d+(?:\.\d+)?\s*)?flash(?:-lite)?\b/i.test(txt) ||
                        /^(?:[✓✔]\s*)?(?:fast|r[aá]pido)\b/i.test(txt) ||
                        /^(?:fast|flash(?:_lite)?)$/.test(val))
                    );
                  });
                  return pickSmallest(fallbackMatches);
                };

                const isModelPickerMenuEl = (el, pickerBtn) => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  if (r.width <= 10 || r.height <= 10) return false;
                  if ((el.getAttribute && el.getAttribute('data-test-id')) === 'gem-mode-menu') return true;
                  if (
                    el.querySelector &&
                    el.querySelector(
                      'gem-menu[data-test-id="gem-mode-menu"], [data-test-id^="bard-mode-option-"], gem-menu-item[value="thinking_level"]'
                    )
                  ) {
                    return true;
                  }
                  const btn = pickerBtn || document.querySelector('[data-test-id="bard-mode-menu-button"]');
                  const innerBtn = btn && btn.matches && btn.matches('button') ? btn : btn && btn.querySelector && btn.querySelector('button');
                  const linkedIds = [
                    btn && btn.getAttribute && btn.getAttribute('aria-controls'),
                    btn && btn.getAttribute && btn.getAttribute('aria-owns'),
                    innerBtn && innerBtn.getAttribute && innerBtn.getAttribute('aria-controls'),
                    innerBtn && innerBtn.getAttribute && innerBtn.getAttribute('aria-owns'),
                  ]
                    .filter(Boolean)
                    .flatMap((v) => String(v).trim().split(/\s+/));
                  if (linkedIds.length > 0) {
                    const elId = (el.getAttribute && el.getAttribute('id')) || '';
                    const parentId = (el.parentElement && el.parentElement.getAttribute && el.parentElement.getAttribute('id')) || '';
                    if (linkedIds.includes(elId) || linkedIds.includes(parentId)) return true;
                  }
                  return false;
                };

                const isModeMenuOpen = (pickerBtn) =>
                  Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu[data-test-id="gem-mode-menu"], .cdk-overlay-popover gem-menu, .cdk-overlay-popover [role="menu"], .cdk-overlay-container [role="menu"], .cdk-overlay-container .mat-mdc-menu-panel'
                    )
                  ).some((el) => isModelPickerMenuEl(el, pickerBtn));

                const resolveModePickerButton = (el) => {
                  if (!el) return null;
                  if (el.matches && el.matches('button')) return el;
                  const inner = el.querySelector && el.querySelector('button');
                  return inner && inner.offsetParent !== null ? inner : el;
                };

                const readModePickerLabel = (el) => {
                  if (!el) return '';
                  const inner = el.matches && el.matches('button') ? null : el.querySelector && el.querySelector('button');
                  const host = el.closest && el.closest('[data-test-id="bard-mode-menu-button"]');
                  const aria = (
                    (el.getAttribute && el.getAttribute('aria-label')) ||
                    (inner && inner.getAttribute('aria-label')) ||
                    (host && host.getAttribute('aria-label')) ||
                    ''
                  )
                    .replace(/\s+/g, ' ')
                    .trim();
                  const rawInner = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  // Narrow header (<gem-button>) collapses spans into "GeminiHelium" / "HeliumMedium"
                  const spacedInner = rawInner.replace(/([a-z])([A-Z])/g, '$1 $2');
                  return [aria, spacedInner].filter(Boolean).join(' · ');
                };

                if (op === 'CLOSE_MENUS') {
                  document
                    .querySelectorAll(
                      '[data-test-id="bard-mode-menu-button"][aria-expanded="true"], button.input-area-switch[aria-expanded="true"], [gemmenutrigger][aria-expanded="true"]'
                    )
                    .forEach((btn) => {
                      try {
                        resolveModePickerButton(btn).click();
                      } catch {}
                    });
                  const backdrops = Array.from(
                    document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')
                  );
                  backdrops.forEach((b) => {
                    try {
                      b.click();
                    } catch {}
                  });
                  // CDK OverlayKeyboardDispatcher listens on document.body (never call hidePopover() directly, as that desynchronizes gemMenuTrigger)
                  const escTarget = document.activeElement || document.body;
                  try {
                    escTarget.dispatchEvent(
                      new KeyboardEvent('keydown', {
                        key: 'Escape',
                        code: 'Escape',
                        keyCode: 27,
                        which: 27,
                        bubbles: true,
                        cancelable: true,
                      })
                    );
                  } catch {}
                  // Narrow-viewport header pill (<gem-button>) omits aria-expanded & backdrop and ignores synthetic Escape:
                  // dispatch an outside click on document.body first (keeps Angular gemMenuTrigger in sync), then fall
                  // back to toggling the picker button only if the popover is still visible.
                  const isModePopoverVisible = () =>
                    Array.from(
                      document.querySelectorAll('.cdk-overlay-popover gem-menu[data-test-id="gem-mode-menu"], .cdk-overlay-popover gem-menu')
                    ).some(isModelPickerMenuEl);
                  if (isModePopoverVisible()) {
                    try {
                      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                    } catch {}
                  }
                  if (isModePopoverVisible()) {
                    const hostBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
                    const clickBtn = resolveModePickerButton(hostBtn);
                    if (clickBtn) {
                      try {
                        clickBtn.click();
                      } catch {}
                    }
                  }
                  return { closed: true, openMenus: document.querySelectorAll('.cdk-overlay-container .mat-mdc-menu-panel').length };
                }

                if (op === 'COUNT_OPEN_MENUS') {
                  return {
                    count: Array.from(
                      document.querySelectorAll(
                        '.cdk-overlay-container .mat-mdc-menu-panel, .cdk-overlay-container [role="menu"], .cdk-overlay-popover [role="menu"], .cdk-overlay-popover gem-menu'
                      )
                    ).filter((el) => {
                      const r = el.getBoundingClientRect();
                      return r.width > 2 && r.height > 2;
                    }).length,
                  };
                }

                const findComposerModePickerButton = () => {
                  const inputEl = document.querySelector(
                    'rich-textarea div.ql-editor, div[contenteditable="true"][role="textbox"], rich-textarea'
                  );
                  const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
                  const composerRoot =
                    (inputEl &&
                      inputEl.closest(
                        'input-area-v2, .input-area-container, .input-area, .text-input-field, form'
                      )) ||
                    document;
                  const prioritySelectors = [
                    '[data-test-id="bard-mode-menu-button"]',
                    'button.input-area-switch',
                    'button[aria-label*="mode picker" i]',
                    'button[aria-label*="selector de modo" i]',
                    'button[aria-label*="currently " i]',
                    'button[aria-label*="actualmente " i]',
                  ];
                  for (const scope of [composerRoot, document]) {
                    for (const sel of prioritySelectors) {
                      const candidates = Array.from(scope.querySelectorAll(sel)).filter((el) => {
                        if (!el || el.offsetParent === null) return false;
                        if (el.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation')) {
                          return false;
                        }
                        const r = el.getBoundingClientRect();
                        return r.width > 8 && r.height > 8;
                      });
                      if (candidates.length > 0) return resolveModePickerButton(candidates[0]);
                    }
                  }
                  const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => {
                    if (!el || el.offsetParent === null) return false;
                    if (el.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation')) {
                      return false;
                    }
                    const r = el.getBoundingClientRect();
                    return r.width > 8 && r.height > 8;
                  });
                  if (inputRect) {
                    const nearComposer = allBtns.filter((el) => {
                      const r = el.getBoundingClientRect();
                      return (
                        r.bottom >= inputRect.top - 70 &&
                        r.top <= inputRect.bottom + 95 &&
                        r.left >= inputRect.left + 40
                      );
                    });
                    const nearMatch = nearComposer.find((el) => {
                      const t = readModePickerLabel(el);
                      return /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|helium|neon|carbon|argon|flash|pro|high|low|medium|mode|modo|thinking)\b/i.test(
                        t
                      );
                    });
                    if (nearMatch) return resolveModePickerButton(nearMatch);
                  }
                  const pillMatch = allBtns.find((el) => {
                    if (el.closest('bard-mode-switcher, header')) return false;
                    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                    return /^(?:quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido)$|^(?:4\s*)?(?:carbon|argon)(?:\s*(?:high|medium|low))?$|^3\.\d+\s*(?:pro|flash(?:-lite)?)$/i.test(
                      t
                    );
                  });
                  if (pillMatch) return resolveModePickerButton(pillMatch);
                  const fallbackHeader = document.querySelector('bard-mode-switcher button');
                  return fallbackHeader && fallbackHeader.offsetParent !== null ? fallbackHeader : null;
                };

                if (op === 'READ_MODE_LABEL') {
                  const sw = findComposerModePickerButton();
                  if (!sw) return { label: '' };
                  return { label: readModePickerLabel(sw) };
                }

                if (op === 'CHECK_DEEP_RESEARCH_CHIP') {
                  const chip = findActiveDeepResearchChip();
                  const placeholderSaysResearch = isResearchPlaceholder();
                  if (!chip) return { active: placeholderSaysResearch, viaPlaceholder: placeholderSaysResearch };
                  const removeBtn =
                    chip.querySelector(
                      'button, [aria-label*="remove" i], [aria-label*="close" i], [aria-label*="quitar" i], [aria-label*="deselect" i], [matChipRemove]'
                    ) || chip;
                  const r = removeBtn.getBoundingClientRect();
                  return {
                    active: true,
                    text: (chip.innerText || '').trim().slice(0, 40),
                    x: Math.round(r.left + r.width / 2),
                    y: Math.round(r.top + r.height / 2),
                  };
                }

                if (op === 'CHECK_CREATE_IMAGE_CHIP') {
                  const root = getComposerRoot() || document;
                  const nodes = Array.from(
                    root.querySelectorAll('button, [role="button"], mat-chip, mat-chip-option, [class*="chip"]')
                  ).filter(
                    (el) =>
                      el.offsetParent !== null &&
                      !el.closest('.cdk-overlay-container, .cdk-overlay-popover') &&
                      !el.closest('bard-sidenav, side-navigation, conversations-list, model-response, message-content, user-query')
                  );
                  let chip = null;
                  for (const el of nodes) {
                    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                    const a = (el.getAttribute('aria-label') || el.getAttribute('mattooltip') || '').trim();
                    if (
                      /\b(deselect|remove|quitar|desactivar|deseleccionar|cancel)\b/i.test(a) &&
                      /\b(create\s*images?|images?|crear\s*im[aá]gen(?:es)?|im[aá]gen(?:es)?)\b/i.test(a)
                    ) {
                      chip = el;
                      break;
                    }
                    const named = /^(?:create\s*images?|images|crear\s*im[aá]gen(?:es)?|im[aá]genes)$/i.test(t);
                    if (!named) continue;
                    if (
                      el.getAttribute('aria-pressed') === 'true' ||
                      el.getAttribute('aria-checked') === 'true' ||
                      /\bmat-tonal-button\b/i.test(String(el.className || ''))
                    ) {
                      chip = el;
                      break;
                    }
                    const holder = el.closest('mat-chip, mat-chip-option, [class*="chip"]') || el.parentElement || el;
                    const closeCtl = holder.querySelector(
                      '[aria-label*="deselect" i], [aria-label*="remove" i], [aria-label*="quitar" i], [aria-label*="deseleccionar" i], mat-icon[fonticon="close"], mat-icon[data-mat-icon-name="close"]'
                    );
                    if (closeCtl && closeCtl !== el) {
                      chip = holder;
                      break;
                    }
                  }
                  const ed = document.querySelector('rich-textarea .ql-editor, div.ql-editor[contenteditable="true"]');
                  const ph = (ed && (ed.getAttribute('data-placeholder') || ed.getAttribute('aria-label'))) || '';
                  const placeholderSaysImage = /describe\s+your\s+image|describe\s+tu\s+imagen/i.test(ph);
                  if (!chip) return { active: placeholderSaysImage, viaPlaceholder: placeholderSaysImage };
                  const removeBtn =
                    chip.querySelector(
                      'button, [aria-label*="deselect" i], [aria-label*="remove" i], [aria-label*="close" i], [aria-label*="quitar" i], [matChipRemove]'
                    ) || chip;
                  const r = removeBtn.getBoundingClientRect();
                  return {
                    active: true,
                    text: (chip.innerText || chip.getAttribute('aria-label') || '').trim().slice(0, 40),
                    x: Math.round(r.left + r.width / 2),
                    y: Math.round(r.top + r.height / 2),
                  };
                }

                // ---- Create video (verified live 12/15/2026): «+ → More tools → Create video»; when on, the composer
                // shows a «Videos» chip (aria «Deselect Videos») and the buttons «Duration, 10 seconds» and
                // «Aspect ratio, Landscape (16:9)», each opening a menu of radio items («10 seconds», «15 seconds»…)
                const VIDEO_TOOL_RE = /\b(create\s*videos?|crear\s*v[ií]deos?)\b/i;
                if (op === 'CHECK_CREATE_VIDEO_CHIP') {
                  const chip = Array.from(document.querySelectorAll('button')).find((b) => {
                    const a = (b.getAttribute('aria-label') || '').trim();
                    const r = b.getBoundingClientRect();
                    return (
                      r.width > 4 &&
                      /^(deselect|deseleccionar|quitar|desactivar)\s+(videos?|v[ií]deos?)\b/i.test(a) &&
                      !b.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, model-response, user-query')
                    );
                  });
                  return chip ? { active: true, ...triggerAngularElement(chip, false) } : { active: false };
                }
                if (op === 'FIND_CREATE_VIDEO_IN_OVERLAY') {
                  const item = findOverlayItemByText(VIDEO_TOOL_RE);
                  return item
                    ? { ...triggerAngularElement(item, false), alreadyChecked: isItemChecked(item) }
                    : {
                        found: false,
                        items: getOverlayMenuItems().map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)),
                      };
                }
                if (op === 'ACTIVATE_CREATE_VIDEO_DOM') {
                  const row = findOverlayItemByText(VIDEO_TOOL_RE);
                  if (!row) return { found: false };
                  if (isItemChecked(row)) return { found: true, alreadyChecked: true };
                  try {
                    row.click();
                  } catch {
                    return { found: false };
                  }
                  return { found: true, clicked: true };
                }
                if (op === 'FIND_VIDEO_OPTION_BUTTON') {
                  const re = argVal === 'ASPECT' ? /^(aspect\s*ratio|relaci[oó]n\s*de\s*aspecto)\s*,/i : /^(duration|duraci[oó]n)\s*,/i;
                  const btn = Array.from(document.querySelectorAll('button')).find((b) => {
                    const r = b.getBoundingClientRect();
                    return (
                      r.width > 4 &&
                      re.test((b.getAttribute('aria-label') || '').trim()) &&
                      !b.closest('.cdk-overlay-container, .cdk-overlay-popover, model-response, user-query')
                    );
                  });
                  return btn ? { ...triggerAngularElement(btn, false), label: btn.getAttribute('aria-label') || '' } : { found: false };
                }
                if (op === 'FIND_VIDEO_OPTION_ITEM') {
                  const re =
                    argVal === 'LANDSCAPE'
                      ? /\b(landscape|horizontal|16\s*:\s*9)\b/i
                      : argVal === 'PORTRAIT'
                      ? /\b(portrait|vertical|9\s*:\s*16)\b/i
                      : new RegExp(`\\b${String(argVal).replace(/[^0-9]/g, '')}\\s*(?:seconds?|segundos?|s)\\b`, 'i');
                  const item = findOverlayItemByText(re);
                  return item ? { ...triggerAngularElement(item, false), alreadyChecked: isItemChecked(item) } : { found: false };
                }

                if (op === 'FIND_CREATE_IMAGE_IN_OVERLAY') {
                  const createImgItem = findOverlayItemByText(/\b(create\s*images?|crear\s*im[aá]gen(?:es)?)\b/i);
                  return createImgItem
                    ? { ...triggerAngularElement(createImgItem, false), alreadyChecked: isItemChecked(createImgItem) }
                    : {
                        found: false,
                        items: getOverlayMenuItems().map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)),
                      };
                }

                if (op === 'FIND_ASPECT_RATIO_BUTTON') {
                  const root = getComposerRoot() || document;
                  const btns = Array.from(root.querySelectorAll('button, [role="button"]')).filter(
                    (el) =>
                      el.offsetParent !== null &&
                      !el.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, model-response, user-query')
                  );
                  const arBtn = btns.find((el) => {
                    const t = `${el.innerText || el.textContent || ''} ${el.getAttribute('aria-label') || ''}`
                      .replace(/\s+/g, ' ')
                      .trim();
                    return /\b(aspect\s*ratio|relaci[oó]n\s*de\s*aspecto|16\s*:\s*9|9\s*:\s*16|1\s*:\s*1|4\s*:\s*3|3\s*:\s*4)\b/i.test(t);
                  });
                  return arBtn ? triggerAngularElement(arBtn, false) : { found: false };
                }

                if (op === 'FIND_ASPECT_RATIO_OPTION_IN_OVERLAY') {
                  const wantVertical = argVal === '9:16';
                  const ratioRe = wantVertical
                    ? /\b(9\s*:\s*16|portrait|vertical)\b/i
                    : /\b(16\s*:\s*9|widescreen|landscape|horizontal)\b/i;
                  const item = findOverlayItemByText(ratioRe);
                  return item
                    ? { ...triggerAngularElement(item, false), alreadyChecked: isItemChecked(item) }
                    : { found: false };
                }

                const isLeafMenuOption = (el) => {
                  if (!el) return false;
                  const val = (el.getAttribute('value') || '').trim().toLowerCase();
                  if (val === 'thinking_level') return false;
                  if (el.querySelector('gem-menu-item, [role="menuitemradio"]')) return false;
                  return true;
                };

                if (op === 'READ_THINKING_OPTIONS') {
                  // Read ALL gem-menu-item / menuitemradio nodes in overlay (including collapsed Thinking level submenu items whose rect is 0x0)
                  const allMenuNodes = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-item'
                    )
                  );
                  const pool = allMenuNodes.length > 0 ? allMenuNodes : getOverlayMenuItems();
                  const leafPool = pool.filter(isLeafMenuOption);
                  const read = (re) => {
                    const it = leafPool.find((el) =>
                      re.test((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
                    );
                    return it ? isItemChecked(it) : null;
                  };
                  const qaItem = findQuickAnswersItem(pool);
                  const debugItems = pool
                    .slice(0, 12)
                    .map((el) => {
                      const rr = el.getBoundingClientRect();
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 45);
                      const val = el.getAttribute('value') || el.getAttribute('data-test-id') || '';
                      const ariaChk = el.getAttribute('aria-checked') || '';
                      return `${el.tagName.toLowerCase()}[v=${val},ac=${ariaChk},chk=${isItemChecked(el)},${Math.round(rr.width)}x${Math.round(rr.height)}]:${txt}`;
                    })
                    .join(' || ');
                  return {
                    rowCount: pool.length,
                    quickAnswers: qaItem ? isItemChecked(qaItem) : null,
                    quickAnswersText: qaItem
                      ? (qaItem.innerText || qaItem.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
                      : '',
                    debugItems,
                    carbon: read(/\b4\s*carbon\b|most\s+complex\s+work/i),
                    low: read(/^(?:[✓✔]\s*)?(?:low|bajo)\b/i),
                    medium: read(/^(?:[✓✔]\s*)?(?:medium|medio)\b/i),
                    high: read(/^(?:[✓✔]\s*)?(?:high|alto)\b/i),
                  };
                }

                if (op === 'SELECT_AUTO_MODEL_DOM') {
                  // The model picker's first entry, "Auto — Adapts to your needs" (or, with argVal 'NEON', the
                  // Neon model row): the row itself is clicked (no coordinates), and never when it is already the
                  // chosen one.
                  const rows = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu-item, .cdk-overlay-container gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"]'
                    )
                  ).filter((el) => {
                    if (!isLeafMenuOption(el)) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 10 && r.height > 10;
                  });
                  const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  const wantRowKey = String(argVal || '').toUpperCase();
                  const rowNameRe = wantRowKey === 'HELIUM' ? /\bhelium\b/i : /\bneon\b/i;
                  const rowStartRe =
                    wantRowKey === 'HELIUM'
                      ? /^(?:[✓✔]\s*)?(?:\d+(?:\.\d+)?\s*)?helium\b/i
                      : /^(?:[✓✔]\s*)?(?:\d+(?:\.\d+)?\s*)?neon\b/i;
                  // Gemini's rows read "Everyday help / Helium / New", "Deeper analysis / Neon" (12/18/2026): the
                  // description comes first and the model's name is a line of its own, so that line is looked for
                  // first (a description that names another model never picks the wrong row)
                  const nameOnlyRe = wantRowKey === 'HELIUM' ? /^helium$/i : /^neon$/i;
                  const hasNameLine = (el) =>
                    Array.from(el.querySelectorAll('*')).some(
                      (c) => c.children.length === 0 && nameOnlyRe.test((c.textContent || '').replace(/\s+/g, ' ').trim())
                    );
                  const autoRow =
                    wantRowKey === 'NEON' || wantRowKey === 'HELIUM'
                      ? rows.find(hasNameLine) ||
                        rows.find((el) => rowStartRe.test(txt(el))) ||
                        rows.find((el) => rowNameRe.test(txt(el)))
                      : rows.find((el) => /^(?:[✓✔]\s*)?auto(?:m[aá]tico)?\b/i.test(txt(el)));
                  if (!autoRow) return { found: false, items: rows.map((el) => txt(el).slice(0, 40)) };
                  if (isItemChecked(autoRow)) return { found: true, alreadyChecked: true };
                  try {
                    autoRow.click();
                  } catch {
                    return { found: false, items: ['clic falló'] };
                  }
                  return { found: true, clicked: true };
                }

                if (op === 'ENSURE_MODEL_MENU_EXPANDED_DOM') {
                  const sw = findComposerModePickerButton();
                  if (!sw) return { found: false, expanded: false, hidden: document.hidden };
                  // Wide desktop sets aria-expanded="false"|"true" explicitly (never confused by an open upload/tools
                  // menu). Narrow header (<gem-button>) omits aria-expanded altogether: consult isModeMenuOpen() only
                  // when aria-expanded is absent, and match strictly the model picker menu.
                  const expAttr = sw.getAttribute('aria-expanded');
                  const alreadyOpen = expAttr === 'true' || (expAttr === null && isModeMenuOpen());
                  if (!alreadyOpen) {
                    try {
                      sw.click();
                    } catch {}
                  }
                  const expAfter = sw.getAttribute('aria-expanded');
                  return { found: true, expanded: expAfter === 'true' || (expAfter === null && isModeMenuOpen()) };
                }

                if (op === 'EXPAND_THINKING_SUBMENU_DOM') {
                  const tl =
                    document.querySelector('.cdk-overlay-popover gem-menu-item[value="thinking_level"]') ||
                    Array.from(
                      document.querySelectorAll('.cdk-overlay-popover gem-menu-item, .cdk-overlay-container [role="menuitem"]')
                    ).find((el) =>
                      /thinking\s*level|nivel\s*de\s*pensamiento/i.test(
                        (el.innerText || el.textContent || '').replace(/\s+/g, ' ')
                      )
                    );
                  if (!tl) return { found: false };
                  const hasVisibleLevelChildren = Array.from(
                    document.querySelectorAll('.cdk-overlay-popover gem-menu-item[role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"]')
                  ).some((el) => {
                    if (!isLeafMenuOption(el)) return false;
                    const rr = el.getBoundingClientRect();
                    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                    return rr.width > 10 && rr.height > 10 && /^(?:[✓✔]\s*)?(?:low|medium|high|bajo|medio|alto)\b/i.test(t);
                  });
                  if (tl.getAttribute('aria-expanded') === 'true' || hasVisibleLevelChildren) {
                    return { found: true, expanded: true };
                  }
                  const r = tl.getBoundingClientRect();
                  const evOpts = {
                    bubbles: true,
                    cancelable: true,
                    clientX: Math.round(r.left + Math.max(12, r.width / 2)),
                    clientY: Math.round(r.top + Math.max(10, r.height / 2)),
                    view: window,
                  };
                  try {
                    tl.dispatchEvent(new PointerEvent('pointerenter', evOpts));
                    tl.dispatchEvent(new MouseEvent('mouseenter', evOpts));
                    tl.dispatchEvent(new MouseEvent('mouseover', evOpts));
                    if (tl.getAttribute('aria-expanded') !== 'true') {
                      tl.click();
                    }
                  } catch {}
                  return { found: true, expanded: tl.getAttribute('aria-expanded') === 'true' };
                }

                if (op === 'CLICK_CARBON4_DOM') {
                  const allItems = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"]'
                    )
                  ).filter(isLeafMenuOption);
                  const c4 =
                    allItems.find((el) => {
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                      return /\b4\s*carbon\b/i.test(txt) || (/carbon/i.test(txt) && /most\s+complex\s+work/i.test(txt));
                    }) ||
                    allItems.find((el) => {
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                      return /\b4\s*argon\b/i.test(txt);
                    });
                  if (!c4) return { clicked: false };
                  if (!isItemChecked(c4)) {
                    try {
                      c4.click();
                    } catch {}
                  }
                  return { clicked: true, alreadyChecked: isItemChecked(c4) };
                }

                if (op === 'CLICK_QUICK_ANSWERS_DOM') {
                  const allItems = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"]'
                    )
                  ).filter(isLeafMenuOption);
                  const pool = allItems.length > 0 ? allItems : getOverlayMenuItems();
                  const qaItem = findQuickAnswersItem(pool);
                  if (!qaItem) return { clicked: false };
                  const clickTarget =
                    qaItem.matches('button, [role="menuitemradio"], [role="menuitem"]')
                      ? qaItem
                      : qaItem.querySelector('button, [role="menuitemradio"], [role="menuitem"]') || qaItem;
                  const r = clickTarget.getBoundingClientRect();
                  const evOpts = {
                    bubbles: true,
                    cancelable: true,
                    clientX: Math.round(r.left + Math.max(4, r.width / 2)),
                    clientY: Math.round(r.top + Math.max(4, r.height / 2)),
                    view: window,
                  };
                  try {
                    clickTarget.dispatchEvent(new PointerEvent('pointerdown', evOpts));
                    clickTarget.dispatchEvent(new MouseEvent('mousedown', evOpts));
                    clickTarget.dispatchEvent(new PointerEvent('pointerup', evOpts));
                    clickTarget.dispatchEvent(new MouseEvent('mouseup', evOpts));
                    clickTarget.click();
                  } catch {}
                  return {
                    clicked: true,
                    alreadyChecked: isItemChecked(qaItem),
                    matchedText: (qaItem.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                  };
                }

                if (op === 'CLICK_THINKING_OPTION_DOM') {
                  const wantOpt = String(argVal || '').trim().toUpperCase();
                  const wantHighOpt = wantOpt === 'HIGH';
                  const wantMediumOpt = wantOpt === 'MEDIUM';
                  const allItems = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-popover gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"]'
                    )
                  ).filter(isLeafMenuOption);
                  const optEl = wantHighOpt
                    ? allItems.find((el) => {
                        const val = (el.getAttribute('value') || '').trim().toLowerCase();
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          val === 'high' ||
                          (/\bhigh\b/i.test(txt) && /extra\s+thorough/i.test(txt)) ||
                          (/^(?:[✓✔]\s*)?(?:high|alto)\b/i.test(txt) &&
                            !/thinking\s*level|nivel\s*de\s*pensamiento|low|medium|pro|flash|argon|carbon/i.test(txt))
                        );
                      })
                    : wantMediumOpt
                    ? allItems.find((el) => {
                        const val = (el.getAttribute('value') || '').trim().toLowerCase();
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          val === 'medium' ||
                          (/\bmedium\b/i.test(txt) && /balanced\s+depth/i.test(txt)) ||
                          (/^(?:[✓✔]\s*)?(?:medium|medio)\b/i.test(txt) &&
                            !/thinking\s*level|nivel\s*de\s*pensamiento|low|high|pro|flash|argon|carbon/i.test(txt))
                        );
                      })
                    : allItems.find((el) => {
                        const val = (el.getAttribute('value') || '').trim().toLowerCase();
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          val === 'low' ||
                          (/\blow\b/i.test(txt) && /(?:fast|quick)\s+and\s+efficient/i.test(txt)) ||
                          (/^(?:[✓✔]\s*)?(?:low|bajo)\b/i.test(txt) &&
                            !/thinking\s*level|nivel\s*de\s*pensamiento|high|medium|pro|flash|argon|carbon/i.test(txt))
                        );
                      });
                  if (!optEl) return { clicked: false };
                  if (!isItemChecked(optEl)) {
                    try {
                      optEl.click();
                    } catch {}
                    return { clicked: true, alreadyChecked: false };
                  }
                  return { clicked: true, alreadyChecked: true };
                }

                if (op === 'OPEN_TOOLS_OR_PLUS_DOM') {
                  const root = getComposerRoot() || document;
                  const directToolBtn = Array.from(
                    root.querySelectorAll(
                      'toolbox-drawer button, button.toolbox-drawer-button, button[aria-label*="Tools" i], button[aria-label*="Herramientas" i], button[aria-label*="Upload & tools" i], button[aria-label*="Subir y herramientas" i], button[aria-label*="Add" i][aria-haspopup], button[aria-label*="Añadir" i][aria-haspopup]'
                    )
                  ).find(
                    (b) =>
                      b.offsetParent !== null &&
                      !b.closest('bard-sidenav, side-navigation, [role="navigation"], model-response, user-query')
                  );
                  if (!directToolBtn) return { clicked: false };
                  try {
                    const r = directToolBtn.getBoundingClientRect();
                    const ev = {
                      bubbles: true,
                      cancelable: true,
                      clientX: Math.round(r.left + r.width / 2),
                      clientY: Math.round(r.top + r.height / 2),
                      view: window,
                    };
                    directToolBtn.dispatchEvent(new PointerEvent('pointerdown', ev));
                    directToolBtn.dispatchEvent(new MouseEvent('mousedown', ev));
                    directToolBtn.dispatchEvent(new PointerEvent('pointerup', ev));
                    directToolBtn.dispatchEvent(new MouseEvent('mouseup', ev));
                    directToolBtn.click();
                    return { clicked: true };
                  } catch {
                    return { clicked: false };
                  }
                }

                if (op === 'CLICK_CREATE_IMAGE_DOM') {
                  const candidates = Array.from(
                    document.querySelectorAll(
                      '.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="option"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container mat-list-item, toolbox-drawer button, .input-area-container button'
                    )
                  ).filter(
                    (el) =>
                      el.offsetParent !== null &&
                      !el.closest('bard-sidenav, side-navigation, model-response, user-query')
                  );
                  const target = candidates.find((el) => {
                    const txt = `${el.innerText || el.textContent || ''} ${el.getAttribute('aria-label') || ''}`
                      .replace(/\s+/g, ' ')
                      .trim();
                    return (
                      /\b(create\s*images?|crear\s*im[aá]gen(?:es)?|generate\s*images?|generar\s*im[aá]gen(?:es)?|imagen\s*3|imagen)\b/i.test(
                        txt
                      ) && !/\b(deselect|remove|quitar|desactivar|deseleccionar)\b/i.test(txt)
                    );
                  });
                  if (!target) return { clicked: false };
                  if (isItemChecked(target)) return { clicked: true, alreadyChecked: true };
                  try {
                    const r = target.getBoundingClientRect();
                    const ev = {
                      bubbles: true,
                      cancelable: true,
                      clientX: Math.round(r.left + r.width / 2),
                      clientY: Math.round(r.top + r.height / 2),
                      view: window,
                    };
                    target.dispatchEvent(new PointerEvent('pointerdown', ev));
                    target.dispatchEvent(new MouseEvent('mousedown', ev));
                    target.dispatchEvent(new PointerEvent('pointerup', ev));
                    target.dispatchEvent(new MouseEvent('mouseup', ev));
                    target.click();
                    return { clicked: true };
                  } catch {
                    return { clicked: false };
                  }
                }

                if (op === 'FIND_AND_OPEN_PLUS_MENU') {
                  // Verified live: the composer "+" is button[aria-label="Upload & tools"] inside .input-area
                  const exactPlus = Array.from(
                    document.querySelectorAll(
                      'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], button[aria-label*="Subir y herramientas" i], button[aria-label*="herramientas" i][aria-haspopup]'
                    )
                  ).find((b) => {
                    const r = b.getBoundingClientRect();
                    return r.width > 4 && r.height > 4 && !b.closest('bard-sidenav, side-navigation, [role="navigation"], .cdk-overlay-container, .cdk-overlay-popover');
                  });
                  if (exactPlus) return triggerAngularElement(exactPlus, false);
                  const inputEl = document.querySelector(
                    'rich-textarea div.ql-editor, div[contenteditable="true"][role="textbox"], rich-textarea'
                  );
                  const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
                  const allBtns = Array.from(
                    document.querySelectorAll('button, [role="button"]')
                  ).filter(
                    (el) =>
                      el &&
                      el.offsetParent !== null &&
                      !el.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation, [role="navigation"]')
                  );

                  let plusBtn = null;
                  if (inputRect) {
                    const leftBtns = allBtns
                      .filter((el) => {
                        const r = el.getBoundingClientRect();
                        const vert =
                          r.bottom >= inputRect.top - 70 && r.top <= inputRect.bottom + 90;
                        const left = r.left <= inputRect.left + 110;
                        return vert && left && r.width >= 18 && r.width <= 95;
                      })
                      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

                    plusBtn =
                      leftBtns.find((el) => {
                        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                        const tip = (
                          el.getAttribute('mattooltip') ||
                          el.getAttribute('title') ||
                          ''
                        ).toLowerCase();
                        const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
                        return (
                          aria.includes('add') ||
                          aria.includes('más') ||
                          aria.includes('more') ||
                          aria.includes('upload') ||
                          aria.includes('tools') ||
                          aria.includes('herramientas') ||
                          aria.includes('open') ||
                          tip.includes('add') ||
                          txt === '+' ||
                          txt === 'add'
                        );
                      }) || leftBtns[0];
                  }

                  if (!plusBtn) {
                    plusBtn = allBtns.find((el) => {
                      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                      return (
                        aria.includes('add files') ||
                        aria.includes('upload') ||
                        aria.includes('more tools') ||
                        aria.includes('add to prompt')
                      );
                    });
                  }

                  return plusBtn ? triggerAngularElement(plusBtn, false) : { found: false };
                }

                if (op === 'FIND_MORE_TOOLS_IN_OVERLAY') {
                  const directDeep = findOverlayItemByText(DR_RE);
                  if (directDeep) {
                    return {
                      directDeepResearch: true,
                      ...triggerAngularElement(directDeep, false),
                    };
                  }
                  const moreTools = findOverlayItemByText(/\b(more\s+tools|m[aá]s\s+herramientas|tools|herramientas)\b/i);
                  return moreTools
                    ? {
                        directDeepResearch: false,
                        ...triggerAngularElement(moreTools, true),
                      }
                    : {
                        found: false,
                        items: getOverlayMenuItems().map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)),
                      };
                }

                if (op === 'EXPAND_MORE_TOOLS_DOM') {
                  // Gemini (Nov 2026) opens the "More tools" submenu as soon as the pointer enters the row, and a
                  // click on the row while it is open CLOSES it again. So the submenu is opened by its own state:
                  // pointer-enter first; a click only when it still reports itself collapsed.
                  const row = findOverlayItemByText(/\b(more\s+tools|m[aá]s\s+herramientas)\b/i);
                  if (!row) return { found: false };
                  const expanded = row.getAttribute('aria-expanded') === 'true';
                  if (expanded) return { found: true, expanded: true, did: 'none' };
                  try {
                    if (argVal === 'CLICK') {
                      row.click();
                      return { found: true, expanded: false, did: 'click' };
                    }
                    // mouseenter does not bubble: it has to be dispatched on the row itself
                    row.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }));
                    row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
                    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                  } catch {}
                  return { found: true, expanded: false, did: 'enter' };
                }

                if (op === 'DESELECT_OTHER_TOOLS_DOM') {
                  // A tool left active in the composer by mistake ("Guided learning", "Images"…) replaces Deep
                  // research: take every active tool other than Deep research off before choosing it.
                  const offBtns = Array.from(document.querySelectorAll('button')).filter((b) => {
                    const a = (b.getAttribute('aria-label') || '').trim();
                    const r = b.getBoundingClientRect();
                    return (
                      r.width > 4 &&
                      r.height > 4 &&
                      /^(deselect|deseleccionar|quitar|desactivar)\b/i.test(a) &&
                      !DR_RE.test(a) &&
                      !(argVal === 'KEEP_IMAGES' && /\b(images?|im[aá]gen(?:es)?)\b/i.test(a)) &&
                      !(argVal === 'KEEP_VIDEOS' && /\b(videos?|v[ií]deos?)\b/i.test(a)) &&
                      !b.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation, model-response, user-query')
                    );
                  });
                  const names = [];
                  for (const b of offBtns) {
                    names.push((b.getAttribute('aria-label') || '').slice(0, 40));
                    try {
                      b.click();
                    } catch {}
                  }
                  return { count: offBtns.length, names };
                }

                if (op === 'ACTIVATE_DEEP_RESEARCH_DOM') {
                  // Last step of the route that needs no mouse coordinates: click the "Deep research" row itself
                  // (never when it is already checked: that would turn it off).
                  const row = findOverlayItemByText(DR_RE);
                  if (!row) return { found: false };
                  if (isItemChecked(row)) return { found: true, alreadyChecked: true };
                  try {
                    row.click();
                  } catch {
                    return { found: false };
                  }
                  return { found: true, clicked: true };
                }

                if (op === 'FIND_DEEP_RESEARCH_IN_OVERLAY') {
                  const deepItem = findOverlayItemByText(DR_RE);
                  return deepItem
                    ? { ...triggerAngularElement(deepItem, false), alreadyChecked: isItemChecked(deepItem) }
                    : {
                        found: false,
                        items: getOverlayMenuItems().map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)),
                      };
                }

                if (op === 'FIND_DR_SUGGESTION_BUTTON') {
                  const btn = findDeepResearchSuggestionButton();
                  return btn ? triggerAngularElement(btn, false) : { found: false };
                }

                if (op === 'DUMP_COMPOSER') {
                  return { dump: dumpComposerState() };
                }

                if (op === 'FIND_AND_OPEN_MODEL_SWITCHER') {
                  const switcherBtn = findComposerModePickerButton();
                  if (!switcherBtn) return { found: false };
                  const label = readModePickerLabel(switcherBtn);
                  const isAlreadyCarbon = /\bcarbon\b/i.test(label) && !/\bargon|pro|flash|quick\s*answers?\b/i.test(label);
                  const isAlreadyQuickAnswers =
                    /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|flash)\b/i.test(label) &&
                    !/\b(carbon|argon|pro|high|alto|medium|medio|low|bajo)\b/i.test(label);
                  return {
                    ...triggerAngularElement(switcherBtn, false),
                    isAlreadyCarbon,
                    isAlreadyQuickAnswers,
                    label,
                  };
                }

                if (op === 'FIND_QUICK_ANSWERS_IN_OVERLAY') {
                  const items = getOverlayMenuItems();
                  const qaItem = findQuickAnswersItem(items);
                  return qaItem
                    ? {
                        ...triggerAngularElement(qaItem, false),
                        alreadyChecked: isItemChecked(qaItem),
                        matchedText: (qaItem.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                      }
                    : {
                        found: false,
                        items: items.map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 50)),
                      };
                }

                if (op === 'FIND_CARBON4_IN_OVERLAY') {
                  const items = getOverlayMenuItems();
                  const carbon4 =
                    items.find((el) => {
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                      return (
                        /\b4\s*carbon\b/i.test(txt) ||
                        (/carbon/i.test(txt) && /most\s+complex\s+work/i.test(txt))
                      );
                    }) ||
                    items.find((el) => {
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                      return /\bcarbon\b/i.test(txt) && !/thinking\s*level/i.test(txt);
                    }) ||
                    items.find((el) => {
                      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                      return /\b4\s*argon\b/i.test(txt) || (/\bargon\b/i.test(txt) && !/thinking\s*level/i.test(txt));
                    });
                  return carbon4
                    ? { ...triggerAngularElement(carbon4, false), matchedText: (carbon4.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40) }
                    : { found: false };
                }

                if (op === 'FIND_THINKING_LEVEL_IN_OVERLAY') {
                  const items = getOverlayMenuItems();
                  const thinkingItem = items.find((el) =>
                    /thinking\s*level|nivel\s*de\s*pensamiento/i.test(
                      (el.innerText || el.textContent || '').replace(/\s+/g, ' ')
                    )
                  );
                  return thinkingItem ? triggerAngularElement(thinkingItem, true) : { found: false };
                }

                if (op === 'FIND_THINKING_OPTION_IN_OVERLAY') {
                  const items = getOverlayMenuItems().filter(isLeafMenuOption);
                  const wantHigh = argVal === 'HIGH';
                  const option = wantHigh
                    ? items.find((el) => {
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          (/\bhigh\b/i.test(txt) && /extra\s+thorough/i.test(txt)) ||
                          /^(?:✓\s*)?(?:high|alto)(?:\s+extra\s+thorough)?$/i.test(txt)
                        );
                      }) ||
                      items.find((el) => {
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          /\b(high|alto|extra\s+thorough)\b/i.test(txt) &&
                          !/thinking\s*level|low|medium|pro|flash|argon|carbon/i.test(txt)
                        );
                      })
                    : items.find((el) => {
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          (/\blow\b/i.test(txt) && /(?:fast|quick)\s+and\s+efficient/i.test(txt)) ||
                          /^(?:✓\s*)?(?:low|bajo)(?:\s+(?:fast|quick)\s+and\s+efficient)?$/i.test(txt)
                        );
                      }) ||
                      items.find((el) => {
                        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                        return (
                          /\b(low|bajo|(?:fast|quick)\s+and\s+efficient)\b/i.test(txt) &&
                          !/thinking\s*level|high|medium|pro|flash|argon|carbon/i.test(txt)
                        );
                      });
                  return option
                    ? { ...triggerAngularElement(option, false), alreadyChecked: isItemChecked(option) }
                    : { found: false, items: items.map((i) => (i.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40)) };
                }

                return { found: false };
              },
            })
            .catch(() => []);
          return (res && res[0] && res[0].result) || { found: false };
        };

        const pressEscape = async () => {
          if (!debuggerAttached || cdpInputOccluded) return;
          const base = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
          const okEsc = await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
          if (!okEsc) {
            cdpInputOccluded = true;
            return;
          }
          await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        };

        const closeMenus = async () => {
          for (let i = 0; i < 3; i++) {
            const open = await runMainStep('COUNT_OPEN_MENUS');
            if (!open || !open.count) return;
            await pressEscape();
            await sleep(120);
            await runMainStep('CLOSE_MENUS');
            await sleep(160);
          }
        };

        // Poll a locator step until it is found (menus animate in ~150-250ms)
        const waitFound = async (op, arg = '', tries = 8, delay = 140) => {
          let res = null;
          for (let i = 0; i < tries; i++) {
            res = await runMainStep(op, arg);
            if (res && res.found) return res;
            await sleep(delay);
          }
          return res || { found: false };
        };

        const openModelMenu = async () => {
          const sw = await runMainStep('FIND_AND_OPEN_MODEL_SWITCHER');
          if (!sw || !sw.found) return null;
          await hardwareHoverAndClick(sw.x, sw.y);
          await sleep(180);
          await runMainStep('ENSURE_MODEL_MENU_EXPANDED_DOM');
          await sleep(160);
          if (wantQuickAnswers) {
            return { sw, thinkingFound: false, th: { found: false } };
          }
          const directOpt = await runMainStep('FIND_THINKING_OPTION_IN_OVERLAY', targetLevel);
          if (directOpt && directOpt.found) {
            return { sw, thinkingFound: false, th: { found: false }, directOpt };
          }
          const th = await waitFound('FIND_THINKING_LEVEL_IN_OVERLAY', '', 4, 130);
          return { sw, thinkingFound: Boolean(th && th.found), th };
        };

        const openThinkingSubmenu = async (th, directOpt) => {
          if (directOpt && directOpt.found) return directOpt;
          let opt = await waitFound('FIND_THINKING_OPTION_IN_OVERLAY', targetLevel, 2, 100);
          if (opt.found) return opt;
          if (th && th.found) {
            await hardwareHoverOnly(th.x, th.y);
            opt = await waitFound('FIND_THINKING_OPTION_IN_OVERLAY', targetLevel, 3, 120);
            if (!opt.found) {
              await hardwareHoverAndClick(th.x, th.y);
              opt = await waitFound('FIND_THINKING_OPTION_IN_OVERLAY', targetLevel, 3, 120);
            }
          }
          if (!opt.found) {
            await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
            await sleep(220);
            opt = await waitFound('FIND_THINKING_OPTION_IN_OVERLAY', targetLevel, 4, 120);
          }
          return opt;
        };

        // --- PART 1: MODEL SELECTION ("Quick answers" OR "4 Carbon" + "Thinking level") ---
        let thinkingOk = false;
        let thinkingVerified = false;
        let verifiedModelLabel = '';
        let levelOk = false; // Thinking level confirmed inside the model menu (or the menu has none)
        let levelFound = false;
        let levelLabel = '';
        let levelBefore = '';
        let levelChanged = false;
        const canonicalTargetLabel = wantQuickAnswers
          ? 'Quick answers'
          : targetLevel === 'HIGH'
            ? '4 Carbon · High'
            : '4 Carbon · Low';
        const isQuickAnswersPillLabel = (lbl) =>
          /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|flash)\b/i.test(lbl) &&
          !/\b(carbon|argon|pro|high|alto|medium|medio|low|bajo)\b/i.test(lbl);
        const modeMatchesTarget = async () => {
          const ml = await runMainStep('READ_MODE_LABEL');
          const label = String((ml && ml.label) || '');
          const matched = wantQuickAnswers
            ? isQuickAnswersPillLabel(label)
            : (targetLevel === 'HIGH' ? /\bcarbon\b[^,]*\bhigh\b/i : /\bcarbon\b[^,]*\blow\b/i).test(label);
          if (matched) {
            verifiedModelLabel = canonicalTargetLabel;
            return true;
          }
          return false;
        };
        if (await modeMatchesTarget()) {
          thinkingOk = true;
          thinkingVerified = true;
        }
        if (wantAuto) {
          const modelName = wantNeon ? (wantModelKey === 'HELIUM' ? 'Helium' : 'Neon') : 'Auto';
          const isAutoModeLabel = (lbl) =>
            wantNeon
              ? wantModelKey === 'HELIUM'
                ? /\bhelium\b/i.test(lbl) && !/\b(carbon|neon|hydrogen|argon)\b/i.test(lbl)
                : /\bneon\b/i.test(lbl) && !/\b(carbon|helium|hydrogen|argon)\b/i.test(lbl)
              : /\bauto(?:m[aá]tico)?\b/i.test(lbl) && !/\b(carbon|neon|helium|hydrogen|argon)\b/i.test(lbl);
          const autoIsSelected = async () => {
            const ml = await runMainStep('READ_MODE_LABEL');
            return isAutoModeLabel(String((ml && ml.label) || ''));
          };
          let autoOk = await autoIsSelected();
          for (let attempt = 1; attempt <= 3 && !autoOk; attempt++) {
            await closeMenus();
            const opened = await runMainStep('ENSURE_MODEL_MENU_EXPANDED_DOM');
            if (!opened || opened.found === false) {
              diag.push(
                `A${attempt}: la página de Gemini no muestra el selector de modelo${
                  opened && opened.hidden ? ' (pestaña oculta sin dibujar)' : ''
                }`
              );
              await sleep(900);
              continue;
            }
            await sleep(380);
            let sel = await runMainStep('SELECT_AUTO_MODEL_DOM', wantNeon ? wantModelKey : '');
            if (!sel?.found) {
              await sleep(350);
              sel = await runMainStep('SELECT_AUTO_MODEL_DOM', wantNeon ? wantModelKey : '');
            }
            if (!sel?.found) diag.push(`A${attempt}: "${modelName}" no apareció en el menú [${(sel?.items || []).join(' | ')}]`);
            await sleep(420);
            await closeMenus();
            autoOk = await autoIsSelected();
            if (!autoOk && sel?.found) diag.push(`A${attempt}: se pulsó "${modelName}" pero el selector no lo muestra`);
          }
          thinkingOk = autoOk;
          thinkingVerified = autoOk;
          verifiedModelLabel = autoOk ? modelName : '';

          // Thinking level: the model picker keeps its own "Thinking level" (Low / Medium / High) and resets to Low
          // in every new tab, so it is always read, set to targetLevel (High by default since 12/20/2026; Medium on
          // fallback), and re-read before answering.
          if (autoOk && !wantQuickAnswers) {
            const wantLevelKey = targetLevel === 'HIGH' ? 'high' : targetLevel === 'MEDIUM' ? 'medium' : 'low';
            const wantLevelName = targetLevel === 'HIGH' ? 'High' : targetLevel === 'MEDIUM' ? 'Medium' : 'Low';
            const currentLevelName = (st) =>
              st ? (st.low === true ? 'Low' : st.medium === true ? 'Medium' : st.high === true ? 'High' : '') : '';
            const hasLevelRows = (st) => Boolean(st && (st.low !== null || st.medium !== null || st.high !== null));
            // The menu draws late on a busy page (once its rows were not there yet after a whole second), so
            // its rows are waited for, reopening the menu and its "Thinking level" part on the way.
            const readLevels = async () => {
              await closeMenus();
              const opened = await runMainStep('ENSURE_MODEL_MENU_EXPANDED_DOM');
              if (!opened || opened.found === false) return null;
              let st = null;
              for (let i = 0; i < 10; i++) {
                await sleep(380);
                st = await runMainStep('READ_THINKING_OPTIONS');
                if (hasLevelRows(st)) return st;
                if (i === 0 || i === 3 || i === 7) {
                  await runMainStep('ENSURE_MODEL_MENU_EXPANDED_DOM');
                  await sleep(200);
                  await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
                }
              }
              return st || { rowCount: 0, low: null, medium: null, high: null };
            };
            // What the pill itself says: "Neon" alone on Low, "Neon Medium" / "Neon High" on the others
            const readPillLevel = async () => {
              const ml = await runMainStep('READ_MODE_LABEL');
              const label = String((ml && ml.label) || '');
              if (!label) return null;
              return /\b(high|alto)\b/i.test(label) ? 'High' : /\b(medium|medio)\b/i.test(label) ? 'Medium' : 'Low';
            };
            for (let attempt = 1; attempt <= 3 && !levelOk; attempt++) {
              let st = await readLevels();
              if (!st) {
                diag.push(`N${attempt}: no se pudo abrir el menú de modelos para leer el nivel`);
                await sleep(700);
                continue;
              }
              if (!hasLevelRows(st)) {
                if (attempt < 3) {
                  await sleep(600);
                  continue;
                }
                // Three tries without the Low / Medium / High rows. The pill decides: it names the level
                // whenever it is not Low. A pill that names another level is not confirmed.
                await closeMenus();
                const pillLevel = await readPillLevel();
                levelFound = false;
                if (pillLevel === wantLevelName) {
                  levelOk = true;
                  levelLabel = wantLevelName;
                  diag.push(
                    Number(st.rowCount) >= 3
                      ? 'el menú de modelos no muestra "Thinking level"; nivel leído del selector'
                      : 'el menú de modelos no se dejó leer; nivel leído del selector'
                  );
                } else {
                  diag.push(
                    `N${attempt}: no se pudo leer el nivel en el menú y el selector ${
                      pillLevel ? `dice "${pillLevel}"` : 'no se pudo leer'
                    } [filas: ${Number(st.rowCount) || 0}]`
                  );
                }
                break;
              }
              levelFound = true;
              levelBefore = levelBefore || currentLevelName(st);
              if (st[wantLevelKey] === true) {
                levelOk = true;
                levelLabel = wantLevelName;
                break;
              }
              await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
              await sleep(300);
              await runMainStep('CLICK_THINKING_OPTION_DOM', targetLevel === 'HIGH' ? 'HIGH' : targetLevel === 'MEDIUM' ? 'MEDIUM' : 'LOW');
              await sleep(420);
              st = await readLevels();
              if (st && st[wantLevelKey] === true) {
                levelOk = true;
                levelLabel = wantLevelName;
                levelChanged = true;
                break;
              }
              diag.push(
                `N${attempt}: el nivel quedó en "${currentLevelName(st) || 'desconocido'}" en vez de ${wantLevelName}`
              );
            }
            await closeMenus();
            // Changing the level must not have moved the model
            if (levelChanged && !(await autoIsSelected())) {
              thinkingOk = false;
              thinkingVerified = false;
              verifiedModelLabel = '';
              diag.push(`"${modelName}" dejó de estar seleccionado al cambiar el nivel`);
            }
            if (thinkingOk && levelOk && levelLabel) verifiedModelLabel = `${modelName} · ${levelLabel}`;
          }
        }
        for (let attempt = 1; attempt <= 3 && !thinkingOk && !wantAuto; attempt++) {
          await closeMenus();
          let menu = await openModelMenu();
          if (!menu) {
            diag.push(`T${attempt}: switcher no encontrado`);
            await sleep(350);
            continue;
          }

          if (wantQuickAnswers) {
            const qaOpt = await waitFound('FIND_QUICK_ANSWERS_IN_OVERLAY', '', 5, 130);
            if (qaOpt.found) {
              await hardwareHoverAndClick(qaOpt.x, qaOpt.y);
              await sleep(320);
            } else {
              diag.push(`T${attempt}: Quick answers no apareció en menú [${(qaOpt.items || []).join(' | ')}]`);
            }
            if (await modeMatchesTarget()) {
              thinkingOk = true;
              thinkingVerified = true;
              break;
            }
            const domQaClick = await runMainStep('CLICK_QUICK_ANSWERS_DOM');
            await sleep(320);
            await closeMenus();
            if (await modeMatchesTarget()) {
              thinkingOk = true;
              thinkingVerified = true;
              break;
            }
            const vMenuQa = await openModelMenu();
            if (vMenuQa) {
              const afterQa = await runMainStep('READ_THINKING_OPTIONS');
              if (afterQa?.quickAnswers === true && afterQa?.carbon !== true) {
                thinkingOk = true;
                thinkingVerified = true;
                verifiedModelLabel = canonicalTargetLabel;
                break;
              }
              diag.push(
                `T${attempt}: verificación Quick answers falló (quickAnswers=${afterQa?.quickAnswers}, qaText="${afterQa?.quickAnswersText || qaOpt?.matchedText || domQaClick?.matchedText || ''}", carbon=${afterQa?.carbon}, label=${vMenuQa.sw?.label || ''}, items=${afterQa?.debugItems || ''})`
              );
            }
            continue;
          }

          // Check current checked state directly inside gem-menu-item nodes
          const preState = await runMainStep('READ_THINKING_OPTIONS');
          const preWant = targetLevel === 'HIGH' ? preState?.high : preState?.low;
          const isCarbonActive = preState?.carbon === true || (preState?.carbon === null && Boolean(menu.sw.isAlreadyCarbon));
          if (isCarbonActive && preWant === true) {
            thinkingOk = true;
            thinkingVerified = true;
            verifiedModelLabel = canonicalTargetLabel;
            break;
          }

          if (!isCarbonActive) {
            const c4 = await waitFound('FIND_CARBON4_IN_OVERLAY', '', 5, 130);
            if (c4.found) {
              await hardwareHoverAndClick(c4.x, c4.y);
              await sleep(260);
            }
            await runMainStep('CLICK_CARBON4_DOM');
            await sleep(320);
            await closeMenus();
            menu = await openModelMenu();
            if (!menu) continue;
            const afterCarbonState = await runMainStep('READ_THINKING_OPTIONS');
            const afterCarbonWant = targetLevel === 'HIGH' ? afterCarbonState?.high : afterCarbonState?.low;
            if (afterCarbonWant === true) {
              thinkingOk = true;
              thinkingVerified = true;
              verifiedModelLabel = canonicalTargetLabel;
              break;
            }
          }

          const opt = await openThinkingSubmenu(menu.th, menu.directOpt);
          if (opt && opt.found) {
            if (!opt.alreadyChecked) {
              await hardwareHoverAndClick(opt.x, opt.y);
              await sleep(280);
            }
          } else {
            await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
            await sleep(200);
          }
          // Unfocused window safeguard: if menu is still open and option wasn't toggled by CDP mouse event, click in MAIN world
          await runMainStep('CLICK_THINKING_OPTION_DOM', targetLevel);
          await sleep(320);

          await closeMenus();
          if (await modeMatchesTarget()) {
            thinkingOk = true;
            thinkingVerified = true;
            break;
          }

          // Strict DOM verification: reopen menu and verify aria-checked="true" on 4 Carbon + target Thinking level
          const vMenu = await openModelMenu();
          if (vMenu) {
            let state = await runMainStep('READ_THINKING_OPTIONS');
            let want = targetLevel === 'HIGH' ? state?.high : state?.low;
            if (want === null && vMenu.thinkingFound) {
              await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
              await sleep(200);
              state = await runMainStep('READ_THINKING_OPTIONS');
              want = targetLevel === 'HIGH' ? state?.high : state?.low;
            }
            if (want !== true) {
              await runMainStep('EXPAND_THINKING_SUBMENU_DOM');
              await sleep(180);
              await runMainStep('CLICK_THINKING_OPTION_DOM', targetLevel);
              await sleep(280);
              await closeMenus();
              const vMenu2 = await openModelMenu();
              if (vMenu2) {
                state = await runMainStep('READ_THINKING_OPTIONS');
                want = targetLevel === 'HIGH' ? state?.high : state?.low;
              }
            }
            const carbonConfirmed = state?.carbon !== false;
            if (want === true && carbonConfirmed) {
              thinkingOk = true;
              thinkingVerified = true;
              verifiedModelLabel = canonicalTargetLabel;
            } else if (want === null && carbonConfirmed && state?.high !== true && state?.low !== true && state?.medium !== true) {
              thinkingOk = true;
              verifiedModelLabel = canonicalTargetLabel;
            } else {
              diag.push(`T${attempt}: verificación falló (carbon=${state?.carbon}, low=${state?.low}, medium=${state?.medium}, high=${state?.high})`);
            }
          }
        }
        await closeMenus();
        if (thinkingOk && verifiedModelLabel) {
          verifiedExternalGeminiModels.set(geminiTabId, verifiedModelLabel);
        }

        // Before every order: any tool left active in the composer that this order did not ask for ("Guided
        // learning", "Canvas", "Create video"…) is taken off. Gemini keeps the last tool selected, even in a new
        // chat, and a script or prompt order sent with it comes back as something else. Deep research and
        // Create image keep their own on/off handling below.
        try {
          const strayTools = await runMainStep(
            'DESELECT_OTHER_TOOLS_DOM',
            enableCreateImage ? 'KEEP_IMAGES' : enableCreateVideo ? 'KEEP_VIDEOS' : ''
          );
          if (strayTools?.count) {
            diag.push(`Herramientas ajenas quitadas: ${strayTools.names.join(', ')}`);
            await sleep(450);
          }
        } catch {}

        // --- PART 2: DEEP RESEARCH (+ -> More tools -> Deep research) with verification ---
        let deepResearchOk = false;
        const initialChip = await runMainStep('CHECK_DEEP_RESEARCH_CHIP');
        if (!enableDeepResearch) {
          if (initialChip?.active && initialChip.x) {
            await hardwareHoverAndClick(initialChip.x, initialChip.y);
            await sleep(350);
          }
          const after = await runMainStep('CHECK_DEEP_RESEARCH_CHIP');
          deepResearchOk = !after?.active;
        } else if (initialChip?.active) {
          deepResearchOk = true;
        } else {
          const waitChipActive = async (rounds = 10) => {
            for (let i = 0; i < rounds; i++) {
              await sleep(180);
              const chk = await runMainStep('CHECK_DEEP_RESEARCH_CHIP');
              if (chk?.active) return true;
            }
            return false;
          };
          let clickedOnce = false;
          for (let attempt = 1; attempt <= 3 && !deepResearchOk; attempt++) {
            await closeMenus();
            const others = await runMainStep('DESELECT_OTHER_TOOLS_DOM');
            if (others?.count) {
              diag.push(`D${attempt}: se quitó ${others.names.join(', ')}`);
              await sleep(450);
            }
            const plusInfo = await runMainStep('FIND_AND_OPEN_PLUS_MENU');
            let deepInfo = null;
            if (!plusInfo?.found) {
              diag.push(`D${attempt}: botón "+" no encontrado`);
            } else {
              await hardwareHoverAndClick(plusInfo.x, plusInfo.y);
              const moreTools = await waitFound('FIND_MORE_TOOLS_IN_OVERLAY', '', 8, 140);
              if (!moreTools.found) {
                diag.push(`D${attempt}: menú "+" sin "More tools" [${(moreTools.items || []).join(' | ')}]`);
              } else if (moreTools.directDeepResearch) {
                deepInfo = moreTools;
              } else {
                await hardwareHoverOnly(moreTools.x, moreTools.y);
                deepInfo = await waitFound('FIND_DEEP_RESEARCH_IN_OVERLAY', '', 6, 140);
                // The submenu opens on pointer-enter and a click on an open "More tools" closes it, so it is
                // never clicked blindly: it is opened by its own state (enter first, click only if collapsed).
                for (const how of ['ENTER', 'CLICK']) {
                  if (deepInfo.found) break;
                  const exp = await runMainStep('EXPAND_MORE_TOOLS_DOM', how);
                  if (!exp?.found) break;
                  deepInfo = await waitFound('FIND_DEEP_RESEARCH_IN_OVERLAY', '', 6, 150);
                }
                if (!deepInfo.found) {
                  diag.push(`D${attempt}: "Deep research" no apareció en submenú [${(deepInfo.items || []).join(' | ')}]`);
                  deepInfo = null;
                }
              }
            }

            if (deepInfo && deepInfo.found) {
              if (deepInfo.alreadyChecked) {
                // Item is already selected: do NOT click again (that would turn it OFF)
                deepResearchOk = true;
                break;
              }
              if (clickedOnce) {
                // A previous click may have worked but the chip wasn't detectable: avoid toggling it back off
                diag.push(`D${attempt}: reintento tras clic previo`);
              }
              // The row itself is clicked, never its coordinates: the submenu is still moving into place when
              // it is measured, and a click by coordinates landed on the row below ("Guided learning").
              const domAct = await runMainStep('ACTIVATE_DEEP_RESEARCH_DOM');
              clickedOnce = true;
              if (domAct?.found && (domAct.alreadyChecked || (await waitChipActive(10)))) {
                deepResearchOk = true;
                break;
              }
              diag.push(`D${attempt}: fila "Deep research" pulsada pero no quedó activo`);
              continue;
            }

            // Route 3: the "Deep Research" suggestion button shown next to the composer
            await closeMenus();
            const sugg = await runMainStep('FIND_DR_SUGGESTION_BUTTON');
            if (sugg?.found) {
              await hardwareHoverAndClick(sugg.x, sugg.y);
              clickedOnce = true;
              if (await waitChipActive(10)) {
                deepResearchOk = true;
                diag.push(`D${attempt}: activado con el botón sugerido "Deep Research"`);
                break;
              }
              diag.push(`D${attempt}: botón sugerido pulsado pero sin confirmación`);
            }
          }
          if (!deepResearchOk) {
            const dump = await runMainStep('DUMP_COMPOSER');
            if (dump?.dump) diag.push(`Estado: ${dump.dump}`);
          }
        }

        await closeMenus();

        // --- PART 2b: CREATE VIDEO (+ -> More tools -> Create video), 10 s, landscape ---
        let createVideoOk = !enableCreateVideo;
        if (enableCreateVideo) {
          const videoChipOn = async (rounds = 10) => {
            for (let i = 0; i < rounds; i++) {
              const chk = await runMainStep('CHECK_CREATE_VIDEO_CHIP');
              if (chk?.active) return true;
              await sleep(180);
            }
            return false;
          };
          if ((await runMainStep('CHECK_CREATE_VIDEO_CHIP'))?.active) {
            createVideoOk = true;
          } else {
            for (let attempt = 1; attempt <= 3 && !createVideoOk; attempt++) {
              await closeMenus();
              const plusInfo = await runMainStep('FIND_AND_OPEN_PLUS_MENU');
              if (!plusInfo?.found) {
                diag.push(`V${attempt}: botón "+" no encontrado`);
                continue;
              }
              await hardwareHoverAndClick(plusInfo.x, plusInfo.y);
              let videoInfo = await waitFound('FIND_CREATE_VIDEO_IN_OVERLAY', '', 4, 140);
              if (!videoInfo.found) {
                const moreTools = await waitFound('FIND_MORE_TOOLS_IN_OVERLAY', '', 8, 140);
                if (moreTools?.found && !moreTools.directDeepResearch) await hardwareHoverOnly(moreTools.x, moreTools.y);
                videoInfo = await waitFound('FIND_CREATE_VIDEO_IN_OVERLAY', '', 6, 140);
                for (const how of ['ENTER', 'CLICK']) {
                  if (videoInfo.found) break;
                  const exp = await runMainStep('EXPAND_MORE_TOOLS_DOM', how);
                  if (!exp?.found) break;
                  videoInfo = await waitFound('FIND_CREATE_VIDEO_IN_OVERLAY', '', 6, 150);
                }
              }
              if (!videoInfo.found) {
                diag.push(`V${attempt}: "Create video" no apareció [${(videoInfo.items || []).join(' | ')}]`);
                continue;
              }
              if (videoInfo.alreadyChecked) {
                createVideoOk = true;
                break;
              }
              const act = await runMainStep('ACTIVATE_CREATE_VIDEO_DOM');
              if (act?.found && (act.alreadyChecked || (await videoChipOn(10)))) {
                createVideoOk = true;
                break;
              }
              diag.push(`V${attempt}: fila "Create video" pulsada pero el chip "Videos" no quedó activo`);
            }
          }
          await closeMenus();
          // Its options: the duration and the requested frame orientation (Gemini keeps the last ones chosen)
          if (createVideoOk) {
            const setOption = async (which, want, okRe) => {
              const btn = await waitFound('FIND_VIDEO_OPTION_BUTTON', which, 6, 150);
              if (!btn?.found) {
                diag.push(`V: botón ${which} no encontrado`);
                return false;
              }
              if (okRe.test(btn.label || '')) return true;
              await hardwareHoverAndClick(btn.x, btn.y);
              const item = await waitFound('FIND_VIDEO_OPTION_ITEM', want, 6, 140);
              if (item?.found && !item.alreadyChecked) {
                await hardwareHoverAndClick(item.x, item.y);
                await sleep(260);
              } else if (!item?.found) {
                diag.push(`V: opción ${want} no encontrada`);
              }
              await closeMenus();
              const after = await runMainStep('FIND_VIDEO_OPTION_BUTTON', which);
              const confirmed = Boolean(after?.found && okRe.test(after.label || ''));
              if (!confirmed) diag.push(`V: ${which} quedó en «${(after && after.label) || '?'}»`);
              return confirmed;
            };
            const durationOk = await setOption('DURATION', videoDuration, new RegExp(`\\b${videoDuration}\\s*(?:seconds?|segundos?|s)\\b`, 'i'));
            const wantPortraitVideo = /(?:^|[\s_-])(9\s*[:x×]\s*16|portrait|vertical)(?:$|[\s_-])/i.test(aspectRatio);
            const aspectOk = await setOption(
              'ASPECT',
              wantPortraitVideo ? 'PORTRAIT' : 'LANDSCAPE',
              wantPortraitVideo ? /\b(portrait|vertical|9\s*:\s*16)\b/i : /\b(landscape|horizontal|16\s*:\s*9)\b/i
            );
            // a clip of the wrong length or frame is never ordered
            if (!durationOk || !aspectOk) createVideoOk = false;
          }
        }

        // --- PART 3: CREATE IMAGE (+ -> Create image) with verification & auto-cleanup when disabled ---
        let createImageOk = false;
        const initialImgChip = await runMainStep('CHECK_CREATE_IMAGE_CHIP');
        if (!enableCreateImage) {
          if (initialImgChip?.active && initialImgChip.x) {
            await hardwareHoverAndClick(initialImgChip.x, initialImgChip.y);
            await sleep(320);
          }
          const afterImg = await runMainStep('CHECK_CREATE_IMAGE_CHIP');
          createImageOk = !afterImg?.active;
        } else if (initialImgChip?.active) {
          createImageOk = true;
        } else {
          const waitImgChipActive = async (rounds = 10) => {
            for (let i = 0; i < rounds; i++) {
              await sleep(160);
              const chk = await runMainStep('CHECK_CREATE_IMAGE_CHIP');
              if (chk?.active) return true;
            }
            return false;
          };
          for (let attempt = 1; attempt <= 3 && !createImageOk; attempt++) {
            await closeMenus();
            // First try direct DOM click if composer already exposes a Create image / Tools button or in unfocused windows
            const preDomClick = await runMainStep('CLICK_CREATE_IMAGE_DOM');
            if (preDomClick?.clicked && (preDomClick.alreadyChecked || (await waitImgChipActive(6)))) {
              createImageOk = true;
              break;
            }
            const plusInfo = await runMainStep('FIND_AND_OPEN_PLUS_MENU');
            if (plusInfo?.found) {
              await hardwareHoverAndClick(plusInfo.x, plusInfo.y);
            } else {
              const domOpened = await runMainStep('OPEN_TOOLS_OR_PLUS_DOM');
              if (!domOpened?.clicked) {
                diag.push(`I${attempt}: botón "+" / Tools no encontrado`);
                continue;
              }
            }
            let createImgInfo = await waitFound('FIND_CREATE_IMAGE_IN_OVERLAY', '', 6, 130);
            if (!createImgInfo.found) {
              await runMainStep('OPEN_TOOLS_OR_PLUS_DOM');
              await sleep(260);
              createImgInfo = await waitFound('FIND_CREATE_IMAGE_IN_OVERLAY', '', 6, 130);
            }
            if (!createImgInfo.found) {
              const moreTools = await runMainStep('FIND_MORE_TOOLS_IN_OVERLAY');
              if (moreTools?.found && !moreTools.directDeepResearch) {
                await hardwareHoverOnly(moreTools.x, moreTools.y);
                createImgInfo = await waitFound('FIND_CREATE_IMAGE_IN_OVERLAY', '', 5, 130);
              }
            }
            if (!createImgInfo?.found) {
              const domFallbackClick = await runMainStep('CLICK_CREATE_IMAGE_DOM');
              if (domFallbackClick?.clicked && (domFallbackClick.alreadyChecked || (await waitImgChipActive(8)))) {
                createImageOk = true;
                break;
              }
              diag.push(`I${attempt}: "Create image" no apareció en menú "+" [${(createImgInfo?.items || []).join(' | ')}]`);
              continue;
            }
            if (createImgInfo.alreadyChecked) {
              createImageOk = true;
              break;
            }
            await hardwareHoverAndClick(createImgInfo.x, createImgInfo.y);
            if (await waitImgChipActive(7)) {
              createImageOk = true;
              break;
            }
            const domDirectClick = await runMainStep('CLICK_CREATE_IMAGE_DOM');
            if (domDirectClick?.clicked && (await waitImgChipActive(8))) {
              createImageOk = true;
              break;
            }
            diag.push(`I${attempt}: clic en "Create image" hecho pero el chip "Images" no quedó activo`);
          }
        }

        // Optional native Aspect ratio selection ("16:9" vs "9:16") inside Create image mode
        if (enableCreateImage && createImageOk && (aspectRatio === '16:9' || aspectRatio === '9:16')) {
          await closeMenus();
          const arBtn = await runMainStep('FIND_ASPECT_RATIO_BUTTON');
          if (arBtn?.found && !new RegExp(aspectRatio.replace(':', '\\s*:\\s*')).test(arBtn.text || '')) {
            await hardwareHoverAndClick(arBtn.x, arBtn.y);
            const arOpt = await waitFound('FIND_ASPECT_RATIO_OPTION_IN_OVERLAY', aspectRatio, 6, 120);
            if (arOpt?.found && !arOpt.alreadyChecked) {
              await hardwareHoverAndClick(arOpt.x, arOpt.y);
              await sleep(220);
            }
            await closeMenus();
          }
        }

        await closeMenus();

        sendResponse({
          ok: true,
          targetLevel,
          enableDeepResearch,
          enableCreateImage,
          thinkingOk,
          thinkingVerified,
          verifiedModel: verifiedModelLabel,
          levelOk,
          levelFound,
          levelLabel,
          levelBefore,
          levelChanged,
          deepResearchOk,
          createImageOk,
          createVideoOk,
          debuggerAttached,
          diag,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        if (debuggerAttached) {
          await chrome.debugger.detach(target).catch(() => {});
        }
        if (switchedTabTemporarily && prevActiveTabId) {
          await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
        }
      }
    })();
    return true;
  }

  // 3. Forward status & responses from Gemini/Flow/Suno tab ONLY to Huellas Master in the SAME window
  const isSenderExternalAskTab =
    Boolean(sender?.tab?.id) &&
    (activeExternalAskTabId === sender.tab.id ||
      Array.from(activeExternalAskMap.values()).some((v) => v && v.tabId === sender.tab.id));

  if (message.type === 'GEMINI_RESPONSE_READY') {
    if (isSenderExternalAskTab) {
      sendResponse({ ok: true, ignoredExternalAskTab: true });
      return false;
    }
    // Remote (mobile) orders: persist result ONLY in the local server (never applied to the Mac app's active doc).
    // If the server is unreachable, fall back to broadcasting with docId + isRemoteOrder so nothing is lost.
    (async () => {
      if (await storeParallelVideoAnalysisIfAny(message, sender).catch(() => false)) return;
      const outcome = await forwardRemoteStageResultIfAny(message, sender).catch(() => null);
      if (outcome && outcome.isRemote) {
        if (!outcome.saved) {
          broadcastToHuellasTabsInSameWindow(senderWindowId, {
            ...message,
            docId: message.docId || outcome.docId,
            isRemoteOrder: true,
          });
        }
        return;
      }
      await huellasRelayFromAiTab(sender, senderWindowId, message);
      if (!message.isPartialContinuation) void huellasForgetGeminiOrderOrigin(sender?.tab?.id);
      // Graphics design of a documentary (stage 966): the Mac saves it itself, so it is kept even when the page that
      // asked cannot reach the Mac at that moment or is in another window (12/06/2026)
      if (Number(message.stageNumber) === 966 && message.docId && String(message.text || '').trim()) {
        fetch('http://localhost:4200/api/doc-graphics/design-answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId: message.docId, text: message.text }),
        }).catch(() => {});
      }
      // Local orders: idempotent backup in the Mac server (only fills an EMPTY field), so a reloaded/closed
      // app tab can never lose a 25-min Deep Research report
      const stageNum = Number(message.stageNumber) || 0;
      if (
        message.docId &&
        // 13 and 14 = Etapa 1 Pasos 3 and 4 (a page holding an old copy of the documentary wiped Video 34's Paso 3
        // 56 ms after it was saved, 12/08/2026)
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 14, 80, 101, 11, 111, 112, 113, 114, 115, 12].includes(stageNum) &&
        String(message.text || '').trim().length > 20
      ) {
        fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            docId: message.docId,
            stageNumber: stageNum,
            text: message.text,
            onlyIfEmpty: true,
            isPartialContinuation: Boolean(message.isPartialContinuation),
            continuationRound: Number(message.continuationRound || 0),
            chatUrl: sender?.tab?.url || '',
          }),
        }).catch(() => {});
      }
    })();
    sendResponse({ ok: true });
    return true;
  }
  if (
    message.type === 'BRIDGE_STATUS' ||
    message.type === 'GEMINI_CHAT_LINKED' ||
    message.type === 'FLOW_MEDIA_READY' ||
    message.type === 'FLOW_VIDEO_CAPTURED' ||
    message.type === 'FLOW_CLIP_IMAGE_CAPTURED' ||
    message.type === 'FLOW_THUMBNAIL_CAPTURED' ||
    message.type === 'GEMINI_THUMBNAIL_CAPTURED' ||
    message.type === 'FLOW_REFERENCE_CAPTURED' ||
    message.type === 'FLOW_GENERATION_FAILED' ||
    message.type === 'SUNO_AUDIO_CAPTURED'
  ) {
    if (isSenderExternalAskTab) {
      sendResponse({ ok: true, ignoredExternalAskTab: true });
      return false;
    }
    if (message.type === 'GEMINI_CHAT_LINKED') {
      saveChatLinkInBackgroundRegistry(message).catch(() => {});
      if (message.docId && message.geminiChatUrl) {
        fetch('http://localhost:4200/api/gemini-web/link-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(message),
        }).catch(() => {});
      }
    }
    if (
      (message.type === 'FLOW_THUMBNAIL_CAPTURED' || message.type === 'GEMINI_THUMBNAIL_CAPTURED') &&
      (message.imageDataUrl || message.imageUrl)
    ) {
      const normalizedOpt = message.option || message.optionLabel || 'A';
      (async () => {
        let previewDataUrl = '';
        try {
          const resp = await fetch('http://localhost:4200/api/gemini-web/save-captured-thumbnail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              docId: message.docId || '',
              option: normalizedOpt,
              optionLabel: normalizedOpt,
              imageDataUrl: message.imageDataUrl || message.imageUrl || '',
              ...(message.orientation ? { orientation: message.orientation } : {}),
            }),
          });
          if (resp.ok) {
            const savedMeta = await resp.json().catch(() => null);
            if (savedMeta && savedMeta.previewDataUrl) {
              previewDataUrl = String(savedMeta.previewDataUrl);
            }
          }
        } catch {}
        broadcastToHuellasTabsInSameWindow(senderWindowId, {
          ...message,
          option: normalizedOpt,
          optionLabel: normalizedOpt,
          ...(previewDataUrl ? { previewDataUrl } : {}),
        });
      })();
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === 'FLOW_GENERATION_FAILED' && message.mediaType === 'THUMBNAILS') {
      fetch('http://localhost:4200/api/gemini-web/fail-captured-thumbnail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: message.docId || '',
          option: message.option || message.optionLabel || 'A',
          errorText: message.errorText || 'Gemini Web no devolvió la imagen de la miniatura.',
        }),
      }).catch(() => {});
    }
    huellasRelayFromAiTab(sender, senderWindowId, message);
    sendResponse({ ok: true });
    return true;
  }

  // 4A. Production in Gemini web (12/15/2026): files of the documentary's folder given to Gemini's file box straight
  // from the disk (debugger DOM.setFileInputFiles): pictures and the clip to review, whatever their size
  if (message.type === 'GEMINI_ATTACH_FILE_PATHS' && sender?.tab?.id) {
    (async () => {
      const paths = (Array.isArray(message.paths) ? message.paths : [])
        .map((x) => String(x || ''))
        .filter((x) => x.startsWith('/') && !/(^|\/)\.\.?(\/|$)/.test(x) && /\.(jpe?g|png|webp|mp4|mov|webm)$/i.test(x))
        .slice(0, 10);
      if (!paths.length) {
        sendResponse({ ok: false, error: 'ninguna ruta válida' });
        return;
      }
      const target = { tabId: sender.tab.id };
      let attachedHere = false;
      try {
        await chrome.debugger.attach(target, '1.3');
        attachedHere = true;
      } catch (e) {
        // already held by this extension (the tab kept awake): its session is used as it is
        if (!/already attached/i.test(String((e && e.message) || e))) {
          sendResponse({ ok: false, error: `depurador: ${String((e && e.message) || e).slice(0, 120)}` });
          return;
        }
      }
      try {
        const found = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(function f(){const all=[];const walk=(r)=>{r.querySelectorAll('input[type=file]').forEach((i)=>all.push(i));r.querySelectorAll('*').forEach((e)=>{if(e.shadowRoot)walk(e.shadowRoot);});};walk(document);const media=all.filter((i)=>/image\\/|video\\//i.test(i.accept||''));return media.length?media[media.length-1]:null;})()`,
        });
        const objectId = found && found.result && found.result.objectId;
        if (!objectId) {
          sendResponse({ ok: false, error: 'no está la caja para adjuntar imágenes y videos' });
          return;
        }
        await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', { files: paths, objectId });
        huellasDebugLog('bg:attach-paths', { tabId: sender.tab.id, n: paths.length, names: paths.map((x) => x.split('/').pop()) });
        sendResponse({ ok: true, count: paths.length });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 160) });
      } finally {
        if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
      }
    })();
    return true;
  }

  // 4A-2. The image or video of a production order (or why there is none) goes to the Mac's queue
  if (message.type === 'GEMINI_PROD_RESULT') {
    (async () => {
      let dataUrl = String(message.dataUrl || '');
      let error = String(message.error || '');
      let ok = message.ok === true;
      if (ok && !dataUrl && message.url) {
        try {
          const r = await fetch(String(message.url), { credentials: 'include' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const blob = await r.blob();
          if (!/^(video|image)\//i.test(blob.type || '') && blob.size < 150 * 1024) throw new Error(`no es un video (${blob.type || 'sin tipo'})`);
          if (/^text\//i.test(blob.type || '')) throw new Error(`no es un video (${blob.type})`);
          const u8 = new Uint8Array(await blob.arrayBuffer());
          let bin = '';
          for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
          dataUrl = `data:${blob.type || 'video/mp4'};base64,${btoa(bin)}`;
        } catch (e) {
          ok = false;
          error = `No se pudo descargar el resultado de Gemini (${String((e && e.message) || e).slice(0, 100)}).`;
        }
      }
      const body = JSON.stringify({
        commandId: String(message.commandId || ''),
        kind: String(message.kind || ''),
        ok,
        dataUrl: ok ? dataUrl : '',
        error,
        ...(message.rateLimited ? { rateLimited: true } : {}),
      });
      let delivered = false;
      for (let attempt = 0; attempt < 5 && !delivered; attempt++) {
        try {
          const r = await fetch('http://localhost:4200/api/gemini-prod/order-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
          delivered = r.ok;
        } catch {}
        if (!delivered) await sleep(2000 * (attempt + 1));
      }
      huellasDebugLog('bg:gprod-result', { commandId: message.commandId, kind: message.kind, ok, bytes: dataUrl.length, error: error.slice(0, 160), delivered });
      // answered only now: the open message keeps the background alive while it downloads and delivers
      try {
        sendResponse({ ok: delivered });
      } catch {}
    })();
    return true;
  }

  // 4B. Attach Official Logo image (DataURL or URL) into Gemini Web's composer via MAIN-world ClipboardEvent('paste')
  if (message.type === 'GEMINI_MAIN_WORLD_ATTACH_IMAGE' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    const rawImageSource = String(message.dataUrl || '').trim();
    const fileName = String(message.fileName || 'logo_huellas_de_la_humanidad.png').trim();
    (async () => {
      try {
        let resolvedDataUrl = rawImageSource;
        if (resolvedDataUrl && !resolvedDataUrl.startsWith('data:')) {
          const resp = await fetch(resolvedDataUrl, { credentials: 'include' }).catch(() => null);
          if (resp && resp.ok) {
            const buf = await resp.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            const mime = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
            resolvedDataUrl = `data:${mime};base64,${btoa(binary)}`;
          }
        }

        if (!resolvedDataUrl || !resolvedDataUrl.startsWith('data:')) {
          sendResponse({ ok: false, error: 'Logo DataURL inválido o vacío' });
          return;
        }

        const pasteRes = await chrome.scripting
          .executeScript({
            target: { tabId: geminiTabId },
            world: 'MAIN',
            args: [resolvedDataUrl, fileName],
            func: async (dataUrlStr, fname) => {
              try {
                // Remove ONLY leftover uploaded file attachments (NEVER touch mat-chip-row / Create image / Tools chips!)
                document
                  .querySelectorAll(
                    'uploader-file-preview button, .file-preview-container button, button[aria-label*="close attachment" i], button[aria-label*="cerrar archivo" i], button[aria-label*="remove attachment" i], button[aria-label*="remove file" i], button[aria-label*="quitar archivo" i]'
                  )
                  .forEach((b) => {
                    try {
                      if (b.closest('mat-chip-row, mat-chip, mat-chip-option, toolbox-drawer')) return;
                      const aria = `${b.getAttribute('aria-label') || ''} ${b.textContent || ''}`;
                      if (/create\s*images?|crear\s*im[aá]gen|images|im[aá]genes|deep\s*research|canvas|tool|herramienta/i.test(aria)) {
                        return;
                      }
                      b.click();
                    } catch {}
                  });

                const ed = document.querySelector(
                  'rich-textarea .ql-editor, div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]'
                );
                if (!ed) return { pasted: false, error: 'Editor no encontrado' };
                ed.focus();

                const commaIdx = dataUrlStr.indexOf(',');
                if (commaIdx === -1) return { pasted: false, error: 'Formato DataURL inválido' };
                const header = dataUrlStr.slice(0, commaIdx);
                const b64 = dataUrlStr.slice(commaIdx + 1);
                const mimeMatch = header.match(/data:([^;]+)/i);
                const mime = (mimeMatch && mimeMatch[1]) || 'image/png';

                const bin = atob(b64);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);

                const file = new File([arr], fname || 'logo_huellas.png', { type: mime });
                const dt = new DataTransfer();
                dt.items.add(file);

                // Prefer native <input type="file"> when present in the composer, otherwise ClipboardEvent('paste') + DragEvent('drop')
                const fileInput = document.querySelector(
                  'input-area-v2 input[type="file"], .input-area-container input[type="file"], input[type="file"][accept*="image"]'
                );
                // The picture goes in ONCE: the paste is only the fallback for when the file input did not take it
                // (doing both attached the same picture twice).
                const previewSel =
                  'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview" i], img.gem-attachment-style-img';
                const previewCount = () => document.querySelectorAll(previewSel).length;
                if (fileInput) {
                  const before = previewCount();
                  try {
                    fileInput.files = dt.files;
                    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
                    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
                  } catch {}
                  for (let i = 0; i < 12; i++) {
                    await new Promise((r) => setTimeout(r, 150));
                    if (previewCount() > before) return { pasted: true, via: 'file-input' };
                  }
                }
                const pasteEv = new ClipboardEvent('paste', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  clipboardData: dt,
                });
                ed.dispatchEvent(pasteEv);
                return { pasted: true, via: 'paste' };
              } catch (e) {
                return { pasted: false, error: String(e?.message || e) };
              }
            },
          })
          .catch(() => []);

        const firstOut = (pasteRes && pasteRes[0] && pasteRes[0].result) || { pasted: false };
        if (!firstOut.pasted) {
          sendResponse({ ok: false, error: firstOut.error || 'No se pudo pegar la imagen del logo' });
          return;
        }

        // Poll up to ~10 seconds until the attachment preview chip is visible and upload progress spinners finish
        let attached = false;
        let uploadReady = false;
        for (let i = 0; i < 40; i++) {
          await sleep(250);
          const chkRes = await chrome.scripting
            .executeScript({
              target: { tabId: geminiTabId },
              world: 'MAIN',
              func: () => {
                const root =
                  document.querySelector('input-area-v2, .input-area-container, .input-area') || document;
                const hasImg =
                  root.querySelectorAll(
                    'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview" i], [data-test-id*="attachment" i], img.gem-attachment-style-img, button[aria-label*="close attachment" i], button[aria-label*="cerrar archivo" i], button[aria-label*="remove file" i], button[aria-label*="quitar archivo" i], [class*="attachment"] img, [class*="file-preview"] img, img[src^="blob:"], img[src^="data:image"]'
                  ).length > 0;
                const uploading =
                  root.querySelectorAll(
                    'uploader-file-preview mat-progress-spinner, .file-preview-container mat-progress-spinner, mat-progress-spinner, mat-spinner, [role="progressbar"], [class*="upload-progress" i], [class*="loading-spinner" i]'
                  ).length > 0;
                return { hasImg, uploading };
              },
            })
            .catch(() => []);
          const st = (chkRes && chkRes[0] && chkRes[0].result) || {};
          if (st.hasImg) {
            attached = true;
            if (!st.uploading && i >= 2) {
              uploadReady = true;
              break;
            }
          }
        }

        sendResponse({ ok: attached, ready: uploadReady });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  // 4C. Deselect "Create image" ("Images" chip) in Gemini Web composer after image generation finishes
  if (message.type === 'GEMINI_MAIN_WORLD_DESELECT_CREATE_IMAGE' && sender?.tab?.id) {
    const geminiTabId = sender.tab.id;
    chrome.scripting
      .executeScript({
        target: { tabId: geminiTabId },
        world: 'MAIN',
        func: () => {
          const root =
            document.querySelector('input-area-v2, .input-area-container, .input-area') || document;
          const desel = Array.from(root.querySelectorAll('button, [role="button"]')).find((b) => {
            const a = (b.getAttribute('aria-label') || '').trim();
            return (
              /\b(deselect|remove|quitar|desactivar|deseleccionar)\b/i.test(a) &&
              /\b(create\s*images?|images?|crear\s*im[aá]gen(?:es)?|im[aá]gen(?:es)?)\b/i.test(a)
            );
          });
          if (desel) {
            try {
              desel.click();
              return true;
            } catch {}
          }
          return false;
        },
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  // 4D. Fetch generated Gemini image URL (with high-res upgrade for googleusercontent.com) as permanent base64 DataURL
  if (message.type === 'FETCH_IMAGE_BASE64' && message.url) {
    (async () => {
      try {
        const origUrl = String(message.url || '').trim();
        const candidateUrls = [];
        if (/googleusercontent\.com\//i.test(origUrl)) {
          const upgraded = origUrl.replace(/=(?:s\d+|w\d+(?:-h\d+)?)(?:-[a-zA-Z0-9-]+)?(?=$|[?#])/, '=s2048');
          if (upgraded && upgraded !== origUrl) candidateUrls.push(upgraded);
        }
        candidateUrls.push(origUrl);

        let resp = null;
        for (const u of candidateUrls) {
          resp = await fetch(u, { credentials: 'include' }).catch(() => null);
          if (!resp || !resp.ok) {
            resp = await fetch(u, { credentials: 'omit' }).catch(() => null);
          }
          if (resp && resp.ok) break;
        }
        if (!resp || !resp.ok) throw new Error(`HTTP ${resp ? resp.status : 0}`);

        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const b64 = btoa(binary);
        let rawMime = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!rawMime || rawMime.includes('octet-stream') || !rawMime.startsWith('image/')) {
          if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
            rawMime = 'image/png';
          } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
            rawMime = 'image/jpeg';
          } else if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
            rawMime = 'image/webp';
          } else {
            rawMime = 'image/png';
          }
        }
        sendResponse({ ok: true, dataUrl: `data:${rawMime};base64,${b64}` });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  // 3Z. Etapa 8: sondeo HEAD de un audio (Flow Music .m4a) para saber si ya existe y si su tamaño dejó de crecer
  if (message.type === 'PROBE_AUDIO_URL' && message.url) {
    const probeUrl = String(message.url || '');
    if (!/^https:\/\/storage\.googleapis\.com\/producer-app-public\//i.test(probeUrl)) {
      sendResponse({ ok: false, status: 0, error: 'URL no permitida para sondeo' });
      return false;
    }
    (async () => {
      try {
        const r = await fetch(probeUrl, { method: 'HEAD', cache: 'no-store' });
        sendResponse({
          ok: r.ok,
          status: r.status,
          contentType: (r.headers.get('content-type') || '').toLowerCase(),
          length: Number(r.headers.get('content-length') || 0),
        });
      } catch (err) {
        sendResponse({ ok: false, status: 0, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  // 4. Fetch cross-origin video/image binary as base64 DataURL for frame extraction & auto-download
  if (message.type === 'FETCH_VIDEO_BASE64' && message.url) {
    const candidateUrl = String(message.url || '');
    if (candidateUrl.includes('/cdn-cgi/') || (candidateUrl.includes('rum') && candidateUrl.includes('cloudflare'))) {
      sendResponse({ ok: false, error: 'Ignored Cloudflare telemetry /cdn-cgi/ endpoint' });
      return false;
    }
    (async () => {
      try {
        let resp = await fetch(message.url, { credentials: 'include' }).catch(() => null);
        if (!resp || !resp.ok) {
          resp = await fetch(message.url, { credentials: 'omit' });
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const b64 = btoa(binary);
        let rawMime = String(resp.headers.get('content-type') || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (
          rawMime.startsWith('text/html') ||
          rawMime === 'application/json' ||
          rawMime === 'text/plain' ||
          rawMime === 'application/javascript' ||
          rawMime === 'text/javascript'
        ) {
          sendResponse({ ok: false, error: `Ignored non-media MIME (${rawMime})` });
          return;
        }
        const isAudioRequest = message.mediaType === 'audio';
        if (isAudioRequest && bytes.length < 2048) {
          sendResponse({ ok: false, error: `Audio payload too small (${bytes.length} bytes)` });
          return;
        }
        const lowerUrl = String(message.url || '').toLowerCase();
        if (!rawMime || rawMime.includes('octet-stream')) {
          if (lowerUrl.includes('.m4a')) rawMime = 'audio/mp4';
          else if (lowerUrl.includes('.mp3')) rawMime = 'audio/mpeg';
          else if (lowerUrl.includes('.wav')) rawMime = 'audio/wav';
          else if (lowerUrl.includes('.ogg')) rawMime = 'audio/ogg';
          else if (lowerUrl.includes('.aac')) rawMime = 'audio/aac';
          else if (lowerUrl.includes('.flac')) rawMime = 'audio/flac';
          else if (lowerUrl.includes('.webm')) rawMime = isAudioRequest ? 'audio/webm' : 'video/webm';
          else if (isAudioRequest || /\/(?:audio|stream|clips|tracks)\//i.test(lowerUrl)) {
            rawMime = 'audio/mpeg';
          } else {
            rawMime = 'video/mp4';
          }
        }
        sendResponse({ ok: true, dataUrl: `data:${rawMime};base64,${b64}` });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message.type === 'HUELLAS_KEEPALIVE') {
    checkExtensionAutoReloadFromLocalServer(false);
    sendResponse({ ok: true });
    return false;
  }

  // Suno only loads and refreshes its song list while its tab is really on screen (not in a background tab, not
  // with the Chrome window covered by another app): the music job asks to be put in front while it works.
  // A song downloaded after the trip through Suno Studio (2.9.95): the page reloaded, so the hook that hands the MP3
  // over instead of saving it to Downloads is put back first
  // The Suno script keeps a Studio export's step under its own tab's id (it cannot read that id itself)
  if (message.type === 'SUNO_TAB_ID') {
    sendResponse({ tabId: sender?.tab?.id ?? null });
    return false;
  }

  if (message.type === 'SUNO_ENSURE_DL_INTERCEPTOR' && sender?.tab?.id) {
    ensureSunoDownloadInterceptorInMainWorld(sender.tab.id).finally(() => {
      try {
        sendResponse({ ok: true });
      } catch {}
    });
    return true;
  }

  if (message.type === 'SUNO_BRING_TO_FRONT' && sender?.tab?.id) {
    const sunoTabId = sender.tab.id;
    const sunoWindowId = sender.tab.windowId;
    huellasRememberTabBeforeFront(sunoTabId).finally(() =>
      chrome.tabs.update(sunoTabId, { active: true }).catch(() => {})
    );
    if (typeof sunoWindowId === 'number') {
      chrome.windows.update(sunoWindowId, { focused: true, drawAttention: true }).catch(() => {});
    }
    return false;
  }

  // The Gemini content script asks for its (hidden) tab to be drawn before it reads the model picker and
  // sends the order, and ends the hold once Gemini shows the order as sent.
  // Each batch of a long Etapa 6 brings its Gemini tab to the front if the user moved away (2.9.62); the tab the
  // user was on comes back when the last batch ends
  // Gemini stopped on its usage limit («Demasiadas solicitudes… (1155)»): a question asked by the server in the
  // documentary's chat (stage 980), a clip review (992) or a video/documentary review (975) is answered at once as
  // rate-limited, so the server waits or stops instead of waiting out its full timeout. Other remote orders keep
  // their current handling (12/13/2026; stage 975 added 12/26/2026)
  // An order of this tab ended in an error (gemini-content.js, reportStatus): a server order — Etapa 11's questions
  // in the documentary's chat (stage 980), a Viral Clips order (970) or a video/documentary review (975) — is
  // answered at once as failed, so the server moves on instead of waiting out its timeout (12/19/2026: 22 orders,
  // 43 minutes lost; 12/26/2026: stage 975 reviews hung 20–24 min). The rate-limit report below goes first: this one
  // waits a moment and acts only while the order's mark is still on the tab.
  // The extension moved an order of this tab on to Helium (its last try): a server question (980) gets more time
  // for it and the server does not try Helium again afterwards (12/19/2026)
  if (message.type === 'GEMINI_ORDER_RETRYING' && sender?.tab?.id) {
    (async () => {
      const tabId = sender.tab.id;
      const tabKey = `huellasRemoteStage_${tabId}`;
      const msgCmdId = String((message && (message.remoteCommandId || message.commandId)) || '').trim();
      let info = null;
      if (msgCmdId) {
        const cmdKey = `huellasRemoteStageCmd_${msgCmdId}`;
        const st = await chrome.storage.local.get([cmdKey, tabKey]).catch(() => null);
        const tabInfo = st && st[tabKey];
        info = (st && st[cmdKey]) || (tabInfo && tabInfo.commandId === msgCmdId ? tabInfo : null);
      } else {
        let allKeys = [];
        try {
          allKeys = chrome.storage.local.getKeys
            ? await chrome.storage.local.getKeys()
            : Object.keys((await chrome.storage.local.get(null)) || {});
        } catch {}
        const cmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
        const st = await chrome.storage.local.get([tabKey, ...cmdKeys]).catch(() => null);
        const now = Date.now();
        const live = new Map();
        const addLive = (rec) => {
          if (rec && rec.commandId && now - Number(rec.startedAt || 0) <= 2 * 60 * 60 * 1000) live.set(rec.commandId, rec);
        };
        if (st && st[tabKey]) addLive(st[tabKey]);
        for (const ck of cmdKeys) {
          const rec = st && st[ck];
          if (rec && Number(rec.tabId) === Number(tabId)) addLive(rec);
        }
        if (live.size > 1) return { ok: false, skipped: true, ambiguous: true };
        info = live.size === 1 ? Array.from(live.values())[0] : null;
      }
      if (!info || !info.commandId || info.pendingDeliveryBody || Number(info.stageNumber) !== 980 || Number(message.stageNumber) !== 980) {
        return { ok: false, skipped: true };
      }
      const r = await fetch('http://localhost:4200/api/gemini-web/remote-stage-progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remoteCommandId: info.commandId, heliumTried: String(message.model || '').toUpperCase() === 'HELIUM' }),
      }).catch(() => null);
      huellasDebugLog('bg:order-retrying-reported', { tabId, commandId: info.commandId, ok: Boolean(r && r.ok) });
      return { ok: Boolean(r && r.ok) };
    })()
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'GEMINI_ORDER_FAILED' && sender?.tab?.id) {
    (async () => {
      const tabId = sender.tab.id;
      const tabKey = `huellasRemoteStage_${tabId}`;
      const msgCmdId = String((message && (message.remoteCommandId || message.commandId)) || '').trim();
      const readInfo = async () => {
        if (msgCmdId) {
          const cmdKey = `huellasRemoteStageCmd_${msgCmdId}`;
          const st = await chrome.storage.local.get([cmdKey, tabKey]).catch(() => null);
          const tabInfo = st && st[tabKey];
          return { info: (st && st[cmdKey]) || (tabInfo && tabInfo.commandId === msgCmdId ? tabInfo : null), ambiguous: false };
        }
        let allKeys = [];
        try {
          allKeys = chrome.storage.local.getKeys
            ? await chrome.storage.local.getKeys()
            : Object.keys((await chrome.storage.local.get(null)) || {});
        } catch {}
        const cmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
        const st = await chrome.storage.local.get([tabKey, ...cmdKeys]).catch(() => null);
        const now = Date.now();
        const live = new Map();
        const addLive = (rec) => {
          if (rec && rec.commandId && now - Number(rec.startedAt || 0) <= 2 * 60 * 60 * 1000) live.set(rec.commandId, rec);
        };
        if (st && st[tabKey]) addLive(st[tabKey]);
        for (const ck of cmdKeys) {
          const rec = st && st[ck];
          if (rec && Number(rec.tabId) === Number(tabId)) addLive(rec);
        }
        if (live.size > 1) return { info: null, ambiguous: true };
        return { info: live.size === 1 ? Array.from(live.values())[0] : null, ambiguous: false };
      };
      // The order's mark as it is now, and again after the moment: a new order given to this tab meanwhile has
      // another commandId and is never failed by this report
      const before = await readInfo();
      if (before.ambiguous) return { ok: false, skipped: true, ambiguous: true };
      const firstId = String((before.info && before.info.commandId) || '');
      if (!message.immediate) await sleep(1500);
      const after = await readInfo();
      if (after.ambiguous) return { ok: false, skipped: true, ambiguous: true };
      const info = after.info;
      const stageNumber = Number((info && info.stageNumber) || 0);
      if (
        !info ||
        !info.commandId ||
        info.pendingDeliveryBody ||
        info.commandId !== firstId ||
        stageNumber !== Number(message.stageNumber) ||
        (stageNumber !== 980 && stageNumber !== 970 && stageNumber !== 975 && stageNumber !== 992)
      ) {
        return { ok: false, skipped: true };
      }
      const outcome = await forwardRemoteStageResultIfAny(
        {
          stageNumber,
          remoteCommandId: info.commandId,
          text: '',
          failed: true,
          error: String(message.error || ''),
          heliumTried: Boolean(message.heliumTried),
        },
        sender
      ).catch(() => null);
      huellasDebugLog('bg:order-failed-reported', { tabId, commandId: info.commandId, stage: stageNumber, saved: Boolean(outcome && outcome.saved) });
      return { ok: Boolean(outcome && outcome.saved) };
    })()
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'GEMINI_RATE_LIMITED' && sender?.tab?.id) {
    (async () => {
      const tabId = sender.tab.id;
      const tabKey = `huellasRemoteStage_${tabId}`;
      const msgCmdId = String((message && (message.remoteCommandId || message.commandId)) || '').trim();
      let info = null;
      if (msgCmdId) {
        const cmdKey = `huellasRemoteStageCmd_${msgCmdId}`;
        const st = await chrome.storage.local.get([cmdKey, tabKey]).catch(() => null);
        const tabInfo = st && st[tabKey];
        info = (st && st[cmdKey]) || (tabInfo && tabInfo.commandId === msgCmdId ? tabInfo : null);
      } else {
        let allKeys = [];
        try {
          allKeys = chrome.storage.local.getKeys
            ? await chrome.storage.local.getKeys()
            : Object.keys((await chrome.storage.local.get(null)) || {});
        } catch {}
        const cmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
        const st = await chrome.storage.local.get([tabKey, ...cmdKeys]).catch(() => null);
        const now = Date.now();
        const live = new Map();
        const addLive = (rec) => {
          if (rec && rec.commandId && now - Number(rec.startedAt || 0) <= 2 * 60 * 60 * 1000) live.set(rec.commandId, rec);
        };
        if (st && st[tabKey]) addLive(st[tabKey]);
        for (const ck of cmdKeys) {
          const rec = st && st[ck];
          if (rec && Number(rec.tabId) === Number(tabId)) addLive(rec);
        }
        if (live.size > 1) return { ok: false, skipped: true, ambiguous: true };
        info = live.size === 1 ? Array.from(live.values())[0] : null;
      }
      const stageNumber = Number((info && info.stageNumber) || message.stageNumber || 0);
      if (!info || !info.commandId || info.pendingDeliveryBody || (stageNumber !== 980 && stageNumber !== 992 && stageNumber !== 975)) {
        return { ok: false, skipped: true, stageNumber };
      }
      const outcome = await forwardRemoteStageResultIfAny(
        { stageNumber, remoteCommandId: info.commandId, text: '', rateLimited: true },
        sender
      ).catch(() => null);
      huellasDebugLog('bg:rate-limited-reported', { tabId, commandId: info.commandId, saved: Boolean(outcome && outcome.saved) });
      return { ok: Boolean(outcome && outcome.saved) };
    })()
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'GEMINI_ORDER_TAB_FRONT' && sender?.tab?.id) {
    huellasShowGeminiOrderTab(sender.tab.id, message.stage)
      .then((shown) => sendResponse({ ok: true, shown }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'GEMINI_ENSURE_AWAKE' && sender?.tab?.id) {
    // A page that was just reloaded lost its timer ticks (the reload drops the tab from the tick list)
    if (message.keepTicks) huellasStartGeminiTicks(sender.tab.id);
    huellasEnsureGeminiTabAwake(sender.tab.id, {
      stage: message.stage,
      reason: String(message.reason || 'content-script'),
      requirePicker: message.requirePicker !== false,
      forceFront: Boolean(message.forceFront),
      allowFront: message.allowFront !== false,
      maxWaitMs: Number(message.maxWaitMs) || 0,
    })
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ wasHidden: false, ready: false, error: String(err?.message || err) }));
    return true;
  }
  // Production in Gemini web: the tab of a picture / video / review order stays drawn until the order ends (the
  // content script asks again every minute; the hold expires by itself 2.5 min after the last ask)
  if (message.type === 'GEMINI_PROD_KEEP_DRAWN' && sender?.tab?.id) {
    (async () => {
      const tabId = sender.tab.id;
      const hidden = await huellasTabIsHidden(tabId).catch(() => true);
      // A picture is not drawn by Gemini in a hidden tab, even with focus emulation: when the review of the
      // previous clip (a text answer, fine in the background) takes the front, the picture tab comes back in
      // front (12/16/2026, clips 62 and 64 of Video 35 stalled 7 min twice)
      if (hidden && Number(message.stage) === 991) {
        await huellasShowGeminiOrderTab(tabId, 991).catch(() => false);
        // the active tab of a window that another window covers is still hidden: raise that window right away
        // (a minute later Gemini has already stalled: clip 66; the hidden flag lags behind, so no second check)
        {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (tab && tab.active) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            huellasDebugLog('bg:gemini-order-window-raised', { tabId, stage: 991 });
          }
        }
      }
      if (hidden || huellasAwakeHolds.has(tabId)) {
        await huellasEnsureGeminiTabAwake(tabId, {
          stage: message.stage,
          reason: 'prod-order',
          requirePicker: false,
          allowFront: false,
          maxWaitMs: 4000,
        }).catch(() => {});
        const hold = huellasAwakeHolds.get(tabId);
        if (hold) hold.deadline = Math.max(Number(hold.deadline) || 0, Date.now() + Math.min(Number(message.ms) || 150000, 20 * 60 * 1000));
      }
      sendResponse({ ok: true, held: huellasAwakeHolds.has(tabId) });
    })();
    return true;
  }
  if (message.type === 'GEMINI_RELEASE_AWAKE' && sender?.tab?.id) {
    const releaseTabId = sender.tab.id;
    const releaseWhy = String(message.why || 'content-script');
    setTimeout(
      () => {
        huellasReleaseAwakeHold(releaseTabId, releaseWhy).catch(() => {});
      },
      Math.min(Math.max(Number(message.delayMs) || 0, 0), 15000)
    );
    sendResponse({ ok: true, held: huellasAwakeHolds.has(releaseTabId) });
    return false;
  }

  if (message.type === 'HUELLAS_UNTHROTTLED_SLEEP') {
    const delayMs = Math.min(Math.max(Number(message.ms) || 50, 10), 15000);
    setTimeout(() => {
      try {
        sendResponse({ ok: true });
      } catch {}
    }, delayMs);
    return true;
  }

  if (message.type === 'EXTERNAL_GEMINI_ASK_RESULT') {
    (async () => {
      await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
      }).catch(() => {});
      await cleanupActiveExternalAskWindow(message.requestId, sender?.tab?.windowId, sender?.tab?.id);
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'EXTERNAL_CHATGPT_ASK_RESULT') {
    (async () => {
      const memEntry = message.requestId ? activeExternalAskMap.get(message.requestId) : null;
      const tabIdFromSender = sender?.tab?.id || null;
      const reusedExisting = Boolean(
        (memEntry && memEntry.keepOpenOnCleanup) ||
          (tabIdFromSender && reusedExternalTabIds.has(tabIdFromSender))
      );
      await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...message,
          tabId: tabIdFromSender,
          reusedExisting,
        }),
      }).catch(() => {});
      await cleanupActiveExternalAskWindow(message.requestId, null, tabIdFromSender, {
        keepOpen: reusedExisting,
      });
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'CHATGPT_MAIN_WORLD_INJECT_AND_SUBMIT' && sender?.tab?.id) {
    const tabId = sender.tab.id;
    const rawPrompt = String(message.prompt || '');
    (async () => {
      const ok = await forceSubmitPromptInChatGptTab(tabId, rawPrompt);
      sendResponse({ ok });
    })();
    return true;
  }

  if (message.type === 'EXTERNAL_COPILOT_ASK_RESULT') {
    (async () => {
      const memEntry = message.requestId ? activeExternalAskMap.get(message.requestId) : null;
      const tabIdFromSender = sender?.tab?.id || null;
      const reusedExisting = Boolean(
        (memEntry && memEntry.keepOpenOnCleanup) ||
          (tabIdFromSender && reusedExternalTabIds.has(tabIdFromSender))
      );
      await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...message,
          tabId: tabIdFromSender,
          reusedExisting,
        }),
      }).catch(() => {});
      await cleanupActiveExternalAskWindow(message.requestId, null, tabIdFromSender, {
        keepOpen: reusedExisting,
      });
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'COPILOT_MAIN_WORLD_INJECT_AND_SUBMIT' && sender?.tab?.id) {
    const tabId = sender.tab.id;
    const rawPrompt = String(message.prompt || '');
    (async () => {
      const ok = await forceSubmitPromptInCopilotTab(tabId, rawPrompt);
      sendResponse({ ok });
    })();
    return true;
  }

  if (message.type === 'EXTERNAL_CLAUDE_ASK_RESULT') {
    (async () => {
      const reqId = String(message.requestId || '').trim();
      const memEntry = reqId ? activeExternalAskMap.get(reqId) : null;
      const tabIdFromSender = sender?.tab?.id || null;
      const reusedExisting = Boolean(
        (memEntry && memEntry.keepOpenOnCleanup) ||
          (tabIdFromSender && reusedExternalTabIds.has(tabIdFromSender))
      );
      if (trySettleExternalAsk(reqId)) {
        await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...message,
            tabId: tabIdFromSender,
            reusedExisting,
          }),
        }).catch(() => {});
      }
      await cleanupActiveExternalAskWindow(reqId, null, tabIdFromSender, {
        keepOpen: reusedExisting,
      });
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'CLAUDE_MAIN_WORLD_INJECT_AND_SUBMIT' && sender?.tab?.id) {
    const tabId = sender.tab.id;
    const rawPrompt = String(message.prompt || '');
    (async () => {
      const ok = await forceSubmitPromptInClaudeTab(tabId, rawPrompt);
      sendResponse({ ok });
    })();
    return true;
  }

  if (message.type === 'EXTERNAL_GROK_ASK_RESULT') {
    (async () => {
      const reqId = String(message.requestId || '').trim();
      const memEntry = reqId ? activeExternalAskMap.get(reqId) : null;
      const tabIdFromSender = sender?.tab?.id || null;
      const reusedExisting = Boolean(
        (memEntry && memEntry.keepOpenOnCleanup) ||
          (tabIdFromSender && reusedExternalTabIds.has(tabIdFromSender))
      );
      if (trySettleExternalAsk(reqId)) {
        await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...message,
            tabId: tabIdFromSender,
            reusedExisting,
          }),
        }).catch(() => {});
      }
      await cleanupActiveExternalAskWindow(reqId, null, tabIdFromSender, {
        keepOpen: reusedExisting,
      });
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'GROK_MAIN_WORLD_INJECT_AND_SUBMIT' && sender?.tab?.id) {
    const tabId = sender.tab.id;
    const rawPrompt = String(message.prompt || '');
    (async () => {
      const ok = await forceSubmitPromptInGrokTab(tabId, rawPrompt);
      sendResponse({ ok });
    })();
    return true;
  }

  if (message.type === 'REMOTE_RENAME_COMPLETED') {
    fetch('http://localhost:4200/api/system/confirm-remote-rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'HUELLAS_RELOAD_EXTENSION') {
    sendResponse({ ok: true, reloading: true });
    setTimeout(() => {
      try {
        chrome.runtime.reload();
      } catch {}
    }, 80);
    return false;
  }

  return false;
});

// ============================================================================
// AUTO-RELOAD WATCHER & EXTERNAL GEMINI / CHATGPT / CLAUDE BRIDGE (9 MODOS)
// ============================================================================
let currentExtFingerprint = '';
let isCheckingExtFingerprint = false;
let activeExternalAskCount = 0;
let activeExternalAskWindowId = null;
let activeExternalAskTabId = null;
const activeExternalAskMap = new Map();
const verifiedExternalGeminiModels = new Map();
const reusedExternalTabIds = new Set();
const claimedExternalAskIds = new Set();
const settledExternalAskIds = new Set();
const claimedGeminiCommandIds = new Set();
let externalAskStorageChain = Promise.resolve();

function trySettleExternalAsk(requestId) {
  const id = String(requestId || '').trim();
  if (!id) return true;
  if (settledExternalAskIds.has(id)) return false;
  settledExternalAskIds.add(id);
  if (settledExternalAskIds.size > 400) {
    const oldest = settledExternalAskIds.values().next().value;
    if (oldest) settledExternalAskIds.delete(oldest);
  }
  return true;
}

function withExternalAskStorageLock(fn) {
  const next = externalAskStorageChain.then(fn, fn);
  externalAskStorageChain = next.catch(() => {});
  return next;
}

async function getStoredExternalAskMap() {
  try {
    const st = await chrome.storage.local.get(['huellasActiveExternalAsks', 'huellasActiveExternalAsk']);
    const map = { ...((st && st.huellasActiveExternalAsks) || {}) };
    if (st && st.huellasActiveExternalAsk && st.huellasActiveExternalAsk.requestId) {
      map[st.huellasActiveExternalAsk.requestId] = st.huellasActiveExternalAsk;
    }
    return map;
  } catch {
    return {};
  }
}

async function registerActiveExternalAskWindow(requestId, windowId, tabId, opts = {}) {
  if (!requestId) return;
  const keepOpenOnCleanup = Boolean(opts && opts.keepOpenOnCleanup);
  if (tabId && keepOpenOnCleanup) {
    reusedExternalTabIds.add(tabId);
  }
  const entry = {
    requestId,
    windowId: windowId || null,
    tabId: tabId || null,
    keepOpenOnCleanup,
    startedAt: Date.now(),
  };
  activeExternalAskMap.set(requestId, entry);
  if (windowId && !keepOpenOnCleanup) activeExternalAskWindowId = windowId;
  if (tabId) activeExternalAskTabId = tabId;
  await withExternalAskStorageLock(async () => {
    const map = await getStoredExternalAskMap();
    map[requestId] = entry;
    await chrome.storage.local
      .set({ huellasActiveExternalAsks: map, huellasActiveExternalAsk: entry })
      .catch(() => {});
  });
}

async function cleanupActiveExternalAskWindow(requestId, fallbackWinId, fallbackTabId, opts = {}) {
  const { winId, tId, keepOpen, remainingCount } = await withExternalAskStorageLock(async () => {
    const map = await getStoredExternalAskMap();
    const memEntry = requestId ? activeExternalAskMap.get(requestId) : null;
    const storedEntry = requestId ? map[requestId] : null;
    const wasAlreadyCleaned = Boolean(requestId && !memEntry && !storedEntry);
    const resolvedWinId =
      (memEntry && memEntry.windowId) ||
      (storedEntry && storedEntry.windowId) ||
      fallbackWinId ||
      (!requestId ? activeExternalAskWindowId : null) ||
      null;
    const resolvedTabId =
      (memEntry && memEntry.tabId) ||
      (storedEntry && storedEntry.tabId) ||
      fallbackTabId ||
      (!requestId ? activeExternalAskTabId : null) ||
      null;
    const shouldKeepOpen = Boolean(
      (opts && opts.keepOpen) ||
        wasAlreadyCleaned ||
        (memEntry && memEntry.keepOpenOnCleanup) ||
        (storedEntry && storedEntry.keepOpenOnCleanup) ||
        (resolvedTabId && reusedExternalTabIds.has(resolvedTabId))
    );

    if (requestId) {
      activeExternalAskMap.delete(requestId);
      delete map[requestId];
    }
    if (activeExternalAskWindowId === resolvedWinId) activeExternalAskWindowId = null;
    if (activeExternalAskTabId === resolvedTabId) activeExternalAskTabId = null;

    await chrome.storage.local
      .set({ huellasActiveExternalAsks: map })
      .catch(() => {});
    await chrome.storage.local.remove('huellasActiveExternalAsk').catch(() => {});
    return {
      winId: resolvedWinId,
      tId: resolvedTabId,
      keepOpen: shouldKeepOpen,
      remainingCount: Object.keys(map).length + activeExternalAskMap.size,
    };
  });

  if (tId) {
    verifiedExternalGeminiModels.delete(tId);
    await chrome.debugger.detach({ tabId: tId }).catch(() => {});
  }
  if (!keepOpen) {
    if (winId) {
      const winTabs = await chrome.tabs.query({ windowId: winId }).catch(() => []);
      let canCloseSingleWin =
        winTabs.length === 1 &&
        !winTabs.some((t) => isHuellasUrl(t.url, t.title) || /\/notebook\//i.test(t.url || ''));
      if (canCloseSingleWin && winTabs[0]) {
        const u0 = String(winTabs[0].url || '');
        if (/gemini\.google\.com/i.test(u0)) {
          const allGem = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
          if (allGem.length <= 1) canCloseSingleWin = false;
        } else if (/claude\.ai/i.test(u0)) {
          const allClaude = await chrome.tabs
            .query({ url: ['https://claude.ai/*', 'https://*.claude.ai/*'] })
            .catch(() => []);
          if (allClaude.length <= 1) canCloseSingleWin = false;
        }
      }
      if (canCloseSingleWin) {
        await chrome.windows.remove(winId).catch(() => {});
      }
    }
    if (tId) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const stillOpen = await chrome.tabs.get(tId).catch(() => null);
        if (!stillOpen) break;
        // Never close the user's Huellas Master or Notebook tab, and NEVER close the last remaining Gemini or Claude tab (ChatGPT, Copilot and Grok temporary tabs are closed after use)
        const stillUrl = String(stillOpen.url || '');
        if (isHuellasUrl(stillUrl, stillOpen.title) || /\/notebook\//i.test(stillUrl)) {
          break;
        }
        if (/gemini\.google\.com/i.test(stillUrl)) {
          const allGem = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
          if (allGem.length <= 1) break;
        } else if (/claude\.ai/i.test(stillUrl)) {
          const allClaude = await chrome.tabs
            .query({ url: ['https://claude.ai/*', 'https://*.claude.ai/*'] })
            .catch(() => []);
          if (allClaude.length <= 1) break;
        }
        await chrome.tabs.remove(tId).catch(() => {});
        await sleep(180);
      }
    }
  }

  // If an extension reload was deferred while this temporary tab/window was running, execute it safely once none remain
  if (remainingCount === 0) {
    try {
      const st = await chrome.storage.local.get('huellasPendingDeferredReload');
      // (other orders still in hand: the flag stays and the check of the Mac's fingerprint reloads once they end)
      if (st && st.huellasPendingDeferredReload && !(await huellasReloadHeld(''))) {
        await chrome.storage.local.remove('huellasPendingDeferredReload');
        setTimeout(() => {
          try {
            chrome.runtime.reload();
          } catch {}
        }, 250);
      }
    } catch {}
  }
}

// The server gave up waiting for an order (its time ran out) and sends the next one for the same documentary
// (supersedesCommandId): the tab still watching the old order stops, loses the order's mark and is reloaded, so Gemini
// stops writing there. Otherwise that tab stays "busy", the next order opens a second tab on the same chat, and the
// old one later hands over a stray «answer» (Video 35, 12/19/2026: 65 characters, 12 minutes after its order).
async function huellasAbandonSupersededOrder(oldCommandIds) {
  // one id, or several separated by commas (the server keeps the last few that ran out of time)
  const ids = String(oldCommandIds || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (!ids.length) return;
  let keys = [];
  try {
    keys = chrome.storage.local.getKeys
      ? await chrome.storage.local.getKeys()
      : Object.keys((await chrome.storage.local.get(null)) || {});
  } catch {}
  keys = keys.filter((k) => String(k).startsWith('huellasRemoteStage_') || String(k).startsWith('huellasRemoteStageCmd_'));
  if (!keys.length) return;
  const marks = (await chrome.storage.local.get(keys).catch(() => null)) || {};
  const abandonedTabs = new Set();
  for (const key of keys) {
    const info = marks[key];
    if (!info || !ids.includes(info.commandId)) continue;
    const isCmdKey = String(key).startsWith('huellasRemoteStageCmd_');
    const tabId = isCmdKey ? Number(info.tabId) || 0 : Number(key.slice('huellasRemoteStage_'.length));
    const toRemove = [key];
    if (info.commandId) toRemove.push(`huellasRemoteStageCmd_${info.commandId}`);
    await chrome.storage.local.remove(toRemove).catch(() => {});
    if (!tabId || abandonedTabs.has(tabId)) continue;
    abandonedTabs.add(tabId);
    // A reload of that order still pending (gemini-content.js, reloadChatWithoutResending) is dropped too, so the
    // reloaded page does not pick the old order up again (supports both legacy and per-token keys)
    try {
      const allKeys = chrome.storage.local.getKeys
        ? await chrome.storage.local.getKeys()
        : Object.keys((await chrome.storage.local.get(null)) || {});
      const watchKeys = allKeys.filter((k) => k === 'huellasGeminiUnpaintedWatch' || String(k).startsWith('huellasGeminiUnpaintedWatch_'));
      if (watchKeys.length) {
        const watches = (await chrome.storage.local.get(watchKeys).catch(() => null)) || {};
        const toDrop = [];
        for (const wk of watchKeys) {
          const rec = watches[wk];
          const recMeta = (rec && rec.meta) || {};
          if (
            rec &&
            Number(recMeta.stageNumber) === Number(info.stageNumber) &&
            String(recMeta.docId || '') === String(info.docId || '') &&
            (!recMeta.remoteCommandId || String(recMeta.remoteCommandId) === String(info.commandId))
          ) {
            toDrop.push(wk);
          }
        }
        if (toDrop.length) await chrome.storage.local.remove(toDrop).catch(() => {});
      }
    } catch {}
    const r = await chrome.tabs.sendMessage(tabId, { target: 'GEMINI', action: 'ABANDON_ORDER' }).catch(() => null);
    let reloaded = false;
    try {
      // Listening before the reload starts, so its "complete" is never missed
      const loaded = waitForGeminiTabLoadComplete(tabId, 20000);
      await chrome.tabs.reload(tabId);
      reloaded = true;
      await loaded;
      await sleep(1500);
    } catch {}
    huellasDebugLog('bg:abandoned-old-order', { tabId, commandId: info.commandId, stopped: Boolean(r && r.ok), reloaded });
  }
}

// A Gemini tab closed in the middle of a server order (Etapa 11's questions, Viral Clips, video/documentary reviews):
// the server learns it now instead of waiting out its time (12/19/2026; stage 975 added 12/26/2026)
async function huellasFailRemoteOrderOfClosedTab(closedTabId) {
  const tabKey = `huellasRemoteStage_${closedTabId}`;
  let allKeys = [];
  try {
    allKeys = chrome.storage.local.getKeys
      ? await chrome.storage.local.getKeys()
      : Object.keys((await chrome.storage.local.get(null)) || {});
  } catch {}
  const cmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
  const st = await chrome.storage.local.get([tabKey, ...cmdKeys]).catch(() => null);
  const entries = [];
  const seenCmdIds = new Set();
  const pushIfNew = (info) => {
    if (!info || !info.commandId || seenCmdIds.has(info.commandId)) return;
    seenCmdIds.add(info.commandId);
    entries.push(info);
  };
  for (const ck of cmdKeys) {
    const rec = st && st[ck];
    if (rec && Number(rec.tabId) === Number(closedTabId)) pushIfNew(rec);
  }
  if (st && st[tabKey]) pushIfNew(st[tabKey]);
  await chrome.storage.local.remove(tabKey).catch(() => {});
  if (typeof huellasGeminiTabReservedUntil !== 'undefined') huellasGeminiTabReservedUntil.delete(closedTabId);
  for (const info of entries) {
    const cmdKey = `huellasRemoteStageCmd_${info.commandId}`;
    const stageNumber = Number((info && info.stageNumber) || 0);
    const expired = Date.now() - Number(info.startedAt || 0) > 2 * 60 * 60 * 1000;
    if (expired) {
      await chrome.storage.local.remove(cmdKey).catch(() => {});
      continue;
    }
    // If Gemini already finished and its captured result is awaiting server confirmation, deliver THAT saved result
    // instead of overwriting it with "tab closed" (and keep cmdKey until the server confirms r.ok).
    if (info.pendingDeliveryBody) {
      const r = await fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(info.pendingDeliveryBody),
      }).catch(() => null);
      if (r && r.ok) {
        await chrome.storage.local.remove(cmdKey).catch(() => {});
        huellasDebugLog('bg:remote-stage-retry-delivered', { tabId: closedTabId, commandId: info.commandId, via: 'tab-closed' });
      }
      continue;
    }
    if (!info || !info.commandId || (stageNumber !== 980 && stageNumber !== 970 && stageNumber !== 975 && stageNumber !== 992)) {
      await chrome.storage.local.remove(cmdKey).catch(() => {});
      continue;
    }
    const payloadObj = {
      remoteCommandId: info.commandId,
      docId: info.docId,
      stageNumber,
      text: '',
      failed: true,
      error: 'Se cerró la pestaña de Gemini con la orden en curso.',
    };
    const r = await fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadObj),
    }).catch(() => null);
    if (r && r.ok) {
      await chrome.storage.local.remove(cmdKey).catch(() => {});
    } else {
      // Server temporarily unreachable: keep the failure under cmdKey so huellasCheckSilentOrderTabs delivers it when back
      await chrome.storage.local
        .set({ [cmdKey]: { ...info, tabId: closedTabId, pendingDeliveryBody: payloadObj, pendingDeliveryAt: Date.now() } })
        .catch(() => {});
    }
    huellasDebugLog('bg:order-tab-closed-reported', { tabId: closedTabId, commandId: info.commandId, stage: stageNumber, delivered: Boolean(r && r.ok) });
  }
}

// A Gemini tab that stopped running its script in the middle of a server order (frozen behind another session's tab
// from 9:29 PM on 12/19/2026, or one that never took the order): no message at all from the tab — not even its
// keep-alive, every 15 s (once a minute at worst in a hidden tab) — for 150 s. The order is answered at once as failed,
// so the server moves on instead of waiting out its 300 s.
const huellasTabLastMsgAt = new Map();
const huellasBgStartedAt = Date.now();
const HUELLAS_SILENT_ORDER_TAB_MS = 150000;
chrome.runtime.onMessage.addListener((_m, sender) => {
  if (sender && sender.tab && sender.tab.id) huellasTabLastMsgAt.set(sender.tab.id, Date.now());
  return false;
});
async function huellasCheckSilentOrderTabs() {
  let keys = [];
  try {
    keys = chrome.storage.local.getKeys
      ? await chrome.storage.local.getKeys()
      : Object.keys((await chrome.storage.local.get(null)) || {});
  } catch {}
  keys = keys.filter((k) => String(k).startsWith('huellasRemoteStage_') || String(k).startsWith('huellasRemoteStageCmd_'));
  if (!keys.length) return;
  const marks = (await chrome.storage.local.get(keys).catch(() => null)) || {};
  const now = Date.now();
  const seenCmdIds = new Set();
  // Scan per-command records first so pendingDeliveryBody is always preferred over a tabKey copy
  keys.sort((a, b) => Number(String(b).startsWith('huellasRemoteStageCmd_')) - Number(String(a).startsWith('huellasRemoteStageCmd_')));
  for (const key of keys) {
    const info = marks[key];
    const stageNumber = Number((info && info.stageNumber) || 0);
    if (!info || !info.commandId || seenCmdIds.has(info.commandId)) continue;
    const isCmdKey = String(key).startsWith('huellasRemoteStageCmd_');
    const tabId = isCmdKey ? Number(info.tabId) || 0 : Number(key.slice('huellasRemoteStage_'.length));
    // Pending result already captured from Gemini while server was restarting: retry HTTP delivery without re-asking Gemini
    if (info.pendingDeliveryBody) {
      seenCmdIds.add(info.commandId);
      const cmdKey = `huellasRemoteStageCmd_${info.commandId}`;
      const tabKey = tabId ? `huellasRemoteStage_${tabId}` : '';
      if (now - Number(info.startedAt || 0) > 2 * 60 * 60 * 1000) {
        const drop = [cmdKey];
        if (tabKey) {
          const cur = await chrome.storage.local.get(tabKey).catch(() => null);
          if (cur && cur[tabKey] && cur[tabKey].commandId === info.commandId) drop.push(tabKey);
        }
        await chrome.storage.local.remove(drop).catch(() => {});
        continue;
      }
      const r = await fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(info.pendingDeliveryBody),
      }).catch(() => null);
      if (r && r.ok) {
        const drop = [cmdKey];
        if (tabKey) {
          const cur = await chrome.storage.local.get(tabKey).catch(() => null);
          if (cur && cur[tabKey] && cur[tabKey].commandId === info.commandId) drop.push(tabKey);
        }
        await chrome.storage.local.remove(drop).catch(() => {});
        if (tabId && typeof huellasGeminiTabReservedUntil !== 'undefined') huellasGeminiTabReservedUntil.delete(tabId);
        huellasDebugLog('bg:remote-stage-retry-delivered', { tabId, commandId: info.commandId, stage: stageNumber });
      }
      continue;
    }
    if (stageNumber !== 980 && stageNumber !== 970 && stageNumber !== 975 && stageNumber !== 992) continue;
    // (a background just restarted has heard nothing yet: it counts from its own start)
    const last = Math.max(Number(info.startedAt) || 0, huellasTabLastMsgAt.get(tabId) || 0, huellasBgStartedAt);
    if (!tabId || now - last < HUELLAS_SILENT_ORDER_TAB_MS) continue;
    seenCmdIds.add(info.commandId);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const silentS = Math.round((now - last) / 1000);
    const outcome = await forwardRemoteStageResultIfAny(
      {
        stageNumber,
        remoteCommandId: info.commandId,
        text: '',
        failed: true,
        error: `La pestaña de Gemini no dio señales en ${silentS} s (congelada u oculta): la orden no se envió o no se leyó.`,
      },
      { tab: { id: tabId, url: (tab && tab.url) || '' } }
    ).catch(() => null);
    // Free non-Etapa-1 parallel reservation and stop ticks so a frozen 975/992 review tab closes after its margin
    try {
      const paKey = `huellasParallelAnalysis_${tabId}`;
      const pa = await chrome.storage.local.get(paKey).catch(() => null);
      if (pa && pa[paKey] && !pa[paKey].videoAnalysisId) {
        await chrome.storage.local.remove(paKey).catch(() => {});
      }
      if (typeof huellasGeminiTickTabs !== 'undefined') huellasGeminiTickTabs.delete(tabId);
      if (typeof huellasMarkWorkTabEnded === 'function') huellasMarkWorkTabEnded(tabId, true);
    } catch {}
    huellasDebugLog('bg:order-tab-silent', { tabId, commandId: info.commandId, stage: stageNumber, silentS, active: tab ? Boolean(tab.active) : null, saved: Boolean(outcome && outcome.saved) });
  }
}
setInterval(() => {
  void huellasCheckSilentOrderTabs().catch(() => {});
}, 30000);

async function runPendingGeminiCommandOrder(cmd) {
  if (!cmd || !cmd.action) return;
  // Rescue of a language thumbnail (12/14/2026): Gemini made the picture but its capture never reached the app
  // (the watch stopped). The picture is still in the tab that took the order: only that tab is asked, and only
  // for the image of its last answer.
  if (cmd.action === 'SCAN_GEMINI_THUMBNAILS') {
    let tabs = [];
    try {
      tabs = await filterOutExternalAskTabs(await chrome.tabs.query({ url: 'https://gemini.google.com/*' }));
    } catch {}
    const recent = tabs
      .filter((t) => t && t.id && Date.now() - Number(huellasGeminiTabAssignedAt.get(t.id) || 0) < 15 * 60 * 1000)
      .sort((a, b) => Number(huellasGeminiTabAssignedAt.get(b.id) || 0) - Number(huellasGeminiTabAssignedAt.get(a.id) || 0));
    const tab = recent[0];
    huellasDebugLog('bg:thumb-rescue', { docId: cmd.docId, tabId: tab ? tab.id : null, candidates: recent.length });
    if (!tab) return;
    await ensureScriptInjected(tab.id, 'gemini-content.js');
    await sleep(150);
    const r = await chrome.tabs
      .sendMessage(tab.id, { target: 'GEMINI', ...cmd, quietIfNone: true, lastResponseOnly: true })
      .catch(() => null);
    huellasDebugLog('bg:thumb-rescue-result', { docId: cmd.docId, tabId: tab.id, handled: Boolean(r && r.handled) });
    return;
  }
  let targetTab = null;
  let finalCmd = cmd;

  if (cmd.action === 'SEND_PROMPT' && cmd.supersedesCommandId) await huellasAbandonSupersededOrder(cmd.supersedesCommandId);
  if (cmd.action === 'SEND_PROMPT') {
    const presence = await getHuellasBrowserProfilePresence().catch(() => null);
    const anchorWinId =
      presence && typeof presence.anchorWindowId === 'number' ? presence.anchorWindowId : null;
    const resolved = await acquireGeminiTargetTabWithWindowPolicy(cmd, anchorWinId);
    targetTab = resolved.targetTab;
    finalCmd = resolved.finalPayload || cmd;
  }

  if (!targetTab || !targetTab.id) {
    // A parallel review tab (975 / 992) or standalone new-chat remote order (980) must NEVER fall back to reusing an
    // arbitrary existing/user Gemini tab (which would cross answers or stay open forever): open a dedicated work tab or fail cleanly.
    const needsDedicatedTab = Boolean(cmd.parallelNewTab || isStandaloneRemoteTextOrder(cmd));
    if (needsDedicatedTab) {
      targetTab = await huellasOpenWorkTab('https://gemini.google.com/app').catch(() => null);
      if (targetTab && targetTab.id) {
        const closeAfter = Boolean(cmd.closeTabAfterAnswer || isStandaloneRemoteTextOrder(cmd));
        await chrome.storage.local
          .set({
            [`huellasParallelAnalysis_${targetTab.id}`]: {
              videoAnalysisId: String(cmd.videoAnalysisId || ''),
              stageNumber: Number(cmd.stageNumber) || 0,
              ...(closeAfter ? { closeAfterAnswer: true } : {}),
              startedAt: Date.now(),
            },
          })
          .catch(() => {});
        await chrome.tabs.update(targetTab.id, { autoDiscardable: false }).catch(() => {});
        await waitForGeminiTabLoadComplete(targetTab.id, 16000);
        await sleep(2200);
        targetTab = (await chrome.tabs.get(targetTab.id).catch(() => null)) || targetTab;
        finalCmd = {
          ...finalCmd,
          parallelNewTab: true,
          ...(closeAfter ? { closeTabAfterAnswer: true } : {}),
        };
      } else if (cmd.remoteStage && (cmd.remoteCommandId || cmd.commandId)) {
        await fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            remoteCommandId: cmd.remoteCommandId || cmd.commandId,
            docId: cmd.docId || '',
            stageNumber: Number(cmd.stageNumber) || 0,
            text: '',
            failed: true,
            error: 'No se pudo abrir una pestaña de trabajo dedicada de Gemini para la revisión.',
          }),
        }).catch(() => {});
        return;
      }
    }
  }

  if (!targetTab || !targetTab.id) {
    const rawGeminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    // (never a Gemini tab of the Huellas Master window: work-tabs.js)
    const geminiTabs = await huellasTabsOutsideAppWindows(await filterOutExternalAskTabs(rawGeminiTabs));
    const { targetChatId } = await resolveDesiredGeminiChatTarget(cmd);
    targetTab =
      (targetChatId &&
        geminiTabs.find((t) => extractGeminiAppChatId(t.url || '') === targetChatId)) ||
      geminiTabs[0] ||
      null;
    if (!targetTab || !targetTab.id) {
      const initialUrl = targetChatId
        ? `https://gemini.google.com/app/${targetChatId}`
        : 'https://gemini.google.com/notebook/5989f0d1-34c7-480e-af01-07f2ef1ee39f';
      // (in the work window: work-tabs.js)
      targetTab = await huellasOpenWorkTab(initialUrl).catch(() => null);
      if (targetTab && targetTab.id) {
        await waitForGeminiTabLoadComplete(targetTab.id, 16000);
        await sleep(2200);
        targetTab = (await chrome.tabs.get(targetTab.id).catch(() => null)) || targetTab;
      }
    }
    if (cmd.action === 'SEND_PROMPT' && targetTab && targetTab.id) {
      finalCmd = await prePositionGeminiTabForOrder(targetTab, cmd);
    }
  }

  if (!targetTab || !targetTab.id) return;
  const tabId = targetTab.id;
  huellasGeminiTabAssignedAt.set(tabId, Date.now());
  if (typeof huellasWorkTabUsed === 'function') huellasWorkTabUsed(tabId);
  // An older order's mark never stays on the tab: its answer could be taken for this one's (12/07/2026)
  if (!finalCmd.remoteStage) await chrome.storage.local.remove(`huellasRemoteStage_${tabId}`).catch(() => {});
  if (finalCmd.remoteStage) {
    await huellasForgetGeminiOrderOrigin(tabId);
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    const tabKey = `huellasRemoteStage_${tabId}`;
    const cmdId = String(finalCmd.remoteCommandId || finalCmd.commandId || '').trim();
    const prevSt = await chrome.storage.local.get(tabKey).catch(() => null);
    const prevInfo = prevSt && prevSt[tabKey];
    const nextInfo = {
      commandId: cmdId,
      tabId,
      docId: finalCmd.docId,
      stageNumber: finalCmd.stageNumber,
      isDeepResearch: Boolean(finalCmd.enableDeepResearch),
      replacesDeletedChat: Boolean(finalCmd.replacesDeletedChat),
      startedAt: Date.now(),
    };
    const toSave = { [tabKey]: nextInfo };
    if (cmdId) toSave[`huellasRemoteStageCmd_${cmdId}`] = nextInfo;
    // Preserve any prior unanswered order on this tab under its own commandId key so answers can never cross
    if (prevInfo && prevInfo.commandId && prevInfo.commandId !== cmdId) {
      toSave[`huellasRemoteStageCmd_${prevInfo.commandId}`] = { ...prevInfo, tabId: prevInfo.tabId || tabId };
    }
    await chrome.storage.local.set(toSave).catch(() => {});
  }
  // Orders that arrive through the Mac (iPhone, pages without the extension) find the Gemini tab hidden most
  // of the time: keep it awake until the order has been sent, without taking the user's tab away.
  if (finalCmd.action === 'SEND_PROMPT') {
    // a clip review (992) or parallel standalone script review (980) is a text answer that Gemini finishes in the
    // background: it never takes the front, where it would cover the picture of the next clip being made
    if (Number(finalCmd.stageNumber) !== 992 && !(Number(finalCmd.stageNumber) === 980 && finalCmd.parallelNewTab)) {
      await huellasShowGeminiOrderTab(tabId, finalCmd.stageNumber);
    }
    await huellasEnsureGeminiTabAwake(tabId, {
      stage: finalCmd.stageNumber,
      reason: 'remote-order',
      allowFront: false,
      maxWaitMs: 12000,
    });
  }
  await ensureScriptInjected(tabId, 'gemini-content.js');
  await sleep(250);
  // A parallel video analysis runs in a background tab: keep its timers alive
  if (finalCmd.parallelNewTab) huellasStartGeminiTicks(tabId);
  await chrome.tabs.sendMessage(tabId, {
    target: 'GEMINI',
    ...finalCmd,
  });
}

// Answer of a parallel video analysis (Etapa 1): stored in the Mac server's library, then its tab is closed
async function storeParallelVideoAnalysisIfAny(message, sender) {
  const tabId = sender?.tab?.id;
  if (!tabId) return false;
  const key = `huellasParallelAnalysis_${tabId}`;
  let rec = null;
  try {
    const st = await chrome.storage.local.get(key);
    rec = st && st[key];
  } catch {}
  if (!rec || !rec.videoAnalysisId) return false;
  if (message.isPartialContinuation) return true;
  if (rec.closing) return true;
  // Keep the tab reserved (busy) until it is closed, so no other order can take it in the meantime
  await chrome.storage.local.set({ [key]: { ...rec, closing: true, startedAt: Date.now() } }).catch(() => {});
  const text = String(message.text || '').trim();
  let saved = false;
  for (let attempt = 0; attempt < 6 && !saved; attempt++) {
    try {
      const r = await fetch('http://localhost:4200/api/youtube/video-analysis/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          text.length > 40
            ? { videoId: rec.videoAnalysisId, text }
            : { videoId: rec.videoAnalysisId, error: text ? `Gemini respondió: ${text}` : 'Respuesta vacía de Gemini.' }
        ),
      });
      saved = r.ok;
    } catch {}
    if (!saved) await sleep(1500);
  }
  huellasGeminiTickTabs.delete(tabId);
  // Close the tab (never the last Gemini tab); the reservation ends when the tab is gone or stays as the last one
  setTimeout(async () => {
    const allGem = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
    if (allGem.length > 1) await chrome.tabs.remove(tabId).catch(() => {});
    await chrome.storage.local.remove(key).catch(() => {});
  }, 1500);
  return true;
}

// The reviews of finished videos (stage 975 without a videoAnalysisId) reserve their tab the same way, but nothing ended
// that reservation: the tab counted as busy for its whole 40 minutes and stayed open 43 after every review (12/26/2026,
// the user: «por qué se han quedado tantas pestañas de gemini abiertas?»). It ends now when the page says that very
// order is over — its final answer or an error — and work-tabs.js closes the tab after its usual margin.
// Not an end: a partial answer, a retry or a reload of the chat (the page reports those as WORKING / GENERATING), the
// Etapa 11 texts a page finds by itself when it loads, or the message of an order of another stage. From here on the
// page itself says whether Gemini is still writing (isGeminiTabCurrentlyBusy), so no other order takes the tab before.
// Etapa 1's analyses are not touched: storeParallelVideoAnalysisIfAny saves them and closes their tab.
function huellasParallelOrderEndReason(message) {
  if (!message) return '';
  if (message.type === 'GEMINI_RESPONSE_READY') {
    if (message.isPartialContinuation) return '';
    return /^(?:AUTO_RECOVER|MANUAL_GRAB)/.test(String(message.taskType || '')) ? '' : 'answer';
  }
  if (message.type === 'BRIDGE_STATUS' && message.service === 'GEMINI' && message.status === 'ERROR') return 'error';
  // the order broke before it was sent: the page only lets its tab go, without a status
  if (message.type === 'GEMINI_RELEASE_AWAKE' && message.why === 'order-exception') return 'exception';
  return '';
}
async function huellasEndParallelReservation(message, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  const why = huellasParallelOrderEndReason(message);
  if (!tabId || !why) return false;
  const key = `huellasParallelAnalysis_${tabId}`;
  const st = await chrome.storage.local.get(key).catch(() => null);
  const rec = st && st[key];
  if (!rec || rec.videoAnalysisId) return false;
  if (why !== 'exception' && rec.stageNumber && Number(message.stageNumber) !== Number(rec.stageNumber)) return false;
  await chrome.storage.local.remove(key).catch(() => {});
  if (typeof huellasGeminiTabReservedUntil !== 'undefined') huellasGeminiTabReservedUntil.delete(tabId);
  huellasDebugLog('bg:review-tab-free', { tabId, why, heldMin: Math.round((Date.now() - Number(rec.startedAt || 0)) / 6000) / 10 });
  if (rec.closeAfterAnswer && typeof huellasWorkTabs !== 'undefined' && huellasWorkTabs.has(tabId)) {
    huellasGeminiTickTabs.delete(tabId);
    setTimeout(() => {
      if (typeof huellasCloseWorkTab === 'function') {
        void huellasCloseWorkTab(tabId).catch(() => {});
      } else {
        void chrome.tabs.remove(tabId).catch(() => {});
      }
    }, 1500);
  }
  return true;
}
chrome.runtime.onMessage.addListener((message, sender) => {
  void huellasEndParallelReservation(message, sender).catch(() => {});
  return false;
});

// A closed tab never keeps a parallel-analysis reservation (tab ids can repeat after Chrome restarts)
chrome.tabs.onRemoved.addListener((closedTabId) => {
  chrome.storage.local.remove(`huellasParallelAnalysis_${closedTabId}`).catch(() => {});
  void huellasFailRemoteOrderOfClosedTab(closedTabId).catch(() => {});
});

async function forwardRemoteStageResultIfAny(message, sender) {
  const tabId = sender?.tab?.id;
  if (!tabId) return { isRemote: false };
  const tabKey = `huellasRemoteStage_${tabId}`;
  const msgCmdId = String((message && (message.remoteCommandId || message.commandId)) || '').trim();
  const cmdKey = msgCmdId ? `huellasRemoteStageCmd_${msgCmdId}` : '';
  let info = null;
  let tabInfo = null;
  try {
    if (cmdKey) {
      const st = await chrome.storage.local.get([cmdKey, tabKey]);
      tabInfo = (st && st[tabKey]) || null;
      // Strict per-commandId match: NEVER deliver one order's answer to another commandId on the same tab!
      info = (st && st[cmdKey]) || (tabInfo && tabInfo.commandId === msgCmdId ? tabInfo : null);
    } else {
      // Unidentified message (no remoteCommandId): reject and keep all records whenever >1 live order belongs to this tab!
      let allKeys = [];
      try {
        allKeys = chrome.storage.local.getKeys
          ? await chrome.storage.local.getKeys()
          : Object.keys((await chrome.storage.local.get(null)) || {});
      } catch {}
      const allCmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
      const st = await chrome.storage.local.get([tabKey, ...allCmdKeys]);
      tabInfo = (st && st[tabKey]) || null;
      const now = Date.now();
      const live = new Map();
      const addLive = (rec) => {
        if (rec && rec.commandId && now - Number(rec.startedAt || 0) <= 2 * 60 * 60 * 1000) {
          live.set(rec.commandId, rec);
        }
      };
      if (tabInfo) addLive(tabInfo);
      for (const ck of allCmdKeys) {
        const rec = st && st[ck];
        if (rec && Number(rec.tabId) === Number(tabId)) addLive(rec);
      }
      if (live.size > 1) {
        huellasDebugLog('bg:remote-stage-ambiguous-dropped', { tabId, count: live.size, stage: Number(message && message.stageNumber) || 0 });
        return { isRemote: false, ambiguous: true };
      }
      info = live.size === 1 ? Array.from(live.values())[0] : tabInfo;
    }
  } catch {}
  if (!info || !info.commandId) return { isRemote: false };
  if (info.tabId && Number(info.tabId) !== Number(tabId)) return { isRemote: false };
  if (Date.now() - Number(info.startedAt || 0) > 2 * 60 * 60 * 1000) {
    if (!message.isPartialContinuation) {
      const dropExpired = [`huellasRemoteStageCmd_${info.commandId}`];
      if (tabInfo && tabInfo.commandId === info.commandId) dropExpired.push(tabKey);
      await chrome.storage.local.remove(dropExpired).catch(() => {});
    }
    return { isRemote: false };
  }
  const payloadObj = {
    remoteCommandId: info.commandId,
    docId: info.docId,
    stageNumber: message.stageNumber || info.stageNumber,
    isDeepResearch: Boolean(info.isDeepResearch),
    replacesDeletedChat: Boolean(info.replacesDeletedChat),
    isPartialContinuation: Boolean(message.isPartialContinuation),
    continuationRound: Number(message.continuationRound || 0),
    text: message.text || '',
    ...(message.rateLimited ? { rateLimited: true } : {}),
    ...(message.failed ? { failed: true, error: String(message.error || '').slice(0, 300), heliumTried: Boolean(message.heliumTried) } : {}),
    chatUrl: sender?.tab?.url || '',
  };
  const body = JSON.stringify(payloadObj);
  const resolvedCmdKey = `huellasRemoteStageCmd_${info.commandId}`;
  // Persist the captured result BEFORE sending and do NOT delete order records until the server confirms r.ok:
  // if the server is restarting, huellasCheckSilentOrderTabs retries HTTP delivery without re-asking Gemini.
  if (!message.isPartialContinuation) {
    const pendingRec = {
      ...info,
      tabId: info.tabId || tabId,
      pendingDeliveryBody: payloadObj,
      pendingDeliveryAt: Date.now(),
    };
    const toPersist = { [resolvedCmdKey]: pendingRec };
    if (tabInfo && tabInfo.commandId === info.commandId) toPersist[tabKey] = pendingRec;
    await chrome.storage.local.set(toPersist).catch(() => {});
  }
  let saved = false;
  for (let attempt = 0; attempt < 6 && !saved; attempt++) {
    try {
      const r = await fetch('http://localhost:4200/api/gemini-web/remote-stage-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      if (r.ok) {
        saved = true;
        break;
      }
    } catch {}
    await sleep(5000 * (attempt + 1));
  }
  // Delete records ONLY after server confirmation (keep tab marker alive during Stage 8 continuations)
  if (saved && !message.isPartialContinuation) {
    const toRemove = [resolvedCmdKey];
    try {
      const curTabSt = await chrome.storage.local.get(tabKey);
      if (curTabSt && curTabSt[tabKey] && curTabSt[tabKey].commandId === info.commandId) toRemove.push(tabKey);
    } catch {
      if (tabInfo && tabInfo.commandId === info.commandId) toRemove.push(tabKey);
    }
    await chrome.storage.local.remove(toRemove).catch(() => {});
    if (typeof huellasGeminiTabReservedUntil !== 'undefined') huellasGeminiTabReservedUntil.delete(tabId);
  }
  return { isRemote: true, saved, ...(saved ? {} : { pendingRetry: true }), docId: info.docId };
}

async function inspectGeminiTabLatestResponse(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const stopSelectors = [
          'button[aria-label*="Stop" i]',
          'button[aria-label*="Detener" i]',
          'button[aria-label*="Interrumpir" i]',
          'button.stop-button',
          'button.send-button.stop',
          '.send-button-container.stop button',
        ];
        let generating = false;
        for (const sel of stopSelectors) {
          if (isVisible(document.querySelector(sel))) {
            generating = true;
            break;
          }
        }
        if (
          !generating &&
          document.querySelectorAll(
            'model-response[is-streaming="true"], message-content[is-streaming="true"], .markdown.streaming, model-response mat-progress-bar, model-response mat-spinner'
          ).length > 0
        ) {
          generating = true;
        }
        const nodes = document.querySelectorAll('model-response, [data-message-author-role="model"]');
        const count = nodes.length;
        let text = '';
        let hasActionBar = false;
        if (count > 0) {
          const lastNode = nodes[count - 1];
          hasActionBar = Boolean(
            lastNode.querySelector(
              'message-actions, .message-actions, button[aria-label*="Copiar" i], button[aria-label*="Copy" i], mat-icon[fonticon*="thumb_up" i], mat-icon[data-mat-icon-name*="thumb_up" i], mat-icon[fonticon*="content_copy" i], mat-icon[data-mat-icon-name*="content_copy" i]'
            )
          );
          const msgContents = Array.from(
            lastNode.querySelectorAll('message-content, .model-response-text')
          ).filter(
            (n, idx, arr) =>
              !n.closest('model-thoughts, .thoughts-container, .thoughts-content, [data-test-id*="thought" i]') &&
              !arr.some((other) => other !== n && other.contains(n))
          );
          if (msgContents.length > 0) {
            text = msgContents
              .map((mc) => {
                const c = mc.cloneNode(true);
                c.querySelectorAll(
                  'model-thoughts, .thoughts-container, .thoughts-content, [data-test-id*="thought" i], message-actions, .message-actions, button, script, style, svg'
                ).forEach((el) => el.remove());
                return (c.innerText || c.textContent || '').trim();
              })
              .filter(Boolean)
              .join('\n\n')
              .replace(/^(?:Gemini said|Gemini dijo)\s*/i, '')
              .trim();
          }
          // If <model-response> exists but <message-content> is still empty, Argon High is still in the thinking phase
          if (!text && !hasActionBar) {
            generating = true;
          }
        }
        const userQueries = document.querySelectorAll(
          'user-query, [data-message-author-role="user"]'
        ).length;
        const hasComposer = Boolean(
          document.querySelector(
            'rich-textarea div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea'
          )
        );
        let blockReason = '';
        const curUrl = window.location.href || '';
        if (/accounts\.google\.com|\/ServiceLogin/i.test(curUrl)) {
          blockReason = 'Gemini Web requiere iniciar sesión en Google Chrome (https://gemini.google.com/app).';
        } else if (
          document.querySelector(
            'iframe[src*="recaptcha" i], iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], #challenge-running, #cf-challenge-running, [data-testid*="captcha" i]'
          )
        ) {
          blockReason =
            'Gemini Web mostró una verificación de seguridad / CAPTCHA en el navegador. Complétala manualmente en Chrome.';
        } else if (!hasComposer) {
          const signInBtn = Array.from(document.querySelectorAll('a, button')).find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /^(sign\s*in|iniciar\s+sesi[oó]n|acceder)$/i.test(t);
          });
          if (signInBtn) {
            blockReason =
              'No hay sesión iniciada en Gemini Web dentro del navegador donde está abierto Huellas Master (https://gemini.google.com/app).';
          }
        }
        let modeLabel = '';
        const modeBtn =
          document.querySelector(
            'bard-mode-switcher button, [data-test-id="bard-mode-menu-button"], [data-test-id*="bard-mode" i] button, button[data-test-id*="bard-mode" i], button.input-area-switch, button[aria-label*="mode picker" i], button[aria-label*="selector de modo" i]'
          ) || null;
        if (modeBtn) {
          const innerBtn = modeBtn.matches('button') ? null : modeBtn.querySelector('button');
          const aria = ((modeBtn.getAttribute('aria-label') || '') || (innerBtn && innerBtn.getAttribute('aria-label')) || '')
            .replace(/\s+/g, ' ')
            .trim();
          const inner = (modeBtn.innerText || modeBtn.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/([a-z])([A-Z])/g, '$1 $2');
          modeLabel = [aria, inner].filter(Boolean).join(' · ');
        }
        return {
          generating,
          count,
          userQueries,
          hasComposer,
          blockReason,
          modeLabel,
          text,
          hasActionBar,
          url: window.location.href,
        };
      },
    });
    return (results && results[0] && results[0].result) || null;
  } catch {
    return null;
  }
}

async function forceSubmitPromptInGeminiTab(tabId, rawPrompt) {
  const cleanPrompt = String(rawPrompt || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('   |   ')
    .trim();
  if (!tabId || !cleanPrompt) return false;

  try {
    // Step 1: Close any stuck CDK overlay backdrop & inject/click in MAIN world
    const mainRes = await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [cleanPrompt],
        func: (promptText) => {
          try {
            document
              .querySelectorAll('.cdk-overlay-backdrop')
              .forEach((b) => b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
          } catch {}

          const inputEl = document.querySelector(
            'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea'
          );
          if (!inputEl) return { ok: false, reason: 'no_input' };

          const findSendBtn = () => {
            const sels = [
              'button.send-button:not([disabled]):not([aria-disabled="true"])',
              '.send-button-container button:not([disabled]):not([aria-disabled="true"])',
              'button[data-test-id*="send" i]:not([disabled]):not([aria-disabled="true"])',
              'button[aria-label*="Send message" i]:not([disabled]):not([aria-disabled="true"])',
              'button[aria-label*="Enviar mensaje" i]:not([disabled]):not([aria-disabled="true"])',
              'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
              'button[aria-label*="Enviar" i]:not([disabled]):not([aria-disabled="true"])',
            ];
            for (const s of sels) {
              const b = document.querySelector(s);
              if (!b || b.offsetParent === null) continue;
              // Never the Stop button (same element as Send while Gemini answers)
              const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''} ${
                typeof b.className === 'string' ? b.className : ''
              }`.toLowerCase();
              if (/\bstop\b|detener|interrumpir|\bcancel/.test(lbl)) continue;
              if (b.querySelector('.stop-icon, mat-icon[data-mat-icon-name*="stop" i], mat-icon[fonticon*="stop" i]')) continue;
              return b;
            }
            return null;
          };

          inputEl.focus();
          const richHost = inputEl.closest('rich-textarea');
          const quillInst = inputEl.__quill || (richHost && richHost.__quill);
          if (quillInst && typeof quillInst.setText === 'function') {
            try {
              quillInst.setText(promptText, 'user');
            } catch {}
          }

          try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(inputEl);
            sel.removeAllRanges();
            sel.addRange(range);
            const dt = new DataTransfer();
            dt.setData('text/plain', promptText);
            inputEl.dispatchEvent(
              new ClipboardEvent('paste', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clipboardData: dt,
              })
            );
          } catch {}

          if (!findSendBtn()) {
            try {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(inputEl);
              sel.removeAllRanges();
              sel.addRange(range);
              document.execCommand('insertText', false, promptText);
            } catch {}
          }

          const curTxt = (inputEl.value ?? inputEl.innerText ?? inputEl.textContent ?? '').trim();
          if (!curTxt || curTxt.length < Math.min(15, promptText.length)) {
            let p = inputEl.querySelector('p');
            if (!p) {
              p = document.createElement('p');
              inputEl.appendChild(p);
            }
            p.textContent = promptText;
          }
          inputEl.classList.remove('ql-blank');
          for (const t of [inputEl, richHost].filter(Boolean)) {
            t.dispatchEvent(
              new InputEvent('beforeinput', {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: 'insertText',
                data: promptText,
              })
            );
            t.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: 'insertText',
                data: promptText,
              })
            );
            t.dispatchEvent(new Event('change', { bubbles: true }));
          }

          const sendBtn = findSendBtn();
          if (sendBtn) {
            sendBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            sendBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            sendBtn.click();
          } else {
            inputEl.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }

          const r = inputEl.getBoundingClientRect();
          const sb = sendBtn ? sendBtn.getBoundingClientRect() : null;
          return {
            ok: true,
            clickedSend: Boolean(sendBtn),
            inputX: Math.round(r.left + Math.min(80, Math.max(12, r.width / 3))),
            inputY: Math.round(r.top + Math.max(10, r.height / 2)),
            sendX: sb ? Math.round(sb.left + sb.width / 2) : 0,
            sendY: sb ? Math.round(sb.top + sb.height / 2) : 0,
          };
        },
      })
      .catch(() => null);

    await sleep(650);
    const snapAfterMain = await inspectGeminiTabLatestResponse(tabId);
    if (
      snapAfterMain &&
      (snapAfterMain.userQueries > 0 || snapAfterMain.count > 0 || snapAfterMain.generating)
    ) {
      return true;
    }

    // Step 2: Hardware CDP fallback (works in unfocused windows where synthetic events are ignored)
    const coords = (mainRes && mainRes[0] && mainRes[0].result) || null;
    const target = { tabId };
    let attached = false;
    try {
      await Promise.race([
        chrome.debugger.attach(target, '1.3'),
        sleep(500).then(() => {
          throw new Error('attach_timeout');
        }),
      ]);
      attached = true;
    } catch {
      if (await cdpSendWithTimeout(target, 'Runtime.evaluate', { expression: '1' }, 400)) {
        attached = true;
      }
    }
    if (attached) {
      try {
        await sleep(250);
        // Dismiss any overlay with Escape first
        await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        });
        await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        });
        await sleep(120);

        if (coords && coords.inputX > 0 && coords.inputY > 0) {
          await dispatchHardwareClick(target, coords.inputX, coords.inputY).catch(() => {});
          await sleep(120);
        }

        // Clear any uncommitted text and insert via CDP Input.insertText (trusted input)
        await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const el = document.querySelector(
                'rich-textarea div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea'
              );
              if (!el) return;
              el.focus();
              try {
                const s = window.getSelection();
                const r = document.createRange();
                r.selectNodeContents(el);
                s.removeAllRanges();
                s.addRange(r);
                document.execCommand('delete', false);
              } catch {}
            },
          })
          .catch(() => {});

        await cdpSendWithTimeout(target, 'Input.insertText', { text: cleanPrompt }, 800);
        await sleep(300);

        // Click the newly-enabled send button directly in MAIN world first (works even in background/occluded tabs!),
        // and return coordinates in case hardware click fallback is also needed.
        const sbRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const b = document.querySelector(
                'button.send-button:not([disabled]):not([aria-disabled="true"]), .send-button-container button:not([disabled]):not([aria-disabled="true"]), button[data-test-id*="send" i]:not([disabled]):not([aria-disabled="true"]), button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"]), button[aria-label*="Enviar" i]:not([disabled]):not([aria-disabled="true"])'
              );
              if (!b) return null;
              try {
                b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                b.click();
              } catch {}
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return { clickedDom: true, x: 0, y: 0 };
              return { clickedDom: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            },
          })
          .catch(() => null);
        const sbCoords = (sbRes && sbRes[0] && sbRes[0].result) || null;
        await sleep(450);
        const snapAfterDomClick = await inspectGeminiTabLatestResponse(tabId);
        const alreadySubmitted = Boolean(
          snapAfterDomClick &&
            (snapAfterDomClick.userQueries > 0 || snapAfterDomClick.count > 0 || snapAfterDomClick.generating)
        );
        if (!alreadySubmitted) {
          if (sbCoords && sbCoords.x > 0 && sbCoords.y > 0) {
            await dispatchHardwareClick(target, sbCoords.x, sbCoords.y).catch(() => {});
          } else {
            await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', {
              type: 'rawKeyDown',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            });
            await cdpSendWithTimeout(target, 'Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            });
          }
        }
      } finally {
        await chrome.debugger.detach(target).catch(() => {});
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function runExternalGeminiAskOrder(task) {
  if (task.prompt === '__READ_CURRENT__') {
    const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    const preferredTab =
      (activeExternalAskTabId && geminiTabs.find((t) => t.id === activeExternalAskTabId)) ||
      geminiTabs[geminiTabs.length - 1] ||
      geminiTabs[0] ||
      null;
    if (!preferredTab || !preferredTab.id) {
      await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: task.id, ok: false, error: 'No hay pestaña de Gemini abierta.' }),
      }).catch(() => {});
      return;
    }
    const snap = await inspectGeminiTabLatestResponse(preferredTab.id);
    await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: task.id,
        ok: Boolean(snap && snap.text),
        response: (snap && snap.text) || '',
        chatUrl: (snap && snap.url) || preferredTab.url || '',
      }),
    }).catch(() => {});
    return;
  }

  activeExternalAskCount += 1;
  let createdWindowId = null;
  let tabId = null;
  try {
    const opened = await createTemporaryTabInAppWindow('https://gemini.google.com/app');
    createdWindowId = opened.createdWindowId;
    tabId = opened.tabId;

    await registerActiveExternalAskWindow(task.id, createdWindowId, tabId);
    fetch('http://localhost:4200/api/gemini-web/ask-external-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        windowId: createdWindowId,
        tabId,
        hasAppWindow: opened.hasAppWindow,
        hasWorkspace: true,
      }),
    }).catch(() => {});

    // Wait until the new Gemini window/tab finishes loading https://gemini.google.com/app AND mounts the composer
    for (let w = 0; w < 35; w++) {
      await sleep(400);
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tInfo && tInfo.status === 'complete') {
        if (/accounts\.google\.com|\/ServiceLogin/i.test(tInfo.url || '') && w >= 4) {
          await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: false,
              chatUrl: tInfo.url || '',
              error: 'Gemini Web requiere iniciar sesión en Google Chrome (https://gemini.google.com/app).',
            }),
          }).catch(() => {});
          return;
        }
        if (/^https:\/\/gemini\.google\.com\/app/.test(tInfo.url || '')) {
          const snapReady = await inspectGeminiTabLatestResponse(tabId);
          if (snapReady && snapReady.blockReason && w >= 4) {
            await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: false,
                chatUrl: snapReady.url || tInfo.url || '',
                error: snapReady.blockReason,
              }),
            }).catch(() => {});
            return;
          }
          if (snapReady && snapReady.hasComposer) {
            break;
          }
        }
      }
    }
    await sleep(600);

    const resolvedTargetModel = String(task.targetModel || 'HELIUM').trim().toUpperCase();
    const isQuickTarget = false;
    const isHighTarget = true;
    // Every Gemini order now runs on Helium + Thinking level High (user decision 12/20/2026)
    const expectedCanonicalModel = 'Helium';
    const isExpectedModeLabel = (rawLbl) => {
      const lbl = String(rawLbl || '');
      if (lbl !== undefined) {
        return /\bhelium\b/i.test(lbl) && !/\b(carbon|neon|hydrogen|argon)\b/i.test(lbl);
      }
      if (isQuickTarget) {
        return (
          /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|flash)\b/i.test(lbl) &&
          !/\b(carbon|argon|pro|high|alto|medium|medio|low|bajo)\b/i.test(lbl)
        );
      }
      if (isHighTarget) {
        return (
          /\b(carbon|argon)\b/i.test(lbl) &&
          /\b(high|alto)\b/i.test(lbl) &&
          !/\b(low|bajo|flash|quick\s*answers?)\b/i.test(lbl)
        );
      }
      return (
        /\b(carbon|argon)\b/i.test(lbl) &&
        /\b(low|bajo)\b/i.test(lbl) &&
        !/\b(high|alto|medium|medio|flash|quick\s*answers?)\b/i.test(lbl)
      );
    };

    const orderPayload = {
      target: 'GEMINI',
      action: 'ASK_EXTERNAL_CARBON_HIGH',
      targetModel: 'HELIUM',
      thinkingLevel: 'HIGH',
      requestId: task.id,
      prompt: task.prompt,
    };
    let deliveredAck = false;
    for (let tryIdx = 0; tryIdx < 10; tryIdx++) {
      await ensureScriptInjected(tabId, 'gemini-content.js');
      await sleep(350);
      const ack = await chrome.tabs.sendMessage(tabId, orderPayload).catch(() => null);
      if (ack && ack.handled) {
        deliveredAck = true;
        break;
      }
      await sleep(450);
    }

    if (!deliveredAck) {
      const snapCheck = await inspectGeminiTabLatestResponse(tabId);
      const lbl = String((snapCheck && snapCheck.modeLabel) || '');
      if (!isExpectedModeLabel(lbl)) {
        await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            verifiedModel: lbl || 'sin_confirmar',
            error: `No se pudo inyectar el selector de ${expectedCanonicalModel} en Gemini Web (quedó en "${
              lbl || 'desconocido'
            }"). Envío bloqueado para evitar usar un modelo distinto.`,
          }),
        }).catch(() => {});
        return;
      }
      await forceSubmitPromptInGeminiTab(tabId, task.prompt);
    }

    let stableDoneTicks = 0;
    let lastText = '';
    for (let i = 0; i < 150; i++) {
      await sleep(2000);
      await chrome.runtime.getPlatformInfo().catch(() => null);
      if (!pendingExternalCheckActive(task.id)) break;
      const tStillExists = await chrome.tabs.get(tabId).catch(() => null);
      if (!tStillExists) break;
      const snap = await inspectGeminiTabLatestResponse(tabId);
      if (!snap) continue;
      if (
        snap.userQueries === 0 &&
        snap.count === 0 &&
        !snap.generating &&
        (i === 6 || i === 12) &&
        isExpectedModeLabel(snap.modeLabel)
      ) {
        await forceSubmitPromptInGeminiTab(tabId, task.prompt);
        continue;
      }
      if (snap.count > 0 && !snap.generating && snap.text.trim().length >= 1) {
        if (snap.text === lastText) {
          stableDoneTicks += 1;
        } else {
          lastText = snap.text;
          stableDoneTicks = 1;
        }
        if (stableDoneTicks >= 3) {
          const cachedVerified = verifiedExternalGeminiModels.get(tabId);
          const resolvedGemModel =
            (isExpectedModeLabel(cachedVerified) ? cachedVerified : '') ||
            (isExpectedModeLabel(snap.modeLabel) ? snap.modeLabel : '') ||
            expectedCanonicalModel;
          await fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: true,
              verifiedModel: resolvedGemModel,
              response: snap.text,
              chatUrl: snap.url,
            }),
          }).catch(() => {});
          return;
        }
      } else {
        lastText = snap.text || '';
        stableDoneTicks = 0;
      }
    }
  } finally {
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
    if (tabId) verifiedExternalGeminiModels.delete(tabId);
    await cleanupActiveExternalAskWindow(task.id, createdWindowId, tabId);
  }
}

let latestServerActiveExternalAskIds = null;

function pendingExternalCheckActive(id) {
  if (!id || !latestServerActiveExternalAskIds) return true;
  const entry = activeExternalAskMap.get(id);
  if (entry && Date.now() - Number(entry.startedAt || 0) < 6000) return true;
  return latestServerActiveExternalAskIds.has(id);
}

async function inspectChatGptTabLatestResponse(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        if (!window.__HUELLAS_BG_RAF_PATCHED__) {
          window.__HUELLAS_BG_RAF_PATCHED__ = true;
          const nativeRAF = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (cb) => {
            if (document.visibilityState === 'hidden') {
              return window.setTimeout(() => cb(performance.now()), 16);
            }
            return nativeRAF(cb);
          };
        }
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const url = window.location.href || '';
        let blockReason = '';
        if (/\/auth\/login|auth0\.openai\.com|auth\.openai\.com/i.test(url)) {
          blockReason = 'ChatGPT Web requiere iniciar sesión en Google Chrome (https://chatgpt.com/).';
        } else if (
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], #challenge-running, #cf-challenge-running, [data-testid*="captcha" i]'
          )
        ) {
          blockReason =
            'ChatGPT Web mostró una verificación de seguridad en el navegador. Complétala manualmente o usa el prompt copiable.';
        }

        const composerSelectors = [
          '#prompt-textarea[contenteditable="true"]',
          'div#prompt-textarea',
          'textarea#prompt-textarea',
          'div.ProseMirror[contenteditable="true"]',
          'div[contenteditable="true"][role="textbox"]',
          '[data-testid="composer-text-input"] [contenteditable="true"]',
          'form textarea[placeholder]',
        ];
        let composer = null;
        for (const s of composerSelectors) {
          const el = document.querySelector(s);
          if (isVis(el)) {
            composer = el;
            break;
          }
        }

        if (!blockReason) {
          const loginBtn = Array.from(document.querySelectorAll('button, a')).find((el) => {
            if (!isVis(el)) return false;
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            const testId = el.getAttribute('data-testid') || '';
            return (
              testId === 'login-button' ||
              testId === 'welcome-login-button' ||
              /^(log\s*in|iniciar\s+sesi[oó]n)$/i.test(t)
            );
          });
          if (loginBtn || /\/uc(\/|$|\?)/i.test(url)) {
            blockReason =
              'No hay sesión iniciada en ChatGPT Web dentro del navegador donde está abierto Huellas Master (https://chatgpt.com/). Inicia sesión allí e inténtalo de nuevo.';
          }
        }

        const stopSelectors = [
          'button[data-testid="stop-button"]',
          'button[aria-label*="Stop streaming" i]',
          'button[aria-label*="Stop generating" i]',
          'form button[aria-label="Stop" i]',
          'form button[aria-label*="Detener" i]',
        ];
        let hasExplicitStopBtn = false;
        for (const s of stopSelectors) {
          const stopEls = document.querySelectorAll(s);
          for (const stEl of stopEls) {
            if (isVis(stEl)) {
              hasExplicitStopBtn = true;
              break;
            }
          }
          if (hasExplicitStopBtn) break;
        }
        let generating = hasExplicitStopBtn;
        if (!generating && document.querySelector('.result-streaming, [data-is-streaming="true"]')) {
          generating = true;
        }
        if (!generating) {
          const turnStates = Array.from(document.querySelectorAll('[data-talvt-turn-state]'));
          if (turnStates.length > 0) {
            const lastState = (
              turnStates[turnStates.length - 1].getAttribute('data-talvt-turn-state') || ''
            )
              .trim()
              .toLowerCase();
            if (lastState && lastState !== 'complete' && lastState !== 'completed' && lastState !== 'done') {
              generating = true;
            }
          }
        }

        let verifiedModel = 'ChatGPT Web';
        const modelBtn =
          document.querySelector('button[data-testid="model-switcher-dropdown-button"]') ||
          document.querySelector('[data-testid="model-switcher-dropdown-button"]') ||
          document.querySelector('button[aria-label*="Model selector" i]') ||
          document.querySelector('button[aria-label*="Selector de modelo" i]');
        if (isVis(modelBtn)) {
          const txt = (modelBtn.innerText || modelBtn.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt) verifiedModel = txt;
        }

        const rawNodes = Array.from(
          document.querySelectorAll(
            '[data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"], [data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"], article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]'
          )
        );
        const uniqueNodes = rawNodes.filter((el, idx, arr) => el && arr.indexOf(el) === idx);
        const nodes = uniqueNodes.filter(
          (el, _i, arr) => !arr.some((other) => other !== el && other.contains(el))
        );

        const extractCleanText = (rootEl) => {
          if (!rootEl) return '';
          const clone = rootEl.cloneNode(true);
          clone
            .querySelectorAll(
              '.sr-only, button, [role="button"], [role="checkbox"], .copy-code-button, [data-testid*="copy" i], [data-testid*="thought" i], [data-chatgpt-agent-turn-start], script, style, svg'
            )
            .forEach((el) => el.remove());
          clone.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
          clone
            .querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, tr, blockquote, hr')
            .forEach((el) => {
              el.prepend('\n');
              el.append('\n');
            });
          return (clone.textContent || '')
            .replace(/^(?:\s*(?:ChatGPT\s+(?:dijo|said))\s*:?\s*)+/i, '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        };

        let text = '';
        let hasFinishActions = false;
        let hasMarkdown = false;
        if (nodes.length > 0) {
          const lastNode = nodes[nodes.length - 1];
          const turnArticle =
            lastNode.closest('article, [data-testid^="conversation-turn-"], [data-talvt-turn-state], [data-turn-key]') || lastNode;
          const turnStateAttr = (turnArticle.getAttribute('data-talvt-turn-state') || '').trim().toLowerCase();
          hasFinishActions =
            turnStateAttr === 'complete' ||
            turnStateAttr === 'completed' ||
            turnStateAttr === 'done' ||
            Boolean(
              turnArticle.querySelector(
                'button[data-testid="copy-turn-action-button"], button[data-testid="good-response-turn-action-button"], button[data-testid="bad-response-turn-action-button"], button[aria-label*="Copy" i], button[aria-label*="Copiar" i]'
              )
            );
          const mdSelector = '[data-markdown-text-style="assistant-message"], [class*="MarkdownRoot"], .markdown, .prose';
          const rawMd = [
            ...(lastNode.matches && lastNode.matches(mdSelector) ? [lastNode] : []),
            ...Array.from(lastNode.querySelectorAll(mdSelector)),
          ];
          const markdownBlocks = rawMd.filter(
            (n, _i, arr) => !arr.some((other) => other !== n && other.contains(n))
          );
          hasMarkdown = markdownBlocks.length > 0;
          if (markdownBlocks.length > 0) {
            text = markdownBlocks
              .map((b) => extractCleanText(b))
              .filter(Boolean)
              .join('\n\n')
              .trim();
          }
          if (!text) {
            text = extractCleanText(lastNode);
          }
          if (
            /^(?:\d{1,6}|thinking\.{0,3}|pensando\.{0,3}|razonando\.{0,3}|thought\s+for\s+[^\n]{1,40})$/i.test(
              text
            )
          ) {
            text = '';
          }
        }

        const userQueries = Math.max(
          document.querySelectorAll('[data-message-author-role="user"]').length,
          document.querySelectorAll(
            '[data-chatgpt-search-unit-key$=":user"], [data-content-search-unit-key$=":user"]'
          ).length,
          document.querySelectorAll('[data-turn-key]').length
        );
        if (hasFinishActions && !hasExplicitStopBtn) {
          generating = false;
        } else if (!generating && userQueries > 0 && (nodes.length === 0 || !text)) {
          generating = true;
        }

        return {
          url,
          blockReason,
          hasComposer: Boolean(composer),
          userQueries,
          generating,
          verifiedModel,
          count: nodes.length,
          hasFinishActions,
          hasMarkdown,
          text,
        };
      },
    });
    return (res && res[0] && res[0].result) || null;
  } catch {
    return null;
  }
}

async function forceSubmitPromptInChatGptTab(tabId, promptText) {
  try {
    const snapBefore = await inspectChatGptTabLatestResponse(tabId);
    const beforeUrl = (snapBefore && snapBefore.url) || '';
    const beforeUserQueries = (snapBefore && snapBefore.userQueries) || 0;
    const beforeCount = (snapBefore && snapBefore.count) || 0;

    const mainRes = await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [String(promptText || '')],
        func: async (rawText) => {
          if (!window.__HUELLAS_BG_RAF_PATCHED__) {
            window.__HUELLAS_BG_RAF_PATCHED__ = true;
            const nativeRAF = window.requestAnimationFrame.bind(window);
            window.requestAnimationFrame = (cb) => {
              if (document.visibilityState === 'hidden') {
                return window.setTimeout(() => cb(performance.now()), 16);
              }
              return nativeRAF(cb);
            };
          }
          // Unthrottled macrotask yield even in hidden (active: false) tabs via MessageChannel
          const yieldMacrotask = () =>
            new Promise((resolve) => {
              try {
                const mc = new MessageChannel();
                mc.port1.onmessage = () => resolve();
                mc.port2.postMessage(0);
              } catch {
                setTimeout(resolve, 16);
              }
            });
          const waitTick = async (ms) => {
            if (document.visibilityState === 'hidden') {
              const loops = Math.max(2, Math.min(8, Math.ceil(ms / 15)));
              for (let k = 0; k < loops; k++) {
                await yieldMacrotask();
              }
              return;
            }
            await new Promise((r) => setTimeout(r, ms));
          };
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const composerSelectors = [
            '#prompt-textarea[contenteditable="true"]',
            'div#prompt-textarea',
            'textarea#prompt-textarea',
            'div.ProseMirror[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            '[data-testid="composer-text-input"] [contenteditable="true"]',
            'form textarea[placeholder]',
          ];
          let inputEl = null;
          for (const s of composerSelectors) {
            const el = document.querySelector(s);
            if (isVis(el)) {
              inputEl = el;
              break;
            }
          }
          if (!inputEl) return { ok: false };
          inputEl.focus();

          const normalizedTarget = String(rawText || '').replace(/\s+/g, ' ').trim();
          const expectedPrefix = normalizedTarget.slice(0, Math.min(28, normalizedTarget.length));

          if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLTextAreaElement.prototype,
              'value'
            )?.set;
            if (setter) setter.call(inputEl, rawText);
            else inputEl.value = rawText;
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            // 1. Primary path (works 100% in active: false hidden tabs without OS focus): direct ProseMirror state transaction
            let pmApplied = false;
            try {
              const pmHost =
                (inputEl.pmViewDesc && inputEl) ||
                inputEl.closest('.ProseMirror') ||
                inputEl.querySelector('.ProseMirror');
              const pmView = pmHost && pmHost.pmViewDesc && pmHost.pmViewDesc.view;
              if (pmView && pmView.state && pmView.dispatch) {
                const { state } = pmView;
                const schema = state.schema;
                let tr = state.tr;
                if (schema && schema.nodes && schema.nodes.paragraph) {
                  const lines = String(rawText || '').split('\n');
                  const paras = lines.map((line) =>
                    line.length > 0
                      ? schema.nodes.paragraph.create(null, schema.text(line))
                      : schema.nodes.paragraph.create()
                  );
                  tr = state.tr.replaceWith(0, state.doc.content.size, paras);
                } else {
                  tr = state.tr.insertText(String(rawText || ''), 0, state.doc.content.size);
                }
                pmView.dispatch(tr);
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
                await waitTick(45);
                const afterPm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
                if (afterPm && (!expectedPrefix || afterPm.startsWith(expectedPrefix))) {
                  pmApplied = true;
                }
              }
            } catch {}

            if (!pmApplied) {
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('delete', false);
              } catch {}
              if (((inputEl.innerText || inputEl.textContent || '').trim()).length > 0) {
                inputEl.innerHTML = '<p><br></p>';
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })
                );
                await waitTick(45);
              }

              // 2. Dispatch synthetic paste with DataTransfer
              try {
                inputEl.focus();
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                const dt = new DataTransfer();
                dt.setData('text/plain', String(rawText || ''));
                const pasteEvt = new ClipboardEvent('paste', {
                  bubbles: true,
                  cancelable: true,
                  clipboardData: dt,
                });
                inputEl.dispatchEvent(pasteEvt);
                await waitTick(60);
              } catch {}

              let curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(inputEl);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  document.execCommand('insertText', false, rawText);
                } catch {}
                curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              }

              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                inputEl.innerHTML = '';
                for (const line of String(rawText || '').split('\n')) {
                  const p = document.createElement('p');
                  if (line.length > 0) p.textContent = line;
                  else p.appendChild(document.createElement('br'));
                  inputEl.appendChild(p);
                }
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
              }
            }
          }

          const findSend = () => {
            const sels = [
              'button[data-testid="send-button"]',
              'button[aria-label*="Send prompt" i]',
              'button[aria-label*="Enviar mensaje" i]',
              'button[aria-label*="Enviar prompt" i]',
              'button[aria-label="Send" i]',
              'button[aria-label="Enviar" i]',
              'form button[type="submit"]',
            ];
            for (const s of sels) {
              const b = document.querySelector(s);
              if (b && isVis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') return b;
            }
            return null;
          };

          let clickedSend = false;
          let sendBtn = findSend();
          for (let w = 0; w < 10 && !sendBtn; w++) {
            await waitTick(30);
            sendBtn = findSend();
          }
          if (sendBtn) {
            sendBtn.click();
            clickedSend = true;
          } else {
            const form = inputEl.closest('form');
            if (form && typeof form.requestSubmit === 'function') {
              try {
                form.requestSubmit();
                clickedSend = true;
              } catch {}
            }
            if (!clickedSend) {
              inputEl.dispatchEvent(
                new KeyboardEvent('keydown', {
                  key: 'Enter',
                  code: 'Enter',
                  keyCode: 13,
                  which: 13,
                  bubbles: true,
                  cancelable: true,
                })
              );
            }
          }

          const r = inputEl.getBoundingClientRect();
          const sb = sendBtn ? sendBtn.getBoundingClientRect() : null;
          return {
            ok: true,
            clickedSend,
            inputX: Math.round(r.left + Math.min(80, Math.max(12, r.width / 3))),
            inputY: Math.round(r.top + Math.max(10, r.height / 2)),
            sendX: sb ? Math.round(sb.left + sb.width / 2) : 0,
            sendY: sb ? Math.round(sb.top + sb.height / 2) : 0,
          };
        },
      })
      .catch(() => null);

    for (const waitMs of [550, 750]) {
      await sleep(waitMs);
      const snapAfterMain = await inspectChatGptTabLatestResponse(tabId);
      if (
        snapAfterMain &&
        (snapAfterMain.generating ||
          snapAfterMain.userQueries > beforeUserQueries ||
          snapAfterMain.count > beforeCount ||
          (snapAfterMain.url && snapAfterMain.url !== beforeUrl && /\/c\/[a-z0-9-]+/i.test(snapAfterMain.url)))
      ) {
        return true;
      }
      // Also check if clicking send already emptied the composer (meaning submission is in flight; do NOT re-insert a duplicate draft!)
      const composerRemainingRes = await chrome.scripting
        .executeScript({
          target: { tabId },
          world: 'MAIN',
          func: () => {
            const el =
              document.querySelector('#prompt-textarea[contenteditable="true"]') ||
              document.querySelector('div#prompt-textarea') ||
              document.querySelector('textarea#prompt-textarea') ||
              document.querySelector('div.ProseMirror[contenteditable="true"]') ||
              document.querySelector('div[contenteditable="true"][role="textbox"]');
            if (!el) return -1;
            const val = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent;
            return String(val || '').trim().length;
          },
        })
        .catch(() => null);
      const remainingLen =
        composerRemainingRes && composerRemainingRes[0] && typeof composerRemainingRes[0].result === 'number'
          ? composerRemainingRes[0].result
          : -1;
      if (remainingLen === 0) {
        return true;
      }
    }

    // Hardware CDP fallback (guarded with cdpSendWithTimeout so occluded macOS windows never hang)
    const coords = (mainRes && mainRes[0] && mainRes[0].result) || null;
    const target = { tabId };
    let attached = false;
    try {
      await Promise.race([
        chrome.debugger.attach(target, '1.3'),
        sleep(500).then(() => {
          throw new Error('attach_timeout');
        }),
      ]);
      attached = true;
    } catch {
      if (await cdpSendWithTimeout(target, 'Runtime.evaluate', { expression: '1' }, 450)) {
        attached = true;
      }
    }
    if (attached) {
      try {
        await cdpSendWithTimeout(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 450).catch(() => {});
        await sleep(150);
        if (coords && coords.inputX > 0 && coords.inputY > 0) {
          await dispatchHardwareClick(target, coords.inputX, coords.inputY).catch(() => {});
          await sleep(100);
        }
        await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const el =
                document.querySelector('#prompt-textarea[contenteditable="true"]') ||
                document.querySelector('div#prompt-textarea') ||
                document.querySelector('textarea#prompt-textarea') ||
                document.querySelector('div.ProseMirror[contenteditable="true"]') ||
                document.querySelector('div[contenteditable="true"][role="textbox"]');
              if (!el) return;
              el.focus();
              if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                el.value = '';
                el.dispatchEvent(new Event('input', { bubbles: true }));
              } else {
                el.innerHTML = '<p><br></p>';
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
              }
            },
          })
          .catch(() => {});
        await sleep(80);
        await cdpSendWithTimeout(target, 'Input.insertText', { text: String(promptText || '') }, 600).catch(() => {});
        await sleep(240);

        const btnCoordsRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const sels = [
                'button[data-testid="send-button"]',
                'button[aria-label*="Send prompt" i]',
                'button[aria-label*="Enviar mensaje" i]',
                'button[aria-label*="Enviar prompt" i]',
                'button[aria-label="Send" i]',
                'button[aria-label="Enviar" i]',
                'form button[type="submit"]',
              ];
              for (const s of sels) {
                const b = document.querySelector(s);
                if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
                  try {
                    b.click();
                  } catch {}
                  const r = b.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    return { clickedDom: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                  return { clickedDom: true, x: 0, y: 0 };
                }
              }
              return null;
            },
          })
          .catch(() => null);
        const btnCoords = (btnCoordsRes && btnCoordsRes[0] && btnCoordsRes[0].result) || null;
        if (!btnCoords?.clickedDom && btnCoords && btnCoords.x > 0 && btnCoords.y > 0) {
          await dispatchHardwareClick(target, btnCoords.x, btnCoords.y).catch(() => {});
        } else if (!btnCoords?.clickedDom) {
          await cdpSendWithTimeout(
            target,
            'Input.dispatchKeyEvent',
            {
              type: 'rawKeyDown',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
              text: '\r',
              unmodifiedText: '\r',
            },
            450
          ).catch(() => {});
          await cdpSendWithTimeout(
            target,
            'Input.dispatchKeyEvent',
            {
              type: 'keyUp',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            },
            450
          ).catch(() => {});
        }
        await sleep(350);
      } finally {
        await chrome.debugger.detach(target).catch(() => {});
      }
    }
    return true;
  } catch {
    return false;
  }
}

let chatGptAcquireLockChain = Promise.resolve();
function withChatGptAcquireLock(fn) {
  const next = chatGptAcquireLockChain.then(fn, fn);
  chatGptAcquireLockChain = next.catch(() => {});
  return next;
}

async function acquireChatGptTabForExternalAsk(requestId) {
  return withChatGptAcquireLock(async () => {
    const presence = await getHuellasBrowserProfilePresence();
    if (!presence.hasAppWindow && !presence.hasWorkspace) {
      throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
    }

    // Collect all tabs currently running an Antigravity external ask (both in-memory and persistent storage across SW wakes)
    const busyTabIds = new Set();
    for (const [reqId, v] of activeExternalAskMap.entries()) {
      if (reqId !== requestId && v && v.tabId) busyTabIds.add(v.tabId);
    }
    const storedMap = await getStoredExternalAskMap();
    const nowMs = Date.now();
    for (const [reqId, v] of Object.entries(storedMap)) {
      if (!v || !v.tabId || reqId === requestId) continue;
      const ageMs = nowMs - Number(v.startedAt || 0);
      if (ageMs < 360000 && ((latestServerActiveExternalAskIds && latestServerActiveExternalAskIds.has(reqId)) || ageMs < 20000)) {
        busyTabIds.add(v.tabId);
      }
    }

    const openChatGptTabs = (
      await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] }).catch(() => [])
    ).filter((t) => t && t.id && !busyTabIds.has(t.id));

    if (openChatGptTabs.length > 0) {
      const winTabCounts = new Map();
      for (const t of openChatGptTabs) {
        if (typeof t.windowId === 'number' && !winTabCounts.has(t.windowId)) {
          const wTabs = await chrome.tabs.query({ windowId: t.windowId }).catch(() => []);
          winTabCounts.set(t.windowId, wTabs.length || 99);
        }
      }
      // Prefer standalone ChatGPT window if open, then background (!active) tabs so screen never shifts, then Huellas window
      openChatGptTabs.sort((a, b) => {
        const aStandalone = winTabCounts.get(a.windowId) === 1 ? 1 : 0;
        const bStandalone = winTabCounts.get(b.windowId) === 1 ? 1 : 0;
        if (bStandalone !== aStandalone) return bStandalone - aStandalone;
        if (Boolean(a.active) !== Boolean(b.active)) return Number(Boolean(a.active)) - Number(Boolean(b.active));
        const aInAppWin = a.windowId === presence.anchorWindowId ? 1 : 0;
        const bInAppWin = b.windowId === presence.anchorWindowId ? 1 : 0;
        if (bInAppWin !== aInAppWin) return bInAppWin - aInAppWin;
        return (b.lastAccessed || b.id || 0) - (a.lastAccessed || a.id || 0);
      });

      for (const candidateTab of openChatGptTabs) {
        const tabId = candidateTab.id;
        const curSnap = await inspectChatGptTabLatestResponse(tabId);
        // If this ChatGPT tab is actively streaming/generating for another call, skip it so we don't interrupt it
        if (curSnap && curSnap.generating) {
          continue;
        }

        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});

        let currentPathname = '';
        try {
          currentPathname = new URL((curSnap && curSnap.url) || candidateTab.url || '').pathname;
        } catch {}
        const isAlreadyFreshNewChat =
          (currentPathname === '/' || currentPathname === '') &&
          curSnap &&
          curSnap.userQueries === 0 &&
          curSnap.count === 0 &&
          !curSnap.generating;

        if (!isAlreadyFreshNewChat) {
          // 1. Try clicking the top-level "Nuevo chat" / "New chat" button silently inside MAIN world (never activating the tab)
          const clickedNewChatRes = await chrome.scripting
            .executeScript({
              target: { tabId },
              world: 'MAIN',
              func: () => {
                const isVis = (el) => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const exactSelectors = [
                  'header button[aria-label="Nuevo chat"]',
                  'header button[aria-label="New chat"]',
                  '[data-app-shell-titlebar] button[aria-label="Nuevo chat"]',
                  '[data-app-shell-titlebar] button[aria-label="New chat"]',
                  '[data-testid="create-new-chat-button"]',
                  'a[href="/"]',
                ];
                for (const sel of exactSelectors) {
                  const el = document.querySelector(sel);
                  if (isVis(el)) {
                    el.click();
                    return true;
                  }
                }
                const btns = Array.from(document.querySelectorAll('button, a')).filter((el) => {
                  if (!isVis(el)) return false;
                  const href = el.getAttribute('href') || '';
                  if (/^\/c\/|^\/g\//i.test(href)) return false;
                  const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
                  const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  if (/\b(en|in)\s+\S+/i.test(aria) || /\b(en|in)\s+\S+/i.test(txt)) return false;
                  return /^(?:nuevo\s+chat|new\s+chat)$/i.test(aria) || /^(?:nuevo\s+chat|new\s+chat)$/i.test(txt);
                });
                if (btns[0]) {
                  btns[0].click();
                  return true;
                }
                return false;
              },
            })
            .catch(() => null);

          const clickedNewChat = Boolean(clickedNewChatRes && clickedNewChatRes[0] && clickedNewChatRes[0].result);
          let switchedCleanly = false;
          if (clickedNewChat) {
            for (let poll = 0; poll < 8; poll++) {
              await sleep(220);
              const s = await inspectChatGptTabLatestResponse(tabId);
              let pName = '';
              try {
                pName = new URL((s && s.url) || '').pathname;
              } catch {}
              if (s && (pName === '/' || pName === '') && s.userQueries === 0 && s.count === 0 && !s.generating) {
                switchedCleanly = true;
                break;
              }
            }
          }

          if (!switchedCleanly) {
            await chrome.tabs.update(tabId, { url: 'https://chatgpt.com/' }).catch(() => {});
          }
        }

        // Register atomically inside the lock so any concurrent Antigravity chat immediately sees this tab as busy
        if (requestId) {
          await registerActiveExternalAskWindow(requestId, null, tabId, {
            keepOpenOnCleanup: true,
          });
        }
        return {
          createdWindowId: null,
          tabId,
          reusedExisting: true,
          hasAppWindow: presence.hasAppWindow,
        };
      }
    }

    // Either no ChatGPT tab is open OR another Antigravity chat is already running a call in the open ChatGPT tab:
    // open a silent background temporary tab (active: false) in the Huellas Master browser window and close it when done
    const opened = await createTemporaryTabInAppWindow('https://chatgpt.com/');
    if (requestId) {
      await registerActiveExternalAskWindow(requestId, opened.createdWindowId, opened.tabId, {
        keepOpenOnCleanup: false,
      });
    }
    return {
      createdWindowId: opened.createdWindowId,
      tabId: opened.tabId,
      reusedExisting: false,
      hasAppWindow: opened.hasAppWindow,
    };
  });
}

async function runExternalChatGptAskOrder(task) {
  if (!task || !task.id || !task.prompt) return;
  if (task.prompt === '__READ_CURRENT__') {
    const gptTabs = await chrome.tabs
      .query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] })
      .catch(() => []);
    const preferredTab = gptTabs[gptTabs.length - 1] || gptTabs[0] || null;
    if (!preferredTab || !preferredTab.id) {
      await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: task.id, ok: false, error: 'No hay pestaña de ChatGPT abierta.' }),
      }).catch(() => {});
      return;
    }
    const snap = await inspectChatGptTabLatestResponse(preferredTab.id);
    await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: task.id,
        ok: Boolean(snap && snap.text),
        reusedExisting: true,
        verifiedModel: (snap && snap.verifiedModel) || 'ChatGPT Web',
        response: (snap && snap.text) || '',
        chatUrl: (snap && snap.url) || preferredTab.url || '',
        error: snap && !snap.text ? 'Respuesta vacía en la pestaña actual de ChatGPT.' : undefined,
      }),
    }).catch(() => {});
    return;
  }
  activeExternalAskCount += 1;
  let createdWindowId = null;
  let tabId = null;
  let reusedExisting = false;
  try {
    const opened = await acquireChatGptTabForExternalAsk(task.id);
    createdWindowId = opened.createdWindowId;
    tabId = opened.tabId;
    reusedExisting = Boolean(opened.reusedExisting);

    await registerActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpenOnCleanup: reusedExisting,
    });
    await fetch('http://localhost:4200/api/chatgpt-web/ask-external-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        windowId: createdWindowId,
        tabId,
        reusedExisting,
        hasAppWindow: opened.hasAppWindow,
        hasWorkspace: true,
      }),
    }).catch(() => {});

    for (let w = 0; w < 35; w++) {
      await sleep(400);
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tInfo && tInfo.status === 'complete' && /^https:\/\/(chatgpt\.com|chat\.openai\.com)/i.test(tInfo.url || '')) {
        const snapReady = await inspectChatGptTabLatestResponse(tabId);
        if (snapReady && snapReady.blockReason && w >= 4) {
          await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: false,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              chatUrl: snapReady.url || tInfo.url || '',
              error: snapReady.blockReason,
            }),
          }).catch(() => {});
          return;
        }
        if (snapReady && snapReady.hasComposer) {
          break;
        }
      }
    }
    await sleep(450);

    const checkBlock = await inspectChatGptTabLatestResponse(tabId);
    if (checkBlock && checkBlock.blockReason) {
      await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: task.id,
          ok: false,
          tabId,
          windowId: createdWindowId,
          reusedExisting,
          chatUrl: checkBlock.url || '',
          error: checkBlock.blockReason,
        }),
      }).catch(() => {});
      return;
    }

    const baselineCount = (checkBlock && checkBlock.count) || 0;
    const baselineText = ((checkBlock && checkBlock.text) || '').trim();

    const orderPayload = {
      target: 'CHATGPT',
      action: 'ASK_EXTERNAL_CHATGPT',
      requestId: task.id,
      prompt: task.prompt,
    };
    let deliveredAck = false;
    for (let tryIdx = 0; tryIdx < 8; tryIdx++) {
      await ensureScriptInjected(tabId, 'chatgpt-content.js');
      await sleep(350);
      const ack = await chrome.tabs.sendMessage(tabId, orderPayload).catch(() => null);
      if (ack && ack.handled) {
        deliveredAck = true;
        break;
      }
      await sleep(400);
    }

    if (!deliveredAck) {
      await forceSubmitPromptInChatGptTab(tabId, task.prompt);
    }

    let stableDoneTicks = 0;
    let lastText = '';
    for (let i = 0; i < 150; i++) {
      await sleep(2000);
      await chrome.runtime.getPlatformInfo().catch(() => null);
      if (!pendingExternalCheckActive(task.id)) break;
      const tStillExists = await chrome.tabs.get(tabId).catch(() => null);
      if (!tStillExists) break;
      const snap = await inspectChatGptTabLatestResponse(tabId);
      if (!snap) continue;
      if (snap.blockReason) {
        await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            tabId,
            windowId: createdWindowId,
            reusedExisting,
            chatUrl: snap.url || '',
            error: snap.blockReason,
          }),
        }).catch(() => {});
        return;
      }
      if (snap.userQueries === 0 && snap.count === 0 && !snap.generating && i === 6 && snap.hasComposer) {
        await forceSubmitPromptInChatGptTab(tabId, task.prompt);
        continue;
      }
      const trimmedSnapText = snap.text.trim();
      const isNewTurn =
        snap.count > baselineCount || (trimmedSnapText.length > 0 && trimmedSnapText !== baselineText);
      const readyEnough = trimmedSnapText.length >= 1;
      const neededStableTicks = snap.hasFinishActions ? 2 : 3;
      if (isNewTurn && !snap.generating && readyEnough) {
        if (snap.text === lastText) {
          stableDoneTicks += 1;
        } else {
          lastText = snap.text;
          stableDoneTicks = 1;
        }
        if (stableDoneTicks >= neededStableTicks) {
          await fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: true,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              verifiedModel: snap.verifiedModel || 'ChatGPT Web',
              response: snap.text,
              chatUrl: snap.url,
            }),
          }).catch(() => {});
          return;
        }
      } else {
        lastText = snap.text || '';
        stableDoneTicks = 0;
      }
    }
  } finally {
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
    await cleanupActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpen: reusedExisting,
    });
  }
}

let lastResidentTabsCheckAt = 0;
let isEnsuringResidentTabs = false;

async function ensureResidentGeminiAndChatGptTabs(presence) {
  if (isEnsuringResidentTabs) return;
  if (!presence || !presence.hasAppWindow) return;
  const now = Date.now();
  if (now - lastResidentTabsCheckAt < 3500) return;
  lastResidentTabsCheckAt = now;
  isEnsuringResidentTabs = true;
  try {
    // 1. Gemini is NOT kept resident any more (user decision 12/16/2026: «que cuando se vayan a usar se abran y se
    // cierren al terminar»): every order opens its tab and work-tabs.js closes it when the order is over. Keeping one
    // here reopened a Gemini tab seconds after each one was closed.

    // 2. ChatGPT is NOT kept resident: its tab is opened on demand by acquireChatGptTabForExternalAsk and closed when the call ends

    // 3. Claude Web is NOT kept resident either (user decision 12/05/2026: the tab no longer has to stay open):
    // acquireClaudeTabForExternalAsk opens it on demand and closes it when the call ends; a Claude tab the user
    // opened is reused and left open.

    // 4-5. Grok and Copilot are NOT kept resident either: opened on demand by their acquire*TabForExternalAsk and closed when the call ends

    // 6. Ensure Flow Music tab is kept alive and not discarded if present
    const flowMusicTabs = await chrome.tabs
      .query({ url: ['https://flowmusic.app/*', 'https://*.flowmusic.app/*', 'https://producer.ai/*', 'https://*.producer.ai/*'] })
      .catch(() => []);
    if (flowMusicTabs[0] && flowMusicTabs[0].id) {
      reusedExternalTabIds.add(flowMusicTabs[0].id);
      if (flowMusicTabs[0].autoDiscardable !== false) {
        await chrome.tabs.update(flowMusicTabs[0].id, { autoDiscardable: false }).catch(() => {});
      }
    }
  } catch {
  } finally {
    isEnsuringResidentTabs = false;
  }
}

const CLAUDE_TAB_URL_PATTERNS = ['https://claude.ai/*', 'https://*.claude.ai/*'];

async function inspectClaudeTabLatestResponse(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        if (!window.__HUELLAS_BG_RAF_PATCHED__) {
          window.__HUELLAS_BG_RAF_PATCHED__ = true;
          const nativeRAF = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (cb) => {
            if (document.visibilityState === 'hidden') {
              return window.setTimeout(() => cb(performance.now()), 16);
            }
            return nativeRAF(cb);
          };
        }
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const url = window.location.href || '';
        let blockReason = '';
        if (/\/login|\/signup|\/onboarding|auth\.anthropic\.com/i.test(url)) {
          blockReason = 'Claude Web requiere iniciar sesión en Google Chrome (https://claude.ai/new).';
        } else if (
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], #challenge-running, #cf-challenge-running, #challenge-form, [data-testid*="captcha" i]'
          ) ||
          /just a moment\.\.\.|checking your browser|verify you are human|verificaci[oó]n/i.test(document.title || '')
        ) {
          blockReason =
            'Claude Web mostró una verificación de seguridad / Cloudflare Turnstile en el navegador. Complétala manualmente o usa el prompt copiable.';
        }

        const composerSelectors = [
          'div.ProseMirror[contenteditable="true"]',
          'fieldset div.ProseMirror[contenteditable="true"]',
          'div[contenteditable="true"][data-placeholder]',
          '[data-testid="chat-input"]',
          'fieldset div[contenteditable="true"]',
          'div[contenteditable="true"][role="textbox"]',
          'textarea',
        ];
        let composer = null;
        for (const s of composerSelectors) {
          const el = document.querySelector(s);
          if (isVis(el)) {
            composer = el;
            break;
          }
        }

        if (!blockReason && !composer) {
          const loginBtn = Array.from(document.querySelectorAll('button, a')).find((el) => {
            if (!isVis(el)) return false;
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /^(log\s*in|sign\s*in|iniciar\s+sesi[oó]n|continue\s+with\s+google|continuar\s+con\s+google)$/i.test(
              t
            );
          });
          if (loginBtn) {
            blockReason =
              'No hay sesión iniciada en Claude Web dentro del navegador donde está abierto Huellas Master (https://claude.ai/new). Inicia sesión allí e inténtalo de nuevo.';
          }
        }

        const stopSelectors = [
          'button[aria-label*="Stop" i]',
          'button[aria-label*="Detener" i]',
          'button[aria-label*="Stop generating" i]',
          'button[data-testid="stop-button"]',
        ];
        let hasExplicitStopBtn = false;
        for (const s of stopSelectors) {
          const stopEls = document.querySelectorAll(s);
          for (const stEl of stopEls) {
            if (isVis(stEl)) {
              hasExplicitStopBtn = true;
              break;
            }
          }
          if (hasExplicitStopBtn) break;
        }
        let generating = hasExplicitStopBtn;
        if (!generating && document.querySelector('[data-is-streaming="true"], .result-streaming')) {
          generating = true;
        }

        let verifiedModel = 'Claude Web';
        const modelSelectors = [
          '[data-testid="model-selector-dropdown"]',
          'button[data-testid*="model-selector" i]',
          'button[aria-label*="Model" i]',
          'button[aria-label*="Modelo" i]',
        ];
        for (const ms of modelSelectors) {
          const mBtn = document.querySelector(ms);
          if (isVis(mBtn)) {
            const txt = (mBtn.innerText || mBtn.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt) {
              verifiedModel = txt;
              break;
            }
          }
        }
        if (verifiedModel === 'Claude Web') {
          const fallbackModelBtn = Array.from(document.querySelectorAll('fieldset button, header button')).find((b) => {
            if (!isVis(b)) return false;
            const t = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
            return /\b(claude|sonnet|opus|haiku)\b/i.test(t) && t.length <= 48;
          });
          if (fallbackModelBtn) {
            verifiedModel = (fallbackModelBtn.innerText || fallbackModelBtn.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
          }
        }

        let rawNodes = Array.from(document.querySelectorAll('.font-claude-message, .font-claude-response'));
        if (rawNodes.length === 0) {
          rawNodes = Array.from(
            document.querySelectorAll(
              '[data-testid="assistant-message"], div[data-message-author-role="assistant"], [data-is-streaming] .standard-markdown'
            )
          );
        }
        const uniqueNodes = rawNodes.filter((el, idx, arr) => el && arr.indexOf(el) === idx);
        const nodes = uniqueNodes.filter(
          (el, _i, arr) => !arr.some((other) => other !== el && other.contains(el))
        );

        const extractCleanText = (rootEl) => {
          if (!rootEl) return '';
          const clone = rootEl.cloneNode(true);
          // 1. Remove thinking accordions and reasoning blocks BEFORE stripping generic buttons
          clone.querySelectorAll('button[aria-expanded]').forEach((btn) => {
            const label = ((btn.innerText || btn.textContent || '') + ' ' + (btn.getAttribute('aria-label') || ''))
              .replace(/\s+/g, ' ')
              .trim();
            if (/\b(thought|thinking|pensando|razonamiento|razonando|pens[oó])\b/i.test(label)) {
              const wrapper = btn.closest('div.rounded-lg, div.border, details') || btn.parentElement;
              if (wrapper && wrapper !== clone && !wrapper.querySelector('.standard-markdown')) {
                wrapper.remove();
              } else {
                if (btn.nextElementSibling) btn.nextElementSibling.remove();
                btn.remove();
              }
            }
          });
          clone
            .querySelectorAll(
              '[data-testid*="thinking" i], [data-testid*="thought" i], [data-testid*="reasoning" i], [class*="thinking" i], [class*="thought" i], [class*="reasoning" i], [aria-label*="thought" i], [aria-label*="thinking" i], [aria-label*="razonamiento" i], details, summary'
            )
            .forEach((el) => el.remove());
          // 2. Remove UI action controls while preserving code blocks inside role="button" containers
          clone
            .querySelectorAll(
              '.sr-only, button, [role="button"]:not(:has(pre)), [role="checkbox"], .copy-code-button, [data-testid*="copy" i], [data-testid*="action-bar" i], script, style, svg'
            )
            .forEach((el) => el.remove());
          clone.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
          clone
            .querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, tr, blockquote, hr')
            .forEach((el) => {
              el.prepend('\n');
              el.append('\n');
            });
          return (clone.textContent || '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        };

        let text = '';
        let hasFinishActions = false;
        let hasMarkdown = false;
        if (nodes.length > 0) {
          const lastNode = nodes[nodes.length - 1];
          const turnContainer =
            lastNode.closest('[data-is-streaming], [data-test-render-count], article') ||
            lastNode.parentElement ||
            lastNode;
          const streamingAttr = (turnContainer.getAttribute('data-is-streaming') || '').trim().toLowerCase();
          hasFinishActions =
            streamingAttr === 'false' ||
            Boolean(
              turnContainer.querySelector(
                'button[aria-label*="Copy" i], button[aria-label*="Copiar" i], button[aria-label*="Retry" i], button[aria-label*="Reintentar" i], [data-testid*="action-bar" i], button[data-testid*="copy" i]'
              )
            );
          const mdSelector = '.standard-markdown, .grid-cols-1.markdown, .markdown, .prose';
          const rawMd = [
            ...(lastNode.matches && lastNode.matches(mdSelector) ? [lastNode] : []),
            ...Array.from(lastNode.querySelectorAll(mdSelector)),
          ];
          const markdownBlocks = rawMd.filter(
            (n, _i, arr) => !arr.some((other) => other !== n && other.contains(n))
          );
          hasMarkdown = markdownBlocks.length > 0;
          if (markdownBlocks.length > 0) {
            text = markdownBlocks
              .map((b) => extractCleanText(b))
              .filter(Boolean)
              .join('\n\n')
              .trim();
          }
          if (!text) {
            text = extractCleanText(lastNode);
          }
          if (
            /^(?:\d{1,6}|thinking\.{0,3}|pensando\.{0,3}|razonando\.{0,3}|thought\s+for\s+[^\n]{1,40}|pens[oó]\s+durante\s+[^\n]{1,40})$/i.test(
              text
            )
          ) {
            text = '';
          }
        }

        const userQueries = document.querySelectorAll(
          '[data-testid="user-message"], .font-user-message, div[data-message-author-role="user"]'
        ).length;
        if (hasFinishActions && !hasExplicitStopBtn) {
          generating = false;
        } else if (!generating && userQueries > 0 && (nodes.length === 0 || !text)) {
          generating = true;
        }

        return {
          url,
          blockReason,
          hasComposer: Boolean(composer),
          userQueries,
          generating,
          verifiedModel,
          count: nodes.length,
          hasFinishActions,
          hasMarkdown,
          text,
        };
      },
    });
    return (res && res[0] && res[0].result) || null;
  } catch {
    return null;
  }
}

async function forceSubmitPromptInClaudeTab(tabId, promptText) {
  try {
    const snapBefore = await inspectClaudeTabLatestResponse(tabId);
    const beforeUrl = (snapBefore && snapBefore.url) || '';
    const beforeUserQueries = (snapBefore && snapBefore.userQueries) || 0;
    const beforeCount = (snapBefore && snapBefore.count) || 0;

    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [String(promptText || '')],
        func: async (rawText) => {
          if (!window.__HUELLAS_BG_RAF_PATCHED__) {
            window.__HUELLAS_BG_RAF_PATCHED__ = true;
            const nativeRAF = window.requestAnimationFrame.bind(window);
            window.requestAnimationFrame = (cb) => {
              if (document.visibilityState === 'hidden') {
                return window.setTimeout(() => cb(performance.now()), 16);
              }
              return nativeRAF(cb);
            };
          }
          const yieldMacrotask = () =>
            new Promise((resolve) => {
              try {
                const mc = new MessageChannel();
                mc.port1.onmessage = () => resolve();
                mc.port2.postMessage(0);
              } catch {
                setTimeout(resolve, 16);
              }
            });
          const waitTick = async (ms) => {
            if (document.visibilityState === 'hidden') {
              const loops = Math.max(2, Math.min(8, Math.ceil(ms / 15)));
              for (let k = 0; k < loops; k++) {
                await yieldMacrotask();
              }
              return;
            }
            await new Promise((r) => setTimeout(r, ms));
          };
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const composerSelectors = [
            'div.ProseMirror[contenteditable="true"]',
            'fieldset div.ProseMirror[contenteditable="true"]',
            'div[contenteditable="true"][data-placeholder]',
            '[data-testid="chat-input"]',
            'fieldset div[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            'textarea',
          ];
          let inputEl = null;
          for (const s of composerSelectors) {
            const el = document.querySelector(s);
            if (isVis(el)) {
              inputEl = el;
              break;
            }
          }
          if (!inputEl) return { ok: false };

          // Ensure Claude effort is set to Bajo / Low (and Extended Thinking toggle is off) before submitting
          try {
            const thinkingToggles = Array.from(document.querySelectorAll('button[aria-pressed="true"]'));
            for (const tBtn of thinkingToggles) {
              if (!isVis(tBtn)) continue;
              const lbl = ((tBtn.innerText || '') + ' ' + (tBtn.getAttribute('aria-label') || '')).toLowerCase();
              if (/thinking|pensamiento|extended/i.test(lbl)) {
                tBtn.click();
                await waitTick(100);
              }
            }
            const modelBtn =
              document.querySelector('button[data-testid="model-selector-dropdown"]') ||
              document.querySelector('[data-testid="model-selector-dropdown"]') ||
              document.querySelector('button[aria-label^="Modelo:" i]') ||
              document.querySelector('button[aria-label^="Model:" i]');
            if (modelBtn && isVis(modelBtn)) {
              const curLabel = ((modelBtn.innerText || '') + ' ' + (modelBtn.getAttribute('aria-label') || ''))
                .replace(/\s+/g, ' ')
                .trim();
              if (/\b(bajo|low)\b/i.test(curLabel)) {
                if (modelBtn.getAttribute('aria-expanded') === 'true') {
                  document.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
                  );
                  await waitTick(80);
                }
              } else {
                if (modelBtn.getAttribute('aria-expanded') !== 'true') {
                  modelBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                  modelBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                  modelBtn.click();
                  await waitTick(200);
                }
                const effortSub = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find((el) => {
                  if (!isVis(el)) return false;
                  const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  return /\b(esfuerzo|effort)\b/i.test(t);
                });
                if (effortSub) {
                  effortSub.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
                  effortSub.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
                  effortSub.click();
                  await waitTick(200);
                }
                const lowOpt = Array.from(
                  document.querySelectorAll('[role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitem"]')
                ).find((el) => {
                  if (!isVis(el)) return false;
                  const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  return /^(bajo|low)\b/i.test(t) && !/\b(esfuerzo|effort)\b/i.test(t);
                });
                if (lowOpt) {
                  lowOpt.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                  lowOpt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                  lowOpt.click();
                  await waitTick(150);
                }
                if (modelBtn.getAttribute('aria-expanded') === 'true') {
                  document.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
                  );
                  await waitTick(80);
                }
              }
            }
          } catch {}

          inputEl.focus();

          const normalizedTarget = String(rawText || '').replace(/\s+/g, ' ').trim();
          const expectedPrefix = normalizedTarget.slice(0, Math.min(28, normalizedTarget.length));

          if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLTextAreaElement.prototype,
              'value'
            )?.set;
            if (setter) setter.call(inputEl, rawText);
            else inputEl.value = rawText;
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            // 1. Primary path in MAIN world (100% silent in active: false tabs without chrome.debugger): direct ProseMirror transaction
            let pmApplied = false;
            try {
              const pmHost =
                (inputEl.pmViewDesc && inputEl) ||
                inputEl.closest('.ProseMirror') ||
                inputEl.querySelector('.ProseMirror');
              const pmView = pmHost && pmHost.pmViewDesc && pmHost.pmViewDesc.view;
              if (pmView && pmView.state && pmView.dispatch) {
                const { state } = pmView;
                const schema = state.schema;
                let tr = state.tr;
                if (schema && schema.nodes && schema.nodes.paragraph) {
                  const lines = String(rawText || '').split('\n');
                  const paras = lines.map((line) =>
                    line.length > 0
                      ? schema.nodes.paragraph.create(null, schema.text(line))
                      : schema.nodes.paragraph.create()
                  );
                  tr = state.tr.replaceWith(0, state.doc.content.size, paras);
                } else {
                  tr = state.tr.insertText(String(rawText || ''), 0, state.doc.content.size);
                }
                pmView.dispatch(tr);
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
                await waitTick(45);
                const afterPm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
                if (afterPm && (!expectedPrefix || afterPm.startsWith(expectedPrefix))) {
                  pmApplied = true;
                }
              }
            } catch {}

            if (!pmApplied) {
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('delete', false);
              } catch {}
              if (((inputEl.innerText || inputEl.textContent || '').trim()).length > 0) {
                inputEl.innerHTML = '<p><br></p>';
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })
                );
                await waitTick(45);
              }

              try {
                inputEl.focus();
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                const dt = new DataTransfer();
                dt.setData('text/plain', String(rawText || ''));
                const pasteEvt = new ClipboardEvent('paste', {
                  bubbles: true,
                  cancelable: true,
                  clipboardData: dt,
                });
                inputEl.dispatchEvent(pasteEvt);
                await waitTick(60);
              } catch {}

              let curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(inputEl);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  document.execCommand('insertText', false, rawText);
                } catch {}
                curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              }

              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                inputEl.innerHTML = '';
                for (const line of String(rawText || '').split('\n')) {
                  const p = document.createElement('p');
                  if (line.length > 0) p.textContent = line;
                  else p.appendChild(document.createElement('br'));
                  inputEl.appendChild(p);
                }
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
              }
            }
          }

          // Strict send button finder: NEVER click generic fieldset button:has(svg) (which hits +, model selector, or Extended Thinking)
          const findClaudeSendButton = () => {
            const sels = [
              'button[aria-label*="Send message" i]',
              'button[aria-label="Send" i]',
              'button[aria-label*="Enviar mensaje" i]',
              'button[aria-label="Enviar" i]',
              'button[data-testid="send-button"]',
            ];
            for (const s of sels) {
              const b = document.querySelector(s);
              if (!b || !isVis(b)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              if (b.getAttribute('aria-haspopup') === 'menu' || b.getAttribute('aria-haspopup') === 'true') continue;
              if (b.hasAttribute('aria-expanded')) continue;
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              if (/model|modelo|style|estilo|attach|adjuntar|upload|subir|file|archivo|thinking|pensamiento|search|voice|voz|stop|detener|setting/i.test(aria)) {
                continue;
              }
              return b;
            }
            return null;
          };

          let clickedSend = false;
          let sendBtn = findClaudeSendButton();
          for (let w = 0; w < 10 && !sendBtn; w++) {
            await waitTick(30);
            sendBtn = findClaudeSendButton();
          }
          if (sendBtn) {
            sendBtn.click();
            clickedSend = true;
          } else {
            inputEl.focus();
            inputEl.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }

          return { ok: true, clickedSend };
        },
      })
      .catch(() => null);

    for (const waitMs of [550, 750]) {
      await sleep(waitMs);
      const snapAfterMain = await inspectClaudeTabLatestResponse(tabId);
      if (
        snapAfterMain &&
        (snapAfterMain.generating ||
          snapAfterMain.userQueries > beforeUserQueries ||
          snapAfterMain.count > beforeCount ||
          (snapAfterMain.url && snapAfterMain.url !== beforeUrl && /\/chat\/[a-z0-9-]+/i.test(snapAfterMain.url)))
      ) {
        return true;
      }
      const composerRemainingRes = await chrome.scripting
        .executeScript({
          target: { tabId },
          world: 'MAIN',
          func: () => {
            const el =
              document.querySelector('div.ProseMirror[contenteditable="true"]') ||
              document.querySelector('[data-testid="chat-input"]') ||
              document.querySelector('fieldset div[contenteditable="true"]') ||
              document.querySelector('div[contenteditable="true"][role="textbox"]');
            if (!el) return -1;
            const val = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent;
            return String(val || '').trim().length;
          },
        })
        .catch(() => null);
      const remainingLen =
        composerRemainingRes && composerRemainingRes[0] && typeof composerRemainingRes[0].result === 'number'
          ? composerRemainingRes[0].result
          : -1;
      if (remainingLen === 0) {
        return true;
      }
    }
    return true;
  } catch {
    return false;
  }
}

let claudeAcquireLockChain = Promise.resolve();
function withClaudeAcquireLock(fn) {
  const next = claudeAcquireLockChain.then(fn, fn);
  claudeAcquireLockChain = next.catch(() => {});
  return next;
}

async function acquireClaudeTabForExternalAsk(requestId) {
  return withClaudeAcquireLock(async () => {
    const presence = await getHuellasBrowserProfilePresence();
    if (!presence.hasAppWindow && !presence.hasWorkspace) {
      throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
    }

    const busyTabIds = new Set();
    for (const [reqId, v] of activeExternalAskMap.entries()) {
      if (reqId !== requestId && v && v.tabId) busyTabIds.add(v.tabId);
    }
    const storedMap = await getStoredExternalAskMap();
    const nowMs = Date.now();
    for (const [reqId, v] of Object.entries(storedMap)) {
      if (!v || !v.tabId || reqId === requestId) continue;
      const ageMs = nowMs - Number(v.startedAt || 0);
      if (
        ageMs < 360000 &&
        ((latestServerActiveExternalAskIds && latestServerActiveExternalAskIds.has(reqId)) || ageMs < 20000)
      ) {
        busyTabIds.add(v.tabId);
      }
    }

    const openClaudeTabs = (await chrome.tabs.query({ url: CLAUDE_TAB_URL_PATTERNS }).catch(() => [])).filter(
      (t) => t && t.id && !busyTabIds.has(t.id)
    );

    if (openClaudeTabs.length > 0) {
      const winTabCounts = new Map();
      for (const t of openClaudeTabs) {
        if (typeof t.windowId === 'number' && !winTabCounts.has(t.windowId)) {
          const wTabs = await chrome.tabs.query({ windowId: t.windowId }).catch(() => []);
          winTabCounts.set(t.windowId, wTabs.length || 99);
        }
      }
      openClaudeTabs.sort((a, b) => {
        const aStandalone = winTabCounts.get(a.windowId) === 1 ? 1 : 0;
        const bStandalone = winTabCounts.get(b.windowId) === 1 ? 1 : 0;
        if (bStandalone !== aStandalone) return bStandalone - aStandalone;
        if (Boolean(a.active) !== Boolean(b.active)) return Number(Boolean(a.active)) - Number(Boolean(b.active));
        const aInAppWin = a.windowId === presence.anchorWindowId ? 1 : 0;
        const bInAppWin = b.windowId === presence.anchorWindowId ? 1 : 0;
        if (bInAppWin !== aInAppWin) return bInAppWin - aInAppWin;
        return (b.lastAccessed || b.id || 0) - (a.lastAccessed || a.id || 0);
      });

      for (const candidateTab of openClaudeTabs) {
        const tabId = candidateTab.id;
        const curSnap = await inspectClaudeTabLatestResponse(tabId);
        if (curSnap && curSnap.generating) {
          continue;
        }

        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});

        let currentPathname = '';
        try {
          currentPathname = new URL((curSnap && curSnap.url) || candidateTab.url || '').pathname;
        } catch {}
        const isAlreadyFreshNewChat =
          (currentPathname === '/new' || currentPathname === '/' || currentPathname === '') &&
          curSnap &&
          curSnap.userQueries === 0 &&
          curSnap.count === 0 &&
          !curSnap.generating;

        if (!isAlreadyFreshNewChat) {
          const clickedNewChatRes = await chrome.scripting
            .executeScript({
              target: { tabId },
              world: 'MAIN',
              func: () => {
                const isVis = (el) => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const exactSelectors = [
                  'a[href="/new"]',
                  'button[data-testid="new-chat-button"]',
                  'a[aria-label*="New chat" i]',
                  'a[aria-label*="Nuevo chat" i]',
                  'button[aria-label*="New chat" i]',
                  'button[aria-label*="Nuevo chat" i]',
                ];
                for (const sel of exactSelectors) {
                  const el = document.querySelector(sel);
                  if (isVis(el)) {
                    el.click();
                    return true;
                  }
                }
                return false;
              },
            })
            .catch(() => null);

          const clickedNewChat = Boolean(clickedNewChatRes && clickedNewChatRes[0] && clickedNewChatRes[0].result);
          let switchedCleanly = false;
          if (clickedNewChat) {
            for (let poll = 0; poll < 7; poll++) {
              await sleep(220);
              const s = await inspectClaudeTabLatestResponse(tabId);
              let pName = '';
              try {
                pName = new URL((s && s.url) || '').pathname;
              } catch {}
              if (s && (pName === '/new' || pName === '/') && s.userQueries === 0 && s.count === 0 && !s.generating) {
                switchedCleanly = true;
                break;
              }
            }
          }

          if (!switchedCleanly) {
            await chrome.tabs.update(tabId, { url: 'https://claude.ai/new' }).catch(() => {});
          }
        }

        if (requestId) {
          await registerActiveExternalAskWindow(requestId, null, tabId, {
            keepOpenOnCleanup: true,
          });
        }
        return {
          createdWindowId: null,
          tabId,
          reusedExisting: true,
          hasAppWindow: presence.hasAppWindow,
        };
      }
    }

    const opened = await createTemporaryTabInAppWindow('https://claude.ai/new');
    if (requestId) {
      await registerActiveExternalAskWindow(requestId, opened.createdWindowId, opened.tabId, {
        keepOpenOnCleanup: false,
      });
    }
    return {
      createdWindowId: opened.createdWindowId,
      tabId: opened.tabId,
      reusedExisting: false,
      hasAppWindow: opened.hasAppWindow,
    };
  });
}

async function runExternalClaudeAskOrder(task) {
  if (!task || !task.id || !task.prompt) return;
  if (task.prompt === '__READ_CURRENT__') {
    const claudeTabs = await chrome.tabs.query({ url: CLAUDE_TAB_URL_PATTERNS }).catch(() => []);
    const preferredTab = claudeTabs[claudeTabs.length - 1] || claudeTabs[0] || null;
    if (!preferredTab || !preferredTab.id) {
      await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: task.id, ok: false, error: 'No hay pestaña de Claude abierta.' }),
      }).catch(() => {});
      return;
    }
    const snap = await inspectClaudeTabLatestResponse(preferredTab.id);
    await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: task.id,
        ok: Boolean(snap && snap.text),
        reusedExisting: true,
        verifiedModel: (snap && snap.verifiedModel) || 'Claude Web',
        response: (snap && snap.text) || '',
        chatUrl: (snap && snap.url) || preferredTab.url || '',
        error: snap && !snap.text ? 'Respuesta vacía en la pestaña actual de Claude.' : undefined,
      }),
    }).catch(() => {});
    return;
  }

  activeExternalAskCount += 1;
  let createdWindowId = null;
  let tabId = null;
  let reusedExisting = false;
  try {
    await registerActiveExternalAskWindow(task.id, null, null, {
      keepOpenOnCleanup: true,
    });
    const opened = await acquireClaudeTabForExternalAsk(task.id);
    createdWindowId = opened.createdWindowId;
    tabId = opened.tabId;
    reusedExisting = Boolean(opened.reusedExisting);

    await registerActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpenOnCleanup: reusedExisting,
    });
    await fetch('http://localhost:4200/api/claude-web/ask-external-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        windowId: createdWindowId,
        tabId,
        reusedExisting,
        hasAppWindow: opened.hasAppWindow,
        hasWorkspace: true,
      }),
    }).catch(() => {});

    for (let w = 0; w < 35; w++) {
      await sleep(400);
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tInfo && tInfo.status === 'complete' && /^https:\/\/([a-z0-9-]+\.)?claude\.ai/i.test(tInfo.url || '')) {
        const snapReady = await inspectClaudeTabLatestResponse(tabId);
        if (snapReady && snapReady.blockReason && w >= 4) {
          if (trySettleExternalAsk(task.id)) {
            await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: false,
                tabId,
                windowId: createdWindowId,
                reusedExisting,
                chatUrl: snapReady.url || tInfo.url || '',
                error: snapReady.blockReason,
              }),
            }).catch(() => {});
          }
          return;
        }
        if (snapReady && snapReady.hasComposer) {
          break;
        }
      }
    }
    await sleep(450);

    const checkBlock = await inspectClaudeTabLatestResponse(tabId);
    if (checkBlock && checkBlock.blockReason) {
      if (trySettleExternalAsk(task.id)) {
        await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            tabId,
            windowId: createdWindowId,
            reusedExisting,
            chatUrl: checkBlock.url || '',
            error: checkBlock.blockReason,
          }),
        }).catch(() => {});
      }
      return;
    }

    const baselineCount = (checkBlock && checkBlock.count) || 0;
    const baselineText = ((checkBlock && checkBlock.text) || '').trim();

    const orderPayload = {
      target: 'CLAUDE',
      action: 'ASK_EXTERNAL_CLAUDE',
      requestId: task.id,
      prompt: task.prompt,
    };
    let deliveredAck = false;
    for (let tryIdx = 0; tryIdx < 8; tryIdx++) {
      await ensureScriptInjected(tabId, 'claude-content.js');
      await sleep(350);
      const ack = await chrome.tabs.sendMessage(tabId, orderPayload).catch(() => null);
      if (ack && ack.handled) {
        deliveredAck = true;
        break;
      }
      await sleep(400);
    }

    if (!deliveredAck) {
      await forceSubmitPromptInClaudeTab(tabId, task.prompt);
    }

    let stableDoneTicks = 0;
    let lastText = '';
    for (let i = 0; i < 150; i++) {
      await sleep(2000);
      await chrome.runtime.getPlatformInfo().catch(() => null);
      if (settledExternalAskIds.has(task.id) || !pendingExternalCheckActive(task.id)) break;
      const tStillExists = await chrome.tabs.get(tabId).catch(() => null);
      if (!tStillExists) break;
      const snap = await inspectClaudeTabLatestResponse(tabId);
      if (!snap) continue;
      if (snap.blockReason) {
        if (trySettleExternalAsk(task.id)) {
          await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: false,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              chatUrl: snap.url || '',
              error: snap.blockReason,
            }),
          }).catch(() => {});
        }
        return;
      }
      if (snap.userQueries === 0 && snap.count === 0 && !snap.generating && i === 6 && snap.hasComposer) {
        const composerRemainingRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const el =
                document.querySelector('div.ProseMirror[contenteditable="true"]') ||
                document.querySelector('[data-testid="chat-input"]') ||
                document.querySelector('fieldset div[contenteditable="true"]') ||
                document.querySelector('div[contenteditable="true"][role="textbox"]');
              if (!el) return -1;
              const val =
                el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent;
              return String(val || '').trim().length;
            },
          })
          .catch(() => null);
        const remLen =
          composerRemainingRes && composerRemainingRes[0] && typeof composerRemainingRes[0].result === 'number'
            ? composerRemainingRes[0].result
            : -1;
        if (remLen > 0) {
          await forceSubmitPromptInClaudeTab(tabId, task.prompt);
          continue;
        }
      }
      const trimmedSnapText = (snap.text || '').trim();
      const isNewTurn =
        snap.count > baselineCount || (trimmedSnapText.length > 0 && trimmedSnapText !== baselineText);
      const readyEnough = trimmedSnapText.length >= 1;
      const neededStableTicks = snap.hasFinishActions ? 2 : 3;
      if (isNewTurn && !snap.generating && readyEnough) {
        if (snap.text === lastText) {
          stableDoneTicks += 1;
        } else {
          lastText = snap.text;
          stableDoneTicks = 1;
        }
        if (stableDoneTicks >= neededStableTicks) {
          if (trySettleExternalAsk(task.id)) {
            await fetch('http://localhost:4200/api/claude-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: true,
                tabId,
                windowId: createdWindowId,
                reusedExisting,
                verifiedModel: snap.verifiedModel || 'Claude Web',
                response: snap.text,
                chatUrl: snap.url,
              }),
            }).catch(() => {});
          }
          return;
        }
      } else {
        lastText = snap.text || '';
        stableDoneTicks = 0;
      }
    }
  } finally {
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
    await cleanupActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpen: reusedExisting,
    });
  }
}

const GROK_TAB_URL_PATTERNS = ['https://grok.com/*', 'https://*.grok.com/*'];

async function inspectGrokTabLatestResponse(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        if (!window.__HUELLAS_BG_RAF_PATCHED__) {
          window.__HUELLAS_BG_RAF_PATCHED__ = true;
          const nativeRAF = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (cb) => {
            if (document.visibilityState === 'hidden') {
              return window.setTimeout(() => cb(performance.now()), 16);
            }
            return nativeRAF(cb);
          };
        }
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const url = window.location.href || '';
        let blockReason = '';
        if (/\/sign-in|\/sign-up|accounts\.x\.ai|x\.com\/i\/flow\/login/i.test(url)) {
          blockReason = 'Grok Web requiere iniciar sesión en Google Chrome (https://grok.com/).';
        } else if (
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], iframe[src*="hcaptcha" i], iframe[src*="recaptcha" i], #challenge-running, #cf-challenge-running, #challenge-form, [data-testid*="captcha" i]'
          ) ||
          /just a moment\.\.\.|attention required|checking your browser|verify you are human|verificaci[oó]n/i.test(
            document.title || ''
          )
        ) {
          blockReason =
            'Grok Web mostró una verificación de seguridad / Cloudflare Turnstile en el navegador. Complétala manualmente en Chrome o usa el prompt copiable.';
        }

        const composerSelectors = [
          '[data-testid="chat-input"] div.ProseMirror[contenteditable="true"]',
          'div.tiptap.ProseMirror[contenteditable="true"]',
          '[data-testid="chat-input"] div[contenteditable="true"][role="textbox"]',
          'form[data-composer] div[contenteditable="true"]',
          'div.ProseMirror[contenteditable="true"]',
          'div[contenteditable="true"][role="textbox"]',
          'form[data-composer] textarea',
          'form textarea',
        ];
        let composer = null;
        for (const s of composerSelectors) {
          const el = document.querySelector(s);
          if (isVis(el)) {
            composer = el;
            break;
          }
        }

        if (!blockReason && !composer) {
          const loginBtn = Array.from(document.querySelectorAll('button, a')).find((el) => {
            if (!isVis(el)) return false;
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /^(log\s*in|sign\s*in|sign\s*up|iniciar\s+sesi[oó]n|registrarse|continue\s+with\s+google|continuar\s+con\s+google)$/i.test(
              t
            );
          });
          if (loginBtn) {
            blockReason =
              'No hay sesión iniciada en Grok Web dentro del navegador donde está abierto Huellas Master (https://grok.com/). Inicia sesión allí e inténtalo de nuevo.';
          }
        }

        const stopSelectors = [
          'button[data-testid="chat-stop"]',
          'button[data-testid="stop-button"]',
          'button[aria-label*="Stop" i]',
          'button[aria-label*="Detener" i]',
        ];
        let hasExplicitStopBtn = false;
        for (const s of stopSelectors) {
          for (const stEl of document.querySelectorAll(s)) {
            if (isVis(stEl)) {
              hasExplicitStopBtn = true;
              break;
            }
          }
          if (hasExplicitStopBtn) break;
        }
        let generating = hasExplicitStopBtn;

        let verifiedModel = 'Grok Web';
        const modelBtnCandidates = document.querySelectorAll(
          'button[aria-label^="Modelo:" i], button[aria-label^="Model:" i], form[data-composer] button[aria-haspopup="menu"]'
        );
        for (const mBtn of modelBtnCandidates) {
          if (!isVis(mBtn)) continue;
          const aria = (mBtn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const txt = (mBtn.innerText || mBtn.textContent || '').replace(/\s+/g, ' ').trim();
          if (/attach|agrega|archivo|connect|conectar|cuenta|account|proyecto|project|chat/i.test(aria)) continue;
          if (/^modelo:|^model:/i.test(aria) || /^(fast|build|auto|expert|heavy|r[aá]pido|grok)\b/i.test(txt)) {
            verifiedModel =
              aria && txt && !aria.toLowerCase().includes(txt.toLowerCase())
                ? `Grok Web (${aria} · ${txt})`
                : `Grok Web (${aria || txt})`;
            break;
          }
        }

        const rawNodes = Array.from(
          document.querySelectorAll('[data-testid="assistant-message"], div[data-message-author-role="assistant"]')
        );
        const uniqueNodes = rawNodes.filter((el, idx, arr) => el && arr.indexOf(el) === idx);
        const nodes = uniqueNodes.filter((el, _i, arr) => !arr.some((other) => other !== el && other.contains(el)));

        const extractCleanText = (rootEl) => {
          if (!rootEl) return '';
          const clone = rootEl.cloneNode(true);
          clone
            .querySelectorAll(
              '[data-testid="conversation-trace-slot"], [data-testid="response-footer-actions"], [data-testid*="thinking" i], [data-testid*="thought" i], [class*="thinking" i], [class*="thought" i], [class*="reasoning" i], details, summary'
            )
            .forEach((el) => el.remove());
          clone
            .querySelectorAll(
              '.sr-only, button, [role="button"]:not(:has(pre)), [role="checkbox"], .copy-code-button, [data-testid*="copy" i], script, style, svg'
            )
            .forEach((el) => el.remove());
          clone.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
          clone.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, tr, blockquote, hr').forEach((el) => {
            el.prepend('\n');
            el.append('\n');
          });
          return (clone.textContent || '')
            .replace(/^(?:\s*Grok\s*:?\s*\n)+/i, '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        };

        let text = '';
        let hasFinishActions = false;
        let hasMarkdown = false;
        if (nodes.length > 0) {
          const lastNode = nodes[nodes.length - 1];
          const turnContainer =
            lastNode.closest('[id^="response-"], article') || lastNode.parentElement || lastNode;
          const footerActions = turnContainer.querySelector('[data-testid="response-footer-actions"]');
          hasFinishActions = Boolean(
            (footerActions && isVis(footerActions)) ||
              turnContainer.querySelector(
                'button[aria-label*="Copy" i], button[aria-label*="Copiar" i], button[aria-label*="Regenerate" i], button[aria-label*="Regenerar" i]'
              )
          );
          const mdSelector = '.response-content-markdown, .markdown, .prose';
          const rawMd = [
            ...(lastNode.matches && lastNode.matches(mdSelector) ? [lastNode] : []),
            ...Array.from(lastNode.querySelectorAll(mdSelector)),
          ];
          const markdownBlocks = rawMd.filter(
            (n, _i, arr) => !arr.some((other) => other !== n && other.contains(n))
          );
          hasMarkdown = markdownBlocks.length > 0;
          if (markdownBlocks.length > 0) {
            text = markdownBlocks
              .map((b) => extractCleanText(b))
              .filter(Boolean)
              .join('\n\n')
              .trim();
          }
          if (!text) {
            text = extractCleanText(lastNode);
          }
          if (/^(?:thinking\.{0,3}|pensando\.{0,3}|razonando\.{0,3}|grok)$/i.test(text)) {
            text = '';
          }
        }

        const userQueries = document.querySelectorAll(
          '[data-testid="user-message"], div[data-message-author-role="user"]'
        ).length;
        if (hasFinishActions && !hasExplicitStopBtn) {
          generating = false;
        } else if (!generating && userQueries > 0 && (nodes.length === 0 || !text)) {
          generating = true;
        }

        return {
          url,
          blockReason,
          hasComposer: Boolean(composer),
          userQueries,
          generating,
          verifiedModel,
          count: nodes.length,
          hasFinishActions,
          hasMarkdown,
          text,
        };
      },
    });
    return (res && res[0] && res[0].result) || null;
  } catch {
    return null;
  }
}

async function forceSubmitPromptInGrokTab(tabId, promptText) {
  try {
    const snapBefore = await inspectGrokTabLatestResponse(tabId);
    const beforeUrl = (snapBefore && snapBefore.url) || '';
    const beforeUserQueries = (snapBefore && snapBefore.userQueries) || 0;
    const beforeCount = (snapBefore && snapBefore.count) || 0;

    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [String(promptText || '')],
        func: async (rawText) => {
          if (!window.__HUELLAS_BG_RAF_PATCHED__) {
            window.__HUELLAS_BG_RAF_PATCHED__ = true;
            const nativeRAF = window.requestAnimationFrame.bind(window);
            window.requestAnimationFrame = (cb) => {
              if (document.visibilityState === 'hidden') {
                return window.setTimeout(() => cb(performance.now()), 16);
              }
              return nativeRAF(cb);
            };
          }
          const yieldMacrotask = () =>
            new Promise((resolve) => {
              try {
                const mc = new MessageChannel();
                mc.port1.onmessage = () => resolve();
                mc.port2.postMessage(0);
              } catch {
                setTimeout(resolve, 16);
              }
            });
          const waitTick = async (ms) => {
            if (document.visibilityState === 'hidden') {
              const loops = Math.max(2, Math.min(8, Math.ceil(ms / 15)));
              for (let k = 0; k < loops; k++) {
                await yieldMacrotask();
              }
              return;
            }
            await new Promise((r) => setTimeout(r, ms));
          };
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const composerSelectors = [
            '[data-testid="chat-input"] div.ProseMirror[contenteditable="true"]',
            'div.tiptap.ProseMirror[contenteditable="true"]',
            '[data-testid="chat-input"] div[contenteditable="true"][role="textbox"]',
            'form[data-composer] div[contenteditable="true"]',
            'div.ProseMirror[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            'form[data-composer] textarea',
          ];
          let inputEl = null;
          for (const s of composerSelectors) {
            const el = document.querySelector(s);
            if (isVis(el)) {
              inputEl = el;
              break;
            }
          }
          if (!inputEl) return { ok: false };

          // Ensure Grok mode is set to Fast before submitting
          try {
            let grokModelBtn = null;
            const mCands = document.querySelectorAll(
              'button[aria-label^="Modelo:" i], button[aria-label^="Model:" i], form[data-composer] button[aria-haspopup="menu"]'
            );
            for (const b of mCands) {
              if (!isVis(b)) continue;
              const aria = (b.getAttribute('aria-label') || '').trim();
              const txt = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
              if (/attach|agrega|archivo|connect|conectar|cuenta|account|proyecto|project|chat/i.test(aria)) continue;
              if (/^modelo:|^model:/i.test(aria) || /^(fast|build|auto|expert|heavy|r[aá]pido|grok)\b/i.test(txt)) {
                grokModelBtn = b;
                break;
              }
            }
            if (grokModelBtn) {
              const curLabel = (
                (grokModelBtn.innerText || '') +
                ' ' +
                (grokModelBtn.getAttribute('aria-label') || '')
              )
                .replace(/\s+/g, ' ')
                .trim();
              if (/\b(fast|r[aá]pido)\b/i.test(curLabel)) {
                if (grokModelBtn.getAttribute('aria-expanded') === 'true') {
                  document.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
                  );
                  await waitTick(80);
                  if (grokModelBtn.getAttribute('aria-expanded') === 'true') {
                    grokModelBtn.click();
                    await waitTick(80);
                  }
                }
              } else {
                if (grokModelBtn.getAttribute('aria-expanded') !== 'true') {
                  grokModelBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                  grokModelBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                  grokModelBtn.click();
                  await waitTick(200);
                }
                const fastOpt = Array.from(
                  document.querySelectorAll(
                    '[role="menu"] [role="menuitemcheckbox"], [role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitem"], [role="listbox"] [role="option"]'
                  )
                ).find((el) => {
                  if (!isVis(el)) return false;
                  const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                  return /^(fast|r[aá]pido)\b/i.test(t);
                });
                if (fastOpt) {
                  fastOpt.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                  fastOpt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                  fastOpt.click();
                  await waitTick(150);
                }
                if (grokModelBtn.getAttribute('aria-expanded') === 'true') {
                  document.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
                  );
                  await waitTick(80);
                }
              }
            }
          } catch {}

          inputEl.focus();
          const normalizedTarget = String(rawText || '').replace(/\s+/g, ' ').trim();
          const expectedPrefix = normalizedTarget.slice(0, Math.min(28, normalizedTarget.length));

          if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
            if (setter) setter.call(inputEl, rawText);
            else inputEl.value = rawText;
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            let pmApplied = false;
            try {
              const pmHost =
                (inputEl.pmViewDesc && inputEl) ||
                inputEl.closest('.ProseMirror') ||
                inputEl.querySelector('.ProseMirror');
              const pmView = pmHost && pmHost.pmViewDesc && pmHost.pmViewDesc.view;
              if (pmView && pmView.state && pmView.dispatch) {
                const { state } = pmView;
                const schema = state.schema;
                let tr = state.tr;
                if (schema && schema.nodes && schema.nodes.paragraph) {
                  const lines = String(rawText || '').split('\n');
                  const paras = lines.map((line) =>
                    line.length > 0
                      ? schema.nodes.paragraph.create(null, schema.text(line))
                      : schema.nodes.paragraph.create()
                  );
                  tr = state.tr.replaceWith(0, state.doc.content.size, paras);
                } else {
                  tr = state.tr.insertText(String(rawText || ''), 0, state.doc.content.size);
                }
                pmView.dispatch(tr);
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
                await waitTick(45);
                const afterPm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
                if (afterPm && (!expectedPrefix || afterPm.startsWith(expectedPrefix))) {
                  pmApplied = true;
                }
              }
            } catch {}

            if (!pmApplied) {
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('delete', false);
              } catch {}
              if (((inputEl.innerText || inputEl.textContent || '').trim()).length > 0) {
                inputEl.innerHTML = '<p><br></p>';
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })
                );
                await waitTick(45);
              }
              try {
                inputEl.focus();
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                const dt = new DataTransfer();
                dt.setData('text/plain', String(rawText || ''));
                inputEl.dispatchEvent(
                  new ClipboardEvent('paste', {
                    bubbles: true,
                    cancelable: true,
                    clipboardData: dt,
                  })
                );
                await waitTick(60);
              } catch {}

              let curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(inputEl);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  document.execCommand('insertText', false, rawText);
                } catch {}
                curNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
              }

              if (!curNorm || (expectedPrefix && !curNorm.startsWith(expectedPrefix))) {
                inputEl.innerHTML = '';
                for (const line of String(rawText || '').split('\n')) {
                  const p = document.createElement('p');
                  if (line.length > 0) p.textContent = line;
                  else p.appendChild(document.createElement('br'));
                  inputEl.appendChild(p);
                }
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: rawText })
                );
              }
            }
          }

          const findGrokSendButton = () => {
            const sels = [
              'button[data-testid="chat-submit"]',
              'form[data-composer] button[type="submit"]',
              'button[aria-label="Enviar" i]',
              'button[aria-label*="Enviar mensaje" i]',
              'button[aria-label="Send" i]',
              'button[aria-label*="Send message" i]',
              'button[aria-label*="Submit" i]',
            ];
            for (const s of sels) {
              const b = document.querySelector(s);
              if (!b || !isVis(b)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              if (b.getAttribute('aria-haspopup') === 'menu' || b.getAttribute('aria-haspopup') === 'true') continue;
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              if (/model|modelo|attach|agrega|dictar|dictate|voz|voice|stop|detener/i.test(aria)) continue;
              return b;
            }
            return null;
          };

          let clickedSend = false;
          let sendBtn = findGrokSendButton();
          for (let w = 0; w < 12 && !sendBtn; w++) {
            await waitTick(35);
            sendBtn = findGrokSendButton();
          }
          if (sendBtn) {
            sendBtn.click();
            clickedSend = true;
          } else {
            inputEl.focus();
            inputEl.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }

          return { ok: true, clickedSend };
        },
      })
      .catch(() => null);

    for (const waitMs of [550, 750]) {
      await sleep(waitMs);
      const snapAfterMain = await inspectGrokTabLatestResponse(tabId);
      if (
        snapAfterMain &&
        (snapAfterMain.generating ||
          snapAfterMain.userQueries > beforeUserQueries ||
          snapAfterMain.count > beforeCount ||
          (snapAfterMain.url && snapAfterMain.url !== beforeUrl && /\/c\/[a-z0-9-]+/i.test(snapAfterMain.url)))
      ) {
        return true;
      }
    }
    return true;
  } catch {
    return false;
  }
}

let grokAcquireLockChain = Promise.resolve();
function withGrokAcquireLock(fn) {
  const next = grokAcquireLockChain.then(fn, fn);
  grokAcquireLockChain = next.catch(() => {});
  return next;
}

async function acquireGrokTabForExternalAsk(requestId) {
  return withGrokAcquireLock(async () => {
    const presence = await getHuellasBrowserProfilePresence();
    if (!presence.hasAppWindow && !presence.hasWorkspace) {
      throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
    }

    const busyTabIds = new Set();
    for (const [reqId, v] of activeExternalAskMap.entries()) {
      if (reqId !== requestId && v && v.tabId) busyTabIds.add(v.tabId);
    }
    const storedMap = await getStoredExternalAskMap();
    const nowMs = Date.now();
    for (const [reqId, v] of Object.entries(storedMap)) {
      if (!v || !v.tabId || reqId === requestId) continue;
      const ageMs = nowMs - Number(v.startedAt || 0);
      if (
        ageMs < 360000 &&
        ((latestServerActiveExternalAskIds && latestServerActiveExternalAskIds.has(reqId)) || ageMs < 20000)
      ) {
        busyTabIds.add(v.tabId);
      }
    }

    const openGrokTabs = (await chrome.tabs.query({ url: GROK_TAB_URL_PATTERNS }).catch(() => [])).filter(
      (t) => t && t.id && !busyTabIds.has(t.id)
    );

    if (openGrokTabs.length > 0) {
      const winTabCounts = new Map();
      for (const t of openGrokTabs) {
        if (typeof t.windowId === 'number' && !winTabCounts.has(t.windowId)) {
          const wTabs = await chrome.tabs.query({ windowId: t.windowId }).catch(() => []);
          winTabCounts.set(t.windowId, wTabs.length || 99);
        }
      }
      openGrokTabs.sort((a, b) => {
        const aStandalone = winTabCounts.get(a.windowId) === 1 ? 1 : 0;
        const bStandalone = winTabCounts.get(b.windowId) === 1 ? 1 : 0;
        if (bStandalone !== aStandalone) return bStandalone - aStandalone;
        if (Boolean(a.active) !== Boolean(b.active)) return Number(Boolean(a.active)) - Number(Boolean(b.active));
        const aInAppWin = a.windowId === presence.anchorWindowId ? 1 : 0;
        const bInAppWin = b.windowId === presence.anchorWindowId ? 1 : 0;
        if (bInAppWin !== aInAppWin) return bInAppWin - aInAppWin;
        return (b.lastAccessed || b.id || 0) - (a.lastAccessed || a.id || 0);
      });

      for (const candidateTab of openGrokTabs) {
        const tabId = candidateTab.id;
        const curSnap = await inspectGrokTabLatestResponse(tabId);
        if (curSnap && curSnap.generating) {
          continue;
        }

        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});

        let currentPathname = '';
        try {
          currentPathname = new URL((curSnap && curSnap.url) || candidateTab.url || '').pathname;
        } catch {}
        const isAlreadyFreshNewChat =
          (currentPathname === '/' || currentPathname === '') &&
          curSnap &&
          curSnap.userQueries === 0 &&
          curSnap.count === 0 &&
          !curSnap.generating;

        if (!isAlreadyFreshNewChat) {
          const clickedNewChatRes = await chrome.scripting
            .executeScript({
              target: { tabId },
              world: 'MAIN',
              func: () => {
                const isVis = (el) => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const exactSelectors = [
                  'button[aria-label="Nuevo chat" i]',
                  'button[aria-label="New chat" i]',
                  'a[href="/"]',
                ];
                for (const sel of exactSelectors) {
                  const el = document.querySelector(sel);
                  if (isVis(el)) {
                    el.click();
                    return true;
                  }
                }
                const newBtn = Array.from(document.querySelectorAll('button')).find((b) => {
                  if (!isVis(b)) return false;
                  const aria = (b.getAttribute('aria-label') || '').trim();
                  if (/in\s+/i.test(aria)) return false;
                  const t = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
                  return /^(nuevo\s+chat|new\s+chat)\b/i.test(t);
                });
                if (newBtn) {
                  newBtn.click();
                  return true;
                }
                return false;
              },
            })
            .catch(() => null);

          const clickedNewChat = Boolean(clickedNewChatRes && clickedNewChatRes[0] && clickedNewChatRes[0].result);
          let switchedCleanly = false;
          if (clickedNewChat) {
            for (let poll = 0; poll < 7; poll++) {
              await sleep(220);
              const s = await inspectGrokTabLatestResponse(tabId);
              let pName = '';
              try {
                pName = new URL((s && s.url) || '').pathname;
              } catch {}
              if (s && (pName === '/' || pName === '') && s.userQueries === 0 && s.count === 0 && !s.generating) {
                switchedCleanly = true;
                break;
              }
            }
          }

          if (!switchedCleanly) {
            await chrome.tabs.update(tabId, { url: 'https://grok.com/' }).catch(() => {});
          }
        }

        if (requestId) {
          await registerActiveExternalAskWindow(requestId, null, tabId, {
            keepOpenOnCleanup: true,
          });
        }
        return {
          createdWindowId: null,
          tabId,
          reusedExisting: true,
          hasAppWindow: presence.hasAppWindow,
        };
      }
    }

    const opened = await createTemporaryTabInAppWindow('https://grok.com/');
    if (requestId) {
      await registerActiveExternalAskWindow(requestId, opened.createdWindowId, opened.tabId, {
        keepOpenOnCleanup: false,
      });
    }
    return {
      createdWindowId: opened.createdWindowId,
      tabId: opened.tabId,
      reusedExisting: false,
      hasAppWindow: opened.hasAppWindow,
    };
  });
}

async function runExternalGrokAskOrder(task) {
  if (!task || !task.id || !task.prompt) return;
  if (task.prompt === '__READ_CURRENT__') {
    const grokTabs = await chrome.tabs.query({ url: GROK_TAB_URL_PATTERNS }).catch(() => []);
    const preferredTab = grokTabs[grokTabs.length - 1] || grokTabs[0] || null;
    if (!preferredTab || !preferredTab.id) {
      await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: task.id, ok: false, error: 'No hay pestaña de Grok abierta.' }),
      }).catch(() => {});
      return;
    }
    const snap = await inspectGrokTabLatestResponse(preferredTab.id);
    await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: task.id,
        ok: Boolean(snap && snap.text),
        reusedExisting: true,
        verifiedModel: (snap && snap.verifiedModel) || 'Grok Web',
        response: (snap && snap.text) || '',
        chatUrl: (snap && snap.url) || preferredTab.url || '',
        error: snap && !snap.text ? 'Respuesta vacía en la pestaña actual de Grok.' : undefined,
      }),
    }).catch(() => {});
    return;
  }

  activeExternalAskCount += 1;
  let createdWindowId = null;
  let tabId = null;
  let reusedExisting = false;
  try {
    await registerActiveExternalAskWindow(task.id, null, null, {
      keepOpenOnCleanup: true,
    });
    const opened = await acquireGrokTabForExternalAsk(task.id);
    createdWindowId = opened.createdWindowId;
    tabId = opened.tabId;
    reusedExisting = Boolean(opened.reusedExisting);

    await registerActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpenOnCleanup: reusedExisting,
    });
    await fetch('http://localhost:4200/api/grok-web/ask-external-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        windowId: createdWindowId,
        tabId,
        reusedExisting,
        hasAppWindow: opened.hasAppWindow,
        hasWorkspace: true,
      }),
    }).catch(() => {});

    for (let w = 0; w < 35; w++) {
      await sleep(400);
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tInfo && tInfo.status === 'complete' && /^https:\/\/([a-z0-9-]+\.)?grok\.com/i.test(tInfo.url || '')) {
        const snapReady = await inspectGrokTabLatestResponse(tabId);
        if (snapReady && snapReady.blockReason && w >= 4) {
          if (trySettleExternalAsk(task.id)) {
            await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: false,
                tabId,
                windowId: createdWindowId,
                reusedExisting,
                chatUrl: snapReady.url || tInfo.url || '',
                error: snapReady.blockReason,
              }),
            }).catch(() => {});
          }
          return;
        }
        if (snapReady && snapReady.hasComposer) {
          break;
        }
      }
    }
    await sleep(450);

    const checkBlock = await inspectGrokTabLatestResponse(tabId);
    if (checkBlock && checkBlock.blockReason) {
      if (trySettleExternalAsk(task.id)) {
        await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            tabId,
            windowId: createdWindowId,
            reusedExisting,
            chatUrl: checkBlock.url || '',
            error: checkBlock.blockReason,
          }),
        }).catch(() => {});
      }
      return;
    }

    const baselineCount = (checkBlock && checkBlock.count) || 0;
    const baselineText = ((checkBlock && checkBlock.text) || '').trim();

    const orderPayload = {
      target: 'GROK',
      action: 'ASK_EXTERNAL_GROK',
      requestId: task.id,
      prompt: task.prompt,
    };
    let deliveredAck = false;
    for (let tryIdx = 0; tryIdx < 8; tryIdx++) {
      await ensureScriptInjected(tabId, 'grok-content.js');
      await sleep(350);
      const ack = await chrome.tabs.sendMessage(tabId, orderPayload).catch(() => null);
      if (ack && ack.handled) {
        deliveredAck = true;
        break;
      }
      await sleep(400);
    }

    if (!deliveredAck) {
      await forceSubmitPromptInGrokTab(tabId, task.prompt);
    }

    let stableDoneTicks = 0;
    let lastText = '';
    for (let i = 0; i < 150; i++) {
      await sleep(2000);
      await chrome.runtime.getPlatformInfo().catch(() => null);
      if (settledExternalAskIds.has(task.id) || !pendingExternalCheckActive(task.id)) break;
      const tStillExists = await chrome.tabs.get(tabId).catch(() => null);
      if (!tStillExists) break;
      const snap = await inspectGrokTabLatestResponse(tabId);
      if (!snap) continue;
      if (snap.blockReason) {
        if (trySettleExternalAsk(task.id)) {
          await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: false,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              chatUrl: snap.url || '',
              error: snap.blockReason,
            }),
          }).catch(() => {});
        }
        return;
      }
      if (snap.userQueries === 0 && snap.count === 0 && !snap.generating && i === 6 && snap.hasComposer) {
        await forceSubmitPromptInGrokTab(tabId, task.prompt);
        continue;
      }
      const trimmedSnapText = (snap.text || '').trim();
      const isNewTurn =
        snap.count > baselineCount || (trimmedSnapText.length > 0 && trimmedSnapText !== baselineText);
      const readyEnough = trimmedSnapText.length >= 1;
      const neededStableTicks = snap.hasFinishActions ? 2 : 3;
      if (isNewTurn && !snap.generating && readyEnough) {
        if (snap.text === lastText) {
          stableDoneTicks += 1;
        } else {
          lastText = snap.text;
          stableDoneTicks = 1;
        }
        if (stableDoneTicks >= neededStableTicks) {
          if (trySettleExternalAsk(task.id)) {
            await fetch('http://localhost:4200/api/grok-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: true,
                tabId,
                windowId: createdWindowId,
                reusedExisting,
                verifiedModel: snap.verifiedModel || 'Grok Web',
                response: snap.text,
                chatUrl: snap.url,
              }),
            }).catch(() => {});
          }
          return;
        }
      } else {
        lastText = snap.text || '';
        stableDoneTicks = 0;
      }
    }
  } finally {
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
    await cleanupActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpen: reusedExisting,
    });
  }
}

const COPILOT_TAB_URL_PATTERNS = [
  'https://copilot.microsoft.com/*',
  'https://*.copilot.microsoft.com/*',
  'https://copilot.com/*',
  'https://*.copilot.com/*',
  'https://m365.cloud.microsoft/*',
  'https://copilot.cloud.microsoft/*',
];

async function inspectCopilotTabLatestResponse(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: () => {
        if (!window.__HUELLAS_BG_RAF_PATCHED__) {
          window.__HUELLAS_BG_RAF_PATCHED__ = true;
          const nativeRAF = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (cb) => {
            if (document.visibilityState === 'hidden') {
              return window.setTimeout(() => cb(performance.now()), 16);
            }
            return nativeRAF(cb);
          };
        }
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const deepQueryAll = (selector, root = document) => {
          const results = [];
          const seen = new Set();
          const visit = (node) => {
            if (!node) return;
            try {
              const matched = node.querySelectorAll ? node.querySelectorAll(selector) : [];
              for (const el of matched) {
                if (!seen.has(el)) {
                  seen.add(el);
                  results.push(el);
                }
              }
            } catch {}
            try {
              const all = node.querySelectorAll ? node.querySelectorAll('*') : [];
              for (const el of all) {
                if (el.shadowRoot) visit(el.shadowRoot);
              }
            } catch {}
          };
          visit(root);
          return results;
        };

        const url = window.location.href || '';
        try {
          document
            .querySelectorAll(
              'button[data-testid="fre-text-forward-close-button"], button[aria-label="Descartar alerta" i], button[aria-label="Dismiss alert" i]'
            )
            .forEach((b) => {
              if (isVis(b)) b.click();
            });
        } catch {}
        const composerSelectors = [
          '#m365-chat-editor-target-element',
          '#m365-chat-input-shared-id',
          'span#m365-chat-editor-target-element[role="textbox"]',
          'textarea#userInput',
          'textarea[data-testid="composer-input"]',
          'textarea[data-testid*="composer" i]',
          'textarea[data-testid*="chat-input" i]',
          '[data-testid*="chat-input" i] [contenteditable="true"]',
          '[data-testid*="composer" i] [contenteditable="true"]',
          'textarea[placeholder*="Copilot" i]',
          'textarea[placeholder*="Message" i]',
          'textarea[placeholder*="Mensaje" i]',
          'textarea[placeholder*="Ask" i]',
          'textarea[placeholder*="Pregunta" i]',
          '#userInput[contenteditable="true"]',
          '[data-testid="composer-input"][contenteditable="true"]',
          'div[role="textbox"][contenteditable="true"]',
          'span[role="textbox"][contenteditable="true"]',
          'span[role="textbox"]',
          'textarea',
        ];
        let composer = null;
        for (const sel of composerSelectors) {
          const els = deepQueryAll(sel);
          for (const el of els) {
            if (isVis(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') {
              composer = el;
              break;
            }
          }
          if (composer) break;
        }

        let blockReason = '';
        if (/login\.live\.com|login\.microsoftonline\.com|account\.microsoft\.com\/auth|\/login\?/i.test(url)) {
          blockReason =
            'No hay sesión iniciada en Microsoft Copilot Web dentro de Google Chrome. Inicia sesión en la pestaña abierta de Copilot e inténtalo de nuevo.';
        } else if (
          !composer &&
          (document.querySelector('link[href*="unauth-copilotcom" i], script[src*="unauth-copilotcom" i]') ||
            (/copilot\.com\/([a-z]{2}-[a-z]{2,}\/?)?$/i.test(url) &&
              /\b(iniciar\s+sesi[oó]n|sign\s*in)\b/i.test(document.title || '')))
        ) {
          blockReason =
            'No hay sesión iniciada en Microsoft Copilot Web dentro de Google Chrome (Microsoft Copilot requiere sesión gratuita iniciada). Inicia sesión en la pestaña de Copilot y avísame.';
        } else if (
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], iframe[src*="arkoselabs" i], iframe[src*="hcaptcha" i], #challenge-running, #cf-challenge-running, [data-testid*="captcha" i]'
          ) ||
          /\b(verificaci[oó]n\s+necesaria|verification\s+required|verify\s+you\s+are\s+human)\b/i.test(
            document.body ? document.body.innerText || '' : ''
          )
        ) {
          blockReason =
            'Microsoft Copilot Web mostró una verificación de seguridad/anti-bot ("Verificación necesaria") en el navegador. Complétala manualmente en Chrome.';
        }

        const stopSelectors = [
          'button.fai-SendButton[aria-label*="Detener" i]',
          'button.fai-SendButton[aria-label*="Stop" i]',
          'button.fai-SendButton[title*="Detener" i]',
          'button.fai-SendButton[title*="Stop" i]',
          'button[data-testid="stop-button"]',
          'button[aria-label="Stop responding" i]',
          'button[aria-label*="Stop responding" i]',
          'button[aria-label*="Stop generating" i]',
          'button[aria-label*="Detener" i]',
          'button[title*="Stop" i]',
          'button[title*="Detener" i]',
        ];
        let hasExplicitStopBtn = false;
        for (const s of stopSelectors) {
          const stopEls = deepQueryAll(s);
          for (const stEl of stopEls) {
            if (isVis(stEl) && !stEl.disabled && stEl.getAttribute('aria-disabled') !== 'true') {
              hasExplicitStopBtn = true;
              break;
            }
          }
          if (hasExplicitStopBtn) break;
        }
        let generating =
          hasExplicitStopBtn ||
          Boolean(
            document.querySelector(
              '[data-is-streaming="true"], [aria-busy="true"][data-content="ai-message"], [aria-busy="true"][class*="fai-" i]'
            )
          );

        let verifiedModel = 'Microsoft Copilot Web';
        const modeBtns = deepQueryAll(
          'button[aria-label*="Selector de modelos" i], button[aria-label*="Model selector" i], button[data-testid*="mode-selector" i], button[data-testid*="model-selector" i], button[data-testid*="composer-mode" i], button[aria-label*="Auto" i], button[aria-label*="Think Deeper" i], button[aria-label*="Quick response" i], button[aria-label*="Respuesta rápida" i], button[aria-label*="Smart" i]'
        );
        for (const mb of modeBtns) {
          if (isVis(mb)) {
            const txt = (mb.innerText || mb.textContent || mb.getAttribute('aria-label') || '')
              .replace(/\s+/g, ' ')
              .trim();
            if (txt && txt.length <= 50) {
              verifiedModel = `Microsoft Copilot Web (${txt})`;
              break;
            }
          }
        }

        const rawUserNodes = deepQueryAll(
          '[data-content="user-message"], [data-testid="user-message"], [data-testid*="user-message" i], [data-testid*="user-query" i], [data-author="user"], [data-message-author-role="user"], [class*="fai-UserMessage" i], [class*="UserMessage" i], [class*="user-message" i], [aria-label*="You said" i], [aria-label*="Dijiste" i], cib-message-group[source="user"]'
        );
        const uniqUsers = rawUserNodes.filter((el, idx, arr) => el && arr.indexOf(el) === idx);
        const userQueries = uniqUsers.filter(
          (el, _i, arr) => !arr.some((other) => other !== el && other.contains(el))
        ).length;

        const rawNodes = deepQueryAll(
          '[data-content="ai-message"], [data-testid="ai-message"], [data-testid="bot-message"], [data-testid*="copilot-message" i], [data-testid*="assistant-message" i], [class*="fai-CopilotMessage" i], [class*="CopilotMessage" i], [class*="fai-BotMessage" i], [class*="fai-AgentMessage" i], [role="article"][aria-label*="Copilot" i], div[class*="group/ai-message-item"], div[class*="group/ai-message"], [data-message-author-role="assistant"], cib-message-group[source="bot"]'
        );
        const uniqNodes = rawNodes.filter((el, idx, arr) => el && arr.indexOf(el) === idx);
        const nodes = uniqNodes.filter(
          (el, _i, arr) => !arr.some((other) => other !== el && other.contains(el))
        );

        const extractCleanText = (rootEl) => {
          if (!rootEl) return '';
          const clone = rootEl.cloneNode(true);
          clone
            .querySelectorAll(
              '.sr-only, button, [role="button"], [role="toolbar"], [role="menu"], nav, sup, .copy-code-button, [data-testid*="copy" i], [data-testid*="reaction" i], [data-testid*="feedback" i], [data-testid*="citation" i], [data-testid*="source" i], [data-testid*="suggestion" i], [data-testid*="followup" i], [class*="followup" i], [class*="citation" i], script, style, svg'
            )
            .forEach((el) => el.remove());
          clone.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
          clone
            .querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, tr, blockquote, hr')
            .forEach((el) => {
              el.prepend('\n');
              el.append('\n');
            });
          return (clone.textContent || '')
            .replace(/^(?:\s*(?:Copilot\s*(?:said|dijo)?)\s*:?\s*)+/i, '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        };

        let text = '';
        let hasFinishActions = false;
        if (nodes.length > 0) {
          const lastNode = nodes[nodes.length - 1];
          hasFinishActions = Boolean(
            lastNode.querySelector &&
              lastNode.querySelector(
                'button[aria-label*="Copy" i], button[aria-label*="Copiar" i], button[data-testid*="copy" i], button[aria-label*="Like" i], button[aria-label*="Thumbs" i], button[data-testid*="reaction" i], button[data-testid*="feedback" i]'
              )
          );
          const mdSelector = '[class*="markdown" i], [class*="prose" i], [data-testid*="markdown" i]';
          const rawMd = [
            ...(lastNode.matches && lastNode.matches(mdSelector) ? [lastNode] : []),
            ...Array.from(lastNode.querySelectorAll ? lastNode.querySelectorAll(mdSelector) : []),
          ];
          const markdownBlocks = rawMd.filter(
            (n, _i, arr) => !arr.some((other) => other !== n && other.contains(n))
          );
          if (markdownBlocks.length > 0) {
            text = markdownBlocks
              .map((b) => extractCleanText(b))
              .filter(Boolean)
              .join('\n\n')
              .trim();
          }
          if (!text) {
            text = extractCleanText(lastNode);
          }
          if (
            /^(?:thinking\.{0,3}|pensando\.{0,3}|razonando\.{0,3}|searching\.{0,3}|buscando\.{0,3}|generating\.{0,3})$/i.test(
              text
            )
          ) {
            text = '';
          }
        }

        if (!generating && userQueries > 0 && (nodes.length === 0 || !text)) {
          generating = true;
        }

        const msgBar = document.querySelector('.fui-MessageBar');
        const needsReload = Boolean(
          msgBar && isVis(msgBar) && /\b(actualice|actualizar|refresh|reload)\b/i.test(msgBar.innerText || '')
        );

        return {
          url,
          blockReason,
          needsReload,
          hasComposer: Boolean(composer),
          userQueries,
          generating,
          verifiedModel,
          count: nodes.length,
          hasFinishActions,
          text,
        };
      },
    });
    if (!Array.isArray(res) || res.length === 0) return null;
    const frames = res.map((r) => r && r.result).filter(Boolean);
    const withComposer = frames.find((f) => f.hasComposer);
    if (withComposer) return withComposer;
    const withBlock = frames.find((f) => f.blockReason);
    if (withBlock) return withBlock;
    return frames[0] || null;
  } catch {
    return null;
  }
}

async function forceSubmitPromptInCopilotTab(tabId, promptText) {
  try {
    const snapBefore = await inspectCopilotTabLatestResponse(tabId);
    const beforeUrl = (snapBefore && snapBefore.url) || '';
    const beforeUserQueries = (snapBefore && snapBefore.userQueries) || 0;
    const beforeCount = (snapBefore && snapBefore.count) || 0;

    const mainRes = await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        args: [String(promptText || '')],
        func: async (rawText) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const deepQueryAll = (selector, root = document) => {
            const out = [];
            const seen = new Set();
            const visit = (n) => {
              if (!n) return;
              try {
                for (const el of n.querySelectorAll ? n.querySelectorAll(selector) : []) {
                  if (!seen.has(el)) {
                    seen.add(el);
                    out.push(el);
                  }
                }
              } catch {}
              try {
                for (const el of n.querySelectorAll ? n.querySelectorAll('*') : []) {
                  if (el.shadowRoot) visit(el.shadowRoot);
                }
              } catch {}
            };
            visit(root);
            return out;
          };

          // Switch Auto / Smart / Think Deeper -> Quick response (Respuesta rápida)
          try {
            const modeTriggerSels = [
              'button[aria-label*="Selector de modelos" i]',
              'button[aria-label*="Model selector" i]',
              'button[data-testid*="mode-selector" i]',
              'button[data-testid*="model-selector" i]',
              'button[data-testid*="composer-mode" i]',
              'button[aria-label*="Auto" i]',
              'button[aria-label*="Think Deeper" i]',
              'button[aria-label*="Quick response" i]',
              'button[aria-label*="Respuesta rápida" i]',
              'button[aria-label*="Smart" i]',
            ];
            let mBtn = null;
            for (const ms of modeTriggerSels) {
              for (const el of deepQueryAll(ms)) {
                if (isVis(el) && !el.disabled) {
                  mBtn = el;
                  break;
                }
              }
              if (mBtn) break;
            }
            if (!mBtn) {
              for (const b of deepQueryAll('button')) {
                if (!isVis(b) || b.disabled) continue;
                const t = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
                if (/^(Auto|Smart|Think Deeper|Think deeper|Profundizar)$/i.test(t)) {
                  mBtn = b;
                  break;
                }
              }
            }
            if (mBtn) {
              const curModeLabel = (mBtn.innerText || mBtn.textContent || mBtn.getAttribute('aria-label') || '')
                .replace(/\s+/g, ' ')
                .trim();
              if (!/quick\s*response|respuesta\s*r[aá]pida/i.test(curModeLabel)) {
                for (const evType of ['pointerdown', 'mousedown', 'mouseup']) {
                  mBtn.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window }));
                }
                mBtn.click();
                let pickedMode = false;
                for (let poll = 0; poll < 8; poll++) {
                  await new Promise((r) => setTimeout(r, 90));
                  const items = deepQueryAll(
                    '[role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-collection-item], [data-testid*="quick" i], [class*="MenuItem" i], li, button'
                  ).filter((el) => el !== mBtn && isVis(el) && !mBtn.contains(el));
                  const matching = items.filter((el) => {
                    const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '')
                      .replace(/\s+/g, ' ')
                      .trim();
                    return txt.length <= 140 && /quick\s*response|respuesta\s*r[aá]pida/i.test(txt);
                  });
                  const innermost = matching.filter(
                    (el, _i, arr) => !arr.some((other) => other !== el && el.contains(other))
                  );
                  const pick = innermost[0] || matching[0];
                  if (pick) {
                    for (const evType of ['pointerdown', 'mousedown', 'mouseup']) {
                      pick.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window }));
                    }
                    pick.click();
                    pickedMode = true;
                    await new Promise((r) => setTimeout(r, 200));
                    break;
                  }
                }
                if (!pickedMode) {
                  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                }
              }
            }
          } catch {}

          const composerSels = [
            '#m365-chat-editor-target-element',
            '#m365-chat-input-shared-id',
            'span#m365-chat-editor-target-element[role="textbox"]',
            'textarea#userInput',
            'textarea[data-testid="composer-input"]',
            'textarea[data-testid*="composer" i]',
            'textarea[placeholder*="Copilot" i]',
            'textarea[placeholder*="Message" i]',
            'textarea[placeholder*="Mensaje" i]',
            'textarea[placeholder*="Ask" i]',
            '#userInput[contenteditable="true"]',
            'div[role="textbox"][contenteditable="true"]',
            'span[role="textbox"][contenteditable="true"]',
            'span[role="textbox"]',
            'textarea',
          ];
          let inputEl = null;
          for (const s of composerSels) {
            for (const c of deepQueryAll(s)) {
              if (isVis(c) && !c.disabled) {
                inputEl = c;
                break;
              }
            }
            if (inputEl) break;
          }
          if (!inputEl) return { ok: false, reason: 'no_input' };

          const cleanText = String(rawText || '').trim();
          const normalizedTarget = cleanText.replace(/\s+/g, ' ');
          const expectedPrefix = normalizedTarget.slice(0, Math.min(28, normalizedTarget.length));

          const curText = String(inputEl.value ?? inputEl.innerText ?? inputEl.textContent ?? '')
            .replace(/\s+/g, ' ')
            .trim();
          const alreadyHasText = Boolean(
            curText && (curText === normalizedTarget || (expectedPrefix && curText.startsWith(expectedPrefix)))
          );

          if (!alreadyHasText) {
            inputEl.focus();
            if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
              const proto =
                inputEl.tagName === 'TEXTAREA'
                  ? window.HTMLTextAreaElement.prototype
                  : window.HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              const tracker = inputEl._valueTracker;
              if (tracker && typeof tracker.setValue === 'function') {
                try {
                  tracker.setValue('');
                } catch {}
              }
              if (setter) setter.call(inputEl, cleanText);
              else inputEl.value = cleanText;
              inputEl.dispatchEvent(
                new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cleanText })
              );
              inputEl.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('delete', false);
              } catch {}
              if (((inputEl.innerText || inputEl.textContent || '').trim()).length > 0) {
                try {
                  inputEl.innerHTML = '<p><br></p>';
                } catch {
                  inputEl.textContent = '';
                }
              }
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(inputEl);
                sel.removeAllRanges();
                sel.addRange(range);
                const ok = document.execCommand('insertText', false, cleanText);
                const afterNorm = (inputEl.innerText || inputEl.textContent || '').replace(/\s+/g, ' ').trim();
                if (ok && afterNorm && (!expectedPrefix || afterNorm.startsWith(expectedPrefix))) {
                  inputEl.dispatchEvent(
                    new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cleanText })
                  );
                  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                  throw new Error('fallback_dom');
                }
              } catch {
                try {
                  inputEl.innerHTML = '';
                  const p = document.createElement('p');
                  p.textContent = cleanText;
                  inputEl.appendChild(p);
                } catch {
                  inputEl.textContent = cleanText;
                }
                inputEl.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cleanText })
                );
                inputEl.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
          }

          await new Promise((r) => setTimeout(r, 350));

          const sendSels = [
            'button.fai-SendButton',
            'button.fai-BebopLiteChatInput__send',
            'button[data-testid="submit-button"]',
            'button[data-testid*="submit" i]',
            'button[data-testid*="send" i]',
            'button[aria-label="Submit message" i]',
            'button[aria-label*="Submit message" i]',
            'button[aria-label*="Send message" i]',
            'button[aria-label*="Enviar mensaje" i]',
            'button[aria-label*="Submit" i]',
            'button[aria-label*="Send" i]',
            'button[aria-label*="Enviar" i]',
            'button[aria-label="Send" i]',
            'button[aria-label="Enviar" i]',
            'button[title*="Submit" i]',
            'button[title*="Send" i]',
            'button[title*="Enviar" i]',
            'button[type="submit"][aria-label*="Enviar" i]',
            'button[type="submit"][aria-label*="Send" i]',
            'form button[type="submit"]',
          ];
          for (const s of sendSels) {
            for (const b of deepQueryAll(s)) {
              if (isVis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
                b.click();
                return { ok: true, clickedSend: true };
              }
            }
          }

          inputEl.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            })
          );
          return { ok: true, clickedSend: false };
        },
      })
      .catch(() => null);

    await sleep(900);
    const snapAfter = await inspectCopilotTabLatestResponse(tabId);
    const submittedInMain = Boolean(
      snapAfter &&
        (snapAfter.generating ||
          snapAfter.userQueries > beforeUserQueries ||
          snapAfter.count > beforeCount ||
          (snapAfter.url && snapAfter.url !== beforeUrl && /\/(chats?|c)\//i.test(snapAfter.url)))
    );

    if (!submittedInMain) {
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      const isHiddenTab = Boolean(tabInfo && !tabInfo.active);
      const target = { tabId };
      try {
        await chrome.debugger.attach(target, '1.3');
      } catch {}
      try {
        const inputCoordsRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const sels = [
                '#m365-chat-editor-target-element',
                'span#m365-chat-editor-target-element[role="textbox"]',
                'textarea#userInput',
                'textarea[data-testid="composer-input"]',
                'div[role="textbox"][contenteditable="true"]',
                'span[role="textbox"][contenteditable="true"]',
                'textarea',
              ];
              for (const s of sels) {
                const el = document.querySelector(s);
                if (el && !el.disabled) {
                  el.focus();
                  try {
                    const sel = window.getSelection();
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    document.execCommand('delete', false);
                  } catch {}
                  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                    el.value = '';
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                  const r = el.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                  return { x: 0, y: 0 };
                }
              }
              return null;
            },
          })
          .catch(() => null);
        const inputCoords = (inputCoordsRes && inputCoordsRes[0] && inputCoordsRes[0].result) || null;
        if (!isHiddenTab && inputCoords && inputCoords.x > 0 && inputCoords.y > 0) {
          await dispatchHardwareClick(target, inputCoords.x, inputCoords.y).catch(() => {});
          await sleep(100);
        }
        await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const sels = [
                '#m365-chat-editor-target-element',
                'span#m365-chat-editor-target-element[role="textbox"]',
                'textarea#userInput',
                'textarea[data-testid="composer-input"]',
                'div[role="textbox"][contenteditable="true"]',
                'span[role="textbox"][contenteditable="true"]',
                'textarea',
              ];
              for (const s of sels) {
                const el = document.querySelector(s);
                if (el && !el.disabled) {
                  el.focus();
                  return true;
                }
              }
              return false;
            },
          })
          .catch(() => null);
        // Clear any leftover text inside Lexical via SelectAll + Backspace before inserting
        await cdpSendWithTimeout(
          target,
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            key: 'a',
            code: 'KeyA',
            modifiers: 4,
            commands: ['selectAll'],
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
          },
          300
        ).catch(() => {});
        await cdpSendWithTimeout(
          target,
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
          },
          300
        ).catch(() => {});
        await cdpSendWithTimeout(
          target,
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          },
          300
        ).catch(() => {});
        await cdpSendWithTimeout(
          target,
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          },
          300
        ).catch(() => {});
        await sleep(80);
        await cdpSendWithTimeout(target, 'Input.insertText', { text: String(promptText || '') }, 3000).catch(
          () => {}
        );
        await sleep(320);

        const btnCoordsRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
              const sels = [
                'button.fai-SendButton',
                'button.fai-BebopLiteChatInput__send',
                'button[data-testid="submit-button"]',
                'button[aria-label*="Submit message" i]',
                'button[aria-label*="Send message" i]',
                'button[aria-label*="Enviar mensaje" i]',
                'button[aria-label="Send" i]',
                'button[aria-label="Enviar" i]',
                'button[title*="Send" i]',
                'button[title*="Enviar" i]',
                'form button[type="submit"]',
              ];
              for (const s of sels) {
                const b = document.querySelector(s);
                if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
                  try {
                    b.click();
                  } catch {}
                  const r = b.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    return {
                      clickedDom: true,
                      x: Math.round(r.left + r.width / 2),
                      y: Math.round(r.top + r.height / 2),
                    };
                  }
                  return { clickedDom: true, x: 0, y: 0 };
                }
              }
              return null;
            },
          })
          .catch(() => null);
        const btnCoords = (btnCoordsRes && btnCoordsRes[0] && btnCoordsRes[0].result) || null;
        if (!btnCoords?.clickedDom && btnCoords && btnCoords.x > 0 && btnCoords.y > 0) {
          await dispatchHardwareClick(target, btnCoords.x, btnCoords.y).catch(() => {});
        } else if (!btnCoords?.clickedDom) {
          await cdpSendWithTimeout(
            target,
            'Input.dispatchKeyEvent',
            {
              type: 'rawKeyDown',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
              text: '\r',
              unmodifiedText: '\r',
            },
            450
          ).catch(() => {});
          await cdpSendWithTimeout(
            target,
            'Input.dispatchKeyEvent',
            {
              type: 'keyUp',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            },
            450
          ).catch(() => {});
        }
        await sleep(350);
      } finally {
        await chrome.debugger.detach(target).catch(() => {});
      }
    }
    const finalSnap = await inspectCopilotTabLatestResponse(tabId);
    return Boolean(
      submittedInMain ||
        (finalSnap &&
          (finalSnap.generating ||
            finalSnap.userQueries > beforeUserQueries ||
            finalSnap.count > beforeCount ||
            (finalSnap.url && finalSnap.url !== beforeUrl && /\/(chats?|c)\//i.test(finalSnap.url))))
    );
  } catch {
    return false;
  }
}

let copilotAcquireLockChain = Promise.resolve();
function withCopilotAcquireLock(fn) {
  const next = copilotAcquireLockChain.then(fn, fn);
  copilotAcquireLockChain = next.catch(() => {});
  return next;
}

async function acquireCopilotTabForExternalAsk(requestId) {
  return withCopilotAcquireLock(async () => {
    const presence = await getHuellasBrowserProfilePresence();
    if (!presence.hasAppWindow && !presence.hasWorkspace) {
      throw new Error('Este navegador/perfil no contiene la ventana abierta de Huellas Master.');
    }

    const busyTabIds = new Set();
    for (const [reqId, v] of activeExternalAskMap.entries()) {
      if (reqId !== requestId && v && v.tabId) busyTabIds.add(v.tabId);
    }
    const storedMap = await getStoredExternalAskMap();
    const nowMs = Date.now();
    for (const [reqId, v] of Object.entries(storedMap)) {
      if (!v || !v.tabId || reqId === requestId) continue;
      const ageMs = nowMs - Number(v.startedAt || 0);
      if (
        ageMs < 360000 &&
        ((latestServerActiveExternalAskIds && latestServerActiveExternalAskIds.has(reqId)) || ageMs < 20000)
      ) {
        busyTabIds.add(v.tabId);
      }
    }

    const openCopilotTabs = (
      await chrome.tabs.query({ url: COPILOT_TAB_URL_PATTERNS }).catch(() => [])
    ).filter((t) => t && t.id && !busyTabIds.has(t.id));

    if (openCopilotTabs.length > 0) {
      openCopilotTabs.sort((a, b) => {
        if (Boolean(a.active) !== Boolean(b.active)) return Number(Boolean(a.active)) - Number(Boolean(b.active));
        const aInAppWin = a.windowId === presence.anchorWindowId ? 1 : 0;
        const bInAppWin = b.windowId === presence.anchorWindowId ? 1 : 0;
        if (bInAppWin !== aInAppWin) return bInAppWin - aInAppWin;
        return (b.lastAccessed || b.id || 0) - (a.lastAccessed || a.id || 0);
      });

      for (const candidateTab of openCopilotTabs) {
        const tabId = candidateTab.id;
        const curSnap = await inspectCopilotTabLatestResponse(tabId);
        if (curSnap && curSnap.generating) {
          continue;
        }

        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});

        if (curSnap && curSnap.needsReload) {
          await chrome.tabs.update(tabId, { url: 'https://copilot.com/chat' }).catch(() => {});
          await sleep(1200);
        } else {
          const isAlreadyFreshNewChat =
            curSnap && curSnap.userQueries === 0 && curSnap.count === 0 && !curSnap.generating && curSnap.hasComposer;

          if (!isAlreadyFreshNewChat) {
            const clickedNewChatRes = await chrome.scripting
              .executeScript({
                target: { tabId },
                world: 'MAIN',
                func: () => {
                  const isVis = (el) => {
                    if (!el) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  };
                  const selectors = [
                    'button.fai-CopilotNavItem[aria-label="Chat" i]',
                    'a.fai-CopilotNavItem[aria-label*="Nuevo chat" i]',
                    'a.fai-CopilotNavItem[aria-label*="New chat" i]',
                    'a[aria-label*="Nuevo chat" i]',
                    'a[aria-label*="New chat" i]',
                    'button[data-testid="new-chat-button"]',
                    'button[data-testid*="new-chat" i]',
                    'button[aria-label*="New chat" i]',
                    'button[aria-label*="Nuevo chat" i]',
                    'button[aria-label*="Start new chat" i]',
                    'button[title*="New chat" i]',
                    'button[title*="Nuevo chat" i]',
                    'a[data-testid*="new-chat" i]',
                  ];
                  for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (isVis(el)) {
                      el.click();
                      return true;
                    }
                  }
                  return false;
                },
              })
              .catch(() => null);

            const clickedNewChat = Boolean(clickedNewChatRes && clickedNewChatRes[0] && clickedNewChatRes[0].result);
            let switchedCleanly = false;
            if (clickedNewChat) {
              for (let poll = 0; poll < 8; poll++) {
                await sleep(250);
                const s = await inspectCopilotTabLatestResponse(tabId);
                if (s && s.userQueries === 0 && s.count === 0 && !s.generating && s.hasComposer && !s.needsReload) {
                  switchedCleanly = true;
                  break;
                }
              }
            }
            if (!switchedCleanly) {
              await chrome.tabs.update(tabId, { url: 'https://copilot.com/chat' }).catch(() => {});
            }
          }
        }

        if (requestId) {
          await registerActiveExternalAskWindow(requestId, null, tabId, {
            keepOpenOnCleanup: true,
          });
        }
        return {
          createdWindowId: null,
          tabId,
          reusedExisting: true,
          hasAppWindow: presence.hasAppWindow,
        };
      }
    }

    const opened = await createTemporaryTabInAppWindow('https://copilot.com/chat');
    if (requestId) {
      await registerActiveExternalAskWindow(requestId, opened.createdWindowId, opened.tabId, {
        keepOpenOnCleanup: false,
      });
    }
    return {
      createdWindowId: opened.createdWindowId,
      tabId: opened.tabId,
      reusedExisting: false,
      hasAppWindow: opened.hasAppWindow,
    };
  });
}

async function runExternalCopilotAskOrder(task) {
  if (!task || !task.id || !task.prompt) return;
  if (task.prompt === '__READ_CURRENT__') {
    const copTabs = await chrome.tabs.query({ url: COPILOT_TAB_URL_PATTERNS }).catch(() => []);
    if (!copTabs || copTabs.length === 0) {
      await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: task.id, ok: false, error: 'No hay pestaña de Copilot abierta.' }),
      }).catch(() => {});
      return;
    }
    const orderedTabs = [...copTabs].sort((a, b) => {
      const aHasChat = /\/(chats?|c)\//i.test(a.url || '') ? 1 : 0;
      const bHasChat = /\/(chats?|c)\//i.test(b.url || '') ? 1 : 0;
      if (bHasChat !== aHasChat) return bHasChat - aHasChat;
      return Number(Boolean(b.active)) - Number(Boolean(a.active));
    });
    let chosenTab = orderedTabs[0];
    let chosenSnap = null;
    for (const candidate of orderedTabs) {
      if (!candidate.id) continue;
      const s = await inspectCopilotTabLatestResponse(candidate.id);
      if (!chosenSnap) {
        chosenTab = candidate;
        chosenSnap = s;
      }
      if (s && s.text) {
        chosenTab = candidate;
        chosenSnap = s;
        break;
      }
    }
    await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: task.id,
        ok: Boolean(chosenSnap && chosenSnap.text),
        reusedExisting: true,
        verifiedModel: (chosenSnap && chosenSnap.verifiedModel) || 'Microsoft Copilot Web',
        response: (chosenSnap && chosenSnap.text) || '',
        chatUrl: (chosenSnap && chosenSnap.url) || chosenTab.url || '',
        error: chosenSnap && !chosenSnap.text ? 'Respuesta vacía en la pestaña actual de Copilot.' : undefined,
      }),
    }).catch(() => {});
    return;
  }

  activeExternalAskCount += 1;
  let createdWindowId = null;
  let tabId = null;
  let reusedExisting = false;
  try {
    const opened = await acquireCopilotTabForExternalAsk(task.id);
    createdWindowId = opened.createdWindowId;
    tabId = opened.tabId;
    reusedExisting = Boolean(opened.reusedExisting);

    await registerActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpenOnCleanup: reusedExisting,
    });
    await fetch('http://localhost:4200/api/copilot-web/ask-external-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        windowId: createdWindowId,
        tabId,
        reusedExisting,
        hasAppWindow: opened.hasAppWindow,
        hasWorkspace: true,
      }),
    }).catch(() => {});

    for (let w = 0; w < 40; w++) {
      await sleep(400);
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      const curUrl = (tInfo && tInfo.url) || '';
      if (tInfo && /login\.live\.com|login\.microsoftonline\.com|account\.microsoft\.com\/auth/i.test(curUrl) && w >= 4) {
        await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            tabId,
            windowId: createdWindowId,
            reusedExisting,
            chatUrl: curUrl,
            error:
              'No hay sesión iniciada en Microsoft Copilot Web dentro de Google Chrome. Inicia sesión en la pestaña abierta de Copilot e inténtalo de nuevo.',
          }),
        }).catch(() => {});
        return;
      }
      if (
        tInfo &&
        tInfo.status === 'complete' &&
        /^https:\/\/([a-z0-9-]+\.)?(copilot\.microsoft\.com|copilot\.com|cloud\.microsoft)/i.test(curUrl)
      ) {
        const snapReady = await inspectCopilotTabLatestResponse(tabId);
        if (snapReady && snapReady.blockReason && w >= 4) {
          await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: false,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              chatUrl: snapReady.url || tInfo.url || '',
              error: snapReady.blockReason,
            }),
          }).catch(() => {});
          return;
        }
        if (snapReady && snapReady.hasComposer) {
          break;
        }
      }
    }
    await sleep(450);

    const checkBlock = await inspectCopilotTabLatestResponse(tabId);
    if (checkBlock && checkBlock.blockReason) {
      await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: task.id,
          ok: false,
          tabId,
          windowId: createdWindowId,
          reusedExisting,
          chatUrl: checkBlock.url || '',
          error: checkBlock.blockReason,
        }),
      }).catch(() => {});
      return;
    }

    const baselineCount = (checkBlock && checkBlock.count) || 0;
    const baselineText = ((checkBlock && checkBlock.text) || '').trim();

    const orderPayload = {
      target: 'COPILOT',
      action: 'ASK_EXTERNAL_COPILOT',
      requestId: task.id,
      prompt: task.prompt,
    };
    let deliveredAck = false;
    for (let tryIdx = 0; tryIdx < 8; tryIdx++) {
      await ensureScriptInjected(tabId, 'copilot-content.js');
      await sleep(350);
      const ack = await chrome.tabs.sendMessage(tabId, orderPayload).catch(() => null);
      if (ack && ack.handled) {
        deliveredAck = true;
        break;
      }
      await sleep(400);
    }

    if (!deliveredAck) {
      await forceSubmitPromptInCopilotTab(tabId, task.prompt);
    }

    let stableDoneTicks = 0;
    let lastText = '';
    for (let i = 0; i < 150; i++) {
      await sleep(2000);
      await chrome.runtime.getPlatformInfo().catch(() => null);
      if (!pendingExternalCheckActive(task.id)) break;
      const tStillExists = await chrome.tabs.get(tabId).catch(() => null);
      if (!tStillExists) break;
      const snap = await inspectCopilotTabLatestResponse(tabId);
      if (!snap) continue;
      if (snap.blockReason) {
        await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: task.id,
            ok: false,
            tabId,
            windowId: createdWindowId,
            reusedExisting,
            chatUrl: snap.url || '',
            error: snap.blockReason,
          }),
        }).catch(() => {});
        return;
      }
      if (snap.userQueries === 0 && snap.count === 0 && !snap.generating && i === 6 && snap.hasComposer) {
        await forceSubmitPromptInCopilotTab(tabId, task.prompt);
        continue;
      }
      const trimmedSnapText = (snap.text || '').trim();
      const isNewTurn =
        snap.count > baselineCount || (trimmedSnapText.length > 0 && trimmedSnapText !== baselineText);
      const readyEnough = trimmedSnapText.length >= 1;
      const neededStableTicks = snap.hasFinishActions ? 2 : 3;
      if (isNewTurn && !snap.generating && readyEnough) {
        if (snap.text === lastText) {
          stableDoneTicks += 1;
        } else {
          lastText = snap.text;
          stableDoneTicks = 1;
        }
        if (stableDoneTicks >= neededStableTicks) {
          await fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: task.id,
              ok: true,
              tabId,
              windowId: createdWindowId,
              reusedExisting,
              verifiedModel: snap.verifiedModel || 'Microsoft Copilot Web',
              response: snap.text,
              chatUrl: snap.url,
            }),
          }).catch(() => {});
          return;
        }
      } else {
        lastText = snap.text || '';
        stableDoneTicks = 0;
      }
    }
  } finally {
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
    await cleanupActiveExternalAskWindow(task.id, createdWindowId, tabId, {
      keepOpen: reusedExisting,
    });
  }
}

// ============================================================================
// FACEBOOK GROUP COVER AUTOMATION (uses chrome.debugger file chooser intercept)
// ============================================================================
const claimedFacebookTaskIds = new Set();
const claimedSocialAttachTaskIds = new Set();

const SOCIAL_ATTACH_ALLOWED_HOST_RE =
  /^(?:(?:[a-z0-9-]+\.)*rumble\.com|(?:www\.|m\.|business\.)?facebook\.com|(?:www\.)?tiktok\.com|(?:www\.)?instagram\.com)$/i;
const SOCIAL_ATTACH_ALLOWED_EXT_RE = /\.(?:png|jpe?g|webp|gif|mp4|mov|webm|m4v)$/i;
const SOCIAL_ATTACH_FORBIDDEN_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|config\.json|\.ssh|\.aws|\.gnupg|\.gemini|\.git|keychain|cookies|secrets?)(?:\/|$)/i;

function isAllowedSocialAttachUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return u.protocol === 'https:' && SOCIAL_ATTACH_ALLOWED_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function isAllowedSocialAttachPath(filePath) {
  const p = String(filePath || '').trim();
  return (
    p.startsWith('/') &&
    !p.includes('\0') &&
    !/(^|\/)\.\.?(\/|$)/.test(p) &&
    SOCIAL_ATTACH_ALLOWED_EXT_RE.test(p) &&
    !SOCIAL_ATTACH_FORBIDDEN_PATH_RE.test(p)
  );
}

function fbSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fbWaitTabComplete(tabId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === 'complete') return tab;
    } catch {
      return null;
    }
    await fbSleep(350);
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function fbEval(target, expression) {
  const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res && res.exceptionDetails) {
    throw new Error(
      String(
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception'
      ).slice(0, 180)
    );
  }
  return res && res.result ? res.result.value : undefined;
}

async function fbTrustedClick(target, x, y) {
  const cx = Math.round(Number(x) || 0);
  const cy = Math.round(Number(y) || 0);
  await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: cx,
    y: cy,
    button: 'none',
  });
  await fbSleep(60);
  await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: cx,
    y: cy,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await fbSleep(70);
  await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: cx,
    y: cy,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

async function reportFacebookTaskResult(requestId, payload) {
  try {
    await fetch('http://localhost:4200/api/facebook/task-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, ...payload }),
    });
  } catch {}
}

async function runFacebookGroupCoverTask(task, presence) {
  const groupUrl = String(task?.groupUrl || '').trim();
  const imagePath = String(task?.imagePath || '').trim();
  if (
    !/^https:\/\/(?:www\.|m\.)?facebook\.com\/groups\/[A-Za-z0-9._-]+/i.test(groupUrl) ||
    !imagePath.startsWith('/') ||
    /(^|\/)\.\.?(\/|$)/.test(imagePath) ||
    !/\.(png|jpe?g|webp)$/i.test(imagePath)
  ) {
    await reportFacebookTaskResult(task.id, {
      ok: false,
      error: 'Parámetros inválidos (groupUrl o imagePath).',
    });
    return;
  }

  activeExternalAskCount += 1;
  let tabId = null;
  let attachedHere = false;
  let interceptEnabled = false;
  let onDebuggerEvent = null;

  try {
    const groupMatch = groupUrl.match(/\/groups\/([^/?#]+)/i);
    const groupKey = groupMatch ? groupMatch[1].toLowerCase() : '';
    const existingTabs = await chrome.tabs
      .query({ url: ['https://www.facebook.com/groups/*', 'https://facebook.com/groups/*'] })
      .catch(() => []);
    const matchingTabs = existingTabs.filter((t) =>
      String(t.url || '').toLowerCase().includes(`/groups/${groupKey}`)
    );
    const preferredTab =
      matchingTabs.find((t) => presence?.anchorWindowId && t.windowId === presence.anchorWindowId) ||
      matchingTabs[0] ||
      null;

    if (preferredTab && preferredTab.id) {
      tabId = preferredTab.id;
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      await fbWaitTabComplete(tabId, 15000);
    } else {
      const createOpts = { url: groupUrl, active: true };
      if (presence?.anchorWindowId) createOpts.windowId = presence.anchorWindowId;
      const created = await chrome.tabs.create(createOpts);
      tabId = created.id;
      await fbWaitTabComplete(tabId, 25000);
    }

    const attachDebuggerToTab = async (candidateTabId) => {
      try {
        await chrome.debugger.attach({ tabId: candidateTabId }, '1.3');
        return { attachedHere: true, tabId: candidateTabId };
      } catch (err) {
        const msg = String((err && err.message) || err);
        if (/already attached to this tab/i.test(msg)) {
          return { attachedHere: false, tabId: candidateTabId };
        }
        if (/another debugger is already attached/i.test(msg)) {
          const freshOpts = { url: groupUrl, active: true };
          if (presence?.anchorWindowId) freshOpts.windowId = presence.anchorWindowId;
          const freshTab = await chrome.tabs.create(freshOpts);
          await fbWaitTabComplete(freshTab.id, 25000);
          await chrome.debugger.attach({ tabId: freshTab.id }, '1.3');
          return { attachedHere: true, tabId: freshTab.id };
        }
        throw err;
      }
    };

    const attached = await attachDebuggerToTab(tabId);
    tabId = attached.tabId;
    attachedHere = attached.attachedHere;
    const target = { tabId };

    // Wait for either the cover edit button, an already-open Upload photo menu, or a login prompt
    const readyDeadline = Date.now() + 22000;
    let readyState = null;
    while (Date.now() < readyDeadline) {
      readyState = await fbEval(
        target,
        `(() => {
          const email = document.querySelector('input[name="email"]');
          const pass = document.querySelector('input[name="pass"]');
          if (email && pass && email.offsetParent !== null) return { state: 'login' };
          const visible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 12 && r.height > 12;
          };
          const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="button"], button'));
          const uploadItem = items.find((el) => visible(el) && /^(upload photo|subir foto)$/i.test((el.innerText || el.textContent || '').trim()));
          if (uploadItem) {
            const r = uploadItem.getBoundingClientRect();
            return { state: 'upload_ready', x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
          const editBtn = items.find((el) => {
            if (!visible(el)) return false;
            const aria = (el.getAttribute('aria-label') || '').trim();
            const txt = (el.innerText || el.textContent || '').trim();
            if (/edit group cover photo|editar foto de portada|add cover photo|añadir foto de portada|update cover photo|actualizar foto de portada/i.test(aria) ||
                /edit group cover photo|editar foto de portada|add cover photo|añadir foto de portada|update cover photo|actualizar foto de portada/i.test(txt)) {
              return true;
            }
            const r = el.getBoundingClientRect();
            return /^(edit|editar)$/i.test(txt) && r.top > 50 && r.top < 620 && r.width < 180 && Boolean(el.closest('[role="main"]'));
          });
          if (editBtn) {
            editBtn.scrollIntoView({ block: 'center', inline: 'center' });
            const r = editBtn.getBoundingClientRect();
            return { state: 'edit_btn', x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
          return { state: 'waiting' };
        })()`
      );
      if (readyState && readyState.state !== 'waiting') break;
      await fbSleep(450);
    }

    if (!readyState || readyState.state === 'waiting') {
      throw new Error('No apareció el botón para editar la foto de portada del grupo (verifica que eres administrador).');
    }
    if (readyState.state === 'login') {
      throw new Error('Facebook no tiene sesión iniciada en Chrome.');
    }

    // Open cover edit menu if Upload photo is not already visible
    let uploadCoords = readyState.state === 'upload_ready' ? { x: readyState.x, y: readyState.y } : null;
    if (!uploadCoords) {
      await fbTrustedClick(target, readyState.x, readyState.y);
      const menuDeadline = Date.now() + 9000;
      while (Date.now() < menuDeadline) {
        const foundUpload = await fbEval(
          target,
          `(() => {
            const visible = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return r.width > 12 && r.height > 12;
            };
            const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="button"], button'));
            const el = items.find((n) => visible(n) && /^(upload photo|subir foto)$/i.test((n.innerText || n.textContent || '').trim()));
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`
        );
        if (foundUpload) {
          uploadCoords = foundUpload;
          break;
        }
        await fbSleep(250);
      }
    }

    if (!uploadCoords) {
      throw new Error('No se encontró la opción "Upload photo / Subir foto" en el menú de portada.');
    }

    // Intercept the native file chooser via CDP so Facebook hands us the exact backendNodeId
    await chrome.debugger.sendCommand(target, 'Page.enable');
    await chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: true });
    interceptEnabled = true;

    let resolveChooser = null;
    const chooserPromise = new Promise((resolve) => {
      resolveChooser = resolve;
    });
    onDebuggerEvent = (source, method, params) => {
      if (source && source.tabId === tabId && method === 'Page.fileChooserOpened') {
        if (resolveChooser) {
          const fn = resolveChooser;
          resolveChooser = null;
          fn(params || {});
        }
      }
    };
    chrome.debugger.onEvent.addListener(onDebuggerEvent);

    await fbTrustedClick(target, uploadCoords.x, uploadCoords.y);

    const chooserParams = await Promise.race([
      chooserPromise,
      fbSleep(7000).then(() => null),
    ]);

    if (chooserParams && typeof chooserParams.backendNodeId === 'number') {
      await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
        files: [imagePath],
        backendNodeId: chooserParams.backendNodeId,
      });
    } else {
      // Fallback: locate the group cover file input directly (excluding comment composer inputs)
      const fallbackInput = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression: `(() => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'))
            .filter((i) => !i.closest('form'));
          const imageInputs = inputs.filter((i) => /image\\//i.test(i.accept || ''));
          return imageInputs.length ? imageInputs[imageInputs.length - 1] : (inputs[inputs.length - 1] || null);
        })()`,
      });
      const objectId = fallbackInput && fallbackInput.result && fallbackInput.result.objectId;
      if (!objectId) {
        throw new Error('Facebook no abrió el selector de archivos ni expuso un input[type=file] para la portada.');
      }
      await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
        files: [imagePath],
        objectId,
      });
    }

    if (onDebuggerEvent) {
      chrome.debugger.onEvent.removeListener(onDebuggerEvent);
      onDebuggerEvent = null;
    }
    if (interceptEnabled) {
      await chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      interceptEnabled = false;
    }

    // Wait for an ENABLED & visible "Save changes / Guardar cambios" button (Facebook also keeps a hidden aria-disabled="true" twin earlier in the DOM)
    const saveDeadline = Date.now() + 28000;
    let saveCoords = null;
    while (Date.now() < saveDeadline) {
      const btn = await fbEval(
        target,
        `(() => {
          const isInteractable = (el) => {
            if (!el) return false;
            if (Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true') return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) return false;
            const r = el.getBoundingClientRect();
            return r.width > 20 && r.height > 15;
          };
          const buttons = Array.from(document.querySelectorAll('[role="button"], button'));
          const candidate = buttons.find((el) => {
            if (!isInteractable(el)) return false;
            const txt = (el.innerText || el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            return /^(save changes|guardar cambios)$/i.test(txt) || /^(save changes|guardar cambios)$/i.test(aria);
          });
          if (!candidate) return null;
          const r = candidate.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`
      );
      if (btn) {
        saveCoords = { x: btn.x, y: btn.y };
        break;
      }
      await fbSleep(400);
    }

    if (!saveCoords) {
      throw new Error('La imagen se seleccionó pero no apareció habilitado el botón "Save changes / Guardar cambios".');
    }

    // Give Facebook a brief beat to settle the uploaded preview, then click Save changes
    await fbSleep(1400);
    const freshSave = await fbEval(
      target,
      `(() => {
        const isInteractable = (el) => {
          if (!el) return false;
          if (Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true') return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) return false;
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 15;
        };
        const buttons = Array.from(document.querySelectorAll('[role="button"], button'));
        const candidate = buttons.find((el) => {
          if (!isInteractable(el)) return false;
          const txt = (el.innerText || el.textContent || '').trim();
          const aria = (el.getAttribute('aria-label') || '').trim();
          return /^(save changes|guardar cambios)$/i.test(txt) || /^(save changes|guardar cambios)$/i.test(aria);
        });
        if (!candidate) return null;
        candidate.scrollIntoView({ block: 'center', inline: 'center' });
        const r = candidate.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`
    );
    const clickTarget = freshSave || saveCoords;
    await fbTrustedClick(target, clickTarget.x, clickTarget.y);

    // Wait for enabled Save changes to disappear (upload + save finished)
    const confirmDeadline = Date.now() + 30000;
    let savedConfirmed = false;
    while (Date.now() < confirmDeadline) {
      const done = await fbEval(
        target,
        `(() => {
          const isInteractable = (el) => {
            if (!el) return false;
            if (Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true') return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) return false;
            const r = el.getBoundingClientRect();
            return r.width > 15 && r.height > 15;
          };
          const buttons = Array.from(document.querySelectorAll('[role="button"], button'));
          const stillSaving = buttons.some((el) => {
            if (!isInteractable(el)) return false;
            const txt = (el.innerText || el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            return /^(save changes|guardar cambios)$/i.test(txt) || /^(save changes|guardar cambios)$/i.test(aria);
          });
          return !stillSaving;
        })()`
      );
      if (done) {
        savedConfirmed = true;
        break;
      }
      await fbSleep(500);
    }

    huellasDebugLog('bg:facebook-cover', {
      tabId,
      groupUrl,
      file: imagePath.split('/').pop(),
      savedConfirmed,
    });
    await reportFacebookTaskResult(task.id, {
      ok: true,
      groupUrl,
      status: savedConfirmed ? 'saved' : 'save_clicked',
    });
  } catch (err) {
    await reportFacebookTaskResult(task.id, {
      ok: false,
      groupUrl,
      error: String((err && err.message) || err).slice(0, 260),
    });
  } finally {
    if (onDebuggerEvent) {
      try {
        chrome.debugger.onEvent.removeListener(onDebuggerEvent);
      } catch {}
    }
    if (interceptEnabled && tabId) {
      await chrome.debugger
        .sendCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled: false })
        .catch(() => {});
    }
    if (attachedHere && tabId) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
  }
}

async function reportSocialAttachResult(requestId, payload) {
  try {
    await fetch('http://localhost:4200/api/social/task-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, ...payload }),
    });
  } catch {}
}

async function runSocialAttachFilesTask(task, presence) {
  const targetUrl = String(task?.targetUrl || '').trim();
  const attachments = Array.isArray(task?.attachments) ? task.attachments : [];
  if (!isAllowedSocialAttachUrl(targetUrl) || !attachments.length) {
    await reportSocialAttachResult(task.id, {
      ok: false,
      targetUrl,
      error: 'Parámetros inválidos (targetUrl no permitido o sin archivos).',
    });
    return;
  }
  for (const item of attachments) {
    const paths = Array.isArray(item?.filePaths) ? item.filePaths : [];
    if (!paths.length || !paths.every((p) => isAllowedSocialAttachPath(p))) {
      await reportSocialAttachResult(task.id, {
        ok: false,
        targetUrl,
        error: 'Ruta de archivo bloqueada o extensión no permitida (solo imagen/video).',
      });
      return;
    }
  }

  activeExternalAskCount += 1;
  let tabId = null;
  let attachedHere = false;
  let createdFreshTab = false;
  let interceptEnabled = false;
  let onDebuggerEvent = null;

  try {
    const parsedTarget = new URL(targetUrl);
    const targetHost = parsedTarget.hostname.toLowerCase();
    const targetPrefix = `${parsedTarget.origin}${parsedTarget.pathname}`.toLowerCase().replace(/\/+$/, '');
    const allTabs = await chrome.tabs
      .query({
        url: [
          'https://rumble.com/*',
          'https://*.rumble.com/*',
          'https://www.facebook.com/*',
          'https://facebook.com/*',
          'https://m.facebook.com/*',
          'https://business.facebook.com/*',
          'https://www.tiktok.com/*',
          'https://tiktok.com/*',
          'https://www.instagram.com/*',
          'https://instagram.com/*',
        ],
      })
      .catch(() => []);

    const matchingTabs = allTabs.filter((t) => {
      try {
        const u = new URL(String(t.url || ''));
        if (u.protocol !== 'https:' || !SOCIAL_ATTACH_ALLOWED_HOST_RE.test(u.hostname)) return false;
        if (task.matchByHost) return u.hostname.toLowerCase() === targetHost;
        const tabBase = `${u.origin}${u.pathname}`.toLowerCase().replace(/\/+$/, '');
        return tabBase === targetPrefix || tabBase.startsWith(`${targetPrefix}/`);
      } catch {
        return false;
      }
    });

    const preferredTab =
      matchingTabs.find((t) => presence?.anchorWindowId && t.windowId === presence.anchorWindowId) ||
      matchingTabs[0] ||
      null;

    const openSilentTab = async () => {
      const createOpts = { url: targetUrl, active: false };
      if (presence?.anchorWindowId) createOpts.windowId = presence.anchorWindowId;
      const created = await chrome.tabs.create(createOpts);
      createdFreshTab = true;
      await fbWaitTabComplete(created.id, 25000);
      return created.id;
    };

    if (preferredTab && preferredTab.id) {
      tabId = preferredTab.id;
      await fbWaitTabComplete(tabId, 15000);
    } else if (task.openIfMissing) {
      tabId = await openSilentTab();
    } else {
      throw new Error(`No hay pestaña abierta que coincida con ${targetUrl}.`);
    }

    const attachDebugger = async (candidateTabId) => {
      try {
        await chrome.debugger.attach({ tabId: candidateTabId }, '1.3');
        return { attachedHere: true, tabId: candidateTabId };
      } catch (err) {
        const msg = String((err && err.message) || err);
        if (/already attached to this tab/i.test(msg)) {
          return { attachedHere: false, tabId: candidateTabId };
        }
        if (/another debugger is already attached/i.test(msg) && task.openFreshOnDebuggerConflict !== false) {
          const freshId = await openSilentTab();
          await chrome.debugger.attach({ tabId: freshId }, '1.3');
          return { attachedHere: true, tabId: freshId };
        }
        throw err;
      }
    };

    const attached = await attachDebugger(tabId);
    tabId = attached.tabId;
    attachedHere = attached.attachedHere;
    const target = { tabId };

    const clickMatchingElement = async (selector, textMatch) => {
      if (!selector && !textMatch) return true;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await fbEval(
          target,
          `(() => {
            const sel = ${JSON.stringify(String(selector || 'a, button, input[type="submit"], [role="button"]'))};
            const txt = ${JSON.stringify(String(textMatch || '').trim().toLowerCase())};
            const els = Array.from(document.querySelectorAll(sel));
            const picked = txt
              ? els.find((el) => {
                  const t = ((el.innerText || el.textContent || el.value || '') + '').trim().toLowerCase();
                  return t === txt || t.includes(txt);
                })
              : els[0];
            if (!picked) return { found: false };
            picked.scrollIntoView({ behavior: 'instant', block: 'center' });
            picked.click();
            return { found: true };
          })()`
        );
        if (res && res.found) return true;
        await fbSleep(300);
      }
      return false;
    };

    const findElementCoords = async (selector, textMatch, timeoutMs = 15000) => {
      if (!selector && !textMatch) return null;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const coords = await fbEval(
          target,
          `(() => {
            const sel = ${JSON.stringify(String(selector || 'a, button, input[type="submit"], [role="button"], [role="menuitem"]'))};
            const txt = ${JSON.stringify(String(textMatch || '').trim().toLowerCase())};
            const isInteractable = (el) => {
              if (!el) return false;
              if (Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true') return false;
              const cs = getComputedStyle(el);
              if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) return false;
              const r = el.getBoundingClientRect();
              return r.width > 8 && r.height > 8;
            };
            const els = Array.from(document.querySelectorAll(sel)).filter(isInteractable);
            let picked = null;
            if (txt) {
              const exact = [];
              const partial = [];
              for (const el of els) {
                const t = ((el.innerText || el.textContent || el.value || '') + '').trim().toLowerCase().replace(/\\s+/g, ' ');
                const aria = String(el.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\\s+/g, ' ');
                if (t === txt || aria === txt) exact.push(el);
                else if (t.includes(txt) || aria.includes(txt)) partial.push(el);
              }
              const pool = exact.length ? exact : partial;
              pool.sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return ra.width * ra.height - rb.width * rb.height;
              });
              picked = pool[0] || null;
            } else {
              picked = els[0] || null;
            }
            if (!picked) return null;
            const isHitOk = (el, r) => {
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              return Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
            };
            let r = picked.getBoundingClientRect();
            if (r.top < 90 || r.bottom > window.innerHeight - 20 || !isHitOk(picked, r)) {
              picked.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
              r = picked.getBoundingClientRect();
            }
            if (!isHitOk(picked, r)) {
              let p = picked.parentElement;
              while (p) {
                if (p.scrollTop > 0 && p.scrollHeight > p.clientHeight + 20) {
                  p.scrollTop = Math.max(0, p.scrollTop - 160);
                  r = picked.getBoundingClientRect();
                  if (isHitOk(picked, r)) break;
                }
                p = p.parentElement;
              }
            }
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`
        );
        if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)) return coords;
        await fbSleep(300);
      }
      return null;
    };

    const attachViaFileChooser = async (files, selector, textMatch) => {
      let prevActiveTabId = null;
      try {
        const curTab = await chrome.tabs.get(tabId).catch(() => null);
        if (curTab && !curTab.active) {
          const activeTabs = await chrome.tabs.query({ windowId: curTab.windowId, active: true }).catch(() => []);
          prevActiveTabId = activeTabs[0] && activeTabs[0].id !== tabId ? activeTabs[0].id : null;
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          await fbSleep(250);
        }

        const coords = await findElementCoords(selector, textMatch, 15000);
        if (!coords) return { handled: false, reason: 'trigger_not_found' };

        await chrome.debugger.sendCommand(target, 'Page.enable');
        await chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: true });
        interceptEnabled = true;

        let resolveChooser = null;
        const chooserPromise = new Promise((resolve) => {
          resolveChooser = resolve;
        });
        onDebuggerEvent = (source, method, params) => {
          if (source && source.tabId === tabId && method === 'Page.fileChooserOpened') {
            if (resolveChooser) {
              const fn = resolveChooser;
              resolveChooser = null;
              fn(params || {});
            }
          }
        };
        chrome.debugger.onEvent.addListener(onDebuggerEvent);

        await fbTrustedClick(target, coords.x, coords.y);
        let chooserParams = await Promise.race([
          chooserPromise,
          fbSleep(3500).then(() => null),
        ]);
        if (!chooserParams) {
          await chrome.debugger
            .sendCommand(target, 'Runtime.evaluate', {
              expression: `(() => {
                const sel = ${JSON.stringify(String(selector || 'a, button, input[type="submit"], [role="button"], [role="menuitem"]'))};
                const txt = ${JSON.stringify(String(textMatch || '').trim().toLowerCase())};
                const els = Array.from(document.querySelectorAll(sel));
                const picked = txt
                  ? els.find((el) => {
                      const t = ((el.innerText || el.textContent || el.value || '') + '').trim().toLowerCase().replace(/\\s+/g, ' ');
                      return t === txt || t.includes(txt);
                    })
                  : els[0];
                if (picked) picked.click();
                return Boolean(picked);
              })()`,
              userGesture: true,
              returnByValue: true,
            })
            .catch(() => {});
          chooserParams = await Promise.race([
            chooserPromise,
            fbSleep(4500).then(() => null),
          ]);
        }
        if (chooserParams && typeof chooserParams.backendNodeId === 'number') {
          await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
            files,
            backendNodeId: chooserParams.backendNodeId,
          });
          return { handled: true, mode: chooserParams.mode || 'selectSingle' };
        }
        return { handled: false, reason: 'chooser_not_opened' };
      } finally {
        if (onDebuggerEvent) {
          try {
            chrome.debugger.onEvent.removeListener(onDebuggerEvent);
          } catch {}
          onDebuggerEvent = null;
        }
        if (interceptEnabled) {
          await chrome.debugger
            .sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: false })
            .catch(() => {});
          interceptEnabled = false;
        }
        if (prevActiveTabId) {
          await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
        }
      }
    };

    let attachedTotal = 0;
    let firstBlockHandledByChooser = false;
    let usedFileChooser = false;

    if (task.useFileChooser && (task.clickBeforeSelector || task.clickBeforeText)) {
      const fc = await attachViaFileChooser(
        attachments[0].filePaths,
        task.clickBeforeSelector,
        task.clickBeforeText
      );
      if (fc.handled) {
        attachedTotal += attachments[0].filePaths.length;
        firstBlockHandledByChooser = true;
        usedFileChooser = true;
        await fbSleep(350);
      } else if (fc.reason === 'trigger_not_found') {
        throw new Error(
          `No se encontró el elemento previo (${task.clickBeforeSelector || task.clickBeforeText}) en ${targetUrl}.`
        );
      } else {
        await fbSleep(700);
      }
    } else if (task.clickBeforeSelector || task.clickBeforeText) {
      const okBefore = await clickMatchingElement(task.clickBeforeSelector, task.clickBeforeText);
      if (!okBefore) {
        throw new Error(
          `No se encontró el elemento previo (${task.clickBeforeSelector || task.clickBeforeText}) en ${targetUrl}.`
        );
      }
      await fbSleep(700);
    }

    for (let bIdx = 0; bIdx < attachments.length; bIdx += 1) {
      if (bIdx === 0 && firstBlockHandledByChooser) continue;
      const block = attachments[bIdx];
      const sel = String(block.selector || 'input[type="file"]');
      const idx = Number.isFinite(Number(block.inputIndex)) ? Math.trunc(Number(block.inputIndex)) : 0;
      const files = block.filePaths;

      let objectId = null;
      const findDeadline = Date.now() + 12000;
      while (Date.now() < findDeadline) {
        const found = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(() => {
            const list = Array.from(document.querySelectorAll(${JSON.stringify(sel)}))
              .filter((el) => el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file');
            if (!list.length) return null;
            const i = ${idx};
            return i < 0 ? list[Math.max(0, list.length + i)] : (list[i] || list[0]);
          })()`,
        });
        objectId = found && found.result && found.result.objectId;
        if (objectId) break;
        await fbSleep(300);
      }
      if (!objectId && bIdx === 0 && !task.useFileChooser && (task.clickBeforeSelector || task.clickBeforeText)) {
        const fcFallback = await attachViaFileChooser(files, task.clickBeforeSelector, task.clickBeforeText);
        if (fcFallback.handled) {
          attachedTotal += files.length;
          usedFileChooser = true;
          await fbSleep(350);
          continue;
        }
      }
      if (!objectId) {
        throw new Error(`No se encontró input[type="file"] para selector "${sel}" en ${targetUrl}.`);
      }

      await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
        files,
        objectId,
      });

      if (task.dispatchEvents !== false) {
        await chrome.debugger
          .sendCommand(target, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: `function() {
              try {
                this.dispatchEvent(new Event('input', { bubbles: true }));
                this.dispatchEvent(new Event('change', { bubbles: true }));
                if (location.hostname.includes('instagram.com') && this.files && this.files.length) {
                  const rk = Object.keys(this).find((k) => k.startsWith('__reactProps'));
                  if (rk && this[rk] && typeof this[rk].onChange === 'function') {
                    this[rk].onChange({
                      target: this,
                      currentTarget: this,
                      preventDefault() {},
                      stopPropagation() {},
                    });
                  }
                }
              } catch {}
            }`,
          })
          .catch(() => {});
      }
      attachedTotal += files.length;
      await fbSleep(350);
    }

    const waitAfterAttachMs = Math.min(Math.max(Number(task.waitAfterAttachMs) || 600, 100), 15000);
    await fbSleep(waitAfterAttachMs);

    let afterClicked = false;
    if (task.clickAfterSelector || task.clickAfterText) {
      afterClicked = await clickMatchingElement(task.clickAfterSelector, task.clickAfterText);
      if (!afterClicked) {
        throw new Error(
          `Archivos adjuntados (${attachedTotal}), pero no se encontró el botón posterior (${task.clickAfterSelector || task.clickAfterText}).`
        );
      }
      const waitAfterClickMs = Math.min(Math.max(Number(task.waitAfterClickMs) || 1500, 200), 20000);
      await fbSleep(waitAfterClickMs);
    }

    huellasDebugLog('bg:social-attach-files', {
      tabId,
      host: targetHost,
      attachedTotal,
      afterClicked,
      usedFileChooser,
      createdFreshTab,
    });
    await reportSocialAttachResult(task.id, {
      ok: true,
      targetUrl,
      tabId,
      attachedCount: attachedTotal,
      status: afterClicked ? 'attached_and_clicked' : usedFileChooser ? 'attached_file_chooser' : 'attached',
    });
  } catch (err) {
    await reportSocialAttachResult(task.id, {
      ok: false,
      targetUrl,
      tabId: tabId || undefined,
      error: String((err && err.message) || err).slice(0, 280),
    });
  } finally {
    if (onDebuggerEvent) {
      try {
        chrome.debugger.onEvent.removeListener(onDebuggerEvent);
      } catch {}
    }
    if (interceptEnabled && tabId) {
      await chrome.debugger
        .sendCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled: false })
        .catch(() => {});
    }
    if (attachedHere && tabId) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    if (createdFreshTab && task.closeFreshTab && tabId) {
      await chrome.tabs.remove(tabId).catch(() => {});
    }
    activeExternalAskCount = Math.max(0, activeExternalAskCount - 1);
  }
}

// This copy of the background (12/16/2026): the Mac compares its start with the last one to know that the extension
// restarted, and asks again at once the production orders it had taken (they were waiting for their time-out).
// `fresh`: the extension was (re)loaded, which cuts off the scripts in its tabs; storage.session is emptied by a
// reload, not when Chrome puts the background to sleep and wakes it up.
const HUELLAS_SW_STARTED_AT = Date.now();
let huellasSwFresh = true;
const huellasSwFreshReady = chrome.storage.session
  .get('huellasSwAlive')
  .then((o) => {
    huellasSwFresh = !(o && o.huellasSwAlive);
    // a freshly loaded extension already runs the new code: a reload put off earlier is not needed any more
    if (huellasSwFresh) chrome.storage.local.remove('huellasPendingDeferredReload').catch(() => {});
    return chrome.storage.session.set({ huellasSwAlive: HUELLAS_SW_STARTED_AT });
  })
  .catch(() => {});

async function checkExtensionAutoReloadFromLocalServer(isStartup = false) {
  if (isCheckingExtFingerprint) return;
  isCheckingExtFingerprint = true;
  try {
    const presence = await getHuellasBrowserProfilePresence();
    await ensureResidentGeminiAndChatGptTabs(presence);
    await huellasSwFreshReady;
    const qs = `?hasAppWindow=${presence.hasAppWindow ? '1' : '0'}&hasWorkspace=${
      presence.hasWorkspace ? '1' : '0'
    }${isStartup ? '&ack=1' : ''}&swStart=${HUELLAS_SW_STARTED_AT}&fresh=${huellasSwFresh ? '1' : '0'}${
      typeof huellasLongFromServer === 'function' ? '&long=1&longFiles=1' : ''
    }`;
    const res = await fetch(`http://localhost:4200/api/extension/fingerprint${qs}`, {
      cache: 'no-store',
    });
    if (!res.ok) return;
    const data = await res.json();
    const serverActiveAskIds = new Set(Array.isArray(data?.activeExternalAskIds) ? data.activeExternalAskIds : []);
    latestServerActiveExternalAskIds = serverActiveAskIds;
    const canClaimInThisBrowser =
      presence.hasAppWindow || (presence.hasWorkspace && Boolean(data?.allowWorkspaceFallback));
    if (typeof huellasLongFromServer === 'function') huellasLongFromServer(data?.longAsks, presence, canClaimInThisBrowser);

    if (
      canClaimInThisBrowser &&
      Array.isArray(data?.pendingGeminiCommands) &&
      data.pendingGeminiCommands.length > 0
    ) {
      for (const cmd of data.pendingGeminiCommands) {
        if (!cmd || !cmd.commandId || claimedGeminiCommandIds.has(cmd.commandId)) continue;
        claimedGeminiCommandIds.add(cmd.commandId);
        fetch('http://localhost:4200/api/extension/claim-gemini-command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commandId: cmd.commandId,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        }).catch(() => {});
        // a clip for Google Vids (production with the «Vids» engine): its own tab and driver (vids-producer.js)
        if (cmd.vidsOrder) {
          huellasRunVidsOrder(cmd);
          continue;
        }
        runPendingGeminiCommandOrder(cmd).catch((err) => {
          console.warn('[Huellas Bridge] Error ejecutando comando remoto en Gemini:', err);
        });
      }
    }

    if (canClaimInThisBrowser) {
      const geminiTasks = Array.isArray(data?.pendingExternalGeminiAsks)
        ? data.pendingExternalGeminiAsks
        : data?.pendingExternalGeminiAsk
          ? [data.pendingExternalGeminiAsk]
          : [];
      for (const task of geminiTasks) {
        if (!task || !task.id || claimedExternalAskIds.has(task.id)) continue;
        claimedExternalAskIds.add(task.id);
        const claimRes = await fetch('http://localhost:4200/api/gemini-web/ask-external-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: task.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          runExternalGeminiAskOrder(task).catch((err) => {
            fetch('http://localhost:4200/api/gemini-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: task.id,
                ok: false,
                error: String(err?.message || err),
              }),
            }).catch(() => {});
          });
        } else {
          claimedExternalAskIds.delete(task.id);
        }
      }

      const chatGptTasks = Array.isArray(data?.pendingExternalChatGptAsks)
        ? data.pendingExternalChatGptAsks
        : data?.pendingExternalChatGptAsk
          ? [data.pendingExternalChatGptAsk]
          : [];
      for (const chatGptTask of chatGptTasks) {
        if (!chatGptTask || !chatGptTask.id || claimedExternalAskIds.has(chatGptTask.id)) continue;
        claimedExternalAskIds.add(chatGptTask.id);
        const claimRes = await fetch('http://localhost:4200/api/chatgpt-web/ask-external-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: chatGptTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          runExternalChatGptAskOrder(chatGptTask).catch((err) => {
            fetch('http://localhost:4200/api/chatgpt-web/ask-external-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: chatGptTask.id,
                ok: false,
                error: String(err?.message || err),
              }),
            }).catch(() => {});
          });
        } else {
          claimedExternalAskIds.delete(chatGptTask.id);
        }
      }

      const claudeTasks = Array.isArray(data?.pendingExternalClaudeAsks)
        ? data.pendingExternalClaudeAsks
        : data?.pendingExternalClaudeAsk
          ? [data.pendingExternalClaudeAsk]
          : [];
      for (const claudeTask of claudeTasks) {
        if (!claudeTask || !claudeTask.id || claimedExternalAskIds.has(claudeTask.id)) continue;
        claimedExternalAskIds.add(claudeTask.id);
        const claimRes = await fetch('http://localhost:4200/api/claude-web/ask-external-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: claudeTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          runExternalClaudeAskOrder(claudeTask).catch((err) => {
            if (trySettleExternalAsk(claudeTask.id)) {
              fetch('http://localhost:4200/api/claude-web/ask-external-result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: claudeTask.id,
                  ok: false,
                  error: String(err?.message || err),
                }),
              }).catch(() => {});
            }
          });
        } else {
          claimedExternalAskIds.delete(claudeTask.id);
        }
      }

      const grokTasks = Array.isArray(data?.pendingExternalGrokAsks)
        ? data.pendingExternalGrokAsks
        : data?.pendingExternalGrokAsk
          ? [data.pendingExternalGrokAsk]
          : [];
      for (const grokTask of grokTasks) {
        if (!grokTask || !grokTask.id || claimedExternalAskIds.has(grokTask.id)) continue;
        claimedExternalAskIds.add(grokTask.id);
        const claimRes = await fetch('http://localhost:4200/api/grok-web/ask-external-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: grokTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          runExternalGrokAskOrder(grokTask).catch((err) => {
            if (trySettleExternalAsk(grokTask.id)) {
              fetch('http://localhost:4200/api/grok-web/ask-external-result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: grokTask.id,
                  ok: false,
                  error: String(err?.message || err),
                }),
              }).catch(() => {});
            }
          });
        } else {
          claimedExternalAskIds.delete(grokTask.id);
        }
      }

      const copilotTasks = Array.isArray(data?.pendingExternalCopilotAsks)
        ? data.pendingExternalCopilotAsks
        : data?.pendingExternalCopilotAsk
          ? [data.pendingExternalCopilotAsk]
          : [];
      for (const copilotTask of copilotTasks) {
        if (!copilotTask || !copilotTask.id || claimedExternalAskIds.has(copilotTask.id)) continue;
        claimedExternalAskIds.add(copilotTask.id);
        const claimRes = await fetch('http://localhost:4200/api/copilot-web/ask-external-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: copilotTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          runExternalCopilotAskOrder(copilotTask).catch((err) => {
            if (trySettleExternalAsk(copilotTask.id)) {
              fetch('http://localhost:4200/api/copilot-web/ask-external-result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: copilotTask.id,
                  ok: false,
                  error: String(err?.message || err),
                }),
              }).catch(() => {});
            }
          });
        } else {
          claimedExternalAskIds.delete(copilotTask.id);
        }
      }

      const facebookTasks = Array.isArray(data?.pendingFacebookTasks) ? data.pendingFacebookTasks : [];
      for (const fbTask of facebookTasks) {
        if (!fbTask || !fbTask.id || claimedFacebookTaskIds.has(fbTask.id)) continue;
        claimedFacebookTaskIds.add(fbTask.id);
        const claimRes = await fetch('http://localhost:4200/api/facebook/task-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: fbTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          if (fbTask.action === 'SET_GROUP_COVER') {
            runFacebookGroupCoverTask(fbTask, presence).catch((err) => {
              reportFacebookTaskResult(fbTask.id, {
                ok: false,
                groupUrl: fbTask.groupUrl,
                error: String(err?.message || err),
              });
            });
          } else {
            reportFacebookTaskResult(fbTask.id, {
              ok: false,
              error: `Acción de Facebook no soportada: ${String(fbTask.action || '')}`,
            });
          }
        } else {
          claimedFacebookTaskIds.delete(fbTask.id);
        }
      }

      const socialAttachTasks = Array.isArray(data?.pendingSocialAttachTasks) ? data.pendingSocialAttachTasks : [];
      for (const saTask of socialAttachTasks) {
        if (!saTask || !saTask.id || claimedSocialAttachTaskIds.has(saTask.id)) continue;
        claimedSocialAttachTaskIds.add(saTask.id);
        const claimRes = await fetch('http://localhost:4200/api/social/task-claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: saTask.id,
            hasAppWindow: presence.hasAppWindow,
            hasWorkspace: presence.hasWorkspace,
          }),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (claimRes && claimRes.ok) {
          if (saTask.action === 'ATTACH_FILES') {
            runSocialAttachFilesTask(saTask, presence).catch((err) => {
              reportSocialAttachResult(saTask.id, {
                ok: false,
                targetUrl: saTask.targetUrl,
                error: String(err?.message || err),
              });
            });
          } else {
            reportSocialAttachResult(saTask.id, {
              ok: false,
              error: `Acción social no soportada: ${String(saTask.action || '')}`,
            });
          }
        } else {
          claimedSocialAttachTaskIds.delete(saTask.id);
        }
      }

      if (typeof huellasHandleSessionWorkWindowTasks === 'function') {
        huellasHandleSessionWorkWindowTasks(data?.pendingWorkWindowTasks, presence);
      }
    }

    // Sweep any orphaned temporary Gemini/ChatGPT windows whose server-side ask-external request already finished, timed out, or restarted
    const storedAsksMap = await getStoredExternalAskMap();
    const nowMs = Date.now();
    let hasRunningExternalAsk = activeExternalAskCount > 0;
    for (const [reqId, info] of Object.entries(storedAsksMap)) {
      const ageMs = nowMs - Number((info && info.startedAt) || 0);
      if (serverActiveAskIds.has(reqId) && ageMs < 360000) {
        hasRunningExternalAsk = true;
      } else if (ageMs > 5000 && !activeExternalAskMap.has(reqId)) {
        await cleanupActiveExternalAskWindow(reqId, info && info.windowId, info && info.tabId, {
          keepOpen: Boolean(info && info.keepOpenOnCleanup),
        });
      }
    }

    const nextFp = String(data?.fingerprint || '').trim();
    if (!nextFp) return;

    if (!currentExtFingerprint) {
      let storedFp = '';
      try {
        const st = await chrome.storage.local.get('huellasExtFingerprint');
        storedFp = String((st && st.huellasExtFingerprint) || '').trim();
      } catch {}
      currentExtFingerprint = nextFp;
      if (storedFp !== nextFp) {
        try {
          await chrome.storage.local.set({ huellasExtFingerprint: nextFp });
        } catch {}
      }
      return;
    }

    // a reload put off by reloader.html (an order was in hand) is done here once the orders are over
    let deferredReload = false;
    if (nextFp === currentExtFingerprint) {
      try {
        const st = await chrome.storage.local.get('huellasPendingDeferredReload');
        deferredReload = Boolean(st && st.huellasPendingDeferredReload);
      } catch {}
    }
    if ((nextFp !== currentExtFingerprint || deferredReload) && !hasRunningExternalAsk) {
      // Never reload the extension while a Deep Research watcher is running (it would kill the content script)
      try {
        const st = await chrome.storage.local.get('huellasDeepResearchActiveUntil');
        if (Number(st && st.huellasDeepResearchActiveUntil) > Date.now()) return;
      } catch {}
      // Nor with an order in its hands (12/16/2026: two reloads cut a picture and a Vids clip of Video 35's
      // production): the Mac says so for its orders (reloadHold), work-tabs.js for the page's (songs, Vids clips,
      // Gemini answers still coming). After an hour it reloads anyway; a reload asked by hand with force does not wait.
      if (!data?.reloadForce && (await huellasReloadHeld(String(data?.reloadHold || '')))) return;
      if (deferredReload) await chrome.storage.local.remove('huellasPendingDeferredReload').catch(() => {});
      currentExtFingerprint = nextFp;
      try {
        await chrome.storage.local.set({ huellasExtFingerprint: nextFp });
      } catch {}
      chrome.runtime.reload();
    }
  } catch {
  } finally {
    isCheckingExtFingerprint = false;
  }
}

checkExtensionAutoReloadFromLocalServer(true);
setInterval(() => {
  checkExtensionAutoReloadFromLocalServer(false);
}, 1200);

// ============================================================================
// GEMINI NOTEBOOK: resume an order after a URL navigation (MODO TRIO consensus)
// The content script dies when the page reloads; the order is kept in chrome.storage.session
// and re-sent once the Gemini tab finishes loading the notebook/chat URL.
// ============================================================================
function extractGeminiAppChatId(url = '') {
  const m = String(url || '').match(/gemini\.google\.com\/(?:u\/\d+\/)?app\/([a-zA-Z0-9_-]{6,})/i);
  return m ? m[1] : '';
}

function buildGeminiAppUrlPreservingAccount(currentUrl = '', chatId = '') {
  const acct = String(currentUrl || '').match(/gemini\.google\.com(\/u\/\d+)\//i);
  const prefix = acct ? acct[1] : '';
  return `https://gemini.google.com${prefix}/app/${chatId}`;
}

function normalizeDocTitleKeyBg(text = '') {
  return String(text || '')
    .normalize('NFKC')
    .replace(/_?\s*deep\s*research$/i, '')
    .replace(/[\u2012\u2013\u2014\u2015]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Gemini tabs inside a Chrome tab group belong to someone else (12/14/2026): Claude in Chrome always works in its
// own group (Oscar Tells History opens several Gemini tabs there for character sheets). Huellas never sends its
// orders to them, never counts them and its tab cleaner never closes them. Huellas' own Gemini tabs are never grouped.
function isGroupedForeignGeminiTab(t) {
  return Boolean(t && typeof t.groupId === 'number' && t.groupId !== -1);
}

async function filterOutExternalAskTabs(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) return [];
  tabs = tabs.filter((t) => !isGroupedForeignGeminiTab(t));
  if (tabs.length === 0) return [];
  const excludedTabIds = new Set();
  const excludedWinIds = new Set();
  if (activeExternalAskTabId) excludedTabIds.add(activeExternalAskTabId);
  if (activeExternalAskWindowId) excludedWinIds.add(activeExternalAskWindowId);
  for (const v of activeExternalAskMap.values()) {
    if (v && v.tabId) excludedTabIds.add(v.tabId);
    if (v && v.windowId) excludedWinIds.add(v.windowId);
  }
  try {
    const map = await getStoredExternalAskMap();
    for (const v of Object.values(map || {})) {
      if (v && v.tabId) excludedTabIds.add(v.tabId);
      if (v && v.windowId) excludedWinIds.add(v.windowId);
    }
    // the long questions, also in the moments after this background starts and before it takes them up again
    const st = await chrome.storage.local.get('huellasLongAsks');
    for (const r of (st && st.huellasLongAsks) || []) if (r && r.tabId) excludedTabIds.add(r.tabId);
  } catch {}
  return tabs.filter((t) => t && !excludedTabIds.has(t.id) && !excludedWinIds.has(t.windowId));
}

async function recordNotebookChatInStorage(nbPath, chatId) {
  if (!nbPath || !chatId) return;
  try {
    const key = `huellasNbChats_${nbPath}`;
    const st = await chrome.storage.local.get(key);
    const arr = Array.isArray(st && st[key]) ? st[key] : [];
    if (!arr.includes(chatId)) {
      arr.push(chatId);
      await chrome.storage.local.set({ [key]: arr.slice(-200) });
    }
  } catch {}
}

async function saveChatLinkInBackgroundRegistry(msg) {
  if (!msg) return;
  const chatId = extractGeminiAppChatId(msg.geminiChatUrl || msg.chatUrl || '');
  if (!chatId) return;
  const chatUrl = `https://gemini.google.com/app/${chatId}`;
  const isDeep = Boolean(msg.isDeepResearch) || /_\s*deep\s*research$/i.test(String(msg.geminiChatTitle || ''));
  const replacesDeletedChat = Boolean(msg.replacesDeletedChat);
  const docKey = msg.docId ? `doc:${msg.docId}` : '';
  const nameKey = msg.geminiChatTitle ? `name:${normalizeDocTitleKeyBg(msg.geminiChatTitle)}` : '';
  try {
    const st = await chrome.storage.local.get(['huellas_doc_chats_registry_v2', 'huellasNotebookPath']);
    const reg = { ...((st && st.huellas_doc_chats_registry_v2) || {}) };
    const nbPath = msg.notebookPath || (st && st.huellasNotebookPath) || '';
    if (nbPath) await recordNotebookChatInStorage(nbPath, chatId);
    const prev = (docKey && reg[docKey]) || (nameKey && reg[nameKey]) || {};
    const next = { ...prev, updatedAt: Date.now() };
    if (isDeep) {
      if (prev.mainChatId && prev.mainChatId === chatId) return;
      if (!prev.deepResearchChatId || replacesDeletedChat) {
        next.deepResearchChatId = chatId;
        next.deepResearchChatUrl = chatUrl;
      }
    } else {
      if (prev.deepResearchChatId && prev.deepResearchChatId === chatId) return;
      if (!prev.mainChatId || replacesDeletedChat) {
        next.mainChatId = chatId;
        next.mainChatUrl = chatUrl;
      }
    }
    if (docKey) reg[docKey] = next;
    if (nameKey) reg[nameKey] = next;
    await chrome.storage.local.set({ huellas_doc_chats_registry_v2: reg });
  } catch {}
}

async function resolveDesiredGeminiChatTarget(payload) {
  const isDeepResearch = Boolean(payload && payload.enableDeepResearch) === true;
  let regEntry = {};
  try {
    const st = await chrome.storage.local.get('huellas_doc_chats_registry_v2');
    const reg = (st && st.huellas_doc_chats_registry_v2) || {};
    const docKey = payload?.docId ? `doc:${payload.docId}` : '';
    const nameKey = payload?.videoName ? `name:${normalizeDocTitleKeyBg(payload.videoName)}` : '';
    regEntry = (docKey && reg[docKey]) || (nameKey && reg[nameKey]) || {};
  } catch {}

  // Authoritative payload URLs from App.tsx / server.ts always take priority over cached local registry
  const mainChatId =
    extractGeminiAppChatId(payload?.geminiChatUrl) ||
    extractGeminiAppChatId(regEntry.mainChatUrl) ||
    regEntry.mainChatId ||
    '';
  const deepChatId =
    extractGeminiAppChatId(payload?.geminiDeepResearchChatUrl) ||
    extractGeminiAppChatId(regEntry.deepResearchChatUrl) ||
    regEntry.deepResearchChatId ||
    '';

  let targetChatId = isDeepResearch ? deepChatId : mainChatId;
  const oppositeChatId = isDeepResearch ? mainChatId : deepChatId;
  if (targetChatId && oppositeChatId && targetChatId === oppositeChatId) {
    if (isDeepResearch) targetChatId = '';
  }
  return { isDeepResearch, targetChatId, oppositeChatId };
}

function waitForGeminiTabLoadComplete(tabId, timeoutMs = 16000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        chrome.tabs.onUpdated.removeListener(listener);
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish(true);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function prePositionGeminiTabForOrder(targetTab, payload) {
  if (!targetTab || !targetTab.id || !payload || payload.__directChatNotFound) return payload;
  const { isDeepResearch, targetChatId } = await resolveDesiredGeminiChatTarget(payload);
  let nbPath = '/notebook/5989f0d1-34c7-480e-af01-07f2ef1ee39f';
  try {
    const st = await chrome.storage.local.get('huellasNotebookPath');
    if (st && st.huellasNotebookPath) nbPath = st.huellasNotebookPath;
  } catch {}

  if (!targetChatId) return payload;

  // Ensure the Notebook guard in gemini-content.js recognizes this linked chat even if the left sidebar is collapsed
  await recordNotebookChatInStorage(nbPath, targetChatId);
  // Self-heal background registry with authoritative payload URL
  await saveChatLinkInBackgroundRegistry({
    docId: payload.docId,
    geminiChatTitle: isDeepResearch ? `${payload.videoName || ''}_Deep Research` : payload.videoName || '',
    geminiChatUrl: `https://gemini.google.com/app/${targetChatId}`,
    isDeepResearch,
    replacesDeletedChat: true,
    notebookPath: nbPath,
  });

  const freshTab = (await chrome.tabs.get(targetTab.id).catch(() => null)) || targetTab;
  const currentChatId = extractGeminiAppChatId(freshTab.url || '');
  if (currentChatId === targetChatId) {
    return payload;
  }

  const targetUrl = buildGeminiAppUrlPreservingAccount(freshTab.url || '', targetChatId);
  await chrome.tabs.update(targetTab.id, { url: targetUrl }).catch(() => {});
  await waitForGeminiTabLoadComplete(targetTab.id, 16000);
  await sleep(1400);

  const afterTab = await chrome.tabs.get(targetTab.id).catch(() => null);
  const landedChatId = extractGeminiAppChatId((afterTab && afterTab.url) || '');
  if (landedChatId === targetChatId) {
    targetTab.url = afterTab.url;
    return payload;
  }

  // Google redirected away (e.g. to /app because the user manually deleted that chat in Gemini):
  // clean stale chatId and navigate to the Notebook root so a fresh chat can be created cleanly without hanging!
  try {
    const st = await chrome.storage.local.get('huellas_doc_chats_registry_v2');
    const reg = { ...((st && st.huellas_doc_chats_registry_v2) || {}) };
    for (const k of Object.keys(reg)) {
      if (isDeepResearch && reg[k]?.deepResearchChatId === targetChatId) {
        delete reg[k].deepResearchChatId;
        delete reg[k].deepResearchChatUrl;
      } else if (!isDeepResearch && reg[k]?.mainChatId === targetChatId) {
        delete reg[k].mainChatId;
        delete reg[k].mainChatUrl;
      }
    }
    await chrome.storage.local.set({ huellas_doc_chats_registry_v2: reg });
  } catch {}

  const acctMatch = String((afterTab && afterTab.url) || freshTab.url || '').match(/gemini\.google\.com(\/u\/\d+)\//i);
  const acctPrefix = acctMatch ? acctMatch[1] : '';
  const cleanNbPath = nbPath.replace(/^\/u\/\d+(?=\/)/, '');
  await chrome.tabs.update(targetTab.id, { url: `https://gemini.google.com${acctPrefix}${cleanNbPath}` }).catch(() => {});
  await waitForGeminiTabLoadComplete(targetTab.id, 15000);
  await sleep(1200);

  return {
    ...payload,
    __directChatNotFound: true,
    replacesDeletedChat: true,
    ...(isDeepResearch ? { geminiDeepResearchChatUrl: '' } : { geminiChatUrl: '' }),
  };
}

function huellasGeminiResumeKey(tabId) {
  return `huellasGeminiResume_${tabId}`;
}

async function resumeGeminiOrderIfPending(tabId, tabUrl) {
  const key = huellasGeminiResumeKey(tabId);
  let pending = null;
  try {
    const st = await chrome.storage.session.get(key);
    pending = st && st[key];
  } catch {}
  if (!pending || !pending.order) return;
  const normalizeGeminiPath = (u) =>
    String(u || '')
      .replace(/^https:\/\/gemini\.google\.com/, '')
      .split(/[?#]/)[0]
      .replace(/^\/u\/\d+(?=\/)/, '')
      .replace(/\/$/, '');
  const wantPath = normalizeGeminiPath(pending.url);
  const gotPath = normalizeGeminiPath(tabUrl);
  if (Date.now() - (pending.createdAt || 0) > 120000) {
    await chrome.storage.session.remove(key).catch(() => {});
    return;
  }
  const redirectedFromDeletedAppChat =
    /^\/app\/[a-zA-Z0-9_-]{6,}$/i.test(wantPath) &&
    (gotPath === '/app' || /^\/notebook\//i.test(gotPath)) &&
    Date.now() - (pending.createdAt || 0) > 1200;
  if (!wantPath || (wantPath !== gotPath && !redirectedFromDeletedAppChat)) return;
  await chrome.storage.session.remove(key).catch(() => {});
  await sleep(2200);
  await ensureScriptInjected(tabId, 'gemini-content.js');
  await sleep(500);
  const resumedOrder = redirectedFromDeletedAppChat
    ? {
        ...pending.order,
        __directChatNotFound: true,
        replacesDeletedChat: true,
        ...(pending.order.enableDeepResearch
          ? { geminiDeepResearchChatUrl: '' }
          : { geminiChatUrl: '' }),
      }
    : pending.order;
  if (resumedOrder.parallelNewTab) huellasStartGeminiTicks(tabId);
  chrome.tabs.sendMessage(tabId, { ...resumedOrder, target: 'GEMINI' }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const url = (tab && tab.url) || '';
  if (!/^https:\/\/gemini\.google\.com\//.test(url)) return;
  resumeGeminiOrderIfPending(tabId, url).catch(() => {});
});

const standaloneImageWindowIdsMem = new Set();

async function getStandaloneImageWindowIds() {
  const out = new Set(standaloneImageWindowIdsMem);
  try {
    const st = await chrome.storage.session.get('huellasStandaloneImgWinIds');
    const arr = Array.isArray(st && st.huellasStandaloneImgWinIds) ? st.huellasStandaloneImgWinIds : [];
    for (const id of arr) {
      if (typeof id === 'number') out.add(id);
    }
  } catch {}
  return out;
}

async function registerStandaloneImageWindowId(winId) {
  if (typeof winId !== 'number') return;
  standaloneImageWindowIdsMem.add(winId);
  try {
    const cur = await getStandaloneImageWindowIds();
    cur.add(winId);
    await chrome.storage.session.set({
      huellasStandaloneImgWinIds: Array.from(cur).slice(-30),
    });
  } catch {}
}

// Image-generation Gemini tabs are tracked by TAB id: since 2026-11-25 they open inside the user's Huellas Master
// window (user request), so marking the whole window would hide the documentary's own Gemini tabs there.
const standaloneImageTabIdsMem = new Set();

async function getStandaloneImageTabIds() {
  const out = new Set(standaloneImageTabIdsMem);
  try {
    const st = await chrome.storage.session.get('huellasStandaloneImgTabIds');
    const arr = Array.isArray(st && st.huellasStandaloneImgTabIds) ? st.huellasStandaloneImgTabIds : [];
    for (const id of arr) {
      if (typeof id === 'number') out.add(id);
    }
  } catch {}
  return out;
}

async function registerStandaloneImageTabId(tabId) {
  if (typeof tabId !== 'number') return;
  standaloneImageTabIdsMem.add(tabId);
  try {
    const cur = await getStandaloneImageTabIds();
    cur.add(tabId);
    await chrome.storage.session.set({
      huellasStandaloneImgTabIds: Array.from(cur).slice(-30),
    });
  } catch {}
}

// (findHuellasHostWindowId, which opened Gemini tabs inside the Huellas Master window since 11/25/2026, gave way on
// 12/17/2026 to the work window of work-tabs.js)

function isStandaloneCreateImageOrder(payload) {
  if (!payload) return false;
  return Boolean(
    payload.standaloneNewChat ||
      payload.noNotebook ||
      payload.enableCreateImage ||
      payload.mediaType === 'THUMBNAILS' ||
      Number(payload.stageNumber) === 505
  );
}

async function isGeminiTabCurrentlyBusy(tab) {
  if (!tab || !tab.id) return true;
  const tabId = tab.id;
  if (
    activeExternalAskTabId === tabId ||
    Array.from(activeExternalAskMap.values()).some((v) => v && v.tabId === tabId)
  ) {
    return true;
  }
  if ((huellasGeminiTabReservedUntil.get(tabId) || 0) > Date.now()) {
    return true;
  }
  try {
    const paKey = `huellasParallelAnalysis_${tabId}`;
    const pa = await chrome.storage.local.get(paKey);
    const paRec = pa && pa[paKey];
    if (paRec && Date.now() - Number(paRec.startedAt || 0) < 40 * 60 * 1000) {
      return true;
    }
  } catch {}
  try {
    const isAwaitedStage = (s) => s === 980 || s === 975 || s === 992 || s === 970;
    const remoteKey = `huellasRemoteStage_${tabId}`;
    const allKeys = chrome.storage.local.getKeys
      ? await chrome.storage.local.getKeys()
      : Object.keys((await chrome.storage.local.get(null)) || {});
    const cmdKeys = allKeys.filter((k) => String(k).startsWith('huellasRemoteStageCmd_'));
    const st = await chrome.storage.local.get([remoteKey, ...cmdKeys]);
    const now = Date.now();
    const isLiveRemoteRec = (rec) => {
      if (!rec || !rec.commandId || rec.pendingDeliveryBody) return false;
      const ttl = isAwaitedStage(Number(rec.stageNumber)) ? HUELLAS_REMOTE_STAGE_AWAITED_BUSY_MS : 60 * 1000;
      return now - Number(rec.startedAt || 0) < ttl;
    };
    // Server-awaited stages (980/975/992/970) stay busy up to 15 min while unanswered (never stolen at 60 s if
    // PING_GEMINI_BUSY times out in a throttled tab); normal interactive stages keep the 60 s hand-off guard.
    if (isLiveRemoteRec(st && st[remoteKey])) {
      return true;
    }
    for (const ck of cmdKeys) {
      const rec = st && st[ck];
      if (rec && Number(rec.tabId) === Number(tabId) && isLiveRemoteRec(rec)) {
        return true;
      }
    }
  } catch {}
  try {
    const pingRes = await Promise.race([
      chrome.tabs.sendMessage(tabId, { target: 'GEMINI', action: 'PING_GEMINI_BUSY' }),
      sleep(450).then(() => null),
    ]);
    if (pingRes && pingRes.ok) {
      return Boolean(pingRes.busy);
    }
  } catch {}
  try {
    const domRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const stopSelectors = [
          'button[aria-label*="Stop" i]',
          'button[aria-label*="Detener" i]',
          'button[mattooltip*="Stop" i]',
          'button[mattooltip*="Detener" i]',
        ];
        for (const sel of stopSelectors) {
          const btn = document.querySelector(sel);
          if (btn && btn.offsetParent !== null) return true;
        }
        return Boolean(window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__);
      },
    });
    if (domRes && domRes[0] && domRes[0].result === true) {
      return true;
    }
  } catch {}
  return false;
}

/** When each Gemini tab was last given an order (the tab cleaner never closes one in its first 3 minutes) */
const huellasGeminiTabAssignedAt = new Map();
const huellasGeminiTabReservedUntil = new Map(); // tabId -> epochMs while an acquired tab is receiving its order
const HUELLAS_TAB_ACQUIRE_RESERVE_MS = 90 * 1000;
const HUELLAS_REMOTE_STAGE_AWAITED_BUSY_MS = 15 * 60 * 1000;

function isStandaloneRemoteTextOrder(payload) {
  if (!payload) return false;
  if (!payload.remoteStage || !payload.standaloneNewChat) return false;
  if (
    payload.enableCreateImage ||
    payload.mediaType === 'THUMBNAILS' ||
    Number(payload.stageNumber) === 505 ||
    payload.prodOrder
  ) {
    return false;
  }
  return true;
}

let huellasGeminiAcquiringCount = 0;
let huellasGeminiAcquiringSince = 0;
let huellasGeminiAcquireChain = Promise.resolve();
function acquireGeminiTargetTabWithWindowPolicy(payload, senderWindowId = null) {
  const run = async () => {
    huellasGeminiAcquiringCount += 1;
    huellasGeminiAcquiringSince = Date.now();
    try {
      const result = await acquireGeminiTargetTabWithWindowPolicyInner(payload, senderWindowId);
      if (result && result.targetTab && result.targetTab.id) {
        const now = Date.now();
        huellasGeminiTabAssignedAt.set(result.targetTab.id, now);
        huellasGeminiTabReservedUntil.set(result.targetTab.id, now + HUELLAS_TAB_ACQUIRE_RESERVE_MS);
      }
      return result;
    } finally {
      huellasGeminiAcquiringCount = Math.max(0, huellasGeminiAcquiringCount - 1);
    }
  };
  const next = huellasGeminiAcquireChain.then(run, run);
  huellasGeminiAcquireChain = next.then(() => undefined, () => undefined);
  return next;
}

// The one-Gemini-tab cleaner of 12/07/2026 («solo debe haber una abierta todo el tiempo») gave way on 12/16/2026 to
// work-tabs.js: every Gemini tab the extension opens closes when its order is over, and the user's own are left alone.

async function acquireGeminiTargetTabWithWindowPolicyInner(payload, senderWindowId = null) {
  const rawGeminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
  // An order never takes a Gemini tab of the Huellas Master window (it would become the tab in view there): it gets
  // one in the work window (work-tabs.js, 12/17/2026)
  const geminiTabs = await huellasTabsOutsideAppWindows(await filterOutExternalAskTabs(rawGeminiTabs));
  const standaloneImgWinIds = await getStandaloneImageWindowIds();
  const standaloneImgTabIds = await getStandaloneImageTabIds();
  const isStandaloneImageTab = (t) =>
    Boolean(t && ((t.id && standaloneImgTabIds.has(t.id)) || standaloneImgWinIds.has(t.windowId)));

  // Preserve user's active Google account slot (/u/<N>) if present on any open Gemini tab
  let acctPrefix = '';
  for (const t of rawGeminiTabs) {
    const m = String(t?.url || '').match(/gemini\.google\.com(\/u\/\d+)\//i);
    if (m) {
      acctPrefix = m[1];
      break;
    }
  }

  // CASE 0: several YouTube videos analyzed at the same time (Etapa 1) -> every order gets its OWN new Gemini tab
  // in a clean chat, reserved for it until the answer arrives (then the background stores it and closes the tab).
  // The reviews of finished videos (server/shortReview.ts, server/docReviewGemini.ts) and standalone new-chat remote
  // orders (stage 980 SHORT_SCRIPT_REVIEW / newChat: true) use it too: their reservation ends with their order.
  const useDedicatedParallelTab = Boolean(payload && (payload.parallelNewTab || isStandaloneRemoteTextOrder(payload)));
  if (useDedicatedParallelTab) {
    const freshUrl = `https://gemini.google.com${acctPrefix}/app`;
    const closeAfter = Boolean(payload.closeTabAfterAnswer || isStandaloneRemoteTextOrder(payload));
    // (in the work window, never the Huellas Master one: work-tabs.js, 12/17/2026)
    let newTab = await huellasOpenWorkTab(freshUrl).catch(() => null);
    if (newTab && newTab.id) {
      await chrome.storage.local
        .set({
          [`huellasParallelAnalysis_${newTab.id}`]: {
            videoAnalysisId: String(payload.videoAnalysisId || ''),
            stageNumber: Number(payload.stageNumber) || 0,
            ...(closeAfter ? { closeAfterAnswer: true } : {}),
            startedAt: Date.now(),
          },
        })
        .catch(() => {});
      await chrome.tabs.update(newTab.id, { autoDiscardable: false }).catch(() => {});
      await waitForGeminiTabLoadComplete(newTab.id, 16000);
      await sleep(2200);
      newTab = (await chrome.tabs.get(newTab.id).catch(() => null)) || newTab;
    }
    return {
      targetTab: newTab,
      finalPayload: {
        ...payload,
        parallelNewTab: true,
        ...(closeAfter ? { closeTabAfterAnswer: true } : {}),
        standaloneNewChat: true,
        noNotebook: true,
        geminiChatUrl: '',
        geminiDeepResearchChatUrl: '',
        notebookName: '',
      },
      openedNewWindow: false,
      skipPrePosition: true,
    };
  }

  // CASE A: Create Image call -> a NEW clean chat WITHOUT Notebook linkage, in a Gemini tab opened inside the Huellas
  // Master window (user request 2026-11-25); an idle image tab is reused, the one in that window first. A new
  // Chrome window is only opened when no Huellas Master window is open.
  if (isStandaloneCreateImageOrder(payload)) {
    const freshUnlinkedUrl = `https://gemini.google.com${acctPrefix}/app`;
    let reusableStandaloneTab = null;

    const imageTabCandidates = geminiTabs
      .filter((t) => t && t.id && typeof t.windowId === 'number' && isStandaloneImageTab(t))
      .filter((t) => !/\/notebook\//i.test(String(t.url || '')))
      // (the ones in the work window first: work-tabs.js)
      .sort((a, b) => Number(b.windowId === huellasWorkWindow.id) - Number(a.windowId === huellasWorkWindow.id));
    for (const t of imageTabCandidates) {
      const busy = await isGeminiTabCurrentlyBusy(t);
      if (!busy) {
        reusableStandaloneTab = t;
        break;
      }
    }

    const cleanPayload = {
      ...payload,
      standaloneNewChat: true,
      noNotebook: true,
      geminiChatUrl: '',
      geminiDeepResearchChatUrl: '',
      notebookName: '',
    };

    if (reusableStandaloneTab && reusableStandaloneTab.id) {
      await chrome.tabs
        .update(reusableStandaloneTab.id, { url: freshUnlinkedUrl, autoDiscardable: false })
        .catch(() => {});
      await waitForGeminiTabLoadComplete(reusableStandaloneTab.id, 16000);
      await sleep(1800);
      const updated =
        (await chrome.tabs.get(reusableStandaloneTab.id).catch(() => null)) || reusableStandaloneTab;
      return {
        targetTab: updated,
        finalPayload: cleanPayload,
        openedNewWindow: false,
        skipPrePosition: true,
      };
    }

    // A new image tab opens in the work window, beside the other work tabs and never in the Huellas Master window
    // (12/17/2026, work-tabs.js); only the tab is marked for pictures, not that window
    let createdTab = await huellasOpenWorkTab(freshUnlinkedUrl).catch(() => null);
    if (createdTab && createdTab.id) {
      await registerStandaloneImageTabId(createdTab.id);
      await chrome.tabs.update(createdTab.id, { autoDiscardable: false }).catch(() => {});
      await waitForGeminiTabLoadComplete(createdTab.id, 16000);
      await sleep(2200);
      createdTab = (await chrome.tabs.get(createdTab.id).catch(() => null)) || createdTab;
    }
    return {
      targetTab: createdTab,
      finalPayload: cleanPayload,
      openedNewWindow: false,
      skipPrePosition: true,
    };
  }

  // CASE B: Documentary chat calls (including Stage 5 / 101 Neuropsychological Click Triggers)
  // -> Execute INSIDE the documentary's chat; open a NEW window if no Gemini tab/window is open OR all open ones are currently in use!
  let nbPath = '/notebook/5989f0d1-34c7-480e-af01-07f2ef1ee39f';
  try {
    const st = await chrome.storage.local.get('huellasNotebookPath');
    if (st && st.huellasNotebookPath) nbPath = st.huellasNotebookPath;
  } catch {}
  const cleanNbPath = nbPath.replace(/^\/u\/\d+(?=\/)/, '');
  const { isDeepResearch, targetChatId } = await resolveDesiredGeminiChatTarget(payload);

  const candidateDocTabs = geminiTabs.filter((t) => t && t.id && !isStandaloneImageTab(t));

  const idleDocTabs = [];
  for (const t of candidateDocTabs) {
    const busy = await isGeminiTabCurrentlyBusy(t);
    if (!busy) {
      idleDocTabs.push(t);
    }
  }

  const pathOf = (u) => {
    try {
      return new URL(u).pathname.replace(/^\/u\/\d+(?=\/)/, '').replace(/\/$/, '');
    } catch {
      return '';
    }
  };

  if (idleDocTabs.length > 0) {
    const chosenIdleTab =
      (targetChatId &&
        idleDocTabs.find((t) => extractGeminiAppChatId(t.url || '') === targetChatId)) ||
      (payload?.tabId && idleDocTabs.find((t) => t.id === payload.tabId)) ||
      idleDocTabs.find(
        (t) => pathOf(t.url || '') === cleanNbPath.replace(/\/$/, '')
      ) ||
      idleDocTabs.find((t) => /^\/notebook\//.test(pathOf(t.url || ''))) ||
      (senderWindowId && idleDocTabs.find((t) => t.windowId === senderWindowId)) ||
      idleDocTabs[0];
    // Taken from this moment on: neither the cleaner nor another order may take it while it moves to the chat
    huellasGeminiTabAssignedAt.set(chosenIdleTab.id, Date.now());

    const finalPayload =
      payload?.action === 'SEND_PROMPT'
        ? await prePositionGeminiTabForOrder(chosenIdleTab, payload)
        : payload;
    const refreshedTab =
      (await chrome.tabs.get(chosenIdleTab.id).catch(() => null)) || chosenIdleTab;
    return {
      targetTab: refreshedTab,
      finalPayload,
      openedNewWindow: false,
      skipPrePosition: true,
    };
  }

  // No Gemini tab/window is open OR every open Gemini tab/window is currently in use -> open a NEW Chrome window in the documentary's chat!
  if (targetChatId) {
    await recordNotebookChatInStorage(nbPath, targetChatId);
    await saveChatLinkInBackgroundRegistry({
      docId: payload?.docId,
      geminiChatTitle: isDeepResearch
        ? `${payload?.videoName || ''}_Deep Research`
        : payload?.videoName || '',
      geminiChatUrl: `https://gemini.google.com/app/${targetChatId}`,
      isDeepResearch,
      replacesDeletedChat: true,
      notebookPath: nbPath,
    });
  }

  const initialDocUrl = targetChatId
    ? `https://gemini.google.com${acctPrefix}/app/${targetChatId}`
    : `https://gemini.google.com${acctPrefix}${cleanNbPath}`;

  // A new Gemini tab for the documentary's chat opens in the work window, not in the Huellas Master window (user
  // request 12/17/2026: «para poder seguir trabajando mientras hacen sus trabajos»; before: inside it, 11/25/2026)
  let createdDocTab = await huellasOpenWorkTab(initialDocUrl).catch(() => null);
  let finalPayload = payload;
  if (createdDocTab && createdDocTab.id) {
    await chrome.tabs.update(createdDocTab.id, { autoDiscardable: false }).catch(() => {});
    await waitForGeminiTabLoadComplete(createdDocTab.id, 16000);
    await sleep(2200);
    createdDocTab = (await chrome.tabs.get(createdDocTab.id).catch(() => null)) || createdDocTab;
    if (payload?.action === 'SEND_PROMPT') {
      finalPayload = await prePositionGeminiTabForOrder(createdDocTab, payload);
      createdDocTab = (await chrome.tabs.get(createdDocTab.id).catch(() => null)) || createdDocTab;
    }
  }
  return {
    targetTab: createdDocTab,
    finalPayload,
    openedNewWindow: false,
    skipPrePosition: true,
  };
}
