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
    { order: 20, id: 'ep07-tsunami2004-vc-new', docId: '', docLabel: 'Ep.07 · Tsunami 2004', pieceType: 'viral', slotLabel: 'VC Nuevo EN', title: 'Tsunami 2004 VC', status: 'en_cola' },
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
