import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FlowCdpDriver,
  FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
  classifyFlowDeepThinkingTrigger,
  parseFlowCreditsPrompt,
  parseFlowExpectedOrderBudget,
  checkFlowCreditsBudget,
  buildFlowInitialImagesBatchPrompt,
  buildFlowVideosBatchPrompt,
} from '../server/flowCdpDriver';

test('classifyFlowDeepThinkingTrigger reconoce Deep thinking encendido, Standard apagado y texto desconocido', () => {
  assert.equal(classifyFlowDeepThinkingTrigger('Deep thinkingsettings_2'), 'on');
  assert.equal(classifyFlowDeepThinkingTrigger('Deep thinking\nsettings_2'), 'on');
  assert.equal(classifyFlowDeepThinkingTrigger('Standardsettings_2'), 'off');
  assert.equal(classifyFlowDeepThinkingTrigger('Standard\nsettings_2'), 'off');
  assert.equal(classifyFlowDeepThinkingTrigger('settings_2'), 'unknown');
  assert.equal(classifyFlowDeepThinkingTrigger(''), 'unknown');
});

test('parseFlowCreditsPrompt y checkFlowCreditsBudget permiten el costo esperado y frenan si sube', () => {
  assert.equal(FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO, 24);
  assert.deepEqual(parseFlowCreditsPrompt('Generate 1 video, costing 24 credits?'), {
    credits: 24,
    count: 1,
    perItem: 24,
  });
  assert.deepEqual(parseFlowCreditsPrompt('Generate 3 videos, costing 72 credits?'), {
    credits: 72,
    count: 3,
    perItem: 24,
  });
  assert.deepEqual(parseFlowCreditsPrompt('This action will cost 48 credits'), {
    credits: 48,
    count: null,
    perItem: null,
  });
  assert.equal(parseFlowCreditsPrompt('Cancel Approve Always approve in project'), null);

  // Omni 1 video = 24 cr: permitido
  assert.equal(
    checkFlowCreditsBudget('Generate 1 video, costing 24 credits?', {
      expectedFree: false,
      maxTotalCredits: 24,
      maxCreditsPerItem: 24,
    }).allowed,
    true
  );

  // Omni 1 video sube a 36 cr: bloqueado para preguntar al dueño
  const high = checkFlowCreditsBudget('Generate 1 video, costing 36 credits?', {
    expectedFree: false,
    maxTotalCredits: 24,
    maxCreditsPerItem: 24,
  });
  assert.equal(high.allowed, false);
  assert.match(String(high.reason), /36 créditos/);

  // Paso gratis (Nano Banana 3 o Lower Priority) pide 10 cr: bloqueado
  const notFree = checkFlowCreditsBudget('Generate 2 images, costing 10 credits?', {
    expectedFree: true,
    maxTotalCredits: 0,
    maxCreditsPerItem: 0,
  });
  assert.equal(notFree.allowed, false);
  assert.match(String(notFree.reason), /0 créditos/);

  // Inferencia de presupuesto desde los prompts oficiales
  const imgBudget = parseFlowExpectedOrderBudget(
    buildFlowInitialImagesBatchPrompt([{ clipNumber: 1, imagePrompt: 'A wooden ship on calm sea.' }], '16:9')
  );
  assert.equal(imgBudget.expectedFree, true);
  assert.equal(imgBudget.maxTotalCredits, 0);

  const lowerBudget = parseFlowExpectedOrderBudget(
    buildFlowVideosBatchPrompt([{ clipNumber: 2, videoPrompt: 'Empty deck.', durationSec: 8 }], 'VEO_3_1_LITE_LOWER_PRIORITY', '16:9')
  );
  assert.equal(lowerBudget.expectedFree, true);
  assert.equal(lowerBudget.maxTotalCredits, 0);

  const omniBudget = parseFlowExpectedOrderBudget(
    buildFlowVideosBatchPrompt(
      [
        { clipNumber: 3, videoPrompt: 'Captain shouts orders.', durationSec: 8 },
        { clipNumber: 4, videoPrompt: 'Sailors pull ropes.', durationSec: 8 },
      ],
      'OMNI_1_1_FLASH',
      '16:9'
    )
  );
  assert.equal(omniBudget.expectedFree, false);
  assert.equal(omniBudget.expectedCount, 2);
  assert.equal(omniBudget.maxTotalCredits, 48);
  assert.equal(omniBudget.maxCreditsPerItem, 24);
});

