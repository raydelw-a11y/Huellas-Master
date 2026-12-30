import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  GEOMETRY_FLIP_MAX_SECONDS,
  GEOMETRY_FLIP_MIN_SECONDS,
  buildGeometryFlipPrompt,
  buildGeometryFlipStripArgs,
  computeGeometryFlipTimestamps,
  createGeometryFlipStrip,
  parseGeometryFlipAnswer,
  shouldCheckGeometryFlip,
} from '../server/geometryFlipCheck';

function findFfmpeg(): string {
  for (const cand of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']) {
    try {
      execFileSync(cand, ['-version'], { stdio: 'ignore' });
      return cand;
    } catch {}
  }
  return '';
}

function readJpegDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  throw new Error('SOF marker not found in JPEG');
}

test('shouldCheckGeometryFlip triggers on camera motion (including glides) + rigid structure, cameraTurn, or force', () => {
  assert.equal(
    shouldCheckGeometryFlip('Slow camera orbit around passengers leaning on the wooden ship railing on deck'),
    true
  );
  assert.equal(shouldCheckGeometryFlip('Camera glides along the railing of the steamer'), true);
  assert.equal(
    shouldCheckGeometryFlip('La cámara gira alrededor de la pareja apoyada en la baranda de la cubierta del barco'),
    true
  );
  assert.equal(shouldCheckGeometryFlip('Static close-up of a wooden ship railing with no movement'), false);
  assert.equal(shouldCheckGeometryFlip('Slow camera pan across an open stormy sea with waves'), false);
  assert.equal(shouldCheckGeometryFlip('Anything', { cameraTurn: true }), true);
  assert.equal(shouldCheckGeometryFlip('', { force: true }), true);
  assert.equal(shouldCheckGeometryFlip(''), false);
});

test('computeGeometryFlipTimestamps matches validated START 0.3s | MID 52% | END -0.6s formula and guards bounds', () => {
  const ts = computeGeometryFlipTimestamps(8.0);
  assert.deepEqual(ts, { startSec: 0.3, midSec: 4.16, endSec: 7.4 });

  assert.equal(computeGeometryFlipTimestamps(GEOMETRY_FLIP_MIN_SECONDS - 0.1), null);
  assert.equal(computeGeometryFlipTimestamps(GEOMETRY_FLIP_MAX_SECONDS + 1), null);
  assert.equal(computeGeometryFlipTimestamps(NaN), null);
  assert.ok(computeGeometryFlipTimestamps(GEOMETRY_FLIP_MIN_SECONDS) !== null);
});

test('buildGeometryFlipStripArgs uses safe mov input protocol whitelist and 3-panel hstack', () => {
  const built = buildGeometryFlipStripArgs('/tmp/in.mp4', '/tmp/out.jpg', 8.0);
  assert.ok(built);
  assert.ok(built.args.includes('-protocol_whitelist'));
  assert.ok(built.args.includes('file'));
  assert.ok(built.args.includes('mov'));
  assert.ok(built.args.some((a) => a.includes('hstack=inputs=3')));
  assert.deepEqual(built.timestamps, { startSec: 0.3, midSec: 4.16, endSec: 7.4 });
});

test('buildGeometryFlipPrompt embeds timestamps and exact output contract', () => {
  const prompt = buildGeometryFlipPrompt({
    clipLabel: 'C4_packet_ship_v3.mp4',
    timestamps: { startSec: 0.3, midSec: 4.16, endSec: 7.4 },
  });
  assert.match(prompt, /C4_packet_ship_v3\.mp4/);
  assert.match(prompt, /0\.3 s/);
  assert.match(prompt, /4\.2 s/);
  assert.match(prompt, /7\.4 s/);
  assert.match(prompt, /TOPOLOGIA: OK \| AVISO \| FALLO/);
  assert.match(prompt, /DETALLE:/);
});

