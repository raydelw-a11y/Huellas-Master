import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDS_PRODUCER_PATH = path.join(REPO_ROOT, 'chrome-extension', 'vids-producer.js');
const BACKGROUND_JS_PATH = path.join(REPO_ROOT, 'chrome-extension', 'background.js');
const GEMINI_CONTENT_PATH = path.join(REPO_ROOT, 'chrome-extension', 'gemini-content.js');

interface VidsMockOptions {
  initialRes?: '720p' | '1080p';
  initialOrient?: 'Landscape' | 'Portrait';
  initialSec?: number;
  initialFolded?: boolean;
  initialBoxText?: string;
  initialPreview?: boolean;
  clearButtonMissing?: boolean;
  boxFocusLabel?: string;
  truncateInsertedAt?: number;
  initialPanelLines?: string[];
  onGenerateRefusalLine?: string;
  onGenerateExtraLines?: string[];
  onGenerateReplaceInPlace?: boolean;
  onGenerateAlertTransient?: boolean;
  onGenerateMutationDelayMs?: number;
  newDocUrl?: string;
  noPreExistingTab?: boolean;
  portraitDisabled?: boolean;
  portraitMissing?: boolean;
  resChangeResetsOrientToLandscape?: boolean;
  generatedW?: number;
  generatedH?: number;
  generatedDur?: number;
}

