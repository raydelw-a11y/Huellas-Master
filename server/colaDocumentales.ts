/**
 * Live inventory & network status aggregator for full-length Documentaries inside Cola de Videos
 * (Raydel, 01/01/2027 2:45 PM: "que documentales estan listos para subir a facebook? incluye una
 * seccion en cola de videos para los documentales tambien para tener control de todos y en que
 * redes estan publicados").
 *
 * Self-updating on every read:
 *  1. Live documentaries from docStore (`readDocumentaries`) + disk scan of `06_Video_Final/`.
 *  2. Verified network audit markdown inventories in `~/claude/despachador/copias/`:
 *     - `youtube-documentales-completos.md`
 *     - `facebook-documentales-completos.md`
 *     - `tiktok-documentales-completos.md`
 *  3. Documentary entries in `cola.json` (`pieceType === 'documental'`).
 *  4. Local state overrides in `<colaDir>/documentales-estado.json` (for newer uploads like Video 34
 *     on FB/Rumble or explicit Raydel OKs).
 *
 * Strict honesty rule: unverified networks (e.g. Rumble without full audit) are ALWAYS marked
 * `'unverified'` ("Sin verificar"), NEVER falsely marked `'published'` or `'not_published'`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DocNetworkKey = 'youtube' | 'facebook' | 'rumble' | 'tiktok';
export type DocNetworkStatus = 'published' | 'not_published' | 'unverified';
export type DocFacebookReadiness = 'ready' | 'needs_compression' | 'published' | 'in_icloud' | 'no_copy';
export type DocRumbleReadiness = 'ready' | 'published' | 'in_icloud' | 'no_copy';

export const FACEBOOK_MAX_BYTES = 4_000_000_000; // 4.00 GB conservative decimal Facebook hard limit (Skeptic #2)
export const RUMBLE_MAX_BYTES = 15_000_000_000; // 15.00 GB Rumble limit
export const TIKTOK_MAX_BYTES = 4_000_000_000; // 4.00 GB TikTok limit
export const YOUTUBE_MAX_BYTES = 256_000_000_000; // 256 GB YouTube limit

export interface DocNetworkRecord {
  status: DocNetworkStatus;
  url: string;
  at: string;
  lang: string; // 'ES' | 'EN' | 'ES/EN' | ''
  title?: string;
}

export interface DocExportFileInfo {
  fileName: string;
  /** Absolute path on disk (server-side only, used for real SHA-256 hashing on approve). */
  fullPath?: string;
  network: DocNetworkKey | 'other';
  lang: 'ES' | 'EN' | '';
  sizeBytes: number;
  sizeGb: number;
  mtimeMs: number;
  fileKey: string;
  overFbLimit: boolean;
  inIcloud: boolean;
}

export interface DocPendingUploadOrder {
  orderId: string;
  network: DocNetworkKey;
  fileName: string;
  fileKey: string;
  contentSha256: string;
  sizeGb: number;
  lang: 'EN';
  approvedAt: string;
  approvedBy: string;
  notifiedAt?: string;
  invalidated?: boolean;
}

export interface DocNetworkUploadEligibility {
  eligible: boolean;
  reason: string;
  copy: DocExportFileInfo | null;
  pendingOrder: DocPendingUploadOrder | null;
}

export interface ColaDocumentalEntry {
  key: string;
  docId: string;
  videoNumber: number | null;
  title: string;
  duration: string;
  publishedLanguages: string[];
  raydelOk: boolean;
  raydelOkAt: string;
  raydelOkBy: string;
  facebookReadiness: DocFacebookReadiness;
  facebookReadyCopy: DocExportFileInfo | null;
  rumbleReadiness: DocRumbleReadiness;
  rumbleReadyCopy: DocExportFileInfo | null;
  uploadEligibility: Record<DocNetworkKey, DocNetworkUploadEligibility>;
  pendingOrders: Partial<Record<DocNetworkKey, DocPendingUploadOrder>>;
  copies: DocExportFileInfo[];
  networks: Record<DocNetworkKey, DocNetworkRecord>;
  notes: string;
  source: 'docstore' | 'inventory_only';
}

export interface ColaDocumentalesSnapshot {
  ok: true;
  updatedAt: string;
  audits: {
    youtube: string;
    facebook: string;
    tiktok: string;
    rumble: string;
  };
  counts: {
    total: number;
    readyForFacebook: number;
    readyForRumble: number;
    readyForFbOrRumble: number;
    missingOnFacebook: number;
    missingOnRumble: number;
    needsCompressionForFacebook: number;
    missingRaydelOk: number;
    publishedYoutube: number;
    publishedFacebook: number;
    publishedRumble: number;
    publishedTiktok: number;
  };
  items: ColaDocumentalEntry[];
}

export interface DocStoreDocLike {
  id: string;
  title?: string;
  publishTitle?: string;
  videoNumber?: number;
  downloadFolderPath?: string;
  selectedLanguage?: string;
}

export interface ParsedInventoryRow {
  network: 'youtube' | 'facebook' | 'rumble' | 'tiktok';
  date: string;
  duration: string;
  lang: string;
  title: string;
  url: string;
  explicitDocId: string;
}

