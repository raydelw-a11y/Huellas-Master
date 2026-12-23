// 12/22/2026: a file a caller sends is saved only inside the documentaries' folders (server/docFolderWrites.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  describeFolderWriteRefusal,
  diskNameOf,
  isPlainFileName,
  makeDocFolderWriteCheck,
  parseExtraDocFolderRoots,
} from '../../server/docFolderWrites';

// The documentaries' folders as they are on the Mac today (12/22/2026), under a home made for the test: the same
// path from the home down, the same names — spaces, parentheses, accents, «|», «—», an apostrophe.
const VIDEOS_REL = ['Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTube', 'Huellas de la Humanidad', 'Videos'];
const DOC_FOLDERS = [
  'Video 36 Anne Bonny and Mary Read',
  'Prueba',
  'Prueba Inglés',
  'Video 35 1715 Treasure Fleet (Havana to Florida)',
  'Reel 66 El día cero tras las Torres Gemelas | Manhattan 2001',
  'Video 77 — La Penicilina',
  "Video 90 O'Brien's Tower & Co",
];
const SUBFOLDERS = ['01_Guion_y_SEO', '02_Audio', '03_Miniaturas', '04_Referencias', '05_Clips_Video', '06_Video_Final'];

function makeHome() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-guardar-')));
  const home = path.join(base, 'Users', 'alguien');
  const youtube = path.join(home, ...VIDEOS_REL.slice(0, 4));
  const videos = path.join(home, ...VIDEOS_REL);
  for (const d of DOC_FOLDERS) fs.mkdirSync(path.join(videos, d, '05_Clips_Video'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'proyecto', 'server'), { recursive: true });
  fs.mkdirSync(path.join(base, 'proyecto', 'data'), { recursive: true });
  const check = makeDocFolderWriteCheck({ roots: [youtube] });
  return { base, home, youtube, videos, check };
}

test('docFolderWrites.theDocumentariesFoldersOfTodayKeepWorking', () => {
  const t = makeHome();
  try {
    for (const d of DOC_FOLDERS) {
      const root = path.join(t.videos, d);
      assert.equal(t.check.why(root), '', d);
      assert.equal(t.check.resolve(root), root, d);
      for (const sub of [...SUBFOLDERS, 'Versiones', 'Viral Clips', 'Tráileres']) {
        const dest = t.check.target(root, sub);
        assert.deepEqual(dest, { why: '', root, dir: path.join(root, sub) }, `${d} / ${sub}`);
      }
      // …and a file really lands there, in a subfolder that did not exist yet
      const dest = t.check.target(root, '02_Audio');
      fs.mkdirSync(dest.dir, { recursive: true });
      fs.writeFileSync(path.join(dest.dir, 'Canción_01.mp3'), 'x');
      assert.equal(fs.readFileSync(path.join(root, '02_Audio', 'Canción_01.mp3'), 'utf8'), 'x');
    }
    // no subfolder: the documentary's folder itself
    const prueba = path.join(t.videos, 'Prueba');
    assert.deepEqual(t.check.target(prueba), { why: '', root: prueba, dir: prueba });
    assert.deepEqual(t.check.target(prueba, '  '), { why: '', root: prueba, dir: prueba });
    // written a little differently, the same folder: a slash at the end, doubled slashes, «.» and «..» that stay inside
    for (const same of [`${prueba}/`, prueba.replace('/Videos/', '/Videos//'), `${prueba}/./`, `${prueba}/05_Clips_Video/..`, `  ${prueba}  `]) {
      assert.equal(t.check.resolve(same), prueba, same);
    }
    // accents written the other way (as the disk lists them) and other capitals (the disk ignores them): allowed, and
    // handed back as the caller wrote them
    const ingles = path.join(t.videos, 'Prueba Inglés');
    assert.equal(t.check.resolve(ingles.normalize('NFD')), ingles.normalize('NFD'));
    assert.equal(t.check.resolve(ingles.normalize('NFC')), ingles.normalize('NFC'));
    const otherCaps = prueba.replace('0YouTube', '0youtube');
    if (fs.existsSync(otherCaps)) assert.equal(t.check.resolve(otherCaps), otherCaps);
    // a documentary whose folder does not exist yet (it is created on the first save), and the folders above it
    assert.equal(t.check.why(path.join(t.videos, 'Video 91 Uno nuevo (2027)')), '');
    assert.equal(t.check.target(path.join(t.videos, 'Video 91 Uno nuevo (2027)'), '05_Clips_Video').why, '');
    assert.equal(t.check.why(t.videos), '');
    assert.equal(t.check.why(t.youtube), '');
    assert.equal(t.check.why(path.join(t.youtube, 'Oscar Tells History', 'Videos', 'Episode 1')), '');
    // a folder whose own name carries «%2F» or «%2e%2e» is just a folder with that name
    assert.equal(t.check.why(path.join(t.videos, 'a%2Fb', '05_Clips_Video')), '');
    assert.equal(t.check.why(path.join(t.videos, '%2e%2e', 'x')), '');
  } finally {
    fs.rmSync(t.base, { recursive: true, force: true });
  }
});

