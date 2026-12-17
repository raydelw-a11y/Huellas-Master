/**
 * The normalizer id (sync plan §2.10, P2.1 design §7 L3): a short hash of the client normalizer's source and of every
 * file it imports (relative imports, followed recursively), so a tab's normalized copy is compared with the server's
 * own normalization only when both run the same code. The server computes it from its checkout at boot; from P2.2a
 * the browser bundle gets the same value through Vite's `define` (`_clientBuild` carries it). A file that cannot be
 * read makes the id `unknown`, which matches nothing. Node only (fs); no import.meta.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const NORMALIZER_ENTRY = 'src/sync/core/clientNormalize.ts';
const EXTS = ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'];
const IMPORT_RE = /\b(?:import|export)\s[^'"`;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function resolveRel(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const ext of EXTS) {
    const p = base + ext;
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/** The files of the normalizer's import graph, relative to `root`, sorted. */
export function normalizerFiles(root) {
  const seen = new Set();
  const stack = [path.resolve(root, NORMALIZER_ENTRY)];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2];
      if (!spec || /\.(png|jpe?g|svg|css|gif|webp)$/i.test(spec)) continue;
      const next = resolveRel(file, spec);
      if (next) stack.push(next);
    }
  }
  return [...seen].map((f) => path.relative(root, f).split(path.sep).join('/')).sort();
}

/** `n1-<12 hex>`: sha256 over each file's path and bytes, in path order; `unknown` when a file cannot be read. */
export function normalizerId(root) {
  const files = normalizerFiles(root);
  if (!files) return 'unknown';
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, rel));
    } catch {
      return 'unknown';
    }
    h.update(rel);
    h.update('\0');
    h.update(bytes);
    h.update('\0');
  }
  return `n1-${h.digest('hex').slice(0, 12)}`;
}

/** The normalizer id a `_clientBuild` string declares (`…;n=<id>;…`), or undefined. */
export function normalizerIdOfClientBuild(clientBuild) {
  if (typeof clientBuild !== 'string') return undefined;
  const m = /(?:^|;)\s*n=([\w-]{1,40})\s*(?:;|$)/.exec(clientBuild);
  return m ? m[1] : undefined;
}
