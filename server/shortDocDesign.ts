// Pure helpers ensuring every documentary short (Viral Clips, original-material virals, and trailers)
// always uses its own unique `DocGraphicsDesign` — recovering from legacy saved clip styles when present,
// or generating and persisting a distinct non-colliding design when a documentary has none yet.
import path from 'node:path';
import {
  CLASSIC_GRAPHICS_MOTION,
  DEFAULT_DOC_DESIGN_FORMATS,
  docGraphicsFontsFor,
  makeDocGraphicsDesignUnique,
  normalizeDocGraphicsDesign,
  usedDocGraphicsSignatures,
  type DocGraphicsDesign,
} from '../src/utils/docGraphicsDesign';
import { docGraphicsDesignFromViralStyle } from '../src/utils/sharedDocDesign';
import {
  VIRAL_CAPTION_ANIMS,
  VIRAL_CAPTION_EDGES,
  VIRAL_OUTLINES,
  VIRAL_SHADOWS,
  VIRAL_TEXTURES,
  VIRAL_TITLE_ANIMS,
  VIRAL_TITLE_SHRINKS,
  normalizeViralStyle,
} from '../src/utils/viralStyle';

export interface DocDesignSummary {
  posterFont: string;
  textFont: string;
  accent: string;
  paper: string;
  texture: string;
  source: string;
  locked: boolean;
}

export interface DocLikeForDesign {
  id?: string;
  title?: string;
  downloadFolderPath?: string;
  downloadFolderName?: string;
  docGraphicsDesign?: any;
}

interface PalettePreset {
  accent: string;
  paper: string;
  tape: string;
  mark: string;
  highlight: string;
}

// High-contrast, distinct documentary palettes (never reusing the exact classic gold on warm bone default).
const AUTO_DESIGN_PALETTES: PalettePreset[] = [
  { accent: '#22D3EE', paper: '#EEF6F9', tape: '#0C1F2B', mark: '#E63946', highlight: '#B6EFF8' },
  { accent: '#F97316', paper: '#F5EFE6', tape: '#1C1410', mark: '#C1121F', highlight: '#FCD6B5' },
  { accent: '#38E4C6', paper: '#F1F6F4', tape: '#0D211D', mark: '#D62828', highlight: '#B9F5E9' },
  { accent: '#E06D3B', paper: '#F3ECE4', tape: '#1A1412', mark: '#A4161A', highlight: '#F4CEBC' },
  { accent: '#60A5FA', paper: '#EFF4FA', tape: '#0F1B2D', mark: '#E11D48', highlight: '#C7E0FD' },
  { accent: '#A3E635', paper: '#F2F5EC', tape: '#161F0E', mark: '#DC2626', highlight: '#DCF5B1' },
  { accent: '#F43F5E', paper: '#F8EFF1', tape: '#231016', mark: '#B91C1C', highlight: '#FBC2CC' },
  { accent: '#FBBF24', paper: '#F7F3E7', tape: '#1A160B', mark: '#C2410C', highlight: '#FDE7A6' },
  { accent: '#2DD4BF', paper: '#EDF6F5', tape: '#0C201E', mark: '#BE123C', highlight: '#B5F0E8' },
  { accent: '#FB7185', paper: '#F8F0F2', tape: '#221015', mark: '#9F1239', highlight: '#FDCDD4' },
  { accent: '#38BDF8', paper: '#EDF4F8', tape: '#0C1C27', mark: '#DC2626', highlight: '#BFE6FB' },
  { accent: '#C084FC', paper: '#F4EFF9', tape: '#1D1229', mark: '#E11D48', highlight: '#E7D1FD' },
];

