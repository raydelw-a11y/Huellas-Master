import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDedicatedFlowChromeSpawnSpec,
  isAppleSiliconMac,
} from '../server/flowCdpDriver';

const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE_DIR = '/Users/test/Library/Application Support/HuellasMaster/flow-chrome-profile';

test('isAppleSiliconMac detecta Apple Silicon por sysctl hw.optional.arm64 inmune a Rosetta 2', () => {
  assert.equal(isAppleSiliconMac({ platform: 'darwin', readSysctl: () => '1\n' }), true);
  assert.equal(isAppleSiliconMac({ platform: 'darwin', readSysctl: () => '0\n' }), false);
  assert.equal(isAppleSiliconMac({ platform: 'darwin', readSysctl: () => '' }), false);
  assert.equal(
    isAppleSiliconMac({
      platform: 'darwin',
      readSysctl: () => {
        throw new Error('sysctl failed');
      },
    }),
    false
  );
  assert.equal(isAppleSiliconMac({ platform: 'linux', readSysctl: () => '1' }), false);
});

test('buildDedicatedFlowChromeSpawnSpec en Apple Silicon envuelve con /usr/bin/arch -arm64 y omite flags Intel de video', () => {
  const spec = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: CHROME_BIN,
    cdpPort: 9223,
    profileDir: PROFILE_DIR,
    openUrl: 'https://flow.google.com/',
    platform: 'darwin',
    appleSilicon: true,
    hasArchBin: true,
  });

  assert.equal(spec.command, '/usr/bin/arch');
  assert.equal(spec.args[0], '-arm64');
  assert.equal(spec.args[1], CHROME_BIN);
  assert.equal(spec.arm64Wrapped, true);
  assert.equal(spec.appleSilicon, true);
  assert.ok(spec.args.includes('--remote-debugging-port=9223'));
  assert.ok(spec.args.includes(`--user-data-dir=${PROFILE_DIR}`));
  assert.ok(spec.args.includes('--mute-audio'));
  assert.ok(spec.args.includes('https://flow.google.com/'));
  assert.ok(!spec.args.includes('--disable-accelerated-video-decode'), 'no debe desactivar video decode en Apple Silicon');
  assert.ok(!spec.args.includes('--disable-accelerated-video-encode'), 'no debe desactivar video encode en Apple Silicon');
});

test('buildDedicatedFlowChromeSpawnSpec en Mac Intel lanza Chrome directo y conserva flags --disable-accelerated-video-*', () => {
  const spec = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: CHROME_BIN,
    cdpPort: 9223,
    profileDir: PROFILE_DIR,
    openUrl: 'https://flow.google.com/',
    platform: 'darwin',
    appleSilicon: false,
    hasArchBin: true,
  });

  assert.equal(spec.command, CHROME_BIN);
  assert.equal(spec.arm64Wrapped, false);
  assert.equal(spec.appleSilicon, false);
  assert.ok(!spec.args.includes('-arm64'));
  assert.ok(spec.args.includes('--disable-accelerated-video-decode'));
  assert.ok(spec.args.includes('--disable-accelerated-video-encode'));
});

test('buildDedicatedFlowChromeSpawnSpec en Apple Silicon sin /usr/bin/arch lanza Chrome directo sin flags Intel de video', () => {
  const spec = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: CHROME_BIN,
    cdpPort: 9223,
    profileDir: PROFILE_DIR,
    openUrl: 'https://flow.google.com/',
    platform: 'darwin',
    appleSilicon: true,
    hasArchBin: false,
  });

  assert.equal(spec.command, CHROME_BIN);
  assert.equal(spec.arm64Wrapped, false);
  assert.equal(spec.appleSilicon, true);
  assert.ok(!spec.args.includes('--disable-accelerated-video-decode'));
  assert.ok(!spec.args.includes('--disable-accelerated-video-encode'));
});

test('flowCdpDriver.ts nunca usa process.arch para detectar Apple Silicon y usa buildDedicatedFlowChromeSpawnSpec', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/flowCdpDriver.ts'), 'utf8');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.ok(codeOnly.includes('hw.optional.arm64'));
  assert.ok(!/\bprocess\.arch\b/.test(codeOnly), 'el código no debe depender de process.arch (devuelve x64 bajo Rosetta 2)');
  assert.ok(codeOnly.includes('buildDedicatedFlowChromeSpawnSpec('));
});
