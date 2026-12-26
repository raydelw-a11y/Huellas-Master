import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DirLister } from '../server/docReview';
import { cleanFlowPrompt, povFilesInUse } from '../server/geminiProduction';
import { bringFromIcloud, exportClipFiles, ffmpegInputs, icloudMissingText, isOnlyInIcloud } from '../server/icloudWait';

/** A folder in iCloud: each file comes down some time after it is asked for (never, when it says null). */
function cloud(files: Record<string, number | null | 'here'>, opts: { deafUntil?: number; size?: number } = {}) {
  let clock = 0;
  const asked: Array<[string, number]> = [];
  const comesAt = new Map<string, number>();
  return {
    asked,
    clock: () => clock,
    opts: {
      sizeOf: (f: string) => {
        if (!(f in files)) return null;
        const here = files[f] === 'here' || clock >= (comesAt.get(f) ?? Infinity);
        return { size: opts.size ?? 1000, blocks: here ? 8 : 0 };
      },
      ask: (f: string) => {
        asked.push([f, clock]);
        const takes = files[f];
        if (typeof takes === 'number' && clock >= (opts.deafUntil || 0) && !comesAt.has(f)) comesAt.set(f, clock + takes);
      },
      now: () => clock,
      sleep: async (ms: number) => void (clock += ms),
      freeBytes: () => 500 * 1024 ** 3,
    },
  };
}

test('files that are here, or absent, are neither asked for nor waited for', async () => {
  const c = cloud({ a: 'here' });
  assert.deepEqual(await bringFromIcloud(['a', 'no-está', ''], c.opts), { missing: [], cancelled: false, noRoom: false });
  assert.equal(c.asked.length, 0);
  assert.equal(c.clock(), 0);
});

test('the ones only in iCloud are asked for once, all at the start, and it waits for the slowest', async () => {
  const c = cloud({ a: 3000, b: 9000, d: 'here' });
  const seen: string[] = [];
  const r = await bringFromIcloud(['a', 'b', 'b', 'd'], { ...c.opts, progress: (left, total) => seen.push(`${left}/${total}`) });
  assert.deepEqual(r.missing, []);
  assert.deepEqual(c.asked, [['a', 0], ['b', 0]]);
  assert.deepEqual(seen, ['2/2', '1/2']);
  assert.equal(c.clock(), 10_000);
});

test('a file that does not come is said, and the wait ends five minutes after the last news', async () => {
  const c = cloud({ a: 100_000, b: null });
  const r = await bringFromIcloud(['a', 'b'], c.opts);
  assert.deepEqual(r, { missing: ['b'], cancelled: false, noRoom: false });
  assert.equal(c.clock(), 400_000);
});

test('many files slow to come are waited for as long as they keep coming', async () => {
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`clip${i}`, (i + 1) * 120_000]));
  const c = cloud(files);
  assert.deepEqual((await bringFromIcloud(Object.keys(files), c.opts)).missing, []);
  assert.equal(c.clock(), 3_600_000);
});

test('iCloud busy at first: the same file is asked for again a minute later', async () => {
  const c = cloud({ a: 1000 }, { deafUntil: 50_000 });
  assert.deepEqual((await bringFromIcloud(['a'], c.opts)).missing, []);
  assert.deepEqual(c.asked.map(([, at]) => at), [0, 60_000]);
});

test('cancelled while it waits: it stops at once and says so', async () => {
  const c = cloud({ a: null });
  const r = await bringFromIcloud(['a'], { ...c.opts, cancelled: () => c.clock() >= 4000 });
  assert.equal(r.cancelled, true);
  assert.equal(c.clock(), 4000);
});