function createVidsHarness(opts: VidsMockOptions = {}) {
  const src = fs.readFileSync(VIDS_PRODUCER_PATH, 'utf8');
  const logs: Array<{ event: string; data: any }> = [];
  const clicks: string[] = [];
  let fakeNow = 1798520000000;

  const state = {
    url: 'https://docs.google.com/videos/d/1Kg2-8hAALVeMP7csgX1qbBF6tb6jRa_MlWM18uWVCsA/edit',
    ready: true,
    panel: true,
    mode: 'Animate',
    folded: Boolean(opts.initialFolded),
    boxText: opts.initialBoxText ?? '',
    preview: Boolean(opts.initialPreview),
    activeLabel: '',
    selectedAll: false,
    dialog: false,
    resMenuOpen: false,
    res: opts.initialRes ?? '720p',
    orient: opts.initialOrient ?? 'Landscape',
    sec: opts.initialSec ?? 10,
    sliderFocused: false,
    generated: false,
    panelLines: [...(opts.initialPanelLines || [])],
    mutatedEvents: [] as Array<{ line: string; at: number; isAlert: boolean }>,
    watchActive: false,
    watchStopped: false,
    watchStartedAt: 0,
    readCountAfterGen: 0,
    removedTabs: [] as number[],
    openedUrls: [] as string[],
    storageMap: new Map<string, any>(),
    videoHeld: false,
    inserted: false,
    holdCalled: false,
  };

  // Distinct coordinates per UI control so Input.dispatchMouseEvent tests real clicking
  const COORDS: Record<string, { x: number; y: number }> = {
    expandBtn: { x: 95, y: 195 },
    clearBtn: { x: 102, y: 202 },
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

  const settingsLabel = () =>
    `Generation settings: Omni, ${state.res}, ${state.orient}, 1 variation, ${state.sec} seconds`;

  const handlePageOp = (q: any) => {
    switch (q?.op) {
      case 'state':
        return {
          url: state.url,
          ready: state.ready,
          panel: state.panel,
          mode: state.mode,
          boxText: state.boxText,
          preview: state.preview,
          settings: settingsLabel(),
          genEnabled: state.preview && state.boxText.length > 0,
          dialog: state.dialog,
        };
      case 'addImageMenu':
        return false;
      case 'removeImages': {
        const had = state.preview ? 1 : 0;
        state.preview = false;
        return had;
      }
      case 'activeLabel':
        return state.activeLabel;
      case 'boxCenter':
        return COORDS.promptBox;
      case 'find': {
        if (q.by === 'label' && q.value === 'Expand') {
          return state.folded ? { ...COORDS.expandBtn, label: 'Expand', text: '', disabled: false, checked: '' } : null;
        }
        if (q.by === 'text' && q.value === 'Clear') {
          if (state.folded || opts.clearButtonMissing) return null;
          return state.preview || state.boxText ? { ...COORDS.clearBtn, label: '', text: 'Clear', disabled: false, checked: '' } : null;
        }
        if (q.by === 'label' && q.value === 'Add image') {
          if (state.folded || state.preview) return null;
          return { ...COORDS.addImage, label: 'Add image', text: 'Add image', disabled: false, checked: '' };
        }
        if (q.by === 'labelStart' && q.value === 'Generation settings') {
          return { ...COORDS.settingsBtn, label: settingsLabel(), text: '', disabled: false, checked: '' };
        }
        if (q.by === 'label' && q.value === 'Generate') {
          return { ...COORDS.generateBtn, label: 'Generate', text: 'Generate', disabled: !(state.preview && state.boxText.length > 0), checked: '' };
        }
        if (q.by === 'textRe' && q.role === 'radio' && q.inDialog) {
          if (!state.dialog) return null;
          const re = new RegExp(q.re, 'i');
          if (re.test('Portrait')) {
            if (opts.portraitMissing) return null;
            return {
              ...COORDS.portraitRadio,
              label: '',
              text: 'Portrait',
              disabled: Boolean(opts.portraitDisabled),
              checked: state.orient === 'Portrait' ? 'true' : 'false',
            };
          }
          if (re.test('Landscape')) {
            return {
              ...COORDS.landscapeRadio,
              label: '',
              text: 'Landscape',
              disabled: false,
              checked: state.orient === 'Landscape' ? 'true' : 'false',
            };
          }
        }
        return null;
      }
      case 'resolution':
        return state.dialog ? { ...COORDS.resBtn, value: state.res } : null;
      case 'menuItem':
        if (state.resMenuOpen && q.value === '1080p') return COORDS.res1080Item;
        return null;
      case 'focusSlider':
        if (!state.dialog) return null;
        state.sliderFocused = true;
        return { value: state.sec, min: 3, max: 15, focused: true };
      case 'box':
        return COORDS.promptBox;
      case 'videos':
        return state.generated && !opts.onGenerateRefusalLine
          ? [
              {
                src: 'https://lh3.googleusercontent.com/fake-video.mp4',
                dur: opts.generatedDur ?? state.sec,
                x: 800,
                y: 400,
                w: opts.generatedW ?? (state.orient === 'Portrait' ? 1080 : 1920),
                h: opts.generatedH ?? (state.orient === 'Portrait' ? 1920 : 1080),
                card: '1.Generated clip',
              },
            ]
          : [];
      case 'cards':
        return state.generated && !opts.onGenerateRefusalLine ? ['1.Generated clip'] : [];
      case 'lines': {
        if (state.generated && opts.onGenerateAlertTransient) {
          state.readCountAfterGen += 1;
          // Auto-dismissing toast disappears before poll 2
          if (state.readCountAfterGen >= 2) {
            return state.panelLines.filter((l) => l !== opts.onGenerateRefusalLine);
          }
        }
        return [...state.panelLines];
      }
      case 'homeCreate':
        return { x: 88, y: 188 };
      case 'watchStart':
        state.watchActive = true;
        state.watchStartedAt = fakeNow;
        state.mutatedEvents = [];
        return { ok: true, startedAt: fakeNow };
      case 'watchRead':
        return [...state.mutatedEvents];
      case 'watchStop':
        state.watchActive = false;
        state.watchStopped = true;
        return true;
      case 'insertFor':
        return state.generated && !opts.onGenerateRefusalLine ? COORDS.insertBtn : null;
      case 'insertNewScene':
        return null;
      case 'onCanvas':
        return state.inserted;
      case 'canvasMargin':
        return COORDS.margin;
      default:
        return null;
    }
  };

  const fakeMp4 = Buffer.alloc(220 * 1024, 0x41);
  fakeMp4.write('ftyp', 4, 'ascii');
  const fakeMp4B64 = fakeMp4.toString('base64');

  const chrome = {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: state.storageMap.get(k) }),
        set: async (obj: Record<string, any>) => {
          for (const [k, v] of Object.entries(obj)) state.storageMap.set(k, v);
        },
      },
    },
    tabs: {
      query: async () => (opts.noPreExistingTab || state.removedTabs.includes(77) ? [] : [{ id: 77, url: state.url, mutedInfo: { muted: false } }]),
      get: async (id: number) => ({ id, url: id === 78 ? (opts.newDocUrl || 'https://docs.google.com/videos/d/2BrandNewCleanDocId99999999999/edit') : state.url, status: 'complete', mutedInfo: { muted: true } }),
      update: async () => ({}),
      remove: async (id: number) => {
        state.removedTabs.push(id);
      },
    },
    debugger: {
      attach: async () => ({}),
      detach: async () => ({}),
      sendCommand: async (_target: any, method: string, params: any = {}) => {
        if (method === 'Emulation.setFocusEmulationEnabled' || method === 'Page.enable') return {};
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelectorAll') return { nodeIds: [42] };
        if (method === 'DOM.setFileInputFiles') {
          state.preview = true;
          return {};
        }
        if (method === 'Input.insertText') {
          // Real contenteditable splices inserted text into existing content unless cleared first
          let txt = String(params.text || '');
          if (opts.truncateInsertedAt && txt.length > opts.truncateInsertedAt) {
            txt = txt.slice(0, opts.truncateInsertedAt);
          }
          if (state.boxText) {
            const mid = Math.floor(state.boxText.length / 2);
            state.boxText = state.boxText.slice(0, mid) + txt + state.boxText.slice(mid);
          } else {
            state.boxText = txt;
          }
          state.selectedAll = false;
          return {};
        }
        if (method === 'Input.dispatchKeyEvent') {
          if (params.type === 'rawKeyDown') {
            if (params.key === 'Escape') {
              state.resMenuOpen = false;
              state.dialog = false;
              state.sliderFocused = false;
            } else if (params.key === 'ArrowRight' && state.sliderFocused) {
              state.sec = Math.min(15, state.sec + 1);
            } else if (params.key === 'ArrowLeft' && state.sliderFocused) {
              state.sec = Math.max(3, state.sec - 1);
            } else if (params.key === 'a' && Array.isArray(params.commands) && params.commands.includes('selectAll')) {
              state.selectedAll = true;
            } else if (params.key === 'Backspace' && state.selectedAll) {
              state.boxText = '';
              state.selectedAll = false;
            }
          }
          return {};
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseReleased') {
            const match = (c: { x: number; y: number }) => params.x === c.x && params.y === c.y;
            if (params.x === 88 && params.y === 188) {
              clicks.push('homeCreate');
              state.url = opts.newDocUrl || 'https://docs.google.com/videos/d/2BrandNewCleanDocId99999999999/edit';
            } else if (match(COORDS.expandBtn)) {
              clicks.push('expandBtn');
              state.folded = false;
            } else if (match(COORDS.clearBtn)) {
              clicks.push('clearBtn');
              state.boxText = '';
              state.preview = false;
            } else if (match(COORDS.addImage)) {
              clicks.push('addImage');
            } else if (match(COORDS.settingsBtn)) {
              clicks.push('settingsBtn');
              state.dialog = true;
            } else if (match(COORDS.portraitRadio)) {
              clicks.push('portraitRadio');
              if (!opts.portraitDisabled) state.orient = 'Portrait';
            } else if (match(COORDS.landscapeRadio)) {
              clicks.push('landscapeRadio');
              state.orient = 'Landscape';
            } else if (match(COORDS.resBtn)) {
              clicks.push('resBtn');
              state.resMenuOpen = true;
            } else if (match(COORDS.res1080Item)) {
              clicks.push('res1080Item');
              state.res = '1080p';
              state.resMenuOpen = false;
              if (opts.resChangeResetsOrientToLandscape) state.orient = 'Landscape';
            } else if (match(COORDS.promptBox)) {
              clicks.push('promptBox');
              state.activeLabel = opts.boxFocusLabel ?? 'Specify how you want to animate your image';
            } else if (match(COORDS.generateBtn)) {
              clicks.push('generateBtn');
              state.generated = true;
              const mutAt = fakeNow + (opts.onGenerateMutationDelayMs ?? 2000);
              if (opts.onGenerateRefusalLine) {
                if (opts.onGenerateReplaceInPlace) {
                  // Total occurrence count stays 1 (in-place replacement), only MutationObserver records the replacement
                  if (!state.panelLines.includes(opts.onGenerateRefusalLine)) {
                    state.panelLines.push(opts.onGenerateRefusalLine);
                  }
                  if (state.watchActive) {
                    state.mutatedEvents.push({
                      line: opts.onGenerateRefusalLine,
                      at: mutAt,
                      isAlert: Boolean(opts.onGenerateAlertTransient),
                    });
                  }
                } else {
                  const extra = Array.isArray(opts.onGenerateExtraLines) ? opts.onGenerateExtraLines : [];
                  state.panelLines.push(state.boxText, '1 variation • 6s • 1080p', ...extra, opts.onGenerateRefusalLine, 'Try again');
                  if (state.watchActive) {
                    for (const line of [...extra, opts.onGenerateRefusalLine]) {
                      state.mutatedEvents.push({
                        line,
                        at: mutAt,
                        isAlert: Boolean(opts.onGenerateAlertTransient),
                      });
                    }
                  }
                }
              }
            } else if (match(COORDS.insertBtn)) {
              clicks.push('insertBtn');
              state.inserted = true;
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
            return { result: { value: handlePageOp(parsedArg) } };
          }
          if (expr.startsWith('(function huellasVidsQuiet(')) {
            return { result: { value: { on: Boolean(parsedArg?.on), n: 0, paused: 0, total: 0, playing: [], last: [], pauseBtn: null } } };
          }
          if (expr.startsWith('(async function huellasVidsHold(')) {
            state.holdCalled = true;
            state.videoHeld = true;
            return { result: { value: { ok: true, size: fakeMp4.length, type: 'video/mp4', ftyp: 'ftyp' } } };
          }
          if (expr.startsWith('(function huellasVidsChunk(')) {
            return { result: { value: state.videoHeld ? fakeMp4B64 : null } };
          }
          if (expr.startsWith('(function huellasVidsDrop(')) {
            state.videoHeld = false;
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
    RegExp,
    JSON,
    Error,
    Promise,
    Blob,
    Uint8Array,
    setTimeout,
    clearTimeout,
    sleep: async (ms: number) => {
      fakeNow += Number(ms) || 0;
    },
    chrome,
    huellasWorkTabs: new Set([77, 78]),
    huellasOpenWorkTab: async (url: string) => {
      state.openedUrls.push(url);
      if (url.includes('/videos/u/0/')) {
        state.url = url;
        return { id: 78 };
      }
      return { id: 77 };
    },
    huellasDebugLog: (event: string, data: any) => logs.push({ event, data }),
  };

  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'vids-producer.js' });
  return { sandbox, state, clicks, logs };
}

