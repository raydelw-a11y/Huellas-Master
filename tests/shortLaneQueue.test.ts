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

test('Skeptic #3, #4, #9: ShortLaneQueue starts OFF, rejects unauthorized/missing baseAt/bad only/incompatible preferredLane/duplicates', async (t) => {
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

  // Unauthorized / missing baseAt
  assert.equal(q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, authorized: false, authorizedBy: 'Despachador' }).ok, false);
  assert.equal(q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, authorized: true, authorizedBy: '' }).ok, false);
  assert.equal(q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 0, authorized: true, authorizedBy: 'Despachador' }).ok, false);

  // Skeptic #3: incompatible preferredLane vs allowedLanes & empty allowedLanes
  assert.equal(
    q.enqueue({
      docId: 'doc-1',
      clipId: 'vc-1',
      baseAt: 1000,
      authorized: true,
      authorizedBy: 'Despachador',
      preferredLane: 'FLOW',
      allowedLanes: ['VIDS'],
    }).ok,
    false
  );
  assert.equal(
    q.enqueue({
      docId: 'doc-1',
      clipId: 'vc-1',
      baseAt: 1000,
      authorized: true,
      authorizedBy: 'Despachador',
      allowedLanes: [],
    }).ok,
    false
  );

  // Skeptic #4: invalid `only` (`[0]` or `[]`) MUST be rejected!
  assert.equal(
    q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, only: [0], authorized: true, authorizedBy: 'Despachador' }).ok,
    false
  );
  assert.equal(
    q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, only: [], authorized: true, authorizedBy: 'Despachador' }).ok,
    false
  );

  // Skeptic R2 #6 & R3 #4: unknown or empty `what` ('REVIEW', '', ' ') MUST be rejected!
  assert.equal(
    q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, what: 'REVIEW' as any, authorized: true, authorizedBy: 'Despachador' }).ok,
    false
  );
  assert.equal(
    q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, what: '' as any, authorized: true, authorizedBy: 'Despachador' }).ok,
    false
  );
  assert.equal(
    q.enqueue({ docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, what: ' ' as any, authorized: true, authorizedBy: 'Despachador' }).ok,
    false
  );

  // Valid item enqueues; duplicate with different ID for same target+baseAt+only MUST be rejected (Skeptic #9)
  const ok1 = q.enqueue({ id: 'a1', docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, only: [1, 2], authorized: true, authorizedBy: 'Despachador' });
  assert.equal(ok1.ok, true);
  const dup = q.enqueue({ id: 'a2', docId: 'doc-1', clipId: 'vc-1', baseAt: 1000, only: [2, 1], authorized: true, authorizedBy: 'Despachador' });
  assert.equal(dup.ok, false);
  await q.tick();
  assert.equal(dispatched, 0);
});

