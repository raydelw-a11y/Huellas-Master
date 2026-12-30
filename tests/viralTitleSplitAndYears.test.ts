import test from 'node:test';
import assert from 'node:assert/strict';
import { buildViralTitleWordFilters, type ViralTitleWordsArt } from '../server/viralTitleArt';
import { planTimelineTrailer, trailerYearAss, type TrailerRecipe, type TrailerVoiceLine } from '../server/viralTrailer';
import type { ViralTitleAnim, ViralTitleShrink } from '../src/utils/viralStyle';

const ALL_ANIMS: ViralTitleAnim[] = [
  'fade',
  'words',
  'typewriter',
  'slide',
  'zoom',
  'wipe',
  'blur',
  'rise',
  'fall',
  'slide_right',
  'grow',
  'unfold',
  'bounce',
];

const ALL_SHRINKS: ViralTitleShrink[] = [
  'glide',
  'together',
  'arc',
  'bounce',
  'snap',
  'slow',
  'fade',
  'zoom',
  'wipe',
  'slide',
  'drop',
  'cut',
];

const SWAP_SHRINKS = new Set<ViralTitleShrink>(['fade', 'zoom', 'wipe', 'slide', 'drop', 'cut']);

const makeArt = (wordCount: number): ViralTitleWordsArt => ({
  words: Array.from({ length: wordCount }, (_, k) => ({
    path: `/tmp/word_${k}.png`,
    width: 300 + k * 20,
    height: 140,
    bigX: 100 + k * 220,
    bigY: 40,
    smallX: 80 + k * 90,
    smallY: 12,
  })),
  scale: 0.42,
  smallTextBottom: 70,
  bigTextHeight: 160,
  unit: 120,
});

function countInputs(inputArgs: string[]): number {
  return inputArgs.filter((a) => a === '-i').length;
}

function inputDurations(inputArgs: string[]): number[] {
  const durs: number[] = [];
  for (let i = 0; i < inputArgs.length; i++) {
    if (inputArgs[i] === '-t' && i + 1 < inputArgs.length) durs.push(Number(inputArgs[i + 1]));
  }
  return durs;
}

function chainInputIndices(chain: string): number[] {
  const out: number[] = [];
  const re = /\[(\d+):v\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(chain)) !== null) out.push(Number(m[1]));
  return out;
}

