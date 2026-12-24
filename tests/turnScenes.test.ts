// The camera turns (12/24/2026): which scenes they are, what Flow and Gemini are asked, and the production step with a
// Flow and a Gemini made of paper. Nothing here touches the network, Chrome or a documentary.
// Run: npx tsx --test tests/turnScenes.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cameraTurnOf, cameraTurnOfText, getCameraTurnQuota, isFramePairClip } from '../src/utils/cameraTurns';
import { buildFlowDeleteAndRedoPrompt } from '../server/flowCdpDriver';
import { sceneRequestOf } from '../server/reviewFile';
import {
  buildFlowFinalImagesPrompt,
  buildFlowPairVideosPrompt,
  clipReviewPrompt,
  pairPrompt,
  pairVideosOf,
  picturesReviewPrompt,
  runPairScenes,
  type PairLook,
  type PairRun,
  type PairState,
} from '../server/turnScenes';

const IMG = 'Create an image in 16-9 horizontal aspect ratio of a lighthouse keeper seen exactly from the FRONT';
const END = 'Image 21_END: Create an image in 16-9 horizontal aspect ratio of the same instant seen from his left side. fix the name to Final_21_create_an_image_in_16_9';
const video = (how: string) => `Clip 21: Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a full shot, the camera orbits ${how} around the lighthouse keeper to the camera's right while he walks, fixed subject count from 0s to 10s. fix the name to Clip_21_generate_a_video_in_16_9`;
const clipOf = (n: number, how: string, more: object = {}) => ({ clipNumber: n, imagePrompt: IMG, endImagePrompt: END, videoPrompt: video(how), ...more });
const QUARTER = 'a quarter of a circle, 90 degrees,';
const HALF = 'half a circle, 180 degrees,';
const FULL = 'a full circle, 360 degrees,';

test('the kind of turn is read from the words of the video prompt', () => {
  assert.equal(cameraTurnOf(clipOf(1, QUARTER)), 'QUARTER');
  assert.equal(cameraTurnOf(clipOf(1, HALF)), 'HALF');
  assert.equal(cameraTurnOf(clipOf(1, FULL)), 'FULL');
  assert.equal(cameraTurnOfText('the camera travels around her in a semicircle'), 'HALF');
  assert.equal(cameraTurnOfText('the camera circles the statue in one complete turn'), 'FULL');
  // a measure without a camera that goes round, or a camera that goes round without saying how much
  assert.equal(cameraTurnOfText('a door opens at 90 degrees while the camera stays still'), '');
  assert.equal(cameraTurnOfText('controlled orbital shot of the map'), '');
  assert.equal(cameraTurnOfText(''), '');
});

test('a turn needs both pictures and a video: portals, B-Roll and one-picture scenes are not one', () => {
  assert.equal(isFramePairClip(clipOf(1, QUARTER)), true);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { endImagePrompt: '' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { videoPrompt: '' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { isStaticBroll: true })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { vfxEngine: 'LAB2_BLENDER' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { portalType: 'GLASS_PASS' })), false);
  assert.equal(isFramePairClip(null), false);
  assert.equal(cameraTurnOf(clipOf(1, FULL, { endImagePrompt: '' })), '');
  assert.equal(getCameraTurnQuota(119), 0);
  assert.equal(getCameraTurnQuota(120), 3);
  assert.equal(getCameraTurnQuota(NaN), 0);
});

const clean = (s: string) => s.replace(/\[[^\]]*\]/g, ' ').replace(/^\s*clip\s*0*\d+\s*:\s*/i, '').replace(/\s+/g, ' ').trim();

