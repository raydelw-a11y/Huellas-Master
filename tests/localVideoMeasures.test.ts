// Focused unit tests for F02 (measureCloseupSelfMotion) and F20 (measureSkyLock) local Mac video checks.
// Run: npx tsx --test tests/localVideoMeasures.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLOSEUP_SELF_MOTION_THRESHOLD_PX,
  GRAY_FRAME_FPS,
  GRAY_FRAME_HEIGHT,
  GRAY_FRAME_WIDTH,
  SKY_LOCK_CORR_THRESHOLD,
  SKY_LOCK_TEXTURE_MIN,
  inspectClipLocally,
  isObjectCloseupWithoutPeople,
  isSeaHorizonClip,
  measureCloseupSelfMotion,
  measureSkyLock,
  readGrayFrames,
  type GrayFrames,
} from '../server/clipReviewTools';

const W = GRAY_FRAME_WIDTH;
const H = GRAY_FRAME_HEIGHT;

function makeTexturedBaseFrame(): Uint8Array {
  const frame = new Uint8Array(W * H);
  // Deterministic high-contrast checkerboard/diagonal pattern so every block has crisp edges for bandShift.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const cell = ((Math.floor(x / 6) + Math.floor(y / 6)) % 2) * 140;
      const stripe = ((x + y) % 10 < 5) ? 45 : 0;
      frame[y * W + x] = Math.min(255, 25 + cell + stripe);
    }
  }
  return frame;
}

function makeShiftedFrame(base: Uint8Array, dxAt: (x: number, y: number) => number, dyAt: (x: number, y: number) => number): Uint8Array {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = Math.max(0, Math.min(W - 1, Math.round(x - dxAt(x, y))));
      const sy = Math.max(0, Math.min(H - 1, Math.round(y - dyAt(x, y))));
      out[y * W + x] = base[sy * W + sx];
    }
  }
  return out;
}

function packFrames(frames: Uint8Array[], fps = GRAY_FRAME_FPS): GrayFrames {
  return { buf: Buffer.concat(frames.map((f) => Buffer.from(f))), n: frames.length, fps };
}

test('scoping classifiers isolate object close-ups without people (F02) and exterior sea/horizon clips (F20)', () => {
  // F02 positive (including real "eye-level" + negated people phrasing from banco.json)
  assert.equal(
    isObjectCloseupWithoutPeople({
      imagePrompt: 'One single 18th-century flintlock sea pistol lying on oak planks',
      videoPrompt: 'Extreme close-up, eye-level, slow push-in toward the flintlock mechanism',
    }),
    true
  );
  assert.equal(
    isObjectCloseupWithoutPeople({
      imagePrompt:
        'Image 01: Create an image in 16-9 horizontal aspect ratio one single 18th-century flintlock sea pistol lying on its side on dark weathered ship planks, with no people present, cinematic documentary realism.',
      videoPrompt:
        'Clip 01: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing an extreme close-up, eye-level, one slow continuous push-in, with zero people present and zero human figures, the object stays solid and still.',
    }),
    true
  );
  // Real F20 / B16 prompts
  assert.equal(
    isSeaHorizonClip({
      imagePrompt:
        'a dramatic 1720 nighttime sea engagement where a larger wooden merchant sloop fires toward a coastal sloop across dark rolling Caribbean swells, empty decks viewed at distant maritime scale with zero visible people',
      videoPrompt:
        'an extreme wide shot, aerial bird\'s-eye view, crane down of a larger 18th-century merchant sloop erupting with cannon broadside across dark churning ocean swells',
    }),
    true
  );
  assert.equal(
    isSeaHorizonClip({
      imagePrompt:
        'a candlelit 1708 oak boardroom table where a 48-year-old investor chairman sits facing a 29-year-old privateer captain examining a parchment charter',
      videoPrompt:
        'a full ensemble shot, overhead top-down, slow tilt curving gently over a candlelit 1708 boardroom table',
    }),
    false
  );
  // F02 negatives: people, hands, camera turn, static B-roll, or wide scene
  assert.equal(
    isObjectCloseupWithoutPeople({
      imagePrompt: 'A captain holding a flintlock pistol',
      videoPrompt: 'Extreme close-up of the pistol',
    }),
    false
  );
  assert.equal(
    isObjectCloseupWithoutPeople({
      imagePrompt: 'A flintlock pistol on oak table',
      videoPrompt: 'Close-up of hands cocking the hammer',
    }),
    false
  );
  assert.equal(
    isObjectCloseupWithoutPeople(
      { imagePrompt: 'Flintlock pistol', videoPrompt: 'Extreme close-up slow push-in' },
      { skipCutCheck: true }
    ),
    false
  );
  assert.equal(
    isObjectCloseupWithoutPeople({
      isStaticBroll: true,
      imagePrompt: 'Flintlock pistol',
      videoPrompt: 'Extreme close-up',
    }),
    false
  );
  assert.equal(
    isObjectCloseupWithoutPeople({
      imagePrompt: 'Wide shot of harbor at dawn',
      videoPrompt: 'Slow pan across wooden piers',
    }),
    false
  );

  // F20 positive
  assert.equal(
    isSeaHorizonClip({
      imagePrompt: 'A dramatic 1720 nighttime sea engagement between two sloops on the ocean',
      videoPrompt: 'Extreme wide shot across rolling waves and dark horizon',
    }),
    true
  );
  // F20 negative: indoor oak boardroom (B16) must stay excluded
  assert.equal(
    isSeaHorizonClip({
      imagePrompt: 'A candlelit 1708 oak boardroom table with maritime maps',
      videoPrompt: 'Overhead top-down shot of a ship model on the desk',
    }),
    false
  );
  assert.equal(
    isSeaHorizonClip({
      imagePrompt: 'Interior cabin with wooden beams',
      videoPrompt: 'Medium shot in the study overlooking maps',
    }),
    false
  );
  // F20 positive when explicitly open deck even if mentioning cabin
  assert.equal(
    isSeaHorizonClip({
      imagePrompt: 'Open deck of a frigate at sea outside the officer study',
      videoPrompt: 'Wide shot of the mast and rolling waves',
    }),
    true
  );
});

