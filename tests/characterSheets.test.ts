// The character sheets of each picture (12/24/2026: «cada personaje, la misma cara en todos los clips»): which ones the
// words and the note of a prompt ask for, when the answer is «none», and how the label for Flow is written.
// The sentences are real ones of Video 36. Pure: no network, no documentary.
// Run: npx tsx --test tests/characterSheets.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markOf, noteOf, readSheets, sheetsInText, sheetsLabel, sheetsOfPicture, sheetsRule, sheetTagsIn } from '../src/utils/characterSheets';

const sheet = (tag: string, who: string, category = 'persona') => ({
  tag,
  category,
  prompt: `Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet (6 distinct views in a single 3x2 grid image of the exact same person), depicting ${who} against a neutral studio background with even lighting, strictly zero person proper names or surnames anywhere in the prompt.`,
});
const REFS = [
  sheet('@Female_Pirate_Boarder_A_1720', "a 24-year-old female coastal pirate crew member, wind-tanned determined face, coarse wool sailor's jacket"),
  sheet('@Female_Pirate_Boarder_B_1720', 'a 30-year-old female coastal pirate crew member, weathered focused face, dark hair under knotted linen kerchief'),
  sheet('@Coastal_Pirate_Captain_1720', 'a 36-year-old coastal pirate sloop captain, lean sun-weathered face, plain dark headscarf'),
  sheet('@Bahamian_Royal_Governor_1718', 'a 40-year-old English colonial governor and former privateer, scarred resolved face, tricorn hat'),
  sheet('@Jamaican_Planter_Governor_1720', 'a 55-year-old Jamaican planter-governor, stern face, powdered full wig'),
  sheet('@Jamaican_Merchant_Captain_1720', 'a 35-year-old Jamaican merchant sloop captain, sharp tanned face, faded blue sea coat'),
  sheet('@French_Witness_Mariner_1720', 'a 30-year-old French coastal mariner, lean tanned face, dark short jacket'),
  sheet('@Kingston_Colonial_Printer_1721', 'a 42-year-old colonial printer, ink-stained hands, earnest worn face'),
  { tag: '@Nassau_Harbor_1718', category: 'lugar', prompt: 'Create an image of a 40-year-old harbour, strictly empty environment with zero people' },
];
const SHEETS = readSheets(REFS);
const END = ', 35mm lens, anonymous reenactment actors, portrayed by anonymous mature adult historical reenactment actors in authentic period costume, 8k resolution, no text, no music. fix the name to Inicial_12_create_an_image_in_16_9';
const img = (body: string) => `Image 12: Create an image in 16-9 horizontal aspect ratio ${body}${END}`;
const who = (body: string, ctx = {}) => sheetsInText(img(body), SHEETS, ctx).map((x) => x.tag.replace(/^@|_\d{4}$/g, ''));

test('a sheet says who it is; a place, or somebody without an age, is no sheet', () => {
  assert.equal(SHEETS.length, 8);
  assert.equal(SHEETS[7].said, '42-year-old colonial printer');
  // as Stage 4 asks for them now: age, skin, birth, sex and trade before the first comma
  const [s] = readSheets([sheet('@Scottish_Bacteriologist_1928', 'a 47-year-old white Scottish-born male bacteriologist, fair freckled skin, short grey hair, clean-shaven')]);
  assert.deepEqual([s.said, s.age, s.sex, [...s.peoples], [...s.trades], s.year], ['47-year-old white Scottish-born male bacteriologist', [47, 47], 'M', ['scottish'], ['bacteriologist'], 1928]);
  assert.deepEqual(readSheets([sheet('@Old_Clerk_1900', 'a stern clerk in a dark coat')]), []);
  assert.deepEqual(readSheets(undefined), []);
  // a real name that slipped into a sheet is not repeated in the label
  assert.equal(readSheets([sheet('@Colonial_Governor_1720', 'a 55-year-old Nicholas Smith colonial governor, stern face')])[0].said, '55-year-old colonial governor');
});