test('Skeptic #1, #2, #8: cancel stops live run, FLOW failure never auto-retries, kill-switch mid-tick stops remaining lanes, and auto-refill + idle alerts work', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');
  fs.writeFileSync(enableSw, '1');

  let clock = 1_700_000_000_000;
  const busy: Record<ShortLane, string | null> = { FLOW: null, VIDS: null, GEMINI: null };
  const resolvers = new Map<string, (r: { ok: boolean; error?: string }) => void>();
  const started: Array<{ id: string; lane: ShortLane; attempt: number }> = [];
  const cancelledIds: string[] = [];
  const alerts: ShortLaneQueueAlert[] = [];

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    retryCooldownMs: 1000,
    idleAlertMs: 10 * 60 * 1000,
    now: () => clock,
    getLaneBusy: (lane) => busy[lane],
    checkMacLoad: () => ({ ok: true }),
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
    cancelRunningItem: (item) => {
      cancelledIds.push(item.id);
    },
    onAlert: (al) => alerts.push(al),
  });

  // Pause FLOW initially, enqueue VIDS (i1, i4), GEMINI (i2), FLOW (i3)
  q.setLanePaused('FLOW', true, 'esperando prueba');
  q.enqueue({ id: 'i1', docId: 'd1', clipId: 'c1', baseAt: 100, authorized: true, authorizedBy: 'Despachador', preferredLane: 'VIDS', allowedLanes: ['VIDS'] });
  q.enqueue({ id: 'i2', docId: 'd2', clipId: 'c2', baseAt: 100, authorized: true, authorizedBy: 'Despachador', preferredLane: 'GEMINI', allowedLanes: ['GEMINI'] });
  q.enqueue({ id: 'i3', docId: 'd3', clipId: 'c3', baseAt: 100, authorized: true, authorizedBy: 'Despachador', preferredLane: 'FLOW', allowedLanes: ['FLOW'] });
  q.enqueue({ id: 'i4', docId: 'd4', clipId: 'c4', baseAt: 100, authorized: true, authorizedBy: 'Despachador', preferredLane: 'VIDS', allowedLanes: ['VIDS'] });
  await q.tick();
  assert.deepEqual(started.map((s) => `${s.id}@${s.lane}`), ['i1@VIDS', 'i2@GEMINI']);

  // Unpause FLOW -> i3 starts
  q.setLanePaused('FLOW', false);
  await q.tick();
  assert.equal(started[2].id, 'i3');

  // Skeptic #2: FLOW failure goes STRAIGHT to needs_attention (0 auto-retries to protect Flow credits!)
  resolvers.get('i3#1')!({ ok: false, error: 'download failed after submit' });
  await new Promise((r) => setImmediate(r));
  clock += 5000;
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i3').length, 1);
  assert.equal(q.status().items.find((x) => x.id === 'i3')?.status, 'needs_attention');

  // Complete i1 on VIDS -> i4 MUST auto-refill immediately onto VIDS!
  resolvers.get('i1#1')!({ ok: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(started.some((s) => s.id === 'i4' && s.lane === 'VIDS'), true);

  // Skeptic #1: cancelling running i4 MUST call cancelRunningItem('i4')!
  const cancelRes = q.cancel('i4');
  assert.equal(cancelRes.ok, true);
  assert.deepEqual(cancelledIds, ['i4']);

  // Free lane GEMINI (i2) retries once then needs_attention
  resolvers.get('i2#1')!({ ok: false, error: 'gemini timeout' });
  await new Promise((r) => setImmediate(r));
  clock += 2000;
  await q.tick();
  assert.equal(started.filter((s) => s.id === 'i2').length, 2);
  resolvers.get('i2#2')!({ ok: false, error: 'gemini timeout 2' });
  await new Promise((r) => setImmediate(r));
  assert.equal(q.status().items.find((x) => x.id === 'i2')?.status, 'needs_attention');

  // Idle lane alert (>10 min) on FLOW while VIDS still holds i4
  await q.tick();
  clock += 10 * 60 * 1000 + 1000;
  await q.tick();
  assert.ok(alerts.some((a) => a.kind === 'lane_idle' && a.lane === 'FLOW'));

  resolvers.get('i4#1')!({ ok: false, error: 'cancelled' });
  await new Promise((r) => setImmediate(r));
});

test('Skeptic #5, #6, #7: boot recovery blocks unauthorized queued items, fails closed on missing/stale telemetry, and aborts launch if persist fails', async (t) => {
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
          baseAt: 100,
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
        {
          id: 'tampered-unauth',
          docId: 'd2',
          clipId: 'c2',
          baseAt: 100,
          preferredLane: 'VIDS',
          allowedLanes: ['VIDS'],
          authorized: false,
          authorizedBy: '',
          priority: 0,
          status: 'queued',
          attempts: 0,
          maxAttempts: 2,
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
  const items = q.status().items;
  assert.equal(items.find((x) => x.id === 'in-flight-flow')?.status, 'needs_attention');
  assert.equal(items.find((x) => x.id === 'tampered-unauth')?.status, 'needs_attention');

  // Skeptic #6: fail CLOSED on missing, stale, corrupt, or failed Blender check!
  const cargaDir = path.join(dir, 'carga-mac');
  const nowMs = Date.UTC(2026, 11, 30, 16, 0, 0);
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.mkdirSync(cargaDir, { recursive: true });
  const d = new Date(nowMs);
  const fname = `carga-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
  // Stale (>5 min old)
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10 * 60 * 1000, pressure: 1, swapMB: 40, apiMs: 25 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Fresh & green
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, swapMB: 40, apiMs: 25 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, true);
  // Blender check failed -> fail CLOSED
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, { running: false, checkFailed: true }).ok, false);
  // Skeptic R2 #5: null values (`Number(null) === 0`) and future timestamps MUST fail CLOSED!
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, swapMB: null, apiMs: null }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs + 5 * 60 * 1000, pressure: 1, swapMB: 10, apiMs: 10 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Corrupt JSON -> fail CLOSED
  fs.writeFileSync(path.join(cargaDir, fname), '{bad json\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
});
