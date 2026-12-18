/**
 * Fake GitHub REST API for the sync E2E harness and the P1.3 rehearsal (design p1.3 §19, §20, §23.8).
 *
 * It serves exactly the endpoints the legacy sync of server.ts and the other GitHub writers call, under
 * /repos/:owner/:repo (query strings ignored, any Authorization accepted, bodies up to 128 MB):
 * - GET  /contents/:path      a directory listing (the 4.5 s tick reads data/), or one file (base64, its blob sha)
 * - PUT  /contents/:path      create or update one file as a commit on the branch (viral and trailer texts, the
 *                             flow-pc envelope); a stale `sha` → 409, a missing `sha` for an existing file → 422
 * - GET  /git/ref/heads/main  (also /git/refs/…) 404 while the branch does not exist
 * - GET  /git/commits/:sha, GET /git/trees/:sha (flat and recursive), GET /git/blobs/:sha (raw with the
 *   `application/vnd.github.raw…` Accept header, else JSON base64)
 * - POST /git/blobs (sha = git's sha1("blob <len>\0" + bytes)), POST /git/trees (overlay by path on base_tree; an
 *   entry with sha null deletes), POST /git/commits
 * - PATCH /git/refs/heads/main  422 «Update is not a fast forward» unless the new commit descends from the head
 * Anything else → 404 JSON. Object ids are real git ids (blob, tree and commit objects are hashed as git does), so
 * an overlay that changes nothing returns the base tree's sha, as GitHub does (flowPcManager relies on it).
 *
 * In-process API (tests, scripts/test-sync-e2e.mjs): `startFakeGithub()`. Run alone
 * (`tsx tests/sync/fakeGithub.ts --port <n> --seed-dir <dir>`) it prints one line `{"url":…}` and also serves the
 * admin routes /__fake/commit, /__fake/head and /__fake/fail (plus /__fake/truncated, /__fake/contents-sha,
 * /__fake/requests and /__fake/history) for the rehearsal scripts. It only ever listens on 127.0.0.1 and never calls
 * the network.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `blob-post-reset` (ensayo §20): the next POST /git/blobs gets no answer, its connection is closed, as a network failure
 * would (the server's fetch throws «fetch failed»); its log entry has status 0.
 */
export type FailKind = 'blob-get-5xx' | 'patch-409' | 'patch-422' | 'patch-apply-then-502' | 'blob-post-reset';
export const FAIL_KINDS: readonly FailKind[] = ['blob-get-5xx', 'patch-409', 'patch-422', 'patch-apply-then-502', 'blob-post-reset'];

export interface FakeRequest {
  method: string;
  /** the URL path without its query string */
  path: string;
  /** the HTTP status answered; 0 when the connection was closed instead (blob-post-reset) */
  status: number;
  at: number;
}

/** A file to commit: text (utf8) or bytes; `null` deletes the path. */
export type FakeFileValue = string | Buffer | null;

export interface FakeGithub {
  /** http://127.0.0.1:<port> */
  url: string;
  close(): Promise<void>;
  /** A root commit (no parents) holding exactly these files; the branch points at it. Returns its sha. */
  seed(files: Record<string, FakeFileValue>, message?: string): string;
  /**
   * A commit on top of the head, as a GitHub Pages tab pushes: the given files replace (or, with null, delete)
   * theirs. A docs list given at one of data/ or docs/data/documentaries.json lands at both paths (the same for
   * doc-tombstones.json), like src/utils/cloudSync.ts does. Returns the new head.
   */
  commitAsPages(files: Record<string, FakeFileValue>, message?: string): string;
  /** The head commit and every file at it (utf8). */
  head(): { commit: string; files: Record<string, string> };
  /** The head commit sha ('' while the branch does not exist): cheap, for polling. */
  headCommit(): string;
  /** One file at the head (or at `commit`), utf8; null when absent. */
  readFile(repoPath: string, commit?: string): string | null;
  /** The blob sha of one file at the head (or at `commit`); null when absent. */
  fileSha(repoPath: string, commit?: string): string | null;
  /** First-parent history from the head, newest first. */
  history(): Array<{ commit: string; message: string; parents: string[]; author: string }>;
  failNext(kind: FailKind, times?: number): void;
  setTruncatedTrees(on: boolean): void;
  /**
   * While set, the Contents API reports `sha` for `repoPath` (in its folder listing and as the file itself; the bytes,
   * the trees, the blobs and the PUT sha check stay the head's), as a stale Contents answer would. The server's 4.5 s
   * tick then sees a version it does not know and pulls the head (scenario i6, G04). null restores the real sha.
   */
  setContentsSha(repoPath: string, sha: string | null): void;
  requests(): FakeRequest[];
}

