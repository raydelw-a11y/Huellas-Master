/**
 * How server.ts starts the document store (sync plan P1.2, §3.4, §3.10). Kept out of server.ts so the boot wrapper
 * can be tested on a mini Express app.
 *
 * - The mode is read once at boot from data/config.json `sync.docStore` ('off' | 'compare' | 'on'; default 'off').
 * - Store errors never keep the server from listening: the boot runs inside try/catch, and in compare mode any error
 *   only logs (the legacy path continues).
 * - `runBootstrap` turns a failure before listen into a process exit, so launchd restarts it.
 * - The owner lock is taken in the main checkout only; a refusal is loud (alert), never a silent read-only mode.
 */
import fs from 'node:fs';
import * as ownerModule from './owner';
import { acquireOwnerLock, releaseOwnerLock, type OwnerProbes } from './owner';
import { ShadowComparer } from './shadow';
import { STORE_VERSION } from './store';

export type DocStoreMode = 'off' | 'compare' | 'on';

export function readDocStoreMode(configFile: string): DocStoreMode {
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const m = cfg?.sync?.docStore;
    return m === 'compare' || m === 'on' ? m : 'off';
  } catch {
    return 'off';
  }
}

export interface CompareStart {
  shadow: ShadowComparer | null;
  mode: DocStoreMode;
  ownerLock: 'taken' | 'worktree' | 'refused' | 'not-needed';
  error?: string;
}

export function startCompareMode(opts: {
  mode: DocStoreMode;
  isMainCheckout: boolean;
  checkoutPath: string;
  storeDir: string;
  realTombstones: { has: (id: unknown) => boolean };
  readLegacyList: () => any[];
  legacyRevision: number;
  log?: (msg: string) => void;
  alert?: (msg: string) => void;
  probes?: OwnerProbes;
  makeShadow?: () => ShadowComparer;
  onExit?: (fn: () => void) => void;
}): CompareStart {
  const log = opts.log || ((m: string) => console.log(`[DocStore] ${m}`));
  if (opts.mode === 'off') return { shadow: null, mode: 'off', ownerLock: 'not-needed' };
  if (opts.mode === 'on') log('sync.docStore = "on" todavía no está instalado (llega en P1.3): se usa el modo comparación');
  const onExit = opts.onExit || ((fn: () => void) => process.on('exit', fn));
  let ownerLock: CompareStart['ownerLock'] = 'worktree';
  // Everything inside the try: a lock error (EACCES, ENOSPC, a busy mutex) only logs, the server keeps serving.
  try {
    if (opts.isMainCheckout) {
      const lock = acquireOwnerLock({
        storeDir: opts.storeDir,
        checkoutPath: opts.checkoutPath,
        isMain: true,
        storeVersion: STORE_VERSION,
        // P1.3 boots read OWNER.json before taking the lock: a file without codePhase means pre-P1.3 code (R21).
        codePhase: ownerModule.CODE_PHASE,
        probes: opts.probes,
        log,
      });
      if (lock.ok === false && lock.reason === 'busy') {
        // Another boot holds the lock's mutex right now: like any lock error, only logged; the server keeps serving.
        const msg = 'el candado del dueño está ocupado por otro arranque';
        log(`el modo comparación no pudo arrancar (el servidor sigue como siempre): ${msg}`);
        return { shadow: null, mode: 'compare', ownerLock, error: msg };
      }
      if (lock.ok === false) {
        const owner = 'owner' in lock ? lock.owner : undefined;
        const msg = `El almacén de documentales ya lo usa otro servidor de esta carpeta (pid ${owner?.pid}); el modo comparación no arranca`;
        log(msg);
        opts.alert?.(msg);
        return { shadow: null, mode: 'compare', ownerLock: 'refused', error: msg };
      }
      ownerLock = 'taken';
      onExit(() => releaseOwnerLock(opts.storeDir));
    }
    const shadow =
      opts.makeShadow?.() || new ShadowComparer({ storeDir: opts.storeDir, realTombstones: opts.realTombstones, log: (m) => log(`compare: ${m}`) });
    shadow.boot(opts.readLegacyList(), opts.legacyRevision);
    onExit(() => shadow.dispose());
    return { shadow, mode: 'compare', ownerLock };
  } catch (err) {
    const msg = String((err as any)?.message || err);
    log(`el modo comparación no pudo arrancar (el servidor sigue como siempre): ${msg}`);
    return { shadow: null, mode: 'compare', ownerLock, error: msg };
  }
}

/** bootstrap() with a catch that exits the process (launchd restarts it), instead of a live process that never listens. */
export function runBootstrap(fn: () => Promise<unknown>, exit: (code: number) => void = (c) => process.exit(c)): Promise<void> {
  return fn().then(
    () => undefined,
    (err) => {
      console.error('[Huellas Master Server] El arranque falló antes de escuchar; se sale para que launchd lo reinicie:', err);
      exit(1);
    }
  );
}
