// 12/22/2026: the commands the server now starts with a list of arguments (server/noShell.ts), run for real on paths
// like the ones iCloud gives the documentaries — spaces, parentheses, accents, single quotes, an ampersand — and
// compared with the old way (one line for the shell, the path between double quotes): same result.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile, execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import { ffprobeVideoFieldArgs, toLinear16RawArgs, wavToMp3Args } from '../../server/noShell';

const ICLOUD_LIKE = "Mobile Documents/com~apple~CloudDocs/0YouTube/Huellas de la Humanidad/Videos/Video 36 (El puerto) — «Año 1492» d'Época & Cía";

const ffmpegBin = ffmpegStatic && fs.existsSync(ffmpegStatic) ? ffmpegStatic : 'ffmpeg';
const has = (bin: string) => {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const runFile = (file: string, args: string[]) =>
  new Promise<{ ok: boolean; stdout: string }>((resolve) => execFile(file, args, { timeout: 60000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') })));
const runShell = (line: string) =>
  new Promise<{ ok: boolean; stdout: string }>((resolve) => exec(line, { timeout: 60000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') })));
/** The old way of writing a path into a command: between double quotes, with only the double quotes escaped. */
const q = (p: string) => `"${p.replace(/"/g, '\\"')}"`;

function makeDir() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-rutas-')));
  const dir = path.join(root, ICLOUD_LIKE, '05_Clips_Video');
  fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}

test('noShellReal.mkfifoXattrAndChflagsOnAnICloudLikePath', () => {
  const t = makeDir();
  try {
    // mkfifo: the exporter's pipes and the hook's join
    const fifo = path.join(t.dir, 'fifo_001 (tramo á).ts');
    execFileSync('mkfifo', [fifo]);
    assert.ok(fs.statSync(fifo).isFIFO());
    // …the same as the old line made
    const fifoOld = path.join(t.dir, 'fifo_002 (tramo á).ts');
    execFileSync('/bin/sh', ['-c', `mkfifo ${q(fifoOld)}`]);
    assert.ok(fs.statSync(fifoOld).isFIFO());
    assert.equal(fs.statSync(fifo).mode, fs.statSync(fifoOld).mode);

    // chflags nohidden: a saved clip, a thumbnail, the exported video are never left hidden in Finder
    const clip = path.join(t.dir, "Clip 7 (toma 2) d'época.mp4");
    fs.writeFileSync(clip, 'x');
    const flags = (f: string) => execFileSync('ls', ['-lOd', f], { encoding: 'utf8' });
    execFileSync('chflags', ['hidden', clip]);
    assert.match(flags(clip), /hidden/);
    execFileSync('chflags', ['nohidden', clip], { stdio: 'ignore' });
    assert.doesNotMatch(flags(clip), /hidden/);

    // xattr -c: the exported video carries no leftover attributes
    execFileSync('xattr', ['-w', 'com.huellas.prueba', 'valor', clip]);
    assert.match(execFileSync('xattr', [clip], { encoding: 'utf8' }), /com\.huellas\.prueba/);
    execFileSync('xattr', ['-c', clip], { stdio: 'ignore' });
    // (macOS keeps an attribute of its own, com.apple.provenance, that nothing clears: ours is gone)
    assert.doesNotMatch(execFileSync('xattr', [clip], { encoding: 'utf8' }), /com\.huellas\.prueba/);
    // …and the old line left the file the same way
    execFileSync('xattr', ['-w', 'com.huellas.prueba', 'valor', clip]);
    execFileSync('/bin/sh', ['-c', `xattr -c ${q(clip)}`], { stdio: 'ignore' });
    assert.doesNotMatch(execFileSync('xattr', [clip], { encoding: 'utf8' }), /com\.huellas\.prueba/);

    // a file that is not there fails as the old line did (the server's callers catch it)
    assert.throws(() => execFileSync('chflags', ['nohidden', path.join(t.dir, 'no existe.mp4')], { stdio: 'ignore' }));
    assert.throws(() => execFileSync('/bin/sh', ['-c', `chflags nohidden ${q(path.join(t.dir, 'no existe.mp4'))}`], { stdio: 'ignore' }));
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('noShellReal.ffmpegConversionsOnAnICloudLikePathGiveTheSameFiles', async (ctx) => {
  if (ffmpegBin === 'ffmpeg' && !has('ffmpeg')) return ctx.skip('no hay ffmpeg en esta máquina');
  const t = makeDir();
  try {
    const wav = path.join(t.dir, "tts-1797 (voz final) d'época.wav");
    // half a second of tone, made by ffmpeg itself
    execFileSync(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-ar', '24000', '-ac', '1', wav]);
    assert.ok(fs.statSync(wav).size > 10000);

    // .wav → .mp3: the new way and the old line, side by side
    const mp3New = wav.replace(/\.wav$/, '.nuevo.mp3');
    const mp3Old = wav.replace(/\.wav$/, '.viejo.mp3');
    assert.equal((await runFile(ffmpegBin, wavToMp3Args(wav, mp3New))).ok, true);
    assert.equal((await runShell(`${q(ffmpegBin)} -y -i ${q(wav)} -codec:a libmp3lame -b:a 192k ${q(mp3Old)}`)).ok, true);
    assert.ok(fs.statSync(mp3New).size > 2000);
    assert.equal(fs.statSync(mp3New).size, fs.statSync(mp3Old).size);
    assert.ok(fs.readFileSync(mp3New).equals(fs.readFileSync(mp3Old)), 'the two .mp3 differ');

    // any audio → raw 16 kHz mono, for the transcriber
    const rawNew = `${wav}.nuevo.raw`;
    const rawOld = `${wav}.viejo.raw`;
    assert.equal((await runFile(ffmpegBin, toLinear16RawArgs(wav, rawNew))).ok, true);
    assert.equal((await runShell(`${q(ffmpegBin)} -y -i ${q(wav)} -ar 16000 -ac 1 -f s16le -c:a pcm_s16le ${q(rawOld)}`)).ok, true);
    // half a second at 16000 samples of 2 bytes
    assert.equal(fs.statSync(rawNew).size, 16000);
    assert.ok(fs.readFileSync(rawNew).equals(fs.readFileSync(rawOld)), 'the two raw files differ');

    // a file that is not there: both ways say «no» and neither leaves a file behind
    const missing = path.join(t.dir, 'no existe (á).wav');
    assert.equal((await runFile(ffmpegBin, wavToMp3Args(missing, `${missing}.mp3`))).ok, false);
    assert.ok(!fs.existsSync(`${missing}.mp3`));
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('noShellReal.ffprobeOnAnICloudLikePathReadsTheSameNumbers', async (ctx) => {
  if (!has('ffprobe')) return ctx.skip('no hay ffprobe en esta máquina');
  if (ffmpegBin === 'ffmpeg' && !has('ffmpeg')) return ctx.skip('no hay ffmpeg en esta máquina');
  const t = makeDir();
  try {
    const mp4 = path.join(t.dir, "01_Gemini (plaza mayor) d'época_4K.mp4");
    // one second of test picture with sound, small
    execFileSync(ffmpegBin, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mp4,
    ]);
    // the clip's length: the new list and the old line read the same text
    const durNew = await runFile('ffprobe', ffprobeVideoFieldArgs('duration', mp4));
    const durOld = await runShell(`ffprobe -v error -select_streams v:0 -show_entries stream=duration -of default=noprint_wrappers=1:nokey=1 ${q(mp4)}`);
    assert.equal(durNew.ok, true);
    assert.equal(durNew.stdout, durOld.stdout);
    assert.ok(Math.abs(parseFloat(durNew.stdout.trim()) - 1) < 0.1, durNew.stdout);
    // its size
    const sizeNew = await runFile('ffprobe', ffprobeVideoFieldArgs('size', mp4));
    const sizeOld = await runShell(`ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x ${q(mp4)}`);
    assert.equal(sizeNew.ok, true);
    assert.equal(sizeNew.stdout, sizeOld.stdout);
    assert.match(sizeNew.stdout.trim(), /^320x180/);
    // a file that is not there: both say «no»
    const missing = path.join(t.dir, 'no existe (á).mp4');
    assert.equal((await runFile('ffprobe', ffprobeVideoFieldArgs('duration', missing))).ok, false);
    assert.equal((await runShell(`ffprobe -v error -select_streams v:0 -show_entries stream=duration -of default=noprint_wrappers=1:nokey=1 ${q(missing)}`)).ok, false);
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});
