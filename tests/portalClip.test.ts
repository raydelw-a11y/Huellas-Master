// «Portal» scenes of CINEMA_DIRECTION_V2 in the automatic production (12/23/2026): what counts as one, the plates'
// names and orders for Flow, the files in the folder, and the local montage: where the opening of plate A is, how the
// camera goes through it, and the clip on disk.
// Run: npx tsx --test tests/portalClip.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isPortalClip,
  portalLocalClipOf,
  portalPlateFileOf,
  portalPlatePrompt,
  portalPlatesOf,
  portalRendererPath,
  portalTypeOf,
  renderPortalClip,
} from '../server/portalClip';
import { cameraAt, evenlySpread, findOpening, kindOf, portalTimeline, wallStateAt } from '../server/portalRender.mjs';
import {
  buildFlowInitialImagesBatchPrompt,
  buildFlowPortalPlatesBatchPrompt,
  buildFlowRefsBatchPrompt,
  flowInitialImageName,
  flowPortalPlateName,
} from '../server/flowCdpDriver';

const PLATE_A =
  'Image 12A: Create an image in 16-9 horizontal aspect ratio of a rain-streaked first-class cabin window at night, the glass centred in the frame, zero people present, no text. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaA_12_create_an_image_in_16_9';
const PLATE_B =
  'Image 12B: Create an image in 16-9 horizontal aspect ratio of the dark boat deck beyond the window under the same rain, matching focal perspective, zero people present, no text. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaB_12_create_an_image_in_16_9';

test('only a clip marked by the page as a portal is one', () => {
  assert.equal(isPortalClip({}), false);
  assert.equal(isPortalClip(null), false);
  assert.equal(isPortalClip({ clipNumber: 3, isStaticBroll: true, imagePrompt: 'x' }), false);
  // a Start → End pair of Flow has a second picture too, and is not a portal
  assert.equal(isPortalClip({ clipNumber: 5, endImagePrompt: 'Image 05_END: Create an image…', motionEnergy: 'action' }), false);
  assert.equal(isPortalClip({ portalType: '' }), false);
  assert.equal(isPortalClip({ vfxEngine: 'LAB2_BLENDER' }), true);
  assert.equal(isPortalClip({ portalType: 'GLASS_PASS' }), true);
  assert.equal(portalTypeOf({ portalType: 'eye_portal' }), 'EYE_PORTAL');
  assert.equal(portalTypeOf({ portalType: 'SOMETHING_ELSE' }), '');
});

test('a plate goes to Flow without its label, its [tags] or its «fix the name to …»', () => {
  const a = portalPlatePrompt(PLATE_A);
  assert.match(a, /^Create an image in 16-9 horizontal aspect ratio of a rain-streaked/);
  assert.doesNotMatch(a, /Image 12A|IMAGE ONLY|fix the name|PlacaA_12/);
  const both = portalPlatesOf({ imagePrompt: PLATE_A, endImagePrompt: PLATE_B });
  assert.match(both.b, /^Create an image in 16-9 horizontal aspect ratio of the dark boat deck/);
  assert.doesNotMatch(both.b, /Image 12B|PlacaB_12/);
  assert.deepEqual(portalPlatesOf({ imagePrompt: PLATE_A }), { a, b: '' });
});

test('the order for the plates names each one and never asks for a video', () => {
  assert.equal(flowPortalPlateName(12, '16:9', 'A'), 'PlacaA_12_create_an_image_in_16_9');
  assert.equal(flowPortalPlateName(7, '9:16', 'B'), 'PlacaB_7_create_an_image_in_9_16');
  const both = portalPlatesOf({ imagePrompt: PLATE_A, endImagePrompt: PLATE_B });
  const order = buildFlowPortalPlatesBatchPrompt(
    [
      { clipNumber: 12, plate: 'A', prompt: both.a },
      { clipNumber: 12, plate: 'B', prompt: both.b },
    ],
    '16:9'
  );
  assert.match(order, /generate ALL 2 of these still plates/);
  assert.match(order, /Do NOT generate any video clips in this turn/);
  assert.match(order, /Image 12A \[Image Name: PlacaA_12_create_an_image_in_16_9\]: Create an image in 16-9/);
  assert.match(order, /Image 12B \[Image Name: PlacaB_12_create_an_image_in_16_9\]: Create an image in 16-9/);
  assert.equal((order.match(/\[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP\]/g) || []).length, 2);
  assert.match(order, /fix the name to PlacaB_12_create_an_image_in_16_9$/);
  assert.doesNotMatch(order, /Clip_12|generate_a_video|Inicial_12/);
});

