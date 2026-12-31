// Google Vids (docs.google.com/videos) as the video maker of the automatic production (12/15/2026).
//
// The Mac (server/geminiProduction.ts) sends one order per clip through the same queue as the Gemini orders, marked
// `vidsOrder: true`: the initial picture (a file of 05_Clips_Video), the prompt, the length chosen in Etapa 1 and the
// Vids document of the documentary (empty the first time: a new one is made with «Create AI videos»). This background
// drives that Vids tab with the debugger (no permission for docs.google.com is needed, the same way pictures are
// handed to Gemini):
//   AI video clip panel → «Animate» → «Add image» → the file → «Generation settings» (Omni, 1080p, Landscape or
//   Portrait 9:16, N s, checked on the button's label) → the prompt → «Generate» → the new <video> of the panel (a
//   usercontent address, read by the page itself with its cookies) → «Insert» → «Insert in new scene» (only inserted
//   clips stay in the document) → the MP4 goes to /api/gemini-prod/order-result.
// A refusal for Vids' usage limit comes back as `rateLimited`: the Mac then makes the rest of the videos in Gemini.
// Measured on 12/15/2026 (Video 35): 60-80 s per clip, 1920×1080, 9-40 MB; Vids did not notice the automation.

const HUELLAS_VIDS_HOME = 'https://docs.google.com/videos/u/0/';
// Whole order (tab, picture, settings, making and reading the clip) inside the Mac's 12 minutes
const HUELLAS_VIDS_MAX_MS = 9 * 60 * 1000;
// An order older than this was given up by the Mac (its time-out): not started any more
const HUELLAS_VIDS_STALE_MS = 11 * 60 * 1000;
// Vids saying no: sentences only (never a bare «policy» or «available»: the panel shows such notices by itself)
const HUELLAS_VIDS_FAIL_RE =
  /couldn.?t (?:generate|create|make)|can.?t (?:generate|create|make)|unable to (?:generate|create|make)|wasn.?t able to (?:generate|create|make)|something went wrong|failed to (?:generate|create)|violates?\b|goes against (?:our )?(?:terms|policies|guidelines)|against (?:our )?(?:terms|policies|guidelines)|try asking something else|try (?:a different|another) prompt|usage limit|limit (?:reached|exceeded)|reached (?:your|the) (?:\w+ )?limit|out of (?:credits|generations)|too many requests|a lot of requests|no se pudo (?:generar|crear)|va contra (?:nuestras )?(?:condiciones|pol[ií]ticas)|l[ií]mite de uso/i;
// …and of those, the ones about its usage limit (then the Mac makes the rest of the videos in Gemini)
const HUELLAS_VIDS_LIMIT_RE =
  /usage limit|limit (?:reached|exceeded)|reached (?:your|the) (?:\w+ )?limit|out of (?:credits|generations)|no (?:more )?(?:credits|generations) left|quota|too many requests|a lot of requests|l[ií]mite de uso|cuota/i;
// …and the ones about content/terms refusal (stop immediately, never retry or reword to bypass)
const HUELLAS_VIDS_POLICY_RE =
  /violates?\b|goes against (?:our )?(?:terms|policies|guidelines)|against (?:our )?(?:terms|policies|guidelines)|try asking something else|try (?:a different|another) prompt|va contra (?:nuestras )?(?:condiciones|pol[ií]ticas)/i;
const HUELLAS_VIDS_PORTRAIT_RATIO_RE = /(?:^|[\s_-])(9\s*[:x×]\s*16|portrait|vertical)(?:$|[\s_-])/i;

function huellasVidsOrientationSpec(rawAspectRatio) {
  const raw = String(rawAspectRatio || '').trim();
  const isPortrait = HUELLAS_VIDS_PORTRAIT_RATIO_RE.test(raw);
  return isPortrait
    ? {
        isPortrait: true,
        aspectRatio: '9:16',
        radioRe: '\\b(Portrait|Vertical|9\\s*:\\s*16)\\b',
        labelRe: /\b(Portrait|Vertical|9\s*:\s*16)\b/i,
        esLabel: 'vertical',
      }
    : {
        isPortrait: false,
        aspectRatio: '16:9',
        radioRe: '\\b(Landscape|Horizontal|16\\s*:\\s*9)\\b',
        labelRe: /\b(Landscape|Horizontal|16\s*:\s*9)\b/i,
        esLabel: 'horizontal',
      };
}

function huellasVidsSettingsMatch(settingsLabel, seconds, rawAspectRatio) {
  const s = String(settingsLabel || '');
  const orient = huellasVidsOrientationSpec(rawAspectRatio);
  return /1080p/i.test(s) && orient.labelRe.test(s) && new RegExp(`\\b${seconds} (?:seconds?|segundos?)\\b`, 'i').test(s);
}

// Detects when Google Vids locked the duration control because daily quota is exhausted (e.g. «You have 1s left»
// + «Exceeds your remaining quota» + slider disabled at 3s). Never falsely triggers when ×2/×3/×4 say «Exceeds your
// remaining quota» while ×1 at `wantedSeconds` still has enough remaining quota (remainingSec >= wantedSeconds).
function huellasVidsSettingsQuotaInfo(dialogText, slider, wantedSeconds) {
  const txt = String(dialogText || '');
  const want = Math.max(1, Number(wantedSeconds) || 8);
  const remMatch =
    txt.match(/\byou have\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)\s+left\b/i) ||
    txt.match(/\bte queda(?:n)?\s+(\d+(?:\.\d+)?)\s*(?:s|seg|segundos?)\b/i);
  const remainingSec = remMatch ? Number(remMatch[1]) : null;
  const hasExceeds =
    /exceeds your remaining quota|excede tu cuota restante|out of (?:credits|quota)|no remaining quota/i.test(txt);
  if (remainingSec !== null && Number.isFinite(remainingSec)) {
    if (remainingSec < want) {
      return {
        quotaExceeded: true,
        remainingSec,
        reason: `Cuota diaria de Google Vids agotada (quedan ${remainingSec} s y se necesitan ${want} s).`,
      };
    }
    return { quotaExceeded: false, remainingSec, reason: '' };
  }
  if (hasExceeds && slider && slider.disabled && Number(slider.value) !== want) {
    return {
      quotaExceeded: true,
      remainingSec: null,
      reason: `Cuota diaria de Google Vids agotada (duración bloqueada en ${slider.value} s y se necesitan ${want} s).`,
    };
  }
  return { quotaExceeded: false, remainingSec: null, reason: '' };
}

// Computes the exact click coordinates along a duration slider track for `targetSeconds` (used before Arrow keys only
// when the slider input actually spans the track: width > 64; in Material 3 Google Vids the <input type="range"> is
// a 48×48 overlay with opacity:0, so track-ratio clicking must be skipped there).
function huellasVidsSliderTargetPoint(slider, targetSeconds) {
  if (!slider || slider.disabled) return null;
  const min = Number(slider.min);
  const max = Number(slider.max);
  const left = Number(slider.left);
  const width = Number(slider.width);
  const y = Number(slider.y);
  const target = Number(targetSeconds);
  if (
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    !(max > min) ||
    !Number.isFinite(left) ||
    !Number.isFinite(width) ||
    !(width > 64) ||
    !Number.isFinite(y) ||
    !Number.isFinite(target)
  ) {
    return null;
  }
  const ratio = Math.min(1, Math.max(0, (target - min) / (max - min)));
  const inset = Math.min(8, Math.floor(width / 4));
  const usable = Math.max(0, width - inset * 2);
  return {
    x: Math.round(left + inset + ratio * usable),
    y: Math.round(y),
  };
}

function huellasVidsVideoOrientationOk(w, h, rawAspectRatio) {
  const width = Number(w) || 0;
  const height = Number(h) || 0;
  if (!(width > 0 && height > 0)) return true;
  const orient = huellasVidsOrientationSpec(rawAspectRatio);
  return orient.isPortrait ? height > width : width > height;
}

function huellasVidsPromptMatches(boxText, prompt) {
  const norm = (s) => String(s || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  const actual = norm(boxText);
  const expected = norm(prompt);
  return Boolean(expected) && actual === expected;
}

function huellasVidsCreateLineTracker(beforeArr) {
  const minCounts = new Map();
  const initialCounts = new Map();
  for (const raw of beforeArr || []) {
    const l = String(raw || '');
    const next = (minCounts.get(l) || 0) + 1;
    minCounts.set(l, next);
    initialCounts.set(l, next);
  }
  return { minCounts, initialCounts };
}

function huellasVidsNewLines(beforeArr, afterArr) {
  const counts = new Map();
  for (const raw of beforeArr || []) {
    const l = String(raw || '');
    counts.set(l, (counts.get(l) || 0) + 1);
  }
  const added = [];
  for (const raw of afterArr || []) {
    const l = String(raw || '');
    const rem = counts.get(l) || 0;
    if (rem > 0) {
      counts.set(l, rem - 1);
    } else {
      added.push(l);
    }
  }
  return added;
}

const HUELLAS_VIDS_TAINTED_STORAGE_KEY = 'huellasVidsTaintedDocs';
const HUELLAS_VIDS_CHURN_GRACE_MS = 1000;
const huellasVidsTaintedDocs = new Set();
let huellasVidsTaintedLoadPromise = null;

function huellasVidsDocIdOf(url) {
  const m = String(url || '').match(/\/videos\/d\/([\w-]{20,})/);
  return m ? m[1] : '';
}

async function huellasVidsEnsureTaintedLoaded() {
  if (!huellasVidsTaintedLoadPromise) {
    huellasVidsTaintedLoadPromise = (async () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function') {
          const stored = await chrome.storage.local.get(HUELLAS_VIDS_TAINTED_STORAGE_KEY);
          const list = stored && Array.isArray(stored[HUELLAS_VIDS_TAINTED_STORAGE_KEY]) ? stored[HUELLAS_VIDS_TAINTED_STORAGE_KEY] : [];
          for (const id of list) {
            if (typeof id === 'string' && id.length >= 20) huellasVidsTaintedDocs.add(id);
          }
        }
      } catch {}
    })();
  }
  return huellasVidsTaintedLoadPromise;
}

async function huellasVidsIsDocTainted(urlOrId) {
  const id = huellasVidsDocIdOf(urlOrId) || (String(urlOrId || '').length >= 20 && /^[\w-]+$/.test(String(urlOrId || '')) ? String(urlOrId) : '');
  if (!id) return false;
  await huellasVidsEnsureTaintedLoaded();
  return huellasVidsTaintedDocs.has(id);
}

async function huellasVidsMarkDocTainted(urlOrId) {
  const id = huellasVidsDocIdOf(urlOrId) || (String(urlOrId || '').length >= 20 && /^[\w-]+$/.test(String(urlOrId || '')) ? String(urlOrId) : '');
  if (!id) return '';
  await huellasVidsEnsureTaintedLoaded();
  huellasVidsTaintedDocs.delete(id);
  huellasVidsTaintedDocs.add(id);
  const capped = Array.from(huellasVidsTaintedDocs).slice(-100);
  huellasVidsTaintedDocs.clear();
  for (const x of capped) huellasVidsTaintedDocs.add(x);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
      await chrome.storage.local.set({ [HUELLAS_VIDS_TAINTED_STORAGE_KEY]: capped });
    }
  } catch {}
  return id;
}

