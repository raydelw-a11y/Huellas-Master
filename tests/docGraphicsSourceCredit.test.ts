import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutSourceCredit,
  SOURCE_CREDIT_BG_OPACITY,
  SOURCE_CREDIT_BORDER_OPACITY,
  SOURCE_CREDIT_OPACITY,
  type DocGraphicMeasure,
  type SourceCreditGraphic,
} from '../src/utils/docGraphics';
import { buildDocGraphicsAssEvents, shiftGraphicAssEvents } from '../server/docGraphicsAss';

const mockMeasure: DocGraphicMeasure = (text, _font, px) => Array.from(String(text || '')).length * px * 0.56;

test('source_credit: high-contrast dark pill backdrop + crisp larger white text in 16:9 and 9:16 + ASS export', () => {
  const g16: SourceCreditGraphic = {
    id: 'sc-1',
    kind: 'source_credit',
    startSec: 10,
    durationSec: 5,
    text: 'Library of Congress · 1931',
  };
  const lay16 = layoutSourceCredit(g16, 1920, 1080, mockMeasure);
  assert.ok(SOURCE_CREDIT_OPACITY >= 0.95, 'text opacity should be high for readability');
  assert.ok(SOURCE_CREDIT_BG_OPACITY >= 0.45 && SOURCE_CREDIT_BG_OPACITY <= 0.65, 'background pill should be translucent (Raydel 01/01/2027 2:07 PM)');
  assert.ok(SOURCE_CREDIT_BORDER_OPACITY > 0 && SOURCE_CREDIT_BORDER_OPACITY <= 0.25, 'border should be subtle');
  assert.equal(lay16.row.color, '#ffffff');
  assert.ok(lay16.row.fontPx >= 1080 * 0.027 && lay16.row.fontPx <= 1080 * 0.0285, '16:9 fontPx should be 2.8% of frame height (1 pt smaller than 2.9%)');
  assert.ok(lay16.box.w > 0 && lay16.box.h > lay16.row.fontPx, 'dark pill box must wrap text with padding');
  assert.ok(lay16.box.x + lay16.box.w <= 1920, 'box must stay inside right edge');
  assert.ok(lay16.row.x > lay16.box.x, 'text must have left padding inside box');

  // Long text shrinks cleanly and preserves year suffix
  const gLong: SourceCreditGraphic = {
    id: 'sc-2',
    kind: 'source_credit',
    startSec: 20,
    durationSec: 5,
    text: 'National Maritime Museum Greenwich Historical Collection Archive · 1715',
  };
  const lay916 = layoutSourceCredit(gLong, 1080, 1920, mockMeasure);
  assert.ok(lay916.row.fontPx >= 1920 * 0.019 - 0.01);
  assert.ok(lay916.row.text.endsWith('· 1715'), 'truncation must preserve year');
  assert.ok(lay916.box.w <= 1080 * 0.66 + 1, '9:16 box must respect max width');
  // Skeptic R1 #1/#3: all 4 edges (including border stroke) MUST stay inside canonical 9:16 vertical safe zones (top>=15%, right>=14%, left>=4%, bottom<=72%)
  const stroke916 = Math.max(1.5, 1920 * 0.0016);
  assert.ok(lay916.box.x - stroke916 >= 1080 * 0.04 - 0.1, '9:16 left edge inside >=4% safe margin');
  assert.ok(lay916.box.x + lay916.box.w + stroke916 <= 1080 * 0.86 + 0.1, '9:16 right edge inside >=14% safe margin');
  assert.ok(lay916.box.y - stroke916 >= 1920 * 0.15 - 0.1, '9:16 top edge inside >=15% safe margin');
  assert.ok(lay916.box.y + lay916.box.h + stroke916 <= 1920 * 0.72, '9:16 bottom edge above 72% safe margin');

  // ASS export emits rounded dark pill backdrop event at lower layer + white text event above it, both shifted cleanly
  const events = buildDocGraphicsAssEvents({
    graphics: [g16],
    aspect: '16:9',
    outW: 3840,
    outH: 2160,
    fontsDir: '',
  });
  assert.ok(events.length >= 2, 'must emit backdrop box + text event');
  const boxEv = events.find((e) => e.text.includes('\\p1') && e.text.includes('\\p0'));
  const txtEv = events.find((e) => e.text.includes('Library of Congress'));
  assert.ok(boxEv, 'must emit vector dark backdrop box');
  assert.ok(boxEv?.text.includes(' b '), 'backdrop box in ASS must use rounded bezier corners matching SVG rx');
  assert.ok(txtEv, 'must emit credit text');
  assert.ok((boxEv?.layer ?? 0) < (txtEv?.layer ?? 0), 'backdrop box must render underneath text');

  const shifted = shiftGraphicAssEvents(events, 120);
  const shiftedBox = shifted.find((e) => e.text.includes('\\p1'));
  assert.ok(shiftedBox && /\\pos\(0,120(?:\.0)?\)/.test(shiftedBox.text), 'shiftGraphicAssEvents must shift backdrop box vertically');
});