test('measureCloseupSelfMotion separates rigid uniform motion from localized self-moving part', () => {
  const base = makeTexturedBaseFrame();
  // Good rigid push/pan: every block shifts uniformly (+1 px/frame right).
  const rigidFrames = Array.from({ length: 8 }, (_, i) => makeShiftedFrame(base, () => i, () => 0));
  const rigid = measureCloseupSelfMotion(packFrames(rigidFrames));
  assert.ok(rigid.maxLocalResidualPx < CLOSEUP_SELF_MOTION_THRESHOLD_PX, `rigid=${rigid.maxLocalResidualPx}`);

  // Bad self-motion: background stays fixed, one block (hammer area) jumps vertically by +5 px.
  const badFrames = [base];
  for (let i = 1; i < 8; i++) {
    const dyJump = i === 3 ? 5 : 0;
    badFrames.push(
      makeShiftedFrame(
        base,
        () => 0,
        (x, y) => (x >= 100 && x < 170 && y >= 65 && y < 120 ? dyJump : 0)
      )
    );
  }
  const bad = measureCloseupSelfMotion(packFrames(badFrames));
  assert.ok(bad.maxLocalResidualPx >= CLOSEUP_SELF_MOTION_THRESHOLD_PX, `bad=${bad.maxLocalResidualPx}`);
});

test('measureSkyLock separates locked sky+ship tilt from steady horizon + rolling ship', () => {
  const base = makeTexturedBaseFrame();

  // Bad (sky & horizon roll in exact phase with the ship)
  const lockedFrames: Uint8Array[] = [];
  for (let i = 0; i < 10; i++) {
    const tilt = Math.sin(i * 0.9) * 3;
    lockedFrames.push(makeShiftedFrame(base, () => 0, (x) => (x >= W / 2 ? tilt : -tilt) + tilt * 0.8));
  }
  const locked = measureSkyLock(packFrames(lockedFrames));
  assert.ok(locked.skyTexturedRatio >= SKY_LOCK_TEXTURE_MIN, `textured=${locked.skyTexturedRatio}`);
  assert.ok(locked.rollCorr >= SKY_LOCK_CORR_THRESHOLD, `rollCorr=${locked.rollCorr}`);
  assert.ok(locked.dyCorr >= SKY_LOCK_CORR_THRESHOLD, `dyCorr=${locked.dyCorr}`);

  // Good (sky completely level while lower ship band pitches/rolls independently)
  const steadySkyFrames: Uint8Array[] = [];
  for (let i = 0; i < 10; i++) {
    const tilt = Math.sin(i * 0.9) * 3;
    steadySkyFrames.push(makeShiftedFrame(base, () => 0, (x, y) => (y >= 70 ? (x >= W / 2 ? tilt : -tilt) + tilt * 0.8 : 0)));
  }
  const good = measureSkyLock(packFrames(steadySkyFrames));
  assert.ok(good.rollCorr < SKY_LOCK_CORR_THRESHOLD, `good rollCorr=${good.rollCorr}`);
});