test('no room on the disk: nothing is asked for', async () => {
  const c = cloud({ a: 1000 }, { size: 495 * 1024 ** 3 });
  const r = await bringFromIcloud(['a'], c.opts);
  assert.deepEqual(r, { missing: ['a'], cancelled: false, noRoom: true });
  assert.equal(c.asked.length, 0);
  assert.match(icloudMissingText(r, 'No se ha exportado nada'), /Un archivo está solo en iCloud y no hay sitio.*: a\. No se ha exportado nada; libera/);
});

test('what the page is told names four files and counts the rest', () => {
  const missing = Array.from({ length: 6 }, (_, i) => `/x/05_Clips_Video/${i + 1}_clip.mp4`);
  const text = icloudMissingText({ missing, cancelled: false, noRoom: false }, 'No se ha exportado nada');
  assert.match(text, /^6 archivos están solo en iCloud y no terminan de bajar.*: 1_clip\.mp4, .*4_clip\.mp4 y 2 más\. No se ha exportado nada;/);
});

test('a real file on the disk, an empty one and a folder are not «only in iCloud»', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-wait-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.mp4'), Buffer.alloc(9000, 1));
    fs.writeFileSync(path.join(dir, 'vacío.mp4'), '');
    for (const f of ['a.mp4', 'vacío.mp4', '', 'no-está.mp4']) assert.equal(isOnlyInIcloud(path.join(dir, f)), false, f);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the files of an ffmpeg order are the ones after each -i', () => {
  assert.deepEqual(ffmpegInputs(['-y', '-i', '/a.mp4', '-ss', '1', '-i', '/b.mp3', '-map', '0', '/out.mp4']), ['/a.mp4', '/b.mp3']);
});

test('asked without waiting (the gancho’s sound for the page): asked for once, and it goes on with what is here', async () => {
  const c = cloud({ a: 1000, b: null, d: 'here' });
  const r = await bringFromIcloud(['a', 'b', 'd'], { ...c.opts, quietMs: 0, pollMs: 0 });
  assert.deepEqual(r, { missing: ['a', 'b'], cancelled: false, noRoom: false });
  assert.deepEqual(c.asked, [['a', 0], ['b', 0]]);
  assert.equal(c.clock(), 0);
});

// ---- which files an export asks for: the ones it opens, all at once, and no other
const ROOT = '/Docs/Video 99';
const CLIPS = `${ROOT}/05_Clips_Video`;
const folder = (...files: string[]): DirLister => ({
  exists: (p) => files.some((f) => f === p || f.startsWith(`${p}/`)),
  list: (dir) => files.filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)),
  mtimeMs: () => 0,
});
const wide = { horizontal: true, filesAreNumbered: true };

test('clips whose name in the editor is not the one on the disk are asked for with the rest, all at once', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `${CLIPS}/${String(i + 1).padStart(2, '0')}_Clip_Flow_1080p_wide_4K.mp4`);
  const clips = names.map((_, i) => ({ clipNumber: i + 1, fileName: `${String(i + 1).padStart(2, '0')}_1720_Negril_Point_Jamaica.mp4` }));
  const files = exportClipFiles(clips, ROOT, { ...wide, fsl: folder(...names) });
  assert.deepEqual(files, names);
  const c = cloud(Object.fromEntries(names.map((f) => [f, 4000])));
  assert.deepEqual((await bringFromIcloud(files, c.opts)).missing, []);
  assert.equal(c.clock(), 4000);
});

