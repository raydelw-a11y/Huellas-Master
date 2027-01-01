/**
 * Hoja 1 — Reparto automático de las 3 vías de video (Entrega 1, 0 créditos).
 *
 * Alcance estricto:
 * - 3 turnos independientes (`flow`, `vids`, `gemini`) con limpieza de huérfanos (sin `409` cruzado).
 * - Cambio automático de vía libre SOLO para clips SIN personas (`0 cr`).
 * - Clips CON personas: intentos 1–2 SIEMPRE en `vids` (esperan si ocupado); intento 3 pagado queda fuera de Entrega 1 y no altera historial.
 * - Flow solo en `Lower Priority` + `Deep Thinking` + confirmación explícita de `0` créditos visibles en pantalla + separación por modo (`images`/`I2V`/`F2V`) + `/chat/new` cargado.
 * - Vids siempre con documento nuevo (`freshDoc: true`) y texto corto (`<= MAX_VIDS_SHORT_PROMPT_CHARS`).
 * - Gemini web: 1 reintento único ante error genérico suelto; al 2.º fallo salta a otra vía libre `0 cr` (solo sin personas).
 * - Registro previo al envío (write-ahead journal) y emparejamiento exacto de descargas por `orderId` en `lane-downloads/<vía>/<taskKey>/`.
 * - Interruptor `~/Library/Application Support/HuellasMaster/reparto-vias-activo` (por defecto solo «Prueba») con drenado limpio al apagar.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type VideoLane = 'flow' | 'vids' | 'gemini';
export type FlowBatchMode = 'images' | 'I2V' | 'F2V';

export const DEFAULT_THREE_LANE_SWITCH_PATH = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'HuellasMaster',
  'reparto-vias-activo'
);
export const MAX_VIDS_SHORT_PROMPT_CHARS = 600;

const CAPTCHA_OR_LOGIN_RE =
  /\b(captcha|verify\s+you\s+are\s+human|verifica\s+que\s+eres\s+humano|comprueba\s+que\s+eres\s+humano|verificaci[oó]n\s+humana|no\s+soy\s+un\s+robot|i['’]?m\s+not\s+a\s+robot|recaptcha|turnstile|cloudflare\s+challenge|sign\s+in|log\s+in|iniciar\s+sesi[oó]n|inicio\s+de\s+sesi[oó]n|2fa|two[- ]factor|verificaci[oó]n\s+en\s+dos\s+pasos)\b/i;

const UNCERTAIN_OUTCOME_RE =
  /(no\s+termin[oó]\s+en|timeout|timed\s*out|sin\s+respuesta|econnreset|econnrefused|socket\s+hang\s+up|desconect|network\s+error|abort(?:ed|ado)?|fetch\s+failed|target\s+closed|session\s+closed|frame\s+was\s+detached|execution\s+context|crashed|descarg|download|blob|lectura\s+del\s+v[ií]deo|guardando)/i;

/** Allowlist of recognized definite generation rejections/errors where Google did not accept/generate the clip. */
const DEFINITE_ENGINE_FAILURE_RE =
  /(error\s+interno\s+de\s+(?:gemini|vids)|no\s+pudo\s+generar|couldn['’]?t\s+generate|unable\s+to\s+generate|generation\s+failed|failed\s+to\s+generate|invalid\s+prompt|prompt\s+inv[aá]lido|model\s+error|quota|cuota|agotada|exceeds\s+your\s+remaining\s+quota|you\s+have\s+\d+\s*s\s+left|l[ií]mite|rate\s*limit|too\s+many\s+requests|\b429\b)/i;

const VIDS_QUOTA_EXHAUSTED_RE =
  /(cuota\s+(?:mensual\s+|diaria\s+)?de\s+(?:google\s+)?vids\s+agotada|exceeds\s+your\s+remaining\s+quota|you\s+have\s+\d+\s*s\s+left|vids[^\n]{0,60}(?:quota|cuota)[^\n]{0,40}(?:exhausted|agotada|exceeded))/i;

/** Returns true ONLY for recognized Google Vids quota-exhaustion errors (never uncertain network/timeout or CAPTCHA/login). */
export function isVidsQuotaExhaustedError(errorText?: string): boolean {
  const txt = String(errorText || '').trim();
  if (!txt) return false;
  if (CAPTCHA_OR_LOGIN_RE.test(txt) || UNCERTAIN_OUTCOME_RE.test(txt)) return false;
  return VIDS_QUOTA_EXHAUSTED_RE.test(txt);
}

/** Next monthly Vids quota reset timestamp (1st of next month at 00:00 America/Los_Angeles ≈ 03:00 America/New_York; fallback +30d). */
function nextVidsMonthlyResetMs(nowMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(new Date(nowMs));
    const y = Number(parts.find((p) => p.type === 'year')?.value || new Date(nowMs).getUTCFullYear());
    const m = Number(parts.find((p) => p.type === 'month')?.value || new Date(nowMs).getUTCMonth() + 1);
    const nextYear = m === 12 ? y + 1 : y;
    const nextMonth = m === 12 ? 1 : m + 1;
    // Start from 08:00 UTC on the 1st of next month (~00:00 PST / 01:00 PDT) and nudge to exact 00:00 LA
    let candidate = Date.UTC(nextYear, nextMonth - 1, 1, 8, 0, 0, 0);
    const checkHour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour12: false,
        hour: '2-digit',
      })
        .formatToParts(new Date(candidate))
        .find((p) => p.type === 'hour')?.value || 0
    ) % 24;
    if (checkHour === 1) candidate -= 3600_000;
    else if (checkHour === 23) candidate += 3600_000;
    return Math.max(nowMs + 60_000, candidate + 60_000);
  } catch {
    return nowMs + 30 * 24 * 60 * 60 * 1000;
  }
}

export interface ThreeLaneSwitchState {
  enabled: boolean;
  allowedForDoc: boolean;
  scope: 'off' | 'prueba_only' | 'custom' | 'all';
}

function isPruebaDoc(docId: string, docTitle?: string): boolean {
  const id = String(docId || '').trim().toLowerCase();
  const title = String(docTitle || '').trim().toLowerCase();
  return id === 'prueba' || id.startsWith('prueba-') || id.startsWith('doc-prueba') || title === 'prueba';
}

/**
 * Reads `reparto-vias-activo`. Fails closed (`enabled: false`) when absent or unreadable.
 * Supported formats:
 * - plain text: `prueba` / `1` / `on` (defaults to `prueba_only` unless JSON specifies `allowedDocs` or `allowAll: true`)
 * - JSON: `{ "enabled": true, "allowedDocs": ["doc-..."] }` or `{ "enabled": true, "allowAll": true }`
 */
