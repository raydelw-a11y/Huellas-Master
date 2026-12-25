/**
 * P3 (design/p3-design.md §2): one transaction group planned against the current doc. Pure apart from the
 * `valueAtBase` reader the caller passes (the store's docAtRev): it never writes.
 *
 * For each op: the path is parsed and its clip selector resolved; a server-owned path is dropped (warning); an op
 * whose target equals the current value is a no-op; otherwise the value the caller had read (explicit `prev`, its
 * `prevHash`, or the value at `baseRev`) must equal the current one, else the WHOLE group is a conflict. The group's
 * leaf ops are the diff from the current doc to the doc with every op applied, then validated (locked,
 * needs-intent). The caller commits them as checked ops.
 */
import { applyOps } from '../../src/sync/core/apply';
import { canonicalJson, hashValue } from '../../src/sync/core/canonical';
import { diffLeaves, getLeafValue, isPlainObject, type LeafOp } from '../../src/sync/core/leaves';
import { parsePathArg, PathSyntaxError } from '../../src/sync/core/pathParse';
import { isLineSelector, RAW_CLIPS_FIELD, type Path } from '../../src/sync/core/paths';
import { joinRawClipsText, parseRawClipsText, splitRawLineLabel } from '../../src/sync/core/rawLines';
import {
  isServerOwnedOpPath,
  resolveClipPath,
  sameValue,
  validateGroup,
  type GroupIntent,
  type GroupReason,
} from '../../src/sync/core/validate';
import { reapplyOps } from './reapply';

type AnyObj = Record<string, unknown>;

export interface TxOpIn {
  op: 'set' | 'del' | 'line';
  /** a CLI path (`clips#12.videoPrompt`) or the JSON array form */
  path: unknown;
  value?: unknown;
  /** the value the caller read (absent: say prevAbsent) */
  prev?: unknown;
  prevAbsent?: boolean;
  /** hashValue of the value the caller read */
  prevHash?: string;
}

export interface TxGroupIn {
  g?: string;
  src?: string;
  label?: string;
  intent?: GroupIntent;
  /** no prev check (logged as override); the CLI's --force */
  force?: boolean;
  /** use the value at this moment as prev (the CLI's --prev-current) */
  prevCurrent?: boolean;
  ops: TxOpIn[];
}

export interface TxConflict {
  i: number;
  path: Path;
  current: unknown;
  currentHash: string;
}

export type GroupPlan =
  | { status: 'ops'; ops: LeafOp[]; dropped: Path[]; noops: number }
  | { status: 'noop'; dropped: Path[] }
  | { status: 'rejected'; reasons: Array<GroupReason | 'prev'>; conflicts: TxConflict[]; dropped: Path[] }
  | { status: 'invalid'; error: string };

export function parseTxPath(raw: unknown): Path {
  if (Array.isArray(raw)) return raw as Path;
  if (typeof raw === 'string') return parsePathArg(raw);
  throw new PathSyntaxError('ruta vacía o de un tipo no válido');
}

/** The doc with `rawClipsText`'s entry `key` replaced, added at the end, or removed (value undefined). */
function withLine(doc: AnyObj, key: string, value: unknown): AnyObj {
  const entries = parseRawClipsText(doc[RAW_CLIPS_FIELD] ?? '');
  if (!entries) throw new PathSyntaxError('el texto de prompts no se puede leer por líneas: usa set sobre rawClipsText entero');
  const i = entries.findIndex((e) => e.key === key);
  const next = entries.slice();
  if (value === undefined) {
    if (i >= 0) next.splice(i, 1);
  } else {
    // an entry's text carries its own line ends: a new line keeps the ending of the one it replaces
    let text = String(value);
    if (i >= 0) {
      const end = /(\r?\n)+$/.exec(next[i].text)?.[0] || '';
      next[i] = { key, text: text.replace(/(\r?\n)+$/, '') + end };
    } else {
      const last = next.length - 1;
      if (last >= 0 && !/\n$/.test(next[last].text)) next[last] = { ...next[last], text: next[last].text + '\n' };
      if (!/\n$/.test(text)) text += '\n';
      next.push({ key, text });
    }
  }
  return { ...doc, [RAW_CLIPS_FIELD]: joinRawClipsText(next) };
}

