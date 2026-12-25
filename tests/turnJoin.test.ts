// Joining the parts of a turn (12/24/2026), with small clips made here: a wide picture that goes by, slower at the end of
// the first part and at the start of the next one, as Flow does.
// Run: npx tsx --test tests/turnJoin.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { EXACT_CLOSER, fadeSecond, HIDDEN_CUT, joinFullTurn, LEAST_SLIDE, measureCloser, measureGrounds, measureTurn, SAME_GROUND, SEAT_ALONE } from '../server/turnScenes';
// @ts-ignore: a plain program, without types
import { layOut, leadOf, readFrames, seatOf, slides, turnOf, wayOf } from '../server/turnJoin.mjs';

const ffmpeg = String(ffmpegStatic);
/** only the place: there is nobody in these clips, and looking for them takes this Mac a minute each */
const place = (file: string) => measureTurn(ffmpeg, file, 180, { person: false });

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
  // two seconds over a burnt sky, where nothing is seen to move, are not a camera that stops: they do not fly by
  const steady = Array.from({ length: 192 }, (_, i) => (i && (i < 70 || i > 117) ? 3 : 0));
  const blind = Array.from({ length: 48 }, (_, i) => 70 + i);
  const through = turnOf(steady, 191, blind);
  assert.ok(Math.abs(through[118] - through[69] - (180 * 49) / 191) < 1, `${through[118] - through[69]}°`);
  assert.deepEqual(turnOf(slide, 191, []), half);
});