test('the plates and the montage are found in the folder by their scene number, never by a neighbour’s', () => {
  const files = [
    '01_Clip_Flow_1080p_Harbour.mp4',
    '12_PlacaA_Flow_rain_streaked_cabin_window.png',
    '12_PlacaB_Flow_dark_boat_deck.jpg',
    'PlacaA_7_create_an_image_in_16_9.png',
    'PlacaB_07_create_an_image_in_16_9.jpeg',
    '12_Portal_Local_rain_streaked_cabin_window.mp4',
    '.9_Portal_Local_half_written.mp4.tmp',
    '112_PlacaA_Flow_other.png',
  ];
  assert.equal(portalPlateFileOf(files, 12, 'A'), '12_PlacaA_Flow_rain_streaked_cabin_window.png');
  assert.equal(portalPlateFileOf(files, 12, 'B'), '12_PlacaB_Flow_dark_boat_deck.jpg');
  // downloaded by hand from Flow, with or without the leading zero
  assert.equal(portalPlateFileOf(files, 7, 'A'), 'PlacaA_7_create_an_image_in_16_9.png');
  assert.equal(portalPlateFileOf(files, 7, 'B'), 'PlacaB_07_create_an_image_in_16_9.jpeg');
  assert.equal(portalPlateFileOf(files, 1, 'A'), '');
  assert.equal(portalPlateFileOf(files, 2, 'A'), '');
  assert.equal(portalPlateFileOf(files, 70, 'A'), '');
  // each neighbour alone, so the order of the list cannot hide a wrong match
  assert.equal(portalPlateFileOf(['112_PlacaA_Flow_other.png'], 12, 'A'), '');
  assert.equal(portalPlateFileOf(['PlacaA_70_create_an_image_in_16_9.png'], 7, 'A'), '');
  assert.equal(portalPlateFileOf(['PlacaA_12_create_an_image_in_16_9.png'], 1, 'A'), '');
  assert.equal(portalPlateFileOf(['PlacaB_12_create_an_image_in_16_9.png'], 12, 'A'), '');
  // the server adds _4K to the clips it prepares: still this scene's montage
  assert.equal(portalLocalClipOf(['12_Portal_Local_window_4K.mp4'], 12), '12_Portal_Local_window_4K.mp4');
  assert.equal(portalLocalClipOf(files, 12), '12_Portal_Local_rain_streaked_cabin_window.mp4');
  assert.equal(portalLocalClipOf(files, 9), '');
  assert.equal(portalLocalClipOf(files, 1), '');
});

// A made-up plate A: an even wall with something in the middle, as the drawing program sees it (a small copy, floats)
const W = 240;
const H = 135;
function plate(paint: (x: number, y: number) => number[]): Float32Array {
  const px = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px.set(paint(x, y), (y * W + x) * 3);
  return px;
}
const inside = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) => x >= x0 && x < x1 && y >= y0 && y < y1;
const near = (got: any, want: number[], by = 0.02) => [got.x0, got.y0, got.x1, got.y1].forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= by, `${v} ≠ ${want[i]}`));

test('the opening of plate A is found where it is: a pane, a pupil, a keyhole, a doorway', () => {
  const pane = plate((x, y) => (inside(x, y, 106, 37, 134, 94) ? ((x + y) % 6 === 0 ? [40, 40, 44] : [170, 174, 178]) : [70, 58, 48]));
  const glass = findOpening(pane, W, H, kindOf('GLASS_PASS'));
  assert.equal(glass?.how, 'area');
  near(glass!.box, [106 / W, 37 / H, 134 / W, 94 / H]);

  const eye = plate((x, y) => {
    const r = Math.hypot(x - 120, y - 68);
    return r < 12 ? [14, 12, 12] : r < 38 ? [96, 110, 72] : [220, 210, 204];
  });
  const pupil = findOpening(eye, W, H, kindOf('EYE_PORTAL'));
  near(pupil!.box, [108 / W, 56 / H, 132 / W, 80 / H]);
  // a bright spot in the middle of a dark wall is not a pupil
  assert.equal(findOpening(plate((x, y) => (Math.hypot(x - 120, y - 68) < 12 ? [230, 230, 220] : [40, 40, 40])), W, H, kindOf('EYE_PORTAL')), null);

  // a doorway with a busy view behind: no even patch, but four clear sides
  const door = plate((x, y) => (inside(x, y, 66, 20, 174, 112) ? (Math.floor(x / 9) + Math.floor(y / 7)) % 2 ? [150, 120, 90] : [90, 100, 120] : [30, 26, 24]));
  const frame = findOpening(door, W, H, kindOf(''));
  near(frame!.box, [66 / W, 20 / H, 174 / W, 112 / H], 0.03);

  // nothing clear in the middle: the soft oval does the work
  assert.equal(findOpening(plate((x) => [90 + x * 0.1, 90, 88]), W, H, kindOf('GLASS_PASS')), null);
  // in a mirror a face is never taken for the way through
  const mirror = plate((x, y) => (Math.hypot((x - 121) / 14, (y - 64) / 20) < 1 ? [205, 164, 140] : [74, 78, 84]));
  assert.equal(findOpening(mirror, W, H, kindOf('MIRROR_PASS')), null);
});

