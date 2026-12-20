#!/usr/bin/env node
// npm run docs -- update-main [--owner "<sesión>"] [--dry-run] [--backup-unknown]
//
// Brings the main folder (the checkout the Mac's server runs from) to origin/main without losing local work.
// 12/19/2026: sessions moved it with `git reset origin/main` (mixed), which moves HEAD and leaves the working files as
// they were: the tracked data files then show as "modified" (older copies nobody wrote) and the next
// `git merge --ff-only` refuses. This does by itself what the owner's routine does by hand (CLAUDE.md §9):
//   1. takes the publishing turn (~/claude/tools/claude-lock) and releases it at the end, also when interrupted;
//   2. refuses, touching nothing, when: code is modified; anything is staged; HEAD is not an ancestor of origin/main;
//      an untracked file would be overwritten;
//   3. every modified data file (all of them when HEAD already is origin/main, as a reset leaves it; else the ones the
//      fast-forward touches): the two documentaries.json always go through `docs import-foreign` and are restored only
//      with exit 0 and /api/status.docStore.outcome on/off/fallback (rule 9.6); any other file only when its bytes are
//      origin/main's or an older committed version (a stale copy). Bytes git never had are local work: it stops (or,
//      with --backup-unknown, keeps a copy in Application Support/HuellasMaster/foreign/ first);
//   4. right before touching anything, checks again that no file changed meanwhile and the store is still fine;
//   5. git merge --ff-only <that origin/main commit>, and checks HEAD == it.
// Never stash, never reset, never -X theirs. Exit 0 = up to date; 2 = the turn is another session's; 3 = refused.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const eq = args.find((a) => a.startsWith(`${n}=`));
  if (eq) return eq.slice(n.length + 1);
  const i = args.indexOf(n);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : undefined;
};
const DRY = flag('--dry-run');
const BACKUP_UNKNOWN = flag('--backup-unknown');
const OWNER = (opt('--owner') || `update-main (${process.env.USER || 'sesión'} ${process.pid})`).replace(/[|\n\r]|\s—\s/g, ' ');
const LOCK = path.join(os.homedir(), 'claude', 'tools', 'claude-lock');
const FOREIGN = path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'foreign');
const DOC_FILES = new Set(['data/documentaries.json', 'docs/data/documentaries.json']);
// written by the app or copied by the build; code is everything else
const DATA_PREFIXES = ['data/', 'docs/data/', 'docs/tts-files/'];
const DATA_EXACT = new Set(['docs/index.html']);
const isData = (p) => DATA_EXACT.has(p) || DATA_PREFIXES.some((x) => p.startsWith(x));
const say = (m) => console.log(`[update-main] ${m}`);

