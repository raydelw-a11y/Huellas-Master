import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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

test('P1.3: the seed checks use the newest AUTOMATIC backup, never a named one', () => {
  let now = Date.UTC(2026, 11, 13, 15, 0, 0);
  const b = new DocBackups(tmpRoot(), { now: () => now, log: () => {} });
  assert.equal(b.newestAutomaticList(), null);
  b.beforeWrite(TEXT);
  now += 60 * 1000;
  b.create('antes-P1.3', JSON.stringify([{ id: 'doc-old', title: 'Vieja' }]));
  assert.deepEqual(b.newestAutomaticList(), JSON.parse(TEXT));
  assert.equal(JSON.parse(String(b.newestText()))[0].id, 'doc-old', 'newestText still returns any label');
});

test('P1.3: beforeWriteLazy builds the text only when a backup is due, with tombstones', async () => {
  let now = Date.UTC(2026, 11, 13, 15, 0, 0);
  const b = new DocBackups(tmpRoot(), { now: () => now, log: () => {} });
  let built = 0;
  const textFn = () => {
    built += 1;
    return TEXT;
  };
  const tombs = JSON.stringify({ tombstones: [{ id: 'doc-9', deletedAt: '2026-12-01T00:00:00.000Z' }] });
  const first = b.beforeWriteLazy(textFn, () => tombs);
  assert.equal(built, 1, 'the text is taken synchronously');
  assert.ok(await first);
  assert.deepEqual(b.list().map((x) => x.label), ['boot']);
  assert.equal(b.readText(b.list()[0].file), TEXT);
  now += 10 * 60 * 1000;
  assert.equal(await b.beforeWriteLazy(textFn), null);
  assert.equal(built, 1, 'no backup due: the 8.8 MB text is never built');
  now += 25 * 60 * 1000;
  assert.ok(await b.beforeWriteLazy(textFn));
  assert.equal(built, 2);
  now += DAY;
  assert.ok(await b.beforeWriteLazy(textFn));
  assert.deepEqual(b.list().map((x) => x.label), ['boot', 'auto', 'daily']);
  // A failing text builder never throws and does not block the next write.
  let p: Promise<string | null> | undefined;
  assert.doesNotThrow(() => {
    p = b.beforeWriteLazy(() => {
      throw new Error('boom');
    });
  });
  assert.equal(await p, null);
});

test('P1.3 J29: beforeWriteLazy never parses or re-stringifies the docs text and never rejects', async () => {
  let now = Date.UTC(2026, 11, 13, 15, 0, 0);
  const b = new DocBackups(tmpRoot(), { now: () => now, log: () => {} });
  // Not even JSON: a parse would throw, a stringify would change it; the payload is a plain concatenation.
  const marker = '[ "no-se-analiza" ,   1 ]';
  const file = await b.beforeWriteLazy(() => marker, () => '{"tombstones":[]}');
  assert.ok(file);
  assert.equal(zlib.gunzipSync(fs.readFileSync(file!)).toString('utf8'), `{"documentaries":${marker},"tombstones":{"tombstones":[]}}`);
  assert.equal(b.readText(file!), '["no-se-analiza",1]', 'the wrapper reads back as the documentaries list');
  // An unwritable folder: the promise resolves null, the error is logged.
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'doc-backups'), 'not a folder');
  const logs: string[] = [];
  const broken = new DocBackups(root, { now: () => now, log: (m) => logs.push(m) });
  assert.equal(await broken.beforeWriteLazy(() => TEXT), null);
  assert.equal(logs.length, 1);
});

test('P1.3: bootBackupAsync marks the boot backup taken at once; createAsync; createUnlessSame skips identical bytes', async () => {
  let now = Date.UTC(2026, 11, 13, 15, 0, 0);
  const root = tmpRoot();
  const b = new DocBackups(root, { now: () => now, log: () => {} });
  const boot = b.bootBackupAsync(TEXT, '{"tombstones":[],"undeleted":[]}');
  // A write right after the boot snapshot does not take a second 'boot' (nor an 'auto' within 30 minutes).
  now += 1000;
  assert.equal(await b.beforeWriteLazy(() => TEXT), null);
  const bootFile = await boot;
  assert.ok(bootFile && /-boot\.json\.gz$/.test(bootFile));
  assert.equal(b.readText(bootFile!), TEXT);
  const named = await b.createAsync('antes de P1.3b', TEXT, { tombstonesText: '{"tombstones":[]}' });
  assert.match(path.basename(named), /-antes-de-P1\.3b\.json\.gz$/);
  assert.equal(b.readText(named), TEXT);
  await assert.rejects(new DocBackups(path.join(root, 'doc-backups', path.basename(named))).createAsync('x', TEXT));
  // createUnlessSame (the first boot's named backup, J5).
  now += 1000;
  const first = b.createUnlessSame('primer-arranque-almacen', TEXT);
  assert.ok(first);
  now += 1000;
  assert.equal(b.createUnlessSame('primer-arranque-almacen', TEXT), null, 'identical bytes: skipped');
  now += 1000;
  assert.ok(b.createUnlessSame('primer-arranque-almacen', JSON.stringify([{ id: 'doc-2' }])));
  assert.equal(b.list().filter((x) => x.label === 'primer-arranque-almacen').length, 2);
});

test('F26: prune removes the temp files of backup writes cut short over 10 minutes ago, never a write in progress', async () => {
  let now = Date.UTC(2026, 11, 14, 15, 0, 0);
  const root = tmpRoot();
  const b = new DocBackups(root, { now: () => now, log: () => {} });
  const named = b.create('antes de F26', TEXT);
  const dir = path.dirname(named);
  // A kill during the async writer (boot/auto/daily) and during writeAtomicDurable (named backups), and a write
  // still running in this process right now.
  const cutAsync = path.join(dir, '20261214T140000000Z-boot.json.gz.tmp.4242.3');
  const cutDurable = path.join(dir, `${path.basename(named)}.tmp.4242.1765700000000.7`);
  const inProgress = path.join(dir, '20261214T150000000Z-auto.json.gz.tmp.4243.1');
  for (const p of [cutAsync, cutDurable, inProgress]) fs.writeFileSync(p, Buffer.alloc(2048));
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(cutAsync, old, old);
  fs.utimesSync(cutDurable, old, old);
  assert.deepEqual(b.list().map((x) => x.file), [named], 'list() never sees them');
  b.prune();
  assert.equal(fs.existsSync(cutAsync), false);
  assert.equal(fs.existsSync(cutDurable), false);
  assert.equal(fs.existsSync(inProgress), true, 'a write in progress is never swept');
  assert.equal(fs.existsSync(named), true, 'named backups are kept');
  // The sweep goes by real time (file mtimes), not by the injected clock: a clock far ahead sweeps nothing fresh.
  now += 400 * DAY;
  b.prune();
  assert.equal(fs.existsSync(inProgress), true);
  // The prune after an automatic backup sweeps too.
  fs.utimesSync(inProgress, old, old);
  assert.ok(await b.beforeWriteLazy(() => TEXT), 'the boot backup was written');
  assert.equal(fs.existsSync(inProgress), false);
});
