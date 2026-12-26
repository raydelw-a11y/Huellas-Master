import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { hookProxyKey, oldHookProxyKey } from '../server/hookProxyKey';

const old = (file: string, ms: number, size: number) => crypto.createHash('sha1').update(`${file}|${ms}|${size}`).digest('hex').slice(0, 20);
const FILE = '/Videos/Construcción/05_Clips_Video/07_Año_4K.mp4';

test('the name does not change when iCloud gives the file back without the thousandths, nor with the other form of the accents', () => {
  assert.equal(hookProxyKey(FILE.normalize('NFC'), 1797385877160.4, 900), hookProxyKey(FILE.normalize('NFD'), 1797385877000, 900));
});

test('another take of the scene (another date or another size) has another name', () => {
  assert.notEqual(hookProxyKey(FILE, 1797385877000, 900), hookProxyKey(FILE, 1797385878000, 900));
  assert.notEqual(hookProxyKey(FILE, 1797385877000, 900), hookProxyKey(FILE, 1797385877000, 901));
});

test('a copy made before, with the thousandths in its name, is found, in either form of the accents', () => {
  const made = new Set([old(FILE.normalize('NFC'), 1797385877160, 900)]);
  assert.equal(oldHookProxyKey(FILE.normalize('NFD'), 1797385877000, 900, made), [...made][0]);
  assert.equal(oldHookProxyKey(FILE, 1797385877000, 901, made), null);
  assert.equal(oldHookProxyKey(FILE, 1797385877000, 900, new Set()), null);
});
