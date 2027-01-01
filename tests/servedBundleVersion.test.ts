import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ServedBundleVersionTracker } from '../server/servedBundleVersion';

describe('ServedBundleVersionTracker (prevents spurious tab reloads on backend pushes & restarts)', () => {
  it('ignores server.ts/src/docs changes, survives mid-build ENOENT without flipping, and stays identical across server restarts (Skeptic 0101-140209)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-ver-'));
    try {
      fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<html>v1</html>', 'utf8');
      fs.writeFileSync(path.join(tmp, 'docs', 'index.html'), '<html>different docs</html>', 'utf8');
      fs.writeFileSync(path.join(tmp, 'server.ts'), '// v1', 'utf8');
      fs.writeFileSync(path.join(tmp, 'src', 'App.tsx'), '// v1', 'utf8');

      const tracker = new ServedBundleVersionTracker({ rootDir: tmp, isProduction: true });
      const v1 = tracker.readVersion();
      assert.ok(v1 > 0);

      // Backend & source files change (simulating update-main of server-only commits)
      fs.writeFileSync(path.join(tmp, 'server.ts'), '// v2 backend change', 'utf8');
      fs.writeFileSync(path.join(tmp, 'src', 'App.tsx'), '// v2 source change', 'utf8');
      fs.writeFileSync(path.join(tmp, 'docs', 'index.html'), '<html>docs changed again</html>', 'utf8');
      assert.equal(tracker.readVersion(), v1);

      // Touching dist/index.html with identical bytes must NOT bump version — even after a server restart!
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(tmp, 'dist', 'index.html'), future, future);
      assert.equal(tracker.readVersion(), v1);
      const trackerAfterRestart = new ServedBundleVersionTracker({ rootDir: tmp, isProduction: true });
      assert.equal(trackerAfterRestart.readVersion(), v1);

      // Transient removal mid-build while different docs/index.html exists keeps last good version (never flips!)
      fs.unlinkSync(path.join(tmp, 'dist', 'index.html'));
      assert.equal(tracker.readVersion(), v1);

      // Writing a genuinely new dist/index.html bundle DOES change version!
      fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<html>v2 real ui update</html>', 'utf8');
      const v2 = tracker.readVersion();
      assert.notEqual(v2, v1);
      assert.ok(v2 > 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
