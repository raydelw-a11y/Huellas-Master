/**
 * A CapCut documentary whose clips the importer numbered itself (`scripts/import-capcut-doc.ts --auto-number`,
 * 12/23/2026). Its files carry no clip number in their names, or carry one that means something else (Ep. 07 has
 * «01_…» twice), so the importer gives each clip its number and writes `capcutImport.autoNumber: true` in the record.
 * The server reads the mark here: in such a documentary no file is ever looked for by its clip's number.
 */
export function isAutoNumberedImport(doc: unknown): boolean {
  const mark = (doc as { capcutImport?: { autoNumber?: unknown } } | null | undefined)?.capcutImport?.autoNumber;
  return mark === true;
}
