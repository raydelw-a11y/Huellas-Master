/**
 * server/docGitHub/push.ts: the canonical push of design §4 ("GitHub without merges").
 *
 * Port of the legacy pull-merge-push CAS loop (server.ts 3398-3626) with no pull and no merge:
 *   holds (D5) → backlog deferral (D4) → D6 list (retryMainCopies + pushListFor with MainCopies) →
 *   stripped bytes (D1, deps.buildPublicDocsJson) → local blob sha, POST blob only when new →
 *   tree on the head tree (both data paths + tombstones + riding voice entries) →
 *   no-op by tree sha (D21) → commit "Huellas canon seq N" → record BEFORE the PATCH (R75/G08, D14) →
 *   PATCH force:false → on 422/409 forget the refused push, re-read the ref, ingest foreign commits
 *   when allowed (D4: a result push ingests at most once) and rebuild, up to 5 attempts.
 *
 * No remote data blob is read or parsed, so an unparseable `main` gets repaired.
 * This module never locks: it is reached only through server.ts' single exclusive chain (D4).
 */
import { createHash } from 'node:crypto';
import type {
  PushCtx, PushOpts, PushResult, GhResult, GhFail, TreeEntry, GhDataPath, GhListedPath,
  VoiceUploadResult, DocGitHubState, CommitInfo, LiveDocsPort, DocGitHubDeps,
} from './types';
import { buildHeadsView } from './listing';

const DATA_PATHS: readonly GhDataPath[] = ['data/documentaries.json', 'docs/data/documentaries.json'];
const LISTED_PATHS: ReadonlySet<string> = new Set<GhListedPath>([
  'data/documentaries.json', 'data/doc-tombstones.json', 'docs/data/doc-tombstones.json',
]);
const MAX_ATTEMPTS = 5;
/** D4: a non-result push waits for the backlog at most this long, then pushes anyway */
const BACKLOG_HOLD_MS = 5 * 60_000;
/** first-parent hops walked after a refused PATCH to look for foreign commits on the listed paths */
const MAX_FOREIGN_HOPS = 5;
const OWN_MESSAGE = /^Huellas canon seq \d+/;
const MAX_PAUSE_MS = 2_000;

/** backlogSince value for which the over-backlog alert was already sent (one alert per episode) */
const overBacklogAlerted = new WeakMap<DocGitHubState, number>();

