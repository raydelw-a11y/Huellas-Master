/**
 * server/docGitHub/api.ts: thin GitHub REST client for P4 "GitHub without merges".
 *
 * - Never throws: every call resolves to a GhResult (GhOk | GhFail).
 * - Every network call except a 304 takes one bucket token. A call is refused
 *   up front with {status:0, transient:true, error:'bucket-empty'} when no token is left.
 * - Classification: network error / 5xx / 409 on a read → transient; any other 4xx → permanent.
 *   Deliberate extension (documented): GitHub rate-limit answers (429, or 403 with
 *   x-ratelimit-remaining: 0 / retry-after) are transient and carry retryAfterMs, so a
 *   rate limit never turns a commit into a permanent failure (quarantine).
 * - Writes (POST/PATCH): 409/422 are permanent (patchRef non-fast-forward → caller rebuilds).
 * - No top-level side effects; no import from server.ts.
 */
import { createHash } from 'node:crypto';
import type {
  BlobData, CallStats, CommitFile, CommitInfo, CommitListEntry, GhFail, GhListedPath,
  GhResult, GhTree, GithubApi, GithubApiConfig, RefCheck, TokenBucket, TreeEntry,
} from './types';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_LEN = 300;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_SHA_RE = /^0+$/;
const TREE_MODES = new Set(['100644', '100755', '040000', '160000', '120000']);
const TREE_TYPES = new Set(['blob', 'tree', 'commit']);

// ───────────────────────── git blob sha ─────────────────────────

/** sha1("blob " + byteLength + "\0" + bytes): the sha git (and GitHub) give a blob. */
export function gitBlobSha(bytes: Buffer | string): string {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  const h = createHash('sha1');
  h.update(`blob ${buf.length}\0`);
  h.update(buf);
  return h.digest('hex');
}

// ───────────────────────── token bucket ─────────────────────────

/** Continuous-refill token bucket (default use: 60 tokens, 600/h → one token every 6 s). */
export function createTokenBucket(o: { capacity: number; perHour: number; now: () => number }): TokenBucket {
  const capacity = Math.max(0, Number.isFinite(o.capacity) ? o.capacity : 0);
  const perHour = Math.max(0, Number.isFinite(o.perHour) ? o.perHour : 0);
  let tokens = capacity;
  let last = o.now();
  const EPS = 1e-9;

  const refill = (): void => {
    const t = o.now();
    const dt = t - last;
    if (dt > 0) {
      tokens = Math.min(capacity, tokens + (dt * perHour) / 3_600_000);
      last = t;
    } else if (dt < 0) {
      // Clock went backwards: re-base without granting tokens.
      last = t;
    }
  };

  return {
    capacity,
    refillPerHour: perHour,
    take(n = 1): boolean {
      refill();
      if (!(n > 0)) return true;
      if (tokens + EPS >= n) {
        tokens = Math.max(0, tokens - n);
        return true;
      }
      return false;
    },
    available(): number {
      refill();
      return Math.floor(tokens + EPS);
    },
  };
}

// ───────────────────────── small shape helpers ─────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const shaOf = (v: unknown): string | null => {
  const s = str(v);
  return s && SHA_RE.test(s.toLowerCase()) ? s.toLowerCase() : null;
};
const parentShas = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const p of v) {
    const s = isObj(p) ? shaOf(p.sha) : shaOf(p);
    if (!s) return null;
    out.push(s);
  }
  return out;
};
const clip = (s: string): string => (s.length > MAX_ERROR_LEN ? `${s.slice(0, MAX_ERROR_LEN)}…` : s);
const encBranch = (b: string): string => b.split('/').map(encodeURIComponent).join('/');

// ───────────────────────── client ─────────────────────────

type Method = 'GET' | 'POST' | 'PATCH';
interface Req { route: string; method: Method; url: string; body?: unknown; etag?: string | null }
interface Raw { status: number; headers: Headers; json: unknown }

