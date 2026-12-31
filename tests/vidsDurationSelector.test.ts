import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

function loadVidsHelpers() {
  const src = fs.readFileSync(path.join(process.cwd(), 'chrome-extension', 'vids-producer.js'), 'utf8');
  const sandbox: any = {
    console,
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Promise,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'vids-producer.js' });
  return sandbox;
}

test('huellasVidsSettingsMatch strictly rejects 3 seconds when 8 seconds is requested', () => {
  const sb = loadVidsHelpers();
  assert.equal(
    sb.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Landscape, 1 variation, 3 seconds', 8, '16:9'),
    false
  );
  assert.equal(
    sb.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Landscape, 1 variation, 8 seconds', 8, '16:9'),
    true
  );
  assert.equal(
    sb.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Portrait, 1 variation, 8 seconds', 8, '9:16'),
    true
  );
  assert.equal(
    sb.huellasVidsSettingsMatch('Generation settings: Omni, 1080p, Landscape, 1 variation, 8 seconds', 8, '9:16'),
    false
  );
});

test('huellasVidsSliderTargetPoint computes accurate track click coordinates and rejects invalid/disabled sliders', () => {
  const sb = loadVidsHelpers();
  // Slider min=3, max=8, left=100, width=200, y=50 -> inset=8, usable=184; target=8 -> ratio=1 -> x=292
  assert.deepEqual(
    { ...sb.huellasVidsSliderTargetPoint({ min: 3, max: 8, left: 100, width: 200, y: 50, disabled: false }, 8) },
    { x: 292, y: 50 }
  );
  // target=3 -> ratio=0 -> x=108
  assert.deepEqual(
    { ...sb.huellasVidsSliderTargetPoint({ min: 3, max: 8, left: 100, width: 200, y: 50, disabled: false }, 3) },
    { x: 108, y: 50 }
  );
  // target=5.5 -> ratio=0.5 -> x=200
  assert.deepEqual(
    { ...sb.huellasVidsSliderTargetPoint({ min: 3, max: 8, left: 100, width: 200, y: 50, disabled: false }, 5.5) },
    { x: 200, y: 50 }
  );
  // Disabled, invalid bounds, or Material 3 compact 48x48 overlay (width <= 64) -> null
  assert.equal(sb.huellasVidsSliderTargetPoint({ min: 3, max: 15, left: 1284, width: 48, y: 786, disabled: false }, 8), null);
  assert.equal(sb.huellasVidsSliderTargetPoint({ min: 3, max: 8, left: 100, width: 200, y: 50, disabled: true }, 8), null);
  assert.equal(sb.huellasVidsSliderTargetPoint({ min: 8, max: 8, left: 100, width: 200, y: 50, disabled: false }, 8), null);
  assert.equal(sb.huellasVidsSliderTargetPoint(null, 8), null);
});

test('huellasVidsSettingsQuotaInfo detects live Vids quota exhaustion without false positives when 1x 8s fits', () => {
  const sb = loadVidsHelpers();
  // Real live dialog text from 12/31 02:51 AM: 1s left + slider disabled at 3s -> quotaExceeded: true!
  const exhausted = sb.huellasVidsSettingsQuotaInfo(
    'Number of variations ×1 ×2 Exceeds your remaining quota Video duration Exceeds your remaining quota 3s You have 1s left You have 1 second left',
    { value: 3, min: 3, max: 15, disabled: true },
    8
  );
  assert.equal(exhausted.quotaExceeded, true);
  assert.equal(exhausted.remainingSec, 1);

  // When 10s left: ×2 still shows "Exceeds your remaining quota", EVEN if slider is temporarily disabled at 3s -> MUST NOT trigger rateLimited!
  const enoughForOneDisabled = sb.huellasVidsSettingsQuotaInfo(
    'Number of variations ×1 ×2 Exceeds your remaining quota Video duration 3s You have 10s left',
    { value: 3, min: 3, max: 15, disabled: true },
    8
  );
  assert.equal(enoughForOneDisabled.quotaExceeded, false);
  assert.equal(enoughForOneDisabled.remainingSec, 10);

  // Spanish singular: «Te queda 1 segundo» -> quotaExceeded: true
  const esSingular = sb.huellasVidsSettingsQuotaInfo('Te queda 1 segundo', { value: 3, min: 3, max: 15, disabled: true }, 8);
  assert.equal(esSingular.quotaExceeded, true);
  assert.equal(esSingular.remainingSec, 1);

  // Even without "You have Xs left", Exceeds + disabled slider at 3s (want 8s) -> quotaExceeded: true
  const disabledQuota = sb.huellasVidsSettingsQuotaInfo(
    'Video duration Exceeds your remaining quota 3s',
    { value: 3, min: 3, max: 15, disabled: true },
    8
  );
  assert.equal(disabledQuota.quotaExceeded, true);
});

