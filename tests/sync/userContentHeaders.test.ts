// 12/22/2026: what callers put on the disk is never run as a page of the server (server/userContentHeaders.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { isUserContentPath, makeUserContentHeaders } from '../../server/userContentHeaders';

test('userContent.whichRequestsAreForUploadedOrDownloadedFiles', () => {
  for (const p of [
    '/assets/asset-1-x.html',
    '/ASSETS/asset-1-x.html',
    '/tts-files/tts-1.mp3',
    '/tts-files/../x.html',
    '/viral-clips-media/uploads/v.mp4',
    '/Viral-Clips-Media/uploads/V.HTML',
    '/api/flow/serve-folder-file',
    '/API/Flow/Serve-Folder-File',
    '/api/flow/serve-folder-file/',
    '/assets',
  ]) {
    assert.equal(isUserContentPath(p), true, p);
  }
  for (const p of ['/', '/index.html', '/api/status', '/api/documentaries/doc-1', '/assets-de-otra-cosa/x', '/api/flow/list-folder-media', '', undefined, null, 42]) {
    assert.equal(isUserContentPath(p), false, String(p));
  }
});

function get(port: number, rawPath: string): Promise<{ status: number; csp: string; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode || 0, csp: String(res.headers['content-security-policy'] || ''), type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks) })
      );
    });
    r.on('error', reject);
    r.end();
  });
}

test('userContent.anUploadedPageIsSandboxedAndMediaGoesOutUntouched', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-contenido-')));
  const assets = path.join(root, 'assets');
  fs.mkdirSync(path.join(root, 'viral', 'uploads'), { recursive: true });
  fs.mkdirSync(assets);
  const files: Record<string, Buffer> = {
    'pagina.html': Buffer.from('<script>fetch("/api/cloud/setup-link")</script>'),
    'dibujo.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
    'voz.mp3': Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]),
    'clip.mp4': Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]),
    'foto.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    'datos.json': Buffer.from('{"ok":true}'),
    'informe.pdf': Buffer.from('%PDF-1.4'),
    'sin-extension': Buffer.from('<script>1</script>'),
  };
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(assets, name), bytes);
  fs.writeFileSync(path.join(root, 'viral', 'uploads', 'subido.HTML'), '<script>1</script>');
  // mounted as in the server: the header first, then the folders and a route that sends a file by its path
  const app = express();
  app.use(makeUserContentHeaders());
  app.use('/assets', express.static(assets));
  app.use('/viral-clips-media', express.static(path.join(root, 'viral')));
  // (like the server's route: the path that is opened is the normalized one)
  app.get('/api/flow/serve-folder-file', (req, res) => res.sendFile(path.resolve(String(req.query.filePath))));
  app.get('/api/status', (_req, res) => res.json({ ok: true }));
  app.get('/', (_req, res) => res.type('html').send('<p>la app</p>'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as any).port;
  try {
    // a page (or anything a browser could open as one): sandboxed, wherever it is served from and however it is asked
    for (const p of [
      '/assets/pagina.html',
      '/ASSETS/pagina.html',
      '/assets/dibujo.svg',
      '/assets/sin-extension',
      '/viral-clips-media/uploads/subido.HTML',
      `/api/flow/serve-folder-file?filePath=${encodeURIComponent(path.join(assets, 'pagina.html'))}`,
      `/API/FLOW/serve-folder-file?filePath=${encodeURIComponent(path.join(assets, 'pagina.html'))}`,
    ]) {
      const r = await get(port, p);
      assert.equal(r.status, 200, p);
      assert.equal(r.csp, 'sandbox', p);
    }
    // sound, video, pictures and data go out byte for byte, with the type they had (the header means nothing to them)
    for (const [name, type] of [['voz.mp3', 'audio/mpeg'], ['clip.mp4', 'video/mp4'], ['foto.png', 'image/png'], ['datos.json', 'application/json']] as const) {
      const r = await get(port, `/assets/${name}`);
      assert.equal(r.status, 200, name);
      assert.ok(r.type.startsWith(type), `${name}: ${r.type}`);
      assert.ok(r.body.equals(files[name]), name);
      const viaRoute = await get(port, `/api/flow/serve-folder-file?filePath=${encodeURIComponent(path.join(assets, name))}`);
      assert.ok(viaRoute.body.equals(files[name]), name);
      assert.ok(viaRoute.type.startsWith(type), `${name}: ${viaRoute.type}`);
    }
    // no kind of file is left out — and no way of writing a path that «ends in .pdf» gets a page out without the header
    assert.equal((await get(port, '/assets/informe.pdf')).csp, 'sandbox');
    for (const asked of [path.join(assets, 'informe.pdf'), `${assets}/informe.pdf/../pagina.html`, `${assets}/x.pdf/../pagina.html`, `${assets}/./pagina.html`]) {
      const r = await get(port, `/api/flow/serve-folder-file?filePath=${encodeURIComponent(asked)}&v=3`);
      assert.equal(r.status, 200, asked);
      assert.equal(r.csp, 'sandbox', asked);
    }
    for (const p of ['/assets/informe.pdf/%2e%2e/pagina.html', '/assets/pagina.html?.pdf', '/assets/pagina.html?x=y.pdf#z.pdf']) {
      const r = await get(port, p);
      assert.equal(r.status, 200, p);
      assert.ok(r.type.startsWith('text/html'), p);
      assert.equal(r.csp, 'sandbox', p);
    }
    // (a file that is not there: the error page carries a stricter policy of its own, never none)
    assert.notEqual((await get(port, `/api/flow/serve-folder-file?filePath=${encodeURIComponent(`${assets}/pagina.html?x.pdf`)}`)).csp, '');
    // the app's own page and its API are not touched
    assert.equal((await get(port, '/')).csp, '');
    assert.equal((await get(port, '/api/status')).csp, '');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('userContent.theServerSetsItBeforeAnyOfThoseFoldersIsServed', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const at = src.indexOf('app.use(makeUserContentHeaders());');
  assert.ok(at !== -1);
  for (const mount of ["app.use(\n  '/tts-files',", "app.use('/assets', express.static(ASSETS_DIR));", "app.get('/api/flow/serve-folder-file'"]) {
    const m = src.indexOf(mount);
    assert.ok(m !== -1, mount);
    assert.ok(at < m, mount);
  }
  const viral = src.search(/app\.use\(\s*'\/viral-clips-media'/);
  assert.ok(viral !== -1 && at < viral);
});
