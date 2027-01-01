import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCdpDriver, findFlowComposerRootForSettingsTrigger, isFlowTriggerAlreadyExactForImage, isFlowTriggerAlreadyExactForVideo, isSafeDirectModeOption, isSafeFlowSettingsControl, resolveUniqueStartPickerUploadCandidate } from '../server/flowCdpDriver';

test('Skeptic R2 #1: ensureDirectPromptMode from Agent /chat/ URL navigates cleanly in Node without ReferenceError', async () => {
  const navCalls: string[] = [];
  const fakeDrv: any = Object.create(FlowCdpDriver.prototype);
  fakeDrv.sessionId = 'sess-agent';
  fakeDrv.sleep = async () => {};
  fakeDrv.ensureDeepThinkingOn = async () => {};
  fakeDrv.cdp = {
    send: async (method: string, params: any) => {
      if (method === 'Page.navigate') navCalls.push(String(params?.url || ''));
      return {};
    },
  };
  let call = 0;
  fakeDrv.evalJson = async (expr: string) => {
    call += 1;
    if (call === 1) return 'https://flow.google.com/project/abc/chat/999';
    if (call === 2) return true; // inAgentNow = true
    if (expr.includes('contenteditable="true"')) return true; // ready after navigate
    if (expr.includes('Direct generation')) return true; // slash command
    return {
      hasSettings: true,
      modeConfirmed: true,
      framesConfirmed: true,
      x1Confirmed: true,
      lowerSelected: true,
      finalStTxt: 'Veo 3.1 - Lite [Lower Priority] x1',
    };
  };

  const res = await fakeDrv.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(navCalls, ['https://flow.google.com/project/abc']);
});

test('Skeptic R1 #1 & R2 #4/#5: attachApprovedOpeningImageDirect uses unique temp copy, rejects End-only preview, and checks DOM close in finally', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-sk1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const img = path.join(tmp, 'Escena_01_Imagen.jpg');
  fs.writeFileSync(img, Buffer.alloc(256, 0xaa));

  const cdpCalls: Array<{ method: string; params: any }> = [];
  let chooserCb: ((params: any, sid?: string) => void) | null = null;
  let uploadedFile = '';
  let checkedCloseInFinally = false;
  let checkedNewPreviewNotBeforeSet = false;

  const fakeDrv: any = Object.create(FlowCdpDriver.prototype);
  fakeDrv.sessionId = 'sess-1';
  fakeDrv.sleep = async () => {};
  fakeDrv.nativeClickPoint = async (x: number, y: number) => {
    if (x === 700 && y === 90 && chooserCb) chooserCb({ backendNodeId: 4242 }, 'sess-1');
  };
  fakeDrv.cdp = {
    on: (method: string, handler: any) => {
      if (method === 'Page.fileChooserOpened') chooserCb = handler;
      return () => { chooserCb = null; };
    },
    send: async (method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === 'DOM.setFileInputFiles') uploadedFile = String(params?.files?.[0] || '');
      return {};
    },
  };
  let uploadPolls = 0;
  fakeDrv.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return ['https://flow.google.com/asb/END_FRAME_EXISTING'];
    if (expr.includes('startChips')) return { ok: true, x: 92, y: 703 };
    if (expr.includes('Upload media')) return { x: 700, y: 90 };
    if (expr.includes('matches.length > 1')) {
      uploadPolls += 1;
      // First poll: still uploading -> wait; Second poll: ready with verified assetId!
      if (uploadPolls === 1) return { ready: false, count: 1, cx: 0, cy: 0, uploading: true, needsRefresh: false, overlayOpen: true, assetId: '' };
      return { ready: true, count: 1, cx: 360, cy: 144, uploading: false, needsRefresh: false, overlayOpen: true, assetId: 'AEOJRH_VERIFIED_START' };
    }
    if (expr.includes('beforeSet.has(src)')) {
      checkedNewPreviewNotBeforeSet = true;
      // Simulate only pre-existing End frame present -> MUST fail confirmation!
      return { ok: false, stillEmptyStart: true, newCount: 0 };
    }
    if (expr.includes('button[aria-label="Close"]')) {
      checkedCloseInFinally = true;
      return undefined;
    }
    return { ok: true };
  };

  const res = await fakeDrv.attachApprovedOpeningImageDirect(img);
  assert.equal(res.ok, false);
  assert.equal(checkedNewPreviewNotBeforeSet, true, 'must verify new preview image not in beforeComposerImgs');
  assert.equal(checkedCloseInFinally, true, 'finally must check DOM for open picker even after clicking uploaded item');
  assert.ok(uploadedFile && path.basename(uploadedFile).startsWith('hm_start_'));
  assert.equal(fs.existsSync(uploadedFile), false, 'temp upload copy removed in finally');
  const interceptCalls = cdpCalls.filter((c) => c.method === 'Page.setInterceptFileChooserDialog');
  assert.equal(interceptCalls.at(-1)?.params?.enabled, false);
});

test('Skeptic R2 #2 & #3: downloadVideoByDirectKey1080p binds strictly to Chrome guid, ignores concurrent MP4 + .crdownload, never overwrites existing video.mp4, and restores default on cancel', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-sk2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const existingPath = path.join(dlDir, 'video.mp4');
  const existingContent = Buffer.from('EXISTING_DO_NOT_OVERWRITE');
  fs.writeFileSync(existingPath, existingContent);

  const listeners = new Map<string, Set<(params: any) => void>>();
  const emit = (method: string, params: any) => {
    for (const fn of listeners.get(method) || []) fn(params);
  };

  const cdpCalls: Array<{ method: string; params: any }> = [];
  let isolatedDirSeen = '';
  const fakeDrv: any = Object.create(FlowCdpDriver.prototype);
  fakeDrv.sessionId = 'sess-2';
  fakeDrv.sleep = async () => {};
  fakeDrv.readDirectGalleryTiles = async () => ({
    ok: true,
    tiles: [{ key: 'https://flow.google.com/asb/VID123', label: 'Clip', kind: 'video', ready: true }],
  });
  fakeDrv.cdp = {
    on: (method: string, fn: (params: any) => void) => {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method)!.add(fn);
      return () => { listeners.get(method)?.delete(fn); };
    },
    send: async (method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === 'Browser.setDownloadBehavior' && params?.behavior === 'allowAndName') {
        isolatedDirSeen = String(params.downloadPath || '');
      }
      return {};
    },
  };
  const myBytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypmp42'), Buffer.alloc(25000, 0x55)]);
  const alienBytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(25000, 0x99)]);

  fakeDrv.evalJson = async () => {
    // 1) An unrelated concurrent download lands first in isolatedDirSeen with a DIFFERENT guid!
    fs.writeFileSync(path.join(isolatedDirSeen, 'alien-guid'), alienBytes);
    emit('Browser.downloadWillBegin', { guid: 'my-guid', suggestedFilename: 'video.mp4' });
    // 2) A second concurrent download event fires -> MUST be ignored once my-guid is bound
    emit('Browser.downloadWillBegin', { guid: 'alien-guid', suggestedFilename: 'other.mp4' });
    emit('Browser.downloadProgress', { guid: 'alien-guid', state: 'completed' });
    // 3) Our download starts with .crdownload first, then finishes
    fs.writeFileSync(path.join(isolatedDirSeen, 'my-guid.crdownload'), Buffer.alloc(100));
    fs.writeFileSync(path.join(isolatedDirSeen, 'my-guid'), myBytes);
    fs.rmSync(path.join(isolatedDirSeen, 'my-guid.crdownload'));
    emit('Browser.downloadProgress', { guid: 'my-guid', state: 'completed' });
    return { ok: true, clicked1080p: false };
  };

  const okRes = await fakeDrv.downloadVideoByDirectKey1080p('https://flow.google.com/asb/VID123', 'Clip', dlDir);
  assert.equal(okRes.ok, true);
  assert.notEqual((okRes as any).filePath, existingPath, 'must NEVER overwrite existing video.mp4');
  assert.deepEqual(fs.readFileSync(existingPath), existingContent, 'existing video.mp4 must stay intact');
  assert.deepEqual(fs.readFileSync((okRes as any).filePath), myBytes, 'must pick ONLY our guid bytes, never alien-guid');
  assert.equal(fs.existsSync(isolatedDirSeen), false, 'isolated subdir removed in finally');
  assert.equal(
    cdpCalls.filter((c) => c.method === 'Browser.setDownloadBehavior').at(-1)?.params?.behavior,
    'default'
  );

  // Cancellation mid-download must still clean up and restore default download behavior
  cdpCalls.length = 0;
  let cancelDir = '';
  fakeDrv.cdp.send = async (method: string, params: any) => {
    cdpCalls.push({ method, params });
    if (method === 'Browser.setDownloadBehavior' && params?.behavior === 'allowAndName') cancelDir = String(params.downloadPath || '');
    return {};
  };
  fakeDrv.evalJson = async () => ({ ok: true });
  const cancelRes = await fakeDrv.downloadVideoByDirectKey1080p('https://flow.google.com/asb/VID123', 'Clip', dlDir, {
    shouldStop: () => true,
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(fs.existsSync(cancelDir), false);
  assert.equal(
    cdpCalls.filter((c) => c.method === 'Browser.setDownloadBehavior').at(-1)?.params?.behavior,
    'default'
  );
});