export interface DocManualOverride {
  docId?: string;
  key?: string;
  title?: string;
  raydelOk?: boolean;
  raydelOkAt?: string;
  raydelOkBy?: string;
  notes?: string;
  networks?: Partial<Record<DocNetworkKey, Partial<DocNetworkRecord>>>;
  pendingOrders?: Partial<Record<DocNetworkKey, DocPendingUploadOrder>>;
  updatedAt?: string;
  updatedBy?: string;
}

const STOPWORDS = new Set([
  'el', 'la', 'los', 'las', 'de', 'del', 'en', 'un', 'una', 'y', 'a', 'por', 'para', 'con', 'sin', 'que',
  'como', 'asi', 'era', 'fue', 'fueron', 'al', 'su', 'sus', 'se', 'lo', 'le', 'mas', 'sobre', 'tras',
  'the', 'of', 'in', 'to', 'and', 'a', 'an', 'for', 'on', 'at', 'how', 'why', 'was', 'were', 'from',
  'documental', 'completo', 'documentary', 'huellas', 'humanidad', 'video', 'reel', 'ep', 'cap', 'parte',
  'reconstruccion', 'ia', 'construccion',
]);

function normText(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function significantTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of normText(s).split(' ')) {
    if (w.length >= 3 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function extractDocNumber(title: string, explicit?: number): number | null {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
  const m = String(title || '').match(/\b(?:video|reel|ep\.?)\s*0*(\d{1,3})\b/i);
  return m ? Number(m[1]) : null;
}

function inferLangFromTitle(title: string, defaultLang = 'ES'): string {
  const t = String(title || '');
  if (/\b(?:documentary|why|how|secret\s+city|treasure|flaw\s+that\s+sank)\b/i.test(t) && !/[áéíóúñ¿¡]/i.test(t)) {
    return 'EN';
  }
  return defaultLang;
}

function extractMarkdownUrl(cell: string): string {
  const s = String(cell || '').trim();
  const md = s.match(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/i);
  if (md) return md[1];
  const bare = s.match(/https?:\/\/[^\s|]+/i);
  return bare ? bare[0] : '';
}

function extractAuditDate(md: string): string {
  const m1 = md.match(/\*\*Consultado:\*\*\s*([^\n]+)/i);
  if (m1) return m1[1].trim();
  const m2 = md.match(/\*\*Fecha y hora de auditoría:\*\*\s*`?([^`\n]+)/i);
  if (m2) return m2[1].trim();
  return '';
}

/** Parses `youtube`, `facebook`, `rumble`, or `tiktok` documentary inventory markdown tables. */
export function parseDocumentalesInventoryMd(
  md: string,
  network: 'youtube' | 'facebook' | 'rumble' | 'tiktok'
): { auditDate: string; rows: ParsedInventoryRow[] } {
  const auditDate = extractAuditDate(md);
  const rows: ParsedInventoryRow[] = [];
  const hasBlock1Heading = /^##\s+Bloque\s+1\b/im.test(String(md || ''));
  let inBlock1 = network === 'youtube' || !hasBlock1Heading;
  for (const rawLine of String(md || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+Bloque\s+1\b/i.test(line)) {
      inBlock1 = true;
      continue;
    }
    if (inBlock1 && /^##\s+/.test(line) && !/^##\s+Bloque\s+1\b/i.test(line)) {
      inBlock1 = false;
      continue;
    }
    if (!inBlock1 || !line.startsWith('|')) continue;
    // Split pipe cells while keeping escaped `\|` inside titles
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split(/(?<!\\)\|/)
      .map((c) => c.replace(/\\\|/g, '|').trim());
    if (parts.length < 5) continue;
    if (!/^\d+$/.test(parts[0])) continue;

    if (network === 'youtube') {
      const date = parts[1];
      const duration = parts[2];
      const title = parts[3];
      const url = extractMarkdownUrl(parts[4]);
      if (!url) continue;
      rows.push({
        network,
        date,
        duration,
        lang: inferLangFromTitle(title, 'ES'),
        title,
        url,
        explicitDocId: '',
      });
    } else if (network === 'facebook' || network === 'rumble') {
      // | # | Fecha | Dur. | Idioma | Título | Enlace |
      if (parts.length < 6) continue;
      const date = parts[1].replace(/`/g, '').trim();
      const duration = parts[2];
      const langMatch = parts[3].match(/\b(ES\/EN|EN\/ES|ES|EN)\b/i);
      const lang = langMatch ? langMatch[1].toUpperCase() : parts[3].toUpperCase();
      const title = parts[4];
      const url = extractMarkdownUrl(parts[5]);
      if (!url) continue;
      rows.push({ network, date, duration, lang, title, url, explicitDocId: '' });
    } else {
      // tiktok: | # | Fecha | Dur. | Idioma | Título | Enlace | docId |
      if (parts.length < 6) continue;
      const date = parts[1].replace(/`/g, '').trim();
      const duration = parts[2];
      const langMatch = parts[3].match(/\b(ES\/EN|EN\/ES|ES|EN)\b/i);
      const lang = langMatch ? langMatch[1].toUpperCase() : parts[3].toUpperCase();
      const title = parts[4];
      const url = extractMarkdownUrl(parts[5]);
      const docCell = parts[6] || '';
      const docMatch = docCell.match(/`(doc-[a-z0-9-]+)`/i);
      if (!url) continue;
      rows.push({
        network,
        date,
        duration,
        lang,
        title,
        url,
        explicitDocId: docMatch ? docMatch[1] : '',
      });
    }
  }
  return { auditDate, rows };
}

