/**
 * The read-only page `GET /api/docs/conflicts/view` (sync plan §2.10 «Where drops are shown», P2.1 L2): what was not
 * applied, what was set aside, and (from P2.1 L2) the stale-echo filter's technical log («Registro técnico»). Moved
 * out of docRoutes.ts, which keeps the route. Listings, index lines and file tails only; the filter's values are
 * shown cut to a short preview. Spanish; no imports from server.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatPathArg } from '../src/sync/core/pathParse';
import { readNotSavedIndex, type NotSavedRingEntry } from './docsFile';
import type { ConflictEntry, ConflictQuery, KeptValue } from './docStore/conflictStore';

const VIEW_NOT_SAVED_DAYS = 7;
const VIEW_NOT_SAVED_LINES = 500;
const VIEW_LATEST_MAX = 200;
const VIEW_FOREIGN_MAX = 300;
const VIEW_REVERT_LINES = 50;
const VIEW_REVERT_TAIL_BYTES = 256 * 1024;
const VIEW_CONFLICT_DAYS = 7;
const VIEW_CONFLICT_MAX = 300;
const VIEW_VALUE_PREVIEW = 160;

/** The members of LiveDocs the page reads. */
export interface ConflictsViewLive {
  readonly storeOn: boolean;
  readonly outcome: string;
  notSaved(): { entries(): ReadonlyArray<NotSavedRingEntry> };
  alerts(): ReadonlyArray<{ at: number; kind: string; message: string }>;
  status(): Record<string, unknown>;
  diagnostics?(days?: number): Record<string, unknown>;
  conflicts?(q: Omit<ConflictQuery, 'nowMs'>): { entries: ConflictEntry[]; truncated: boolean };
}

// ---------------------------------------------------------------------------------------------------------------

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A time (ms or ISO text) in New York time; anything else '—'. */
export function fmtDate(v: unknown): string {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v ? Date.parse(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleString('es-US', { timeZone: 'America/New_York' });
  } catch {
    return new Date(n).toISOString();
  }
}

export function fmtBytes(n: unknown): string {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The label of a copy in foreign/: the file name without its time stamp, sha prefix, collision counter and extension
 * (projection.ts writeForeignCopy: `<label>-<ms>[-<sha12>][-<n>].json.gz`; DocsFileGuard: `<file>.unreadable-<iso>`).
 */
export function foreignLabel(name: string): string {
  let base = name.replace(/\.json\.gz$|\.gz$|\.json$/, '');
  const unreadable = /^(.+?)\.unreadable-[0-9TZ:.-]+$/.exec(base);
  if (unreadable) return `ilegible (${unreadable[1]})`;
  for (let i = 0; i < 4; i++) {
    const next = base
      .replace(/(-\d{10,}(?:-[0-9a-f]{12})?)-\d{1,4}$/, '$1')
      .replace(/-\d{10,}$/, '')
      .replace(/-\d{8}T\d{6,9}Z$/, '')
      .replace(/-[0-9a-f]{12}$/, '');
    if (next === base) break;
    base = next;
  }
  return base || name;
}

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function listDir(dir: string, accept: (name: string) => boolean): Array<{ name: string; size: number; mtimeMs: number }> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    if (!accept(name)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.isFile()) out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
}

/** The last `maxLines` whole lines of a file, newest first, reading at most `maxBytes` from its end. */
export function tailLines(file: string, maxLines: number, maxBytes: number): string[] {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const rows = buf.toString('utf8').split('\n');
    if (len < size) rows.shift(); // the first row is cut
    return rows.filter((r) => r.trim()).slice(-maxLines).reverse();
  } finally {
    fs.closeSync(fd);
  }
}

interface ViewSection {
  title: string;
  note?: string;
  head?: string[];
  rows?: string[][];
  error?: string;
  empty?: string;
}

function section(title: string, build: () => Omit<ViewSection, 'title'>): ViewSection {
  try {
    return { title, ...build() };
  } catch (err) {
    return { title, error: `no disponible: ${messageOf(err)}` };
  }
}

