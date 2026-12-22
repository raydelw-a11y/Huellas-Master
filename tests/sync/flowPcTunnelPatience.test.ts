// 12/22/2026: a quick Cloudflare tunnel whose public name never appears (server/flowPcTunnelPatience.ts) and the
// places of server/flowPcManager.ts that must go through it (by their source: the manager only runs inside the server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLOUDFLARED_DEFAULT_METRICS_ADDRS,
  TUNNEL_RATE_LIMITED_BACKOFF_SEC,
  TUNNEL_SPAWN_BACKOFF_SEC,
  UNRESOLVED_TUNNEL_PATIENCE_MIN,
  cloudflaredSaysRateLimited,
  mayGiveUpUnresolvedTunnel,
  parseCloudflaredMetricsAddr,
  readyConnectionsOf,
  tunnelSpawnBackoffMs,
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

test('tunnelPatience.aRefusedTunnelIsNotAskedForEverySixSeconds', () => {
  // an end without an address: 6 s, 30 s, 2, 5, 15 and then 30 minutes
  assert.deepEqual([...TUNNEL_SPAWN_BACKOFF_SEC], [6, 30, 120, 300, 900, 1800]);
  assert.equal(tunnelSpawnBackoffMs(1), 6_000);
  assert.equal(tunnelSpawnBackoffMs(2), 30_000);
  assert.equal(tunnelSpawnBackoffMs(3), 2 * MIN);
  assert.equal(tunnelSpawnBackoffMs(6), 30 * MIN);
  assert.equal(tunnelSpawnBackoffMs(40), 30 * MIN);
  // never shorter than the old 6 seconds, whatever comes in
  for (const n of [0, -3, NaN, 1.7]) assert.equal(tunnelSpawnBackoffMs(n as number), 6_000);
  // Cloudflare's request limit: long from the first time
  assert.deepEqual([...TUNNEL_RATE_LIMITED_BACKOFF_SEC], [900, 1800]);
  assert.equal(tunnelSpawnBackoffMs(1, true), 15 * MIN);
  assert.equal(tunnelSpawnBackoffMs(2, true), 30 * MIN);
  assert.equal(tunnelSpawnBackoffMs(9, true), 30 * MIN);
  // one hour of refusals: 3 requests instead of 600
  let t = 0;
  let asked = 0;
  for (let n = 1; t < 60 * MIN; n++) {
    asked++;
    t += tunnelSpawnBackoffMs(n, true);
  }
  assert.equal(asked, 3);
});

test('tunnelPatience.cloudflaredSayingItWasTheLimit', () => {
  // as cloudflared prints it when the quick-tunnel request is refused (12/22/2026)
  assert.equal(
    cloudflaredSaysRateLimited(
      'ERR Error unmarshaling QuickTunnel response: error code: 1015 error="invalid character \'e\' looking for beginning of value" status_code="429 Too Many Requests"'
    ),
    true
  );
  assert.equal(cloudflaredSaysRateLimited('error code: 1015'), true);
  // cloudflared 2026.11.0, as the server met it on 12/22/2026 (it was logged as «sin motivo conocido»)
  assert.equal(cloudflaredSaysRateLimited('ERR quick tunnel provisioning failed with status 429'), true);
  assert.equal(cloudflaredSaysRateLimited('failed to unmarshal quick Tunnel: invalid character \'e\' looking for beginning of value'), true);
  // another refusal is not the request limit: it keeps the step-by-step wait
  assert.equal(cloudflaredSaysRateLimited('ERR quick tunnel provisioning failed with status 500'), false);
  assert.equal(cloudflaredSaysRateLimited('failed to request quick Tunnel: dial tcp: lookup api.trycloudflare.com: no such host'), false);
  // an HTML error page read as JSON (a 5xx of Cloudflare) is not the request limit either
  assert.equal(cloudflaredSaysRateLimited('failed to unmarshal quick Tunnel: invalid character \'<\' looking for beginning of value'), false);
  assert.equal(cloudflaredSaysRateLimited('failed to unmarshal quick Tunnel: unexpected end of JSON input'), false);
  assert.equal(cloudflaredSaysRateLimited('failed: Too Many Requests'), true);
  // ordinary lines are not it: a start line, a tunnel address, a port or a time with those digits
  assert.equal(cloudflaredSaysRateLimited('INF Starting metrics server on 127.0.0.1:20241/metrics'), false);
  assert.equal(cloudflaredSaysRateLimited('INF |  https://some-words-here.trycloudflare.com  |'), false);
  assert.equal(cloudflaredSaysRateLimited('2026-12-22T17:14:29Z INF Registered tunnel connection connIndex=0 ip=198.41.200.429'), false);
  assert.equal(cloudflaredSaysRateLimited(''), false);
});

test('tunnelPatience.theManagerWaitsBeforeAskingAgain', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/flowPcManager.ts'), 'utf8');
  // no fixed 6-second relaunch left: both ends of a run go through the same wait
  assert.doesNotMatch(src, /ensureCloudflaredRunning\(false\);\s*\}, 6000\);/);
  assert.match(src, /proc\.on\('close', \(\) => \{[\s\S]{0,160}restartLater\(\);/);
  assert.match(src, /proc\.on\('error', \(\) => \{[\s\S]{0,160}restartLater\(\);/);
  // a run without an address counts and waits by the table; one with its address clears the count
  assert.match(src, /if \(!gaveAddress\) \{\s*tunnelSpawnFailStreak\+\+;\s*waitMs = tunnelSpawnBackoffMs\(tunnelSpawnFailStreak, rateLimited\);/);
  assert.match(src, /gaveAddress = true;\s*tunnelSpawnFailStreak = 0;\s*tunnelSpawnNotBeforeMs = 0;/);
  // every caller waits for the same moment: nothing is launched before it
  assert.match(src, /if \(cloudflaredProc\) return;\s*const spawnWaitMs = tunnelSpawnNotBeforeMs - Date\.now\(\);\s*if \(spawnWaitMs > 0\) \{[\s\S]{0,420}return;\s*\}\s*cloudflaredMetricsAddr = '';/);
});
