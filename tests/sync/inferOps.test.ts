import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SRC,
  tagOf,
  tagUntagged,
  type SrcTag,
} from '../../src/sync/provenance.ts';
import {
  UNKNOWN,
  inferOps,
  type InferContext,
  type InferredGroup,
  type InferredOp,
} from '../../src/sync/inferOps.ts';
import {
  noteDocReplaced,
  docReplacedAt,
} from '../../src/sync/shadow.ts';
import { normalizeDocumentaryVoiceoverAudio } from '../../src/sync/core/clientNormalize.ts';

interface ClipLike {
  id: string;
  clipNumber: number;
  imagePrompt?: string;
  videoPrompt?: string;
  voiceoverText?: string;
  voiceoverAudioUrl?: string;
  [key: string]: unknown;
}

interface PromptConfigLike {
  TEMA_VIDEO?: string;
  GUION?: string;
  CAPTION_FONT_SIZE?: number;
  RESULTADO?: string;
  RESULTADO_MVRP?: string;
  EXTRA_KEY?: string;
  [key: string]: unknown;
}

interface DocLike {
  id: string;
  rev: number;
  title?: string;
  promptConfig: PromptConfigLike;
  clips: ClipLike[];
  [key: string]: unknown;
}

function makeDoc(overrides: Partial<DocLike> = {}): DocLike {
  return {
    id: 'doc-A',
    rev: 1,
    title: 'Test Documentary',
    promptConfig: {
      TEMA_VIDEO: 'old topic',
      GUION: 'initial script',
      CAPTION_FONT_SIZE: 32,
      RESULTADO: '',
      RESULTADO_MVRP: 'prev-mvrp',
      EXTRA_KEY: 'extra-value',
    },
    clips: [
      { id: 'c1', clipNumber: 1, imagePrompt: 'img-1', videoPrompt: 'v1' },
      { id: 'c2', clipNumber: 2, imagePrompt: 'img-2', videoPrompt: 'v1' },
    ],
    ...overrides,
  };
}

function tagDoc(doc: DocLike, ver: number, now: number, rawDoc: DocLike = doc): DocLike {
  return tagUntagged(doc, { ver, now, raw: { rev: rawDoc.rev, doc: rawDoc } });
}

interface FlatOp {
  group: InferredGroup;
  op: InferredOp;
}

