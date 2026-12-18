import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface FileCounts {
  jsonClone: number;
  structuredClone: number;
  pushGithub: number;
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);

// Baseline counts per src/ file (relative POSIX paths).
// Current scan: JSON.parse(JSON.stringify(activeDoc = 0 files, structuredClone(activeDoc = 0 files,
// pushDocumentariesToGitHub( = 6 total occurrences in src/ including its definition.
const BASELINE: Record<string, { jsonClone: number; structuredClone: number; pushGithub: number }> = {
  // P5 (12/18/2026): the five whole-list GitHub pushes that exist today; no deep copy of activeDoc anywhere
  'src/App.tsx': { jsonClone: 0, structuredClone: 0, pushGithub: 5 },
};

function collectSourceFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
      out.push(rel);
    }
  }
  return out;
}

function countOccurrences(source: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = source.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function countPushGithubCalls(source: string): number {
  let count = 0;
  const lines = source.split(/\r?\n/);
  const callRegex = /\bpushDocumentariesToGitHub\s*\(/g;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue;
    }

    callRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = callRegex.exec(line)) !== null) {
      const prefix = line.slice(0, match.index);
      // Exclude function definitions (e.g. function / export async function) and trailing line comments.
      if (/\bfunction\s+$/.test(prefix)) continue;
      if (/\basync\s+$/.test(prefix)) continue;
      if (prefix.includes('//')) continue;
      count += 1;
    }
  }

  return count;
}

function scanFile(absPath: string): FileCounts {
  const source = fs.readFileSync(absPath, 'utf8');
  return {
    jsonClone: countOccurrences(source, 'JSON.parse(JSON.stringify(activeDoc'),
    structuredClone: countOccurrences(source, 'structuredClone(activeDoc'),
    pushGithub: countPushGithubCalls(source),
  };
}

function formatBaselineEntry(relPath: string, counts: FileCounts): string {
  return `  '${relPath}': { jsonClone: ${counts.jsonClone}, structuredClone: ${counts.structuredClone}, pushGithub: ${counts.pushGithub} },`;
}

test('src/ ratchet: no increases in activeDoc clones or pushDocumentariesToGitHub calls', () => {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(currentDir, '..', '..');
  const srcDir = path.join(repoRoot, 'src');

  assert.equal(fs.existsSync(srcDir), true, `Expected src directory at ${srcDir}`);

  const files = collectSourceFiles(srcDir, repoRoot).sort();
  const violations: string[] = [];

  for (const relPath of files) {
    const counts = scanFile(path.join(repoRoot, relPath));
    const hasAny = counts.jsonClone > 0 || counts.structuredClone > 0 || counts.pushGithub > 0;
    const baseline = BASELINE[relPath];

    if (!baseline) {
      if (hasAny) {
        violations.push(
          [
            `New file not in BASELINE: ${relPath}`,
            `  Found: jsonClone=${counts.jsonClone}, structuredClone=${counts.structuredClone}, pushGithub=${counts.pushGithub}`,
            `  Remove the usage or, if intentional, add to BASELINE:`,
            formatBaselineEntry(relPath, counts),
          ].join('\n'),
        );
      }
      continue;
    }

    const metrics: Array<keyof FileCounts> = ['jsonClone', 'structuredClone', 'pushGithub'];
    for (const metric of metrics) {
      if (counts[metric] > baseline[metric]) {
        violations.push(
          [
            `Ratchet regression in ${relPath} (${metric}): baseline=${baseline[metric]}, actual=${counts[metric]}`,
            `  Suggested BASELINE entry if reviewed and approved:`,
            formatBaselineEntry(relPath, counts),
          ].join('\n'),
        );
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `Sync ratchet check failed with ${violations.length} violation(s):\n\n${violations.join('\n\n')}`,
  );
});