/** Same formula as api.ts gitBlobSha; defined locally so push.ts does not depend on api.ts at runtime. */
function blobShaOf(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function failOf(status: number, transient: boolean, error: string): GhFail {
  return { ok: false, status, transient, error };
}

function errMsg(e: unknown): string {
  return (e as any)?.message ? String((e as any).message) : String(e);
}

function pause(attempt: number, retryAfterMs?: number): Promise<void> {
  const ms = Math.min(MAX_PAUSE_MS, Math.max(0, retryAfterMs ?? 200 * attempt));
  return new Promise((r) => setTimeout(r, ms));
}

function hold(reason: string, total: number, error?: string): PushResult {
  const r: PushResult = { synced: false, total, hold: true, reason };
  if (error) r.error = error;
  return r;
}

/**
 * Headers handed to deps.buildTombstonesTreeEntries. The legacy `headers` object is not in the excerpt;
 * assumed to be the usual GitHub REST headers built from the token.
 */
function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/** Message of every canonical data commit; listing.ts recognises it (own-by-message, §2 rule 3). */
export function commitMessage(seqAtBuild: number): string {
  return `Huellas canon seq ${seqAtBuild}`;
}

/**
 * POST git/trees on `headTree` with both data paths pointing at `blobSha`, plus `extra`
 * (tombstone and voice entries). The data paths always win over an extra entry with the same path.
 */
export async function buildPushTree(
  ctx: PushCtx, blobSha: string, headTree: string, extra: TreeEntry[],
): Promise<GhResult<string>> {
  const byPath = new Map<string, TreeEntry>();
  for (const e of extra || []) if (e && typeof e.path === 'string' && e.path) byPath.set(e.path, e);
  for (const p of DATA_PATHS) byPath.set(p, { path: p, mode: '100644', type: 'blob', sha: blobSha });
  const r = await ctx.api.postTree(headTree, [...byPath.values()]);
  if ((r.ok === false)) return r;
  const sha = r.data?.sha;
  if (!sha) return failOf(r.status, false, 'Crear el árbol no devolvió SHA');
  return { ok: true, status: r.status, data: String(sha) };
}

/** D6: MainCopies entries mapped to the doc shape pushListFor expects (null entries skipped). */
function remoteListFrom(deps: DocGitHubDeps): any[] {
  const out: any[] = [];
  try {
    for (const [id, entry] of deps.mainCopies.entries()) {
      const d = deps.mainCopyToDoc(id, entry);
      if (d) out.push(d);
    }
  } catch (e) {
    deps.log(`[docGitHub] push: no se pudieron leer las copias de main: ${errMsg(e)}`);
  }
  // Always an array (possibly empty): with no pull, the kept copies ARE what we know about main.
  return out;
}

/** A blob GitHub already holds: own pushes, known main blobs, or cached in mainBlobs. */
function blobKnownRemote(deps: DocGitHubDeps, blob: string): boolean {
  const live = deps.live;
  try {
    return deps.mainBlobs.has(blob) || live.isOwnPushBlob(blob) || live.isKnownMainBlob(blob);
  } catch {
    return false;
  }
}

async function headTreeOf(ctx: PushCtx, head: string): Promise<GhResult<string>> {
  const s = ctx.state;
  // index.ts keeps headTree in step with head after its ref check; reuse it when it is for this head
  if (s.head === head && s.headTree) return { ok: true, status: 200, data: s.headTree };
  const c = await ctx.api.getCommit(head);
  if ((c.ok === false)) return c;
  if (!c.data?.tree) return failOf(c.status, false, 'El commit de main no tiene árbol');
  return { ok: true, status: c.status, data: c.data.tree };
}

function touchesListed(info: CommitInfo): boolean {
  return (info.files || []).some((f) => LISTED_PATHS.has(f.path) || (!!f.previousPath && LISTED_PATHS.has(f.previousPath)));
}

/** Own commit for the rebuild decision only (not classification): canon message or an own data blob. */
function isOwnCommit(info: CommitInfo, live: LiveDocsPort, ownByCommit: ReadonlyMap<string, unknown> | null): boolean {
  if (ownByCommit?.has(info.sha)) return true; // D9 rule 1 (tombstone-only and voice-only own commits too)
  if (OWN_MESSAGE.test(info.message || '')) return true;
  const data = (info.files || []).find((f) => f.path === 'data/documentaries.json');
  return !!data?.blob && live.isOwnPushBlob(data.blob);
}

/**
 * Did the head move from `oldHead` to `newHead` through foreign commits on the three listed paths?
 * Walks first parents (≤5 hops). Merge commits, truncated file lists or an unreached chain count as foreign
 * (conservative: ingestion skips what turns out to be own or already ingested).
 */
async function headAddsForeign(ctx: PushCtx, oldHead: string, newHead: string): Promise<boolean | GhFail> {
  let sha = newHead;
  let own: ReadonlyMap<string, unknown> | null = null;
  try { const st = ctx.deps.live.store; own = st ? buildHeadsView(st as any, false).ownByCommit : null; } catch { own = null; }
  for (let i = 0; i < MAX_FOREIGN_HOPS && sha !== oldHead; i++) {
    const c = await ctx.api.getCommit(sha);
    if ((c.ok === false)) return c;
    const info = c.data;
    if (info.filesTruncated || info.parents.length !== 1) return true;
    if (touchesListed(info) && !isOwnCommit(info, ctx.deps.live, own)) return true;
    sha = info.parents[0];
  }
  return sha !== oldHead;
}

type RefusalStep =
  | { kind: 'rebuild' }
  | { kind: 'deferred' }
  | { kind: 'error'; transient: boolean; error: string; retryAfterMs?: number };

/** After a 422/409 PATCH: decide between rebuilding on the new head, ingesting first, or deferring (D4). */
async function afterRefusal(ctx: PushCtx, opts: PushOpts, oldHead: string): Promise<RefusalStep> {
  const ref = await ctx.api.getRefSha();
  if ((ref.ok === false)) return { kind: 'error', transient: ref.transient, error: `Leer main tras el rechazo (${ref.status}): ${ref.error}`, retryAfterMs: ref.retryAfterMs };
  if (ref.data === oldHead) return { kind: 'rebuild' };
  const foreign = await headAddsForeign(ctx, oldHead, ref.data);
  if (typeof foreign !== 'boolean') {
    return { kind: 'error', transient: foreign.transient, error: `Revisar commits nuevos de main (${foreign.status}): ${foreign.error}`, retryAfterMs: foreign.retryAfterMs };
  }
  if (!foreign) return { kind: 'rebuild' };
  if (!ctx.canIngest()) {
    // D4: the result push already used its single ingestion run; the foreign commits stay below ours
    // in history and are ingested later, in order.
    ctx.deps.log('[docGitHub] push: commits ajenos en main; se reconstruye sin ingerir (ingesta ya usada)');
    return { kind: 'rebuild' };
  }
  // ingestion plans from state.head: move it to the new main, without the old head's tree, first
  ctx.state.head = ref.data;
  ctx.state.headTree = null;
  let backlog = 0;
  try {
    const r = await ctx.ingest();
    backlog = Math.max(r?.backlog ?? 0, ctx.state.backlog.length);
    // any failed run leaves main's new commits un-ingested: a non-result push never rebuilds over them
    if (!r?.ok) backlog = Math.max(backlog, 1);
  } catch (e) {
    ctx.deps.log(`[docGitHub] push: la ingesta falló: ${errMsg(e)}`);
    backlog = Math.max(1, ctx.state.backlog.length);
  }
  if (!opts.result && backlog > 0) return { kind: 'deferred' };
  return { kind: 'rebuild' };
}

function noteOverBacklog(ctx: PushCtx, since: number): void {
  const { deps, state } = ctx;
  deps.log(`[docGitHub] push-over-backlog: ${state.backlog.length} unidad(es) sin ingerir desde hace más de 5 min`);
  if (overBacklogAlerted.get(state) === since) return;
  overBacklogAlerted.set(state, since);
  try {
    deps.live.ownerAlert(
      'github-push-over-backlog',
      `Hay ${state.backlog.length} cambio(s) de GitHub Pages sin ingerir desde hace más de 5 minutos; se sube igualmente.`,
    );
  } catch (e) {
    deps.log(`[docGitHub] push: aviso al dueño fallido: ${errMsg(e)}`);
  }
}

/** Bookkeeping once the PATCH landed (legacy S:3586-3597). */
function afterLanded(ctx: PushCtx, tomb: TreeEntry[], voice: VoiceUploadResult | null, commit: string, noop = false): void {
  const { deps, state } = ctx;
  if (tomb.length > 0) {
    try { deps.onTombstonesPushed(tomb); } catch (e) { deps.log(`[docGitHub] push: registro de borrados fallido: ${errMsg(e)}`); }
  }
  if (voice && voice.entries.length > 0) {
    const names = voice.uploaded.length > 0
      ? voice.uploaded
      : voice.entries.map((e) => e.path.split('/').pop() || '').filter(Boolean);
    let reuploaded = false;
    for (const n of names) {
      reuploaded = deps.voice.reupload.delete(n) || reuploaded;
      state.voiceQueued.delete(n);
    }
    if (reuploaded) {
      try { deps.voice.saveReupload(); } catch (e) { deps.log(`[docGitHub] push: lista de re-subida no guardada: ${errMsg(e)}`); }
    }
    deps.log(`[docGitHub] Audio de voz subido a GitHub: ${names.join(', ')}`);
  }
  deps.log(noop ? `[docGitHub] push sin cambios: main ya estaba al día (${commit})` : `[docGitHub] push canónico en main: ${commit}`);
}

async function runPush(ctx: PushCtx, opts: PushOpts): Promise<PushResult> {
  const { deps, api, state } = ctx;
  const live = deps.live;

  // ── holds (D5) ──
  const token = deps.token();
  if (!token) return hold('no-token', 0);
  if (!deps.docsCanWrite()) return hold('docs-cannot-write', 0);
  if (!deps.pushEnabled() || !live.githubPushEnabled()) return hold('push-disabled', 0);
  if (!deps.ready()) return hold('not-ready', 0);

  // ── backlog deferral (D4) ──
  if (state.backlog.length > 0 && !opts.result) {
    const now = deps.now();
    const since = state.backlogSince ?? now;
    if (now - since < BACKLOG_HOLD_MS) {
      return { synced: false, total: live.peekAll().length, deferred: true, reason: 'backlog' };
    }
    noteOverBacklog(ctx, since);
  }

  let tomb: TreeEntry[] | null = null;
  /** undefined = not asked yet; asked once, only by a push that is not held (D17) */
  let voice: VoiceUploadResult | null | undefined;
  let forcePostBlob = false;
  let lastError = '';
  let total = 0;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const onFail = async (r: GhFail, what: string): Promise<PushResult | null> => {
      lastError = `${what} (${r.status}): ${r.error}`;
      if (r.transient && r.error !== 'bucket-empty' && attempt < MAX_ATTEMPTS) {
        await pause(attempt, r.retryAfterMs);
        return null;
      }
      return { synced: false, total, error: lastError, attempts: attempt };
    };

    // ── D6 list ──
    try { live.retryMainCopies(); } catch (e) { deps.log(`[docGitHub] push: retryMainCopies falló: ${errMsg(e)}`); }
    const list = [...live.peekAll()];
    if (list.length === 0) return hold('empty-list', 0, 'La lista de documentales está vacía: nunca se sube una lista vacía');
    const plan = live.pushListFor(list, remoteListFrom(deps));
    if (plan.mustPause) {
      return hold('must-pause', list.length, 'Un documental no disponible no tiene copia buena: la subida a GitHub espera');
    }
    const pushList = Array.isArray(plan.list) ? plan.list : [];
    if (pushList.length === 0) return hold('empty-list', 0, 'La lista de documentales está vacía: nunca se sube una lista vacía');
    total = pushList.length;

    // ── bytes (D1: buildPublicDocsJson strips heavy media) ──
    const json = deps.buildPublicDocsJson(pushList);
    const seqAtBuild = live.seq();
    const bytes = Buffer.from(json, 'utf8');
    const blob = blobShaOf(bytes);

    // ── head ──
    const ref = await api.getRefSha();
    if ((ref.ok === false)) { const r = await onFail(ref, 'Leer main'); if (r) return r; continue; }
    const head = ref.data;
    const headTree = await headTreeOf(ctx, head);
    if ((headTree.ok === false)) { const r = await onFail(headTree, 'Leer el árbol de main'); if (r) return r; continue; }

    // ── tombstone and voice entries (once per push) ──
    if (tomb === null) {
      try {
        tomb = (await deps.buildTombstonesTreeEntries(authHeaders(token))) || [];
      } catch (e) {
        return { synced: false, total, error: `No se pudieron preparar los borrados: ${errMsg(e)}`, attempts: attempt };
      }
    }
    if (voice === undefined) {
      try { voice = await ctx.voiceEntries(); } catch (e) {
        // A failed voice upload never holds back the documentaries (legacy S:3467-3479)
        deps.log(`[docGitHub] push: audio de voz no preparado: ${errMsg(e)}`);
        voice = null;
      }
    }

    // ── blob, only when new ──
    const skippedBlob = !forcePostBlob && blobKnownRemote(deps, blob);
    if (!skippedBlob) {
      const b = await api.postBlob(bytes);
      if ((b.ok === false)) { const r = await onFail(b, 'Crear el blob'); if (r) return r; continue; }
      if (b.data?.sha && b.data.sha !== blob) {
        return { synced: false, total, error: `El SHA del blob no coincide (${b.data.sha} ≠ ${blob})`, attempts: attempt };
      }
    }

    // ── tree ──
    const extra = [...tomb, ...(voice?.entries ?? [])];
    const tree = await buildPushTree(ctx, blob, headTree.data, extra);
    if ((tree.ok === false)) {
      if (skippedBlob && !tree.transient && tree.status >= 400 && tree.status < 500 && attempt < MAX_ATTEMPTS) {
        // the blob we assumed GitHub holds may be gone: post it on the next attempt
        forcePostBlob = true;
        lastError = `Crear el árbol (${tree.status}): ${tree.error}`;
        continue;
      }
      const r = await onFail(tree, 'Crear el árbol'); if (r) return r; continue;
    }

    // ── no-op by tree sha (D21) ──
    if (tree.data === headTree.data) {
      if (!live.isOwnPushBlob(blob) && !live.isKnownMainBlob(blob)) live.addKnownBlob(blob);
      // the tombstones and voice files are already on main: the same bookkeeping as a landed push
      afterLanded(ctx, tomb, voice ?? null, head, true);
      return { synced: true, total, noop: true, commit: head, attempts: attempt };
    }

    // ── commit ──
    const c = await api.postCommit(commitMessage(seqAtBuild), tree.data, [head]);
    if ((c.ok === false)) { const r = await onFail(c, 'Crear el commit'); if (r) return r; continue; }
    const commit = c.data?.sha ? String(c.data.sha) : '';
    if (!commit) return { synced: false, total, error: 'Crear el commit no devolvió SHA', attempts: attempt };

    // ── record BEFORE the PATCH (R75/G08, D14) ──
    live.recordPushedHead(commit, blob, seqAtBuild);
    try {
      deps.ownPushLog.append({ commit, blob, seq: seqAtBuild, at: deps.now(), by: 'canonical' });
    } catch (e) { deps.log(`[docGitHub] push: registro de push propio fallido: ${errMsg(e)}`); }
    try { deps.mainBlobs.putOwn(blob, commit, seqAtBuild, bytes); } catch (e) {
      deps.log(`[docGitHub] push: caché de blob propio fallida: ${errMsg(e)}`);
    }

    // ── PATCH (force:false) ──
    const p = await api.patchRef(commit);
    if (p.ok === true) {
      afterLanded(ctx, tomb, voice ?? null, commit);
      return { synced: true, total, commit, attempts: attempt };
    }
    // G08: a 4xx is a refusal (the ref did not move): forget this commit (never by blob). A 5xx keeps it.
    if (p.status >= 400 && p.status < 500) live.forgetRefusedPush(commit);
    lastError = `Ref PATCH falló (${p.status})`;

    if (p.status === 422 || p.status === 409) {
      if (attempt >= MAX_ATTEMPTS) break;
      const step = await afterRefusal(ctx, opts, head);
      tomb = null; // main may carry new tombstones (ingested or not): rebuild them on the new head
      if (step.kind === 'deferred') {
        return { synced: false, total, deferred: true, reason: 'backlog-after-refusal', attempts: attempt };
      }
      if (step.kind === 'error') {
        lastError = step.error;
        if (!step.transient) return { synced: false, total, error: lastError, attempts: attempt };
        await pause(attempt, step.retryAfterMs);
      }
      continue;
    }
    // A 5xx or network error may have applied the PATCH: the next attempt rebuilds on whatever main is now
    // (our own commit there yields a no-op tree).
    const r = await onFail(p, 'Ref PATCH'); if (r) return r;
  }
  return { synced: false, total, error: `Límite de ${MAX_ATTEMPTS} intentos alcanzado: ${lastError}`, attempts: MAX_ATTEMPTS, reason: 'attempts-exhausted' };
}

/** Canonical push (§4). Never throws; records the result on state.lastPush. */
export async function canonicalPush(ctx: PushCtx, opts: PushOpts): Promise<PushResult> {
  let res: PushResult;
  try {
    res = await runPush(ctx, opts || {});
  } catch (e) {
    let total = 0;
    try { total = ctx.deps.live.peekAll().length; } catch { /* keep 0 */ }
    res = { synced: false, total, error: `Error inesperado en la subida a GitHub: ${errMsg(e)}` };
  }
  ctx.state.lastPush = res;
  if (res.synced) ctx.state.lastPushAt = ctx.deps.now();
  if (!res.synced && !res.hold && !res.deferred && res.error) ctx.deps.log(`[docGitHub] push fallido: ${res.error}`);
  return res;
}
