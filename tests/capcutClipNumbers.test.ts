// A documentary edited in CapCut whose clip files carry no clip number (12/23/2026, Ep. 07 Tsunami 2004): the
// importer numbers them itself with --auto-number. Run: npx tsx --test tests/capcutClipNumbers.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clipNumberFromName,
  finalClipNumbers,
  outroFromSecond,
  readNamedClipNumbers,
  sortClipFilesByName,
  wideFinalBandFilter,
  workingClipNumbers,
} from '../src/utils/capcutClipNumbers';

// The shapes found in that folder: named after the picture, a download's "(1)" copy, and numbers that start again
// in every chapter
const FOLDER = [
  'Deep_ocean_swell_2004_202606140209.mp4',
  '01_la_superficie_0050__0100.mp4',
  'Buoy_bobbing_in_ocean_202606140212 (1).mp4',
  '02_0250__0300_169_widescreen.mp4',
  'Banda_Aceh_under_mud_202606140208.mp4',
  '01_0040__0050_169_widescreen.mp4',
  'Buoy_bobbing_in_ocean_202606140212.mp4',
  '06_crucero_0410__0420_169.mp4',
  '02_la_superficie_0050__0100.mp4',
  '01_la_subduccin_0140__0150.mp4',
];

test('the number a name starts with, as the importer always read it', () => {
  assert.equal(clipNumberFromName('01_Gemini_densely_inhabited.mp4'), 1);
  assert.equal(clipNumberFromName('78._Omni_Flash.mp4'), 78);
  assert.equal(clipNumberFromName('Clip_01_(00_00_-_00_06).mp4'), 1);
  assert.equal(clipNumberFromName('clip 12 final.mov'), 12);
  assert.equal(clipNumberFromName('11Hands_mixing_pigment_in_bowl_202607102319.mp4'), 11);
  assert.equal(clipNumberFromName('1,_veo_3.1_-_lite_202607082309.mp4'), 1);
  assert.ok(Number.isNaN(clipNumberFromName('Banda_Aceh_under_mud_202606140208.mp4')));
});

test('an alias gives a second take a number of its own', () => {
  const aliases = [{ text: 'toma_b', num: 200 }];
  assert.equal(clipNumberFromName('132_toma_b.mp4', aliases), 200);
  assert.equal(clipNumberFromName('132_toma_a.mp4', aliases), 132);
});

test('what the names of the folder say: who has no number and which numbers are shared', () => {
  const read = readNamedClipNumbers(FOLDER);
  assert.equal(read.unnumbered.length, 4);
  assert.equal(read.numbered, 6);
  assert.deepEqual(
    read.repeated.map((r) => [r.num, r.files.length]),
    [
      [1, 3],
      [2, 2],
    ]
  );
  assert.ok(read.unnumbered.includes('Buoy_bobbing_in_ocean_202606140212 (1).mp4'));
});

test('a folder named the usual way has nothing to report', () => {
  const read = readNamedClipNumbers(['01_a.mp4', '02_b.mp4', '10_c.mp4']);
  assert.deepEqual(read, { numbered: 3, unnumbered: [], repeated: [] });
});

