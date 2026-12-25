import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOps } from '../../src/sync/core/apply.ts';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { planGroup, promptsSaidBy, withPromptFollowers } from '../../server/docStore/tx.ts';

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

test('a clip\'s new prompt goes into its line of the prompts\' text too, with the time it changed (12/25/2026)', () => {
  // Video 36: 22 prompts changed only in the clips came back to the old ones when a tab recalculated Stage 6
  const d: any = doc();
  d.rawClipsText = 'Header\nImage 01 [B-Roll: STATIC_ZOOM_OUT]: puerto\nClip 01 (00:00 - 00:08): barco\nImage 2: mercado\nClip 2: gente\n';
  d.clips[0].promptUpdatedAt = 5000;
  const plan = (on: any, group: any, others: any[] = []) => planGroup(on, group, noBase, { prompts: promptsSaidBy([group, ...others]), now: 1000 });
  const set = (path: string, value: any, more: any[] = []) => plan(d, { prevCurrent: true, ops: [{ op: 'set', path, value }, ...more] });
  const two = applied(d, set('clips#2.videoPrompt', 'Clip 2: plaza'));
  assert.equal(two.rawClipsText, d.rawClipsText.replace('Clip 2: gente', 'Clip 2: plaza'));
  assert.equal(two.clips[1].promptUpdatedAt, 1000);
  assert.equal(two.clips[0].promptUpdatedAt, 5000);
  // What comes from GitHub does not ask for it
  const plain = applied(d, planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] }, noBase));
  assert.equal(plain.rawClipsText, d.rawClipsText);
  assert.equal(plain.clips[1].promptUpdatedAt, undefined);
  // The line keeps its label: the plate's tag and the time are not in the clip's text
  const one = applied(d, set('clips#1.imagePrompt', 'Image 01: muelle'));
  assert.ok(one.rawClipsText.includes('\nImage 01 [B-Roll: STATIC_ZOOM_OUT]: muelle\nClip 01 (00:00 - 00:08): barco\n'));
  assert.equal(one.clips[0].promptUpdatedAt, 5001);
  assert.ok(applied(d, set('clips#1.imagePrompt', 'Image 01 [B-Roll: STATIC_PAN_LEFT]: muelle')).rawClipsText.includes('\nImage 01 [B-Roll: STATIC_PAN_LEFT]: muelle\n'));
  assert.ok(applied(d, set('clips#2.imagePrompt', 'sin rótulo')).rawClipsText.includes('\nImage 2: sin rótulo\n'));
  // What the group says itself wins
  const own = applied(d, set('clips#2.videoPrompt', 'Clip 2: plaza', [{ op: 'line', path: 'rawClipsText["Clip 2"]', value: 'Clip 2: otra' }, { op: 'set', path: 'clips#2.promptUpdatedAt', value: 77 }]));
  assert.ok(own.rawClipsText.endsWith('Clip 2: otra\n'));
  assert.equal(own.clips[1].promptUpdatedAt, 77);
  // Another field, a clip without a line and an emptied prompt leave the text alone
  assert.equal(applied(d, set('clips#2.cameraSelection', 'x')).rawClipsText, d.rawClipsText);
  assert.equal(applied(d, set('clips#2.cameraSelection', 'x')).clips[1].promptUpdatedAt, undefined);
  // ... that starts with another one's label is refused: the page would not keep it
  for (const v of ['**Clip 3:** otro', 'Image 2: otro', 'Clip 2A: otro']) assert.match((set('clips#2.videoPrompt', v) as any).error, /rótulo/, v);
  const bare: any = { ...d, rawClipsText: 'Header\nImage 2: mercado\n' };
  assert.equal(applied(bare, plan(bare, { prevCurrent: true, ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] })).rawClipsText, bare.rawClipsText);
  // ... also when it says it in another group: that one still finds the value it read
  const first = applied(d, plan(d, { prevCurrent: true, ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] }, [{ ops: [{ op: 'line', path: 'rawClipsText["Clip 2"]', value: 'Clip 2: plaza' }, { op: 'set', path: 'clips#2.promptUpdatedAt', value: 7 }] }]));
  assert.equal(first.rawClipsText, d.rawClipsText);
  assert.equal(first.clips[1].promptUpdatedAt, undefined);
});

test('the line of a new prompt: what follows it stays, one physical line, no foreign label, its end tags', () => {
  const d: any = doc();
  d.rawClipsText = 'Header\nClip 1: barco. [Duration: 6s] [Model: Veo 3.1 - Lite [Lower Priority]]\n=== ACTO II ===\nClip 2: gente\nImage 21 [Frames: START_END] [Turn: HALF]: giro\n';
  const set = (path: string, value: any) => {
    const group = { prevCurrent: true, ops: [{ op: 'set' as const, path, value }] };
    return applied(d, planGroup(d, group, noBase, { prompts: promptsSaidBy([group]), now: 1000 })).rawClipsText as string;
  };
  assert.equal(set('clips#2.videoPrompt', 'Clip 2: plaza'), d.rawClipsText.replace('gente', 'plaza'));
  assert.equal(set('clips#1.videoPrompt', 'Clip 1: vela'), d.rawClipsText.replace('barco.', 'vela'));
  assert.ok(set('clips#1.videoPrompt', 'Clip 1: vela [Duration: 8s]').includes('\nClip 1: vela [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]]\n=== ACTO II ===\n'));
  assert.ok(set('clips#2.videoPrompt', 'Clip 2: plaza\r\n  con lluvia\n').includes('\nClip 2: plaza con lluvia\nImage 21 '));
  for (const v of ['**Clip 2:** plaza', 'clip 02: plaza', 'Clip 2 [Turn: HALF] [Motion: ACTION]: plaza', '- Clip 2 (00:08 - 00:16): plaza', 'Clip 2 - plaza', 'Clip 2. plaza']) {
    assert.equal(set('clips#2.videoPrompt', v), d.rawClipsText.replace('gente', 'plaza'), v);
  }
});