// Identifies progress and refusal lines belonging to the CURRENT generation:
// 1) lowers minCounts whenever a pre-existing notice disappears mid-generation (catches 1 -> 0 -> 1 in-place reuse);
// 2) flags any line whose count exceeds minCounts (catches appended cards and repeated identical refusals);
// 3) flags refusal lines captured by the generation's MutationObserver strictly AFTER Generate was clicked (ignoring
//    pre-click events, and applying the <1 s click/fold UI churn grace ONLY to text that ALREADY existed before Generate
//    with unchanged count — never discarding a brand-new alert even if it appears at 300 ms and disappears before poll 1).
function huellasVidsInspectGenerationLines(tracker, currentLines, mutatedEvents, isPromptText, opts) {
  const watchStartedAt = Number(opts && opts.watchStartedAt) || 0;
  const rawGrace = opts && opts.minMutatedDeltaMs;
  const churnGraceMs = Number.isFinite(Number(rawGrace)) && rawGrace !== undefined ? Number(rawGrace) : HUELLAS_VIDS_CHURN_GRACE_MS;
  const curList = Array.isArray(currentLines) ? currentLines : [];
  const curCounts = new Map();
  for (const raw of curList) {
    const l = String(raw || '');
    curCounts.set(l, (curCounts.get(l) || 0) + 1);
  }
  for (const [line, prevMin] of tracker.minCounts.entries()) {
    const cur = curCounts.get(line) || 0;
    if (cur < prevMin) tracker.minCounts.set(line, cur);
  }
  const activeNewLines = [];
  const seenNew = new Set();
  for (const [line, cur] of curCounts.entries()) {
    const base = tracker.minCounts.get(line) || 0;
    if (cur > base && !isPromptText(line) && !seenNew.has(line)) {
      seenNew.add(line);
      activeNewLines.push(line);
    }
  }
  const failCandidates = [...activeNewLines];
  const seenFail = new Set(activeNewLines);
  for (const ev of mutatedEvents || []) {
    const line = String((ev && ev.line) || '').trim();
    if (!line || isPromptText(line)) continue;
    const evAt = Number(ev && ev.at) || 0;
    if (watchStartedAt > 0 && evAt > 0 && evAt < watchStartedAt) continue;
    const stillVisible = curCounts.has(line);
    const countIncreased = (curCounts.get(line) || 0) > (tracker.minCounts.get(line) || 0);
    const existedBefore = ((tracker.initialCounts ? tracker.initialCounts.get(line) : tracker.minCounts.get(line)) || 0) > 0;
    if (existedBefore && !countIncreased && watchStartedAt > 0 && evAt > 0 && evAt - watchStartedAt < churnGraceMs) continue;
    if (stillVisible && !seenNew.has(line)) {
      seenNew.add(line);
      activeNewLines.push(line);
    }
    if ((stillVisible || Boolean(ev && ev.isAlert)) && !seenFail.has(line)) {
      seenFail.add(line);
      failCandidates.push(line);
    }
  }
  const progress = activeNewLines.find((l) => /\d+\s*%/.test(l)) || '';
  const policyFail = failCandidates.find((l) => l.length < 400 && HUELLAS_VIDS_POLICY_RE.test(l)) || '';
  const limitFail = failCandidates.find((l) => l.length < 400 && HUELLAS_VIDS_LIMIT_RE.test(l)) || '';
  const otherFail = failCandidates.find((l) => l.length < 400 && HUELLAS_VIDS_FAIL_RE.test(l)) || '';
  const fail = policyFail || limitFail || otherFail;
  const contentRefused = Boolean(policyFail);
  const rateLimited = !contentRefused && Boolean(limitFail);
  return { progress, fail, contentRefused, rateLimited, activeNewLines };
}

const HUELLAS_VIDS_MAX_CONCURRENT = 3;
const huellasVidsQueue = [];
let huellasVidsActiveCount = 0;
let huellasVidsBusy = false;
const huellasVidsActiveTabIds = new Set();
// Tabs with an in-flight or unfinished close (e.g. timed out past 12 s on «Leave site?»): excluded from reuse until confirmed closed.
const huellasVidsClosingTabIds = new Set();
if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener((removedTabId) => {
    huellasVidsClosingTabIds.delete(removedTabId);
  });
}
const huellasVidsActiveDocIds = new Set();
const huellasVidsActiveCommandIds = new Set();
const huellasVidsActiveCaps = new Map();
const huellasVidsActiveWorkers = new Set();
let huellasVidsNextWorkerSeq = 0;

function huellasVidsConcurrencyCap(cmd) {
  const raw = cmd && cmd.maxConcurrent;
  if (raw === undefined || raw === null || raw === '') return HUELLAS_VIDS_MAX_CONCURRENT;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return HUELLAS_VIDS_MAX_CONCURRENT;
  return Math.max(1, Math.min(HUELLAS_VIDS_MAX_CONCURRENT, n));
}

function huellasVidsPickNextRunnableIndex() {
  let activeMinCap = HUELLAS_VIDS_MAX_CONCURRENT;
  for (const c of huellasVidsActiveCaps.values()) {
    if (c < activeMinCap) activeMinCap = c;
  }
  for (let i = 0; i < huellasVidsQueue.length; i++) {
    const cmd = huellasVidsQueue[i];
    if (!cmd) return { index: i, reservedDocId: '' };
    if (Number(cmd.createdAt) && Date.now() - Number(cmd.createdAt) > HUELLAS_VIDS_STALE_MS) {
      return { index: i, reservedDocId: '', stale: true };
    }
    const cap = Math.min(activeMinCap, huellasVidsConcurrencyCap(cmd));
    // Never let a later higher-cap order bypass an earlier lower-cap order (prevents starvation & respects server scale-down)
    if (huellasVidsActiveCount >= cap) return null;
    const rawDocId = huellasVidsDocIdOf(cmd.vidsDocUrl);
    const wantsFresh = Boolean(cmd.freshDoc) || !rawDocId || huellasVidsTaintedDocs.has(rawDocId);
    if (!wantsFresh && huellasVidsActiveDocIds.has(rawDocId)) continue;
    return { index: i, reservedDocId: wantsFresh ? '' : rawDocId, cap: huellasVidsConcurrencyCap(cmd), stale: false };
  }
  return null;
}

function huellasRunVidsOrder(cmd) {
  const cmdId = String((cmd && cmd.commandId) || '').trim();
  if (cmdId && (huellasVidsActiveCommandIds.has(cmdId) || huellasVidsQueue.some((q) => String((q && q.commandId) || '').trim() === cmdId))) {
    huellasDebugLog('vids:order-duplicate-ignored', { commandId: cmdId });
    return;
  }
  huellasVidsQueue.push(cmd);
  huellasVidsPump();
}

function huellasVidsPump() {
  while (huellasVidsActiveCount < HUELLAS_VIDS_MAX_CONCURRENT && huellasVidsQueue.length > 0) {
    const picked = huellasVidsPickNextRunnableIndex();
    if (!picked) break;
    const [cmd] = huellasVidsQueue.splice(picked.index, 1);
    if (!cmd) continue;
    if (picked.stale || (Number(cmd.createdAt) && Date.now() - Number(cmd.createdAt) > HUELLAS_VIDS_STALE_MS)) {
      huellasDebugLog('vids:order-stale', { commandId: cmd.commandId });
      continue;
    }
    const workerSeq = ++huellasVidsNextWorkerSeq;
    const cmdId = String(cmd.commandId || '').trim();
    if (cmdId) huellasVidsActiveCommandIds.add(cmdId);
    if (picked.reservedDocId) huellasVidsActiveDocIds.add(picked.reservedDocId);
    huellasVidsActiveCaps.set(workerSeq, picked.cap || HUELLAS_VIDS_MAX_CONCURRENT);
    huellasVidsActiveCount += 1;
    huellasVidsBusy = true;
    const startedInParallel = huellasVidsActiveCount > 1;
    const workerPromise = huellasVidsRunWorker(cmd, {
      workerSeq,
      cmdId,
      reservedDocId: picked.reservedDocId,
      startedInParallel,
    }).finally(() => {
      huellasVidsActiveWorkers.delete(workerPromise);
    });
    huellasVidsActiveWorkers.add(workerPromise);
  }
}

async function huellasVidsDrain() {
  huellasVidsPump();
  while (huellasVidsActiveWorkers.size > 0) {
    await Promise.all(Array.from(huellasVidsActiveWorkers));
    huellasVidsPump();
  }
}

async function huellasVidsRunWorker(cmd, slot = {}) {
  const t0 = Date.now();
  const cmdId = String((slot && slot.cmdId) || (cmd && cmd.commandId) || '').trim();
  // Separate ALL reserved tabs (released from huellasVidsActiveTabIds in finally) from tabs CREATED by this worker
  // (the ONLY tabs this worker is ever allowed to close — never a pre-existing tab opened by another task).
  const reservedTabIds = new Set();
  const createdTabIds = new Set();
  const closedTabIds = new Set();
  const ownedDocIds = new Set();
  if (slot && slot.reservedDocId) ownedDocIds.add(slot.reservedDocId);
  let ownsFreshTab = false;
  let ranInParallel = Boolean((slot && slot.startedInParallel) || huellasVidsActiveCount > 1);
  let ctx = { docUrl: '', reservedTabIds, createdTabIds, closedTabIds, ownedDocIds, tabClosed: false };
  let out = { ok: false, error: 'Vids no hizo el video.' };
  let hasVideoToDeliver = false;
  let postDelivered = false;
  try {
    ownsFreshTab = Boolean(cmd && cmd.freshDoc) || !huellasVidsDocIdOf(cmd && cmd.vidsDocUrl);
    const willCloseOnFinish = Boolean((cmd && (cmd.freshDoc || cmd.closeTabAfter)) || (ownsFreshTab && ranInParallel));
    if (!(await huellasVidsCheckOrderAlive(cmdId))) {
      huellasDebugLog('vids:order-cancelled', { commandId: cmd && cmd.commandId, stage: 'before-start' });
      out = { ok: false, cancelled: true, error: 'Pedido cancelado por el servidor.' };
    } else {
      try {
        out = await huellasVidsMakeClip(cmd, ctx, { deferClose: true, willCloseTab: willCloseOnFinish, ownsFreshTab });
      } catch (e) {
        out = { ok: false, error: `Vids: ${String((e && e.message) || e).slice(0, 300)}` };
      }
    }
    if (huellasVidsActiveCount > 1) ranInParallel = true;
    // A step before «Generate» failed (nothing was made yet): once more at once, in the same document/tab held exclusively
    // by this worker. The first order of a freshly opened Vids tab failed 9 times in 13 while the editor was still settling.
    if (!out.ok && ctx.tabId && !ctx.generated && !out.rateLimited && !out.contentRefused && !out.cancelled && !ctx.tabClosed && Date.now() - t0 < 2 * 60 * 1000) {
      huellasDebugLog('vids:retry-before-generate', { commandId: cmd.commandId, error: String(out.error || '').slice(0, 120), freshTab: Boolean(ctx.freshTab) });
      await sleep(5000);
      if (!(await huellasVidsCheckOrderAlive(cmdId))) {
        huellasDebugLog('vids:order-cancelled', { commandId: cmd.commandId, stage: 'before-retry' });
        out = { ok: false, cancelled: true, error: 'Pedido cancelado por el servidor.' };
      } else {
        const ctx2 = {
          docUrl: ctx.docUrl || '',
          tabId: ctx.tabId,
          workTab: ctx.workTab,
          reservedTabIds,
          createdTabIds,
          closedTabIds,
          ownedDocIds,
          tabClosed: Boolean(ctx.tabClosed),
        };
        try {
          out = await huellasVidsMakeClip(
            { ...cmd, freshDoc: false, vidsDocUrl: ctx.docUrl || cmd.vidsDocUrl },
            ctx2,
            { deferClose: true, reuseTabId: ctx.tabId, willCloseTab: Boolean((cmd && (cmd.freshDoc || cmd.closeTabAfter)) || (ownsFreshTab && ranInParallel)), ownsFreshTab }
          );
        } catch (e) {
          out = { ok: false, error: `Vids: ${String((e && e.message) || e).slice(0, 300)}` };
        }
        ctx = { ...ctx2, docUrl: ctx2.docUrl || ctx.docUrl };
        if (huellasVidsActiveCount > 1) ranInParallel = true;
      }
    }
    const docUrl = out.docUrl || ctx.docUrl || '';
    const docInvalidated = Boolean(out.contentRefused);
    const cancelled = Boolean(out.cancelled);
    const parts = out.ok && Array.isArray(out.parts) ? out.parts : null;
    hasVideoToDeliver = Boolean(parts && parts.length);
    // Deliver the result to the Mac BEFORE closing created tabs so a slow «Leave site?» prompt on tab close
    // can NEVER block or delay handing over an already-read MP4.
    huellasDebugLog('vids:order-end', {
      commandId: cmd.commandId,
      ok: Boolean(out.ok),
      error: String(out.error || '').slice(0, 200),
      rateLimited: Boolean(out.rateLimited),
      contentRefused: Boolean(out.contentRefused),
      cancelled,
      vidsDocInvalidated: docInvalidated,
      bytes: out.size || 0,
      inserted: out.inserted,
      docUrl: docInvalidated || cancelled ? '' : docUrl,
      parallel: ranInParallel,
      ms: Date.now() - t0,
    });
    postDelivered = Boolean(
      await huellasVidsPostResult(
        {
          commandId: String(cmd.commandId || ''),
          docId: String(cmd.docId || ''),
          kind: 'VIDS',
          ok: hasVideoToDeliver,
          error: hasVideoToDeliver ? '' : String(out.error || 'Vids no hizo el video.'),
          rateLimited: Boolean(out.rateLimited),
          contentRefused: Boolean(out.contentRefused),
          cancelled,
          vidsDocInvalidated: docInvalidated,
          vidsDocUrl: docInvalidated || cancelled ? '' : docUrl,
        },
        parts
      )
    );
    if (hasVideoToDeliver && !postDelivered) {
      huellasDebugLog('vids:post-failed-tab-kept', {
        commandId: cmd.commandId,
        docUrl,
        tabIds: Array.from(createdTabIds),
        bytes: out.size || 0,
      });
    }
  } finally {
    const docInvalidatedFinal = Boolean(out && out.contentRefused);
    const cancelledFinal = Boolean(out && out.cancelled);
    const deliveryUnconfirmed = hasVideoToDeliver && !postDelivered;
    const shouldCloseFinal =
      !deliveryUnconfirmed &&
      Boolean((cmd && (cmd.freshDoc || cmd.closeTabAfter)) || docInvalidatedFinal || cancelledFinal || (ownsFreshTab && ranInParallel));
    // Close ONLY work tabs CREATED by this worker (via huellasCloseWorkTab + bounded timeout) AFTER the Mac confirms receipt
    // of any generated video, freeing Chrome memory without ever losing an undelivered clip or closing another task's tab.
    if (shouldCloseFinal && createdTabIds.size > 0) {
      const closedIds = [];
      const closeOutcomes = {};
      for (const tid of Array.from(createdTabIds)) {
        if (!closedTabIds.has(tid) && typeof huellasWorkTabs !== 'undefined' && huellasWorkTabs.has(tid)) {
          const outcome = await huellasVidsCloseTab(tid);
          closeOutcomes[tid] = outcome;
          if (outcome === 'closed' || outcome === 'closed-after-question') {
            closedTabIds.add(tid);
            closedIds.push(tid);
          }
        }
      }
      if (closedIds.length > 0) ctx.tabClosed = true;
      if (Object.keys(closeOutcomes).length > 0) {
        huellasDebugLog('vids:tab-closed', {
          commandId: cmd && cmd.commandId,
          tabIds: closedIds,
          outcomes: closeOutcomes,
          freshDoc: Boolean(cmd && cmd.freshDoc),
          parallel: ranInParallel,
        });
      }
    }
    for (const tid of reservedTabIds) huellasVidsActiveTabIds.delete(tid);
    for (const tid of createdTabIds) huellasVidsActiveTabIds.delete(tid);
    for (const did of ownedDocIds) huellasVidsActiveDocIds.delete(did);
    if (cmdId) huellasVidsActiveCommandIds.delete(cmdId);
    if (slot && slot.workerSeq) huellasVidsActiveCaps.delete(slot.workerSeq);
    huellasVidsActiveCount = Math.max(0, huellasVidsActiveCount - 1);
    huellasVidsBusy = huellasVidsActiveCount > 0;
    huellasVidsPump();
  }
}