test('one clip for a quarter or a half turn, two halves in the same direction for a full one', () => {
  assert.equal(pairPrompt(END, clean), 'Create an image in 16-9 horizontal aspect ratio of the same instant seen from his left side.');
  const text = pairPrompt(video(QUARTER), clean);
  const one = pairVideosOf(21, 'QUARTER', text, '16:9');
  assert.equal(one.length, 1);
  assert.equal(one[0].name, 'Clip_21_generate_a_video_in_16_9');
  assert.equal(one[0].from, 'Inicial_21_create_an_image_in_16_9');
  assert.equal(one[0].to, 'Final_21_create_an_image_in_16_9');
  assert.match(one[0].prompt, /across 8 seconds/);
  assert.match(one[0].prompt, /from 0s to 8s/);
  assert.match(one[0].prompt, /It is the camera that goes around/);
  assert.doesNotMatch(one[0].prompt, /fix the name/);

  const two = pairVideosOf(21, 'FULL', pairPrompt(video(FULL), clean), '16:9');
  assert.deepEqual(two.map((v) => v.name), ['Clip_21_generate_a_video_in_16_9', 'ClipB_21_generate_a_video_in_16_9']);
  assert.deepEqual([two[0].from, two[0].to], [two[1].to, two[1].from]);
  for (const v of two) {
    assert.doesNotMatch(v.prompt, /360|full circle/i);
    assert.match(v.prompt, /half a circle, 180 degrees,/);
    assert.match(v.prompt, /from left to right/);
  }
  assert.match(two[0].prompt, /^FIRST HALF/);
  assert.match(two[1].prompt, /^SECOND HALF[^.]*SAME direction/);
  // a pair that is not a turn gets no rules of a turn
  assert.doesNotMatch(pairVideosOf(5, '', 'a ship leaves the fog', '9:16')[0].prompt, /goes around/);
  assert.equal(pairVideosOf(5, '', 'a ship leaves the fog', '9:16')[0].name, 'Clip_5_generate_a_video_in_9_16');
});

test('what Flow is asked: the ending picture from the starting one, both frames named, the free model or nothing', () => {
  const images = buildFlowFinalImagesPrompt([{ n: 21, kind: 'QUARTER', prompt: 'the same man' }, { n: 40, kind: 'FULL', prompt: 'the same tower' }], '16:9');
  assert.match(images, /Image 21_END \[Same scene as: @Inicial_21_create_an_image_in_16_9\] \[Image Name: Final_21_create_an_image_in_16_9\]: the same man .*clean profile.* fix the name to Final_21_create_an_image_in_16_9/);
  assert.match(images, /Image 40_END .*REVERSE ANGLE.* fix the name to Final_40_create_an_image_in_16_9/);
  assert.match(images, /Do NOT generate any video/);
  const videos = buildFlowPairVideosPrompt(pairVideosOf(40, 'FULL', 'the tower', '16:9'), '16:9');
  assert.match(videos, /Generate ALL 2 of these 16:9 video clips using Veo 3\.1 - Lite \[Lower Priority\] \(0 credits\)\. Do NOT use any other model/);
  assert.match(videos, /Clip 40 \[First Frame: @Inicial_40_create_an_image_in_16_9\] \[Last Frame: @Final_40_create_an_image_in_16_9\]/);
  assert.match(videos, /Clip 40B \[First Frame: @Final_40_create_an_image_in_16_9\] \[Last Frame: @Inicial_40_create_an_image_in_16_9\]/);
  assert.match(videos, /\[Duration: 8s\]/);
  // asked again: both frames too; without an ending one, the order of always
  const redo = (more: object) => buildFlowDeleteAndRedoPrompt([{ oldName: 'Clip_3_x', kind: 'video', fixReason: '', prompt: 'p', modelLabel: 'M', startingFrame: 'Inicial_3_x', ...more }], '16:9');
  assert.match(redo({ endingFrame: 'Final_3_x' }), /\[First Frame: @Inicial_3_x\] \[Last Frame: @Final_3_x\]/);
  assert.match(redo({}), /REDO Clip_3_x \[Model: M\] \[Starting Frame: @Inicial_3_x\] : p fix the name to Clip_3_x$/);
});

test('every review of a turn knows that its background changes, also the one of a file made by hand', () => {
  const clean = (s: string) => s;
  assert.match(sceneRequestOf(clipOf(40, FULL), clean), /vuelta completa \(360°\)[\s\S]*NO es un fallo[\s\S]*Prompt de la escena/);
  assert.doesNotMatch(sceneRequestOf(clipOf(40, FULL, { endImagePrompt: '' }), clean), /NO es un fallo/);
});

