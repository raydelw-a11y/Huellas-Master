import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ShortLaneQueue,
  nextVidsMonthlyResetMs,
  isVidsQuotaErrorMessage,
} from '../server/shortLaneQueue';
import { parseColaPendingItems, selectNextFromColaOrder } from '../server/colaOrderRefill';

test('nextVidsMonthlyResetMs computes exact 1st of next month 00:00 America/Los_Angeles (03:00 America/New_York)', () => {
  // Dec 31, 2026 18:00 ET (23:00 UTC) -> Jan 1, 2027 00:00 PST = 08:00 UTC (= 03:00 AM EST)
  const winterNow = Date.UTC(2026, 11, 31, 23, 0, 0);
  const winterReset = nextVidsMonthlyResetMs(winterNow);
  assert.equal(winterReset, Date.UTC(2027, 0, 1, 8, 0, 0));

  // Mar 15, 2027 18:00 EDT (22:00 UTC) -> Apr 1, 2027 00:00 PDT = 07:00 UTC (= 03:00 AM EDT)
  const summerNow = Date.UTC(2027, 2, 15, 22, 0, 0);
  const summerReset = nextVidsMonthlyResetMs(summerNow);
  assert.equal(summerReset, Date.UTC(2027, 3, 1, 7, 0, 0));
});

test('isVidsQuotaErrorMessage matches monthly, legacy daily, and remaining-seconds errors', () => {
  assert.equal(isVidsQuotaErrorMessage('Cuota mensual de Google Vids agotada'), true);
  assert.equal(isVidsQuotaErrorMessage('Cuota diaria de Google Vids agotada'), true);
  assert.equal(isVidsQuotaErrorMessage('Google Vids: quedan 1 s y se necesitan 10 s'), true);
  assert.equal(isVidsQuotaErrorMessage('VIDS quota limit check failed'), false);
  assert.equal(isVidsQuotaErrorMessage('VIDS quota check failed: timeout exceeded'), false);
  assert.equal(isVidsQuotaErrorMessage('Gemini quota exceeded'), false);
  assert.equal(isVidsQuotaErrorMessage('Error de red temporal'), false);
});

test('agent/system cancelled items do NOT block auto-refill, while byRaydel:true and needs_attention DO block', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cola-cancel-unblock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'enable'), '1');

  let seenExistingKeys: string[] = [];
  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: path.join(dir, 'enable'),
    killSwitchPath: path.join(dir, 'kill'),
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    discoverRefillCandidates: async (ctx) => {
      seenExistingKeys = [...ctx.existingTargetBaseKeys];
      return { candidates: [] };
    },
    dispatchToLane: async () => ({ ok: false, error: 'hard fail', retryable: false }),
  });

  // 1) Item explicitly cancelled by agent -> must NOT block auto-refill!
  q.enqueue({
    id: 'agent-cancelled-19',
    docId: 'doc-19',
    clipId: 'v31-dyk-1',
    pieceKind: 'did_you_know',
    baseAt: 1001,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'test',
    colaOrder: 19,
  });
  q.cancel('agent-cancelled-19', { cancelledBy: 'agent' });

  // 2) Item cancelled without explicit agent/system origin (fail-closed -> treated as Raydel) -> MUST block auto-refill!
  q.enqueue({
    id: 'raydel-cancelled-20',
    docId: 'doc-20',
    clipId: 'vc-20',
    pieceKind: 'viral_clip',
    baseAt: 2002,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'test',
    colaOrder: 20,
  });
  q.cancel('raydel-cancelled-20');

  // 3) Skeptic R1 #1: manual pause with free-text mentioning "VIDS quota" MUST NOT activate quotaExhausted!
  q.setLanePaused('VIDS', true, 'Comprobar VIDS quota disponible');
  assert.equal(q.isVidsQuotaExhausted(), false, 'manual pause without quotaExhausted:true must NOT activate auto-reroute');
  q.setLanePaused('VIDS', false, '');

  // 3) Item in needs_attention -> MUST block auto-refill!
  q.enqueue({
    id: 'needs-att-21',
    docId: 'doc-21',
    clipId: 'vc-21',
    pieceKind: 'viral_clip',
    baseAt: 3003,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'test',
    colaOrder: 21,
  });
  await q.tick(); // fails needs-att-21 into needs_attention
  await q.tick(); // runs discoverRefillCandidates

  assert.equal(seenExistingKeys.includes('doc-19#v31-dyk-1|1001'), false, 'agent-cancelled item must NOT block auto-refill');
  assert.equal(seenExistingKeys.includes('doc-20#vc-20|2002'), true, 'Raydel manual cancel MUST block auto-refill');
  assert.equal(seenExistingKeys.includes('doc-21#vc-21|3003'), true, 'needs_attention MUST block auto-refill');
});