function classifyExportFile(fileName: string, docIsEnglish: boolean): Omit<DocExportFileInfo, 'sizeBytes' | 'sizeGb' | 'mtimeMs' | 'fileKey' | 'overFbLimit' | 'inIcloud'> {
  const cleanName = fileName.replace(/^\./, '').replace(/\.icloud$/i, '');
  const lower = cleanName.toLowerCase();
  let network: DocExportFileInfo['network'] = 'other';
  if (/facebook|_fb\b|\bfb_/.test(lower)) network = 'facebook';
  else if (/youtube|_yt\b|\byt_/.test(lower)) network = 'youtube';
  else if (/rumble/.test(lower)) network = 'rumble';
  else if (/tiktok/.test(lower)) network = 'tiktok';

  let lang: 'ES' | 'EN' | '' = '';
  if (/(?:^|[_\s-])en(?:[_\s.-]|$)|english/i.test(cleanName)) lang = 'EN';
  else if (/(?:^|[_\s-])es(?:[_\s.-]|$)|espanol|español/i.test(cleanName)) lang = 'ES';
  else if (docIsEnglish) lang = 'EN';
  else lang = 'ES';

  return { fileName: cleanName, network, lang };
}

export function scanDocExportCopies(downloadFolderPath: string, docIsEnglish: boolean): DocExportFileInfo[] {
  if (!downloadFolderPath) return [];
  const dir = path.join(downloadFolderPath, '06_Video_Final');
  if (!fs.existsSync(dir)) return [];
  const out: DocExportFileInfo[] = [];
  try {
    for (const entry of fs.readdirSync(dir).sort()) {
      if (entry === '.DS_Store') continue;
      // Skeptic #4: never expose temporary/in-progress exports or files modified in the last 15 seconds
      if (/\.(?:tmp|part|downloading|nueva)$/i.test(entry) || /^loudnorm_\d+/i.test(entry)) continue;
      const isIcloud = /^\..+\.mp4\.icloud$/i.test(entry);
      const isMp4 = !entry.startsWith('.') && /\.mp4$/i.test(entry);
      if (!isMp4 && !isIcloud) continue;
      const fullPath = path.join(dir, entry);
      let sizeBytes = 0;
      let mtimeMs = 0;
      if (!isIcloud) {
        try {
          const st = fs.statSync(fullPath);
          sizeBytes = st.size;
          mtimeMs = Math.round(st.mtimeMs);
          if (Date.now() - st.mtimeMs < 15_000) continue; // still being written / unstable
        } catch {
          sizeBytes = 0;
        }
        // Skip tiny broken placeholders (< 10 MB)
        if (sizeBytes < 10 * 1024 * 1024) continue;
      }
      const meta = classifyExportFile(entry, docIsEnglish);
      out.push({
        ...meta,
        ...(isIcloud ? {} : { fullPath }),
        sizeBytes,
        sizeGb: Number((sizeBytes / 1_000_000_000).toFixed(2)),
        mtimeMs,
        fileKey: `${meta.fileName}|${sizeBytes}|${mtimeMs}`,
        overFbLimit: !isIcloud && sizeBytes > FACEBOOK_MAX_BYTES,
        inIcloud: isIcloud,
      });
    }
  } catch {}
  return out;
}

/** Deterministic similarity score between an inventory title and a documentary title. */
function titleMatchScore(a: string, b: string): number {
  const ta = significantTokens(a);
  const tb = significantTokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  if (shared === 0) return 0;
  const minSize = Math.min(ta.size, tb.size);
  const overlap = shared / minSize;
  const union = new Set([...ta, ...tb]).size;
  const jaccard = shared / union;
  // Require at least 2 shared significant tokens OR 1 strong proper-noun token with high overlap (e.g. "krakatoa", "titanic", "tenochtitlan", "penicilina", "pompeya", "giza", "alcatraz", "mariel", "teotihuacan", "reichstag")
  const hasUniqueAnchor = [...ta].some(
    (t) =>
      tb.has(t) &&
      t.length >= 6 &&
      /^(?:krakatoa|titanic|tenochtitlan|penicilina|pompeya|alcatraz|mariel|teotihuacan|reichstag|antioquia|nazaret|nazareth|neandertal|neandertales|ushuaia|polonia|manhattan|penicillin|empire|flota|indias|1715|1885|1906|1910|1959|2004|1347|1098)$/.test(
        t
      )
  );
  if (shared >= 2 && (overlap >= 0.45 || jaccard >= 0.25)) return shared * 10 + jaccard;
  if (hasUniqueAnchor && overlap >= 0.3) return 8 + jaccard;
  return 0;
}

function isTestStubDoc(d: DocStoreDocLike): boolean {
  const t = String(d.title || '').trim();
  return /^prueba(?:\s|$)/i.test(t) || /^titanic en proceso$/i.test(t);
}

function readManualOverrides(filePath: string): Record<string, DocManualOverride> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.docs && typeof parsed.docs === 'object') {
      return parsed.docs as Record<string, DocManualOverride>;
    }
  } catch {}
  return {};
}