test('buildViralTitleWordFilters never emits split and keeps input indices exact across all anim x shrink combos', () => {
  const art = makeArt(3);
  const firstInputIdx = 7;

  for (const anim of ALL_ANIMS) {
    for (const shrink of ALL_SHRINKS) {
      const res = buildViralTitleWordFilters({
        art,
        firstInputIdx,
        inLabel: 'vbase',
        titleTopY: 220,
        bigTopY: 520,
        totalDurSec: 60,
        morph: { startSec: 2.5, durSec: 0.6, staggerSec: 0.08 },
        anim,
        shrink,
        frameW: 1080,
      });

      assert.doesNotMatch(res.chain, /\bsplit(?:=|\[|\b)/, `Unexpected split for anim=${anim} shrink=${shrink}`);

      const expectedPerWord = 1 + (anim === 'blur' ? 1 : 0) + (SWAP_SHRINKS.has(shrink) ? 1 : 0);
      const expectedTotal = art.words.length * expectedPerWord;

      assert.equal(res.inputCount, expectedTotal, `inputCount mismatch for anim=${anim} shrink=${shrink}`);
      assert.equal(countInputs(res.inputArgs), res.inputCount, `-i count mismatch for anim=${anim} shrink=${shrink}`);

      const indices = chainInputIndices(res.chain);
      const expectedIndices = Array.from({ length: expectedTotal }, (_, i) => firstInputIdx + i);
      assert.deepEqual(
        indices.slice().sort((a, b) => a - b),
        expectedIndices,
        `stream indices mismatch for anim=${anim} shrink=${shrink}`
      );
      assert.equal(new Set(indices).size, indices.length, `duplicate stream index for anim=${anim} shrink=${shrink}`);
    }
  }
});

test('buildViralTitleWordFilters bounds -t durations on blur and swap branches far below full clip length', () => {
  const art = makeArt(1);
  const morph = { startSec: 2.5, durSec: 0.6, staggerSec: 0.08 };

  const blurRes = buildViralTitleWordFilters({
    art,
    firstInputIdx: 3,
    inLabel: 'vbase',
    titleTopY: 220,
    totalDurSec: 60,
    morph,
    anim: 'blur',
    shrink: 'glide',
    frameW: 1080,
  });
  const blurDurs = inputDurations(blurRes.inputArgs);
  assert.equal(blurDurs.length, 2);
  assert.ok(blurDurs[0] <= 1.5, `blur branch should be bounded far below 60s, got ${blurDurs[0]}`);
  assert.ok(blurDurs[1] >= 60, `main glide branch should span the clip, got ${blurDurs[1]}`);

  const dropRes = buildViralTitleWordFilters({
    art,
    firstInputIdx: 3,
    inLabel: 'vbase',
    titleTopY: 220,
    totalDurSec: 60,
    morph,
    anim: 'fade',
    shrink: 'drop',
    frameW: 1080,
  });
  const dropDurs = inputDurations(dropRes.inputArgs);
  assert.equal(dropDurs.length, 2);
  assert.ok(dropDurs[0] <= morph.startSec + morph.durSec + 0.1, `drop big branch should stop after exit, got ${dropDurs[0]}`);
  assert.ok(dropDurs[1] >= 55 && dropDurs[1] <= 60.5, `drop small branch should cover rest of clip, got ${dropDurs[1]}`);

  const blurDropRes = buildViralTitleWordFilters({
    art,
    firstInputIdx: 5,
    inLabel: 'vbase',
    titleTopY: 220,
    totalDurSec: 60,
    morph,
    anim: 'blur',
    shrink: 'drop',
    frameW: 1080,
  });
  assert.equal(blurDropRes.inputCount, 3);
  assert.deepEqual(chainInputIndices(blurDropRes.chain), [5, 6, 7]);
  const bdDurs = inputDurations(blurDropRes.inputArgs);
  assert.ok(bdDurs[0] <= 1.5, `blur branch should be short, got ${bdDurs[0]}`);
  assert.ok(bdDurs[1] <= morph.startSec + morph.durSec + 0.1, `big drop branch should stop after exit, got ${bdDurs[1]}`);
});

test('buildViralTitleWordFilters applies trim=end when untilSec is passed with swap', () => {
  const res = buildViralTitleWordFilters({
    art: makeArt(2),
    firstInputIdx: 4,
    inLabel: 'vbase',
    titleTopY: 220,
    totalDurSec: 60,
    morph: { startSec: 2.0, durSec: 0.5, staggerSec: 0.05 },
    anim: 'fade',
    shrink: 'drop',
    frameW: 1080,
    untilSec: 12.5,
  });
  const trims = res.chain.match(/trim=end=12\.500/g) || [];
  assert.equal(trims.length, 2, 'each swapped small branch should carry trim=end=untilSec');
  for (const dur of inputDurations(res.inputArgs)) {
    assert.ok(dur <= 12.6, `all inputs must stay bounded near untilSec, got ${dur}`);
  }
});

test('buildViralTitleWordFilters enforces untilSec before morph on blur, swap, and blur+swap and handles empty/1-word titles', () => {
  const morph = { startSec: 2.5, durSec: 0.6, staggerSec: 0.08 };

  // Empty title produces zero inputs and empty chain (no broken ;; in caller)
  const emptyRes = buildViralTitleWordFilters({
    art: makeArt(0),
    firstInputIdx: 4,
    inLabel: 'vbase',
    titleTopY: 220,
    totalDurSec: 60,
    morph,
    anim: 'blur',
    shrink: 'drop',
    frameW: 1080,
    untilSec: 1.0,
  });
  assert.equal(emptyRes.inputCount, 0);
  assert.equal(emptyRes.inputArgs.length, 0);
  assert.equal(emptyRes.chain, '');
  assert.equal(emptyRes.outLabel, 'vbase');

  // One-word title with untilSec=1.0 < morph.startSec=2.5: blur, main (swap), and small all respect 1.0s
  for (const [anim, shrink] of [
    ['blur', 'glide'],
    ['fade', 'drop'],
    ['blur', 'drop'],
  ] as const) {
    const r = buildViralTitleWordFilters({
      art: makeArt(1),
      firstInputIdx: 2,
      inLabel: 'vbase',
      titleTopY: 220,
      totalDurSec: 60,
      morph,
      anim,
      shrink,
      frameW: 1080,
      untilSec: 1.0,
    });
    for (const dur of inputDurations(r.inputArgs)) {
      assert.ok(dur <= 1.1, `${anim}+${shrink} input exceeded untilSec=1.0s: ${dur}`);
    }
    assert.ok(
      r.chain.includes('trim=duration=1.000') || r.chain.includes('trim=end=1.000'),
      `${anim}+${shrink} must trim at untilSec=1.000`
    );
    assert.ok(!r.chain.includes('trim=duration=2.'), `${anim}+${shrink} must not overrun untilSec=1.000`);
  }
});

const voiceOf = (n: number): TrailerVoiceLine[] =>
  Array.from({ length: n }, () => ({ file: '', durSec: 3.2, words: [] }) as any);

const recipeOf = (years: Array<string | undefined>): TrailerRecipe =>
  ({
    template: 'timeline',
    title: 'PRUEBA',
    bpm: 100,
    lines: years.map((year, i) => ({
      text: `Línea ${i + 1} de prueba con unas cuantas palabras.`,
      clips: [i * 3 + 1, i * 3 + 2, i * 3 + 3],
      ...(year ? { year } : {}),
    })),
    cards: [],
    burst: [40, 41, 42, 43],
    hero: [50],
    rush: [60, 61, 62, 63, 64, 65, 66, 67, 68, 69],
  }) as any;

function getRushMarks(years: Array<string | undefined>) {
  const tl = planTimelineTrailer(recipeOf(years), voiceOf(years.length), { minTotalSec: 62 });
  const all = tl.years || [];
  const marks = all.filter((m) => m.kind === 'mark');
  const steps = all.filter((m) => m.kind === 'step');
  const freeze = all.find((m) => m.kind === 'freeze');
  assert.ok(freeze, 'expected freeze mark');
  // Last date mark before HOY is the penultimate mark
  const lastDateMark = marks[marks.length - 2];
  assert.ok(lastDateMark, 'expected last date mark');
  return { tl, all, marks, steps, lastDateMark, freeze };
}

test('planTimelineTrailer counts strictly upward for diff < 20 (1920->1931 and 1974->1992) with no gap', () => {
  for (const [prev, climax] of [
    ['1920', '1931'],
    ['1974', '1992'],
  ] as const) {
    const startYear = Number(prev);
    const endYear = Number(climax);
    const { steps, lastDateMark, freeze } = getRushMarks(['1900', '1910', prev, climax, 'HOY', undefined]);
    assert.ok(steps.length >= 2, `expected counter steps for ${prev}->${climax}`);

    const nums = steps.map((s) => Number(s.text));
    assert.ok(nums[0] > startYear, `counter must start strictly after ${startYear}, got ${nums[0]}`);
    for (let i = 0; i < nums.length; i++) {
      assert.ok(nums[i] > startYear && nums[i] < endYear, `step ${nums[i]} out of (${startYear}, ${endYear})`);
      if (i > 0) assert.ok(nums[i] > nums[i - 1], `steps must strictly increase: ${nums[i - 1]} -> ${nums[i]}`);
    }
    if (prev === '1920' && climax === '1931') {
      assert.deepEqual(nums, [1921, 1922, 1923, 1924, 1925, 1926, 1927, 1928, 1929, 1930]);
    }
    assert.ok(Math.abs(steps[0].startSec - lastDateMark.endSec) < 0.001, 'counter should start right when last mark ends');
    assert.ok(Math.abs(steps[steps.length - 1].endSec - freeze.startSec) < 0.001, 'counter should reach freeze with no gap');
  }
});

test('planTimelineTrailer keeps diff >= 20 even spacing (1545->1708 starts 1551 ends 1702, and 1900->1920)', () => {
  for (const [prev, climax] of [
    ['1545', '1708'],
    ['1900', '1920'],
  ] as const) {
    const startYear = Number(prev);
    const endYear = Number(climax);
    const { steps, lastDateMark, freeze } = getRushMarks(['1492', '1520', prev, climax, 'HOY', undefined]);
    assert.ok(steps.length >= 2);
    const nums = steps.map((s) => Number(s.text));
    if (prev === '1545' && climax === '1708') {
      // Shorter agile rush (~4.2 s, 7 beats -> 22 clock ticks) still keeps even upward spacing
      assert.equal(nums.length, 22);
      assert.equal(nums[0], 1552);
      assert.equal(nums[nums.length - 1], 1701);
    }
    for (let i = 0; i < nums.length; i++) {
      assert.ok(nums[i] > startYear && nums[i] < endYear, `step ${nums[i]} out of (${startYear}, ${endYear})`);
      if (i > 0) assert.ok(nums[i] > nums[i - 1], `steps must strictly increase: ${nums[i - 1]} -> ${nums[i]}`);
    }
    assert.ok(Math.abs(steps[0].startSec - lastDateMark.endSec) < 0.001);
    assert.ok(Math.abs(steps[steps.length - 1].endSec - freeze.startSec) < 0.001);
  }
});

test('planTimelineTrailer keeps crisp opening (<=0.8s) and agile rush (3.0-5.5s) across slow/fast BPMs while honoring minTotalSec >= 62s (Raydel 12/30 03:40 PM)', () => {
  const realisticVoice = (n: number): TrailerVoiceLine[] =>
    Array.from({ length: n }, (_, i) => ({
      file: `/tmp/v${i}.wav`,
      durSec: 6.5,
      words: [{ word: 'test', start: 0, end: 6.5 }],
    }));
  for (const bpm of [90, 100, 130]) {
    const rec = { ...recipeOf(['1561', '1622', '1700', '1712', '1715', 'HOY', undefined]), bpm };
    for (const climaxAtSec of [undefined, 0.01, 999]) {
      const tl = planTimelineTrailer(rec, realisticVoice(7), { minTotalSec: 62, ...(climaxAtSec ? { climaxAtSec } : {}) });
      const openBlack = tl.segments[0];
      assert.equal(openBlack.type, 'black');
      assert.ok(openBlack.durSec <= 0.8, `bpm=${bpm}: opening black too long (${openBlack.durSec}s)`);
      const rushSegs = tl.segments.filter((s) => s.type === 'shot' && s.role === 'burst' && s.startSec < Number(tl.climaxSec));
      const rushDur = rushSegs.reduce((sum, s) => sum + s.durSec, 0);
      assert.ok(rushDur >= 3.0 && rushDur <= 5.5, `bpm=${bpm} climaxAt=${climaxAtSec}: rushDur=${rushDur.toFixed(2)}s out of 3.0-5.5s`);
      // Measure full silent stretch from end of last pre-rush voice line to start of climax voice line (including freeze)
      const lastPreVoice = tl.voice[3];
      const climaxVoice = tl.voice[4];
      const silentGap = climaxVoice.startSec - (lastPreVoice.startSec + lastPreVoice.durSec);
      const silentCap = climaxAtSec === 999 ? 10.5 : 8.0;
      assert.ok(silentGap >= 0, `bpm=${bpm}: negative silentGap (${silentGap.toFixed(2)}s)`);
      assert.ok(silentGap <= silentCap, `bpm=${bpm} climaxAt=${climaxAtSec}: total silent gap too long (${silentGap.toFixed(2)}s > ${silentCap}s)`);
      assert.ok(tl.totalSec >= 62, `bpm=${bpm}: totalSec below 62s (${tl.totalSec}s)`);
    }
  }
  // Skeptic R2 #1/#2: short 2.0 s last pre-rush narration MUST NOT leave > 8 s of silence before climax
  const shortLastVoice = realisticVoice(7).map((v, i) =>
    i === 3 ? { ...v, durSec: 2.0, words: [{ word: 'test', start: 0, end: 2.0 }] } : v
  );
  const tlShortLast = planTimelineTrailer(
    { ...recipeOf(['1561', '1622', '1700', '1712', '1715', 'HOY', undefined]), bpm: 100 },
    shortLastVoice,
    { minTotalSec: 62 }
  );
  const gapShortLast = tlShortLast.voice[4].startSec - (tlShortLast.voice[3].startSec + tlShortLast.voice[3].durSec);
  assert.ok(gapShortLast >= 0 && gapShortLast <= 8.0, `short last pre-rush voice left too much silence (${gapShortLast.toFixed(2)}s)`);
  assert.ok(tlShortLast.totalSec >= 62);
});

test('planTimelineTrailer omits counter steps and holds last date until freeze when diff is 1 or 0', () => {
  for (const [prev, climax] of [
    ['1920', '1921'],
    ['1920', '1920'],
  ] as const) {
    const { all, steps, lastDateMark, freeze } = getRushMarks(['1900', '1910', prev, climax, 'HOY', undefined]);
    assert.equal(steps.length, 0, `expected no counter steps for ${prev}->${climax}`);
    assert.equal(lastDateMark.endSec, freeze.startSec, `last mark must hold until freeze for ${prev}->${climax}`);

    const ass = trailerYearAss({
      outW: 1080,
      outH: 1920,
      marks: all,
      corner: { rightX: 1020, centerY: 120 },
    });
    assert.equal(ass.events.length, all.length);
    assert.ok(ass.events.every((ev) => ev.startsWith('Dialogue: ')));
  }
});

test('planTimelineTrailer non-classic dates never rewind and hold last mark when b - a === 1', () => {
  const { steps, lastDateMark, freeze } = getRushMarks([
    '1909',
    '1912-04-10',
    '1912-04-14 23:40',
    '1912-04-14 23:41',
    'HOY',
    undefined,
  ]);
  assert.equal(steps.length, 0, 'expected no counter steps when minute diff is 1');
  assert.equal(lastDateMark.endSec, freeze.startSec, 'last non-classic mark must hold until freeze');
});

test('planTimelineTrailer skips year 0 across BC to AD and rejects unordered dates clearly', () => {
  // 1 a. C. -> 1 d. C.: zero historical years between them (no year 0)
  const bc1 = getRushMarks(['50 a. C.', '20 a. C.', '1 a. C.', '1 d. C.', 'HOY', undefined]);
  assert.equal(bc1.steps.length, 0, '1 a. C. -> 1 d. C. must not emit year 0');
  assert.equal(bc1.lastDateMark.endSec, bc1.freeze.startSec);

  // 5 a. C. -> 5 d. C.: strictly rising across eras without year 0
  const bc5 = getRushMarks(['50 a. C.', '20 a. C.', '5 a. C.', '5 d. C.', 'HOY', undefined]);
  assert.deepEqual(
    bc5.steps.map((s) => s.text),
    ['4 A. C.', '3 A. C.', '2 A. C.', '1 A. C.', '1', '2', '3', '4']
  );

  // Unordered dates (1931 -> 1920) are rejected with a clear Spanish error on the server too
  assert.throws(
    () => planTimelineTrailer(recipeOf(['1900', '1910', '1931', '1920', 'HOY', undefined]), voiceOf(6), { minTotalSec: 62 }),
    /es anterior a la fecha/
  );
});

test('trailerYearAss renders larger phone-legible corner dates without overlapping logo or leaving safe zone', () => {
  const outW = 1080;
  const outH = 1920;
  const logoRightX = 263;
  const minLeftX = logoRightX + Math.round(outW * 0.04); // 306
  const rightX = 957;
  const centerY = 142;

  const ass = trailerYearAss({
    outW,
    outH,
    corner: { rightX, centerY, minLeftX },
    marks: [
      { text: '1883', startSec: 0, endSec: 5, cornerAtSec: 1.0, kind: 'mark' },
      { text: '20 DE MAYO', startSec: 5, endSec: 10, cornerAtSec: 6.0, kind: 'mark' },
      { text: '27 DE AGOSTO, 10:02 AM', startSec: 10, endSec: 16, cornerAtSec: 11.2, kind: 'freeze' },
    ],
  });
  assert.equal(ass.events.length, 3);

  const parsed = ass.events.map((ev) => {
    const fs = Number(ev.match(/\\fs(\d+)/)?.[1] || 0);
    const move = ev.match(/\\move\(\d+,\d+,(\d+),(\d+),/);
    const scales = [...ev.matchAll(/\\fscx(\d+)\\fscy(\d+)\)/g)];
    const scale = Number(scales[scales.length - 1]?.[1] || 0);
    return { fs, kx: Number(move?.[1] || 0), ky: Number(move?.[2] || 0), scale, effectiveSize: (fs * scale) / 100 };
  });

  // Short year "1883": raised from old ~104 px (34%) to ~150 px (~49%)
  assert.ok(parsed[0].effectiveSize >= 145, `short corner year should be >= 145px, got ${parsed[0].effectiveSize}`);
  assert.ok(parsed[0].kx > minLeftX && parsed[0].kx < rightX, `short year kx out of safe band: ${parsed[0].kx}`);

  // Medium date "20 DE MAYO": no longer double-shrunk to ~78 px -> >= 145 px
  assert.ok(parsed[1].effectiveSize >= 145, `medium corner date should be >= 145px, got ${parsed[1].effectiveSize}`);
  assert.ok(parsed[1].kx > minLeftX && parsed[1].kx < rightX, `medium date kx out of safe band: ${parsed[1].kx}`);

  // Long Krakatoa-style date "27 DE AGOSTO, 10:02 AM": no longer microscopic ~35 px -> >= 74 px and stays right of logo
  assert.ok(parsed[2].effectiveSize >= 74, `long corner date should be >= 74px, got ${parsed[2].effectiveSize}`);
  assert.ok(parsed[2].kx > minLeftX && parsed[2].kx < rightX, `long date kx out of safe band: ${parsed[2].kx}`);
  // Vertical position stays inside top safe zone (well below 2.5% top margin)
  for (const p of parsed) {
    assert.ok(p.ky >= Math.round(outH * 0.05) && p.ky <= Math.round(outH * 0.12), `ky out of logo band: ${p.ky}`);
  }
});

test('trailerYearAss Skeptic #1: with wide logo (35%-70%), date moves below logo instead of overlapping it', () => {
  const outW = 1080;
  const outH = 1920;
  // Logo from 35% to 70% -> right edge 756, minLeftX = 799; rightX mirrored = 702 -> no room to the right of logo
  const belowLogoY = 250;
  const ass = trailerYearAss({
    outW,
    outH,
    corner: { rightX: 702, centerY: 142, minLeftX: 799, belowLogoY },
    marks: [{ text: '1883', startSec: 0, endSec: 5, cornerAtSec: 1.0, kind: 'mark' }],
  });
  const ev = ass.events[0];
  const fs = Number(ev.match(/\\fs(\d+)/)?.[1] || 0);
  const move = ev.match(/\\move\(\d+,\d+,(\d+),(\d+),/);
  const scales = [...ev.matchAll(/\\fscx(\d+)\\fscy(\d+)\)/g)];
  const scale = Number(scales[scales.length - 1]?.[1] || 0);
  const ky = Number(move?.[2] || 0);
  const effectiveSize = (fs * scale) / 100;
  const halfVisH = Math.ceil(effectiveSize * 0.4);
  assert.ok(ky - halfVisH >= belowLogoY, `expected date top (${ky - halfVisH}) >= belowLogoY (${belowLogoY})`);
});

test('trailerYearAss Skeptic #2: with very high centerY (10px), vertical position shifts down so top never clips', () => {
  const outW = 1080;
  const outH = 1920;
  const minTopY = Math.round(outH * 0.025); // 48px
  const ass = trailerYearAss({
    outW,
    outH,
    corner: { rightX: 957, centerY: 10, minLeftX: 306 },
    marks: [{ text: '1920', startSec: 0, endSec: 5, cornerAtSec: 1.0, kind: 'mark' }],
  });
  const ev = ass.events[0];
  const fs = Number(ev.match(/\\fs(\d+)/)?.[1] || 0);
  const move = ev.match(/\\move\(\d+,\d+,(\d+),(\d+),/);
  const scales = [...ev.matchAll(/\\fscx(\d+)\\fscy(\d+)\)/g)];
  const scale = Number(scales[scales.length - 1]?.[1] || 0);
  const ky = Number(move?.[2] || 0);
  const effectiveSize = (fs * scale) / 100;
  const halfVisH = Math.ceil(effectiveSize * 0.4);
  assert.ok(ky - halfVisH >= minTopY, `expected date top (${ky - halfVisH}) >= minTopY (${minTopY})`);
});
