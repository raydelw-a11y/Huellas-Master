// Gemini Web narrow-header (<gem-button>) model/effort selector + fail-closed review guard (12/28/2026).
// Runs real code slices from chrome-extension/background.js and chrome-extension/gemini-content.js in vm.
// Run: npx tsx --test tests/geminiSelectorAndReviewBlock.test.ts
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
const RELOADER = extensionFile('reloader.js');
const LONG_ASKS = extensionFile('long-asks.js');

/** Minimal DOM node sufficient to exercise Gemini's narrow header <gem-button> & popover menu logic. */
class FakeEl {
  tagName: string;
  attrs: Record<string, string> = {};
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  text = '';
  rect = { left: 60, top: 10, width: 150, height: 44, right: 210, bottom: 54 };
  visible = true;
  clicks = 0;
  onClick?: () => void;

  constructor(tag: string, attrs: Record<string, string> = {}, text = '') {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.text = text;
  }

  get offsetParent() {
    return this.visible ? {} : null;
  }

  get innerText(): string {
    if (this.children.length === 0) return this.text;
    const parts = [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean);
    return parts.join(this.tagName === 'GEM-BUTTON' ? '' : ' ');
  }

  get textContent(): string {
    return this.innerText;
  }

  append(...kids: FakeEl[]) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
    return this;
  }

  getAttribute(k: string): string | null {
    return k in this.attrs ? this.attrs[k] : null;
  }

  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }

  getBoundingClientRect() {
    return this.visible ? { ...this.rect } : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }

  click() {
    this.clicks += 1;
    if (this.onClick) this.onClick();
  }

  dispatchEvent() {
    return true;
  }

  matches(selectorList: string): boolean {
    return selectorList.split(',').some((s) => this.matchesSingle(s.trim()));
  }

  private matchesSingle(sel: string): boolean {
    if (!sel) return false;
    // Handle simple descendant selector "A B"
    const parts = sel.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      const leaf = parts[parts.length - 1];
      if (!this.matchesAtom(leaf)) return false;
      let cur = this.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !cur.matchesAtom(parts[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    }
    return this.matchesAtom(parts[0]);
  }

  private matchesAtom(atom: string): boolean {
    let rest = atom;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m) return false;
        const classes = (this.attrs.class || '').split(/\s+/);
        if (!classes.includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([^\]=~*]+)(?:([*^]?)=["']?([^"'\]]*)["']?)?(?:\s+i)?\]/);
        if (!m) return false;
        const [, attr, op, val] = m;
        const actual = this.getAttribute(attr);
        if (actual === null) return false;
        if (op === '*') {
          if (!actual.toLowerCase().includes(val.toLowerCase())) return false;
        } else if (op === '^') {
          if (!actual.toLowerCase().startsWith(val.toLowerCase())) return false;
        } else if (val !== undefined) {
          if (actual.toLowerCase() !== val.toLowerCase()) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  closest(sel: string): FakeEl | null {
    let cur: FakeEl | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (n: FakeEl) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] || null;
  }
}

