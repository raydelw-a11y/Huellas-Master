// The Gemini tab of a review closes when the review is over (12/26/2026: they stayed open 43 minutes).
// The clock, Chrome and Gemini's page are make-believe; what is tested is the extension's own code: work-tabs.js whole,
// and the pieces of background.js that open, reserve and let go a tab. Nothing here opens a tab nor calls the live server.
// Run: npx tsx --test tests/geminiReviewTabClose.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const extensionFile = (name: string) => fs.readFileSync(path.join(HERE, '..', 'chrome-extension', name), 'utf8');
/** The text of a file between two marks, each of them there exactly once. */
function piece(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `una sola vez: ${from}`);
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `falta: ${to}`);
  return source.slice(start, end);
}

const BACKGROUND = extensionFile('background.js');
const CONTENT = extensionFile('gemini-content.js');
const SEC = 1000;
const MIN = 60 * SEC;
const REVIEW = { action: 'SEND_PROMPT', stageNumber: 975, taskType: 'SHORT_REVIEW', parallelNewTab: true, remoteStage: true };
const ANALYSIS = { action: 'SEND_PROMPT', stageNumber: 975, taskType: 'VIDEO_ANALYSIS', parallelNewTab: true, videoAnalysisId: 'abc123' };
const DOCUMENTARY = { action: 'SEND_PROMPT', stageNumber: 5, docId: 'doc-1' };

type Tab = { id: number; windowId: number; url: string; status: string; active: boolean; pinned: boolean; groupId: number };

