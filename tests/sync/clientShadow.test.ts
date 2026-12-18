import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashValue, setSha256Hex } from '../../src/sync/core/canonical.ts';
import { pathKey, type Path } from '../../src/sync/core/paths.ts';
import { clientOpsModeOf } from '../../server/docStore/flags.ts';
import type { LeafIndexEntry } from '../../server/docStore/index.ts';
import {
  AutoLoopTracker,
  ClientShadowStore,
  SHADOW_DAY_CAP_BYTES,
  SHADOW_FLUSH_INTERVAL_MS,
  SHADOW_LIMITS,
  SHADOW_MAX_BODY_BYTES,
  validateShadowPost,
  type ClientShadowDocSource,
  type ShadowPost,
  type ShadowReport,
} from '../../server/docStore/clientShadow.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

function shortHash(value: unknown): string {
  return hashValue(value).slice(0, 16);
}

interface MockDocRecord {
  rev: number;
  doc: Readonly<Record<string, unknown>>;
}

function createDocSource(
  docs: Record<string, MockDocRecord>,
  indexEntries: Record<string, ReadonlyArray<LeafIndexEntry>> = {},
): ClientShadowDocSource {
  return {
    getDoc(id: string): MockDocRecord | null {
      return docs[id] ?? null;
    },
    entries(docId: string, p: Path): ReadonlyArray<LeafIndexEntry> {
      return indexEntries[`${docId}\0${pathKey(p)}`] ?? [];
    },
  };
}

function makeReport(overrides: Partial<ShadowReport> = {}): ShadowReport {
  return {
    t: Date.UTC(2026, 11, 18, 12, 0, 0),
    docId: 'doc-1',
    rev: 1,
    kind: 'update',
    site: { label: 'saveTitle', hash: 'h1234', frames: ['App.tsx:42:10'] },
    src: 'user',
    eventTrusted: true,
    diag: {
      carried: 0,
      unknownPrev: 0,
      untaggedArrays: [],
      deepCopies: [],
      massRemovalSuppressed: 0,
    },
    groups: [
      {
        src: 'user',
        nOps: 1,
        ops: [
          {
            op: 'set',
            path: ['title'],
            prevHash: shortHash('old'),
            valueHash: shortHash('new'),
            srcRev: 1,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeValidPost(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    build: '2026-12-18T18:00:00Z',
    tab: 'tab-1',
    lin: 'lin-a',
    ua: 'chrome',
    mobile: false,
    dropped: 0,
    reports: [makeReport()],
    ...overrides,
  };
}

function makeTempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-shadow-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('constants and clientOpsModeOf defaults', () => {
  assert.ok(SHADOW_MAX_BODY_BYTES > 0);
  assert.ok(SHADOW_DAY_CAP_BYTES > 0);
  assert.ok(SHADOW_FLUSH_INTERVAL_MS > 0);
  assert.equal(SHADOW_LIMITS.reports, 50);

  assert.equal(clientOpsModeOf(undefined), 'shadow');
  assert.equal(clientOpsModeOf(null), 'shadow');
  assert.equal(clientOpsModeOf({ docStore: 'on', storeWrites: 'on', clientOps: 'off' }), 'off');
  assert.equal(clientOpsModeOf({ docStore: 'on', storeWrites: 'on', clientOps: 'shadow' }), 'shadow');
});

test('validateShadowPost accepts valid payload and rejects cap violations', () => {
  const valid = validateShadowPost(makeValidPost());
  assert.equal(valid.ok, true);

  // Version !== 1
  assert.equal(validateShadowPost(makeValidPost({ v: 2 })).ok, false);
  assert.equal(validateShadowPost(makeValidPost({ v: 0 })).ok, false);

  // Invalid ua
  assert.equal(validateShadowPost(makeValidPost({ ua: 'edge' })).ok, false);
  assert.equal(validateShadowPost(makeValidPost({ ua: 123 })).ok, false);

  // reports > 50
  const tooManyReports = Array.from({ length: 51 }, () => makeReport());
  assert.equal(validateShadowPost(makeValidPost({ reports: tooManyReports })).ok, false);

  // groups > 20
  const baseGroup = makeReport().groups[0];
  const tooManyGroups = Array.from({ length: 21 }, () => structuredClone(baseGroup));
  assert.equal(
    validateShadowPost(makeValidPost({ reports: [makeReport({ groups: tooManyGroups })] })).ok,
    false,
  );

  // ops > 200
  const baseOp = baseGroup.ops[0];
  const tooManyOps = Array.from({ length: 201 }, () => structuredClone(baseOp));
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [makeReport({ groups: [{ ...baseGroup, nOps: 201, ops: tooManyOps }] })],
      }),
    ).ok,
    false,
  );

  // Strings > 200 chars: build, site.label, site.frames[0]
  const longStr = 'x'.repeat(201);
  assert.equal(validateShadowPost(makeValidPost({ build: longStr })).ok, false);
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [makeReport({ site: { label: longStr, hash: 'h1', frames: ['a:1:1'] } })],
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [makeReport({ site: { label: 'ok', hash: 'h1', frames: [longStr] } })],
      }),
    ).ok,
    false,
  );

  // frames > 8
  const tooManyFrames = Array.from({ length: 9 }, (_, i) => `f.ts:${i}:1`);
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [makeReport({ site: { label: 'ok', hash: 'h1', frames: tooManyFrames } })],
      }),
    ).ok,
    false,
  );

  // path.length > 6 and path.length === 0
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [
          makeReport({
            groups: [{ ...baseGroup, ops: [{ ...baseOp, path: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }] }],
          }),
        ],
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateShadowPost(
      makeValidPost({
        reports: [
          makeReport({
            groups: [{ ...baseGroup, ops: [{ ...baseOp, path: [] }] }],
          }),
        ],
      }),
    ).ok,
    false,
  );
});

