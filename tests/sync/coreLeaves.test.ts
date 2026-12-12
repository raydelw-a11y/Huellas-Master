import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  NonFiniteNumberError,
  canonicalEqual,
  canonicalJson,
  hashValue,
  pureSha256HexForTests,
  setSha256Hex,
} from '../../src/sync/core/canonical.ts';
import { parseRawClipsText, joinRawClipsText } from '../../src/sync/core/rawLines.ts';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { alignKeyOrder, applyOps, invertOps, sameDoc } from '../../src/sync/core/apply.ts';
import { pathKey, pathLabel } from '../../src/sync/core/paths.ts';

const nodeSha = (t: string) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

test('canonical JSON: sorted keys, absent ≡ undefined, exact types, -0, NaN rejected', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: undefined, c: '6' } }), '{"a":{"c":"6"},"b":1}');
  assert.equal(canonicalJson([1, undefined, -0]), '[1,null,0]');
  assert.ok(!canonicalEqual({ a: '6' }, { a: 6 }));
  assert.ok(!canonicalEqual({ a: null }, {}));
  assert.ok(!canonicalEqual({ a: '' }, {}));
  assert.ok(canonicalEqual({ a: undefined }, {}));
  assert.throws(() => canonicalJson({ a: NaN }), NonFiniteNumberError);
  assert.throws(() => canonicalJson([Infinity]), NonFiniteNumberError);
});

test('hash: the pure SHA-256 and node:crypto agree (parity), 32 hex', () => {
  for (const s of ['', 'abc', 'ñandú «Nano Banana 3» — 🎬', 'x'.repeat(200_000)]) {
    assert.equal(pureSha256HexForTests(s), nodeSha(s));
  }
  const v = { topic: 'Roma', clips: [{ clipNumber: 1, id: 'clip-1' }] };
  const pure = hashValue(v);
  setSha256Hex(nodeSha);
  try {
    assert.equal(hashValue(v), pure);
    assert.match(pure, /^[0-9a-f]{32}$/);
  } finally {
    setSha256Hex(pureSha256HexForTests);
  }
});

test('paths: dotted file names stay one segment; clip id is not part of the slot key', () => {
  assert.notEqual(pathKey(['clipFaces', 'Video_33_clip_012_4K.mp4']), pathKey(['clipFaces', 'Video_33_clip_012_4K', 'mp4']));
  assert.equal(pathKey(['clips', { n: 12, id: 'clip-12-a' }, 'videoPrompt']), pathKey(['clips', { n: 12 }, 'videoPrompt']));
  assert.notEqual(pathKey(['clips', { n: 12, occ: 1 }]), pathKey(['clips', { n: 12 }]));
  assert.equal(pathLabel(['clips', { n: 12 }, 'videoPrompt']), 'clips[#12]/videoPrompt');
});

const RAW = [
  'OPERATIONAL HEADER line 1',
  'use Nano Banana 3',
  '',
  'Image 01: a castle at dawn',
  '',
  'Clip 01 (00:00 - 00:08): slow push in',
  '',
  'Image 02 [B-Roll: STATIC_PAN_LEFT]: a quiet street',
  '',
  '=== ON-SCREEN GRAPHICS ===',
  'date_card | 1999 | New York | x',
  'Image 9: not a label inside the block',
  '=== END ON-SCREEN GRAPHICS ===',
  '',
  'Clip 10: last',
].join('\n');