// Ask the Mac whether this order is still live (false when the server aborted the batch on a fatal error,
// e.g. usage limit on a sibling worker). Fail-open on network/server hiccup or older server without this route.
async function huellasVidsCheckOrderAlive(commandId) {
  const id = String(commandId || '').trim();
  if (!id || typeof fetch !== 'function') return true;
  let ctrl = null;
  let timer = null;
  try {
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      timer = setTimeout(() => {
        try {
          ctrl.abort();
        } catch {}
      }, 2500);
    }
    const r = await fetch(`http://localhost:4200/api/gemini-prod/order-alive?commandId=${encodeURIComponent(id)}`, {
      method: 'GET',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!r || !r.ok) return true;
    const data = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
    if (data && data.ok === true && data.alive === false) return false;
    return true;
  } catch {
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The clip travels as the base64 pieces read from the page, inside a Blob: never one giant string in memory
async function huellasVidsPostResult(payload, parts) {
  const head = JSON.stringify(payload).slice(0, -1);
  const body = parts && parts.length ? new Blob([head, ',"dataUrl":"data:video/mp4;base64,', ...parts, '"}']) : `${head}}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch('http://localhost:4200/api/gemini-prod/order-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      if (r.ok) return true;
    } catch {}
    await sleep(2000 * (attempt + 1));
  }
  return false;
}

// ---------------------------------------------------------------- debugger plumbing
function huellasVidsCdp(tabId, method, params, timeoutMs = 20000) {
  let timer = null;
  return Promise.race([
    chrome.debugger.sendCommand({ tabId }, method, params || {}),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${method}: sin respuesta`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function huellasVidsAttach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(String((e && e.message) || e))) throw new Error(`no se pudo tomar la pestaña de Vids (${String((e && e.message) || e).slice(0, 120)})`);
  }
  // drawn and "focused" while it works in the background (a hidden page does not finish its work)
  await huellasVidsCdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 5000).catch(() => {});
  await huellasVidsCdp(tabId, 'Page.enable', {}, 5000).catch(() => {});
}
let HUELLAS_VIDS_CLOSE_TAB_TIMEOUT_MS = 12000;

function huellasVidsDisarmBeforeUnload() {
  try {
    window.onbeforeunload = null;
    window.addEventListener(
      'beforeunload',
      (e) => {
        try {
          e.stopImmediatePropagation();
        } catch {}
      },
      true
    );
  } catch {}
  return true;
}

