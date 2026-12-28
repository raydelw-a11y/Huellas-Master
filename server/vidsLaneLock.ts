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
 * Single-lane lock for Google Vids with orphan-owner pruning (NEVER blind time expiry).
 * An active owner or queued Vids command is released ONLY when explicitly released or when
 * its owning connection/order/process no longer exists.
 */
export function createVidsLaneController(opts: VidsLaneControllerOptions) {
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  let activeOwner: { owner: string; isAlive?: () => boolean; ownerPid?: number } | null = null;

  const isCommandVids = (cmd: VidsLaneCommandLike | undefined): boolean =>
    Boolean(cmd && (cmd.vidsOrder || cmd.prodKind === 'VIDS'));

  const pruneOrphans = () => {
    if (activeOwner) {
      const deadByCallback = typeof activeOwner.isAlive === 'function' && activeOwner.isAlive() === false;
      const deadByPid = Number(activeOwner.ownerPid) > 0 && !isPidAlive(Number(activeOwner.ownerPid));
      if (deadByCallback || deadByPid) activeOwner = null;
    }
    for (const [cmdId, cmd] of opts.pendingCommands.entries()) {
      if (!isCommandVids(cmd)) continue;
      const deadByCallback = typeof cmd.__isOwnerAlive === 'function' && cmd.__isOwnerAlive() === false;
      const deadByProdOrder = Boolean(cmd.prodOrder && opts.isProdOrderAlive && !opts.isProdOrderAlive(cmdId));
      const deadByPid = Number(cmd.ownerPid) > 0 && !isPidAlive(Number(cmd.ownerPid));
      if (deadByCallback || deadByProdOrder || deadByPid) {
        opts.pendingCommands.delete(cmdId);
      }
    }
  };

  const busyReason = (): string => {
    pruneOrphans();
    if (activeOwner) return `hay otro pedido activo en Google Vids (${activeOwner.owner})`;
    for (const cmd of opts.pendingCommands.values()) {
      if (isCommandVids(cmd)) return 'hay otro pedido activo en Google Vids';
    }
    return '';
  };

  const acquire = (
    owner: string,
    acquireOpts: VidsLaneAcquireOptions = {}
  ): { ok: boolean; busyReason?: string; release?: () => void } => {
    const busy = busyReason();
    if (busy) return { ok: false, busyReason: busy };
    const claim = { owner, isAlive: acquireOpts.isAlive, ownerPid: acquireOpts.ownerPid };
    activeOwner = claim;
    return {
      ok: true,
      release: () => {
        if (activeOwner === claim) activeOwner = null;
      },
    };
  };

  return { pruneOrphans, busyReason, acquire };
}