function buildNarrowHeaderGeminiDom() {
  const root = new FakeEl('div');
  const header = new FakeEl('div', { class: 'pill-ui-logo-container in-header' });
  const gemButton = new FakeEl('gem-button', { 'data-test-id': 'bard-mode-menu-button' });
  const innerBtn = new FakeEl('button', { 'aria-label': 'Open mode picker, currently Gemini Helium' });
  const span1 = new FakeEl('span', {}, 'Gemini');
  const span2 = new FakeEl('span', {}, 'Helium');
  innerBtn.append(span1, span2);
  gemButton.append(innerBtn);
  header.append(gemButton);

  let menuOpen = false;
  let thinkingExpanded = false;
  let currentLevel: 'low' | 'medium' | 'high' = 'low';

  const popover = new FakeEl('div', { class: 'cdk-overlay-popover' });
  const menu = new FakeEl('gem-menu', { role: 'menu', 'data-test-id': 'gem-mode-menu' });
  menu.rect = { left: 56, top: 58, width: 258, height: 301, right: 314, bottom: 359 };
  const autoItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'false' }, 'Auto Adapts to your needs');
  const heliumItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'true' }, 'Everyday help Helium');
  const neonItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'false' }, 'Deeper analysis Neon');
  const thinkingParent = new FakeEl('gem-menu-item', { role: 'menuitem', value: 'thinking_level', 'aria-expanded': 'false' }, 'Thinking level');
  const lowItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'true' }, 'Low Fast and efficient');
  const medItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'false' }, 'Medium Balanced depth');
  const highItem = new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'false' }, 'High Extra thorough');

  const syncDom = () => {
    popover.children = menuOpen ? [menu] : [];
    menu.parentElement = menuOpen ? popover : null;
    thinkingParent.setAttribute('aria-expanded', thinkingExpanded ? 'true' : 'false');
    thinkingParent.children = thinkingExpanded ? [lowItem, medItem, highItem] : [];
    for (const c of [lowItem, medItem, highItem]) c.parentElement = thinkingExpanded ? thinkingParent : null;
    lowItem.setAttribute('aria-checked', currentLevel === 'low' ? 'true' : 'false');
    medItem.setAttribute('aria-checked', currentLevel === 'medium' ? 'true' : 'false');
    highItem.setAttribute('aria-checked', currentLevel === 'high' ? 'true' : 'false');
    if (currentLevel === 'low') {
      innerBtn.setAttribute('aria-label', 'Open mode picker, currently Gemini Helium');
      span1.text = 'Gemini';
      span2.text = 'Helium';
    } else {
      const cap = currentLevel === 'medium' ? 'Medium' : 'High';
      innerBtn.setAttribute('aria-label', `Open mode picker, currently Helium ${cap}`);
      span1.text = 'Helium';
      span2.text = cap;
    }
  };

  innerBtn.onClick = () => {
    menuOpen = !menuOpen;
    if (!menuOpen) thinkingExpanded = false;
    syncDom();
  };
  gemButton.onClick = innerBtn.onClick;
  thinkingParent.onClick = () => {
    thinkingExpanded = !thinkingExpanded;
    syncDom();
  };
  for (const [lvl, el] of [
    ['low', lowItem],
    ['medium', medItem],
    ['high', highItem],
  ] as const) {
    el.onClick = () => {
      currentLevel = lvl;
      menuOpen = false;
      thinkingExpanded = false;
      syncDom();
    };
  }
  menu.append(autoItem, heliumItem, neonItem, thinkingParent);
  root.append(header, popover);
  syncDom();

  const document: any = {
    hidden: false,
    body: root,
    activeElement: root,
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };

  return {
    document,
    getState: () => ({ menuOpen, thinkingExpanded, currentLevel, innerClicks: innerBtn.clicks, thinkingClicks: thinkingParent.clicks }),
  };
}

function runMainStepHarness(doc: any) {
  const stepBody = piece(
    BACKGROUND,
    '                const isModelPickerMenuEl = (el, pickerBtn) => {',
    '                if (op === \'OPEN_TOOLS_OR_PLUS_DOM\') {'
  );
  const fnSource = `
    (function(op, argVal) {
      const isItemChecked = (el) => {
        if (!el) return false;
        if (el.getAttribute('aria-checked') === 'true') return true;
        return false;
      };
      const getOverlayMenuItems = () => Array.from(document.querySelectorAll('.cdk-overlay-popover gem-menu-item, .cdk-overlay-container [role="menuitemradio"]'));
      const findQuickAnswersItem = () => null;
      const getComposerRoot = () => document;
      const findActiveDeepResearchChip = () => null;
      const isResearchPlaceholder = () => false;
      const findOverlayItemByText = () => null;
      const triggerAngularElement = (el) => ({ found: true, el });
      ${stepBody}
      return { found: false };
    })
  `;
  const ctx = vm.createContext({
    document: doc,
    window: {},
    KeyboardEvent: class { constructor(public type: string, public opts: any) {} },
    MouseEvent: class { constructor(public type: string, public opts: any) {} },
    PointerEvent: class { constructor(public type: string, public opts: any) {} },
  });
  return vm.runInContext(fnSource, ctx) as (op: string, argVal?: string) => any;
}

