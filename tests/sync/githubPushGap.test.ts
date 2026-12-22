// 12/22/2026: the automatic pushes to GitHub are spaced out while a production runs and the tunnel is up
// (server/githubPushGap.ts). The wait of every push is decided by planGitHubPush, the function the server calls, so
// these are the server's own numbers; the last test checks, by its source, that server.ts goes through it.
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
  assert.equal(gap(true, false, 600), MIN);
  // the switch: another wait, 60 = as with no production, never under a minute
  assert.equal(gap(true, true, 600), 10 * MIN);
  assert.equal(gap(true, true, 60), MIN);
  assert.equal(productionPushGapSec(5), 60);
  // never over 10 minutes: a push pending for 15 raises the «github-push-failing» alert
  assert.equal(productionPushGapSec(99999), 600);
  assert.ok(productionPushGapSec(99999) * 1000 < 15 * MIN);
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
  assert.deepEqual(plan({ sinceLast: 1 * SEC, now: true, result: true, gapSec: 600, ...on }), { waitMs: 0, heldForProduction: false });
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
  write({ docStore: 'on', pushGapProductionSec: 'pronto' });
  assert.equal(reader.read().pushGapProductionSec, undefined, 'a text is not a wait: the default');
  // the other switches are read as before
  write({ docStore: 'on', staleEcho: 'enforce', pushGapProductionSec: 120 });
  assert.equal(reader.read().staleEcho, 'enforce');
  assert.equal(reader.read().docStore, 'on');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pushGap.theServerGoesThroughIt', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function scheduleGitHubPush('), src.indexOf('function scheduleGitHubPush(') + 1400);
  // every push is planned by the tested function, with what it was asked and the state of this moment
  assert.match(fn, /const plan = planGitHubPush\(\{\s*nowMs: Date\.now\(\),\s*lastAutoPushAtMs: githubLastAutoPushAt,\s*now: Boolean\(opts\?\.now\),\s*result: Boolean\(opts\?\.result\),\s*retryInMs: retry\?\.inMs,\s*baseGapMs: GITHUB_AUTO_PUSH_MIN_GAP_MS,\s*\.\.\.productionPushState\(\),\s*\}\);/);
  assert.match(fn, /const waitMs = plan\.waitMs;\s*githubPushHeld = plan\.heldForProduction \? \{ opts \} : null;\s*githubPushDueAt = Date\.now\(\) \+ waitMs;/);
  assert.doesNotMatch(fn, /GITHUB_AUTO_PUSH_MIN_GAP_MS - Date\.now\(\)/, 'no second rule beside the tested one');
  // the probes: "no" until the production module and the tunnel manager exist; the tunnel is asked only in production
  assert.match(src, /let isProductionRunning: \(\) => boolean = \(\) => false;/);
  assert.match(src, /let isTunnelUsable: \(\) => boolean = \(\) => false;/);
  assert.match(src, /isProductionRunning = \(\) => geminiProdHandlers\.anyRunning\(\);/);
  assert.match(src, /isTunnelUsable = \(\) => flowPcManager\.tunnelUsable\(\);/);
  assert.match(src, /tunnelUsable = productionRunning && isTunnelUsable\(\);/);
  assert.match(src, /productionGapSec: liveDocs\.pushGapProductionSec\(\)/);
  // the held push is planned again when the production says it stopped, and every 15 s while one is held
  assert.match(src, /onProductionIdle: \(\) => replanHeldGitHubPush\(\),/);
  assert.match(src, /setInterval\(\(\) => \{\s*try \{\s*replanHeldGitHubPush\(\);\s*\} catch \{\}\s*\}, 15000\)\.unref\(\);/);
  assert.match(src, /if \(heldPushGoesSooner\(\{ nowMs, dueAtMs: githubPushDueAt, replan \}\)\) scheduleGitHubPush\(undefined, held\.opts\);/);
  const mgr = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server/flowPcManager.ts'), 'utf8');
  assert.match(mgr, /tunnelUsable: \(\) => Boolean\(activeTunnelUrl\) && activeTunnelResolved,/);
});
