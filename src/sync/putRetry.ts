/**
 * P2.2a (§1 I4, §9 C27, risk 7): a save that fails while the Mac's server restarts (connection refused, or the tunnel's
 * 502/503/504) is retried for about 60 s before the caller falls back to the whole-list GitHub push. A retry
 * happens only while the save is still the newest local change of its doc: when a newer change took over, the answer
 * is null and the caller does nothing more (the newer change saves itself). Any other answer (2xx, 4xx, 500) is
 * returned at once.
 */
export const PUT_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000, 15000, 15000, 15000];
// A restart answers 502/503/504 (the tunnel stays up while the server restarts). 52x/530 mean the tunnel cannot reach
// the Mac at all (asleep, off): no retry, the GitHub fallback runs at once as before.
const RETRY_STATUS = new Set([502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRY_STATUS.has(status);
}

export async function putWithRetry(
  url: string,
  body: string,
  stillWanted: () => boolean,
  opts: {
    delays?: readonly number[];
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<Response | null> {
  const delays = opts.delays ?? PUT_RETRY_DELAYS_MS;
  const doFetch = opts.fetchImpl ?? ((u: string, init?: RequestInit) => fetch(u, init));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let res: Response | null = null;
    let error: unknown = null;
    try {
      res = await doFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    } catch (err) {
      error = err;
    }
    if (res && !isRetryableStatus(res.status)) return res;
    if (attempt >= delays.length) {
      if (res) return res;
      throw error;
    }
    if (!stillWanted()) return null;
    await sleep(delays[attempt]);
    if (!stillWanted()) return null;
  }
}