/** Chrome with one Huellas Master tab, and the extension's code running in it. */
function browser() {
  const st = {
    at: Date.parse('2026-12-26T14:00:00Z'),
    tabs: new Map<number, Tab>(),
    storage: {} as Record<string, any>,
    pageBusy: new Set<number>(), // tabs whose page says Gemini is writing
    log: [] as Array<{ event: string; data: any }>,
    posted: [] as Array<{ url: string; body: any }>,
    nextId: 100,
  };
  const listeners = { message: [] as any[], removed: [] as any[] };
  const event = (into?: any[]) => ({ addListener: (fn: any) => void (into && into.push(fn)) });
  const addTab = (url: string, windowId: number, over: Partial<Tab> = {}) => {
    const tab: Tab = { id: st.nextId++, windowId, url, status: 'complete', active: false, pinned: false, groupId: -1, ...over };
    st.tabs.set(tab.id, tab);
    return { ...tab };
  };
  const windowOf = (id: number) => ({
    id,
    type: 'normal',
    state: 'normal',
    incognito: false,
    focused: id === 1,
    left: id * 2000,
    top: 0,
    width: 1200,
    height: 800,
    tabs: [...st.tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })),
  });
  const chrome: any = {
    tabs: {
      get: async (id: number) => {
        const t = st.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return { ...t };
      },
      query: async (q: any) => [...st.tabs.values()].filter((t) => !q.url || t.url.startsWith(String(q.url).replace('*', ''))).map((t) => ({ ...t })),
      create: async (p: any) => addTab(p.url, p.windowId ?? 1, { active: Boolean(p.active) }),
      update: async (id: number) => ({ ...st.tabs.get(id)! }),
      remove: async (id: number) => {
        if (st.tabs.delete(id)) for (const fn of listeners.removed) fn(id, {});
      },
      sendMessage: async (id: number, m: any) => (m.action === 'PING_GEMINI_BUSY' ? { ok: true, busy: st.pageBusy.has(id) } : undefined),
      onRemoved: event(listeners.removed),
      onReplaced: event(),
    },
    windows: {
      get: async (id: number) => {
        if (![...st.tabs.values()].some((t) => t.windowId === id)) throw new Error(`No window with id: ${id}.`);
        return windowOf(id);
      },
      getAll: async () => [...new Set([...st.tabs.values()].map((t) => t.windowId))].map(windowOf),
      getLastFocused: async () => windowOf(1),
      create: async (p: any) => {
        const id = st.nextId++;
        addTab(p.url, id, { active: true });
        return windowOf(id);
      },
      update: async (id: number) => windowOf(id),
      onRemoved: event(),
    },
    storage: {
      local: {
        get: async (k: any) => {
          const keys = k === null ? Object.keys(st.storage) : [k].flat();
          return Object.fromEntries(keys.filter((x: string) => x in st.storage).map((x: string) => [x, structuredClone(st.storage[x])]));
        },
        set: async (o: any) => void Object.assign(st.storage, JSON.parse(JSON.stringify(o))),
        remove: async (k: any) => void [k].flat().forEach((x: string) => delete st.storage[x]),
      },
      session: { get: async () => ({}), set: async () => {} },
    },
    runtime: { onMessage: event(listeners.message), onStartup: event(), lastError: null },
    scripting: { executeScript: async () => [{ result: false }] },
    system: { display: { getInfo: (cb: any) => cb([]) } },
  };
  class Clock extends Date {
    static now() {
      return st.at;
    }
  }
  const soon = (fn: any) => setImmediate(fn);
  const context = vm.createContext({
    chrome,
    console,
    URL,
    Date: Clock,
    setTimeout: soon,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: async (url: string, init: any = {}) => {
      st.posted.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({ ok: true, unattended: false }) };
    },
    sleep: () => new Promise((r) => setImmediate(r)),
    huellasDebugLog: (e: string, data: any) => void st.log.push({ event: e, data }),
    // The rest of background.js: nothing of it is going on
    activeExternalAskTabId: null,
    activeExternalAskMap: new Map(),
    huellasAwakeHolds: new Map(),
    huellasSunoDrawOrders: new Map(),
    huellasFrontLock: null,
    huellasFrontLockLive: async () => null,
    huellasVidsBusy: false,
    huellasVidsQueue: [],
    huellasGeminiOrderOrigins: new Map(),
    HUELLAS_ORDER_ORIGINS_KEY: 'origins',
    huellasGeminiTickTabs: new Map(),
    huellasFailRemoteOrderOfClosedTab: async () => {},
    huellasOrigWindowsUpdate: async () => {},
    waitForGeminiTabLoadComplete: async () => {},
    filterOutExternalAskTabs: async (l: any) => l,
    getStandaloneImageWindowIds: async () => new Set(),
    getStandaloneImageTabIds: async () => new Set(),
    isStandaloneCreateImageOrder: () => false,
    resolveDesiredGeminiChatTarget: async () => ({ isDeepResearch: false, targetChatId: '' }),
    prePositionGeminiTabForOrder: async (_t: any, p: any) => p,
    extractGeminiAppChatId: () => '',
  });
  const tail = '\n;globalThis.api = { take: acquireGeminiTargetTabWithWindowPolicy, busy: isGeminiTabCurrentlyBusy, save: storeParallelVideoAnalysisIfAny };';
  vm.runInContext(
    piece(BACKGROUND, '// Answer of a parallel video analysis (Etapa 1)', 'async function forwardRemoteStageResultIfAny(') +
      piece(BACKGROUND, 'async function isGeminiTabCurrentlyBusy(', '\nasync function acquireGeminiTargetTabWithWindowPolicyInner(') +
      '\n' +
      piece(BACKGROUND, 'async function acquireGeminiTargetTabWithWindowPolicyInner(', '\n}\n') +
      '\n}\n' +
      tail,
    context
  );
  vm.runInContext(`${extensionFile('work-tabs.js')}\n;globalThis.sweep = huellasWorkTabsSweep;`, context);
  const code = context as any;

  const app = addTab('https://raydelw-a11y.github.io/Huellas-Master/', 1, { active: true });
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    st,
    app,
    addTab,
    /** An order takes its tab, and Gemini starts to write in it. */
    order: async (payload: any): Promise<number> => {
      const { targetTab } = await code.api.take(payload);
      st.pageBusy.add(targetTab.id);
      await settle();
      return targetTab.id;
    },
    /** What the page of a tab says to the extension (the background saves Etapa 1's analyses when it hears an answer). */
    say: async (tabId: number, message: any) => {
      const sender = { tab: { ...st.tabs.get(tabId)! } };
      for (const fn of listeners.message) fn(message, sender, () => {});
      if (message.type === 'GEMINI_RESPONSE_READY') await code.api.save(message, sender);
      await settle();
    },
    /** Time goes by, with the extension's look at its tabs every 20 seconds. */
    pass: async (ms: number) => {
      for (const end = st.at + ms; st.at < end; ) {
        st.at += 20 * SEC;
        await code.sweep();
        await settle();
      }
    },
    isBusy: (tabId: number): Promise<boolean> => code.api.busy({ ...st.tabs.get(tabId)! }),
    isOpen: (tabId: number) => st.tabs.has(tabId),
    reserved: (tabId: number) => Boolean(st.storage[`huellasParallelAnalysis_${tabId}`]),
  };
}

