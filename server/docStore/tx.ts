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
import { collectionSlots, diffLeaves, getLeafValue, isPlainObject, type LeafOp } from '../../src/sync/core/leaves';
import { parsePathArg, PathSyntaxError } from '../../src/sync/core/pathParse';
import {
  fieldFamily,
  isClipSelector,
  isIdSelector,
  isLineSelector,
  ORDER_SEGMENT,
  RAW_CLIPS_FIELD,
  segmentKey,
  type Path,
} from '../../src/sync/core/paths';
import { joinRawClipsText, parseRawClipsText, splitRawLineLabel } from '../../src/sync/core/rawLines';
import {
  isServerOwnedOpPath,
  resolveClipPath,
  sameValue,
  validateGroup,
  type GroupIntent,
  type GroupReason,
} from '../../src/sync/core/validate';
import {
  applyFlowEngineDerivation,
  applyLegacySetOp,
  applyLegacyStampDerivations,
  applyMirrorDerivations,
  applySpliceOp,
  validateCrossDocOwnership,
  type ExplicitOpTouch,
  type LegacySetContext,
} from './p61Ops';
import { reapplyOps } from './reapply';

type AnyObj = Record<string, unknown>;

export interface TxOpIn {
  op: 'set' | 'del' | 'line' | 'setLine' | 'splice' | 'legacySet' | 'insert' | 'remove' | 'order';
  /** a CLI path (`clips#12.videoPrompt`) or the JSON array form */
  path: unknown;
  value?: unknown;
  /** the value the caller read (absent: say prevAbsent) */
  prev?: unknown;
  prevAbsent?: boolean;
  /** hashValue of the value the caller read */
  prevHash?: string;
  /** P7.1 `insert`: predecessor segment key in the collection (`null` = first) */
  after?: string | null;
  /** P6.1 `splice` fields */
  start?: number;
  deleteCount?: number;
  insert?: string;
  afterHash?: string;
  /** P6.1 `legacySet` source rev & copy stamp */
  srcRev?: number;
  stamp?: unknown;
}