function renderSection(s: ViewSection): string {
  const parts = [`<h2>${esc(s.title)}</h2>`];
  if (s.note) parts.push(`<p class="note">${esc(s.note)}</p>`);
  if (s.error) parts.push(`<p class="err">${esc(s.error)}</p>`);
  else if (!s.rows?.length) parts.push(`<p class="empty">${esc(s.empty || 'Nada.')}</p>`);
  else {
    parts.push('<table><thead><tr>');
    for (const h of s.head || []) parts.push(`<th>${esc(h)}</th>`);
    parts.push('</tr></thead><tbody>');
    for (const row of s.rows) parts.push(`<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`);
    parts.push('</tbody></table>');
  }
  return parts.join('');
}

function messageOf(err: unknown): string {
  return String((err as { message?: unknown })?.message || err);
}

function previewOf(k: KeptValue | undefined): string {
  if (!k || typeof k !== 'object') return '—';
  if ('absent' in k) return '(ausente)';
  if ('bytes' in k) return `(${fmtBytes(k.bytes)}, no guardado entero)`;
  let text: string;
  try {
    text = typeof k.v === 'string' ? k.v : JSON.stringify(k.v);
  } catch {
    text = String(k.v);
  }
  if (text === undefined) return '—';
  return text.length > VIEW_VALUE_PREVIEW ? `${text.slice(0, VIEW_VALUE_PREVIEW)}…` : text;
}

const REASON_ES: Record<string, string> = {
  'server-owned': 'del servidor',
  lossy: 'copia recortada',
  'fill-only': 'solo rellenar',
  'raw-echo': 'eco de un valor viejo',
  'membership-reinsert': 'quitaría algo añadido en otro lugar',
  'membership-drop': 'traería algo quitado en otro lugar',
  'removed-edited-here': 'quitado en otro lugar, editado aquí',
  'normalizer-mismatch': 'normalizador distinto',
  'agent-no-base': 'agente sin base (solo registro)',
  'own-superseded': 'más viejo que otro guardado de la misma pestaña',
};

const SENDER_ES: Record<string, string> = { tab: 'pestaña', agent: 'agente', 'github-pages': 'GitHub Pages' };

