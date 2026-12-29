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
    '                const isModeMenuOpen = () =>',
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
  assert.match(CONTENT, /const isStrictReviewOrder = Boolean\(/);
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
          get: async (k: string) => (k in storage ? { [k]: structuredClone(storage[k]) } : {}),
          remove: async (k: string) => void delete storage[k],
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
