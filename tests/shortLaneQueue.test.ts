import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ShortLaneQueue,
  isShortLaneQueueEnabled,
  readMacLoadGateFromTelemetry,
  type ShortLane,
  type ShortLaneQueueAlert,
} from '../server/shortLaneQueue';

function makeTmpDir(prefix = 'hm-slq-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ShortLaneQueue starts OFF by default, respects kill-switch, and rejects unauthorized items', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');

  assert.equal(isShortLaneQueueEnabled(enableSw, killSw), false);
  fs.writeFileSync(enableSw, '1');
  assert.equal(isShortLaneQueueEnabled(enableSw, killSw), true);
  fs.writeFileSync(killSw, '1');
  assert.equal(isShortLaneQueueEnabled(enableSw, killSw), false);

  let dispatched = 0;
  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async () => {
      dispatched += 1;
      return { ok: true, waitCompletion: Promise.resolve({ ok: true }) };
    },
  });

  // Must reject unauthorized items
  const bad1 = q.enqueue({ docId: 'doc-1', clipId: 'vc-1', authorized: false, authorizedBy: 'Despachador' });
  assert.equal(bad1.ok, false);
  const bad2 = q.enqueue({ docId: 'doc-1', clipId: 'vc-1', authorized: true, authorizedBy: '' });
  assert.equal(bad2.ok, false);

  // Authorized item enqueues, but kill-switch is ON so nothing dispatches
  const ok = q.enqueue({ docId: 'doc-1', clipId: 'vc-1', authorized: true, authorizedBy: 'Despachador' });
  assert.equal(ok.ok, true);
  await q.tick();
  assert.equal(dispatched, 0);
});

