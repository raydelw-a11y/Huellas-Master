/**
 * Auto-refill 3-lane queue for vertical shorts (Trailers / Viral Clips / POV) — Raydel 12/30/2026 11:13 AM.
 *
 * Keeps all 3 generation lanes (`FLOW`, `VIDS`, `GEMINI`) continuously fed without waiting for an agent
 * to wake up, while enforcing strict safety invariants:
 * - Hot switch OFF by default (`cola-tres-vias-activa`), overridden immediately by kill-switch (`cola-tres-vias-apagada`).
 * - ONLY accepts explicitly authorized items (`authorized: true` + `authorizedBy`).
 * - NEVER publishes or uploads anything (scene generation only; never touches `doc-store` or `documentaries.json`).
 * - Respects Mac load gate (`pressure === 1`, `swapMB < 100`, `apiMs < 200`, no Blender running) and per-lane pauses.
 * - Respects Flow credit caps by dispatching exclusively through the server's own guarded `runPovShots` launcher.
 * - Maximum 1 automatic retry per item (2 total attempts); after that marks `needs_attention` and raises an alert.
 * - Tracks idle time per lane and raises a throttled alert if a non-paused lane stays idle >= 10 min while work is active/queued.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ShortLane = 'FLOW' | 'VIDS' | 'GEMINI';
export const ALL_SHORT_LANES: readonly ShortLane[] = ['FLOW', 'VIDS', 'GEMINI'] as const;

export type ShortLaneQueueStatus = 'queued' | 'running' | 'done' | 'needs_attention' | 'cancelled';

export interface ShortLaneQueueItem {
  id: string;
  docId: string;
  clipId?: string;
  slot?: number;
  label?: string;
  only?: number[];
  what?: 'review';
  baseAt?: number;
  expectedMarks?: Record<string, string>;
  preferredLane: 'auto' | ShortLane;
  allowedLanes: ShortLane[];
  authorized: true;
  authorizedBy: string;
  priority: number;
  status: ShortLaneQueueStatus;
  attempts: number;
  maxAttempts: number;
  assignedLane?: ShortLane;
  enqueuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  retryAfterMs?: number;
  lastError?: string;
}

export interface ShortLaneQueueAlert {
  id: string;
  kind: 'lane_idle' | 'item_needs_attention';
  lane?: ShortLane;
  itemId?: string;
  idleMinutes?: number;
  message: string;
  atMs: number;
}

export interface MacLoadGateSnapshot {
  ok: boolean;
  reason?: string;
  pressure?: number;
  swapMB?: number;
  apiMs?: number;
  blenderRunning?: boolean;
}

export interface ShortLaneQueuePersist {
  version: 1;
  pausedLanes: Record<ShortLane, { paused: boolean; reason: string; updatedAt: number }>;
  items: ShortLaneQueueItem[];
  alerts: ShortLaneQueueAlert[];
}

export interface EnqueueShortLaneInput {
  id?: string;
  docId: string;
  clipId?: string;
  slot?: number;
  label?: string;
  only?: number[];
  what?: 'review';
  baseAt?: number;
  expectedMarks?: Record<string, string>;
  preferredLane?: 'auto' | ShortLane;
  allowedLanes?: ShortLane[];
  authorized: boolean;
  authorizedBy: string;
  priority?: number;
}

export interface ShortLaneQueueDeps {
  queueFile?: string;
  enableSwitchPath?: string;
  killSwitchPath?: string;
  idleAlertMs?: number;
  retryCooldownMs?: number;
  watchdogMs?: number;
  now?: () => number;
  getLaneBusy: (lane: ShortLane) => string | null;
  checkMacLoad: () => MacLoadGateSnapshot;
  dispatchToLane: (
    item: ShortLaneQueueItem,
    lane: ShortLane
  ) => Promise<{ ok: true; waitCompletion: Promise<{ ok: boolean; error?: string }> } | { ok: false; error: string; retryable?: boolean }>;
  onAlert?: (alert: ShortLaneQueueAlert) => void;
  log?: (msg: string) => void;
}

const DEFAULT_STORE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
export const DEFAULT_SHORT_LANE_QUEUE_FILE = path.join(DEFAULT_STORE_DIR, 'short-lane-queue.json');
export const DEFAULT_SHORT_LANE_ENABLE_SWITCH = path.join(DEFAULT_STORE_DIR, 'cola-tres-vias-activa');
export const DEFAULT_SHORT_LANE_KILL_SWITCH = path.join(DEFAULT_STORE_DIR, 'cola-tres-vias-apagada');

const MAX_PERSISTED_ALERTS = 60;
const MAX_TERMINAL_ITEMS = 120;

function isSwitchFileOn(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8').trim().toLowerCase();
    if (raw === '0' || raw === 'off' || raw === 'false' || raw === 'no') return false;
    return true;
  } catch {
    return false;
  }
}

export function isShortLaneQueueEnabled(
  enableSwitchPath = DEFAULT_SHORT_LANE_ENABLE_SWITCH,
  killSwitchPath = DEFAULT_SHORT_LANE_KILL_SWITCH
): boolean {
  if (isSwitchFileOn(killSwitchPath)) return false;
  return isSwitchFileOn(enableSwitchPath);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeLane(raw: unknown): ShortLane | null {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'FLOW' || s === 'VIDS' || s === 'GEMINI') return s;
  return null;
}

export function targetKeyOfItem(item: Pick<ShortLaneQueueItem, 'docId' | 'clipId' | 'slot'>): string {
  const docId = String(item.docId || '').trim();
  const clipId = String(item.clipId || '').trim();
  if (clipId) return `${docId}#${clipId}`;
  const slot = Number(item.slot);
  return `${docId}~${Number.isInteger(slot) && slot >= 1 ? slot : 1}`;
}

export function readMacLoadGateFromTelemetry(
  cargaDir = path.join(DEFAULT_STORE_DIR, 'carga-mac'),
  nowMs = Date.now(),
  blenderRunning = false
): MacLoadGateSnapshot {
  if (blenderRunning) {
    return { ok: false, reason: 'Blender en marcha: solo tareas muy ligeras.', blenderRunning: true };
  }
  try {
    const d = new Date(nowMs);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const file = path.join(cargaDir, `carga-${yyyy}-${mm}-${dd}.jsonl`);
    if (!fs.existsSync(file)) {
      return { ok: true, reason: 'sin telemetría hoy (se permite en verde)' };
    }
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return { ok: true };
    const lastLine = raw.split(/\r?\n/).pop() || '';
    const sample = JSON.parse(lastLine);
    const pressure = Number(sample?.pressure ?? 1);
    const swapMB = Number(sample?.swapMB ?? 0);
    const apiMs = Number(sample?.apiMs ?? 0);
    if (pressure > 1) {
      return { ok: false, reason: `Memoria en presión ${pressure} (esperando verde).`, pressure, swapMB, apiMs };
    }
    if (swapMB >= 100) {
      return { ok: false, reason: `Swap alto (${swapMB} MB >= 100 MB).`, pressure, swapMB, apiMs };
    }
    if (apiMs >= 200) {
      return { ok: false, reason: `API lenta (${apiMs} ms >= 200 ms).`, pressure, swapMB, apiMs };
    }
    return { ok: true, pressure, swapMB, apiMs, blenderRunning: false };
  } catch {
    return { ok: true };
  }
}

export class ShortLaneQueue {
  private readonly queueFile: string;
  private readonly enableSwitchPath: string;
  private readonly killSwitchPath: string;
  private readonly idleAlertMs: number;
  private readonly retryCooldownMs: number;
  private readonly watchdogMs: number;
  private readonly now: () => number;
  private readonly deps: ShortLaneQueueDeps;

  private state: ShortLaneQueuePersist;
  private readonly dispatchingLanes = new Set<ShortLane>();
  private readonly dispatchingTargets = new Set<string>();
  private readonly idleSinceMs: Record<ShortLane, number | null> = { FLOW: null, VIDS: null, GEMINI: null };
  private readonly lastIdleAlertAt: Record<ShortLane, number> = { FLOW: 0, VIDS: 0, GEMINI: 0 };
  private tickInFlight = false;
  private tickAgain = false;
  private lastSkipReason = '';
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: ShortLaneQueueDeps) {
    this.deps = deps;
    this.queueFile = deps.queueFile || DEFAULT_SHORT_LANE_QUEUE_FILE;
    this.enableSwitchPath = deps.enableSwitchPath || DEFAULT_SHORT_LANE_ENABLE_SWITCH;
    this.killSwitchPath = deps.killSwitchPath || DEFAULT_SHORT_LANE_KILL_SWITCH;
    this.idleAlertMs = Math.max(1000, deps.idleAlertMs ?? 10 * 60 * 1000);
    this.retryCooldownMs = Math.max(0, deps.retryCooldownMs ?? 60_000);
    this.watchdogMs = Math.max(1000, deps.watchdogMs ?? 30_000);
    this.now = deps.now || (() => Date.now());
    this.state = this.loadStateOnBoot();
  }

  private emptyState(): ShortLaneQueuePersist {
    return {
      version: 1,
      pausedLanes: {
        FLOW: { paused: false, reason: '', updatedAt: 0 },
        VIDS: { paused: false, reason: '', updatedAt: 0 },
        GEMINI: { paused: false, reason: '', updatedAt: 0 },
      },
      items: [],
      alerts: [],
    };
  }

  private loadStateOnBoot(): ShortLaneQueuePersist {
    const base = this.emptyState();
    try {
      if (!fs.existsSync(this.queueFile)) return base;
      const parsed = JSON.parse(fs.readFileSync(this.queueFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return base;
      for (const lane of ALL_SHORT_LANES) {
        const p = parsed.pausedLanes?.[lane];
        if (p && typeof p === 'object') {
          base.pausedLanes[lane] = {
            paused: Boolean(p.paused),
            reason: String(p.reason || ''),
            updatedAt: Number(p.updatedAt) || 0,
          };
        }
      }
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      let recoveredAny = false;
      for (const it of rawItems) {
        if (!it || typeof it !== 'object' || !it.id || !it.docId) continue;
        // Safe restart recovery: NEVER silently auto-restart an item that was running when the server restarted
        if (it.status === 'running') {
          it.status = 'needs_attention';
          it.finishedAt = this.now();
          it.lastError = 'El servidor se reinició mientras corría; revisa si terminó antes de reencolar.';
          recoveredAny = true;
        }
        base.items.push(it);
      }
      base.alerts = Array.isArray(parsed.alerts) ? parsed.alerts.slice(-MAX_PERSISTED_ALERTS) : [];
      if (recoveredAny) {
        try {
          writeJsonAtomic(this.queueFile, base);
        } catch {}
      }
      return base;
    } catch {
      return base;
    }
  }

  private persist(): void {
    // Keep all active/queued/needs_attention items + most recent terminal items
    const active = this.state.items.filter((i) => i.status === 'queued' || i.status === 'running' || i.status === 'needs_attention');
    const terminal = this.state.items
      .filter((i) => i.status === 'done' || i.status === 'cancelled')
      .slice(-MAX_TERMINAL_ITEMS);
    this.state.items = [...active, ...terminal];
    if (this.state.alerts.length > MAX_PERSISTED_ALERTS) {
      this.state.alerts = this.state.alerts.slice(-MAX_PERSISTED_ALERTS);
    }
    try {
      writeJsonAtomic(this.queueFile, this.state);
    } catch (e: any) {
      this.deps.log?.(`[Cola3Vías] Error guardando estado: ${String(e?.message || e)}`);
    }
  }

  private pushAlert(alert: Omit<ShortLaneQueueAlert, 'id' | 'atMs'>): ShortLaneQueueAlert {
    const full: ShortLaneQueueAlert = {
      id: `al_${this.now()}_${Math.random().toString(36).slice(2, 7)}`,
      atMs: this.now(),
      ...alert,
    };
    this.state.alerts.push(full);
    this.persist();
    this.deps.log?.(`[Cola3Vías] AVISO: ${full.message}`);
    try {
      this.deps.onAlert?.(full);
    } catch {}
    return full;
  }

  startWatchdog(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.watchdogMs);
    this.timer.unref?.();
  }

  stopWatchdog(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isEnabled(): boolean {
    return isShortLaneQueueEnabled(this.enableSwitchPath, this.killSwitchPath);
  }

  enqueue(input: EnqueueShortLaneInput): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    if (input.authorized !== true) {
      return { ok: false, statusCode: 400, error: 'Solo se pueden encolar piezas ya autorizadas (authorized: true).' };
    }
    const authorizedBy = String(input.authorizedBy || '').trim();
    if (!authorizedBy) {
      return { ok: false, statusCode: 400, error: 'Falta authorizedBy (quién autorizó la pieza).' };
    }
    const docId = String(input.docId || '').trim();
    if (!docId) {
      return { ok: false, statusCode: 400, error: 'Falta docId.' };
    }
    const clipId = input.clipId ? String(input.clipId).trim() : undefined;
    const slot = !clipId && input.slot !== undefined ? Number(input.slot) : undefined;
    if (!clipId && (!Number.isInteger(slot) || (slot as number) < 1)) {
      return { ok: false, statusCode: 400, error: 'Falta clipId (viral) o slot válido (tráiler).' };
    }

    const prefRaw = String(input.preferredLane || 'auto').trim().toUpperCase();
    const preferredLane: 'auto' | ShortLane =
      prefRaw === 'FLOW' || prefRaw === 'VIDS' || prefRaw === 'GEMINI' ? prefRaw : 'auto';
    const rawAllowed = Array.isArray(input.allowedLanes) && input.allowedLanes.length > 0
      ? input.allowedLanes.map(normalizeLane).filter((x): x is ShortLane => Boolean(x))
      : preferredLane === 'auto'
        ? [...ALL_SHORT_LANES]
        : [preferredLane];
    const allowedLanes = [...new Set(rawAllowed)];
    if (!allowedLanes.length) {
      return { ok: false, statusCode: 400, error: 'allowedLanes no contiene ninguna vía válida (FLOW, VIDS o GEMINI).' };
    }
    if (preferredLane !== 'auto' && !allowedLanes.includes(preferredLane)) {
      allowedLanes.unshift(preferredLane);
    }

    const only = Array.isArray(input.only)
      ? [...new Set(input.only.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
      : undefined;

    const item: ShortLaneQueueItem = {
      id: String(input.id || `slq_${this.now()}_${Math.random().toString(36).slice(2, 7)}`).trim(),
      docId,
      ...(clipId ? { clipId } : { slot }),
      ...(input.label ? { label: String(input.label).trim().slice(0, 120) } : {}),
      ...(only && only.length ? { only } : {}),
      ...(input.what === 'review' ? { what: 'review' } : {}),
      ...(input.baseAt !== undefined && Number.isFinite(Number(input.baseAt)) ? { baseAt: Number(input.baseAt) } : {}),
      ...(input.expectedMarks && typeof input.expectedMarks === 'object' ? { expectedMarks: { ...input.expectedMarks } } : {}),
      preferredLane,
      allowedLanes,
      authorized: true,
      authorizedBy,
      priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0,
      status: 'queued',
      attempts: 0,
      maxAttempts: 2, // 1 initial attempt + max 1 automatic retry
      enqueuedAt: this.now(),
    };

    // Prevent duplicate active item with the same ID
    if (this.state.items.some((x) => x.id === item.id && (x.status === 'queued' || x.status === 'running'))) {
      return { ok: false, statusCode: 409, error: `Ya existe un pedido activo con id «${item.id}».` };
    }

    this.state.items.push(item);
    this.persist();
    void this.tick();
    return { ok: true, item };
  }

  cancel(id: string): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((x) => x.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `No existe el pedido «${id}».` };
    if (item.status === 'done' || item.status === 'cancelled') {
      return { ok: true, item };
    }
    item.status = 'cancelled';
    item.finishedAt = this.now();
    this.persist();
    return { ok: true, item };
  }

  retry(id: string): { ok: true; item: ShortLaneQueueItem } | { ok: false; statusCode: number; error: string } {
    const item = this.state.items.find((x) => x.id === id);
    if (!item) return { ok: false, statusCode: 404, error: `No existe el pedido «${id}».` };
    if (item.status !== 'needs_attention') {
      return { ok: false, statusCode: 409, error: `Solo se puede reencolar manualmente un pedido en needs_attention (actual: ${item.status}).` };
    }
    item.status = 'queued';
    item.attempts = 0;
    item.retryAfterMs = undefined;
    item.lastError = undefined;
    item.assignedLane = undefined;
    item.finishedAt = undefined;
    this.persist();
    void this.tick();
    return { ok: true, item };
  }

  setLanePaused(laneRaw: string, paused: boolean, reason = ''): { ok: true; lane: ShortLane; paused: boolean } | { ok: false; error: string } {
    const lane = normalizeLane(laneRaw);
    if (!lane) return { ok: false, error: 'Vía inválida: usa FLOW, VIDS o GEMINI.' };
    this.state.pausedLanes[lane] = {
      paused: Boolean(paused),
      reason: String(reason || '').trim().slice(0, 200),
      updatedAt: this.now(),
    };
    if (paused) {
      this.idleSinceMs[lane] = null;
    }
    this.persist();
    if (!paused) void this.tick();
    return { ok: true, lane, paused: Boolean(paused) };
  }

  /** Called immediately when any short job releases a lane so the next queued short starts without waiting for watchdog. */
  notifyLaneReleased(laneRaw?: string): void {
    const lane = normalizeLane(laneRaw);
    if (lane) this.idleSinceMs[lane] = this.now();
    void this.tick();
  }

  private pickNextItemForLane(lane: ShortLane, nowMs: number): ShortLaneQueueItem | null {
    const runningTargets = new Set<string>(this.dispatchingTargets);
    for (const it of this.state.items) {
      if (it.status === 'running') runningTargets.add(targetKeyOfItem(it));
    }

    const candidates = this.state.items.filter((it) => {
      if (it.status !== 'queued') return false;
      if (it.retryAfterMs && nowMs < it.retryAfterMs) return false;
      if (!it.allowedLanes.includes(lane)) return false;
      if (runningTargets.has(targetKeyOfItem(it))) return false;
      return true;
    });

    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      // Exact preferredLane match wins first, then higher priority, then FIFO enqueuedAt
      const aPref = a.preferredLane === lane ? 1 : 0;
      const bPref = b.preferredLane === lane ? 1 : 0;
      if (aPref !== bPref) return bPref - aPref;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.enqueuedAt - b.enqueuedAt;
    });
    return candidates[0];
  }

  private checkIdleAlerts(nowMs: number, enabled: boolean): void {
    const queuedCount = this.state.items.filter((i) => i.status === 'queued').length;
    const activeLanes = ALL_SHORT_LANES.filter((l) => Boolean(this.deps.getLaneBusy(l)) || this.dispatchingLanes.has(l));
    const shouldWatchIdle = enabled && (queuedCount > 0 || activeLanes.length > 0);

    for (const lane of ALL_SHORT_LANES) {
      const busy = Boolean(this.deps.getLaneBusy(lane)) || this.dispatchingLanes.has(lane);
      const paused = Boolean(this.state.pausedLanes[lane]?.paused);
      if (busy || paused || !shouldWatchIdle) {
        this.idleSinceMs[lane] = null;
        continue;
      }
      if (this.idleSinceMs[lane] === null) {
        this.idleSinceMs[lane] = nowMs;
        continue;
      }
      const idleMs = nowMs - this.idleSinceMs[lane]!;
      if (idleMs >= this.idleAlertMs && nowMs - this.lastIdleAlertAt[lane] >= this.idleAlertMs) {
        this.lastIdleAlertAt[lane] = nowMs;
        const mins = Math.floor(idleMs / 60_000);
        this.pushAlert({
          kind: 'lane_idle',
          lane,
          idleMinutes: mins,
          message: `La vía ${lane} lleva ${mins} min libre (en cola: ${queuedCount}, otras activas: ${activeLanes.join(', ') || 'ninguna'}).`,
        });
      }
    }
  }

  async tick(): Promise<void> {
    if (this.tickInFlight) {
      this.tickAgain = true;
      return;
    }
    this.tickInFlight = true;
    try {
      const nowMs = this.now();
      const enabled = this.isEnabled();
      if (!enabled) {
        this.lastSkipReason = 'interruptor apagado';
        this.checkIdleAlerts(nowMs, false);
        return;
      }

      const loadGate = this.deps.checkMacLoad();
      if (!loadGate.ok) {
        this.lastSkipReason = loadGate.reason || 'carga de Mac fuera de verde';
        this.checkIdleAlerts(nowMs, true);
        return;
      }
      this.lastSkipReason = '';

      for (const lane of ALL_SHORT_LANES) {
        if (this.state.pausedLanes[lane]?.paused) continue;
        if (this.dispatchingLanes.has(lane)) continue;
        if (this.deps.getLaneBusy(lane)) {
          this.idleSinceMs[lane] = null;
          continue;
        }
        const item = this.pickNextItemForLane(lane, nowMs);
        if (!item) continue;

        const targetKey = targetKeyOfItem(item);
        this.dispatchingLanes.add(lane);
        this.dispatchingTargets.add(targetKey);
        this.idleSinceMs[lane] = null;

        item.status = 'running';
        item.assignedLane = lane;
        item.attempts += 1;
        item.startedAt = nowMs;
        item.lastError = undefined;
        this.persist();

        let launchRes: Awaited<ReturnType<ShortLaneQueueDeps['dispatchToLane']>>;
        try {
          launchRes = await this.deps.dispatchToLane(item, lane);
        } catch (err: any) {
          launchRes = { ok: false, error: String(err?.message || err || 'Error al arrancar pedido.'), retryable: true };
        }

        if (launchRes.ok === false) {
          this.dispatchingLanes.delete(lane);
          this.dispatchingTargets.delete(targetKey);
          this.handleItemFailure(item, launchRes.error, launchRes.retryable !== false);
          continue;
        }

        // Wait asynchronously for completion; release lane & immediately refill when done!
        void launchRes.waitCompletion
          .then(
            (fin) => fin,
            (err: any) => ({ ok: false, error: String(err?.message || err || 'Excepción en la ejecución de escenas.') })
          )
          .then((fin) => {
            this.dispatchingLanes.delete(lane);
            this.dispatchingTargets.delete(targetKey);
            if (item.status === 'cancelled') {
              this.persist();
            } else if (fin.ok) {
              item.status = 'done';
              item.finishedAt = this.now();
              item.lastError = undefined;
              this.persist();
            } else {
              this.handleItemFailure(item, fin.error || 'Falló la generación de escenas.', true);
            }
            this.notifyLaneReleased(lane);
          });
      }

      this.checkIdleAlerts(this.now(), true);
    } finally {
      this.tickInFlight = false;
      if (this.tickAgain) {
        this.tickAgain = false;
        void this.tick();
      }
    }
  }

  private handleItemFailure(item: ShortLaneQueueItem, errorMsg: string, retryable: boolean): void {
    const cleanErr = String(errorMsg || 'Fallo desconocido').slice(0, 400);
    item.lastError = cleanErr;
    if (retryable && item.attempts < item.maxAttempts) {
      item.status = 'queued';
      item.retryAfterMs = this.now() + this.retryCooldownMs;
      this.persist();
      this.deps.log?.(`[Cola3Vías] Reintento 1/1 programado para ${item.id} (${cleanErr}).`);
      return;
    }
    item.status = 'needs_attention';
    item.finishedAt = this.now();
    this.persist();
    this.pushAlert({
      kind: 'item_needs_attention',
      lane: item.assignedLane,
      itemId: item.id,
      message: `Pedido ${item.id} (${item.label || targetKeyOfItem(item)}) requiere atención tras ${item.attempts} intento(s): ${cleanErr}`,
    });
  }

  status() {
    const nowMs = this.now();
    const enabled = this.isEnabled();
    const lanes = Object.fromEntries(
      ALL_SHORT_LANES.map((lane) => {
        const busy = this.deps.getLaneBusy(lane) || (this.dispatchingLanes.has(lane) ? 'cola-3-vias' : null);
        const idleSince = this.idleSinceMs[lane];
        return [
          lane,
          {
            busy,
            paused: Boolean(this.state.pausedLanes[lane]?.paused),
            pauseReason: this.state.pausedLanes[lane]?.reason || '',
            idleMinutes: !busy && idleSince !== null ? Math.floor((nowMs - idleSince) / 60_000) : 0,
          },
        ];
      })
    );
    return {
      ok: true,
      enabled,
      enableSwitchPath: this.enableSwitchPath,
      killSwitchPath: this.killSwitchPath,
      lastSkipReason: this.lastSkipReason,
      idleAlertMinutes: Math.round(this.idleAlertMs / 60_000),
      lanes,
      counts: {
        queued: this.state.items.filter((i) => i.status === 'queued').length,
        running: this.state.items.filter((i) => i.status === 'running').length,
        needsAttention: this.state.items.filter((i) => i.status === 'needs_attention').length,
        done: this.state.items.filter((i) => i.status === 'done').length,
      },
      items: this.state.items,
      alerts: this.state.alerts.slice(-20),
    };
  }
}