test('docFolderWrites.nothingIsSavedAnywhereElse', () => {
  const t = makeHome();
  try {
    const prueba = path.join(t.videos, 'Prueba');
    const outside: Array<[unknown, string]> = [
      [path.join(t.home, 'Library', 'LaunchAgents'), 'programs that start with the Mac'],
      [path.join(t.home, 'Library'), ''],
      [t.home, ''],
      [path.join(t.base, 'proyecto'), 'the server\'s own code'],
      [path.join(t.base, 'proyecto', 'server'), ''],
      [path.join(t.base, 'proyecto', 'data'), ''],
      [path.join(t.home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'), 'the rest of iCloud'],
      [path.join(t.home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTube-otra'), 'a name that only starts the same'],
      [path.join(t.home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTubeX', 'Videos'), ''],
      ['/', ''],
      ['/etc', ''],
      ['/tmp', ''],
      [os.tmpdir(), ''],
      [t.base, ''],
      // in and out again
      [`${prueba}/../../../../LaunchAgents`, ''],
      [`${t.youtube}/..`, ''],
      [`${t.videos}/a%2Fb/../../../../..`, ''],
      [`${t.youtube}/../0YouTube/../../../LaunchAgents`, ''],
      // not a path of the disk
      ['../../Library', 'relative'],
      ['.', ''],
      ['data', ''],
      ['server', ''],
      ['Prueba', ''],
      ['~/Library/LaunchAgents', '«~» is not expanded'],
      [`~${prueba}`, ''],
      [encodeURIComponent(prueba), 'codes are never undone'],
      [`${prueba}\0`, ''],
      [`${prueba}\0/x`, ''],
      ['', ''],
      ['   ', ''],
      [null, ''],
      [undefined, ''],
      [42, ''],
      [{ toString: () => { throw new Error('x'); } }, ''],
    ];
    for (const [p] of outside) {
      let label = '';
      try {
        label = JSON.stringify(String(p));
      } catch {
        label = '(objeto raro)';
      }
      assert.notEqual(t.check.why(p), '', label);
      assert.equal(t.check.resolve(p), '', label);
      assert.deepEqual({ ...t.check.target(p, '05_Clips_Video'), why: '' }, { why: '', root: '', dir: '' }, label);
      assert.notEqual(t.check.target(p, '05_Clips_Video').why, '', label);
    }
    // the reason says which kind
    assert.equal(t.check.why('data'), 'ruta relativa');
    assert.equal(t.check.why(''), 'sin carpeta');
    assert.equal(t.check.why(path.join(t.home, 'Library', 'LaunchAgents')), 'fuera de las carpetas de los documentales');

    // the subfolder is judged too: «..» from the top folder leaves it; from a documentary's folder it stays inside
    assert.equal(t.check.target(t.youtube, '..').why, 'subcarpeta: fuera de las carpetas de los documentales');
    assert.equal(t.check.target(prueba, '..').why, '');
    assert.equal(t.check.target(prueba, '..').dir, t.videos);
    assert.notEqual(t.check.target(prueba, '../../../../../LaunchAgents').why, '');
    assert.notEqual(t.check.target(prueba, 'x\0y').why, '');

    // links: a folder of the documentaries that is really a link to somewhere else is that somewhere else
    fs.symlinkSync(path.join(t.home, 'Library', 'LaunchAgents'), path.join(t.videos, 'Atajo'));
    fs.symlinkSync(path.join(t.home, 'Library', 'LaunchAgents'), path.join(prueba, '04_Referencias'));
    fs.symlinkSync(path.join(t.base, 'no-existe', 'todavia'), path.join(t.videos, 'Roto'));
    assert.notEqual(t.check.why(path.join(t.videos, 'Atajo')), '');
    assert.notEqual(t.check.why(path.join(t.videos, 'Atajo', 'nuevo', 'mas')), '');
    assert.notEqual(t.check.target(prueba, '04_Referencias').why, '');
    assert.notEqual(t.check.why(path.join(t.videos, 'Roto')), '');
    assert.notEqual(t.check.why(path.join(t.videos, 'Roto', 'x')), '');
    // …and a link that stays inside is fine; so is a link from outside that leads in (it is the folder it leads to)
    fs.symlinkSync(prueba, path.join(t.videos, 'Atajo a Prueba'));
    assert.equal(t.check.why(path.join(t.videos, 'Atajo a Prueba', '05_Clips_Video')), '');
    fs.symlinkSync(prueba, path.join(t.base, 'entrada'));
    assert.equal(t.check.why(path.join(t.base, 'entrada')), '');
    // nothing was created while judging
    assert.ok(!fs.existsSync(path.join(t.home, 'Library', 'LaunchAgents', '05_Clips_Video')));
    assert.deepEqual(fs.readdirSync(path.join(t.home, 'Library', 'LaunchAgents')), []);
    assert.ok(!fs.existsSync(path.join(t.videos, 'Video 91 Uno nuevo (2027)')));
  } finally {
    fs.rmSync(t.base, { recursive: true, force: true });
  }
});

test('docFolderWrites.theOwnersExtraFoldersAndTheChecksAround', () => {
  // HUELLAS_DOC_FOLDER_ROOTS: absolute folders only, never the whole disk
  assert.deepEqual(parseExtraDocFolderRoots('/Volumes/Disco/Videos:/Users/a/Movies/Huellas/'), ['/Volumes/Disco/Videos', '/Users/a/Movies/Huellas']);
  assert.deepEqual(parseExtraDocFolderRoots(' /a/b : : relativa:./x:../y:/:/a/b:/a/../c '), ['/a/b', '/c']);
  for (const nothing of ['', '   ', undefined, null, ':', 'solo-un-nombre', '/']) assert.deepEqual(parseExtraDocFolderRoots(nothing), []);
  // a check with no usable folder allows nothing; one with an extra folder allows that one too
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-guardar-')));
  try {
    for (const roots of [[], [''], ['/'], ['relativa'], [null as any], undefined as any]) {
      assert.notEqual(makeDocFolderWriteCheck({ roots }).why(path.join(base, 'x')), '', JSON.stringify(roots));
    }
    const extra = path.join(base, 'Disco', 'Videos');
    fs.mkdirSync(extra, { recursive: true });
    const check = makeDocFolderWriteCheck({ roots: ['/no/existe/en/este/disco', `${extra}/`] });
    assert.equal(check.why(path.join(extra, 'Video 1', '05_Clips_Video')), '');
    assert.notEqual(check.why(path.join(base, 'Disco')), '');
    assert.equal(check.why('/no/existe/en/este/disco/Video 2'), '');
    // the name the disk gives: links followed, what does not exist yet left as written
    fs.symlinkSync(extra, path.join(base, 'enlace'));
    assert.equal(diskNameOf(path.join(base, 'enlace', 'nuevo', 'x.mp4')), path.join(extra, 'nuevo', 'x.mp4'));
    assert.equal(diskNameOf(extra), extra);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  // a file's name is one plain name
  for (const ok of ['Clip_7_4K.mp4', 'Canción_01.mp3', '@Ref_Anne.png', '.oculto', 'a..b']) assert.equal(isPlainFileName(ok), true, ok);
  for (const bad of ['', '.', '..', 'a/b', '../x', '/abs', 'x\0y', null, undefined]) assert.equal(isPlainFileName(bad), false, String(bad));
});

test('docFolderWrites.aRefusalLeavesOneClearLineWithWhatWasAsked', () => {
  const line = describeFolderWriteRefusal('save-asset-to-folder', 'fuera de las carpetas de los documentales', {
    folderPath: '/Users/alguien/Library/LaunchAgents',
    subFolder: '05_Clips_Video',
    fileName: 'Clip_7_4K.mp4',
  });
  assert.equal(
    line,
    '[GuardarEnCarpeta] save-asset-to-folder: NO se guardó (fuera de las carpetas de los documentales). ' +
      'Carpeta pedida: "/Users/alguien/Library/LaunchAgents" · subcarpeta: "05_Clips_Video" · archivo: "Clip_7_4K.mp4"'
  );
  // one line whatever is asked: line breaks are written out, long texts are cut, odd values do not break it
  const odd = describeFolderWriteRefusal('ruta\nrara <x>', 'p\nq', { folderPath: `a\nb\r"c"${'x'.repeat(2000)}`, subFolder: undefined, fileName: { toString: () => { throw new Error('x'); } } });
  assert.ok(!/[\r]/.test(odd));
  assert.equal(odd.split('\n').length, 2, 'only the reason given by the server may carry a break');
  assert.ok(odd.length < 900, String(odd.length));
  assert.ok(odd.startsWith('[GuardarEnCarpeta] rutararax: NO se guardó ('));
  assert.ok(odd.includes('subcarpeta: "" · archivo: ""'));
});

test('docFolderWrites.theRoutesThatSaveJudgeTheFolderBeforeTouchingTheDisk', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const routeOf = (head: string) => {
    const i = src.indexOf(head);
    assert.ok(i !== -1, head);
    const end = src.indexOf('\napp.', i + 10);
    return src.slice(i, end === -1 ? i + 20000 : end);
  };
  const cases: Array<[string, RegExp]> = [
    ["app.post('/api/flow/save-video-to-folder'", /const dest = docFolderWrites\.target\(askedRoot, resolvedSub\);/],
    ["app.post('/api/flow/save-asset-to-folder'", /const dest = docFolderWrites\.target\(askedRoot, resolvedSub\);/],
    ["app.post('/api/flow/keep-thumbnail-version'", /const thumbsDest = docFolderWrites\.target\(root, '03_Miniaturas'\);/],
    ["app.post('/api/project/export-organized-package'", /const packageDest = docFolderWrites\.target\(String\(folderPath\)\.trim\(\)\);/],
  ];
  for (const [head, judged] of cases) {
    const route = routeOf(head);
    const at = route.search(judged);
    assert.ok(at !== -1, head);
    // refused → the line in the log, 403, and out
    assert.match(route.slice(at, at + 520), /refuseFolderWrite\(res, '[\w-]+', [\s\S]*?\);\s*return;\s*\}/, head);
    // nothing is created or written before the folder is judged…
    const before = route.slice(0, at);
    assert.ok(!/ensureDocumentarySubfolders\(|mkdirSync\(|writeFileSync\(|writeBufferAtomicallyToDir\(|keepThumbnailVersion\(|renameSync\(|copyFileSync\(/.test(before), head);
    // …and afterwards the route works with the judged folders, never again with the one that was asked for
    const after = route.slice(at + 60);
    assert.ok(!/path\.join\(askedRoot|ensureDocumentarySubfolders\(askedRoot|path\.join\(root, '03_Miniaturas'\)|String\(folderPath\)\.trim\(\);\s*ensureDocumentarySubfolders/.test(after), head);
  }
  for (const head of ["app.post('/api/flow/save-video-to-folder'", "app.post('/api/flow/save-asset-to-folder'"]) {
    const route = routeOf(head);
    assert.match(route, /const resolvedRoot = dest\.root;\s*ensureDocumentarySubfolders\(resolvedRoot\);\s*const targetDir = dest\.dir;/, head);
    assert.match(route, /if \(dest\.why \|\| !isPlainFileName\(safeName\)\) \{/, head);
  }
  // the folders that may be written: iCloud's 0YouTube, the exporter's test folder beside the store, and the owner's
  // own list — not the project, not a temporary folder
  const made = src.slice(src.indexOf('const docFolderWrites = makeDocFolderWriteCheck({'), src.indexOf('function refuseFolderWrite('));
  assert.match(
    made,
    /roots: \[\s*path\.join\(os\.homedir\(\), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTube'\),\s*path\.join\(HUELLAS_STORE_ROOT, 'carpetas-de-prueba'\),\s*\.\.\.parseExtraDocFolderRoots\(ENV_DOC_FOLDER_ROOTS\),\s*\],/
  );
  // (nothing of the project's own folder — not its code, not its data, not data/projects — and no temporary folder:
  // a file saved inside the project would sit among the files the type check and the build read)
  assert.ok(!/process\.cwd\(\)|tmpdir|'\/tmp'/.test(made.replace(/\/\/.*$/gm, '')));

  // the two routes that rename or overwrite inside a folder the caller names are judged the same way
  const orphan = routeOf("app.post('/api/flow/orphan-clip-assign'");
  const judgedAt = orphan.indexOf("const clipsDest = askedRoot ? docFolderWrites.target(askedRoot, '05_Clips_Video') : null;");
  assert.ok(judgedAt !== -1);
  assert.ok(!/renameSync\(|writeFileSync\(|assignOrphanClipVideoOnDisk\(/.test(orphan.slice(0, judgedAt)));
  assert.match(orphan, /const fromName = rec \? String\(rec\.from \?\? ''\) : '';\s*if \(!rec \|\| !isPlainFileName\(fromName\) \|\| fs\.existsSync\(path\.join\(clipsDir, fromName\)\)\) \{/);
  assert.match(orphan, /const parkedName = `_sin_clip_\$\{fromName\.replace\(\/\^_\+\/, ''\)\}`;/);
  assert.ok(!orphan.includes('String(rec.from)'));
  const zoom = routeOf("app.post('/api/flow/repair-choppy-zoom'");
  const zoomAt = zoom.indexOf("const zoomWhy = !/\\.mp4$/i.test(sourceMp4) ? 'no es un .mp4' : docFolderWrites.why(path.dirname(sourceMp4));");
  assert.ok(zoomAt !== -1);
  assert.ok(!/copyFileSync\(|renameSync\(|writeFileSync\(|execFile\(|spawn\(/.test(zoom.slice(0, zoomAt)));
  // the name a parked file gets is one name of the clips' folder whatever the log says
  for (const from of ['../../../x.plist', '..', '.', '', 'a/b', '/abs/x', 'x\0y']) assert.equal(isPlainFileName(from), false, JSON.stringify(from));
  for (const from of ['07_Gemini_clip_4K.mp4', '__raro.mp4', 'Clip 7 (2).mp4']) {
    assert.equal(isPlainFileName(from), true, from);
    assert.equal(path.dirname(path.join('/carpeta/05_Clips_Video', `_sin_clip_${from.replace(/^_+/, '')}`)), '/carpeta/05_Clips_Video');
  }
});
