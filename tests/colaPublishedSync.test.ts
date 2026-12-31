import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractPublishedNetworksFromColaItem,
  mergeCardPublishedNetworks,
  resolveColaItemToCardTarget,
  type DocSummaryLike,
  type SavedViralClipLike,
} from '../server/colaPublishedSync';

const DOCS: DocSummaryLike[] = [
  { id: 'doc-1797317860301-2lxy', videoNumber: 35, title: 'Video 35 La Flota del Tesoro de 1715' },
  { id: 'doc-1795401867074-v32r', videoNumber: 31, title: 'Video 31 Empire State Building' },
  { id: 'doc-1796692321074-6d98', videoNumber: 32, title: 'Video 32 Tenochtitlan' },
];

const V35_CLIPS: SavedViralClipLike[] = [
  { id: 'vc-1797744365733-0', title: 'July 31, 1715: The Night 11 Spanish Galleons Shattered on Reefs' },
  { id: 'vc-1797744365733-1', title: 'Florida 1715: The One Captain Who Broke Formation and Survived' },
  { id: 'vc-1797744365734-2', title: 'Palmar de Ays 1716: The Sunrise Raid That Sparked Pirate Nassau' },
  { id: 'vc-1797744365734-3', title: '1715 Galleons: Three Distinct Worlds Dining Feet Apart' },
];

test('colaPublishedSync links v35-vc3-palmar-ays without clipId to vc-1797744365734-2 and extracts 4 networks', () => {
  const item = {
    id: 'v35-vc3-palmar-ays',
    pieceType: 'viral',
    docId: 'doc-1797317860301-2lxy',
    docLabel: 'Video 35 · Flota 1715',
    title: 'Palmar de Ays 1716: The Dawn Raid Behind Pirate Nassau',
    filename: 'Video_35_Viral_Clip_01_Palmar_de_Ays_1716_The_Dawn_Raid_Behind_Pirate_Nassau_v5_EN.mp4',
    status: 'publicado',
    networks: {
      rumble: { published: true, at: '12/30/2026 9:00 PM' },
      facebook: { published: true, at: '12/30/2026 9:05 PM' },
      instagram: { published: true, at: '12/30/2026 9:10 PM' },
      tiktok: { published: true, at: '12/30/2026 9:15 PM' },
      youtube: { published: false, at: '' },
    },
  };

  const target = resolveColaItemToCardTarget(item, {
    docs: DOCS,
    loadSavedClips: (docId) => (docId === 'doc-1797317860301-2lxy' ? V35_CLIPS : []),
  });
  assert.equal(target.ok, true);
  if (target.ok && target.kind === 'viral') {
    assert.equal(target.docId, 'doc-1797317860301-2lxy');
    assert.equal(target.clipId, 'vc-1797744365734-2');
  }

  const extracted = extractPublishedNetworksFromColaItem(item);
  assert.deepEqual(extracted.networks, ['facebook', 'instagram', 'tiktok', 'rumble']);
  assert.equal(extracted.latestAt, '12/30/2026 9:15 PM');
});

test('colaPublishedSync links trailers (slots 1 and 5), resolves missing docId from docLabel, and fails CLOSED on ambiguous items', () => {
  const t1 = resolveColaItemToCardTarget(
    {
      id: 'p17-v32-t1',
      docId: '',
      docLabel: 'Video 32 · Tenochtitlan',
      filename: 'Video_32_Trailer1EN_TENOCHTITLAN_THE_CITY_WITHOUT_WATER.mp4',
    },
    { docs: DOCS, loadSavedClips: () => [] }
  );
  assert.equal(t1.ok, true);
  if (t1.ok && t1.kind === 'trailer') {
    assert.equal(t1.docId, 'doc-1796692321074-6d98');
    assert.equal(t1.slot, 1);
    assert.equal(t1.markId, '__trailer__');
  }

  const t5 = resolveColaItemToCardTarget(
    {
      id: 'v35-t5-timeline',
      pieceType: 'trailer',
      docId: 'doc-1797317860301-2lxy',
      filename: 'Video_35_Trailer5EN_1715_FLEET_FROM_EMPIRE_TO_REEF.mp4',
    },
    { docs: DOCS, loadSavedClips: () => [] }
  );
  assert.equal(t5.ok, true);
  if (t5.ok && t5.kind === 'trailer') {
    assert.equal(t5.slot, 5);
    assert.equal(t5.markId, '__trailer__5');
  }

  // Unrelated / ambiguous viral title MUST fail CLOSED (never mark wrong card!)
  const bad = resolveColaItemToCardTarget(
    {
      id: 'v35-vc99-unknown',
      pieceType: 'viral',
      docId: 'doc-1797317860301-2lxy',
      title: 'Completely Unrelated Mystery Topic',
    },
    { docs: DOCS, loadSavedClips: () => V35_CLIPS }
  );
  assert.equal(bad.ok, false);

  // Conflicting trailer slot between id (t2) and filename (Trailer1) MUST fail CLOSED!
  const conflictTr = resolveColaItemToCardTarget(
    {
      id: 'fo6-v35-t2',
      pieceType: 'trailer',
      docId: 'doc-1797317860301-2lxy',
      filename: 'Video_35_Trailer1EN_CONFLICT.mp4',
    },
    { docs: DOCS, loadSavedClips: () => [] }
  );
  assert.equal(conflictTr.ok, false);

  // Documentary 16:9 MUST be skipped cleanly
  const doc169 = resolveColaItemToCardTarget(
    { id: 'v35-doc', pieceType: 'documental', docId: 'doc-1797317860301-2lxy' },
    { docs: DOCS, loadSavedClips: () => V35_CLIPS }
  );
  assert.equal(doc169.ok, false);
});

