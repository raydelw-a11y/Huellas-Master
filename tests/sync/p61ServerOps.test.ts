// P6.1 (final-plan.md §2.6, §4.3, §4.9, P6.1): server-side client ops tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashValue } from '../../src/sync/core/canonical';
import { DocStore } from '../../server/docStore/store';
import { DocBackups } from '../../server/docBackups';
import { registerDocRoutes } from '../../server/docRoutes';
import {
  AutoVsUserGuard,
  CATCH_UP_MAX_BYTES,
  buildCatchUp,
  buildStoredDiffs,
} from '../../server/docStore/p61Ops';
import type { SyncFlags } from '../../server/docStore/flags';
import { DEFAULT_OPERATIONAL_HEADER_CORE } from '../../src/utils/operationalHeader';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hm-p61-'));
}

function makeDoc(over: Record<string, unknown> = {}) {
  return {
    id: 'doc-a',
    title: 'Roma',
    topic: 'Roma antigua',
    downloadFolderName: 'Roma_Folder',
    flowVideoEngine: 'HYBRID_PEOPLE_OMNI_REST_LOWER',
    operationalHeader: DEFAULT_OPERATIONAL_HEADER_CORE,
    rawClipsText: 'Image 1: harbor at dawn.\nClip 1: slow pan across harbor.\nImage 2: market square.\nClip 2: steady shot.\n',
    rawReferencePrompts: 'Ref 1: ancient harbor.',
    masterAudioUrl: 'tts-files/voice-doc-a.mp3',
    promptConfig: {
      TEMA_VIDEO: 'Roma antigua',
      DURACION_CLIP_1: '6',
    },
    clip1DurationSeconds: 6,
    references: [
      { id: 'ref-1', tag: '@harbor', description: 'Ancient harbor' },
      { id: 'ref-2', tag: '@market', description: 'Roman market' },
    ],
    clips: [
      {
        id: 'doc-a-clip-1',
        clipNumber: 1,
        timeRange: '00:00 - 00:06',
        imagePrompt: 'Image 1: harbor at dawn.',
        videoPrompt: 'Clip 1: slow pan across harbor.',
        reviewedForEditor: false,
      },
      {
        id: 'doc-a-clip-2',
        clipNumber: 2,
        timeRange: '00:06 - 00:14',
        imagePrompt: 'Image 2: market square.',
        videoPrompt: 'Clip 2: steady shot.',
        narrationSegment: 'Vieja voz',
        reviewedForEditor: false,
      },
    ],
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...over,
  };
}

async function makeEnv(opts: {
  docs?: Array<Record<string, unknown>>;
  autoVsUser?: 'off' | 'log' | 'enforce';
  beforeCommit?: (draft: any, cur: any, ctx: any) => { doc: any; notes?: string[] };
} = {}) {
  const dir = makeTempDir();
  let clock = Date.parse('2026-12-29T12:00:00.000Z');
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const flags: SyncFlags = { docStore: 'on', storeWrites: 'on', autoVsUser: opts.autoVsUser ?? 'enforce' };
  const projectionPath = path.join(dir, 'live.json');
  const foreignDir = path.join(dir, 'foreign');
  const trackedPath = path.join(dir, 'tracked.json');
  const seedDocs = opts.docs ?? [
    makeDoc(),
    makeDoc({
      id: 'doc-b',
      title: 'Grecia',
      topic: 'Grecia clásica',
      downloadFolderName: 'Grecia_Folder',
      masterAudioUrl: 'tts-files/voice-doc-b.mp3',
      docGraphicsDesign: {
        id: 'custom-b',
        palette: 'gold',
        textFont: 'Cinzel',
        nameFont: 'Cinzel',
        look: { captionAnimation: 'pop', titleAnimation: 'fade' },
        editedAt: 1000,
      },
      clips: [
        {
          id: 'doc-b-clip-1',
          clipNumber: 1,
          timeRange: '00:00 - 00:06',
          imagePrompt: 'Image 1: temple.',
          videoPrompt: 'Clip 1: dolly in.',
          videoSavedFileName: '01_Grecia_Unique_Shot.mp4',
        },
        {
          id: 'doc-b-clip-2',
          clipNumber: 2,
          timeRange: '00:06 - 00:14',
          imagePrompt: 'Image 2: marble.',
          videoPrompt: 'Clip 2: static.',
          videoSavedFileName: '02_Create_an_image_in_16_Broll_4K.mp4',
        },
      ],
    }),
  ];
  fs.writeFileSync(trackedPath, JSON.stringify(seedDocs, null, 2));
  const store = new DocStore({
    storeDir: path.join(dir, 'store'),
    projectionPath,
    foreignDir,
    now,
    log: () => {},
    timers: false,
    checkpointOptions: { sleep: () => {}, retryDelayMs: 0 },
    ballastBytes: 64 * 1024,
    beforeCommit: opts.beforeCommit,
  });
  store.boot({ readTrackedText: () => fs.readFileSync(trackedPath, 'utf8'), legacyRevision: clock - 5000 });
  store.buildIndex();

  const live = {
    storeOn: true,
    outcome: 'on',
    store,
    applyWritesFlag: () => {},
    undeleteDoc: () => ({ httpStatus: 404, body: { ok: false } }),
    afterDirectCommit: () => {},
    docsHealth: () => ({}),
    notSaved: () => ({ entries: () => [] }),
    alerts: () => [],
    status: () => ({}),
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  registerDocRoutes(app, {
    live,
    isLocal: () => true,
    storeRoot: path.join(dir, 'root'),
    docBackups: new DocBackups(path.join(dir, 'backups')),
    namedBackupLabel: (r) => String(r || 'test'),
    tombstonesText: () => '[]',
    legacyBackup: () => ({ file: '', docs: 0, health: {} }),
    legacyUndelete: () => ({ httpStatus: 404, body: { ok: false } }),
    flagsReader: { read: () => flags },
    legacyMergers: {
      mergeClips: (incoming, currentDoc) => {
        if (!Array.isArray(incoming)) return currentDoc.clips;
        const curByNum = new Map<number, any>();
        for (const c of Array.isArray(currentDoc.clips) ? currentDoc.clips : []) {
          curByNum.set(Number(c.clipNumber), c);
        }
        return incoming.map((inc: any) => {
          const cur = curByNum.get(Number(inc?.clipNumber));
          if (!cur) return inc;
          // Mirror server.ts manual reframe rule: newer reframeUpdatedAt wins
          if (Number(cur.reframeUpdatedAt || 0) > Number(inc?.reframeUpdatedAt || 0)) {
            return {
              ...inc,
              reframe9x16Mode: cur.reframe9x16Mode,
              reframeFocusXStart: cur.reframeFocusXStart,
              reframeFocusXEnd: cur.reframeFocusXEnd,
              reframeFocusY: cur.reframeFocusY,
              userReframed9x16: cur.userReframed9x16,
              reframeUpdatedAt: cur.reframeUpdatedAt,
            };
          }
          return inc;
        });
      },
    },
    autoVsUserGuard: new AutoVsUserGuard(),
    now,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const req = async (method: string, urlPath: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  let seqByClient = new Map<string, number>();
  const tx = (docId: string, clientId: string, groups: any[], extra: Record<string, unknown> = {}) => {
    const seq = (seqByClient.get(clientId) ?? 0) + 1;
    seqByClient.set(clientId, seq);
    return req('POST', `/api/docs/${docId}/tx`, {
      txId: `tx-${clientId}-${seq}-${Math.random().toString(36).slice(2, 6)}`,
      clientId,
      clientSeq: seq,
      groups,
      ...extra,
    });
  };

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        store.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
        resolve();
      });
    });

  return { store, flags, now, advance, req, tx, close };
}

