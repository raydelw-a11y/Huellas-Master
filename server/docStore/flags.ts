/**
 * The `sync.*` flags of data/config.json (sync plan §7 flags, §12; P1.3).
 *
 * - `docStore` ('off' | 'compare' | 'on') is read once at boot. Once the store has been on (`doc-store/meta.json`
 *   exists), a config.json that cannot be read must never turn the store off silently: the server rewrites
 *   config.json in place, so a boot can catch it half-written. Then the mode stays 'on' and the owner is alerted.
 * - `storeWrites` ('on' | 'paused') is read on every write (cached by the file's mtime and size), so pausing the
 *   store needs no restart. A file caught mid-write keeps the last good flags.
 * - `githubPush` (boolean, boot only) lets a copy of the server run without touching GitHub.
 * Nothing here ever prints the file: it also holds API keys.
 */
import fs from 'node:fs';
import type { DocStoreMode } from './wiring';

export type StoreWritesFlag = 'on' | 'paused';

export interface SyncFlags {
  docStore: DocStoreMode;
  storeWrites: StoreWritesFlag;
  /** undefined = not set (today's behaviour). */
  githubPush?: boolean;
  /** true when the file names docStore explicitly as 'off', 'compare' or 'on' (absent means "not said"). */
  explicitDocStore?: boolean;
  /** P2.1 stale-echo flags, only when the file sets them (absent = 'log', see echoMode). */
  staleEcho?: EchoFlagMode;
  staleEchoPages?: EchoFlagMode;
  serverOwned?: EchoFlagMode;
  autoVsUser?: EchoFlagMode;
  /** P3: a non-browser PUT without `_patchKeys` or without `rev` (log: counted; enforce: 428 use-docs-cli) */
  agentFullPut?: EchoFlagMode;
  /** P4: GitHub sync mode (absent = 'legacy'). */
  githubMode?: GithubMode;
  /** P5/P6: client ops mode (absent = 'shadow'; 'on' enables P6.2 client POST /api/docs/:id/tx). */
  clientOps?: ClientOpsMode;
  /**
   * Seconds between two automatic pushes to GitHub while a production runs (absent = 300; 60 = as with no
   * production). Read on every push, so it needs no restart (server/githubPushGap.ts).
   */
  pushGapProductionSec?: number;
}

export type ClientOpsMode = 'off' | 'shadow' | 'on';
export type GithubMode = 'legacy' | 'shadow' | 'canonical';
export type EchoFlagMode = 'off' | 'log' | 'enforce';
export type EchoFlagName = 'staleEcho' | 'staleEchoPages' | 'serverOwned' | 'autoVsUser' | 'agentFullPut';
const ECHO_FLAG_NAMES: EchoFlagName[] = ['staleEcho', 'staleEchoPages', 'serverOwned', 'autoVsUser', 'agentFullPut'];

/**
 * The mode a P2.1 flag runs in: absent means 'log' (the landing value, no config edit needed). 'enforce' drops the
 * values the filter judges stale (P2.3, design/p2.3-design.md); it is set by hand, never by default.
 */
export function echoMode(flags: SyncFlags | null | undefined, name: EchoFlagName): EchoFlagMode {
  const v = flags?.[name];
  return v === 'off' || v === 'enforce' ? v : 'log';
}

export function githubModeOf(flags: SyncFlags | null | undefined): GithubMode {
  const v = flags?.githubMode;
  return v === 'shadow' || v === 'canonical' ? v : 'legacy';
}

export function clientOpsModeOf(flags: SyncFlags | null | undefined): ClientOpsMode {
  if (flags?.clientOps === 'off') return 'off';
  if (flags?.clientOps === 'on') return 'on';
  return 'shadow';
}

const DEFAULT_FLAGS: SyncFlags = { docStore: 'off', storeWrites: 'on' };

