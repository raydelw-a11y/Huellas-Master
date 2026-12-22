// 12/22/2026: /tts-files answers a missing .wav with its .mp3 — only ever a file inside the voices folder
// (server/ttsFilePaths.ts). Before, a path with «..» reached any .mp3 of the Mac, without the Acceso Privado key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { makeTtsWavFallback, ttsMp3StandIn } from '../../server/ttsFilePaths';

function makeTree() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-tts-')));
  const voices = path.join(root, 'data', 'tts-files');
  const docsVoices = path.join(root, 'docs', 'tts-files');
  const outside = path.join(root, 'fuera');
  for (const d of [voices, path.join(voices, 'restauradas'), docsVoices, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(voices, 'tts-1.mp3'), 'VOZ-1');
  fs.writeFileSync(path.join(voices, 'tts-2.wav'), 'WAV-2');
  fs.writeFileSync(path.join(voices, 'tts-2.mp3'), 'VOZ-2');
  fs.writeFileSync(path.join(voices, 'restauradas', 'tts-3.mp3'), 'VOZ-3');
  fs.writeFileSync(path.join(docsVoices, 'tts-4.mp3'), 'VOZ-4');
  fs.writeFileSync(path.join(outside, 'secreto.mp3'), 'SECRETO');
  fs.writeFileSync(path.join(root, 'data', 'privado.mp3'), 'PRIVADO');
  // a folder whose name merely starts like the voices folder is not the voices folder
  fs.mkdirSync(path.join(root, 'data', 'tts-files-viejo'));
  fs.writeFileSync(path.join(root, 'data', 'tts-files-viejo', 'viejo.mp3'), 'VIEJO');
  // links inside the voices folder that lead out of it: a file and a whole folder
  fs.symlinkSync(path.join(outside, 'secreto.mp3'), path.join(voices, 'enlace.mp3'));
  fs.symlinkSync(outside, path.join(voices, 'carpeta-enlazada'));
  // …and a link that stays inside it
  fs.symlinkSync(path.join(voices, 'tts-1.mp3'), path.join(voices, 'alias.mp3'));
  // a folder named like a voice
  fs.mkdirSync(path.join(voices, 'carpeta.mp3'));
  return { root, voices, docsVoices, outside };
}