test('narrow header <gem-button>: reads GeminiHelium label, opens without toggling closed, expands thinking_level, clicks Medium leaf (not parent), and closes popover cleanly', () => {
  const { document, getState } = buildNarrowHeaderGeminiDom();
  const run = runMainStepHarness(document);

  // 1. Reads inner button aria-label + camel-spaced text so /\\bhelium\\b/i matches on "GeminiHelium"
  const lblBefore = run('READ_MODE_LABEL');
  assert.match(lblBefore.label, /\bhelium\b/i);
  assert.match(lblBefore.label, /Open mode picker, currently Gemini Helium/);

  // 2. Opens menu once; calling ENSURE_MODEL_MENU_EXPANDED_DOM a second time does NOT toggle it closed!
  const open1 = run('ENSURE_MODEL_MENU_EXPANDED_DOM');
  assert.equal(open1.found, true);
  assert.equal(open1.expanded, true);
  assert.equal(getState().menuOpen, true);

  const open2 = run('ENSURE_MODEL_MENU_EXPANDED_DOM');
  assert.equal(open2.expanded, true);
  assert.equal(getState().menuOpen, true, 'must not toggle closed an already-open header popover');
  assert.equal(getState().innerClicks, 1);

  // 3. Expands thinking_level; calling EXPAND_THINKING_SUBMENU_DOM again does NOT collapse it!
  const exp1 = run('EXPAND_THINKING_SUBMENU_DOM');
  assert.equal(exp1.expanded, true);
  assert.equal(getState().thinkingExpanded, true);
  const exp2 = run('EXPAND_THINKING_SUBMENU_DOM');
  assert.equal(exp2.expanded, true);
  assert.equal(getState().thinkingExpanded, true, 'must not collapse already-expanded thinking_level');
  assert.equal(getState().thinkingClicks, 1);

  // 4. READ_THINKING_OPTIONS reads leaf radio items cleanly (Low=true, Medium=false, High=false)
  const optsBefore = run('READ_THINKING_OPTIONS');
  assert.equal(optsBefore.low, true);
  assert.equal(optsBefore.medium, false);
  assert.equal(optsBefore.high, false);

  // 5. CLICK_THINKING_OPTION_DOM clicks the leaf Medium item, NOT the thinking_level parent container
  const clickMed = run('CLICK_THINKING_OPTION_DOM', 'MEDIUM');
  assert.equal(clickMed.clicked, true);
  assert.equal(clickMed.alreadyChecked, false);
  assert.equal(getState().currentLevel, 'medium');
  assert.equal(getState().thinkingClicks, 1, 'thinking_level parent must NOT be clicked by CLICK_THINKING_OPTION_DOM');

  // 6. Pill label now reflects Helium Medium
  const lblAfter = run('READ_MODE_LABEL');
  assert.match(lblAfter.label, /\bhelium\b/i);
  assert.match(lblAfter.label, /\bmedium\b/i);

  // 7. Re-open and verify CLOSE_MENUS closes the header popover even with no backdrop / no aria-expanded
  run('ENSURE_MODEL_MENU_EXPANDED_DOM');
  assert.equal(getState().menuOpen, true);
  run('CLOSE_MENUS');
  assert.equal(getState().menuOpen, false, 'CLOSE_MENUS must close narrow header popover');
});