export function buildColaDocumentalesSnapshot(opts: {
  docs: readonly DocStoreDocLike[];
  colaItems?: readonly any[];
  inventoriesDir?: string;
  overridesFile?: string;
  scanCopies?: (downloadFolderPath: string, docIsEnglish: boolean) => DocExportFileInfo[];
}): ColaDocumentalesSnapshot {
  const invDir = opts.inventoriesDir || path.join(os.homedir(), 'claude', 'despachador', 'copias');
  const scanner = opts.scanCopies || scanDocExportCopies;

  const readInv = (file: string, net: 'youtube' | 'facebook' | 'rumble' | 'tiktok') => {
    const p = path.join(invDir, file);
    if (!fs.existsSync(p)) return { exists: false, auditDate: '', rows: [] as ParsedInventoryRow[] };
    try {
      const parsed = parseDocumentalesInventoryMd(fs.readFileSync(p, 'utf8'), net);
      return { exists: true, ...parsed };
    } catch {
      return { exists: false, auditDate: '', rows: [] as ParsedInventoryRow[] };
    }
  };

  const ytInv = readInv('youtube-documentales-completos.md', 'youtube');
  const fbInv = readInv('facebook-documentales-completos.md', 'facebook');
  const rbInv = readInv('rumble-documentales-completos.md', 'rumble');
  const ttInv = readInv('tiktok-documentales-completos.md', 'tiktok');

  const emptyNet = (audited: boolean): DocNetworkRecord => ({
    status: audited ? 'not_published' : 'unverified',
    url: '',
    at: '',
    lang: '',
  });

  const entries: ColaDocumentalEntry[] = [];
  const byDocId = new Map<string, ColaDocumentalEntry>();

  // 1) Seed from all real docStore documentaries
  const docExtraTitles = new Map<string, string[]>();
  for (const d of opts.docs) {
    if (!d?.id || isTestStubDoc(d)) continue;
    const title = String(d.title || d.publishTitle || d.id).trim();
    const extras: string[] = [];
    if (d.publishTitle && String(d.publishTitle).trim() !== title) extras.push(String(d.publishTitle).trim());
    if (/torres gemelas.*escondida|escondida.*torres gemelas/i.test(title)) {
      extras.push('The Secret City Under the World Trade Center in 1999');
    }
    if (/1715.*treasure|treasure.*1715/i.test(title)) {
      extras.push("Why Spain's 1715 Treasure Still Washes Ashore");
    }
    if (/flota de indias/i.test(title)) {
      extras.push('The Spanish Treasure Fleet Hurricanes Pirates San Jose Galleon');
    }
    if (/nazareth/i.test(title)) extras.push('Así era vivir en Nazaret antes de Cristo');
    if (extras.length) docExtraTitles.set(d.id, extras);
    const videoNumber = extractDocNumber(title, d.videoNumber);
    const isEnDoc =
      /^en/i.test(String(d.selectedLanguage || '')) ||
      /\b(?:treasure\s+fleet|anne\s+bonny|mary\s+read)\b/i.test(title);
    const copies = scanner(String(d.downloadFolderPath || ''), isEnDoc);
    const entry: ColaDocumentalEntry = {
      key: d.id,
      docId: d.id,
      videoNumber,
      title,
      duration: '',
      publishedLanguages: [],
      raydelOk: false,
      raydelOkAt: '',
      raydelOkBy: '',
      facebookReadiness: 'no_copy',
      facebookReadyCopy: null,
      rumbleReadiness: 'no_copy',
      rumbleReadyCopy: null,
      uploadEligibility: {
        youtube: { eligible: false, reason: 'Sin copia EN local', copy: null, pendingOrder: null },
        facebook: { eligible: false, reason: 'Sin copia EN ≤ 4 GB', copy: null, pendingOrder: null },
        rumble: { eligible: false, reason: 'Sin copia EN local', copy: null, pendingOrder: null },
        tiktok: { eligible: false, reason: 'Sin copia EN ≤ 4 GB', copy: null, pendingOrder: null },
      },
      pendingOrders: {},
      copies,
      networks: {
        youtube: emptyNet(ytInv.exists),
        facebook: emptyNet(fbInv.exists),
        rumble: emptyNet(rbInv.exists),
        tiktok: emptyNet(ttInv.exists),
      },
      notes: '',
      source: 'docstore',
    };
    entries.push(entry);
    byDocId.set(d.id, entry);
  }

  // Helper to find best matching entry for an inventory row (or create an inventory-only entry)
  const attachInventoryRow = (row: ParsedInventoryRow) => {
    let target: ColaDocumentalEntry | null = null;
    if (row.explicitDocId && byDocId.has(row.explicitDocId)) {
      target = byDocId.get(row.explicitDocId)!;
    }
    if (!target) {
      let bestScore = 0;
      let secondScore = 0;
      let bestEntry: ColaDocumentalEntry | null = null;
      for (const e of entries) {
        // Check documentary title, publishTitle/aliases, AND any already-linked network title (TikTok carries explicit docIds!)
        const candidates = [
          e.title,
          ...(docExtraTitles.get(e.docId) || []),
          e.networks.tiktok.title || '',
          e.networks.youtube.title || '',
          e.networks.facebook.title || '',
        ].filter(Boolean);
        let sc = 0;
        for (const cand of candidates) {
          const s = titleMatchScore(row.title, cand);
          if (s > sc) sc = s;
        }
        if (sc > bestScore) {
          secondScore = bestScore;
          bestScore = sc;
          bestEntry = e;
        } else if (sc > secondScore) {
          secondScore = sc;
        }
      }
      // Accept match if unambiguous
      if (bestEntry && bestScore >= 8 && bestScore - secondScore >= 1.5) {
        target = bestEntry;
      }
    }
    if (!target) {
      const slug = normText(row.title).split(' ').slice(0, 5).join('-') || `${row.network}-${entries.length + 1}`;
      const key = `hist-${slug}`;
      target = {
        key,
        docId: '',
        videoNumber: extractDocNumber(row.title),
        title: row.title,
        duration: row.duration,
        publishedLanguages: [],
        raydelOk: false,
        raydelOkAt: '',
        raydelOkBy: '',
        facebookReadiness: 'no_copy',
        facebookReadyCopy: null,
        rumbleReadiness: 'no_copy',
        rumbleReadyCopy: null,
        uploadEligibility: {
          youtube: { eligible: false, reason: 'Sin copia EN local', copy: null, pendingOrder: null },
          facebook: { eligible: false, reason: 'Sin copia EN ≤ 4 GB', copy: null, pendingOrder: null },
          rumble: { eligible: false, reason: 'Sin copia EN local', copy: null, pendingOrder: null },
          tiktok: { eligible: false, reason: 'Sin copia EN ≤ 4 GB', copy: null, pendingOrder: null },
        },
        pendingOrders: {},
        copies: [],
        networks: {
          youtube: emptyNet(ytInv.exists),
          facebook: emptyNet(fbInv.exists),
          rumble: emptyNet(rbInv.exists),
          tiktok: emptyNet(ttInv.exists),
        },
        notes: 'Histórico (sin carpeta activa en la página)',
        source: 'inventory_only',
      };
      entries.push(target);
    }
    if (!target.duration && row.duration) target.duration = row.duration;
    target.networks[row.network] = {
      status: 'published',
      url: row.url,
      at: row.date,
      lang: row.lang || 'ES',
      title: row.title,
    };
  };

  // Attach in order: TikTok first (has explicit docIds!), then YouTube, then Facebook, then Rumble
  for (const r of ttInv.rows) attachInventoryRow(r);
  for (const r of ytInv.rows) attachInventoryRow(r);
  for (const r of fbInv.rows) attachInventoryRow(r);
  for (const r of rbInv.rows) attachInventoryRow(r);

  // 2) Overlay documentary items from cola.json
  for (const item of Array.isArray(opts.colaItems) ? opts.colaItems : []) {
    if (!item || item.pieceType !== 'documental') continue;
    let target: ColaDocumentalEntry | null = null;
    if (item.docId && byDocId.has(String(item.docId))) {
      target = byDocId.get(String(item.docId))!;
    } else {
      const hint = `${item.docLabel || ''} ${item.title || ''}`.trim();
      let bestScore = 0;
      for (const e of entries) {
        const sc = titleMatchScore(hint, e.title);
        if (sc > bestScore) {
          bestScore = sc;
          target = e;
        }
      }
      if (bestScore < 8) target = null;
    }
    if (!target) continue;
    // Skeptic #1: Raydel's OK is ONLY valid when bound to a specific approved file/version (not invalidated, and matching a current copy if present)
    const approvedFn = String(item.approvedFilename || '').trim();
    const matchesCurrentCopy = !approvedFn || !target.copies.length || target.copies.some((c) => c.fileName === approvedFn);
    if (item.approvedAt && item.approvedBy && !item.approvalInvalidated && matchesCurrentCopy) {
      target.raydelOk = true;
      target.raydelOkAt = String(item.approvedAt);
      target.raydelOkBy = String(item.approvedBy);
    }
    const itemLang = String(item.lang || '').toUpperCase();
    for (const net of ['youtube', 'facebook', 'rumble', 'tiktok'] as const) {
      const n = item.networks?.[net];
      if (n && n.published) {
        const prevLang = target.networks[net].lang;
        const mergedLang =
          prevLang && itemLang && prevLang !== itemLang ? `${prevLang}/${itemLang}` : itemLang || prevLang || 'EN';
        target.networks[net] = {
          status: 'published',
          url: String(n.url || target.networks[net].url || ''),
          at: String(n.at || target.networks[net].at || ''),
          lang: mergedLang,
          title: String(item.title || target.networks[net].title || ''),
        };
      }
    }
  }

  // 3) Overlay persisted local overrides (`documentales-estado.json`)
  const overrides = opts.overridesFile ? readManualOverrides(opts.overridesFile) : {};
  for (const [k, ov] of Object.entries(overrides)) {
    if (!ov || typeof ov !== 'object') continue;
    const target =
      (ov.docId && byDocId.get(ov.docId)) ||
      entries.find((e) => e.key === k || e.docId === k) ||
      null;
    if (!target) continue;
    if (ov.notes) target.notes = String(ov.notes);
    if (ov.pendingOrders && typeof ov.pendingOrders === 'object') {
      for (const net of ['youtube', 'facebook', 'rumble', 'tiktok'] as const) {
        const po = ov.pendingOrders[net];
        if (!po || typeof po !== 'object' || !po.fileKey) continue;
        if (target.networks[net].status === 'published') continue;
        // Skeptic #2: keep stale pending orders explicitly flagged (invalidated: true) instead of silently hiding them
        const matchingCopy = target.copies.find((c) => !c.inIcloud && c.fileKey === po.fileKey);
        const invalidated = !matchingCopy || po.invalidated === true;
        target.pendingOrders[net] = { ...po, invalidated };
        if (!invalidated && !target.raydelOk && po.approvedAt && po.approvedBy) {
          target.raydelOk = true;
          target.raydelOkAt = po.approvedAt;
          target.raydelOkBy = po.approvedBy;
        }
      }
    }
    if (ov.networks && typeof ov.networks === 'object') {
      for (const net of ['youtube', 'facebook', 'rumble', 'tiktok'] as const) {
        const patch = ov.networks[net];
        if (!patch || typeof patch !== 'object') continue;
        if (patch.status === 'not_published' || patch.status === 'unverified') {
          target.networks[net] = { status: patch.status, url: '', at: '', lang: '' };
        } else {
          target.networks[net] = {
            ...target.networks[net],
            ...(patch.status ? { status: patch.status } : {}),
            ...(patch.url !== undefined ? { url: String(patch.url) } : {}),
            ...(patch.at !== undefined ? { at: String(patch.at) } : {}),
            ...(patch.lang !== undefined ? { lang: String(patch.lang) } : {}),
          };
        }
      }
    }
  }

  // 4) Finalize computed fields (publishedLanguages, facebookReadiness, facebookReadyCopy)
  for (const e of entries) {
    const langs = new Set<string>();
    for (const net of ['youtube', 'facebook', 'rumble', 'tiktok'] as const) {
      if (e.networks[net].status === 'published' && e.networks[net].lang) {
        for (const l of e.networks[net].lang.split('/')) {
          if (l.trim()) langs.add(l.trim().toUpperCase());
        }
      }
    }
    e.publishedLanguages = [...langs];

    // Pick best Facebook-ready copy (prefer explicit facebook EN <= 4GB, then any facebook <= 4GB, then any <= 4GB)
    const fbCopies = e.copies.filter((c) => c.network === 'facebook');
    const fbUnder4 = fbCopies
      .filter((c) => !c.inIcloud && !c.overFbLimit)
      .sort((a, b) => (b.lang === 'EN' ? 1 : 0) - (a.lang === 'EN' ? 1 : 0) || b.sizeBytes - a.sizeBytes);
    const fbOver4 = fbCopies.filter((c) => !c.inIcloud && c.overFbLimit);
    const fbIcloud = fbCopies.filter((c) => c.inIcloud);

    if (e.networks.facebook.status === 'published') {
      e.facebookReadiness = 'published';
      e.facebookReadyCopy = fbUnder4[0] || fbOver4[0] || null;
    } else if (fbUnder4.length > 0) {
      e.facebookReadiness = 'ready';
      e.facebookReadyCopy = fbUnder4[0];
    } else if (fbOver4.length > 0) {
      e.facebookReadiness = 'needs_compression';
      e.facebookReadyCopy = fbOver4[0];
    } else if (fbIcloud.length > 0) {
      e.facebookReadiness = 'in_icloud';
      e.facebookReadyCopy = fbIcloud[0];
    } else {
      e.facebookReadiness = 'no_copy';
      e.facebookReadyCopy = null;
    }

    // Rumble readiness: prefer explicit rumble MP4 (EN first), else any local <= 15 GB MP4 (e.g. 4K Facebook EN/ES copy)
    const rumbleMaxBytes = 15_000_000_000;
    const rbLocal = e.copies
      .filter((c) => !c.inIcloud && c.sizeBytes <= rumbleMaxBytes)
      .sort(
        (a, b) =>
          (b.network === 'rumble' ? 1 : 0) - (a.network === 'rumble' ? 1 : 0) ||
          (b.lang === 'EN' ? 1 : 0) - (a.lang === 'EN' ? 1 : 0) ||
          b.sizeBytes - a.sizeBytes
      );
    const rbIcloud = e.copies.filter((c) => c.inIcloud && (c.network === 'rumble' || c.network === 'facebook'));
    if (e.networks.rumble.status === 'published') {
      e.rumbleReadiness = 'published';
      e.rumbleReadyCopy = rbLocal[0] || null;
    } else if (rbLocal.length > 0) {
      e.rumbleReadiness = 'ready';
      e.rumbleReadyCopy = rbLocal[0];
    } else if (rbIcloud.length > 0) {
      e.rumbleReadiness = 'in_icloud';
      e.rumbleReadyCopy = rbIcloud[0];
    } else {
      e.rumbleReadiness = 'no_copy';
      e.rumbleReadyCopy = null;
    }

    // Per-network upload eligibility (Raydel 03:20 PM + rule 3: ONLY English copies within each network's size limit!)
    for (const net of ['youtube', 'facebook', 'rumble', 'tiktok'] as const) {
      e.uploadEligibility[net] = computeDocNetworkUploadEligibility(e, net);
    }
  }

  // Sort: Ready for FB first, then needs_compression, then docstore newest videoNumber desc, then inventory_only
  const readinessRank: Record<DocFacebookReadiness, number> = {
    ready: 0,
    needs_compression: 1,
    in_icloud: 2,
    no_copy: 3,
    published: 4,
  };
  entries.sort((a, b) => {
    const r = readinessRank[a.facebookReadiness] - readinessRank[b.facebookReadiness];
    if (r !== 0) return r;
    if (a.source !== b.source) return a.source === 'docstore' ? -1 : 1;
    const na = a.videoNumber ?? -1;
    const nb = b.videoNumber ?? -1;
    if (na !== nb) return nb - na;
    return a.title.localeCompare(b.title);
  });

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    audits: {
      youtube: ytInv.auditDate || 'Sin auditoría',
      facebook: fbInv.auditDate || 'Sin auditoría',
      tiktok: ttInv.auditDate || 'Sin auditoría',
      rumble: rbInv.exists ? rbInv.auditDate || 'Auditado' : 'Sin auditoría completa (solo enlaces verificados)',
    },
    counts: {
      total: entries.length,
      readyForFacebook: entries.filter((e) => e.facebookReadiness === 'ready').length,
      readyForRumble: entries.filter((e) => e.rumbleReadiness === 'ready').length,
      readyForFbOrRumble: entries.filter((e) => e.facebookReadiness === 'ready' || e.rumbleReadiness === 'ready').length,
      missingOnFacebook: entries.filter((e) => e.networks.facebook.status !== 'published').length,
      missingOnRumble: entries.filter((e) => e.networks.rumble.status !== 'published').length,
      needsCompressionForFacebook: entries.filter((e) => e.facebookReadiness === 'needs_compression').length,
      missingRaydelOk: entries.filter((e) => !e.raydelOk && (e.facebookReadiness === 'ready' || e.rumbleReadiness === 'ready')).length,
      publishedYoutube: entries.filter((e) => e.networks.youtube.status === 'published').length,
      publishedFacebook: entries.filter((e) => e.networks.facebook.status === 'published').length,
      publishedRumble: entries.filter((e) => e.networks.rumble.status === 'published').length,
      publishedTiktok: entries.filter((e) => e.networks.tiktok.status === 'published').length,
    },
    items: entries,
  };
}

