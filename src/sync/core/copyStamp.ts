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
