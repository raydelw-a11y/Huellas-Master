import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPendingReplace, keepCopyOut, replaceMarkerFor } from '../../server/geminiProduction.ts';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gprod-replace-'));
}

test('12/17: a rejected video stays in the folder (a copy goes to «rechazados») until the new one is saved', () => {
  const root = tmp();
  const clipsDir = path.join(root, '05_Clips_Video');
  const rejectDir = path.join(root, 'rechazados');
  fs.mkdirSync(clipsDir);
  const old = '115_Imagen_puerto_4K.mp4';
  fs.writeFileSync(path.join(clipsDir, old), 'old video');
  const marker = replaceMarkerFor(clipsDir, old)!;
  assert.ok(marker);
  assert.equal(keepCopyOut(path.join(clipsDir, old), rejectDir), true);
  assert.ok(fs.existsSync(path.join(clipsDir, old)), 'the documentary still points at a file that exists');
  assert.equal(fs.readdirSync(rejectDir).length, 1, 'the copy for comparing');
  assert.equal(isPendingReplace(marker, clipsDir, old), true, 'a stop or restart here: the clip is redone, its video is still there');

  // the new video saved under the same name (same initial image): a new mtime, no longer pending
  const later = new Date(Date.now() + 5_000);
  fs.writeFileSync(path.join(clipsDir, old), 'new video');
  fs.utimesSync(path.join(clipsDir, old), later, later);
  assert.equal(isPendingReplace(marker, clipsDir, old), false);

  // a new video under another name: the old one is removed by the save; nothing pending either
  fs.unlinkSync(path.join(clipsDir, old));
  assert.equal(isPendingReplace(marker, clipsDir, '115_Imagen_nueva_4K.mp4'), false);
  assert.equal(isPendingReplace(marker, clipsDir, old), false);
  assert.equal(isPendingReplace(undefined, clipsDir, old), false);
  assert.equal(replaceMarkerFor(clipsDir, 'missing.mp4'), undefined);
  fs.rmSync(root, { recursive: true, force: true });
});