export function createGithubApi(cfg: GithubApiConfig): GithubApi {
  const base = cfg.repoApi.replace(/\/+$/, '');
  const refUrl = `${base}/git/ref/heads/${encBranch(cfg.branch)}`;
  const refsUrl = `${base}/git/refs/heads/${encBranch(cfg.branch)}`;

  const st: CallStats = { total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null };

  const fail = (route: string, status: number, transient: boolean, error: string, retryAfterMs?: number): GhFail => {
    st.failures += 1;
    const f: GhFail = { ok: false, status, transient, error: clip(error) };
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) f.retryAfterMs = Math.max(0, Math.round(retryAfterMs));
    if (error !== 'bucket-empty') {
      cfg.log(`[github] ${route} falló: HTTP ${status} ${f.error}${transient ? ' (transitorio)' : ''}`);
    }
    return f;
  };

  const rateLimitInfo = (status: number, h: Headers): { limited: boolean; retryAfterMs?: number } => {
    const ra = h.get('retry-after');
    const remaining = h.get('x-ratelimit-remaining');
    const reset = h.get('x-ratelimit-reset');
    let retryAfterMs: number | undefined;
    if (ra !== null && ra.trim() !== '' && Number.isFinite(Number(ra))) retryAfterMs = Number(ra) * 1000;
    else if (remaining === '0' && reset !== null && Number.isFinite(Number(reset))) {
      retryAfterMs = Math.max(0, Number(reset) * 1000 - cfg.now());
    }
    const limited = status === 429 || (status === 403 && (remaining === '0' || ra !== null));
    return { limited, retryAfterMs };
  };

  async function call(req: Req): Promise<GhResult<Raw>> {
    let token: string | null = null;
    try { token = cfg.token(); } catch { token = null; }
    if (!token) return fail(req.route, 0, false, 'no-token');
    if (cfg.bucket.available() < 1) return fail(req.route, 0, true, 'bucket-empty');

    st.total += 1;
    st.byRoute[req.route] = (st.byRoute[req.route] ?? 0) + 1;
    st.lastCallAt = cfg.now();

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (req.etag) headers['If-None-Match'] = req.etag;
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    (timer as { unref?: () => void } | null)?.unref?.();

    let res: Response;
    try {
      res = await cfg.fetch(req.url, {
        method: req.method,
        headers,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: controller?.signal,
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      cfg.bucket.take(1);
      st.lastStatus = 0;
      return fail(req.route, 0, true, `network: ${(e as Error)?.message ?? String(e)}`);
    }

    const status = res.status;
    st.lastStatus = status;

    if (status === 304) {
      if (timer) clearTimeout(timer);
      if (req.etag) {
        // A 304 costs no bucket token.
        st.notModified += 1;
        return { ok: true, status, data: { status, headers: res.headers, json: null } };
      }
      cfg.bucket.take(1);
      return fail(req.route, status, true, 'unexpected-304');
    }

    cfg.bucket.take(1);
    let text = '';
    try {
      text = await res.text();
    } catch (e) {
      if (timer) clearTimeout(timer);
      return fail(req.route, status, true, `read: ${(e as Error)?.message ?? String(e)}`);
    }
    if (timer) clearTimeout(timer);

    let json: unknown = null;
    let parsed = true;
    if (text.trim() !== '') {
      try { json = JSON.parse(text); } catch { parsed = false; }
    }

    if (status >= 200 && status < 300) {
      if (!parsed) return fail(req.route, status, true, 'bad-json');
      return { ok: true, status, data: { status, headers: res.headers, json } };
    }

    const msg = isObj(json) && typeof json.message === 'string' ? json.message : text.slice(0, 120) || `HTTP ${status}`;
    if (status >= 500) return fail(req.route, status, true, msg);
    if (status === 409 && req.method === 'GET') return fail(req.route, status, true, msg);
    const rl = rateLimitInfo(status, res.headers);
    if (rl.limited) return fail(req.route, status, true, `rate-limit: ${msg}`, rl.retryAfterMs);
    return fail(req.route, status, false, msg);
  }

  const badShape = (route: string, status: number, what: string): GhFail => fail(route, status, true, `bad-shape: ${what}`);
  const badSha = (route: string, sha: unknown): GhFail => fail(route, 0, false, `bad-sha: ${String(sha).slice(0, 80)}`);

  // ───── routes ─────

  async function checkRef(etag: string | null): Promise<GhResult<RefCheck>> {
    const r = await call({ route: 'ref', method: 'GET', url: refUrl, etag });
    if ((r.ok === false)) return r;
    const newEtag = r.data.headers.get('etag');
    if (r.status === 304) return { ok: true, status: 304, data: { notModified: true, etag: newEtag ?? etag } };
    const sha = isObj(r.data.json) && isObj(r.data.json.object) ? shaOf(r.data.json.object.sha) : null;
    if (!sha) return badShape('ref', r.status, 'object.sha');
    return { ok: true, status: r.status, data: { notModified: false, sha, etag: newEtag } };
  }

  async function getRefSha(): Promise<GhResult<string>> {
    const r = await checkRef(null);
    if ((r.ok === false)) return r;
    if (r.data.notModified === true) return fail('ref', 304, true, 'unexpected-304');
    return { ok: true, status: r.status, data: r.data.sha };
  }

  async function listCommits(path: GhListedPath, sha: string, page: number, perPage = 100): Promise<GhResult<CommitListEntry[]>> {
    if (!SHA_RE.test(String(sha).toLowerCase())) return badSha('commits', sha);
    const pp = Math.min(100, Math.max(1, Math.floor(perPage) || 100));
    const pg = Math.max(1, Math.floor(page) || 1);
    const url = `${base}/commits?sha=${encodeURIComponent(sha.toLowerCase())}&path=${encodeURIComponent(path)}&per_page=${pp}&page=${pg}`;
    const r = await call({ route: 'commits', method: 'GET', url });
    if ((r.ok === false)) return r;
    if (!Array.isArray(r.data.json)) return badShape('commits', r.status, 'array');
    const out: CommitListEntry[] = [];
    for (const it of r.data.json) {
      if (!isObj(it)) return badShape('commits', r.status, 'item');
      const s = shaOf(it.sha);
      const parents = parentShas(it.parents);
      const c = isObj(it.commit) ? it.commit : null;
      if (!s || !parents || !c) return badShape('commits', r.status, 'sha/parents/commit');
      const committer = isObj(c.committer) ? c.committer : null;
      out.push({ sha: s, parents, message: str(c.message) ?? '', committerDate: str(committer?.date) ?? '' });
    }
    return { ok: true, status: r.status, data: out };
  }

  async function getCommit(sha: string): Promise<GhResult<CommitInfo>> {
    if (!SHA_RE.test(String(sha).toLowerCase())) return badSha('commit', sha);
    const r = await call({ route: 'commit', method: 'GET', url: `${base}/commits/${sha.toLowerCase()}` });
    if ((r.ok === false)) return r;
    const j = r.data.json;
    if (!isObj(j)) return badShape('commit', r.status, 'object');
    const s = shaOf(j.sha);
    const parents = parentShas(j.parents);
    const c = isObj(j.commit) ? j.commit : null;
    const tree = c && isObj(c.tree) ? shaOf(c.tree.sha) : null;
    if (!s || !parents || !c || !tree) return badShape('commit', r.status, 'sha/parents/tree');
    // §9.10: committer date (server time for API commits), never the author date.
    const committer = isObj(c.committer) ? c.committer : null;
    const files: CommitFile[] = [];
    const rawFiles = Array.isArray(j.files) ? j.files : [];
    for (const f of rawFiles) {
      if (!isObj(f)) continue;
      const path = str(f.filename);
      if (!path) continue;
      const status = str(f.status) ?? 'modified';
      let blob = shaOf(f.sha);
      if (status === 'removed' || (blob && ZERO_SHA_RE.test(blob))) blob = null;
      const cf: CommitFile = { path, status, blob };
      const prev = str(f.previous_filename);
      if (prev) cf.previousPath = prev;
      files.push(cf);
    }
    const link = r.data.headers.get('link') ?? '';
    const filesTruncated = /rel="next"/.test(link) || rawFiles.length >= 3000;
    return {
      ok: true, status: r.status,
      data: { sha: s, message: str(c.message) ?? '', parents, tree, committerDate: str(committer?.date) ?? '', files, filesTruncated },
    };
  }

  async function getBlob(sha: string): Promise<GhResult<BlobData>> {
    if (!SHA_RE.test(String(sha).toLowerCase())) return badSha('blob:get', sha);
    const want = sha.toLowerCase();
    const r = await call({ route: 'blob:get', method: 'GET', url: `${base}/git/blobs/${want}` });
    if ((r.ok === false)) return r;
    const j = r.data.json;
    if (!isObj(j) || typeof j.content !== 'string') return badShape('blob:get', r.status, 'content');
    const enc = str(j.encoding) ?? 'base64';
    let bytes: Buffer;
    if (enc === 'base64') bytes = Buffer.from(j.content.replace(/\s+/g, ''), 'base64');
    else if (enc === 'utf-8' || enc === 'utf8') bytes = Buffer.from(j.content, 'utf8');
    else return badShape('blob:get', r.status, `encoding ${enc}`);
    if (want.length === 40 && gitBlobSha(bytes) !== want) {
      // Corrupt or truncated download: retry later, never trust the bytes.
      return fail('blob:get', r.status, true, 'blob-sha-mismatch');
    }
    return { ok: true, status: r.status, data: { sha: want, bytes } };
  }

  async function postBlob(bytes: Buffer): Promise<GhResult<{ sha: string }>> {
    const r = await call({
      route: 'blob:post', method: 'POST', url: `${base}/git/blobs`,
      body: { content: bytes.toString('base64'), encoding: 'base64' },
    });
    if ((r.ok === false)) return r;
    const s = isObj(r.data.json) ? shaOf(r.data.json.sha) : null;
    if (!s) return badShape('blob:post', r.status, 'sha');
    const local = gitBlobSha(bytes);
    if (s.length === 40 && s !== local) cfg.log(`[github] aviso: sha de blob remoto ${s} distinto del local ${local}`);
    return { ok: true, status: r.status, data: { sha: s } };
  }

  async function getTree(sha: string, recursive = false): Promise<GhResult<GhTree>> {
    if (!SHA_RE.test(String(sha).toLowerCase())) return badSha('tree:get', sha);
    const url = `${base}/git/trees/${sha.toLowerCase()}${recursive ? '?recursive=1' : ''}`;
    const r = await call({ route: 'tree:get', method: 'GET', url });
    if ((r.ok === false)) return r;
    const j = r.data.json;
    if (!isObj(j) || !Array.isArray(j.tree)) return badShape('tree:get', r.status, 'tree');
    const s = shaOf(j.sha) ?? sha.toLowerCase();
    const entries: TreeEntry[] = [];
    for (const e of j.tree) {
      if (!isObj(e)) continue;
      const path = str(e.path);
      const mode = str(e.mode);
      const type = str(e.type);
      if (!path || !mode || !type || !TREE_MODES.has(mode) || !TREE_TYPES.has(type)) continue;
      entries.push({ path, mode: mode as TreeEntry['mode'], type: type as TreeEntry['type'], sha: shaOf(e.sha) });
    }
    return { ok: true, status: r.status, data: { sha: s, entries, truncated: j.truncated === true } };
  }

  async function postTree(baseTree: string | null, entries: TreeEntry[]): Promise<GhResult<{ sha: string }>> {
    if (baseTree !== null && !SHA_RE.test(String(baseTree).toLowerCase())) return badSha('tree:post', baseTree);
    const tree = entries.map((e) =>
      e.content !== undefined
        ? { path: e.path, mode: e.mode, type: e.type, content: e.content }
        // sha: null is sent literally: it deletes the path from base_tree.
        : { path: e.path, mode: e.mode, type: e.type, sha: e.sha },
    );
    const body: Obj = { tree };
    if (baseTree) body.base_tree = baseTree.toLowerCase();
    const r = await call({ route: 'tree:post', method: 'POST', url: `${base}/git/trees`, body });
    if ((r.ok === false)) return r;
    const s = isObj(r.data.json) ? shaOf(r.data.json.sha) : null;
    if (!s) return badShape('tree:post', r.status, 'sha');
    return { ok: true, status: r.status, data: { sha: s } };
  }

  async function postCommit(message: string, tree: string, parents: string[]): Promise<GhResult<{ sha: string }>> {
    if (!SHA_RE.test(String(tree).toLowerCase())) return badSha('commit:post', tree);
    for (const p of parents) if (!SHA_RE.test(String(p).toLowerCase())) return badSha('commit:post', p);
    const r = await call({
      route: 'commit:post', method: 'POST', url: `${base}/git/commits`,
      body: { message, tree: tree.toLowerCase(), parents: parents.map((p) => p.toLowerCase()) },
    });
    if ((r.ok === false)) return r;
    const s = isObj(r.data.json) ? shaOf(r.data.json.sha) : null;
    if (!s) return badShape('commit:post', r.status, 'sha');
    return { ok: true, status: r.status, data: { sha: s } };
  }

  async function patchRef(sha: string): Promise<GhResult<{ sha: string }>> {
    if (!SHA_RE.test(String(sha).toLowerCase())) return badSha('ref:patch', sha);
    // force:false always; 422/409 are permanent here (non-fast-forward → caller rebuilds).
    const r = await call({ route: 'ref:patch', method: 'PATCH', url: refsUrl, body: { sha: sha.toLowerCase(), force: false } });
    if ((r.ok === false)) return r;
    const s = isObj(r.data.json) && isObj(r.data.json.object) ? shaOf(r.data.json.object.sha) : null;
    return { ok: true, status: r.status, data: { sha: s ?? sha.toLowerCase() } };
  }

  function stats(): CallStats {
    return { ...st, byRoute: { ...st.byRoute } };
  }

  return { checkRef, getRefSha, listCommits, getCommit, getBlob, postBlob, getTree, postTree, postCommit, patchRef, stats };
}
