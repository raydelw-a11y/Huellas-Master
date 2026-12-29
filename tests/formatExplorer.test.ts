import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPieceLibrary,
  buildResearchAndProposePrompt,
  createFormatExplorerStore,
  FORMAT_EXPLORER_NETWORKS,
  parseGeminiJsonObject,
  registerFormatExplorerRoutes,
} from '../server/formatExplorer';
import { makeTunnelAccessFilter, readCookieValue, tunnelKeyMatches } from '../server/tunnelAccessPaths';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';
import { reconcileSaveDraft } from '../src/utils/formatExplorerDraft';

test('FormatExplorer store enforces 9:16, >62s, English, 6 networks, real random draw, anti-repeat history, save & clone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fmt-exp-'));
  try {
    let pick = 1;
    const store = createFormatExplorerStore({ dataDir: dir, randomInt: (_min, _max) => pick });

    // Create fresh experiment
    const c1 = store.createExperiment();
    assert.equal(c1.ok, true);
    if (!c1.ok) return;
    assert.equal(c1.experiment.aspectRatio, '9:16');
    assert.equal(c1.experiment.language, 'en');
    assert.equal(c1.experiment.research.length, FORMAT_EXPLORER_NETWORKS.length);

    // Rejects duration <= 62s and wrong language/aspect
    const badDur = store.updateExperiment(c1.experiment.id, {
      proposals: [{ formatName: 'F1', topic: 'Roman Aqueducts', durationSec: 60, pieces: {} }],
    });
    assert.equal(badDur.ok, false);
    const badLang = store.updateExperiment(c1.experiment.id, { language: 'es' });
    assert.equal(badLang.ok, false);
    const badAspect = store.updateExperiment(c1.experiment.id, { aspectRatio: '16:9' });
    assert.equal(badAspect.ok, false);

    // Save 6-network research + 2 valid proposals (>= 63s)
    const upd = store.updateExperiment(c1.experiment.id, {
      baseUpdatedAt: c1.experiment.updatedAt,
      status: 'researched',
      research: [
        { network: 'YouTube', checked: true, observed: 'Cold-open maps with whisper SFX retain 70%', notSeenReason: '', sourceNote: 'Shorts trending history' },
        { network: 'TikTok', checked: false, observed: '', notSeenReason: 'Requiere inicio de sesión en esta sesión', sourceNote: '' },
      ],
      proposals: [
        {
          id: 'p1',
          formatName: 'Whispered Artifact',
          topic: 'The Antikythera Mechanism',
          durationSec: 72,
          ideaOrigin: 'YouTube + Instagram macro museum cuts',
          pieces: {
            opening: 'Extreme close-up of corroded bronze gears with ticking SFX',
            pacing: '1.8s-3.5s rhythmic cuts',
            visualStyle: 'Moody cyan/amber macro',
            voice: 'Calm English whisper narrator',
            music: 'Minimalist cello drone',
            sfx: 'Mechanical clicks, underwater rumble',
            typography: 'Small clean serif lower third',
            transitions: 'Whip-zoom match cuts',
            ending: 'Open historical mystery question',
          },
        },
        {
          id: 'p2',
          formatName: 'Silent Ledger Countdown',
          topic: 'The Year Without a Summer 1816',
          durationSec: 68,
          ideaOrigin: 'Rumble + X archival thread pacing',
          pieces: {
            opening: 'Typewriter date stamp June 1816 with snowstorm wind',
            pacing: '4s deliberate plates',
            visualStyle: 'Desaturated ash monochrome + ember orange',
            voice: 'No voice — pure on-screen ledger text',
            music: 'Two tracks: eerie strings -> percussive swell',
            sfx: 'Wind howl, paper turn, distant thunder',
            typography: 'Centered typewriter monospace',
            transitions: 'Hard ink-cut',
            ending: 'Final temperature drop stat',
          },
        },
      ],
    });
    assert.equal(upd.ok, true);

    // Stale baseUpdatedAt conflict -> 409
    const stale = store.updateExperiment(c1.experiment.id, { baseUpdatedAt: 1, status: 'draft' });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.status, 409);

    // Draw winner (rng picks index 1 -> p2)
    const drawn = store.drawRandomWinner(c1.experiment.id);
    assert.equal(drawn.ok, true);
    if (!drawn.ok) return;
    assert.equal(drawn.winner.id, 'p2');
    assert.equal(drawn.experiment.draw?.winnerProposalId, 'p2');

    // Save as reusable format
    const saved = store.saveAsFormat(c1.experiment.id, { exampleNote: 'First 1816 test', resultsNote: 'Pending publish' });
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    assert.equal(saved.format.name, 'Silent Ledger Countdown');
    assert.equal(saved.format.pieces.voice, 'No voice — pure on-screen ledger text');

    // Second experiment: repeating "The Year Without a Summer 1816" is automatically excluded from draw!
    const c2 = store.createExperiment();
    assert.equal(c2.ok, true);
    if (!c2.ok) return;
    store.updateExperiment(c2.experiment.id, {
      proposals: [
        { id: 'dup', formatName: 'A', topic: 'The Year Without a Summer 1816', durationSec: 70, pieces: {} },
        { id: 'fresh', formatName: 'B', topic: 'The Dancing Plague of 1518', durationSec: 75, pieces: {} },
      ],
    });
    pick = 0;
    const d2 = store.drawRandomWinner(c2.experiment.id);
    assert.equal(d2.ok, true);
    if (!d2.ok) return;
    assert.equal(d2.winner.id, 'fresh');
    assert.deepEqual(d2.experiment.draw?.excludedHistoryTopics, ['The Year Without a Summer 1816']);

    // Clone saved format («Hacer otro igual»)
    const cloned = store.createExperiment({ cloneOfFormatId: saved.format.id });
    assert.equal(cloned.ok, true);
    if (!cloned.ok) return;
    assert.equal(cloned.experiment.cloneOfFormatId, saved.format.id);
    assert.equal(cloned.experiment.winner?.formatName, 'Silent Ledger Countdown');
    assert.equal(cloned.experiment.winner?.topic, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registerFormatExplorerRoutes enforces authorization and serves full CRUD flow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fmt-routes-'));
  try {
    const routes = new Map<string, (req: any, res: any) => any>();
    const app = {
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
      put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
      delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
    };
    let allow = false;
    registerFormatExplorerRoutes(app, { dataDir: dir, authorize: () => allow });

    const call = async (key: string, req: any = {}) => {
      const fn = routes.get(key);
      assert.ok(fn, `Missing route ${key}`);
      let status = 200;
      let body: any = null;
      const res = {
        status(s: number) {
          status = s;
          return res;
        },
        json(b: any) {
          body = b;
          return res;
        },
      };
      await fn(req, res);
      return { status, body };
    };

    const unauth = await call('GET /api/format-explorer/state');
    assert.equal(unauth.status, 401);

    allow = true;
    const st0 = await call('GET /api/format-explorer/state');
    assert.equal(st0.status, 200);
    assert.equal(st0.body.ok, true);
    assert.deepEqual(st0.body.networks, [...FORMAT_EXPLORER_NETWORKS]);

    const created = await call('POST /api/format-explorer/experiments', { body: {} });
    assert.equal(created.status, 201);
    assert.ok(created.body.experiment?.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FormatExplorer runs, FE-001 agent import, piece library, and doc-free Gemini orchestration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fmt-ext-'));
  try {
    let seenPrompt = '';
    const routes = new Map<string, (req: any, res: any) => any>();
    const app = {
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
      put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
      delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
    };
    const store = registerFormatExplorerRoutes(app, {
      dataDir: dir,
      authorize: () => true,
      askGemini: async (prompt) => {
        seenPrompt = prompt;
        return {
          ok: true,
          response: '```json\n' + JSON.stringify({
            research: [{ network: 'YouTube', checked: true, observed: 'Cold map open works', notSeenReason: '', sourceNote: 'Shorts' }],
            proposals: [
              { formatName: 'Archive Pulse', topic: 'The Library of Ashurbanipal', durationSec: 70, ideaOrigin: 'YT', pieces: { opening: 'Clay tablet zoom', voice: 'Calm English' } },
              { formatName: 'Map Flip', topic: 'Treaty of Tordesillas 1494', durationSec: 55, ideaOrigin: 'Too short - filtered', pieces: {} },
            ],
          }) + '\n```',
        };
      },
    });

    const call = async (key: string, req: any = {}) => {
      const fn = routes.get(key);
      assert.ok(fn, `Missing route ${key}`);
      let status = 200;
      let body: any = null;
      const res = { status(s: number) { status = s; return res; }, json(b: any) { body = b; return res; } };
      await fn(req, res);
      return { status, body };
    };

    // Import exact Format Explorer agent FE-001 Spanish JSON schema
    const imported = await call('POST /api/format-explorer/formats/import', {
      body: {
        id: 'FE-001',
        nombreFormato: 'Silent Maritime Ledger',
        estado: 'ficha_borrador',
        tema: { titulo: 'SS Great Eastern Cable 1866', epocaLugar: 'Atlantic 1866', resumen: 'Transatlantic telegraph', datosComprobados: ['1866 landing'], fuentes: ['https://example.org'] },
        investigacionRedes: {
          youtube: { observado: 'Strong cold open', limitaciones: '', inspiracion: 'Map reveal' },
          tiktok: { observado: '', limitaciones: 'Login wall', inspiracion: '' },
        },
        sorteo: { metodo: 'crypto.randomInt', candidatos: [{ id: 'c1', codename: 'Silent Maritime Ledger', tema: 'SS Great Eastern Cable 1866', resumen: 'Atlantic' }], elegidoId: 'c1' },
        piezas: {
          arranque: { tipo: 'mapa', duracionSeg: 3, descripcion: 'Route zoom' },
          ritmoEscenas: { duracionTotalSeg: 74, numEscenas: 12, duracionMediaSeg: 6, curvaRitmo: 'fast-slow' },
          estiloColor: { estiloVisual: 'ink engraving', paletaHex: ['#0f172a', '#d97706'], textura: 'paper' },
          voz: { usaVoz: false, estilo: 'none', ritmo: 'slow', idioma: 'en' },
          musicas: { cantidad: 1, pistas: [{ momento: '0-74s', estilo: 'minimal strings' }] },
          efectosSonido: { lista: ['telegraph click', 'ocean wind'], intensidad: 'low' },
          textoTipografia: { estiloFuente: 'monospace', posicion: 'center', tamano: 'md', modoAparicion: 'typewriter' },
          transiciones: { tipoPrincipal: 'hard cut', variaciones: ['ink fade'] },
          final: { tipoCierre: 'stat', descripcion: 'First telegram speed' },
        },
        designRationale: {
          opening: {
            label: 'Arranque (mapa)',
            whyChosen: 'Hook visual inmediato sin depender de voz.',
            origin: 'YouTube Shorts de cartografía histórica',
            whyTrending: 'Alto retención inicial observado en los primeros 3 s.',
            viralPotential: 'Invita a repetir para leer el trazado completo.',
            evidenceType: 'observed',
            exampleUrl: 'https://example.org/ref',
            exampleNote: 'Referencia pública',
          },
          badLink: {
            label: 'Prueba XSS',
            whyChosen: 'Debe limpiar URL insegura.',
            origin: 'Test',
            whyTrending: 'N/A',
            viralPotential: 'N/A',
            evidenceType: 'invalid_value',
            exampleUrl: 'javascript:alert(1)',
          },
        },
      },
    });
    assert.equal(imported.status, 201);
    assert.equal(imported.body.format.id, 'FE-001');
    assert.equal(imported.body.format.durationSec, 74);
    assert.equal(imported.body.format.designRationale.opening.evidenceType, 'observed');
    assert.equal(imported.body.format.designRationale.opening.exampleUrl, 'https://example.org/ref');
    assert.equal(imported.body.format.designRationale.badLink.evidenceType, 'hypothesis');
    assert.equal(imported.body.format.designRationale.badLink.exampleUrl, undefined);
    assert.equal(imported.body.experiment.winner.designRationale.opening.label, 'Arranque (mapa)');

    // Clone preserves designRationale
    const clonedFe = await call('POST /api/format-explorer/formats/:id/clone', { params: { id: 'FE-001' } });
    assert.equal(clonedFe.status, 201);
    assert.equal(clonedFe.body.experiment.winner.designRationale.opening.label, 'Arranque (mapa)');

    // Piece library aggregates reusable pieces
    const lib = buildPieceLibrary(store.getState().formats);
    assert.equal(lib.opening.length, 1);
    assert.match(lib.voice[0], /idioma: en/);

    // Runs CRUD + guards (<63s rejected, path traversal outputDir rejected)
    const run = await call('POST /api/format-explorer/runs', { body: { formatId: 'FE-001', topic: 'First cable test' } });
    assert.equal(run.status, 201);
    assert.equal(run.body.run.runId, 'FE-001-v1');
    assert.equal(run.body.run.okRaydel, false);

    const badRunDur = await call('PUT /api/format-explorer/runs/:runId', { params: { runId: 'FE-001-v1' }, body: { durationSec: 45 } });
    assert.equal(badRunDur.status, 400);
    const nanRunDur = await call('POST /api/format-explorer/runs', { body: { formatId: 'FE-001', runId: 'FE-001-nan', durationSec: 'abc' } });
    assert.equal(nanRunDur.status, 400);
    const badRunDir = await call('PUT /api/format-explorer/runs/:runId', { params: { runId: 'FE-001-v1' }, body: { outputDir: '/etc/passwd' } });
    assert.equal(badRunDir.status, 403);
    const badRunId = await call('POST /api/format-explorer/runs', { body: { formatId: 'FE-001', runId: '../escape' } });
    assert.equal(badRunId.status, 400);

    const updRun = await call('PUT /api/format-explorer/runs/:runId', {
      params: { runId: 'FE-001-v1' },
      body: { estado: 'esperando_ok_video', colaVideoId: 'vc-1', metrics: { YouTube: { published: true, views: 1200, retentionPct: 68 } } },
    });
    assert.equal(updRun.status, 200);
    assert.equal(updRun.body.run.metrics.YouTube.views, 1200);

    // Gemini ask-gemini route: parses fenced JSON, filters <63s, NEVER leaks documentary list or auto-approves
    const expRes = await call('POST /api/format-explorer/experiments', { body: {} });
    const expId = expRes.body.experiment.id;
    const gemRes = await call('POST /api/format-explorer/experiments/:id/ask-gemini', {
      params: { id: expId },
      body: { task: 'research_and_propose', hint: 'ancient science' },
    });
    assert.equal(gemRes.status, 200);
    assert.equal(gemRes.body.parsed, true);
    assert.equal(gemRes.body.proposalsCount, 1); // 55s proposal filtered out!
    assert.equal(gemRes.body.experiment.status, 'researched'); // never auto-approved
    assert.ok(seenPrompt.includes('>= 63s'));
    assert.ok(!/Anne Bonny|Mary Read|documentaries\.json/i.test(seenPrompt));

    // Parser helper tolerates garbage safely
    assert.equal(parseGeminiJsonObject('no json here'), null);
    assert.ok(buildResearchAndProposePrompt({ excludedTopics: ['Pompeii'] }).includes('Pompeii'));

    // Symlink inside format-explorer/runs/ pointing outside must be rejected with 403
    const runsDir = path.join(dir, 'format-explorer', 'runs');
    const outsideDir = path.join(dir, 'outside');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const linkPath = path.join(runsDir, 'escape-link');
    fs.symlinkSync(outsideDir, linkPath);
    const symRes = await call('PUT /api/format-explorer/runs/:runId', {
      params: { runId: 'FE-001-v1' },
      body: { outputDir: linkPath },
    });
    assert.equal(symRes.status, 403);

    // Corrupt state.json fails closed (500) and preserves original bytes untouched
    const statePath = path.join(dir, 'format-explorer', 'state.json');
    const broken = '{broken-json';
    fs.writeFileSync(statePath, broken, 'utf8');
    const cFail = await call('POST /api/format-explorer/experiments', { body: {} });
    assert.equal(cFail.status, 500);
    const gFail = await call('GET /api/format-explorer/state');
    assert.equal(gFail.status, 500);
    const rFail = await call('POST /api/format-explorer/runs', { body: { formatId: 'FE-001' } });
    assert.equal(rFail.status, 500);
    assert.equal(fs.readFileSync(statePath, 'utf8'), broken);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skeptic regressions: auth fail-closed, import/format/draw protection, partial metrics merge, corrupt schema & >20 proposals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fmt-skeptic-'));
  try {
    // (A) Auth: global makeTunnelAccessFilter AND self-contained authorize (non-local without/wrong/valid key, foreign Origin, local own page)
    const secret = 'test-tunnel-key-xyz';
    const isDirectLocal = (req: any) => {
      if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
      const ra = String(req.socket?.remoteAddress || '');
      return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    };
    const authorize = (req: any) => {
      if (isDirectLocal(req)) return isOwnPageOrLocalTool(req, true);
      const provided = String(req.headers['x-huellas-access'] || req.query?.hk || readCookieValue(req, 'huellas_hk') || '').trim();
      return tunnelKeyMatches(provided, secret);
    };
    const globalFilter = makeTunnelAccessFilter({ expectedToken: () => secret, isDirectLocal });

    const runPipeline = async (req: any, useGlobal: boolean) => {
      const routes = new Map<string, any>();
      const app = {
        get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
        post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
        put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
        delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
      };
      registerFormatExplorerRoutes(app, { dataDir: dir, authorize });
      let status = 200;
      let body: any = null;
      const res: any = {
        status(s: number) { status = s; return res; },
        json(b: any) { body = b; return res; },
        append() {},
      };
      let nexted = !useGlobal;
      if (useGlobal) {
        globalFilter(req, res, () => { nexted = true; });
      }
      if (nexted) {
        await routes.get('GET /api/format-explorer/state')(req, res);
      }
      return { status, body };
    };

    const mkReq = (remoteAddress: string, headers: Record<string, string> = {}) => ({
      path: '/api/format-explorer/state',
      socket: { remoteAddress },
      headers,
      query: {},
    });

    // Both WITH global filter and WITHOUT global filter (standalone authorize)
    for (const useGlobal of [true, false]) {
      assert.equal((await runPipeline(mkReq('203.0.113.5'), useGlobal)).status, 401);
      assert.equal((await runPipeline(mkReq('203.0.113.5', { 'x-huellas-access': 'wrong' }), useGlobal)).status, 401);
      assert.equal((await runPipeline(mkReq('203.0.113.5', { 'x-huellas-access': secret }), useGlobal)).status, 200);
      assert.equal((await runPipeline(mkReq('127.0.0.1', { host: 'localhost:4200', 'x-forwarded-for': '8.8.8.8' }), useGlobal)).status, 401);
      assert.equal((await runPipeline(mkReq('127.0.0.1', { host: 'localhost:4200', origin: 'https://evil.example' }), useGlobal)).status, 401);
      assert.equal((await runPipeline(mkReq('127.0.0.1', { host: 'localhost:4200', origin: 'http://localhost:4200', 'sec-fetch-site': 'same-origin' }), useGlobal)).status, 200);
    }

    const routes = new Map<string, any>();
    const app = {
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
      put: (p: string, fn: any) => routes.set(`PUT ${p}`, fn),
      delete: (p: string, fn: any) => routes.set(`DELETE ${p}`, fn),
    };
    const store = createFormatExplorerStore({ dataDir: dir, randomInt: (_min, max) => max - 1 });
    registerFormatExplorerRoutes(app, { dataDir: dir, authorize: () => true });
    const call = async (key: string, req: any = {}) => {
      let status = 200;
      let body: any = null;
      const res = { status(s: number) { status = s; return res; }, json(b: any) { body = b; return res; } };
      await routes.get(key)(req, res);
      return { status, body };
    };

    // (B1) Import protection: duplicate id -> 409 unless overwrite: true + matching baseUpdatedAt; preserves resultsNote
    const baseCard = {
      id: 'FE-001',
      nombreFormato: 'Original Format',
      resultados: '50k views',
      tema: { titulo: 'Original Topic', fuentes: ['https://example.org'] },
      piezas: { ritmoEscenas: { duracionTotalSeg: 70 }, voz: { idioma: 'en' } },
    };
    const imp1 = await call('POST /api/format-explorer/formats/import', { body: baseCard });
    assert.equal(imp1.status, 201);
    const origVer = imp1.body.format.updatedAt;

    const impDup = await call('POST /api/format-explorer/formats/import', { body: { ...baseCard, nombreFormato: 'Overwrite Attempt' } });
    assert.equal(impDup.status, 409);

    const impStale = await call('POST /api/format-explorer/formats/import', { body: { card: { ...baseCard, nombreFormato: 'Stale' }, overwrite: true, baseUpdatedAt: origVer - 1 } });
    assert.equal(impStale.status, 409);

    // Round 2 #1: string "false" must NEVER be treated as overwrite: true
    const impStrFalse = await call('POST /api/format-explorer/formats/import', { body: { card: { ...baseCard, nombreFormato: 'StrFalse' }, overwrite: 'false', baseUpdatedAt: origVer } });
    assert.equal(impStrFalse.status, 409);

    const impOk = await call('POST /api/format-explorer/formats/import', {
      body: { card: { id: 'FE-001', nombreFormato: 'Updated Format', tema: baseCard.tema, piezas: baseCard.piezas }, overwrite: true, baseUpdatedAt: origVer },
    });
    assert.equal(impOk.status, 201);
    assert.equal(impOk.body.format.name, 'Updated Format');
    assert.equal(impOk.body.format.resultsNote, '50k views');

    // (B3) updateFormatResults requires exact baseUpdatedAt (missing/stale -> 409)
    const fmtNow = impOk.body.format;
    assert.equal((await call('POST /api/format-explorer/formats/:id/results', { params: { id: 'FE-001' }, body: { resultsNote: 'no ver' } })).status, 409);
    assert.equal((await call('POST /api/format-explorer/formats/:id/results', { params: { id: 'FE-001' }, body: { resultsNote: 'stale', baseUpdatedAt: 1 } })).status, 409);
    const resOk = await call('POST /api/format-explorer/formats/:id/results', { params: { id: 'FE-001' }, body: { resultsNote: '80k views', baseUpdatedAt: fmtNow.updatedAt } });
    assert.equal(resOk.status, 200);
    assert.equal(resOk.body.format.resultsNote, '80k views');

    // (B4) Partial run metrics merge preserves omitted fields & published flag
    const run = await call('POST /api/format-explorer/runs', { body: { formatId: 'FE-001', runId: 'FE-001-m1' } });
    assert.equal(run.status, 201);
    const m1 = await call('PUT /api/format-explorer/runs/:runId', {
      params: { runId: 'FE-001-m1' },
      body: { metrics: { YouTube: { published: true, url: 'https://yt.example/1', views: 50000, likes: 800 } } },
    });
    assert.equal(m1.status, 200);
    const m2 = await call('PUT /api/format-explorer/runs/:runId', {
      params: { runId: 'FE-001-m1' },
      body: { metrics: { YouTube: { likes: 950 } } },
    });
    assert.equal(m2.status, 200);
    assert.equal(m2.body.run.metrics.YouTube.published, true);
    assert.equal(m2.body.run.metrics.YouTube.url, 'https://yt.example/1');
    assert.equal(m2.body.run.metrics.YouTube.views, 50000);
    assert.equal(m2.body.run.metrics.YouTube.likes, 950);

    // (B5) Re-drawing unlinks savedFormatId so saving new winner B never overwrites format A;
    //      saving an already-linked experiment without overwrite -> 409.
    const ce = store.createExperiment();
    assert.equal(ce.ok, true);
    if (!ce.ok) return;
    store.updateExperiment(ce.experiment.id, {
      proposals: [
        { id: 'pa', formatName: 'Format A', topic: 'Siege of Tyre 332 BC', durationSec: 70, pieces: {} },
        { id: 'pb', formatName: 'Format B', topic: 'Great Library of Alexandria', durationSec: 72, pieces: {} },
      ],
    });
    const dA = store.drawRandomWinner(ce.experiment.id);
    assert.equal(dA.ok, true);
    const saveA = store.saveAsFormat(ce.experiment.id, { name: 'Format A', resultsNote: 'Keep me' });
    assert.equal(saveA.ok, true);
    if (!saveA.ok) return;
    const overwriteBlocked = store.saveAsFormat(ce.experiment.id, { name: 'Format A2' });
    assert.equal(overwriteBlocked.ok, false);
    if (!overwriteBlocked.ok) assert.equal(overwriteBlocked.status, 409);

    // Round 2 #1 & #2: strict overwrite === true and baseExperimentUpdatedAt required
    const overwriteStrFalse = store.saveAsFormat(ce.experiment.id, {
      name: 'Format A2',
      overwrite: 'false' as any,
      baseFormatUpdatedAt: saveA.format.updatedAt,
      baseExperimentUpdatedAt: saveA.experiment.updatedAt,
    });
    assert.equal(overwriteStrFalse.ok, false);
    if (!overwriteStrFalse.ok) assert.equal(overwriteStrFalse.status, 409);

    const overwriteNoExpVer = store.saveAsFormat(ce.experiment.id, {
      name: 'Format A2',
      overwrite: true,
      baseFormatUpdatedAt: saveA.format.updatedAt,
    });
    assert.equal(overwriteNoExpVer.ok, false);
    if (!overwriteNoExpVer.ok) assert.equal(overwriteNoExpVer.status, 409);

    const overwriteStaleExpVer = store.saveAsFormat(ce.experiment.id, {
      name: 'Format A2',
      overwrite: true,
      baseFormatUpdatedAt: saveA.format.updatedAt,
      baseExperimentUpdatedAt: saveA.experiment.updatedAt - 1,
    });
    assert.equal(overwriteStaleExpVer.ok, false);
    if (!overwriteStaleExpVer.ok) assert.equal(overwriteStaleExpVer.status, 409);

    const overwriteExact = store.saveAsFormat(ce.experiment.id, {
      name: 'Format A',
      overwrite: true,
      baseFormatUpdatedAt: saveA.format.updatedAt,
      baseExperimentUpdatedAt: saveA.experiment.updatedAt,
    });
    assert.equal(overwriteExact.ok, true);

    // Round 2 #5: 1,100-char piece rejected with 400 (never silently truncated)
    const tooLong = await call('PUT /api/format-explorer/experiments/:id', {
      params: { id: ce.experiment.id },
      body: { winner: { formatName: 'Format A', topic: 'Great Library of Alexandria', durationSec: 72, pieces: { opening: 'x'.repeat(1100) } } },
    });
    assert.equal(tooLong.status, 400);

    // Claude Despachador catch: editing while saveDraft is in flight keeps new edits,
    // advances draft.updatedAt (so the NEXT save succeeds with 200, never stuck in 409),
    // keeps dirty: true, and aborts chained actions.
    const latestExp = store.getState().experiments.find((e) => e.id === ce.experiment.id)!;
    const saved1 = await call('PUT /api/format-explorer/experiments/:id', {
      params: { id: ce.experiment.id },
      body: { baseUpdatedAt: latestExp.updatedAt, factCheckSources: 'First save' },
    });
    assert.equal(saved1.status, 200);
    const rec = reconcileSaveDraft({
      reqExpId: ce.experiment.id,
      reqVersion: 1,
      selectedId: ce.experiment.id,
      currentVersion: 2, // user typed while request 1 was in flight
      currentDraft: { ...latestExp, factCheckSources: 'Typed during save' },
      serverUpdated: saved1.body.experiment,
    });
    assert.equal(rec.chainAllowed, false);
    assert.equal(rec.dirty, true);
    assert.equal(rec.draft?.factCheckSources, 'Typed during save');
    assert.equal(rec.draft?.updatedAt, saved1.body.experiment.updatedAt);
    const saved2 = await call('PUT /api/format-explorer/experiments/:id', {
      params: { id: ce.experiment.id },
      body: { baseUpdatedAt: rec.draft?.updatedAt, factCheckSources: rec.draft?.factCheckSources },
    });
    assert.equal(saved2.status, 200);
    assert.equal(saved2.body.experiment.factCheckSources, 'Typed during save');

    const dB = store.drawRandomWinner(ce.experiment.id);
    assert.equal(dB.ok, true);
    if (!dB.ok) return;
    assert.equal(dB.experiment.savedFormatId, undefined);
    const saveB = store.saveAsFormat(ce.experiment.id, { name: 'Format B' });
    assert.equal(saveB.ok, true);
    if (!saveB.ok) return;
    assert.notEqual(saveB.format.id, saveA.format.id);
    const allFmts = store.getState().formats;
    assert.equal(allFmts.find((f) => f.id === saveA.format.id)?.name, 'Format A');
    assert.equal(allFmts.find((f) => f.id === saveA.format.id)?.resultsNote, 'Keep me');

    // (C3) Reject >20 proposals with 400 (never slice silently)
    const many = Array.from({ length: 21 }, (_, i) => ({ id: `p${i}`, formatName: `F${i}`, topic: `Topic ${i}`, durationSec: 68, pieces: {} }));
    const tooMany = await call('PUT /api/format-explorer/experiments/:id', { params: { id: ce.experiment.id }, body: { proposals: many } });
    assert.equal(tooMany.status, 400);

    // (B2) Incompatible state.json schema (formats as object or version 2) fails closed 500 without touching file
    const statePath = path.join(dir, 'format-explorer', 'state.json');
    for (const badContent of [
      JSON.stringify({ version: 1, experiments: [], formats: { 'FE-001': {} }, runs: [] }),
      JSON.stringify({ version: 2, experiments: [], formats: [], runs: [] }),
    ]) {
      fs.writeFileSync(statePath, badContent, 'utf8');
      assert.equal((await call('GET /api/format-explorer/state')).status, 500);
      assert.equal((await call('POST /api/format-explorer/experiments', { body: {} })).status, 500);
      assert.equal(fs.readFileSync(statePath, 'utf8'), badContent);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
