// A small IndexedDB and a small localStorage for the tests of src/utils/bigStore.ts. A `Disk` is what one browser has
// for one address; each `Page` is a tab on it. A page can be closed at any step: from then on nothing it does reaches
// the disk and no answer reaches it, and a transaction that was not finished is lost whole, like in the browser.

export const quotaError = () => Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export class Disk {
  /** IndexedDB: store name -> key -> value (null: the database was never made) */
  stores: Map<string, Map<string, any>> | null = null;
  local = new Map<string, string>();
  /** Characters localStorage takes (keys and values) */
  localLimit = Infinity;
  opens: 'yes' | 'fails' | 'never answers' = 'yes';
  /** How long the next opens take, in order */
  openTakesMs: number[] = [];
  /** How long each request of a transaction takes */
  requestTakesMs = 0;
  /** Called before a transaction is stored: an error here makes it fail */
  refuse: (writes: Map<string, Map<string, any>>) => Error | null = () => null;
  /** What a read gives back (a broken disk) */
  onRead: (store: string, key: string, value: any) => any = (_s, _k, value) => value;
  /** `store/key` of what cannot be read any more (Chrome lost its file). It is fine again once it is written. */
  damaged = new Set<string>();
  /** Transactions run one after another */
  turn: Promise<void> = Promise.resolve();

  value = (key: string) => this.stores?.get('values')?.get(key);
  kept = () => Array.from(this.stores?.get('kept')?.entries() || []);
}

export class Page {
  steps = 0;
  dead = false;
  /** While it is not over, the transactions this page begins wait before they get in line */
  paused: Promise<void> | null = null;
  private hideRuns: (() => void)[] = [];
  private connections: any[] = [];
  constructor(
    public disk: Disk,
    /** The page closes when it is about to do this step (0: the first) */
    public closesAt = Infinity
  ) {}

  /** One thing that touches the disk. False: the page was closed before it. */
  step(): boolean {
    if (this.steps++ >= this.closesAt) this.dead = true;
    return !this.dead;
  }
  hide = () => this.hideRuns.forEach((run) => run());
  onHide = (run: () => void) => void this.hideRuns.push(run);
  /** The browser closes the connections on its own, like Safari does */
  loseConnections = (tell: boolean) => {
    for (const c of this.connections.splice(0)) {
      c.closed = true;
      if (tell) c.onclose?.();
    }
  };

  localStorage: any = ((page: Page) => ({
    getItem: (k: string) => page.disk.local.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (!page.step()) return;
      const { local, localLimit } = page.disk;
      let used = k.length + String(v).length;
      for (const [key, value] of local) if (key !== k) used += key.length + value.length;
      if (used > localLimit) throw quotaError();
      local.set(k, String(v));
    },
    removeItem: (k: string) => {
      if (page.step()) page.disk.local.delete(k);
    },
    key: (i: number) => Array.from(page.disk.local.keys())[i] ?? null,
    get length() {
      return page.disk.local.size;
    },
  }))(this);

  indexedDB: any = {
    open: () => {
      const req: any = {};
      const { disk } = this;
      void (async () => {
        const takes = disk.openTakesMs.shift();
        await (takes ? new Promise((resolve) => setTimeout(resolve, takes)) : tick());
        if (disk.opens === 'never answers' || !this.step()) return;
        if (disk.opens === 'fails') {
          req.error = new Error('the database does not open');
          return req.onerror?.();
        }
        const db = this.connect();
        this.connections.push(db);
        req.result = db;
        if (!disk.stores) {
          disk.stores = new Map();
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      })();
      return req;
    },
  };

  private connect(): any {
    const { disk } = this;
    const db: any = {
      closed: false,
      objectStoreNames: { contains: (name: string) => disk.stores!.has(name) },
      createObjectStore: (name: string) => void disk.stores!.set(name, new Map()),
      close: () => void (db.closed = true),
      transaction: (_names: string[], access: string) => {
        if (db.closed) throw Object.assign(new Error('the connection is closed'), { name: 'InvalidStateError' });
        return this.begin(access);
      },
    };
    return db;
  }

  private begin(access: string): any {
    const { disk } = this;
    const tx: any = { error: null };
    const writes = new Map<string, Map<string, any>>(); // store -> key -> value (undefined: deleted)
    const asked: { run: () => any; req: any }[] = [];
    let over = false;
    const abort = (err: Error | null) => {
      over = true;
      tx.error = err;
      if (!this.dead) tx.onabort?.();
    };
    tx.abort = () => {
      if (!over) abort(null);
    };
    tx.objectStore = (name: string) => {
      const ask = (run: () => any) => {
        if (over) throw Object.assign(new Error('the transaction is over'), { name: 'TransactionInactiveError' });
        const req: any = {};
        asked.push({ run, req });
        return req;
      };
      const now = () => {
        const all = new Map(disk.stores!.get(name)!);
        for (const [k, v] of writes.get(name) || []) v === undefined ? all.delete(k) : all.set(k, v);
        return new Map(Array.from(all).sort(([a], [b]) => (a < b ? -1 : 1)));
      };
      const write = (key: string, value: any) => {
        if (access !== 'readwrite') throw new Error('read only');
        if (!writes.has(name)) writes.set(name, new Map());
        writes.get(name)!.set(key, value);
      };
      const read = (key: string, value: any) => {
        if (value !== undefined && disk.damaged.has(`${name}/${key}`)) {
          throw Object.assign(new Error('Data lost due to missing file'), { name: 'NotReadableError' });
        }
        return structuredClone(disk.onRead(name, key, value));
      };
      return {
        get: (key: string) => ask(() => read(key, now().get(key))),
        getAll: () => ask(() => Array.from(now()).map(([k, v]) => read(k, v))),
        getAllKeys: () => ask(() => Array.from(now().keys())),
        put: (value: any, key: string) => ask(() => write(key, structuredClone(value))),
        delete: (key: string) => ask(() => write(key, undefined)),
      };
    };
    const run = async (before: Promise<void>) => {
      await before;
      while (!over) {
        await (disk.requestTakesMs ? new Promise((resolve) => setTimeout(resolve, disk.requestTakesMs)) : tick());
        const next = asked.shift();
        if (!next) break;
        if (!this.step()) return;
        try {
          next.req.result = next.run();
        } catch (err: any) {
          // A request that fails takes its transaction with it, unless the page says no
          let goesOn = false;
          next.req.error = err;
          next.req.onerror?.({ preventDefault: () => (goesOn = true) });
          if (!goesOn) return abort(err);
          continue;
        }
        next.req.onsuccess?.();
      }
      if (over || !this.step()) return;
      const refused = writes.size > 0 ? disk.refuse(writes) : null;
      if (refused) return abort(refused);
      over = true;
      for (const [name, changes] of writes) {
        for (const [k, v] of changes) {
          disk.damaged.delete(`${name}/${k}`);
          v === undefined ? disk.stores!.get(name)!.delete(k) : disk.stores!.get(name)!.set(k, v);
        }
      }
      tx.oncomplete?.();
    };
    const getInLine = () => void (disk.turn = run(disk.turn));
    if (this.paused) void this.paused.then(getInLine);
    else getInLine();
    return tx;
  }
}
