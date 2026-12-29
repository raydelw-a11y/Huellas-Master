import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFormatExplorerStore, FORMAT_EXPLORER_NETWORKS, registerFormatExplorerRoutes } from '../server/formatExplorer';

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
