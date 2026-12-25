// The second look at a camera turn (12/25/2026): its question, the file that corrects it without a restart and the enlarged
// pieces, cut by the real ffmpeg from a clip made here. Nothing here touches the network, Chrome or a documentary.
// Run: npx tsx --test tests/closeLook.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { CLOSE_LOOK_FILE, CLOSE_LOOK_QUESTION, closeLookLines, closeLookQuestion, enlargedPieces, farQuestion } from '../server/closeLook';
import { closeLookPrompt } from '../server/turnScenes';

const ffmpeg = String(ffmpegStatic);
const run = (bin: string, args: string[], timeoutMs = 30000) =>
  new Promise<{ code: number; stderr: string }>((resolve) =>
    execFile(bin, args, { timeout: timeoutMs }, (err: any, _out, stderr) => resolve({ code: err ? Number(err.code) || 1 : 0, stderr: String(stderr || '') }))
  );
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lupa-'));

test('what is asked: every far thing of its time and, only of who walks, the steps', () => {
  const walks = closeLookPrompt({ farAt: [0.6, 2.9, 5.1, 7.6], feet: 2, year: 1720 });
  assert.match(walks, /1 a 8 = lo que hay lejos[^;]*en los segundos 0\.6, 2\.9, 5\.1 y 7\.6, dos imágenes por momento[^;]*; 9 a 10 = los pies de quien camina en todo el clip/);
  assert.match(walks, /«FONDO:»[^\n]*no existía hacia el año 1720: un velero o una lancha de casco blanco/);
  assert.match(walks, /\nEscribe otra sola línea que empiece por «PIES:»/);
  assert.match(walks, /RESUMEN: [^\n]*\nVEREDICTO: [^\n]*\nCAUSA: imagen si lo que falla está en el fondo desde el primer momento[^\n]*$/);
  const spot = closeLookPrompt({ farAt: [1], feet: 0, year: 0 });
  assert.match(spot, /1 a 2 = lo que hay lejos[^;]*en el segundo 1\.0/);
  assert.match(spot, /no existía en la época de la escena\. Di qué es/);
  assert.doesNotMatch(spot, /PIES|los pies/);
  // in the time of the motorboats none of that is wrong by itself
  assert.match(closeLookPrompt({ farAt: [1], feet: 1, year: 1950 }), /; 3 = los pies[\s\S]*no existía hacia el año 1950\. Di qué es/);
  for (const t of [walks, spot]) assert.doesNotMatch(t, /[{}]|\[PIES\]/);
  assert.match(farQuestion(1720, 'cada ampliación'), /^Escribe una sola línea que empiece por «FONDO:» con TODO lo que se ve lejos en cada ampliación/);
});

test('its question is read again from its file each time, and the one of the program is asked when that file is no good', () => {
  const dir = folder();
  const file = path.join(dir, CLOSE_LOOK_FILE);
  assert.equal(closeLookQuestion(dir), CLOSE_LOOK_QUESTION);
  fs.writeFileSync(file, 'Mira esto: {ADJUNTOS}.\r\nUna línea que empiece por «FONDO:» {EPOCA}{EJEMPLOS}.\r\n[PIES] Los pies.\r\n');
  const question = closeLookQuestion(dir);
  assert.equal(closeLookLines({ farAt: [2], feet: 0, year: 1950, question }).split('\n')[1], 'Una línea que empiece por «FONDO:» hacia el año 1950.');
  assert.match(closeLookLines({ farAt: [2], feet: 1, year: 0, question }), /\nLos pies\.$/);
  assert.equal(farQuestion(0, 'cada una', question), 'Una línea que empiece por «FONDO:» en la época de la escena.');
  for (const bad of ['', 'sin lo que hace falta', `{ADJUNTOS} «FONDO:» ${'x'.repeat(9000)}`]) {
    fs.writeFileSync(file, bad);
    assert.equal(closeLookQuestion(dir), CLOSE_LOOK_QUESTION, bad.slice(0, 30));
  }
  fs.rmSync(dir, { recursive: true });
});

test('the pieces: both halves of four moments, the steps of the whole clip, and nothing when it cannot be read', async () => {
  const dir = folder();
  const clip = path.join(dir, 'clip.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip]);
  const size = (f: string) => {
    const m = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', f]).toString().match(/\d+(?=\n|$)/g)!;
    return m.slice(-2).map(Number);
  };
  const out = path.join(dir, 'trozos');
  const walks = await enlargedPieces(ffmpeg, clip, out, 'a', { seconds: 6, feet: true }, run);
  assert.deepEqual(walks.far.map((f) => [f.t.toFixed(2), path.basename(f.file)]), [
    ['0.48', 'a_lejos0_izq.jpg'], ['0.48', 'a_lejos0_der.jpg'], ['2.16', 'a_lejos1_izq.jpg'], ['2.16', 'a_lejos1_der.jpg'],
    ['3.84', 'a_lejos2_izq.jpg'], ['3.84', 'a_lejos2_der.jpg'], ['5.70', 'a_lejos3_izq.jpg'], ['5.70', 'a_lejos3_der.jpg'],
  ]);
  // half of the width, enlarged; and 72 steps at twelve a second, in two files
  assert.deepEqual(size(walks.far[0].file), [1440, 972]);
  assert.deepEqual(walks.feet.map((f) => path.basename(f)), ['a_pies1.jpg', 'a_pies2.jpg']);
  assert.ok(size(walks.feet[0])[0] > 2500);
  // a picture: its two halves in one file
  const picture = await enlargedPieces(ffmpeg, walks.far[0].file, out, 'd', {}, run);
  assert.deepEqual([picture.far.map((f) => path.basename(f.file)), picture.feet], [['d_lejos.jpg'], []]);
  // who stays in the spot has no steps; a moment beyond the end is left out with both its halves; and a file that is no
  // video gives nothing
  const spot = await enlargedPieces(ffmpeg, clip, out, 'e', { seconds: 7.5 }, run);
  assert.deepEqual([spot.far.length, spot.feet], [6, []]);
  const broken = path.join(dir, 'roto.mp4');
  fs.writeFileSync(broken, 'no es un video');
  assert.deepEqual(await enlargedPieces(ffmpeg, broken, out, 'f', { seconds: 6, feet: true }, run), { far: [], feet: [] });
  assert.deepEqual(fs.readdirSync(out).filter((f) => f.startsWith('f_')), []);
  fs.rmSync(dir, { recursive: true });
});
