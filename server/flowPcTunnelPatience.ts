/**
 * How long a quick Cloudflare tunnel whose public name has not appeared yet is kept before another one is asked for.
 *
 * 12/22/2026: for a while Cloudflare did not publish the names of new quick tunnels. cloudflared was connected (its
 * own /ready said so, one connection registered) but the …trycloudflare.com name did not exist, not even on the
 * zone's own name servers. The health check gave each tunnel up after about 3 minutes and asked for a new one, which
 * got another name that did not exist either: 20 tunnels an hour, each with its new address pushed to GitHub (a
 * commit and a Pages build every 3 minutes), and a name that was only late could never catch up because its tunnel
 * was gone by then. A new tunnel cannot fix a name that is not published: while cloudflared is connected, a tunnel
 * that has never resolved is kept longer each time, and the address of a tunnel made after one that never resolved
 * is published only once it resolves (server/flowPcManager.ts).
 */

/** Minutes a never-resolved tunnel is kept, by how many tunnels in a row never resolved before it. */
export const UNRESOLVED_TUNNEL_PATIENCE_MIN: readonly number[] = [3, 6, 12, 30];

export function unresolvedTunnelPatienceMs(streak: number): number {
  const steps = UNRESOLVED_TUNNEL_PATIENCE_MIN;
  const i = Math.max(0, Math.min(steps.length - 1, Math.floor(Number(streak) || 0)));
  return steps[i] * 60_000;
}

/**
 * May a tunnel whose name public DNS does not find be given up for another one?
 *  · its name existed before and went away: yes (the tunnel is gone);
 *  · cloudflared is not connected, or that cannot be told: yes (as before: a new tunnel may connect);
 *  · connected and never resolved: only after the patience for this streak.
 */
export function mayGiveUpUnresolvedTunnel(o: {
  everResolved: boolean;
  connected: boolean | null;
  ageMs: number;
  streak: number;
}): boolean {
  if (o.everResolved) return true;
  if (o.connected !== true) return true;
  return o.ageMs >= unresolvedTunnelPatienceMs(o.streak);
}

/** cloudflared's own metrics address, from the line it prints when it starts («Starting metrics server on …/metrics»). */
export function parseCloudflaredMetricsAddr(text: string): string {
  const m = String(text || '').match(/metrics server on ((?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5})\/metrics/i);
  return m ? m[1] : '';
}

/** Where cloudflared listens when the line above was not seen: it takes the first free port of these. */
export const CLOUDFLARED_DEFAULT_METRICS_ADDRS: readonly string[] = [
  '127.0.0.1:20241',
  '127.0.0.1:20242',
  '127.0.0.1:20243',
  '127.0.0.1:20244',
  '127.0.0.1:20245',
];

/** `readyConnections > 0` from the body of cloudflared's /ready (200 or 503); null when the body is something else. */
export function readyConnectionsOf(body: unknown): boolean | null {
  const n = (body as { readyConnections?: unknown } | null)?.readyConnections;
  return typeof n === 'number' && Number.isFinite(n) ? n > 0 : null;
}
