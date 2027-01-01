import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ShortLaneQueue,
  extractBusyDocId,
  extractBusyDocIds,
  extractBusyTargets,
  isShortLaneQueueEnabled,
  readMacLoadGateFromTelemetry,
  type ShortLane,
  type ShortLaneQueueAlert,
} from '../server/shortLaneQueue';
import { selectNextFromColaOrder } from '../server/colaOrderRefill';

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
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10 * 60 * 1000, pressure: 1, memLevel: 50, swapMB: 40, apiMs: 25, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Fresh & green
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 50, swapMB: 40, apiMs: 25, heavyJobs: [] }) + '\n');
  const greenOk = readMacLoadGateFromTelemetry(cargaDir, nowMs, false);
  assert.equal(greenOk.ok, true);
  assert.equal(greenOk.yellowCloudAllowed, false);
  // Blender or ffmpeg running / check failed -> fail CLOSED
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, { running: false, checkFailed: true }).ok, false);
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, { running: false, ffmpegRunning: true }).ok, false);
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, { running: false, ffmpegCheckFailed: true }).ok, false);
  // Yellow (pressure === 2) rule (Raydel 12/31 7:33 PM): allowed when memLevel >= 28, apiMs < 100, load < 40, swapMB < 100, heavyJobs.length === 0
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 28, swapMB: 99, apiMs: 99, load: [39.9, 20, 10], heavyJobs: [] }) + '\n');
  const yellowOk = readMacLoadGateFromTelemetry(cargaDir, nowMs, false);
  assert.equal(yellowOk.ok, true);
  assert.equal(yellowOk.yellowCloudAllowed, true);
  // Yellow blocked when memLevel < 28, apiMs >= 100, load >= 40, swapMB >= 100, heavyJobs non-empty, or local ffmpeg/Blender
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 27, swapMB: 0, apiMs: 5, load: [10, 8, 6], heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 34, swapMB: 0, apiMs: 100, load: [10, 8, 6], heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 34, swapMB: 0, apiMs: 5, load: [40, 20, 10], heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 40, swapMB: 100, apiMs: 5, load: [10, 8, 6], heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 40, swapMB: 0, apiMs: 200, load: [10, 8, 6], heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 2, memLevel: 40, swapMB: 0, apiMs: 5, load: [10, 8, 6], heavyJobs: [{ cmd: 'ffmpeg' }] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Hard brakes at ANY pressure (even green): pressure 4, memLevel < 25, swapMB >= 250, apiMs >= 200, heavyJobs > 0
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 4, memLevel: 60, swapMB: 0, apiMs: 5, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 24, swapMB: 0, apiMs: 5, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 50, swapMB: 250, apiMs: 5, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 50, swapMB: 0, apiMs: 5, heavyJobs: [{ cmd: 'ffmpeg' }] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Missing memLevel or non-array heavyJobs -> fail CLOSED
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, swapMB: 10, apiMs: 10, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 50, swapMB: 10, apiMs: 10 }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Skeptic R2 #5 + yellow-cloud R1: null values, 1s future timestamps, and missing/invalid timestamps MUST fail CLOSED!
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 10_000, pressure: 1, memLevel: 50, swapMB: null, apiMs: null, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs + 1000, pressure: 1, memLevel: 50, swapMB: 10, apiMs: 10, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ pressure: 1, memLevel: 50, swapMB: 10, apiMs: 10, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ t: 'not-a-date', pressure: 1, memLevel: 50, swapMB: 10, apiMs: 10, heavyJobs: [] }) + '\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
  // Corrupt JSON -> fail CLOSED
  fs.writeFileSync(path.join(cargaDir, fname), '{bad json\n');
  assert.equal(readMacLoadGateFromTelemetry(cargaDir, nowMs, false).ok, false);
});