test('VIDS monthly quota exhaustion pauses VIDS until 1st of next month 00:00 PT, reroutes people to FLOW/GEMINI, and auto-resumes on reset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-vids-monthly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'enable'), '1');

  let nowMs = Date.UTC(2026, 11, 31, 23, 5, 0); // Dec 31, 2026 6:05 PM ET
  const dispatched: Array<{ id: string; lane: string; vidsQuotaExhausted?: boolean }> = [];

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: path.join(dir, 'enable'),
    killSwitchPath: path.join(dir, 'kill'),
    now: () => nowMs,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane, ctx) => {
      dispatched.push({ id: item.id, lane, vidsQuotaExhausted: ctx.vidsQuotaExhausted });
      if (lane === 'VIDS') {
        return {
          ok: true,
          waitCompletion: Promise.resolve({ ok: false, error: 'Google Vids: quedan 1 s y se necesitan 10 s' }),
        };
      }
      return { ok: true, waitCompletion: Promise.resolve({ ok: true }) };
    },
  });

  q.enqueue({
    id: 'cola-20-ppl',
    docId: 'doc-20',
    clipId: 'vc-20',
    pieceKind: 'viral_clip',
    baseAt: 5000,
    preferredLane: 'VIDS',
    allowedLanes: ['VIDS'],
    authorized: true,
    authorizedBy: 'test',
    colaOrder: 20,
  });

  await q.tick();
  await new Promise((r) => setTimeout(r, 20));

  const stAfterQuota = q.status();
  assert.equal(stAfterQuota.lanes.VIDS.paused, true);
  assert.equal(stAfterQuota.lanes.VIDS.quotaExhausted, true);
  assert.equal(stAfterQuota.lanes.VIDS.autoResumeAtMs, Date.UTC(2027, 0, 1, 8, 0, 0), 'must pause until Jan 1 00:00 PT / 03:00 ET');
  assert.match(stAfterQuota.lanes.VIDS.pauseReason, /mensual/i);

  const rerouted = stAfterQuota.items.find((i) => i.id === 'cola-20-ppl')!;
  assert.equal(rerouted.status, 'queued');
  assert.deepEqual(rerouted.allowedLanes, ['FLOW', 'GEMINI']);
  assert.equal(rerouted.preferredLane, 'FLOW');

  // Advance 6 seconds (past 5s retryAfterMs) -> dispatches to FLOW with vidsQuotaExhausted: true!
  nowMs += 6_000;
  await q.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dispatched[1]?.lane, 'FLOW');
  assert.equal(dispatched[1]?.vidsQuotaExhausted, true);

  // Advance to Jan 1, 2027 03:00:01 AM ET (08:00:01 UTC) -> VIDS auto-resumes!
  nowMs = Date.UTC(2027, 0, 1, 8, 0, 1);
  await q.tick();
  const stResumed = q.status();
  assert.equal(stResumed.lanes.VIDS.paused, false, 'VIDS must auto-resume at monthly reset');
  assert.equal(stResumed.lanes.VIDS.quotaExhausted, false);

  // Also check colaOrderRefill picks FLOW/GEMINI when VIDS quota is exhausted
  const sel = selectNextFromColaOrder({
    colaPending: parseColaPendingItems([
      { order: 19, id: 'v31-dyk-1', docId: 'doc-1795401867074-v32r', pieceType: 'viral', slotLabel: 'Did You Know', title: 'DYK', clipId: 'v31-dyk-1', status: 'en_cola' },
    ]),
    diskRecipes: [
      { docId: 'doc-1795401867074-v32r', clipId: 'v31-dyk-1', pieceKind: 'did_you_know', baseAt: 999, label: '#19 DYK', pendingCount: 3, allScenesGenerated: false, hasPeoplePending: true },
    ],
    freeLanes: ['FLOW', 'GEMINI'],
    runningDocIds: new Set(),
    existingTargetBaseKeys: new Set(),
    pausedLanes: new Set(['VIDS']),
    vidsQuotaExhausted: true,
  });
  assert.equal(sel.candidates.length, 1);
  assert.deepEqual(sel.candidates[0].allowedLanes, ['FLOW', 'GEMINI']);
  assert.equal(sel.candidates[0].preferredLane, 'auto');
});

test('reclassifyCancel unblocks misattributed cancelled items cleanly and validates inputs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-reclassify-'));
  const onFile = path.join(tmp, 'on');
  const killFile = path.join(tmp, 'off');
  fs.writeFileSync(onFile, '1');
  const q = new ShortLaneQueue({
    queueFile: path.join(tmp, 'q.json'),
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true, pressure: 1 }),
    dispatchToLane: async () => ({ ok: true as const, waitCompletion: Promise.resolve({ ok: true }) }),
    now: () => 1798765000000,
  });
  q.enqueue({
    id: 'item-false-raydel',
    docId: 'doc-1798053715725-3e1a',
    clipId: 'vc-1798055084881-3',
    pieceKind: 'viral_clip',
    label: '#20 Tsunami',
    baseAt: 500,
    preferredLane: 'FLOW',
    allowedLanes: ['FLOW'],
    authorized: true,
    authorizedBy: 'Test',
  });
  // Cancel as raydel initially
  const cRes = q.cancel('item-false-raydel', { byRaydel: true });
  assert.equal(cRes.ok, true);
  assert.equal(q.status().items[0].cancelledBy, 'raydel');

  // Reclassify rejects missing/short reason
  const badReason = q.reclassifyCancel('item-false-raydel', { cancelledBy: 'agent', reason: 'no' });
  assert.equal(badReason.ok, false);

  // Reclassify succeeds and persists cancelledBy: 'agent'
  const okRes = q.reclassifyCancel('item-false-raydel', { cancelledBy: 'agent', reason: 'Cancelado por agente sin parametro cancelledBy' });
  assert.equal(okRes.ok, true);
  assert.equal(q.status().items[0].cancelledBy, 'agent');
  const persisted = JSON.parse(fs.readFileSync(path.join(tmp, 'q.json'), 'utf8'));
  assert.equal(persisted.items[0].cancelledBy, 'agent');
  fs.rmSync(tmp, { recursive: true, force: true });
});
