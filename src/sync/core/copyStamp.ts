/**
 * The copy stamp `_k` (sync plan §2.10), reading side only (P2.1): what a body says about the lineage that made it and
 * which writes of other lineages it already knew. The writing side (nextStamp, stampDoc, stampAfterRemoteWin, the
 * overlay floor) lands with P2.2a, where the client calls it. No body carries `_k` before P2.2a, so today every sender
 * owns nothing. Pure: no I/O, no browser or server imports.
 */

export type StampFloor = number | 'store-start';

export interface CopyStamp {
  /** the lineage, "<tabId>.<n>" */
  lin: string;
  /** this copy's sequence number within its lineage */
  seq: number;
  /** ISO time; equals the doc's updatedAt when the stamp is trustworthy */
  at: string;
  /** other lineages this copy had merged, with the newest seq it knew of each (at most KNOWN_MAX) */
  known?: Record<string, number>;
  /** per top-level container (plus TOP for top-level scalars): the oldest rev it may hold values from */
  c?: Record<string, StampFloor>;
  /** containers whose last change was made by the user */
  u?: string[];
}

export const KNOWN_MAX = 8;
export const TOP = '@top';

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** A strict shape check: anything malformed is no stamp at all (never a throw). */
export function parseStamp(raw: unknown): CopyStamp | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.lin !== 'string' || !r.lin || !isFiniteNumber(r.seq) || typeof r.at !== 'string') return null;
  const out: CopyStamp = { lin: r.lin, seq: r.seq, at: r.at };
  if (r.known && typeof r.known === 'object' && !Array.isArray(r.known)) {
    const known: Record<string, number> = {};
    let n = 0;
    for (const [lin, seq] of Object.entries(r.known as Record<string, unknown>)) {
      if (n >= KNOWN_MAX) break;
      if (lin && isFiniteNumber(seq)) {
        known[lin] = seq;
        n++;
      }
    }
    out.known = known;
  }
  if (r.c && typeof r.c === 'object' && !Array.isArray(r.c)) {
    const c: Record<string, StampFloor> = {};
    for (const [key, floor] of Object.entries(r.c as Record<string, unknown>)) {
      if (floor === 'store-start' || isFiniteNumber(floor)) c[key] = floor;
    }
    out.c = c;
  }
  if (Array.isArray(r.u)) out.u = r.u.filter((x): x is string => typeof x === 'string');
  return out;
}

/** Only a stamp written together with the doc's updatedAt identifies its writer (an old bundle may carry it along). */
export function isTrustworthy(stamp: CopyStamp | null, docUpdatedAt: unknown): boolean {
  return !!stamp && typeof docUpdatedAt === 'string' && stamp.at === docUpdatedAt;
}

/** KN = known ∪ {lin: seq}. Knowledge counts even when the stamp is not trustworthy. */
export function knownLineages(stamp: CopyStamp | null): Map<string, number> {
  const kn = new Map<string, number>();
  if (!stamp) return kn;
  for (const [lin, seq] of Object.entries(stamp.known || {})) kn.set(lin, seq);
  const mine = kn.get(stamp.lin);
  if (mine === undefined || mine < stamp.seq) kn.set(stamp.lin, stamp.seq);
  return kn;
}

/** An entry is the sender's own when the sender knew its lineage up to at least the entry's seq. */
export function isOwnEntry(kn: Map<string, number>, origin: { lin?: string; lseq?: number }): boolean {
  if (!origin.lin || !isFiniteNumber(origin.lseq)) return false;
  const seen = kn.get(origin.lin);
  return seen !== undefined && seen >= origin.lseq;
}

/** Keff for one container: K lowered to the container's floor ('store-start' = the store's first boot rev). */
export function keffFor(k: number, stamp: CopyStamp | null, container: string, firstBootRev: number): number {
  const floor = stamp?.c?.[container];
  if (floor === undefined) return k;
  const f = floor === 'store-start' ? firstBootRev : floor;
  return Math.min(k, f);
}

// -------------------------------------------------------------------------------------------------------------------
// writing side (P2.2a): the client stamps every copy it writes; pure, shared with the server tests
// -------------------------------------------------------------------------------------------------------------------

/** The lower of two floors: 'store-start' is below every rev; undefined is no floor. */
export function minFloor(a: StampFloor | undefined, b: StampFloor | undefined): StampFloor | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a === 'store-start' || b === 'store-start') return 'store-start';
  return Math.min(a, b);
}

interface StampSource {
  _k?: unknown;
  updatedAt?: unknown;
  rev?: unknown;
}

function revOf(d: StampSource | null | undefined): number | undefined {
  const r = d?.rev;
  return isFiniteNumber(r) ? r : undefined;
}

/** Adds `lin: seq` to a known map, keeping the highest seq; the oldest entry goes past KNOWN_MAX (conservative). */
function addKnown(known: Record<string, number>, lin: string, seq: number): Record<string, number> {
  const out: Record<string, number> = { ...known };
  if (!(lin in out) || out[lin] < seq) {
    delete out[lin];
    out[lin] = seq;
  }
  const keys = Object.keys(out);
  while (keys.length > KNOWN_MAX) delete out[keys.shift() as string];
  return out;
}