export interface FakeGithubOptions {
  port?: number;
  /** when set, other owners and repos answer 404 (case-insensitive, like GitHub); by default any is accepted */
  owner?: string;
  repo?: string;
  branch?: string;
  /** serve the /__fake/* admin routes (the standalone CLI turns them on) */
  admin?: boolean;
  /** request body limit (default 128 MB) */
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY = 128 * 1024 * 1024;
const MAX_LOGGED_REQUESTS = 50_000;
const DOC_PAIRS: Array<[string, string]> = [
  ['data/documentaries.json', 'docs/data/documentaries.json'],
  ['data/doc-tombstones.json', 'docs/data/doc-tombstones.json'],
];
const PAGES_AUTHOR = { name: 'GitHub Pages (fake)', email: 'pages@fake.invalid' };
const API_AUTHOR = { name: 'Huellas API (fake)', email: 'api@fake.invalid' };

// ── git objects ─────────────────────────────────────────────────────────────────────────────────────────────────

/** git's blob id: sha1("blob " + byteLength + "\0" + bytes). */
export function gitBlobSha(data: string | Buffer): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

interface TreeItem {
  name: string;
  /** API form: '100644', '100755', '120000', '160000' or '040000' */
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
}

interface FlatEntry {
  mode: string;
  type: 'blob' | 'commit';
  sha: string;
}

interface Person {
  name: string;
  email: string;
  unix: number;
}

interface CommitData {
  sha: string;
  tree: string;
  parents: string[];
  message: string;
  author: Person;
  committer: Person;
}

function treeSortKey(item: TreeItem): Buffer {
  // git orders a tree's entries by name bytes, a subtree as if its name ended with '/'
  return Buffer.from(item.type === 'tree' ? `${item.name}/` : item.name, 'utf8');
}

function sortTreeItems(items: TreeItem[]): TreeItem[] {
  return [...items].sort((a, b) => Buffer.compare(treeSortKey(a), treeSortKey(b)));
}

function hashObject(kind: 'tree' | 'commit', body: Buffer): string {
  return crypto.createHash('sha1').update(`${kind} ${body.length}\0`).update(body).digest('hex');
}

function treeBody(items: TreeItem[]): Buffer {
  return Buffer.concat(
    sortTreeItems(items).map((e) =>
      Buffer.concat([Buffer.from(`${e.type === 'tree' ? '40000' : e.mode} ${e.name}\0`, 'utf8'), Buffer.from(e.sha, 'hex')])
    )
  );
}

function commitBody(c: Omit<CommitData, 'sha'>): Buffer {
  const lines = [`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`)];
  lines.push(`author ${c.author.name} <${c.author.email}> ${c.author.unix} +0000`);
  lines.push(`committer ${c.committer.name} <${c.committer.email}> ${c.committer.unix} +0000`);
  return Buffer.from(`${lines.join('\n')}\n\n${c.message}`, 'utf8');
}

const SHA_RE = /^[0-9a-f]{40}$/;
const BLOB_MODES = new Set(['100644', '100755', '120000']);

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function validRepoPath(p: unknown): string {
  const s = typeof p === 'string' ? p : '';
  const parts = s.split('/');
  if (!s || s.startsWith('/') || parts.some((x) => x === '' || x === '.' || x === '..' || x === '.git')) {
    throw new HttpError(422, `Invalid path: ${JSON.stringify(s).slice(0, 200)}`);
  }
  return s;
}

/** The repository: objects by id and one branch. */
class FakeRepo {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, TreeItem[]>();
  commits = new Map<string, CommitData>();
  head: string | null = null;
  private clock = Math.floor(Date.now() / 1000);

  putBlob(buf: Buffer): string {
    const sha = gitBlobSha(buf);
    if (!this.blobs.has(sha)) this.blobs.set(sha, Buffer.from(buf));
    return sha;
  }

  /** Builds the nested trees of a flat path → entry map; returns the root tree's id. */
  putFlat(flat: Map<string, FlatEntry>): string {
    return this.buildTree([...flat.entries()]);
  }

  private buildTree(entries: Array<[string, FlatEntry]>): string {
    const items: TreeItem[] = [];
    const subdirs = new Map<string, Array<[string, FlatEntry]>>();
    for (const [p, e] of entries) {
      const i = p.indexOf('/');
      if (i < 0) {
        items.push({ name: p, mode: e.mode, type: e.type, sha: e.sha });
      } else {
        const dir = p.slice(0, i);
        let list = subdirs.get(dir);
        if (!list) subdirs.set(dir, (list = []));
        list.push([p.slice(i + 1), e]);
      }
    }
    for (const [dir, sub] of subdirs) items.push({ name: dir, mode: '040000', type: 'tree', sha: this.buildTree(sub) });
    const sorted = sortTreeItems(items);
    const sha = hashObject('tree', treeBody(sorted));
    if (!this.trees.has(sha)) this.trees.set(sha, sorted);
    return sha;
  }

