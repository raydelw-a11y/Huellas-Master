// The character sheets on the page (12/24/2026): the note the parser takes from Gemini's @tags before the cleaner takes them
// out, and that nothing loses it: another reading, the audit, the merges of the page and of the server, a tab from before.
// And what Gemini is asked for: a sheet that says who each character is, and its @tag in every picture of that person.
// Run: npx tsx --test tests/characterSheetsPage.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { mergeSpecialSceneFields } from '../server/sceneHeaders';
import { markOf, readSheets } from '../src/utils/characterSheets';
import { MASTER_TEMPLATE_EN } from '../src/utils/masterTemplateEn';
import { STAGE1_PASO4_STAGE } from '../src/utils/stage1Proposals';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildRawClipsTextWithHeader, characterSheetsOf, isAnonymousRoleReferenceTag, parseClipsFromRawText, pictureSheetsOf, sanitizeImagePromptForFlowSafety, syncAndAuditProductionClips } = await import('../src/utils/smartParsers');
const { buildStagePromptText, mergeDocumentariesLists, stripHeavyMediaForStorage } = await import('../src/utils/cloudSync');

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

// ---- what Gemini is asked for

const clock = (sec: number) => [Math.floor(sec / 60), sec % 60].map((n) => String(n).padStart(2, '0')).join(':');
const film = (more: object = {}): any =>
  docOf([], {
    topic: 'El gobernador y el impresor', historicalTime: '1720', historicalLocation: 'Jamaica', clipDurationMode: '8_SEGUNDOS', clip1DurationSeconds: 6,
    timelineFormattedText: Array.from({ length: 99 }, (_, i) => `${clock(8 + i * 8)} - ${clock(16 + i * 8)} El gobernador firma la orden número ${i + 1}.`).join('\n'), ...more,
  });

