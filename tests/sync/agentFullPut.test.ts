/**
 * P3 (design/p3-design.md §5): sync.agentFullPut. A non-browser PUT without _patchKeys or without rev is counted per
 * program in 'log' (the default) and refused (428 before any write) only in 'enforce' with the store on; 'off'
 * ignores it; a PUT with both passes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { echoMode } from '../../server/docStore/flags.ts';
import { fixture } from './liveDocsKit.ts';

async function booted(config: Record<string, unknown>) {
  const f = fixture({ config });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  return { f, live };
}

test('agentFullPut: absent is log', () => {
  assert.equal(echoMode({ docStore: 'on', storeWrites: 'on' }, 'agentFullPut'), 'log');
  assert.equal(echoMode({ docStore: 'on', storeWrites: 'on', agentFullPut: 'enforce' }, 'agentFullPut'), 'enforce');
});

test('agentFullPut verdicts: log counts per program, enforce refuses, off and a full patch pass', async () => {
  const { f, live } = await booted({ docStore: 'on' });
  const v = (info: Partial<{ fullPut: boolean; noRev: boolean; program: string }>) =>
    live.agentFullPutVerdict({ docId: 'doc-a', program: 'curl', fullPut: false, noRev: false, ...info });
  assert.equal(v({}), 'ok', 'patch keys and rev: nothing to say');
  assert.equal(v({ fullPut: true }), 'log');
  assert.equal(v({ noRev: true, program: 'node' }), 'log');
  assert.equal(v({ fullPut: true, noRev: true }), 'log');
  const seen = (live.diagnostics() as any).sinceBoot.agentFullPut;
  assert.deepEqual(seen, { 'curl completo': 1, 'node sin-rev': 1, 'curl completo-sin-rev': 1 });
  assert.equal((live.diagnostics() as any).flags.agentFullPut.effective, 'log');
  f.setConfig({ docStore: 'on', agentFullPut: 'enforce' });
  assert.equal(v({ fullPut: true }), 'refuse');
  assert.equal(v({}), 'ok');
  f.setConfig({ docStore: 'on', agentFullPut: 'off' });
  assert.equal(v({ fullPut: true, noRev: true }), 'ok');
});
