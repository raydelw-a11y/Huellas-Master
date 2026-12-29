/**
 * Lazy macOS runner for Video Auditor's local AVISO tools (`scripts/clip-audit/*.swift`, `audio_v2`, `edge_mirror`).
 * Strictly fail-open, `blocking: false`, `taskpolicy -c utility`, ffmpeg `-nostdin -threads 1`, 0 credits.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  buildSlidingWindowPairs,
  evaluateAudioV2Avisos,
  evaluateDupPairAvisos,
  evaluateEdgeMirrorAvisos,
  evaluateFrozenPeopleAvisos,
  evaluateMotionFaceAvisos,
  evaluateOcrAvisos,
  evaluateSceneTypePeopleAvisos,
  evaluateStillPanAvisos,
  type AudioV2Metrics,
  type ClipAvisoFinding,
  type DupClipRef,
  type DupPairMetricResult,
  type EdgeMirrorReport,
  type FrozenPeopleReport,
  type MotionFaceReport,
  type OcrReport,
  type SceneTypePeopleReport,
  type StillPanMetrics,
} from './clipAvisoCatalog';
import { measureAudioV2File } from './clipAuditAudioV2';
import { analyzeEdgeMirrorFile } from './clipAuditEdgeMirror';

export type LocalAvisoCheckName =
  | 'audio_v2'
  | 'still_pan'
  | 'ocr'
  | 'motion_face'
  | 'frozen_people'
  | 'scene_type_people'
  | 'edge_mirror'
  | 'dup_pair';

const RUNTIME_DIR = path.join(os.homedir(), '.huellas-runtime', 'clip-audit');
const cachedBins = new Map<string, Promise<string | null>>();
const failedBinsAt = new Map<string, number>();

function runUtilityJson(bin: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const cmd = useTp ? '/usr/sbin/taskpolicy' : bin;
    const cmdArgs = useTp ? ['-c', 'utility', bin, ...args] : args;
    const isPosix = process.platform !== 'win32';
    const maxBytes = 16 * 1024 * 1024;
    let settled = false;
    let total = 0;
    const chunks: Buffer[] = [];
    let proc: ReturnType<typeof spawn>;

    const killGroup = () => {
      if (isPosix && proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {}
      }
      try {
        proc.kill('SIGKILL');
      } catch {}
    };

    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    try {
      proc = spawn(cmd, cmdArgs, { detached: isPosix, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }

    const timer = setTimeout(() => {
      killGroup();
      done(null);
    }, timeoutMs);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (total + chunk.length > maxBytes) {
        killGroup();
        return done(null);
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    proc.on('error', () => done(null));
    proc.on('close', (code) => {
      if (code !== 0) return done(null);
      const out = Buffer.concat(chunks, total).toString('utf8').trim();
      done(out || null);
    });
  });
}

/** Lazily compiles `scripts/clip-audit/<name>.swift` into `~/.huellas-runtime/clip-audit/` with `taskpolicy -c utility`. */
export function clipAuditProgram(name: string): Promise<string | null> {
  if (process.platform !== 'darwin' || process.env.HUELLAS_SIN_VISION === '1') return Promise.resolve(null);
  if (Date.now() - (failedBinsAt.get(name) || 0) < 10 * 60 * 1000) return Promise.resolve(null);
  const existing = cachedBins.get(name);
  if (existing) return existing;
  const p = (async () => {
    const source = path.join(process.cwd(), 'scripts', 'clip-audit', `${name}.swift`);
    const src = fs.readFileSync(source, 'utf8');
    const tag = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
    const bin = path.join(RUNTIME_DIR, `${name}-${tag}`);
    if (fs.existsSync(bin)) return bin;
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const tmp = `${bin}.${process.pid}.tmp`;
    const built = await new Promise<boolean>((resolve) => {
      const useTp = fs.existsSync('/usr/sbin/taskpolicy');
      const cmd = useTp ? '/usr/sbin/taskpolicy' : '/usr/bin/swiftc';
      const args = useTp ? ['-c', 'utility', '/usr/bin/swiftc', '-O', source, '-o', tmp] : ['-O', source, '-o', tmp];
      execFile(cmd, args, { timeout: 5 * 60 * 1000 }, (err) => resolve(!err));
    });
    if (!built || !fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      throw new Error('swiftc_failed');
    }
    fs.renameSync(tmp, bin);
    return bin;
  })().catch(() => {
    failedBinsAt.set(name, Date.now());
    cachedBins.delete(name);
    return null;
  });
  cachedBins.set(name, p);
  return p;
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export interface RunLocalAvisoOptions {
  ffmpegBin: string;
  videoPath: string;
  checks?: LocalAvisoCheckName[];
  imagePrompt?: string;
  videoPrompt?: string;
  narration?: string;
  isStaticBroll?: boolean;
  isArchivalPlate?: boolean;
  sceneType?: string;
  isTrailerOrDyk?: boolean;
  cameraFixed?: boolean;
  allowMidAppearance?: boolean;
  durationSec?: number;
  neighbors?: DupClipRef[];
  clipNumber?: number;
}

export interface RunLocalAvisoResult {
  blocking: false;
  severity: 'aviso';
  avisos: ClipAvisoFinding[];
  metrics: Partial<{
    audio_v2: AudioV2Metrics | null;
    still_pan: { full: StillPanMetrics | null; finalWindow: StillPanMetrics | null };
    ocr: OcrReport | null;
    motion_face: MotionFaceReport | null;
    frozen_people: FrozenPeopleReport | null;
    scene_type_people: SceneTypePeopleReport | null;
    edge_mirror: EdgeMirrorReport | null;
    dup_pair: DupPairMetricResult[] | null;
  }>;
  skipped: string[];
}

export const ALL_LOCAL_AVISO_CHECKS: LocalAvisoCheckName[] = [
  'audio_v2',
  'still_pan',
  'ocr',
  'motion_face',
  'frozen_people',
  'scene_type_people',
  'edge_mirror',
  'dup_pair',
];

export async function runLocalAvisoChecks(opts: RunLocalAvisoOptions): Promise<RunLocalAvisoResult> {
  const selected = new Set<LocalAvisoCheckName>(
    Array.isArray(opts.checks) && opts.checks.length ? opts.checks : ALL_LOCAL_AVISO_CHECKS
  );
  const avisos: ClipAvisoFinding[] = [];
  const metrics: RunLocalAvisoResult['metrics'] = {};
  const skipped: string[] = [];

  if (selected.has('audio_v2')) {
    const m = await measureAudioV2File(opts.ffmpegBin, opts.videoPath).catch(() => null);
    metrics.audio_v2 = m;
    if (m) avisos.push(...evaluateAudioV2Avisos(m));
    else skipped.push('audio_v2');
  }

  if (selected.has('edge_mirror')) {
    const m = await analyzeEdgeMirrorFile(opts.ffmpegBin, opts.videoPath).catch(() => null);
    metrics.edge_mirror = m;
    if (m && !m.error) avisos.push(...evaluateEdgeMirrorAvisos(m));
    else skipped.push('edge_mirror');
  }

  if (selected.has('still_pan')) {
    if (opts.isStaticBroll || opts.isArchivalPlate) {
      skipped.push('still_pan:static_broll');
    } else {
      const bin = await clipAuditProgram('still_pan_check');
      if (!bin) skipped.push('still_pan');
      else {
        const fullRaw = await runUtilityJson(bin, [opts.ffmpegBin, opts.videoPath], 45_000);
        const full = parseJsonSafe<StillPanMetrics>(fullRaw);
        const tailStart =
          opts.durationSec && opts.durationSec > 5.2 ? Math.max(0, opts.durationSec - 5.0) : full && full.n > 5 ? Math.max(0, full.n - 5) : 0;
        let finalWindow: StillPanMetrics | null = null;
        if (tailStart > 0) {
          const fwRaw = await runUtilityJson(
            bin,
            [opts.ffmpegBin, opts.videoPath, '--start-sec', String(tailStart), '--duration-sec', '5.0'],
            30_000
          );
          finalWindow = parseJsonSafe<StillPanMetrics>(fwRaw);
        }
        metrics.still_pan = { full, finalWindow };
        avisos.push(...evaluateStillPanAvisos(full, finalWindow, opts));
      }
    }
  }

  if (selected.has('ocr')) {
    const bin = await clipAuditProgram('ocr_check');
    if (!bin) skipped.push('ocr');
    else {
      const raw = await runUtilityJson(bin, ['--dump', '--ffmpeg', opts.ffmpegBin, opts.videoPath], 60_000);
      const rep = parseJsonSafe<OcrReport>(raw);
      metrics.ocr = rep;
      if (rep) avisos.push(...evaluateOcrAvisos(rep, opts));
      else skipped.push('ocr');
    }
  }

  if (selected.has('motion_face')) {
    const bin = await clipAuditProgram('motion_face_check');
    if (!bin) skipped.push('motion_face');
    else {
      const raw = await runUtilityJson(bin, [opts.ffmpegBin, opts.videoPath], 60_000);
      const rep = parseJsonSafe<MotionFaceReport>(raw);
      metrics.motion_face = rep;
      if (rep) avisos.push(...evaluateMotionFaceAvisos(rep));
      else skipped.push('motion_face');
    }
  }

  if (selected.has('frozen_people')) {
    if (opts.isStaticBroll || opts.isArchivalPlate) {
      skipped.push('frozen_people:static_broll');
    } else {
      const bin = await clipAuditProgram('vision_audit');
      if (!bin) skipped.push('frozen_people');
      else {
        const raw = await runUtilityJson(bin, [opts.ffmpegBin, opts.videoPath, '5', '640', '360'], 60_000);
        const rep = parseJsonSafe<FrozenPeopleReport>(raw);
        metrics.frozen_people = rep;
        if (rep) avisos.push(...evaluateFrozenPeopleAvisos(rep, opts));
        else skipped.push('frozen_people');
      }
    }
  }

  if (selected.has('scene_type_people')) {
    const bin = await clipAuditProgram('scene_type_people');
    if (!bin) skipped.push('scene_type_people');
    else {
      const args = opts.isTrailerOrDyk
        ? ['--timeline', opts.videoPath, '--ffmpeg', opts.ffmpegBin]
        : ['--clip', opts.videoPath, '--frames', '--ffmpeg', opts.ffmpegBin];
      const raw = await runUtilityJson(bin, args, 60_000);
      const rep = parseJsonSafe<SceneTypePeopleReport>(raw);
      metrics.scene_type_people = rep;
      if (rep) avisos.push(...evaluateSceneTypePeopleAvisos(rep, opts));
      else skipped.push('scene_type_people');
    }
  }

  if (selected.has('dup_pair')) {
    const list: DupClipRef[] = Array.isArray(opts.neighbors) ? [...opts.neighbors] : [];
    if (opts.clipNumber != null && !list.some((c) => c.clipNumber === opts.clipNumber)) {
      list.push({ clipNumber: opts.clipNumber, path: opts.videoPath });
    }
    const pairs = buildSlidingWindowPairs(list, 4, 2.0);
    if (!pairs.length) {
      skipped.push('dup_pair:no_neighbors');
    } else {
      const bin = await clipAuditProgram('dup_pair_check');
      if (!bin) skipped.push('dup_pair');
      else {
        const tmpFile = path.join(os.tmpdir(), `hm-dup-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
        try {
          fs.writeFileSync(
            tmpFile,
            JSON.stringify(
              pairs.map((p) => ({ label: p.label, pathA: p.pathA, timeA: p.timeA, pathB: p.pathB, timeB: p.timeB }))
            )
          );
          const raw = await runUtilityJson(bin, ['--batch', tmpFile, '--ffmpeg', opts.ffmpegBin], 60_000);
          const parsed = parseJsonSafe<DupPairMetricResult[]>(raw);
          const enriched = Array.isArray(parsed)
            ? parsed.map((r) => {
                const match = pairs.find((p) => p.label === r.label);
                return match ? { ...r, clipA: match.clipA, clipB: match.clipB } : r;
              })
            : null;
          metrics.dup_pair = enriched;
          if (enriched) avisos.push(...evaluateDupPairAvisos(enriched));
          else skipped.push('dup_pair');
        } finally {
          try {
            fs.rmSync(tmpFile, { force: true });
          } catch {}
        }
      }
    }
  }

  return { blocking: false, severity: 'aviso', avisos, metrics, skipped };
}
