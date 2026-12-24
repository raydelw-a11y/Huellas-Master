// The light copy of a trailer or a gancho (server/lightVideo.ts, 12/24/2026): one at a time, with few threads, made once
// however many times it is asked for, and nothing left behind when its video is gone or its program fails.
// Run: npx tsx --test tests/lightVideo.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLightVideoMaker, FEW_THREADS, lightVideoName } from '../server/lightVideo';

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'copia ligera ñ '));

test('the names of the two copies', () => {
  assert.equal(lightVideoName('trailer_1.mp4'), 'trailer_1_ligero.mp4');
  assert.equal(lightVideoName('trailer_1.MP4', true), 'trailer_1_ligero_girado.mp4');
});

test('one at a time, once each, and nothing left of the ones that fail', async () => {
  const dir = folder();
  try {
    // a stand-in for ffmpeg: writes down when it starts and ends, and makes the file it was asked for
    const log = path.join(dir, 'log.txt');
    const fake = path.join(dir, 'ffmpeg.sh');
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nfor a; do out="$a"; done\necho "+ $*" >> "${log}"\necho x > "$out"\nsleep 0.3\necho "- $out" >> "${log}"\ncase "$out" in *malo*) exit 1;; esac\n`
    );
    fs.chmodSync(fake, 0o755);
    for (const f of ['uno.mp4', 'dos.mp4', 'malo.mp4', 'cambia.mp4']) fs.writeFileSync(path.join(dir, f), 'v');
    const ensure = createLightVideoMaker(() => fake);

    const first = ensure(dir, 'uno.mp4');
    assert.equal(ensure(dir, 'uno.mp4'), first); // asked for again while it is made: the same one
    const waiting = [ensure(dir, 'uno.mp4', true), ensure(dir, 'malo.mp4'), ensure(dir, 'cambia.mp4'), ensure(dir, 'dos.mp4')];
    fs.unlinkSync(path.join(dir, 'cambia.mp4')); // another montage takes its place while it waits for its turn
    assert.deepEqual(await Promise.all([first, ...waiting]), [true, true, false, false, true]);

    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 8); // four runs: the one that was gone never started
    lines.forEach((l, i) => assert.equal(l[0], i % 2 ? '-' : '+', 'two at the same time'));
    for (const l of lines.filter((x) => x[0] === '+')) assert.equal(l.split(`-threads ${FEW_THREADS} `).length, 3); // reading and writing
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => /_ligero|haciendo/.test(f)).sort(),
      ['dos_ligero.mp4', 'uno_ligero.mp4', 'uno_ligero_girado.mp4']
    );

    assert.equal(await ensure(dir, 'uno.mp4'), true); // there already: no new run
    assert.equal(await ensure(dir, 'no-existe.mp4'), false);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 8);
    // one that hangs is stopped, and the next one still gets its turn
    fs.writeFileSync(fake, `#!/bin/sh\nfor a; do out="$a"; done\necho x > "$out"\ncase "$out" in *lento*) exec sleep 30;; esac\n`);
    for (const f of ['lento.mp4', 'tres.mp4']) fs.writeFileSync(path.join(dir, f), 'v');
    const impatient = createLightVideoMaker(() => fake, 400);
    assert.deepEqual(await Promise.all([impatient(dir, 'lento.mp4'), impatient(dir, 'tres.mp4')]), [false, true]);
    assert.ok(!fs.readdirSync(dir).some((f) => f.includes('haciendo')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const realFfmpeg = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
test('a real copy: 720 px wide, and the turned one sideways', { skip: !fs.existsSync(realFfmpeg) }, async () => {
  const dir = folder();
  try {
    const make = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1440x2560:r=24:d=0.5', '-f', 'lavfi', '-i', 'sine=d=0.5'];
    execFileSync(realFfmpeg, [...make, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', path.join(dir, 'v.mp4')]);
    const ensure = createLightVideoMaker(() => realFfmpeg);
    assert.deepEqual(await Promise.all([ensure(dir, 'v.mp4'), ensure(dir, 'v.mp4', true)]), [true, true]);
    const sizeOf = (f: string) => {
      const said = execFileSync('/bin/sh', ['-c', `"${realFfmpeg}" -hide_banner -i "${path.join(dir, f)}" 2>&1 || true`], { encoding: 'utf8' });
      return said.match(/Video:.*?(\d{3,4}x\d{3,4})/)?.[1];
    };
    assert.equal(sizeOf('v_ligero.mp4'), '720x1280');
    assert.equal(sizeOf('v_ligero_girado.mp4'), '1280x720');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts makes both encodes of a trailer at background priority, and no copy while the trailer is being changed', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(source, /ensureHookLightVideo = createLightVideoMaker\(getBackgroundFfmpegPath\)/);
  assert.match(source, /trailerBusy = viralTrailerJobs\.get\(tid\)\?\.status === 'running'/);
  assert.match(source, /!lightOk && !trailerBusy\) void ensureHookLightVideo\(viralTrailerDirFor/);
  const cover = source.slice(source.indexOf('Every frame of the trailer but the last, then the cover'));
  assert.match(cover.slice(0, cover.indexOf('fs.renameSync(tmpOut')), /FEW_THREADS,\s+tmpOut,\s+\],\s+60 \* 60_000,[^\n]*\s+getBackgroundFfmpegPath\(\)/);
});
