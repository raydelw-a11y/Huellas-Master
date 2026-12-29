// Tests for hook music silence ducking, natural-end placement, 2-version Suno capture,
// and always-visible prompt without the old "one massive final hit" fallback.
// Run: /usr/sbin/taskpolicy -b npx tsx --test tests/hookMusicSilence.test.ts
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import ffmpegStatic from 'ffmpeg-static';

registerHooks({
  load: (url, context, next) =>
    url.endsWith('.png') ? { format: 'module', source: 'export default ""', shortCircuit: true } : next(url, context),
});

const listeners: Array<(ev: any) => void> = [];
const orders: any[] = [];
(globalThis as any).window = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (t: any) => clearTimeout(t),
  addEventListener: (_type: string, fn: (ev: any) => void) => void listeners.push(fn),
  removeEventListener: (_type: string, fn: (ev: any) => void) => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  },
  postMessage: (data: any) => void orders.push(data),
};

const { normalizeHookBlock, suggestHookMusicSilences } = await import('../src/utils/hookBlock');
const { requestSongVersions } = await import('../src/utils/musicEngine');
const {
  applyHookMusicSilences,
  buildHookSoundStems,
  detectSongNaturalEndSec,
  measureHookSilenceDropDb,
  patchHookMusicStartIfCurrent,
  pickHookSongStartSec,
  saveHookSongPairAtomic,
  selectHookSongVersionAtomic,
} = await import('../server/hookBlock');

const FFMPEG_BIN = String(ffmpegStatic || 'ffmpeg');
const SUNO_DIR = path.join(os.homedir(), 'claude/despachador/copias/gancho/mural-prueba/musica-oscura/suno-1228');
const ORIG_MP3 = path.join(SUNO_DIR, 'Suno_1_original.mp3');
const SILENCED_M4A = path.join(SUNO_DIR, 'Suno_1_con_silencio.m4a');
const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-hook-silence-'));
after(() => fs.rmSync(TMP_BASE, { recursive: true, force: true }));

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function decodeStereo48k(file: string, fromSec = 0, durSec = 0): Float32Array {
  const args = ['-v', 'error'];
  if (fromSec > 0) args.push('-ss', fromSec.toFixed(3));
  if (durSec > 0) args.push('-t', durSec.toFixed(3));
  args.push('-i', file, '-ac', '2', '-ar', '48000', '-f', 'f32le', 'pipe:1');
  const buf = execFileSync(FFMPEG_BIN, args, { maxBuffer: 80 * 1024 * 1024 });
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function decodeMono11k(file: string): Float32Array {
  const buf = execFileSync(FFMPEG_BIN, ['-v', 'error', '-i', file, '-ac', '1', '-ar', '11025', '-f', 'f32le', 'pipe:1'], {
    maxBuffer: 40 * 1024 * 1024,
  });
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function readWavStereo(file: string): [Float32Array, Float32Array] {
  const data = fs.readFileSync(file);
  const n = Math.floor((data.length - 44) / 4);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = data.readInt16LE(44 + i * 4) / 32767;
    right[i] = data.readInt16LE(46 + i * 4) / 32767;
  }
  return [left, right];
}

function rmsDb(pair: [Float32Array, Float32Array], sr: number, fromSec: number, toSec: number): number {
  const a = Math.max(0, Math.floor(fromSec * sr));
  const b = Math.min(pair[0].length, Math.ceil(toSec * sr));
  let sum = 0;
  for (let i = a; i < b; i++) {
    const m = 0.5 * (pair[0][i] + pair[1][i]);
    sum += m * m;
  }
  return 20 * Math.log10(Math.max(1e-9, Math.sqrt(sum / Math.max(1, b - a))));
}

function writeVoiceWav(file: string, durSec = 2): void {
  const sr = 24000;
  const n = Math.round(durSec * sr);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const s = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.25;
    pcm.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write('WAVEfmt ', 8);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([hdr, pcm]));
}