function flattenOps(groups: InferredGroup[]): FlatOp[] {
  const out: FlatOp[] = [];
  for (const group of groups) {
    for (const op of group.ops) {
      out.push({ group, op });
    }
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

describe('inferOps — 13 P5 fixtures', () => {
  it('Fixture 1: topic textarea (A:20748) emits only TEMA_VIDEO with src user', () => {
    const doc = tagDoc(makeDoc({ rev: 1 }), 1, 1_000);

    const patch = {
      promptConfig: { ...doc.promptConfig, TEMA_VIDEO: 'new topic' },
    };
    const ctx: InferContext = {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      options: { src: 'user', source: 'user-topic' },
      now: 1_500,
    };

    const res = inferOps(patch, ctx);
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'TEMA_VIDEO']);
    assert.equal(ops[0].op.value, 'new topic');
    assert.equal(ops[0].op.prev, 'old topic');
    assert.equal(ops[0].group.src, 'user');
    assert.ok(res.diag.carried >= 5);
  });

  it('Fixture 2: caption setter (CCE:5024) emits only CAPTION_FONT_SIZE', () => {
    const doc = tagDoc(makeDoc({ rev: 2 }), 2, 2_000);

    const patch = {
      promptConfig: { ...doc.promptConfig, CAPTION_FONT_SIZE: 48 },
    };
    const res = inferOps(patch, {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      now: 2_100,
    });
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'CAPTION_FONT_SIZE']);
    assert.equal(ops[0].op.value, 48);
    assert.equal(ops[0].op.prev, 32);
    assert.ok(res.diag.carried >= 5);
  });

  it('Fixture 3: stale spread after await emits only GUION at srcRev 5 with closureLagRevs 1', () => {
    const docRev5 = tagDoc(
      makeDoc({
        rev: 5,
        promptConfig: { TEMA_VIDEO: 't5', GUION: 'g5', CAPTION_FONT_SIZE: 32 },
      }),
      5,
      5_000,
    );

    const docRev6 = tagDoc(
      makeDoc({
        rev: 6,
        promptConfig: { TEMA_VIDEO: 't6', GUION: 'g5', CAPTION_FONT_SIZE: 32 },
      }),
      6,
      6_000,
    );

    const patch = {
      promptConfig: { ...docRev5.promptConfig, GUION: 'new' },
    };
    const res = inferOps(patch, {
      targetDocId: docRev6.id,
      workingDoc: docRev6,
      closureDoc: docRev5,
      now: 6_500,
    });
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'GUION']);
    assert.equal(ops[0].op.value, 'new');
    assert.equal(ops[0].op.prev, 'g5');
    assert.equal(ops[0].op.srcRev, 5);
    assert.equal(res.diag.closureLagRevs, 1);
  });

  it('Fixture 4: focus scan before (stale closure) and after (latest-ref) fix', () => {
    const docRev2 = tagDoc(makeDoc({ rev: 2 }), 2, 10_000);
    noteDocReplaced(docRev2, 10_000);

    const docRev4 = tagDoc(
      makeDoc({
        rev: 4,
        promptConfig: { ...docRev2.promptConfig, TEMA_VIDEO: 'updated-at-4' },
      }),
      4,
      100_000,
    );

    // Before fix: handler holds stale closure replaced >60s ago.
    const beforeRes = inferOps(
      { promptConfig: { ...docRev2.promptConfig, GUION: 'focus-edit' } },
      {
        targetDocId: docRev4.id,
        workingDoc: docRev4,
        closureDoc: docRev2,
        now: 100_000,
        replacedAt: docReplacedAt,
      },
    );
    assert.ok(
      typeof beforeRes.diag.closureStaleMs === 'number' &&
        beforeRes.diag.closureStaleMs > 60_000,
    );
    assert.ok((beforeRes.diag.closureLagRevs ?? 0) > 0);

    // After fix: handler reads latest-ref (closure === workingDoc).
    const afterRes = inferOps(
      { promptConfig: { ...docRev4.promptConfig, GUION: 'focus-edit' } },
      {
        targetDocId: docRev4.id,
        workingDoc: docRev4,
        closureDoc: docRev4,
        now: 100_000,
        replacedAt: docReplacedAt,
      },
    );
    assert.equal(afterRes.diag.closureLagRevs, 0);
    assert.equal(afterRes.diag.closureStaleMs, undefined);
  });

  it('Fixture 5: MVRP partial untagged object emits only present key, no spurious del', () => {
    const doc = tagDoc(makeDoc({ rev: 3 }), 3, 3_000);

    // Untagged partial promptConfig (no spread from doc.promptConfig).
    const patch = {
      promptConfig: { RESULTADO_MVRP: 'ok' },
    };
    const res = inferOps(patch, {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      now: 3_500,
    });
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'RESULTADO_MVRP']);
    assert.equal(ops[0].op.value, 'ok');
    assert.equal(ops[0].op.prev, 'prev-mvrp');
    assert.equal(
      ops.filter((e) => e.op.op === 'del').length,
      0,
      'absent keys in untagged partial must not generate del ops',
    );
  });

  it('Fixture 6: index-based clip edit (A:26490) carries clip 0 and updates clip 1 videoPrompt', () => {
    const doc = tagDoc(makeDoc({ rev: 4 }), 4, 4_000);

    const next = [...doc.clips];
    next[1] = { ...next[1], videoPrompt: 'v2' };

    const res = inferOps(
      { clips: next },
      {
        targetDocId: doc.id,
        workingDoc: doc,
        closureDoc: doc,
        now: 4_100,
      },
    );
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['clips', { n: 2, id: 'c2' }, 'videoPrompt']);
    assert.equal(ops[0].op.value, 'v2');
    assert.equal(ops[0].op.prev, 'v1');
    assert.ok(res.diag.carried > 0);
  });

  it('Fixture 7: Stage-6 resend of every clip (A:18125) emits 0 ops and counts carried', () => {
    const doc = tagDoc(makeDoc({ rev: 5 }), 5, 5_000);

    const patch = {
      clips: doc.clips.map((c) => ({ ...c })),
    };
    const res = inferOps(patch, {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      now: 5_100,
    });

    assert.deepEqual(res.groups, []);
    assert.ok(res.diag.carried > 0);
  });

  it('Fixture 8: parser output without tags records untaggedArrays, no spurious removals', () => {
    const doc = tagDoc(makeDoc({ rev: 2 }), 2, 2_000);

    // Freshly constructed array and clip objects with no provenance tags.
    const patch = {
      clips: [{ id: 'c1', clipNumber: 1, imagePrompt: 'parsed-img-1' }],
    };
    const res = inferOps(patch, {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      now: 2_500,
    });
    const ops = flattenOps(res.groups);

    assert.ok(
      res.diag.untaggedArrays.includes('clips'),
      'untaggedArrays should include clips',
    );
    assert.equal(
      ops.filter((e) => e.op.op === 'remove').length,
      0,
      'untagged array must not trigger spurious removals',
    );
    for (const entry of ops) {
      assert.ok(
        entry.op.op === 'insert' || entry.op.prev === UNKNOWN,
        'untagged parser ops should use UNKNOWN prev or insert',
      );
    }
  });

  it('Fixture 9: "Anadir Clip" carries existing clips and emits 1 insert for n: 3', () => {
    const doc = tagDoc(makeDoc({ rev: 3 }), 3, 3_000);

    const patch = {
      clips: [...doc.clips, { id: 'c3', clipNumber: 3, imagePrompt: 'new' }],
    };
    const res = inferOps(patch, {
      targetDocId: doc.id,
      workingDoc: doc,
      closureDoc: doc,
      now: 3_100,
    });
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'insert');
    const pathStr = JSON.stringify(ops[0].op.path);
    assert.ok(pathStr.includes('"n":3'), `expected selector n: 3 in ${pathStr}`);
    assert.ok(res.diag.carried >= 2);
  });

  it('Fixture 10: delete by rest destructuring preserves tag and emits del', () => {
    const doc = tagDoc(makeDoc({ rev: 4 }), 4, 4_000);

    const { EXTRA_KEY: _drop, ...rest } = doc.promptConfig;
    assert.ok(tagOf(rest), 'rest destructuring must preserve SRC tag');

    const res = inferOps(
      { promptConfig: rest },
      {
        targetDocId: doc.id,
        workingDoc: doc,
        closureDoc: doc,
        now: 4_100,
      },
    );
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'del');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'EXTRA_KEY']);
  });

  it('Fixture 11: cross-doc tag and cross-doc-closure both drop with empty groups', () => {
    const docA = tagDoc(makeDoc({ id: 'doc-A', rev: 2 }), 2, 2_000);
    const docB = tagDoc(makeDoc({ id: 'doc-B', rev: 5 }), 5, 2_000);

    // Tagged container from doc-B applied to doc-A.
    const crossTagRes = inferOps(
      { promptConfig: { ...docB.promptConfig, TEMA_VIDEO: 'wrong-doc' } },
      {
        targetDocId: 'doc-A',
        workingDoc: docA,
        closureDoc: docA,
        now: 2_500,
      },
    );
    assert.equal(crossTagRes.diag.drop, 'cross-doc');
    assert.deepEqual(crossTagRes.groups, []);

    // Untagged patch with closureDoc belonging to doc-B.
    const crossClosureRes = inferOps(
      { promptConfig: { TEMA_VIDEO: 'wrong-closure' } },
      {
        targetDocId: 'doc-A',
        workingDoc: docA,
        closureDoc: docB,
        now: 2_500,
      },
    );
    assert.equal(crossClosureRes.diag.drop, 'cross-doc-closure');
    assert.deepEqual(crossClosureRes.groups, []);
  });

  it('Fixture 12: long-lived closure (2 hours) reports exact closureStaleMs and resolves prev from tag.work', () => {
    const docRev1 = tagDoc(
      makeDoc({
        rev: 1,
        promptConfig: { TEMA_VIDEO: 'two-hours-ago', GUION: 'g1' },
      }),
      1,
      1_000,
    );
    noteDocReplaced(docRev1, 1_000);

    const docRev3 = tagDoc(
      makeDoc({
        rev: 3,
        promptConfig: { TEMA_VIDEO: 'two-hours-ago', GUION: 'g3' },
      }),
      3,
      7_201_000,
    );

    const res = inferOps(
      { promptConfig: { ...docRev1.promptConfig, TEMA_VIDEO: 'late-change' } },
      {
        targetDocId: docRev3.id,
        workingDoc: docRev3,
        closureDoc: docRev1,
        now: 7_201_000,
        replacedAt: docReplacedAt,
      },
    );
    const ops = flattenOps(res.groups);

    assert.equal(res.diag.closureStaleMs, 7_200_000);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'TEMA_VIDEO']);
    assert.equal(ops[0].op.prev, 'two-hours-ago');
    assert.equal(ops[0].op.value, 'late-change');
  });

  it('Fixture 13: toggle back to an older value still emits set with prev from current rev', () => {
    const docRev2 = tagDoc(
      makeDoc({
        rev: 2,
        promptConfig: { TEMA_VIDEO: 'B', GUION: 'g' },
      }),
      2,
      2_000,
    );

    // User toggles TEMA_VIDEO back to 'A' (its rev-1 value).
    const res = inferOps(
      { promptConfig: { ...docRev2.promptConfig, TEMA_VIDEO: 'A' } },
      {
        targetDocId: docRev2.id,
        workingDoc: docRev2,
        closureDoc: docRev2,
        now: 2_200,
      },
    );
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'TEMA_VIDEO']);
    assert.equal(ops[0].op.value, 'A');
    assert.equal(ops[0].op.prev, 'B');
    assert.equal(ops[0].op.srcRev, 2);
  });
});

