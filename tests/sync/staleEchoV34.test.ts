/**
 * P2.1 R1e / R1e-b (final plan P2 tests; design regression-case-v34.md): the real Video 34 case, rebuilt from git at
 * test time (commits 6daceecd, 2db24d8b, c6e07022, 93ec6ac7; never committed as fixtures). Skipped when the commits
 * are not in the repository. Asserted per leaf, never as a whole-doc oracle.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { checkStaleEcho } from '../../src/sync/core/staleEcho.ts';
import { pathLabel } from '../../src/sync/core/paths.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import type { Origin } from '../../server/docStore/journal.ts';

const DOC = 'doc-1796782682453-vv0i';
const COMMITS = { s0: '6daceecd', api: '2db24d8b', rawEcho: 'c6e07022', clipsEcho: '93ec6ac7' } as const;

function docAt(commit: string): any | null {
  try {
    const text = execFileSync('git', ['show', `${commit}:data/documentaries.json`], { maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' });
    const json = JSON.parse(text);
    const list = Array.isArray(json) ? json : json.documentaries || [];
    return list.find((d: any) => d?.id === DOC) || null;
  } catch {
    return null;
  }
}

const docs = Object.fromEntries(Object.entries(COMMITS).map(([k, c]) => [k, docAt(c)])) as Record<keyof typeof COMMITS, any>;
const missing = Object.values(docs).some((d) => !d);
const AGENT: Origin = { kind: 'agent', actor: 'agent:video-34', deviceKey: 'cli:local' };
const TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-1:local' };
const K = 1000;

function index(lines: Array<{ rev: number; before: any; after: any; origin: Origin }>): LeafIndex {
  const idx = new LeafIndex();
  for (const l of lines) {
    idx.addLine({
      seq: l.rev,
      rev: l.rev,
      docId: DOC,
      at: 1_797_000_000_000 + l.rev,
      origin: l.origin,
      ops: diffLeaves(l.before, l.after).map((o) => ({ p: o.p, k: o.k, ph: hashValue(o.pv), nh: hashValue(o.nv) })),
    });
  }
  idx.ready = true;
  return idx;
}

const strip = (d: any) => {
  const { rev: _rev, ...rest } = d || {};
  return rest;
};

test('R1e: c6e07022\'s whole rawClipsText after the API save is a line-by-line raw echo', { skip: missing && 'commits absent' }, () => {
  const idx = index([{ rev: K + 1, before: strip(docs.s0), after: strip(docs.api), origin: AGENT }]);
  const r = checkStaleEcho({
    docId: DOC,
    current: docs.api,
    incoming: { ...docs.api, rawClipsText: docs.rawEcho.rawClipsText },
    currentRev: K + 1,
    firstBootSeq: 1,
    sender: 'tab',
    rev: K,
    patchKeys: ['rawClipsText'],
    hasPutInfo: true,
    index: idx,
  });
  assert.ok(r.decisions.length >= 18, `only ${r.decisions.length} lines caught`);
  assert.deepEqual([...new Set(r.decisions.map((d) => d.reason))], ['raw-echo']);
  assert.ok(r.decisions.every((d) => d.path[0] === 'rawClipsText'));
});

test('R1e: 93ec6ac7\'s clips: the 18 reverted imagePrompts and clip 1\'s videoPrompt are raw echoes; mixed prompts apply', { skip: missing && 'commits absent' }, () => {
  const idx = index([{ rev: K + 1, before: strip(docs.s0), after: strip(docs.api), origin: AGENT }]);
  const r = checkStaleEcho({
    docId: DOC,
    current: docs.api,
    incoming: { ...docs.api, clips: docs.clipsEcho.clips },
    currentRev: K + 1,
    firstBootSeq: 1,
    sender: 'tab',
    rev: K,
    patchKeys: ['clips'],
    hasPutInfo: true,
    index: idx,
  });
  const labels = r.decisions.map((d) => `${pathLabel(d.path)}:${d.reason}`);
  const imageEchoes = r.decisions.filter((d) => d.reason === 'raw-echo' && d.path[d.path.length - 1] === 'imagePrompt');
  assert.equal(imageEchoes.length, 18, labels.join('\n'));
  assert.ok(
    r.decisions.some((d) => d.reason === 'raw-echo' && d.path[d.path.length - 1] === 'videoPrompt' && (d.path[1] as any)?.n === 1),
    `clip 1 videoPrompt not caught:\n${labels.join('\n')}`
  );
  // The 26 mixed prompts are values nobody ever had: never listed.
  const allImage = diffLeaves(docs.api, { ...docs.api, clips: docs.clipsEcho.clips }).filter((o) => o.p[o.p.length - 1] === 'imagePrompt');
  assert.ok(allImage.length >= 44, `expected the 45 changed imagePrompts, got ${allImage.length}`);
  assert.equal(allImage.length - imageEchoes.length >= 26, true);
});

test('R1e-b: with K after c6e07022 the 18 imagePrompts are applied (pins the miss)', { skip: missing && 'commits absent' }, () => {
  const afterRaw = { ...docs.api, rawClipsText: docs.rawEcho.rawClipsText };
  const idx = index([
    { rev: K + 1, before: strip(docs.s0), after: strip(docs.api), origin: AGENT },
    { rev: K + 2, before: strip(docs.api), after: strip(afterRaw), origin: TAB },
  ]);
  const r = checkStaleEcho({
    docId: DOC,
    current: afterRaw,
    incoming: { ...afterRaw, clips: docs.clipsEcho.clips },
    currentRev: K + 2,
    firstBootSeq: 1,
    sender: 'tab',
    rev: K + 2,
    patchKeys: ['clips'],
    hasPutInfo: true,
    index: idx,
  });
  assert.equal(r.decisions.filter((d) => d.path[d.path.length - 1] === 'imagePrompt').length, 0);
});
