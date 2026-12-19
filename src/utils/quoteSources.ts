// The sources of the quotes shown on screen (quote cards), with their link, for the documentary's YouTube
// description (user, 12/18/2026). Each quote card is found in the research's "CITAS PARA PANTALLA" list, whose
// [n] points to a line of its "REFERENCIAS" list, where the link is.
import { quoteKey } from './docGraphics';

interface QuoteCardLike {
  kind?: string;
  quote?: string;
  source?: string;
  startSec?: number;
}

const URL_RE = /https?:\/\/[^\s<>()«»"]+[^\s<>()«»".,;:]/g;

/** [n] → the link of that reference (the last address on its line) */
export function researchReferenceLinks(research: string): Map<number, string> {
  const out = new Map<number, string>();
  const text = String(research || '').replace(/\r\n/g, '\n');
  const head = /REFERENCIAS|REFERENCES/i.exec(text);
  if (!head) return out;
  for (const raw of text.slice(head.index).split('\n')) {
    const m = /^\s*(?:[-*•]\s*)?\[(\d+)\]\s*(.+)$/.exec(raw.replace(/\*\*/g, ''));
    if (!m) continue;
    const urls = m[2].match(URL_RE);
    if (urls && !out.has(Number(m[1]))) out.set(Number(m[1]), urls[urls.length - 1]);
  }
  return out;
}

/** The research's quote lines: the quote's key and the [n] written after it */
function researchQuoteRefs(research: string): Array<{ key: string; refs: number[] }> {
  const text = String(research || '').replace(/\r\n/g, '\n');
  const out: Array<{ key: string; refs: number[] }> = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\*\*/g, '');
    const m = /[«"“](.{8,}?)[»"”]\s*[—–-]+\s*(.+)$/.exec(line);
    if (!m) continue;
    const refs = Array.from(m[2].matchAll(/\[(\d+)\]/g)).map((r) => Number(r[1]));
    if (refs.length) out.push({ key: quoteKey(m[1]), refs });
  }
  return out;
}

const cleanSource = (s: string) =>
  String(s || '')
    .replace(/^\s*(?:fuente|source)\s*:\s*/i, '')
    .replace(/(?:\s*\[\d+\])+\s*\.?\s*$/, '')
    .replace(/[.\s]+$/, '')
    .trim();

/**
 * The block for the description: one line per source of the quotes on screen (in the order they appear), with
 * its link when the research has one. '' when the documentary shows no quote.
 */
export function buildQuoteSourcesBlock(
  graphics: QuoteCardLike[] | null | undefined,
  research: string | null | undefined,
  lang: 'es' | 'en' = 'es'
): string {
  const cards = (Array.isArray(graphics) ? graphics : [])
    .filter((g) => g && g.kind === 'quote_card' && String(g.quote || '').trim() && cleanSource(g.source || ''))
    .sort((a, b) => (Number(a.startSec) || 0) - (Number(b.startSec) || 0));
  if (!cards.length) return '';
  const links = researchReferenceLinks(research || '');
  const quoteRefs = researchQuoteRefs(research || '');
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const g of cards) {
    const key = quoteKey(g.quote || '');
    const hit = quoteRefs.find((q) => q.key === key || (key.length >= 20 && (q.key.startsWith(key.slice(0, 40)) || key.startsWith(q.key.slice(0, 40)))));
    const url = hit ? hit.refs.map((n) => links.get(n)).find(Boolean) || '' : '';
    const source = cleanSource(g.source || '');
    const id = `${source.toLowerCase()}|${url}`;
    if (seen.has(id)) continue;
    seen.add(id);
    lines.push(`• ${source}${url ? ` — ${url}` : ''}`);
  }
  return `${lang === 'en' ? 'Quote sources:' : 'Fuentes de las citas:'}\n${lines.join('\n')}`;
}
