import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DocBackups, namedBackupLabel, sanitizeBackupLabel } from '../../server/docBackups';

test('a hand-made backup never takes an automatic label', () => {
  assert.equal(namedBackupLabel('auto'), 'named-auto');
  assert.equal(namedBackupLabel('boot'), 'named-boot');
  assert.equal(namedBackupLabel('antes P0'), 'antes-P0');
});

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-backups-'));
}

const TEXT = JSON.stringify([{ id: 'doc-1', title: 'Prueba' }]);
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

test('the first write after boot takes a boot backup that reads back exactly', () => {
  let now = Date.UTC(2026, 11, 11, 15, 0, 0);
  const b = new DocBackups(tmpRoot(), { now: () => now, log: () => {} });
  b.beforeWrite(TEXT);
  const all = b.list();
  assert.equal(all.length, 1);
  assert.equal(all[0].label, 'boot');
  assert.equal(b.readText(all[0].file), TEXT);
  assert.equal(b.newestText(), TEXT);
  // Later writes inside 30 minutes take no new backup.
  now += 10 * 60 * 1000;
  b.beforeWrite(TEXT);
  assert.equal(b.list().length, 1);
  // After 30 minutes of writes, an automatic one.
  now += 25 * 60 * 1000;
  b.beforeWrite(TEXT);
  assert.deepEqual(
    b.list().map((x) => x.label),
    ['boot', 'auto']
  );
});

test('a new calendar day takes a daily backup', () => {
  let now = Date.UTC(2026, 11, 11, 23, 50, 0);
  const b = new DocBackups(tmpRoot(), { now: () => now, log: () => {} });
  b.beforeWrite(TEXT);
  now += 20 * 60 * 1000; // past midnight UTC
  b.beforeWrite(TEXT);
  assert.ok(b.list().some((x) => x.label === 'daily'));
});

test('named backups use a safe label and are never pruned', () => {
  let now = Date.UTC(2026, 0, 1);
  const root = tmpRoot();
  const b = new DocBackups(root, { now: () => now, log: () => {} });
  const file = b.create('antes de P0.2 / prueba', TEXT);
  assert.match(path.basename(file), /-antes-de-P0\.2-prueba\.json\.gz$/);
  now += 400 * DAY;
  b.prune();
  assert.equal(b.list().length, 1);
  assert.equal(sanitizeBackupLabel('../../etc'), '..-..-etc');
  assert.equal(sanitizeBackupLabel(''), 'manual');
});

test('retention keeps 48 h, then one per day for 30 days, then one per week for 6 months', () => {
  const root = tmpRoot();
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  const b = new DocBackups(root, { now: () => now, log: () => {} });
  // One automatic backup every 6 hours for 250 days (empty files: pruning only looks at names).
  fs.mkdirSync(b.dir, { recursive: true });
  for (let t = start; t <= start + 250 * DAY; t += 6 * HOUR) {
    now = t;
    const name = new Date(t).toISOString().replace(/[-:]/g, '').replace('.', '');
    fs.writeFileSync(path.join(b.dir, `${name}-auto.json.gz`), '');
  }
  b.prune();
  const left = b.list();
  const ages = left.map((x) => now - x.at);
  assert.ok(ages.every((a) => a <= 183 * DAY + 1), 'nothing older than about 6 months');
  const recent = ages.filter((a) => a <= 48 * HOUR).length;
  assert.equal(recent, 9); // every 6 h over 48 h, both ends included
  const daily = ages.filter((a) => a > 48 * HOUR && a <= 30 * DAY).length;
  assert.ok(daily >= 27 && daily <= 29, `one per day between 2 and 30 days, got ${daily}`);
  const weekly = ages.filter((a) => a > 30 * DAY).length;
  assert.ok(weekly >= 20 && weekly <= 23, `one per week up to 6 months, got ${weekly}`);
});

test('a backup that holds tombstones reads back as the documentaries list', () => {
  const b = new DocBackups(tmpRoot(), { log: () => {} });
  const file = b.create('con-tombstones', TEXT, { tombstonesText: JSON.stringify([{ id: 'x' }]) });
  assert.deepEqual(JSON.parse(b.readText(file)), JSON.parse(TEXT));
});

test('beforeWrite never throws, even when the folder cannot be written', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'doc-backups'), 'not a folder');
  const logs: string[] = [];
  const b = new DocBackups(root, { log: (m) => logs.push(m) });
  assert.doesNotThrow(() => b.beforeWrite(TEXT));
  assert.equal(logs.length, 1);
});
