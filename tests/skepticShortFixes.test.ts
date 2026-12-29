// Dedicated tests for Skeptic findings A–G (round 1 + round 2) and anyway override audit on claude/revisiones-cortos.
// Run: npx tsx --test tests/skepticShortFixes.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FlowCdpDriver,
  isOverlayAnchoredNear,
  shouldOpenFlowSettingsPopup,
  verifyFlowZeroCreditsSnapshot,
} from '../server/flowCdpDriver';
import { createFlowLaneController } from '../server/flowLaneLock';
import {
  GEMINI_PROD_REVIEW_STAGE,
  readSceneFileState,
  registerGeminiProductionRoutes,
  sceneFileMark,
  shotPromptMark,
} from '../server/geminiProduction';
import { createShortReview, readShortResult, type ShortPiece } from '../server/shortReview';
import { fileContentSha256 } from '../server/shortChecks';

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'huellas-skeptic-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const ffmpeg = path.join(base, 'ffmpeg.sh');
fs.writeFileSync(
  ffmpeg,
  '#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "  Duration: 00:00:08.00, start: 0" >&2\ncase "$last" in *.jpg) head -c 30000 /dev/zero > "$last";; esac\nexit 0\n',
  { mode: 0o755 }
);
const film = (fillByte: number, size = 200_000) =>
  Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(size, fillByte)]);
const photoBuf = (fillByte: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30_000, fillByte)]);
const photoUrl = (fillByte: number) => `data:image/jpeg;base64,${photoBuf(fillByte).toString('base64')}`;
const says = (mark: string, cause = 'ninguna') =>
  `Objetos: iguales\nPersonas: ninguna\nRESUMEN: Se ve ${mark}.\nVEREDICTO: ${mark}\nCAUSA: ${cause}`;

type Answer = { text?: string; dataUrl?: string; error?: string; rateLimited?: boolean } | null;
function makeProdHarness(
  name: string,
  reply: (cmd: any, nth: number, ctx: { outDir: string; stateFile: string; setCancel: () => void }) => Answer | undefined,
  extraDeps: Record<string, any> = {}
) {
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const orders: any[] = [];
  const dataDir = path.join(base, name, 'datos');
  const outDir = path.join(base, name, 'Viral_Escenas_1');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const stateFile = path.join(base, name, 'estado.json');
  let cancelled = false;
  let films = 0;

  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir,
      port: 1,
      readDocumentaries: () => [{ id: 'doc-x', clips: [] }],
      resolveDocFolder: () => base,
      enqueueGeminiOrder: (cmd: any) => {
        orders.push(cmd);
        const nth = orders.filter((o) => o.prodKind === cmd.prodKind).length;
        setTimeout(() => {
          const isReview = cmd.prodKind === 'REVIEW';
          const a =
            reply(cmd, nth, { outDir, stateFile, setCancel: () => (cancelled = true) }) ??
            (isReview
              ? { text: says('✅') }
              : {
                  dataUrl:
                    cmd.prodKind === 'IMAGE'
                      ? photoUrl(nth)
                      : `data:video/mp4;base64,${film(++films).toString('base64')}`,
                });
          if (isReview) {
            api.handleRemoteResult({
              stageNumber: GEMINI_PROD_REVIEW_STAGE,
              remoteCommandId: cmd.commandId,
              text: a.text || '',
              ...a,
            });
          } else {
            const res: any = { status: () => res, json: () => res };
            routes.get('POST /api/gemini-prod/order-result')(
              { body: { commandId: cmd.commandId, ok: Boolean(a.dataUrl), ...a }, query: {}, headers: {} },
              res
            );
          }
        }, 5);
      },
      dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0,
      ffmpegPath: () => ffmpeg,
      orderClaimedAt: () => 1,
      isLocalCaller: () => true,
      ...extraDeps,
    }
  );

  const run = (shots: any[], engine: 'FLOW' | 'GEMINI' | 'VIDS' = 'GEMINI') =>
    api.runPovShots({
      tid: `doc-x#${name}`,
      docId: 'doc-x',
      engine,
      own: { label: 'Viral', about: 'A storm at sea in 1622' },
      outDir,
      stateFile,
      refPrompt: '',
      person: '',
      shots: shots.map((s) => ({
        imagePrompt: `Image of scene ${s.n}: grey waves over a reef`,
        videoPrompt: 'The waves break slowly',
        seconds: 8,
        ...s,
      })),
      progress: () => {},
      cancelled: () => cancelled,
    }) as Promise<any>;

  const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {});
  return { api, orders, dataDir, outDir, stateFile, run, readState, setCancel: () => (cancelled = true) };
}

