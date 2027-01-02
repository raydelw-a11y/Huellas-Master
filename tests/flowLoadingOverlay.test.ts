import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { buildClearStuckFlowLoadingOverlayScript } from '../server/flowCdpDriver';

function makeMockElement(opts: {
  classes?: string[];
  width?: number;
  height?: number;
  pointerEvents?: string;
  opacity?: string;
  animationName?: string;
  removeOnAnimationEnd?: boolean;
}) {
  const classes = new Set(opts.classes || []);
  let finishedFade = 0;
  let finishedOther = 0;
  const events: Array<{ type: string; animationName?: string }> = [];
  const el: any = {
    isConnected: true,
    classList: { contains: (c: string) => classes.has(c) },
    style: { pointerEvents: opts.pointerEvents ?? 'auto', opacity: opts.opacity ?? '1' },
    getBoundingClientRect: () => ({ width: opts.width ?? 1624, height: opts.height ?? 963 }),
    getAnimations: () => [
      { animationName: opts.animationName ?? '_ngcontent-ng-c631916471_fade-out', finish: () => { finishedFade += 1; } },
      { animationName: 'spinner-rotate', finish: () => { finishedOther += 1; } },
    ],
    dispatchEvent: (ev: any) => {
      events.push({ type: ev.type, animationName: ev.animationName });
      if (opts.removeOnAnimationEnd && ev.type === 'animationend') {
        el.isConnected = false;
      }
      return true;
    },
    _computed: {
      pointerEvents: opts.pointerEvents ?? 'auto',
      opacity: opts.opacity ?? '1',
      animationName: opts.animationName ?? '_ngcontent-ng-c631916471_fade-out',
    },
    _stats: () => ({ finishedFade, finishedOther, events }),
  };
  return el;
}

function runScript(elements: any[], visibilityState: 'hidden' | 'visible' = 'hidden') {
  const script = buildClearStuckFlowLoadingOverlayScript();
  const sandbox = {
    document: {
      visibilityState,
      querySelectorAll: (sel: string) => (sel === 'flow-loading-page' ? elements : []),
    },
    getComputedStyle: (el: any) => el._computed,
    AnimationEvent: class MockAnimationEvent {
      type: string;
      animationName: string;
      bubbles: boolean;
      constructor(type: string, init: any = {}) {
        this.type = type;
        this.animationName = init.animationName || '';
        this.bubbles = Boolean(init.bubbles);
      }
    },
  };
  return { ...vm.runInNewContext(script, sandbox) };
}

test('Skeptic #1: NEVER touches a visible tab even if loading-page-fade-out is present', () => {
  const visibleOverlay = makeMockElement({ classes: ['loading-page-fade-out'] });
  const res = runScript([visibleOverlay], 'visible');
  assert.deepEqual(res, { found: 0, cleared: 0, skippedVisible: true });
  assert.equal(visibleOverlay._stats().finishedFade, 0);
  assert.equal(visibleOverlay._stats().events.length, 0);
});

test('hidden tab: finishes ONLY fade-out animation and dispatches animationend without permanently mutating inline styles', () => {
  const stuck = makeMockElement({
    classes: ['loading-page-fade-out'],
    removeOnAnimationEnd: true,
  });
  const res = runScript([stuck], 'hidden');
  assert.deepEqual(res, { found: 1, cleared: 1, skippedVisible: false });
  assert.equal(stuck._stats().finishedFade, 1);
  assert.equal(stuck._stats().finishedOther, 0);
  assert.equal(stuck._stats().events.length, 1);
  assert.equal(stuck._stats().events[0].type, 'animationend');
  assert.equal(stuck.isConnected, false);
  // Inline styles were NOT permanently mutated (safe if Flow reuses the element on a later load)
  assert.equal(stuck.style.pointerEvents, 'auto');
  assert.equal(stuck.style.opacity, '1');
});

test('hidden tab: NEVER touches an actively loading overlay without loading-page-fade-out or non-fade-out animation', () => {
  const activeLoading = makeMockElement({ classes: ['loading-page'] });
  const otherAnim = makeMockElement({ classes: ['loading-page-fade-out'], animationName: 'pulse' });
  const res = runScript([activeLoading, otherAnim], 'hidden');
  assert.deepEqual(res, { found: 0, cleared: 0, skippedVisible: false });
  assert.equal(activeLoading._stats().finishedFade, 0);
  assert.equal(otherAnim._stats().finishedFade, 0);
});
