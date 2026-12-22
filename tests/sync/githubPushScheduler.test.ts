// 12/22/2026: the scheduler of the automatic push to GitHub (server/githubPushScheduler.ts), run with a clock and
// timers of the test's own. Two things are proven here: that with no production (or no tunnel) it does exactly what
// the function it replaced did — that function is kept below, as it was, to compare push by push — and what the
// production gap does and does not do (failures, pushes put off, a production stopping, a tunnel that comes and goes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubPushScheduler, type GitHubPushSchedulerDeps } from '../../server/githubPushScheduler';

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = 1_800_000_000_000;
/** how long a push takes to answer */
const PUSH_MS = 3 * SEC;

type Outcome = 'ok' | 'fail' | 'hold' | 'deferred' | 'throw';
type Deps = Required<GitHubPushSchedulerDeps>;
interface Sched {
  schedule(retry?: { inMs: number; announce: boolean }, opts?: { now?: boolean; result?: boolean }): void;
  replanHeld?(): void;
  noteOutsidePush?(synced: boolean): void;
  dueAt?(): number;
}

/** scheduleGitHubPush() of server.ts as it was before 12/22/2026 (commit d926de808), on the same injected clock. */
class SchedulerBefore implements Sched {
  private timer: any = null;
  private last = 0;
  private retryMs = 0;
  private generation = 0;
  constructor(private readonly d: Deps) {}
  schedule(retry?: { inMs: number; announce: boolean }, opts?: { now?: boolean; result?: boolean }) {
    const d = this.d;
    if (!d.enabled()) return;
    if (this.timer) d.clearTimer(this.timer);
    d.markPending();
    const generation = ++this.generation;
    const isRetry = retry !== undefined;
    const minWait = opts?.now && opts?.result ? 0 : 2500;
    const gapWait = opts?.now ? 0 : this.last + d.baseGapMs - d.now();
    const waitMs = Math.max(minWait, retry?.inMs ?? 0, gapWait);
    this.timer = d.setTimer(() => {
      this.last = d.now();
      d.push({ result: Boolean(opts?.result) })
        .then(
          (r: any) => ({ synced: Boolean(r?.synced), error: r?.error, hold: Boolean(r?.hold), deferred: Boolean(r?.deferred) }),
          (e: any) => ({ synced: false, error: String(e?.message || e), hold: false, deferred: false })
        )
        .then((r) => {
          if (r.deferred) {
            if (generation === this.generation) this.schedule({ inMs: 10000, announce: false }, { now: true, result: opts?.result });
            return;
          }
          d.noteResult({ synced: r.synced, error: r.error }, { retry: isRetry });
          if (r.synced) {
            this.retryMs = 0;
            d.clearPending();
            if (generation !== this.generation) d.markPending();
            return;
          }
          if (r.hold || generation !== this.generation) return;
          const firstRetry = this.retryMs === 0;
          this.retryMs = firstRetry ? d.retryBaseMs : Math.min(this.retryMs * 2, d.retryMaxMs);
          this.schedule({ inMs: this.retryMs, announce: firstRetry });
        });
    }, waitMs);
  }
}

