/**
 * When the automatic push of the documentaries to GitHub goes out.
 *
 * 12/22/2026: while a production runs (Gemini / Flow / Vids, server/geminiProduction.ts) the documentary is saved
 * about once a minute, and every save asked for a push 60 seconds after the last one. Each of those pushes downloads
 * the file from GitHub (13 MB with 25 documentaries), parses it, reads the 25 documentaries, serializes the whole list
 * twice to compare, builds the public JSON and uploads it again: some 150-200 MB of short-lived memory, 26 MB of
 * network and a GitHub Pages build, sixty times an hour, for a copy nobody is waiting for: with the Mac on and its
 * tunnel reachable, the iPhone reads the Mac, not GitHub. So while a production runs AND the tunnel's name exists the
 * automatic pushes are spaced out. With the tunnel down the page on GitHub Pages works on GitHub's copy, so the
 * pushes keep their usual pace (a copy that falls further behind would make its saves staler).
 *
 * What does not change: a push asked for "now" (a stage result, the button) never waits for a gap; a retry after a
 * failed push keeps its wait; once a push has not reached GitHub every push goes at its usual time until one gets
 * through (server/githubPushScheduler.ts); and a push held back goes out at its usual time as soon as the reason ends
 * (the production stops, the tunnel drops, the switch is changed).
 *
 * `sync.pushGapProductionSec` in data/config.json changes the wait without a restart (60 = as before this change).
 * It can only shorten it: 5 minutes is the most. The «github-push-failing» alert looks at how long a push has been
 * pending (15 min): with 5 minutes of them spent waiting on purpose, a GitHub that stops answering is reported after
 * some 10 minutes of failures instead of 15.
 */
export const GITHUB_PUSH_GAP_PRODUCTION_DEFAULT_SEC = 300;
export const GITHUB_PUSH_GAP_PRODUCTION_MIN_SEC = 60;
export const GITHUB_PUSH_GAP_PRODUCTION_MAX_SEC = 300;
/** Several saves in a row go up as one push. */
export const GITHUB_PUSH_GATHER_MS = 2500;

/** The configured wait in seconds: the default when it is not set or is not a number, never outside 1 – 5 min. */
export function productionPushGapSec(flag: unknown): number {
  const n = typeof flag === 'number' && Number.isFinite(flag) ? Math.round(flag) : GITHUB_PUSH_GAP_PRODUCTION_DEFAULT_SEC;
  return Math.max(GITHUB_PUSH_GAP_PRODUCTION_MIN_SEC, Math.min(GITHUB_PUSH_GAP_PRODUCTION_MAX_SEC, n));
}

/** What decides the gap at this moment. */
export interface ProductionPushState {
  /** a production is running (any documentary) */
  productionRunning: boolean;
  /** the Mac's tunnel is up and its public name has been seen to exist */
  tunnelUsable: boolean;
  /** `sync.pushGapProductionSec` as the file has it (undefined = not set) */
  productionGapSec?: unknown;
}

/**
 * The gap between two automatic pushes: the usual one, or the longer one while a production runs and the Mac can be
 * reached through its tunnel (never shorter than the usual one).
 */
export function githubAutoPushGapMs(o: ProductionPushState & { baseMs: number }): number {
  if (!o.productionRunning || !o.tunnelUsable) return o.baseMs;
  return Math.max(o.baseMs, productionPushGapSec(o.productionGapSec) * 1000);
}

export interface GitHubPushPlan {
  /** how long from now the push goes out */
  waitMs: number;
  /** true when only the production gap makes it wait longer than it would have */
  heldForProduction: boolean;
}

/**
 * How long a push asked for at `nowMs` waits. With no production (or no tunnel) this is the rule the server always
 * had: 2,5 s to gather saves (none for a result asked "now"), a retry's own wait, and the gap since the last push
 * unless it is asked "now". The production gap only ever applies to an ordinary automatic push.
 */
export function planGitHubPush(
  o: ProductionPushState & {
    nowMs: number;
    /** when the last automatic push started (0 = none yet) */
    lastAutoPushAtMs: number;
    /** asked for "now" (a stage result, the button): no gap */
    now: boolean;
    /** a result in hand: with "now", not even the gathering wait */
    result: boolean;
    /** a retry after a failed push: its own wait (undefined = not a retry) */
    retryInMs?: number;
    /** the usual gap between two automatic pushes */
    baseGapMs: number;
    /** the last push that finished did not reach GitHub: no production gap until one does */
    afterFailure?: boolean;
  }
): GitHubPushPlan {
  const minWait = o.now && o.result ? 0 : GITHUB_PUSH_GATHER_MS;
  const isRetry = o.retryInMs !== undefined;
  const usualGapWait = o.now ? 0 : o.lastAutoPushAtMs + o.baseGapMs - o.nowMs;
  const usualWaitMs = Math.max(minWait, o.retryInMs ?? 0, usualGapWait);
  if (o.now || isRetry || o.afterFailure) return { waitMs: usualWaitMs, heldForProduction: false };
  const gapMs = githubAutoPushGapMs({ ...o, baseMs: o.baseGapMs });
  const waitMs = Math.max(minWait, o.lastAutoPushAtMs + gapMs - o.nowMs);
  return { waitMs, heldForProduction: waitMs > usualWaitMs };
}

/**
 * A push held back by the production is planned again once it could go out more than a second sooner: the
 * production stopped, the tunnel dropped, or the switch was changed.
 */
export function heldPushGoesSooner(o: { nowMs: number; dueAtMs: number; replan: GitHubPushPlan }): boolean {
  return o.dueAtMs > 0 && o.nowMs + o.replan.waitMs < o.dueAtMs - 1000;
}