test('Flow image mode guard: recognizes exact Nano Banana 9:16 x1 trigger and snake_case icons while failing closed on wrong AR / x4 / video', async () => {
  assert.equal(isFlowTriggerAlreadyExactForImage('🍌 Nano Banana 3 crop_9_16 x1', '9:16'), true);
  assert.equal(isFlowTriggerAlreadyExactForImage('🍌 Nano Banana 3 crop_9_16 x1', '16:9'), false, 'wrong aspect ratio must fail closed');
  assert.equal(isFlowTriggerAlreadyExactForImage('🍌 Nano Banana 3 crop_9_16 x4', '9:16'), false, 'x4 must fail closed');
  assert.equal(isFlowTriggerAlreadyExactForImage('🍌 Nano Banana 3 crop_9_16', '9:16'), false, 'missing explicit x1 must fail closed');
  assert.equal(isFlowTriggerAlreadyExactForImage('Veo 3.1 - Lite [Lower Priority] crop_9_16 x1', '9:16'), false, 'video model must fail closed');
  assert.equal(
    isSafeDirectModeOption('photo_library Image', '', 'image', { tagName: 'button', type: 'button', hasSelectionAttr: true }),
    true
  );

  // ensureDirectPromptMode for image succeeds when trigger already positively proves Nano Banana + crop_9_16 + x1
  const mkDrv = (finalStTxt: string) => {
    const d: any = Object.create(FlowCdpDriver.prototype);
    d.sessionId = 'sess-img';
    d.sleep = async () => {};
    d.ensureDeepThinkingOn = async () => {};
    d.evalJson = async (expr: string) => {
      if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
      if (expr.includes('Settings trigger') && !expr.includes('runConfigureAttempt') && expr.includes('return visible(')) return true;
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt };
    };
    return d;
  };

  const okImg = await mkDrv('🍌 Nano Banana 3 crop_9_16 x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(okImg.ok, true, 'exact Nano Banana 9:16 x1 trigger must be accepted for image mode');

  const wrongAr = await mkDrv('🍌 Nano Banana 3 crop_16_9 x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(wrongAr.ok, false, 'mismatched aspect ratio must still fail closed');

  const x4Img = await mkDrv('🍌 Nano Banana 3 crop_9_16 x4').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(x4Img.ok, false, 'x4 output must still fail closed');

  const videoUnconfirmed = await mkDrv('Veo 3.1 - Lite [Lower Priority] crop_9_16 x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
  });
  assert.equal(videoUnconfirmed.ok, false, 'video mode must NEVER bypass modeConfirmed / framesConfirmed');

  // Skeptic R1 #1 & #2: EVEN when modeConfirmed=true & x1Confirmed=true, contradictory aspect ratio MUST fail closed!
  const mkConfirmedDrv = (finalStTxt: string) => {
    const d: any = Object.create(FlowCdpDriver.prototype);
    d.sessionId = 'sess-ar';
    d.sleep = async () => {};
    d.ensureDeepThinkingOn = async () => {};
    d.evalJson = async (expr: string) => {
      if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
      if (expr.includes('Settings trigger') && !expr.includes('runConfigureAttempt') && expr.includes('return visible(')) return true;
      return { hasSettings: true, modeConfirmed: true, framesConfirmed: true, x1Confirmed: true, lowerSelected: false, finalStTxt };
    };
    return d;
  };
  const confirmedWrongAr = await mkConfirmedDrv('🍌 Nano Banana 3 crop_16_9 x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(confirmedWrongAr.ok, false, 'contradictory crop_16_9 when 9:16 requested MUST fail closed even with modeConfirmed=true & x1Confirmed=true');
  assert.match(String(confirmedWrongAr.reason), /9:16/);

  // Skeptic R2 #1: crop_landscape (for 9:16), crop_portrait (for 16:9), and 1:1 (for 9:16) MUST all fail closed!
  const confirmedLandscape = await mkConfirmedDrv('🍌 Nano Banana 3 crop_landscape x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(confirmedLandscape.ok, false, 'crop_landscape when 9:16 requested MUST fail closed');

  const confirmedPortrait = await mkConfirmedDrv('🍌 Nano Banana 3 crop_portrait x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '16:9',
  });
  assert.equal(confirmedPortrait.ok, false, 'crop_portrait when 16:9 requested MUST fail closed');

  const confirmedSquare = await mkConfirmedDrv('🍌 Nano Banana 3 1:1 x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'image',
    aspectRatio: '9:16',
  });
  assert.equal(confirmedSquare.ok, false, '1:1 when 9:16 requested MUST fail closed');

  const unknownPrefix = isSafeDirectModeOption('unrelated_foo Image', '', 'image', { tagName: 'button', type: 'button', hasSelectionAttr: true });
  assert.equal(unknownPrefix, false, 'unknown snake_case prefix must NOT be stripped as a Material icon');

  // Flow video mode guard: exact Veo 3.1 Lite Lower Priority 9:16 8s x1 + visible Start chip
  assert.equal(isFlowTriggerAlreadyExactForVideo('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1', '9:16', true), true);
  assert.equal(isFlowTriggerAlreadyExactForVideo('Veo 3.1 - Lite [Lower Priority] crop_16_9 8s x1', '9:16', true), false);
  assert.equal(isFlowTriggerAlreadyExactForVideo('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x4', '9:16', true), false);
  assert.equal(isFlowTriggerAlreadyExactForVideo('Omni 1.2 Flash crop_9_16 8s x1', '9:16', true), false, 'preferLowerPriority=true must reject non-Lower-Priority');
  assert.equal(isFlowTriggerAlreadyExactForVideo('🍌 Nano Banana 3 crop_9_16 x1', '9:16', false), false, 'image model must fail closed for video');

  const mkVideoDrv = (finalStTxt: string, composerHasStartFrameChip: boolean) => {
    const d: any = Object.create(FlowCdpDriver.prototype);
    d.sessionId = 'sess-vid';
    d.sleep = async () => {};
    d.ensureDeepThinkingOn = async () => {};
    d.evalJson = async (expr: string) => {
      if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
      if (expr.includes('Settings trigger') && !expr.includes('runConfigureAttempt') && expr.includes('return visible(')) return true;
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt, composerHasStartFrameChip };
    };
    return d;
  };

  const okVid = await mkVideoDrv('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1', true).ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
    preferLowerPriority: true,
  });
  assert.equal(okVid.ok, true, 'exact Lower Priority 9:16 x1 trigger + Start chip MUST succeed');
  assert.equal(okVid.lowerPrioritySelected, true);

  const noStartChip = await mkVideoDrv('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1', false).ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
    preferLowerPriority: true,
  });
  assert.equal(noStartChip.ok, false, 'video mode WITHOUT Start chip and WITHOUT framesConfirmed MUST fail closed');

  const noLowerPriority = await mkVideoDrv('Omni 1.2 Flash crop_9_16 8s x1', true).ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
    preferLowerPriority: true,
  });
  assert.equal(noLowerPriority.ok, false, 'video mode with preferLowerPriority=true MUST reject Omni/non-Lower-Priority');

  // Skeptic R1 #1 (flow-video-mode-fix): EVEN with modeConfirmed=true, framesConfirmed=true, x1Confirmed=true,
  // Omni Flash MUST be rejected when preferLowerPriority=true!
  const confirmedOmni = await mkConfirmedDrv('Omni 1.2 Flash crop_9_16 8s x1').ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
    preferLowerPriority: true,
  });
  assert.equal(confirmedOmni.ok, false, 'Omni Flash MUST fail closed when preferLowerPriority=true even with all 3 flags true');
  assert.match(String(confirmedOmni.reason), /Lower Priority/i);

  // Skeptic R1 #2 + R2 #1/#2: simulate TWO composers under a shared parent — Composer 1 has visible Settings trigger
  // + HIDDEN textbox; Composer 2 has visible textbox + Start chip. Composer 1 MUST return null (never borrow Composer 2's Start!).
  type MockEl = {
    tag: string;
    vis: boolean;
    attrs?: Record<string, string>;
    cls?: string[];
    innerText?: string;
    parentElement: MockEl | null;
    children: MockEl[];
    querySelectorAll: (sel: string) => MockEl[];
  };
  const mkEl = (tag: string, vis: boolean, opts: { attrs?: Record<string, string>; cls?: string[]; innerText?: string; children?: MockEl[] } = {}): MockEl => {
    const el: MockEl = {
      tag,
      vis,
      attrs: opts.attrs,
      cls: opts.cls,
      innerText: opts.innerText,
      parentElement: null,
      children: opts.children || [],
      querySelectorAll(sel: string) {
        const hits: MockEl[] = [];
        const walk = (n: MockEl) => {
          for (const ch of n.children) {
            const matchTrigger = sel.includes('Settings trigger') && ch.tag === 'button' && ch.attrs?.['aria-label'] === 'Settings trigger';
            const matchBox = sel.includes('textbox') && (ch.attrs?.role === 'textbox' || ch.attrs?.['data-slate-editor'] === 'true');
            const matchStart = sel.includes('empty-chip') && ch.tag === 'button' && ch.cls?.includes('empty-chip');
            if (matchTrigger || matchBox || matchStart) hits.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return hits;
      },
    };
    for (const c of el.children) c.parentElement = el;
    return el;
  };
  const c1Trigger = mkEl('button', true, { attrs: { 'aria-label': 'Settings trigger' } });
  const c1HiddenBox = mkEl('div', false, { attrs: { role: 'textbox' } });
  const composer1 = mkEl('div', true, { children: [c1Trigger, c1HiddenBox] });

  const c2Trigger = mkEl('button', true, { attrs: { 'aria-label': 'Settings trigger' } });
  const c2VisibleBox = mkEl('div', true, { attrs: { role: 'textbox' } });
  const c2StartChip = mkEl('button', true, { cls: ['empty-chip'], innerText: 'Start' });
  const composer2 = mkEl('div', true, { children: [c2Trigger, c2VisibleBox, c2StartChip] });
  const sharedRoot = mkEl('div', true, { children: [composer1, composer2] });
  void sharedRoot;

  assert.equal(
    findFlowComposerRootForSettingsTrigger(c1Trigger, (e) => Boolean(e?.vis)),
    null,
    'Composer 1 with hidden textbox MUST return null (never climb to sharedRoot and borrow Composer 2 Start chip!)'
  );
  assert.equal(
    findFlowComposerRootForSettingsTrigger(c2Trigger, (e) => Boolean(e?.vis)),
    composer2,
    'Composer 2 with its own visible textbox MUST resolve cleanly to composer2'
  );
  // End-to-end check: with framesConfirmed=false and composerHasStartFrameChip derived from Composer 1 (null -> false), must fail closed!
  const c1Root = findFlowComposerRootForSettingsTrigger(c1Trigger, (e) => Boolean(e?.vis));
  const c1HasStart = Boolean(c1Root && c1Root.querySelectorAll('empty-chip').filter((b) => b.vis && b.innerText === 'Start').length === 1);
  const c1Res = await mkVideoDrv('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1', c1HasStart).ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    aspectRatio: '9:16',
    preferLowerPriority: true,
  });
  assert.equal(c1Res.ok, false, 'Composer 1 must fail closed when only Composer 2 has a visible Start chip');
});