test('Gemini is told that the background of a turn changes on purpose', () => {
  assert.match(picturesReviewPrompt({ kind: 'HALF', first: 'a', last: 'b', video: 'c' }), /de espaldas/);
  assert.match(picturesReviewPrompt({ kind: 'QUARTER', first: 'a', last: 'b', video: 'c' }), /de perfil/);
  const r = clipReviewPrompt({ kind: 'FULL', video: 'v @Tag', seconds: 10, frameTimes: [0.1, 5] });
  assert.match(r, /vuelta completa \(360°\)/);
  assert.match(r, /NO es un fallo/);
  assert.match(r, /9-10 s/);
  assert.doesNotMatch(r, /@/);
  for (const p of [r, picturesReviewPrompt({ kind: '', first: 'a', last: 'b', video: 'c' })]) assert.match(p, /RESUMEN:[\s\S]*VEREDICTO:[\s\S]*CAUSA:/);
});

// ------------------------------------------------------------------------------------------- the step, with a paper Flow

function paper(clips: any[], o: { looks?: Array<PairLook | null | 'stop'>; never?: RegExp; inFlow?: string[]; badDownload?: RegExp; joinError?: string; onDisk?: number[]; blockAt?: number; stopAt?: number; states?: Record<number, Partial<PairState>>; reviews?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'giros-'));
  const dirs = { down: path.join(root, 'down'), temp: path.join(root, 'temp'), clips: path.join(root, 'clips') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const flow = new Set(o.inFlow || []);
  const orders: string[] = [];
  const log: string[] = [];
  const looks = [...(o.looks || [])];
  const asked: Array<{ what: string; n: number; files: string[] }> = [];
  const joins: any[] = [];
  const states = new Map<number, PairState>();
  let halted = '';
  let stopped = false;
  let creditsDuring: boolean | undefined;
  const okLook: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const driver: any = {
    refuseCredits: false,
    async findExistingMediaNames(names: string[]) {
      return { found: new Set(names.filter((n) => flow.has(n))) };
    },
    async sendPromptAndWait(prompt: string) {
      creditsDuring = driver.refuseCredits;
      orders.push(prompt);
      if (o.blockAt === orders.length) return { ok: false, blocked: true, blockedReason: 'CAPTCHA' };
      if (o.stopAt === orders.length) stopped = true;
      const wanted = Array.from(prompt.matchAll(/fix the name to (\S+)/g)).map((m) => m[1]);
      for (const w of wanted) if (!o.never || !o.never.test(w)) flow.add(w);
      return { ok: true, projectUrl: 'https://flow/p' };
    },
    async waitForMediaItemsReady(names: string[]) {
      return { missing: names.filter((n) => !flow.has(n)) };
    },
    async downloadVideo1080p(name: string, dir: string) {
      if (o.badDownload?.test(name)) return { ok: false, error: 'La descarga no terminó.' };
      const f = path.join(dir, `${name}.mp4`);
      fs.writeFileSync(f, name);
      return { ok: true, filePath: f };
    },
  };
  const run: PairRun = {
    aspect: '16:9',
    clips,
    driver,
    stateOf(c) {
      const n = Number(c.clipNumber);
      if (!states.has(n)) states.set(n, { image: 'pending', video: 'pending', imageAttempts: 0, videoAttempts: 0, updatedAt: 0, ...(o.states?.[n] || {}) });
      return states.get(n)!;
    },
    secondsOf: () => 10,
    cleanPrompt: clean,
    projectUrl: () => 'https://flow/p',
    keepUrls: () => {},
    stopNow: () => stopped || Boolean(halted),
    block: (r) => (halted = r),
    say: (l) => log.push(l),
    save: () => {},
    working: () => {},
    downloadDir: dirs.down,
    tempDir: dirs.temp,
    async pictureFile(name, stem) {
      if (!flow.has(name)) return '';
      const f = path.join(dirs.temp, `${stem}.jpg`);
      fs.writeFileSync(f, name);
      return f;
    },
    reviews: o.reviews !== false,
    async look(what, n, _p, files) {
      for (const f of files) assert.ok(fs.existsSync(f), `falta ${f}`);
      asked.push({ what, n, files: files.map((f) => path.basename(f)) });
      const l = looks.length ? looks.shift()! : okLook;
      if (l === 'stop') stopped = true;
      return l;
    },
    frames: async () => [],
    clipOnDisk(c) {
      const n = Number(c.clipNumber);
      const st = states.get(n);
      if (!o.onDisk?.includes(n) || st?.review || st?.replaceVideo) return '';
      const f = path.join(dirs.clips, `${n}_ya.mp4`);
      fs.writeFileSync(f, 'ya');
      return f;
    },
    async saveClip(c, file) {
      const f = path.join(dirs.clips, `${c.clipNumber}_Clip.mp4`);
      fs.copyFileSync(file, f);
      return f;
    },
    reject(c) {
      states.get(Number(c.clipNumber))!.replaceVideo = { file: 'x', mtimeMs: 1 };
    },
    async join(j) {
      joins.push(j);
      if (o.joinError) return { ok: false, error: o.joinError };
      assert.equal(fs.readFileSync(j.first, 'utf8'), path.basename(j.first, '.mp4'));
      fs.writeFileSync(j.out, 'unido');
      return { ok: true };
    },
    maxPictureLooks: 2,
    maxVideoTries: 3,
  };
  const left = () => [...fs.readdirSync(dirs.down), ...fs.readdirSync(dirs.temp)];
  return { run, orders, log, asked, joins, states, flow, dirs, left, halted: () => halted, creditsDuring: () => creditsDuring };
}
const kinds = (orders: string[]) =>
  orders.map((p) => (/REDO /.test(p) ? 'rehacer ' : '') + (/REDO Clip|video clips using/.test(p) ? 'videos' : /ENDING frames|REDO Final/.test(p) ? 'finales' : 'iniciales'));

