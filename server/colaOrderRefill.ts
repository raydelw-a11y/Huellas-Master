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
}

export interface ColaRefillSelectionResult {
  candidates: EnqueueShortLaneInput[];
  blockedReason: string;
  blockedEntry: NormalizedColaPendingEntry | null;
  skippedRunningDocs: Array<{ order: number; id: string; docId: string }>;
  skippedAlreadyPublished: Array<{ order: number; id: string; docId: string; title: string }>;
}

const KNOWN_DOC_PREFIX_MAP: ReadonlyArray<{ re: RegExp; docId: string }> = [
  { re: /\b(?:ep07|tsunami\s*2004|tsunami2004)\b/i, docId: 'doc-1798053715725-3e1a' },
  { re: /\b(?:ep02|mariel)\b/i, docId: 'texto-mariel' },
  { re: /\b(?:ep04|alcatraz)\b/i, docId: 'texto-alcatraz' },
  { re: /\b(?:ep05|normand[ií]a|normandy)\b/i, docId: 'texto-normandia' },
  { re: /\b(?:v15|krakatoa)\b/i, docId: 'doc-1797190220439-beac' },
  { re: /\b(?:v16|titanic)\b/i, docId: 'doc-1797014275797-0d88' },
  { re: /\b(?:v33|flota\s+de\s+indias|san\s+jos[eé]|cartagena)\b/i, docId: 'doc-1796304464154-ixuz' },
  { re: /\b(?:v35|flota\s*1715|1715)\b/i, docId: 'doc-1797317860301-2lxy' },
  { re: /\b(?:v31|empire\s+state)\b/i, docId: 'doc-1795401867074-v32r' },
];

