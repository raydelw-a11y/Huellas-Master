// 12/22/2026: the automatic pushes to GitHub are spaced out while a production runs and the tunnel is up
// (server/githubPushGap.ts): the wait of one push, and the switch. The scheduler that uses it, with its timer and its
// retries, is in githubPushScheduler.test.ts; the last test here checks, by its source, how server.ts is wired to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GITHUB_PUSH_GAP_PRODUCTION_DEFAULT_SEC,
  githubAutoPushGapMs,
  heldPushGoesSooner,
  planGitHubPush,
  productionPushGapSec,
} from '../../server/githubPushGap';
import { SyncFlagsReader } from '../../server/docStore/flags';

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = 1_800_000_000_000;

/** A push asked for `sinceLast` after the last one, in the state given (the usual gap is one minute). */
function plan(o: {
  sinceLast: number;
  production?: boolean;
  tunnel?: boolean;
  now?: boolean;
  result?: boolean;
  retryInMs?: number;
  gapSec?: unknown;
  afterFailure?: boolean;
}) {
  return planGitHubPush({
    nowMs: T0,
    lastAutoPushAtMs: T0 - o.sinceLast,
    now: Boolean(o.now),
    result: Boolean(o.result),
    retryInMs: o.retryInMs,
    baseGapMs: MIN,
    productionRunning: Boolean(o.production),
    tunnelUsable: Boolean(o.tunnel),
    productionGapSec: o.gapSec,
    afterFailure: o.afterFailure,
  });
}

test('pushGap.spacedOutOnlyWhileAProductionRunsAndTheTunnelIsUp', () => {
  const gap = (productionRunning: boolean, tunnelUsable: boolean, productionGapSec?: unknown, baseMs = MIN) =>
    githubAutoPushGapMs({ baseMs, productionRunning, tunnelUsable, productionGapSec });
  // no production: exactly as before, whatever the switch says
  assert.equal(gap(false, true), MIN);
  assert.equal(gap(false, true, 600), MIN);
  // a production running and the Mac reachable through its tunnel: five minutes by default
  assert.equal(GITHUB_PUSH_GAP_PRODUCTION_DEFAULT_SEC, 300);
  assert.equal(gap(true, true), 5 * MIN);
  // the tunnel down: the page on GitHub Pages works on GitHub's copy, so that copy keeps its usual pace
  assert.equal(gap(true, false), MIN);
  assert.equal(gap(true, false, 120), MIN);
  // the switch can only shorten the wait: 60 = as with no production, never under a minute, never over the 5
  assert.equal(gap(true, true, 120), 2 * MIN);
  assert.equal(gap(true, true, 60), MIN);
  assert.equal(productionPushGapSec(5), 60);
  assert.equal(productionPushGapSec(0), 60);
  assert.equal(productionPushGapSec(-30), 60);
  assert.equal(productionPushGapSec(600), 300);
  assert.equal(productionPushGapSec(99999), 300);
  // not set, or not a number: the default, never a push every few milliseconds
  for (const bad of [undefined, null, NaN, '120', {}, Infinity]) assert.equal(productionPushGapSec(bad), 300);
  // never shorter than the usual gap
  assert.equal(gap(true, true, undefined, 10 * MIN), 10 * MIN);
});

test('pushGap.withNoProductionEveryPushWaitsWhatItAlwaysDid', () => {
  // the rule before this change: max(2,5 s — or 0 for a result asked "now" —, the retry's wait, the gap unless "now")
  const before = (o: { sinceLast: number; now?: boolean; result?: boolean; retryInMs?: number }) =>
    Math.max(o.now && o.result ? 0 : 2500, o.retryInMs ?? 0, o.now ? 0 : MIN - o.sinceLast);
  const cases = [
    { sinceLast: 0 },
    { sinceLast: 20 * SEC },
    { sinceLast: 59 * SEC },
    { sinceLast: 10 * MIN },
    { sinceLast: 20 * SEC, now: true },
    { sinceLast: 20 * SEC, now: true, result: true },
    { sinceLast: 20 * SEC, result: true },
    { sinceLast: 20 * SEC, retryInMs: 30 * SEC },
    { sinceLast: 5 * SEC, retryInMs: 15 * MIN },
    { sinceLast: 5 * SEC, retryInMs: 10 * SEC, now: true, result: true },
  ];
  for (const c of cases) {
    for (const state of [{}, { production: true }, { tunnel: true }]) {
      const p = plan({ ...c, ...state });
      assert.equal(p.waitMs, before(c), JSON.stringify({ c, state }));
      assert.equal(p.heldForProduction, false);
    }
  }
});