describe('inferOps — R3 worked example (§4.3)', () => {
  it('carries stale TEMA_VIDEO from rev 10 and emits only RESULTADO with prev "" and srcRev 10', () => {
    const renderR = tagDoc(
      makeDoc({
        rev: 10,
        promptConfig: { TEMA_VIDEO: 'old', RESULTADO: '' },
      }),
      10,
      10_000,
    );

    // While awaiting, Claude updates TEMA_VIDEO on rev 11.
    const workingDoc = tagDoc(
      makeDoc({
        rev: 11,
        promptConfig: { TEMA_VIDEO: 'by-claude', RESULTADO: '' },
      }),
      11,
      11_000,
    );

    const patch = {
      promptConfig: { ...renderR.promptConfig, RESULTADO: 'gemini-text' },
    };
    const res = inferOps(patch, {
      targetDocId: workingDoc.id,
      workingDoc,
      closureDoc: renderR,
      now: 12_000,
    });
    const ops = flattenOps(res.groups);

    assert.equal(ops.length, 1);
    assert.equal(ops[0].op.op, 'set');
    assert.deepEqual(ops[0].op.path, ['promptConfig', 'RESULTADO']);
    assert.equal(ops[0].op.value, 'gemini-text');
    assert.equal(ops[0].op.prev, '');
    assert.equal(ops[0].op.srcRev, 10);
    assert.ok(res.diag.carried >= 1, 'TEMA_VIDEO from rev 10 should be carried');
  });
});

