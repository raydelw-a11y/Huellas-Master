// Tests ensuring Flow Chrome (port 9223) opens on the leftmost secondary monitor and stays behind by default.
// Run: npx tsx --test tests/flowChromeLeftMonitor.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildDedicatedFlowChromeSpawnSpec, pickLeftMonitorBounds } from '../server/flowCdpDriver';

test('pickLeftMonitorBounds picks leftmost non-main display and clamps size cleanly', () => {
  const displays = [
    { isMain: true, x: 0, yTop: 33, w: 1512, h: 949 },
    { isMain: false, x: 1512, yTop: 0, w: 1920, h: 1080 },
    { isMain: false, x: -1920, yTop: 0, w: 1920, h: 1080 },
  ];
  assert.deepEqual(pickLeftMonitorBounds(displays), { x: -1920, y: 0, width: 1440, height: 1000 });

  // Small secondary monitor clamps window inside it
  assert.deepEqual(pickLeftMonitorBounds([{ isMain: true, x: 0, yTop: 0, w: 1512, h: 949 }, { isMain: false, x: -1280, yTop: 20, w: 1280, h: 800 }]), {
    x: -1280,
    y: 20,
    width: 1280,
    height: 800,
  });

  // Single monitor returns null (Flow falls back to keepBehind: true behind active app)
  assert.equal(pickLeftMonitorBounds([{ isMain: true, x: 0, yTop: 0, w: 1512, h: 949 }]), null);
  assert.equal(pickLeftMonitorBounds([]), null);
});

test('buildDedicatedFlowChromeSpawnSpec adds --window-position when left-monitor bounds are provided', () => {
  const spec = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    cdpPort: 9223,
    profileDir: '/tmp/flow',
    openUrl: 'https://flow.google.com/',
    platform: 'darwin',
    appleSilicon: true,
    hasArchBin: true,
    windowBounds: { x: -1920, y: 0, width: 1440, height: 1000 },
  });
  assert.ok(spec.args.includes('--window-position=-1920,0'));
  assert.ok(spec.args.includes('--window-size=1440,1000'));
  assert.ok(spec.args.includes('--mute-audio'));

  const noBounds = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    cdpPort: 9223,
    profileDir: '/tmp/flow',
    openUrl: 'https://flow.google.com/',
    platform: 'darwin',
    appleSilicon: true,
    hasArchBin: true,
  });
  assert.ok(!noBounds.args.some((a) => a.startsWith('--window-position=')));
  assert.ok(noBounds.args.includes('--window-size=1440,1000'));
});

test('FlowCdpDriver.open and startDedicatedFlowChrome default keepBehind to true and position on left monitor', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/flowCdpDriver.ts'), 'utf8');
  assert.match(src, /const keepBehind = opts\.keepBehind !== false;/);
  assert.match(src, /launchDedicatedFlowChrome\('https:\/\/flow\.google\.com\/', \{ keepBehind: opts\.keepBehind !== false \}\)/);
  assert.match(src, /windowBounds: keepBehind \? detectLeftMonitorBounds\(\) : undefined/);
});
