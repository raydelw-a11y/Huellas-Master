// The device cache at page load (src/utils/cloudSync.ts), run in node with browser stubs. Video 35 was overwritten on
// 12/16 7:44 PM and 12/17 7:26 AM by a page that opened with a copy frozen in its cache (a backup of its Stage 1 that
// stayed behind once a newer one no longer fit) and saved it with a fresh date before merging with GitHub's copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./assetStubHooks.mjs', import.meta.url);

const store = new Map<string, string>();
let refuse: (key: string, value: string) => boolean = () => false;
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => {
    if (refuse(k, String(v))) {
      const e = new Error('quota');
      e.name = 'QuotaExceededError';
      throw e;
    }
    store.set(k, String(v));
  },
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: (i: number) => Array.from(store.keys())[i] ?? null,
  get length() {
    return store.size;
  },
};
(globalThis as any).window = globalThis;
(globalThis as any).location = {
  hostname: 'raydelw-a11y.github.io',
  origin: 'https://raydelw-a11y.github.io',
  protocol: 'https:',
  host: 'raydelw-a11y.github.io',
  href: 'https://raydelw-a11y.github.io/Huellas-Master/',
  pathname: '/Huellas-Master/',
  search: '',
  hash: '',
};

const sync = await import('../../src/utils/cloudSync');
const BACKUP_KEY = 'huellas_master_recent_docs_backup_v2';

const doc = (over: Record<string, unknown>) =>
  ({
    id: 'doc-v35',
    title: 'Video 35',
    createdAt: '2026-12-10T10:00:00.000Z',
    clips: [],
    references: [],
    ...over,
  }) as any;

test('a recent-docs backup that no longer fits is removed, never left behind as an old copy', () => {
  store.clear();
  refuse = () => false;
  sync.saveLocalCachedDocumentaries([doc({ topic: 'Etapa 1', updatedAt: '2026-12-12T10:00:00.000Z' })]);
  assert.ok(store.get(BACKUP_KEY)?.includes('Etapa 1'), 'the backup is written while it fits');
  refuse = (k) => k === BACKUP_KEY;
  sync.saveLocalCachedDocumentaries([doc({ topic: 'Etapa 9', updatedAt: '2026-12-17T11:00:00.000Z' })]);
  assert.equal(store.has(BACKUP_KEY), false, 'the Stage 1 backup is gone');
  refuse = () => true; // nothing fits: the page opens with no copy of its own instead of the frozen one
  sync.saveLocalCachedDocumentaries([doc({ topic: 'Etapa 9', updatedAt: '2026-12-17T11:05:00.000Z' })]);
  const cached = sync.loadLocalCachedDocumentaries();
  assert.ok(!cached.some((d) => d.topic === 'Etapa 1'));
});

test('a cached copy that keeps its own date loses to the remote copy; given a fresh date, it wins (why the page saves nothing before its first merge)', () => {
  const remote = doc({
    rev: 1797482266105,
    topic: 'Life aboard the 1715 Spanish Treasure Fleet',
    clipDurationMode: '10_SEGUNDOS',
    rawMetadataText: 'TÍTULO …',
    primaryLanguageLocked: true,
    promptConfig: { TEMA_VIDEO: 'Life aboard…', DURACION_CLIPS: '10_SEGUNDOS', STAGE9_TITLE_OPTIONS: '[…]' },
    updatedAt: '2026-12-17T11:23:27.728Z',
  });
  const frozen = doc({
    topic: '',
    clipDurationMode: '8_SEGUNDOS',
    rawMetadataText: '',
    primaryLanguageLocked: false,
    promptConfig: { DURACION_CLIPS: '8_SEGUNDOS' },
    updatedAt: '2026-12-12T10:00:00.000Z',
  });
  const kept = sync.mergeDocumentariesLists([frozen], [remote], []).find((d) => d.id === 'doc-v35')!;
  assert.equal(kept.topic, remote.topic);
  assert.equal(kept.clipDurationMode, '10_SEGUNDOS');
  assert.equal(kept.rawMetadataText, remote.rawMetadataText);
  assert.equal((kept as any).rev, remote.rev);
  assert.equal(kept.promptConfig?.STAGE9_TITLE_OPTIONS, '[…]');
  const stamped = { ...frozen, updatedAt: '2026-12-17T12:26:40.629Z' };
  const lost = sync.mergeDocumentariesLists([stamped], [remote], []).find((d) => d.id === 'doc-v35')!;
  assert.equal(lost.clipDurationMode, '8_SEGUNDOS', 'the frozen copy with a fresh date wins: the incident');
});
