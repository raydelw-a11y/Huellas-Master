import crypto from 'node:crypto';

/**
 * Which order each of Gemini's answers belongs to (12/28/2026). A documentary may have several orders under way at once
 * (the trailer 1's script, the 5's, a viral clip's recipe), and an answer may come after another order was made: each
 * order carries its own mark, which the answer brings back.
 */
export type OrderKind = 'script' | 'scenes' | 'viral';

export interface AskedOrder {
  token: string;
  docId: string;
  kind: OrderKind;
  /** The trailer's number, or the viral clip's id */
  target: string;
  at: number;
  /** `replaced`: another order for the same thing was made after it */
  state: 'waiting' | 'answered' | 'replaced';
  doneAt?: number;
  /** The version of the script its answer is for (only of an order for scenes) */
  base?: string;
}

export type OrderMatch =
  /** The order it answers */
  | { is: 'waiting' | 'answered' | 'replaced'; order: AskedOrder }
  /** Its mark is of an order from before the server started: only what the mark itself says is known */
  | { is: 'restarted'; kind: OrderKind; target: string; base?: string }
  /** Its mark is of another documentary's order, or of an order for something else */
  | { is: 'elsewhere' }
  /** Without its mark, and several orders could be the one */
  | { is: 'ambiguous'; waiting: AskedOrder[] }
  /** Nobody is waiting for it */
  | { is: 'unknown' };

const LETTER: Record<OrderKind, string> = { script: 'T', scenes: 'S', viral: 'V' };
/** An answer without its mark is only taken for an order made within the hour */
const WAIT_MS = 60 * 60 * 1000;

/** Four letters of the documentary, carried by its marks: they tell whose an order was even after the server started again */
const docMark = (docId: string): string => crypto.createHash('sha1').update(docId).digest('hex').slice(0, 4);

export class GeminiOrders {
  private readonly orders = new Map<string, AskedOrder>();

  ask(docId: string, kind: OrderKind, target: string, now = Date.now(), base?: string): AskedOrder {
    // A trailer's script and its scenes alone write the same draft: the last one asked is the one that counts
    const sameThing = (o: AskedOrder) => o.docId === docId && o.target === target && (o.kind === 'viral') === (kind === 'viral');
    for (const o of this.orders.values()) if (o.state === 'waiting' && sameThing(o)) o.state = 'replaced';
    for (const [k, o] of this.orders) if (now - o.at > 48 * WAIT_MS) this.orders.delete(k);
    const token = `${LETTER[kind]}${/^\d$/.test(target) ? target : ''}-${docMark(docId)}${base || Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`;
    const order: AskedOrder = { token, docId, kind, target, at: now, state: 'waiting', ...(base ? { base } : {}) };
    this.orders.set(token, order);
    return order;
  }

  /** `fits`: whether an answer without its mark could be this order's. */
  match(docId: string, said: unknown, kinds: OrderKind[], fits: (o: AskedOrder) => boolean = () => true, now = Date.now()): OrderMatch {
    const token = String(said ?? '').trim();
    const known = this.orders.get(token);
    if (known) return known.docId === docId && kinds.includes(known.kind) ? { is: known.state, order: known } : { is: 'elsewhere' };
    if (/^[TSV][1-9]?-/.test(token)) {
      const m = token.match(/^([TS])([1-9])-([a-f0-9]{4})([a-z0-9]{6})$/);
      const kind: OrderKind = m?.[1] === 'S' ? 'scenes' : 'script';
      if (m && m[3] === docMark(docId) && kinds.includes(kind)) return { is: 'restarted', kind, target: m[2], ...(kind === 'scenes' ? { base: m[4] } : {}) };
      // (a viral clip's mark does not say its clip: the answer does)
      if (!(kinds.includes('viral') && token.startsWith(`V-${docMark(docId)}`))) return { is: 'elsewhere' };
    }
    const waiting = this.waiting(docId, kinds, now).filter(fits);
    if (waiting.length === 1) return { is: 'waiting', order: waiting[0] };
    return waiting.length > 1 ? { is: 'ambiguous', waiting } : { is: 'unknown' };
  }

  waiting(docId: string, kinds: OrderKind[], now = Date.now()): AskedOrder[] {
    return [...this.orders.values()].filter((o) => o.docId === docId && o.state === 'waiting' && kinds.includes(o.kind) && now - o.at < WAIT_MS);
  }

  done(order: AskedOrder, now = Date.now()): void {
    order.state = 'answered';
    order.doneAt = now;
  }
}