test('ttsFiles.theMp3StandInNeverLeavesTheVoicesFolder', () => {
  const t = makeTree();
  try {
    // the voices themselves keep being answered: a .wav that is not there gets its .mp3, in a subfolder too
    assert.equal(ttsMp3StandIn(t.voices, '/tts-1.wav'), path.join(t.voices, 'tts-1.mp3'));
    assert.equal(ttsMp3StandIn(t.voices, '/TTS-1.WAV').toLowerCase(), path.join(t.voices, 'tts-1.mp3').toLowerCase());
    assert.equal(ttsMp3StandIn(t.voices, '/restauradas/tts-3.wav'), path.join(t.voices, 'restauradas', 'tts-3.mp3'));
    assert.equal(ttsMp3StandIn(t.docsVoices, '/tts-4.wav'), path.join(t.docsVoices, 'tts-4.mp3'));
    assert.equal(ttsMp3StandIn(t.voices, '/restauradas/../tts-1.wav'), path.join(t.voices, 'tts-1.mp3'));
    assert.equal(ttsMp3StandIn(t.voices, '/alias.wav'), path.join(t.voices, 'alias.mp3'));
    // a .wav that is there is left to the static handler; a voice that does not exist has no stand-in
    assert.equal(ttsMp3StandIn(t.voices, '/tts-2.wav'), '');
    assert.equal(ttsMp3StandIn(t.voices, '/no-existe.wav'), '');
    assert.equal(ttsMp3StandIn(t.voices, '/tts-4.wav'), '');
    // out of the folder with «..»: never
    for (const p of [
      '/../privado.wav',
      '/../../fuera/secreto.wav',
      '/restauradas/../../../fuera/secreto.wav',
      '/../tts-files-viejo/viejo.wav',
      '/..',
      '/../tts-files/../privado.wav',
      `/${'../'.repeat(40)}${path.join(t.outside, 'secreto.wav').slice(1)}`,
    ]) {
      assert.equal(ttsMp3StandIn(t.voices, p), '', p);
    }
    // the same written with codes stays the name of a file that does not exist (the path is taken as it came)
    for (const p of ['/..%2fprivado.wav', '/%2e%2e/privado.wav', '/..%2F..%2Ffuera%2Fsecreto.wav', '/..\\privado.wav']) {
      assert.equal(ttsMp3StandIn(t.voices, p), '', p);
    }
    // a link inside the folder that leads out of it, as a file or as a folder: never
    assert.ok(fs.existsSync(path.join(t.voices, 'enlace.mp3')));
    assert.equal(ttsMp3StandIn(t.voices, '/enlace.wav'), '');
    assert.ok(fs.existsSync(path.join(t.voices, 'carpeta-enlazada', 'secreto.mp3')));
    assert.equal(ttsMp3StandIn(t.voices, '/carpeta-enlazada/secreto.wav'), '');
    // not a file, not a .wav, not a path at all: nothing, and never an error
    assert.equal(ttsMp3StandIn(t.voices, '/carpeta.wav'), '');
    for (const odd of ['/tts-1.mp3', '/tts-1.wav.txt', '', '/', undefined, null, 42, '/tts-1\0.wav', '/\0/../privado.wav', { toString: () => { throw new Error('x'); } }]) {
      assert.doesNotThrow(() => ttsMp3StandIn(t.voices, odd));
      assert.equal(ttsMp3StandIn(t.voices, odd), '');
    }
    // a voices folder that does not exist
    assert.equal(ttsMp3StandIn(path.join(t.root, 'no-hay'), '/tts-1.wav'), '');
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

/** A request whose path goes out exactly as written (fetch would fold the «..» before sending). */
function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('ttsFiles.theRouteAnswersVoicesAndNothingElseOfTheDisk', async () => {
  const t = makeTree();
  // mounted as the server mounts it: the stand-in, then the two folders, then «not found»
  const app = express();
  app.use(
    '/tts-files',
    makeTtsWavFallback([t.voices, t.docsVoices]),
    express.static(t.voices),
    express.static(t.docsVoices),
    (_req, res) => {
      res.status(404).json({ error: 'TTS audio file not found' });
    }
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as any).port;
  try {
    // voices: by their own name, by the old .wav name, from either folder, in a subfolder
    assert.deepEqual(await rawGet(port, '/tts-files/tts-1.mp3'), { status: 200, body: 'VOZ-1' });
    assert.deepEqual(await rawGet(port, '/tts-files/tts-1.wav'), { status: 200, body: 'VOZ-1' });
    assert.deepEqual(await rawGet(port, '/tts-files/tts-2.wav'), { status: 200, body: 'WAV-2' });
    assert.deepEqual(await rawGet(port, '/tts-files/tts-4.wav'), { status: 200, body: 'VOZ-4' });
    assert.deepEqual(await rawGet(port, '/tts-files/restauradas/tts-3.wav'), { status: 200, body: 'VOZ-3' });
    assert.deepEqual(await rawGet(port, '/tts-files/tts-1.wav?v=123'), { status: 200, body: 'VOZ-1' });
    // anything outside the voices folders: not found, and never its bytes
    for (const p of [
      '/tts-files/../privado.wav',
      '/tts-files/../../fuera/secreto.wav',
      '/tts-files/restauradas/../../../fuera/secreto.wav',
      '/tts-files/../tts-files-viejo/viejo.wav',
      '/tts-files/..%2f..%2ffuera%2fsecreto.wav',
      '/tts-files/%2e%2e/%2e%2e/fuera/secreto.wav',
      '/tts-files/enlace.wav',
      '/tts-files/carpeta-enlazada/secreto.wav',
      '/tts-files/../privado.mp3',
      '/TTS-FILES/../../fuera/secreto.wav',
    ]) {
      const r = await rawGet(port, p);
      assert.ok(r.status === 404 || r.status === 403 || r.status === 400, `${p} → ${r.status}`);
      assert.ok(!/SECRETO|PRIVADO|VIEJO/.test(r.body), `${p} entregó un archivo de fuera`);
    }
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('ttsFiles.theServerUsesThisStandIn', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const i = src.indexOf("app.use(\n  '/tts-files',");
  assert.ok(i !== -1);
  const mount = src.slice(i, src.indexOf("app.use('/assets'", i));
  assert.match(mount, /makeTtsWavFallback\(\[TTS_DIR, DOCS_TTS_DIR\]\),\s*express\.static\(TTS_DIR, ttsStaticOptions\),\s*express\.static\(DOCS_TTS_DIR, ttsStaticOptions\),/);
  // the folder and the asked path are never joined and sent as they come
  assert.ok(!/path\.join\(baseDir, req\.path\)/.test(src));
  assert.ok(!/res\.sendFile\(mp3Path\)/.test(src));
});
