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
      `  ${d('data/ok.png')}  `,
      // a file whose own name has a «%» in it is that file (nothing is decoded: the web server already did, once)
      d('data/100%25 real.png'),
      // (so «%00» in a name is three letters of a name — a file that is not there —, not the null character)
      d('data/ok.png%00'),
      d('data/sub/../ok.png'),
      // a name that merely starts like the secret file's is another file
      d('data/configuracion.json'),
      d('data/config.jsonl'),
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
      d('data/sub/../Config.json'),
      // a copy beside it (a save cut half way leaves config.json.tmp.<pid>…)
      d('data/config.json.tmp.4242'),
      d('data/Config.JSON.bak'),
      d('data/config.json.png'),
      // through a folder whose NAME carries an address code: for the disk «a%2Fb» is one folder, and «..» leaves it
      d('data/a%2Fb/../config.json'),
      d('data/a%2Fb/../Config.json'),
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
    // a folder whose name carries «%2F»: it exists, and going «..» from it is going up ONE level, as the disk does
    fs.mkdirSync(path.join(t.proj, 'data', 'com~apple~CloudDocs%2Fa%2Fb'), { recursive: true });
    for (const p of [
      // (the old check undid the codes again, saw «data/com~apple~CloudDocs/a/b/../../../fuera/…» — inside data/ —
      // and let the route open what the text really names: a file outside every served folder)
      d('data/com~apple~CloudDocs%2Fa%2Fb/../../../fuera/secreto.txt'),
      d('data/com~apple~CloudDocs%2Fa%2Fb/../../.env'),
      // a text that only becomes a path when its codes are undone is not a path
      encodeURIComponent(d('data/ok.png')),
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
      d('data/\0/ok.png'),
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
  // the route refuses before it looks at the file in any way, and goes on with the path that was checked
  const i = src.indexOf("app.get('/api/flow/serve-folder-file'");
  const route = src.slice(i, i + 40000);
  const check = route.indexOf('const servableFilePath = isServableMediaPath.resolve(filePath);');
  assert.ok(check !== -1);
  assert.match(route.slice(check, check + 320), /if \(!servableFilePath\) \{[\s\S]*?res\.status\(403\)\.send\('Ruta no permitida'\);\s*return;\s*\}/);
  assert.match(route.slice(check, check + 700), /\n    filePath = servableFilePath;\n/);
  // between reading the asked path and refusing it there is only the «no path» answer: the disk is not looked at
  const read = route.indexOf("let filePath = String(req.query.filePath || '').trim();");
  assert.ok(read !== -1 && read < check);
  const gap = route.slice(read, check);
  assert.ok(gap.length < 400, String(gap.length));
  assert.ok(!/\bfsp?\.|sendFile\(|createReadStream\(/.test(gap));
  // the path the route ends up with (it swaps it for siblings on the way) is checked again before it is opened: once
  // before the quick iCloud path, once before the ordinary one
  const again = [...route.matchAll(/if \(refuseIfNotServable\((\w+)\)\) return;/g)].map((m) => m[1]);
  assert.deepEqual(again, ['filePath', 'resolvedFilePath']);
  const quick = route.indexOf("if (filePath.includes('com~apple~CloudDocs') && directMime) {");
  assert.ok(quick > route.indexOf('if (refuseIfNotServable(filePath)) return;'));
  const ordinary = route.indexOf('const resolvedFilePath = path.resolve(filePath);');
  assert.equal(route.slice(ordinary).split('\n')[1].trim(), 'if (refuseIfNotServable(resolvedFilePath)) return;');
  // after the last check nothing swaps the path again
  assert.ok(!/\n\s+filePath = /.test(route.slice(ordinary, route.indexOf('sendFile(resolvedFilePath', ordinary))));
});

test('servable.thePathThatIsCheckedIsThePathToOpen', () => {
  const t = makeTree();
  try {
    const d = (rel: string) => path.join(t.proj, rel);
    // one absolute path, with no «..» and no «~» left in it, for the route to use from then on
    assert.equal(t.check.resolve('data/sub/../ok.png'), d('data/ok.png'));
    assert.equal(t.check.resolve(`  ${d('data/hook-blocks/doc-1/../doc-1/vista.mp4')} `), d('data/hook-blocks/doc-1/vista.mp4'));
    assert.equal(t.check.resolve('~/.huellas-runtime/clip.mp4'), path.join(t.home, '.huellas-runtime', 'clip.mp4'));
    // a link inside a served folder is not swapped for where it leads (an iCloud path stays as the app writes it)…
    fs.symlinkSync(d('data/ok.png'), d('data/atajo.png'));
    assert.equal(t.check.resolve(d('data/atajo.png')), d('data/atajo.png'));
    // …and it is the text as it came that is resolved: «%2F» is a letter of a name, never a slash
    fs.mkdirSync(d('data/a%2Fb'), { recursive: true });
    fs.writeFileSync(d('data/a%2Fb/dentro.png'), 'x');
    assert.equal(t.check.resolve(d('data/a%2Fb/dentro.png')), d('data/a%2Fb/dentro.png'));
    assert.equal(t.check.resolve(d('data/a%2Fb/../ok.png')), d('data/ok.png'));
    // accents stay as the caller wrote them (a name read from the disk comes decomposed), and it is the same file
    const nfd = d('data/Canción.png').normalize('NFD');
    fs.writeFileSync(nfd, 'x');
    assert.equal(t.check.resolve(nfd), nfd);
    assert.equal(t.check.resolve(nfd.normalize('NFC')), nfd.normalize('NFC'));
    // refused: '' — and the yes/no answer says the same
    for (const p of [d('data/config.json'), d('data/a%2Fb/../config.json'), d('data/a%2Fb/../../.env'), '/etc/passwd', '', null]) {
      assert.equal(t.check.resolve(p), '');
      assert.equal(t.check(p), false);
    }
    assert.equal(t.check(d('data/ok.png')), true);
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});
