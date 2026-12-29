import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDS_PRODUCER_PATH = path.join(REPO_ROOT, 'chrome-extension', 'vids-producer.js');

interface TabState {
  id: number;
  url: string;
  docId: string;
  workTab: boolean;
  attached: boolean;
  closed: boolean;
  muted: boolean;
  autoDiscardable: boolean;
  boxText: string;
  preview: boolean;
  imageFile: string;
  dialog: boolean;
  resMenuOpen: boolean;
  res: '720p' | '1080p';
  orient: 'Landscape' | 'Portrait';
  sec: number;
  sliderFocused: boolean;
  generated: boolean;
  genPollsLeft: number;
  refuseWith?: string;
  failBeforeGenerateOnce?: boolean;
  videoHeld: boolean;
  inserted: boolean;
  panelLines: string[];
  mutatedEvents: Array<{ line: string; at: number; isAlert: boolean }>;
  watchActive: boolean;
  watchStartedAt: number;
  mp4Marker: string;
}

function createParallelVidsHarness(opts: {
  preExistingTabs?: Array<{ id: number; url: string; workTab?: boolean }>;
  refuseImagePattern?: RegExp;
  failAddImageOnceForImage?: string;
  genPollsByImage?: Record<string, number>;
  isOrderAlive?: (commandId: string, checkNum: number) => boolean;
  onSleep?: (ms: number) => void;
  closeWorkTab?: (tabId: number) => Promise<string>;
  failPostForCmd?: (commandId: string) => boolean;
} = {}) {
  const src = fs.readFileSync(VIDS_PRODUCER_PATH, 'utf8');
  let nextTabId = 100;
  let nextDocSeq = 1;
  let fakeNow = 1798550000000;

  const tabs = new Map<number, TabState>();
  const workTabs = new Set<number>();
  const storageMap = new Map<string, any>();
  const logs: Array<{ event: string; data: any }> = [];
  const postedResults: Array<any> = [];
  const orderAliveChecks: Array<{ commandId: string; alive: boolean }> = [];
  const orderAliveCountByCmd = new Map<string, number>();
  const generateClicks: number[] = [];
  const disarmedTabs: number[] = [];
  const rawTabsRemoveCalls: number[] = [];
  const closeWorkTabCalls: number[] = [];
  const timelineEvents: string[] = [];
  const debuggerCollisions: string[] = [];
  const tabUsageOverlap: Array<{ tabId: number; at: number }> = [];
  const docActiveCounts = new Map<string, number>();
  let maxDocConcurrent = new Map<string, number>();
  let peakAttachedTabs = 0;
  let peakActiveWorkers = 0;
  let failedOnceDone = false;

  const makeTab = (id: number, url: string, workTab: boolean): TabState => {
    const m = url.match(/\/videos\/d\/([\w-]{20,})/);
    const st: TabState = {
      id,
      url,
      docId: m ? m[1] : '',
      workTab,
      attached: false,
      closed: false,
      muted: false,
      autoDiscardable: true,
      boxText: '',
      preview: false,
      imageFile: '',
      dialog: false,
      resMenuOpen: false,
      res: '720p',
      orient: 'Landscape',
      sec: 10,
      sliderFocused: false,
      generated: false,
      genPollsLeft: 1,
      videoHeld: false,
      inserted: false,
      panelLines: [],
      mutatedEvents: [],
      watchActive: false,
      watchStartedAt: 0,
      mp4Marker: '',
    };
    tabs.set(id, st);
    if (workTab) workTabs.add(id);
    return st;
  };

  for (const pre of opts.preExistingTabs || []) {
    makeTab(pre.id, pre.url, pre.workTab !== false);
  }

  const COORDS = {
    homeCreate: { x: 88, y: 188 },
    addImage: { x: 110, y: 210 },
    settingsBtn: { x: 120, y: 220 },
    portraitRadio: { x: 130, y: 230 },
    landscapeRadio: { x: 140, y: 240 },
    resBtn: { x: 150, y: 250 },
    res1080Item: { x: 160, y: 260 },
    promptBox: { x: 170, y: 270 },
    generateBtn: { x: 180, y: 280 },
    insertBtn: { x: 190, y: 290 },
    margin: { x: 24, y: 250 },
  };

  const makeTaggedMp4B64 = (marker: string) => {
    const buf = Buffer.alloc(210 * 1024, 0x42);
    buf.write('ftyp', 4, 'ascii');
    buf.write(`CLIP:${marker}:`, 16, 'ascii');
    return buf.toString('base64');
  };

  const settingsLabel = (t: TabState) =>
    `Generation settings: Omni, ${t.res}, ${t.orient}, 1 variation, ${t.sec} seconds`;

  const handlePageOp = (t: TabState, q: any) => {
    switch (q?.op) {
      case 'homeCreate':
        return COORDS.homeCreate;
      case 'state':
        return {
          url: t.url,
          ready: true,
          panel: true,
          mode: 'Animate',
          boxText: t.boxText,
          preview: t.preview,
          settings: settingsLabel(t),
          genEnabled: t.preview && t.boxText.length > 0,
          dialog: t.dialog,
        };
      case 'addImageMenu':
        return false;
      case 'activeLabel':
        return 'Specify how you want to animate your image';
      case 'find': {
        if (q.by === 'label' && q.value === 'Generate an AI video clip') return { x: 50, y: 50, label: 'Generate an AI video clip', text: '' };
        if (q.by === 'label' && q.value === 'Add image') {
          return t.preview ? null : { ...COORDS.addImage, label: 'Add image', text: 'Add image', disabled: false, checked: '' };
        }
        if (q.by === 'labelStart' && q.value === 'Generation settings') {
          return { ...COORDS.settingsBtn, label: settingsLabel(t), text: '', disabled: false, checked: '' };
        }
        if (q.by === 'label' && q.value === 'Generate') {
          return { ...COORDS.generateBtn, label: 'Generate', text: 'Generate', disabled: !(t.preview && t.boxText.length > 0), checked: '' };
        }
        if (q.by === 'textRe' && q.role === 'radio' && q.inDialog) {
          if (!t.dialog) return null;
          const re = new RegExp(q.re, 'i');
          if (re.test('Portrait')) {
            return { ...COORDS.portraitRadio, label: '', text: 'Portrait', disabled: false, checked: t.orient === 'Portrait' ? 'true' : 'false' };
          }
          if (re.test('Landscape')) {
            return { ...COORDS.landscapeRadio, label: '', text: 'Landscape', disabled: false, checked: t.orient === 'Landscape' ? 'true' : 'false' };
          }
        }
        return null;
      }
      case 'resolution':
        return t.dialog ? { ...COORDS.resBtn, value: t.res } : null;
      case 'menuItem':
        return t.resMenuOpen && q.value === '1080p' ? COORDS.res1080Item : null;
      case 'focusSlider':
        if (!t.dialog) return null;
        t.sliderFocused = true;
        return { value: t.sec, min: 3, max: 15, focused: true };
      case 'box':
        return COORDS.promptBox;
      case 'videos': {
        if (!t.generated || t.refuseWith) return [];
        if (t.genPollsLeft > 0) {
          t.genPollsLeft -= 1;
          return [];
        }
        return [
          {
            src: `https://lh3.googleusercontent.com/video-tab-${t.id}-${t.mp4Marker}.mp4`,
            dur: t.sec + 0.03,
            x: 800,
            y: 400,
            w: t.orient === 'Portrait' ? 1080 : 1920,
            h: t.orient === 'Portrait' ? 1920 : 1080,
            card: `1.${t.mp4Marker}`,
          },
        ];
      }
      case 'cards':
        return t.generated && !t.refuseWith && t.genPollsLeft === 0 ? [`1.${t.mp4Marker}`] : [];
      case 'lines':
        return [...t.panelLines];
      case 'watchStart':
        t.watchActive = true;
        t.watchStartedAt = fakeNow;
        t.mutatedEvents = [];
        return { ok: true, startedAt: fakeNow };
      case 'watchRead':
        return [...t.mutatedEvents];
      case 'watchStop':
        t.watchActive = false;
        return true;
      case 'insertFor':
        return t.generated && !t.refuseWith ? COORDS.insertBtn : null;
      case 'insertNewScene':
        return null;
      case 'onCanvas':
        return t.inserted;
      case 'canvasMargin':
        return COORDS.margin;
      default:
        return null;
    }
  };

  const chrome = {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: storageMap.get(k) }),
        set: async (obj: Record<string, any>) => {
          for (const [k, v] of Object.entries(obj)) storageMap.set(k, v);
        },
      },
    },
    tabs: {
      query: async () =>
        Array.from(tabs.values())
          .filter((t) => !t.closed)
          .map((t) => ({ id: t.id, url: t.url, mutedInfo: { muted: t.muted } })),
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t || t.closed) throw new Error('tab not found');
        return { id: t.id, url: t.url, status: 'complete', mutedInfo: { muted: t.muted } };
      },
      update: async (id: number, props: any) => {
        const t = tabs.get(id);
        if (!t || t.closed) throw new Error('tab not found');
        if (typeof props.muted === 'boolean') t.muted = props.muted;
        if (typeof props.autoDiscardable === 'boolean') t.autoDiscardable = props.autoDiscardable;
        return t;
      },
      remove: async (id: number) => {
        rawTabsRemoveCalls.push(id);
        timelineEvents.push(`raw-remove:${id}`);
        const t = tabs.get(id);
        if (t) {
          if (t.attached) debuggerCollisions.push(`closed-while-attached:${id}`);
          t.closed = true;
        }
        workTabs.delete(id);
      },
    },
    debugger: {
      attach: async ({ tabId }: { tabId: number }) => {
        const t = tabs.get(tabId);
        if (!t || t.closed) throw new Error('tab missing');
        if (t.attached) {
          debuggerCollisions.push(`double-attach:${tabId}`);
          tabUsageOverlap.push({ tabId, at: fakeNow });
          throw new Error('Another debugger is already attached to the tab');
        }
        t.attached = true;
        const attachedNow = Array.from(tabs.values()).filter((x) => x.attached).length;
        if (attachedNow > peakAttachedTabs) peakAttachedTabs = attachedNow;
        if (t.docId) {
          const next = (docActiveCounts.get(t.docId) || 0) + 1;
          docActiveCounts.set(t.docId, next);
          if (next > (maxDocConcurrent.get(t.docId) || 0)) maxDocConcurrent.set(t.docId, next);
        }
      },
      detach: async ({ tabId }: { tabId: number }) => {
        const t = tabs.get(tabId);
        if (t) {
          if (opts.failAddImageOnceForImage && t.docId.includes('DocSeq0001') && !failedOnceDone) {
            failedOnceDone = true;
          }
          t.attached = false;
          if (t.docId) {
            docActiveCounts.set(t.docId, Math.max(0, (docActiveCounts.get(t.docId) || 0) - 1));
          }
        }
      },
      sendCommand: async ({ tabId }: { tabId: number }, method: string, params: any = {}) => {
        const t = tabs.get(tabId);
        if (!t || t.closed || !t.attached) throw new Error(`tab ${tabId} not attached`);
        if (method === 'Emulation.setFocusEmulationEnabled' || method === 'Page.enable') return {};
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelectorAll') {
          if (opts.failAddImageOnceForImage && t.docId.includes('DocSeq0001') && !failedOnceDone) {
            return { nodeIds: [] };
          }
          return { nodeIds: [42] };
        }
        if (method === 'DOM.setFileInputFiles') {
          t.preview = true;
          t.imageFile = String((params.files && params.files[0]) || '');
          t.mp4Marker = path.basename(t.imageFile, path.extname(t.imageFile));
          if (opts.genPollsByImage && t.mp4Marker in opts.genPollsByImage) {
            t.genPollsLeft = opts.genPollsByImage[t.mp4Marker];
          }
          if (opts.refuseImagePattern && opts.refuseImagePattern.test(t.imageFile)) {
            t.refuseWith = 'That request looks like it goes against our terms. Try asking something else.';
          }
          return {};
        }
        if (method === 'Input.insertText') {
          t.boxText = String(params.text || '');
          return {};
        }
        if (method === 'Input.dispatchKeyEvent') {
          if (params.type === 'rawKeyDown') {
            if (params.key === 'Escape') {
              t.resMenuOpen = false;
              t.dialog = false;
              t.sliderFocused = false;
            } else if (params.key === 'ArrowRight' && t.sliderFocused) {
              t.sec = Math.min(15, t.sec + 1);
            } else if (params.key === 'ArrowLeft' && t.sliderFocused) {
              t.sec = Math.max(3, t.sec - 1);
            }
          }
          return {};
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseReleased') {
            const match = (c: { x: number; y: number }) => params.x === c.x && params.y === c.y;
            if (match(COORDS.homeCreate)) {
              const seq = String(nextDocSeq++).padStart(4, '0');
              const newId = `DocSeq${seq}ParallelCleanId12345`;
              t.docId = newId;
              t.url = `https://docs.google.com/videos/d/${newId}/edit`;
              const next = (docActiveCounts.get(newId) || 0) + 1;
              docActiveCounts.set(newId, next);
              if (next > (maxDocConcurrent.get(newId) || 0)) maxDocConcurrent.set(newId, next);
            } else if (match(COORDS.settingsBtn)) {
              t.dialog = true;
            } else if (match(COORDS.portraitRadio)) {
              t.orient = 'Portrait';
            } else if (match(COORDS.landscapeRadio)) {
              t.orient = 'Landscape';
            } else if (match(COORDS.resBtn)) {
              t.resMenuOpen = true;
            } else if (match(COORDS.res1080Item)) {
              t.res = '1080p';
              t.resMenuOpen = false;
            } else if (match(COORDS.generateBtn)) {
              generateClicks.push(tabId);
              t.generated = true;
              if (t.refuseWith) {
                t.panelLines.push(t.boxText, '1 variation • 6s • 1080p', t.refuseWith, 'Try again');
                if (t.watchActive) {
                  t.mutatedEvents.push({ line: t.refuseWith, at: fakeNow + 2000, isAlert: false });
                }
              }
            } else if (match(COORDS.insertBtn)) {
              t.inserted = true;
            }
          }
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          const argIdx = expr.lastIndexOf(')(');
          const rawArg = argIdx >= 0 ? expr.slice(argIdx + 2, -1) : 'null';
          const parsedArg = JSON.parse(rawArg);
          if (expr.startsWith('(function huellasVidsPage(')) {
            return { result: { value: handlePageOp(t, parsedArg) } };
          }
          if (expr.startsWith('(function huellasVidsQuiet(')) {
            return { result: { value: { on: Boolean(parsedArg?.on), n: 0, paused: 0, total: 0, playing: [], last: [], pauseBtn: null } } };
          }
          if (expr.startsWith('(async function huellasVidsHold(')) {
            t.videoHeld = true;
            const b64 = makeTaggedMp4B64(t.mp4Marker);
            return { result: { value: { ok: true, size: Buffer.from(b64, 'base64').length, type: 'video/mp4', ftyp: 'ftyp' } } };
          }
          if (expr.startsWith('(function huellasVidsChunk(')) {
            return { result: { value: t.videoHeld ? makeTaggedMp4B64(t.mp4Marker) : null } };
          }
          if (expr.startsWith('(function huellasVidsDrop(')) {
            t.videoHeld = false;
            return { result: { value: true } };
          }
          if (expr.startsWith('(function huellasVidsDisarmBeforeUnload(')) {
            disarmedTabs.push(tabId);
            timelineEvents.push(`disarm:${tabId}`);
            return { result: { value: true } };
          }
          return { result: { value: null } };
        }
        return {};
      },
    },
  };

  const FakeDate: any = function (...args: any[]) {
    return args.length ? new Date(...(args as [any])) : new Date(fakeNow);
  };
  FakeDate.now = () => fakeNow;

  const readState = () =>
    vm.runInContext(
      '({ activeCount: huellasVidsActiveCount, busy: huellasVidsBusy, activeTabs: huellasVidsActiveTabIds.size, closingTabs: huellasVidsClosingTabIds.size, closingTabList: Array.from(huellasVidsClosingTabIds), activeDocs: huellasVidsActiveDocIds.size })',
      sandbox
    );

  const sandbox: any = {
    console,
    Date: FakeDate,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakSet,
    WeakMap,
    RegExp,
    JSON,
    Error,
    Promise,
    Blob,
    Uint8Array,
    AbortController,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    sleep: async (ms: number) => {
      fakeNow += Number(ms) || 0;
      if (opts.onSleep) opts.onSleep(Number(ms) || 0);
      await new Promise((r) => setImmediate(r));
      const st = readState();
      if (st.activeCount > peakActiveWorkers) {
        peakActiveWorkers = st.activeCount;
      }
    },
    fetch: async (url: string, init: any) => {
      const urlStr = String(url || '');
      if (urlStr.includes('/api/gemini-prod/order-alive')) {
        const u = new URL(urlStr);
        const cid = String(u.searchParams.get('commandId') || '');
        const n = (orderAliveCountByCmd.get(cid) || 0) + 1;
        orderAliveCountByCmd.set(cid, n);
        const alive = opts.isOrderAlive ? opts.isOrderAlive(cid, n) : true;
        orderAliveChecks.push({ commandId: cid, alive });
        return { ok: true, status: 200, json: async () => ({ ok: true, alive }) };
      }
      const rawText = init.body instanceof Blob ? await init.body.text() : String(init.body || '');
      const parsed = JSON.parse(rawText);
      // Verify huellasVidsBusy is still true while POSTing (protects against mid-upload extension reload)
      timelineEvents.push(`post:${parsed.commandId}`);
      if (opts.failPostForCmd && opts.failPostForCmd(String(parsed.commandId || ''))) {
        return { ok: false, status: 503, json: async () => ({ ok: false }) };
      }
      postedResults.push({ ...parsed, busyDuringPost: readState().busy });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    chrome,
    huellasWorkTabs: workTabs,
    ...(opts.closeWorkTab
      ? {
          huellasCloseWorkTab: async (id: number) => {
            closeWorkTabCalls.push(id);
            timelineEvents.push(`closeWorkTab:${id}`);
            const outcome = await opts.closeWorkTab!(id);
            if (outcome === 'closed' || outcome === 'closed-after-question') {
              const t = tabs.get(id);
              if (t) {
                if (t.attached) debuggerCollisions.push(`closed-while-attached:${id}`);
                t.closed = true;
              }
              workTabs.delete(id);
            }
            return outcome;
          },
        }
      : {}),
    huellasOpenWorkTab: async (url: string) => {
      await new Promise((r) => setImmediate(r));
      const id = ++nextTabId;
      makeTab(id, url, true);
      return { id, url };
    },
    huellasDebugLog: (event: string, data: any) => logs.push({ event, data }),
  };

  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'vids-producer.js' });
  return {
    sandbox,
    readState,
    tabs,
    workTabs,
    logs,
    postedResults,
    orderAliveChecks,
    generateClicks,
    disarmedTabs,
    rawTabsRemoveCalls,
    closeWorkTabCalls,
    timelineEvents,
    debuggerCollisions,
    tabUsageOverlap,
    maxDocConcurrent,
    getPeakAttachedTabs: () => peakAttachedTabs,
    getPeakActiveWorkers: () => peakActiveWorkers,
  };
}

