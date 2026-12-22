// 12/22/2026: the server's memory in /api/status (server/memoryStatus.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { memoryStatusMB } from '../../server/memoryStatus';

test('memoryStatus.inWholeMB', () => {
  const MB = 1048576;
  assert.deepEqual(memoryStatusMB(() => ({ rss: 743 * MB, heapUsed: 512.4 * MB, heapTotal: 600.6 * MB, external: 20 * MB, arrayBuffers: 3 * MB })), {
    rss: 743,
    heapUsed: 512,
    heapTotal: 601,
    external: 20,
    arrayBuffers: 3,
  });
  // a reading with holes gives zeros, never NaN
  assert.deepEqual(memoryStatusMB(() => ({ rss: 10 * MB }) as any), { rss: 10, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 });
  assert.deepEqual(memoryStatusMB(() => ({ rss: 'x' }) as any), { rss: 0, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 });
  assert.deepEqual(memoryStatusMB(() => null as any), { rss: 0, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 });
});

test('memoryStatus.neverBreaksTheStatusAnswer', () => {
  assert.equal(
    memoryStatusMB(() => {
      throw new Error('no reading');
    }),
    null
  );
  // the real reading of this very process
  const real = memoryStatusMB();
  assert.ok(real && real.rss > 10 && real.heapUsed > 1 && real.heapTotal >= real.heapUsed, JSON.stringify(real));
});

test('memoryStatus.shownInTheStatus', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const status = src.slice(src.indexOf("app.get('/api/status', (req, res) => {"), src.indexOf('/** /api/status.docsFile (§14)'));
  assert.ok(status.length > 300 && status.length < 2500, String(status.length));
  assert.match(status, /memory: memoryStatusMB\(\),/);
  assert.match(status, /docReads: serverFullReads\.status\(\),/);
});
