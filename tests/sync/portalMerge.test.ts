// 12/24/2026: a portal scene («Image 12A», «Image 12B», «VFX 12») and a scene with an ending picture («Image 13_END») go
// whole through the server's merge of two copies of a documentary. server.ts did not know their headers: it counted one
// scene less than the clips, rebuilt the text without the second picture, and never carried it from one clip to the other.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { transformSync } from 'esbuild';
import * as sceneHeaders from '../../server/sceneHeaders';
import { mergeClipVideoReview } from '../../src/sync/core/clipReview';
import { mergeClipFaces, mergeDocGraphicsAuto, mergeDocGraphicsLists } from '../../src/utils/docGraphics';
import { mergeDocGraphicsDesign } from '../../src/utils/docGraphicsDesign';
import { withNewerArchiveFields } from '../../src/utils/archiveImages';
import { planGroup } from '../../server/docStore/tx';
import { LOCKED_CLIP_FROZEN_FIELDS } from '../../src/sync/core/validate';

register('./assetStubHooks.mjs', import.meta.url);
const { buildRawClipsTextWithHeader, countAuthoredBlocksInRawText, ensureOperationalHeaderInRawClips, parseClipsFromRawText, specialSceneFields, stripOperationalHeaderOnly } = await import('../../src/utils/smartParsers');
const { DEFAULT_OPERATIONAL_HEADER } = await import('../../src/types');
const { mergeDocumentariesLists } = await import('../../src/utils/cloudSync');

const root = path.resolve(process.cwd());
const SERVER = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
const cut = (from: string, to: string) => {
  const a = SERVER.indexOf(from);
  const b = SERVER.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `server.ts: «${from}» … «${to}»`);
  return SERVER.slice(a, b);
};

/** The server's own merge: server.ts starts the server, so its functions are taken from the source. */
function serverMerge() {
  const block =
    cut('const FLOW_BATCH_CREATE_LINE =', '/**\n * §3 step 4') +
    cut('const SERVER_AUTO_SKELETON_RE', '// Real archive image fields of every clip') +
    cut('function normalizeServerBrollMotion(', 'function isTransientStagingEntry(');
  const deps: Record<string, any> = { ...sceneHeaders, mergeClipVideoReview, mergeClipFaces, mergeDocGraphicsAuto, mergeDocGraphicsLists, mergeDocGraphicsDesign, withNewerArchiveFields, specialSceneFields };
  const names = Object.keys(deps);
  const { code } = transformSync(`(function (${names.join(', ')}) { ${block}\nreturn { mergeServerDocObjects, mergeServerClipsPreservingAuthored, countServerAuthoredBlocksInRawText, ensureOperationalHeaderText, stripServerOperationalHeaderOnly }; })`, { loader: 'ts' });
  return (0, eval)(code)(...names.map((n) => deps[n]));
}
const S = serverMerge();

const STAGE8 = [
  'Image 11: Create an image of a lighthouse on a cliff at dusk, zero people present. fix the name to Inicial_11_create_an_image_in_16_9',
  'Clip 11: Generate a video of a lighthouse at dusk, slow dolly-in, zero people present.',
  'Image 12A [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image of a rain-streaked cabin window at night, zero people present.',
  'Image 12B [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image of the dark boat deck beyond the window, zero people present.',
  'VFX 12 (01:28 - 01:36) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 8s]: The camera goes through the wet glass.',
  'Image 13: Create an image of a keeper on the lantern terrace. fix the name to Inicial_13_create_an_image_in_16_9',
  'Image 13_END [Frames: START_END]: Create an image of the same keeper seen from behind.',
  'Clip 13: Generate a video of the camera going half a circle, 180 degrees, around the keeper.',
].join('\n\n');
const CLIPS: any[] = parseClipsFromRawText(STAGE8, [], 6, 8, []);
const RAW = buildRawClipsTextWithHeader(CLIPS, undefined, undefined, 6, 8, []);
const at = (h: number) => `2026-12-24T${h}:00:00.000Z`;
const doc = (over: any = {}) => ({ id: 'd', title: 't', updatedAt: at(10), operationalHeader: DEFAULT_OPERATIONAL_HEADER, rawClipsText: RAW, clips: CLIPS, promptConfig: {}, ...over });
const clipOf = (d: any, n: number) => d.clips.find((c: any) => c.clipNumber === n);
const labels = (raw: string) => raw.split('\n').map((l) => l.match(/^(?:Image|Clip|VFX) \d+\w*/)?.[0]).filter(Boolean);
const LABELS = ['Image 11', 'Clip 11', 'Image 12A', 'Image 12B', 'VFX 12', 'Image 13', 'Image 13_END', 'Clip 13'];
const SPECIAL = ['imagePrompt', 'endImagePrompt', 'vfxEngine', 'portalType', 'motionEnergy', 'vfxNote'] as const;
const special = (c: any) => Object.fromEntries(SPECIAL.map((k) => [k, c?.[k]]));