test('Skeptic A (R1+R2): verifyFlowZeroCreditsSnapshot reads ONLY button price and SELECTED mode', () => {
  // Hidden positive charge in aria-label
  const hiddenCharge = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate',
    buttonAriaLabel: 'Start generation · 24 credits',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.equal(hiddenCharge.ok, false);
  if (!hiddenCharge.ok) assert.equal(hiddenCharge.credits, 24);

  // "Balance: 0 credits" text on button must NOT spoof a 0-credit generation price
  const balanceSpoof = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate (Balance: 0 credits)',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.equal(balanceSpoof.ok, false);

  // Competing Omni Flash selected alongside Lower Priority -> ambiguous -> STOP
  const ambiguousMode = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate · 0 credits',
    buttonAriaLabel: 'Start generation (0 credits)',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority] | Omni Flash',
    requireLowerPriority: true,
  });
  assert.equal(ambiguousMode.ok, false);

  // Empty selectedModeText when Lower Priority is required -> STOP
  const missingMode = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate · 0 credits',
    buttonAriaLabel: 'Start generation (0 credits)',
    selectedModeText: '',
    requireLowerPriority: true,
  });
  assert.equal(missingMode.ok, false);

  // Skeptic R3 #1: separate cleaning of buttonText vs buttonAriaLabel — "Generate 24 credits" + "Used: 0 credits" MUST FAIL!
  const crossFieldSpoof = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate 24 credits',
    buttonAriaLabel: 'Used: 0 credits',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.equal(crossFieldSpoof.ok, false);
  if (!crossFieldSpoof.ok) assert.equal(crossFieldSpoof.credits, 24);

  // Skeptic R4 #1: EXACT button text with newline — prefix counter "Used: 0 credits" must be stripped BEFORE suffix labels!
  const multilineSpoof = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate 24 credits\nUsed: 0 credits',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Lower Priority',
    requireLowerPriority: true,
  });
  assert.equal(multilineSpoof.ok, false);
  if (!multilineSpoof.ok) assert.equal(multilineSpoof.credits, 24);

  // Same-line space version "Generate 24 credits Used: 0 credits" MUST also FAIL!
  const sameLineSpoof = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate 24 credits Used: 0 credits',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Lower Priority',
    requireLowerPriority: true,
  });
  assert.equal(sameLineSpoof.ok, false);
  if (!sameLineSpoof.ok) assert.equal(sameLineSpoof.credits, 24);

  // Explicit 0 credits on button + unambiguous Lower Priority selected mode -> PASS
  const valid = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate · 0 credits',
    buttonAriaLabel: 'Start generation (0 cr)',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    requireLowerPriority: true,
  });
  assert.deepEqual(valid, { ok: true, credits: 0 });
});

