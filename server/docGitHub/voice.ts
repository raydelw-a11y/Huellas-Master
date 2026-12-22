/**
 * server/docGitHub/voice.ts: voice-audio uploader moved out of server.ts (design §5, D17).
 *
 * Moved logic:
 *  - collectVoiceFilesMissingOnGitHub (S:3227-3264), split here into wantedVoiceNames + collectMissingVoice;
 *  - uploadVoiceFileBlobToGitHub (S:3266-3287) → uploadVoiceBlobs;
 *  - the post-PATCH bookkeeping (S:3590-3597) → pushVoiceOnly.
 * remoteTtsFiles (read on every legacy pull) is replaced by listRemoteTts (trees API, cached by commit/tree sha).
 *
 * Local assumptions (types.ts is final, so these are documented here):
 *  - store.getMeta().ownMainPushes is an array of HeadRec-like {commit, blob, seq}. It is read defensively and
 *    only used to find the seq of the own data blob that a voice-only commit keeps (S:3576 behaviour).
 *  - collectMissingVoice never mutates `queued`; pushVoiceOnly adds the names while its upload/commit is in
 *    flight and removes them afterwards, so a failed upload is retried on a later check.
 */
import { promises as fsp, statSync, type Stats } from 'node:fs';
import * as path from 'node:path';
import type {
  GithubApi, GhResult, GhFail, GhTree, TreeEntry, RemoteTtsListing, VoiceDeps, VoiceFile,
  VoiceUploadResult, VoiceCommitResult, PushCtx, StoreP4,
} from './types';
import { isPermanentVoiceReject } from './voiceRejected';

const TTS_TREE_PREFIX = 'docs/tts-files/';
const MAX_ATTEMPTS = 5;

function ok<T>(data: T): GhResult<T> {
  return { ok: true, status: 200, data };
}

function describeFail(f: GhFail): string {
  return `${f.status || 'red'}: ${f.error}`;
}

/** What the log says once when a refused voice file is put on hold. */
export function voiceHoldNote(size: number): string {
  return `${(size / (1024 * 1024)).toFixed(1)} MB: no se vuelve a intentar hasta que el archivo cambie o pasen 24 h`;
}

function errMsg(e: unknown): string {
  return (e as any)?.message ? String((e as any).message) : String(e);
}

/** Voice names the documentaries point to (same rules as the legacy addFromUrl). */
export function wantedVoiceNames(list: ReadonlyArray<any>): Set<string> {
  const wanted = new Set<string>();
  const addFromUrl = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw) return;
    const m = raw.split(/[?#]/)[0].match(/(?:^|\/)tts-files\/([^/\\]+)\.(?:mp3|wav)$/i);
    if (!m || m[1].startsWith('.')) return;
    // The app always plays the portable .mp3 of a voice, even when the track was registered as .wav
    wanted.add(`${m[1]}.mp3`);
    wanted.add(`${m[1]}.align.json`);
    wanted.add(`${m[1]}.srt`);
  };
  for (const doc of Array.isArray(list) ? list : []) {
    addFromUrl(doc?.masterAudioUrl);
    for (const track of Array.isArray(doc?.audioTracks) ? doc.audioTracks : []) addFromUrl(track?.audioUrl);
  }
  return wanted;
}

function findEntry(tree: GhTree, name: string, type: TreeEntry['type']): TreeEntry | null {
  for (const e of tree.entries || []) {
    if (e && e.path === name && e.type === type && e.sha) return e;
  }
  return null;
}

/** Direct blob children of a tree (tolerates a recursive answer by ignoring nested paths). */
function blobNamesOf(tree: GhTree): Set<string> {
  const names = new Set<string>();
  for (const e of tree.entries || []) {
    if (!e || e.type !== 'blob' || typeof e.path !== 'string' || e.path.includes('/')) continue;
    names.add(e.path);
  }
  return names;
}

/**
 * Names under docs/tts-files/ at `commit`. Cached by commit; the docs and tts-files sub-trees are only
 * listed again when their tree sha changed (trees API, not the contents API that truncates at 1,000).
 */
export async function listRemoteTts(
  api: GithubApi,
  commit: string,
  headTree: string,
  prev: RemoteTtsListing | null,
): Promise<GhResult<RemoteTtsListing>> {
  if (prev && prev.commit === commit) return ok(prev);
  const top = await api.getTree(headTree, false);
  if ((top.ok === false)) return top;
  const docs = findEntry(top.data, 'docs', 'tree');
  if (!docs || !docs.sha) return ok({ commit, docsTreeSha: null, treeSha: null, names: new Set<string>() });
  if (prev && prev.docsTreeSha === docs.sha) return ok({ ...prev, commit });
  const docsTree = await api.getTree(docs.sha, false);
  if ((docsTree.ok === false)) return docsTree;
  const tts = findEntry(docsTree.data, 'tts-files', 'tree');
  if (!tts || !tts.sha) return ok({ commit, docsTreeSha: docs.sha, treeSha: null, names: new Set<string>() });
  if (prev && prev.treeSha === tts.sha) {
    return ok({ commit, docsTreeSha: docs.sha, treeSha: tts.sha, names: prev.names });
  }
  const ttsTree = await api.getTree(tts.sha, false);
  if ((ttsTree.ok === false)) return ttsTree;
  return ok({ commit, docsTreeSha: docs.sha, treeSha: tts.sha, names: blobNamesOf(ttsTree.data) });
}

