// Comprehensive unit & regression tests for agy/clip-review-v2-1226:
//   A) 4x4 contact sheet (16 timestamped frames in 1 compact JPEG)
//   B) reviewPromptFor / imageReviewPrompt / fileReviewPrompt / parseReview / ARREGLO: -> Flow redo
//   C) Fast local ffmpeg pre-filter (empty/corrupt, black, frozen, unexpected cut, flash hint, fail-open)
//   D) Bounded concurrency semaphore (2-3 parallel Gemini web tabs + shared rate-limit backoff)
//   E) Extension stage 992 remote failure/close/silent + 1tabs edge case + serialized huellasOpenWorkTab
// Run: npx tsx --test tests/clipReviewV2.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  buildContactSheet,
  buildContactSheetTimes,
  clipAllowsCuts,
  clipHasFlashAction,
  createReviewSemaphore,
  evaluateLocalPrefilter,
  inspectClipLocally,
  parseLocalScanStderr,
  redoReasonFrom,
} from '../server/clipReviewTools';
import { imageReviewPrompt, parseImageReview, parseReview, reviewFrames, reviewPromptFor } from '../server/geminiProduction';
import { fileReviewPrompt, hasVerdict } from '../server/reviewFile';
import { buildFlowDeleteAndRedoPrompt } from '../server/flowCdpDriver';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const extensionFile = (name: string) => fs.readFileSync(path.join(HERE, '..', 'chrome-extension', name), 'utf8');
function piece(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `una sola vez: ${from}`);
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `falta: ${to}`);
  return source.slice(start, end);
}

// ============================================================================
// A. 4x4 Contact Sheet (reviewFrames / buildContactSheet)
// ============================================================================

test('buildContactSheetTimes covers start, middle and end monotonically for 3 s, 6 s, 8 s and 10 s clips', () => {
  for (const dur of [3, 6, 8, 10]) {
    const times = buildContactSheetTimes(dur, 16);
    assert.equal(times.length, 16);
    assert.ok(times[0] >= 0 && times[0] < dur * 0.15, `inicio (${dur}s): ${times[0]}`);
    assert.ok(times[7] > dur * 0.35 && times[8] < dur * 0.65, `medio (${dur}s)`);
    assert.ok(times[15] > dur * 0.85 && times[15] <= dur, `final (${dur}s): ${times[15]}`);
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i] >= times[i - 1], `monotónico (${dur}s): ${times[i - 1]} -> ${times[i]}`);
    }
  }
});