test('two equal copies: the text stays byte for byte, with the page and the server counting the same scenes', () => {
  assert.deepEqual(labels(RAW), LABELS);
  assert.equal(S.countServerAuthoredBlocksInRawText(RAW), 3);
  assert.equal(countAuthoredBlocksInRawText(RAW), 3);
  assert.equal(S.mergeServerDocObjects(doc({ updatedAt: at(11) }), doc()).rawClipsText, RAW);
});

test('clips that lost their prompts are filled again from the text, second picture included', () => {
  const empty = CLIPS.map((c) => ({ id: c.id, clipNumber: c.clipNumber, timeRange: c.timeRange, imagePrompt: '', videoPrompt: '' }));
  const m = S.mergeServerDocObjects(doc({ updatedAt: at(11), clips: empty }), doc({ clips: [] }));
  assert.deepEqual(special(clipOf(m, 12)), special(CLIPS[1]));
  assert.equal(clipOf(m, 12).videoPrompt, '');
  assert.equal(clipOf(m, 13).endImagePrompt, CLIPS[2].endImagePrompt);
  assert.equal(clipOf(m, 13).videoPrompt, CLIPS[2].videoPrompt);
  assert.equal(clipOf(m, 11).endImagePrompt, undefined);
});

test('a text kept as it was pasted: the server fills the ending picture from the same labels the page reads', () => {
  const empty = CLIPS.map((c) => ({ id: c.id, clipNumber: c.clipNumber, timeRange: c.timeRange, imagePrompt: '', videoPrompt: '' }));
  for (const label of ['Image 13_END [Frames: START_END] (01:36 - 01:44)', 'Image 13-END [Frames: START_END]', 'Image 13 END [Turn: HALF]', 'Image [13]_END', 'Final 13', '- Image 13_END', '**Image 13_END**']) {
    const pasted = STAGE8.replace('Image 13_END [Frames: START_END]', label);
    const m = S.mergeServerDocObjects(doc({ updatedAt: at(11), rawClipsText: pasted, clips: empty }), doc({ rawClipsText: pasted, clips: [] }));
    for (const [who, c] of [['server', clipOf(m, 13)], ['page', parseClipsFromRawText(pasted, [], 6, 8, [])[2]]] as const)
      assert.match(c.endImagePrompt || '', /^Image 13_END\b[^*]*: Create an image[^:]* the same keeper seen from behind/, `${who}: ${label}`);
  }
});

test('labels with a hyphen: the ending picture and the second plate never take the place of the first one', () => {
  const pasted = STAGE8.replace('Image 13_END [Frames: START_END]:', 'Image 13-END -').replace('Image 12A', 'Image 12-A').replace('Image 12B', 'Image 12-B');
  assert.deepEqual(parseClipsFromRawText(pasted, [], 6, 8, []).map(special), CLIPS.map(special), 'page');
  const empty = CLIPS.map((c) => ({ id: c.id, clipNumber: c.clipNumber, timeRange: c.timeRange, imagePrompt: '', videoPrompt: '' }));
  const filled = (raw: string) => S.mergeServerDocObjects(doc({ updatedAt: at(11), rawClipsText: raw, clips: empty }), doc({ rawClipsText: raw, clips: [] })).clips.map(special);
  assert.deepEqual(filled(pasted), filled(STAGE8.replace(' [Frames: START_END]', '')), 'server');
});

