/**
 * Format Explorer — Entrega 1 (Raydel, 12/29/2026).
 *
 * Persistent store & Express routes for the «Format Explorer» section next to «Tráileres» in Viral Clips:
 * - Six-network transparent research log (YouTube, Instagram, Facebook, X, Rumble, TikTok: what was really seen vs not seen).
 * - Cryptographically fair random draw (`crypto.randomInt`) across multiple historical proposals, excluding already-used topics.
 * - Strict invariants: vertical 9:16, >62 s (`>= 63 s`), English (`en`), open historical topic (never fed our documentary list).
 * - Modular 9-piece format specification (`pieces`) + reusable saved formats library (`formats.json`) with «Hacer otro igual».
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FORMAT_EXPLORER_NETWORKS = ['YouTube', 'Instagram', 'Facebook', 'X', 'Rumble', 'TikTok'] as const;
export type FormatExplorerNetwork = (typeof FORMAT_EXPLORER_NETWORKS)[number];

export const FORMAT_EXPLORER_MIN_DURATION_SEC = 63;

export interface FormatPieces {
  /** Arranque (hook visual/sonoro inicial) */
  opening: string;
  /** Ritmo y duración de escenas */
  pacing: string;
  /** Estilo visual y paleta de color */
  visualStyle: string;
  /** Voz (con o sin voz, registro, idioma inglés) */
  voice: string;
  /** Música (sin música, una o varias, género/energía) */
  music: string;
  /** Efectos de sonido escogidos al azar para este video */
  sfx: string;
  /** Letra y posición del texto en pantalla */
  typography: string;
  /** Transiciones entre escenas */
  transitions: string;
  /** Final / cierre */
  ending: string;
}

export const FORMAT_RUN_STATUSES = [
  'ficha_borrador',
  'esperando_ok_ficha',
  'aprobado_producir',
  'produciendo',
  'revisando_gemini',
  'esperando_ok_video',
  'publicado',
  'descartado',
] as const;
export type FormatRunStatus = (typeof FORMAT_RUN_STATUSES)[number];

export interface FormatRunMetricsEntry {
  published: boolean;
  url?: string;
  views?: number;
  retentionPct?: number;
  likes?: number;
  saves?: number;
  notas?: string;
}

export interface FormatRun {
  runId: string;
  formatId: string;
  createdAt: number;
  updatedAt: number;
  estado: FormatRunStatus;
  topic: string;
  epocaLugar: string;
  resumen: string;
  datosComprobados: string[];
  fuentes: string[];
  factCheckStatus: 'pending' | 'verified';
  scriptText?: string;
  durationSec?: number;
  outputDir?: string;
  videoPath?: string;
  cover916Path?: string;
  cover34Path?: string;
  colaVideoId?: string;
  okRaydel: boolean;
  geminiReview?: {
    score?: number;
    veredicto?: string;
    resumen?: string;
    reviewedAt?: number;
  };
  metrics: Partial<Record<FormatExplorerNetwork, FormatRunMetricsEntry>>;
}

export type FormatPieceLibrary = Record<keyof FormatPieces, string[]>;

export interface FormatExplorerAskGeminiResult {
  ok: boolean;
  response?: string;
  verifiedModel?: string;
  chatUrl?: string;
  error?: string;
}

export interface NetworkResearchEntry {
  network: FormatExplorerNetwork;
  checked: boolean;
  observed: string;
  notSeenReason: string;
  sourceNote: string;
}

export type DesignEvidenceType = 'observed' | 'mixed' | 'hypothesis';

export interface DesignDetailRationale {
  /** Título corto legible en español */
  label: string;
  /** Por qué se escogió */
  whyChosen: string;
  /** De dónde viene (red/patrón) */
  origin: string;
  /** Por qué está en tendencia (separando qué se vio directo vs. patrón/hipótesis) */
  whyTrending: string;
  /** Por qué tiene posibilidades de irse viral */
  viralPotential: string;
  /** Nivel de evidencia: observado directo, mixto o hipótesis */
  evidenceType: DesignEvidenceType;
  /** Enlace directo al ejemplo o fuente real cuando exista */
  exampleUrl?: string;
  /** Nota sobre el ejemplo o motivo si no hay enlace */
  exampleNote?: string;
}

export type DesignRationaleMap = Record<string, DesignDetailRationale>;

export interface FormatProposal {
  id: string;
  formatName: string;
  topic: string;
  durationSec: number;
  ideaOrigin: string;
  factCheckNotes: string;
  pieces: FormatPieces;
  designRationale?: DesignRationaleMap;
}

export interface FormatDrawRecord {
  drawnAt: number;
  seedHex: string;
  winnerProposalId: string;
  candidateIds: string[];
  excludedHistoryTopics: string[];
}

export type FormatExperimentStatus = 'draft' | 'researched' | 'drawn' | 'approved' | 'produced';

export interface FormatExperiment {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: FormatExperimentStatus;
  aspectRatio: '9:16';
  language: 'en';
  minDurationSec: number;
  cloneOfFormatId?: string;
  savedFormatId?: string;
  research: NetworkResearchEntry[];
  proposals: FormatProposal[];
  draw?: FormatDrawRecord;
  winner?: FormatProposal;
  factCheckStatus: 'pending' | 'verified';
  factCheckSources: string;
  missingPageCapabilities: string[];
}

export interface SavedFormat {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  sourceExperimentId?: string;
  parentFormatId?: string;
  aspectRatio: '9:16';
  language: 'en';
  durationSec: number;
  pieces: FormatPieces;
  designRationale?: DesignRationaleMap;
  exampleTopic: string;
  exampleNote: string;
  resultsNote: string;
  timesUsed: number;
}

