// Tests ensuring every documentary short uses its own unique DocGraphicsDesign (never falling back
// to another documentary's look or a generic default).
// Run: npx tsx --test tests/shortDocDesign.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  docGraphicsDesignSignature,
  normalizeDocGraphicsDesign,
  usedDocGraphicsSignatures,
} from '../src/utils/docGraphicsDesign';
import { viralStyleFromDocDesign } from '../src/utils/sharedDocDesign';
import {
  buildUniqueAutoDocDesign,
  resolveDocIdByFolder,
  resolveDocIdByFolderDetailed,
  summarizeDocDesign,
} from '../server/shortDocDesign';

test('distinct documentaries keep their own unique ViralDocStyle (Tsunami 2004 vs Empire State)', () => {
  const tsunami = normalizeDocGraphicsDesign({
    posterFont: 'archivo_black',
    textFont: 'barlow_condensed',
    accent: '#22D3EE',
    paper: '#EEF6F9',
    look: { texture: 'cracked', textureAmount: 18, outline: 'thick', shadow: 'drop', titleAnimation: 'slide', titleShrink: 'snap', captionAnimation: 'pop', captionEdge: 'thick' },
    source: 'gemini',
  })!;
  const empire = normalizeDocGraphicsDesign({
    posterFont: 'limelight',
    textFont: 'bebas_neue',
    accent: '#E8A93A',
    paper: '#F2E3C2',
    look: { texture: 'scratched', textureAmount: 18, outline: 'thin', shadow: 'long', titleAnimation: 'rise', titleShrink: 'glide', captionAnimation: 'pop', captionEdge: 'classic' },
    source: 'hand',
    locked: true,
  })!;

  const tsStyle = viralStyleFromDocDesign(tsunami);
  const emStyle = viralStyleFromDocDesign(empire);

  assert.equal(tsStyle.titleFont, 'archivo_black');
  assert.equal(tsStyle.captionFont, 'barlow_condensed');
  assert.equal(tsStyle.titleAccentColor, '#22D3EE');
  assert.equal(tsStyle.titleColor, '#EEF6F9');

  assert.equal(emStyle.titleFont, 'limelight');
  assert.equal(emStyle.captionFont, 'bebas_neue');
  assert.equal(emStyle.titleAccentColor, '#E8A93A');
  assert.notEqual(tsStyle.titleFont, emStyle.titleFont);
  assert.notEqual(tsStyle.titleAccentColor, emStyle.titleAccentColor);

  const summary = summarizeDocDesign(empire);
  assert.deepEqual(summary, {
    posterFont: 'limelight',
    textFont: 'bebas_neue',
    accent: '#E8A93A',
    paper: '#F2E3C2',
    texture: 'scratched',
    source: 'hand',
    locked: true,
  });
  assert.equal(summarizeDocDesign(null), null);
});

test('buildUniqueAutoDocDesign recovers legacy viral docStyle intact even if another doc already shares its signature (Skeptic #2)', () => {
  const legacy = {
    titleFont: 'special_elite',
    captionFont: 'barlow_condensed',
    titleColor: '#F5F1E3',
    titleAccentColor: '#F0B429',
    captionColor: '#F5F1E3',
    captionActiveColor: '#F0B429',
    texture: 'worn',
    textureAmount: 24,
    outline: 'thin',
    shadow: 'soft',
    titleAnimation: 'fade',
    captionAnimation: 'highlight',
    titleShrink: 'glide',
    captionEdge: 'classic',
    source: 'gemini',
  };
  const builtWithoutCollision = buildUniqueAutoDocDesign('doc-penicilina', [], legacy);
  const existingSame = [{ id: 'doc-older', docGraphicsDesign: builtWithoutCollision.design }];
  const builtWithCollision = buildUniqueAutoDocDesign('doc-penicilina', existingSame, legacy);
  assert.equal(builtWithCollision.recoveredFromLegacy, true);
  assert.equal(builtWithCollision.changed, false);
  assert.deepEqual(builtWithCollision.design.look, builtWithoutCollision.design.look);
  assert.equal(builtWithCollision.design.posterFont, 'special_elite');
  assert.equal(builtWithCollision.design.textFont, 'barlow_condensed');
  assert.equal(builtWithCollision.design.accent, '#F0B429');
});