test('huellasVidsOrientationSpec, huellasVidsSettingsMatch and huellasVidsVideoOrientationOk cover 9:16, 16:9, square and edge strings', () => {
  const { sandbox } = createVidsHarness();
  for (const val of ['9:16', '9x16', ' 9 : 16 ', 'vertical', 'Portrait', 'VERTICAL_9X16', 'PORTRAIT_9_16']) {
    const spec = sandbox.huellasVidsOrientationSpec(val);
    assert.equal(spec.isPortrait, true, `expected Portrait for "${val}"`);
    assert.equal(spec.aspectRatio, '9:16');
  }
  for (const val of ['16:9', '', undefined, null, 'landscape', 'horizontal', '19:16', '9:160']) {
    const spec = sandbox.huellasVidsOrientationSpec(val);
    assert.equal(spec.isPortrait, false, `expected Landscape for "${String(val)}"`);
    assert.equal(spec.aspectRatio, '16:9');
  }

  assert.equal(
    sandbox.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Portrait, 1 variation, 6 seconds', 6, '9:16'),
    true
  );
  assert.equal(
    sandbox.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Landscape, 1 variation, 6 seconds', 6, '9:16'),
    false
  );
  assert.equal(
    sandbox.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Landscape, 1 variation, 8 seconds', 8, '16:9'),
    true
  );
  assert.equal(
    sandbox.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Portrait, 1 variation, 8 seconds', 8, undefined),
    false
  );

  assert.equal(sandbox.huellasVidsVideoOrientationOk(1080, 1920, '9:16'), true);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(1920, 1080, '9:16'), false);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(1080, 1080, '9:16'), false);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(1920, 1080, '16:9'), true);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(1080, 1920, '16:9'), false);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(1080, 1080, '16:9'), false);
  assert.equal(sandbox.huellasVidsVideoOrientationOk(0, 0, '9:16'), true);
});

test('huellasVidsMakeClip with aspectRatio 9:16 switches Vids from 720p Landscape 10s to 1080p Portrait 6s and accepts 1080x1920', async () => {
  const { sandbox, state, clicks, logs } = createVidsHarness({
    initialRes: '720p',
    initialOrient: 'Landscape',
    initialSec: 10,
    generatedW: 1080,
    generatedH: 1920,
    generatedDur: 6.02,
  });

  const ctx: any = {};
  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-portrait-1',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_01_Imagen.jpg'],
      prompt: 'Animate the attached vertical image smoothly with natural subtle wind and water ripple motion.',
    },
    ctx
  );

  assert.equal(out.ok, true, `expected ok, got: ${out.error}`);
  assert.equal(state.orient, 'Portrait');
  assert.equal(state.res, '1080p');
  assert.equal(state.sec, 6);
  assert.ok(clicks.includes('portraitRadio'), 'must click Portrait radio');
  assert.ok(!clicks.includes('landscapeRadio'), 'must NOT click Landscape radio for 9:16');
  assert.ok(clicks.includes('res1080Item'), 'must select 1080p');
  assert.ok(clicks.includes('generateBtn'), 'must click Generate after settings match');
  assert.equal(ctx.generated, true);
  const genLog = logs.find((l) => l.event === 'vids:generate');
  assert.equal(genLog?.data?.aspectRatio, '9:16');
});

test('huellasVidsMakeClip re-selects Portrait if changing resolution to 1080p resets orientation back to Landscape', async () => {
  const { sandbox, state, clicks } = createVidsHarness({
    initialRes: '720p',
    initialOrient: 'Landscape',
    initialSec: 10,
    resChangeResetsOrientToLandscape: true,
    generatedW: 1080,
    generatedH: 1920,
    generatedDur: 8.0,
  });

  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-portrait-recheck',
      aspectRatio: '9:16',
      durationSec: 8,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: 'Animate the attached vertical scene with gentle atmospheric lighting movement across 8 seconds.',
    },
    {}
  );

  assert.equal(out.ok, true, `expected ok, got: ${out.error}`);
  assert.equal(state.orient, 'Portrait');
  assert.equal(state.res, '1080p');
  assert.equal(clicks.filter((c) => c === 'portraitRadio').length, 2, 'must re-click Portrait after 1080p reset');
});

test('huellasVidsMakeClip with 16:9 or omitted aspectRatio switches Vids back from Portrait to Landscape', async () => {
  const { sandbox, state, clicks } = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    generatedW: 1920,
    generatedH: 1080,
    generatedDur: 8.0,
  });

  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-landscape-default',
      durationSec: 8,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Inicial_01.jpg'],
      prompt: 'Animate the attached landscape documentary frame with subtle handheld camera movement across 8 seconds.',
    },
    {}
  );

  assert.equal(out.ok, true, `expected ok, got: ${out.error}`);
  assert.equal(state.orient, 'Landscape');
  assert.equal(state.sec, 8);
  assert.ok(clicks.includes('landscapeRadio'), 'must click Landscape radio when switching from Portrait');
  assert.ok(!clicks.includes('portraitRadio'), 'must NOT click Portrait radio for default 16:9');
});

test('huellasVidsMakeClip fails closed BEFORE clicking Generate if Portrait cannot be confirmed in Vids settings', async () => {
  const { sandbox, state, clicks } = createVidsHarness({
    initialRes: '720p',
    initialOrient: 'Landscape',
    initialSec: 10,
    portraitDisabled: true,
  });

  const ctx: any = {};
  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-portrait-blocked',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_01_Imagen.jpg'],
      prompt: 'Animate the attached vertical image smoothly with natural subtle wind and water ripple motion.',
    },
    ctx
  );

  assert.equal(out.ok, false);
  assert.match(String(out.error || ''), /1080p, vertical y 6 s/);
  assert.ok(!clicks.includes('generateBtn'), 'must NEVER click Generate when Portrait is not confirmed');
  assert.ok(!ctx.generated, 'ctx.generated must remain falsy so pre-generate failure is clean');
});

test('huellasVidsMakeClip fails closed AFTER Generate if Vids still outputs horizontal 1920x1080 for a 9:16 order', async () => {
  const { sandbox, state, clicks, logs } = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    generatedW: 1920,
    generatedH: 1080,
    generatedDur: 6.02,
  });

  const ctx: any = {};
  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-wrong-dim',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_01_Imagen.jpg'],
      prompt: 'Animate the attached vertical image smoothly with natural subtle wind and water ripple motion.',
    },
    ctx
  );

  assert.equal(out.ok, false);
  assert.match(String(out.error || ''), /1920×1080.*9:16/);
  assert.equal(ctx.generated, true);
  assert.equal(state.holdCalled, false, 'must NOT download wrong-orientation MP4');
  assert.ok(!clicks.includes('insertBtn'), 'must NOT insert wrong-orientation clip into Vids timeline');
  assert.ok(logs.some((l) => l.event === 'vids:orientation-mismatch'), 'must log orientation mismatch');
});

