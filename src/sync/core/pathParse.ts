/**
 * Path arguments for the CLI and the /api/docs routes (sync plan §6.4 path syntax). Pure; no server imports.
 *
 * Accepted forms (the first segment decides the family, see paths.ts):
 * - plan syntax:     promptConfig.TEMA_VIDEO · clips#12.videoPrompt · clips#34@2.timeRange (@2 = the SECOND clip
 *                    numbered 34, 1-based) · references[id=ref-1].imageUrl · clipFaces["a.mp4"] · rawClipsText["Image 7"]
 * - history labels:  what pathLabel() prints, so a path copied from `history` works as is:
 *                    promptConfig/TEMA_VIDEO · clips[#12]/videoPrompt · clips[#34·1]/timeRange (·1 = 0-based occ)
 *                    · references[ref-1]/imageUrl · rawClipsText[Image 7]
 * - order paths:     clips.@order · references.@order · rawClipsText.@order (or with «/»)
 * - raw JSON array:  ["clips",{"n":12},"videoPrompt"]
 * Map keys (promptConfig, timelineSettings, capcutImport, clipFaces) are whole values: after `.` or `/` the rest of
 * the argument is the key, so clipFaces.a.mp4 also works.
 */
import {
  CLIPS_FIELD,
  KEYED_FIELDS,
  MAP_FIELDS,
  ORDER_SEGMENT,
  RAW_CLIPS_FIELD,
  isClipSelector,
  isIdSelector,
  isLineSelector,
  type Path,
  type PathSegment,
} from './paths';

export class PathSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathSyntaxError';
  }
}

const FIRST_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

function fail(input: string, why: string): never {
  throw new PathSyntaxError(`Ruta no válida «${input}»: ${why}`);
}

function validSegment(seg: unknown): seg is PathSegment {
  if (typeof seg === 'string') return seg.length > 0;
  if (!seg || typeof seg !== 'object' || Array.isArray(seg)) return false;
  const s = seg as Record<string, unknown>;
  if ('n' in s) {
    return (
      Number.isInteger(s.n) &&
      (s.occ === undefined || (Number.isInteger(s.occ) && (s.occ as number) >= 0)) &&
      (s.id === undefined || typeof s.id === 'string')
    );
  }
  if ('line' in s) return typeof s.line === 'string' && s.line.length > 0;
  if ('id' in s) return typeof s.id === 'string' && s.id.length > 0;
  return false;
}

/** Reads a bracketed part starting at `i` (input[i] === '['). Returns its inner text (unquoted) and the next index. */
function readBracket(input: string, i: number): { inner: string; next: number } {
  let j = i + 1;
  if (input[j] === '"' || input[j] === "'") {
    const quote = input[j];
    let k = j + 1;
    let out = '';
    while (k < input.length && input[k] !== quote) {
      if (input[k] === '\\' && k + 1 < input.length) {
        out += input[k + 1];
        k += 2;
        continue;
      }
      out += input[k];
      k += 1;
    }
    if (input[k] !== quote) fail(input, 'falta cerrar las comillas');
    if (input[k + 1] !== ']') fail(input, 'falta «]» después de las comillas');
    return { inner: out, next: k + 2 };
  }
  const close = input.indexOf(']', j);
  if (close < 0) fail(input, 'falta «]»');
  return { inner: input.slice(j, close), next: close + 1 };
}

/** The separator before a sub-field: «.» or «/» (both accepted). */
function skipSeparator(input: string, i: number): number {
  return input[i] === '.' || input[i] === '/' ? i + 1 : i;
}

function readFieldName(input: string, i: number): { name: string; next: number } {
  const m = /^[A-Za-z_@][A-Za-z0-9_]*/.exec(input.slice(i));
  if (!m) fail(input, 'falta el nombre del campo');
  return { name: m[0], next: i + m[0].length };
}

function parseClipSelector(input: string, i: number): { seg: PathSegment; next: number } {
  if (input[i] === '#') {
    const m = /^#(\d+)(?:@(\d+))?/.exec(input.slice(i));
    if (!m) fail(input, 'después de «clips#» va el número del clip, por ejemplo clips#12');
    const n = Number(m[1]);
    const sel: { n: number; occ?: number } = { n };
    if (m[2] !== undefined) {
      const k = Number(m[2]);
      if (k < 1) fail(input, '«@» cuenta desde 1 (clips#34@2 es el segundo clip con el número 34)');
      if (k > 1) sel.occ = k - 1;
    }
    return { seg: sel, next: i + m[0].length };
  }
  if (input[i] === '[') {
    const { inner, next } = readBracket(input, i);
    const m = /^#(\d+)(?:[·.](\d+))?$/.exec(inner.trim());
    if (!m) fail(input, 'el clip se escribe clips#12 o clips[#12]');
    const sel: { n: number; occ?: number } = { n: Number(m[1]) };
    if (m[2] !== undefined && Number(m[2]) > 0) sel.occ = Number(m[2]);
    return { seg: sel, next };
  }
  fail(input, 'después de «clips» va #número (clips#12) o @order');
}