test('buildUniqueAutoDocDesign creates non-colliding designs for docs without one', () => {
  const existing: Array<{ id: string; docGraphicsDesign?: any }> = [
    { id: 'doc-1', docGraphicsDesign: { posterFont: 'archivo_black', textFont: 'barlow_condensed', accent: '#22D3EE', paper: '#EEF6F9' } },
    { id: 'doc-2', docGraphicsDesign: { posterFont: 'limelight', textFont: 'bebas_neue', accent: '#E8A93A', paper: '#F2E3C2' } },
    { id: 'doc-3', docGraphicsDesign: { posterFont: 'almendra', textFont: 'im_fell', accent: '#D4A024', paper: '#F6EFE0' } },
    { id: 'doc-4', docGraphicsDesign: { posterFont: 'pirata_one', textFont: 'im_fell', accent: '#D93829', paper: '#F3EBD8' } },
    { id: 'doc-5', docGraphicsDesign: { posterFont: 'piedra', textFont: 'fjalla_one', accent: '#38E4C6', paper: '#F4EFE6' } },
    { id: 'doc-6', docGraphicsDesign: { posterFont: 'ultra', textFont: 'old_standard', accent: '#E65C2E', paper: '#F4F0E8' } },
    { id: 'doc-7', docGraphicsDesign: { posterFont: 'anton', textFont: 'barlow_condensed', accent: '#F97316', paper: '#F1F5F9' } },
    { id: 'doc-8', docGraphicsDesign: { posterFont: 'righteous', textFont: 'paytone_one', accent: '#2AB7CA', paper: '#FBF6EC' } },
    { id: 'doc-9', docGraphicsDesign: { posterFont: 'special_elite', textFont: 'barlow_condensed', accent: '#F0B429', paper: '#F5F1E3' } },
    { id: 'doc-10', docGraphicsDesign: { posterFont: 'yeseva_one', textFont: 'playfair', accent: '#E88D34', paper: '#F7F1E5' } },
  ];

  const a = buildUniqueAutoDocDesign('doc-new-alpha', existing);
  const b = buildUniqueAutoDocDesign('doc-new-beta', [...existing, { id: 'doc-new-alpha', docGraphicsDesign: a.design }]);

  const sigsBeforeA = new Set(usedDocGraphicsSignatures(existing));
  const sigA = docGraphicsDesignSignature(a.design);
  const sigB = docGraphicsDesignSignature(b.design);
  assert.equal(a.recoveredFromLegacy, false);
  assert.equal(b.recoveredFromLegacy, false);
  assert.equal(sigsBeforeA.has(sigA), false);
  assert.notEqual(sigA, sigB);
});

