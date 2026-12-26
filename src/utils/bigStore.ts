// The big things this browser keeps: each documentary's editor state (clips, captions, settings), its clip sounds, the
// official logo and the copy of the two newest documentaries. They used to live in localStorage, which holds about 5 M
// characters per address: a one hour documentary does not fit, and then a muted clip or a trim was seen on screen but
// not saved. They live in IndexedDB now.
//
// The editor reads them synchronously (state initialisers), and IndexedDB only answers later. So everything is read
// into memory once, before the page is painted (main.tsx waits for startBigStore), reads and writes go to that copy,
// and the writes are stored behind, one after another.
//
// Without IndexedDB (it does not exist, does not open, or does not answer in time) the page works as before, on
// localStorage, where setItem throws when it is full.
//
// What was already in localStorage is taken over in this order, so nothing is lost if the page closes half way:
//  1. it is copied to IndexedDB, together with the exact text that was taken (`taken`);
//  2. it is read back from IndexedDB in another transaction and compared;
//  3. only then the old copy goes. The copy of the documentaries (they are also on the Mac and on GitHub) goes right
//     there. The editor's stay OLD_COPY_KEEP_MS more, unused: a tab that still runs the previous version keeps finding
//     its data, and going back to that version loses nothing. They go in a later visit, if they are still the text
//     that was taken and the browser promises not to delete IndexedDB on its own (persist); without that promise they
//     stay. The logo's never goes: on GitHub Pages the logo is nowhere else.
// Anything found there that is not the text already taken was written by a page without IndexedDB (the previous
// version, usually), and it is merged at the next start: field by field, the newest wins, and what was there before
// the merge is kept aside (`kept`).
//
// What a closing page has not stored yet is left in localStorage (`rescue`), and the old copies can have it full. Then
// the room comes, in this order, from:
//  1. the copy of the whole list of documentaries. It is not kept here, it stays in localStorage, and nearly all of it
//     can be downloaded again. What was made or changed in this browser and may not have gone up yet stays in it;
//  2. the old copy of that same key, if it is in IndexedDB too: the change is written over it, as the previous version
//     did.
// If it does not fit even so, a small note is left, and the editor says next time that the change was not saved.

// v2 (2026-11-19): the v1 copies could hold one documentary's clips saved under another documentary (slow editor task
// finishing after a documentary switch). Every browser starts from the server copy again.
export const RECENT_DOCS_BACKUP_KEY = 'huellas_master_recent_docs_backup_v2';
export const DOCS_LIST_CACHE_KEY = 'huellas_master_docs_cache_v2';
const LOGO_KEY = 'huellas_permanent_official_logo_v1';
const OVERLAYS_PREFIX = 'huellas_editor_doc_overlays_';
const AUDIO_PREFIX = 'huellas_clip_audio_edits_';

type Kind = 'overlays' | 'audio' | 'logo' | 'docs';
const kindOf = (key: string): Kind | null =>
  key.startsWith(OVERLAYS_PREFIX)
    ? 'overlays'
    : key.startsWith(AUDIO_PREFIX)
      ? 'audio'
      : key === LOGO_KEY
        ? 'logo'
        : key === RECENT_DOCS_BACKUP_KEY
          ? 'docs'
          : null;

const DB_NAME = 'huellas_big_store_v1';
const VALUES = 'values'; // key -> text
const INFO = 'info'; // key -> { rev, at, oldChanged }: rev goes up by one with each save, whichever tab makes it
const TAKEN = 'taken'; // key -> { raw, at, released }: the text last taken from localStorage
const KEPT = 'kept'; // `${key}|${time}` -> the text that was in IndexedDB before an old copy was merged into it
const KEPT_PER_KEY = 5;

// Small notes that do stay in localStorage
const MOVED_FLAG_KEY = 'huellas_big_store_moved_v1'; // '1' once this browser's data is in IndexedDB
const LOCAL_WRITE_AT_KEY = 'huellas_big_store_local_write_at_v1'; // last save made without IndexedDB after that
const RESCUE_PREFIX = 'huellas_big_store_rescue_v1:'; // saves a closing page could not finish: `rev|time|text`
const IN_PLACE = '@'; // ...the text of a rescue that was written over the old copy of its key
const LOST_PREFIX = 'huellas_big_store_lost_v1:'; // ...and the ones that did not fit: the last `rev` without the change

export const OLD_COPY_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

