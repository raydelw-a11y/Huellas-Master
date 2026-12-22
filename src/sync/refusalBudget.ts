/**
 * Refusal budget for the page's automatic saves (P6.0a, 12/22/2026).
 *
 * An automatic writer (the folder check, the Stage 6 background sync) proposes a value, the Mac keeps its own, and the
 * reply puts the old value back in the page: the writer then proposed it again on every pass, about 1 000 revisions an
 * hour on Video 36. With this budget the same fix goes out at most `maxTries` times; after that it is tried again only
 * every `retryAfterMs`, so a refusal that ends (a restart, a fixed guard) still heals without a reload.
 *
 * A fix is named by a key: its scope (`<docId>|<writer>|`) plus what it would change. A different change is a different
 * key with its own budget. `settle` forgets the fixes of a scope that a later pass no longer needs, once the Mac has had
 * time to answer: the fix stuck, so a later one with the same key starts from zero.
 *
 * Pure: the caller passes the time.
 */
export interface RefusalBudgetOptions {
  /** Sends allowed before the fix is held back. */
  maxTries?: number;
  /** While held back, one more send is allowed this long after the last one. */
  retryAfterMs?: number;
  /** A fix not needed any more is forgotten this long after its last send. */
  settleAfterMs?: number;
}

interface BudgetEntry {
  n: number;
  at: number;
}

export class RefusalBudget {
  private readonly entries = new Map<string, BudgetEntry>();
  private readonly maxTries: number;
  private readonly retryAfterMs: number;
  private readonly settleAfterMs: number;

  constructor(opts: RefusalBudgetOptions = {}) {
    this.maxTries = Math.max(1, opts.maxTries ?? 3);
    this.retryAfterMs = Math.max(0, opts.retryAfterMs ?? 30 * 60 * 1000);
    this.settleAfterMs = Math.max(0, opts.settleAfterMs ?? 60 * 1000);
  }

  /** May this fix go out now? */
  allows(key: string, now: number): boolean {
    const e = this.entries.get(key);
    if (!e || e.n < this.maxTries) return true;
    return now - e.at >= this.retryAfterMs;
  }

  /** The fix went out (call it only for a save that was really sent). */
  sent(key: string, now: number): void {
    const e = this.entries.get(key);
    this.entries.set(key, { n: Math.min(this.maxTries, (e?.n ?? 0) + 1), at: now });
    this.warned.delete(key);
  }

  /** True the first time it is asked about a held-back fix since its last send (one warning per hold, not one per pass). */
  shouldWarn(key: string): boolean {
    if (this.warned.has(key)) return false;
    this.warned.add(key);
    return true;
  }
  private readonly warned = new Set<string>();

  /**
   * End of a pass of one scope: `needed` holds every fix the pass still wants (sent or held back). The others of that
   * scope are forgotten once their last send is `settleAfterMs` old.
   */
  settle(scope: string, needed: ReadonlySet<string>, now: number): void {
    for (const [key, e] of this.entries) {
      if (!key.startsWith(scope) || needed.has(key)) continue;
      if (now - e.at >= this.settleAfterMs) {
        this.entries.delete(key);
        this.warned.delete(key);
      }
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

/** 32-bit FNV-1a of a string, as 8 hex digits: a short name for a long difference (not a security hash). */
export function cheapHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * What `next` would change in `current`, clip by clip and field by field, as one string; '' when nothing would change.
 * Rows are matched by position (both lists are in clip order); a missing key and `undefined` are the same value, and
 * key order does not count. Used to send a recalculated clip list only when it differs from the copy the page holds.
 */
export function clipListDiffSignature(
  current: ReadonlyArray<Record<string, any>> | null | undefined,
  next: ReadonlyArray<Record<string, any>> | null | undefined
): string {
  const a = current || [];
  const b = next || [];
  const parts: string[] = [];
  if (a.length !== b.length) parts.push(`len:${a.length}>${b.length}`);
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (!x || !y) {
      parts.push(`${i}:${x ? 'gone' : `new=${stable(y)}`}`);
      continue;
    }
    const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
    for (const k of [...keys].sort()) {
      const xv = x[k];
      const yv = y[k];
      if (xv === yv) continue;
      const xs = stable(xv);
      const ys = stable(yv);
      if (xs !== ys) parts.push(`${y.clipNumber ?? i}.${k}=${ys}`);
    }
  }
  return parts.join('\u0001');
}

function stable(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(',')}}`;
}