  /** path → entry for every blob (and submodule) under a tree. */
  flatten(treeSha: string, prefix = '', out = new Map<string, FlatEntry>()): Map<string, FlatEntry> {
    const items = this.trees.get(treeSha);
    if (!items) throw new HttpError(422, `Tree ${treeSha} does not exist`);
    for (const it of items) {
      const p = prefix ? `${prefix}/${it.name}` : it.name;
      if (it.type === 'tree') this.flatten(it.sha, p, out);
      else out.set(p, { mode: it.mode, type: it.type, sha: it.sha });
    }
    return out;
  }

  /** git ls-tree -r -t order: each subtree before its contents. */
  listRecursive(treeSha: string, prefix = '', out: Array<TreeItem & { path: string }> = []) {
    const items = this.trees.get(treeSha);
    if (!items) throw new HttpError(404, 'Not Found');
    for (const it of items) {
      const p = prefix ? `${prefix}/${it.name}` : it.name;
      out.push({ ...it, path: p });
      if (it.type === 'tree') this.listRecursive(it.sha, p, out);
    }
    return out;
  }

  flatAt(commit: string | null): Map<string, FlatEntry> {
    if (!commit) return new Map();
    const c = this.commits.get(commit);
    if (!c) throw new HttpError(422, `Commit ${commit} does not exist`);
    return this.flatten(c.tree);
  }

  makeCommit(tree: string, parents: string[], message: string, who: { name: string; email: string }): string {
    if (!this.trees.has(tree)) throw new HttpError(422, 'Tree SHA does not exist');
    for (const p of parents) {
      if (!this.commits.has(p)) throw new HttpError(422, 'Parent SHA does not exist or is not a commit object');
    }
    // A strictly increasing clock keeps every commit unique even when two are made within one second.
    this.clock = Math.max(this.clock + 1, Math.floor(Date.now() / 1000));
    const person: Person = { name: who.name, email: who.email, unix: this.clock };
    const data = { tree, parents: [...parents], message, author: person, committer: person };
    const sha = hashObject('commit', commitBody(data));
    if (!this.commits.has(sha)) this.commits.set(sha, { sha, ...data });
    return sha;
  }

  isAncestor(ancestor: string, descendant: string): boolean {
    const seen = new Set<string>();
    const stack = [descendant];
    while (stack.length) {
      const cur = stack.pop() as string;
      if (cur === ancestor) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const c = this.commits.get(cur);
      if (c) stack.push(...c.parents);
      if (seen.size > 1_000_000) return false;
    }
    return false;
  }
}

/** Puts a file (or a deletion) into a flat map, so a path is never both a file and a folder. */
function applyToFlat(flat: Map<string, FlatEntry>, repoPath: string, entry: FlatEntry | null) {
  const asDir = `${repoPath}/`;
  for (const p of [...flat.keys()]) if (p.startsWith(asDir)) flat.delete(p);
  const parts = repoPath.split('/');
  for (let i = 1; i < parts.length; i++) flat.delete(parts.slice(0, i).join('/'));
  if (entry) flat.set(repoPath, entry);
  else flat.delete(repoPath);
}

function toBuffer(v: string | Buffer): Buffer {
  return typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v);
}

/** GitHub wraps base64 contents at 60 characters. */
function base64Wrapped(buf: Buffer): string {
  const b64 = buf.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 60) lines.push(b64.slice(i, i + 60));
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function wantsRaw(accept: string | undefined): boolean {
  return /application\/vnd\.github(?:\.v3)?\.raw/i.test(String(accept || ''));
}

// ── server ───────────────────────────────────────────────────────────────────────────────────────────────────────

