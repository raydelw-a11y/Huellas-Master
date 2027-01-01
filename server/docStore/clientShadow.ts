import fs from 'node:fs';
import path from 'node:path';
import { ABSENT_HASH, hashValue } from '../../src/sync/core/canonical';
import { getLeafValue } from '../../src/sync/core/leaves';
import { pathKey, type ClipSelector, type IdSelector, type LineSelector, type Path, type PathSegment } from '../../src/sync/core/paths';
import type { LeafIndexEntry } from './index';
import type { ClientOpsMode } from './flags';

export const SHADOW_MAX_BODY_BYTES = 256 * 1024;
export const SHADOW_DAY_CAP_BYTES = 20 * 1024 * 1024;
export const SHADOW_FLUSH_INTERVAL_MS = 60_000;
export const SHADOW_LIMITS = {
  reports: 50,
  groups: 20,
  ops: 200,
  stringLen: 200,
  frames: 8,
  pathLen: 6,
  diagArrays: 50,
} as const;

const AUTO_OVER_USER_WINDOW_MS = 24 * 3600 * 1000;
const AUTO_LOOP_WINDOW_MS = 10 * 60 * 1000;
const AUTO_LOOP_MAX_KEYS = 10_000;
const AUTO_LOOP_MAX_ENTRIES_PER_KEY = 64;
const MAX_SITES_PER_DAY = 2_000;
const MAX_FIELDS_PER_SITE = 50;
const OVERFLOW_KEY = '(otros)';

/** Count map increment safe against inherited keys (toString, __proto__…), with a cap on distinct keys. */
function incMap(map: Record<string, number>, key: string, maxKeys = MAX_FIELDS_PER_SITE): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  const has = Object.prototype.hasOwnProperty.call(map, key);
  const k = has || Object.keys(map).length < maxKeys ? key : OVERFLOW_KEY;
  map[k] = (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : 0) + 1;
}
const MAX_BUILDS_PER_SITE = 50;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type ShadowUa = 'chrome' | 'safari' | 'firefox' | 'other';

export interface ShadowProbe {
  spread: boolean;
  assign: boolean;
  rest: boolean;
  jsonDrops: boolean;
  cloneDrops: boolean;
}

export interface ShadowOp {
  op: string;
  path: Path;
  prevHash: string;
  valueHash: string;
  srcRev: number | null;
}

export interface ShadowGroup {
  src: string;
  nOps: number;
  truncated?: boolean;
  ops: ShadowOp[];
}

export interface ShadowDiag {
  carried: number;
  unknownPrev: number;
  untaggedArrays: string[];
  deepCopies: string[];
  massRemovalSuppressed: number;
}

export interface ShadowReport {
  t: number;
  docId: string;
  rev: number | null;
  kind: 'update';
  site: { label: string; hash: string; frames: string[] };
  src: string;
  eventTrusted: boolean;
  eventType?: string;
  drop?: 'stand-in' | 'cross-doc' | 'cross-doc-closure';
  closureLagRevs?: number;
  closureStaleMs?: number;
  /** the sender copy's stamp (lineage it continues); informative */
  stamp?: { lin: string; seq: number; known?: Record<string, number> };
  diag: ShadowDiag;
  groups: ShadowGroup[];
}

export interface ShadowPost {
  v: 1;
  build: string;
  tab: string;
  lin: string;
  ua: ShadowUa;
  mobile: boolean;
  dropped?: number;
  probe?: ShadowProbe;
  reports: ShadowReport[];
}

export interface SiteAggregate {
  key: string;
  label: string;
  hash: string;
  calls: number;
  groups: number;
  ops: number;
  drops: Record<string, number>;
  closureStaleMsMax: number;
  closureLagRevsMax: number;
  untaggedArrays: number;
  untaggedArrayFields: Record<string, number>;
  deepCopies: number;
  deepCopyFields: Record<string, number>;
  massRemovalSuppressed: number;
  unknownPrev: number;
  wouldConflict: number;
  alreadyEqual: number;
  /** ops whose stored value moved on only through the same tab's later writes (not counted in wouldConflict) */
  ownChain?: number;
  autoOverUser: number;
  autoLoop: number;
  userGroups: number;
  userGroupsUntrusted: number;
  firstFrames: string[];
  builds: string[];
  uas: string[];
}

export interface DayShadowSummary {
  v: 1;
  day: string;
  updatedAt: string;
  reports: number;
  unknownDocs: number;
  droppedFromClient: number;
  sites: Record<string, SiteAggregate>;
  probes: Partial<Record<ShadowUa, ShadowProbe>>;
}

export interface DiagnosticsShadowSummary {
  mode: ClientOpsMode;
  today: {
    day: string;
    reports: number;
    sites: number;
    wouldConflict: number;
    autoOverUser: number;
    autoLoop: number;
    userGroupsUntrusted: number;
    unknownDocs: number;
  };
}

