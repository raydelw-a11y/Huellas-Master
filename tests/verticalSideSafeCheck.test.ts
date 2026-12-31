import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVerticalSideSafeCheckJson,
  runVerticalSideSafeCheck,
} from '../server/verticalQualityChecks';

test('parseVerticalSideSafeCheckJson: parses flagged left/right margins with timestamp, clean pass, and rejects framesChecked=0', () => {
  const flagged = parseVerticalSideSafeCheckJson(
    JSON.stringify({
      ok: true,
      flagged: true,
      framesChecked: 12,
      severity: 'alta',
      worstLeftPct: 2.8,
      worstRightPct: 4.1,
      worstLeftText: 'LINFORD 1912',
      worstRightText: 'SURVIVORS',
      altaCount: 3,
      mediaCount: 1,
      violations: [{ t: 14.5, text: 'LINFORD 1912', side: 'left', severity: 'alta' }],
    })
  );
  assert.ok(flagged);
  assert.equal(flagged.flagged, true);
  assert.equal(flagged.severity, 'alta');
  assert.equal(flagged.firstViolationSec, 14.5);
  assert.equal(flagged.warnings.length, 1);
  assert.match(flagged.warnings[0], /izquierda 2\.8 %/);
  assert.match(flagged.warnings[0], /derecha 4\.1 %/);

  const clean = parseVerticalSideSafeCheckJson(
    JSON.stringify({
      ok: true,
      flagged: false,
      framesChecked: 10,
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

  // Skeptic R1 #2: framesChecked === 0 MUST return null (skipped) instead of clean pass!
  assert.equal(
    parseVerticalSideSafeCheckJson(JSON.stringify({ ok: true, flagged: false, framesChecked: 0 })),
    null
  );
  assert.equal(parseVerticalSideSafeCheckJson('not json'), null);
});

test('runVerticalSideSafeCheck: skips safely (non-blocking) when video or binary is absent', async () => {
  const res = await runVerticalSideSafeCheck('/tmp/non-existent-vertical-video-12345.mp4');
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(res.flagged, false);
  assert.equal(res.warnings.length, 0);
});
