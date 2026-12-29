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
}

export interface VidsLaneStatus {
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
  const initialLimit = Math.max(1, Math.min(3, Math.floor(Number(opts.initialLimit) || 1)));
  const maxLimit = Math.max(initialLimit, Math.min(3, Math.floor(Number(opts.maxLimit) || initialLimit)));
  const promoteAfterCleanStreak = Math.max(1, Math.floor(Number(opts.promoteAfterCleanStreak) || 4));

  let currentLimit = initialLimit;
  let cleanStreak = 0;
  let lastDemoteReason = '';
  let lastDemoteAt = 0;
  const activeOwners = new Map<symbol, { owner: string; isAlive?: () => boolean; ownerPid?: number }>();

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
    cleanStreak += 1;
    if (currentLimit < maxLimit && cleanStreak >= promoteAfterCleanStreak) {
      currentLimit = Math.min(maxLimit, currentLimit + 1);
      cleanStreak = 0;
    }
    return currentLimit;
  };

  const noteIssue = (reason: string): number => {
    currentLimit = 1;
    cleanStreak = 0;
    lastDemoteReason = String(reason || 'fallo o aviso en Vids').slice(0, 200);
    lastDemoteAt = Date.now();
    return currentLimit;
  };

  const limit = (): number => currentLimit;

  const status = (): VidsLaneStatus => {
    pruneOrphans();
    return {
      limit: currentLimit,
      initialLimit,
      maxLimit,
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
