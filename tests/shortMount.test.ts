// What was checked is what is mounted, a song only for the order that asked for it, and no video over another (12/28/2026).
// Run: npx tsx --test tests/shortMount.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import { transformSync } from 'esbuild';
import { changedSince, freeVideoName, keepUnusedSong, setAside, songFault, takeSnapshot } from '../server/shortMount';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-montaje-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const put = (name: string, text: string) => {
  const f = path.join(base, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

test('each montage has a name of its own, looked for in every folder', () => {
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  put('a/V_Nuevo.mp4', '1');
  put('b/V_Nuevo_2.mp4', '2');
  assert.equal(freeVideoName('V_Nuevo.mp4', [a, b, '']), 'V_Nuevo_3.mp4');
  assert.equal(freeVideoName('Otro_Nuevo.mp4', [a, b]), 'Otro_Nuevo.mp4');
});

test('a video taken out of its place is kept, also twice', () => {
  const t = new Date(1_700_000_000_000);
  const kept = [1, 2].map((n) => {
    const f = put('t/Trailer1.mp4', `video ${n}`);
    fs.utimesSync(f, t, t);
    return setAside(f, path.join(base, 't', 'antes'));
  });
  assert.notEqual(kept[0], kept[1]);
  assert.deepEqual(kept.map((f) => fs.readFileSync(f, 'utf8')), ['video 1', 'video 2']);
});

test('anything that changes after it was checked is said: the script, a scene, the song', () => {
  const scenes = new Map([[1, put('e/1.mp4', 'uno')], [2, put('e/2.mp4', 'dos')]]);
  const song = put('e/s.mp3', 'canción');
  const recipe = { lines: [{ text: 'Hola' }] };
  const take = (o: any = {}) => takeSnapshot({ at: 5, recipe, scenes, song, ...o });
  const checked = take();
  assert.equal(changedSince(checked, take()), '');
  assert.equal(changedSince(checked, take({ at: 6 })), 'la receta');
  // (the same number and other words)
  assert.equal(changedSince(checked, take({ recipe: { lines: [{ text: 'Adiós' }] } })), 'la receta');
  fs.writeFileSync(scenes.get(2)!, 'otra escena');
  assert.equal(changedSince(checked, take()), 'la escena 2');
  assert.equal(changedSince(checked, take(), new Set([1])), '');
  fs.rmSync(scenes.get(1)!);
  assert.equal(changedSince(checked, take()), 'las escenas 1, 2');
  fs.writeFileSync(song, 'otra canción');
  assert.equal(changedSince(checked, take(), new Set()), 'la canción');
  // its song was still on its way when it was checked
  assert.equal(changedSince({ ...checked, song: null }, take(), new Set()), '');
});

test('a damaged or very short song is told; one that sounds goes in; nothing is left behind', async () => {
  const ff = String(ffmpegStatic);
  const tmp = path.join(base, 'tmp');
  const make = (sec: number) => {
    const f = path.join(base, `s${sec}.mp3`);
    execFileSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=f=300:d=${sec}`, f]);
    return fs.readFileSync(f);
  };
  assert.equal(await songFault(ff, make(40), 'mp3', tmp), '');
  assert.match(await songFault(ff, make(8), 'mp3', tmp), /solo suenan 8 s/);
  assert.equal(await songFault(ff, Buffer.alloc(80_000, 5), 'mp3', tmp), 'no se puede oír');
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a song that came late is kept out of the way', () => {
  const f = keepUnusedSong(path.join(base, 'canciones'), Buffer.from('x'), 'mp3');
  assert.match(f, /canciones\/sin_usar\/Canción_\d+\.mp3$/);
  assert.equal(keepUnusedSong('', Buffer.from('x'), 'mp3'), '');
});

/** The rule of the server for which order a song belongs to, taken from server.ts and run with doubles */
test('a song goes only to the order that asked for it, and only for its script', () => {
  const src = fs.readFileSync('server.ts', 'utf8');
  const a = src.indexOf('function songOrderFor(');
  assert.ok(a > 0);
  const code = src.slice(a, src.indexOf('\n}\n', a) + 3);
  const orders = new Map<string, any>();
  const failed: string[] = [];
  const rule = new Function('viralTrailerSongOrders', 'failViralTrailerSongOrder', `${transformSync(code, { loader: 'ts' }).code}; return songOrderFor;`)(orders, (id: string) => {
    failed.push(id);
    orders.delete(id);
  });
  // straight from the panel
  assert.deepEqual(rule('x', '', 5, 5), { waiting: null });
  assert.ok('late' in rule('x', '', 5, 6));
  // stopped, or the server started again: nobody waits for it
  assert.ok('late' in rule('x', 'k1', null, 5));
  orders.set('x', { key: 'k2', scriptAt: 5 });
  // the song of the order before, and one with no order while another waits: that order goes on waiting
  assert.ok('late' in rule('x', 'k1', null, 5));
  assert.ok('late' in rule('x', '', 5, 5));
  assert.deepEqual(failed, []);
  assert.equal(rule('x', 'k2', null, 5).waiting.key, 'k2');
  // its own song, and another script meanwhile: the order ends
  assert.ok('late' in rule('x', 'k2', null, 9));
  assert.deepEqual(failed, ['x']);
});