function makeMockFlowUi(opts: {
  triggerText?: string;
  hasDeepThinkingInMenu?: boolean;
  deepAlreadyChecked?: boolean;
  creditCardText?: string;
  creditButtons?: string[];
}) {
  let menuOpen = false;
  let triggerText = opts.triggerText ?? '';
  let deepChecked = Boolean(opts.deepAlreadyChecked);
  let creditsOpen = Boolean(opts.creditCardText);
  const clicks: string[] = [];
  const logs: string[] = [];

  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
  const triggerBtn = triggerText
    ? {
        get innerText() {
          return triggerText;
        },
        get textContent() {
          return triggerText;
        },
        getAttribute: () => null,
        getBoundingClientRect: () => rect(1000, 800, 140, 36),
      }
    : null;

  const deepOption = {
    get innerText() {
      return `${deepChecked ? 'radio_button_checked' : 'radio_button_unchecked'}Deep thinking98% remaining, resets in 6hrs`;
    },
    get textContent() {
      return this.innerText;
    },
    getAttribute: (k: string) => (k === 'aria-checked' ? String(deepChecked) : null),
    getBoundingClientRect: () => rect(900, 620, 220, 48),
  };
  const stdOption = {
    get innerText() {
      return `${deepChecked ? 'radio_button_unchecked' : 'radio_button_checked'}Standard Quick generation`;
    },
    get textContent() {
      return this.innerText;
    },
    getAttribute: (k: string) => (k === 'aria-checked' ? String(!deepChecked) : null),
    getBoundingClientRect: () => rect(900, 560, 220, 48),
  };

  const overlay = {
    get innerText() {
      return opts.hasDeepThinkingInMenu === false
        ? 'Confirm before generating Always Never Defaults'
        : `Confirm before generating Mode ${stdOption.innerText} ${deepOption.innerText}`;
    },
    get textContent() {
      return this.innerText;
    },
    querySelectorAll: () => (opts.hasDeepThinkingInMenu === false ? [] : [stdOption, deepOption]),
  };

  const creditCard: any = {
    get innerText() {
      return opts.creditCardText || '';
    },
    get textContent() {
      return opts.creditCardText || '';
    },
    parentElement: null,
  };
  const creditBtns = (opts.creditButtons || ['Cancel', 'Approve', 'Always approve in project']).map((txt, idx) => ({
    innerText: txt,
    textContent: txt,
    disabled: false,
    parentElement: creditCard,
    getAttribute: () => null,
    getBoundingClientRect: () => rect(100 + idx * 140, 400, 120, 32),
  }));
  creditCard.querySelectorAll = () => (creditsOpen ? creditBtns : []);

  const doc = {
    querySelectorAll: (q: string) => {
      if (q === 'button') return [...(triggerBtn ? [triggerBtn] : []), ...(creditsOpen ? creditBtns : [])];
      if (q.includes('cdk-overlay-pane')) return menuOpen ? [overlay] : [];
      return [];
    },
  };

  const driver: any = Object.create(FlowCdpDriver.prototype);
  Object.assign(driver, {
    refuseCredits: false,
    creditsRefused: false,
    creditsQuestionOpen: false,
    approveOnce: false,
    maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
    creditsExceededReason: '',
    logLine: (l: string) => logs.push(l),
  });
  driver.evalJson = async (code: string) => new Function('document', `return ${code}`)(doc);
  driver.sleep = async () => {};
  driver.closeOverlays = async () => {
    menuOpen = false;
  };
  driver.nativeClickPoint = async (x: number, y: number) => {
    if (triggerBtn && x >= 1000 && x <= 1140 && y >= 800 && y <= 836) {
      clicks.push('trigger');
      menuOpen = true;
      return;
    }
    if (menuOpen && x >= 900 && x <= 1120 && y >= 620 && y <= 668) {
      clicks.push('deep_thinking');
      deepChecked = true;
      triggerText = 'Deep thinkingsettings_2';
      return;
    }
    if (creditsOpen && y >= 400 && y <= 432) {
      const hit = creditBtns.find((b) => {
        const r = b.getBoundingClientRect();
        return x >= r.left && x <= r.left + r.width;
      });
      if (hit) {
        clicks.push(hit.innerText);
        creditsOpen = false;
      }
    }
  };
  return { driver, clicks, logs, getTriggerText: () => triggerText };
}

test('ensureDeepThinkingOn no hace clics innecesarios si Deep Thinking ya está encendido', async () => {
  const ui = makeMockFlowUi({ triggerText: 'Deep thinkingsettings_2', deepAlreadyChecked: true });
  const res = await ui.driver.ensureDeepThinkingOn();
  assert.equal(res.status, 'already_on');
  assert.deepEqual(ui.clicks, []);
});

test('ensureDeepThinkingOn cambia de Standard a Deep Thinking abriendo el menú y cerrándolo', async () => {
  const ui = makeMockFlowUi({ triggerText: 'Standardsettings_2', deepAlreadyChecked: false });
  const res = await ui.driver.ensureDeepThinkingOn();
  assert.equal(res.status, 'enabled');
  assert.deepEqual(ui.clicks, ['trigger', 'deep_thinking']);
  assert.equal(ui.getTriggerText(), 'Deep thinkingsettings_2');
  assert.ok(ui.logs.some((l) => /Deep Thinking activado/i.test(l)));
});

test('ensureDeepThinkingOn es defensivo: si el botón no existe en Flow, anota en el registro y nunca detiene la producción', async () => {
  const ui = makeMockFlowUi({ triggerText: '' });
  const first = await ui.driver.ensureDeepThinkingOn();
  const second = await ui.driver.ensureDeepThinkingOn();
  assert.equal(first.status, 'not_found');
  assert.equal(second.status, 'not_found');
  // Anota una vez sin inundar el registro
  assert.equal(ui.logs.length, 1);
  assert.match(ui.logs[0], /Deep Thinking/);
});

test('tryApproveCreditsPrompt aprueba 24 cr esperados en Omni y rechaza + avisa si Flow sube los créditos', async () => {
  const okUi = makeMockFlowUi({
    creditCardText: 'Generate 1 video, costing 24 credits?',
  });
  okUi.driver.approveOnce = true;
  assert.equal(await okUi.driver.tryApproveCreditsPrompt(), true);
  assert.deepEqual(okUi.clicks, ['Approve']);
  assert.equal(okUi.driver.creditsExceededReason, '');

  const expensiveUi = makeMockFlowUi({
    creditCardText: 'Generate 1 video, costing 48 credits?',
  });
  expensiveUi.driver.approveOnce = true;
  assert.equal(await expensiveUi.driver.tryApproveCreditsPrompt(), false);
  assert.deepEqual(expensiveUi.clicks, ['Cancel']);
  assert.equal(expensiveUi.driver.creditsRefused, true);
  assert.match(expensiveUi.driver.creditsExceededReason, /48 créditos/);
});