test('working numbers: 1…N by name, whatever order the disk lists the files in', () => {
  const a = workingClipNumbers(FOLDER);
  const b = workingClipNumbers([...FOLDER].reverse());
  assert.deepEqual([...a].sort(), [...b].sort());
  assert.deepEqual([...a.values()].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // the copy and its original are two clips
  assert.notEqual(a.get('Buoy_bobbing_in_ocean_202606140212 (1).mp4'), a.get('Buoy_bobbing_in_ocean_202606140212.mp4'));
});

test('working numbers do not depend on how the disk writes an accent', () => {
  // «ó» written as one letter sorts after «z»; written as «o» plus its accent, before it: without one form for
  // both, these two files would swap numbers from one Mac (or one iCloud download) to the next
  const composed = ['Canción_a.mp4', 'Canciz_a.mp4', 'Banda.mp4'].map((f) => f.normalize('NFC'));
  const decomposed = composed.map((f) => f.normalize('NFD'));
  assert.notEqual(composed[0], decomposed[0]);
  assert.deepEqual([...composed].sort().slice(1), ['Canciz_a.mp4', composed[0]]);
  assert.deepEqual([...decomposed].sort().slice(1), [decomposed[0], 'Canciz_a.mp4']);
  const mixed = [decomposed[0], composed[1], composed[2]];
  for (const list of [composed, decomposed, mixed, [...mixed].reverse()]) {
    assert.deepEqual(
      sortClipFilesByName(list).map((f) => f.normalize('NFC')),
      ['Banda.mp4', 'Canciz_a.mp4', composed[0]]
    );
    const n = workingClipNumbers(list);
    assert.equal(n.get(list.find((f) => f.normalize('NFC') === composed[0])!), 3);
    assert.equal(n.get('Canciz_a.mp4'), 2);
  }
});

test('a new import: clip 1 is the first one the video shows; the unused files come last, by name', () => {
  const appearance = [
    'Deep_ocean_swell_2004_202606140209.mp4',
    '01_la_superficie_0050__0100.mp4',
    'Deep_ocean_swell_2004_202606140209.mp4', // used again: no second number
    'Banda_Aceh_under_mud_202606140208.mp4',
    '06_crucero_0410__0420_169.mp4',
  ];
  const n = finalClipNumbers({ files: FOLDER, appearance });
  assert.equal(n.get('Deep_ocean_swell_2004_202606140209.mp4'), 1);
  assert.equal(n.get('01_la_superficie_0050__0100.mp4'), 2);
  assert.equal(n.get('Banda_Aceh_under_mud_202606140208.mp4'), 3);
  assert.equal(n.get('06_crucero_0410__0420_169.mp4'), 4);
  // every file has a number, and no two share one
  assert.equal(n.size, FOLDER.length);
  assert.deepEqual([...n.values()].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // the six the video never uses: 5…10 by name
  const unused = sortClipFilesByName(FOLDER.filter((f) => !appearance.includes(f)));
  assert.deepEqual(unused.map((f) => n.get(f)), [5, 6, 7, 8, 9, 10]);
});

test('the same folder and the same video give the same numbers on every run', () => {
  const appearance = ['Banda_Aceh_under_mud_202606140208.mp4', '02_0250__0300_169_widescreen.mp4'];
  const a = finalClipNumbers({ files: FOLDER, appearance });
  const b = finalClipNumbers({ files: [...FOLDER].reverse(), appearance });
  assert.deepEqual([...a].sort(), [...b].sort());
});

test('a documentary imported before keeps its numbers; a new file goes after its highest', () => {
  const known = new Map<string, number>([
    ['Banda_Aceh_under_mud_202606140208.mp4', 3],
    ['Deep_ocean_swell_2004_202606140209.mp4', 1],
    ['01_la_superficie_0050__0100.mp4', 2],
    ['Un_clip_que_ya_no_esta.mp4', 9], // gone from the folder: its number is not given to anybody else
  ]);
  // the video now opens with a file the documentary did not know
  const appearance = ['06_crucero_0410__0420_169.mp4', 'Banda_Aceh_under_mud_202606140208.mp4'];
  const n = finalClipNumbers({ files: FOLDER, appearance, known });
  assert.equal(n.get('Banda_Aceh_under_mud_202606140208.mp4'), 3);
  assert.equal(n.get('Deep_ocean_swell_2004_202606140209.mp4'), 1);
  assert.equal(n.get('01_la_superficie_0050__0100.mp4'), 2);
  assert.equal(n.get('06_crucero_0410__0420_169.mp4'), 10);
  const values = [...n.values()];
  assert.equal(new Set(values).size, FOLDER.length);
  assert.ok(!values.includes(9));
  assert.ok(values.filter((v) => v > 9).length === FOLDER.length - 3);
});

test('a known number written for two files, or one that is not a clip number, never makes two clips share one', () => {
  const known = new Map<string, number>([
    ['Banda_Aceh_under_mud_202606140208.mp4', 4],
    ['Deep_ocean_swell_2004_202606140209.mp4', 4],
    ['01_la_superficie_0050__0100.mp4', 0],
    ['02_0250__0300_169_widescreen.mp4', Number.NaN],
  ]);
  const n = finalClipNumbers({ files: FOLDER, appearance: [], known });
  assert.equal(n.get('Banda_Aceh_under_mud_202606140208.mp4'), 4);
  assert.equal(n.size, FOLDER.length);
  assert.equal(new Set(n.values()).size, FOLDER.length);
  assert.ok([...n.values()].every((v) => Number.isInteger(v) && v >= 1));
});

test('a known name matches the file even when the disk now writes its accent another way', () => {
  const file = 'Canción_del_mar.mp4'.normalize('NFD');
  const n = finalClipNumbers({ files: [file, 'Otro.mp4'], appearance: ['Otro.mp4'], known: new Map([['Canción_del_mar.mp4'.normalize('NFC'), 7]]) });
  assert.equal(n.get(file), 7);
  assert.equal(n.get('Otro.mp4'), 8);
});

test('every number the old documentary has is left alone, also the ones of clips that name no file', () => {
  const n = finalClipNumbers({
    files: ['a.mp4', 'b.mp4', 'c.mp4'],
    appearance: ['c.mp4', 'b.mp4'],
    known: new Map([['a.mp4', 2]]),
    reserved: [2, 40, 0, Number.NaN, 7.5],
  });
  assert.equal(n.get('a.mp4'), 2);
  assert.equal(n.get('c.mp4'), 41);
  assert.equal(n.get('b.mp4'), 42);
});

test('a scene of a file that is not in the folder is not given a number', () => {
  const n = finalClipNumbers({ files: ['a.mp4', 'b.mp4'], appearance: ['zzz.mp4', 'b.mp4'] });
  assert.deepEqual([...n].sort(), [
    ['a.mp4', 2],
    ['b.mp4', 1],
  ]);
});

test('a final wider than its clips is compared through the band it shows; any other, whole', () => {
  // 16:9 and vertical finals, and the small differences of the same picture: nothing changes
  for (const aspect of [16 / 9, 1920 / 1080, 1920 / 1088, 1.78, 9 / 16, 1080 / 1440, 4 / 3, 0, Number.NaN, -2, Infinity]) {
    assert.equal(wideFinalBandFilter(aspect), '', `aspecto ${aspect}`);
  }
  // Ep. 07: 5082x2160 over 1920x1080 clips → the middle 816 lines (1920 / 2.3528 = 816.05)
  const band = wideFinalBandFilter(5082 / 2160);
  assert.equal(band, 'crop=iw:min(ih\\,trunc(iw/2.3528/2)*2),');
  assert.equal(Math.trunc(1920 / 2.3528 / 2) * 2, 816);
  // (one backslash before the comma, as ffmpeg wants it inside a filter's own arguments)
  assert.equal(band.split('\\').length, 2);
  assert.ok(band.endsWith(','));
  // a 21:9 final over 2:1 clips is wider too; over clips as wide as itself, it is not
  assert.notEqual(wideFinalBandFilter(21 / 9, 2), '');
  assert.equal(wideFinalBandFilter(21 / 9, 21 / 9), '');
});

test('--outro-from is a second of the video, or the import stops', () => {
  assert.equal(outroFromSecond(undefined, 839), 0);
  assert.equal(outroFromSecond('', 839), 0);
  assert.equal(outroFromSecond('  ', 839), 0);
  assert.equal(outroFromSecond('835.4', 839), 835.4);
  assert.equal(outroFromSecond('835', 839), 835);
  for (const bad of ['13:55', '-3', '0', '5', '839', '900', 'final', '8e2', '835,4']) {
    assert.throws(() => outroFromSecond(bad, 839), /--outro-from/, bad);
  }
});