const NETWORK_MAX_BYTES: Record<DocNetworkKey, number> = {
  facebook: FACEBOOK_MAX_BYTES,
  rumble: RUMBLE_MAX_BYTES,
  tiktok: TIKTOK_MAX_BYTES,
  youtube: YOUTUBE_MAX_BYTES,
};

/** Computes streaming SHA-256 of an on-disk MP4 file (Skeptic #1: bind approval to real file content, not just metadata). */
export function computeDocFileSha256Stream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Resolves whether a documentary has a ready local ENGLISH copy within the size limit for `network`
 * (Raydel 03:20 PM + rule 3: "A las redes, solo inglés").
 * Skeptic #3: strictly blocks `'unverified'` networks until audited so we never duplicate an already-uploaded video.
 */
export function computeDocNetworkUploadEligibility(
  entry: Pick<ColaDocumentalEntry, 'copies' | 'networks' | 'pendingOrders'>,
  network: DocNetworkKey
): DocNetworkUploadEligibility {
  if (entry.networks[network]?.status === 'published') {
    return { eligible: false, reason: 'Ya publicado', copy: null, pendingOrder: null };
  }
  if (entry.networks[network]?.status === 'unverified') {
    return { eligible: false, reason: 'Red sin verificar (auditar primero)', copy: null, pendingOrder: null };
  }
  const pending = entry.pendingOrders?.[network] || null;
  if (pending && !pending.invalidated) {
    const matchCopy = entry.copies.find((c) => !c.inIcloud && c.fileKey === pending.fileKey) || null;
    return { eligible: false, reason: 'Pedido ya enviado', copy: matchCopy, pendingOrder: pending };
  }
  const maxBytes = NETWORK_MAX_BYTES[network];
  const enCopies = entry.copies.filter((c) => c.lang === 'EN');
  const enLocal = enCopies.filter((c) => !c.inIcloud);
  const enWithinLimit = enLocal
    .filter((c) => c.sizeBytes > 0 && c.sizeBytes <= maxBytes)
    .sort((a, b) => (b.network === network ? 1 : 0) - (a.network === network ? 1 : 0) || b.sizeBytes - a.sizeBytes);
  if (enWithinLimit.length > 0) {
    return { eligible: true, reason: 'Copia EN lista', copy: enWithinLimit[0], pendingOrder: null };
  }
  if (enLocal.some((c) => c.sizeBytes > maxBytes)) {
    const maxGb = (maxBytes / 1_000_000_000).toFixed(0);
    return { eligible: false, reason: `Copia EN supera ${maxGb} GB`, copy: null, pendingOrder: null };
  }
  if (enCopies.some((c) => c.inIcloud)) {
    return { eligible: false, reason: 'Copia EN en iCloud', copy: null, pendingOrder: null };
  }
  return { eligible: false, reason: 'Sin copia en inglés', copy: null, pendingOrder: null };
}

