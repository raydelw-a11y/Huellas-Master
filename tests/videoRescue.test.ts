// Unit tests for temporary MP4 rescue copy & structured save diagnostics (Skeptic's recommendation for Vids/Flow).
// Run: npx tsx --test tests/videoRescue.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  currentRssMB,
  formatVideoSaveErrorLog,
  removeVideoRescueCopy,
  saveVideoRescueCopy,
} from '../server/videoRescue';

test('saveVideoRescueCopy persists exact MP4 bytes, reports rssMB, and removeVideoRescueCopy cleans up only when asked', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-rescue-'));
  try {
    const payload = Buffer.alloc(1024 * 64, 0x33);
    payload.write('\x00\x00\x00\x18ftypmp42', 0, 'latin1');

    const rescue = saveVideoRescueCopy(tmp, '29_Clip/Vids bad:name.mp4', payload);
    assert.ok(fs.existsSync(rescue.rescuePath));
    assert.equal(rescue.bytes, payload.length);
    assert.ok(rescue.rssMB > 0);
    assert.ok(currentRssMB() > 0);
    assert.deepEqual(fs.readFileSync(rescue.rescuePath), payload);
    assert.ok(path.basename(rescue.rescuePath).startsWith('resguardo_'));
    assert.ok(path.basename(rescue.rescuePath).endsWith('.mp4'));

    const err = new RangeError('boom');
    const logObj = formatVideoSaveErrorLog(
      {
        context: 'saveChecked',
        fileName: '29_Clip_Vids.mp4',
        bytes: rescue.bytes,
        rssMB: rescue.rssMB,
        lastStep: 'save-asset',
        rescuePath: rescue.rescuePath,
        extra: { clip: 29 },
      },
      err
    );
    assert.equal(logObj.fileName, '29_Clip_Vids.mp4');
    assert.equal(logObj.bytes, payload.length);
    assert.equal(logObj.rssMB, rescue.rssMB);
    assert.equal(logObj.lastStep, 'save-asset');
    assert.equal(logObj.rescuePath, rescue.rescuePath);
    assert.equal(logObj.clip, 29);
    assert.match(String(logObj.stack), /RangeError: boom/);

    // Cleanup removes temp file cleanly and tolerates double-remove / empty string
    removeVideoRescueCopy(rescue.rescuePath);
    assert.equal(fs.existsSync(rescue.rescuePath), false);
    removeVideoRescueCopy(rescue.rescuePath);
    removeVideoRescueCopy('');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('saveChecked and /api/flow/save-asset-to-folder keep rescue copy on failure and remove only after success', () => {
  const prodSrc = fs.readFileSync(path.join(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  assert.ok(prodSrc.includes('saveVideoRescueCopy('), 'saveChecked must write rescue copy before processing');
  const saveAssetIdx = prodSrc.indexOf("const saved = await saveAsset(root, subFolder");
  const removeIdx = prodSrc.indexOf('removeVideoRescueCopy(rescuePath);', saveAssetIdx);
  assert.ok(saveAssetIdx > 0 && removeIdx > saveAssetIdx, 'saveChecked must remove rescue copy only after saveAsset succeeds');
  assert.ok(prodSrc.includes('__videoSaveDiag'), 'saveChecked must attach bytes/rssMB/lastStep/rescuePath on error');

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('saveVideoRescueCopy('), 'save-asset-to-folder must write rescue copy for videos');
  const routeIdx = serverSrc.indexOf("app.post('/api/flow/save-asset-to-folder'");
  const nextRouteIdx = serverSrc.indexOf("app.post('/api/project/export-organized-package'", routeIdx);
  const routeSlice = serverSrc.slice(routeIdx, nextRouteIdx > routeIdx ? nextRouteIdx : routeIdx + 6000);
  const lockIdx = routeSlice.indexOf('withClipLifecycleLock(');
  const rmServerIdx = routeSlice.indexOf('removeVideoRescueCopy(rescuePath);');
  assert.ok(lockIdx > 0 && rmServerIdx > lockIdx, 'save-asset-to-folder must remove rescue copy only after runSave succeeds');
  assert.ok(routeSlice.includes('formatVideoSaveErrorLog('), 'save-asset-to-folder must log bytes/rssMB/lastStep/rescuePath/stack');
});