const answer = (over: any = {}) => ({ type: 'GEMINI_RESPONSE_READY', stageNumber: 975, taskType: 'SHORT_REVIEW', text: 'Informe '.repeat(20), ...over });
const status = (state: string, over: any = {}) => ({ type: 'BRIDGE_STATUS', service: 'GEMINI', status: state, message: '…', stageNumber: 975, ...over });

test('a review that ends lets its tab go, and the tab closes 3 minutes later', async () => {
  const b = browser();
  const tab = await b.order(REVIEW);
  assert.ok(b.reserved(tab));
  await b.pass(8 * MIN);
  assert.ok(b.isOpen(tab), 'mientras Gemini contesta no se cierra');

  b.st.pageBusy.delete(tab);
  await b.say(tab, answer());
  assert.equal(b.reserved(tab), false);
  assert.equal(await b.isBusy(tab), false);
  await b.pass(2 * MIN);
  assert.ok(b.isOpen(tab), 'le queda el margen normal');
  await b.pass(2 * MIN);
  assert.equal(b.isOpen(tab), false, 'antes tardaba 43 minutos');
  assert.ok(b.isOpen(b.app.id));
});

test('a review that ends in an error lets its tab go too, and closes after the margin for errors', async () => {
  for (const last of [status('ERROR'), { type: 'GEMINI_RELEASE_AWAKE', why: 'order-exception' }]) {
    const b = browser();
    const tab = await b.order(REVIEW);
    await b.pass(2 * MIN);
    b.st.pageBusy.delete(tab);
    await b.say(tab, last);
    assert.equal(b.reserved(tab), false, last.type);
    // (an order that broke without a status is not known to be over: it has the 20 minutes of any order)
    await b.pass(last.type === 'BRIDGE_STATUS' ? 11 * MIN : 24 * MIN);
    assert.equal(b.isOpen(tab), false, last.type);
  }
});

test('nothing but the end of that very order lets the tab go', async () => {
  const b = browser();
  const tab = await b.order(REVIEW);
  const notTheEnd: Array<[string, any]> = [
    ['una respuesta parcial', answer({ isPartialContinuation: true })],
    ['los textos de la Etapa 11 que la página encuentra al cargar', answer({ stageNumber: 111, taskType: 'AUTO_RECOVER_STAGE11' })],
    ['una captura a mano', answer({ taskType: 'MANUAL_GRAB' })],
    ['la respuesta de otra etapa', answer({ stageNumber: 5, taskType: 'STAGE_GENERATION' })],
    ['el error de otra etapa', status('ERROR', { stageNumber: 5 })],
    ['un error sin etapa', status('ERROR', { stageNumber: undefined })],
    ['un reintento', status('WORKING')],
    ['una recarga del chat sin reenviar', status('GENERATING')],
    ['el fin del envío', { type: 'GEMINI_RELEASE_AWAKE', why: 'sent' }],
  ];
  for (const [what, message] of notTheEnd) {
    await b.say(tab, message);
    assert.ok(b.reserved(tab), what);
  }
  // Between two tries the page is loading and nobody in it says «busy»: the reservation is what keeps the tab
  b.st.pageBusy.delete(tab);
  assert.equal(await b.isBusy(tab), true);
  assert.notEqual(await b.order(DOCUMENTARY), tab, 'otra orden abre la suya');
});