export interface ClientShadowDocSource {
  getDoc(id: string): { rev: number; doc: Readonly<Record<string, unknown>> } | null;
  entries(docId: string, path: Path): ReadonlyArray<LeafIndexEntry>;
}

export interface ShadowFs {
  mkdirSync(p: string, opts?: { recursive?: boolean }): unknown;
  statSync(p: string): { size: number };
  appendFileSync(p: string, data: string, encoding?: BufferEncoding): void;
  readFileSync(p: string, encoding: BufferEncoding): string;
  writeFileSync(p: string, data: string, encoding?: BufferEncoding): void;
  renameSync(oldPath: string, newPath: string): void;
}

export interface DryRunOpResult {
  op: string;
  path: string;
  prevHash: string;
  valueHash: string;
  curHash: string | null;
  alreadyEqual: boolean;
  wouldConflict: boolean;
  /** the stored value moved on only through this same tab's later writes (§4.3 step 6: a chain, not a conflict) */
  ownChain: boolean;
  unknownPrev: boolean;
  autoOverUser: boolean;
  autoLoop: boolean;
}

export interface DryRunGroupResult {
  src: string;
  nOps: number;
  truncated?: boolean;
  ops: DryRunOpResult[];
}

export interface DryRunReportResult {
  unknownDoc: boolean;
  serverRev: number | null;
  opCount: number;
  alreadyEqual: number;
  wouldConflict: number;
  ownChain: number;
  unknownPrev: number;
  autoOverUser: number;
  autoLoop: number;
  userGroups: number;
  userGroupsUntrusted: number;
  groups: DryRunGroupResult[];
}

export interface ClientShadowStoreOpts {
  storeDir: string;
  getMode?: () => ClientOpsMode;
  docSource: ClientShadowDocSource;
  now?: () => number;
  fs?: ShadowFs;
  dayCapBytes?: number;
  flushIntervalMs?: number;
}

const DEFAULT_FS: ShadowFs = {
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  statSync: (p) => fs.statSync(p),
  appendFileSync: (p, data, enc) => fs.appendFileSync(p, data, enc ?? 'utf8'),
  readFileSync: (p, enc) => fs.readFileSync(p, enc),
  writeFileSync: (p, data, enc) => fs.writeFileSync(p, data, enc ?? 'utf8'),
  renameSync: (a, b) => fs.renameSync(a, b),
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonNegNum(v: unknown): v is number {
  return isFiniteNum(v) && v >= 0;
}

function isBoundedStr(v: unknown, maxLen: number = SHADOW_LIMITS.stringLen): v is string {
  return typeof v === 'string' && v.length <= maxLen;
}

function isShadowUa(v: unknown): v is ShadowUa {
  return v === 'chrome' || v === 'safari' || v === 'firefox' || v === 'other';
}

function isDropReason(v: unknown): v is 'stand-in' | 'cross-doc' | 'cross-doc-closure' {
  return v === 'stand-in' || v === 'cross-doc' || v === 'cross-doc-closure';
}

function validatePathSegment(raw: unknown): PathSegment | null {
  if (isBoundedStr(raw)) return raw;
  if (!isRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0) return null;

  if ('n' in raw) {
    if (!isFiniteNum(raw.n)) return null;
    for (const k of keys) {
      if (k !== 'n' && k !== 'id' && k !== 'occ') return null;
    }
    const seg: ClipSelector = { n: raw.n };
    if (raw.id !== undefined) {
      if (!isBoundedStr(raw.id)) return null;
      seg.id = raw.id;
    }
    if (raw.occ !== undefined) {
      if (!isFiniteNum(raw.occ)) return null;
      seg.occ = raw.occ;
    }
    return seg;
  }

  if (keys.length === 1 && 'id' in raw) {
    if (!isBoundedStr(raw.id)) return null;
    const seg: IdSelector = { id: raw.id };
    return seg;
  }

  if (keys.length === 1 && 'line' in raw) {
    if (!isBoundedStr(raw.line)) return null;
    const seg: LineSelector = { line: raw.line };
    return seg;
  }

  return null;
}

function validateStringArray(raw: unknown, maxItems?: number): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (maxItems !== undefined && raw.length > maxItems) return null;
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!isBoundedStr(raw[i])) return null;
    out.push(raw[i] as string);
  }
  return out;
}