test('Skeptic Flow 0-cr v2: rejects Agent mode without visible price, accepts Direct Prompting tooltip/popup 0 cr, excludes editor DOM', () => {
  // 1. Agent mode without any visible 0-credit text MUST FAIL (both image and Lower Priority video)
  const agentVid = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: '',
    inAgentModeWithoutPrice: true,
    requireLowerPriority: true,
  });
  assert.equal(agentVid.ok, false);
  if (!agentVid.ok) assert.match(agentVid.reason, /modo Agent/i);

  const agentImg = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: '',
    inAgentModeWithoutPrice: true,
    requireLowerPriority: false,
  });
  assert.equal(agentImg.ok, false);
  if (!agentImg.ok) assert.match(agentImg.reason, /modo Agent/i);

  // 2. Direct Prompting /video with hover tooltip "Generating will use 0 credits" -> PASS
  assert.deepEqual(
    verifyFlowZeroCreditsSnapshot({
      buttonText: 'arrow_forward',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 6s x1',
      buttonTooltipText: 'Generating will use 0 credits',
      requireLowerPriority: true,
    }),
    { ok: true, credits: 0 }
  );

  // 3. Direct Prompting /video with Settings trigger popup -> PASS
  assert.deepEqual(
    verifyFlowZeroCreditsSnapshot({
      buttonText: 'arrow_forward',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 6s x1',
      settingsPopupText: 'crop_16_9 16:9 crop_9_16 9:16 Veo 3.1 - Lite [Lower Priority] arrow_drop_down 4s 6s 8s x1 x2 x3 x4 Generating will use 0 credits',
      requireLowerPriority: true,
    }),
    { ok: true, credits: 0 }
  );

  // 4. Direct Prompting /image with Nano Banana 3 and popup 0 cr -> PASS
  assert.deepEqual(
    verifyFlowZeroCreditsSnapshot({
      buttonText: 'arrow_forward',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Nano Banana 3 crop_9_16 x1',
      settingsPopupText: '9:16 arrow_drop_down Nano Banana 3 arrow_drop_down 1k 2k x1 x2 x3 x4 Generating will use 0 credits',
      requireLowerPriority: false,
    }),
    { ok: true, credits: 0 }
  );

  // 5. Reject positive credits in tooltip or popup
  const paidTip = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 6s x1',
    buttonTooltipText: 'Generating will use 20 credits',
    requireLowerPriority: true,
  });
  assert.equal(paidTip.ok, false);
  if (!paidTip.ok) assert.equal(paidTip.credits, 20);

  const paidPopup = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Omni 1.2 Flash crop_9_16 6s x1',
    settingsPopupText: 'Omni 1.2 Flash Generating will use 24 credits',
    requireLowerPriority: true,
  });
  assert.equal(paidPopup.ok, false);
  if (!paidPopup.ok) assert.equal(paidPopup.credits, 24);

  // 6. Reject Veo 3.1 - Lite WITHOUT [Lower Priority] even if popup says 0 credits
  const nonLower = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite crop_9_16 6s x1',
    settingsPopupText: 'Veo 3.1 - Lite Generating will use 0 credits',
    requireLowerPriority: true,
  });
  assert.equal(nonLower.ok, false);

  // 7. Reject ambiguous multi-amount between tooltip and popup
  const mixed = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority]',
    buttonTooltipText: 'Generating will use 0 credits',
    settingsPopupText: 'Generating will use 12 credits',
    requireLowerPriority: true,
  });
  assert.equal(mixed.ok, false);

  // 8. Reject "0 credits" when ONLY in selectedModeText (never a real price field)
  const modeOnly = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority] (0 credits)',
    requireLowerPriority: true,
  });
  assert.equal(modeOnly.ok, false);

  // 9. Skeptic R3 #2: unselected Fast/Omni alternatives in settingsPopupText must NOT falsely block Lower Priority
  const unselectedAltPopup = verifyFlowZeroCreditsSnapshot({
    buttonText: 'arrow_forward',
    buttonAriaLabel: 'Start generation',
    selectedModeText: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 6s x1',
    settingsPopupText: 'Veo 3.1 - Lite [Lower Priority] (Fast / Omni also available) Generating will use 0 credits',
    requireLowerPriority: true,
  });
  assert.deepEqual(unselectedAltPopup, { ok: true, credits: 0 });
  // While Fast/Omni in selectedModeText MUST still block
  assert.equal(
    verifyFlowZeroCreditsSnapshot({
      buttonText: 'arrow_forward',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Veo 3.1 - Lite | Fast',
      settingsPopupText: 'Generating will use 0 credits',
      requireLowerPriority: true,
    }).ok,
    false
  );
  assert.equal(
    verifyFlowZeroCreditsSnapshot({
      buttonText: 'arrow_forward',
      buttonAriaLabel: 'Start generation',
      selectedModeText: 'Omni 1.2 Flash',
      settingsPopupText: 'Generating will use 0 credits',
      requireLowerPriority: true,
    }).ok,
    false
  );

  // 10. Source guard: verifyZeroCreditsDisplayed excludes editor elements everywhere and has NO agent bypass
  const driverSrc = fs.readFileSync(path.join(process.cwd(), 'server/flowCdpDriver.ts'), 'utf8');
  assert.match(driverSrc, /export const FLOW_EDITOR_EXCLUDE_SELECTOR = '\[role="textbox"\], \[contenteditable="true"\], textarea, input';/);
  assert.match(driverSrc, /isInsideEditor\(el\)/);
  assert.doesNotMatch(driverSrc, /enforceZeroCreditApprovalGuard/);
  assert.doesNotMatch(driverSrc, /snap\.agentMode === true/);
  // Skeptic R2 coordinate guard: pt branch must still verify isComposerSubmitBtn(candidate)
  assert.match(driverSrc, /!isComposerSubmitBtn\(candidate\)\) return null;/);
});

test('Skeptic Flow 0-cr v2 R3 #1: stale 0 credits in buttonAriaLabel NEVER hides a 24-credit hover tooltip', async () => {
  // Pure snapshot: 24 credits in tooltip wins over stale 0 credits in aria-label
  const snapRes = verifyFlowZeroCreditsSnapshot({
    buttonText: 'Generate',
    buttonAriaLabel: 'Generate 0 credits',
    buttonTooltipText: 'Generating will use 24 credits',
    selectedModeText: 'Nano Banana 3',
    requireLowerPriority: false,
  });
  assert.equal(snapRes.ok, false);
  if (!snapRes.ok) assert.equal(snapRes.credits, 24);

  // End-to-end mocked driver: even with NO settingsTriggerCenter and inline aria "Generate 0 credits", MUST still hover button
  let hoveredBtn = false;
  const drv = Object.create(FlowCdpDriver.prototype) as any;
  drv.sessionId = 's1';
  drv.sleep = async () => {};
  drv.cdp = {
    send: async (method: string, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params?.x === 912 && params?.y === 903) {
        hoveredBtn = true;
      }
      return {};
    },
  };
  drv.evalJson = async (expr: string) => {
    if (expr.includes('isComposerSubmitBtn')) {
      return {
        buttonText: 'Generate',
        buttonAriaLabel: 'Generate 0 credits',
        selectedModeText: 'Nano Banana 3',
        btnCenter: { x: 912, y: 903 },
        btnRect: { left: 896, top: 887, right: 928, bottom: 919 },
        describedByIds: [],
        btnDisabled: false,
        settingsTriggerCenter: null,
        settingsTriggerRect: null,
        inAgentModeWithoutPrice: false,
      };
    }
    if (expr.includes('removeAttribute')) return true;
    if (expr.includes('hm-tip-')) {
      if (expr.includes('setAttribute')) return true;
      return { text: 'Generating will use 24 credits' };
    }
    return false;
  };
  const out = await drv.verifyZeroCreditsDisplayed({ requireLowerPriority: false });
  assert.equal(hoveredBtn, true, 'must hover enabled button even when aria-label already says 0 credits');
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.credits, 24);
});