type Text = string | null;
interface Info {
  rev: number;
  at: number;
  /** The previous version had already written its copy again when this was saved: this is newer */
  oldChanged?: boolean;
}
interface Taken {
  raw: string;
  at: number;
  released?: boolean;
}
interface Entry extends Info {
  /** What the page reads and writes */
  value: Text;
  /** What IndexedDB held the last time this tab looked (`rev`): the common ground when two tabs save the same key */
  stored: Text;
  /**
   * Text taken from localStorage that goes into `taken` with the next save, the value that came out of it, and what it
   * was merged into (for `kept`)
   */
  old?: { raw: string; value: string; kept?: string };
  /** Saves left by closed pages that are already in `value`: a rescue made by this page replaces them */
  rescues?: [item: string, text: string][];
  /** What the old place in localStorage has, if a rescue may be written over it: it is in `taken`, or it is `placed` */
  place?: string;
  /** The old place has a rescue that is not stored yet, not something of the previous version */
  placed?: boolean;
}

interface Channel {
  postMessage(message: unknown): void;
  onmessage: ((event: any) => void) | null;
  close(): void;
}
/** What the store needs from the browser (the tests bring their own). */
export interface BigStoreEnv {
  indexedDB: IDBFactory | undefined;
  localStorage: Storage;
  openChannel?: () => Channel | null;
  /** Asks the browser not to delete this address's data on its own when the disk is low. True: it will not. */
  persist?: () => Promise<boolean>;
  onHide?: (run: () => void) => void;
  now?: () => number;
  /** Longest wait at the start before the data is moved (localStorage still has everything) and after */
  startLimitMs?: number;
  movedStartLimitMs?: number;
  /** Shortest time between two saves of the same burst (dragging the playhead saves many times a second) */
  gapMs?: number;
  docsDelayMs?: number;
  txLimitMs?: number;
  retryWaitsMs?: number[];
  failedRetryMs?: number;
}

// ---- merging two copies of the same key ----------------------------------------------------------------------------

const parse = (text: Text): any => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};
const isMap = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Field by field: what only one side changed since `base` stays; changed by both, `preferMine` says. Nothing is dropped. */
const mergeFields = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: boolean,
  fields: string[]
): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const f of fields) {
    if (!(f in mine)) {
      if (f in theirs) out[f] = theirs[f];
    } else if (!(f in theirs) || same(mine[f], theirs[f])) out[f] = mine[f];
    else if (base && same(theirs[f], base[f])) out[f] = mine[f];
    else if (base && same(mine[f], base[f])) out[f] = theirs[f];
    else out[f] = preferMine ? mine[f] : theirs[f];
  }
  return out;
};

// Fields of the editor state that only make sense together (the clips and their date), so they come from one side.
// `content` is what the user would miss, the rest are notes about it: the side that changed the content wins over one
// that only changed a note (a reframed clip, over «this montage was sent to the Mac»). A side without the content never
// wins over one that has it. Only when both changed it the higher `rank` wins: what the user edited by hand over what
// the editor made on its own, then the newest.
const OVERLAY_GROUPS: { content: string[]; notes: string[]; rank: (o: Record<string, any>) => number }[] = [
  {
    content: ['customTimelineClips', 'parkedTimelineClipsByNumber'],
    notes: ['userEditedClips', 'montageAt', 'montagePushedAt'],
    rank: (o) =>
      o.userEditedClips && Array.isArray(o.customTimelineClips) && o.customTimelineClips.length > 0
        ? 1 + Math.max(0, Number(o.montageAt) || 0)
        : 0,
  },
  {
    content: ['captions'],
    notes: [
      'userEditedCaptions',
      'captionsAlignVersion',
      'captionsSourceSignature',
      'captionsSyncV3',
      'voiceStartOffsetSec',
    ],
    rank: (o) => (o.userEditedCaptions ? 1 : 0),
  },
];

const mergeOverlays = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: boolean
): Record<string, any> => {
  const grouped = new Set(OVERLAY_GROUPS.flatMap((g) => [...g.content, ...g.notes]));
  const plain = Object.keys({ ...theirs, ...mine }).filter((f) => !grouped.has(f));
  const out = mergeFields(base, theirs, mine, preferMine, plain);
  // Changed one by one (each song its own), like the editor does
  if (isMap(theirs.musicTrackEdits) && isMap(mine.musicTrackEdits)) {
    out.musicTrackEdits = mergeEntries(
      isMap(base?.musicTrackEdits) ? base.musicTrackEdits : null,
      theirs.musicTrackEdits,
      mine.musicTrackEdits,
      preferMine
    );
  }
  for (const { content, notes, rank } of OVERLAY_GROUPS) {
    const fields = [...content, ...notes];
    const has = (side: Record<string, any>) => content[0] in side;
    const changed = (side: Record<string, any>) => !base || content.some((f) => !same(side[f], base[f]));
    let takeMine: boolean;
    if (has(mine) !== has(theirs)) takeMine = has(mine);
    else if (changed(mine) !== changed(theirs)) takeMine = changed(mine);
    else if (changed(mine)) takeMine = rank(mine) === rank(theirs) ? preferMine : rank(mine) > rank(theirs);
    else {
      Object.assign(out, mergeFields(base, theirs, mine, preferMine, fields));
      continue;
    }
    const from = takeMine ? mine : theirs;
    for (const f of fields) if (f in from) out[f] = from[f];
  }
  out.updatedAt = Math.max(Number(theirs.updatedAt) || 0, Number(mine.updatedAt) || 0);
  return out;
};
const mergeEntries = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: boolean
) => mergeFields(base, theirs, mine, preferMine, Object.keys({ ...theirs, ...mine }));

