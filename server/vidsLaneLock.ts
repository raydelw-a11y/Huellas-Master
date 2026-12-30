import fs from 'node:fs';

export const DEFAULT_VIDS_POOL_SWITCH_NAME = 'vids-pool-adaptativo';

export interface VidsLaneCommandLike {
  vidsOrder?: boolean;
  prodKind?: string;
  prodOrder?: boolean;
  ownerPid?: number;
  __isOwnerAlive?: () => boolean;
}

export interface VidsLaneAcquireOptions {
  isAlive?: () => boolean;
  ownerPid?: number;
}

export interface VidsLaneControllerOptions {
  pendingCommands: Map<string, VidsLaneCommandLike>;
  /** Returns true when a server production order (geminiProduction pendingOrders) is still active. */
  isProdOrderAlive?: (commandId: string) => boolean;
  /** Checks whether an OS process ID still exists (injectable for deterministic tests). */
  isPidAlive?: (pid: number) => boolean;
  /** Starting concurrency limit (defaults to 1 for legacy callers; 2 in production adaptive mode). */
  initialLimit?: number;
  /** Maximum concurrency limit after clean streak (defaults to initialLimit; 3 in production adaptive mode). */
  maxLimit?: number;
  /** Consecutive clean Vids completions required to step up concurrency (default 4). */
  promoteAfterCleanStreak?: number;
  /**
   * Optional disk switch file (e.g. ~/Library/Application Support/HuellasMaster/vids-pool-adaptativo).
   * When provided, allows live switching between single (1) and adaptive (2 -> 3 -> 1) without restarting the server.
   * Missing, unreadable, symlink, >4KB, or non-adaptive content safely defaults to single (1).
   */
  switchFilePath?: string;
}

export interface VidsLaneStatus {
  mode: 'single' | 'adaptive';
  switchPath?: string;
  limit: number;
  initialLimit: number;
  maxLimit: number;
  activeCount: number;
  activeOwners: string[];
  cleanStreak: number;
  promoteAfterCleanStreak: number;
  lastDemoteReason: string;
  lastDemoteAt: number;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists even though we cannot signal it; ESRCH means it is gone.
    return err?.code === 'EPERM';
  }
}

/**
 * Adaptive multi-slot concurrency controller for Google Vids with orphan-owner pruning (NEVER blind time expiry).
 * - Starts at `initialLimit` (2 in prod, 1 by default for legacy single-lane callers).
 * - Promotes up to `maxLimit` (3) after `promoteAfterCleanStreak` consecutive clean completions.
 * - Immediately demotes to 1 on the first failure, warning, refusal, timeout, or rate limit.
 * - Active owners and queued commands are released ONLY when explicitly released or when their owner is dead.
 */