export async function startFakeGithub(opts: FakeGithubOptions = {}): Promise<FakeGithub> {
  const branch = opts.branch || 'main';
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const repo = new FakeRepo();
  const failures = new Map<FailKind, number>();
  const log: FakeRequest[] = [];
  let truncatedTrees = false;
  /** repo path → the sha the Contents API reports instead of the real one (setContentsSha) */
  const contentsShas = new Map<string, string>();
  let baseUrl = '';

  const takeFailure = (kind: FailKind): boolean => {
    const n = failures.get(kind) || 0;
    if (n <= 0) return false;
    if (n === 1) failures.delete(kind);
    else failures.set(kind, n - 1);
    return true;
  };

  const commitFiles = (
    files: Record<string, FakeFileValue>,
    message: string,
    who: { name: string; email: string },
    asRoot: boolean,
    mirrorDocPairs: boolean
  ): string => {
    const given = new Map<string, FakeFileValue>();
    for (const [p, v] of Object.entries(files || {})) given.set(validRepoPath(p), v);
    if (mirrorDocPairs) {
      for (const [a, b] of DOC_PAIRS) {
        if (given.has(a) && !given.has(b)) given.set(b, given.get(a) as FakeFileValue);
        else if (given.has(b) && !given.has(a)) given.set(a, given.get(b) as FakeFileValue);
      }
    }
    const flat = asRoot ? new Map<string, FlatEntry>() : repo.flatAt(repo.head);
    for (const [p, v] of given) {
      applyToFlat(flat, p, v === null ? null : { mode: '100644', type: 'blob', sha: repo.putBlob(toBuffer(v)) });
    }
    const tree = repo.putFlat(flat);
    const parents = asRoot || !repo.head ? [] : [repo.head];
    const sha = repo.makeCommit(tree, parents, message, who);
    repo.head = sha;
    return sha;
  };

  const readFileAt = (repoPath: string, commit?: string): string | null => {
    const c = commit ?? repo.head;
    if (!c) return null;
    const e = repo.flatAt(c).get(repoPath);
    const buf = e && e.type === 'blob' ? repo.blobs.get(e.sha) : undefined;
    return buf ? buf.toString('utf8') : null;
  };

  const fileShaAt = (repoPath: string, commit?: string): string | null => {
    const c = commit ?? repo.head;
    if (!c) return null;
    const e = repo.flatAt(c).get(repoPath);
    return e && e.type === 'blob' ? e.sha : null;
  };

  const setContentsSha = (repoPath: string, sha: string | null) => {
    const p = validRepoPath(repoPath);
    if (sha === null) {
      contentsShas.delete(p);
      return;
    }
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error(`setContentsSha: sha must be 40 hex characters or null (${String(sha).slice(0, 60)})`);
    contentsShas.set(p, sha);
  };

  const headFiles = (): { commit: string; files: Record<string, string> } => {
    const files: Record<string, string> = {};
    if (repo.head) {
      for (const [p, e] of repo.flatAt(repo.head)) {
        const buf = e.type === 'blob' ? repo.blobs.get(e.sha) : undefined;
        if (buf) files[p] = buf.toString('utf8');
      }
    }
    return { commit: repo.head || '', files };
  };

  const historyOf = () => {
    const out: Array<{ commit: string; message: string; parents: string[]; author: string }> = [];
    let cur = repo.head;
    while (cur && out.length < 10_000) {
      const c = repo.commits.get(cur);
      if (!c) break;
      out.push({ commit: c.sha, message: c.message, parents: [...c.parents], author: c.author.name });
      cur = c.parents[0] || null;
    }
    return out;
  };

  const apiUrl = (rest: string) => `${baseUrl}/repos/${opts.owner || 'owner'}/${opts.repo || 'repo'}/${rest}`;

  const commitJson = (c: CommitData) => ({
    sha: c.sha,
    node_id: `C_${c.sha.slice(0, 12)}`,
    url: apiUrl(`git/commits/${c.sha}`),
    html_url: `${baseUrl}/commit/${c.sha}`,
    author: { name: c.author.name, email: c.author.email, date: new Date(c.author.unix * 1000).toISOString() },
    committer: { name: c.committer.name, email: c.committer.email, date: new Date(c.committer.unix * 1000).toISOString() },
    tree: { sha: c.tree, url: apiUrl(`git/trees/${c.tree}`) },
    message: c.message,
    parents: c.parents.map((p) => ({ sha: p, url: apiUrl(`git/commits/${p}`), html_url: `${baseUrl}/commit/${p}` })),
    verification: { verified: false, reason: 'unsigned', signature: null, payload: null },
  });

  const refJson = (sha: string) => ({
    ref: `refs/heads/${branch}`,
    node_id: 'REF_fake',
    url: apiUrl(`git/refs/heads/${branch}`),
    object: { sha, type: 'commit', url: apiUrl(`git/commits/${sha}`) },
  });

  const treeItemJson = (it: TreeItem & { path?: string }) => ({
    path: it.path ?? it.name,
    mode: it.mode,
    type: it.type,
    sha: it.sha,
    ...(it.type === 'blob' ? { size: repo.blobs.get(it.sha)?.length ?? 0 } : {}),
    url: it.type === 'commit' ? undefined : apiUrl(`git/${it.type === 'tree' ? 'trees' : 'blobs'}/${it.sha}`),
  });

  const contentEntryJson = (repoPath: string, type: 'file' | 'dir', sha: string, size: number) => ({
    type,
    name: repoPath.split('/').pop() || repoPath,
    path: repoPath,
    sha,
    size,
    url: apiUrl(`contents/${repoPath}?ref=${branch}`),
    html_url: `${baseUrl}/blob/${branch}/${repoPath}`,
    git_url: apiUrl(`git/${type === 'dir' ? 'trees' : 'blobs'}/${sha}`),
    download_url: type === 'file' ? `${baseUrl}/raw/${branch}/${repoPath}` : null,
    _links: { self: apiUrl(`contents/${repoPath}?ref=${branch}`), git: apiUrl(`git/blobs/${sha}`), html: `${baseUrl}/blob/${branch}/${repoPath}` },
  });

  // ── handlers (each returns [status, body, contentType?]) ──

  type Reply = [number, unknown, string?];

  const getContents = (repoPath: string): Reply => {
    if (!repo.head) return [404, { message: 'This repository is empty.' }];
    const commit = repo.commits.get(repo.head) as CommitData;
    if (!repoPath) {
      return [200, (repo.trees.get(commit.tree) || []).map((it) => listingEntry(it, it.name))];
    }
    // Walk down the trees.
    let items = repo.trees.get(commit.tree) || [];
    const parts = repoPath.split('/');
    for (let i = 0; i < parts.length; i++) {
      const it = items.find((x) => x.name === parts[i]);
      if (!it) return [404, { message: 'Not Found' }];
      if (i === parts.length - 1) {
        if (it.type === 'tree') {
          return [200, (repo.trees.get(it.sha) || []).map((child) => listingEntry(child, `${repoPath}/${child.name}`))];
        }
        const buf = repo.blobs.get(it.sha) || Buffer.alloc(0);
        const sha = contentsShas.get(repoPath) ?? it.sha;
        return [200, { ...contentEntryJson(repoPath, 'file', sha, buf.length), encoding: 'base64', content: base64Wrapped(buf) }];
      }
      if (it.type !== 'tree') return [404, { message: 'Not Found' }];
      items = repo.trees.get(it.sha) || [];
    }
    return [404, { message: 'Not Found' }];
  };

  const listingEntry = (it: TreeItem, repoPath: string) =>
    contentEntryJson(
      repoPath,
      it.type === 'tree' ? 'dir' : 'file',
      it.type === 'blob' ? contentsShas.get(repoPath) ?? it.sha : it.sha,
      it.type === 'blob' ? repo.blobs.get(it.sha)?.length ?? 0 : 0
    );

  const putContents = (repoPath: string, body: any): Reply => {
    validRepoPath(repoPath);
    if (typeof body?.message !== 'string' || !body.message) return [422, { message: 'Invalid request.\n\n"message" wasn\'t supplied.' }];
    if (typeof body?.content !== 'string') return [422, { message: 'Invalid request.\n\n"content" wasn\'t supplied.' }];
    if (body.branch && body.branch !== branch) return [422, { message: `Branch ${body.branch} not found` }];
    const current = repo.head ? repo.flatAt(repo.head).get(repoPath) : undefined;
    if (current) {
      if (!body.sha) return [422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }];
      if (body.sha !== current.sha) return [409, { message: `${repoPath} does not match ${body.sha}` }];
    }
    const buf = Buffer.from(String(body.content), 'base64');
    const sha = commitFiles({ [repoPath]: buf }, body.message, API_AUTHOR, false, false);
    const c = repo.commits.get(sha) as CommitData;
    const blob = gitBlobSha(buf);
    return [current ? 200 : 201, { content: contentEntryJson(repoPath, 'file', blob, buf.length), commit: commitJson(c) }];
  };

  const getRef = (ref: string): Reply => {
    if (ref !== `heads/${branch}` || !repo.head) return [404, { message: 'Not Found' }];
    return [200, refJson(repo.head)];
  };

  const patchRef = (ref: string, body: any): Reply => {
    if (ref !== `heads/${branch}` || !repo.head) return [422, { message: 'Reference does not exist' }];
    if (takeFailure('patch-409')) return [409, { message: 'Reference cannot be updated (fake 409)' }];
    if (takeFailure('patch-422')) return [422, { message: 'Update is not a fast forward' }];
    const sha = String(body?.sha || '');
    if (!SHA_RE.test(sha) || !repo.commits.has(sha)) return [422, { message: 'Object does not exist' }];
    if (!body?.force && !repo.isAncestor(repo.head, sha)) return [422, { message: 'Update is not a fast forward' }];
    repo.head = sha;
    if (takeFailure('patch-apply-then-502')) return [502, { message: 'Server Error (fake: applied, answer lost)' }];
    return [200, refJson(sha)];
  };

  const getCommit = (sha: string): Reply => {
    const c = repo.commits.get(sha);
    return c ? [200, commitJson(c)] : [404, { message: 'Not Found' }];
  };

  const postCommit = (body: any): Reply => {
    const tree = String(body?.tree || '');
    if (typeof body?.message !== 'string') return [422, { message: 'Invalid request.\n\n"message" wasn\'t supplied.' }];
    if (!SHA_RE.test(tree)) return [422, { message: 'Invalid request.\n\n"tree" wasn\'t supplied.' }];
    const parents = Array.isArray(body?.parents) ? body.parents.map((p: unknown) => String(p)) : [];
    const who = body?.author && typeof body.author.name === 'string' ? { name: body.author.name, email: String(body.author.email || '') } : API_AUTHOR;
    const sha = repo.makeCommit(tree, parents, body.message, who);
    return [201, commitJson(repo.commits.get(sha) as CommitData)];
  };

  const getTree = (sha: string): Reply => {
    if (!repo.trees.has(sha)) return [404, { message: 'Not Found' }];
    // Always the flat recursive listing (the only form the callers ask for).
    const tree = repo.listRecursive(sha).map(treeItemJson);
    return [200, { sha, url: apiUrl(`git/trees/${sha}`), tree, truncated: truncatedTrees }];
  };

  const postTree = (body: any): Reply => {
    const base = body?.base_tree ? String(body.base_tree) : '';
    if (base && !repo.trees.has(base)) return [422, { message: 'base_tree is not a valid tree' }];
    if (!Array.isArray(body?.tree)) return [422, { message: 'Invalid request.\n\n"tree" wasn\'t supplied.' }];
    const flat = base ? repo.flatten(base) : new Map<string, FlatEntry>();
    for (const raw of body.tree) {
      const p = validRepoPath(raw?.path);
      if (raw?.sha === null && raw?.content === undefined) {
        applyToFlat(flat, p, null);
        continue;
      }
      const type = raw?.type || 'blob';
      if (type === 'tree') {
        const sub = String(raw?.sha || '');
        if (!repo.trees.has(sub)) return [422, { message: `tree.sha ${sub} is not a valid tree` }];
        applyToFlat(flat, p, null);
        for (const [sp, se] of repo.flatten(sub)) flat.set(`${p}/${sp}`, se);
        continue;
      }
      const mode = String(raw?.mode || '100644');
      if (type === 'commit') {
        applyToFlat(flat, p, { mode: '160000', type: 'commit', sha: String(raw?.sha || '') });
        continue;
      }
      if (!BLOB_MODES.has(mode)) return [422, { message: `Invalid tree mode ${mode}` }];
      let sha: string;
      if (typeof raw?.content === 'string') sha = repo.putBlob(Buffer.from(raw.content, 'utf8'));
      else {
        sha = String(raw?.sha || '');
        if (!repo.blobs.has(sha)) return [422, { message: `tree.sha ${sha} is not a valid blob` }];
      }
      applyToFlat(flat, p, { mode, type: 'blob', sha });
    }
    const sha = repo.putFlat(flat);
    const tree = (repo.trees.get(sha) || []).map((it) => treeItemJson(it));
    return [201, { sha, url: apiUrl(`git/trees/${sha}`), tree, truncated: false }];
  };

  const getBlob = (sha: string, accept: string | undefined): Reply => {
    if (takeFailure('blob-get-5xx')) return [502, { message: 'Server Error (fake)' }];
    const buf = repo.blobs.get(sha);
    if (!buf) return [404, { message: 'Not Found' }];
    if (wantsRaw(accept)) return [200, buf, 'application/vnd.github.raw; charset=utf-8'];
    return [200, { sha, node_id: `B_${sha.slice(0, 12)}`, size: buf.length, url: apiUrl(`git/blobs/${sha}`), content: base64Wrapped(buf), encoding: 'base64' }];
  };

  const postBlob = (body: any): Reply => {
    if (typeof body?.content !== 'string') return [422, { message: 'Invalid request.\n\n"content" wasn\'t supplied.' }];
    const encoding = String(body.encoding || 'utf-8').toLowerCase();
    if (encoding !== 'utf-8' && encoding !== 'utf8' && encoding !== 'base64') return [422, { message: `Invalid encoding ${encoding}` }];
    const buf = encoding === 'base64' ? Buffer.from(body.content, 'base64') : Buffer.from(body.content, 'utf8');
    const sha = repo.putBlob(buf);
    return [201, { sha, url: apiUrl(`git/blobs/${sha}`) }];
  };

  const adminValue = (v: unknown): FakeFileValue => {
    if (v === null) return null;
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && typeof (v as any).base64 === 'string') return Buffer.from((v as any).base64, 'base64');
    throw new HttpError(400, 'file values are strings, {base64} or null');
  };

  const admin = (method: string, sub: string, query: URLSearchParams, body: any): Reply => {
    if (method === 'GET' && sub === 'head') {
      if (query.get('list')) {
        const entries = repo.head
          ? [...repo.flatAt(repo.head)].map(([p, e]) => ({ path: p, sha: e.sha, size: repo.blobs.get(e.sha)?.length ?? 0 }))
          : [];
        return [200, { commit: repo.head || '', entries }];
      }
      return [200, headFiles()];
    }
    if (method === 'POST' && sub === 'commit') {
      const files: Record<string, FakeFileValue> = {};
      for (const [p, v] of Object.entries(body?.files || {})) files[p] = adminValue(v);
      const message = String(body?.message || (body?.seed ? 'seed (fake)' : 'Pages commit (fake)'));
      const commit = body?.seed ? api.seed(files, message) : api.commitAsPages(files, message);
      return [200, { commit }];
    }
    if (method === 'POST' && sub === 'fail') {
      const kind = String(body?.kind || '') as FailKind;
      if (!FAIL_KINDS.includes(kind)) return [400, { message: `unknown kind; use one of ${FAIL_KINDS.join(', ')}` }];
      api.failNext(kind, Number(body?.times) || 1);
      return [200, { ok: true }];
    }
    if (method === 'POST' && sub === 'truncated') {
      truncatedTrees = Boolean(body?.on);
      return [200, { ok: true, truncated: truncatedTrees }];
    }
    if (method === 'POST' && sub === 'contents-sha') {
      // {path, sha}: the Contents API reports `sha` for `path` (a stale answer); sha null restores the real one
      try {
        api.setContentsSha(String(body?.path || ''), body?.sha === null || body?.sha === undefined ? null : String(body.sha));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        return [400, { message: String((err as any)?.message || err) }];
      }
      return [200, { ok: true }];
    }
    if (method === 'GET' && sub === 'requests') return [200, { requests: log }];
    if (method === 'GET' && sub === 'history') return [200, { history: historyOf() }];
    return [404, { message: 'Not Found' }];
  };

  const route = (method: string, parts: string[], query: URLSearchParams, accept: string | undefined, body: any): Reply => {
    // parts: ['repos', owner, repo, ...rest]
    if (parts[0] !== 'repos' || parts.length < 4) return [404, { message: 'Not Found' }];
    const [, owner, name, ...rest] = parts;
    if ((opts.owner && owner.toLowerCase() !== opts.owner.toLowerCase()) || (opts.repo && name.toLowerCase() !== opts.repo.toLowerCase())) {
      return [404, { message: 'Not Found' }];
    }
    if (rest[0] === 'contents') {
      const repoPath = rest.slice(1).join('/');
      if (method === 'GET') return getContents(repoPath);
      if (method === 'PUT') return putContents(repoPath, body);
      return [404, { message: 'Not Found' }];
    }
    if (rest[0] !== 'git') return [404, { message: 'Not Found' }];
    const kind = rest[1];
    const arg = rest.slice(2).join('/');
    if ((kind === 'ref' || kind === 'refs') && method === 'GET') return getRef(arg);
    if (kind === 'refs' && method === 'PATCH') return patchRef(arg, body);
    if (kind === 'commits' && method === 'GET' && arg) return getCommit(arg);
    if (kind === 'commits' && method === 'POST' && !arg) return postCommit(body);
    if (kind === 'trees' && method === 'GET' && arg) return getTree(arg);
    if (kind === 'trees' && method === 'POST' && !arg) return postTree(body);
    if (kind === 'blobs' && method === 'GET' && arg) return getBlob(arg, accept);
    if (kind === 'blobs' && method === 'POST' && !arg) return postBlob(body);
    void query;
    return [404, { message: 'Not Found' }];
  };

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const record = (status: number) => {
      if (log.length >= MAX_LOGGED_REQUESTS) log.shift();
      log.push({ method, path: url.pathname, status, at: Date.now() });
    };
    const send = ([status, payload, type]: Reply) => {
      record(status);
      const isBuf = Buffer.isBuffer(payload);
      const bodyOut = isBuf
        ? (payload as Buffer)
        : Buffer.from(
            JSON.stringify(
              status >= 400 && payload && typeof payload === 'object' && !Array.isArray(payload) && !('documentation_url' in (payload as any))
                ? { ...(payload as any), documentation_url: 'https://docs.github.com/rest' }
                : payload
            ),
            'utf8'
          );
      res.writeHead(status, {
        'Content-Type': type || 'application/json; charset=utf-8',
        'Content-Length': String(bodyOut.length),
        'X-Fake-Github': '1',
      });
      res.end(bodyOut);
    };
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBody) tooBig = true;
      else chunks.push(c);
    });
    req.on('error', () => {});
    req.on('end', () => {
      try {
        if (tooBig) return send([413, { message: 'Request body too large' }]);
        let body: any = undefined;
        const raw = Buffer.concat(chunks);
        if (raw.length && method !== 'GET' && method !== 'HEAD') {
          try {
            body = JSON.parse(raw.toString('utf8'));
          } catch {
            return send([400, { message: 'Problems parsing JSON' }]);
          }
        }
        let parts: string[];
        try {
          parts = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
        } catch {
          return send([400, { message: 'Bad path' }]);
        }
        if (parts[0] === '__fake') {
          if (!opts.admin) return send([404, { message: 'Not Found' }]);
          return send(admin(method, parts.slice(1).join('/'), url.searchParams, body));
        }
        if (method === 'POST' && parts[3] === 'git' && parts[4] === 'blobs' && parts.length === 5 && takeFailure('blob-post-reset')) {
          record(0);
          req.socket.destroy();
          return;
        }
        return send(route(method, parts, url.searchParams, req.headers.accept, body));
      } catch (err) {
        if (err instanceof HttpError) return send([err.status, { message: err.message }]);
        return send([500, { message: `fake error: ${String((err as any)?.message || err)}` }]);
      }
    });
  });
  // Ensayo §20: with Node's 5 s keep-alive the fake closed idle connections that a busy client (a test server or this
  // process at background priority, a 10 MB list) was about to reuse: «fetch failed» / ECONNRESET at random. A long
  // keep-alive keeps the fake's own failures to the ones a test asks for (failNext; blob-post-reset for that one).
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  const api: FakeGithub = {
    url: baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      }),
    seed: (files, message = 'seed (fake)') => commitFiles(files, message, API_AUTHOR, true, false),
    commitAsPages: (files, message = 'Sync documentaries.json (GitHub Pages, fake)') => commitFiles(files, message, PAGES_AUTHOR, false, true),
    head: headFiles,
    headCommit: () => repo.head || '',
    readFile: readFileAt,
    fileSha: fileShaAt,
    history: historyOf,
    failNext: (kind, times = 1) => {
      if (!FAIL_KINDS.includes(kind)) throw new Error(`unknown fail kind ${kind}`);
      failures.set(kind, (failures.get(kind) || 0) + Math.max(1, Math.floor(times)));
    },
    setTruncatedTrees: (on) => {
      truncatedTrees = Boolean(on);
    },
    setContentsSha,
    requests: () => log.slice(),
  };
  return api;
}