test('no other order takes the tab while Gemini is still writing, even after an answer was handed over', async () => {
  const b = browser();
  const tab = await b.order(REVIEW);
  await b.say(tab, answer()); // (cut at the time limit: the page goes on)
  assert.equal(await b.isBusy(tab), true);
  assert.notEqual(await b.order(DOCUMENTARY), tab);
  await b.pass(10 * MIN);
  assert.ok(b.isOpen(tab), 'sigue escribiendo');
  b.st.pageBusy.delete(tab);
  await b.pass(4 * MIN);
  assert.equal(b.isOpen(tab), false);
});

test('two reviews at once: the end of one leaves the other alone', async () => {
  const b = browser();
  const one = await b.order(REVIEW);
  const two = await b.order(REVIEW);
  assert.notEqual(one, two);
  b.st.pageBusy.delete(one);
  await b.say(one, answer());
  assert.ok(b.reserved(two));
  await b.pass(5 * MIN);
  assert.deepEqual([b.isOpen(one), b.isOpen(two)], [false, true]);
});

test('Etapa 1 goes on as before: its answer is saved, its tab stays reserved until it closes', async () => {
  const b = browser();
  const tab = await b.order(ANALYSIS);
  assert.equal(b.st.storage[`huellasParallelAnalysis_${tab}`].videoAnalysisId, 'abc123');
  await b.say(tab, answer({ taskType: 'VIDEO_ANALYSIS', isPartialContinuation: true }));
  await b.say(tab, status('ERROR'));
  assert.ok(b.reserved(tab), 'un error no suelta la de la Etapa 1, como hasta ahora');
  assert.equal(b.st.posted.filter((p) => p.url.includes('/video-analysis/result')).length, 0);

  b.addTab('https://gemini.google.com/app/delusuario', 2); // (its tab is never the last one of Gemini)
  await b.say(tab, answer({ taskType: 'VIDEO_ANALYSIS' }));
  const saved = b.st.posted.filter((p) => p.url.includes('/video-analysis/result'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].body.videoId, 'abc123');
  assert.equal(b.isOpen(tab), false);
  assert.equal(b.st.log.some((l) => l.event === 'bg:review-tab-free'), false);
});

test("the user's own Gemini tabs are never closed", async () => {
  const b = browser();
  const own = b.addTab('https://gemini.google.com/app/delusuario', 2).id;
  const tab = await b.order(REVIEW);
  b.st.pageBusy.delete(tab);
  await b.say(tab, answer());
  await b.say(own, answer({ taskType: 'MANUAL_GRAB' }));
  await b.pass(60 * MIN);
  assert.deepEqual([b.isOpen(tab), b.isOpen(own)], [false, true]);
});

test('files that cannot be attached end a review as an error; the other orders say it as before', async () => {
  const code = piece(CONTENT, 'if (Array.isArray(payload.attachPaths) && payload.attachPaths.length) {', '// Gemini puts «Aspect ratio» back');
  const run = new Function(
    'payload', 'chrome', 'reportStatus', 'reportProdOutcome', 'processNextQueuedPrompt', 'waitForComposerUploads', 'sleep', 'isBusyWithOrder',
    `return (async () => { ${code} } })();`
  );
  const lastStatus = async (payload: any) => {
    const said: any[] = [];
    const chrome = { runtime: { sendMessage: async () => ({ ok: false, error: 'sin permiso' }) } };
    await run({ attachPaths: ['/x/video.mp4'], stageNumber: 975, ...payload }, chrome, (...a: any[]) => said.push(a), () => {}, () => {}, async () => null, async () => {}, true);
    return said.at(-1);
  };
  const [state, text, extra] = await lastStatus({ parallelNewTab: true });
  assert.equal(state, 'ERROR');
  assert.match(text, /No se pudieron adjuntar/);
  assert.equal(extra.stageNumber, 975);
  assert.equal((await lastStatus({ stageNumber: 992, prodOrder: true }))[0], 'WORKING');
});