test('P6.1: lock rejection, unlock requires intent.unlock, and needs-intent on protected text', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  // Set long protected voiceover and lock doc
  env.store.commitDocOps(
    'doc-a',
    [
      { k: 'set', p: ['voiceoverScript'], pv: undefined, nv: 'v'.repeat(120) },
      { k: 'set', p: ['promptConfig', 'PRODUCTION_LOCKED'], pv: undefined, nv: 'YES' },
    ],
    { origin: { kind: 'server', src: 'test' } },
    { mode: 'force' }
  );

  const r1 = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.videoPrompt', value: 'hacked' }] },
    { prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.PRODUCTION_LOCKED', value: 'NO' }] },
  ]);
  assert.deepEqual(r1.body.results[0].reasons, ['locked']);
  assert.deepEqual(r1.body.results[1].reasons, ['locked']);

  const r2 = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      intent: { unlock: true },
      ops: [{ op: 'set', path: 'promptConfig.PRODUCTION_LOCKED', value: 'NO' }],
    },
    { prevCurrent: true, ops: [{ op: 'set', path: 'voiceoverScript', value: '' }] },
  ]);
  assert.equal(r2.body.results[0].status, 'applied');
  assert.deepEqual(r2.body.results[1].reasons, ['needs-intent']);

  const r3 = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      intent: { clear: ['voiceoverScript'] },
      ops: [{ op: 'set', path: 'voiceoverScript', value: '' }],
    },
  ]);
  assert.equal(r3.body.results[0].status, 'applied');
});

test('P6.1: mirror derivation, numeric DURACION_CLIP_1, mirror-mismatch, and title never mirrors downloadFolderName', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const r1 = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'Roma imperial' }] },
    { prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.DURACION_CLIP_1', value: '8' }] },
    { prevCurrent: true, ops: [{ op: 'set', path: 'title', value: 'Nuevo Título' }] },
  ]);
  assert.equal(r1.body.results[0].status, 'applied');
  assert.equal(r1.body.results[1].status, 'applied');
  assert.equal(r1.body.results[2].status, 'applied');
  const d = env.store.peek('doc-a') as any;
  assert.equal(d.promptConfig.TEMA_VIDEO, 'Roma imperial');
  assert.equal(d.clip1DurationSeconds, 8);
  assert.equal(d.downloadFolderName, 'Roma_Folder', 'title must never mirror downloadFolderName');

  const mismatch = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      ops: [
        { op: 'set', path: 'topic', value: 'A' },
        { op: 'set', path: 'promptConfig.TEMA_VIDEO', value: 'B' },
      ],
    },
  ]);
  assert.deepEqual(mismatch.body.results[0].reasons, ['mirror-mismatch']);
});

