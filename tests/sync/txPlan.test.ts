import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOps } from '../../src/sync/core/apply.ts';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { planGroup } from '../../server/docStore/tx.ts';

const doc = () => ({
  id: 'd',
  topic: 'Roma',
  rawClipsText: 'Header\nImage 1: puerto\nClip 1: barco\nImage 2: mercado\nClip 2: gente\n',
  promptConfig: { TEMA_VIDEO: 'Roma', X: 'a' } as Record<string, unknown>,
  clips: [
    { id: 'c1', clipNumber: 1, videoPrompt: 'Clip 1: barco' },
    { id: 'c2', clipNumber: 2, videoPrompt: 'Clip 2: gente' },
  ],
});
const noBase = () => null;
const applied = (d: any, plan: any) => applyOps(d, plan.ops).doc as any;

test('set with the prev the caller read applies; a changed value is a conflict of the whole group', () => {
  const d = doc();
  const ok = planGroup(d, { ops: [{ op: 'set', path: 'promptConfig.X', value: 'b', prev: 'a' }] }, noBase);
  assert.equal(ok.status, 'ops');
  assert.equal(applied(d, ok).promptConfig.X, 'b');
  const bad = planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'Roma 2', prev: 'Roma' }, { op: 'set', path: 'promptConfig.X', value: 'b', prev: 'z' }] }, noBase);
  assert.equal(bad.status, 'rejected');
  assert.deepEqual((bad as any).reasons, ['prev']);
  assert.equal((bad as any).conflicts[0].current, 'a');
});

test('the value at baseRev is the prev when none is given; without base or prev the op is refused', () => {
  const d = doc();
  const at = (p: any) => (p[0] === 'topic' ? { value: 'Roma' } : null);
  assert.equal(planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'Roma antigua' }] }, at).status, 'ops');
  const changed = (p: any) => ({ value: 'Otra' });
  assert.equal(planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'Roma antigua' }] }, changed).status, 'rejected');
  assert.equal(planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'Roma antigua' }] }, noBase).status, 'invalid');
  assert.equal(planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'Roma antigua' }] }, noBase).status, 'ops');
  assert.equal(planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'R', prevHash: hashValue('Roma') }] }, noBase).status, 'ops');
});

test('a target already in place is a no-op whatever the prev; server-owned paths are dropped', () => {
  const d = doc();
  assert.equal(planGroup(d, { ops: [{ op: 'set', path: 'topic', value: 'Roma', prev: 'zzz' }] }, noBase).status, 'noop');
  const p = planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.REMOTE_GEMINI_STAGE_STATUS', value: 'x' }, { op: 'set', path: 'topic', value: 'T' }] }, noBase);
  assert.equal(p.status, 'ops');
  assert.equal((p as any).dropped.length, 1);
  assert.equal(applied(d, p).promptConfig.REMOTE_GEMINI_STAGE_STATUS, undefined);
});

test('clip fields by number; a stale clip id is clip-replaced; del removes a key', () => {
  const d = doc();
  const p = planGroup(d, { ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza', prev: 'Clip 2: gente' }] }, noBase);
  assert.equal(p.status, 'ops');
  assert.equal(applied(d, p).clips[1].videoPrompt, 'Clip 2: plaza');
  const stale = planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: ['clips', { n: 2, id: 'viejo' }, 'videoPrompt'], value: 'x' }] }, noBase);
  assert.deepEqual((stale as any).reasons, ['clip-replaced']);
  const del = planGroup(d, { ops: [{ op: 'del', path: 'promptConfig.X', prev: 'a' }] }, noBase);
  assert.equal('X' in applied(d, del).promptConfig, false);
});

test('a line of rawClipsText is replaced keeping the others and its line end; a new line goes at the end', () => {
  const d = doc();
  const p = planGroup(d, { ops: [{ op: 'line', path: 'rawClipsText["Image 2"]', value: 'Image 2: mercado de noche', prev: 'Image 2: mercado\n' }] }, noBase);
  assert.equal(p.status, 'ops');
  assert.equal(applied(d, p).rawClipsText, 'Header\nImage 1: puerto\nClip 1: barco\nImage 2: mercado de noche\nClip 2: gente\n');
  const add = planGroup(d, { prevCurrent: true, ops: [{ op: 'line', path: 'rawClipsText["Image 3"]', value: 'Image 3: playa' }] }, noBase);
  assert.ok(applied(d, add).rawClipsText.endsWith('Clip 2: gente\nImage 3: playa\n'));
});

test('validators run on the planned ops: a locked doc refuses a frozen field', () => {
  const d = doc();
  d.promptConfig.PRODUCTION_LOCKED = 'YES';
  const p = planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.videoPrompt', value: 'Clip 1: otro' }] }, noBase);
  assert.deepEqual((p as any).reasons, ['locked']);
  assert.equal(planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'T' }] }, noBase).status, 'ops');
});