test('only the file each clip is read from is asked for: not a copy in another folder, nor the original of a slow motion', () => {
  const slow = `${CLIPS}/.optical_flow_cache/21_x_of4.mp4`;
  const fsl = folder(`${CLIPS}/01_a_4K.mp4`, `${ROOT}/Clips_Aprobados/01_a_4K.mp4`, `${ROOT}/01_a_4K.mp4`, `${ROOT}/Clips_Aprobados/02_b.mp4`, slow, `${CLIPS}/21_x_4K.mp4`);
  const clips = [
    { clipNumber: 1, fileName: '01_a_4K.mp4' },
    { clipNumber: 2, fileName: '02_b.mp4' },
    { clipNumber: 21, fileName: '21_x_4K.mp4', opticalFlowUrl: `/api/flow/serve-folder-file?filePath=${encodeURIComponent(slow)}` },
    { clipNumber: 40, fileName: '40_no_está.mp4' },
  ];
  assert.deepEqual(exportClipFiles(clips, ROOT, { ...wide, fsl }), [`${CLIPS}/01_a_4K.mp4`, `${ROOT}/Clips_Aprobados/02_b.mp4`, slow]);
  // (9:16 is always cut from the original)
  assert.deepEqual(exportClipFiles(clips, ROOT, { ...wide, horizontal: false, fsl })[2], `${CLIPS}/21_x_4K.mp4`);
});

test('the Intro, the Outro and the clips that are never opened are not asked for, and the rest keep their number', () => {
  const fsl = folder(`${CLIPS}/00_Intro_Huellas_de_la_Humanidad_8K.mp4`, `${CLIPS}/02_Clip.mp4`, `${CLIPS}/03_Clip.mp4`, `${CLIPS}/99_Outro_Huellas.mp4`);
  const clips = [
    { clipNumber: 0, id: 'fixed-doc-intro', fileName: '00_Intro_Huellas_de_la_Humanidad_8K.mp4' },
    {}, // (without name or number: the second one, 02_Clip.mp4)
    { clipNumber: 3, fileName: '03_Clip.mp4' },
    { clipNumber: 999, id: 'fixed-doc-outro', fileName: '99_Outro_Huellas.mp4' },
  ];
  assert.deepEqual(exportClipFiles(clips, ROOT, { ...wide, fsl }), [`${CLIPS}/02_Clip.mp4`, `${CLIPS}/03_Clip.mp4`]);
  assert.deepEqual(exportClipFiles(clips, ROOT, { ...wide, fsl, unread: (c) => c.clipNumber === 3 }), [`${CLIPS}/02_Clip.mp4`]);
});

test('Tráiler 3: only what its script uses of the folder, and the pictures only for the shots still to be made', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-pov-'));
  try {
    const shot = (n: number, seconds = 8) => ({ n, imagePrompt: `Hands on rope ${n}`, videoPrompt: `The hands pull rope ${n}`, seconds });
    const done = (n: number, seconds = 10) => ({
      key: `VIDS|${cleanFlowPrompt(shot(n).imagePrompt)}|${cleanFlowPrompt(shot(n).videoPrompt)}`, imagePrompt: cleanFlowPrompt(shot(n).imagePrompt), done: true, seconds,
    });
    for (const f of ['POV_Referencia.jpg', 'POV_01.mp4', 'POV_01_Imagen.jpg', 'POV_02.mp4', 'POV_02_Imagen.jpg', 'POV_05.nuevo.mp4', 'POV_09.mp4']) fs.writeFileSync(path.join(dir, f), 'x');
    const stateFile = path.join(dir, 'estado.json');
    const inUse = (state: any, shots = [shot(1), shot(2)], refPrompt = 'a sailor') => {
      fs.writeFileSync(stateFile, JSON.stringify(state));
      return povFilesInUse({ engine: 'VIDS', outDir: dir, stateFile, refPrompt, shots }).map((f) => path.basename(f));
    };
    const state = { refPrompt: 'v2|a sailor', shots: { 1: done(1), 2: done(2) } };
    assert.deepEqual(inUse(state), ['POV_01.mp4', 'POV_02.mp4']);
    // the second one has to be longer now, and the third one is new
    assert.deepEqual(inUse(state, [shot(1), shot(2, 15), shot(3)]), ['POV_01.mp4', 'POV_Referencia.jpg', 'POV_02_Imagen.jpg']);
    // another person, or nothing made yet: all of it is made again
    assert.deepEqual(inUse(state, [shot(1)], 'a queen'), []);
    assert.deepEqual(inUse({}), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