/** A scheduler in a world with its own clock: nothing here waits for real time. */
function world(kind: 'now' | 'before', outcomeOf: (pushIndex: number, atMs: number) => Outcome, o: { watch?: boolean; enabled?: boolean } = {}) {
  let t = T0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimer = (fn: () => void, ms: number) => {
    const id = ++seq;
    timers.set(id, { at: t + Math.max(0, ms), fn });
    return id;
  };
  const clearTimer = (id: any) => {
    timers.delete(id);
  };
  const pushes: Array<{ at: number; result: boolean }> = [];
  const notes: string[] = [];
  const marks: string[] = [];
  let pending = false;
  const state = { productionRunning: false, tunnelUsable: false, productionGapSec: undefined as unknown };
  const deps: Deps = {
    enabled: () => o.enabled !== false,
    markPending: () => {
      pending = true;
    },
    clearPending: () => {
      pending = false;
    },
    push: (p) =>
      new Promise((resolve, reject) => {
        const out = outcomeOf(pushes.length, t - T0);
        pushes.push({ at: t - T0, result: p.result });
        setTimer(() => {
          if (out === 'throw') reject(new Error('fetch failed'));
          else if (out === 'ok') resolve({ synced: true });
          else if (out === 'hold') resolve({ synced: false, hold: true });
          else if (out === 'deferred') resolve({ synced: false, deferred: true });
          else resolve({ synced: false, error: 'fetch failed' });
        }, PUSH_MS);
      }),
    noteResult: (r, n) => {
      notes.push(`${t - T0}:${r.synced ? 'ok' : 'fail'}:${n.retry ? 'retry' : 'first'}`);
    },
    state: () => state,
    baseGapMs: MIN,
    retryBaseMs: 30 * SEC,
    retryMaxMs: 15 * MIN,
    now: () => t,
    setTimer,
    clearTimer,
    log: (line) => {
      marks.push(line);
    },
    warn: () => {},
  };
  const s: Sched = kind === 'now' ? new GitHubPushScheduler(deps) : new SchedulerBefore(deps);
  if (o.watch) {
    // server.ts: a held push is looked at every 15 s
    const tick = () => {
      s.replanHeld?.();
      setTimer(tick, 15 * SEC);
    };
    setTimer(tick, 15 * SEC);
  }
  const settle = () => new Promise<void>((r) => setImmediate(r));
  /** runs the clock up to `ms` after the start, firing every timer that is due, in order */
  async function at(ms: number) {
    const target = T0 + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, x] of timers) {
        if (x.at <= target && (!next || x.at < next.at || (x.at === next.at && id < next.id))) next = { id, ...x };
      }
      if (!next) break;
      timers.delete(next.id);
      t = Math.max(t, next.at);
      next.fn();
      await settle();
    }
    t = Math.max(t, target);
    await settle();
  }
  return { s, state, pushes, notes, marks, at, isPending: () => pending, timerCount: () => timers.size };
}
const times = (w: { pushes: Array<{ at: number }> }) => w.pushes.map((p) => p.at / SEC);
const allOk = () => 'ok' as Outcome;

/** numbers that look random and are the same on every run */
function lcg(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 0x100000000;
  };
}

interface Step {
  at: number;
  do: 'save' | 'now' | 'result' | 'resultOnly' | 'production' | 'tunnel';
  on?: boolean;
}
function script(seed: number, o: { toggles: boolean }): { steps: Step[]; outcomes: Outcome[]; end: number } {
  const rnd = lcg(seed);
  const steps: Step[] = [];
  let at = 0;
  for (let i = 0; i < 70; i++) {
    // bursts of saves seconds apart, and quiet stretches of minutes
    at += rnd() < 0.6 ? Math.round(rnd() * 20 * SEC) : Math.round(rnd() * 4 * MIN);
    const k = rnd();
    if (o.toggles && k < 0.08) steps.push({ at, do: 'production', on: rnd() < 0.5 });
    else if (o.toggles && k < 0.2) steps.push({ at, do: 'tunnel', on: rnd() < 0.6 });
    else if (k < 0.3) steps.push({ at, do: 'now' });
    else if (k < 0.38) steps.push({ at, do: 'result' });
    else if (k < 0.42) steps.push({ at, do: 'resultOnly' });
    else steps.push({ at, do: 'save' });
  }
  const outcomes: Outcome[] = [];
  for (let i = 0; i < 400; i++) {
    const k = rnd();
    outcomes.push(k < 0.7 ? 'ok' : k < 0.85 ? 'fail' : k < 0.9 ? 'throw' : k < 0.95 ? 'hold' : 'deferred');
  }
  return { steps, outcomes, end: at };
}
async function play(w: ReturnType<typeof world>, steps: Step[], fixed: { production?: boolean; tunnel?: boolean } = {}) {
  if (fixed.production !== undefined) w.state.productionRunning = fixed.production;
  if (fixed.tunnel !== undefined) w.state.tunnelUsable = fixed.tunnel;
  for (const st of steps) {
    await w.at(st.at);
    if (st.do === 'save') w.s.schedule();
    else if (st.do === 'now') w.s.schedule(undefined, { now: true });
    else if (st.do === 'result') w.s.schedule(undefined, { now: true, result: true });
    else if (st.do === 'resultOnly') w.s.schedule(undefined, { result: true });
    else if (st.do === 'production') {
      w.state.productionRunning = Boolean(st.on);
      if (!st.on) w.s.replanHeld?.();
    } else if (st.do === 'tunnel') w.state.tunnelUsable = Boolean(st.on);
  }
}