export function renderConflictsView(args: { live: ConflictsViewLive; storeRoot: string; foreignDir: string; at: number }): string {
  const { live, storeRoot, foreignDir, at } = args;
  const deps = { storeRoot };
    const sections: ViewSection[] = [];
    sections.push(
      section('Avisos al dueño', () => {
        const alerts = [...live.alerts()].sort((a, b) => b.at - a.at);
        return {
          head: ['Fecha', 'Tipo', 'Mensaje'],
          rows: alerts.map((a) => [esc(fmtDate(a.at)), esc(a.kind), esc(a.message)]),
          empty: 'Ningún aviso.',
        };
      })
    );
    sections.push(
      section('GitHub', () => {
        const gh = (live.status() as { github?: Record<string, unknown> })?.github;
        const show = (k: string, v: unknown) =>
          v === null || v === undefined || v === '' ? '—' : /(Since|At)$/.test(k) ? fmtDate(v) : typeof v === 'object' ? JSON.stringify(v) : v;
        const rows = gh && typeof gh === 'object' ? Object.entries(gh).map(([k, v]) => [esc(k), esc(show(k, v))]) : [];
        return { head: ['Dato', 'Valor'], rows, empty: 'Sin datos de GitHub.' };
      })
    );
    sections.push(
      section(`Registro de no guardados (últimos ${VIEW_NOT_SAVED_DAYS} días, hasta ${VIEW_NOT_SAVED_LINES})`, () => {
        const lines = readNotSavedIndex(deps.storeRoot, {
          sinceMs: at - VIEW_NOT_SAVED_DAYS * 24 * 3600 * 1000,
          limit: VIEW_NOT_SAVED_LINES,
        });
        return {
          note: 'Solo el índice: los cuerpos se quedan en not-saved/ (archivo y posición).',
          head: ['Fecha', 'Motivo', 'Documental', 'Ruta', 'Tamaño', 'Archivo'],
          rows: lines.map((l) => [
            esc(fmtDate(l.at)),
            esc(l.reason),
            esc(l.docId || '—'),
            esc(l.route || '—'),
            esc(fmtBytes(l.bytes)),
            esc(l.file ? `${path.basename(l.file)} @${l.offset}` : '—'),
          ]),
          empty: 'Nada sin guardar en estos días.',
        };
      })
    );
    sections.push(
      section('Últimos valores rechazados por documental (not-saved/latest/)', () => {
        const files = listDir(path.join(deps.storeRoot, 'not-saved', 'latest'), (n) => n.endsWith('.json'));
        return {
          head: ['Documental', 'Tamaño', 'Fecha', 'Archivo'],
          rows: files.slice(0, VIEW_LATEST_MAX).map((f) => [
            esc(decodeName(f.name.replace(/\.json$/, ''))),
            esc(fmtBytes(f.size)),
            esc(fmtDate(f.mtimeMs)),
            esc(f.name),
          ]),
          note: files.length > VIEW_LATEST_MAX ? `${files.length} archivos; se muestran los ${VIEW_LATEST_MAX} más recientes.` : undefined,
          empty: 'Ninguno.',
        };
      })
    );
    sections.push(
      section('En memoria (últimos no guardados de este arranque)', () => {
        const entries = [...live.notSaved().entries()].sort((a, b) => b.at - a.at);
        return {
          note: 'El cuerpo, cuando se guarda aquí, se muestra solo como tamaño.',
          head: ['Fecha', 'Motivo', 'Documental', 'Ruta', 'Tamaño', 'Archivo', 'Cuerpo en memoria'],
          rows: entries.map((e) => [
            esc(fmtDate(e.at)),
            esc(e.reason),
            esc(e.docId || '—'),
            esc(e.route || '—'),
            esc(fmtBytes(e.bytes)),
            esc(e.file ? path.basename(e.file) : '—'),
            esc(typeof e.body === 'string' ? fmtBytes(Buffer.byteLength(e.body, 'utf8')) : '—'),
          ]),
          empty: 'Nada en memoria.',
        };
      })
    );
    sections.push(
      section('Copias en foreign/ (más recientes primero)', () => {
        const files = listDir(foreignDir, () => true);
        return {
          note: `${foreignDir}${files.length > VIEW_FOREIGN_MAX ? ` · ${files.length} archivos; se muestran los ${VIEW_FOREIGN_MAX} más recientes` : ''}`,
          head: ['Fecha', 'Etiqueta', 'Tamaño', 'Archivo'],
          rows: files.slice(0, VIEW_FOREIGN_MAX).map((f) => [
            esc(fmtDate(f.mtimeMs)),
            esc(foreignLabel(f.name)),
            esc(fmtBytes(f.size)),
            esc(f.name),
          ]),
          empty: 'Ninguna copia.',
        };
      })
    );
    sections.push(
      section(`Detector de reversiones (últimas ${VIEW_REVERT_LINES} líneas)`, () => {
        const rows = tailLines(path.join(deps.storeRoot, 'doc-store', 'revert-detector.jsonl'), VIEW_REVERT_LINES, VIEW_REVERT_TAIL_BYTES).map(
          (row) => {
            try {
              const h = JSON.parse(row);
              const p = Array.isArray(h?.path) ? formatPathArg(h.path) : String(h?.path ?? '');
              return [
                esc(fmtDate(h?.at)),
                esc(h?.docId),
                esc(p),
                esc(`${h?.prevRev ?? '?'} → ${h?.rev ?? '?'}`),
                esc(`${h?.prevOriginKey ?? '?'} → ${h?.originKey ?? '?'}`),
                esc(h?.restartWindow ? 'sí' : 'no'),
              ];
            } catch {
              return [esc('—'), esc(row.slice(0, 300)), '', '', '', ''];
            }
          }
        );
        return {
          head: ['Fecha', 'Documental', 'Ruta', 'Rev', 'Origen', 'Tras reinicio'],
          rows,
          empty: 'Ninguna reversión detectada.',
        };
      })
    );
    sections.push(
      section(`Registro técnico: filtro de copias viejas (últimos ${VIEW_CONFLICT_DAYS} días)`, () => {
        if (typeof live.conflicts !== 'function') return { rows: [], empty: 'No disponible en este servidor.' };
        const got = live.conflicts({ days: VIEW_CONFLICT_DAYS, limit: VIEW_CONFLICT_MAX });
        return {
          note:
            'En modo registro todo se aplicó: la lista enseña lo que el filtro habría dejado fuera, con el valor que ' +
            'llegó y el que se conservó o se habría conservado (vista recortada). «No se aplicó» marca lo que el filtro ' +
            'dejó fuera de verdad (P2.3, enforce): se vuelve a aplicar con npm run docs -- reapply <id>. Los valores ' +
            'enteros quedan en doc-store/conflicts/ 30 días.' +
            (got.truncated ? ` Se muestran los ${VIEW_CONFLICT_MAX} más recientes.` : ''),
          head: ['Fecha', 'Documental', 'Ruta', 'Motivo', 'Quién', 'Base (K)', 'Llegó', 'Se conservó', 'Estado'],
          rows: got.entries.map((e) => [
            esc(fmtDate(e.at)),
            esc(e.docId),
            esc(e.path || '(documental entero)'),
            esc(REASON_ES[e.reason] || e.reason),
            esc(`${SENDER_ES[e.sender?.kind] || e.sender?.kind || '?'}${e.sender?.actor ? ` (${e.sender.actor})` : ''}`),
            esc(`${e.k ?? '—'} · ${e.kSource}`),
            esc(previewOf(e.value)),
            esc(previewOf(e.kept)),
            esc(e.applied === false ? `No se aplicó (${e.id})` : 'Aplicado'),
          ]),
          empty: 'Nada que el filtro habría dejado fuera.',
        };
      })
    );
    sections.push(
      section('Copias de GitHub ajenas (últimos 7 días)', () => {
        const diag = typeof live.diagnostics === 'function' ? live.diagnostics(7) : null;
        const days = Array.isArray((diag as { githubDays?: unknown })?.githubDays)
          ? ((diag as { githubDays: Array<Record<string, unknown>> }).githubDays)
          : [];
        return {
          note: 'Subidas a GitHub que no hizo esta Mac. «Sin sello» = páginas que todavía no llevan el sello de copia (P2.2a).',
          head: ['Día', 'Subidas ajenas', 'Sin sello', 'Documentales con sello', 'Sin sello', 'Borrados que aún traían'],
          rows: days
            .filter((d) => Number(d.foreign) > 0)
            .map((d) => [esc(d.day), esc(d.foreign), esc(d.unstampedHeads), esc(d.stamped), esc(d.unstamped), esc(d.tombstoned)]),
          empty: 'Ninguna en estos días.',
        };
      })
    );
    const storeState = live.storeOn ? 'almacén encendido' : 'almacén apagado';
    return [
      '<!doctype html><html lang="es"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>Huellas Master — cambios no aplicados</title>',
      '<style>body{font:14px -apple-system,system-ui,sans-serif;margin:16px;color:#222}h1{font-size:20px}',
      'h2{font-size:16px;margin-top:24px}table{border-collapse:collapse;width:100%;font-size:12px}',
      'th,td{border:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top;word-break:break-all}',
      'th{background:#f4f4f4}.note,.meta{color:#666;font-size:12px}.err{color:#b00}.empty{color:#888}</style>',
      '</head><body>',
      '<h1>Cambios no aplicados y copias apartadas</h1>',
      `<p class="meta">Modo: ${esc(live.outcome)} · ${esc(storeState)} · solo lectura · generado ${esc(fmtDate(at))} (hora de Nueva York)</p>`,
      ...sections.map(renderSection),
      '</body></html>',
    ].join('');
}
