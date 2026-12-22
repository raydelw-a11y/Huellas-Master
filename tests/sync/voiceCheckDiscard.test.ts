// 12/22/2026: POST /api/voice-check/discard deletes the folder of ONE correction, never anything above it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerVoiceCheckRoutes, safeId } from '../../server/voiceCheck';

test('voiceCheck.anIdIsNeverTheFolderAbove', () => {
  for (const dots of ['.', '..', '...', ' .. ', '../', '/..', '..\\', '%2e%2e'.replace(/%2e/g, '.')]) assert.equal(safeId(dots), '', JSON.stringify(dots));
  assert.equal(safeId('../..'), '....'.length ? '' : 'x');
  assert.equal(safeId('doc-1797699974934-35rs'), 'doc-1797699974934-35rs');
  assert.equal(safeId('fix_12.b'), 'fix_12.b');
  assert.equal(safeId('..a'), '..a');
  assert.equal(safeId('a/../b'), 'a..b');
  assert.equal(safeId(null), '');
});

test('voiceCheck.discardDeletesOneCorrectionAndNothingElse', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-voz-')));
  try {
    // a store like the real one: the documentaries' store and its copies beside the voice checks
    const storeRoot = path.join(base, 'almacen');
    const fix = (doc: string, id: string) => path.join(storeRoot, 'voice-checks', doc, 'fixes', id);
    for (const d of [path.join(storeRoot, 'doc-store'), path.join(storeRoot, 'doc-backups'), path.join(storeRoot, 'fixes'), fix('doc-1', 'fix-a'), fix('doc-1', 'fix-b'), fix('doc-2', 'fix-a')]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'dato.json'), '{}');
    }
    fs.writeFileSync(path.join(base, 'vecino.txt'), 'x');
    const routes = new Map<string, (req: any, res: any) => void>();
    const app = { get: () => {}, post: (p: string, h: any) => void routes.set(p, h), put: () => {}, delete: () => {}, use: () => {} };
    registerVoiceCheckRoutes(app, { storeRoot, readDocumentaries: () => [] } as any);
    const discard = routes.get('/api/voice-check/discard');
    assert.ok(discard, 'the route is registered');
    const call = (body: any) => {
      let sent: any = null;
      discard!({ body }, { json: (v: any) => (sent = v), status: () => ({ json: (v: any) => (sent = v) }) });
      return sent;
    };
    const everything = () => {
      const out: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          out.push(path.relative(base, p));
          if (e.isDirectory()) walk(p);
        }
      };
      walk(base);
      return out.sort();
    };
    const before = everything();
    // ids made of dots (or that end up empty) delete nothing: not the store, not the documentary's checks, not «fixes»
    for (const body of [
      { docId: '..', fixId: '..' },
      { docId: '..', fixId: 'fixes' },
      { docId: '.', fixId: '..' },
      { docId: 'doc-1', fixId: '..' },
      { docId: 'doc-1', fixId: '.' },
      { docId: '..', fixId: 'doc-store' },
      { docId: '../..', fixId: '../..' },
      { docId: 'doc-1', fixId: '' },
      { docId: '', fixId: 'fix-a' },
      { docId: '///', fixId: '%%%' },
      {},
      null,
    ]) {
      assert.ok(call(body), JSON.stringify(body));
      assert.deepEqual(everything(), before, JSON.stringify(body));
    }
    // a real correction is deleted, alone
    call({ docId: 'doc-1', fixId: 'fix-a' });
    assert.deepEqual(
      everything(),
      before.filter((p) => !p.startsWith(path.join('almacen', 'voice-checks', 'doc-1', 'fixes', 'fix-a')))
    );
    assert.ok(fs.existsSync(fix('doc-1', 'fix-b')) && fs.existsSync(fix('doc-2', 'fix-a')));
    // one that is not there: nothing happens
    call({ docId: 'doc-1', fixId: 'no-existe' });
    assert.ok(fs.existsSync(path.join(storeRoot, 'doc-store', 'dato.json')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