export interface NextStampOptions {
  /** this tab's id; a lineage of this tab is `<tabId>.<n>` */
  tabId: string;
  /** a new lineage of this tab (`<tabId>.<n+1>`) */
  newLineage: () => string;
  /** a lineage this page instance created (default: any lineage named after tabId) */
  isOwnLineage?: (lin: string) => boolean;
  /** the updatedAt written together with the stamp */
  updatedAt: string;
  /** per container (and '@top'): the oldest source rev of the values this save carries; lowers c, never raises it */
  floors?: Record<string, StampFloor | undefined>;
  /** containers whose change is a user-labelled save (added to u) */
  userKeys?: string[];
  /** containers changed by an automatic save (removed from u) */
  autoKeys?: string[];
}

/**
 * The stamp a tab writes together with `updatedAt` (§2.10): the same lineage, one more edit, while the copy is still
 * this tab's own unedited-since copy (its stamp is this tab's and trustworthy); otherwise a new lineage that knows
 * the previous one. `c` only goes down while the copy lives.
 */
export function nextStamp(prev: StampSource | null | undefined, opts: NextStampOptions): CopyStamp {
  const ps = parseStamp(prev?._k);
  const mine = (lin: string) => (opts.isOwnLineage ? opts.isOwnLineage(lin) : lin.startsWith(`${opts.tabId}.`));
  const own = !!ps && mine(ps.lin) && isTrustworthy(ps, prev?.updatedAt);
  let known: Record<string, number> = { ...(ps?.known || {}) };
  let lin: string;
  let seq: number;
  if (own) {
    lin = ps!.lin;
    seq = ps!.seq + 1;
  } else {
    if (ps) known = addKnown(known, ps.lin, ps.seq);
    lin = opts.newLineage();
    seq = 1;
    delete known[lin];
  }
  const c: Record<string, StampFloor> = { ...(ps?.c || {}) };
  for (const [key, floor] of Object.entries(opts.floors || {})) {
    if (floor === undefined) continue;
    const base = c[key] ?? revOf(prev);
    const next = minFloor(base, floor);
    if (next !== undefined) c[key] = next;
  }
  const u = new Set(ps?.u || []);
  for (const k of opts.autoKeys || []) u.delete(k);
  for (const k of opts.userKeys || []) u.add(k);
  const out: CopyStamp = { lin, seq, at: opts.updatedAt };
  if (Object.keys(known).length) out.known = known;
  if (Object.keys(c).length) out.c = c;
  if (u.size) out.u = [...u];
  return out;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Top-level containers: objects and arrays (their floor is c[key]); other leaves share c['@top']. */
function isContainerValue(v: unknown): boolean {
  return !!v && typeof v === 'object';
}

/**
 * After a client merge (§2.10 «A merge the remote side wins», revision 3), for both directions: the merged copy keeps
 * the winner's provenance where it equals the winner; where a named rule imported the other copy's value, the floor
 * of that container (or '@top' for a top-level leaf) goes down to the other copy's rev, and the other copy's lineage
 * becomes known. Returns undefined when the merged copy is exactly a stampless winner.
 */
export function stampAfterMerge(
  winner: Record<string, unknown>,
  other: Record<string, unknown>,
  merged: Record<string, unknown>
): CopyStamp | undefined {
  const ws = parseStamp(winner?._k);
  const os = parseStamp(other?._k);
  const otherRev: StampFloor = revOf(other) ?? 'store-start';
  const c: Record<string, StampFloor> = { ...(ws?.c || {}) };
  let differs = false;
  for (const key of new Set([...Object.keys(merged || {}), ...Object.keys(winner || {})])) {
    if (key === 'rev' || key === 'updatedAt' || key === 'createdAt' || key === 'id' || key.startsWith('_')) continue;
    if (sameJson(merged[key], winner[key])) continue;
    differs = true;
    const slot = isContainerValue(merged[key]) || isContainerValue(winner[key]) ? key : TOP;
    const lowered = minFloor(c[slot] ?? revOf(winner), otherRev);
    if (lowered !== undefined) c[slot] = lowered;
  }
  if (!differs) return ws || undefined;
  let known: Record<string, number> = { ...(ws?.known || {}) };
  if (os) {
    for (const [l, s] of Object.entries(os.known || {})) known = addKnown(known, l, s);
    known = addKnown(known, os.lin, os.seq);
  }
  const trust = !!ws && isTrustworthy(ws, winner?.updatedAt) && merged?.updatedAt === winner?.updatedAt;
  const out: CopyStamp = {
    lin: ws?.lin || os?.lin || 'merge',
    seq: ws?.seq ?? os?.seq ?? 0,
    // a stamp whose `at` is not the copy's updatedAt is knowledge only, never identity
    at: trust ? ws!.at : '',
  };
  if (ws && out.lin in known && known[out.lin] <= out.seq) delete known[out.lin];
  if (Object.keys(known).length) out.known = known;
  if (Object.keys(c).length) out.c = c;
  if (ws?.u?.length) out.u = [...ws.u];
  return out;
}

/** The clip-review overlay changed clips of `doc` with entries saved at `rev`: its clips floor goes down (§2.10). */
export function lowerClipsFloor(doc: StampSource, rev: StampFloor): CopyStamp | undefined {
  const ps = parseStamp(doc?._k);
  const base: CopyStamp = ps ? { ...ps, c: { ...(ps.c || {}) } } : { lin: 'overlay', seq: 0, at: '' };
  const c = base.c || {};
  const next = minFloor(c.clips ?? revOf(doc), rev);
  if (next !== undefined) c.clips = next;
  base.c = c;
  return base;
}