function decodeMarker(dataUrl: string): string {
  const b64 = String(dataUrl || '').replace(/^data:video\/mp4;base64,/, '');
  const buf = Buffer.from(b64, 'base64');
  const txt = buf.subarray(16, 80).toString('ascii');
  const m = txt.match(/^CLIP:([^:]+):/);
  return m ? m[1] : '';
}

test('Parallel Vids: 3 concurrent freshDoc orders (mix 9:16 & 16:9) run simultaneously in 3 isolated tabs/docs, match exact commandIds, and close all 3 tabs', async () => {
  const h = createParallelVidsHarness({
    genPollsByImage: { SceneA: 3, SceneB: 1, SceneC: 2 },
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-A',
    docId: 'doc-short-1',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/SceneA.jpg'],
    prompt: 'Animate Scene A vertical portrait clip smoothly with natural wind across 6 seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-B',
    docId: 'doc-docu-36',
    freshDoc: true,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/SceneB.jpg'],
    prompt: 'Animate Scene B horizontal landscape documentary clip across 8 steady seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-C',
    docId: 'doc-short-2',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/SceneC.jpg'],
    prompt: 'Animate Scene C vertical portrait clip smoothly with ocean waves across 6 seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0, `expected zero debugger collisions, got: ${h.debuggerCollisions}`);
  assert.equal(h.getPeakActiveWorkers(), 3, 'all 3 freshDoc orders must run concurrently');
  assert.equal(h.getPeakAttachedTabs(), 3, 'all 3 isolated Vids tabs must attach simultaneously');
  assert.equal(h.postedResults.length, 3);

  const byCmd = new Map(h.postedResults.map((r) => [r.commandId, r]));
  assert.equal(byCmd.get('cmd-A')?.ok, true);
  assert.equal(byCmd.get('cmd-B')?.ok, true);
  assert.equal(byCmd.get('cmd-C')?.ok, true);
  assert.equal(decodeMarker(byCmd.get('cmd-A').dataUrl), 'SceneA', 'cmd-A must receive SceneA MP4 bytes');
  assert.equal(decodeMarker(byCmd.get('cmd-B').dataUrl), 'SceneB', 'cmd-B must receive SceneB MP4 bytes');
  assert.equal(decodeMarker(byCmd.get('cmd-C').dataUrl), 'SceneC', 'cmd-C must receive SceneC MP4 bytes');

  // Distinct Vids docs created for each worker
  const docUrls = new Set([byCmd.get('cmd-A').vidsDocUrl, byCmd.get('cmd-B').vidsDocUrl, byCmd.get('cmd-C').vidsDocUrl]);
  assert.equal(docUrls.size, 3, 'each parallel worker must create its own distinct Vids doc');

  // All 3 freshDoc tabs closed cleanly and reload-hold stayed true during POST
  for (const r of h.postedResults) assert.equal(r.busyDuringPost, true, 'huellasVidsBusy must stay true while POSTing');
  for (const t of h.tabs.values()) {
    assert.equal(t.closed, true, `freshDoc tab ${t.id} must close when finished`);
    assert.equal(t.attached, false, `debugger must be detached on tab ${t.id}`);
  }
  assert.equal(h.readState().busy, false);
  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Parallel Vids: 4 queued freshDoc orders cap strictly at HUELLAS_VIDS_MAX_CONCURRENT=3 and drain order #4 as soon as a slot frees', async () => {
  const h = createParallelVidsHarness({
    genPollsByImage: { S1: 2, S2: 1, S3: 3, S4: 1 },
  });

  for (const n of [1, 2, 3, 4]) {
    h.sandbox.huellasRunVidsOrder({
      commandId: `cmd-cap-${n}`,
      docId: 'doc-x',
      freshDoc: true,
      aspectRatio: '9:16',
      durationSec: 6,
      attachPaths: [`/tmp/S${n}.jpg`],
      prompt: `Animate clip number ${n} smoothly with steady documentary framing across 6 seconds.`,
    });
  }
  // Duplicate commandId while active/queued must be ignored
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-cap-4',
    docId: 'doc-x',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/S4.jpg'],
    prompt: 'Duplicate order must be ignored cleanly by commandId deduplication.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.getPeakActiveWorkers(), 3, 'must never exceed HUELLAS_VIDS_MAX_CONCURRENT=3');
  assert.equal(h.postedResults.length, 4, 'all 4 unique orders must finish (duplicate ignored)');
  assert.ok(h.logs.some((l) => l.event === 'vids:order-duplicate-ignored'));
  for (const n of [1, 2, 3, 4]) {
    const res = h.postedResults.find((r) => r.commandId === `cmd-cap-${n}`);
    assert.equal(res?.ok, true);
    assert.equal(decodeMarker(res.dataUrl), `S${n}`);
  }
});

test('Parallel Vids: two orders sharing the SAME vidsDocUrl serialize safely without colliding, while an independent freshDoc order runs in parallel and does NOT close the shared doc tab', async () => {
  const sharedDocId = '1SharedDocumentaryDocId123456';
  const sharedDocUrl = `https://docs.google.com/videos/d/${sharedDocId}/edit`;
  const h = createParallelVidsHarness({
    preExistingTabs: [{ id: 50, url: sharedDocUrl, workTab: true }],
    genPollsByImage: { Shared1: 2, Shared2: 1, FreshShort: 2 },
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-shared-1',
    docId: 'doc-36',
    vidsDocUrl: sharedDocUrl,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/Shared1.jpg'],
    prompt: 'Animate shared documentary clip 1 smoothly across 8 steady seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-shared-2',
    docId: 'doc-36',
    vidsDocUrl: sharedDocUrl,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/Shared2.jpg'],
    prompt: 'Animate shared documentary clip 2 smoothly across 8 steady seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-fresh-short',
    docId: 'doc-short',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/FreshShort.jpg'],
    prompt: 'Animate fresh vertical short clip smoothly across 6 steady seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.maxDocConcurrent.get(sharedDocId), 1, 'same vidsDocUrl MUST NEVER run concurrently on 2 workers');
  assert.equal(h.getPeakActiveWorkers(), 2, 'freshDoc order must still run in parallel alongside sharedDoc order 1');
  assert.equal(h.postedResults.length, 3);
  assert.equal(h.tabs.get(50)?.closed, false, 'shared documentary tab must NOT be closed by a parallel freshDoc order');
  const freshTab = Array.from(h.tabs.values()).find((t) => t.id !== 50);
  assert.equal(freshTab?.closed, true, 'freshDoc worker must close ONLY its own tab');
});

test('Parallel Vids: contentRefused in worker #2 taints & closes ONLY worker #2 doc/tab while workers #1 and #3 finish cleanly', async () => {
  const h = createParallelVidsHarness({
    refuseImagePattern: /BadScene2/,
    genPollsByImage: { Good1: 2, Good3: 3 },
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-good-1',
    docId: 'doc-1',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Good1.jpg'],
    prompt: 'Animate calm harbor water smoothly in vertical framing across 6 seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-bad-2',
    docId: 'doc-2',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/BadScene2.jpg'],
    prompt: 'Animate refused scene smoothly in vertical framing across 6 seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-good-3',
    docId: 'doc-3',
    freshDoc: true,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/Good3.jpg'],
    prompt: 'Animate empty sandy shoreline smoothly in horizontal framing across 8 seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  const byCmd = new Map(h.postedResults.map((r) => [r.commandId, r]));
  assert.equal(byCmd.get('cmd-good-1')?.ok, true);
  assert.equal(decodeMarker(byCmd.get('cmd-good-1').dataUrl), 'Good1');
  assert.equal(byCmd.get('cmd-good-3')?.ok, true);
  assert.equal(decodeMarker(byCmd.get('cmd-good-3').dataUrl), 'Good3');

  assert.equal(byCmd.get('cmd-bad-2')?.ok, false);
  assert.equal(byCmd.get('cmd-bad-2')?.contentRefused, true);
  assert.equal(byCmd.get('cmd-bad-2')?.vidsDocInvalidated, true);
  assert.equal(byCmd.get('cmd-bad-2')?.vidsDocUrl, '');

  // Only worker #2's doc is tainted; workers #1 and #3 docs are NOT tainted
  assert.equal(await h.sandbox.huellasVidsIsDocTainted(byCmd.get('cmd-good-1').vidsDocUrl), false);
  assert.equal(await h.sandbox.huellasVidsIsDocTainted(byCmd.get('cmd-good-3').vidsDocUrl), false);
});

test('Parallel Vids: respects cmd.maxConcurrent=1 when server scales down to single lane', async () => {
  const h = createParallelVidsHarness({ genPollsByImage: { Solo1: 2, Solo2: 2 } });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-solo-1',
    docId: 'doc-1',
    freshDoc: true,
    maxConcurrent: 1,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Solo1.jpg'],
    prompt: 'Animate solo clip 1 smoothly with maxConcurrent 1 across 6 seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-solo-2',
    docId: 'doc-2',
    freshDoc: true,
    maxConcurrent: 1,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Solo2.jpg'],
    prompt: 'Animate solo clip 2 smoothly with maxConcurrent 1 across 6 seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.getPeakActiveWorkers(), 1, 'maxConcurrent: 1 must strictly serialize workers');
  assert.equal(h.postedResults.length, 2);
  assert.equal(h.postedResults.every((r) => r.ok), true);
});

test('Parallel Vids: pre-generate retry on worker #1 keeps its own tab exclusively during retry while worker #2 runs concurrently', async () => {
  const h = createParallelVidsHarness({
    failAddImageOnceForImage: 'Retry1',
    genPollsByImage: { Retry1: 1, Peer2: 2 },
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-retry-1',
    docId: 'doc-1',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Retry1.jpg'],
    prompt: 'Animate retry clip 1 smoothly after pre-generate editor settle across 6 seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-peer-2',
    docId: 'doc-2',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Peer2.jpg'],
    prompt: 'Animate peer clip 2 smoothly concurrently alongside retrying worker 1 across 6 seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.ok(h.logs.some((l) => l.event === 'vids:retry-before-generate' && l.data.commandId === 'cmd-retry-1'));
  assert.equal(h.tabs.size, 2, 'retry must reuse worker #1 settled tab instead of creating an orphan 3rd tab');
  const byCmd = new Map(h.postedResults.map((r) => [r.commandId, r]));
  assert.equal(byCmd.get('cmd-retry-1')?.ok, true);
  assert.equal(decodeMarker(byCmd.get('cmd-retry-1').dataUrl), 'Retry1');
  assert.equal(byCmd.get('cmd-peer-2')?.ok, true);
  assert.equal(decodeMarker(byCmd.get('cmd-peer-2').dataUrl), 'Peer2');
  for (const t of h.tabs.values()) assert.equal(t.closed, true);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Parallel Vids: queued maxConcurrent=1 order is NOT bypassed/starved by a later maxConcurrent=3 order', async () => {
  const h = createParallelVidsHarness({ genPollsByImage: { First3: 3, Second1: 1, Third3: 1 } });

  // Order 1 starts immediately with cap=3 (activeCount becomes 1)
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-first-3',
    docId: 'doc-1',
    freshDoc: true,
    maxConcurrent: 3,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/First3.jpg'],
    prompt: 'Animate first clip with maxConcurrent 3 while second order drops cap to 1.',
  });
  // Order 2 asks for maxConcurrent=1 (must wait for activeCount to drop to 0)
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-second-1',
    docId: 'doc-2',
    freshDoc: true,
    maxConcurrent: 1,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Second1.jpg'],
    prompt: 'Animate second clip with maxConcurrent 1 which must not be bypassed by third order.',
  });
  // Order 3 asks for maxConcurrent=3 (must NOT bypass Order 2!)
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-third-3',
    docId: 'doc-3',
    freshDoc: true,
    maxConcurrent: 3,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Third3.jpg'],
    prompt: 'Animate third clip with maxConcurrent 3 queued strictly behind maxConcurrent 1.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.getPeakActiveWorkers(), 1, 'maxConcurrent=3 order behind maxConcurrent=1 must NOT bypass it');
  assert.deepEqual(
    h.postedResults.map((r) => r.commandId),
    ['cmd-first-3', 'cmd-second-1', 'cmd-third-3'],
    'FIFO order must be preserved when a lower-cap order sits at the head of the queue'
  );
  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Skeptic #4: reusing an existing work tab and receiving contentRefused (or closeTabAfter) NEVER closes it, while a worker-created tab IS closed', async () => {
  const preExistingDocId = '1PreExistingOtherTaskDocId9999';
  const preExistingDocUrl = `https://docs.google.com/videos/d/${preExistingDocId}/edit`;
  const h = createParallelVidsHarness({
    preExistingTabs: [{ id: 55, url: preExistingDocUrl, workTab: true }],
    refuseImagePattern: /Refused/,
    genPollsByImage: { RefusedReused: 1, RefusedCreated: 1 },
  });

  // Worker 1 reuses pre-existing work tab #55 (created: false) and gets contentRefused + closeTabAfter: true
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-reused-refused',
    docId: 'doc-shared',
    vidsDocUrl: preExistingDocUrl,
    closeTabAfter: true,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/RefusedReused.jpg'],
    prompt: 'Animate reused pre-existing work tab that gets refused and must never be closed by this worker.',
  });

  // Worker 2 creates its OWN fresh work tab (created: true) and gets contentRefused
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-created-refused',
    docId: 'doc-fresh',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/RefusedCreated.jpg'],
    prompt: 'Animate worker-created fresh work tab that gets refused and MUST be closed by this worker.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  const byCmd = new Map(h.postedResults.map((r) => [r.commandId, r]));

  // Worker 1: reused pre-existing tab #55 is NOT closed, doc IS tainted & invalidated, reservation IS released
  assert.equal(byCmd.get('cmd-reused-refused')?.ok, false);
  assert.equal(byCmd.get('cmd-reused-refused')?.contentRefused, true);
  assert.equal(byCmd.get('cmd-reused-refused')?.vidsDocInvalidated, true);
  assert.equal(byCmd.get('cmd-reused-refused')?.vidsDocUrl, '');
  assert.equal(await h.sandbox.huellasVidsIsDocTainted(preExistingDocUrl), true);
  assert.equal(h.tabs.get(55)?.closed, false, 'reused pre-existing work tab MUST NEVER be closed on contentRefused/closeTabAfter');
  assert.equal(h.tabs.get(55)?.attached, false, 'debugger must still be detached on reused tab');

  // Worker 2: worker-created tab IS closed cleanly
  assert.equal(byCmd.get('cmd-created-refused')?.ok, false);
  assert.equal(byCmd.get('cmd-created-refused')?.contentRefused, true);
  assert.equal(byCmd.get('cmd-created-refused')?.vidsDocInvalidated, true);
  const createdTab = Array.from(h.tabs.values()).find((t) => t.id !== 55);
  assert.ok(createdTab, 'worker 2 must have created its own dedicated tab');
  assert.equal(createdTab.closed, true, 'tab CREATED by this worker MUST be closed on contentRefused');
  assert.equal(createdTab.attached, false);

  // All tab & doc reservations cleanly released
  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Skeptic R2 #1a: order cancelled during 5 s pre-retry sleep aborts cleanly without retrying or clicking Generate', async () => {
  let cancelledByServer = false;
  const h = createParallelVidsHarness({
    failAddImageOnceForImage: 'CancelRetryB',
    isOrderAlive: (cid) => !(cid === 'cmd-cancel-retry-B' && cancelledByServer),
    onSleep: (ms) => {
      // Simulate sibling A hitting usage limit and server cancelling the batch during B's 5 s retry sleep
      if (ms === 5000) cancelledByServer = true;
    },
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-cancel-retry-B',
    docId: 'doc-36',
    freshDoc: true,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/CancelRetryB.jpg'],
    prompt: 'Animate scene B that fails Add image and gets cancelled by server during its 5s retry sleep.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.generateClicks.length, 0, 'cancelled order MUST NEVER click Generate');
  assert.ok(h.logs.some((l) => l.event === 'vids:retry-before-generate' && l.data.commandId === 'cmd-cancel-retry-B'));
  assert.ok(
    h.logs.some((l) => l.event === 'vids:order-cancelled' && l.data.commandId === 'cmd-cancel-retry-B' && l.data.stage === 'before-retry'),
    'must log cancellation right before retry'
  );
  // Only 1 tab opened (never opened a 2nd retry tab) and closed cleanly because this worker created it
  assert.equal(h.tabs.size, 1);
  for (const t of h.tabs.values()) {
    assert.equal(t.closed, true, 'worker-created tab must close cleanly on server cancellation');
    assert.equal(t.attached, false);
  }
  const res = h.postedResults.find((r) => r.commandId === 'cmd-cancel-retry-B');
  assert.equal(res?.ok, false);
  assert.equal(res?.cancelled, true);
  assert.equal(res?.vidsDocUrl, '');
  assert.match(String(res?.error || ''), /cancelado/i);
  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Skeptic R2 #1b: order cancelled right before pressing Generate aborts without clicking Generate or retrying, closing ONLY worker-created tabs', async () => {
  const preExistingDocId = '1PreExistingCancelDocId123456';
  const preExistingDocUrl = `https://docs.google.com/videos/d/${preExistingDocId}/edit`;
  const h = createParallelVidsHarness({
    preExistingTabs: [{ id: 66, url: preExistingDocUrl, workTab: true }],
    // check #1 (before-start) returns true; check #2 (right before pressing Generate) returns false!
    isOrderAlive: (_cid, checkNum) => checkNum < 2,
  });

  // Worker 1 creates its own freshDoc tab -> cancelled right before Generate -> MUST close its created tab
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-cancel-gen-created',
    docId: 'doc-short',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/CancelGenCreated.jpg'],
    prompt: 'Animate worker-created tab cancelled right before Generate button is clicked.',
  });

  // Worker 2 reuses pre-existing tab #66 -> cancelled right before Generate -> MUST NOT close pre-existing tab #66
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-cancel-gen-reused',
    docId: 'doc-shared',
    vidsDocUrl: preExistingDocUrl,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/CancelGenReused.jpg'],
    prompt: 'Animate reused pre-existing tab cancelled right before Generate button is clicked.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.generateClicks.length, 0, 'neither cancelled worker may EVER click Generate');
  assert.equal(
    h.logs.some((l) => l.event === 'vids:retry-before-generate'),
    false,
    'cancelled order must NOT enter pre-generate retry sleep'
  );
  assert.ok(
    h.logs.some((l) => l.event === 'vids:order-cancelled' && l.data.commandId === 'cmd-cancel-gen-created' && l.data.stage === 'before-generate')
  );
  assert.ok(
    h.logs.some((l) => l.event === 'vids:order-cancelled' && l.data.commandId === 'cmd-cancel-gen-reused' && l.data.stage === 'before-generate')
  );

  // Worker 1 created tab IS closed; Worker 2 reused tab #66 is NOT closed
  const createdTab = Array.from(h.tabs.values()).find((t) => t.id !== 66);
  assert.ok(createdTab);
  assert.equal(createdTab.closed, true, 'worker-created tab must close when cancelled before Generate');
  assert.equal(createdTab.attached, false);
  assert.equal(h.tabs.get(66)?.closed, false, 'reused pre-existing tab MUST NOT close when cancelled before Generate');
  assert.equal(h.tabs.get(66)?.attached, false);

  const byCmd = new Map(h.postedResults.map((r) => [r.commandId, r]));
  assert.equal(byCmd.get('cmd-cancel-gen-created')?.ok, false);
  assert.equal(byCmd.get('cmd-cancel-gen-created')?.cancelled, true);
  assert.equal(byCmd.get('cmd-cancel-gen-reused')?.ok, false);
  assert.equal(byCmd.get('cmd-cancel-gen-reused')?.cancelled, true);

  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});

test('Live-bug fix (v2.9.129): delivers huellasVidsPostResult BEFORE closing tabs, disarms beforeunload via CDP, uses huellasCloseWorkTab, and bounds stuck tab close with timeout', async () => {
  // 1) Normal parallel 2-up 9:16 with huellasCloseWorkTab available -> disarms beforeunload, POSTs FIRST, then closes via huellasCloseWorkTab (never raw chrome.tabs.remove)
  const h = createParallelVidsHarness({
    genPollsByImage: { LiveA: 2, LiveB: 1 },
    closeWorkTab: async () => 'closed-after-question',
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-live-A',
    docId: 'doc-prueba',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/LiveA.jpg'],
    prompt: 'Animate live test scene A in vertical 9:16 framing across 6 smooth seconds.',
  });
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-live-B',
    docId: 'doc-prueba',
    freshDoc: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/LiveB.jpg'],
    prompt: 'Animate live test scene B in vertical 9:16 framing across 6 smooth seconds.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.postedResults.length, 2);
  assert.equal(h.rawTabsRemoveCalls.length, 0, 'must use huellasCloseWorkTab when available, NEVER raw chrome.tabs.remove');
  assert.equal(h.closeWorkTabCalls.length, 2, 'must close both worker-created tabs via huellasCloseWorkTab');
  assert.equal(h.disarmedTabs.length, 2, 'must disarm beforeunload via CDP before detaching on both created tabs');

  // Verify strict ordering: for EVERY worker, disarm happened, then POST happened BEFORE closeWorkTab
  const postIdxA = h.timelineEvents.indexOf('post:cmd-live-A');
  const postIdxB = h.timelineEvents.indexOf('post:cmd-live-B');
  assert.ok(postIdxA >= 0 && postIdxB >= 0, 'both POSTs must have occurred');
  for (const t of h.tabs.values()) {
    assert.equal(t.closed, true);
    const closeIdx = h.timelineEvents.indexOf(`closeWorkTab:${t.id}`);
    const disarmIdx = h.timelineEvents.indexOf(`disarm:${t.id}`);
    const cmdId = t.mp4Marker === 'LiveA' ? 'cmd-live-A' : 'cmd-live-B';
    const postIdx = cmdId === 'cmd-live-A' ? postIdxA : postIdxB;
    assert.ok(disarmIdx >= 0 && disarmIdx < postIdx, `tab ${t.id} must disarm beforeunload before POST`);
    assert.ok(postIdx < closeIdx, `POST for ${cmdId} MUST run strictly BEFORE closing tab ${t.id} (${h.timelineEvents.join(', ')})`);
  }

  // 2) Even if huellasCloseWorkTab hangs indefinitely on a stubborn «Leave site?» dialog, POST STILL delivers immediately and timeout frees the worker cleanly
  const hStuck = createParallelVidsHarness({
    genPollsByImage: { Stuck1: 1, Next2: 1 },
    closeWorkTab: () => new Promise<string>(() => {}), // never resolves!
  });
  vm.runInContext('HUELLAS_VIDS_CLOSE_TAB_TIMEOUT_MS = 40;', hStuck.sandbox);

  hStuck.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-stuck-1',
    docId: 'doc-prueba',
    freshDoc: true,
    maxConcurrent: 1,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Stuck1.jpg'],
    prompt: 'Animate scene 1 whose tab close hangs forever on Leave site prompt.',
  });
  hStuck.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-next-2',
    docId: 'doc-prueba',
    freshDoc: true,
    maxConcurrent: 1,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/Next2.jpg'],
    prompt: 'Animate scene 2 queued behind scene 1 that must still drain after timeout.',
  });

  await hStuck.sandbox.huellasVidsDrain();

  assert.equal(hStuck.postedResults.length, 2, 'both clips must deliver MP4s even when tab close hangs');
  assert.equal(hStuck.postedResults[0].commandId, 'cmd-stuck-1');
  assert.equal(hStuck.postedResults[0].ok, true);
  assert.equal(decodeMarker(hStuck.postedResults[0].dataUrl), 'Stuck1');
  assert.equal(hStuck.postedResults[1].commandId, 'cmd-next-2');
  assert.equal(hStuck.postedResults[1].ok, true);
  assert.equal(decodeMarker(hStuck.postedResults[1].dataUrl), 'Next2');
  assert.ok(
    hStuck.logs.some((l) => l.event === 'vids:tab-closed' && Object.values(l.data.outcomes || {}).includes('timeout')),
    'must log timeout outcome when tab close exceeds bounded limit'
  );
  assert.equal(hStuck.readState().busy, false);
  assert.equal(hStuck.readState().activeCount, 0);
  assert.equal(hStuck.readState().activeTabs, 0);
  assert.equal(hStuck.readState().activeDocs, 0);
});