// ── standalone CLI (rehearsal scripts) ───────────────────────────────────────────────────────────────────────────

/** Every file under `dir` as repo path → bytes (.git folders skipped). */
export function readSeedDir(dir: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (abs: string, rel: string) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(a, r);
      else if (ent.isFile()) out[r] = fs.readFileSync(a);
    }
  };
  walk(dir, '');
  return out;
}

/** The names of the files in `dir` under `repoDir`, with a small placeholder content (the voices: names only). */
export function namesOnly(dir: string, repoDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  } catch {}
  for (const n of names) out[`${repoDir.replace(/\/+$/, '')}/${n}`] = `fake placeholder for ${n}\n`;
  return out;
}

function parseCliArgs(argv: string[]) {
  const o: { port: number; seedDirs: string[]; seedNames: Array<[string, string]>; truncated: boolean; owner?: string; repo?: string; branch?: string } = {
    port: 0,
    seedDirs: [],
    seedNames: [],
    truncated: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`falta el valor de ${a}`);
      return v;
    };
    if (a === '--port') o.port = Number(next());
    else if (a === '--seed-dir') o.seedDirs.push(next());
    else if (a === '--seed-names') {
      const v = next();
      const eq = v.lastIndexOf('=');
      if (eq <= 0) throw new Error('--seed-names <carpeta>=<carpeta del repo>');
      o.seedNames.push([v.slice(0, eq), v.slice(eq + 1)]);
    } else if (a === '--truncated') o.truncated = true;
    else if (a === '--owner') o.owner = next();
    else if (a === '--repo') o.repo = next();
    else if (a === '--branch') o.branch = next();
    else throw new Error(`opción desconocida: ${a}`);
  }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) throw new Error('--port debe ser un número de puerto');
  if (o.port === 4200) throw new Error('el puerto 4200 es el del servidor real');
  return o;
}

async function cliMain(argv: string[]) {
  let o: ReturnType<typeof parseCliArgs>;
  try {
    o = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`[fakeGithub] ${String((err as any)?.message || err)}\n`);
    process.exit(2);
  }
  const fake = await startFakeGithub({ port: o.port, owner: o.owner, repo: o.repo, branch: o.branch, admin: true });
  const files: Record<string, FakeFileValue> = {};
  for (const d of o.seedDirs) Object.assign(files, readSeedDir(d));
  for (const [d, r] of o.seedNames) Object.assign(files, namesOnly(d, r));
  if (Object.keys(files).length) fake.seed(files, 'seed (fake, --seed-dir)');
  if (o.truncated) fake.setTruncatedTrees(true);
  process.stdout.write(`${JSON.stringify({ url: fake.url, head: fake.headCommit() })}\n`);
  const stop = () => {
    void fake.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) void cliMain(process.argv.slice(2));