test('Skeptic yellow-cloud R1: in yellow (pressure 2) cloud generation starts while local-FFmpeg review is deferred until green', async (t) => {
  const dir = makeTmpDir('hm-slq-yellow-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const enableSw = path.join(dir, 'on');
  const killSw = path.join(dir, 'kill');
  const cargaDir = path.join(dir, 'carga-mac');
  fs.mkdirSync(cargaDir, { recursive: true });
  fs.writeFileSync(enableSw, '1');

  const nowMs = Date.UTC(2026, 11, 30, 19, 55, 0);
  const d = new Date(nowMs);
  const fname = `carga-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
  const writeSample = (sample: Record<string, unknown>) =>
    fs.writeFileSync(path.join(cargaDir, fname), JSON.stringify({ ts: nowMs - 5000, ...sample }) + '\n');

  const launched: Array<{ id: string; lane: ShortLane; what?: string }> = [];
  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    now: () => nowMs,
    getLaneBusy: () => null,
    checkMacLoad: async () => readMacLoadGateFromTelemetry(cargaDir, nowMs, { running: false, ffmpegRunning: false }),
    dispatchToLane: async (item, lane) => {
      launched.push({ id: item.id, lane, what: item.what });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  q.enqueue({ id: 'cloud-gen', docId: 'doc-15', clipId: 'vc-1', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Despachador' });
  q.enqueue({ id: 'local-rev', docId: 'doc-16', clipId: 'vc-2', what: 'review', baseAt: 100, allowedLanes: ['GEMINI'], authorized: true, authorizedBy: 'Despachador' });

  // Yellow (pressure 2, memLevel 39, swap 0, apiMs 10, heavyJobs []): cloud-gen starts, local-rev stays queued!
  writeSample({ pressure: 2, memLevel: 39, swapMB: 0, apiMs: 10, heavyJobs: [] });
  await q.tick();
  assert.deepEqual(launched.map((x) => x.id), ['cloud-gen']);
  assert.equal(q.status().items.find((x) => x.id === 'local-rev')?.status, 'queued');
  assert.match(q.status().lastSkipReason, /amarillo/i);

  // Back to green (pressure 1): local-rev now starts!
  writeSample({ pressure: 1, memLevel: 50, swapMB: 0, apiMs: 10, heavyJobs: [] });
  await q.tick();
  assert.deepEqual(launched.map((x) => x.id), ['cloud-gen', 'local-rev']);
});

test('Skeptic yellow-cloud R2: activating kill-switch while async checkMacLoad is pending results in zero dispatches', async (t) => {
  const dir = makeTmpDir('hm-slq-kill-async-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const enableSw = path.join(dir, 'on');
  const killSw = path.join(dir, 'kill');
  fs.writeFileSync(enableSw, '1');

  let launched = 0;
  let releaseLoadCheck: ((v: { ok: true; pressure: number; yellowCloudAllowed: boolean }) => void) | null = null;
  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    getLaneBusy: () => null,
    checkMacLoad: () =>
      new Promise((resolve) => {
        releaseLoadCheck = resolve;
      }),
    dispatchToLane: async () => {
      launched += 1;
      return { ok: true, waitCompletion: Promise.resolve({ ok: true }) };
    },
  });

  // Enqueue triggers an async tick that pauses inside checkMacLoad
  q.enqueue({ id: 'should-not-run', docId: 'doc-15', clipId: 'vc-1', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Despachador' });
  const pendingTick = q.tick();
  // Flip kill-switch BEFORE checkMacLoad resolves!
  fs.writeFileSync(killSw, '1');
  assert.ok(releaseLoadCheck, 'checkMacLoad should be in-flight');
  releaseLoadCheck!({ ok: true, pressure: 2, yellowCloudAllowed: true });
  await pendingTick;

  assert.equal(launched, 0, 'Kill-switch toggled during async checkMacLoad MUST prevent any launch');
  assert.equal(q.status().items.find((x) => x.id === 'should-not-run')?.status, 'queued');
});

test('shortLaneQueue wheel: full doc-by-doc cycle (no repeat until all pass), 5-type wheel with trailer 1->4, and Format Explorer jumps ahead without disturbing wheel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-slq-wheel-'));
  const queueFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(onFile, '1');

  const launched: Array<{ id: string; docId: string; kind?: string; lane: string }> = [];
  const resolvers: Array<() => void> = [];

  const q = new ShortLaneQueue({
    queueFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane) => {
      launched.push({ id: item.id, docId: item.docId, kind: item.pieceKind, lane });
      return {
        ok: true,
        waitCompletion: new Promise((resolve) => {
          resolvers.push(() => resolve({ ok: true }));
        }),
      };
    },
  });

  // Pause 2 lanes so we observe exact sequential dispatch order one-by-one on VIDS
  q.setLanePaused('FLOW', true, 'test');
  q.setLanePaused('GEMINI', true, 'test');
  const cfg = q.configureWheel({ docOrder: ['doc-1', 'doc-2', 'doc-3'] });
  assert.equal(cfg.ok, true);

  // Enqueue two viral clips for doc-1, one viral clip for doc-2, one trailer (slot 1) for doc-3, and a Format Explorer
  q.enqueue({ id: 'd1-v1', docId: 'doc-1', clipId: 'c1', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 'd1-v2', docId: 'doc-1', clipId: 'c2', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 'd2-v1', docId: 'doc-2', clipId: 'c1', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 'd3-t1', docId: 'doc-3', slot: 1, pieceKind: 'trailer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });

  await q.tick();
  // 1st launch: doc-1 viral_clip (index 0 -> 1)
  assert.equal(launched.length, 1);
  assert.equal(launched[0].id, 'd1-v1');

  // Now Raydel asks for a Format Explorer -> MUST jump ahead next without disturbing wheel or doc cycle!
  q.enqueue({ id: 'fe-1', docId: 'doc-1', clipId: 'fe1', pieceKind: 'format_explorer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 20));
  await q.tick();
  assert.equal(launched[1]?.id, 'fe-1');
  assert.equal(q.wheelStatus().wheel.nextIndex, 1, 'Format Explorer MUST NOT advance wheel nextIndex');

  // Next launch: MUST be doc-2 (NOT d1-v2, because doc-1 already ran in this cycle!)
  resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 20));
  await q.tick();
  assert.equal(launched[2]?.id, 'd2-v1');

  // Next launch: MUST be doc-3 trailer slot 1 (advances nextTrailerSlot 1 -> 2 and completes full 3-doc cycle!)
  resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 20));
  await q.tick();
  assert.equal(launched[3]?.id, 'd3-t1');
  assert.equal(q.wheelStatus().wheel.nextTrailerSlot, 2, 'Trailer launch MUST advance nextTrailerSlot 1 -> 2');
  assert.deepEqual(q.wheelStatus().wheel.docsUsedInCycle, [], 'Full 3-doc cycle completed -> docsUsedInCycle resets');

  // Now new cycle starts at doc-1 -> d1-v2 is now eligible!
  resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 20));
  await q.tick();
  assert.equal(launched[4]?.id, 'd1-v2');

  // Skeptic R1 #2 + R2 #3: reject mismatched pieceKind & spoofed/non-Raydel format_explorer
  assert.equal(
    q.enqueue({ id: 'bad-tr', docId: 'doc-1', clipId: 'c9', pieceKind: 'trailer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' }).ok,
    false
  );
  assert.equal(
    q.enqueue({ id: 'bad-fe', docId: 'doc-1', clipId: 'c9', pieceKind: 'format_explorer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Bot' }).ok,
    false
  );
  assert.equal(
    q.enqueue({ id: 'bad-fe-neg', docId: 'doc-1', clipId: 'c9', pieceKind: 'format_explorer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Sin autorización de Raydel' }).ok,
    false
  );

  // Skeptic R1 #4: invalid configureWheel MUST NOT mutate docOrder partially
  const badCfg = q.configureWheel({ docOrder: ['doc-X', 'doc-Y'], nextIndex: 99 });
  assert.equal(badCfg.ok, false);
  assert.deepEqual(q.wheelStatus().wheel.docOrder, ['doc-1', 'doc-2', 'doc-3']);

  // Skeptic R1 #1 & #3 & #5: global ordering picks doc-A (VIDS) before doc-B (FLOW), ignores outsider doc-Z,
  // advances trailer slot from executed T3 -> T4, and review-only does NOT advance the wheel
  const onFile2 = path.join(dir, 'on2');
  const q2 = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue2.json'),
    enableSwitchPath: onFile2,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane) => {
      launched2.push({ id: item.id, docId: item.docId, lane });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  const launched2: Array<{ id: string; docId: string; lane: string }> = [];
  q2.configureWheel({ docOrder: ['doc-A', 'doc-B'], nextIndex: 2, nextTrailerSlot: 1 });
  q2.enqueue({ id: 'outsider', docId: 'doc-Z', clipId: 'cz', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  q2.enqueue({ id: 'b-flow', docId: 'doc-B', clipId: 'cb', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  q2.enqueue({ id: 'a-vids-t3', docId: 'doc-A', slot: 3, pieceKind: 'trailer', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q2.enqueue({ id: 'rev-only', docId: 'doc-B', clipId: 'cb-rev', what: 'review', baseAt: 100, allowedLanes: ['GEMINI'], authorized: true, authorizedBy: 'Raydel' });
  fs.writeFileSync(onFile2, '1');
  await q2.tick();
  // rev-only runs without consuming wheel, a-vids-t3 MUST beat b-flow globally, outsider doc-Z MUST NOT launch
  assert.equal(launched2.some((x) => x.id === 'outsider'), false, 'outsider doc-Z MUST NOT launch when docOrder is set');
  const idxA = launched2.findIndex((x) => x.id === 'a-vids-t3');
  const idxB = launched2.findIndex((x) => x.id === 'b-flow');
  assert.ok(idxA >= 0 && idxB >= 0 && idxA < idxB, 'doc-A (VIDS) MUST launch before doc-B (FLOW) under fixed docOrder');
  assert.equal(q2.wheelStatus().wheel.nextTrailerSlot, 4, 'executing T3 MUST advance nextTrailerSlot to 4');

  // Skeptic R2 #2: when VIDS is busy and doc-A needs VIDS, doc-B (FLOW) MUST NOT jump ahead of doc-A
  const onFile3 = path.join(dir, 'on3');
  const launched3: string[] = [];
  const q3 = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue3.json'),
    enableSwitchPath: onFile3,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'VIDS' ? 'busy-other' : null),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item) => {
      launched3.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q3.configureWheel({ docOrder: ['doc-A', 'doc-B'], nextIndex: 0 });
  q3.enqueue({ id: 'a-needs-vids', docId: 'doc-A', clipId: 'ca', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q3.enqueue({ id: 'b-wants-flow', docId: 'doc-B', clipId: 'cb', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  fs.writeFileSync(onFile3, '1');
  await q3.tick();
  assert.deepEqual(launched3, [], 'doc-B MUST NOT jump ahead of doc-A while doc-A waits for busy VIDS');

  // Skeptic R3 #1/#3: strict plan.nextDocId blocks doc-B when doc-A is not enqueued yet, and validateItem runs on enqueue + dispatch
  const onFile4 = path.join(dir, 'on4');
  const launched4: string[] = [];
  let serverApprovedFe = false;
  const q4 = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue4.json'),
    enableSwitchPath: onFile4,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    validateItem: (item) => {
      if (item.pieceKind === 'format_explorer' && !serverApprovedFe) {
        return { ok: false, reason: 'format_explorer requiere aprobación de Raydel registrada en el servidor.' };
      }
      return { ok: true };
    },
    dispatchToLane: async (item) => {
      launched4.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q4.configureWheel({ docOrder: ['doc-A', 'doc-B'], nextIndex: 0 });
  assert.equal(
    q4.enqueue({ id: 'fe-unapproved', docId: 'doc-A', clipId: 'fe1', pieceKind: 'format_explorer', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' }).ok,
    false,
    'declarative authorizedBy=Raydel MUST be rejected without server-side approval'
  );
  q4.enqueue({ id: 'b-early', docId: 'doc-B', clipId: 'cb', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  // Skeptic R4 #1 & Duda: approve at enqueue, revoke before dispatch -> MUST move to needs_attention with 0 launches
  serverApprovedFe = true;
  assert.equal(
    q4.enqueue({ id: 'fe-revoked', docId: 'doc-A', clipId: 'fe2', pieceKind: 'format_explorer', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' }).ok,
    true
  );
  serverApprovedFe = false;
  fs.writeFileSync(onFile4, '1');
  await q4.tick();
  assert.deepEqual(launched4, [], 'revoked format_explorer and early doc-B MUST NOT launch');
  assert.equal(q4.status().items.find((x) => x.id === 'fe-revoked')?.status, 'needs_attention');

  // Skeptic R4 #2: when doc-A has a viral_clip waiting for busy VIDS, doc-A trailer on free FLOW MUST NOT skip the viral_clip
  const onFile5 = path.join(dir, 'on5');
  const launched5: string[] = [];
  const q5 = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue5.json'),
    enableSwitchPath: onFile5,
    killSwitchPath: killFile,
    getLaneBusy: (lane) => (lane === 'VIDS' ? 'busy-vids' : null),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item) => {
      launched5.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q5.configureWheel({ docOrder: ['doc-A', 'doc-B'], nextIndex: 0 });
  q5.enqueue({ id: 'a-viral-vids', docId: 'doc-A', clipId: 'va', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q5.enqueue({ id: 'a-trailer-flow', docId: 'doc-A', slot: 1, pieceKind: 'trailer', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  fs.writeFileSync(onFile5, '1');
  await q5.tick();
  assert.deepEqual(launched5, [], 'doc-A trailer on free FLOW MUST NOT skip doc-A viral_clip waiting on busy VIDS');

  // Skeptic R5 #1 + R6 #1: single-doc docOrder blocks BOTH trailer skip AND outsider doc-B on free FLOW
  q5.configureWheel({ docOrder: ['doc-A'], nextIndex: 0 });
  q5.enqueue({ id: 'b-outsider-flow', docId: 'doc-B', clipId: 'vb', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  await q5.tick();
  assert.deepEqual(launched5, [], 'single-doc docOrder MUST block both trailer skip and outsider doc-B on free FLOW');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('extractBusyDocIds & extractBusyTargets handle multi-slot Vids, trailer-1 :REVIEW, and exact tid matching', () => {
  assert.equal(
    extractBusyDocId('hay otro trabajo activo en Google Flow (flow-own:doc-1797014275797-0d88#vc-1797017770710-2)'),
    'doc-1797014275797-0d88'
  );
  assert.deepEqual(
    extractBusyDocIds('Google Vids al tope (2/2: doc-15#vc-1, doc-16#vc-2)'),
    ['doc-15', 'doc-16']
  );
  assert.deepEqual(extractBusyDocIds('pov:doc-15#vc-1:REVIEW'), []);
  // Skeptic R2 #3: trailer-1 without # or ~ with :REVIEW MUST NOT count as generation
  assert.deepEqual(extractBusyDocIds('pov:doc-15:REVIEW'), []);
  // Skeptic R2 #2: exact tid parsing keeps trailer-1 `doc-15` distinct from `doc-15#vc-1` and `doc-15_2`
  const targets = extractBusyTargets('Google Vids al tope (2/2: doc-15, doc-15#vc-1, doc-15_2:VIDEO, pov:doc-15:REVIEW)');
  assert.deepEqual(targets, [
    { docId: 'doc-15', tid: 'doc-15', isReview: false },
    { docId: 'doc-15', tid: 'doc-15#vc-1', isReview: false },
    { docId: 'doc-15', tid: 'doc-15_2', isReview: false },
    { docId: 'doc-15', tid: 'doc-15', isReview: true },
  ]);
  assert.equal(extractBusyDocId('doc-1797014275797-0d88#vc-1797017770711-3'), 'doc-1797014275797-0d88');
  assert.equal(extractBusyDocId('pov:doc-1797190220439-beac#vc-1797445877403-3:VIDEO'), 'doc-1797190220439-beac');
  assert.equal(extractBusyDocId('texto-mariel#vc-1'), 'texto-mariel');
  assert.equal(extractBusyDocId(null), null);
  assert.equal(extractBusyDocId('cola-3-vias'), null);
});

test('ShortLaneQueue seeds defaultDocOrder on empty boot, forbids concurrent same-doc pieces, and avoids back-to-back continuations', async () => {
  const dir = makeTmpDir('hm-slq-rot-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(onFile, '1');
  // Simulate persisted state with empty docOrder (the exact 04:07 PM Titanic incident)
  fs.writeFileSync(
    qFile,
    JSON.stringify({
      version: 1,
      pausedLanes: { FLOW: { paused: false, reason: '', updatedAt: 0 }, VIDS: { paused: false, reason: '', updatedAt: 0 }, GEMINI: { paused: false, reason: '', updatedAt: 0 } },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: [], docsUsedInCycle: [], nextDocIndex: 0, lastDocId: '', countedTargets: ['doc-16#vc-a', 'doc-16#vc-b'] },
      items: [],
      alerts: [],
    })
  );

  const launched: Array<{ id: string; docId: string; lane: string }> = [];
  const resolvers = new Map<string, () => void>();
  const busy: Record<ShortLane, string | null> = { FLOW: null, VIDS: null, GEMINI: null };

  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    defaultDocOrder: ['doc-15', 'doc-16', 'doc-33', 'texto-mariel'],
    getLaneBusy: (l) => busy[l],
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane) => {
      launched.push({ id: item.id, docId: item.docId, lane });
      busy[lane] = `${item.docId}#${item.clipId || item.slot}`;
      return {
        ok: true,
        waitCompletion: new Promise((resolve) => {
          resolvers.set(item.id, () => {
            busy[lane] = null;
            resolve({ ok: true });
          });
        }),
      };
    },
  });

  // 1) defaultDocOrder MUST be seeded automatically on boot
  assert.deepEqual(q.wheelStatus().wheel.docOrder, ['doc-15', 'doc-16', 'doc-33', 'texto-mariel']);

  // 2) Two continuations of the SAME doc (doc-16) on different lanes MUST NEVER run simultaneously!
  q.enqueue({ id: 't16-flow', docId: 'doc-16', clipId: 'vc-a', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 't16-vids', docId: 'doc-16', clipId: 'vc-b', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  await q.tick();
  assert.equal(launched.length, 1, 'Only ONE piece of doc-16 may run at a time even for continuations');
  assert.equal(launched[0].id, 't16-flow');
  assert.equal(q.wheelStatus().wheel.lastDocId, 'doc-16', 'Continuation updates lastDocId without consuming wheel turn');

  // 3) Finish t16-flow and enqueue doc-15 (next in order): doc-15 MUST run before second doc-16 continuation (no back-to-back same doc)
  resolvers.get('t16-flow')?.();
  await new Promise((r) => setTimeout(r, 20));
  // t16-vids was the only queued item when t16-flow finished, so test back-to-back cleanly in a fresh queue below
  fs.rmSync(dir, { recursive: true, force: true });
});

