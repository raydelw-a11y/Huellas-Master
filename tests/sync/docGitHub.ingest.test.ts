import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ingestUnit,
  isTruncationArtifact,
  parseDocsText,
  parseTombstoneIds,
} from '../../server/docGitHub/ingest.ts';
import { pathKey } from '../../src/sync/core/paths.ts';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { DROP_REASONS } from '../../src/sync/core/staleEcho.ts';
import type { IngestUnitOutput, StaleEchoPort, Unit } from '../../server/docGitHub/types.ts';

const U0 = '2026-12-01T00:00:00.000Z';
const U1 = '2026-12-02T00:00:00.000Z';
const U2 = '2026-12-03T00:00:00.000Z';
const U3 = '2026-12-04T00:00:00.000Z';
const K = (...p: any[]) => pathKey(p);

const blobs = () => ({
  'data/documentaries.json': 'b1',
  'data/doc-tombstones.json': null,
  'docs/data/doc-tombstones.json': null,
});

function unit(o: Partial<Unit> = {}): Unit {
  return {
    first: 'c1', last: 'c2', commits: ['c1', 'c2'], parent: 'c0', class: 'pages-push', tab: 't1', coalesced: 2,
    blobs: blobs(), parentBlobs: blobs(), parentCommitterDate: null,
    revP: { source: 'own', rev: 10, approxAt: null }, ...o,
  };
}

interface RunOpts {
  P?: any[] | null; D?: any[]; dataText?: string;
  M?: Record<string, any>; B?: Record<string, any>; exact?: boolean;
  view?: Record<string, any>; unit?: Partial<Unit>;
  isTomb?: string[]; unavailable?: string[]; staleEcho?: StaleEchoPort | null;
  devTomb?: string[]; parTomb?: string[];
}

function run(o: RunOpts): IngestUnitOutput {
  const M = o.M ?? {};
  return ingestUnit({
    unit: unit(o.unit),
    deviceDataText: o.dataText ?? JSON.stringify(o.D ?? []),
    parentDataText: o.P === null ? null : JSON.stringify(o.P ?? []),
    deviceTombTexts: o.devTomb ?? [],
    parentTombTexts: o.parTomb ?? [],
    readCurrent: (id) => (M[id] ? { doc: M[id], rev: 20 } : null),
    readBase: (id) => (o.B?.[id] ? { doc: o.B[id], rev: 10, exact: o.exact ?? true } : null),
    isTombstoned: (id) => (o.isTomb ?? []).includes(id),
    unavailable: new Set(o.unavailable ?? []),
    viewOfParent: (id) => o.view?.[id],
    staleEcho: o.staleEcho ?? null,
    dry: true,
    now: Date.parse('2026-12-17T12:00:00.000Z'),
  });
}

const doc = (o: Record<string, unknown> = {}) => ({ id: 'a', title: 'T0', summary: 'S0', updatedAt: U0, ...o });
const decisionOf = (out: IngestUnitOutput, id: string, p: string) =>
  out.docs.find((x) => x.id === id)?.leaves.find((l) => l.p === p)?.d;

test('ingest.R5.staleDocNoRevert: Mac change kept, real Pages edit applied', () => {
  const P = [doc()];
  const M = { a: doc({ title: 'T1', updatedAt: U1 }) };
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M, B: { a: doc() } });
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.leaves.map((l) => l.pathKey), [K('summary')]);
  const op = out.leaves[0].group.ops[0];
  assert.equal(op.op, 'set');
  assert.equal(op.value, 'S1');
  assert.equal(op.prev, 'S0');
  assert.equal(out.leaves[0].valueAtBase, 'S0');
  assert.equal(out.leaves[0].src, 'pages');
  assert.equal(out.origin.src, 'pages:t1');
  assert.equal(out.origin.commit, 'c2');
  // skip-parent: title equals P, never reverted
  assert.equal(out.leaves.some((l) => l.pathKey === K('title')), false);
  assert.equal(decisionOf(out, 'a', K('title')), undefined);
  assert.equal(out.conflicts.length, 0);
});