/** The line of the prompts' text each prompt of a clip is taken from. */
const PROMPT_LINE: Record<string, 'Image' | 'Clip'> = { imagePrompt: 'Image', videoPrompt: 'Clip' };

/**
 * The doc with a clip's new prompt written in its line of `rawClipsText` too. The page takes the clips' prompts from
 * those lines each time it recalculates Stage 6: a prompt changed only in the clip came back to the old one as soon as a
 * tab opened the documentary (22 prompts of Video 36, 12/25/2026). The line keeps its own label, with the plate's tag the
 * clip does not carry, unless the new text brings one. A clip without a line, or a text that would not stay one line,
 * leaves the doc as it is.
 */
function withPromptInItsLine(doc: AnyObj, clipNumber: number, field: string, value: string): AnyObj {
  const key = `${PROMPT_LINE[field]} ${clipNumber}`;
  const entries = parseRawClipsText(doc[RAW_CLIPS_FIELD]);
  const line = entries?.find((e) => e.key === key);
  const old = line && splitRawLineLabel(line.text);
  if (!entries || !line || !old || !value.trim()) return doc;
  const given = splitRawLineLabel(value.trimStart());
  if (given && given.key !== key) return doc;
  const label = given && /\[/.test(given.label) ? given.label : old.label;
  const next = withLine(doc, key, `${label} ${(given ? given.body : value).trim()}`);
  const after = parseRawClipsText(next[RAW_CLIPS_FIELD]);
  return after && after.length === entries.length ? next : doc;
}

/** What a transaction says itself, in any of its groups, about the prompts' text and the clips' times: never written for it. */
export interface PromptsSaid {
  text: boolean;
  lines: Set<string>;
  times: Set<number>;
}

export function promptsSaidBy(groups: ReadonlyArray<TxGroupIn | null | undefined>): PromptsSaid {
  const said: PromptsSaid = { text: false, lines: new Set(), times: new Set() };
  for (const op of groups.flatMap((g) => (Array.isArray(g?.ops) ? g!.ops : []))) {
    let p: Path;
    try {
      p = parseTxPath(op?.path);
    } catch {
      continue; // planGroup answers for it
    }
    if (p[0] === RAW_CLIPS_FIELD && p.length === 1) said.text = true;
    else if (p[0] === RAW_CLIPS_FIELD && isLineSelector(p[1])) said.lines.add((p[1] as { line: string }).line);
    else if (p[0] === 'clips' && p[2] === 'promptUpdatedAt') said.times.add(Number((p[1] as { n?: number })?.n));
  }
  return said;
}

/**
 * valueAtBase(path): the value the path had at the transaction's baseRev, or `null` when no baseRev was given or it
 * cannot be read exactly (then a prev is required).
 */
export function planGroup(
  current: AnyObj,
  group: TxGroupIn,
  valueAtBase: (p: Path) => { value: unknown } | null,
  /** With `prompts`, a clip's new prompt also changes its line of the prompts' text and its time, but for what the transaction
   *  says itself. Only for the edits of the API: what comes from GitHub arrives leaf by leaf, the line in its own. */
  opts: { prompts?: PromptsSaid; now?: number } = {}
): GroupPlan {
  if (!group || !Array.isArray(group.ops) || !group.ops.length) return { status: 'invalid', error: 'un grupo sin operaciones' };
  const dropped: Path[] = [];
  const conflicts: TxConflict[] = [];
  const reasons = new Set<GroupReason | 'prev'>();
  let working: AnyObj = current;
  let noops = 0;
  let changed = 0;
  // The prompts of clips this group changes
  const prompts: Array<{ path: Path; field: string; value: string }> = [];
  for (let i = 0; i < group.ops.length; i++) {
    const op = group.ops[i];
    if (!op || !['set', 'del', 'line'].includes(op.op)) return { status: 'invalid', error: `operación ${i}: tipo desconocido` };
    let p: Path;
    try {
      p = parseTxPath(op.path);
    } catch (err) {
      return { status: 'invalid', error: `operación ${i}: ${(err as Error).message}` };
    }
    if (!p.length) return { status: 'invalid', error: `operación ${i}: ruta vacía` };
    if (op.op === 'line' && !(p[0] === RAW_CLIPS_FIELD && p.length === 2 && isLineSelector(p[1]))) {
      return { status: 'invalid', error: `operación ${i}: una línea va en rawClipsText["Image N"]` };
    }
    if (isServerOwnedOpPath(p)) {
      dropped.push(p);
      continue;
    }
    const resolved = resolveClipPath(working, p, op.op === 'set' && p.length === 2);
    if ('reason' in resolved) {
      reasons.add(resolved.reason);
      continue;
    }
    p = resolved.path;
    const target = op.op === 'del' ? undefined : op.value;
    if (op.op !== 'del' && target === undefined) return { status: 'invalid', error: `operación ${i}: falta value` };
    const cur = getLeafValue(working, p);
    if (sameValue(cur, target)) {
      noops++;
      continue;
    }
    // the value the caller read
    if (!group.force) {
      let expectedOk: boolean;
      if ('prev' in op || op.prevAbsent) {
        expectedOk = op.prevAbsent ? cur === undefined : sameValue(cur, op.prev);
      } else if (typeof op.prevHash === 'string' && op.prevHash) {
        expectedOk = hashValue(cur) === op.prevHash;
      } else if (group.prevCurrent) {
        expectedOk = true;
      } else {
        const at = valueAtBase(p);
        if (!at) return { status: 'invalid', error: `operación ${i}: falta el valor leído (prev, prevHash o baseRev)` };
        expectedOk = sameValue(cur, at.value);
      }
      if (!expectedOk) {
        conflicts.push({ i, path: p, current: cur, currentHash: hashValue(cur) });
        reasons.add('prev');
        continue;
      }
    }
    // apply this op to the working doc
    if (p[0] === RAW_CLIPS_FIELD && p.length === 2 && isLineSelector(p[1])) {
      try {
        working = withLine(working, (p[1] as { line: string }).line, target);
      } catch (err) {
        return { status: 'invalid', error: `operación ${i}: ${(err as Error).message}` };
      }
    } else {
      const plan = reapplyOps(working, p, target);
      if ('why' in plan) return { status: 'invalid', error: `operación ${i}: no se puede escribir en esa ruta (${plan.why})` };
      const res = applyOps(working, plan.ops);
      if (res.skipped.length) return { status: 'invalid', error: `operación ${i}: no se pudo aplicar` };
      working = res.doc as AnyObj;
    }
    if (opts.prompts && op.op === 'set' && p[0] === 'clips' && p.length === 3 && typeof target === 'string' && PROMPT_LINE[String(p[2])]) {
      prompts.push({ path: p, field: String(p[2]), value: target });
    }
    changed++;
  }
  if (reasons.size) return { status: 'rejected', reasons: [...reasons], conflicts, dropped };
  if (!changed) return { status: 'noop', dropped };
  const said = opts.prompts || promptsSaidBy([group]);
  for (const { path, field, value } of prompts) {
    const clips = Array.isArray(working.clips) ? (working.clips as AnyObj[]) : [];
    const n = Number((path[1] as { n?: number })?.n);
    // (of two clips with one number the line belongs to either: it is left alone)
    if (!said.text && !said.lines.has(`${PROMPT_LINE[field]} ${n}`) && clips.filter((c) => Number(c?.clipNumber) === n).length === 1) {
      working = withPromptInItsLine(working, n, field, value);
    }
    // The time tells a tab that still holds the old prompt which of the two is newer
    const at: Path = [path[0], path[1], 'promptUpdatedAt'];
    if (!said.times.has(n)) {
      const before = Number(getLeafValue(current, at)) || 0;
      const plan = reapplyOps(working, at, Math.max(opts.now ?? Date.now(), before + 1));
      if (!('why' in plan)) working = applyOps(working, plan.ops).doc as AnyObj;
    }
  }
  const ops = diffLeaves(current, working);
  if (!ops.length) return { status: 'noop', dropped };
  const invalid = validateGroup(current, ops, group.intent || {});
  if (invalid.length) return { status: 'rejected', reasons: invalid, conflicts: [], dropped };
  return { status: 'ops', ops, dropped, noops };
}

/** Same as canonicalJson for display: the CLI prints values with it. */
export function shown(v: unknown): string {
  return v === undefined ? '(sin valor)' : canonicalJson(v);
}

export { isPlainObject };
