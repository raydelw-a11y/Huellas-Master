/**
 * The scheduler of the automatic push of the documentaries to GitHub. It was the body of scheduleGitHubPush() in
 * server.ts, moved here as it was (12/22/2026) so that its timer, its retries and its pending marker can be tested
 * with a clock of the test's own; server.ts only gives it the push itself and the things it reads.
 *
 * Its rules, unchanged: a push waits 2,5 s to gather saves and at least a minute since the previous one; a push
 * asked for "now" does not wait for the minute; a failed push is tried again on its own (30 s, then twice as long
 * each time up to the cap, never sooner than the minute); a push scheduled later replaces the one that was waiting.
 *
 * What is new (server/githubPushGap.ts): while a production runs and the Mac's tunnel can be reached, an ordinary
 * automatic push waits longer since the previous one. That longer wait is only for a GitHub that is up to date: once
 * a push has not reached GitHub (it failed, was put off or was held on purpose) every push goes at its usual time
 * until one gets through.
 */
import { heldPushGoesSooner, planGitHubPush, type ProductionPushState } from './githubPushGap';

export interface GitHubPushOpts {
  now?: boolean;
  result?: boolean;
}
export interface GitHubPushOutcome {
  synced?: boolean;
  error?: string;
  hold?: boolean;
  deferred?: boolean;
}
export interface GitHubPushSchedulerDeps {
  /** a server without the GitHub sync neither pushes nor leaves a pending marker */
  enabled: () => boolean;
  /** the marker on disk that makes a restart push what was waiting */
  markPending: () => void;
  clearPending: () => void;
  /** the push itself */
  push: (o: { result: boolean }) => Promise<GitHubPushOutcome | null | undefined>;
  /** J20: failed pushes are counted for the github-push-failing alert */
  noteResult: (r: { synced: boolean; error?: string }, o: { retry: boolean }) => void;
  /** is a production running, is the tunnel up, the switch (read at every schedule) */
  state: () => ProductionPushState;
  baseGapMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: any) => void;
  log?: (line: string) => void;
  warn?: (...args: any[]) => void;
}

export class GitHubPushScheduler {
  private timer: unknown = null;
  /** when the scheduled push fires (0 = none) */
  private dueAtMs = 0;
  private lastAutoPushAtMs = 0;
  /** the wait before the next retry of the current episode (0: no push failed since the last success) */
  private retryMs = 0;
  /** bumped by every scheduled push: an attempt whose push is no longer the newest one neither retries nor un-marks */
  private generation = 0;
  /** the scheduled push waits only because of the production gap (and what it was asked with) */
  private held: { opts?: GitHubPushOpts } | null = null;
  /** the last push that finished did not reach GitHub: no production gap until one does */
  private unsynced = false;

  constructor(private readonly deps: GitHubPushSchedulerDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** P4 §5: when the scheduled data push fires (0 = none), so missing voice rides with it. */
  dueAt(): number {
    return this.dueAtMs;
  }

  private plan(o: { now: boolean; result: boolean; retryInMs?: number }) {
    return planGitHubPush({
      nowMs: this.now(),
      lastAutoPushAtMs: this.lastAutoPushAtMs,
      now: o.now,
      result: o.result,
      retryInMs: o.retryInMs,
      baseGapMs: this.deps.baseGapMs,
      afterFailure: this.unsynced,
      ...this.deps.state(),
    });
  }

  schedule(retry?: { inMs: number; announce: boolean }, opts?: GitHubPushOpts): void {
    const d = this.deps;
    if (!d.enabled()) return;
    if (this.timer) (d.clearTimer ?? clearTimeout)(this.timer as any);
    d.markPending();
    const generation = ++this.generation;
    const isRetry = retry !== undefined;
    const plan = this.plan({ now: Boolean(opts?.now), result: Boolean(opts?.result), retryInMs: retry?.inMs });
    const waitMs = plan.waitMs;
    this.held = plan.heldForProduction ? { opts } : null;
    this.dueAtMs = this.now() + waitMs;
    if (retry?.announce) {
      // once per episode (the later retries are silent; GitHubHealth logs the error once per kind and the recovery)
      const span = (ms: number) => (ms >= 60000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`);
      (d.log ?? console.log)(
        `[CloudSync] la subida a GitHub se reintenta sola en ${span(waitMs)} (luego cada vez más espaciada, hasta ${span(d.retryMaxMs)})`
      );
    }
    const warn = d.warn ?? console.warn;
    this.timer = (d.setTimer ?? setTimeout)(() => {
      this.dueAtMs = 0;
      this.held = null;
      this.lastAutoPushAtMs = this.now();
      let attempt: Promise<GitHubPushOutcome | null | undefined>;
      try {
        attempt = d.push({ result: Boolean(opts?.result) });
      } catch (e) {
        attempt = Promise.reject(e);
      }
      attempt
        .then(
          (r) => ({ synced: Boolean(r?.synced), error: r?.error, hold: Boolean(r?.hold), deferred: Boolean(r?.deferred) }),
          (e) => {
            warn('[CloudSync] Auto push warning:', e?.message || e);
            return { synced: false, error: String(e?.message || e), hold: false, deferred: false };
          }
        )
        .then((r) => {
          this.unsynced = !r.synced;
          if (r.deferred) {
            if (generation === this.generation) {
              this.schedule({ inMs: 10000, announce: false }, { now: true, result: opts?.result });
            } else {
              this.replanHeld();
            }
            return;
          }
          // J20: failed pushes are counted (github-push-failing after 3 in a row or a marker older than 15 min); a retry
          // is not one more push in a row (a minute without network must not alert), only the marker's age counts for it
          try {
            d.noteResult({ synced: r.synced, error: r.error }, { retry: isRetry });
          } catch (e: any) {
            warn('[CloudSync] Auto push warning:', e?.message || e);
          }
          if (r.synced) {
            this.retryMs = 0;
            d.clearPending();
            // a push scheduled while this one ran (a save meanwhile) still has to go up, also after a restart
            if (generation !== this.generation) d.markPending();
            return;
          }
          // a deliberate hold waits for its own trigger; a newer push scheduled meanwhile (a save, the unpause, a pull)
          // runs instead and retries on its own — at its usual time now that this one did not get through
          if (r.hold || generation !== this.generation) {
            this.replanHeld();
            return;
          }
          const firstRetry = this.retryMs === 0;
          this.retryMs = firstRetry ? d.retryBaseMs : Math.min(this.retryMs * 2, d.retryMaxMs);
          this.schedule({ inMs: this.retryMs, announce: firstRetry });
        })
        .catch((e) => warn('[CloudSync] Auto push warning:', e?.message || e));
    }, waitMs);
  }

  /**
   * A push made outside the scheduler (a stage result sent at once) says how it went: one that GitHub did not take
   * must not leave the next ordinary push waiting out a production.
   */
  noteOutsidePush(synced: boolean): void {
    this.unsynced = !synced;
    if (!synced) this.replanHeld();
  }

  /**
   * A push held back by the production goes out at its usual time as soon as the reason ends: the production stopped,
   * the tunnel dropped, the switch was changed, or a push did not get through. Nothing held: nothing done.
   */
  replanHeld(): void {
    const held = this.held;
    if (!held || this.dueAtMs <= 0) return;
    const replan = this.plan({ now: false, result: Boolean(held.opts?.result) });
    if (heldPushGoesSooner({ nowMs: this.now(), dueAtMs: this.dueAtMs, replan })) this.schedule(undefined, held.opts);
  }
}