test('background.js Create video handles both PORTRAIT (9:16) and LANDSCAPE (16:9) and fails closed on mismatch', async () => {
  const bgSrc = fs.readFileSync(BACKGROUND_JS_PATH, 'utf8');

  // 1) Extract & execute the real FIND_VIDEO_OPTION_ITEM block
  const itemStart = bgSrc.indexOf("if (op === 'FIND_VIDEO_OPTION_ITEM') {");
  const itemEnd = bgSrc.indexOf("if (op === 'FIND_CREATE_IMAGE_IN_OVERLAY') {", itemStart);
  assert.ok(itemStart > 0 && itemEnd > itemStart, 'FIND_VIDEO_OPTION_ITEM slice markers must exist');
  const itemBlock = bgSrc.slice(itemStart, itemEnd);

  const runFindVideoOptionItem = (argVal: string, overlayTexts: string[]) => {
    const fn = new Function(
      'op',
      'argVal',
      'findOverlayItemByText',
      'triggerAngularElement',
      'isItemChecked',
      `${itemBlock}\nreturn { found: false };`
    );
    return fn(
      'FIND_VIDEO_OPTION_ITEM',
      argVal,
      (re: RegExp) => overlayTexts.find((t) => re.test(t)) || null,
      (el: string) => ({ found: true, matched: el }),
      () => false
    );
  };

  assert.deepEqual(runFindVideoOptionItem('PORTRAIT', ['Landscape (16:9)', 'Portrait (9:16)']), {
    found: true,
    matched: 'Portrait (9:16)',
    alreadyChecked: false,
  });
  assert.deepEqual(runFindVideoOptionItem('LANDSCAPE', ['Landscape (16:9)', 'Portrait (9:16)']), {
    found: true,
    matched: 'Landscape (16:9)',
    alreadyChecked: false,
  });
  assert.deepEqual(runFindVideoOptionItem('10', ['5 seconds', '10 seconds']), {
    found: true,
    matched: '10 seconds',
    alreadyChecked: false,
  });

  // 2) Extract & execute the real Create video options block (duration + aspect)
  const optsStart = bgSrc.indexOf('if (createVideoOk) {', bgSrc.indexOf('PART 2b: CREATE VIDEO'));
  const optsEnd = bgSrc.indexOf('// --- PART 3: CREATE IMAGE', optsStart);
  assert.ok(optsStart > 0 && optsEnd > optsStart, 'PART 2b options slice markers must exist');
  // Trim the outer closing brace of `if (enableCreateVideo) {`
  const rawBlock = bgSrc.slice(optsStart, optsEnd).replace(/\}\s*$/, '');

  const runVideoOptions = async (aspectRatio: string, initialAspectLabel: string, allowPortraitSwitch: boolean) => {
    let currentAspectLabel = initialAspectLabel;
    const requestedItems: string[] = [];
    const diag: string[] = [];
    const fn = new Function(
      'aspectRatio',
      'videoDuration',
      'diag',
      'waitFound',
      'hardwareHoverAndClick',
      'sleep',
      'closeMenus',
      'runMainStep',
      `return (async () => { let createVideoOk = true; ${rawBlock}; return { createVideoOk, diag }; })();`
    );
    const res = await fn(
      aspectRatio,
      '10',
      diag,
      async (op: string, arg: string) => {
        if (op === 'FIND_VIDEO_OPTION_BUTTON') {
          return {
            found: true,
            x: 10,
            y: 10,
            label: arg === 'DURATION' ? 'Duration, 10 seconds' : currentAspectLabel,
          };
        }
        if (op === 'FIND_VIDEO_OPTION_ITEM') {
          requestedItems.push(arg);
          if (arg === 'PORTRAIT' && !allowPortraitSwitch) return { found: false };
          return { found: true, x: 20, y: 20, alreadyChecked: false, arg };
        }
        return { found: false };
      },
      async (x: number) => {
        if (x === 20) {
          const last = requestedItems[requestedItems.length - 1];
          if (last === 'PORTRAIT') currentAspectLabel = 'Aspect ratio, Portrait (9:16)';
          if (last === 'LANDSCAPE') currentAspectLabel = 'Aspect ratio, Landscape (16:9)';
        }
      },
      async () => {},
      async () => {},
      async (op: string, arg: string) => ({
        found: true,
        label: arg === 'DURATION' ? 'Duration, 10 seconds' : currentAspectLabel,
      })
    );
    return { ...res, requestedItems, currentAspectLabel };
  };

  const portraitOk = await runVideoOptions('9:16', 'Aspect ratio, Landscape (16:9)', true);
  assert.equal(portraitOk.createVideoOk, true);
  assert.deepEqual(portraitOk.requestedItems, ['PORTRAIT']);
  assert.equal(portraitOk.currentAspectLabel, 'Aspect ratio, Portrait (9:16)');

  const portraitFailClosed = await runVideoOptions('9:16', 'Aspect ratio, Landscape (16:9)', false);
  assert.equal(portraitFailClosed.createVideoOk, false, 'must fail closed if Portrait option is missing');
  assert.deepEqual(portraitFailClosed.requestedItems, ['PORTRAIT']);

  const landscapeDefault = await runVideoOptions('', 'Aspect ratio, Portrait (9:16)', true);
  assert.equal(landscapeDefault.createVideoOk, true);
  assert.deepEqual(landscapeDefault.requestedItems, ['LANDSCAPE']);
  assert.equal(landscapeDefault.currentAspectLabel, 'Aspect ratio, Landscape (16:9)');
});

test('gemini-content.js watchGeminiVideoOrder rejects horizontal 1920x1080 output when 9:16 was requested before downloading MP4', () => {
  const gemSrc = fs.readFileSync(GEMINI_CONTENT_PATH, 'utf8');
  const start = gemSrc.indexOf('const vw = Number(vid.videoWidth) || 0;');
  const end = gemSrc.indexOf('const readOnce = async (src) => {', start);
  assert.ok(start > 0 && end > start, 'watchGeminiVideoOrder orientation guard slice must exist');
  const guardCode = gemSrc.slice(start, end);

  const checkGuard = (aspectRatio: string, videoWidth: number, videoHeight: number) => {
    let endedWith: any = null;
    const fn = new Function(
      'vid',
      'order',
      'end',
      `${guardCode}\nreturn 'CONTINUED';`
    );
    const r = fn({ videoWidth, videoHeight }, { aspectRatio }, (outcome: any) => {
      endedWith = outcome;
    });
    return { r, endedWith };
  };

  const badPortrait = checkGuard('9:16', 1920, 1080);
  assert.equal(badPortrait.r, undefined);
  assert.equal(badPortrait.endedWith?.ok, false);
  assert.match(String(badPortrait.endedWith?.error || ''), /1920×1080.*9:16/);

  const goodPortrait = checkGuard('9:16', 1080, 1920);
  assert.equal(goodPortrait.r, 'CONTINUED');
  assert.equal(goodPortrait.endedWith, null);

  const badLandscape = checkGuard('16:9', 1080, 1920);
  assert.equal(badLandscape.r, undefined);
  assert.equal(badLandscape.endedWith?.ok, false);

  const goodLandscape = checkGuard('', 1920, 1080);
  assert.equal(goodLandscape.r, 'CONTINUED');
  assert.equal(goodLandscape.endedWith, null);
});

