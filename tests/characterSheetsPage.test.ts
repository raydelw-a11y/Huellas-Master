// The character sheets on the page (12/24/2026): the note the parser takes from Gemini's @tags before the cleaner takes them
// out, and that nothing loses it: another reading, the audit, the merges of the page and of the server, a tab from before.
// Run: npx tsx --test tests/characterSheetsPage.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { mergeSpecialSceneFields } from '../server/sceneHeaders';
import { markOf } from '../src/utils/characterSheets';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildRawClipsTextWithHeader, characterSheetsOf, isAnonymousRoleReferenceTag, parseClipsFromRawText, pictureSheetsOf, sanitizeImagePromptForFlowSafety, syncAndAuditProductionClips } = await import('../src/utils/smartParsers');
const { mergeDocumentariesLists, stripHeavyMediaForStorage } = await import('../src/utils/cloudSync');

const ref = (tag: string, who: string, category = 'persona'): any => ({
  id: tag, tag, category, description: tag, isCreated: false,
  prompt: `Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet (6 distinct views in a single 3x2 grid image), depicting ${who} against a clean neutral studio background.`,
});
const GOVERNOR = '@Colonial_Governor_1720';
const PRINTER = '@Kingston_Colonial_Printer_1721';
const REFS = [
  ref(GOVERNOR, 'a 55-year-old white English-born male colonial governor, fair ruddy skin, short white powdered wig, clean-shaven'),
  ref(PRINTER, 'a 42-year-old white Scottish-born male printer, pale skin, brown hair tied back, short brown beard'),
  ref('@Nassau_Harbor_1718', 'the wooden wharves of a small harbour', 'lugar'),
];
const TAIL = '35mm lens, no text, no music.';
const image = (n: string, body: string, name = `Inicial_${n}`) => `Image ${n}: Create an image in 16-9 horizontal aspect ratio ${body}, ${TAIL} fix the name to ${name}_create_an_image_in_16_9`;
const video = (n: string, body: string) => `Clip ${n}: Create a cinematic 8-second video showing a medium shot, slow push in, ${body}, ${TAIL} fix the name to Clip_${n}_generate_a_video_in_16_9`;
const RAW = [
  image('01', `of ${GOVERNOR}, in a navy coat, standing at the rail of a 1720 sloop off @Nassau_Harbor_1718`),
  video('01', 'an official standing at the rail'),
  image('02', `the ink-stained hands of ${PRINTER} on a domed stone muller, [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_ZOOM_IN]`, 'Broll_02'),
  image('03', `of ${PRINTER}, in a canvas apron, seen exactly from the FRONT on a wharf`),
  `Image 03_END [Frames: START_END] [Turn: QUARTER]: Create an image in 16-9 horizontal aspect ratio of ${PRINTER}, in the same canvas apron, seen from his right side in clean profile, ${TAIL} fix the name to Final_03_create_an_image_in_16_9`,
  video('03', 'the camera orbits a quarter of a circle, 90 degrees, around the man while he waves his hat'),
  `Image 04A [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image in 16-9 horizontal aspect ratio of a window with zero people present, ${TAIL}`,
  `Image 04B [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image in 16-9 horizontal aspect ratio of ${GOVERNOR} at a desk beyond the window, ${TAIL}`,
  'VFX 04 (00:22 - 00:30) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 8s]: The camera goes through the glass.',
  image('05', 'of an anonymous sailor hauling a rope'),
  video('05', 'a sailor hauling a rope'),
].join('\n\n');
const parse = (raw: string, before: any[] = []): any[] => parseClipsFromRawText(raw, before, 6, 8, REFS);
const CLIPS = parse(RAW);
const holds = (c: any, side: 'image' | 'endImage' = 'image') => Boolean(c[`${side}Sheets`]) && c[`${side}Sheets`].of === markOf(c[`${side}Prompt`]);
const docOf = (clips: any[], more: object = {}): any => ({ id: 'doc-x', title: 't', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-24T10:00:00.000Z', references: REFS, promptConfig: {}, rawClipsText: '', clips, ...more });
const tags = (clips: any[], n: number, side: 'start' | 'end' = 'start') => {
  const doc = docOf(clips);
  return pictureSheetsOf(doc)(clips.find((c) => c.clipNumber === n), side).map((x) => x.tag);
};

test('a line with @tags leaves the note of its sheets and a prompt without them', () => {
  assert.deepEqual(CLIPS.map((c) => [c.clipNumber, c.imageSheets?.tags, c.endImageSheets?.tags]), [
    [1, [GOVERNOR], undefined],
    [2, [PRINTER], undefined],
    [3, [PRINTER], [PRINTER]],
    [4, undefined, [GOVERNOR]],
    [5, undefined, undefined],
  ]);
  for (const c of CLIPS) assert.doesNotMatch(`${c.imagePrompt} ${c.endImagePrompt || ''} ${c.videoPrompt}`, /@/);
  assert.ok([CLIPS[0], CLIPS[1], CLIPS[2]].every((c) => holds(c)));
  assert.ok(holds(CLIPS[2], 'endImage') && holds(CLIPS[3], 'endImage'));
  assert.equal(CLIPS[1].isStaticBroll, true);
  // the words of the anonymous tag stay in its description: they are the trade, not a surname
  assert.match(CLIPS[0].imagePrompt, /55-year-old white English-born male colonial governor/);
  assert.deepEqual([tags(CLIPS, 1), tags(CLIPS, 2), tags(CLIPS, 3), tags(CLIPS, 3, 'end'), tags(CLIPS, 4), tags(CLIPS, 4, 'end'), tags(CLIPS, 5)], [[GOVERNOR], [PRINTER], [PRINTER], [PRINTER], [], [GOVERNOR], []]);
});

test('the note stays when the clean text is read again, audited or cleaned, and does not count for another text', () => {
  const again = parse(buildRawClipsTextWithHeader(CLIPS, undefined, undefined, 6, 8, REFS), CLIPS);
  assert.deepEqual(again.map((c) => [c.imagePrompt, c.imageSheets, c.endImageSheets]), CLIPS.map((c) => [c.imagePrompt, c.imageSheets, c.endImageSheets]));
  const audited: any[] = syncAndAuditProductionClips({ rawClipsText: RAW, timelineText: '', rawVoiceoverWithPauses: '', existingClips: [], clip1Duration: 6, clipDuration: 8, references: REFS });
  for (const c of audited.filter((x) => x.imageSheets)) assert.equal(markOf(sanitizeImagePromptForFlowSafety(c.imagePrompt, REFS, 'el gobernador de Jamaica')), c.imageSheets.of, `clip ${c.clipNumber}`);
  assert.equal(audited.filter((c) => c.imageSheets).length, 3);
  // another text without tags: the old note is still there and is not used
  const quiet = parse(image('02', 'the hands of a man on a table, [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]', 'Broll_02'), CLIPS).find((c) => c.clipNumber === 2);
  assert.equal(holds(quiet), false);
  assert.deepEqual(tags([quiet], 2), []);
  // and another person's tag brings its own
  const other = parse(image('01', `of ${PRINTER}, in a navy coat, on a wharf`), CLIPS).find((c) => c.clipNumber === 1);
  assert.deepEqual(other.imageSheets.tags, [PRINTER]);
  assert.ok(holds(other));
});

test('only anonymous roles go with a picture: the letter that tells two apart is not a name, a real name is one', () => {
  const twin = ref('@Female_Pirate_Boarder_B_1720', 'a 30-year-old female coastal pirate crew member, weathered focused face');
  const real = ref('@Charles_Fletcher', 'a 43-year-old British reserve constable, thin face');
  assert.equal(isAnonymousRoleReferenceTag(twin.tag, twin), true);
  assert.equal(isAnonymousRoleReferenceTag(real.tag, real), false);
  assert.deepEqual(characterSheetsOf([twin, real, REFS[2]]).map((s) => s.tag), [twin.tag]);
  const [c]: any[] = parseClipsFromRawText(image('07', 'of @Charles_Fletcher, in a hospital bed'), [], 6, 8, [real]);
  assert.equal(c.imageSheets, undefined);
  assert.doesNotMatch(c.imagePrompt, /Charles|Fletcher|@/);
  assert.deepEqual(pictureSheetsOf(docOf([c], { references: [real] }))(c), []);
});

test('the merges and the fallback readings carry the note with its prompt', () => {
  const [noted] = CLIPS;
  const { imageSheets: _note, ...bare } = noted;
  const one = (newer: any, older: any) => {
    const [doc]: any[] = mergeDocumentariesLists([docOf([newer], { updatedAt: '2026-12-24T11:00:00.000Z' })], [docOf([older])]);
    return doc.clips[0];
  };
  // a tab from before saves later the same text without the note, and a newer prompt brings its own from the other copy
  assert.deepEqual(one(bare, noted).imageSheets, noted.imageSheets);
  assert.deepEqual(one(noted, bare).imageSheets, noted.imageSheets);
  const newerPrompt = one({ ...bare, imagePrompt: image('01', 'of an old wharf'), promptUpdatedAt: 1 }, { ...noted, promptUpdatedAt: 2 });
  assert.equal(newerPrompt.imagePrompt, noted.imagePrompt);
  assert.deepEqual(newerPrompt.imageSheets, noted.imageSheets);
  assert.deepEqual(one({ ...CLIPS[2], endImageSheets: undefined }, CLIPS[2]).endImageSheets, CLIPS[2].endImageSheets);
  // the same in the server's merge
  assert.deepEqual(mergeSpecialSceneFields(bare, noted).imageSheets, noted.imageSheets);
  assert.deepEqual(mergeSpecialSceneFields(CLIPS[3], {}).endImageSheets, CLIPS[3].endImageSheets);
  assert.equal('imageSheets' in mergeSpecialSceneFields(CLIPS[4], CLIPS[4]), false);
  // clips that lost their prompts are filled from Gemini's text, with its tags
  const empty = CLIPS.map((c) => ({ id: c.id, clipNumber: c.clipNumber, timeRange: '', narrationSegment: 'x', imagePrompt: '', videoPrompt: '' }));
  const [filled]: any[] = mergeDocumentariesLists([docOf(empty, { rawClipsText: RAW, updatedAt: '2026-12-24T11:00:00.000Z' })], [docOf([])]);
  assert.deepEqual(filled.clips.map((c: any) => [c.imageSheets, c.endImageSheets]), CLIPS.map((c) => [c.imageSheets, c.endImageSheets]));
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const hydrate = app.slice(app.indexOf('function hydrateClipsFromRawIfNeeded('), app.indexOf('function stripStage12ClosingChatter('));
  assert.match(hydrate, /imageSheets: pc\.imageSheets \|\| ec\.imageSheets,\s*endImageSheets: pc\.endImageSheets \|\| ec\.endImageSheets,/);
  // the browser's light copy
  assert.deepEqual((stripHeavyMediaForStorage([docOf([noted])], true) as any)[0].clips[0].imageSheets, noted.imageSheets);
});