export function resolveColaDocId(
  entry: Pick<ColaRawEntry, 'id' | 'docId' | 'docLabel' | 'title'>,
  knownDocIds?: ReadonlySet<string>
): string {
  const raw = String(entry.docId || '').trim();
  if (raw && (!knownDocIds || knownDocIds.size === 0 || knownDocIds.has(raw))) {
    return raw;
  }
  const haystack = `${entry.id || ''} ${entry.docLabel || ''} ${entry.title || ''}`;
  for (const rule of KNOWN_DOC_PREFIX_MAP) {
    if (rule.re.test(haystack)) {
      if (!knownDocIds || knownDocIds.size === 0 || knownDocIds.has(rule.docId)) {
        return rule.docId;
      }
    }
  }
  return raw;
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

export function parseColaPendingItems(
  rawItems: readonly ColaRawEntry[],
  knownDocIds?: ReadonlySet<string>
): NormalizedColaPendingEntry[] {
  const out: NormalizedColaPendingEntry[] = [];
  for (const it of Array.isArray(rawItems) ? rawItems : []) {
    if (!it || typeof it !== 'object') continue;
    if (String(it.status || '').trim().toLowerCase() !== 'en_cola') continue;
    const order = Number(it.order);
    if (!Number.isInteger(order) || order <= 0) continue;
    const id = String(it.id || '').trim();
    if (!id) continue;
    const docId = resolveColaDocId(it, knownDocIds);
    const { pieceKind, trailerSlot, invalidSlotReason } = inferColaPieceKindAndSlot(it);
    out.push({
      order,
      id,
      docId,
      docLabel: String(it.docLabel || '').trim(),
      pieceKind,
      trailerSlot,
      ...(invalidSlotReason ? { invalidSlotReason } : {}),
      clipIdHint: String(it.clipId || '').trim(),
      title: String(it.title || id).trim(),
    });
  }
  out.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
  return out;
}

function recipeTargetKey(r: Pick<SavedDiskRecipeCandidate, 'docId' | 'clipId' | 'slot'>): string {
  if (r.clipId) return `${r.docId}#${r.clipId}`;
  return `${r.docId}~${r.slot || 1}`;
}

function matchDiskRecipeForColaEntry(
  entry: NormalizedColaPendingEntry,
  recipes: readonly SavedDiskRecipeCandidate[],
  existingTargetBaseKeys: ReadonlySet<string>
): { status: 'matched'; recipe: SavedDiskRecipeCandidate } | { status: 'missing' | 'ambiguous'; detail: string } {
  const eligible = recipes.filter((r) => {
    if (!r || r.docId !== entry.docId) return false;
    if (r.isRunning || r.alreadyMountedForBaseAt) return false;
    if (!(Number(r.baseAt) > 0) || !(Number(r.pendingCount) > 0)) return false;
    if (r.pieceKind === 'format_explorer' && r.raydelApproved !== true) return false;
    const tbKey = `${recipeTargetKey(r)}|${Number(r.baseAt)}`;
    if (existingTargetBaseKeys.has(tbKey)) return false;
    return true;
  });

  if (entry.pieceKind === 'trailer') {
    if (!Number.isInteger(entry.trailerSlot) || (entry.trailerSlot as number) < 1) {
      return { status: 'ambiguous', detail: entry.invalidSlotReason || 'Falta número de tráiler.' };
    }
    const hits = eligible.filter((r) => r.pieceKind === 'trailer' && Number(r.slot) === Number(entry.trailerSlot));
    if (hits.length === 1) return { status: 'matched', recipe: hits[0] };
    if (hits.length > 1) return { status: 'ambiguous', detail: `Hay ${hits.length} recetas de Tráiler ${entry.trailerSlot} en disco.` };
    return { status: 'missing', detail: `Sin receta guardada con escenas pendientes para Tráiler ${entry.trailerSlot}.` };
  }

  // Skeptic R1 #1: NEVER guess between multiple viral clips (e.g. VC#3 vs VC#4).
  // If `clipIdHint` is present, require EXACT `clipId` match (never fall back to another clip!).
  if (entry.clipIdHint) {
    const exact = eligible.filter((r) => r.clipId === entry.clipIdHint && r.pieceKind === entry.pieceKind);
    if (exact.length === 1) return { status: 'matched', recipe: exact[0] };
    return {
      status: 'missing',
      detail: `Sin receta pendiente exacta para clipId «${entry.clipIdHint}» (no se sustituye por otro clip).`,
    };
  }

  // Next, exact `colaIdHint` match
  const byColaId = eligible.filter((r) => r.colaIdHint && r.colaIdHint === entry.id && r.pieceKind === entry.pieceKind);
  if (byColaId.length === 1) return { status: 'matched', recipe: byColaId[0] };
  if (byColaId.length > 1) {
    return { status: 'ambiguous', detail: `Hay ${byColaId.length} recetas ambiguas marcadas con colaId «${entry.id}».` };
  }

  // For viral_clip (a documentary has VC#1..VC#5), require explicit clipId or colaId link — NEVER pick "latest" viral!
  if (entry.pieceKind === 'viral_clip') {
    return {
      status: 'ambiguous',
      detail: `El puesto viral «${entry.id}» no tiene clipId ni colaId vinculado a una receta en disco (no se elige otro viral al azar).`,
    };
  }

  // For singleton kinds (pov_contemplative / did_you_know), allow ONLY when there is strictly 1 matching recipe on disk
  const sameKind = eligible.filter((r) => r.pieceKind === entry.pieceKind && Boolean(r.clipId));
  if (sameKind.length === 1) return { status: 'matched', recipe: sameKind[0] };
  if (sameKind.length > 1) {
    return {
      status: 'ambiguous',
      detail: `Hay ${sameKind.length} recetas de ${entry.pieceKind} en disco para ${entry.docId} sin colaId explícito.`,
    };
  }
  return { status: 'missing', detail: `Sin receta guardada con escenas pendientes para ${entry.pieceKind}.` };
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
  existingTargetBaseKeys: ReadonlySet<string>;
  /** Target keys (`docId~slot` for trailers, `docId#clipId` for virals) already marked published in `:4200`. */
  publishedTargetKeys?: ReadonlySet<string>;
}): ColaRefillSelectionResult {
  const candidates: EnqueueShortLaneInput[] = [];
  const skippedRunningDocs: Array<{ order: number; id: string; docId: string }> = [];
  const skippedAlreadyPublished: Array<{ order: number; id: string; docId: string; title: string }> = [];
  const remainingLanes = new Set<ShortLane>(input.freeLanes);
  const busyDocs = new Set<string>(input.runningDocIds);
  const usedTargetBaseKeys = new Set<string>(input.existingTargetBaseKeys);
  const publishedSet = input.publishedTargetKeys || new Set<string>();

  let blockedReason = '';
  let blockedEntry: NormalizedColaPendingEntry | null = null;

  for (const entry of input.colaPending) {
    if (remainingLanes.size === 0) break;
    if (!entry.docId) {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}) no tiene docId resuelto; no se salta de puesto.`;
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
      skippedAlreadyPublished.push({ order: entry.order, id: entry.id, docId: entry.docId, title: entry.title });
      continue;
    }
    if (busyDocs.has(entry.docId)) {
      skippedRunningDocs.push({ order: entry.order, id: entry.id, docId: entry.docId });
      continue;
    }

    const match = matchDiskRecipeForColaEntry(entry, input.diskRecipes, usedTargetBaseKeys);
    if (match.status !== 'matched') {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id} · ${entry.title}): ${match.detail} No se salta de puesto.`;
      break;
    }
    const recipe = match.recipe;
    if (publishedSet.has(recipeTargetKey(recipe))) {
      skippedAlreadyPublished.push({ order: entry.order, id: entry.id, docId: entry.docId, title: entry.title });
      continue;
    }

    const allowedLanes: ShortLane[] = recipe.hasPeoplePending ? ['VIDS'] : ['FLOW', 'VIDS', 'GEMINI'];
    const matchingFreeLane = allowedLanes.find((l) => remainingLanes.has(l));
    if (!matchingFreeLane) {
      blockedEntry = entry;
      blockedReason = `El puesto #${entry.order} de la Cola (${entry.id}) requiere vía ${allowedLanes.join('/')} (escenas con personas) pero solo están libres: ${[...remainingLanes].join(', ')}; no se salta de puesto.`;
      break;
    }

    const tbKey = `${recipeTargetKey(recipe)}|${Number(recipe.baseAt)}`;
    usedTargetBaseKeys.add(tbKey);
    busyDocs.add(entry.docId);
    remainingLanes.delete(matchingFreeLane);

    candidates.push({
      id: `cola-${entry.order}-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}-${recipe.baseAt}`,
      docId: recipe.docId,
      ...(recipe.clipId ? { clipId: recipe.clipId } : { slot: recipe.slot }),
      pieceKind: recipe.pieceKind,
      label: `#${entry.order} Cola · ${entry.title}`.slice(0, 120),
      baseAt: recipe.baseAt,
      preferredLane: recipe.hasPeoplePending ? 'VIDS' : 'auto',
      allowedLanes,
      authorized: true,
      authorizedBy: `Autorrelleno Cola #${entry.order} (${entry.id})`,
      priority: Math.max(1, 10000 - entry.order),
      colaOrder: entry.order,
      colaId: entry.id,
    });
  }

  if (!candidates.length && !blockedReason && remainingLanes.size > 0) {
    blockedReason =
      input.colaPending.length === 0
        ? 'No hay piezas en estado en_cola en cola.json para llenar las vías libres.'
        : skippedRunningDocs.length > 0
          ? `Todos los puestos pendientes de la Cola tienen su documental ya corriendo en paralelo (${skippedRunningDocs.map((s) => `#${s.order}`).join(', ')}).`
          : 'Todos los puestos en_cola de la Cola ya figuran publicados en :4200.';
  }

  return { candidates, blockedReason, blockedEntry, skippedRunningDocs, skippedAlreadyPublished };
}