test('mergeCardPublishedNetworks preserves manual marks on add, removes target on unpub, and ignores stale unpub if Cola re-published it', () => {
  assert.deepEqual(mergeCardPublishedNetworks(['rumble'], ['facebook', 'instagram']), ['facebook', 'instagram', 'rumble']);
  assert.deepEqual(mergeCardPublishedNetworks(['facebook', 'rumble'], ['rumble'], 'facebook'), ['rumble']);
  // Skeptic R1 #4: if Cola currently has facebook published, a delayed removal of facebook MUST be discarded!
  assert.deepEqual(mergeCardPublishedNetworks(['rumble'], ['facebook', 'rumble'], 'facebook'), ['facebook', 'rumble']);
});

test('Skeptic R1 blockers: Video_35_ vs _v5_ filename, conflicting slot, unknown docId, empty-title vcIndex, tied titles, and 10 PM > 9 PM dates', () => {
  // #1a: Video_35_..._v5_EN.mp4 without docId/docLabel MUST resolve to Video 35, NOT Video 5!
  const docsWith5 = [...DOCS, { id: 'doc-5', videoNumber: 5, title: 'Video 5 Otro Documental' }];
  const byFn = resolveColaItemToCardTarget(
    {
      id: 'palmar-raid',
      pieceType: 'viral',
      docId: '',
      docLabel: '',
      title: 'Palmar de Ays 1716: The Dawn Raid Behind Pirate Nassau',
      filename: 'Video_35_Viral_Clip_01_Palmar_de_Ays_1716_The_Dawn_Raid_Behind_Pirate_Nassau_v5_EN.mp4',
    },
    { docs: docsWith5, loadSavedClips: (docId) => (docId === 'doc-1797317860301-2lxy' ? V35_CLIPS : []) }
  );
  assert.equal(byFn.ok, true);
  if (byFn.ok && byFn.kind === 'viral') assert.equal(byFn.docId, 'doc-1797317860301-2lxy');

  // #1b: Non-existent doc-... ID MUST fail CLOSED
  const badDoc = resolveColaItemToCardTarget(
    { id: 'v35-t1', pieceType: 'trailer', docId: 'doc-nonexistent-999', filename: 'Video_35_Trailer1EN.mp4' },
    { docs: docsWith5, loadSavedClips: () => [] }
  );
  assert.equal(badDoc.ok, false);

  // #2: explicit slot: 2 contradicting filename Trailer1EN MUST fail CLOSED
  const badSlot = resolveColaItemToCardTarget(
    { id: 'v35-t2', pieceType: 'trailer', docId: 'doc-1797317860301-2lxy', slot: 2, filename: 'Video_35_Trailer1EN.mp4' },
    { docs: docsWith5, loadSavedClips: () => [] }
  );
  assert.equal(badSlot.ok, false);

  // #3a: vc3 with empty title & filename MUST NOT blindly mark index 2
  const emptyTitle = resolveColaItemToCardTarget(
    { id: 'v35-vc3', pieceType: 'viral', docId: 'doc-1797317860301-2lxy', title: '', filename: '' },
    { docs: docsWith5, loadSavedClips: () => V35_CLIPS }
  );
  assert.equal(emptyTitle.ok, false);

  // #3b: tied 2-token title overlap MUST fail CLOSED
  const tiedClips: SavedViralClipLike[] = [
    { id: 'vc-a', title: 'Florida 1715 Storm Reefs' },
    { id: 'vc-b', title: 'Florida 1715 Gold Salvage' },
  ];
  const tied = resolveColaItemToCardTarget(
    { id: 'v35-vc1', pieceType: 'viral', docId: 'doc-1797317860301-2lxy', title: 'Florida 1715 Mystery' },
    { docs: docsWith5, loadSavedClips: () => tiedClips }
  );
  assert.equal(tied.ok, false);

  // Date comparison: 10:05 PM MUST beat 9:55 PM (chronological, not lexicographical)
  const ts = extractPublishedNetworksFromColaItem({
    networks: {
      rumble: { published: true, at: '12/30/2026 9:55 PM' },
      tiktok: { published: true, at: '12/30/2026 10:05 PM' },
    },
  });
  assert.equal(ts.latestAt, '12/30/2026 10:05 PM');
});