test('Flow Image->Video switch: native CDP fallback opens Settings, switches Video+Frames+x1+Select model family->Lower Priority, and fails closed if still non-LP', async () => {
  const buildSwitchDrv = (finalAfterCdp: string) => {
    const clicks: Array<{ x: number; y: number }> = [];
    const keys: string[] = [];
    const d: any = Object.create(FlowCdpDriver.prototype);
    d.sessionId = 'sess-switch';
    d.sleep = async () => {};
    d.ensureDeepThinkingOn = async () => {};
    d.nativeClickPoint = async (x: number, y: number) => {
      clicks.push({ x, y });
    };
    d.cdp = {
      send: async (method: string, params: any) => {
        if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') keys.push(String(params.key || ''));
        return {};
      },
    };
    let panelOpen = false;
    let modeIsVideo = false;
    let framesSel = false;
    let x1Sel = false;
    let modelMenuOpen = false;
    let lpSel = false;
    d.evalJson = async (expr: string) => {
      if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
      if (expr.includes('hasAgent')) return false;
      if (expr.includes('Direct generation') || expr.includes('return visible(document.querySelector(\'button[aria-label="Settings trigger"]\'))')) return true;
      // Attempt 1 (DOM synthetic click): simulate Flow staying stuck in Image mode (exact production bug!)
      if (expr.includes('hm_pre_direct_')) {
        return {
          hasSettings: true,
          modeConfirmed: false,
          framesConfirmed: false,
          x1Confirmed: true,
          lowerSelected: false,
          finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1',
          composerHasStartFrameChip: false,
        };
      }
      // Attempt 2 (Native CDP fallback)
      if (expr.includes('occludedByBackdrop')) {
        return { hasSettings: true, open: panelOpen, occludedByBackdrop: false, pt: { x: 100, y: 200 } };
      }
      if (expr.includes('return activePanes().length > 0;')) {
        if (keys.includes('Escape')) { panelOpen = false; return false; }
        if (clicks.some((c) => c.x === 100 && c.y === 200)) panelOpen = true;
        return panelOpen;
      }
      if (expr.includes('allowed.has(raw.toLowerCase())')) {
        if (clicks.some((c) => c.x === 110 && c.y === 210)) modeIsVideo = true;
        if (expr.includes('return Boolean(el && isSelected(el))')) return modeIsVideo;
        return { found: true, selected: modeIsVideo, pt: { x: 110, y: 210 } };
      }
      if (expr.includes("=== 'frames'")) {
        if (clicks.some((c) => c.x === 120 && c.y === 220)) framesSel = true;
        if (expr.includes('return Boolean(el && isSelected(el))')) return framesSel;
        return { found: true, selected: framesSel, pt: { x: 120, y: 220 } };
      }
      if (expr.includes('Aspect ratio:')) return {};
      if (expr.includes('countControls: countControls.length')) {
        return { found: true, countControls: 4, selected: false, pt: { x: 130, y: 230 }, stTxt: '' };
      }
      if (expr.includes("const x1El = panelItems().find")) {
        if (clicks.some((c) => c.x === 130 && c.y === 230)) x1Sel = true;
        return x1Sel;
      }
      if (expr.includes('return { already: false, modelBtnPt: centerOf(modelBtn) }')) {
        return { already: false, modelBtnPt: { x: 140, y: 240 } };
      }
      if (expr.includes('veo.*lite.*lower')) {
        if (clicks.some((c) => c.x === 140 && c.y === 240)) modelMenuOpen = true;
        return modelMenuOpen ? { x: 150, y: 250 } : null;
      }
      if (expr.includes("if (modelBtn && /lower\\\\s+priority/i.test")) {
        if (clicks.some((c) => c.x === 150 && c.y === 250)) lpSel = true;
        return lpSel && /lower\s+priority/i.test(finalAfterCdp);
      }
      if (expr.includes('composerHasStartFrameChip: Boolean')) {
        return { finalStTxt: finalAfterCdp, composerHasStartFrameChip: true };
      }
      return {};
    };
    return { d, clicks, keys };
  };

  // Success path: Image -> Video + Frames + x1 + Lower Priority via native CDP clicks
  const okCase = buildSwitchDrv('Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1');
  const okRes = await okCase.d.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.lowerPrioritySelected, true);
  assert.deepEqual(
    okCase.clicks,
    [
      { x: 100, y: 200 }, // Settings trigger
      { x: 110, y: 210 }, // Video
      { x: 120, y: 220 }, // Frames
      { x: 130, y: 230 }, // x1
      { x: 140, y: 240 }, // Select model family
      { x: 150, y: 250 }, // Veo 3.1 - Lite [Lower Priority]
    ],
    'native CDP pass must click every required control in order'
  );
  assert.ok(okCase.keys.includes('Escape'), 'native CDP pass must close overlay via Escape');

  // Fail-closed path: if finalStTxt still lacks Lower Priority (e.g. Veo Fast or Omni), MUST return ok:false
  const fastCase = buildSwitchDrv('Veo 3.1 - Fast crop_9_16 8s x1');
  const fastRes = await fastCase.d.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(fastRes.ok, false);
  assert.match(String(fastRes.reason), /Lower Priority/i);

  // Skeptic R1 #1: untyped <button> inside a <form> (effectiveType='submit') and type='reset' MUST be rejected
  assert.equal(
    isSafeFlowSettingsControl({ text: 'Video', tagName: 'button', effectiveType: 'submit', attrType: '', hasSelectionAttr: true }),
    false,
    'untyped <button> inside a form (effectiveType=submit) MUST be rejected'
  );
  assert.equal(
    isSafeFlowSettingsControl({ text: 'Video', tagName: 'button', effectiveType: 'reset', attrType: 'reset', hasSelectionAttr: true }),
    false,
    'type=reset button MUST be rejected'
  );
  assert.equal(
    isSafeFlowSettingsControl({ text: 'Video', tagName: 'button', effectiveType: 'button', attrType: 'button', hasSelectionAttr: true }),
    true,
    'explicit type=button selector with selection attr is allowed'
  );

  // Skeptic R1 #2: occluded control (centerOf returns null because elementFromPoint hits another overlay) MUST NOT be clicked and MUST fail closed
  const occClicks: Array<{ x: number; y: number }> = [];
  const occDrv: any = Object.create(FlowCdpDriver.prototype);
  occDrv.sessionId = 'sess-occ';
  occDrv.sleep = async () => {};
  occDrv.ensureDeepThinkingOn = async () => {};
  occDrv.nativeClickPoint = async (x: number, y: number) => { occClicks.push({ x, y }); };
  occDrv.cdp = { send: async () => ({}) };
  occDrv.evalJson = async (expr: string) => {
    if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('Direct generation') || expr.includes('return visible(document.querySelector(\'button[aria-label="Settings trigger"]\'))')) return true;
    if (expr.includes('hm_pre_direct_')) {
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: true, lowerSelected: false, finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
    }
    if (expr.includes('return { hasSettings: true, open: activePanes().length > 0, pt: centerOf(stBtn) }')) {
      // Simulate Settings panel open, then Video control occluded (pt: null from elementFromPoint!)
      return { hasSettings: true, open: true, pt: null };
    }
    if (expr.includes('allowed.has(raw.toLowerCase())')) return { found: true, selected: false, pt: null };
    if (expr.includes("=== 'frames'")) return { found: false, selected: false };
    if (expr.includes('Aspect ratio:')) return {};
    if (expr.includes('countControls: countControls.length')) return { found: false, countControls: 0, selected: false, stTxt: '' };
    if (expr.includes('return { already: false, modelBtnPt: centerOf(modelBtn) }')) return { already: false };
    if (expr.includes('return activePanes().length > 0;')) return false;
    if (expr.includes('composerHasStartFrameChip: Boolean')) return { finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
    return {};
  };
  const occRes = await occDrv.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(occRes.ok, false, 'occluded control must fail closed');
  assert.equal(occClicks.length, 0, 'occluded control (elementFromPoint mismatch -> pt:null) MUST NEVER be clicked');

  // Skeptic R2 #1: Video & Lower Priority visible, but Frames occluded (selected:false, pt:null) & no Start chip -> MUST fail closed!
  const buildPartialOccludedDrv = (opts: { framesOccluded?: boolean; x1Occluded?: boolean; finalStTxt: string }) => {
    const c: Array<{ x: number; y: number }> = [];
    const drv: any = Object.create(FlowCdpDriver.prototype);
    drv.sessionId = 'sess-part-occ';
    drv.sleep = async () => {};
    drv.ensureDeepThinkingOn = async () => {};
    drv.nativeClickPoint = async (x: number, y: number) => { c.push({ x, y }); };
    drv.cdp = { send: async () => ({}) };
    drv.evalJson = async (expr: string) => {
      if (expr.includes('location.href')) return 'https://flow.google.com/project/abc';
      if (expr.includes('hasAgent')) return false;
      if (expr.includes('Direct generation') || expr.includes('return visible(document.querySelector(\'button[aria-label="Settings trigger"]\'))')) return true;
      if (expr.includes('hm_pre_direct_')) {
        return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
      }
      if (expr.includes('return { hasSettings: true, open: activePanes().length > 0, pt: centerOf(stBtn) }')) {
        return { hasSettings: true, open: true, pt: { x: 100, y: 200 } };
      }
      if (expr.includes('allowed.has(raw.toLowerCase())')) return { found: true, selected: true, pt: { x: 110, y: 210 } };
      if (expr.includes("=== 'frames'")) {
        return opts.framesOccluded
          ? { found: true, selected: false, pt: null }
          : { found: true, selected: true, pt: { x: 120, y: 220 } };
      }
      if (expr.includes('Aspect ratio:')) return {};
      if (expr.includes('countControls: countControls.length')) {
        return opts.x1Occluded
          ? { found: true, countControls: 4, selected: false, pt: null, stTxt: opts.finalStTxt }
          : { found: true, countControls: 4, selected: true, pt: { x: 130, y: 230 }, stTxt: opts.finalStTxt };
      }
      if (expr.includes('return { already: false, modelBtnPt: centerOf(modelBtn) }')) return { already: true };
      if (expr.includes('return activePanes().length > 0;')) return false;
      if (expr.includes('composerHasStartFrameChip: Boolean')) {
        return { finalStTxt: opts.finalStTxt, composerHasStartFrameChip: false };
      }
      return {};
    };
    return { drv, clicks: c };
  };

  const framesOcc = buildPartialOccludedDrv({ framesOccluded: true, finalStTxt: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1' });
  const framesOccRes = await framesOcc.drv.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(framesOccRes.ok, false, 'occluded unselected Frames without Start chip MUST fail closed');
  assert.equal(framesOcc.clicks.length, 0, 'occluded Frames must never be clicked');

  const x1Occ = buildPartialOccludedDrv({ x1Occluded: true, finalStTxt: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 8s' });
  const x1OccRes = await x1Occ.drv.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/abc',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(x1OccRes.ok, false, 'occluded unselected x1 without explicit x1 on trigger MUST fail closed');
  assert.equal(x1Occ.clicks.length, 0, 'occluded x1 must never be clicked');
});

test('attachApprovedOpeningImageDirect waits for slow Start picker without double-clicking Start, and retries with recomputed coords ONLY when picker stays closed', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-retry-start-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, 'Escena_01.jpg');
  fs.writeFileSync(img, Buffer.alloc(128, 0xbb));

  // Case A (Skeptic R1 #3 & R6 #1/#2): Nearby CDK overlay appears on poll 1 WITHOUT media cues yet (pendingOverlay:true, pickerOpen:false)
  // and acquires media cues + Upload media on poll 10 (~2s) -> MUST wait without re-clicking Start or re-tagging!
  let startClicksSlow = 0;
  let tagCallsSlow = 0;
  let pickerPollsSlow = 0;
  const slowDrv: any = Object.create(FlowCdpDriver.prototype);
  slowDrv.sessionId = 'sess-start-slow';
  slowDrv.sleep = async () => {};
  slowDrv.closeOverlays = async () => {};
  slowDrv.nativeClickPoint = async (x: number, y: number) => {
    if (x === 92 && y === 703) startClicksSlow += 1;
  };
  slowDrv.cdp = { on: () => () => {}, send: async () => ({}) };
  slowDrv.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) return { ok: true, x: 92, y: 703 };
    if (expr.includes('cdk-overlay-backdrop')) return false;
    if (expr.includes('data-hm-pre-start')) {
      if (expr.includes('setAttribute')) { tagCallsSlow += 1; return true; }
      if (expr.includes('removeAttribute')) return true;
      pickerPollsSlow += 1;
      // Polls 1..9: overlay opened with hasMediaPickerSignal=false -> pickerOpen:false, pendingOverlay:true
      // Poll 10 (~2s): media cues + Upload media render!
      const pane = { id: 'cdk-slow', isCdkOrPopper: true, hasMediaPickerSignal: pickerPollsSlow >= 10, contains: () => false };
      const r = resolveUniqueStartPickerUploadCandidate([pane], () => (pickerPollsSlow >= 10 ? [{ x: 700, y: 90 }] : []));
      return { pickerOpen: r.pickerOpen, pendingOverlay: r.pendingOverlay, uploadPt: r.button, ambiguous: r.ambiguous };
    }
    return undefined;
  };
  const slowRes = await slowDrv.attachApprovedOpeningImageDirect(img);
  assert.equal(startClicksSlow, 1, 'when new CDK overlay is pending media cues for 2s, MUST NOT click Start a second time');
  assert.equal(tagCallsSlow, 1, 'must NEVER re-tag the loading overlay as pre-existing');
  assert.equal(pickerPollsSlow, 10, 'must wait until poll 10 (~2s) when media cues + Upload media finish rendering');
  assert.equal(slowRes.ok, false);
  assert.match(String((slowRes as any).error), /selector de archivo/i);

  // Case B: Picker stayed completely closed (pickerOpen:false) -> recomputes Start coords and retries Start ONCE
  const retryClicks: Array<{ x: number; y: number }> = [];
  let startReads = 0;
  let closedOverlays = 0;
  const d: any = Object.create(FlowCdpDriver.prototype);
  d.sessionId = 'sess-start-retry';
  d.sleep = async () => {};
  d.closeOverlays = async () => { closedOverlays += 1; };
  d.nativeClickPoint = async (x: number, y: number) => { retryClicks.push({ x, y }); };
  d.cdp = { on: () => () => {}, send: async () => ({}) };
  d.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      startReads += 1;
      // Second read returns updated coordinates after layout shift!
      return startReads === 1 ? { ok: true, x: 92, y: 703 } : { ok: true, x: 96, y: 710 };
    }
    if (expr.includes('cdk-overlay-backdrop')) return true;
    if (expr.includes('data-hm-pre-start')) {
      if (expr.includes('setAttribute') || expr.includes('removeAttribute')) return true;
      const clickedUpdated = retryClicks.some((c) => c.x === 96 && c.y === 710);
      return clickedUpdated ? { pickerOpen: true, uploadPt: { x: 700, y: 90 } } : { pickerOpen: false, uploadPt: null };
    }
    return undefined;
  };
  const res = await d.attachApprovedOpeningImageDirect(img);
  assert.equal(closedOverlays, 0, 'must NOT dismiss foreign overlays when Start is not occluded');
  assert.equal(startReads, 2, 'must recompute Start coordinates before retrying');
  assert.deepEqual(retryClicks.slice(0, 2), [{ x: 92, y: 703 }, { x: 96, y: 710 }], 'retry must click the recomputed Start coordinates');
  assert.equal(res.ok, false);
  assert.match(String((res as any).error), /selector de archivo/i);

  // Case C (Skeptic R3 #1/#2 & R4 #1/#2 & R6): shared `resolveUniqueStartPickerUploadCandidate` (serialized verbatim into browser eval):
  // 1) Nested .cdk-overlay-pane > [role="dialog"] with 1 Upload button -> allowed
  const uploadBtn = { id: 'upload-1' };
  const innerDialog = { id: 'dialog-1', isCdkOrPopper: false, hasMediaPickerSignal: true, contains: () => false };
  const outerCdkPane = { id: 'cdk-1', isCdkOrPopper: true, hasMediaPickerSignal: true, contains: (other: any) => other === innerDialog };
  const nestedRes = resolveUniqueStartPickerUploadCandidate([outerCdkPane, innerDialog], () => [uploadBtn]);
  assert.deepEqual(nestedRes, { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: uploadBtn }, 'nested overlay pane + dialog with 1 upload button MUST succeed');

  // 2) Nearby CDK pane WITHOUT media-picker signals (proximity alone is NOT enough!) -> pickerOpen:false, pendingOverlay:true (waits, never uploads to it!)
  const nearbyNoCueCdk = { id: 'other-cdk', isCdkOrPopper: true, hasMediaPickerSignal: false, contains: () => false };
  const singleUnrelatedRes = resolveUniqueStartPickerUploadCandidate([nearbyNoCueCdk], () => [uploadBtn]);
  assert.deepEqual(singleUnrelatedRes, { pickerOpen: false, pendingOverlay: true, ambiguous: false, button: null }, 'nearby CDK pane without media-picker signals MUST NOT be selected as upload target');

  // 3) Outer cdk-1 wrapping inner dialog start-picker-1 when Start declares aria-controls="start-picker-1" -> MUST match inner dialog!
  const innerTarget = { id: 'start-picker-1', isCdkOrPopper: false, hasMediaPickerSignal: true, contains: () => false };
  const outerWrapper = { id: 'cdk-1', isCdkOrPopper: true, hasMediaPickerSignal: false, contains: (other: any) => other === innerTarget };
  const innerMatchRes = resolveUniqueStartPickerUploadCandidate([outerWrapper, innerTarget], () => [uploadBtn], 'start-picker-1');
  assert.deepEqual(innerMatchRes, { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: uploadBtn }, 'inner dialog matching Start aria-controls MUST NOT be discarded by outer wrapper dedup');

  // 3b) Start chip with explicit aria-controls="start-picker-1" rejects any other pane even if it is a CDK overlay with Upload media
  const foreignCdkPane = { id: 'foreign-pane', isCdkOrPopper: true, hasMediaPickerSignal: true, contains: () => false };
  const wrongIdRes = resolveUniqueStartPickerUploadCandidate([foreignCdkPane], () => [uploadBtn], 'start-picker-1');
  assert.deepEqual(wrongIdRes, { pickerOpen: false, pendingOverlay: true, ambiguous: false, button: null }, 'pane not matching Start aria-controls MUST NOT be selected');

  // 4) Two sibling matching overlays (Start loading + another media overlay with Upload button) -> MUST fail closed as ambiguous!
  const startLoadingPane = { id: 'start-loading', isCdkOrPopper: true, hasMediaPickerSignal: true, contains: () => false };
  const secondMediaPane = { id: 'other-media', isCdkOrPopper: true, hasMediaPickerSignal: true, contains: () => false };
  const dualRes = resolveUniqueStartPickerUploadCandidate([startLoadingPane, secondMediaPane], (p) =>
    p === secondMediaPane ? [uploadBtn] : []
  );
  assert.deepEqual(dualRes, { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null }, 'Start loading alongside second media overlay MUST fail closed');

  // 5) Skeptic R7: Start overlay still loading (hasMediaPickerSignal:false) alongside another CDK media overlay (hasMediaPickerSignal:true + Upload) -> MUST fail closed as ambiguous!
  const startUnidentifiedPane = { id: 'start-loading-nocues', isCdkOrPopper: true, hasMediaPickerSignal: false, contains: () => false };
  const mixedDualRes = resolveUniqueStartPickerUploadCandidate([startUnidentifiedPane, secondMediaPane], (p) =>
    p === secondMediaPane ? [uploadBtn] : []
  );
  assert.deepEqual(mixedDualRes, { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null }, 'unidentified Start overlay alongside another media overlay MUST fail closed as ambiguous');
});

