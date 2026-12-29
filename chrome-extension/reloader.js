(async () => {
  const closeSelfSilently = () => {
    try {
      if (chrome?.tabs?.getCurrent) {
        chrome.tabs.getCurrent((t) => {
          if (t && t.id) {
            chrome.tabs.remove(t.id).catch(() => {
              try {
                window.close();
              } catch {}
            });
          } else {
            try {
              window.close();
            } catch {}
          }
        });
        return;
      }
    } catch {}
    try {
      window.close();
    } catch {}
  };

  try {
    if (window.location.search.includes('force=1')) {
      // A reload asked by hand with force does not wait for anything
      if (window.location.search.includes('override=1')) {
        chrome.runtime.reload();
        return;
      }
      // An order in the extension's hands (a production picture or clip, a song, a Gemini answer) is not cut by the
      // reload: it is put off, and the background reloads itself once they are over (12/16/2026)
      const hold = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 3000);
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_RELOAD_HOLD' }, (resp) => {
            void chrome.runtime.lastError;
            clearTimeout(timer);
            resolve(resp || null);
          });
        } catch {
          clearTimeout(timer);
          resolve(null);
        }
      });
      if (hold && hold.held) {
        await chrome.storage.local.set({ huellasPendingDeferredReload: true }).catch(() => {});
        closeSelfSilently();
        return;
      }
      try {
        const st = (await chrome.storage.local.get(null)) || {};
        const map = (st && st.huellasActiveExternalAsks) || {};
        const now = Date.now();
        const activeStageOrder = st && st.huellasActiveGeminiStageOrder;
        const hasLegacyStageOrder = Boolean(
          activeStageOrder && now - Number(activeStageOrder.startedAt || 0) < 1500000
        );
        const hasPerOrderStageOrder = Object.entries(st).some(
          ([k, v]) =>
            k.startsWith('huellasActiveGeminiStageOrder_') &&
            v &&
            now - Number(v.startedAt || 0) < 1500000
        );
        const hasActiveStageOrder = hasLegacyStageOrder || hasPerOrderStageOrder;
        const hasActiveExternal =
          hasActiveStageOrder ||
          Object.values(map).some((v) => v && now - Number(v.startedAt || 0) < 360000) ||
          Boolean(
            st?.huellasActiveExternalAsk &&
              now - Number(st.huellasActiveExternalAsk.startedAt || 0) < 360000
          );
        if (hasActiveExternal) {
          await chrome.storage.local.set({ huellasPendingDeferredReload: true });
          closeSelfSilently();
          return;
        }
      } catch {}
      chrome.runtime.reload();
    } else {
      chrome.runtime.sendMessage({ type: 'HUELLAS_KEEPALIVE' }, () => {
        closeSelfSilently();
      });
      setTimeout(() => {
        closeSelfSilently();
      }, 350);
    }
  } catch (e) {
    console.error(e);
  }
})();