export interface TxGroupIn {
  g?: string;
  src?: string;
  label?: string;
  intent?: GroupIntent;
  /** P6.1: auto:* groups declare the source paths they were derived from (for auto-over-user) */
  sources?: Path[];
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
  | {
      status: 'ops';
      ops: LeafOp[];
      dropped: Path[];
      noops: number;
      sentValues?: Array<{ path: Path; value: unknown }>;
      crossDocWarnings?: GroupReason[];
    }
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

/** A label as people and models write it ("**Clip 24:**", "Imagen 7 [Turn: HALF] [Motion: ACTION]:", "Clip 24 - "): never part of the prompt. */
const LOOSE_LABEL_RE = /^[\s*_#>-]*(image|imagen|clip|video)[ \t]+0*(\d+)(A|B|_END)?[ \t]*(?:(?:\[[^\]]*\]|\([^)]*\))[ \t]*)*\**[ \t]*(?::(?!\d)|[.–—-](?=[ \t]))[ \t]*\**[ \t]*/i;
/** The tags at the end of a line ("… no text. [Duration: 6s] [Model: Veo 3.1 - Lite [Lower Priority]]"). */
const END_TAGS_RE = /(?:\s*\[(?:[^[\]]|\[[^[\]]*\])*\])+\s*$/;
const TAG_RE = /\[(?:[^[\]]|\[[^[\]]*\])*\]/g;
/** The clip a text says it is for, by the label it starts with; null when it starts with none. */
function promptLabelKey(text: string): string | null {
  const m = LOOSE_LABEL_RE.exec(text.trimStart());
  return m ? `${/^i/i.test(m[1]) ? 'Image' : 'Clip'} ${Number(m[2])}${(m[3] || '').toUpperCase()}` : null;
}
/** «Image 12A» is the first picture of clip 12, a portal: its `imagePrompt`, as «Image 12» is of the others. */
const clipOfLabel = (key: string) => key.replace(/^(Image \d+)A$/, '$1');
const tagName = (tag: string) => tag.slice(1).split(/[:\]]/)[0].trim().toLowerCase();

/**
 * The line of a prompt with a new text. It keeps its own label (a plate's tag is not in the clip), unless the new text
 * brings one with a tag, and the tags at its end the new text does not name. Null when the text is another clip's.
 */
function promptLineText(line: string, key: string, value: string): string | null {
  const old = splitRawLineLabel(line);
  // one line: the page reads a prompt up to its line end
  const text = value.replace(/\s*\r?\n\s*/g, ' ').trim();
  if (!old || !text) return null;
  // ("Image 16:9 of a ship" starts with a measure, not with a label)
  const given = promptLabelKey(text) ? splitRawLineLabel(text) : null;
  if (given && clipOfLabel(given.key) !== clipOfLabel(key)) return null;
  let body = given ? given.body : text;
  if (!given) {
    const loose = LOOSE_LABEL_RE.exec(text);
    if (loose) {
      if (clipOfLabel(promptLabelKey(text) || '') !== clipOfLabel(key)) return null;
      body = text.slice(loose[0].length);
    }
  }
  body = body.trim();
  if (!body) return null;
  const has = new Set((body.match(TAG_RE) || []).map(tagName));
  const kept = (END_TAGS_RE.exec(old.body)?.[0].match(TAG_RE) || []).filter((t) => !has.has(tagName(t)));
  return [given && given.key === key && /\[/.test(given.label) ? given.label : old.label, body, ...kept].join(' ');
}

/**
 * The doc with the new prompts of some clips written in their lines of `rawClipsText` too. The page takes the clips'
 * prompts from those lines each time it recalculates Stage 6: a prompt changed only in the clip came back to the old one
 * as soon as a tab opened the documentary (22 prompts of Video 36, 12/25/2026). Only the first physical line of an entry
 * is the prompt: what follows it (a scene's title, a label this model does not know) stays. A clip without a line, or a
 * text that would change the list of lines, leaves its line as it is.
 */
function withPromptsInTheirLines(
  doc: AnyObj,
  prompts: ReadonlyMap<string, string>,
  /** the entry the caller read ('' = there was none); null = not known */
  lineAtBase: (key: string) => string | null
): { doc: AnyObj; changedMeanwhile: Array<{ key: string; current: string }> } {
  const changedMeanwhile: Array<{ key: string; current: string }> = [];
  const entries = parseRawClipsText(doc[RAW_CLIPS_FIELD]);
  if (!entries) return { doc, changedMeanwhile };
  const keys = new Set(entries.map((e) => e.key));
  const next = entries.map((e) => {
    // (a portal's «Image 12A», when there is no «Image 12»)
    const plain = clipOfLabel(e.key);
    const value = prompts.get(plain === e.key || !keys.has(plain) ? plain : e.key);
    if (value === undefined) return e;
    const nl = /\r?\n/.exec(e.text);
    const line = nl ? e.text.slice(0, nl.index) : e.text;
    const text = promptLineText(line, e.key, value);
    if (text === null || text === line) return e;
    const read = lineAtBase(e.key);
    if (read !== null && read.split(/\r?\n/)[0].trimEnd() !== line.trimEnd()) changedMeanwhile.push({ key: e.key, current: e.text });
    return { key: e.key, text: text + (nl ? e.text.slice(nl.index) : '') };
  });
  const joined = joinRawClipsText(next);
  const after = parseRawClipsText(joined);
  const same = after && after.length === entries.length && after.every((e, i) => e.key === entries[i].key);
  return { doc: same ? { ...doc, [RAW_CLIPS_FIELD]: joined } : doc, changedMeanwhile };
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

type ChangedPrompt = { path: Path; field: string; value: string };

/**
 * The doc with the time of each changed prompt, and the lines those prompts go in. The time tells a tab that still holds
 * the old prompt which of the two is newer: it is always later than the one the clip had.
 */
function withPromptTimes(doc: AnyObj, before: AnyObj, prompts: ReadonlyArray<ChangedPrompt>, said: PromptsSaid, now: number) {
  const lines = new Map<string, string>();
  let next = doc;
  for (const { path, field, value } of prompts) {
    const clips = Array.isArray(next.clips) ? (next.clips as AnyObj[]) : [];
    const n = Number((path[1] as { n?: number })?.n);
    const key = `${PROMPT_LINE[field]} ${n}`;
    // (of two clips with one number the line belongs to either: it is left alone)
    if (!said.text && !said.lines.has(key) && !said.lines.has(`${key}A`) && clips.filter((c) => Number(c?.clipNumber) === n).length === 1) lines.set(key, value);
    if (said.times.has(n)) continue;
    const at: Path = [path[0], path[1], 'promptUpdatedAt'];
    const plan = reapplyOps(next, at, Math.max(now, (Number(getLeafValue(before, at)) || 0) + 1));
    if (!('why' in plan)) next = applyOps(next, plan.ops).doc as AnyObj;
  }
  return { doc: next, lines };
}

/**
 * The ops that set some prompts of clips back, with the ones their lines and times need: without them the page put the
 * undone text back when it opened. `paths` are the ones asked for: what they name is left as they say.
 */
export function withPromptFollowers(before: AnyObj, ops: LeafOp[], paths: ReadonlyArray<Path>, now: number = Date.now()): LeafOp[] {
  const prompts: ChangedPrompt[] = ops
    .filter((o) => o.k === 'set' && o.p[0] === 'clips' && o.p.length === 3 && typeof o.nv === 'string' && PROMPT_LINE[String(o.p[2])])
    .map((o) => ({ path: o.p, field: String(o.p[2]), value: o.nv as string }));
  if (!prompts.length) return ops;
  const res = applyOps(before, ops);
  if (res.skipped.length) return ops;
  const said = promptsSaidBy([{ ops: paths.map((path) => ({ op: 'set' as const, path })) }]);
  const timed = withPromptTimes(res.doc as AnyObj, before, prompts, said, now);
  return diffLeaves(before, withPromptsInTheirLines(timed.doc, timed.lines, () => null).doc);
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
  opts: {
    prompts?: PromptsSaid;
    now?: number;
    /** P6.1: run mirror, legacy stamp, and flow engine derivations (enabled on API tx route) */
    derive?: boolean;
    /** P6.1: context for `legacySet` stale-echo filtering and per-container merges */
    legacyContext?: LegacySetContext;
    /** P6.1: all live docs for read-only cross-doc ownership validation */
    allDocs?: ReadonlyArray<AnyObj>;
    docId?: string;
    /** P6.1: effective mode for cross-doc checks (defaults to 'enforce' when omitted for direct planGroup calls) */
    crossDocMode?: 'off' | 'log' | 'enforce';
  } = {}
): GroupPlan {
  if (!group || !Array.isArray(group.ops) || !group.ops.length) return { status: 'invalid', error: 'un grupo sin operaciones' };
  const dropped: Path[] = [];
  const conflicts: TxConflict[] = [];
  const reasons = new Set<GroupReason | 'prev'>();
  const touches: ExplicitOpTouch[] = [];
  const sentValues: Array<{ path: Path; value: unknown }> = [];
  let working: AnyObj = current;
  let noops = 0;
  let changed = 0;
  // The prompts of clips this group changes
  const prompts: ChangedPrompt[] = [];
  for (let i = 0; i < group.ops.length; i++) {
    const op = group.ops[i];
    if (!op || !['set', 'del', 'line', 'setLine', 'splice', 'legacySet', 'insert', 'remove', 'order'].includes(op.op)) {
      return { status: 'invalid', error: `operación ${i}: tipo desconocido` };
    }
    const isLineOp = op.op === 'line' || op.op === 'setLine';
    let p: Path;
    try {
      p = parseTxPath(op.path);
    } catch (err) {
      return { status: 'invalid', error: `operación ${i}: ${(err as Error).message}` };
    }
    if (!p.length) return { status: 'invalid', error: `operación ${i}: ruta vacía` };
    if (isLineOp && !(p[0] === RAW_CLIPS_FIELD && p.length === 2 && isLineSelector(p[1]))) {
      return { status: 'invalid', error: `operación ${i}: una línea va en rawClipsText["Image N"]` };
    }
    if (isServerOwnedOpPath(p)) {
      dropped.push(p);
      continue;
    }
    if (op.op === 'legacySet') {
      if (p.length !== 1 || typeof p[0] !== 'string') {
        return { status: 'invalid', error: `operación ${i}: legacySet requiere una ruta de contenedor de nivel superior` };
      }
      if (!('value' in op)) return { status: 'invalid', error: `operación ${i}: falta value` };
      const leg = applyLegacySetOp(working, p[0], op.value, {
        srcRev: op.srcRev,
        stamp: op.stamp,
        intent: group.intent,
        ctx: opts.legacyContext,
      });
      if (leg.ok === false) {
        if (leg.kind === 'rejected') {
          conflicts.push({ i, path: p, current: getLeafValue(working, p), currentHash: hashValue(getLeafValue(working, p)) });
          reasons.add(leg.reason);
          continue;
        }
        return { status: 'invalid', error: `operación ${i}: ${leg.error}` };
      }
      if (sameValue(getLeafValue(working, p), getLeafValue(leg.doc, p))) {
        noops++;
        continue;
      }
      working = leg.doc;
      touches.push({ path: p, op: 'legacySet' });
      // Keep raw incoming value so `stored` reports any stale-echo/merge adjustments back to the client.
      sentValues.push({ path: p, value: op.value });
      changed++;
      continue;
    }
    // P7.1: granular collection ops (`insert`, `remove`, `order`) for `clips` and `KEYED_FIELDS`.
    if (op.op === 'insert' || op.op === 'remove' || op.op === 'order') {
      const top = typeof p[0] === 'string' ? p[0] : '';
      const fam = top ? fieldFamily(top) : 'whole';
      if (p.length !== 2 || (fam !== 'clips' && fam !== 'keyed')) {
        return { status: 'invalid', error: `operación ${i}: ${op.op} solo se admite en colecciones (clips o listas con id)` };
      }
      if (op.op === 'order') {
        if (p[1] !== ORDER_SEGMENT) {
          return { status: 'invalid', error: `operación ${i}: order requiere la ruta [colección, "@order"]` };
        }
        if (!Array.isArray(op.value) || !op.value.every((k) => typeof k === 'string')) {
          return { status: 'invalid', error: `operación ${i}: order requiere una lista de claves en value` };
        }
        const cur = getLeafValue(working, p);
        const initOrder = getLeafValue(current, p);
        touches.push({ path: p, op: 'order' });
        if (sameValue(cur, op.value)) {
          noops++;
          continue;
        }
        if (!group.force) {
          // Skeptic #1 (P07): allow prev/prevHash to match either the current working order (post earlier
          // insert/remove in this same group) OR the initial pre-group order, preventing self-conflicts
          // while still catching any concurrent reorder by another client.
          const matchesCurOrInit = (check: (v: unknown) => boolean) => check(cur) || check(initOrder);
          let expectedOk: boolean;
          if ('prev' in op || op.prevAbsent) {
            expectedOk = op.prevAbsent
              ? matchesCurOrInit((v) => v === undefined)
              : matchesCurOrInit((v) => sameValue(v, op.prev));
          } else if (typeof op.prevHash === 'string' && op.prevHash) {
            expectedOk = matchesCurOrInit((v) => hashValue(v) === op.prevHash);
          } else if (group.prevCurrent) {
            expectedOk = true;
          } else {
            const at = valueAtBase(p);
            if (!at) return { status: 'invalid', error: `operación ${i}: falta el valor leído (prev, prevHash o baseRev)` };
            expectedOk = matchesCurOrInit((v) => sameValue(v, at.value));
          }
          if (!expectedOk) {
            conflicts.push({ i, path: p, current: cur, currentHash: hashValue(cur) });
            reasons.add('prev');
            continue;
          }
        }
        const curKeys = Array.isArray(cur) ? (cur as string[]) : [];
        const nextKeys = op.value as string[];
        const isPerm =
          nextKeys.length === curKeys.length &&
          new Set(nextKeys).size === curKeys.length &&
          nextKeys.every((k) => curKeys.includes(k));
        if (!isPerm) {
          return { status: 'invalid', error: `operación ${i}: order debe contener exactamente las mismas claves actuales sin duplicados` };
        }
        const res = applyOps(working, [{ k: 'order', p, pv: cur, nv: nextKeys }]);
        if (res.skipped.length) return { status: 'invalid', error: `operación ${i}: no se pudo reordenar (${res.skipped[0].reason})` };
        working = res.doc as AnyObj;
        sentValues.push({ path: p, value: nextKeys });
        changed++;
        continue;
      }
      if (op.op === 'insert') {
        if (!isPlainObject(op.value)) {
          return { status: 'invalid', error: `operación ${i}: insert requiere un objeto en value` };
        }
        if (fam === 'clips') {
          if (!isClipSelector(p[1]) || Number((op.value as AnyObj).clipNumber) !== p[1].n) {
            return { status: 'invalid', error: `operación ${i}: insert en clips requiere selector {n} que coincida con value.clipNumber` };
          }
        } else {
          if (!isIdSelector(p[1]) || String((op.value as AnyObj).id || '') !== p[1].id) {
            return { status: 'invalid', error: `operación ${i}: insert en lista con id requiere selector {id} que coincida con value.id` };
          }
        }
        const cur = getLeafValue(working, p);
        touches.push({ path: p, op: 'insert' });
        if (cur !== undefined) {
          // Skeptic #2 (P07): an already-existing identical element is a no-op ONLY when its actual
          // predecessor position in the collection also matches the requested `after` position!
          let posMatches = op.after === undefined;
          if (!posMatches && Array.isArray(working[top])) {
            const slots = collectionSlots(top, working[top] as unknown[]);
            const targetKey = segmentKey(p[1]);
            const idx = slots ? slots.findIndex((s) => s.key === targetKey) : -1;
            const actualAfter = idx > 0 && slots ? slots[idx - 1].key : null;
            posMatches = idx >= 0 && actualAfter === op.after;
          }
          if (sameValue(cur, op.value) && posMatches) {
            noops++;
            continue;
          }
          conflicts.push({ i, path: p, current: cur, currentHash: hashValue(cur) });
          reasons.add('prev');
          continue;
        }
        const after = op.after === undefined ? null : op.after;
        if (after !== null && typeof after !== 'string') {
          return { status: 'invalid', error: `operación ${i}: after debe ser una clave de segmento o null` };
        }
        const res = applyOps(working, [{ k: 'insert', p, nv: op.value, after }]);
        if (res.skipped.length) return { status: 'invalid', error: `operación ${i}: no se pudo insertar (${res.skipped[0].reason})` };
        working = res.doc as AnyObj;
        sentValues.push({ path: p, value: op.value });
        changed++;
        continue;
      }
      // op.op === 'remove'
      if (fam === 'clips') {
        const resolvedRemove = resolveClipPath(working, p, false);
        if ('reason' in resolvedRemove) {
          reasons.add(resolvedRemove.reason);
          continue;
        }
        p = resolvedRemove.path;
      } else if (!isIdSelector(p[1])) {
        return { status: 'invalid', error: `operación ${i}: remove en lista con id requiere selector {id}` };
      }
      const cur = getLeafValue(working, p);
      touches.push({ path: p, op: 'remove' });
      if (cur === undefined) {
        noops++;
        continue;
      }
      if (!group.force) {
        let expectedOk: boolean;
        if ('prev' in op || op.prevAbsent) {
          expectedOk = op.prevAbsent ? false : sameValue(cur, op.prev);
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
      const res = applyOps(working, [{ k: 'remove', p, pv: cur, after: null }]);
      if (res.skipped.length) return { status: 'invalid', error: `operación ${i}: no se pudo eliminar (${res.skipped[0].reason})` };
      working = res.doc as AnyObj;
      sentValues.push({ path: p, value: undefined });
      changed++;
      continue;
    }
    const resolved = resolveClipPath(working, p, op.op === 'set' && p.length === 2);
    if ('reason' in resolved) {
      reasons.add(resolved.reason);
      continue;
    }
    p = resolved.path;
    const cur = getLeafValue(working, p);
    if (op.op === 'splice') {
      const sp = applySpliceOp(cur, op);
      if (sp.ok === false) {
        if (sp.kind === 'conflict') {
          conflicts.push({ i, path: p, current: sp.current, currentHash: sp.currentHash });
          reasons.add('prev');
          continue;
        }
        return { status: 'invalid', error: `operación ${i}: ${sp.error}` };
      }
      // Record explicitly requested splice field BEFORE no-op skipping so mirror contradictions are caught.
      touches.push({ path: p, op: 'splice' });
      if (sameValue(cur, sp.value)) {
        noops++;
        continue;
      }
      if (p[0] === RAW_CLIPS_FIELD && p.length === 2 && isLineSelector(p[1])) {
        try {
          working = withLine(working, (p[1] as { line: string }).line, sp.value);
        } catch (err) {
          return { status: 'invalid', error: `operación ${i}: ${(err as Error).message}` };
        }
      } else {
        const plan = reapplyOps(working, p, sp.value);
        if ('why' in plan) return { status: 'invalid', error: `operación ${i}: no se puede escribir en esa ruta (${plan.why})` };
        const res = applyOps(working, plan.ops);
        if (res.skipped.length) return { status: 'invalid', error: `operación ${i}: no se pudo aplicar` };
        working = res.doc as AnyObj;
      }
      sentValues.push({ path: p, value: sp.value });
      if (opts.prompts && p[0] === 'clips' && p.length === 3 && PROMPT_LINE[String(p[2])]) {
        const own = `${PROMPT_LINE[String(p[2])]} ${Number((p[1] as { n?: number })?.n)}`;
        const says = promptLabelKey(sp.value);
        if (says && clipOfLabel(says) !== own) return { status: 'invalid', error: `operación ${i}: el texto empieza con el rótulo «${says}» y va en «${own}»` };
        prompts.push({ path: p, field: String(p[2]), value: sp.value });
      }
      changed++;
      continue;
    }
    const target = op.op === 'del' ? undefined : op.value;
    if (op.op !== 'del' && target === undefined) return { status: 'invalid', error: `operación ${i}: falta value` };
    // Record every explicitly requested field BEFORE no-op skipping so mirror contradictions
    // (e.g. topic:"B" + TEMA_VIDEO:"A" when both are currently "A") are caught as mirror-mismatch.
    touches.push({ path: p, op: op.op });
    // (a line's own end is not part of what the caller writes)
    const sameLine = isLineOp && typeof cur === 'string' && typeof target === 'string' && cur.replace(/(\r?\n)+$/, '') === target.replace(/(\r?\n)+$/, '');
    if (sameLine || sameValue(cur, target)) {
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
    sentValues.push({ path: p, value: target });
    if (opts.prompts && op.op === 'set' && p[0] === 'clips' && p.length === 3 && typeof target === 'string' && PROMPT_LINE[String(p[2])]) {
      const own = `${PROMPT_LINE[String(p[2])]} ${Number((p[1] as { n?: number })?.n)}`;
      const says = promptLabelKey(target);
      if (says && clipOfLabel(says) !== own) return { status: 'invalid', error: `operación ${i}: el texto empieza con el rótulo «${says}» y va en «${own}»` };
      prompts.push({ path: p, field: String(p[2]), value: target });
    }
    changed++;
  }
  if (reasons.size) return { status: 'rejected', reasons: [...reasons], conflicts, dropped };
  if (!changed) return { status: 'noop', dropped };
  if (prompts.length) {
    const followed = withPromptTimes(working, current, prompts, opts.prompts || promptsSaidBy([group]), opts.now ?? Date.now());
    const lines = followed.lines;
    working = followed.doc;
    // the prompts' text the caller read, when it said which revision that was: a line changed since then is not overwritten
    const base = lines.size && !group.force && !group.prevCurrent ? valueAtBase([RAW_CLIPS_FIELD]) : null;
    const baseEntries = base ? parseRawClipsText(base.value ?? '') : null;
    const read = baseEntries ? new Map(baseEntries.map((e) => [e.key, e.text])) : null;
    const res = withPromptsInTheirLines(working, lines, (key) => (read ? read.get(key) ?? '' : null));
    if (res.changedMeanwhile.length) {
      for (const c of res.changedMeanwhile) {
        const i = group.ops.findIndex((o) => typeof o?.value === 'string' && o.value === lines.get(clipOfLabel(c.key)));
        conflicts.push({ i, path: [RAW_CLIPS_FIELD, { line: c.key }], current: c.current, currentHash: hashValue(c.current) });
      }
      return { status: 'rejected', reasons: ['prev'], conflicts, dropped };
    }
    working = res.doc;
  }
  if (opts.derive) {
    const mir = applyMirrorDerivations(current, working, touches, {
      checkConflicts: !group.force,
      index: opts.legacyContext?.index,
      docId: opts.docId,
    });
    if (mir.ok === false) {
      if (mir.reason === 'prev') {
        return {
          status: 'rejected',
          reasons: ['prev'],
          conflicts: [{ i: -1, ...mir.conflict }],
          dropped,
        };
      }
      return { status: 'rejected', reasons: [mir.reason], conflicts: [], dropped };
    }
    working = mir.doc;
    working = applyLegacyStampDerivations(current, working, touches, group.intent || {}, opts.now ?? Date.now());
    working = applyFlowEngineDerivation(current, working, touches);
  }
  const ops = diffLeaves(current, working);
  if (!ops.length) return { status: 'noop', dropped };
  const invalid = validateGroup(current, ops, group.intent || {});
  const crossDocMode = opts.crossDocMode ?? 'enforce';
  const crossDoc =
    crossDocMode !== 'off' && opts.allDocs && opts.docId
      ? validateCrossDocOwnership(opts.docId, current, working, ops, opts.allDocs)
      : [];
  const blockingReasons = crossDocMode === 'enforce' ? [...invalid, ...crossDoc] : invalid;
  const allReasons = [...new Set(blockingReasons)];
  if (allReasons.length) return { status: 'rejected', reasons: allReasons, conflicts: [], dropped };
  const crossDocWarnings = crossDocMode === 'log' && crossDoc.length ? crossDoc : undefined;
  return { status: 'ops', ops, dropped, noops, sentValues, ...(crossDocWarnings ? { crossDocWarnings } : {}) };
}

/** Same as canonicalJson for display: the CLI prints values with it. */
export function shown(v: unknown): string {
  return v === undefined ? '(sin valor)' : canonicalJson(v);
}

export { isPlainObject };
