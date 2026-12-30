import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONTINUITY_HOLD_KILL_SWITCH_FILE,
  REF_CACHE_INDEX_FILE,
  refCacheDirFor,
  resolveRefFile,
} from '../server/refCache';
import {
  REF_CACHE_ACTIVE_FILE,
  REF_CACHE_DISABLED_FILE,
  appendContinuityAddendumToPrompt,
  createSheetFileTracker,
  evaluateDocContinuityGate,
  inferRefCacheCategory,
  isRefCacheWiringEnabled,
  mergeStripIntoVideoReviewAttachments,
  persistDataUrlRefToCache,
  persistFileRefToCache,
  prepareClipRefStrip,
  resolveClipContinuityRefs,
} from '../server/refCacheWiring';
import { fileReviewPrompt } from '../server/reviewFile';
import { reviewPromptFor } from '../server/geminiProduction';

// Minimal valid 1x1 JPEG bytes padded to >128 bytes so persistDataUrlRefToCache accepts it cleanly.
function makeDummyJpegBuffer(seed = 1): Buffer {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const payload = Buffer.alloc(192, seed & 0xff);
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([header, payload, tail]);
}

function makeDummyJpegDataUrl(seed = 1): string {
  return `data:image/jpeg;base64,${makeDummyJpegBuffer(seed).toString('base64')}`;
}

test('Hoja 3 hot switch: OFF by default, ON only with ref-cache-activo, immediately killed by ref-cache-apagado', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-h3-sw-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(isRefCacheWiringEnabled(tmp), false, 'must be OFF by default');

  fs.writeFileSync(path.join(tmp, REF_CACHE_ACTIVE_FILE), '1\n');
  assert.equal(isRefCacheWiringEnabled(tmp), true, 'must turn ON when ref-cache-activo exists');

  fs.writeFileSync(path.join(tmp, REF_CACHE_DISABLED_FILE), '1\n');
  assert.equal(isRefCacheWiringEnabled(tmp), false, 'ref-cache-apagado must override ref-cache-activo');
});

test('Hoja 3 Paso A: FLOW_AUTO sheet persists in ref-cache, Vids resolves without 04_Referencias, redo overwrites sha256', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-h3-a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const first = await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-prueba-h3',
    tag: '@Capitan_Alvarez',
    category: 'personaje',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(11),
  });
  assert.equal(first.ok, true);
  assert.ok(first.entry);
  assert.equal(first.entry.category, 'persona');

  const ship = await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-prueba-h3',
    tag: '@Galeon_San_Jose',
    category: 'barco',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(22),
  });
  assert.equal(ship.ok, true);
  assert.equal(ship.entry?.category, 'barco');

  // Resolve from Vids with NO 04_Referencias folder on disk
  const clip = {
    clipNumber: 4,
    imagePrompt: 'Medium shot of @Capitan_Alvarez standing on deck of @Galeon_San_Jose at dawn',
    videoPrompt: '@Capitan_Alvarez raises his spyglass as @Galeon_San_Jose cuts through waves',
  };
  const resolved = resolveClipContinuityRefs({
    storeRoot: tmp,
    docId: 'doc-prueba-h3',
    clip,
    preferCache: false,
  });
  assert.equal(resolved.length, 2);
  assert.deepEqual(
    resolved.map((r) => [r.tag, r.category]),
    [
      ['@Capitan_Alvarez', 'persona'],
      ['@Galeon_San_Jose', 'barco'],
    ]
  );

  // Redo overwrites entry and updates sha256
  const redo = await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-prueba-h3',
    tag: '@Capitan_Alvarez',
    category: 'personaje',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(99),
  });
  assert.equal(redo.ok, true);
  assert.notEqual(redo.entry?.sha256, first.entry?.sha256, 'redo must update sha256');
  const resolvedAfter = resolveRefFile({ storeRoot: tmp, docId: 'doc-prueba-h3', tag: '@Capitan_Alvarez' });
  assert.equal(resolvedAfter.ok, true);
  assert.equal(resolvedAfter.entry?.sha256, redo.entry?.sha256);
});

