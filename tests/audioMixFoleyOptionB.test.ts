// Tests for Option B foley auto-levelling (src/utils/audioMix.ts, 12/29/2026)
// Verified thresholds and real Video 36 measurements from Sound Engineer.
// Run: npx tsx --test tests/audioMixFoleyOptionB.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLEY_NORM_MAX_GAIN_DB,
  FOLEY_NORM_MIN_GAIN_DB,
  FOLEY_NORM_PEAK_ALLOWANCE_DB,
  FOLEY_NORM_QUIET_START_LUFS,
  FOLEY_NORM_SILENCE_LUFS,
  FOLEY_REFERENCE_LUFS,
  computeFoleyNormGainDb,
  foleyMaxPositiveGainForLufs,
} from '../src/utils/audioMix';

test('Option B constants match Sound Engineer specification', () => {
  assert.equal(FOLEY_REFERENCE_LUFS, -22);
  assert.equal(FOLEY_NORM_MAX_GAIN_DB, 15);
  assert.equal(FOLEY_NORM_QUIET_START_LUFS, -48);
  assert.equal(FOLEY_NORM_SILENCE_LUFS, -62);
  assert.equal(FOLEY_NORM_MIN_GAIN_DB, -12);
  assert.equal(FOLEY_NORM_PEAK_ALLOWANCE_DB, 6);
});

test('Real Video 36 cases confirmed by Sound Engineer', () => {
  // Cañonazo / huracán fuerte (#73 v4)
  assert.equal(computeFoleyNormGainDb({ lufs: -18.2, peakDb: -2.8 }), -3.8);
  // Tope inferior fuerte
  assert.equal(computeFoleyNormGainDb({ lufs: -8.0, peakDb: -0.5 }), -12);
  // Exact reference loudness
  assert.equal(computeFoleyNormGainDb({ lufs: -22.0, peakDb: -6.0 }), 0);
  // Transiente protegido por pico (#171): 6 - 0.2 = +5.8
  assert.equal(computeFoleyNormGainDb({ lufs: -27.9, peakDb: 0.2 }), 5.8);
  // Mar / cubierta mediana (#51)
  assert.equal(computeFoleyNormGainDb({ lufs: -33.8, peakDb: -10.1 }), 11.8);
  // Sala tranquila en tope (#104 v5 / #384)
  assert.equal(computeFoleyNormGainDb({ lufs: -47.6, peakDb: -25.1 }), 15);
  // Mitad de rampa (#71 v3): 15 * (-50.5 + 62) / 14 = 12.3214 -> 12.32
  assert.equal(computeFoleyNormGainDb({ lufs: -50.5, peakDb: -25.7 }), 12.32);
  // Casi silencio con suspiros (#343 orig): 15 * (-52.5 + 62) / 14 = 10.1786 -> 10.18
  assert.equal(computeFoleyNormGainDb({ lufs: -52.5, peakDb: -37.9 }), 10.18);
  // Cama clonada oculta (-60 LUFS): 15 * (-60 + 62) / 14 = 2.1429 -> 2.14
  assert.equal(computeFoleyNormGainDb({ lufs: -60.0, peakDb: -45.0 }), 2.14);
  // Silencio / B-roll
  assert.equal(computeFoleyNormGainDb({ lufs: -62.0, peakDb: -50.0 }), 0);
  assert.equal(computeFoleyNormGainDb({ lufs: -70.0, peakDb: -70.0 }), 0);
  assert.equal(computeFoleyNormGainDb({ lufs: -90.0, peakDb: -90.0 }), 0);
  // Peak allowance caps even inside the quiet ramp (-55 LUFS -> ramp 7.5 dB, peak 0 -> +6.0 dB)
  assert.equal(computeFoleyNormGainDb({ lufs: -55.0, peakDb: 0.0 }), 6);
});

test('Linear quiet ramp is strictly monotonic and handles invalid inputs safely', () => {
  assert.equal(computeFoleyNormGainDb(null), 0);
  assert.equal(computeFoleyNormGainDb(undefined), 0);
  assert.equal(computeFoleyNormGainDb({ lufs: NaN, peakDb: -10 }), 0);
  assert.equal(computeFoleyNormGainDb({ lufs: Infinity, peakDb: -10 }), 0);
  assert.equal(computeFoleyNormGainDb({ lufs: -Infinity, peakDb: -10 }), 0);

  // Ramp rolls off monotonically from -48 to -62 LUFS with no sudden step
  let prevEff = -Infinity;
  for (let lufs = -62; lufs <= -48; lufs += 1) {
    const gain = computeFoleyNormGainDb({ lufs, peakDb: -40 });
    const eff = lufs + gain;
    assert.ok(eff >= prevEff, `Expected monotonic effLufs at ${lufs} LUFS (${eff} < ${prevEff})`);
    if (prevEff > -Infinity) {
      assert.ok(eff - prevEff <= 2.2, `Unexpected jump at ${lufs} LUFS: ${eff - prevEff} dB`);
    }
    prevEff = eff;
  }

  assert.equal(foleyMaxPositiveGainForLufs(-62), 0);
  assert.equal(foleyMaxPositiveGainForLufs(-48), 15);
  assert.equal(foleyMaxPositiveGainForLufs(-30), 15);
  assert.ok(Math.abs(foleyMaxPositiveGainForLufs(-55) - 7.5) < 0.001);
});
