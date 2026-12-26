import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bringFromIcloud, ffmpegInputs, icloudMissingText, isOnlyInIcloud } from '../server/icloudWait';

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