export function parsePathArg(raw: string): Path {
  const input = String(raw ?? '').trim();
  if (!input) fail(input, 'está vacía');
  if (input.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      fail(input, 'no es un JSON válido');
    }
    if (!Array.isArray(parsed) || parsed.length === 0) fail(input, 'el JSON debe ser una lista de segmentos');
    if (typeof parsed[0] !== 'string') fail(input, 'el primer segmento es el nombre de un campo');
    for (const seg of parsed) if (!validSegment(seg)) fail(input, `segmento no válido: ${JSON.stringify(seg)}`);
    return parsed as Path;
  }
  const first = FIRST_RE.exec(input);
  if (!first) fail(input, 'debe empezar por el nombre de un campo');
  const field = first[0];
  const path: Path = [field];
  let i = field.length;
  if (i === input.length) return path;

  if (MAP_FIELDS.has(field)) {
    if (input[i] === '[') {
      const { inner, next } = readBracket(input, i);
      if (!inner) fail(input, 'la clave está vacía');
      if (next !== input.length) fail(input, `sobra «${input.slice(next)}» (los valores de ${field} son enteros)`);
      path.push(inner);
      return path;
    }
    if (input[i] !== '.' && input[i] !== '/') fail(input, `después de ${field} va «.CLAVE» o «["CLAVE"]»`);
    const key = input.slice(i + 1);
    if (!key) fail(input, 'la clave está vacía');
    path.push(key);
    return path;
  }

  if (field === RAW_CLIPS_FIELD) {
    // The order of the entries (a reorder journals [rawClipsText, @order]; history prints it rawClipsText.@order).
    const afterSeparator = skipSeparator(input, i);
    if (afterSeparator > i && input.slice(afterSeparator) === ORDER_SEGMENT) {
      path.push(ORDER_SEGMENT);
      return path;
    }
    if (input[i] !== '[') fail(input, 'una línea se escribe rawClipsText["Image 7"] (y su orden rawClipsText.@order)');
    const { inner, next } = readBracket(input, i);
    if (!inner.trim()) fail(input, 'la etiqueta de la línea está vacía');
    if (next !== input.length) fail(input, `sobra «${input.slice(next)}»`);
    path.push({ line: inner.trim() });
    return path;
  }

  if (field === CLIPS_FIELD) {
    i = skipSeparator(input, i);
    if (input.slice(i) === ORDER_SEGMENT) {
      path.push(ORDER_SEGMENT);
      return path;
    }
    const { seg, next } = parseClipSelector(input, i);
    path.push(seg);
    i = next;
  } else if (KEYED_FIELDS.has(field)) {
    i = skipSeparator(input, i);
    if (input.slice(i) === ORDER_SEGMENT) {
      path.push(ORDER_SEGMENT);
      return path;
    }
    if (input[i] !== '[') fail(input, `un elemento se escribe ${field}[id=…]`);
    const { inner, next } = readBracket(input, i);
    const id = inner.startsWith('id=') ? inner.slice(3).replace(/^["']|["']$/g, '') : inner;
    if (!id) fail(input, 'falta el id del elemento');
    path.push({ id });
    i = next;
  } else {
    fail(input, `${field} es un valor entero: no lleva más partes`);
  }

  if (i === input.length) return path;
  i = skipSeparator(input, i);
  const { name, next } = readFieldName(input, i);
  path.push(name);
  if (next !== input.length) fail(input, `sobra «${input.slice(next)}»`);
  return path;
}

/** The CLI form of a path (the inverse of parsePathArg for paths it accepts). */
export function formatPathArg(path: ReadonlyArray<PathSegment>): string {
  if (!path.length || typeof path[0] !== 'string') return JSON.stringify(path);
  const field = path[0];
  let out = field;
  for (let i = 1; i < path.length; i++) {
    const s = path[i];
    if (typeof s === 'string') {
      if (MAP_FIELDS.has(field) && i === 1) out += /^[A-Za-z0-9_]+$/.test(s) ? `.${s}` : `[${JSON.stringify(s)}]`;
      else out += `.${s}`;
    } else if (isClipSelector(s)) {
      out += `#${s.n}${s.occ ? `@${s.occ + 1}` : ''}`;
    } else if (isLineSelector(s)) {
      out += `[${JSON.stringify(s.line)}]`;
    } else if (isIdSelector(s)) {
      out += `[id=${s.id}]`;
    } else {
      return JSON.stringify(path);
    }
  }
  return out;
}