function sleepSync(ms: number) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function flagsFrom(cfg: any): SyncFlags {
  const sync = cfg && typeof cfg === 'object' ? cfg.sync : undefined;
  const m = sync?.docStore;
  const docStore: DocStoreMode = m === 'compare' || m === 'on' ? m : 'off';
  const storeWrites: StoreWritesFlag = sync?.storeWrites === 'paused' ? 'paused' : 'on';
  const out: SyncFlags = { docStore, storeWrites };
  if (typeof sync?.githubPush === 'boolean') out.githubPush = sync.githubPush;
  const gm = sync?.githubMode;
  if (gm === 'legacy' || gm === 'shadow' || gm === 'canonical') out.githubMode = gm;
  const co = sync?.clientOps;
  if (co === 'off' || co === 'shadow' || co === 'on') out.clientOps = co;
  // a number, or a number written as text ("60"): anything else is "not set"
  const pgRaw = sync?.pushGapProductionSec;
  const pg = typeof pgRaw === 'number' ? pgRaw : typeof pgRaw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(pgRaw) ? Number(pgRaw) : NaN;
  if (Number.isFinite(pg)) out.pushGapProductionSec = pg;
  for (const name of ECHO_FLAG_NAMES) {
    const v = sync?.[name];
    if (v === 'off' || v === 'log' || v === 'enforce') out[name] = v;
  }
  if (m === 'off' || m === 'compare' || m === 'on') out.explicitDocStore = true;
  return out;
}

type ParseResult = { ok: true; flags: SyncFlags } | { ok: false; missing: boolean; error: string };

function parseConfig(configFile: string): ParseResult {
  let text: string;
  try {
    text = fs.readFileSync(configFile, 'utf8');
  } catch (err: any) {
    return { ok: false, missing: err?.code === 'ENOENT', error: String(err?.code || err?.message || err) };
  }
  try {
    return { ok: true, flags: flagsFrom(JSON.parse(text)) };
  } catch (err: any) {
    // Only the position: V8's message quotes the text around the error, and this file holds API keys.
    const pos = /position (\d+)/.exec(String(err?.message || ''));
    return { ok: false, missing: false, error: pos ? `JSON no válido (posición ${pos[1]})` : 'JSON no válido' };
  }
}

export interface BootModeResult {
  mode: DocStoreMode;
  flags: SyncFlags;
  /** Set when the file could not be read and the mode was decided without it (alert the owner). */
  unreadable?: string;
}

/**
 * The boot-time mode. A missing file in a checkout whose store was never on is today's default ('off', e.g. every
 * worktree). A file that cannot be read (missing, half-written, invalid) once the store has been on keeps 'on'.
 */
export function readBootMode(
  configFile: string,
  storeEverOn: boolean,
  opts: { retries?: number; delayMs?: number } = {}
): BootModeResult {
  const retries = opts.retries ?? 3;
  const delayMs = opts.delayMs ?? 50;
  let last: ParseResult = parseConfig(configFile);
  for (let i = 0; i < retries && last.ok === false && !last.missing; i++) {
    sleepSync(delayMs);
    last = parseConfig(configFile);
  }
  if (last.ok === true) {
    // Once the store has been on, only an explicit 'off' or 'compare' leaves 'on': a config.json that lost the key
    // (a writer that rewrote the file from scratch, a copied default config) must not turn the store off silently.
    if (storeEverOn && !last.flags.explicitDocStore) {
      return { mode: 'on', flags: { ...last.flags, docStore: 'on' }, unreadable: 'data/config.json no tiene sync.docStore' };
    }
    return { mode: last.flags.docStore, flags: last.flags };
  }
  if (!storeEverOn) {
    return last.missing
      ? { mode: 'off', flags: { ...DEFAULT_FLAGS } }
      : { mode: 'off', flags: { ...DEFAULT_FLAGS }, unreadable: last.error };
  }
  return {
    mode: 'on',
    flags: { ...DEFAULT_FLAGS, docStore: 'on' },
    unreadable: last.missing ? 'no existe data/config.json' : last.error,
  };
}

/** Per-request reader of the flags, cached by the file's mtime and size; keeps the last good flags on a bad read. */
export class SyncFlagsReader {
  private stamp = '';
  private badStamp = '';
  private flags: SyncFlags;
  private errorCount = 0;
  private lastErrorText = '';

  constructor(private readonly configFile: string, initial?: SyncFlags) {
    this.flags = initial ? { ...initial } : { ...DEFAULT_FLAGS };
  }

  read(): SyncFlags {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.configFile);
    } catch {
      // A missing file keeps the last good flags (the server may be rewriting it).
      return this.flags;
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (stamp === this.stamp || stamp === this.badStamp) return this.flags;
    const res = parseConfig(this.configFile);
    if (res.ok === true) {
      this.flags = res.flags;
      this.stamp = stamp;
      this.badStamp = '';
    } else {
      this.errorCount += 1;
      this.lastErrorText = res.error;
      this.badStamp = stamp;
    }
    return this.flags;
  }

  get errors(): number {
    return this.errorCount;
  }
  get lastError(): string {
    return this.lastErrorText;
  }
}