test('Skeptic Flow 0-cr v2 R2: stale/far tooltips rejected and Settings trigger ALWAYS opens if Lower Priority is unconfirmed', async () => {
  // Pure anchor geometry helper
  const btnRect = { left: 896, top: 887, right: 928, bottom: 919 };
  const liveTip = { left: 815, top: 813, right: 961, bottom: 871 };
  const farOverlay = { left: 100, top: 100, right: 300, bottom: 160 };
  assert.equal(isOverlayAnchoredNear(liveTip, btnRect, 240), true);
  assert.equal(isOverlayAnchoredNear(farOverlay, btnRect, 240), false);

  // Pure popup-open decision helper
  assert.equal(
    shouldOpenFlowSettingsPopup({ inlineHasCredits: true, tooltipHasCredits: false, requireLowerPriority: true, selectedModeText: '' }),
    true,
    'inline 0 credits without Lower Priority MUST still open Settings trigger'
  );
  assert.equal(
    shouldOpenFlowSettingsPopup({ inlineHasCredits: false, tooltipHasCredits: true, requireLowerPriority: true, selectedModeText: '6s x1' }),
    true,
    'tooltip 0 credits without Lower Priority MUST still open Settings trigger'
  );
  assert.equal(
    shouldOpenFlowSettingsPopup({
      inlineHasCredits: false,
      tooltipHasCredits: true,
      requireLowerPriority: true,
      selectedModeText: 'Veo 3.1 - Lite [Lower Priority] crop_9_16 6s x1',
    }),
    false
  );
  assert.equal(
    shouldOpenFlowSettingsPopup({ inlineHasCredits: false, tooltipHasCredits: true, requireLowerPriority: false, selectedModeText: 'Nano Banana 3 x1' }),
    false
  );

  // End-to-end mocked driver: tooltip says 0 credits but selectedModeText is empty -> MUST click Settings trigger & press Escape
  for (const scenario of [
    { label: 'lower-priority', modelText: 'Veo 3.1 - Lite [Lower Priority]', popupText: 'Veo 3.1 - Lite [Lower Priority] Generating will use 0 credits', expectOk: true },
    { label: 'omni-paid', modelText: 'Omni 1.2 Flash', popupText: 'Omni 1.2 Flash Generating will use 24 credits', expectOk: false },
  ]) {
    let clickedSettings = 0;
    let escaped = 0;
    const sentCdp: string[] = [];
    const drv = Object.create(FlowCdpDriver.prototype) as any;
    drv.sessionId = 's1';
    drv.sleep = async () => {};
    drv.nativeClickPoint = async (x: number, y: number) => {
      if (x === 700 && y === 900) clickedSettings += 1;
    };
    drv.cdp = {
      send: async (method: string, params: any) => {
        sentCdp.push(method);
        if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown' && params?.key === 'Escape') escaped += 1;
        return {};
      },
    };
    drv.evalJson = async (expr: string) => {
      if (expr.includes('isComposerSubmitBtn')) {
        return {
          buttonText: 'arrow_forward',
          buttonAriaLabel: 'Start generation',
          selectedModeText: '',
          btnCenter: { x: 912, y: 903 },
          btnRect,
          describedByIds: [],
          btnDisabled: false,
          settingsTriggerCenter: { x: 700, y: 900 },
          settingsTriggerRect: { left: 650, top: 885, right: 750, bottom: 915 },
          inAgentModeWithoutPrice: false,
        };
      }
      if (expr.includes('removeAttribute')) return true;
      if (expr.includes('hm-tip-')) {
        if (expr.includes('setAttribute')) return true;
        return { text: 'Generating will use 0 credits' };
      }
      if (expr.includes('hm-pop-')) {
        if (expr.includes('setAttribute')) return true;
        if (expr.includes('stillOpen') || expr.includes("!== 'hm-pop-")) return false;
        return { text: scenario.popupText, modelText: scenario.modelText };
      }
      return false;
    };
    const out = await drv.verifyZeroCreditsDisplayed({ requireLowerPriority: true });
    assert.equal(clickedSettings, 1, `${scenario.label}: must open Settings trigger when Lower Priority is unconfirmed`);
    assert.ok(escaped >= 1, `${scenario.label}: must press Escape to close Settings trigger popup`);
    assert.equal(out.ok, scenario.expectOk, `${scenario.label}: unexpected result ${JSON.stringify(out)}`);
  }

  // Source guard: tooltip scan must NOT match arbitrary .cdk-overlay-pane and MUST check data-hm-pre + visibleNonEditorText
  const src = fs.readFileSync(path.join(process.cwd(), 'server/flowCdpDriver.ts'), 'utf8');
  assert.match(src, /const visibleNonEditorText = \(root\) =>/);
  assert.match(src, /document\.querySelectorAll\('\[role="tooltip"\], \.credit-cost-tooltip, \.mdc-tooltip--shown, \.mat-mdc-tooltip'\)/);
  assert.match(src, /anchoredNear\(rectObj\(el\.getBoundingClientRect\(\)\), btnRect, 240\)/);
  assert.match(src, /if \(clickedSettings\)/);
});

