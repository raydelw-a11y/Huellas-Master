// The master of a viral clip with few threads and two segments at a time, and its final composition with few threads
// (server/viralThreads.ts, 12/25/2026): the same pictures, and nothing else of the exporter changes.
// Run: npx tsx --test tests/viralThreads.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VIRAL_MASTER_FILTER_THREADS, VIRAL_MASTER_SEGMENTS_AT_ONCE, viralFewThreads } from '../server/viralThreads';

const server = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');

test('two threads for each input and for the filters; the rest of the order as it was', () => {
  const order = [
    '-y', '-hwaccel', 'videotoolbox', '-ss', '1.000', '-to', '7.960', '-i', 'clip.mp4', '-i', 'logo.png', '-filter_complex', '[0:v]…[vout]',
    '-map', '[vout]', '-map', '[aout]', '-r', '30', '-c:v', 'h264_videotoolbox', '-b:v', '35M', '-c:a', 'aac', '-f', 'mpegts', 'seg_001.ts',
  ];
  const before = [...order];
  const few = viralFewThreads(order);
  assert.deepEqual(order, before);
  assert.equal(
    few.join(' '),
    `-filter_complex_threads 2 ${before.join(' ')}`.replace('-i clip.mp4', '-threads 2 -i clip.mp4').replace('-i logo.png', '-threads 2 -i logo.png')
  );
  // a segment of the master: its filters may have more
  assert.deepEqual(viralFewThreads(order, 4), ['-filter_complex_threads', '4', ...few.slice(2)]);
});

test('only the master of a viral clip: the other exports keep their orders and their four at once', () => {
  assert.match(server, /const segArgs = isBackgroundMaster \? viralFewThreads\(args, VIRAL_MASTER_FILTER_THREADS\) : args;/);
  const rule = server.match(/const workerConcurrency = (Math\.min\([\s\S]*?\n    \));/);
  assert.ok(rule);
  const atOnce = new Function('is8K', 'laneCpuOnly', 'isBackgroundMaster', 'totalSegTasks', 'VIRAL_MASTER_SEGMENTS_AT_ONCE', `return ${rule[1]};`);
  const of = (is8K: boolean, besideAnExport: boolean, viral: boolean, segments = 20) => atOnce(is8K, besideAnExport, viral, segments, VIRAL_MASTER_SEGMENTS_AT_ONCE);
  assert.equal(of(false, false, false), 4); // a documentary, solo audio, the light copy for the review
  assert.equal(of(true, false, false), 2); // in 8K
  assert.equal(of(false, false, true), 2); // the master of a viral clip
  assert.equal(of(false, true, true), 1); // …beside an export of the user
  assert.equal(of(false, false, false, 1), 1);
});

test('its final composition: the inputs, the filters, the encoder and the frame of the cover', () => {
  const start = server.indexOf('async function renderViralClipMp4Internal(');
  const body = server.slice(start, server.indexOf('const VIRAL_SEPARATE_THUMB_8K', start));
  assert.ok(start > 0 && body.length > 20000);
  assert.match(body, /const proc = spawn\(ffmpegBin, viralFewThreads\(args\)\);/);
  assert.match(body, /'-threads',\s+String\(VIRAL_ENCODER_THREADS\),\s+'-c:v',\s+'libx264',/);
  assert.match(body, /execFile\(ffmpegBin, viralFewThreads\(coverArgs\), /);
  // and nowhere else: the master's segments, the clip and its cover
  assert.equal(server.split('viralFewThreads(').length, 4);
});

const ffmpeg = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
test('the same pictures and the same sound come out', { skip: !fs.existsSync(ffmpeg) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocos hilos '));
  try {
    const clip = path.join(dir, 'clip.mp4');
    const logo = path.join(dir, 'logo.png');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=960x540:r=24:d=2', '-f', 'lavfi', '-i', 'sine=d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip]);
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red@0.5:s=60x40,format=rgba', '-frames:v', '1', logo]);
    // as the exporter writes them: a scene slowed down, cut to 9:16 with a moving window, and the logo on top
    const picture =
      "[0:v]setpts=1.08*(PTS-STARTPTS),scale=360:640:force_original_aspect_ratio=increase:flags=lanczos,framerate=fps=30:interp_start=0:interp_end=255:scene=8.2,crop=360:640:'max(0,min(iw-ow,(iw-ow)*(0.2+0.5*min(1,t/2))))':0,format=yuv420p[vb0];[vb0][1:v]overlay=20:20:format=auto[vb_1];[vb_1]format=yuv420p[vout]";
    const order = ['-v', 'error', '-y', '-i', clip, '-i', logo, '-filter_complex', `${picture};[0:a]volume=0.5[aout]`, '-map', '[vout]', '-map', '[aout]', '-r', '30', '-c:v', 'rawvideo', '-c:a', 'pcm_s16le', '-f', 'framemd5'];
    const seen = [order, viralFewThreads(order), viralFewThreads(order, VIRAL_MASTER_FILTER_THREADS)].map((args, i) => {
      const out = path.join(dir, `${i}.md5`);
      execFileSync(ffmpeg, [...args, out]);
      return fs.readFileSync(out, 'utf8').split('\n').filter((l) => /^\d+,/.test(l));
    });
    assert.ok(seen[0].filter((l) => l.startsWith('0,')).length > 60);
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[2], seen[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
