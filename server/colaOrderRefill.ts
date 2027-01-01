/**
 * Unified single-order auto-refill driven strictly by La Cola (`cola.json` `order` ascending) — Raydel 12/31/2026 07:52 AM.
 *
 * Rules enforced:
 * - ONE single source of truth: `cola.json` items with `status === 'en_cola'`, sorted strictly by `order ASC`.
 * - NEVER skips a pending Cola position just because its recipe is missing on disk: stops and reports the exact
 *   missing `#order` so Dispatchers/Viral Clips generate that recipe first.
 * - ONLY skips a position temporarily if its documentary (`docId`) already has another piece running in parallel
 *   across `FLOW / VIDS / GEMINI`, returning to it as soon as that documentary finishes.
 * - NEVER invents recipes, NEVER publishes/uploads, NEVER bypasses `format_explorer` Raydel approval,
 *   and restricts pieces with pending people scenes (`hasPeople`) to `['VIDS']` first.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EnqueueShortLaneInput, ShortLane, ShortPieceKind } from './shortLaneQueue';

export interface ColaRawEntry {
  id: string;
  order?: number;
  docId?: string;
  docLabel?: string;
  pieceType?: string;
  slotLabel?: string;
  clipId?: string;
  title?: string;
  status?: string;
}

export interface NormalizedColaPendingEntry {
  order: number;
  id: string;
  docId: string;
  docConflictReason?: string;
  docLabel: string;
  pieceKind: Exclude<ShortPieceKind, 'format_explorer'>;
  trailerSlot: number | null;
  invalidSlotReason?: string;
  clipIdHint: string;
  title: string;
}

export interface SavedDiskRecipeCandidate {
  docId: string;
  clipId?: string;
  slot?: number;
  pieceKind: ShortPieceKind;
  baseAt: number;
  label: string;
  pendingCount: number;
  hasPeoplePending: boolean;
  raydelApproved?: boolean;
  alreadyMountedForBaseAt?: boolean;
  isRunning?: boolean;
  colaIdHint?: string;
  /** Non-empty when the saved recipe on disk has contradictory/ambiguous pieceKind metadata (must fail closed, never be silently dropped!). */
  kindConflictError?: string;
  /** Non-empty when the recipe still needs a prerequisite before generation (e.g. missing initial images or unapproved POV Contemplativo groupReview). */
  notReadyReason?: string;
  /** True ONLY when the recipe has >0 real shots AND every single scene is already generated on disk (ready for montage). */
  allScenesGenerated?: boolean;
}

export interface QueuedColaBinding {
  targetBaseKey: string;
  colaId: string;
  colaOrder: number;
  allowedLanes: ShortLane[];
}

export interface ColaRefillSelectionResult {
  candidates: EnqueueShortLaneInput[];
  blockedReason: string;
  blockedEntry: NormalizedColaPendingEntry | null;
  skippedRunningDocs: Array<{ order: number; id: string; docId: string }>;
  skippedAlreadyPublished: Array<{ order: number; id: string; docId: string; title: string }>;
  /** Cola slots whose scenes are all generated on disk (0 pending, ready for montage or already mounted) — never stall generation lanes. */
  skippedReadyForMontage: Array<{ order: number; id: string; docId: string; title: string; alreadyMounted: boolean }>;
  /** Live Cola `en_cola` order by `colaId`, used to reconcile/retire stale queued items before dispatch. */
  liveColaOrdersById: Record<string, number>;
  /** Target keys (`docId~slot` or `docId#clipId`) confirmed published in `:4200`. */
  publishedTargetKeys: string[];
  /** Existing queued items matched to a live Cola slot (binds legacy queued items to colaId/colaOrder/allowedLanes). */
  queuedBindings: QueuedColaBinding[];
  /** Live expected `targetKey|baseAt` by `colaId` for resolved Cola slots, so substituted recipes/targets retire stale queued items. */
  liveColaExpectedTargetBaseById: Record<string, string>;
  /** First valid pending Cola order (free doc) that was NOT enqueued because `remainingLanes` ran out (prevents #19 jumping #18). */
  firstUnqueuedPendingOrder: number | null;
}

const KNOWN_DOC_PREFIX_MAP: ReadonlyArray<{ codeRe: RegExp; nameRe: RegExp; docId: string }> = [
  { codeRe: /\bep07\b/i, nameRe: /\b(?:tsunami\s*2004|tsunami2004)\b/i, docId: 'doc-1798053715725-3e1a' },
  { codeRe: /\bep02\b/i, nameRe: /\bmariel\b/i, docId: 'texto-mariel' },
  { codeRe: /\bep04\b/i, nameRe: /\balcatraz\b/i, docId: 'texto-alcatraz' },
  { codeRe: /\bep05\b/i, nameRe: /\b(?:normand[ií]a|normandy)\b/i, docId: 'texto-normandia' },
  { codeRe: /\bv15\b/i, nameRe: /\bkrakatoa\b/i, docId: 'doc-1797190220439-beac' },
  { codeRe: /\bv16\b/i, nameRe: /\btitanic\b/i, docId: 'doc-1797014275797-0d88' },
  { codeRe: /\bv33\b/i, nameRe: /\b(?:flota\s+de\s+indias|san\s+jos[eé]|cartagena)\b/i, docId: 'doc-1796304464154-ixuz' },
  { codeRe: /\bv35\b/i, nameRe: /\b(?:flota\s*1715|1715)\b/i, docId: 'doc-1797317860301-2lxy' },
  { codeRe: /\bv31\b/i, nameRe: /\bempire\s+state\b/i, docId: 'doc-1795401867074-v32r' },
];