test('P6.1: legacy stamps and Flow engine derivation', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const r1 = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.CAPTION_FONT_SIZE', value: '42' }] },
    { prevCurrent: true, ops: [{ op: 'set', path: 'pinnedComment', value: 'Hola' }] },
    { prevCurrent: true, ops: [{ op: 'set', path: 'flowVideoEngine', value: 'VEO_3_1_LITE_LOWER_PRIORITY' }] },
  ]);
  assert.equal(r1.body.results[0].status, 'applied');
  assert.equal(r1.body.results[1].status, 'applied');
  assert.equal(r1.body.results[2].status, 'applied');

  const d1 = env.store.peek('doc-a') as any;
  assert.ok(Number(d1.promptConfig.CAPTION_SETTINGS_UPDATED_AT) > 0);
  assert.equal(d1.promptConfig.FIELD_CLEARED_AT_pinnedComment, '0');
  assert.equal(d1.clips[0].flowClipEngine, 'VEO_3_1_LITE_LOWER_PRIORITY');
  assert.match(d1.clips[0].videoPrompt, /\[Model: Veo 3\.1 - Lite \[Lower Priority\]\]/);
  assert.match(d1.operationalHeader, /Use Veo 3\.1 - Lite \[Lower Priority\] exclusively for 100%/i);

  // Switch engine again across MULTIPLE clips that already have [Model: ...] (regression for /g lastIndex bug)
  const r1b = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'flowVideoEngine', value: 'OMNI_1_1_FLASH' }] },
  ]);
  assert.equal(r1b.body.results[0].status, 'applied');
  const d1b = env.store.peek('doc-a') as any;
  for (const c of d1b.clips) {
    const matches = String(c.videoPrompt).match(/\[Model:/gi) || [];
    assert.equal(matches.length, 1, `expected single [Model:] tag on clip ${c.clipNumber}, got: ${c.videoPrompt}`);
    assert.match(c.videoPrompt, /\[Model: Omni 1\.2 Flash\]/);
  }

  // Clearing a tombstoned field stamps FIELD_CLEARED_AT_<f>
  const r2 = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'pinnedComment', value: '' }] },
    {
      prevCurrent: true,
      intent: { stage1Clear: true },
      ops: [{ op: 'set', path: 'sectionsStructure', value: '' }],
    },
  ]);
  assert.equal(r2.body.results[0].status, 'applied');
  assert.equal(r2.body.results[1].status, 'applied');
  const d2 = env.store.peek('doc-a') as any;
  assert.ok(Number(d2.promptConfig.FIELD_CLEARED_AT_pinnedComment) > 0);
  assert.ok(Number(d2.promptConfig.STAGE1_CLEARED_AT) > 0);

  // Authored prompt change stamps PROMPTS_RESTORED_AT
  const r3 = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.videoPrompt', value: 'Clip 1: new camera glide.' }] },
  ]);
  assert.equal(r3.body.results[0].status, 'applied');
  const d3 = env.store.peek('doc-a') as any;
  assert.ok(Number(d3.promptConfig.PROMPTS_RESTORED_AT) > 0);
  assert.equal(d3.promptConfig.FIELD_CLEARED_AT_rawClipsText, '0');
});

test('P6.1: cross-doc ownership rejects foreign clip id/file, voice, design, and folder; ignores positional B-roll', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const foreignVoice = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'masterAudioUrl', value: 'tts-files/voice-doc-b.mp3' }] },
  ]);
  assert.deepEqual(foreignVoice.body.results[0].reasons, ['foreign-voice']);

  const foreignFolder = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'downloadFolderName', value: 'grecia_folder' }] },
  ]);
  assert.deepEqual(foreignFolder.body.results[0].reasons, ['foreign-folder']);

  const dupDesign = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      ops: [
        {
          op: 'set',
          path: 'docGraphicsDesign',
          value: (env.store.peek('doc-b') as any).docGraphicsDesign,
        },
      ],
    },
  ]);
  assert.deepEqual(dupDesign.body.results[0].reasons, ['duplicate-design']);

  const foreignClipId = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.id', value: 'doc-b-clip-1' }] },
  ]);
  assert.deepEqual(foreignClipId.body.results[0].reasons, ['foreign-clip']);

  const foreignClipFile = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'clips#1.videoSavedFileName', value: '01_Grecia_Unique_Shot.mp4' }] },
  ]);
  assert.deepEqual(foreignClipFile.body.results[0].reasons, ['foreign-clip']);

  // Positional B-Roll name alone is allowed
  const brollOk = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      ops: [{ op: 'set', path: 'clips#2.videoSavedFileName', value: '02_Create_an_image_in_16_Broll_4K.mp4' }],
    },
  ]);
  assert.equal(brollOk.body.results[0].status, 'applied');
});

test('P6.1: legacySet preserves clips changed after srcRev and keeps newer manual 9:16 reframe', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const srcRev = env.store.getDoc('doc-a')!.rev;
  const staleClips = structuredClone((env.store.peek('doc-a') as any).clips);

  // Another writer updates clip 2's narration AND clip 1's manual reframe after srcRev
  env.store.commitDocOps(
    'doc-a',
    [
      { k: 'set', p: ['clips', { n: 2, occ: 0 }, 'narrationSegment'], pv: undefined, nv: 'Nueva voz del agente' },
      { k: 'set', p: ['clips', { n: 1, occ: 0 }, 'reframe9x16Mode'], pv: undefined, nv: 'manual' },
      { k: 'set', p: ['clips', { n: 1, occ: 0 }, 'reframeFocusXStart'], pv: undefined, nv: 77 },
      { k: 'set', p: ['clips', { n: 1, occ: 0 }, 'reframeUpdatedAt'], pv: undefined, nv: 5000 },
    ],
    { origin: { kind: 'agent', src: 'agent:claude' } },
    { mode: 'force' }
  );

  // Stale tab marks clip 1 reviewedForEditor via legacySet from srcRev
  staleClips[0].reviewedForEditor = true;
  staleClips[0].reframeFocusXStart = 20;
  staleClips[0].reframeUpdatedAt = 1000;
  staleClips[1].narrationSegment = 'Vieja voz';

  const r = await env.tx('doc-a', 'tab-1', [
    {
      src: 'user',
      ops: [{ op: 'legacySet', path: 'clips', srcRev, value: staleClips }],
    },
  ]);
  assert.equal(r.body.results[0].status, 'applied', JSON.stringify(r.body));
  assert.ok(
    Array.isArray(r.body.stored) && r.body.stored.some((s: any) => s.path?.[0] === 'clips'),
    'stored must report legacySet merge/stale-echo adjustments'
  );
  const d = env.store.peek('doc-a') as any;
  assert.equal(d.clips[0].reviewedForEditor, true, 'user edit applied');
  assert.equal(d.clips[0].reframeFocusXStart, 77, 'newer manual reframe survived');
  assert.equal(d.clips[1].narrationSegment, 'Nueva voz del agente', 'agent edit after srcRev survived');
});

