// 12/22/2026: which files /api/flow/serve-folder-file may hand out (server/servableMediaPath.ts). The files that hold
// secrets were refused by their exact name; on a disk that does not tell capitals apart, «data/Config.json» was served.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServableMediaPathCheck } from '../../server/servableMediaPath';

function makeTree() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-servable-')));
  const proj = path.join(root, 'Huellas Máster');
  const home = path.join(root, 'casa');
  const outside = path.join(root, 'fuera');
  const w = (rel: string, text = 'x') => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  w('Huellas Máster/data/config.json', '{"secreto":1}');
  w('Huellas Máster/data/viral_clips_store.json', '{"token":1}');
  w('Huellas Máster/data/flow-pc/state.json');
  w('Huellas Máster/data/flow-pc/otro.txt');
  w('Huellas Máster/data/ok.png');
  w('Huellas Máster/data/config.json.png');
  w('Huellas Máster/data/hook-blocks/doc-1/vista.mp4');
  w('Huellas Máster/data/.env.local');
  w('Huellas Máster/data/ajustes.local.json');
  w('Huellas Máster/data/sub/.git/config');
  w('Huellas Máster/docs/data/publico.json');
  w('Huellas Máster/dist/index.html');
  w('Huellas Máster/.env');
  w('casa/.huellas-runtime/clip.mp4');
  w('casa/.zshrc');
  w('fuera/secreto.txt');
  fs.mkdirSync(path.join(proj, 'public'), { recursive: true });
  // links inside a served folder: to the secret file, and out of every served folder
  fs.symlinkSync(path.join(proj, 'data', 'config.json'), path.join(proj, 'data', 'enlace.json'));
  fs.symlinkSync(outside, path.join(proj, 'data', 'salida'));
  const check = makeServableMediaPathCheck({
    cwd: proj,
    home,
    roots: [path.join(proj, 'data'), path.join(proj, 'docs'), path.join(proj, 'public'), path.join(proj, 'dist'), path.join(home, '.huellas-runtime'), path.join(root, 'no-existe')],
  });
  return { root, proj, home, outside, check };
}

test('servable.theAppsOwnFilesAreServed', () => {
  const t = makeTree();
  try {
    const d = (rel: string) => path.join(t.proj, rel);
    for (const p of [
      d('data/ok.png'),
      'data/ok.png',
      d('data/hook-blocks/doc-1/vista.mp4'),
      d('docs/data/publico.json'),
      d('dist/index.html'),
      d('data'),
      '~/.huellas-runtime/clip.mp4',
      path.join(t.home, '.huellas-runtime', 'clip.mp4'),
      // a file that is not there yet, inside a served folder (the route answers «not found» later, as it did)
      d('data/todavia-no.mp4'),
      // written with codes, as an address carries it
      encodeURIComponent(d('data/ok.png')),
      d('data/%6Fk.png'),
      `  ${d('data/ok.png')}  `,
      // a name that merely starts like the secret file is another file
      d('data/config.json.png'),
      d('data/sub/../ok.png'),
    ]) {
      assert.equal(t.check(p), true, p);
    }
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('servable.aSecretFileIsRefusedHoweverItIsWritten', () => {
  const t = makeTree();
  try {
    const d = (rel: string) => path.join(t.proj, rel);
    // (what made the old check fail: on this disk the name with other capitals is the same file)
    const sameFile = fs.existsSync(d('data/CONFIG.JSON'));
    if (sameFile) assert.equal(fs.readFileSync(d('data/Config.json'), 'utf8'), '{"secreto":1}');
    for (const p of [
      // the keys' file: as it is, with other capitals, written with codes, through a link, «through» the file
      d('data/config.json'),
      d('data/Config.json'),
      d('data/CONFIG.JSON'),
      d('data/config.JSON'),
      'data/cOnFiG.json',
      d('data/%43onfig.json'),
      encodeURIComponent(d('data/Config.json')),
      d('data/sub/../Config.json'),
      d('data/enlace.json'),
      d('data/ENLACE.json'),
      d('data/config.json/..namedfork/data'),
      d('data/Config.json/..namedfork/rsrc'),
      d('data/config.json/'),
      // the file that would hold the Instagram token
      d('data/viral_clips_store.json'),
      d('data/Viral_Clips_Store.JSON'),
      // the Flow PC folder, whole
      d('data/flow-pc/state.json'),
      d('data/flow-pc/otro.txt'),
      d('data/Flow-PC/otro.txt'),
      d('data/FLOW-PC/state.json'),
      d('data/flow-pc'),
      // .env files, *.local.json and .git, at any depth and with any capitals
      d('data/.env.local'),
      d('data/.ENV.local'),
      d('data/.Env.Local'),
      d('data/ajustes.local.json'),
      d('data/AJUSTES.LOCAL.JSON'),
      d('data/sub/.git/config'),
      d('data/sub/.GIT/config'),
      d('data/.env.local/..namedfork/data'),
    ]) {
      assert.equal(t.check(p), false, p);
    }
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('servable.nothingOutsideTheAppsFoldersIsServed', () => {
  const t = makeTree();
  try {
    const d = (rel: string) => path.join(t.proj, rel);
    for (const p of [
      d('.env'),
      'data/../.env',
      d('data/../../fuera/secreto.txt'),
      path.join(t.outside, 'secreto.txt'),
      // a link inside a served folder that leads out of them all
      d('data/salida/secreto.txt'),
      '~/.zshrc',
      '~',
      '/etc/passwd',
      '/',
      t.proj,
      d('server.ts'),
      // a folder whose name starts like a served one
      d('data-viejo/x.png'),
      d('DATA/ok.png'),
      '',
      '   ',
      undefined,
      null,
      42,
      d('data/ok.png\0'),
      d('data/ok.png%00'),
      {
        toString: () => {
          throw new Error('x');
        },
      },
    ]) {
      assert.doesNotThrow(() => t.check(p));
      assert.equal(t.check(p), false, typeof p === 'string' ? p : typeof p);
    }
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('servable.theServerAsksThisCheckBeforeServingAFile', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  assert.match(src, /const isServableMediaPath = makeServableMediaPathCheck\(\{\s*cwd: process\.cwd\(\),\s*home: os\.homedir\(\),\s*roots: \[/);
  // the old check by exact name is gone
  assert.ok(!/resolved === path\.join\(dataDir, 'config\.json'\)/.test(src));
  assert.ok(!/SERVABLE_MEDIA_ROOTS/.test(src));
  // the route refuses before it looks at the file in any way
  const i = src.indexOf("app.get('/api/flow/serve-folder-file'");
  const route = src.slice(i, i + 6000);
  const check = route.indexOf('if (!isServableMediaPath(filePath)) {');
  assert.ok(check !== -1);
  assert.match(route.slice(check, check + 220), /res\.status\(403\)\.send\('Ruta no permitida'\);\s*return;/);
  // between reading the asked path and refusing it there is only the «no path» answer: the disk is not looked at
  const read = route.indexOf("let filePath = String(req.query.filePath || '').trim();");
  assert.ok(read !== -1 && read < check);
  const gap = route.slice(read, check);
  assert.ok(gap.length < 400, String(gap.length));
  assert.ok(!/\bfsp?\.|sendFile\(|createReadStream\(/.test(gap));
});
