import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import {
  OPTICAL_FLOW_MAX_DURATION_SEC,
  OPTICAL_FLOW_MAX_FRAMES,
  OPTICAL_FLOW_MAX_STRETCH_FACTOR,
  TASKPOLICY_BIN,
  buildOpticalFlowSpawnSpec,
  cancelOpticalFlowJobs,
  computeOpticalFlowPartCount,
  is4KResolution,
  isOpticalFlowAbortSignal,
  validateOpticalFlowLimits,
  type CancellableOpticalFlowJob,
  type KillableChild,
} from '../server/opticalFlowGuard';
import {
  captureOpticalFlowSourceMeta,
  computeFileSha256,
  installOpticalFlowIfSourceUnchanged,
  readOpticalFlowSourceMeta,
  shouldUseOpticalFlowForExport,
} from '../server/clipFreshness';

const SERVER = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');

function codeOf(head: string, end: string): string {
  const i = SERVER.indexOf(head);
  assert.ok(i !== -1 && SERVER.indexOf(head, i + 1) === -1, `una sola vez: ${head}`);
  const j = SERVER.indexOf(end, i);
  assert.ok(j !== -1, head);
  return SERVER.slice(i, j + end.length);
}

const toJs = (code: string) => transformSync(code, { loader: 'ts', target: 'node20' }).code;

class FakeChild extends EventEmitter implements KillableChild {
  pid: number;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  kill(signal?: NodeJS.Signals | number) {
    this.killedSignals.push(signal);
    queueMicrotask(() => {
      this.emit('close', null, typeof signal === 'string' ? signal : 'SIGKILL');
    });
    return true;
  }
}

