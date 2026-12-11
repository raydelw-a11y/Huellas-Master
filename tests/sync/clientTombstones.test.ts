// The page's handling of deleted documentaries (src/utils/cloudSync.ts), run in node with browser stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./assetStubHooks.mjs', import.meta.url);

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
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

const DELETED_KEY = 'huellas_master_deleted_ids_v1';
const persisted = () => JSON.parse(store.get(DELETED_KEY) || '[]');

test('server tombstones are merged in but never written to the device list', () => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [], undeleted: [] });
  sync.markLocalDeletedDocId('doc-mine');
  const heard: string[][] = [];
  const off = sync.onServerTombstonesAdded((ids) => heard.push(ids));
  assert.deepEqual(sync.applyServerTombstones({ tombstones: [{ id: 'doc-srv', deletedAt: '2026-12-11T00:00:00Z' }] }), [
    'doc-srv',
  ]);
  assert.deepEqual(sync.getLocalDeletedDocIds().sort(), ['doc-mine', 'doc-srv']);
  assert.deepEqual(persisted(), ['doc-mine']);
  // A doc deleted on this device and then the next mark keeps only the device's own ids.
  sync.markLocalDeletedDocId('doc-mine-2');
  assert.deepEqual(persisted().sort(), ['doc-mine', 'doc-mine-2']);
  // The same answer again announces nothing new.
  sync.applyServerTombstones({ tombstones: [{ id: 'doc-srv' }] });
  assert.deepEqual(heard, [['doc-srv']]);
  off();
});

test('a merge drops docs the server deleted, from both sides (R0c)', () => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [{ id: 'doc-b' }] });
  const local: any[] = [{ id: 'doc-a', updatedAt: '2026-12-01T00:00:00Z' }, { id: 'doc-b', updatedAt: '2026-12-10T00:00:00Z' }];
  const remote: any[] = [{ id: 'doc-b', updatedAt: '2026-12-11T00:00:00Z' }, { id: 'doc-c', updatedAt: '2026-12-02T00:00:00Z' }];
  const merged = sync.mergeDocumentariesLists(local, remote, sync.getLocalDeletedDocIds());
  assert.deepEqual(merged.map((d: any) => d.id).sort(), ['doc-a', 'doc-c']);
});

test('an undelete shows the doc again, also on the device that deleted it (R0e)', () => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [], undeleted: [] });
  sync.markLocalDeletedDocId('doc-x');
  sync.applyServerTombstones({ tombstones: [{ id: 'doc-x' }] });
  assert.ok(sync.getLocalDeletedDocIds().includes('doc-x'));
  sync.applyServerTombstones({ tombstones: [], undeleted: ['doc-x'] });
  assert.deepEqual(sync.getLocalDeletedDocIds(), []);
  assert.deepEqual(persisted(), []);
  const merged = sync.mergeDocumentariesLists([], [{ id: 'doc-x' } as any], sync.getLocalDeletedDocIds());
  assert.deepEqual(merged.map((d: any) => d.id), ['doc-x']);
});

test('a stale copy only adds tombstones, and an answer from an older server changes nothing', () => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [{ id: 'doc-1' }] });
  sync.applyServerTombstones({ tombstones: [{ id: 'doc-2' }] }, { addOnly: true });
  assert.deepEqual(sync.getLocalDeletedDocIds().sort(), ['doc-1', 'doc-2']);
  assert.deepEqual(sync.applyServerTombstones({ codeMtimeMs: 1, docsRevision: 2 }), []);
  assert.deepEqual(sync.getLocalDeletedDocIds().sort(), ['doc-1', 'doc-2']);
});

test('the old page does not throw on the answer to a PUT of a deleted doc', () => {
  const out: any = sync.normalizeDocumentaryVoiceoverAudio({ deleted: true, _notSaved: true } as any);
  assert.notEqual(out?.id, 'doc-anything');
  assert.equal(out?.id, undefined);
});

test('a delete made on GitHub Pages goes into doc-tombstones.json in the same push commit', async () => {
  store.clear();
  sync.applyServerTombstones({ tombstones: [], undeleted: [] });
  store.set('huellas_master_gh_token', 'test-token');
  sync.markLocalDeletedDocId('doc-gone');
  sync.queueRemoteTombstone('doc-gone', 'Borrado');
  const remoteDocs = [{ id: 'doc-keep', title: 'Keep', updatedAt: '2026-12-01T00:00:00Z' }, { id: 'doc-gone', title: 'Borrado' }];
  const remoteTombs = { tombstones: [{ id: 'doc-old', deletedAt: '2026-11-01T00:00:00.000Z' }], undeleted: [] };
  const blobs: string[] = [];
  let treeBody: any = null;
  let commitBody: any = null;
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init?: any) => {
    const u = String(url);
    const json = (body: unknown, status = 200) =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    if (u.includes('/git/ref/heads/')) return json({ object: { sha: 'c0' } });
    if (u.includes('/git/commits/c0')) return json({ tree: { sha: 't0' } });
    if (u.includes('/git/trees/t0')) {
      return json({
        tree: [
          { path: 'data/documentaries.json', sha: 'docs-sha' },
          { path: 'data/doc-tombstones.json', sha: 'tombs-sha' },
        ],
      });
    }
    if (u.endsWith('/git/blobs/docs-sha') || u.includes('/git/blobs/docs-sha?')) return json(JSON.stringify(remoteDocs));
    if (u.endsWith('/git/blobs/tombs-sha') || u.includes('/git/blobs/tombs-sha?')) return json(JSON.stringify(remoteTombs));
    if (u.endsWith('/git/blobs') && init?.method === 'POST') {
      blobs.push(JSON.parse(init.body).content);
      return json({ sha: `new-blob-${blobs.length}` });
    }
    if (u.endsWith('/git/trees') && init?.method === 'POST') {
      treeBody = JSON.parse(init.body);
      return json({ sha: 't1' });
    }
    if (u.endsWith('/git/commits') && init?.method === 'POST') {
      commitBody = JSON.parse(init.body);
      return json({ sha: 'c1' });
    }
    if (u.includes('/git/refs/heads/') && init?.method === 'PATCH') return json({ ok: true });
    return json({}, 404);
  };
  try {
    const result = await sync.pushDocumentariesToGitHub([{ id: 'doc-keep', title: 'Keep', updatedAt: '2026-12-01T00:00:00Z' } as any]);
    assert.deepEqual(result, { synced: true });
  } finally {
    (globalThis as any).fetch = realFetch;
  }
  const paths = treeBody.tree.map((e: any) => e.path).sort();
  assert.deepEqual(paths, [
    'data/doc-tombstones.json',
    'data/documentaries.json',
    'docs/data/doc-tombstones.json',
    'docs/data/documentaries.json',
  ]);
  const pushedList = JSON.parse(blobs[0]);
  assert.deepEqual(pushedList.map((d: any) => d.id), ['doc-keep']);
  const pushedTombs = JSON.parse(blobs[1]);
  assert.deepEqual(pushedTombs.tombstones.map((t: any) => t.id), ['doc-old', 'doc-gone']);
  assert.match(commitBody.message, /borrado en GitHub Pages/);
  assert.deepEqual(JSON.parse(store.get('huellas_master_pending_tombstones_v1') || '[]'), []);
  assert.ok(sync.getLocalDeletedDocIds().includes('doc-old'));
});