test('attachApprovedOpeningImageDirect dismisses lingering overlay + sends CDP Escape when Start is occluded, and fails closed if still occluded', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fd-occ-start-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, 'Escena_01.jpg');
  fs.writeFileSync(img, Buffer.alloc(128, 0xcc));

  // Case 1: Start is initially occluded (no .cdk-overlay-backdrop, e.g. tooltip/menu), closeOverlays + Escape clears it -> proceeds!
  let startReads1 = 0;
  let closeCalls1 = 0;
  const keys1: string[] = [];
  const clicks1: Array<{ x: number; y: number }> = [];
  const drv1: any = Object.create(FlowCdpDriver.prototype);
  drv1.sessionId = 'sess-occ1';
  drv1.sleep = async () => {};
  drv1.closeOverlays = async () => { closeCalls1 += 1; };
  drv1.nativeClickPoint = async (x: number, y: number) => { clicks1.push({ x, y }); };
  drv1.cdp = {
    on: () => () => {},
    send: async (method: string, params: any) => {
      if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') keys1.push(String(params.key || ''));
      return {};
    },
  };
  drv1.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      startReads1 += 1;
      return startReads1 === 1
        ? { ok: false, occluded: true, hitIsBackdrop: true, x: 95, y: 705, error: 'El control Start en Flow está cubierto por otra capa: se detiene sin adjuntar.' }
        : { ok: true, x: 95, y: 705 };
    }
    if (expr.includes('cdk-overlay-backdrop')) return false;
    if (expr.includes('data-hm-pre-start')) {
      if (expr.includes('setAttribute') || expr.includes('removeAttribute')) return true;
      return { pickerOpen: true, pendingOverlay: false, uploadPt: { x: 700, y: 90 }, ambiguous: false };
    }
    return undefined;
  };
  const res1 = await drv1.attachApprovedOpeningImageDirect(img);
  assert.equal(closeCalls1, 1, 'must call closeOverlays() when Start is occluded');
  assert.ok(keys1.includes('Escape'), 'must send CDP Escape when Start is occluded');
  assert.equal(startReads1, 2, 'must re-read Start coordinates after dismissing overlays');
  assert.deepEqual(clicks1[0], { x: 95, y: 705 }, 'must click recovered Start coordinates');
  assert.equal(res1.ok, false);
  assert.match(String((res1 as any).error), /selector de archivo/i);

  // Case 2: Start REMAINS occluded even after closeOverlays() + Escape -> MUST fail closed with 0 clicks!
  let startReads2 = 0;
  const clicks2: Array<{ x: number; y: number }> = [];
  const drv2: any = Object.create(FlowCdpDriver.prototype);
  drv2.sessionId = 'sess-occ2';
  drv2.sleep = async () => {};
  drv2.closeOverlays = async () => {};
  drv2.nativeClickPoint = async (x: number, y: number) => { clicks2.push({ x, y }); };
  drv2.cdp = { on: () => () => {}, send: async () => ({}) };
  drv2.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      startReads2 += 1;
      return { ok: false, occluded: true, hitIsBackdrop: false, error: 'El control Start en Flow está cubierto por otra capa (div.modal): se detiene sin adjuntar.' };
    }
    if (expr.includes('cdk-overlay-backdrop')) return false;
    return undefined;
  };
  const res2 = await drv2.attachApprovedOpeningImageDirect(img);
  assert.equal(startReads2, 2, 'must re-check once after Escape');
  assert.equal(clicks2.length, 0, 'must NEVER click Start if it remains occluded');
  assert.equal(res2.ok, false);
  assert.match(String((res2 as any).error), /cubierto por otra capa/i);

  // Case 3 (Skeptic R2/R3 #1/#2): Start is off-viewport (elementFromPoint === null -> offViewport:true, occluded:false)
  // EVEN when a foreign visible .cdk-overlay-backdrop exists -> MUST re-measure once with 0 closeOverlays, 0 backdrop clicks, 0 Escape, 0 Start clicks!
  let startReads3 = 0;
  let closeCalls3 = 0;
  let backdropEvalCalls3 = 0;
  const keys3: string[] = [];
  const clicks3: Array<{ x: number; y: number }> = [];
  const drv3: any = Object.create(FlowCdpDriver.prototype);
  drv3.sessionId = 'sess-offvp';
  drv3.sleep = async () => {};
  drv3.closeOverlays = async () => { closeCalls3 += 1; };
  drv3.nativeClickPoint = async (x: number, y: number) => { clicks3.push({ x, y }); };
  drv3.cdp = {
    on: () => () => {},
    send: async (method: string, params: any) => {
      if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') keys3.push(String(params.key || ''));
      return {};
    },
  };
  drv3.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      startReads3 += 1;
      return { ok: false, offViewport: true, occluded: false, error: 'El control Start en Flow quedó fuera del área visible (fuera-viewport): se detiene sin adjuntar.' };
    }
    if (expr.includes('cdk-overlay-backdrop')) {
      backdropEvalCalls3 += 1;
      return true;
    }
    return undefined;
  };
  const res3 = await drv3.attachApprovedOpeningImageDirect(img);
  assert.equal(startReads3, 2, 'off-viewport Start must re-measure once after scrollIntoView');
  assert.equal(backdropEvalCalls3, 0, 'off-viewport Start MUST NEVER query or click any foreign backdrop');
  assert.equal(closeCalls3, 0, 'off-viewport Start MUST NEVER call closeOverlays()');
  assert.equal(keys3.length, 0, 'off-viewport Start MUST NEVER send Escape');
  assert.equal(clicks3.length, 0, 'off-viewport Start MUST NEVER be clicked');
  assert.equal(res3.ok, false);
  assert.match(String((res3 as any).error), /fuera-viewport/i);

  // Case 4 (Skeptic R3 #2): Two visible .cdk-overlay-backdrop elements exist (foreign + covering Start at (95, 705)).
  // Execute the real backdrop-click eval expression against a mock DOM and verify ONLY the covering backdrop is clicked!
  let clickedBackdropIds: string[] = [];
  let startReads4 = 0;
  const drv4: any = Object.create(FlowCdpDriver.prototype);
  drv4.sessionId = 'sess-two-bd';
  drv4.sleep = async () => {};
  drv4.closeOverlays = async () => {};
  drv4.nativeClickPoint = async () => {};
  drv4.cdp = { on: () => () => {}, send: async () => ({}) };
  const bdForeign = {
    id: 'bd-foreign',
    matches: (sel: string) => sel === '.cdk-overlay-backdrop',
    click: () => { clickedBackdropIds.push('bd-foreign'); },
  };
  const bdCovering = {
    id: 'bd-covering',
    matches: (sel: string) => sel === '.cdk-overlay-backdrop',
    click: () => { clickedBackdropIds.push('bd-covering'); },
  };
  drv4.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      startReads4 += 1;
      return startReads4 === 1
        ? { ok: false, occluded: true, hitIsBackdrop: true, x: 95, y: 705, error: 'cubierto' }
        : { ok: false, occluded: true, hitIsBackdrop: false, error: 'El control Start en Flow está cubierto por otra capa (div.modal): se detiene sin adjuntar.' };
    }
    if (expr.includes('elementFromPoint(95, 705)') && expr.includes('cdk-overlay-backdrop')) {
      const mockDocument = {
        querySelector: () => bdForeign,
        querySelectorAll: () => [bdForeign, bdCovering],
        elementFromPoint: (x: number, y: number) => (x === 95 && y === 705 ? bdCovering : bdForeign),
      };
      const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return fn(mockDocument, mockGetComputedStyle);
    }
    return undefined;
  };
  await drv4.attachApprovedOpeningImageDirect(img);
  assert.deepEqual(clickedBackdropIds, ['bd-covering'], 'ONLY the exact .cdk-overlay-backdrop returned by elementFromPoint(x, y) may be clicked, never a foreign backdrop');
});