test('inspectClipLocally runs F02/F20 only inside scope and fails open if readGray throws', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-local-'));
  try {
    const dummy = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(dummy, Buffer.alloc(16_000, 1));
    const okStderr = '  Duration: 00:00:08.00, start: 0.000000\n';

    const base = makeTexturedBaseFrame();
    const badCloseFrames = packFrames([
      base,
      ...Array.from({ length: 7 }, (_, idx) =>
        makeShiftedFrame(base, () => 0, (x, y) => (x >= 100 && x < 170 && y >= 65 && y < 120 && idx === 2 ? 5 : 0))
      ),
    ]);

    let grayCalls = 0;
    const f02Hit = await inspectClipLocally(
      'ffmpeg',
      dummy,
      { imagePrompt: 'Flintlock sea pistol on wood', videoPrompt: 'Extreme close-up slow push-in' },
      async () => ({ code: 0, stderr: okStderr }),
      {
        readGray: async () => {
          grayCalls++;
          return badCloseFrames;
        },
      }
    );
    assert.equal(grayCalls, 1);
    assert.equal(f02Hit.reject, true);
    assert.match(f02Hit.reason, /pieza del objeto se mueve sola/i);

    // Out-of-scope clip never triggers readGrayFrames
    grayCalls = 0;
    const wideRes = await inspectClipLocally(
      'ffmpeg',
      dummy,
      { imagePrompt: 'Interior courtyard with crowd talking', videoPrompt: 'Medium shot panning right' },
      async () => ({ code: 0, stderr: okStderr }),
      {
        readGray: async () => {
          grayCalls++;
          return badCloseFrames;
        },
      }
    );
    assert.equal(grayCalls, 0);
    assert.equal(wideRes.reject, false);

    // F20 rejection on sea clip with locked sky
    const lockedFrames = packFrames(
      Array.from({ length: 10 }, (_, i) => {
        const tilt = Math.sin(i * 0.9) * 3;
        return makeShiftedFrame(base, () => 0, (x) => (x >= W / 2 ? tilt : -tilt) + tilt * 0.8);
      })
    );
    const f20Hit = await inspectClipLocally(
      'ffmpeg',
      dummy,
      { imagePrompt: 'Two sloops fighting on the ocean at night', videoPrompt: 'Wide shot rolling waves' },
      async () => ({ code: 0, stderr: okStderr }),
      { readGray: async () => lockedFrames }
    );
    assert.equal(f20Hit.reject, true);
    assert.match(f20Hit.reason, /cielo\/horizonte se inclina pegado/i);

    // Fail open cleanly if readGray throws
    const failOpen = await inspectClipLocally(
      'ffmpeg',
      dummy,
      { imagePrompt: 'Two sloops on the sea', videoPrompt: 'Wide shot' },
      async () => ({ code: 0, stderr: okStderr }),
      {
        readGray: async () => {
          throw new Error('decode failed');
        },
      }
    );
    assert.equal(failOpen.reject, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Optional parity check against Video Auditor's local fixture files when available on this Mac.
const bancoPath = path.join(os.homedir(), 'claude/fallos-clips/banco.json');
const ffmpegBin = fs.existsSync('/opt/homebrew/bin/ffmpeg')
  ? '/opt/homebrew/bin/ffmpeg'
  : fs.existsSync('/usr/local/bin/ffmpeg')
    ? '/usr/local/bin/ffmpeg'
    : '';
const hasFixtures = Boolean(ffmpegBin && fs.existsSync(bancoPath));

test('parity against real Video Auditor clips F02, B04, F20 when available locally', { skip: !hasFixtures }, async () => {
  const banco = JSON.parse(fs.readFileSync(bancoPath, 'utf8'));
  const all = [...(banco.badCases || []), ...(banco.goodCases || [])];
  const byId = Object.fromEntries(all.map((c: any) => [c.id, c]));
  if (byId.F02?.videoPath && fs.existsSync(byId.F02.videoPath)) {
    const f02 = measureCloseupSelfMotion(await readGrayFrames(ffmpegBin, byId.F02.videoPath, GRAY_FRAME_FPS));
    assert.ok(f02.maxLocalResidualPx >= CLOSEUP_SELF_MOTION_THRESHOLD_PX, `F02=${f02.maxLocalResidualPx}`);
  }
  if (byId.B04?.videoPath && fs.existsSync(byId.B04.videoPath)) {
    const b04 = measureCloseupSelfMotion(await readGrayFrames(ffmpegBin, byId.B04.videoPath, GRAY_FRAME_FPS));
    assert.ok(b04.maxLocalResidualPx < CLOSEUP_SELF_MOTION_THRESHOLD_PX, `B04=${b04.maxLocalResidualPx}`);
  }
  if (byId.F20?.videoPath && fs.existsSync(byId.F20.videoPath)) {
    const f20 = measureSkyLock(await readGrayFrames(ffmpegBin, byId.F20.videoPath, GRAY_FRAME_FPS));
    assert.ok(f20.rollCorr >= SKY_LOCK_CORR_THRESHOLD && f20.dyCorr >= SKY_LOCK_CORR_THRESHOLD, JSON.stringify(f20));
  }
});
