// What protects the scenes with two pictures around Flow (12/24/2026): no credits spent, no file of another scene taken
// for its own, and «Rehacer» remembered also when there is no clip yet. A page made of paper: no Chrome, no network.
// Run: npx tsx --test tests/turnFlowGuards.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCdpDriver, flowClipKeyOf } from '../server/flowCdpDriver';
import { registerGeminiProductionRoutes } from '../server/geminiProduction';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'giros-flow-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

type Button = { text: string; aria?: string; gone?: boolean; off?: boolean };
/** Flow's question about credits: some buttons in a card, and beside it the notice of a download with its own «Dismiss». */
function page(card: Button[], o: { onClick?: (label: string, card: Button[]) => void; folded?: boolean } = {}) {
  const clicks: string[] = [];
  let folded = Boolean(o.folded);
  const make = (b: Button, i: number, row: number, parent: any) => ({
    innerText: b.text,
    getAttribute: (k: string) => (k === 'aria-label' ? b.aria ?? null : k === 'aria-disabled' && b.off ? 'true' : null),
    getBoundingClientRect: () => ({ left: i * 100, top: row * 100, width: b.gone ? 0 : 80, height: b.gone ? 0 : 30 }),
    parentElement: parent,
  });
  const root: any = { parentElement: null };
  const box: any = { parentElement: root };
  const notice: any = { parentElement: root };
  const inCard = () => (folded ? [] : card.map((b, i) => make(b, i, 0, box)));
  const inNotice = () => [make({ text: 'Dismiss' }, 0, 5, notice)];
  box.querySelectorAll = () => inCard();
  notice.querySelectorAll = () => inNotice();
  root.querySelectorAll = () => [...inNotice(), ...inCard()];
  const unfold = { click: () => void (folded = false) };
  const doc = { querySelectorAll: () => root.querySelectorAll(), querySelector: (q: string) => (folded && /Expand card/.test(q) ? unfold : null) };
  const driver: any = Object.create(FlowCdpDriver.prototype);
  Object.assign(driver, { refuseCredits: false, creditsRefused: false, creditsQuestionOpen: false, approveOnce: false });
  driver.evalJson = async (code: string) => new Function('document', `return ${code}`)(doc);
  driver.sleep = async () => {};
  driver.nativeClickPoint = async (x: number, y: number) => {
    const hit = y >= 500 ? { text: 'aviso' } : card.filter((b) => !b.gone)[0] && card[Math.floor(x / 100)];
    clicks.push(String(hit?.text));
    o.onClick?.(String(hit?.text), card);
  };
  return { driver, clicks, card, fold: () => void (folded = true), isFolded: () => folded };
}
/** Time that only goes on while the driver sleeps. */
function paperClock(driver: any) {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  driver.sleep = async (ms: number) => void (now += ms);
  return () => void (Date.now = real);
}
const closes = (_: string, card: Button[]) => card.forEach((b) => (b.gone = true));

test('the batches that may spend approve for the whole project, or one order at a time when a free step comes later', async () => {
  const buttons = () => [{ text: 'close\nCancel' }, { text: 'check\nApprove' }, { text: 'done_all\nAlways approve in project' }];
  const always = page(buttons(), { onClick: closes });
  assert.equal(await always.driver.tryApproveCreditsPrompt(), true);
  assert.deepEqual(always.clicks, ['done_all\nAlways approve in project']);
  const once = page(buttons(), { onClick: closes });
  once.driver.approveOnce = true;
  assert.equal(await once.driver.tryApproveCreditsPrompt(), true);
  assert.deepEqual(once.clicks, ['check\nApprove']);
  // only the long one is offered: it is still approved
  const only = page([{ text: 'Always approve in project' }], { onClick: closes });
  only.driver.approveOnce = true;
  assert.equal(await only.driver.tryApproveCreditsPrompt(), true);
  assert.equal(await page([{ text: 'Send' }]).driver.tryApproveCreditsPrompt(), false);
});