test('P6.1 R6d: legacySet clip edit on locked Video-30-shaped doc (no engine tags) passes and touches nothing frozen', async (t) => {
  const env = await makeEnv({
    docs: [
      makeDoc({
        id: 'doc-v30',
        promptConfig: { PRODUCTION_LOCKED: 'YES', PRODUCTION_LOCK_AT: '1000' },
        clips: [
          {
            id: 'v30-c1',
            clipNumber: 1,
            timeRange: '00:00 - 00:06',
            imagePrompt: 'Image 1: Louvre stone wall.',
            // Intentionally NO [Model: ...] tag in stored doc
            videoPrompt: 'Clip 1: slow dolly along the Louvre wall.',
            reviewedForEditor: false,
          },
        ],
      }),
    ],
  });
  t.after(env.close);

  const srcRev = env.store.getDoc('doc-v30')!.rev;
  const payload = structuredClone((env.store.peek('doc-v30') as any).clips);
  payload[0].reviewedForEditor = true;

  const r = await env.tx('doc-v30', 'tab-mac', [
    {
      src: 'user',
      ops: [{ op: 'legacySet', path: 'clips', srcRev, value: payload }],
    },
  ]);
  assert.equal(r.body.results[0].status, 'applied', JSON.stringify(r.body));
  const stored = env.store.peek('doc-v30') as any;
  assert.equal(stored.clips[0].reviewedForEditor, true);
  assert.equal(stored.clips[0].videoPrompt, 'Clip 1: slow dolly along the Louvre wall.', 'frozen prompt unchanged');
});

test('P6.1: auto-over-user membership blocks fresh-id reference recreation after ingested _k.u deletion until source changes', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  // Simulate GitHub Pages _k.u user deletion of ref-2 from another lineage ('pages:iphone')
  env.store.commitDocOps(
    'doc-a',
    [
      {
        k: 'remove',
        p: ['references', { id: 'ref-2' }],
        pv: { id: 'ref-2', tag: '@market', description: 'Roman market' },
        nv: undefined,
      },
    ],
    { origin: { kind: 'github-pull', src: 'user', lin: 'pages:iphone' } },
    { mode: 'force' }
  );

  // Fresh Mac tab's auto-parse tries to re-create ref-2 with a BRAND-NEW id
  const blocked = await env.tx('doc-a', 'mac-fresh', [
    {
      src: 'auto:ref-parse',
      sources: [['rawReferencePrompts']],
      prevCurrent: true,
      ops: [
        {
          op: 'set',
          path: ['references', { id: `ref-${Date.now()}-9` }],
          value: { id: `ref-${Date.now()}-9`, tag: '@market', description: 'Roman market' },
        },
      ],
    },
  ]);
  assert.deepEqual(blocked.body.results[0].reasons, ['auto-over-user'], JSON.stringify(blocked.body));

  // Editing a leaf field on an existing untouched reference card is NOT a membership change
  const leafOk = await env.tx('doc-a', 'mac-fresh', [
    {
      src: 'auto:ref-note',
      prevCurrent: true,
      ops: [{ op: 'set', path: ['references', { id: 'ref-1' }, 'description'], value: 'Updated harbor note' }],
    },
  ]);
  assert.equal(leafOk.body.results[0].status, 'applied', JSON.stringify(leafOk.body));

  // In log mode, autoVsUser logs without rejecting
  env.flags.autoVsUser = 'log';
  const logged = await env.tx('doc-a', 'mac-fresh', [
    {
      src: 'auto:ref-parse',
      sources: [['rawReferencePrompts']],
      prevCurrent: true,
      ops: [
        {
          op: 'set',
          path: ['references', { id: 'ref-logged-1' }],
          value: { id: 'ref-logged-1', tag: '@market', description: 'Roman market' },
        },
      ],
    },
  ]);
  assert.equal(logged.body.results[0].status, 'applied');

  // Switch back to enforce: changing rawReferencePrompts after the deletion unblocks auto-parse
  env.flags.autoVsUser = 'enforce';
  env.store.commitDocOps(
    'doc-a',
    [{ k: 'set', p: ['rawReferencePrompts'], pv: 'Ref 1: ancient harbor.', nv: 'Ref 1: harbor. Ref 2: forum.' }],
    { origin: { kind: 'tab', src: 'user', lin: 'pages:iphone' } },
    { mode: 'force' }
  );

  const allowed = await env.tx('doc-a', 'mac-fresh', [
    {
      src: 'auto:ref-parse',
      sources: [['rawReferencePrompts']],
      prevCurrent: true,
      ops: [
        {
          op: 'set',
          path: ['references', { id: 'ref-fresh-after-source' }],
          value: { id: 'ref-fresh-after-source', tag: '@forum', description: 'Roman forum' },
        },
      ],
    },
  ]);
  assert.equal(allowed.body.results[0].status, 'applied', JSON.stringify(allowed.body));
});

test('P6.1: auto-loop trips on alternating auto:* writes from 2 lineages and blocks for 1 hour', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  let tripped = false;
  for (let i = 0; i < 8; i++) {
    const client = i % 2 === 0 ? 'tab-a' : 'tab-b';
    const val = i % 2 === 0 ? 'alpha' : 'beta';
    const r = await env.tx('doc-a', client, [
      {
        src: 'auto:sync',
        prevCurrent: true,
        ops: [{ op: 'set', path: 'promptConfig.AUTO_LOOP_KEY', value: val }],
      },
    ]);
    env.advance(5000);
    if (r.body.results[0].status === 'rejected' && r.body.results[0].reasons.includes('auto-loop')) {
      tripped = true;
      break;
    }
  }
  assert.equal(tripped, true, 'auto-loop should trip after >4 alternating changes from 2 lineages');

  // Still blocked 30 min later
  env.advance(30 * 60 * 1000);
  const stillBlocked = await env.tx('doc-a', 'tab-a', [
    {
      src: 'auto:sync',
      prevCurrent: true,
      ops: [{ op: 'set', path: 'promptConfig.AUTO_LOOP_KEY', value: 'gamma' }],
    },
  ]);
  assert.deepEqual(stillBlocked.body.results[0].reasons, ['auto-loop']);

  // Unblocked after 1 hour total
  env.advance(31 * 60 * 1000);
  const afterBlock = await env.tx('doc-a', 'tab-a', [
    {
      src: 'auto:sync',
      prevCurrent: true,
      ops: [{ op: 'set', path: 'promptConfig.AUTO_LOOP_KEY', value: 'delta' }],
    },
  ]);
  assert.equal(afterBlock.body.results[0].status, 'applied');
});