function makeBaseHook(musicFromSec = 0, musicSilences: any[] = []) {
  return normalizeHookBlock({
    version: 1,
    video: [
      { id: 'v1', type: 'clip', clip: 1, durSec: 20, act: 1 },
      { id: 'v2', type: 'clip', clip: 1, durSec: 20, act: 2 },
      { id: 'v3', type: 'clip', clip: 1, durSec: 12, act: 3 },
    ],
    audio: [
      { id: 'a_v1', kind: 'voice', startSec: 18, durSec: 5.5, volume: 1, voiceKey: 'vk1', text: 'Where is her name?' },
      { id: 'a_v2', kind: 'voice', startSec: 33, durSec: 4, volume: 1, voiceKey: 'vk2', text: 'Look closely.' },
      { id: 'a_sfx', kind: 'sfx', sfx: 'boom', startSec: 27, volume: 0.7 },
      { id: 'a_m', kind: 'music', startSec: 0, durSec: 52, fromSec: musicFromSec, volume: 0.85, fadeInSec: 1.5, fadeOutSec: 2 },
    ],
    words: [],
    musicSilences,
  });
}

test('Suno_1_original.mp3 copy: 0:25-0:31 silence drops ~20 dB smoothly without modifying original, voice or sfx', async (t) => {
  if (!fs.existsSync(ORIG_MP3)) {
    t.skip('No se encontró Suno_1_original.mp3 de prueba.');
    return;
  }
  const songCopy = path.join(TMP_BASE, 'Suno_1_copy.mp3');
  fs.copyFileSync(ORIG_MP3, songCopy);
  const origHash = sha256(songCopy);
  const voiceFile = path.join(TMP_BASE, 'vk1.wav');
  writeVoiceWav(voiceFile, 3);
  const voiceMap = (k: string) => (k ? voiceFile : '');

  const dirBase = path.join(TMP_BASE, 'run_zero');
  const dirOne = path.join(TMP_BASE, 'run_one');
  const baseStems = await buildHookSoundStems({
    hook: makeBaseHook(0, []),
    workDir: dirBase,
    voiceFileOf: voiceMap,
    decodeSong: async (from, dur) => decodeStereo48k(songCopy, from, dur),
  });
  const silencedStems = await buildHookSoundStems({
    hook: makeBaseHook(0, [{ id: 's1', fromSec: 25, toSec: 31, fadeSec: 1.8, dropDb: 20 }]),
    workDir: dirOne,
    voiceFileOf: voiceMap,
    decodeSong: async (from, dur) => decodeStereo48k(songCopy, from, dur),
  });

  // Original song file, voice stem and effects stem are byte-identical
  assert.equal(sha256(songCopy), origHash);
  assert.deepEqual(fs.readFileSync(baseStems.voiceFile), fs.readFileSync(silencedStems.voiceFile));
  assert.deepEqual(fs.readFileSync(baseStems.sfxFile), fs.readFileSync(silencedStems.sfxFile));

  assert.equal(silencedStems.silenceReport.length, 1);
  assert.equal(silencedStems.silenceReport[0].applied, true);
  assert.equal(silencedStems.silenceReport[0].alreadyQuiet, false);

  const mBase = readWavStereo(baseStems.musicFile);
  const mSil = readWavStereo(silencedStems.musicFile);
  const beforeDb = rmsDb(mBase, 48000, 27, 29);
  const afterDb = rmsDb(mSil, 48000, 27, 29);
  const dropDb = beforeDb - afterDb;
  assert.ok(dropDb >= 18 && dropDb <= 22, `Expected ~20 dB drop at 27-29 s, got ${dropDb.toFixed(1)} dB`);

  // Smooth entry edge: halfway through 1.8 s fade (~25.9 s) should be partial, not abrupt 0 or 20 dB
  const midDrop = rmsDb(mBase, 48000, 25.6, 26.2) - rmsDb(mSil, 48000, 25.6, 26.2);
  assert.ok(midDrop > 2 && midDrop < 16, `Expected smooth fade midpoint drop, got ${midDrop.toFixed(1)} dB`);

  // Outside the silence window (20-24 s and 34-38 s) the music stem is unchanged
  assert.ok(Math.abs(rmsDb(mBase, 48000, 20, 24) - rmsDb(mSil, 48000, 20, 24)) < 0.05);
  assert.ok(Math.abs(rmsDb(mBase, 48000, 34, 38) - rmsDb(mSil, 48000, 34, 38)) < 0.05);
});