const docTime = (d: any) => Date.parse(d?.updatedAt || d?.createdAt || '') || 0;
/** Lists of documentaries: the newest copy of each one; one that a side took out of its list since `base` stays out. */
const mergeDocLists = (base: any[] | null, theirs: any[], mine: any[]): any[] => {
  const byId = (list: any[] | null) =>
    new Map<string, any>((list || []).filter((d) => d?.id).map((d): [string, any] => [d.id, d]));
  const [b, t, m] = [byId(base), byId(theirs), byId(mine)];
  const out: any[] = [];
  for (const id of new Set([...m.keys(), ...t.keys()])) {
    const [mineDoc, theirDoc] = [m.get(id), t.get(id)];
    if (mineDoc && theirDoc) out.push(docTime(theirDoc) > docTime(mineDoc) ? theirDoc : mineDoc);
    else if (!b.has(id)) out.push(mineDoc || theirDoc);
  }
  return out;
};

/**
 * One text out of two copies of `key` that were changed apart: `theirs` (what is stored) and `mine`. `base` is the
 * text both come from (null: not known). `preferMine` decides what both changed.
 */
export function mergeBigValues(key: string, base: Text, theirs: Text, mine: Text, preferMine: boolean): Text {
  if (mine === theirs || theirs === null) return mine;
  if (mine === null) return theirs;
  const kind = kindOf(key);
  if (kind === 'logo') {
    if (!mine.startsWith('data:image/')) return theirs;
    if (!theirs.startsWith('data:image/')) return mine;
    if (base !== null && (theirs === base || mine === base)) return theirs === base ? mine : theirs;
    return preferMine ? mine : theirs;
  }
  const [b, t, m] = [parse(base), parse(theirs), parse(mine)];
  if (kind === 'docs') {
    if (!Array.isArray(m)) return theirs;
    if (!Array.isArray(t)) return mine;
    return JSON.stringify(mergeDocLists(Array.isArray(b) ? b : null, t, m));
  }
  if (!isMap(m)) return theirs;
  if (!isMap(t)) return mine;
  const merge = kind === 'overlays' ? mergeOverlays : mergeEntries;
  return JSON.stringify(merge(isMap(b) ? b : null, t, m, preferMine));
}

/**
 * A documentary that may be nowhere but in this browser: it was made here, or changed here and it has not come back from
 * the Mac since (what comes from the Mac has a `rev`, and none of the marks beginning with `_` that a page adds).
 */
const mayBeOnlyHere = (d: any): boolean =>
  Boolean(d?.id) &&
  (!(Number(d.rev) > 0) || d.createdAt === d.updatedAt || Object.keys(d).some((k) => k.startsWith('_')));

// ---- the store -------------------------------------------------------------------------------------------------------