test('pushScheduler.withNoProductionOrNoTunnelItIsTheSchedulerItReplaced', async () => {
  // saves, pushes asked "now", results, failures, exceptions, holds and pushes put off, in 60 different orders: the
  // same pushes at the same moments, the same failures counted, the same marker left on disk
  for (let seed = 1; seed <= 60; seed++) {
    const sc = script(seed, { toggles: false });
    const outcomeOf = (i: number, atMs: number): Outcome => (atMs > sc.end ? 'ok' : sc.outcomes[i % sc.outcomes.length]);
    for (const fixed of [{ production: false, tunnel: false }, { production: false, tunnel: true }, { production: true, tunnel: false }]) {
      const before = world('before', outcomeOf);
      const now = world('now', outcomeOf, { watch: true });
      await play(before, sc.steps, fixed);
      await play(now, sc.steps, fixed);
      await before.at(sc.end + 90 * MIN);
      await now.at(sc.end + 90 * MIN);
      const label = `seed ${seed} ${JSON.stringify(fixed)}`;
      assert.deepEqual(now.pushes, before.pushes, label);
      assert.deepEqual(now.notes, before.notes, label);
      assert.equal(now.isPending(), before.isPending(), label);
      assert.ok(before.pushes.length > 5, label);
    }
  }
});

test('pushScheduler.aProductionWithTheTunnelUpSpacesOutOnlyTheOrdinaryPushes', async () => {
  // an hour of a production saving every minute: 13 pushes (the first, then one every 5 minutes) where there were 61
  const saves: Step[] = Array.from({ length: 61 }, (_, i) => ({ at: i * MIN, do: 'save' as const }));
  const before = world('before', allOk);
  const now = world('now', allOk, { watch: true });
  await play(before, saves, { production: true, tunnel: true });
  await play(now, saves, { production: true, tunnel: true });
  await before.at(70 * MIN);
  await now.at(70 * MIN);
  assert.equal(before.pushes.length, 61);
  assert.equal(now.pushes.length, 13);
  assert.deepEqual(times(now).slice(0, 4), [2.5, 302.5, 602.5, 902.5]);
  assert.equal(now.isPending(), false, 'the last save went up too');
  // asked for "now" in the middle of a production: at once, as always
  const w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 20 * SEC, do: 'now' }, { at: 40 * SEC, do: 'result' }, { at: 50 * SEC, do: 'save' }], { production: true, tunnel: true });
  await w.at(10 * MIN);
  assert.deepEqual(times(w), [2.5, 22.5, 40, 340]);
  assert.deepEqual(w.pushes.map((p) => p.result), [false, false, true, false]);
});

test('pushScheduler.onceAPushDoesNotGetThroughEveryPushGoesAtItsUsualTime', async () => {
  const on = { production: true, tunnel: true };
  // (a) the push fails and a save arrives while its retry waits: the next attempt is a minute after the failed one,
  //     as before the change, not five
  let w = world('now', (i) => (i === 1 ? 'fail' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 320 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5]);
  assert.equal(w.isPending(), false);
  // the same with no save meanwhile: the retry keeps its own time
  w = world('now', (i) => (i === 1 ? 'fail' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5]);
  // (b) the save arrives while the push that will fail is still on its way: it is first planned five minutes out,
  //     and brought back to the usual minute the moment the failure is known
  w = world('now', (i) => (i === 1 ? 'throw' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 304 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5]);
  // (c) the push is put off (GitHub's copy moved under it) and a save replaces its 10-second second try
  w = world('now', (i) => (i === 1 ? 'deferred' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 308 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5]);
  // …and with no save, the second try comes 10 s after the answer
  w = world('now', (i) => (i === 1 ? 'deferred' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 315.5]);
  // (d) held on purpose (paused, no token): the next saves ask at the usual pace, as before
  w = world('now', (i) => (i === 1 ? 'hold' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 330 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5]);
  // (e) once a push gets through, the production gap is back
  w = world('now', (i) => (i === 1 ? 'fail' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 400 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 362.5, 662.5]);
  // a GitHub that stays down during a production: the attempts come exactly when they came before the change
  const down = (i: number): Outcome => (i === 0 ? 'ok' : 'fail');
  const saves: Step[] = [{ at: 0, do: 'save' }, ...Array.from({ length: 40 }, (_, i) => ({ at: 303 * SEC + i * MIN, do: 'save' as const }))];
  const before = world('before', down);
  const now = world('now', down, { watch: true });
  // (the first held push fails at 302,5 s; from there on both worlds see the same saves)
  await play(now, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, ...saves.slice(1)], on);
  await now.at(60 * MIN);
  await play(before, [{ at: 0, do: 'save' }, { at: 300 * SEC, do: 'save' }, ...saves.slice(1)], on);
  await before.at(60 * MIN);
  assert.deepEqual(times(now).slice(1), times(before).slice(1));
  assert.equal(now.isPending(), true, 'still owed: a restart pushes it');
});