test('strict review orders (stage 992 / 975 / REVIEW) fail closed immediately when model/level is unconfirmed', async () => {
  // Verify gemini-content.js contains strict review abort guard and immediateFail forwarding
  assert.match(CONTENT, /const isStrictReviewOrder = isStrictReviewOrderObj\(payload\);/);
  assert.match(CONTENT, /if \(!SEND_WHEN_MODEL_UNCONFIRMED \|\| isStrictReviewOrder\)/);
  assert.match(CONTENT, /la revisión NO se envió y NO cuenta como aprobada/);
  assert.match(CONTENT, /immediateFail: true/);
  assert.match(CONTENT, /⛔ Revisión descartada: \$\{currentOrderModelWarning\}/);
  assert.match(CONTENT, /msg\.level === 'MEDIUM' \? 'MEDIUM' : 'LOW'/);

  // Run background.js GEMINI_ORDER_FAILED handler with immediate: true for stage 992 and 975
  const storage: Record<string, any> = {
    huellasRemoteStage_301: { commandId: 'gprod-review-1', docId: 'doc-1', stageNumber: 992, startedAt: Date.now() },
    huellasRemoteStage_302: { commandId: 'shortrev-1', docId: 'doc-1', stageNumber: 975, startedAt: Date.now() },
  };
  const posted: any[] = [];
  let sleepCalls = 0;
  const listeners: any[] = [];
  const ctx = vm.createContext({
    chrome: {
      storage: {
        local: {
          get: async (k: any) => {
            const keys = k === null ? Object.keys(storage) : [k].flat();
            return Object.fromEntries(keys.filter((x: string) => x in storage).map((x: string) => [x, structuredClone(storage[x])]));
          },
          set: async (o: any) => void Object.assign(storage, structuredClone(o)),
          remove: async (k: any) => void [k].flat().forEach((x: string) => delete storage[x]),
        },
      },
      runtime: { onMessage: { addListener: (fn: any) => void listeners.push(fn) } },
    },
    sleep: async () => {
      sleepCalls += 1;
    },
    fetch: async (_url: string, init: any) => {
      posted.push(JSON.parse(init.body));
      return { ok: true };
    },
    huellasDebugLog: () => {},
    Date,
    console,
  });
  const forwarder = piece(
    BACKGROUND,
    'async function forwardRemoteStageResultIfAny(message, sender) {',
    'async function inspectGeminiTabLatestResponse(tabId) {'
  );
  const branch = piece(
    BACKGROUND,
    "  if (message.type === 'GEMINI_ORDER_FAILED' && sender?.tab?.id) {",
    "  if (message.type === 'GEMINI_ORDER_TAB_FRONT' && sender?.tab?.id) {"
  );
  vm.runInContext(
    `${forwarder}\nchrome.runtime.onMessage.addListener((message, sender, sendResponse) => {\n${branch}\nreturn false;\n});`,
    ctx
  );

  for (const [tabId, stageNumber, commandId] of [
    [301, 992, 'gprod-review-1'],
    [302, 975, 'shortrev-1'],
  ] as const) {
    const res = await new Promise<any>((resolve) =>
      listeners[0](
        {
          type: 'GEMINI_ORDER_FAILED',
          stageNumber,
          immediate: true,
          error: '⛔ No se pudo confirmar el nivel Medium de Helium en Gemini tras dos intentos; la revisión NO se envió y NO cuenta como aprobada.',
        },
        { tab: { id: tabId, url: 'https://gemini.google.com/app' } },
        resolve
      )
    );
    assert.deepEqual(structuredClone(res), { ok: true });
    const body = posted.find((p) => p.remoteCommandId === commandId);
    assert.ok(body, `remote-stage-result posted for ${commandId}`);
    assert.equal(body.failed, true);
    assert.equal(body.text, '');
    assert.match(body.error, /NO cuenta como aprobada/);
  }
  assert.equal(sleepCalls, 0, 'immediate pre-send review failure must not sleep 1500ms and race tab close');
});

