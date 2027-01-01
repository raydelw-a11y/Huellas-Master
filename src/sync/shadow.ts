// Client-side P5 shadow observer (observation-only: never throws or mutates caller state).

import { SRC, clientBuild, tabId, srcFor } from './provenance';
import { parseStamp } from './core/copyStamp';
import { inferOps, UNKNOWN } from './inferOps';
import { hashText, hashValue, ABSENT_HASH } from './core/canonical';
import type { Path } from './core/paths';

// --- Section C: rawServerDocs, replaced doc tracking, local tag version counter ---

interface RawServerDocEntry {
  rev: number;
  doc: Record<string, unknown>;
}

const rawServerDocs = new Map<string, RawServerDocEntry>();
const replacedDocs = new WeakMap<object, number>();
const docTagVersions = new Map<string, number>();

export function noteRawServerDoc(raw: unknown): void {
  try {
    if (!shadowActive()) return;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.rev !== 'number' || !Number.isFinite(obj.rev)) {
      return;
    }
    const existing = rawServerDocs.get(obj.id);
    if (existing && obj.rev <= existing.rev) return;
    rawServerDocs.set(obj.id, { rev: obj.rev, doc: obj });
  } catch {
    // Observation only.
  }
}

export function rawServerDoc(id: string): { rev: number; doc: Record<string, unknown> } | undefined {
  try {
    return rawServerDocs.get(id);
  } catch {
    return undefined;
  }
}

export function noteDocReplaced(prevDocObject: unknown, now?: number): void {
  try {
    if (prevDocObject === null || typeof prevDocObject !== 'object') return;
    if (!replacedDocs.has(prevDocObject)) {
      replacedDocs.set(prevDocObject, typeof now === 'number' ? now : Date.now());
    }
  } catch {
    // Observation only.
  }
}

export function docReplacedAt(doc: unknown): number | undefined {
  try {
    if (doc === null || typeof doc !== 'object') return undefined;
    return replacedDocs.get(doc);
  } catch {
    return undefined;
  }
}

export function nextDocTagVer(docId: string): number {
  try {
    const next = (docTagVersions.get(docId) ?? 0) + 1;
    docTagVersions.set(docId, next);
    return next;
  } catch {
    return 1;
  }
}

// --- Section F: Tag survival probe ---

export interface TagProbeResult {
  spread: boolean;
  assign: boolean;
  rest: boolean;
  jsonDrops: boolean;
  cloneDrops: boolean;
}

export function runTagProbe(): TagProbeResult {
  try {
    const tag = { probe: true };
    const sample: Record<PropertyKey, unknown> = { a: 1, b: 2 };
    Object.defineProperty(sample, SRC, {
      value: tag,
      enumerable: true,
      writable: true,
      configurable: true,
    });

    let spread = false;
    try {
      spread = ({ ...sample } as Record<PropertyKey, unknown>)[SRC] === tag;
    } catch {
      spread = false;
    }

    let assign = false;
    try {
      assign = (Object.assign({}, sample) as Record<PropertyKey, unknown>)[SRC] === tag;
    } catch {
      assign = false;
    }

    let rest = false;
    try {
      const { a: _a, ...restObj } = sample;
      rest = (restObj as Record<PropertyKey, unknown>)[SRC] === tag;
    } catch {
      rest = false;
    }

    let jsonDrops = false;
    try {
      const parsed = JSON.parse(JSON.stringify(sample)) as Record<PropertyKey, unknown>;
      jsonDrops = parsed[SRC] === undefined;
    } catch {
      jsonDrops = false;
    }

    let cloneDrops = false;
    if (typeof structuredClone === 'function') {
      try {
        const cloned = structuredClone(sample) as Record<PropertyKey, unknown>;
        cloneDrops = cloned[SRC] === undefined;
      } catch {
        cloneDrops = false;
      }
    }

    return { spread, assign, rest, jsonDrops, cloneDrops };
  } catch {
    return {
      spread: false,
      assign: false,
      rest: false,
      jsonDrops: false,
      cloneDrops: false,
    };
  }
}