test('Hoja 3 Paso B: strip builder + reviewPromptFor + fileReviewPrompt preserve VEREDICTO/CAUSA at the end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-h3-b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-strip',
    tag: '@Capitan_Alvarez',
    category: 'persona',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(33),
  });
  await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-strip',
    tag: '@Galeon_San_Jose',
    category: 'barco',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(44),
  });

  const outStrip = path.join(tmp, 'tira.jpg');
  const built = await prepareClipRefStrip({
    storeRoot: tmp,
    docId: 'doc-strip',
    clip: { imagePrompt: '@Capitan_Alvarez on @Galeon_San_Jose', videoPrompt: '' },
    outJpgPath: outStrip,
    builder: async (_refs, dest) => {
      fs.writeFileSync(dest, makeDummyJpegBuffer(55));
      return true;
    },
  });
  assert.equal(built.stripPath, outStrip);
  assert.equal(built.refs.length, 2);

  // reviewPromptFor with continuityRefs keeps VEREDICTO as second-to-last line and CAUSA as last line
  const revPrompt = reviewPromptFor(
    { clipNumber: 2, videoPrompt: '@Capitan_Alvarez looks across the sea from @Galeon_San_Jose' },
    [0.5, 2.5, 5.0, 7.5],
    { durationSec: 8, contactSheet: true, continuityRefs: built.refs }
  );
  assert.match(revPrompt, /1 tira de fichas de referencia/);
  assert.match(revPrompt, /CONTINUIDAD CONTRA TIRA DE FICHAS ADJUNTA/);
  assert.match(revPrompt, /Galeon_San_Jose \(barco\)/);
  const revLines = revPrompt.trim().split('\n');
  assert.ok(revLines.at(-2)?.startsWith('VEREDICTO:'), `expected VEREDICTO at(-2), got: ${revLines.at(-2)}`);
  assert.ok(revLines.at(-1)?.startsWith('CAUSA:'), `expected CAUSA at(-1), got: ${revLines.at(-1)}`);

  // fileReviewPrompt with continuityRefs also keeps VEREDICTO at(-2) and CAUSA at(-1)
  const filePrompt = fileReviewPrompt({
    request: 'Prompt de la escena: «@Capitan_Alvarez on deck»',
    portal: false,
    seconds: 8,
    frameTimes: [0.5, 4.0, 7.5],
    contactSheet: true,
    continuityRefs: built.refs,
  });
  assert.match(filePrompt, /1 tira de fichas de referencia/);
  assert.match(filePrompt, /CONTINUIDAD CONTRA TIRA DE FICHAS ADJUNTA/);
  const fileLines = filePrompt.trim().split('\n');
  assert.ok(fileLines.at(-2)?.startsWith('VEREDICTO:'));
  assert.ok(fileLines.at(-1)?.startsWith('CAUSA:'));

  // Without continuityRefs, appendContinuityAddendumToPrompt is a no-op
  assert.equal(appendContinuityAddendumToPrompt('hola', []), 'hola');
  assert.equal(inferRefCacheCategory('entorno_hero', '@Puerto_Cartagena'), 'lugar');
});

test('Hoja 3 Paso C: legacy doc (Doc 36) never blocks; corrupt/foreign index fails closed; new doc uses progressive gate', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-h3-c-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) Legacy in-progress doc (rendered clips exist, empty ref-cache) -> legacy-warn, 0 blockedClips
  const legacy = evaluateDocContinuityGate({
    storeRoot: tmp,
    docId: 'doc-36-legado',
    references: [{ tag: '@Capitan_Alvarez', category: 'persona' }],
    clipTags: [{ clipNumber: 12, tags: ['@Capitan_Alvarez'] }],
    hasExistingRenderedClips: true,
  });
  assert.equal(legacy.mode, 'legacy-warn');
  assert.deepEqual(legacy.blockedClips, []);

  // 2) New doc without sheets -> strict-hold with blockedClips [1]
  const fresh = evaluateDocContinuityGate({
    storeRoot: tmp,
    docId: 'doc-nuevo',
    references: [{ tag: '@Capitan_Alvarez', category: 'persona' }],
    clipTags: [{ clipNumber: 1, tags: ['@Capitan_Alvarez'] }],
    hasExistingRenderedClips: false,
  });
  assert.equal(fresh.mode, 'strict-hold');
  assert.deepEqual(fresh.blockedClips, [1]);

  // 3) Kill switch continuidad-freno-apagado turns strict-hold into legacy-warn
  fs.writeFileSync(path.join(tmp, CONTINUITY_HOLD_KILL_SWITCH_FILE), '1\n');
  const killed = evaluateDocContinuityGate({
    storeRoot: tmp,
    docId: 'doc-nuevo',
    references: [{ tag: '@Capitan_Alvarez', category: 'persona' }],
    clipTags: [{ clipNumber: 1, tags: ['@Capitan_Alvarez'] }],
    hasExistingRenderedClips: false,
  });
  assert.equal(killed.mode, 'legacy-warn');
  assert.deepEqual(killed.blockedClips, []);
  fs.rmSync(path.join(tmp, CONTINUITY_HOLD_KILL_SWITCH_FILE), { force: true });

  // 4) Corrupt / foreign refs-canon.json fails closed with indexError
  const dir = refCacheDirFor(tmp, 'doc-corrupto');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, REF_CACHE_INDEX_FILE),
    JSON.stringify({ schemaVersion: 1, docId: 'otro-doc-distinto', updatedAt: new Date().toISOString(), entries: {} })
  );
  const corrupt = evaluateDocContinuityGate({
    storeRoot: tmp,
    docId: 'doc-corrupto',
    references: [],
    clipTags: [{ clipNumber: 1, tags: ['@Capitan_Alvarez'] }],
    hasExistingRenderedClips: false,
  });
  assert.ok(corrupt.indexError, 'foreign docId index must report indexError');
});