test('Skeptic A & R3 #2: sendPromptAndWait passes exact click coordinates to beforeClickCheck and aborts BEFORE clicking', async () => {
  let clicked = false;
  let checkedPoint: { x: number; y: number } | undefined;
  const drv = Object.create(FlowCdpDriver.prototype) as any;
  drv.runActiveOp = (fn: any) => fn();
  drv.maxCreditsPerItem = 0;
  drv.creditsExceededReason = '';
  drv.checkGateOrLogin = async () => ({ blocked: false });
  drv.ensureChatOpen = async () => {};
  drv.answerOldCreditsQuestion = async () => {};
  drv.creditsQuestionOpen = false;
  drv.ensureDeepThinkingOn = async () => {};
  drv.evalJson = async (expr: string) => {
    if (expr.includes('ClipboardEvent')) return { ok: true, insertedLen: 100, rect: { x: 333, y: 444 } };
    return 0;
  };
  drv.nativeClickPoint = async () => {
    clicked = true;
  };
  const res = await drv.sendPromptAndWait('Generate 1 vertical 9:16 video', {
    beforeClickCheck: async (pt?: { x: number; y: number }) => {
      checkedPoint = pt;
      return {
        ok: false,
        credits: 24,
        reason: 'Flow muestra 24 créditos en el botón o modo seleccionado',
      };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.deepEqual(checkedPoint, { x: 333, y: 444 }, 'beforeClickCheck must receive the exact coordinates being clicked');
  assert.equal(clicked, false, 'must NEVER click Start generation after beforeClickCheck fails');
});

test('Skeptic R3 #3: readSceneFileState distinguishes ENOENT from unreadable file; pending stops on unreadable target', async () => {
  const missingState = readSceneFileState(path.join(base, 'truly-missing.mp4'));
  assert.equal(missingState.status, 'missing');
  // A directory at the video path simulates an unreadable non-file target without chmod side effects
  let failRev = true;
  const h = makeProdHarness('r3-unreadable', (cmd) => {
    if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      return { text: failRev ? 'Sin respuesta clara.' : says('✅') };
    }
    return undefined;
  });
  const vidDir = path.join(h.outDir, 'Escena_01.mp4');
  const pendingFile = path.join(h.outDir, 'Escena_01.pendiente.mp4');
  // Create real pending scene while target video is missing (baseMarkAtPending === '')
  const parked = await h.run([{ n: 1 }]);
  assert.equal(parked.ok, true, parked.error);
  assert.equal(fs.existsSync(pendingFile), true);
  assert.equal(h.readState().shots['1'].baseMarkAtPending, '');
  // Now place an unreadable non-file (directory) at the target video path and retry reviewOnly
  fs.mkdirSync(vidDir);
  assert.equal(readSceneFileState(vidDir).status, 'error');
  failRev = false;
  const out = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(fs.statSync(vidDir).isDirectory(), true, 'unreadable target must NOT be overwritten');
  assert.equal(fs.existsSync(pendingFile), true, 'pending file must remain intact on read error');
  assert.match((out.warnings || []).join(' '), /no se pudo leer/i);
});

test('Skeptic R3 #4: cancelling after staging image was swapped preserves swapped bytes instead of deleting them', async () => {
  const swappedImg = photoBuf(77);
  const h = makeProdHarness('r3-cancel-keep-swap', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'REVIEW' && !/Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      const staging = path.join(ctx.outDir, 'Escena_01_Imagen.nueva.jpg');
      if (fs.existsSync(staging)) fs.writeFileSync(staging, swappedImg);
      ctx.setCancel();
      return { text: says('✅') };
    }
    return undefined;
  });
  const imgFile = path.join(h.outDir, 'Escena_01_Imagen.jpg');
  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  fs.writeFileSync(imgFile, photoBuf(12));
  fs.writeFileSync(vidFile, film(2));
  const origImgSha = fileContentSha256(imgFile);

  const out = await h.run([{ n: 1 }]);
  assert.equal(out.ok, false);
  assert.equal(fileContentSha256(imgFile), origImgSha, 'original image must remain untouched');
  const preserved = fs.readdirSync(h.outDir).filter((n) => n.startsWith('Escena_01_Imagen.cambiado_') && n.endsWith('.jpg'));
  assert.equal(preserved.length, 1, 'swapped staging image must be preserved aside on cancel, never deleted');
  assert.equal(fs.readFileSync(path.join(h.outDir, preserved[0])).equals(swappedImg), true);
});