test('dry-run classifies alreadyEqual, wouldConflict, unknownPrev, and unknownDocId', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const currentHash = shortHash('current-val');
  const otherHash = shortHash('other-val');
  const stalePrevHash = shortHash('stale-prev');

  const store = new ClientShadowStore({
    storeDir,
    docSource: createDocSource({
      'doc-1': { rev: 5, doc: { title: 'current-val' } },
    }),
    now: () => nowMs,
  });

  const validated = validateShadowPost(
    makeValidPost({
      reports: [
        makeReport({
          docId: 'doc-1',
          site: { label: 'editTitle', hash: 'abc1', frames: ['Editor.tsx:10:1'] },
          groups: [
            {
              src: 'user',
              nOps: 3,
              ops: [
                { op: 'set', path: ['title'], prevHash: stalePrevHash, valueHash: currentHash, srcRev: 4 },
                { op: 'set', path: ['title'], prevHash: stalePrevHash, valueHash: otherHash, srcRev: 4 },
                { op: 'set', path: ['title'], prevHash: '?', valueHash: otherHash, srcRev: null },
              ],
            },
          ],
        }),
        makeReport({
          docId: 'doc-missing',
          site: { label: 'editMissing', hash: 'abc2', frames: ['Editor.tsx:20:1'] },
          groups: [
            {
              src: 'user',
              nOps: 1,
              ops: [{ op: 'set', path: ['title'], prevHash: '?', valueHash: otherHash, srcRev: null }],
            },
          ],
        }),
      ],
    }),
  );
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  const res = store.ingest(validated.post);
  assert.equal(res.ok, true);
  assert.equal(res.clientOps, 'shadow');
  assert.equal(res.accepted, 2);

  const summary = store.getDaySummary('2026-12-18');
  assert.ok(summary !== null);
  assert.equal(summary.unknownDocs, 1);

  const site = summary.sites['editTitle|abc1'];
  assert.ok(site !== undefined);
  assert.equal(site.alreadyEqual, 1);
  assert.equal(site.wouldConflict, 1);
  assert.equal(site.unknownPrev, 1);
});

