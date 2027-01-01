import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARCHIVE_CONTAIN_FOREGROUND_SCALE,
  ARCHIVE_CONTAIN_MAX_ZOOM,
  ARCHIVE_CONTAIN_PAN_MAX,
  ARCHIVE_CONTAIN_PAN_MIN,
  buildArchiveContainZoompanExprs,
  buildArchivePreparedFilterComplex,
  parseFfmpegImageDims,
  shouldUseBlurredBackdropForArchive,
} from '../server/archiveBrollFraming';

test('shouldUseBlurredBackdropForArchive: exact 16:9 and rounding fill screen; 16:10, 3:2, 4:3, 1:1, portrait and ultrawide use contain+blur', () => {
  // Exact 16:9 and tiny rounding (1366x768 = 1.7786) -> cover
  assert.equal(shouldUseBlurredBackdropForArchive(1920, 1080, 3840, 2160), false);
  assert.equal(shouldUseBlurredBackdropForArchive(3840, 2160, 3840, 2160), false);
  assert.equal(shouldUseBlurredBackdropForArchive(1366, 768, 3840, 2160), false);

  // Skeptic #1: 16:10 (1600x1000, -10% vs 16:9) MUST NOT crop -> contain over blurred self
  assert.equal(shouldUseBlurredBackdropForArchive(1600, 1000, 3840, 2160), true);
  assert.equal(shouldUseBlurredBackdropForArchive(1850, 1000, 3840, 2160), true); // 1.85:1 (+4%)
  assert.equal(shouldUseBlurredBackdropForArchive(1200, 1600, 3840, 2160), true); // 3:4 portrait
  assert.equal(shouldUseBlurredBackdropForArchive(1080, 1920, 3840, 2160), true); // 9:16 vertical
  assert.equal(shouldUseBlurredBackdropForArchive(1000, 1000, 3840, 2160), true); // 1:1 square
  assert.equal(shouldUseBlurredBackdropForArchive(1600, 1200, 3840, 2160), true); // 4:3 classic photo
  assert.equal(shouldUseBlurredBackdropForArchive(1500, 1000, 3840, 2160), true); // 3:2 classic photo
  assert.equal(shouldUseBlurredBackdropForArchive(3000, 1000, 3840, 2160), true); // 3:1 panorama

  // Invalid dimensions -> false (caller fails closed on invalid probe)
  assert.equal(shouldUseBlurredBackdropForArchive(0, 1080, 3840, 2160), false);
  assert.equal(shouldUseBlurredBackdropForArchive(-100, 1080, 3840, 2160), false);
  assert.equal(shouldUseBlurredBackdropForArchive(NaN, 1080, 3840, 2160), false);
});

test('parseFfmpegImageDims handles normal images and EXIF 90/270-degree rotated portraits', () => {
  const normal = `Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 1920x1080 [SAR 1:1 DAR 16:9], 25 fps`;
  assert.deepEqual(parseFfmpegImageDims(normal), { width: 1920, height: 1080 });

  const rotatedDisplayMatrix = [
    `Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 4000x3000, 25 fps`,
    `    Side data:`,
    `      displaymatrix: rotation of -90.00 degrees`,
  ].join('\n');
  assert.deepEqual(parseFfmpegImageDims(rotatedDisplayMatrix), { width: 3000, height: 4000 });
  assert.equal(shouldUseBlurredBackdropForArchive(3000, 4000, 3840, 2160), true);

  const rotatedTag = [
    `Stream #0:0: Video: mjpeg, yuvj420p, 1600x1200`,
    `      rotate          : 270`,
  ].join('\n');
  assert.deepEqual(parseFfmpegImageDims(rotatedTag), { width: 1200, height: 1600 });
});

test('buildArchivePreparedFilterComplex preserves RGBA alpha, uses 88% even dims, is idempotent, and safe motion never clips edges', () => {
  const res = buildArchivePreparedFilterComplex(1200, 1600, 3840, 2160, 'yuv420p');
  assert.equal(res.mode, 'contain');
  assert.equal(res.fgMaxW % 2, 0);
  assert.equal(res.fgMaxH % 2, 0);
  assert.equal(res.fgMaxW, Math.round(3840 * ARCHIVE_CONTAIN_FOREGROUND_SCALE) & ~1);
  assert.equal(res.fgMaxH, Math.round(2160 * ARCHIVE_CONTAIN_FOREGROUND_SCALE) & ~1);
  assert.match(res.filterComplex, /gblur=sigma=7/);
  assert.match(res.filterComplex, /format=rgba\[fg\]/);
  assert.match(res.filterComplex, /overlay=x=\(main_w-overlay_w\)\/2:y=\(main_h-overlay_h\)\/2:format=auto/);

  // Raydel 01/01 2:35 PM + Skeptic #2: gentle zoom + pan over 88% foreground MUST NEVER clip any edge!
  const fgMargin = (1 - ARCHIVE_CONTAIN_FOREGROUND_SCALE) / 2; // 0.06
  const maxTravel = 1 - 1 / ARCHIVE_CONTAIN_MAX_ZOOM; // ~0.0566
  const maxViewportEdgeInset = maxTravel * ARCHIVE_CONTAIN_PAN_MAX; // ~0.0368
  assert.ok(maxViewportEdgeInset < fgMargin - 0.02, 'gentle zoom+pan must keep >=2% blurred margin on every side');
  assert.ok(ARCHIVE_CONTAIN_PAN_MIN > 0 && ARCHIVE_CONTAIN_PAN_MAX < 1);
  for (const m of ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down']) {
    const exprs = buildArchiveContainZoompanExprs(m, 'P');
    assert.match(exprs.zExpr, /1\.06|0\.06/);
    assert.match(exprs.xExpr, /iw-iw\/zoom/);
  }
  // Raydel 01/01 3:04 PM: route maps (disableZoom=true or motion='static') MUST stay completely still (zoom 1.0, zero pan)
  const routeStatic = buildArchiveContainZoompanExprs('zoom_in', 'P', { disableZoom: true });
  assert.equal(routeStatic.zExpr, `'1.0'`);
  assert.equal(routeStatic.xExpr, `'iw/2-(iw/zoom/2)'`);
  assert.equal(routeStatic.yExpr, `'ih/2-(ih/zoom/2)'`);

  // Second pass on already-prepared 3840x2160 stays cover (no double-shrink or double-blur)
  const secondPass = buildArchivePreparedFilterComplex(3840, 2160, 3840, 2160, 'yuv420p');
  assert.equal(secondPass.mode, 'cover');
  assert.doesNotMatch(secondPass.filterComplex, /gblur/);
});