test('the first picture of a portal is the line «Image 12A»', () => {
  const d: any = doc();
  d.rawClipsText = 'Header\nImage 2A [Portal: EYE]: ojo\nImage 2B: mar\nVFX 2: paso\nClip 2: gente\n';
  d.clips[1].imagePrompt = 'Image 2A: ojo';
  const plan = (value: string) => {
    const group = { prevCurrent: true, ops: [{ op: 'set' as const, path: 'clips#2.imagePrompt', value }] };
    return planGroup(d, group, noBase, { prompts: promptsSaidBy([group]), now: 1000 }) as any;
  };
  for (const v of ['Image 2A: ojo verde', 'Image 2: ojo verde', 'ojo verde']) {
    assert.equal(applied(d, plan(v)).rawClipsText, d.rawClipsText.replace('ojo', 'ojo verde'), v);
  }
  assert.match(plan('Image 2B: otro mar').error, /rótulo/);
  assert.match(plan('Image 3A: ojo verde').error, /rótulo/);
  // a measure is not a label
  assert.ok(applied(d, plan('Image 16:9 of a ship')).rawClipsText.includes('\nImage 2A [Portal: EYE]: Image 16:9 of a ship\n'));
});

test('a line changed after the revision the caller read is a conflict; its own text again is not', () => {
  const d = doc();
  const old = d.rawClipsText.replace('Clip 2: gente', 'Clip 2: antes');
  const at = (p: any) => (p[0] === 'rawClipsText' ? { value: p.length === 1 ? old : 'Clip 2: antes\n' } : { value: 'Clip 2: gente' });
  const plan = (group: any) => planGroup(d, group, at, { prompts: promptsSaidBy([group]), now: 1000 });
  const bad: any = plan({ ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] });
  assert.equal(bad.status, 'rejected');
  assert.deepEqual(bad.conflicts[0].path, ['rawClipsText', { line: 'Clip 2' }]);
  assert.equal(bad.conflicts[0].i, 0);
  assert.equal(plan({ force: true, ops: [{ op: 'set', path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] }).status, 'ops');
  // Only the prompt's own line counts, and one that was not there yet is a change too
  const atText = (text: string) => (p: any) => (p[0] === 'rawClipsText' ? { value: text } : { value: 'Clip 2: gente' });
  const one = { ops: [{ op: 'set' as const, path: 'clips#2.videoPrompt', value: 'Clip 2: plaza' }] };
  const from = (text: string) => planGroup(d, one, atText(text), { prompts: promptsSaidBy([one]), now: 1000 }).status;
  assert.equal(from(d.rawClipsText + '=== ACTO II ===\n'), 'ops');
  assert.equal(from('Header\nClip 1: barco\n'), 'rejected');
  // «clip» wrote the line; «line» with the same text and the old revision changes nothing
  assert.equal(plan({ ops: [{ op: 'line', path: 'rawClipsText["Clip 2"]', value: 'Clip 2: gente' }] }).status, 'noop');
});

test('undoing one prompt undoes its line too, with a later time', () => {
  const d: any = doc();
  d.clips[1].promptUpdatedAt = 5000;
  const back = [{ k: 'set', p: ['clips', { n: 2 }, 'videoPrompt'], pv: 'Clip 2: gente', nv: 'Clip 2: feria' }] as any;
  const out = applyOps(d, withPromptFollowers(d, back, [['clips', { n: 2 }, 'videoPrompt']] as any, 1000)).doc as any;
  assert.equal(out.clips[1].videoPrompt, 'Clip 2: feria');
  assert.ok(out.rawClipsText.endsWith('Clip 2: feria\n'));
  assert.equal(out.clips[1].promptUpdatedAt, 5001);
  const other = [{ k: 'set', p: ['topic'], pv: 'Roma', nv: 'R' }] as any;
  assert.equal(withPromptFollowers(d, other, [['topic']] as any), other);
});

test('validators run on the planned ops: a locked doc refuses a frozen field', () => {
  const d = doc();
  d.promptConfig.PRODUCTION_LOCKED = 'YES';
  const p = planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.videoPrompt', value: 'Clip 1: otro' }] }, noBase);
  assert.deepEqual((p as any).reasons, ['locked']);
  assert.equal(planGroup(d, { prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'T' }] }, noBase).status, 'ops');
});
