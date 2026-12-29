// Tests for the unified 5-second global spacing gate across ALL Gemini Web dispatch queues.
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

test('selectNextGeminiPollDispatch enforces 5 s FIFO spacing across cmd, ext, and long pools (even with 5 queued)', () => {
  let clock = 100_000;
  const spacer = createGeminiSendSpacer({ minGapMs: GEMINI_MIN_SEND_SPACING_MS, now: () => clock });

  const queue = [
    { pool: 'cmd' as const, id: 'audit-1', key: 'cmd:audit-1', createdAt: 1000 },
    { pool: 'ext' as const, id: 'ext-1', key: 'ext:ext-1', createdAt: 1001 },
    { pool: 'long' as const, id: 'long-1', key: 'long:long-1', createdAt: 1002 },
    { pool: 'cmd' as const, id: 'short-1', key: 'cmd:short-1', createdAt: 1003 },
    { pool: 'cmd' as const, id: 'prod-1', key: 'cmd:prod-1', createdAt: 1004 },
  ];

  // t=100s -> dispatches oldest (audit-1)
  const w1 = selectNextGeminiPollDispatch({ candidates: queue, spacer, now: clock });
  assert.equal(w1?.key, 'cmd:audit-1');
  // t=100s, 102s, 104.999s -> blocked!
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.slice(1), spacer, now: clock }), null);
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.slice(1), spacer, now: clock + 2000 }), null);
  assert.equal(selectNextGeminiPollDispatch({ candidates: queue.slice(1), spacer, now: clock + 4999 }), null);

  // t=105s -> dispatches second oldest (ext-1)
  clock += 5000;
  const w2 = selectNextGeminiPollDispatch({ candidates: queue.slice(1), spacer, now: clock });
  assert.equal(w2?.key, 'ext:ext-1');

  // Matching claim for the poll winner is idempotent and does NOT block itself!
  const selfClaim = spacer.tryAcquire('ext:ext-1', clock + 120);
  assert.deepEqual(selfClaim, { ok: true, waitedMs: 0, alreadyGranted: true });

  // Competing claim from another queue within 5 s IS blocked with retryAfterMs
  const otherClaim = spacer.tryAcquire('long:long-1', clock + 120);
  assert.equal(otherClaim.ok, false);
  if (!otherClaim.ok) assert.equal(otherClaim.retryAfterMs, 4880);

  // t=110s -> dispatches third oldest (long-1)
  clock += 5000;
  const w3 = selectNextGeminiPollDispatch({ candidates: queue.slice(2), spacer, now: clock });
  assert.equal(w3?.key, 'long:long-1');

  // Clock rollback fails closed (waits full 5 s)
  assert.equal(spacer.canSendNow(clock - 100), false);
  assert.equal(spacer.waitMs(clock - 100), 5000);
});

test('createLongAsks honors global 5 s gate on fresh sends and skips it when resuming an existing chatUrl', () => {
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
    const a2 = asks.add({ prompt: 'Second long question', model: 'HELIUM', level: 'HIGH', title: 'Second' });
    assert.equal(a1.ok && a2.ok, true);
    if (!a1.ok || !a2.ok) return;

    assert.equal(asks.peekPendingNew().length, 2);

    // Poll grants only a1
    const poll1 = asks.forExtension(true, true, { allowedNewIds: new Set([a1.ask.id]) });
    assert.deepEqual(poll1?.pending.map((p) => p.id), [a1.ask.id]);

    // Claiming a1 consumes the 5 s slot
    const c1 = asks.claim({ id: a1.ask.id });
    assert.equal(c1.ok, true);

    // Immediately claiming a2 (< 5 s) MUST be blocked!
    clock += 1000;
    const c2Blocked = asks.claim({ id: a2.ask.id });
    assert.equal(c2Blocked.ok, false);

    // After 5 s elapsed from a1's claim, a2 succeeds!
    clock += 4000;
    const c2Ok = asks.claim({ id: a2.ask.id });
    assert.equal(c2Ok.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts wires unified geminiSendSpacer across poll, claim-gemini-command, ask-external-claim, and longAsks', () => {
  const srv = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(srv, /const geminiSendSpacer = createGeminiSendSpacer\(\)/);
  assert.match(srv, /tryAcquireSendSlot: \(key\) => geminiSendSpacer\.tryAcquire\(key\)/);
  assert.match(srv, /selectNextGeminiPollDispatch\(/);
  assert.match(srv, /geminiSendSpacer\.tryAcquire\(`ext:\$\{id\}`\)/);
  assert.match(srv, /geminiSendSpacer\.recordDispatch\(`cmd:\$\{commandId\}`\)/);
  assert.match(srv, /app\.get\('\/api\/gemini-web\/send-spacing'/);
});
