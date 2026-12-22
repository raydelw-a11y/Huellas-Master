import test from 'node:test';
import assert from 'node:assert/strict';
import { guardForeignClips, isPositionalBrollFileName } from '../../server/foreignClipsGuard';

/** A documentary with `n` regular clips, each with an id and a file name of its own. */
function docWith(id: string, n: number, over: Record<number, Record<string, any>> = {}): any {
  const clips = [];
  for (let i = 1; i <= n; i++) {
    clips.push({
      id: `${id}-clip-${i}`,
      clipNumber: i,
      videoPrompt: `prompt ${id} ${i}`,
      videoSavedFileName: `${String(i).padStart(2, '0')}_Clip_Flow_1080p_${id}_${i}_4K.mp4`,
      ...(over[i] || {}),
    });
  }
  return { id, title: id, rawClipsText: `raw ${id}`, clips };
}
const BROLL = (n: number) => `${n}_Create_an_image_in_16_Broll_4K.mp4`;
const STILL = (n: number) => `${n}_Broll_Flow_structured_as_completely_still.jpg`;
const withClip = (doc: any, n: number, patch: Record<string, any>) => ({
  ...doc,
  clips: doc.clips.map((c: any) => (c.clipNumber === n ? { ...c, ...patch } : c)),
});
function run(list: any[], disk: any[]) {
  const warnings: string[] = [];
  const out = guardForeignClips(list, disk, (m) => warnings.push(m));
  return { out, warnings };
}

test('positional B-Roll names', () => {
  for (const n of [
    '46_Create_an_image_in_16_Broll_4K.mp4',
    '46_Create_an_image_of_a_Broll_4K.mp4',
    '07_B_Roll_STATIC_PAN_LEFT_Broll_4K.mp4',
    '46_Generate_a_video_in_16_Broll_4K.mov',
    '46_Broll_Flow_structured_as_completely_still_Broll_4K.webm',
    '46_Broll_4K.mp4',
    '46_Broll_Flow_structured_as_completely_still.jpg',
    '46_Broll_Flow_x.PNG',
  ]) {
    assert.equal(isPositionalBrollFileName(n), true, n);
  }
  for (const n of [
    '',
    null,
    '46_Clip_Flow_1080p_soldiers_marching_4K.mp4',
    'Clip_01_Create_a_video_@Fortaleza_Real_del_Louvre_1080p_20261027083500_4K.mp4',
    '46_Create_a_video_in_Gran_9411a6e5_4K.mp4',
    'Create_an_image_in_16_Broll_4K.mp4',
    '46_Broll_Flow_x.mp4',
    '46_photo.jpg',
  ]) {
    assert.equal(isPositionalBrollFileName(n), false, String(n));
  }
});

test('Video 36, clip 46: a B-Roll name only another documentary has at that number is stored', () => {
  // On disk: Video 31 has its B-Roll at clip 46; Video 36 still points at the still the job saved first
  const v31 = withClip(docWith('v31', 60), 46, { videoSavedFileName: BROLL(46), isStaticBroll: true });
  const v36 = withClip(docWith('v36', 60), 46, { videoSavedFileName: STILL(46), isStaticBroll: true });
  const disk = [v31, v36];
  // The tab (or the pipeline) links the rendered B-Roll of Video 36's own clip 46
  const incoming = withClip(v36, 46, { videoSavedFileName: BROLL(46), videoSavedAt: 123 });
  const { out, warnings } = run([v31, incoming], disk);
  assert.equal(out[1], incoming, 'the write is untouched');
  assert.deepEqual(warnings, []);
});

test('the still the job saves first is positional too', () => {
  // Another documentary was left pointing at its still for clip 12; this one's job now links its own
  const other = withClip(docWith('other', 40), 12, { videoSavedFileName: STILL(12) });
  const mine = docWith('mine', 40);
  const incoming = withClip(mine, 12, { videoSavedFileName: STILL(12) });
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.equal(out[1], incoming);
  assert.deepEqual(warnings, []);
});

test('several positional names in one write (many B-Rolls relinked at once) are stored', () => {
  const nums = [3, 9, 14, 20, 27, 33, 41];
  let other = docWith('other', 50);
  for (const n of nums) other = withClip(other, n, { videoSavedFileName: BROLL(n) });
  const mine = docWith('mine', 50);
  let incoming = mine;
  for (const n of nums) incoming = withClip(incoming, n, { videoSavedFileName: BROLL(n) });
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.equal(out[1], incoming, '7 positional names and no real evidence: nothing is foreign');
  assert.deepEqual(warnings, []);
});

test('a wrong folder (files with names of their own) is still caught: a few are swapped', () => {
  const other = docWith('other', 40);
  const mine = docWith('mine', 40);
  // 2 of 40 clips of «mine» arrive tied to files of «other»
  let incoming = withClip(mine, 5, { videoSavedFileName: other.clips[4].videoSavedFileName });
  incoming = withClip(incoming, 6, { videoSavedFileName: other.clips[5].videoSavedFileName });
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.deepEqual(out[1].clips[4], mine.clips[4], 'clip 5 is the one on disk again');
  assert.deepEqual(out[1].clips[5], mine.clips[5]);
  assert.equal(out[1].clips.length, 40);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Swapped 2 foreign clip\(s\) of mine .*#5 05_Clip_Flow_1080p_other_5_4K\.mp4, #6 /);
});