const ask = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const withLimit = <T>(work: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
const isFull = (err: any) => err?.name === 'QuotaExceededError';

export function createBigStore(env: BigStoreEnv) {
  const {
    now = Date.now,
    startLimitMs = 8000,
    movedStartLimitMs = 20000,
    gapMs = 700,
    docsDelayMs = 1000,
    txLimitMs = 15000,
    retryWaitsMs = [300, 1500],
    failedRetryMs = 20000,
  } = env;
  const tab = Math.random().toString(36).slice(2, 10);
  const entries = new Map<string, Entry>();
  /** Keys whose value is not known to be in IndexedDB yet */
  const dirty = new Set<string>();
  const rescued = new Set<string>();
  const failureListeners = new Set<(key: string, lastTime?: boolean) => void>();
  /** Changes that a page could not leave anywhere when it closed, still to be told */
  const lost: [item: string, key: string][] = [];
  /** What is on its way to IndexedDB right now */
  let storing: { key: string; value: Text } | null = null;
  let mode: 'local' | 'indexeddb' = 'local';
  let blind = false;
  let channel: Channel | null = null;

  const entryOf = (key: string): Entry => {
    let e = entries.get(key);
    if (!e) entries.set(key, (e = { value: null, stored: null, rev: 0, at: 0 }));
    return e;
  };
  const localKeys = (wanted: (key: string) => boolean): string[] => {
    const out: string[] = [];
    for (let i = 0; i < env.localStorage.length; i++) {
      const key = env.localStorage.key(i) || '';
      if (wanted(key)) out.push(key);
    }
    return out;
  };
  /** Removes something only if it is still the text that was stored or taken: another page may have written it since */
  const dropLocal = (item: string, text: string) => {
    if (env.localStorage.getItem(item) === text) env.localStorage.removeItem(item);
  };
  /** False: it does not fit */
  const putLocal = (item: string, text: string): boolean => {
    try {
      env.localStorage.setItem(item, text);
      return true;
    } catch {
      return false;
    }
  };
  const keyIn = (item: string, prefix: string) => item.slice(prefix.length).replace(/^[^:]*:/, '');
  /** Makes room: the copy of the whole list keeps only what may not have gone up yet. False: there is nothing to take. */
  const trimDocsList = (): boolean => {
    const text = env.localStorage.getItem(DOCS_LIST_CACHE_KEY);
    if (!text) return false;
    const list = parse(text);
    const onlyHere = Array.isArray(list) ? list.filter(mayBeOnlyHere) : [];
    if (onlyHere.length === list?.length) return false;
    env.localStorage.removeItem(DOCS_LIST_CACHE_KEY);
    if (onlyHere.length > 0) putLocal(DOCS_LIST_CACHE_KEY, JSON.stringify(onlyHere));
    return true;
  };
  const wasMoved = () => {
    try {
      return env.localStorage.getItem(MOVED_FLAG_KEY) === '1';
    } catch {
      return false;
    }
  };

  // -- connection and transactions
  let connection: Promise<IDBDatabase> | null = null;
  const forget = (which: Promise<IDBDatabase> | null) => {
    if (connection === which) connection = null;
    which?.then((db) => db.close()).catch(() => {});
  };
  const open = (): Promise<IDBDatabase> => {
    if (connection) return connection;
    const opening: Promise<IDBDatabase> = new Promise((resolve, reject) => {
      const req = env.indexedDB!.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        for (const name of [VALUES, INFO, TAKEN, KEPT]) {
          if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
        }
      };
      req.onsuccess = () => {
        // Safari closes it on its own (the phone was locked, the page was in the background): the next save reopens it
        req.result.onclose = () => forget(opening);
        req.result.onversionchange = () => forget(opening);
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
    });
    connection = opening;
    opening.catch(() => forget(opening));
    return opening;
  };
  const transact = async <T>(
    names: string[],
    access: IDBTransactionMode,
    body: (store: (name: string) => IDBObjectStore) => Promise<T>
  ): Promise<T> => {
    const once = async () => {
      const db = await open();
      const tx = db.transaction(names, access);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('IndexedDB: transaction aborted'));
      });
      done.catch(() => {});
      let out: T;
      try {
        out = await body((name) => tx.objectStore(name));
      } catch (err) {
        try {
          tx.abort();
        } catch {}
        throw err;
      }
      await done;
      return out;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await withLimit(once(), txLimitMs, 'IndexedDB');
      } catch (err) {
        forget(connection);
        if (isFull(err) || attempt >= retryWaitsMs.length) throw err;
        await wait(retryWaitsMs[attempt]);
      }
    }
  };
  // Everything that touches IndexedDB after the start goes through here, one at a time and in order
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job);
    queue = run.catch(() => {});
    return run;
  };

  // -- saving
  let lastSaveAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = 0;
  let soon = false;
  let saving = false;
  let closed = false;
  const schedule = (delay: number) => {
    if (closed) return;
    // (what changes while the disk is busy goes together in the next save)
    if (saving) delay = Math.max(delay, gapMs);
    if (delay <= 0) {
      // (no timer: the browser delays the timers of a hidden tab)
      if (soon) return;
      soon = true;
      queueMicrotask(() => {
        soon = false;
        void flush();
      });
      return;
    }
    const at = now() + delay;
    if (timer !== null) {
      if (at >= timerAt) return;
      clearTimeout(timer);
    }
    timerAt = at;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, delay);
  };
  const change = (key: string, value: Text) => {
    const e = entryOf(key);
    if (e.value === value) return;
    e.value = value;
    dirty.add(key);
    schedule(kindOf(key) === 'docs' ? docsDelayMs : lastSaveAt + gapMs - now());
  };

  /** Stores one key. If another tab stored it since this one last looked, both are merged: never written over blindly. */
  const save = async (key: string, stop?: () => boolean): Promise<{ value: Text; rev: number }> => {
    const e = entryOf(key);
    const { value: mine, stored: base, rev: baseRev, old } = e;
    const at = now();
    storing = { key, value: mine };
    const oldCopy = env.localStorage.getItem(key);
    const oldChanged = oldCopy !== null && oldCopy !== (old ? old.raw : e.place);
    const saved = await transact(old ? [VALUES, INFO, TAKEN, KEPT] : [VALUES, INFO], 'readwrite', async (store) => {
      const info: Info | undefined = await ask(store(INFO).get(key));
      let value = mine;
      if ((info?.rev || 0) !== baseRev) {
        const theirs: Text = (await ask(store(VALUES).get(key))) ?? null;
        // Two tabs that start at the same time find the same old text. If the other one took it already, what it did
        // since is newer: this one only adds what its own page changed.
        const taken: Taken | undefined = old && (await ask(store(TAKEN).get(key)));
        value = mergeBigValues(key, old && taken?.raw === old.raw ? old.value : base, theirs, mine, true);
      }
      if (stop?.()) throw new Error('the page gave up waiting');
      const rev = (info?.rev || 0) + 1;
      if (value === null) store(VALUES).delete(key);
      else store(VALUES).put(value, key);
      store(INFO).put({ rev, at, oldChanged } satisfies Info, key);
      if (old) {
        store(TAKEN).put({ raw: old.raw, at } satisfies Taken, key);
        if (old.kept !== undefined) {
          store(KEPT).put(old.kept, `${key}|${at}`);
          const kept = (await ask(store(KEPT).getAllKeys())).map(String).filter((k) => k.startsWith(`${key}|`));
          for (const k of kept.sort().slice(0, -KEPT_PER_KEY)) store(KEPT).delete(k);
        }
      }
      return { value, rev };
    }).finally(() => (storing = null));
    // The page may have written it again meanwhile
    if (e.value === mine) e.value = saved.value;
    else if (saved.value !== mine) e.value = mergeBigValues(key, mine, saved.value, e.value, true);
    e.stored = saved.value;
    e.rev = saved.rev;
    e.at = at;
    if (old && e.old === old) Object.assign(e, { old: undefined, place: old.raw, placed: false });
    lastSaveAt = now();
    // (`old`: a rescue took the old place meanwhile, and `taken` has to know)
    if (e.value === e.stored && !e.old) {
      dirty.delete(key);
      if (rescued.delete(key)) {
        for (const prefix of [RESCUE_PREFIX, LOST_PREFIX]) env.localStorage.removeItem(`${prefix}${tab}:${key}`);
      }
    } else schedule(gapMs);
    channel?.postMessage({ key, rev: saved.rev });
    return saved;
  };

  /** A rescue for which there is no more room: it is written over the old copy of its key, if nothing is lost with it. */
  const rescueInPlace = (key: string, item: string): boolean => {
    const e = entryOf(key);
    const value = e.value!;
    const before = env.localStorage.getItem(key);
    if (before === null || before !== e.place) return false;
    // (Safari counts the old text too while it is replaced)
    env.localStorage.removeItem(key);
    if (!putLocal(key, value) || !putLocal(item, `${e.rev}|${now()}|${IN_PLACE}`)) {
      env.localStorage.removeItem(key);
      putLocal(key, before);
      return false;
    }
    Object.assign(e, { place: value, placed: true, old: { ...e.old, raw: value, value } });
    return true;
  };
  /**
   * Leaves in localStorage what is still on its way to IndexedDB (that write is immediate, so it survives the page
   * closing). The next start puts it in its place. False: there is no room for it.
   */
  const rescue = (key: string): boolean => {
    const e = entryOf(key);
    if (e.value === null) return false;
    const item = `${RESCUE_PREFIX}${tab}:${key}`;
    const leave = () => (e.placed && rescueInPlace(key, item)) || putLocal(item, `${e.rev}|${now()}|${e.value}`);
    // (the documentaries are only a copy: nothing makes room for them)
    const isDocs = kindOf(key) === 'docs';
    const left = leave() || (!isDocs && ((trimDocsList() && leave()) || (!e.placed && rescueInPlace(key, item))));
    rescued.add(key);
    if (!left) {
      // (the save that is under way may be of an older value: that one does not count)
      const underWay = storing?.key === key && storing.value !== e.value;
      if (!isDocs) putLocal(`${LOST_PREFIX}${tab}:${key}`, String(e.rev + (underWay ? 1 : 0)));
      return false;
    }
    env.localStorage.removeItem(`${LOST_PREFIX}${tab}:${key}`);
    // Otherwise the next start would find both, and could not tell that this one came after the other
    for (const [item, text] of e.rescues || []) dropLocal(item, text);
    return true;
  };

  const saveFailed = async (key: string, err: unknown) => {
    console.warn(`[BigStore] Could not save ${key}:`, err);
    if (kindOf(key) === 'docs') {
      // A copy that no longer fits is removed, never left behind as an old one (see saveLocalCachedDocumentaries)
      if (isFull(err)) {
        entryOf(key).value = null;
        await save(key).catch(() => {});
        dirty.delete(key);
      }
      return;
    }
    if (!rescue(key)) for (const tell of failureListeners) tell(key);
  };
  /** What is not stored yet. The documentaries go last: they are only a copy. */
  const pending = () =>
    Array.from(dirty).sort((a, b) => Number(kindOf(a) === 'docs') - Number(kindOf(b) === 'docs'));
  /** Stores everything pending. True: nothing is left. */
  const flush = (): Promise<boolean> =>
    enqueue(async () => {
      saving = true;
      try {
        for (const key of pending()) await save(key).catch((err) => saveFailed(key, err));
      } finally {
        saving = false;
      }
      if (dirty.size > 0) schedule(failedRetryMs);
      return dirty.size === 0;
    });
  const hide = () => {
    for (const key of pending()) rescue(key);
    if (dirty.size > 0) void flush();
  };

  /** Another tab stored `key`: this one takes it, keeping its own changes that are still to be stored. */
  const refresh = (key: string, rev: number) =>
    enqueue(async () => {
      const e = entryOf(key);
      if (rev <= e.rev) return;
      const [info, text, taken] = await transact([VALUES, INFO, TAKEN], 'readonly', (store) =>
        Promise.all([
          ask<Info | undefined>(store(INFO).get(key)),
          ask<string | undefined>(store(VALUES).get(key)),
          ask<Taken | undefined>(store(TAKEN).get(key)),
        ])
      );
      if (!info || info.rev <= e.rev) return;
      if (!e.placed) e.place = taken?.raw;
      const theirs = text ?? null;
      e.value = dirty.has(key) ? mergeBigValues(key, e.stored, theirs, e.value, true) : theirs;
      e.stored = theirs;
      e.rev = info.rev;
      e.at = info.at;
    }).catch((err) => console.warn(`[BigStore] Could not read ${key} again:`, err));

  // -- the start
  /** What localStorage has for a key: the copy in the old place and the saves a closing page left */
  interface Found {
    raw?: string;
    /** `raw` was taken long ago and nobody touched it since: it can go */
    due?: Taken;
    rescues: [item: string, text: string][];
  }
  /** Brings IndexedDB into memory and merges into it whatever localStorage has. Nothing is written. */
  const read = async (): Promise<Map<string, Found>> => {
    const old = localKeys((key) => kindOf(key) !== null);
    // (nothing is touched until it has all been read: a try that was given up can still answer later)
    const [infoKeys, infos, keys, values, takens] = await transact([VALUES, INFO, TAKEN], 'readonly', (store) =>
      Promise.all([
        ask(store(INFO).getAllKeys()),
        ask<Info[]>(store(INFO).getAll()),
        ask(store(VALUES).getAllKeys()),
        ask<string[]>(store(VALUES).getAll()),
        Promise.all(old.map((key) => ask<Taken | undefined>(store(TAKEN).get(key)))),
      ])
    );
    infoKeys.forEach((key, i) => Object.assign(entryOf(String(key)), infos[i]));
    keys.forEach((key, i) => Object.assign(entryOf(String(key)), { value: values[i], stored: values[i] }));
    const taken = new Map(old.map((key, i): [string, Taken | undefined] => [key, takens[i]]));

    const found = new Map<string, Found>();
    const foundOf = (key: string): Found => {
      if (!found.has(key)) found.set(key, { rescues: [] });
      return found.get(key)!;
    };
    // In the order they were made (localStorage gives its keys in any order)
    const rescues = localKeys((key) => key.startsWith(RESCUE_PREFIX))
      .map((item) => {
        const text = env.localStorage.getItem(item) || '';
        const [, rev, at, left] = text.match(/^(\d+)\|(\d+)\|([\s\S]*)$/) || [];
        const key = keyIn(item, RESCUE_PREFIX);
        const placed = left === IN_PLACE;
        const value = (placed ? env.localStorage.getItem(key) : left) ?? null;
        return { item, text, key, rev: Number(rev), at: Number(at), placed, value };
      })
      .filter(({ key, value }) => value !== null && kindOf(key))
      .sort((a, b) => a.at - b.at);
    for (const { item, text, key, rev, at, placed, value } of rescues) {
      const e = entryOf(key);
      if (placed) e.placed = true;
      // Something else was stored since
      if (rev !== e.rev) e.value = mergeBigValues(key, null, e.value, value, at > e.at);
      // It is simply the next save...
      else if (e.value === e.stored) e.value = value;
      // ...or the next save of another tab that was open at the same time: both come from what is stored
      else e.value = mergeBigValues(key, e.stored, e.value, value, true);
      if (e.value !== e.stored) dirty.add(key);
      foundOf(key).rescues.push([item, text]);
      e.rescues = foundOf(key).rescues;
    }
    const localWriteAt = Number(env.localStorage.getItem(LOCAL_WRITE_AT_KEY)) || 0;
    for (const key of old) {
      const raw = env.localStorage.getItem(key);
      if (raw === null) continue;
      const e = entryOf(key);
      const t = taken.get(key);
      if (t && t.raw === raw && e.value !== null) {
        Object.assign(e, { place: raw, placed: false });
        const isDue = kindOf(key) !== 'logo' && (t.released || now() - t.at >= OLD_COPY_KEEP_MS);
        if (isDue) Object.assign(foundOf(key), { raw, due: t });
        continue;
      }
      const before = e.stored;
      if (e.placed) e.place = raw; // (a rescue, already in `value`)
      else if (e.value !== null && e.value !== raw) {
        // Written without IndexedDB after the last time. If the old copy was gone by then, that page started from
        // nothing: what it did not get from the user are defaults, and they do not win over what is stored.
        const fromNothing = !t || Boolean(t.released);
        const newer =
          kindOf(key) === 'overlays'
            ? !fromNothing && (Number(parse(raw)?.updatedAt) || 0) >= (Number(parse(e.value)?.updatedAt) || 0)
            : localWriteAt > e.at || (!fromNothing && !e.oldChanged); // (no date in it: it was still as taken at `at`)
        e.value = mergeBigValues(key, fromNothing ? null : t.raw, e.value, raw, newer);
      } else e.value = raw;
      if (kindOf(key) !== 'docs') {
        e.old = { raw, value: e.value!, ...(before !== null && before !== raw ? { kept: before } : {}) };
      }
      dirty.add(key);
      foundOf(key).raw = raw;
    }
    return found;
  };
  /** Stores what `read` found in localStorage, reads it back, compares it, and only then lets the old copy go. */
  const settle = async (found: Map<string, Found>, stop: () => boolean): Promise<void> => {
    const saved = new Map<string, { value: Text; rev: number }>();
    for (const key of found.keys()) {
      if (stop()) return;
      if (dirty.has(key)) saved.set(key, await save(key, stop));
    }
    const readBack = () =>
      transact([VALUES, INFO, TAKEN], 'readonly', (store) =>
        Promise.all(
          Array.from(saved.keys(), (key) =>
            Promise.all([
              key,
              ask<string | undefined>(store(VALUES).get(key)),
              ask<Info | undefined>(store(INFO).get(key)),
              ask<Taken | undefined>(store(TAKEN).get(key)),
            ])
          )
        )
      );
    const back = saved.size > 0 ? await readBack() : [];
    const letGo: [item: string, text: string][] = [];
    for (const [key, text, info, taken] of back) {
      const { value, rev } = saved.get(key)!;
      const { raw, due } = found.get(key)!;
      const isDocs = kindOf(key) === 'docs';
      // (a higher rev: another tab stored it again on top of this one)
      const isThere = info && (info.rev > rev || (text ?? null) === value);
      if (!isThere || (raw !== undefined && !due && !isDocs && taken?.raw !== raw)) {
        throw new Error(`${key} did not come back from IndexedDB as it was stored`);
      }
      if (isDocs && raw !== undefined) letGo.push([key, raw]);
    }
    // The old copies only go if the browser promises to keep IndexedDB: with the disk low it could delete it
    const promised = Array.from(found.values()).some((f) => f.due) && Boolean(await env.persist?.());
    for (const [key, { raw, due, rescues }] of found) {
      if (stop()) return;
      letGo.push(...rescues);
      if (!due || raw === undefined || !promised) continue;
      await transact([TAKEN], 'readwrite', (store) => ask(store(TAKEN).put({ ...due, released: true }, key)));
      letGo.push([key, raw]);
    }
    if (stop()) return;
    for (const [item, text] of letGo) dropLocal(item, text);
  };

  const start = async (): Promise<'indexeddb' | 'local'> => {
    if (mode === 'indexeddb') return mode;
    const moved = wasMoved();
    let gaveUp = false;
    const work = async () => {
      if (!env.indexedDB) throw new Error('this browser has no IndexedDB');
      const found = await read();
      for (const item of localKeys((k) => k.startsWith(LOST_PREFIX))) {
        const key = keyIn(item, LOST_PREFIX);
        if (Number(env.localStorage.getItem(item)) >= entryOf(key).rev) {
          lost.push([item, key]);
          putLocal(item, 'Infinity'); // (until it is told, whatever is stored meanwhile)
        } else env.localStorage.removeItem(item); // that page had time to store it after all
      }
      // The first time the page waits until everything is in IndexedDB and has been read back: if anything fails,
      // localStorage still has it all and the page goes on with it
      if (!moved) await settle(found, () => gaveUp);
      if (gaveUp) return;
      if (!putLocal(MOVED_FLAG_KEY, '1') && trimDocsList()) putLocal(MOVED_FLAG_KEY, '1');
      mode = 'indexeddb';
      channel = env.openChannel?.() || null;
      if (channel) {
        channel.onmessage = ({ data }) => {
          const key = String(data?.key || '');
          if (kindOf(key)) void refresh(key, Number(data.rev) || 0);
        };
      }
      env.onHide?.(hide);
      void env.persist?.();
      if (moved) {
        enqueue(() => settle(found, () => false)).catch((err) => {
          console.warn('[BigStore] The old copies stay in localStorage for now:', err);
          if (dirty.size > 0) void flush();
        });
      }
    };
    try {
      await withLimit(work(), moved ? movedStartLimitMs : startLimitMs, 'IndexedDB');
    } catch (err) {
      if (mode === 'local') {
        gaveUp = true;
        entries.clear();
        dirty.clear();
        blind = moved;
        console.warn('[BigStore] Working on localStorage:', err);
      }
    }
    return mode;
  };

  return {
    start,
    flush,
    isOn: () => mode === 'indexeddb',
    /** The data is in IndexedDB and this page could not open it: what it shows is old, or empty */
    isBlind: () => blind,
    /** `lastTime`: the change was lost when a page closed, before this one */
    onSaveFailed: (tell: (key: string, lastTime?: boolean) => void) => {
      failureListeners.add(tell);
      for (const [item, key] of lost.splice(0)) {
        env.localStorage.removeItem(item);
        tell(key, true);
      }
      return () => void failureListeners.delete(tell);
    },
    getItem: (key: string): Text =>
      mode === 'local' || !kindOf(key) ? env.localStorage.getItem(key) : (entries.get(key)?.value ?? null),
    /** On localStorage it throws when it is full. On IndexedDB a save that fails is told later (onSaveFailed). */
    setItem: (key: string, value: string): void => {
      if (mode !== 'local' && kindOf(key)) return change(key, value);
      env.localStorage.setItem(key, value);
      try {
        if (kindOf(key) && wasMoved()) env.localStorage.setItem(LOCAL_WRITE_AT_KEY, String(now()));
      } catch {}
    },
    removeItem: (key: string): void => {
      if (mode !== 'local' && kindOf(key)) change(key, null);
      else env.localStorage.removeItem(key);
    },
    keys: (prefix: string): string[] =>
      mode === 'local'
        ? localKeys((key) => key.startsWith(prefix))
        : Array.from(entries.keys()).filter((key) => key.startsWith(prefix) && entries.get(key)!.value !== null),
    /** (for the tests: a page that goes away has nothing to close) */
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      channel?.close();
      forget(connection);
    },
  };
}

// ---- this page's store -----------------------------------------------------------------------------------------------

const pageStore = createBigStore({
  // (read when used: the tests, and the server, load this file without a browser)
  get indexedDB() {
    return globalThis.indexedDB;
  },
  get localStorage() {
    return globalThis.localStorage;
  },
  openChannel: () => (typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(DB_NAME)),
  persist: async () => {
    try {
      return Boolean((await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()));
    } catch {
      return false;
    }
  },
  onHide: (run) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') run();
    });
    window.addEventListener('pagehide', run);
  },
});

/** Reads everything into memory. Called once, before the page is painted; it never fails. */
export const startBigStore = pageStore.start;
export const bigGetItem = pageStore.getItem;
export const bigSetItem = pageStore.setItem;
export const bigRemoveItem = pageStore.removeItem;
export const bigStoreKeys = pageStore.keys;
export const isBigStoreOn = pageStore.isOn;
export const isBigStoreBlind = pageStore.isBlind;
export const onBigStoreSaveFailed = pageStore.onSaveFailed;