interface FormatExplorerDiskState {
  version: 1;
  experiments: FormatExperiment[];
  formats: SavedFormat[];
  runs: FormatRun[];
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const isSafeId = (v: unknown): v is string => typeof v === 'string' && SAFE_ID_RE.test(v.trim());
const PIECE_KEYS: Array<keyof FormatPieces> = [
  'opening', 'pacing', 'visualStyle', 'voice', 'music', 'sfx', 'typography', 'transitions', 'ending',
];

export function buildPieceLibrary(formats: SavedFormat[]): FormatPieceLibrary {
  const out: FormatPieceLibrary = {
    opening: [], pacing: [], visualStyle: [], voice: [], music: [], sfx: [], typography: [], transitions: [], ending: [],
  };
  for (const key of PIECE_KEYS) {
    const seen = new Set<string>();
    for (const fmt of formats || []) {
      const val = String(fmt?.pieces?.[key] || '').trim();
      if (!val) continue;
      const low = val.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out[key].push(val);
    }
  }
  return out;
}

export function parseGeminiJsonObject(raw: unknown): Record<string, any> | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Pure, doc-free prompt builder for 6-network research & open historical format proposals.
 * NEVER accepts or references our documentaries list, scripts, clips, or music.
 */
export function buildResearchAndProposePrompt(opts: { hint?: string; excludedTopics?: string[]; count?: number } = {}): string {
  const count = Math.max(2, Math.min(8, Math.floor(Number(opts.count) || 5)));
  const excluded = (opts.excludedTopics || []).filter(Boolean).slice(0, 40);
  const excludedBlock = excluded.length
    ? `\nAVOID repeating these previously used topics: ${excluded.join('; ')}.`
    : '';
  const hintBlock = opts.hint?.trim() ? `\nOptional broad angle (NOT a documentary list): ${opts.hint.trim().slice(0, 240)}` : '';
  return [
    'Act as an experimental short-form history video designer for "Format Explorer".',
    'HARD RULES:',
    '- Always vertical 9:16, ALWAYS strictly longer than 62 seconds (>= 63s), ALWAYS written in natural American English.',
    '- Open world history topics (real verifiable events/people/artifacts). Choose diverse, surprising angles on your own.',
    '- Every visual, script, voice, music, and SFX choice must be 100% original and reusable as a modular format card.',
    '- Research honestly across all 6 social platforms: YouTube, Instagram, Facebook, X, Rumble, TikTok.',
    '  If you cannot directly inspect a platform right now, set "checked": false and explain honestly in "notSeenReason" — NEVER invent metrics or fake observations.',
    excludedBlock,
    hintBlock,
    `Return ONLY valid JSON (no markdown commentary) with this exact shape:`,
    `{`,
    `  "research": [{"network":"YouTube","checked":true,"observed":"...","notSeenReason":"","sourceNote":"..."}, ... all 6 networks],`,
    `  "proposals": [${count} completely different format+topic proposals, each with:`,
    `    {"formatName":"...","topic":"...","durationSec":72,"ideaOrigin":"...","factCheckNotes":"...","pieces":{"opening":"...","pacing":"...","visualStyle":"...","voice":"...","music":"...","sfx":"...","typography":"...","transitions":"...","ending":"..."},"designRationale":{"opening":{"label":"Arranque","whyChosen":"...","origin":"...","whyTrending":"...","viralPotential":"...","evidenceType":"observed|mixed|hypothesis","exampleUrl":"","exampleNote":"..."}}}`,
    `  ]`,
    `For every key design detail in designRationale (include the 9 pieces plus any key visual/duration/audio choice), write concise Spanish explanations: why chosen, where it comes from, why trending (honestly separating observed vs hypothesis), why viral potential. NEVER invent fake exampleUrl links.`,
    `}`,
  ].filter(Boolean).join('\n');
}

export function buildRunScriptPrompt(fmt: SavedFormat, topic: string, epocaLugar = ''): string {
  const p = fmt.pieces;
  return [
    `Write a 100% original vertical 9:16 English video script/beat-sheet (>= ${Math.max(63, fmt.durationSec)}s) using the reusable format "${fmt.name}".`,
    `Historical topic: ${topic}${epocaLugar ? ` (${epocaLugar})` : ''}.`,
    'Format pieces to follow strictly:',
    `1. Opening: ${p.opening}`,
    `2. Pacing & scene duration: ${p.pacing}`,
    `3. Visual style & colors: ${p.visualStyle}`,
    `4. Voice: ${p.voice}`,
    `5. Music: ${p.music}`,
    `6. Random SFX: ${p.sfx}`,
    `7. Typography & text placement: ${p.typography}`,
    `8. Transitions: ${p.transitions}`,
    `9. Ending: ${p.ending}`,
    'Include verifiable historical facts and cite real primary/authoritative sources to fact-check BEFORE recording voice.',
    'No reused documentary text or music. Output clear English beat-by-beat script with timestamps summing to >62 seconds, plus a "SOURCES TO VERIFY:" section at the end.',
  ].join('\n');
}

export function buildCardReviewPrompt(exp: FormatExperiment): string {
  const w = exp.winner;
  return [
    'Review this experimental short-form history format card critically before production.',
    'Check: (1) is it strictly 9:16, English, and >62 seconds with real content (no filler)?',
    '(2) are the 6 social network notes honest about what was seen vs not seen?',
    '(3) are all 9 modular pieces concrete enough to reproduce consistently across future videos?',
    '(4) is the opening hook strong in the first 3 seconds and are historical facts flagged for verification before TTS?',
    `Format card JSON:\n${JSON.stringify({ research: exp.research, winner: w, factCheckStatus: exp.factCheckStatus, factCheckSources: exp.factCheckSources }, null, 2)}`,
    'Give concise, actionable feedback in Spanish and end with "VEREDICTO: LISTA" or "VEREDICTO: AJUSTAR".',
  ].join('\n\n');
}

const emptyPieces = (): FormatPieces => ({
  opening: '',
  pacing: '',
  visualStyle: '',
  voice: '',
  music: '',
  sfx: '',
  typography: '',
  transitions: '',
  ending: '',
});

function validateExperimentTextLimits(patch: any): string | null {
  const checkStr = (label: string, v: unknown, max: number): string | null => {
    if (v === undefined || v === null) return null;
    const len = String(v).trim().length;
    return len > max ? `${label} supera el máximo de ${max} caracteres (tiene ${len}). Acórtalo antes de guardar.` : null;
  };
  const checkPieces = (prefix: string, pieces: any): string | null => {
    if (!pieces || typeof pieces !== 'object') return null;
    for (const k of PIECE_KEYS) {
      const err = checkStr(`${prefix} · ${k}`, pieces[k], 1000);
      if (err) return err;
    }
    return null;
  };
  if (Array.isArray(patch?.research)) {
    for (const r of patch.research) {
      const net = String(r?.network || 'red');
      const err =
        checkStr(`Estudio ${net} (observado)`, r?.observed, 2000) ||
        checkStr(`Estudio ${net} (motivo)`, r?.notSeenReason, 600) ||
        checkStr(`Estudio ${net} (fuente)`, r?.sourceNote, 600);
      if (err) return err;
    }
  }
  if (Array.isArray(patch?.proposals)) {
    for (let i = 0; i < patch.proposals.length; i += 1) {
      const p = patch.proposals[i];
      const lbl = `Propuesta ${i + 1}`;
      const err =
        checkStr(`${lbl} (nombre)`, p?.formatName, 160) ||
        checkStr(`${lbl} (tema)`, p?.topic, 240) ||
        checkStr(`${lbl} (origen)`, p?.ideaOrigin, 1000) ||
        checkStr(`${lbl} (fact-check)`, p?.factCheckNotes, 1000) ||
        checkPieces(lbl, p?.pieces);
      if (err) return err;
    }
  }
  if (patch?.winner && typeof patch.winner === 'object') {
    const w = patch.winner;
    const err =
      checkStr('Ficha ganadora (nombre)', w.formatName, 160) ||
      checkStr('Ficha ganadora (tema)', w.topic, 240) ||
      checkStr('Ficha ganadora (origen)', w.ideaOrigin, 1000) ||
      checkStr('Ficha ganadora (fact-check)', w.factCheckNotes, 1000) ||
      checkPieces('Ficha ganadora', w.pieces);
    if (err) return err;
  }
  const fcErr = checkStr('Fuentes de comprobación', patch?.factCheckSources, 2000);
  if (fcErr) return fcErr;
  if (Array.isArray(patch?.missingPageCapabilities)) {
    if (patch.missingPageCapabilities.length > 30) {
      return `Capacidades faltantes supera el máximo de 30 elementos (tiene ${patch.missingPageCapabilities.length}).`;
    }
    for (let i = 0; i < patch.missingPageCapabilities.length; i += 1) {
      const err = checkStr(`Capacidad faltante ${i + 1}`, patch.missingPageCapabilities[i], 200);
      if (err) return err;
    }
  }
  return null;
}

const sanitizePieces = (raw: any): FormatPieces => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const str = (v: unknown) => String(v ?? '').trim().slice(0, 1000);
  return {
    opening: str(src.opening),
    pacing: str(src.pacing),
    visualStyle: str(src.visualStyle),
    voice: str(src.voice),
    music: str(src.music),
    sfx: str(src.sfx),
    typography: str(src.typography),
    transitions: str(src.transitions),
    ending: str(src.ending),
  };
};

const defaultResearch = (): NetworkResearchEntry[] =>
  FORMAT_EXPLORER_NETWORKS.map((network) => ({
    network,
    checked: false,
    observed: '',
    notSeenReason: '',
    sourceNote: '',
  }));