test('only bars spread over the whole window are kept over plate B, never ropes or people of its own view', () => {
  const w = 180;
  const h = 120;
  const box = { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.9 };
  const inside = (x: number, y: number) => x >= w * box.x0 && x < w * box.x1 && y >= h * box.y0 && y < h * box.y1;
  const fill = (f: (x: number, y: number) => boolean) => Float32Array.from({ length: w * h }, (_, i) => (f(i % w, Math.floor(i / w)) ? 1 : 0));
  const hole = fill(inside);
  assert.equal(evenlySpread(fill((x, y) => inside(x, y) && (x % 12 < 3 || y % 12 < 3)), hole, w, h, box), true);
  // an arched window: its two upper corners are wall
  const arch = fill((x, y) => inside(x, y) && Math.hypot((x - w / 2) / (w * 0.4), Math.max(0, h * 0.5 - y) / (h * 0.4)) < 1);
  assert.equal(evenlySpread(fill((x, y) => x % 12 < 3 || y % 12 < 3), arch, w, h, box), true);
  // the rigging of a ship on one side, and the floor empty
  assert.equal(evenlySpread(fill((x, y) => inside(x, y) && x < w * 0.45 && x % 6 < 3), hole, w, h, box), false);
  assert.equal(evenlySpread(fill((x, y) => inside(x, y) && y < h * 0.6 && (x + y) % 9 < 4), hole, w, h, box), false);
});

test('the camera goes through in the middle of the clip and never stops, whatever the size of the opening', () => {
  const boxes = [
    { cx: 0.5, cy: 0.48, box: { x0: 0.44, y0: 0.27, x1: 0.56, y1: 0.7 }, zFill: 10 },
    { cx: 0.5, cy: 0.5, box: { x0: 0.26, y0: 0.1, x1: 0.74, y1: 0.9 }, zFill: 2.1 },
    { cx: 0.5, cy: 0.5, box: { x0: 0.47, y0: 0.44, x1: 0.53, y1: 0.56 }, zFill: 18 },
  ];
  for (const o of boxes)
    for (const D of [3, 8, 30]) {
      const tl = portalTimeline(D, o);
      assert.equal(tl.D, D);
      assert.ok(Math.abs(tl.crossAt - D / 2) < D * 0.12, `se cruza en ${tl.crossAt} de ${D}`);
      let before = cameraAt(tl, 0);
      assert.equal(before.zA, 1); // the first picture is plate A whole
      for (let i = 1; i <= 100; i++) {
        const cam = cameraAt(tl, (D * i) / 100);
        assert.ok(cam.zA >= before.zA && cam.zB > before.zB, `se para en ${i} %`);
        // plate B covers all that the opening lets see
        const across = Math.min(1, (o.box.y1 - o.box.y0) * cam.zA);
        assert.ok(cam.zB >= across - 0.02, `la placa B no llega a tapar el hueco en ${i} %`);
        before = cam;
      }
      assert.ok(before.zB > 1.05 && before.zB < 1.4, `la placa B acaba en ${before.zB}`);
      const last = cameraAt(tl, D).zB - cameraAt(tl, D * 0.9).zB;
      assert.ok(last > 0.004, 'el final se queda quieto');
    }
  assert.equal(portalTimeline(1, boxes[0]).D, 3);
  assert.equal(portalTimeline(99, boxes[0]).D, 30);
  assert.equal(portalTimeline(Number.NaN, boxes[0]).D, 8);
});

test('the wall goes from sharp to out of focus to gone, in that order', () => {
  let last = 0;
  for (let z = 1; z < 14; z *= 1.02) {
    const s = wallStateAt(z, 10);
    const at = s.i + s.mix;
    assert.ok(at >= last - 1e-6, `vuelve atrás en ${z}`);
    last = at;
  }
  assert.deepEqual(wallStateAt(1, 10), { i: 0, mix: 0 });
  assert.equal(wallStateAt(14, 10).mix, 1);
  assert.equal(wallStateAt(14, 10).i, 2);
});