test('the five ways a prompt tells who is in the picture', () => {
  // 1. what the cleaner leaves where a tag was: the phrase of the sheet without words of its tag
  assert.deepEqual(who('viewed over the shoulder of the adult historical figure (42-year-old) inside a 1721 colonial printing shop'), ['Kingston_Colonial_Printer']);
  assert.deepEqual(who('the adult historical figure (55-year-old -governor) standing beside tall louvered shutters'), ['Jamaican_Planter_Governor']);
  // 2. the same age and trade; a common trade needs two more words of the sheet
  assert.deepEqual(who('the 42-year-old printer in rolled white linen sleeves'), ['Kingston_Colonial_Printer']);
  assert.deepEqual(who('a 35-year-old Jamaican merchant sloop captain in a faded blue sea coat'), ['Jamaican_Merchant_Captain']);
  assert.deepEqual(who('a 24-year-old female coastal crew member standing side by side with a 30-year-old female pirate crew member'), ['Female_Pirate_Boarder_A', 'Female_Pirate_Boarder_B']);
  assert.deepEqual(who('the 24-year-old and a 30-year-old female crew member in plain colonial bodices'), ['Female_Pirate_Boarder_A', 'Female_Pirate_Boarder_B']);
  // 3. the same person years later: born the same year as in the sheet
  assert.deepEqual(who('an overcast 1722 harbor jetty where a 43-year-old former English colonial governor stands silently'), ['Bahamian_Royal_Governor']);
  assert.deepEqual(who('an overcast 1719 harbor jetty where a 43-year-old former English colonial governor stands silently'), []);
  // 4. the whole description is the sheet's and only the age moves one or two years
  assert.deepEqual(who('over the shoulder of a 57-year-old Jamaican planter-governor inspecting two parchment discs'), ['Jamaican_Planter_Governor']);
  assert.deepEqual(who('over the shoulder of a 59-year-old Jamaican planter-governor inspecting two parchment discs'), []);
  // 5. «the adult historical subject» once, and the video names just one more
  const video = 'Clip 57: Generate a video showing a full ensemble shot across two French mariners, 30 and 33 years old in patched linen, and a 45-year-old interpreter';
  const three = 'the adult historical subject, a 33-year-old companion mariner in dark jacket, and a 45-year-old colonial interpreter';
  assert.deepEqual(sheetsInText(img(three), SHEETS, { video }), [{ tag: '@French_Witness_Mariner_1720', who: 'the 30-year-old french mariner' }]);
  assert.deepEqual(who(three), []);
});

test('any doubt is no sheet: a tie, a crowd, another sex, people, trade or time, and nobody at all', () => {
  assert.deepEqual(who('the 36-year-old captain in a dark coat'), []); // a common trade and nothing else
  assert.deepEqual(who('toward 2 stunned 30-year-old male sailors in patched linen shirts'), []);
  assert.deepEqual(who('beside two 42-year-old printers in canvas aprons'), []);
  assert.deepEqual(who('a 30-year-old male pirate crew member hauling a rope'), []);
  assert.deepEqual(who('a 30-year-old Spanish coastal mariner in a neck kerchief'), []);
  assert.deepEqual(who('a 42-year-old weaver at her loom'), []);
  assert.deepEqual(who('the 42-year-old printer in a 1905 newspaper office'), []);
  assert.deepEqual(who("the 55-year-old planter-governor's powdered wig on an empty chair, with zero people present"), []);
  assert.deepEqual(who('the 55-year-old planter-governor at his desk with zero people in the background'), ['Jamaican_Planter_Governor']);
  // two sheets that say the same: none
  const twins = readSheets([sheet('@Harbour_Printer_A_1720', 'a 42-year-old printer, thin face'), sheet('@Harbour_Printer_B_1720', 'a 42-year-old printer, round face')]);
  assert.deepEqual(sheetsInText(img('the 42-year-old printer at the press'), twins), []);
  // the scene before shows another man of that age and trade, and this one does not say which
  const scottish = readSheets([sheet('@Scottish_Physician_1928', 'a 47-year-old Scottish-born physician, thin face')]);
  const previous = img('a 47-year-old Dutch physician writing a letter');
  assert.deepEqual(sheetsInText(img('the 47-year-old physician folds the letter'), scottish, { previous }), []);
  assert.equal(sheetsInText(img('the 47-year-old physician folds the letter'), scottish).length, 1);
});

test('the mark of a text changes with one word, and not with its label or the name of its file', () => {
  const text = img('the ink-stained hands of a man at work');
  assert.match(markOf(text), /^[0-9a-f]{12}$/);
  assert.equal(markOf(text.replace('Image 12:', 'Image 07_END:')), markOf(text));
  assert.equal(markOf(text.replace(/^Image 12: /, '')), markOf(text));
  assert.equal(markOf(text.replace(/fix the name.*$/, 'fix the name to Broll_12_create_an_image_in_16_9')), markOf(text));
  assert.equal(markOf(text.replace(', 35mm lens,', '  35mm LENS')), markOf(text));
  assert.notEqual(markOf(text.replace('a man', 'a woman')), markOf(text));
  assert.equal(markOf(''), '');
});