test('huellasVidsPromptMatches rejects stale Escena_01 prompts with identical 81-char prefix and spliced old+new prompts', () => {
  const { sandbox } = createVidsHarness();
  const prefix = 'Animate the attached image: it is the exact opening frame of this 6-second video. ';
  const tail = ' Object permanence: keep exact objects and people across the clip. Single continuous take.';
  const p1 = `${prefix}The whole vessel lurches sharply sideways while hanging blankets swing violently.${tail}`;
  const p2 = `${prefix}Both brothers blink slowly upward as dust trembles from bunk slats in dim light.${tail}`;
  const spliced = p1.slice(0, 90) + p2 + p1.slice(90);

  assert.equal(sandbox.huellasVidsPromptMatches(p2, p2), true, 'exact match must pass');
  assert.equal(sandbox.huellasVidsPromptMatches(p1, p2), false, 'stale Escena_01 must fail despite identical 81-char prefix');
  assert.equal(sandbox.huellasVidsPromptMatches(spliced, p2), false, 'spliced old+new prompt must fail');
  assert.equal(sandbox.huellasVidsPromptMatches('', p2), false);
});

test('huellasVidsNewLines uses multiset counts so repeated identical Vids refusals on attempt 2+ are detected without false positives', () => {
  const { sandbox } = createVidsHarness();
  const refusal = 'That request looks like it goes against our terms. Try asking something else.';

  assert.deepEqual(
    Array.from(sandbox.huellasVidsNewLines(['1 variation • 6s • 1080p'], ['1 variation • 6s • 1080p', refusal])),
    [refusal],
    '0 -> 1 must detect refusal'
  );
  assert.deepEqual(
    Array.from(sandbox.huellasVidsNewLines(['1 variation • 6s • 1080p', refusal], ['1 variation • 6s • 1080p', refusal])),
    [],
    '1 -> 1 must NOT false-positive on prior failed card'
  );
  assert.deepEqual(
    Array.from(
      sandbox.huellasVidsNewLines(
        ['1 variation • 6s • 1080p', refusal],
        ['1 variation • 6s • 1080p', refusal, '1 variation • 6s • 1080p', refusal]
      )
    ),
    ['1 variation • 6s • 1080p', refusal],
    '1 -> 2 must detect repeated identical refusal on attempt 2'
  );
});

test('huellasVidsMakeClip unfolds folded composer before Clear so Escena_02 never splices into Escena_01 prompt', async () => {
  const prompt1 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. The whole vessel lurches sharply sideways while hanging blankets swing violently. Single continuous take.';
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Both brothers blink slowly upward as dust trembles from wooden slats gently. Single continuous take.';

  const { sandbox, state, clicks } = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialFolded: true,
    initialBoxText: prompt1,
    initialPreview: true,
    generatedW: 1080,
    generatedH: 1920,
    generatedDur: 6.02,
  });

  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-folded-scene2',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );

  assert.equal(out.ok, true, `expected ok, got: ${out.error}`);
  assert.ok(clicks.includes('expandBtn'), 'must unfold composer first');
  assert.ok(clicks.includes('clearBtn'), 'must click Clear after unfolding');
  assert.ok(clicks.indexOf('expandBtn') < clicks.indexOf('clearBtn'), 'Expand must run before Clear');
  assert.equal(state.boxText, prompt2, 'prompt box must contain ONLY Escena_02 (never spliced with Escena_01)');
});

test('huellasVidsMakeClip clears leftover boxText via selectAll+Backspace when Clear button is missing, and fails closed if box cannot focus', async () => {
  const prompt1 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Old scene prompt that must never survive into scene two. Single continuous take.';
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Brand new scene two prompt with steady natural framing. Single continuous take.';

  // 1) Clear missing, focus succeeds -> selectAll + Backspace cleans box before insertText
  const okRun = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialFolded: true,
    initialBoxText: prompt1,
    initialPreview: true,
    clearButtonMissing: true,
    generatedW: 1080,
    generatedH: 1920,
    generatedDur: 6.02,
  });
  const outOk = await okRun.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-noclear-ok',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: okRun.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(outOk.ok, true, `expected ok via selectAll+Backspace, got: ${outOk.error}`);
  assert.equal(okRun.state.boxText, prompt2, 'prompt box must NOT concatenate old+new when Clear is missing');

  // 2) Clear missing AND focus landed outside prompt box -> fail closed BEFORE Generate (never splice!)
  const blockedRun = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialFolded: true,
    initialBoxText: prompt1,
    initialPreview: true,
    clearButtonMissing: true,
    boxFocusLabel: 'Timeline canvas',
  });
  const ctxBlocked: any = {};
  const outBlocked = await blockedRun.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-noclear-blocked',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: blockedRun.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    ctxBlocked
  );
  assert.equal(outBlocked.ok, false);
  assert.match(String(outBlocked.error || ''), /vaciar el prompt anterior/i);
  assert.ok(!blockedRun.clicks.includes('generateBtn'), 'must NEVER click Generate when old prompt could not be cleared');
  assert.ok(!ctxBlocked.generated);
});

test('huellasVidsMakeClip detects Vids terms refusal immediately on attempt 1 AND repeated identical refusal on attempt 2 (no 9-min timeout)', async () => {
  const refusal = 'That request looks like it goes against our terms. Try asking something else.';
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Both brothers blink slowly upward as dust trembles from wooden slats gently. Single continuous take.';

  // Simulate attempt 2 in the SAME Vids tab where the exact same refusal line already appeared on attempt 1
  const { sandbox, state, clicks } = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialFolded: true,
    initialBoxText: prompt2,
    initialPreview: true,
    initialPanelLines: ['1 variation • 6s • 1080p', refusal, 'Try again'],
    onGenerateRefusalLine: refusal,
  });

  const out = await sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-terms-attempt2',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );

  assert.equal(out.ok, false);
  assert.equal(out.rateLimited, false, 'terms refusal must NOT be flagged as rateLimited');
  assert.equal(out.contentRefused, true, 'terms refusal must carry contentRefused: true');
  assert.match(String(out.error || ''), /goes against our terms/i);
  assert.ok(!/no termin[oó] el video en/i.test(String(out.error || '')), 'must fail fast on refusal instead of 9-min timeout');
  assert.ok(clicks.includes('generateBtn'));
  assert.equal(state.watchStopped, true, 'MutationObserver must be cleaned up in finally');
});

test('Skeptic #1: huellasVidsPromptMatches and huellasVidsMakeClip reject a 998-char prompt truncated to 400 chars (full equality required)', async () => {
  const { sandbox } = createVidsHarness();
  const prompt998 = `${'Animate the attached image carefully across six steady seconds. '.repeat(16)}Final critical stability rule at end.`.slice(0, 998);
  assert.equal(prompt998.length, 998);

  assert.equal(sandbox.huellasVidsPromptMatches(prompt998.slice(0, 400), prompt998), false, '400/998 prefix MUST be rejected');
  assert.equal(sandbox.huellasVidsPromptMatches(prompt998.slice(0, 950), prompt998), false, 'missing tail MUST be rejected');
  assert.equal(sandbox.huellasVidsPromptMatches(`  ${prompt998.replace(/ /g, '   ')}\u200B `, prompt998), true, 'exact text after whitespace/invisible normalization MUST pass');

  const truncRun = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    truncateInsertedAt: 400,
  });
  const ctx: any = {};
  const out = await truncRun.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-truncated-998',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: truncRun.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt998,
    },
    ctx
  );
  assert.equal(out.ok, false);
  assert.match(String(out.error || ''), /prompt no qued[oó] escrito/i);
  assert.ok(!truncRun.clicks.includes('generateBtn'), 'must NEVER click Generate with a truncated prompt');
  assert.ok(!ctx.generated);
});

