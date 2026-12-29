// Long questions to Gemini web (12/24/2026): code and investigations that take many minutes, each one in a tab and a chat
// of its own in the work window, several at once, never brought to the front. The Mac keeps the queue and the answers
// (server/geminiLongAsks.ts); the page does one thing at a time when told (gemini-content.js, LONG_ASK_STEP); this file is
// the one that remembers what comes next.
//
// Nothing here uses the documentary's orders (their queue, their watchers, their marks in storage), so neither can step on
// the other. The tab is written down in activeExternalAskMap, as those of the short questions: that is what keeps every
// other order away from it.
//
// Chrome puts this background to sleep and the Mac reloads it on every change of code. So each question is saved in
// storage.local at every step and taken up again at the start: its tab, or its chat if the tab is gone. It looks at the chat
// before writing anything, so a question that already went out is never asked twice.
//
// Loaded by background.js with importScripts, after work-tabs.js. What it uses from them exists by the time it runs.

const HUELLAS_LONG_KEY = 'huellasLongAsks';
const HUELLAS_LONG_NEW_CHAT = 'https://gemini.google.com/app';
const huellasLongAsks = new Map(); // id -> record
const huellasLongPrompts = new Map(); // id -> what was asked (only here: the Mac gives it again if this starts over)
let huellasLongTurn = Promise.resolve();
let huellasLongClaiming = false;

// A page that hangs never answers what is asked of it, and the next question waits for this one to open: nothing is waited
// for longer than this
const huellasLongCapped = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), sleep(ms).then(() => null)]);