// the checkout the command runs in (npm run docs runs from the folder it is called in)
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
/** git with literal pathspecs; raw output (callers split it themselves) */
const gitRaw = (...a) =>
  execFileSync('git', ['--literal-pathspecs', ...a], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const git = (...a) => gitRaw(...a).trim();
const gitRun = (...a) => spawnSync('git', ['--literal-pathspecs', ...a], { cwd: ROOT, encoding: 'utf8' });
const zList = (out) => out.split('\0').filter(Boolean);

let lockTaken = false;
let finishing = false;
function releaseLock() {
  if (!lockTaken) return true;
  lockTaken = false;
  const r = spawnSync(LOCK, ['release', OWNER], { cwd: ROOT, encoding: 'utf8' });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  say(out || `claude-lock release: código ${r.status}`);
  return r.status === 0;
}
function finish(code) {
  if (finishing) return;
  finishing = true;
  const released = releaseLock();
  process.exit(code === 0 && !released ? 3 : code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => finish(3));

/** git blob id of the bytes on disk ('' when missing; '?' when it is not a regular file) */
function diskBlob(p) {
  let st;
  try {
    st = fs.lstatSync(path.join(ROOT, p));
  } catch {
    return '';
  }
  if (!st.isFile()) return '?';
  return git('hash-object', '--', p);
}
function blobAt(rev, p) {
  const r = gitRun('rev-parse', '--verify', '--quiet', `${rev}:${p}`);
  return r.status === 0 ? r.stdout.trim() : '';
}
/** the blob ids this path had in the last commits that touched it (one git call) */
function committedBlobs(rev, p, depth = 300) {
  const out = git('log', `-${depth}`, '--format=', '--raw', '--no-abbrev', rev, '--', p);
  const set = new Set();
  for (const line of out.split('\n')) {
    const m = line.match(/^:\d+ \d+ ([0-9a-f]{40}) ([0-9a-f]{40}) /);
    if (m) {
      set.add(m[1]);
      set.add(m[2]);
    }
  }
  return set;
}

async function storeOutcome() {
  try {
    const r = await fetch('http://127.0.0.1:4200/api/status', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return '';
    const j = await r.json();
    return String(j?.docStore?.outcome || '');
  } catch {
    return '';
  }
}

/** porcelain -z entries: [{x, y, p}] (a rename/copy also gives its source path as a second entry) */
function statusEntries() {
  const parts = zList(gitRaw('status', '--porcelain=v1', '-z', '--untracked-files=no'));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    const e = { x: s[0], y: s[1], p: s.slice(3) };
    out.push(e);
    if (e.x === 'R' || e.x === 'C') out.push({ x: e.x, y: e.y, p: parts[++i] });
  }
  return out;
}

/**
 * The Mac's server serves dist/index.html and the sessions publish from their own worktrees (docs/index.html only):
 * without this copy localhost kept the page of the last build made in this folder (12/19/2026: 7:34 PM build while
 * GitHub Pages had 11:18 PM). The page is one file; the previous one is kept beside it.
 */
function syncServedPage() {
  try {
    const pub = path.join(ROOT, 'docs', 'index.html');
    const served = path.join(ROOT, 'dist', 'index.html');
    if (fs.existsSync(pub) && fs.existsSync(path.dirname(served))) {
      const a = fs.readFileSync(pub);
      const b = fs.existsSync(served) ? fs.readFileSync(served) : Buffer.alloc(0);
      if (!a.equals(b)) {
        if (b.length) fs.writeFileSync(`${served}.anterior`, b);
        fs.writeFileSync(`${served}.tmp`, a);
        fs.renameSync(`${served}.tmp`, served);
        const ver = (a.toString('utf8').match(/app-build-version" content="(\d+)/) || [])[1] || '?';
        say(`  página de localhost al día: dist/index.html = docs/index.html (versión ${ver}; la anterior en dist/index.html.anterior)`);
      }
    }
  } catch (err) {
    say(`  no se pudo poner al día dist/index.html: ${err?.message || err}`);
  }
}

async function main() {
  if (!DRY) {
    if (!fs.existsSync(LOCK)) {
      say(`falta ${LOCK}: sin turno no se toca la carpeta`);
      process.exit(3);
    }
    const r = spawnSync(LOCK, ['take', OWNER, 'poner la carpeta principal al día con origin/main'], { cwd: ROOT, encoding: 'utf8' });
    if (r.status === 1) {
      say(`el turno lo tiene otra sesión: ${(r.stdout || '').trim()}`);
      process.exit(2);
    }
    if (r.status !== 0) {
      say(`claude-lock take falló (código ${r.status}${r.signal ? `, ${r.signal}` : ''}): ${(r.stderr || r.error?.message || '').trim()}`);
      process.exit(3);
    }
    lockTaken = true;
    say(`turno tomado (${OWNER})`);
  } else say('--dry-run: sin turno, no se cambia nada');

  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') {
    say('la carpeta no está en la rama main: no se toca');
    return finish(3);
  }
  git('fetch', '--quiet', 'origin', 'main');
  // one fixed commit for the whole run: origin/main may move meanwhile
  const target = git('rev-parse', 'origin/main^{commit}');
  const head = git('rev-parse', 'HEAD');
  if (head !== target && gitRun('merge-base', '--is-ancestor', head, target).status !== 0) {
    const own = git('log', '--oneline', `${target}..${head}`).split('\n').filter(Boolean);
    say(`HEAD (${head.slice(0, 9)}) no es antecesor de origin/main (${target.slice(0, 9)}): tiene ${own.length} commit(s) propios`);
    own.slice(0, 10).forEach((l) => say(`  ${l}`));
    say('súbelos o decide antes: no se toca nada');
    return finish(3);
  }

  const entries = statusEntries();
  // 12/20/2026: a session that compiled and published from this folder leaves its files "modified" against an older
  // HEAD with exactly origin/main's bytes: those are not work in progress. A file counts as already published when
  // its bytes on disk are the target's and its index entry is HEAD's or the target's.
  const indexBlob = (p) => (git('ls-files', '-s', '--', p).split(/\s+/)[1] || '');
  const published = new Set(
    entries
      .filter((e) => {
        const t = blobAt(target, e.p);
        if (!t || diskBlob(e.p) !== t) return false;
        const ix = indexBlob(e.p);
        return ix === t || ix === blobAt(head, e.p);
      })
      .map((e) => e.p)
  );
  const staged = entries.filter((e) => e.x !== ' ' && e.x !== '?' && !published.has(e.p));
  if (staged.length) {
    say('hay cambios añadidos al índice (git add) en la carpeta: no se toca nada');
    staged.slice(0, 20).forEach((e) => say(`  ${e.x}${e.y} ${e.p}`));
    return finish(3);
  }
  const code = entries.filter((e) => !isData(e.p) && !published.has(e.p));
  if (code.length) {
    say('hay código modificado en la carpeta (otra sesión a medias): no se toca nada');
    code.slice(0, 20).forEach((e) => say(`  ${e.x}${e.y} ${e.p}`));
    return finish(3);
  }
  const incoming = new Set(head === target ? [] : zList(gitRaw('diff', '--name-only', '-z', head, target)));
  let untrackedToMove = [];
  // the fast-forward's files; after a reset (HEAD already is origin/main) the two documentaries.json and the stale
  // copies of committed files. Data the app writes on this Mac and the fast-forward does not touch is left as it is.
  const modified = [...new Set(entries.map((e) => e.p))];
  const isStale = (p) => {
    const d = diskBlob(p);
    return !!d && d !== '?' && d !== blobAt(target, p) && committedBlobs(target, p).has(d);
  };
  const blocking = modified.filter((p) =>
    published.has(p) && !DOC_FILES.has(p) ? true : head === target ? DOC_FILES.has(p) || isStale(p) : incoming.has(p)
  );
  const leftAlone = modified.filter((p) => !blocking.includes(p));
  if (head !== target) {
    const added = new Set(zList(gitRaw('diff', '--name-only', '-z', '--diff-filter=A', head, target)));
    const untracked = zList(gitRaw('ls-files', '--others', '-z')).filter((p) => added.has(p));
    // 12/20/2026: the server writes a public copy (docs/data/viral_clips_*.json) before pushing it, so a new one is
    // untracked here until the fast-forward brings the same bytes: that one is set aside (a copy is kept) and the
    // fast-forward writes it again. Untracked files with other bytes are local work: they stop it (or are kept and set
    // aside with --backup-unknown).
    const same = untracked.filter((p) => diskBlob(p) === blobAt(target, p));
    const other = untracked.filter((p) => !same.includes(p));
    if (other.length && !BACKUP_UNKNOWN) {
      say('hay archivos sin seguimiento que origin/main trae como nuevos, con otro contenido: no se toca nada');
      other.slice(0, 20).forEach((p) => say(`  ${p}`));
      say('revísalos o repite con --backup-unknown (guarda una copia en foreign/ antes)');
      return finish(3);
    }
    untrackedToMove = untracked.map((p) => ({ p, same: same.includes(p) }));
  }
  if (head === target && !blocking.length) {
    say(`ya está al día (${head.slice(0, 9)})${leftAlone.length ? `; ${leftAlone.length} archivo(s) de datos propios de esta Mac, sin tocar` : ''}`);
    if (!DRY) syncServedPage();
    return finish(0);
  }

  const plan = [];
  const unknown = [];
  for (const p of blocking) {
    const disk = diskBlob(p);
    const inTarget = blobAt(target, p);
    if (DOC_FILES.has(p)) plan.push({ p, disk, how: 'import-foreign' });
    else if (published.has(p)) plan.push({ p, disk, how: isData(p) ? 'igual-que-origin' : 'código ya publicado (igual que origin)' });
    else if (disk === inTarget) plan.push({ p, disk, how: 'igual-que-origin' });
    else if (disk && disk !== '?' && committedBlobs(target, p).has(disk)) plan.push({ p, disk, how: 'version-vieja' });
    else unknown.push({ p, disk });
  }
  say(`${head.slice(0, 9)} → ${target.slice(0, 9)}: ${incoming.size} archivo(s) cambian, ${blocking.length} por resolver`);
  plan.forEach((x) => say(`  ${x.p}: ${x.how}`));
  unknown.forEach((x) => say(`  ${x.p}: ${x.disk ? 'contenido que git no tiene (trabajo local sin subir)' : 'borrado en el disco'}`));
  if (unknown.length && !BACKUP_UNKNOWN) {
    say('no se toca nada: revisa esos archivos o repite con --backup-unknown (guarda una copia en foreign/ antes)');
    return finish(3);
  }
  untrackedToMove.forEach((x) => say(`  ${x.p}: sin seguimiento, ${x.same ? 'igual que el que trae origin (se aparta y el avance lo vuelve a escribir)' : 'con otro contenido (se guarda en foreign/ y se aparta)'}`));
  if (DRY) {
    say(head === target ? 'se pondrían al día esos archivos' : `se avanzaría a ${target.slice(0, 9)}`);
    return finish(0);
  }

  // documentaries.json: rule 9.6, never restored unless import-foreign exits 0 AND the store outcome is on/off/fallback
  const docs = plan.filter((x) => x.how === 'import-foreign');
  for (const x of docs) {
    const r = spawnSync('npm', ['run', '-s', 'docs', '--', 'import-foreign', x.p], { cwd: ROOT, encoding: 'utf8' });
    const text = r.status === 0 ? r.stdout : `${r.stderr || ''}\n${r.stdout || ''}`;
    const last = String(text || r.error?.message || r.signal || '').trim().split('\n').slice(-1)[0] || '';
    say(`  import-foreign ${x.p}: código ${r.status} · ${last.slice(0, 160)}`);
    if (r.status !== 0) {
      say('import-foreign no terminó con 0: no se restaura (regla 9.6). Pregunta al dueño.');
      return finish(3);
    }
  }
  const checkOutcome = async () => {
    const outcome = await storeOutcome();
    if (!['on', 'off', 'fallback'].includes(outcome)) {
      say(`/api/status.docStore.outcome = "${outcome || 'sin respuesta'}": no se restaura (regla 9.6). Pregunta al dueño.`);
      return false;
    }
    say(`  almacén: ${outcome}`);
    return true;
  };
  if (docs.length && !(await checkOutcome())) return finish(3);
  if (unknown.length) {
    fs.mkdirSync(FOREIGN, { recursive: true });
    const dir = fs.mkdtempSync(path.join(FOREIGN, `update-main-${Date.now()}-`));
    for (const x of unknown) {
      const dst = path.join(dir, x.p);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (x.disk === '') fs.writeFileSync(`${dst}.BORRADO`, 'el archivo no estaba en el disco\n');
      else if (x.disk === '?') fs.writeFileSync(`${dst}.NO-ARCHIVO`, 'no era un archivo normal (enlace o carpeta): no se copia\n');
      else fs.copyFileSync(path.join(ROOT, x.p), dst, fs.constants.COPYFILE_EXCL);
    }
    say(`  copia de los archivos desconocidos en ${dir}`);
  }

  // last look before touching anything: nothing changed meanwhile, and the store still allows it
  const all = [...plan, ...unknown];
  const moved = all.filter((x) => diskBlob(x.p) !== x.disk);
  if (moved.length) {
    say(`cambiaron mientras tanto: ${moved.map((x) => x.p).join(', ')}. No se toca nada; repite.`);
    return finish(3);
  }
  const planned = new Set(all.map((x) => x.p));
  if (
    git('rev-parse', 'HEAD') !== head ||
    statusEntries().some((e) => !planned.has(e.p) && (!isData(e.p) || (e.x !== ' ' && e.x !== '?')))
  ) {
    say('la carpeta cambió mientras tanto (HEAD, índice o código): no se toca nada; repite.');
    return finish(3);
  }
  if (docs.length && !(await checkOutcome())) return finish(3);

  // files the target still has take its bytes; files it removed go back to HEAD's so the fast-forward removes them
  const toTarget = all.filter((x) => blobAt(target, x.p)).map((x) => x.p);
  const toHead = all.filter((x) => !blobAt(target, x.p) && blobAt(head, x.p)).map((x) => x.p);
  if (toTarget.length) git('checkout', target, '--', ...toTarget);
  if (toHead.length) git('checkout', head, '--', ...toHead);
  if (untrackedToMove.length) {
    fs.mkdirSync(FOREIGN, { recursive: true });
    const dir = fs.mkdtempSync(path.join(FOREIGN, `update-main-sin-seguimiento-${Date.now()}-`));
    for (const x of untrackedToMove) {
      const src = path.join(ROOT, x.p);
      const dst = path.join(dir, x.p);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(src);
    }
    say(`  ${untrackedToMove.length} archivo(s) sin seguimiento apartados (copia en ${dir})`);
  }
  if (head !== target) {
    const m = gitRun('merge', '--ff-only', '--quiet', target);
    if (m.status !== 0) {
      say(`git merge --ff-only se negó: ${(m.stderr || m.stdout || '').trim().slice(0, 400)}`);
      say(`los archivos de datos ya quedaron como en ${target.slice(0, 9)} (con sus copias si eran desconocidos)`);
      return finish(3);
    }
  }
  const now = git('rev-parse', 'HEAD');
  const touched = new Set([...incoming, ...all.map((x) => x.p)]);
  const left = statusEntries().filter((e) => touched.has(e.p) || !isData(e.p) || (e.x !== ' ' && e.x !== '?'));
  if (now !== target || left.length) {
    say(`HEAD quedó en ${now.slice(0, 9)} (esperado ${target.slice(0, 9)}); siguen modificados: ${left.map((e) => e.p).join(', ') || 'nada'}`);
    return finish(3);
  }
  say(`al día: ${now.slice(0, 9)} (= origin/main)`);
  syncServedPage();
  if (leftAlone.length) say(`  ${leftAlone.length} archivo(s) de datos propios de esta Mac, sin tocar (el avance no los cambia)`);
  return finish(0);
}

main().catch((err) => {
  say(`error: ${err?.message || err}`);
  finish(3);
});