test('a step that is free says no, whatever the icon or the word of the button', async () => {
  for (const no of ['Cancel', 'close\nCancel', 'Not now', 'No, thanks', 'block\nDecline']) {
    const p = page([{ text: no }, { text: 'done_all\nAlways approve in project' }], { onClick: closes });
    p.driver.refuseCredits = true;
    assert.equal(await p.driver.tryApproveCreditsPrompt(), false);
    assert.deepEqual(p.clicks, [no]);
    assert.equal(p.driver.creditsRefused, true);
    assert.equal(p.driver.creditsQuestionOpen, false);
  }
  const none = page([{ text: 'Send' }]);
  none.driver.refuseCredits = true;
  await none.driver.tryApproveCreditsPrompt();
  assert.deepEqual([none.clicks.length, none.driver.creditsRefused], [0, false]);
});

test('a question that cannot be answered with a no stops everything, and is never approved', async () => {
  // no button that says no in the card: only the «Dismiss» of the notice beside it, which closes nothing
  const p = page([{ text: 'Later' }, { text: 'Approve' }]);
  p.driver.refuseCredits = true;
  p.driver.checkGateOrLogin = async () => ({ blocked: false });
  p.driver.findExistingMediaNames = async () => assert.fail('no se sigue mirando');
  const r = await p.driver.waitForMediaItemsReady(['Clip_1_x'], { timeoutMs: 5000 });
  assert.equal(r.blocked, true);
  assert.match(r.blockedReason, /créditos[\s\S]*Dile que no/);
  assert.ok(!p.clicks.includes('Approve'));
  assert.equal(p.driver.creditsQuestionOpen, true);
});

test('a question that comes late, in a chat already folded, is answered before giving the order up', async () => {
  const buttons = () => [{ text: 'Cancel' }, { text: 'Approve' }, { text: 'Always approve in project' }];
  for (const [mode, answer] of [['approveOnce', 'Approve'], ['refuseCredits', 'Cancel']] as const) {
    let made = false;
    const p = page(buttons(), {
      folded: true,
      onClick: (label, card) => {
        closes(label, card);
        made = label === 'Approve';
      },
    });
    p.driver[mode] = true;
    p.driver.checkGateOrLogin = async () => ({ blocked: false });
    // looking at All media folds the chat, every time
    p.driver.findExistingMediaNames = async (names: string[]) => {
      p.fold();
      return { found: new Set(made ? names : []), activePercentCount: 0 };
    };
    const back = paperClock(p.driver);
    try {
      const r = await p.driver.waitForMediaItemsReady(['Clip_1_x'], { timeoutMs: 600_000 });
      assert.deepEqual(p.clicks, [answer]);
      assert.deepEqual([r.ok, r.missing.length], mode === 'approveOnce' ? [true, 0] : [false, 1]);
      assert.equal(p.driver.creditsRefused, mode === 'refuseCredits');
    } finally {
      back();
    }
  }
  // a documentary without scenes of two pictures: the chat is not touched, as before
  const plain = page(buttons(), { folded: true, onClick: closes });
  plain.driver.checkGateOrLogin = async () => ({ blocked: false });
  plain.driver.findExistingMediaNames = async () => ({ found: new Set(), activePercentCount: 0 });
  const back = paperClock(plain.driver);
  try {
    await plain.driver.waitForMediaItemsReady(['Clip_1_x'], { timeoutMs: 600_000 });
  } finally {
    back();
  }
  assert.deepEqual([plain.clicks, plain.isFolded()], [[], true]);
});