/**
 * Maps a `texto-*` text-source id or folder name (e.g. `texto-ep-02-video-mariel-1980`,
 * `texto-ep-04-alcatraz-1962`, `texto-ep-05-de-normandia-a-paris-1944`) to its canonical
 * Cola docId alias (`texto-mariel`, `texto-alcatraz`, `texto-normandia`) when uniquely matched.
 * Non-`texto-*` ids or unmatched/ambiguous ids are returned unchanged.
 */
export function resolveCanonicalTextSourceAlias(rawDirOrDocId: string): string {
  const raw = String(rawDirOrDocId || '').trim();
  if (!/^texto-/i.test(raw)) return raw;
  const normalized = raw.replace(/[-_]+/g, ' ');
  const hits = new Set<string>();
  for (const rule of KNOWN_DOC_PREFIX_MAP) {
    if (!rule.docId.startsWith('texto-')) continue;
    if (rule.docId === raw || rule.codeRe.test(normalized) || rule.nameRe.test(normalized)) {
      hits.add(rule.docId);
    }
  }
  return hits.size === 1 ? [...hits][0] : raw;
}

export function isCanonicalTextSourceAlias(docId: string): boolean {
  const raw = String(docId || '').trim();
  return KNOWN_DOC_PREFIX_MAP.some((r) => r.docId.startsWith('texto-') && r.docId === raw);
}

/**
 * Lists matching `originals/` subdirectories for `docId`.
 * - Exact non-alias IDs (e.g. `texto-ep-02-video-mariel-1980-2`, `doc-...`) strictly return ONLY their own folder (Skeptic R1 #1).
 * - Canonical aliases (`texto-mariel`, `texto-alcatraz`, `texto-normandia`) also include `texto-*` folders that uniquely map to that alias.
 */
export function listMatchingOriginalDirsInRoot(originalsDir: string, docId: string): string[] {
  const safe = String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const out: string[] = [];
  const seen = new Set<string>();
  const addDir = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) out.push(resolved);
    } catch {}
  };
  addDir(path.join(originalsDir, safe));
  if (isCanonicalTextSourceAlias(docId) && fs.existsSync(originalsDir)) {
    try {
      for (const name of fs.readdirSync(originalsDir).sort()) {
        if (!/^texto-/i.test(name)) continue;
        if (resolveCanonicalTextSourceAlias(name) === docId) {
          addDir(path.join(originalsDir, name));
        }
      }
    } catch {}
  }
  return out;
}

/**
 * Resolves a viral original JSON path safely under `originalsDir` (Skeptic R1 #1/#2).
 * - Exact non-alias IDs always use strictly their own folder (never cross-source fallback).
 * - Canonical aliases (`texto-mariel`, etc.) resolve across matching `texto-*` folders ONLY when strictly 1 match exists;
 *   if >1 match exists, returns `{ ok: false, ambiguous: true }` so neither reads nor writes ever guess or overwrite.
 */
export function resolveViralOriginalFileInRoot(
  originalsDir: string,
  docId: string,
  fileName: string
): { ok: true; filePath: string; sourceDirName: string } | { ok: false; ambiguous: true; matches: string[] } {
  const safeDoc = String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const direct = path.join(originalsDir, safeDoc, fileName);
  if (!isCanonicalTextSourceAlias(docId)) {
    return { ok: true, filePath: direct, sourceDirName: safeDoc };
  }
  // For canonical aliases (`texto-mariel`, etc.), ALWAYS count across ALL matching dirs (including direct alias dir!)
  // so coexisting alias + full-source files NEVER silently overwrite (Skeptic R2 #1).
  const hits = listMatchingOriginalDirsInRoot(originalsDir, docId)
    .map((dir) => ({ filePath: path.join(dir, fileName), sourceDirName: path.basename(dir) }))
    .filter((h) => fs.existsSync(h.filePath));
  if (hits.length === 1) {
    return { ok: true, filePath: hits[0].filePath, sourceDirName: hits[0].sourceDirName };
  }
  if (hits.length > 1) {
    return { ok: false, ambiguous: true, matches: hits.map((h) => h.filePath) };
  }
  return { ok: true, filePath: direct, sourceDirName: safeDoc };
}