test('pushScheduler.theHeldPushGoesOutWhenTheReasonEnds', async () => {
  const on = { production: true, tunnel: true };
  // the production says it stopped (finished, «Parar», an error): 2,5 s later, not at the 5 minutes
  let w = world('now', allOk);
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 100 * SEC, do: 'production', on: false }], on);
  assert.equal(w.isPending(), true, 'held: the marker is on disk, so a restart would push it');
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 102.5]);
  assert.equal(w.isPending(), false);
  // it stops 20 s after the first push: the usual minute between two pushes still stands
  w = world('now', allOk);
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 22 * SEC, do: 'production', on: false }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 62.5]);
  // the tunnel drops and nobody says so: the look every 15 s brings the push back (here at 105 s)
  w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }, { at: 100 * SEC, do: 'tunnel', on: false }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 107.5]);
  // the switch set to 60 while it waits, with no restart
  w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(100 * SEC);
  w.state.productionGapSec = 60;
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 107.5]);
  // still running, tunnel up, switch untouched: the look every 15 s moves nothing
  w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5]);
  // what the held push was asked with is kept when it is planned again
  w = world('now', allOk);
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'resultOnly' }, { at: 100 * SEC, do: 'production', on: false }], on);
  await w.at(30 * MIN);
  assert.deepEqual(w.pushes.map((p) => p.result), [false, true]);
  // nothing held: replanHeld does nothing at all
  w = world('now', allOk);
  await play(w, [{ at: 0, do: 'save' }], { production: false, tunnel: true });
  const timersBefore = w.timerCount();
  w.s.replanHeld?.();
  assert.equal(w.timerCount(), timersBefore);
});

test('pushScheduler.aTunnelThatComesAndGoesNeverMakesBursts', async () => {
  // the tunnel flips every 5 s for 20 minutes while a production saves every 7 s: never two pushes less than a
  // minute apart, never fewer than one every 5 minutes. (Saves less than 2,5 s apart keep putting the push off for
  // as long as they last; that was so before, and no production saves that often.)
  const steps: Step[] = [];
  for (let s = 0; s < 20 * 60; s++) {
    if (s % 5 === 0) steps.push({ at: s * SEC, do: 'tunnel', on: (s / 5) % 2 === 0 });
    if (s % 7 === 0) steps.push({ at: s * SEC, do: 'save' });
  }
  const w = world('now', allOk, { watch: true });
  await play(w, steps, { production: true });
  await w.at(40 * MIN);
  const ts = times(w);
  for (let i = 1; i < ts.length; i++) {
    assert.ok(ts[i] - ts[i - 1] >= 60, `pushes at ${ts[i - 1]} s and ${ts[i]} s`);
    assert.ok(ts[i] - ts[i - 1] <= 300 + 2.5, `pushes at ${ts[i - 1]} s and ${ts[i]} s`);
  }
  assert.ok(ts.length >= 5 && ts.length <= 21, String(ts.length));
  assert.equal(w.isPending(), false);
});

