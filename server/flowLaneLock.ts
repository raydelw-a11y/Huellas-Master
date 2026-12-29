export interface FlowLaneAcquireOptions {
  isAlive?: () => boolean;
  ownerPid?: number;
}

export interface FlowLaneControllerOptions {
  /** Checks whether an OS process ID still exists (injectable for deterministic tests). */
  isPidAlive?: (pid: number) => boolean;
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

/**
 * Single-lane lock for Google Flow (`:9223`) with orphan-owner pruning (mirrors server/vidsLaneLock.ts).
 * Released ONLY explicitly or when its owning connection/process no longer exists.
 */
export function createFlowLaneController(opts: FlowLaneControllerOptions = {}) {
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  let activeOwner: { owner: string; isAlive?: () => boolean; ownerPid?: number } | null = null;

  const pruneOrphans = () => {
    if (!activeOwner) return;
    const deadByCallback = typeof activeOwner.isAlive === 'function' && activeOwner.isAlive() === false;
    const deadByPid = Number(activeOwner.ownerPid) > 0 && !isPidAlive(Number(activeOwner.ownerPid));
    if (deadByCallback || deadByPid) activeOwner = null;
  };

  const busyReason = (): string => {
    pruneOrphans();
    if (activeOwner) return `hay otro trabajo activo en Google Flow (${activeOwner.owner})`;
    return '';
  };

  const acquire = (
    owner: string,
    acquireOpts: FlowLaneAcquireOptions = {}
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