function buildOpticalFlowRoutes(opts: {
  sourceMp4: string;
  probedDuration?: number;
  probedSize?: string;
  onSpawn?: (cmd: string, args: string[], child: FakeChild) => void;
}) {
  const opticalFlowBakeJobs = new Map<string, any>();
  const opticalFlowChildren = new Set<any>();
  const opticalFlowActiveTmpFiles = new Set<string>();
  const spawned: Array<{ cmd: string; args: string[]; child: FakeChild }> = [];
  let nextPid = 90001;

  const handlers: Record<string, (req: any, res: any) => Promise<void> | void> = {};
  const app = {
    post(routePath: string, ...fns: any[]) {
      handlers[routePath] = fns[fns.length - 1];
    },
  };

  const routeCode = [
    codeOf("app.post('/api/video/optical-flow'", '\n});\n'),
    codeOf("app.post('/api/video/optical-flow/cancel'", '\n});\n'),
  ].join('\n');

  const deps: Record<string, unknown> = {
    app,
    fs,
    path,
    os,
    URL,
    console: { ...console, warn: () => {}, error: () => {}, log: () => {} },
    docFolderWrites: { why: () => null },
    resolveLocalDocumentaryFolder: () => path.dirname(path.dirname(opts.sourceMp4)),
    isPlainFileName: () => true,
    clipFilesAreNotNumbered: () => false,
    ensureOpticalFlowSourceOnDisk: async () => true,
    getFfmpegPath: () => '/mock/ffmpeg',
    ffprobeVideoFieldArgs: (field: string, fp: string) => [field, fp],
    execFile: (_cmd: string, args: string[], _o: any, cb: any) => {
      const field = args[0];
      if (field === 'duration') cb(null, String(opts.probedDuration ?? 10));
      else if (field === 'size') cb(null, opts.probedSize ?? '3840x2160');
      else cb(null, '');
    },
    buildSmartNaturalFoleyFilter: async () => 'anull',
    anyRenderLaneRunning: () => false,
    removeStaleOpticalFlowTmpFiles: () => {},
    removeOpticalFlowPartsDir: (dir: string) => {
      try {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
    lowerOpticalFlowPriority: () => {},
    opticalFlowWorkerCount: () => 6,
    OPTICAL_FLOW_MAX_W: 3840,
    OPTICAL_FLOW_MAX_H: 2160,
    OPTICAL_FLOW_PART_MARGIN_SRC_SEC: 0.25,
    OPTICAL_FLOW_PARTS_PREFIX: 'huellas_of_parts_',
    OPTICAL_FLOW_WAIT_PER_REQUEST_MS: 5000,
    OPTICAL_FLOW_CANCELLED_MESSAGE: 'Cálculo de Smooth Slow Motion cancelado.',
    opticalFlowBakeJobs,
    opticalFlowBakeQueue: Promise.resolve(),
    opticalFlowChildren,
    opticalFlowActiveTmpFiles,
    validateOpticalFlowLimits,
    computeOpticalFlowPartCount,
    buildOpticalFlowSpawnSpec: (bin: string, args: string[]) =>
      buildOpticalFlowSpawnSpec(bin, args, { platform: 'darwin', hasTaskpolicy: true }),
    isOpticalFlowAbortSignal,
    cancelOpticalFlowJobs,
    captureOpticalFlowSourceMeta,
    computeFileSha256,
    installOpticalFlowIfSourceUnchanged,
    readOpticalFlowSourceMeta,
    shouldUseOpticalFlowForExport,
    spawn: (cmd: string, args: string[]) => {
      const child = new FakeChild(nextPid++);
      spawned.push({ cmd, args, child });
      opts.onSpawn?.(cmd, args, child);
      return child;
    },
  };

  new Function('deps', `with (deps) {\n${toJs(routeCode)}\n}`)(deps);

  const invoke = async (routePath: string, body: Record<string, unknown>) => {
    const out: { status: number; body: any } = { status: 200, body: undefined };
    const res: any = {
      status(n: number) {
        out.status = n;
        return res;
      },
      json(b: any) {
        out.body = b;
        return res;
      },
    };
    await handlers[routePath]({ body }, res);
    return out;
  };

  return { invoke, spawned, opticalFlowBakeJobs, opticalFlowChildren };
}

test('validateOpticalFlowLimits permite todos los casos normales del editor hasta 6x y 120s', () => {
  const validCases = [
    { realSpanSec: 8, targetDurationSec: 16, useOpticalFlow: true }, // 0.5x (2x)
    { realSpanSec: 4, targetDurationSec: 10, useOpticalFlow: true }, // Aguja->Fin normal (2.5x)
    { realSpanSec: 10, targetDurationSec: 50, useOpticalFlow: true }, // 0.2x slider mínimo (5x)
    { realSpanSec: 2, targetDurationSec: 12, useOpticalFlow: true }, // frontera exacta 6x
    { realSpanSec: 20, targetDurationSec: 120, useOpticalFlow: true }, // frontera exacta 120s / 3600 frames
    { realSpanSec: 10, targetDurationSec: 10, useOpticalFlow: false }, // velocidad normal 1x
  ];
  for (const c of validCases) {
    const res = validateOpticalFlowLimits(c);
    assert.equal(res.ok, true, `debió permitirse: ${JSON.stringify(c)}`);
  }
});

test('validateOpticalFlowLimits rechaza estiramientos extremos (>6x) y duraciones >120s (incidente Prueba 385.71x)', () => {
  // Incidente real de Prueba: 4s -> 1542.72s (385.68x, 46,282 frames)
  const prueba = validateOpticalFlowLimits({
    realSpanSec: 4,
    targetDurationSec: 1542.72,
    useOpticalFlow: true,
  });
  assert.equal(prueba.ok, false);
  if (!prueba.ok) {
    assert.equal(prueba.reason, 'stretch-limit');
    assert.equal(prueba.rejectedReason, 'optical-flow-limit-exceeded');
    assert.equal(prueba.maxStretchFactor, OPTICAL_FLOW_MAX_STRETCH_FACTOR);
    assert.ok(prueba.stretchFactor > 380);
  }

  // Justo por encima de 6x
  const overStretch = validateOpticalFlowLimits({
    realSpanSec: 4,
    targetDurationSec: 24.5,
    useOpticalFlow: true,
  });
  assert.equal(overStretch.ok, false);
  if (!overStretch.ok) assert.equal(overStretch.reason, 'stretch-limit');

  // Estiramiento seguro (5x), pero duración > 120s (4500 frames)
  const overDur = validateOpticalFlowLimits({
    realSpanSec: 30,
    targetDurationSec: 150,
    useOpticalFlow: true,
  });
  assert.equal(overDur.ok, false);
  if (!overDur.ok) {
    assert.equal(overDur.reason, 'duration-limit');
    assert.equal(overDur.maxDurationSec, OPTICAL_FLOW_MAX_DURATION_SEC);
    assert.equal(overDur.maxFrames, OPTICAL_FLOW_MAX_FRAMES);
  }

  // Inválidos
  const invalid = validateOpticalFlowLimits({
    realSpanSec: 0,
    targetDurationSec: 10,
    useOpticalFlow: true,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, 'invalid-duration');
});

test('computeOpticalFlowPartCount limita estrictamente 4K a 1 proceso simultáneo incluso con 24-128 GB RAM', () => {
  assert.equal(is4KResolution(3840, 2160), true);
  assert.equal(is4KResolution(2160, 3840), true);
  assert.equal(is4KResolution(1920, 1080), false);

  const GB = 1024 * 1024 * 1024;
  // Mac M6 24 GB en 4K 16:9 -> 1 proceso (antes devolvía 2 y subía a 7.24 GB RSS)
  assert.equal(
    computeOpticalFlowPartCount({ outW: 3840, outH: 2160, totalFrames: 1800, workerCount: 6, totalMemBytes: 24 * GB }),
    1
  );
  // 4K vertical 9:16 -> 1 proceso
  assert.equal(
    computeOpticalFlowPartCount({ outW: 2160, outH: 3840, totalFrames: 1800, workerCount: 6, totalMemBytes: 64 * GB }),
    1
  );
  // 1080p en 24 GB sí mantiene piezas paralelas
  const hdParts = computeOpticalFlowPartCount({
    outW: 1920,
    outH: 1080,
    totalFrames: 600,
    workerCount: 6,
    totalMemBytes: 24 * GB,
  });
  assert.ok(hdParts >= 2 && hdParts <= 6, `esperado paralelo en 1080p, obtenido ${hdParts}`);
  // Clip corto en 1080p -> 1
  assert.equal(
    computeOpticalFlowPartCount({ outW: 1920, outH: 1080, totalFrames: 60, workerCount: 6, totalMemBytes: 24 * GB }),
    1
  );
});

test('buildOpticalFlowSpawnSpec envuelve ffmpeg en taskpolicy -b en macOS', () => {
  const macSpec = buildOpticalFlowSpawnSpec('/opt/ffmpeg', ['-y', '-i', 'in.mp4'], {
    platform: 'darwin',
    hasTaskpolicy: true,
  });
  assert.equal(macSpec.command, TASKPOLICY_BIN);
  assert.deepEqual(macSpec.args, ['-b', '/opt/ffmpeg', '-y', '-i', 'in.mp4']);
  assert.equal(macSpec.background, true);

  const linuxSpec = buildOpticalFlowSpawnSpec('/usr/bin/ffmpeg', ['-y'], {
    platform: 'linux',
    hasTaskpolicy: false,
  });
  assert.equal(linuxSpec.command, '/usr/bin/ffmpeg');
  assert.deepEqual(linuxSpec.args, ['-y']);
  assert.equal(linuxSpec.background, false);
});

test('isOpticalFlowAbortSignal reconoce señales de terminación y cancelOpticalFlowJobs cancela por clip o todo', () => {
  for (const sig of ['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    assert.equal(isOpticalFlowAbortSignal(sig), true);
  }
  assert.equal(isOpticalFlowAbortSignal(null), false);
  assert.equal(isOpticalFlowAbortSignal(undefined), false);

  const c1 = new FakeChild(101);
  const c2 = new FakeChild(102);
  const stray = new FakeChild(103);
  const jobs = new Map<string, CancellableOpticalFlowJob>([
    [
      '/tmp/a.mp4',
      { settled: false, clipKey: '/cache|clip-1', clipId: 'clip-1', clipNumber: 1, ctl: { cancelled: false, children: new Set([c1]) } },
    ],
    [
      '/tmp/b.mp4',
      { settled: false, clipKey: '/cache|clip-2', clipId: 'clip-2', clipNumber: 2, ctl: { cancelled: false, children: new Set([c2]) } },
    ],
  ]);
  const allChildren = new Set<KillableChild>([c1, c2, stray]);

  // Cancelar solo clip-1
  const r1 = cancelOpticalFlowJobs(jobs, allChildren, { clipId: 'clip-1' });
  assert.equal(r1.cancelledCount, 1);
  assert.equal(r1.killedChildren, 1);
  assert.equal(jobs.get('/tmp/a.mp4')!.ctl.cancelled, true);
  assert.equal(jobs.get('/tmp/b.mp4')!.ctl.cancelled, false);
  assert.deepEqual(c1.killedSignals, ['SIGKILL']);
  assert.deepEqual(c2.killedSignals, []);
  assert.deepEqual(stray.killedSignals, []);

  // Cancelar todo (incluyendo stray sin duplicar c1)
  jobs.get('/tmp/a.mp4')!.settled = true;
  allChildren.delete(c1);
  const rAll = cancelOpticalFlowJobs(jobs, allChildren);
  assert.equal(rAll.cancelledCount, 1);
  assert.equal(rAll.killedChildren, 2); // c2 + stray
  assert.equal(jobs.get('/tmp/b.mp4')!.ctl.cancelled, true);
  assert.deepEqual(c2.killedSignals, ['SIGKILL']);
  assert.deepEqual(stray.killedSignals, ['SIGKILL']);
});

test('ruta /api/video/optical-flow rechaza con 400 el caso Prueba (385.71x) y >120s sin lanzar ningún ffmpeg', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-of-guard-'));
  const clipsDir = path.join(tmpDir, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const mp4 = path.join(clipsDir, '02_B_Roll_4K.mp4');
  fs.writeFileSync(mp4, Buffer.alloc(32));

  try {
    const { invoke, spawned } = buildOpticalFlowRoutes({ sourceMp4: mp4, probedDuration: 10, probedSize: '3840x2160' });

    const r1 = await invoke('/api/video/optical-flow', {
      folderPath: tmpDir,
      clipId: 'clip-2-1795229017000-2',
      clipNumber: 2,
      fileName: '02_B_Roll_4K.mp4',
      trimStart: 0,
      trimEnd: 4,
      speed: 0.15,
      targetDuration: 1542.72,
      smoothSlowMo: true,
    });
    assert.equal(r1.status, 400);
    assert.equal(r1.body.ok, false);
    assert.equal(r1.body.rejectedReason, 'optical-flow-limit-exceeded');
    assert.equal(r1.body.limitKind, 'stretch-limit');
    assert.equal(spawned.length, 0);

    const r2 = await invoke('/api/video/optical-flow', {
      folderPath: tmpDir,
      clipId: 'clip-3',
      clipNumber: 3,
      fileName: '02_B_Roll_4K.mp4',
      trimStart: 0,
      trimEnd: 30,
      speed: 0.25,
      targetDuration: 130,
      smoothSlowMo: true,
    });
    // Con probedDuration=10 el span real es 9.94s -> 130/9.94=13x (stretch-limit); probemos también con probedDuration=30
    assert.equal(r2.status, 400);
    assert.equal(spawned.length, 0);

    const longClip = buildOpticalFlowRoutes({ sourceMp4: mp4, probedDuration: 35, probedSize: '3840x2160' });
    const r3 = await longClip.invoke('/api/video/optical-flow', {
      folderPath: tmpDir,
      clipId: 'clip-3',
      clipNumber: 3,
      fileName: '02_B_Roll_4K.mp4',
      trimStart: 0,
      trimEnd: 30,
      speed: 0.25,
      targetDuration: 130,
      smoothSlowMo: true,
    });
    assert.equal(r3.status, 400);
    assert.equal(r3.body.limitKind, 'duration-limit');
    assert.equal(longClip.spawned.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ruta /api/video/optical-flow en 4K usa 1 proceso con taskpolicy -b y /cancel aborta runBake sin disparar fallbacks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-of-cancel-'));
  const clipsDir = path.join(tmpDir, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const mp4 = path.join(clipsDir, '02_Clip_4K.mp4');
  fs.writeFileSync(mp4, Buffer.alloc(32));

  try {
    let onFirstSpawn!: () => void;
    const firstSpawned = new Promise<void>((r) => (onFirstSpawn = r));
    const ctx = buildOpticalFlowRoutes({
      sourceMp4: mp4,
      probedDuration: 10,
      probedSize: '3840x2160',
      onSpawn: () => onFirstSpawn(),
    });

    const bakePromise = ctx.invoke('/api/video/optical-flow', {
      folderPath: tmpDir,
      clipId: 'clip-4k-test',
      clipNumber: 2,
      fileName: '02_Clip_4K.mp4',
      trimStart: 0,
      trimEnd: 4,
      speed: 0.4,
      targetDuration: 10,
      smoothSlowMo: true,
    });

    await firstSpawned;
    // 1 solo proceso en 4K, lanzado con taskpolicy -b
    assert.equal(ctx.spawned.length, 1);
    assert.equal(ctx.spawned[0].cmd, TASKPOLICY_BIN);
    assert.equal(ctx.spawned[0].args[0], '-b');
    assert.equal(ctx.spawned[0].args[1], '/mock/ffmpeg');

    const cancelRes = await ctx.invoke('/api/video/optical-flow/cancel', { clipId: 'clip-4k-test' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.ok, true);
    assert.equal(cancelRes.body.cancelledCount, 1);
    assert.equal(cancelRes.body.killedChildren, 1);

    const bakeRes = await bakePromise;
    assert.equal(bakeRes.body.ok, false);
    assert.equal(bakeRes.body.cancelled, true);
    // Crucial: ZERO fallbacks disparados tras cancelar
    assert.equal(ctx.spawned.length, 1);
    assert.equal(ctx.opticalFlowChildren.size, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('una señal externa SIGTERM en un hijo de optical-flow aborta runBake sin caer en los 4 fallbacks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-of-sigterm-'));
  const clipsDir = path.join(tmpDir, '05_Clips_Video');
  fs.mkdirSync(clipsDir, { recursive: true });
  const mp4 = path.join(clipsDir, '02_Clip_4K.mp4');
  fs.writeFileSync(mp4, Buffer.alloc(32));

  try {
    let firstChild!: FakeChild;
    let onFirstSpawn!: () => void;
    const firstSpawned = new Promise<void>((r) => (onFirstSpawn = r));
    const ctx = buildOpticalFlowRoutes({
      sourceMp4: mp4,
      probedDuration: 10,
      probedSize: '3840x2160',
      onSpawn: (_cmd, _args, child) => {
        firstChild = child;
        onFirstSpawn();
      },
    });

    const bakePromise = ctx.invoke('/api/video/optical-flow', {
      folderPath: tmpDir,
      clipId: 'clip-sigterm-test',
      clipNumber: 2,
      fileName: '02_Clip_4K.mp4',
      trimStart: 0,
      trimEnd: 4,
      speed: 0.4,
      targetDuration: 10,
      smoothSlowMo: true,
    });

    await firstSpawned;
    assert.equal(ctx.spawned.length, 1);
    // Simular cierre externo con SIGTERM
    firstChild.emit('close', null, 'SIGTERM');

    const bakeRes = await bakePromise;
    assert.equal(bakeRes.body.ok, false);
    assert.equal(bakeRes.body.cancelled, true);
    // Crucial: no se lanzó ninguno de los otros 3/4 fallbacks de runEncode
    assert.equal(ctx.spawned.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
