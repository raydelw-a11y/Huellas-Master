// Tests for the unified 5-second global spacing gate across ALL server-originated Gemini Web queues.
// Run: npx tsx --test tests/geminiSendSpacing.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GEMINI_MIN_SEND_SPACING_MS,
  createGeminiSendSpacer,
  isGeminiWebSendCommand,
  selectNextGeminiPollDispatch,
} from '../server/geminiSendSpacing';
import { createLongAsks } from '../server/geminiLongAsks';

test('isGeminiWebSendCommand covers Gemini Web SEND_PROMPT only and excludes Vids, Flow, Suno, and controls', () => {
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT' }), true);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', taskType: 'SHORT_SCRIPT_REVIEW' }), true);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', stageNumber: 975 }), true);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', vidsOrder: { id: 1 } }), false);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', flowOrder: { id: 1 } }), false);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', sunoOrder: { id: 1 } }), false);
  assert.equal(isGeminiWebSendCommand({ action: 'SEND_PROMPT', musicOrder: { id: 1 } }), false);
  assert.equal(isGeminiWebSendCommand({ action: 'RENAME_CHAT' }), false);
  assert.equal(isGeminiWebSendCommand({ action: 'STOP' }), false);
  assert.equal(isGeminiWebSendCommand(null), false);
});

test('selectNextGeminiPollDispatch enforces 5 s FIFO spacing across cmd, ext, and long pools, sorts missing createdAt last, and ties by key', () => {
  let clock = 100_000;
  const spacer = createGeminiSendSpacer({ minGapMs: GEMINI_MIN_SEND_SPACING_MS, now: () => clock });

  const queue = [
    { pool: 'cmd' as const, id: 'no-ts', key: 'cmd:no-ts' },
    { pool: 'ext' as const, id: 'b-tie', key: 'ext:b-tie', createdAt: 1000 },
    { pool: 'cmd' as const, id: 'a-tie', key: 'cmd:a-tie', createdAt: 1000 },
    { pool: 'long' as const, id: 'long-1', key: 'long:long-1', createdAt: 1002 },
    { pool: 'cmd' as const, id: 'prod-1', key: 'cmd:prod-1', createdAt: 1004 },
  ];

  // Tie on createdAt=1000 -> deterministic key order picks cmd:a-tie first
  const w1 = selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock });
  assert.equal(w1?.key, 'cmd:a-tie');
  // Blocked until full 5 s elapses
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock + 2000 }), null);
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock + 4999 }), null);

  // Late claim for a different command does NOT clobber the active slot owner's idempotency
  assert.equal(spacer.recordClaimWithoutClobber('cmd:late-other', clock + 1000), false);
  assert.equal(spacer.snapshot(clock + 1000).lastGrantedKey, 'cmd:a-tie');
  assert.equal(spacer.snapshot(clock + 1000).lateClaimCount, 1);

  // Self-claim refreshes active slot forward cleanly (monotonic)
  assert.equal(spacer.recordClaimWithoutClobber('cmd:a-tie', clock + 500), true);
  assert.equal(spacer.waitMs(clock + 5000), 500);

  // After full 5 s from refreshed claim -> picks ext:b-tie (next oldest)
  clock += 5500;
  const remaining1 = queue.filter((q) => q.key !== 'cmd:a-tie');
  const w2 = selectNextGeminiPollDispatch({ candidates: remaining1, spacer, now: clock });
  assert.equal(w2?.key, 'ext:b-tie');

  // Matching claim for poll winner is idempotent AND refreshes cooldown from acceptance time (120 ms -> full 5000 ms)
  assert.deepEqual(spacer.tryAcquire('ext:b-tie', clock + 120), { ok: true, waitedMs: 0, alreadyGranted: true });
  const otherClaim = spacer.tryAcquire('long:long-1', clock + 120);
  assert.equal(otherClaim.ok, false);
  if (!otherClaim.ok && 'retryAfterMs' in otherClaim) assert.equal(otherClaim.retryAfterMs, 5000);

  // Missing createdAt sorts LAST
  const lastOnly = selectNextGeminiPollDispatch({
    candidates: [
      { pool: 'cmd', id: 'no-ts', key: 'cmd:no-ts' },
      { pool: 'long', id: 'has-ts', key: 'long:has-ts', createdAt: 999999 },
    ],
    spacer,
    now: clock + 5120,
  });
  assert.equal(lastOnly?.key, 'long:has-ts');
});

test('Skeptic: unclaimed offer A is temporarily deferred so B and C advance, then A retries cleanly; late acceptance holds next send full 5 s', () => {
  let clock = 300_000;
  const spacer = createGeminiSendSpacer({ minGapMs: 5000, now: () => clock });
  const queue = [
    { pool: 'ext' as const, id: 'A', key: 'ext:A', createdAt: 100 },
    { pool: 'cmd' as const, id: 'B', key: 'cmd:B', createdAt: 200 },
    { pool: 'long' as const, id: 'C', key: 'long:C', createdAt: 300 },
  ];

  // Turn 1 (t=0): A offered, Chrome NEVER claims A!
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock })?.key, 'ext:A');

  // Turn 2 (t=5s): A is deferred (10s backoff) so B MUST advance instead of starving!
  clock += 5000;
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock })?.key, 'cmd:B');
  // B accepted late at 4.9 s (t=9.9s) -> full 5 s countdown starts from EFFECTIVE acceptance (next send at t=14.9s, NOT t=10s!)
  assert.deepEqual(spacer.tryAcquire('cmd:B', clock + 4900), { ok: true, waitedMs: 0, alreadyGranted: true });
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.filter((x) => x.key !== 'cmd:B'), spacer, now: clock + 5000 }), null);

  // Turn 3 (t=14.9s): A's 10s deferral expired; A retries cleanly (and C advances right after if A still unpicked)
  clock += 9900;
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.filter((x) => x.key !== 'cmd:B'), spacer, now: clock })?.key, 'ext:A');
  clock += 5000;
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.filter((x) => x.key !== 'cmd:B'), spacer, now: clock })?.key, 'long:C');
});