test('a quarter and a full turn: pictures, their look, the videos, the join, the clip saved and reviewed', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(40, FULL)]);
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  assert.equal((p.orders[2].match(/^Clip \d+B? \[First Frame/gm) || []).length, 3);
  assert.deepEqual(p.asked.map((a) => `${a.what} ${a.n}`), ['pictures 21', 'pictures 40', 'clip 21', 'clip 40']);
  assert.equal(p.asked[0].files.length, 2);
  assert.equal(p.joins.length, 1);
  assert.equal(p.joins[0].durationSec, 10);
  assert.equal(fs.readFileSync(path.join(p.dirs.clips, '40_Clip.mp4'), 'utf8'), 'unido');
  assert.equal(fs.readFileSync(path.join(p.dirs.clips, '21_Clip.mp4'), 'utf8'), 'Clip_21_generate_a_video_in_16_9');
  for (const n of [21, 40]) {
    const st = p.states.get(n)!;
    assert.deepEqual([st.image, st.video, st.videoAttempts, st.note, st.review.verdict, st.review.videoFile], ['done', 'done', 1, '', 'ok', `${n}_Clip.mp4`]);
  }
  assert.deepEqual(p.left(), []);
  assert.equal(p.creditsDuring(), true); // nothing here may spend credits…
  assert.equal((p.run.driver as any).refuseCredits, false); // …and the driver is given back as it was
});

test('what Flow already has is not asked for again; a scene in the folder only gets its review', async () => {
  const names = ['Inicial_21', 'Final_21'].map((x) => `${x}_create_an_image_in_16_9`);
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF), clipOf(31, HALF)], { inFlow: [...names, 'Clip_30_generate_a_video_in_16_9'], onDisk: [31] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['videos']);
  assert.doesNotMatch(p.orders[0], /Clip_30|Clip_31/);
  assert.deepEqual(p.asked.map((a) => `${a.what} ${a.n}`), ['pictures 21', 'clip 21', 'clip 30', 'clip 31']);
  assert.equal(p.states.get(31)!.videoAttempts, 0);
});

