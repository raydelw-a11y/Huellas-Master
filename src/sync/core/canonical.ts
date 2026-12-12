/**
 * Canonical JSON, equality and hashes (sync plan §2.3). Pure: shared by the server and the browser.
 *
 * - Object keys are sorted and keys whose value is `undefined` are dropped (absent ≡ undefined).
 * - Arrays keep their order; an `undefined` element becomes `null`, as JSON.stringify does.
 * - Types are exact ("6" ≠ 6, 'YES' ≠ true); `null` ≠ absent; `""` ≠ absent.
 * - `-0` becomes `0`; `NaN` and `±Infinity` are rejected (a value holding one cannot be stored).
 * - Hash: the first 32 hex characters of SHA-256 over the canonical JSON (UTF-8). The browser uses the pure
 *   implementation; the server installs node:crypto with `setSha256Hex` (a parity test pins both).
 */
import { sha256 } from '../../utils/pureSha256';

export class NonFiniteNumberError extends Error {
  constructor(where: string) {
    super(`Valor no válido (NaN o Infinity) en ${where || 'la raíz'}`);
    this.name = 'NonFiniteNumberError';
  }
}

function canonicalInto(value: unknown, out: string[], where: string): void {
  if (value === null) {
    out.push('null');
    return;
  }
  switch (typeof value) {
    case 'string':
      out.push(JSON.stringify(value));
      return;
    case 'boolean':
      out.push(value ? 'true' : 'false');
      return;
    case 'number':
      if (!Number.isFinite(value)) throw new NonFiniteNumberError(where);
      out.push(Object.is(value, -0) ? '0' : JSON.stringify(value));
      return;
    case 'bigint':
      throw new TypeError(`BigInt no se puede guardar (${where})`);
    case 'undefined':
    case 'function':
    case 'symbol':
      // Only reachable for array elements (object keys with these values are dropped by the caller).
      out.push('null');
      return;
    default:
      break;
  }
  if (Array.isArray(value)) {
    out.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out.push(',');
      canonicalInto(value[i], out, `${where}[${i}]`);
    }
    out.push(']');
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof (obj as any).toJSON === 'function') {
    canonicalInto((obj as any).toJSON(), out, where);
    return;
  }
  const keys = Object.keys(obj)
    .filter((k) => {
      const v = obj[k];
      return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
    })
    .sort();
  out.push('{');
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) out.push(',');
    out.push(JSON.stringify(keys[i]), ':');
    canonicalInto(obj[keys[i]], out, where ? `${where}.${keys[i]}` : keys[i]);
  }
  out.push('}');
}

/** Canonical JSON text of a value (throws NonFiniteNumberError on NaN/±Infinity). */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  canonicalInto(value, out, '');
  return out.join('');
}

/** Canonical-JSON equality. */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return canonicalJson(a) === canonicalJson(b);
}

/** Deep copy through canonical JSON semantics (drops undefined keys, -0 → 0). */
export function canonicalClone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(canonicalJson(value)) as T;
}

const HEX = '0123456789abcdef';
function toHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return s;
}

function pureSha256Hex(text: string): string {
  return toHex(sha256(new TextEncoder().encode(text)));
}

let sha256Hex: (text: string) => string = pureSha256Hex;

/** The server installs node:crypto here (much faster on megabyte values); the result must be identical. */
export function setSha256Hex(fn: (text: string) => string): void {
  sha256Hex = fn;
}

/** The pure implementation, for parity tests. */
export function pureSha256HexForTests(text: string): string {
  return pureSha256Hex(text);
}

/** First 32 hex characters of SHA-256 over a string. */
export function hashText(text: string): string {
  return sha256Hex(text).slice(0, 32);
}

/** First 32 hex characters of SHA-256 over the canonical JSON of a value. Absent (undefined) hashes as "absent". */
export function hashValue(value: unknown): string {
  if (value === undefined) return ABSENT_HASH;
  return hashText(canonicalJson(value));
}

/** The hash recorded for an absent value (no canonical JSON exists for it). */
export const ABSENT_HASH = '-';
