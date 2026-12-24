// Joining the two halves of a full turn (12/24/2026), with small clips made here: a wide picture that goes by, slower at
// the end of the first half and at the start of the second, as Flow does.
// Run: npx tsx --test tests/turnJoin.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { joinFullTurn } from '../server/turnScenes';
// @ts-ignore: a plain program, without types
import { layOut, turnOf } from '../server/turnJoin.mjs';

const ffmpeg = String(ffmpegStatic);

test('the camera ends up turning at one speed, with a soft start and a soft stop', () => {
  // 192 frames that slide fast in the middle and almost stop at the end
  const slide = Array.from({ length: 192 }, (_, i) => (i ? 0.4 + 5 * Math.sin((Math.PI * i) / 191) ** 2 : 0));
  const half = turnOf(slide, 191);
  assert.equal(half[0], 0);
  assert.equal(Math.round(half[191]), 180);
  for (let i = 1; i < half.length; i++) assert.ok(half[i] > half[i - 1]);
  const degrees = [...half, ...half.slice(1).map((d: number) => 180 + d)];
  const times = layOut(degrees, 24, 10);
  assert.ok(Math.abs(times[times.length - 1] - 10) < 0.05);
  // the time it takes to go through each 20° in the middle of the turn, the meeting of the halves among them
  const at = (deg: number) => times[degrees.findIndex((d) => d >= deg)];
  const pieces = [60, 80, 100, 120, 200, 220, 240, 260].map((d) => at(d + 20) - at(d));
  const mean = pieces.reduce((a, b) => a + b) / pieces.length;
  for (const p of pieces) assert.ok(Math.abs(p - mean) < mean * 0.3, `${p} frente a ${mean}`);
  // no frame is held longer than a little over its own time
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= (1 / 24) * 1.13);
});

test('two halves become one clip of the asked length, and nothing half made is left behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vuelta-'));
  try {
    const wide = path.join(dir, 'panorama.png');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=1920x360:start_scale=1.6', '-frames:v', '1', wide]);
    const half = (name: string, x: string) => {
      const f = path.join(dir, name);
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-i', wide, '-f', 'lavfi', '-i', 'sine=frequency=220', '-t', '3', '-vf', `crop=640:360:'${x}':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
      return f;
    };
    // 0 → 640 slowing down, 640 → 1280 speeding up
    const first = half('a.mp4', '640*sin(PI/2*min(1,t/2.95))');
    const second = half('b.mp4', '640+640*(1-cos(PI/2*min(1,t/2.95)))');
    const out = path.join(dir, '40_Clip.mp4');
    const left = () => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));

    const [good, bad, stopped] = await Promise.all([
      joinFullTurn(ffmpeg, { first, second, out, durationSec: 4, draft: true }),
      joinFullTurn(ffmpeg, { first, second: wide, out: path.join(dir, 'mal.mp4'), durationSec: 4, draft: true }),
      joinFullTurn(ffmpeg, { first, second, out: path.join(dir, 'parado.mp4'), durationSec: 4 }, { shouldStop: () => true }),
    ]);
    assert.equal(good.ok, true, good.error);
    assert.ok(Math.abs(good.info!.durationSec - 4) < 0.1);
    assert.ok(good.info!.meetAt > 1.3 && good.info!.meetAt < 2.7, `se unen en ${good.info!.meetAt}`);
    assert.ok(good.info!.difference < 14);
    const said = String(spawnSync(ffmpeg, ['-hide_banner', '-i', out], { encoding: 'utf8' }).stderr);
    assert.match(said, /Duration: 00:00:0(3\.9|4\.0)/);
    assert.match(said, /1920x1080[^\n]*60 fps/);
    assert.match(said, /Audio: aac/);

    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /no se pudo leer una de las dos mitades/);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, true);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /mal|parado/.test(f)), []);
    assert.deepEqual(left(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