export function resolveColaDocIdDetailed(
  entry: Pick<ColaRawEntry, 'id' | 'docId' | 'docLabel' | 'title'>,
  knownDocIds?: ReadonlySet<string>
): { docId: string; conflictReason?: string } {
  const isKnown = (id: string) => !knownDocIds || knownDocIds.size === 0 || knownDocIds.has(id);
  const raw = String(entry.docId || '').trim();
  const idAndLabel = `${entry.id || ''} ${entry.docLabel || ''}`;

  // 1. Check explicit documentary codes (`v35`, `v33`, `ep07`, etc.) in `id` + `docLabel`
  const codeHits = new Set<string>();
  for (const rule of KNOWN_DOC_PREFIX_MAP) {
    if (rule.codeRe.test(idAndLabel) && isKnown(rule.docId)) codeHits.add(rule.docId);
  }
  if (codeHits.size > 1) {
    return { docId: '', conflictReason: `Códigos de documental contradictorios en id/etiqueta (${[...codeHits].join(', ')}).` };
  }
  const codeDoc = codeHits.size === 1 ? [...codeHits][0] : '';

  if (raw && isKnown(raw)) {
    if (codeDoc && codeDoc !== raw) {
      return { docId: '', conflictReason: `docId (${raw}) contradice el código del puesto (${codeDoc}).` };
    }
    return { docId: raw };
  }
  if (codeDoc) return { docId: codeDoc };

  // 2. Match documentary names strictly in `id` + `docLabel` (NOT `title`, so a v35 title mentioning Cartagena never hits v33!)
  const labelNameHits = new Set<string>();
  for (const rule of KNOWN_DOC_PREFIX_MAP) {
    if (rule.nameRe.test(idAndLabel) && isKnown(rule.docId)) labelNameHits.add(rule.docId);
  }
  if (labelNameHits.size === 1) return { docId: [...labelNameHits][0] };
  if (labelNameHits.size > 1) {
    return { docId: '', conflictReason: `Referencias contradictorias de documental en etiqueta (${[...labelNameHits].join(', ')}).` };
  }

  // 3. Fallback to `title` only if `id`+`docLabel` had zero matches, failing CLOSED on ambiguity
  const titleText = String(entry.title || '');
  const titleHits = new Set<string>();
  for (const rule of KNOWN_DOC_PREFIX_MAP) {
    if ((rule.codeRe.test(titleText) || rule.nameRe.test(titleText)) && isKnown(rule.docId)) titleHits.add(rule.docId);
  }
  if (titleHits.size === 1) return { docId: [...titleHits][0] };
  if (titleHits.size > 1) {
    return { docId: '', conflictReason: `Referencias contradictorias de documental en título (${[...titleHits].join(', ')}).` };
  }
  return { docId: raw };
}

export function resolveColaDocId(
  entry: Pick<ColaRawEntry, 'id' | 'docId' | 'docLabel' | 'title'>,
  knownDocIds?: ReadonlySet<string>
): string {
  return resolveColaDocIdDetailed(entry, knownDocIds).docId;
}

export function inferColaPieceKindAndSlot(entry: Pick<ColaRawEntry, 'id' | 'pieceType' | 'slotLabel' | 'title'>): {
  pieceKind: Exclude<ShortPieceKind, 'format_explorer'>;
  trailerSlot: number | null;
  invalidSlotReason?: string;
} {
  const pType = String(entry.pieceType || '').trim().toLowerCase();
  const sLabel = String(entry.slotLabel || '').trim();
  const id = String(entry.id || '').trim();
  const combo = `${id} ${sLabel} ${entry.title || ''}`;
  const labelSlotMatch = sLabel.match(/\btr[aá]iler\s*(\d+)\b/i);
  const idSlotMatch = id.match(/-t(\d+)(?:-|$)/i);
  if (pType === 'trailer' || /\btr[aá]iler\b/i.test(sLabel) || Boolean(idSlotMatch)) {
    const labelSlot = labelSlotMatch ? Number(labelSlotMatch[1]) : null;
    const idSlot = idSlotMatch ? Number(idSlotMatch[1]) : null;
    if (labelSlot !== null && (!Number.isInteger(labelSlot) || labelSlot < 1 || labelSlot > 5)) {
      return { pieceKind: 'trailer', trailerSlot: null, invalidSlotReason: `Número de tráiler fuera de rango 1..5 en etiqueta («${sLabel}»).` };
    }
    if (idSlot !== null && (!Number.isInteger(idSlot) || idSlot < 1 || idSlot > 5)) {
      return { pieceKind: 'trailer', trailerSlot: null, invalidSlotReason: `Número de tráiler fuera de rango 1..5 en id («${id}»).` };
    }
    if (labelSlot !== null && idSlot !== null && labelSlot !== idSlot) {
      return {
        pieceKind: 'trailer',
        trailerSlot: null,
        invalidSlotReason: `Número de tráiler contradictorio entre id (T${idSlot}) y etiqueta (T${labelSlot}).`,
      };
    }
    const resolved = labelSlot ?? idSlot;
    if (resolved === null) {
      return { pieceKind: 'trailer', trailerSlot: null, invalidSlotReason: `Falta número de tráiler verificable en «${id}».` };
    }
    return { pieceKind: 'trailer', trailerSlot: resolved };
  }
  if (/\bpov\b/i.test(sLabel) || /\bpov[-_\s]/i.test(combo)) {
    return { pieceKind: 'pov_contemplative', trailerSlot: null };
  }
  if (/\bdid\s+you\s+know\b/i.test(combo) || /-dyk(?:-|$)/i.test(id)) {
    return { pieceKind: 'did_you_know', trailerSlot: null };
  }
  return { pieceKind: 'viral_clip', trailerSlot: null };
}

/**
 * Deterministically resolves the `ShortPieceKind` of a saved viral original JSON on disk.
 * - Fails closed if `rootKind` and `recipeKind` disagree.
 * - Uses explicit `rootKind || recipeKind` when recorded.
 * - Otherwise infers `pov_contemplative` or `did_you_know` from unambiguous `clipId` tokens
 *   (e.g. `vc-pov-havana-1715`, `v31-dyk-1`), failing closed if both tokens appear.
 */
