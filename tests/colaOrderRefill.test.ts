import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inferDiskOriginalPieceKind,
  isCanonicalTextSourceAlias,
  listMatchingOriginalDirsInRoot,
  parseColaPendingItems,
  parseColaPendingItemsDetailed,
  resolveCanonicalTextSourceAlias,
  resolveViralOriginalFileInRoot,
  selectNextFromColaOrder,
  type ColaRawEntry,
  type SavedDiskRecipeCandidate,
} from '../server/colaOrderRefill';
import { ShortLaneQueue } from '../server/shortLaneQueue';

test('colaOrderRefill: picks strictly by ascending Cola order (#17 -> #18 -> #19), skipping ONLY docs already running or already published in :4200', () => {
  const rawCola: ColaRawEntry[] = [
    { order: 19, id: 'v31-dyk-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Empire State DYK', status: 'en_cola' },
    { order: 17, id: 'v33-t3-pov', docId: 'doc-1796304464154-ixuz', pieceType: 'trailer', slotLabel: 'Tráiler 3 (POV)', title: 'Cartagena 1708 POV', status: 'en_cola' },
    { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    { order: 20, id: 'ep07-tsunami2004-vc-new', docId: '', docLabel: 'Ep.07 · Tsunami 2004', pieceType: 'viral', slotLabel: 'VC Nuevo EN', clipId: 'vc-5', title: 'Tsunami 2004 VC', status: 'en_cola' },
    { order: 16, id: 'v16-vc4-done', docId: 'doc-1797014275797-0d88', pieceType: 'viral', slotLabel: 'VC#4', title: 'Already published', status: 'publicado' },
  ];

  const pending = parseColaPendingItems(rawCola);
  assert.deepEqual(
    pending.map((p) => p.order),
    [17, 18, 19, 20],
    'must include only en_cola items sorted strictly by order ASC'
  );
  assert.equal(pending[0].pieceKind, 'trailer');
  assert.equal(pending[0].trailerSlot, 3);
  assert.equal(pending[1].pieceKind, 'pov_contemplative');
  assert.equal(pending[2].pieceKind, 'did_you_know');
  assert.equal(pending[3].docId, 'doc-1798053715725-3e1a', 'must resolve Ep.07 Tsunami docId when empty');

  const diskRecipes: SavedDiskRecipeCandidate[] = [
    { docId: 'doc-1796304464154-ixuz', slot: 3, pieceKind: 'trailer', baseAt: 1001, label: 'Cartagena T3', pendingCount: 5, hasPeoplePending: false },
    { docId: 'doc-1797317860301-2lxy', clipId: 'pov-1', pieceKind: 'pov_contemplative', baseAt: 1002, label: 'Flota 1715 POV', pendingCount: 10, hasPeoplePending: false },
    { docId: 'doc-1795401867074-v32r', clipId: 'dyk-1', pieceKind: 'did_you_know', baseAt: 1003, label: 'Empire State DYK', pendingCount: 8, hasPeoplePending: true },
    { docId: 'doc-1798053715725-3e1a', clipId: 'vc-5', pieceKind: 'viral_clip', baseAt: 1004, label: 'Tsunami VC', pendingCount: 6, hasPeoplePending: false },
  ];

  // Case A: #17 is ALREADY published in :4200, and #19's doc (Empire State) is currently running -> MUST skip #17 (published) & #19 (running), and pick #18 and #20!
  const resA = selectNextFromColaOrder({
    colaPending: pending,
    diskRecipes,
    freeLanes: ['FLOW', 'GEMINI'],
    runningDocIds: new Set(['doc-1795401867074-v32r']),
    existingTargetBaseKeys: new Set(),
    publishedTargetKeys: new Set(['doc-1796304464154-ixuz~3']),
  });
  assert.deepEqual(resA.skippedAlreadyPublished.map((x) => x.order), [17]);
  assert.deepEqual(resA.skippedRunningDocs.map((x) => x.order), [19]);
  assert.deepEqual(resA.candidates.map((c) => c.colaOrder), [18, 20]);

  // Case B: #18 has NO saved recipe on disk -> MUST STOP at #18 and report blockedReason (NEVER jump ahead to #19 or #20!)
  const resB = selectNextFromColaOrder({
    colaPending: pending,
    diskRecipes: diskRecipes.filter((r) => r.docId !== 'doc-1797317860301-2lxy'),
    freeLanes: ['FLOW', 'VIDS', 'GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
    publishedTargetKeys: new Set(['doc-1796304464154-ixuz~3']),
  });
  assert.equal(resB.candidates.length, 0, 'must NOT skip #18 to jump ahead to #19 when #18 has no recipe');
  assert.equal(resB.blockedEntry?.order, 18);
  assert.match(resB.blockedReason, /#18/);

  // Case C: People-pending piece (#19) requires VIDS -> restricted strictly to allowedLanes: ['VIDS']
  const resC = selectNextFromColaOrder({
    colaPending: pending.filter((p) => p.order === 19),
    diskRecipes,
    freeLanes: ['VIDS'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(resC.candidates.length, 1);
  assert.deepEqual(resC.candidates[0].allowedLanes, ['VIDS']);
  assert.equal(resC.candidates[0].preferredLane, 'VIDS');

  // Case D (Skeptic R1 #1): VC#3 with explicit clipId missing -> MUST NEVER substitute VC#4 of the same doc!
  const vc3Missing = parseColaPendingItems([
    { order: 21, id: 'v16-vc3', docId: 'doc-1797014275797-0d88', pieceType: 'viral', slotLabel: 'VC#3', clipId: 'vc-3', title: 'Titanic VC#3', status: 'en_cola' },
  ]);
  const resD = selectNextFromColaOrder({
    colaPending: vc3Missing,
    diskRecipes: [
      { docId: 'doc-1797014275797-0d88', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 2000, label: 'Titanic VC#4', pendingCount: 5, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(resD.candidates.length, 0, 'must NEVER substitute VC#4 when Cola asks for VC#3');
  assert.match(resD.blockedReason, /vc-3/);

  // Case E (Skeptic R1 #2): Trailer 5 parses as slot 5 (NEVER coerced to 1); contradictory id/label blocks cleanly!
  const t5AndBad = parseColaPendingItems([
    { order: 22, id: 'v35-t5-timeline', docId: 'doc-1797317860301-2lxy', pieceType: 'trailer', slotLabel: 'Tráiler 5 (Timeline)', title: 'T5', status: 'en_cola' },
    { order: 23, id: 'v35-t5-conflict', docId: 'doc-1797317860301-2lxy', pieceType: 'trailer', slotLabel: 'Tráiler 1 (Épico)', title: 'Conflict', status: 'en_cola' },
  ]);
  assert.equal(t5AndBad[0].trailerSlot, 5);
  assert.equal(t5AndBad[1].trailerSlot, null);
  assert.ok(t5AndBad[1].invalidSlotReason, 'contradictory trailer slot must set invalidSlotReason');
  const resE = selectNextFromColaOrder({
    colaPending: [t5AndBad[1]],
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', slot: 1, pieceKind: 'trailer', baseAt: 3000, label: 'T1', pendingCount: 5, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(resE.candidates.length, 0, 'contradictory trailer slot must NEVER fall back to slot 1');
  assert.match(resE.blockedReason, /contradictorio/i);

  // Case F (Skeptic R2 #2 & #4):
  // - 2 POV recipes exist for doc-1797317860301-2lxy (one unavailable/cancelled + one pending linked to another colaId) -> MUST NOT substitute!
  // - A published recipe with pendingCount=0 linked via colaIdHint -> MUST be skipped as already_published without blocking!
  const fCola = parseColaPendingItems([
    { order: 24, id: 'v35-pov-done', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Published POV', status: 'en_cola' },
    { order: 25, id: 'v31-pov-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'ESB POV', status: 'en_cola' },
  ]);
  const resF = selectNextFromColaOrder({
    colaPending: fCola,
    diskRecipes: [
      // #24 already published in :4200 with pendingCount: 0, matched by colaIdHint
      { docId: 'doc-1797317860301-2lxy', clipId: 'pov-done', pieceKind: 'pov_contemplative', baseAt: 4001, label: 'Published POV', pendingCount: 0, hasPeoplePending: false, colaIdHint: 'v35-pov-done' },
      // #25 has TWO POV recipes on disk (one cancelled/0-pending + one linked to a different colaId) -> MUST block, NOT substitute!
      { docId: 'doc-1795401867074-v32r', clipId: 'pov-old', pieceKind: 'pov_contemplative', baseAt: 4002, label: 'Old POV', pendingCount: 0, hasPeoplePending: false },
      { docId: 'doc-1795401867074-v32r', clipId: 'pov-other', pieceKind: 'pov_contemplative', baseAt: 4003, label: 'Other POV', pendingCount: 8, hasPeoplePending: false, colaIdHint: 'v31-pov-other' },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
    publishedTargetKeys: new Set(['doc-1797317860301-2lxy#pov-done']),
  });
  assert.deepEqual(resF.skippedAlreadyPublished.map((x) => x.order), [24], '#24 published with 0 pending scenes must be skipped cleanly');
  assert.equal(resF.candidates.length, 0, '#25 must NOT substitute another POV recipe');
  assert.equal(resF.blockedEntry?.order, 25);

  // Case G (Skeptic R2 #3): v35-t3 without docId whose title mentions Cartagena -> MUST resolve to v35 (Flota 1715), NOT v33!
  const gCola = parseColaPendingItems([
    { order: 26, id: 'v35-t3-pov', docId: '', docLabel: 'Video 35 · Flota 1715', pieceType: 'trailer', slotLabel: 'Tráiler 3 (POV)', title: 'From Cartagena to Havana 1715', status: 'en_cola' },
  ]);
  assert.equal(gCola[0].docId, 'doc-1797317860301-2lxy', 'code v35 must win over Cartagena in title');
});

test('ShortLaneQueue auto-refill: fills free lanes from Cola order, overrides legacy wheel conflict, and notifies Dispatchers (throttled) when blocked', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-slq-autorefill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(onFile, '1');

  let clock = 1_700_000_000_000;
  const launched: Array<{ id: string; colaOrder?: number; lane: string }> = [];
  const blockedNotices: string[] = [];
  let provideCandidates = true;

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    defaultDocOrder: ['doc-A', 'doc-B', 'doc-C'],
    refillAlertCooldownMs: 10 * 60 * 1000,
    now: () => clock,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => {
      if (!provideCandidates) {
        return { candidates: [], blockedReason: 'El puesto #18 de la Cola aún no tiene receta guardada.' };
      }
      return {
        candidates: [
          {
            id: 'cola-18-docC',
            docId: 'doc-C', // Notice: doc-C is NOT first in legacy defaultDocOrder, but IS #18 in La Cola -> MUST launch!
            clipId: 'pov-1',
            pieceKind: 'pov_contemplative',
            baseAt: 200,
            allowedLanes: ['FLOW', 'VIDS', 'GEMINI'],
            authorized: true,
            authorizedBy: 'Autorrelleno Cola #18',
            colaOrder: 18,
            colaId: 'v35-pov',
          },
        ],
      };
    },
    onRefillBlocked: (info) => blockedNotices.push(info.reason),
    dispatchToLane: async (item, lane) => {
      launched.push({ id: item.id, colaOrder: item.colaOrder, lane });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  await q.tick();
  assert.equal(launched.length, 1);
  assert.equal(launched[0].id, 'cola-18-docC');
  assert.equal(launched[0].colaOrder, 18);

  // Now no candidates available -> triggers onRefillBlocked ONCE (throttled within 10 min)
  provideCandidates = false;
  await q.tick();
  await q.tick();
  assert.equal(blockedNotices.length, 1, 'blocked alert must be throttled within cooldown');
  assert.match(blockedNotices[0], /#18/);

  // After cooldown expires -> notifies again
  clock += 11 * 60 * 1000;
  await q.tick();
  assert.equal(blockedNotices.length, 2);
});

test('Skeptic R1 #4 & #5: Cola order precedes legacy queued items, and Mac load turning red during async refill aborts dispatch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-slq-r1-45-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(onFile, '1');

  // Test #4: legacy item already queued, but Cola #17 is discovered on tick -> Cola #17 MUST launch FIRST!
  const launched4: string[] = [];
  const q4 = new ShortLaneQueue({
    queueFile: path.join(dir, 'q4.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => ({
      candidates: [
        {
          id: 'cola-17-first',
          docId: 'doc-17',
          clipId: 'pov-17',
          pieceKind: 'pov_contemplative',
          baseAt: 170,
          allowedLanes: ['FLOW'],
          authorized: true,
          authorizedBy: 'Autorrelleno Cola #17',
          colaOrder: 17,
        },
      ],
    }),
    dispatchToLane: async (item) => {
      launched4.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q4.enqueue({
    id: 'legacy-old',
    docId: 'doc-legacy',
    clipId: 'vc-old',
    baseAt: 100,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Legacy',
  });
  await q4.tick();
  assert.deepEqual(launched4, ['cola-17-first'], 'Cola #17 MUST beat legacy queued item on the same lane');

  // Test #5: Mac load turns red (Blender starts) DURING async discoverRefillCandidates -> ZERO launches!
  let loadOk = true;
  let launched5 = 0;
  const q5 = new ShortLaneQueue({
    queueFile: path.join(dir, 'q5.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => (loadOk ? { ok: true, pressure: 1 } : { ok: false, reason: 'Blender arrancó durante autorrelleno' }),
    discoverRefillCandidates: async () => {
      loadOk = false; // Blender starts while refill is scanning disk!
      return {
        candidates: [
          {
            id: 'cola-18-blocked-by-load',
            docId: 'doc-18',
            clipId: 'pov-18',
            pieceKind: 'pov_contemplative',
            baseAt: 180,
            allowedLanes: ['FLOW'],
            authorized: true,
            authorizedBy: 'Autorrelleno Cola #18',
            colaOrder: 18,
          },
        ],
      };
    },
    dispatchToLane: async () => {
      launched5 += 1;
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  await q5.tick();
  assert.equal(launched5, 0, 'Must re-check Mac load after async refill and abort dispatch when load turns red');

  // Test #6 (Skeptic R2 #1): Cola #17 is blocked (no recipe), legacy item exists in queue -> legacy MUST NOT jump over #17, and onRefillBlocked MUST fire!
  const launched6: string[] = [];
  const blocked6: string[] = [];
  const q6 = new ShortLaneQueue({
    queueFile: path.join(dir, 'q6.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => ({
      candidates: [],
      blockedOrder: 17,
      blockedReason: 'El puesto #17 no tiene receta guardada.',
    }),
    onRefillBlocked: (info) => blocked6.push(info.reason),
    dispatchToLane: async (item) => {
      launched6.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q6.enqueue({
    id: 'legacy-must-wait',
    docId: 'doc-legacy',
    clipId: 'vc-old',
    baseAt: 100,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Legacy',
  });
  await q6.tick();
  assert.equal(launched6.length, 0, 'Legacy item must NEVER jump over blocked Cola #17');
  assert.equal(blocked6.length, 1, 'Dispatcher alert MUST fire when Cola #17 is blocked even if legacy items exist');

  // Test #7 (Skeptic R3 #1 & #2 & #3 & #4):
  // (a) Red load during refill enqueues #17 without launching; second tick in green launches #17 ONCE (no self-block!)
  // (b) If #17 was published while queued, it is retired and never launched!
  // (c) If #17 fails to enqueue (invalid), #18 is NOT enqueued behind it!
  // (d) If discoverRefillCandidates throws (read error), legacy items are suspended (haltDispatch: true)!
  let loadGreen7 = true;
  let turnedRedOnce7 = false;
  const launched7: string[] = [];
  const pending7 = parseColaPendingItems([
    { order: 17, id: 'v35-pov', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
  ]);
  const recipes7: SavedDiskRecipeCandidate[] = [
    { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
  ];
  const q7 = new ShortLaneQueue({
    queueFile: path.join(dir, 'q7.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => (loadGreen7 ? { ok: true, pressure: 1 } : { ok: false, reason: 'Carga roja' }),
    discoverRefillCandidates: (ctx) => {
      if (!turnedRedOnce7) {
        turnedRedOnce7 = true;
        loadGreen7 = false; // turn red right after first refill!
      }
      const sel = selectNextFromColaOrder({
        colaPending: pending7,
        diskRecipes: recipes7,
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
        publishedTargetKeys: new Set(),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
      };
    },
    dispatchToLane: async (item) => {
      launched7.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  await q7.tick(); // Enqueues #17, then load turns red -> 0 launches
  assert.equal(launched7.length, 0);
  assert.equal(q7.status().counts.queued, 1);

  loadGreen7 = true; // Now back to green -> MUST launch #17 ONCE (no self-block, no duplicate!)
  await q7.tick();
  assert.equal(launched7.length, 1, 'Previously queued #17 MUST launch once when Mac returns to green');

  // (b1) Queued #17 subsequently marked published (while STILL en_cola in liveColaOrdersById) -> retired on tick by publishedTargetKeys alone!
  const launchedPub: string[] = [];
  const qPub = new ShortLaneQueue({
    queueFile: path.join(dir, 'qpub.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => ({
      candidates: [],
      liveColaOrdersById: { 'v35-pov': 17 },
      publishedTargetKeys: ['doc-1797317860301-2lxy#pov-17'],
    }),
    dispatchToLane: async (item) => {
      launchedPub.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qPub.enqueue({
    id: 'cola-17-pub',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-pov',
  });
  await qPub.tick();
  assert.equal(launchedPub.length, 0, 'Queued item published in :4200 must be retired and NEVER launched');
  assert.equal(qPub.status().items[0].status, 'cancelled');
  assert.match(qPub.status().items[0].lastError || '', /publicada en :4200/i);

  // (b2) Skeptic R4 #1: Last item removed from en_cola (empty Cola via real parser) returns liveColaOrdersById: {} -> retires queued #17!
  const launchedEmpty: string[] = [];
  const qEmpty = new ShortLaneQueue({
    queueFile: path.join(dir, 'qempty.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => {
      const parsed = parseColaPendingItemsDetailed([
        { order: 17, id: 'v35-pov', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV', title: 'Retirado', status: 'descartado' },
      ]);
      assert.equal(parsed.invalidEnColaReasons.length, 0);
      assert.equal(parsed.items.length, 0);
      return {
        candidates: [],
        blockedReason: 'No hay piezas en estado en_cola en cola.json.',
        blockedOrder: null,
        haltDispatch: false,
        liveColaOrdersById: {},
        publishedTargetKeys: [],
        queuedBindings: [],
      };
    },
    dispatchToLane: async (item) => {
      launchedEmpty.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qEmpty.enqueue({
    id: 'cola-17-removed',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-pov',
  });
  await qEmpty.tick();
  assert.equal(launchedEmpty.length, 0, 'Last item removed from Cola (empty en_cola) must be retired and NEVER launched');
  assert.equal(qEmpty.status().items[0].status, 'cancelled');
  assert.match(qEmpty.status().items[0].lastError || '', /ya no está en_cola/i);

  // (b3) Skeptic R4 #2: Legacy queued item matching #17 (no colaId/colaOrder) gets bound to #17 so #18 NEVER jumps ahead!
  const launchedBind: string[] = [];
  const pendingBind = parseColaPendingItems([
    { order: 17, id: 'v35-pov', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    { order: 18, id: 'v31-dyk', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'ESB DYK', status: 'en_cola' },
  ]);
  const recipesBind: SavedDiskRecipeCandidate[] = [
    { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: true },
    { docId: 'doc-1795401867074-v32r', clipId: 'dyk-18', pieceKind: 'did_you_know', baseAt: 600, label: 'DYK 18', pendingCount: 5, hasPeoplePending: false },
  ];
  const qBind = new ShortLaneQueue({
    queueFile: path.join(dir, 'qbind.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    // Only FLOW is free; VIDS is busy (and #17 has people pending -> requires VIDS!)
    getLaneBusy: (lane) => (lane === 'FLOW' ? null : 'ocupado'),
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: pendingBind,
        diskRecipes: recipesBind,
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
      };
    },
    dispatchToLane: async (item) => {
      launchedBind.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  // Enqueue #17 as a LEGACY item (without colaId/colaOrder, and permissive allowedLanes: ['FLOW', 'VIDS'])
  qBind.enqueue({
    id: 'legacy-17',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    allowedLanes: ['FLOW', 'VIDS'],
    authorized: true,
    authorizedBy: 'Legacy',
  });
  await qBind.tick();
  assert.equal(launchedBind.length, 0, 'Legacy #17 bound to VIDS (people) must NOT launch on FLOW and #18 must NOT jump ahead');
  const bound17 = qBind.status().items.find((i) => i.id === 'legacy-17')!;
  assert.equal(bound17.colaId, 'v35-pov');
  assert.equal(bound17.colaOrder, 17);
  assert.deepEqual(bound17.allowedLanes, ['VIDS']);

  // (b4) Skeptic R4 #3: Malformed en_cola row (missing order) -> haltDispatch: true, preserves queued #17 without cancelling it!
  const parsedBad = parseColaPendingItemsDetailed([
    { order: 0, id: 'v35-pov', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV', title: 'Sin orden', status: 'en_cola' },
    { order: 18, id: 'v31-dyk', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'DYK', title: 'ESB', status: 'en_cola' },
  ]);
  assert.ok(parsedBad.invalidEnColaReasons.length >= 1, 'Malformed en_cola row must be reported in invalidEnColaReasons');
  const launchedBadRow: string[] = [];
  const qBadRow = new ShortLaneQueue({
    queueFile: path.join(dir, 'qbadrow.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => ({
      candidates: [],
      blockedReason: `Filas en_cola inválidas: ${parsedBad.invalidEnColaReasons.join('; ')}`,
      blockedOrder: 1,
      haltDispatch: true,
    }),
    dispatchToLane: async (item) => {
      launchedBadRow.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qBadRow.enqueue({
    id: 'cola-17-keep',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-pov',
  });
  await qBadRow.tick();
  assert.equal(launchedBadRow.length, 0, 'Malformed en_cola row MUST suspend dispatch');
  assert.equal(qBadRow.status().items[0].status, 'queued', 'Malformed en_cola row MUST preserve queued #17 untouched');

  // (c) Enqueue failure on #17 stops loop so #18 is NOT enqueued behind it
  const launchedFail: string[] = [];
  const qFail = new ShortLaneQueue({
    queueFile: path.join(dir, 'qfail.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => ({
      candidates: [
        // Invalid baseAt: 0 causes enqueueInternal to fail on #17!
        { id: 'bad-17', docId: 'doc-17', clipId: 'c17', baseAt: 0, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Cola #17', colaOrder: 17 },
        { id: 'ok-18', docId: 'doc-18', clipId: 'c18', baseAt: 180, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Cola #18', colaOrder: 18 },
      ],
    }),
    dispatchToLane: async (item) => {
      launchedFail.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  await qFail.tick();
  assert.equal(launchedFail.length, 0, '#18 must NEVER launch when #17 failed to enqueue');

  // (d) Read error (exception in discoverRefillCandidates) suspends legacy dispatch (haltDispatch: true)
  const launchedErr: string[] = [];
  const qErr = new ShortLaneQueue({
    queueFile: path.join(dir, 'qerr.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: () => {
      throw new Error('EACCES reading cola.json');
    },
    dispatchToLane: async (item) => {
      launchedErr.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qErr.enqueue({ id: 'leg-err', docId: 'doc-leg', clipId: 'vc-1', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Legacy' });
  await qErr.tick();
  assert.equal(launchedErr.length, 0, 'Read error on La Cola MUST halt dispatch so legacy items cannot bypass');

  // (e) Skeptic R5 #1: Same colaId substituted from VC#3 to VC#4 -> old VC#3 queued item is retired and VC#4 launches!
  const launchedSub: string[] = [];
  const qSub = new ShortLaneQueue({
    queueFile: path.join(dir, 'qsub.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-vc-slot', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'VC#4 nuevo', clipId: 'vc-4', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'vc-3', pieceKind: 'viral_clip', baseAt: 300, label: 'VC 3', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1797317860301-2lxy', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedSub.push(`${item.clipId}`);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qSub.enqueue({
    id: 'old-vc3',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'vc-3',
    pieceKind: 'viral_clip',
    baseAt: 300,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-vc-slot',
  });
  await qSub.tick();
  assert.deepEqual(launchedSub, ['vc-4'], 'Substituted VC#4 must launch while stale VC#3 for same colaId is retired');
  assert.equal(qSub.status().items.find((i) => i.id === 'old-vc3')?.status, 'cancelled');

  // (f) Skeptic R5 #2 + R6 #2: Queued `what: 'review'` for #17 must NOT be mistaken for a queued generation job!
  const launchedRev: string[] = [];
  let revInYellow = true;
  const qRev = new ShortLaneQueue({
    queueFile: path.join(dir, 'qrev.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    // Yellow memory (`yellowCloudAllowed: true`) defers `what: 'review'` while allowing cloud generation
    checkMacLoad: () => (revInYellow ? { ok: true, pressure: 2, yellowCloudAllowed: true } : { ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedRev.push(`${item.what || 'gen'}:${item.clipId}`);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qRev.enqueue({
    id: 'rev-17',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    what: 'review',
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Review',
  });
  await qRev.tick();
  assert.deepEqual(launchedRev, ['gen:pov-17'], 'Pending review must NOT prevent generation of #17 from being enqueued & launched in yellow');
  assert.equal(qRev.status().items.find((i) => i.id === 'rev-17')?.status, 'queued', 'Review must remain queued while memory is yellow');
  assert.equal(qRev.status().items.find((i) => i.id === 'rev-17')?.colaId, undefined, 'Review item must NOT be bound to generation colaId');

  // (g) Skeptic R6 #1: Same colaId substituted from VC#3 to VC#4 where VC#4 is ALREADY published -> stale VC#3 is retired and 0 launches!
  const launchedSubPub: string[] = [];
  const qSubPub = new ShortLaneQueue({
    queueFile: path.join(dir, 'qsubpub.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-vc-slot', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'VC#4 publicado', clipId: 'vc-4', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'vc-3', pieceKind: 'viral_clip', baseAt: 300, label: 'VC 3', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1797317860301-2lxy', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
        publishedTargetKeys: new Set(['doc-1797317860301-2lxy#vc-4']),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedSubPub.push(`${item.clipId}`);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qSubPub.enqueue({
    id: 'stale-vc3',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'vc-3',
    pieceKind: 'viral_clip',
    baseAt: 300,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-vc-slot',
  });
  await qSubPub.tick();
  assert.equal(launchedSubPub.length, 0, 'Stale VC#3 must NEVER launch when its colaId replacement VC#4 is already published');
  assert.equal(qSubPub.status().items.find((i) => i.id === 'stale-vc3')?.status, 'cancelled');

  // (h) Skeptic R6 doubt: #17 waiting on retryAfterMs backoff blocks #18, then launches #17 -> #18 in order once backoff expires!
  let fakeNow = 1_000_000;
  let failOnce17 = true;
  const launchedBackoff: string[] = [];
  const qBackoff = new ShortLaneQueue({
    queueFile: path.join(dir, 'qbackoff.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    now: () => fakeNow,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    dispatchToLane: async (item) => {
      if (item.id === 'bo-17' && failOnce17) {
        failOnce17 = false;
        return { ok: false, error: 'temporal', retryable: true };
      }
      launchedBackoff.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qBackoff.enqueue({
    id: 'bo-17',
    docId: 'doc-17',
    clipId: 'c17',
    pieceKind: 'pov_contemplative',
    baseAt: 170,
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Cola #17',
    colaOrder: 17,
    colaId: 'c-17',
  });
  qBackoff.enqueue({
    id: 'bo-18',
    docId: 'doc-18',
    clipId: 'c18',
    pieceKind: 'did_you_know',
    baseAt: 180,
    allowedLanes: ['VIDS'],
    authorized: true,
    authorizedBy: 'Cola #18',
    colaOrder: 18,
    colaId: 'c-18',
  });
  await qBackoff.tick(); // #17 fails retryably -> enters backoff; #18 MUST wait!
  assert.deepEqual(launchedBackoff, [], '#18 must NOT jump ahead while #17 is waiting on retryAfterMs backoff');
  fakeNow += 65_000; // backoff expires -> #17 launches first, then #18!
  await qBackoff.tick();
  assert.deepEqual(launchedBackoff, ['bo-17', 'bo-18'], 'After backoff expires, #17 MUST launch before #18');

  // (i) Skeptic R7 #1: Start with ONLY FLOW free (taken by #17), free GEMINI mid-tick while #17 dispatches ->
  // #18's stale VC#3 (replaced by published VC#4) MUST already be cancelled by full-Cola reconciliation and NEVER launch!
  let geminiBusyR7: string | null = 'ocupado';
  const launchedR7: string[] = [];
  const qR7 = new ShortLaneQueue({
    queueFile: path.join(dir, 'qr7.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'FLOW' ? null : lane === 'GEMINI' ? geminiBusyR7 : 'ocupado'),
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
          { order: 18, id: 'v31-vc-slot', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'VC#4 publicado', clipId: 'vc-4', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-3', pieceKind: 'viral_clip', baseAt: 300, label: 'VC 3', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
        publishedTargetKeys: new Set(['doc-1795401867074-v32r#vc-4']),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedR7.push(`${item.clipId}`);
      // Free GEMINI mid-tick during #17's dispatch!
      if (item.clipId === 'pov-17') geminiBusyR7 = null;
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qR7.enqueue({
    id: 'stale-18-vc3',
    docId: 'doc-1795401867074-v32r',
    clipId: 'vc-3',
    pieceKind: 'viral_clip',
    baseAt: 300,
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #18',
    colaOrder: 18,
    colaId: 'v31-vc-slot',
  });
  await qR7.tick();
  assert.deepEqual(launchedR7, ['pov-17'], 'Only #17 must launch; stale #18 VC#3 must NEVER launch even when GEMINI frees mid-tick');
  assert.equal(qR7.status().items.find((i) => i.id === 'stale-18-vc3')?.status, 'cancelled');

  // (j) Skeptic R8 #1: Start with ONLY FLOW free (taken by #17), #18 has NO recipe (missing), #19 is ALREADY queued for GEMINI;
  // GEMINI frees mid-tick during #17's dispatch -> ONLY #17 launches, #19 MUST wait behind #18 barrier, and #18 block is notified!
  let geminiBusyR8: string | null = 'ocupado';
  const launchedR8: string[] = [];
  const blockedR8: string[] = [];
  const qR8 = new ShortLaneQueue({
    queueFile: path.join(dir, 'qr8.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'FLOW' ? null : lane === 'GEMINI' ? geminiBusyR8 : 'ocupado'),
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
          { order: 18, id: 'v31-vc-missing', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'VC#4 sin receta', clipId: 'vc-4', status: 'en_cola' },
          { order: 19, id: 'v33-dyk-19', docId: 'doc-1796304464154-ixuz', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Cartagena DYK', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
          // #18 vc-4 has NO recipe on disk! Only stale vc-3 exists.
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-3', pieceKind: 'viral_clip', baseAt: 300, label: 'VC 3 viejo', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1796304464154-ixuz', clipId: 'dyk-19', pieceKind: 'did_you_know', baseAt: 900, label: 'DYK 19', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    onRefillBlocked: (info) => blockedR8.push(info.reason),
    dispatchToLane: async (item) => {
      launchedR8.push(`${item.clipId}`);
      if (item.clipId === 'pov-17') geminiBusyR8 = null; // free GEMINI mid-tick!
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qR8.enqueue({
    id: 'stale-18-unres',
    docId: 'doc-1795401867074-v32r',
    clipId: 'vc-3',
    pieceKind: 'viral_clip',
    baseAt: 300,
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #18',
    colaOrder: 18,
    colaId: 'v31-vc-missing',
  });
  qR8.enqueue({
    id: 'queued-19',
    docId: 'doc-1796304464154-ixuz',
    clipId: 'dyk-19',
    pieceKind: 'did_you_know',
    baseAt: 900,
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #19',
    colaOrder: 19,
    colaId: 'v33-dyk-19',
  });
  await qR8.tick();
  assert.deepEqual(launchedR8, ['pov-17'], 'Only #17 must launch; #19 MUST NOT jump over missing #18 when GEMINI frees mid-tick');
  assert.equal(qR8.status().items.find((i) => i.id === 'stale-18-unres')?.status, 'cancelled', 'Stale VC#3 for unresolved #18 must be retired');
  assert.equal(qR8.status().items.find((i) => i.id === 'queued-19')?.status, 'queued', '#19 must stay queued behind #18 barrier');
  assert.ok(blockedR8.some((r) => /#18/.test(r)), 'Dispatcher alert MUST report #18 missing recipe block');

  // (k) Skeptic R9 #1: Temporary disappearance of #17's recipe suspends without cancelling; when same version returns, #17 launches ONCE!
  let recipePresentK = false;
  const launchedK: string[] = [];
  const qK = new ShortLaneQueue({
    queueFile: path.join(dir, 'qk.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
        ]),
        diskRecipes: recipePresentK
          ? [{ docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false }]
          : [],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedK.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qK.enqueue({
    id: 'cola-17-temp',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-pov-17',
  });
  await qK.tick(); // Recipe temporarily missing -> MUST suspend, NOT cancel!
  assert.equal(launchedK.length, 0);
  assert.equal(qK.status().items[0].status, 'queued', 'Temporarily missing recipe must preserve #17 in queued status');

  recipePresentK = true; // Same recipe version returns -> MUST recover and launch ONCE!
  await qK.tick();
  assert.deepEqual(launchedK, ['cola-17-temp'], 'When same recipe returns, #17 must recover and launch exactly once');

  // (l) Skeptic R9 #2: Start with ONLY FLOW free (#17), #18 has valid unqueued recipe, #19 already queued;
  // GEMINI frees mid-tick during #17's dispatch -> launch order MUST be #17, then #18, then #19 (when 3rd lane opens)!
  let geminiBusyL: string | null = 'ocupado';
  let vidsBusyL: string | null = 'ocupado';
  const launchedL: string[] = [];
  const qL = new ShortLaneQueue({
    queueFile: path.join(dir, 'ql.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'FLOW' ? null : lane === 'GEMINI' ? geminiBusyL : vidsBusyL),
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
          { order: 18, id: 'v31-vc-18', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'ESB VC#4', clipId: 'vc-4', status: 'en_cola' },
          { order: 19, id: 'v33-dyk-19', docId: 'doc-1796304464154-ixuz', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Cartagena DYK', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1796304464154-ixuz', clipId: 'dyk-19', pieceKind: 'did_you_know', baseAt: 900, label: 'DYK 19', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
      };
    },
    dispatchToLane: async (item) => {
      launchedL.push(`${item.clipId}`);
      if (item.clipId === 'pov-17') geminiBusyL = null; // free GEMINI mid-tick!
      if (item.clipId === 'vc-4') vidsBusyL = null; // free VIDS mid-tick!
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qL.enqueue({
    id: 'queued-19-l',
    docId: 'doc-1796304464154-ixuz',
    clipId: 'dyk-19',
    pieceKind: 'did_you_know',
    baseAt: 900,
    allowedLanes: ['GEMINI', 'VIDS'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #19',
    colaOrder: 19,
    colaId: 'v33-dyk-19',
  });
  await qL.tick();
  assert.deepEqual(launchedL, ['pov-17', 'vc-4', 'dyk-19'], 'Mid-tick newly freed lanes MUST re-consult La Cola and launch #17 -> #18 -> #19 in strict order');

  // (m) Skeptic R10 #1: Initially ONLY GEMINI is free; #17 is queued (prefers FLOW), #18 has valid unqueued recipe, #19 is queued;
  // FLOW frees during post-refill checkMacLoad -> #17 takes FLOW, GEMINI remains free -> GEMINI MUST receive #18 (NEVER #19)!
  let flowBusyM: string | null = 'ocupado';
  let loadCallsM = 0;
  const launchedM: Array<{ clipId: string; lane: string }> = [];
  const qM = new ShortLaneQueue({
    queueFile: path.join(dir, 'qm.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'GEMINI' ? null : lane === 'FLOW' ? flowBusyM : 'ocupado'),
    checkMacLoad: () => {
      loadCallsM += 1;
      // Call 1 = initialLoad, Call 2 = laneLoad, Call 3 = postRefillLoad -> FLOW frees here!
      if (loadCallsM === 3) flowBusyM = null;
      return { ok: true, pressure: 1 };
    },
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
          { order: 18, id: 'v31-vc-18', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'ESB VC#4', clipId: 'vc-4', status: 'en_cola' },
          { order: 19, id: 'v33-dyk-19', docId: 'doc-1796304464154-ixuz', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Cartagena DYK', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1796304464154-ixuz', clipId: 'dyk-19', pieceKind: 'did_you_know', baseAt: 900, label: 'DYK 19', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
        firstUnqueuedPendingOrder: sel.firstUnqueuedPendingOrder,
      };
    },
    dispatchToLane: async (item, lane) => {
      launchedM.push({ clipId: String(item.clipId), lane });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qM.enqueue({
    id: 'queued-17-m',
    docId: 'doc-1797317860301-2lxy',
    clipId: 'pov-17',
    pieceKind: 'pov_contemplative',
    baseAt: 500,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW', 'VIDS', 'GEMINI'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #17',
    colaOrder: 17,
    colaId: 'v35-pov-17',
  });
  qM.enqueue({
    id: 'queued-19-m',
    docId: 'doc-1796304464154-ixuz',
    clipId: 'dyk-19',
    pieceKind: 'did_you_know',
    baseAt: 900,
    allowedLanes: ['GEMINI'],
    authorized: true,
    authorizedBy: 'Autorrelleno Cola #19',
    colaOrder: 19,
    colaId: 'v33-dyk-19',
  });
  await qM.tick();
  assert.deepEqual(
    launchedM,
    [
      { clipId: 'pov-17', lane: 'FLOW' },
      { clipId: 'vc-4', lane: 'GEMINI' },
    ],
    'When FLOW frees during post-refill check and #17 takes FLOW, GEMINI MUST receive #18 (not #19!)'
  );

  // (n) Skeptic R11 #1: #17's doc is ALREADY running in VIDS; #18 is ALSO same doc as #17; #19 is a different doc ->
  // #19 MUST launch on FLOW immediately (never paralyzed by #17/#18's busy doc!), and when #17's doc finishes, #17 launches first!
  let busyDoc17 = true;
  const launchedN: string[] = [];
  const qN = new ShortLaneQueue({
    queueFile: path.join(dir, 'qn.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'VIDS' && busyDoc17 ? 'doc-1797317860301-2lxy#other' : null),
    getActiveDocIds: () => (busyDoc17 ? ['doc-1797317860301-2lxy'] : []),
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    discoverRefillCandidates: (ctx) => {
      const sel = selectNextFromColaOrder({
        colaPending: parseColaPendingItems([
          { order: 17, id: 'v35-pov-17', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
          { order: 18, id: 'v35-dyk-18', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Flota 1715 DYK', status: 'en_cola' },
          { order: 19, id: 'v31-vc-19', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Viral Clip', title: 'ESB VC#4', clipId: 'vc-4', status: 'en_cola' },
        ]),
        diskRecipes: [
          { docId: 'doc-1797317860301-2lxy', clipId: 'pov-17', pieceKind: 'pov_contemplative', baseAt: 500, label: 'POV 17', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1797317860301-2lxy', clipId: 'dyk-18', pieceKind: 'did_you_know', baseAt: 510, label: 'DYK 18', pendingCount: 5, hasPeoplePending: false },
          { docId: 'doc-1795401867074-v32r', clipId: 'vc-4', pieceKind: 'viral_clip', baseAt: 400, label: 'VC 4', pendingCount: 5, hasPeoplePending: false },
        ],
        freeLanes: ctx.freeLanes,
        runningDocIds: new Set(ctx.runningDocIds),
        queuedTargetBaseKeys: new Set(ctx.queuedTargetBaseKeys),
        existingTargetBaseKeys: new Set(ctx.existingTargetBaseKeys),
      });
      return {
        candidates: sel.candidates,
        blockedReason: sel.blockedReason,
        blockedOrder: sel.blockedEntry ? sel.blockedEntry.order : null,
        liveColaOrdersById: sel.liveColaOrdersById,
        publishedTargetKeys: sel.publishedTargetKeys,
        queuedBindings: sel.queuedBindings,
        liveColaExpectedTargetBaseById: sel.liveColaExpectedTargetBaseById,
        firstUnqueuedPendingOrder: sel.firstUnqueuedPendingOrder,
      };
    },
    dispatchToLane: async (item) => {
      launchedN.push(String(item.clipId));
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  await qN.tick(); // #17 and #18 share busy doc-1797317860301-2lxy -> #19 MUST launch immediately!
  assert.deepEqual(launchedN, ['vc-4'], '#19 (other doc) MUST launch while #17 & #18 share a busy doc');

  busyDoc17 = false; // #17's doc finishes -> #17 MUST recover priority and launch next (NOT #18)!
  await qN.tick();
  assert.deepEqual(launchedN, ['vc-4', 'pov-17'], 'When busy doc finishes, #17 MUST launch before #18');

  // (o) Disk original pieceKind inference for POV/DYK saved without explicit pieceKind field + Skeptic R1 #1/#2
  assert.deepEqual(inferDiskOriginalPieceKind('vc-pov-havana-1715'), { ok: true, pieceKind: 'pov_contemplative' });
  assert.deepEqual(inferDiskOriginalPieceKind('v31-dyk-1'), { ok: true, pieceKind: 'did_you_know' });
  assert.deepEqual(inferDiskOriginalPieceKind('vc-1796261037955-4'), { ok: true, pieceKind: 'viral_clip' });
  assert.deepEqual(inferDiskOriginalPieceKind('vc-did_you_knowledge'), { ok: true, pieceKind: 'viral_clip' }, 'partial did_you_knowledge must NOT match did_you_know');
  assert.deepEqual(inferDiskOriginalPieceKind('vc-pov-havana-1715', 'viral_clip'), { ok: true, pieceKind: 'viral_clip' });
  assert.equal(inferDiskOriginalPieceKind('vc-pov-havana-1715', 'pov_contemplative', 'viral_clip').ok, false);
  assert.equal(inferDiskOriginalPieceKind('vc-pov-dyk-1').ok, false);

  // End-to-end selection for #18 (vc-pov-havana-1715) and #19 (v31-dyk-1) using inferred kinds
  const k18 = inferDiskOriginalPieceKind('vc-pov-havana-1715');
  const k19 = inferDiskOriginalPieceKind('v31-dyk-1');
  assert.equal(k18.ok && k19.ok, true);
  const sel1819 = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
      { order: 19, id: 'v31-dyk-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'ESB DYK', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-havana-1715', pieceKind: (k18 as any).pieceKind, baseAt: 1798721703309, label: 'POV 1715', pendingCount: 22, hasPeoplePending: false },
      { docId: 'doc-1795401867074-v32r', clipId: 'v31-dyk-1', pieceKind: (k19 as any).pieceKind, baseAt: 1798721709999, label: 'ESB DYK', pendingCount: 24, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW', 'GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.deepEqual(
    sel1819.candidates.map((c) => `${c.colaOrder}:${c.clipId}`),
    ['18:vc-pov-havana-1715', '19:v31-dyk-1'],
    'Inferred POV (#18) and DYK (#19) recipes MUST be selected in ascending order'
  );

  // Skeptic R1 #1 + R2 #1: Conflicting recipe for #18 even with pendingCount: 0 (0 valid shots) MUST block #18!
  const kBad = inferDiskOriginalPieceKind('vc-pov-dyk-1');
  assert.equal(kBad.ok, false);
  const selConflict = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-dyk-1', pieceKind: 'viral_clip', baseAt: 100, label: 'Conflict 0 shots', pendingCount: 0, hasPeoplePending: false, colaIdHint: 'v35-pov-contemplativo', kindConflictError: (kBad as any).error },
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-other', pieceKind: 'pov_contemplative', baseAt: 200, label: 'Other POV', pendingCount: 10, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selConflict.candidates.length, 0, 'Conflicting recipe on disk (even with 0 shots) MUST block slot instead of picking another POV');
  assert.equal(selConflict.blockedEntry?.order, 18);

  // Skeptic R2 #2: Valid exact recipe for #18 MUST still launch when a conflicting recipe belongs ONLY to a DIFFERENT colaIdHint!
  const selIsolated = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', clipId: 'vc-pov-havana-1715', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-dyk-other', pieceKind: 'viral_clip', baseAt: 100, label: 'Alien conflict', pendingCount: 0, hasPeoplePending: false, colaIdHint: 'v35-other-slot', kindConflictError: (kBad as any).error },
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-havana-1715', pieceKind: 'pov_contemplative', baseAt: 200, label: 'Exact POV 18', pendingCount: 10, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.deepEqual(
    selIsolated.candidates.map((c) => `${c.colaOrder}:${c.clipId}`),
    ['18:vc-pov-havana-1715'],
    'Valid exact #18 MUST NOT be paralyzed by a conflicting recipe explicitly linked to a different Cola slot'
  );

  // Skeptic R3 #1: Valid-kind POV recipe for #18 with 0 valid shots (pendingCount: 0, no conflict) MUST block #18 instead of picking another POV!
  const selZeroShots = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-havana-1715', pieceKind: 'pov_contemplative', baseAt: 100, label: '0 shots POV 18', pendingCount: 0, hasPeoplePending: false, colaIdHint: 'v35-pov-contemplativo' },
      { docId: 'doc-1797317860301-2lxy', clipId: 'vc-pov-other', pieceKind: 'pov_contemplative', baseAt: 200, label: 'Other POV', pendingCount: 10, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selZeroShots.candidates.length, 0, '0-shot valid-kind recipe linked to #18 MUST block #18 without substituting another POV');
  assert.equal(selZeroShots.blockedEntry?.order, 18);

  // Ready-for-montage (#18 has all scenes generated on disk) MUST NOT stall FLOW/VIDS and MUST advance to #19!
  const selReadyMontage = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
      { order: 19, id: 'v31-dyk-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Empire State DYK', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: '__pov_contemplative__', pieceKind: 'pov_contemplative', baseAt: 100, label: 'POV 18 listo', pendingCount: 0, allScenesGenerated: true, hasPeoplePending: false },
      { docId: 'doc-1795401867074-v32r', clipId: 'v31-dyk-1', pieceKind: 'did_you_know', baseAt: 200, label: 'DYK 19', pendingCount: 8, allScenesGenerated: false, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.deepEqual(selReadyMontage.candidates.map((c) => `${c.colaOrder}:${c.clipId}`), ['19:v31-dyk-1']);
  assert.equal(selReadyMontage.skippedReadyForMontage.length, 1);
  assert.equal(selReadyMontage.blockedEntry, null);

  // notReadyReason (e.g. POV Contemplativo groupReview='warn') MUST report exact reason instead of 'sin escenas pendientes'
  const selNotReady = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: '__pov_contemplative__', pieceKind: 'pov_contemplative', baseAt: 100, label: 'POV 18 warn', pendingCount: 7, allScenesGenerated: false, hasPeoplePending: false, notReadyReason: 'La revisión conjunta de POV Contemplativo dio «warn»: requiere confirmación manual.' },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selNotReady.candidates.length, 0);
  assert.match(selNotReady.blockedReason, /warn/i);

  // Skeptic R1 #2: POV already mounted via manual warn override MUST advance to #19 instead of blocking on notReadyReason
  const selMountedWarn = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
      { order: 19, id: 'v31-dyk-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know EN', title: 'Empire State DYK', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: '__pov_contemplative__', pieceKind: 'pov_contemplative', baseAt: 100, label: 'POV 18 mounted', pendingCount: 0, allScenesGenerated: false, alreadyMountedForBaseAt: true, hasPeoplePending: false, notReadyReason: 'warn' },
      { docId: 'doc-1795401867074-v32r', clipId: 'v31-dyk-1', pieceKind: 'did_you_know', baseAt: 200, label: 'DYK 19', pendingCount: 8, allScenesGenerated: false, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.deepEqual(selMountedWarn.candidates.map((c) => `${c.colaOrder}:${c.clipId}`), ['19:v31-dyk-1']);
  assert.equal(selMountedWarn.skippedReadyForMontage.length, 1);

  // Skeptic R1 #3: when ALL en_cola slots are ready for montage, blockedReason distinguishes ready-for-montage from published
  const selAllMontage = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 18, id: 'v35-pov-contemplativo', docId: 'doc-1797317860301-2lxy', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Flota 1715 POV', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1797317860301-2lxy', clipId: '__pov_contemplative__', pieceKind: 'pov_contemplative', baseAt: 100, label: 'POV 18 listo', pendingCount: 0, allScenesGenerated: true, hasPeoplePending: false },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selAllMontage.candidates.length, 0);
  assert.match(selAllMontage.blockedReason, /listos para montaje/i);

  // Despachador 12/31 10:43 AM + Skeptic R1 #2: ONLY when VIDS is paused due to daily quota exhaustion (`vidsQuotaExhausted: true`)
  // do people-scenes fall back to free GEMINI (0 cr); manual pause keeps VIDS restriction!
  const selVidsManualPause = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 20, id: 'ep07-tsunami2004-vc-new', docId: 'doc-1798053715725-3e1a', pieceType: 'viral', slotLabel: 'Nuevo VC EN', title: 'Tsunami 2004', clipId: 'vc-1798055084881-3', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1798053715725-3e1a', clipId: 'vc-1798055084881-3', pieceKind: 'viral_clip', baseAt: 300, label: 'Tsunami #20', pendingCount: 4, allScenesGenerated: false, hasPeoplePending: true },
    ],
    freeLanes: ['GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
    pausedLanes: new Set(['VIDS']),
    vidsQuotaExhausted: false,
  });
  assert.equal(selVidsManualPause.candidates.length, 0, 'Manual VIDS pause MUST NOT reroute people-scenes to GEMINI');

  const selVidsQuota = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 20, id: 'ep07-tsunami2004-vc-new', docId: 'doc-1798053715725-3e1a', pieceType: 'viral', slotLabel: 'Nuevo VC EN', title: 'Tsunami 2004', clipId: 'vc-1798055084881-3', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1798053715725-3e1a', clipId: 'vc-1798055084881-3', pieceKind: 'viral_clip', baseAt: 300, label: 'Tsunami #20', pendingCount: 4, allScenesGenerated: false, hasPeoplePending: true },
    ],
    freeLanes: ['GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
    pausedLanes: new Set(['VIDS']),
    vidsQuotaExhausted: true,
  });
  assert.equal(selVidsQuota.candidates.length, 1);
  assert.deepEqual(selVidsQuota.candidates[0].allowedLanes, ['FLOW', 'GEMINI']);
  assert.equal(selVidsQuota.candidates[0].preferredLane, 'auto');
});

test('texto-* text-source aliases and colaId-linked trailer/viral/pov originals (#21 Mariel, #22 Alcatraz, #23 Normandía)', () => {
  assert.equal(resolveCanonicalTextSourceAlias('texto-ep-02-video-mariel-1980'), 'texto-mariel');
  assert.equal(resolveCanonicalTextSourceAlias('texto-ep-04-alcatraz-1962'), 'texto-alcatraz');
  assert.equal(resolveCanonicalTextSourceAlias('texto-ep-05-de-normandia-a-paris-1944'), 'texto-normandia');
  assert.equal(resolveCanonicalTextSourceAlias('texto-mariel'), 'texto-mariel');
  assert.equal(resolveCanonicalTextSourceAlias('doc-1795401867074-v32r'), 'doc-1795401867074-v32r');
  assert.equal(resolveCanonicalTextSourceAlias('texto-mariel-alcatraz'), 'texto-mariel-alcatraz', 'ambiguous texto id must stay unchanged');

  const known = new Set(['texto-mariel', 'texto-alcatraz', 'texto-normandia']);
  const colaPending = parseColaPendingItems(
    [
      { order: 21, id: 'ep02-mariel-vc1', docLabel: 'Ep. 02 · Mariel 1980', pieceType: 'viral', slotLabel: 'VC#1 EN', title: 'Mariel 1980', status: 'en_cola' },
      { order: 22, id: 'ep04-alcatraz-t4-mystery', docLabel: 'Ep. 04 · Alcatraz 1962', pieceType: 'trailer', slotLabel: 'Tráiler 4 (Misterio)', title: 'Alcatraz 1962', status: 'en_cola' },
      { order: 23, id: 'ep05-normandia-pov-contemplativo', docLabel: 'Ep. 05 · Normandía 1944', pieceType: 'viral', slotLabel: 'POV Contemplativo EN', title: 'Normandía 1944', status: 'en_cola' },
    ],
    known
  );
  const diskRecipes = [
    { docId: 'texto-mariel', clipId: 'vc-txt-ep-02-video-mariel-1980-1798731718525', colaIdHint: 'ep02-mariel-vc1', pieceKind: 'viral_clip' as const, baseAt: 1798755524776, label: 'Mariel #21', pendingCount: 24, allScenesGenerated: false, hasPeoplePending: false },
    { docId: 'texto-alcatraz', clipId: 'vc-txt-ep-04-alcatraz-1962-1798731741862', colaIdHint: 'ep04-alcatraz-t4-mystery', pieceKind: 'trailer' as const, baseAt: 1798755524776, label: 'Alcatraz #22', pendingCount: 23, allScenesGenerated: false, hasPeoplePending: false },
    { docId: 'texto-normandia', clipId: 'vc-txt-ep-05-de-normandia-a-paris-1944-1798721432430', colaIdHint: 'ep05-normandia-pov-contemplativo', pieceKind: 'pov_contemplative' as const, baseAt: 1798755524776, label: 'Normandía #23', pendingCount: 24, allScenesGenerated: false, hasPeoplePending: false },
  ];

  const sel = selectNextFromColaOrder({
    colaPending,
    diskRecipes,
    freeLanes: ['FLOW', 'GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(sel.blockedReason, '');
  assert.equal(sel.candidates.length, 2);
  assert.equal(sel.candidates[0].colaId, 'ep02-mariel-vc1');
  assert.equal(sel.candidates[0].clipId, 'vc-txt-ep-02-video-mariel-1980-1798731718525');
  assert.equal(sel.candidates[1].colaId, 'ep04-alcatraz-t4-mystery');
  assert.equal(sel.candidates[1].clipId, 'vc-txt-ep-04-alcatraz-1962-1798731741862');

  // Ambiguous duplicate trailer colaIdHint must fail closed
  const selAmb = selectNextFromColaOrder({
    colaPending: [colaPending[1]],
    diskRecipes: [
      diskRecipes[1],
      { ...diskRecipes[1], clipId: 'vc-txt-ep-04-dup', baseAt: 1798755529999 },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selAmb.candidates.length, 0);
  assert.match(selAmb.blockedReason, /ep04-alcatraz-t4-mystery/);

  // Skeptic R1 #3: a trailer with a DIFFERENT numeric slot (slot: 3) MUST NOT match a request for slot 4 even with matching colaIdHint
  const selWrongSlot = selectNextFromColaOrder({
    colaPending: [colaPending[1]],
    diskRecipes: [
      { ...diskRecipes[1], slot: 3 },
    ],
    freeLanes: ['FLOW'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selWrongSlot.candidates.length, 0, 'slot 3 trailer MUST NEVER satisfy Tráiler 4 via colaIdHint');
  assert.match(selWrongSlot.blockedReason, /Tráiler 4/i);

  // Skeptic R1 #4: independent selection of #23 Normandía (POV Contemplativo)
  const selNormandia = selectNextFromColaOrder({
    colaPending: [colaPending[2]],
    diskRecipes: [diskRecipes[2]],
    freeLanes: ['GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
  });
  assert.equal(selNormandia.blockedReason, '');
  assert.equal(selNormandia.candidates.length, 1);
  assert.equal(selNormandia.candidates[0].colaId, 'ep05-normandia-pov-contemplativo');
  assert.equal(selNormandia.candidates[0].clipId, 'vc-txt-ep-05-de-normandia-a-paris-1944-1798721432430');

  // Skeptic R1 #1/#2/#4: real temp directories verifying alias discovery, exact source isolation, and duplicate fail-closed
  const tmpOrig = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-texto-orig-'));
  try {
    const dir1 = path.join(tmpOrig, 'texto-ep-02-video-mariel-1980');
    const dir2 = path.join(tmpOrig, 'texto-ep-02-video-mariel-1980-2');
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    const file1 = path.join(dir1, 'vc-mariel-1.json');
    fs.writeFileSync(file1, JSON.stringify({ clipId: 'vc-mariel-1', colaId: 'ep02-mariel-vc1' }));

    assert.equal(isCanonicalTextSourceAlias('texto-mariel'), true);
    assert.equal(isCanonicalTextSourceAlias('texto-ep-02-video-mariel-1980-2'), false);

    // Alias discovers both matching dirs and resolves uniquely when only dir1 has vc-mariel-1.json
    const dirsAlias = listMatchingOriginalDirsInRoot(tmpOrig, 'texto-mariel');
    assert.equal(dirsAlias.length, 2);
    const resAlias = resolveViralOriginalFileInRoot(tmpOrig, 'texto-mariel', 'vc-mariel-1.json');
    assert.equal(resAlias.ok, true);
    if (resAlias.ok) {
      assert.equal(resAlias.filePath, path.resolve(file1));
      assert.equal(resAlias.sourceDirName, 'texto-ep-02-video-mariel-1980');
    }

    // Specific non-alias source id (`texto-ep-02-video-mariel-1980-2`) MUST NEVER resolve or overwrite dir1's file!
    const resSpecific = resolveViralOriginalFileInRoot(tmpOrig, 'texto-ep-02-video-mariel-1980-2', 'vc-mariel-1.json');
    assert.equal(resSpecific.ok, true);
    if (resSpecific.ok) {
      assert.equal(resSpecific.filePath, path.join(tmpOrig, 'texto-ep-02-video-mariel-1980-2', 'vc-mariel-1.json'));
      assert.notEqual(resSpecific.filePath, path.resolve(file1), 'specific source MUST NOT overwrite sibling source');
    }

    // Duplicate clipId across both dirs MUST fail closed as ambiguous for alias reads/writes
    fs.writeFileSync(path.join(dir2, 'vc-mariel-1.json'), JSON.stringify({ clipId: 'vc-mariel-1', colaId: 'ep02-mariel-vc1' }));
    const resAmb = resolveViralOriginalFileInRoot(tmpOrig, 'texto-mariel', 'vc-mariel-1.json');
    assert.equal(resAmb.ok, false, 'duplicate clipId across two texto-* dirs MUST fail closed as ambiguous');

    // Skeptic R2 #1: coexisting canonical alias dir (`texto-mariel/`) + full source dir (`texto-ep-02-.../`) MUST ALSO fail closed!
    fs.rmSync(path.join(dir2, 'vc-mariel-1.json'), { force: true });
    const dirAlias = path.join(tmpOrig, 'texto-mariel');
    fs.mkdirSync(dirAlias, { recursive: true });
    fs.writeFileSync(path.join(dirAlias, 'vc-mariel-1.json'), JSON.stringify({ clipId: 'vc-mariel-1', colaId: 'ep02-mariel-vc1' }));
    const resAliasCoexist = resolveViralOriginalFileInRoot(tmpOrig, 'texto-mariel', 'vc-mariel-1.json');
    assert.equal(resAliasCoexist.ok, false, 'coexisting alias dir + full source dir MUST fail closed as ambiguous');
  } finally {
    fs.rmSync(tmpOrig, { recursive: true, force: true });
  }
});