export function createVidsLaneController(opts: VidsLaneControllerOptions) {
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  const fallbackInitialLimit = Math.max(1, Math.min(3, Math.floor(Number(opts.initialLimit) || 1)));
  const fallbackMaxLimit = Math.max(fallbackInitialLimit, Math.min(3, Math.floor(Number(opts.maxLimit) || fallbackInitialLimit)));
  const promoteAfterCleanStreak = Math.max(1, Math.floor(Number(opts.promoteAfterCleanStreak) || 4));
  const switchFilePath = String(opts.switchFilePath || '').trim() || undefined;

  const readSwitchConfig = (): { mode: 'single' | 'adaptive'; initialLimit: number; maxLimit: number } => {
    if (!switchFilePath) {
      return {
        mode: fallbackMaxLimit > 1 || fallbackInitialLimit > 1 ? 'adaptive' : 'single',
        initialLimit: fallbackInitialLimit,
        maxLimit: fallbackMaxLimit,
      };
    }
    try {
      const st = fs.lstatSync(switchFilePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) {
        return { mode: 'single', initialLimit: 1, maxLimit: 1 };
      }
      const raw = fs.readFileSync(switchFilePath, 'utf8').trim();
      if (!raw) return { mode: 'single', initialLimit: 1, maxLimit: 1 };
      const lower = raw.toLowerCase();
      if (lower === 'adaptive' || lower === '2-3-1') {
        return { mode: 'adaptive', initialLimit: 2, maxLimit: 3 };
      }
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          // Skeptic #1: explicit disabled or contradictory enabled flag ALWAYS forces single (1).
          if (parsed.enabled === false) {
            return { mode: 'single', initialLimit: 1, maxLimit: 1 };
          }
          if (parsed.enabled !== undefined && typeof parsed.enabled !== 'boolean') {
            return { mode: 'single', initialLimit: 1, maxLimit: 1 };
          }
          const explicitMode = typeof parsed.mode === 'string' ? parsed.mode.trim().toLowerCase() : '';
          if (explicitMode !== '' && explicitMode !== 'adaptive') {
            return { mode: 'single', initialLimit: 1, maxLimit: 1 };
          }
          const isAdaptive =
            explicitMode === 'adaptive' ||
            (explicitMode === '' && parsed.enabled === true);
          if (isAdaptive) {
            // Skeptic #2: adaptive start is strictly capped at 2; 3 is reachable ONLY after clean streak.
            const init = Math.max(1, Math.min(2, Math.floor(Number(parsed.initialLimit ?? 2) || 2)));
            const max = Math.max(init, Math.min(3, Math.floor(Number(parsed.maxLimit ?? 3) || 3)));
            return { mode: 'adaptive', initialLimit: init, maxLimit: max };
          }
        }
      }
    } catch {
      // Missing or unreadable switch file always falls back safely to 1.
    }
    return { mode: 'single', initialLimit: 1, maxLimit: 1 };
  };

  let effectiveMode: 'single' | 'adaptive' = 'single';
  let effectiveInitialLimit = fallbackInitialLimit;
  let effectiveMaxLimit = fallbackMaxLimit;
  let currentLimit = fallbackInitialLimit;
  let lastSwitchSignature = '';
  let demotedByIssue = false;
  let cleanStreak = 0;
  let lastDemoteReason = '';
  let lastDemoteAt = 0;
  const activeOwners = new Map<symbol, { owner: string; isAlive?: () => boolean; ownerPid?: number }>();

  const refreshSwitch = () => {
    const cfg = readSwitchConfig();
    const sig = `${cfg.mode}:${cfg.initialLimit}:${cfg.maxLimit}`;
    if (sig === lastSwitchSignature) return;
    lastSwitchSignature = sig;
    effectiveMode = cfg.mode;
    effectiveInitialLimit = cfg.initialLimit;
    effectiveMaxLimit = cfg.maxLimit;
    if (cfg.mode === 'single') {
      currentLimit = 1;
      cleanStreak = 0;
      // Skeptic #3: NEVER clear demotedByIssue on a read failure or single transition.
      return;
    }
    if (demotedByIssue) {
      // Skeptic #3: safety demotion to 1 survives transient read failures / switch re-reads until clean streak recovers.
      currentLimit = 1;
      return;
    }
    currentLimit = cfg.initialLimit;
    cleanStreak = 0;
  };
  refreshSwitch();

  const isCommandVids = (cmd: VidsLaneCommandLike | undefined): boolean =>
    Boolean(cmd && (cmd.vidsOrder || cmd.prodKind === 'VIDS'));

  const pruneOrphans = () => {
    for (const [token, entry] of Array.from(activeOwners.entries())) {
      const deadByCallback = typeof entry.isAlive === 'function' && entry.isAlive() === false;
      const deadByPid = Number(entry.ownerPid) > 0 && !isPidAlive(Number(entry.ownerPid));
      if (deadByCallback || deadByPid) activeOwners.delete(token);
    }
    for (const [cmdId, cmd] of Array.from(opts.pendingCommands.entries())) {
      if (!isCommandVids(cmd)) continue;
      const deadByCallback = typeof cmd.__isOwnerAlive === 'function' && cmd.__isOwnerAlive() === false;
      const deadByProdOrder = Boolean(cmd.prodOrder && opts.isProdOrderAlive && !opts.isProdOrderAlive(cmdId));
      const deadByPid = Number(cmd.ownerPid) > 0 && !isPidAlive(Number(cmd.ownerPid));
      if (deadByCallback || deadByProdOrder || deadByPid) {
        opts.pendingCommands.delete(cmdId);
      }
    }
  };

  const countLiveVidsCommands = (): number => {
    let n = 0;
    for (const cmd of opts.pendingCommands.values()) {
      if (isCommandVids(cmd)) n += 1;
    }
    return n;
  };

  const activeSlotsInUse = (): number => {
    pruneOrphans();
    // An acquired owner also enqueues 1 Vids command while running: take max to avoid double-counting while still
    // accounting for legacy un-owned Vids commands in pendingCommands.
    return Math.max(activeOwners.size, countLiveVidsCommands());
  };

  const busyReason = (): string => {
    refreshSwitch();
    const inUse = activeSlotsInUse();
    if (inUse < currentLimit) return '';
    const owners = [...activeOwners.values()].map((e) => e.owner);
    if (currentLimit === 1) {
      return owners.length
        ? `hay otro pedido activo en Google Vids (${owners[0]})`
        : 'hay otro pedido activo en Google Vids';
    }
    return owners.length
      ? `Google Vids al tope (${inUse}/${currentLimit}: ${owners.join(', ')})`
      : `Google Vids al tope (${inUse}/${currentLimit})`;
  };

  const acquire = (
    owner: string,
    acquireOpts: VidsLaneAcquireOptions = {}
  ): { ok: boolean; busyReason?: string; release?: () => void } => {
    refreshSwitch();
    const busy = busyReason();
    if (busy) return { ok: false, busyReason: busy };
    const token = Symbol(owner);
    activeOwners.set(token, { owner, isAlive: acquireOpts.isAlive, ownerPid: acquireOpts.ownerPid });
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        activeOwners.delete(token);
      },
    };
  };

  const noteSuccess = (): number => {
    refreshSwitch();
    cleanStreak += 1;
    if (currentLimit < effectiveMaxLimit && cleanStreak >= promoteAfterCleanStreak) {
      currentLimit = Math.min(effectiveMaxLimit, currentLimit + 1);
      cleanStreak = 0;
      if (currentLimit >= 2) demotedByIssue = false;
    }
    return currentLimit;
  };

  const noteIssue = (reason: string): number => {
    refreshSwitch();
    currentLimit = 1;
    demotedByIssue = true;
    cleanStreak = 0;
    lastDemoteReason = String(reason || 'fallo o aviso en Vids').slice(0, 200);
    lastDemoteAt = Date.now();
    return currentLimit;
  };

  const limit = (): number => {
    refreshSwitch();
    return currentLimit;
  };

  const status = (): VidsLaneStatus => {
    refreshSwitch();
    pruneOrphans();
    return {
      mode: effectiveMode,
      ...(switchFilePath ? { switchPath: switchFilePath } : {}),
      limit: currentLimit,
      initialLimit: effectiveInitialLimit,
      maxLimit: effectiveMaxLimit,
      activeCount: activeSlotsInUse(),
      activeOwners: [...activeOwners.values()].map((e) => e.owner),
      cleanStreak,
      promoteAfterCleanStreak,
      lastDemoteReason,
      lastDemoteAt,
    };
  };

  return { pruneOrphans, busyReason, acquire, noteSuccess, noteIssue, limit, status };
}
