/**
 * Phase P12.0 — Dormant Legacy Retirement Readiness Gate (100% read-only).
 *
 * Evaluates the mandatory 7-day (Stage A) and 14-day (Stage B) soak preconditions
 * before ANY legacy sync code, legacy PUT fallback, or dual-write mirror may be retired.
 *
 * This module NEVER deletes files, NEVER flips feature flags, and NEVER retires code
 * automatically. Every unknown, missing, unreadable, or future-skewed signal fails closed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clientOpsModeOf, echoMode, githubModeOf, type SyncFlags } from './flags';

export const P12_STAGE_A_SOAK_DAYS = 7;
export const P12_STAGE_B_SOAK_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface P12ReadinessInput {
  nowMs: number;
  storeOn: boolean;
  outcome: string;
  flags: SyncFlags | null;
  /** Optional flags for dormant phases P07–P10 (all default to false until explicitly activated). */
  p7Active?: boolean;
  p8Active?: boolean;
  p9Active?: boolean;
  p10Active?: boolean;
  /** Independent soak start timestamp (ms) for Stage A (when P03/P04/P06 prerequisites became active); null = not started. */
  stageASoakStartedAtMs: number | null;
  /** Independent soak start timestamp (ms) for Stage B (when P07–P10 ALSO became active); null = not started. */
  stageBSoakStartedAtMs: number | null;
  /** Timestamp (ms) of the last legacy full-doc PUT observed; null = none observed. */
  lastLegacyPutAtMs: number | null;
  /** Count of legacy full-doc PUTs observed in the active window (must be 0). */
  legacyPutCountInWindow: number;
  /** Count of non-empty conflict files inside the soak window (must be 0; <0 = unreadable). */
  recentConflictFilesStageA: number;
  recentConflictFilesStageB: number;
  /** Count of quarantined foreign files in doc-store/foreign (must be 0; <0 = unreadable). */
  foreignQuarantineCount: number;
}

export interface P12StageStatus {
  ready: boolean;
  soakDaysRequired: number;
  soakDaysElapsed: number;
  remainingDays: number;
  blockers: string[];
}

export interface P12ReadinessReport {
  dormant: true;
  evaluatedAt: string;
  overallReady: boolean;
  stageA: P12StageStatus;
  stageB: P12StageStatus;
}

/**
 * Counts files inside `<storeDir>/foreign`. Returns 0 when the directory does not exist,
 * and -1 (fail-closed sentinel) if reading the directory fails for any other reason.
 */
export function countForeignQuarantineFiles(storeDir: string): number {
  const dir = path.join(storeDir, 'foreign');
  try {
    const entries = fs.readdirSync(dir);
    return entries.filter((name) => !name.startsWith('.')).length;
  } catch (err: any) {
    if (err?.code === 'ENOENT') return 0;
    return -1;
  }
}

/**
 * Reads `<storeDir>/conflicts/*.jsonl` distinguishing missing directory (`[]`) from
 * read errors (`null`, fail-closed).
 */
export function readConflictFilesStrict(storeDir: string): Array<{ day: string; bytes: number }> | null {
  const dir = path.join(storeDir, 'conflicts');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    return null;
  }
  const out: Array<{ day: string; bytes: number }> = [];
  for (const n of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
    if (!m) continue;
    try {
      out.push({ day: m[1], bytes: fs.statSync(path.join(dir, n)).size });
    } catch {
      return null;
    }
  }
  return out;
}

/**
 * Counts non-empty conflict files (`bytes > 0`) whose `YYYY-MM-DD` date falls within
 * the trailing `windowDays` UTC days ending at `nowMs`. Passing `null` (unreadable) or
 * invalid window/clock returns `-1` (fail-closed). Any malformed day name is counted as a conflict.
 */