test('dry-run autoOverUser positive and negative cases', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const oneHourAgo = nowMs - 60 * 60 * 1000;
  const twentyFiveHoursAgo = nowMs - 25 * 60 * 60 * 1000;

  const entry = (src: string, lin: string, at: number): LeafIndexEntry => ({
    rev: 10,
    at,
    ph: shortHash('v0'),
    nh: shortHash('v1'),
    originKey: 'tab|||',
    lin,
    src,
  });

  const docSource = createDocSource(
    {
      'doc-1': { rev: 10, doc: { a: 'v1', b: 'v1', c: 'v1', d: 'v1' } },
    },
    {
      // Positive: last entry user, different lineage, < 24h
      [`doc-1\0${pathKey(['a'])}`]: [entry('user', 'tab-other.3', oneHourAgo)],
      // Negative: a lineage of the same tab (an older one: a tab changes lineage when it adopts a server copy)
      [`doc-1\0${pathKey(['b'])}`]: [entry('user', 'tab-client.1', oneHourAgo)],
      // Negative: > 24h old
      [`doc-1\0${pathKey(['c'])}`]: [entry('user', 'tab-other.3', twentyFiveHoursAgo)],
      // Negative: group src is 'user' (not auto)
      [`doc-1\0${pathKey(['d'])}`]: [entry('user', 'tab-other.3', oneHourAgo)],
    },
  );

  const store = new ClientShadowStore({
    storeDir,
    docSource,
    now: () => nowMs,
  });

  const v1 = shortHash('v1');
  const v2 = shortHash('v2');

  const validated = validateShadowPost(
    makeValidPost({
      tab: 'tab-client',
      lin: '',
      reports: [
        makeReport({
          site: { label: 'autoSite', hash: 'h-pos', frames: ['Sync.tsx:1:1'] },
          src: 'auto:refs',
          groups: [{ src: 'auto:refs', nOps: 1, ops: [{ op: 'set', path: ['a'], prevHash: v1, valueHash: v2, srcRev: 10 }] }],
        }),
        makeReport({
          site: { label: 'sameLinSite', hash: 'h-neg1', frames: ['Sync.tsx:2:1'] },
          src: 'auto:refs',
          groups: [{ src: 'auto:refs', nOps: 1, ops: [{ op: 'set', path: ['b'], prevHash: v1, valueHash: v2, srcRev: 10 }] }],
        }),
        makeReport({
          site: { label: 'oldUserSite', hash: 'h-neg2', frames: ['Sync.tsx:3:1'] },
          src: 'auto:refs',
          groups: [{ src: 'auto:refs', nOps: 1, ops: [{ op: 'set', path: ['c'], prevHash: v1, valueHash: v2, srcRev: 10 }] }],
        }),
        makeReport({
          site: { label: 'userGroupSite', hash: 'h-neg3', frames: ['Sync.tsx:4:1'] },
          src: 'user',
          groups: [{ src: 'user', nOps: 1, ops: [{ op: 'set', path: ['d'], prevHash: v1, valueHash: v2, srcRev: 10 }] }],
        }),
      ],
    }),
  );
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  store.ingest(validated.post);
  const summary = store.getDaySummary('2026-12-18');
  assert.ok(summary !== null);
  assert.equal(summary.sites['autoSite|h-pos']?.autoOverUser, 1);
  assert.equal(summary.sites['sameLinSite|h-neg1']?.autoOverUser, 0);
  assert.equal(summary.sites['oldUserSite|h-neg2']?.autoOverUser, 0);
  assert.equal(summary.sites['userGroupSite|h-neg3']?.autoOverUser, 0);
});

test('AutoLoopTracker detects > 4 value changes across 2+ lineages within 10 min', () => {
  const baseMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const p: Path = ['clips', { n: 1 }, 'label'];

  // Positive: 5 value changes (> 4) from 2 lineages within 10 min
  const positiveTracker = new AutoLoopTracker();
  assert.equal(positiveTracker.record('doc-1', p, 'h1', 'lin-1', baseMs), false);
  assert.equal(positiveTracker.record('doc-1', p, 'h2', 'lin-2', baseMs + 10_000), false);
  assert.equal(positiveTracker.record('doc-1', p, 'h3', 'lin-1', baseMs + 20_000), false);
  assert.equal(positiveTracker.record('doc-1', p, 'h4', 'lin-2', baseMs + 30_000), false);
  assert.equal(positiveTracker.record('doc-1', p, 'h5', 'lin-1', baseMs + 40_000), false);
  assert.equal(positiveTracker.record('doc-1', p, 'h6', 'lin-2', baseMs + 50_000), true);

  // Negative: 4 changes (<= 4) from 2 lineages
  const underThreshold = new AutoLoopTracker();
  assert.equal(underThreshold.record('doc-1', p, 'h1', 'lin-1', baseMs), false);
  assert.equal(underThreshold.record('doc-1', p, 'h2', 'lin-2', baseMs + 10_000), false);
  assert.equal(underThreshold.record('doc-1', p, 'h3', 'lin-1', baseMs + 20_000), false);
  assert.equal(underThreshold.record('doc-1', p, 'h4', 'lin-2', baseMs + 30_000), false);
  assert.equal(underThreshold.record('doc-1', p, 'h5', 'lin-1', baseMs + 40_000), false);

  // Negative: same lineage only
  const singleLineage = new AutoLoopTracker();
  for (let i = 0; i < 7; i += 1) {
    assert.equal(singleLineage.record('doc-1', p, `h${i}`, 'lin-only', baseMs + i * 10_000), false);
  }

  // Negative: outside 10-minute window
  const expiredWindow = new AutoLoopTracker();
  assert.equal(expiredWindow.record('doc-1', p, 'h1', 'lin-1', baseMs), false);
  assert.equal(expiredWindow.record('doc-1', p, 'h2', 'lin-2', baseMs + 10_000), false);
  assert.equal(expiredWindow.record('doc-1', p, 'h3', 'lin-1', baseMs + 20_000), false);
  const afterTenMin = baseMs + 11 * 60 * 1000;
  assert.equal(expiredWindow.record('doc-1', p, 'h4', 'lin-2', afterTenMin), false);
  assert.equal(expiredWindow.record('doc-1', p, 'h5', 'lin-1', afterTenMin + 10_000), false);
  assert.equal(expiredWindow.record('doc-1', p, 'h6', 'lin-2', afterTenMin + 20_000), false);
});