test('buildContactSheet produces 1 tiled 4x4 JPEG with drawtext timestamps and falls back cleanly without drawtext', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-sheet-'));
  try {
    // 1) ffmpeg build WITH drawtext
    const calls1: string[][] = [];
    const sheet1 = await buildContactSheet(
      'ffmpeg',
      '/fake/clip.mp4',
      path.join(tmp, 'with-draw'),
      async (_bin, args) => {
        calls1.push(args);
        const out = args[args.length - 1];
        if (out.endsWith('.jpg')) fs.writeFileSync(out, Buffer.alloc(12_000, 0xab));
        return { code: 0, stderr: 'Duration: 00:00:08.00, start: 0.000000' };
      },
      { durationSec: 8 }
    );
    assert.ok(sheet1);
    assert.equal(sheet1.withTimestamps, true);
    assert.equal(sheet1.times.length, 16);
    assert.equal(path.basename(sheet1.file), 'hoja_contacto_4x4.jpg');
    assert.equal(calls1.length, 1, '1 sola pasada ffmpeg cuando se pasa durationSec');
    assert.match(calls1[0].join(' '), /drawtext=.*tile=4x4/);

    // 2) ffmpeg build WITHOUT libfreetype/drawtext -> automatic clean fallback
    const calls2: string[][] = [];
    const sheet2 = await buildContactSheet(
      'ffmpeg',
      '/fake/clip.mp4',
      path.join(tmp, 'no-draw'),
      async (_bin, args) => {
        calls2.push(args);
        const vf = args[args.indexOf('-vf') + 1] || '';
        if (vf.includes('drawtext')) return { code: 1, stderr: "No such filter: 'drawtext'" };
        const out = args[args.length - 1];
        if (out.endsWith('.jpg')) fs.writeFileSync(out, Buffer.alloc(12_000, 0xcd));
        return { code: 0, stderr: '' };
      },
      { durationSec: 6 }
    );
    assert.ok(sheet2);
    assert.equal(sheet2.withTimestamps, false);
    assert.equal(sheet2.times.length, 16);
    assert.equal(calls2.length, 2);
    assert.doesNotMatch(calls2[1].join(' '), /drawtext/);
    assert.match(calls2[1].join(' '), /tile=4x4/);

    // 3) reviewFrames wrapper returns 1-element array with 16 times + contactSheet flag
    const frames = await reviewFrames(
      'ffmpeg',
      '/fake/clip.mp4',
      path.join(tmp, 'rf'),
      async (_bin, args) => {
        const out = args[args.length - 1];
        if (out.endsWith('.jpg')) fs.writeFileSync(out, Buffer.alloc(9_000, 0xef));
        return { code: 0, stderr: 'Duration: 00:00:08.00' };
      },
      { durationSec: 8 }
    );
    assert.equal(frames.length, 1, 'adjunta 1 sola imagen liviana en vez de 4 archivos');
    assert.equal(frames[0].contactSheet, true);
    assert.equal(frames[0].times?.length, 16);
    assert.equal(frames[0].durationSec, 8);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// B. Prompts, parseReview, parseImageReview & ARREGLO: -> Flow redo
// ============================================================================

test('reviewPromptFor uses real clip duration, 4x4 sheet, irreversible physics, anti-freeze, anti-clones, lighting and ARREGLO before final 3 lines', () => {
  const times = buildContactSheetTimes(6, 16);
  const p6 = reviewPromptFor(
    {
      clipNumber: 4,
      timeRange: '00:12 - 00:18',
      videoPrompt: 'Clip 4: A cannon crew fires a wooden ship cannon at night by candlelight; the main mast snaps in half.',
    },
    times,
    {
      durationSec: 6,
      contactSheet: true,
      localNotes: ['Pre-filtro local detectó un cambio brusco en 2.5 s.'],
    }
  );
  assert.match(p6, /un solo clip de 6 segundos/);
  assert.doesNotMatch(p6, /10 segundos/);
  assert.match(p6, /0-1 s, 1-2 s … 5-6 s/);
  assert.match(p6, /hoja de contacto 4×4 \(16 fotogramas/);
  assert.doesNotMatch(p6, /aunque el prompt lo pida/i, 'contradicción vieja de la línea 974 eliminada');
  assert.match(p6, /física irreversible y persistencia de daño/i);
  assert.match(p6, /regenera intacto es ❌/i);
  assert.match(p6, /botafuegos/i);
  assert.match(p6, /congeladas o rígidas como maniquíes/i);
  assert.match(p6, /gemelos\/clones/i);
  assert.match(p6, /luz de día entrando por una ventana en escena nocturna de velas/i);
  assert.match(p6, /explosiones modernas irreales/i);
  assert.match(p6, /cielo u horizonte moviéndose pegado/i);
  assert.match(p6, /Pre-filtro local detectó un cambio brusco en 2\.5 s/);

  // Final lines order: ARREGLO -> RESUMEN -> VEREDICTO -> CAUSA (preserves at(-2) === VEREDICTO:)
  const lines = p6.trim().split('\n');
  assert.ok(lines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(lines.at(-3)!.startsWith('RESUMEN:'));
  assert.ok(lines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(lines.at(-1)!.startsWith('CAUSA:'));
});

test('imageReviewPrompt keeps checks 1-6 intact and adds anti-clones, lighting/realism and ARREGLO before final 3 lines', () => {
  const prompt = imageReviewPrompt({
    what: 'el primer fotograma de un clip de 8 segundos de un documental histórico',
    imagePrompt: 'Three 18th-century sailors hauling rope on a wooden deck at night by lantern light.',
    videoPrompt: 'They pull the heavy rope together.',
    refNames: ['Captain James'],
    people: true,
  });
  assert.match(prompt, /5\) Cada persona que tiene imagen de referencia es ESA misma persona/);
  assert.match(prompt, /6\) Manos con cinco dedos/);
  assert.match(prompt, /7\) Si hay varias personas en escena, no hay gemelos ni clones/);
  assert.match(prompt, /8\) Coherencia de iluminación, hora del día y realismo histórico/);
  const lines = prompt.trim().split('\n');
  assert.ok(lines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(lines.at(-3)!.startsWith('RESUMEN:'));
  assert.ok(lines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(lines.at(-1)!.startsWith('CAUSA:'));
});

test('fileReviewPrompt keeps VEREDICTO as second-to-last line and describes 4x4 sheet & irreversible physics', () => {
  const q = fileReviewPrompt({
    request: 'Prompt de la escena: «El mástil se rompe bajo la tormenta.»',
    portal: false,
    seconds: 8,
    frameTimes: buildContactSheetTimes(8, 16),
    contactSheet: true,
  });
  const lines = q.trim().split('\n');
  assert.match(q, /hoja de contacto 4×4 \(16 fotogramas/);
  assert.match(q, /física irreversible y persistencia de daño/i);
  assert.ok(lines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(lines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(hasVerdict('ARREGLO: ninguno\nRESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna'));
});

test('parseReview, parseImageReview and redoReasonFrom extract ARREGLO cleanly and feed buildFlowDeleteAndRedoPrompt', () => {
  const bad = parseReview(
    [
      'Objetos: el mástil se parte a los 3 s y reaparece entero a los 6 s.',
      'Personas: 3 al principio, 3 al final, pide 3.',
      'ARREGLO: Keep the snapped mast broken on the deck until the final frame; remove the bright daylight from the cabin window.',
      'RESUMEN: El mástil roto se regenera entero y entra luz de día en escena nocturna.',
      'VEREDICTO: ❌',
      'CAUSA: video',
    ].join('\n')
  );
  assert.equal(bad.verdict, 'bad');
  assert.equal(bad.cause, 'video');
  assert.equal(bad.fix, 'Keep the snapped mast broken on the deck until the final frame; remove the bright daylight from the cabin window.');
  const reason = redoReasonFrom(bad);
  assert.match(reason, /Keep the snapped mast broken/);
  const flowRedo = buildFlowDeleteAndRedoPrompt(
    [
      {
        oldName: 'Clip_4',
        kind: 'video',
        fixReason: reason,
        prompt: 'The main mast snaps in half.',
        modelLabel: 'Omni 1.2 Flash',
        startingFrame: 'Inicial_4',
        durationSec: 8,
      },
    ],
    '16:9'
  );
  assert.match(flowRedo, /CRITICAL FIX REQUIRED \(failed previous visual check\): Keep the snapped mast broken/);

  // ARREGLO: ninguno -> empty fix
  const ok = parseReview('ARREGLO: ninguno.\nRESUMEN: Todo correcto.\nVEREDICTO: ✅\nCAUSA: ninguna');
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.fix, '');

  // Backward compatibility without ARREGLO: line
  const legacy = parseReview('RESUMEN: Todo estable.\nVEREDICTO: ✅\nCAUSA: ninguna');
  assert.equal(legacy.fix, '');

  // parseImageReview guard: empty «No debe verse:» followed by «ARREGLO:» does not leak ARREGLO into mustNot
  const img = parseImageReview(
    [
      'Debe verse: dos marineros distintos.',
      'No debe verse:',
      'ARREGLO: Make the two sailors visually distinct (different age, beard and coat).',
      'RESUMEN: Los dos marineros parecen gemelos idénticos.',
      'VEREDICTO: ❌',
      'CAUSA: imagen',
    ].join('\n')
  );
  assert.equal(img.mustNot, '');
  assert.equal(img.fix, 'Make the two sailors visually distinct (different age, beard and coat).');
});

// ============================================================================
// C. Fast Local ffmpeg Pre-Filter
// ============================================================================

test('local pre-filter parses freezes, blacks and cuts from single ffmpeg stderr and rejects real defects cleanly', () => {
  const stderrFrozen = [
    '  Duration: 00:00:08.00, start: 0.000000, bitrate: 4000 kb/s',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1.50',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 5.20',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 6.70',
  ].join('\n');
  const parsedFrozen = parseLocalScanStderr(stderrFrozen);
  assert.equal(parsedFrozen.durationSec, 8);
  assert.equal(parsedFrozen.freezes.length, 1);
  const dFrozen = evaluateLocalPrefilter(parsedFrozen, { videoPrompt: 'Sailors pull the anchor rope.' });
  assert.equal(dFrozen.reject, true);
  assert.match(dFrozen.reason, /congelado/i);
  assert.match(dFrozen.fix, /frozen or static/i);

  // Static B-roll is NEVER rejected for freeze
  const dBroll = evaluateLocalPrefilter(parsedFrozen, { isStaticBroll: true, imagePrompt: 'Old map' });
  assert.equal(dBroll.reject, false);

  // Unexpected hard cut on a single continuous take -> reject
  const stderrCut = [
    '  Duration: 00:00:08.00, start: 0.000000',
    '[Parsed_showinfo_4 @ 0x1] n:   0 pts: 32000 pts_time:4.125 fmt:yuv420p',
  ].join('\n');
  const parsedCut = parseLocalScanStderr(stderrCut);
  const dCut = evaluateLocalPrefilter(parsedCut, { videoPrompt: 'Slow dolly across the wooden ship deck.' });
  assert.equal(dCut.reject, true);
  assert.match(dCut.reason, /corte de cámara inesperado en 4\.1 s/i);
  assert.match(dCut.fix, /NO camera cuts/i);

  // Two-shot prompt or portal -> cut is allowed
  assert.equal(clipAllowsCuts({ videoPrompt: 'Two shots: first wide, then cut to a close-up.' }), true);
  assert.equal(evaluateLocalPrefilter(parsedCut, { videoPrompt: 'Two shots: wide then close-up.' }).reject, false);
  assert.equal(evaluateLocalPrefilter(parsedCut, { vfxEngine: 'LAB2_BLENDER', portalType: 'GLASS_PASS' }).reject, false);
  assert.equal(evaluateLocalPrefilter(parsedCut, { videoPrompt: 'Slow orbit.' }, { skipCutCheck: true }).reject, false);

  // Flash / cannon prompt with 1 scene spike -> warning note instead of false auto-reject
  assert.equal(clipHasFlashAction({ videoPrompt: 'A naval cannon fires with a bright muzzle flash.' }), true);
  const dFlash = evaluateLocalPrefilter(parsedCut, { videoPrompt: 'A naval cannon fires with a bright muzzle flash.' });
  assert.equal(dFlash.reject, false);
  assert.equal(dFlash.notes.length, 1);
  assert.match(dFlash.notes[0], /fogonazo\/explosión/);

  // Long black screen -> reject
  const stderrBlack = [
    '  Duration: 00:00:08.00, start: 0.000000',
    '[blackdetect @ 0x1] black_start:2.0 black_end:4.5 black_duration:2.5',
  ].join('\n');
  const dBlack = evaluateLocalPrefilter(parseLocalScanStderr(stderrBlack), { videoPrompt: 'Harbor scene.' });
  assert.equal(dBlack.reject, true);
  assert.match(dBlack.reason, /pantalla en negro/i);
});

test('inspectClipLocally rejects missing/empty files and fails open on synthetic/stub ffmpeg runs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-pre-'));
  try {
    const missing = await inspectClipLocally('ffmpeg', path.join(tmp, 'no-existe.mp4'), {});
    assert.equal(missing.reject, true);

    const tiny = path.join(tmp, 'tiny.mp4');
    fs.writeFileSync(tiny, Buffer.alloc(128, 0));
    const tinyRes = await inspectClipLocally('ffmpeg', tiny, {});
    assert.equal(tinyRes.reject, true);
    assert.match(tinyRes.reason, /vacío o corrupto/);

    // Stub /usr/bin/true (empty stderr, code 0) -> fail open so review proceeds cleanly
    const dummy = path.join(tmp, 'dummy.mp4');
    fs.writeFileSync(dummy, Buffer.alloc(20_000, 7));
    const stubRes = await inspectClipLocally('ffmpeg', dummy, {}, async () => ({ code: 0, stderr: '' }));
    assert.equal(stubRes.reject, false);

    // Undecodable bytes (code 1) -> fail open cleanly
    const errRes = await inspectClipLocally('ffmpeg', dummy, {}, async () => ({ code: 1, stderr: 'Invalid data' }));
    assert.equal(errRes.reject, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// D. Concurrency Semaphore & Rate-Limit Backoff
// ============================================================================

test('createReviewSemaphore allows 3 parallel slots, drops to 1 + cooldown on rateLimit, and recovers on success', async () => {
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const sem = createReviewSemaphore(3, {
    rateLimitCooldownMs: 5000,
    now: () => clock,
    sleepMs: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  const r3 = await sem.acquire();
  assert.ok(r1 && r2 && r3);
  assert.equal(sem.snapshot().inFlight, 3);

  // 4th caller queues until one releases
  let fourthGot = false;
  const p4 = sem.acquire().then((rel) => {
    fourthGot = true;
    return rel;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(fourthGot, false);
  assert.equal(sem.snapshot().queued, 1);

  r1!();
  const r4 = await p4;
  assert.equal(fourthGot, true);
  assert.equal(sem.snapshot().inFlight, 3);

  // Rate limit arrives -> effectiveLimit drops to 1 and cooldown pauses new acquisitions
  sem.noteRateLimit(3000);
  assert.equal(sem.snapshot().effectiveLimit, 1);
  r2!();
  r3!();
  r4!();
  assert.equal(sem.snapshot().inFlight, 0);

  const r5 = await sem.acquire();
  assert.ok(r5);
  assert.ok(clock >= 1_003_000, 'respetó el cooldown compartido');
  assert.ok(sleeps.length > 0);
  assert.equal(sem.snapshot().effectiveLimit, 1, 'sigue en 1 hasta confirmar un éxito');

  // While r5 is active at limit=1, r6 waits until r5 finishes + noteSuccess restores 3
  let sixthGot = false;
  const p6 = sem.acquire().then((rel) => {
    sixthGot = true;
    return rel;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(sixthGot, false);

  sem.noteSuccess();
  const r6 = await p6;
  assert.equal(sixthGot, true);
  assert.equal(sem.snapshot().effectiveLimit, 3);
  r5!();
  r6!();

  // shouldStop cancels cleanly
  const cancelled = await sem.acquire(() => true);
  assert.equal(cancelled, null);
});

// ============================================================================
// E. Extension: Stage 992 remote failures + 1tabs edge case + serialized work window
// ============================================================================

test('extension reports stage 992 failures/closed/silent immediately and frees silent 975/992 reservations', async () => {
  const BG = extensionFile('background.js');
  const st = {
    at: Date.parse('2026-12-26T16:00:00Z'),
    tabs: new Map<number, { id: number; url: string; active: boolean }>(),
    storage: {} as Record<string, any>,
    posted: [] as Array<{ url: string; body: any }>,
    endedWorkTabs: [] as Array<{ tabId: number; failed: boolean }>,
    tickTabs: new Map<number, number>(),
  };
  const listeners: any[] = [];
  const chrome: any = {
    tabs: { get: async (id: number) => ({ ...(st.tabs.get(id) || { id, url: '', active: false }) }) },
    storage: {
      local: {
        get: async (k: any) => {
          const keys = k === null ? Object.keys(st.storage) : [k].flat();
          return Object.fromEntries(keys.filter((x: string) => x in st.storage).map((x: string) => [x, structuredClone(st.storage[x])]));
        },
        getKeys: async () => Object.keys(st.storage),
        set: async (o: any) => void Object.assign(st.storage, JSON.parse(JSON.stringify(o))),
        remove: async (k: any) => void [k].flat().forEach((x: string) => delete st.storage[x]),
      },
    },
    runtime: { onMessage: { addListener: (fn: any) => void listeners.push(fn) } },
  };
  class Clock extends Date {
    static now() {
      return st.at;
    }
  }
  const ctx = vm.createContext({
    chrome,
    console,
    Date: Clock,
    setInterval: () => 0,
    clearInterval: () => {},
    sleep: () => new Promise((r) => setImmediate(r)),
    fetch: async (url: string, init: any = {}) => {
      st.posted.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    huellasDebugLog: () => {},
    huellasGeminiTickTabs: st.tickTabs,
    huellasMarkWorkTabEnded: (tabId: number, failed: boolean) => void st.endedWorkTabs.push({ tabId, failed }),
  });

  const branches = piece(
    BG,
    "  if (message.type === 'GEMINI_ORDER_FAILED' && sender?.tab?.id) {",
    "  if (message.type === 'GEMINI_ORDER_TAB_FRONT' && sender?.tab?.id) {"
  );
  const closedAndSilent = piece(
    BG,
    'async function huellasFailRemoteOrderOfClosedTab(closedTabId) {',
    'setInterval(() => {\n  void huellasCheckSilentOrderTabs().catch(() => {});'
  );
  const forwarder = piece(
    BG,
    'async function forwardRemoteStageResultIfAny(message, sender) {',
    'async function inspectGeminiTabLatestResponse(tabId) {'
  );
  vm.runInContext(
    `${forwarder}\n${closedAndSilent}\n` +
      `chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {\n${branches}\n  return false;\n});\n` +
      `globalThis.api = { closed: huellasFailRemoteOrderOfClosedTab, checkSilent: huellasCheckSilentOrderTabs };`,
    ctx
  );
  const api = (ctx as any).api;
  const sendFrom = (tabId: number, msg: any) =>
    new Promise<any>((resolve) => {
      let replied = false;
      for (const fn of listeners) {
        const ret = fn(msg, { tab: { id: tabId, url: 'https://gemini.google.com/app/x' } }, (r: any) => {
          replied = true;
          resolve(r === undefined ? undefined : structuredClone(r));
        });
        if (ret === true) replied = true;
      }
      if (!replied) resolve(undefined);
    });

  // 1) GEMINI_ORDER_FAILED for stage 992
  st.tabs.set(301, { id: 301, url: 'https://gemini.google.com/app/c1', active: false });
  st.storage.huellasRemoteStage_301 = { commandId: 'gprod-review-1', docId: 'doc-36', stageNumber: 992, startedAt: st.at };
  const rFail = await sendFrom(301, { type: 'GEMINI_ORDER_FAILED', stageNumber: 992, error: 'falló subida' });
  assert.deepEqual(rFail, { ok: true });
  assert.equal(st.posted.at(-1)!.body.remoteCommandId, 'gprod-review-1');
  assert.equal(st.posted.at(-1)!.body.failed, true);

  // 2) Closed tab for stage 992
  st.storage.huellasRemoteStage_302 = { commandId: 'gprod-review-2', docId: 'doc-36', stageNumber: 992, startedAt: st.at };
  await api.closed(302);
  assert.equal(st.posted.at(-1)!.body.remoteCommandId, 'gprod-review-2');
  assert.equal(st.posted.at(-1)!.body.failed, true);

  // 3) Silent frozen tab for stage 992 -> fails order, clears parallel reservation, stops ticks, marks work tab ended
  st.tabs.set(303, { id: 303, url: 'https://gemini.google.com/app/c3', active: false });
  st.storage.huellasRemoteStage_303 = { commandId: 'gprod-review-3', docId: 'doc-36', stageNumber: 992, startedAt: st.at };
  st.storage.huellasParallelAnalysis_303 = { videoAnalysisId: '', stageNumber: 992, startedAt: st.at };
  st.tickTabs.set(303, st.at);
  st.at += 160_000;
  await api.checkSilent();
  assert.equal(st.posted.at(-1)!.body.remoteCommandId, 'gprod-review-3');
  assert.equal(st.posted.at(-1)!.body.failed, true);
  assert.equal('huellasParallelAnalysis_303' in st.storage, false, 'libera reserva de pestaña congelada');
  assert.equal(st.tickTabs.has(303), false, 'detiene ticks de pestaña congelada');
  assert.deepEqual(st.endedWorkTabs, [{ tabId: 303, failed: true }]);
});

test('work-tabs.js fixes 1tabs edge case: transient about:blank load, focused 1tabs work window close, and serialized concurrent opens', async () => {
  const WT = extensionFile('work-tabs.js');
  const SEC = 1000;
  const MIN = 60 * SEC;
  const st = {
    at: Date.parse('2026-12-26T16:30:00Z'),
    tabs: new Map<number, any>(),
    storage: {} as Record<string, any>,
    focusedWinId: 1,
    windowsCreated: 0,
    nextId: 500,
    log: [] as Array<{ event: string; data: any }>,
  };
  const listeners = { message: [] as any[], removed: [] as any[] };
  const event = (arr?: any[]) => ({ addListener: (fn: any) => void (arr && arr.push(fn)) });
  const addTab = (url: string, windowId: number, over: any = {}) => {
    const t = { id: st.nextId++, windowId, url, status: 'complete', active: false, pinned: false, groupId: -1, ...over };
    st.tabs.set(t.id, t);
    return { ...t };
  };
  const windowOf = (id: number) => ({
    id,
    type: 'normal',
    state: 'normal',
    incognito: false,
    focused: id === st.focusedWinId,
    left: id * 1000,
    top: 0,
    width: 1000,
    height: 800,
    tabs: [...st.tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })),
  });
  const chrome: any = {
    tabs: {
      get: async (id: number) => {
        const t = st.tabs.get(id);
        if (!t) throw new Error('missing');
        return { ...t };
      },
      query: async () => [...st.tabs.values()].map((t) => ({ ...t })),
      create: async (p: any) => addTab(p.url, p.windowId ?? 1, { active: Boolean(p.active) }),
      update: async (id: number) => ({ ...st.tabs.get(id)! }),
      remove: async (id: number) => {
        if (st.tabs.delete(id)) for (const fn of listeners.removed) fn(id, {});
      },
      onRemoved: event(listeners.removed),
      onReplaced: event(),
    },
    windows: {
      get: async (id: number) => {
        if (![...st.tabs.values()].some((t) => t.windowId === id)) throw new Error('missing');
        return windowOf(id);
      },
      getAll: async () => [...new Set([...st.tabs.values()].map((t) => t.windowId))].map(windowOf),
      getLastFocused: async () => windowOf(st.focusedWinId),
      create: async (p: any) => {
        st.windowsCreated += 1;
        await new Promise((r) => setTimeout(r, 10));
        const wid = st.nextId++;
        addTab(p.url, wid, { active: true });
        return windowOf(wid);
      },
      update: async (id: number) => windowOf(id),
      onRemoved: event(),
    },
    storage: {
      local: {
        get: async (k: any) => {
          const keys = k === null ? Object.keys(st.storage) : [k].flat();
          return Object.fromEntries(keys.filter((x: string) => x in st.storage).map((x: string) => [x, structuredClone(st.storage[x])]));
        },
        set: async (o: any) => void Object.assign(st.storage, JSON.parse(JSON.stringify(o))),
        remove: async (k: any) => void [k].flat().forEach((x: string) => delete st.storage[x]),
      },
    },
    runtime: { onMessage: event(listeners.message), onStartup: event(), lastError: null },
    scripting: { executeScript: async () => [{ result: true }] },
    system: { display: { getInfo: (cb: any) => cb([]) } },
  };
  class Clock extends Date {
    static now() {
      return st.at;
    }
  }
  const ctx = vm.createContext({
    chrome,
    console,
    URL,
    Date: Clock,
    setTimeout: (fn: any) => setImmediate(fn),
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({ unattended: false }) }),
    sleep: () => new Promise((r) => setImmediate(r)),
    huellasDebugLog: (event: string, data: any) => void st.log.push({ event, data }),
    activeExternalAskTabId: null,
    activeExternalAskMap: new Map(),
    huellasAwakeHolds: new Map(),
    huellasSunoDrawOrders: new Map(),
    huellasFrontLock: null,
    huellasVidsBusy: false,
    huellasVidsQueue: [],
    huellasGeminiAcquiringCount: 0,
    huellasGeminiAcquiringSince: 0,
    huellasGeminiTabAssignedAt: new Map(),
    huellasOrigWindowsUpdate: async () => {},
    isGeminiTabCurrentlyBusy: async () => false,
    cdpSendWithTimeout: async () => false,
  });
  vm.runInContext(`${WT}\n;globalThis.api = { open: huellasOpenWorkTab, sweep: huellasWorkTabsSweep };`, ctx);
  const api = (ctx as any).api;

  // App window
  addTab('https://raydelw-a11y.github.io/Huellas-Master/', 1, { active: true });

  // 1) 3 concurrent huellasOpenWorkTab calls create ONLY ONE work window with 3 tabs inside
  const [t1, t2, t3] = await Promise.all([
    api.open('https://gemini.google.com/app'),
    api.open('https://gemini.google.com/app'),
    api.open('https://gemini.google.com/app'),
  ]);
  assert.equal(st.windowsCreated, 1, '3 aperturas concurrentes crean 1 sola ventana de trabajo');
  assert.equal(t1.windowId, t2.windowId);
  assert.equal(t2.windowId, t3.windowId);

  // Close t2 and t3 to leave a focused 1-tab work window (1tabs edge case!)
  await chrome.tabs.remove(t2.id);
  await chrome.tabs.remove(t3.id);
  st.focusedWinId = t1.windowId;
  st.tabs.get(t1.id).active = true;

  // 2) Momentary about:blank / loading sweep must NOT untag it via bg:work-tab-released
  st.tabs.get(t1.id).url = 'about:blank';
  st.tabs.get(t1.id).status = 'loading';
  await api.sweep();
  assert.equal(st.log.some((l) => l.event === 'bg:work-tab-released'), false, 'no suelta la pestaña mientras carga about:blank');

  // Tab finishes navigating to Gemini chat and receives IMAGE_REVIEW answer
  st.tabs.get(t1.id).url = 'https://gemini.google.com/app/557b3620d616213c';
  st.tabs.get(t1.id).status = 'complete';
  for (const fn of listeners.message) {
    fn({ type: 'GEMINI_RESPONSE_READY', stageNumber: 992, taskType: 'IMAGE_REVIEW', text: 'ok' }, { tab: st.tabs.get(t1.id) }, () => {});
  }

  // 3) Even though the 1-tab work window is focused (active:true), it closes at 4 min (NOT delayed 10 min by inView!)
  st.at += 4 * MIN;
  await api.sweep();
  assert.equal(st.tabs.has(t1.id), false, 'la ventana 1tabs de trabajo se cierra tras su margen normal de 3 min');
});