test('Hoja 3 invariant: peekDoc( count in server/geminiProduction.ts remains strictly 4', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  const matches = src.match(/peekDoc\(/g) || [];
  assert.equal(matches.length, 4, `expected strictly 4 peekDoc( calls, got ${matches.length}`);
});

test('Skeptic #1: Flow cleanup deletes ONLY owned temp sheets and NEVER deletes 04_Referencias or ref-cache files', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sk1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const permDocRef = path.join(tmp, '04_Referencias_Capitan.jpg');
  const permCacheRef = path.join(tmp, 'ref_cache_Capitan.jpg');
  const tempFlowRef = path.join(tmp, 'ficha_temp_Flow.jpg');
  fs.writeFileSync(permDocRef, makeDummyJpegBuffer(1));
  fs.writeFileSync(permCacheRef, makeDummyJpegBuffer(2));
  fs.writeFileSync(tempFlowRef, makeDummyJpegBuffer(3));

  const tracker = createSheetFileTracker();
  tracker.setCached('@Capitan_Doc', permDocRef);
  tracker.setCached('@Capitan_Cache', permCacheRef);
  tracker.setTemp('@Capitan_Temp', tempFlowRef);

  tracker.cleanupOwnedTempFiles();

  assert.equal(fs.existsSync(tempFlowRef), false, 'owned temp file must be cleaned up');
  assert.equal(fs.existsSync(permDocRef), true, 'permanent 04_Referencias file MUST NOT be deleted');
  assert.equal(fs.existsSync(permCacheRef), true, 'permanent ref-cache file MUST NOT be deleted');

  // Static guard on server/geminiProduction.ts: never iterate sheetFiles.values() with rmSync
  const src = fs.readFileSync(path.resolve(process.cwd(), 'server/geminiProduction.ts'), 'utf8');
  assert.equal(/for\s*\(\s*const\s+\w+\s+of\s+sheetFiles\.values\(\)\s*\)/.test(src), false);
  assert.match(src, /sheetFiles\.cleanupOwnedTempFiles\(\)/);
});

test('Skeptic #2: manual canonical sheet in ref-cache is NEVER overwritten automatically by Gemini/Vids/Flow', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sk2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const manualPath = path.join(tmp, 'manual_capitan.jpg');
  const oldDocFolderPath = path.join(tmp, 'old_folder_capitan.jpg');
  fs.writeFileSync(manualPath, makeDummyJpegBuffer(77));
  fs.writeFileSync(oldDocFolderPath, makeDummyJpegBuffer(12));

  const savedManual = await persistFileRefToCache({
    storeRoot: tmp,
    docId: 'doc-manual-guard',
    tag: '@Capitan_Alvarez',
    category: 'persona',
    source: 'manual',
    sourcePath: manualPath,
  });
  assert.equal(savedManual.ok, true);
  assert.equal(savedManual.entry?.source, 'manual');

  // Automatic Vids/Gemini save from old 04_Referencias MUST NOT overwrite manual entry
  const autoFromFolder = await persistFileRefToCache({
    storeRoot: tmp,
    docId: 'doc-manual-guard',
    tag: '@Capitan_Alvarez',
    category: 'persona',
    source: 'vids',
    sourcePath: oldDocFolderPath,
  });
  assert.equal(autoFromFolder.ok, false);
  assert.equal(autoFromFolder.skippedManual, true);

  // Automatic Flow dataUrl save MUST NOT overwrite manual entry
  const autoFromFlow = await persistDataUrlRefToCache({
    storeRoot: tmp,
    docId: 'doc-manual-guard',
    tag: '@Capitan_Alvarez',
    category: 'persona',
    source: 'flow',
    dataUrl: makeDummyJpegDataUrl(13),
  });
  assert.equal(autoFromFlow.ok, false);
  assert.equal(autoFromFlow.skippedManual, true);

  const resolved = resolveRefFile({ storeRoot: tmp, docId: 'doc-manual-guard', tag: '@Capitan_Alvarez' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.entry?.sha256, savedManual.entry?.sha256, 'manual sheet sha256 must remain intact');
  assert.equal(resolved.entry?.source, 'manual');
});

