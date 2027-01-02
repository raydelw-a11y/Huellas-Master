/**
 * Mandatory social-media description & archive-asset credits gate for Cola de Videos
 * (Raydel's order, 01/01/2027 9:58 PM: "Eso no puede volver pasar, revisa por qué pasó y que no pase otra vez").
 *
 * Skeptic-hardened invariants (0101-220123):
 *   1. A non-empty description explicitly bound to THIS exact version (`descriptionVersion === version`) must exist.
 *   2. Archive inventory MUST be explicitly declared for THIS version (`archiveAssetsVersion === version`):
 *      either a non-empty `archiveAssets` list OR explicit `noArchiveAssets: true` (omitting the list fails closed!).
 *   3. Every archive asset must declare all 4 fields (title, author, source, license) AND all 4 fields must
 *      appear together in the SAME credit line/entry of the description (prevents swapped authors across photos).
 *   4. A SHA-256 fingerprint of `(version, description, archiveAssets, noArchiveAssets)` is bound end-to-end
 *      from the UI preview -> approve-challenge -> approve -> locked `cola.json` mutation so Raydel can NEVER
 *      approve a description different from the one he saw.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ColaArchiveAsset {
  title: string;
  author: string;
  source: string;
  license: string;
  file?: string;
}

export interface ColaCreditsCheck {
  ok: boolean;
  hasDescription: boolean;
  descriptionLength: number;
  archiveDeclared: boolean;
  noArchiveAssets: boolean;
  archiveCount: number;
  verifiedCount: number;
  missing: string[];
}

export const MIN_COLA_DESCRIPTION_CHARS = 10;

export function normalizeArchiveAssets(raw: unknown): ColaArchiveAsset[] {
  if (!Array.isArray(raw)) return [];
  const out: ColaArchiveAsset[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const title = String(e.title ?? e.titulo ?? '').trim();
    const author = String(e.author ?? e.autor ?? '').trim();
    const source = String(e.source ?? e.fuente ?? '').trim();
    const license = String(e.license ?? e.licencia ?? '').trim();
    const file = String(e.file ?? e.archivo ?? '').trim();
    if (!title && !author && !source && !license && !file) continue;
    out.push({
      title,
      author,
      source,
      license,
      ...(file ? { file } : {}),
    });
  }
  return out;
}

/** Accent-insensitive, punctuation-tolerant normalization for credit matching. */
export function normalizeCreditMatchText(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeColaCreditsFingerprint(
  description: string,
  archiveAssets: readonly ColaArchiveAsset[],
  version: string,
  noArchiveAssets = false
): string {
  const payload = JSON.stringify({
    version: String(version || '').trim(),
    description: String(description || '').trim(),
    noArchiveAssets: Boolean(noArchiveAssets),
    archiveAssets: archiveAssets.map((a) => ({
      title: a.title,
      author: a.author,
      source: a.source,
      license: a.license,
      file: a.file || '',
    })),
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function isInsideAllowedRoots(candidatePath: string, allowedRoots: readonly string[]): boolean {
  let realCand: string;
  try {
    realCand = fs.realpathSync(candidatePath);
  } catch {
    return false;
  }
  for (const root of allowedRoots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, realCand);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the final description text for a Cola item:
 *  - Uses `item.description` if non-empty.
 *  - Otherwise, if `item.descriptionPath` (or a sidecar `<mp4_stem>.description.txt` next to the MP4)
 *    exists inside `allowedRoots` and is readable (<= 100 KB), reads it.
 */
export function resolveColaDescriptionText(
  rawItem: Record<string, unknown>,
  validMp4Path: string | null,
  allowedRoots: readonly string[]
): { description: string; descriptionPath: string } {
  const inline = String(rawItem?.description ?? '').trim();
  const explicitPath = String(rawItem?.descriptionPath ?? '').trim();
  if (inline) {
    return { description: inline, descriptionPath: explicitPath };
  }
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (validMp4Path) {
    const ext = path.extname(validMp4Path);
    const stem = ext ? validMp4Path.slice(0, -ext.length) : validMp4Path;
    candidates.push(`${stem}.description.txt`);
  }
  for (const cand of candidates) {
    if (!cand || !isInsideAllowedRoots(cand, allowedRoots)) continue;
    try {
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size <= 0 || st.size > 100_000) continue;
      const text = fs.readFileSync(cand, 'utf8').trim();
      if (text) {
        return { description: text, descriptionPath: cand };
      }
    } catch {
      continue;
    }
  }
  return { description: '', descriptionPath: explicitPath };
}

/**
 * Splits description into normalized per-line credit entries so all 4 fields of a single
 * archive asset must appear together in the SAME credit line (blocking swapped authors/sources).
 */
function splitNormalizedCreditEntries(desc: string): string[] {
  return String(desc || '')
    .split(/\r?\n|;/)
    .map((line) => normalizeCreditMatchText(line))
    .filter((line) => line.length > 0);
}

export function validateColaDescriptionAndCredits(input: {
  description: string;
  archiveAssets: readonly ColaArchiveAsset[];
  noArchiveAssets?: boolean;
  version?: string;
  descriptionVersion?: string;
  archiveAssetsVersion?: string;
}): ColaCreditsCheck {
  const desc = String(input.description || '').trim();
  const assets = Array.isArray(input.archiveAssets) ? input.archiveAssets : [];
  const noArchiveAssets = Boolean(input.noArchiveAssets);
  const version = String(input.version || '').trim();
  const descVer = String(input.descriptionVersion || '').trim();
  const assetsVer = String(input.archiveAssetsVersion || '').trim();
  const missing: string[] = [];

  const hasDescription = desc.length >= MIN_COLA_DESCRIPTION_CHARS;
  if (!desc) {
    missing.push('Falta la descripción final de esta versión.');
  } else if (!hasDescription) {
    missing.push(`La descripción es demasiado corta (${desc.length} caracteres; mínimo ${MIN_COLA_DESCRIPTION_CHARS}).`);
  }

  // Skeptic #1: Require explicit version binding for BOTH description and archive inventory when version is set.
  if (version) {
    if (!descVer) {
      missing.push(`La descripción no tiene versión registrada (debe corresponder a ${version}).`);
    } else if (descVer !== version) {
      missing.push(`La descripción pertenece a otra versión (${descVer} ≠ ${version}); hay que actualizarla para esta versión.`);
    }
  }

  // Skeptic #1: Missing/empty archive list WITHOUT explicit `noArchiveAssets: true` MUST block!
  const archiveDeclared = assets.length > 0 || noArchiveAssets;
  if (!archiveDeclared) {
    missing.push(
      'Falta la lista de imágenes/clips de archivo de esta versión (o declarar explícitamente que no usa material de archivo).'
    );
  } else if (version) {
    if (!assetsVer) {
      missing.push(`La declaración de material de archivo no tiene versión registrada (debe corresponder a ${version}).`);
    } else if (assetsVer !== version) {
      missing.push(`La lista de material de archivo pertenece a otra versión (${assetsVer} ≠ ${version}).`);
    }
  }

  const creditLines = splitNormalizedCreditEntries(desc);
  let verifiedCount = 0;

  for (let i = 0; i < assets.length; i++) {
    const a = assets[i];
    const label = a.title || a.file || `Archivo #${i + 1}`;
    const missingMeta: string[] = [];
    if (!a.title) missingMeta.push('título');
    if (!a.author) missingMeta.push('autor');
    if (!a.source) missingMeta.push('fuente');
    if (!a.license) missingMeta.push('licencia');

    if (missingMeta.length > 0) {
      missing.push(`Material de archivo «${label}»: faltan datos obligatorios (${missingMeta.join(', ')}).`);
      continue;
    }

    if (!hasDescription) {
      missing.push(`Falta crédito completo en descripción para «${label}» (${a.author} / ${a.source} / ${a.license}).`);
      continue;
    }

    const titleNeedle = normalizeCreditMatchText(a.title);
    const authorNeedle = normalizeCreditMatchText(a.author);
    const sourceNeedle = normalizeCreditMatchText(a.source);
    const licenseNeedle = normalizeCreditMatchText(a.license);

    // Skeptic #1: All 4 fields MUST co-occur in the SAME credit line/entry (blocks swapped authors across photos).
    const matchedFullLine = creditLines.some(
      (line) =>
        Boolean(titleNeedle) &&
        line.includes(titleNeedle) &&
        Boolean(authorNeedle) &&
        line.includes(authorNeedle) &&
        Boolean(sourceNeedle) &&
        line.includes(sourceNeedle) &&
        Boolean(licenseNeedle) &&
        line.includes(licenseNeedle)
    );

    if (matchedFullLine) {
      verifiedCount += 1;
      continue;
    }

    // Diagnose specifically what is missing on the line mentioning the title (or globally if title absent)
    const titleLines = titleNeedle ? creditLines.filter((line) => line.includes(titleNeedle)) : [];
    const targetLines = titleLines.length > 0 ? titleLines : creditLines;
    const missingInEntry: string[] = [];
    const checks: Array<[string, string, string]> = [
      ['título', a.title, titleNeedle],
      ['autor', a.author, authorNeedle],
      ['fuente', a.source, sourceNeedle],
      ['licencia', a.license, licenseNeedle],
    ];
    for (const [fieldName, fieldVal, needle] of checks) {
      if (!needle || !targetLines.some((line) => line.includes(needle))) {
        missingInEntry.push(`${fieldName} («${fieldVal}»)`);
      }
    }
    if (missingInEntry.length === 0) {
      missing.push(
        `El crédito de «${label}» tiene sus datos repartidos en líneas distintas; pon título, autor, fuente y licencia juntos en la misma línea.`
      );
    } else {
      missing.push(`Falta en el crédito de «${label}»: ${missingInEntry.join(', ')}.`);
    }
  }

  return {
    ok: missing.length === 0,
    hasDescription,
    descriptionLength: desc.length,
    archiveDeclared,
    noArchiveAssets,
    archiveCount: assets.length,
    verifiedCount,
    missing,
  };
}