// Close a Vids work tab safely without ever hanging on «Leave site?» (beforeunload):
// prefers work-tabs.js's huellasCloseWorkTab(id) (clears beforeunload + accepts dialog via debugger),
// falls back to chrome.tabs.remove only when work-tabs.js is absent (e.g. isolated unit tests),
// and keeps the tab excluded in huellasVidsClosingTabIds until closure is actually confirmed so a late close
// past timeout can NEVER interrupt another worker that might otherwise reuse the tab.
async function huellasVidsCloseTab(tabId, timeoutMs = HUELLAS_VIDS_CLOSE_TAB_TIMEOUT_MS) {
  const id = Number(tabId) || 0;
  if (!(id > 0)) return 'invalid';
  huellasVidsClosingTabIds.add(id);
  let timer = null;
  const closePromise = (async () => {
    let outcome = 'unavailable';
    if (typeof huellasCloseWorkTab === 'function') {
      outcome = await huellasCloseWorkTab(id).catch(() => 'error');
    } else if (typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.remove === 'function') {
      outcome = await chrome.tabs
        .remove(id)
        .then(() => 'closed')
        .catch(() => 'error');
    }
    if (outcome === 'closed' || outcome === 'closed-after-question') {
      huellasVidsClosingTabIds.delete(id);
    } else {
      const stillThere =
        typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.get === 'function'
          ? await chrome.tabs.get(id).catch(() => null)
          : null;
      if (!stillThere) huellasVidsClosingTabIds.delete(id);
    }
    return outcome;
  })();
  try {
    return await Promise.race([
      closePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function huellasVidsDetach(tabId) {
  await huellasVidsCdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 3000).catch(() => {});
  let timer = null;
  try {
    await Promise.race([
      chrome.debugger.detach({ tabId }).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 4000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function huellasVidsEval(tabId, fn, arg, awaitPromise = false, timeoutMs = 20000) {
  const expression = `(${fn.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`;
  const r = await huellasVidsCdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, timeoutMs);
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`página de Vids: ${String((d.exception && d.exception.description) || d.text || 'error').slice(0, 200)}`);
  }
  return r && r.result ? r.result.value : undefined;
}
async function huellasVidsClickAt(tabId, x, y) {
  const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
  await huellasVidsCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y }, 5000);
  await sleep(60);
  await huellasVidsCdp(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed' }, 5000);
  await sleep(50);
  await huellasVidsCdp(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' }, 5000);
}
async function huellasVidsKey(tabId, key, code, vk, modifiers = 0, commands = null) {
  const p = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await huellasVidsCdp(tabId, 'Input.dispatchKeyEvent', { ...p, type: 'rawKeyDown', ...(commands ? { commands } : {}) }, 5000);
  await huellasVidsCdp(tabId, 'Input.dispatchKeyEvent', { ...p, type: 'keyUp' }, 5000);
}

// ---------------------------------------------------------------- what the page shows (runs in the page)
// One function for every look at the page: `q.op` says what to find. Element positions come back in CSS pixels.
function huellasVidsPage(q) {
  const vis = (e) => {
    if (!e) return false;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(e);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  };
  const center = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };
  const label = (e) => String(e.getAttribute('aria-label') || '').trim();
  const text = (e) => String(e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const box = () => Array.from(document.querySelectorAll('[role=textbox][contenteditable=true]')).find((e) => /^Add your image|describe|^Specify how/i.test(label(e)) && vis(e));
  // the panel: the first tall container above the prompt box that also holds the Create / Edit / Animate / Extend
  // tabs (its «AI video clip» title sits elsewhere: 12/15/2026, the first live order found no «Add image»)
  const panel = () => {
    let e = box();
    for (let i = 0; i < 25 && e; i++, e = e.parentElement) {
      if (e.getBoundingClientRect().height >= 450 && e.querySelector('[role=tab]')) return e;
    }
    return null;
  };
  const buttons = (root) => Array.from((root || document).querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=menuitemradio],[role=radio],[role=option]')).filter(vis);
  const panelVideos = () => {
    const p = panel();
    const left = p ? p.getBoundingClientRect().x - 5 : window.innerWidth * 0.55;
    return Array.from(document.querySelectorAll('video'))
      .filter((v) => String(v.currentSrc || v.src || '') && v.getBoundingClientRect().x >= left)
      .map((v) => {
        const r = v.getBoundingClientRect();
        const card = v.closest('[role=group]');
        return {
          src: String(v.currentSrc || v.src),
          dur: Number(v.duration) || 0,
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: v.videoWidth || 0,
          h: v.videoHeight || 0,
          card: card ? label(card).slice(0, 160) : '',
        };
      });
  };
  const settingsButton = () => buttons().find((b) => /^Generation settings/i.test(label(b)));
  const dialog = () => Array.from(document.querySelectorAll('[role=dialog]')).find((d) => /Generation settings/i.test(label(d)) && vis(d));

  switch (q.op) {
    case 'state': {
      const b = box();
      const tabs = buttons().filter((e) => e.getAttribute('role') === 'tab');
      const mode = tabs.find((t) => t.getAttribute('aria-selected') === 'true' || t.getAttribute('aria-pressed') === 'true');
      const gen = buttons().find((e) => label(e) === 'Generate');
      const preview = Array.from(document.querySelectorAll('img')).find((i) => /Uploaded image preview/i.test(i.getAttribute('alt') || '') && vis(i));
      const sb = settingsButton();
      return {
        url: location.href,
        ready: document.readyState === 'complete',
        panel: Boolean(b),
        mode: mode ? text(mode) : '',
        boxText: b ? text(b) : '',
        preview: Boolean(preview && preview.complete && preview.naturalWidth > 0),
        settings: sb ? label(sb) : '',
        genEnabled: Boolean(gen && !gen.disabled && gen.getAttribute('aria-disabled') !== 'true'),
        dialog: Boolean(dialog()),
      };
    }
    case 'removeImages': {
      // the picture's «Remove image» button only shows on hover (opacity 0): clicked straight in the page
      const rms = Array.from(document.querySelectorAll('button,[role=button]')).filter((e) => /^Remove image/i.test(label(e)));
      rms.forEach((e) => e.click());
      return rms.length;
    }
    case 'boxCenter': {
      const b = box();
      return b ? center(b) : null;
    }
    case 'find': {
      // q.by: 'label' (exact aria-label), 'labelStart', 'text' (exact text), 'textRe' (regex on text or label); q.role
      const re = q.re ? new RegExp(q.re, 'i') : null;
      const scope = q.inDialog ? dialog() : q.inPanel ? panel() || document : document;
      if (!scope) return null;
      const list = buttons(scope).filter((e) => !q.role || e.getAttribute('role') === q.role);
      const hit = list.find((e) =>
        q.by === 'label'
          ? label(e) === q.value
          : q.by === 'labelStart'
          ? label(e).toLowerCase().startsWith(String(q.value).toLowerCase())
          : q.by === 'text'
          ? text(e) === q.value
          : re
          ? re.test(text(e)) || re.test(label(e))
          : false
      );
      if (!hit) return null;
      return { ...center(hit), label: label(hit), text: text(hit).slice(0, 60), disabled: Boolean(hit.disabled || hit.getAttribute('aria-disabled') === 'true'), checked: hit.getAttribute('aria-checked') || hit.getAttribute('aria-selected') || '' };
    }
    case 'homeCreate': {
      const el = Array.from(document.querySelectorAll('div,span,a,button')).find((e) => text(e) === 'Create AI videos' && vis(e));
      if (!el) return null;
      let c = el;
      for (let i = 0; i < 4 && c.parentElement && c.getBoundingClientRect().height < 120; i++) c = c.parentElement;
      return center(c.getBoundingClientRect().height < 400 ? c : el);
    }
    case 'closePromo': {
      const b = buttons().find((e) => label(e) === 'Close' && e.closest('[role=dialog],[role=tooltip],[class]') && /avatar|Generate an/i.test(text(e.parentElement && e.parentElement.parentElement ? e.parentElement.parentElement : e)));
      return b ? center(b) : null;
    }
    case 'box':
      return box() ? center(box()) : null;
    case 'settingsQuota': {
      const d = dialog();
      if (!d) return { dialogText: '', quotaLabel: '' };
      const quotaBtn = Array.from(d.querySelectorAll('button,[role=button],[aria-label]')).find((e) =>
        /\byou have\s+\d+(?:\.\d+)?\s*(?:s|sec|seconds?)\s+left\b|\bte queda(?:n)?\s+\d+(?:\.\d+)?\s*(?:s|seg|segundos?)\b/i.test(
          label(e)
        )
      );
      return {
        dialogText: text(d).slice(0, 1200),
        quotaLabel: quotaBtn ? label(quotaBtn) : '',
      };
    }
    case 'focusSlider':
    case 'setSliderValue': {
      // Material Design 3 <input type="range"> renders with opacity: 0 over the custom track; check layout/display/visibility
      // without rejecting opacity: 0.
      const hasLayout = (e) => {
        if (!e) return false;
        const r = e.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const st = getComputedStyle(e);
        return st.visibility !== 'hidden' && st.display !== 'none';
      };
      const findDurationSlider = () => {
        const d = dialog();
        const root = d || document;
        const candidates = Array.from(root.querySelectorAll('input[type=range],[role=slider]')).filter((e) => hasLayout(e));
        const exact = candidates.filter((e) => /^(?:video duration|duraci[oó]n del video)$/i.test(label(e).trim()));
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) return null;
        const generic = candidates.filter((e) => /^(?:duration|duraci[oó]n)$/i.test(label(e).trim()));
        return generic.length === 1 ? generic[0] : null;
      };
      const s = findDurationSlider();
      if (!s) return null;
      const readState = (el) => {
        const r = el.getBoundingClientRect();
        const isInput = el.tagName === 'INPUT';
        const value = Number(isInput ? el.value : el.getAttribute('aria-valuenow'));
        const min = Number(isInput ? el.min : el.getAttribute('aria-valuemin'));
        const max = Number(isInput ? el.max : el.getAttribute('aria-valuemax'));
        const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
        return {
          value,
          min,
          max,
          disabled,
          focused: document.activeElement === el,
          left: r.left,
          width: r.width,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
        };
      };
      try {
        s.focus();
      } catch {}
      if (q.op === 'setSliderValue' && s.tagName === 'INPUT' && !s.disabled) {
        const cur = readState(s);
        const target = Number(q.value);
        if (Number.isFinite(target) && Number.isFinite(cur.min) && Number.isFinite(cur.max) && cur.max >= cur.min) {
          const clamped = Math.min(cur.max, Math.max(cur.min, target));
          const proto = Object.getPrototypeOf(s);
          const desc =
            (proto && Object.getOwnPropertyDescriptor(proto, 'value')) ||
            (typeof HTMLInputElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'));
          if (desc && typeof desc.set === 'function') desc.set.call(s, String(clamped));
          else s.value = String(clamped);
          s.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          s.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }
      }
      return readState(s);
    }
    case 'resolution': {
      const d = dialog();
      if (!d) return null;
      const b = buttons(d).find((e) => /^(720p|1080p|4k)$/i.test(text(e)));
      return b ? { ...center(b), value: text(b) } : null;
    }
    case 'menuItem': {
      const items = buttons().filter((e) => /menuitemradio|menuitem|option/.test(e.getAttribute('role') || ''));
      const hit = items.find((e) => text(e).split(' ')[0] === q.value || text(e) === q.value);
      return hit ? center(hit) : null;
    }
    case 'videos':
      return panelVideos();
    case 'panelText': {
      const p = panel();
      return p ? text(p).slice(0, 20000) : '';
    }
    case 'lines': {
      const p = panel();
      const out = p
        ? String(p.innerText || '')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 3)
            .slice(-5000)
        : [];
      for (const a of document.querySelectorAll('[role=alert],[aria-live]')) {
        if (!vis(a) || (p && p.contains(a))) continue;
        for (const l of String(a.innerText || a.textContent || '')
          .split('\n')
          .map((x) => x.trim())
          .filter((x) => x.length > 3 && x.length < 400)) {
          out.push(l);
        }
      }
      return out;
    }
    case 'watchStart': {
      try {
        if (window.__huellasVidsGenWatch) {
          try { window.__huellasVidsGenWatch.obs && window.__huellasVidsGenWatch.obs.disconnect(); } catch {}
          try { window.__huellasVidsGenWatch.bodyObs && window.__huellasVidsGenWatch.bodyObs.disconnect(); } catch {}
          try { window.__huellasVidsGenWatch.alertAttrObs && window.__huellasVidsGenWatch.alertAttrObs.disconnect(); } catch {}
        }
      } catch {}
      const p = panel();
      const seenNodes = new WeakSet();
      const seenState = new WeakMap();
      const recordInitial = (root) => {
        if (!root) return;
        try {
          seenNodes.add(root);
          if (root.nodeType === 1) seenState.set(root, { vis: vis(root) });
          if (typeof document.createTreeWalker === 'function') {
            const walker = document.createTreeWalker(root, (NodeFilter.SHOW_ELEMENT || 1) | (NodeFilter.SHOW_TEXT || 4));
            for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
              seenNodes.add(cur);
              if (cur.nodeType === 1) seenState.set(cur, { vis: vis(cur) });
            }
          } else {
            for (const el of root.querySelectorAll('*')) {
              seenNodes.add(el);
              seenState.set(el, { vis: vis(el) });
            }
          }
        } catch {}
      };
      recordInitial(p);
      for (const a of document.querySelectorAll('[role=alert],[aria-live]')) recordInitial(a);
      const events = [];
      const pushLines = (rawText, isAlert) => {
        const lines = String(rawText || '')
          .split('\n')
          .map((x) => x.trim())
          .filter((x) => x.length > 3 && x.length < 400);
        const at = Date.now();
        for (const line of lines) {
          events.push({ line, at, isAlert: Boolean(isAlert) });
          if (events.length > 240) events.shift();
        }
      };
      const isInPromptBox = (node) => {
        const el = node && node.nodeType === 1 ? node : node && node.parentElement;
        return Boolean(el && ((el.matches && el.matches('[role=textbox]')) || (el.closest && el.closest('[role=textbox]'))));
      };
      const isAlertNode = (node) => {
        const el = node && node.nodeType === 1 ? node : node && node.parentElement;
        return Boolean(el && ((el.matches && el.matches('[role=alert],[aria-live]')) || (el.closest && el.closest('[role=alert],[aria-live]'))));
      };
      // Collect ONLY text from brand-new (!seenNodes) or newly-unhidden leaf text nodes — NEVER dump pre-existing visible cards
      const collectFreshText = (root, allowNewlyUnhidden) => {
        if (!root || isInPromptBox(root)) return [];
        if (root.nodeType === 3) {
          const par = root.parentElement;
          if (!par || !vis(par) || isInPromptBox(par)) return [];
          if (!allowNewlyUnhidden && seenNodes.has(root)) return [];
          const t = String(root.nodeValue || '').trim();
          return t.length > 3 ? [t] : [];
        }
        if (root.nodeType !== 1 || !vis(root)) return [];
        const chunks = [];
        const visitTextNode = (tn) => {
          const par = tn && tn.parentElement;
          if (!par || !vis(par) || isInPromptBox(par)) return;
          if (allowNewlyUnhidden) {
            const prevPar = seenState.get(par);
            if (prevPar && prevPar.vis) return;
          } else if (seenNodes.has(tn)) {
            return;
          }
          const t = String(tn.nodeValue || '').trim();
          if (t.length > 3) chunks.push(t);
        };
        try {
          if (typeof document.createTreeWalker === 'function') {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT || 4);
            for (let tn = walker.nextNode(); tn; tn = walker.nextNode()) visitTextNode(tn);
          } else {
            const walk = (n) => {
              if (!n) return;
              if (n.nodeType === 3) {
                visitTextNode(n);
                return;
              }
              if (n.childNodes) {
                for (const c of n.childNodes) walk(c);
              }
            };
            walk(root);
          }
        } catch {}
        return chunks;
      };
      const handleMutations = (muts, alertsOnly) => {
        for (const m of muts) {
          if (m.type === 'childList') {
            for (const n of m.addedNodes) {
              if (!n || isInPromptBox(n)) continue;
              const el = n.nodeType === 1 ? n : n.parentElement;
              if (!el) continue;
              const alertHit = isAlertNode(el) || Boolean(el.querySelector && el.querySelector('[role=alert],[aria-live]'));
              if (alertsOnly && !alertHit) continue;
              if (!alertsOnly && p && !p.contains(el) && !alertHit) continue;
              if (!seenNodes.has(n)) {
                for (const txt of collectFreshText(n, false)) pushLines(txt, alertHit);
                recordInitial(n);
                if (alertsOnly && n.nodeType === 1 && alertAttrObs) {
                  try { alertAttrObs.observe(n, { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] }); } catch {}
                }
              }
            }
          } else if (m.type === 'characterData') {
            const tn = m.target;
            const el = tn && tn.parentElement;
            if (!el || !vis(el) || isInPromptBox(el)) continue;
            const alertHit = isAlertNode(el);
            if (alertsOnly && !alertHit) continue;
            if (!alertsOnly && p && !p.contains(el) && !alertHit) continue;
            pushLines(tn.nodeValue || '', alertHit);
          } else if (m.type === 'attributes') {
            const el = m.target;
            if (!el || el.nodeType !== 1 || isInPromptBox(el)) continue;
            const alertHit = isAlertNode(el);
            if (alertsOnly && !alertHit) continue;
            if (!alertsOnly && p && !p.contains(el) && !alertHit) continue;
            const prev = seenState.get(el);
            const nowVis = vis(el);
            // ONLY when an element transitions from hidden/untracked -> visible (NEVER dump an already-visible container on class/style change!)
            if (nowVis && (!prev || !prev.vis)) {
              for (const txt of collectFreshText(el, true)) pushLines(txt, alertHit);
            }
            seenState.set(el, { vis: nowVis });
          }
        }
      };
      const obs = p ? new MutationObserver((muts) => handleMutations(muts, false)) : null;
      if (obs && p) obs.observe(p, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] });
      const bodyObs = document.body ? new MutationObserver((muts) => handleMutations(muts, true)) : null;
      if (bodyObs && document.body) bodyObs.observe(document.body, { childList: true, subtree: true, characterData: true });
      const alertAttrObs = new MutationObserver((muts) => handleMutations(muts, true));
      for (const a of document.querySelectorAll('[role=alert],[aria-live]')) {
        if (!p || !p.contains(a)) alertAttrObs.observe(a, { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] });
      }
      const startedAt = Date.now();
      window.__huellasVidsGenWatch = { obs, bodyObs, alertAttrObs, events, startedAt };
      return { ok: true, startedAt };
    }
    case 'watchRead': {
      const w = window.__huellasVidsGenWatch;
      return w && Array.isArray(w.events) ? w.events.slice(-240) : [];
    }
    case 'watchStop': {
      try {
        const w = window.__huellasVidsGenWatch;
        if (w) {
          try { w.obs && w.obs.disconnect(); } catch {}
          try { w.bodyObs && w.bodyObs.disconnect(); } catch {}
          try { w.alertAttrObs && w.alertAttrObs.disconnect(); } catch {}
        }
        delete window.__huellasVidsGenWatch;
      } catch {}
      return true;
    }
    case 'cards':
      // the result cards of the panel («4.Shot 1…»: their number, then the prompt)
      return Array.from(document.querySelectorAll('[role=group]'))
        .filter((g) => /^\d+\s*\./.test(label(g)))
        .map((g) => label(g).slice(0, 160));
    case 'insertFor': {
      // the «Insert» button of the result card holding the <video> with this src (only inside that card, never
      // a neighbour's); «Replace» is reported, never returned
      const v = Array.from(document.querySelectorAll('video')).find((x) => String(x.currentSrc || x.src) === q.src);
      if (!v) return null;
      let g = v.closest('[role=group]');
      if (!g) {
        g = v;
        for (let i = 0; i < 8 && g.parentElement && g.parentElement.querySelectorAll('video').length <= 1; i++) g = g.parentElement;
      }
      const all = Array.from(g.querySelectorAll('button,[role=button]')).filter(vis);
      const b = all.find((e) => label(e) === 'Insert' || text(e) === 'Insert');
      if (b) return center(b);
      const r = all.find((e) => label(e) === 'Replace' || text(e) === 'Replace');
      return r ? { replace: true } : null;
    }
    case 'addImageMenu': {
      // the Drive / Photos / Upload card of «Add image» (open: all three shown)
      const names = buttons().map((e) => text(e));
      return ['Drive', 'Photos', 'Upload'].every((n) => names.includes(n));
    }
    case 'onCanvas': {
      // the clip playing in the editor's canvas (left of the panel): it is in a scene of the timeline
      const p = panel();
      const left = p ? p.getBoundingClientRect().x - 5 : window.innerWidth * 0.55;
      return Array.from(document.querySelectorAll('video')).some(
        (v) => String(v.currentSrc || v.src) === q.src && v.getBoundingClientRect().x < left && v.getBoundingClientRect().width > 20
      );
    }
    case 'insertNewScene': {
      const b = buttons().find((e) => /insert in new scene/i.test(text(e)) || /insert in new scene/i.test(label(e)));
      return b ? center(b) : null;
    }
    case 'canvasMargin': {
      // an empty spot of the editor's grey margin, left of the slide (a real click there lets go of the selected
      // scene; Escape does not): never a button, a scene, a picture or the timeline
      const p = panel();
      const right = p ? p.getBoundingClientRect().x : window.innerWidth * 0.6;
      const tl = Array.from(document.querySelectorAll('[role=button]')).find((e) => /^New scene/i.test(label(e)));
      const bottom = tl ? tl.getBoundingClientRect().y - 60 : window.innerHeight * 0.55;
      const pts = [];
      for (const fy of [0.45, 0.3, 0.6]) for (const x of [24, 40, right - 24]) pts.push({ x, y: 90 + (bottom - 90) * fy });
      for (const pt of pts) {
        const el = document.elementFromPoint(pt.x, pt.y);
        if (!el) continue;
        if (el.closest('button,[role=button],[role=tab],[role=textbox],[role=slider],[role=menu],input,img,video,[role=listitem],[role=option]')) continue;
        return pt;
      }
      return null;
    }
    case 'activeLabel':
      return document.activeElement ? label(document.activeElement) : '';
    case 'rename': {
      const r = Array.from(document.querySelectorAll('input,[role=textbox]')).find((e) => label(e) === 'Rename' && vis(e));
      return r ? { ...center(r), value: String(r.value || text(r)) } : null;
    }
    default:
      return null;
  }
}

