/**
 * The stale-echo filter log (P2.1 design §5): one JSONL line per checked write that has at least one decision, in
 * <storeDir>/filter-log/YYYY-MM-DD.jsonl (UTC day). Values never go in it, only their hashes. Bounded: at most
 * MAX_PATHS decisions per line (the rest only counted) and DAY_CAP_BYTES per day, so a fill-only upload or a looping
 * writer cannot fill the disk or crowd out the day's evidence. The agent log (agent-YYYY-MM-DD.jsonl, P1.3) is kept
 * as it is, beside this one. Never throws.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathKey, pathLabel } from '../../src/sync/core/paths';
import type { EchoReason, EchoResult, EchoSender, FilterMode } from '../../src/sync/core/staleEcho';

export const FILTER_LOG_MAX_PATHS = 50;
export const FILTER_LOG_DAY_CAP_BYTES = 20 * 1024 * 1024;

export interface FilterLogSender {
  kind: EchoSender;
  actor?: string;
  deviceKey?: string;
  route?: string;
  commit?: string;
}

export interface FilterLogLine {
  v: 1;
  at: string;
  docId: string;
  curRev: number;
  mode: FilterMode;
  sender: FilterLogSender;
  k: number | null;
  kSource: EchoResult['kSource'];
  fillOnly: boolean;
  aboveCurrent: boolean;
  checked: number;
  counts: Partial<Record<EchoReason, number>>;
  decisions: Array<{
    path: string;
    reason: EchoReason;
    matchedRev?: number;
    matchedOriginKey?: string;
    valueHash: string;
    note?: string;
    /** P2.3: the value was dropped (its flag in enforce) */
    enforced?: true;
  }>;
  /** decisions past MAX_PATHS (counted above, not listed) */
  more?: number;
  /**
   * P2.1 L2, unstamped GitHub copies only: the same check with K = the rev at the copy's updatedAt (§10 item 6), so
   * the gap between the two bases is measured. Counted, never listed.
   */
  alt?: { k: number; kSource: string; counts: Partial<Record<EchoReason, number>> };
  /** conflict-store entries written for this line (would-drops with their values, P2.1 L2) */
  kept?: number;
  ms: number;
}

export function filterLogLine(args: {
  at: number;
  docId: string;
  curRev: number;
  mode: FilterMode;
  sender: FilterLogSender;
  result: EchoResult;
  ms: number;
  alt?: FilterLogLine['alt'];
  kept?: number;
  /** P2.3: pathKeys of the decisions enforced */
  enforced?: ReadonlySet<string>;
}): FilterLogLine {
  const { result } = args;
  const counts: Partial<Record<EchoReason, number>> = {};
  for (const d of result.decisions) counts[d.reason] = (counts[d.reason] || 0) + 1;
  const listed = result.decisions.slice(0, FILTER_LOG_MAX_PATHS).map((d) => ({
    path: pathLabel(d.path),
    reason: d.reason,
    ...(d.matchedRev !== undefined ? { matchedRev: d.matchedRev } : {}),
    ...(d.matchedOriginKey !== undefined ? { matchedOriginKey: d.matchedOriginKey } : {}),
    valueHash: d.valueHash,
    ...(d.note ? { note: d.note } : {}),
    ...(args.enforced?.has(pathKey(d.path)) ? { enforced: true as const } : {}),
  }));
  const more = result.decisions.length - listed.length;
  return {
    v: 1,
    at: new Date(args.at).toISOString(),
    docId: args.docId,
    curRev: args.curRev,
    mode: args.mode,
    sender: args.sender,
    k: result.k,
    kSource: result.kSource,
    fillOnly: result.fillOnly,
    aboveCurrent: result.aboveCurrent,
    checked: result.checked,
    counts,
    decisions: listed,
    ...(more > 0 ? { more } : {}),
    ...(args.alt ? { alt: args.alt } : {}),
    ...(args.kept ? { kept: args.kept } : {}),
    ms: Math.round(args.ms * 10) / 10,
  };
}

/** Counts by reason of a result (the `alt` form). */
export function reasonCounts(result: Pick<EchoResult, 'decisions'>): Partial<Record<EchoReason, number>> {
  const counts: Partial<Record<EchoReason, number>> = {};
  for (const d of result.decisions) counts[d.reason] = (counts[d.reason] || 0) + 1;
  return counts;
}

