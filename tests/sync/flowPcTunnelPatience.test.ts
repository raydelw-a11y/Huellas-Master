// 12/22/2026: a quick Cloudflare tunnel whose public name never appears (server/flowPcTunnelPatience.ts) and the
// places of server/flowPcManager.ts that must go through it (by their source: the manager only runs inside the server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLOUDFLARED_DEFAULT_METRICS_ADDRS,
  UNRESOLVED_TUNNEL_PATIENCE_MIN,
  mayGiveUpUnresolvedTunnel,
  parseCloudflaredMetricsAddr,
  readyConnectionsOf,
  unresolvedTunnelPatienceMs,
} from '../../server/flowPcTunnelPatience';

const MIN = 60_000;

test('tunnelPatience.growsAndStopsAtHalfAnHour', () => {
  assert.deepEqual([...UNRESOLVED_TUNNEL_PATIENCE_MIN], [3, 6, 12, 30]);
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((s) => unresolvedTunnelPatienceMs(s) / MIN), [3, 6, 12, 30, 30, 30]);
  // nonsense in, the first step out
  assert.equal(unresolvedTunnelPatienceMs(-2), 3 * MIN);
  assert.equal(unresolvedTunnelPatienceMs(Number.NaN), 3 * MIN);
});

test('tunnelPatience.aConnectedTunnelThatNeverResolvedIsKept', () => {
  const never = { everResolved: false, connected: true as const };
  // the first one, as before: about 3 minutes
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 0, ageMs: 2.5 * MIN }), false);
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 0, ageMs: 3 * MIN }), true);
  // the ones after it wait longer: the 12/22 loop gave every tunnel up at 3 minutes
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 1, ageMs: 3.5 * MIN }), false);
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 1, ageMs: 6 * MIN }), true);
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 2, ageMs: 11 * MIN }), false);
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 7, ageMs: 29 * MIN }), false);
  assert.equal(mayGiveUpUnresolvedTunnel({ ...never, streak: 7, ageMs: 30 * MIN }), true);
});

test('tunnelPatience.aLostOrDisconnectedTunnelIsReplacedAsBefore', () => {
  // its name existed and went away: the tunnel is gone, whatever its age
  assert.equal(mayGiveUpUnresolvedTunnel({ everResolved: true, connected: true, streak: 3, ageMs: 10_000 }), true);
  // cloudflared is not connected, or cannot be asked: a new tunnel may connect
  assert.equal(mayGiveUpUnresolvedTunnel({ everResolved: false, connected: false, streak: 3, ageMs: 10_000 }), true);
  assert.equal(mayGiveUpUnresolvedTunnel({ everResolved: false, connected: null, streak: 3, ageMs: 10_000 }), true);
});

test('tunnelPatience.readsCloudflaredAboutItself', () => {
  assert.equal(
    parseCloudflaredMetricsAddr('2026-12-22T16:15:27Z INF Starting metrics server on 127.0.0.1:20241/metrics\n'),
    '127.0.0.1:20241'
  );
  assert.equal(parseCloudflaredMetricsAddr('INF Starting metrics server on localhost:20243/metrics'), 'localhost:20243');
  assert.equal(parseCloudflaredMetricsAddr('INF |  https://some-words-here.trycloudflare.com  |'), '');
  // only this Mac: an address somewhere else is not asked
  assert.equal(parseCloudflaredMetricsAddr('Starting metrics server on 10.0.0.7:20241/metrics'), '');
  assert.equal(CLOUDFLARED_DEFAULT_METRICS_ADDRS[0], '127.0.0.1:20241');
  assert.ok(CLOUDFLARED_DEFAULT_METRICS_ADDRS.every((a) => a.startsWith('127.0.0.1:')));
  assert.equal(readyConnectionsOf({ status: 200, readyConnections: 1, connectorId: 'x' }), true);
  assert.equal(readyConnectionsOf({ status: 503, readyConnections: 0 }), false);
  assert.equal(readyConnectionsOf(null), null);
  assert.equal(readyConnectionsOf({ ok: true }), null);
});

test('tunnelPatience.theManagerGoesThroughIt', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/flowPcManager.ts'), 'utf8');
  // both places that give a tunnel up for its DNS ask first
  assert.match(src, /if \(consecutiveDnsFailures >= 2\) \{[\s\S]{0,200}if \(!\(await mayGiveUpOnTunnelName\(\)\)\) return;/);
  assert.match(src, /if \(again\.dnsFailed && !\(await mayGiveUpOnTunnelName\(\)\)\) return false;/);
  // a tunnel given up before its name existed counts, and the address after it waits for its name
  assert.match(src, /if \(activeTunnelUrl && !activeTunnelResolved\) unresolvedTunnelStreak\+\+;/);
  assert.match(src, /if \(heldEnvelopeUrl && heldEnvelopeUrl === activeTunnelUrl\) return;/);
  assert.match(src, /if \(unresolvedTunnelStreak > 0\) \{[\s\S]{0,260}heldEnvelopeUrl = activeTunnelUrl;/);
});