// Reads a video of the page with the page's own cookies and keeps it there for the chunked reading below
async function huellasVidsHold(src) {
  const r = await fetch(src, { credentials: 'include' });
  if (!r.ok) return { ok: false, why: `HTTP ${r.status}` };
  const u8 = new Uint8Array(await r.arrayBuffer());
  window.__huellasVidsHeld = u8;
  return { ok: true, size: u8.length, type: r.headers.get('content-type') || '', ftyp: String.fromCharCode(u8[4], u8[5], u8[6], u8[7]) };
}
function huellasVidsChunk(a) {
  const u8 = window.__huellasVidsHeld;
  if (!u8) return null;
  const part = u8.subarray(a.offset, a.offset + a.len);
  let s = '';
  for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
  return btoa(s);
}
function huellasVidsDrop() {
  window.__huellasVidsHeld = null;
  return true;
}

// ---------------------------------------------------------------- nothing plays in the work tab (12/17/2026)
// A finished clip went on playing in the Vids tab of the work window, picture and sound, while the user worked in
// Huellas Master (the tab's speaker still showed minutes after the order). The tab is muted for its orders, and a guard
// in the page pauses whatever starts playing: from the order's start, off while Vids makes the clip (so «ready» is seen
// exactly as before), on again once the clip is ready and left on until the tab closes. The synthetic mouse is also
// taken off the result card: the last spot it hovered stays «under the mouse» after the debugger lets go.
// Runs in the page; gives what was playing (for the log) and Vids' own «Pause» button if the editor is playing.
function huellasVidsQuiet(q) {
  const Q = window.__huellasVidsQuiet || (window.__huellasVidsQuiet = { on: false, n: 0, last: [], installed: false });
  const where = (m) => {
    const r = m.getBoundingClientRect();
    return r.width < 2 || r.height < 2 ? 'hidden' : r.x >= window.innerWidth * 0.55 ? 'panel' : 'canvas';
  };
  const tail = (m) => String(m.currentSrc || m.src || '').slice(-32);
  const secs = (v) => Math.round((Number(v) || 0) * 10) / 10;
  const hush = (m, how) => {
    try {
      m.pause();
    } catch {}
    Q.n++;
    Q.last = [{ how, where: where(m), src: tail(m), t: secs(m.currentTime), at: Date.now() }].concat(Q.last).slice(0, 6);
  };
  if (!Q.installed) {
    Q.installed = true;
    document.addEventListener(
      'play',
      (e) => {
        const m = e.target;
        if (Q.on && m instanceof HTMLMediaElement && !m.paused) hush(m, 'play');
      },
      true
    );
  }
  const media = Array.from(document.querySelectorAll('video,audio'));
  const seen = media.slice(0, 14).map((m) => ({
    tag: m.tagName.toLowerCase(),
    where: where(m),
    paused: m.paused,
    muted: m.muted,
    loop: m.loop,
    autoplay: m.autoplay,
    t: secs(m.currentTime),
    dur: secs(m.duration),
    src: tail(m),
  }));
  if (typeof q.on === 'boolean') Q.on = q.on;
  let paused = 0;
  let pauseBtn = null;
  if (Q.on && q.pauseNow !== false) {
    for (const m of media) {
      if (!m.paused) {
        hush(m, 'now');
        paused++;
      }
    }
    // the editor itself playing the timeline shows its «Pause» button
    const b = Array.from(document.querySelectorAll('button,[role=button]')).find((e) => {
      const r = e.getBoundingClientRect();
      return /^Pause(?: \(.{1,12}\))?$/i.test(String(e.getAttribute('aria-label') || '').trim()) && r.width > 2 && r.height > 2;
    });
    if (b) {
      const r = b.getBoundingClientRect();
      pauseBtn = { x: r.x + r.width / 2, y: r.y + r.height / 2, label: String(b.getAttribute('aria-label')).slice(0, 40) };
    }
  }
  return { on: Q.on, n: Q.n, paused, total: media.length, playing: seen.filter((m) => !m.paused), last: Q.last, pauseBtn };
}

// The tab's own mute (Chrome's, unseen by the page). Gives true when it changed something.
async function huellasVidsMuteTab(tabId, muted) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t || Boolean(t.mutedInfo && t.mutedInfo.muted) === muted) return false;
  return chrome.tabs
    .update(tabId, { muted })
    .then(() => true)
    .catch(() => false);
}

// The guard on (pausing what plays now) or off; logged at the stages that tell what Vids played by itself
async function huellasVidsHush(tabId, stage, on, step, pauseNow = true) {
  try {
    const r = await huellasVidsEval(tabId, huellasVidsQuiet, { on, pauseNow }, false, 5000);
    if (r && r.pauseBtn) {
      await huellasVidsClickAt(tabId, r.pauseBtn.x, r.pauseBtn.y);
      await sleep(400);
    }
    if (r && (stage === 'ready' || stage === 'end' || r.paused || r.pauseBtn)) {
      step('media', { stage, on: r.on, guardPauses: r.n, pausedNow: r.paused, total: r.total, playing: r.playing, last: r.last, pauseBtn: r.pauseBtn ? r.pauseBtn.label : '' });
    }
    return r;
  } catch (e) {
    step('media', { stage, error: String((e && e.message) || e).slice(0, 120) });
    return null;
  }
}

// ---------------------------------------------------------------- the Vids tab of the documentary
// (a new one opens in the work window of work-tabs.js, beside Gemini and Suno and never in the Huellas Master window)
async function huellasVidsWaitUrl(tabId, re, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error('se cerró la pestaña de Vids');
    if (re.test(String(t.url || '')) && t.status === 'complete') return t;
    await sleep(700);
  }
  throw new Error('la página de Vids no cargó');
}
let huellasVidsTabAcquireChain = Promise.resolve();
function huellasVidsWithTabAcquireLock(fn) {
  const run = huellasVidsTabAcquireChain.then(fn, fn);
  huellasVidsTabAcquireChain = run.catch(() => {});
  return run;
}