test('huellasVidsPage focusSlider and setSliderValue locate ONLY labeled duration slider (never volume), use prototype native setter, and fail closed when unlabeled', () => {
  const sb = loadVidsHelpers();
  const events: string[] = [];
  let protoSetterCalls = 0;

  // Define value getter/setter on prototype (matching real HTMLInputElement.prototype.value)
  const FakeInputProto: any = {};
  Object.defineProperty(FakeInputProto, 'value', {
    configurable: true,
    get() {
      return this._val;
    },
    set(v: string) {
      protoSetterCalls += 1;
      this._val = String(v);
    },
  });
  const makeSlider = (opts: { tagName: string; ariaLabel: string; val: string; min: string; max: string }) => {
    const el = Object.create(opts.tagName === 'INPUT' ? FakeInputProto : Object.prototype);
    el.tagName = opts.tagName;
    el._val = opts.val;
    el.min = opts.min;
    el.max = opts.max;
    el.disabled = false;
    el.getAttribute = (name: string) => {
      if (name === 'aria-label') return opts.ariaLabel;
      if (name === 'aria-valuenow') return el._val;
      if (name === 'aria-valuemin') return opts.min;
      if (name === 'aria-valuemax') return opts.max;
      return '';
    };
    el.getBoundingClientRect = () => ({ left: 100, top: 40, width: 200, height: 20 });
    el.focus = () => {
      mockDocument.activeElement = el;
    };
    el.dispatchEvent = (ev: any) => {
      events.push(ev.type);
      return true;
    };
    return el;
  };

  // Case 1 (Skeptic R1 #1 & R2 #1): Volume (0..100) + Transition duration + Video duration -> MUST pick ONLY Video duration!
  const volumeSlider = makeSlider({ tagName: 'INPUT', ariaLabel: 'Volume', val: '50', min: '0', max: '100' });
  const transitionSlider = makeSlider({ tagName: 'INPUT', ariaLabel: 'Transition duration', val: '2', min: '1', max: '5' });
  const durationRoleSlider = makeSlider({ tagName: 'DIV', ariaLabel: 'Video duration', val: '3', min: '3', max: '8' });
  let dialogSliders: any[] = [volumeSlider, transitionSlider, durationRoleSlider];
  const dialogEl: any = {
    getBoundingClientRect() {
      return { left: 50, top: 10, width: 300, height: 200 };
    },
    querySelectorAll(sel: string) {
      if (sel.includes('input[type=range]')) return dialogSliders;
      return [];
    },
  };
  const mockDocument: any = {
    activeElement: null,
    querySelectorAll(sel: string) {
      if (sel === '[role=dialog],[role=menu]') return [dialogEl];
      if (sel.includes('input[type=range]')) return dialogSliders;
      return [];
    },
  };
  sb.document = mockDocument;
  sb.getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
  sb.Event = class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  };

  const picked = sb.huellasVidsPage({ op: 'focusSlider' });
  assert.equal(picked.value, 3, 'must pick Video duration slider, NOT Volume (50) or Transition duration (2)');
  assert.equal(picked.max, 8);

  // Case 2: Only Volume or Transition duration (or ambiguous duplicate Duration controls) -> MUST return null (fail CLOSED)
  dialogSliders = [volumeSlider, transitionSlider];
  assert.equal(sb.huellasVidsPage({ op: 'focusSlider' }), null, 'must fail closed when only Volume/Transition duration exist');
  const genericA = makeSlider({ tagName: 'INPUT', ariaLabel: 'Duration', val: '3', min: '3', max: '8' });
  const genericB = makeSlider({ tagName: 'INPUT', ariaLabel: 'Duration', val: '5', min: '3', max: '8' });
  dialogSliders = [genericA, genericB];
  assert.equal(sb.huellasVidsPage({ op: 'focusSlider' }), null, 'must fail closed on ambiguous duplicate Duration sliders');

  // Case 3: Material Design 3 <input type="range"> with opacity: 0 and Video duration label -> MUST still be found & set via prototype setter!
  const durationInput = makeSlider({ tagName: 'INPUT', ariaLabel: 'Video duration', val: '3', min: '3', max: '15' });
  dialogSliders = [volumeSlider, durationInput];
  sb.getComputedStyle = (el: any) => ({
    visibility: 'visible',
    display: 'block',
    opacity: el === durationInput ? '0' : '1',
  });
  const foundOpacityZero = sb.huellasVidsPage({ op: 'focusSlider' });
  assert.equal(foundOpacityZero.value, 3, 'must locate Material 3 slider even when opacity is 0');
  const after = sb.huellasVidsPage({ op: 'setSliderValue', value: 8 });
  assert.equal(after.value, 8);
  assert.equal(protoSetterCalls, 1, 'must invoke prototype value setter');
  assert.equal(volumeSlider._val, '50', 'volume slider must remain untouched');
  assert.deepEqual(events, ['input', 'change']);
});