test('P6.1: setLine from two writers on different lines merges cleanly without conflict', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const r1 = await env.tx('doc-a', 'tab-a', [
    {
      ops: [
        {
          op: 'setLine',
          path: 'rawClipsText["Image 1"]',
          value: 'Image 1: sunlit harbor at dawn.',
          prev: 'Image 1: harbor at dawn.\n',
        },
      ],
    },
  ]);
  const r2 = await env.tx('doc-a', 'tab-b', [
    {
      ops: [
        {
          op: 'setLine',
          path: 'rawClipsText["Clip 2"]',
          value: 'Clip 2: gentle zoom in.',
          prev: 'Clip 2: steady shot.\n',
        },
      ],
    },
  ]);
  assert.equal(r1.body.results[0].status, 'applied');
  assert.equal(r2.body.results[0].status, 'applied');
  const raw = (env.store.peek('doc-a') as any).rawClipsText;
  assert.match(raw, /Image 1: sunlit harbor at dawn\./);
  assert.match(raw, /Clip 2: gentle zoom in\./);
});

test('P6.1: splice validates prevHash, afterHash, and range bounds', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const cur = (env.store.peek('doc-a') as any).topic as string;
  const badPrev = await env.tx('doc-a', 'tab-a', [
    {
      ops: [
        {
          op: 'splice',
          path: 'topic',
          prevHash: 'deadbeef',
          start: 0,
          deleteCount: 4,
          insert: 'Grecia',
        },
      ],
    },
  ]);
  assert.deepEqual(badPrev.body.results[0].reasons, ['prev']);

  const badAfter = await env.req('POST', '/api/docs/doc-a/tx', {
    txId: 'tx-splice-bad-after',
    clientId: 'tab-splice',
    clientSeq: 1,
    groups: [
      {
        ops: [
          {
            op: 'splice',
            path: 'topic',
            prevHash: hashValue(cur),
            start: 0,
            deleteCount: 4,
            insert: 'Atenas',
            afterHash: 'wronghash',
          },
        ],
      },
    ],
  });
  assert.equal(badAfter.status, 400);

  const badRange = await env.req('POST', '/api/docs/doc-a/tx', {
    txId: 'tx-splice-bad-range',
    clientId: 'tab-splice',
    clientSeq: 1,
    groups: [
      {
        ops: [
          {
            op: 'splice',
            path: 'topic',
            prevHash: hashValue(cur),
            start: 999,
            deleteCount: 1,
            insert: 'x',
          },
        ],
      },
    ],
  });
  assert.equal(badRange.status, 400);

  const expected = 'Atenas antigua';
  const ok = await env.req('POST', '/api/docs/doc-a/tx', {
    txId: 'tx-splice-ok',
    clientId: 'tab-splice',
    clientSeq: 1,
    groups: [
      {
        ops: [
          {
            op: 'splice',
            path: 'topic',
            prevHash: hashValue(cur),
            start: 0,
            deleteCount: 4,
            insert: 'Atenas',
            afterHash: hashValue(expected),
          },
        ],
      },
    ],
  });
  assert.equal(ok.body.results[0].status, 'applied', JSON.stringify(ok.body));
  assert.equal((env.store.peek('doc-a') as any).topic, expected);
});

test('P6.1: stored echoes canonicalized/rewritten values and catchUp returns delta or refetch above 2 MB', async (t) => {
  const env = await makeEnv({
    beforeCommit: (draft) => {
      if (draft.topic === 'needs-clean') {
        return { doc: { ...draft, topic: 'cleaned-by-server' }, notes: ['canon'] };
      }
      return { doc: draft };
    },
  });
  t.after(env.close);

  const baseRev = env.store.getDoc('doc-a')!.rev;
  // Another writer edits a field before tab-a sends its tx
  env.store.commitDocOps(
    'doc-a',
    [{ k: 'set', p: ['promptConfig', 'OTHER'], pv: undefined, nv: 'hello' }],
    { origin: { kind: 'agent', src: 'agent:other' } },
    { mode: 'force' }
  );

  const r = await env.tx(
    'doc-a',
    'tab-a',
    [{ prevCurrent: true, ops: [{ op: 'set', path: 'topic', value: 'needs-clean' }] }],
    { baseRev }
  );
  assert.equal(r.body.results[0].status, 'applied');
  assert.deepEqual(r.body.stored, [{ path: ['topic'], value: 'cleaned-by-server' }]);
  assert.ok(Array.isArray(r.body.catchUp) && r.body.catchUp.length >= 2);
  assert.ok(r.body.catchUp.some((c: any) => c.origin === 'agent:other'));

  // Unit check: buildStoredDiffs omits unchanged paths
  assert.deepEqual(
    buildStoredDiffs(
      [{ path: ['topic'], value: 'cleaned-by-server' }],
      { topic: 'cleaned-by-server' }
    ),
    []
  );

  // Unit check: buildCatchUp returns { refetch: true } above 2 MB cap
  const bigRes = buildCatchUp(
    () => ({
      truncated: false,
      lines: [
        {
          seq: 10,
          rev: 10,
          docId: 'doc-a',
          at: Date.now(),
          origin: { kind: 'agent', src: 'agent:big' },
          ops: [{ p: ['voiceoverScript'], k: 'set', ph: '-', nh: 'h', nv: 'z'.repeat(CATCH_UP_MAX_BYTES + 10) }],
        },
      ],
    }),
    'doc-a',
    1
  );
  assert.deepEqual(bigRes, { refetch: true });
});

