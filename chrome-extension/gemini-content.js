// ============================================================================
// HUELLAS MASTER — GEMINI WEB CONTENT SCRIPT (gemini.google.com)
// Automates prompt injection, submission, and response/image extraction
// ============================================================================

(function () {
  // Always remove any old floating bar immediately (even if script was already loaded)
  const oldGeminiBar = document.getElementById('huellas-gemini-floating-bar');
  if (oldGeminiBar) {
    oldGeminiBar.remove();
  }

  if (window.__HUELLAS_GEMINI_SCRIPT_VERSION__ === 48) return;
  window.__HUELLAS_GEMINI_SCRIPT_VERSION__ = 48;
  window.__HUELLAS_GEMINI_SCRIPT_LOADED__ = true;

  // Chrome frena a 1 vez por minuto los temporizadores de pestañas ocultas. Mientras hay una orden en
  // marcha, background.js manda "HUELLAS_TICK" cada ~400 ms (los mensajes sí llegan al instante) y aquí
  // se ejecutan los temporizadores que ya vencieron. Estas versiones locales sombrean las globales en
  // todo este script.
  const __nativeSetTimeout = window.setTimeout.bind(window);
  const __nativeClearTimeout = window.clearTimeout.bind(window);
  const __nativeClearInterval = window.clearInterval.bind(window);
  const __pendingTimers = new Map();
  const __intervalTimers = new Map();
  let __timerSeq = 1;
  function __fireTimer(id) {
    const p = __pendingTimers.get(id);
    if (!p) return;
    __pendingTimers.delete(id);
    __nativeClearTimeout(p.nativeId);
    try {
      if (typeof p.fn === 'function') p.fn(...p.args);
    } catch (e) {
      console.error('[Huellas Gemini] timer error', e);
    }
  }
  function setTimeout(fn, ms, ...args) {
    const delay = Math.max(0, Number(ms) || 0);
    const id = __timerSeq++;
    const nativeId = __nativeSetTimeout(() => __fireTimer(id), delay);
    __pendingTimers.set(id, { fn, args, due: Date.now() + delay, nativeId });
    return id;
  }
  function clearTimeout(id) {
    const p = __pendingTimers.get(id);
    if (p) {
      __nativeClearTimeout(p.nativeId);
      __pendingTimers.delete(id);
    } else if (id != null) {
      __nativeClearTimeout(id);
    }
  }
  function setInterval(fn, ms, ...args) {
    const iid = __timerSeq++;
    const tick = () => {
      if (!__intervalTimers.has(iid)) return;
      __intervalTimers.set(iid, setTimeout(tick, ms));
      fn(...args);
    };
    __intervalTimers.set(iid, setTimeout(tick, ms));
    return iid;
  }
  function clearInterval(iid) {
    if (__intervalTimers.has(iid)) {
      clearTimeout(__intervalTimers.get(iid));
      __intervalTimers.delete(iid);
    } else if (iid != null) {
      __nativeClearInterval(iid);
    }
  }
  try {
    chrome.runtime.onMessage.addListener((m) => {
      if (m && m.action === 'HUELLAS_TICK') {
        const now = Date.now();
        for (const [id, p] of [...__pendingTimers]) if (p.due <= now) __fireTimer(id);
      }
      return false;
    });
  } catch {}

  if (window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__) {
    clearInterval(window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__);
    window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
  }
  if (
    window.__HUELLAS_GEMINI_MESSAGE_LISTENER__ &&
    chrome.runtime &&
    chrome.runtime.onMessage
  ) {
    try {
      chrome.runtime.onMessage.removeListener(window.__HUELLAS_GEMINI_MESSAGE_LISTENER__);
    } catch {}
  }

  let activeWatchTimer = null;
  let isBusyWithOrder = false;
  // Raised by ABANDON_ORDER: a resume of an order already under way (after a reload) stops at its next step
  let abandonGeneration = 0;
  const promptQueue = [];
  let lastConfiguredModelMode = null;
  // Set when an order goes out without the model or its level confirmed: every later status of that order
  // carries it, so the page keeps showing it instead of losing it under the next progress message.
  let currentOrderModelWarning = '';
  let currentProdOrder = null;
  const ACTIVE_STAGE_ORDER_PREFIX = 'huellasActiveGeminiStageOrder_';
  let currentActiveStageOrderKey = '';

  function makeActiveStageOrderKey(order) {
    const uid =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}_${Math.random().toString(36).slice(2, 10)}`;
    const stage = Number((order && order.stageNumber) || 0);
    return `${ACTIVE_STAGE_ORDER_PREFIX}s${stage}_${uid}`;
  }

  function clearActiveStageOrderKey(keyOrObj) {
    const k =
      typeof keyOrObj === 'string'
        ? keyOrObj
        : String(
            (keyOrObj &&
              (keyOrObj.activeOrderStorageKey ||
                (keyOrObj.originalOrder && keyOrObj.originalOrder.__activeOrderStorageKey) ||
                keyOrObj.__activeOrderStorageKey)) ||
              currentActiveStageOrderKey ||
              ''
          );
    if (!k) return;
    if (k === currentActiveStageOrderKey) currentActiveStageOrderKey = '';
    try {
      chrome.storage.local.remove(k).catch(() => {});
    } catch {}
  }

  // Single source of truth for strict review orders at BOTH send time and response receive time (12/28/2026).
  function isStrictReviewOrderObj(orderOrMeta) {
    if (!orderOrMeta) return false;
    const matches = (obj) => {
      if (!obj || typeof obj !== 'object') return false;
      const stage = Number(obj.stageNumber) || 0;
      const taskType = String(obj.taskType || '');
      const prodKind = String(obj.prodKind || '');
      return Boolean(
        stage === 992 ||
          stage === 975 ||
          prodKind.toUpperCase() === 'REVIEW' ||
          /REVIEW/i.test(taskType)
      );
    };
    return matches(orderOrMeta) || Boolean(orderOrMeta.originalOrder && matches(orderOrMeta.originalOrder));
  }

  function isGeminiModelPickerMenuEl(el, pickerBtn) {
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
  }

  function remoteCommandIdOf(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return String(
      obj.remoteCommandId ||
        obj.commandId ||
        (obj.originalOrder && (obj.originalOrder.remoteCommandId || obj.originalOrder.commandId)) ||
        ''
    ).trim();
  }

  function reportStatus(status, message, extra = {}) {
    // A production order (Gemini web clips) that ends in an error anywhere tells the Mac's queue at once, instead of
    // letting it wait out its time
    if (
      status === 'ERROR' &&
      currentProdOrder &&
      !(currentProdOrder.prodKind === 'REVIEW' && currentProdOrder.remoteStage && currentProdOrder.parallelNewTab) &&
      (!(extra && extra.stageNumber) || Number(extra.stageNumber) === Number(currentProdOrder.stageNumber))
    ) {
      reportProdOutcome(currentProdOrder, { ok: false, error: String(message || 'Error en Gemini Web.').slice(0, 400) });
    }
    if (currentOrderModelWarning && status !== 'ERROR' && message && !String(message).includes(currentOrderModelWarning)) {
      message = `${message} — ${currentOrderModelWarning}`;
    }
    if (status === 'ERROR') {
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'order-error' }).catch(() => {});
      } catch {}
    }
    try {
      chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:status', data: { status, message, ...extra } }).catch(() => {});
    } catch {}
    // An order that ends in an error is told to the background too: a question the server asked (Etapa 11, stage 980)
    // or a Viral Clips order (970) learns it at once and moves on (to Helium), instead of waiting out its 5 minutes
    // (12/19/2026: 22 orders, 43 minutes of waiting after the extension had already given up)
    if (status === 'ERROR' && extra && Number(extra.stageNumber)) {
      try {
        const failedOrder = (extra && extra.originalOrder) || null;
        const failedCmdId = remoteCommandIdOf(extra);
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_ORDER_FAILED',
            stageNumber: Number(extra.stageNumber),
            ...(failedCmdId ? { remoteCommandId: failedCmdId } : {}),
            error: String(message || '').slice(0, 300),
            ...(extra && extra.immediateFail ? { immediate: true } : {}),
            heliumTried: Boolean(
              failedOrder &&
                (failedOrder.__heliumTried || /^(?:HELIUM|HYDROGEN)$/i.test(String(failedOrder.preferredModel || '')))
            ),
          })
          .catch(() => {});
      } catch {}
    }
    chrome.runtime.sendMessage({
      type: 'BRIDGE_STATUS',
      service: 'GEMINI',
      status,
      message,
      ...extra,
    }).catch(() => {});
  }

  function findPromptInput() {
    const selectors = [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][aria-label*="prompt" i]',
      'div[contenteditable="true"][aria-label*="mensaje" i]',
      'div[contenteditable="true"][aria-label*=" petición" i]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // While Gemini answers, the Send button IS the Stop button (same element, same classes): clicking it
  // cancels the answer ("You stopped this response"). Nothing here may ever return or click it.
  function isStopLikeButton(btn) {
    if (!btn) return false;
    try {
      const container = btn.closest ? btn.closest('.send-button-container') : null;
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
        btn.querySelector(
          '.stop-icon, mat-icon[data-mat-icon-name*="stop" i], mat-icon[fonticon*="stop" i]'
        )
      );
    } catch {
      return false;
    }
  }
  function markPromptSentNow() {
    try {
      document.documentElement.setAttribute('data-huellas-sent-at', String(Date.now()));
    } catch {}
  }

  // Milliseconds since Send was last pressed for the current order (by this script or by the MAIN-world one).
  function msSincePromptSent() {
    try {
      const at = Number(document.documentElement.getAttribute('data-huellas-sent-at') || 0);
      return at > 0 ? Date.now() - at : Infinity;
    } catch {
      return Infinity;
    }
  }
  // After pressing Send, wait this long for Gemini to show the message before pressing again. In a hidden
  // tab Gemini takes a second or more to show it: a second press there went out as a second identical
  // order, which cut the first answer and left Gemini stuck on "Stop" until the tab was shown.
  const SEND_CONFIRM_WAIT_MS = 5000;
  // What to do when, after two full tries, the model or its level could not be confirmed: true = send the
  // order anyway and keep a warning on the page (the behaviour there was before); false = do not send it.
  const SEND_WHEN_MODEL_UNCONFIRMED = true;

  function findSendButton() {
    if (isGeminiStillGenerating()) return null;
    const selectors = [
      'button.send-button:not([disabled]):not([aria-disabled="true"])',
      '.send-button-container button:not([disabled]):not([aria-disabled="true"])',
      'button[data-test-id*="send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Send message" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Enviar mensaje" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Enviar" i]:not([disabled]):not([aria-disabled="true"])',
      'button[mattooltip*="Send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[mattooltip*="Enviar" i]:not([disabled]):not([aria-disabled="true"])',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && btn.offsetParent !== null && !isStopLikeButton(btn)) return btn;
    }
    // Fallback: check any button with send icon inside input area
    const iconBtns = Array.from(
      document.querySelectorAll(
        '.input-buttons-wrapper-bottom button, .send-button-container button, rich-textarea ~ * button'
      )
    );
    for (const btn of iconBtns) {
      if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      if (isStopLikeButton(btn)) continue;
      const iconTxt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const hasSendIcon = Boolean(
        btn.querySelector('mat-icon[data-mat-icon-name="send"], mat-icon[fonticon="send"]') ||
          iconTxt === 'send' ||
          iconTxt === 'arrow_upward'
      );
      if (
        hasSendIcon &&
        !aria.includes('stop') &&
        !aria.includes('detener') &&
        !aria.includes('mic')
      ) {
        return btn;
      }
    }
    return null;
  }

  function isElementVisibleInDom(el) {
    if (!el) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (el.offsetParent !== null) return true;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rects = el.getClientRects ? el.getClientRects() : [];
      return rects.length > 0;
    } catch {
      return false;
    }
  }

  function isGeminiStillGenerating() {
    const stopSelectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Detener" i]',
      'button[aria-label*="Interrumpir" i]',
      'button[mattooltip*="Stop" i]',
      'button[mattooltip*="Detener" i]',
      'button[mattooltip*="Interrumpir" i]',
      'button.stop-button',
      'button.send-button.stop',
      '.send-button-container.stop button',
      '.stop-icon',
      'mat-icon[data-mat-icon-name*="stop" i]',
      'mat-icon[fonticon*="stop" i]',
    ];
    for (const sel of stopSelectors) {
      const el = document.querySelector(sel);
      if (isElementVisibleInDom(el)) return true;
    }
    const streamingIndicators = document.querySelectorAll(
      'model-response[is-streaming="true"], message-content[is-streaming="true"], .markdown.streaming, model-response mat-progress-bar, model-response mat-spinner'
    );
    if (streamingIndicators.length > 0) return true;
    return false;
  }

  function getModelResponseElements() {
    const topLevelModelResponses = document.querySelectorAll('model-response');
    if (topLevelModelResponses.length > 0) {
      return Array.from(topLevelModelResponses);
    }
    const roleResponses = document.querySelectorAll('[data-message-author-role="model"]');
    if (roleResponses.length > 0) {
      return Array.from(roleResponses);
    }
    const candidates = document.querySelectorAll('.response-container-content, message-content');
    return Array.from(candidates);
  }

  function cleanDomFragmentToText(rootNode) {
    if (!rootNode) return '';
    const clone = rootNode.cloneNode(true);

    // Strip internal thinking blocks, UI chrome, code-block headers, citations, and buttons
    const junkSelectors = [
      'model-thoughts',
      '.thoughts-container',
      '.thoughts-content',
      '[data-test-id*="thought" i]',
      'message-actions',
      '.message-actions',
      '.response-container-footer',
      '.response-container-header',
      '.code-block-decoration',
      '.code-block-header',
      '.buttons-container',
      '.action-buttons',
      'sources-carousel',
      'sources-list',
      'source-footnote',
      '[data-turn-source-index]',
      'source-inline-chips',
      'source-inline-chip',
      '.citation-marker',
      'sup.citation',
      'button',
      'mat-icon',
      'script',
      'style',
      'svg',
    ];
    for (const sel of junkSelectors) {
      try {
        clone.querySelectorAll(sel).forEach((n) => n.remove());
      } catch {}
    }

    const blockTags = new Set([
      'P',
      'DIV',
      'LI',
      'UL',
      'OL',
      'PRE',
      'CODE-BLOCK',
      'BLOCKQUOTE',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'TR',
      'HR',
      'SECTION',
      'ARTICLE',
      'MESSAGE-CONTENT',
    ]);

    const pieces = [];
    function walk(node) {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        pieces.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName ? node.tagName.toUpperCase() : '';
      if (tag === 'BR') {
        pieces.push('\n');
        return;
      }
      const isBlock = blockTags.has(tag);
      if (isBlock && pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
        pieces.push('\n');
      }
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        walk(children[i]);
      }
      if (isBlock && pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
        pieces.push('\n');
      }
    }

    walk(clone);

    return pieces
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(
        /(?:^|\n)[⠀\s]*(?:[-—*]+\s*\n)?[⠀\s]*(?:¡?Metadata\s+completada!?|Metadata\s+complete[d!]?|Una\s+vez\s+publicado\s+el\s+video|Once\s+the\s+video\s+is\s+published|entramos\s+en\s+la\s+Etapa\s+12|Etapa\s+12\s*\(?Post-Producci[oó]n|Stage\s+12\s*\(?Post-Production|A\s+medida\s+que\s+tu\s+audiencia\s+comente)[\s\S]*$/i,
        ''
      )
      .replace(/[⠀\s]+$/g, '')
      .trim();
  }

  function extractCleanResponseFromElement(el) {
    if (!el) return { text: '', images: [] };

    // Extract ALL message-content blocks outside model-thoughts so multi-block / code-block responses are never truncated
    const msgContents = Array.from(
      el.querySelectorAll('message-content, .model-response-text')
    ).filter(
      (node, idx, arr) =>
        !node.closest('model-thoughts, .thoughts-container, [data-test-id*="thought" i]') &&
        !arr.some((other) => other !== node && other.contains(node))
    );

    let text = '';
    if (msgContents.length > 0) {
      text = msgContents
        .map((mc) => cleanDomFragmentToText(mc))
        .filter(Boolean)
        .join('\n\n')
        .trim();
    }
    if (!text) {
      text = cleanDomFragmentToText(el);
    }

    // Extract any generated images inside this response (strictly excluding user attachments, spinners, and icons)
    const imgs = Array.from(el.querySelectorAll('img'))
      .filter((img) => {
        if (img.closest('user-query, model-thoughts, .thoughts-container')) return false;
        if (img.classList && img.classList.contains('gem-attachment-style-img')) return false;
        const src = img.src || '';
        if (
          !src ||
          src.includes(' avatar') ||
          src.includes('gstatic.com/lamda') ||
          src.includes('fonts.gstatic.com') ||
          src.startsWith('data:image/svg')
        ) {
          return false;
        }
        // Force eager decoding so background/unfocused tabs load naturalWidth immediately
        if (img.loading === 'lazy') {
          try {
            img.loading = 'eager';
          } catch {}
        }
        const inGenContainer = Boolean(
          img.closest(
            'generated-image, single-image, [class*="generated-image" i], .image-container, [data-test-id*="image" i]'
          )
        );
        if (!img.complete) return false;
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        return inGenContainer ? w >= 180 && h >= 120 : w >= 240 && h >= 160;
      })
      .map((img) => img.src);

    return { text, images: imgs };
  }

  function hasPendingImageGenerationInResponse(el) {
    if (!el) return false;
    const incompleteImgs = Array.from(el.querySelectorAll('img')).some((img) => {
      if (img.closest('user-query, model-thoughts')) return false;
      const src = img.src || '';
      if (src.includes('gstatic.com/lamda') || src.includes('fonts.gstatic.com')) return false;
      return !img.complete || (img.closest('generated-image, single-image') && (img.naturalWidth || 0) < 120);
    });
    if (incompleteImgs) return true;
    const genContainers = Array.from(
      el.querySelectorAll(
        'generated-image, single-image, [class*="generated-image" i], [class*="image-generation" i], mat-progress-spinner, mat-spinner, [role="progressbar"], [class*="shimmer" i], [class*="skeleton" i]'
      )
    ).filter((n) => !n.closest('model-thoughts, user-query') && n.offsetParent !== null);
    if (genContainers.length === 0) return false;
    const loadedGenImg = Array.from(el.querySelectorAll('img')).some(
      (img) =>
        !img.closest('user-query, model-thoughts') &&
        img.complete &&
        (img.naturalWidth || img.width || 0) >= 180
    );
    return !loadedGenImg;
  }

  // The <img> Gemini shows is a re-compressed copy (blob) of the generated image. The page loaded it from a
  // googleusercontent "gg-dl" address that is still listed in the page's resource timings; the same address
  // ending in "=d-I" returns the stored original (same pixels, about 4x less compression). Each hop answers
  // with the next address as plain text until the image itself arrives. Returns '' when it cannot be found.
  async function fetchGeminiOriginalImageDataUrl(blobSrc) {
    try {
      const domImg = Array.from(document.querySelectorAll('img')).find((i) => i.src === blobSrc);
      const domRatio =
        domImg && domImg.naturalWidth && domImg.naturalHeight ? domImg.naturalWidth / domImg.naturalHeight : 0;
      const seen = new Set();
      const candidates = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .filter((n) => /^https:\/\/[^/]*googleusercontent\.com\/gg-dl\/[^?]+=s\d+/.test(n))
        .reverse()
        .filter((n) => {
          const key = n.replace(/=s\d+[^?]*.*$/, '');
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 4);
      for (const entryUrl of candidates) {
        try {
          let u = entryUrl.replace(/=s\d+[^?]*/, '=d-I');
          let blob = null;
          for (let hop = 0; hop < 5; hop++) {
            const r = await fetch(u, { credentials: 'include' });
            if (!r.ok) break;
            if (/^image\//i.test(r.headers.get('content-type') || '')) {
              blob = await r.blob();
              break;
            }
            const next = (await r.text()).trim();
            if (!/^https:\/\//.test(next)) break;
            u = next;
          }
          if (!blob || blob.size < 20000) continue;
          // Several images can live in one chat: only the one with the same shape as the wanted <img> counts
          const bm = await createImageBitmap(blob);
          const ratio = bm.width / bm.height;
          const bigEnough = !domImg || bm.width >= domImg.naturalWidth;
          if (bm.close) bm.close();
          if (!bigEnough || (domRatio && Math.abs(ratio - domRatio) / domRatio > 0.02)) continue;
          const dataUrl = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
          });
          if (dataUrl) return dataUrl;
        } catch {}
      }
    } catch {}
    return '';
  }

  async function convertGeminiImageUrlToDataUrl(src) {
    const raw = String(src || '').trim();
    if (!raw) return '';
    if (raw.startsWith('data:image/')) return raw;

    if (raw.startsWith('blob:')) {
      const original = await fetchGeminiOriginalImageDataUrl(raw);
      if (original) return original;
      try {
        const resp = await fetch(raw);
        if (resp.ok) {
          const blob = await resp.blob();
          const dataUrl = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
          });
          if (dataUrl) return dataUrl;
        }
      } catch {}
    }

    if (/^https?:\/\//i.test(raw)) {
      try {
        const bgRes = await chrome.runtime.sendMessage({
          type: 'FETCH_IMAGE_BASE64',
          url: raw,
        });
        if (bgRes && bgRes.ok && bgRes.dataUrl) {
          return bgRes.dataUrl;
        }
      } catch {}
    }

    // Canvas fallback if an already-loaded DOM <img> matches this src with CORS clean pixels
    try {
      const domImg = Array.from(document.querySelectorAll('img')).find(
        (im) => (im.currentSrc === raw || im.src === raw) && im.complete && im.naturalWidth >= 180
      );
      if (domImg) {
        const cv = document.createElement('canvas');
        cv.width = domImg.naturalWidth;
        cv.height = domImg.naturalHeight;
        const ctx = cv.getContext('2d');
        if (ctx) {
          ctx.drawImage(domImg, 0, 0);
          const canvasDataUrl = cv.toDataURL('image/png');
          if (canvasDataUrl && canvasDataUrl.startsWith('data:image/')) return canvasDataUrl;
        }
      }
    } catch {}

    return raw;
  }

  function hasResponseFooterActionBar(el) {
    if (!el) return false;
    return Boolean(
      el.querySelector(
        'message-actions, .message-actions, button[aria-label*="Copiar" i], button[aria-label*="Copy" i], mat-icon[fonticon*="thumb_up" i], mat-icon[data-mat-icon-name*="thumb_up" i], mat-icon[fonticon*="content_copy" i], mat-icon[data-mat-icon-name*="content_copy" i]'
      )
    );
  }

  function isStageResponseSemanticallyComplete(stageNum, text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const num = Number(stageNum) || 0;
    const hashtags = clean.match(/#[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+/g) || [];
    const hasSlogan = /Cada historia deja una huella|Every story leaves a trace/i.test(clean);
    const hasAiNote = /inteligencia artificial generativa|incongruencias o errores visuales|generative artificial intelligence|visual inconsistencies/i.test(clean);

    if (num === 111 || num === 11) {
      const hasChapters =
        /(?:Cap[ií]tulos|Chapters)\s*:/i.test(clean) || (clean.match(/\b\d{2}:\d{2}\b/g) || []).length >= 3;
      const hasEnding = hashtags.length >= 3 || (hasSlogan && hashtags.length >= 1);
      return clean.length >= 1200 && hasChapters && hasEnding;
    }
    if (num === 112) {
      const hasEnding = hashtags.length >= 3 || (hasSlogan && hashtags.length >= 1) || (hasAiNote && hasSlogan);
      return clean.length >= 1000 && hasEnding;
    }
    return true;
  }

  function getPrecedingUserPromptForResponse(responseEl) {
    if (!responseEl) return '';
    try {
      // 1. Check parent turn container (.conversation-container, .chat-turn, etc.)
      let cur = responseEl;
      for (let depth = 0; depth < 4 && cur; depth++) {
        let prev = cur.previousElementSibling;
        while (prev) {
          if (
            prev.tagName &&
            (prev.tagName.toLowerCase() === 'user-query' ||
              prev.matches?.('[data-message-author-role="user"], .user-query-container'))
          ) {
            return (prev.innerText || prev.textContent || '').trim();
          }
          const nestedUser = prev.querySelector?.(
            'user-query, [data-message-author-role="user"], .query-text, .user-query-text'
          );
          if (nestedUser) {
            return (nestedUser.innerText || nestedUser.textContent || '').trim();
          }
          prev = prev.previousElementSibling;
        }
        const parentUser = cur.parentElement?.querySelector?.(
          'user-query, [data-message-author-role="user"], .query-text, .user-query-text'
        );
        if (parentUser && !responseEl.contains(parentUser)) {
          return (parentUser.innerText || parentUser.textContent || '').trim();
        }
        cur = cur.parentElement;
      }
    } catch {}
    return '';
  }

  function scanAllStage11ResponsesFromChat() {
    const responses = getModelResponseElements();
    const bundle = {
      youtube: '',
      facebook: '',
      pinnedComment: '',
      youtubeTags: '',
    };

    // The answer Gemini is still writing is not a result yet: while it thinks, it only holds the title of its
    // current thought plus "Gemini said" (that once got saved as the pinned comment).
    const answerInProgressEl = isGeminiStillGenerating() ? responses[responses.length - 1] : null;
    for (const el of responses) {
      if (el === answerInProgressEl) continue;
      const { text } = extractCleanResponseFromElement(el);
      const clean = String(text || '').trim();
      if (!clean || clean.length < 35) continue;
      if (clean.length < 400 && /(?:^|\n)\s*(?:gemini said|gemini dijo|dijo gemini)[.…:]*\s*$/i.test(clean)) continue;
      if (/^(?:Act[uú]a como (?:estratega|especialista)|Act as (?:Chief Publishing|Publishing Strategist|Community & Retention|YouTube SEO|Editorial Director)|\[STAGE_11[1-5]_)/i.test(clean)) continue;

      const userPrompt = getPrecedingUserPromptForResponse(el);
      if (userPrompt) {
        if (
          /\[STAGE_115_YOUTUBE_5_TITLES\]|5\s+OPCIONES\s+DE\s+T[IÍ]TULOS|5\s+VIDEO\s+TITLE\s+options|director\s+editorial\s+y\s+estratega\s+de\s+alto\s+CTR|Editorial\s+Director\s+and\s+High-CTR\s+Strategist/i.test(
            userPrompt
          )
        ) {
          bundle.titles = clean;
          continue;
        }
        if (
          /\[STAGE_113_PINNED_COMMENT\]|COMENTARIO\s+FIJADO\s+DEL\s+VIDEO|VIDEO\s+PINNED\s+COMMENT/i.test(
            userPrompt
          ) &&
          clean.length <= 2000
        ) {
          bundle.pinnedComment = clean
            .replace(/^(?:Comentario\s+Fijado(?:\s+del\s+Video)?|Pinned\s+Comment(?:\s+for\s+Video)?)\s*:\s*/i, '')
            .trim();
          continue;
        }
        if (
          /\[STAGE_114_SEO_TAGS\]|TAGS\s+SEO\s+DE\s+YOUTUBE|YOUTUBE\s+SEO\s+TAGS/i.test(userPrompt) &&
          clean.length <= 1200
        ) {
          bundle.youtubeTags = clean
            .replace(/^(?:Tags(?:\s+de\s+YouTube|\s+SEO)?|YouTube\s+(?:SEO\s+)?Tags|SEO\s+Tags)\s*:\s*/i, '')
            .trim();
          continue;
        }
        if (
          (/\[STAGE_111_YOUTUBE_METADATA\]/i.test(userPrompt) ||
            /METADATA\s+DE\s+PUBLICACI[OÓ]N\s+PARA\s+YOUTUBE/i.test(userPrompt) ||
            /YOUTUBE\s+PUBLISHING\s+METADATA/i.test(userPrompt) ||
            /(?:Plataforma|Platform):\s*YOUTUBE/i.test(userPrompt)) &&
          clean.length >= 400
        ) {
          bundle.youtube = clean;
          continue;
        }
        if (
          (/\[STAGE_112_FACEBOOK_METADATA\]/i.test(userPrompt) ||
            /METADATA\s+DE\s+PUBLICACI[OÓ]N\s+PARA\s+FACEBOOK/i.test(userPrompt) ||
            /FACEBOOK\s+PUBLISHING\s+METADATA/i.test(userPrompt) ||
            /(?:Plataforma|Platform):\s*FACEBOOK/i.test(userPrompt)) &&
          clean.length >= 400
        ) {
          bundle.facebook = clean;
          continue;
        }
        // The preceding prompt belongs to another stage (script, clips, Clip 1 text, music…): never guess.
        continue;
      }

      const hasChapters =
        /(?:Cap[ií]tulos|Chapters)\s*:/i.test(clean) || (clean.match(/\b\d{2}:\d{2}\s*[-–—:]/g) || []).length >= 3;
      const hashtags = clean.match(/#[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+/g) || [];
      const hasSlogan = /Cada historia deja una huella|Every story leaves a trace/i.test(clean);
      const hasAiNote = /inteligencia artificial generativa|incongruencias o errores visuales|generative artificial intelligence|visual inconsistencies/i.test(clean);
      const commaParts = clean
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const avgCommaPartLen =
        commaParts.length > 0
          ? commaParts.reduce((acc, p) => acc + p.length, 0) / commaParts.length
          : 999;
      const isCommaTagList =
        commaParts.length >= 8 &&
        avgCommaPartLen <= 38 &&
        !clean.includes('¿') &&
        !clean.includes('?') &&
        clean.length <= 1000;

      // Stage 6/7 production prompts also carry many MM:SS ranges: never treat them as metadata
      if (/\b(?:Image|Clip|Inicial)\s*\d+\s*[:(]|fix the name|\[Model:/i.test(clean)) continue;
      if (hasChapters && clean.length >= 500 && hashtags.length >= 3) {
        if (!bundle.youtube || clean.length >= bundle.youtube.length - 100 || hashtags.length >= 3) {
          bundle.youtube = clean;
        }
      } else if (
        !hasChapters &&
        clean.length >= 500 &&
        (hasSlogan || hasAiNote || hashtags.length >= 3)
      ) {
        if (!bundle.facebook || clean.length >= bundle.facebook.length - 100 || hashtags.length >= 3) {
          bundle.facebook = clean;
        }
      } else if (!hasChapters && !hasSlogan && !hasAiNote && hashtags.length < 3 && isCommaTagList) {
        bundle.youtubeTags = clean
          .replace(/^(?:Tags(?:\s+de\s+YouTube|\s+SEO)?|YouTube\s+(?:SEO\s+)?Tags|SEO\s+Tags)\s*:\s*/i, '')
          .trim();
      }
      // Pinned comment is never guessed from untagged turns (it matched Clip 1 hooks and titles).
    }

    return bundle;
  }

  function extractLatestGeminiResponse() {
    const responses = getModelResponseElements();
    if (responses.length === 0) return { text: '', images: [], element: null };
    const lastEl = responses[responses.length - 1];
    const extracted = extractCleanResponseFromElement(lastEl);
    return { ...extracted, element: lastEl };
  }

  // The injection paths (paste event, insertText, MAIN-world Quill) can each add the prompt again when
  // Gemini is slow to enable Send, which happens with long prompts: the message then goes out with the
  // prompt written twice and Gemini answers with a blank response. Right before sending, a prompt found
  // two or more times in the box is put back exactly once.
  function collapseDuplicatedPrompt(inputEl, text, keepNewlines = false) {
    try {
      if (!inputEl || inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') return false;
      const normalizedText = String(text || '').replace(/\r\n/g, '\n').trim();
      const single = normalizedText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join('   |   ');
      const expectedLen = (keepNewlines ? normalizedText : single).length;
      if (expectedLen < 200) return false;
      const cur = (inputEl.innerText || inputEl.textContent || '').trim();
      if (cur.length < expectedLen * 1.5) return false;
      const squash = (s) => String(s || '').replace(/\s+/g, ' ');
      const probe = squash(single.slice(0, 60));
      if (squash(cur).split(probe).length - 1 < 2) return false;
      inputEl.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      selection.removeAllRanges();
      selection.addRange(range);
      let inserted = false;
      try {
        document.execCommand('delete', false);
        inserted = document.execCommand('insertText', false, single);
      } catch {}
      const after = (inputEl.innerText || inputEl.textContent || '').trim();
      if (!inserted || after.length > expectedLen * 1.5 || after.length < expectedLen * 0.5) {
        let p = inputEl.querySelector('p');
        if (!p) {
          p = document.createElement('p');
          inputEl.appendChild(p);
        }
        p.textContent = single;
        Array.from(inputEl.querySelectorAll('p')).forEach((node, idx) => {
          if (idx > 0) node.remove();
        });
        inputEl.dispatchEvent(
          new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: single })
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  function setInputText(inputEl, text, keepNewlines = false) {
    inputEl.focus();

    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      if (nativeSetter) {
        nativeSetter.call(inputEl, text);
      } else {
        inputEl.value = text;
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // Contenteditable (Quill / Rich-Textarea in Gemini)
    // IMPORTANT: Never pass multi-line strings with '\n' into document.execCommand('insertText')
    // and DO NOT wipe inputEl.innerHTML = '' first (which breaks Quill's internal Scroll blot on subsequent orders).
    const normalizedText = String(text || '').replace(/\r\n/g, '\n').trim();
    const singleLineSafeText = normalizedText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('   |   ');
    const pastePayloadText = keepNewlines ? normalizedText : singleLineSafeText;
    const minExpectedLength = Math.max(10, Math.floor(pastePayloadText.length * 0.75));

    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      selection.removeAllRanges();
      selection.addRange(range);

      // 1. Try ClipboardEvent('paste') first (works through Quill's Clipboard module even in background tabs)
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', pastePayloadText);
        inputEl.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: dt,
          })
        );
      } catch {}

      // 2. Check if paste populated the editor; if not, use execCommand('insertText')
      let afterText = (inputEl.innerText || inputEl.textContent || '').trim();
      if (afterText.length < minExpectedLength) {
        const fallbackRange = document.createRange();
        fallbackRange.selectNodeContents(inputEl);
        selection.removeAllRanges();
        selection.addRange(fallbackRange);
        try {
          document.execCommand('delete', false);
        } catch {}
        try {
          document.execCommand('insertText', false, singleLineSafeText);
        } catch {}
      }

      // 3. If still not populated (e.g. background tab blocked execCommand), reuse existing <p> without destroying Quill root
      afterText = (inputEl.innerText || inputEl.textContent || '').trim();
      if (afterText.length < minExpectedLength) {
        let p = inputEl.querySelector('p');
        if (!p) {
          p = document.createElement('p');
          inputEl.appendChild(p);
        }
        p.textContent = singleLineSafeText;
        Array.from(inputEl.querySelectorAll('p')).forEach((node, idx) => {
          if (idx > 0) node.remove();
        });
      }

      inputEl.classList.remove('ql-blank');
    } catch {
      inputEl.textContent = singleLineSafeText;
    }

    const richHost = inputEl.closest('rich-textarea');
    for (const target of [inputEl, richHost].filter(Boolean)) {
      target.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: 'insertText',
          data: singleLineSafeText,
        })
      );
      target.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: 'insertText',
          data: singleLineSafeText,
        })
      );
      target.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  const sleep = (ms) => {
    const waitMs = Math.max(0, Number(ms) || 0);
    if (document.visibilityState === 'hidden' && typeof chrome !== 'undefined' && chrome?.runtime?.sendMessage) {
      return chrome.runtime
        .sendMessage({ type: 'HUELLAS_UNTHROTTLED_SLEEP', ms: waitMs })
        .then(() => undefined)
        .catch(() => new Promise((resolve) => setTimeout(resolve, waitMs)));
    }
    return new Promise((resolve) => setTimeout(resolve, waitMs));
  };

  function findDeepResearchStartPlanButton() {
    const allButtons = Array.from(
      document.querySelectorAll('button, [role="button"], a.mat-mdc-button-base')
    );
    const startPlanRegex =
      /\b(iniciar\s+investigaci[oó]n|empezar\s+a\s+investigar|comenzar\s+investigaci[oó]n|start\s+research|begin\s+research|confirmar\s+plan|confirm\s+plan)\b/i;

    for (const btn of allButtons) {
      if (!btn || btn.disabled || btn.offsetParent === null) continue;
      const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = (btn.getAttribute('aria-label') || '').trim();
      const testId = (btn.getAttribute('data-test-id') || '').trim();
      if (
        startPlanRegex.test(text) ||
        startPlanRegex.test(aria) ||
        /start-research|confirm-research/i.test(testId)
      ) {
        return btn;
      }
    }
    return null;
  }

  function isDeepResearchActivelyBrowsing() {
    const progressCandidates = document.querySelectorAll(
      'deep-research-progress, [class*="deep-research" i], [class*="research-progress" i], mat-progress-bar, mat-spinner'
    );
    for (const el of Array.from(progressCandidates)) {
      if (el && el.offsetParent !== null) {
        const txt = (el.innerText || el.textContent || '').toLowerCase();
        if (
          txt.includes('analizando') ||
          txt.includes('buscando') ||
          txt.includes('investigando') ||
          txt.includes('researching') ||
          txt.includes('browsing') ||
          txt.includes('sitios web') ||
          txt.includes('websites')
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async function configureGeminiModelAndDeepResearch(
    enableHighModel,
    enableDeepResearch,
    enableArgonLow,
    enableCreateImage = false,
    aspectRatio = '',
    enableQuickAnswers = false,
    targetModelName = '',
    extraTools = {}
  ) {
    const wantCreateVideo = Boolean(extraTools && extraTools.enableCreateVideo);
    const wantQuickAnswers = Boolean(enableQuickAnswers);
    // Every order runs on Helium + Thinking level High (user decision 12/20/2026, Video 36 production test),
    // with Neon only if explicitly passed as targetModelName === 'NEON' (e.g. diagnostic probe).
    const wantNeonModel = true;
    const modelKey = /^NEON$/i.test(String(targetModelName || '').trim()) ? 'neon' : 'helium';
    const modelLabel = modelKey === 'helium' ? 'Helium' : 'Neon';
    const modelRe = modelKey === 'helium' ? /\bhelium\b/i : /\bneon\b/i;
    const otherModelsRe =
      modelKey === 'helium' ? /\b(carbon|neon|hydrogen|argon)\b/i : /\b(carbon|helium|hydrogen|argon)\b/i;
    const explicitLevel = String((extraTools && extraTools.thinkingLevel) || '').trim().toUpperCase();
    const wantMedium = !wantQuickAnswers && explicitLevel === 'MEDIUM';
    const wantHigh =
      !wantQuickAnswers &&
      !wantMedium &&
      (explicitLevel ? explicitLevel === 'HIGH' : Boolean(enableHighModel) && !Boolean(enableArgonLow));
    const targetLevel = wantQuickAnswers ? 'QUICK_ANSWERS' : wantHigh ? 'HIGH' : wantMedium ? 'MEDIUM' : 'LOW';

    const triggerHoverAndClick = (el, alsoClick = true) => {
      if (!el) return;
      try {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
        el.dispatchEvent(new PointerEvent('pointerover', opts));
        el.dispatchEvent(new PointerEvent('pointerenter', opts));
        el.dispatchEvent(new MouseEvent('mouseover', opts));
        el.dispatchEvent(new MouseEvent('mouseenter', opts));
        el.dispatchEvent(new PointerEvent('pointermove', opts));
        el.dispatchEvent(new MouseEvent('mousemove', opts));
        if (alsoClick) {
          el.dispatchEvent(new PointerEvent('pointerdown', opts));
          el.dispatchEvent(new MouseEvent('mousedown', opts));
          el.dispatchEvent(new PointerEvent('pointerup', opts));
          el.dispatchEvent(new MouseEvent('mouseup', opts));
          el.click();
        }
      } catch {
        try {
          if (alsoClick) el.click();
        } catch {}
      }
    };

    const closeAnyOpenOverlayMenus = async () => {
      const openGemTriggers = Array.from(
        document.querySelectorAll(
          '[data-test-id="bard-mode-menu-button"][aria-expanded="true"], button.input-area-switch[aria-expanded="true"], [gemmenutrigger][aria-expanded="true"]'
        )
      );
      if (openGemTriggers.length > 0) {
        openGemTriggers.forEach((btn) => {
          try {
            btn.click();
          } catch {}
        });
        await sleep(140);
      }
      const backdrops = Array.from(
        document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')
      );
      if (backdrops.length > 0) {
        backdrops.forEach((b) => {
          try {
            b.click();
          } catch {}
        });
        await sleep(140);
      }
      const openMenus = Array.from(
        document.querySelectorAll(
          '.cdk-overlay-container [role="menu"], .mat-mdc-menu-panel, .cdk-overlay-popover [role="menu"], .cdk-overlay-popover gem-menu'
        )
      ).filter((el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      });
      if (openMenus.length > 0) {
        const escTarget = document.activeElement || document.body || document;
        escTarget.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
        );
        await sleep(160);
        // Narrow header popover (<gem-button>) ignores synthetic Escape and has no backdrop/aria-expanded:
        // click outside on document.body first (keeps Angular gemMenuTrigger in sync), then toggle button if still open.
        const isModePopoverVisible = () =>
          Array.from(
            document.querySelectorAll('.cdk-overlay-popover gem-menu[data-test-id="gem-mode-menu"], .cdk-overlay-popover gem-menu')
          ).some(isGeminiModelPickerMenuEl);
        if (isModePopoverVisible()) {
          try {
            document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          } catch {}
          await sleep(160);
        }
        if (isModePopoverVisible()) {
          const host = document.querySelector('[data-test-id="bard-mode-menu-button"]');
          const btn = host && (host.matches('button') ? host : host.querySelector('button') || host);
          if (btn) {
            try {
              btn.click();
            } catch {}
            await sleep(160);
          }
        }
      }
    };

    const getVisibleMenuItems = () =>
      Array.from(
        document.querySelectorAll(
          '.cdk-overlay-popover gem-menu-item, .cdk-overlay-popover [role="menuitemradio"], .cdk-overlay-popover [role="menuitem"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container .mat-mdc-menu-item, .cdk-overlay-container button, gem-menu-item, [role="menuitem"], [role="option"], [role="menuitemradio"], .mat-mdc-menu-item, button.bard-mode-list-button'
        )
      ).filter((el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      });

    // Find the bottom-right model switcher pill button ("Carbon ^" / "Argon ^" / "3.8 Flash" / "3.5 Flash-Lite")
    const findModelSwitcherBtn = () => {
      const inputEl = findPromptInput();
      const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
      const composerRoot =
        (inputEl &&
          inputEl.closest('input-area-v2, .input-area-container, .input-area, .text-input-field, form')) ||
        document;
      const switcherSelectors = [
        '[data-test-id="bard-mode-menu-button"]',
        'button.input-area-switch',
        'button[aria-label*="mode picker" i]',
        'button[aria-label*="selector de modo" i]',
        'button[aria-label*="currently " i]',
        'button[aria-label*="actualmente " i]',
      ];
      for (const scope of [composerRoot, document]) {
        for (const sel of switcherSelectors) {
          const el = scope.querySelector(sel);
          if (el && el.offsetParent !== null && !el.closest('bard-sidenav, side-navigation')) {
            const inner = el.matches('button') ? null : el.querySelector('button');
            return inner && inner.offsetParent !== null ? inner : el;
          }
        }
      }
      // Fallback: find the pill button near the prompt bar whose text is "Carbon", "4 Carbon", "Argon", "3.8 Flash", etc.
      const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
        (el) =>
          el &&
          el.offsetParent !== null &&
          !el.closest('.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation, header, bard-mode-switcher')
      );
      if (inputRect) {
        const nearMatch = allBtns.find((el) => {
          const r = el.getBoundingClientRect();
          if (r.bottom < inputRect.top - 70 || r.top > inputRect.bottom + 95 || r.left < inputRect.left + 40) {
            return false;
          }
          const t = `${el.getAttribute('aria-label') || ''} ${el.innerText || el.textContent || ''}`
            .replace(/\s+/g, ' ')
            .trim();
          return /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|carbon|argon|flash|pro|high|low|medium|mode|modo|thinking)\b/i.test(
            t
          );
        });
        if (nearMatch) return nearMatch;
      }
      return (
        allBtns.find((el) => {
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return /^(?:quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido)$|^(?:4\s*)?(?:carbon|argon)(?:\s*(?:high|medium|low))?$|^3\.\d+\s*(?:pro|flash(?:-lite)?)$/i.test(
            t
          );
        }) || document.querySelector('bard-mode-switcher button')
      );
    };

    // Find the bottom-left "+" button (left of "Ask Gemini") that opens Upload files / Create image / ... More tools >
    const findPlusToolsMenuBtn = () => {
      const inputEl = findPromptInput();
      const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
      const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
        (el) => el && el.offsetParent !== null && !el.closest('.cdk-overlay-container')
      );

      // 1. Check buttons physically located on the left side of the prompt input bar
      if (inputRect) {
        const leftPromptBtns = allBtns
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const verticallyAligned =
              r.bottom >= inputRect.top - 60 && r.top <= inputRect.bottom + 80;
            const onLeftSide = r.left <= inputRect.left + 90;
            return verticallyAligned && onLeftSide && r.width >= 20 && r.width <= 90;
          })
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

        const plusCandidate =
          leftPromptBtns.find((el) => {
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const tip = (el.getAttribute('mattooltip') || el.getAttribute('title') || '').toLowerCase();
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
          }) || leftPromptBtns[0];

        if (plusCandidate) return plusCandidate;
      }

      // 2. Fallback by aria-label / icon name
      return (
        allBtns.find((el) => {
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          return (
            aria.includes('add files') ||
            aria.includes('upload') ||
            aria.includes('more tools') ||
            aria.includes('add to prompt')
          );
        }) || null
      );
    };

    // STEP A: Select target model ("Quick answers" OR "4 Carbon" + "Thinking level")
    const isQuickAnswersMenuItem = (el, preferExactOnly = false) => {
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const val = (el.getAttribute('value') || el.getAttribute('data-test-id') || '').trim().toLowerCase();
      if (
        val === 'low' ||
        val === 'medium' ||
        val === 'high' ||
        /^(?:[✓✔]\s*)?(?:low|bajo|medium|medio|high|alto)\b/i.test(txt) ||
        /\b(thinking\s*level|nivel\s*de\s*pensamiento|carbon|argon|most\s+complex\s+work|extra\s+thorough)\b/i.test(txt)
      ) {
        return false;
      }
      if (/\bquick\s*answers?\b|\brespuestas?\s*r[aá]pidas?\b/i.test(txt) || /quick[_-]?answers?/i.test(val)) {
        return true;
      }
      if (preferExactOnly) return false;
      return (
        !/(?:fast|quick)\s+and\s+efficient|\bpro\b/i.test(txt) &&
        (/\b(?:\d+(?:\.\d+)?\s*)?flash(?:-lite)?\b/i.test(txt) ||
          /^(?:[✓✔]\s*)?(?:fast|r[aá]pido)\b/i.test(txt) ||
          /^(?:fast|flash(?:_lite)?)$/.test(val))
      );
    };

    const ensureArgon4AndThinkingLevel = async () => {
      await closeAnyOpenOverlayMenus();

      const switcherBtn = findModelSwitcherBtn();
      if (!switcherBtn) return false;

      const ariaLabel = (switcherBtn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const innerLabel = (switcherBtn.innerText || switcherBtn.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      const currentLabel = `${ariaLabel} ${innerLabel}`.trim();
      if (wantQuickAnswers) {
        if (
          /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|flash)\b/i.test(currentLabel) &&
          !/\b(carbon|argon|pro|high|alto|medium|medio|low|bajo)\b/i.test(currentLabel)
        ) {
          return true;
        }
        triggerHoverAndClick(switcherBtn, true);
        await sleep(340);
        const qaItems = getVisibleMenuItems();
        const qaOpt =
          qaItems.find((el) => isQuickAnswersMenuItem(el, true)) ||
          qaItems.find((el) => isQuickAnswersMenuItem(el, false));
        if (qaOpt) {
          triggerHoverAndClick(qaOpt, true);
          await sleep(300);
          await closeAnyOpenOverlayMenus();
          return true;
        }
        await closeAnyOpenOverlayMenus();
        return false;
      }
      if (
        wantHigh
          ? /\bcarbon\b[^,]*\bhigh\b/i.test(currentLabel)
          : /\bcarbon\b[^,]*\blow\b/i.test(currentLabel)
      ) {
        return true;
      }
      const isCurrentlyCarbon =
        /\bcarbon\b/i.test(currentLabel) && !/\bargon|pro|flash|quick\s*answers?\b/i.test(currentLabel);

      // 1. Open the model switcher menu ("Carbon ^")
      triggerHoverAndClick(switcherBtn, true);
      await sleep(340);

      let menuItems = getVisibleMenuItems();

      // 2. If not currently on "4 Carbon", click "4 Carbon" ("Most complex work") first (fallback to "4 Argon" only if Carbon absent)
      if (!isCurrentlyCarbon) {
        const carbon4Item =
          menuItems.find((el) => {
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /\b4\s*carbon\b/i.test(txt) || (/carbon/i.test(txt) && /most\s+complex\s+work/i.test(txt));
          }) ||
          menuItems.find((el) => {
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /\bcarbon\b/i.test(txt) && !/thinking\s*level/i.test(txt);
          }) ||
          menuItems.find((el) => {
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /\b4\s*argon\b/i.test(txt) || (/\bargon\b/i.test(txt) && !/thinking\s*level/i.test(txt));
          });

        if (carbon4Item) {
          triggerHoverAndClick(carbon4Item, true);
          await sleep(360);
        }

        // Re-check if clicking "4 Carbon" closed the menu; if so, re-open switcher so we can select Thinking level
        menuItems = getVisibleMenuItems();
        const hasThinkingLevelVisible = menuItems.some((el) =>
          /thinking\s*level|nivel\s*de\s*pensamiento|extra\s+thorough|(?:fast|quick)\s+and\s+efficient/i.test(
            (el.innerText || el.textContent || '').replace(/\s+/g, ' ')
          )
        );
        if (!hasThinkingLevelVisible) {
          const freshSwitcherBtn = findModelSwitcherBtn() || switcherBtn;
          triggerHoverAndClick(freshSwitcherBtn, true);
          await sleep(360);
          menuItems = getVisibleMenuItems();
        }
      }

      // 3. Select target Thinking level ("Low" for app, "High" for MODO DUO/TRIO)
      const findTargetOption = (items) =>
        wantHigh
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

      let targetLevelOption = findTargetOption(menuItems);
      if (!targetLevelOption) {
        const thinkingLevelMenuItem = menuItems.find((el) => {
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return /thinking\s*level|nivel\s*de\s*pensamiento/i.test(txt);
        });
        if (thinkingLevelMenuItem) {
          triggerHoverAndClick(thinkingLevelMenuItem, false);
          await sleep(220);
          targetLevelOption = findTargetOption(getVisibleMenuItems());
          if (!targetLevelOption) {
            triggerHoverAndClick(thinkingLevelMenuItem, true);
            await sleep(300);
            targetLevelOption = findTargetOption(getVisibleMenuItems());
          }
        }
      }

      if (targetLevelOption) {
        triggerHoverAndClick(targetLevelOption, true);
        await sleep(280);
      }

      await closeAnyOpenOverlayMenus();
      return Boolean(targetLevelOption || isCurrentlyCarbon);
    };

    // STEP B: Activate or Deactivate "Deep research" via "+" button -> "... More tools >" -> "Deep research" (Photo 2)
    const ensureDeepResearchToggle = async () => {
      await closeAnyOpenOverlayMenus();

      // Check if Deep research is already active as a chip/button in the prompt input bar (outside overlay menus)
      const nonOverlayCandidates = Array.from(
        document.querySelectorAll(
          'mat-chip, mat-chip-option, button, [role="button"], [role="checkbox"], [role="switch"], .tool-chip'
        )
      ).filter((el) => el && el.offsetParent !== null && !el.closest('.cdk-overlay-container'));

      const activeDeepResearchChip = nonOverlayCandidates.find((el) => {
        const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const a = (el.getAttribute('aria-label') || '').trim();
        const matchesName =
          /^(?:deep\s*research|investigaci[oó]n\s+profunda)/i.test(t) ||
          /\b(deep\s*research|investigaci[oó]n\s+profunda)\b/i.test(a);
        if (!matchesName) return false;
        // If it's a chip in the input area or explicitly pressed/selected
        const isChipOrSelected =
          el.tagName.toLowerCase().includes('chip') ||
          el.getAttribute('aria-pressed') === 'true' ||
          el.getAttribute('aria-checked') === 'true' ||
          el.classList.contains('selected') ||
          el.classList.contains('active') ||
          el.classList.contains('mdc-evolution-chip--selected') ||
          el.classList.contains('mat-mdc-chip-selected') ||
          Boolean(el.querySelector('[aria-label*="remove" i], [aria-label*="close" i], mat-icon'));
        return isChipOrSelected;
      });

      if (!enableDeepResearch) {
        // Turn OFF Deep research if it is currently active in the prompt bar
        if (activeDeepResearchChip) {
          const removeBtn = activeDeepResearchChip.querySelector(
            'button, [aria-label*="remove" i], [aria-label*="close" i], [aria-label*="quitar" i], [aria-label*="eliminar" i], [matChipRemove]'
          );
          triggerHoverAndClick(removeBtn || activeDeepResearchChip, true);
          await sleep(260);
        }
        return;
      }

      // enableDeepResearch === true:
      if (activeDeepResearchChip) {
        // A button named "Deep research" exists, but it may be the start-screen SUGGESTION (not active):
        // never claim success from this loose check.
        return false;
      }

      // Open "+" menu on the left of "Ask Gemini" (Photo 2)
      const plusBtn = findPlusToolsMenuBtn();
      if (plusBtn) {
        triggerHoverAndClick(plusBtn, true);
        await sleep(340);

        let menuItems = getVisibleMenuItems();

        // Check if "Deep research" is already directly visible in the first menu
        let deepResearchItem = menuItems.find((el) => {
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return /\b(deep\s*research|investigaci[oó]n\s+profunda)\b/i.test(txt);
        });

        if (!deepResearchItem) {
          // Find "... More tools >" ("Más herramientas") and hover + click it to open the sub-menu (Canvas / Deep research / Guided Learning)
          const moreToolsItem = menuItems.find((el) => {
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return /\b(more\s+tools|m[aá]s\s+herramientas)\b/i.test(txt);
          });

          if (moreToolsItem) {
            triggerHoverAndClick(moreToolsItem, false);
            await sleep(240);
            menuItems = getVisibleMenuItems();
            deepResearchItem = menuItems.find((el) => {
              const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
              return /\b(deep\s*research|investigaci[oó]n\s+profunda)\b/i.test(txt);
            });

            // A click on an open "More tools" closes it again: click only while it reports itself collapsed
            if (!deepResearchItem && moreToolsItem.getAttribute('aria-expanded') !== 'true') {
              triggerHoverAndClick(moreToolsItem, true);
              await sleep(320);
              menuItems = getVisibleMenuItems();
              deepResearchItem = menuItems.find((el) => {
                const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                return /\b(deep\s*research|investigaci[oó]n\s+profunda)\b/i.test(txt);
              });
            }
          }
        }

        if (deepResearchItem) {
          triggerHoverAndClick(deepResearchItem, true);
          await sleep(320);
          return true;
        } else {
          await closeAnyOpenOverlayMenus();
        }
      }
      return false;
    };

    const result = {
      thinkingOk: false,
      levelOk: false,
      levelFound: false,
      levelLabel: '',
      deepResearchOk: !enableDeepResearch,
      createVideoOk: !wantCreateVideo,
      createImageOk: !enableCreateImage,
      diag: [],
    };
    try {
      // Primary: CDP hardware mouse sequence (one trusted click per target) + DOM verification in background.js
      let hwConfig = null;
      try {
        hwConfig = await chrome.runtime.sendMessage({
          type: 'GEMINI_HARDWARE_CONFIGURE_MODEL_AND_TOOLS',
          targetModel: wantNeonModel ? modelKey.toUpperCase() : wantQuickAnswers ? 'QUICK_ANSWERS' : wantHigh ? 'CARBON_HIGH' : 'CARBON_LOW',
          enableQuickAnswers: wantQuickAnswers,
          enableHighModel: wantHigh,
          enableDeepResearch: Boolean(enableDeepResearch),
          enableCreateImage: Boolean(enableCreateImage),
          enableCreateVideo: wantCreateVideo,
          videoDuration: String((extraTools && extraTools.videoDuration) || '10'),
          aspectRatio: String(aspectRatio || ''),
          enableArgonLow: !wantQuickAnswers && !wantHigh && !wantMedium,
          enableCarbonLow: !wantQuickAnswers && !wantHigh && !wantMedium,
          thinkingLevel: targetLevel,
        });
      } catch {}
      if (hwConfig) {
        result.thinkingOk = Boolean(hwConfig.thinkingOk);
        result.thinkingVerified = Boolean(hwConfig.thinkingVerified);
        result.verifiedModel = String(hwConfig.verifiedModel || '');
        result.levelOk = Boolean(hwConfig.levelOk);
        result.levelFound = Boolean(hwConfig.levelFound);
        result.levelLabel = String(hwConfig.levelLabel || '');
        result.levelBefore = String(hwConfig.levelBefore || '');
        result.levelChanged = Boolean(hwConfig.levelChanged);
        result.deepResearchOk = Boolean(hwConfig.deepResearchOk);
        result.createImageOk = Boolean(hwConfig.createImageOk);
        result.createVideoOk = wantCreateVideo ? Boolean(hwConfig.createVideoOk) : true;
        result.diag = Array.isArray(hwConfig.diag) ? hwConfig.diag : [];
        result.debuggerAttached = Boolean(hwConfig.debuggerAttached);
        try {
          console.log('[Huellas] Configuración Gemini (hardware):', hwConfig);
        } catch {}
      }

      // Model: every order runs on Neon (user decision 2026-11-25). If the background step could not leave it
      // selected, it is chosen here by clicking its row; the old fallback that put 4 Carbon back is not used.
      if (!result.thinkingOk) {
        try {
          const isAutoLabel = () => {
            const b =
              findModelSwitcherBtn() ||
              Array.from(document.querySelectorAll('button')).find(
                (el) => el.offsetParent !== null && /mode picker|selector de modo|currently |actualmente /i.test(el.getAttribute('aria-label') || '')
              );
            const rawText = b ? (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim().replace(/([a-z])([A-Z])/g, '$1 $2') : '';
            const lbl = b ? `${b.getAttribute('aria-label') || ''} ${rawText}`.trim() : '';
            return {
              btn: b,
              ok: wantNeonModel
                ? modelRe.test(lbl) && !otherModelsRe.test(lbl)
                : /\bauto(?:m[aá]tico)?\b/i.test(lbl) && !/\b(carbon|neon|helium|hydrogen|argon)\b/i.test(lbl),
            };
          };
          const isModeMenuVisibleNow = () =>
            Array.from(document.querySelectorAll('.cdk-overlay-popover gem-menu, .cdk-overlay-container [role="menu"]')).some(
              isGeminiModelPickerMenuEl
            );
          let st = isAutoLabel();
          for (let attempt = 0; attempt < 2 && !st.ok && st.btn; attempt++) {
            await closeAnyOpenOverlayMenus();
            const expAttr = st.btn.getAttribute('aria-expanded');
            if (expAttr !== 'true' && !(expAttr === null && isModeMenuVisibleNow())) st.btn.click();
            await sleep(450);
            const menuRows = Array.from(
              document.querySelectorAll('.cdk-overlay-popover gem-menu-item, .cdk-overlay-container gem-menu-item')
            ).filter((el) => el.offsetParent !== null && el.getAttribute('value') !== 'thinking_level' && !el.querySelector('gem-menu-item'));
            // The model's name is a line of its own under the description ("Everyday help / Helium / New"):
            // that line first, so a description that names another model never picks the wrong row
            const nameOnlyRe = modelKey === 'helium' ? /^helium$/i : /^neon$/i;
            const row =
              (wantNeonModel &&
                menuRows.find((el) =>
                  Array.from(el.querySelectorAll('*')).some(
                    (c) => c.children.length === 0 && nameOnlyRe.test((c.textContent || '').replace(/\s+/g, ' ').trim())
                  )
                )) ||
              menuRows.find((el) =>
                (wantNeonModel ? modelRe : /^(?:[✓✔]\s*)?auto(?:m[aá]tico)?\b/i).test(
                  (el.innerText || '').replace(/\s+/g, ' ').trim()
                )
              );
            if (row && row.getAttribute('aria-checked') !== 'true') row.click();
            await sleep(450);
            await closeAnyOpenOverlayMenus();
            st = isAutoLabel();
          }
          if (st.ok) {
            result.thinkingOk = true;
            result.thinkingVerified = true;
            result.verifiedModel = wantNeonModel ? modelLabel : 'Auto';
            result.diag.push(`Modelo ${wantNeonModel ? modelLabel : 'Auto'}: aplicado desde la página`);
          }
        } catch {}
      }
      if (false && !result.thinkingOk) {
        try {
          const fallbackModelOk = await ensureArgon4AndThinkingLevel();
          if (fallbackModelOk || !wantQuickAnswers) {
            result.thinkingOk = true;
            if (!result.verifiedModel && wantQuickAnswers && fallbackModelOk) {
              result.verifiedModel = 'Quick answers';
            }
            result.diag.push(
              wantQuickAnswers ? 'Quick answers: aplicado vía fallback DOM' : 'Thinking: aplicado vía fallback DOM'
            );
          }
        } catch {}
      }
      if (!result.deepResearchOk && enableDeepResearch && !hwConfig) {
        // Only when the background hardware step was unreachable (its own 3 routes + strict verification already ran otherwise)
        try {
          const ok = await ensureDeepResearchToggle();
          if (ok) {
            result.deepResearchOk = true;
            result.diag.push('Deep Research: aplicado vía fallback DOM');
          }
        } catch {}
      }
    } catch {}
    return result;
  }

  // The order already left but its text is still in the box: empty it so it is not sent again by accident.
  // Seen right after sending (long prompts go out as a "pasted text" chip and the text stays, once doubled) and
  // also seconds later, when a chat created from the Notebook page moves to its own /app/<id> address and Gemini
  // puts the text back (Video 33, 12/03/2026) — so the watcher calls this too. Returns the length removed.
  function clearLeftoverSentPrompt(rawPrompt, initialUserQueries, stageNumber, where) {
    try {
      const promptText = String(rawPrompt || '');
      if (promptText.length < 200) return 0;
      const sentAlready =
        isGeminiStillGenerating() ||
        document.querySelectorAll('user-query, [data-message-author-role="user"]').length >
          (Number(initialUserQueries) || 0);
      if (!sentAlready) return 0;
      const leftEl = findPromptInput();
      if (!leftEl) return 0;
      const isField = leftEl.tagName === 'TEXTAREA' || leftEl.tagName === 'INPUT';
      // A page that is not drawn (hidden tab) can give an empty innerText while the text is there
      const shownText = String((isField ? leftEl.value : leftEl.innerText) || '').trim();
      const domText = isField ? '' : String(leftEl.textContent || '').trim();
      const leftText = domText.length > shownText.length ? domText : shownText;
      if (leftText.length <= 200) return 0;
      const squashLeft = (x) => String(x || '').replace(/\s+/g, ' ').toLowerCase();
      const promptProbe = squashLeft(promptText.slice(0, 80));
      if (promptProbe.length <= 20 || !squashLeft(leftText.slice(0, 400)).includes(promptProbe.slice(0, 60))) return 0;
      leftEl.focus();
      if (isField) {
        leftEl.value = '';
      } else {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(leftEl);
        selection.removeAllRanges();
        selection.addRange(range);
        try {
          document.execCommand('delete', false);
        } catch {}
        if (String(leftEl.textContent || '').trim().length > 0) leftEl.innerHTML = '<p><br></p>';
      }
      leftEl.dispatchEvent(new Event('input', { bubbles: true }));
      chrome.runtime
        .sendMessage({
          type: 'HUELLAS_DEBUG_LOG',
          event: 'gemini:cleared-leftover-prompt',
          data: { stage: stageNumber, leftLen: leftText.length, where: where || '', path: window.location.pathname },
        })
        .catch(() => {});
      return leftText.length;
    } catch {
      return 0;
    }
  }

  // ---- Stage 8 asked in parts: what the next batch keeps of Dirección V2 (12/24/2026) ----
  // The order of the next batch is written here, and it only carried the classic catalogue: the camera of Dirección V2,
  // the portals and the camera turns were lost from the second batch on. Their clauses, and the one of the super close-ups,
  // are cut from the first order, which is whole, so their words live in one place (src/utils/shotCatalogue.ts); what is
  // left to place is counted as in src/utils/sceneQuotas.ts.

  /** The portal scenes written whole («Image NNA», «Image NNB» and «VFX NN»), with the line where each one ends. */
  function stage8PortalScenes(text) {
    const lines = String(text || '').split('\n');
    const lastLine = lines.reduce((last, l, i) => (l.trim() ? i : last), -1);
    const plates = new Set();
    const scenes = [];
    lines.forEach((l, line) => {
      const m = l.match(/^[#*\-\d.)\s]*(Image|Imagen|VFX)\s*\[?0*(\d+)([AB]?)\]?(?!\w)/i);
      if (!m) return;
      const num = parseInt(m[2], 10);
      if (m[3]) plates.add(`${num}${m[3].toUpperCase()}`);
      // The VFX line has no «fix the name»: it is whole when something comes after it, or when its last sentence ends
      else if (/^VFX$/i.test(m[1]) && plates.has(`${num}A`) && plates.has(`${num}B`) && (line < lastLine || /[.!?]["”»)*>\]\s]*$/.test(l))) {
        scenes.push({ num, line });
      }
    });
    return scenes;
  }

  /** How many degrees the camera of a Clip line goes round (90, 180 or 360), or '': cameraTurnOfText of src/utils/cameraTurns.ts, in short. */
  function stage8TurnDegrees(line) {
    const said = line
      .replace(/\bone[ -]hundred(?:[ -]and)?[ -]eighty\b/gi, '180')
      .replace(/\bthree[ -]hundred(?:[ -]and)?[ -]sixty\b/gi, '360')
      .replace(/\bninety\b/gi, '90')
      // (what it goes straight in to is a thing, also when it is an arc of 90 degrees)
      .replace(/\bstraight (?:in |forward )?(?:towards?|into)\b[^,.;]*?\buntil\b(?=[^,.;]{0,90}?\bfills? the\b)/gi, 'straight until');
    // Only what the camera does counts, up to its «while»: a lens may revolve 360 degrees and a man walk in a full circle
    const moves =
      /\bcamera(,[^,.;]{0,70},)?\s+(?:(?:[a-z]+ly|then|now|itself|that|is|keeps|begins to|starts to)\s+){0,4}(orbit|arc|circl|revolv|rotat|sweep|swing|go|travel|mov|glid|fl[iy]|turn|mak|trac|draw|complet|describ)[a-z]*\b(?=((?:(?!\bwhile\b)[^.;]){0,90}))/gi;
    for (const [, aside, verb, near] of said.matchAll(moves)) {
      if (!/^(?:orbit|arc|circl|revolv)/i.test(verb) && (aside || !/\b(?:a?round|circle|arc|orbit)\b/i.test(near))) continue;
      // (what comes after «as», up to the next comma, is somebody else's: «… as the key makes a half turn»)
      const goes = near.replace(/\bas\b[^,]*/gi, '');
      const degrees = goes.match(/\b(90|180|360)(?=\s*[°º]|[\s-]*degrees?\b|\s+around\b)/i);
      if (degrees) return degrees[1];
      const figure = goes.match(/\b(quarter|half|full|complete|whole)[ -](?:of )?(?:an? |the )?(?:full )?(?:circle|turn|orbit)\b|\ball the way a?round\b/i);
      if (figure) return { quarter: '90', half: '180' }[String(figure[1]).toLowerCase()] || '360';
    }
    // … or the name of the shot: «a slow 180-degree arc around the keeper»
    return (said.match(/\b(90|180|360)(?:\s*[°º]|[\s-]*degrees?)\s+(?:(?:slow|smooth|steady)\s+)?(?:camera\s+)?(?:arc|orbit|turn)\b[^.;,]{0,25}\baround\b/i) || [])[1] || '';
  }

  /** One clause of the first order: its «- NAME …» line and the indented ones below it, or ''. */
  function stage8MasterClause(master, name) {
    const lines = master.split('\n');
    const from = lines.findIndex((l) => l.startsWith(`- ${name}`));
    if (from < 0) return '';
    let to = from + 1;
    while (to < lines.length && /^\s+\S/.test(lines[to])) to++;
    return lines.slice(from, to).join('\n');
  }

  /** The portals (with their type), the camera turns and, in a documentary that has them, the super close-ups already written. */
  function stage8PlacedScenes(text, withCloseUps) {
    const placed = new Map();
    const endings = new Set();
    const alone = new Set();
    const closer = new Set();
    const tags = new Map();
    // (the page finds the ending picture of a turn, or of a super close-up, after its Clip line too)
    for (const m of String(text || '').matchAll(/^[#*\-\d.) \t]*(?:Image|Imagen) *\[?0*(\d+)\]?[-–—_ \\]+END\b\]?(?= *[:[(])(.*)/gim)) {
      endings.add(parseInt(m[1], 10));
      if (/\bmagnified\b/i.test(m[2])) closer.add(parseInt(m[1], 10));
    }
    for (const l of String(text || '').split('\n')) {
      // («Image 12-END», «Image 12 END»: the page reads them as the ending picture too)
      const m = l.match(/^[#*\-\d.)\s]*(Image|Imagen|Clip|VFX)\s*\[?0*(\d+)([AB](?!\w))?\]?([-–—_\s\\]+END\b\]?(?=\s*[:[(]))?/i);
      if (!m) continue;
      const num = parseInt(m[2], 10);
      const tag = (l.match(/\[Turn\s*:\s*(QUARTER|HALF|FULL)\s*\]/i) || [])[1];
      if (tag) tags.set(num, tag.toUpperCase());
      else if (withCloseUps && !tags.has(num) && /\[Close[- ]?Up\s*:/i.test(l)) tags.set(num, 'CLOSE_UP');
      if (m[3] || /^VFX$/i.test(m[1])) {
        const type = (l.match(/\[Portal\s*:\s*([A-Z_]+)\s*\]/i) || [])[1];
        placed.set(num, { num, kind: 'PORTAL', type: type ? type.toUpperCase() : (placed.get(num) || {}).type || '' });
      } else if (m[4]) {
        endings.add(num);
        // (its words are the ones of src/utils/objectCloseUps.ts, as below)
        if (/\bmagnified\b/i.test(l) || (alone.has(num) && /\bextremely close\b|\bextreme (?:macro|close-?up)\b/i.test(l))) closer.add(num);
      } else if (/^Clip$/i.test(m[1])) {
        // (a clip of two shots never is a turn, whatever its tag says)
        if (/\bcut to a second shot\b/i.test(l)) endings.delete(num);
        // The page reads the kind of turn in the words of the clip, and in its tag when they do not say it
        const degrees = stage8TurnDegrees(l);
        // … and a super close-up in the same way (src/utils/objectCloseUps.ts)
        const goesIn =
          withCloseUps &&
          closer.has(num) &&
          /\bpush(?:es|ing)?[ -]?in\b|\btravels? straight (?:toward|into)\b/i.test(l) &&
          /\bfills? the (?:(?:whole|entire|full) )?frame\b/i.test(l) &&
          /\bnothing moves except\b|\bkeeps exactly the position it has in the first frame\b|\bonly the camera moves\b/i.test(l);
        const kind = endings.has(num) ? { 90: 'QUARTER', 180: 'HALF', 360: 'FULL' }[degrees] || tags.get(num) || (goesIn ? 'CLOSE_UP' : '') : '';
        if (kind) placed.set(num, { num, kind, type: '' });
        else placed.delete(num);
      } else if (/\bone single\b/i.test(l)) {
        alone.add(num);
      }
    }
    return [...placed.values()].sort((a, b) => a.num - b.num);
  }

  /** The special scenes that go in a batch and the clips each one may be: planScenes, pendingScenes and scenesForBatch. */
  function stage8ScenesForBatch(master, placed, nextStartClip, batchEndClip, expectedClips) {
    const free = [];
    for (const row of master.split('\n')) {
      const m = row.match(/^\s*Clip\s+0*(\d+)\s+\([0-9:]+\s*-\s*[0-9:]+\)\s*\[Stage 1 Flow Duration:/i);
      const n = m ? parseInt(m[1], 10) : 0;
      if (n > 1 && n < expectedClips && !/[★◆]|seguimos sus rastros|we follow its trail/i.test(row)) free.push(n);
    }
    const spread = (scenes, clips, apartClips) => {
      let last = -1;
      const apart = clips.filter((n) => {
        if (n - last < 2) return false;
        last = n;
        return true;
      });
      const fit = scenes.slice(0, apart.length);
      const first = (i) => Math.floor((i * apart.length) / fit.length);
      // (`apartClips` from the start of one to the start of the next wherever there is room: see spreadScenes)
      return fit.map((s, i) => {
        const from = apart[first(i)];
        let end = first(i + 1) - 1;
        if (i + 1 < fit.length) {
          const next = apart[first(i + 1)];
          const gap = Math.min(apartClips, Math.floor((next - from) / 2));
          while (apart[end] > from && next - apart[end] < gap) end--;
        }
        return { ...s, from, to: apart[end] };
      });
    };
    let plan = [...master.matchAll(/^ +(turn|portal|close-up) (\d+) of (\d+):(?: (QUARTER|HALF|FULL),)? between Clip 0*(\d+) and Clip 0*(\d+)\s*$/gm)].map(
      (m) => ({ kind: m[4] || (m[1] === 'close-up' ? 'CLOSE_UP' : 'PORTAL'), n: Number(m[2]), of: Number(m[3]), from: Number(m[5]), to: Number(m[6]) })
    );
    // With its own settings, a minute (8 clips) between two of them; without them, the places it always had
    const apartClips = plan.length > 0 ? 8 : 0;
    if (plan.length === 0) {
      // A documentary without its own settings: its order only says how many, so they are given a place here
      const turns = (stage8MasterClause(master, 'CAMERA TURNS AROUND ONE SUBJECT').match(/\(MANDATORY[^)]*\)/) || [''])[0].match(/QUARTER|HALF|FULL/g) || [];
      const portals = Number((master.match(/^- [^(\n]*BLENDER CYCLES[^(\n]*\((?:EXACTLY )?(\d+)/m) || [])[1]) || 0;
      const height = (s) => (s.n - 0.5) / s.of;
      plan = spread(
        [
          ...turns.map((kind, i) => ({ kind, n: i + 1, of: turns.length })),
          ...Array.from({ length: portals }, (_, i) => ({ kind: 'PORTAL', n: i + 1, of: portals })),
        ].sort((a, b) => height(a) - height(b)),
        free,
        apartClips
      );
    }
    const done = placed.map((s) => s.kind);
    const pending = plan.filter((s) => {
      const at = done.indexOf(s.kind);
      if (at >= 0) done.splice(at, 1);
      return at < 0;
    });
    const due = pending.filter((s) => (s.from + s.to) / 2 <= batchEndClip);
    const batch = free.filter((n) => n >= nextStartClip && n <= batchEndClip && !placed.some((s) => s.num === n - 1));
    const inside = due.map((s) => {
      const own = batch.filter((n) => n >= s.from && n <= s.to);
      return { ...s, from: own[0], to: own[own.length - 1] };
    });
    return inside.every((s) => s.from) ? inside : spread(due, batch, apartClips);
  }

  /** Dirección V2 in the order of the next batch: its catalogue, and the portals, turns and super close-ups that go in it. */
  function stage8V2Clauses(master, written, nextStartClip, batchEndClip, expectedClips) {
    const closeUpClause = stage8MasterClause(master, 'SUPER CLOSE-UPS OF ONE OBJECT');
    const placed = stage8PlacedScenes(written, Boolean(closeUpClause));
    const scenes = stage8ScenesForBatch(master, placed, nextStartClip, batchEndClip, expectedClips);
    // (the pairs that are neither a turn nor a super close-up are «up to 3–5» in the whole documentary)
    const endings = (String(written || '').match(/^[#*\-\d.)\s]*Image\s*\[?\d+\]?[-–—_\s\\]+END\b(?=\]?\s*[:[(])/gim) || []).length;
    const pairs = endings - placed.filter((s) => s.kind !== 'PORTAL').length;
    const parts = [
      'DYNAMIC CINEMATOGRAPHY CATALOGUE V2',
      'KEEP THE DYNAMIC CINEMATOGRAPHY CATALOGUE V2', // its name in an order the page wrote with «Continuar desde Clip N»
      ...(pairs < 3 ? ['OPTIONAL FLOW START→END FRAME PAIRS'] : []),
      'OPTICS IN IMAGE NN ONLY',
      'ONE OR TWO SHOTS PER CLIP',
    ]
      .map((name) => stage8MasterClause(master, name).replace(/\(CLIPS \d+\.\.\d+\)/, `(CLIPS ${nextStartClip}..${batchEndClip})`))
      .filter(Boolean);
    const portalClause = stage8MasterClause(master, 'SIGNATURE PORTAL') || stage8MasterClause(master, 'LAB 2.0 + BLENDER CYCLES PORTAL SCENES STILL PENDING');
    const turnClause = stage8MasterClause(master, 'CAMERA TURNS AROUND ONE SUBJECT');
    if (!portalClause && !turnClause && !closeUpClause) return parts;
    const names = closeUpClause ? 'CAMERA TURNS, PORTAL SCENES AND SUPER CLOSE-UPS' : 'CAMERA TURNS AND PORTAL SCENES';
    const already =
      placed
        .map((s) => (s.kind === 'PORTAL' ? `portal ${s.type || ''}`.trim() : s.kind === 'CLOSE_UP' ? 'super close-up' : `turn ${s.kind}`) + ` (Clip ${s.num})`)
        .join(', ') || 'none';
    if (scenes.length === 0) {
      return [...parts, `- ${names}: none goes in this batch (written in the earlier ones: ${already}); do NOT add any.`];
    }
    // How each one is written, without the counts of the first order: they are the ones of the whole documentary
    const howTo = (clause, what) =>
      clause
        .replace(/^- [^\n]*?\): [^\n]*?\. /, `- HOW ${what} IS WRITTEN: `)
        .replace(/Place \d+ more (?:distinct )?portal scenes?(?: in this batch)?(?: across Clips \d+\.\.\d+)?/, 'Place each portal scene')
        .replace(/ THIS IS THE LAST BATCH: [^\n]*$/m, '');
    if (turnClause && scenes.some((s) => s.kind !== 'PORTAL' && s.kind !== 'CLOSE_UP')) parts.push(howTo(turnClause, 'A CAMERA TURN'));
    let types = '';
    if (portalClause && scenes.some((s) => s.kind === 'PORTAL')) {
      parts.push(howTo(portalClause, 'A PORTAL SCENE'));
      const before = ((portalClause.match(/Already used before Clip \d+: ([A-Z_, ]+)\./) || [])[1] || '').split(', ');
      const used = [...before, ...placed.map((s) => s.type)].filter(Boolean);
      types = ` No portal type is repeated until the five have been used, nor twice in a row (used so far, in this order: ${used.join(', ') || 'none'}).`;
    }
    if (closeUpClause && scenes.some((s) => s.kind === 'CLOSE_UP')) parts.push(howTo(closeUpClause, 'A SUPER CLOSE-UP'));
    const clip = (n) => String(n).padStart(2, '0');
    parts.push(
      `- THE PLAN OF THE ${names} IN THIS BATCH (MANDATORY: ONE SCENE PER LINE, NONE MISSING AND NONE ADDED): written in the earlier batches: ${already}. Every line below is ONE scene and the range of clips where it goes: choose in it the clip whose narration suits that scene best, never two of these scenes in consecutive clips, never a row marked ★ or ◆, a [Support: ...] scene, the opening slogan desk or the final vista.${types} They are the exception to the format above: a portal scene is ONLY its three lines "Image NNA", "Image NNB" and "VFX NN" (NO "Clip NN:" line), and ${closeUpClause ? 'a camera turn and a super close-up have' : 'a camera turn has'} one line more, "Image NN_END". The ones that are not in this list come in later batches: do NOT add them now.${scenes
        .map((s) => {
          const what = s.kind === 'PORTAL' ? 'portal' : s.kind === 'CLOSE_UP' ? 'close-up' : 'turn';
          return `\n  ${what} ${s.n} of ${s.of}:${what === 'turn' ? ` ${s.kind},` : ''} between Clip ${clip(s.from)} and Clip ${clip(s.to)}`;
        })
        .join('')}`
    );
    return parts;
  }

  function watchForNewResponse(initialCount, initialLastText, meta) {
    if (activeWatchTimer) clearInterval(activeWatchTimer);
    if (meta && meta.enableDeepResearch) {
      watchDeepResearchOrder(initialCount, initialLastText, meta);
      return;
    }
    if (meta && meta.originalOrder && meta.originalOrder.prodKind === 'VIDEO') {
      watchGeminiVideoOrder(initialCount, meta);
      return;
    }
    if (meta && meta.originalOrder && meta.originalOrder.prodOrder && meta.originalOrder.prodKind === 'IMAGE') {
      watchGeminiProdImageOrder(meta);
      return;
    }

    let elapsedMs = 0;
    let stableTicks = 0;
    let lastObservedText = '';
    let maxObservedLen = 0;
    let lastTextGrowthAtMs = 0;
    let stalledWakes = 0;
    let lastStalledWakeAtMs = 0;
    // Real clock of the last change in the answer text. With the Mac screen locked (or the window covered)
    // Chrome freezes the page: timers run once a minute and Gemini never swaps its "Stop" button for the
    // finished state, so the tick counters above are useless there.
    let frozenWatchText = '';
    let frozenWatchChangedAt = Date.now();
    let hasReportedFrozenFinish = false;
    let hasStarted = false;
    let hasClickedStartResearchPlan = false;
    let planClickedAtMs = 0;
    let textAtPlanClick = '';
    const isDeepResearch = Boolean(meta && meta.enableDeepResearch);
    const isImageOrder = Boolean(meta && (meta.enableCreateImage || meta.mediaType === 'THUMBNAILS'));
    const stageNumInit = Number(meta && meta.stageNumber) || 0;
    // While Gemini is still thinking, the reply holds only the title of its current thought followed by the
    // "Gemini said" label, with no answer under it. That is never a result: with Thinking High it can last
    // several minutes (Etapa 1 · Paso 1 was once saved as "Optimizando la extensión… / Gemini said").
    // Gemini's own failure notice ("An error occurred · Try again") in place of the answer. It reads as
    // "An error occurred / Gemini said", i.e. like a thought title, so the watcher kept waiting for an answer
    // that was never coming (Video 33, Etapa 1 · Paso 3, 12/03/2026: six minutes thinking, then this).
    // Gemini draws it in its own <response-failure-notice> element, whatever the language.
    // The notice can also come UNDER a half-written answer: Video 34's script stopped at 14,487 characters
    // mid-sentence with «Demasiadas solicitudes. Inténtalo de nuevo más tarde. (1155)» below it (12/09/2026).
    // Before 2.9.61 a turn of 160+ characters was never checked for the notice, so that cut answer would have
    // been saved as the script. The notice element is checked first, whatever the length of the text.
    const getGeminiFailureNoticeText = () => {
      try {
        const turnEls = getModelResponseElements();
        const noticeEl = turnEls.length ? turnEls[turnEls.length - 1].querySelector('response-failure-notice') : null;
        return noticeEl ? String(noticeEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      } catch {
        return '';
      }
    };
    // Gemini's usage limit: resending the order right away only hits it again, so it is reported, not retried
    const isGeminiRateLimitText = (t) =>
      /demasiadas solicitudes|too many requests|\(1155\)|rate limit|has alcanzado (?:el|tu) l[ií]mite|you(?:'|’)ve reached your limit/i.test(
        String(t || '')
      );
    const isGeminiFailureTurn = (t) => {
      if (getGeminiFailureNoticeText().length > 0) return true;
      const probe = String(t || '').replace(/\s+/g, ' ').trim();
      if (probe.length >= 160) return false;
      if (
        // «You stopped this response» is a cut answer, not an answer: Video 36's Stage 1 Step 1 ended in it with the
        // Mac under memory pressure (12/19/2026) and nothing marked it as a failure
        /^(?:gemini said\s*)?(?:you stopped this response|(?:has )?detuviste esta respuesta|has detenido esta respuesta|an error occurred|something went wrong|se ha producido un error|se produjo un error|ha ocurrido un error|ocurri[oó] un error|algo sali[oó] mal)\b/i.test(
          probe
        ) ||
        // Gemini's other short failure replies (Etapa 12's design order got both on 12/15/2026 and they were
        // delivered as the answer): «I seem to be encountering an error. Can I try something else for you?» and
        // «I'm having a hard time fulfilling your request. Can I help you with something else instead?»
        /^(?:gemini said\s*)?(?:i seem to be (?:encountering|having) an? (?:error|issue|problem)|i(?:'|’)m having (?:a hard time|trouble) (?:fulfilling|completing|with) (?:your|this|that) request|parece que (?:estoy teniendo|tengo|me encuentro con) (?:un )?(?:error|problemas?)|(?:me est[aá] costando|tengo (?:problemas|dificultades) para) (?:cumplir|completar|atender|procesar) (?:tu|esta|esa) (?:solicitud|petici[oó]n))/i.test(
          probe
        )
      ) {
        return true;
      }
      try {
        const turnEls = getModelResponseElements();
        const noticeEl = turnEls.length ? turnEls[turnEls.length - 1].querySelector('response-failure-notice') : null;
        return Boolean(noticeEl && String(noticeEl.textContent || '').trim().length > 0);
      } catch {
        return false;
      }
    };
    const isThinkingOnlyText = (t) => {
      const text = String(t || '').trim();
      return text.length < 400 && /(?:^|\n)\s*(?:gemini said|gemini dijo|dijo gemini)[.…:]*\s*$/i.test(text);
    };
    const isLongProductionStage =
      stageNumInit === 4 ||
      stageNumInit === 6 ||
      stageNumInit === 80 ||
      stageNumInit === 9 ||
      stageNumInit === 11 ||
      stageNumInit === 111 ||
      stageNumInit === 112;
    const initialUserQueries = Number(meta && meta.initialUserQueries) || 0;
    const initialLastImageUrl = String((meta && meta.initialLastImageUrl) || '').trim();
    const promptFingerprint = String((meta && meta.promptFingerprint) || '').trim();
    // Stage 8 (140+ Image & Clip prompts) gets 25 min; Deep Research gets 20 min; other long stages get 10 min;
    // Etapa 1 · Paso 1 (stage 10, Thinking High over several video analyses) gets 15 min
    // Video analyses (975, Thinking High, Gemini watches the video and searches the web) get 20 min
    const maxTimeoutMs =
      stageNumInit === 8
        ? 1500000
        : stageNumInit === 975
        ? 1200000
        : isDeepResearch
        ? 1200000
        : isLongProductionStage
        ? 600000
        : stageNumInit === 10
        ? 900000
        : stageNumInit === 991
        ? 480000
        : stageNumInit === 992
        ? 420000
        : meta && meta.enableHighModel
        ? 360000
        : 180000;

    const statusModelName =
      meta && meta.originalOrder && meta.originalOrder.__allowNeon && /^NEON$/i.test(String(meta.originalOrder.preferredModel || ''))
        ? 'Neon'
        : 'Helium';
    const statusLevelLabel = meta && meta.enableHighModel ? 'High' : 'Medium';
    reportStatus(
      'GENERATING',
      isDeepResearch
        ? `🔬 Gemini Web (modelo ${statusModelName} · ${statusLevelLabel} + Deep Research) preparando el Plan de Investigación...`
        : isImageOrder
        ? `🖼️ Gemini Web (Create image + Logo Oficial) está creando la Miniatura Opción ${
            (meta && meta.optionLabel) || 'A'
          }...`
        : `Gemini Web (modelo ${statusModelName} · ${statusLevelLabel}) está redactando la respuesta...`,
      meta
    );

    // "Unpainted answer" (v2.9.41): Gemini answers on its server but this page never shows it — its "Stop"
    // button stays on with no reply turn at all (seen with the tab hidden: over 3 minutes like that, and the
    // full answer was there as soon as the chat was reloaded). The way out is to reload the chat WITHOUT
    // sending the order again and to pick the answer up in the fresh page (resumeUnpaintedWatchIfAny).
    // Once per order, only in a saved chat (/app/<id>), never for Deep Research or image orders.
    const unpaintedReloadsDone = Number(meta && meta.__unpaintedReloads) || 0;
    // Even in a hidden page the reply turn appears within ~15 s (first as a thought title) and its text then
    // grows as it is written, so 3 minutes of "Stop" with no reply turn is a stuck page, not a slow answer.
    // Thinking High orders are given their whole time limit before the chat is reloaded.
    // Etapa 11's questions (stage 980): 2 minutes. A healthy Neon shows its reply turn within 97 s (p99 of 594
    // answers, 12/13–12/19/2026); past that, in the documentary's long chat, the order was never even stored by
    // Gemini (Video 35, 12/19/2026), and the server moves on to Helium once told.
    const quickFailStage = stageNumInit === 980;
    const unpaintedStuckAfterMs =
      (meta && meta.enableHighModel) || stageNumInit === 10 || stageNumInit === 975
        ? maxTimeoutMs
        : quickFailStage
        ? Math.min(maxTimeoutMs, 120000)
        : Math.min(maxTimeoutMs, 180000);
    let unpaintedReloadRequested = false;
    const canReloadForUnpainted = () =>
      !unpaintedReloadRequested &&
      unpaintedReloadsDone < 1 &&
      !isDeepResearch &&
      !isImageOrder &&
      Boolean(meta && meta.originalOrder) &&
      /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.href);
    const reloadChatWithoutResending = (trigger, sentTurnText, snapshot) => {
      unpaintedReloadRequested = true;
      clearInterval(activeWatchTimer);
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      // isBusyWithOrder stays true: the order is still running, so a queued one is not typed into this page
      const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      let metaToKeep = null;
      try {
        metaToKeep = JSON.parse(JSON.stringify({ ...meta, __unpaintedReloads: unpaintedReloadsDone + 1 }));
      } catch {
        metaToKeep = null;
      }
      try {
        chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:unpainted-reload', data: { stage: meta && meta.stageNumber, trigger, hidden: document.hidden, ...(snapshot || {}) } }).catch(() => {});
      } catch {}
      reportStatus(
        'GENERATING',
        '🔄 Gemini sigue en «Stop» sin mostrar la respuesta; recargando el chat (sin reenviar la orden) para recogerla...',
        meta
      );
      (async () => {
        let ok = false;
        let error = '';
        try {
          if (!metaToKeep) throw new Error('los datos de la orden no se pudieron guardar');
          sessionStorage.setItem('huellasUnpaintedWatchToken', token);
          const watchStorageKey = `huellasGeminiUnpaintedWatch_${token}`;
          await chrome.storage.local.set({
            [watchStorageKey]: {
              token,
              chatPath: window.location.pathname,
              until: Date.now() + 180000,
              trigger,
              sentTurnText: String(sentTurnText || '').slice(0, 300),
              promptFingerprint,
              // The answer that was already in the chat before this order (see the resume: an order that
              // repeats an earlier one must never take that earlier answer as its own)
              previousAnswerLen: String(initialLastText || '').length,
              previousAnswerHead: normalizeCompareText(String(initialLastText || '').slice(0, 200)),
              modelWarning: currentOrderModelWarning,
              meta: metaToKeep,
            },
          });
          const res = await chrome.runtime.sendMessage({ type: 'GEMINI_RELOAD_TAB_KEEP_ORDER', reason: `unpainted:${trigger}` });
          ok = Boolean(res && res.ok);
          error = String((res && res.error) || '');
        } catch (err) {
          error = String((err && err.message) || err);
        }
        if (ok) return; // this page is about to be replaced; the fresh one resumes the wait
        try {
          sessionStorage.removeItem('huellasUnpaintedWatchToken');
        } catch {}
        try {
          chrome.storage.local.remove([`huellasGeminiUnpaintedWatch_${token}`, 'huellasGeminiUnpaintedWatch']).catch(() => {});
          clearActiveStageOrderKey(meta);
        } catch {}
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:unpainted-reload-failed', data: { stage: meta && meta.stageNumber, trigger, error } }).catch(() => {});
        } catch {}
        isBusyWithOrder = false;
        reportStatus(
          'ERROR',
          '⚠️ Gemini no llegó a responder a esta orden. No se guardó nada; vuelve a enviarla.',
          meta
        );
        processNextQueuedPrompt();
      })();
    };

    let lastUnattendedFocusAskAt = 0;
    // Real clock, not a tick count: in a hidden tab the ticks can slow to one a minute and the time limits
    // below would then take hours.
    const watchStartedAtReal = Date.now();
    let lastLeftoverPromptCheckAt = Date.now();
    let leftoverPromptClears = 0;
    activeWatchTimer = setInterval(() => {
      elapsedMs = Date.now() - watchStartedAtReal;

      // The sent text can come back to the box after the first clean-up (see clearLeftoverSentPrompt)
      if (meta && meta.rawPrompt && leftoverPromptClears < 5 && Date.now() - lastLeftoverPromptCheckAt > 4000) {
        lastLeftoverPromptCheckAt = Date.now();
        if (clearLeftoverSentPrompt(meta.rawPrompt, meta.initialUserQueries, meta.stageNumber, 'watching') > 0) {
          leftoverPromptClears++;
        }
      }

      // Hidden page while an order runs: ask to be put in front (granted only if nobody is at the Mac; never for 992 reviews)
      if (document.hidden && stageNumInit !== 992 && Date.now() - lastUnattendedFocusAskAt > 30000) {
        lastUnattendedFocusAskAt = Date.now();
        try {
          chrome.runtime.sendMessage({ type: 'GEMINI_FOCUS_TAB_IF_UNATTENDED' }).catch(() => {});
        } catch {}
      }

      // Auto-click "Iniciar investigación" / "Start research" when Deep Research presents its research plan!
      if (isDeepResearch && !hasClickedStartResearchPlan) {
        const startPlanBtn = findDeepResearchStartPlanButton();
        if (startPlanBtn) {
          hasClickedStartResearchPlan = true;
          planClickedAtMs = elapsedMs;
          textAtPlanClick = extractLatestGeminiResponse().text || '';
          stableTicks = 0;
          try {
            startPlanBtn.click();
          } catch {}
          reportStatus(
            'GENERATING',
            '🚀 ¡Botón "Iniciar investigación" presionado automáticamente! Gemini Deep Research está investigando múltiples fuentes...',
            meta
          );
          if (meta && meta.targetChatTitle) {
            setTimeout(() => {
              renameGeminiConversationInDom(meta.targetChatTitle, window.location.href, meta.docId, {
                isDeepResearch: true,
                isActiveTabChat: true,
              });
            }, 1800);
          }
          return;
        }
      }

      const responses = getModelResponseElements();
      const currentCount = responses.length;
      const latest = extractLatestGeminiResponse();
      const stillStreamingRaw = isGeminiStillGenerating() || (isDeepResearch && isDeepResearchActivelyBrowsing());
      if (latest.text !== frozenWatchText) {
        frozenWatchText = latest.text;
        frozenWatchChangedAt = Date.now();
      }
      // Hidden page + answer text untouched for 5 real minutes = Gemini finished but could not repaint its
      // buttons. Deep Research and image orders are excluded: they legitimately sit still for many minutes.
      // Short answers (titles, metadata, pinned comment, tags) are accepted after 1 real minute without
      // changes, once the order has started and the text is a finished answer, not Gemini's thinking label.
      const frozenForMs = Date.now() - frozenWatchChangedAt;
      const isShortAnswerStage = [101, 111, 112, 113, 114, 115, 12].includes(stageNumInit);
      const hiddenFrozenFinish =
        stillStreamingRaw &&
        document.hidden &&
        !isDeepResearch &&
        !isImageOrder &&
        ((latest.text.length >= 1500 && frozenForMs >= 300000) ||
          (isShortAnswerStage &&
            hasStarted &&
            frozenForMs >= 60000 &&
            latest.text.length > 10 &&
            latest.text !== initialLastText &&
            !isThinkingOnlyText(latest.text) &&
            isStageResponseSemanticallyComplete(stageNumInit, latest.text)));
      if (hiddenFrozenFinish && !hasReportedFrozenFinish) {
        hasReportedFrozenFinish = true;
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:hidden-frozen-finish', data: { stage: meta && meta.stageNumber, len: latest.text.length } }).catch(() => {});
        } catch {}
      }
      const stillStreaming = stillStreamingRaw && !hiddenFrozenFinish;

      const userQueryNodes = Array.from(
        document.querySelectorAll('user-query, [data-message-author-role="user"]')
      );
      const currentUserQueryCount = userQueryNodes.length;
      const lastUserQueryText =
        currentUserQueryCount > 0
          ? normalizeCompareText(
              (
                userQueryNodes[currentUserQueryCount - 1].innerText ||
                userQueryNodes[currentUserQueryCount - 1].textContent ||
                ''
              ).slice(0, 300)
            )
          : '';
      const hasSubmittedNewUserTurn =
        currentUserQueryCount > initialUserQueries ||
        Boolean(
          promptFingerprint &&
            lastUserQueryText &&
            lastUserQueryText.includes(promptFingerprint.slice(0, 40))
        );

      const latestLastImageUrl =
        latest.images.length > 0 ? latest.images[latest.images.length - 1] : '';
      const isNewTurnResponse =
        (hasSubmittedNewUserTurn || stillStreaming || hasStarted) &&
        (currentCount > initialCount ||
          Boolean(latest.text && latest.text !== initialLastText) ||
          Boolean(latestLastImageUrl && latestLastImageUrl !== initialLastImageUrl));

      if (stillStreaming || (hasSubmittedNewUserTurn && isNewTurnResponse)) {
        hasStarted = true;
      }

      // "Phantom send": Gemini shows our message locally but its backend never answers (no reply turn
      // appears at all). After 90 s with no reply, reload the chat and send the same order again (max 2).
      if (
        !isDeepResearch &&
        !isImageOrder &&
        elapsedMs >= 90000 &&
        // Never while Gemini is still working on the order (its Stop button is showing): reloading the chat
        // there cancels a generation that was only slow to start, and the order went out three times.
        !stillStreamingRaw &&
        currentCount <= initialCount &&
        !(latest.text && latest.text !== initialLastText) &&
        meta &&
        meta.originalOrder &&
        (Number(meta.originalOrder.__phantomRetries) || 0) < 2 &&
        /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.href)
      ) {
        clearInterval(activeWatchTimer);
        activeWatchTimer = null;
        isBusyWithOrder = false;
        const retryOrder = {
          ...meta.originalOrder,
          __phantomRetries: (Number(meta.originalOrder.__phantomRetries) || 0) + 1,
        };
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:phantom-retry', data: { stage: meta.stageNumber, retry: retryOrder.__phantomRetries } }).catch(() => {});
        } catch {}
        reportStatus('WORKING', '🔁 Gemini no respondió a la orden; recargando el chat y reenviándola...', { stageNumber: meta.stageNumber });
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_NAVIGATE_AND_RESUME',
            url: window.location.href.split(/[?#]/)[0],
            order: retryOrder,
          })
          .catch(() => {});
        return;
      }

      // Unpainted answer: the order is shown as sent, "Stop" is on, and not even a reply turn has appeared
      // after 3 minutes. Reload the chat without resending and look for the answer there.
      if (
        canReloadForUnpainted() &&
        stillStreamingRaw &&
        hasSubmittedNewUserTurn &&
        elapsedMs >= unpaintedStuckAfterMs &&
        currentCount <= initialCount &&
        !(latest.text && latest.text !== initialLastText)
      ) {
        reloadChatWithoutResending('stop-without-reply', lastUserQueryText, {
          elapsedMs,
          responses: currentCount,
          userQueries: currentUserQueryCount,
        });
        return;
      }

      // Stuck on the thinking header (stage 980): "Stop" on, the reply holds only Gemini's thought title (42–91
      // characters) and it has not grown for 90 s. Neon stayed like that for 2–15 minutes in Video 35's chat
      // (12/19/2026) while a healthy answer starts writing within ~135 s (p99). Reload once without resending: the
      // fresh page shows the real state (the answer, «You stopped this response», or no order at all).
      if (
        quickFailStage &&
        canReloadForUnpainted() &&
        stillStreamingRaw &&
        hasSubmittedNewUserTurn &&
        elapsedMs >= unpaintedStuckAfterMs &&
        maxObservedLen < 200 &&
        elapsedMs - lastTextGrowthAtMs >= 90000
      ) {
        reloadChatWithoutResending('stuck-thinking-header', lastUserQueryText, {
          elapsedMs,
          responses: currentCount,
          userQueries: currentUserQueryCount,
          len: String((latest && latest.text) || '').length,
        });
        return;
      }

      // Stalled mid-answer (2.9.61): "Stop" still on, part of the answer written, and no new text for 90 s.
      // In a hidden tab Gemini can end the answer with its error notice and never draw it: Video 34's script
      // sat at 14,487 characters for six minutes as "receiving" (12/09/2026); the notice («Demasiadas
      // solicitudes… (1155)») appeared the moment the tab was brought to the front. Wake the tab so the real
      // state is drawn: first in place, then at the front.
      if (
        !isDeepResearch &&
        !isImageOrder &&
        stillStreamingRaw &&
        hasStarted &&
        maxObservedLen > 200 &&
        latest.text &&
        latest.text !== initialLastText &&
        !isThinkingOnlyText(latest.text) &&
        elapsedMs - lastTextGrowthAtMs >= 90000 &&
        elapsedMs - lastStalledWakeAtMs >= 90000 &&
        stalledWakes < 2
      ) {
        stalledWakes++;
        lastStalledWakeAtMs = elapsedMs;
        const stalledForS = Math.round((elapsedMs - lastTextGrowthAtMs) / 1000);
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:stalled-wake', data: { stage: meta && meta.stageNumber, wake: stalledWakes, stalledForS, len: latest.text.length, hidden: document.hidden } }).catch(() => {});
        } catch {}
        reportStatus(
          'GENERATING',
          `👁️ Gemini lleva ${stalledForS} s sin escribir (${latest.text.length} caracteres); despertando su pestaña para ver si terminó o dio error...`,
          meta
        );
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_ENSURE_AWAKE',
            stage: meta && meta.stageNumber,
            reason: 'stalled-mid-answer',
            requirePicker: false,
            forceFront: stalledWakes >= 2,
            maxWaitMs: 8000,
          })
          .catch(() => {});
      }

      if (hasStarted && isNewTurnResponse && (latest.text || latest.images.length > 0)) {
        // If Deep Research just clicked "Start research", wait until the final report replaces/expands the plan
        if (
          isDeepResearch &&
          hasClickedStartResearchPlan &&
          elapsedMs - planClickedAtMs < 15000 &&
          latest.text === textAtPlanClick
        ) {
          stableTicks = 0;
          return;
        }

        // Also if Deep Research is enabled and the "Start research" button is about to appear on the plan card, give it a few ticks before concluding
        if (
          isDeepResearch &&
          !hasClickedStartResearchPlan &&
          elapsedMs < 25000 &&
          latest.text.length < 2500
        ) {
          const maybePlanBtn = findDeepResearchStartPlanButton();
          if (maybePlanBtn) return;
        }

        const stageNum = Number(meta && meta.stageNumber) || 0;
        const isLongMetadataStage = stageNum === 111 || stageNum === 112 || stageNum === 11;
        const semanticallyComplete = isStageResponseSemanticallyComplete(stageNum, latest.text);
        const hasFooterActions = hasResponseFooterActionBar(latest.element);
        const pendingImageGen = isImageOrder && hasPendingImageGenerationInResponse(latest.element);

        if (isImageOrder) {
          if (
            !stillStreaming &&
            !pendingImageGen &&
            latest.images.length > 0 &&
            latest.text === lastObservedText
          ) {
            stableTicks++;
          } else if (
            !stillStreaming &&
            !pendingImageGen &&
            latest.images.length === 0 &&
            hasFooterActions &&
            elapsedMs >= 10000 &&
            latest.text === lastObservedText &&
            latest.text.length > 10
          ) {
            // Gemini finished without producing an image (e.g., policy refusal text)
            stableTicks++;
          } else {
            stableTicks = 0;
            lastObservedText = latest.text;
            reportStatus(
              'STREAMING',
              latest.images.length > 0
                ? '🖼️ Imagen detectada en Gemini Web, verificando resolución final...'
                : '🖼️ Gemini Web (Create image) renderizando la miniatura con el Logo Oficial...',
              meta
            );
          }
        } else if (
          !stillStreaming &&
          latest.text === lastObservedText &&
          (latest.text.length > 10 || (latest.text.trim().length > 0 && hasFooterActions && elapsedMs >= 8000))
        ) {
          // A short answer (a thumbnail's text in Chinese: "鐵壁寶藏" in 10 characters) is complete once Gemini shows
          // its copy/like bar under it; before 2.9.55 it waited for more than 10 characters until the timeout
          stableTicks++;
        } else if (!stillStreaming && latest.images.length > 0 && latest.text === lastObservedText) {
          stableTicks++;
        } else {
          stableTicks = 0;
          if (latest.text.length > maxObservedLen) {
            maxObservedLen = latest.text.length;
            lastTextGrowthAtMs = elapsedMs;
          }
          lastObservedText = latest.text;
          reportStatus(
            'STREAMING',
            `Recibiendo respuesta de Gemini Web (${latest.text.length} caracteres)...`,
            {
              ...meta,
              previewText: latest.text.slice(0, 220),
            }
          );
        }

        // While Gemini watches a YouTube video it only shows its own status lines ("Analyzing video content",
        // "Gemini said"): that is not the answer yet, keep waiting
        // ...unless what it shows is its failure notice with nothing running: that turn is over
        const geminiFailedNow = !stillStreaming && !isImageOrder && isGeminiFailureTurn(latest.text);
        if (
          !geminiFailedNow &&
          latest.text.length < 400 &&
          /analy[sz]ing (the )?video|analizando (el )?(contenido del )?v[ií]deo|buscando en la web|searching the web|^\s*(gemini said|gemini dijo|pensando|thinking)[.…]*\s*$/im.test(latest.text) &&
          elapsedMs < 15 * 60 * 1000
        ) {
          stableTicks = 0;
        }
        if (!geminiFailedNow && isThinkingOnlyText(latest.text) && elapsedMs < 40 * 60 * 1000) {
          stableTicks = 0;
        }

        // For Stage 8 (100-160+ Image/Clip pairs) & Stage 9 metadata, wait extra stable ticks so mid-batch thinking pauses never cut off early
        let requiredStableTicks = stageNum === 8 ? 7 : isDeepResearch ? 5 : isImageOrder ? 3 : 4;
        if (isLongMetadataStage && !semanticallyComplete && elapsedMs < 65000) {
          requiredStableTicks = hasFooterActions ? 10 : 18;
        }

        // The frozen page ticks once a minute: do not wait four more minutes for the stable count
        if (hiddenFrozenFinish && latest.text === lastObservedText) {
          stableTicks = Math.max(stableTicks, requiredStableTicks);
        }

        if (stableTicks >= requiredStableTicks) {
          clearInterval(activeWatchTimer);
          activeWatchTimer = null;
          window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
          setTimeout(async () => {
            const finalLatest = extractLatestGeminiResponse();

            if (isImageOrder) {
              // Turn off "Create image" ("Images" chip) so subsequent text prompts run normally
              chrome.runtime
                .sendMessage({ type: 'GEMINI_MAIN_WORLD_DESELECT_CREATE_IMAGE' })
                .catch(() => {});

              const allImgs =
                finalLatest.images.length > 0 ? finalLatest.images : latest.images;
              const optLabel = (meta && meta.optionLabel) || 'A';

              if (meta && meta.originalOrder && meta.originalOrder.prodOrder) {
                if (allImgs.length > 0) {
                  let dataUrl = '';
                  try {
                    dataUrl = await convertGeminiImageUrlToDataUrl(allImgs[allImgs.length - 1]);
                  } catch {}
                  isBusyWithOrder = false;
                  reportProdOutcome(meta.originalOrder, dataUrl ? { ok: true, dataUrl } : { ok: false, error: 'No se pudo leer la imagen de Gemini.' });
                  reportStatus('WORKING', '🖼️ Imagen creada en Gemini Web y enviada a la Mac.', meta);
                } else {
                  isBusyWithOrder = false;
                  const refusal = (finalLatest.text || latest.text || '').trim();
                  reportProdOutcome(meta.originalOrder, { ok: false, error: refusal.slice(0, 400) || 'Gemini respondió sin imagen.' });
                  reportStatus('WORKING', `⚠️ Gemini respondió sin imagen${refusal ? `: "${refusal.slice(0, 140)}"` : ''}`, meta);
                }
                processNextQueuedPrompt();
                return;
              }
              if (allImgs.length > 0) {
                const rawImgUrl = allImgs[allImgs.length - 1];
                const dataUrl = await convertGeminiImageUrlToDataUrl(rawImgUrl);
                isBusyWithOrder = false;
                chrome.runtime
                  .sendMessage({
                    type: 'FLOW_THUMBNAIL_CAPTURED',
                    provider: 'GEMINI',
                    option: optLabel,
                    optionLabel: optLabel,
                    imageDataUrl: dataUrl,
                    imageUrl: rawImgUrl,
                    docId: (meta && meta.docId) || '',
                  })
                  .catch(() => {});
                reportStatus(
                  'COMPLETED',
                  `🖼️ ¡Miniatura Opción ${optLabel} generada en Gemini Web (Create image + Logo Oficial) e importada a Huellas Master!`,
                  meta
                );
              } else {
                const refusalText = (finalLatest.text || latest.text || '').trim();
                isBusyWithOrder = false;
                chrome.runtime
                  .sendMessage({
                    type: 'FLOW_GENERATION_FAILED',
                    provider: 'GEMINI',
                    mediaType: 'THUMBNAILS',
                    option: optLabel,
                    optionLabel: optLabel,
                    attempt: Number(meta && meta.attempt) || 1,
                    prompt: (meta && meta.rawPrompt) || '',
                    errorText: refusalText.slice(0, 240) || 'Gemini Web no devolvió imagen',
                    isProminentPeopleError:
                      /prominent\s+people|public\s+figure|real\s+person|personas?\s+reales|figuras?\s+p[uú]blicas/i.test(
                        refusalText
                      ),
                    docId: (meta && meta.docId) || '',
                  })
                  .catch(() => {});
                reportStatus(
                  'ERROR',
                  `⚠️ Gemini Web respondió sin generar la imagen${
                    refusalText ? `: "${refusalText.slice(0, 140)}"` : ''
                  }`,
                  meta
                );
              }

              if (
                meta &&
                meta.targetChatTitle &&
                !meta.standaloneNewChat &&
                !meta.noNotebook &&
                !meta.enableCreateImage &&
                !(meta.chatState && meta.chatState.standaloneNewChat)
              ) {
                const docTitleNow = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
                const wasNewlyCreatedChat = Boolean(meta.chatState && meta.chatState.isNewChat);
                if (
                  wasNewlyCreatedChat ||
                  normalizeCompareText(docTitleNow) !== normalizeCompareText(meta.targetChatTitle)
                ) {
                  linkAndRenameAfterSubmit(
                    {
                      ...(meta.chatState || {}),
                      targetChatTitle: meta.targetChatTitle,
                      isDeepResearchOrder: false,
                      isNewChat: false,
                      forceRename: wasNewlyCreatedChat,
                    },
                    meta.docId || ''
                  ).finally(() => {
                    processNextQueuedPrompt();
                  });
                  return;
                }
              }
              processNextQueuedPrompt();
              return;
            }

            const isStage11Family =
              stageNum === 11 ||
              stageNum === 111 ||
              stageNum === 112 ||
              stageNum === 113 ||
              stageNum === 114;
            const stage11Bundle = isStage11Family ? scanAllStage11ResponsesFromChat() : undefined;
            const rawTurnText = finalLatest.text || latest.text;

            // Gemini stopped on its usage limit («Demasiadas solicitudes… (1155)»), often under a half-written
            // answer: nothing is saved and the order is not resent (it would only hit the limit again)
            const finalFailureNotice = !isImageOrder ? getGeminiFailureNoticeText() : '';
            if (finalFailureNotice && isGeminiRateLimitText(finalFailureNotice)) {
              isBusyWithOrder = false;
              clearActiveStageOrderKey(meta);
              try {
                chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:rate-limited', data: { stage: meta && meta.stageNumber, notice: finalFailureNotice.slice(0, 120), partialLen: String(rawTurnText || '').length, hidden: document.hidden } }).catch(() => {});
              } catch {}
              // Tell the server now (questions from the documentary's chat, stage 980), so it resends in 1 minute
              try {
                const rlCmdId = remoteCommandIdOf(meta);
                chrome.runtime
                  .sendMessage({
                    type: 'GEMINI_RATE_LIMITED',
                    stageNumber: Number(meta && meta.stageNumber) || 0,
                    ...(rlCmdId ? { remoteCommandId: rlCmdId } : {}),
                  })
                  .catch(() => {});
              } catch {}
              reportStatus(
                'ERROR',
                `⛔ Gemini cortó la respuesta por su límite de uso («${finalFailureNotice.slice(0, 70)}»)${String(rawTurnText || '').length > 200 ? ` a los ${String(rawTurnText || '').length} caracteres` : ''}. No se guardó nada; espera unos minutos y vuelve a enviarla.`,
                meta
              );
              processNextQueuedPrompt();
              return;
            }

            // Stage 8 Auto-Continuation (when 130-160+ clips exceed Gemini's single-turn output token limit)
            if (stageNum === 8) {
              // Trim any half-cut trailing line after the last complete scene ("Clip K ... fix the name" OR standalone
              // image-only B-roll/archive line "Image K ... [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] ... fix the name")
              const sanitizeStage8Chunk = (chunkText) => {
                const lines = String(chunkText || '').replace(/\r\n/g, '\n').split('\n');
                let lastCompleteClipIdx = -1;
                let lastClipNum = 0;
                let lastPortalNum = 0;
                // (a portal scene has no Clip line: it ends in its «VFX K» line)
                for (const portal of stage8PortalScenes(lines.join('\n'))) {
                  lastCompleteClipIdx = portal.line;
                  lastPortalNum = portal.num;
                  if (portal.num > lastClipNum) lastClipNum = portal.num;
                }
                for (let li = 0; li < lines.length; li++) {
                  const ln = lines[li].trim();
                  if (!/fix\s+the\s+name/i.test(ln)) continue;
                  const mClip = ln.match(
                    /^(?:[#*\-\d.)\s]*)(?:Clip)\s*\[?0*(\d+)\]?\s*(?:[\(\[][^\)\]]*[\)\]])?\s*[:\-–]/i
                  );
                  const mImgOnly =
                    !mClip && /IMAGE\s+ONLY\s*[—–-]\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP/i.test(ln)
                      ? ln.match(/^(?:[#*\-\d.)\s]*)(?:Image|Imagen)\s*\[?0*(\d+)\]?\s*[:\-–]/i)
                      : null;
                  const m = mClip || mImgOnly;
                  if (m) {
                    const parsedN = parseInt(m[1], 10);
                    if (parsedN > 0) {
                      lastCompleteClipIdx = Math.max(lastCompleteClipIdx, li);
                      if (parsedN > lastClipNum) lastClipNum = parsedN;
                    }
                  }
                }
                if (lastCompleteClipIdx >= 0) {
                  return {
                    cleanText: lines.slice(0, lastCompleteClipIdx + 1).join('\n').trim(),
                    lastClipNum,
                    lastPortalNum,
                  };
                }
                return { cleanText: String(chunkText || '').trim(), lastClipNum: 0, lastPortalNum: 0 };
              };

              const prevAccumulated = String((meta && meta.accumulatedStage8Text) || '').trim();
              const sanitizedTurn = sanitizeStage8Chunk(rawTurnText);
              const combinedStage8 = prevAccumulated
                ? `${prevAccumulated}\n\n${sanitizedTurn.cleanText}`
                : sanitizedTurn.cleanText;
              const expectedClips = Number(meta && meta.expectedClipCount) || 0;
              const contRound = Number(meta && meta.continuationRound) || 0;
              let maxGenClipNum = 0;
              const clipRe =
                /(?:^|\n)\s*(?:[#*\-\d.)\s]*)(?:Clip)\s*\[?0*(\d+)\]?\s*(?:[\(\[][^\)\]]*[\)\]])?\s*[:\-–][^\n]*fix\s+the\s+name/gi;
              let cm;
              while ((cm = clipRe.exec(combinedStage8)) !== null) {
                const n = parseInt(cm[1], 10);
                if (n > maxGenClipNum) maxGenClipNum = n;
              }
              const imgOnlyRe =
                /(?:^|\n)\s*(?:[#*\-\d.)\s]*)(?:Image|Imagen)\s*\[?0*(\d+)\]?\s*[:\-–][^\n]*IMAGE\s+ONLY\s*[—–-]\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP[^\n]*fix\s+the\s+name/gi;
              while ((cm = imgOnlyRe.exec(combinedStage8)) !== null) {
                const n = parseInt(cm[1], 10);
                if (n > maxGenClipNum) maxGenClipNum = n;
              }
              for (const portal of stage8PortalScenes(combinedStage8)) {
                if (portal.num > maxGenClipNum) maxGenClipNum = portal.num;
              }
              // (one whose VFX line has no full stop is seen as whole only while the cut scene after it is still there)
              if (sanitizedTurn.lastPortalNum > maxGenClipNum) maxGenClipNum = sanitizedTurn.lastPortalNum;
              const prevMaxClipNum = Number(meta && meta.prevMaxClipNum) || 0;
              const masterStage8Prompt = String(
                (meta && (meta.rawOriginalStage8Prompt || meta.rawPrompt)) || ''
              );
              // Nine answers hold 450 scenes and a documentary of more than an hour has more: with Dirección V2 the limit
              // goes by its length (one of the classic catalogue keeps the limit it always had)
              const maxRounds = /DYNAMIC CINEMATOGRAPHY CATALOGUE V2/.test(masterStage8Prompt)
                ? Math.max(8, Math.ceil(expectedClips / 50) + 4)
                : 8;
              if (
                expectedClips > 10 &&
                maxGenClipNum >= 10 &&
                maxGenClipNum > prevMaxClipNum &&
                maxGenClipNum < expectedClips &&
                contRound < maxRounds
              ) {
                const nextStartClip = maxGenClipNum + 1;
                const batchEndClip = Math.min(expectedClips, nextStartClip + 49);
                // Extract exact pre-numbered Timeline rows for [nextStartClip..batchEndClip] from original Stage 8 prompt
                const sliceTimelineRows = [];
                if (masterStage8Prompt) {
                  const pLines = masterStage8Prompt.replace(/\r\n/g, '\n').split('\n');
                  for (const pl of pLines) {
                    const rm = pl.match(/^\s*Clip\s+0*(\d+)\s+\([0-9:]+\s*-\s*[0-9:]+\)\s*\[Stage 1 Flow Duration:/i);
                    if (rm) {
                      const rn = parseInt(rm[1], 10);
                      if (rn >= nextStartClip && rn <= batchEndClip) {
                        sliceTimelineRows.push(pl.trim());
                      }
                    }
                  }
                }
                const refsLineMatch = masterStage8Prompt.match(/Mandatory visual references[^\n]+/i);
                const durLineMatch = masterStage8Prompt.match(/-\s*Clips\s+02\s+through[^\n]+/i);
                // English documentaries carry this marker at the end of the first message (Huellas Master app)
                const isEnglishDocStage8 = /LANGUAGE OF THIS DOCUMENTARY: ENGLISH/.test(masterStage8Prompt);
                const hasRealArchiveRows =
                  /REAL ARCHIVE PHOTO ROWS|\[REAL ARCHIVE PHOTO ROW/i.test(masterStage8Prompt) ||
                  sliceTimelineRows.some((r) => r.includes('◆'));
                // Preserve cinematography catalogue, optics, two-shot rules, and pending support shots (incl. SCALE_MODEL)
                let stage8CatalogueReminder = '';
                if (/CINEMATOGRAPHY CATALOGUE/i.test(masterStage8Prompt)) {
                  const quotaFullM = masterStage8Prompt.match(
                    /HISTORICAL SUPPORT SHOTS\s*\(EXACTLY\s+(\d+)\s+IN THIS DOCUMENTARY/i
                  );
                  const quotaContM = masterStage8Prompt.match(
                    /HISTORICAL SUPPORT SHOTS STILL PENDING\s*\(\d+\s+OF\s+(\d+)\s+LEFT\)/i
                  );
                  const supportQuota = quotaFullM
                    ? parseInt(quotaFullM[1], 10)
                    : quotaContM
                    ? parseInt(quotaContM[1], 10)
                    : 0;
                  const usedSupportSet = new Set();
                  // (in an order of Dirección V2 the portals already used are listed before, in their own clause)
                  const prevUsedLine = masterStage8Prompt.match(
                    /SUPPORT SHOTS STILL PENDING[^\n]*?Already used before Clip\s+\d+:\s*([^\n(]+)/i
                  );
                  if (prevUsedLine && !/none yet/i.test(prevUsedLine[1])) {
                    prevUsedLine[1]
                      .split(',')
                      .map((s) => s.trim().toUpperCase())
                      .filter((s) => /^[A-Z_]+$/.test(s))
                      .forEach((s) => usedSupportSet.add(s));
                  }
                  const supTagRe = /\[Support:\s*([A-Z_]+)\s*\]/gi;
                  let sm;
                  while ((sm = supTagRe.exec(combinedStage8)) !== null) {
                    usedSupportSet.add(sm[1].toUpperCase());
                  }
                  const usedSupportTypes = Array.from(usedSupportSet);
                  const remainingSupport = Math.max(0, supportQuota - usedSupportTypes.length);
                  const hasArchiveDone =
                    /\[Archive:\s*[A-Z_]+\s*\]/i.test(combinedStage8) ||
                    !/ONE PERIOD ARCHIVAL IMAGE/i.test(masterStage8Prompt);
                  const hasSelectiveColourDone =
                    /black-and-white image with selective colou?r|monochrome with selective colou?r/i.test(
                      combinedStage8
                    ) || !/SELECTIVE COLOUR AT THE CLIMAX/i.test(masterStage8Prompt);
                  const needsScaleModel = supportQuota >= 2 && !usedSupportSet.has('SCALE_MODEL');
                  const needsRouteMap =
                    /MUST be (?:the |\[Support:\s*)?ROUTE_MAP/i.test(masterStage8Prompt) &&
                    !usedSupportSet.has('ROUTE_MAP');
                  const isLastBatch = batchEndClip >= expectedClips;
                  const catParts = /DYNAMIC CINEMATOGRAPHY CATALOGUE V2/.test(masterStage8Prompt)
                    ? stage8V2Clauses(masterStage8Prompt, combinedStage8, nextStartClip, batchEndClip, expectedClips)
                    : [
                        `- KEEP THE FULL CINEMATOGRAPHY CATALOGUE & OPTICS IN THIS BATCH (CLIPS ${nextStartClip}..${batchEndClip}): Open EVERY Clip NN right after "showing" with shot size + ONE camera movement (vary shot size, angle, and camera movement across consecutive scenes; never collapse into repetitive locked-off static prompts). Include ONE short lens phrase in EVERY Image NN ("wide-angle lens", "35mm lens", "50mm lens", "85mm portrait lens, shallow depth of field", "telephoto lens", "macro lens", or "deep focus"). Keep the ONE OR TWO SHOTS PER CLIP rule ("[Shots: 2]" + "first shot, ..., then a hard cut to a second shot, ..." when a row's narration holds two distinct beats; never on ★, ◆, or support shots).`,
                      ];
                  if (supportQuota > 0) {
                    if (remainingSupport > 0) {
                      catParts.push(
                        `- HISTORICAL SUPPORT SHOTS STILL PENDING (${remainingSupport} OF ${supportQuota} LEFT): Already used before Clip ${nextStartClip}: ${
                          usedSupportTypes.length ? usedSupportTypes.join(', ') : 'none yet'
                        } (NEVER repeat any used type). Spread ${remainingSupport} more distinct support shot${
                          remainingSupport === 1 ? '' : 's'
                        } across Clips ${nextStartClip}..${expectedClips - 1}, at least 3 scenes away from ★/◆ rows, zero people, Clip NN = "a static, locked-off scene in which nothing inside the frame moves" + ONE slow camera move + [Model: Veo 3.1 - Lite [Lower Priority]], tagged "[Support: TYPE] [Era: YYYY]" in BOTH Image NN and Clip NN.${
                          needsScaleModel
                            ? ' MANDATORY PENDING — SCALE_MODEL: no scale model has appeared yet, so one remaining support shot MUST be [Support: SCALE_MODEL] [Era: YYYY] (a hand-built architectural, maritime or tactical scale model / diorama of the key building, ship, fleet, harbor, city or battlefield).'
                            : ''
                        }${
                          needsRouteMap
                            ? ' If a remaining scene narrates a journey, one remaining support shot MUST be [Support: ROUTE_MAP] with "[Route: Place > Place]" (static locked-off tripod shot, the camera does not move at all and the map does not move).'
                            : ''
                        }${
                          isLastBatch
                            ? ` THIS IS THE LAST BATCH: place ALL ${remainingSupport} remaining support shot${
                                remainingSupport === 1 ? '' : 's'
                              } inside Clips ${nextStartClip}..${batchEndClip - 1}.`
                            : ''
                        }`
                      );
                    } else {
                      catParts.push(
                        `- HISTORICAL SUPPORT SHOTS: All ${supportQuota} support shots (${usedSupportTypes.join(', ')}) are already placed; do NOT add extra [Support: ...] shots.`
                      );
                    }
                  }
                  if (!hasArchiveDone) {
                    catParts.push(
                      `- ONE PERIOD ARCHIVAL IMAGE STILL PENDING: place "[Archive: KEY] [Era: YYYY]" right before "[Time:" on ONE ★ Static B-Roll row in the authentic period medium for that scene's year (plain unlettered margins).${
                        isLastBatch ? ' THIS IS THE LAST BATCH: place it on a remaining ★ row.' : ''
                      }`
                    );
                  }
                  if (!hasSelectiveColourDone) {
                    catParts.push(
                      `- SELECTIVE COLOUR AT THE CLIMAX STILL PENDING: apply "black-and-white image with selective colour, only the [one key element] keeps its natural colour" on the single highest-tension climax scene (never ★, ◆, support shot, or the final scene).`
                    );
                  }
                  stage8CatalogueReminder = `\n${catParts.join('\n')}`;
                }
                const sliceBlock =
                  sliceTimelineRows.length > 0
                    ? `\nExact Pre-Numbered Timeline Rows to generate in this batch (copy each exact (MM:SS - MM:SS) timestamp verbatim — ${isEnglishDocStage8 ? 'ZERO narration text' : 'ZERO Spanish'} inside Image N or Clip N):\n"""\n${sliceTimelineRows.join('\n')}\n"""`
                    : '';
                // The last part also carries the on-screen graphics block (names, theses, stamps). The first part
                // tells Gemini to leave it for later, and no continuation asked for it, so a documentary asked in
                // parts never had it (Video 33, 12/04/2026). The final answer is delivered as Gemini wrote it, so
                // the block after the last clip reaches the page.
                const graphicsAt = masterStage8Prompt.indexOf('ON-SCREEN GRAPHICS BLOCK');
                const stage8GraphicsTail =
                  batchEndClip >= expectedClips && graphicsAt >= 0
                    ? `\n\nTHIS IS THE LAST PART: right after Clip ${expectedClips}, write the on-screen graphics block ONCE for the WHOLE documentary (all ${expectedClips} scenes, taking the narration excerpts word for word from the ${isEnglishDocStage8 ? 'English' : 'Spanish'} narration table of the first message):\n${masterStage8Prompt.slice(graphicsAt).trim()}`
                    : '';
                const contPrompt = `Continue Stage 8 in 100% PURE ENGLISH starting EXACTLY at Image ${nextStartClip < 10 ? '0' + nextStartClip : nextStartClip} and Clip ${nextStartClip < 10 ? '0' + nextStartClip : nextStartClip} through Image ${batchEndClip} and Clip ${batchEndClip} (out of ${expectedClips} total clips). Do NOT repeat the 9-line operational header or clips 1..${maxGenClipNum}. ${refsLineMatch ? refsLineMatch[0] : ''} ${durLineMatch ? durLineMatch[0] : ''}${sliceBlock}\nKeep the exact single-line format for every Image N (ending in "no text.") and every Clip N ("Clip NN (MM:SS - MM:SS): Create a cinematic {D}-second video showing ... [Duration: {D}s] [Model: Omni 1.2 Flash or Veo 3.1 - Lite [Lower Priority]] fix the name"), honoring every ★ [MANDATORY IMAGE-ONLY STATIC B-ROLL PLATE] row with ONLY "Image NN: ... [Time: MM:SS - MM:SS] [Duration: {D}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...] fix the name" (NO "Clip NN:" line)${
                  hasRealArchiveRows
                    ? ', every ◆ [REAL ARCHIVE PHOTO ROW] with ONLY "Image NN: ... [Real Archive Search: phrase 1 | phrase 2 | phrase 3] [Time: MM:SS - MM:SS] [Duration: {D}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_...] fix the name" (NO "Clip NN:" line and NO [Archive:]/[Support:] tags)'
                    : ''
                }, ${isEnglishDocStage8 ? 'zero narration quotes' : 'zero Spanish words'} inside prompts, zero person proper names, and zero duplicate consecutive settings.${stage8CatalogueReminder}${stage8GraphicsTail}`;
                // Gemini stays in front for every batch (a hidden tab can stop drawing the answer)
                try {
                  chrome.runtime.sendMessage({ type: 'GEMINI_ORDER_TAB_FRONT', stage: 8 }).catch(() => {});
                } catch {}
                reportStatus(
                  'GENERATING',
                  `🔄 Gemini completó hasta el Clip ${maxGenClipNum}/${expectedClips}. Continuando automáticamente desde el Clip ${nextStartClip} al ${batchEndClip}...`,
                  meta
                );
                // Send partial progress snapshot flagged with isPartialContinuation so remote/mobile tracking stays open
                chrome.runtime
                  .sendMessage({
                    type: 'GEMINI_RESPONSE_READY',
                    stageNumber: 8,
                    docId: (meta && meta.docId) || '',
                    remoteCommandId: (meta && meta.remoteCommandId) || '',
                    isPartialContinuation: true,
                    continuationRound: contRound + 1,
                    taskType: meta.taskType,
                    text: combinedStage8,
                    images: [],
                  })
                  .catch(() => {});
                executeSinglePromptOrder({
                  action: 'SEND_PROMPT',
                  docId: (meta && meta.docId) || '',
                  remoteCommandId: (meta && meta.remoteCommandId) || '',
                  forceOverwrite: true,
                  videoName: (meta && meta.targetChatTitle) || '',
                  prompt: contPrompt,
                  rawOriginalStage8Prompt: masterStage8Prompt,
                  stageNumber: 8,
                  expectedClipCount: expectedClips,
                  continuationRound: contRound + 1,
                  prevMaxClipNum: maxGenClipNum,
                  accumulatedStage8Text: combinedStage8,
                  taskType: (meta && meta.taskType) || 'STAGE_GENERATION',
                  enableHighModel: true,
                  enableArgonLow: false,
                  enableCarbonLow: false,
                  preferredModel: 'HELIUM',
                  thinkingLevel: 'HIGH',
                  enableDeepResearch: false,
                  skipModelSwitch: true,
                  sameTabAlreadyPositioned: true,
                  autoSubmit: true,
                  focusTab: false,
                });
                return;
              }
            }

            const prevStage8Text =
              stageNum === 8 ? String((meta && meta.accumulatedStage8Text) || '').trim() : '';
            const resolvedText =
              stageNum === 8 && prevStage8Text
                ? `${prevStage8Text}\n\n${rawTurnText.trim()}`
                : rawTurnText;

            // Gemini sometimes answers a valid order with a generic refusal: retry the order (max 2)
            // instead of handing the refusal to Huellas Master as if it were the result.
            const looksLikeGeminiRefusal =
              String(resolvedText || '').trim().length < 400 &&
              // "…parece que no tengo acceso a ese contenido. Puedes volver a intentarlo…" is the reply Gemini
              // leaves in the chat when a generation fails on its side (seen twice on 12/03/2026 with plain orders)
              /no me han programado|no puedo ayudarte con eso|no puedo ayudar con eso|soy (?:solo )?un modelo de lenguaje|I'm not able to help|I can(?:'|no)t help with that|I'm just a language model|I'm not programmed|parece que no tengo acceso a ese contenido|don(?:'|’)t seem to have access to that content/i.test(
                String(resolvedText || '')
              );
            // Gemini's own failure notice ("An error occurred · Try again") is not an answer either: after six
            // minutes thinking, Video 33's Stage 1 Step 3 ended in it and it was delivered as the result (12/03/2026)
            const failureProbe = String(rawTurnText || '').replace(/\s+/g, ' ').trim();
            const looksLikeGeminiFailure = !isImageOrder && isGeminiFailureTurn(rawTurnText);
            const canRetryThisOrder = Boolean(
              meta && meta.originalOrder && (Number(meta.originalOrder.__phantomRetries) || 0) < 2
            );
            // Helium · High failed once: last try on Helium · Medium (user decision 12/20/2026) before giving up.
            // An order already on the fallback try is not sent again.
            const canTrySecondModel = Boolean(
              meta &&
                meta.originalOrder &&
                (looksLikeGeminiFailure || looksLikeGeminiRefusal) &&
                !meta.originalOrder.__fallbackMediumTried &&
                String(meta.originalOrder.thinkingLevel || '').trim().toUpperCase() !== 'MEDIUM' &&
                !meta.originalOrder.__heliumTried &&
                !meta.originalOrder.__hydrogenTried
            );
            if (canTrySecondModel) {
              isBusyWithOrder = false;
              // __phantomRetries at the limit: Helium · Medium is the last try, it is not resent if it fails too
              const fallbackOrder = {
                ...meta.originalOrder,
                preferredModel: 'HELIUM',
                thinkingLevel: 'MEDIUM',
                enableHighModel: false,
                __fallbackMediumTried: true,
                __heliumTried: true,
                __phantomRetries: 2,
              };
              try {
                chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:helium-medium-retry', data: { stage: meta.stageNumber, failure: looksLikeGeminiFailure, text: String(looksLikeGeminiFailure ? failureProbe : resolvedText).slice(0, 120) } }).catch(() => {});
              } catch {}
              reportStatus(
                'WORKING',
                '🔁 Gemini (Helium · High) falló; último intento con Helium · Medium...',
                { stageNumber: meta.stageNumber }
              );
              // A server order gets more time for this last try, and the server does not retry again after it
              try {
                const retryCmdId = remoteCommandIdOf(meta);
                chrome.runtime
                  .sendMessage({
                    type: 'GEMINI_ORDER_RETRYING',
                    stageNumber: Number(meta.stageNumber) || 0,
                    ...(retryCmdId ? { remoteCommandId: retryCmdId } : {}),
                    model: 'HELIUM',
                  })
                  .catch(() => {});
              } catch {}
              chrome.runtime
                .sendMessage({
                  type: 'GEMINI_NAVIGATE_AND_RESUME',
                  url: window.location.href.split(/[?#]/)[0],
                  order: fallbackOrder,
                })
                .catch(() => {});
              return;
            }
            if (looksLikeGeminiFailure && !canRetryThisOrder) {
              isBusyWithOrder = false;
              clearActiveStageOrderKey(meta);
              try {
                chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:failure-gave-up', data: { stage: meta && meta.stageNumber, text: failureProbe.slice(0, 120) } }).catch(() => {});
              } catch {}
              reportStatus(
                'ERROR',
                `⛔ Gemini dio error al generar la respuesta («${failureProbe.slice(0, 60)}»), también con Helium · Medium. No se guardó nada; vuelve a enviarla más tarde.`,
                meta
              );
              processNextQueuedPrompt();
              return;
            }
            if (
              (looksLikeGeminiRefusal || looksLikeGeminiFailure) &&
              canRetryThisOrder
            ) {
              isBusyWithOrder = false;
              const retryOrder = {
                ...meta.originalOrder,
                __phantomRetries: (Number(meta.originalOrder.__phantomRetries) || 0) + 1,
              };
              try {
                chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:refusal-retry', data: { stage: meta.stageNumber, retry: retryOrder.__phantomRetries, failure: looksLikeGeminiFailure, text: String(looksLikeGeminiFailure ? failureProbe : resolvedText).slice(0, 120) } }).catch(() => {});
              } catch {}
              reportStatus(
                'WORKING',
                looksLikeGeminiFailure
                  ? `🔁 Gemini dio error al generar la respuesta; reenviando la orden (intento ${retryOrder.__phantomRetries + 1} de 3)...`
                  : '🔁 Gemini rechazó la orden sin motivo; reenviándola...',
                { stageNumber: meta.stageNumber }
              );
              chrome.runtime
                .sendMessage({
                  type: 'GEMINI_NAVIGATE_AND_RESUME',
                  url: window.location.href.split(/[?#]/)[0],
                  order: retryOrder,
                })
                .catch(() => {});
              return;
            }

            isBusyWithOrder = false;
            clearActiveStageOrderKey(meta);
            if (isStrictReviewOrderObj(meta) && currentOrderModelWarning) {
              reportStatus('ERROR', `⛔ Revisión descartada: ${currentOrderModelWarning}`, {
                ...meta,
                immediateFail: true,
              });
              processNextQueuedPrompt();
              return;
            }
            const respCmdId = remoteCommandIdOf(meta);
            chrome.runtime
              .sendMessage({
                type: 'GEMINI_RESPONSE_READY',
                stageNumber: meta.stageNumber,
                docId: (meta && meta.docId) || '',
                ...(respCmdId ? { remoteCommandId: respCmdId } : {}),
                taskType: meta.taskType,
                text: resolvedText,
                images: finalLatest.images.length > 0 ? finalLatest.images : latest.images,
                ...(stage11Bundle ? { stage11Bundle } : {}),
              })
              .catch(() => {});
            reportStatus(
              'COMPLETED',
              `¡Respuesta completa de Gemini Web capturada (${resolvedText.length} caracteres) y enviada a Huellas Master!`,
              meta
            );
            if (isDeepResearch && !hasClickedStartResearchPlan) {
              setTimeout(() => {
                reportStatus(
                  'ERROR',
                  '⚠️ Atención: se pidió Deep Research pero Gemini respondió SIN mostrar el plan de investigación ("Start research"). Probablemente Deep Research no quedó activo en este chat; revisa la pestaña de Gemini.',
                  meta
                );
              }, 400);
            }
            if (meta && meta.targetChatTitle) {
              const docTitleNow = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
              const wasNewlyCreatedChat = Boolean(meta.chatState && meta.chatState.isNewChat);
              if (
                wasNewlyCreatedChat ||
                normalizeCompareText(docTitleNow) !== normalizeCompareText(meta.targetChatTitle)
              ) {
                linkAndRenameAfterSubmit(
                  {
                    ...(meta.chatState || {}),
                    targetChatTitle: meta.targetChatTitle,
                    isDeepResearchOrder: Boolean(meta.enableDeepResearch),
                    isNewChat: false,
                    forceRename: wasNewlyCreatedChat,
                  },
                  meta.docId || ''
                ).finally(() => {
                  processNextQueuedPrompt();
                });
                return;
              }
            }
            processNextQueuedPrompt();
          }, 450);
          return;
        }
      }

      // Never cut off a response that is STILL actively streaming fresh characters (up to 40 min absolute safety ceiling)
      if (
        elapsedMs >= maxTimeoutMs &&
        !(stillStreaming && elapsedMs - lastTextGrowthAtMs < 45000 && elapsedMs < 2400000 && !(quickFailStage && maxObservedLen < 200)) &&
        // Still thinking (no answer text yet): the thought titles get shorter and longer, so "no growth" says
        // nothing. Keep waiting up to the 40 min ceiling.
        !(stillStreaming && isThinkingOnlyText(latest.text) && elapsedMs < 2400000 && !quickFailStage)
      ) {
        // Nothing to hand over at the time limit (no answer, or only Gemini's thinking label): before giving
        // up, reload the chat once without resending — the answer may be on Gemini's server and simply never
        // reached this page.
        if (
          canReloadForUnpainted() &&
          !(latest.text && latest.text !== initialLastText && !isThinkingOnlyText(latest.text))
        ) {
          reloadChatWithoutResending('time-limit', hasSubmittedNewUserTurn ? lastUserQueryText : '', {
            elapsedMs,
            responses: currentCount,
            userQueries: currentUserQueryCount,
            stop: stillStreamingRaw,
            thinkingOnly: isThinkingOnlyText(latest.text),
          });
          return;
        }
        clearInterval(activeWatchTimer);
        activeWatchTimer = null;
        window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
        isBusyWithOrder = false;
        clearActiveStageOrderKey(meta);
        const finalLatest = extractLatestGeminiResponse();
        if (isImageOrder && meta && meta.originalOrder && meta.originalOrder.prodOrder) {
          const freshProd = finalLatest.images.filter((u) => u && u !== initialLastImageUrl);
          (async () => {
            if (freshProd.length > 0) {
              let dataUrl = '';
              try {
                dataUrl = await convertGeminiImageUrlToDataUrl(freshProd[freshProd.length - 1]);
              } catch {}
              reportProdOutcome(meta.originalOrder, dataUrl ? { ok: true, dataUrl } : { ok: false, error: 'No se pudo leer la imagen de Gemini.' });
            } else {
              reportProdOutcome(meta.originalOrder, { ok: false, error: `Tiempo agotado esperando la imagen en Gemini Web. ${String(finalLatest.text || '').slice(0, 200)}` });
            }
            processNextQueuedPrompt();
          })();
          return;
        }
        if (isImageOrder) {
          const optLabel = (meta && meta.optionLabel) || 'A';
          const freshImgs = finalLatest.images.filter((u) => u && u !== initialLastImageUrl);
          if (freshImgs.length > 0) {
            (async () => {
              const rawImgUrl = freshImgs[freshImgs.length - 1];
              const dataUrl = await convertGeminiImageUrlToDataUrl(rawImgUrl);
              chrome.runtime
                .sendMessage({
                  type: 'FLOW_THUMBNAIL_CAPTURED',
                  provider: 'GEMINI',
                  option: optLabel,
                  optionLabel: optLabel,
                  imageDataUrl: dataUrl,
                  imageUrl: rawImgUrl,
                  docId: (meta && meta.docId) || '',
                })
                .catch(() => {});
              processNextQueuedPrompt();
            })();
            return;
          }
          chrome.runtime
            .sendMessage({
              type: 'FLOW_GENERATION_FAILED',
              provider: 'GEMINI',
              mediaType: 'THUMBNAILS',
              option: optLabel,
              optionLabel: optLabel,
              attempt: 99,
              prompt: (meta && meta.rawPrompt) || '',
              errorText: 'Tiempo de espera agotado (180s) esperando la imagen en Gemini Web.',
              isProminentPeopleError: false,
              docId: (meta && meta.docId) || '',
            })
            .catch(() => {});
          reportStatus(
            'ERROR',
            '⚠️ Tiempo de espera agotado esperando la miniatura en Gemini Web.',
            meta
          );
          processNextQueuedPrompt();
          return;
        }
        if (!isImageOrder && isThinkingOnlyText(finalLatest.text)) {
          // Time ran out with nothing but Gemini's thinking label: report it instead of saving that as the result
          try {
            chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:timeout-thinking-only', data: { stage: meta && meta.stageNumber, text: String(finalLatest.text).slice(0, 120) } }).catch(() => {});
          } catch {}
          reportStatus(
            'ERROR',
            '⚠️ Gemini seguía pensando y no llegó a escribir la respuesta a tiempo. Vuelve a enviar la orden.',
            meta
          );
          processNextQueuedPrompt();
          return;
        }
        // Stage 980 at its time limit with "Stop" still on and only a thought title (or Gemini's own error / «You
        // stopped this response») is not an answer: a tab left on Neon's thinking header handed 65 characters over
        // as the «complete answer» 12 minutes after its order (Video 35, 12/19/2026)
        if (
          quickFailStage &&
          finalLatest.text &&
          ((isGeminiStillGenerating() && String(finalLatest.text).length < 200) || isGeminiFailureTurn(finalLatest.text))
        ) {
          try {
            chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:timeout-no-answer', data: { stage: meta && meta.stageNumber, len: String(finalLatest.text).length } }).catch(() => {});
          } catch {}
          reportStatus(
            'ERROR',
            '⚠️ Gemini no llegó a escribir la respuesta a tiempo (seguía pensando o dio error). No se guardó nada.',
            meta
          );
          processNextQueuedPrompt();
          return;
        }
        if (finalLatest.text && finalLatest.text !== initialLastText) {
          const stageNum = Number(meta && meta.stageNumber) || 0;
          if (isStrictReviewOrderObj(meta) && currentOrderModelWarning) {
            reportStatus('ERROR', `⛔ Revisión descartada: ${currentOrderModelWarning}`, {
              ...meta,
              immediateFail: true,
            });
            processNextQueuedPrompt();
            return;
          }
          const isStage11Family =
            stageNum === 11 ||
            stageNum === 111 ||
            stageNum === 112 ||
            stageNum === 113 ||
            stageNum === 114;
          const stage11Bundle = isStage11Family ? scanAllStage11ResponsesFromChat() : undefined;
          const timeoutCmdId = remoteCommandIdOf(meta);
          chrome.runtime
            .sendMessage({
              type: 'GEMINI_RESPONSE_READY',
              stageNumber: meta.stageNumber,
              docId: (meta && meta.docId) || '',
              ...(timeoutCmdId ? { remoteCommandId: timeoutCmdId } : {}),
              taskType: meta.taskType,
              text: finalLatest.text,
              images: finalLatest.images,
              ...(stage11Bundle ? { stage11Bundle } : {}),
            })
            .catch(() => {});
        } else {
          // Time ran out and Gemini never wrote anything: say so, instead of ending in silence
          reportStatus(
            'ERROR',
            '⚠️ Gemini no llegó a responder a esta orden. No se guardó nada; vuelve a enviarla.',
            meta
          );
        }
        processNextQueuedPrompt();
      }
    }, 800);
    window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = activeWatchTimer;
  }

  function processNextQueuedPrompt() {
    if (isBusyWithOrder || promptQueue.length === 0) return;
    const nextPayload = promptQueue.shift();
    setTimeout(() => {
      executeSinglePromptOrder(nextPayload);
    }, 1100);
  }

  // ==========================================================================
  // NOTEBOOK "HUELLAS DE LA HUMANIDAD" + 1-CHAT-PER-VIDEO (+ SEPARATE _Deep Research CHAT) DETECTOR & RENAMER
  // ==========================================================================
  const DOC_CHATS_STORAGE_KEY = 'huellas_gemini_doc_chats_v2';

  function loadStoredDocChatMap() {
    try {
      const raw = localStorage.getItem(DOC_CHATS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return window.__HUELLAS_DOC_CHAT_MAP__ || {};
  }

  function saveStoredDocChatEntry(docKey, partialEntry, opts = {}) {
    if (!docKey || !partialEntry) return;
    try {
      const map = loadStoredDocChatMap();
      const existing = map[docKey] || {};
      const canOverwriteExisting = Boolean(
        opts.replacesDeletedChat || opts.authoritativeFromPayload
      );
      const next = { ...existing };

      if (partialEntry.docId) next.docId = partialEntry.docId;
      if (partialEntry.baseVideoName) next.baseVideoName = partialEntry.baseVideoName;

      // Guard MAIN slot: never collide with DEEP_RESEARCH slot and never overwrite an existing mainChatId unless authorized
      if (partialEntry.mainChatId) {
        const incomingMainId = String(partialEntry.mainChatId).trim();
        const currentDeepId = String(
          partialEntry.deepResearchChatId || existing.deepResearchChatId || ''
        ).trim();
        if (incomingMainId && incomingMainId !== currentDeepId) {
          if (!existing.mainChatId || existing.mainChatId === incomingMainId || canOverwriteExisting) {
            next.mainChatId = incomingMainId;
            if (partialEntry.mainChatUrl) next.mainChatUrl = partialEntry.mainChatUrl;
            if (partialEntry.mainChatTitle) next.mainChatTitle = partialEntry.mainChatTitle;
          }
        }
      } else if (partialEntry.mainChatTitle && existing.mainChatId) {
        next.mainChatTitle = partialEntry.mainChatTitle;
      }

      // Guard DEEP_RESEARCH slot: never collide with MAIN slot and never overwrite an existing deepResearchChatId unless authorized
      if (partialEntry.deepResearchChatId) {
        const incomingDeepId = String(partialEntry.deepResearchChatId).trim();
        const currentMainId = String(next.mainChatId || existing.mainChatId || '').trim();
        if (incomingDeepId && incomingDeepId !== currentMainId) {
          if (
            !existing.deepResearchChatId ||
            existing.deepResearchChatId === incomingDeepId ||
            canOverwriteExisting
          ) {
            next.deepResearchChatId = incomingDeepId;
            if (partialEntry.deepResearchChatUrl) {
              next.deepResearchChatUrl = partialEntry.deepResearchChatUrl;
            }
            if (partialEntry.deepResearchChatTitle) {
              next.deepResearchChatTitle = partialEntry.deepResearchChatTitle;
            }
          }
        }
      } else if (partialEntry.deepResearchChatTitle && existing.deepResearchChatId) {
        next.deepResearchChatTitle = partialEntry.deepResearchChatTitle;
      }

      next.updatedAt = Date.now();
      map[docKey] = next;
      window.__HUELLAS_DOC_CHAT_MAP__ = map;
      localStorage.setItem(DOC_CHATS_STORAGE_KEY, JSON.stringify(map));
    } catch {}
  }

  function getStoredDocChatEntry(docKey, baseVideoName) {
    const map = loadStoredDocChatMap();
    if (docKey && map[docKey]) return map[docKey];
    const normBase = normalizeCompareText(baseVideoName);
    if (normBase && map[normBase]) {
      const candidate = map[normBase];
      if (!docKey || !candidate.docId || candidate.docId === docKey) return candidate;
    }
    const vNum = extractVideoNumberToken(baseVideoName);
    if (vNum) {
      for (const k of Object.keys(map)) {
        const entry = map[k];
        if (!entry) continue;
        if (docKey && entry.docId && entry.docId !== docKey) continue;
        if (
          extractVideoNumberToken(entry.baseVideoName || '') === vNum ||
          extractVideoNumberToken(entry.mainChatTitle || '') === vNum
        ) {
          return entry;
        }
      }
    }
    return {};
  }

  function normalizeCompareText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function stripDeepResearchSuffix(str) {
    return String(str || '')
      .replace(/[\s_-]*deep\s*research\s*$/i, '')
      .trim();
  }

  function hasDeepResearchSuffix(str) {
    return /(?:^|[\s_-])deep\s*research\b/i.test(String(str || '').trim());
  }

  function extractVideoNumberToken(str) {
    const m = String(str || '').match(/\bvideo\s*0*(\d+)\b/i);
    return m ? m[1] : '';
  }

  function extractChatIdFromUrl(urlStr) {
    const cleanUrl = String(urlStr || '').split('?')[0].split('#')[0].replace(/\/+$/, '');
    // Match /gem/<gemId>/<chatId>
    const gemChatMatch = cleanUrl.match(/\/gem\/[^/]+\/([a-zA-Z0-9_-]{6,})$/i);
    if (gemChatMatch) return gemChatMatch[1];
    // Match /app/<chatId> (including /u/0/app/<chatId>)
    const appChatMatch = cleanUrl.match(/\/app\/([a-zA-Z0-9_-]{6,})$/i);
    if (appChatMatch) return appChatMatch[1];
    return '';
  }

  function doesTitleMatchTargetVideo(candidateTitle, targetBaseVideoName, wantDeepResearch = false) {
    const rawCand = String(candidateTitle || '').trim();
    const rawTargetBase = stripDeepResearchSuffix(targetBaseVideoName);
    if (!rawCand || !rawTargetBase) return false;

    // Never mix the Main Chat ("[Nombre]") with the Deep Research chat ("[Nombre]_Deep Research")
    const candIsDeep = hasDeepResearchSuffix(rawCand);
    if (Boolean(wantDeepResearch) !== candIsDeep) {
      return false;
    }

    const normCandBase = normalizeCompareText(stripDeepResearchSuffix(rawCand));
    const normTargetBase = normalizeCompareText(rawTargetBase);
    if (!normCandBase || !normTargetBase) return false;

    const candNum = extractVideoNumberToken(rawCand);
    const targetNum = extractVideoNumberToken(rawTargetBase);

    // If the target video has a video number (e.g. "77"), NEVER match a chat with a different number or a generic title without that number
    if (targetNum) {
      if (candNum && candNum === targetNum) {
        return true;
      }
      if (candNum && candNum !== targetNum) {
        return false;
      }
      return normCandBase === normTargetBase;
    }

    if (normCandBase === normTargetBase) {
      return true;
    }
    if (
      normCandBase.length >= 12 &&
      normTargetBase.length >= 12 &&
      (normCandBase.includes(normTargetBase) || normTargetBase.includes(normCandBase))
    ) {
      return true;
    }
    return false;
  }

  async function ensureGeminiSidebarOpen() {
    const sideCandidates = document.querySelectorAll(
      '[data-test-id="conversation"], .conversation-items-container, .conversations-container, bard-sidenav a[href*="/app/"], bard-sidenav a[href*="/gem/"]'
    );
    const hasVisibleSidebar = Array.from(sideCandidates).some((el) => isElementVisibleInDom(el));
    if (hasVisibleSidebar) return;

    const menuBtns = document.querySelectorAll(
      'button[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="Menú principal" i], button[aria-label*="Expand menu" i], button[aria-label*="Menu" i], button[aria-label*="Menú" i]'
    );
    for (const btn of menuBtns) {
      if (isElementVisibleInDom(btn)) {
        btn.click();
        await sleep(380);
        break;
      }
    }
  }

  function getActiveGeminiChatTitleInDom() {
    const headerSelectors = [
      '[data-test-id="conversation-title"]',
      '.conversation-title',
      'conversation-title',
      '[data-test-id="conversation"].selected .conversation-title',
      '[data-test-id="conversation"].selected',
      '.conversation-items-container.selected .conversation-title',
      '.conversation.selected .conversation-title',
      '[aria-selected="true"] .conversation-title',
      'a[aria-current="page"] .conversation-title',
    ];
    for (const sel of headerSelectors) {
      const el = document.querySelector(sel);
      if (el && isElementVisibleInDom(el)) {
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (
          txt &&
          !/^google gemini$/i.test(txt) &&
          !/^gemini$/i.test(txt) &&
          !/^huellas de la humanidad$/i.test(txt)
        ) {
          return txt;
        }
      }
    }
    const docTitle = (document.title || '').replace(/\s*-\s*Google Gemini$/i, '').trim();
    if (
      docTitle &&
      !/^gemini$/i.test(docTitle) &&
      !/^google gemini$/i.test(docTitle) &&
      !/^huellas de la humanidad$/i.test(docTitle)
    ) {
      return docTitle;
    }
    return '';
  }

  function getAllSidebarConversationItems() {
    return Array.from(
      document.querySelectorAll(
        '[data-test-id="conversation"], .conversation-items-container, a[href*="/app/"], a[href*="/gem/"], .conversations-container [role="button"], .conversations-container [role="listitem"], .chat-history-list [role="button"]'
      )
    ).filter((el) => {
      if (!el) return false;
      const href = el.getAttribute('href') || '';
      if (href === '/app' || href === '/u/0/app') return false;
      return true;
    });
  }

  function findChatElementInSidebar(
    targetBaseVideoName,
    targetChatUrl,
    wantDeepResearch = false,
    excludeChatId = ''
  ) {
    const targetChatId = extractChatIdFromUrl(targetChatUrl);
    const allItems = getAllSidebarConversationItems();

    if (targetChatId && targetChatId !== excludeChatId) {
      for (const item of allItems) {
        const href =
          item.getAttribute('href') || item.querySelector?.('a')?.getAttribute('href') || '';
        const jslog = item.getAttribute('jslog') || '';
        if (href.includes(targetChatId) || jslog.includes(targetChatId)) {
          return item;
        }
      }
    }

    if (targetBaseVideoName) {
      for (const item of allItems) {
        const href =
          item.getAttribute('href') || item.querySelector?.('a')?.getAttribute('href') || '';
        const jslog = item.getAttribute('jslog') || '';
        if (excludeChatId && (href.includes(excludeChatId) || jslog.includes(excludeChatId))) {
          continue;
        }
        const titleEl = item.querySelector?.('.conversation-title') || item;
        const txt = (titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && doesTitleMatchTargetVideo(txt, targetBaseVideoName, wantDeepResearch)) {
          return item;
        }
      }
    }
    return null;
  }

  function findActiveOrFirstSidebarConversationItem(targetChatUrl) {
    const targetChatId =
      extractChatIdFromUrl(targetChatUrl) || extractChatIdFromUrl(window.location.href);
    const allItems = getAllSidebarConversationItems();

    // 1. Match by exact chat ID in href or jslog
    if (targetChatId) {
      for (const item of allItems) {
        const href =
          item.getAttribute('href') || item.querySelector?.('a')?.getAttribute('href') || '';
        const jslog = item.getAttribute('jslog') || '';
        if (href.includes(targetChatId) || jslog.includes(targetChatId)) {
          return item;
        }
      }
    }

    // 2. Match ONLY the explicitly selected / activated item in sidebar (NEVER fall back to convItems[0] which could be an unrelated chat!)
    const selectedSelectors = [
      '[data-test-id="conversation"].selected',
      '.conversation-items-container.selected',
      '.conversation.selected',
      '[data-test-id="conversation"][aria-selected="true"]',
      'a[aria-current="page"][href*="/app/"]',
      'a[aria-current="page"][href*="/gem/"]',
      '.mdc-list-item--activated',
    ];
    for (const sel of selectedSelectors) {
      const el = document.querySelector(sel);
      if (el && isElementVisibleInDom(el)) return el;
    }

    return null;
  }

  async function renameGeminiConversationInDom(newTitle, targetChatUrl, docId, options = {}) {
    const cleanNewTitle = String(newTitle || '').trim();
    if (!cleanNewTitle) return false;
    // SAFETY (MODO TRIO consensus): only rename the CURRENT chat when its URL is /gem/<notebookGemId>/<expectedChatId>.
    // Any call without strict notebook ids is refused, so a chat outside "Huellas de la Humanidad" can never be renamed.
    const strictGemId = String(options.strictGemId || '');
    const strictChatId = String(options.strictChatId || '');
    const isStillOnExpectedChat = () => {
      const p = parseGemUrl(window.location.href);
      return Boolean(strictGemId && p.gemId === strictGemId && p.chatId && (!strictChatId || p.chatId === strictChatId));
    };
    if (!isStillOnExpectedChat()) return false;
    targetChatUrl = window.location.href;
    const isDeepResearch =
      Boolean(options.isDeepResearch) || hasDeepResearchSuffix(cleanNewTitle);
    const baseVideoName = stripDeepResearchSuffix(cleanNewTitle);
    const docKey = docId || normalizeCompareText(baseVideoName);

    const fireMouseClick = (el) => {
      if (!el) return;
      try {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
        el.dispatchEvent(new PointerEvent('pointerover', opts));
        el.dispatchEvent(new PointerEvent('pointerenter', opts));
        el.dispatchEvent(new MouseEvent('mouseover', opts));
        el.dispatchEvent(new MouseEvent('mouseenter', opts));
        el.dispatchEvent(new PointerEvent('pointerdown', opts));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new PointerEvent('pointerup', opts));
        el.dispatchEvent(new MouseEvent('mouseup', opts));
        el.click();
      } catch {
        try {
          el.click();
        } catch {}
      }
    };

    try {
      await ensureGeminiSidebarOpen();

      const currentTitle = getActiveGeminiChatTitleInDom();
      if (currentTitle && normalizeCompareText(currentTitle) === normalizeCompareText(cleanNewTitle)) {
        const currentChatId = extractChatIdFromUrl(window.location.href);
        if (docKey && currentChatId) {
          saveStoredDocChatEntry(
            docKey,
            isDeepResearch
              ? {
                  baseVideoName,
                  deepResearchChatId: currentChatId,
                  deepResearchChatUrl: window.location.href,
                  deepResearchChatTitle: cleanNewTitle,
                }
              : {
                  baseVideoName,
                  mainChatId: currentChatId,
                  mainChatUrl: window.location.href,
                  mainChatTitle: cleanNewTitle,
                }
          );
        }
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_CHAT_LINKED',
            docId,
            geminiChatUrl: window.location.href,
            geminiChatTitle: cleanNewTitle,
            isDeepResearch,
          })
          .catch(() => {});
        return true;
      }

      // Locate target conversation row in sidebar ONLY by the exact current chat id (never by title or "selected" heuristics).
      // If not found, the header "conversation actions" menu of the current chat is used (step 1B).
      let sidebarItem = findChatElementInSidebar('', targetChatUrl, isDeepResearch);

      const findRenameMenuItemInOverlay = () => {
        const menuItems = Array.from(
          document.querySelectorAll(
            '.cdk-overlay-container button[data-test-id="rename-button"], .cdk-overlay-container [data-test-id="rename-button"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-item, button[data-test-id="rename-button"], [role="menuitem"], .mat-mdc-menu-item'
          )
        ).filter((el) => el && el.offsetParent !== null);

        return (
          menuItems.find((item) => {
            const txt = (item.innerText || item.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const aria = (item.getAttribute('aria-label') || '').toLowerCase();
            const testId = (item.getAttribute('data-test-id') || '').toLowerCase();
            const hasEditIcon = Boolean(
              item.querySelector(
                'mat-icon[fonticon="edit"], mat-icon[data-mat-icon-name="edit"], mat-icon[fonticon="drive_file_rename_outline"], mat-icon[data-mat-icon-name="drive_file_rename_outline"]'
              ) || /\b(edit|drive_file_rename_outline)\b/.test(txt)
            );
            return (
              testId.includes('rename') ||
              /\b(rename|cambiar\s+nombre|cambiar\s+el\s+nombre|renombrar|editar\s+nombre)\b/i.test(txt) ||
              /\b(rename|cambiar\s+nombre|renombrar)\b/i.test(aria) ||
              hasEditIcon
            );
          }) || null
        );
      };

      let renameOptionEl = null;

      // 1A. Try opening the sidebar conversation row's 3-dots action menu (actions-menu-button / more_vert)
      if (sidebarItem) {
        const rowContainer =
          sidebarItem.closest(
            '.conversation-items-container, [role="listitem"], mat-list-item, .conversation, .conversation-item'
          ) ||
          sidebarItem.parentElement ||
          sidebarItem;

        for (const hoverTarget of [rowContainer, sidebarItem]) {
          if (!hoverTarget) continue;
          try {
            hoverTarget.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
            hoverTarget.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
            hoverTarget.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            hoverTarget.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          } catch {}
        }
        await sleep(180);

        const searchRoots = [rowContainer, rowContainer.parentElement, sidebarItem].filter(Boolean);
        let threeDotsBtn = null;
        for (const root of searchRoots) {
          threeDotsBtn =
            root.querySelector(
              'button[data-test-id="actions-menu-button"], [data-test-id="actions-menu-button"], button.conversation-actions-menu-button, button[aria-label*="More options" i], button[aria-label*="Más opciones" i], button[aria-label*="More" i], button[aria-label*="Más" i], button[aria-label*="Opciones" i], button[mattooltip*="More" i], button[mattooltip*="Más" i]'
            ) ||
            Array.from(root.querySelectorAll('button, [role="button"]')).find((b) => {
              const iconTxt = (b.innerText || b.textContent || '').trim().toLowerCase();
              return (
                Boolean(
                  b.querySelector(
                    'mat-icon[fonticon*="more" i], mat-icon[data-mat-icon-name*="more" i]'
                  )
                ) ||
                iconTxt === 'more_vert' ||
                iconTxt === 'more_horiz'
              );
            });
          if (threeDotsBtn) break;
        }

        if (threeDotsBtn) {
          // Force visible in case CSS hides the 3-dots button until OS hover
          try {
            threeDotsBtn.style.opacity = '1';
            threeDotsBtn.style.visibility = 'visible';
            threeDotsBtn.style.pointerEvents = 'auto';
          } catch {}
          fireMouseClick(threeDotsBtn);
          await sleep(340);
          renameOptionEl = findRenameMenuItemInOverlay();
        }
      }

      // 1B. Fallback: Try top conversation title / actions button in header
      if (!renameOptionEl) {
        const topTitleBtn = document.querySelector(
          'button[data-test-id="conversation-title"], [data-test-id="conversation-title"] button, [data-test-id="conversation-title"][role="button"], .conversation-title-container button, [data-test-id="conversation-actions-button"], button[aria-label*="Conversation actions" i], button[aria-label*="Acciones de la conversación" i]'
        );
        if (topTitleBtn && topTitleBtn.offsetParent !== null) {
          fireMouseClick(topTitleBtn);
          await sleep(340);
          renameOptionEl = findRenameMenuItemInOverlay();
        }
      }

      if (!renameOptionEl) return false;
      if (!isStillOnExpectedChat()) {
        await closeOverlayMenusQuick();
        return false;
      }

      // 2. Click "Rename" / "Cambiar nombre" option
      fireMouseClick(renameOptionEl);
      await sleep(360);
      if (!isStillOnExpectedChat()) return false;

      // 3. Also delegate input filling + confirm click to MAIN world (Angular Zone.js) AND execute in content script
      chrome.runtime
        .sendMessage({
          type: 'GEMINI_MAIN_WORLD_COMPLETE_RENAME',
          newTitle: cleanNewTitle,
        })
        .catch(() => {});

      const activeEl = document.activeElement;
      const isActiveRenameField =
        activeEl &&
        (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
        !activeEl.closest('rich-textarea');

      // Only inputs inside the rename dialog or inside the exact sidebar row (never a generic page input)
      const inputCandidates = Array.from(
        document.querySelectorAll(
          'input[data-test-id="rename-input"], .mat-mdc-dialog-container input, mat-dialog-container input, [role="dialog"] input, .conversation-title-container input'
        )
      )
        .concat(sidebarItem ? Array.from((sidebarItem.closest('.conversation-items-container, [role="listitem"], mat-list-item') || sidebarItem).querySelectorAll('input')) : [])
        .filter((el) => el && el.offsetParent !== null && !el.closest('rich-textarea'));

      const renameInput = isActiveRenameField ? activeEl : inputCandidates[0];
      if (!renameInput) return false;

      renameInput.focus();
      if (typeof renameInput.select === 'function') {
        try {
          renameInput.select();
        } catch {}
      }
      try {
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, cleanNewTitle);
      } catch {}

      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (nativeInputValueSetter) {
        nativeInputValueSetter.call(renameInput, cleanNewTitle);
      } else {
        renameInput.value = cleanNewTitle;
      }
      renameInput.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: 'insertText',
          data: cleanNewTitle,
        })
      );
      renameInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(240);
      if (!isStillOnExpectedChat()) return false;

      // 4. Click Save/Rename button in dialog or press Enter
      const saveBtns = Array.from(
        document.querySelectorAll(
          'button[data-test-id="confirm-button"], button[data-test-id="save-button"], .mat-mdc-dialog-actions button, mat-dialog-actions button, .mat-mdc-dialog-container button, mat-dialog-container button, [role="dialog"] button'
        )
      ).filter((b) => b && b.offsetParent !== null);

      const confirmBtn =
        saveBtns.find((btn) => {
          const bTxt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          const testId = (btn.getAttribute('data-test-id') || '').toLowerCase();
          if (/cancel|cancelar|close|cerrar/i.test(bTxt)) return false;
          return (
            testId.includes('confirm') ||
            testId.includes('save') ||
            /\b(rename|cambiar|renombrar|guardar|save|aceptar|ok|confirm)\b/i.test(bTxt)
          );
        }) ||
        saveBtns.find((btn) => {
          const bTxt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          return bTxt && !/cancel|cancelar|close|cerrar/i.test(bTxt);
        });

      if (confirmBtn) {
        try {
          confirmBtn.disabled = false;
          confirmBtn.removeAttribute('disabled');
        } catch {}
        fireMouseClick(confirmBtn);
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
      }

      await sleep(400);

      const resolvedChatId =
        extractChatIdFromUrl(targetChatUrl) || extractChatIdFromUrl(window.location.href);
      const resolvedUrl = targetChatUrl || window.location.href;
      if (docKey && resolvedChatId) {
        saveStoredDocChatEntry(
          docKey,
          isDeepResearch
            ? {
                baseVideoName,
                deepResearchChatId: resolvedChatId,
                deepResearchChatUrl: resolvedUrl,
                deepResearchChatTitle: cleanNewTitle,
              }
            : {
                baseVideoName,
                mainChatId: resolvedChatId,
                mainChatUrl: resolvedUrl,
                mainChatTitle: cleanNewTitle,
              }
        );
      }

      chrome.runtime
        .sendMessage({
          type: 'GEMINI_CHAT_LINKED',
          docId,
          geminiChatUrl: resolvedUrl,
          geminiChatTitle: cleanNewTitle,
          isDeepResearch,
        })
        .catch(() => {});
      reportStatus(
        'COMPLETED',
        `✏️ Conversación de Gemini renombrada a "${cleanNewTitle}".`,
        { docId }
      );
      return true;
    } catch {
      return false;
    }
  }

  // LEGACY (unused): replaced by linkAndRenameAfterSubmit (single, notebook-scoped rename)
  function legacyScheduleNewChatLinkAndRename(targetChatTitle, docId, isDeepResearchOrder) {
    const cleanTargetTitle = String(targetChatTitle || '').trim();
    const baseVideoName = stripDeepResearchSuffix(cleanTargetTitle);
    const docKey = docId || normalizeCompareText(baseVideoName);
    const ownerToken = `${docKey}::${isDeepResearchOrder ? 'DEEP' : 'MAIN'}`;
    window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ = ownerToken;

    let attempts = 0;
    let hasLinkedUrl = false;
    let hasRenamedSuccessfully = false;

    const timer = setInterval(async () => {
      attempts++;
      if (attempts > 24 || hasRenamedSuccessfully) {
        clearInterval(timer);
        return;
      }

      const currentChatId = extractChatIdFromUrl(window.location.href);
      const hasResponses =
        getModelResponseElements().length > 0 ||
        document.querySelectorAll('user-query, [data-message-author-role="user"]').length > 0;

      if (!currentChatId && !hasResponses) return;

      if (currentChatId && !hasLinkedUrl) {
        hasLinkedUrl = true;
        if (docKey) {
          saveStoredDocChatEntry(
            docKey,
            isDeepResearchOrder
              ? {
                  baseVideoName,
                  deepResearchChatId: currentChatId,
                  deepResearchChatUrl: window.location.href,
                  deepResearchChatTitle: cleanTargetTitle,
                }
              : {
                  baseVideoName,
                  mainChatId: currentChatId,
                  mainChatUrl: window.location.href,
                  mainChatTitle: cleanTargetTitle,
                }
          );
        }
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_CHAT_LINKED',
            docId,
            geminiChatUrl: window.location.href,
            geminiChatTitle: cleanTargetTitle || getActiveGeminiChatTitleInDom(),
            isDeepResearch: isDeepResearchOrder,
          })
          .catch(() => {});
      }

      // Wait at least ~4.5s after submission so Gemini's initial auto-title is created in the sidebar before we rename it
      if (attempts >= 4 && cleanTargetTitle && !hasRenamedSuccessfully) {
        const currentDomTitle = getActiveGeminiChatTitleInDom();
        if (
          currentDomTitle &&
          normalizeCompareText(currentDomTitle) === normalizeCompareText(cleanTargetTitle)
        ) {
          hasRenamedSuccessfully = true;
          clearInterval(timer);
          return;
        }
        const ok = await renameGeminiConversationInDom(
          cleanTargetTitle,
          window.location.href,
          docId,
          {
            isDeepResearch: isDeepResearchOrder,
            isActiveTabChat: true,
          }
        );
        if (ok) {
          hasRenamedSuccessfully = true;
          clearInterval(timer);
        }
      }
    }, 1200);
  }

  // LEGACY (unused since MODO TRIO notebook-scoped flow): kept for reference only
  async function legacyEnsureCorrectVideoChatBeforePrompt(payload) {
    const isDeepResearchOrder = Boolean(payload.enableDeepResearch);
    const rawBaseVideoName = stripDeepResearchSuffix(payload.videoName || '');
    const targetChatTitle = rawBaseVideoName
      ? isDeepResearchOrder
        ? `${rawBaseVideoName}_Deep Research`
        : rawBaseVideoName
      : '';
    const notebookName = String(payload.notebookName || 'Huellas de la Humanidad').trim();
    const docId = String(payload.docId || '').trim();
    const docKey = docId || normalizeCompareText(rawBaseVideoName);
    const desiredOwnerToken = docKey ? `${docKey}::${isDeepResearchOrder ? 'DEEP' : 'MAIN'}` : '';

    const storedEntry = getStoredDocChatEntry(docKey, rawBaseVideoName);
    const mainChatUrl = String(payload.geminiChatUrl || storedEntry.mainChatUrl || '').trim();
    const deepResearchChatUrl = String(
      payload.geminiDeepResearchChatUrl || storedEntry.deepResearchChatUrl || ''
    ).trim();

    const targetChatUrl = isDeepResearchOrder ? deepResearchChatUrl : mainChatUrl;
    const oppositeChatUrl = isDeepResearchOrder ? mainChatUrl : deepResearchChatUrl;

    const currentChatId = extractChatIdFromUrl(window.location.href);
    const targetChatId =
      extractChatIdFromUrl(targetChatUrl) ||
      (isDeepResearchOrder ? storedEntry.deepResearchChatId : storedEntry.mainChatId) ||
      '';
    const oppositeChatId =
      extractChatIdFromUrl(oppositeChatUrl) ||
      (isDeepResearchOrder ? storedEntry.mainChatId : storedEntry.deepResearchChatId) ||
      '';

    const currentDomTitle = getActiveGeminiChatTitleInDom();
    const currentDomIsDeep = hasDeepResearchSuffix(currentDomTitle);
    const existingMessagesInCurrentTab =
      getModelResponseElements().length +
      document.querySelectorAll('user-query, [data-message-author-role="user"]').length;

    if (!rawBaseVideoName && !targetChatUrl) {
      return { isNewChat: false, targetChatTitle: '', isDeepResearchOrder };
    }

    // Case 1: Already inside the target chat for this documentary and mode (Main vs _Deep Research)
    const isExactChatIdMatch = Boolean(
      targetChatId && currentChatId && targetChatId === currentChatId
    );
    const isTitleMatchForSameMode = Boolean(
      rawBaseVideoName &&
        currentDomTitle &&
        doesTitleMatchTargetVideo(currentDomTitle, rawBaseVideoName, isDeepResearchOrder) &&
        (!oppositeChatId || currentChatId !== oppositeChatId)
    );
    const isAlreadyOwnedByThisDocAndMode = Boolean(
      desiredOwnerToken &&
        window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ === desiredOwnerToken &&
        (currentChatId || existingMessagesInCurrentTab > 0) &&
        (!oppositeChatId || currentChatId !== oppositeChatId) &&
        currentDomIsDeep === isDeepResearchOrder
    );

    if (isExactChatIdMatch || isTitleMatchForSameMode || isAlreadyOwnedByThisDocAndMode) {
      window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ = desiredOwnerToken;
      if (docKey && currentChatId) {
        saveStoredDocChatEntry(
          docKey,
          isDeepResearchOrder
            ? {
                baseVideoName: rawBaseVideoName,
                deepResearchChatId: currentChatId,
                deepResearchChatUrl: window.location.href,
                deepResearchChatTitle: targetChatTitle || currentDomTitle,
              }
            : {
                baseVideoName: rawBaseVideoName,
                mainChatId: currentChatId,
                mainChatUrl: window.location.href,
                mainChatTitle: targetChatTitle || currentDomTitle,
              }
        );
      }
      chrome.runtime
        .sendMessage({
          type: 'GEMINI_CHAT_LINKED',
          docId,
          geminiChatUrl: window.location.href,
          geminiChatTitle: targetChatTitle || currentDomTitle,
          isDeepResearch: isDeepResearchOrder,
        })
        .catch(() => {});

      if (
        targetChatTitle &&
        currentDomTitle &&
        normalizeCompareText(currentDomTitle) !== normalizeCompareText(targetChatTitle)
      ) {
        await renameGeminiConversationInDom(targetChatTitle, window.location.href, docId, {
          isDeepResearch: isDeepResearchOrder,
          isActiveTabChat: true,
        });
      }
      return { isNewChat: false, targetChatTitle, isDeepResearchOrder };
    }

    // Case 2: Search Gemini sidebar for an existing chat of this video & mode (Main vs _Deep Research)
    await ensureGeminiSidebarOpen();
    const existingChatItem = findChatElementInSidebar(
      rawBaseVideoName,
      targetChatUrl,
      isDeepResearchOrder,
      oppositeChatId
    );
    if (existingChatItem) {
      reportStatus(
        'WORKING',
        `🔍 Cambiando automáticamente al chat "${targetChatTitle}" en Gemini...`,
        { stageNumber: payload.stageNumber }
      );
      existingChatItem.click();
      await sleep(1500);
      window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ = desiredOwnerToken;
      const switchedChatId = extractChatIdFromUrl(window.location.href);
      if (docKey && switchedChatId) {
        saveStoredDocChatEntry(
          docKey,
          isDeepResearchOrder
            ? {
                baseVideoName: rawBaseVideoName,
                deepResearchChatId: switchedChatId,
                deepResearchChatUrl: window.location.href,
                deepResearchChatTitle: targetChatTitle,
              }
            : {
                baseVideoName: rawBaseVideoName,
                mainChatId: switchedChatId,
                mainChatUrl: window.location.href,
                mainChatTitle: targetChatTitle,
              }
        );
      }
      chrome.runtime
        .sendMessage({
          type: 'GEMINI_CHAT_LINKED',
          docId,
          geminiChatUrl: window.location.href,
          geminiChatTitle: targetChatTitle,
          isDeepResearch: isDeepResearchOrder,
        })
        .catch(() => {});

      const domTitleAfterSwitch = getActiveGeminiChatTitleInDom();
      if (
        targetChatTitle &&
        domTitleAfterSwitch &&
        normalizeCompareText(domTitleAfterSwitch) !== normalizeCompareText(targetChatTitle)
      ) {
        await renameGeminiConversationInDom(targetChatTitle, window.location.href, docId, {
          isDeepResearch: isDeepResearchOrder,
          isActiveTabChat: true,
        });
      }
      return { isNewChat: false, targetChatTitle, isDeepResearchOrder };
    }

    // Case 3: No chat exists yet for this video & mode:
    // Both the Main Chat ("[Nombre]") AND the Deep Research chat ("[Nombre]_Deep Research") MUST be created INSIDE the Notebook "Huellas de la Humanidad"!
    const normNotebook = normalizeCompareText(notebookName);
    const isCurrentlyInTargetNotebook = () => {
      if (/\/gem\/[a-zA-Z0-9_-]+/i.test(window.location.href)) return true;
      const mainSelectors = [
        'bot-info-card',
        '.bot-name',
        '[data-test-id="bot-name"]',
        'header',
        'zero-state',
        'hall-of-fame',
        'main',
      ];
      for (const sel of mainSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const n of nodes) {
          if (!isElementVisibleInDom(n)) continue;
          const t = normalizeCompareText(n.innerText || n.textContent || '');
          if (t.includes(normNotebook) || t.includes('huellas de la humanidad')) {
            return true;
          }
        }
      }
      return false;
    };

    // If current tab is ALREADY an empty new chat inside the Notebook "Huellas de la Humanidad", reuse it directly!
    if (existingMessagesInCurrentTab === 0 && !currentChatId && isCurrentlyInTargetNotebook()) {
      window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ = desiredOwnerToken;
      return { isNewChat: true, targetChatTitle, isDeepResearchOrder };
    }

    reportStatus(
      'WORKING',
      isDeepResearchOrder
        ? `🔬 Abriendo nueva conversación dentro del Notebook "${notebookName}" para "${targetChatTitle}"...`
        : `📓 Entrando al Notebook "${notebookName}" para crear el chat único "${targetChatTitle}"...`,
      { stageNumber: payload.stageNumber }
    );

    let notebookClicked = false;
    try {
      const hwNotebook = await chrome.runtime.sendMessage({
        type: 'GEMINI_HARDWARE_OPEN_NOTEBOOK_NEW_CHAT',
        notebookName,
      });
      if (hwNotebook && hwNotebook.ok) {
        notebookClicked = true;
      }
    } catch {}

    if (!notebookClicked) {
      await ensureGeminiSidebarOpen();
      const sidebarLinks = Array.from(
        document.querySelectorAll(
          'a[href*="/gem/"], bard-sidenav a, bard-sidenav button, bard-sidenav [role="button"], bard-sidenav [role="listitem"], a, button, [role="button"]'
        )
      );
      for (const el of sidebarLinks) {
        if (!isElementVisibleInDom(el)) continue;
        if (el.closest('[data-test-id="conversation"], .conversation-items-container')) continue;
        const txt = normalizeCompareText(el.innerText || el.textContent || '');
        if (txt === normNotebook || (txt.includes('huellas de la humanidad') && txt.length < 45)) {
          const href = el.getAttribute('href') || el.querySelector?.('a')?.getAttribute('href') || '';
          if (href && href.includes('/gem/')) {
            try {
              localStorage.setItem('huellas_gemini_notebook_url', new URL(href, window.location.origin).href);
            } catch {}
          }
          el.click();
          notebookClicked = true;
          await sleep(1300);
          break;
        }
      }
    }

    if (!notebookClicked) {
      let savedGemUrl = '';
      try {
        savedGemUrl = localStorage.getItem('huellas_gemini_notebook_url') || '';
      } catch {}
      const currentGemRootMatch = window.location.href.match(/(https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/gem\/[a-zA-Z0-9_-]+)/i);
      const targetGemRootUrl = savedGemUrl || (currentGemRootMatch ? currentGemRootMatch[1] : '');
      if (targetGemRootUrl) {
        window.location.href = targetGemRootUrl;
        await sleep(1600);
      }
    }

    // Wait up to 2.5s for any old messages from the previous chat to clear from the DOM
    let clearWait = 0;
    while (getModelResponseElements().length > 0 && clearWait < 8) {
      await sleep(300);
      clearWait++;
    }

    window.__HUELLAS_CURRENT_TAB_CHAT_OWNER__ = desiredOwnerToken;
    return { isNewChat: true, targetChatTitle, isDeepResearchOrder };
  }

  // ==========================================================================
  // NOTEBOOK-SCOPED FLOW (MODO TRIO consensus: Opus + Gemini Pro + Gemini Flash)
  // 1) Enter Notebook "Huellas de la Humanidad" (/gem/<gemId>)  2) look ONLY at its chats (/gem/<gemId>/<chatId>)
  // 3) reuse "<Video>[_Deep Research]" (exact title or saved chat id) or create a new chat inside the notebook
  // 4) single safe rename once the URL is /gem/<gemId>/<chatId>   5) navigation by URL is done by background.js
  //    (chrome.tabs.update + resume) so a page reload never loses the order.
  // ==========================================================================
  function parseGemUrl(url) {
    try {
      const u = new URL(String(url || ''), 'https://gemini.google.com');
      const m = u.pathname.match(/^\/(?:u\/\d+\/)?gem\/([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]{6,}))?\/?$/);
      if (!m) return { gemId: '', chatId: '' };
      return { gemId: m[1], chatId: m[2] || '' };
    } catch {
      return { gemId: '', chatId: '' };
    }
  }

  function buildGemRootUrl(anyGemUrl) {
    try {
      const u = new URL(String(anyGemUrl || ''), 'https://gemini.google.com');
      const m = u.pathname.match(/^(\/(?:u\/\d+\/)?gem\/[a-zA-Z0-9_-]+)/);
      return m ? `https://gemini.google.com${m[1]}` : '';
    } catch {
      return '';
    }
  }

  async function closeOverlayMenusQuick() {
    try {
      document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing').forEach((b) => b.click());
      (document.activeElement || document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
      );
    } catch {}
    await sleep(150);
  }

  async function getSavedNotebookInfo() {
    let url = '';
    try {
      const st = await chrome.storage.local.get('huellasNotebookUrl');
      url = (st && st.huellasNotebookUrl) || '';
    } catch {}
    if (!url) {
      try {
        url = localStorage.getItem('huellas_gemini_notebook_url') || '';
      } catch {}
    }
    const rootUrl = buildGemRootUrl(url);
    const gemId = parseGemUrl(rootUrl).gemId;
    return gemId ? { gemId, rootUrl } : { gemId: '', rootUrl: '' };
  }

  async function saveNotebookRootUrl(anyGemUrl) {
    const rootUrl = buildGemRootUrl(anyGemUrl);
    if (!rootUrl) return;
    try {
      await chrome.storage.local.set({ huellasNotebookUrl: rootUrl });
    } catch {}
    try {
      localStorage.setItem('huellas_gemini_notebook_url', rootUrl);
    } catch {}
  }

  function countChatMessages() {
    return (
      getModelResponseElements().length +
      document.querySelectorAll('user-query, [data-message-author-role="user"]').length
    );
  }

  async function waitForUrl(pred, timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred(window.location.href)) return true;
      await sleep(200);
    }
    return pred(window.location.href);
  }

  // Chats that belong to the notebook: ONLY links whose href is /gem/<gemId>/<chatId>
  function listNotebookChats(gemId) {
    const out = [];
    const seen = new Set();
    document.querySelectorAll('a[href*="/gem/"]').forEach((a) => {
      const p = parseGemUrl(a.getAttribute('href'));
      if (!gemId || p.gemId !== gemId || !p.chatId || seen.has(p.chatId)) return;
      seen.add(p.chatId);
      const titleEl = a.querySelector('.conversation-title, [class*="title"]') || a;
      out.push({
        el: a,
        chatId: p.chatId,
        title: (titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ').trim(),
      });
    });
    return out;
  }

  function findNotebookRootLink(gemId) {
    return (
      Array.from(document.querySelectorAll('a[href*="/gem/"]')).find((a) => {
        const p = parseGemUrl(a.getAttribute('href'));
        return p.gemId === gemId && !p.chatId;
      }) || null
    );
  }

  async function requestNavigateAndResume(url, payload) {
    const resumeCount = Number(payload.__resumeCount || 0);
    if (resumeCount >= 3) return false;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'GEMINI_NAVIGATE_AND_RESUME',
        url,
        order: { ...payload, __resumeCount: resumeCount + 1 },
      });
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  }

  async function openNotebookViaSidebar(notebookName) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'GEMINI_HARDWARE_OPEN_NOTEBOOK_NEW_CHAT',
        notebookName,
      });
      if (!res || !res.ok) return '';
    } catch {
      return '';
    }
    const ok = await waitForUrl((u) => Boolean(parseGemUrl(u).gemId), 6000);
    if (!ok) return '';
    await saveNotebookRootUrl(window.location.href);
    return parseGemUrl(window.location.href).gemId;
  }

  // (superseded by the /notebook/<uuid> flow verified live on gemini.google.com)
  async function gemScopedEnsureCorrectVideoChat_unused(payload) {
    const isDeepResearchOrder = Boolean(payload.enableDeepResearch);
    const baseVideoName = stripDeepResearchSuffix(payload.videoName || '');
    const targetChatTitle = baseVideoName
      ? isDeepResearchOrder
        ? `${baseVideoName}_Deep Research`
        : baseVideoName
      : '';
    const notebookName = String(payload.notebookName || 'Huellas de la Humanidad').trim();
    const docId = String(payload.docId || '').trim();
    const docKey = docId || normalizeCompareText(baseVideoName);
    const stage = { stageNumber: payload.stageNumber };

    // STEP 1: be inside the Notebook "Huellas de la Humanidad"
    let nb = await getSavedNotebookInfo();
    let cur = parseGemUrl(window.location.href);

    if (!nb.gemId || cur.gemId !== nb.gemId) {
      reportStatus('WORKING', `📓 Entrando al Notebook "${notebookName}"...`, stage);
      let entered = false;
      if (nb.gemId) {
        // SPA click on the notebook link if visible (no reload)
        const rootLink = findNotebookRootLink(nb.gemId);
        if (rootLink) {
          rootLink.click();
          entered = await waitForUrl((u) => parseGemUrl(u).gemId === nb.gemId, 5000);
        }
      } else {
        const gid = await openNotebookViaSidebar(notebookName);
        if (gid) {
          nb = await getSavedNotebookInfo();
          entered = parseGemUrl(window.location.href).gemId === nb.gemId;
        }
      }
      if (!entered) {
        if (nb.gemId && (await requestNavigateAndResume(nb.rootUrl, payload))) {
          return { navigating: true };
        }
        return {
          abort: true,
          reason: nb.gemId
            ? `No se pudo entrar al Notebook "${notebookName}".`
            : `No se encontró el Notebook "${notebookName}" en la barra lateral de Gemini. Ábrelo una vez manualmente en esta pestaña (la extensión aprenderá su dirección) y vuelve a intentarlo.`,
        };
      }
      cur = parseGemUrl(window.location.href);
      await sleep(900);
    }

    // STEP 2: look ONLY at the notebook's chats for this video's conversation
    const stored = getStoredDocChatEntry(docKey, baseVideoName) || {};
    const storedUrl = String(
      (isDeepResearchOrder
        ? payload.geminiDeepResearchChatUrl || stored.deepResearchChatUrl
        : payload.geminiChatUrl || stored.mainChatUrl) || ''
    );
    const oppositeUrl = String(
      (isDeepResearchOrder
        ? payload.geminiChatUrl || stored.mainChatUrl
        : payload.geminiDeepResearchChatUrl || stored.deepResearchChatUrl) || ''
    );
    const sp = parseGemUrl(storedUrl);
    const oppositeChatId = parseGemUrl(oppositeUrl).chatId;
    let targetChatId = sp.gemId === nb.gemId && sp.chatId !== oppositeChatId ? sp.chatId : '';
    const notebookChats = listNotebookChats(nb.gemId);
    if (!targetChatId && targetChatTitle) {
      const wanted = normalizeCompareText(targetChatTitle);
      const match = notebookChats.find(
        (c) => c.chatId !== oppositeChatId && normalizeCompareText(c.title) === wanted
      );
      if (match) targetChatId = match.chatId;
    }
    try {
      console.log('[Huellas] Notebook chats:', { gemId: nb.gemId, targetChatTitle, targetChatId, chats: notebookChats.map((c) => `${c.title} (${c.chatId})`) });
    } catch {}

    if (targetChatId) {
      if (cur.chatId === targetChatId) {
        return { isNewChat: false, targetChatTitle, isDeepResearchOrder, gemId: nb.gemId, chatId: targetChatId };
      }
      reportStatus('WORKING', `🔍 Abriendo la conversación "${targetChatTitle}" dentro del Notebook...`, stage);
      const link = notebookChats.find((c) => c.chatId === targetChatId);
      if (link) {
        link.el.click();
        const ok = await waitForUrl((u) => {
          const p = parseGemUrl(u);
          return p.gemId === nb.gemId && p.chatId === targetChatId;
        }, 6000);
        if (ok) {
          await sleep(1500);
          return { isNewChat: false, targetChatTitle, isDeepResearchOrder, gemId: nb.gemId, chatId: targetChatId };
        }
      }
      const chatUrl = `${nb.rootUrl}/${targetChatId}`;
      if (await requestNavigateAndResume(chatUrl, payload)) return { navigating: true };
      return { abort: true, reason: `No se pudo abrir la conversación "${targetChatTitle}" del Notebook.` };
    }

    // STEP 3: create a NEW chat inside the notebook
    if (cur.gemId === nb.gemId && !cur.chatId && countChatMessages() === 0) {
      return { isNewChat: true, targetChatTitle, isDeepResearchOrder, gemId: nb.gemId, chatId: '' };
    }
    reportStatus('WORKING', `✨ Creando la conversación "${targetChatTitle}" dentro del Notebook "${notebookName}"...`, stage);
    const rootLink = findNotebookRootLink(nb.gemId);
    if (rootLink) {
      rootLink.click();
      const ok = await waitForUrl((u) => {
        const p = parseGemUrl(u);
        return p.gemId === nb.gemId && !p.chatId;
      }, 5000);
      if (ok) {
        for (let i = 0; i < 12 && countChatMessages() > 0; i++) await sleep(250);
        if (countChatMessages() === 0) {
          return { isNewChat: true, targetChatTitle, isDeepResearchOrder, gemId: nb.gemId, chatId: '' };
        }
      }
    }
    if (await requestNavigateAndResume(nb.rootUrl, payload)) return { navigating: true };
    return { abort: true, reason: 'No se pudo crear una conversación nueva dentro del Notebook.' };
  }

  // Single link + rename, only for the chat of THIS order inside the notebook
  async function gemLinkAndRename_unused(chatState, docId) {
    if (!chatState || !chatState.gemId) return;
    const gemId = chatState.gemId;
    const title = String(chatState.targetChatTitle || '').trim();
    const isDeep = Boolean(chatState.isDeepResearchOrder);
    const ok = await waitForUrl((u) => {
      const p = parseGemUrl(u);
      return p.gemId === gemId && Boolean(p.chatId);
    }, 45000);
    if (!ok) return;
    const p = parseGemUrl(window.location.href);
    if (chatState.chatId && p.chatId !== chatState.chatId) return;
    const chatId = p.chatId;
    const chatUrl = window.location.href.split(/[?#]/)[0];
    const baseVideoName = stripDeepResearchSuffix(title);
    const docKey = docId || normalizeCompareText(baseVideoName);
    if (docKey) {
      saveStoredDocChatEntry(
        docKey,
        isDeep
          ? { baseVideoName, deepResearchChatId: chatId, deepResearchChatUrl: chatUrl, deepResearchChatTitle: title }
          : { baseVideoName, mainChatId: chatId, mainChatUrl: chatUrl, mainChatTitle: title }
      );
    }
    chrome.runtime
      .sendMessage({ type: 'GEMINI_CHAT_LINKED', docId, geminiChatUrl: chatUrl, geminiChatTitle: title, isDeepResearch: isDeep })
      .catch(() => {});
    if (!title) return;
    // Let Gemini assign its automatic title first, then rename ONCE (one retry)
    await sleep(chatState.isNewChat ? 6000 : 1500);
    for (let attempt = 0; attempt < 2; attempt++) {
      const currentTitle = getActiveGeminiChatTitleInDom();
      if (currentTitle && normalizeCompareText(currentTitle) === normalizeCompareText(title)) return;
      const renamed = await renameGeminiConversationInDom(title, chatUrl, docId, {
        isDeepResearch: isDeep,
        strictGemId: gemId,
        strictChatId: chatId,
      });
      if (renamed) return;
      await sleep(8000);
    }
  }

  // ---- Deep Research: plan -> "Start research" -> final report ----
  // Verified live: Spanish UI shows "Empezar la investigación" inside <deep-research-confirmation-widget>
  const START_RESEARCH_RE =
    /\b((?:iniciar|empezar|comenzar)\s+(?:la\s+|a\s+)?investiga(?:ci[oó]n|r)|start\s+(?:the\s+)?research|begin\s+research)\b/i;

  function findStartResearchButtonScoped() {
    // Video 35 (12/15/2026): the Deep Research chat already held the plan of an earlier order with its own
    // "Start research". Only a button written AFTER the latest prompt belongs to the order being watched; an
    // older plan's button must never be pressed (it would start a second investigation).
    const userTurns = document.querySelectorAll('user-query, [data-message-author-role="user"]');
    const lastUserTurn = userTurns.length ? userTurns[userTurns.length - 1] : null;
    const isUsable = (b) => {
      if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      if (b.closest('bard-sidenav, side-navigation, .cdk-overlay-container')) return false;
      if (
        lastUserTurn &&
        !lastUserTurn.contains(b) &&
        b.compareDocumentPosition(lastUserTurn) & Node.DOCUMENT_POSITION_FOLLOWING
      )
        return false;
      const r = b.getBoundingClientRect();
      return r.width > 4 && r.height > 4;
    };
    const matches = (b) =>
      START_RESEARCH_RE.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()) ||
      START_RESEARCH_RE.test(b.getAttribute('aria-label') || '') ||
      /start-research|confirm-research/i.test(b.getAttribute('data-test-id') || '');
    const responses = getModelResponseElements();
    const last = responses.length ? responses[responses.length - 1] : null;
    const widgets = Array.from(document.querySelectorAll('deep-research-confirmation-widget'));
    const lastWidget = widgets.length ? widgets[widgets.length - 1] : null;
    const scopes = [lastWidget, ...(last ? [last, last.parentElement] : [])];
    for (const scope of scopes) {
      if (!scope) continue;
      const found = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((b) => isUsable(b) && matches(b));
      if (found.length) return found[found.length - 1];
    }
    // Fallback: the most recent matching button in the conversation (never sidebar/overlays)
    const all = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => isUsable(b) && matches(b));
    return all.length ? all[all.length - 1] : null;
  }

  const GEMINI_BREAK_REMINDER_RE =
    /try a short break|chatting with gemini for a while|t[oó]mate un (?:breve |peque[nñ]o )?descanso|haz una (?:breve |peque[nñ]a )?pausa|llevas (?:un buen )?rato (?:hablando|chateando)/i;
  const GEMINI_BREAK_DISMISS_RE = /^(?:got it|ok|okay|entendido|de acuerdo|vale)$/i;
  let geminiBreakReminderLoggedAt = 0;
  function dismissGeminiBreakReminder(reason) {
    try {
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((btn) => {
        const label = (btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!label || !GEMINI_BREAK_DISMISS_RE.test(label)) return false;
        const r = btn.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      });
      for (const btn of buttons) {
        let box = btn.parentElement;
        for (let depth = 0; box && depth < 8; depth++, box = box.parentElement) {
          const text = (box.innerText || box.textContent || '').replace(/\s+/g, ' ');
          if (text.length > 1500) break;
          if (GEMINI_BREAK_REMINDER_RE.test(text)) {
            btn.click();
            if (Date.now() - geminiBreakReminderLoggedAt > 30000) {
              geminiBreakReminderLoggedAt = Date.now();
              try {
                chrome.runtime
                  .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:break-reminder-dismissed', data: { reason: reason || '', hidden: document.hidden, text: text.slice(0, 120) } })
                  .catch(() => {});
              } catch {}
            }
            return true;
          }
        }
      }
    } catch {}
    return false;
  }

  // Production in Gemini web: the outcome of an image / video order (or why there is none) goes to the Mac's queue
  // A Gemini tab in the background does not finish drawing pictures or videos (Video 35, 12/15/2026: «Creating your
  // image» for 6 minutes until the tab was brought to the front): the background keeps it drawn (focus emulation,
  // as since 2.9.40) for the whole order and lets it go at the end
  let prodKeepDrawnTimer = null;
  function stopProdKeepDrawn(release) {
    if (prodKeepDrawnTimer) clearInterval(prodKeepDrawnTimer);
    prodKeepDrawnTimer = null;
    if (release) {
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'prod-order-end', delayMs: 3000 }).catch(() => {});
      } catch {}
    }
  }
  function startProdKeepDrawn(order) {
    stopProdKeepDrawn(false);
    const ping = () => {
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_PROD_KEEP_DRAWN', stage: order.stageNumber, ms: 150000 }).catch(() => {});
      } catch {}
    };
    ping();
    prodKeepDrawnTimer = setInterval(() => {
      if (!isBusyWithOrder && activeWatchTimer === null) {
        stopProdKeepDrawn(true);
        return;
      }
      ping();
    }, 60000);
  }
  const prodOutcomesSent = new Set();
  function reportProdOutcome(order, outcome) {
    if (!order || !order.prodOrder) return;
    const id = String(order.remoteCommandId || order.commandId || '');
    // one outcome per order, whatever path reports it first
    if (!id || prodOutcomesSent.has(id)) return;
    prodOutcomesSent.add(id);
    if (currentProdOrder && String(currentProdOrder.remoteCommandId || currentProdOrder.commandId || '') === id) currentProdOrder = null;
    stopProdKeepDrawn(true);
    if (!outcome.ok) {
      clearActiveStageOrderKey(order);
    }
    try {
      chrome.runtime
        .sendMessage({
          type: 'GEMINI_PROD_RESULT',
          commandId: String(order.remoteCommandId || order.commandId || ''),
          kind: String(order.prodKind || ''),
          ...outcome,
        })
        .catch(() => {});
    } catch {}
  }

  // The files given to the composer are uploaded by Gemini before the order can go: wait until every preview is
  // there and nothing in the prompt box is still loading
  async function waitForComposerUploads(expected, timeoutMs) {
    const started = Date.now();
    const input = findPromptInput();
    // the prompt box's own area: the nearest ancestor (up to 7 levels) that also holds the file box
    let root = null;
    for (let el = input ? input.parentElement : null, depth = 0; el && depth < 7; el = el.parentElement, depth++) {
      if (el.querySelector('input[type=file]')) {
        root = el;
        break;
      }
    }
    if (!root) root = (input && input.closest('input-area-v2, .input-area-container, .input-area, fieldset, form')) || null;
    if (!root) return { done: false, previews: 0, ms: 0, why: 'no prompt area' };
    const busyNow = () =>
      Boolean(
        root.querySelector(
          '[role="progressbar"], mat-progress-spinner, mat-spinner, mat-progress-bar, .mdc-circular-progress, [class*="uploading" i], [class*="loading-spinner" i]'
        )
      );
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && !el.closest('model-response, user-query');
    };
    // pictures and players of the attachments; a chip with a file name counts when there is no picture (a video)
    const previews = () => {
      const media = Array.from(root.querySelectorAll('img, video')).filter(visible).length;
      const cardsWithoutPicture = Array.from(root.querySelectorAll('[data-test-id*="file" i], [class*="file-preview" i]')).filter(
        (el) => visible(el) && !el.querySelector('img, video') && !el.closest('[data-test-id*="file" i] [data-test-id*="file" i]')
      ).length;
      return media + cardsWithoutPicture;
    };
    let calmTicks = 0;
    let seen = 0;
    while (Date.now() - started < timeoutMs) {
      await sleep(700);
      dismissGeminiBreakReminder('upload');
      seen = previews();
      if (Date.now() - started > 2500 && !busyNow()) calmTicks += 1;
      else calmTicks = 0;
      if (calmTicks >= 3 && seen >= expected) return { done: true, previews: seen, ms: Date.now() - started };
      // Gemini may draw fewer previews than files (one card for several): enough after 30 s calm with at least one
      if (calmTicks >= 3 && seen >= 1 && Date.now() - started > 30000) return { done: true, previews: seen, ms: Date.now() - started, partial: true };
    }
    return { done: false, previews: seen, ms: Date.now() - started };
  }

  // A «Create video» order: Gemini answers with a player once the video is ready (2-4 min). Its file goes to the Mac.
  const VIDEO_REFUSAL_RE =
    /\b(?:limits?|limited|quota|too many requests|a lot of requests|try again (?:later|tomorrow)|reached your|one video at a time|can(?:no|')t (?:create|generate|make)|unable to (?:create|generate)|violat\w*|polic(?:y|ies)|no puedo (?:crear|generar)|l[ií]mites?|demasiadas solicitudes|un v[ií]deo a la vez|already (?:generating|creating) a video|ya (?:est[aá]s|estoy) (?:generando|creando) un v[ií]deo)|\(1155\)/i;
  const VIDEO_LIMIT_RE = /\b(?:limits?|limited|quota|too many requests|a lot of requests|try again (?:later|tomorrow)|reached your|l[ií]mites?|demasiadas solicitudes)|\(1155\)/i;
  // A picture of the automatic production (initial image of a clip, or a reference). The general watcher waits for
  // its «new turn» check, which Gemini's switch from /image to /app/<chat> breaks: the picture was there in 1 minute
  // and only seen at the 8-minute time-out (12/15/2026, clip 21 of Video 35). This one looks only at the page: a new
  // large picture in Gemini's answer, Gemini no longer generating, the same picture for 3 seconds.
  function watchGeminiProdImageOrder(meta) {
    const order = (meta && meta.originalOrder) || {};
    const startedAt = Date.now();
    const MAX_MS = 7 * 60 * 1000; // inside the Mac's 8 minutes (counted from the order, ~40 s before this)
    // A stalled picture: Gemini makes one in 40-110 s, but about one order in two stayed at «Creating your image»
    // until the 7 minutes ran out, and the chat kept an empty answer (12/16/2026, Video 35: 5 of 7 stalled chats
    // were empty in Gemini afterwards; with the tab in front too). Past 2.5 minutes the order is sent again in a
    // new chat (twice at most), on the first try's clock so that it stays inside the Mac's 8 minutes.
    const STALL_MS = 150 * 1000;
    const RESEND_NEEDS_MS = 130 * 1000; // a new chat, the settings, the send and a slow picture
    const resends = Math.max(0, Number(order.__prodImageResends) || 0);
    const firstStartedAt = Math.min(startedAt, Number(order.__prodImageFirstAt) || startedAt);
    // An answer in words is sent again too (Gemini's short failure answers «I'm having a hard time fulfilling your
    // request», «I encountered an error doing what you asked», or words instead of the picture), never a usage
    // limit (the Mac waits for that one)
    const PROD_IMAGE_FAILURE_RE =
      /(?:having (?:a hard time|trouble) (?:fulfilling|completing|with)|encounter(?:ed|ing) an? (?:error|issue|problem)|something went wrong|an error occurred|could you try again)/i;
    let finished = false;
    let busyStep = false;
    let candidate = '';
    let candidateSince = 0;
    let lastText = '';
    let lastChangeAt = Date.now();
    let lastStatusAt = 0;
    const srcOf = (i) => String(i.currentSrc || i.src || '');
    const bigAnswerPictures = () =>
      Array.from(document.querySelectorAll('model-response img')).filter(
        (i) => !i.closest('user-query') && i.complete && i.naturalWidth >= 700 && i.naturalHeight >= 400 && srcOf(i)
      );
    const before = new Set(bigAnswerPictures().map(srcOf));
    const end = (outcome, statusText) => {
      if (finished) return;
      finished = true;
      clearInterval(activeWatchTimer);
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      isBusyWithOrder = false;
      clearActiveStageOrderKey(meta || order);
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_MAIN_WORLD_DESELECT_CREATE_IMAGE' }).catch(() => {});
      } catch {}
      reportProdOutcome(order, outcome);
      reportStatus('WORKING', statusText, meta);
      try {
        chrome.runtime
          .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:prod-image-end', data: { ok: outcome.ok, error: outcome.error || '', ms: Date.now() - startedAt, bytes: outcome.dataUrl ? outcome.dataUrl.length : 0 } })
          .catch(() => {});
      } catch {}
      processNextQueuedPrompt();
    };
    const canResend = (now) => resends < 2 && firstStartedAt + MAX_MS - now > RESEND_NEEDS_MS;
    const resend = (why, now, text) => {
      if (finished) return;
      finished = true;
      clearInterval(activeWatchTimer);
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      isBusyWithOrder = false;
      const retryOrder = { ...order, __prodImageResends: resends + 1, __prodImageFirstAt: firstStartedAt };
      try {
        chrome.runtime
          .sendMessage({
            type: 'HUELLAS_DEBUG_LOG',
            event: 'gemini:prod-image-resend',
            data: { why, resend: resends + 1, ms: now - startedAt, totalMs: now - firstStartedAt, text: String(text || '').slice(0, 120), tabUrl: location.href },
          })
          .catch(() => {});
      } catch {}
      reportStatus(
        'WORKING',
        why === 'stalled'
          ? `🔁 Gemini se quedó atascado creando la imagen (${Math.round((now - startedAt) / 1000)} s); se pide otra vez en un chat nuevo...`
          : `🔁 Gemini contestó sin la imagen («${String(text || '').slice(0, 80)}»); se pide otra vez en un chat nuevo...`,
        meta
      );
      const giveUp = (error) => {
        reportProdOutcome(order, { ok: false, error });
        processNextQueuedPrompt();
      };
      try {
        chrome.runtime
          .sendMessage({ type: 'GEMINI_NAVIGATE_AND_RESUME', url: 'https://gemini.google.com/app', order: retryOrder })
          .then((r) => {
            if (!r || !r.ok) giveUp(`Gemini se atascó creando la imagen y no se pudo pedir otra vez (${(r && r.error) || 'sin respuesta'}).`);
          })
          .catch(() => giveUp('Gemini se atascó creando la imagen y no se pudo pedir otra vez.'));
      } catch {
        giveUp('Gemini se atascó creando la imagen y no se pudo pedir otra vez.');
      }
    };
    reportStatus('GENERATING', '🖼️ Gemini está creando la imagen (Create image)...', meta);
    activeWatchTimer = setInterval(async () => {
      if (finished || busyStep) return;
      const now = Date.now();
      dismissGeminiBreakReminder('prod-image');
      const generating = isGeminiStillGenerating();
      const fresh = bigAnswerPictures().filter((i) => !before.has(srcOf(i)));
      const pick = fresh.length ? fresh[fresh.length - 1] : null;
      if (pick && !generating) {
        const src = srcOf(pick);
        if (src !== candidate) {
          candidate = src;
          candidateSince = now;
          return;
        }
        if (now - candidateSince < 3000) return;
        busyStep = true;
        let dataUrl = '';
        try {
          dataUrl = await convertGeminiImageUrlToDataUrl(src);
        } catch {}
        if (dataUrl && /^data:image\//.test(dataUrl)) {
          end({ ok: true, dataUrl }, `🖼️ Imagen creada en Gemini Web (${pick.naturalWidth}×${pick.naturalHeight}) y enviada a la Mac.`);
        } else {
          end({ ok: false, error: 'No se pudo leer la imagen de Gemini.' }, '⚠️ No se pudo leer la imagen de Gemini.');
        }
        return;
      }
      // an answer in words and no picture (a refusal, Gemini's usage limit): only once Gemini shows its copy/like bar
      // under it (while the picture is drawn the answer holds just the thought's title and «Gemini said», and Gemini
      // does not count as generating: 12/15/2026, clip 21 was taken for a refusal after 20 s)
      const answers = getModelResponseElements();
      const last = answers.length ? answers[answers.length - 1] : null;
      const text = last ? String(last.innerText || '').replace(/\s+/g, ' ').trim() : '';
      const words = text.replace(/\b(?:Gemini said|Gemini dijo|Show thinking|Mostrar razonamiento|Edit|Editar)\b/gi, ' ').replace(/\s+/g, ' ').trim();
      if (text !== lastText) {
        lastText = text;
        lastChangeAt = now;
      }
      if (
        !pick &&
        !generating &&
        last &&
        hasResponseFooterActionBar(last) &&
        !hasPendingImageGenerationInResponse(last) &&
        words.length > 60 &&
        now - lastChangeAt > 15000 &&
        now - startedAt > 45000
      ) {
        // words and no picture: Gemini's failure answers, or a plain chat order taken as a question
        if (!VIDEO_LIMIT_RE.test(text) && canResend(now)) {
          resend(PROD_IMAGE_FAILURE_RE.test(text) ? 'failure' : 'words-only', now, text);
          return;
        }
        end(
          { ok: false, error: text.slice(0, 400), rateLimited: VIDEO_LIMIT_RE.test(text) },
          `⚠️ Gemini no hizo la imagen: "${text.slice(0, 140)}"`
        );
        return;
      }
      if (!pick && now - startedAt > STALL_MS && canResend(now)) {
        resend('stalled', now, text);
        return;
      }
      if (now - firstStartedAt > MAX_MS) {
        end(
          { ok: false, error: `Gemini no terminó la imagen en 7 minutos${resends ? ` (pedida ${resends + 1} veces)` : ''}.` },
          '⚠️ Gemini no terminó la imagen en 7 minutos.'
        );
        return;
      }
      if (now - lastStatusAt > 30000) {
        lastStatusAt = now;
        reportStatus('GENERATING', `🖼️ Gemini sigue creando la imagen (${Math.round((now - firstStartedAt) / 60000)} min)...`, meta);
      }
    }, 1000);
    window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = activeWatchTimer;
  }

  function watchGeminiVideoOrder(initialCount, meta) {
    const order = (meta && meta.originalOrder) || {};
    const startedAt = Date.now();
    const MAX_MS = 14 * 60 * 1000;
    let finished = false;
    let busyStep = false;
    let lastText = '';
    let lastChangeAt = Date.now();
    let lastStatusAt = 0;
    const end = (outcome, statusText) => {
      if (finished) return;
      finished = true;
      clearInterval(activeWatchTimer);
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      isBusyWithOrder = false;
      clearActiveStageOrderKey(meta || order);
      reportProdOutcome(order, outcome);
      reportStatus('WORKING', statusText, meta);
      try {
        chrome.runtime
          .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:prod-video-end', data: { ok: outcome.ok, error: outcome.error || '', ms: Date.now() - startedAt, bytes: outcome.dataUrl ? outcome.dataUrl.length : 0 } })
          .catch(() => {});
      } catch {}
      processNextQueuedPrompt();
    };
    reportStatus('GENERATING', '🎬 Gemini está creando el video de 10 s (tarda 2-4 minutos)...', meta);
    const srcOf = (v) => String(v.currentSrc || v.src || '');
    const videosBefore = new Set(Array.from(document.querySelectorAll('video')).map(srcOf).filter(Boolean));
    activeWatchTimer = setInterval(async () => {
      if (finished || busyStep) return;
      const now = Date.now();
      dismissGeminiBreakReminder('video');
      const fresh = getModelResponseElements().slice(initialCount);
      const last = fresh.length ? fresh[fresh.length - 1] : null;
      const vids = last ? Array.from(last.querySelectorAll('video')).filter((v) => v.currentSrc || v.src) : [];
      // (the player may also be drawn outside the answer: any new video of the page, never one in the user's message)
      const pageNew = Array.from(document.querySelectorAll('video')).filter(
        (v) =>
          srcOf(v) &&
          !videosBefore.has(srcOf(v)) &&
          !v.closest('user-query, bard-sidenav, side-navigation, rich-textarea, input-area-v2, media-gen-template-card') &&
          fresh.length > 0
      );
      const vid = vids.length ? vids[vids.length - 1] : pageNew.length ? pageNew[pageNew.length - 1] : null;
      if (vid) {
        busyStep = true;
        // a finished clip: its length is known (a loading placeholder has none); up to 20 s for it
        for (let i = 0; i < 20 && !(Number(vid.duration) >= 3); i++) await sleep(1000);
        const vw = Number(vid.videoWidth) || 0;
        const vh = Number(vid.videoHeight) || 0;
        if (vw > 0 && vh > 0) {
          const wantPortrait = /(?:^|[\s_-])(9\s*[:x×]\s*16|portrait|vertical)(?:$|[\s_-])/i.test(String(order.aspectRatio || ''));
          const orientationOk = wantPortrait ? vh > vw : vw > vh;
          if (!orientationOk) {
            const actualKind = vh > vw ? 'vertical' : vw > vh ? 'horizontal' : 'cuadrado';
            end(
              {
                ok: false,
                error: `Gemini devolvió ${vw}×${vh} (${actualKind}) pero se pidió ${wantPortrait ? '9:16 (vertical)' : '16:9 (horizontal)'}.`,
              },
              '⚠️ Video de Gemini con orientación incorrecta.'
            );
            return;
          }
        }
        const readOnce = async (src) => {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 60000);
          try {
            const resp = await fetch(src, /^blob:/.test(src) ? { signal: ctl.signal } : { credentials: 'include', signal: ctl.signal });
            if (!resp.ok) return '';
            const blob = await resp.blob();
            if (blob.size < 150 * 1024) return '';
            const url = await new Promise((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
              reader.onerror = () => resolve('');
              reader.readAsDataURL(blob);
            });
            // a blob without its type is still the MP4 (the Mac checks the file itself)
            return String(url || '').replace(/^data:(?:application\/octet-stream)?;base64,/, 'data:video/mp4;base64,');
          } catch {
            return '';
          } finally {
            clearTimeout(timer);
          }
        };
        let src = String(vid.currentSrc || vid.src || '');
        let dataUrl = '';
        // blob: and https: both read here: Gemini's https address (contribution.usercontent.google.com) answers the
        // page with its cookies, never the extension's background (12/15/2026, clip 9 of Video 35: «Failed to fetch»)
        for (let tryNo = 0; tryNo < 3 && !dataUrl && /^(blob:|https?:)/.test(src); tryNo++) {
          if (tryNo > 0) {
            await sleep(3000);
            // the player may have been drawn again: its newest copy is read
            const again = getModelResponseElements().slice(initialCount);
            const lastAgain = again.length ? again[again.length - 1] : null;
            const v2 = lastAgain ? Array.from(lastAgain.querySelectorAll('video')).filter((v) => srcOf(v)).pop() : null;
            if (v2) src = srcOf(v2);
          }
          if (/^(blob:|https?:)/.test(src)) dataUrl = await readOnce(src);
        }
        if (dataUrl && /^data:video\//.test(dataUrl)) {
          end({ ok: true, dataUrl }, `🎬 Video creado en Gemini Web (${Math.round(dataUrl.length / 1398101)} MB) y enviado a la Mac.`);
        } else if (/^https?:/.test(src)) {
          // last resort: the background tries the web address itself
          end({ ok: true, url: src }, '🎬 Video creado en Gemini Web; la extensión intenta descargarlo.');
        } else {
          end({ ok: false, error: 'No se pudo leer el video de Gemini.' }, '⚠️ No se pudo leer el video de Gemini.');
        }
        return;
      }
      const text = last ? String(last.innerText || '').replace(/\s+/g, ' ').trim() : '';
      if (text !== lastText) {
        lastText = text;
        lastChangeAt = now;
      }
      // A refusal or Gemini's usage limit: said in words, with no video and nothing being made
      if (text && VIDEO_REFUSAL_RE.test(text) && !isGeminiStillGenerating() && now - lastChangeAt > 8000) {
        end(
          { ok: false, error: text.slice(0, 400), rateLimited: VIDEO_LIMIT_RE.test(text) && !/one video at a time|un v[ií]deo a la vez|already (?:generating|creating) a video|ya (?:est[aá]s|estoy) (?:generando|creando)/i.test(text) },
          `⚠️ Gemini no hizo el video: "${text.slice(0, 140)}"`
        );
        return;
      }
      if (now - lastStatusAt > 30000) {
        lastStatusAt = now;
        reportStatus('GENERATING', `🎬 Gemini sigue creando el video (${Math.round((now - startedAt) / 60000)} min)...`, meta);
      }
      if (now - startedAt > MAX_MS) {
        end({ ok: false, error: `Gemini no terminó el video en 14 minutos. ${text.slice(0, 200)}` }, '⚠️ Gemini no terminó el video a tiempo.');
      }
    }, 2500);
    window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = activeWatchTimer;
  }

  async function clickStartResearch() {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const btn = findStartResearchButtonScoped();
      if (!btn) return true; // nothing to click (already started)
      try {
        btn.scrollIntoView({ block: 'center' });
      } catch {}
      await sleep(250);
      let hw = null;
      try {
        hw = await chrome.runtime.sendMessage({ type: 'GEMINI_HARDWARE_CLICK_START_RESEARCH' });
      } catch {}
      if (!hw || !hw.clicked) {
        try {
          btn.click();
        } catch {}
      }
      for (let i = 0; i < 15; i++) {
        await sleep(200);
        const still = findStartResearchButtonScoped();
        if (!still || isDeepResearchActivelyBrowsing() || isGeminiStillGenerating()) return true;
        // Verified 12/03/2026 (Video 33): with the Gemini tab hidden the debugger click reports "clicked" but
        // never reaches the button, while a plain DOM click starts the research at once. So when the button is
        // still there a moment after the hardware click, press it in the page too.
        if (i === 3 && hw && hw.clicked) {
          try {
            chrome.runtime
              .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:start-research-dom-click', data: { attempt, hidden: document.hidden } })
              .catch(() => {});
          } catch {}
          try {
            still.click();
          } catch {}
        }
      }
    }
    return !findStartResearchButtonScoped();
  }

  function extractDeepResearchReport() {
    const latest = extractLatestGeminiResponse();
    // Verified live: the report is rendered ONLY inside <deep-research-immersive-panel> (inside <immersive-panel>).
    // Never use generic [class*="immersive"] containers: one of them wraps the whole chat history.
    const panels = Array.from(document.querySelectorAll('deep-research-immersive-panel')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 50 && r.height > 50;
    });
    const panel = panels.length ? panels[panels.length - 1] : null;
    if (panel) {
      // Verified live: the clean report body is the panel's message-content / .markdown-main-panel
      // (the panel's root also contains toolbar text like "Contents · Share & Export · Create").
      const bodies = Array.from(panel.querySelectorAll('.markdown-main-panel, message-content')).filter(
        (b) => !b.closest('[class*="thinking" i], thinking-panel, [data-test-id*="thinking" i]')
      );
      let body = null;
      bodies.forEach((b) => {
        if (!body || (b.textContent || '').length > (body.textContent || '').length) body = b;
      });
      // Clone-walk extraction (verified live 12/20/2026): live body.innerText drops <source-footnote>
      // <sup data-turn-source-index="N"> citations (leaving broken "\n." breaks) AND truncates unpainted
      // background reports (e.g. 6,031 vs 26,857 chars). Cloning preserves full DOM text and inline [N].
      let text = '';
      if (body) {
        try {
          const clone = body.cloneNode(true);
          clone.querySelectorAll('source-footnote').forEach((fn) => {
            const sup = fn.querySelector('[data-turn-source-index]') || fn;
            const idx = String(sup.getAttribute('data-turn-source-index') || '').trim();
            fn.replaceWith(document.createTextNode(idx ? `[${idx}]` : ''));
          });
          clone.querySelectorAll('sup[data-turn-source-index]').forEach((sup) => {
            const idx = String(sup.getAttribute('data-turn-source-index') || '').trim();
            sup.replaceWith(document.createTextNode(idx ? `[${idx}]` : ''));
          });
          clone
            .querySelectorAll(
              'button, mat-icon, svg, script, style, source-inline-chips, source-inline-chip, [class*="thinking" i], thinking-panel, [data-test-id*="thinking" i]'
            )
            .forEach((n) => n.remove());
          const drBlockTags = new Set([
            'P',
            'DIV',
            'LI',
            'UL',
            'OL',
            'PRE',
            'CODE-BLOCK',
            'BLOCKQUOTE',
            'H1',
            'H2',
            'H3',
            'H4',
            'H5',
            'H6',
            'TR',
            'HR',
            'SECTION',
            'ARTICLE',
            'TABLE',
            'THEAD',
            'TBODY',
          ]);
          const pieces = [];
          const walkDr = (node) => {
            if (!node) return;
            if (node.nodeType === Node.TEXT_NODE) {
              pieces.push(node.nodeValue || '');
              return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const tag = node.tagName ? node.tagName.toUpperCase() : '';
            if (tag === 'BR') {
              pieces.push('\n');
              return;
            }
            if (tag === 'TD' || tag === 'TH') {
              if (pieces.length && !pieces[pieces.length - 1].endsWith('\n') && !pieces[pieces.length - 1].endsWith(' | ')) {
                pieces.push(' | ');
              }
              for (let i = 0; i < node.childNodes.length; i++) walkDr(node.childNodes[i]);
              return;
            }
            const isBlock = drBlockTags.has(tag);
            if (isBlock && pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
              pieces.push('\n');
            }
            for (let i = 0; i < node.childNodes.length; i++) walkDr(node.childNodes[i]);
            if (isBlock && pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
              pieces.push('\n');
            }
          };
          walkDr(clone);
          text = pieces
            .join('')
            .replace(/\r\n/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .replace(/\n[ \t]*([.,;:])/g, '$1')
            .replace(/[ \t]+([.,;:])/g, '$1')
            .trim();
        } catch {}
        if (!text) text = (body.innerText || '').trim();
      }
      const hasReportActions = Array.from(panel.querySelectorAll('button, [role="button"]')).some((b) => {
        const s = `${b.innerText || ''} ${b.getAttribute('aria-label') || ''}`;
        return /\b(export|exportar|docs|share|compartir|copy|copiar|download|descargar)\b/i.test(s);
      });
      return { text, images: latest.images || [], fromPanel: true, hasReportActions };
    }
    return { text: String(latest.text || ''), images: latest.images || [], fromPanel: false, hasReportActions: false };
  }

  function extractDeepResearchReport_unused() {
    const latest = extractLatestGeminiResponse();
    let best = { text: String(latest.text || ''), images: latest.images || [], fromPanel: false };
    const panelSel =
      'immersive-panel, deep-research-immersive-panel, extended-response-panel, [class*="immersive"], [data-test-id*="immersive"], [class*="research-report"], [class*="deep-research-report"]';
    document.querySelectorAll(panelSel).forEach((el) => {
      if (el.closest('bard-sidenav, .cdk-overlay-container, rich-textarea')) return;
      const r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 50) return;
      const t = (el.innerText || '').trim();
      if (t.length > best.text.length) best = { text: t, images: best.images, fromPanel: true };
    });
    const scope = best.fromPanel ? document : latest.element || document;
    const hasReportActions = Array.from(scope.querySelectorAll('button, [role="button"]')).some((b) => {
      const s = `${b.innerText || ''} ${b.getAttribute('aria-label') || ''}`;
      return /\b(export|exportar|docs|share|compartir|copy|copiar)\b/i.test(s);
    });
    return { ...best, hasReportActions };
  }

  function watchDeepResearchOrder(initialCount, initialLastText, meta) {
    const startedAt = Number(meta && meta.resumeStartedAt) || Date.now();
    // 120 min (aligned with the 2 h ceiling in background.js and server.ts; 60 min expired on Video 36)
    const MAX_TOTAL_MS = 120 * 60 * 1000;
    // 20 min (12 until 12/15/2026): with a long order the plan can take several minutes, a tab left in the
    // background is painted late, and on Video 35 the plan showed up after the 12-minute error with no one watching
    const MAX_PLAN_WAIT_MS = 20 * 60 * 1000;
    const PLAN_LATE_WARN_MS = 12 * 60 * 1000;
    let planLateWarned = false;
    const initialUserQueries = Number(meta && meta.initialUserQueries) || 0;
    let phase = 'WAIT_PLAN';
    let planClickedAt = 0;
    let startClickFailedAt = 0;
    let planText = '';
    if (meta && meta.resumeResearching) {
      phase = 'RESEARCHING';
      planClickedAt = Date.now() - 60000;
    }
    let lastText = '';
    let lastChangeAt = Date.now();
    let responseSeenAt = 0;
    let lastStatusAt = 0;
    let busyStep = false;
    // Plan recovery: a Gemini tab in the background can stay on "Generating research plan" after the plan is
    // ready (11/25/2026, Video 32, fixed then by a reload). Since 12/08/2026 the tab is only woken, never
    // reloaded, before "Start research": a reload while the plan was still being written made Gemini start the
    // order again in a new chat (Video 34). planReloads now counts those wake-ups.
    let planReloads = Number(meta && meta.planReloads) || 0;
    const waitPlanSince = meta && meta.resumeWaitPlan ? Date.now() : startedAt;
    let waitPlanSinceWake = 0;
    const MAX_PLAN_RELOADS = 3;
    // Same freeze at the END: the report finishes but a background tab never repaints it, so the watcher never
    // sees "done". If the page DOM does not change at all for 8 min while researching, reload this chat tab
    // (the research runs on Google's side; the watcher resumes in RESEARCHING and captures the report).
    let researchReloads = Number(meta && meta.researchReloads) || 0;
    const MAX_RESEARCH_RELOADS = 4;
    const RESEARCH_FROZEN_MS = 8 * 60 * 1000;
    let domSig = -1;
    let domSigChangedAt = Date.now();
    let domSigCheckedAt = 0;

    const finish = (ok, text, images, message) => {
      clearInterval(activeWatchTimer);
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      isBusyWithOrder = false;
      clearActiveStageOrderKey(meta);
      chrome.storage.local
        .remove(['huellasDeepResearchActiveUntil', 'huellasActiveDeepResearch'])
        .catch(() => {});
      if (ok) {
        if (isStrictReviewOrderObj(meta) && currentOrderModelWarning) {
          reportStatus('ERROR', `⛔ Revisión descartada: ${currentOrderModelWarning}`, {
            ...meta,
            immediateFail: true,
          });
          processNextQueuedPrompt();
          return;
        }
        const drCmdId = remoteCommandIdOf(meta);
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_RESPONSE_READY',
            stageNumber: meta.stageNumber,
            docId: (meta && meta.docId) || '',
            ...(drCmdId ? { remoteCommandId: drCmdId } : {}),
            taskType: meta.taskType,
            text,
            images: images || [],
          })
          .catch(() => {});
        reportStatus('COMPLETED', message, meta);
        if (meta && meta.targetChatTitle) {
          // ALWAYS re-rename after the report: Gemini replaces the title with its own auto-title when research
          // finishes, and document.title may already show our name only locally (not saved in Gemini).
          linkAndRenameAfterSubmit(
            {
              ...(meta.chatState || {}),
              targetChatTitle: meta.targetChatTitle,
              isDeepResearchOrder: true,
              isNewChat: false,
              forceRename: true,
            },
            meta.docId || ''
          ).finally(() => {
            processNextQueuedPrompt();
          });
          return;
        }
      } else {
        reportStatus('ERROR', message, meta);
      }
      processNextQueuedPrompt();
    };

    // Persist the running order so the watcher can resume if this tab reloads/re-injects during the research
    let returnedToFirstChat = Boolean(meta && meta.returnedToFirstChat);
    const persistActiveOrder = (chatPathOverride) => {
      const chatPath = chatPathOverride
        ? chatPathOverride
        : /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.pathname)
        ? window.location.pathname
        : '';
      return chrome.storage.local
        .set({
          huellasDeepResearchActiveUntil: startedAt + MAX_TOTAL_MS + 5 * 60 * 1000,
          huellasActiveDeepResearch: {
            startedAt,
            chatPath,
            phase,
            planReloads,
            researchReloads,
            returnedToFirstChat,
            meta: {
              stageNumber: meta && meta.stageNumber,
              taskType: meta && meta.taskType,
              docId: (meta && meta.docId) || '',
              targetChatTitle: (meta && meta.targetChatTitle) || '',
              chatState: (meta && meta.chatState) || {},
            },
          },
        })
        .catch(() => {});
    };
    persistActiveOrder();
    let lastPersistAt = Date.now();

    reportStatus('GENERATING', '🔬 Deep Research: esperando que Gemini cree el plan de investigación...', meta);

    // Gemini moving this order to ANOTHER chat id is how the duplicate investigation showed itself (Video 34):
    // say so once, so a second running investigation is noticed at once instead of later in the sidebar.
    let watchedChatPath = /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.pathname)
      ? window.location.pathname
      : '';
    let chatSwitchReported = false;
    let firstChatPath = watchedChatPath;
    let waitTextNow = '';
    let waitTextChangedAt = Date.now();
    activeWatchTimer = setInterval(async () => {
      if (busyStep) return;
      const now = Date.now();
      dismissGeminiBreakReminder('deep-research');
      const pathNow = /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.pathname)
        ? window.location.pathname
        : '';
      if (pathNow && !watchedChatPath) watchedChatPath = pathNow;
      if (pathNow && !firstChatPath) firstChatPath = pathNow;
      if (pathNow && watchedChatPath && pathNow !== watchedChatPath && !chatSwitchReported) {
        chatSwitchReported = true;
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:deep-research-chat-changed', data: { stage: meta && meta.stageNumber, from: watchedChatPath, to: pathNow, phase } }).catch(() => {});
        } catch {}
        reportStatus(
          'GENERATING',
          `⚠️ Gemini pasó esta investigación a otro chat (${watchedChatPath.split('/').pop()} → ${pathNow.split('/').pop()}). Revisa en el Notebook que no haya dos investigaciones de este documental.`,
          meta
        );
        watchedChatPath = pathNow;
        // The documentary keeps the link it got at send time unless told the old chat is gone: mark the order so
        // the link made when the report is captured replaces it with this chat (the old one was dead on Video 34)
        try {
          if (meta) meta.chatState = { ...((meta && meta.chatState) || {}), replacesDeletedChat: true };
        } catch {}
        persistActiveOrder();
      }
      if (now - lastPersistAt > 20000) {
        lastPersistAt = now;
        persistActiveOrder();
      }
      if (now - startedAt > MAX_TOTAL_MS) {
        finish(false, '', [], '⛔ Deep Research superó 120 minutos sin un informe final. No se rellenó nada en la página.');
        return;
      }

      if (phase === 'WAIT_PLAN') {
        const submitted =
          document.querySelectorAll('user-query, [data-message-author-role="user"]').length > initialUserQueries;
        if (!submitted && now - startedAt < 20000) return;
        const btn = findStartResearchButtonScoped();
        if (btn) {
          // A failed press no longer ends the order: keep the watcher alive, retry every 30 s and carry on as
          // soon as the research starts (also when the button is pressed by hand), until the plan time limit.
          if (startClickFailedAt && now - startClickFailedAt < 30000) return;
          if (startClickFailedAt && now - startedAt > MAX_PLAN_WAIT_MS) {
            finish(false, '', [], '⛔ Se creó el plan pero no se pudo pulsar "Start research" en Gemini. Púlsalo manualmente; no se rellenó nada.');
            return;
          }
          busyStep = true;
          planText = extractDeepResearchReport().text || '';
          reportStatus('GENERATING', '📋 Plan de investigación creado. Pulsando "Start research"...', meta);
          const started = await clickStartResearch();
          busyStep = false;
          if (!started) {
            startClickFailedAt = Date.now();
            reportStatus(
              'GENERATING',
              '⚠️ No se pudo pulsar "Start research" en Gemini; se reintenta cada 30 s. Si lo pulsas a mano, el informe se recogerá igual.',
              meta
            );
            return;
          }
          startClickFailedAt = 0;
          phase = 'RESEARCHING';
          planClickedAt = Date.now();
          lastText = '';
          lastChangeAt = Date.now();
          persistActiveOrder(); // a later reload must resume in RESEARCHING, never wait for the plan again
          reportStatus('GENERATING', '🚀 "Start research" pulsado. Gemini Deep Research está investigando (puede tardar varios minutos)...', meta);
          return;
        }
        // Research already browsing sources (started by hand, auto-started without "Start research" button,
        // or before a reload): no plan button to wait for.
        const hasOpenDrPanel = Array.from(document.querySelectorAll('deep-research-immersive-panel')).some(
          (el) => el.getBoundingClientRect().width > 50
        );
        if (submitted && (startClickFailedAt || hasOpenDrPanel || isDeepResearchActivelyBrowsing())) {
          phase = 'RESEARCHING';
          planClickedAt = now;
          lastText = '';
          lastChangeAt = now;
          persistActiveOrder();
          return;
        }
        const onChatUrl = /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.pathname);
        // Video 35 (12/15/2026): Gemini moved the page to another chat (6f02… → 56c6…) that stayed "generating"
        // with nothing in it, while the plan was written in the FIRST chat. If the new chat still has no plan a
        // few minutes after the first wake-up, go back to the first chat once and look for the plan there (the
        // watcher resumes in WAIT_PLAN after the page loads).
        if (
          submitted &&
          chatSwitchReported &&
          !returnedToFirstChat &&
          firstChatPath &&
          pathNow &&
          pathNow !== firstChatPath &&
          planReloads >= 1 &&
          now - (waitPlanSinceWake || waitPlanSince) >= 120000 &&
          now - startedAt < MAX_PLAN_WAIT_MS - 60000
        ) {
          busyStep = true;
          returnedToFirstChat = true;
          try {
            chrome.runtime
              .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:deep-research-back-to-first-chat', data: { stage: meta && meta.stageNumber, from: pathNow, to: firstChatPath } })
              .catch(() => {});
          } catch {}
          reportStatus(
            'GENERATING',
            `🔁 El plan no aparece en el chat nuevo (${pathNow.split('/').pop()}); volviendo al primer chat (${firstChatPath.split('/').pop()}) para buscarlo allí...`,
            meta
          );
          clearInterval(activeWatchTimer);
          activeWatchTimer = null;
          window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
          try {
            await persistActiveOrder(firstChatPath);
          } catch {}
          window.location.assign(`${window.location.origin}${firstChatPath}`);
          return;
        }
        // The plan is late: wake the tab (focus emulation, or the tab in front) instead of reloading it.
        // Reloading BEFORE the plan exists made Gemini start the order over in a NEW chat (Video 34, 12/08/2026:
        // reload of /app/681a… at 2.5 min, Gemini switched to /app/0be9… and wrote a second plan there, so two
        // investigations ran). A reload is only safe once "Start research" was pressed (RESEARCHING below).
        if (
          submitted &&
          onChatUrl &&
          planReloads < MAX_PLAN_RELOADS &&
          now - (waitPlanSinceWake || waitPlanSince) >= (planReloads ? 180000 : 150000) &&
          now - startedAt < MAX_PLAN_WAIT_MS - 30000
        ) {
          busyStep = true;
          planReloads += 1;
          try {
            chrome.runtime
              .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:deep-research-plan-wake', data: { stage: meta && meta.stageNumber, wake: planReloads, hidden: document.hidden, generating: isGeminiStillGenerating() } })
              .catch(() => {});
          } catch {}
          reportStatus(
            'GENERATING',
            `👁️ El plan de investigación tarda en aparecer; despertando la pestaña de Gemini sin recargarla (intento ${planReloads}/${MAX_PLAN_RELOADS}). Si ves el plan, puedes pulsar "Start research" a mano.`,
            meta
          );
          try {
            await persistActiveOrder();
            await chrome.runtime.sendMessage({
              type: 'GEMINI_ENSURE_AWAKE',
              stage: meta && meta.stageNumber,
              reason: 'deep-research-plan-late',
              requirePicker: false,
              keepTicks: true,
              forceFront: planReloads >= 2,
              maxWaitMs: 8000,
            });
          } catch {}
          waitPlanSinceWake = Date.now();
          busyStep = false;
          return;
        }
        const latest = extractLatestGeminiResponse();
        const newResponse = getModelResponseElements().length > initialCount;
        if (newResponse || (latest.text && latest.text !== initialLastText)) {
          if (!responseSeenAt) responseSeenAt = now;
        }
        const latestText = String(latest.text || '');
        if (latestText !== waitTextNow) {
          waitTextNow = latestText;
          waitTextChangedAt = now;
        }
        const generating = isGeminiStillGenerating();
        // "Answered without a plan" only for a real NEW answer whose text stopped changing 150 s ago. Video 35
        // (12/15/2026): the plan was still being written with no "Stop response" button, the order ended at
        // 150 s, and the plan appeared minutes later.
        if (
          responseSeenAt &&
          newResponse &&
          !generating &&
          latestText.trim().length >= 40 &&
          latestText !== initialLastText &&
          now - responseSeenAt > 150000 &&
          now - waitTextChangedAt > 150000 &&
          !isDeepResearchActivelyBrowsing()
        ) {
          finish(false, '', [], '⛔ Gemini respondió sin crear un plan de Deep Research ("Start research" nunca apareció). No se rellenó nada; revisa que Deep research esté activo en el chat.');
          return;
        }
        if (!planLateWarned && now - startedAt > PLAN_LATE_WARN_MS) {
          planLateWarned = true;
          reportStatus(
            'GENERATING',
            '⏳ El plan de investigación tarda más de 12 minutos; se sigue vigilando hasta 20 minutos. Si ves el plan en Gemini, puedes pulsar "Start research" a mano y el informe se recogerá igual.',
            meta
          );
        }
        if (now - startedAt > MAX_PLAN_WAIT_MS) {
          finish(false, '', [], '⛔ Gemini no creó el plan de investigación en 20 minutos. No se rellenó nada.');
        }
        return;
      }

      // phase === 'RESEARCHING'
      if (findStartResearchButtonScoped() && now - planClickedAt > 8000) {
        busyStep = true;
        await clickStartResearch();
        busyStep = false;
      }
      const generating = isGeminiStillGenerating() || isDeepResearchActivelyBrowsing();
      const report = extractDeepResearchReport();
      // If the report panel is closed, reopen it from the response chip (verified live: <immersive-entry-chip>)
      if (!report.fromPanel && now - (watchDeepResearchOrder.__lastChipClick || 0) > 20000) {
        const chips = Array.from(document.querySelectorAll('immersive-entry-chip'));
        const chip = chips.length ? chips[chips.length - 1] : null;
        if (chip) {
          watchDeepResearchOrder.__lastChipClick = now;
          try {
            (chip.querySelector('button, [role="button"], a') || chip).click();
          } catch {}
        }
      }
      if (report.text !== lastText || generating) {
        if (report.text !== lastText) lastText = report.text;
        lastChangeAt = now;
      }
      // Frozen-tab check (every 30 s, textContent length: no layout cost). A live research keeps adding
      // sources/thoughts to the DOM; a frozen background tab keeps the very same DOM for minutes.
      if (now - domSigCheckedAt >= 30000) {
        domSigCheckedAt = now;
        const sig = (document.body && document.body.textContent ? document.body.textContent.length : 0) + report.text.length;
        if (sig !== domSig) {
          domSig = sig;
          domSigChangedAt = now;
        }
      }
      const onResearchChatUrl = /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{6,}/.test(window.location.pathname);
      if (
        onResearchChatUrl &&
        researchReloads < MAX_RESEARCH_RELOADS &&
        now - domSigChangedAt >= RESEARCH_FROZEN_MS &&
        now - planClickedAt >= RESEARCH_FROZEN_MS &&
        now - startedAt < MAX_TOTAL_MS - 2 * 60 * 1000
      ) {
        busyStep = true;
        researchReloads += 1;
        try {
          chrome.runtime
            .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:deep-research-frozen-reload', data: { stage: meta && meta.stageNumber, reload: researchReloads, hidden: document.hidden, len: report.text.length } })
            .catch(() => {});
        } catch {}
        reportStatus(
          'GENERATING',
          `🔄 La pestaña de Deep Research lleva 8 min sin cambios; recargándola para ver el informe (intento ${researchReloads}/${MAX_RESEARCH_RELOADS}, sin reenviar la orden)...`,
          meta
        );
        try {
          await persistActiveOrder();
          const res = await chrome.runtime.sendMessage({ type: 'GEMINI_RELOAD_TAB_KEEP_ORDER' });
          if (res && res.ok) return;
        } catch {}
        domSigChangedAt = now; // reload refused: wait another 8 min before retrying
        busyStep = false;
        return;
      }
      if (now - lastStatusAt > 30000) {
        lastStatusAt = now;
        reportStatus(
          'STREAMING',
          `🔬 Deep Research en curso (${Math.round((now - planClickedAt) / 60000)} min · ${report.text.length} caracteres)...`,
          { ...meta, previewText: report.text.slice(0, 220) }
        );
      }
      const minLen = Math.max(1500, Math.round(planText.length * 1.3));
      const stableMs = now - lastChangeAt;
      // A page that was reloaded during the research no longer streams the report: the text arrives in chunks
      // and nothing shows that Gemini is still writing, so a pause between chunks looked like the end (Video 34,
      // 12/08/2026: 11,830 of ~68,000 characters captured one minute after the report started). "Sources used
      // in the report" is drawn under the finished report; without it, wait for 2 minutes without a change.
      const hasSourcesSection = Boolean(
        (() => {
          try {
            const pnl = Array.from(document.querySelectorAll('deep-research-immersive-panel')).pop();
            if (!pnl) return false;
            if (pnl.querySelector('deep-research-source-lists')) return true;
            return /\b(sources used in the report|fuentes usadas en el informe|fuentes utilizadas en el informe)\b/i.test(
              String(pnl.textContent || '').slice(-60000)
            );
          } catch {
            return false;
          }
        })()
      );
      const pageWasReloaded = researchReloads > 0 || Boolean(meta && meta.resumeResearching);
      const requiredStableMs = hasSourcesSection
        ? report.hasReportActions
          ? 15000
          : 25000
        : pageWasReloaded
          ? 120000
          : 60000;
      if (
        now - planClickedAt >= 60000 &&
        !generating &&
        report.text &&
        report.text !== planText &&
        report.text.length >= minLen &&
        stableMs >= requiredStableMs
      ) {
        finish(
          true,
          report.text,
          report.images,
          `✅ Informe de Deep Research capturado (${report.text.length} caracteres) y rellenado en Huellas Master.`
        );
      }
    }, 1500);
    window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = activeWatchTimer;
  }

  // ==========================================================================
  // REAL GEMINI NOTEBOOK FLOW (verified live with Chrome DevTools on gemini.google.com):
  //  - Notebook page: /notebook/<uuid>; its chats are listed as <project-chat-row> with
  //    h2[data-test-id="chat-title"] + button[data-test-id="navigate-to-recent-chat"].
  //  - Notebook chats live at /app/<chatId> and do NOT appear in the global sidebar; while inside one,
  //    the sidebar link a[href="/notebook/<uuid>"] has aria-current="page" (membership signal).
  //  - Rename: header "Open menu for conversation actions." -> [data-test-id="rename-button"]
  //    -> input[aria-label="Rename this chat"] -> dialog "Rename" (needs trusted clicks -> background CDP).
  // ==========================================================================
  function getNotebookPathFromUrl(url) {
    try {
      const m = new URL(String(url || ''), 'https://gemini.google.com').pathname.match(
        /^(\/(?:u\/\d+\/)?notebook\/[a-zA-Z0-9_-]+)\/?$/
      );
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function getAppChatIdFromUrl(url) {
    try {
      const m = new URL(String(url || ''), 'https://gemini.google.com').pathname.match(
        /^\/(?:u\/\d+\/)?app\/([a-zA-Z0-9_-]{6,})\/?$/
      );
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function getActiveNotebookPath() {
    const a = document.querySelector('a[href*="/notebook/"][aria-current="page"]');
    return a ? getNotebookPathFromUrl(a.getAttribute('href')) : '';
  }

  function findNotebookLinkByName(notebookName) {
    const wanted = normalizeCompareText(notebookName);
    const links = Array.from(document.querySelectorAll('a[href*="/notebook/"]')).filter((a) =>
      Boolean(getNotebookPathFromUrl(a.getAttribute('href')))
    );
    const textOf = (a) => normalizeCompareText(a.innerText || a.textContent || '');
    const exact = links.find((a) => textOf(a) === wanted);
    if (exact) return exact;
    const partial = links.filter((a) => {
      const t = textOf(a);
      return t && wanted && (t.includes(wanted) || wanted.includes(t));
    });
    return partial.length === 1 ? partial[0] : null; // only when unambiguous
  }

  const DEFAULT_HUELLAS_NOTEBOOK_PATH = '/notebook/5989f0d1-34c7-480e-af01-07f2ef1ee39f';

  async function expandSidebarNotebooksIfNeeded() {
    try {
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
      const moreBtn = buttons.find((b) => {
        const t = normalizeCompareText(b.innerText || b.textContent || '');
        return t === 'more' || t === 'mas' || t.endsWith(' more') || t.endsWith(' mas');
      });
      if (moreBtn) {
        moreBtn.click();
        await sleep(350);
      }
      const nbToggle = Array.from(document.querySelectorAll('button, [role="button"], a')).find((b) => {
        const t = normalizeCompareText(b.innerText || b.textContent || '');
        return t === 'notebooks' || t === 'cuadernos' || t.includes('notebooks');
      });
      if (nbToggle && !nbToggle.getAttribute('href')?.includes('/notebook/')) {
        nbToggle.click();
        await sleep(350);
      }
    } catch {}
  }

  async function resolveNotebookPath(notebookName) {
    let saved = '';
    try {
      const st = await chrome.storage.local.get('huellasNotebookPath');
      saved = getNotebookPathFromUrl((st && st.huellasNotebookPath) || '');
    } catch {}
    let link = findNotebookLinkByName(notebookName);
    if (!link && !saved) {
      await ensureGeminiSidebarOpen();
      await expandSidebarNotebooksIfNeeded();
      link = findNotebookLinkByName(notebookName);
    }
    const fromLink = link ? getNotebookPathFromUrl(link.getAttribute('href')) : '';
    const currentNbPath = getNotebookPathFromUrl(window.location.href);
    const isHuellasDefault =
      !notebookName || normalizeCompareText(notebookName).includes('huellas de la humanidad');
    const path =
      fromLink ||
      currentNbPath ||
      saved ||
      (isHuellasDefault ? DEFAULT_HUELLAS_NOTEBOOK_PATH : '');
    if (path && path !== saved) {
      try {
        await chrome.storage.local.set({ huellasNotebookPath: path });
      } catch {}
    }
    return path;
  }

  // Chats proven to belong to the notebook (opened from / created in its own page). Needed because Gemini collapses
  // the sidebar (and its aria-current notebook link) when the Deep Research report panel is open.
  const knownNotebookChats = new Set();
  async function loadKnownNotebookChats(nbPath) {
    try {
      const key = `huellasNbChats_${nbPath}`;
      const st = await chrome.storage.local.get(key);
      (Array.isArray(st && st[key]) ? st[key] : []).forEach((id) => knownNotebookChats.add(`${nbPath}|${id}`));
    } catch {}
  }
  async function rememberNotebookChat(nbPath, chatId) {
    if (!nbPath || !chatId) return;
    knownNotebookChats.add(`${nbPath}|${chatId}`);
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

  // Strict membership: notebook page itself, or an /app/<id> chat that is the active notebook's or a proven notebook chat
  function isInsideNotebook(nbPath) {
    if (!nbPath) return false;
    if (getNotebookPathFromUrl(window.location.href) === nbPath) return true;
    const chatId = getAppChatIdFromUrl(window.location.href);
    if (!chatId) return false;
    const active = getActiveNotebookPath();
    if (active) return active === nbPath;
    return knownNotebookChats.has(`${nbPath}|${chatId}`);
  }

  function listNotebookPageChats() {
    return Array.from(document.querySelectorAll('project-chat-row'))
      .map((row) => {
        const h = row.querySelector('h2[data-test-id="chat-title"], [data-test-id="chat-title"]');
        const btn = row.querySelector('button[data-test-id="navigate-to-recent-chat"]');
        return {
          row,
          btn,
          title: (h ? h.innerText || h.textContent || '' : '').replace(/\s+/g, ' ').trim(),
        };
      })
      .filter((c) => c.btn && c.title);
  }

  async function goToNotebookPage(nbPath, payload) {
    if (getNotebookPathFromUrl(window.location.href) === nbPath) return { ok: true };
    let link =
      Array.from(document.querySelectorAll('a[href*="/notebook/"]')).find(
        (a) => getNotebookPathFromUrl(a.getAttribute('href')) === nbPath
      ) || null;
    if (!link) {
      await ensureGeminiSidebarOpen();
      await expandSidebarNotebooksIfNeeded();
      link =
        Array.from(document.querySelectorAll('a[href*="/notebook/"]')).find(
          (a) => getNotebookPathFromUrl(a.getAttribute('href')) === nbPath
        ) || null;
    }
    if (link) {
      link.click(); // Angular routerLink: SPA navigation, content script survives
      const ok = await waitForUrl((u) => getNotebookPathFromUrl(u) === nbPath, 6000);
      if (ok) return { ok: true };
    }
    if (await requestNavigateAndResume(`https://gemini.google.com${nbPath}`, payload)) return { navigating: true };
    return { ok: false };
  }

  async function ensureCorrectVideoChatBeforePrompt(payload) {
    // STRICT 2-SLOT RULE PER DOCUMENTARY:
    //  - DEEP_RESEARCH slot: ONLY when payload.enableDeepResearch === true (Stage 1 Deep Research)
    //  - MAIN slot: ALL other calls of the video across Stages 1-12 (Stage 1 Part 1, Stage 2 Script, Stages 3-12, custom prompts)
    const isDeepResearchOrder = Boolean(payload.enableDeepResearch) === true;
    const baseVideoName = stripDeepResearchSuffix(payload.videoName || '');
    const targetChatTitle = baseVideoName
      ? isDeepResearchOrder
        ? stripDeepResearchSuffix(payload.deepResearchVideoName || '')
          ? `${stripDeepResearchSuffix(payload.deepResearchVideoName)}_Deep Research`
          : `${baseVideoName}_Deep Research`
        : baseVideoName
      : '';
    const notebookName = String(payload.notebookName || 'Huellas de la Humanidad').trim();
    const docId = String(payload.docId || '').trim();
    const docKey = docId || normalizeCompareText(baseVideoName);
    const stage = { stageNumber: payload.stageNumber };
    const replacesDeletedChat = Boolean(payload.__directChatNotFound || payload.replacesDeletedChat);
    const base = { targetChatTitle, isDeepResearchOrder, replacesDeletedChat };

    // STEP 1: Resolve Notebook "Huellas de la Humanidad" path and load proven notebook chat IDs
    const nbPath = await resolveNotebookPath(notebookName);
    if (!nbPath) {
      return {
        abort: true,
        reason: `No se encontró el Notebook "${notebookName}" en la barra lateral de Gemini (sección Notebooks).`,
      };
    }
    await loadKnownNotebookChats(nbPath);

    // Payload URLs from Huellas Master (App.tsx / server.ts) are authoritative over stale localStorage
    const payloadMainChatId = getAppChatIdFromUrl(payload.geminiChatUrl || '');
    const payloadDeepChatId = getAppChatIdFromUrl(payload.geminiDeepResearchChatUrl || '');
    if (docKey && !replacesDeletedChat && (payloadMainChatId || payloadDeepChatId)) {
      saveStoredDocChatEntry(
        docKey,
        {
          docId: docId || undefined,
          baseVideoName: baseVideoName || undefined,
          ...(payloadMainChatId
            ? {
                mainChatId: payloadMainChatId,
                mainChatUrl: `https://gemini.google.com/app/${payloadMainChatId}`,
                ...(baseVideoName ? { mainChatTitle: baseVideoName } : {}),
              }
            : {}),
          ...(payloadDeepChatId
            ? {
                deepResearchChatId: payloadDeepChatId,
                deepResearchChatUrl: `https://gemini.google.com/app/${payloadDeepChatId}`,
                ...(baseVideoName ? { deepResearchChatTitle: `${baseVideoName}_Deep Research` } : {}),
              }
            : {}),
        },
        { authoritativeFromPayload: true }
      );
    }

    const stored = getStoredDocChatEntry(docKey, baseVideoName) || {};
    const oppositeChatId =
      (isDeepResearchOrder
        ? payloadMainChatId || getAppChatIdFromUrl(stored.mainChatUrl) || stored.mainChatId
        : payloadDeepChatId || getAppChatIdFromUrl(stored.deepResearchChatUrl) || stored.deepResearchChatId) ||
      '';
    const rawLinkedChatId = replacesDeletedChat
      ? ''
      : (isDeepResearchOrder
          ? payloadDeepChatId || getAppChatIdFromUrl(stored.deepResearchChatUrl) || stored.deepResearchChatId
          : payloadMainChatId || getAppChatIdFromUrl(stored.mainChatUrl) || stored.mainChatId) || '';
    const linkedChatId =
      rawLinkedChatId && (!oppositeChatId || rawLinkedChatId !== oppositeChatId) ? rawLinkedChatId : '';

    const curChatId = getAppChatIdFromUrl(window.location.href);

    // LEVEL 1 (ID-First Fast Path): Already parked on the exact linked chat ID (e.g. pre-positioned by background.js)
    if (linkedChatId && curChatId === linkedChatId) {
      await rememberNotebookChat(nbPath, curChatId);
      for (let i = 0; i < 20 && !findPromptInput(); i++) {
        await sleep(200);
      }
      reportStatus(
        'WORKING',
        `🎯 Usando chat vinculado "${targetChatTitle || curChatId}" (${
          isDeepResearchOrder ? 'Deep Research' : 'Chat Principal del Video'
        })...`,
        stage
      );
      return { ...base, isNewChat: false, nbPath, chatId: curChatId };
    }

    // LEVEL 2 (Direct ID Navigation Fallback): Never detour through the Notebook list when linkedChatId is already known!
    if (linkedChatId && curChatId !== linkedChatId && (Number(payload.__directIdNavCount) || 0) < 2) {
      await rememberNotebookChat(nbPath, linkedChatId);
      const acctMatch = window.location.pathname.match(/^\/u\/\d+/);
      const acctPrefix = acctMatch ? acctMatch[0] : '';
      const directChatUrl = `https://gemini.google.com${acctPrefix}/app/${linkedChatId}`;
      reportStatus(
        'WORKING',
        `↪️ Abriendo chat existente "${targetChatTitle || linkedChatId}" (${
          isDeepResearchOrder ? 'Deep Research' : 'Chat Principal del Video'
        })...`,
        stage
      );
      if (
        await requestNavigateAndResume(directChatUrl, {
          ...payload,
          __directIdNavCount: (Number(payload.__directIdNavCount) || 0) + 1,
        })
      ) {
        return { navigating: true };
      }
    }

    // Secondary in-place check ONLY when no linkedChatId exists yet (e.g. user manually opened the matching Notebook chat)
    if (
      !linkedChatId &&
      curChatId &&
      (!oppositeChatId || curChatId !== oppositeChatId) &&
      isInsideNotebook(nbPath) &&
      targetChatTitle
    ) {
      const docTitle = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
      if (
        hasDeepResearchSuffix(docTitle) === isDeepResearchOrder &&
        normalizeCompareText(docTitle) === normalizeCompareText(targetChatTitle)
      ) {
        await rememberNotebookChat(nbPath, curChatId);
        return { ...base, isNewChat: false, nbPath, chatId: curChatId };
      }
    }

    // LEVEL 3 (Hydrated Notebook Search): Executed ONLY when no linkedChatId exists (first run of slot or deleted chat 404)
    reportStatus('WORKING', `📓 Entrando al Notebook "${notebookName}"...`, stage);
    const nav = await goToNotebookPage(nbPath, payload);
    if (nav.navigating) return { navigating: true };
    if (!nav.ok) return { abort: true, reason: `No se pudo abrir el Notebook "${notebookName}".` };

    // Wait for <project-chat-row> list to hydrate and stabilize (do NOT abort early on <rich-textarea>, which mounts first!)
    let prevChatCount = -1;
    let stableNonEmptyTicks = 0;
    for (let i = 0; i < 18; i++) {
      const countNow = listNotebookPageChats().length;
      if (countNow > 0 && countNow === prevChatCount) {
        stableNonEmptyTicks++;
        if (stableNonEmptyTicks >= 2) break;
      } else {
        stableNonEmptyTicks = 0;
      }
      prevChatCount = countNow;
      await sleep(250);
    }
    await sleep(350);

    // Find "<Video>[_Deep Research]" strictly matching the requested slot (never mixing _Deep Research with Main)
    const chats = listNotebookPageChats();
    try {
      console.log('[Huellas] Chats hidratados del Notebook:', chats.map((c) => c.title));
    } catch {}
    const slotChats = chats.filter((c) => hasDeepResearchSuffix(c.title) === isDeepResearchOrder);
    const wanted = normalizeCompareText(targetChatTitle);
    const storedWantedTitle = normalizeCompareText(
      isDeepResearchOrder ? stored.deepResearchChatTitle || '' : stored.mainChatTitle || ''
    );
    const legacyPreviousTitle = !isDeepResearchOrder
      ? normalizeCompareText(stripDeepResearchSuffix(payload.oldVideoName || payload.previousChatTitle || ''))
      : '';
    const match =
      (wanted && slotChats.find((c) => normalizeCompareText(c.title) === wanted)) ||
      (storedWantedTitle && slotChats.find((c) => normalizeCompareText(c.title) === storedWantedTitle)) ||
      (legacyPreviousTitle && slotChats.find((c) => normalizeCompareText(c.title) === legacyPreviousTitle)) ||
      (baseVideoName &&
        slotChats.find((c) => doesTitleMatchTargetVideo(c.title, baseVideoName, isDeepResearchOrder))) ||
      null;
    if (match) {
      reportStatus('WORKING', `🔍 Abriendo "${targetChatTitle || match.title}" dentro del Notebook...`, stage);
      match.btn.click();
      const ok = await waitForUrl((u) => Boolean(getAppChatIdFromUrl(u)), 10000);
      if (ok) {
        const openedId = getAppChatIdFromUrl(window.location.href);
        if (openedId && (!oppositeChatId || openedId !== oppositeChatId)) {
          await rememberNotebookChat(nbPath, openedId);
          const openedUrl = `https://gemini.google.com/app/${openedId}`;
          if (docKey) {
            saveStoredDocChatEntry(
              docKey,
              isDeepResearchOrder
                ? {
                    docId: docId || undefined,
                    baseVideoName,
                    deepResearchChatId: openedId,
                    deepResearchChatUrl: openedUrl,
                    deepResearchChatTitle: targetChatTitle || match.title,
                  }
                : {
                    docId: docId || undefined,
                    baseVideoName,
                    mainChatId: openedId,
                    mainChatUrl: openedUrl,
                    mainChatTitle: targetChatTitle || match.title,
                  },
              { replacesDeletedChat }
            );
          }
          chrome.runtime
            .sendMessage({
              type: 'GEMINI_CHAT_LINKED',
              docId,
              geminiChatUrl: openedUrl,
              geminiChatTitle: targetChatTitle || match.title,
              isDeepResearch: isDeepResearchOrder,
              notebookPath: nbPath,
              replacesDeletedChat,
            })
            .catch(() => {});
          for (let i = 0; i < 15 && !findPromptInput(); i++) {
            await sleep(200);
          }
          await sleep(400);
          if (isInsideNotebook(nbPath)) {
            return { ...base, isNewChat: false, nbPath, chatId: openedId };
          }
        }
      }
      return { abort: true, reason: `Se encontró "${targetChatTitle}" en el Notebook pero no se pudo abrir.` };
    }

    // LEVEL 4: Genuinely not found anywhere -> create a single new chat inside the Notebook composer
    reportStatus('WORKING', `✨ Creando "${targetChatTitle}" dentro del Notebook "${notebookName}"...`, stage);
    return { ...base, isNewChat: true, nbPath, chatId: '' };
  }

  // Link + rename of THIS order's chat, only while it is inside the notebook
  async function linkAndRenameAfterSubmit(chatState, docId) {
    if (!chatState) return;
    let nbPath = chatState.nbPath || '';
    if (!nbPath) {
      nbPath = await resolveNotebookPath('Huellas de la Humanidad');
    }
    if (!nbPath) return;
    const title = String(chatState.targetChatTitle || '').trim();
    const isDeep = Boolean(chatState.isDeepResearchOrder);
    const replacesDeletedChat = Boolean(chatState.replacesDeletedChat);
    const ok = await waitForUrl((u) => Boolean(getAppChatIdFromUrl(u)), 60000);
    if (!ok) return;
    const chatId = getAppChatIdFromUrl(window.location.href);
    if (!chatId) return;
    // A new chat sent from the notebook page's own composer belongs to the notebook (same for an already-verified chatId)
    if (chatState.isNewChat || chatState.forceRename || chatState.chatId === chatId) {
      await rememberNotebookChat(nbPath, chatId);
    }
    for (let i = 0; i < 25 && !isInsideNotebook(nbPath); i++) await sleep(200);
    if (!isInsideNotebook(nbPath)) return;
    if (chatState.chatId && chatState.chatId !== chatId && !chatState.forceRename) return;
    const chatUrl = `https://gemini.google.com/app/${chatId}`;
    const baseVideoName = stripDeepResearchSuffix(title);
    const docKey = docId || normalizeCompareText(baseVideoName);
    if (docKey) {
      saveStoredDocChatEntry(
        docKey,
        isDeep
          ? {
              docId: docId || undefined,
              baseVideoName,
              deepResearchChatId: chatId,
              deepResearchChatUrl: chatUrl,
              deepResearchChatTitle: title,
            }
          : {
              docId: docId || undefined,
              baseVideoName,
              mainChatId: chatId,
              mainChatUrl: chatUrl,
              mainChatTitle: title,
            },
        { replacesDeletedChat }
      );
    }
    chrome.runtime
      .sendMessage({
        type: 'GEMINI_CHAT_LINKED',
        docId,
        geminiChatUrl: chatUrl,
        geminiChatTitle: title,
        isDeepResearch: isDeep,
        notebookPath: nbPath,
        replacesDeletedChat,
      })
      .catch(() => {});
    // linkOnly: the order's finish renames the chat once (after Gemini's own auto-title), so don't rename now too
    if (!title || chatState.linkOnly) return;
    await sleep(chatState.isNewChat ? 5000 : 800);
    for (let attempt = 0; attempt < 3; attempt++) {
      const docTitle = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
      // document.title can show our name only locally; with forceRename always perform the real rename
      if (!chatState.forceRename && normalizeCompareText(docTitle) === normalizeCompareText(title)) return;
      const renameInside = isInsideNotebook(nbPath);
      const renameSameChat = getAppChatIdFromUrl(window.location.href) === chatId;
      if (!renameInside || !renameSameChat) {
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:rename-skipped', data: { title, chatId, attempt, inside: renameInside, sameChat: renameSameChat, path: window.location.pathname } }).catch(() => {});
        } catch {}
        return;
      }
      let res = null;
      try {
        res = await chrome.runtime.sendMessage({
          type: 'GEMINI_HARDWARE_RENAME_CURRENT_CHAT',
          title,
          chatId,
          nbPath,
          proven: knownNotebookChats.has(`${nbPath}|${chatId}`) || Boolean(chatState.isNewChat),
        });
      } catch {}
      try {
        chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:rename-attempt', data: { title, chatId, attempt, ok: Boolean(res && res.ok), error: String((res && res.error) || ''), docTitle, hidden: document.hidden } }).catch(() => {});
      } catch {}
      if (res && res.ok) {
        reportStatus('WORKING', `✏️ Conversación del Notebook renombrada a "${title}".`, { docId });
        // Gemini writes its own automatic title when a chat gets its first complete answer; if that lands after
        // this rename the chat keeps Gemini's name (suspected on Video 33, 12/03/2026: the chat stayed as
        // "Flota de Indias"). Look once more a little later and rename again if the name was replaced.
        if (!chatState.__renameRecheck) {
          setTimeout(() => {
            try {
              if (isBusyWithOrder || isGeminiStillGenerating()) return;
              if (getAppChatIdFromUrl(window.location.href) !== chatId) return;
              const titleNow = (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
              if (!titleNow || normalizeCompareText(titleNow) === normalizeCompareText(title)) return;
              chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:rename-overwritten', data: { title, chatId, titleNow } }).catch(() => {});
              linkAndRenameAfterSubmit({ ...chatState, forceRename: true, __renameRecheck: true }, docId).catch(() => {});
            } catch {}
          }, 20000);
        }
        return;
      }
      await sleep(6000);
    }
  }

  function executeSinglePromptOrder(payload) {
    isBusyWithOrder = true;
    currentOrderModelWarning = '';
    currentProdOrder = payload && payload.prodOrder ? payload : null;
    const activeOrderStorageKey = makeActiveStageOrderKey(payload);
    currentActiveStageOrderKey = activeOrderStorageKey;
    if (payload && typeof payload === 'object') payload.__activeOrderStorageKey = activeOrderStorageKey;
    try {
      chrome.storage.local
        .set({
          [activeOrderStorageKey]: {
            startedAt: Date.now(),
            stageNumber: Number(payload.stageNumber) || 0,
            docId: String(payload.docId || ''),
          },
        })
        .catch(() => {});
    } catch {}
    let handedToWatcher = false;
    (async () => {
      try {
        // 1. Wait if Gemini is still finishing a previous response so the Stop button turns back into Send
        let waitbusyLoops = 0;
        while (isGeminiStillGenerating() && waitbusyLoops < 75) {
          await sleep(400);
          waitbusyLoops++;
        }
        if (waitbusyLoops > 0) {
          await sleep(500);
        }

        // 1B. Standalone image creation runs in a clean new chat WITHOUT Notebook linkage;
        // documentary calls (including Stage 5 neuropsychological triggers) enter Notebook "Huellas de la Humanidad" / video chat
        const isStandaloneNoNotebook = Boolean(
          payload.standaloneNewChat ||
            payload.noNotebook ||
            payload.enableCreateImage ||
            payload.mediaType === 'THUMBNAILS' ||
            Number(payload.stageNumber) === 505
        );
        const chatState = payload.sameTabAlreadyPositioned
          ? {
              standaloneNewChat: false,
              isNewChat: false,
              nbPath: '',
              targetChatTitle: String(payload.videoName || ''),
            }
          : isStandaloneNoNotebook
          ? { standaloneNewChat: true, isNewChat: false, nbPath: '', targetChatTitle: '' }
          : await ensureCorrectVideoChatBeforePrompt(payload);
        if (chatState && chatState.navigating) {
          // background.js is reloading this tab to the notebook URL and will resend this order afterwards
          isBusyWithOrder = false;
          reportStatus('WORKING', '↪️ Navegando dentro del Notebook; la orden se reanudará automáticamente al cargar...', {
            stageNumber: payload.stageNumber,
          });
          return;
        }
        if (chatState && chatState.abort) {
          isBusyWithOrder = false;
          reportStatus('ERROR', `⛔ ${chatState.reason}`, { stageNumber: payload.stageNumber });
          processNextQueuedPrompt();
          return;
        }

        // A Deep Research is ALREADY running in this notebook chat: attach to it instead of sending a new prompt
        if (
          payload.enableDeepResearch &&
          chatState &&
          !chatState.isNewChat &&
          (isGeminiStillGenerating() || isDeepResearchActivelyBrowsing())
        ) {
          reportStatus('GENERATING', '🔬 Ya hay una investigación de Deep Research en curso en este chat del Notebook; esperando su informe final...', {
            stageNumber: payload.stageNumber,
          });
          handedToWatcher = true;
          watchDeepResearchOrder(getModelResponseElements().length, extractLatestGeminiResponse().text, {
            stageNumber: payload.stageNumber,
            taskType: payload.taskType || 'STAGE_GENERATION',
            remoteCommandId: String(payload.remoteCommandId || payload.commandId || ''),
            prodKind: String(payload.prodKind || ''),
            activeOrderStorageKey,
            originalOrder: payload,
            enableHighModel: true,
            enableDeepResearch: true,
            targetChatTitle: chatState.targetChatTitle,
            docId: payload.docId || '',
            initialUserQueries: 0,
            resumeResearching: true,
            chatState,
          });
          return;
        }

        // All Huellas Master app calls run on 4 Carbon · Thinking: Low (Carbon High is reserved exclusively for MODO DUO / MODO TRIO external debate)
        // A picture of the automatic production goes as a plain chat order, without «+ → Create image» (Gemini's
        // /image page): there about one order in two stayed at «Creating your image» and Gemini kept an empty answer,
        // while the same prompts typed in a plain chat made the picture 40 times in a row (12/16/2026, Video 35)
        const prodPlainImage = Boolean(payload.prodOrder && String(payload.prodKind || '') === 'IMAGE');
        const wantCreateImage = !prodPlainImage && Boolean(payload.enableCreateImage || payload.mediaType === 'THUMBNAILS');
        // Production in Gemini web (12/15/2026): «Create video» (10 s, landscape) for the clips of a documentary
        const wantCreateVideo = Boolean(payload.enableCreateVideo);
        // Production REVIEW orders (initial images & clips) run on Helium · Medium (user decision 12/21/2026);
        // all other orders run on Helium · High (with single-shot fallback to Medium via __fallbackMediumTried).
        const isProdReviewOrder = Boolean(payload.prodOrder && String(payload.prodKind || '') === 'REVIEW');
        const requestedLevel = String(payload.thinkingLevel || '').trim().toUpperCase();
        const resolvedThinkingLevel =
          requestedLevel === 'MEDIUM' && (payload.__fallbackMediumTried || isProdReviewOrder)
            ? 'MEDIUM'
            : 'HIGH';
        const wantHighThinking = resolvedThinkingLevel === 'HIGH';
        const wantNeonModel = true;
        // Neon is only used if explicitly forced with __allowNeon (e.g. diagnostic probe).
        const orderModelName =
          payload.__allowNeon && /^NEON$/i.test(String(payload.preferredModel || '').trim())
            ? 'Neon'
            : 'Helium';
        const desiredModeKey = payload.enableDeepResearch
          ? wantHighThinking
            ? 'CARBON4_HIGH_DEEP_RESEARCH'
            : 'CARBON4_LOW_DEEP_RESEARCH'
          : wantCreateImage
          ? 'CARBON4_LOW_CREATE_IMAGE'
          : wantHighThinking
          ? 'CARBON4_HIGH'
          : 'CARBON4_LOW';

        // 1C. A Gemini tab that is hidden does not draw the page (no conversation, no model picker, and a Send
        // that sends nothing): the background keeps it awake, or shows it for a moment as a last resort.
        const isReview992 = Number(payload.stageNumber) === 992;
        let awakeInfo = null;
        try {
          awakeInfo = await chrome.runtime.sendMessage({
            type: 'GEMINI_ENSURE_AWAKE',
            stage: payload.stageNumber,
            reason: 'before-model',
            requirePicker: !payload.skipModelSwitch,
            allowFront: !isReview992,
            maxWaitMs: 8000,
          });
        } catch {}
        if (awakeInfo && awakeInfo.wasHidden) {
          reportStatus(
            'WORKING',
            awakeInfo.method === 'brought-to-front'
              ? '👁️ La pestaña de Gemini estaba oculta y no se dibujaba: se trajo al frente un momento para enviar la orden (vuelve sola a la pestaña anterior).'
              : awakeInfo.ready
              ? '👁️ Pestaña de Gemini oculta: se mantiene activa en segundo plano mientras se envía la orden.'
              : '⚠️ La pestaña de Gemini está oculta y no terminó de dibujarse; se intenta enviar la orden igualmente.',
            { stageNumber: payload.stageNumber }
          );
        }

        // 2. Always verify & configure 4 Carbon + Thinking Level: Low + Deep Research / Create image in DOM
        if (!payload.skipModelSwitch) {
          reportStatus(
            'WORKING',
            `⚡ Configurando Gemini Web en el modelo ${orderModelName}${
              payload.enableDeepResearch
                ? ' + Deep Research activo'
                : wantCreateImage
                ? ' + herramienta Create image activa'
                : wantCreateVideo
                ? ' + herramienta Create video (10 s, horizontal)'
                : ''
            }...`,
            { stageNumber: payload.stageNumber }
          );
          const runModelConfig = () =>
            configureGeminiModelAndDeepResearch(
              wantHighThinking,
              Boolean(payload.enableDeepResearch),
              !wantHighThinking,
              wantCreateImage,
              String(payload.aspectRatio || ''),
              false,
              wantNeonModel ? orderModelName.toUpperCase() : '',
              {
                enableCreateVideo: wantCreateVideo,
                videoDuration: String(payload.videoDuration || '10'),
                thinkingLevel: resolvedThinkingLevel,
              }
            );
          const modelConfirmed = (r) => Boolean(r && r.thinkingOk && r.levelOk);
          let cfgResult = await runModelConfig();
          const firstDiag = cfgResult && Array.isArray(cfgResult.diag) ? cfgResult.diag.slice() : [];
          // Not confirmed: one more full try with the tab shown for a moment (it goes back by itself once
          // the order has been sent).
          if (!modelConfirmed(cfgResult)) {
            let frontInfo = null;
            try {
              frontInfo = await chrome.runtime.sendMessage({
                type: 'GEMINI_ENSURE_AWAKE',
                stage: payload.stageNumber,
                reason: 'model-unconfirmed',
                requirePicker: true,
                allowFront: !isReview992,
                forceFront: !isReview992,
                maxWaitMs: 6000,
              });
            } catch {}
            reportStatus(
              'WORKING',
              `🔁 No se pudo confirmar el modelo ${orderModelName} · ${
                resolvedThinkingLevel === 'HIGH' ? 'High' : resolvedThinkingLevel === 'MEDIUM' ? 'Medium' : 'Low'
              } en Gemini; reintentando${
                frontInfo && frontInfo.method === 'brought-to-front' ? ' con la pestaña de Gemini al frente' : ''
              }...`,
              { stageNumber: payload.stageNumber }
            );
            await sleep(600);
            cfgResult = await runModelConfig();
            if (cfgResult && Array.isArray(cfgResult.diag) && firstDiag.length > 0) {
              cfgResult.diag = [...firstDiag.map((d) => `1º ${d}`), ...cfgResult.diag.map((d) => `2º ${d}`)];
            }
          }
          lastConfiguredModelMode = desiredModeKey;

          const levelLabel =
            resolvedThinkingLevel === 'HIGH' ? 'High' : resolvedThinkingLevel === 'MEDIUM' ? 'Medium' : 'Low';
          const diagText =
            cfgResult && Array.isArray(cfgResult.diag) && cfgResult.diag.length > 0
              ? ` [${cfgResult.diag.join(' · ')}]`
              : '';
          try {
            chrome.runtime
              .sendMessage({
                type: 'HUELLAS_DEBUG_LOG',
                event: 'gemini:model-check',
                data: {
                  stage: payload.stageNumber,
                  model: orderModelName,
                  modelOk: Boolean(cfgResult && cfgResult.thinkingOk),
                  wantLevel: levelLabel,
                  levelOk: Boolean(cfgResult && cfgResult.levelOk),
                  levelFound: Boolean(cfgResult && cfgResult.levelFound),
                  levelNow: (cfgResult && cfgResult.levelLabel) || '',
                  levelBefore: (cfgResult && cfgResult.levelBefore) || '',
                  levelChanged: Boolean(cfgResult && cfgResult.levelChanged),
                  retried: firstDiag.length > 0 || undefined,
                  hidden: document.hidden,
                  diag: (cfgResult && cfgResult.diag) || [],
                },
              })
              .catch(() => {});
          } catch {}
          // Never run the Deep Research phase without the Deep Research tool actually active
          if (payload.enableDeepResearch && cfgResult && !cfgResult.deepResearchOk) {
            isBusyWithOrder = false;
            reportStatus(
              'ERROR',
              `⛔ No se pudo activar "Deep research" en Gemini (+ → More tools → Deep research), así que NO se envió el prompt para no investigar sin Deep Research.${
                cfgResult.debuggerAttached === false
                  ? ' La extensión no pudo usar chrome.debugger (cierra DevTools en la pestaña de Gemini y recarga la extensión).'
                  : ''
              }${diagText}`,
              { stageNumber: payload.stageNumber }
            );
            processNextQueuedPrompt();
            return;
          }
          // A video order is never sent without «Create video» on: it would come back as a text answer
          if (wantCreateVideo && cfgResult && !cfgResult.createVideoOk) {
            isBusyWithOrder = false;
            const errMsg = `⛔ No se pudo activar «Create video» en Gemini (+ → More tools → Create video); no se envió el pedido.${diagText}`;
            reportProdOutcome(payload, { ok: false, error: errMsg });
            reportStatus('WORKING', errMsg, { stageNumber: payload.stageNumber });
            processNextQueuedPrompt();
            return;
          }
          // Never send a Thumbnail image order without the Create image tool active
          if (wantCreateImage && cfgResult && payload.prodOrder && !cfgResult.createImageOk) {
            isBusyWithOrder = false;
            const errMsg = `⛔ No se pudo activar «Create image» en Gemini; no se envió el pedido.${diagText}`;
            reportProdOutcome(payload, { ok: false, error: errMsg });
            reportStatus('WORKING', errMsg, { stageNumber: payload.stageNumber });
            processNextQueuedPrompt();
            return;
          }
          if (wantCreateImage && cfgResult && !cfgResult.createImageOk) {
            isBusyWithOrder = false;
            const errMsg = `⛔ No se pudo activar la herramienta "Create image" en Gemini (+ → Create image), así que NO se envió el prompt para evitar respuestas de solo texto.${diagText}`;
            chrome.runtime
              .sendMessage({
                type: 'FLOW_GENERATION_FAILED',
                provider: 'GEMINI',
                mediaType: 'THUMBNAILS',
                option: payload.optionLabel || 'A',
                optionLabel: payload.optionLabel || 'A',
                attempt: 99,
                prompt: payload.prompt || '',
                errorText: errMsg,
                isProminentPeopleError: false,
                docId: payload.docId || '',
              })
              .catch(() => {});
            reportStatus('ERROR', errMsg, { stageNumber: payload.stageNumber });
            processNextQueuedPrompt();
            return;
          }
          if (cfgResult) {
            const toolsText = `${payload.enableDeepResearch ? ` · Deep research ${cfgResult.deepResearchOk ? '✓' : '✗'}` : ''}${
              wantCreateImage ? ` · Create image ${cfgResult.createImageOk ? '✓' : '✗'}` : ''
            }`;
            if (modelConfirmed(cfgResult)) {
              reportStatus(
                'WORKING',
                `✅ Gemini configurado: modelo ${orderModelName} · ${cfgResult.levelLabel || levelLabel} ✓${
                  cfgResult.levelChanged && cfgResult.levelBefore ? ` (estaba en ${cfgResult.levelBefore})` : ''
                }${toolsText}${diagText}`,
                { stageNumber: payload.stageNumber }
              );
            } else {
              const whatFailed = !cfgResult.thinkingOk
                ? `el modelo ${orderModelName}`
                : `el nivel ${levelLabel} de ${orderModelName}`;
              // Reviews (production clips/images, audit-prompt, viral/trailer & documentary reviews) NEVER run or count
              // as approved without confirmed model and thinking level (12/28/2026).
              const isStrictReviewOrder = isStrictReviewOrderObj(payload);
              // Last resort after two full tries. Non-review orders still send with a warning (behaviour kept from before);
              // review orders abort cleanly so an unconfirmed run can never be approved.
              if (!SEND_WHEN_MODEL_UNCONFIRMED || isStrictReviewOrder) {
                isBusyWithOrder = false;
                clearActiveStageOrderKey(activeOrderStorageKey);
                try {
                  chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'model-unconfirmed' }).catch(() => {});
                } catch {}
                const errMsg = isStrictReviewOrder
                  ? `⛔ No se pudo confirmar ${whatFailed} en Gemini tras dos intentos; la revisión NO se envió y NO cuenta como aprobada.${diagText}`
                  : `⛔ No se pudo confirmar ${whatFailed} en Gemini, así que NO se envió la orden. Abre la pestaña de Gemini, elige ${orderModelName} · ${levelLabel} y vuelve a enviarla.${diagText}`;
                if (payload.prodOrder && !(payload.prodKind === 'REVIEW' && payload.remoteStage && payload.parallelNewTab)) {
                  reportProdOutcome(payload, { ok: false, error: errMsg });
                }
                reportStatus('ERROR', errMsg, {
                  stageNumber: payload.stageNumber,
                  originalOrder: payload,
                  immediateFail: true,
                });
                processNextQueuedPrompt();
                return;
              }
              currentOrderModelWarning = `⚠️ ENVIADA SIN CONFIRMAR ${whatFailed.toUpperCase()}: pudo salir con otro modelo o nivel`;
              reportStatus(
                'WORKING',
                `⚠️ No se pudo confirmar ${whatFailed} en Gemini tras dos intentos; la orden se envía con lo que tenga puesto la pestaña.${toolsText}${diagText}`,
                { stageNumber: payload.stageNumber }
              );
            }
          }
        }

        // Final guard: never send if the tab left the notebook while configuring (unless standalone unlinked chat)
        if (!isStandaloneNoNotebook && chatState && chatState.nbPath && !isInsideNotebook(chatState.nbPath)) {
          isBusyWithOrder = false;
          reportStatus('ERROR', '⛔ La pestaña de Gemini salió del Notebook "Huellas de la Humanidad" antes de enviar; no se envió el prompt.', {
            stageNumber: payload.stageNumber,
          });
          processNextQueuedPrompt();
          return;
        }

        const inputEl = findPromptInput();
        if (!inputEl) {
          isBusyWithOrder = false;
          reportStatus(
            'ERROR',
            'No se encontró la caja de texto en Gemini Web. Asegúrate de haber iniciado sesión en gemini.google.com.',
            // (a tab of its own is let go when its order ends: the background has to know which one ended)
            payload.parallelNewTab ? { stageNumber: payload.stageNumber } : undefined
          );
          processNextQueuedPrompt();
          return;
        }

        // 2B. If Official Logo image is provided (Thumbnail generation), attach it into Gemini's composer and wait until uploaded
        if (payload.logoDataUrl) {
          reportStatus(
            'WORKING',
            '🖼️ Adjuntando Logo Oficial "Huellas de la Humanidad" en Gemini Web...',
            { stageNumber: payload.stageNumber }
          );
          let attachRes = null;
          try {
            attachRes = await chrome.runtime.sendMessage({
              type: 'GEMINI_MAIN_WORLD_ATTACH_IMAGE',
              dataUrl: payload.logoDataUrl,
              fileName: 'logo_huellas_de_la_humanidad.png',
            });
          } catch {}
          if (!attachRes || !attachRes.ok) {
            isBusyWithOrder = false;
            const errAttach = `⛔ No se pudo adjuntar la imagen del Logo Oficial en Gemini Web (${
              (attachRes && attachRes.error) || 'error al pegar imagen'
            }).`;
            chrome.runtime
              .sendMessage({
                type: 'FLOW_GENERATION_FAILED',
                provider: 'GEMINI',
                mediaType: 'THUMBNAILS',
                option: payload.optionLabel || 'A',
                optionLabel: payload.optionLabel || 'A',
                attempt: 99,
                prompt: payload.prompt || '',
                errorText: errAttach,
                isProminentPeopleError: false,
                docId: payload.docId || '',
              })
              .catch(() => {});
            reportStatus('ERROR', errAttach, { stageNumber: payload.stageNumber });
            processNextQueuedPrompt();
            return;
          }
          await sleep(450);
        }

        // 2C. Files of the documentary's folder (reference images, the initial image, the clip to review) are given to
        // Gemini's file box straight from the Mac's disk by the background (debugger), whatever their size
        if (Array.isArray(payload.attachPaths) && payload.attachPaths.length) {
          const n = payload.attachPaths.length;
          const hasVideo = payload.attachPaths.some((x) => /\.(mp4|mov|webm)$/i.test(String(x)));
          reportStatus('WORKING', `📎 Adjuntando ${n} archivo(s) del documental en Gemini Web...`, { stageNumber: payload.stageNumber });
          let attachRes = null;
          try {
            attachRes = await chrome.runtime.sendMessage({ type: 'GEMINI_ATTACH_FILE_PATHS', paths: payload.attachPaths });
          } catch {}
          const uploaded = attachRes && attachRes.ok ? await waitForComposerUploads(n, hasVideo ? 240000 : 90000) : null;
          try {
            chrome.runtime
              .sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:attach-paths', data: { stage: payload.stageNumber, n, ok: Boolean(attachRes && attachRes.ok), error: (attachRes && attachRes.error) || '', uploaded } })
              .catch(() => {});
          } catch {}
          if (!attachRes || !attachRes.ok || !uploaded || !uploaded.done) {
            isBusyWithOrder = false;
            const errAttach = `⛔ No se pudieron adjuntar los archivos en Gemini Web (${
              (attachRes && attachRes.error) || (uploaded && !uploaded.done ? 'la subida no terminó' : 'sin respuesta')
            }).`;
            if (!(payload.prodKind === 'REVIEW' && payload.remoteStage && payload.parallelNewTab)) {
              reportProdOutcome(payload, { ok: false, error: errAttach });
            }
            // The review of a video in a tab of its own ends here: said as the error it is, so its tab is let go
            reportStatus(payload.parallelNewTab ? 'ERROR' : 'WORKING', errAttach, { stageNumber: payload.stageNumber });
            processNextQueuedPrompt();
            return;
          }
          await sleep(600);
          // Gemini puts «Aspect ratio» back when a picture is attached (Video 35, 12/15/2026): 16:9 (and for a
          // video, 10 s landscape) is chosen again after the files
          if (payload.prodOrder && (wantCreateImage || wantCreateVideo) && !payload.skipModelSwitch) {
            let again = null;
            try {
              again = await configureGeminiModelAndDeepResearch(
                wantHighThinking,
                false,
                !wantHighThinking,
                wantCreateImage,
                String(payload.aspectRatio || '16:9'),
                false,
                orderModelName.toUpperCase(),
                {
                  enableCreateVideo: wantCreateVideo,
                  videoDuration: String(payload.videoDuration || '10'),
                  thinkingLevel: resolvedThinkingLevel,
                }
              );
            } catch {}
            if (wantCreateVideo && (!again || !again.createVideoOk)) {
              isBusyWithOrder = false;
              const errCfg = `⛔ Tras adjuntar, «Create video» no quedó en 10 s y horizontal; no se envió el pedido.${
                again && Array.isArray(again.diag) && again.diag.length ? ` [${again.diag.join(' · ').slice(0, 300)}]` : ''
              }`;
              reportProdOutcome(payload, { ok: false, error: errCfg });
              reportStatus('WORKING', errCfg, { stageNumber: payload.stageNumber });
              processNextQueuedPrompt();
              return;
            }
          }
        }

        const initialResponses = getModelResponseElements();
        const initialCount = initialResponses.length;
        const initialLatestSnapshot = extractLatestGeminiResponse();
        const initialLastText = initialLatestSnapshot.text;
        const initialLastImageUrl =
          initialLatestSnapshot.images.length > 0
            ? initialLatestSnapshot.images[initialLatestSnapshot.images.length - 1]
            : '';
        const initialUserQueries = document.querySelectorAll(
          'user-query, [data-message-author-role="user"]'
        ).length;

        const basePrompt = String(payload.prompt || '');
        const stageNumPayload = Number(payload.stageNumber) || 0;
        // Stage 6 of a long documentary is asked in parts. With every scene requested in one answer (245 on
        // Video 33, 12/04/2026) Gemini stayed on "Stop" for minutes without starting, the chat was reloaded
        // and the order was lost; a request for a few dozen scenes starts within a minute. The first order
        // asks for scenes 1-50 only and the usual auto-continuation asks for the rest, 50 at a time.
        const stage8TotalScenes = Number(payload.expectedClipCount) || 0;
        // «Continuar desde Clip N» only asks for the scenes from N on, so its first part is the next fifty, not 1-50 again
        // (an order of the classic catalogue keeps the words it always had)
        const stage8Resume = /DYNAMIC CINEMATOGRAPHY CATALOGUE V2/.test(basePrompt)
          ? basePrompt.match(/^MANDATORY RESUME RANGE[^\n]*? Output ONLY scenes 0*(\d+) through /m)
          : null;
        const stage8From = stage8Resume ? parseInt(stage8Resume[1], 10) : 1;
        const stage8To = stage8From + 49;
        const stage8FromLabel = String(stage8From).padStart(2, '0');
        const isFirstPartOfLongStage8 =
          stageNumPayload === 8 &&
          stage8TotalScenes - stage8From + 1 > 100 &&
          !(Number(payload.continuationRound) > 0) &&
          !String(payload.accumulatedStage8Text || '').trim();
        const rawPrompt = isFirstPartOfLongStage8
          ? `${basePrompt}\n\nDELIVERY IN PARTS (MANDATORY — this overrides any instruction above about writing every row in a single answer): this documentary has ${stage8TotalScenes} scenes and one answer cannot hold them all. In THIS answer write ONLY ${stage8Resume ? '' : 'the operational header and '}Image ${stage8FromLabel} / Clip ${stage8FromLabel} through Image ${stage8To} / Clip ${stage8To}, every one of them complete, and STOP right after scene ${stage8To}. Do NOT write scene ${stage8To + 1} or any later scene, do NOT write the "=== ON-SCREEN GRAPHICS ===" block yet, and do NOT summarize or shorten any prompt: the following rows will be requested in the next messages.`
          : basePrompt;
        const preserveStageNewlines =
          stageNumPayload === 4 ||
          stageNumPayload === 5 ||
          stageNumPayload === 6 ||
          stageNumPayload === 8 ||
          stageNumPayload === 80 ||
          stageNumPayload === 101 ||
          stageNumPayload === 505;
        const promptFingerprint = normalizeCompareText(rawPrompt.slice(0, 120));
        try {
          document.documentElement.setAttribute('data-huellas-sent-at', '0');
        } catch {}
        setInputText(inputEl, rawPrompt, preserveStageNewlines);
        reportStatus('PROMPT_INJECTED', 'Prompt pegado en Gemini Web, enviando orden...', {
          stageNumber: payload.stageNumber,
        });

        // Also ask background.js to run MAIN-world Quill injection & Send click right now (after model switch is done)
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_MAIN_WORLD_INJECT_AND_SUBMIT',
            prompt: rawPrompt,
            stageNumber: stageNumPayload,
            autoSubmit: payload.autoSubmit !== false,
          })
          .catch(() => {});

        if (payload.autoSubmit !== false) {
          // 3. Persistent submit retry loop: keep clicking Send / waking Quill until the text box empties or Gemini starts generating
          for (let attempt = 0; attempt < 30; attempt++) {
            await sleep(attempt === 0 ? 350 : 400);

            const currentResponsesCount = getModelResponseElements().length;
            const currentInputEl = findPromptInput() || inputEl;
            const remainingText = (
              currentInputEl.value ??
              currentInputEl.innerText ??
              currentInputEl.textContent ??
              ''
            ).trim();

            const currentUserQueries = document.querySelectorAll(
              'user-query, [data-message-author-role="user"]'
            ).length;
            if (
              isGeminiStillGenerating() ||
              currentResponsesCount > initialCount ||
              currentUserQueries > initialUserQueries
            ) {
              break;
            }
            // One Send per order: never press again until Gemini has had time to show the first one
            if (msSincePromptSent() < SEND_CONFIRM_WAIT_MS) continue;
            // An empty box does NOT mean it was sent: Gemini turns very long pastes into an attached
            // "pasted text" chip, so keep clicking Send while it is enabled.
            if (remainingText.length < 5) {
              const chipSendBtn = findSendButton();
              if (chipSendBtn) {
                try {
                  markPromptSentNow();
                  chipSendBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                  chipSendBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                  chipSendBtn.click();
                } catch {}
                continue;
              }
              if (attempt >= 14) break;
              continue;
            }

            if (collapseDuplicatedPrompt(currentInputEl, rawPrompt, preserveStageNewlines)) {
              await sleep(250);
            }
            let sendBtn = findSendButton();
            if (!sendBtn) {
              // Wake up Quill / Angular FormControl if Send button is still disabled
              setInputText(currentInputEl, rawPrompt, preserveStageNewlines);
              chrome.runtime
                .sendMessage({
                  type: 'GEMINI_MAIN_WORLD_INJECT_AND_SUBMIT',
                  prompt: rawPrompt,
                  stageNumber: stageNumPayload,
                  autoSubmit: true,
                })
                .catch(() => {});
              await sleep(180);
              sendBtn = findSendButton();
            }

            if (sendBtn) {
              try {
                markPromptSentNow();
                sendBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                sendBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                sendBtn.click();
              } catch {}
            } else {
              markPromptSentNow();
              currentInputEl.focus();
              currentInputEl.dispatchEvent(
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

          // 3B. The order counts as sent only when Gemini shows it (a new user message or a new answer): a page
          // that was not drawn flips Send to "Stop" without sending anything. If it does not show up, the tab
          // is shown for a moment (last resort) and Send is pressed once more only if it is plainly still unsent.
          const orderShownAsSent = () =>
            document.querySelectorAll('user-query, [data-message-author-role="user"]').length > initialUserQueries ||
            getModelResponseElements().length > initialCount;
          let sendConfirmed = orderShownAsSent();
          for (let i = 0; i < 16 && !sendConfirmed; i++) {
            await sleep(500);
            sendConfirmed = orderShownAsSent();
          }
          let sendRecovery = '';
          let sendPressedAgain = false;
          if (!sendConfirmed) {
            let frontInfo = null;
            try {
              frontInfo = await chrome.runtime.sendMessage({
                type: 'GEMINI_ENSURE_AWAKE',
                stage: payload.stageNumber,
                reason: 'send-unconfirmed',
                requirePicker: false,
                allowFront: !isReview992,
                forceFront: !isReview992,
                maxWaitMs: 8000,
              });
            } catch {}
            sendRecovery = (frontInfo && frontInfo.method) || 'none';
            reportStatus(
              'WORKING',
              '👁️ Gemini no mostró la orden como enviada; se trae su pestaña al frente un momento para comprobarlo y enviarla.',
              { stageNumber: payload.stageNumber }
            );
            for (let i = 0; i < 14 && !sendConfirmed; i++) {
              await sleep(500);
              sendConfirmed = orderShownAsSent();
              if (sendConfirmed) break;
              // Three seconds with the page drawn and still no message, no answer in progress and the text
              // still in the box: it really was not sent. One press, never a second one.
              if (i >= 6 && !sendPressedAgain && !isGeminiStillGenerating() && msSincePromptSent() >= SEND_CONFIRM_WAIT_MS) {
                const againInput = findPromptInput();
                const againText = String((againInput && (againInput.value ?? againInput.innerText)) || '').trim();
                const againBtn = findSendButton();
                if (againBtn && againText.length >= 5) {
                  sendPressedAgain = true;
                  try {
                    markPromptSentNow();
                    againBtn.click();
                  } catch {}
                }
              }
            }
          }
          try {
            chrome.runtime
              .sendMessage({
                type: 'HUELLAS_DEBUG_LOG',
                event: 'gemini:send-check',
                data: {
                  stage: payload.stageNumber,
                  confirmed: sendConfirmed,
                  recovery: sendRecovery || undefined,
                  pressedAgain: sendPressedAgain || undefined,
                  generating: isGeminiStillGenerating(),
                  hidden: document.hidden,
                  wasHidden: Boolean(awakeInfo && awakeInfo.wasHidden),
                  awakeMethod: (awakeInfo && awakeInfo.method) || '',
                },
              })
              .catch(() => {});
            // The hidden tab no longer needs to be kept awake (and, if it was shown, the previous tab comes back)
            chrome.runtime
              .sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: sendConfirmed ? 'sent' : 'send-unconfirmed', delayMs: 2500 })
              .catch(() => {});
          } catch {}

          // Very long prompts are sent by Gemini as an attached "pasted text" chip and the text can stay in the box
          // (once even doubled): when the order already left, empty the box so it is not sent again by accident
          clearLeftoverSentPrompt(rawPrompt, initialUserQueries, payload.stageNumber, 'after-send');

          try {
            const dbgInput = findPromptInput();
            chrome.runtime.sendMessage({
              type: 'HUELLAS_DEBUG_LOG',
              event: 'gemini:after-submit-loop',
              data: {
                stage: payload.stageNumber,
                promptLen: rawPrompt.length,
                inputLen: String((dbgInput && (dbgInput.value ?? dbgInput.innerText)) || '').length,
                sendBtn: Boolean(findSendButton()),
                generating: isGeminiStillGenerating(),
                responses: getModelResponseElements().length,
                initialCount,
                userQueries: document.querySelectorAll('user-query, [data-message-author-role="user"]').length,
                initialUserQueries,
                chips: document.querySelectorAll('uploader-file-preview, file-preview, .file-preview-container, [data-test-id*="file" i]').length,
                hidden: document.hidden,
              },
            }).catch(() => {});
          } catch {}

          const resolvedTargetChatTitle = isStandaloneNoNotebook
            ? ''
            : (chatState && chatState.targetChatTitle) ||
              (payload.enableDeepResearch
                ? payload.deepResearchVideoName ||
                  (payload.videoName
                    ? `${stripDeepResearchSuffix(payload.videoName)}_Deep Research`
                    : '')
                : stripDeepResearchSuffix(payload.videoName || ''));

          // Review orders (prodKind === 'REVIEW') run in dedicated background tabs with HUELLAS_TICK (no keep-drawn hold needed).
          if (payload.prodOrder && String(payload.prodKind || '') !== 'REVIEW') startProdKeepDrawn(payload);
          handedToWatcher = true;
          watchForNewResponse(initialCount, initialLastText, {
            stageNumber: payload.stageNumber,
            taskType: payload.taskType || 'STAGE_GENERATION',
            prodKind: String(payload.prodKind || ''),
            activeOrderStorageKey,
            expectedClipCount: Number(payload.expectedClipCount) || 0,
            continuationRound: Number(payload.continuationRound) || 0,
            prevMaxClipNum: Number(payload.prevMaxClipNum) || 0,
            accumulatedStage8Text: String(payload.accumulatedStage8Text || ''),
            rawOriginalStage8Prompt: String(payload.rawOriginalStage8Prompt || basePrompt || ''),
            remoteCommandId: String(payload.remoteCommandId || payload.commandId || ''),
            enableHighModel: wantHighThinking,
            enableDeepResearch: Boolean(payload.enableDeepResearch),
            enableCreateImage: wantCreateImage,
            standaloneNewChat: isStandaloneNoNotebook,
            noNotebook: isStandaloneNoNotebook,
            mediaType: payload.mediaType,
            optionLabel: payload.optionLabel || 'A',
            attempt: payload.attempt || 1,
            rawPrompt,
            targetChatTitle: resolvedTargetChatTitle,
            docId: payload.docId || '',
            initialUserQueries,
            initialLastImageUrl,
            promptFingerprint,
            chatState,
            originalOrder: payload,
          });

          // Link the chat id once Gemini assigns /app/<chatId> inside the notebook. Text and Deep Research orders
          // are renamed ONCE when they finish (Gemini replaces the title with its auto-title at that point, so an
          // early rename here made every chat be renamed twice); image orders are not renamed at finish, so here.
          if (!isStandaloneNoNotebook && chatState && chatState.nbPath) {
            linkAndRenameAfterSubmit({ ...chatState, linkOnly: !wantCreateImage }, payload.docId || '').catch(() => {});
          }
        } else {
          isBusyWithOrder = false;
          clearActiveStageOrderKey(activeOrderStorageKey);
          try {
            chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'no-auto-submit' }).catch(() => {});
          } catch {}
          processNextQueuedPrompt();
        }
      } catch {
        isBusyWithOrder = false;
        clearActiveStageOrderKey(activeOrderStorageKey);
        try {
          chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'order-exception' }).catch(() => {});
        } catch {}
        processNextQueuedPrompt();
      } finally {
        if (!handedToWatcher) clearActiveStageOrderKey(activeOrderStorageKey);
      }
    })();
  }

  // An order queued behind a "Stop" that no order of this script is watching (an answer left unfinished in
  // that chat) had nobody to send it afterwards. This looks every 2 s and sends it as soon as Gemini is free,
  // and says so on the page when the chat stays on "Stop".
  let queueDrainTimer = null;
  function startQueueDrainWhenIdle() {
    if (queueDrainTimer) return;
    let warned = false;
    // That unfinished answer can be a dead one: its text stopped growing and "Stop" stays on for good (Video 33,
    // 12/03/2026: stuck at 19,679 characters while the next order waited). After 2 minutes with "Stop" on and
    // not one character of change, this presses "Stop" itself so the queued order goes out (user decision
    // 12/03/2026). Never on a Deep Research chat: a report can sit unchanged for many minutes while it works.
    const stalledAnswerSnapshot = () => {
      try {
        const els = getModelResponseElements();
        const last = els.length ? els[els.length - 1] : null;
        return `${els.length}|${last ? String(last.textContent || '').length : 0}`;
      } catch {
        return '';
      }
    };
    let lastSnapshot = stalledAnswerSnapshot();
    let lastChangeAt = Date.now();
    let stopPressedAt = 0;
    queueDrainTimer = setInterval(() => {
      if (promptQueue.length === 0) {
        clearInterval(queueDrainTimer);
        queueDrainTimer = null;
        return;
      }
      if (isBusyWithOrder || activeWatchTimer !== null) {
        lastChangeAt = Date.now();
        return;
      }
      if (!isGeminiStillGenerating()) {
        processNextQueuedPrompt();
        return;
      }
      const snapshotNow = stalledAnswerSnapshot();
      if (snapshotNow !== lastSnapshot) {
        lastSnapshot = snapshotNow;
        lastChangeAt = Date.now();
      }
      const stalledMs = Date.now() - lastChangeAt;
      const stageOfQueued = { stageNumber: promptQueue[0] && promptQueue[0].stageNumber };
      if (!stopPressedAt && stalledMs > 120000) {
        let looksLikeDeepResearch = false;
        try {
          looksLikeDeepResearch =
            Boolean(document.querySelector('deep-research-immersive-panel')) ||
            Boolean(findDeepResearchStartPlanButton()) ||
            hasDeepResearchSuffix((document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim());
        } catch {}
        const stopBtn = looksLikeDeepResearch
          ? null
          : Array.from(
              document.querySelectorAll(
                'button[aria-label*="Stop" i], button[aria-label*="Detener" i], button[aria-label*="Interrumpir" i], button.stop-button, button.send-button.stop, .send-button-container.stop button'
              )
            ).find((b) => isElementVisibleInDom(b));
        stopPressedAt = Date.now();
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:queue-pressed-stop', data: { stage: stageOfQueued.stageNumber, stalledMs, snapshot: snapshotNow, pressed: Boolean(stopBtn), deepResearch: looksLikeDeepResearch, hidden: document.hidden } }).catch(() => {});
        } catch {}
        if (stopBtn) {
          try {
            stopBtn.click();
          } catch {}
          reportStatus(
            'WORKING',
            '⏹️ La respuesta anterior de ese chat llevaba 2 minutos parada con «Stop»; se pulsó «Stop» para que salga la orden en cola.',
            stageOfQueued
          );
          return;
        }
      }
      // "Stop" could not be pressed (or pressing it changed nothing after 20 s): ask the user, once
      if (!warned && stopPressedAt && Date.now() - stopPressedAt > 20000) {
        warned = true;
        reportStatus(
          'WORKING',
          '⚠️ El chat de Gemini muestra una respuesta sin terminar (botón «Stop») desde hace más de 2 minutos y la orden sigue en cola. Pulsa «Stop» en ese chat de Gemini para que salga.',
          stageOfQueued
        );
      }
    }, 2000);
  }

  function handleSendPrompt(payload) {
    try {
      chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:send-prompt', data: { stage: payload.stageNumber, busy: isBusyWithOrder, watching: activeWatchTimer !== null, generating: isGeminiStillGenerating(), queue: promptQueue.length } }).catch(() => {});
    } catch {}
    if (isBusyWithOrder || activeWatchTimer !== null || isGeminiStillGenerating()) {
      promptQueue.push(payload);
      reportStatus(
        'WORKING',
        `⏳ Orden en cola (#${promptQueue.length}) — se enviará automáticamente en cuanto termine la respuesta actual...`,
        { stageNumber: payload.stageNumber }
      );
      startQueueDrainWhenIdle();
      return true;
    }
    executeSinglePromptOrder(payload);
    return true;
  }

  // ==========================================================================
  // Long questions (long-asks.js in the background, 12/24/2026): each in a tab and a chat of its own. A message does ONE
  // thing on this page and answers. What was asked, for how long and what comes next is remembered by the background, so
  // nothing here touches the queue, the watchers or the marks of the documentary's orders.
  // ==========================================================================
  function longAskUserTurns() {
    const turns = document.querySelectorAll('user-query');
    return Array.from(turns.length ? turns : document.querySelectorAll('[data-message-author-role="user"]'));
  }
  // The answer to the question this chat was opened for: whatever somebody writes there afterwards is not it
  function longAskAnswer() {
    const answers = getModelResponseElements();
    const next = longAskUserTurns()[1];
    const own = next
      ? answers.filter((a) => a.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)
      : answers;
    return own.length ? own[own.length - 1] : null;
  }
  function longAskAnswerBlocks(el) {
    const isBlock = (n) => !n.closest('model-thoughts, .thoughts-container, [data-test-id*="thought" i]');
    const all = Array.from(el ? el.querySelectorAll('message-content, .model-response-text') : []).filter(isBlock);
    return all.filter((n) => !all.some((other) => other !== n && other.contains(n)));
  }
  function longAskReportPanel() {
    const open = Array.from(document.querySelectorAll('deep-research-immersive-panel')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 50 && r.height > 50;
    });
    return open.length ? open[open.length - 1] : null;
  }
  function longAskModelLabel() {
    const btn = document.querySelector('[data-test-id="bard-mode-menu-button"], button.input-area-switch');
    if (!btn) return '';
    const innerBtn = btn.matches('button') ? null : btn.querySelector('button');
    const aria = (btn.getAttribute('aria-label') || (innerBtn && innerBtn.getAttribute('aria-label')) || '').trim();
    const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim().replace(/([a-z])([A-Z])/g, '$1 $2');
    return `${aria} ${text}`.replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  // Gemini's own notices, never the text of a long answer (which may well talk about limits and errors)
  const LONG_ASK_REQUESTS_RE = /demasiadas solicitudes|too many requests|\(1155\)|rate limit/i;
  const LONG_ASK_QUOTA_RE =
    /(?:has alcanzado|alcanzaste) (?:el|tu) l[ií]mite|you(?:'|’)ve (?:reached|hit) your (?:[\w-]+ ){0,3}limit|l[ií]mite de (?:uso|deep research|investigaciones)|no (?:more )?(?:deep research )?reports? (?:left|remaining)/i;
  const LONG_ASK_LIMIT_LINE_RE =
    /^(?:gemini (?:said|dijo)\s*)?(?:demasiadas solicitudes|too many requests|has alcanzado|alcanzaste|you(?:'|’)ve (?:reached|hit))/i;
  const LONG_ASK_FAILED_RE =
    /^(?:gemini (?:said|dijo)\s*)?(?:you stopped this response|(?:has )?detuviste esta respuesta|has detenido esta respuesta|an error occurred|something went wrong|se ha producido un error|se produjo un error|ha ocurrido un error|ocurri[oó] un error|algo sali[oó] mal|i seem to be (?:encountering|having) an? (?:error|issue|problem)|i(?:'|’)m having (?:a hard time|trouble) (?:fulfilling|completing|with) |parece que (?:estoy teniendo|tengo|me encuentro con) (?:un )?(?:error|problemas?)|(?:me est[aá] costando|tengo (?:problemas|dificultades) para) (?:cumplir|completar|atender|procesar) )/i;
  // its stock refusals, the ones the documentary's orders already ask again after
  const LONG_ASK_REFUSED_RE =
    /no me han programado|no puedo ayudarte con eso|no puedo ayudar con eso|soy (?:solo )?un modelo de lenguaje|solo soy una ia|I'm not able to help|I can(?:'|’|no)t help with that|I(?:'|’)m just a language model|I(?:'|’)m not programmed|parece que no tengo acceso a ese contenido|don(?:'|’)t seem to have access to that content/i;
  // an answer that carries the last line it was asked for is an answer, whatever it says
  const LONG_ASK_SIGNED_RE = /\bFIN gl-[0-9]{8}-/;

  function longAskLook(research) {
    dismissGeminiBreakReminder('long-ask');
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const squash = (t) => String(t || '').replace(/\s+/g, ' ').trim();
    const answerEl = longAskAnswer();
    const blocks = longAskAnswerBlocks(answerEl);
    const written = blocks.map((b) => b.textContent || '').join('\n').trim();
    const panel = longAskReportPanel();
    const report = panel ? extractDeepResearchReport() : null;

    // (after its plan, an investigation says what goes wrong in another turn)
    const all = getModelResponseElements();
    const lastEl = research && all.length ? all[all.length - 1] : answerEl;
    const last = lastEl === answerEl ? written : longAskAnswerBlocks(lastEl).map((b) => b.textContent || '').join('\n').trim();
    const noticeEl = lastEl && lastEl.querySelector('response-failure-notice');
    // an answer that is nothing but Gemini's own sentence
    const short = squash(last).length < 300 && !LONG_ASK_SIGNED_RE.test(last) ? squash(last) : '';
    const shortLimit = LONG_ASK_LIMIT_LINE_RE.test(short) ? short : '';
    const bars = Array.from(document.querySelectorAll('mat-snack-bar-container, simple-snack-bar, [role="alert"], [role="alertdialog"]'))
      .filter(shown)
      .map((el) => squash(el.innerText || el.textContent).slice(0, 300));
    let notice = squash(noticeEl && noticeEl.textContent).slice(0, 300);
    if (!notice && (LONG_ASK_FAILED_RE.test(short) || LONG_ASK_REFUSED_RE.test(short))) notice = short.slice(0, 300);
    // (with an answer written, a bar about the limit is about the next question; the plan of an investigation is not one)
    const own = [notice, shortLimit].filter(Boolean);
    const said = [...own, ...(written && !(research && !panel) ? [] : bars)];
    const tooMany = said.find((t) => LONG_ASK_REQUESTS_RE.test(t));
    const limitText = tooMany || said.find((t) => LONG_ASK_QUOTA_RE.test(t)) || '';

    const composer = Boolean(findPromptInput());
    const signIn = Array.from(document.querySelectorAll('a, button')).some(
      (el) => /^(?:sign in|iniciar sesi[oó]n|acceder)$/i.test(squash(el.innerText || el.textContent)) && shown(el)
    );
    const account = document.querySelector('a[aria-label*="Google Account" i], a[aria-label*="Cuenta de Google" i]');
    const robot = Array.from(
      document.querySelectorAll('iframe[src*="recaptcha" i], iframe[src*="challenges.cloudflare.com" i], #challenge-running')
    ).some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 100 && r.height > 60;
    });
    const sourceLists = panel ? panel.querySelector('deep-research-source-lists') : null;
    return {
      url: window.location.href,
      hidden: document.hidden,
      composer,
      blocked: robot
        ? 'Gemini pide comprobar que no eres un robot'
        : signIn && !account
          ? 'Gemini pide iniciar sesión en Chrome'
          : '',
      label: longAskModelLabel(),
      generating: isGeminiStillGenerating(),
      turns: longAskUserTurns().length,
      // how the first question of this chat begins, letters and numbers only: whose chat it is
      first: String((longAskUserTurns()[0] || {}).textContent || '').replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 400),
      answers: all.length,
      // the length and the tail say whether it is still being written, without sending the text on every look
      textLen: written.length,
      tail: written.slice(-120),
      // (a block of code has a «Copy» button of its own long before the answer ends)
      notice,
      limit: tooMany ? 'requests' : limitText ? 'quota' : '',
      limitText: limitText.slice(0, 200),
      limitBar: Boolean(limitText && !own.includes(limitText)),
      pageLen: document.body ? (document.body.textContent || '').length : 0,
      canvas: Boolean(!panel && document.querySelector('immersive-panel, code-immersive-panel, immersive-entry-chip')),
      startButton: Boolean(findStartResearchButtonScoped()),
      browsing: isDeepResearchActivelyBrowsing(),
      panel: Boolean(panel),
      chip: Boolean(document.querySelector('immersive-entry-chip')),
      reportLen: report && report.fromPanel ? report.text.length : 0,
      reportTail: report && report.fromPanel ? report.text.slice(-60) : '',
      reportActions: Boolean(report && report.hasReportActions),
      sources: Boolean(
        sourceLists ||
          (panel &&
            /\b(sources used in the report|fuentes usadas en el informe|fuentes utilizadas en el informe)\b/i.test(
              String(panel.textContent || '').slice(-60000)
            ))
      ),
    };
  }

  // What the box holds after pasting. Gemini turns a very long paste into an attached «pasted text»: then it is empty.
  // `attached`: the previews its own pictures already have there
  function longAskChips() {
    return document.querySelectorAll(
      'uploader-file-preview, file-preview, .file-preview-container, [data-test-id*="file-preview" i], [data-test-id*="pasted" i]'
    ).length;
  }
  function longAskBox(prompt, attached) {
    const input = findPromptInput();
    const bare = (t) => String(t || '').replace(/\s+/g, '');
    const want = bare(prompt);
    const have = bare(input ? (input.value ?? input.textContent) : '');
    const chips = longAskChips();
    return {
      box: Boolean(input),
      chars: have.length,
      // letter by letter except for spaces, which each editor counts in its own way
      same: have === want,
      // (with nothing written and nothing attached there is no Send button to press; with a picture there always is one, and
      // only one more preview is the text)
      chip: !have && (attached === undefined ? chips > 0 || Boolean(findSendButton()) : chips > attached),
      lines: input ? input.childElementCount : 0,
      ready: Boolean(findSendButton()),
    };
  }

  function longAskRead(research) {
    const markdown = globalThis.huellasLongAskMarkdown;
    const panel = research ? longAskReportPanel() : null;
    if (panel) {
      const plain = extractDeepResearchReport().text || '';
      const bodies = Array.from(panel.querySelectorAll('.markdown-main-panel, message-content')).filter(
        (b) => !b.closest('[class*="thinking" i], thinking-panel, [data-test-id*="thinking" i]')
      );
      const body = bodies.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)[0];
      let text = '';
      try {
        if (markdown && body) text = markdown(body, { cites: true });
      } catch {}
      // (the reader the documentary's reports have used for months has the last word)
      if (text.length < plain.length * 0.9) text = plain;
      const seen = new Set();
      const sources = Array.from(
        panel.querySelectorAll('deep-research-source-lists a[href^="http"], source-list a[href^="http"], browse-web-item a[href^="http"], sources-list a[href^="http"]')
      )
        .filter((a) => !seen.has(a.href) && seen.add(a.href))
        .map((a) => ({ title: String(a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200), url: a.href }));
      return { text, sources, fromPanel: true, label: longAskModelLabel(), url: window.location.href };
    }
    const el = longAskAnswer();
    const blocks = longAskAnswerBlocks(el);
    const plain = el ? extractCleanResponseFromElement(el).text || '' : '';
    let text = '';
    try {
      if (markdown) text = blocks.map((b) => markdown(b)).filter(Boolean).join('\n\n');
    } catch {}
    if (text.length < plain.length * 0.9) text = plain;
    return { text, sources: [], fromPanel: false, label: longAskModelLabel(), url: window.location.href };
  }

  async function longAskStep(msg) {
    if (msg.step === 'look') return longAskLook(Boolean(msg.research));
    if (msg.step === 'read') return longAskRead(Boolean(msg.research));
    if (msg.step === 'box') return longAskBox(msg.prompt, msg.attached);
    if (msg.step === 'prepare') {
      const cfg = await configureGeminiModelAndDeepResearch(true, Boolean(msg.research), false, false, '', false, msg.model, {
        thinkingLevel: msg.level === 'HIGH' ? 'HIGH' : msg.level === 'MEDIUM' ? 'MEDIUM' : 'LOW',
      });
      return {
        modelOk: Boolean(cfg && cfg.thinkingOk),
        levelOk: Boolean(cfg && cfg.levelOk),
        researchOk: !msg.research || Boolean(cfg && cfg.deepResearchOk),
        model: String((cfg && cfg.verifiedModel) || ''),
        label: longAskModelLabel(),
        diag: cfg && Array.isArray(cfg.diag) ? cfg.diag.slice(-6) : [],
      };
    }
    if (msg.step === 'attach') {
      // straight from the Mac's disk, by the background, as the documentary's orders do
      const r = await chrome.runtime.sendMessage({ type: 'GEMINI_ATTACH_FILE_PATHS', paths: msg.files });
      if (!r || !r.ok) throw new Error(`no se pudo adjuntar: ${(r && r.error) || 'sin respuesta'}`);
      const up = await waitForComposerUploads(msg.files.length, 90000);
      return { attached: up.done, chips: longAskChips() };
    }
    if (msg.step === 'put') {
      const input = findPromptInput();
      if (!input) return { box: false };
      if (longAskUserTurns().length) return { box: true, sent: true };
      input.focus();
      const range = document.createRange();
      range.selectNodeContents(input);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      // the paste event is what keeps every line and every indentation (insertText joins them)
      const data = new DataTransfer();
      data.setData('text/plain', String(msg.prompt || ''));
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }));
      await sleep(600);
      return longAskBox(msg.prompt, msg.attached);
    }
    if (msg.step === 'send') {
      // one press per message; the background looks at the page before asking for another
      if (longAskUserTurns().length || isGeminiStillGenerating()) return { sent: true };
      const btn = findSendButton();
      if (!btn) return { pressed: false };
      markPromptSentNow();
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      btn.click();
      return { pressed: true };
    }
    if (msg.step === 'start') return { started: await clickStartResearch() };
    if (msg.step === 'open-report') {
      const chips = document.querySelectorAll('immersive-entry-chip');
      const chip = chips.length ? chips[chips.length - 1] : null;
      if (chip) (chip.querySelector('button, [role="button"], a') || chip).click();
      return { pressed: Boolean(chip) };
    }
    throw new Error('paso desconocido');
  }

  // Listen for commands from background.js
  const onRuntimeMessage = (msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'GEMINI') return false;

    if (msg.action === 'PING_GEMINI_BUSY') {
      const busyNow = Boolean(
        isBusyWithOrder ||
          activeWatchTimer !== null ||
          promptQueue.length > 0 ||
          isGeminiStillGenerating() ||
          isDeepResearchActivelyBrowsing()
      );
      sendResponse({ ok: true, busy: busyNow });
      return false;
    }

    // The server gave up on this tab's order and sent the next one (background: huellasAbandonSupersededOrder): stop
    // watching it, so its late answer is never handed over, and leave the page to the background's reload
    if (msg.action === 'ABANDON_ORDER') {
      abandonGeneration++;
      try {
        if (activeWatchTimer) clearInterval(activeWatchTimer);
      } catch {}
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'order-abandoned' }).catch(() => {});
      } catch {}
      activeWatchTimer = null;
      window.__HUELLAS_GEMINI_ACTIVE_WATCH_TIMER__ = null;
      isBusyWithOrder = false;
      try {
        sessionStorage.removeItem('huellasUnpaintedWatchToken');
      } catch {}
      clearActiveStageOrderKey();
      reportStatus('WORKING', '⏹️ Orden anterior abandonada: el servidor ya pasó a la siguiente.', {});
      sendResponse({ ok: true });
      return false;
    }

    if (msg.action === 'SEND_PROMPT') {
      const ok = handleSendPrompt(msg);
      sendResponse({ handled: ok });
      return false;
    }

    if (msg.action === 'RENAME_GEMINI_CHAT') {
      (async () => {
        // Wait (max ~60 s) for another order to finish instead of aborting silently
        for (let w = 0; w < 120 && (isBusyWithOrder || isGeminiStillGenerating()); w++) {
          if (w === 0) {
            reportStatus('WORKING', '⏳ Renombrado de chats en espera: Gemini está terminando otra orden...', { docId: msg.docId });
          }
          await sleep(500);
        }
        if (isBusyWithOrder || isGeminiStillGenerating()) {
          reportStatus('ERROR', '⛔ No se renombraron los chats en Gemini: sigue ocupado con otra orden. Pulsa "Actualizar" cuando termine.', { docId: msg.docId });
          sendResponse({ handled: false, busy: true });
          return;
        }
        const notebookName = String(msg.notebookName || 'Huellas de la Humanidad').trim();
        const nbPath = await resolveNotebookPath(notebookName);
        const baseName = stripDeepResearchSuffix(msg.videoName || '');
        const deepName =
          msg.deepResearchVideoName || (baseName ? `${baseName}_Deep Research` : '');
        const oldBaseName = stripDeepResearchSuffix(msg.oldVideoName || '');
        const docId = String(msg.docId || '').trim();
        const docKey = docId || normalizeCompareText(baseName) || normalizeCompareText(oldBaseName);

        if (!nbPath || !baseName) {
          reportStatus(
            'ERROR',
            `⛔ No se renombraron los chats: ${!nbPath ? `no se encontró el Notebook "${notebookName}" en Gemini` : 'nombre de video vacío'}.`,
            { docId }
          );
          sendResponse({ handled: false });
          return;
        }
        await loadKnownNotebookChats(nbPath);

        const stored = getStoredDocChatEntry(docKey, oldBaseName || baseName) || {};
        const knownMainChatId =
          getAppChatIdFromUrl(msg.geminiChatUrl || stored.mainChatUrl || '') ||
          stored.mainChatId ||
          '';
        const knownDeepChatId =
          getAppChatIdFromUrl(msg.geminiDeepResearchChatUrl || stored.deepResearchChatUrl || '') ||
          stored.deepResearchChatId ||
          '';
        const videoNum =
          extractVideoNumberToken(baseName) ||
          extractVideoNumberToken(oldBaseName) ||
          extractVideoNumberToken(stored.baseVideoName || '') ||
          extractVideoNumberToken(stored.mainChatTitle || '');

        const matchesVideoChatTitle = (rawCandTitle, wantDeep) => {
          const cand = String(rawCandTitle || '')
            .replace(/\s*-\s*Google Gemini\s*$/i, '')
            .trim();
          if (!cand) return false;
          if (hasDeepResearchSuffix(cand) !== Boolean(wantDeep)) return false;
          const candBase = stripDeepResearchSuffix(cand);
          const normCand = normalizeCompareText(candBase);
          if (!normCand) return false;
          const knownBases = [
            baseName,
            oldBaseName,
            stored.baseVideoName,
            stripDeepResearchSuffix(stored.mainChatTitle || ''),
            stripDeepResearchSuffix(stored.deepResearchChatTitle || ''),
          ]
            .map(normalizeCompareText)
            .filter(Boolean);
          if (knownBases.includes(normCand)) return true;
          const candNum = extractVideoNumberToken(candBase);
          if (videoNum && candNum && candNum === videoNum) return true;
          return false;
        };

        const renameCurrentOpenAppChat = async (targetTitle, isDeep) => {
          const curChatId = getAppChatIdFromUrl(window.location.href);
          if (!curChatId || !targetTitle) return false;
          await rememberNotebookChat(nbPath, curChatId);
          let renamedOk = false;
          for (let attempt = 0; attempt < 2 && !renamedOk; attempt++) {
            let res = null;
            try {
              res = await chrome.runtime.sendMessage({
                type: 'GEMINI_HARDWARE_RENAME_CURRENT_CHAT',
                title: targetTitle,
                chatId: curChatId,
                nbPath,
                proven: true,
              });
            } catch {}
            renamedOk = Boolean(res && res.ok);
            if (renamedOk || (res && res.error === 'el chat no está dentro del Notebook')) break;
            if (attempt === 0) await sleep(1500);
          }
          if (renamedOk) {
            const chatUrl = `https://gemini.google.com/app/${curChatId}`;
            if (docKey) {
              saveStoredDocChatEntry(
                docKey,
                isDeep
                  ? {
                      baseVideoName: baseName,
                      deepResearchChatId: curChatId,
                      deepResearchChatUrl: chatUrl,
                      deepResearchChatTitle: targetTitle,
                    }
                  : {
                      baseVideoName: baseName,
                      mainChatId: curChatId,
                      mainChatUrl: chatUrl,
                      mainChatTitle: targetTitle,
                    }
              );
            }
            chrome.runtime
              .sendMessage({
                type: 'GEMINI_CHAT_LINKED',
                docId,
                geminiChatUrl: chatUrl,
                geminiChatTitle: targetTitle,
                isDeepResearch: Boolean(isDeep),
                notebookPath: nbPath,
              })
              .catch(() => {});
            reportStatus(
              'WORKING',
              `✏️ Conversación del Notebook actualizada a "${targetTitle}".`,
              { docId }
            );
          }
          return renamedOk;
        };

        let anyRenamed = Boolean(msg.__deepAlreadyRenamed || msg.__mainAlreadyRenamed);
        let mainRenamed = Boolean(msg.__mainAlreadyRenamed);
        let deepRenamed = Boolean(msg.__deepAlreadyRenamed);

        // 1. If the tab is currently open on one of this video's chats, rename it immediately in place
        const curChatId = getAppChatIdFromUrl(window.location.href);
        if (curChatId) {
          const curDocTitle =
            getActiveGeminiChatTitleInDom() ||
            (document.title || '').replace(/\s*-\s*Google Gemini\s*$/i, '').trim();
          const isCurrentVideoDeep =
            (knownDeepChatId && curChatId === knownDeepChatId) ||
            (isInsideNotebook(nbPath) && matchesVideoChatTitle(curDocTitle, true));
          const isCurrentVideoMain =
            !isCurrentVideoDeep &&
            ((knownMainChatId && curChatId === knownMainChatId) ||
              (isInsideNotebook(nbPath) && matchesVideoChatTitle(curDocTitle, false)));

          if (isCurrentVideoDeep && deepName) {
            const r = await renameCurrentOpenAppChat(deepName, true);
            if (r) {
              await sleep(1500);
              anyRenamed = true;
              deepRenamed = true;
            }
          } else if (isCurrentVideoMain && baseName) {
            const r = await renameCurrentOpenAppChat(baseName, false);
            if (r) {
              await sleep(1500);
              anyRenamed = true;
              mainRenamed = true;
            }
          }
        }

        // 2. Enter the Notebook "Huellas de la Humanidad" and check its chat list so both the Main chat and _Deep Research chat (if created) get renamed
        const nav = await goToNotebookPage(nbPath, {
          ...msg,
          target: 'GEMINI',
          action: 'RENAME_GEMINI_CHAT',
          __deepAlreadyRenamed: deepRenamed,
          __mainAlreadyRenamed: mainRenamed,
        });
        if (nav.navigating) {
          sendResponse({ handled: true, navigating: true });
          return;
        }
        if (nav.ok) {
          for (let i = 0; i < 35 && listNotebookPageChats().length === 0; i++) {
            await sleep(220);
          }
          await sleep(450);

          // First check if a _Deep Research chat for this video exists in the Notebook and needs renaming (with ground-truth verification in Notebook rows)
          let chats = listNotebookPageChats();
          for (let deepTry = 0; deepTry < 2; deepTry++) {
            const deepMatch = chats.find((c) => matchesVideoChatTitle(c.title, true));
            if (!deepMatch || !deepName) break;
            if (normalizeCompareText(deepMatch.title) === normalizeCompareText(deepName)) {
              deepRenamed = true;
              anyRenamed = true;
              break;
            }
            const startNbUrl = window.location.href;
            deepMatch.btn.click();
            const opened = await waitForUrl(
              (u) => Boolean(getAppChatIdFromUrl(u)) && u !== startNbUrl,
              9000
            );
            if (!opened) break;
            await sleep(1800);
            await renameCurrentOpenAppChat(deepName, true);
            await sleep(1500);
            // Return to Notebook page to verify the row title in <project-chat-row> and check Main chat
            const backNav = await goToNotebookPage(nbPath, {
              ...msg,
              target: 'GEMINI',
              action: 'RENAME_GEMINI_CHAT',
              __deepAlreadyRenamed: false,
              __mainAlreadyRenamed: mainRenamed,
            });
            if (backNav.navigating) {
              sendResponse({ handled: true, navigating: true });
              return;
            }
            for (let i = 0; i < 35 && listNotebookPageChats().length === 0; i++) {
              await sleep(220);
            }
            await sleep(600);
            chats = listNotebookPageChats();
            const verifyDeepRow = chats.find((c) => matchesVideoChatTitle(c.title, true));
            if (
              verifyDeepRow &&
              normalizeCompareText(verifyDeepRow.title) === normalizeCompareText(deepName)
            ) {
              deepRenamed = true;
              anyRenamed = true;
              break;
            }
          }

          // Now check if the Main chat for this video exists in the Notebook and needs renaming (or linking)
          const mainMatch = chats.find((c) => matchesVideoChatTitle(c.title, false));
          if (mainMatch && baseName) {
            if (normalizeCompareText(mainMatch.title) === normalizeCompareText(baseName)) {
              mainRenamed = true;
              anyRenamed = true;
            } else {
              const startNbUrl = window.location.href;
              mainMatch.btn.click();
              const opened = await waitForUrl(
                (u) => Boolean(getAppChatIdFromUrl(u)) && u !== startNbUrl,
                9000
              );
              if (opened) {
                await sleep(1600);
                const r = await renameCurrentOpenAppChat(baseName, false);
                if (r) {
                  await sleep(1500);
                  anyRenamed = true;
                  mainRenamed = true;
                }
                const endNav = await goToNotebookPage(nbPath, {
                  ...msg,
                  target: 'GEMINI',
                  action: 'RENAME_GEMINI_CHAT',
                  __deepAlreadyRenamed: deepRenamed,
                  __mainAlreadyRenamed: mainRenamed,
                });
                if (endNav.navigating) {
                  sendResponse({ handled: true, navigating: true });
                  return;
                }
                for (let i = 0; i < 30 && listNotebookPageChats().length === 0; i++) {
                  await sleep(220);
                }
              }
            }
          }
        }

        // Fallback: open the known main chat (/app/<id>) directly if it was not found by title in the Notebook
        if (
          !mainRenamed &&
          knownMainChatId &&
          !msg.__huellasDirectMainTried &&
          getAppChatIdFromUrl(window.location.href) !== knownMainChatId
        ) {
          const navDirect = await requestNavigateAndResume(`https://gemini.google.com/app/${knownMainChatId}`, {
            ...msg,
            target: 'GEMINI',
            action: 'RENAME_GEMINI_CHAT',
            __huellasDirectMainTried: true,
            __deepAlreadyRenamed: deepRenamed,
            __mainAlreadyRenamed: mainRenamed,
          });
          if (navDirect) {
            sendResponse({ handled: true, navigating: true });
            return;
          }
        }
        let seenTitles = '';
        try {
          seenTitles = listNotebookPageChats().map((c) => c.title).slice(0, 8).join(' | ');
          console.log('[Huellas RENAME] main:', mainRenamed, 'deep:', deepRenamed, 'chats:', seenTitles);
        } catch {}
        if (anyRenamed) {
          reportStatus(
            'WORKING',
            `✅ Gemini: ${mainRenamed ? `chat principal → "${baseName}"` : 'chat principal no encontrado'}${deepRenamed ? ` · Deep Research → "${deepName}"` : ''}.`,
            { docId }
          );
          try {
            chrome.runtime
              .sendMessage({
                type: 'REMOTE_RENAME_COMPLETED',
                commandId: msg.commandId || '',
                docId,
                videoName: baseName,
                deepResearchVideoName: deepName,
                mainRenamed,
                deepRenamed,
                seenTitles,
              })
              .catch(() => {});
          } catch {}
        } else {
          reportStatus(
            'ERROR',
            `⛔ No se encontró en el Notebook ningún chat de "${oldBaseName || baseName}"${videoNum ? ` (Video ${videoNum})` : ''} para renombrar.${seenTitles ? ` Chats visibles: ${seenTitles}` : ''}`,
            { docId }
          );
        }
        sendResponse({ handled: anyRenamed });
      })();
      return true;
    }

    if (msg.action === 'GEM_SCOPED_RENAME_UNUSED') {
      (async () => {
        const nbInfo = await getSavedNotebookInfo();
        const cur = parseGemUrl(window.location.href);
        const baseName = stripDeepResearchSuffix(msg.videoName || '');
        const deepName =
          msg.deepResearchVideoName || (baseName ? `${baseName}_Deep Research` : '');
        const isDeepChat =
          Boolean(cur.chatId) &&
          (parseGemUrl(msg.geminiDeepResearchChatUrl || '').chatId === cur.chatId ||
            hasDeepResearchSuffix(getActiveGeminiChatTitleInDom()));
        let ok = false;
        if (nbInfo.gemId && cur.gemId === nbInfo.gemId && cur.chatId) {
          ok = await renameGeminiConversationInDom(isDeepChat ? deepName : baseName, window.location.href, msg.docId, {
            isDeepResearch: isDeepChat,
            strictGemId: nbInfo.gemId,
            strictChatId: cur.chatId,
          });
        }
        sendResponse({ handled: ok });
      })();
      return true;
    }

    if (msg.action === 'LEGACY_RENAME_GEMINI_CHAT_DISABLED') {
      (async () => {
        const baseName = stripDeepResearchSuffix(msg.videoName || '');
        const deepName =
          msg.deepResearchVideoName || (baseName ? `${baseName}_Deep Research` : '');
        const currentTitle = getActiveGeminiChatTitleInDom();
        const isCurrentlyInDeepChat = hasDeepResearchSuffix(currentTitle);

        let ok = false;
        if (isCurrentlyInDeepChat && deepName) {
          ok = await renameGeminiConversationInDom(
            deepName,
            msg.geminiDeepResearchChatUrl || window.location.href,
            msg.docId,
            { isDeepResearch: true, isActiveTabChat: true }
          );
          if (baseName && msg.geminiChatUrl) {
            await renameGeminiConversationInDom(baseName, msg.geminiChatUrl, msg.docId, {
              isDeepResearch: false,
              isActiveTabChat: false,
            });
          }
        } else if (baseName) {
          ok = await renameGeminiConversationInDom(
            baseName,
            msg.geminiChatUrl || window.location.href,
            msg.docId,
            { isDeepResearch: false, isActiveTabChat: true }
          );
          if (deepName && msg.geminiDeepResearchChatUrl) {
            await renameGeminiConversationInDom(
              deepName,
              msg.geminiDeepResearchChatUrl,
              msg.docId,
              { isDeepResearch: true, isActiveTabChat: false }
            );
          }
        }
        sendResponse({ handled: ok });
      })();
      return true;
    }

    if (msg.action === 'SCAN_GEMINI_THUMBNAILS' || msg.action === 'GRAB_LAST_MEDIA') {
      (async () => {
        const responses = getModelResponseElements();
        // "Recapturar de Gemini" asks for one orientation: an image of the other shape is not the one wanted
        const wantOrientation = String(msg.orientation || '');
        const fitsOrientation = (src) => {
          if (!wantOrientation) return true;
          const im = Array.from(document.querySelectorAll('img')).find((i) => i.src === src);
          if (!im || !im.naturalWidth || !im.naturalHeight) return true;
          const portrait = im.naturalHeight > im.naturalWidth;
          return wantOrientation === 'VERTICAL_9X16' ? portrait : !portrait;
        };
        let foundUrl = '';
        // lastResponseOnly: the server's rescue of a language thumbnail (12/14/2026) only takes the picture of the
        // chat's last answer, never an older one of another order
        const firstIndex = msg.lastResponseOnly ? Math.max(0, responses.length - 1) : 0;
        for (let i = responses.length - 1; i >= firstIndex && !foundUrl; i--) {
          // A picture still being made is not taken yet (the rescue asks again later)
          if (msg.lastResponseOnly && hasPendingImageGenerationInResponse(responses[i])) break;
          const extracted = extractCleanResponseFromElement(responses[i]);
          const imgs = (extracted.images || []).filter(fitsOrientation);
          if (imgs.length > 0) foundUrl = imgs[imgs.length - 1];
        }
        if (!foundUrl) {
          // quietIfNone: the background is trying every Gemini tab and reports the final result itself
          if (!msg.quietIfNone) {
            reportStatus('ERROR', '⚠️ No se encontró ninguna miniatura generada en este chat de Gemini Web.');
          }
          sendResponse({ handled: false });
          return;
        }
        const dataUrl = await convertGeminiImageUrlToDataUrl(foundUrl);
        const optLabel = msg.optionLabel || 'A';
        chrome.runtime
          .sendMessage({
            type: 'FLOW_THUMBNAIL_CAPTURED',
            provider: 'GEMINI',
            option: optLabel,
            imageDataUrl: dataUrl,
            imageUrl: foundUrl,
            docId: msg.docId || '',
            ...(wantOrientation ? { orientation: wantOrientation } : {}),
          })
          .catch(() => {});
        reportStatus('COMPLETED', `🖼️ Miniatura capturada desde Gemini Web e importada a Huellas Master.`);
        sendResponse({ handled: true });
      })();
      return true;
    }

    if (msg.action === 'GRAB_LAST_RESPONSE' || msg.action === 'SYNC_STAGE11_FROM_GEMINI') {
      const latest = extractLatestGeminiResponse();
      const stageNum = Number(msg.stageNumber) || 0;
      const isStage11Family =
        msg.action === 'SYNC_STAGE11_FROM_GEMINI' ||
        stageNum === 11 ||
        stageNum === 111 ||
        stageNum === 112 ||
        stageNum === 113 ||
        stageNum === 114;
      const stage11Bundle = isStage11Family ? scanAllStage11ResponsesFromChat() : undefined;
      let resolvedText = latest.text;
      if (stage11Bundle) {
        if (stageNum === 111 && stage11Bundle.youtube) resolvedText = stage11Bundle.youtube;
        else if (stageNum === 112 && stage11Bundle.facebook) resolvedText = stage11Bundle.facebook;
        else if (stageNum === 113 && stage11Bundle.pinnedComment) resolvedText = stage11Bundle.pinnedComment;
        else if (stageNum === 114 && stage11Bundle.youtubeTags) resolvedText = stage11Bundle.youtubeTags;
        else if (stageNum === 11 && stage11Bundle.youtube) resolvedText = stage11Bundle.youtube;
      }
      chrome.runtime.sendMessage({
        type: 'GEMINI_RESPONSE_READY',
        stageNumber: msg.stageNumber,
        taskType: msg.taskType || (msg.action === 'SYNC_STAGE11_FROM_GEMINI' ? 'AUTO_RECOVER_STAGE11' : 'MANUAL_GRAB'),
        text: resolvedText,
        images: latest.images,
        ...(stage11Bundle ? { stage11Bundle } : {}),
      }).catch(() => {});
      sendResponse({ handled: true, textLength: (resolvedText || '').length, stage11Bundle });
      return false;
    }

    if (msg.action === 'LONG_ASK_STEP') {
      longAskStep(msg)
        .then((r) => sendResponse({ ok: true, ...r }))
        .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err).slice(0, 300) }));
      return true;
    }

    if (
      msg.action === 'ASK_EXTERNAL_QUICK_ANSWERS' ||
      msg.action === 'ASK_EXTERNAL_CARBON_LOW' ||
      msg.action === 'ASK_EXTERNAL_CARBON_HIGH' ||
      msg.action === 'ASK_EXTERNAL_ARGON_HIGH'
    ) {
      const requestId = String(msg.requestId || '').trim();
      const rawPrompt = String(msg.prompt || '').trim();
      const reqTargetModel = String(msg.targetModel || '').trim().toUpperCase();
      const wantQuickAnswers =
        msg.action === 'ASK_EXTERNAL_QUICK_ANSWERS' ||
        reqTargetModel === 'QUICK_ANSWERS' ||
        String(msg.thinkingLevel || '').toUpperCase() === 'QUICK_ANSWERS';
      const wantHigh =
        !wantQuickAnswers &&
        (reqTargetModel === 'CARBON_HIGH' ||
          msg.action === 'ASK_EXTERNAL_CARBON_HIGH' ||
          msg.action === 'ASK_EXTERNAL_ARGON_HIGH' ||
          String(msg.thinkingLevel || '').toUpperCase() === 'HIGH');
      // Every Gemini order runs on the Neon model (user decision 2026-11-25)
      const expectedCanonicalLabel = 'Neon';
      sendResponse({ handled: true, requestId });
      (async () => {
        try {
          let inputEl = null;
          for (let i = 0; i < 30; i++) {
            inputEl = findPromptInput();
            if (inputEl) break;
            await sleep(300);
          }
          if (!inputEl) {
            chrome.runtime
              .sendMessage({
                type: 'EXTERNAL_GEMINI_ASK_RESULT',
                requestId,
                ok: false,
                error: 'No se encontró la caja de texto en Gemini Web.',
              })
              .catch(() => {});
            return;
          }

          const readCurrentGeminiModeLabel = () => {
            const composerEl = findPromptInput();
            const composerRect = composerEl ? composerEl.getBoundingClientRect() : null;
            const composerRoot =
              (composerEl &&
                composerEl.closest('input-area-v2, .input-area-container, .input-area, .text-input-field, form')) ||
              document;
            const switcherSelectors = [
              '[data-test-id="bard-mode-menu-button"]',
              'button.input-area-switch',
              'button[aria-label*="mode picker" i]',
              'button[aria-label*="selector de modo" i]',
              'button[aria-label*="currently " i]',
              'button[aria-label*="actualmente " i]',
            ];
            let btn = null;
            for (const scope of [composerRoot, document]) {
              for (const sel of switcherSelectors) {
                const el = scope.querySelector(sel);
                if (el && el.offsetParent !== null && !el.closest('bard-sidenav, side-navigation')) {
                  btn = el;
                  break;
                }
              }
              if (btn) break;
            }
            if (!btn) {
              const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
                (el) =>
                  el &&
                  el.offsetParent !== null &&
                  !el.closest(
                    '.cdk-overlay-container, .cdk-overlay-popover, bard-sidenav, side-navigation, header, bard-mode-switcher'
                  )
              );
              if (composerRect) {
                btn =
                  allBtns.find((el) => {
                    const r = el.getBoundingClientRect();
                    if (
                      r.bottom < composerRect.top - 70 ||
                      r.top > composerRect.bottom + 95 ||
                      r.left < composerRect.left + 40
                    ) {
                      return false;
                    }
                    const t = `${el.getAttribute('aria-label') || ''} ${el.innerText || el.textContent || ''}`
                      .replace(/\s+/g, ' ')
                      .trim();
                    return /\b(quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido|carbon|argon|flash|pro|high|low|medium|mode|modo|thinking)\b/i.test(
                      t
                    );
                  }) || null;
              }
              if (!btn) {
                btn =
                  allBtns.find((el) => {
                    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                    return /^(?:quick\s*answers?|respuestas?\s*r[aá]pidas?|fast|r[aá]pido)$|^(?:4\s*)?(?:carbon|argon)(?:\s*(?:high|medium|low))?$|^3\.\d+\s*(?:pro|flash(?:-lite)?)$/i.test(
                      t
                    );
                  }) || null;
              }
            }
            if (!btn) return '';
            const innerBtn = btn.matches('button') ? null : btn.querySelector('button');
            const aria = ((btn.getAttribute('aria-label') || '') || (innerBtn && innerBtn.getAttribute('aria-label')) || '')
              .replace(/\s+/g, ' ')
              .trim();
            const inner = (btn.innerText || btn.textContent || '')
              .replace(/\s+/g, ' ')
              .trim()
              .replace(/([a-z])([A-Z])/g, '$1 $2');
            return [aria, inner].filter(Boolean).join(' · ');
          };
          const isVerifiedTargetModelLabel = (lbl) =>
            /\bhelium\b/i.test(String(lbl || '')) &&
            !/\b(carbon|neon|hydrogen|argon)\b/i.test(String(lbl || ''));

          let cfgRes = await Promise.race([
            configureGeminiModelAndDeepResearch(
              true,
              false,
              false,
              false,
              '',
              false,
              'HELIUM',
              { thinkingLevel: 'HIGH' }
            ),
            sleep(25000),
          ]);
          let verifiedModeBeforeSend =
            (cfgRes && cfgRes.verifiedModel) || readCurrentGeminiModeLabel();
          if (!isVerifiedTargetModelLabel(verifiedModeBeforeSend) && !(cfgRes && cfgRes.thinkingVerified)) {
            await sleep(500);
            cfgRes = await Promise.race([
              configureGeminiModelAndDeepResearch(
                true,
                false,
                false,
                false,
                '',
                false,
                'HELIUM',
                { thinkingLevel: 'HIGH' }
              ),
              sleep(20000),
            ]);
            verifiedModeBeforeSend =
              (cfgRes && cfgRes.verifiedModel) || readCurrentGeminiModeLabel();
          }

          try {
            document
              .querySelectorAll(
                '[data-test-id="bard-mode-menu-button"][aria-expanded="true"], button.input-area-switch[aria-expanded="true"], [gemmenutrigger][aria-expanded="true"]'
              )
              .forEach((b) => (b.matches('button') ? b : b.querySelector('button') || b).click());
            document
              .querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')
              .forEach((b) => b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
            const isModePopoverVisible = () =>
              Array.from(
                document.querySelectorAll('.cdk-overlay-popover gem-menu[data-test-id="gem-mode-menu"], .cdk-overlay-popover gem-menu')
              ).some(isGeminiModelPickerMenuEl);
            if (isModePopoverVisible()) {
              document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            }
            if (isModePopoverVisible()) {
              const host = document.querySelector('[data-test-id="bard-mode-menu-button"]');
              const clickBtn = host && (host.matches('button') ? host : host.querySelector('button') || host);
              if (clickBtn) clickBtn.click();
            }
          } catch {}
          await sleep(350);

          const liveDomLabel = readCurrentGeminiModeLabel();
          const hasExplicitWrongModelInPill = /\b(carbon|helium|hydrogen|argon)\b/i.test(liveDomLabel);
          verifiedModeBeforeSend =
            (isVerifiedTargetModelLabel(liveDomLabel) ? liveDomLabel : '') ||
            (cfgRes && cfgRes.verifiedModel) ||
            (cfgRes && (cfgRes.thinkingVerified || cfgRes.thinkingOk) ? expectedCanonicalLabel : '') ||
            liveDomLabel ||
            verifiedModeBeforeSend;
          if (
            hasExplicitWrongModelInPill ||
            (!isVerifiedTargetModelLabel(verifiedModeBeforeSend) && !(cfgRes && cfgRes.thinkingOk))
          ) {
            const diagText = cfgRes && Array.isArray(cfgRes.diag) ? cfgRes.diag.join('; ') : '';
            chrome.runtime
              .sendMessage({
                type: 'EXTERNAL_GEMINI_ASK_RESULT',
                requestId,
                ok: false,
                verifiedModel: verifiedModeBeforeSend || 'desconocido',
                error: `Verificación estricta falló: Gemini Web quedó en "${
                  verifiedModeBeforeSend || 'sin confirmar'
                }" en lugar de ${expectedCanonicalLabel}.${diagText ? ` [diag: ${diagText}]` : ''}`,
              })
              .catch(() => {});
            return;
          }

          // Re-query inputEl AFTER model switching because Angular recreates <rich-textarea>
          for (let i = 0; i < 20; i++) {
            const fresh = findPromptInput();
            if (fresh) {
              inputEl = fresh;
              break;
            }
            await sleep(250);
          }

          const initialCount = getModelResponseElements().length;
          const initialLastText = (extractLatestGeminiResponse().text || '').trim();
          const initialUserQueries = document.querySelectorAll(
            'user-query, [data-message-author-role="user"]'
          ).length;

          setInputText(inputEl, rawPrompt);
          chrome.runtime
            .sendMessage({
              type: 'GEMINI_MAIN_WORLD_INJECT_AND_SUBMIT',
              prompt: rawPrompt,
              autoSubmit: true,
            })
            .catch(() => {});

          for (let attempt = 0; attempt < 16; attempt++) {
            await sleep(attempt === 0 ? 450 : 500);
            const curCount = getModelResponseElements().length;
            const curUserQueries = document.querySelectorAll(
              'user-query, [data-message-author-role="user"]'
            ).length;
            const curInput = findPromptInput() || inputEl;
            if (
              isGeminiStillGenerating() ||
              curCount > initialCount ||
              curUserQueries > initialUserQueries ||
              !/^https:\/\/gemini\.google\.com\/app\/?$/.test(window.location.href)
            ) {
              break;
            }
            let sendBtn = findSendButton();
            if (!sendBtn) {
              setInputText(curInput, rawPrompt);
              chrome.runtime
                .sendMessage({
                  type: 'GEMINI_MAIN_WORLD_INJECT_AND_SUBMIT',
                  prompt: rawPrompt,
                  autoSubmit: true,
                })
                .catch(() => {});
              await sleep(260);
              sendBtn = findSendButton();
            }
            if (sendBtn) {
              try {
                markPromptSentNow();
                sendBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                sendBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                sendBtn.click();
              } catch {}
            } else {
              curInput.focus();
              curInput.dispatchEvent(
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

          let stableDoneTicks = 0;
          let lastSeenText = '';
          for (let tick = 0; tick < 290; tick++) {
            await sleep(1000);
            const generating = isGeminiStillGenerating();
            const curCount = getModelResponseElements().length;
            const latestText = (extractLatestGeminiResponse().text || '').trim();
            const hasNewTurn =
              curCount > initialCount || (latestText.length > 2 && latestText !== initialLastText);

            if (hasNewTurn && !generating && latestText.length > 2) {
              if (latestText === lastSeenText) {
                stableDoneTicks += 1;
              } else {
                lastSeenText = latestText;
                stableDoneTicks = 1;
              }
              if (stableDoneTicks >= 3) {
                const liveEndLabel = readCurrentGeminiModeLabel();
                const finalVerifiedModel =
                  (isVerifiedTargetModelLabel(liveEndLabel) ? liveEndLabel : '') ||
                  verifiedModeBeforeSend ||
                  expectedCanonicalLabel;
                chrome.runtime
                  .sendMessage({
                    type: 'EXTERNAL_GEMINI_ASK_RESULT',
                    requestId,
                    ok: true,
                    verifiedModel: finalVerifiedModel,
                    response: latestText,
                    chatUrl: window.location.href,
                  })
                  .catch(() => {});
                return;
              }
            } else {
              lastSeenText = latestText;
              stableDoneTicks = 0;
            }
          }

          const finalFallback = (extractLatestGeminiResponse().text || '').trim();
          chrome.runtime
            .sendMessage({
              type: 'EXTERNAL_GEMINI_ASK_RESULT',
              requestId,
              ok: finalFallback.length > 2,
              response: finalFallback,
              chatUrl: window.location.href,
              error: finalFallback.length > 40 ? undefined : 'Timeout esperando respuesta completa en Gemini Web.',
            })
            .catch(() => {});
        } catch (err) {
          chrome.runtime
            .sendMessage({
              type: 'EXTERNAL_GEMINI_ASK_RESULT',
              requestId,
              ok: false,
              error: String(err?.message || err),
            })
            .catch(() => {});
        }
      })();
      return false;
    }

    return false;
  };
  window.__HUELLAS_GEMINI_MESSAGE_LISTENER__ = onRuntimeMessage;
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  if (window.__HUELLAS_GEMINI_KEEPALIVE_TIMER__) {
    clearInterval(window.__HUELLAS_GEMINI_KEEPALIVE_TIMER__);
  }
  window.__HUELLAS_GEMINI_KEEPALIVE_TIMER__ = setInterval(() => {
    try {
      if (chrome?.runtime?.id) {
        chrome.runtime.sendMessage({ type: 'HUELLAS_KEEPALIVE' }).catch(() => {});
      }
    } catch {}
  }, 15000);

  chrome.runtime.sendMessage({
    type: 'CONTENT_SCRIPT_READY',
    service: 'GEMINI',
  }).catch(() => {});

  // Immediately scan existing chat turns on script load in case Stage 11 responses (YouTube, Facebook, Pinned Comment, Tags) are in this tab
  setTimeout(() => {
    try {
      const bundle = scanAllStage11ResponsesFromChat();
      if (bundle.youtube || bundle.facebook || bundle.pinnedComment || bundle.youtubeTags) {
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_RESPONSE_READY',
            stageNumber: 111,
            taskType: 'AUTO_RECOVER_STAGE11',
            text: bundle.youtube || bundle.pinnedComment || bundle.facebook || bundle.youtubeTags,
            images: [],
            stage11Bundle: bundle,
          })
          .catch(() => {});
      }
    } catch {}
  }, 350);

  // Resume the wait of an order whose chat was reloaded WITHOUT resending it because Gemini's answer never
  // reached the page (reloadChatWithoutResending). The token in sessionStorage ties the record to this tab.
  // No timer before the first step: a page loaded in a hidden tab may run its timers only once a minute.
  (async () => {
    let token = '';
    try {
      token = sessionStorage.getItem('huellasUnpaintedWatchToken') || '';
    } catch {}
    if (!token) return;
    try {
      sessionStorage.removeItem('huellasUnpaintedWatchToken');
    } catch {}
    const logResume = (data) => {
      try {
        chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:unpainted-resume', data }).catch(() => {});
      } catch {}
    };
    let rec = null;
    const watchStorageKey = `huellasGeminiUnpaintedWatch_${token}`;
    try {
      const st = await chrome.storage.local.get([watchStorageKey, 'huellasGeminiUnpaintedWatch']);
      rec = (st && st[watchStorageKey]) || (st && st.huellasGeminiUnpaintedWatch) || null;
    } catch {}
    if (!rec || rec.token !== token) return;
    try {
      await chrome.storage.local.remove([watchStorageKey, 'huellasGeminiUnpaintedWatch']);
    } catch {}
    const meta = rec.meta || {};
    const startedAt = Date.now();
    const myAbandonGen = abandonGeneration;
    const giveUp = (why, extra) => {
      // The server already gave this order up (ABANDON_ORDER): nothing more is sent for it
      if (myAbandonGen !== abandonGeneration) return;
      logResume({ stage: meta.stageNumber, matched: false, why, ...(extra || {}) });
      // The order is not in the chat after the reload: Gemini never stored it, so sending it again cannot leave it
      // twice. A Neon order goes once to Helium, the second option (user rule: Helium after ONE Neon failure). In
      // Video 35's chat Neon lost 6 orders like this on 12/19/2026 while Helium answered the same ones in ~20 s.
      // Only for the server's questions (980) and Viral Clips (970): the documentary's stages keep their own handling
      const lostOrder = meta && meta.originalOrder;
      const lostStage = Number(meta && meta.stageNumber) || 0;
      if (
        (why === 'order-not-in-chat' || why === 'only-the-previous-answer') &&
        (lostStage === 980 || lostStage === 970) &&
        lostOrder &&
        !lostOrder.__fallbackMediumTried &&
        !lostOrder.__heliumTried &&
        !lostOrder.__hydrogenTried
      ) {
        const fallbackOrder = {
          ...lostOrder,
          preferredModel: 'HELIUM',
          thinkingLevel: 'MEDIUM',
          enableHighModel: false,
          __fallbackMediumTried: true,
          __heliumTried: true,
          __phantomRetries: 2,
        };
        try {
          chrome.runtime.sendMessage({ type: 'HUELLAS_DEBUG_LOG', event: 'gemini:helium-medium-retry', data: { stage: meta.stageNumber, lost: why } }).catch(() => {});
        } catch {}
        reportStatus('WORKING', '🔁 Gemini (Helium · High) no guardó la orden; último intento con Helium · Medium...', { stageNumber: meta.stageNumber });
        try {
          chrome.runtime.sendMessage({ type: 'GEMINI_ORDER_RETRYING', stageNumber: lostStage, model: 'HELIUM' }).catch(() => {});
        } catch {}
        // The order stays "busy" until the page is replaced; if the resend cannot start, it ends as an error
        const resendFailed = () => {
          if (myAbandonGen !== abandonGeneration) return;
          endAsError();
        };
        chrome.runtime
          .sendMessage({
            type: 'GEMINI_NAVIGATE_AND_RESUME',
            url: window.location.href.split(/[?#]/)[0],
            order: fallbackOrder,
          })
          .then((r) => {
            if (!r || !r.ok) resendFailed();
          })
          .catch(resendFailed);
        return;
      }
      endAsError();
    };
    const endAsError = () => {
      isBusyWithOrder = false;
      clearActiveStageOrderKey(meta);
      reportStatus(
        'ERROR',
        '⚠️ Gemini no llegó a responder a esta orden (tampoco apareció al recargar el chat). No se guardó nada; vuelve a enviarla.',
        meta
      );
      processNextQueuedPrompt();
    };
    if (activeWatchTimer || isBusyWithOrder) {
      logResume({ stage: meta.stageNumber, matched: false, why: 'another-order-running' });
      return;
    }
    isBusyWithOrder = true;
    currentOrderModelWarning = String(rec.modelWarning || '');
    if (!(Number(rec.until) > Date.now()) || rec.chatPath !== window.location.pathname) {
      giveUp(rec.chatPath !== window.location.pathname ? 'other-chat' : 'expired');
      return;
    }
    reportStatus('GENERATING', '🔄 Chat recargado sin reenviar la orden; buscando la respuesta de Gemini...', meta);
    // A page loaded in a hidden tab is not drawn: wake it up (and get the timer ticks back) before reading it
    let awake = null;
    try {
      awake = await chrome.runtime.sendMessage({
        type: 'GEMINI_ENSURE_AWAKE',
        stage: meta.stageNumber,
        reason: 'unpainted-resume',
        requirePicker: false,
        keepTicks: true,
        maxWaitMs: 20000,
      });
    } catch {}
    const fingerprint = String(rec.promptFingerprint || '').slice(0, 40);
    const sentTurn = String(rec.sentTurnText || '').slice(0, 80);
    const readTurns = () => {
      const userTurns = Array.from(document.querySelectorAll('user-query, [data-message-author-role="user"]'));
      const lastUserTurn = userTurns[userTurns.length - 1] || null;
      const lastUserText = lastUserTurn
        ? normalizeCompareText((lastUserTurn.innerText || lastUserTurn.textContent || '').slice(0, 300))
        : '';
      const isOurs = Boolean(
        lastUserText &&
          ((fingerprint && lastUserText.includes(fingerprint)) ||
            (sentTurn.length >= 12 && lastUserText.slice(0, 80) === sentTurn))
      );
      return { userTurns, lastUserTurn, lastUserText, isOurs };
    };
    let turns = readTurns();
    const findDeadline = Date.now() + 45000;
    while (!turns.isOurs && Date.now() < findDeadline) {
      await sleep(700);
      turns = readTurns();
    }
    if (!turns.isOurs) {
      giveUp('order-not-in-chat', {
        userQueries: turns.userTurns.length,
        lastUserTurn: turns.lastUserText.slice(0, 60),
        awake: awake && awake.method,
        ms: Date.now() - startedAt,
      });
      return;
    }
    // Give the reply of that turn a moment to be drawn next to it
    await sleep(1500);
    turns = readTurns();
    const responsesNow = getModelResponseElements();
    const lastResponse = responsesNow[responsesNow.length - 1] || null;
    const answered = Boolean(
      lastResponse &&
        turns.lastUserTurn &&
        turns.lastUserTurn.compareDocumentPosition(lastResponse) & Node.DOCUMENT_POSITION_FOLLOWING
    );
    const answerNow = answered ? extractLatestGeminiResponse().text || '' : '';
    // The same order asked twice in one chat (Stage 6 regenerated) starts with the same words, so the last
    // user turn can be the EARLIER order and its reply the EARLIER answer: the new order was never stored by
    // Gemini. On Video 33 (12/04/2026) that old answer was handed over as the new one. An answer that was
    // already there before the order is not an answer to it.
    const previousAnswerLen = Number(rec.previousAnswerLen) || 0;
    if (
      answered &&
      previousAnswerLen > 40 &&
      Math.abs(answerNow.length - previousAnswerLen) <= Math.max(60, previousAnswerLen * 0.02) &&
      normalizeCompareText(answerNow.slice(0, 200)) === String(rec.previousAnswerHead || '')
    ) {
      giveUp('only-the-previous-answer', {
        userQueries: turns.userTurns.length,
        answerLen: answerNow.length,
        awake: awake && awake.method,
        ms: Date.now() - startedAt,
      });
      return;
    }
    logResume({
      stage: meta.stageNumber,
      matched: true,
      answered,
      answerLen: answerNow.length,
      stop: isGeminiStillGenerating(),
      responses: responsesNow.length,
      userQueries: turns.userTurns.length,
      awake: awake && awake.method,
      ms: Date.now() - startedAt,
    });
    try {
      chrome.runtime.sendMessage({ type: 'GEMINI_RELEASE_AWAKE', why: 'unpainted-resume', delayMs: 15000 }).catch(() => {});
    } catch {}
    // From here the usual watcher finishes the job: it hands the answer over when it is complete, keeps
    // waiting if Gemini is still writing, and resends the order if the chat has no reply for it at all.
    const previousTurn = answered ? { text: '', images: [] } : extractLatestGeminiResponse();
    // The server gave this order up meanwhile (ABANDON_ORDER): do not start watching it again
    if (myAbandonGen !== abandonGeneration) return;
    watchForNewResponse(answered ? responsesNow.length - 1 : responsesNow.length, previousTurn.text, {
      ...meta,
      initialUserQueries: Math.max(0, turns.userTurns.length - 1),
      initialLastImageUrl: previousTurn.images.length > 0 ? previousTurn.images[previousTurn.images.length - 1] : '',
    });
  })().catch(() => {});

  setInterval(() => {
    if (isBusyWithOrder || activeWatchTimer) dismissGeminiBreakReminder('order');
  }, 4000);

  // Resume a Deep Research watcher that was interrupted by a reload/re-injection of this tab
  setTimeout(async () => {
    try {
      if (activeWatchTimer || isBusyWithOrder) return;
      const st = await chrome.storage.local.get(['huellasDeepResearchActiveUntil', 'huellasActiveDeepResearch']);
      const rec = st && st.huellasActiveDeepResearch;
      if (!rec || !(Number(st.huellasDeepResearchActiveUntil) > Date.now())) return;
      if (!rec.chatPath || rec.chatPath !== window.location.pathname) return;
      isBusyWithOrder = true;
      const resumeWaitPlan = rec.phase === 'WAIT_PLAN';
      reportStatus(
        'GENERATING',
        resumeWaitPlan
          ? '🔄 Pestaña recargada; buscando el botón "Start research" del plan de investigación...'
          : '🔄 Reanudando la espera del informe de Deep Research tras recargar la pestaña...',
        rec.meta || {}
      );
      watchDeepResearchOrder(getModelResponseElements().length, extractLatestGeminiResponse().text, {
        ...(rec.meta || {}),
        resumeResearching: !resumeWaitPlan,
        resumeWaitPlan,
        returnedToFirstChat: Boolean(rec.returnedToFirstChat),
        initialUserQueries: 0,
        planReloads: Number(rec.planReloads) || 0,
        researchReloads: Number(rec.researchReloads) || 0,
        resumeStartedAt: Number(rec.startedAt) || Date.now(),
      });
    } catch {}
  }, 2500);
})();
