import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVerticalSideSafeCheckJson,
  runVerticalSideSafeCheck,
} from '../server/verticalQualityChecks';

test('parseVerticalSideSafeCheckJson: parses flagged left/right margins and clean pass', () => {
  const flagged = parseVerticalSideSafeCheckJson(
    JSON.stringify({
      ok: true,
      flagged: true,
      severity: 'alta',
      worstLeftPct: 2.8,
      worstRightPct: 4.1,
      worstLeftText: 'LINFORD 1912',
      worstRightText: 'SURVIVORS',
      altaCount: 3,
      mediaCount: 1,
    })
  );
  assert.ok(flagged);
  assert.equal(flagged.flagged, true);
  assert.equal(flagged.severity, 'alta');
  assert.equal(flagged.warnings.length, 1);
  assert.match(flagged.warnings[0], /izquierda 2\.8 %/);
  assert.match(flagged.warnings[0], /derecha 4\.1 %/);

  const clean = parseVerticalSideSafeCheckJson(
    JSON.stringify({
      ok: true,
      flagged: false,
      severity: 'ok',
      worstLeftPct: 8.4,
      worstRightPct: 14.2,
      altaCount: 0,
      mediaCount: 0,
    })
  );
  assert.ok(clean);
  assert.equal(clean.flagged, false);
  assert.equal(clean.warnings.length, 0);

  assert.equal(parseVerticalSideSafeCheckJson('not json'), null);
});

test('runVerticalSideSafeCheck: skips safely (non-blocking) when video or binary is absent', async () => {
  const res = await runVerticalSideSafeCheck('/tmp/non-existent-vertical-video-12345.mp4');
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(res.flagged, false);
  assert.equal(res.warnings.length, 0);
});