export function readThreeLaneSwitch(
  switchPath: string = DEFAULT_THREE_LANE_SWITCH_PATH,
  docId = '',
  docTitle = ''
): ThreeLaneSwitchState {
  try {
    if (!switchPath || !fs.existsSync(switchPath)) {
      return { enabled: false, allowedForDoc: false, scope: 'off' };
    }
    const raw = fs.readFileSync(switchPath, 'utf8').trim();
    if (!raw || /^(0|false|off|no)$/i.test(raw)) {
      return { enabled: false, allowedForDoc: false, scope: 'off' };
    }
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { enabled?: boolean; allowAll?: boolean; allowedDocs?: string[] };
      if (parsed.enabled === false) return { enabled: false, allowedForDoc: false, scope: 'off' };
      if (parsed.allowAll === true) return { enabled: true, allowedForDoc: true, scope: 'all' };
      if (Array.isArray(parsed.allowedDocs) && parsed.allowedDocs.length > 0) {
        const allowed = parsed.allowedDocs.includes(docId) || isPruebaDoc(docId, docTitle);
        return { enabled: true, allowedForDoc: allowed, scope: 'custom' };
      }
      return { enabled: true, allowedForDoc: isPruebaDoc(docId, docTitle), scope: 'prueba_only' };
    }
    return { enabled: true, allowedForDoc: isPruebaDoc(docId, docTitle), scope: 'prueba_only' };
  } catch {
    return { enabled: false, allowedForDoc: false, scope: 'off' };
  }
}

export interface LaneClaimOptions {
  isAlive?: () => boolean;
  ownerPid?: number;
}

export interface SingleLaneLock {
  lane: VideoLane;
  pruneOrphans: () => void;
  busyReason: () => string;
  activeOwner: () => string | null;
  acquire: (owner: string, opts?: LaneClaimOptions) => { ok: boolean; busyReason?: string; release?: () => void };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

export function createSingleLaneLock(
  lane: VideoLane,
  opts: { isPidAlive?: (pid: number) => boolean } = {}
): SingleLaneLock {
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  let current: { owner: string; isAlive?: () => boolean; ownerPid?: number } | null = null;

  const pruneOrphans = () => {
    if (!current) return;
    const deadCb = typeof current.isAlive === 'function' && current.isAlive() === false;
    const deadPid = Number(current.ownerPid) > 0 && !isPidAlive(Number(current.ownerPid));
    if (deadCb || deadPid) current = null;
  };

  const busyReason = (): string => {
    pruneOrphans();
    return current ? `vía ${lane} ocupada (${current.owner})` : '';
  };

  const activeOwner = (): string | null => {
    pruneOrphans();
    return current ? current.owner : null;
  };

  const acquire = (owner: string, claimOpts: LaneClaimOptions = {}) => {
    const busy = busyReason();
    if (busy) return { ok: false, busyReason: busy };
    const claim = { owner, isAlive: claimOpts.isAlive, ownerPid: claimOpts.ownerPid };
    current = claim;
    return {
      ok: true,
      release: () => {
        if (current === claim) current = null;
      },
    };
  };

  return { lane, pruneOrphans, busyReason, activeOwner, acquire };
}

export type ReferenceImageInput = string | { role?: string; hash: string };

export interface ClipRouteRequest {
  docId: string;
  docTitle?: string;
  clipNumber: number;
  sceneKey?: string;
  prompt: string;
  imagePrompt?: string;
  startFrameHash?: string;
  endFrameHash?: string;
  referenceHashes?: ReferenceImageInput[];
  isPeopleClip: boolean;
  peopleFailedAttempts?: number;
  flowPaidFailed?: boolean;
  preferredLanes?: VideoLane[];
  flowMode?: FlowBatchMode;
  activeFlowBatchMode?: FlowBatchMode | null;
  flowChatNewLoaded?: boolean;
  flowDeepThinkingOn?: boolean;
  flowLowerPriorityOn?: boolean;
  /** Must be strictly `0` before Flow may generate. Any other number, null, or undefined blocks generation. */
  flowVisibleCredits?: number | null;
  vidsFreshDoc?: boolean;
}

/** Deterministic SHA-256 fingerprint of a clip order preserving exact order and role of every image. */
export function computeOrderFingerprint(req: ClipRouteRequest): string {
  const refs = Array.isArray(req.referenceHashes)
    ? req.referenceHashes.map((item, idx) =>
        typeof item === 'string'
          ? { role: `ref_${idx}`, hash: String(item || '') }
          : { role: String(item?.role || `ref_${idx}`), hash: String(item?.hash || '') }
      )
    : [];
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        String(req.docId || ''),
        Math.max(0, Math.floor(Number(req.clipNumber) || 0)),
        String(req.sceneKey || ''),
        String(req.prompt || '').trim(),
        String(req.imagePrompt || '').trim(),
        String(req.startFrameHash || ''),
        String(req.endFrameHash || ''),
        refs,
      ])
    )
    .digest('hex')
    .slice(0, 24);
}

export type ClipLaneRoutingDecision =
  | { action: 'dispatch'; lane: VideoLane }
  | { action: 'wait'; lane: VideoLane; reason: string }
  | { action: 'out_of_scope_paid'; reason: string }
  | { action: 'no_free_lane'; reason: string };

/**
 * Pure routing policy for Entrega 1 (0 cr):
 * - People clips: attempts 1–2 ALWAYS Vids (never reroute); attempt 3 paid Flow Omni is out of scope;
 *   attempt 4+ or prior paid failure stays on Vids (0 cr).
 * - Non-people clips: picks first free lane in preference order (flow Lower Priority <-> vids <-> gemini).
 */
export function chooseLaneForClip(
  req: ClipRouteRequest,
  isLaneBusy: (lane: VideoLane) => boolean,
  excludedLanes: Set<VideoLane> = new Set(),
  opts: { vidsQuotaExhausted?: boolean } = {}
): ClipLaneRoutingDecision {
  const vidsQuotaExhausted = opts.vidsQuotaExhausted === true;
  if (req.isPeopleClip) {
    const failed = Math.max(0, Math.floor(Number(req.peopleFailedAttempts) || 0));
    if (failed === 2 && !req.flowPaidFailed) {
      return {
        action: 'out_of_scope_paid',
        reason: 'Intento 3 de clip con personas (Flow pagado) queda fuera de Entrega 1 gratuita; historial intacto.',
      };
    }
    if (vidsQuotaExhausted) {
      return {
        action: 'wait',
        lane: 'vids',
        reason:
          'Cuota de Google Vids agotada en clip con personas: se detiene el envío a Vids sin cambiar la regla de intentos con personas.',
      };
    }
    if (isLaneBusy('vids')) {
      return { action: 'wait', lane: 'vids', reason: 'Clip con personas: espera a que quede libre Google Vids (no salta a otra vía).' };
    }
    return { action: 'dispatch', lane: 'vids' };
  }

  const baseOrder: VideoLane[] =
    req.preferredLanes && req.preferredLanes.length ? [...req.preferredLanes] : ['flow', 'vids', 'gemini'];
  let order = baseOrder;
  if (vidsQuotaExhausted) {
    const withoutVids = baseOrder.filter((l) => l !== 'vids');
    // When Vids quota is exhausted on a non-people clip, prioritize Flow Lower Priority (0 cr) first.
    order = withoutVids.includes('flow')
      ? (['flow', ...withoutVids.filter((l) => l !== 'flow')] as VideoLane[])
      : withoutVids;
  }
  for (const lane of order) {
    if (excludedLanes.has(lane)) continue;
    if (!isLaneBusy(lane)) return { action: 'dispatch', lane };
  }
  return {
    action: 'no_free_lane',
    reason: vidsQuotaExhausted
      ? 'Cuota de Google Vids agotada y sin vía gratuita alternativa libre (Flow Lower Priority 0 cr / Gemini).'
      : 'Las 3 vías de video están ocupadas o descartadas para este clip.',
  };
}