test('pushGap.aProductionHoldsOnlyTheOrdinaryAutomaticPush', () => {
  const on = { production: true, tunnel: true };
  // a save 30 s after the last push: it waits for the 5 minutes, and the server knows why
  assert.deepEqual(plan({ sinceLast: 30 * SEC, ...on }), { waitMs: 270 * SEC, heldForProduction: true });
  // an hour of a production saving every minute: 12 pushes instead of 60
  let pushes = 0;
  let last = -10 * MIN;
  for (let t = 0; t < 60 * MIN; t += SEC) {
    const p = plan({ sinceLast: t - last, ...on });
    if (t % MIN === 0 && p.waitMs <= 2500) {
      pushes++;
      last = t;
    }
  }
  assert.equal(pushes, 12);
  // 5 minutes already went by: only the 2,5 s that gather saves, nothing held
  assert.deepEqual(plan({ sinceLast: 6 * MIN, ...on }), { waitMs: 2500, heldForProduction: false });
  // asked for "now" (a stage result, the button): the new gap does not slow it down
  assert.deepEqual(plan({ sinceLast: 30 * SEC, now: true, ...on }), { waitMs: 2500, heldForProduction: false });
  assert.deepEqual(plan({ sinceLast: 30 * SEC, now: true, result: true, ...on }), { waitMs: 0, heldForProduction: false });
  assert.deepEqual(plan({ sinceLast: 1 * SEC, now: true, result: true, gapSec: 300, ...on }), { waitMs: 0, heldForProduction: false });
  // the last push did not reach GitHub: the usual minute, whatever the production
  assert.deepEqual(plan({ sinceLast: 30 * SEC, afterFailure: true, ...on }), { waitMs: 30 * SEC, heldForProduction: false });
  assert.deepEqual(plan({ sinceLast: 6 * MIN, afterFailure: true, ...on }), { waitMs: 2500, heldForProduction: false });
  // a retry after a failed push: the wait it had before this change (its own, and the usual gap)
  assert.deepEqual(plan({ sinceLast: 10 * SEC, retryInMs: 30 * SEC, ...on }), { waitMs: 50 * SEC, heldForProduction: false });
  assert.deepEqual(plan({ sinceLast: 90 * SEC, retryInMs: 30 * SEC, ...on }), { waitMs: 30 * SEC, heldForProduction: false });
  // the switch at 60: as with no production
  assert.deepEqual(plan({ sinceLast: 30 * SEC, gapSec: 60, ...on }), { waitMs: 30 * SEC, heldForProduction: false });
});