test('an old version still there is not believed before looking at the chat, nor is a question left waiting while others are made', async () => {
  const buttons = () => [{ text: 'Cancel' }, { text: 'Approve' }];
  const waits = async (p: ReturnType<typeof page>, names: string[], look: () => { found: string[]; making: number }) => {
    p.driver.checkGateOrLogin = async () => ({ blocked: false });
    let looks = 0;
    p.driver.findExistingMediaNames = async () => {
      if (++looks > 2000) throw new Error('no acaba nunca');
      p.fold();
      const { found, making } = look();
      return { found: new Set(found), activePercentCount: making };
    };
    const back = paperClock(p.driver);
    const t0 = Date.now();
    try {
      const r = await p.driver.waitForMediaItemsReady(names, { timeoutMs: 600_000 });
      return { ...r, seconds: (Date.now() - t0) / 1000 };
    } finally {
      back();
    }
  };
  // an order to delete and make again: the old one has the same name, and nothing is being made
  for (const [mode, answer] of [['approveOnce', 'Approve'], ['refuseCredits', 'Cancel']] as const) {
    const p = page(buttons(), { folded: true, onClick: closes });
    p.driver[mode] = true;
    const r = await waits(p, ['Clip_1_x'], () => ({ found: ['Clip_1_x'], making: 0 }));
    assert.deepEqual([r.ok, p.clicks, p.driver.creditsRefused], [true, [answer], mode === 'refuseCredits']);
  }
  // one of two is slow to be made: the question of the other does not wait for it
  let made = false;
  const p = page(buttons(), { folded: true, onClick: (l, c) => (closes(l, c), (made = true)) });
  p.driver.approveOnce = true;
  const r = await waits(p, ['Clip_1_x', 'Clip_2_x'], () => ({ found: made ? ['Clip_1_x', 'Clip_2_x'] : [], making: made ? 0 : 1 }));
  assert.deepEqual([r.ok, p.clicks], [true, ['Approve']]);
  assert.ok(r.seconds < 90, `${r.seconds} s`);
  // one answered long ago, that stays in the chat turned off: neither clicked nor taken for an open one
  for (const mode of ['approveOnce', 'refuseCredits'] as const) {
    const old = page([{ text: 'Cancel', off: true }, { text: 'Approve', off: true }], { folded: true });
    old.driver[mode] = true;
    const s = await waits(old, ['Clip_1_x'], () => ({ found: ['Clip_1_x'], making: 0 }));
    assert.deepEqual([s.ok, old.clicks, old.driver.creditsQuestionOpen], [true, [], false], mode);
  }
  // a button that never takes the click does not keep it waiting for ever
  const stuck = page(buttons(), { folded: true });
  stuck.driver.approveOnce = true;
  const s = await waits(stuck, ['Clip_1_x'], () => ({ found: [], making: 0 }));
  assert.equal(s.ok, false);
  assert.ok(s.seconds < 1300, `${s.seconds} s`);
  // a documentary without scenes of two pictures: what is there is there, at the first look
  const plain = page(buttons(), { folded: true });
  const t = await waits(plain, ['Clip_1_x'], () => ({ found: ['Clip_1_x'], making: 0 }));
  assert.deepEqual([t.ok, t.seconds, plain.isFolded(), plain.clicks], [true, 0, true, []]);
});

test('a question that comes after a wait has ended gets a no from the next order, which waits for the agent to be free', async () => {
  const p = page([{ text: 'Cancel', gone: true }, { text: 'Approve', gone: true }], { folded: true, onClick: closes });
  const seen: string[] = [];
  Object.assign(p.driver, {
    approveOnce: true,
    checkGateOrLogin: async () => ({ blocked: false }),
    ensureChatOpen: async () => {},
    collapseChatCard: async () => p.fold(),
    findExistingMediaNames: async () => (p.fold(), { found: new Set(['Clip_1_x']), activePercentCount: 0 }),
    waitForAgentIdle: async () => (seen.push('espera'), { ok: true }),
  });
  await p.driver.answerOldCreditsQuestion();
  assert.deepEqual([p.clicks, seen], [[], []]); // nothing was open, and nobody is waited for
  const back = paperClock(p.driver);
  try {
    assert.equal((await p.driver.waitForMediaItemsReady(['Clip_1_x'], { timeoutMs: 60_000 })).ok, true);
  } finally {
    back();
  }
  p.card.forEach((b) => (b.gone = false));
  seen.length = 0;
  // «Parar» while the agent answers to the no: the order is not sent
  let stop = false;
  p.driver.waitForAgentIdle = async () => (seen.push('espera'), (stop = true), { ok: true });
  const r = await p.driver.sendPromptAndWait('otro pedido', { timeoutMs: 1000, shouldStop: () => stop });
  assert.deepEqual([r.ok, r.error, p.clicks, seen], [false, 'Parado.', ['Cancel'], ['espera']]);
  assert.equal(p.driver.creditsRefused, false);
});

