// The browser's big saves in IndexedDB (src/utils/bigStore.ts): moving what an older version left in localStorage, a
// page closed half way, the older version still writing, two tabs, saves that fail and a browser without IndexedDB.
// The browser is a fake one (./fakeIndexedDb.ts); `disk` is what stays in it when the pages close.
import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Disk, Page, quotaError } from './fakeIndexedDb';
import { createBigStore, mergeBigValues, OLD_COPY_KEEP_MS } from '../src/utils/bigStore';

const OVERLAYS = 'huellas_editor_doc_overlays_doc-1';
const AUDIO = 'huellas_clip_audio_edits_doc-1';
const LOGO = 'huellas_permanent_official_logo_v1';
const LIST = 'huellas_master_docs_cache_v2';
const RECENT = 'huellas_master_recent_docs_backup_v2';
const T0 = Date.parse('2026-12-25T21:00:00.000Z');
const png = (what: string) => `data:image/png;base64,${what}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let clock = T0;
let channels: any[] = [];
let opened: { store: { close: () => void } }[] = [];
/** A tab: `page.store` is what the page uses. `talks`: it can tell the other tabs (BroadcastChannel). */
const openPage = (
  disk: Disk,
  {
    closesAt = Infinity,
    talks = true,
    persists = true as boolean | (() => boolean | Promise<boolean>),
    limitMs = 5000,
    txLimitMs = limitMs / 2,
    lateMs = 2000,
  } = {}
) => {
  const page = new Page(disk, closesAt);
  const openChannel = () => {
    const mine: any = {
      page,
      onmessage: null,
      close: () => void (channels = channels.filter((c) => c !== mine)),
      postMessage: (data: any) =>
        channels.filter((c) => c !== mine && !c.page.dead).forEach((c) => setImmediate(() => c.onmessage?.({ data: structuredClone(data) }))),
    };
    channels.push(mine);
    return mine;
  };
  const store = createBigStore({
    indexedDB: page.indexedDB,
    localStorage: page.localStorage,
    openChannel: talks ? openChannel : undefined,
    onHide: page.onHide,
    persist: async () => (typeof persists === 'function' ? persists() : persists),
    now: () => clock,
    startLimitMs: limitMs,
    movedStartLimitMs: limitMs,
    gapMs: 5,
    docsDelayMs: 5,
    lateMs,
    txLimitMs,
    retryWaitsMs: [5, 5],
    failedRetryMs: 60,
  });
  opened.push({ store });
  return Object.assign(page, {
    store,
    json: (key: string) => JSON.parse(store.getItem(key) || 'null'),
    save: (key: string, value: unknown) => store.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)),
  });
};
const started = async (disk: Disk, options = {}) => {
  const page = openPage(disk, options);
  assert.equal(await page.store.start(), 'indexeddb');
  await page.store.flush();
  return page;
};
/** Waits until what the tabs tell each other has arrived */
const settle = async (...pages: { store: { flush: () => Promise<unknown> } }[]) => {
  for (let i = 0; i < 3; i++) {
    await sleep(8);
    for (const p of pages) await p.store.flush();
  }
};

const clips = (...names: string[]) => names.map((n, i) => ({ id: n, clipNumber: i + 1 }));
const doc = (id: string, updatedAt: string, topic = id) => ({ id, updatedAt, topic, clips: [] });
const LEFT_BY_OLD_VERSION: Record<string, string> = {
  [OVERLAYS]: JSON.stringify({
    customTimelineClips: clips('a', 'b'),
    userEditedClips: true,
    montageAt: 100,
    montagePushedAt: 100,
    captions: [{ id: 'c1', text: 'corregido a mano' }],
    userEditedCaptions: true,
    voiceVolume: 80,
    burnInCaptions: false,
    updatedAt: 1000,
  }),
  [AUDIO]: JSON.stringify({ num_1: { audioMuted: true }, num_2: { audioMuted: false } }),
  [LOGO]: png('LOGO'),
  [RECENT]: JSON.stringify([doc('doc-1', '2026-12-24T11:00:00Z')]),
};
const oldBrowser = () => {
  const disk = new Disk();
  for (const [k, v] of Object.entries(LEFT_BY_OLD_VERSION)) disk.local.set(k, v);
  disk.local.set('huellas_editor_playhead_doc-1', '12.5');
  disk.local.set(LIST, '[{"id":"doc-1"}]');
  return disk;
};
beforeEach(() => {
  clock = T0;
  channels = [];
  mock.method(console, 'warn', () => {});
});
afterEach(() => {
  for (const { store } of opened.splice(0)) store.close();
});

test('what the older version left is moved: read at once, stored whole, and the old copy goes only a month later', async () => {
  assert.ok(OLD_COPY_KEEP_MS >= 30 * 24 * 3600 * 1000);
  const disk = oldBrowser();
  const page = await started(disk);
  for (const [key, text] of Object.entries(LEFT_BY_OLD_VERSION)) {
    assert.equal(page.store.getItem(key), text);
    assert.equal(disk.value(key), text, `${key} is in IndexedDB`);
  }
  assert.ok(!disk.local.has(RECENT), 'the copy of the documentaries frees its room at once');
  for (const key of [OVERLAYS, AUDIO, LOGO]) assert.equal(disk.local.get(key), LEFT_BY_OLD_VERSION[key]);
  assert.equal(disk.local.get('huellas_editor_playhead_doc-1'), '12.5', 'the small things stay where they were');
  assert.equal(disk.local.get(LIST), '[{"id":"doc-1"}]', 'and so does the whole list, which is only a cache');
  assert.equal(disk.value(LIST), undefined);
  assert.deepEqual(page.store.keys('huellas_editor_doc_overlays_'), [OVERLAYS]);

  // A change goes to IndexedDB only, and the next visit does not take the old copy for something new
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55 });
  assert.equal(await page.store.start(), 'indexeddb');
  assert.equal(page.json(OVERLAYS).voiceVolume, 55, 'starting twice reads nothing again');
  await page.store.flush();
  clock += OLD_COPY_KEEP_MS - 1;
  const nextDay = await started(disk);
  assert.equal(nextDay.json(OVERLAYS).voiceVolume, 55);
  assert.ok(disk.local.has(OVERLAYS));

  clock += 1;
  const later = await started(disk);
  for (const key of [OVERLAYS, AUDIO]) assert.ok(!disk.local.has(key), `${key} left localStorage`);
  assert.equal(disk.local.get(LOGO), LEFT_BY_OLD_VERSION[LOGO], 'the logo never does: on GitHub Pages it is nowhere else');
  assert.equal(later.json(OVERLAYS).voiceVolume, 55);
  const after = await started(disk);
  assert.equal(after.json(OVERLAYS).voiceVolume, 55);
  assert.equal(after.store.getItem(AUDIO), LEFT_BY_OLD_VERSION[AUDIO]);
  assert.equal(after.store.getItem(LOGO), LEFT_BY_OLD_VERSION[LOGO]);
});

test('the old copies stay while the browser does not promise to keep IndexedDB', async () => {
  const disk = oldBrowser();
  await started(disk, { persists: false });
  clock += OLD_COPY_KEEP_MS;
  await started(disk, { persists: false });
  for (const key of [OVERLAYS, AUDIO, LOGO]) assert.equal(disk.local.get(key), LEFT_BY_OLD_VERSION[key]);
  await started(disk);
  assert.deepEqual([OVERLAYS, AUDIO, LOGO].filter((key) => disk.local.has(key)), [LOGO]);
});

test('back to the older version for a while: for the same thing the last change wins, whichever version made it', async () => {
  for (const last of ['older', 'newer']) {
    const disk = oldBrowser();
    const page = await started(disk);
    const change = {
      newer: async () => {
        page.save(AUDIO, { ...page.json(AUDIO), num_1: { foleyVolume: 1 }, num_7: { foleyVolume: 7 } });
        page.save(LOGO, png('newer'));
        page.save(OVERLAYS, { ...page.json(OVERLAYS), captions: [{ text: 'newer' }], voiceVolume: 55, updatedAt: clock });
        await page.store.flush();
      },
      // (it reads and writes its own copy, as it was the day of the move)
      older: async () => {
        disk.local.set(AUDIO, JSON.stringify({ ...JSON.parse(disk.local.get(AUDIO)!), num_1: { foleyVolume: 2 } }));
        disk.local.set(LOGO, png('older'));
        const old = JSON.parse(disk.local.get(OVERLAYS)!);
        disk.local.set(OVERLAYS, JSON.stringify({ ...old, captions: [{ text: 'older' }], updatedAt: clock }));
      },
    };
    clock += 1000;
    await (last === 'older' ? change.newer() : change.older());
    clock += 1000;
    await (last === 'older' ? change.older() : change.newer());
    clock += OLD_COPY_KEEP_MS - 5000;
    const back = await started(disk);
    assert.equal(back.json(AUDIO).num_1.foleyVolume, last === 'older' ? 2 : 1, `${last}: the sound`);
    assert.equal(back.store.getItem(LOGO), png(last), `${last}: the logo`);
    assert.equal(back.json(OVERLAYS).captions[0].text, last, `${last}: the captions`);
    // What only one of them changed is there in any case
    assert.deepEqual([back.json(AUDIO).num_7.foleyVolume, back.json(OVERLAYS).voiceVolume], [7, 55]);
  }
});

test('a page closed at any step of the move loses nothing', async () => {
  const everythingIsThere = async (disk: Disk, when: string) => {
    for (const [key, text] of Object.entries(LEFT_BY_OLD_VERSION)) {
      assert.ok(disk.local.get(key) === text || disk.value(key) === text, `${when}: ${key} is nowhere`);
    }
    const next = await started(disk);
    for (const [key, text] of Object.entries(LEFT_BY_OLD_VERSION)) {
      assert.equal(next.store.getItem(key), text, `${when}: ${key} after opening again`);
    }
  };
  // The first move, and the visit in which the old copies go
  for (const visit of ['move', 'goodbye']) {
    let step = 0;
    for (let closed = true; closed; step++) {
      const disk = oldBrowser();
      if (visit === 'goodbye') {
        await started(disk);
        clock += OLD_COPY_KEEP_MS;
      }
      const page = openPage(disk, { closesAt: step, limitMs: 3000 });
      let done = false;
      void page.store.start().then(() => page.store.flush()).then(() => (done = true));
      while (!done && !page.dead) await sleep(1);
      closed = page.dead;
      page.dead = true;
      await everythingIsThere(disk, `${visit}, closed at step ${step}`);
    }
    assert.ok(step > 10, `${visit}: ${step} steps were tried`);
  }
});

test('IndexedDB gives back something else, or cannot store it: localStorage keeps everything and is what the page uses', async () => {
  const broken = oldBrowser();
  broken.onRead = (store, key, value) => (store === 'values' && key === OVERLAYS && value ? value.slice(0, 40) : value);
  const full = oldBrowser();
  full.refuse = () => quotaError();
  for (const disk of [broken, full]) {
    const page = openPage(disk);
    assert.equal(await page.store.start(), 'local');
    assert.equal(page.store.isBlind(), false);
    for (const [key, text] of Object.entries(LEFT_BY_OLD_VERSION)) {
      assert.equal(disk.local.get(key), text);
      assert.equal(page.store.getItem(key), text);
    }
  }
});

test('the older version writes while its copy is being let go: what it wrote stays and gets in next time', async () => {
  const disk = oldBrowser();
  const lateList = JSON.stringify([doc('doc-7', '2026-12-25T12:00:00Z')]);
  disk.refuse = () => {
    disk.local.set(RECENT, lateList);
    return null;
  };
  await started(disk);
  assert.equal(disk.local.get(RECENT), lateList);
  clock += OLD_COPY_KEEP_MS;
  const late = JSON.stringify({ ...JSON.parse(LEFT_BY_OLD_VERSION[OVERLAYS]), voiceVolume: 33, updatedAt: 8000 });
  disk.refuse = () => null;
  const writesThen = () => {
    disk.local.set(OVERLAYS, late);
    return true;
  };
  await started(disk, { persists: writesThen });
  assert.equal(disk.local.get(OVERLAYS), late);
  assert.ok(!disk.local.has(AUDIO), 'the others did go');
  const next = await started(disk);
  assert.equal(next.json(OVERLAYS).voiceVolume, 33);
  assert.equal(next.json(RECENT).length, 2);
  assert.ok(!disk.local.has(RECENT));
});

test('a tab with the older version writes after the move: its changes get in and nothing else is lost', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, updatedAt: 2000 });
  page.save(AUDIO, { ...page.json(AUDIO), num_2: { audioMuted: true } });
  await page.store.flush();
  const stored = disk.value(OVERLAYS);

  // The older version only knows localStorage: it trims a clip, mutes another one and saves its copy of the list
  const old = JSON.parse(disk.local.get(OVERLAYS)!);
  disk.local.set(OVERLAYS, JSON.stringify({ ...old, customTimelineClips: clips('a'), montageAt: 300, updatedAt: 3000 }));
  disk.local.set(AUDIO, JSON.stringify({ ...JSON.parse(disk.local.get(AUDIO)!), num_3: { audioMuted: true } }));
  disk.local.set(LOGO, png('NEW LOGO'));
  disk.local.set(RECENT, JSON.stringify([doc('doc-1', '2026-12-23T00:00:00Z', 'old'), doc('doc-2', '2026-12-25T00:00:00Z')]));

  const next = await started(disk);
  const merged = next.json(OVERLAYS);
  assert.deepEqual(merged.customTimelineClips, clips('a'), 'the trim of the older version, the newest');
  assert.equal(merged.montageAt, 300);
  assert.equal(merged.voiceVolume, 55, 'changed only in the new version');
  assert.equal(merged.captions[0].text, 'corregido a mano');
  assert.deepEqual(next.json(AUDIO), { num_1: { audioMuted: true }, num_2: { audioMuted: true }, num_3: { audioMuted: true } });
  assert.equal(next.store.getItem(LOGO), png('NEW LOGO'));
  assert.deepEqual(next.json(RECENT).map((d: any) => [d.id, d.topic]), [['doc-1', 'doc-1'], ['doc-2', 'doc-2']]);
  assert.ok(disk.kept().some(([k, v]) => k.startsWith(OVERLAYS) && v === stored), 'what was there before is kept aside');
  assert.equal(disk.value(OVERLAYS), next.store.getItem(OVERLAYS));

  // Taken once: opening again changes nothing, and neither does it bring the older version's values back later
  next.save(AUDIO, { ...next.json(AUDIO), num_3: { audioMuted: false } });
  await next.store.flush();
  assert.equal((await started(disk)).json(AUDIO).num_3.audioMuted, false);
});

test('both versions change the same thing: the newest montage wins, and the other one is kept aside', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  page.save(OVERLAYS, { ...page.json(OVERLAYS), customTimelineClips: clips('new'), montageAt: 500, updatedAt: 5000 });
  await page.store.flush();
  const old = JSON.parse(disk.local.get(OVERLAYS)!);
  // Its clips are older, although it saved something else (the volume) after
  disk.local.set(OVERLAYS, JSON.stringify({ ...old, customTimelineClips: clips('old'), montageAt: 400, voiceVolume: 30, updatedAt: 9000 }));
  const merged = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([merged.customTimelineClips, merged.montageAt, merged.voiceVolume], [clips('new'), 500, 30]);
  assert.match(disk.stores!.get('taken')!.get(OVERLAYS).raw, /"old"/, 'the older clips are still there to look at');
});

test('the older version opened when its copy was already gone: its defaults do not cover what is saved', async () => {
  const disk = oldBrowser();
  await started(disk);
  clock += OLD_COPY_KEEP_MS;
  await started(disk);
  assert.ok(!disk.local.has(OVERLAYS));
  const fromNothing = { voiceVolume: 100, burnInCaptions: true, captions: [{ id: 'x', text: 'automático' }], updatedAt: 9000 };
  disk.local.set(OVERLAYS, JSON.stringify(fromNothing));
  let now = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([now.voiceVolume, now.burnInCaptions, now.captions[0].text], [80, false, 'corregido a mano']);
  assert.deepEqual(now.customTimelineClips, clips('a', 'b'));
  // ...but a montage the user edited there does get in
  clock += OLD_COPY_KEEP_MS;
  await started(disk);
  assert.ok(!disk.local.has(OVERLAYS));
  disk.local.set(OVERLAYS, JSON.stringify({ ...fromNothing, customTimelineClips: clips('z'), userEditedClips: true, montageAt: 900 }));
  now = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([now.customTimelineClips, now.montageAt, now.voiceVolume], [clips('z'), 900, 80]);
});

test('one side changes the content of a group and the other only a note about it: the content is never lost', () => {
  const start = {
    captions: ['a', 'b'],
    userEditedCaptions: true,
    voiceStartOffsetSec: 0,
    customTimelineClips: [{ id: 'a', frame: 1 }],
    userEditedClips: true,
    montageAt: 100,
    montagePushedAt: 50,
    updatedAt: 1,
  };
  const merge = (theirs: object, mine: object, preferMine: boolean) =>
    JSON.parse(mergeBigValues(OVERLAYS, JSON.stringify(start), JSON.stringify(theirs), JSON.stringify(mine), preferMine)!);
  const corrected = { ...start, captions: ['a', 'corrected'], updatedAt: 2 };
  const moved = { ...start, voiceStartOffsetSec: 1.5, updatedAt: 3 };
  // A clip reframed without a new date, against a tab that only wrote down that the montage was sent to the Mac
  const reframed = { ...start, customTimelineClips: [{ id: 'a', frame: 2 }], updatedAt: 2 };
  const sent = { ...start, montagePushedAt: 100, updatedAt: 3 };
  const signed = { ...start, captionsSourceSignature: 'x', updatedAt: 4 };
  for (const preferMine of [true, false]) {
    for (const [one, other] of [[corrected, moved], [moved, corrected]]) {
      assert.deepEqual(merge(one, other, preferMine).captions, ['a', 'corrected']);
    }
    for (const [one, other] of [[reframed, sent], [sent, reframed]]) {
      const { customTimelineClips, montageAt, montagePushedAt } = merge(one, other, preferMine);
      assert.equal(customTimelineClips[0].frame, 2);
      assert.notEqual(montagePushedAt, montageAt, 'what the Mac has is not this montage');
    }
    // Only notes, on both sides: both stay
    const notes = merge(moved, signed, preferMine);
    assert.deepEqual([notes.voiceStartOffsetSec, notes.captionsSourceSignature], [1.5, 'x']);
  }
});

test('two tabs: each one sees what the other saves', async () => {
  const disk = oldBrowser();
  const a = await started(disk);
  const b = await started(disk);
  a.save(AUDIO, { ...a.json(AUDIO), num_9: { audioMuted: true } });
  await settle(a, b);
  assert.equal(b.json(AUDIO).num_9.audioMuted, true);
  // The editor reads, changes one thing and saves everything: the other tab's change is in what it read
  b.save(OVERLAYS, { ...b.json(OVERLAYS), voiceVolume: 10 });
  await settle(a, b);
  a.save(OVERLAYS, { ...a.json(OVERLAYS), burnInCaptions: true });
  await settle(a, b);
  for (const page of [a, b, await started(disk)]) {
    assert.deepEqual([page.json(OVERLAYS).voiceVolume, page.json(OVERLAYS).burnInCaptions], [10, true]);
  }
});

test('two tabs that save at the same time, or that cannot talk to each other, do not cover each other', async () => {
  for (const talks of [true, false]) {
    const disk = oldBrowser();
    const a = await started(disk, { talks });
    const b = await started(disk, { talks });
    a.save(AUDIO, { ...a.json(AUDIO), num_5: { audioMuted: true } });
    b.save(AUDIO, { ...b.json(AUDIO), num_6: { audioMuted: true } });
    a.save(OVERLAYS, { ...a.json(OVERLAYS), customTimelineClips: clips('A'), montageAt: 700, updatedAt: 7000 });
    b.save(OVERLAYS, { ...b.json(OVERLAYS), voiceVolume: 10, updatedAt: 7001 });
    a.save(RECENT, [doc('doc-1', '2026-12-25T10:00:00Z', 'edited in a')]);
    b.save(RECENT, [doc('doc-1', '2026-12-24T11:00:00Z'), doc('doc-3', '2026-12-25T09:00:00Z')]);
    await Promise.all([a.store.flush(), b.store.flush()]);
    await settle(a, b);
    const now = await started(disk);
    assert.deepEqual(Object.keys(now.json(AUDIO)).sort(), ['num_1', 'num_2', 'num_5', 'num_6']);
    const { customTimelineClips, montageAt, voiceVolume } = now.json(OVERLAYS);
    assert.deepEqual([customTimelineClips, montageAt, voiceVolume], [clips('A'), 700, 10]);
    assert.deepEqual(now.json(RECENT).map((d: any) => d.topic).sort(), ['doc-3', 'edited in a']);
    if (talks) for (const page of [a, b]) assert.equal(page.store.getItem(AUDIO), disk.value(AUDIO));
  }
});

test('a change made while the previous one is being stored is stored too', async () => {
  const disk = new Disk();
  const page = await started(disk);
  disk.requestTakesMs = 5;
  page.save(AUDIO, { num_1: { foleyVolume: 1 } });
  const first = page.store.flush();
  await sleep(8);
  page.save(AUDIO, { num_1: { foleyVolume: 2 } });
  await first;
  assert.equal(JSON.parse(disk.value(AUDIO)).num_1.foleyVolume, 1);
  assert.equal(page.json(AUDIO).num_1.foleyVolume, 2);
  await page.store.flush();
  assert.equal(JSON.parse(disk.value(AUDIO)).num_1.foleyVolume, 2);
});

test('a save that fails is told, stays on screen, and is stored when it can be', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  const told: string[] = [];
  page.store.onSaveFailed((key) => told.push(key));
  disk.refuse = () => quotaError();
  // With room in localStorage the change waits there, so there is nothing to tell
  page.save(AUDIO, { num_1: { audioMuted: false } });
  await page.store.flush();
  assert.deepEqual(told, []);
  assert.equal((await reopenedCopy(disk)).json(AUDIO).num_1.audioMuted, false, 'and it is there after reloading');
  // With localStorage full too, it is told
  disk.localLimit = 0;
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 1 });
  await page.store.flush();
  assert.ok(told.includes(OVERLAYS));
  await sleep(30); // (whatever was already on its way fails too)
  assert.equal(page.json(OVERLAYS).voiceVolume, 1);
  // It is tried again on its own
  disk.refuse = () => null;
  for (let i = 0; i < 40 && JSON.parse(disk.value(OVERLAYS)).voiceVolume !== 1; i++) await sleep(20);
  assert.equal(JSON.parse(disk.value(OVERLAYS)).voiceVolume, 1);
  await page.store.flush();
  assert.ok(!Array.from(disk.local.keys()).some((k) => k.includes('rescue')), 'the waiting copy goes once it is stored');
});
/** The same browser opened again (a copy of the disk, so the test goes on with the first page) */
const reopenedCopy = async (disk: Disk) => {
  const copy = new Disk();
  copy.local = new Map(disk.local);
  copy.stores = structuredClone(disk.stores);
  return started(copy, { talks: false });
};

test('a copy of the documentaries that does not fit is removed, never left behind as an old one', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  disk.refuse = (writes) => (writes.get('values')?.get(RECENT) ? quotaError() : null);
  page.save(RECENT, [doc('doc-1', '2026-12-25T10:00:00Z')]);
  await page.store.flush();
  assert.equal(disk.value(RECENT), undefined);
  assert.equal(page.store.getItem(RECENT), null);
});

test('the page closes with a save on its way: the next start has it', async () => {
  const disk = oldBrowser();
  const page = await started(disk, { limitMs: 3000 });
  page.save(AUDIO, { num_1: { audioMuted: false } });
  page.hide();
  page.dead = true; // nothing else reaches IndexedDB
  await sleep(20);
  assert.equal(JSON.parse(disk.value(AUDIO)).num_1.audioMuted, true, 'IndexedDB never got it');
  const next = await started(disk);
  assert.equal(next.json(AUDIO).num_1.audioMuted, false);
  assert.equal(disk.value(AUDIO), next.store.getItem(AUDIO));
  assert.ok(!Array.from(disk.local.keys()).some((k) => k.includes('rescue')));
  // Going to another app and coming back leaves nothing behind
  next.save(AUDIO, { num_1: { audioMuted: true } });
  next.hide();
  await next.store.flush();
  assert.ok(!Array.from(disk.local.keys()).some((k) => k.includes('rescue')));
});

/** The browser gives the keys of localStorage in any order */
const reversed = (disk: Disk) => {
  const all = Array.from(disk.local).reverse();
  disk.local.clear();
  for (const [k, v] of all) disk.local.set(k, v);
};
const closeNow = (page: Page) => {
  page.hide();
  page.dead = true;
};
const rescuesIn = (disk: Disk) => Array.from(disk.local.keys()).filter((k) => k.includes('rescue')).length;

// ---- localStorage is full (the old copies are still there) and a page closes with a save on its way

/** From here on localStorage takes `spare` characters more than it has now */
const fillUp = (disk: Disk, spare = 300) => {
  disk.localLimit = spare;
  for (const [k, v] of disk.local) disk.localLimit += k.length + v.length;
};
const OTHER = 'huellas_editor_doc_overlays_doc-2';
/** A browser moved some time ago, with a bigger editor state in it */
const movedBrowser = async (list?: any[]) => {
  const disk = oldBrowser();
  disk.local.set(OVERLAYS, JSON.stringify({ ...JSON.parse(LEFT_BY_OLD_VERSION[OVERLAYS]), notes: 'y'.repeat(2000) }));
  disk.local.set(OTHER, JSON.stringify({ captions: ['x'.repeat(9000)], updatedAt: 1 }));
  await started(disk);
  disk.local.delete(LIST);
  if (list) disk.local.set(LIST, JSON.stringify(list));
  return disk;
};

test('no room for a rescue: first goes the list of documentaries, but not what may not have gone up yet', async () => {
  const fromMac = (id: string) => ({ ...doc(id, '2026-12-24T11:00:00Z'), createdAt: '2026-12-01T00:00:00Z', rev: 5, text: 'w'.repeat(3000) });
  const now = '2026-12-25T20:59:00Z';
  const onlyHere = [
    { ...fromMac('changed here'), updatedAt: now, _k: { lin: 'a.1', seq: 1, at: now } },
    { ...fromMac('not stored by the Mac'), _notSaved: true },
    { ...doc('made here', now), createdAt: now },
    { ...fromMac('duplicated here'), createdAt: now, updatedAt: now },
  ];
  const disk = await movedBrowser([fromMac('doc-1'), ...onlyHere, fromMac('doc-2')]);
  const oldCopies = [OVERLAYS, AUDIO, LOGO, OTHER].map((key) => disk.local.get(key));
  const page = await started(disk, { limitMs: 3000 });
  fillUp(disk);
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, updatedAt: clock });
  closeNow(page);
  assert.deepEqual(JSON.parse(disk.local.get(LIST)!), onlyHere);
  assert.deepEqual([OVERLAYS, AUDIO, LOGO, OTHER].map((key) => disk.local.get(key)), oldCopies, 'the old copies did not have to go');
  assert.equal((await started(disk)).json(OVERLAYS).voiceVolume, 55);
  // With nothing of its own in it, it goes whole
  const other = await movedBrowser([fromMac('doc-1')]);
  const last = await started(other, { limitMs: 3000 });
  fillUp(other);
  last.save(OVERLAYS, { ...last.json(OVERLAYS), voiceVolume: 55, updatedAt: clock });
  closeNow(last);
  assert.ok(!other.local.has(LIST));
  assert.equal((await started(other)).json(OVERLAYS).voiceVolume, 55);
});

test('no room for a rescue and no list: it takes the place of the old copy of the same key', async () => {
  for (const persists of [true, false]) {
    const disk = await movedBrowser();
    const page = await started(disk, { limitMs: 3000, persists });
    // Stored: another volume than the one in the old copy, which the last change puts back
    page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, burnInCaptions: true, updatedAt: (clock += 1000) });
    await page.store.flush();
    fillUp(disk);
    page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 80, captions: [{ text: 'last' }], updatedAt: (clock += 1000) });
    page.hide();
    // (it was only hidden for a moment: another change, and now it does close)
    page.save(OVERLAYS, { ...page.json(OVERLAYS), aspectRatio: '9:16', updatedAt: (clock += 1000) });
    closeNow(page);
    const wanted = page.json(OVERLAYS);
    assert.equal(JSON.parse(disk.value(OVERLAYS)).voiceVolume, 55, 'IndexedDB never got it');
    assert.deepEqual(JSON.parse(disk.local.get(OVERLAYS)!), wanted, 'the older version would find it too');
    assert.equal(disk.local.get(OTHER)!.length > 9000, true, 'nothing of the other documentaries is touched');
    clock += 1000;
    const next = await started(disk, { persists });
    assert.deepEqual(next.json(OVERLAYS), wanted);
    assert.equal(disk.stores!.get('taken')!.get(OVERLAYS).raw, disk.local.get(OVERLAYS), 'and it is the old copy from now on');
    assert.equal(rescuesIn(disk), 0);
    // So it is not taken again for something new
    next.save(OVERLAYS, { ...next.json(OVERLAYS), voiceVolume: 10 });
    await next.store.flush();
    assert.equal((await started(disk)).json(OVERLAYS).voiceVolume, 10);
  }
});

test('a rescue in the old place: the older version goes on from it, and the page that made it may go on too', async () => {
  const disk = await movedBrowser();
  const page = await started(disk, { limitMs: 3000 });
  fillUp(disk, 400);
  page.save(AUDIO, { num_1: { audioMuted: false }, num_2: { audioMuted: true } });
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, updatedAt: (clock += 1000) });
  closeNow(page);
  const old = JSON.parse(disk.local.get(OVERLAYS)!);
  assert.equal(old.voiceVolume, 55);
  disk.local.set(OVERLAYS, JSON.stringify({ ...old, captions: [{ text: 'older version' }], updatedAt: (clock += 1000) }));
  const next = await started(disk, { limitMs: 3000 });
  assert.deepEqual([next.json(OVERLAYS).voiceVolume, next.json(OVERLAYS).captions[0].text], [55, 'older version']);
  assert.deepEqual(next.json(AUDIO), { num_1: { audioMuted: false }, num_2: { audioMuted: true } });

  // The user only looked at another app: the change gets to IndexedDB, and what follows is not undone by the old place
  fillUp(disk);
  const { voiceVolume, ...rest } = next.json(OVERLAYS);
  next.save(OVERLAYS, { ...rest, voiceVolume: 20, updatedAt: (clock += 1000) });
  next.hide();
  assert.equal(JSON.parse(disk.local.get(OVERLAYS)!).voiceVolume, 20);
  await settle(next);
  assert.equal(rescuesIn(disk), 0);
  next.save(OVERLAYS, { ...rest, voiceVolume, updatedAt: (clock += 1000) });
  await next.store.flush();
  assert.equal((await started(disk)).json(OVERLAYS).voiceVolume, voiceVolume);
});

test('a rescue in the old place while the same change is being stored: IndexedDB gets to know what that place has', async () => {
  const disk = await movedBrowser();
  const page = await started(disk, { limitMs: 3000 });
  fillUp(disk);
  disk.refuse = () => {
    disk.refuse = () => null;
    page.hide();
    return null;
  };
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, updatedAt: (clock += 1000) });
  await settle(page);
  assert.equal(JSON.parse(disk.local.get(OVERLAYS)!).voiceVolume, 55);
  assert.equal(disk.stores!.get('taken')!.get(OVERLAYS).raw, disk.local.get(OVERLAYS));
  assert.equal(rescuesIn(disk), 0);
});

test('a rescue in the old place does not undo what another tab stored after it', async () => {
  const disk = await movedBrowser(); // (volume 80 in the old copy)
  const a = await started(disk, { talks: false, limitMs: 3000 });
  a.save(OVERLAYS, { ...a.json(OVERLAYS), voiceVolume: 55, updatedAt: (clock += 1000) });
  await a.store.flush();
  const b = await started(disk, { talks: false });
  fillUp(disk);
  a.save(OVERLAYS, { ...a.json(OVERLAYS), voiceVolume: 30, aspectRatio: '9:16', updatedAt: (clock += 1000) });
  closeNow(a);
  assert.equal(JSON.parse(disk.local.get(OVERLAYS)!).voiceVolume, 30);
  b.save(OVERLAYS, { ...b.json(OVERLAYS), voiceVolume: 80, updatedAt: (clock += 1000) });
  await b.store.flush();
  const { voiceVolume, aspectRatio } = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([voiceVolume, aspectRatio], [80, '9:16']);
});

test('two tabs, no room for a rescue: the second one can use the old place after the first', async () => {
  const disk = await movedBrowser();
  const a = await started(disk, { limitMs: 3000 });
  const b = await started(disk, { limitMs: 3000 });
  fillUp(disk);
  a.save(OVERLAYS, { ...a.json(OVERLAYS), voiceVolume: 55, updatedAt: (clock += 1000) });
  a.hide();
  await settle(a, b);
  b.save(OVERLAYS, { ...b.json(OVERLAYS), burnInCaptions: true, updatedAt: (clock += 1000) });
  closeNow(b);
  const { voiceVolume, burnInCaptions } = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([voiceVolume, burnInCaptions], [55, true]);
});

test('localStorage is full to the last letter when the move ends: the list makes room for the note that says so', async () => {
  const disk = oldBrowser();
  disk.local.delete(RECENT); // (its room is free after the move)
  disk.local.set(LIST, JSON.stringify([{ ...doc('doc-1', '2026-12-24T11:00:00Z'), rev: 5 }]));
  fillUp(disk, 0);
  await started(disk);
  assert.equal(disk.local.get('huellas_big_store_moved_v1'), '1');
});

/** What the editor is told when it opens */
const toldOnOpening = (page: { store: ReturnType<typeof createBigStore> }) => {
  const told: [string, boolean | undefined][] = [];
  page.store.onSaveFailed((key, lastTime) => told.push([key, lastTime]));
  return told;
};

test('a rescue that does not fit in any way is told the next time, and never covers what the older version wrote', async () => {
  const disk = await movedBrowser();
  const page = await started(disk, { limitMs: 3000 });
  disk.local.delete(OTHER); // (its old copy would make room)
  // The older version wrote its copy after this page read it: that text is nowhere else yet
  const late = JSON.stringify({ ...JSON.parse(disk.local.get(OVERLAYS)!), captions: [{ text: 'older version' }], updatedAt: 1500 });
  disk.local.set(OVERLAYS, late);
  fillUp(disk);
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 55, updatedAt: clock });
  page.save('huellas_editor_doc_overlays_doc-new', { captions: ['z'.repeat(5000)], updatedAt: clock });
  closeNow(page);
  assert.equal(disk.local.get(OVERLAYS), late);
  const next = await started(disk);
  assert.equal(next.json(OVERLAYS).captions[0].text, 'older version');
  // (that visit stored something else and never opened the editor)
  const later = await started(disk);
  const told = toldOnOpening(later);
  assert.deepEqual(told.sort(), [[OVERLAYS, true], ['huellas_editor_doc_overlays_doc-new', true]].sort());
  assert.deepEqual(toldOnOpening(later), [], 'once');
  assert.deepEqual(toldOnOpening(await started(disk)), []);
});

test('nothing is told if the closing page had time to store it, unless what it stored was the change before', async () => {
  for (const lost of [false, true]) {
    const disk = await movedBrowser();
    disk.local.delete(OTHER);
    const page = await started(disk, { limitMs: 3000 });
    const key = 'huellas_clip_audio_edits_doc-new';
    fillUp(disk);
    const edit = (foleyVolume: number) => page.save(key, { num_1: { foleyVolume, notes: 'z'.repeat(5000) } });
    // The page closes while its save is being stored: it never knows how it ended
    disk.refuse = () => {
      if (lost) edit(2);
      closeNow(page);
      return null;
    };
    edit(1);
    if (!lost) page.hide();
    for (let i = 0; i < 100 && !disk.value(key); i++) await sleep(2);
    disk.refuse = () => null;
    const next = await started(disk);
    assert.equal(next.json(key).num_1.foleyVolume, 1);
    assert.deepEqual(toldOnOpening(next), lost ? [[key, true]] : []);
  }
});

test('two pages in a row close with a save on its way: the last one wins, also if it undid the first', async () => {
  for (const last of [{ audioMuted: true, foleyVolume: 2 }, { audioMuted: true }]) {
    for (const turned of [false, true]) {
      const disk = oldBrowser();
      const first = await started(disk, { limitMs: 3000 });
      clock += 1000;
      first.save(AUDIO, { num_1: { audioMuted: false } }); // (stored: muted)
      closeNow(first);
      // The second one opens, changes it again and closes before the first save has been stored
      const second = openPage(disk, { limitMs: 3000 });
      await second.store.start();
      assert.equal(second.json(AUDIO).num_1.audioMuted, false);
      clock += 1000;
      second.save(AUDIO, { num_1: last });
      closeNow(second);
      if (turned) reversed(disk);
      clock += 1000;
      assert.deepEqual((await started(disk)).json(AUDIO).num_1, last);
      assert.equal(rescuesIn(disk), 0);
    }
  }
});

test('two tabs close at the same time: both changes stay, and for the same thing the last one', async () => {
  for (const turned of [false, true]) {
    const disk = oldBrowser();
    const a = await started(disk, { limitMs: 3000 });
    const b = await started(disk, { limitMs: 3000 });
    clock += 1000;
    a.save(OVERLAYS, { ...a.json(OVERLAYS), captions: [{ text: 'corregido' }], updatedAt: clock });
    a.save(AUDIO, { num_1: { foleyVolume: 1 }, num_2: { foleyVolume: 1 } });
    closeNow(a);
    clock += 1000;
    b.save(OVERLAYS, { ...b.json(OVERLAYS), voiceVolume: 55, updatedAt: clock });
    b.save(AUDIO, { num_1: { foleyVolume: 2 }, num_2: b.json(AUDIO).num_2 });
    closeNow(b);
    assert.equal(rescuesIn(disk), 4);
    if (turned) reversed(disk);
    const now = await started(disk);
    assert.deepEqual([now.json(OVERLAYS).captions[0].text, now.json(OVERLAYS).voiceVolume], ['corregido', 55]);
    assert.deepEqual([now.json(AUDIO).num_1.foleyVolume, now.json(AUDIO).num_2.foleyVolume], [2, 1]);
  }
});

/** What an editor does: it reads what there is, changes something and saves everything */
const editing = (page: Awaited<ReturnType<typeof started>>) => ({
  overlays: (patch: object) => page.save(OVERLAYS, { ...page.json(OVERLAYS), ...patch, updatedAt: clock }),
  audio: (patch: object) => page.save(AUDIO, { ...page.json(AUDIO), ...patch }),
});
/** The older version does the same, straight on localStorage */
const olderVersion = (disk: Disk) => {
  const read = (key: string) => JSON.parse(disk.local.get(key) || '{}');
  return {
    overlays: (patch: object) => disk.local.set(OVERLAYS, JSON.stringify({ ...read(OVERLAYS), ...patch, updatedAt: clock })),
    audio: (patch: object) => disk.local.set(AUDIO, JSON.stringify({ ...read(AUDIO), ...patch })),
  };
};

test('a tab closes with a save on its way and another one stores something else later: both changes stay', async () => {
  const corrected = [{ id: 'c1', text: 'corregido otra vez' }];
  const reframed = [{ ...clips('a')[0], frame: 2 }, clips('a', 'b')[1]];
  const cases: [first: object, later: object, wanted: object][] = [
    [{ captions: corrected }, { timelineScrollLeft: 400 }, { captions: corrected, timelineScrollLeft: 400 }],
    [{ customTimelineClips: reframed }, { hookLine1StartSec: 3 }, { customTimelineClips: reframed, montageAt: 100 }],
    // The user had corrected the captions, and in the second tab they are made again
    [
      { voiceVolume: 55 },
      { captions: [{ text: 'de nuevo' }], userEditedCaptions: false },
      { voiceVolume: 55, captions: [{ text: 'de nuevo' }], userEditedCaptions: false },
    ],
    [
      { musicTrackEdits: { 1: { volume: 1 }, 2: { volume: 2 } } },
      { musicTrackEdits: { 1: { volume: 9 }, 2: { volume: 9 }, 3: { volume: 3 } } },
      { musicTrackEdits: { 1: { volume: 1 }, 2: { volume: 9 }, 3: { volume: 3 } } },
    ],
    // For the same thing, the last one
    [{ voiceVolume: 55 }, { voiceVolume: 60 }, { voiceVolume: 60 }],
  ];
  for (const talks of [true, false]) {
    for (const [first, later, wanted] of cases) {
      const disk = oldBrowser();
      const before = JSON.parse(disk.local.get(OVERLAYS)!);
      disk.local.set(OVERLAYS, JSON.stringify({ ...before, musicTrackEdits: { 1: { volume: 9 }, 2: { volume: 2 } } }));
      const a = await started(disk, { talks, limitMs: 3000 });
      const b = await started(disk, { talks });
      clock += 1000;
      editing(a).overlays(first);
      editing(a).audio({ num_2: { audioMuted: true } });
      closeNow(a);
      clock += 60_000;
      editing(b).overlays(later);
      editing(b).audio({ num_1: { audioMuted: false } });
      await b.store.flush();
      clock += 60_000;
      const now = await started(disk);
      const found = Object.fromEntries(Object.keys(wanted).map((f) => [f, now.json(OVERLAYS)[f]]));
      assert.deepEqual(found, wanted);
      assert.deepEqual(now.json(AUDIO), { num_1: { audioMuted: false }, num_2: { audioMuted: true } });
      assert.equal(rescuesIn(disk), 0);
    }
  }
});

test('a page closes after undoing a change that was on its way: it stays undone', async () => {
  for (const key of [AUDIO, LOGO]) {
    const disk = oldBrowser();
    const page = await started(disk, { limitMs: 3000 });
    // The change gets to IndexedDB, but the page is closed before it knows
    disk.refuse = () => {
      clock += 1000;
      page.save(key, LEFT_BY_OLD_VERSION[key]);
      closeNow(page);
      return null;
    };
    page.save(key, key === LOGO ? png('OTHER') : { num_1: { audioMuted: false } });
    while (disk.value(key) === LEFT_BY_OLD_VERSION[key]) await sleep(1);
    disk.refuse = () => null;
    const next = (await started(disk)).store.getItem(key)!;
    if (key === LOGO) assert.equal(next, LEFT_BY_OLD_VERSION[LOGO]);
    else assert.equal(JSON.parse(next).num_1.audioMuted, true);
  }
});

test('a rescue in the old place, the older version goes on from it and another tab stores something: all of it stays', async () => {
  const disk = await movedBrowser();
  const a = await started(disk, { talks: false, limitMs: 3000 });
  const b = await started(disk, { talks: false });
  fillUp(disk);
  editing(a).overlays({ voiceVolume: 55 });
  closeNow(a);
  assert.equal(JSON.parse(disk.local.get(OVERLAYS)!).voiceVolume, 55, 'it is in the old place');
  disk.localLimit = Infinity;
  editing(b).overlays({ aspectRatio: '9:16' });
  await b.store.flush();
  clock += 1000;
  olderVersion(disk).overlays({ clip1Line1: 'older version' });
  const { voiceVolume, aspectRatio, clip1Line1 } = (await started(disk)).json(OVERLAYS);
  assert.deepEqual([voiceVolume, aspectRatio, clip1Line1], [80, '9:16', 'older version']);
});

test('a rescued save does not cover what another tab stored later', async () => {
  const disk = oldBrowser();
  const a = await started(disk, { talks: false, limitMs: 3000 });
  const b = await started(disk, { talks: false });
  a.save(AUDIO, { ...a.json(AUDIO), num_1: { foleyVolume: 1 }, num_7: { foleyVolume: 7 } });
  a.hide();
  a.dead = true;
  clock += 1000;
  b.save(AUDIO, { ...b.json(AUDIO), num_1: { foleyVolume: 99 } });
  await b.store.flush();
  const now = (await started(disk)).json(AUDIO);
  assert.deepEqual([now.num_1.foleyVolume, now.num_7.foleyVolume], [99, 7]);
});

test('no room for a rescue in any other way: the old copies of other documentaries go, the largest first', async () => {
  const NEW = 'huellas_editor_doc_overlays_doc-new';
  const LARGER = 'huellas_editor_doc_overlays_doc-3';
  for (const persists of [true, false]) {
    const disk = oldBrowser();
    disk.local.delete(LIST);
    disk.local.set(OTHER, JSON.stringify({ captions: ['x'.repeat(9000)], userEditedCaptions: true, voiceVolume: 30, updatedAt: 1 }));
    disk.local.set(LARGER, JSON.stringify({ captions: ['y'.repeat(12000)], updatedAt: 1 }));
    const page = await started(disk, { limitMs: 3000, persists });
    page.save(NEW, { captions: ['z'.repeat(20000)], voiceVolume: 42, updatedAt: clock });
    await page.store.flush();
    fillUp(disk);
    page.save(NEW, { ...page.json(NEW), voiceVolume: 13, updatedAt: (clock += 1000) });
    closeNow(page);
    assert.equal(JSON.parse(disk.value(NEW)).voiceVolume, 42, 'IndexedDB never got it');
    for (const key of [LARGER, OTHER]) assert.ok(!disk.local.has(key));
    for (const key of [OVERLAYS, AUDIO, LOGO]) assert.equal(disk.local.get(key), LEFT_BY_OLD_VERSION[key], 'no more than needed');
    // The older version finds nothing for that documentary and leaves its defaults there
    disk.localLimit = Infinity;
    clock += 1000;
    disk.local.set(OTHER, JSON.stringify({ captions: [{ text: 'automático' }], voiceVolume: 100, updatedAt: clock }));
    const next = await started(disk, { persists });
    assert.deepEqual(toldOnOpening(next), []);
    assert.deepEqual([next.json(NEW).voiceVolume, next.json(NEW).captions[0].length], [13, 20000]);
    assert.equal(next.json(LARGER).captions[0].length, 12000);
    assert.deepEqual([next.json(OTHER).voiceVolume, next.json(OTHER).captions[0].length], [30, 9000]);
    assert.equal(rescuesIn(disk), 0);
    // From now on it goes on from what it finds there: the user can put the volume back as it was
    for (const voiceVolume of [60, 100]) {
      clock += 1000;
      disk.local.set(OTHER, JSON.stringify({ ...JSON.parse(disk.local.get(OTHER)!), voiceVolume, updatedAt: clock }));
      assert.equal((await started(disk, { persists })).json(OTHER).voiceVolume, voiceVolume);
    }
  }
});

test('IndexedDB takes long to answer: what waits for it is soon in localStorage too, and other documentaries keep their room', async () => {
  const disk = await movedBrowser();
  const page = await started(disk, { limitMs: 3000, lateMs: 20 });
  let answer = () => {};
  page.paused = new Promise((resolve) => (answer = resolve));
  editing(page).overlays({ voiceVolume: 55 });
  await sleep(30);
  editing(page).audio({ num_1: { audioMuted: false } });
  await sleep(60);
  // The tab dies here without a word
  const copy = await reopenedCopy(disk);
  assert.equal(copy.json(OVERLAYS).voiceVolume, 55);
  assert.equal(copy.json(AUDIO).num_1.audioMuted, false);
  // ...or it goes on, and nothing is left behind when IndexedDB answers. What does not fit is only written down.
  fillUp(disk, 200);
  const NEW = 'huellas_editor_doc_overlays_doc-new';
  page.save(NEW, { captions: ['z'.repeat(5000)] });
  await sleep(60);
  assert.ok(disk.local.has(OTHER));
  assert.deepEqual(toldOnOpening(await reopenedCopy(disk)), [[NEW, true]]);
  page.paused = null;
  answer();
  assert.equal(await page.store.flush(), true);
  assert.equal(JSON.parse(disk.value(OVERLAYS)).voiceVolume, 55);
  assert.equal(JSON.parse(disk.value(NEW)).captions[0].length, 5000);
  assert.ok(!Array.from(disk.local.keys()).some((k) => /rescue|lost/.test(k)));
});

// ---- the older version, for a documentary that is only in IndexedDB

/** What the older version writes on its own when it opens a documentary and finds nothing saved */
const OLDER_DEFAULTS = {
  voiceVolume: 100,
  voiceGainDb: 5,
  autoDuckingEnabled: true,
  foleyHighVolume: 80,
  foleyDuckedVolume: 20,
  masterMusicVolume: 12.589,
  burnInLogo: true,
  burnInHook: true,
  defaultTransition: 'direct',
  aspectRatio: '16:9',
  hookLine1StartSec: 0,
  clip1OverlayEndSec: 9,
  captions: [{ text: 'automático' }],
};
const DONE_IN_THE_NEW_ONE = {
  ...OLDER_DEFAULTS,
  voiceVolume: 80,
  foleyHighVolume: 60,
  masterMusicVolume: 5,
  burnInHook: false,
  aspectRatio: '9:16',
  hookLine1StartSec: 3,
  clip1OverlayEndSec: 12,
  clip1Line1: 'frase vieja',
  captions: [{ text: 'corregido en la nueva' }],
  userEditedCaptions: true,
  musicTrackEdits: { 1: { volume: 1 }, 2: { volume: 2 } },
  separatedVocalSegments: [{ id: 's1' }],
  customTimelineClips: clips('a', 'b'),
  userEditedClips: true,
  montageAt: 500,
};

test('a documentary made after the move is changed in the older version: what the user did there gets in, its defaults do not', async () => {
  for (const days of [2, 40]) {
    for (const oldCopy of [false, true]) {
      if (oldCopy && days === 2) continue; // (its old copy is still there: the older version does not start from nothing)
      const disk = new Disk();
      if (oldCopy) {
        disk.local.set(OVERLAYS, JSON.stringify({ voiceVolume: 90, updatedAt: 1 }));
        disk.local.set(AUDIO, '{}');
      }
      const page = await started(disk);
      clock += 1000;
      editing(page).overlays(DONE_IN_THE_NEW_ONE);
      editing(page).audio({ num_1: { audioMuted: true }, num_2: { audioMuted: true } });
      await page.store.flush();
      clock += days * 24 * 3600 * 1000;
      if (oldCopy) await started(disk);
      assert.ok(!disk.local.has(OVERLAYS) && !disk.local.has(AUDIO));

      // Only opened there: nothing changes
      clock += 1000;
      olderVersion(disk).overlays(OLDER_DEFAULTS);
      let now = await started(disk);
      assert.deepEqual(now.json(OVERLAYS), { ...DONE_IN_THE_NEW_ONE, updatedAt: clock });
      // (that is an old copy now: without it, as if this was the first time)
      for (const key of [OVERLAYS, AUDIO]) {
        disk.local.delete(key);
        disk.local.set(`huellas_big_store_released_v1:${key}`, '1');
      }

      clock += 1000;
      const older = olderVersion(disk);
      older.overlays(OLDER_DEFAULTS);
      older.overlays({
        voiceVolume: 30,
        captions: [{ text: 'corregido en la anterior' }],
        userEditedCaptions: true,
        clip1Line1: 'frase nueva',
        musicTrackEdits: { 2: { volume: 9 } },
        separatedVocalSegments: [],
        customTimelineClips: clips('a'),
        userEditedClips: true,
        montageAt: clock,
      });
      older.audio({ num_1: { audioMuted: false } });
      clock += 1000;
      now = await started(disk);
      const after = now.json(OVERLAYS);
      assert.deepEqual(
        [after.voiceVolume, after.captions[0].text, after.clip1Line1, after.customTimelineClips],
        [30, 'corregido en la anterior', 'frase nueva', clips('a')]
      );
      assert.deepEqual([after.masterMusicVolume, after.foleyHighVolume, after.burnInHook, after.hookLine1StartSec], [5, 60, false, 3]);
      assert.deepEqual(after.musicTrackEdits, { 1: { volume: 1 }, 2: { volume: 9 } });
      assert.deepEqual(after.separatedVocalSegments, [{ id: 's1' }], 'the older version never saw that one, so nobody took it away');
      assert.deepEqual(now.json(AUDIO), { num_1: { audioMuted: false }, num_2: { audioMuted: true } });
    }
  }
});

test('the older version only takes the montage of the Mac, which is older: the sounds muted later in the new one stay', async () => {
  const disk = new Disk();
  await started(disk);
  const page = await started(disk);
  editing(page).overlays({ customTimelineClips: clips('a', 'b'), userEditedClips: true, montageAt: 500 });
  editing(page).audio({ num_1: { audioMuted: true } });
  await page.store.flush();
  clock += 1000;
  olderVersion(disk).overlays({ customTimelineClips: clips('a'), userEditedClips: true, montageAt: 400, montagePushedAt: 400 });
  olderVersion(disk).audio({ num_1: { audioMuted: false }, num_3: { audioMuted: true } });
  const now = await started(disk);
  assert.deepEqual(now.json(AUDIO), { num_1: { audioMuted: true }, num_3: { audioMuted: true } });
  assert.deepEqual(now.json(OVERLAYS).customTimelineClips, clips('a', 'b'));
});

// ---- the browser loses what was stored

test('the browser deletes IndexedDB: the editor is told once, whenever it opens, and the logo is the last one', async () => {
  const disk = oldBrowser();
  const page = await started(disk, { persists: false });
  editing(page).audio({ num_1: { audioMuted: false } });
  page.save(LOGO, png('NEW'));
  await page.store.flush();
  assert.equal(disk.local.get(LOGO), png('NEW'));
  assert.equal(rescuesIn(disk), 0);
  assert.deepEqual(toldOnOpening(await started(disk, { persists: false })), []);
  disk.stores = null;
  await started(disk, { persists: false }); // (that visit does not open the editor)
  const next = await started(disk, { persists: false });
  const told: unknown[] = [];
  next.store.onSaveFailed((...args) => told.push(args));
  assert.deepEqual(told, [['', true, true]]);
  assert.equal(next.json(AUDIO).num_1.audioMuted, true, 'it is what there was the day of the move');
  assert.equal(next.store.getItem(LOGO), png('NEW'));
  assert.deepEqual(toldOnOpening(await started(disk)), []);
  // A browser that never had anything has nothing to tell
  assert.deepEqual(toldOnOpening(await started(new Disk())), []);
});

test('the browser deletes IndexedDB after a page left a change waiting: the change wins over the old copy', async () => {
  const disk = oldBrowser();
  const page = await started(disk, { limitMs: 3000 });
  clock += 1000;
  editing(page).audio({ num_1: { audioMuted: false } });
  editing(page).overlays({ voiceVolume: 55 });
  closeNow(page);
  disk.stores = null;
  const next = await started(disk);
  assert.deepEqual([next.json(AUDIO).num_1.audioMuted, next.json(OVERLAYS).voiceVolume], [false, 55]);
});

test('the logo: also in localStorage when it is new, and the last one wins between both versions', async () => {
  const disk = new Disk();
  await started(disk);
  const page = await started(disk);
  page.save(LOGO, png('ONE'));
  await page.store.flush();
  assert.equal(disk.local.get(LOGO), png('ONE'));
  disk.local.set(LOGO, png('OLDER VERSION'));
  const next = await started(disk);
  assert.equal(next.store.getItem(LOGO), png('OLDER VERSION'));
  next.save(LOGO, png('TWO'));
  closeNow(next); // (before it is stored)
  assert.equal((await started(disk)).store.getItem(LOGO), png('TWO'));
  assert.equal((await started(disk)).store.getItem(LOGO), png('TWO'));
  assert.equal(disk.value(LOGO), png('TWO'));
  // It does not fit: the old one is left as it was, and the new one is where it always is
  fillUp(disk, 0);
  const last = await started(disk);
  last.save(LOGO, png('A LONGER ONE'));
  await last.store.flush();
  assert.equal(disk.local.get(LOGO), png('TWO'));
  disk.localLimit = Infinity;
  assert.equal((await started(disk)).store.getItem(LOGO), png('A LONGER ONE'));
});

test('IndexedDB is deleted with the page open: the next save puts back everything the page has', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  editing(page).overlays({ voiceVolume: 55 });
  editing(page).audio({ num_2: { audioMuted: true } });
  await page.store.flush();
  disk.stores = null;
  page.loseConnections(true);
  clock += 1000;
  editing(page).audio({ num_3: { audioMuted: true } });
  await page.store.flush();
  await settle(page);
  assert.equal(JSON.parse(disk.value(OVERLAYS)).voiceVolume, 55);
  const next = await started(disk);
  assert.deepEqual(toldOnOpening(next), [], 'nothing was lost');
  assert.equal(next.json(OVERLAYS).voiceVolume, 55);
  assert.deepEqual(next.json(AUDIO), { num_1: { audioMuted: true }, num_2: { audioMuted: true }, num_3: { audioMuted: true } });
});

test('one text cannot be read any more: only that one is missing, the editor is told, and it is fine from then on', async () => {
  const NEW = 'huellas_editor_doc_overlays_doc-new';
  for (const lostKey of [OTHER, NEW]) {
    const disk = await movedBrowser();
    const page = await started(disk);
    editing(page).overlays({ voiceVolume: 55 });
    page.save(NEW, { voiceVolume: 7, updatedAt: clock });
    page.save(OTHER, { captions: ['later'], updatedAt: clock });
    await page.store.flush();
    disk.damaged.add(`values/${lostKey}`);
    const next = await started(disk);
    assert.equal(next.json(OVERLAYS).voiceVolume, 55);
    // The old copy, if there is one
    if (lostKey === OTHER) assert.equal(next.json(OTHER).captions[0].length, 9000);
    else assert.equal(next.store.getItem(NEW), null);
    assert.equal((lostKey === OTHER ? next.json(NEW) : next.json(OTHER)).updatedAt, clock);
    const later = await started(disk);
    assert.deepEqual(toldOnOpening(later), [['', true]]);
    assert.equal(disk.damaged.size, 0);
    later.save(lostKey, { voiceVolume: 1, updatedAt: clock });
    await later.store.flush();
    const last = await started(disk);
    assert.equal(last.json(lostKey).voiceVolume, 1);
    assert.deepEqual(toldOnOpening(last), []);
  }
});

test('the note of what was taken cannot be read: what is stored wins over the old copy', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  editing(page).overlays({ voiceVolume: 55, captions: [{ text: 'later' }] });
  editing(page).audio({ num_1: { audioMuted: false } });
  await page.store.flush();
  for (const key of [OVERLAYS, AUDIO]) disk.damaged.add(`taken/${key}`);
  const next = await started(disk);
  assert.deepEqual([next.json(OVERLAYS).voiceVolume, next.json(OVERLAYS).captions[0].text], [55, 'later']);
  assert.equal(next.json(AUDIO).num_1.audioMuted, false);
  assert.deepEqual(toldOnOpening(next), []);
  assert.equal(disk.damaged.size, 0);
});

test('without IndexedDB the page works on localStorage as before', async () => {
  for (const opens of ['fails', 'never answers', 'missing'] as const) {
    const disk = oldBrowser();
    if (opens !== 'missing') disk.opens = opens;
    const page = openPage(disk, { limitMs: 100 });
    if (opens === 'missing') page.indexedDB = undefined;
    const store = opens === 'missing' ? createBigStore({ indexedDB: undefined, localStorage: page.localStorage }) : page.store;
    assert.equal(await store.start(), 'local');
    assert.equal(store.isBlind(), false, 'everything is still in localStorage');
    assert.equal(store.getItem(OVERLAYS), LEFT_BY_OLD_VERSION[OVERLAYS]);
    assert.deepEqual(store.keys('huellas_editor_doc_overlays_'), [OVERLAYS]);
    store.setItem(AUDIO, '{}');
    assert.equal(disk.local.get(AUDIO), '{}');
    disk.localLimit = 0;
    assert.throws(() => store.setItem(AUDIO, '{"num_1":{}}'), { name: 'QuotaExceededError' });
    store.removeItem(RECENT);
    assert.ok(!disk.local.has(RECENT));
  }
});

test('IndexedDB does not open one day, after the move: the page says so, and what is saved that day gets in later', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  page.save(AUDIO, { num_1: { audioMuted: true, foleyVolume: 5 } });
  await page.store.flush();
  clock += OLD_COPY_KEEP_MS;
  await started(disk);
  disk.opens = 'never answers';
  clock += 1000;
  const badDay = openPage(disk, { limitMs: 100 });
  assert.equal(await badDay.store.start(), 'local');
  assert.equal(badDay.store.isBlind(), true);
  badDay.save(AUDIO, { num_1: { audioMuted: false } });
  disk.opens = 'yes';
  const next = await started(disk);
  assert.deepEqual(next.json(AUDIO).num_1, { audioMuted: false }, 'the last thing the user did');
  assert.equal(next.json(OVERLAYS).voiceVolume, 80);
});

/** Starts a page that stops right after reading, before it stores anything */
const startedHalfWay = async (disk: Disk, options = {}) => {
  const page = openPage(disk, options);
  let goOn = () => {};
  const gate = new Promise<void>((resolve) => (goOn = resolve));
  disk.onRead = (_store, _key, value) => {
    page.paused ??= gate;
    return value;
  };
  const start = page.store.start();
  while (!page.paused) await sleep(1);
  await sleep(10);
  return { page, start, goOn };
};

test('two tabs find the same old copy at once: the slow one does not undo what the user did in the other', async () => {
  const disk = oldBrowser();
  const { page: slow, start, goOn } = await startedHalfWay(disk);
  const quick = await started(disk);
  quick.save(AUDIO, { ...quick.json(AUDIO), num_1: { audioMuted: false } });
  quick.save(OVERLAYS, { ...quick.json(OVERLAYS), voiceVolume: 5, captions: [{ id: 'c1', text: 'otra vez a mano' }] });
  await quick.store.flush();
  goOn();
  assert.equal(await start, 'indexeddb');
  await settle(slow, quick);
  for (const page of [slow, quick, await started(disk)]) {
    assert.equal(page.json(AUDIO).num_1.audioMuted, false);
    assert.deepEqual([page.json(OVERLAYS).voiceVolume, page.json(OVERLAYS).captions[0].text], [5, 'otra vez a mano']);
  }
});

test('a page that gave up half way does not store its old text later', async () => {
  const disk = oldBrowser();
  const { page: slow, start, goOn } = await startedHalfWay(disk, { limitMs: 100 });
  assert.equal(await start, 'local');
  slow.save(OVERLAYS, { ...slow.json(OVERLAYS), voiceVolume: 5, updatedAt: 2000 });
  slow.save(AUDIO, { num_1: { audioMuted: false } });
  const next = await started(disk);
  assert.equal(next.json(OVERLAYS).voiceVolume, 5);
  next.save(OVERLAYS, { ...next.json(OVERLAYS), voiceVolume: 7, updatedAt: 3000 });
  await next.store.flush();
  goOn();
  await settle(next);
  for (const page of [next, await started(disk)]) {
    assert.deepEqual([page.json(OVERLAYS).voiceVolume, page.json(AUDIO).num_1.audioMuted], [7, false]);
  }
});

test('IndexedDB is too slow: the page gives up at any moment, goes on with localStorage and nothing is removed', async () => {
  let gaveUp = 0;
  for (let limitMs = 5; limitMs < 200; limitMs += 15) {
    const disk = oldBrowser();
    disk.requestTakesMs = 2;
    const page = openPage(disk, { limitMs });
    if ((await page.store.start()) === 'indexeddb') continue;
    gaveUp++;
    // The answers keep coming after that
    disk.requestTakesMs = 0;
    await sleep(30);
    assert.equal(page.store.isOn(), false);
    for (const [key, text] of Object.entries(LEFT_BY_OLD_VERSION)) assert.equal(disk.local.get(key), text, `${limitMs} ms`);
    page.save(AUDIO, { num_4: { audioMuted: true } });
    assert.equal((await started(disk)).json(AUDIO).num_4.audioMuted, true);
  }
  assert.ok(gaveUp > 3, `it gave up ${gaveUp} times`);
});

test('a first try to read that answers late does not bring old values back', async () => {
  const disk = oldBrowser();
  await started(disk);
  disk.openTakesMs = [900];
  const page = await started(disk, { txLimitMs: 400 });
  page.save(OVERLAYS, { ...page.json(OVERLAYS), voiceVolume: 5 });
  await page.store.flush();
  await sleep(700);
  assert.equal(page.json(OVERLAYS).voiceVolume, 5);
  assert.equal(JSON.parse(disk.value(OVERLAYS)).voiceVolume, 5);
});

test('IndexedDB closes on its own (Safari): the next save opens it again', async () => {
  const disk = oldBrowser();
  const page = await started(disk);
  for (const tell of [true, false]) {
    page.loseConnections(tell);
    page.save(AUDIO, { num_1: { foleyVolume: tell ? 1 : 2 } });
    assert.equal(await page.store.flush(), true);
    assert.equal(JSON.parse(disk.value(AUDIO)).num_1.foleyVolume, tell ? 1 : 2);
  }
});

test('a one hour documentary (450 clips) and the rest are saved although localStorage is full', async () => {
  const disk = oldBrowser();
  disk.localLimit = 5_000_000;
  disk.local.set('huellas_editor_doc_overlays_doc-old', JSON.stringify({ captions: 'x'.repeat(4_900_000), updatedAt: 1 }));
  const page = await started(disk);
  const told: string[] = [];
  page.store.onSaveFailed((key) => told.push(key));
  const hour = {
    customTimelineClips: Array.from({ length: 450 }, (_, i) => ({ id: `clip-${i}`, clipNumber: i + 1, text: 'y'.repeat(4000) })),
    captions: 'z'.repeat(1_000_000),
    updatedAt: 1,
  };
  const muted = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`num_${i + 1}`, { audioMuted: i % 2 === 0 }]));
  page.save('huellas_editor_doc_overlays_doc-hour', hour);
  page.save('huellas_clip_audio_edits_doc-hour', muted);
  page.save(RECENT, [{ ...doc('doc-hour', '2026-12-25T10:00:00Z'), text: 'w'.repeat(6_000_000) }]);
  await page.store.flush();
  await page.store.flush();
  assert.deepEqual(told, []);
  const next = await started(disk);
  assert.deepEqual(next.json('huellas_editor_doc_overlays_doc-hour'), hour);
  assert.deepEqual(next.json('huellas_clip_audio_edits_doc-hour'), muted);
  assert.equal(next.json(RECENT)[0].text.length, 6_000_000);
  assert.equal(next.json('huellas_editor_doc_overlays_doc-old').captions.length, 4_900_000);
});

test('a previous visit rescue is cleared once stored, even if settle failed transiently or on another key', async () => {
  const BIG = 'huellas_editor_doc_overlays_doc-hour';
  // Case 1: transient IndexedDB failure on visit 2 while settling visit 1's rescue
  const d1 = oldBrowser();
  await started(d1);
  const a1 = await started(d1, { limitMs: 3000 });
  clock += 1000;
  editing(a1).audio({ num_1: { audioMuted: false } });
  closeNow(a1);
  assert.equal(rescuesIn(d1), 1);
  let fails = 3;
  d1.refuse = () => (fails-- > 0 ? new Error('transient') : null);
  clock += 60_000;
  const b1 = await started(d1);
  await sleep(90);
  await b1.store.flush();
  assert.equal(JSON.parse(d1.value(AUDIO)).num_1.audioMuted, false);
  clock += 60_000;
  editing(b1).audio({ num_1: { audioMuted: true } });
  await b1.store.flush();
  assert.equal(rescuesIn(d1), 0);
  clock += 24 * 3600_000;
  assert.equal((await started(d1)).json(AUDIO).num_1.audioMuted, true);

  // Case 2: another key hits quota during settle, so settle aborts before cleaning up
  const d2 = oldBrowser();
  await started(d2);
  const a2 = await started(d2, { limitMs: 3000 });
  clock += 1000;
  editing(a2).overlays({ voiceVolume: 55 });
  a2.save(BIG, { captions: ['z'.repeat(5000)], updatedAt: clock });
  closeNow(a2);
  d2.refuse = (w) => (w.get('values')?.has(BIG) && w.get('values')?.get(BIG) ? quotaError() : null);
  clock += 60_000;
  const b2 = await started(d2);
  await sleep(90);
  await b2.store.flush();
  assert.equal(JSON.parse(d2.value(OVERLAYS)).voiceVolume, 55);
  clock += 60_000;
  editing(b2).overlays({ voiceVolume: 80 });
  await b2.store.flush();
  b2.dead = true;
  clock += 24 * 3600_000;
  assert.equal((await started(d2)).json(OVERLAYS).voiceVolume, 80);
});

test('when localStorage is full, a newer rescue replaces an older visit rescue of the same key (or rolls back if it still does not fit)', async () => {
  const disk = new Disk();
  disk.localLimit = 50_000;
  disk.local.set('other-fixed-data', 'k'.repeat(24_000));
  await started(disk);
  const p0 = await started(disk);
  p0.save(OVERLAYS, { captions: [{ text: 'a' }], pad: 'z'.repeat(15_000), voiceVolume: 0, updatedAt: clock });
  await p0.store.flush();
  disk.refuse = () => quotaError();
  clock += 24 * 3600_000;
  const a = await started(disk);
  editing(a).overlays({ voiceVolume: 1 });
  await a.store.flush();
  closeNow(a);
  assert.equal(rescuesIn(disk), 1);
  // Visit 2: there is room for one 15k rescue, not two at once
  clock += 24 * 3600_000;
  const b = await started(disk);
  const failed: string[] = [];
  b.store.onSaveFailed((k) => failed.push(k));
  editing(b).overlays({ voiceVolume: 2 });
  await b.store.flush();
  closeNow(b);
  assert.deepEqual(failed, []);
  // Visit 3: a rescue that is too big even after clearing visit 2's rescue rolls back and keeps visit 2 intact
  clock += 24 * 3600_000;
  const bBig = await started(disk);
  bBig.save(OVERLAYS, { ...bBig.json(OVERLAYS), pad: 'z'.repeat(30_000), voiceVolume: 3, updatedAt: clock });
  closeNow(bBig);
  disk.refuse = () => null;
  clock += 24 * 3600_000;
  const c = await started(disk);
  assert.equal(c.json(OVERLAYS).voiceVolume, 2);
  assert.deepEqual(toldOnOpening(c), [[OVERLAYS, true]]);
});

test('a rescue made after absorbing an older-version write beats that same old copy on reopen, but a newer older-version write still merges', async () => {
  for (const diskFull of [false, true]) {
    const disk = oldBrowser();
    await started(disk);
    clock += 24 * 3600_000;
    olderVersion(disk).audio({ num_1: { audioMuted: false } });
    disk.local.set(LOGO, png('FROM_OLDER'));
    if (diskFull) disk.refuse = () => quotaError();
    clock += 24 * 3600_000;
    const p = openPage(disk, { limitMs: 3000 });
    await p.store.start();
    assert.equal(p.json(AUDIO).num_1.audioMuted, false);
    clock += 500;
    editing(p).audio({ num_1: { audioMuted: true } });
    p.save(LOGO, png('LATEST'));
    if (diskFull) await p.store.flush();
    closeNow(p);
    disk.refuse = () => null;
    clock += 60_000;
    const next = await started(disk);
    assert.equal(next.json(AUDIO).num_1.audioMuted, true, `diskFull=${diskFull}`);
    assert.equal(next.store.getItem(LOGO), png('LATEST'), `diskFull=${diskFull}`);
  }
  // If the older version writes a brand new value AFTER visit 2 closed, that newer write still wins
  const d = oldBrowser();
  await started(d);
  clock += 24 * 3600_000;
  olderVersion(d).audio({ num_1: { foleyVolume: 1 } });
  const p = openPage(d, { limitMs: 3000 });
  await p.store.start();
  editing(p).audio({ num_1: { foleyVolume: 2 } });
  closeNow(p);
  clock += 60_000;
  olderVersion(d).audio({ num_1: { foleyVolume: 3 } });
  assert.equal((await started(d)).json(AUDIO).num_1.foleyVolume, 3);
});

test('hanging persist(), timed-out transactions, and delayed tab saves do not stall or overwrite newer edits', async () => {
  // 1. Hanging persist() does not block subsequent saves
  const dPersist = oldBrowser();
  await started(dPersist);
  clock += OLD_COPY_KEEP_MS + 1000;
  const pHang = await started(dPersist, { txLimitMs: 120, persists: () => new Promise<boolean>(() => {}) });
  editing(pHang).overlays({ voiceVolume: 12 });
  assert.equal(await pHang.store.flush(), true);
  assert.equal(JSON.parse(dPersist.value(OVERLAYS)).voiceVolume, 12);
  assert.ok(dPersist.local.has(OVERLAYS), 'old copy stays without an explicit promise');

  // 2. A timed-out transaction is aborted so it cannot later undo a revert
  const dTimeout = oldBrowser();
  const pTo = await started(dTimeout, { txLimitMs: 40, limitMs: 3000 });
  let release = () => {};
  pTo.paused = new Promise<void>((r) => (release = r));
  const before = pTo.json(AUDIO);
  pTo.save(AUDIO, { ...before, num_1: { audioMuted: false } });
  while (rescuesIn(dTimeout) === 0) await sleep(2);
  pTo.save(AUDIO, before);
  pTo.paused = null;
  release();
  await sleep(60);
  await pTo.store.flush();
  assert.equal((await started(dTimeout)).json(AUDIO).num_1.audioMuted, true);

  // 3. A frozen tab waking up after another tab saved newer data does not overwrite it
  const dLate = oldBrowser();
  const a = await started(dLate);
  let wake = () => {};
  a.paused = new Promise<void>((r) => (wake = r));
  a.save(AUDIO, { num_1: { foleyVolume: 1 } });
  a.hide();
  clock += 60_000;
  const b = await started(dLate);
  assert.equal(b.json(AUDIO).num_1.foleyVolume, 1);
  b.save(AUDIO, { num_1: { foleyVolume: 99 } });
  await b.store.flush();
  clock += 60_000;
  a.paused = null;
  wake();
  await a.store.flush();
  assert.equal((await started(dLate)).json(AUDIO).num_1.foleyVolume, 99);
});

test('version round-trip preserves individually manual captions, ignores timing-only reprojection, and keeps user hook timings', async () => {
  // 1. Doc created after move: 40 manual captions in new version + 1 manual caption in older version => keep all 40 + the 1
  const caps = (fixed: number[]) =>
    Array.from({ length: 200 }, (_, i) => ({
      id: `c${i}`,
      text: fixed.includes(i) ? `BIEN ${i}` : `auto ${i}`,
      alignSource: fixed.includes(i) ? 'manual' : 'vosk-v2',
    }));
  const d1 = new Disk();
  await started(d1);
  clock += 1000;
  const n1 = await started(d1);
  const mine = Array.from({ length: 40 }, (_, i) => i * 3);
  editing(n1).overlays({ captions: caps(mine), userEditedCaptions: true, clip1Line1: 'frase', hookLine1StartSec: 0, userEditedHook: true });
  await n1.store.flush();
  clock += 2 * 24 * 3600_000;
  olderVersion(d1).overlays({ captions: caps([7]), userEditedCaptions: true, hookLine1StartSec: 4, userEditedHook: true });
  clock += 24 * 3600_000;
  const c1 = await started(d1);
  const mergedCaps = c1.json(OVERLAYS).captions;
  assert.equal(mine.filter((i) => mergedCaps[i].text === `BIEN ${i}`).length, 40);
  assert.equal(mergedCaps[7].text, 'BIEN 7');
  assert.equal(c1.json(OVERLAYS).hookLine1StartSec, 4);

  // 2. Older version merely opens doc and shifts caption timestamps: manually edited text in new version survives
  const d2 = oldBrowser();
  d2.local.set(
    OVERLAYS,
    JSON.stringify({
      ...JSON.parse(LEFT_BY_OLD_VERSION[OVERLAYS]),
      captions: [{ id: 'c1', text: 'original', start: 8, end: 9 }],
      voiceStartOffsetSec: 8,
    })
  );
  const n2 = await started(d2);
  clock += 24 * 3600_000;
  editing(n2).overlays({ captions: [{ id: 'c1', text: 'CORREGIDO', start: 8, end: 9 }] });
  await n2.store.flush();
  clock += 24 * 3600_000;
  olderVersion(d2).overlays({ captions: [{ id: 'c1', text: 'original', start: 8.5, end: 9.5 }], voiceStartOffsetSec: 8.5 });
  clock += 24 * 3600_000;
  assert.equal((await started(d2)).json(OVERLAYS).captions[0].text, 'CORREGIDO');
});

// ---- the page's own code ---------------------------------------------------------------------------------------------

test('nothing in the page reads or writes these keys in localStorage directly', () => {
  const src = path.join(process.cwd(), 'src');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(tsx?|jsx?)$/.test(f));
  assert.ok(files.includes('App.tsx') && files.length > 50);
  const moved = /doc_overlays|clip_audio_edits|recent_docs_backup_v2|official_logo|OVERLAYS|RECENT_DOCS|LOGO_STORAGE|\bdocKey\b/;
  for (const file of files) {
    if (file === path.join('utils', 'bigStore.ts')) continue;
    const text = fs.readFileSync(path.join(src, file), 'utf8');
    for (const [call] of text.matchAll(/localStorage\s*\.(?:get|set|remove)Item\([^,;\n]*/g)) {
      assert.doesNotMatch(call, moved, `${file}: ${call}`);
    }
    assert.doesNotMatch(text, /localStorage\.(length|key\()/, `${file} looks through localStorage: use bigStoreKeys`);
  }
  const editor = fs.readFileSync(path.join(src, 'components', 'CapCutEditor.tsx'), 'utf8');
  assert.match(editor, new RegExp(`PERMANENT_LOGO_STORAGE_KEY = '${LOGO}'`));
});
