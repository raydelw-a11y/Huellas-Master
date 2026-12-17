// P2.0 (final-plan P2, «Variants»): the voice-over normalizer lives in src/sync/core/clientNormalize.ts, loads under
// plain Node with no browser globals, and takes the runtime explicitly; nothing reachable from server.ts may import an
// asset or read import.meta.env (the ratchet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { normalizeDocumentaryVoiceoverAudio, isUnusableAudioUrlForCurrentRuntime } from '../../src/sync/core/clientNormalize';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAC_URL = 'http://localhost:4200/api/flow/serve-folder-file?path=voz.mp3';

const docWithMacOnlyVoice = () =>
  ({
    id: 'doc-p20',
    title: 'Prueba P2.0',
    topic: '',
    clips: [],
    masterAudioUrl: MAC_URL,
    audioTracks: [{ id: 'tts-folder-1', audioUrl: MAC_URL, duration: 10 }],
  }) as any;

test('loads under plain Node: no window, and no opts behaves like a non-local page', () => {
  assert.equal(typeof (globalThis as any).window, 'undefined');
  const out = normalizeDocumentaryVoiceoverAudio(docWithMacOnlyVoice());
  assert.equal(out.masterAudioUrl, '');
});

test('runtime: a local origin keeps the Mac-only voice, an https page drops it', () => {
  const local = normalizeDocumentaryVoiceoverAudio(docWithMacOnlyVoice(), { runtime: { localOrigin: true, https: false } });
  assert.equal(local.masterAudioUrl, MAC_URL);
  const remote = normalizeDocumentaryVoiceoverAudio(docWithMacOnlyVoice(), { runtime: { localOrigin: false, https: true } });
  assert.equal(remote.masterAudioUrl, '');
  assert.equal(remote.audioTracks.length, 0);
});

test('isUnusableAudioUrlForCurrentRuntime reads the runtime it is given', () => {
  const plain = 'http://example.com/a.mp3';
  assert.equal(isUnusableAudioUrlForCurrentRuntime(plain, false, { localOrigin: false, https: true }), true);
  assert.equal(isUnusableAudioUrlForCurrentRuntime(plain, false, { localOrigin: false, https: false }), false);
  assert.equal(isUnusableAudioUrlForCurrentRuntime(MAC_URL, false, { localOrigin: true, https: false }), false);
  assert.equal(isUnusableAudioUrlForCurrentRuntime(MAC_URL, false, { localOrigin: false, https: false }), true);
});

test('ratchet: nothing reachable from server.ts imports an asset or reads import.meta.env', async () => {
  const result = await build({
    entryPoints: [path.join(ROOT, 'server.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    metafile: true,
    write: false,
    logLevel: 'silent',
    loader: { '.png': 'file', '.jpg': 'file', '.jpeg': 'file', '.svg': 'file', '.webp': 'file', '.gif': 'file', '.mp3': 'file', '.mp4': 'file', '.css': 'empty' },
    outdir: path.join(ROOT, '.ratchet-out-unused'),
  });
  const inputs = Object.keys(result.metafile!.inputs).filter((p) => !p.includes('node_modules'));
  const assets = inputs.filter((p) => /\.(png|jpe?g|svg|webp|gif|mp3|mp4|css)$/i.test(p));
  assert.deepEqual(assets, [], `assets reachable from server.ts: ${assets.join(', ')}`);
  const metaEnv = inputs.filter((p) => /\.(t|j|mj)sx?$/.test(p) && fs.readFileSync(path.join(ROOT, p), 'utf8').includes('import.meta.env'));
  assert.deepEqual(metaEnv, [], `import.meta.env reachable from server.ts: ${metaEnv.join(', ')}`);
});