/** Validates shape and size caps of an incoming client shadow POST payload. */
export function validateShadowPost(
  raw: unknown,
): { ok: true; post: ShadowPost } | { ok: false; error: string } {
  try {
    if (!isRecord(raw)) return { ok: false, error: 'body must be an object' };
    if (raw.v !== 1) return { ok: false, error: 'unsupported version' };
    if (!isBoundedStr(raw.build)) return { ok: false, error: 'invalid build' };
    if (!isBoundedStr(raw.tab)) return { ok: false, error: 'invalid tab' };
    if (!isBoundedStr(raw.lin)) return { ok: false, error: 'invalid lin' };
    if (!isShadowUa(raw.ua)) return { ok: false, error: 'invalid ua' };
    if (typeof raw.mobile !== 'boolean') return { ok: false, error: 'invalid mobile' };

    let dropped: number | undefined;
    if (raw.dropped !== undefined) {
      if (!isNonNegNum(raw.dropped)) return { ok: false, error: 'invalid dropped' };
      dropped = raw.dropped;
    }

    let probe: ShadowProbe | undefined;
    if (raw.probe !== undefined) {
      if (!isRecord(raw.probe)) return { ok: false, error: 'invalid probe' };
      if (
        typeof raw.probe.spread !== 'boolean' ||
        typeof raw.probe.assign !== 'boolean' ||
        typeof raw.probe.rest !== 'boolean' ||
        typeof raw.probe.jsonDrops !== 'boolean' ||
        typeof raw.probe.cloneDrops !== 'boolean'
      ) {
        return { ok: false, error: 'invalid probe fields' };
      }
      probe = {
        spread: raw.probe.spread,
        assign: raw.probe.assign,
        rest: raw.probe.rest,
        jsonDrops: raw.probe.jsonDrops,
        cloneDrops: raw.probe.cloneDrops,
      };
    }

    if (!Array.isArray(raw.reports) || raw.reports.length > SHADOW_LIMITS.reports) {
      return { ok: false, error: 'invalid reports array' };
    }

    const reports: ShadowReport[] = [];
    for (let i = 0; i < raw.reports.length; i++) {
      const r = raw.reports[i];
      if (!isRecord(r)) return { ok: false, error: `reports[${i}] must be an object` };
      if (!isFiniteNum(r.t)) return { ok: false, error: `reports[${i}].t invalid` };
      if (!isBoundedStr(r.docId)) return { ok: false, error: `reports[${i}].docId invalid` };
      if (r.rev !== null && !isFiniteNum(r.rev)) return { ok: false, error: `reports[${i}].rev invalid` };
      if (r.kind !== 'update') return { ok: false, error: `reports[${i}].kind invalid` };

      if (!isRecord(r.site)) return { ok: false, error: `reports[${i}].site invalid` };
      if (!isBoundedStr(r.site.label)) return { ok: false, error: `reports[${i}].site.label invalid` };
      if (!isBoundedStr(r.site.hash)) return { ok: false, error: `reports[${i}].site.hash invalid` };
      const frames = validateStringArray(r.site.frames, SHADOW_LIMITS.frames);
      if (!frames) return { ok: false, error: `reports[${i}].site.frames invalid` };

      if (!isBoundedStr(r.src)) return { ok: false, error: `reports[${i}].src invalid` };
      if (typeof r.eventTrusted !== 'boolean') return { ok: false, error: `reports[${i}].eventTrusted invalid` };

      let eventType: string | undefined;
      if (r.eventType !== undefined) {
        if (!isBoundedStr(r.eventType)) return { ok: false, error: `reports[${i}].eventType invalid` };
        eventType = r.eventType;
      }

      let drop: 'stand-in' | 'cross-doc' | 'cross-doc-closure' | undefined;
      if (r.drop !== undefined) {
        if (!isDropReason(r.drop)) return { ok: false, error: `reports[${i}].drop invalid` };
        drop = r.drop;
      }

      let closureLagRevs: number | undefined;
      if (r.closureLagRevs !== undefined) {
        if (!isFiniteNum(r.closureLagRevs)) return { ok: false, error: `reports[${i}].closureLagRevs invalid` };
        closureLagRevs = r.closureLagRevs;
      }

      let closureStaleMs: number | undefined;
      if (r.closureStaleMs !== undefined) {
        if (!isFiniteNum(r.closureStaleMs)) return { ok: false, error: `reports[${i}].closureStaleMs invalid` };
        closureStaleMs = r.closureStaleMs;
      }

      let stamp: ShadowReport['stamp'];
      if (r.stamp !== undefined) {
        const st = r.stamp;
        if (!isRecord(st) || !isBoundedStr(st.lin) || !isFiniteNum(st.seq)) {
          return { ok: false, error: `reports[${i}].stamp invalid` };
        }
        stamp = { lin: st.lin, seq: st.seq };
        if (st.known !== undefined) {
          if (!isRecord(st.known) || Object.keys(st.known).length > 16) {
            return { ok: false, error: `reports[${i}].stamp.known invalid` };
          }
          const known: Record<string, number> = {};
          for (const [kl, ks] of Object.entries(st.known)) {
            if (!isBoundedStr(kl) || !isFiniteNum(ks)) return { ok: false, error: `reports[${i}].stamp.known invalid` };
            known[kl] = ks;
          }
          stamp.known = known;
        }
      }

      if (!isRecord(r.diag)) return { ok: false, error: `reports[${i}].diag invalid` };
      if (!isNonNegNum(r.diag.carried)) return { ok: false, error: `reports[${i}].diag.carried invalid` };
      if (!isNonNegNum(r.diag.unknownPrev)) return { ok: false, error: `reports[${i}].diag.unknownPrev invalid` };
      if (!isNonNegNum(r.diag.massRemovalSuppressed)) {
        return { ok: false, error: `reports[${i}].diag.massRemovalSuppressed invalid` };
      }
      const untaggedArrays = validateStringArray(r.diag.untaggedArrays, SHADOW_LIMITS.diagArrays);
      if (!untaggedArrays) return { ok: false, error: `reports[${i}].diag.untaggedArrays invalid` };
      const deepCopies = validateStringArray(r.diag.deepCopies, SHADOW_LIMITS.diagArrays);
      if (!deepCopies) return { ok: false, error: `reports[${i}].diag.deepCopies invalid` };

      if (!Array.isArray(r.groups) || r.groups.length > SHADOW_LIMITS.groups) {
        return { ok: false, error: `reports[${i}].groups invalid` };
      }

      const groups: ShadowGroup[] = [];
      for (let gi = 0; gi < r.groups.length; gi++) {
        const g = r.groups[gi];
        if (!isRecord(g)) return { ok: false, error: `reports[${i}].groups[${gi}] invalid` };
        if (!isBoundedStr(g.src)) return { ok: false, error: `reports[${i}].groups[${gi}].src invalid` };
        if (!isNonNegNum(g.nOps)) return { ok: false, error: `reports[${i}].groups[${gi}].nOps invalid` };
        let truncated: boolean | undefined;
        if (g.truncated !== undefined) {
          if (typeof g.truncated !== 'boolean') {
            return { ok: false, error: `reports[${i}].groups[${gi}].truncated invalid` };
          }
          truncated = g.truncated;
        }
        if (!Array.isArray(g.ops) || g.ops.length > SHADOW_LIMITS.ops) {
          return { ok: false, error: `reports[${i}].groups[${gi}].ops invalid` };
        }

        const ops: ShadowOp[] = [];
        for (let oi = 0; oi < g.ops.length; oi++) {
          const o = g.ops[oi];
          if (!isRecord(o)) return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}] invalid` };
          if (!isBoundedStr(o.op)) return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].op invalid` };
          if (!Array.isArray(o.path) || o.path.length < 1 || o.path.length > SHADOW_LIMITS.pathLen) {
            return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].path invalid` };
          }
          const validPath: Path = [];
          for (let pi = 0; pi < o.path.length; pi++) {
            const seg = validatePathSegment(o.path[pi]);
            if (seg === null) {
              return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].path[${pi}] invalid` };
            }
            validPath.push(seg);
          }
          if (!isBoundedStr(o.prevHash)) {
            return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].prevHash invalid` };
          }
          if (!isBoundedStr(o.valueHash)) {
            return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].valueHash invalid` };
          }
          if (o.srcRev !== null && !isFiniteNum(o.srcRev)) {
            return { ok: false, error: `reports[${i}].groups[${gi}].ops[${oi}].srcRev invalid` };
          }
          ops.push({
            op: o.op,
            path: validPath,
            prevHash: o.prevHash,
            valueHash: o.valueHash,
            srcRev: o.srcRev as number | null,
          });
        }

        const group: ShadowGroup = { src: g.src, nOps: g.nOps, ops };
        if (truncated !== undefined) group.truncated = truncated;
        groups.push(group);
      }

      const report: ShadowReport = {
        t: r.t,
        docId: r.docId,
        rev: r.rev as number | null,
        kind: 'update',
        site: { label: r.site.label, hash: r.site.hash, frames },
        src: r.src,
        eventTrusted: r.eventTrusted,
        diag: {
          carried: r.diag.carried,
          unknownPrev: r.diag.unknownPrev,
          untaggedArrays,
          deepCopies,
          massRemovalSuppressed: r.diag.massRemovalSuppressed,
        },
        groups,
      };
      if (eventType !== undefined) report.eventType = eventType;
      if (drop !== undefined) report.drop = drop;
      if (closureLagRevs !== undefined) report.closureLagRevs = closureLagRevs;
      if (closureStaleMs !== undefined) report.closureStaleMs = closureStaleMs;
      if (stamp !== undefined) report.stamp = stamp;
      reports.push(report);
    }

    const post: ShadowPost = {
      v: 1,
      build: raw.build,
      tab: raw.tab,
      lin: raw.lin,
      ua: raw.ua,
      mobile: raw.mobile,
      reports,
    };
    if (dropped !== undefined) post.dropped = dropped;
    if (probe !== undefined) post.probe = probe;
    return { ok: true, post };
  } catch {
    return { ok: false, error: 'validation error' };
  }
}