describe('provenance tags — JS clone/copy survival', () => {
  it('survives spread, Object.assign, and rest destructuring; vanishes in JSON and structuredClone', () => {
    const doc = tagDoc(makeDoc({ rev: 7 }), 7, 7_000);

    const origTag: SrcTag | undefined = tagOf(doc.promptConfig);
    assert.ok(origTag, 'tagged promptConfig must have a SrcTag');
    assert.equal(
      Object.prototype.propertyIsEnumerable.call(doc.promptConfig, SRC),
      true,
    );

    const spread = { ...doc.promptConfig, TEMA_VIDEO: 'spread' };
    assert.deepEqual(tagOf(spread), origTag);

    const assigned = Object.assign({}, doc.promptConfig, { TEMA_VIDEO: 'assigned' });
    assert.deepEqual(tagOf(assigned), origTag);

    const { EXTRA_KEY: _omitted, ...rest } = doc.promptConfig;
    assert.deepEqual(tagOf(rest), origTag);

    const fromJson = JSON.parse(JSON.stringify(doc.promptConfig)) as Record<string, unknown>;
    assert.equal(tagOf(fromJson), undefined);

    const cloned = structuredClone(doc.promptConfig);
    assert.equal(tagOf(cloned), undefined);
  });
});

describe('clientNormalize — immutability', () => {
  it('normalizeDocumentaryVoiceoverAudio does not mutate a deep-frozen input', () => {
    const doc = makeDoc({
      clips: [
        {
          id: 'c1',
          clipNumber: 1,
          imagePrompt: 'img-1',
          voiceoverText: 'hello world',
          voiceoverAudioUrl: '/audio/c1.mp3',
        },
        {
          id: 'c2',
          clipNumber: 2,
          imagePrompt: 'img-2',
          voiceoverText: 'second line',
        },
      ],
    });
    const frozenDoc = deepFreeze(doc);

    let normalized: unknown;
    assert.doesNotThrow(() => {
      normalized = normalizeDocumentaryVoiceoverAudio(frozenDoc as never);
    });
    assert.ok(normalized && typeof normalized === 'object');
  });
});

