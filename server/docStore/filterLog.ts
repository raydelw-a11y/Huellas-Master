/**
 * The stale-echo filter log (P2.1 design §5): one JSONL line per checked write that has at least one decision, in
 * <storeDir>/filter-log/YYYY-MM-DD.jsonl (UTC day). Values never go in it, only their hashes. Bounded: at most
 * MAX_PATHS decisions per line (the rest only counted) and DAY_CAP_BYTES per day, so a fill-only upload or a looping
 * writer cannot fill the disk or crowd out the day's evidence. The agent log (agent-YYYY-MM-DD.jsonl, P1.3) is kept
 * as it is, beside this one. Never throws.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathLabel } from '../../src/sync/core/paths';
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
  decisions: Array<{ path: string; reason: EchoReason; matchedRev?: number; matchedOriginKey?: string; valueHash: string }>;
  /** decisions past MAX_PATHS (counted above, not listed) */
  more?: number;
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
    ms: Math.round(args.ms * 10) / 10,
  };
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