// -------------------------------------------------------------------------------------------------------------------
// Skeptic P6.1 R1 — 1 dedicated regression test per finding (~/claude/autonomia/skeptic-p61.md)
// -------------------------------------------------------------------------------------------------------------------

test('Skeptic P1#1: legacySet refuses missing/invalid/future srcRev and preserves additions after srcRev', async (t) => {
  const env = await makeEnv();
  t.after(env.close);

  const srcRev = env.store.getDoc('doc-a')!.rev;
  const staleRefs = structuredClone((env.store.peek('doc-a') as any).references); // [ref-1, ref-2]

  // Another tab adds ref-3 after srcRev
  env.store.commitDocOps(
    'doc-a',
    [{ k: 'insert', p: ['references', { id: 'ref-3' }], pv: undefined, nv: { id: 'ref-3', tag: '@forum', description: 'Forum' } }],
    { origin: { kind: 'tab', src: 'user', lin: 'tab-other' } },
    { mode: 'force' }
  );

  // Missing srcRev → 400 invalid-op (ref-3 survives)
  const missingSrc = await env.req('POST', '/api/docs/doc-a/tx', {
    txId: 'tx-leg-no-srcrev',
    clientId: 'tab-stale',
    clientSeq: 1,
    groups: [{ src: 'user', ops: [{ op: 'legacySet', path: 'references', value: staleRefs }] }],
  });
  assert.equal(missingSrc.status, 400);
  assert.equal((env.store.peek('doc-a') as any).references.length, 3);

  // Future srcRev (> currentRev) → rejected ['prev'] (ref-3 survives)
  const futureSrc = await env.tx('doc-a', 'tab-stale', [
    { src: 'user', ops: [{ op: 'legacySet', path: 'references', srcRev: srcRev + 999, value: staleRefs }] },
  ]);
  assert.deepEqual(futureSrc.body.results[0].reasons, ['prev']);
  assert.equal((env.store.peek('doc-a') as any).references.length, 3);

  // Valid srcRev → stale removal of ref-3 dropped, ref-3 survives
  const withValid = await env.tx('doc-a', 'tab-stale', [
    { src: 'user', ops: [{ op: 'legacySet', path: 'references', srcRev, value: staleRefs }] },
  ]);
  assert.equal(withValid.body.results[0].status, 'noop');
  assert.equal((env.store.peek('doc-a') as any).references.length, 3);
});

test('Skeptic P1#2: auto-over-user protects manual edit even from the SAME tab or shared dot prefix', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  // User corrects title from tab-1.main
  const userEdit = await env.tx('doc-a', 'tab-1.main', [
    { src: 'user', prevCurrent: true, ops: [{ op: 'set', path: 'title', value: 'Título manual' }] },
  ]);
  assert.equal(userEdit.body.results[0].status, 'applied');

  // Auto write from the EXACT SAME clientId is blocked
  const sameTab = await env.tx('doc-a', 'tab-1.main', [
    { src: 'auto:title-sync', prevCurrent: true, ops: [{ op: 'set', path: 'title', value: 'Título automático' }] },
  ]);
  assert.deepEqual(sameTab.body.results[0].reasons, ['auto-over-user']);

  // Auto write from another client sharing the prefix before '.' is also blocked
  const samePrefix = await env.tx('doc-a', 'tab-1.worker', [
    { src: 'auto:title-sync', prevCurrent: true, ops: [{ op: 'set', path: 'title', value: 'Título automático 2' }] },
  ]);
  assert.deepEqual(samePrefix.body.results[0].reasons, ['auto-over-user']);
  assert.equal((env.store.peek('doc-a') as any).title, 'Título manual');
});

test('Skeptic P1#3: changing flowVideoEngine preserves [Model: Nano Banana 3] and swaps only video model tags', async (t) => {
  const env = await makeEnv({
    autoVsUser: 'enforce',
    docs: [
      makeDoc({
        flowVideoEngine: 'OMNI_1_1_FLASH',
        clips: [
          {
            id: 'doc-a-clip-1',
            clipNumber: 1,
            timeRange: '00:00 - 00:06',
            imagePrompt: 'Image 1: puerto.',
            videoPrompt: 'Puerto [Model: Nano Banana 3] [Model: Omni 1.2 Flash]',
          },
        ],
      }),
    ],
  });
  t.after(env.close);

  const r = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'flowVideoEngine', value: 'VEO_3_1_LITE_LOWER_PRIORITY' }] },
  ]);
  assert.equal(r.body.results[0].status, 'applied');
  const vp = (env.store.peek('doc-a') as any).clips[0].videoPrompt as string;
  assert.equal(vp, 'Puerto [Model: Nano Banana 3] [Model: Veo 3.1 - Lite [Lower Priority]]');
});

test('Skeptic P1#4: dryRun alternating auto:* requests NEVER trip auto-loop or block real writes', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  for (let i = 0; i < 8; i++) {
    const client = i % 2 === 0 ? 'tab-a' : 'tab-b';
    const val = i % 2 === 0 ? 'alpha' : 'beta';
    const r = await env.req('POST', '/api/docs/doc-a/tx', {
      txId: `dry-loop-${i}`,
      clientId: client,
      clientSeq: 1,
      dryRun: true,
      groups: [
        {
          src: 'auto:sync',
          prevCurrent: true,
          ops: [{ op: 'set', path: 'promptConfig.DRY_LOOP_KEY', value: val }],
        },
      ],
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.results[0].status, 'would-apply');
    env.advance(5000);
  }

  // Real write afterwards must succeed immediately (zero pollution from dry runs)
  const real = await env.tx('doc-a', 'tab-a', [
    {
      src: 'auto:sync',
      prevCurrent: true,
      ops: [{ op: 'set', path: 'promptConfig.DRY_LOOP_KEY', value: 'real-value' }],
    },
  ]);
  assert.equal(real.body.results[0].status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).promptConfig.DRY_LOOP_KEY, 'real-value');
});