test('Skeptic B1: cancelling a remake preserves existing Escena_01_Imagen.jpg and cleans staging', async () => {
  const h = makeProdHarness('b1-keep-img', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'IMAGE') ctx.setCancel();
    return undefined;
  });
  const imgFile = path.join(h.outDir, 'Escena_01_Imagen.jpg');
  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  fs.writeFileSync(imgFile, photoBuf(42));
  fs.writeFileSync(vidFile, film(1));
  const oldImgSha = fileContentSha256(imgFile);

  const out = await h.run([{ n: 1 }]);
  assert.equal(out.ok, false);
  assert.equal(fileContentSha256(imgFile), oldImgSha);
  assert.equal(fs.existsSync(path.join(h.outDir, 'Escena_01_Imagen.nueva.jpg')), false);
});

test('Skeptic R2 1.3: swapping staging image while Gemini reviews it prevents installing unreviewed image C', async () => {
  const h = makeProdHarness('r2-img-swap', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'REVIEW' && !/Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      const staging = path.join(ctx.outDir, 'Escena_01_Imagen.nueva.jpg');
      if (fs.existsSync(staging)) fs.writeFileSync(staging, photoBuf(99));
      return { text: says('✅') };
    }
    return undefined;
  });
  const imgFile = path.join(h.outDir, 'Escena_01_Imagen.jpg');
  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  fs.writeFileSync(imgFile, photoBuf(11));
  fs.writeFileSync(vidFile, film(3));
  const oldImgSha = fileContentSha256(imgFile);

  const out = await h.run([{ n: 1 }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(fileContentSha256(imgFile), oldImgSha, 'unreviewed swapped image C must NEVER overwrite old image');
  assert.match(out.warnings.join(' '), /imagen cambió mientras Gemini la revisaba/i);
  assert.equal(fs.existsSync(path.join(h.outDir, 'Escena_01_Imagen.nueva.jpg')), false);
});

test('Skeptic B2 & R2 1.4: unreviewed video parks as pendiente, incompatible pending is cleared and current file reviewed', async () => {
  let failVideoReview = true;
  let badPending = false;
  const h = makeProdHarness('b2-pending', (cmd) => {
    if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      if (failVideoReview) return { text: 'Sin respuesta clara.' };
      return { text: says(badPending ? '❌' : '✅', badPending ? 'video' : 'ninguna') };
    }
    return undefined;
  });
  fs.writeFileSync(path.join(h.dataDir, 'revision-imagen-apagada'), '1');

  const vidFile = path.join(h.outDir, 'Escena_01.mp4');
  const pendingFile = path.join(h.outDir, 'Escena_01.pendiente.mp4');
  fs.writeFileSync(vidFile, film(5));
  const originalSha = fileContentSha256(vidFile);

  const first = await h.run([{ n: 1 }]);
  assert.equal(first.ok, true, first.error);
  assert.equal(h.orders.filter((o) => o.prodKind === 'REVIEW').length, 2);
  assert.equal(fileContentSha256(vidFile), originalSha);
  assert.equal(fs.existsSync(pendingFile), true);
  assert.equal(h.readState().shots['1'].done, undefined);

  // R2 1.4: manual replacement while pending waits -> incompatible pending is cleared, NEW current file gets reviewed & approved!
  const manualReplacement = film(77);
  fs.writeFileSync(vidFile, manualReplacement);
  const manualSha = fileContentSha256(vidFile);
  failVideoReview = false;
  badPending = false;
  const unblock = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(unblock.ok, true, unblock.error);
  assert.equal(fs.existsSync(pendingFile), false, 'incompatible pending must be moved aside and cleared');
  assert.equal(h.readState().shots['1'].pendingFile, undefined);
  assert.equal(fileContentSha256(vidFile), manualSha, 'manual replacement must remain intact');
  assert.equal(h.readState().verdicts['1'].verdict, 'ok', 'current replacement must be reviewed & unblocked');
  assert.equal(h.readState().verdicts['1'].mark, sceneFileMark(vidFile));

  // Reject path still preserves original
  failVideoReview = true;
  await h.run([{ n: 1 }]);
  assert.equal(fs.existsSync(pendingFile), true);
  failVideoReview = false;
  badPending = true;
  const retryBad = await h.run([{ n: 1, reviewOnly: true }]);
  assert.equal(retryBad.ok, true, retryBad.error);
  assert.equal(fs.existsSync(pendingFile), false);
  assert.equal(fileContentSha256(vidFile), manualSha);
  assert.equal(h.readState().shots['1'].pendingFile, undefined);
});