test('0 silences leaves music untouched; 2 silences duck both windows; song offset keeps silence pinned to hook clock', async (t) => {
  if (!fs.existsSync(ORIG_MP3)) {
    t.skip('No se encontró Suno_1_original.mp3 de prueba.');
    return;
  }
  const songCopy = path.join(TMP_BASE, 'Suno_1_multi.mp3');
  fs.copyFileSync(ORIG_MP3, songCopy);
  const voiceFile = path.join(TMP_BASE, 'vk1.wav');
  if (!fs.existsSync(voiceFile)) writeVoiceWav(voiceFile, 2);

  // 2 silences on the hook clock even when music starts at fromSec = 7
  const noSil = await buildHookSoundStems({
    hook: makeBaseHook(7, []),
    workDir: path.join(TMP_BASE, 'run_off_0'),
    voiceFileOf: () => voiceFile,
    decodeSong: async (from, dur) => decodeStereo48k(songCopy, from, dur),
  });
  const twoSil = await buildHookSoundStems({
    hook: makeBaseHook(7, [
      { id: 's1', fromSec: 12, toSec: 18, fadeSec: 1.6, dropDb: 20 },
      { id: 's2', fromSec: 25, toSec: 31, fadeSec: 2.0, dropDb: 20 },
    ]),
    workDir: path.join(TMP_BASE, 'run_off_2'),
    voiceFileOf: () => voiceFile,
    decodeSong: async (from, dur) => decodeStereo48k(songCopy, from, dur),
  });

  assert.equal(noSil.silenceReport.length, 0);
  assert.equal(twoSil.silenceReport.length, 2);
  const m0 = readWavStereo(noSil.musicFile);
  const m2 = readWavStereo(twoSil.musicFile);
  assert.ok(rmsDb(m0, 48000, 14, 16) - rmsDb(m2, 48000, 14, 16) >= 18);
  assert.ok(rmsDb(m0, 48000, 27, 29) - rmsDb(m2, 48000, 27, 29) >= 18);
});

test('a song that already has a quiet break is NOT altered', (t) => {
  if (!fs.existsSync(SILENCED_M4A)) {
    t.skip('No se encontró Suno_1_con_silencio.m4a de prueba.');
    return;
  }
  const interleaved = decodeStereo48k(SILENCED_M4A);
  const frames = interleaved.length >> 1;
  const origL = new Float32Array(frames);
  const origR = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    origL[i] = interleaved[2 * i];
    origR[i] = interleaved[2 * i + 1];
  }
  const testL = Float32Array.from(origL);
  const testR = Float32Array.from(origR);
  // In Suno_1_con_silencio.m4a, 33-39 s is already ~20 dB quieter than 29-32 s and 40-44 s
  const report = applyHookMusicSilences([testL, testR], 48000, [
    { id: 'already', fromSec: 33, toSec: 39.5, fadeSec: 1.8, dropDb: 20 },
  ]);
  assert.equal(report.length, 1);
  assert.equal(report[0].alreadyQuiet, true);
  assert.equal(report[0].applied, false);
  assert.deepEqual(testL, origL);
  assert.deepEqual(testR, origR);
});

test('natural ending placement aligns song end to hook end instead of 70% climax', (t) => {
  if (!fs.existsSync(ORIG_MP3)) {
    t.skip('No se encontró Suno_1_original.mp3 de prueba.');
    return;
  }
  const mono = decodeMono11k(ORIG_MP3);
  const naturalEnd = detectSongNaturalEndSec(mono, 11025);
  assert.ok(naturalEnd > 55 && naturalEnd <= 59.5, `Unexpected naturalEnd=${naturalEnd}`);
  assert.equal(pickHookSongStartSec({ songDurationSec: 59.32, playSec: 40, naturalEndSec: naturalEnd }), Number((naturalEnd - 40).toFixed(3)));
  assert.equal(pickHookSongStartSec({ songDurationSec: 59.32, playSec: 65, naturalEndSec: naturalEnd }), 0);
});

test('suggestHookMusicSilences proposes silence right after a pause/question line and returns [] when no gap exists', () => {
  const hook = makeBaseHook(0, []);
  const props = suggestHookMusicSilences(hook);
  assert.ok(props.length >= 1);
  assert.ok(props[0].fromSec >= 23 && props[0].toSec <= 33, `Got ${JSON.stringify(props[0])}`);

  // Continuous voice with no >= 2.5 s gap must return [] (never propose silence over active narration)
  const denseHook = normalizeHookBlock({
    version: 1,
    video: [{ id: 'v1', type: 'clip', clip: 1, durSec: 20, act: 1 }],
    audio: [
      { id: 'a1', kind: 'voice', startSec: 0, durSec: 9, volume: 1, voiceKey: 'vk1', text: 'First sentence?' },
      { id: 'a2', kind: 'voice', startSec: 10, durSec: 9.5, volume: 1, voiceKey: 'vk2', text: 'Second sentence.' },
    ],
    words: [],
  });
  assert.deepEqual(suggestHookMusicSilences(denseHook), []);
});