test('the note of the tags Gemini wrote counts while its text is the same, and never lies after that', () => {
  const raw = '@Kingston_Colonial_Printer_1721, in a canvas apron, and @kingston_colonial_printer_1721 again beside @Nassau_Harbor_1718 and @Somebody_Else_1720';
  const tags = sheetTagsIn(raw, REFS);
  assert.deepEqual(tags, ['@Kingston_Colonial_Printer_1721']); // only people with a sheet, once, as the sheet writes it
  const imagePrompt = img('ink-stained hands work a domed stone muller in slow circles');
  const imageSheets = noteOf(tags, imagePrompt);
  assert.deepEqual(imageSheets, { tags, of: markOf(imagePrompt) });
  assert.deepEqual(sheetsOfPicture({ imagePrompt, imageSheets }, 'start', SHEETS), [{ tag: tags[0], who: 'the 42-year-old colonial printer' }]);
  assert.deepEqual(sheetsOfPicture({ imagePrompt: imagePrompt.replace('muller', 'press'), imageSheets }, 'start', SHEETS), []);
  assert.deepEqual(sheetsOfPicture({ imagePrompt, imageSheets }, 'start', readSheets(REFS.slice(0, 3))), []); // its sheet is gone
  assert.deepEqual(sheetsOfPicture({ imagePrompt: `${imagePrompt} with zero people present`, imageSheets }, 'start', SHEETS), []);
  // a prompt saved with its tags (the server's copy of Gemini's answer) says it itself; a tag without a sheet says nothing
  assert.deepEqual(sheetsOfPicture({ imagePrompt: img("over the shoulder of @Kingston_Colonial_Printer_1721's apprentice, beside @Somebody_Else_1720") }, 'start', SHEETS).map((x) => x.tag), tags);
  assert.equal(noteOf([], imagePrompt), undefined);
  assert.equal(noteOf(undefined, imagePrompt), undefined);
  // the words and the note of the same person: once. At most three people in a picture
  assert.equal(sheetsOfPicture({ imagePrompt: img('the 42-year-old printer at work'), imageSheets: noteOf(tags, img('the 42-year-old printer at work')) }, 'start', SHEETS).length, 1);
  const crowd = img('six people at a table');
  assert.equal(sheetsOfPicture({ imagePrompt: crowd, imageSheets: noteOf(REFS.slice(0, 5).map((r) => r.tag), crowd) }, 'start', SHEETS).length, 3);
});

test('the ending picture of «the same man» has the people of the starting one, but not beyond a portal', () => {
  const imagePrompt = img('the 42-year-old printer at the press');
  const endImagePrompt = 'Image 12_END: Create an image of the same instant and the same man seen from his left side. fix the name to Final_12_create_an_image_in_16_9';
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt }, 'end', SHEETS).map((x) => x.tag), ['@Kingston_Colonial_Printer_1721']);
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt, portalType: 'GLASS_PASS' }, 'end', SHEETS), []);
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt: 'Create an image of the empty street at dawn' }, 'end', SHEETS), []);
  // nor are they lost at the end of a camera turn, which goes around one same person
  const seen = 'Create an image of one anonymous man seen from his right side, in clean profile';
  const videoPrompt = 'Clip 12: Generate a video showing a full shot, the camera orbits a quarter of a circle, 90 degrees, around the printer while he pulls the lever';
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt: seen, videoPrompt }, 'end', SHEETS).map((x) => x.tag), ['@Kingston_Colonial_Printer_1721']);
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt: seen, videoPrompt: 'Clip 12: Generate a video showing a slow push in' }, 'end', SHEETS), []);
  // the ending picture's own words and its own note win
  const own = 'Create an image of the 55-year-old planter-governor at the same table';
  assert.deepEqual(sheetsOfPicture({ imagePrompt, endImagePrompt: own }, 'end', SHEETS).map((x) => x.tag), ['@Jamaican_Planter_Governor_1720']);
  assert.deepEqual(sheetsOfPicture({ imagePrompt }, 'end', SHEETS), []);
});

test('without sheets there is no label and no line: the order stays as it was', () => {
  assert.equal(sheetsLabel(undefined), '');
  assert.equal(sheetsLabel([]), '');
  assert.deepEqual(sheetsRule([{}, { sheets: [] }]), []);
  const sheets = [{ tag: '@A_1720', who: 'the 42-year-old [printer; clerk]' }, { tag: '@B_1720', who: 'the 24-year-old sailor' }];
  assert.equal(sheetsLabel(sheets), '[Reference images: @A_1720 = the 42-year-old  printer  clerk ; @B_1720 = the 24-year-old sailor] ');
  assert.equal(sheetsRule([{}, { sheets }]).length, 1);
  assert.doesNotMatch(sheetsRule([{ sheets }])[0], /\n/);
});