test('Skeptic #2: detects in-place replaced identical refusal (count stays 1 -> 1), 1 -> 0 -> 1 reuse, and transient [role=alert] toast, while ignoring untouched old cards', async () => {
  const refusal = 'Try a different prompt';
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Both brothers blink slowly upward as dust trembles from wooden slats gently. Single continuous take.';

  // 1) Pure tracker: 1 -> 0 -> 1 (banner cleared during progress, then same text reappears)
  const { sandbox } = createVidsHarness();
  const tracker = sandbox.huellasVidsCreateLineTracker([refusal]);
  const duringGen = sandbox.huellasVidsInspectGenerationLines(tracker, ['45%'], [], () => false);
  assert.equal(duringGen.progress, '45%');
  assert.equal(duringGen.fail, '');
  const afterReuse = sandbox.huellasVidsInspectGenerationLines(tracker, [refusal], [], () => false);
  assert.equal(afterReuse.fail, refusal, '1 -> 0 -> 1 in-place reuse must be detected');

  // 2) Untouched pre-existing failed card while new generation succeeds normally (ZERO false positives!)
  const untouched = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialPanelLines: ['1 variation • 6s • 1080p', refusal, 'Try again'],
    generatedW: 1080,
    generatedH: 1920,
    generatedDur: 6.02,
  });
  const outUntouched = await untouched.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-old-card-untouched',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: untouched.state.url,
      attachPaths: ['/tmp/Escena_03_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(outUntouched.ok, true, `untouched old refusal card must NOT abort a succeeding clip: ${outUntouched.error}`);

  // 3) Instant in-place replacement where occurrence count stays 1 on EVERY poll (caught via current-generation watch)
  const inPlace = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialPanelLines: [refusal],
    onGenerateRefusalLine: refusal,
    onGenerateReplaceInPlace: true,
  });
  const outInPlace = await inPlace.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-inplace-1to1',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: inPlace.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(outInPlace.ok, false);
  assert.equal(outInPlace.contentRefused, true);
  assert.equal(outInPlace.rateLimited, false);
  assert.match(String(outInPlace.error || ''), /Try a different prompt/i);
  assert.ok(!/no termin[oó] el video en/i.test(String(outInPlace.error || '')));

  // 4) Auto-dismissing [role=alert] snackbar toast that disappears before poll 2
  const toastRun = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    initialPanelLines: [refusal],
    onGenerateRefusalLine: refusal,
    onGenerateReplaceInPlace: true,
    onGenerateAlertTransient: true,
  });
  const outToast = await toastRun.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-transient-alert',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: toastRun.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(outToast.ok, false);
  assert.equal(outToast.contentRefused, true);
  assert.match(String(outToast.error || ''), /Try a different prompt/i);
});

test('Skeptic R2 #1: content refusal wins over generic error ("Something went wrong" + "Try a different prompt" -> contentRefused: true)', async () => {
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Both brothers blink slowly upward as dust trembles from wooden slats gently. Single continuous take.';

  const { sandbox } = createVidsHarness();
  const tracker = sandbox.huellasVidsCreateLineTracker([]);
  const inspected = sandbox.huellasVidsInspectGenerationLines(
    tracker,
    ['Something went wrong', 'Try a different prompt'],
    [],
    () => false
  );
  assert.equal(inspected.fail, 'Try a different prompt');
  assert.equal(inspected.contentRefused, true);
  assert.equal(inspected.rateLimited, false);

  const run = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    onGenerateExtraLines: ['Something went wrong'],
    onGenerateRefusalLine: 'Try a different prompt',
  });
  const out = await run.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-policy-over-generic',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: run.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(out.ok, false);
  assert.equal(out.contentRefused, true, 'policy refusal MUST take priority over generic error');
  assert.equal(out.rateLimited, false);
  assert.match(String(out.error || ''), /Try a different prompt/i);
});

test('Skeptic R2 #2: explicit refusal wins even when frozen progress ("Generating 80%") is simultaneously present', async () => {
  const prompt2 =
    'Animate the attached image: it is the exact opening frame of this 6-second video. Both brothers blink slowly upward as dust trembles from wooden slats gently. Single continuous take.';

  const { sandbox } = createVidsHarness();
  const tracker = sandbox.huellasVidsCreateLineTracker([]);
  const inspected = sandbox.huellasVidsInspectGenerationLines(
    tracker,
    ['Generating 80%', 'Try a different prompt'],
    [],
    () => false
  );
  assert.equal(inspected.progress, 'Generating 80%');
  assert.equal(inspected.fail, 'Try a different prompt');
  assert.equal(inspected.contentRefused, true);

  const run = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Portrait',
    initialSec: 6,
    onGenerateExtraLines: ['Generating 80%'],
    onGenerateRefusalLine: 'Try a different prompt',
  });
  const out = await run.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-refusal-over-progress',
      aspectRatio: '9:16',
      durationSec: 6,
      vidsDocUrl: run.state.url,
      attachPaths: ['/tmp/Escena_02_Imagen.jpg'],
      prompt: prompt2,
    },
    {}
  );
  assert.equal(out.ok, false);
  assert.equal(out.contentRefused, true, 'content refusal MUST NOT be hidden by frozen progress percentage');
  assert.equal(out.rateLimited, false);
  assert.match(String(out.error || ''), /Try a different prompt/i);
  assert.ok(!/no termin[oó] el video en/i.test(String(out.error || '')), 'must stop fast instead of 9-min timeout');
});

