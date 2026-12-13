/**
 * Test fixture for LiveDocs (P1.3 Set 2): a temp checkout (tracked file, docs/data mirror, data/live, config.json), a
 * temp store root and the stub server deps (guards, canonicalizer, push counter, request context). Each `make()` is
 * one server process: its own DocTombstones and DocBackups read from disk, sharing the fake clock. Not a test file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { setNoSyncRoot } from '../../server/docStore/fsx.ts';
import { DocStore } from '../../server/docStore/store.ts';
import { gitBlobSha } from '../../server/docStore/projection.ts';
import { LiveDocs, type GuardStep, type LiveDocsDeps } from '../../server/docStore/liveDocs.ts';
import { DocTombstones } from '../../server/docTombstones.ts';
import { DocBackups } from '../../server/docBackups.ts';
import type { RequestCtx } from '../../server/docStore/origin.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

// The temp roots this kit created are removed when the test process ends (only those).
const createdRoots: string[] = [];
process.on('exit', () => {
  for (const r of createdRoots) {
    try {
      fs.rmSync(r, { recursive: true, force: true });
    } catch {}
  }
});

export function sampleDocs(): any[] {
  return [
    {
      id: 'doc-a',
      title: 'Video A',
      topic: 'Roma',
      updatedAt: '2026-12-12T10:00:00.000Z',
      operationalHeader: 'HEADER A',
      promptConfig: { TEMA_VIDEO: 'Roma', PRODUCTION_LOCKED: 'NO' },
      clips: [
        { id: 'clip-1-a', clipNumber: 1, videoPrompt: 'Clip 1: a' },
        { id: 'clip-2-a', clipNumber: 2, videoPrompt: 'Clip 2: b' },
      ],
    },
    {
      id: 'doc-b',
      title: 'Video B',
      topic: 'Paris',
      updatedAt: '2026-12-11T10:00:00.000Z',
      operationalHeader: 'HEADER B use nano banana 3',
      promptConfig: { TEMA_VIDEO: 'Paris' },
      clips: [{ id: 'clip-1-b', clipNumber: 1, videoPrompt: 'Clip 1: p' }],
    },
    {
      id: 'doc-c',
      title: 'Video C',
      topic: 'Lima',
      updatedAt: '2026-12-10T10:00:00.000Z',
      promptConfig: {},
      clips: [],
    },
  ];
}

export function stripTransient(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  let out = doc;
  for (const k of Object.keys(doc)) {
    if (!k.startsWith('_')) continue;
    if (out === doc) out = { ...doc };
    delete out[k];
  }
  return out;
}

/** The casing rule as the server's canonicalizer applies it: only to a header or rawClipsText the writer changed. */
export function canonicalizeCasing(doc: any, base: any) {
  const fix = (s: unknown) => (typeof s === 'string' ? s.replace(/\buse nano banana (?:2\.1|3)\b/g, 'use Nano Banana 3') : s);
  if (doc.operationalHeader !== base?.operationalHeader) doc.operationalHeader = fix(doc.operationalHeader);
  if (doc.rawClipsText !== base?.rawClipsText && doc.rawClipsText) doc.rawClipsText = fix(doc.rawClipsText);
}

export interface Fixture {
  root: string;
  checkout: string;
  storeRoot: string;
  storeDir: string;
  trackedFile: string;
  mirrorFile: string;
  liveFile: string;
  configFile: string;
  clock: { t: number };
  logs: string[];
  notified: string[];
  sleeps: number[];
  pushes: { n: number };
  ctx: { current?: RequestCtx };
  gitBlobs: Record<string, string | null>;
  setConfig(sync: Record<string, unknown> | null | string): void;
  writeTracked(docs: any[], opts?: { mirror?: boolean; mtimeMs?: number }): void;
  make(extra?: Partial<LiveDocsDeps>): LiveDocs;
  tombstones(): DocTombstones;
  backups(): DocBackups;
  readMeta(): any;
  advance(ms: number): void;
}