test('aggregation by label|hash, probes by ua, and diagnosticsSummary', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 15, 30, 0);
  const store = new ClientShadowStore({
    storeDir,
    docSource: createDocSource({
      'doc-1': { rev: 2, doc: { title: 'init' } },
    }),
    now: () => nowMs,
  });

  const initHash = shortHash('init');
  const nextHash = shortHash('next');

  const post1 = validateShadowPost(
    makeValidPost({
      lin: 'lin-1',
      build: 'b-1',
      ua: 'chrome',
      dropped: 2,
      probe: { spread: true, assign: true, rest: true, jsonDrops: true, cloneDrops: true },
      reports: [
        makeReport({
          site: { label: 'timelineSave', hash: 's1', frames: ['Timeline.tsx:100:1'] },
          eventTrusted: true,
          drop: 'cross-doc',
          closureStaleMs: 250,
          closureLagRevs: 2,
          diag: {
            carried: 0,
            unknownPrev: 0,
            untaggedArrays: ['clips'],
            deepCopies: ['promptConfig'],
            massRemovalSuppressed: 1,
          },
          groups: [
            { src: 'user', nOps: 1, ops: [{ op: 'set', path: ['title'], prevHash: initHash, valueHash: nextHash, srcRev: 2 }] },
          ],
        }),
      ],
    }),
  );
  assert.equal(post1.ok, true);
  if (!post1.ok) return;

  const post2 = validateShadowPost(
    makeValidPost({
      lin: 'lin-2',
      build: 'b-2',
      ua: 'firefox',
      dropped: 1,
      probe: { spread: true, assign: true, rest: false, jsonDrops: true, cloneDrops: true },
      reports: [
        makeReport({
          site: { label: 'timelineSave', hash: 's1', frames: ['Timeline.tsx:105:1'] },
          eventTrusted: false,
          drop: 'stand-in',
          closureStaleMs: 900,
          closureLagRevs: 5,
          diag: {
            carried: 0,
            unknownPrev: 0,
            untaggedArrays: ['references'],
            deepCopies: ['timelineSettings'],
            massRemovalSuppressed: 0,
          },
          groups: [
            { src: 'user', nOps: 1, ops: [{ op: 'set', path: ['title'], prevHash: shortHash('wrong'), valueHash: nextHash, srcRev: 1 }] },
          ],
        }),
      ],
    }),
  );
  assert.equal(post2.ok, true);
  if (!post2.ok) return;

  store.ingest(post1.post);
  store.ingest(post2.post);

  const summary = store.getDaySummary('2026-12-18');
  assert.ok(summary !== null);
  assert.equal(summary.v, 1);
  assert.equal(summary.day, '2026-12-18');
  assert.equal(summary.reports, 2);
  assert.equal(summary.droppedFromClient, 3);
  assert.equal(summary.probes.chrome?.spread, true);
  assert.equal(summary.probes.firefox?.rest, false);

  const site = summary.sites['timelineSave|s1'];
  assert.ok(site !== undefined);
  assert.equal(site.key, 'timelineSave|s1');
  assert.equal(site.label, 'timelineSave');
  assert.equal(site.hash, 's1');
  assert.equal(site.calls, 2);
  assert.equal(site.groups, 2);
  assert.equal(site.ops, 2);
  assert.deepEqual(site.drops, { 'cross-doc': 1, 'stand-in': 1 });
  assert.equal(site.closureStaleMsMax, 900);
  assert.equal(site.closureLagRevsMax, 5);
  assert.equal(site.untaggedArrays, 2);
  assert.equal(site.deepCopies, 2);
  assert.equal(site.massRemovalSuppressed, 1);
  assert.equal(site.userGroups, 2);
  assert.equal(site.userGroupsUntrusted, 1);
  assert.equal(site.wouldConflict, 1);
  assert.equal(site.untaggedArrayFields.clips, 1);
  assert.equal(site.untaggedArrayFields.references, 1);
  assert.equal(site.deepCopyFields.promptConfig, 1);
  assert.equal(site.deepCopyFields.timelineSettings, 1);
  assert.ok(site.uas.includes('chrome'));
  assert.ok(site.uas.includes('firefox'));

  const diag = store.diagnosticsSummary();
  assert.equal(diag.mode, 'shadow');
  assert.equal(diag.today.day, '2026-12-18');
  assert.equal(diag.today.reports, 2);
  assert.equal(diag.today.sites, 1);
  assert.equal(diag.today.wouldConflict, 1);
  assert.equal(diag.today.userGroupsUntrusted, 1);
  assert.equal(diag.today.unknownDocs, 0);
});