test('ensureDeepThinkingOn skips unrelated settings_2 button when Flow is in Direct mode (Settings trigger visible)', async () => {
  const clicks: Array<{ x: number; y: number }> = [];
  const logs: string[] = [];
  const drv: any = Object.create(FlowCdpDriver.prototype);
  drv.sleep = async () => {};
  drv.logLine = (msg: string) => logs.push(msg);
  drv.nativeClickPoint = async (x: number, y: number) => { clicks.push({ x, y }); };
  drv.closeOverlays = async () => {};
  drv.evalJson = async (expr: string) => {
    if (expr.includes('directSettingsVisible')) {
      const mkBtn = (text: string, ariaLabel = '') => ({
        innerText: text,
        textContent: text,
        getAttribute: (k: string) => (k === 'aria-label' ? ariaLabel : null),
        getBoundingClientRect: () => ({ left: 100, top: 100, width: 40, height: 32 }),
      });
      const mockDocument = {
        querySelectorAll: () => [
          mkBtn('🍌 Nano Banana 3 crop_9_16 x1', 'Settings trigger'),
          mkBtn('settings_2', 'Workspace settings'),
        ],
      };
      const fn = new Function('document', `return ${expr};`);
      return fn(mockDocument);
    }
    return { found: false };
  };
  const res = await drv.ensureDeepThinkingOn();
  assert.equal(res.status, 'not_found');
  assert.equal(clicks.length, 0, 'must NEVER click settings_2 icon in Direct mode when Settings trigger is visible');
});