let cachedProbe: TagProbeResult | null = null;

function getProbeOnce(): TagProbeResult {
  if (!cachedProbe) {
    cachedProbe = runTagProbe();
  }
  return cachedProbe;
}

// --- Section E & F: Shadow types, observer, and client factory ---

export interface ShadowCall {
  patch: Record<string, unknown>;
  options?: { src?: string; source?: string; allowClearFields?: string[]; docId?: string };
  closureDoc?: Record<string, unknown> | null;
  workingDoc?: Record<string, unknown> | null;
  targetDocId: string;
  chosenDocId?: string;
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
  /** the working copy's stamp (lineage, seq, merged lineages): the server judges "another lineage" with it */
  stamp?: { lin: string; seq: number; known?: Record<string, number> };
  diag: {
    carried: number;
    unknownPrev: number;
    untaggedArrays: string[];
    deepCopies: string[];
    massRemovalSuppressed: number;
  };
  groups: Array<{
    src: string;
    nOps: number;
    truncated?: boolean;
    ops: Array<{
      op: string;
      path: Path;
      prevHash: string;
      valueHash: string;
      srcRev: number | null;
    }>;
  }>;
}

export interface ShadowPost {
  v: 1;
  build: string;
  tab: string;
  lin: string;
  ua: 'chrome' | 'safari' | 'firefox' | 'other';
  mobile: boolean;
  dropped?: number;
  probe?: TagProbeResult;
  reports: ShadowReport[];
}

export interface ShadowClientOptions {
  fetch?: typeof fetch;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  requestIdleCallback?: (fn: () => void) => unknown;
  cancelIdleCallback?: (handle: unknown) => void;
  now?: () => number;
  canPost?: () => boolean;
  build?: string | (() => string);
  tab?: string | (() => string);
  lin?: string | (() => string);
  userAgent?: string;
  endpoint?: string;
}

export interface ShadowClient {
  observe(call: ShadowCall): void;
  flush(): Promise<void>;
  drain(): void;
  setCanPost(fn: () => boolean): void;
  isStopped(): boolean;
  stop(): void;
}

interface PendingItem {
  patch: Record<string, unknown>;
  options?: { src?: string; source?: string; allowClearFields?: string[]; docId?: string };
  closureDoc?: Record<string, unknown> | null;
  workingDoc?: Record<string, unknown> | null;
  targetDocId: string;
  chosenDocId?: string;
  stack: string;
  now: number;
  eventTrusted: boolean;
  eventType?: string;
}

const MAX_PENDING_QUEUE = 200;
const MAX_GROUPS = 20;
const MAX_OPS_PER_GROUP = 200;
const MAX_REPORTS_PER_MINUTE = 300;
const RATE_WINDOW_MS = 60_000;
const BATCH_SIZE = 50;
const FLUSH_DELAY_MS = 5_000;
const DEFAULT_ENDPOINT = '/api/docs/shadow-report';
const MAX_BODY_CHARS = 200_000;
const KEEPALIVE_MAX_CHARS = 60_000;
const DRAIN_CHUNK = 20;
const MAX_STR = 200;
const MAX_PATH = 6;
const MAX_DIAG_ITEMS = 50;

/** UTF-8 bytes (the keepalive limit counts bytes); falls back to a safe upper bound. */
function byteLength(s: string): number {
  try {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).byteLength;
  } catch {
    /* fall through */
  }
  return s.length * 3;
}

function okSegment(seg: unknown): boolean {
  if (typeof seg === 'string') return seg.length <= MAX_STR;
  if (!seg || typeof seg !== 'object') return false;
  for (const v of Object.values(seg as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length > MAX_STR) return false;
  }
  return true;
}