test('Skeptic cierre #1: timed-out tab close stays excluded in huellasVidsClosingTabIds until confirmed closed so a subsequent worker opens a new tab and is NEVER interrupted', async () => {
  const sharedDocId = '1LateCloseDocIdProtected123456';
  const sharedDocUrl = `https://docs.google.com/videos/d/${sharedDocId}/edit`;
  let finishSlowClose: ((v: string) => void) | null = null;
  let closeAttempt = 0;
  let worker2Started = false;
  let resolvedMidFlight = false;

  const h = createParallelVidsHarness({
    genPollsByImage: { Slow1: 1, Safe2: 2 },
    closeWorkTab: () => {
      closeAttempt += 1;
      if (closeAttempt === 1) {
        return new Promise<string>((resolve) => {
          finishSlowClose = resolve;
        });
      }
      return Promise.resolve('closed');
    },
    onSleep: () => {
      // Trigger the delayed close of tab #1 right in the middle of Worker 2's run on tab #2!
      if (worker2Started && !resolvedMidFlight && finishSlowClose) {
        resolvedMidFlight = true;
        finishSlowClose('closed-after-question');
      }
    },
  });
  vm.runInContext('HUELLAS_VIDS_CLOSE_TAB_TIMEOUT_MS = 40;', h.sandbox);

  // Worker 1 opens tab #101 for sharedDocUrl (created: true), finishes POST, and times out closing #101
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-late-1',
    docId: 'doc-shared',
    vidsDocUrl: sharedDocUrl,
    closeTabAfter: true,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/Slow1.jpg'],
    prompt: 'Animate scene 1 whose tab close times out past 12s while still closing in background.',
  });
  await h.sandbox.huellasVidsDrain();

  assert.equal(h.tabs.size, 1);
  const firstTabId = Array.from(h.tabs.keys())[0];
  assert.equal(h.tabs.get(firstTabId)?.closed, false, 'first tab is still closing in background after timeout');
  assert.deepEqual(
    h.readState().closingTabList,
    [firstTabId],
    'timed-out closing tab MUST remain in huellasVidsClosingTabIds until closure is confirmed'
  );

  // Worker 2 arrives for the EXACT SAME vidsDocUrl while firstTabId is still open + closing in background
  worker2Started = true;
  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-safe-2',
    docId: 'doc-shared',
    vidsDocUrl: sharedDocUrl,
    aspectRatio: '16:9',
    durationSec: 8,
    attachPaths: ['/tmp/Safe2.jpg'],
    prompt: 'Animate scene 2 on same doc URL while old tab is still closing; must open a brand-new tab.',
  });

  await h.sandbox.huellasVidsDrain();
  assert.equal(resolvedMidFlight, true, 'delayed close must have fired mid-flight during Worker 2');

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.tabs.size, 2, 'Worker 2 MUST NOT reuse closing firstTabId — must open a brand-new tab');
  assert.equal(h.tabs.get(firstTabId)?.closed, true, 'delayed close of firstTabId eventually completed');
  const secondTab = Array.from(h.tabs.values()).find((t) => t.id !== firstTabId)!;
  assert.equal(secondTab.closed, false, 'Worker 2 new tab must not be interrupted or closed by firstTabId late close');
  assert.equal(h.readState().closingTabs, 0, 'closingTabIds must clear once delayed close confirms tab closed');
  const res2 = h.postedResults.find((r) => r.commandId === 'cmd-safe-2');
  assert.equal(res2?.ok, true, 'Worker 2 must finish cleanly without interruption');
  assert.equal(decodeMarker(res2.dataUrl), 'Safe2');
});