test('a text rebuilt from the clips keeps the portal and the ending picture, and the page reads them back', () => {
  const m = S.mergeServerDocObjects(doc({ updatedAt: at(11), rawClipsText: '' }), doc({ rawClipsText: '' }));
  assert.deepEqual(labels(m.rawClipsText), LABELS);
  const back: any[] = parseClipsFromRawText(m.rawClipsText, [], 6, 8, []);
  assert.deepEqual(special(back[1]), special(CLIPS[1]));
  assert.equal(back[2].endImagePrompt, CLIPS[2].endImagePrompt);
});

test('the copy with the newer prompts brings its portal whole, and one that does not know it never takes it away', () => {
  const ordinary = { id: CLIPS[1].id, clipNumber: 12, timeRange: CLIPS[1].timeRange, imagePrompt: 'Image 12: old window', videoPrompt: 'Clip 12: old window' };
  const newer = S.mergeServerClipsPreservingAuthored([{ ...ordinary, promptUpdatedAt: 1 }], [{ ...CLIPS[1], promptUpdatedAt: 2 }])[0];
  assert.deepEqual(special(newer), special(CLIPS[1]));
  assert.equal(newer.videoPrompt, '', 'a portal never keeps the Flow clip it had before');
  const empty = S.mergeServerClipsPreservingAuthored([{ ...ordinary, imagePrompt: '', videoPrompt: '' }], [CLIPS[1]])[0];
  assert.deepEqual(special(empty), special(CLIPS[1]));
  // same prompts, saved by a copy from before these fields existed
  const { endImagePrompt: _e, vfxNote: _n, portalType: _p, ...before } = CLIPS[1];
  assert.deepEqual(special(S.mergeServerClipsPreservingAuthored([before], [CLIPS[1]])[0]), special(CLIPS[1]));
  // taken away on purpose ('', src/utils/smartParsers.ts specialSceneFields): it stays away
  const gone = { ...ordinary, vfxEngine: 'FLOW', portalType: '', motionEnergy: 'calm', endImagePrompt: '', vfxNote: '' };
  assert.equal(S.mergeServerClipsPreservingAuthored([gone], [CLIPS[1]])[0].endImagePrompt, '');
  assert.equal(S.mergeServerClipsPreservingAuthored([gone], [CLIPS[1]])[0].vfxEngine, 'FLOW');
  // a clip that never was one gets no new keys
  const plain = S.mergeServerClipsPreservingAuthored([CLIPS[0]], [{ ...CLIPS[0], promptUpdatedAt: 5 }])[0];
  for (const k of ['vfxEngine', 'portalType', 'motionEnergy', 'endImagePrompt', 'vfxNote']) assert.equal(k in plain, k in CLIPS[0], k);
});

test('«Añadir Clip» with the number of a deleted portal, or of a scene with an ending picture, stays a blank clip', () => {
  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const from = app.indexOf('const newClip: DocumentaryClip = {');
  assert.ok(from > 0);
  const blank = (0, eval)(`(nextNum, rangeStr, newClipId) => (${app.slice(app.indexOf('{', from), app.indexOf('};', from) + 1)})`);
  for (const deleted of [CLIPS[1], CLIPS[2]]) {
    const added = blank(deleted.clipNumber, deleted.timeRange, () => 'clip-new');
    // the deleted scene is still in the other copy when the new one arrives
    const server = S.mergeServerClipsPreservingAuthored([added], [deleted])[0];
    const [page]: any[] = mergeDocumentariesLists([doc({ updatedAt: at(11), rawClipsText: '', clips: [added] })], [doc({ rawClipsText: '', clips: [deleted] })]);
    for (const c of [server, clipOf(page, deleted.clipNumber)]) {
      assert.deepEqual(special(c), { imagePrompt: added.imagePrompt, endImagePrompt: '', vfxEngine: 'FLOW', portalType: '', motionEnergy: 'calm', vfxNote: '' });
      assert.doesNotMatch(c.videoPrompt, /keeper/);
    }
  }
});

