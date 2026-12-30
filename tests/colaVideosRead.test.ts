import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  approveColaVideoItem,
  computeFileSha256Cached,
  mapColaRawStatus,
  parseByteRange,
  readColaVideosSnapshot,
  requestChangesColaVideoItem,
  resolveAllowedColaMediaFile,
  resolveColaVideoMediaById,
  sanitizeHttpUrl,
} from '../server/colaVideosRead';
import { createColaHumanSessionManager } from '../server/colaHumanSession';

function writeFakeMp4(filePath: string, payload = 'v1') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(2048, 0);
  buf.write('ftypisom', 4, 'latin1');
  buf.write(payload, 32, 'utf8');
  fs.writeFileSync(filePath, buf);
}

test('mapColaRawStatus and sanitizeHttpUrl map all statuses and block unsafe URLs', () => {
  assert.equal(mapColaRawStatus('pendiente_ok'), 'por_aprobar');
  assert.equal(mapColaRawStatus('cambios'), 'en_arreglo');
  assert.equal(mapColaRawStatus('aprobado'), 'aprobado');
  assert.equal(mapColaRawStatus('publicado'), 'publicado');
  assert.equal(mapColaRawStatus('en_cola'), 'en_cola');
  assert.equal(mapColaRawStatus('running'), 'en_produccion');

  assert.equal(sanitizeHttpUrl('https://rumble.com/shorts/v7klqeq'), 'https://rumble.com/shorts/v7klqeq');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('file:///etc/passwd'), '');
});