test('ingest.R5b.sameLineageSecondEditApplied', () => {
  const P = [doc({ summary: 'S1', updatedAt: U1 })];
  const M = { a: doc({ summary: 'S1', updatedAt: U1 }) };
  const D = [doc({ summary: 'S2', updatedAt: U2 })];
  const out = run({ P, D, M, B: { a: doc({ summary: 'S1', updatedAt: U1 }) } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'apply');
  assert.equal(out.leaves[0].group.ops[0].value, 'S2');
});

test('ingest.R5b.toggleBackSameLineage', () => {
  const P = [doc({ summary: 'S1', updatedAt: U1 })];
  const M = { a: doc({ summary: 'S1', updatedAt: U1 }) };
  const D = [doc({ summary: 'S0', updatedAt: U2 })];
  const out = run({ P, D, M, B: { a: doc({ summary: 'S1' }) } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'apply');
  assert.equal(out.leaves[0].group.ops[0].value, 'S0');
  assert.equal(out.leaves[0].group.ops[0].prev, 'S1');
});

test('ingest.skipArtifact: D equals view(P) and differs from P', () => {
  const P = [doc()];
  const D = [doc({ title: 'T0 (norm)', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc() }, B: { a: doc() }, view: { a: doc({ title: 'T0 (norm)' }) } });
  assert.equal(decisionOf(out, 'a', K('title')), 'skip-artifact');
  assert.equal(out.leaves.length, 0);
  assert.equal(out.updatedAt.length, 0);
});

test('ingest.truncatedCompiledPromptIgnored', () => {
  const long = 'X'.repeat(3000);
  const P = [doc({ promptConfig: { compiledMasterPrompt: long } })];
  const D = [doc({ promptConfig: { compiledMasterPrompt: 'X'.repeat(100) }, updatedAt: U2 })];
  const out = run({ P, D, M: { a: P[0] }, B: { a: P[0] } });
  assert.equal(out.leaves.length, 0);
  const decs = out.docs.find((x) => x.id === 'a')?.leaves.map((l) => l.d) ?? [];
  assert.ok(decs.length > 0);
  assert.ok(decs.every((d) => d === 'skip-artifact-truncated'));
});

test('isTruncationArtifact rules', () => {
  assert.equal(isTruncationArtifact(['promptConfig', 'compiledMasterPrompt'], 'a', 'b'), true);
  const m = 'y'.repeat(2000);
  assert.equal(isTruncationArtifact(['summary'], m.slice(0, 500), m), true);
  assert.equal(isTruncationArtifact(['summary'], m.slice(0, 1500), m), false);
  assert.equal(isTruncationArtifact(['summary'], 'z' + m.slice(0, 10), m), false);
  assert.equal(isTruncationArtifact(['summary'], m, m), false);
});

test('ingest.alreadyAppliedNotConflict', () => {
  const P = [doc()];
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc({ summary: 'S1', updatedAt: U1 }) }, B: { a: doc() } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'skip-already-applied');
  assert.equal(out.leaves.length, 0);
  assert.equal(out.conflicts.length, 0);
});

test('ingest.bothChangedConflict', () => {
  const P = [doc()];
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc({ summary: 'SM', updatedAt: U1 }) }, B: { a: doc() } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'conflict');
  assert.equal(out.leaves.length, 0);
  assert.equal(out.conflicts.length, 1);
  const c = out.conflicts[0];
  assert.equal(c.source, 'github-pages');
  assert.equal(c.reason, 'conflict');
  assert.equal(c.commit, 'c2');
  assert.equal(c.docId, 'a');
  assert.equal(c.title, 'T0');
  assert.match(c.message, /GitHub Pages/);
  assert.notEqual(c.baseHash, null);
});

test('ingest.membershipRemoveInsert (keyed clips, when diffLeaves sees them as elements)', (t) => {
  const clip = (n: number, v: string) => ({ id: `c${n}`, n, number: n, clipNumber: n, videoPrompt: v });
  const P = [doc({ clips: [clip(1, 'a'), clip(2, 'b')] })];
  const D = [doc({ clips: [clip(1, 'a'), clip(3, 'c')], updatedAt: U2 })];
  const ops = diffLeaves(P[0] as any, D[0] as any) as any[];
  const rm = ops.find((o) => o.op === 'remove');
  const ins = ops.find((o) => o.op === 'insert');
  if (!rm || !ins) {
    t.diagnostic('clip shape not recognised as keyed elements by diffLeaves; membership mapping not exercised');
    return;
  }
  const out = run({ P, D, M: { a: P[0] }, B: { a: P[0] } });
  const del = out.leaves.find((l) => l.pathKey === pathKey(rm.path));
  const add = out.leaves.find((l) => l.pathKey === pathKey(ins.path));
  assert.ok(del && add);
  assert.equal(del!.group.ops[0].op, 'del');
  assert.deepEqual(del!.group.ops[0].prev, clip(2, 'b'));
  assert.equal(add!.group.ops[0].op, 'set');
  assert.equal(add!.group.ops[0].prevAbsent, true);
  // remove of an element the Mac changed since base → conflict
  const out2 = run({ P, D, M: { a: doc({ clips: [clip(1, 'a'), clip(2, 'B!')] }) }, B: { a: P[0] } });
  assert.equal(decisionOf(out2, 'a', pathKey(rm.path)), 'conflict');
});