test('Skeptic blocker #1: parallel failed review removes ONLY its own active-order key; reloader still sees Tab A active', async () => {
  const sharedStorage: Record<string, any> = {};
  const makeStorage = () => ({
    get: async (k: any) => {
      if (k === null) return structuredClone(sharedStorage);
      const keys = [k].flat();
      return Object.fromEntries(keys.filter((x: string) => x in sharedStorage).map((x: string) => [x, structuredClone(sharedStorage[x])]));
    },
    set: async (o: any) => void Object.assign(sharedStorage, structuredClone(o)),
    remove: async (k: any) => void [k].flat().forEach((x: string) => delete sharedStorage[x]),
  });

  const helperSlice = piece(
    CONTENT,
    "  const ACTIVE_STAGE_ORDER_PREFIX = 'huellasActiveGeminiStageOrder_';",
    '  // Single source of truth for strict review orders'
  );
  const makeTabApi = () => {
    const ctx = vm.createContext({
      chrome: { storage: { local: makeStorage() } },
      crypto,
      Date,
      Math,
    });
    vm.runInContext(
      `${helperSlice}\nglobalThis.api = { makeKey: makeActiveStageOrderKey, clearKey: clearActiveStageOrderKey };`,
      ctx
    );
    return (ctx as any).api;
  };

  const tabA = makeTabApi();
  const tabB = makeTabApi();
  // Even colliding/identical remoteCommandIds ("rev:12" vs "rev12", or same ID across concurrent attempts) get unique UUID keys!
  const keyA = tabA.makeKey({ remoteCommandId: 'rev:12', stageNumber: 992, docId: 'doc-A' });
  const keyB = tabB.makeKey({ remoteCommandId: 'rev12', stageNumber: 992, docId: 'doc-B' });
  const keyDup = tabB.makeKey({ remoteCommandId: 'rev:12', stageNumber: 992, docId: 'doc-A' });
  assert.notEqual(keyA, keyB, 'rev:12 and rev12 must produce distinct keys');
  assert.notEqual(keyA, keyDup, 'concurrent retries sharing remoteCommandId must produce distinct keys');
  assert.match(keyA, /^huellasActiveGeminiStageOrder_s992_[0-9a-f-]{36}$/i);
  assert.match(keyB, /^huellasActiveGeminiStageOrder_s992_[0-9a-f-]{36}$/i);

  const now = Date.now();
  await makeStorage().set({
    [keyA]: { startedAt: now, stageNumber: 8, docId: 'doc-A' },
    [keyB]: { startedAt: now, stageNumber: 992, docId: 'doc-B' },
  });

  // Tab B fails model confirmation and clears ONLY its own key
  tabB.clearKey(keyB);
  await new Promise((r) => setImmediate(r));
  assert.equal(keyB in sharedStorage, false, 'Tab B key must be removed');
  assert.equal(keyA in sharedStorage, true, 'Tab A active order must stay intact');

  // Verify real chrome-extension/reloader.js defers reload while Tab A is still active
  let reloaded = false;
  let closed = false;
  const reloaderCtx = vm.createContext({
    window: { location: { search: '?force=1' }, close: () => { closed = true; } },
    chrome: {
      runtime: {
        sendMessage: (_msg: any, cb: any) => cb && cb({ held: false }),
        reload: () => { reloaded = true; },
        lastError: null,
      },
      storage: { local: makeStorage() },
      tabs: { getCurrent: (cb: any) => cb && cb(null), remove: () => {} },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Date,
    console,
    URLSearchParams,
  });
  vm.runInContext(RELOADER, reloaderCtx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reloaded, false, 'reloader must NOT reload while Tab A active order key exists');
  assert.equal(sharedStorage.huellasPendingDeferredReload, true, 'reloader must defer reload');
  assert.equal(closed, true);

  // Now Tab A finishes and clears its own key -> reloader proceeds
  tabA.clearKey(keyA);
  delete sharedStorage.huellasPendingDeferredReload;
  await new Promise((r) => setImmediate(r));
  assert.equal(keyA in sharedStorage, false);
  vm.runInContext(RELOADER, reloaderCtx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reloaded, true, 'reloader reloads once all per-order active keys are cleared');
});

test('Skeptic blocker #2: open Attach/Upload menu NEVER tricks ENSURE_MODEL_MENU_EXPANDED_DOM or CLOSE_MENUS (wide & narrow)', () => {
  for (const layout of ['wide', 'narrow'] as const) {
    const root = new FakeEl('div');
    const picker =
      layout === 'wide'
        ? new FakeEl('button', { 'data-test-id': 'bard-mode-menu-button', 'aria-expanded': 'false', 'aria-label': 'Open mode picker, currently Helium' }, 'Helium')
        : new FakeEl('gem-button', { 'data-test-id': 'bard-mode-menu-button' });
    const innerBtn =
      layout === 'wide'
        ? picker
        : new FakeEl('button', { 'aria-label': 'Open mode picker, currently Gemini Helium' });
    if (layout === 'narrow') picker.append(innerBtn);

    // An unrelated Upload/Attach OR settings menu containing "Auto" / "Automático" radio is open in .cdk-overlay-container!
    const overlayContainer = new FakeEl('div', { class: 'cdk-overlay-container' });
    const attachMenu = new FakeEl('div', { role: 'menu', class: 'mat-mdc-menu-panel' });
    attachMenu.rect = { left: 120, top: 300, width: 240, height: 180, right: 360, bottom: 480 };
    attachMenu.append(
      new FakeEl('button', { role: 'menuitem' }, 'Upload files'),
      new FakeEl('button', { role: 'menuitem' }, 'Add from Drive'),
      new FakeEl('button', { role: 'menuitemradio', 'aria-checked': 'true' }, 'Auto'),
      new FakeEl('button', { role: 'menuitemradio', 'aria-checked': 'false' }, 'Automático')
    );
    overlayContainer.append(attachMenu);

    const popover = new FakeEl('div', { class: 'cdk-overlay-popover' });
    const modeMenu = new FakeEl('gem-menu', { role: 'menu', 'data-test-id': 'gem-mode-menu' });
    modeMenu.rect = { left: 56, top: 58, width: 258, height: 301, right: 314, bottom: 359 };
    modeMenu.append(new FakeEl('gem-menu-item', { role: 'menuitemradio', 'aria-checked': 'true' }, 'Everyday help Helium'));

    let modelMenuOpen = false;
    innerBtn.onClick = () => {
      modelMenuOpen = !modelMenuOpen;
      if (layout === 'wide') picker.setAttribute('aria-expanded', modelMenuOpen ? 'true' : 'false');
      popover.children = modelMenuOpen ? [modeMenu] : [];
      modeMenu.parentElement = modelMenuOpen ? popover : null;
    };
    if (layout === 'narrow') picker.onClick = innerBtn.onClick;

    root.append(picker, overlayContainer, popover);
    const doc: any = {
      hidden: false,
      body: root,
      activeElement: root,
      querySelector: (s: string) => root.querySelector(s),
      querySelectorAll: (s: string) => root.querySelectorAll(s),
    };
    const run = runMainStepHarness(doc);

    // CLOSE_MENUS must NOT click the closed model picker when only the attach menu is open
    run('CLOSE_MENUS');
    assert.equal(innerBtn.clicks, 0, `${layout}: CLOSE_MENUS must not toggle open the closed model picker`);
    assert.equal(modelMenuOpen, false);

    // ENSURE_MODEL_MENU_EXPANDED_DOM MUST click the model picker even while attach menu is open
    const opened = run('ENSURE_MODEL_MENU_EXPANDED_DOM');
    assert.equal(opened.found, true);
    assert.equal(opened.expanded, true, `${layout}: model picker must open even when attach menu is open`);
    assert.equal(modelMenuOpen, true);
    assert.equal(innerBtn.clicks, 1);

    // Calling it a second time when model menu IS open must NOT toggle it closed
    const openedAgain = run('ENSURE_MODEL_MENU_EXPANDED_DOM');
    assert.equal(openedAgain.expanded, true);
    assert.equal(modelMenuOpen, true);
    assert.equal(innerBtn.clicks, 1);
  }
});

test('Skeptic doubt #1: send and receive share identical isStrictReviewOrderObj identification (including prodKind REVIEW without stage 992/975)', () => {
  const fnSlice = piece(
    CONTENT,
    '  function isStrictReviewOrderObj(orderOrMeta) {',
    '  function isGeminiModelPickerMenuEl(el, pickerBtn) {'
  );
  const ctx = vm.createContext({});
  vm.runInContext(`${fnSlice}\nglobalThis.isStrictReview = isStrictReviewOrderObj;`, ctx);
  const isStrictReview = (ctx as any).isStrictReview as (x: any) => boolean;

  // Send payloads and receive metas MUST produce identical results for every review shape
  const reviewPayloads = [
    { stageNumber: 992, taskType: 'GEMINI_PROD_REVIEW', prodKind: 'REVIEW' },
    { stageNumber: 975, taskType: 'SHORT_REVIEW' },
    { stageNumber: 975, taskType: 'DOC_REVIEW' },
    { stageNumber: 5, taskType: 'CUSTOM_STAGE', prodKind: 'REVIEW' },
    { stageNumber: 12, taskType: 'MY_REVIEW_TASK' },
  ];
  for (const payload of reviewPayloads) {
    assert.equal(isStrictReview(payload), true, `send payload must match: ${JSON.stringify(payload)}`);
    const metaWithOrig = { stageNumber: payload.stageNumber, taskType: payload.taskType, prodKind: payload.prodKind || '', originalOrder: payload };
    assert.equal(isStrictReview(metaWithOrig), true, `receive meta must match: ${JSON.stringify(metaWithOrig)}`);
    const metaOnlyOrig = { stageNumber: 0, taskType: 'STAGE_GENERATION', originalOrder: payload };
    assert.equal(isStrictReview(metaOnlyOrig), true, `receive meta via originalOrder must match: ${JSON.stringify(payload)}`);
  }

  // Non-review orders remain non-strict
  for (const normal of [
    { stageNumber: 8, taskType: 'STAGE_GENERATION' },
    { stageNumber: 991, taskType: 'GEMINI_PROD_IMAGE', prodKind: 'IMAGE' },
    { stageNumber: 980, taskType: 'DOC_CHAT_ASK' },
  ]) {
    assert.equal(isStrictReview(normal), false);
    assert.equal(isStrictReview({ ...normal, originalOrder: normal }), false);
  }
});

test('Skeptic doubt #2: long-asks.js refuses to send when model or level is unconfirmed (no prompt typed or sent)', async () => {
  const settled: any[] = [];
  const steps: any[] = [];
  let savedRecs: any[] = [];

  const ctx = vm.createContext({
    console,
    Date,
    Map,
    Set,
    Promise,
    sleep: async () => {},
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: { get: async () => null, remove: async () => {}, reload: async () => {} },
      scripting: { executeScript: async () => [] },
    },
    huellasWorkTabsLoaded: Promise.resolve(),
    huellasWorkTabs: new Map(),
    huellasWorkTabsSave: () => {},
    huellasDebugLog: () => {},
    huellasEnsureGeminiTabAwake: async () => ({}),
    huellasAcquireAwakeHold: async () => ({}),
    huellasReleaseAwakeHold: async () => {},
    huellasAwakeHolds: new Map(),
    HUELLAS_AWAKE_HOLD_TTL_MS: 60000,
    activeExternalAskMap: new Map(),
    createTemporaryTabInAppWindow: async () => ({ tabId: 99 }),
    ensureScriptInjected: async () => {},
    huellasCloseWorkTab: async () => {},
    huellasLongWorld: undefined,
  });

  // Load real long-asks.js up to huellasLongOpen and replace huellasLongWorld with test stub
  const longAsksBody = piece(LONG_ASKS, 'const HUELLAS_LONG_KEY =', 'async function huellasLongRead(');
  vm.runInContext(`${longAsksBody}\nglobalThis.api = { W: huellasLongWorld, open: huellasLongOpen, prompts: huellasLongPrompts };`, ctx);
  const api = (ctx as any).api;

  Object.assign(api.W, {
    now: () => 1798509600000,
    sleep: async () => {},
    log: () => {},
    save: async (list: any[]) => { savedRecs = list; },
    post: async (p: string, body: any) => {
      if (p === 'long-ask-result') settled.push(body);
      return { ok: true };
    },
    openTab: async () => 501,
    tab: async (id: number) => ({ id, url: 'https://gemini.google.com/app' }),
    isWorkTab: () => true,
    mark: () => {},
    unmark: () => {},
    letGo: () => {},
    awake: async () => {},
    keepAwake: async () => {},
    release: async () => {},
    reload: async () => {},
    close: async () => {},
    setText: async () => { steps.push({ step: 'setText' }); },
    step: async (_tabId: number, msg: any) => {
      steps.push(msg);
      if (msg.step === 'look') return { composer: true, turns: 0, generating: false, blocked: '', limit: '', limitText: '' };
      if (msg.step === 'prepare') return { ok: true, modelOk: true, levelOk: false, researchOk: true, label: 'Gemini Helium' };
      throw new Error(`must NOT reach step ${msg.step} when level is unconfirmed`);
    },
  });

  const rec: any = {
    id: 'gl-20261228-2059-test',
    kind: 'ask',
    model: 'HELIUM',
    level: 'HIGH',
    attempt: 1,
    phase: 'open',
    tabId: 501,
    files: [],
    note: '',
  };
  api.prompts.set(rec.id, 'Revisa este diff de seguridad en Huellas Master');

  await api.open(rec);
  assert.equal(rec.phase, 'deliver', 'must settle to deliver phase');
  assert.equal(rec.out.unsent, true, 'must settle as unsent failure');
  assert.match(rec.out.error, /No se pudo confirmar el nivel High de Helium/);
  assert.equal(steps.some((s) => s.step === 'put' || s.step === 'send' || s.step === 'setText'), false, 'must NEVER type or send prompt when level is unconfirmed');
  void settled;
  void savedRecs;
});