test('a question left open by an earlier run gets a no before the first order, and is never approved by it', async () => {
  const asOrder = (p: ReturnType<typeof page>) => {
    p.driver.checkGateOrLogin = async () => ({ blocked: false });
    p.driver.ensureChatOpen = async () => {};
    p.driver.collapseChatCard = async () => p.fold();
    return p;
  };
  const p = asOrder(page([{ text: 'Cancel' }, { text: 'Approve' }], { folded: true, onClick: closes }));
  p.driver.approveOnce = true;
  await p.driver.answerOldCreditsQuestion();
  assert.deepEqual(p.clicks, ['Cancel']);
  // it was not this order that asked for credits, and the chat stays folded as every order finds it
  assert.deepEqual([p.driver.creditsRefused, p.driver.creditsQuestionOpen, p.isFolded()], [false, false, true]);
  // only once in a run
  p.card.forEach((b) => (b.gone = false));
  await p.driver.answerOldCreditsQuestion();
  assert.equal(p.clicks.length, 1);
  // nothing that says no: the order is not sent
  const q = asOrder(page([{ text: 'Later' }, { text: 'Approve' }], { folded: true }));
  q.driver.approveOnce = true;
  const r = await q.driver.sendPromptAndWait('un pedido nuevo', { timeoutMs: 1000 });
  assert.equal(r.blocked, true);
  assert.match(r.blockedReason, /gastar créditos[\s\S]*Dile que no/);
  assert.ok(!q.clicks.includes('Approve'));
  // without scenes of two pictures nothing is looked at
  const plain = asOrder(page([{ text: 'Cancel' }, { text: 'Approve' }], { folded: true, onClick: closes }));
  await plain.driver.answerOldCreditsQuestion();
  assert.deepEqual([plain.clicks, plain.isFolded()], [[], true]);
});

test('a slow download of another scene is not taken for this one', async () => {
  assert.equal(flowClipKeyOf('ClipB_040_generate_a_video_in_16_9_1dc0_1080p.mp4'), 'clipb_40');
  assert.equal(flowClipKeyOf('Clip_4_generate_a_video_in_16_9'), 'clip_4');
  assert.equal(flowClipKeyOf('Sunset over the bay.mp4'), '');
  const dir = path.join(base, 'bajadas');
  fs.mkdirSync(dir);
  const put = (f: string) => fs.writeFileSync(path.join(dir, f), Buffer.alloc(60_000));
  const driver: any = Object.create(FlowCdpDriver.prototype);
  let looks = 0;
  driver.sleep = async () => {
    if (++looks === 3) put('Clip_41_generate_a_video_in_16_9_ab12_1080p.mp4');
  };
  put('ClipB_40_generate_a_video_in_16_9_cd34_1080p.mp4');
  put('Clip_4_generate_a_video_in_16_9_ef56_1080p.mp4');
  const r = await driver.waitForDownloadedFile('Clip_41_generate_a_video_in_16_9', dir, new Map(), { timeoutMs: 5000 });
  assert.equal(path.basename(r.filePath), 'Clip_41_generate_a_video_in_16_9_ab12_1080p.mp4');
  // a file without a scene's name (Flow did not rename it) is still taken, as before
  const other = path.join(base, 'bajadas2');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'A keeper on the pier.mp4'), Buffer.alloc(60_000));
  assert.equal((await driver.waitForDownloadedFile('Clip_41_generate_a_video_in_16_9', other, new Map(), { timeoutMs: 5000 })).ok, true);
});