test('Stage 4 asks for the true looks of each character: age, skin, origin, hair or wig and beard, one value for each', () => {
  const sheet = buildStagePromptText(6, film());
  assert.match(sheet, /\n- TRUE APPEARANCE OF EVERY CHARACTER \(UNBREAKABLE: [^\n]*\n  • Take it from the real history of that person: /);
  const asked = /depicting a \[age\]-year-old \[white, Black, mixed-race, Indigenous\.\.\.\] \[country or people of birth\]-born \[male or female\] \[trade\], \[exact skin tone\] skin, \[hair: [^\]]*if it is a wig[^\]]*\], \[only for men: [^\]]*beard[^\]]*\], \[eyes, build, [^\]]*\], wearing \[[^\]]*\(1720, Jamaica\)\] against a clean neutral studio background/;
  assert.match(sheet, asked);
  // the short ones that Stage 1 leaves ready too
  assert.match(
    buildStagePromptText(STAGE1_PASO4_STAGE, film()),
    /@Anonymous_Role_Handle: Create an image of a \[real age in that year\]-year-old \[white, Black, mixed-race, Indigenous\.\.\.\] \[country or people of birth\]-born \[male or female\] \[role\], \[exact skin tone\] skin, \[hair or wig: [^\]]*\], \[only for men: beard/
  );
  // the prompt by hand (Prompt Maestro) says the same, word for word: its rules and the format of the sheet
  const [, rules] = sheet.match(/\n- (TRUE APPEARANCE OF EVERY CHARACTER [^\n]*(?:\n  • [^\n]*)+)/)!;
  const format = sheet.match(/depicting a \[age\]-year-old .*?, wearing \[head-to-toe authentic historical period attire/)![0];
  for (const line of [...rules.split('\n  • '), format]) assert.ok(MASTER_TEMPLATE_EN.includes(line), line);
  assert.doesNotMatch(format, /\[[^#/?][A-Z0-9_]+\]/); // nothing in it is one of that page's own variables
  assert.ok(fs.readFileSync(path.join(process.cwd(), 'src/components/PromptGenerator.jsx'), 'utf8').includes(format));
  // written like that, the first phrase says who it is
  const bacteriologist = ref('@Scottish_Bacteriologist_1928', 'a 47-year-old white Scottish-born male bacteriologist, fair skin, short silver hair combed back, clean-shaven, blue eyes');
  assert.deepEqual(readSheets([bacteriologist]).map((x) => x.said), ['47-year-old white Scottish-born male bacteriologist']);
});

const listIn = (doc: any) => buildStagePromptText(8, doc).match(/Mandatory visual references[^\n]+/i)![0]; // as the extension takes it for the next orders

test('a trade that the cleaner changes for Flow is still the same person, and its word does not come back with the sheet', () => {
  const tag = '@Scottish_Bacteriologist_1928';
  const refs = [ref(tag, 'a 47-year-old white Scottish-born male bacteriologist, fair ruddy skin, short grey hair, clean-shaven')];
  const who = 'the 47-year-old white Scottish-born male botanical research scientist';
  const [{ imageSheets, ...c }]: any[] = parseClipsFromRawText(image('01', `of ${tag}, in a white lab coat, lifts a glass plate to the window`), [], 6, 8, refs);
  assert.ok(c.imagePrompt.includes(who.slice(4)), c.imagePrompt);
  const doc = docOf([c], { references: refs });
  assert.deepEqual(pictureSheetsOf(doc)({ ...c, imageSheets }), [{ tag, who }]);
  // … and by its words alone, when somebody has written on the prompt and the note no longer holds
  assert.deepEqual(pictureSheetsOf(doc)(c), [{ tag, who }]);
  // Gemini writes the scenes for the true trade
  assert.ok(listIn(film({ references: refs })).includes(`${tag} = the 47-year-old white Scottish-born male bacteriologist (Anonymous Role Sheet`));
});

test('Stage 6 says who each sheet is and when to write its @tag, all in the line that the next orders repeat', () => {
  const list = listIn(film());
  assert.ok(list.includes(`${GOVERNOR} = the 55-year-old white English-born male colonial governor (Anonymous Role Sheet — use ONLY in Image NN, NEVER in Clip NN; triggers Omni 1.2 Flash), ${PRINTER} = the 42-year-old white Scottish-born male printer (`));
  assert.match(list, /\)\. EVERY TIME one of these people is in a picture \(Image NN, NN_END, NNA or NNB\), write the exact @Tag IN THE PLACE of who he or she is, .* In Clip NN write the words after its "=" instead, never the @Tag\. NO @Tag for another person of the same trade, .* \(there, the age of that year in words\)\.$/);
  // in a camera turn they take the place of the words it is written with, in the documentaries that have turns
  assert.doesNotMatch(list, /camera turn/);
  const turning = film({ createdAt: '2026-12-25T10:00:00.000Z', promptConfig: { CINEMA_DIRECTION_V2: 'SI' } });
  assert.match(listIn(turning), / In a camera turn too: the @Tag in Image NN and Image NN_END, .* go in the place of "one anonymous man" or "one anonymous woman"\. NO @Tag/);
  assert.match(buildStagePromptText(8, turning), /\n- CAMERA TURNS AROUND ONE SUBJECT [^\n]* a person always as "one anonymous man" or "one anonymous woman" plus the trade/);
  // nobody with a sheet of his own, or only somebody with a real name: the line of always
  const place = '@Nassau_Harbor_1718 (Location — use ONLY in Image NN, NEVER in Clip NN; use Veo 3.1 - Lite [Lower Priority] if zero humans appear).';
  assert.equal(listIn(film({ references: [REFS[2]] })), `Mandatory visual references (Locations & Anonymous Role Sheets from Stage 4): ${place}`);
  const real = ref('@Charles_Fletcher', 'a 43-year-old British reserve constable, thin face');
  assert.match(listIn(film({ references: [real, REFS[2]] })), /: Anonymous period role descriptor from reference \(DO NOT output @Charles_Fletcher [^)]*\), @Nassau_Harbor_1718 \([^)]*\)\.$/);
  assert.match(listIn(film({ references: [] })), /: Use anonymous period character role descriptions \(ZERO proper person names\) and locations from the script\.$/);
});

test('what Gemini writes with those rules leaves the sheet of each picture, and nobody disappears from a camera turn', () => {
  const raw = [
    image('06', `one full-body shot of ${GOVERNOR}, in a navy coat, who walks slowly along a stone terrace, seen exactly from the FRONT, behind the camera, not seen in this frame: the bay`),
    `Image 06_END [Frames: START_END] [Turn: QUARTER]: Create an image in 16-9 horizontal aspect ratio of ${GOVERNOR}, in the same navy coat, at mid-stride with the other foot forward, seen from the right side in clean profile, ${TAIL} fix the name to Final_06_create_an_image_in_16_9`,
    video('06', 'the camera orbits a quarter of a circle, 90 degrees, around the 55-year-old white English-born male colonial governor, who keeps walking slowly'),
  ].join('\n\n');
  const [turn] = parse(raw);
  assert.deepEqual([turn.imageSheets.tags, turn.endImageSheets.tags], [[GOVERNOR], [GOVERNOR]]);
  for (const t of [turn.imagePrompt, turn.endImagePrompt, turn.videoPrompt]) {
    assert.match(t, /55-year-old/);
    assert.doesNotMatch(t, /@|no people present|zero people/);
  }
  assert.deepEqual([tags([turn], 6), tags([turn], 6, 'end')], [[GOVERNOR], [GOVERNOR]]);
});