/** Keeps a report inside the server's caps, so one odd value never gets a whole batch refused. */
function sanitizeReport(r: ShadowReport): ShadowReport {
  const cut = (s: string) => (s.length > MAX_STR ? s.slice(0, MAX_STR) : s);
  r.docId = cut(r.docId);
  r.src = cut(r.src);
  if (r.eventType !== undefined) r.eventType = cut(r.eventType);
  r.diag.untaggedArrays = r.diag.untaggedArrays.slice(0, MAX_DIAG_ITEMS).map(cut);
  r.diag.deepCopies = r.diag.deepCopies.slice(0, MAX_DIAG_ITEMS).map(cut);
  if (r.closureLagRevs !== undefined && !Number.isFinite(r.closureLagRevs)) delete r.closureLagRevs;
  if (r.closureStaleMs !== undefined && !Number.isFinite(r.closureStaleMs)) delete r.closureStaleMs;
  for (const g of r.groups) {
    g.src = cut(g.src);
    const kept = g.ops.filter((o) => o.path.length >= 1 && o.path.length <= MAX_PATH && o.path.every(okSegment));
    if (kept.length !== g.ops.length) g.truncated = true;
    g.ops = kept;
  }
  return r;
}

function detectUserAgent(rawUa: string): {
  ua: 'chrome' | 'safari' | 'firefox' | 'other';
  mobile: boolean;
} {
  let ua: 'chrome' | 'safari' | 'firefox' | 'other' = 'other';
  if (/firefox/i.test(rawUa)) {
    ua = 'firefox';
  } else if (/chrome|crios|edg/i.test(rawUa)) {
    ua = 'chrome';
  } else if (/safari/i.test(rawUa)) {
    ua = 'safari';
  }
  const mobile = /iphone|ipad|ipod|android|mobile/i.test(rawUa);
  return { ua, mobile };
}

function normalizeFrame(line: string): string {
  // Strip origin and query strings, then isolate file:line:col.
  let cleaned = line.replace(/https?:\/\/[^/\s)]+/g, '').replace(/\?[^:)\s]*/g, '');
  const parenMatch = /\(([^()]+)\)\s*$/.exec(cleaned);
  if (parenMatch) {
    cleaned = parenMatch[1];
  } else {
    if (cleaned.startsWith('at ')) {
      cleaned = cleaned.slice(3);
    } else {
      const atIdx = cleaned.indexOf('@');
      if (atIdx >= 0) cleaned = cleaned.slice(atIdx + 1);
    }
  }
  return cleaned.trim().slice(0, 200);
}

function parseSite(stack: string, source?: string): { label: string; hash: string; frames: string[] } {
  const label = String(source || '').slice(0, 200);
  let lines = stack ? stack.split(/\r?\n/).filter((l) => l.trim()) : [];
  // Chrome starts with "Error" (no location), Safari does not: drop it, then skip observe, shadowObserve and
  // updateActiveDoc themselves
  if (lines.length && !/:\d+(:\d+)?\)?\s*$/.test(lines[0].trim())) lines = lines.slice(1);
  const frames: string[] = [];

  for (let i = 3; i < lines.length && frames.length < 8; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    if (raw.includes('shadow.ts') || raw.includes('updateActiveDoc')) continue;
    const frame = normalizeFrame(raw);
    if (frame) frames.push(frame);
  }

  const hash = hashText(frames.join('|')).slice(0, 8);
  return { label, hash, frames };
}

function hashPrev(value: unknown): string {
  if (value === UNKNOWN) return '?';
  if (value === undefined) return ABSENT_HASH;
  return hashValue(value).slice(0, 16);
}

function hashVal(value: unknown): string {
  if (value === undefined) return ABSENT_HASH;
  return hashValue(value).slice(0, 16);
}

function toGetter(val: string | (() => string) | undefined, fallback: () => string): () => string {
  if (typeof val === 'function') return val;
  if (typeof val === 'string') return () => val;
  return fallback;
}