test('pushScheduler.whateverHappensNothingIsLostAndItNeverPushesMoreOften', async () => {
  for (let seed = 101; seed <= 160; seed++) {
    const sc = script(seed, { toggles: true });
    // every kind of failure while the script runs, a GitHub that answers afterwards
    const outcomeOf = (i: number, atMs: number): Outcome => (atMs > sc.end ? 'ok' : sc.outcomes[i % sc.outcomes.length]);
    const w = world('now', outcomeOf, { watch: true });
    await play(w, sc.steps, { production: true, tunnel: true });
    await w.at(sc.end + 30 * MIN);
    // (a push held on purpose is not tried again by itself, before or now: the next save takes it up)
    w.s.schedule();
    await w.at(sc.end + 90 * MIN);
    assert.equal(w.isPending(), false, `seed ${seed}: everything asked for went up in the end`);
    assert.equal(w.s.dueAt?.(), 0, `seed ${seed}: nothing left scheduled`);
    assert.ok(times(w).length > 0, `seed ${seed}`);
    // with a GitHub that always answers: never more pushes than the scheduler it replaced
    const before = world('before', allOk);
    const now = world('now', allOk, { watch: true });
    await play(before, sc.steps, { production: true, tunnel: true });
    await play(now, sc.steps, { production: true, tunnel: true });
    await before.at(sc.end + 90 * MIN);
    await now.at(sc.end + 90 * MIN);
    assert.ok(now.pushes.length <= before.pushes.length, `seed ${seed}: ${now.pushes.length} > ${before.pushes.length}`);
    assert.equal(now.isPending(), false, `seed ${seed}`);
  }
});

test('pushScheduler.aResultSentOutsideTheSchedulerSaysHowItWent', async () => {
  const on = { production: true, tunnel: true };
  // a stage result is sent at once, outside the scheduler, and GitHub does not take it: the push the save left
  // (held five minutes out by the production) goes at its usual minute
  let w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(20 * SEC);
  w.s.noteOutsidePush?.(false);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 62.5]);
  // GitHub took it: nothing changes for the held push
  w = world('now', allOk, { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(20 * SEC);
  w.s.noteOutsidePush?.(true);
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5]);
  // …and a result that gets through after a failed push says GitHub is up to date again
  w = world('now', (i) => (i === 1 ? 'hold' : 'ok'), { watch: true });
  await play(w, [{ at: 0, do: 'save' }, { at: 10 * SEC, do: 'save' }], on);
  await w.at(310 * SEC);
  w.s.noteOutsidePush?.(true);
  w.s.schedule();
  await w.at(30 * MIN);
  assert.deepEqual(times(w), [2.5, 302.5, 602.5]);
});

test('pushScheduler.whenTheNextPushIsDueAndWhatItAnnounces', async () => {
  // dueAt() is what lets missing voice ride with the data push: the moment it fires, 0 when nothing is scheduled
  let w = world('now', allOk);
  assert.equal(w.s.dueAt?.(), 0);
  w.s.schedule();
  assert.equal(w.s.dueAt?.(), T0 + 2500);
  await w.at(2 * SEC);
  assert.equal(w.s.dueAt?.(), T0 + 2500);
  await w.at(3 * SEC);
  assert.equal(w.s.dueAt?.(), 0, 'fired: nothing scheduled while the push is on its way');
  await w.at(10 * SEC);
  w.s.schedule();
  assert.equal(w.s.dueAt?.(), T0 + 62500, 'a minute after the last one');
  w.state.productionRunning = true;
  w.state.tunnelUsable = true;
  w.s.schedule();
  assert.equal(w.s.dueAt?.(), T0 + 302500, 'held by the production');
  w.s.schedule(undefined, { now: true, result: true });
  assert.equal(w.s.dueAt?.(), T0 + 10 * SEC, 'a result asked now');
  await w.at(30 * MIN);
  assert.equal(w.s.dueAt?.(), 0);
  // the retry of a failed push is announced once per episode, with its real wait
  w = world('now', (i) => (i < 3 ? 'fail' : 'ok'));
  w.s.schedule();
  await w.at(30 * MIN);
  assert.equal(w.pushes.length, 4);
  assert.deepEqual(w.marks, ['[CloudSync] la subida a GitHub se reintenta sola en 57 s (luego cada vez más espaciada, hasta 15 min)']);
  assert.deepEqual(w.notes.map((n) => n.split(':').slice(1).join(':')), ['fail:first', 'fail:retry', 'fail:retry', 'ok:retry']);
  assert.equal(w.isPending(), false);
});

test('pushScheduler.aServerWithoutTheGitHubSyncDoesNothing', async () => {
  const w = world('now', allOk, { enabled: false });
  w.s.schedule();
  w.s.schedule(undefined, { now: true, result: true });
  await w.at(10 * MIN);
  assert.equal(w.pushes.length, 0);
  assert.equal(w.isPending(), false, 'no marker either');
  assert.equal(w.timerCount(), 0);
});