interface AutoLoopEntry {
  hash: string;
  lin: string;
  at: number;
}

/** Tracks auto:* value transitions per (docId, path) to detect cross-lineage loops. */
export class AutoLoopTracker {
  private readonly windowMs: number;
  private readonly buckets = new Map<string, AutoLoopEntry[]>();

  constructor(windowMs: number = AUTO_LOOP_WINDOW_MS) {
    this.windowMs = windowMs;
  }

  /** Records an auto:* op valueHash and returns true if > 4 value changes from >= 2 lineages occurred in the window. */
  record(docId: string, leafPath: Path, valueHash: string, lin: string, nowMs: number): boolean {
    try {
      const key = `${docId}\0${pathKey(leafPath)}`;
      const cutoff = nowMs - this.windowMs;
      let list = this.buckets.get(key);
      if (list) {
        let keepFrom = 0;
        while (keepFrom < list.length && list[keepFrom].at < cutoff) keepFrom++;
        if (keepFrom > 0) list = list.slice(keepFrom);
      } else {
        list = [];
      }

      const last = list.length > 0 ? list[list.length - 1] : null;
      if (!last || last.hash !== valueHash) {
        list.push({ hash: valueHash, lin, at: nowMs });
        if (list.length > AUTO_LOOP_MAX_ENTRIES_PER_KEY) list = list.slice(list.length - AUTO_LOOP_MAX_ENTRIES_PER_KEY);
      }

      if (list.length > 0) {
        this.buckets.set(key, list);
      } else {
        this.buckets.delete(key);
      }

      if (this.buckets.size > AUTO_LOOP_MAX_KEYS) {
        this.pruneStale(cutoff);
        // still too many live keys: drop the oldest-inserted ones (a Map iterates in insertion order)
        for (const k of this.buckets.keys()) {
          if (this.buckets.size <= AUTO_LOOP_MAX_KEYS) break;
          this.buckets.delete(k);
        }
      }

      const changes = list.length - 1;
      if (changes <= 4) return false;

      const lineages = new Set<string>();
      for (let i = 0; i < list.length; i++) {
        lineages.add(list[i].lin);
        if (lineages.size >= 2) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private pruneStale(cutoff: number): void {
    for (const [k, list] of this.buckets) {
      if (list.length === 0 || list[list.length - 1].at < cutoff) {
        this.buckets.delete(k);
      }
    }
  }
}

/**
 * Evaluates a shadow report against current stored document state without mutating anything. `postTab` is the
 * sender tab's id: a journal entry whose lineage is one of this tab's (`<tab>.<n>`) is the tab's own (auto-over-user
 * is about a user change made ELSEWHERE), and the auto-loop tracker tells devices apart by tab.
 */
export function dryRunReport(
  report: ShadowReport,
  postTab: string,
  docSource: ClientShadowDocSource,
  autoLoop: AutoLoopTracker,
  nowMs: number,
): DryRunReportResult {
  const empty: DryRunReportResult = {
    unknownDoc: true,
    serverRev: null,
    opCount: 0,
    alreadyEqual: 0,
    wouldConflict: 0,
    ownChain: 0,
    unknownPrev: 0,
    autoOverUser: 0,
    autoLoop: 0,
    userGroups: 0,
    userGroupsUntrusted: 0,
    groups: [],
  };

  try {
    const stored = docSource.getDoc(report.docId);
    const unknownDoc = stored === null;
    const serverRev = stored ? stored.rev : null;

    let opCount = 0;
    let alreadyEqual = 0;
    let wouldConflict = 0;
    let ownChain = 0;
    let unknownPrev = 0;
    let autoOverUser = 0;
    let autoLoopCount = 0;
    let userGroups = 0;
    let userGroupsUntrusted = 0;
    const groups: DryRunGroupResult[] = [];

    for (let gi = 0; gi < report.groups.length; gi++) {
      const g = report.groups[gi];
      const isAuto = g.src.startsWith('auto:');
      if (g.src === 'user') {
        userGroups += 1;
        if (!report.eventTrusted) userGroupsUntrusted += 1;
      }

      const opResults: DryRunOpResult[] = [];
      for (let oi = 0; oi < g.ops.length; oi++) {
        const o = g.ops[oi];
        opCount += 1;

        let curHash: string | null = null;
        let opAlreadyEqual = false;
        let opWouldConflict = false;
        let opOwnChain = false;
        const opUnknownPrev = o.prevHash === '?';

        if (stored) {
          const val = getLeafValue(stored.doc as Record<string, any>, o.path);
          curHash = val === undefined ? ABSENT_HASH : hashValue(val).slice(0, 16);
          opAlreadyEqual = curHash === o.valueHash;
          opWouldConflict = !opAlreadyEqual && !opUnknownPrev && curHash !== o.prevHash;
          // The report reaches the server seconds after the call: every change of the path after the op's source rev
          // made by this same tab (its next keystrokes) is a forward chain (plan §4.3 step 6), never a conflict.
          if (opWouldConflict && postTab && typeof o.srcRev === 'number') {
            const srcRev = o.srcRev;
            const after = docSource.entries(report.docId, o.path).filter((e) => e.rev > srcRev);
            if (after.length > 0 && after.every((e) => typeof e.lin === 'string' && e.lin.startsWith(`${postTab}.`))) {
              opWouldConflict = false;
              opOwnChain = true;
            }
          }
        }

        let opAutoOverUser = false;
        let opAutoLoop = false;
        if (isAuto && stored) {
          const entries = docSource.entries(report.docId, o.path);
          if (entries.length > 0) {
            const last = entries[entries.length - 1];
            const ageMs = nowMs - last.at;
            const ownTab = !!postTab && typeof last.lin === 'string' && last.lin.startsWith(`${postTab}.`);
            // an op that only re-sends the stored value undoes nothing; a just-committed entry (age < 0) counts
            if (last.src === 'user' && !ownTab && !opAlreadyEqual && ageMs < AUTO_OVER_USER_WINDOW_MS) {
              opAutoOverUser = true;
            }
          }
          opAutoLoop = autoLoop.record(report.docId, o.path, o.valueHash, postTab, nowMs);
        }

        if (opAlreadyEqual) alreadyEqual += 1;
        if (opWouldConflict) wouldConflict += 1;
        if (opOwnChain) ownChain += 1;
        if (opUnknownPrev) unknownPrev += 1;
        if (opAutoOverUser) autoOverUser += 1;
        if (opAutoLoop) autoLoopCount += 1;

        opResults.push({
          op: o.op,
          path: pathKey(o.path),
          prevHash: o.prevHash,
          valueHash: o.valueHash,
          curHash,
          alreadyEqual: opAlreadyEqual,
          wouldConflict: opWouldConflict,
          ownChain: opOwnChain,
          unknownPrev: opUnknownPrev,
          autoOverUser: opAutoOverUser,
          autoLoop: opAutoLoop,
        });
      }

      const groupResult: DryRunGroupResult = { src: g.src, nOps: g.nOps, ops: opResults };
      if (g.truncated !== undefined) groupResult.truncated = g.truncated;
      groups.push(groupResult);
    }

    return {
      unknownDoc,
      serverRev,
      opCount,
      alreadyEqual,
      wouldConflict,
      ownChain,
      unknownPrev,
      autoOverUser,
      autoLoop: autoLoopCount,
      userGroups,
      userGroupsUntrusted,
      groups,
    };
  } catch {
    return empty;
  }
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function emptyDaySummary(day: string, nowMs: number): DayShadowSummary {
  return {
    v: 1,
    day,
    updatedAt: new Date(nowMs).toISOString(),
    reports: 0,
    unknownDocs: 0,
    droppedFromClient: 0,
    sites: {},
    probes: {},
  };
}

function newSiteAggregate(key: string, label: string, hash: string, frames: string[]): SiteAggregate {
  return {
    key,
    label,
    hash,
    calls: 0,
    groups: 0,
    ops: 0,
    drops: {},
    closureStaleMsMax: 0,
    closureLagRevsMax: 0,
    untaggedArrays: 0,
    untaggedArrayFields: {},
    deepCopies: 0,
    deepCopyFields: {},
    massRemovalSuppressed: 0,
    unknownPrev: 0,
    wouldConflict: 0,
    alreadyEqual: 0,
    ownChain: 0,
    autoOverUser: 0,
    autoLoop: 0,
    userGroups: 0,
    userGroupsUntrusted: 0,
    firstFrames: frames.slice(),
    builds: [],
    uas: [],
  };
}

/** Observation-only store for P5 client shadow reports, JSONL logs, and per-day site summaries. */
export class ClientShadowStore {
  private readonly storeDir: string;
  private readonly getModeFn: () => ClientOpsMode;
  private readonly docSource: ClientShadowDocSource;
  private readonly now: () => number;
  private readonly fs: ShadowFs;
  private readonly dayCapBytes: number;
  private readonly flushIntervalMs: number;
  private readonly autoLoop = new AutoLoopTracker();

  private current: DayShadowSummary | null = null;
  private lastFlushAt: number | null = null;
  private jsonlBytes = 0;
  private jsonlDay: string | null = null;

  constructor(opts: ClientShadowStoreOpts) {
    this.storeDir = opts.storeDir;
    this.getModeFn = opts.getMode ?? (() => 'shadow');
    this.docSource = opts.docSource;
    this.now = opts.now ?? (() => Date.now());
    this.fs = opts.fs ?? DEFAULT_FS;
    this.dayCapBytes = opts.dayCapBytes ?? SHADOW_DAY_CAP_BYTES;
    this.flushIntervalMs = opts.flushIntervalMs ?? SHADOW_FLUSH_INTERVAL_MS;
  }

  mode(): ClientOpsMode {
    try {
      const m = this.getModeFn();
      return m === 'off' ? 'off' : m === 'on' ? 'on' : 'shadow';
    } catch {
      return 'shadow';
    }
  }

  ingest(post: ShadowPost): { ok: true; clientOps: ClientOpsMode; accepted: number } {
    try {
      const m = this.mode();
      if (m === 'off') {
        return { ok: true, clientOps: 'off', accepted: 0 };
      }

      const nowMs = this.now();
      const day = utcDay(nowMs);
      const summary = this.ensureDay(day, nowMs);
      summary.updatedAt = new Date(nowMs).toISOString();

      if (typeof post.dropped === 'number' && post.dropped > 0) {
        summary.droppedFromClient += post.dropped;
      }
      if (post.probe) {
        summary.probes[post.ua] = { ...post.probe };
      }

      let accepted = 0;
      for (let i = 0; i < post.reports.length; i++) {
        const report = post.reports[i];
        const dryRun = dryRunReport(report, post.tab, this.docSource, this.autoLoop, nowMs);

        summary.reports += 1;
        if (dryRun.unknownDoc) summary.unknownDocs += 1;

        const key = `${report.site.label}|${report.site.hash}`;
        const knownSite = Object.prototype.hasOwnProperty.call(summary.sites, key);
        const siteKey = knownSite || Object.keys(summary.sites).length < MAX_SITES_PER_DAY ? key : OVERFLOW_KEY;
        let agg = Object.prototype.hasOwnProperty.call(summary.sites, siteKey) ? summary.sites[siteKey] : undefined;
        if (!agg) {
          agg = newSiteAggregate(siteKey, report.site.label, report.site.hash, report.site.frames);
          summary.sites[siteKey] = agg;
        }

        agg.calls += 1;
        agg.groups += report.groups.length;
        for (let gi = 0; gi < report.groups.length; gi++) {
          const g = report.groups[gi];
          agg.ops += Math.max(g.nOps, g.ops.length);
        }

        if (report.drop) {
          incMap(agg.drops, report.drop);
        }
        if (typeof report.closureStaleMs === 'number' && report.closureStaleMs > agg.closureStaleMsMax) {
          agg.closureStaleMsMax = report.closureStaleMs;
        }
        if (typeof report.closureLagRevs === 'number' && report.closureLagRevs > agg.closureLagRevsMax) {
          agg.closureLagRevsMax = report.closureLagRevs;
        }

        agg.untaggedArrays += report.diag.untaggedArrays.length;
        for (let ui = 0; ui < report.diag.untaggedArrays.length; ui++) {
          const f = report.diag.untaggedArrays[ui];
          incMap(agg.untaggedArrayFields, f);
        }

        agg.deepCopies += report.diag.deepCopies.length;
        for (let di = 0; di < report.diag.deepCopies.length; di++) {
          const f = report.diag.deepCopies[di];
          incMap(agg.deepCopyFields, f);
        }

        agg.massRemovalSuppressed += report.diag.massRemovalSuppressed;
        agg.unknownPrev += Math.max(report.diag.unknownPrev, dryRun.unknownPrev);
        agg.wouldConflict += dryRun.wouldConflict;
        agg.ownChain = (agg.ownChain ?? 0) + dryRun.ownChain;
        agg.alreadyEqual += dryRun.alreadyEqual;
        agg.autoOverUser += dryRun.autoOverUser;
        agg.autoLoop += dryRun.autoLoop;
        agg.userGroups += dryRun.userGroups;
        agg.userGroupsUntrusted += dryRun.userGroupsUntrusted;

        if (agg.firstFrames.length === 0 && report.site.frames.length > 0) {
          agg.firstFrames = report.site.frames.slice();
        }
        if (agg.builds.length < MAX_BUILDS_PER_SITE && !agg.builds.includes(post.build)) {
          agg.builds.push(post.build);
        }
        if (!agg.uas.includes(post.ua)) {
          agg.uas.push(post.ua);
        }

        this.appendJsonl(day, nowMs, post, report, dryRun);
        accepted += 1;
      }

      if (this.lastFlushAt === null || nowMs - this.lastFlushAt >= this.flushIntervalMs) {
        this.flush();
      }

      return { ok: true, clientOps: m, accepted };
    } catch {
      return { ok: true, clientOps: this.mode(), accepted: 0 };
    }
  }

  flush(): boolean {
    try {
      if (!this.current) return false;
      const dir = path.join(this.storeDir, 'client-shadow');
      this.fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `sites-${this.current.day}.json`);
      const tmp = `${target}.tmp.${process.pid}.${this.now()}`;
      this.fs.writeFileSync(tmp, JSON.stringify(this.current, null, 2), 'utf8');
      this.fs.renameSync(tmp, target);
      this.lastFlushAt = this.now();
      return true;
    } catch {
      // back off for one interval: a failing disk is not retried on every report
      if (this.current) this.lastFlushAt = this.now();
      return false;
    }
  }

  getDaySummary(day?: string): DayShadowSummary | null {
    try {
      const targetDay = day ?? utcDay(this.now());
      if (!DAY_RE.test(targetDay)) return null;
      if (this.current && this.current.day === targetDay) {
        return this.current;
      }
      return this.readSummaryFromDisk(targetDay);
    } catch {
      return null;
    }
  }

  diagnosticsSummary(): DiagnosticsShadowSummary {
    const mode = this.mode();
    let day = '1970-01-01';
    try {
      day = utcDay(this.now());
      const summary = this.getDaySummary(day);
      if (!summary) {
        return {
          mode,
          today: {
            day,
            reports: 0,
            sites: 0,
            wouldConflict: 0,
            autoOverUser: 0,
            autoLoop: 0,
            userGroupsUntrusted: 0,
            unknownDocs: 0,
          },
        };
      }

      const siteList = Object.values(summary.sites);
      let wouldConflict = 0;
      let autoOverUser = 0;
      let autoLoop = 0;
      let userGroupsUntrusted = 0;
      for (let i = 0; i < siteList.length; i++) {
        const s = siteList[i];
        wouldConflict += s.wouldConflict;
        autoOverUser += s.autoOverUser;
        autoLoop += s.autoLoop;
        userGroupsUntrusted += s.userGroupsUntrusted;
      }

      return {
        mode,
        today: {
          day,
          reports: summary.reports,
          sites: siteList.length,
          wouldConflict,
          autoOverUser,
          autoLoop,
          userGroupsUntrusted,
          unknownDocs: summary.unknownDocs,
        },
      };
    } catch {
      return {
        mode,
        today: {
          day,
          reports: 0,
          sites: 0,
          wouldConflict: 0,
          autoOverUser: 0,
          autoLoop: 0,
          userGroupsUntrusted: 0,
          unknownDocs: 0,
        },
      };
    }
  }

  private ensureDay(day: string, nowMs: number): DayShadowSummary {
    if (this.current && this.current.day === day) {
      return this.current;
    }
    if (this.current && this.current.day !== day) {
      this.flush();
    }
    const existing = this.readSummaryFromDisk(day);
    this.current = existing ?? emptyDaySummary(day, nowMs);
    this.lastFlushAt = null;
    this.syncJsonlSize(day);
    return this.current;
  }

  private readSummaryFromDisk(day: string): DayShadowSummary | null {
    try {
      const target = path.join(this.storeDir, 'client-shadow', `sites-${day}.json`);
      const raw = this.fs.readFileSync(target, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || parsed.v !== 1 || parsed.day !== day || !isRecord(parsed.sites)) {
        return null;
      }
      const num = (v: unknown) => (isFiniteNum(v) ? v : 0);
      return {
        ...(parsed as unknown as DayShadowSummary),
        reports: num(parsed.reports),
        unknownDocs: num(parsed.unknownDocs),
        droppedFromClient: num(parsed.droppedFromClient),
        probes: isRecord(parsed.probes) ? (parsed.probes as DayShadowSummary['probes']) : {},
      };
    } catch {
      return null;
    }
  }

  private syncJsonlSize(day: string): void {
    this.jsonlDay = day;
    try {
      const p = path.join(this.storeDir, 'filter-log', `client-shadow-${day}.jsonl`);
      this.jsonlBytes = this.fs.statSync(p).size;
    } catch {
      this.jsonlBytes = 0;
    }
  }

  private appendJsonl(
    day: string,
    nowMs: number,
    post: ShadowPost,
    report: ShadowReport,
    dryRun: DryRunReportResult,
  ): void {
    try {
      if (this.jsonlDay !== day) this.syncJsonlSize(day);
      if (this.jsonlBytes >= this.dayCapBytes) return;

      const entry: Record<string, unknown> = {
        ts: nowMs,
        t: report.t,
        build: post.build,
        tab: post.tab,
        lin: post.lin,
        ua: post.ua,
        mobile: post.mobile,
        docId: report.docId,
        rev: report.rev,
        serverRev: dryRun.serverRev,
        unknownDoc: dryRun.unknownDoc,
        site: { label: report.site.label, hash: report.site.hash },
        src: report.src,
        eventTrusted: report.eventTrusted,
        diag: report.diag,
        counts: {
          ops: dryRun.opCount,
          alreadyEqual: dryRun.alreadyEqual,
          wouldConflict: dryRun.wouldConflict,
          ownChain: dryRun.ownChain,
          unknownPrev: dryRun.unknownPrev,
          autoOverUser: dryRun.autoOverUser,
          autoLoop: dryRun.autoLoop,
          userGroups: dryRun.userGroups,
          userGroupsUntrusted: dryRun.userGroupsUntrusted,
        },
        groups: dryRun.groups,
      };
      if (report.eventType !== undefined) entry.eventType = report.eventType;
      if (report.drop !== undefined) entry.drop = report.drop;
      if (report.closureLagRevs !== undefined) entry.closureLagRevs = report.closureLagRevs;
      if (report.closureStaleMs !== undefined) entry.closureStaleMs = report.closureStaleMs;
      if (report.stamp !== undefined) entry.stampLin = report.stamp.lin;

      const line = `${JSON.stringify(entry)}\n`;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (this.jsonlBytes + bytes > this.dayCapBytes) return;

      const dir = path.join(this.storeDir, 'filter-log');
      this.fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `client-shadow-${day}.jsonl`);
      this.fs.appendFileSync(target, line, 'utf8');
      this.jsonlBytes += bytes;
    } catch {
      // Observation only: never throw.
    }
  }
}