test('requestSongVersions enforces orderId, ignores late audio & untagged errors, and deduplicates versionIndex', async () => {
  orders.length = 0;
  listeners.length = 0;
  const emit = (msg: any) => [...listeners].forEach((fn) => fn({ data: { source: 'HUELLAS_EXTENSION', ...msg } }));

  const p2 = requestSongVersions({
    action: 'SEND_PROMPT',
    engine: 'SUNO',
    orderId: 'ord_B',
    trackNumber: 972,
    captureBothVersions: true,
    prompt: 'test',
  });
  // Late audio from timed-out order A must be ignored
  emit({ type: 'SUNO_AUDIO_CAPTURED', orderId: 'ord_A', trackNumber: 972, audioDataUrl: 'data:audio/mpeg;base64,OLD', versionIndex: 1, totalVersions: 2, moreVersionsComing: true });
  // Valid v1, then DUPLICATE v1 (must NOT finish early!), then unrelated untagged error (must NOT abort!)
  emit({ type: 'SUNO_AUDIO_CAPTURED', orderId: 'ord_B', trackNumber: 972, audioDataUrl: 'data:audio/mpeg;base64,V1', versionIndex: 1, totalVersions: 2, moreVersionsComing: true });
  emit({ type: 'SUNO_AUDIO_CAPTURED', orderId: 'ord_B', trackNumber: 972, audioDataUrl: 'data:audio/mpeg;base64,V1_DUP', versionIndex: 1, totalVersions: 2, moreVersionsComing: true });
  emit({ type: 'BRIDGE_STATUS', service: 'SUNO', status: 'ERROR', message: 'Otro error ajeno' });
  emit({ type: 'SUNO_AUDIO_CAPTURED', orderId: 'ord_B', trackNumber: 972, audioDataUrl: 'data:audio/mpeg;base64,V2', versionIndex: 2, totalVersions: 2, moreVersionsComing: false });

  assert.deepEqual(await p2, {
    orderId: 'ord_B',
    expectedTotal: 2,
    versions: [
      { version: 1, dataUrl: 'data:audio/mpeg;base64,V1' },
      { version: 2, dataUrl: 'data:audio/mpeg;base64,V2' },
    ],
  });

  orders.length = 0;
  listeners.length = 0;
  const p1 = requestSongVersions({
    action: 'SEND_PROMPT',
    engine: 'SUNO',
    orderId: 'ord_C',
    trackNumber: 972,
    captureBothVersions: true,
    prompt: 'test',
  });
  emit({ type: 'SUNO_AUDIO_CAPTURED', orderId: 'ord_C', trackNumber: 972, audioDataUrl: 'data:audio/mpeg;base64,V1', versionIndex: 1, totalVersions: 2, moreVersionsComing: true });
  emit({ type: 'BRIDGE_STATUS', service: 'SUNO', status: 'ERROR', orderId: 'ord_C', trackNumber: 972, message: 'No se encontró v2' });
  assert.deepEqual(await p1, {
    orderId: 'ord_C',
    expectedTotal: 2,
    versions: [{ version: 1, dataUrl: 'data:audio/mpeg;base64,V1' }],
  });
});

