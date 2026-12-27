// A gancho made outside the app (its own finished video), and that a usual gancho comes out exactly as before.
// Run: npx tsx --test tests/hookOwnVideo.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookCaptions, hookDurationSec, hookPieceMaxSec, isHookOwnClip, normalizeHookBlock } from '../src/utils/hookBlock';
import { buildHookFfmpeg, hookGraphWithLogo } from '../server/hookBlock';
import { isHookOwnVideoFile, listHookOwnVideos } from '../server/hookOwnVideo';
// @ts-ignore (a plain script)
import { cutVoice, mainDataDir, planOwnHook, resolveFfmpegBin, wavOf } from '../scripts/gancho-propio.mjs';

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

test('a usual gancho is read, and its ffmpeg graph built, exactly as before videos of its own existed', () => {
  const hook = normalizeHookBlock(USUAL);
  // (fingerprints taken with the code of 3281f2dce, before this change)
  assert.equal(sha(hook), 'e79729158d24a8a7');
  assert.equal(sha(graphOf(hook, false)), '475032644ccefc26');
  assert.equal(sha(graphOf(hook, true)), '1c1421a0e1ff14db');
  // a scene of the documentary still lasts 20 s at most, also the highest number below the own ones
  assert.equal(hook.video[2].durSec, 20);
  assert.equal(hook.video[3].durSec, 20);
});

test('the logo: the graph is letter for letter the usual one, and the dark edge is only for the gancho that asks for it', () => {
  const o = { input: 4, fps: 30, totalSec: 49.4, outW: 1920, xPx: 57.6, yPx: 32.4, win: { startSec: 1.5, endSec: 49.4, fadeInSec: 1.5, fadeOutSec: 1 } };
  const graph = '[0:v]scale=1920:1080[x];[x]format=yuv420p[vout]';
  // written out as the exporter had it before the edge existed
  const usual =
    '[0:v]scale=1920:1080[x];[x]format=yuv420p[vnologo]' +
    ';[4:v]loop=loop=-1:size=1:start=0,fps=30,trim=duration=49.4000,setpts=PTS-STARTPTS,format=rgba,fade=t=in:st=1.500:d=1.500:alpha=1,fade=t=out:st=48.400:d=1.000:alpha=1[hooklogo]' +
    ';[vnologo][hooklogo]overlay=58:32:format=auto,format=yuv420p[vout]';
  assert.equal(hookGraphWithLogo(graph, o), usual);
  assert.equal(hookGraphWithLogo(graph, { ...o, edge: false }), usual);
  assert.ok(!hookGraphWithLogo(graph, { ...o, win: { ...o.win, fadeInSec: 0 } }).includes('fade=t=in'));

  // the edge grows on every side, so the logo itself stays where it was
  const edged = hookGraphWithLogo(graph, { ...o, edge: true });
  const pad = Number(/pad=iw\+\d+:ih\+\d+:(\d+):/.exec(edged)?.[1]);
  assert.ok(pad >= 4 && edged.includes(`pad=iw+${2 * pad}:ih+${2 * pad}:${pad}:${pad}:`) && edged.includes(`overlay=${58 - pad}:${32 - pad}:format=auto`));

  // the field: kept when it is on, absent (the same saved gancho as before) when it is not
  assert.equal(normalizeHookBlock({ ...USUAL, logoEdge: true }).logoEdge, true);
  assert.ok(!('logoEdge' in normalizeHookBlock(USUAL)) && !('logoEdge' in normalizeHookBlock({ ...USUAL, logoEdge: false })));
});

test('a video of its own can last the whole gancho, never more than a gancho can', () => {
  const hook = normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, fromSec: 0, durSec: 49.4, volume: 1 }], audio: [] });
  assert.equal(hookDurationSec(hook), 49.4);
  assert.equal(normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, durSec: 200 }] }).video[0].durSec, 75);
  assert.equal(hookPieceMaxSec({ type: 'black', clip: 9001 }), 20);
  assert.deepEqual([9000, 9001, 99999, 100000, undefined].map(isHookOwnClip), [false, true, true, false, false]);
  const [args, graph] = graphOf(hook, false, (c) => `/g/propio_${c}.mp4`) as [string[], string];
  const at = args.indexOf('/g/propio_9001.mp4');
  // the whole video is read and drawn, not its first 20 seconds
  assert.deepEqual(args.slice(at - 5, at + 1), ['-ss', '0.000', '-t', '49.700', '-i', '/g/propio_9001.mp4']);
  assert.match(graph, /trim=end_frame=1482,/);
});