async function huellasVidsTab(docUrl, opts = {}) {
  // Serialize tab lookup/open + huellasVidsActiveTabIds claim so two concurrent workers can never grab the same tab,
  // while keeping the slower huellasVidsWaitUrl load outside the lock so fresh tabs load in parallel.
  const acquired = await huellasVidsWithTabAcquireLock(async () => {
    const reuseTabId = Number(opts && opts.reuseTabId) || 0;
    if (reuseTabId > 0) {
      if (!huellasVidsClosingTabIds.has(reuseTabId)) {
        const existing = await chrome.tabs.get(reuseTabId).catch(() => null);
        if (existing && existing.id && !huellasVidsClosingTabIds.has(existing.id) && /docs\.google\.com\/videos/.test(String(existing.url || ''))) {
          huellasVidsActiveTabIds.add(existing.id);
          return {
            tabId: existing.id,
            created: false,
            isNew: !/\/videos\/d\/[\w-]{20,}/.test(String(existing.url || '')),
            waitUrlRe: null,
          };
        }
      }
      huellasVidsActiveTabIds.delete(reuseTabId);
    }
    const m = opts && opts.freshDoc ? null : String(docUrl || '').match(/\/videos\/d\/([\w-]{20,})/);
    if (m) {
      const open = await chrome.tabs.query({ url: 'https://docs.google.com/videos/*' });
      const same = open.find(
        (t) =>
          t &&
          !huellasVidsActiveTabIds.has(t.id) &&
          !huellasVidsClosingTabIds.has(t.id) &&
          String(t.url || '').includes(`/videos/d/${m[1]}`)
      );
      if (same) {
        huellasVidsActiveTabIds.add(same.id);
        return { tabId: same.id, created: false, isNew: false, waitUrlRe: null };
      }
      const t = await huellasOpenWorkTab(`https://docs.google.com/videos/d/${m[1]}/edit`);
      if (!t || !t.id) throw new Error('no se pudo abrir la pestaña de Vids');
      huellasVidsActiveTabIds.add(t.id);
      return { tabId: t.id, created: true, isNew: false, waitUrlRe: /\/videos\/d\// };
    }
    // fresh document in its own dedicated work tab (never shared with any other active parallel worker)
    const t = await huellasOpenWorkTab(HUELLAS_VIDS_HOME);
    if (!t || !t.id) throw new Error('no se pudo abrir la pestaña de Vids');
    huellasVidsActiveTabIds.add(t.id);
    return { tabId: t.id, created: true, isNew: true, waitUrlRe: /docs\.google\.com\/videos/ };
  });
  if (acquired.waitUrlRe) {
    try {
      await huellasVidsWaitUrl(acquired.tabId, acquired.waitUrlRe, 60000);
    } catch (e) {
      try {
        await huellasVidsCloseTab(acquired.tabId);
      } finally {
        huellasVidsActiveTabIds.delete(acquired.tabId);
      }
      throw e;
    }
  }
  return { tabId: acquired.tabId, created: acquired.created, isNew: acquired.isNew };
}

async function huellasVidsWaitFor(tabId, q, ms, ok = (v) => Boolean(v)) {
  const until = Date.now() + ms;
  let v = null;
  while (Date.now() < until) {
    v = await huellasVidsEval(tabId, huellasVidsPage, q).catch(() => null);
    if (ok(v)) return v;
    await sleep(600);
  }
  return null;
}

// ---------------------------------------------------------------- one clip
async function huellasVidsMakeClip(cmd, ctx = {}, opts = {}) {
  const imagePath = String((cmd.attachPaths && cmd.attachPaths[0]) || '');
  if (!/^\/.+\.(jpe?g|png)$/i.test(imagePath)) return { ok: false, error: 'Vids necesita la imagen inicial en JPG o PNG.' };
  const seconds = Math.min(15, Math.max(3, Math.round(Number(cmd.durationSec) || 8)));
  const prompt = String(cmd.prompt || '').trim();
  if (prompt.length < 20) return { ok: false, error: 'Falta el prompt del video.' };
  const deadline = Date.now() + HUELLAS_VIDS_MAX_MS;
  const step = (name, data) => huellasDebugLog(`vids:${name}`, { commandId: cmd.commandId, ...(data || {}) });

  const requestedFresh = Boolean(cmd.freshDoc);
  const requestedDocId = requestedFresh ? '' : huellasVidsDocIdOf(cmd.vidsDocUrl);
  const replacedTainted = requestedDocId ? await huellasVidsIsDocTainted(requestedDocId) : false;
  if (replacedTainted) {
    step('tainted-doc-replaced', { oldDocId: requestedDocId });
    huellasVidsActiveDocIds.delete(requestedDocId);
    if (ctx.ownedDocIds) ctx.ownedDocIds.delete(requestedDocId);
    if (huellasVidsQueue.length > 0) huellasVidsPump();
  }
  const forceFresh = requestedFresh || replacedTainted;
  const { tabId, isNew, created } = await huellasVidsTab(forceFresh ? '' : cmd.vidsDocUrl, {
    freshDoc: forceFresh && !opts.reuseTabId,
    reuseTabId: opts.reuseTabId,
  });
  step('tab', { tabId, isNew, replacedTainted, freshDoc: requestedFresh });
  ctx.tabId = tabId;
  ctx.freshTab = Boolean(created);
  if (ctx.reservedTabIds) ctx.reservedTabIds.add(tabId);
  if (created && ctx.createdTabIds) ctx.createdTabIds.add(tabId);
  const createdByWorker = Boolean(created) || Boolean(ctx.createdTabIds && ctx.createdTabIds.has(tabId));
  const workTab = typeof huellasWorkTabs !== 'undefined' && huellasWorkTabs.has(tabId);
  ctx.workTab = Boolean(workTab);
  const localOwnedDocIds = new Set();
  if (!forceFresh && requestedDocId) {
    huellasVidsActiveDocIds.add(requestedDocId);
    localOwnedDocIds.add(requestedDocId);
    if (ctx.ownedDocIds) ctx.ownedDocIds.add(requestedDocId);
  }
  let attached = false;
  let mutedByUs = false;
  let taintedOnExit = false;
  let cancelledOnExit = false;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    await huellasVidsAttach(tabId);
    attached = true;
    // a tab the extension opened stays muted and quiet; a tab of the user's gets its sound and its playing back at the end
    mutedByUs = await huellasVidsMuteTab(tabId, true);
    if (mutedByUs) step('muted', { workTab });
    await huellasVidsHush(tabId, 'start', true, step);
    if (isNew) {
      const card = await huellasVidsWaitFor(tabId, { op: 'homeCreate' }, 30000);
      if (!card) return { ok: false, error: 'No encontré «Create AI videos» en la página de Vids.' };
      await huellasVidsClickAt(tabId, card.x, card.y);
      await huellasVidsWaitUrl(tabId, /\/videos\/d\/[\w-]{20,}/, 60000);
      step('doc-created', {});
    }
    // the document's address goes back to the Mac with the result (the next clips use the same document)
    const tab = await chrome.tabs.get(tabId);
    const docMatch = String(tab.url || '').match(/https:\/\/docs\.google\.com\/videos\/d\/[\w-]{20,}/);
    const docUrl = docMatch ? `${docMatch[0]}/edit` : '';
    ctx.docUrl = docUrl;
    const liveDocId = huellasVidsDocIdOf(docUrl);
    if (liveDocId) {
      huellasVidsActiveDocIds.add(liveDocId);
      localOwnedDocIds.add(liveDocId);
      if (ctx.ownedDocIds) ctx.ownedDocIds.add(liveDocId);
    }

    // the panel «AI video clip»
    let st = await huellasVidsWaitFor(tabId, { op: 'state' }, 30000, (v) => v && v.ready);
    // a freshly opened tab: the editor keeps building itself for a few seconds after the page says it is loaded
    // (its panel and its file boxes come late, and a prompt typed then was wiped)
    if (created) {
      const t0 = Date.now();
      await huellasVidsWaitFor(
        tabId,
        { op: 'find', by: 'label', value: 'Generate an AI video clip' },
        20000,
        (v) => Boolean(v)
      ).catch(() => null);
      await sleep(4000);
      step('settled', { ms: Date.now() - t0 });
    }
    if (isNew) {
      await sleep(1500);
      const promo = await huellasVidsEval(tabId, huellasVidsPage, { op: 'closePromo' }).catch(() => null);
      if (promo) await huellasVidsClickAt(tabId, promo.x, promo.y);
      // a name the user finds in Drive
      const title = String(cmd.vidsDocTitle || '').trim();
      const ren = title ? await huellasVidsEval(tabId, huellasVidsPage, { op: 'rename' }).catch(() => null) : null;
      if (ren) {
        await huellasVidsClickAt(tabId, ren.x, ren.y);
        await sleep(300);
      }
      // typed only into the name box itself (select-all elsewhere would take the document's scenes)
      if (ren && (await huellasVidsEval(tabId, huellasVidsPage, { op: 'activeLabel' }).catch(() => '')) === 'Rename') {
        await huellasVidsKey(tabId, 'a', 'KeyA', 65, 4, ['selectAll']);
        await huellasVidsCdp(tabId, 'Input.insertText', { text: title.slice(0, 120) }, 5000);
        await huellasVidsKey(tabId, 'Enter', 'Enter', 13);
        await sleep(600);
      }
    }
    st = await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' });
    // the panel can be open with its prompt area folded («Expand»): the box is then not found, and a click on the
    // «AI Video» rail button would CLOSE the panel (12/16/2026, clip 54 of Video 35). Unfold it first.
    if (!st || !st.panel) {
      const unfold = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Expand' });
      if (unfold) {
        await huellasVidsClickAt(tabId, unfold.x, unfold.y);
        st = (await huellasVidsWaitFor(tabId, { op: 'state' }, 5000, (v) => v && v.panel)) || st;
      }
    }
    if (!st || !st.panel) {
      const rail =
        (await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Generate an AI video clip' })) ||
        (await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'textRe', re: '^AI Video$' }));
      if (!rail) return { ok: false, error: 'No encontré el panel «AI video clip» de Vids.', docUrl };
      await huellasVidsClickAt(tabId, rail.x, rail.y);
      st = await huellasVidsWaitFor(tabId, { op: 'state' }, 15000, (v) => v && v.panel);
      if (!st) {
        // the click closed a panel that was open: once more opens it
        await huellasVidsClickAt(tabId, rail.x, rail.y);
        st = await huellasVidsWaitFor(tabId, { op: 'state' }, 15000, (v) => v && v.panel);
      }
      if (!st) return { ok: false, error: 'No se abrió el panel «AI video clip» de Vids.', docUrl };
    }
    // «Animate»
    if (!/^Animate$/i.test(st.mode)) {
      const tabBtn = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Animate', role: 'tab' });
      if (!tabBtn) return { ok: false, error: 'No encontré el modo «Animate» de Vids.', docUrl };
      await huellasVidsClickAt(tabId, tabBtn.x, tabBtn.y);
      st = await huellasVidsWaitFor(tabId, { op: 'state' }, 8000, (v) => v && /^Animate$/i.test(v.mode));
      if (!st) {
        // «Create» holding an ingredient picture («Remove image 1») does not let go: take the pictures out and
        // try the tab again (12/16/2026, clip 69 of Video 35)
        const removed = await huellasVidsEval(tabId, huellasVidsPage, { op: 'removeImages' }).catch(() => 0);
        step('animate-retry', { removed });
        await sleep(800);
        const tabBtn2 = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Animate', role: 'tab' });
        if (tabBtn2) {
          await huellasVidsClickAt(tabId, tabBtn2.x, tabBtn2.y);
          st = await huellasVidsWaitFor(tabId, { op: 'state' }, 8000, (v) => v && /^Animate$/i.test(v.mode));
        }
      }
      if (!st) return { ok: false, error: 'Vids no pasó al modo «Animate».', docUrl };
    }
    // After a clip finishes, Vids folds the composer while keeping the textbox visible («Expand» visible, «Clear» &
    // «Add image» hidden): unfold first so «Clear» actually wipes the previous clip's picture and prompt (12/29/2026)
    const foldBtn = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Expand', inPanel: true });
    if (foldBtn) {
      await huellasVidsClickAt(tabId, foldBtn.x, foldBtn.y);
      await sleep(400);
      st = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null)) || st;
      step('unfolded', { boxLen: (st && st.boxText && st.boxText.length) || 0, preview: Boolean(st && st.preview) });
    }
    // a clean box (the previous clip's picture and prompt)
    if (st.preview || st.boxText) {
      const clear = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'text', value: 'Clear', inPanel: true });
      if (clear) {
        await huellasVidsClickAt(tabId, clear.x, clear.y);
        const cleared = await huellasVidsWaitFor(tabId, { op: 'state' }, 6000, (v) => v && !v.preview && !v.boxText);
        if (cleared) st = cleared;
      }
    }

    // the initial picture: «Add image» opens Drive / Photos / Upload, each with its hidden file box; the last one
    // («Upload») takes the file straight from the disk
    let add = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Add image', inPanel: true });
    if (!add) {
      // after a clip is made Vids folds the prompt area («Expand»): «Add image» only shows once it is open again
      // (12/16/2026, clip 51 of Video 35)
      const expand =
        (await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Expand', inPanel: true })) ||
        (await huellasVidsEval(tabId, huellasVidsPage, { op: 'boxCenter' }));
      if (expand) {
        await huellasVidsClickAt(tabId, expand.x, expand.y);
        await sleep(350);
      }
      step('add-image-retry', { expand: Boolean(expand) });
      const clearAfterExpand = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'text', value: 'Clear', inPanel: true }).catch(() => null);
      if (clearAfterExpand) {
        await huellasVidsClickAt(tabId, clearAfterExpand.x, clearAfterExpand.y);
        await huellasVidsWaitFor(tabId, { op: 'state' }, 4000, (v) => v && !v.preview && !v.boxText);
      }
      // the previous clip's picture still in the box («Remove image»; not caught by «Clear»): take it out
      // (12/16/2026, clip 66 of Video 35)
      for (let k = 0; k < 3; k++) {
        const removed = await huellasVidsEval(tabId, huellasVidsPage, { op: 'removeImages' }).catch(() => 0);
        if (!removed) break;
        step('remove-old-image', { removed });
        await sleep(800);
      }
      add = await huellasVidsWaitFor(
        tabId,
        { op: 'find', by: 'label', value: 'Add image', inPanel: true },
        8000,
        (v) => Boolean(v)
      );
    }
    if (!add) return { ok: false, error: 'No encontré «Add image» en Vids.', docUrl };
    await huellasVidsClickAt(tabId, add.x, add.y);
    await sleep(900);
    // the file boxes come with the Drive / Photos / Upload card, which can be late (or a click lost): look again,
    // and press «Add image» once more
    let nodeIds = [];
    for (let k = 0; k < 4 && !nodeIds.length; k++) {
      if (k === 2) {
        const add2 = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Add image', inPanel: true }).catch(() => null);
        if (add2) await huellasVidsClickAt(tabId, add2.x, add2.y);
      }
      if (k > 0) await sleep(1500);
      const docNode = await huellasVidsCdp(tabId, 'DOM.getDocument', { depth: 0 }, 8000);
      const found = await huellasVidsCdp(tabId, 'DOM.querySelectorAll', { nodeId: docNode.root.nodeId, selector: 'input[type=file]' }, 8000);
      nodeIds = (found && found.nodeIds) || [];
    }
    if (!nodeIds.length) return { ok: false, error: 'Vids no mostró dónde subir la imagen.', docUrl };
    await huellasVidsCdp(tabId, 'DOM.setFileInputFiles', { files: [imagePath], nodeId: nodeIds[nodeIds.length - 1] }, 15000);
    st = await huellasVidsWaitFor(tabId, { op: 'state' }, 60000, (v) => v && v.preview);
    if (!st) return { ok: false, error: 'La imagen inicial no se subió a Vids.', docUrl };
    // the Drive / Photos / Upload card, if it stayed open
    if (await huellasVidsEval(tabId, huellasVidsPage, { op: 'addImageMenu' }).catch(() => false)) {
      await huellasVidsKey(tabId, 'Escape', 'Escape', 27);
      await sleep(250);
    }
    st = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null)) || st;
    step('image', { file: imagePath.split('/').pop() });

    // settings: Omni, 1080p (Vids goes back to 720p), Landscape or Portrait (9:16), the clip's length
    const orient = huellasVidsOrientationSpec(cmd.aspectRatio);
    const want = (label) => huellasVidsSettingsMatch(label, seconds, cmd.aspectRatio);
    if (!want(st.settings)) {
      const sb = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'labelStart', value: 'Generation settings' });
      if (!sb) return { ok: false, error: 'No encontré los ajustes de generación de Vids.', docUrl };
      await huellasVidsClickAt(tabId, sb.x, sb.y);
      const dlg = await huellasVidsWaitFor(tabId, { op: 'state' }, 5000, (v) => v && v.dialog);
      if (!dlg) return { ok: false, error: 'No se abrieron los ajustes de Vids.', docUrl };
      const orientRadio = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'textRe', re: orient.radioRe, role: 'radio', inDialog: true });
      if (orientRadio && !orientRadio.disabled && orientRadio.checked !== 'true') {
        await huellasVidsClickAt(tabId, orientRadio.x, orientRadio.y);
        await sleep(400);
      }
      let resChanged = false;
      const res = await huellasVidsEval(tabId, huellasVidsPage, { op: 'resolution' });
      if (res && res.value !== '1080p') {
        await huellasVidsClickAt(tabId, res.x, res.y);
        const item = await huellasVidsWaitFor(tabId, { op: 'menuItem', value: '1080p' }, 4000);
        if (item) {
          await huellasVidsClickAt(tabId, item.x, item.y);
          resChanged = true;
        }
        await sleep(500);
      }
      if (resChanged) {
        const orientCheck = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'textRe', re: orient.radioRe, role: 'radio', inDialog: true });
        if (orientCheck && !orientCheck.disabled && orientCheck.checked !== 'true') {
          await huellasVidsClickAt(tabId, orientCheck.x, orientCheck.y);
          await sleep(400);
        }
      }
      let slider = await huellasVidsEval(tabId, huellasVidsPage, { op: 'focusSlider' });
      const sliderBefore = slider ? { value: slider.value, min: slider.min, max: slider.max, focused: slider.focused, disabled: slider.disabled, width: slider.width } : null;
      // Check Vids daily quota right inside Generation settings (e.g. «You have 1s left» + «Exceeds your remaining quota» + slider disabled)
      const qInfoRaw = await huellasVidsEval(tabId, huellasVidsPage, { op: 'settingsQuota' }).catch(() => null);
      const qInfo = huellasVidsSettingsQuotaInfo(
        `${(qInfoRaw && qInfoRaw.dialogText) || ''} ${(qInfoRaw && qInfoRaw.quotaLabel) || ''}`,
        slider,
        seconds
      );
      if (qInfo.quotaExceeded) {
        await huellasVidsKey(tabId, 'Escape', 'Escape', 27).catch(() => {});
        await sleep(300);
        step('settings-quota-exceeded', {
          wantSeconds: seconds,
          remainingSec: qInfo.remainingSec,
          sliderBefore,
          quotaLabel: (qInfoRaw && qInfoRaw.quotaLabel) || '',
        });
        return { ok: false, rateLimited: true, error: qInfo.reason, docUrl };
      }
      // Tier 1: real CDP click on the slider track at the target position (only when slider width > 64 spans the track).
      if (slider && !slider.disabled && slider.value !== seconds) {
        const pt = huellasVidsSliderTargetPoint(slider, seconds);
        if (pt) {
          await huellasVidsClickAt(tabId, pt.x, pt.y);
          await sleep(200);
          slider = await huellasVidsEval(tabId, huellasVidsPage, { op: 'focusSlider' });
        }
      }
      // Tier 2: fine-tune with ArrowRight / ArrowLeft (break early if stuck twice so we fall through to Tier 3).
      for (let i = 0, stuck = 0; slider && !slider.disabled && slider.value !== seconds && i < 15; i++) {
        const prevVal = slider.value;
        const right = prevVal < seconds;
        await huellasVidsKey(tabId, right ? 'ArrowRight' : 'ArrowLeft', right ? 'ArrowRight' : 'ArrowLeft', right ? 39 : 37);
        await sleep(120);
        slider = await huellasVidsEval(tabId, huellasVidsPage, { op: 'focusSlider' });
        if (slider && slider.value === prevVal) {
          stuck += 1;
          if (stuck >= 2) break;
        } else {
          stuck = 0;
        }
      }
      // Tier 3: native HTMLInputElement.value setter + input/change events fallback.
      if (slider && !slider.disabled && slider.value !== seconds) {
        slider = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'setSliderValue', value: seconds }).catch(() => null)) || slider;
        await sleep(250);
        slider = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'focusSlider' }).catch(() => null)) || slider;
      }
      await huellasVidsKey(tabId, 'Escape', 'Escape', 27);
      await sleep(500);
      st = await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' });
      if (!st || !want(st.settings)) {
        step('settings-failed', {
          wantSeconds: seconds,
          settings: (st && st.settings) || '',
          sliderBefore,
          sliderFinal: slider ? { value: slider.value, min: slider.min, max: slider.max, focused: slider.focused, disabled: slider.disabled } : null,
        });
        return { ok: false, error: `Vids no quedó en 1080p, ${orient.esLabel} y ${seconds} s (${(st && st.settings) || 'sin ajustes'}).`, docUrl };
      }
    }

    // the prompt (one line; guarantee the box is empty first so a stale prompt can never splice with the new one)
    const boxAt = await huellasVidsEval(tabId, huellasVidsPage, { op: 'box' });
    if (!boxAt) return { ok: false, error: 'No encontré el cuadro del prompt en Vids.', docUrl };
    await huellasVidsClickAt(tabId, boxAt.x, boxAt.y);
    await sleep(250);
    st = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null)) || st;
    if (st && st.boxText) {
      const inBoxBefore = await huellasVidsEval(tabId, huellasVidsPage, { op: 'activeLabel' }).catch(() => '');
      if (/^Add your image|describe|^Specify how/i.test(String(inBoxBefore || ''))) {
        await huellasVidsKey(tabId, 'a', 'KeyA', 65, 4, ['selectAll']);
        await huellasVidsKey(tabId, 'Backspace', 'Backspace', 8);
        await sleep(250);
        st = (await huellasVidsWaitFor(tabId, { op: 'state' }, 3000, (v) => v && !v.boxText)) || (await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null)) || st;
      }
      if (st && st.boxText) {
        step('prompt-clear-failed', { oldLen: st.boxText.length, focus: String(inBoxBefore || '').slice(0, 40) });
        return { ok: false, error: 'No se pudo vaciar el prompt anterior en Vids.', docUrl };
      }
    }
    await huellasVidsCdp(tabId, 'Input.insertText', { text: prompt }, 10000);
    const promptIn = (v) => Boolean(v && huellasVidsPromptMatches(v.boxText, prompt));
    st = await huellasVidsWaitFor(tabId, { op: 'state' }, 5000, promptIn);
    if (!st) {
      // the box was redrawn under the typing: empty it and type once more
      const box2 = await huellasVidsEval(tabId, huellasVidsPage, { op: 'box' }).catch(() => null);
      if (box2) {
        await huellasVidsClickAt(tabId, box2.x, box2.y);
        await sleep(300);
        // emptied only when the typing goes to the prompt box itself: select-all elsewhere takes the document's scenes
        const inBox = await huellasVidsEval(tabId, huellasVidsPage, { op: 'activeLabel' }).catch(() => '');
        const stBeforeRetype = await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null);
        if (/^Add your image|describe|^Specify how/i.test(String(inBox || ''))) {
          await huellasVidsKey(tabId, 'a', 'KeyA', 65, 4, ['selectAll']);
          await huellasVidsKey(tabId, 'Backspace', 'Backspace', 8);
          await sleep(200);
        } else if (String(inBox || '') !== '' || (stBeforeRetype && stBeforeRetype.boxText)) {
          step('prompt-retype-skipped', { focus: String(inBox).slice(0, 40), oldLen: (stBeforeRetype && stBeforeRetype.boxText && stBeforeRetype.boxText.length) || 0 });
          return { ok: false, error: 'El prompt no quedó escrito en Vids.', docUrl };
        }
        await huellasVidsCdp(tabId, 'Input.insertText', { text: prompt }, 10000);
        st = await huellasVidsWaitFor(tabId, { op: 'state' }, 6000, promptIn);
        step('prompt-retyped', { ok: Boolean(st) });
      }
    }
    if (!st) return { ok: false, error: 'El prompt no quedó escrito en Vids.', docUrl };
    if (!want(st.settings)) {
      step('settings-drifted-before-generate', { wantSeconds: seconds, settings: st.settings || '' });
      return { ok: false, error: `Vids cambió los ajustes antes de generar (${st.settings || 'sin ajustes'}).`, docUrl };
    }
    if (!st.genEnabled) return { ok: false, error: 'El botón «Generate» de Vids no se activó.', docUrl };

    const before = new Set(((await huellasVidsEval(tabId, huellasVidsPage, { op: 'videos' })) || []).map((v) => v.src));
    const cardsBefore = new Set((await huellasVidsEval(tabId, huellasVidsPage, { op: 'cards' })) || []);
    const linesBefore = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'lines' })) || [];
    const lineTracker = huellasVidsCreateLineTracker(linesBefore);
    const gen = await huellasVidsEval(tabId, huellasVidsPage, { op: 'find', by: 'label', value: 'Generate', inPanel: true });
    if (!gen || gen.disabled) return { ok: false, error: 'El botón «Generate» de Vids no está disponible.', docUrl };
    if (!(await huellasVidsCheckOrderAlive(cmd.commandId))) {
      cancelledOnExit = true;
      step('order-cancelled', { stage: 'before-generate' });
      return { ok: false, cancelled: true, error: 'Pedido cancelado por el servidor.', docUrl: '' };
    }
    await huellasVidsHush(tabId, 'generate', false, step);
    const watchMeta = await huellasVidsEval(tabId, huellasVidsPage, { op: 'watchStart' }).catch(() => null);
    const watchStartedAt = Number(watchMeta && watchMeta.startedAt) || 0;
    const stFinal = await huellasVidsEval(tabId, huellasVidsPage, { op: 'state' }).catch(() => null);
    if (!stFinal || !want(stFinal.settings) || !stFinal.genEnabled) {
      step('settings-drifted-final-check', {
        wantSeconds: seconds,
        settings: (stFinal && stFinal.settings) || '',
        genEnabled: Boolean(stFinal && stFinal.genEnabled),
      });
      return {
        ok: false,
        error: `Vids no mantuvo 1080p, ${orient.esLabel} y ${seconds} s justo antes de generar (${(stFinal && stFinal.settings) || 'sin ajustes'}).`,
        docUrl,
      };
    }
    ctx.generated = true;
    await huellasVidsClickAt(tabId, gen.x, gen.y);
    step('generate', { seconds, aspectRatio: orient.aspectRatio, promptLen: prompt.length });

    // the new clip, or Vids saying no
    const t0 = Date.now();
    let video = null;
    let seenAt = 0;
    let lastProgress = '';
    let lastFail = '';
    while (Date.now() < deadline) {
      await sleep(3000);
      // a made clip plays from a usercontent address (the gallery's sample videos do not)
      const vids = ((await huellasVidsEval(tabId, huellasVidsPage, { op: 'videos' }).catch(() => [])) || []).filter(
        (v) => !before.has(v.src) && /usercontent/i.test(v.src)
      );
      if (vids.length) {
        // the video of a result card that was not there before; else the lowest new one (Vids adds results below)
        const inNewCard = vids.filter((v) => v.card && !cardsBefore.has(v.card));
        const newest = (inNewCard.length ? inNewCard : vids).sort((a, b) => b.y - a.y)[0];
        if (!seenAt) seenAt = Date.now();
        if (newest.dur >= seconds - 1.5 || Date.now() - seenAt > 20000) {
          video = newest;
          break;
        }
        continue;
      }
      // new or mutated lines of the current generation, never the prompt itself (it may contain «limit» or «policy»)
      const flat = prompt.replace(/\s+/g, ' ').toLowerCase();
      const isPromptText = (l) => {
        const k = l.replace(/[…\.]+$/, '').replace(/^\d+\.\s*/, '').replace(/\s+/g, ' ').toLowerCase().slice(0, 60);
        return k.length >= 12 && flat.includes(k);
      };
      const currentLines = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'lines' }).catch(() => [])) || [];
      const mutatedEvents = (await huellasVidsEval(tabId, huellasVidsPage, { op: 'watchRead' }).catch(() => [])) || [];
      const { progress, fail, contentRefused, rateLimited } = huellasVidsInspectGenerationLines(
        lineTracker,
        currentLines,
        mutatedEvents,
        isPromptText,
        { watchStartedAt }
      );
      if (progress && progress !== lastProgress && Date.now() - t0 > 10000) {
        lastProgress = progress;
        step('progress', { text: progress.slice(0, 60) });
      }
      if (fail && fail === lastFail && Date.now() - t0 > 4000) {
        if (contentRefused) taintedOnExit = true;
        return {
          ok: false,
          error: `Vids no hizo el video: «${fail.slice(0, 300)}»`,
          rateLimited,
          contentRefused,
          vidsDocInvalidated: contentRefused,
          docUrl: contentRefused ? '' : docUrl,
        };
      }
      lastFail = fail;
    }
    if (!video) return { ok: false, error: `Vids no terminó el video en ${Math.round((Date.now() - t0) / 60000)} minutos.`, docUrl };
    step('video-ready', { ms: Date.now() - t0, dur: video.dur, w: video.w, h: video.h, aspectRatio: orient.aspectRatio });
    await huellasVidsHush(tabId, 'ready', true, step);
    if (!huellasVidsVideoOrientationOk(video.w, video.h, cmd.aspectRatio)) {
      const actualKind = video.h > video.w ? 'vertical' : video.w > video.h ? 'horizontal' : 'cuadrado';
      step('orientation-mismatch', { expected: orient.aspectRatio, w: video.w, h: video.h });
      return {
        ok: false,
        error: `Vids devolvió ${video.w}×${video.h} (${actualKind}) pero se pidió ${orient.aspectRatio} (${orient.esLabel}).`,
        docUrl,
      };
    }

    // the MP4, read by the page (its usercontent address answers the page's cookies), in 3 MB pieces
    const held = await huellasVidsEval(tabId, huellasVidsHold, video.src, true, 120000).catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
    if (!held || !held.ok) {
      await huellasVidsEval(tabId, huellasVidsDrop, null).catch(() => {});
      return { ok: false, error: `No se pudo leer el video de Vids (${(held && held.why) || 'sin respuesta'}).`, docUrl };
    }
    if (held.ftyp !== 'ftyp' || held.size < 200 * 1024) {
      await huellasVidsEval(tabId, huellasVidsDrop, null).catch(() => {});
      return { ok: false, error: `Lo que dio Vids no es un MP4 completo (${held.size} bytes, ${held.type}).`, docUrl };
    }
    const CHUNK = 3 * 1024 * 1024;
    const parts = [];
    try {
      for (let offset = 0; offset < held.size; offset += CHUNK) {
        const b64 = await huellasVidsEval(tabId, huellasVidsChunk, { offset, len: CHUNK }, false, 60000);
        if (typeof b64 !== 'string') return { ok: false, error: 'La pestaña de Vids perdió el video a mitad de lectura.', docUrl };
        parts.push(b64);
      }
    } finally {
      await huellasVidsEval(tabId, huellasVidsDrop, null).catch(() => {});
    }

    // kept in the document: only clips inserted in the timeline stay after a reload. With a scene selected in the
    // timeline the result's button says «Replace» (it would overwrite that scene): a real click on the editor's
    // empty margin lets go of the selection first (Escape does not), and «Replace» is never pressed
    let inserted = false;
    try {
      let ins = null;
      for (let i = 0; !(ins && !ins.replace) && i < 3; i++) {
        if (i > 0 || (ins && ins.replace)) {
          const margin = await huellasVidsEval(tabId, huellasVidsPage, { op: 'canvasMargin' }).catch(() => null);
          if (margin) {
            await huellasVidsClickAt(tabId, margin.x, margin.y);
            await sleep(600);
          }
        }
        // the card's buttons show on hover
        await huellasVidsCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(video.x), y: Math.round(video.y) }, 5000).catch(() => {});
        await sleep(500);
        ins = await huellasVidsEval(tabId, huellasVidsPage, { op: 'insertFor', src: video.src });
      }
      if (!ins || ins.replace) step('insert-missing', { replace: Boolean(ins && ins.replace) });
      if (ins && !ins.replace) {
        await huellasVidsClickAt(tabId, ins.x, ins.y);
        // with other scenes Vids asks «Insert in new scene»; a new document's empty first scene takes it at once
        const until = Date.now() + 8000;
        while (!inserted && Date.now() < until) {
          await sleep(700);
          const scene = await huellasVidsEval(tabId, huellasVidsPage, { op: 'insertNewScene' }).catch(() => null);
          if (scene) {
            await huellasVidsClickAt(tabId, scene.x, scene.y);
            await sleep(1500);
          }
          if (scene || (await huellasVidsEval(tabId, huellasVidsPage, { op: 'onCanvas', src: video.src }).catch(() => false))) inserted = true;
        }
      }
    } catch {}
    step('saved', { bytes: held.size, inserted });
    return { ok: true, parts, size: held.size, inserted, docUrl };
  } finally {
    const willCloseOnExit =
      createdByWorker &&
      workTab &&
      Boolean(
        requestedFresh ||
          cmd.closeTabAfter ||
          taintedOnExit ||
          cancelledOnExit ||
          opts.willCloseTab ||
          (opts.ownsFreshTab && huellasVidsActiveCount > 1)
      );
    if (attached) {
      await huellasVidsEval(tabId, huellasVidsPage, { op: 'watchStop' }, false, 3000).catch(() => {});
      const spot = await huellasVidsEval(tabId, huellasVidsPage, { op: 'canvasMargin' }, false, 5000).catch(() => null);
      await huellasVidsCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(spot ? spot.x : 2), y: Math.round(spot ? spot.y : 300) }, 3000).catch(() => {});
      await huellasVidsHush(tabId, 'end', true, step);
      if (!workTab) {
        await huellasVidsHush(tabId, 'release', false, step, false);
        if (mutedByUs) await huellasVidsMuteTab(tabId, false);
      }
      // Disarm «Leave site?» beforeunload prompts while CDP is still attached (docs.google.com has no scripting host_permission)
      if (willCloseOnExit) {
        await huellasVidsEval(tabId, huellasVidsDisarmBeforeUnload, null, false, 2000).catch(() => {});
      }
      await huellasVidsDetach(tabId);
    }
    const isTabAlreadyClosed = (tid) => Boolean(ctx.closedTabIds ? ctx.closedTabIds.has(tid) : ctx.tabClosed);
    const markTabClosed = (tid) => {
      if (ctx.closedTabIds) ctx.closedTabIds.add(tid);
      ctx.tabClosed = true;
    };
    if (taintedOnExit) {
      const taintedTarget = ctx.docUrl || (forceFresh ? '' : cmd.vidsDocUrl);
      const taintedId = taintedTarget ? await huellasVidsMarkDocTainted(taintedTarget) : '';
      let closedTab = false;
      if (!opts.deferClose && createdByWorker && workTab && !isTabAlreadyClosed(tabId)) {
        const outcome = await huellasVidsCloseTab(tabId);
        closedTab = outcome === 'closed' || outcome === 'closed-after-question';
        if (closedTab) markTabClosed(tabId);
      }
      step('doc-invalidated', { docId: taintedId, tabId, closedTab, createdByWorker });
    } else if (!opts.deferClose && (requestedFresh || cmd.closeTabAfter || cancelledOnExit) && createdByWorker && workTab && !isTabAlreadyClosed(tabId)) {
      const outcome = await huellasVidsCloseTab(tabId);
      if (outcome === 'closed' || outcome === 'closed-after-question') markTabClosed(tabId);
      step('tab-closed', { tabId, outcome, freshDoc: requestedFresh, cancelled: cancelledOnExit });
    }
    if (!opts.deferClose) {
      huellasVidsActiveTabIds.delete(tabId);
      for (const did of localOwnedDocIds) huellasVidsActiveDocIds.delete(did);
    }
  }
}