export function countRecentConflictFiles(
  conflictFiles: ReadonlyArray<{ day: string; bytes: number }> | null,
  nowMs: number,
  windowDays: number
): number {
  if (!conflictFiles || !Number.isFinite(nowMs) || nowMs <= 0 || !Number.isFinite(windowDays) || windowDays <= 0) {
    return -1;
  }
  const cutoffMs = nowMs - windowDays * MS_PER_DAY;
  let count = 0;
  for (const item of conflictFiles) {
    if (!item || typeof item.bytes !== 'number' || item.bytes <= 0) continue;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(item.day || ''));
    if (!m) {
      count += 1;
      continue;
    }
    const dayEndUtcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
    if (!Number.isFinite(dayEndUtcMs) || dayEndUtcMs >= cutoffMs) {
      count += 1;
    }
  }
  return count;
}

function roundDays(days: number): number {
  if (!Number.isFinite(days) || days < 0) return 0;
  return Math.round(days * 100) / 100;
}

function computeStageElapsedDays(
  stageLabel: string,
  soakStartedAtMs: number | null,
  lastLegacyPutAtMs: number | null,
  nowMs: number,
  nowValid: boolean,
  blockers: string[]
): number {
  let effectiveStartMs: number | null = null;
  if (soakStartedAtMs === null || !Number.isFinite(soakStartedAtMs) || soakStartedAtMs <= 0) {
    blockers.push(`La ventana de observación de ${stageLabel} todavía no tiene fecha de inicio registrada.`);
  } else if (nowValid && soakStartedAtMs > nowMs) {
    blockers.push(`La fecha de inicio de observación de ${stageLabel} está en el futuro.`);
  } else {
    effectiveStartMs = soakStartedAtMs;
  }

  if (lastLegacyPutAtMs !== null) {
    if (!Number.isFinite(lastLegacyPutAtMs) || lastLegacyPutAtMs <= 0) {
      blockers.push('Marca de tiempo inválida en el último PUT legado.');
      effectiveStartMs = null;
    } else if (nowValid && lastLegacyPutAtMs > nowMs) {
      blockers.push('La fecha del último PUT legado está en el futuro.');
      effectiveStartMs = null;
    } else if (effectiveStartMs !== null) {
      effectiveStartMs = Math.max(effectiveStartMs, lastLegacyPutAtMs);
    }
  }

  if (!nowValid || effectiveStartMs === null || nowMs < effectiveStartMs) {
    return 0;
  }
  return (nowMs - effectiveStartMs) / MS_PER_DAY;
}