const realFfmpeg = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');

test('the montage on disk: whole under its name or nothing, and it obeys «Parar»', { skip: !fs.existsSync(realFfmpeg) }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal prueba ñ '));
  try {
    const plateA = path.join(dir, '12_PlacaA_Flow_x.png');
    const plateB = path.join(dir, '12_PlacaB_Flow_y.png');
    const paint = (file: string, filter: string) => execFileSync(realFfmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', filter, '-frames:v', '1', file]);
    paint(plateA, 'color=c=0x503c30:s=1600x900,drawbox=x=700:y=250:w=200:h=380:c=0xb0b4b8:t=fill,noise=alls=12:allf=u');
    paint(plateB, 'testsrc2=s=1600x900');
    const out = path.join(dir, '12_Portal_Local_x.mp4');
    const o = { plateA, plateB, out, portalType: 'GLASS_PASS', durationSec: 3 };
    const left = () => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));

    const good = await renderPortalClip(realFfmpeg, o, { draft: true });
    assert.equal(good.error, undefined);
    assert.equal(good.ok, true);
    assert.equal(good.file, out);
    assert.equal(good.info?.durationSec, 3);
    assert.equal(good.info?.opening, 'hueco encontrado');
    assert.ok(fs.statSync(out).size > 50000);
    assert.deepEqual(left(), []);
    fs.rmSync(out);

    // a plate that is not a picture: the reason reaches the caller, and nothing is left behind
    const broken = path.join(dir, 'rota.png');
    fs.writeFileSync(broken, Buffer.alloc(6000, 1));
    const bad = await renderPortalClip(realFfmpeg, { ...o, plateB: broken }, { draft: true });
    assert.equal(bad.ok, false);
    assert.ok(!bad.stopped);
    assert.match(String(bad.error), /no se pudo leer la placa rota\.png/);
    assert.ok(!fs.existsSync(out));
    assert.deepEqual(left(), []);

    const t0 = Date.now();
    const stopped = await renderPortalClip(realFfmpeg, { ...o, durationSec: 30 }, { shouldStop: () => true });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, true);
    assert.ok(Date.now() - t0 < 10_000);
    assert.ok(!fs.existsSync(out));
    // nothing of it keeps writing in the folder once it has given back control
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(left(), []);

    // the same with its ffmpeg already writing: neither of the two is left alive
    const tmp = path.join(dir, `.${path.basename(out)}.tmp`);
    const writing = () => fs.existsSync(tmp) && fs.statSync(tmp).size > 60_000;
    const alive = () => execFileSync('/bin/ps', ['-Aww', '-o', 'command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(tmp)).length;
    const halfway = await renderPortalClip(realFfmpeg, { ...o, durationSec: 30 }, { draft: true, shouldStop: writing });
    assert.equal(halfway.stopped, true);
    assert.equal(alive(), 0);
    assert.deepEqual(left(), []);

    // whoever asked for it is killed (the server restarts): it does not go on by itself
    // (with one hand: it looks at who asked every two seconds, and with four an M6 finishes the draft before that)
    const job = { ...o, durationSec: 30, out: tmp, ffmpeg: realFfmpeg, draft: true, workers: 1 };
    const asker = spawn(
      process.execPath,
      ['-e', `require('node:child_process').spawn(process.execPath, ${JSON.stringify([portalRendererPath(), JSON.stringify(job)])}, { stdio: 'ignore' }); setInterval(() => {}, 1000)`],
      { stdio: 'ignore' }
    );
    try {
      for (let i = 0; i < 1200 && !writing(); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(writing());
    } finally {
      asker.kill('SIGKILL'); // left alive, it would keep the whole run waiting for ever
    }
    // (both looked at together: on a very busy Mac `ps` may miss, for an instant, a process that is still leaving)
    for (let i = 0; i < 120 && (alive() || left().length); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(), 0);
    assert.deepEqual(left(), []);

    const late = await renderPortalClip(realFfmpeg, { ...o, durationSec: 30 }, { draft: true, timeoutMs: 4000 });
    assert.equal(late.ok, false);
    assert.ok(!late.stopped);
    assert.match(String(late.error), /pasó de/);
    assert.ok(!fs.existsSync(out));
    assert.deepEqual(left(), []);

    const missing = await renderPortalClip(realFfmpeg, { ...o, plateB: path.join(dir, 'no.png') });
    assert.match(String(missing.error), /Falta una placa/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts does not take a portal plate for B-Roll, by its text or by its file name', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const guards = Array.from(source.matchAll(/if \((\/[^\n]*Placa\[AB\][^\n]*\/im?)\.test\((s|entryName)\)\) return/g));
  assert.equal(guards.length, 2);
  const toRegExp = (lit: string) => new RegExp(lit.slice(1, lit.lastIndexOf('/')), lit.slice(lit.lastIndexOf('/') + 1));
  const text = toRegExp(guards.find((g) => g[2] === 's')![1]);
  assert.ok(text.test('Image 12A: Create an image… [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]'));
  assert.ok(text.test('… fix the name to PlacaB_12_create_an_image_in_16_9'));
  assert.ok(!text.test('Image 12: Create an image of an old map. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_12_create_an_image_in_16_9'));
  const name = toRegExp(guards.find((g) => g[2] === 'entryName')![1]);
  for (const f of ['12_PlacaA_Flow_x.png', 'PlacaA_12_create_an_image_in_16_9.png', 'PlacaB-3.jpg']) assert.ok(name.test(f), f);
  for (const f of ['12_Broll_Flow_Placa.jpg', '12_Placa_B_del_puerto.jpg', 'Broll_12_create_an_image_in_16_9.png']) assert.ok(!name.test(f), f);
});

test('a documentary without portals or hero environments gets the same orders as before', () => {
  // the order for the initial images, as it was before this change
  const clips = [
    { clipNumber: 1, imagePrompt: 'Create an image of a harbour at dawn, no text. fix the name to Inicial_1', isStaticBroll: false },
    { clipNumber: 2, imagePrompt: 'Create an image of an old map on a desk, no text.', isStaticBroll: true },
  ];
  const images = buildFlowInitialImagesBatchPrompt(clips, '16:9');
  assert.match(images, /generate ALL 2 of these starting-frame \/ B-roll images/);
  assert.match(images, new RegExp(`fix the name to ${flowInitialImageName(1, '16:9', false)}`));
  assert.doesNotMatch(images, /Placa|still plates/);

  // the order for the references: byte for byte the text of before when no reference is a hero environment
  const refs = [
    { tag: '@Ship_Officer_1912', prompt: 'Create an image … 6-view character reference sheet …', category: 'persona' },
    { tag: '@Harbour_Quay_1912', prompt: 'Create an image … 6-view location reference sheet …', category: 'lugar' },
  ];
  const legacy = (list: Array<{ tag: string; prompt: string }>, aspect: '16:9' | '9:16') => {
    const tags = list.map((r) => r.tag).join(', ');
    const header = [
      'Act as a historian and documentary director of photography.',
      `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${list.length} of these reference model images.`,
      `Every image MUST contain all 6 views inside a single ${aspect} image (6-view reference sheet in a 3x2 grid with 100% visual continuity).`,
      `Mandatory: rename every generated image strictly to the exact @identifier with underscores specified in each prompt (${tags}).`,
      `Generate ALL ${list.length} images in this turn without skipping any.`,
    ].join('\n');
    const body = list.map((r) => `Image ${r.tag} [Image Name: ${r.tag}]: ${r.prompt}`).join('\n\n');
    return `${header}\n\n${body}`;
  };
  assert.equal(buildFlowRefsBatchPrompt(refs, '16:9'), legacy(refs, '16:9'));
  assert.equal(buildFlowRefsBatchPrompt(refs, '9:16'), legacy(refs, '9:16'));
  assert.equal(buildFlowRefsBatchPrompt([{ tag: '@Old_Ref', prompt: 'p' }], '16:9'), legacy([{ tag: '@Old_Ref', prompt: 'p' }], '16:9'));

  // with a hero environment only that reference is asked as one frame
  const withHero = buildFlowRefsBatchPrompt(
    [...refs, { tag: '@Hero_Ocean_Liner_Hull_1912', prompt: 'Create an image … single-frame hero environment master plate …', category: 'entorno_hero' }],
    '16:9'
  );
  assert.match(withHero, /EXCEPT the ones marked \[SINGLE FRAME — NOT A GRID\]/);
  assert.match(withHero, /Image @Hero_Ocean_Liner_Hull_1912 \[Image Name: @Hero_Ocean_Liner_Hull_1912\] \[SINGLE FRAME — NOT A GRID\]: /);
  assert.match(withHero, /Image @Ship_Officer_1912 \[Image Name: @Ship_Officer_1912\]: /);
  assert.equal((withHero.match(/\[SINGLE FRAME — NOT A GRID\]/g) || []).length, 2);
});