test('Skeptic #3: creating ref-cache-apagado immediately invalidates cached sheetFiles entries and blocks in-flight strips', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sk3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmp, REF_CACHE_ACTIVE_FILE), '1\n');
  assert.equal(isRefCacheWiringEnabled(tmp), true);

  const cachedPath = path.join(tmp, 'cached_sheet.jpg');
  const tempPath = path.join(tmp, 'temp_sheet.jpg');
  const stripPath = path.join(tmp, 'tira_refs.jpg');
  fs.writeFileSync(cachedPath, makeDummyJpegBuffer(1));
  fs.writeFileSync(tempPath, makeDummyJpegBuffer(2));
  fs.writeFileSync(stripPath, makeDummyJpegBuffer(3));

  const tracker = createSheetFileTracker();
  tracker.setCached('@Capitan_Alvarez', cachedPath);
  tracker.setTemp('@Barco_Temp', tempPath);
  assert.equal(tracker.get('@Capitan_Alvarez'), cachedPath);

  // Hot kill-switch created mid-run
  fs.writeFileSync(path.join(tmp, REF_CACHE_DISABLED_FILE), '1\n');
  assert.equal(isRefCacheWiringEnabled(tmp), false);

  tracker.invalidateCachedEntries();
  assert.equal(tracker.has('@Capitan_Alvarez'), false, 'cached entry must be dropped immediately when switched off');
  assert.equal(tracker.get('@Barco_Temp'), tempPath, 'non-cache temp entry remains tracked');

  // An in-flight strip that just finished building MUST NOT be attached once switched off
  const merged = mergeStripIntoVideoReviewAttachments({
    baseFiles: [path.join(tmp, 'video.mp4'), path.join(tmp, 'sheet4x4.jpg')],
    frames: [{ file: path.join(tmp, 'sheet4x4.jpg'), contactSheet: true }],
    stripPath,
    enabled: isRefCacheWiringEnabled(tmp),
  });
  assert.equal(merged.stripAttached, false);
  assert.equal(merged.files.length, 2);
});

test('Skeptic #4: mergeStripIntoVideoReviewAttachments NEVER drops individual review frames when attaching a strip', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sk4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stripPath = path.join(tmp, 'tira_refs.jpg');
  fs.writeFileSync(stripPath, makeDummyJpegBuffer(5));

  // Case A: true 4x4 contact sheet (video + initial + contactSheet = 3) -> strip fits as 4th attachment
  const baseWithSheet = ['video.mp4', 'initial.jpg', 'sheet4x4.jpg'];
  const okWithSheet = mergeStripIntoVideoReviewAttachments({
    baseFiles: baseWithSheet,
    frames: [{ file: 'sheet4x4.jpg', contactSheet: true }],
    stripPath,
    enabled: true,
  });
  assert.equal(okWithSheet.stripAttached, true);
  assert.deepEqual(okWithSheet.files, ['video.mp4', 'initial.jpg', 'sheet4x4.jpg', stripPath]);

  // Case B: multiple individual frames (video + initial + 3 frames = 5) -> MUST keep ALL 5 original files, NO strip
  const baseMultiFrames = ['video.mp4', 'initial.jpg', 'f1.jpg', 'f2.jpg', 'f3.jpg'];
  const keepAllFrames = mergeStripIntoVideoReviewAttachments({
    baseFiles: baseMultiFrames,
    frames: [{ file: 'f1.jpg' }, { file: 'f2.jpg' }, { file: 'f3.jpg' }],
    stripPath,
    enabled: true,
  });
  assert.equal(keepAllFrames.stripAttached, false);
  assert.deepEqual(keepAllFrames.files, baseMultiFrames, 'all individual frames must be preserved intact');
});