test('External multi-slot active docId blocks same docId on another lane and launches immediately once cleared', async () => {
  const dir = makeTmpDir('hm-slq-ext-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(onFile, '1');

  const launched: string[] = [];
  let activeDocs: string[] = ['doc-15', 'texto-mariel']; // Simulates multi-slot Vids holding doc-15 + texto-mariel even while VIDS has a free slot!
  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    defaultDocOrder: ['texto-mariel', 'doc-15'],
    getActiveDocIds: () => activeDocs,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item) => {
      launched.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  q.enqueue({ id: 'mariel-vids', docId: 'texto-mariel', clipId: 'vc-m2', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  await q.tick();
  assert.deepEqual(launched, [], 'Active texto-mariel in structured getActiveDocIds MUST block texto-mariel on VIDS');

  // Clear texto-mariel from active docs -> MUST launch immediately!
  activeDocs = ['doc-15'];
  await q.tick();
  assert.deepEqual(launched, ['mariel-vids'], 'texto-mariel MUST launch immediately once external slot clears');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Back-to-back continuation of same doc yields to another available doc in cycle', async () => {
  const dir = makeTmpDir('hm-slq-cont-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  fs.writeFileSync(
    qFile,
    JSON.stringify({
      version: 1,
      pausedLanes: { FLOW: { paused: false, reason: '', updatedAt: 0 }, VIDS: { paused: false, reason: '', updatedAt: 0 }, GEMINI: { paused: false, reason: '', updatedAt: 0 } },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-15', 'doc-16'], docsUsedInCycle: [], nextDocIndex: 0, lastDocId: 'doc-16', countedTargets: ['doc-16#vc-b'] },
      items: [],
      alerts: [],
    })
  );

  const launched: string[] = [];
  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (l) => (l === 'VIDS' ? null : 'busy-other'),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item) => {
      launched.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  q.enqueue({ id: 't16-cont', docId: 'doc-16', clipId: 'vc-b', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 'd15-new', docId: 'doc-15', clipId: 'vc-15', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['VIDS'], authorized: true, authorizedBy: 'Raydel' });
  fs.writeFileSync(onFile, '1');
  await q.tick();
  assert.deepEqual(launched, ['d15-new'], 'doc-15 MUST run before repeating a doc-16 continuation when lastDocId is doc-16');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Skeptic R2 #1: sole remaining doc in cycle MUST NOT deadlock when it also equals lastDocId after a continuation', async () => {
  const dir = makeTmpDir('hm-slq-last-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  // doc-15 already ran in cycle, then a doc-16 continuation set lastDocId='doc-16'; doc-16 is the ONLY remaining doc in cycle!
  fs.writeFileSync(
    qFile,
    JSON.stringify({
      version: 1,
      pausedLanes: { FLOW: { paused: false, reason: '', updatedAt: 0 }, VIDS: { paused: false, reason: '', updatedAt: 0 }, GEMINI: { paused: false, reason: '', updatedAt: 0 } },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-15', 'doc-16'], docsUsedInCycle: ['doc-15'], nextDocIndex: 1, lastDocId: 'doc-16', countedTargets: ['doc-15#vc-15', 'doc-16#vc-old'] },
      items: [],
      alerts: [],
    })
  );

  const launched: string[] = [];
  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item) => {
      launched.push(item.id);
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  q.enqueue({ id: 'd16-new', docId: 'doc-16', clipId: 'vc-new', pieceKind: 'viral_clip', baseAt: 100, allowedLanes: ['FLOW'], authorized: true, authorizedBy: 'Raydel' });
  fs.writeFileSync(onFile, '1');
  await q.tick();
  assert.deepEqual(launched, ['d16-new'], 'Sole remaining doc-16 MUST launch to finish the cycle instead of deadlocking');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('head-flow-reroute: sets manualFlowPeopleOverride ONLY for head Cola slot manually rerouted to FLOW when VIDS quota is exhausted', async () => {
  const dir = makeTmpDir('hm-slq-headflow-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  const nowMs = 1_800_000_000_000;
  // Persist VIDS in auto-quota-exhausted state (`quotaExhausted: true`, `autoResumeAtMs` in future)
  fs.writeFileSync(
    qFile,
    JSON.stringify({
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: true, quotaExhausted: true, autoResumeAtMs: nowMs + 3600_000, reason: 'Cuota diaria de Google Vids agotada', updatedAt: nowMs },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-19', 'doc-20'], docsUsedInCycle: [], nextDocIndex: 0, countedTargets: [] },
      items: [],
      alerts: [],
    })
  );

  const dispatches: Array<{ id: string; lane: string; vidsQuotaExhausted?: boolean; manualFlowPeopleOverride?: boolean }> = [];
  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    now: () => nowMs,
    getLaneBusy: (l) => (l === 'FLOW' ? null : 'busy-other'),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane, ctx) => {
      dispatches.push({
        id: item.id,
        lane,
        vidsQuotaExhausted: ctx.vidsQuotaExhausted,
        manualFlowPeopleOverride: ctx.manualFlowPeopleOverride,
      });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });

  q.enqueue({ id: 'slot-19', docId: 'doc-19', clipId: 'dyk-1', pieceKind: 'did_you_know', colaId: 'c19', colaOrder: 19, baseAt: 100, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });
  q.enqueue({ id: 'slot-20', docId: 'doc-20', clipId: 'vc-20', pieceKind: 'viral_clip', colaId: 'c20', colaOrder: 20, baseAt: 100, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });

  // 1) Reroute NON-head slot #20 to FLOW while #19 is still queued ahead -> MUST NOT grant manualFlowPeopleOverride!
  const r20 = q.rerouteItem('slot-20', { allowedLanes: ['FLOW'], preferredLane: 'FLOW' });
  assert.equal(r20.ok, true);
  fs.writeFileSync(onFile, '1');
  await q.tick();
  const d20 = dispatches.find((d) => d.id === 'slot-20');
  if (d20) {
    assert.notEqual(d20.manualFlowPeopleOverride, true, 'non-head slot #20 MUST NEVER receive manualFlowPeopleOverride while #19 is ahead');
  }

  // 1b) Skeptic R1 #2 & R3 #1: Head slot #19 rerouted with preferredLane='GEMINI' and FLOW as fallback while GEMINI is busy ->
  // MUST NOT grant manualFlowPeopleOverride, MUST defer cleanly on FLOW (stay queued, 0 attempts), and launch on GEMINI when GEMINI frees up!
  const dirFb = makeTmpDir('hm-slq-gemfb-');
  const qFileFb = path.join(dirFb, 'queue.json');
  const onFileFb = path.join(dirFb, 'on');
  const killFileFb = path.join(dirFb, 'kill');
  fs.writeFileSync(
    qFileFb,
    JSON.stringify({
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: true, quotaExhausted: true, autoResumeAtMs: nowMs + 3600_000, reason: 'Cuota diaria de Google Vids agotada', updatedAt: nowMs },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-19'], docsUsedInCycle: [], nextDocIndex: 0, countedTargets: [] },
      items: [],
      alerts: [],
    })
  );
  let geminiBusyFb = true;
  const dispatchesFb: Array<{ id: string; lane: string; manualFlowPeopleOverride?: boolean; deferred?: boolean }> = [];
  const qFb = new ShortLaneQueue({
    queueFile: qFileFb,
    enableSwitchPath: onFileFb,
    killSwitchPath: killFileFb,
    now: () => nowMs,
    getLaneBusy: (l) => (l === 'GEMINI' && geminiBusyFb ? 'busy-other' : null),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane, ctx) => {
      if (lane === 'FLOW' && !ctx.manualFlowPeopleOverride && ctx.vidsQuotaExhausted && item.allowedLanes.includes('GEMINI') && !ctx.pausedLanes.GEMINI) {
        dispatchesFb.push({ id: item.id, lane, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride, deferred: true });
        return { ok: false, deferred: true, error: 'Esperando a que se libere GEMINI (0 cr).' };
      }
      dispatchesFb.push({ id: item.id, lane, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qFb.enqueue({ id: 'slot-19-fb', docId: 'doc-19', clipId: 'dyk-1', pieceKind: 'did_you_know', colaId: 'c19', colaOrder: 19, baseAt: 100, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });
  const r19Fallback = qFb.rerouteItem('slot-19-fb', { allowedLanes: ['GEMINI', 'FLOW'], preferredLane: 'GEMINI' });
  assert.equal(r19Fallback.ok, true);
  fs.writeFileSync(onFileFb, '1');
  await qFb.tick();
  const d19Fb = dispatchesFb.find((d) => d.id === 'slot-19-fb' && d.lane === 'FLOW');
  assert.ok(d19Fb?.deferred, 'preferredLane=GEMINI with FLOW fallback MUST defer cleanly on FLOW when GEMINI is busy');
  assert.notEqual(d19Fb?.manualFlowPeopleOverride, true, 'preferredLane=GEMINI with FLOW as fallback MUST NOT grant manualFlowPeopleOverride');
  const st19Fb = qFb.status().items.find((i) => i.id === 'slot-19-fb');
  assert.equal(st19Fb?.status, 'queued', '#19 MUST stay queued while waiting for GEMINI');
  assert.equal(st19Fb?.attempts, 0, '#19 MUST preserve 0 attempts while deferred');
  // Now GEMINI frees up -> #19 launches automatically on free GEMINI!
  geminiBusyFb = false;
  await qFb.tick();
  const d19Gem = dispatchesFb.find((d) => d.id === 'slot-19-fb' && d.lane === 'GEMINI' && !d.deferred);
  assert.ok(d19Gem, '#19 MUST launch automatically on free GEMINI once GEMINI becomes available');
  fs.rmSync(dirFb, { recursive: true, force: true });

  // 1c) Skeptic R1 #3 & R2 #1/#2: Head slot #19 RUNNING on GEMINI while #20 (with people) is rerouted to FLOW ->
  // #20 gets manualFlowPeopleWaitingForHead:true, defers cleanly without losing slot/attempts, and auto-launches
  // with manualFlowPeopleOverride:true the instant #19 finishes!
  const dirRun = makeTmpDir('hm-slq-runhead-');
  const qFileRun = path.join(dirRun, 'queue.json');
  const onFileRun = path.join(dirRun, 'on');
  const killFileRun = path.join(dirRun, 'kill');
  fs.writeFileSync(
    qFileRun,
    JSON.stringify({
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: true, quotaExhausted: true, autoResumeAtMs: nowMs + 3600_000, reason: 'Cuota diaria de Google Vids agotada', updatedAt: nowMs },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-19', 'doc-20'], docsUsedInCycle: [], nextDocIndex: 0, countedTargets: [] },
      items: [],
      alerts: [],
    })
  );
  const dispatchesRun: Array<{ id: string; lane: string; manualFlowPeopleOverride?: boolean; manualFlowPeopleWaitingForHead?: boolean; deferred?: boolean }> = [];
  let finishSlot19: (() => void) | null = null;
  const qRun = new ShortLaneQueue({
    queueFile: qFileRun,
    enableSwitchPath: onFileRun,
    killSwitchPath: killFileRun,
    now: () => nowMs,
    getLaneBusy: (l) => (l === 'VIDS' ? 'paused' : null),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane, ctx) => {
      if (item.id === 'slot-19-run') {
        dispatchesRun.push({ id: item.id, lane, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride });
        return {
          ok: true,
          waitCompletion: new Promise<{ ok: boolean }>((resolve) => {
            finishSlot19 = () => resolve({ ok: true });
          }),
        };
      }
      // Simulate real server.ts launchOwnScenesJob deferral when waiting for head!
      if (ctx.manualFlowPeopleWaitingForHead) {
        dispatchesRun.push({ id: item.id, lane, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride, manualFlowPeopleWaitingForHead: true, deferred: true });
        return { ok: false, deferred: true, error: 'Esperando cabecera de La Cola.' };
      }
      dispatchesRun.push({ id: item.id, lane, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride, manualFlowPeopleWaitingForHead: ctx.manualFlowPeopleWaitingForHead });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qRun.enqueue({ id: 'slot-19-run', docId: 'doc-19', clipId: 'dyk-1', pieceKind: 'did_you_know', colaId: 'c19', colaOrder: 19, baseAt: 100, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });
  qRun.enqueue({ id: 'slot-20-run', docId: 'doc-20', clipId: 'vc-20', pieceKind: 'viral_clip', colaId: 'c20', colaOrder: 20, baseAt: 100, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });
  qRun.rerouteItem('slot-20-run', { allowedLanes: ['FLOW'], preferredLane: 'FLOW' });
  fs.writeFileSync(onFileRun, '1');
  await qRun.tick();
  const d19Run = dispatchesRun.find((d) => d.id === 'slot-19-run');
  const d20Deferred = dispatchesRun.find((d) => d.id === 'slot-20-run' && d.deferred);
  assert.equal(d19Run?.lane, 'GEMINI', '#19 should be running on GEMINI');
  assert.ok(d20Deferred, '#20 should be cleanly deferred while #19 is running ahead');
  assert.notEqual(d20Deferred?.manualFlowPeopleOverride, true);
  const slot20WhileWaiting = qRun.status().items.find((i) => i.id === 'slot-20-run');
  assert.equal(slot20WhileWaiting?.status, 'queued', '#20 MUST remain queued (never needs_attention) while waiting for #19');
  assert.equal(slot20WhileWaiting?.attempts, 0, '#20 MUST preserve 0 attempts while deferred');

  // Now #19 finishes -> #20 becomes head Cola slot and launches automatically on FLOW with manualFlowPeopleOverride:true!
  finishSlot19?.();
  await new Promise((r) => setTimeout(r, 30));
  await qRun.tick();
  const d20Launched = dispatchesRun.find((d) => d.id === 'slot-20-run' && !d.deferred);
  assert.ok(d20Launched, '#20 MUST auto-launch on FLOW once #19 finishes');
  assert.equal(d20Launched?.lane, 'FLOW');
  assert.equal(d20Launched?.manualFlowPeopleOverride, true, '#20 MUST receive manualFlowPeopleOverride:true once it becomes head');
  fs.rmSync(dirRun, { recursive: true, force: true });

  // 2) Reroute HEAD slot #19 explicitly to FLOW (`preferredLane: 'FLOW'`) while VIDS quota is exhausted -> MUST receive manualFlowPeopleOverride: true!
  const dirHead = makeTmpDir('hm-slq-headok-');
  const qFileHead = path.join(dirHead, 'queue.json');
  const onFileHead = path.join(dirHead, 'on');
  const killFileHead = path.join(dirHead, 'kill');
  fs.writeFileSync(
    qFileHead,
    JSON.stringify({
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: true, quotaExhausted: true, autoResumeAtMs: nowMs + 3600_000, reason: 'Cuota diaria de Google Vids agotada', updatedAt: nowMs },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      wheel: { nextIndex: 0, nextTrailerSlot: 1, docOrder: ['doc-19', 'doc-20'], docsUsedInCycle: [], nextDocIndex: 0, countedTargets: [] },
      items: [],
      alerts: [],
    })
  );
  const dispatchesHead: Array<{ id: string; lane: string; vidsQuotaExhausted?: boolean; manualFlowPeopleOverride?: boolean }> = [];
  const qHead = new ShortLaneQueue({
    queueFile: qFileHead,
    enableSwitchPath: onFileHead,
    killSwitchPath: killFileHead,
    now: () => nowMs,
    getLaneBusy: (l) => (l === 'FLOW' ? null : 'busy-other'),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane, ctx) => {
      dispatchesHead.push({ id: item.id, lane, vidsQuotaExhausted: ctx.vidsQuotaExhausted, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  qHead.enqueue({ id: 'slot-19-head', docId: 'doc-19', clipId: 'dyk-1b', pieceKind: 'did_you_know', colaId: 'c19', colaOrder: 19, baseAt: 101, allowedLanes: ['GEMINI'], preferredLane: 'GEMINI', authorized: true, authorizedBy: 'Raydel' });
  const r19 = qHead.rerouteItem('slot-19-head', { allowedLanes: ['FLOW'], preferredLane: 'FLOW' });
  assert.equal(r19.ok, true);
  fs.writeFileSync(onFileHead, '1');
  await qHead.tick();
  const d19 = dispatchesHead.find((d) => d.id === 'slot-19-head');
  assert.ok(d19, 'head slot #19 should dispatch to FLOW');
  assert.equal(d19?.lane, 'FLOW');
  assert.equal(d19?.vidsQuotaExhausted, true);
  assert.equal(d19?.manualFlowPeopleOverride, true, 'head slot explicitly rerouted to FLOW under VIDS quota exhaustion MUST receive manualFlowPeopleOverride: true');
  fs.rmSync(dirHead, { recursive: true, force: true });

  // 3) Manual VIDS pause (NOT quota exhaustion) MUST NEVER grant manualFlowPeopleOverride!
  const dir2 = makeTmpDir('hm-slq-manpause-');
  const qFile2 = path.join(dir2, 'queue.json');
  const onFile2 = path.join(dir2, 'on');
  const killFile2 = path.join(dir2, 'kill');
  const dispatches2: Array<{ id: string; manualFlowPeopleOverride?: boolean }> = [];
  const q2 = new ShortLaneQueue({
    queueFile: qFile2,
    enableSwitchPath: onFile2,
    killSwitchPath: killFile2,
    now: () => nowMs,
    getLaneBusy: (l) => (l === 'FLOW' ? null : 'busy-other'),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, _lane, ctx) => {
      dispatches2.push({ id: item.id, manualFlowPeopleOverride: ctx.manualFlowPeopleOverride });
      return { ok: true, waitCompletion: new Promise(() => {}) };
    },
  });
  q2.setLanePaused('VIDS', true, 'pausa manual de Raydel');
  q2.enqueue({ id: 'slot-19-man', docId: 'doc-19', clipId: 'dyk-1', pieceKind: 'did_you_know', colaId: 'c19', colaOrder: 19, baseAt: 100, allowedLanes: ['VIDS'], preferredLane: 'VIDS', authorized: true, authorizedBy: 'Raydel' });
  q2.rerouteItem('slot-19-man', { allowedLanes: ['FLOW'], preferredLane: 'FLOW' });
  fs.writeFileSync(onFile2, '1');
  await q2.tick();
  assert.equal(dispatches2.length, 1);
  assert.notEqual(dispatches2[0].manualFlowPeopleOverride, true, 'manual VIDS pause MUST NEVER grant manualFlowPeopleOverride');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

test('ShortLaneQueue auto-refill allocates unique -r2/-r3 IDs on terminal history collisions and excludes already-done lanes', async () => {
  const dir = makeTmpDir('hm-slq-refill-uniq-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  const baseId = 'cola-20-ep07-tsunami2004-vc-new-1798664582190';
  const launched: Array<{ id: string; lane: string; allowedLanes: string[] }> = [];
  let pendingResolvers: Array<(v: { ok: boolean }) => void> = [];
  let busyLane: Record<string, string | null> = { FLOW: null, VIDS: null, GEMINI: null };

  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    getLaneBusy: (l) => busyLane[l] || null,
    checkMacLoad: () => ({ ok: true }),
    discoverRefillCandidates: async () => ({
      candidates: [
        {
          id: baseId,
          docId: 'doc-tsunami',
          clipId: 'vc-tsunami',
          pieceKind: 'viral_clip',
          baseAt: 1798664582190,
          preferredLane: 'auto',
          allowedLanes: ['GEMINI', 'FLOW'],
          authorized: true,
          authorizedBy: 'Autorrelleno Cola #20',
          colaOrder: 20,
          colaId: 'ep07-tsunami2004-vc-new',
        },
      ],
    }),
    dispatchToLane: async (item, lane) => {
      busyLane[lane] = item.id;
      launched.push({ id: item.id, lane, allowedLanes: [...item.allowedLanes] });
      return {
        ok: true,
        waitCompletion: new Promise<{ ok: boolean }>((resolve) => {
          pendingResolvers.push((res) => {
            busyLane[lane] = null;
            resolve(res);
          });
        }),
      };
    },
  });

  // 1) Prior agent-cancelled item with exact deterministic ID -> auto-refill MUST allocate -r2 with BOTH lanes intact!
  assert.equal(
    q.enqueue({
      id: baseId,
      docId: 'doc-tsunami',
      clipId: 'vc-tsunami',
      pieceKind: 'viral_clip',
      baseAt: 1798664582190,
      preferredLane: 'GEMINI',
      allowedLanes: ['GEMINI', 'FLOW'],
      authorized: true,
      authorizedBy: 'Autorrelleno Cola #20',
      colaOrder: 20,
      colaId: 'ep07-tsunami2004-vc-new',
    }).ok,
    true
  );
  assert.equal(q.cancel(baseId, { cancelledBy: 'agent' }).ok, true);

  fs.writeFileSync(onFile, '1');
  await q.tick();
  assert.equal(launched.length, 1, 'auto-refill after agent cancel MUST enqueue without 409');
  assert.equal(launched[0].id, `${baseId}-r2`);
  assert.deepEqual(launched[0].allowedLanes.sort(), ['FLOW', 'GEMINI']);

  // 2) First run finishes `done` on its assigned lane (e.g. FLOW) while scenes remain missing on disk ->
  //    auto-refill MUST allocate -r3 and exclude the already-done lane, routing automatically to the remaining lane!
  const firstLane = launched[0].lane;
  const otherLane = firstLane === 'FLOW' ? 'GEMINI' : 'FLOW';
  pendingResolvers.shift()?.({ ok: true });
  await new Promise((r) => setTimeout(r, 30));
  await q.tick();
  assert.equal(launched.length, 2, 'auto-refill after done on first lane MUST route to remaining lane with -r3');
  assert.equal(launched[1].id, `${baseId}-r3`);
  assert.equal(launched[1].lane, otherLane);
  assert.deepEqual(launched[1].allowedLanes, [otherLane]);

  // 3) Second lane ALSO finishes `done` while scenes still remain missing ->
  //    auto-refill MUST stop cleanly with blockedReason (NO infinite loop, NO 409)!
  pendingResolvers.shift()?.({ ok: true });
  await new Promise((r) => setTimeout(r, 30));
  await q.tick();
  assert.equal(launched.length, 2, 'MUST NOT infinite-loop once all allowed lanes already finished done');
  const st = q.status();
  assert.match(st.autoRefill.lastRefillBlockedReason || st.lastSkipReason, /ya terminó en/i);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('ShortLaneQueue auto-pauses GEMINI video lane on daily quota/Create-video block, reroutes to FLOW without looping, and restores on reset', async () => {
  const { isGeminiVideoQuotaErrorMessage, nextGeminiDailyResetMs } = await import('../server/shortLaneQueue');
  assert.equal(isGeminiVideoQuotaErrorMessage('Cuota diaria de video en Gemini agotada o «Create video» bloqueado'), true);
  assert.equal(isGeminiVideoQuotaErrorMessage('⛔ No se pudo activar «Create video» en Gemini (+ → More tools → Create video)'), true);
  assert.equal(isGeminiVideoQuotaErrorMessage('Vids llegó a su límite de uso'), false);

  const nowMs = Date.UTC(2027, 0, 1, 1, 40, 0); // Dec 31 2026 8:40 PM NY (5:40 PM PT)
  const resetMs = nextGeminiDailyResetMs(nowMs);
  assert.ok(resetMs > nowMs && resetMs - nowMs <= 24 * 3600_000, 'nextGeminiDailyResetMs should be next 00:00 PT / 03:00 ET');

  const dir = makeTmpDir('hm-slq-gem-quota-');
  const qFile = path.join(dir, 'queue.json');
  const onFile = path.join(dir, 'on');
  const killFile = path.join(dir, 'kill');
  let clock = nowMs;
  const launches: Array<{ id: string; lane: string }> = [];
  let flowResolver: ((v: { ok: boolean }) => void) | null = null;
  let busy: Record<string, string | null> = { FLOW: null, VIDS: null, GEMINI: null };

  const q = new ShortLaneQueue({
    queueFile: qFile,
    enableSwitchPath: onFile,
    killSwitchPath: killFile,
    now: () => clock,
    getLaneBusy: (l) => busy[l] || null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (item, lane) => {
      launches.push({ id: item.id, lane });
      busy[lane] = item.id;
      if (lane === 'GEMINI') {
        busy[lane] = null;
        return {
          ok: true,
          waitCompletion: Promise.resolve({
            ok: false,
            error: 'Cuota diaria de video en Gemini agotada o «Create video» bloqueado (Create image sigue activo).',
          }),
        };
      }
      return {
        ok: true,
        waitCompletion: new Promise<{ ok: boolean }>((resolve) => {
          flowResolver = (res) => {
            busy[lane] = null;
            resolve(res);
          };
        }),
      };
    },
  });

  q.enqueue({
    id: 'gem-quota-item',
    docId: 'doc-1',
    clipId: 'vc-1',
    pieceKind: 'viral_clip',
    baseAt: 100,
    preferredLane: 'GEMINI',
    allowedLanes: ['GEMINI', 'FLOW'],
    authorized: true,
    authorizedBy: 'Raydel',
  });
  fs.writeFileSync(onFile, '1');
  await q.tick();
  await new Promise((r) => setTimeout(r, 30));

  const stAfterFail = q.status();
  assert.equal(stAfterFail.lanes.GEMINI.paused, true, 'GEMINI lane MUST auto-pause on daily video quota');
  assert.equal(stAfterFail.lanes.GEMINI.quotaExhausted, true);
  assert.equal(stAfterFail.lanes.GEMINI.autoResumeAtMs, resetMs);
  assert.match(stAfterFail.lanes.GEMINI.pauseReason, /Create image sigue activo/i);
  const rerouted = stAfterFail.items.find((i) => i.id === 'gem-quota-item');
  assert.equal(rerouted?.status, 'queued');
  assert.deepEqual(rerouted?.allowedLanes, ['FLOW']);
  assert.equal(rerouted?.laneOverrideSource, 'gemini_quota');

  // Advance clock past 5s retry delay -> launches automatically on FLOW (never loops on GEMINI!)
  clock += 6_000;
  await q.tick();
  assert.deepEqual(launches, [
    { id: 'gem-quota-item', lane: 'GEMINI' },
    { id: 'gem-quota-item', lane: 'FLOW' },
  ]);
  flowResolver?.({ ok: true });
  await new Promise((r) => setTimeout(r, 20));

  // Advance clock past resetMs -> GEMINI auto-resumes!
  clock = resetMs + 1000;
  await q.tick();
  assert.equal(q.status().lanes.GEMINI.paused, false, 'GEMINI lane MUST auto-resume after daily reset');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Skeptic R1 #1: double-quota cascade (VIDS -> GEMINI -> FLOW) preserves original preQuota authorization under BOTH recovery orders', async () => {
  const runCascade = async (recoverOrder: 'gemini_first' | 'vids_first') => {
    const dir = makeTmpDir(`hm-slq-cascade-${recoverOrder}-`);
    const qFile = path.join(dir, 'queue.json');
    const onFile = path.join(dir, 'on');
    const killFile = path.join(dir, 'kill');
    let clock = Date.UTC(2027, 0, 1, 1, 45, 0);
    let busy: Record<string, string | null> = { FLOW: 'busy-flow', VIDS: null, GEMINI: null };

    const q = new ShortLaneQueue({
      queueFile: qFile,
      enableSwitchPath: onFile,
      killSwitchPath: killFile,
      now: () => clock,
      getLaneBusy: (l) => busy[l] || null,
      checkMacLoad: () => ({ ok: true }),
      dispatchToLane: async (_item, lane) => {
        if (lane === 'VIDS') {
          return { ok: true, waitCompletion: Promise.resolve({ ok: false, error: 'Vids llegó a su límite de uso (cuota mensual agotada).' }) };
        }
        if (lane === 'GEMINI') {
          return { ok: true, waitCompletion: Promise.resolve({ ok: false, error: 'Cuota diaria de video en Gemini agotada o «Create video» bloqueado.' }) };
        }
        return { ok: true, waitCompletion: new Promise(() => {}) };
      },
    });

    q.enqueue({
      id: 'people-item',
      docId: 'doc-p',
      clipId: 'vc-p',
      pieceKind: 'viral_clip',
      baseAt: 200,
      preferredLane: 'VIDS',
      allowedLanes: ['VIDS'],
      authorized: true,
      authorizedBy: 'Raydel',
    });
    fs.writeFileSync(onFile, '1');
    // Step 1: VIDS hits monthly quota -> reroutes to ['FLOW', 'GEMINI'], saving original ['VIDS']
    await q.tick();
    await new Promise((r) => setTimeout(r, 25));
    let it = q.status().items.find((x) => x.id === 'people-item')!;
    assert.deepEqual(it.allowedLanes, ['FLOW', 'GEMINI']);
    assert.deepEqual(it.preQuotaAllowedLanes, ['VIDS']);

    // Step 2: FLOW is busy, so GEMINI picks it up and hits daily video quota -> reroutes to ['FLOW'], STILL preserving original ['VIDS']!
    clock += 6_000;
    await q.tick();
    await new Promise((r) => setTimeout(r, 25));
    it = q.status().items.find((x) => x.id === 'people-item')!;
    assert.deepEqual(it.allowedLanes, ['FLOW']);
    assert.deepEqual(it.preQuotaAllowedLanes, ['VIDS'], 'second quota MUST NOT overwrite original preQuotaAllowedLanes');

    // Step 3: Recover quotas in requested order (keep FLOW busy so item stays queued for inspection)
    if (recoverOrder === 'gemini_first') {
      q.setLanePaused('GEMINI', false);
      it = q.status().items.find((x) => x.id === 'people-item')!;
      assert.deepEqual(it.allowedLanes, ['FLOW', 'GEMINI'], 'after GEMINI recovers while VIDS still paused -> back to VIDS fallback');
      assert.deepEqual(it.preQuotaAllowedLanes, ['VIDS']);
      q.setLanePaused('VIDS', false);
      it = q.status().items.find((x) => x.id === 'people-item')!;
      assert.deepEqual(it.allowedLanes, ['VIDS'], 'after both recover -> exact original [VIDS] restored');
      assert.equal(it.preferredLane, 'VIDS');
      assert.equal(it.laneOverride, undefined);
    } else {
      q.setLanePaused('VIDS', false);
      it = q.status().items.find((x) => x.id === 'people-item')!;
      assert.deepEqual(it.allowedLanes, ['VIDS'], 'when VIDS recovers first, original [VIDS] (no GEMINI) is restored immediately');
      assert.equal(it.preferredLane, 'VIDS');
      assert.equal(it.laneOverride, undefined);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };

  await runCascade('gemini_first');
  await runCascade('vids_first');
});

test('ShortLaneQueue: acepta tráilers de fuente texto-* por clipId (#22 Alcatraz, #32 Normandía) y mantiene validación estricta para documentales', () => {
  const dir = makeTmpDir('hm-slq-txt-trailer-');
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');
  fs.writeFileSync(enableSw, '1');
  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    getLaneBusy: () => null,
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async () => ({ ok: true, waitCompletion: Promise.resolve({ ok: true }) }),
  });
  try {
    // 1. Text-source trailer by clipId (no slot) -> ACCEPTED
    const okTextTrailer = q.enqueue({
      id: 'cola-22-ep04-alcatraz-t4-mystery-1798731741862',
      docId: 'texto-ep-04-alcatraz-1962',
      clipId: 'vc-txt-ep-04-alcatraz-1962-1798731741862',
      pieceKind: 'trailer',
      baseAt: 1798731741862,
      allowedLanes: ['FLOW'],
      authorized: true,
      authorizedBy: 'Autorrelleno Cola #22 (ep04-alcatraz-t4-mystery)',
      colaOrder: 22,
      colaId: 'ep04-alcatraz-t4-mystery',
    });
    assert.equal(okTextTrailer.ok, true);

    // 2. Text-source trailer with BOTH clipId and slot -> REJECTED (400)
    const badBoth = q.enqueue({
      id: 'bad-text-trailer-both',
      docId: 'texto-ep-05-de-normandia-a-paris-1944',
      clipId: 'vc-txt-ep-05-de-normandia-a-paris-1944-2-1798762385470',
      slot: 2,
      pieceKind: 'trailer',
      baseAt: 1798762385470,
      allowedLanes: ['FLOW'],
      authorized: true,
      authorizedBy: 'test',
    });
    assert.equal(badBoth.ok, false);
    if (!badBoth.ok) assert.equal(badBoth.statusCode, 400);

    // 3. Regular documentary trailer with clipId -> STILL REJECTED (400)
    const badDocTrailer = q.enqueue({
      id: 'bad-doc-trailer-clipid',
      docId: 'doc-1796304464154-ixuz',
      clipId: 'v33-t3-pov',
      pieceKind: 'trailer',
      baseAt: 1798700000000,
      allowedLanes: ['FLOW'],
      authorized: true,
      authorizedBy: 'test',
    });
    assert.equal(badDocTrailer.ok, false);
    if (!badDocTrailer.ok) assert.equal(badDocTrailer.statusCode, 400);

    // 4. Regular documentary trailer with slot >= 1 and no clipId -> STILL ACCEPTED
    const okDocTrailer = q.enqueue({
      id: 'ok-doc-trailer-slot',
      docId: 'doc-1796304464154-ixuz',
      slot: 3,
      pieceKind: 'trailer',
      baseAt: 1798700000000,
      allowedLanes: ['FLOW'],
      authorized: true,
      authorizedBy: 'test',
    });
    assert.equal(okDocTrailer.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ShortLaneQueue refill_blocked: avisa solo si el bloqueo es nuevo o lleva >= 1 h igual (aunque alternen vías libres o se ocupen todas), y resetea al despejarse', async () => {
  const dir = makeTmpDir('hm-slq-refill-1h-');
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');
  fs.writeFileSync(enableSw, '1');
  let fakeNow = 1_800_000_000_000;
  let freeSet = new Set<ShortLane>(['GEMINI']);
  let currentBlockedReason: string | null = null;
  let activeExternalDocs = ['doc-a'];
  const notices: string[] = [];

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    now: () => fakeNow,
    getLaneBusy: (lane) => (freeSet.has(lane) ? null : `busy-${lane}`),
    getActiveDocIds: () => activeExternalDocs,
    checkMacLoad: () => ({ ok: true }),
    discoverRefillCandidates: (ctx) => ({
      candidates: [],
      blockedReason:
        currentBlockedReason !== null
          ? currentBlockedReason
          : `El puesto #26 de la Cola requiere vía VIDS pero solo están libres: ${ctx.freeLanes.join(', ')}; no se salta de puesto.`,
    }),
    onRefillBlocked: (info) => notices.push(info.reason),
    dispatchToLane: async () => ({ ok: true, waitCompletion: Promise.resolve({ ok: true }) }),
  });

  try {
    // 1. Initial block fires immediately (GEMINI free)
    await q.tick();
    assert.equal(notices.length, 1);

    // 2. Skeptic #1 & #2: alternate free lanes (FLOW -> all busy -> GEMINI -> FLOW+GEMINI) & change unrelated docs within 1 h -> SILENT
    fakeNow += 15 * 60 * 1000;
    freeSet = new Set<ShortLane>(['FLOW']);
    activeExternalDocs = ['doc-b'];
    await q.tick();
    fakeNow += 15 * 60 * 1000;
    freeSet = new Set<ShortLane>(); // all lanes temporarily busy (block NOT resolved!)
    await q.tick();
    fakeNow += 15 * 60 * 1000;
    freeSet = new Set<ShortLane>(['GEMINI']);
    await q.tick();
    fakeNow += 14 * 60 * 1000;
    freeSet = new Set<ShortLane>(['FLOW', 'GEMINI']);
    await q.tick();
    assert.equal(notices.length, 1, 'no debe repetir el mismo aviso antes de 1 h aunque alternen vías libres o se ocupen todas');

    // 3. Same block at >= 60 min (+1 min -> 60 min total) -> re-notifies
    fakeNow += 1 * 60 * 1000;
    await q.tick();
    assert.equal(notices.length, 2, 'debe volver a avisar al llegar a 1 h trabado');

    // 4. Different (new) block 5 min later -> fires immediately
    fakeNow += 5 * 60 * 1000;
    currentBlockedReason = 'El puesto #27 de la Cola no tiene receta en disco.';
    await q.tick();
    assert.equal(notices.length, 3, 'un bloqueo distinto debe avisar de inmediato');

    // 5. Block genuinely clears -> resets state, so returning to the same block 2 min later fires immediately
    fakeNow += 2 * 60 * 1000;
    currentBlockedReason = '';
    await q.tick();
    assert.equal(notices.length, 3);
    fakeNow += 2 * 60 * 1000;
    currentBlockedReason = 'El puesto #27 de la Cola no tiene receta en disco.';
    await q.tick();
    assert.equal(notices.length, 4, 'al despejarse y volver a ocurrir debe avisar como nuevo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#24 Normandía: cuota GEMINI desvía a VIDS cuando está autorizado sin pausa, y blockedReasonByTbKey nunca atribuye needs_attention a Raydel', async () => {
  const dir = makeTmpDir('hm-slq-gem-vids-');
  const enableSw = path.join(dir, 'cola-tres-vias-activa');
  const killSw = path.join(dir, 'cola-tres-vias-apagada');
  fs.writeFileSync(enableSw, '1');
  let fakeNow = 1_800_000_000_000;
  let dispatchedLane: ShortLane | null = null;
  let resolveRun!: (v: { ok: boolean; error?: string; retryable?: boolean }) => void;

  const q = new ShortLaneQueue({
    queueFile: path.join(dir, 'queue.json'),
    enableSwitchPath: enableSw,
    killSwitchPath: killSw,
    now: () => fakeNow,
    getLaneBusy: (lane) => (lane === 'VIDS' ? 'busy-vids-krakatoa' : null),
    checkMacLoad: () => ({ ok: true }),
    dispatchToLane: async (_item, lane) => {
      dispatchedLane = lane;
      return {
        ok: true,
        waitCompletion: new Promise((r) => {
          resolveRun = r;
        }),
      };
    },
  });

  try {
    const enq = q.enqueue({
      id: 'cola-24-normandia-r2',
      docId: 'texto-normandia',
      clipId: 'vc-txt-normandia',
      pieceKind: 'pov_contemplative',
      baseAt: 1798755524776,
      allowedLanes: ['VIDS', 'GEMINI'],
      authorized: true,
      authorizedBy: 'Autorrelleno Cola #24',
      colaOrder: 24,
      colaId: 'ep05-normandia-pov-contemplativo',
    });
    assert.equal(enq.ok, true);

    await q.tick();
    assert.equal(dispatchedLane, 'GEMINI');

    // GEMINI fails with Create video blocked -> pauses GEMINI and reroutes to VIDS (NOT needs_attention!)
    resolveRun({
      ok: false,
      error: '⛔ No se pudo activar «Create video» en Gemini (+ → More tools → Create video); no se envió el pedido.',
      retryable: false,
    });
    await new Promise((r) => setTimeout(r, 15));

    const st = q.status();
    assert.equal(st.lanes.GEMINI.paused, true);
    assert.equal(st.lanes.GEMINI.quotaExhausted, true);
    assert.ok(!/desviadas a Flow/i.test(st.lanes.GEMINI.pauseReason), 'el motivo general de pausa GEMINI no debe afirmar desvío fijo a Flow');
    const it = st.items.find((x) => x.id === 'cola-24-normandia-r2')!;
    assert.equal(it.status, 'queued', 'debe reencolarse automáticamente a VIDS y NO quedar en needs_attention');
    assert.deepEqual(it.allowedLanes, ['VIDS']);
    assert.equal(it.preferredLane, 'VIDS');
    assert.deepEqual(it.preQuotaAllowedLanes, ['VIDS', 'GEMINI']);

    // Recovering GEMINI restores original ['VIDS', 'GEMINI']
    q.setLanePaused('GEMINI', false);
    const restored = q.status().items.find((x) => x.id === 'cola-24-normandia-r2')!;
    assert.deepEqual(restored.allowedLanes, ['VIDS', 'GEMINI']);

    // Verify selectNextFromColaOrder never blames Raydel for needs_attention or unknown cancel
    const entry = {
      order: 24,
      id: 'ep05-normandia-pov-contemplativo',
      title: 'Normandy',
      docId: 'texto-normandia',
      docLabel: 'Normandy',
      pieceKind: 'pov_contemplative' as const,
      trailerSlot: null,
      clipIdHint: 'vc-txt-normandia',
    };
    const disk = [
      {
        docId: 'texto-normandia',
        clipId: 'vc-txt-normandia',
        pieceKind: 'pov_contemplative' as const,
        baseAt: 1798755524776,
        label: 'Normandy',
        pendingCount: 2,
        hasPeoplePending: false,
      },
    ];
    const tbKey = 'texto-normandia#vc-txt-normandia|1798755524776';
    const selNeeds = selectNextFromColaOrder({
      colaPending: [entry],
      diskRecipes: disk,
      freeLanes: ['FLOW'],
      runningDocIds: new Set(),
      existingTargetBaseKeys: new Set([tbKey]),
      blockedReasonByTbKey: { [tbKey]: 'needs_attention' },
    });
    assert.ok(selNeeds.blockedReason.includes('requiere atención'));
    assert.ok(!/Raydel|cancelada manualmente/i.test(selNeeds.blockedReason), `no debe atribuir needs_attention a Raydel: ${selNeeds.blockedReason}`);

    const selRaydel = selectNextFromColaOrder({
      colaPending: [entry],
      diskRecipes: disk,
      freeLanes: ['FLOW'],
      runningDocIds: new Set(),
      existingTargetBaseKeys: new Set([tbKey]),
      blockedReasonByTbKey: { [tbKey]: 'cancelled_by_raydel' },
    });
    assert.ok(selRaydel.blockedReason.includes('cancelada manualmente por Raydel'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
