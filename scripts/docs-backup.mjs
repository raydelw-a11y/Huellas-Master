#!/usr/bin/env node
// Named backup of the documentaries: npm run docs:backup -- <label>
// Asks the running server (POST /api/docs/backup). When the server is down, copies the live file of the MAIN
// checkout (found through git, even when run from a worktree) into the same backup folder
// (~/Library/Application Support/HuellasMaster/doc-backups/), with its sha256 in a sidecar file.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const label = process.argv.slice(2).join(' ').trim() || 'manual';
const port = Number(process.env.PORT || 4200);

async function viaServer() {
  const res = await fetch(`http://127.0.0.1:${port}/api/docs/backup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function mainCheckoutDir() {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
  // The common dir of a normal repository is <main checkout>/.git
  if (path.basename(common) !== '.git') throw new Error(`unexpected git dir ${common}`);
  return path.dirname(common);
}

function directCopy() {
  const main = mainCheckoutDir();
  const src = path.join(main, 'data', 'documentaries.json');
  const text = fs.readFileSync(src, 'utf8');
  const list = JSON.parse(text);
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${src} is not a non-empty list`);
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  const root =
    String(process.env.HUELLAS_STORE_DIR || '').trim() ||
    path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
  const cleaned =
    label
      .normalize('NFKD')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'manual';
  // Automatic labels are pruned; a hand-made backup never uses them.
  const safe = ['boot', 'auto', 'daily'].includes(cleaned) ? `named-${cleaned}` : cleaned;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
  const dir = path.join(root, 'doc-backups');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${stamp}-${safe}.json.gz`);
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(text, 'utf8')));
  fs.renameSync(tmp, target);
  fs.writeFileSync(
    target.replace(/\.json\.gz$/, '.meta.json'),
    JSON.stringify({ source: src, checkout: main, sha256, docs: list.length, at: new Date().toISOString() }, null, 2)
  );
  return { file: target, docs: list.length, sha256 };
}

try {
  const r = await viaServer();
  console.log(
    `[docs:backup] ${r.docs} documentales -> ${r.file}${r.health && r.health !== 'ok' ? ` (archivo: ${r.health})` : ''}`
  );
} catch (err) {
  console.warn(`[docs:backup] El servidor no respondió (${err.message}); copia directa del archivo de la carpeta principal.`);
  const r = directCopy();
  console.log(`[docs:backup] ${r.docs} documentales -> ${r.file} (sha256 ${r.sha256.slice(0, 12)})`);
}