const sanitizeResearch = (raw: any): NetworkResearchEntry[] => {
  const byNet = new Map<string, any>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && typeof item.network === 'string') {
        byNet.set(item.network.toLowerCase(), item);
      }
    }
  }
  return FORMAT_EXPLORER_NETWORKS.map((network) => {
    const prev = byNet.get(network.toLowerCase()) || {};
    return {
      network,
      checked: Boolean(prev.checked),
      observed: String(prev.observed ?? '').trim().slice(0, 2000),
      notSeenReason: String(prev.notSeenReason ?? '').trim().slice(0, 600),
      sourceNote: String(prev.sourceNote ?? '').trim().slice(0, 600),
    };
  });
};

const normalizeTopicKey = (topic: string): string =>
  String(topic || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

function sanitizeDesignRationale(raw: any): DesignRationaleMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: DesignRationaleMap = {};
  const entries = Object.entries(raw).slice(0, 30);
  const str = (v: unknown, max = 1200) => String(v ?? '').trim().slice(0, max);
  const validEvidence = new Set<DesignEvidenceType>(['observed', 'mixed', 'hypothesis']);
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (!key || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const v = rawVal as any;
    const evRaw = String(v.evidenceType ?? v.tipoEvidencia ?? '').trim().toLowerCase();
    const evidenceType: DesignEvidenceType = validEvidence.has(evRaw as DesignEvidenceType)
      ? (evRaw as DesignEvidenceType)
      : 'hypothesis';
    const rawUrl = str(v.exampleUrl ?? v.urlEjemplo, 500);
    const safeUrl = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : undefined;
    const exampleNote = str(v.exampleNote ?? v.notaEjemplo, 600);
    const item: DesignDetailRationale = {
      label: str(v.label ?? v.titulo, 120) || key,
      whyChosen: str(v.whyChosen ?? v.elegidoPor),
      origin: str(v.origin ?? v.origen),
      whyTrending: str(v.whyTrending ?? v.tendencia),
      viralPotential: str(v.viralPotential ?? v.potencialViral),
      evidenceType,
      ...(safeUrl ? { exampleUrl: safeUrl } : {}),
      ...(exampleNote ? { exampleNote } : {}),
    };
    if (item.whyChosen || item.origin || item.whyTrending || item.viralPotential || item.exampleUrl || item.exampleNote) {
      out[key] = item;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const sanitizeProposal = (raw: any, fallbackId?: string): FormatProposal => {
  const dur = Math.floor(Number(raw?.durationSec) || FORMAT_EXPLORER_MIN_DURATION_SEC);
  const designRationale = sanitizeDesignRationale(raw?.designRationale ?? raw?.explicacionesDiseno);
  return {
    id: String(raw?.id || fallbackId || `prop_${crypto.randomBytes(4).toString('hex')}`).trim().slice(0, 64),
    formatName: String(raw?.formatName ?? '').trim().slice(0, 160),
    topic: String(raw?.topic ?? '').trim().slice(0, 240),
    durationSec: dur,
    ideaOrigin: String(raw?.ideaOrigin ?? '').trim().slice(0, 1000),
    factCheckNotes: String(raw?.factCheckNotes ?? '').trim().slice(0, 1000),
    pieces: sanitizePieces(raw?.pieces),
    ...(designRationale ? { designRationale } : {}),
  };
};

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function resolveRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function isConfinedPath(candidate: string, root: string): boolean {
  try {
    const rel = path.relative(resolveRealAncestor(root), resolveRealAncestor(candidate));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function mergeRunMetrics(
  existing: Partial<Record<FormatExplorerNetwork, FormatRunMetricsEntry>> | undefined,
  raw: any
): Partial<Record<FormatExplorerNetwork, FormatRunMetricsEntry>> {
  const out: Partial<Record<FormatExplorerNetwork, FormatRunMetricsEntry>> = { ...(existing || {}) };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const net of FORMAT_EXPLORER_NETWORKS) {
    const src = raw[net] ?? raw[net.toLowerCase()];
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    const prev: FormatRunMetricsEntry = { ...(out[net] || { published: false }) };
    if (src.published !== undefined || src.publicado !== undefined) {
      prev.published = Boolean(src.published ?? src.publicado);
    }
    if (src.url !== undefined) {
      const url = String(src.url ?? '').trim();
      if (!url) delete prev.url;
      else if (/^https?:\/\//i.test(url)) prev.url = url.slice(0, 500);
    }
    const num = (v: unknown) => (v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);
    if (src.views !== undefined || src.vistas !== undefined) {
      const views = num(src.views ?? src.vistas);
      if (views !== undefined) prev.views = Math.floor(views);
    }
    if (src.retentionPct !== undefined || src.retencionPct !== undefined) {
      const retention = num(src.retentionPct ?? src.retencionPct);
      if (retention !== undefined) prev.retentionPct = Math.min(100, retention);
    }
    if (src.likes !== undefined) {
      const likes = num(src.likes);
      if (likes !== undefined) prev.likes = Math.floor(likes);
    }
    if (src.saves !== undefined || src.guardados !== undefined) {
      const saves = num(src.saves ?? src.guardados);
      if (saves !== undefined) prev.saves = Math.floor(saves);
    }
    if (src.notas !== undefined || src.notes !== undefined) {
      const nota = String(src.notas ?? src.notes ?? '').trim();
      if (nota) prev.notas = nota.slice(0, 400);
      else delete prev.notas;
    }
    out[net] = prev;
  }
  return out;
}

/** Converts Format Explorer agent's Spanish `FE-001` JSON card into our reusable piece structure. */
function convertAgentPiezas(raw: any): FormatPieces {
  const p = raw && typeof raw === 'object' ? raw : {};
  const join = (obj: any, keys: string[]): string => {
    if (typeof obj === 'string') return obj.trim();
    if (!obj || typeof obj !== 'object') return '';
    return keys
      .map((k) => {
        const v = obj[k];
        if (v === undefined || v === null || v === '') return '';
        if (Array.isArray(v)) return `${k}: ${v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ')}`;
        if (typeof v === 'boolean') return `${k}: ${v ? 'sí' : 'no'}`;
        return `${k}: ${String(v)}`;
      })
      .filter(Boolean)
      .join(' · ')
      .slice(0, 1000);
  };
  return {
    opening: join(p.arranque ?? p.opening, ['tipo', 'duracionSeg', 'descripcion']),
    pacing: join(p.ritmoEscenas ?? p.pacing, ['duracionTotalSeg', 'numEscenas', 'duracionMediaSeg', 'curvaRitmo']),
    visualStyle: join(p.estiloColor ?? p.visualStyle, ['estiloVisual', 'paletaHex', 'textura']),
    voice: join(p.voz ?? p.voice, ['usaVoz', 'estilo', 'ritmo', 'idioma']),
    music: join(p.musicas ?? p.music, ['cantidad', 'pistas']),
    sfx: join(p.efectosSonido ?? p.sfx, ['lista', 'intensidad']),
    typography: join(p.textoTipografia ?? p.typography, ['estiloFuente', 'posicion', 'tamano', 'modoAparicion']),
    transitions: join(p.transiciones ?? p.transitions, ['tipoPrincipal', 'variaciones']),
    ending: join(p.final ?? p.ending, ['tipoCierre', 'descripcion']),
  };
}

export interface FormatExplorerStoreOptions {
  dataDir: string;
  /** Optional injectable RNG for deterministic unit tests (defaults to `crypto.randomInt`). */
  randomInt?: (min: number, maxExclusive: number) => number;
}

export function createFormatExplorerStore(opts: FormatExplorerStoreOptions) {
  const storeDir = path.join(opts.dataDir, 'format-explorer');
  const stateFile = path.join(storeDir, 'state.json');
  const rng = opts.randomInt || ((min: number, max: number) => crypto.randomInt(min, max));

  const readStateStrict = (): { ok: true; state: FormatExplorerDiskState } | { ok: false; status: number; error: string } => {
    try {
      fs.lstatSync(stateFile);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return { ok: true, state: { version: 1, experiments: [], formats: [], runs: [] } };
      }
      return { ok: false, status: 500, error: 'state.json está inaccesible; se conserva intacto sin sobrescribir.' };
    }
    try {
      const stFile = fs.lstatSync(stateFile);
      if (!stFile.isFile() || stFile.isSymbolicLink()) {
        return { ok: false, status: 500, error: 'state.json no es un archivo regular seguro; se conserva intacto sin sobrescribir.' };
      }
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, status: 500, error: 'state.json está dañado o ilegible; se conserva intacto sin sobrescribir.' };
      }
      if (parsed.version !== undefined && parsed.version !== 1) {
        return { ok: false, status: 500, error: `Versión de state.json no compatible (${String(parsed.version)}); se conserva intacto sin sobrescribir.` };
      }
      if (parsed.experiments !== undefined && !Array.isArray(parsed.experiments)) {
        return { ok: false, status: 500, error: 'state.json tiene "experiments" con formato incompatible; se conserva intacto sin sobrescribir.' };
      }
      if (parsed.formats !== undefined && !Array.isArray(parsed.formats)) {
        return { ok: false, status: 500, error: 'state.json tiene "formats" con formato incompatible; se conserva intacto sin sobrescribir.' };
      }
      if (parsed.runs !== undefined && !Array.isArray(parsed.runs)) {
        return { ok: false, status: 500, error: 'state.json tiene "runs" con formato incompatible; se conserva intacto sin sobrescribir.' };
      }
      return {
        ok: true,
        state: {
          version: 1,
          experiments: Array.isArray(parsed.experiments) ? parsed.experiments : [],
          formats: Array.isArray(parsed.formats) ? parsed.formats : [],
          runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        },
      };
    } catch {
      return { ok: false, status: 500, error: 'state.json está dañado o ilegible; se conserva intacto sin sobrescribir.' };
    }
  };

  const readState = (): FormatExplorerDiskState => {
    const r = readStateStrict();
    return r.ok ? r.state : { version: 1, experiments: [], formats: [], runs: [] };
  };

  const saveState = (st: FormatExplorerDiskState) => {
    writeJsonAtomic(stateFile, st);
  };

  const usedTopicKeys = (st: FormatExplorerDiskState, excludeExpId?: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const exp of st.experiments) {
      if (exp.id === excludeExpId) continue;
      const t = exp.winner?.topic;
      if (t) {
        const k = normalizeTopicKey(t);
        if (k) map.set(k, t);
      }
    }
    return map;
  };

  const getStateStrict = () => {
    const r = readStateStrict();
    if (r.ok === false) return r;
    const st = r.state;
    return {
      ok: true as const,
      networks: [...FORMAT_EXPLORER_NETWORKS],
      minDurationSec: FORMAT_EXPLORER_MIN_DURATION_SEC,
      experiments: st.experiments,
      formats: st.formats,
      runs: st.runs,
      pieceLibrary: buildPieceLibrary(st.formats),
    };
  };

  const getState = () => {
    const st = readState();
    return {
      networks: [...FORMAT_EXPLORER_NETWORKS],
      minDurationSec: FORMAT_EXPLORER_MIN_DURATION_SEC,
      experiments: st.experiments,
      formats: st.formats,
      runs: st.runs,
      pieceLibrary: buildPieceLibrary(st.formats),
    };
  };

  const getExcludedTopics = (excludeExpId?: string): string[] => {
    const st = readState();
    return [...usedTopicKeys(st, excludeExpId).values()];
  };

  const createRun = (input: {
    formatId: string;
    runId?: string;
    topic?: string;
    epocaLugar?: string;
    resumen?: string;
    datosComprobados?: string[];
    fuentes?: string[];
    durationSec?: number;
    scriptText?: string;
  }): { ok: true; run: FormatRun } | { ok: false; status: number; error: string } => {
    const formatId = String(input.formatId || '').trim();
    if (!isSafeId(formatId)) return { ok: false, status: 400, error: 'formatId inválido.' };
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const fmt = st.formats.find((f) => f.id === formatId);
    if (!fmt) return { ok: false, status: 404, error: 'Formato guardado no encontrado.' };
    const rawRunId = input.runId ? String(input.runId).trim() : `${formatId}-v${st.runs.filter((r) => r.formatId === formatId).length + 1}`;
    if (!isSafeId(rawRunId)) return { ok: false, status: 400, error: 'runId inválido.' };
    if (st.runs.some((r) => r.runId === rawRunId)) {
      return { ok: false, status: 409, error: `Ya existe una pieza con runId "${rawRunId}".` };
    }
    let resolvedDurationSec = fmt.durationSec;
    if (input.durationSec !== undefined) {
      const d = Math.floor(Number(input.durationSec));
      if (!Number.isFinite(d) || d < FORMAT_EXPLORER_MIN_DURATION_SEC) {
        return { ok: false, status: 400, error: `La duración debe ser mayor a 62 s (mínimo ${FORMAT_EXPLORER_MIN_DURATION_SEC} s).` };
      }
      resolvedDurationSec = d;
    }
    const now = Date.now();
    const runsRoot = path.join(storeDir, 'runs');
    const outputDir = path.join(runsRoot, rawRunId);
    const run: FormatRun = {
      runId: rawRunId,
      formatId,
      createdAt: now,
      updatedAt: now,
      estado: 'ficha_borrador',
      topic: String(input.topic ?? '').trim().slice(0, 240),
      epocaLugar: String(input.epocaLugar ?? '').trim().slice(0, 160),
      resumen: String(input.resumen ?? '').trim().slice(0, 1000),
      datosComprobados: Array.isArray(input.datosComprobados) ? input.datosComprobados.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 25) : [],
      fuentes: Array.isArray(input.fuentes) ? input.fuentes.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 25) : [],
      factCheckStatus: 'pending',
      ...(input.scriptText ? { scriptText: String(input.scriptText).slice(0, 40_000) } : {}),
      durationSec: resolvedDurationSec,
      outputDir,
      okRaydel: false,
      metrics: {},
    };
    st.runs.unshift(run);
    saveState(st);
    return { ok: true, run };
  };

  const updateRun = (
    runId: string,
    patch: any
  ): { ok: true; run: FormatRun } | { ok: false; status: number; error: string } => {
    if (!isSafeId(runId)) return { ok: false, status: 400, error: 'runId inválido.' };
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.runs.findIndex((r) => r.runId === runId);
    if (idx < 0) return { ok: false, status: 404, error: 'Pieza/video no encontrado.' };
    const cur = st.runs[idx];
    const next: FormatRun = { ...cur };
    if (patch?.estado && (FORMAT_RUN_STATUSES as readonly string[]).includes(String(patch.estado))) {
      next.estado = patch.estado as FormatRunStatus;
    }
    if (patch?.topic !== undefined) next.topic = String(patch.topic ?? '').trim().slice(0, 240);
    if (patch?.epocaLugar !== undefined) next.epocaLugar = String(patch.epocaLugar ?? '').trim().slice(0, 160);
    if (patch?.resumen !== undefined) next.resumen = String(patch.resumen ?? '').trim().slice(0, 1000);
    if (Array.isArray(patch?.datosComprobados)) next.datosComprobados = patch.datosComprobados.map((x: any) => String(x || '').trim()).filter(Boolean).slice(0, 25);
    if (Array.isArray(patch?.fuentes)) next.fuentes = patch.fuentes.map((x: any) => String(x || '').trim()).filter(Boolean).slice(0, 25);
    if (patch?.factCheckStatus === 'pending' || patch?.factCheckStatus === 'verified') next.factCheckStatus = patch.factCheckStatus;
    if (patch?.scriptText !== undefined) next.scriptText = String(patch.scriptText ?? '').slice(0, 40_000);
    if (patch?.durationSec !== undefined) {
      const d = Math.floor(Number(patch.durationSec));
      if (!Number.isFinite(d) || d < FORMAT_EXPLORER_MIN_DURATION_SEC) {
        return { ok: false, status: 400, error: `Toda pieza debe durar más de 62 s (mínimo ${FORMAT_EXPLORER_MIN_DURATION_SEC} s).` };
      }
      next.durationSec = d;
    }
    if (patch?.outputDir !== undefined) {
      const runsRoot = path.join(storeDir, 'runs');
      if (!isConfinedPath(String(patch.outputDir), runsRoot)) {
        return { ok: false, status: 403, error: 'outputDir fuera de format-explorer/runs/.' };
      }
      next.outputDir = path.resolve(String(patch.outputDir));
    }
    if (patch?.colaVideoId !== undefined) next.colaVideoId = String(patch.colaVideoId ?? '').trim().slice(0, 80);
    if (typeof patch?.okRaydel === 'boolean') next.okRaydel = patch.okRaydel;
    if (patch?.geminiReview && typeof patch.geminiReview === 'object') {
      next.geminiReview = {
        ...(Number.isFinite(Number(patch.geminiReview.score)) ? { score: Number(patch.geminiReview.score) } : {}),
        ...(typeof patch.geminiReview.veredicto === 'string' ? { veredicto: patch.geminiReview.veredicto.trim().slice(0, 80) } : {}),
        ...(typeof patch.geminiReview.resumen === 'string' ? { resumen: patch.geminiReview.resumen.trim().slice(0, 1000) } : {}),
        reviewedAt: Number(patch.geminiReview.reviewedAt) || Date.now(),
      };
    }
    if (patch?.metrics !== undefined) next.metrics = mergeRunMetrics(cur.metrics, patch.metrics);
    next.updatedAt = Date.now();
    st.runs[idx] = next;
    saveState(st);
    return { ok: true, run: next };
  };

  /** Imports a Format Explorer agent `FE-001` JSON card matching its exact Spanish schema. */
  const importAgentFormatCard = (
    raw: any,
    opts: { overwrite?: boolean; baseUpdatedAt?: number } = {}
  ): { ok: true; format: SavedFormat; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    if (!raw || typeof raw !== 'object') return { ok: false, status: 400, error: 'Ficha JSON inválida.' };
    const id = String(raw.id || `FE-${Date.now()}`).trim();
    if (!isSafeId(id)) return { ok: false, status: 400, error: 'id de ficha inválido.' };
    const name = String(raw.nombreFormato || raw.name || '').trim().slice(0, 160);
    if (!name) return { ok: false, status: 400, error: 'Falta nombreFormato.' };
    const dur = Math.floor(Number(raw.piezas?.ritmoEscenas?.duracionTotalSeg ?? raw.durationSec ?? 0));
    if (dur < FORMAT_EXPLORER_MIN_DURATION_SEC) {
      return { ok: false, status: 400, error: `duracionTotalSeg debe ser >= ${FORMAT_EXPLORER_MIN_DURATION_SEC} s (recibido ${dur}).` };
    }
    const lang = String(raw.piezas?.voz?.idioma ?? raw.language ?? 'en').trim().toLowerCase();
    if (lang !== 'en') return { ok: false, status: 400, error: 'Format Explorer exige siempre idioma inglés (en).' };
    const pieces = convertAgentPiezas(raw.piezas ?? raw.pieces);
    const designRationale = sanitizeDesignRationale(raw.designRationale ?? raw.explicacionesDiseno);
    const topic = String(raw.tema?.titulo ?? raw.exampleTopic ?? '').trim().slice(0, 240);
    const sources = Array.isArray(raw.tema?.fuentes) ? raw.tema.fuentes.map(String).join('\n') : String(raw.factCheckSources ?? '');
    const researchObj = raw.investigacionRedes;
    const research: NetworkResearchEntry[] = FORMAT_EXPLORER_NETWORKS.map((network) => {
      const k = network.toLowerCase();
      const src = researchObj && typeof researchObj === 'object' ? (researchObj[k] ?? researchObj[network]) : null;
      const obs = String(src?.observado ?? src?.observed ?? '').trim().slice(0, 2000);
      const lim = String(src?.limitaciones ?? src?.notSeenReason ?? '').trim().slice(0, 600);
      const insp = String(src?.inspiracion ?? src?.sourceNote ?? '').trim().slice(0, 600);
      return { network, checked: Boolean(obs), observed: obs, notSeenReason: lim, sourceNote: insp };
    });
    const rawCands = Array.isArray(raw.sorteo?.candidatos) ? raw.sorteo.candidatos : [];
    const proposals: FormatProposal[] = rawCands.map((c: any) =>
      sanitizeProposal({
        id: c?.id || c?.codename,
        formatName: c?.codename || name,
        topic: c?.tema || topic,
        durationSec: dur,
        ideaOrigin: c?.resumen || '',
        pieces,
      })
    );
    const now = Date.now();
    const winner = sanitizeProposal({
      id: raw.sorteo?.elegidoId || `win_${id}`,
      formatName: name,
      topic,
      durationSec: dur,
      ideaOrigin: String(raw.tema?.resumen ?? '').trim(),
      factCheckNotes: Array.isArray(raw.tema?.datosComprobados) ? raw.tema.datosComprobados.join(' | ') : '',
      pieces,
      ...(designRationale ? { designRationale } : {}),
    });
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const fIdx = st.formats.findIndex((f) => f.id === id);
    const eIdx = st.experiments.findIndex((e) => e.id === `fexp_${id}`);
    if (fIdx >= 0 || eIdx >= 0) {
      if (opts.overwrite !== true) {
        return { ok: false, status: 409, error: `Ya existe el formato/experimento "${id}". Para reemplazarlo envía overwrite: true con su baseUpdatedAt.` };
      }
      const refUpdatedAt = Math.max(
        fIdx >= 0 ? Number(st.formats[fIdx].updatedAt || 0) : 0,
        eIdx >= 0 ? Number(st.experiments[eIdx].updatedAt || 0) : 0
      );
      if (opts.baseUpdatedAt === undefined || !Number.isFinite(Number(opts.baseUpdatedAt)) || Number(opts.baseUpdatedAt) !== refUpdatedAt) {
        return { ok: false, status: 409, error: `La versión de "${id}" cambió o falta baseUpdatedAt: recarga antes de reemplazar.` };
      }
    }
    const existingFmt = fIdx >= 0 ? st.formats[fIdx] : undefined;
    const hasResults = raw.resultados !== undefined;
    const hasExampleNote = raw.ejemploVideoPath !== undefined || raw.exampleNote !== undefined;
    const format: SavedFormat = {
      id,
      name,
      createdAt: existingFmt?.createdAt || Number(raw.createdAt) || now,
      updatedAt: now,
      sourceExperimentId: `fexp_${id}`,
      aspectRatio: '9:16',
      language: 'en',
      durationSec: dur,
      pieces,
      ...(designRationale ? { designRationale } : existingFmt?.designRationale ? { designRationale: existingFmt.designRationale } : {}),
      exampleTopic: topic,
      exampleNote: hasExampleNote ? String(raw.ejemploVideoPath ?? raw.exampleNote ?? '').trim().slice(0, 1000) : (existingFmt?.exampleNote || ''),
      resultsNote: hasResults
        ? (typeof raw.resultados === 'string' ? raw.resultados.slice(0, 1000) : raw.resultados ? JSON.stringify(raw.resultados).slice(0, 1000) : '')
        : (existingFmt?.resultsNote || ''),
      timesUsed: Math.max(1, existingFmt?.timesUsed || 1),
    };
    if (fIdx >= 0) st.formats[fIdx] = format;
    else st.formats.unshift(format);

    const experiment: FormatExperiment = {
      id: `fexp_${id}`,
      createdAt: format.createdAt,
      updatedAt: now,
      status: raw.estado === 'aprobado' ? 'approved' : raw.estado === 'publicado' || raw.estado === 'produciendo' ? 'produced' : 'drawn',
      aspectRatio: '9:16',
      language: 'en',
      minDurationSec: FORMAT_EXPLORER_MIN_DURATION_SEC,
      savedFormatId: id,
      research,
      proposals: proposals.length ? proposals : [winner],
      winner,
      draw: raw.sorteo?.elegidoId
        ? { drawnAt: now, seedHex: String(raw.sorteo.metodo || 'import'), winnerProposalId: String(raw.sorteo.elegidoId), candidateIds: proposals.map((p) => p.id), excludedHistoryTopics: [] }
        : undefined,
      factCheckStatus: Array.isArray(raw.tema?.fuentes) && raw.tema.fuentes.length > 0 ? 'verified' : 'pending',
      factCheckSources: sources.slice(0, 2000),
      missingPageCapabilities: [],
    };
    const eIdxAfter = st.experiments.findIndex((e) => e.id === experiment.id);
    if (eIdxAfter >= 0) st.experiments[eIdxAfter] = experiment;
    else st.experiments.unshift(experiment);
    saveState(st);
    return { ok: true, format, experiment };
  };

  const createExperiment = (input: { cloneOfFormatId?: string } = {}): { ok: true; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const now = Date.now();
    let clonedPieces = emptyPieces();
    let clonedRationale: DesignRationaleMap | undefined;
    let clonedName = '';
    let clonedDur = FORMAT_EXPLORER_MIN_DURATION_SEC;
    let cloneOfFormatId: string | undefined;

    if (input.cloneOfFormatId) {
      const fmt = st.formats.find((f) => f.id === input.cloneOfFormatId);
      if (!fmt) return { ok: false, status: 404, error: 'No se encontró ese formato guardado.' };
      clonedPieces = sanitizePieces(fmt.pieces);
      clonedRationale = sanitizeDesignRationale(fmt.designRationale);
      clonedName = fmt.name;
      clonedDur = Math.max(FORMAT_EXPLORER_MIN_DURATION_SEC, fmt.durationSec || FORMAT_EXPLORER_MIN_DURATION_SEC);
      cloneOfFormatId = fmt.id;
      fmt.timesUsed = (Number(fmt.timesUsed) || 0) + 1;
      fmt.updatedAt = now;
    }

    const exp: FormatExperiment = {
      id: `fexp_${now}_${crypto.randomBytes(3).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      status: cloneOfFormatId ? 'drawn' : 'draft',
      aspectRatio: '9:16',
      language: 'en',
      minDurationSec: FORMAT_EXPLORER_MIN_DURATION_SEC,
      ...(cloneOfFormatId ? { cloneOfFormatId } : {}),
      research: defaultResearch(),
      proposals: cloneOfFormatId
        ? [
            {
              id: `prop_${crypto.randomBytes(4).toString('hex')}`,
              formatName: clonedName,
              topic: '',
              durationSec: clonedDur,
              ideaOrigin: `Clonado del formato guardado «${clonedName}» (Hacer otro igual).`,
              factCheckNotes: '',
              pieces: clonedPieces,
              ...(clonedRationale ? { designRationale: clonedRationale } : {}),
            },
          ]
        : [],
      ...(cloneOfFormatId
        ? {
            winner: {
              id: `prop_clone_${crypto.randomBytes(3).toString('hex')}`,
              formatName: clonedName,
              topic: '',
              durationSec: clonedDur,
              ideaOrigin: `Clonado del formato guardado «${clonedName}» (Hacer otro igual).`,
              factCheckNotes: '',
              pieces: clonedPieces,
              ...(clonedRationale ? { designRationale: clonedRationale } : {}),
            },
          }
        : {}),
      factCheckStatus: 'pending',
      factCheckSources: '',
      missingPageCapabilities: [],
    };
    st.experiments.unshift(exp);
    saveState(st);
    return { ok: true, experiment: exp };
  };

  const updateExperiment = (
    id: string,
    patch: any
  ): { ok: true; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.experiments.findIndex((e) => e.id === id);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    const cur = st.experiments[idx];

    if (patch?.baseUpdatedAt !== undefined && Number(patch.baseUpdatedAt) !== cur.updatedAt) {
      return { ok: false, status: 409, error: 'Este experimento cambió en otra pestaña: recarga antes de guardar.' };
    }
    if (patch?.aspectRatio !== undefined && patch.aspectRatio !== '9:16') {
      return { ok: false, status: 400, error: 'Format Explorer exige siempre formato vertical 9:16.' };
    }
    if (patch?.language !== undefined && patch.language !== 'en') {
      return { ok: false, status: 400, error: 'Format Explorer exige siempre idioma inglés (en).' };
    }
    const textLimitErr = validateExperimentTextLimits(patch);
    if (textLimitErr) {
      return { ok: false, status: 400, error: textLimitErr };
    }

    const next: FormatExperiment = { ...cur };
    if (patch?.research !== undefined) next.research = sanitizeResearch(patch.research);
    if (patch?.proposals !== undefined) {
      if (!Array.isArray(patch.proposals)) return { ok: false, status: 400, error: 'proposals debe ser una lista.' };
      if (patch.proposals.length > 20) {
        return {
          ok: false,
          status: 400,
          error: `Máximo 20 propuestas por experimento (recibidas ${patch.proposals.length}). Quita alguna antes de guardar.`,
        };
      }
      const sanitized = patch.proposals.map((p: any) => sanitizeProposal(p));
      for (const p of sanitized) {
        if (p.durationSec < FORMAT_EXPLORER_MIN_DURATION_SEC) {
          return {
            ok: false,
            status: 400,
            error: `Toda propuesta debe durar más de 62 s (mínimo ${FORMAT_EXPLORER_MIN_DURATION_SEC} s; recibido ${p.durationSec} s).`,
          };
        }
      }
      next.proposals = sanitized;
    }
    if (patch?.winner !== undefined) {
      if (patch.winner === null) {
        next.winner = undefined;
      } else {
        const w = sanitizeProposal(patch.winner, cur.winner?.id);
        if (w.durationSec < FORMAT_EXPLORER_MIN_DURATION_SEC) {
          return {
            ok: false,
            status: 400,
            error: `La ficha ganadora debe durar más de 62 s (mínimo ${FORMAT_EXPLORER_MIN_DURATION_SEC} s).`,
          };
        }
        next.winner = w;
      }
    }
    if (patch?.factCheckStatus === 'pending' || patch?.factCheckStatus === 'verified') {
      next.factCheckStatus = patch.factCheckStatus;
    }
    if (patch?.factCheckSources !== undefined) {
      next.factCheckSources = String(patch.factCheckSources ?? '').trim().slice(0, 2000);
    }
    if (Array.isArray(patch?.missingPageCapabilities)) {
      next.missingPageCapabilities = patch.missingPageCapabilities
        .map((x: any) => String(x ?? '').trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 30);
    }
    if (
      patch?.status &&
      ['draft', 'researched', 'drawn', 'approved', 'produced'].includes(String(patch.status))
    ) {
      next.status = patch.status as FormatExperimentStatus;
    }
    next.updatedAt = Date.now();
    st.experiments[idx] = next;
    saveState(st);
    return { ok: true, experiment: next };
  };

  const drawRandomWinner = (
    id: string
  ): { ok: true; experiment: FormatExperiment; winner: FormatProposal } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.experiments.findIndex((e) => e.id === id);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    const cur = st.experiments[idx];
    const valid = (cur.proposals || []).filter(
      (p) => p.formatName.trim() && p.topic.trim() && p.durationSec >= FORMAT_EXPLORER_MIN_DURATION_SEC
    );
    if (valid.length < 2) {
      return {
        ok: false,
        status: 400,
        error: 'Hacen falta al menos 2 propuestas válidas (nombre de formato, tema histórico y >62 s) para sortear al azar.',
      };
    }
    const history = usedTopicKeys(st, cur.id);
    const excludedHistoryTopics: string[] = [];
    const eligible = valid.filter((p) => {
      const k = normalizeTopicKey(p.topic);
      if (k && history.has(k)) {
        excludedHistoryTopics.push(p.topic);
        return false;
      }
      return true;
    });
    if (eligible.length === 0) {
      return {
        ok: false,
        status: 409,
        error: 'Todas las propuestas repiten temas ya hechos en el historial: añade temas históricos nuevos para sortear.',
      };
    }
    const pickIndex = rng(0, eligible.length);
    const winner = eligible[Math.max(0, Math.min(eligible.length - 1, pickIndex))];
    const now = Date.now();
    const next: FormatExperiment = {
      ...cur,
      status: 'drawn',
      winner,
      draw: {
        drawnAt: now,
        seedHex: crypto.randomBytes(8).toString('hex'),
        winnerProposalId: winner.id,
        candidateIds: eligible.map((p) => p.id),
        excludedHistoryTopics,
      },
      updatedAt: now,
    };
    // A new random draw must never cause a subsequent "Guardar formato" to overwrite an already-saved format.
    if (cur.savedFormatId) {
      delete next.savedFormatId;
    }
    st.experiments[idx] = next;
    saveState(st);
    return { ok: true, experiment: next, winner };
  };

  const saveAsFormat = (
    experimentId: string,
    input: {
      name?: string;
      exampleNote?: string;
      resultsNote?: string;
      overwrite?: boolean;
      baseFormatUpdatedAt?: number;
      baseExperimentUpdatedAt?: number;
    } = {}
  ): { ok: true; format: SavedFormat; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.experiments.findIndex((e) => e.id === experimentId);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    const cur = st.experiments[idx];
    const winner = cur.winner;
    if (!winner) return { ok: false, status: 400, error: 'Primero sortea o define una ficha ganadora antes de guardar el formato.' };
    const name = String(input.name || winner.formatName || '').trim().slice(0, 160);
    if (!name) return { ok: false, status: 400, error: 'El formato necesita un nombre.' };
    const now = Date.now();

    const existingIdx = cur.savedFormatId ? st.formats.findIndex((f) => f.id === cur.savedFormatId) : -1;
    const nextRationale = sanitizeDesignRationale(winner.designRationale);
    let format: SavedFormat;
    if (existingIdx >= 0) {
      const prev = st.formats[existingIdx];
      if (input.overwrite !== true) {
        return {
          ok: false,
          status: 409,
          error: `Este experimento ya está vinculado al formato guardado «${prev.name}». Confirma reemplazo con overwrite: true y baseFormatUpdatedAt.`,
        };
      }
      if (input.baseFormatUpdatedAt === undefined || !Number.isFinite(Number(input.baseFormatUpdatedAt)) || Number(input.baseFormatUpdatedAt) !== prev.updatedAt) {
        return { ok: false, status: 409, error: `El formato guardado «${prev.name}» cambió en otra pestaña: recarga antes de reemplazar.` };
      }
      if (input.baseExperimentUpdatedAt === undefined || !Number.isFinite(Number(input.baseExperimentUpdatedAt)) || Number(input.baseExperimentUpdatedAt) !== cur.updatedAt) {
        return { ok: false, status: 409, error: `La ficha del experimento cambió en otra pestaña: recarga antes de reemplazar «${prev.name}».` };
      }
      format = {
        ...prev,
        name,
        updatedAt: now,
        durationSec: Math.max(FORMAT_EXPLORER_MIN_DURATION_SEC, winner.durationSec),
        pieces: sanitizePieces(winner.pieces),
        ...(nextRationale ? { designRationale: nextRationale } : prev.designRationale ? { designRationale: prev.designRationale } : {}),
        exampleTopic: winner.topic || prev.exampleTopic,
        exampleNote: input.exampleNote !== undefined ? String(input.exampleNote).trim().slice(0, 1000) : prev.exampleNote,
        resultsNote: input.resultsNote !== undefined ? String(input.resultsNote).trim().slice(0, 1000) : prev.resultsNote,
      };
      st.formats[existingIdx] = format;
    } else {
      format = {
        id: `fmt_${now}_${crypto.randomBytes(3).toString('hex')}`,
        name,
        createdAt: now,
        updatedAt: now,
        sourceExperimentId: cur.id,
        aspectRatio: '9:16',
        language: 'en',
        durationSec: Math.max(FORMAT_EXPLORER_MIN_DURATION_SEC, winner.durationSec),
        pieces: sanitizePieces(winner.pieces),
        ...(nextRationale ? { designRationale: nextRationale } : {}),
        exampleTopic: winner.topic,
        exampleNote: String(input.exampleNote ?? '').trim().slice(0, 1000),
        resultsNote: String(input.resultsNote ?? '').trim().slice(0, 1000),
        timesUsed: 1,
      };
      st.formats.unshift(format);
    }

    const nextExp: FormatExperiment = { ...cur, savedFormatId: format.id, updatedAt: now };
    st.experiments[idx] = nextExp;
    saveState(st);
    return { ok: true, format, experiment: nextExp };
  };

  const updateFormatResults = (
    formatId: string,
    input: { name?: string; exampleNote?: string; resultsNote?: string; baseUpdatedAt?: number }
  ): { ok: true; format: SavedFormat } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.formats.findIndex((f) => f.id === formatId);
    if (idx < 0) return { ok: false, status: 404, error: 'Formato guardado no encontrado.' };
    const prev = st.formats[idx];
    if (input.baseUpdatedAt === undefined || !Number.isFinite(Number(input.baseUpdatedAt)) || Number(input.baseUpdatedAt) !== prev.updatedAt) {
      return { ok: false, status: 409, error: 'Este formato cambió en otra pestaña o falta baseUpdatedAt: recarga antes de guardar.' };
    }
    const next: SavedFormat = {
      ...prev,
      ...(input.name !== undefined && String(input.name).trim() ? { name: String(input.name).trim().slice(0, 160) } : {}),
      ...(input.exampleNote !== undefined ? { exampleNote: String(input.exampleNote).trim().slice(0, 1000) } : {}),
      ...(input.resultsNote !== undefined ? { resultsNote: String(input.resultsNote).trim().slice(0, 1000) } : {}),
      updatedAt: Date.now(),
    };
    st.formats[idx] = next;
    saveState(st);
    return { ok: true, format: next };
  };

  const deleteExperiment = (id: string): { ok: true } | { ok: false; status: number; error: string } => {
    const stRes = readStateStrict();
    if (stRes.ok === false) return { ok: false, status: stRes.status, error: stRes.error };
    const st = stRes.state;
    const idx = st.experiments.findIndex((e) => e.id === id);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    st.experiments.splice(idx, 1);
    saveState(st);
    return { ok: true };
  };

  return {
    getState,
    getStateStrict,
    getExcludedTopics,
    createExperiment,
    updateExperiment,
    drawRandomWinner,
    saveAsFormat,
    updateFormatResults,
    deleteExperiment,
    createRun,
    updateRun,
    importAgentFormatCard,
  };
}

export interface FormatExplorerRouteDeps {
  dataDir: string;
  authorize?: (req: any) => boolean;
  /** Doc-free silent Gemini web caller (uses the global 5 s spacing queue). */
  askGemini?: (prompt: string, timeoutMs?: number) => Promise<FormatExplorerAskGeminiResult>;
}

export function registerFormatExplorerRoutes(app: any, deps: FormatExplorerRouteDeps) {
  const store = createFormatExplorerStore({ dataDir: deps.dataDir });
  const isAuth = deps.authorize ?? (() => true);
  const isErr = <T extends { ok: boolean }>(v: T): v is Extract<T, { ok: false }> => v.ok === false;
  const deny = (req: any, res: any): boolean => {
    if (isAuth(req)) return false;
    res.status(401).json({ ok: false, error: 'Acceso no autorizado.' });
    return true;
  };

  app.get('/api/format-explorer/state', (req: any, res: any) => {
    if (deny(req, res)) return;
    const stRes = store.getStateStrict();
    if (isErr(stRes)) return res.status(stRes.status).json({ ok: false, error: stRes.error });
    return res.json(stRes);
  });

  app.post('/api/format-explorer/experiments', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.createExperiment({
      cloneOfFormatId: req.body?.cloneOfFormatId ? String(req.body.cloneOfFormatId) : undefined,
    });
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.status(201).json({ ok: true, experiment: r.experiment });
  });

  app.put('/api/format-explorer/experiments/:id', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.updateExperiment(String(req.params?.id || ''), req.body || {});
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true, experiment: r.experiment });
  });

  app.post('/api/format-explorer/experiments/:id/draw', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.drawRandomWinner(String(req.params?.id || ''));
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true, experiment: r.experiment, winner: r.winner });
  });

  app.post('/api/format-explorer/experiments/:id/save-format', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.saveAsFormat(String(req.params?.id || ''), req.body || {});
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true, format: r.format, experiment: r.experiment });
  });

  app.post('/api/format-explorer/formats/:id/clone', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.createExperiment({ cloneOfFormatId: String(req.params?.id || '') });
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.status(201).json({ ok: true, experiment: r.experiment });
  });

  app.post('/api/format-explorer/formats/:id/results', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.updateFormatResults(String(req.params?.id || ''), req.body || {});
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true, format: r.format });
  });

  app.delete('/api/format-explorer/experiments/:id', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.deleteExperiment(String(req.params?.id || ''));
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true });
  });

  app.post('/api/format-explorer/runs', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.createRun(req.body || {});
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.status(201).json({ ok: true, run: r.run });
  });

  app.put('/api/format-explorer/runs/:runId', (req: any, res: any) => {
    if (deny(req, res)) return;
    const r = store.updateRun(String(req.params?.runId || ''), req.body || {});
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.json({ ok: true, run: r.run });
  });

  app.post('/api/format-explorer/formats/import', (req: any, res: any) => {
    if (deny(req, res)) return;
    const card = req.body?.card ?? req.body;
    const r = store.importAgentFormatCard(card, {
      overwrite: req.body?.overwrite === true,
      baseUpdatedAt: req.body?.baseUpdatedAt !== undefined ? Number(req.body.baseUpdatedAt) : undefined,
    });
    if (isErr(r)) return res.status(r.status).json({ ok: false, error: r.error });
    return res.status(201).json({ ok: true, format: r.format, experiment: r.experiment });
  });

  app.post('/api/format-explorer/experiments/:id/ask-gemini', async (req: any, res: any) => {
    if (deny(req, res)) return;
    if (!deps.askGemini) {
      return res.status(503).json({ ok: false, error: 'La conexión con Gemini Web no está configurada en este entorno.' });
    }
    const id = String(req.params?.id || '');
    const task = String(req.body?.task || 'research_and_propose').trim();
    const stRes = store.getStateStrict();
    if (isErr(stRes)) return res.status(stRes.status).json({ ok: false, error: stRes.error });
    const exp = stRes.experiments.find((e) => e.id === id);
    if (!exp) return res.status(404).json({ ok: false, error: 'Experimento no encontrado.' });

    let prompt = '';
    if (task === 'research_and_propose') {
      prompt = buildResearchAndProposePrompt({
        hint: typeof req.body?.hint === 'string' ? req.body.hint : undefined,
        excludedTopics: store.getExcludedTopics(id),
        count: Number(req.body?.count) || 5,
      });
    } else if (task === 'script') {
      const w = exp.winner;
      if (!w || !w.topic.trim()) return res.status(400).json({ ok: false, error: 'Primero define un tema y una ficha ganadora para generar el guion.' });
      const fmt: SavedFormat = {
        id: exp.savedFormatId || exp.id, name: w.formatName || 'Format', createdAt: exp.createdAt, updatedAt: exp.updatedAt,
        aspectRatio: '9:16', language: 'en', durationSec: Math.max(FORMAT_EXPLORER_MIN_DURATION_SEC, w.durationSec),
        pieces: w.pieces, exampleTopic: w.topic, exampleNote: '', resultsNote: '', timesUsed: 1,
      };
      prompt = buildRunScriptPrompt(fmt, w.topic, String(req.body?.epocaLugar || ''));
    } else if (task === 'review') {
      prompt = buildCardReviewPrompt(exp);
    } else {
      return res.status(400).json({ ok: false, error: 'task inválido (research_and_propose | script | review).' });
    }

    const gem = await deps.askGemini(prompt, 180_000);
    if (!gem?.ok) return res.status(502).json({ ok: false, error: gem?.error || 'Gemini Web no respondió.' });

    if (task === 'research_and_propose') {
      const parsed = parseGeminiJsonObject(gem.response);
      if (!parsed || (!Array.isArray(parsed.research) && !Array.isArray(parsed.proposals))) {
        return res.json({ ok: true, task, parsed: false, rawResponse: String(gem.response || ''), experiment: exp });
      }
      const validProps = (Array.isArray(parsed.proposals) ? parsed.proposals : [])
        .map((p: any) => sanitizeProposal(p))
        .filter((p: FormatProposal) => p.durationSec >= FORMAT_EXPLORER_MIN_DURATION_SEC);
      const upd = store.updateExperiment(id, {
        baseUpdatedAt: exp.updatedAt,
        status: exp.status === 'draft' ? 'researched' : exp.status,
        ...(Array.isArray(parsed.research) ? { research: parsed.research } : {}),
        ...(validProps.length ? { proposals: validProps } : {}),
      });
      if (isErr(upd)) return res.status(upd.status).json({ ok: false, error: upd.error, rawResponse: String(gem.response || '') });
      return res.json({ ok: true, task, parsed: true, proposalsCount: validProps.length, experiment: upd.experiment, rawResponse: String(gem.response || '') });
    }

    return res.json({ ok: true, task, parsed: false, rawResponse: String(gem.response || ''), experiment: exp });
  });

  return store;
}