test('createGeminiSendSpacer uses monotonic persistence across restarts and stays fail-closed on clock rollback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-5s-persist-'));
  const stateFile = path.join(dir, 'gemini-send-spacing.json');
  try {
    let wall = 500_000;
    const s1 = createGeminiSendSpacer({ minGapMs: 5000, now: () => wall, stateFile });
    assert.equal(s1.tryAcquire('ext:first').ok, true);

    // Restart 2 seconds later -> remaining 3 s cooldown MUST persist!
    wall += 2000;
    const s2 = createGeminiSendSpacer({ minGapMs: 5000, now: () => wall, stateFile });
    assert.equal(s2.canSendNow(), false);
    assert.equal(s2.waitMs(), 3000);
    wall += 3000;
    assert.equal(s2.canSendNow(), true);

    // Clock rollback BEFORE lastMonoMs fails closed (does not shorten wait or overwrite slot backwards)
    assert.equal(s2.canSendNow(500_000 - 100), false);
    assert.equal(s2.waitMs(500_000 - 100), 5000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createLongAsks honors 5 s gate on fresh sends, syncs peekPendingNew(canAttach), and skips gate when resuming chatUrl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-long-5s-'));
  try {
    let clock = 200_000;
    const spacer = createGeminiSendSpacer({ minGapMs: 5000, now: () => clock });
    const asks = createLongAsks({
      dir,
      now: () => clock,
      log: () => {},
      tryAcquireSendSlot: (key) => spacer.tryAcquire(key),
    });

    const a1 = asks.add({ prompt: 'First long question', model: 'HELIUM', level: 'HIGH', title: 'First' });
    clock += 10;
    const a2 = asks.add({ prompt: 'Second long question', model: 'HELIUM', level: 'HIGH', title: 'Second' });
    assert.equal(a1.ok && a2.ok, true);
    if (!a1.ok || !a2.ok) return;

    // Select via unified FIFO poll -> idempotent claim on long:a1 succeeds!
    const pending = asks.peekPendingNew(true);
    assert.equal(pending.length, 2);
    const w1 = selectNextGeminiPollDispatch({
      candidates: pending.map((p) => ({ pool: 'long' as const, id: p.id, key: `long:${p.id}`, createdAt: p.createdAt })),
      spacer,
      now: clock,
    });
    assert.equal(w1?.id, a1.ask.id);
    const c1 = asks.claim({ id: a1.ask.id });
    assert.equal(c1.ok, true);

    // Immediately claiming a2 (< 5 s) MUST be blocked!
    clock += 1000;
    assert.equal(asks.claim({ id: a2.ask.id }).ok, false);

    // After 5 s elapsed, a2 succeeds!
    clock += 4000;
    assert.equal(asks.claim({ id: a2.ask.id }).ok, true);

    // Resuming an existing chatUrl (reading an already-sent chat) bypasses the 5 s gate even immediately after a2!
    const a3 = asks.add({ prompt: 'Resumed question', model: 'HELIUM', level: 'HIGH', title: 'Resumed' });
    assert.equal(a3.ok, true);
    if (!a3.ok) return;
    const jsonPath = path.join(dir, `${a3.ask.id}.json`);
    const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    saved.chatUrl = 'https://gemini.google.com/app/abcdef123456';
    fs.writeFileSync(jsonPath, JSON.stringify(saved, null, 2));
    // Re-open asks from disk so the resumed chatUrl is loaded cleanly
    const asks2 = createLongAsks({
      dir,
      now: () => clock,
      log: () => {},
      tryAcquireSendSlot: (key) => spacer.tryAcquire(key),
    });
    assert.equal(asks2.peekPendingNew(true).some((p) => p.id === a3.ask.id), false);
    assert.equal(asks2.claim({ id: a3.ask.id }).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts wires unified geminiSendSpacer safely across poll, claims, and send-spacing status (never bypassing Gemini)', () => {
  const srv = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(srv, /stateFile: path\.join\(HUELLAS_STORE_ROOT, 'gemini-send-spacing\.json'\)/);
  assert.match(srv, /longAsks\.peekPendingNew\(canAttachLongAsks\)/);
  assert.match(srv, /recordClaimWithoutClobber\(`cmd:\$\{commandId\}`\)/);
  assert.match(srv, /geminiSendSpacer\.tryAcquire\(`ext:\$\{id\}`\)/);
  // Non-Gemini providers MUST NOT consume the Gemini spacer
  const extAcquireMatches = srv.match(/geminiSendSpacer\.tryAcquire\(`ext:\$\{id\}`\)/g) || [];
  assert.equal(extAcquireMatches.length, 1);
  // ask-external-claim else branch must reject unclaimed tasks
  assert.match(srv, /error: 'not_claimed'/);
  assert.match(srv, /app\.get\('\/api\/gemini-web\/send-spacing'/);
});
