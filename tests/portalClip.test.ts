// «Portal» scenes of CINEMA_DIRECTION_V2 in the automatic production (12/23/2026): what counts as one, the plates'
// names and orders for Flow, the files in the folder and the ffmpeg plan of the local montage.
// Run: npx tsx --test tests/portalClip.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isPortalClip,
  planPortalClip,
  portalLocalClipOf,
  portalPlateFileOf,
  portalPlatePrompt,
  portalPlatesOf,
  portalTypeOf,
  renderPortalClip,
} from '../server/portalClip';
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

test('the montage plan covers the whole scene: push into A, the crossing, arrival in B', () => {
  const plan = planPortalClip({ plateA: '/t/a.png', plateB: '/t/b.png', out: '/t/out.mp4', portalType: 'GLASS_PASS', durationSec: 8 });
  assert.equal(plan.durationSec, 8);
  assert.equal(plan.fps, 60);
  assert.equal(plan.crossSec, 1.28);
  assert.equal(plan.crossAt, 3.36);
  // A ends when the crossing ends; B starts when it starts and reaches the end of the scene
  assert.equal(plan.framesA, 280); // 4.64 s at 60 fps and two to spare
  assert.equal(plan.framesB, 280);
  assert.match(plan.filter, /^\[0:v\][^;]*:d=280:[^;]*\[pa\];\[1:v\][^;]*:d=280:[^;]*\[pb\];\[pa\]\[pb\]xfade=/);
  assert.equal(plan.transition, 'fade');
  assert.match(plan.filter, /xfade=transition=fade:duration=1\.28:offset=3\.36/);
  assert.match(plan.filter, /s=1920x1080:fps=60/);
  assert.match(plan.filter, /^\[0:v\]scale=3840:2160:/);
  const args = plan.args;
  assert.deepEqual(args.slice(0, 8), ['-nostdin', '-y', '-threads', '0', '-i', '/t/a.png', '-i', '/t/b.png']);
  assert.equal(args[args.indexOf('-t') + 1], '8.000');
  // on the processor: the Mac's video engine belongs to an export
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.ok(!args.join(' ').includes('videotoolbox'));
  assert.equal(args[args.indexOf('-map') + 1], '[v]');
  assert.equal(args[args.lastIndexOf('-map') + 1], '2:a:0');
  assert.equal(args[args.length - 1], '/t/out.mp4');
});

test('each kind of portal has its own crossing, and odd inputs stay inside safe limits', () => {
  const of = (portalType: string, extra: Record<string, unknown> = {}) =>
    planPortalClip({ plateA: 'a', plateB: 'b', out: 'o.mp4', portalType, durationSec: 8, ...extra });
  assert.equal(of('EYE_PORTAL').transition, 'circleopen');
  assert.equal(of('KEYHOLE_PASS').transition, 'circleopen');
  assert.equal(of('WATER_BREACH').transition, 'smoothup');
  assert.equal(of('MIRROR_PASS').transition, 'fade');
  assert.equal(of('').transition, 'fade');
  assert.equal(of('NOT_A_TYPE').zoomA, of('').zoomA);
  assert.ok(of('EYE_PORTAL').zoomA > of('GLASS_PASS').zoomA);
  // zoompan takes a zoom of at most 10
  for (const t of ['GLASS_PASS', 'MIRROR_PASS', 'EYE_PORTAL', 'WATER_BREACH', 'KEYHOLE_PASS', '']) assert.ok(of(t).zoomA <= 10);
  assert.equal(of('GLASS_PASS', { durationSec: 1 }).durationSec, 3);
  assert.equal(of('GLASS_PASS', { durationSec: 99 }).durationSec, 30);
  assert.equal(of('GLASS_PASS', { durationSec: Number.NaN }).durationSec, 8);
  // the crossing never takes the whole of a short scene nor drags on in a long one
  assert.equal(of('GLASS_PASS', { durationSec: 3 }).crossSec, 0.6);
  assert.equal(of('GLASS_PASS', { durationSec: 30 }).crossSec, 1.4);
  const vertical = of('GLASS_PASS', { aspect: '9:16' });
  assert.match(vertical.filter, /scale=2160:3840:/);
  assert.match(vertical.filter, /s=1080x1920:fps=60/);
});

test('the montage on disk: whole under its name or nothing, and it obeys «Parar» (with a make-believe ffmpeg)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal prueba ñ '));
  try {
    const script = (name: string, body: string) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, `#!/bin/sh\nfor last; do :; done\n${body}\n`, { mode: 0o755 });
      return f;
    };
    const plateA = path.join(dir, '12_PlacaA_Flow_x.png');
    const plateB = path.join(dir, '12_PlacaB_Flow_y.png');
    for (const f of [plateA, plateB]) fs.writeFileSync(f, Buffer.alloc(6000, 1));
    const out = path.join(dir, '12_Portal_Local_x.mp4');
    const o = { plateA, plateB, out, portalType: 'GLASS_PASS', durationSec: 8 };
    const left = () => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));

    const good = await renderPortalClip(script('good', 'head -c 60000 /dev/zero > "$last"'), o);
    assert.equal(good.ok, true);
    assert.equal(good.file, out);
    assert.equal(fs.statSync(out).size, 60000);
    assert.deepEqual(left(), []);
    fs.rmSync(out);

    const bad = await renderPortalClip(script('bad', 'head -c 60000 /dev/zero > "$last"; exit 3'), o);
    assert.equal(bad.ok, false);
    assert.ok(!bad.stopped);
    assert.match(String(bad.error), /código 3/);
    assert.ok(!fs.existsSync(out));
    assert.deepEqual(left(), []);

    const t0 = Date.now();
    const stopped = await renderPortalClip(script('slow', 'head -c 60000 /dev/zero > "$last"; exec sleep 20'), o, { shouldStop: () => true });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, true);
    assert.ok(Date.now() - t0 < 10_000);
    assert.ok(!fs.existsSync(out));

    const late = await renderPortalClip(script('slow2', 'exec sleep 20'), o, { timeoutMs: 700 });
    assert.equal(late.ok, false);
    assert.ok(!late.stopped);

    const missing = await renderPortalClip(script('never', 'exit 9'), { ...o, plateB: path.join(dir, 'no.png') });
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