test('ingest.untokenedTombstoneAddApplied and tombstoneRemoveIgnored', () => {
  const out = run({ unit: { tab: null }, D: [], P: [], parTomb: ['["x","z"]'], devTomb: ['["x","y"]', '["x"]'] });
  assert.deepEqual(out.tombstoneAdds, ['y']);
  assert.deepEqual(out.tombstoneRemovedIgnored, ['z']);
  assert.equal(out.origin.src, 'pages:untokened');
  const out2 = run({ D: [], P: [], devTomb: ['["y"]'], isTomb: ['y'] });
  assert.deepEqual(out2.tombstoneAdds, []);
});

test('parseTombstoneIds / parseDocsText shapes', () => {
  assert.deepEqual([...parseTombstoneIds(['{"ids":["a"]}', '{"b":{"at":1}}', '[{"id":"c"}]'])!].sort(), ['a', 'b', 'c']);
  assert.equal(parseTombstoneIds(['{bad']), null);
  assert.deepEqual(parseDocsText('[{"id":"a"},{"x":1}]'), [{ id: 'a' }]);
  assert.equal(parseDocsText('{bad'), null);
});

test('ingest.untouchedDocHasNoDecisions (D.updatedAt === P.updatedAt)', () => {
  const P = [doc()];
  const D = [doc({ title: 'client rewrite' })];
  const out = run({ P, D, M: { a: doc({ title: 'T1', updatedAt: U1 }) }, B: { a: doc() } });
  assert.deepEqual(out.docs, []);
  assert.deepEqual(out.leaves, []);
  assert.deepEqual(out.conflicts, []);
});

test('ingest.R0d.updatedAtMax: max(M, D), never now', () => {
  const P = [doc()];
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc({ title: 'T1', updatedAt: U3 }) }, B: { a: doc() } });
  assert.deepEqual(out.updatedAt, [{ docId: 'a', updatedAt: U3 }]);
  const out2 = run({ P, D, M: { a: doc({ title: 'T1', updatedAt: U1 }) }, B: { a: doc() } });
  assert.deepEqual(out2.updatedAt, [{ docId: 'a', updatedAt: U2 }]);
});

test('ingest.R5d.unknownParentApproxConflicts', () => {
  const P = [doc()];
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc() }, B: { a: doc() }, exact: false, unit: { revP: { source: 'approx', rev: null, approxAt: 1 } } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'conflict');
  assert.equal(out.leaves.length, 0);
  assert.equal(out.updatedAt.length, 0);
  assert.equal(out.conflicts.length, 1);
});

test('ingest.unparseableQuarantined', () => {
  const out = run({ dataText: '{not json' });
  assert.equal(out.status, 'quarantine');
  assert.equal(out.quarantineReason, 'unparseable');
  assert.ok(out.heal.includes('unparseable'));
  assert.equal(out.conflicts[0].reason, 'unparseable');
  assert.deepEqual(out.leaves, []);
});

test('ingest.foreignGitQuarantined', () => {
  const out = run({ D: [doc({ summary: 'S9', updatedAt: U2 })], P: [doc()], M: { a: doc() }, B: { a: doc() }, unit: { class: 'foreign-git' } });
  assert.equal(out.status, 'quarantine');
  assert.ok(out.heal.includes('foreign-git'));
  assert.deepEqual(out.leaves, []);
});