test('Skeptic cierre #2: if Mac loses connection and huellasVidsPostResult fails for a generated MP4, the worker NEVER closes its tab so the clip is preserved', async () => {
  const h = createParallelVidsHarness({
    genPollsByImage: { UnconfirmedClip: 1 },
    closeWorkTab: async () => 'closed',
    failPostForCmd: (cid) => cid === 'cmd-post-fail',
  });

  h.sandbox.huellasRunVidsOrder({
    commandId: 'cmd-post-fail',
    docId: 'doc-prueba',
    freshDoc: true,
    closeTabAfter: true,
    aspectRatio: '9:16',
    durationSec: 6,
    attachPaths: ['/tmp/UnconfirmedClip.jpg'],
    prompt: 'Animate vertical clip whose POST fails due to Mac connection drop; tab must stay open.',
  });

  await h.sandbox.huellasVidsDrain();

  assert.equal(h.debuggerCollisions.length, 0);
  assert.equal(h.postedResults.length, 0, 'POST failed all 5 attempts');
  assert.equal(h.closeWorkTabCalls.length, 0, 'MUST NEVER call huellasCloseWorkTab when video delivery was not confirmed');
  assert.equal(h.rawTabsRemoveCalls.length, 0, 'MUST NEVER call chrome.tabs.remove when video delivery was not confirmed');
  assert.equal(h.tabs.size, 1);
  const onlyTab = Array.from(h.tabs.values())[0];
  assert.equal(onlyTab.closed, false, 'tab holding the undelivered generated clip MUST stay open');
  assert.equal(onlyTab.attached, false, 'debugger must still detach cleanly');
  assert.ok(
    h.logs.some((l) => l.event === 'vids:post-failed-tab-kept' && l.data.commandId === 'cmd-post-fail'),
    'must log vids:post-failed-tab-kept when delivery fails'
  );
  assert.equal(h.readState().busy, false);
  assert.equal(h.readState().activeCount, 0);
  assert.equal(h.readState().activeTabs, 0);
  assert.equal(h.readState().activeDocs, 0);
});