test('ensureDirectPromptMode recovers from stuck Nano Banana 3 via verified Flow slash menu and rejects drafts/foreign menus/unknown dialogs', async () => {
  const mkMockSlashDom = (opts: { initialText: string; onSlashMenu: 'flow_menu' | 'foreign_only' }) => {
    const execCalls: Array<{ cmd: string; val?: string }> = [];
    let foreignClicked = false;
    let animateClicked = false;
    let slashInserted = false;
    const tb: any = {
      isConnected: true,
      innerText: opts.initialText,
      textContent: opts.initialText,
      focus: () => {},
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 200, height: 40 }),
    };
    const stBtn: any = {
      isConnected: true,
      parentElement: null,
      getBoundingClientRect: () => ({ left: 10, top: 60, width: 120, height: 32 }),
    };
    const composerRoot: any = {
      parentElement: null,
      querySelectorAll: (sel: string) => {
        if (sel.includes('Settings trigger')) return [stBtn];
        if (sel.includes('Remove command')) return [];
        return [tb];
      },
      querySelector: () => tb,
    };
    stBtn.parentElement = composerRoot;
    const mkOpt = (text: string, onClick: () => void) => ({
      isConnected: true,
      innerText: text,
      textContent: text,
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attrs.set(k, v); },
      getAttribute(k: string) { return this.attrs.get(k) ?? null; },
      removeAttribute(k: string) { this.attrs.delete(k); },
      click: onClick,
      getBoundingClientRect: () => ({ left: 50, top: 50, width: 140, height: 30 }),
    });
    const foreignOpt = mkOpt('/animate foreign', () => { foreignClicked = true; });
    const foreignMenu: any = {
      isConnected: true,
      innerText: '/animate foreign',
      textContent: '/animate foreign',
      querySelectorAll: () => [foreignOpt],
      getBoundingClientRect: () => ({ left: 50, top: 50, width: 160, height: 60 }),
    };
    const imgOpt = mkOpt('image /image Generate an image', () => {});
    let animateClickCount = 0;
    const animOpt = mkOpt('motion_blur /animate Animate a frame', () => { animateClicked = true; animateClickCount += 1; });
    // Nested menu (.cdk-overlay-pane > [role="listbox"]) sharing the exact same DOM options (Skeptic R3 #1)
    const flowListbox: any = {
      isConnected: true,
      innerText: '/image Generate an image /animate Animate a frame',
      textContent: '/image Generate an image /animate Animate a frame',
      querySelectorAll: () => [imgOpt, animOpt],
      getBoundingClientRect: () => ({ left: 50, top: 50, width: 220, height: 100 }),
    };
    const flowMenu: any = {
      isConnected: true,
      innerText: 'Direct generation · skips agent /image Generate an image /animate Animate a frame',
      textContent: 'Direct generation · skips agent /image Generate an image /animate Animate a frame',
      querySelectorAll: () => [imgOpt, animOpt],
      getBoundingClientRect: () => ({ left: 50, top: 50, width: 220, height: 120 }),
    };
    const mockDocument: any = {
      querySelector: (sel: string) => (sel.includes('Settings trigger') ? stBtn : null),
      querySelectorAll: (sel: string) => {
        if (sel.includes('data-hm-pre-slash')) return [foreignOpt];
        if (sel.includes('.cdk-overlay-pane')) {
          if (!slashInserted) return [foreignMenu];
          return opts.onSlashMenu === 'flow_menu' ? [foreignMenu, flowMenu, flowListbox] : [foreignMenu];
        }
        if (sel.includes('role="option"')) {
          if (!slashInserted) return [foreignOpt];
          return opts.onSlashMenu === 'flow_menu' ? [foreignOpt, imgOpt, animOpt] : [foreignOpt];
        }
        return [];
      },
      execCommand: (cmd: string, _ui?: boolean, val?: string) => {
        execCalls.push({ cmd, val });
        if (cmd === 'insertText' && val === '/') {
          slashInserted = true;
          tb.innerText = '/';
          tb.textContent = '/';
        } else if (cmd === 'delete') {
          tb.innerText = '';
          tb.textContent = '';
        }
        return true;
      },
    };
    const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    return {
      mockDocument,
      mockGetComputedStyle,
      getState: () => ({ execCalls, foreignClicked, animateClicked, animateClickCount, finalTbText: tb.innerText }),
    };
  };

  // Case A: Empty textbox -> executes REAL slash script -> verifies Flow slash menu (ignores foreign menu) -> clicks /animate -> switches Nano Banana 3 to Video + Lower Priority + 9:16 + x1 + Frames
  let cdpPass = 0;
  let escapeCountA = 0;
  const domA = mkMockSlashDom({ initialText: '', onSlashMenu: 'flow_menu' });
  const drvA: any = Object.create(FlowCdpDriver.prototype);
  drvA.sessionId = 'sess-slash-ok';
  drvA.sleep = async () => {};
  drvA.nativeClickPoint = async () => {};
  drvA.cdp = {
    send: async (method: string, params?: any) => {
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Escape' && params?.type === 'keyDown') escapeCountA += 1;
      return {};
    },
  };
  drvA.evalJson = async (expr: string) => {
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('stNow') && expr.includes('return visible(stNow)')) return true;
    if (expr.includes('hm_pre_direct_')) {
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: true, lowerSelected: false, finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1' };
    }
    if (expr.includes('occludedByBackdrop')) {
      cdpPass += 1;
      return cdpPass === 1
        ? { hasSettings: true, open: false, occludedByBackdrop: true }
        : { hasSettings: true, open: true, occludedByBackdrop: false, pt: { x: 200, y: 600 } };
    }
    if (expr.includes('Settings trigger') && expr.includes('pt: centerOf(stBtn) || undefined')) {
      return { hasSettings: true, open: true, pt: { x: 200, y: 600 } };
    }
    const switched = domA.getState().animateClicked;
    if (expr.includes('allowedModeLabelsJson') || expr.includes('stripIcon(raw)')) {
      return switched ? { found: true, selected: true, pt: { x: 210, y: 500 } } : { found: false, selected: false };
    }
    if (expr.includes("stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames'")) {
      return switched ? { found: true, selected: true, pt: { x: 220, y: 520 } } : { found: false, selected: false };
    }
    if (expr.includes('wantedAr')) return {};
    if (expr.includes('countControls')) {
      return { found: true, countControls: 4, selected: true, pt: { x: 230, y: 540 }, stTxt: switched ? 'Veo 3.1 - Lite [Lower Priority] crop_9_16 x1' : '🍌 Nano Banana 3 crop_9_16 x1' };
    }
    if (expr.includes('composerHasStartFrameChip')) {
      return switched
        ? { finalStTxt: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 x1', composerHasStartFrameChip: true }
        : { finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
    }
    if (expr.includes('Select model family') && expr.includes('modelBtnPt')) {
      return switched ? { already: true } : { already: false };
    }
    if (expr.includes('activePanes().length > 0') && !expr.includes('cdk-overlay-backdrop')) return false;
    if (expr.includes('hm_pre_slash_')) {
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return await fn(domA.mockDocument, domA.mockGetComputedStyle);
    }
    return false;
  };
  const okRes = await drvA.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/p1',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  // Assert outside evalJson/.catch (Skeptic R2 #3 + R3 #1 nested menu single click)
  assert.equal(domA.getState().animateClicked, true, 'must click /animate inside nested verified Flow slash menu');
  assert.equal(domA.getState().animateClickCount, 1, 'nested .cdk-overlay-pane > [role="listbox"] must click /animate strictly ONCE');
  assert.equal(domA.getState().foreignClicked, false, 'must NEVER click foreign /animate menu option');
  assert.ok(escapeCountA >= 1, 'must dismiss backdrop when occludedByBackdrop is true without unknown dialog');
  assert.equal(okRes.ok, true, 'must succeed once Video + Lower Priority + 9:16 + x1 + Frames are confirmed');
  assert.equal(okRes.lowerPrioritySelected, true);

  // Case B (Skeptic R1 #1 + R2 #3): Non-empty draft aborts immediately with 0 execCommand calls and 0 Escape when not occluded
  let escapeBeforeSettingsB = 0;
  let openedSettingsB = false;
  const domB = mkMockSlashDom({ initialText: 'existing user draft', onSlashMenu: 'flow_menu' });
  const drvB: any = Object.create(FlowCdpDriver.prototype);
  drvB.sessionId = 'sess-draft';
  drvB.sleep = async () => {};
  drvB.nativeClickPoint = async () => { openedSettingsB = true; };
  drvB.cdp = {
    send: async (method: string, params?: any) => {
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Escape' && params?.type === 'keyDown' && !openedSettingsB) {
        escapeBeforeSettingsB += 1;
      }
      return {};
    },
  };
  drvB.evalJson = async (expr: string) => {
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('stNow') && expr.includes('return visible(stNow)')) return true;
    if (expr.includes('hm_pre_direct_')) {
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: true, lowerSelected: false, finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1' };
    }
    if (expr.includes('occludedByBackdrop')) {
      return { hasSettings: true, open: false, occludedByBackdrop: false, pt: { x: 200, y: 600 } };
    }
    if (expr.includes('composerHasStartFrameChip')) {
      return { finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
    }
    if (expr.includes('hm_pre_slash_')) {
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return await fn(domB.mockDocument, domB.mockGetComputedStyle);
    }
    return false;
  };
  const draftRes = await drvB.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/p1',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(escapeBeforeSettingsB, 0, 'must NEVER send Escape when occludedByBackdrop is false');
  assert.equal(domB.getState().execCalls.length, 0, 'non-empty draft MUST abort before execCommand');
  assert.equal(domB.getState().finalTbText, 'existing user draft', 'non-empty draft MUST remain untouched');
  assert.equal(draftRes.ok, false);

  // Case C (Skeptic R2 #1 + #3): Empty textbox + ONLY foreign menu ("/animate foreign") -> never clicks foreign option, cleans up "/", fails closed
  const domC = mkMockSlashDom({ initialText: '', onSlashMenu: 'foreign_only' });
  const drvC: any = Object.create(FlowCdpDriver.prototype);
  drvC.sessionId = 'sess-foreign-only';
  drvC.sleep = async () => {};
  drvC.nativeClickPoint = async () => {};
  drvC.cdp = { send: async () => ({}) };
  drvC.evalJson = async (expr: string) => {
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('stNow') && expr.includes('return visible(stNow)')) return true;
    if (expr.includes('hm_pre_direct_')) {
      return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: true, lowerSelected: false, finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1' };
    }
    if (expr.includes('occludedByBackdrop')) {
      return { hasSettings: true, open: true, occludedByBackdrop: false, pt: { x: 200, y: 600 } };
    }
    if (expr.includes('composerHasStartFrameChip')) {
      return { finalStTxt: '🍌 Nano Banana 3 crop_9_16 x1', composerHasStartFrameChip: false };
    }
    if (expr.includes('hm_pre_slash_')) {
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return await fn(domC.mockDocument, domC.mockGetComputedStyle);
    }
    return false;
  };
  const foreignRes = await drvC.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/p1',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(domC.getState().foreignClicked, false, 'empty textbox MUST NEVER click foreign /animate menu');
  assert.equal(domC.getState().finalTbText, '', 'must clean up the "/" it inserted when no verified Flow slash menu appeared');
  assert.equal(foreignRes.ok, false);
  assert.match(String(foreignRes.reason || ''), /Lower Priority/i);

  // Case D (Skeptic R3 #2 + R4 #1/#2): Real visible [role="dialog"] covering Settings trigger -> executes REAL attempt 1 (`hm_pre_direct_`) script, sends 0 clicks, 0 Escape, skips attempt 2 & slash fallback, and fails closed
  let totalEscapesD = 0;
  let totalClicksD = 0;
  let slashInvokedD = false;
  let attempt2InvokedD = false;
  const drvD: any = Object.create(FlowCdpDriver.prototype);
  drvD.sessionId = 'sess-unknown-dialog';
  drvD.sleep = async () => {};
  drvD.nativeClickPoint = async () => { totalClicksD += 1; };
  drvD.cdp = {
    send: async (method: string, params?: any) => {
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Escape') totalEscapesD += 1;
      return {};
    },
  };
  drvD.evalJson = async (expr: string) => {
    if (expr.includes('location.href')) return 'https://flow.google.com/project/p1';
    if (expr.includes('hasAgent')) return false;
    if (expr.includes('stNow') && expr.includes('return visible(stNow)')) return true;
    if (expr.includes('hm_pre_direct_')) {
      const stBtn: any = {
        isConnected: true,
        click: () => { totalClicksD += 1; },
        dispatchEvent: () => { totalClicksD += 1; },
        getBoundingClientRect: () => ({ left: 10, top: 60, width: 120, height: 32 }),
      };
      const unknownDialog: any = {
        isConnected: true,
        innerText: 'Confirm delete project?',
        textContent: 'Confirm delete project?',
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 100, top: 100, width: 320, height: 180 }),
      };
      const mockDocument: any = {
        querySelector: (sel: string) => (sel.includes('Settings trigger') ? stBtn : null),
        querySelectorAll: (sel: string) => (sel.includes('[role="dialog"]') ? [unknownDialog] : []),
        dispatchEvent: () => { totalEscapesD += 1; },
      };
      const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return await fn(mockDocument, mockGetComputedStyle);
    }
    if (expr.includes('occludedByBackdrop')) {
      attempt2InvokedD = true;
      return { hasSettings: true, open: false, occludedByBackdrop: false, hasUnknownDialog: true };
    }
    if (expr.includes('hm_pre_slash_')) {
      slashInvokedD = true;
      return false;
    }
    return false;
  };
  const dialogRes = await drvD.ensureDirectPromptMode({
    projectUrl: 'https://flow.google.com/project/p1',
    mode: 'video',
    preferLowerPriority: true,
    aspectRatio: '9:16',
  });
  assert.equal(totalClicksD, 0, 'unknown [role="dialog"] MUST result in ZERO clicks in attempt 1 or 2');
  assert.equal(totalEscapesD, 0, 'unknown [role="dialog"] MUST result in ZERO Escape presses across the entire ensureDirectPromptMode call');
  assert.equal(attempt2InvokedD, false, 'attempt 1 detecting unknown dialog MUST abort before attempt 2');
  assert.equal(slashInvokedD, false, 'unknown [role="dialog"] MUST also skip the slash-command fallback');
  assert.equal(dialogRes.ok, false);
});