test('saveHookSongPairAtomic preserves previous pair on incomplete upload, guards pairId & sets real activeVersion', () => {
  const dir = path.join(TMP_BASE, 'atomic_pairs');
  const bufA1 = Buffer.alloc(60000, 0x41);
  const bufA2 = Buffer.alloc(60000, 0x42);
  const bufB2 = Buffer.alloc(60000, 0x44);

  const first = saveHookSongPairAtomic({
    dir,
    orderId: 'ord_1',
    expectedTotal: 2,
    items: [
      { version: 1, ext: 'mp3', data: bufA1 },
      { version: 2, ext: 'mp3', data: bufA2 },
    ],
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const pair1 = first.meta.pairId;
  assert.equal(first.meta.activeVersion, 1);

  // Incomplete pair (v1 missing/truncated, only v2 valid) MUST return 422 and keep pair1 intact
  const rejected = saveHookSongPairAtomic({
    dir,
    orderId: 'ord_2',
    expectedTotal: 2,
    items: [{ version: 2, ext: 'mp3', data: bufB2 }],
  });
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.validVersions, [2]);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'musica.mp3')), bufA1);
  assert.equal(fs.existsSync(path.join(dir, first.meta.versions[0].file)), true);
  assert.equal(fs.existsSync(path.join(dir, first.meta.versions[1].file)), true);

  // Stale pairId switch must return 409
  const staleSwitch = selectHookSongVersionAtomic({ dir, selectVersion: 2, expectedPairId: 'pair_stale' });
  assert.equal(staleSwitch.ok, false);
  if (!staleSwitch.ok) assert.equal(staleSwitch.status, 409);

  // Valid switch using current pairId works
  const okSwitch = selectHookSongVersionAtomic({ dir, selectVersion: 2, expectedPairId: pair1 });
  assert.equal(okSwitch.ok, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'musica.mp3')), bufA2);

  // Explicit allowIncomplete saves ONLY version 2 and sets activeVersion=2 (NEVER hardcoded 1)
  const partial = saveHookSongPairAtomic({
    dir,
    orderId: 'ord_2',
    expectedTotal: 2,
    allowIncomplete: true,
    items: [{ version: 2, ext: 'mp3', data: bufB2 }],
  });
  assert.equal(partial.ok, true);
  if (!partial.ok) return;
  assert.equal(partial.meta.activeVersion, 2);
  assert.equal(partial.meta.incomplete, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'musica.mp3')), bufB2);

  // Per-version decodability: if v2 is short/corrupt, return 422 with validVersions: [1] without losing v1
  const v2Short = saveHookSongPairAtomic({
    dir,
    items: [
      { version: 1, ext: 'mp3', data: bufA1 },
      { version: 2, ext: 'mp3', data: bufB2 },
    ],
    expectedTotal: 2,
    isDecodable: (filePath) => !filePath.includes('v2.'),
  });
  assert.equal(v2Short.ok, false);
  if (v2Short.ok === false) {
    assert.equal(v2Short.status, 422);
    assert.deepEqual(v2Short.validVersions, [1]);
  }
});

test('patchHookMusicStartIfCurrent preserves concurrent edits and skips stale pairId', () => {
  const latest = makeBaseHook(0, [{ id: 'ms_phone', fromSec: 10, toSec: 15, fadeSec: 1.8, dropDb: 20 }]);
  latest.video[0].durSec = 22;

  const stale = patchHookMusicStartIfCurrent({
    latestHook: latest,
    currentPairId: 'pair_new',
    expectedPairId: 'pair_old',
    songDurationSec: 60,
    naturalEndSec: 58,
  });
  assert.equal(stale.changed, false);

  const patched = patchHookMusicStartIfCurrent({
    latestHook: latest,
    currentPairId: 'pair_new',
    expectedPairId: 'pair_new',
    songDurationSec: 60,
    naturalEndSec: 58,
  });
  assert.equal(patched.changed, true);
  assert.equal(patched.hook?.audio.find((a) => a.kind === 'music')?.fromSec, 6);
  // Concurrent phone edits stay intact!
  assert.equal(patched.hook?.video[0].durSec, 22);
  assert.equal(patched.hook?.musicSilences?.[0]?.id, 'ms_phone');
});

test('measureHookSilenceDropDb measures L/R energy separately so opposite-phase stereo is NOT read as silence', () => {
  const sr = 1000;
  const n = sr * 20;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
    left[i] = s;
    right[i] = i >= sr * 8 && i < sr * 12 ? -s : s;
  }
  const m = measureHookSilenceDropDb([left, right], sr, 8, 12);
  assert.equal(m.alreadyQuiet, false);
  assert.ok(m.coreDb !== null && m.coreDb > -20, `Expected audible coreDb, got ${m.coreDb}`);
});

test('HookBlockPanel removes "one massive final hit" fallback, keeps prompt outside {recipe && ...} and previews silence proposals', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/components/HookBlockPanel.tsx'), 'utf8');
  assert.equal(/one massive final hit/i.test(src), false);
  assert.match(src, /siempre visible, también con video propio/i);
  assert.match(src, /Añadir junto a los míos/);
  assert.match(src, /tus silencios actuales no cambian hasta que elijas/i);
  const recipeIdx = src.indexOf('{recipe && (');
  const promptIdx = src.indexOf('Pedido de la canción (en inglés');
  assert.ok(recipeIdx > 0 && promptIdx > recipeIdx);
  const between = src.slice(recipeIdx, promptIdx);
  assert.ok(between.includes('Progresión en el tiempo'));
  assert.equal(src.includes("recipe.musicPrompt || ''"), false);
});