test('pushGap.theHeldPushGoesOutWhenTheProductionStops', () => {
  const on = { production: true, tunnel: true };
  // a production saved 30 s after the last push: the push is due in 4 min 30 s
  const held = plan({ sinceLast: 30 * SEC, ...on });
  assert.equal(held.heldForProduction, true);
  const dueAtMs = T0 + held.waitMs;
  // still running a minute later: nothing to do, it stays where it was
  const later = T0 + MIN;
  const still = planGitHubPush({ nowMs: later, lastAutoPushAtMs: T0 - 30 * SEC, now: false, result: false, baseGapMs: MIN, productionRunning: true, tunnelUsable: true });
  assert.equal(later + still.waitMs, dueAtMs);
  assert.equal(heldPushGoesSooner({ nowMs: later, dueAtMs, replan: still }), false);
  // the production stops then (finished, «Parar» or an error): the push goes out in 2,5 s, not in 3 min 30 s
  const stopped = planGitHubPush({ nowMs: later, lastAutoPushAtMs: T0 - 30 * SEC, now: false, result: false, baseGapMs: MIN, productionRunning: false, tunnelUsable: true });
  assert.deepEqual(stopped, { waitMs: 2500, heldForProduction: false });
  assert.equal(heldPushGoesSooner({ nowMs: later, dueAtMs, replan: stopped }), true);
  // it stops 10 s after the save instead: the minute since the last push is respected (20 s more), never the 5 minutes
  const soon = planGitHubPush({ nowMs: T0 + 10 * SEC, lastAutoPushAtMs: T0 - 30 * SEC, now: false, result: false, baseGapMs: MIN, productionRunning: false, tunnelUsable: true });
  assert.deepEqual(soon, { waitMs: 20 * SEC, heldForProduction: false });
  assert.equal(heldPushGoesSooner({ nowMs: T0 + 10 * SEC, dueAtMs, replan: soon }), true);
  // the tunnel drops with the production still running: the same, GitHub's copy goes back to its usual pace
  const noTunnel = planGitHubPush({ nowMs: later, lastAutoPushAtMs: T0 - 30 * SEC, now: false, result: false, baseGapMs: MIN, productionRunning: true, tunnelUsable: false });
  assert.equal(heldPushGoesSooner({ nowMs: later, dueAtMs, replan: noTunnel }), true);
  // the switch set to 60 while it waits: the same, with no restart
  const off = planGitHubPush({ nowMs: later, lastAutoPushAtMs: T0 - 30 * SEC, now: false, result: false, baseGapMs: MIN, productionRunning: true, tunnelUsable: true, productionGapSec: 60 });
  assert.equal(heldPushGoesSooner({ nowMs: later, dueAtMs, replan: off }), true);
  // nothing scheduled: nothing to plan again
  assert.equal(heldPushGoesSooner({ nowMs: later, dueAtMs: 0, replan: stopped }), false);
});