test('ingest.R5b.unstampedGroupedPanelEntry (stale echo enforced)', () => {
  const reason = [...DROP_REASONS][0];
  const port: StaleEchoPort = {
    mode: () => 'enforce',
    check: () => ({ k: null, kSource: 'none' as any, fillOnly: false, aboveCurrent: false, checked: 1,
      decisions: [{ path: ['summary'], reason, valueHash: 'x' }] }) as any,
  };
  const P = [doc()];
  const D = [doc({ summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M: { a: doc() }, B: { a: doc() }, staleEcho: port });
  assert.equal(decisionOf(out, 'a', K('summary')), 'stale-echo');
  assert.equal(out.groupedStaleEcho, 1);
  assert.equal(out.leaves.length, 0);
  const stamped = run({ P, D: [doc({ summary: 'S1', updatedAt: U2, _k: { u: [] } })], M: { a: doc() }, B: { a: doc() }, staleEcho: port });
  assert.equal(stamped.groupedStaleEcho, 0);
});

test('ingest: create, tombstoned id heal, unavailable → main copy, user src', () => {
  const out = run({ P: [], D: [doc({ id: 'new', updatedAt: U2 })] });
  assert.equal(out.creates.length, 1);
  assert.equal(out.creates[0].docId, 'new');
  const t = run({ P: [doc()], D: [doc({ summary: 'S1', updatedAt: U2 })], M: { a: doc() }, isTomb: ['a'] });
  assert.ok(t.heal.includes('tombstoned-id'));
  assert.deepEqual(t.leaves, []);
  const u = run({ P: [doc()], D: [doc({ summary: 'S1', updatedAt: U2 })], M: { a: doc() }, unavailable: ['a'] });
  assert.equal(u.mainCopies.length, 1);
  assert.deepEqual(u.leaves, []);
  const s = run({ P: [doc()], D: [doc({ summary: 'S1', updatedAt: U2, _k: { u: ['summary'] } })], M: { a: doc() }, B: { a: doc() } });
  assert.equal(s.leaves[0].src, 'user');
  assert.equal(s.leaves[0].group.src, 'user');
});

// ── P4 review fixes (tests drafted by Neon, checked by Claude) ──
test('ingest: missing doc not created on approxHead or null parentDataText; created with known P', () => {
  const incoming = [doc({ id: 'new', updatedAt: U2 })];

  const approxOut = run({ P: [], D: incoming, unit: { approxHead: true } });
  assert.equal(approxOut.creates.length, 0);
  assert.equal(decisionOf(approxOut, 'new', '@create'), 'conflict');
  assert.equal(approxOut.conflicts.length, 1);
  assert.equal(approxOut.conflicts[0].docId, 'new');
  assert.equal(approxOut.conflicts[0].reason, 'conflict');

  const nullParentOut = run({ P: null, D: incoming });
  assert.equal(nullParentOut.creates.length, 0);
  assert.equal(decisionOf(nullParentOut, 'new', '@create'), 'conflict');
  assert.equal(nullParentOut.conflicts.length, 1);
  assert.equal(nullParentOut.conflicts[0].docId, 'new');
  assert.equal(nullParentOut.conflicts[0].reason, 'conflict');

  const normalOut = run({ P: [], D: incoming });
  assert.equal(normalOut.creates.length, 1);
  assert.equal(normalOut.creates[0].docId, 'new');
  assert.equal(decisionOf(normalOut, 'new', '@create'), 'apply');
  assert.equal(normalOut.conflicts.length, 0);
});

test('ingest: revP source none applies store-unchanged leaf and conflicts when both sides changed', () => {
  const P = [doc()];
  const M = { a: doc({ title: 'T1', updatedAt: U1 }) };
  const D = [doc({ title: 'T2', summary: 'S1', updatedAt: U2 })];
  const out = run({ P, D, M, unit: { revP: { source: 'none', rev: null, approxAt: null } } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'apply');
  assert.deepEqual(out.leaves.map((l) => l.pathKey), [K('summary')]);
  assert.equal(out.leaves[0].group.ops[0].value, 'S1');
  assert.equal(decisionOf(out, 'a', K('title')), 'conflict');
  assert.equal(out.conflicts.length, 1);
  assert.equal(out.conflicts[0].docId, 'a');
});

test('ingest: unedited doc (D.updatedAt === P.updatedAt) with fewer authored clips still heals', () => {
  const authored = (n: number) => ({
    id: `c${n}`, n, number: n, clipNumber: n,
    videoPrompt: `v${n}`, imagePrompt: `i${n}`, narration: `n${n}`, text: `t${n}`,
  });
  const P = [doc({ clips: [] })];
  const D = [doc({ clips: [] })];
  const M = { a: doc({ clips: [authored(1), authored(2)], updatedAt: U1 }) };
  const out = run({ P, D, M, B: { a: P[0] } });
  assert.ok(out.heal.includes('lost-authored-clips'));
  assert.deepEqual(out.leaves, []);
  assert.deepEqual(out.docs, []);
});

test('ingest: both D.updatedAt and P.updatedAt undefined is not treated as unedited', () => {
  const P = [doc({ updatedAt: undefined })];
  const M = { a: doc({ updatedAt: undefined }) };
  const D = [doc({ summary: 'S1', updatedAt: undefined })];
  const out = run({ P, D, M, B: { a: P[0] } });
  assert.equal(decisionOf(out, 'a', K('summary')), 'apply');
  assert.equal(out.leaves.length, 1);
  assert.equal(out.docs[0].sameUpdatedAt, false);
});