export interface LanePreSendValidation {
  ok: boolean;
  needsHelp?: boolean;
  reason?: string;
}

export function validateLanePreSend(
  lane: VideoLane,
  req: ClipRouteRequest,
  maxVidsShortPromptChars = MAX_VIDS_SHORT_PROMPT_CHARS
): LanePreSendValidation {
  if (lane === 'flow') {
    if (req.flowDeepThinkingOn !== true) {
      return { ok: false, needsHelp: true, reason: 'Flow requiere Deep Thinking encendido (confirmado explícitamente) antes de generar.' };
    }
    if (req.flowLowerPriorityOn !== true) {
      return { ok: false, needsHelp: true, reason: 'Flow en Entrega 1 solo puede usar Lower Priority (0 cr, confirmado explícitamente).' };
    }
    if (req.flowChatNewLoaded !== true) {
      return { ok: false, needsHelp: true, reason: 'Flow /chat/new no está confirmado como cargado; se detiene antes de generar.' };
    }
    if (req.activeFlowBatchMode && req.flowMode && req.activeFlowBatchMode !== req.flowMode) {
      return {
        ok: false,
        needsHelp: true,
        reason: `No se pueden mezclar modos en el mismo lote de Flow (${req.activeFlowBatchMode} vs ${req.flowMode}).`,
      };
    }
    if (req.flowVisibleCredits !== 0) {
      return {
        ok: false,
        needsHelp: true,
        reason: `Flow no muestra explícitamente 0 créditos en pantalla (leído: ${String(req.flowVisibleCredits ?? 'desconocido')}); no se pulsa generar.`,
      };
    }
  }
  if (lane === 'vids') {
    if (req.vidsFreshDoc !== true) {
      return { ok: false, needsHelp: true, reason: 'Vids requiere documento nuevo confirmado por clip (freshDoc: true).' };
    }
    const len = String(req.prompt || '').trim().length;
    if (len > maxVidsShortPromptChars) {
      return {
        ok: false,
        needsHelp: true,
        reason: `Prompt demasiado largo para documento nuevo de Vids (${len} > ${maxVidsShortPromptChars} caracteres); se frena para acortarlo.`,
      };
    }
  }
  return { ok: true };
}

export interface WriteAheadJournalEntry {
  orderId: string;
  docId: string;
  clipNumber: number;
  orderFingerprint: string;
  lane: VideoLane;
  status: 'sent' | 'downloaded_pending_save' | 'completed' | 'failed' | 'cancelled' | 'superseded';
  sentAt: number;
  resolvedAt?: number;
  downloadDir: string;
  pairedFile?: string;
  pairedSha256?: string;
  error?: string;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, filePath);
}

function safeToken(v: string): string {
  return String(v || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'item';
}

export function buildIsolatedDownloadDir(baseDir: string, lane: VideoLane, docId: string, clipNumber: number, orderId: string): string {
  const safeClip = Math.max(0, Math.floor(Number(clipNumber) || 0));
  const taskKey = `${safeToken(docId)}_clip${safeClip}_${safeToken(orderId)}`;
  return path.join(baseDir, 'lane-downloads', lane, taskKey);
}

export function recordOrderBeforeSend(journalDir: string, entry: WriteAheadJournalEntry): string {
  const filePath = path.join(journalDir, `${safeToken(entry.orderId)}.json`);
  writeJsonAtomic(filePath, entry);
  return filePath;
}

export function readJournalEntry(journalDir: string, orderId: string): WriteAheadJournalEntry | null {
  try {
    const p = path.join(journalDir, `${safeToken(orderId)}.json`);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8')) as WriteAheadJournalEntry;
  } catch {
    return null;
  }
}

export function findInFlightOrder(journalDir: string, docId: string, clipNumber: number): WriteAheadJournalEntry | null {
  try {
    if (!fs.existsSync(journalDir)) return null;
    const files = fs.readdirSync(journalDir).filter((f) => f.endsWith('.json'));
    let sentMatch: WriteAheadJournalEntry | null = null;
    for (const f of files) {
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(journalDir, f), 'utf8')) as WriteAheadJournalEntry;
        if (entry.docId !== docId || entry.clipNumber !== clipNumber) continue;
        if (entry.status === 'downloaded_pending_save') return entry;
        if (entry.status === 'sent' && !sentMatch) sentMatch = entry;
      } catch {}
    }
    return sentMatch;
  } catch {
    return null;
  }
}

export function markOrderResolved(
  journalDir: string,
  orderId: string,
  update: {
    status: 'downloaded_pending_save' | 'completed' | 'failed' | 'cancelled' | 'superseded';
    pairedFile?: string;
    pairedSha256?: string;
    error?: string;
  }
): WriteAheadJournalEntry | null {
  const existing = readJournalEntry(journalDir, orderId);
  if (!existing) return null;
  const next: WriteAheadJournalEntry = {
    ...existing,
    ...update,
    resolvedAt: Date.now(),
  };
  recordOrderBeforeSend(journalDir, next);
  return next;
}

export interface IncomingDownloadPayload {
  orderId: string;
  fileName: string;
  bytes: Buffer;
}

export interface PairedDownloadResult {
  ok: boolean;
  needsHelp?: boolean;
  ignoredLate?: boolean;
  savedPath?: string;
  sha256?: string;
  reason?: string;
}

/**
 * Matches a downloaded video strictly to its `orderId` write-ahead entry and writes it into the order's
 * isolated `lane-downloads/<lane>/<taskKey>/` folder. Never guesses by filename or mtime.
 */