test('pushGap.theSwitchIsReadFromConfigWithoutARestart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-gap-'));
  const file = path.join(dir, 'config.json');
  let tick = 0;
  const write = (sync: any) => {
    fs.writeFileSync(file, JSON.stringify({ sync }));
    // another mtime every time, so the reader sees the change at once
    const t = new Date(Date.now() + ++tick * 5000);
    fs.utimesSync(file, t, t);
  };
  write({ docStore: 'on' });
  const reader = new SyncFlagsReader(file);
  assert.equal(reader.read().pushGapProductionSec, undefined, 'not set: the default (5 min) applies');
  assert.equal(plan({ sinceLast: 30 * SEC, production: true, tunnel: true, gapSec: reader.read().pushGapProductionSec }).waitMs, 270 * SEC);
  write({ docStore: 'on', pushGapProductionSec: 60 });
  assert.equal(reader.read().pushGapProductionSec, 60, 'as before the change, with no restart');
  assert.equal(plan({ sinceLast: 30 * SEC, production: true, tunnel: true, gapSec: reader.read().pushGapProductionSec }).waitMs, 30 * SEC);
  // written as text by hand: still the number it says, not a silent 5 minutes
  write({ docStore: 'on', pushGapProductionSec: '60' });
  assert.equal(reader.read().pushGapProductionSec, 60);
  for (const notAWait of ['pronto', 'off', '', null, true, [], {}]) {
    write({ docStore: 'on', pushGapProductionSec: notAWait });
    assert.equal(reader.read().pushGapProductionSec, undefined, `${JSON.stringify(notAWait)} is not a wait: the default`);
  }
  // the other switches are read as before
  write({ docStore: 'on', staleEcho: 'enforce', pushGapProductionSec: 120 });
  assert.equal(reader.read().staleEcho, 'enforce');
  assert.equal(reader.read().docStore, 'on');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pushGap.theServerIsWiredToTheScheduler', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  // every push of the server goes through the tested scheduler, with the server's own gap and retry waits
  assert.match(src, /function scheduleGitHubPush\(retry\?: \{ inMs: number; announce: boolean \}, opts\?: \{ now\?: boolean; result\?: boolean \}\) \{\s*githubPushScheduler\.schedule\(retry, opts\);\s*\}/);
  const wiring = src.slice(src.indexOf('const githubPushScheduler = new GitHubPushScheduler({'), src.indexOf('function scheduleGitHubPush('));
  for (const line of [
    'enabled: () => liveDocs.githubPushEnabled(),',
    'markPending: () => markGitHubPushPending(),',
    'clearPending: () => clearGitHubPushPending(),',
    'push: (o) => syncDocumentariesWithGitHubServer(false, o.result ? { result: true } : undefined),',
    'noteResult: (r, o) => liveDocs.noteGitHubPushResult(r, o),',
    'state: () => productionPushState(),',
    'baseGapMs: GITHUB_AUTO_PUSH_MIN_GAP_MS,',
    'retryBaseMs: GITHUB_PUSH_RETRY_BASE_MS,',
    'retryMaxMs: GITHUB_PUSH_RETRY_MAX_MS,',
  ]) {
    assert.ok(wiring.includes(line), line);
  }
  // a stage result sent at once tells the scheduler how it went; no direct result push is left that does not
  assert.match(src, /function pushStageResultNow\(\) \{\s*return syncDocumentariesWithGitHubServer\(false, \{ result: true \}\)\.then\(\s*\(r\) => \{\s*githubPushScheduler\.noteOutsidePush\(Boolean\(r\?\.synced\)\);\s*return r;\s*\},\s*\(e\) => \{\s*githubPushScheduler\.noteOutsidePush\(false\);\s*throw e;\s*\}\s*\);\s*\}/);
  assert.equal(src.split('syncDocumentariesWithGitHubServer(false, { result: true })').length - 1, 1);
  assert.equal(src.split('pushStageResultNow().catch(() => null);').length - 1, 4);
  // no second scheduler left beside it
  assert.doesNotMatch(src, /githubPushTimer|githubPushGeneration|githubPushRetryMs|githubLastAutoPushAt/);
  assert.match(src, /dataPushDueWithin: \(ms\) => githubPushScheduler\.dueAt\(\) > 0 && githubPushScheduler\.dueAt\(\) - Date\.now\(\) <= ms,/);
  // the probes: "no" until the production module and the tunnel manager exist; the tunnel is asked only in production
  assert.match(src, /let isProductionRunning: \(\) => boolean = \(\) => false;/);
  assert.match(src, /let isTunnelUsable: \(\) => boolean = \(\) => false;/);
  assert.match(src, /isProductionRunning = \(\) => geminiProdHandlers\.anyRunning\(\);/);
  assert.match(src, /isTunnelUsable = \(\) => flowPcManager\.tunnelUsable\(\);/);
  assert.match(src, /tunnelUsable = productionRunning && isTunnelUsable\(\);/);
  assert.match(src, /productionGapSec: liveDocs\.pushGapProductionSec\(\)/);
  // the held push is planned again when the production says it stopped, and every 15 s
  assert.match(src, /onProductionIdle: \(\) => githubPushScheduler\.replanHeld\(\),/);
  assert.match(src, /setInterval\(\(\) => \{\s*try \{\s*githubPushScheduler\.replanHeld\(\);\s*\} catch \{\}\s*\}, 15000\)\.unref\(\);/);
  // the tunnel counts only with an address, a name that exists and a last health check that did not fail
  const mgr = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/flowPcManager.ts'), 'utf8');
  assert.match(mgr, /tunnelUsable: \(\) => Boolean\(activeTunnelUrl\) && activeTunnelResolved && !activeTunnelFailing,/);
  assert.match(mgr, /const st = await checkActiveTunnelHealthy\(\);\s*activeTunnelFailing = !st\.healthy;/);
  assert.match(mgr, /activeTunnelResolved = false;\s*activeTunnelFailing = false;/);
});