export function createShadowClient(opts: ShadowClientOptions = {}): ShadowClient {
  const fetchFn: typeof fetch | undefined =
    opts.fetch ??
    (typeof globalThis.fetch === 'function'
      ? (input, init) => globalThis.fetch(input, init)
      : undefined);

  const setTimer =
    opts.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer =
    opts.clearTimeout ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  const gIdle = globalThis as {
    requestIdleCallback?: (cb: () => void) => unknown;
    cancelIdleCallback?: (handle: unknown) => void;
  };
  const reqIdle =
    opts.requestIdleCallback ??
    (opts.setTimeout === undefined && typeof gIdle.requestIdleCallback === 'function'
      ? (cb: () => void) => (gIdle.requestIdleCallback as (c: () => void, o?: { timeout: number }) => unknown)(cb, { timeout: 2000 })
      : undefined);
  const cancelIdle =
    opts.cancelIdleCallback ??
    (opts.setTimeout === undefined && typeof gIdle.cancelIdleCallback === 'function'
      ? (handle: unknown) => gIdle.cancelIdleCallback!(handle)
      : undefined);

  const getNow = opts.now ?? (() => Date.now());
  const getBuild = toGetter(opts.build, clientBuild);
  const getTab = toGetter(opts.tab, tabId);
  // post-level lineage is informative only; each report carries its copy's stamp (never create a lineage here)
  const getLin = toGetter(opts.lin, () => '');
  const endpoint = opts.endpoint ?? DEFAULT_ENDPOINT;

  const rawUa =
    opts.userAgent ??
    (typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.userAgent : '') ??
    '';
  const uaInfo = detectUserAgent(rawUa);

  let canPostFn: () => boolean = opts.canPost ?? (() => false);
  let stopped = false;
  let dropped = 0;
  let probeSent = false;

  const pending: PendingItem[] = [];
  const outbox: ShadowReport[] = [];
  const rateTimestamps: number[] = [];

  let drainScheduled = false;
  let flushing = false;
  let drainIdleHandle: unknown = null;
  let drainTimerHandle: unknown = null;
  let flushTimerHandle: unknown = null;

  function clearFlushTimer(): void {
    if (flushTimerHandle !== null) {
      clearTimer(flushTimerHandle);
      flushTimerHandle = null;
    }
  }

  function clearDrainSchedule(): void {
    if (drainIdleHandle !== null) {
      if (cancelIdle) cancelIdle(drainIdleHandle);
      drainIdleHandle = null;
    }
    if (drainTimerHandle !== null) {
      clearTimer(drainTimerHandle);
      drainTimerHandle = null;
    }
    drainScheduled = false;
  }

  function stop(): void {
    try {
      stopped = true;
      pending.length = 0;
      outbox.length = 0;
      rateTimestamps.length = 0;
      clearDrainSchedule();
      clearFlushTimer();
    } catch {
      // Observation only.
    }
  }

  function scheduleFlush(): void {
    if (stopped || flushTimerHandle !== null || outbox.length === 0) return;
    flushTimerHandle = setTimer(() => {
      flushTimerHandle = null;
      void flush();
    }, FLUSH_DELAY_MS);
  }

  function scheduleDrain(): void {
    if (stopped || drainScheduled) return;
    drainScheduled = true;
    if (reqIdle) {
      drainIdleHandle = reqIdle(() => {
        drainIdleHandle = null;
        drainScheduled = false;
        drain();
      });
    } else {
      drainTimerHandle = setTimer(() => {
        drainTimerHandle = null;
        drainScheduled = false;
        drain();
      }, 0);
    }
  }

  function allowRate(now: number): boolean {
    const cutoff = now - RATE_WINDOW_MS;
    while (rateTimestamps.length > 0 && rateTimestamps[0] <= cutoff) {
      rateTimestamps.shift();
    }
    if (rateTimestamps.length >= MAX_REPORTS_PER_MINUTE) {
      return false;
    }
    rateTimestamps.push(now);
    return true;
  }

  function buildReport(item: PendingItem): ShadowReport {
    const inferred = inferOps(item.patch, {
      options: item.options,
      closureDoc: item.closureDoc,
      workingDoc: item.workingDoc,
      targetDocId: item.targetDocId,
      chosenDocId: item.chosenDocId,
      now: item.now,
      replacedAt: docReplacedAt,
    });

    const site = parseSite(item.stack, item.options?.source);

    const groups = inferred.groups.slice(0, MAX_GROUPS).map((g) => {
      const nOps = g.ops.length;
      const truncated = nOps > MAX_OPS_PER_GROUP;
      const ops = g.ops.slice(0, MAX_OPS_PER_GROUP).map((op) => ({
        op: op.op,
        path: op.path,
        prevHash: hashPrev(op.prev),
        valueHash: hashVal(op.value),
        srcRev: typeof op.srcRev === 'number' ? op.srcRev : null,
      }));
      const entry: ShadowReport['groups'][number] = {
        src: g.src,
        nOps,
        ops,
      };
      if (truncated) entry.truncated = true;
      return entry;
    });

    const rev =
      typeof item.workingDoc?.rev === 'number'
        ? item.workingDoc.rev
        : (rawServerDoc(item.targetDocId)?.rev ?? null);

    const report: ShadowReport = {
      t: item.now,
      docId: item.targetDocId,
      rev,
      kind: 'update',
      site,
      src: srcFor(item.options),
      eventTrusted: item.eventTrusted,
      diag: {
        carried: inferred.diag.carried,
        unknownPrev: inferred.diag.unknownPrev,
        untaggedArrays: inferred.diag.untaggedArrays,
        deepCopies: inferred.diag.deepCopies,
        massRemovalSuppressed: inferred.diag.massRemovalSuppressed,
      },
      groups,
    };

    if (item.eventType !== undefined) report.eventType = item.eventType;
    const st = parseStamp((item.workingDoc as Record<string, unknown> | null | undefined)?._k);
    if (st) report.stamp = { lin: st.lin, seq: st.seq, ...(st.known ? { known: { ...st.known } } : {}) };
    if (inferred.diag.drop !== undefined) report.drop = inferred.diag.drop;
    if (typeof inferred.diag.closureLagRevs === 'number') {
      report.closureLagRevs = inferred.diag.closureLagRevs;
    }
    if (typeof inferred.diag.closureStaleMs === 'number') {
      report.closureStaleMs = inferred.diag.closureStaleMs;
    }

    return report;
  }

  /** `all`: an explicit or timed flush empties the queue; an idle drain takes DRAIN_CHUNK items per turn. */
  function drainPending(all = false): void {
    clearDrainSchedule();
    if (stopped) {
      pending.length = 0;
      return;
    }
    if (!safeCanPost()) {
      pending.length = 0;
      return;
    }
    const items = pending.splice(0, all ? pending.length : DRAIN_CHUNK);
    for (const item of items) {
      if (stopped) return;
      try {
        if (!allowRate(item.now)) {
          dropped += 1;
          continue;
        }
        outbox.push(sanitizeReport(buildReport(item)));
      } catch {
        // Observation only: skip failing item.
      }
    }
    if (pending.length > 0 && !stopped) scheduleDrain();
  }

  function drain(): void {
    try {
      drainPending();
      if (outbox.length >= BATCH_SIZE) {
        clearFlushTimer();
        void flush();
      } else if (outbox.length > 0) {
        scheduleFlush();
      }
    } catch {
      // Observation only.
    }
  }

  async function flush(): Promise<void> {
    if (flushing) return;
    flushing = true;
    try {
      await flushInner();
    } finally {
      flushing = false;
      if (!stopped && outbox.length > 0) scheduleFlush();
    }
  }

  async function flushInner(): Promise<void> {
    try {
      clearFlushTimer();
      drainPending(true);
      if (stopped || outbox.length === 0) return;

      if (!safeCanPost() || !fetchFn) {
        // Drop queued reports when posting is disabled to bound memory.
        outbox.length = 0;
        return;
      }

      while (!stopped && outbox.length > 0) {
        const batch = outbox.splice(0, BATCH_SIZE);
        const payload: ShadowPost = {
          v: 1,
          build: getBuild(),
          tab: getTab(),
          lin: getLin(),
          ua: uaInfo.ua,
          mobile: uaInfo.mobile,
          reports: batch,
        };

        if (dropped > 0) {
          payload.dropped = dropped;
          dropped = 0;
        }

        if (!probeSent) {
          probeSent = true;
          payload.probe = getProbeOnce();
        }

        let body = JSON.stringify(payload);
        while (byteLength(body) > MAX_BODY_CHARS && batch.length > 1) {
          // too big for one post: send the first half now, the rest in the next round
          outbox.unshift(...batch.splice(Math.ceil(batch.length / 2)));
          body = JSON.stringify(payload);
        }
        if (byteLength(body) > MAX_BODY_CHARS) {
          for (const r of batch) {
            for (const g of r.groups) {
              if (g.ops.length > 20) {
                g.ops = g.ops.slice(0, 20);
                g.truncated = true;
              }
            }
          }
          body = JSON.stringify(payload);
          if (byteLength(body) > MAX_BODY_CHARS) {
            dropped += batch.length + (payload.dropped ?? 0);
            if (payload.probe) probeSent = false;
            continue;
          }
        }
        try {
          const res = await fetchFn(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            // keepalive bodies are limited to 64 KB: only small posts use it
            ...(byteLength(body) < KEEPALIVE_MAX_CHARS ? { keepalive: true } : {}),
          });

          if (res && res.ok) {
            try {
              const data = (await res.json()) as { clientOps?: unknown } | null;
              if (data && data.clientOps === 'off') {
                setClientOpsMode('off');
                stop();
                return;
              }
              if (data && (data.clientOps === 'on' || data.clientOps === 'shadow')) {
                setClientOpsMode(data.clientOps);
              }
            } catch {
              // Non-JSON or empty response body: ignore.
            }
          }
        } catch {
          // Observation only: discard failed batch without retrying.
        }
      }
    } catch {
      // Observation only.
    }
  }

  function safeCanPost(): boolean {
    try {
      return !!canPostFn();
    } catch {
      return false;
    }
  }

  function observe(call: ShadowCall): void {
    try {
      if (stopped || !safeCanPost()) return;
      if (pending.length >= MAX_PENDING_QUEUE) {
        dropped += 1;
        return;
      }

      const gEvent = (globalThis as { event?: Event }).event;
      const eventTrusted = Boolean(gEvent && gEvent.isTrusted);
      const eventType = typeof gEvent?.type === 'string' ? gEvent.type : undefined;

      pending.push({
        patch: call.patch,
        options: call.options,
        closureDoc: call.closureDoc,
        workingDoc: call.workingDoc,
        targetDocId: call.targetDocId,
        chosenDocId: call.chosenDocId,
        stack: new Error().stack || '',
        now: getNow(),
        eventTrusted,
        eventType,
      });

      scheduleDrain();
    } catch {
      // Observation only.
    }
  }

  function setCanPost(fn: () => boolean): void {
    try {
      canPostFn = fn;
    } catch {
      // Observation only.
    }
  }

  function isStopped(): boolean {
    return stopped;
  }

  return {
    observe,
    flush,
    drain,
    setCanPost,
    isStopped,
    stop,
  };
}

// --- Default singleton ---

export type ClientOpsClientMode = 'off' | 'shadow' | 'on';
let currentClientOpsMode: ClientOpsClientMode = 'shadow';

export function getClientOpsMode(): ClientOpsClientMode {
  return currentClientOpsMode;
}

export function setClientOpsMode(mode: ClientOpsClientMode): void {
  if (mode === 'off' || mode === 'shadow' || mode === 'on') {
    currentClientOpsMode = mode;
  }
}

const defaultShadowClient = createShadowClient();

/** False once the server answered clientOps 'off': the page stops collecting (raw copies, full tags).
 *  Remains true in both 'shadow' (P5) and 'on' (P6.2) because P6.2 needs provenance tags to infer ops. */
export function shadowActive(): boolean {
  try {
    if (currentClientOpsMode === 'off' || defaultShadowClient.isStopped()) {
      rawServerDocs.clear();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function setShadowCanPost(fn: () => boolean): void {
  try {
    defaultShadowClient.setCanPost(fn);
  } catch {
    // Observation only.
  }
}

export function shadowObserve(call: ShadowCall): void {
  try {
    defaultShadowClient.observe(call);
  } catch {
    // Observation only.
  }
}