export function fixture(opts: { docs?: any[]; config?: Record<string, unknown> | null; isMainCheckout?: boolean } = {}): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-livedocs-'));
  createdRoots.push(root);
  // Logic tests, not durability tests: no F_FULLFSYNC under the temp root (the Mac is often busy).
  setNoSyncRoot(root);
  const checkout = path.join(root, 'checkout');
  const storeRoot = path.join(root, 'store-root');
  const storeDir = path.join(storeRoot, 'doc-store');
  const trackedFile = path.join(checkout, 'data', 'documentaries.json');
  const mirrorFile = path.join(checkout, 'docs', 'data', 'documentaries.json');
  const liveFile = path.join(checkout, 'data', 'live', 'documentaries.json');
  const configFile = path.join(checkout, 'data', 'config.json');
  fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
  fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
  const logs: string[] = [];
  const notified: string[] = [];
  const sleeps: number[] = [];
  const pushes = { n: 0 };
  const ctx: { current?: RequestCtx } = {};
  const gitBlobs: Record<string, string | null> = {};

  const f: Fixture = {
    root,
    checkout,
    storeRoot,
    storeDir,
    trackedFile,
    mirrorFile,
    liveFile,
    configFile,
    clock,
    logs,
    notified,
    sleeps,
    pushes,
    ctx,
    gitBlobs,
    setConfig(sync) {
      if (sync === null) {
        try {
          fs.unlinkSync(configFile);
        } catch {}
        return;
      }
      const text = typeof sync === 'string' ? sync : JSON.stringify({ otherSetting: 1, sync });
      fs.writeFileSync(configFile, text);
      // A new stamp even within the same millisecond (the flags reader caches by mtime and size).
      const t = new Date(Date.now() + Math.floor(Math.random() * 100000) + 1000);
      fs.utimesSync(configFile, t, t);
    },
    writeTracked(docs, o = {}) {
      const text = JSON.stringify(docs, null, 2);
      fs.writeFileSync(trackedFile, text);
      if (o.mirror !== false) fs.writeFileSync(mirrorFile, text);
      if (o.mtimeMs !== undefined) {
        const t = new Date(o.mtimeMs);
        fs.utimesSync(trackedFile, t, t);
        if (o.mirror !== false) fs.utimesSync(mirrorFile, t, t);
      }
    },
    tombstones() {
      return new DocTombstones(path.join(storeDir, 'tombstones.json'), path.join(storeRoot, 'deleted'), {
        now: () => clock.t,
        log: (m) => logs.push(m),
      });
    },
    backups() {
      return new DocBackups(storeRoot, { now: () => clock.t, log: (m) => logs.push(m) });
    },
    readMeta() {
      return JSON.parse(fs.readFileSync(path.join(storeDir, 'meta.json'), 'utf8'));
    },
    advance(ms) {
      clock.t += ms;
    },
    make(extra = {}) {
      const docTombstones = extra.docTombstones ?? f.tombstones();
      const docBackups = extra.docBackups ?? f.backups();
      let live: LiveDocs;
      const guardSteps: GuardStep[] = extra.guardSteps ?? [
        {
          name: 'tombstones',
          run: (list) => list.filter((d: any) => !docTombstones.has(d?.id)).map(stripTransient),
        },
      ];
      const deps: LiveDocsDeps = {
        checkoutRoot: checkout,
        storeRoot,
        trackedFile,
        mirrorFile,
        liveFile,
        configFile,
        isMainCheckout: opts.isMainCheckout ?? false,
        testMode: false,
        githubPushDefault: true,
        ballastBytes: 4096,
        docTombstones,
        docBackups,
        legacyGuardOptions: { retryDelayMs: 0, bootRetryMs: 0, log: (m) => logs.push(m) },
        legacyRevision: () => clock.t,
        notifyMac: (text) => notified.push(text),
        gitBlobAt: (ref, repoPath) => gitBlobs[`${ref}:${repoPath}`] ?? null,
        scheduleGitHubPush: () => {
          pushes.n++;
        },
        guardSteps,
        canonicalizeIncoming: canonicalizeCasing,
        legacyRead: () => live.legacyGuard().read().list.filter((d: any) => !docTombstones.has(d?.id)),
        currentCtx: () => ctx.current,
        now: () => clock.t,
        log: (m) => logs.push(m),
        sleepSync: (ms) => {
          sleeps.push(ms);
        },
        storeFactory: (o) => new DocStore({ ...o, checkpointOptions: { sleep: () => {}, retryDelayMs: 0 } }),
        timers: false,
        freezeLegacyPeek: true,
        ...extra,
        api: { installShutdownFlush: () => {}, onProcessExit: () => {}, ...(extra.api || {}) },
      };
      live = new LiveDocs(deps);
      return live;
    },
  };
  f.writeTracked(opts.docs ?? sampleDocs(), { mtimeMs: clock.t - 3600_000 });
  if (opts.config !== null) f.setConfig(opts.config ?? {});
  return f;
}

/** A temp folder removed when the test process ends. */
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdRoots.push(dir);
  return dir;
}

export function blobOf(file: string): string {
  return gitBlobSha(fs.readFileSync(file));
}

/** Waits until `fn` is true (async backups are written off the event loop). */
export async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A request context as originMiddleware builds it (a tab by default). */
export function requestCtx(over: Partial<RequestCtx> = {}): RequestCtx {
  return { method: 'PUT', route: '/api/documentaries/doc-a', transport: 'local', ua: 'browser', deviceKey: 'dev1:local', actor: 'tab', ...over };
}