test('mode off disables ingestion, aggregation, and disk writes', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const store = new ClientShadowStore({
    storeDir,
    getMode: () => 'off',
    docSource: createDocSource({
      'doc-1': { rev: 1, doc: { title: 'init' } },
    }),
    now: () => nowMs,
  });

  assert.equal(store.mode(), 'off');

  const validated = validateShadowPost(makeValidPost());
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  const res = store.ingest(validated.post);
  assert.deepEqual(res, { ok: true, clientOps: 'off', accepted: 0 });
  assert.equal(store.getDaySummary('2026-12-18'), null);
  assert.equal(store.flush(), false);

  const jsonlPath = path.join(storeDir, 'filter-log', 'client-shadow-2026-12-18.jsonl');
  const sitesPath = path.join(storeDir, 'client-shadow', 'sites-2026-12-18.json');
  assert.equal(fs.existsSync(jsonlPath), false);
  assert.equal(fs.existsSync(sitesPath), false);
});

test('persistence writes JSONL with dayCapBytes, throttles sites JSON by 60s, flushes, and reloads prior day', (t) => {
  const storeDir = makeTempDir(t);
  let clockMs = Date.UTC(2026, 11, 18, 10, 0, 0);

  const docSource = createDocSource({
    'doc-1': { rev: 1, doc: { title: 'init' } },
  });

  const store = new ClientShadowStore({
    storeDir,
    docSource,
    now: () => clockMs,
    dayCapBytes: 1200,
    flushIntervalMs: 60_000,
  });

  const validated = validateShadowPost(makeValidPost());
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  // First ingest writes JSONL and initial sites summary.
  store.ingest(validated.post);
  const jsonlPath = path.join(storeDir, 'filter-log', 'client-shadow-2026-12-18.jsonl');
  const sitesPath = path.join(storeDir, 'client-shadow', 'sites-2026-12-18.json');

  assert.equal(fs.existsSync(jsonlPath), true);
  assert.ok(fs.statSync(jsonlPath).size > 0);
  assert.equal(fs.existsSync(sitesPath), true);
  const summaryBeforeThrottle = JSON.parse(fs.readFileSync(sitesPath, 'utf8')) as { reports: number };
  assert.equal(summaryBeforeThrottle.reports, 1);

  // Ingest again 10s later (< 60s throttle): sites JSON should not be rewritten yet.
  clockMs += 10_000;
  store.ingest(validated.post);
  const summaryDuringThrottle = JSON.parse(fs.readFileSync(sitesPath, 'utf8')) as { reports: number };
  assert.equal(summaryDuringThrottle.reports, 1);

  // Advance past 60s window and ingest again: sites JSON should update.
  clockMs += 60_000;
  store.ingest(validated.post);
  const summaryAfterThrottle = JSON.parse(fs.readFileSync(sitesPath, 'utf8')) as { reports: number };
  assert.equal(summaryAfterThrottle.reports, 3);

  // Ingest several more times to hit small dayCapBytes cap.
  for (let i = 0; i < 10; i += 1) {
    clockMs += 1_000;
    store.ingest(validated.post);
  }
  const cappedSize = fs.statSync(jsonlPath).size;
  assert.ok(cappedSize <= 1200, `expected JSONL size (${cappedSize}) to respect dayCapBytes (1200)`);

  // Flush final state for 2026-12-18.
  assert.equal(store.flush(), true);

  // New store instance on the next day reads previous day summary from disk.
  const nextDayMs = Date.UTC(2026, 11, 19, 8, 0, 0);
  const reloadedStore = new ClientShadowStore({
    storeDir,
    docSource,
    now: () => nextDayMs,
  });

  const prevDay = reloadedStore.getDaySummary('2026-12-18');
  assert.ok(prevDay !== null);
  assert.equal(prevDay.day, '2026-12-18');
  assert.equal(prevDay.reports, 13);
  assert.equal(reloadedStore.getDaySummary('2026-12-17'), null);
});