test('attachApprovedOpeningImageDirect closes pre-opened "Select a frame image" picker via its scoped close button (never unknown dialogs)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-picker-close-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, 'Escena_08_Imagen.jpg');
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  // Case 1: Pre-opened "Select a frame image" picker -> clicks its scoped close button at (815, 115), unblocking Start
  let pickerClosed = false;
  const nativeClicks: Array<{ x: number; y: number }> = [];
  const drv1: any = Object.create(FlowCdpDriver.prototype);
  drv1.sessionId = 'sess-picker-close';
  drv1.sleep = async () => {};
  drv1.closeOverlays = async () => {};
  drv1.cdp = { on: () => () => {}, send: async () => ({}) };
  drv1.nativeClickPoint = async (x: number, y: number) => {
    nativeClicks.push({ x, y });
    if (x === 815 && y === 115) pickerClosed = true;
  };
  drv1.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      return pickerClosed
        ? { ok: true, x: 100, y: 700 }
        : { ok: false, occluded: true, hitIsBackdrop: true, x: 100, y: 700, error: 'cubierto por Select a frame image' };
    }
    if (expr.includes('select\\s+a\\s+frame\\s+image')) {
      const closeBtn: any = {
        isConnected: true,
        disabled: false,
        innerText: 'close',
        textContent: 'close',
        getAttribute: (k: string) => (k === 'aria-label' ? 'Close' : null),
        getBoundingClientRect: () => ({ left: 800, top: 100, width: 30, height: 30 }),
      };
      const pickerPane: any = {
        isConnected: true,
        innerText: 'Select a frame image close Dec 31 - 11:01 Images Uploads Upload media',
        textContent: 'Select a frame image close Dec 31 - 11:01 Images Uploads Upload media',
        querySelectorAll: () => [closeBtn],
        getBoundingClientRect: () => ({ left: 200, top: 80, width: 640, height: 500 }),
      };
      const mockDocument: any = {
        querySelectorAll: (sel: string) => (sel.includes('cdk-overlay-pane') ? [pickerPane] : [pickerPane]),
        elementFromPoint: (x: number, y: number) => (x === 815 && y === 115 ? closeBtn : null),
      };
      const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return fn(mockDocument, mockGetComputedStyle);
    }
    return undefined;
  };
  // Will stop cleanly after clicking Start (no real file chooser in mock), but MUST have closed picker at (815, 115) AND clicked Start at (100, 700)!
  await drv1.attachApprovedOpeningImageDirect(img);
  assert.equal(pickerClosed, true, 'must close pre-opened Select a frame image picker via its own close button');
  assert.deepEqual(nativeClicks[0], { x: 815, y: 115 }, 'first native click must target the scoped close button of Select a frame image');
  assert.ok(nativeClicks.some((c) => c.x === 100 && c.y === 700), 'must proceed to click Start once picker is closed');

  // Case 2 (Skeptic R1 #1/#3): Unknown [role="dialog"] ("Confirm delete project?") -> 0 clicks, 0 Escape, 0 closeOverlays, fails closed!
  const runNegativeCase = async (mockDoc: any, opts?: { allowCloseClick?: boolean }) => {
    const clicks: Array<{ x: number; y: number }> = [];
    let escapes = 0;
    let closeOv = 0;
    const drv: any = Object.create(FlowCdpDriver.prototype);
    drv.sessionId = 'sess-neg';
    drv.sleep = async () => {};
    drv.closeOverlays = async () => { closeOv += 1; };
    drv.cdp = {
      on: () => () => {},
      send: async (method: string, params?: any) => {
        if (method === 'Input.dispatchKeyEvent' && params?.key === 'Escape') escapes += 1;
        return {};
      },
    };
    drv.nativeClickPoint = async (x: number, y: number) => { clicks.push({ x, y }); };
    drv.evalJson = async (expr: string) => {
      if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
      if (expr.includes('startChips')) {
        return { ok: false, occluded: true, hitIsBackdrop: true, x: 100, y: 700, error: 'cubierto' };
      }
      if (expr.includes('select\\s+a\\s+frame\\s+image')) {
        const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
        const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
        return fn(mockDoc, mockGetComputedStyle);
      }
      return undefined;
    };
    const res = await drv.attachApprovedOpeningImageDirect(img);
    assert.equal(res.ok, false);
    assert.equal(escapes, 0, 'MUST NOT send Escape');
    assert.equal(closeOv, 0, 'MUST NOT call closeOverlays');
    if (!opts?.allowCloseClick) {
      assert.equal(clicks.length, 0, 'MUST NOT perform any click');
    } else {
      assert.equal(clicks.length, 1, 'should only click the picker close button once and stop when picker stays open');
    }
  };

  const unknownDialog: any = {
    isConnected: true,
    innerText: 'Confirm delete project?',
    textContent: 'Confirm delete project?',
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 200, top: 80, width: 400, height: 220 }),
  };
  await runNegativeCase({
    querySelectorAll: () => [unknownDialog],
    elementFromPoint: () => unknownDialog,
  });

  // Case 3 (Skeptic R1 #2/#3): Two simultaneous distinct pickers -> 0 clicks, 0 Escape, fails closed!
  const mkPicker = (left: number) => {
    const btn: any = {
      isConnected: true,
      disabled: false,
      innerText: 'close',
      textContent: 'close',
      getAttribute: () => 'Close',
      getBoundingClientRect: () => ({ left: left + 300, top: 100, width: 30, height: 30 }),
    };
    return {
      isConnected: true,
      innerText: 'Select a frame image close Upload media',
      textContent: 'Select a frame image close Upload media',
      querySelectorAll: () => [btn],
      getBoundingClientRect: () => ({ left, top: 80, width: 400, height: 300 }),
      btn,
    };
  };
  const p1 = mkPicker(100);
  const p2 = mkPicker(520);
  await runNegativeCase({
    querySelectorAll: () => [p1, p2],
    elementFromPoint: () => p1.btn,
  });

  // Case 4 (Skeptic R1 #1/#3): Picker close button clicked, but picker stays open -> stops immediately with 0 Escape & 0 closeOverlays!
  await runNegativeCase(
    {
      querySelectorAll: () => [p1],
      elementFromPoint: () => p1.btn,
    },
    { allowCloseClick: true }
  );
});

