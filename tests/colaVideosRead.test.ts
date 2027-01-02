import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeColaCreditsFingerprint } from '../server/colaArchiveCredits';
import {
  approveColaVideoItem,
  computeFileSha256Async,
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

test('readColaVideosSnapshot, approveColaVideoItem (sha256 + networks + persistent invalidation), and versioned requestChanges', async () => {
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
            description: 'Final verified description for Pompeya viral v2.',
            descriptionVersion: 'v2',
            noArchiveAssets: true,
            archiveAssetsVersion: 'v2',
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

    const snap = await readColaVideosSnapshot({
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
    assert.match(p1.videoUrl, /^\/api\/cola-videos\/media\/p1\?sha=[0-9a-f]{16}$/);
    assert.match(p1.lightVideoUrl, /^\/api\/cola-videos\/media\/p1\?light=1&sha=[0-9a-f]{16}$/);
    assert.equal(p1.videoSha256.length, 64);
    assert.equal(p1.networks.tiktok.url, '');

    const p2 = snap.items.find((x) => x.id === 'p2')!;
    assert.equal(p2.hasVideo, false);

    // Skeptic R1 #4: empty networks or mismatched networks MUST be rejected (never silently authorize all 5!)
    const emptyNets = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: p1.videoSha256,
      expectedCreditsSha256: p1.creditsFingerprint,
      expectedNetworks: [],
    });
    assert.equal(emptyNets.ok, false);
    assert.equal(emptyNets.status, 400);

    const mismatchNets = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: p1.videoSha256,
      expectedCreditsSha256: p1.creditsFingerprint,
      expectedNetworks: ['youtube'],
    });
    assert.equal(mismatchNets.ok, false);
    assert.equal(mismatchNets.status, 409);

    // Wrong sha256 MUST fail with 409 Conflict
    const wrongSha = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: '0'.repeat(64),
      expectedCreditsSha256: p1.creditsFingerprint,
      expectedNetworks: ['rumble', 'tiktok'],
    });
    assert.equal(wrongSha.ok, false);
    assert.equal(wrongSha.status, 409);

    // Correct version + sha256 + creditsFingerprint + networks MUST approve and record origin='pagina'
    const okApp = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: p1.videoSha256,
      expectedCreditsSha256: p1.creditsFingerprint,
      expectedNetworks: ['rumble', 'tiktok'],
    });
    assert.equal(okApp.ok, true);

    // Skeptic R1 #2: Mutate MP4 on disk -> readColaVideosSnapshot MUST invalidate approval PERSISTENTLY in cola.json!
    const futureMs = Date.now() + 5000;
    writeFakeMp4(mp4, 'content-CHANGED');
    fs.utimesSync(mp4, futureMs / 1000, futureMs / 1000);
    const newSha = await computeFileSha256Async(mp4);
    assert.notEqual(newSha, p1.videoSha256);

    const snapChanged = await readColaVideosSnapshot({ colaFile, allowedRoots: [allowedRoot] });
    const p1Changed = snapChanged.items.find((x) => x.id === 'p1')!;
    assert.equal(p1Changed.viewStatus, 'por_aprobar');
    assert.equal(p1Changed.approvalInvalidated, true);

    const rawInvalidated = JSON.parse(fs.readFileSync(colaFile, 'utf8'));
    assert.equal(rawInvalidated.items[0].status, 'pendiente_ok', 'Invalidation MUST be persisted in cola.json');
    assert.equal(rawInvalidated.items[0].approvedSha256, null);

    // Skeptic R1 #5: requestChanges requires matching version + sha256 and rejects duplicate note
    const staleChg = await requestChangesColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v1-old',
      expectedSha256: newSha,
      note: 'Bajar música',
    });
    assert.equal(staleChg.ok, false);
    assert.equal(staleChg.status, 409);

    const reqChg = await requestChangesColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: newSha,
      note: 'Bajar música en 0:12',
    });
    assert.equal(reqChg.ok, true);

    const dupChg = await requestChangesColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'p1',
      expectedVersion: 'v2',
      expectedSha256: newSha,
      note: 'Bajar música en 0:12',
    });
    assert.equal(dupChg.ok, false);
    assert.equal(dupChg.status, 409);

    // Symlink inside allowed root MUST be rejected
    const sym = path.join(allowedRoot, 'sym.mp4');
    fs.symlinkSync(outsideMp4, sym);
    assert.equal(resolveAllowedColaMediaFile(sym, [allowedRoot]), null);
    assert.equal(resolveColaVideoMediaById('../etc/passwd', { colaFile, allowedRoots: [allowedRoot] }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createColaHumanSessionManager enforces password unlock, CSRF, single-use transaction challenge, rate-limit, and blocks GitHub Pages', () => {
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
  assert.equal(mgr.requireWriteSession(mkReq()).ok, false);

  // 2) Origin from GitHub Pages -> 403
  const ghReq = mkReq({ headers: { host: 'localhost:4200', origin: 'https://raydelw-a11y.github.io' } });
  const ghUnlock = mgr.unlock(ghReq, mkRes(), 'SuperSecretTestPass!');
  assert.equal(ghUnlock.ok, false);
  assert.equal(ghUnlock.status, 403);

  // 3) Valid password unlock -> HttpOnly SameSite=Strict cookie + CSRF
  const res = mkRes();
  const okUnlock = mgr.unlock(mkReq(), res, 'SuperSecretTestPass!');
  assert.equal(okUnlock.ok, true);
  assert.ok(res.headers['set-cookie'].includes('HttpOnly'));
  assert.ok(res.headers['set-cookie'].includes('SameSite=Strict'));
  assert.ok(res.headers['set-cookie'].includes('Max-Age=900')); // 15 min TTL
  const cookiePair = res.headers['set-cookie'].split(';')[0];

  // 4) Cookie + valid CSRF -> ok + single-use challenge bound to (id, version, sha256, networks)
  const writeAuth = mgr.requireWriteSession(
    mkReq({ headers: { host: 'localhost:4200', cookie: cookiePair, 'x-cola-csrf': okUnlock.ok ? okUnlock.csrfToken : '' } })
  );
  assert.equal(writeAuth.ok, true);
  if (writeAuth.ok) {
    const ch = mgr.issueApprovalChallenge(writeAuth.session.sid, {
      id: 'p1',
      version: 'v2',
      sha256: 'a'.repeat(64),
      networks: ['rumble', 'tiktok'],
    });
    // Tampered networks MUST fail and consume nonce
    const badConsume = mgr.consumeApprovalChallenge(writeAuth.session.sid, ch.nonce, {
      id: 'p1',
      version: 'v2',
      sha256: 'a'.repeat(64),
      networks: ['youtube'],
    });
    assert.equal(badConsume.ok, false);
    assert.equal(badConsume.status, 409);

    // Valid challenge works ONCE and rejects replay
    const ch2 = mgr.issueApprovalChallenge(writeAuth.session.sid, {
      id: 'p1',
      version: 'v2',
      sha256: 'a'.repeat(64),
      networks: ['rumble', 'tiktok'],
    });
    assert.equal(
      mgr.consumeApprovalChallenge(writeAuth.session.sid, ch2.nonce, {
        id: 'p1',
        version: 'v2',
        sha256: 'a'.repeat(64),
        networks: ['tiktok', 'rumble'],
      }).ok,
      true
    );
    assert.equal(
      mgr.consumeApprovalChallenge(writeAuth.session.sid, ch2.nonce, {
        id: 'p1',
        version: 'v2',
        sha256: 'a'.repeat(64),
        networks: ['rumble', 'tiktok'],
      }).ok,
      false
    );
  }

  // 5) Rate limit after 5 wrong passwords -> 429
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

test('approveColaVideoItem and requestChangesColaVideoItem accept NFC vs NFD accented folder paths and reject genuinely different files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cola-nfc-'));
  try {
    const allowedRoot = path.join(dir, 'allowed');
    const accentedFolderNfc = '16 Construcci\u00f3n del Titanic';
    const mp4Nfc = path.join(allowedRoot, accentedFolderNfc, 'VC3_Construcci\u00f3n.mp4');
    const otherMp4 = path.join(allowedRoot, accentedFolderNfc, 'VC3_otro.mp4');
    writeFakeMp4(mp4Nfc, 'titanic-vc3-payload');
    writeFakeMp4(otherMp4, 'titanic-vc3-payload');

    // Simulate macOS APFS NFD path returned by fs.realpathSync.native vs NFC stored in cola.json
    const mp4Nfd = mp4Nfc.normalize('NFD');
    assert.notEqual(mp4Nfc, mp4Nfd, 'NFC and NFD strings must differ for accented folder');
    const resolvedNative = resolveAllowedColaMediaFile(mp4Nfc, [allowedRoot]);
    assert.ok(resolvedNative, 'resolveAllowedColaMediaFile must resolve accented path');
    const sha = await computeFileSha256Async(resolvedNative!);

    const colaFile = path.join(dir, 'cola.json');
    fs.writeFileSync(
      colaFile,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '12/30/2026 11:20 PM',
        updatedBy: 'Viral Clips',
        items: [
          {
            id: 'v16-vc3',
            order: 1,
            docLabel: 'Video 16 · Titanic',
            docId: 'doc-16',
            type: 'viral',
            title: 'Construcción del Titanic VC#3',
            version: 'v2',
            filename: 'VC3_Construcción.mp4',
            mp4Path: mp4Nfc,
            description: 'Final verified description for Titanic VC3 v2.',
            descriptionVersion: 'v2',
            noArchiveAssets: true,
            archiveAssetsVersion: 'v2',
            status: 'pendiente_ok',
            targetNetworks: ['rumble', 'facebook', 'instagram', 'tiktok'],
          },
        ],
      })
    );

    const titanicCreditsFp = computeColaCreditsFingerprint(
      'Final verified description for Titanic VC3 v2.',
      [],
      'v2',
      true
    );

    // 1) Approve when cola.json stores NFC path and macOS fs.realpathSync.native returns NFD -> MUST succeed!
    const okApprove = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'v16-vc3',
      expectedVersion: 'v2',
      expectedSha256: sha,
      expectedCreditsSha256: titanicCreditsFp,
      expectedNetworks: ['rumble', 'facebook', 'instagram', 'tiktok'],
    });
    assert.equal(okApprove.ok, true);

    // 2) Request changes with accented NFC folder path -> MUST succeed!
    const okChanges = await requestChangesColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'v16-vc3',
      expectedVersion: 'v2',
      expectedSha256: sha,
      note: 'Ajustar volumen final',
    });
    assert.equal(okChanges.ok, true);

    // 3) Also works when cola.json itself stores NFD path
    const curData = JSON.parse(fs.readFileSync(colaFile, 'utf8'));
    curData.items[0].mp4Path = mp4Nfd;
    fs.writeFileSync(colaFile, JSON.stringify(curData));
    const okApproveNfd = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'v16-vc3',
      expectedVersion: 'v2',
      expectedSha256: sha,
      expectedCreditsSha256: titanicCreditsFp,
      expectedNetworks: ['rumble', 'facebook', 'instagram', 'tiktok'],
    });
    assert.equal(okApproveNfd.ok, true);

    // 4) Replacing mp4Path with a different file with different content -> MUST fail with 409!
    writeFakeMp4(otherMp4, 'different-content');
    curData.items[0].mp4Path = otherMp4;
    curData.items[0].status = 'pendiente_ok';
    fs.writeFileSync(colaFile, JSON.stringify(curData));
    const badApprove = await approveColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'v16-vc3',
      expectedVersion: 'v2',
      expectedSha256: sha,
      expectedCreditsSha256: titanicCreditsFp,
      expectedNetworks: ['rumble', 'facebook', 'instagram', 'tiktok'],
    });
    assert.equal(badApprove.ok, false);
    assert.equal(badApprove.status, 409);

    const badChanges = await requestChangesColaVideoItem({
      colaDir: dir,
      allowedRoots: [allowedRoot],
      id: 'v16-vc3',
      expectedVersion: 'v2',
      expectedSha256: sha,
      note: 'Otro arreglo distinto',
    });
    assert.equal(badChanges.ok, false);
    assert.equal(badChanges.status, 409);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