test('parseGeometryFlipAnswer parses FALLO, AVISO, OK, markdown variants, and unknown safely in warn-only mode', () => {
  const failRes = parseGeometryFlipAnswer(
    'Análisis...\n**TOPOLOGIA:** FALLO\n**DETALLE:** En panel 1 agua izquierda y cubierta derecha; en panel 3 se invierten.'
  );
  assert.equal(failRes.ok, true);
  assert.equal(failRes.mode, 'warn-only');
  assert.equal(failRes.blocked, false);
  assert.equal(failRes.flagged, true);
  assert.equal(failRes.verdict, 'fallo');
  assert.equal(failRes.warnings.length, 1);
  assert.match(failRes.warnings[0], /AVISO \(topología 3D\)/);

  const warnRes = parseGeometryFlipAnswer('TOPOLOGÍA: AVISO\nDETALLE: Ángulo ambiguo en la baranda.');
  assert.equal(warnRes.flagged, true);
  assert.equal(warnRes.verdict, 'aviso');
  assert.equal(warnRes.warnings.length, 1);

  const okRes = parseGeometryFlipAnswer('TOPOLOGIA: PASS\nDETALLE: sin inversión topológica');
  assert.equal(okRes.flagged, false);
  assert.equal(okRes.verdict, 'ok');
  assert.equal(okRes.warnings.length, 0);

  const unkRes = parseGeometryFlipAnswer('Respuesta libre sin formato.');
  assert.equal(unkRes.ok, false);
  assert.equal(unkRes.flagged, false);
  assert.equal(unkRes.verdict, 'unknown');
  assert.equal(unkRes.warnings.length, 1);
  assert.match(unkRes.warnings[0], /geometría sin comprobar/);

  // Skeptic R1 #5 & R2 #3: literal template echo or contradictory verdicts stay unknown with explicit unchecked notice
  const templateEcho = parseGeometryFlipAnswer('TOPOLOGIA: OK | AVISO | FALLO\nDETALLE: plantilla');
  assert.equal(templateEcho.ok, false);
  assert.equal(templateEcho.verdict, 'unknown');
  assert.equal(templateEcho.flagged, false);
  assert.match(templateEcho.warnings[0], /geometría sin comprobar/);

  const contradictory = parseGeometryFlipAnswer('TOPOLOGIA: OK\nTOPOLOGIA: FALLO\nDETALLE: contradictorio');
  assert.equal(contradictory.ok, false);
  assert.equal(contradictory.verdict, 'unknown');
  assert.equal(contradictory.flagged, false);
  assert.match(contradictory.warnings[0], /geometría sin comprobar/);
});

test('createGeometryFlipStrip builds real 1080x640 (vertical) and 1920x360 (horizontal) strips and fails cleanly on missing input', async () => {
  const ffmpeg = findFfmpeg();
  const miss = await createGeometryFlipStrip(ffmpeg || 'ffmpeg', '/tmp/does-not-exist-geoflip.mp4', '/tmp/out.jpg', 8);
  assert.equal(miss.ok, false);
  assert.equal(miss.skipped, true);
  assert.equal(miss.reason, 'missing_video');

  if (!ffmpeg) return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-geoflip-test-'));
  try {
    const vertMp4 = path.join(tmpDir, 'vert.mp4');
    const vertJpg = path.join(tmpDir, 'vert_strip.jpg');
    execFileSync(ffmpeg, [
      '-hide_banner', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=15:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vertMp4,
    ], { stdio: 'ignore' });
    const vRes = await createGeometryFlipStrip(ffmpeg, vertMp4, vertJpg, 3.0);
    assert.equal(vRes.ok, true);
    assert.ok(vRes.stripPath && fs.existsSync(vRes.stripPath));
    assert.ok(fs.statSync(vRes.stripPath).size >= 2048);
    assert.deepEqual(readJpegDimensions(vRes.stripPath), { width: 1080, height: 640 });

    const horizMp4 = path.join(tmpDir, 'horiz.mp4');
    const horizJpg = path.join(tmpDir, 'horiz_strip.jpg');
    execFileSync(ffmpeg, [
      '-hide_banner', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', horizMp4,
    ], { stdio: 'ignore' });
    const hRes = await createGeometryFlipStrip(ffmpeg, horizMp4, horizJpg, 3.0);
    assert.equal(hRes.ok, true);
    assert.ok(hRes.stripPath && fs.existsSync(hRes.stripPath));
    assert.ok(fs.statSync(hRes.stripPath).size >= 2048);
    assert.deepEqual(readJpegDimensions(hRes.stripPath), { width: 1920, height: 360 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server/geminiProduction.ts preserves strict peekDoc( count invariant (=== 4)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server', 'geminiProduction.ts'), 'utf8');
  const matches = src.match(/\bpeekDoc\(/g) || [];
  assert.equal(matches.length, 4, `Expected exactly 4 peekDoc( occurrences, got ${matches.length}`);
});