const fnv1a32 = (input: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

const normFolderToken = (raw: string): string =>
  String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase();

const safeBaseName = (normPath: string): string => {
  if (!normPath) return '';
  const base = path.posix.basename(normPath);
  if (!base || base === '.' || base === '..' || base === '/') return '';
  return base;
};

export interface DocIdResolution {
  docId: string;
  conflict: boolean;
  folderDocId: string;
}

/**
 * Resolves a documentary id from `docId` and/or `docRootFolder`, explicitly flagging contradictions:
 * - If `docId` matches doc A and `docRootFolder` matches doc B (B !== A): `{ docId: '', conflict: true, folderDocId: B }`.
 * - If `docRootFolder` has an ambiguous basename collision across multiple docs: `{ docId: '', conflict: true, folderDocId: '' }`.
 * - Exact normalized full path match beats basename match.
 */
export function resolveDocIdByFolderDetailed(
  docs: DocLikeForDesign[],
  docId?: string,
  docRootFolder?: string
): DocIdResolution {
  const list = Array.isArray(docs) ? docs : [];
  const cleanId = String(docId || '').trim();
  const idKnown = Boolean(cleanId && list.some((d) => d && d.id === cleanId));

  const cleanFolder = normFolderToken(String(docRootFolder || ''));
  let folderDocId = '';
  let folderAmbiguous = false;
  const ambiguousIds = new Set<string>();

  if (cleanFolder && cleanFolder !== '.' && cleanFolder !== '..') {
    const baseName = safeBaseName(cleanFolder);
    const exactMatches = new Set<string>();
    for (const d of list) {
      if (!d?.id) continue;
      const fp = normFolderToken(String(d.downloadFolderPath || ''));
      if (fp && fp === cleanFolder) exactMatches.add(String(d.id));
    }
    if (exactMatches.size === 1) {
      folderDocId = [...exactMatches][0];
    } else if (exactMatches.size > 1) {
      folderAmbiguous = true;
      for (const id of exactMatches) ambiguousIds.add(id);
    } else if (baseName) {
      const baseMatches = new Set<string>();
      for (const d of list) {
        if (!d?.id) continue;
        const fpBase = safeBaseName(normFolderToken(String(d.downloadFolderPath || '')));
        const fn = normFolderToken(String(d.downloadFolderName || ''));
        const fnBase = safeBaseName(fn);
        if (fpBase === baseName || fn === baseName || fnBase === baseName) {
          baseMatches.add(String(d.id));
        }
      }
      if (baseMatches.size === 1) {
        folderDocId = [...baseMatches][0];
      } else if (baseMatches.size > 1) {
        folderAmbiguous = true;
        for (const id of baseMatches) ambiguousIds.add(id);
      }
    }
  }

  if (folderAmbiguous) {
    // A valid docId that is itself among the matching folders is unambiguous and must not block the render.
    if (idKnown && ambiguousIds.has(cleanId)) {
      return { docId: cleanId, conflict: false, folderDocId: cleanId };
    }
    return { docId: '', conflict: true, folderDocId: '' };
  }
  if (idKnown && folderDocId && folderDocId !== cleanId) {
    return { docId: '', conflict: true, folderDocId };
  }
  if (idKnown) {
    return { docId: cleanId, conflict: false, folderDocId };
  }
  if (folderDocId) {
    return { docId: folderDocId, conflict: false, folderDocId };
  }
  return { docId: cleanId, conflict: false, folderDocId: '' };
}

/**
 * Resolves a documentary id even when a caller only passed `docRootFolder` (manual/legacy render calls).
 * Returns `''` on contradictory `docId`/`docRootFolder` pairs or ambiguous basename collisions.
 */
export function resolveDocIdByFolder(
  docs: DocLikeForDesign[],
  docId?: string,
  docRootFolder?: string
): string {
  const res = resolveDocIdByFolderDetailed(docs, docId, docRootFolder);
  return res.conflict ? '' : res.docId;
}

/**
 * Builds a deterministic, distinct `DocGraphicsDesign` for a documentary without one:
 * - Reuses `legacyViralStyle` when present and non-plain.
 * - Otherwise seeds a varied font pair, palette, look, and animation from `docId`.
 * - Guarantees uniqueness against every other documentary via `makeDocGraphicsDesignUnique`.
 */
export function buildUniqueAutoDocDesign(
  docId: string,
  existingDocs: DocLikeForDesign[],
  legacyViralStyle?: unknown
): { design: DocGraphicsDesign; recoveredFromLegacy: boolean; changed: boolean } {
  const used = usedDocGraphicsSignatures(existingDocs, docId);
  const parsedLegacy = normalizeViralStyle(legacyViralStyle);
  const fromLegacy = parsedLegacy ? docGraphicsDesignFromViralStyle(parsedLegacy) : null;
  if (fromLegacy) {
    // Preserve designs recovered from previous shorts EXACTLY intact (even if two older docs shared a look).
    // Automatic uniqueness adjustment applies ONLY to newly generated designs.
    return {
      design: {
        ...fromLegacy,
        source: fromLegacy.source || 'clips',
        reason: fromLegacy.reason || 'Diseño recuperado de los cortos anteriores de este documental.',
      },
      recoveredFromLegacy: true,
      changed: false,
    };
  }

  const posterPool = docGraphicsFontsFor('poster').map((f) => f.id).filter((id) => id !== 'league_gothic');
  const textPool = docGraphicsFontsFor('text').map((f) => f.id).filter((id) => id !== 'georgia');
  const h = fnv1a32(String(docId || '').trim() || `auto-${used.length}`);

  const posterFont = posterPool[h % posterPool.length] || 'archivo_black';
  const textCandidates = textPool.filter((id) => id !== posterFont);
  const textFont = textCandidates[(h >>> 5) % Math.max(1, textCandidates.length)] || 'barlow_condensed';
  const palette = AUTO_DESIGN_PALETTES[(h >>> 9) % AUTO_DESIGN_PALETTES.length];
  const nonNoneTextures = VIRAL_TEXTURES.filter((t) => t.id !== 'none');
  const texture = nonNoneTextures.length > 0 ? nonNoneTextures[(h >>> 13) % nonNoneTextures.length].id : 'worn';
  const outline = VIRAL_OUTLINES[(h >>> 16) % VIRAL_OUTLINES.length]?.id || 'thin';
  const shadow = VIRAL_SHADOWS[(h >>> 18) % VIRAL_SHADOWS.length]?.id || 'soft';
  const titleAnimation = VIRAL_TITLE_ANIMS[(h >>> 20) % VIRAL_TITLE_ANIMS.length]?.id || 'rise';
  const titleShrink = VIRAL_TITLE_SHRINKS[(h >>> 22) % VIRAL_TITLE_SHRINKS.length]?.id || 'glide';
  const captionAnimation = VIRAL_CAPTION_ANIMS[(h >>> 24) % VIRAL_CAPTION_ANIMS.length]?.id || 'pop';
  const captionEdge = VIRAL_CAPTION_EDGES[(h >>> 26) % VIRAL_CAPTION_EDGES.length]?.id || 'classic';

  const normalized = normalizeDocGraphicsDesign({
    posterFont,
    textFont,
    nameFont: textFont,
    accent: palette.accent,
    paper: palette.paper,
    tape: palette.tape,
    mark: palette.mark,
    highlight: palette.highlight,
    look: {
      texture,
      textureAmount: 16 + ((h >>> 3) % 10),
      outline,
      shadow,
      titleAnimation,
      titleShrink,
      captionAnimation,
      captionEdge,
    },
    motion: CLASSIC_GRAPHICS_MOTION,
    formats: DEFAULT_DOC_DESIGN_FORMATS,
    source: 'hand',
    reason: 'Diseño propio creado automáticamente al montar un corto para no repetir el aspecto de otro documental.',
  });
  const base =
    normalized ||
    ({
      posterFont: 'archivo_black',
      textFont: 'barlow_condensed',
      nameFont: 'barlow_condensed',
      accent: '#22D3EE',
      paper: '#EEF6F9',
      tape: '#0C1F2B',
      mark: '#E63946',
      highlight: '#B6EFF8',
      look: {
        texture: 'worn',
        textureAmount: 18,
        outline: 'thin',
        shadow: 'soft',
        titleAnimation: 'rise',
        titleShrink: 'glide',
        captionAnimation: 'pop',
        captionEdge: 'classic',
      },
      motion: CLASSIC_GRAPHICS_MOTION,
      formats: DEFAULT_DOC_DESIGN_FORMATS,
      source: 'hand',
      reason: 'Diseño propio creado automáticamente al montar un corto para no repetir el aspecto de otro documental.',
    } satisfies DocGraphicsDesign);

  const uniq = makeDocGraphicsDesignUnique(base, used);
  return { design: uniq.design, recoveredFromLegacy: false, changed: uniq.changed };
}

/** Compact summary exposed on GET /api/viral-clips/original and GET /api/viral-clips/trailer. */
export function summarizeDocDesign(design: DocGraphicsDesign | null | undefined): DocDesignSummary | null {
  if (!design) return null;
  return {
    posterFont: design.posterFont,
    textFont: design.textFont,
    accent: design.accent,
    paper: design.paper,
    texture: design.look?.texture || 'none',
    source: design.source || 'hand',
    locked: Boolean(design.locked),
  };
}