test('Skeptic R2 blockers: conflicting explicit docId vs video number, 3-card shared-word tie, and empty title with filename fallback', () => {
  // #1: explicit docId is Video 31, while id/docLabel/filename say Video 35 -> MUST fail CLOSED!
  const wrongDoc = resolveColaItemToCardTarget(
    {
      id: 'v35-t1',
      pieceType: 'trailer',
      docId: 'doc-1795401867074-v32r', // Video 31!
      docLabel: 'Video 35 · Flota 1715',
      filename: 'Video_35_Trailer1EN.mp4',
    },
    { docs: DOCS, loadSavedClips: () => [] }
  );
  assert.equal(wrongDoc.ok, false);

  // #2: 3 cards sharing 3, 2, 3 words (Jaccard 50%, 40%, 37.5%) -> card 1 ties with card 3 on shared words -> MUST fail CLOSED!
  const threeCards: SavedViralClipLike[] = [
    { id: 'vc-1', title: 'Florida 1715 Reefs Extra1' },
    { id: 'vc-2', title: 'Florida 1715' },
    { id: 'vc-3', title: 'Florida 1715 Reefs Alpha Beta Gamma' },
  ];
  const tie3 = resolveColaItemToCardTarget(
    {
      id: 'v35-vc1',
      pieceType: 'viral',
      docId: 'doc-1797317860301-2lxy',
      title: 'Florida 1715 Reefs Other1 Other2',
    },
    { docs: DOCS, loadSavedClips: () => threeCards }
  );
  assert.equal(tie3.ok, false);

  // #3: empty real title MUST NOT use filename words (even with 3+ matching words!) for fuzzy title or vcIndex match!
  const fnOnly = resolveColaItemToCardTarget(
    {
      id: 'v35-vc2',
      pieceType: 'viral',
      docId: 'doc-1797317860301-2lxy',
      title: '',
      filename: 'Florida_1715_Captain_Formation_Survived.mp4',
    },
    { docs: DOCS, loadSavedClips: () => V35_CLIPS }
  );
  assert.equal(fnOnly.ok, false);

  // Skeptic R3 #2: official videoNumber: 31 MUST NOT match Video 35 even if topic mentions "Video 35"
  const docsWithMention = [
    { id: 'doc-31', videoNumber: 31, title: 'Video 31 Empire State', topic: 'Compared with Video 35' },
  ];
  const badOfficial = resolveColaItemToCardTarget(
    { id: 'v35-t1', pieceType: 'trailer', docId: 'doc-31', docLabel: 'Video 35 · Flota 1715', filename: 'Video_35_Trailer1EN.mp4' },
    { docs: docsWithMention, loadSavedClips: () => [] }
  );
  assert.equal(badOfficial.ok, false);

  // Skeptic R4 #1 + R5 #1: doc WITHOUT official videoNumber whose folderName says Video_31_Empire and topic mentions Video 35 MUST fail CLOSED
  const docsNoOfficial = [{ id: 'doc-ambig', folderName: 'Video_31_Empire', topic: 'Compared with Video 35' }];
  const ambigDoc = resolveColaItemToCardTarget(
    { id: 'v35-t1', pieceType: 'trailer', docId: '', docLabel: 'Video 35 · Flota 1715', filename: 'Video_35_Trailer1EN.mp4' },
    { docs: docsNoOfficial, loadSavedClips: () => [] }
  );
  assert.equal(ambigDoc.ok, false);
  const ambigExplicit = resolveColaItemToCardTarget(
    { id: 'v35-t1', pieceType: 'trailer', docId: 'doc-ambig', docLabel: 'Video 35 · Flota 1715', filename: 'Video_35_Trailer1EN.mp4' },
    { docs: docsNoOfficial, loadSavedClips: () => [] }
  );
  assert.equal(ambigExplicit.ok, false);
  const ambigEpNoSpace = resolveColaItemToCardTarget(
    { id: 'v35-t1', pieceType: 'trailer', docId: 'doc-ep31', docLabel: 'Video 35 · Flota 1715', filename: 'Video_35_Trailer1EN.mp4' },
    { docs: [{ id: 'doc-ep31', title: 'Ep.31 Empire State', topic: 'Compared with Video 35' }], loadSavedClips: () => [] }
  );
  assert.equal(ambigEpNoSpace.ok, false);

  // Skeptic R4 #2: duplicate exact filename across 2 cards MUST fail CLOSED (never fall through to a 3rd card!)
  const dupFnClips: SavedViralClipLike[] = [
    { id: 'vc-1', title: 'Alpha', savedFileName: 'dup.mp4' },
    { id: 'vc-2', title: 'Beta', savedFileName: 'dup.mp4' },
    { id: 'vc-3', title: 'Palmar de Ays 1716 Sunrise Raid Pirate Nassau', savedFileName: 'other.mp4' },
  ];
  const dupFn = resolveColaItemToCardTarget(
    {
      id: 'v35-vc3',
      pieceType: 'viral',
      docId: 'doc-1797317860301-2lxy',
      title: 'Palmar de Ays 1716 Sunrise Raid Pirate Nassau',
      filename: 'dup.mp4',
    },
    { docs: DOCS, loadSavedClips: () => dupFnClips }
  );
  assert.equal(dupFn.ok, false);
});