/**
 * Local voice files that GitHub is missing. Names in `reupload` are exempt from the listing
 * subtraction (D17); names already queued are skipped. Same size limits as the legacy code.
 */
export function collectMissingVoice(
  v: VoiceDeps,
  wanted: Set<string>,
  l: RemoteTtsListing,
  queued: Set<string>,
): VoiceFile[] {
  const out: VoiceFile[] = [];
  let batchBytes = 0;
  for (const name of wanted) {
    if (queued.has(name)) continue;
    if (l.names.has(name) && !v.reupload.has(name)) continue;
    for (const dir of v.dirs) {
      const absPath = path.join(dir, name);
      let st: Stats | null = null;
      try {
        st = statSync(absPath);
      } catch {}
      if (!st || !st.isFile() || st.size <= 0) continue;
      if (st.size > v.maxFile || batchBytes + st.size > v.maxBatch) break;
      // GitHub already refused these bytes: not read and sent again until the file changes or the hold expires
      if (v.rejected?.has(name, st.size)) break;
      batchBytes += st.size;
      out.push({ name, absPath, size: st.size });
      break;
    }
  }
  return out;
}

/** Uploads each file as a git blob (cached by name|size|mtime) and returns the tree entries. */
export async function uploadVoiceBlobs(api: GithubApi, v: VoiceDeps, files: VoiceFile[]): Promise<VoiceUploadResult> {
  const entries: TreeEntry[] = [];
  const uploaded: string[] = [];
  const failed: Array<{ name: string; error: string }> = [];
  for (const f of files) {
    let st: Stats;
    try {
      st = await fsp.stat(f.absPath);
    } catch (e) {
      failed.push({ name: f.name, error: `No se pudo leer el archivo: ${errMsg(e)}` });
      continue;
    }
    const cacheKey = `${f.name}|${st.size}|${Math.floor(st.mtimeMs)}`;
    let sha = v.blobShaCache.get(cacheKey) || null;
    if (!sha) {
      let bytes: Buffer;
      try {
        bytes = await fsp.readFile(f.absPath);
      } catch (e) {
        failed.push({ name: f.name, error: `No se pudo leer el archivo: ${errMsg(e)}` });
        continue;
      }
      const r = await api.postBlob(bytes);
      if ((r.ok === false)) {
        const held = isPermanentVoiceReject(r.status) && v.rejected ? (v.rejected.add(f.name, st.size, r.status, r.error), true) : false;
        failed.push({
          name: f.name,
          error: `GitHub rechazó la subida (${describeFail(r)})${held ? `; ${voiceHoldNote(st.size)}` : ''}`,
        });
        continue;
      }
      sha = String(r.data?.sha || '').trim() || null;
      if (!sha) {
        failed.push({ name: f.name, error: 'GitHub respondió sin sha' });
        continue;
      }
      v.blobShaCache.set(cacheKey, sha);
      v.rejected?.clear(f.name);
    }
    entries.push({ path: `${TTS_TREE_PREFIX}${f.name}`, mode: '100644', type: 'blob', sha });
    uploaded.push(f.name);
  }
  return { entries, uploaded, failed };
}

/** Blob sha of data/documentaries.json in a root tree (2 tree reads); null when unknown. */
async function dataBlobAt(api: GithubApi, rootTree: string): Promise<string | null> {
  const top = await api.getTree(rootTree, false);
  if ((top.ok === false)) return null;
  const direct = findEntry(top.data, 'data/documentaries.json', 'blob');
  if (direct?.sha) return direct.sha;
  const data = findEntry(top.data, 'data', 'tree');
  if (!data?.sha) return null;
  const sub = await api.getTree(data.sha, false);
  if ((sub.ok === false)) return null;
  return findEntry(sub.data, 'documentaries.json', 'blob')?.sha || null;
}

/** Newest seq recorded in meta.ownMainPushes for this blob (defensive read, see header). */
function ownSeqForBlob(store: StoreP4 | null, blob: string): number | null {
  let meta: any = null;
  try {
    meta = store ? (store.getMeta() as any) : null;
  } catch {
    meta = null;
  }
  const list: any[] = Array.isArray(meta?.ownMainPushes) ? meta.ownMainPushes : [];
  let best: number | null = null;
  for (const e of list) {
    if (e && e.blob === blob && typeof e.seq === 'number' && (best === null || e.seq > best)) best = e.seq;
  }
  return best;
}