test('Skeptic P2#1: indirect derivations stay off in log/off mode and reject diverged mirror targets in enforce', async (t) => {
  const env = await makeEnv({
    autoVsUser: 'log',
    docs: [
      makeDoc({
        topic: 'Título corregido',
        promptConfig: { TEMA_VIDEO: 'Título anterior' },
      }),
    ],
  });
  t.after(env.close);

  // With autoVsUser='log' (default today), no indirect mirror mutation runs
  const inLog = await env.tx('doc-a', 'tab-1', [
    { src: 'auto:meta', prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.TEMA_VIDEO', value: 'Título auto' }] },
  ]);
  assert.equal(inLog.body.results[0].status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).topic, 'Título corregido', 'log mode must not indirectly overwrite topic');

  // With autoVsUser='enforce', diverged mirror target is rejected with ['prev'] instead of overwritten
  env.flags.autoVsUser = 'enforce';
  const inEnforce = await env.tx('doc-a', 'tab-2', [
    { src: 'auto:meta', prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.TEMA_VIDEO', value: 'Otro auto' }] },
  ]);
  assert.equal(inEnforce.body.results[0].status, 'rejected');
  assert.deepEqual(inEnforce.body.results[0].reasons, ['prev']);
  assert.equal(inEnforce.body.results[0].conflicts[0].path, 'topic');
  assert.equal((env.store.peek('doc-a') as any).topic, 'Título corregido');
});

test('Skeptic P2#2: explicit no-op mirror contradiction (topic:"B" + TEMA_VIDEO:"A") rejects as mirror-mismatch', async (t) => {
  const env = await makeEnv({
    autoVsUser: 'enforce',
    docs: [makeDoc({ topic: 'A', promptConfig: { TEMA_VIDEO: 'A' } })],
  });
  t.after(env.close);

  const r = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      ops: [
        { op: 'set', path: 'topic', value: 'B' },
        { op: 'set', path: 'promptConfig.TEMA_VIDEO', value: 'A' },
      ],
    },
  ]);
  assert.equal(r.body.results[0].status, 'rejected');
  assert.deepEqual(r.body.results[0].reasons, ['mirror-mismatch']);
  assert.equal((env.store.peek('doc-a') as any).topic, 'A');
  assert.equal((env.store.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'A');
});

test('Skeptic P2#3: malformed tts-files URL in another doc never breaks saving voices on other docs', async (t) => {
  const env = await makeEnv({
    docs: [
      makeDoc(),
      makeDoc({ id: 'doc-malformed', masterAudioUrl: 'tts-files/avance100%.mp3', downloadFolderName: 'Other_Folder' }),
    ],
  });
  t.after(env.close);

  const r = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'masterAudioUrl', value: 'tts-files/voice-doc-a-v2.mp3' }] },
  ]);
  assert.equal(r.status, 200);
  assert.equal(r.body.results[0].status, 'applied');
  assert.equal((env.store.peek('doc-a') as any).masterAudioUrl, 'tts-files/voice-doc-a-v2.mp3');
});

// -------------------------------------------------------------------------------------------------------------------
// Skeptic P6.1 R2 — 1 dedicated regression test per finding (~/claude/autonomia/skeptic-p61-2.md)
// -------------------------------------------------------------------------------------------------------------------

test('Skeptic R2 P1#1: auto-over-user ignores unrelated spoofed sources (thumbnailTextOverlay cannot bypass publishTitle)', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  const u = await env.tx('doc-a', 'tab-user', [
    { src: 'user', prevCurrent: true, ops: [{ op: 'set', path: 'publishTitle', value: 'Título manual aprobado' }] },
  ]);
  assert.equal(u.body.results[0].status, 'applied');

  // An unrelated field changes afterwards
  await env.tx('doc-a', 'tab-other', [
    { src: 'user', prevCurrent: true, ops: [{ op: 'set', path: 'thumbnailTextOverlay', value: 'NUEVO TEXTO' }] },
  ]);

  const blocked = await env.tx('doc-a', 'tab-auto', [
    {
      src: 'auto:seo',
      sources: [['thumbnailTextOverlay']],
      prevCurrent: true,
      ops: [{ op: 'set', path: 'publishTitle', value: 'Título automático' }],
    },
  ]);
  assert.equal(blocked.body.results[0].status, 'rejected');
  assert.deepEqual(blocked.body.results[0].reasons, ['auto-over-user']);
  assert.equal((env.store.peek('doc-a') as any).publishTitle, 'Título manual aprobado');
});

test('Skeptic R2 P1#2: forced user write preserves origin.src="user" with forced:true and stays protected', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  const forcedUser = await env.tx('doc-a', 'tab-1', [
    { src: 'user', force: true, ops: [{ op: 'set', path: 'title', value: 'Título forzado manual' }] },
  ]);
  assert.equal(forcedUser.body.results[0].status, 'applied');

  const h = env.store.history('doc-a', { path: ['title'], limit: 1 });
  assert.equal(h[0].origin.src, 'user');
  assert.equal(h[0].origin.forced, true);

  const autoAttempt = await env.tx('doc-a', 'tab-2', [
    { src: 'auto:title', prevCurrent: true, ops: [{ op: 'set', path: 'title', value: 'Pisado por auto' }] },
  ]);
  assert.equal(autoAttempt.body.results[0].status, 'rejected');
  assert.deepEqual(autoAttempt.body.results[0].reasons, ['auto-over-user']);
  assert.equal((env.store.peek('doc-a') as any).title, 'Título forzado manual');
});

