// What Gemini web says of a short's script before its voice is recorded, and of its finished video (12/28/2026). Each
// verdict belongs to the very text or file it saw: another one has none.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recipeMark } from './shortMount';
import type { ShortReviewResult } from './shortReview';

/** Full SHA-256 hex digest of a file's bytes ('' when missing or unreadable). */
export function fileContentSha256(file: string): string {
  try {
    if (!file || !fs.statSync(file).isFile()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

export interface ScriptToCheck {
  title?: string;
  titleEn?: string;
  lines: Array<{ text: string; en?: { text?: string } }>;
}
export interface ScriptVerdict {
  mark: string;
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  notes: string[];
  at: number;
}

const flat = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Which script it is: its title and what the voice says, in both languages. */
export const scriptMark = (r: ScriptToCheck): string =>
  crypto
    .createHash('sha1')
    .update(JSON.stringify([flat(r.title), flat(r.titleEn), ...(r.lines || []).map((l) => [flat(l?.text), flat(l?.en?.text)])]))
    .digest('hex')
    .slice(0, 16);

export function scriptCheckPrompt(r: ScriptToCheck, o: { docTitle: string; narration: string }): string {
  const english = r.lines.some((l) => flat(l.en?.text));
  return [
    `Revisa el guion de un video corto sobre el documental de historia «${flat(o.docTitle)}» antes de grabar su voz. No lo reescribas.`,
    'Comprueba, frase por frase:',
    '1) Datos: fechas, cifras, nombres, lugares y quién hizo qué. Compara con la narración del documental que va al final; si una frase dice algo que no está ahí, di si es cierto según la historia conocida.',
    '2) Que no afirme como seguro lo que es leyenda, suposición o discusión.',
    '3) Ortografía, gramática y sentido en español neutro; nada vago ni que solo se entienda habiendo visto el documental.',
    ...(english ? ['4) Que el inglés diga lo mismo que el español, sin datos distintos, y suene natural.'] : []),
    'No es un fallo que resuma, que cambie las palabras del documental ni que deje cosas fuera: tiene que ser un texto distinto.',
    '',
    `Título: «${flat(r.title)}»${flat(r.titleEn) ? ` / «${flat(r.titleEn)}»` : ''}`,
    ...r.lines.map((l, i) => `Frase ${i + 1}: ${flat(l.text)}${flat(l.en?.text) ? ` / EN: ${flat(l.en?.text)}` : ''}`),
    '',
    'Contesta en español. Por cada problema, una línea que empiece por «Frase N:» con lo que está mal y el dato correcto. Si no hay ninguno, no escribas esas líneas.',
    'Termina con estas dos líneas exactas, al final de todo:',
    'RESUMEN: una frase con lo más importante.',
    'VEREDICTO: ✅ si se puede grabar, ⚠️ si hay detalles menores, ❌ si hay un dato falso o una frase que no se entiende.',
    '',
    'NARRACIÓN DEL DOCUMENTAL (solo para comparar los datos):',
    flat(o.narration).slice(0, 60_000) || '(no disponible)',
  ].join('\n');
}

/** null: the answer brings no unambiguous single-symbol verdict on its final non-empty line. */
export function parseScriptCheck(answer: string): Omit<ScriptVerdict, 'mark' | 'at'> | null {
  const cleaned = String(answer || '').replace(/\*\*/g, '').replace(/__/g, '').replace(/`/g, '');
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const lastLine = lines[lines.length - 1];
  const m = /^VEREDICTO\s*:\s*(✅|⚠️?|❌)\s*\.?\s*$/u.exec(lastLine);
  if (!m) return null;
  const sym = m[1];
  const sums = [...cleaned.matchAll(/^\W*RESUMEN\s*:\s*(.+)$/gim)];
  return {
    verdict: sym === '✅' ? 'ok' : sym === '❌' ? 'bad' : 'warn',
    summary: flat(sums.length ? sums[sums.length - 1][1] : '').slice(0, 400),
    notes: [...cleaned.matchAll(/^\W*(Frase\s+\d+\s*:.+)$/gim)].map((x) => flat(x[1]).slice(0, 400)).slice(0, 30),
  };
}

/** The review of a finished video, ONLY when its content SHA-256 matches the file on disk (fails closed without hash). */
export function reviewOfThisVideo(result: ShortReviewResult | null, file: string): ShortReviewResult | null {
  try {
    if (!result || !file || result.file !== path.basename(file)) return null;
    if (!result.fileSha256) return null;
    const nowSha = fileContentSha256(file);
    return nowSha && nowSha === result.fileSha256 ? result : null;
  } catch {
    return null;
  }
}

export interface PieceConfirmationInput {
  at: number;
  recipe: unknown;
  scenes: Map<number, string>;
  song: string;
}

/**
 * Deterministic SHA-256 fingerprint binding user override confirmations (`confirmedReasons`) to the exact
 * short-piece content (script timestamp + recipe hash + content SHA-256 of every scene file + content SHA-256 of song).
 * Detects byte-level swaps even when file size and mtime are preserved.
 */
export function pieceConfirmationHash(input: PieceConfirmationInput | null | undefined): string {
  if (!input) return '';
  const scenes = [...(input.scenes?.entries() || [])]
    .sort((a, b) => a[0] - b[0])
    .map(([n, filePath]) => [n, filePath ? fileContentSha256(filePath) : '']);
  const songSha = input.song ? fileContentSha256(input.song) : '';
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([Number(input.at) || 0, recipeMark(input.recipe), scenes, songSha]))
    .digest('hex')
    .slice(0, 24);
}
