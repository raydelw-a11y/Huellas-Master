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
//     stay. The logo's never goes, and it is kept up to date: on GitHub Pages the logo is nowhere else.
// Anything found there that is not the text already taken was written by a page without IndexedDB (the previous
// version, usually), and it is merged at the next start: field by field, the newest wins, and what was there before
// the merge is kept aside (`kept`).
//
// What a closing page has not stored yet is left in localStorage (`rescue`), and the old copies can have it full. Then
// the room comes, in this order, from:
//  1. the copy of the whole list of documentaries. It is not kept here, it stays in localStorage, and nearly all of it
//     can be downloaded again. What was made or changed in this browser and may not have gone up yet stays in it;
//  2. the old copy of that same key, if it is in IndexedDB too: the change is written over it, as the previous version
//     did;
//  3. the old copies of other keys, if they are in IndexedDB too, the largest first.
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
const TAKEN = 'taken'; // key -> { raw, at }: the text last taken from localStorage
const KEPT = 'kept'; // `${key}|${time}` -> the text that was in IndexedDB before an old copy was merged into it
const KEPT_PER_KEY = 5;

// Small notes that do stay in localStorage
const MOVED_FLAG_KEY = 'huellas_big_store_moved_v1'; // '1' once this browser's data is in IndexedDB
const LOCAL_WRITE_AT_KEY = 'huellas_big_store_local_write_at_v1'; // last save made without IndexedDB after that
const RESCUE_PREFIX = 'huellas_big_store_rescue_v1:'; // saves a closing page could not finish (see `rescueNote`)
const IN_PLACE = '@'; // ...instead of the text, if it was written over the old copy of its key: this and its mark
const LOST_PREFIX = 'huellas_big_store_lost_v1:'; // ...and the ones that did not fit: the last `rev` without the change
const RELEASED_PREFIX = 'huellas_big_store_released_v1:'; // '1': the old copy of the key was let go
const DELETED_KEY = 'huellas_big_store_deleted_v1'; // '1': the browser deleted or damaged what was stored, not told yet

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
}
interface Entry extends Info {
  /** What the page reads and writes */
  value: Text;
  /** What IndexedDB held the last time this tab looked (`rev`): the common ground when two tabs save the same key */
  stored: Text;
  /** When the page last changed `value` (used when a delayed save collides with a newer save from another tab) */
  changedAt?: number;
  /** Sent to IndexedDB, which has not said that it has it: it may be there all the same */
  sent?: Text;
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
  /** From here on a save is late, and what waits for it is left in localStorage too */
  lateMs?: number;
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
/** The logo is its own text, the rest are JSON */
const contentOf = (key: string, text: Text): any => (kindOf(key) === 'logo' ? text : parse(text));
const isMap = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Whose is what both sides changed: the same for everything, or field by field */
type Prefer = boolean | ((field: string) => boolean);
const prefers = (prefer: Prefer, field: string) => (typeof prefer === 'function' ? prefer(field) : prefer);

/** Field by field: what only one side changed since `base` stays; changed by both, `preferMine` says. Nothing is dropped. */
const mergeFields = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: Prefer,
  fields: string[]
): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const f of fields) {
    if (!(f in mine)) {
      if (f in theirs) out[f] = theirs[f];
    } else if (!(f in theirs) || same(mine[f], theirs[f])) out[f] = mine[f];
    else if (base && same(theirs[f], base[f])) out[f] = mine[f];
    else if (base && same(mine[f], base[f])) out[f] = theirs[f];
    else out[f] = prefers(preferMine, f) ? mine[f] : theirs[f];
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

const captionTexts = (o: Record<string, any>) =>
  Array.isArray(o.captions) ? o.captions.map((c: any) => (isMap(c) ? [c.id, c.text] : c)) : o.captions;

const mergeOverlays = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: Prefer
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
      prefers(preferMine, 'musicTrackEdits')
    );
  }
  for (const { content, notes, rank } of OVERLAY_GROUPS) {
    const fields = [...content, ...notes];
    const has = (side: Record<string, any>) => content[0] in side;
    const changed = (side: Record<string, any>) => !base || content.some((f) => !same(side[f], base[f]));
    let takeMine: boolean;
    if (has(mine) !== has(theirs)) takeMine = has(mine);
    else if (changed(mine) !== changed(theirs)) takeMine = changed(mine);
    else if (changed(mine)) {
      if (rank(mine) !== rank(theirs)) takeMine = rank(mine) > rank(theirs);
      else if (
        content[0] === 'captions' &&
        base &&
        !same(captionTexts(mine), captionTexts(base)) !== !same(captionTexts(theirs), captionTexts(base))
      ) {
        takeMine = !same(captionTexts(mine), captionTexts(base));
      } else takeMine = prefers(preferMine, content[0]);
    }
    else {
      Object.assign(out, mergeFields(base, theirs, mine, preferMine, fields));
      continue;
    }
    const from = takeMine ? mine : theirs;
    const other = takeMine ? theirs : mine;
    for (const f of fields) if (f in from) out[f] = from[f];
    // Without a common base (e.g. a doc created after the move, then touched in the older version), auto-generated
    // captions on the winning side must not wipe out individually manually-edited captions from the other side.
    if (
      content[0] === 'captions' &&
      !base &&
      Boolean(theirs.userEditedCaptions) &&
      Boolean(mine.userEditedCaptions) &&
      Array.isArray(from.captions) &&
      Array.isArray(other.captions)
    ) {
      const otherManual = new Map<unknown, any>();
      for (const c of other.captions) {
        if (isMap(c) && c.id != null && c.alignSource === 'manual') otherManual.set(c.id, c);
      }
      if (otherManual.size > 0) {
        out.captions = from.captions.map((c: any) =>
          isMap(c) && c.id != null && c.alignSource !== 'manual' && otherManual.has(c.id) ? otherManual.get(c.id) : c
        );
      }
    }
  }
  out.updatedAt = Math.max(Number(theirs.updatedAt) || 0, Number(mine.updatedAt) || 0);
  return out;
};
const mergeEntries = (
  base: Record<string, any> | null,
  theirs: Record<string, any>,
  mine: Record<string, any>,
  preferMine: Prefer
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
export function mergeBigValues(key: string, base: Text, theirs: Text, mine: Text, preferMine: Prefer): Text {
  if (mine === theirs || theirs === null) return mine;
  if (mine === null) return theirs;
  const kind = kindOf(key);
  if (kind === 'logo') {
    if (!mine.startsWith('data:image/')) return theirs;
    if (!theirs.startsWith('data:image/')) return mine;
    if (base !== null && (theirs === base || mine === base)) return theirs === base ? mine : theirs;
    return prefers(preferMine, key) ? mine : theirs;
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

// An editor that finds nothing saved for a documentary writes its own values as soon as it opens. When the previous
// version did that, this tells what the user did there: the fields it never writes on its own, and the settings that are
// not as it leaves them.
const ONLY_BY_USER = [
  'clip1Line1',
  'clip1Line2',
  'userEditedHook',
  'musicTrackEdits',
  'separatedVocalSegments',
  'separatedMusicSegments',
];
const EDITOR_DEFAULTS: Record<string, unknown> = {
  voiceVolume: 100,
  voiceGainDb: 5,
  autoDuckingEnabled: true,
  foleyHighVolume: 80,
  foleyDuckedVolume: 20,
  masterMusicVolume: 12.589,
  burnInLogo: true,
  burnInHook: true,
  defaultTransition: 'direct',
};
const doneByUser =
  (overlays: Record<string, any>) =>
  (field: string): boolean => {
    if (field === 'captions') return Boolean(overlays.userEditedCaptions);
    if (field === 'clip1OverlayEndSec' || field.startsWith('hookLine')) return Boolean(overlays.userEditedHook);
    if (field in EDITOR_DEFAULTS) return overlays[field] !== EDITOR_DEFAULTS[field];
    return ONLY_BY_USER.includes(field) && !same(overlays[field], []);
  };

// A rescue that finds something else stored needs to know what it changed itself, and the text it started from may not
// fit next to it. It says which fields it changed, each with the mark of what was there before.
type Marks = string | { [field: string]: Marks };
const mark = (value: unknown): string => {
  const text = JSON.stringify(value) ?? '';
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return `${text.length.toString(36)}.${(hash >>> 0).toString(36)}`;
};
/** What `mine` changed since `base`, and what it put back as it was after sending it (`sent`: it may be stored) */
const changesIn = (base: any, mine: any, sent: any = base): Marks => {
  if (!isMap(mine)) return mark(base);
  const out: Record<string, Marks> = {};
  for (const f of Object.keys({ ...base, ...mine })) {
    if (same(mine[f], base?.[f]) && same(mine[f], sent?.[f])) continue;
    const eachOne = f === 'musicTrackEdits' && isMap(base?.[f]) && isMap(mine[f]);
    out[f] = eachOne ? changesIn(base[f], mine[f], sent?.[f]) : mark(base?.[f]);
  }
  return out;
};
/** The other way round, a `base` for mergeBigValues: a field is as before in a side that did not change it */
const baseFrom = (changes: Marks | undefined, theirs: any, mine: any): any => {
  if (!isMap(changes)) return mark(theirs) === changes ? theirs : '(changed by both)';
  const out: Record<string, any> = {};
  for (const f of Object.keys({ ...theirs, ...mine })) {
    out[f] = f in changes ? baseFrom(changes[f] as Marks, theirs?.[f], mine?.[f]) : mine?.[f];
  }
  return out;
};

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
/**
 * Null: it cannot be read, and never will. Chrome keeps each long text in a file of its own; without that file, reading
 * it fails, and all that was asked for with it (`getAll`, the transaction) would fail too.
 */
const askOrNull = <T>(req: IDBRequest<T>): Promise<T | null> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = (event) => {
      if (req.error?.name !== 'NotReadableError') return reject(req.error);
      event.preventDefault();
      resolve(null);
    };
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
    lateMs = 2000,
    txLimitMs = 15000,
    retryWaitsMs = [300, 1500],
    failedRetryMs = 20000,
  } = env;
  const tab = Math.random().toString(36).slice(2, 10);
  const entries = new Map<string, Entry>();
  /** Keys whose value is not known to be in IndexedDB yet */
  const dirty = new Set<string>();
  /** The rescues of this page that are in localStorage, or did not fit */
  const rescued = new Map<string, Text>();
  type Tell = (key: string, lastTime?: boolean, deleted?: boolean) => void;
  const failureListeners = new Set<Tell>();
  /** Changes that a page could not leave anywhere when it closed, still to be told */
  const lost: [item: string, key: string][] = [];
  let mode: 'local' | 'indexeddb' = 'local';
  let blind = false;
  /** Something of the editor was stored and the browser has not got it any more: what it shows may be old */
  let deleted = false;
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
  /** An old copy goes, and it is written down: what the older version writes there from now on did not start from it */
  const letGoOldCopy = (key: string, raw: string) => {
    if (env.localStorage.getItem(key) !== raw) return;
    env.localStorage.removeItem(key);
    putLocal(RELEASED_PREFIX + key, '1');
  };
  /** Makes room: the largest old copy of the other keys, if IndexedDB has it too. False: there is none. */
  const dropOldCopyOfOther = (key: string): boolean => {
    const [largest] = Array.from(entries)
      .filter(([k, e]) => k !== key && kindOf(k) !== 'logo' && e.place && !e.placed && !e.old)
      .filter(([k, e]) => env.localStorage.getItem(k) === e.place)
      .sort(([, a], [, b]) => b.place!.length - a.place!.length);
    if (!largest) return false;
    letGoOldCopy(largest[0], largest[1].place!);
    largest[1].place = undefined;
    return true;
  };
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

  const tellDeleted = () => {
    deleted = true;
    putLocal(DELETED_KEY, '1'); // (this visit may never open the editor)
  };
  /** The database was not there, and it was: the browser deleted it (the disk was low, or it was damaged). */
  const databaseDeleted = () => {
    if (mode === 'local') return tellDeleted();
    // This page still has everything
    for (const [key, e] of entries) {
      Object.assign(e, { stored: null, rev: 0, at: 0 });
      if (e.value === null) continue;
      if (e.place !== undefined && !e.old) e.old = { raw: e.place, value: e.value };
      dirty.add(key);
    }
    schedule(gapMs);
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
        if (wasMoved()) databaseDeleted();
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
    body: (store: (name: string) => IDBObjectStore, stopped: () => boolean) => Promise<T>
  ): Promise<T> => {
    const once = async (state: { stopped: boolean; tx?: IDBTransaction }) => {
      const db = await open();
      if (state.stopped) throw new Error('IndexedDB: timed out');
      const tx = db.transaction(names, access);
      state.tx = tx;
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('IndexedDB: transaction aborted'));
      });
      done.catch(() => {});
      let out: T;
      try {
        out = await body((name) => tx.objectStore(name), () => state.stopped);
        if (state.stopped) throw new Error('IndexedDB: timed out');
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
      const state: { stopped: boolean; tx?: IDBTransaction } = { stopped: false };
      try {
        const run = once(state);
        run.catch(() => {});
        return await withLimit(run, txLimitMs, 'IndexedDB');
      } catch (err) {
        state.stopped = true;
        try {
          state.tx?.abort();
        } catch {}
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
    e.changedAt = now();
    dirty.add(key);
    // (the logo is small, and it may be nowhere else: localStorage has it too, in case the browser deletes IndexedDB)
    if (kindOf(key) === 'logo' && value !== null && rescueInPlace(key, rescueNote(key))) rescued.set(key, value);
    schedule(kindOf(key) === 'docs' ? docsDelayMs : lastSaveAt + gapMs - now());
  };

  /** Stores one key. If another tab stored it since this one last looked, both are merged: never written over blindly. */
  const save = async (key: string, stop?: () => boolean): Promise<{ value: Text; rev: number }> => {
    const e = entryOf(key);
    const { value: mine, stored: base, rev: baseRev, old } = e;
    const at = now();
    const changedAt = e.changedAt ?? at;
    e.sent = mine;
    const oldCopy = env.localStorage.getItem(key);
    const oldChanged = oldCopy !== null && oldCopy !== (old ? old.raw : e.place);
    const saved = await transact(old ? [VALUES, INFO, TAKEN, KEPT] : [VALUES, INFO], 'readwrite', async (store, stopped) => {
      const info: Info | undefined = await ask(store(INFO).get(key));
      let value = mine;
      if ((info?.rev || 0) !== baseRev) {
        const theirs: Text = (await ask(store(VALUES).get(key))) ?? null;
        // Two tabs that start at the same time find the same old text. If the other one took it already, what it did
        // since is newer: this one only adds what its own page changed.
        const taken: Taken | undefined = old && (await ask(store(TAKEN).get(key)));
        value = mergeBigValues(
          key,
          old && taken?.raw === old.raw ? old.value : base,
          theirs,
          mine,
          changedAt >= (info?.at || 0)
        );
      }
      if (stop?.() || stopped()) throw new Error('the page gave up waiting');
      const rev = (info?.rev || 0) + 1;
      const savedAt = Math.max(info?.at || 0, changedAt);
      if (value === null) store(VALUES).delete(key);
      else store(VALUES).put(value, key);
      store(INFO).put({ rev, at: savedAt, oldChanged } satisfies Info, key);
      if (old) {
        store(TAKEN).put({ raw: old.raw, at: savedAt } satisfies Taken, key);
        if (old.kept !== undefined) {
          store(KEPT).put(old.kept, `${key}|${savedAt}`);
          const kept = (await ask(store(KEPT).getAllKeys())).map(String).filter((k) => k.startsWith(`${key}|`));
          for (const k of kept.sort().slice(0, -KEPT_PER_KEY)) store(KEPT).delete(k);
        }
      }
      return { value, rev, at: savedAt };
    });
    e.sent = undefined;
    // The page may have written it again meanwhile
    if (e.value === mine) e.value = saved.value;
    else if (saved.value !== mine) e.value = mergeBigValues(key, mine, saved.value, e.value, true);
    e.stored = saved.value;
    e.rev = saved.rev;
    e.at = saved.at;
    if (old) env.localStorage.removeItem(RELEASED_PREFIX + key);
    if (old && e.old === old) Object.assign(e, { old: undefined, place: old.raw, placed: false });
    // Previous visits' rescues for this key are already inside `saved.value`: drop them now so a failure on another key
    // (or a transient error during settle) cannot leave an old rescue behind to undo later changes.
    if (mode === 'indexeddb' && !e.old && e.rescues?.length) {
      for (const [item, text] of e.rescues.splice(0)) dropLocal(item, text);
    }
    lastSaveAt = now();
    // (`old`: a rescue took the old place meanwhile, and `taken` has to know)
    if (e.value === e.stored && !e.old) {
      dirty.delete(key);
      e.changedAt = undefined;
      if (rescued.delete(key)) {
        for (const prefix of [RESCUE_PREFIX, LOST_PREFIX]) env.localStorage.removeItem(`${prefix}${tab}:${key}`);
      }
    } else schedule(gapMs);
    channel?.postMessage({ key, rev: saved.rev });
    return saved;
  };

  /** What a rescue says before the text: `rev|time|length of the changes[,oldMark]|changes` */
  const rescueNote = (key: string): string => {
    const { rev, stored, value, sent, old, placed } = entryOf(key);
    const [was, is, onItsWay] = [stored, value, sent].map((text) => text && contentOf(key, text));
    const changes = kindOf(key) === 'docs' ? '' : JSON.stringify(changesIn(was, is, onItsWay));
    const oldMark = old && !placed ? `,${mark(old.raw)}` : '';
    return `${rev}|${now()}|${changes.length}${oldMark}|${changes}`;
  };
  const rescueItem = (key: string) => `${RESCUE_PREFIX}${tab}:${key}`;
  /** A rescue for which there is no more room: it is written over the old copy of its key, if nothing is lost with it. */
  const rescueInPlace = (key: string, note: string): boolean => {
    const e = entryOf(key);
    const value = e.value!;
    const before = env.localStorage.getItem(key);
    if (before !== (e.place ?? null) || (before === null && kindOf(key) !== 'logo')) return false;
    const leaveNote = () => putLocal(rescueItem(key), note + IN_PLACE + mark(value));
    if (e.placed && before === value) return leaveNote();
    // (Safari counts the old text too while it is replaced)
    env.localStorage.removeItem(key);
    if (!putLocal(key, value) || !leaveNote()) {
      env.localStorage.removeItem(key);
      if (before !== null) putLocal(key, before);
      return false;
    }
    Object.assign(e, { place: value, placed: true, old: { ...e.old, raw: value, value } });
    return true;
  };
  /**
   * Leaves in localStorage what is still on its way to IndexedDB (that write is immediate, so it survives the page
   * closing). The next start puts it in its place. False: there is no room for it. `closing`: there may be no other
   * chance, so the old copies of other keys make room too.
   */
  const rescue = (key: string, closing = true): boolean => {
    const e = entryOf(key);
    if (e.value === null) return false;
    const note = rescueNote(key);
    const leave = () => (e.placed && rescueInPlace(key, note)) || putLocal(rescueItem(key), note + e.value);
    const leaveInPlace = () => !e.placed && rescueInPlace(key, note);
    // An earlier visit's rescue for this same key is already inside `e.value`: temporarily clear it if needed so the
    // newer rescue has room, restoring it untouched if the newer rescue still does not fit.
    const tryReplacingOldRescues = (): boolean => {
      if (!e.rescues?.length) return false;
      const removed: [string, string][] = [];
      for (const [item, text] of e.rescues) {
        if (env.localStorage.getItem(item) === text) {
          env.localStorage.removeItem(item);
          removed.push([item, text]);
        }
      }
      if (removed.length === 0) return false;
      if (leave() || leaveInPlace()) {
        e.rescues = [];
        return true;
      }
      for (const [item, text] of removed) putLocal(item, text);
      return false;
    };
    // (the documentaries are only a copy: nothing makes room for them)
    const isDocs = kindOf(key) === 'docs';
    let left =
      leave() || (!isDocs && ((trimDocsList() && leave()) || leaveInPlace() || tryReplacingOldRescues()));
    while (!left && !isDocs && closing && dropOldCopyOfOther(key)) {
      left = leave() || leaveInPlace() || tryReplacingOldRescues();
    }
    rescued.set(key, e.value);
    if (!left) {
      // (the save that is under way may be of an older value: that one does not count)
      const underWay = e.sent !== undefined && e.sent !== e.value;
      if (!isDocs) putLocal(`${LOST_PREFIX}${tab}:${key}`, String(e.rev + (underWay ? 1 : 0)));
      return false;
    }
    env.localStorage.removeItem(`${LOST_PREFIX}${tab}:${key}`);
    // Otherwise the next start would find both, and could not tell that this one came after the other
    for (const [item, text] of e.rescues?.splice(0) || []) dropLocal(item, text);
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
  // IndexedDB can take minutes to answer, or to fail, and a tab can die without a word (the iPhone closes it, Chrome runs
  // out of memory): what waits for it is left in localStorage meanwhile
  let flushes = 0;
  let late: ReturnType<typeof setInterval> | undefined;
  const leaveLateSaves = () => {
    for (const key of pending()) {
      if (kindOf(key) !== 'docs' && rescued.get(key) !== entryOf(key).value) rescue(key, false);
    }
  };
  /** Stores everything pending. True: nothing is left. */
  const flush = (): Promise<boolean> => {
    if (flushes++ === 0) late = setInterval(leaveLateSaves, lateMs);
    return enqueue(async () => {
      saving = true;
      try {
        for (const key of pending()) await save(key).catch((err) => saveFailed(key, err));
      } finally {
        saving = false;
      }
      if (dirty.size > 0) schedule(failedRetryMs);
      return dirty.size === 0;
    }).finally(() => {
      if (--flushes === 0) clearInterval(late);
    });
  };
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
    due?: boolean;
    rescues: [item: string, text: string][];
  }
  /** Brings IndexedDB into memory and merges into it whatever localStorage has. Nothing is written. */
  const read = async (): Promise<Map<string, Found>> => {
    const old = localKeys((key) => kindOf(key) !== null);
    // (nothing is touched until it has all been read: a try that was given up can still answer later)
    const [infoKeys, infos, values, takens] = await transact([VALUES, INFO, TAKEN], 'readonly', (store) =>
      Promise.all([
        ask(store(INFO).getAllKeys()),
        ask<Info[]>(store(INFO).getAll()),
        ask(store(VALUES).getAllKeys()).then((keys) =>
          Promise.all(keys.map((key) => Promise.all([String(key), askOrNull<string>(store(VALUES).get(key))])))
        ),
        Promise.all(old.map((key) => askOrNull<Taken | undefined>(store(TAKEN).get(key)))),
      ])
    );
    infoKeys.forEach((key, i) => Object.assign(entryOf(String(key)), infos[i]));
    /** Null: there is one and it cannot be read, or it went with the whole database */
    const taken = new Map(old.map((key, i) => [key, deleted ? null : takens[i]] as const));

    const found = new Map<string, Found>();
    const foundOf = (key: string): Found => {
      if (!found.has(key)) found.set(key, { rescues: [] });
      return found.get(key)!;
    };
    for (const [key, value] of values) {
      Object.assign(entryOf(key), { value, stored: value });
      if (value !== null) continue;
      // It is gone: what localStorage has of it, or nothing, takes its place
      dirty.add(key);
      foundOf(key);
      if (kindOf(key) !== 'docs') tellDeleted();
    }
    // In the order they were made (localStorage gives its keys in any order)
    const absorbedOld = new Map<string, Set<string>>();
    const rescues = localKeys((key) => key.startsWith(RESCUE_PREFIX))
      .map((item) => {
        const text = env.localStorage.getItem(item) || '';
        const [, rev, at, length, oldMark = '', rest = ''] = text.match(/^(\d+)\|(\d+)\|(\d+)(?:,([^|]*))?\|([\s\S]*)$/) || [];
        const key = keyIn(item, RESCUE_PREFIX);
        const left = rest.slice(Number(length));
        const placed = left.startsWith(IN_PLACE);
        const value = placed ? env.localStorage.getItem(key) : left || null;
        // (not if the older version went on from it: what that one changed is not in the note)
        const changes = !placed || left === IN_PLACE + mark(value) ? parse(rest.slice(0, Number(length))) : null;
        return { item, text, key, rev: Number(rev), at: Number(at), oldMark, placed, value, changes };
      })
      .filter(({ key, value }) => value !== null && kindOf(key))
      .sort((a, b) => a.at - b.at);
    for (const { item, text, key, rev, at, oldMark, placed, value, changes } of rescues) {
      const e = entryOf(key);
      if (placed) e.placed = true;
      if (oldMark) {
        if (!absorbedOld.has(key)) absorbedOld.set(key, new Set());
        absorbedOld.get(key)!.add(oldMark);
      }
      // Something else was stored since
      if (rev !== e.rev) {
        const base = changes && baseFrom(changes, contentOf(key, e.value), contentOf(key, value));
        const baseText = isMap(base) ? JSON.stringify(base) : base;
        e.value = mergeBigValues(key, baseText, e.value, value, at > e.at);
      }
      // It is simply the next save...
      else if (e.value === e.stored) e.value = value;
      // ...or the next save of another tab that was open at the same time: both come from what is stored
      else e.value = mergeBigValues(key, e.stored, e.value, value, true);
      if (e.value !== e.stored) dirty.add(key);
      foundOf(key).rescues.push([item, text]);
      e.rescues = foundOf(key).rescues;
    }
    /**
     * The clip sounds that a page left after it found nothing saved. Either the user changed them there (which changes the
     * date of the montage too), or they came with the montage of the Mac, and that one can be older than what is stored.
     */
    const soundsAreNewer = (key: string): boolean => {
      const overlays = key.replace(AUDIO_PREFIX, OVERLAYS_PREFIX);
      const [there, here] = [env.localStorage.getItem(overlays), entries.get(overlays)?.stored ?? null];
      const [foundAt, storedAt] = [there, here].map((text) => Number(parse(text)?.montageAt) || 0);
      return kindOf(key) === 'audio' && (foundAt === 0 || foundAt >= storedAt);
    };
    const localWriteAt = Number(env.localStorage.getItem(LOCAL_WRITE_AT_KEY)) || 0;
    for (const key of old) {
      const raw = env.localStorage.getItem(key);
      if (raw === null) continue;
      const e = entryOf(key);
      const t = taken.get(key);
      if (t && t.raw === raw && e.value !== null) {
        Object.assign(e, { place: raw, placed: false });
        const isDue = kindOf(key) !== 'logo' && now() - t.at >= OLD_COPY_KEEP_MS;
        if (isDue) Object.assign(foundOf(key), { raw, due: true });
        continue;
      }
      const before = e.stored;
      if (e.placed) e.place = raw; // (a rescue, already in `value`)
      else if (absorbedOld.get(key)?.has(mark(raw))) {
        // A rescue already started from this exact old copy, so the rescue came after it
      } else if (e.value !== null && e.value !== raw) {
        // Written without IndexedDB after the last time. If there was no old copy by then, that page started from
        // nothing, and what it wrote on its own does not win over what is stored.
        const fromNothing = !t || env.localStorage.getItem(RELEASED_PREFIX + key) !== null;
        let newer: Prefer;
        if (kindOf(key) === 'overlays') {
          const [found, stored] = [parse(raw), parse(e.value)];
          newer = (Number(found?.updatedAt) || 0) >= (Number(stored?.updatedAt) || 0);
          if (newer && fromNothing && isMap(found)) newer = doneByUser(found);
        } else {
          // (no date in it: it was still as taken at `at`)
          newer = localWriteAt > e.at || (!e.oldChanged && (!fromNothing || soundsAreNewer(key)));
        }
        // (`taken` cannot be read: most likely this is still that text, so what is stored wins)
        e.value = mergeBigValues(key, fromNothing ? null : t.raw, e.value, raw, t !== null && newer);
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
    if (mode === 'indexeddb') {
      for (const [key, { rescues }] of found) {
        if (!dirty.has(key) && rescues.length > 0) {
          for (const [item, text] of rescues.splice(0)) dropLocal(item, text);
          const e = entries.get(key);
          if (e) e.rescues = [];
        }
      }
    }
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
    const hasDue = Array.from(found.values()).some((f) => f.due);
    const promised =
      hasDue &&
      Boolean(await withLimit(Promise.resolve(env.persist?.()), Math.min(txLimitMs, 2000), 'persist').catch(() => false));
    for (const [key, { raw, due, rescues }] of found) {
      if (stop()) return;
      letGo.push(...rescues);
      if (due && raw !== undefined && promised) letGoOldCopy(key, raw);
    }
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
      if (deleted || env.localStorage.getItem(DELETED_KEY)) lost.push([DELETED_KEY, '']);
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
    /**
     * `lastTime`: the change was lost when a page closed, before this one. `deleted`: it was not one change, the browser
     * deleted or damaged what was stored, and what the page shows may be old.
     */
    onSaveFailed: (tell: Tell) => {
      failureListeners.add(tell);
      for (const [item, key] of lost.splice(0)) {
        env.localStorage.removeItem(item);
        tell(key, true, item === DELETED_KEY);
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
      clearInterval(late);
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