test('a rejected ending picture is made again from the same start; a rejected start takes the ending one with it', async () => {
  const bad = (cause: string): PairLook => ({ verdict: 'bad', summary: 'lleva otra ropa', cause });
  const second = paper([clipOf(21, QUARTER)], { looks: [bad('segunda')] });
  await runPairScenes(second.run);
  assert.deepEqual(kinds(second.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  assert.match(second.orders[2], /lleva otra ropa/);
  const first = paper([clipOf(21, QUARTER)], { looks: [bad('primera')] });
  await runPairScenes(first.run);
  assert.deepEqual(kinds(first.orders), ['iniciales', 'finales', 'rehacer iniciales', 'rehacer finales', 'videos']);
  // still wrong at the second look: the clip is made and marked, never a third picture
  const twice = paper([clipOf(21, QUARTER)], { looks: [bad('segunda'), bad('segunda')] });
  await runPairScenes(twice.run);
  assert.deepEqual(kinds(twice.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  assert.equal(twice.states.get(21)!.imageCheck.gaveUp, true);
  assert.match(twice.states.get(21)!.note!, /mira el clip/);
});

test('a rejected clip is deleted and made again, both halves of a full turn, and never more than three times', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const bad: PairLook = { verdict: 'bad', summary: 'se gira él', cause: 'video' };
  const p = paper([clipOf(40, FULL)], { looks: [ok, bad] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.match(p.orders[3], /REDO Clip_40_[\s\S]*REDO ClipB_40_/);
  assert.match(p.orders[3], /\[First Frame: @Final_40_create_an_image_in_16_9\] \[Last Frame: @Inicial_40_create_an_image_in_16_9\]/);
  assert.equal(p.states.get(40)!.video, 'done');
  assert.equal(p.states.get(40)!.replaceVideo, undefined);
  assert.equal(p.states.get(40)!.reviews!.length, 2);

  const never = paper([clipOf(21, QUARTER)], { looks: [ok, bad, bad, bad, bad] });
  await runPairScenes(never.run);
  assert.equal(kinds(never.orders).filter((k) => k.endsWith('videos')).length, 3);
  assert.match(never.states.get(21)!.note!, /sigue mal tras 3 intentos/);
  assert.equal(never.states.get(21)!.video, 'done'); // the last one stays in the folder, to be looked at by hand
});

test('stopped and started again: pictures already looked at are not looked at twice, and a redone clip is only brought', async () => {
  const names = ['Inicial_21_create_an_image_in_16_9', 'Final_21_create_an_image_in_16_9'];
  const seen = { verdict: 'ok', file: names.join(' + ') };
  const p = paper([clipOf(21, QUARTER)], { inFlow: names, states: { 21: { imageCheck: seen } } });
  await runPairScenes(p.run);
  assert.deepEqual(p.asked.map((a) => a.what), ['clip']);
  assert.equal(p.asked[0].files.length, 3); // the clip and both pictures all the same
  // a check of the starting picture alone (from before it had an ending one) does not count for the two
  const other = paper([clipOf(21, QUARTER)], { inFlow: names, states: { 21: { imageCheck: { verdict: 'ok', file: names[0] } } } });
  await runPairScenes(other.run);
  assert.deepEqual(other.asked.map((a) => a.what), ['pictures', 'clip']);

  // ❌, made again in Flow, and stopped before the new one was saved
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const s = paper([clipOf(21, QUARTER)], { looks: [ok, { verdict: 'bad', summary: 'salta', cause: 'video' }] });
  const download = s.run.driver.downloadVideo1080p;
  let brought = 0;
  s.run.driver.downloadVideo1080p = async (...a) => (++brought === 2 ? { ok: false, error: 'corte' } : download(...a));
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 4);
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 4); // nothing asked again
  assert.equal(s.states.get(21)!.review.verdict, 'ok');
  assert.equal(s.states.get(21)!.replaceVideo, undefined);
});

test('«Rehacer» by hand makes another one, with its pictures too when asked, instead of bringing the same', async () => {
  const inFlow = ['Inicial_40_create_an_image_in_16_9', 'Final_40_create_an_image_in_16_9', 'Clip_40_generate_a_video_in_16_9', 'ClipB_40_generate_a_video_in_16_9'];
  const marker = { file: '40_Clip.mp4', mtimeMs: 1 };
  const video = paper([clipOf(40, FULL)], { inFlow, states: { 40: { replaceVideo: marker, imageCheck: { verdict: 'ok', file: `${inFlow[0]} + ${inFlow[1]}` } } } });
  await runPairScenes(video.run);
  assert.deepEqual(kinds(video.orders), ['rehacer videos']);
  assert.match(video.orders[0], /otra versión/);
  assert.deepEqual(video.asked.map((a) => a.what), ['clip']);
  const both = paper([clipOf(40, FULL)], { inFlow, states: { 40: { replaceVideo: marker, redoPictures: true } } });
  await runPairScenes(both.run);
  assert.deepEqual(kinds(both.orders), ['rehacer iniciales', 'rehacer finales', 'rehacer videos']);
  assert.equal(both.states.get(40)!.redoPictures, undefined);
});

test('a fault that is in the pictures: they are made again once, and then the clip', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const p = paper([clipOf(21, QUARTER)], { looks: [ok, { verdict: 'bad', summary: 'dos faroles', cause: 'imagen' }] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer iniciales', 'rehacer finales', 'rehacer videos']);
  assert.equal(p.states.get(21)!.review.verdict, 'ok');
});

test('one scene that fails does not hold the others, and says why', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF), clipOf(40, FULL), clipOf(41, HALF)], { never: /^Final_21_|^ClipB_40_/, badDownload: /^Clip_30_/ });
  await runPairScenes(p.run);
  assert.match(p.states.get(21)!.note!, /no hizo la imagen final/);
  assert.equal(p.states.get(21)!.image, 'error');
  assert.match(p.states.get(30)!.note!, /descarga no terminó/);
  assert.match(p.states.get(40)!.note!, /1 de las 2 mitades/);
  assert.equal(p.states.get(41)!.video, 'done');
  assert.deepEqual(p.left(), []);
});