test('P5 review: inherited key names never corrupt the per-site counters', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const store = new ClientShadowStore({ storeDir, docSource: createDocSource({}, {}), now: () => nowMs });
  const v = validateShadowPost(
    makeValidPost({
      reports: [
        makeReport({
          site: { label: 'odd', hash: 'h1', frames: [] },
          diag: { carried: 0, unknownPrev: 0, untaggedArrays: ['toString', '__proto__'], deepCopies: ['constructor'], massRemovalSuppressed: 0 },
        }),
      ],
    }),
  );
  assert.equal(v.ok, true);
  if (!v.ok) return;
  store.ingest(v.post);
  const site = store.getDaySummary()!.sites['odd|h1'];
  assert.equal(site.untaggedArrayFields.toString, 1);
  assert.equal(Object.getPrototypeOf(site.untaggedArrayFields), Object.prototype, 'the prototype is untouched');
  assert.equal(Object.prototype.hasOwnProperty.call(site.deepCopyFields, 'constructor'), false, 'inherited names are skipped');
});

test('P5 dry run: later writes of the same tab are a forward chain, not a conflict (§4.3 step 6)', (t) => {
  const storeDir = makeTempDir(t);
  const nowMs = Date.UTC(2026, 11, 18, 19, 13, 50);
  const e = (rev: number, lin: string): LeafIndexEntry => ({
    rev, at: nowMs - 1000, ph: shortHash('x'), nh: shortHash('y'), originKey: 'tab|||', lin, src: 'user',
  });
  const docSource = createDocSource(
    { 'doc-1': { rev: 30, doc: { thumbnailPrompt: 'prueba P5', topic: 'ajeno' } } },
    {
      // the tab typed on: revs 21..30 are all its own keystrokes
      [`doc-1\0${pathKey(['thumbnailPrompt'])}`]: [e(21, 'tabA.70'), e(25, 'tabA.70'), e(30, 'tabA.71')],
      // another tab wrote in between: a real conflict
      [`doc-1\0${pathKey(['topic'])}`]: [e(22, 'tabA.70'), e(26, 'tabB.3')],
    },
  );
  const store = new ClientShadowStore({ storeDir, docSource, now: () => nowMs });
  const v = validateShadowPost(
    makeValidPost({
      tab: 'tabA',
      reports: [
        makeReport({
          site: { label: 'user-textarea', hash: 'k1', frames: [] },
          src: 'user',
          groups: [
            { src: 'user', nOps: 2, ops: [
              { op: 'set', path: ['thumbnailPrompt'], prevHash: shortHash('prueb'), valueHash: shortHash('prueba'), srcRev: 20 },
              { op: 'set', path: ['topic'], prevHash: shortHash('viejo'), valueHash: shortHash('mio'), srcRev: 20 },
            ] },
          ],
        }),
      ],
    }),
  );
  assert.equal(v.ok, true);
  if (!v.ok) return;
  store.ingest(v.post);
  const site = store.getDaySummary()!.sites['user-textarea|k1'];
  assert.equal(site.ownChain, 1, 'own keystrokes after the source rev');
  assert.equal(site.wouldConflict, 1, 'another tab in between is still a conflict');
});