test('a documentary that opens with a portal keeps its prompts when the header is renewed', () => {
  const body = 'Image 01A [Engine: LAB2_VFX] [Portal: EYE_PORTAL]: a\n\nImage 01B: b\n\nVFX 01 (00:00 - 00:06) [Engine: LAB2_VFX]: c\n\nImage 02: d\n\nClip 02: e';
  for (const raw of [body, `Act as a historian, an old header.\n\n${body}`]) {
    assert.ok(S.ensureOperationalHeaderText(raw, DEFAULT_OPERATIONAL_HEADER).endsWith(`\n\n${body}`), 'server');
    assert.ok(ensureOperationalHeaderInRawClips(raw, DEFAULT_OPERATIONAL_HEADER).endsWith(`\n\n${body}`), 'page');
    assert.equal(S.countServerAuthoredBlocksInRawText(raw), 2, 'server');
  }
  assert.equal(countAuthoredBlocksInRawText(body.replace(/ \[[^\]]*\]/g, '')), 2, 'page');
  // all its prompts in one line, as Gemini gives them now and then: the move is not left inside the second picture
  assert.deepEqual(parseClipsFromRawText(STAGE8.replace(/\n\n/g, ' | '), [], 6, 8, []).map(special), CLIPS.map(special));
  // with its «VFX 01» line before its two pictures too
  const [a, b, vfx, ...rest] = body.split('\n\n');
  const vfxFirst = [vfx, a, b, ...rest].join('\n\n');
  for (const raw of [vfxFirst, `${DEFAULT_OPERATIONAL_HEADER}\n\n${vfxFirst}`]) {
    assert.ok(S.ensureOperationalHeaderText(raw, DEFAULT_OPERATIONAL_HEADER).endsWith(`\n\n${vfxFirst}`), 'server');
    assert.ok(ensureOperationalHeaderInRawClips(raw, DEFAULT_OPERATIONAL_HEADER).endsWith(`\n\n${vfxFirst}`), 'page');
    assert.equal(S.stripServerOperationalHeaderOnly(raw), vfxFirst, 'server');
    assert.equal(stripOperationalHeaderOnly(raw), vfxFirst, 'page');
  }
});

test('the document store: each line of a portal is a line of its own, and changing «Clip 11» does not take the portal away', () => {
  const now = doc();
  const line = (key: string, value: string, prev?: string) => planGroup(now, { ops: [{ op: 'line', path: ['rawClipsText', { line: key }], value, prev }] } as any, () => ({ value: prev }));
  const entry = (key: string) => RAW.split(/(?=^(?:Image|Clip|VFX) )/m).find((t) => t.startsWith(key))!;
  const clip11 = line('Clip 11', 'Clip 11: another movement', entry('Clip 11'));
  assert.equal(clip11.status, 'ops', JSON.stringify(clip11));
  assert.deepEqual((clip11 as any).ops.map((o: any) => [o.p[1].line, o.pv]), [['Clip 11', entry('Clip 11')]]);
  const plateB = line('Image 12B', 'Image 12B: another deck', entry('Image 12B'));
  assert.deepEqual((plateB as any).ops.map((o: any) => [o.p[1].line, o.pv]), [['Image 12B', entry('Image 12B')]]);
});

test('a locked documentary keeps its second picture too: the server freezes the clip fields the page does', () => {
  const listOf = (src: string, name: string) => [...src.slice(src.indexOf(`const ${name} = [`)).match(/\[([\s\S]*?)\]/)![1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const page = listOf(fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8'), 'PRODUCTION_LOCK_FROZEN_CLIP_FIELDS');
  assert.ok(page.includes('endImagePrompt'));
  assert.deepEqual(listOf(SERVER, 'LOCKED_CLIP_FROZEN_FIELDS'), page);
  assert.deepEqual([...LOCKED_CLIP_FROZEN_FIELDS], page);
});
