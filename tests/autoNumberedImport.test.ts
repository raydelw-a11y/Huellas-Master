import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAutoNumberedImport } from '../server/autoNumberedImport';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('only the importer\'s own mark counts', () => {
  assert.equal(isAutoNumberedImport({ capcutImport: { autoNumber: true } }), true);
  assert.equal(isAutoNumberedImport({ capcutImport: { autoNumber: false } }), false);
  assert.equal(isAutoNumberedImport({ capcutImport: { autoNumber: 'YES' } }), false);
  assert.equal(isAutoNumberedImport({ capcutImport: { folder: 'x' } }), false);
  assert.equal(isAutoNumberedImport({ autoNumber: true }), false);
  assert.equal(isAutoNumberedImport({}), false);
  assert.equal(isAutoNumberedImport(null), false);
  assert.equal(isAutoNumberedImport(undefined), false);
});

/**
 * Every place where server.ts looks for a clip's VIDEO by the number its file name starts with asks first whether
 * the documentary's numbers are the importer's. A new search by number added without that question fails here.
 */
test('server.ts never looks for a clip\'s video by number without asking first', () => {
  const lines = fs.readFileSync(path.join(HERE, '..', 'server.ts'), 'utf8').split('\n');
  const byNumber = /new RegExp\(`\^(?:\(\?:\(\?:clip\||Clip\[ _-\]0\*\$\{)/;
  const sites = lines.map((l, i) => (byNumber.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.ok(sites.length >= 10, `se esperaban al menos 10 búsquedas por número y hay ${sites.length}`);
  for (const i of sites) {
    const before = lines.slice(Math.max(0, i - 12), i + 1).join('\n');
    assert.ok(/clipFilesAreNotNumbered\(/.test(before), `server.ts:${i + 1} busca un clip por número sin preguntar antes`);
  }
});