describe('inferOps — mass removal suppression & stand-in drop', () => {
  it('suppresses >3 clip removals unless allowClearFields includes clips', () => {
    const clips: ClipLike[] = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i + 1}`,
      clipNumber: i + 1,
      imagePrompt: `img-${i + 1}`,
    }));
    const doc = tagDoc(makeDoc({ rev: 3, clips }), 3, 3_000);

    // Remove 4 clips (> 3 threshold), preserving tagged elements.
    const trimmed = doc.clips.slice(0, 2);

    const suppressed = inferOps(
      { clips: trimmed },
      {
        targetDocId: doc.id,
        workingDoc: doc,
        closureDoc: doc,
        now: 3_100,
      },
    );
    const suppressedOps = flattenOps(suppressed.groups);
    assert.ok(suppressed.diag.massRemovalSuppressed > 0);
    assert.equal(suppressedOps.filter((e) => e.op.op === 'remove').length, 0);

    const allowed = inferOps(
      { clips: trimmed },
      {
        targetDocId: doc.id,
        workingDoc: doc,
        closureDoc: doc,
        options: { allowClearFields: ['clips'] },
        now: 3_100,
      },
    );
    const allowedOps = flattenOps(allowed.groups);
    assert.equal(allowedOps.filter((e) => e.op.op === 'remove').length, 4);
  });

  it('drops with stand-in when chosenDocId !== targetDocId', () => {
    const doc = tagDoc(makeDoc({ id: 'doc-A', rev: 2 }), 2, 2_000);

    const res = inferOps(
      { promptConfig: { ...doc.promptConfig, TEMA_VIDEO: 'edit' } },
      {
        targetDocId: 'doc-A',
        chosenDocId: 'doc-B',
        workingDoc: doc,
        closureDoc: doc,
        now: 2_100,
      },
    );

    assert.equal(res.diag.drop, 'stand-in');
    assert.deepEqual(res.groups, []);
  });
});

describe('inferOps — review fixes (P5)', () => {
  it('a new untagged clip with the number of an existing one but another id is an insert, never a match', () => {
    const doc = tagDoc(makeDoc({ rev: 4 }), 4, 4_000);
    // clip 2 is replaced by a brand-new clip that took its number (fresh object, no tag, another id)
    const patch = { clips: [doc.clips[0], { id: 'c9', clipNumber: 2, imagePrompt: 'img-new', videoPrompt: 'v9' }] };
    const res = inferOps(patch, { targetDocId: doc.id, workingDoc: doc, closureDoc: doc, now: 4_100 });
    const ops = flattenOps(res.groups).map((f) => f.op);
    assert.ok(ops.some((o) => o.op === 'insert'), `expected an insert, got ${JSON.stringify(ops.map((o) => o.op))}`);
    assert.ok(!ops.some((o) => o.op === 'set'), 'no set ops onto the old clip c2');
  });
});