test('Skeptic C1 & R2 2.4: same-size/same-mtime swap detected; swapped fresh file is KEPT aside (not deleted)', async () => {
  const dir = path.join(base, 'c1-swap');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'Escena_01.mp4');
  const fixedTime = new Date(Date.now() - 120_000);
  fs.writeFileSync(f, film(1, 50_000));
  fs.utimesSync(f, fixedTime, fixedTime);
  const markA = sceneFileMark(f);
  fs.writeFileSync(f, film(2, 50_000));
  fs.utimesSync(f, fixedTime, fixedTime);
  assert.notEqual(sceneFileMark(f), markA);
  assert.notEqual(
    shotPromptMark({ imagePrompt: 'Old reef at dawn', videoPrompt: 'Slow push' }),
    shotPromptMark({ imagePrompt: 'New ship at night', videoPrompt: 'Slow push' })
  );

  // R2 2.4: swap fresh .nuevo.mp4 mid-review -> swapped bytes MUST be preserved in .cambiado_*.mp4 and verdict discarded
  const swappedBytes = film(88, 60_000);
  const h = makeProdHarness('r2-fresh-keep', (cmd, _nth, ctx) => {
    if (cmd.prodKind === 'REVIEW' && /Revisa el video adjunto/.test(JSON.stringify(cmd))) {
      fs.writeFileSync(path.join(ctx.outDir, 'Escena_01.nuevo.mp4'), swappedBytes);
      return { text: says('✅') };
    }
    return undefined;
  });
  const out = await h.run([{ n: 1 }]);
  assert.equal(out.ok, true, out.error);
  assert.equal(fs.existsSync(path.join(h.outDir, 'Escena_01.mp4')), false);
  assert.equal(h.readState().verdicts?.['1'], undefined);
  const kept = fs.readdirSync(h.outDir).filter((n) => n.startsWith('Escena_01.cambiado_') && n.endsWith('.mp4'));
  assert.equal(kept.length, 1, 'swapped file must be preserved aside rather than deleted');
  assert.equal(fs.readFileSync(path.join(h.outDir, kept[0])).equals(swappedBytes), true);
});

