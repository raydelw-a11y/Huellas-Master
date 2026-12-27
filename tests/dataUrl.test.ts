// Unit tests for parseBase64DataUrl (zero regex over large base64 bodies, >18 MB MP4) and stack-trace logging guards.
// Run: npx tsx --test tests/dataUrl.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseBase64DataUrl } from '../server/dataUrl';

test('parseBase64DataUrl parses MIME, optional params, empty MIME and rejects invalid inputs', () => {
  const mp4 = parseBase64DataUrl('data:video/mp4;base64,AAAAIGZ0eXBtcDQy');
  assert.deepEqual(mp4, { header: 'video/mp4', mime: 'video/mp4', base64: 'AAAAIGZ0eXBtcDQy' });

  const withParam = parseBase64DataUrl('data:Audio/MPEG;charset=utf-8;base64,SUQz');
  assert.deepEqual(withParam, { header: 'Audio/MPEG;charset=utf-8', mime: 'audio/mpeg', base64: 'SUQz' });

  const emptyMime = parseBase64DataUrl('data:;base64,QUJD');
  assert.deepEqual(emptyMime, { header: '', mime: '', base64: 'QUJD' });

  assert.equal(parseBase64DataUrl(''), null);
  assert.equal(parseBase64DataUrl(null), null);
  assert.equal(parseBase64DataUrl('https://example.com/a.mp4'), null);
  assert.equal(parseBase64DataUrl('data:video/mp4;base64,'), null);
  assert.equal(parseBase64DataUrl('data:text/plain,hello;base64,AAAA'), null);
  assert.equal(parseBase64DataUrl('data:video/mp4,no-base64-marker'), null);
});

test('parseBase64DataUrl handles >18 MB MP4 payloads without regex backtracking or RangeError', () => {
  const rawBytes = 19 * 1024 * 1024; // 19 MB raw (~25.3 MB base64)
  const buf = Buffer.alloc(rawBytes, 0x42);
  buf.write('\x00\x00\x00\x18ftypmp42', 0, 'latin1');
  const dataUrl = `data:video/mp4;base64,${buf.toString('base64')}`;

  const parsed = parseBase64DataUrl(dataUrl);
  assert.ok(parsed, 'must parse 19 MB MP4 data URL');
  assert.equal(parsed.mime, 'video/mp4');
  assert.ok(parsed.base64.length > 25_000_000);
  const head = Buffer.from(parsed.base64.slice(0, 64), 'base64');
  assert.equal(head.slice(4, 8).toString('latin1'), 'ftyp');
});

test('server/geminiProduction.ts and server.ts use parseBase64DataUrl and log err.stack via formatVideoSaveErrorLog on save failures', () => {
  const prodSrc = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  assert.ok(!/\.match\(\/\^data:\[\^,\]\*\?;base64,\(\.\+\)\$\/s\)/.test(prodSrc), 'legacy base64 regex removed from geminiProduction.ts');
  assert.ok(prodSrc.includes('[GeminiProd] saveChecked video failed:'));
  assert.ok(prodSrc.includes('formatVideoSaveErrorLog('));

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(!/\.match\(\/\^data:\[\^;,\]\*;base64,\(\.\+\)\$\/s\)/.test(serverSrc), 'legacy base64 regex removed from /api/music/convert-to-mp3');
  assert.ok(serverSrc.includes('[save-asset-to-folder] failed:'));
  assert.ok(serverSrc.includes('formatVideoSaveErrorLog('));

  const rescueSrc = fs.readFileSync(path.join(process.cwd(), 'server/videoRescue.ts'), 'utf8');
  assert.ok(rescueSrc.includes('stack: e?.stack || String(err)'));
});