test('attachApprovedOpeningImageDirect recognizes centered "Select a frame image" modal >420px from Start and clicks Upload media without re-clicking Start', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-centered-modal-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, 'Escena_08_Imagen.jpg');
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const clicks: Array<{ x: number; y: number }> = [];
  let startClickCount = 0;
  const drv: any = Object.create(FlowCdpDriver.prototype);
  drv.sessionId = 'sess-centered-modal';
  drv.sleep = async () => {};
  drv.closeOverlays = async () => {};
  drv.cdp = { on: () => () => {}, send: async () => ({}) };
  drv.nativeClickPoint = async (x: number, y: number) => {
    clicks.push({ x, y });
    if (x === 100 && y === 900) startClickCount += 1;
  };
  drv.evalJson = async (expr: string) => {
    if (expr.includes('querySelectorAll(\'img[src]\')')) return [];
    if (expr.includes('startChips')) {
      return { ok: true, x: 100, y: 900 };
    }
    if (expr.includes('isSelectFrameModal')) {
      const uploadBtn: any = {
        isConnected: true,
        disabled: false,
        innerText: 'upload Upload media',
        textContent: 'upload Upload media',
        getAttribute: (k: string) => (k === 'aria-label' ? 'Upload media' : null),
        getBoundingClientRect: () => ({ x: 500, y: 200, left: 500, top: 200, right: 620, bottom: 236, width: 120, height: 36 }),
        contains: () => false,
      };
      // Centered modal at y=100..400, >500px above Start at (100, 900)!
      const modalPane: any = {
        id: '',
        isConnected: true,
        innerText: 'Select a frame image close Dec 31 - 11:01 image Images drive_folder_upload Uploads upload Upload media search Recent',
        textContent: 'Select a frame image close Dec 31 - 11:01 image Images drive_folder_upload Uploads upload Upload media search Recent',
        matches: (sel: string) => sel.includes('.cdk-overlay-pane'),
        getAttribute: () => null,
        querySelector: (sel: string) => (sel.includes('Upload media') ? uploadBtn : null),
        querySelectorAll: (sel: string) => (sel === 'button' ? [uploadBtn] : []),
        getBoundingClientRect: () => ({ left: 300, top: 100, right: 900, bottom: 400, width: 600, height: 300 }),
        contains: () => false,
      };
      const mockDocument: any = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel.includes('.cdk-overlay-pane') ? [modalPane] : []),
        elementFromPoint: (x: number, y: number) => (x === 560 && y === 218 ? uploadBtn : null),
      };
      const mockGetComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
      const fn = new Function('document', 'getComputedStyle', `return ${expr};`);
      return fn(mockDocument, mockGetComputedStyle);
    }
    return undefined;
  };
  await drv.attachApprovedOpeningImageDirect(img);
  assert.equal(startClickCount, 1, 'must click Start strictly ONCE (never retry Start when centered modal opened)');
  assert.ok(clicks.some((c) => c.x === 560 && c.y === 218), 'must click Upload media inside centered Select a frame image modal');
});

test('Skeptic R1: snapshotDirectGalleryKeys enforces >=2.5s min settle (catches 7 tiles arriving at 2s) and fails closed if still loading at budget end', async () => {
  const drv: any = Object.create(FlowCdpDriver.prototype);
  drv.sleep = async () => {};
  const sevenTiles = Array.from({ length: 7 }, (_, i) => ({ key: `k${i + 1}`, ready: true }));
  // Rounds 0..4 (0..1800ms): empty gallery; Round 5 (~2250ms): 7 existing tiles appear; Rounds 6..7: stable ready!
  let idx = 0;
  drv.readDirectGalleryTiles = async () => {
    const r = idx++;
    return { tiles: r < 5 ? [] : sevenTiles };
  };
  const res = await drv.snapshotDirectGalleryKeys('https://flow.google.com/project/p1');
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.keys.length, 7, 'MUST wait past 2s and capture all 7 late-hydrating tiles');
  }

  // Case 2: gallery still has unready tiles when maxRounds expires -> MUST fail closed (never ok: true)!
  let loadingCalls = 0;
  drv.readDirectGalleryTiles = async () => {
    loadingCalls += 1;
    return { tiles: [{ key: `pending-${loadingCalls}`, ready: false }] };
  };
  const unsettled = await drv.snapshotDirectGalleryKeys('https://flow.google.com/project/p1', { maxRounds: 8 });
  assert.equal(unsettled.ok, false, 'MUST fail closed when gallery never settles before budget expires');

  // Case 3: fail closed on read error
  drv.readDirectGalleryTiles = async () => ({ error: 'CDP disconnected' });
  const errRes = await drv.snapshotDirectGalleryKeys('https://flow.google.com/project/p1');
  assert.equal(errRes.ok, false);
});

test('Skeptic R1: pickUniqueNewDirectGalleryItem selects strictly 1 top-row new video alongside stray images, and rejects bottom lazy videos or 2+ videos', async () => {
  const { pickUniqueNewDirectGalleryItem } = await import('../server/flowCdpDriver');
  const before = new Set(['old-1']);
  // 0) When expecting video and ONLY stray image tiles have appeared so far -> MUST keep waiting (never abort at 6s before video arrives)!
  const onlyStrayImgs = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old', kind: 'video', ready: true, topY: 132 },
      { key: 'stray-img-1', label: 'stray1', kind: 'image', ready: true, topY: 132 },
    ],
    'video'
  );
  assert.equal(onlyStrayImgs.status, 'waiting', 'stray image arriving before new video MUST keep waiting');

  // 1) 1 top-row new video (topY=132) + 2 stray image tiles -> picks the unique top-row video!
  const okVid = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old', kind: 'video', ready: true, topY: 132 },
      { key: 'new-vid-1', label: 'Pen taps', kind: 'video', ready: true, topY: 132 },
      { key: 'stray-img-1', label: 'stray1', kind: 'image', ready: true, topY: 132 },
      { key: 'stray-img-2', label: 'stray2', kind: 'image', ready: true, topY: 1227 },
    ],
    'video'
  );
  assert.equal(okVid.status, 'ok');
  if (okVid.status === 'ok') assert.equal(okVid.item.key, 'new-vid-1');

  // 2) Lower-row lazy-hydrated old video (topY=1227) is ignored completely -> stays waiting (NEVER picked as video AND NEVER breaks image generation)!
  const bottomLazyVid = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old-top', kind: 'video', ready: true, topY: 132 },
      { key: 'lazy-old-vid', label: 'Old scene', kind: 'video', ready: true, topY: 1227 },
      { key: 'stray-img-1', label: 'stray1', kind: 'image', ready: true, topY: 1227 },
    ],
    'video'
  );
  assert.equal(bottomLazyVid.status, 'waiting', 'lower-row lazy cards MUST be ignored and keep waiting (never picked)');

  // 2b) Expecting image while a lower-row old video shifts in at y=1227 -> ignores lower row and picks top-row new image (or waits if not yet ready)!
  const imgWithBottomVideo = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old-top', kind: 'video', ready: true, topY: 132 },
      { key: 'new-img-top', label: 'Scene 16', kind: 'image', ready: true, topY: 132 },
      { key: 'lazy-old-vid', label: 'Old scene', kind: 'video', ready: true, topY: 1227 },
    ],
    'image'
  );
  assert.equal(imgWithBottomVideo.status, 'ok');
  if (imgWithBottomVideo.status === 'ok') assert.equal(imgWithBottomVideo.item.key, 'new-img-top');

  // 2c) Wrong-kind video appearing in the TOP ROW (topY=132) when expecting image -> MUST still fail closed as ambiguous!
  const topRowWrongKind = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old-top', kind: 'video', ready: true, topY: 132 },
      { key: 'wrong-top-vid', label: 'Oops video', kind: 'video', ready: true, topY: 132 },
    ],
    'image'
  );
  assert.equal(topRowWrongKind.status, 'ambiguous', 'wrong-kind video in top row when expecting image MUST fail closed');

  // 2d) Skeptic R1 #2: candidate missing topY alongside positioned tiles (topY=132) MUST be ignored (0 downloads)!
  const unpositionedVid = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old-top', kind: 'video', ready: true, topY: 132 },
      { key: 'no-pos-vid', label: 'Unknown pos', kind: 'video', ready: true },
    ],
    'video'
  );
  assert.equal(unpositionedVid.status, 'waiting', 'unpositioned candidate alongside positioned gallery MUST NEVER be picked');

  // 3) 2 new videos -> MUST fail closed as ambiguous!
  const twoVids = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old', kind: 'video', ready: true, topY: 132 },
      { key: 'new-vid-1', label: 'v1', kind: 'video', ready: true, topY: 132 },
      { key: 'new-vid-2', label: 'v2', kind: 'video', ready: true, topY: 132 },
    ],
    'video'
  );
  assert.equal(twoVids.status, 'ambiguous');

  // 4) 2 new images when expecting image -> MUST still fail closed as ambiguous!
  const twoImgs = pickUniqueNewDirectGalleryItem(
    before,
    [
      { key: 'old-1', label: 'old', kind: 'video', ready: true, topY: 132 },
      { key: 'new-img-1', label: 'i1', kind: 'image', ready: true, topY: 132 },
      { key: 'new-img-2', label: 'i2', kind: 'image', ready: true, topY: 132 },
    ],
    'image'
  );
  assert.equal(twoImgs.status, 'ambiguous');
});