test('«Rehacer» is remembered for a scene with two pictures, with a clip in the folder or without one', async () => {
  const folder = path.join(base, 'documental');
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  fs.writeFileSync(path.join(folder, '05_Clips_Video', '40_Clip_Flow_1080p_x.mp4'), Buffer.alloc(60_000));
  const pair = (n: number) => ({
    clipNumber: n,
    imagePrompt: 'Create an image of one anonymous man, a keeper seen exactly from the FRONT',
    endImagePrompt: `Image ${n}_END: Create an image of the same keeper seen from BEHIND`,
    videoPrompt: 'the camera orbits half a circle, 180 degrees, around the keeper',
  });
  // clips that were already there, each in its own state
  const waiting = { file: 'el de antes.mp4', mtimeMs: 1 };
  const had: Array<[number, any, any]> = [
    [50, { review: { verdict: 'warn', summary: 'un detalle' } }, { review: { verdict: 'warn', summary: 'un detalle' } }],
    [51, { review: { verdict: 'bad', summary: 'se deforma' } }, undefined],
    [52, { replaceVideo: waiting }, undefined],
    [53, { replaceVideo: waiting, redoAsked: true, stays: { review: { verdict: 'ok', summary: 'bien' } } }, { review: { verdict: 'ok', summary: 'bien' } }],
  ];
  const clips: Record<string, any> = {};
  for (const [n, state] of had) {
    fs.writeFileSync(path.join(folder, '05_Clips_Video', `${n}_Clip_Flow_1080p_x.mp4`), Buffer.alloc(60_000));
    clips[n] = { n, image: 'done', video: 'done', imageAttempts: 1, videoAttempts: 1, updatedAt: 1, copiedGround: true, ...state };
  }
  fs.mkdirSync(path.join(base, 'datos', 'gemini-production'), { recursive: true });
  fs.writeFileSync(path.join(base, 'datos', 'gemini-production', 'doc-papel.json'), JSON.stringify({ docId: 'doc-papel', engine: 'GEMINI', clips }));
  const doc = { id: 'doc-papel', clips: [pair(40), pair(41), ...had.map(([n]) => pair(n)), { clipNumber: 42, imagePrompt: 'A wide quiet harbour at sunrise, empty piers', videoPrompt: 'a slow dolly' }] };
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const api = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir: path.join(base, 'datos'), port: 1, readDocumentaries: () => [doc], resolveDocFolder: () => folder, enqueueGeminiOrder: () => {}, dropGeminiOrder: () => {},
      extensionSeenAgoMs: () => 0, ffmpegPath: () => '/usr/bin/false', orderClaimedAt: () => 1, isLocalCaller: () => true,
    } as any
  );
  const call = async (key: string, body: any) => {
    let status = 200;
    const res: any = { status: (c: number) => ((status = c), res), json: () => res };
    await routes.get(key)({ body, query: {}, headers: {} }, res);
    return status;
  };
  await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'GEMINI' });
  const stateOf = (n: number) => JSON.parse(fs.readFileSync(path.join(base, 'datos', 'gemini-production', 'doc-papel.json'), 'utf8')).clips[String(n)];
  const redo = async (n: number, redoImage: boolean) => {
    assert.equal(await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', onlyClips: [n], redo: true, redoImage }), 200);
    const st = stateOf(n);
    await call('POST /api/gemini-prod/stop', { docId: doc.id });
    for (let i = 0; i < 200 && api.anyRunning(); i++) await new Promise((r) => setTimeout(r, 25));
    return st;
  };
  const saved = await redo(40, true);
  assert.deepEqual([saved.redoAsked, saved.redoPictures, Boolean(saved.replaceVideo)], [true, true, true]);
  // the clip in the folder is worth keeping, with its review, unless it was rejected or already waiting for another
  assert.deepEqual(saved.stays, {});
  for (const [n, , stays] of had) {
    const st = await redo(n, false);
    assert.deepEqual([st.stays, st.copiedGround, st.review, Boolean(st.replaceVideo)], [stays, true, undefined, true], String(n));
  }
  assert.equal((await redo(50, true)).copiedGround, undefined);
  const never = await redo(41, true);
  assert.deepEqual([never.redoAsked, never.redoPictures, never.replaceVideo], [true, true, undefined]);
  const onlyVideo = await redo(41, false);
  assert.deepEqual([onlyVideo.redoAsked, onlyVideo.redoPictures], [true, undefined]);
  // an ordinary scene: nothing new in its state
  const plain = await redo(42, true);
  assert.ok(!plain || !('redoAsked' in plain));
});