test('readColaVideosSnapshot, approveColaVideoItem (sha256 bound + auto-invalidation), and requestChangesColaVideoItem', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cola-test-'));
  try {
    const allowedRoot = path.join(dir, 'allowed');
    const mp4 = path.join(allowedRoot, 'v1.mp4');
    writeFakeMp4(mp4, 'content-a');
    const outsideMp4 = path.join(dir, 'outside.mp4');
    writeFakeMp4(outsideMp4, 'outside');

    const colaFile = path.join(dir, 'cola.json');
    fs.writeFileSync(
      colaFile,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '12/30/2026 4:24 PM',
        updatedBy: 'SMM',
        items: [
          {
            id: 'p1',
            order: 1,
            docLabel: 'Video 16 · Titanic',
            docId: 'doc-16',
            pieceType: 'viral',
            lang: 'en',
            title: 'Titanic Clip 1',
            version: 'v2',
            status: 'pendiente_ok',
            durationSec: 58.4,
            mp4Path: mp4,
            filename: 'v1.mp4',
            targetNetworks: ['rumble', 'tiktok'],
            networks: {
              rumble: { published: false, url: '', at: '' },
              tiktok: { published: true, url: 'javascript:alert(1)', at: '' },
            },
          },
          {
            id: 'p2',
            order: 2,
            docLabel: 'Video 33 · Flota',
            docId: 'doc-33',
            pieceType: 'trailer',
            lang: 'es',
            title: 'Tráiler Flota',
            status: 'pendiente_ok',
            mp4Path: outsideMp4,
          },
        ],
      })
    );

    const snap = readColaVideosSnapshot({
      colaFile,
      allowedRoots: [allowedRoot],
      liveJobs: [
        { id: 'run-1', docId: 'doc-15', title: 'Krakatoa en curso', pieceType: 'viral', status: 'running', lane: 'FLOW' },
      ],
    });
    assert.equal(snap.counts.en_produccion, 1);
    assert.equal(snap.counts.por_aprobar, 2);

    const p1 = snap.items.find((x) => x.id === 'p1')!;
    assert.equal(p1.hasVideo, true);
    assert.equal(p1.videoUrl, '/api/cola-videos/media/p1');
    assert.equal(p1.lightVideoUrl, '/api/cola-videos/media/p1?light=1');
    assert.ok(p1.videoSha256.length === 64);
    assert.equal(p1.networks.tiktok.url, '');

    const p2 = snap.items.find((x) => x.id === 'p2')!;
    assert.equal(p2.hasVideo, false);

    // Wrong sha256 MUST fail with 409 Conflict
    const wrongSha = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: '0'.repeat(64),
    });
    assert.equal(wrongSha.ok, false);
    assert.equal(wrongSha.status, 409);

    // Correct version + sha256 MUST approve and record origin='pagina' + approvedSha256
    const okApp = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: p1.videoSha256,
    });
    assert.equal(okApp.ok, true);
    if (okApp.ok) {
      assert.equal(okApp.approvedSha256, p1.videoSha256);
      assert.deepEqual(okApp.approvedNetworks, ['rumble', 'tiktok']);
    }
    const rawAfter = JSON.parse(fs.readFileSync(colaFile, 'utf8'));
    assert.equal(rawAfter.items[0].status, 'aprobado');
    assert.equal(rawAfter.items[0].approvedOrigin, 'pagina');
    assert.equal(rawAfter.items[0].approvedBy, 'Raydel (página)');
    assert.ok(fs.existsSync(path.join(dir, 'cambios.jsonl')));

    // Mutate the MP4 file on disk -> readColaVideosSnapshot MUST auto-invalidate approval back to por_aprobar!
    const futureMs = Date.now() + 5000;
    writeFakeMp4(mp4, 'content-CHANGED');
    fs.utimesSync(mp4, futureMs / 1000, futureMs / 1000);
    assert.notEqual(computeFileSha256Cached(mp4), p1.videoSha256);
    const snapChanged = readColaVideosSnapshot({ colaFile, allowedRoots: [allowedRoot] });
    const p1Changed = snapChanged.items.find((x) => x.id === 'p1')!;
    assert.equal(p1Changed.viewStatus, 'por_aprobar');
    assert.equal(p1Changed.approvalInvalidated, true);

    // Request changes clears approval and stores changesNote
    const reqChg = await requestChangesColaVideoItem({ colaDir: dir, id: 'p1', note: 'Bajar música en 0:12' });
    assert.equal(reqChg.ok, true);
    const rawChg = JSON.parse(fs.readFileSync(colaFile, 'utf8'));
    assert.equal(rawChg.items[0].status, 'cambios');
    assert.equal(rawChg.items[0].changesNote, 'Bajar música en 0:12');
    assert.equal(rawChg.items[0].approvedSha256, null);

    // Symlink inside allowed root MUST be rejected
    const sym = path.join(allowedRoot, 'sym.mp4');
    fs.symlinkSync(outsideMp4, sym);
    assert.equal(resolveAllowedColaMediaFile(sym, [allowedRoot]), null);
    assert.equal(resolveColaVideoMediaById('../etc/passwd', { colaFile, allowedRoots: [allowedRoot] }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createColaHumanSessionManager blocks localhost/agent requests without human password, enforces CSRF, rate-limit, and blocks GitHub Pages', () => {
  const mgr = createColaHumanSessionManager({ getExpectedPassword: () => 'SuperSecretTestPass!' });

  const mkReq = (overrides: Record<string, any> = {}): any => ({
    headers: { host: 'localhost:4200', ...(overrides.headers || {}) },
    socket: { remoteAddress: '127.0.0.1' },
    secure: false,
    ...overrides,
  });
  const mkRes = () => {
    const hdrs: Record<string, string> = {};
    return {
      headers: hdrs,
      setHeader(k: string, v: string) {
        hdrs[k.toLowerCase()] = v;
      },
    } as any;
  };

  // 1) Localhost agent WITHOUT human session cookie -> 401
  const noCookie = mgr.requireWriteSession(mkReq());
  assert.equal(noCookie.ok, false);
  assert.equal(noCookie.status, 401);

  // 2) Origin from GitHub Pages -> 403
  const ghReq = mkReq({ headers: { host: 'localhost:4200', origin: 'https://raydelw-a11y.github.io' } });
  const ghUnlock = mgr.unlock(ghReq, mkRes(), 'SuperSecretTestPass!');
  assert.equal(ghUnlock.ok, false);
  assert.equal(ghUnlock.status, 403);

  // 3) Valid password unlock issues HttpOnly SameSite=Strict cookie + CSRF token
  const res = mkRes();
  const okUnlock = mgr.unlock(mkReq(), res, 'SuperSecretTestPass!');
  assert.equal(okUnlock.ok, true);
  assert.ok(res.headers['set-cookie'].includes('HttpOnly'));
  assert.ok(res.headers['set-cookie'].includes('SameSite=Strict'));
  const cookiePair = res.headers['set-cookie'].split(';')[0];

  // 4) Cookie without CSRF header -> 403
  const noCsrf = mgr.requireWriteSession(mkReq({ headers: { host: 'localhost:4200', cookie: cookiePair } }));
  assert.equal(noCsrf.ok, false);
  assert.equal(noCsrf.status, 403);

  // 5) Cookie + valid CSRF header -> ok
  const okWrite = mgr.requireWriteSession(
    mkReq({ headers: { host: 'localhost:4200', cookie: cookiePair, 'x-cola-csrf': okUnlock.ok ? okUnlock.csrfToken : '' } })
  );
  assert.equal(okWrite.ok, true);

  // 6) Rate limit after 5 wrong passwords -> 429
  for (let i = 0; i < 5; i++) {
    const bad = mgr.unlock(mkReq({ socket: { remoteAddress: '10.0.0.9' } }), mkRes(), 'wrong');
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);
  }
  const blocked = mgr.unlock(mkReq({ socket: { remoteAddress: '10.0.0.9' } }), mkRes(), 'SuperSecretTestPass!');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 429);
});

test('parseByteRange handles full, partial, suffix, and invalid byte ranges', () => {
  assert.deepEqual(parseByteRange(undefined, 1000), { ok: true, start: 0, end: 999, partial: false });
  assert.deepEqual(parseByteRange('bytes=0-499', 1000), { ok: true, start: 0, end: 499, partial: true });
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { ok: true, start: 500, end: 999, partial: true });
  assert.deepEqual(parseByteRange('bytes=-200', 1000), { ok: true, start: 800, end: 999, partial: true });
  assert.deepEqual(parseByteRange('bytes=1000-1200', 1000), { ok: false });
  assert.deepEqual(parseByteRange('bytes=500-200', 1000), { ok: false });
  assert.deepEqual(parseByteRange('invalid', 1000), { ok: false });
});