test('in a vertical video, a video of its own is shown whole; a scene still fills the frame', () => {
  const hook = normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, durSec: 30 }, { type: 'clip', clip: 7, durSec: 4 }], audio: [] });
  const build = (outW: number, outH: number) =>
    buildHookFfmpeg({ hook, sourceOf: (c: number) => ({ file: `${c}.mp4`, hasAudio: false, focusX: 0.5, focusY: 0.5, ...(c === 9001 ? { whole: true } : {}) }), voiceFile: 'v', musicFile: 'm', sfxFile: 's', musicGain: 1, sfxGain: 1, outW, outH, fps: 30, mixGainDb: 0 } as any, false).graph.split(';');
  const [own, scene] = build(1080, 1920);
  assert.match(own, /force_original_aspect_ratio=decrease.*pad=1080:1920/);
  assert.match(scene, /force_original_aspect_ratio=increase.*crop=1080:1920/);
  // also while the next shot comes in over it
  const mixed = normalizeHookBlock({ video: [{ type: 'clip', clip: 9001, durSec: 30 }, { type: 'clip', clip: 7, durSec: 4, mixInSec: 0.5 }], audio: [] });
  const tail = buildHookFfmpeg({ hook: mixed, sourceOf: (c: number) => ({ file: `${c}.mp4`, hasAudio: false, focusX: 0.5, focusY: 0.5, ...(c === 9001 ? { whole: true } : {}) }), voiceFile: 'v', musicFile: 'm', sfxFile: 's', musicGain: 1, sfxGain: 1, outW: 1080, outH: 1920, fps: 30, mixGainDb: 0 } as any, false).graph.split(';').find((x) => x.endsWith('[t1]'));
  assert.match(String(tail), /pad=1080:1920/);
  assert.match(build(1920, 1080)[0], /force_original_aspect_ratio=increase.*crop=1920:1080/);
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
  assert.match(planOwnHook(order, 49.4, 4).bad.join(), /se sale de la toma de voz/);
  assert.match(planOwnHook({ ...order, frases: [{ desde: -1, hasta: 2, texto: 'x' }] }, 49.4, 40).bad.join(), /se sale de la toma de voz/);
  // lines that follow each other put the take back together, sample by sample
  const take = Buffer.from(Array.from({ length: 48 * 1000 }, (_, i) => (i * 7) % 251));
  assert.deepEqual(Buffer.concat([cutVoice(take, 0, 0.333), cutVoice(take, 0.333, 0.7), cutVoice(take, 0.7, 5)]), take);
  const wav = wavOf(Buffer.alloc(480));
  assert.deepEqual([wav.length, wav.toString('ascii', 0, 4), wav.toString('ascii', 36, 40), wav.readUInt32LE(24)], [524, 'RIFF', 'data', 24000]);
});