test('Hotfix #1 (Video 36 #253-#258 real DOM): watchStart NEVER dumps old refusal card when parent feed container mutates class/style + "Generating..."', () => {
  const src = fs.readFileSync(VIDS_PRODUCER_PATH, 'utf8');
  const refusalText = 'That request looks like it goes against our terms. Try asking something else.';

  // Minimal real DOM tree + MutationObserver to execute the ACTUAL huellasVidsPage({ op: 'watchStart' }) code
  class FakeNode {
    nodeType: number;
    parentElement: FakeEl | null = null;
    nodeValue: string | null = null;
    childNodes: FakeNode[] = [];
    constructor(nodeType: number, value?: string) {
      this.nodeType = nodeType;
      if (value !== undefined) this.nodeValue = value;
    }
  }
  class FakeEl extends FakeNode {
    attrs: Record<string, string> = {};
    visible = true;
    rect = { x: 460, y: 120, width: 500, height: 900 };
    constructor(attrs: Record<string, string> = {}, visible = true) {
      super(1);
      this.attrs = attrs;
      this.visible = visible;
    }
    append(child: FakeNode) {
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    }
    getBoundingClientRect() {
      return this.visible ? this.rect : { x: 0, y: 0, width: 0, height: 0 };
    }
    matches(sel: string) {
      if (sel === '[role=textbox]') return this.attrs.role === 'textbox';
      if (sel === '[role=alert],[aria-live]') return this.attrs.role === 'alert' || Boolean(this.attrs['aria-live']);
      return false;
    }
    closest(sel: string): FakeEl | null {
      let cur: FakeEl | null = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get innerText(): string {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.nodeValue || '' : (c as FakeEl).visible ? (c as FakeEl).innerText : ''))
        .filter(Boolean)
        .join('\n');
    }
    get textContent(): string {
      return this.innerText;
    }
    querySelectorAll(sel: string): FakeEl[] {
      const out: FakeEl[] = [];
      const walk = (el: FakeEl) => {
        for (const c of el.childNodes) {
          if (c.nodeType === 1) {
            const ce = c as FakeEl;
            if (
              sel === '*' ||
              (sel === '[role=textbox][contenteditable=true]' && ce.attrs.role === 'textbox' && ce.attrs.contenteditable === 'true') ||
              (sel === '[role=tab]' && ce.attrs.role === 'tab') ||
              (sel === '[role=alert],[aria-live]' && ce.matches('[role=alert],[aria-live]'))
            ) {
              out.push(ce);
            }
            walk(ce);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): FakeEl | null {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const observers: Array<{ cb: (muts: any[]) => void; target: FakeEl }> = [];
  class FakeMutationObserver {
    cb: (muts: any[]) => void;
    constructor(cb: (muts: any[]) => void) {
      this.cb = cb;
    }
    observe(target: FakeEl) {
      observers.push({ cb: this.cb, target });
    }
    disconnect() {}
  }

  // Build Vids panel with pre-existing Clip 252 refusal card + composer textbox + hidden alert toast
  const body = new FakeEl();
  const panelEl = new FakeEl({ class: 'panel' });
  const tabEl = new FakeEl({ role: 'tab' });
  const feedEl = new FakeEl({ class: 'feed-list' });
  const oldCard = new FakeEl({ class: 'card-252' });
  oldCard.append(new FakeNode(3, refusalText));
  feedEl.append(oldCard);
  const textbox = new FakeEl({ role: 'textbox', contenteditable: 'true', 'aria-label': 'Specify how you want to animate your image' });
  panelEl.append(tabEl);
  panelEl.append(feedEl);
  panelEl.append(textbox);
  const hiddenAlert = new FakeEl({ role: 'alert' }, false);
  hiddenAlert.append(new FakeNode(3, 'Try a different prompt'));
  body.append(panelEl);
  body.append(hiddenAlert);

  let pageNow = 1798527000000;
  const PageDate: any = function () { return new Date(pageNow); };
  PageDate.now = () => pageNow;
  const win: any = { innerWidth: 1100, innerHeight: 1000 };
  const pageSandbox: any = {
    window: win,
    Date: PageDate,
    WeakSet,
    WeakMap,
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    document: {
      body,
      querySelectorAll: (s: string) => body.querySelectorAll(s),
      querySelector: (s: string) => body.querySelector(s),
      createTreeWalker: (root: FakeNode, what: number) => {
        const list: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.childNodes) {
            if ((c.nodeType === 1 && (what & 1)) || (c.nodeType === 3 && (what & 4))) list.push(c);
            walk(c);
          }
        };
        walk(root);
        let idx = 0;
        return { nextNode: () => (idx < list.length ? list[idx++] : null) };
      },
    },
  };
  vm.createContext(pageSandbox);
  vm.runInContext(src, pageSandbox, { filename: 'vids-producer.js' });

  // 1) Start watch right before Generate
  const meta = pageSandbox.huellasVidsPage({ op: 'watchStart' });
  assert.equal(meta.ok, true);

  // 2) Simulate clicking Generate on Clip 253: new "Generating 0%" card added + feedEl & panelEl mutate class/style!
  pageNow += 50;
  const newGenCard = new FakeEl({ class: 'card-253' });
  newGenCard.append(new FakeNode(3, 'Generating 0%'));
  feedEl.append(newGenCard);
  const panelObs = observers.find((o) => o.target === panelEl)!;
  assert.ok(panelObs, 'panel observer must be registered');
  panelObs.cb([
    { type: 'childList', target: feedEl, addedNodes: [newGenCard] },
    { type: 'attributes', target: feedEl },
    { type: 'attributes', target: panelEl },
  ]);

  const eventsAfterClick = Array.from(pageSandbox.huellasVidsPage({ op: 'watchRead' })) as Array<{ line: string }>;
  assert.ok(
    !eventsAfterClick.some((e) => /goes against our terms/i.test(e.line)),
    `pre-existing Clip 252 refusal MUST NOT leak when feedEl/panelEl mutate attributes on Generate (got: ${JSON.stringify(eventsAfterClick)})`
  );
  assert.ok(eventsAfterClick.some((e) => e.line === 'Generating 0%'), 'brand-new card text should still be captured');

  // 3) Now simulate a GENUINE hidden -> visible alert toast 5 s later: MUST be captured!
  pageNow += 5000;
  hiddenAlert.visible = true;
  const alertObs = observers.find((o) => o.target === hiddenAlert)!;
  assert.ok(alertObs, 'hidden alert attribute observer must be registered');
  alertObs.cb([{ type: 'attributes', target: hiddenAlert }]);
  const eventsAfterToast = Array.from(pageSandbox.huellasVidsPage({ op: 'watchRead' })) as Array<{ line: string; isAlert: boolean }>;
  assert.ok(
    eventsAfterToast.some((e) => e.line === 'Try a different prompt' && e.isAlert === true),
    'genuinely unhidden alert toast MUST still be captured'
  );
  pageSandbox.huellasVidsPage({ op: 'watchStop' });
});

test('Hotfix #2: huellasVidsInspectGenerationLines ignores pre-click events and <1s click-churn mutations on unchanged refusal count', () => {
  const { sandbox } = createVidsHarness();
  const refusal = 'That request looks like it goes against our terms. Try asking something else.';
  const tracker = sandbox.huellasVidsCreateLineTracker([refusal]);
  const watchStartedAt = 100000;

  // Pre-click event -> ignored
  const preClick = sandbox.huellasVidsInspectGenerationLines(
    tracker,
    [refusal],
    [{ line: refusal, at: watchStartedAt - 200, isAlert: false }],
    () => false,
    { watchStartedAt }
  );
  assert.equal(preClick.fail, '');
  assert.equal(preClick.contentRefused, false);

  // < 1 s click/fold UI churn with same occurrence count (1 -> 1) -> ignored
  const earlyChurn = sandbox.huellasVidsInspectGenerationLines(
    tracker,
    [refusal],
    [{ line: refusal, at: watchStartedAt + 400, isAlert: false }],
    () => false,
    { watchStartedAt }
  );
  assert.equal(earlyChurn.fail, '');
  assert.equal(earlyChurn.contentRefused, false);

  // >= 1 s genuine in-place replacement -> detected!
  const genuineLater = sandbox.huellasVidsInspectGenerationLines(
    tracker,
    [refusal],
    [{ line: refusal, at: watchStartedAt + 1500, isAlert: false }],
    () => false,
    { watchStartedAt }
  );
  assert.equal(genuineLater.fail, refusal);
  assert.equal(genuineLater.contentRefused, true);
});

test('Hotfix Skeptic #1: brand-new refusal alert at 300ms that disappears before poll 1 is NEVER discarded by the <1s churn grace', async () => {
  const { sandbox } = createVidsHarness();
  const brandNewRefusal = 'Try asking something else';
  const watchStartedAt = 200000;
  // Clean doc before Generate (brandNewRefusal did NOT exist beforehand)
  const cleanTracker = sandbox.huellasVidsCreateLineTracker(['1 variation • 8s • 1080p']);

  // Appears 300ms after Generate as an alert toast and vanishes BEFORE poll 1 (currentLines has 0 occurrences)
  const res = sandbox.huellasVidsInspectGenerationLines(
    cleanTracker,
    ['1 variation • 8s • 1080p'],
    [{ line: brandNewRefusal, at: watchStartedAt + 300, isAlert: true }],
    () => false,
    { watchStartedAt }
  );
  assert.equal(res.fail, brandNewRefusal, 'brand-new 300ms alert must NEVER be dropped by pre-existing churn grace');
  assert.equal(res.contentRefused, true);

  // End-to-end huellasVidsMakeClip: 300ms transient alert toast on a clean doc fails fast with contentRefused: true
  const prompt =
    'Animate the attached image: it is the exact opening frame of this 8-second video. Quick server rejection test for brand-new 300ms disappearing alert. Single continuous take.';
  const run = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Landscape',
    initialSec: 8,
    initialPanelLines: [],
    onGenerateRefusalLine: brandNewRefusal,
    onGenerateReplaceInPlace: true,
    onGenerateAlertTransient: true,
    onGenerateMutationDelayMs: 300,
  });
  const out = await run.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-300ms-alert',
      aspectRatio: '16:9',
      durationSec: 8,
      vidsDocUrl: run.state.url,
      attachPaths: ['/tmp/252.jpg'],
      prompt,
    },
    {}
  );
  assert.equal(out.ok, false);
  assert.equal(out.contentRefused, true);
  assert.equal(out.vidsDocInvalidated, true);
  assert.match(String(out.error || ''), /Try asking something else/i);
  assert.ok(!/no termin[oó] el video en/i.test(String(out.error || '')));
});

