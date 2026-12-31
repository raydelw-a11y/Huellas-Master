import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColaPendingItems,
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
});