const APP_FFMPEG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'ffmpeg-static', 'ffmpeg');
const CWD_FFMPEG = path.resolve(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
const FFMPEG =
  process.env.FFMPEG ||
  resolveFfmpegBin([APP_FFMPEG, CWD_FFMPEG, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) ||
  (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 ? 'ffmpeg' : '');

test('resolveFfmpegBin skips non-executable files, warns on bad override, and returns empty when none is usable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-resolve-'));
  try {
    const bad = path.join(dir, 'non-exec');
    const good = path.join(dir, 'exec-ok');
    fs.writeFileSync(bad, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    fs.writeFileSync(good, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(resolveFfmpegBin([path.join(dir, 'missing'), bad, good]), good);
    assert.equal(resolveFfmpegBin([path.join(dir, 'missing'), bad, dir]), '');
    const warnings: string[] = [];
    assert.equal(resolveFfmpegBin([good], bad, (m: string) => warnings.push(m)), good);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no existe o no es ejecutable/);
    assert.equal(resolveFfmpegBin([good], good, (m: string) => warnings.push(m)), good);
    assert.equal(warnings.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the script: tries without writing, installs, replaces with a copy, and leaves all as it was when something fails', { skip: !FFMPEG }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gancho-guion-'));
  const data = path.join(root, 'data');
  const dir = path.join(data, 'hook-blocks', 'doc-1');
  const hookFile = path.join(dir, 'gancho.json');
  const mode = { sees: true, saves: true, version: '', claims: false };
  // a stand-in for the Mac's server, over the same folder
  const server = http.createServer((req, res) => {
    const send = (x: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const hook = normalizeHookBlock(JSON.parse(body).hook);
        fs.writeFileSync(hookFile, JSON.stringify(hook));
        send(mode.saves ? { ok: true, durationSec: hookDurationSec(hook) } : { ok: true, durationSec: 2 });
      });
      return;
    }
    const scenes = mode.sees ? listHookOwnVideos(dir).map((v) => ({ clip: v.clip, v: mode.version || `${Math.round(fs.statSync(v.file).mtimeMs)}-${fs.statSync(v.file).size}` })) : [];
    send({ ok: true, hook: mode.claims ? { video: [] } : fs.existsSync(hookFile) ? JSON.parse(fs.readFileSync(hookFile, 'utf8')) : null, proxies: { ready: 1, total: 1 }, scenes });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((ok) =>
      execFile(process.execPath, [path.resolve('scripts/gancho-propio.mjs'), 'doc-1', path.join(root, 'pedido.json'), '--datos', data, ...args], { env: { ...process.env, HUELLAS_API: `http://127.0.0.1:${(server.address() as any).port}` } }, (e, a, b) => ok({ code: e ? Number(e.code) || 1 : 0, out: `${a}${b}` }))
    );
  const tree = (d: string): string[] => (fs.existsSync(d) ? (fs.readdirSync(d, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(d, f)).isFile()).sort().map((f) => `${f} ${crypto.createHash('sha1').update(fs.readFileSync(path.join(d, f))).digest('hex').slice(0, 8)}`) : []);
  const write = (extra: object) => fs.writeFileSync(path.join(root, 'pedido.json'), JSON.stringify({ video: 'v.mp4', voz: 'z.wav', vozEmpiezaEn: 0.5, frases: [{ desde: 0, hasta: 1, texto: 'One.' }, { desde: 1, hasta: 2, texto: 'Two.' }], ...extra }));
  try {
    execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(root, 'v.mp4')]);
    execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=300:d=3', path.join(root, 'z.wav')]);
    fs.writeFileSync(path.join(root, 'c.mp3'), 'song');
    write({ cancion: 'c.mp3' });

    assert.equal((await run('--probar')).code, 0);
    assert.equal((await run('--prueba')).code, 3);
    write({ cancion: 'z.ogg' });
    fs.writeFileSync(path.join(root, 'z.ogg'), 'x');
    assert.match((await run('--probar')).out, /mp3, .m4a o .wav/);
    write({ cancion: 'c.mp3' });
    assert.deepEqual(tree(data), []);

    // a server that does not see the video: nothing stays
    mode.sees = false;
    const blind = await run();
    assert.match(blind.out, /no ve el video propio[\s\S]*como estaba/);
    assert.deepEqual(tree(data), []);
    mode.sees = true;
    // it sees another file under the same name (another data folder), or it already has a gancho that is not here
    mode.version = '1-1';
    assert.match((await run()).out, /no ve el video propio/);
    mode.version = '';
    mode.claims = true;
    assert.match((await run('--reemplazar')).out, /tiene un gancho y en .* no lo hay/);
    mode.claims = false;
    assert.deepEqual(tree(data), []);
    write({ cancion: 'cancion' });
    fs.writeFileSync(path.join(root, 'cancion'), 'x');
    assert.match((await run()).out, /mp3, .m4a o .wav/);
    write({ cancion: 'c.mp3' });

    const ok = await run();
    assert.equal(ok.code, 0, ok.out);
    const first = tree(dir);
    assert.equal(first.length, 5); // video, two lines, song, gancho
    assert.equal(JSON.parse(fs.readFileSync(hookFile, 'utf8')).video[0].durSec, 4);

    // it never writes over a gancho by itself, nor in a folder that is not the server's
    assert.match((await run()).out, /ya tiene un gancho/);
    fs.renameSync(dir, `${dir}-x`);
    fs.mkdirSync(dir);
    fs.writeFileSync(hookFile, 'null');
    assert.match((await run('--reemplazar')).out, /no es la carpeta que usa el servidor/);
    fs.rmSync(dir, { recursive: true });
    fs.renameSync(`${dir}-x`, dir);

    // a replacement that fails halfway puts the old one back, song included
    write({ frases: [{ desde: 0, hasta: 2, texto: 'Other.' }] });
    mode.saves = false;
    assert.match((await run('--reemplazar')).out, /como estaba/);
    assert.deepEqual(tree(dir), first);
    mode.saves = true;

    // the song named in the order may be the one already there
    write({ cancion: path.join(dir, 'musica.mp3') });
    assert.equal((await run('--reemplazar')).code, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'musica.mp3'), 'utf8'), 'song');
    write({ frases: [{ desde: 0, hasta: 2, texto: 'Other.' }] });
    const before = tree(dir);

    // and one that works keeps a copy, and does not leave the old song playing
    assert.equal((await run('--reemplazar')).code, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'musica.mp3')));
    const copies = fs.readdirSync(path.join(data, 'hook-blocks')).filter((n) => n !== 'doc-1');
    assert.ok(copies.length >= 1 && copies.every((n) => n.startsWith('_antes-doc-1-')));
    assert.deepEqual(tree(path.join(data, 'hook-blocks', copies.sort().pop() as string)), before);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the script writes in the main checkout’s data folder, also when it runs from a worktree', () => {
  const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trim();
  assert.equal(mainDataDir(), path.join(path.dirname(git), 'data'));
});