test('two parts become one clip of the asked length, and nothing half made is left behind', async () => {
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
      joinFullTurn(ffmpeg, { parts: [first, second], out, durationSec: 4, draft: true }),
      joinFullTurn(ffmpeg, { parts: [first, wide], out: path.join(dir, 'mal.mp4'), durationSec: 4, draft: true }),
      joinFullTurn(ffmpeg, { parts: [first, second], out: path.join(dir, 'parado.mp4'), durationSec: 4 }, { shouldStop: () => true }),
    ]);
    assert.equal(good.ok, true, good.error);
    assert.ok(Math.abs(good.info!.durationSec - 4) < 0.1);
    assert.equal(good.info!.meetAt.length, 1);
    assert.ok(good.info!.meetAt[0] > 1.3 && good.info!.meetAt[0] < 2.7, `se unen en ${good.info!.meetAt}`);
    assert.ok(good.info!.difference < 14);
    const said = String(spawnSync(ffmpeg, ['-hide_banner', '-i', out], { encoding: 'utf8' }).stderr);
    assert.match(said, /Duration: 00:00:0(3\.9|4\.0)/);
    assert.match(said, /1920x1080[^\n]*60 fps/);
    assert.match(said, /Audio: aac/);

    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /no se pudo leer una de las partes/);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, true);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /mal|parado/.test(f)), []);
    assert.deepEqual(left(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the two halves that meet in the very last picture of the first one are both in the clip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-'));
  try {
    const wide = path.join(dir, 'panorama.png');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=1920x360:start_scale=1.6', '-frames:v', '1', wide]);
    const half = (name: string, x: string) => {
      const f = path.join(dir, name);
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-i', wide, '-t', '3', '-vf', `crop=640:360:'${x}':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]);
      return f;
    };
    // the first one gets to its end only in its last picture, as Flow does when it obeys its last frame
    const [first, second] = [half('a.mp4', '640*t/3'), half('b.mp4', '640+640*t/3')];
    const out = path.join(dir, '41_Clip.mp4');
    const joined = await joinFullTurn(ffmpeg, { parts: [first, second], out, durationSec: 4, draft: true });
    assert.equal(joined.ok, true, joined.error);
    const said = String(spawnSync(ffmpeg, ['-hide_banner', '-nostdin', '-i', out, '-map', '0:v', '-f', 'null', '-'], { encoding: 'utf8' }).stderr);
    const pictures = Number([...said.matchAll(/frame=\s*(\d+)/g)].pop()?.[1]);
    assert.ok(pictures >= 236 && pictures <= 242, `${pictures} imágenes de 240`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the four quarters of a full turn become one clip, each one from where the one before ends', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuartos-'));
  try {
    const wide = path.join(dir, 'panorama.png');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=2560x360:start_scale=1.6', '-frames:v', '1', wide]);
    // each one slides 480 pixels and stops a little before its end, as Flow's clips of 4 seconds do
    const quarter = (k: number) => {
      const f = path.join(dir, `cuarto${k}.mp4`);
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-i', wide, '-t', '2', '-vf', `crop=640:360:'${480 * k}+480*min(1,t/1.8)':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]);
      return f;
    };
    const parts = [0, 1, 2, 3].map(quarter);
    const out = path.join(dir, '40_Clip.mp4');
    const joined = await joinFullTurn(ffmpeg, { parts, out, durationSec: 7, draft: true });
    assert.equal(joined.ok, true, joined.error);
    const { info } = joined;
    assert.equal(info!.sameWay, true);
    assert.ok(Math.abs(info!.durationSec - 7) < 0.1 && info!.difference < 6, JSON.stringify(info));
    // the camera goes at one speed, so they meet at every quarter of the clip
    assert.equal(info!.meetAt.length, 3);
    info!.meetAt.forEach((at, i) => assert.ok(Math.abs(at - (7 * (i + 1)) / 4) < 0.5, JSON.stringify(info)));
    const said = String(spawnSync(ffmpeg, ['-hide_banner', '-nostdin', '-i', out, '-map', '0:v', '-f', 'null', '-'], { encoding: 'utf8' }).stderr);
    const pictures = Number([...said.matchAll(/frame=\s*(\d+)/g)].pop()?.[1]);
    assert.ok(pictures >= 416 && pictures <= 422, `${pictures} imágenes de 420`);
    // It is one move: all of the way is there, and where the parts meet the place neither waits nor leaps. Its speed in
    // every second of the middle of the clip says so. (Counting «jumps» from one frame to the next says nothing of a clip
    // whose frames were laid out again in time: here each one lasts a little less than a 24th of a second, and looked at
    // 24 times a second one in twenty is skipped, so that even half a second of it goes from 66 to 79 pixels with nothing
    // wrong; a wait of a quarter of a second where two parts meet would be ×1.5 here. Only what comes down from Flow is
    // measured frame by frame.)
    const calm = path.join(dir, 'a24.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-i', out, '-vf', 'fps=24,scale=640:-2', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', calm]);
    const slide: number[] = slides(await readFrames(ffmpeg, calm));
    const all = Math.abs(slide.reduce((a, b) => a + b, 0)) / 320;
    assert.ok(Math.abs(all - 3) < 0.15, `se ven ${all.toFixed(2)} anchos del lugar, de 3`);
    const speeds: number[] = [];
    for (let i = 36; i + 24 <= slide.length - 36; i++) speeds.push(Math.abs(slide.slice(i, i + 24).reduce((a, b) => a + b, 0)));
    const [slowest, fastest] = [Math.min(...speeds), Math.max(...speeds)];
    assert.ok(speeds.length > 60 && slowest > 0 && fastest / slowest < 1.3, `${speeds.length} tramos, del más lento al más rápido ×${(fastest / Math.max(0.01, slowest)).toFixed(2)}`);
    // one part alone is no turn
    assert.match(String((await joinFullTurn(ffmpeg, { parts: [parts[0]], out: path.join(dir, 'una.mp4'), durationSec: 4 })).error), /faltan partes del giro/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a camera that jumps from one frame to the next is found, and one that only goes faster is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salto-'));
  try {
    const rough = path.join(dir, 'a.png');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=2560x360,geq=lum=random(1)*255:cb=128:cr=128,gblur=sigma=9,eq=contrast=9', '-frames:v', '1', rough]);
    const clip = (name: string, x: string) => {
      const f = path.join(dir, name);
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-i', rough, '-t', '4', '-vf', `crop=640:360:'${x}':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', f]);
      return f;
    };
    const [even, faster, cut] = await Promise.all([
      place(clip('seguido.mp4', '1700-100*t')),
      place(clip('acelera.mp4', '1700-40*t-30*t*t')),
      // (the camera is suddenly a little further on, as in two takes of the night of 12/25/2026)
      place(clip('salto.mp4', '1700-100*t-90*gte(t,2)')),
    ]);
    for (const m of [even, faster]) assert.ok(m!.jump! < HIDDEN_CUT, JSON.stringify(m));
    assert.ok(cut!.jump! >= HIDDEN_CUT && Math.abs(cut!.jumpAt! - 2) < 0.1, JSON.stringify(cut));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('what tells a real turn from a false one: how far the place slides, and whether the ground was copied', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medida-'));
  try {
    const run = (...args: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
    const wide = path.join(dir, 'panorama.png');
    run('-f', 'lavfi', '-i', 'mandelbrot=s=1920x360:start_scale=1.6', '-frames:v', '1', wide);
    const clip = (name: string, x: string) => {
      const f = path.join(dir, name);
      run('-loop', '1', '-framerate', '24', '-i', wide, '-t', '3', '-vf', `crop=640:360:'${x}':0`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f);
      return f;
    };
    // the window goes to the left over the panorama: the place slides to the right, 640 of 640 pixels
    const [right, left, still] = [clip('derecha.mp4', '1200-640*t/3'), clip('izquierda.mp4', '400+640*t/3'), clip('quieta.mp4', '600')];
    const shot = (name: string, x: number, more = '') => {
      const f = path.join(dir, name);
      run('-i', wide, '-frames:v', '1', '-vf', `crop=640:360:${x}:0${more}`, f);
      return f;
    };
    const [a, copy, other] = [shot('a.jpg', 200), shot('copia.jpg', 206, ',eq=brightness=0.05'), shot('otra.jpg', 1100)];
    const [r, l, s, same, different, none] = await Promise.all([
      place(right),
      place(left),
      place(still),
      measureGrounds(ffmpeg, a, copy),
      measureGrounds(ffmpeg, a, other),
      place(path.join(dir, 'no-existe.mp4')),
    ]);
    assert.ok(r!.widths > 0.85 && r!.widths < 1.15, `a la derecha: ${r!.widths}`);
    assert.ok(l!.widths < -0.85 && l!.widths > -1.15, `a la izquierda: ${l!.widths}`);
    assert.ok(Math.abs(s!.widths) < 0.05 && Math.abs(s!.widths) < LEAST_SLIDE, `quieta: ${s!.widths}`);
    assert.deepEqual([r, l, s].map((m) => fadeSecond(m!)), [-1, -1, -1]);
    assert.ok(same!.same > 0.9 && same!.same >= SAME_GROUND, `copiado: ${same!.same}`);
    assert.ok(different!.same < 0.6 && different!.same < SAME_GROUND, `otro: ${different!.same}`);
    assert.equal(none, null);
    assert.deepEqual([wayOf([0, 2, 2, 2]).dir, wayOf([0, -2, -2]).dir, wayOf([0, 0, 0, 0.01]).clear], [1, -1, 0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two pictures seen at once are found, quick or slow, and a clean turn is not taken for one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundido-'));
  try {
    const run = (...args: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
    // a wide place as rough as a stone floor everywhere, and the same with a plain stretch (the open sea) the turn goes over
    run('-f', 'lavfi', '-i', 'nullsrc=s=2560x360,geq=lum=random(1)*255:cb=128:cr=128,gblur=sigma=5,eq=contrast=7', '-frames:v', '1', path.join(dir, 'a.png'));
    run('-i', path.join(dir, 'a.png'), '-vf', 'drawbox=x=1000:y=0:w=560:h=190:color=0x90a0b0:t=fill', path.join(dir, 'mar.png'));
    // in the middle, somebody who stays there, as in every turn
    const slide = (name: string, wide: string, x: string, who = 40) =>
      run('-loop', '1', '-framerate', '24', '-i', path.join(dir, wide), '-t', '4', '-filter_complex', `split[p][q];[p]crop=640:360:'${x}':0[place];[q]crop=150:300:${who}:30[who];[place][who]overlay=245:40`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', path.join(dir, name));
    slide('limpio.mp4', 'a.png', '1600-700*t/4');
    slide('mar.mp4', 'mar.png', '1750-900*t/4');
    slide('uno.mp4', 'a.png', '1600-500*t/4');
    slide('dos.mp4', 'a.png', '700-500*t/4', 2300);
    slide('quieto1.mp4', 'a.png', '1600-60*t/4');
    slide('quieto2.mp4', 'a.png', '300-60*t/4');
    const dissolve = (name: string, one: string, two: string, seconds: number) =>
      run('-i', path.join(dir, one), '-i', path.join(dir, two), '-filter_complex', `xfade=transition=fade:duration=${seconds}:offset=${2 - seconds / 2}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', path.join(dir, name));
    dissolve('rapido.mp4', 'uno.mp4', 'dos.mp4', 0.5);
    dissolve('lento.mp4', 'quieto1.mp4', 'quieto2.mp4', 2);
    const at = async (name: string) => {
      const m = await place(path.join(dir, name));
      assert.ok(m, name);
      return { second: fadeSecond(m), text: `${name}: ${JSON.stringify(m)}` };
    };
    const [clean, sea, quick, slow] = await Promise.all(['limpio.mp4', 'mar.mp4', 'rapido.mp4', 'lento.mp4'].map(at));
    assert.equal(clean.second, -1, clean.text);
    assert.equal(sea.second, -1, sea.text);
    assert.ok(Math.abs(quick.second - 2) < 0.4, quick.text);
    assert.ok(Math.abs(slow.second - 2) < 1.1, slow.text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('what looks like something else: lines that two places share, moments with nothing to see, a light that changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parecidos-'));
  try {
    const run = (...args: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
    const at = (f: string) => path.join(dir, f);
    run('-f', 'lavfi', '-i', 'nullsrc=s=2560x360,geq=lum=random(1)*255:cb=128:cr=128,gblur=sigma=5,eq=contrast=7', '-frames:v', '1', at('a.png'));
    // the horizon of the sea and the top of the wall at the same height in both pictures, over different stones
    const lines = 'drawbox=x=0:y=176:w=640:h=10:color=white:t=fill,drawbox=x=0:y=236:w=640:h=14:color=black:t=fill';
    const shot = (name: string, x: number) => (run('-i', at('a.png'), '-frames:v', '1', '-vf', `crop=640:360:${x}:0,${lines}`, at(name)), at(name));
    const [one, moved, other] = [shot('uno.png', 200), shot('casi.png', 204), shot('dos.png', 1500)];
    const [copy, another] = [(await measureGrounds(ffmpeg, one, moved))!, (await measureGrounds(ffmpeg, one, other))!];
    assert.ok(copy.same >= SAME_GROUND && another.same < SAME_GROUND, `calcado ${copy.same}, otro ${another.same}`);
    // the same picture in a mirror is neither the same ground nor another place
    run('-i', moved, '-vf', 'hflip', '-frames:v', '1', at('espejo.png'));
    const mirror = (await measureGrounds(ffmpeg, one, at('espejo.png')))!;
    assert.ok(mirror.same < SAME_GROUND && mirror.mirrored >= 0.6, JSON.stringify(mirror));
    assert.ok(copy.mirrored < 0.6 && another.mirrored < 0.6, JSON.stringify([copy, another]));

    // seen from closer: a piece of the first picture three times bigger, with more grain; the same turned some degrees; another
    run('-i', one, '-frames:v', '1', '-vf', 'crop=214:120:300:140,scale=640:360,noise=alls=12', at('cerca.png'));
    run('-i', one, '-frames:v', '1', '-vf', 'rotate=0.45,crop=214:120:300:140,scale=640:360', at('girada.png'));
    const [near, turned, elsewhere] = [(await measureCloser(ffmpeg, one, at('cerca.png')))!, (await measureCloser(ffmpeg, one, at('girada.png')))!, (await measureCloser(ffmpeg, one, other))!];
    assert.ok(near.fits >= EXACT_CLOSER && Math.abs(near.closer - 3) < 0.3, JSON.stringify(near));
    assert.ok(turned.fits < EXACT_CLOSER && elsewhere.fits < EXACT_CLOSER, JSON.stringify([turned, elsewhere]));
    assert.equal(await measureCloser(ffmpeg, one, at('no-existe.png')), null);

    const video = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p'];
    // a black night counts for nothing: neither as a turn to the left nor as one to the right
    run('-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=24', '-t', '3', ...video, at('negro.mp4'));
    const night = (await place(at('negro.mp4')))!;
    assert.ok(night.blind! > 0.9 && Math.abs(night.widths) < 0.05, JSON.stringify(night));
    assert.equal(fadeSecond(night), -1, JSON.stringify(night)); // nor as a drawing that is lost
    // … and a dark second in a good turn does not turn it into a false one
    run('-loop', '1', '-framerate', '24', '-i', at('a.png'), '-t', '4', '-vf', "crop=640:360:'1500-640*t/4':0,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,1.5,2.4)'", ...video, at('apagon.mp4'));
    const dark = (await place(at('apagon.mp4')))!;
    assert.ok(dark.blind! > 0.1 && dark.blind! < 0.4 && dark.widths > 0.8 && dark.widths < 1.2, JSON.stringify(dark));
    // the sun that comes out on whoever stands in the middle is not a second picture
    run('-loop', '1', '-framerate', '24', '-i', at('a.png'), '-t', '4', '-filter_complex', "split[p][q];[p]crop=640:360:'1600-700*t/4':0[place];[q]crop=150:300:40:30,eq=brightness='0.35*sin(1.6*t)':eval=frame[who];[place][who]overlay=245:40", ...video, at('luz.mp4'));
    const light = (await place(at('luz.mp4')))!;
    assert.equal(fadeSecond(light), -1, JSON.stringify(light));
    assert.ok(light.widths > 0.85, JSON.stringify(light));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// What Vision sees of somebody who turns `deg(t)` degrees away from the camera in 8 seconds (0 = from the front): how wide
// the shoulders and the hips look. `swing`: the shoulders of one who walks go to and fro.
const looks = (deg: (t: number) => number, { swing = 0, shoulders = 0.7, hips = 0.4 } = {}) =>
  Array.from({ length: 32 }, (_, i) => {
    const t = i / 4;
    const rad = ((deg(t) + swing * Math.sin(t * 6)) * Math.PI) / 180;
    return [t, shoulders * Math.cos(rad), hips * Math.cos(((deg(t) - swing * Math.sin(t * 6)) * Math.PI) / 180)];
  });
/** the way made by the camera up to each of the 192 frames, from a function of the time (0 to 1) */
const way = (share: (t: number) => number) => Array.from({ length: 192 }, (_, i) => 180 * share(i / 191));

test('who turned, the camera or the person: they are seen to turn as much as the camera has travelled, and no more', () => {
  const steady = way((p) => p);
  // walking straight on while the camera goes round, also when it sets off slowly
  assert.ok(leadOf(looks((t) => 22.5 * t), steady, 24, 180)!.lead < 15);
  assert.ok(leadOf(looks((t) => 22.5 * t, { swing: 12 }), steady, 24, 180)!.lead < 35);
  const slow = (p: number) => p * p;
  assert.ok(leadOf(looks((t) => 180 * slow(t / 8)), way(slow), 24, 180)!.lead < 15);
  // the three clips the user turned down: from behind already when the place has made a third of its way
  const turnsRound = leadOf(looks((t) => Math.min(180, 60 * Math.max(0, t - 1))), way((p) => p * p), 24, 180)!;
  assert.ok(turnsRound.lead > 85 && turnsRound.leadAt > 3 && turnsRound.leadAt < 5, JSON.stringify(turnsRound));
  // the second half of a full turn begins behind the person, and a quarter ends in profile
  assert.ok(leadOf(looks((t) => 180 - 22.5 * t), steady, 24, 180)!.lead < 15);
  assert.ok(leadOf(looks((t) => 180 - Math.min(180, 90 * t)), steady, 24, 180)!.lead > 100);
  assert.ok(leadOf(looks((t) => 11.25 * t), steady, 24, 90)!.lead < 15);
  assert.ok(leadOf(looks((t) => Math.min(90, 90 * t)), steady, 24, 90)!.lead > 60);
  // … and from profile to behind
  assert.ok(leadOf(looks((t) => 90 + 11.25 * t), steady, 24, 90)!.lead < 20);
  // the camera travels and the person keeps looking at it: not ahead, but behind
  assert.ok(leadOf(looks((t) => (t < 6 ? 0 : 90 * (t - 6))), steady, 24, 180)!.behind < -100);
});

test('a moment in which the left is taken for the right is not somebody who turned', () => {
  const steady = way((p) => p);
  const good = looks((t) => 22.5 * t);
  // two looks running (half a second), at the very start or a little later, and two times in one clip
  const swapped = (...at: number[]) => good.map((r, i) => (at.includes(i) ? [r[0], -r[1], -r[2]] : r));
  for (const at of [[0], [0, 1], [2, 3], [3], [4, 5], [1, 2, 6, 7]]) assert.ok(leadOf(swapped(...at), steady, 24, 180)!.lead < 20, at.join());
  // who does turn their back stays so
  assert.ok(leadOf(looks((t) => (t < 1 ? 0 : 180)), steady, 24, 180)!.lead > 120);
  assert.ok(leadOf(looks((t) => (t < 1 || t > 2 ? 22.5 * t : 180)), steady, 24, 180)!.lead > 120);
});

test('nobody to look at is not somebody who turned: a statue, a hood, a person seen for a moment', () => {
  const steady = way((p) => p);
  assert.equal(leadOf(null, steady, 24, 180), null);
  assert.equal(leadOf([], steady, 24, 180), null);
  assert.equal(leadOf(looks(() => 0).map(([t]) => [t, null, null]), steady, 24, 180), null);
  assert.equal(leadOf(looks((t) => 90 * t).map((r, i) => (i < 9 ? r : [r[0], null, null])), steady, 24, 180), null);
  // too narrow all along to know where they look (a small child far away, a cape)
  assert.equal(leadOf(looks((t) => 90 * t, { shoulders: 0.05, hips: 0.04 }), steady, 24, 180), null);
  // only the shoulders, or only the hips, are enough
  const one = looks((t) => Math.min(180, 90 * t));
  for (const k of [1, 2]) assert.ok(leadOf(one.map((r) => r.map((v, j) => (j === k ? null : v))), steady, 24, 180)!.lead > 85);
});

type Pace = (t: number) => number;
/** from standing still to standing still, between two moments of the clip (0 to 1) */
const pace = (from: number, to: number): Pace => (t) => {
  const p = Math.max(0, Math.min(1, (t - from) / (to - from)));
  return p * p * (3 - 2 * p);
};
/**
 * Four seconds of a camera that goes half round somebody at work on a round seat, drawn as a camera sees them: the place
 * slides by, and the ground and the seat are seen from one side and then from the other, each at its own pace.
 */
const orbit = (ground: Pace, seat = ground, { left = true, forward = 0, waves = false, plain = false, sea = 2 } = {}) => {
  let seed = 7;
  const grain = Uint8Array.from({ length: 65536 }, () => (seed = (seed * 1103515245 + 12345) % 2147483648) >> 23);
  const drawn = (u: number, v: number) => {
    const [a, b] = [Math.floor(u), Math.floor(v)];
    const [here, below, next] = [(b & 255) * 256, ((b + 1) & 255) * 256, (a + 1) & 255];
    return (grain[here + (a & 255)] * (a + 1 - u) + grain[here + next] * (u - a)) * (b + 1 - v) + (grain[below + (a & 255)] * (a + 1 - u) + grain[below + next] * (u - a)) * (v - b);
  };
  const n = 96;
  const all = Buffer.alloc(n * 320 * 180);
  const way = left ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const [ofGround, ofSeat] = [ground(t), seat(t)].map((p) => [Math.cos(way * Math.PI * p), Math.sin(way * Math.PI * p)]);
    // from there on the camera looks at the open sea: nothing in the view, and waves at one side of the ground
    const atSea = ground(t) > sea;
    for (let y = 0; y < 180; y++) {
      // the ground, for a camera as high as 1 that looks at a seat at 4.3, with the horizon in the row 57
      const far = 320 / Math.max(1, y - 57);
      for (let x = 0; x < 320; x++) {
        const across = x - 160;
        const [side, deep] = [(across * far) / 320, far - 4.3];
        let light = 128;
        if (y < 100) light = atSea ? 128 : drawn((x + way * 380 * ground(t)) / 6, y / 6);
        else if ((waves || atSea) && across < -90) light = drawn(x / 9 + 3 * Math.sin(t * 40 + y / 5), y / 4 + 2 * Math.cos(t * 31 + x / 11));
        else if (!plain) {
          const onSeat = side * side + deep * deep < 1.5 * 1.5;
          const [c, s] = onSeat ? ofSeat : ofGround;
          const ahead = deep + (onSeat ? 0 : forward * t);
          light = drawn((side * c + ahead * s) * 16 + (onSeat ? 90 : 0), (ahead * c - side * s) * 16);
        }
        // whoever sits there, with a white sleeve that goes from side to side
        if (Math.abs(across) < 14 && y > 30 && y < 140) light = 40 + (y % 9) * 6;
        if (Math.abs(across - 45 * Math.sin(t * 25)) < 9 && y > 92 && y < 122) light = 215;
        all[(i * 180 + y) * 320 + x] = light;
      }
    }
  }
  return { all, n };
};
const seatIn = (clip: { all: Buffer; n: number }, blind: number[] = []) => seatOf(clip, slides(clip, blind), 24, 180, blind) as { seat: number; seatAt: number } | null;

test('the seat turns with the ground beside it, or sets off before it: whichever way the camera goes, and when it goes along too', () => {
  const all = pace(0, 1);
  const together = seatIn(orbit(all, all, { left: false, forward: 1.5 }))!;
  assert.ok(Math.abs(together.seat) < 3, JSON.stringify(together));
  // the ground sets off one second later: the seat has made 45 of its 180 degrees when it is about to
  const before = seatIn(orbit(pace(0.25, 1), all, { left: false }))!;
  assert.ok(Math.abs(before.seat + 45) < 8 && before.seatAt > 0 && before.seatAt < 1.6, JSON.stringify(before));
  // a little is only a little
  const little = seatIn(orbit(pace(0, 0.97), all))!;
  assert.ok(Math.abs(little.seat) < SEAT_ALONE, JSON.stringify(little));
});

test('with nothing to compare the seat with, nothing is said of it: a plain ground, a rough sea at one side, a camera that stays', () => {
  const all = pace(0, 1);
  assert.equal(seatIn(orbit(all, all, { plain: true })), null);
  const sea = orbit(all, all, { waves: true });
  assert.ok(Math.abs(seatIn(sea)?.seat || 0) < SEAT_ALONE);
  assert.equal(seatOf(sea, Array(sea.n).fill(0.2), 24, 180), null);
  // a view that ends in the open sea, where nothing can be seen moving, is not a place that has stopped (it gave 14 and 38)
  const toTheSea = seatIn(orbit(all, all, { sea: 0.9 }))!;
  assert.ok(Math.abs(toTheSea.seat) < 3, JSON.stringify(toTheSea));
  assert.equal(seatIn(orbit(all, all, { sea: 0.7 })), null);
});

test('what is measured in a clip says how much its seat goes on turning when the ground has already stopped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asiento-'));
  try {
    const film = (name: string, clip: { all: Buffer }) => {
      const f = path.join(dir, name);
      const raw = ['-f', 'rawvideo', '-pix_fmt', 'gray', '-s', '320x180', '-r', '24', '-i', 'pipe:0'];
      execFileSync(ffmpeg, ['-v', 'error', '-y', ...raw, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', f], { input: clip.all });
      return place(f);
    };
    // the second one, with the ground still from the third second on: the seat has 45 of its 180 degrees left when it is about to stop
    const [stops, goesOn] = await Promise.all([film('quieto.mp4', orbit(pace(0, 1))), film('sigue.mp4', orbit(pace(0, 0.75), pace(0, 1)))]);
    assert.ok(Math.abs(stops!.seat!) < 3, JSON.stringify(stops));
    assert.ok(goesOn!.seat! >= SEAT_ALONE && Math.abs(goesOn!.seat! - 45) < 8, JSON.stringify(goesOn));
    assert.ok(goesOn!.seatAt! > 2.4 && goesOn!.seatAt! < 4, JSON.stringify(goesOn));
    // nothing else is wrong in it, and that is why nobody saw it
    assert.ok(Math.abs(goesOn!.widths) > LEAST_SLIDE && fadeSecond(goesOn!) === -1, JSON.stringify(goesOn));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
