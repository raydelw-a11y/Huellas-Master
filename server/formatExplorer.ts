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

export interface NetworkResearchEntry {
  network: FormatExplorerNetwork;
  checked: boolean;
  observed: string;
  notSeenReason: string;
  sourceNote: string;
}

export interface FormatProposal {
  id: string;
  formatName: string;
  topic: string;
  durationSec: number;
  ideaOrigin: string;
  factCheckNotes: string;
  pieces: FormatPieces;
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
  aspectRatio: '9:16';
  language: 'en';
  durationSec: number;
  pieces: FormatPieces;
  exampleTopic: string;
  exampleNote: string;
  resultsNote: string;
  timesUsed: number;
}

interface FormatExplorerDiskState {
  version: 1;
  experiments: FormatExperiment[];
  formats: SavedFormat[];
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

const sanitizeProposal = (raw: any, fallbackId?: string): FormatProposal => {
  const dur = Math.floor(Number(raw?.durationSec) || FORMAT_EXPLORER_MIN_DURATION_SEC);
  return {
    id: String(raw?.id || fallbackId || `prop_${crypto.randomBytes(4).toString('hex')}`).trim().slice(0, 64),
    formatName: String(raw?.formatName ?? '').trim().slice(0, 160),
    topic: String(raw?.topic ?? '').trim().slice(0, 240),
    durationSec: dur,
    ideaOrigin: String(raw?.ideaOrigin ?? '').trim().slice(0, 1000),
    factCheckNotes: String(raw?.factCheckNotes ?? '').trim().slice(0, 1000),
    pieces: sanitizePieces(raw?.pieces),
  };
};

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, filePath);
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

  const readState = (): FormatExplorerDiskState => {
    try {
      if (fs.existsSync(stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        return {
          version: 1,
          experiments: Array.isArray(parsed?.experiments) ? parsed.experiments : [],
          formats: Array.isArray(parsed?.formats) ? parsed.formats : [],
        };
      }
    } catch {}
    return { version: 1, experiments: [], formats: [] };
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

  const getState = () => {
    const st = readState();
    return {
      networks: [...FORMAT_EXPLORER_NETWORKS],
      minDurationSec: FORMAT_EXPLORER_MIN_DURATION_SEC,
      experiments: st.experiments,
      formats: st.formats,
    };
  };

  const createExperiment = (input: { cloneOfFormatId?: string } = {}): { ok: true; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    const st = readState();
    const now = Date.now();
    let clonedPieces = emptyPieces();
    let clonedName = '';
    let clonedDur = FORMAT_EXPLORER_MIN_DURATION_SEC;
    let cloneOfFormatId: string | undefined;

    if (input.cloneOfFormatId) {
      const fmt = st.formats.find((f) => f.id === input.cloneOfFormatId);
      if (!fmt) return { ok: false, status: 404, error: 'No se encontró ese formato guardado.' };
      clonedPieces = sanitizePieces(fmt.pieces);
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
    const st = readState();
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

    const next: FormatExperiment = { ...cur };
    if (patch?.research !== undefined) next.research = sanitizeResearch(patch.research);
    if (patch?.proposals !== undefined) {
      if (!Array.isArray(patch.proposals)) return { ok: false, status: 400, error: 'proposals debe ser una lista.' };
      const sanitized = patch.proposals.slice(0, 20).map((p: any) => sanitizeProposal(p));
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
    const st = readState();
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
    st.experiments[idx] = next;
    saveState(st);
    return { ok: true, experiment: next, winner };
  };

  const saveAsFormat = (
    experimentId: string,
    input: { name?: string; exampleNote?: string; resultsNote?: string } = {}
  ): { ok: true; format: SavedFormat; experiment: FormatExperiment } | { ok: false; status: number; error: string } => {
    const st = readState();
    const idx = st.experiments.findIndex((e) => e.id === experimentId);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    const cur = st.experiments[idx];
    const winner = cur.winner;
    if (!winner) return { ok: false, status: 400, error: 'Primero sortea o define una ficha ganadora antes de guardar el formato.' };
    const name = String(input.name || winner.formatName || '').trim().slice(0, 160);
    if (!name) return { ok: false, status: 400, error: 'El formato necesita un nombre.' };
    const now = Date.now();

    const existingIdx = cur.savedFormatId ? st.formats.findIndex((f) => f.id === cur.savedFormatId) : -1;
    let format: SavedFormat;
    if (existingIdx >= 0) {
      const prev = st.formats[existingIdx];
      format = {
        ...prev,
        name,
        updatedAt: now,
        durationSec: Math.max(FORMAT_EXPLORER_MIN_DURATION_SEC, winner.durationSec),
        pieces: sanitizePieces(winner.pieces),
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
    input: { name?: string; exampleNote?: string; resultsNote?: string }
  ): { ok: true; format: SavedFormat } | { ok: false; status: number; error: string } => {
    const st = readState();
    const idx = st.formats.findIndex((f) => f.id === formatId);
    if (idx < 0) return { ok: false, status: 404, error: 'Formato guardado no encontrado.' };
    const prev = st.formats[idx];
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
    const st = readState();
    const idx = st.experiments.findIndex((e) => e.id === id);
    if (idx < 0) return { ok: false, status: 404, error: 'Experimento no encontrado.' };
    st.experiments.splice(idx, 1);
    saveState(st);
    return { ok: true };
  };

  return {
    getState,
    createExperiment,
    updateExperiment,
    drawRandomWinner,
    saveAsFormat,
    updateFormatResults,
    deleteExperiment,
  };
}

export interface FormatExplorerRouteDeps {
  dataDir: string;
  authorize?: (req: any) => boolean;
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
    return res.json({ ok: true, ...store.getState() });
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

  return store;
}