// Everything that touches Chrome, the clock or the Mac. The tests put their own.
const huellasLongWorld = {
  now: () => Date.now(),
  sleep: (ms) => sleep(ms),
  log: (what, data) => huellasDebugLog(`bg:long-ask-${what}`, data),
  load: async () => {
    await huellasWorkTabsLoaded; // (isWorkTab is asked right after)
    const st = await chrome.storage.local.get(HUELLAS_LONG_KEY);
    return (st && Array.isArray(st[HUELLAS_LONG_KEY]) && st[HUELLAS_LONG_KEY]) || [];
  },
  save: (list) => chrome.storage.local.set({ [HUELLAS_LONG_KEY]: list }),
  // null: the Mac did not answer
  post: async (path, body) => {
    try {
      const r = await fetch(`http://localhost:4200/api/gemini-web/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60 * 1000),
      });
      return await r.json();
    } catch {
      return null;
    }
  },
  // (nobody has to see it: the window it opens in does not come above the others)
  openTab: async (url) => (await createTemporaryTabInAppWindow(url, { raise: false })).tabId,
  tab: (tabId) => chrome.tabs.get(tabId).catch(() => null),
  // a tab opened by an order, in this run of Chrome (the list is emptied when Chrome starts, and tab numbers come back)
  isWorkTab: (tabId) => huellasWorkTabs.has(tabId),
  mark: (rec, sending) =>
    activeExternalAskMap.set(`long:${rec.id}`, {
      requestId: `long:${rec.id}`,
      windowId: null,
      tabId: rec.tabId,
      startedAt: Date.now(),
      longAsk: true,
      sending,
    }),
  unmark: (rec) => activeExternalAskMap.delete(`long:${rec.id}`),
  // somebody uses it for something else: it is not closed when the work is over (work-tabs.js)
  letGo: (tabId) => {
    if (huellasWorkTabs.delete(tabId)) huellasWorkTabsSave();
  },
  // Drawn while hidden, never shown (allowFront: false)
  awake: (tabId, reason, maxWaitMs) =>
    huellasLongCapped(
      huellasEnsureGeminiTabAwake(tabId, { reason: `long-ask:${reason}`, requirePicker: true, allowFront: false, maxWaitMs }),
      maxWaitMs + 10000
    ),
  keepAwake: async (tabId) => {
    const hold = huellasAwakeHolds.get(tabId);
    if (hold && hold.attached) hold.deadline = Date.now() + HUELLAS_AWAKE_HOLD_TTL_MS;
    // (somebody closed Chrome's «is debugging» bar: not taken again on every look)
    else if (!hold || Date.now() - (hold.retriedAt || 0) > 60 * 1000) {
      const taken = await huellasLongCapped(huellasAcquireAwakeHold(tabId, 'long-ask'), 15000);
      if (taken) taken.retriedAt = Date.now();
    }
  },
  release: (tabId) => huellasLongCapped(huellasReleaseAwakeHold(tabId, 'long-ask'), 10000),
  reload: (tabId) => chrome.tabs.reload(tabId),
  // One step on the page; null when it does not answer. Asked again only when nobody was listening (the script is not in
  // that page yet), never after a wait: a press could be given twice
  step: async (tabId, msg, ms = 15000) => {
    if (msg.step === 'read') await huellasLongCapped(ensureScriptInjected(tabId, 'long-asks-page.js'), 8000);
    const ask = () =>
      Promise.race([
        chrome.tabs
          .sendMessage(tabId, { target: 'GEMINI', action: 'LONG_ASK_STEP', ...msg })
          .catch((err) => (/receiving end does not exist|could not establish/i.test(String(err && err.message)) ? 'nobody' : null)),
        sleep(ms).then(() => null),
      ]);
    let r = await ask();
    if (r === 'nobody' || r === undefined) {
      await huellasLongCapped(ensureScriptInjected(tabId, 'gemini-content.js'), 8000);
      await sleep(300);
      r = await ask();
    }
    if (r && r.ok) return r;
    if (r && r.error) huellasDebugLog('bg:long-ask-step-error', { step: msg.step, error: r.error });
    return null;
  },
  // Gemini's own editor, when the paste did not leave the text as it was
  setText: async (tabId, text) => {
    const res = await huellasLongCapped(
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [text],
        func: (t) => {
          const input = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"]');
          for (let el = input; el && el !== document.body; el = el.parentElement) {
            if (el.__quill && typeof el.__quill.setText === 'function') {
              el.__quill.setText(t, 'user');
              return true;
            }
          }
          return false;
        },
      }),
      10000
    );
    return Boolean(res && res[0] && res[0].result);
  },
  // Never the last Gemini tab, nor one somebody pinned, grouped, took elsewhere or is looking at (work-tabs.js closes a
  // forgotten one later)
  close: async (tabId, failed) => {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return 'gone';
    const rec = huellasWorkTabs.get(tabId);
    if (rec) {
      rec.endedAt = Date.now();
      rec.endedWithError = Boolean(failed);
      huellasWorkTabsSave();
    }
    if (failed) return 'left-to-look-at';
    if (t.pinned || huellasTabInGroup(t)) return 'taken';
    if (!/^https:\/\/gemini\.google\.com(\/|$)/i.test(t.url || '')) return 'elsewhere';
    const all = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
    if (all.length <= 1) return 'last-one';
    const win = await chrome.windows.get(t.windowId).catch(() => null);
    if (t.active && win && win.focused) return 'in-view';
    return huellasCloseWorkTab(tabId);
  },
};

const huellasLongChatId = (url) => {
  const m = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/([0-9a-zA-Z_-]{6,})/.exec(String(url || ''));
  return m ? m[1] : '';
};

// Where a tab is: somebody may have gone elsewhere with it, or Google may be asking to sign in
const huellasLongPlace = (tab) => {
  const at = String((tab && (tab.pendingUrl || tab.url)) || '');
  if (!at || /^https:\/\/gemini\.google\.com(\/|$)/i.test(at)) return 'gemini';
  return /^https:\/\/accounts\.google\.com\//i.test(at) ? 'sign-in' : 'elsewhere';
};

// The letters and numbers a text begins with: Gemini shows a question with its own spaces, breaks and marks
const huellasLongHead = (text) => String(text || '').replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 400);
// The first question of the chat on that page is this one: some piece of how it begins is there (a block of code is drawn
// with a heading of its own), or the line only it has, or it is as this page showed it when it went out (a long one goes up
// as a file). With nothing to compare, it is taken for it
const huellasLongOurs = (rec, look) => {
  const known = [rec.head, rec.shown].filter(Boolean);
  if (!known.length || !look.first || (rec.end && look.first.includes(huellasLongHead(rec.end)))) return true;
  // (what every question says at its end tells nothing)
  const own = (piece) => !String(rec.common || '').includes(piece);
  return known.some((k) => (k.match(/.{1,40}/gsu) || []).some((piece, i) => (piece.length >= 40 || !i) && own(piece) && look.first.includes(piece)));
};

// How many times «Start research» is pressed, half a minute apart, before it is left
const HUELLAS_LONG_STARTS = 20;

// Something of these is opening its tab or typing: the extension is not reloaded meanwhile (work-tabs.js)
const huellasLongBusy = () => huellasLongClaiming || Array.from(huellasLongAsks.values()).some((r) => r.phase === 'open' && !r.gone);

// Somebody took this tab to another chat: what is there is not ours
const huellasLongElsewhere = (rec, look) => {
  const chat = huellasLongChatId(look && look.url);
  return Boolean(chat && rec.chatUrl && chat !== huellasLongChatId(rec.chatUrl));
};

// The bar that was already there before asking stays there (Neon used up until tomorrow, say) and says nothing new
const huellasLongLimit = (rec, look) => (look.limitBar && look.limitText === rec.bar ? '' : look.limit);

function huellasLongSave() {
  const list = Array.from(huellasLongAsks.values()).filter((r) => !r.gone);
  return Promise.resolve(huellasLongWorld.save(list)).catch(() => {});
}

// ---------------------------------------------------------------- what comes next

// From what the page of a question already sent shows, what to do now. It only decides (`seen` is what it remembers of
// earlier looks), so every case can be tried without a browser.
function huellasLongNext(rec, look, now) {
  const SEC = 1000;
  const MIN = 60 * SEC;
  const s = { ...(rec.seen || {}) };
  const act = (what, why = '') => ({ act: what, why, seen: s });
  const ago = (t) => now - (Number(t) || 0);
  const wake = () => {
    s.wakes = (s.wakes || 0) + 1;
    s.wokenAt = now;
    return act('wake');
  };
  const reload = () => {
    s.reloads = (s.reloads || 0) + 1;
    s.reloadedAt = now;
    return act('reload');
  };

  if (now > rec.deadlineAt) {
    // (what is already whole gets a minute and a half to be read as any other)
    s.overAt = s.overAt || now;
    if ((look && (look.generating || look.browsing)) || ago(s.overAt) > 90 * SEC) return act('late');
  }

  if (!look) {
    s.blindAt = s.blindAt || now;
    if (ago(s.blindAt) > 10 * MIN) return act('lost', 'La página de Gemini dejó de contestar');
    if (ago(s.blindAt) > 90 * SEC) {
      // Before «Start research» a reload makes Gemini start all over in another chat (Video 34): it is only woken
      if (rec.phase === 'plan') {
        if (ago(s.wokenAt) > 60 * SEC) return wake();
      } else if (ago(s.reloadedAt) > 2 * MIN) return reload();
    }
    return act('wait');
  }
  s.blindAt = 0;

  if (look.blocked) {
    s.blockedAt = s.blockedAt || now;
    return ago(s.blockedAt) > 20 * SEC ? act('stop', look.blocked) : act('wait');
  }
  s.blockedAt = 0;
  // Gemini says it on a bar that goes away in a few seconds: once seen it counts, unless it writes after all, or the
  // investigation is under way (the last one of the day leaves its notice there)
  const going = Boolean(look.generating || look.browsing || look.panel || look.chip);
  // (a page loaded again shows its bars before the chat, and there may already be an answer in it)
  const unread = Boolean((rec.chatUrl && !look.turns) || (rec.phase === 'answer' && s.readLen));
  if (huellasLongLimit(rec, look) && !going && !unread) {
    s.limitAt = s.limitAt || now;
    s.limit = look.limit;
    s.limitText = look.limitText;
    // (the plan of an investigation is a text too, and the notice comes after it)
  } else if (going || (rec.phase === 'answer' && look.textLen)) s.limitAt = 0;
  if (s.limitAt) return ago(s.limitAt) > 6 * SEC ? act('limit', s.limitText || 'Gemini dice que hay demasiadas solicitudes') : act('wait');
  if (!look.turns) {
    // Gemini draws the chat a little after the page
    s.missingAt = s.missingAt || now;
    if (ago(s.missingAt) <= 60 * SEC) return act('wait');
    return rec.chatUrl ? act('reopen') : act('fail', 'El pedido no quedó guardado en el chat de Gemini');
  }
  s.missingAt = 0;

  const words = `${look.textLen}|${look.tail}|${look.reportLen}|${look.reportTail}`;
  if (words !== s.words) {
    s.words = words;
    s.wordsAt = now;
  }
  if (look.pageLen !== s.page) {
    s.page = look.pageLen;
    s.pageAt = now;
  }
  const working = Boolean(look.generating || look.browsing);
  s.idleAt = working ? 0 : s.idleAt || now;
  // how long it has been finished, as far as this page shows
  const still = s.idleAt ? Math.min(ago(s.idleAt), ago(s.wordsAt)) : 0;

  // A page that does not move at all: a hidden tab that is not drawn. Woken first; loaded again later (what Gemini writes is
  // kept on its side). An investigation goes on at Google with a still page: it is waited for until its time is over
  const start = () => {
    // (pressed that many times and something moves: it is under way, whatever the button says)
    if (going && (s.starts || 0) >= HUELLAS_LONG_STARTS) return act('researching');
    s.pressedAt = now;
    s.starts = (s.starts || 0) + 1;
    return s.starts > HUELLAS_LONG_STARTS ? act('fail', 'El plan está listo, pero «Start research» no responde') : act('start');
  };
  const stuck = (reloadAfter, maxReloads) => {
    const quiet = now - Math.max(s.pageAt, s.wordsAt, s.reloadedAt || 0);
    if (quiet > reloadAfter && (s.reloads || 0) < maxReloads) return reload();
    if (quiet > reloadAfter && rec.phase !== 'research') return act('fail', 'Gemini dejó de avanzar');
    if (quiet > 3 * MIN && ago(s.wokenAt) > 3 * MIN) return wake();
    return act('wait');
  };

  if (rec.phase === 'answer') {
    if (look.notice && !working) return still > 8 * SEC ? act('fail', look.notice) : act('wait');
    if (look.textLen && !working) {
      // the last line it was asked for says that it is whole
      if (rec.end && String(look.tail).includes(rec.end)) return still >= 5 * SEC ? act('finish') : act('wait');
      // Without it, it may be cut: the network went away in the middle, and the page stays as it was, with no «Stop». It is
      // loaded again. What it shows then is what was kept until that moment, and Gemini may still be writing: it is loaded
      // once more, and the same text twice is all there is
      if (still < (s.reloads || rec.resumed ? 90 : 30) * SEC) return act('wait');
      // (somebody who goes on asking in this chat is not left without what is half written)
      if (look.turns < 2 && s.readLen !== look.textLen && (s.reloads || 0) < 6) {
        s.readLen = look.textLen;
        return reload();
      }
      return act('finish');
    }
    return stuck(12 * MIN, 2);
  }

  if (rec.phase === 'plan') {
    if (look.startButton) {
      if (s.pressedAt && ago(s.pressedAt) < 30 * SEC) return act('wait');
      return start();
    }
    // (the button that opens the report is there from the start of the investigation: it had begun before this looked)
    if (look.browsing || look.panel || (look.chip && ago(rec.sentAt) > 20 * SEC)) return act('researching');
    if (look.notice && !working && still > 8 * SEC) return act('fail', look.notice);
    if (ago(rec.sentAt) > 20 * MIN) return act('fail', 'Gemini no escribió el plan de la investigación en 20 minutos');
    // the plan is sometimes written with no «Stop» button in sight (Video 35): not an answer until nothing moves for a while
    if (look.textLen >= 40 && still > 150 * SEC && ago(s.pageAt) > 150 * SEC) {
      return act('fail', 'Gemini contestó sin investigar: Deep Research no llegó a empezar');
    }
    if (now - Math.max(rec.sentAt, s.wokenAt || 0) > 150 * SEC && (s.wakes || 0) < 5) return wake();
    return act('wait');
  }

  // researching
  const pressMore = !(going && (s.starts || 0) >= HUELLAS_LONG_STARTS);
  if (look.startButton && pressMore && ago(rec.researchAt) > 8 * SEC && ago(s.pressedAt) > 30 * SEC) return start();
  if (!look.panel && look.chip && ago(s.chipAt) > 20 * SEC) {
    s.chipAt = now;
    return act('open-report');
  }
  if (look.notice && !working && !look.reportLen && still > 60 * SEC) return act('fail', look.notice);
  // The list of sources is drawn under a finished report. Without it, a page that was loaded again gets the text in pieces
  // and a pause between two looks like the end (Video 34: 11,830 of 68,000 characters)
  const enough = look.sources ? (look.reportActions ? 15 : 25) : s.reloads || rec.resumed ? 120 : 60;
  const whole = look.reportLen >= Math.max(1500, Math.round((rec.planLen || 0) * 1.3));
  if (whole && !working && ago(rec.researchAt) > 60 * SEC && still >= enough * SEC) return act('finish');
  // (it goes on being loaded, less often: the report of the «Titanic» may have come after the fourth and last time, and a
  // page that had stopped listening to Google showed nothing new for the 90 minutes left, 12/24/2026)
  // …but not while it starts: «Starting research…» may stand still for 10 or 15 minutes, and the four that ended on
  // 12/25/2026 were never loaded again. Until then it is only woken
  if (ago(rec.researchAt) < 20 * MIN) return stuck(Infinity, 0);
  return stuck((s.reloads || 0) < 4 ? 8 * MIN : 15 * MIN, Infinity);
}

// What the page of an investigation shows, for the log: what it was waiting for can be told afterwards
function huellasLongSees(look) {
  if (!look) return 'nada';
  const { hidden, turns, answers, textLen, pageLen, generating, browsing, panel, chip, startButton, reportLen, sources, notice } = look;
  return { hidden, turns, answers, textLen, pageLen, generating, browsing, panel, chip, startButton, reportLen, sources, notice };
}

// ---------------------------------------------------------------- one question, from its tab to its answer

const huellasLongName = (rec) => (rec.model === 'HELIUM' ? 'Helium' : 'Neon');

// What it is doing, for whoever waits on the Mac. Said at once when it changes and every 20 seconds otherwise.
async function huellasLongSay(rec, step, chars = 0) {
  const W = huellasLongWorld;
  const same = rec.said === step;
  if (same && W.now() - (rec.saidAt || 0) < 20 * 1000) return;
  // (the counter of a text being written changes on every look)
  if (!same && step.replace(/\d+/g, '') === String(rec.said || '').replace(/\d+/g, '') && W.now() - (rec.saidAt || 0) < 8 * 1000) return;
  rec.said = step;
  rec.saidAt = W.now();
  const r = await W.post('long-ask-progress', { id: rec.id, attempt: rec.attempt, step, chatUrl: rec.chatUrl, chars });
  if (r && r.forget) huellasLongDrop(rec, 'the Mac does not want it any more');
}

function huellasLongDrop(rec, why) {
  if (rec.gone) return;
  rec.gone = true;
  huellasLongWorld.log('dropped', { id: rec.id, why });
}

// What ended, on its way to the Mac: kept until the Mac says it has it
async function huellasLongSettle(rec, out) {
  rec.out = { id: rec.id, attempt: rec.attempt, model: rec.model, chatUrl: rec.chatUrl, note: rec.note || '', ...out };
  rec.phase = 'deliver';
  // a tab that needs a person stays where it is
  rec.keepTab = Boolean(out.stop);
  huellasLongWorld.log(out.ok ? 'answered' : 'failed', { id: rec.id, kind: rec.kind, model: rec.model, chars: (out.text || '').length, error: out.error, limit: out.limit });
  await huellasLongSave();
}

async function huellasLongSent(rec, look) {
  const W = huellasLongWorld;
  if (!rec.sentAt) {
    rec.sentAt = W.now();
    rec.deadlineAt = rec.sentAt + rec.ms;
  }
  if (huellasLongChatId(look.url)) rec.chatUrl = look.url.split(/[?#]/)[0];
  rec.shown = look.first || rec.shown || '';
  if (rec.researchAt) rec.phase = 'research';
  else rec.phase = rec.kind === 'research' ? 'plan' : 'answer';
  W.mark(rec, false);
  await huellasLongSave();
  await huellasLongSay(rec, rec.kind === 'research' ? 'Enviado: Gemini prepara el plan de la investigación' : `Enviado: ${huellasLongName(rec)} está pensando`);
}

// That tab is not ours any more; `theirs`: somebody uses it, and it is never closed
async function huellasLongLeave(rec, theirs) {
  await huellasLongWorld.release(rec.tabId);
  if (theirs) huellasLongWorld.letGo(rec.tabId);
  huellasLongWorld.unmark(rec);
  rec.tabId = 0;
}

// Its chat, in another tab: the one it had is somebody else's now, or does not show it
async function huellasLongReopen(rec, theirs = false) {
  huellasLongWorld.log('reopen', { id: rec.id, phase: rec.phase, theirs });
  await huellasLongLeave(rec, theirs);
  rec.phase = 'open';
  rec.resumed = true; // (what it shows when it opens may be only a part)
  return huellasLongSave();
}

// Its tab, the model and the text. One question at a time: Gemini counts how many arrive together, and the menus of
// several hidden tabs at once are the kind of work that chokes the Mac.
async function huellasLongOpen(rec) {
  const W = huellasLongWorld;
  const research = rec.kind === 'research';
  let tab = rec.tabId ? await W.tab(rec.tabId) : null;
  if (tab && huellasLongPlace(tab) === 'elsewhere') {
    await W.release(rec.tabId);
    W.unmark(rec);
    tab = null;
  }
  if (!tab) {
    rec.opens = (rec.opens || 0) + 1;
    if (rec.opens > 3) return huellasLongSettle(rec, { lost: true, error: 'Su pestaña de Gemini se cerró tres veces' });
    await huellasLongSay(rec, rec.chatUrl ? 'Abriendo su chat para leer la respuesta' : 'Abriendo su pestaña en Gemini');
    if (rec.gone) return undefined;
    rec.tabId = await W.openTab(rec.chatUrl || HUELLAS_LONG_NEW_CHAT);
    tab = { id: rec.tabId };
  }
  W.mark(rec, true);
  await huellasLongSave();

  // until the page is there, drawn and with its box
  let look = null;
  let blockedLooks = 0;
  for (let i = 0; i < 30 && !rec.gone; i++) {
    if (i % 5 === 0) await W.awake(rec.tabId, 'open', 8000);
    look = await W.step(rec.tabId, { step: 'look' }, 10000);
    if (look && look.blocked && ++blockedLooks >= 5) return huellasLongSettle(rec, { stop: true, error: look.blocked });
    if (look && look.composer && !look.blocked) break;
    tab = await W.tab(rec.tabId);
    if (!tab || huellasLongPlace(tab) === 'elsewhere') return undefined; // closed or taken meanwhile: another one on the next round
    if (huellasLongPlace(tab) === 'sign-in') return huellasLongSettle(rec, { stop: true, error: 'Gemini pide iniciar sesión en Chrome' });
    await W.sleep(1500);
  }
  if (rec.gone) return undefined;
  if (!look || !look.composer) return huellasLongSettle(rec, { lost: true, error: 'La página de Gemini no terminó de cargar' });

  // It went out, or was going out when this background stopped: Gemini draws a chat, and a message just sent, a little
  // after the page. It is never written again on top
  const looks = rec.chatUrl || rec.sentAt ? 30 : rec.pressedAt ? 12 : 0;
  for (let i = 0; i < looks && !look.turns && !rec.gone; i++) {
    await W.sleep(1500);
    look = (await W.step(rec.tabId, { step: 'look' }, 10000)) || look;
  }
  if (rec.gone) return undefined;
  // (another chat, or a chat with somebody else's question; at its own address there is nothing to compare. While it plans,
  // Gemini itself may move the investigation to another chat: the question in it is still this one)
  const moved = research && !rec.researchAt && look.turns && huellasLongOurs(rec, look);
  if ((huellasLongElsewhere(rec, look) && !moved) || (look.turns && !rec.chatUrl && !huellasLongOurs(rec, look))) return huellasLongReopen(rec, true);
  if (look.turns) return huellasLongSent(rec, look);
  if (rec.chatUrl || rec.sentAt) return huellasLongSettle(rec, { lost: true, noChat: true, error: 'El pedido no está en su chat de Gemini' });

  let prompt = huellasLongPrompts.get(rec.id);
  if (!prompt) {
    const r = await W.post('long-ask-claim', { id: rec.id, attempt: rec.attempt, hasAppWindow: true });
    if (r && r.forget) return huellasLongDrop(rec, r.error);
    if (!r || !r.ok) {
      await W.sleep(5000); // the Mac is starting: it is asked again on the next round
      return undefined;
    }
    prompt = r.ask.prompt;
    huellasLongPrompts.set(rec.id, prompt);
    // (given up for lost meanwhile: this is a new try, maybe with the other model)
    rec.attempt = r.ask.attempt;
    rec.model = r.ask.model;
    rec.level = r.ask.level;
  }

  await huellasLongSay(rec, `Eligiendo ${huellasLongName(rec)}${research ? ' con Deep Research' : ''}`);
  // (a Mac that has not been updated yet says no level)
  const level = rec.level || (research ? 'HIGH' : 'LOW');
  let ready = null;
  for (let i = 0; i < 2 && !(ready && ready.modelOk && ready.levelOk && ready.researchOk) && !rec.gone; i++) {
    if (i) await W.awake(rec.tabId, 'model', 8000);
    ready = await W.step(rec.tabId, { step: 'prepare', model: rec.model, level, research }, 90000);
  }
  if (rec.gone) return undefined;
  if (research && !(ready && ready.researchOk)) return huellasLongSettle(rec, { unsent: true, error: 'No se pudo activar Deep Research en la página de Gemini' });
  // (what the button of the models says at the end, with Deep Research already on: whether High is still there)
  if (research) W.log('prepared', { id: rec.id, model: rec.model, level, label: ready && ready.label });
  const levelName = level === 'HIGH' ? 'High' : level === 'MEDIUM' ? 'Medium' : 'Low';
  // Reviews (scripts, diffs, audits) also run through long-asks: never send without confirmed model AND thinking level
  // (12/28/2026). Check Gemini's quota banner first so an exhausted Neon still switches to Helium immediately.
  if (!(ready && ready.modelOk && ready.levelOk)) {
    const lookAfterPrep = (await W.step(rec.tabId, { step: 'look' }, 10000)) || look;
    if (rec.gone) return undefined;
    const usedUpNow =
      lookAfterPrep &&
      lookAfterPrep.limit === 'quota' &&
      (research || (rec.model === 'NEON' && !(ready && ready.modelOk)));
    if (lookAfterPrep && (lookAfterPrep.limit === 'requests' || usedUpNow)) {
      return huellasLongSettle(rec, { limit: lookAfterPrep.limit, error: lookAfterPrep.limitText });
    }
    const errMsg = !(ready && ready.modelOk)
      ? `No se pudo confirmar el modelo ${huellasLongName(rec)} en Gemini antes de enviar`
      : `No se pudo confirmar el nivel ${levelName} de ${huellasLongName(rec)} en Gemini antes de enviar`;
    return huellasLongSettle(rec, { unsent: true, error: errMsg });
  }
  rec.note = '';

  // Its pictures go up before the text, as in the documentary's orders: a question about a picture is no use without it
  let attached;
  if (rec.files && rec.files.length) {
    if (rec.attachedIn === rec.tabId) {
      // (cut halfway, they may already be in that box: it starts over in another tab, unless it did go out)
      look = await W.step(rec.tabId, { step: 'look' }, 10000);
      if (look && look.turns) return undefined;
      await W.close(rec.tabId, false);
      return huellasLongLeave(rec, false);
    }
    rec.attachedIn = rec.tabId;
    await huellasLongSave();
    await huellasLongSay(rec, 'Adjuntando la imagen');
    const up = await W.step(rec.tabId, { step: 'attach', files: rec.files }, 110000);
    if (rec.gone) return undefined;
    if (!up || !up.attached) return huellasLongSettle(rec, { unsent: true, error: 'No se pudo adjuntar la imagen en Gemini' });
    attached = up.chips || 0;
  }

  await huellasLongSay(rec, `Escribiendo el pedido (${prompt.length} caracteres)`);
  const fine = (b) => Boolean(b && (b.same || b.chip));
  let box = await W.step(rec.tabId, { step: 'put', prompt, attached }, 30000);
  if (box && box.sent) return undefined;
  if (!fine(box)) {
    await W.setText(rec.tabId, prompt);
    await W.sleep(800);
    box = await W.step(rec.tabId, { step: 'box', prompt, attached }, 15000);
  }
  if (!fine(box)) {
    W.log('box', { id: rec.id, chars: box && box.chars, want: prompt.length, lines: box && box.lines, chip: box && box.chip });
    return huellasLongSettle(rec, { unsent: true, error: 'No se pudo escribir el pedido en la caja de Gemini' });
  }
  if (!box.same) rec.head = ''; // (it goes up as a file: the chat will not show its words)

  look = (await W.step(rec.tabId, { step: 'look' }, 10000)) || look;
  // (Neon used up and not to be chosen: Helium's turn. If Neon could be chosen, the bar is about something else)
  const usedUp = look.limit === 'quota' && (research || (rec.model === 'NEON' && !(ready && ready.modelOk)));
  if (look.limit === 'requests' || usedUp) return huellasLongSettle(rec, { limit: look.limit, error: look.limitText });
  rec.bar = look.limitText;

  for (let press = 0; press < 3 && !rec.gone; press++) {
    // a long paste goes up as a file first: the button waits for it
    for (let i = 0; i < 30 && !(box && box.ready); i++) {
      await W.sleep(1000);
      box = await W.step(rec.tabId, { step: 'box', prompt }, 10000);
    }
    rec.pressedAt = W.now();
    await huellasLongSave();
    await W.step(rec.tabId, { step: 'send' }, 10000);
    // Gemini shows the message a second or more later in a hidden tab: a hasty second press sends it twice
    for (let i = 0; i < 12 && !rec.gone; i++) {
      await W.sleep(1000);
      look = await W.step(rec.tabId, { step: 'look' }, 10000);
      if (look && (look.turns || look.generating)) return huellasLongSent(rec, look);
      if (look && huellasLongLimit(rec, look)) return huellasLongSettle(rec, { limit: look.limit, error: look.limitText });
    }
    box = null;
  }
  if (rec.gone) return undefined;
  return huellasLongSettle(rec, { unsent: true, error: 'Gemini no llegó a enviar el pedido' });
}

async function huellasLongRead(rec, look, partial) {
  const W = huellasLongWorld;
  const r = await W.step(rec.tabId, { step: 'read', research: rec.phase === 'research' }, 45000);
  let text = String((r && r.text) || '').trim();
  if (r && r.sources && r.sources.length) {
    text += `\n\n## Fuentes\n\n${r.sources.map((x, i) => `${i + 1}. ${x.title ? `[${x.title}](${x.url})` : x.url}`).join('\n')}`;
  }
  // the page's own label has the last word on who answered
  const label = String((r && r.label) || (look && look.label) || '');
  if (/\bhelium\b/i.test(label) && !/\bneon\b/i.test(label)) rec.model = 'HELIUM';
  else if (/\bneon\b/i.test(label) && !/\bhelium\b/i.test(label)) rec.model = 'NEON';
  const notes = [rec.note];
  if (look && look.canvas && rec.kind !== 'research') notes.push('Gemini abrió un Canvas: lo que escribió allí no está en esta respuesta');
  rec.note = notes.filter(Boolean).join('. ');
  return { ok: !partial, text, label };
}

async function huellasLongWatch(rec) {
  const W = huellasLongWorld;
  const minutes = Math.round((W.now() - (rec.researchAt || rec.sentAt)) / 60000);
  await W.sleep(rec.phase === 'research' ? 12000 : W.now() - rec.sentAt < 2 * 60 * 1000 ? 2000 : 4000);
  if (rec.gone) return;
  // A Mac that slept: that time was not Gemini's (its looks are a few seconds apart)
  const asleep = rec.lookedAt ? W.now() - rec.lookedAt : 0;
  if (asleep > 3 * 60 * 1000) for (const k of ['sentAt', 'researchAt', 'deadlineAt']) if (rec[k]) rec[k] += asleep;
  rec.lookedAt = W.now();
  const tab = await W.tab(rec.tabId);
  if (!tab || huellasLongPlace(tab) !== 'gemini') {
    // closed, or gone to another site: what is there now is somebody else's, and nothing is done to it
    if (tab && huellasLongPlace(tab) === 'sign-in') return huellasLongSettle(rec, { stop: true, error: 'Gemini pide iniciar sesión en Chrome' });
    if (!rec.chatUrl) return huellasLongSettle(rec, { lost: true, error: 'Su pestaña de Gemini se cerró antes de tener dirección' });
    return huellasLongReopen(rec);
  }
  // (an investigation runs on Google's side: its page is only woken now and then)
  if (rec.phase !== 'research') await W.keepAwake(rec.tabId);
  const look = await W.step(rec.tabId, { step: 'look', research: rec.kind === 'research' });
  const chat = look ? huellasLongChatId(look.url) : '';
  // (sent a moment ago and with no address yet, or being answered right now: what it shows is the question, as Gemini draws
  // it. A chat somebody went to meanwhile has its answers already written)
  if (look && look.first && !rec.shown && !rec.chatUrl && (!chat || look.generating)) rec.shown = look.first;
  if (chat && chat !== huellasLongChatId(rec.chatUrl) && !(rec.chatUrl && rec.phase === 'plan' && !look.turns)) {
    // (while it plans, Gemini itself may move the investigation to another chat: the question in it is still this one)
    if (rec.chatUrl && (rec.phase !== 'plan' || !huellasLongOurs(rec, look))) return huellasLongReopen(rec, true);
    if (!huellasLongOurs(rec, look)) {
      await huellasLongLeave(rec, true);
      return huellasLongSettle(rec, { lost: true, error: 'Su pestaña pasó a otra conversación antes de tener dirección' });
    }
    rec.chatUrl = look.url.split(/[?#]/)[0];
    rec.said = '';
    await huellasLongSave();
  }
  if (look && look.turns > 1 && rec.phase === 'answer') rec.touched = true;

  const next = huellasLongNext(rec, look, W.now());
  rec.seen = next.seen;
  switch (next.act) {
    case 'start': {
      await huellasLongSay(rec, 'Plan listo: se pulsa «Start research»');
      const r = await W.step(rec.tabId, { step: 'start' }, 45000);
      if (!r || !r.started) return undefined; // again in half a minute, or somebody presses it
      rec.seen = { ...rec.seen, wakes: 0 };
    }
    // falls through
    case 'researching':
      if (rec.phase === 'plan') {
        rec.phase = 'research';
        rec.researchAt = W.now();
        rec.planLen = (look && look.textLen) || 0;
        await huellasLongSave();
        await W.release(rec.tabId);
      }
      return huellasLongSay(rec, 'Investigando');
    case 'wake':
      W.log('wake', { id: rec.id, phase: rec.phase, wakes: next.seen.wakes, sees: huellasLongSees(look) });
      await W.awake(rec.tabId, 'still', 10000);
      return undefined;
    case 'reload':
      W.log('reload', { id: rec.id, phase: rec.phase, reloads: next.seen.reloads, sees: huellasLongSees(look) });
      await huellasLongSave();
      await W.reload(rec.tabId);
      await W.sleep(5000);
      await W.awake(rec.tabId, 'reloaded', 15000);
      return undefined;
    case 'reopen':
      return huellasLongReopen(rec);
    case 'open-report':
      await W.step(rec.tabId, { step: 'open-report' });
      return undefined;
    case 'finish': {
      const out = await huellasLongRead(rec, look, false);
      if (out.text) return huellasLongSettle(rec, out);
      rec.emptyReads = (rec.emptyReads || 0) + 1;
      // (the answer is in its chat: what comes next is reading it there again)
      return rec.emptyReads >= 5 ? huellasLongSettle(rec, { lost: true, error: 'La respuesta de Gemini no se pudo leer' }) : undefined;
    }
    case 'late': {
      W.log('late', { id: rec.id, phase: rec.phase, sees: huellasLongSees(look) });
      const out = await huellasLongRead(rec, look, true);
      return huellasLongSettle(rec, {
        ...out,
        error: `Pasaron ${Math.round(rec.ms / 60000)} minutos sin terminar`,
        researching: rec.phase === 'research',
        late: true,
      });
    }
    case 'limit':
      return huellasLongSettle(rec, { limit: next.seen.limit, error: next.why });
    case 'stop':
      return huellasLongSettle(rec, { stop: true, error: next.why });
    case 'lost':
      return huellasLongSettle(rec, { lost: true, error: next.why });
    case 'fail': {
      const out = look && look.textLen > 200 ? await huellasLongRead(rec, look, true) : {};
      // (an investigation that never started is asked again)
      return huellasLongSettle(rec, { ...out, error: next.why, researching: rec.phase === 'research' && !(next.seen.starts > HUELLAS_LONG_STARTS) });
    }
    default:
      if (rec.phase === 'research') {
        const report = look && look.reportLen ? `, informe de ${look.reportLen} caracteres` : '';
        return huellasLongSay(rec, `Investigando: ${minutes} min${report}`, look ? look.reportLen : 0);
      }
      if (rec.phase === 'plan') return huellasLongSay(rec, 'Gemini prepara el plan de la investigación');
      return huellasLongSay(
        rec,
        look && look.textLen ? `${huellasLongName(rec)} escribe: ${look.textLen} caracteres` : `${huellasLongName(rec)} está pensando`,
        look ? look.textLen : 0
      );
  }
}

async function huellasLongRun(rec) {
  if (rec.running) return;
  rec.running = true;
  const W = huellasLongWorld;
  let trips = 0;
  while (!rec.gone) {
    try {
      if (rec.phase === 'deliver') {
        const r = await W.post('long-ask-result', rec.out);
        if (r && (r.ok || r.forget)) break;
        await W.sleep(r ? 30000 : 10000); // the Mac is restarting: the answer waits here
      } else if (rec.phase === 'open') {
        const turn = huellasLongTurn.then(() => (rec.gone ? undefined : huellasLongOpen(rec)));
        huellasLongTurn = turn.catch(() => {});
        await turn;
      } else {
        await huellasLongWatch(rec);
      }
      trips = 0;
    } catch (err) {
      const error = String((err && err.message) || err).slice(0, 200);
      W.log('trip', { id: rec.id, phase: rec.phase, error });
      if (++trips >= 5 && rec.phase !== 'deliver') await huellasLongSettle(rec, { lost: true, error });
      else await W.sleep(5000);
    }
  }
  // its tab goes before its mark: until then nobody else may take it
  if (rec.tabId) {
    await Promise.resolve(W.release(rec.tabId)).catch(() => {});
    if (!rec.touched) {
      const how = await Promise.resolve(W.close(rec.tabId, rec.keepTab)).catch(() => 'error');
      W.log('tab', { id: rec.id, how });
    }
  }
  W.unmark(rec);
  if (huellasLongAsks.get(rec.id) === rec) {
    huellasLongAsks.delete(rec.id);
    huellasLongPrompts.delete(rec.id);
  }
  rec.gone = true;
  await huellasLongSave();
}

// ---------------------------------------------------------------- the Mac's list, on every look (background.js)

function huellasLongFromServer(longAsks, presence, canClaim) {
  if (!longAsks) return;
  const wanted = new Map((longAsks.running || []).map((r) => [r.id, r.attempt]));
  for (const rec of huellasLongAsks.values()) {
    if (wanted.get(rec.id) === rec.attempt) rec.missed = 0;
    // cancelled, or given up for lost. Three looks in a row: one may have crossed with the claim
    else if (rec.phase !== 'deliver' && (rec.missed = (rec.missed || 0) + 1) >= 3) huellasLongDrop(rec, 'not on the list');
  }
  // the next one only when the last one has gone out: never several typing at once
  if (!canClaim || huellasLongClaiming || Array.from(huellasLongAsks.values()).some((r) => r.phase === 'open')) return;
  const next = (longAsks.pending || []).find((p) => p && p.id && !huellasLongAsks.has(p.id));
  if (!next) return;
  huellasLongClaiming = true;
  const W = huellasLongWorld;
  Promise.resolve(W.post('long-ask-claim', { id: next.id, hasAppWindow: presence.hasAppWindow, hasWorkspace: presence.hasWorkspace }))
    .then(async (r) => {
      if (!r || !r.ok) return;
      const { prompt, chatUrl, ...a } = r.ask;
      // (the time runs from when it is sent; until then, this is only so that nothing waits for ever)
      const rec = {
        ...a,
        chatUrl: chatUrl || '',
        resumed: Boolean(chatUrl),
        phase: 'open',
        tabId: 0,
        // what its chat begins with, the line its answer ends with, and what every question says at its end
        head: huellasLongHead(prompt),
        end: a.kind === 'research' ? '' : `FIN ${a.id}`,
        common: huellasLongHead(prompt.slice(a.promptChars || prompt.length)),
        claimedAt: W.now(),
        sentAt: 0,
        deadlineAt: W.now() + a.ms + 15 * 60 * 1000,
        seen: {},
      };
      huellasLongPrompts.set(rec.id, prompt);
      huellasLongAsks.set(rec.id, rec);
      await huellasLongSave();
      void huellasLongRun(rec);
    })
    .catch(() => {})
    .finally(() => {
      huellasLongClaiming = false;
    });
}

// What was going on when this background went away
async function huellasLongRestore() {
  const W = huellasLongWorld;
  const list = await Promise.resolve(W.load()).catch(() => []);
  const back = [];
  for (const old of list) {
    if (!old || !old.id || huellasLongAsks.has(old.id)) continue;
    const rec = { ...old, running: false, gone: false, missed: 0, said: '', resumed: true, lookedAt: 0, seen: { reloads: (old.seen && old.seen.reloads) || 0 } };
    huellasLongAsks.set(rec.id, rec);
    if (rec.tabId) W.mark(rec, false); // all of them, before anything else looks for a free tab
    back.push(rec);
  }
  for (const rec of back) {
    // Chrome gives its numbers to other tabs after a restart: only the tab that shows its chat, or the one it was opened in
    // while that chat has no address yet (or may still change: a plan)
    const tab = rec.tabId ? await W.tab(rec.tabId) : null;
    const url = String((tab && tab.url) || '');
    const sameChat = huellasLongChatId(url) && huellasLongChatId(url) === huellasLongChatId(rec.chatUrl);
    const mine = Boolean(sameChat || (/^https:\/\/gemini\.google\.com\//i.test(url) && (!rec.chatUrl || rec.phase === 'plan') && W.isWorkTab(rec.tabId)));
    if (!mine) {
      W.unmark(rec);
      rec.tabId = 0;
      if (rec.phase !== 'deliver') rec.phase = 'open';
    }
    W.log('resumed', { id: rec.id, phase: rec.phase, sameTab: mine });
    // (the Mac may have given it up for lost: with this it goes on, instead of being asked again. Each on its own: a Mac
    // that is starting takes its time to answer)
    const said = rec.phase !== 'deliver' ? huellasLongSay(rec, 'La extensión lo retoma') : null;
    void Promise.resolve(said)
      .catch(() => {})
      .then(() => huellasLongRun(rec));
  }
}

if (typeof chrome !== 'undefined' && chrome.storage) void huellasLongRestore();