export function inferDiskOriginalPieceKind(
  clipId: string,
  rootKindRaw?: string | null,
  recipeKindRaw?: string | null
): { ok: true; pieceKind: ShortPieceKind } | { ok: false; error: string } {
  const rootKind = String(rootKindRaw || '').trim();
  const recipeKind = String(recipeKindRaw || '').trim();
  if (rootKind && recipeKind && rootKind !== recipeKind) {
    return {
      ok: false,
      error: `La receta en disco tiene tipos contradictorios (${rootKind} vs ${recipeKind}): se detiene.`,
    };
  }
  const explicit = rootKind || recipeKind;
  if (explicit) {
    return { ok: true, pieceKind: explicit as ShortPieceKind };
  }
  const cid = String(clipId || '').trim();
  const isPov = /(?:^|[-_])pov(?:[-_]|$)/i.test(cid);
  const isDyk = /(?:^|[-_])(?:dyk|did[_-]?you[_-]?know)(?:[-_]|$)/i.test(cid);
  if (isPov && isDyk) {
    return {
      ok: false,
      error: `clipId «${cid}» contiene tokens contradictorios de POV y Did You Know: se detiene.`,
    };
  }
  if (isPov) return { ok: true, pieceKind: 'pov_contemplative' };
  if (isDyk) return { ok: true, pieceKind: 'did_you_know' };
  return { ok: true, pieceKind: 'viral_clip' };
}

export function parseColaPendingItemsDetailed(
  rawItems: readonly ColaRawEntry[],
  knownDocIds?: ReadonlySet<string>
): { items: NormalizedColaPendingEntry[]; invalidEnColaReasons: string[] } {
  const out: NormalizedColaPendingEntry[] = [];
  const invalidEnColaReasons: string[] = [];
  const seenOrders = new Map<number, string>();
  const seenIds = new Set<string>();
  const arr = Array.isArray(rawItems) ? rawItems : [];
  for (let idx = 0; idx < arr.length; idx++) {
    const it = arr[idx];
    if (!it || typeof it !== 'object') continue;
    if (String(it.status || '').trim().toLowerCase() !== 'en_cola') continue;
    const order = Number(it.order);
    const id = String(it.id || '').trim();
    if (!id) {
      invalidEnColaReasons.push(`Fila en_cola #${idx} sin id válido.`);
      continue;
    }
    if (!Number.isInteger(order) || order <= 0) {
      invalidEnColaReasons.push(`Fila en_cola «${id}» sin número de orden válido (${String(it.order)}).`);
      continue;
    }
    if (seenOrders.has(order)) {
      invalidEnColaReasons.push(`Orden duplicado #${order} en filas en_cola («${seenOrders.get(order)}» y «${id}»).`);
      continue;
    }
    if (seenIds.has(id)) {
      invalidEnColaReasons.push(`Id duplicado «${id}» en filas en_cola.`);
      continue;
    }
    seenOrders.set(order, id);
    seenIds.add(id);
    const { docId, conflictReason: docConflictReason } = resolveColaDocIdDetailed(it, knownDocIds);
    const { pieceKind, trailerSlot, invalidSlotReason } = inferColaPieceKindAndSlot(it);
    out.push({
      order,
      id,
      docId,
      ...(docConflictReason ? { docConflictReason } : {}),
      docLabel: String(it.docLabel || '').trim(),
      pieceKind,
      trailerSlot,
      ...(invalidSlotReason ? { invalidSlotReason } : {}),
      clipIdHint: String(it.clipId || '').trim(),
      title: String(it.title || id).trim(),
    });
  }
  out.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
  return { items: out, invalidEnColaReasons };
}

export function parseColaPendingItems(
  rawItems: readonly ColaRawEntry[],
  knownDocIds?: ReadonlySet<string>
): NormalizedColaPendingEntry[] {
  return parseColaPendingItemsDetailed(rawItems, knownDocIds).items;
}

function recipeTargetKey(r: Pick<SavedDiskRecipeCandidate, 'docId' | 'clipId' | 'slot'>): string {
  if (r.clipId) return `${r.docId}#${r.clipId}`;
  return `${r.docId}~${r.slot || 1}`;
}