test('rawClipsText: exact round trip, unpadded keys, graphics block, duplicates → whole-field mode', () => {
  const e = parseRawClipsText(RAW)!;
  assert.ok(e);
  assert.deepEqual(
    e.map((x) => x.key),
    ['@header', 'Image 1', 'Clip 1', 'Image 2', '@graphics', 'Clip 10']
  );
  assert.equal(joinRawClipsText(e), RAW);
  assert.equal(joinRawClipsText(parseRawClipsText('Image 1: only')!), 'Image 1: only');
  assert.equal(parseRawClipsText('Image 1: a\nImage 01: b'), null);
  assert.equal(parseRawClipsText(42), null);
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic round trips
// ---------------------------------------------------------------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeDoc(r: () => number, i: number) {
  const nClips = 2 + Math.floor(r() * 6);
  const clips = Array.from({ length: nClips }, (_, k) => ({
    id: `clip-${k + 1}-${i}`,
    clipNumber: k + 1,
    videoPrompt: `Clip ${k + 1}: v${k}`,
    imagePrompt: `Image ${k + 1}: i${k}`,
    reviewedForEditor: r() > 0.5,
    frameKeys9x16: r() > 0.7 ? [{ t: 0, z: 1 }] : undefined,
  }));
  const lines = ['HEADER', ''];
  for (const c of clips) lines.push(`Image ${String(c.clipNumber).padStart(2, '0')}: img ${c.clipNumber}`, '', `Clip ${c.clipNumber}: vid`, '');
  return {
    id: `doc-${i}`,
    title: `Doc ${i}`,
    topic: 'Roma',
    updatedAt: '2026-12-01T00:00:00.000Z',
    promptConfig: { TEMA_VIDEO: 'Roma', PRODUCTION_LOCKED: 'NO', CAPTION_MAX_CHARS: 54 },
    clipFaces: { 'Video_1_clip_001_4K.mp4': { at: 1, faces: [] } },
    references: [
      { id: 'ref-1', tag: '@a', imageUrl: '' },
      { id: 'ref-2', tag: '@b', imageUrl: 'x' },
    ],
    timelineSentences: [{ text: 'a', start: 0, end: 1 }],
    rawClipsText: lines.join('\n'),
    clips,
  };
}

function mutate(doc: any, r: () => number) {
  const d = JSON.parse(JSON.stringify(doc));
  const steps = 1 + Math.floor(r() * 6);
  for (let s = 0; s < steps; s++) {
    const pick = Math.floor(r() * 14);
    switch (pick) {
      case 0:
        d.topic = `T${Math.floor(r() * 100)}`;
        break;
      case 1:
        delete d.topic;
        break;
      case 2:
        d.promptConfig[`K${Math.floor(r() * 5)}`] = String(Math.floor(r() * 9));
        break;
      case 3:
        delete d.promptConfig.TEMA_VIDEO;
        break;
      case 4: {
        const n = Math.max(0, ...d.clips.map((c: any) => c.clipNumber)) + 1;
        const at = Math.floor(r() * (d.clips.length + 1));
        d.clips.splice(at, 0, { id: `clip-${n}-new`, clipNumber: n, videoPrompt: 'new' });
        break;
      }
      case 5:
        if (d.clips.length) d.clips.splice(Math.floor(r() * d.clips.length), 1);
        break;
      case 6:
        if (d.clips.length > 1) d.clips.reverse();
        break;
      case 7:
        if (d.clips.length) {
          const c = d.clips[Math.floor(r() * d.clips.length)];
          c.videoPrompt = `edited ${r()}`;
          c.id = r() > 0.5 ? c.id : `${c.id}-regen`;
          if (r() > 0.5) delete c.reviewedForEditor;
        }
        break;
      case 8: {
        const parts = d.rawClipsText.split('\n');
        const idx = Math.floor(r() * parts.length);
        if (/^(Image|Clip) /.test(parts[idx])) parts[idx] = parts[idx] + ' (edited)';
        else parts.splice(idx, 0, 'Image 99: brand new line');
        d.rawClipsText = parts.join('\n');
        break;
      }
      case 9: {
        const e = parseRawClipsText(d.rawClipsText);
        if (e && e.length > 2) {
          const moved = e.splice(1, 1)[0];
          e.push({ key: moved.key, text: moved.text.endsWith('\n') ? moved.text : moved.text + '\n' });
          d.rawClipsText = joinRawClipsText(e);
        }
        break;
      }
      case 10:
        d.references.push({ id: `ref-${Math.floor(r() * 1e6)}`, tag: '@n' });
        break;
      case 11:
        d.references = [...d.references].reverse();
        if (d.references.length) d.references[0] = { ...d.references[0], imageUrl: 'changed' };
        break;
      case 12:
        d.timelineSentences = [{ text: 'b', start: 0, end: 2 }];
        break;
      case 13:
        // Duplicate a clip number (CapCut shape): the collection becomes one whole value.
        if (d.clips.length) d.clips.push({ ...d.clips[0] });
        break;
    }
  }
  return d;
}

test('diffLeaves + applyOps: apply(a, diff(a, b)) == b and the inverse gives a back (synthetic, 400 pairs)', () => {
  const r = rng(12345);
  for (let i = 0; i < 400; i++) {
    const a = makeDoc(r, i);
    const b = mutate(a, r);
    const ops = diffLeaves(a, b);
    const res = applyOps(a, ops);
    assert.deepEqual(res.skipped, [], `skipped ops in pair ${i}`);
    assert.ok(sameDoc(res.doc, b), `forward mismatch in pair ${i}`);
    const back = applyOps(res.doc, invertOps(ops));
    assert.deepEqual(back.skipped, [], `skipped inverse ops in pair ${i}`);
    assert.ok(sameDoc(back.doc, a), `inverse mismatch in pair ${i}`);
    // The writer's key order comes back byte for byte.
    assert.equal(JSON.stringify(alignKeyOrder(res.doc, b)), JSON.stringify(b), `key order in pair ${i}`);
  }
});

test('applyOps never mutates its input', () => {
  const r = rng(7);
  const a = makeDoc(r, 1);
  const before = JSON.stringify(a);
  const b = mutate(a, r);
  applyOps(a, diffLeaves(a, b));
  assert.equal(JSON.stringify(a), before);
});

test('ops address leaves: one clip field, one promptConfig key, one rawClipsText line', () => {
  const a = makeDoc(rng(3), 2);
  const b = JSON.parse(JSON.stringify(a));
  b.clips[1].videoPrompt = 'changed';
  b.promptConfig.TEMA_VIDEO = 'Roma antigua';
  b.rawClipsText = b.rawClipsText.replace('Image 02: img 2', 'Image 02: img 2 edited');
  const ops = diffLeaves(a, b);
  assert.deepEqual(
    ops.map((o) => pathLabel(o.p)).sort(),
    ['clips[#2]/videoPrompt', 'promptConfig/TEMA_VIDEO', 'rawClipsText[Image 2]'].sort()
  );
});

test('a stale whole-doc writer changes only its own leaves when applied to a newer current (R0 shape)', () => {
  const base = makeDoc(rng(5), 3);
  // Someone else changed clip 1 and the topic after the writer read `base`.
  const current = JSON.parse(JSON.stringify(base));
  current.clips[0].videoPrompt = 'newer elsewhere';
  current.topic = 'Newer topic';
  // The writer changed clip 2 only, from its stale copy.
  const writer = JSON.parse(JSON.stringify(base));
  writer.clips[1].videoPrompt = 'writer edit';
  const res = applyOps(current, diffLeaves(base, writer));
  assert.deepEqual(res.skipped, []);
  assert.equal((res.doc as any).clips[0].videoPrompt, 'newer elsewhere');
  assert.equal((res.doc as any).topic, 'Newer topic');
  assert.equal((res.doc as any).clips[1].videoPrompt, 'writer edit');
});

// ---------------------------------------------------------------------------------------------------------------
// Real data: pairs of git snapshots of data/documentaries.json (read at test time, never committed as fixtures)
// ---------------------------------------------------------------------------------------------------------------

function gitSnapshots(): Array<{ rev: string; docs: any[] }> | null {
  try {
    const revs = execFileSync('git', ['log', '--format=%H', '-n', '400', '--', 'data/documentaries.json'], {
      encoding: 'utf8',
      maxBuffer: 1 << 20,
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    if (revs.length < 4) return null;
    const picks = [revs[0], revs[Math.floor(revs.length / 3)], revs[Math.floor((2 * revs.length) / 3)], revs[revs.length - 1]];
    return picks.map((rev) => ({
      rev,
      docs: JSON.parse(
        execFileSync('git', ['show', `${rev}:data/documentaries.json`], { encoding: 'utf8', maxBuffer: 64 << 20 })
      ),
    }));
  } catch {
    return null;
  }
}

test('diffLeaves + applyOps round trip on pairs of 4 git snapshots of the real data', (t) => {
  const snaps = gitSnapshots();
  if (!snaps) {
    t.skip('git history not available');
    return;
  }
  let pairs = 0;
  let opsTotal = 0;
  for (let i = 0; i < snaps.length; i++) {
    for (let j = 0; j < snaps.length; j++) {
      if (i === j) continue;
      const aById = new Map(snaps[i].docs.map((d: any) => [d.id, d]));
      for (const b of snaps[j].docs) {
        const a = aById.get(b.id);
        const ops = diffLeaves(a, b);
        opsTotal += ops.length;
        const res = applyOps(a || {}, ops);
        assert.deepEqual(res.skipped, [], `skipped ops for ${b.id} ${snaps[i].rev.slice(0, 8)}→${snaps[j].rev.slice(0, 8)}`);
        assert.ok(sameDoc(res.doc, b), `forward mismatch for ${b.id}`);
        const back = applyOps(res.doc, invertOps(ops));
        assert.ok(sameDoc(back.doc, a || {}), `inverse mismatch for ${b.id}`);
        assert.equal(JSON.stringify(alignKeyOrder(res.doc, b)), JSON.stringify(b), `key order for ${b.id}`);
        pairs++;
      }
    }
  }
  assert.ok(pairs > 0);
  t.diagnostic(`${pairs} doc pairs, ${opsTotal} ops`);
});