test('the halves that cannot be joined leave the first one as the clip, marked', async () => {
  const p = paper([clipOf(40, FULL)], { joinError: 'no se pudo leer' });
  await runPairScenes(p.run);
  assert.equal(fs.readFileSync(path.join(p.dirs.clips, '40_Clip.mp4'), 'utf8'), 'Clip_40_generate_a_video_in_16_9');
  assert.match(p.states.get(40)!.note!, /solo la primera media vuelta/);
  assert.deepEqual(p.left(), []);
});

test('a CAPTCHA or «Parar» ends it at once, without errors and without files left', async () => {
  const c = paper([clipOf(21, QUARTER), clipOf(30, HALF)], { blockAt: 2 });
  await runPairScenes(c.run);
  assert.equal(c.halted(), 'CAPTCHA');
  assert.equal(c.orders.length, 2);
  for (const n of [21, 30]) assert.deepEqual([c.states.get(n)!.image, c.states.get(n)!.video], ['pending', 'pending']);
  const s = paper([clipOf(21, QUARTER)], { stopAt: 3 });
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 3);
  assert.equal(s.states.get(21)!.video, 'pending');
  assert.deepEqual(s.left(), []);
  const l = paper([clipOf(21, QUARTER)], { looks: ['stop'] });
  await runPairScenes(l.run);
  assert.equal(l.orders.length, 2);
  assert.deepEqual(l.left(), []);
});

test('with the reviews off nothing goes to Gemini', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(40, FULL)], { reviews: false });
  await runPairScenes(p.run);
  assert.equal(p.asked.length, 0);
  assert.equal(p.states.get(40)!.video, 'done');
  assert.deepEqual(p.left(), []);
});