function finishBookkeeping(ctx: PushCtx, uploaded: string[]): void {
  const v = ctx.deps.voice;
  let reuploaded = false;
  for (const name of uploaded) reuploaded = v.reupload.delete(name) || reuploaded;
  if (reuploaded) v.saveReupload();
}

/**
 * Voice-only commit: blobs, a tree with only the voice entries on top of the head tree, commit
 * «Sync audio de voz (N archivo(s))», PATCH (force:false), rebuilt on 422/409 up to 5 times.
 * No recordPushedHead of its own; ownMainPushes gets the commit only when the head data blob is own.
 */
export async function pushVoiceOnly(ctx: PushCtx, files: VoiceFile[]): Promise<VoiceCommitResult> {
  const { deps, api, state } = ctx;
  if (!files.length) return { ok: true, files: 0, attempts: 0, skipped: 'none-missing' };
  if (!deps.token()) return { ok: false, files: 0, attempts: 0, skipped: 'hold', error: 'Sin token de GitHub' };
  for (const f of files) state.voiceQueued.add(f.name);
  try {
    const up = await uploadVoiceBlobs(api, deps.voice, files);
    for (const f of up.failed) deps.log(`[CloudSync] No se pudo subir ${f.name} a GitHub (${f.error}).`);
    if (!up.entries.length) {
      return { ok: false, files: 0, attempts: 0, error: 'No se pudo subir ningún audio de voz' };
    }
    return await commitVoiceEntries(ctx, up);
  } finally {
    for (const f of files) state.voiceQueued.delete(f.name);
  }
}

async function commitVoiceEntries(ctx: PushCtx, up: VoiceUploadResult): Promise<VoiceCommitResult> {
  const { deps, api, state } = ctx;
  const n = up.entries.length;
  const fail = (attempts: number, f: GhFail | string): VoiceCommitResult => ({
    ok: false, files: n, attempts,
    error: `No se pudo publicar el audio de voz: ${typeof f === 'string' ? f : describeFail(f)}`,
  });
  let head: string | null = state.head;
  let headTree: string | null = head ? state.headTree : null;
  let lastError = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (!head) {
      const r = await api.getRefSha();
      if ((r.ok === false)) return fail(attempt, r);
      head = r.data;
      headTree = null;
    }
    if (!headTree) {
      const c = await api.getCommit(head);
      if ((c.ok === false)) return fail(attempt, c);
      headTree = c.data.tree;
      if (!headTree) return fail(attempt, 'commit sin árbol');
    }
    const t = await api.postTree(headTree, up.entries);
    if ((t.ok === false)) return fail(attempt, t);
    if (t.data.sha === headTree) {
      // Every entry is already on main: nothing to commit.
      finishBookkeeping(ctx, up.uploaded);
      return { ok: true, files: 0, attempts: attempt, skipped: 'none-missing' };
    }
    const message = `Sync audio de voz (${n} archivo(s))`;
    const c = await api.postCommit(message, t.data.sha, [head]);
    if ((c.ok === false)) return fail(attempt, c);
    const commit = c.data.sha;

    // Record before the PATCH (as the legacy pusher does), so an echo of this commit is never foreign.
    const dataBlob = await dataBlobAt(api, headTree);
    let recorded = false;
    let seq: number | null = null;
    if (dataBlob && deps.live.isOwnPushBlob(dataBlob)) {
      seq = ownSeqForBlob(deps.live.store, dataBlob);
      if (seq !== null) {
        deps.live.recordPushedHead(commit, dataBlob, seq);
        recorded = true;
      }
    }
    deps.ownPushLog.append({
      commit, blob: dataBlob || '', seq: seq ?? deps.live.seq(), at: deps.now(), by: 'voice',
    });

    const p = await api.patchRef(commit);
    if (p.ok === true) {
      state.head = commit;
      state.headTree = t.data.sha;
      const prevNames = state.ttsListing?.names ?? new Set<string>();
      state.ttsListing = {
        commit, docsTreeSha: null, treeSha: null,
        names: new Set<string>([...prevNames, ...up.uploaded]),
      };
      finishBookkeeping(ctx, up.uploaded);
      deps.log(`[CloudSync] Audio de voz subido a GitHub: ${up.uploaded.join(', ')}`);
      return { ok: true, commit, files: n, attempts: attempt };
    }
    if (p.status === 422 || p.status === 409) {
      if (recorded) deps.live.forgetRefusedPush(commit);
      lastError = describeFail(p);
      head = null;
      headTree = null;
      continue;
    }
    // A transient failure may still have landed: keep the record in that case.
    if (!p.transient && recorded) deps.live.forgetRefusedPush(commit);
    return fail(attempt, p);
  }
  return fail(MAX_ATTEMPTS, `rechazado ${MAX_ATTEMPTS} veces (${lastError})`);
}
