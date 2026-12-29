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

  const state = {
    url: 'https://docs.google.com/videos/d/1Kg2-8hAALVeMP7csgX1qbBF6tb6jRa_MlWM18uWVCsA/edit',
    ready: true,
    panel: true,
    mode: 'Animate',
    boxText: '',
    preview: false,
    dialog: false,
    resMenuOpen: false,
    res: opts.initialRes ?? '720p',
    orient: opts.initialOrient ?? 'Landscape',
    sec: opts.initialSec ?? 10,
    sliderFocused: false,
    generated: false,
    videoHeld: false,
    inserted: false,
    holdCalled: false,
  };

  // Distinct coordinates per UI control so Input.dispatchMouseEvent tests real clicking
  const COORDS: Record<string, { x: number; y: number }> = {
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
      case 'find': {
        if (q.by === 'label' && q.value === 'Add image') return { ...COORDS.addImage, label: 'Add image', text: 'Add image', disabled: false, checked: '' };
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
        return state.generated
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
        return state.generated ? ['1.Generated clip'] : [];
      case 'lines':
        return [];
      case 'insertFor':
        return state.generated ? COORDS.insertBtn : null;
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
    tabs: {
      query: async () => [{ id: 77, url: state.url, mutedInfo: { muted: false } }],
      get: async (id: number) => ({ id, url: state.url, status: 'complete', mutedInfo: { muted: true } }),
      update: async () => ({}),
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
          state.boxText = String(params.text || '');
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
            }
          }
          return {};
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseReleased') {
            const match = (c: { x: number; y: number }) => params.x === c.x && params.y === c.y;
            if (match(COORDS.addImage)) {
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
            } else if (match(COORDS.generateBtn)) {
              clicks.push('generateBtn');
              state.generated = true;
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

  const sandbox: any = {
    console,
    Date,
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
    sleep: async () => {},
    chrome,
    huellasWorkTabs: new Set([77]),
    huellasOpenWorkTab: async () => ({ id: 77 }),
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