export function pairDownloadToOrder(
  journalDir: string,
  payload: IncomingDownloadPayload
): PairedDownloadResult {
  const orderId = String(payload?.orderId || '').trim();
  if (!orderId) {
    return { ok: false, needsHelp: true, reason: 'Descarga sin orderId: no se puede casar con certeza con su pedido.' };
  }
  const entry = readJournalEntry(journalDir, orderId);
  if (!entry) {
    return { ok: false, needsHelp: true, reason: `No existe pedido registrado para orderId=${orderId}.` };
  }
  if (entry.status !== 'sent') {
    return {
      ok: false,
      ignoredLate: true,
      reason: `Respuesta tardía ignorada para orderId=${orderId} (estado actual: ${entry.status}).`,
    };
  }
  if (!payload.bytes || payload.bytes.length === 0) {
    return { ok: false, needsHelp: true, reason: `Archivo descargado vacío para orderId=${orderId}.` };
  }
  const sha256 = crypto.createHash('sha256').update(payload.bytes).digest('hex');
  const cleanName = path.basename(String(payload.fileName || 'clip.mp4').replace(/[^a-zA-Z0-9._-]/g, '_')) || 'clip.mp4';
  fs.mkdirSync(entry.downloadDir, { recursive: true });
  const savedPath = path.join(entry.downloadDir, cleanName);
  const tmp = `${savedPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, payload.bytes);
  fs.renameSync(tmp, savedPath);
  markOrderResolved(journalDir, orderId, { status: 'downloaded_pending_save', pairedFile: savedPath, pairedSha256: sha256 });
  return { ok: true, savedPath, sha256 };
}

export interface LaneExecOutcome {
  ok: boolean;
  fileName?: string;
  bytes?: Buffer;
  error?: string;
  /** True ONLY when Google explicitly confirmed the generation failed (safe to retry/failover). Disconnects/timeouts stay uncertain. */
  definiteFailure?: boolean;
  uncertain?: boolean;
  rateLimited?: boolean;
  captchaOrLogin?: boolean;
}

export type LaneExecutorFn = (
  lane: VideoLane,
  req: ClipRouteRequest,
  orderId: string,
  downloadDir: string
) => Promise<LaneExecOutcome>;

export interface ThreeLaneDispatcherOptions {
  baseDir: string;
  switchPath?: string;
  maxVidsShortPromptChars?: number;
  isPidAlive?: (pid: number) => boolean;
  /** Optional external signal (e.g. ShortLaneQueue.isVidsQuotaExhausted) sharing Vids quota-exhausted state. */
  isVidsQuotaExhausted?: () => boolean;
  /** Optional callback to propagate Vids quota exhaustion bidirectionally (e.g. into ShortLaneQueue persistent state). */
  onVidsQuotaExhausted?: (reason: string, untilMs: number) => void;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
  /** Optional fixed cooldown duration (ms) when Vids quota exhaustion is detected; defaults to next 1st-of-month 00:00 PT reset. */
  vidsQuotaCooldownMs?: number;
}

export interface DispatchClipResult {
  ok: boolean;
  lane?: VideoLane;
  orderId?: string;
  savedPath?: string;
  sha256?: string;
  draining?: boolean;
  needsHelp?: boolean;
  uncertain?: boolean;
  captchaOrLogin?: boolean;
  waiting?: boolean;
  outOfScopePaid?: boolean;
  vidsQuotaExhausted?: boolean;
  inFlightRecovered?: boolean;
  savePendingRecovered?: boolean;
  retriesUsed?: number;
  reason?: string;
}

export function createThreeLaneDispatcher(opts: ThreeLaneDispatcherOptions) {
  const switchPath = opts.switchPath ?? DEFAULT_THREE_LANE_SWITCH_PATH;
  const journalDir = path.join(opts.baseDir, 'lane-journal');
  const vidsQuotaFile = path.join(opts.baseDir, 'lane-vids-quota.json');
  const maxVidsChars = opts.maxVidsShortPromptChars ?? MAX_VIDS_SHORT_PROMPT_CHARS;
  const nowFn = opts.now ?? (() => Date.now());

  let vidsQuotaPausedUntilMs = 0;
  let vidsQuotaReason: string | null = null;

  // Restore persisted Vids quota exhaustion across restarts (Skeptic #2)
  try {
    if (fs.existsSync(vidsQuotaFile)) {
      const parsed = JSON.parse(fs.readFileSync(vidsQuotaFile, 'utf8')) as { untilMs?: number; reason?: string };
      const until = Number(parsed?.untilMs) || 0;
      if (until > nowFn()) {
        vidsQuotaPausedUntilMs = until;
        vidsQuotaReason = String(parsed?.reason || 'Cuota mensual de Google Vids agotada').slice(0, 200);
      } else {
        try {
          fs.unlinkSync(vidsQuotaFile);
        } catch {}
      }
    }
  } catch {}

  const persistVidsQuotaState = (): void => {
    try {
      if (vidsQuotaPausedUntilMs > nowFn()) {
        writeJsonAtomic(vidsQuotaFile, {
          untilMs: vidsQuotaPausedUntilMs,
          reason: vidsQuotaReason || 'Cuota mensual de Google Vids agotada',
          updatedAt: nowFn(),
        });
      } else if (fs.existsSync(vidsQuotaFile)) {
        fs.unlinkSync(vidsQuotaFile);
      }
    } catch {}
  };

  const isVidsQuotaExhausted = (): boolean => {
    const nowMs = nowFn();
    if (vidsQuotaPausedUntilMs > 0 && nowMs >= vidsQuotaPausedUntilMs) {
      vidsQuotaPausedUntilMs = 0;
      vidsQuotaReason = null;
      persistVidsQuotaState();
    }
    if (vidsQuotaPausedUntilMs > nowMs) return true;
    try {
      return opts.isVidsQuotaExhausted?.() === true;
    } catch {
      return false;
    }
  };

  const markVidsQuotaExhausted = (reason: string, untilMs?: number): void => {
    const nowMs = nowFn();
    const targetUntil =
      typeof untilMs === 'number' && Number.isFinite(untilMs) && untilMs > nowMs
        ? untilMs
        : typeof opts.vidsQuotaCooldownMs === 'number' && opts.vidsQuotaCooldownMs > 0
          ? nowMs + opts.vidsQuotaCooldownMs
          : nextVidsMonthlyResetMs(nowMs);
    vidsQuotaPausedUntilMs = Math.max(vidsQuotaPausedUntilMs, targetUntil);
    vidsQuotaReason = String(reason || 'Cuota mensual de Google Vids agotada').slice(0, 200);
    persistVidsQuotaState();
    try {
      opts.onVidsQuotaExhausted?.(vidsQuotaReason, vidsQuotaPausedUntilMs);
    } catch {}
  };

  const clearVidsQuotaExhausted = (): void => {
    vidsQuotaPausedUntilMs = 0;
    vidsQuotaReason = null;
    persistVidsQuotaState();
  };

  const lanes: Record<VideoLane, SingleLaneLock> = {
    flow: createSingleLaneLock('flow', { isPidAlive: opts.isPidAlive }),
    vids: createSingleLaneLock('vids', { isPidAlive: opts.isPidAlive }),
    gemini: createSingleLaneLock('gemini', { isPidAlive: opts.isPidAlive }),
  };

  // Per-docId serialized write lock (prevents CAS races when two lanes save two clips of the same docId at once).
  const docWriteTails = new Map<string, Promise<void>>();
  const withDocWriteLock = <T>(docId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = docWriteTails.get(docId) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => {
        if (docWriteTails.get(docId) === tail) docWriteTails.delete(docId);
      },
      () => {
        if (docWriteTails.get(docId) === tail) docWriteTails.delete(docId);
      }
    );
    docWriteTails.set(docId, tail);
    return run;
  };

  const activeOrders = new Set<string>();
  const activeCount = () => activeOrders.size;

  const isDraining = (): boolean => {
    const sw = readThreeLaneSwitch(switchPath);
    return !sw.enabled && activeOrders.size > 0;
  };

  let liveRecoveredCount = 0;
  let liveFailoverCount = 0;
  let lastLiveFailover: {
    at: number;
    docId: string;
    clipNumber: number;
    from: VideoLane;
    to: VideoLane;
    reason: string;
  } | null = null;

  const countInFlightJournalEntries = (): number => {
    try {
      if (!fs.existsSync(journalDir)) return 0;
      let count = 0;
      for (const f of fs.readdirSync(journalDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(journalDir, f), 'utf8')) as WriteAheadJournalEntry;
          if (parsed && (parsed.status === 'sent' || parsed.status === 'downloaded_pending_save')) count += 1;
        } catch {}
      }
      return count;
    } catch {
      return 0;
    }
  };

  const liveTelemetry = () => ({
    inFlightJournalCount: countInFlightJournalEntries(),
    recoveredCount: liveRecoveredCount,
    failoverCount: liveFailoverCount,
    lastFailover: lastLiveFailover,
  });

  const status = () => {
    const sw = readThreeLaneSwitch(switchPath);
    const vidsQuotaNow = isVidsQuotaExhausted();
    const nowMs = nowFn();
    return {
      switchPath,
      enabled: sw.enabled,
      scope: sw.scope,
      draining: !sw.enabled && activeOrders.size > 0,
      activeOrders: activeOrders.size,
      vidsQuotaExhausted: vidsQuotaNow,
      vidsQuotaUntilMs: vidsQuotaPausedUntilMs > nowMs ? vidsQuotaPausedUntilMs : null,
      vidsQuotaReason: vidsQuotaPausedUntilMs > nowMs ? vidsQuotaReason : null,
      lanes: {
        flow: lanes.flow.activeOwner(),
        vids: lanes.vids.activeOwner(),
        gemini: lanes.gemini.activeOwner(),
      },
      liveBridge: liveTelemetry(),
    };
  };

  const isCaptchaOrLogin = (out: LaneExecOutcome): boolean =>
    Boolean(out.captchaOrLogin || (out.error && CAPTCHA_OR_LOGIN_RE.test(out.error)));

  /**
   * Serializes documentary save + journal `completed` transition inside `withDocWriteLock`,
   * re-checking the journal entry inside the lock so two concurrent callers can never save twice.
   */
  const savePairedOrderLocked = async (
    docId: string,
    orderId: string,
    clipNumber: number,
    lane: VideoLane,
    savedPath: string,
    sha256: string,
    onSaveClip?: (info: { docId: string; clipNumber: number; lane: VideoLane; savedPath: string; sha256: string }) => Promise<void>
  ): Promise<{ saved: boolean; alreadyCompleted: boolean }> => {
    return withDocWriteLock(docId, async () => {
      const latest = readJournalEntry(journalDir, orderId);
      if (!latest || latest.status === 'completed') {
        return { saved: false, alreadyCompleted: true };
      }
      if (latest.status !== 'downloaded_pending_save') {
        return { saved: false, alreadyCompleted: false };
      }
      if (onSaveClip) {
        await onSaveClip({ docId, clipNumber, lane, savedPath, sha256 });
      }
      markOrderResolved(journalDir, orderId, {
        status: 'completed',
        pairedFile: savedPath,
        pairedSha256: sha256,
      });
      return { saved: true, alreadyCompleted: false };
    });
  };

  /**
   * Dispatches one clip across the 3 free lanes following every Entrega 1 invariant.
   */
  const dispatchClip = async (
    req: ClipRouteRequest,
    executeOnLane: LaneExecutorFn,
    optsCall: {
      onSaveClip?: (info: { docId: string; clipNumber: number; lane: VideoLane; savedPath: string; sha256: string }) => Promise<void>;
      checkExistingInFlight?: (entry: WriteAheadJournalEntry) => Promise<{ delivered: boolean; fileName?: string; bytes?: Buffer }>;
    } = {}
  ): Promise<DispatchClipResult> => {
    const sw = readThreeLaneSwitch(switchPath, req.docId, req.docTitle);
    if (!sw.enabled) {
      return {
        ok: false,
        draining: activeOrders.size > 0,
        reason:
          activeOrders.size > 0
            ? 'Interruptor apagado: drenando los pedidos activos antes de volver al modo de uno en uno.'
            : 'Reparto de 3 vías apagado (reparto-vias-activo inactivo).',
      };
    }
    if (!sw.allowedForDoc) {
      return {
        ok: false,
        reason: 'Reparto de 3 vías activo solo para «Prueba» (documental fuera del alcance del interruptor).',
      };
    }

    const orderFingerprint = computeOrderFingerprint(req);

    // Write-ahead recovery check BEFORE re-sending or reassigning (Skeptic #2 & #3)
    const existingInFlight = findInFlightOrder(journalDir, req.docId, req.clipNumber);
    if (existingInFlight) {
      if (existingInFlight.orderFingerprint !== orderFingerprint) {
        // Scene, prompt, or reference images changed -> NEVER recover the old clip's video (Skeptic #3)
        markOrderResolved(journalDir, existingInFlight.orderId, {
          status: 'superseded',
          error: 'La escena, el prompt o las referencias cambiaron; no se recupera el video anterior.',
        });
      } else if (existingInFlight.status === 'downloaded_pending_save') {
        // Already downloaded & paired, only documentary save failed previously (Skeptic #2 + R2 #3)
        const fileOk =
          Boolean(existingInFlight.pairedFile && fs.existsSync(existingInFlight.pairedFile)) &&
          crypto.createHash('sha256').update(fs.readFileSync(existingInFlight.pairedFile!)).digest('hex') === existingInFlight.pairedSha256;
        if (fileOk && existingInFlight.pairedFile && existingInFlight.pairedSha256) {
          await savePairedOrderLocked(
            req.docId,
            existingInFlight.orderId,
            req.clipNumber,
            existingInFlight.lane,
            existingInFlight.pairedFile,
            existingInFlight.pairedSha256,
            optsCall.onSaveClip
          );
          return {
            ok: true,
            lane: existingInFlight.lane,
            orderId: existingInFlight.orderId,
            savedPath: existingInFlight.pairedFile,
            sha256: existingInFlight.pairedSha256,
            savePendingRecovered: true,
          };
        }
        return {
          ok: false,
          needsHelp: true,
          orderId: existingInFlight.orderId,
          lane: existingInFlight.lane,
          reason: `Descarga pendiente de guardar (${existingInFlight.orderId}) dañada o ausente en disco; requiere revisión.`,
        };
      } else {
        // status === 'sent' with matching fingerprint
        if (optsCall.checkExistingInFlight) {
          const probe = await optsCall.checkExistingInFlight(existingInFlight);
          if (probe.delivered && probe.bytes && probe.bytes.length > 0) {
            const paired = pairDownloadToOrder(journalDir, {
              orderId: existingInFlight.orderId,
              fileName: probe.fileName || `clip_${req.clipNumber}.mp4`,
              bytes: probe.bytes,
            });
            if (paired.ok && paired.savedPath && paired.sha256) {
              await savePairedOrderLocked(
                req.docId,
                existingInFlight.orderId,
                req.clipNumber,
                existingInFlight.lane,
                paired.savedPath,
                paired.sha256,
                optsCall.onSaveClip
              );
              return {
                ok: true,
                lane: existingInFlight.lane,
                orderId: existingInFlight.orderId,
                savedPath: paired.savedPath,
                sha256: paired.sha256,
                inFlightRecovered: true,
              };
            }
          }
        }
        return {
          ok: false,
          needsHelp: true,
          orderId: existingInFlight.orderId,
          lane: existingInFlight.lane,
          reason: `Ya existe un pedido en vuelo registrado (${existingInFlight.orderId} en ${existingInFlight.lane}) para ${req.docId}#${req.clipNumber}; no se duplica hasta comprobar su estado.`,
        };
      }
    }

    const excluded = new Set<VideoLane>();
    let geminiRetries = 0;

    for (let hop = 0; hop < 4; hop++) {
      const vidsQuotaNow = isVidsQuotaExhausted();
      const route = chooseLaneForClip(req, (l) => Boolean(lanes[l].busyReason()), excluded, {
        vidsQuotaExhausted: vidsQuotaNow,
      });
      if (route.action === 'out_of_scope_paid') {
        return { ok: false, outOfScopePaid: true, reason: route.reason };
      }
      if (route.action === 'wait') {
        return {
          ok: false,
          waiting: true,
          lane: route.lane,
          ...(vidsQuotaNow && route.lane === 'vids' ? { vidsQuotaExhausted: true } : {}),
          reason: route.reason,
        };
      }
      if (route.action === 'no_free_lane') {
        return {
          ok: false,
          needsHelp: hop > 0 || vidsQuotaNow,
          ...(vidsQuotaNow ? { vidsQuotaExhausted: true } : {}),
          reason: route.reason,
        };
      }

      const lane = route.lane;
      const pre = validateLanePreSend(lane, req, maxVidsChars);
      if (!pre.ok) {
        return { ok: false, lane, needsHelp: pre.needsHelp, reason: pre.reason };
      }

      const claim = lanes[lane].acquire(`${req.docId}#${req.clipNumber}`);
      if (!claim.ok || !claim.release) {
        excluded.add(lane);
        continue;
      }

      const orderId = `ord-${lane}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const downloadDir = buildIsolatedDownloadDir(opts.baseDir, lane, req.docId, req.clipNumber, orderId);

      // Skeptic #4: both write-ahead journal and activeOrders live INSIDE try/finally that ALWAYS releases claim & activeOrders.
      let claimReleased = false;
      const releaseClaimOnce = () => {
        if (claimReleased) return;
        claimReleased = true;
        claim.release!();
      };
      activeOrders.add(orderId);
      try {
        recordOrderBeforeSend(journalDir, {
          orderId,
          docId: req.docId,
          clipNumber: req.clipNumber,
          orderFingerprint,
          lane,
          status: 'sent',
          sentAt: Date.now(),
          downloadDir,
        });

        let out: LaneExecOutcome;
        let threw = false;
        try {
          out = await executeOnLane(lane, req, orderId, downloadDir);
        } catch (err: any) {
          threw = true;
          out = { ok: false, uncertain: true, error: String(err?.message || err) };
        } finally {
          releaseClaimOnce();
        }

        if (isCaptchaOrLogin(out)) {
          // Skeptic R2 #2: without explicit definiteFailure, keep journal in 'sent' so resume never duplicates a generation accepted before sign-in/CAPTCHA.
          const confirmedNoSend = out.definiteFailure === true && !threw && out.uncertain !== true;
          if (confirmedNoSend) {
            markOrderResolved(journalDir, orderId, { status: 'failed', error: out.error || 'CAPTCHA/login' });
          }
          return {
            ok: false,
            lane,
            orderId,
            needsHelp: true,
            captchaOrLogin: true,
            uncertain: !confirmedNoSend,
            reason: confirmedNoSend
              ? `CAPTCHA o inicio de sesión detectado en ${lane}: se frena limpio para intervención del dueño.`
              : `CAPTCHA o inicio de sesión detectado en ${lane} sin confirmación definitiva de fallo: el pedido queda pendiente para comprobar antes de repetir.`,
          };
        }

        if (out.ok && out.bytes && out.bytes.length > 0) {
          const paired = pairDownloadToOrder(journalDir, {
            orderId,
            fileName: out.fileName || `clip_${req.clipNumber}.mp4`,
            bytes: out.bytes,
          });
          if (!paired.ok || !paired.savedPath || !paired.sha256) {
            markOrderResolved(journalDir, orderId, { status: 'failed', error: paired.reason || 'pair_failed' });
            return { ok: false, lane, orderId, needsHelp: true, reason: paired.reason };
          }
          // Skeptic #2 + R2 #3: re-check status inside docWriteLock and mark 'completed' BEFORE releasing lock!
          await savePairedOrderLocked(
            req.docId,
            orderId,
            req.clipNumber,
            lane,
            paired.savedPath,
            paired.sha256,
            optsCall.onSaveClip
          );
          return {
            ok: true,
            lane,
            orderId,
            savedPath: paired.savedPath,
            sha256: paired.sha256,
            retriesUsed: geminiRetries,
          };
        }

        // Skeptic #1: uncertain outcome (disconnect / thrown exception / no definite failure proof) NEVER marks failed or resends blindly!
        const vidsQuotaHit =
          lane === 'vids' && !threw && out.uncertain !== true && isVidsQuotaExhaustedError(out.error);
        const isUncertain =
          threw || out.uncertain === true || (!out.definiteFailure && !out.rateLimited && !vidsQuotaHit);
        if (isUncertain) {
          return {
            ok: false,
            lane,
            orderId,
            uncertain: true,
            needsHelp: true,
            reason: `Resultado incierto en ${lane} (${out.error || 'sin confirmación de fallo'}): el pedido queda pendiente para comprobar si Google lo entregó antes de repetir.`,
          };
        }

        markOrderResolved(journalDir, orderId, { status: 'failed', error: out.error || 'lane_failed' });

        if (vidsQuotaHit) {
          markVidsQuotaExhausted(out.error || 'Cuota de Google Vids agotada');
        }

        // People clips NEVER fail over to another lane in Entrega 1 (people-clip attempt rule unchanged)
        if (req.isPeopleClip) {
          return {
            ok: false,
            lane,
            orderId,
            needsHelp: true,
            ...(vidsQuotaHit ? { vidsQuotaExhausted: true } : {}),
            reason: out.error || 'Falló la vía Vids en clip con personas.',
          };
        }

        // Gemini definite generic error: 1 unique retry before jumping to another free 0 cr lane
        if (lane === 'gemini' && !out.rateLimited && geminiRetries < 1) {
          geminiRetries += 1;
          if (!readThreeLaneSwitch(switchPath, req.docId, req.docTitle).enabled) {
            return { ok: false, lane, orderId, draining: true, reason: 'Interruptor apagado antes del reintento de Gemini.' };
          }
          continue;
        }

        // 2nd Gemini failure, rate limit, or definite failure on flow/vids -> exclude lane and try another free 0 cr lane
        excluded.add(lane);
        if (!readThreeLaneSwitch(switchPath, req.docId, req.docTitle).enabled) {
          return { ok: false, lane, orderId, draining: true, reason: 'Interruptor apagado durante el cambio de vía.' };
        }
      } finally {
        releaseClaimOnce();
        activeOrders.delete(orderId);
      }
    }

    return { ok: false, needsHelp: true, reason: 'El clip falló sin vía gratuita alternativa disponible.' };
  };

  /**
   * Entrega B — Live production bridge wired into `server/geminiProduction.ts`.
   * Provides write-ahead journal recovery (`downloaded_pending_save` / `sent` guard)
   * and automatic free-lane failover (`0 cr`, non-people clips only) under `reparto-vias-activo`.
   */
  const liveBridge = {
    isEnabledForDoc: (docId: string, docTitle = ''): boolean =>
      readThreeLaneSwitch(switchPath, docId, docTitle).allowedForDoc,

    isVidsQuotaExhausted,
    markVidsQuotaExhausted,
    clearVidsQuotaExhausted,

    /** Read-only check: true ONLY when a matching downloaded_pending_save MP4 already exists on disk for this clip. */
    hasRecoverableSavedOrder: (input: {
      docId: string;
      docTitle?: string;
      clipNumber: number;
      prompt: string;
      imagePrompt?: string;
      startFrameHash?: string;
      referenceHashes?: ReferenceImageInput[];
      isPeopleClip: boolean;
    }): boolean => {
      const existing = findInFlightOrder(journalDir, input.docId, input.clipNumber);
      if (!existing || existing.status !== 'downloaded_pending_save') return false;
      const fp = computeOrderFingerprint({
        docId: input.docId,
        docTitle: input.docTitle,
        clipNumber: input.clipNumber,
        prompt: input.prompt,
        imagePrompt: input.imagePrompt,
        startFrameHash: input.startFrameHash,
        referenceHashes: input.referenceHashes,
        isPeopleClip: input.isPeopleClip,
      });
      if (existing.orderFingerprint !== fp) return false;
      try {
        return (
          Boolean(existing.pairedFile && fs.existsSync(existing.pairedFile)) &&
          crypto.createHash('sha256').update(fs.readFileSync(existing.pairedFile!)).digest('hex') === existing.pairedSha256
        );
      } catch {
        return false;
      }
    },

    beforeSend: (input: {
      docId: string;
      docTitle?: string;
      clipNumber: number;
      lane: VideoLane;
      prompt: string;
      imagePrompt?: string;
      startFrameHash?: string;
      referenceHashes?: ReferenceImageInput[];
      isPeopleClip: boolean;
    }):
      | { action: 'proceed'; orderId: string; downloadDir: string; orderFingerprint: string }
      | { action: 'recover_saved'; orderId: string; lane: VideoLane; savedPath: string; sha256: string }
      | { action: 'needs_help'; orderId: string; lane: VideoLane; reason: string; vidsQuotaExhausted?: boolean } => {
      const orderFingerprint = computeOrderFingerprint({
        docId: input.docId,
        docTitle: input.docTitle,
        clipNumber: input.clipNumber,
        prompt: input.prompt,
        imagePrompt: input.imagePrompt,
        startFrameHash: input.startFrameHash,
        referenceHashes: input.referenceHashes,
        isPeopleClip: input.isPeopleClip,
      });

      const existing = findInFlightOrder(journalDir, input.docId, input.clipNumber);
      if (existing) {
        if (existing.orderFingerprint !== orderFingerprint) {
          markOrderResolved(journalDir, existing.orderId, {
            status: 'superseded',
            error: 'La escena, el prompt o la imagen inicial cambiaron; no se recupera el video anterior.',
          });
        } else if (existing.status === 'downloaded_pending_save') {
          const fileOk =
            Boolean(existing.pairedFile && fs.existsSync(existing.pairedFile)) &&
            crypto.createHash('sha256').update(fs.readFileSync(existing.pairedFile!)).digest('hex') === existing.pairedSha256;
          if (fileOk && existing.pairedFile && existing.pairedSha256) {
            return {
              action: 'recover_saved',
              orderId: existing.orderId,
              lane: existing.lane,
              savedPath: existing.pairedFile,
              sha256: existing.pairedSha256,
            };
          }
          return {
            action: 'needs_help',
            orderId: existing.orderId,
            lane: existing.lane,
            reason: `Descarga pendiente de guardar (${existing.orderId}) dañada o ausente en disco; requiere revisión antes de repetir.`,
          };
        } else {
          return {
            action: 'needs_help',
            orderId: existing.orderId,
            lane: existing.lane,
            reason: `Ya existe un pedido en vuelo registrado (${existing.orderId} en ${existing.lane}) para este clip; comprueba si Google lo entregó antes de repetir.`,
          };
        }
      }

      if (input.lane === 'vids' && isVidsQuotaExhausted()) {
        return {
          action: 'needs_help',
          orderId: '',
          lane: 'vids',
          vidsQuotaExhausted: true,
          reason: input.isPeopleClip
            ? 'Cuota de Google Vids agotada: clip con personas frenado antes de enviar a Vids (la regla de intentos con personas no cambia).'
            : 'Cuota de Google Vids agotada: no se envía a Vids; reasigna a Flow Lower Priority (0 cr) o Gemini.',
        };
      }

      const orderId = `live-${input.lane}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const downloadDir = buildIsolatedDownloadDir(opts.baseDir, input.lane, input.docId, input.clipNumber, orderId);
      recordOrderBeforeSend(journalDir, {
        orderId,
        docId: input.docId,
        clipNumber: input.clipNumber,
        orderFingerprint,
        lane: input.lane,
        status: 'sent',
        sentAt: Date.now(),
        downloadDir,
      });
      activeOrders.add(orderId);
      return { action: 'proceed', orderId, downloadDir, orderFingerprint };
    },

    recordDownloaded: (orderId: string, fileName: string, bytes: Buffer) => {
      return pairDownloadToOrder(journalDir, { orderId, fileName, bytes });
    },

    releaseActiveOrder: (orderId: string) => {
      activeOrders.delete(orderId);
    },

    recordCompleted: (orderId: string, savedPath: string, sha256: string, optsDone?: { recovered?: boolean }) => {
      activeOrders.delete(orderId);
      const updated = markOrderResolved(journalDir, orderId, {
        status: 'completed',
        pairedFile: savedPath,
        pairedSha256: sha256,
      });
      if (optsDone?.recovered) liveRecoveredCount += 1;
      return updated;
    },

    recordFailure: (
      orderId: string,
      info: {
        error?: string;
        rateLimited?: boolean;
        contentRefused?: boolean;
        cancelled?: boolean;
        cancelledBeforeSend?: boolean;
        definiteFailure?: boolean;
      }
    ): {
      disposition: 'captcha_or_login' | 'uncertain' | 'content_refused' | 'cancelled' | 'definite_failure';
      canFailover: boolean;
      vidsQuotaExhausted?: boolean;
      reason: string;
    } => {
      activeOrders.delete(orderId);
      const errText = String(info.error || '').trim();
      const entry = readJournalEntry(journalDir, orderId);
      if (info.cancelledBeforeSend) {
        markOrderResolved(journalDir, orderId, { status: 'failed', error: errText || 'cancelled_before_send' });
        return { disposition: 'cancelled', canFailover: false, reason: errText || 'Pedido cancelado antes de enviarse.' };
      }
      if (info.cancelled) {
        return { disposition: 'cancelled', canFailover: false, reason: errText || 'Pedido cancelado.' };
      }
      if (errText && CAPTCHA_OR_LOGIN_RE.test(errText)) {
        // Keep in 'sent' so resume checks before duplicating a generation accepted before CAPTCHA/login.
        return {
          disposition: 'captcha_or_login',
          canFailover: false,
          reason: `CAPTCHA o inicio de sesión detectado (${errText.slice(0, 120)}); se frena limpio para intervención del dueño.`,
        };
      }
      if (info.contentRefused) {
        markOrderResolved(journalDir, orderId, { status: 'failed', error: errText || 'content_refused' });
        return { disposition: 'content_refused', canFailover: false, reason: errText || 'Rechazado por contenido.' };
      }
      // Skeptic #1: fail closed by default — ONLY recognized definite engine failures or explicit rateLimit may retry/failover.
      const explicitlyUncertain = Boolean(errText && UNCERTAIN_OUTCOME_RE.test(errText));
      const vidsQuotaHit = entry?.lane === 'vids' && !explicitlyUncertain && isVidsQuotaExhaustedError(errText);
      const recognizedDefinite =
        !explicitlyUncertain &&
        (Boolean(info.rateLimited) ||
          info.definiteFailure === true ||
          vidsQuotaHit ||
          Boolean(errText && DEFINITE_ENGINE_FAILURE_RE.test(errText)));
      if (!recognizedDefinite) {
        // Unknown or uncertain outcome stays in 'sent' — NEVER blindly retried or failed over.
        return {
          disposition: 'uncertain',
          canFailover: false,
          reason: `Resultado incierto o desconocido (${errText || 'sin confirmación de fallo'}): el pedido queda pendiente para comprobar si Google lo entregó antes de repetir.`,
        };
      }
      markOrderResolved(journalDir, orderId, { status: 'failed', error: errText || 'definite_failure' });
      if (vidsQuotaHit) {
        markVidsQuotaExhausted(errText);
      }
      return {
        disposition: 'definite_failure',
        canFailover: true,
        ...(vidsQuotaHit ? { vidsQuotaExhausted: true } : {}),
        reason: errText || 'Fallo definitivo de la vía.',
      };
    },

    chooseLiveFailover: (input: {
      docId: string;
      docTitle?: string;
      clipNumber: number;
      currentLane: 'vids' | 'gemini';
      isPeopleClip: boolean;
      rateLimited: boolean;
      geminiRetriesUsed: number;
      triedLanes: Set<VideoLane>;
      vidsBusy: boolean;
      geminiBusy: boolean;
      /** Caller must explicitly set BOTH flowAvailable & flowLowerPriority0CrConfirmed to allow failover to Flow Lower Priority (0 cr). */
      flowAvailable?: boolean;
      flowBusy?: boolean;
      flowLowerPriority0CrConfirmed?: boolean;
      reason: string;
    }):
      | { action: 'retry_same'; lane: 'gemini'; reason: string }
      | { action: 'failover'; lane: 'flow' | 'vids' | 'gemini'; reason: string }
      | { action: 'stop'; reason: string } => {
      if (input.isPeopleClip) {
        return { action: 'stop', reason: 'Clip con personas: no salta de vía gratuita automáticamente.' };
      }
      if (!readThreeLaneSwitch(switchPath, input.docId, input.docTitle).allowedForDoc) {
        return { action: 'stop', reason: 'Interruptor reparto-vias-activo apagado o fuera de alcance.' };
      }
      if (input.currentLane === 'gemini' && !input.rateLimited && input.geminiRetriesUsed < 1) {
        return { action: 'retry_same', lane: 'gemini', reason: 'Reintento único en Gemini web ante fallo genérico.' };
      }
      const vidsQuotaNow = isVidsQuotaExhausted() || (input.currentLane === 'vids' && isVidsQuotaExhaustedError(input.reason));
      const canUseFlow0Cr =
        input.flowAvailable === true &&
        input.flowLowerPriority0CrConfirmed === true &&
        !input.flowBusy &&
        !input.triedLanes.has('flow');

      const recordAndReturnFailover = (target: 'flow' | 'vids' | 'gemini', label?: string) => {
        liveFailoverCount += 1;
        lastLiveFailover = {
          at: nowFn(),
          docId: input.docId,
          clipNumber: input.clipNumber,
          from: input.currentLane,
          to: target,
          reason: String(input.reason || '').slice(0, 160),
        };
        return {
          action: 'failover' as const,
          lane: target,
          reason:
            label ||
            `Salto automático 0 cr de ${input.currentLane} a ${target} (${String(input.reason || 'fallo de vía').slice(0, 100)}).`,
        };
      };

      if (input.currentLane === 'vids') {
        if (vidsQuotaNow && canUseFlow0Cr) {
          return recordAndReturnFailover(
            'flow',
            `Salto automático 0 cr de vids a flow (Lower Priority 0 cr; cuota de Google Vids agotada).`
          );
        }
        if (!input.triedLanes.has('gemini') && !input.geminiBusy) {
          return recordAndReturnFailover('gemini');
        }
        if (canUseFlow0Cr) {
          return recordAndReturnFailover(
            'flow',
            `Salto automático 0 cr de vids a flow (Lower Priority 0 cr; ${String(input.reason || 'fallo de vía').slice(0, 100)}).`
          );
        }
        return {
          action: 'stop',
          reason: vidsQuotaNow
            ? 'Cuota de Google Vids agotada y sin vía gratuita libre (Flow Lower Priority 0 cr / Gemini).'
            : input.triedLanes.has('gemini')
              ? `Todas las vías gratuitas ya se probaron para el clip ${input.clipNumber}.`
              : 'Gemini web ocupado en este momento; no se salta automáticamente.',
        };
      }

      // currentLane === 'gemini'
      if (!vidsQuotaNow && !input.triedLanes.has('vids') && !input.vidsBusy) {
        return recordAndReturnFailover('vids');
      }
      if (canUseFlow0Cr) {
        return recordAndReturnFailover(
          'flow',
          `Salto automático 0 cr de gemini a flow (Lower Priority 0 cr; ${vidsQuotaNow ? 'cuota de Vids agotada' : String(input.reason || 'fallo de vía').slice(0, 100)}).`
        );
      }
      if (vidsQuotaNow) {
        return {
          action: 'stop',
          reason: 'Cuota de Google Vids agotada y Flow Lower Priority (0 cr) no disponible; no se salta automáticamente.',
        };
      }
      if (input.triedLanes.has('vids')) {
        return { action: 'stop', reason: `Todas las vías gratuitas ya se probaron para el clip ${input.clipNumber}.` };
      }
      return { action: 'stop', reason: 'Google Vids ocupado en este momento; no se salta automáticamente.' };
    },

    telemetry: liveTelemetry,
  };

  return {
    lanes,
    journalDir,
    withDocWriteLock,
    activeCount,
    isDraining,
    isVidsQuotaExhausted,
    markVidsQuotaExhausted,
    clearVidsQuotaExhausted,
    status,
    dispatchClip,
    liveBridge,
  };
}

export type ThreeLaneLiveBridge = ReturnType<typeof createThreeLaneDispatcher>['liveBridge'];