test('Skeptic F (R1+R2 2.1, 2.3): freezes SHA-256 & empty transcript, rejects empty hash at enqueue, discards mid-review swap', async () => {
  const workDir = path.join(base, 'f-review');
  fs.mkdirSync(workDir, { recursive: true });
  const videoFile = path.join(workDir, 'piece.mp4');
  fs.writeFileSync(videoFile, film(7, 40_000));
  const frozenSha = fileContentSha256(videoFile);
  const orders: any[] = [];

  const rev = createShortReview({
    workDir: path.join(workDir, 'tmp'),
    ffmpegPath: () => ffmpeg,
    enqueueOrder: (cmd) => orders.push(cmd),
    dropOrder: () => {},
    busyReason: () => '',
    questionFor: () => ({
      question: 'viral',
      fields: {
        LANG_CODE: 'ES',
        START_SEC: '0',
        END_SEC: '10',
        EXPECTED_TRANSCRIPT: 'TRANSCRIPT_B_FROM_NEW_RECIPE',
        LAST_WORDS: 'wrong tail',
      },
      title: 'T',
    }),
    maxParallel: 1,
    pollMs: 15,
    orderTimeoutMs: 5000,
    log: () => {},
  });

  // R2 2.3: missing/unreadable file -> empty SHA-256 -> REJECTED at enqueue!
  const missingAdd = rev.add({
    kind: 'viral',
    id: 'vc-missing',
    docId: 'doc-x',
    lang: 'es',
    title: 'Missing',
    file: path.join(workDir, 'does-not-exist.mp4'),
    resultFile: path.join(workDir, 'rev-missing.json'),
  });
  assert.equal(missingAdd.ok, false);

  // R2 2.1: frozen EMPTY transcript MUST NOT fall back to recipe B's transcript
  const emptyTranscriptPiece: ShortPiece = {
    kind: 'viral',
    id: 'vc-empty-tr',
    docId: 'doc-x',
    lang: 'es',
    title: 'Empty frozen',
    file: videoFile,
    fileSha256: frozenSha,
    questionFields: { EXPECTED_TRANSCRIPT: '', LAST_WORDS: '' },
    resultFile: path.join(workDir, 'rev-empty.json'),
  };
  rev.add(emptyTranscriptPiece);
  const waitOrder = async (count: number) => {
    const until = Date.now() + 5000;
    while (orders.length < count && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    assert.ok(orders.length >= count);
  };
  await waitOrder(1);
  assert.doesNotMatch(orders[0].prompt, /TRANSCRIPT_B_FROM_NEW_RECIPE/);
  assert.doesNotMatch(orders[0].prompt, /wrong tail/);
  rev.handleRemoteResult({
    remoteCommandId: orders[0].commandId,
    text: 'NOTA | 8/10\nVEREDICTO | publicar\nRESUMEN | Bien\nFALLO | ninguno\nFIN DEL INFORME',
  });
  const waitResult = async (f: string) => {
    const until = Date.now() + 5000;
    while (!fs.existsSync(f) && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    assert.ok(fs.existsSync(f));
  };
  await waitResult(emptyTranscriptPiece.resultFile);
  assert.equal(readShortResult(emptyTranscriptPiece.resultFile)?.fileSha256, frozenSha);

  // Mid-review file swap MUST discard result
  const piece2: ShortPiece = { ...emptyTranscriptPiece, id: 'vc-f2', resultFile: path.join(workDir, 'rev2.json') };
  rev.add(piece2);
  await waitOrder(2);
  fs.writeFileSync(videoFile, film(99, 40_000));
  rev.handleRemoteResult({
    remoteCommandId: orders[1].commandId,
    text: 'NOTA | 9/10\nVEREDICTO | publicar\nRESUMEN | Bien\nFALLO | ninguno\nFIN DEL INFORME',
  });
  await waitResult(piece2.resultFile);
  assert.equal(readShortResult(piece2.resultFile)?.status, 'failed');
  assert.match(String(readShortResult(piece2.resultFile)?.error), /cambió mientras Gemini lo revisaba/i);
});

test('Skeptic G: createFlowLaneController enforces single lane, prunes dead owners, and stays held during stop until close', async () => {
  let pidAlive = true;
  const lane = createFlowLaneController({ isPidAlive: () => pidAlive });
  let aliveCb = true;
  const c1 = lane.acquire('flow-doc:v36', { isAlive: () => aliveCb });
  assert.equal(c1.ok, true);
  assert.equal(lane.acquire('flow-own:t1').ok, false);
  c1.release?.();
  assert.equal(lane.acquire('flow-own:t2', { ownerPid: 99999 }).ok, true);
  pidAlive = false;
  assert.equal(lane.busyReason(), '');
  pidAlive = true;
  assert.equal(lane.acquire('flow-doc:v37', { isAlive: () => aliveCb }).ok, true);
  aliveCb = false;
  assert.equal(lane.busyReason(), '');

  const busyLane = createFlowLaneController();
  const held = busyLane.acquire('flow-doc:activo');
  const h = makeProdHarness('g-flow-busy', () => undefined, {
    acquireFlowLane: (o: string, opts: any) => busyLane.acquire(o, opts),
    openOwnFlowDriver: async () => {
      throw new Error('must not open Flow driver when lane is busy');
    },
  });
  const out = await h.run([{ n: 1 }], 'FLOW');
  assert.equal(out.ok, false);
  assert.match(String(out.error), /ocupado/i);
  held.release?.();

  // Doubt check: isAlive in geminiProduction MUST NOT release on stopNow()/cancelled() before finally() closes Flow
  const prodSrc = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  assert.doesNotMatch(prodSrc, /acquireFlowLane\([^)]*!stopNow\(\)/);
  assert.doesNotMatch(prodSrc, /acquireFlowLane\([^)]*!spec\.cancelled\(\)/);
});

test('Skeptic D2, E (R1+R2 1.2, 2.2) & anyway (R2 1.5, 2.5): mandatory version/mark, confirmedReasons, and deferred forcedOverride', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/OwnScenesRun.tsx'), 'utf8');
  const origSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralOriginalPanel.tsx'), 'utf8');
  const trailerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralTrailerPanel.tsx'), 'utf8');

  // D2
  assert.match(serverSrc, /lastAttemptError:\s*job\.error/);
  assert.match(serverSrc, /error:\s*liveErr\s*\|\|\s*persistedErr/);
  assert.match(panelSrc, /Último intento fallido \(no sustituye el anterior\)/);
  assert.match(panelSrc, /Último veredicto anterior del guion/);

  // E (R2 1.2 & 2.2): mandatory baseAt + bad verdict + expectedMarks on remake
  assert.match(serverSrc, /!review && asked\.length > 0 && req\.body\?\.baseAt === undefined/);
  assert.match(serverSrc, /curVerdict\.verdict !== 'bad'/);
  assert.match(serverSrc, /curVerdict\.mark !== wantedMark/);
  assert.match(panelSrc, /expectedMarks/);
  assert.match(origSrc, /recipeVersion=\{info\?\.at\}/);
  assert.match(trailerSrc, /recipeVersion=\{loadedDraftAtRef\.current\}/);

  // anyway (R2 1.5 & 2.5): bound confirmedReasons + deferred forcedOverride only on finished render
  assert.match(serverSrc, /allConfirmed = stopping\.every\(\(i\) => confirmedReasons\.includes\(i\.text\)\)/);
  assert.match(serverSrc, /startViralTrailerRender\(tid, recipe, job, save, forcedOverride\)/);
  assert.match(serverSrc, /startViralOriginalRender\(docId, clipId, lang, look, job, checked, forcedOverride(?:,\s*sceneAudio)?\)/);
  assert.match(origSrc, /confirmedReasons/);
  assert.match(trailerSrc, /confirmedReasons/);
});