test('with real evidence in the write, positional names count as before', () => {
  let other = docWith('other', 40);
  for (const n of [10, 11, 12]) other = withClip(other, n, { videoSavedFileName: BROLL(n) });
  const mine = docWith('mine', 40);
  // 2 files with names of their own + 3 positional names of «other»: 5 foreign → the whole list is rejected
  let incoming = withClip(mine, 5, { videoSavedFileName: other.clips[4].videoSavedFileName });
  incoming = withClip(incoming, 6, { videoSavedFileName: other.clips[5].videoSavedFileName });
  for (const n of [10, 11, 12]) incoming = withClip(incoming, n, { videoSavedFileName: BROLL(n) });
  incoming = { ...incoming, rawClipsText: 'raw from the wrong folder' };
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.deepEqual(out[1].clips, mine.clips);
  assert.equal(out[1].rawClipsText, 'raw mine');
  assert.match(warnings[0], /Rejected clips of mine: 5\/40 belong to another documentary/);
});

test('a clip object of another documentary (foreign id) is still swapped', () => {
  const other = docWith('other', 40);
  const mine = docWith('mine', 40);
  const incoming = { ...mine, clips: mine.clips.map((c: any) => (c.clipNumber === 7 ? { ...other.clips[6] } : c)) };
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.deepEqual(out[1].clips[6], mine.clips[6]);
  assert.match(warnings[0], /Swapped 1 foreign clip/);
});

test('a mostly-foreign list is still rejected whole', () => {
  const other = docWith('other', 12);
  const mine = docWith('mine', 12);
  const incoming = { ...mine, clips: other.clips.slice(0, 6).concat(mine.clips.slice(6)), rawClipsText: 'x' };
  const { out, warnings } = run([other, incoming], [other, mine]);
  assert.deepEqual(out[1].clips, mine.clips);
  assert.equal(out[1].rawClipsText, 'raw mine');
  assert.match(warnings[0], /Rejected clips of mine: 6\/12/);
});

test('first clips of a documentary: files of another one are rejected, positional names alone are not', () => {
  let other = docWith('other', 20);
  for (const n of [2, 4]) other = withClip(other, n, { videoSavedFileName: BROLL(n) });
  const empty = { id: 'new', title: 'new', rawClipsText: '', clips: [] as any[] };
  const fresh = docWith('new', 20, {});
  // names of its own from «other»: rejected
  let wrong = { ...empty, clips: fresh.clips.map((c: any, i: number) => (i < 5 ? { ...c, videoSavedFileName: other.clips[10 + i].videoSavedFileName } : { ...c, videoSavedFileName: '' })) };
  let r = run([other, wrong], [other, empty]);
  assert.deepEqual(r.out[1].clips, []);
  assert.match(r.warnings[0], /Rejected the first clips of new: 5\/20/);
  // only positional names: stored
  const positional = { ...empty, clips: fresh.clips.map((c: any) => ({ ...c, videoSavedFileName: c.clipNumber === 2 || c.clipNumber === 4 ? BROLL(c.clipNumber) : '' })) };
  r = run([other, positional], [other, empty]);
  assert.equal(r.out[1], positional);
  assert.deepEqual(r.warnings, []);
});

test('names two documentaries share, own names and a single documentary are left alone', () => {
  const a = withClip(docWith('a', 20), 3, { videoSavedFileName: 'shared_name_4K.mp4' });
  const b = withClip(docWith('b', 20), 3, { videoSavedFileName: 'shared_name_4K.mp4' });
  const c = docWith('c', 20);
  const incoming = withClip(c, 3, { videoSavedFileName: 'shared_name_4K.mp4' });
  assert.equal(run([a, b, incoming], [a, b, c]).out[2], incoming, 'ambiguous name');
  const list = [docWith('only', 5)];
  assert.equal(run(list, list).out, list, 'fewer than two docs on disk: the list itself');
  assert.equal(run([a], [a, b]).out[0], a, 'unchanged doc');
});