/** Appends one line; false when it was not written (day cap reached, or an I/O error). */
export function appendFilterLog(storeDir: string, line: FilterLogLine): boolean {
  try {
    const dir = path.join(storeDir, 'filter-log');
    const file = path.join(dir, `${line.at.slice(0, 10)}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(file).size > FILTER_LOG_DAY_CAP_BYTES) return false;
    } catch {}
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------------------------------------------------------
// GitHub heads (P2.1 L2): one line per foreign head merged (a head whose data blob the Mac did not push), so P2.3
// step 2 can see how many unstamped Pages pushes still arrive. The Mac's own heads are only counted in memory.
// -------------------------------------------------------------------------------------------------------------------

export interface GithubHeadLine {
  v: 1;
  at: string;
  commit: string;
  blob: string;
  actor: string;
  /** docs in the remote list */
  docs: number;
  /** docs carrying a parseable copy stamp `_k` */
  stamped: number;
  unstamped: number;
  /** ids the remote list still carries although they are deleted here (a doc-level stale echo) */
  tombstoned?: string[];
}

export function appendGithubHeadLog(storeDir: string, line: GithubHeadLine): boolean {
  try {
    const dir = path.join(storeDir, 'filter-log');
    const file = path.join(dir, `github-${line.at.slice(0, 10)}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(file).size > FILTER_LOG_DAY_CAP_BYTES) return false;
    } catch {}
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------------------------------------------------------
// day summaries for /api/docs/diagnostics (bounded reads: at most SUMMARY_MAX_BYTES from the end of each file)
// -------------------------------------------------------------------------------------------------------------------

const SUMMARY_MAX_BYTES = 8 * 1024 * 1024;

function readTail(file: string, maxBytes: number): { text: string; cut: boolean } | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1);
    return { text, cut: len < size };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function lastDays(days: number, nowMs: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) out.push(new Date(nowMs - i * 24 * 3600 * 1000).toISOString().slice(0, 10));
  return out;
}

export interface FilterDaySummary {
  day: string;
  lines: number;
  bySender: Record<string, number>;
  byReason: Record<string, number>;
  /** would-drops (DROP reasons) by sender kind */
  dropsBySender: Record<string, number>;
  /** rev-less agent writes with decisions, per actor */
  revLessAgents: Record<string, number>;
  maxMs: number;
  cut?: true;
}

const DROP = new Set([
  'server-owned',
  'lossy',
  'fill-only',
  'raw-echo',
  'membership-reinsert',
  'membership-drop',
  'removed-edited-here',
  'normalized-echo',
  'command-echo',
  'own-superseded',
]);

export function summarizeFilterLogs(storeDir: string, days: number, nowMs: number): FilterDaySummary[] {
  const dir = path.join(storeDir, 'filter-log');
  return lastDays(days, nowMs).map((day) => {
    const sum: FilterDaySummary = { day, lines: 0, bySender: {}, byReason: {}, dropsBySender: {}, revLessAgents: {}, maxMs: 0 };
    const got = readTail(path.join(dir, `${day}.jsonl`), SUMMARY_MAX_BYTES);
    if (!got) return sum;
    if (got.cut) sum.cut = true;
    for (const row of got.text.split('\n')) {
      if (!row.trim()) continue;
      let l: FilterLogLine;
      try {
        l = JSON.parse(row);
      } catch {
        continue;
      }
      sum.lines++;
      const kind = String(l.sender?.kind || '?');
      sum.bySender[kind] = (sum.bySender[kind] || 0) + 1;
      for (const [reason, n] of Object.entries(l.counts || {})) {
        sum.byReason[reason] = (sum.byReason[reason] || 0) + (n || 0);
        if (DROP.has(reason)) sum.dropsBySender[kind] = (sum.dropsBySender[kind] || 0) + (n || 0);
      }
      if (kind === 'agent' && (l.kSource === 'first-boot' || l.kSource === 'updatedAt' || l.kSource === 'updatedAt-time')) {
        const actor = String(l.sender?.actor || 'agent');
        sum.revLessAgents[actor] = (sum.revLessAgents[actor] || 0) + 1;
      }
      if (typeof l.ms === 'number' && l.ms > sum.maxMs) sum.maxMs = l.ms;
    }
    return sum;
  });
}

export interface GithubDaySummary {
  day: string;
  foreign: number;
  stamped: number;
  unstamped: number;
  /** foreign heads none of whose docs carry a stamp (the P2.3 step 2 count) */
  unstampedHeads: number;
  tombstoned: number;
  last?: string;
}

export function summarizeGithubHeads(storeDir: string, days: number, nowMs: number): GithubDaySummary[] {
  const dir = path.join(storeDir, 'filter-log');
  return lastDays(days, nowMs).map((day) => {
    const sum: GithubDaySummary = { day, foreign: 0, stamped: 0, unstamped: 0, unstampedHeads: 0, tombstoned: 0 };
    const got = readTail(path.join(dir, `github-${day}.jsonl`), SUMMARY_MAX_BYTES);
    if (!got) return sum;
    for (const row of got.text.split('\n')) {
      if (!row.trim()) continue;
      let l: GithubHeadLine;
      try {
        l = JSON.parse(row);
      } catch {
        continue;
      }
      sum.foreign++;
      sum.stamped += Number(l.stamped) || 0;
      sum.unstamped += Number(l.unstamped) || 0;
      if (!(Number(l.stamped) > 0)) sum.unstampedHeads++;
      sum.tombstoned += Array.isArray(l.tombstoned) ? l.tombstoned.length : 0;
      if (!sum.last || l.at > sum.last) sum.last = l.at;
    }
    return sum;
  });
}
