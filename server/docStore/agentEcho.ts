/**
 * Agent half of the stale-echo rule, in log mode (sync plan §2.10, R38, R102; P1.3 design §16).
 *
 * An agent (a sender without a browser User-Agent: a CLI, a script, another session) that PUTs a doc may carry values
 * it read long ago. Written back, they would set newer changes of other writers back. In log mode nothing is dropped:
 * each check is appended to doc-store/filter-log/agent-YYYY-MM-DD.jsonl, and the leaves that WOULD be dropped are
 * listed in the PUT reply (`_warning.staleEchoDropped`), so P2 can enforce the rule on measured numbers.
 *
 * K is the newest rev the agent saw: its body's rev when it is not above the current rev; otherwise every entry since
 * the store's first boot, raised to the commit that set the doc's updatedAt to the body's updatedAt when the leaf index
 * knows it. A leaf the agent changes is a would-drop when its new value equals the previous value (or an intermediate
 * burst value) of a change it never saw (rev > K). Only `rev` and the REMOTE_* status/ACK keys are server-owned here;
 * id, createdAt and updatedAt are ordinary leaves. Pure over the store's leaf index; no imports from server.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical';
import { diffLeaves, isPlainObject } from '../../src/sync/core/leaves';
import { isServerOwnedPromptKey, type Path } from '../../src/sync/core/paths';
import type { LeafIndex } from './index';
import type { Doc } from './store';

/** What the PUT handler records in the request context before it touches the body (J35). */
export interface PutInfo {
  docId: string;
  /** the body's `rev` as sent (the store's rev the agent read) */
  bodyRev?: number;
  /** the body's `updatedAt` as sent, before the handler stamps now */
  bodyUpdatedAt?: string;
  /** `_patchKeys`: the top-level keys a patch PUT changes (absent or empty: the whole doc) */
  patchKeys?: string[];
}

export interface AgentEchoInput {
  /** the stored doc (store.peek / getDoc) */
  current: Readonly<Doc>;
  /** the doc about to be committed, after the guards and the canonicalizers */
  incoming: Readonly<Doc>;
  currentRev: number;
  /** meta.firstBootSeq */
  firstBootSeq: number;
  put: PutInfo;
  /** the store's leaf index; must be ready */
  index: LeafIndex;
}

export interface AgentEchoResult {
  wouldDrop: Path[];
  k: number;
  kSource: 'bodyRev' | 'updatedAt' | 'first-boot';
}

export const AGENT_ECHO_HINT = 'estos valores parecen copias viejas de otra sesión; se guardaron igual (modo registro)';

/** The doc's data keys: never `rev` (server-owned) nor `_` request markers. */
function dataOf(doc: Readonly<Doc> | undefined | null): Doc {
  const out: Doc = {};
  if (!isPlainObject(doc)) return out;
  for (const k of Object.keys(doc)) {
    if (k === 'rev' || k.startsWith('_')) continue;
    out[k] = (doc as Doc)[k];
  }
  return out;
}

/** The newest rev the agent had seen (see the module comment). */
function seenRev(input: AgentEchoInput): { k: number; kSource: AgentEchoResult['kSource'] } {
  const { put } = input;
  if (typeof put.bodyRev === 'number' && Number.isFinite(put.bodyRev) && put.bodyRev <= input.currentRev) {
    return { k: put.bodyRev, kSource: 'bodyRev' };
  }
  let k = Number(input.firstBootSeq) || 0;
  let kSource: AgentEchoResult['kSource'] = 'first-boot';
  if (typeof put.bodyUpdatedAt === 'string' && put.bodyUpdatedAt) {
    const h = hashValue(put.bodyUpdatedAt);
    let best = -1;
    for (const e of input.index.entries(put.docId, ['updatedAt'])) if (e.nh === h && e.rev > best) best = e.rev;
    if (best >= 0) {
      k = best;
      kSource = 'updatedAt';
    }
  }
  return { k, kSource };
}

/** Pure: which leaves of an agent PUT would the stale-echo rule drop (nothing is dropped in log mode). */
export function checkAgentEcho(input: AgentEchoInput): AgentEchoResult {
  const { k, kSource } = seenRev(input);
  const patch = Array.isArray(input.put.patchKeys) ? input.put.patchKeys.filter((key) => typeof key === 'string' && key) : [];
  const only = patch.length ? new Set(patch) : null;
  const wouldDrop: Path[] = [];
  for (const op of diffLeaves(dataOf(input.current), dataOf(input.incoming))) {
    const top = op.p[0];
    if (typeof top !== 'string') continue;
    if (only && !only.has(top)) continue;
    if (top === 'promptConfig' && typeof op.p[1] === 'string' && isServerOwnedPromptKey(op.p[1])) continue;
    const h = hashValue(op.nv);
    const unseen = input.index.entriesAfter(input.put.docId, op.p, k);
    if (unseen.some((e) => e.ph === h || (e.mids || []).some((m) => m.ph === h || m.nh === h))) wouldDrop.push(op.p);
  }
  return { wouldDrop, k, kSource };
}

const AGENT_LOG_DAY_CAP_BYTES = 20 * 1024 * 1024;

/** One line per checked agent PUT in <storeDir>/filter-log/agent-YYYY-MM-DD.jsonl (UTC day). Never throws. */
export function appendAgentEchoLog(
  storeDir: string,
  entry: {
    at: number;
    docId: string;
    route: string;
    actor?: string;
    k: number;
    kSource: AgentEchoResult['kSource'];
    wouldDrop: string[];
  }
): void {
  try {
    const day = new Date(entry.at).toISOString().slice(0, 10);
    const dir = path.join(storeDir, 'filter-log');
    const file = path.join(dir, `agent-${day}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    // Bounded: a looping agent must not fill the disk.
    try {
      if (fs.statSync(file).size > AGENT_LOG_DAY_CAP_BYTES) return;
    } catch {}
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {}
}