test('Hotfix #3: after contentRefused, tainted Vids doc is closed & invalidated and the next clip opens a fresh clean Vids doc even if server resends old vidsDocUrl', async () => {
  const oldDocUrl = 'https://docs.google.com/videos/d/1Kg2-8hAALVeMP7csgX1qbBF6tb6jRa_MlWM18uWVCsA/edit';
  const freshDocUrl = 'https://docs.google.com/videos/d/2BrandNewCleanDocId99999999999/edit';
  const prompt252 =
    'Animate the attached image: it is the exact opening frame of this 8-second video. Clip 252 refused scene description for testing doc invalidation. Single continuous take.';
  const prompt253 =
    'Animate the attached image: it is the exact opening frame of this 8-second video. Clip 253 calm empty sandy beach with gentle waves rolling ashore. Single continuous take.';

  const h = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Landscape',
    initialSec: 8,
    noPreExistingTab: true,
    onGenerateRefusalLine: 'That request looks like it goes against our terms. Try asking something else.',
    newDocUrl: freshDocUrl,
  });

  // 1) Clip 252 opens tab 77 itself and hits contentRefused on oldDocUrl -> closes worker-created tab 77, marks oldDocUrl tainted, returns docUrl: '' + vidsDocInvalidated: true
  const out252 = await h.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-252',
      aspectRatio: '16:9',
      durationSec: 8,
      vidsDocUrl: oldDocUrl,
      attachPaths: ['/tmp/252.jpg'],
      prompt: prompt252,
    },
    {}
  );
  assert.equal(out252.ok, false);
  assert.equal(out252.contentRefused, true);
  assert.equal(out252.vidsDocInvalidated, true);
  assert.equal(out252.docUrl, '', 'must NOT return tainted docUrl');
  assert.ok(h.state.removedTabs.includes(77), 'must close the tainted work tab created by this worker after detaching debugger');
  assert.equal(await h.sandbox.huellasVidsIsDocTainted(oldDocUrl), true);

  // 1b) If tab 77 already existed (opened by another task), contentRefused still taints/invalidates oldDocUrl but NEVER closes the pre-existing tab
  const reusedHarness = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Landscape',
    initialSec: 8,
    noPreExistingTab: false,
    onGenerateRefusalLine: 'That request looks like it goes against our terms. Try asking something else.',
    newDocUrl: freshDocUrl,
  });
  const out252Reused = await reusedHarness.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-252-reused',
      aspectRatio: '16:9',
      durationSec: 8,
      vidsDocUrl: oldDocUrl,
      attachPaths: ['/tmp/252.jpg'],
      prompt: prompt252,
    },
    {}
  );
  assert.equal(out252Reused.ok, false);
  assert.equal(out252Reused.contentRefused, true);
  assert.equal(out252Reused.vidsDocInvalidated, true);
  assert.equal(out252Reused.docUrl, '');
  assert.equal(reusedHarness.state.removedTabs.includes(77), false, 'must NOT close a pre-existing tab opened by another task');
  assert.equal(await reusedHarness.sandbox.huellasVidsIsDocTainted(oldDocUrl), true);

  // 2) Next clip (#253) arrives STILL carrying oldDocUrl from server -> extension ignores tainted doc, opens Vids Home, creates freshDocUrl and succeeds!
  h.state.generated = false;
  h.state.boxText = '';
  h.state.preview = false;
  h.state.panelLines = [];
  h.state.mutatedEvents = [];
  // Disable refusal for Clip 253 (clean beach)
  const freshSandboxRun = createVidsHarness({
    initialRes: '1080p',
    initialOrient: 'Landscape',
    initialSec: 8,
    generatedW: 1920,
    generatedH: 1080,
    generatedDur: 8.02,
    newDocUrl: freshDocUrl,
  });
  // Persist tainted storage from Clip 252 into fresh harness (simulates even a service-worker restart!)
  freshSandboxRun.state.storageMap.set('huellasVidsTaintedDocs', ['1Kg2-8hAALVeMP7csgX1qbBF6tb6jRa_MlWM18uWVCsA']);
  const out253 = await freshSandboxRun.sandbox.huellasVidsMakeClip(
    {
      commandId: 'gprod-vids-253',
      aspectRatio: '16:9',
      durationSec: 8,
      vidsDocUrl: oldDocUrl,
      attachPaths: ['/tmp/253.jpg'],
      prompt: prompt253,
    },
    {}
  );
  assert.equal(out253.ok, true, `Clip 253 should succeed in a brand-new Vids doc: ${out253.error}`);
  assert.equal(out253.docUrl, freshDocUrl, 'must return the brand-new clean docUrl so server updates job.vidsDocUrl');
  assert.ok(
    freshSandboxRun.state.openedUrls.some((u: string) => u.includes('/videos/u/0/')),
    'must open Vids home to create a fresh doc instead of reusing tainted oldDocUrl'
  );
  assert.ok(freshSandboxRun.logs.some((l) => l.event === 'vids:tainted-doc-replaced'));
});