export function evaluateP12Readiness(input: P12ReadinessInput): P12ReadinessReport {
  const nowValid = Number.isFinite(input.nowMs) && input.nowMs > 0;
  const evaluatedAt = nowValid ? new Date(input.nowMs).toISOString() : 'invalid-clock';

  const baseBlockers: string[] = [];
  if (!nowValid) {
    baseBlockers.push('Reloj de evaluación inválido.');
  }
  if (!input.storeOn || input.outcome !== 'on') {
    baseBlockers.push(`Almacén de documentales no está activo en modo 'on' (outcome=${String(input.outcome || 'unknown')}).`);
  }
  if (!input.flags || input.flags.docStore !== 'on') {
    baseBlockers.push("Bandera sync.docStore no está en 'on'.");
  }
  if (!input.flags || input.flags.storeWrites !== 'on') {
    baseBlockers.push("Las escrituras del almacén no están activas (sync.storeWrites !== 'on').");
  }
  if (clientOpsModeOf(input.flags) !== 'on') {
    baseBlockers.push("Fase P06 (sync.clientOps) no está en 'on'.");
  }
  if (githubModeOf(input.flags) !== 'canonical') {
    baseBlockers.push("Fase P04 (sync.githubMode) no está en 'canonical'.");
  }
  if (echoMode(input.flags, 'agentFullPut') !== 'enforce') {
    baseBlockers.push("Fase P03 (sync.agentFullPut) no está en 'enforce'.");
  }
  if (!Number.isFinite(input.legacyPutCountInWindow) || input.legacyPutCountInWindow !== 0) {
    baseBlockers.push(`Se registraron PUT completos legados en la ventana (${String(input.legacyPutCountInWindow)}).`);
  }
  if (!Number.isFinite(input.foreignQuarantineCount) || input.foreignQuarantineCount < 0) {
    baseBlockers.push('No se pudo leer la carpeta de cuarentena foreign/.');
  } else if (input.foreignQuarantineCount > 0) {
    baseBlockers.push(`Hay ${input.foreignQuarantineCount} archivo(s) en cuarentena foreign/.`);
  }

  // Stage A (7-day independent soak): deprecate legacy full-doc PUT fallback & legacy sync-public-docs writes.
  const stageABlockers = [...baseBlockers];
  const stageAElapsedRaw = computeStageElapsedDays(
    'Etapa A',
    input.stageASoakStartedAtMs,
    input.lastLegacyPutAtMs,
    input.nowMs,
    nowValid,
    stageABlockers
  );
  if (!Number.isFinite(input.recentConflictFilesStageA) || input.recentConflictFilesStageA < 0) {
    stageABlockers.push('No se pudieron verificar los archivos de conflictos en los últimos 7 días.');
  } else if (input.recentConflictFilesStageA > 0) {
    stageABlockers.push(`Hay ${input.recentConflictFilesStageA} día(s) con conflictos en los últimos 7 días.`);
  }
  const stageARemaining = roundDays(Math.max(0, P12_STAGE_A_SOAK_DAYS - stageAElapsedRaw));
  if (stageAElapsedRaw < P12_STAGE_A_SOAK_DAYS) {
    stageABlockers.push(
      `Faltan ${stageARemaining.toFixed(2)} día(s) de espera obligatoria de 7 días para Etapa A.`
    );
  }

  // Stage B (14-day independent soak AFTER P07–P10 are also active): retire dual-write mirrors & legacy merge code.
  const stageBBlockers = [...baseBlockers];
  if (!input.p7Active) stageBBlockers.push('Fase P07 (clips y listas por campos) sigue dormida.');
  if (!input.p8Active) stageBBlockers.push('Fase P08 (avisos en vivo 2 s) sigue dormida.');
  if (!input.p9Active) stageBBlockers.push('Fase P09 (registros duraderos de Gemini) sigue dormida.');
  if (!input.p10Active) stageBBlockers.push('Fase P10 (buzón desde iPhone) sigue dormida.');
  const stageBElapsedRaw = computeStageElapsedDays(
    'Etapa B',
    input.stageBSoakStartedAtMs,
    input.lastLegacyPutAtMs,
    input.nowMs,
    nowValid,
    stageBBlockers
  );
  if (!Number.isFinite(input.recentConflictFilesStageB) || input.recentConflictFilesStageB < 0) {
    stageBBlockers.push('No se pudieron verificar los archivos de conflictos en los últimos 14 días.');
  } else if (input.recentConflictFilesStageB > 0) {
    stageBBlockers.push(`Hay ${input.recentConflictFilesStageB} día(s) con conflictos en los últimos 14 días.`);
  }
  const stageBRemaining = roundDays(Math.max(0, P12_STAGE_B_SOAK_DAYS - stageBElapsedRaw));
  if (stageBElapsedRaw < P12_STAGE_B_SOAK_DAYS) {
    stageBBlockers.push(
      `Faltan ${stageBRemaining.toFixed(2)} día(s) de espera obligatoria de 14 días para Etapa B.`
    );
  }

  const stageA: P12StageStatus = {
    ready: stageABlockers.length === 0,
    soakDaysRequired: P12_STAGE_A_SOAK_DAYS,
    soakDaysElapsed: roundDays(stageAElapsedRaw),
    remainingDays: stageARemaining,
    blockers: stageABlockers,
  };
  const stageB: P12StageStatus = {
    ready: stageBBlockers.length === 0,
    soakDaysRequired: P12_STAGE_B_SOAK_DAYS,
    soakDaysElapsed: roundDays(stageBElapsedRaw),
    remainingDays: stageBRemaining,
    blockers: stageBBlockers,
  };

  return {
    dormant: true,
    evaluatedAt,
    overallReady: stageA.ready && stageB.ready,
    stageA,
    stageB,
  };
}