// The guard as it was before 12/22/2026 (server.ts), kept here as the reference: with real evidence in a write, or with
// no foreign name at all, the new guard must answer exactly the same.
function legacyGuard(list: any[], disk: any[]): any[] {
  if (disk.length < 2) return list;
  const AMBIGUOUS = '*';
  const idOwner = new Map<string, string>();
  const fileOwner = new Map<string, string>();
  const claim = (m: Map<string, string>, key: string, docId: string) => {
    if (!key) return;
    const prev = m.get(key);
    m.set(key, prev && prev !== docId ? AMBIGUOUS : docId);
  };
  const diskById = new Map<string, any>();
  for (const d of disk) {
    if (!d?.id) continue;
    diskById.set(d.id, d);
    for (const c of Array.isArray(d.clips) ? d.clips : []) {
      claim(idOwner, String(c?.id || '').trim(), d.id);
      claim(fileOwner, String(c?.videoSavedFileName || '').trim(), d.id);
    }
  }
  const ownedByOther = (m: Map<string, string>, key: string, docId: string) => {
    const owner = key ? m.get(key) : undefined;
    return Boolean(owner && owner !== AMBIGUOUS && owner !== docId);
  };
  return list.map((doc: any) => {
    const diskDoc = doc?.id ? diskById.get(doc.id) : null;
    if (!diskDoc || !Array.isArray(doc.clips) || doc.clips.length === 0) return doc;
    const diskClips: any[] = Array.isArray(diskDoc.clips) ? diskDoc.clips : [];
    if (diskClips.length === 0) {
      const foreignFiles = doc.clips.filter((c: any) =>
        ownedByOther(fileOwner, String(c?.videoSavedFileName || '').trim(), doc.id)
      ).length;
      if (foreignFiles >= 3 || (foreignFiles > 0 && foreignFiles / doc.clips.length >= 0.25)) {
        return { ...doc, clips: diskClips, rawClipsText: diskDoc.rawClipsText };
      }
      return doc;
    }
    const isForeign = (c: any) =>
      ownedByOther(idOwner, String(c?.id || '').trim(), doc.id) ||
      ownedByOther(fileOwner, String(c?.videoSavedFileName || '').trim(), doc.id);
    const foreignCount = doc.clips.filter(isForeign).length;
    if (foreignCount === 0) return doc;
    if (foreignCount >= 5 || foreignCount / doc.clips.length >= 0.25) {
      return {
        ...doc,
        clips: diskClips,
        ...(typeof diskDoc.rawClipsText === 'string' ? { rawClipsText: diskDoc.rawClipsText } : {}),
      };
    }
    const diskByNum = new Map<number, any>(diskClips.map((c: any) => [Number(c?.clipNumber), c]));
    return {
      ...doc,
      clips: doc.clips.map((c: any) => (isForeign(c) ? diskByNum.get(Number(c?.clipNumber)) || null : c)).filter(Boolean),
    };
  });
}

test('same answer as the guard of before whenever a write carries real evidence or no foreign name', () => {
  let seed = 20261222;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = (n: number) => Math.floor(rnd() * n);
  let same = 0;
  let differ = 0;
  for (let round = 0; round < 400; round++) {
    const sizes = [8 + pick(40), 8 + pick(40), pick(3) === 0 ? 0 : 8 + pick(40)];
    const disk = sizes.map((n, i) => {
      let d = docWith(`d${i}`, n);
      // some B-Rolls with positional names on each documentary
      for (const c of d.clips) if (pick(6) === 0) d = withClip(d, c.clipNumber, { videoSavedFileName: BROLL(c.clipNumber) });
      return d;
    });
    const target = 2;
    const src = disk[pick(2)];
    const base = sizes[target] === 0 ? docWith('d2', 8 + pick(20)) : disk[target];
    let incoming = sizes[target] === 0 ? { ...base, clips: base.clips.map((c: any) => ({ ...c, videoSavedFileName: '' })) } : base;
    let hard = false;
    let positionalForeign = 0;
    const changes = pick(8);
    for (let k = 0; k < changes; k++) {
      const n = 1 + pick(incoming.clips.length);
      const from = src.clips[n - 1];
      if (!from) continue;
      const kind = pick(3);
      if (kind === 0) {
        incoming = withClip(incoming, n, { videoSavedFileName: from.videoSavedFileName });
      } else if (kind === 1) {
        incoming = withClip(incoming, n, { videoSavedFileName: BROLL(n) });
      } else {
        incoming = { ...incoming, clips: incoming.clips.map((c: any) => (c.clipNumber === n ? { ...from } : c)) };
      }
    }
    // classify the write by the legacy notion of ownership
    const owners = new Map<string, Set<string>>();
    const idOwners = new Map<string, Set<string>>();
    for (const d of disk) for (const c of d.clips) {
      if (c.videoSavedFileName) owners.set(c.videoSavedFileName, (owners.get(c.videoSavedFileName) || new Set()).add(d.id));
      idOwners.set(c.id, (idOwners.get(c.id) || new Set()).add(d.id));
    }
    const single = (m: Map<string, Set<string>>, key: string) => {
      const o = m.get(key);
      return Boolean(key && o && o.size === 1 && !o.has('d2'));
    };
    for (const c of incoming.clips) {
      const fileForeign = single(owners, c.videoSavedFileName);
      if (single(idOwners, c.id) || (fileForeign && !isPositionalBrollFileName(c.videoSavedFileName))) hard = true;
      else if (fileForeign) positionalForeign++;
    }
    const list = [disk[0], disk[1], incoming];
    const got = guardForeignClips(list, disk, () => {});
    const want = legacyGuard(list, disk);
    if (hard || positionalForeign === 0) {
      assert.deepEqual(got, want, `round ${round}`);
      same++;
    } else {
      // only positional names: stored as sent
      assert.equal(got[2], incoming, `round ${round}`);
      differ++;
    }
  }
  assert.ok(same > 100, `compared ${same}`);
  assert.ok(differ >= 10, `positional-only writes ${differ}`);
});