// Skeptic R2 #2 & #4 + R3 #1: Resolve recipe IDENTITY across the FULL disk inventory FIRST (before checking pendingCount,
// running, mounted, or existingTargetBaseKeys), reject contradictory `colaIdHint`, check published status on the
// resolved identity even when `pendingCount === 0`, distinguish already-queued from cancelled/needs_attention,
// and ONLY THEN verify availability!
function resolveAndCheckDiskRecipe(
  entry: NormalizedColaPendingEntry,
  recipes: readonly SavedDiskRecipeCandidate[],
  queuedTargetBaseKeys: ReadonlySet<string>,
  blockedTargetBaseKeys: ReadonlySet<string>,
  publishedSet: ReadonlySet<string>,
  blockedReasonByTbKey?: Readonly<Record<string, 'needs_attention' | 'cancelled_by_raydel' | 'cancelled_unknown'>>
):
  | { status: 'matched'; recipe: SavedDiskRecipeCandidate }
  | { status: 'already_queued'; recipe: SavedDiskRecipeCandidate }
  | { status: 'already_published' }
  | { status: 'ready_for_montage'; recipe: SavedDiskRecipeCandidate; alreadyMounted: boolean }
  | { status: 'missing' | 'ambiguous' | 'unavailable'; detail: string } {
  // Skeptic R1 #1 + R2 #2 (disk-kind-infer): check conflicting recipes explicitly linked to THIS slot first,
  // without letting an unrelated conflict belonging to another `colaIdHint` paralyze an exact match!
  const allForDoc = recipes.filter((r) => r && r.docId === entry.docId);
  const directConflict = allForDoc.find(
    (r) =>
      Boolean(r.kindConflictError) &&
      ((r.colaIdHint && r.colaIdHint === entry.id) || (entry.clipIdHint && r.clipId && r.clipId === entry.clipIdHint))
  );
  if (directConflict?.kindConflictError) {
    return { status: 'ambiguous', detail: directConflict.kindConflictError };
  }

  const allForDocKind = allForDoc.filter((r) => r.pieceKind === entry.pieceKind && !r.kindConflictError);

  const checkResolved = (
    recipe: SavedDiskRecipeCandidate
  ):
    | { status: 'matched'; recipe: SavedDiskRecipeCandidate }
    | { status: 'already_queued'; recipe: SavedDiskRecipeCandidate }
    | { status: 'already_published' }
    | { status: 'ready_for_montage'; recipe: SavedDiskRecipeCandidate; alreadyMounted: boolean }
    | { status: 'unavailable'; detail: string } => {
    if (recipe.colaIdHint && recipe.colaIdHint !== entry.id) {
      return {
        status: 'unavailable',
        detail: `La receta en disco pertenece a otro puesto de la Cola («${recipe.colaIdHint}», no «${entry.id}»).`,
      };
    }
    if (publishedSet.has(recipeTargetKey(recipe))) {
      return { status: 'already_published' };
    }
    if (recipe.isRunning) {
      return { status: 'unavailable', detail: 'La receta ya está corriendo en otra vía.' };
    }
    // Skeptic R1 #2: check alreadyMountedForBaseAt BEFORE notReadyReason so a POV already mounted via manual warn override never blocks #19!
    if (recipe.alreadyMountedForBaseAt) {
      return { status: 'ready_for_montage', recipe, alreadyMounted: true };
    }
    if (recipe.notReadyReason) {
      return { status: 'unavailable', detail: recipe.notReadyReason };
    }
    if (!(Number(recipe.baseAt) > 0)) {
      return { status: 'unavailable', detail: 'La receta no tiene marca de versión válida.' };
    }
    if (recipe.allScenesGenerated === true && !(Number(recipe.pendingCount) > 0)) {
      return { status: 'ready_for_montage', recipe, alreadyMounted: false };
    }
    if (!(Number(recipe.pendingCount) > 0)) {
      return { status: 'unavailable', detail: 'La receta no tiene escenas válidas para generar.' };
    }
    if (recipe.pieceKind === 'format_explorer' && recipe.raydelApproved !== true) {
      return { status: 'unavailable', detail: 'format_explorer requiere aprobación explícita de Raydel.' };
    }
    const tbKey = `${recipeTargetKey(recipe)}|${Number(recipe.baseAt)}`;
    if (queuedTargetBaseKeys.has(tbKey)) {
      return { status: 'already_queued', recipe };
    }
    if (blockedTargetBaseKeys.has(tbKey)) {
      const kind = blockedReasonByTbKey?.[tbKey];
      const detail =
        kind === 'cancelled_by_raydel'
          ? 'Esta receta/versión fue cancelada manualmente por Raydel.'
          : kind === 'cancelled_unknown'
            ? 'Esta receta/versión quedó cancelada previamente (revisa el estado antes de reencolar).'
            : 'Esta receta/versión requiere atención (falló un intento previo; revisa el error en la cola).';
      return { status: 'unavailable', detail };
    }
    return { status: 'matched', recipe };
  };

  if (entry.pieceKind === 'trailer') {
    if (!Number.isInteger(entry.trailerSlot) || (entry.trailerSlot as number) < 1) {
      return { status: 'ambiguous', detail: entry.invalidSlotReason || 'Falta número de tráiler.' };
    }
    const hits = allForDocKind.filter((r) => Number(r.slot) === Number(entry.trailerSlot));
    if (hits.length === 1) return checkResolved(hits[0]);
    if (hits.length > 1) return { status: 'ambiguous', detail: `Hay ${hits.length} recetas de Tráiler ${entry.trailerSlot} en disco.` };
    // Text-source trailers saved in originals/ carry `pieceKind: 'trailer'`, `clipId`, and explicit `colaIdHint` with NO numeric `slot` (Skeptic R1 #3)
    const byColaId = allForDocKind.filter(
      (r) =>
        r.slot === undefined &&
        Boolean(r.clipId) &&
        /^texto-/i.test(String(r.docId || '')) &&
        r.colaIdHint &&
        r.colaIdHint === entry.id
    );
    if (byColaId.length === 1) return checkResolved(byColaId[0]);
    if (byColaId.length > 1) {
      return { status: 'ambiguous', detail: `Hay ${byColaId.length} recetas de Tráiler marcadas con colaId «${entry.id}».` };
    }
    return { status: 'missing', detail: `Sin receta guardada para Tráiler ${entry.trailerSlot}.` };
  }

  if (entry.clipIdHint) {
    const exact = allForDocKind.filter((r) => r.clipId === entry.clipIdHint);
    if (exact.length === 1) return checkResolved(exact[0]);
    if (exact.length > 1) return { status: 'ambiguous', detail: `Hay ${exact.length} recetas duplicadas para clipId «${entry.clipIdHint}».` };
    return {
      status: 'missing',
      detail: `Sin receta exacta para clipId «${entry.clipIdHint}» (no se sustituye por otro clip).`,
    };
  }

  const byColaId = allForDocKind.filter((r) => r.colaIdHint && r.colaIdHint === entry.id);
  if (byColaId.length === 1) return checkResolved(byColaId[0]);
  if (byColaId.length > 1) {
    return { status: 'ambiguous', detail: `Hay ${byColaId.length} recetas ambiguas marcadas con colaId «${entry.id}».` };
  }

  if (entry.pieceKind === 'viral_clip') {
    return {
      status: 'ambiguous',
      detail: `El puesto viral «${entry.id}» no tiene clipId ni colaId vinculado a una receta en disco (no se elige otro viral al azar).`,
    };
  }

  // Singleton kinds (pov_contemplative / did_you_know): check uniqueness across ALL recipes of that kind on disk (even unavailable ones!)
  // Also fail closed if an UNLINKED conflicting recipe exists on this doc (since it could be the intended singleton!).
  const unlinkedConflict = allForDoc.find((r) => Boolean(r.kindConflictError) && !r.colaIdHint);
  if (unlinkedConflict?.kindConflictError) {
    return { status: 'ambiguous', detail: unlinkedConflict.kindConflictError };
  }
  const unlinkedOrAll = allForDocKind.filter((r) => Boolean(r.clipId));
  if (unlinkedOrAll.length === 1) return checkResolved(unlinkedOrAll[0]);
  if (unlinkedOrAll.length > 1) {
    return {
      status: 'ambiguous',
      detail: `Hay ${unlinkedOrAll.length} recetas de ${entry.pieceKind} en disco para ${entry.docId} sin colaId explícito.`,
    };
  }
  return { status: 'missing', detail: `Sin receta guardada para ${entry.pieceKind}.` };
}

