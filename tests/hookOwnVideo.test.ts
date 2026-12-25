// A gancho made outside the app (its own finished video), and that a usual gancho comes out exactly as before.
// Run: npx tsx --test tests/hookOwnVideo.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookCaptions, hookDurationSec, hookPieceMaxSec, isHookOwnClip, normalizeHookBlock } from '../src/utils/hookBlock';
import { buildHookFfmpeg } from '../server/hookBlock';
import { isHookOwnVideoFile, listHookOwnVideos } from '../server/hookOwnVideo';
// @ts-ignore (a plain script)
import { cutVoice, planOwnHook, wavOf } from '../scripts/gancho-propio.mjs';

const USUAL = {
  updatedAt: 1,
  video: [
    { id: 'v1', type: 'black', durSec: 1.5, act: 1 },
    { id: 'v2', type: 'clip', clip: 12, fromSec: 0.4, durSec: 4.2, speed: 1, volume: 0.5, fadeInSec: 0.6, act: 1 },
    { id: 'v3', type: 'clip', clip: 387, fromSec: 1, durSec: 33, speed: 0.8, volume: 0, mixInSec: 0.35, act: 2 },
    { id: 'v4', type: 'clip', clip: 9000, durSec: 25, act: 3 },
    { id: 'v5', type: 'clip', clip: 5, fromSec: 0, durSec: 3, volume: 0.2, fadeOutSec: 2.5, act: 3 },
  ],
  audio: [
    { id: 'a1', kind: 'voice', startSec: 2, volume: 1, text: 'In seventeen fifteen, eleven ships left Havana.', voiceKey: 'k1', durSec: 3.1 },
    { id: 'a2', kind: 'sfx', sfx: 'riser', startSec: 8, volume: 0.7 },
    { id: 'a3', kind: 'music', startSec: 0, volume: 1, durSec: 40, fadeInSec: 2, fadeOutSec: 3 },
  ],
  words: [{ id: 'w1', text: '1715', startSec: 3, durSec: 2, place: 'corner' }],
};
const sha = (x: unknown) => crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex').slice(0, 16);
const graphOf = (hook: any, audioOnly: boolean, file = (c: number) => `/x/clip_${c}.mp4`) => {
  const g = buildHookFfmpeg(
    { hook, sourceOf: (c: number) => ({ file: file(c), hasAudio: c % 2 === 0, focusX: 0.5, focusY: 0.5 }), voiceFile: 'v.wav', musicFile: 'm.wav', sfxFile: 's.wav', musicGain: 0.62, sfxGain: 0.9, outW: 1920, outH: 1080, fps: 30, mixGainDb: 0 } as any,
    audioOnly
  );
  return [g.args, g.graph];
};

test('a usual gancho is read and mounted exactly as before videos of its own existed', () => {
  const hook = normalizeHookBlock(USUAL);
  // (fingerprints taken with the code of 3281f2dce, before this change)
  assert.equal(sha(hook), 'e79729158d24a8a7');
  assert.equal(sha(graphOf(hook, false)), '475032644ccefc26');
  assert.equal(sha(graphOf(hook, true)), '1c1421a0e1ff14db');
  // a scene of the documentary still lasts 20 s at most, also the highest number below the own ones
  assert.equal(hook.video[2].durSec, 20);
  assert.equal(hook.video[3].durSec, 20);
});

test('a video of its own can last the whole gancho, never more than a gancho can', () => {
  const hook = normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, fromSec: 0, durSec: 49.4, volume: 1 }], audio: [] });
  assert.equal(hookDurationSec(hook), 49.4);
  assert.equal(normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, durSec: 200 }] }).video[0].durSec, 75);
  assert.equal(hookPieceMaxSec({ type: 'black', clip: 9001 }), 20);
  assert.deepEqual([9000, 9001, 99999, 100000, undefined].map(isHookOwnClip), [false, true, true, false, false]);
  const [args] = graphOf(hook, false, (c) => `/g/propio_${c}.mp4`) as [string[], string];
  assert.ok(args.includes('/g/propio_9001.mp4'));
});

test('only the finished files of the folder are videos of its own', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gancho-'));
  try {
    assert.deepEqual(listHookOwnVideos(path.join(dir, 'no-existe')), []);
    for (const n of ['propio_9002.mp4', 'propio_9001.mp4', 'propio_9003.mp4.copiando', 'propio_0012.mp4', 'gancho_123.mp4']) fs.writeFileSync(path.join(dir, n), Buffer.alloc(2000));
    fs.writeFileSync(path.join(dir, 'propio_9004.mp4'), 'corto');
    assert.deepEqual(listHookOwnVideos(dir).map((v) => v.clip), [9001, 9002]);
    assert.ok(isHookOwnVideoFile('/a/b/propio_9001.mp4'));
    assert.ok(!isHookOwnVideoFile('/a/b/Clip_9001.mp4'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the order of a gancho made outside: its lines, its checks and what the page writes on screen', () => {
  const order = { video: 'm.mp4', voz: 'v.wav', vozEmpiezaEn: 0.8, sonidoDelVideo: 1, subtitulosEnElVideo: true, frases: [{ desde: 0, hasta: 3.2, texto: ' There is a page  in Jamaica. ' }, { desde: 3.6, hasta: 4.4, texto: 'It isn’t there.' }] };
  const plan = planOwnHook(order, 49.4);
  assert.deepEqual(plan.bad, []);
  const hook = normalizeHookBlock(plan.hook(['propia_01_a', 'propia_02_b']));
  assert.equal(hookDurationSec(hook), 49.4);
  const lines = hook.audio.filter((p) => p.kind === 'voice');
  assert.deepEqual(lines.map((p) => [p.startSec, p.durSec, p.text, p.voiceKey]), [[0.8, 3.2, 'There is a page in Jamaica.', 'propia_01_a'], [4.4, 0.8, 'It isn’t there.', 'propia_02_b']]);
  assert.equal(hookCaptions(hook).length, 0);
  assert.equal(hookCaptions({ ...hook, captionsOff: false }).length, 2);
  assert.match(planOwnHook({ ...order, frases: [{ desde: 48, hasta: 50, texto: 'x' }] }, 49.4).bad.join(), /acaba después del video/);
  assert.match(planOwnHook({ ...order, frases: [{ desde: 0, hasta: 3, texto: 'x' }, { desde: 2, hasta: 4, texto: 'y' }] }, 49.4).bad.join(), /se pisan/);
  assert.match(planOwnHook(order, 90).bad.join(), /no puede pasar de 75/);
  // lines that follow each other put the take back together, sample by sample
  const take = Buffer.from(Array.from({ length: 48 * 1000 }, (_, i) => (i * 7) % 251));
  assert.deepEqual(Buffer.concat([cutVoice(take, 0, 0.333), cutVoice(take, 0.333, 0.7), cutVoice(take, 0.7, 5)]), take);
  const wav = wavOf(Buffer.alloc(480));
  assert.deepEqual([wav.length, wav.toString('ascii', 0, 4), wav.toString('ascii', 36, 40), wav.readUInt32LE(24)], [524, 'RIFF', 'data', 24000]);
});