test('Skeptic R2 P1#3: mirror derivation never resurrects a deliberately cleared mirror target', async (t) => {
  const env = await makeEnv({
    autoVsUser: 'enforce',
    docs: [makeDoc({ topic: 'Título original', promptConfig: { TEMA_VIDEO: 'Título anterior' } })],
  });
  t.after(env.close);

  // Deliberately clear topic (without touching TEMA_VIDEO)
  env.store.commitDocOps(
    'doc-a',
    [{ k: 'set', p: ['topic'], pv: 'Título original', nv: '' }],
    { origin: { kind: 'tab', src: 'user', lin: 'tab-user' } },
    { mode: 'force' }
  );
  assert.equal((env.store.peek('doc-a') as any).topic, '');

  // Auto update to TEMA_VIDEO must NOT resurrect cleared topic
  const r = await env.tx('doc-a', 'tab-auto', [
    { src: 'auto:meta', prevCurrent: true, ops: [{ op: 'set', path: 'promptConfig.TEMA_VIDEO', value: 'Título revivido' }] },
  ]);
  assert.equal(r.body.results[0].status, 'rejected');
  assert.deepEqual(r.body.results[0].reasons, ['prev']);
  assert.equal(r.body.results[0].conflicts[0].path, 'topic');
  assert.equal((env.store.peek('doc-a') as any).topic, '');
});

test('Skeptic R2 P1#4: auto:* removing a keyed element is blocked when user recently edited its descendant field', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  const editDesc = await env.tx('doc-a', 'tab-user', [
    {
      src: 'user',
      prevCurrent: true,
      ops: [{ op: 'set', path: ['references', { id: 'ref-1' }, 'description'], value: 'Descripción manual corregida' }],
    },
  ]);
  assert.equal(editDesc.body.results[0].status, 'applied');

  const removeEl = await env.tx('doc-a', 'tab-auto', [
    {
      src: 'auto:ref-sync',
      prevCurrent: true,
      ops: [{ op: 'del', path: ['references', { id: 'ref-1' }] }],
    },
  ]);
  assert.equal(removeEl.body.results[0].status, 'rejected');
  assert.deepEqual(removeEl.body.results[0].reasons, ['auto-over-user']);
  assert.equal(
    (env.store.peek('doc-a') as any).references.find((r: any) => r.id === 'ref-1')?.description,
    'Descripción manual corregida'
  );
});

test('Skeptic R2 P2#1: cross-doc foreign-folder only logs in log/off mode and rejects in enforce', async (t) => {
  const env = await makeEnv({ autoVsUser: 'log' });
  t.after(env.close);

  const inLog = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'downloadFolderName', value: 'Grecia_Folder' }] },
  ]);
  assert.equal(inLog.body.results[0].status, 'applied', 'log mode must not reject foreign-folder');
  assert.equal((env.store.peek('doc-a') as any).downloadFolderName, 'Grecia_Folder');

  // Switch back to distinct folder, then enforce mode rejects duplicate
  await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'downloadFolderName', value: 'Roma_Folder' }] },
  ]);
  env.flags.autoVsUser = 'enforce';
  const inEnforce = await env.tx('doc-a', 'tab-1', [
    { prevCurrent: true, ops: [{ op: 'set', path: 'downloadFolderName', value: 'Grecia_Folder' }] },
  ]);
  assert.equal(inEnforce.body.results[0].status, 'rejected');
  assert.deepEqual(inEnforce.body.results[0].reasons, ['foreign-folder']);
});

test('Skeptic R2 P2#2: splice on clip videoPrompt syncs rawClipsText and promptUpdatedAt like set', async (t) => {
  const env = await makeEnv({ autoVsUser: 'enforce' });
  t.after(env.close);

  const vp = (env.store.peek('doc-a') as any).clips[1].videoPrompt as string; // 'Clip 2: steady shot.'
  const start = vp.indexOf('steady');
  assert.ok(start >= 0);
  const r = await env.tx('doc-a', 'tab-1', [
    {
      ops: [
        {
          op: 'splice',
          path: 'clips#2.videoPrompt',
          prevHash: hashValue(vp),
          start,
          deleteCount: 'steady'.length,
          insert: 'gliding',
        },
      ],
    },
  ]);
  assert.equal(r.body.results[0].status, 'applied', JSON.stringify(r.body));
  const d = env.store.peek('doc-a') as any;
  assert.equal(d.clips[1].videoPrompt, 'Clip 2: gliding shot.');
  assert.match(d.rawClipsText, /Clip 2: gliding shot\./, 'rawClipsText must stay in sync after splice');
  assert.ok(Number(d.clips[1].promptUpdatedAt) > 0, 'promptUpdatedAt updated after splice');
});

test('Skeptic R2 P2#3: explicit no-op splice mirror contradiction (topic:"B" + splice A->A on TEMA_VIDEO) rejects mirror-mismatch', async (t) => {
  const env = await makeEnv({
    autoVsUser: 'enforce',
    docs: [makeDoc({ topic: 'A', promptConfig: { TEMA_VIDEO: 'A' } })],
  });
  t.after(env.close);

  const r = await env.tx('doc-a', 'tab-1', [
    {
      prevCurrent: true,
      ops: [
        { op: 'set', path: 'topic', value: 'B' },
        {
          op: 'splice',
          path: 'promptConfig.TEMA_VIDEO',
          prevHash: hashValue('A'),
          start: 0,
          deleteCount: 1,
          insert: 'A',
        },
      ],
    },
  ]);
  assert.equal(r.body.results[0].status, 'rejected');
  assert.deepEqual(r.body.results[0].reasons, ['mirror-mismatch']);
  assert.equal((env.store.peek('doc-a') as any).topic, 'A');
  assert.equal((env.store.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'A');
});