/**
 * Selects candidates to fill `freeLanes` STRICTLY in ascending Cola `order` without skipping any pending position
 * whose documentary is free. Only skips a position temporarily when its `docId` already has another piece running
 * (or already picked in this batch).
 */
export function selectNextFromColaOrder(input: {
  colaPending: readonly NormalizedColaPendingEntry[];
  diskRecipes: readonly SavedDiskRecipeCandidate[];
  freeLanes: readonly ShortLane[];
  runningDocIds: ReadonlySet<string>;
  /** Keys (`targetKey|baseAt`) currently in `queued` status (ready to run — must NOT self-block or duplicate!). */
  queuedTargetBaseKeys?: ReadonlySet<string>;
  /** Keys (`targetKey|baseAt`) in `running`, `needs_attention`, or `cancelled` status. */
  existingTargetBaseKeys: ReadonlySet<string>;
  /** Exact reason each blocked key cannot be auto-refilled (prevents falsely attributing `needs_attention` to Raydel). */
  blockedReasonByTbKey?: Readonly<Record<string, 'needs_attention' | 'cancelled_by_raydel' | 'cancelled_unknown'>>;
  /** Target keys (`docId~slot` for trailers, `docId#clipId` for virals) already marked published in `:4200`. */
  publishedTargetKeys?: ReadonlySet<string>;
  /** Lanes currently paused. */
  pausedLanes?: ReadonlySet<ShortLane>;
  /** True ONLY when VIDS is paused specifically due to daily quota exhaustion (never on manual pause). */
  vidsQuotaExhausted?: boolean;
  /** Rerouted `allowedLanes` for queued items whose lanes were explicitly/auto-overridden (`targetKey|baseAt -> lanes`). */
  reroutedAllowedLanesByTbKey?: Readonly<Record<string, ShortLane[]>>;
}): ColaRefillSelectionResult {
  const candidates: EnqueueShortLaneInput[] = [];
  const skippedRunningDocs: Array<{ order: number; id: string; docId: string }> = [];
  const skippedAlreadyPublished: Array<{ order: number; id: string; docId: string; title: string }> = [];
  const skippedReadyForMontage: Array<{ order: number; id: string; docId: string; title: string; alreadyMounted: boolean }> = [];
  const queuedBindings: QueuedColaBinding[] = [];
  const liveColaExpectedTargetBaseById: Record<string, string> = {};
  const remainingLanes = new Set<ShortLane>(input.freeLanes);
  const busyDocs = new Set<string>(input.runningDocIds);
  const queuedSet = new Set<string>(input.queuedTargetBaseKeys || []);
  const blockedSet = new Set<string>(input.existingTargetBaseKeys);
  const pausedSet = input.pausedLanes || new Set<ShortLane>();
  const vidsQuotaExhausted = input.vidsQuotaExhausted === true;
  const reroutedMap = input.reroutedAllowedLanesByTbKey || {};
  const allowedLanesForRecipe = (recipe: SavedDiskRecipeCandidate, tbKey?: string): ShortLane[] => {
    if (tbKey && Array.isArray(reroutedMap[tbKey]) && reroutedMap[tbKey].length > 0) {
      return [...reroutedMap[tbKey]];
    }
    if (recipe.hasPeoplePending) {
      // Raydel & Despachador (12/31 6:06–6:07 PM): when VIDS monthly quota is exhausted, route people scenes
      // automatically to FLOW (Lower Priority 0 cr first, <= 24 cr cap) or GEMINI (0 cr) — never on manual pause!
      return vidsQuotaExhausted ? ['FLOW', 'GEMINI'] : ['VIDS'];
    }
    const freeFirst: ShortLane[] = (['FLOW', 'VIDS', 'GEMINI'] as ShortLane[]).filter((l) => !pausedSet.has(l));
    return freeFirst.length > 0 ? freeFirst : ['FLOW', 'VIDS', 'GEMINI'];
  };
  for (const qk of queuedSet) blockedSet.delete(qk);
  const publishedSet = input.publishedTargetKeys || new Set<string>();
  const liveColaOrdersById: Record<string, number> = {};
  for (const e of input.colaPending) liveColaOrdersById[e.id] = e.order;

  // Skeptic R7 #1 + R8 #1: Reconcile publication status, expected targetBaseKey, legacy bindings, AND first blocked
  // free-doc slot across ALL `colaPending` entries BEFORE limiting candidate selection by `remainingLanes.size`
  // (so a substituted/published/unresolved #18 retires stale items AND sets the barrier even if only 1 lane was free
  // for #17 and a second lane frees up mid-tick!).
  const preBusyDocs = new Set<string>(input.runningDocIds);
  let preBlockedEntry: NormalizedColaPendingEntry | null = null;
  let preBlockedReason = '';
  const preMatchedUnqueuedOrders: Array<{ order: number; id: string; docId: string }> = [];
  for (const entry of input.colaPending) {
    if (!entry.docId) {
      if (!preBlockedEntry) {
        preBlockedEntry = entry;
        preBlockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}): ${entry.docConflictReason || 'no tiene docId resuelto.'} No se salta de puesto.`;
      }
      continue;
    }
    if (entry.invalidSlotReason) {
      if (!preBlockedEntry && !preBusyDocs.has(entry.docId)) {
        preBlockedEntry = entry;
        preBlockedReason = `El puesto #${entry.order} de la Cola (${entry.id}): ${entry.invalidSlotReason} No se salta de puesto.`;
      }
      continue;
    }
    const exactPubKey =
      entry.pieceKind === 'trailer' && entry.trailerSlot !== null
        ? `${entry.docId}~${entry.trailerSlot}`
        : entry.clipIdHint
          ? `${entry.docId}#${entry.clipIdHint}`
          : '';
    if (exactPubKey && publishedSet.has(exactPubKey)) {
      delete liveColaOrdersById[entry.id];
      continue;
    }
    const preMatch = resolveAndCheckDiskRecipe(
      entry,
      input.diskRecipes,
      queuedSet,
      blockedSet,
      publishedSet,
      input.blockedReasonByTbKey
    );
    if (preMatch.status === 'already_published' || preMatch.status === 'ready_for_montage') {
      delete liveColaOrdersById[entry.id];
      continue;
    }
    if (preMatch.status === 'matched' || preMatch.status === 'already_queued') {
      const tbKey = `${recipeTargetKey(preMatch.recipe)}|${Number(preMatch.recipe.baseAt)}`;
      liveColaExpectedTargetBaseById[entry.id] = tbKey;
      const docWasFree = !preBusyDocs.has(entry.docId);
      preBusyDocs.add(entry.docId);
      if (preMatch.status === 'already_queued') {
        const allowedLanes = allowedLanesForRecipe(preMatch.recipe, tbKey);
        queuedBindings.push({
          targetBaseKey: tbKey,
          colaId: entry.id,
          colaOrder: entry.order,
          allowedLanes,
        });
      } else if (docWasFree) {
        // Skeptic R11 #1: only track unqueued slots whose doc is genuinely FREE (not already running or reserved by an earlier slot!)
        preMatchedUnqueuedOrders.push({ order: entry.order, id: entry.id, docId: entry.docId });
      }
      continue;
    }
    // Skeptic R8 #1 + R9 #1: Only retire a queued item when target substitution is CONFIRMED (`target:<exactPubKey>`).
    // If the same target's recipe is temporarily missing/unavailable, suspend via `preBlockedEntry` WITHOUT cancelling!
    if (exactPubKey) {
      liveColaExpectedTargetBaseById[entry.id] = `target:${exactPubKey}`;
    }
    if (!preBlockedEntry && !preBusyDocs.has(entry.docId)) {
      preBlockedEntry = entry;
      preBlockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}): ${preMatch.detail} No se salta de puesto.`;
    }
  }

  let blockedReason = '';
  let blockedEntry: NormalizedColaPendingEntry | null = null;

  for (const entry of input.colaPending) {
    if (remainingLanes.size === 0) break;
    if (!entry.docId) {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}): ${entry.docConflictReason || 'no tiene docId resuelto.'} No se salta de puesto.`;
      break;
    }
    if (entry.invalidSlotReason) {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id}): ${entry.invalidSlotReason} No se salta de puesto.`;
      break;
    }
    // Never launch or stall on a piece already marked published in `:4200` (e.g. #17 v33-t3-pov published 12/20/2026)
    const exactPubKey =
      entry.pieceKind === 'trailer' && entry.trailerSlot !== null
        ? `${entry.docId}~${entry.trailerSlot}`
        : entry.clipIdHint
          ? `${entry.docId}#${entry.clipIdHint}`
          : '';
    if (exactPubKey && publishedSet.has(exactPubKey)) {
      // Skeptic R6 #1: remove published Cola slot from liveColaOrdersById so any stale/substituted queued item for this colaId is retired!
      delete liveColaOrdersById[entry.id];
      skippedAlreadyPublished.push({ order: entry.order, id: entry.id, docId: entry.docId, title: entry.title });
      continue;
    }
    if (busyDocs.has(entry.docId)) {
      skippedRunningDocs.push({ order: entry.order, id: entry.id, docId: entry.docId });
      continue;
    }

    const match = resolveAndCheckDiskRecipe(
      entry,
      input.diskRecipes,
      queuedSet,
      blockedSet,
      publishedSet,
      input.blockedReasonByTbKey
    );
    if (match.status === 'already_published') {
      // Skeptic R6 #1: remove published Cola slot from liveColaOrdersById so any stale/substituted queued item for this colaId is retired!
      delete liveColaOrdersById[entry.id];
      skippedAlreadyPublished.push({ order: entry.order, id: entry.id, docId: entry.docId, title: entry.title });
      continue;
    }
    if (match.status === 'ready_for_montage') {
      // All scenes are already generated on disk (ready for montage or already mounted): never stall FLOW/VIDS/GEMINI!
      delete liveColaOrdersById[entry.id];
      skippedReadyForMontage.push({
        order: entry.order,
        id: entry.id,
        docId: entry.docId,
        title: entry.title,
        alreadyMounted: match.alreadyMounted,
      });
      continue;
    }
    if (match.status === 'already_queued') {
      const recipe = match.recipe;
      const tbKey = `${recipeTargetKey(recipe)}|${Number(recipe.baseAt)}`;
      liveColaExpectedTargetBaseById[entry.id] = tbKey;
      const allowedLanes = allowedLanesForRecipe(recipe, tbKey);
      // Skeptic R4 #2: bind existing queued item (including legacy items without colaId/colaOrder) to this Cola slot & lanes
      queuedBindings.push({
        targetBaseKey: tbKey,
        colaId: entry.id,
        colaOrder: entry.order,
        allowedLanes,
      });
      const matchingFreeLane = allowedLanes.find((l) => remainingLanes.has(l));
      if (!matchingFreeLane) {
        blockedEntry = entry;
        blockedReason = `El puesto #${entry.order} de la Cola (${entry.id}) ya encolado requiere vía ${allowedLanes.join('/')} pero solo están libres: ${[...remainingLanes].join(', ')}; no se salta de puesto.`;
        break;
      }
      busyDocs.add(entry.docId);
      remainingLanes.delete(matchingFreeLane);
      continue;
    }
    if (match.status !== 'matched') {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}): ${match.detail} No se salta de puesto.`;
      break;
    }
    const recipe = match.recipe;
    const tbKeyForAllowed = `${recipeTargetKey(recipe)}|${Number(recipe.baseAt)}`;
    const allowedLanes = allowedLanesForRecipe(recipe, tbKeyForAllowed);
    const matchingFreeLane = allowedLanes.find((l) => remainingLanes.has(l));
    if (!matchingFreeLane) {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id}) requiere vía ${allowedLanes.join('/')} (escenas con personas) pero solo están libres: ${[...remainingLanes].join(', ')}; no se salta de puesto.`;
      break;
    }

    const tbKey = tbKeyForAllowed;
    liveColaExpectedTargetBaseById[entry.id] = tbKey;
    queuedSet.add(tbKey);
    busyDocs.add(entry.docId);
    remainingLanes.delete(matchingFreeLane);

    candidates.push({
      id: `cola-${entry.order}-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}-${recipe.baseAt}`,
      docId: recipe.docId,
      ...(recipe.clipId ? { clipId: recipe.clipId } : { slot: recipe.slot }),
      pieceKind: recipe.pieceKind,
      label: `#${entry.order} Cola · ${entry.title}`.slice(0, 120),
      baseAt: recipe.baseAt,
      preferredLane: allowedLanes.length === 1 ? allowedLanes[0] : 'auto',
      allowedLanes,
      authorized: true,
      authorizedBy: `Autorrelleno Cola #${entry.order} (${entry.id})`,
      priority: Math.max(1, 10000 - entry.order),
      colaOrder: entry.order,
      colaId: entry.id,
    });
  }

  if (!blockedEntry && preBlockedEntry) {
    blockedEntry = preBlockedEntry;
    if (!blockedReason) blockedReason = preBlockedReason;
  }

  if (!candidates.length && !blockedReason && remainingLanes.size > 0 && queuedSet.size === 0) {
    blockedReason =
      input.colaPending.length === 0
        ? 'No hay piezas en estado en_cola en cola.json para llenar las vías libres.'
        : skippedRunningDocs.length > 0
          ? `Todos los puestos pendientes de la Cola tienen su documental ya corriendo en paralelo (${skippedRunningDocs.map((s) => `#${s.order}`).join(', ')}).`
          : skippedReadyForMontage.length > 0
            ? `Todos los puestos pendientes de la Cola ya tienen sus escenas generadas y están listos para montaje o ya montados (${skippedReadyForMontage.map((s) => `#${s.order}`).join(', ')}).`
            : 'Todos los puestos en_cola de la Cola ya figuran publicados en :4200.';
  }

  const enqueuedColaIds = new Set(candidates.map((c) => c.colaId).filter(Boolean));
  const firstUnqueued = preMatchedUnqueuedOrders.find((u) => !enqueuedColaIds.has(u.id)) || null;
  const firstUnqueuedPendingOrder = firstUnqueued ? firstUnqueued.order : null;

  return {
    candidates,
    blockedReason,
    blockedEntry,
    skippedRunningDocs,
    skippedAlreadyPublished,
    skippedReadyForMontage,
    liveColaOrdersById,
    publishedTargetKeys: [...publishedSet],
    queuedBindings,
    liveColaExpectedTargetBaseById,
    firstUnqueuedPendingOrder,
  };
}