test('huellasVidsMakeClip aborts BEFORE clicking Generate if settings drift from 8s to 3s during the final pre-generate check (Skeptic #2)', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'chrome-extension', 'vids-producer.js'), 'utf8');
  let generateClicks = 0;
  let stateReadsAfterPrompt = 0;
  const promptText = 'Slow dolly-in across a sunlit stone room.';
  let promptInserted = false;
  const sb: any = {
    console,
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Promise,
    setTimeout,
    clearTimeout,
    sleep: async () => {},
    huellasDebugLog: () => {},
    huellasVidsOrderAlive: async () => true,
    huellasVidsCheckOrderAlive: async () => true,
    huellasVidsTab: async () => ({ tabId: 77, isNew: false, replacedTainted: false, freshDoc: false }),
    huellasVidsCdp: async (_tabId: number, method: string, params: any) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [2] };
      if (method === 'DOM.setFileInputFiles') return {};
      if (method === 'Input.insertText') {
        promptInserted = true;
        return {};
      }
      return {};
    },
    huellasVidsClickAt: async (_tabId: number, x: number, y: number) => {
      if (x === 900 && y === 900) generateClicks += 1;
    },
    huellasVidsKey: async () => {},
    huellasVidsHush: async () => {},
    huellasVidsEval: async (_tabId: number, _fn: any, q: any) => {
      if (q.op === 'state') {
        if (promptInserted) stateReadsAfterPrompt += 1;
        // Drift back to 3 seconds on the final check right before clicking Generate!
        const settings =
          stateReadsAfterPrompt >= 2
            ? 'Generation settings: Omni, 1080p, Landscape, 1 variation, 3 seconds'
            : 'Generation settings: Omni, 1080p, Landscape, 1 variation, 8 seconds';
        return {
          url: 'https://docs.google.com/videos/d/1EXAMPLE_TEST_DOC_ID_0000000000000000000000/edit',
          panel: true,
          preview: true,
          dialog: false,
          settings,
          boxText: promptInserted ? promptText : '',
          genEnabled: true,
        };
      }
      if (q.op === 'find' && q.value === 'Add image') return { x: 100, y: 100 };
      if (q.op === 'find' && q.value === 'Generate') return { x: 900, y: 900, disabled: false };
      if (q.op === 'box') return { x: 200, y: 200 };
      if (q.op === 'addImageMenu') return false;
      if (q.op === 'videos') return [];
      if (q.op === 'cards') return [];
      if (q.op === 'lines') return [];
      if (q.op === 'watchStart') return { startedAt: Date.now() };
      return null;
    },
    chrome: {
      debugger: { attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
      tabs: {
        get: async () => ({ id: 77, url: 'https://docs.google.com/videos/d/1EXAMPLE_TEST_DOC_ID_0000000000000000000000/edit' }),
        update: async () => ({}),
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    },
  };
  vm.createContext(sb);
  vm.runInContext(src, sb, { filename: 'vids-producer.js' });
  // Re-bind mocked helper functions that vids-producer.js defines internally
  sb.huellasVidsTab = async () => ({ tabId: 77, isNew: false, replacedTainted: false, freshDoc: false });
  sb.huellasVidsCheckOrderAlive = async () => true;
  sb.huellasVidsCdp = async (_tabId: number, method: string) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelectorAll') return { nodeIds: [2] };
    if (method === 'DOM.setFileInputFiles') return {};
    if (method === 'Input.insertText') {
      promptInserted = true;
      return {};
    }
    return {};
  };
  sb.huellasVidsClickAt = async (_tabId: number, x: number, y: number) => {
    if (x === 900 && y === 900) generateClicks += 1;
  };
  sb.huellasVidsKey = async () => {};
  sb.huellasVidsHush = async () => {};
  sb.huellasVidsEval = async (_tabId: number, _fn: any, q: any) => {
    if (q.op === 'state') {
      if (promptInserted) stateReadsAfterPrompt += 1;
      const settings =
        stateReadsAfterPrompt >= 2
          ? 'Generation settings: Omni, 1080p, Landscape, 1 variation, 3 seconds'
          : 'Generation settings: Omni, 1080p, Landscape, 1 variation, 8 seconds';
      return {
        url: 'https://docs.google.com/videos/d/1EXAMPLE_TEST_DOC_ID_0000000000000000000000/edit',
        ready: true,
        panel: true,
        mode: 'Animate',
        preview: true,
        dialog: false,
        settings,
        boxText: promptInserted ? promptText : '',
        genEnabled: true,
      };
    }
    if (q.op === 'find' && q.value === 'Animate') return { x: 50, y: 50, checked: 'true' };
    if (q.op === 'find' && q.value === 'Add image') return { x: 100, y: 100 };
    if (q.op === 'find' && q.value === 'Generate') return { x: 900, y: 900, disabled: false };
    if (q.op === 'box') return { x: 200, y: 200 };
    if (q.op === 'addImageMenu') return false;
    if (q.op === 'videos') return [];
    if (q.op === 'cards') return [];
    if (q.op === 'lines') return [];
    if (q.op === 'watchStart') return { startedAt: Date.now() };
    return null;
  };

  const res = await sb.huellasVidsMakeClip({
    commandId: 'test-drift-1',
    attachPaths: ['/tmp/test.jpg'],
    prompt: promptText,
    durationSec: 8,
    aspectRatio: '16:9',
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /3 seconds/);
  assert.equal(generateClicks, 0, 'must NEVER click Generate when settings drifted to 3 seconds');
});