test('ShortLaneQueue auto-refills all 3 lanes, respects pauses and Mac load, and limits to 1 retry before needs_attention', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');
  fs.writeFileSync(enableSw, '1');

  let clock = 1_700_000_000_000;
  let macGreen = true;
  const busy: Record<ShortLane, string | null> = { FLOW: null, VIDS: null, GEMINI: null };
  const resolvers = new Map<string, (r: { ok: boolean; error?: string }) => void>();
  const started: Array<{ id: string; lane: ShortLane; attempt: number }> = [];
  const alerts: ShortLaneQueueAlert[] = [];

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    retryCooldownMs: 1000,
    idleAlertMs: 10 * 60 * 1000,
    now: () => clock,
    getLaneBusy: (lane) => busy[lane],
    checkMacLoad: () => (macGreen ? { ok: true } : { ok: false, reason: 'pressure=2' }),
    dispatchToLane: async (item, lane) => {
      busy[lane] = item.id;
      started.push({ id: item.id, lane, attempt: item.attempts });
      const waitCompletion = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        resolvers.set(`${item.id}#${item.attempts}`, (r) => {
          busy[lane] = null;
          resolve(r);
        });
      });
      return { ok: true, waitCompletion };
    },
    onAlert: (al) => alerts.push(al),
  });

  // Pause FLOW initially, enqueue 4 items (3 for auto, 1 for VIDS)
  q.setLanePaused('FLOW', true, 'esperando prueba');
  q.enqueue({ id: 'i1', docId: 'd1', clipId: 'c1', authorized: true, authorizedBy: 'Despachador', preferredLane: 'VIDS', allowedLanes: ['VIDS'] });
  q.enqueue({ id: 'i2', docId: 'd2', clipId: 'c2', authorized: true, authorizedBy: 'Despachador', preferredLane: 'GEMINI', allowedLanes: ['GEMINI'] });
  q.enqueue({ id: 'i3', docId: 'd3', clipId: 'c3', authorized: true, authorizedBy: 'Despachador', preferredLane: 'FLOW', allowedLanes: ['FLOW'] });
  q.enqueue({ id: 'i4', docId: 'd4', clipId: 'c4', authorized: true, authorizedBy: 'Despachador', preferredLane: 'VIDS', allowedLanes: ['VIDS'] });
  await q.tick();

  // VIDS (i1) and GEMINI (i2) must start; FLOW (i3) stays queued because paused!
  assert.deepEqual(
    started.map((s) => `${s.id}@${s.lane}`),
    ['i1@VIDS', 'i2@GEMINI']
  );

  // Unpause FLOW -> i3 starts immediately!
  q.setLanePaused('FLOW', false);
  await q.tick();
  assert.equal(started.length, 3);
  assert.equal(started[2].id, 'i3');
  assert.equal(started[2].lane, 'FLOW');

  // Complete i1 on VIDS -> i4 MUST auto-refill onto VIDS immediately without external wake!
  resolvers.get('i1#1')!({ ok: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 4);
  assert.equal(started[3].id, 'i4');
  assert.equal(started[3].lane, 'VIDS');

  // Fail i2 twice -> 1 automatic retry after cooldown, then needs_attention + alert (never 3rd attempt!)
  resolvers.get('i2#1')!({ ok: false, error: 'timeout gemini' });
  await new Promise((r) => setImmediate(r));
  // Before cooldown expires, must not retry yet
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i2').length, 1);
  // Advance past cooldown -> 2nd (and final) attempt starts
  clock += 2000;
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i2').length, 2);
  resolvers.get('i2#2')!({ ok: false, error: 'timeout gemini 2' });
  await new Promise((r) => setImmediate(r));
  clock += 5000;
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i2').length, 2);
  const stAfter = q.status();
  const i2 = stAfter.items.find((x) => x.id === 'i2')!;
  assert.equal(i2.status, 'needs_attention');
  assert.ok(alerts.some((a) => a.kind === 'item_needs_attention' && a.itemId === 'i2'));

  // Idle lane alert (>10 min): GEMINI is now free while FLOW & VIDS are still busy -> after 10 min, emits 1 alert
  await q.tick(); // starts idle timer for GEMINI
  clock += 10 * 60 * 1000 + 1000;
  await q.tick();
  assert.ok(alerts.some((a) => a.kind === 'lane_idle' && a.lane === 'GEMINI'));

  // Mac load gate red blocks new dispatches
  macGreen = false;
  q.enqueue({ id: 'i5', docId: 'd5', clipId: 'c5', authorized: true, authorizedBy: 'Despachador', preferredLane: 'GEMINI', allowedLanes: ['GEMINI'] });
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i5').length, 0);

  // Clean up pending resolvers
  resolvers.get('i3#1')!({ ok: true });
  resolvers.get('i4#1')!({ ok: true });
  await new Promise((r) => setImmediate(r));
});

test('ShortLaneQueue marks running items as needs_attention on restart (never silently re-runs) and readMacLoadGateFromTelemetry respects pressure/swap/blender', (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueFile = path.join(dir, 'queue.json');
  fs.writeFileSync(
    queueFile,
    JSON.stringify({
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: false, reason: '', updatedAt: 0 },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      items: [
        {
          id: 'in-flight-flow',
          docId: 'd1',
          slot: 5,
          preferredLane: 'FLOW',
          allowedLanes: ['FLOW'],
          authorized: true,
          authorizedBy: 'Despachador',
          priority: 0,
          status: 'running',
          attempts: 1,
          maxAttempts: 2,
          assignedLane: 'FLOW',
          enqueuedAt: 1000,
        },
      ],
      alerts: [],
    })
  );

  const q = new ShortLaneQueue({
    queueFile,
    enableSwitchPath: path.join(dir, 'off'),
    killSwitchPath: path.join(dir, 'kill'),
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async () => ({ ok: true, waitCompletion: Promise.resolve({ ok: true }) }),
  });
  assert.equal(q.status().items[0].status, 'needs_attention');

  // Mac load telemetry check
  const cargaDir = path.join(dir, 'carga-mac');
  fs.mkdirSync(cargaDir, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 30, 16, 0, 0);
  const d = new Date(nowMs);
  const fname = `carga-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ pressure: 1, swapMB: 40, apiMs: 25 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, true);
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, true).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ pressure: 2, swapMB: 40, apiMs: 25 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
});