/** Deterministic SHA-256 binding selected networks and their exact disk fileKeys for the approval challenge. */
export function computeDocUploadFingerprint(
  networks: readonly DocNetworkKey[],
  fileKeys: Record<string, unknown>
): string {
  const unique = [...new Set(networks)].sort();
  if (unique.length === 0) return '';
  const parts: string[] = [];
  for (const net of unique) {
    const fk = String(fileKeys?.[net] || '').trim();
    if (!fk) return '';
    parts.push(`${net}=${fk}`);
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * Validates and atomically records a Raydel-approved upload order for a documentary across selected networks.
 * Fails closed if:
 *  - documentary is not found,
 *  - any selected network is already published or already has a pending order (anti-duplicate),
 *  - any selected network lacks an eligible local English copy within its size limit, or
 *  - the file on disk changed since Raydel opened the dialog (`expectedFileKeys` mismatch).
 */
export function validateAndRecordDocumentaryUploadOrder(opts: {
  snapshot: ColaDocumentalesSnapshot;
  key: string;
  networks: readonly DocNetworkKey[];
  expectedFileKeys: Record<string, unknown>;
  /** Real content SHA-256 per network computed from the file on disk (Skeptic #1). */
  contentSha256ByNet: Record<string, string>;
  overridesFile: string;
  approvedBy: string;
  now?: Date;
  writeAtomic?: (p: string, content: string) => void;
}):
  | {
      ok: true;
      entry: ColaDocumentalEntry;
      approvedAt: string;
      orders: DocPendingUploadOrder[];
    }
  | { ok: false; status: number; error: string } {
  const target = opts.snapshot.items.find((it) => it.key === opts.key || (it.docId && it.docId === opts.key));
  if (!target) {
    return { ok: false, status: 404, error: `Documental «${opts.key}» no encontrado.` };
  }
  const uniqueNets = [...new Set(opts.networks)];
  if (uniqueNets.length === 0) {
    return { ok: false, status: 400, error: 'Selecciona al menos una red para subir.' };
  }
  const now = opts.now || new Date();
  const approvedAt = now.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const orders: DocPendingUploadOrder[] = [];
  for (const net of uniqueNets) {
    const elig = computeDocNetworkUploadEligibility(target, net);
    if (!elig.eligible || !elig.copy) {
      const code = elig.pendingOrder || target.networks[net]?.status === 'published' ? 409 : 400;
      return { ok: false, status: code, error: `No se puede subir a ${net}: ${elig.reason}.` };
    }
    const expectedFk = String(opts.expectedFileKeys?.[net] || '').trim();
    if (!expectedFk || expectedFk !== elig.copy.fileKey) {
      return {
        ok: false,
        status: 409,
        error: `El archivo de ${net} cambió en disco desde que abriste la ventana; recarga y vuelve a confirmar.`,
      };
    }
    const contentSha256 = String(opts.contentSha256ByNet?.[net] || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(contentSha256)) {
      return { ok: false, status: 400, error: `Falta la huella SHA-256 real del archivo de ${net}.` };
    }
    orders.push({
      orderId: `docord-${now.getTime()}-${net}-${contentSha256.slice(0, 8)}`,
      network: net,
      fileName: elig.copy.fileName,
      fileKey: elig.copy.fileKey,
      contentSha256,
      sizeGb: elig.copy.sizeGb,
      lang: 'EN',
      approvedAt,
      approvedBy: opts.approvedBy,
    });
  }

  const file = opts.overridesFile;
  const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { docs: {} };
  const docsMap = cur && typeof cur.docs === 'object' && cur.docs ? cur.docs : {};
  const prev = docsMap[target.key] && typeof docsMap[target.key] === 'object' ? docsMap[target.key] : {};
  const nextPending: Partial<Record<DocNetworkKey, DocPendingUploadOrder>> = { ...(prev.pendingOrders || {}) };
  const prevHistory: DocPendingUploadOrder[] = Array.isArray(prev.supersededOrders) ? [...prev.supersededOrders] : [];
  for (const ord of orders) {
    const existing = nextPending[ord.network];
    // Skeptic #2 + #5: block duplicate active orders (allow retrying only if same contentSha256 had unconfirmed notice)
    if (existing && !existing.invalidated && existing.contentSha256 === ord.contentSha256 && existing.notifiedAt) {
      return { ok: false, status: 409, error: `Ya existe un pedido de subida confirmado para ${ord.network}.` };
    }
    if (existing && existing.contentSha256 !== ord.contentSha256) {
      prevHistory.push({ ...existing, invalidated: true });
    }
    nextPending[ord.network] = ord;
  }
  docsMap[target.key] = {
    ...prev,
    docId: target.docId,
    key: target.key,
    pendingOrders: nextPending,
    ...(prevHistory.length ? { supersededOrders: prevHistory.slice(-20) } : {}),
    updatedAt: now.toISOString(),
    updatedBy: opts.approvedBy,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const writer = opts.writeAtomic || ((p: string, c: string) => fs.writeFileSync(p, c, 'utf8'));
  writer(file, JSON.stringify({ updatedAt: now.toISOString(), docs: docsMap }, null, 2));
  return { ok: true, entry: target, approvedAt, orders };
}