test('resolveDocIdByFolder prioritizes exact full path, rejects ambiguous basenames, handles Windows slashes, and ignores degenerate tokens', () => {
  const docs = [
    { id: 'doc-tsunami', downloadFolderPath: '/iCloud/Ep. 07 Tsunami 2004', downloadFolderName: 'Ep. 07 Tsunami 2004' },
    { id: 'doc-empire', downloadFolderPath: '/iCloud/Video 31 Empire State', downloadFolderName: 'Video 31 Empire State' },
    { id: 'doc-dup-a', downloadFolderPath: '/rootA/Shared Name', downloadFolderName: 'Shared Name' },
    { id: 'doc-dup-b', downloadFolderPath: '/rootB/Shared Name', downloadFolderName: 'Shared Name' },
  ];
  // Contradictory docId (doc-tsunami) + docRootFolder (doc-empire) MUST be flagged as conflict!
  assert.deepEqual(resolveDocIdByFolderDetailed(docs, 'doc-tsunami', '/iCloud/Video 31 Empire State'), {
    docId: '',
    conflict: true,
    folderDocId: 'doc-empire',
  });
  assert.equal(resolveDocIdByFolder(docs, 'doc-tsunami', '/iCloud/Video 31 Empire State'), '');
  // Matching docId + docRootFolder passes cleanly
  assert.deepEqual(resolveDocIdByFolderDetailed(docs, 'doc-tsunami', '/iCloud/Ep. 07 Tsunami 2004'), {
    docId: 'doc-tsunami',
    conflict: false,
    folderDocId: 'doc-tsunami',
  });
  assert.equal(resolveDocIdByFolder(docs, '', '/iCloud/Ep. 07 Tsunami 2004'), 'doc-tsunami');
  assert.equal(resolveDocIdByFolder(docs, '', '/other/Video 31 Empire State/'), 'doc-empire');
  // Windows-style separators resolve cleanly
  assert.equal(resolveDocIdByFolder(docs, '', 'C:\\iCloud\\Video 31 Empire State\\'), 'doc-empire');
  // Exact full path wins over earlier doc sharing the same basename
  assert.equal(resolveDocIdByFolder(docs, '', '/rootB/Shared Name'), 'doc-dup-b');
  // Ambiguous basename alone is flagged as conflict and returns ''
  assert.equal(resolveDocIdByFolderDetailed(docs, '', '/other/Shared Name').conflict, true);
  assert.equal(resolveDocIdByFolder(docs, '', '/other/Shared Name'), '');
  // Valid docId that matches one of the colliding basenames passes cleanly (does not block render)
  assert.deepEqual(resolveDocIdByFolderDetailed(docs, 'doc-dup-b', '/other/Shared Name'), {
    docId: 'doc-dup-b',
    conflict: false,
    folderDocId: 'doc-dup-b',
  });
  // Valid docId that does NOT match any of the colliding basenames still conflicts
  assert.equal(resolveDocIdByFolderDetailed(docs, 'doc-tsunami', '/other/Shared Name').conflict, true);
  // Degenerate tokens return ''
  assert.equal(resolveDocIdByFolder(docs, '', '.'), '');
  assert.equal(resolveDocIdByFolder(docs, '', '..'), '');
  assert.equal(resolveDocIdByFolder(docs, '', '/other/Unknown Folder'), '');
});

test('server.ts wires ensureDocDesignForShort safely (conflict abort, confined cover-candidates, both GET summaries, propagated docId/design, legacy_unreadable abort)', () => {
  const srv = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(srv, /function ensureDocDesignForShort\(/);
  assert.match(srv, /resolveDocIdByFolderDetailed\(list, resolvedDocId, docRootFolder\)/);
  const conflictGuards = srv.match(/error === 'doc_folder_conflict'/g) || [];
  assert.equal(conflictGuards.length, 4, 'All 4 callers (render, cover, trailer, original) must reject doc/folder conflicts');
  assert.match(srv, /const ensuredDesign = ensureDocDesignForShort\(requestedDocId, docRootFolder\)/);
  assert.match(srv, /confineDocFolder\(body\.docRootFolder\.trim\(\)\)/);
  assert.match(srv, /ensureDocDesignForShort\(String\(body\.docId \|\| ''\), safeCoverFolder, \{ persist: false \}\)/);
  assert.match(srv, /const trailerDocId = ensuredTrailer\.docId \|\| docId/);
  assert.match(srv, /const origDocId = ensuredOriginal\.docId \|\| docId/);
  assert.match(srv, /docId: origDocId/);
  assert.match(srv, /ensuredOriginal\.error === 'legacy_unreadable'/);
  const summaryMatches = srv.match(/docDesign: effectiveDocDesignSummaryForRead\(docId\)/g) || [];
  assert.equal(summaryMatches.length, 2, 'Both GET /trailer and GET /original must return docDesign summary');
});
