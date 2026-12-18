// tests/sync/fakeGithub.ts
// In-memory fake of the subset of the GitHub REST API used by server.ts.
// No dependencies beyond node: modules. Intended for node:test + tsx.

import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';

export interface FakeCall { method: string; url: string; status: number }
export interface FakeGithub {
  fetch: typeof fetch;                       // pass this instead of global fetch
  /** a commit made by "another device" on main: files = path -> utf-8 content (null deletes the path); returns the commit sha */
  commit(files: Record<string, string | null>, message: string, opts?: { parent?: string; date?: string }): string;
  head(): string;                            // current main commit sha
  blobOf(path: string, ref?: string): string | null;   // git blob sha of a path at ref (default head)
  read(path: string, ref?: string): string | null;     // content at ref
  commitInfo(sha: string): { message: string; parents: string[]; date: string; files: string[] } | null;
  failNext(route: RegExp, status: 409 | 422 | 500 | 'throw', n?: number): void;   // next n matching requests fail
  interleave(onPatch: () => void): void;     // runs once just before the next PATCH of refs/heads/main is applied (to inject an unrelated commit)
  calls: FakeCall[];
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

interface TreeEntry { name: string; mode: string; type: 'blob' | 'tree'; sha: string }
interface CommitObj { tree: string; parents: string[]; message: string; date: string }
interface FlatEntry { mode: string; sha: string }
interface LookupResult { type: 'blob' | 'tree'; mode: string; sha: string }
type Change =
  | { path: string; kind: 'blob'; mode: string; sha: string }
  | { path: string; kind: 'delete' }
  | { path: string; kind: 'tree'; sha: string };
type FailStatus = 409 | 422 | 500 | 'throw';

class HttpErr extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

function sha1(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex');
}

export function gitBlobSha(content: string | Buffer): string {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha1').update(`blob ${buf.byteLength}\0`).update(buf).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normPath(p: string): string {
  return p.split('/').filter(Boolean).join('/');
}

/** GitHub wraps base64 content at 60 chars with "\n" and a trailing newline. */
function wrapBase64(buf: Buffer): string {
  const b = buf.toString('base64');
  if (!b) return '';
  return (b.match(/.{1,60}/g) ?? []).join('\n') + '\n';
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

function notFound(message = 'Not Found'): HttpErr {
  return new HttpErr(404, { message, documentation_url: 'https://docs.github.com/rest' });
}

function parseBody(raw: string): any {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpErr(400, { message: 'Problems parsing JSON' });
  }
}

async function bodyToText(b: NonNullable<RequestInit['body']>): Promise<string> {
  if (typeof b === 'string') return b;
  return await new Response(b as ConstructorParameters<typeof Response>[0]).text();
}

function failMessage(status: number, method: string, rest: string): string {
  if (status === 422 && method === 'PATCH' && rest.startsWith('/git/refs/')) return 'Update is not a fast forward';
  if (status === 409 && rest.startsWith('/git/refs/')) return 'Reference cannot be updated';
  if (status === 409) return 'Conflict';
  if (status === 422) return 'Validation Failed';
  return 'Internal Server Error';
}

// ---------------------------------------------------------------------------
// factory
// ---------------------------------------------------------------------------

export function createFakeGithub(opts: { owner?: string; repo?: string; branch?: string; seed?: Record<string, string> } = {}): FakeGithub {
  const owner = opts.owner ?? 'o';
  const repo = opts.repo ?? 'r';
  const branch = opts.branch ?? 'main';
  const prefix = `/repos/${owner}/${repo}`;

  const blobs = new Map<string, Buffer>();
  const trees = new Map<string, TreeEntry[]>();
  const commits = new Map<string, CommitObj>();
  let headSha = '';
  const failures: Array<{ route: RegExp; status: FailStatus; remaining: number }> = [];
  let interleaveCb: (() => void) | null = null;
  const calls: FakeCall[] = [];

  // ---- object store -------------------------------------------------------

  function putBlob(buf: Buffer): string {
    const sha = gitBlobSha(buf);
    if (!blobs.has(sha)) blobs.set(sha, Buffer.from(buf));
    return sha;
  }

  function putTree(entries: TreeEntry[]): string {
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const ser = 'tree\0' + sorted.map((e) => `${e.mode} ${e.type} ${e.sha} ${e.name}\n`).join('');
    const sha = sha1(ser);
    if (!trees.has(sha)) trees.set(sha, sorted);
    return sha;
  }

  function putCommit(c: CommitObj): string {
    const ser =
      `tree ${c.tree}\n` +
      c.parents.map((p) => `parent ${p}\n`).join('') +
      `date ${c.date}\n\n${c.message}`;
    const sha = sha1('commit\0' + ser);
    if (!commits.has(sha)) commits.set(sha, { tree: c.tree, parents: [...c.parents], message: c.message, date: c.date });
    return sha;
  }

  const EMPTY_TREE = putTree([]);

  function flatten(treeSha: string, pfx = '', out: Map<string, FlatEntry> = new Map()): Map<string, FlatEntry> {
    const entries = trees.get(treeSha) ?? [];
    for (const e of entries) {
      const p = pfx ? `${pfx}/${e.name}` : e.name;
      if (e.type === 'tree') flatten(e.sha, p, out);
      else out.set(p, { mode: e.mode, sha: e.sha });
    }
    return out;
  }

  function buildTree(flat: Map<string, FlatEntry>): string {
    const direct: TreeEntry[] = [];
    const subs = new Map<string, Map<string, FlatEntry>>();
    for (const [p, v] of flat) {
      const i = p.indexOf('/');
      if (i < 0) {
        direct.push({ name: p, mode: v.mode, type: 'blob', sha: v.sha });
      } else {
        const d = p.slice(0, i);
        let m = subs.get(d);
        if (!m) {
          m = new Map();
          subs.set(d, m);
        }
        m.set(p.slice(i + 1), v);
      }
    }
    for (const [name, m] of subs) direct.push({ name, mode: '040000', type: 'tree', sha: buildTree(m) });
    return putTree(direct);
  }

  function applyChanges(base: string | null, changes: Change[]): string {
    const flat = base ? flatten(base) : new Map<string, FlatEntry>();
    const removeUnder = (p: string): void => {
      for (const k of [...flat.keys()]) if (k === p || k.startsWith(p + '/')) flat.delete(k);
    };
    const removeAncestors = (p: string): void => {
      const segs = p.split('/');
      for (let i = 1; i < segs.length; i++) flat.delete(segs.slice(0, i).join('/'));
    };
    for (const c of changes) {
      const p = normPath(c.path);
      if (!p) continue;
      if (c.kind === 'delete') {
        removeUnder(p);
      } else if (c.kind === 'blob') {
        removeUnder(p);
        removeAncestors(p);
        flat.set(p, { mode: c.mode, sha: c.sha });
      } else {
        removeUnder(p);
        removeAncestors(p);
        for (const [k, v] of flatten(c.sha)) flat.set(`${p}/${k}`, v);
      }
    }
    return buildTree(flat);
  }

  function lookup(treeSha: string, path: string): LookupResult | null {
    const p = normPath(path);
    if (!p) return { type: 'tree', mode: '040000', sha: treeSha };
    const segs = p.split('/');
    let cur = treeSha;
    for (let i = 0; i < segs.length; i++) {
      const entries = trees.get(cur);
      if (!entries) return null;
      const e = entries.find((x) => x.name === segs[i]);
      if (!e) return null;
      if (i === segs.length - 1) return { type: e.type, mode: e.mode, sha: e.sha };
      if (e.type !== 'tree') return null;
      cur = e.sha;
    }
    return null;
  }

  function resolveCommit(ref?: string | null): string | null {
    if (ref == null || ref === '') return headSha || null;
    let r = ref;
    if (r.startsWith('refs/')) r = r.slice(5);
    if (r.startsWith('heads/')) r = r.slice(6);
    if (r === branch) return headSha || null;
    if (commits.has(ref)) return ref;
    if (/^[0-9a-f]{4,39}$/i.test(ref)) {
      const lower = ref.toLowerCase();
      const hits = [...commits.keys()].filter((k) => k.startsWith(lower));
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  function isAncestor(anc: string, desc: string): boolean {
    const stack = [desc];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop() as string;
      if (cur === anc) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const c = commits.get(cur);
      if (c) stack.push(...c.parents);
    }
    return false;
  }

  function changedFiles(sha: string): Array<{ filename: string; status: 'added' | 'removed' | 'modified'; sha: string }> {
    const c = commits.get(sha);
    if (!c) return [];
    const cur = flatten(c.tree);
    const parent = c.parents[0] ? commits.get(c.parents[0]) : undefined;
    const prev = parent ? flatten(parent.tree) : new Map<string, FlatEntry>();
    const out: Array<{ filename: string; status: 'added' | 'removed' | 'modified'; sha: string }> = [];
    for (const [p, v] of cur) {
      const old = prev.get(p);
      if (!old) out.push({ filename: p, status: 'added', sha: v.sha });
      else if (old.sha !== v.sha || old.mode !== v.mode) out.push({ filename: p, status: 'modified', sha: v.sha });
    }
    for (const [p, v] of prev) if (!cur.has(p)) out.push({ filename: p, status: 'removed', sha: v.sha });
    out.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
    return out;
  }

  function touchesPath(sha: string, path: string): boolean {
    const c = commits.get(sha);
    if (!c) return false;
    const now = lookup(c.tree, path);
    const parent = c.parents[0] ? commits.get(c.parents[0]) : undefined;
    const before = parent ? lookup(parent.tree, path) : null;
    return (now?.sha ?? null) !== (before?.sha ?? null);
  }

  // ---- public helpers -----------------------------------------------------

  function makeCommit(files: Record<string, string | null>, message: string, o: { parent?: string; date?: string } = {}): string {
    const parent = o.parent ?? headSha;
    if (parent && !commits.has(parent)) throw new Error(`fakeGithub.commit: unknown parent ${parent}`);
    const base = parent ? (commits.get(parent) as CommitObj).tree : EMPTY_TREE;
    const changes = Object.entries(files).map(([path, content]): Change =>
      content === null
        ? { path, kind: 'delete' }
        : { path, kind: 'blob', mode: '100644', sha: putBlob(Buffer.from(content, 'utf8')) },
    );
    const tree = applyChanges(base, changes);
    const sha = putCommit({ tree, parents: parent ? [parent] : [], message, date: o.date ?? nowIso() });
    headSha = sha;
    return sha;
  }

  function blobOf(path: string, ref?: string): string | null {
    const c = resolveCommit(ref);
    if (!c) return null;
    const e = lookup((commits.get(c) as CommitObj).tree, path);
    return e && e.type === 'blob' ? e.sha : null;
  }

  function read(path: string, ref?: string): string | null {
    const s = blobOf(path, ref);
    if (!s) return null;
    const b = blobs.get(s);
    return b ? b.toString('utf8') : null;
  }

  // ---- JSON shapes --------------------------------------------------------

  function shapes(base: string) {
    const person = (date: string) => ({ name: 'fake', email: 'fake@example.com', date });

    const refBody = () => ({
      ref: `refs/heads/${branch}`,
      node_id: `REF_${headSha.slice(0, 12)}`,
      url: `${base}/git/refs/heads/${branch}`,
      object: { sha: headSha, type: 'commit', url: `${base}/git/commits/${headSha}` },
    });

    const gitCommit = (sha: string) => {
      const c = commits.get(sha) as CommitObj;
      return {
        sha,
        node_id: `C_${sha.slice(0, 12)}`,
        url: `${base}/git/commits/${sha}`,
        html_url: null,
        author: person(c.date),
        committer: person(c.date),
        tree: { sha: c.tree, url: `${base}/git/trees/${c.tree}` },
        message: c.message,
        parents: c.parents.map((p) => ({ sha: p, url: `${base}/git/commits/${p}` })),
        verification: { verified: false, reason: 'unsigned', signature: null, payload: null },
      };
    };

    const restCommit = (sha: string) => {
      const c = commits.get(sha) as CommitObj;
      return {
        sha,
        node_id: `C_${sha.slice(0, 12)}`,
        url: `${base}/commits/${sha}`,
        commit: {
          message: c.message,
          tree: { sha: c.tree, url: `${base}/git/trees/${c.tree}` },
          author: person(c.date),
          committer: person(c.date),
        },
        parents: c.parents.map((p) => ({ sha: p, url: `${base}/commits/${p}` })),
      };
    };

    const listTree = (sha: string, recursive: boolean, pfx = ''): Array<Record<string, unknown>> => {
      const out: Array<Record<string, unknown>> = [];
      for (const e of trees.get(sha) ?? []) {
        const path = pfx ? `${pfx}/${e.name}` : e.name;
        const item: Record<string, unknown> = { path, mode: e.mode, type: e.type, sha: e.sha };
        if (e.type === 'blob') {
          item.size = blobs.get(e.sha)?.byteLength ?? 0;
          item.url = `${base}/git/blobs/${e.sha}`;
        } else {
          item.url = `${base}/git/trees/${e.sha}`;
        }
        out.push(item);
        if (recursive && e.type === 'tree') out.push(...listTree(e.sha, true, path));
      }
      return out;
    };

    const contentMeta = (path: string, sha: string, type: 'file' | 'dir') => {
      const name = path.split('/').pop() ?? path;
      return {
        type,
        name,
        path,
        sha,
        size: type === 'file' ? blobs.get(sha)?.byteLength ?? 0 : 0,
        url: `${base}/contents/${path}?ref=${branch}`,
        git_url: type === 'file' ? `${base}/git/blobs/${sha}` : `${base}/git/trees/${sha}`,
        html_url: null,
        download_url: null,
      };
    };

    return { refBody, gitCommit, restCommit, listTree, contentMeta };
  }

  // ---- router -------------------------------------------------------------

  function route(method: string, rest: string, url: URL, headers: Headers, raw: string): Response {
    const base = `${url.origin}${prefix}`;
    const q = url.searchParams;
    const S = shapes(base);
    let m: RegExpMatchArray | null;

    // refs
    if ((m = rest.match(/^\/git\/(refs?)\/heads\/(.+)$/))) {
      const name = decodeURIComponent(m[2]);
      if (method === 'GET') {
        if (name !== branch) throw notFound();
        if (!headSha) throw new HttpErr(409, { message: 'Git Repository is empty.' });
        const etag = `"${headSha}"`;
        const inm = headers.get('if-none-match');
        if (inm && inm.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(etag)) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return json(200, S.refBody(), { etag });
      }
      if (method === 'PATCH' && m[1] === 'refs') {
        if (name !== branch) throw new HttpErr(422, { message: 'Reference does not exist' });
        const b = parseBody(raw);
        if (interleaveCb) {
          const cb = interleaveCb;
          interleaveCb = null;
          cb();
        }
        if (typeof b.sha !== 'string' || !commits.has(b.sha)) throw new HttpErr(422, { message: 'Object does not exist' });
        if (headSha && b.force !== true && !isAncestor(headSha, b.sha)) {
          throw new HttpErr(422, { message: 'Update is not a fast forward' });
        }
        headSha = b.sha;
        return json(200, S.refBody(), { etag: `"${headSha}"` });
      }
      throw notFound();
    }

    // git commits
    if ((m = rest.match(/^\/git\/commits\/([^/]+)$/)) && method === 'GET') {
      const sha = m[1];
      if (!commits.has(sha)) throw notFound();
      return json(200, S.gitCommit(sha));
    }
    if (rest === '/git/commits' && method === 'POST') {
      const b = parseBody(raw);
      if (typeof b.message !== 'string') throw new HttpErr(422, { message: 'Invalid request.\n\n"message" wasn\'t supplied.' });
      if (typeof b.tree !== 'string' || !trees.has(b.tree)) throw new HttpErr(422, { message: 'Tree SHA does not exist' });
      const parents: unknown = b.parents ?? [];
      if (!Array.isArray(parents)) throw new HttpErr(422, { message: 'Invalid request.' });
      for (const p of parents) {
        if (typeof p !== 'string' || !commits.has(p)) throw new HttpErr(422, { message: 'Parent SHA does not exist or is not a commit object' });
      }
      const date: string = b.author?.date ?? b.committer?.date ?? nowIso();
      const sha = putCommit({ tree: b.tree, parents: parents as string[], message: b.message, date });
      return json(201, S.gitCommit(sha));
    }

    // git trees
    if ((m = rest.match(/^\/git\/trees\/([^/]+)$/)) && method === 'GET') {
      let sha = decodeURIComponent(m[1]);
      if (!trees.has(sha)) {
        const c = resolveCommit(sha);
        if (!c) throw notFound();
        sha = (commits.get(c) as CommitObj).tree;
      }
      const rv = q.get('recursive');
      const recursive = rv !== null && rv !== '0' && rv !== 'false';
      return json(200, { sha, url: `${base}/git/trees/${sha}`, tree: S.listTree(sha, recursive), truncated: false });
    }
    if (rest === '/git/trees' && method === 'POST') {
      const b = parseBody(raw);
      if (!Array.isArray(b.tree)) throw new HttpErr(422, { message: 'Invalid tree info' });
      let baseTree: string | null = null;
      if (b.base_tree != null) {
        if (typeof b.base_tree !== 'string') throw new HttpErr(422, { message: 'Invalid tree info' });
        if (trees.has(b.base_tree)) baseTree = b.base_tree;
        else {
          const c = commits.get(b.base_tree);
          if (!c) throw new HttpErr(422, { message: 'base_tree is not a valid tree oid' });
          baseTree = c.tree;
        }
      }
      const changes: Change[] = [];
      for (const e of b.tree as any[]) {
        if (!e || typeof e.path !== 'string' || !normPath(e.path)) throw new HttpErr(422, { message: 'Invalid tree info' });
        const mode: string = typeof e.mode === 'string' ? e.mode : '100644';
        if (typeof e.content === 'string') {
          changes.push({ path: e.path, kind: 'blob', mode, sha: putBlob(Buffer.from(e.content, 'utf8')) });
        } else if (e.sha === null) {
          changes.push({ path: e.path, kind: 'delete' });
        } else if (typeof e.sha === 'string') {
          if (e.type === 'tree' || mode === '040000') {
            if (!trees.has(e.sha)) throw new HttpErr(422, { message: 'Invalid tree info' });
            changes.push({ path: e.path, kind: 'tree', sha: e.sha });
          } else {
            if (!blobs.has(e.sha)) throw new HttpErr(422, { message: 'Invalid tree info' });
            changes.push({ path: e.path, kind: 'blob', mode, sha: e.sha });
          }
        } else {
          throw new HttpErr(422, { message: 'Invalid tree info' });
        }
      }
      const sha = applyChanges(baseTree, changes);
      return json(201, { sha, url: `${base}/git/trees/${sha}`, tree: S.listTree(sha, false), truncated: false });
    }

    // git blobs
    if ((m = rest.match(/^\/git\/blobs\/([^/]+)$/)) && method === 'GET') {
      const sha = m[1];
      const buf = blobs.get(sha);
      if (!buf) throw notFound();
      return json(200, {
        sha,
        node_id: `B_${sha.slice(0, 12)}`,
        size: buf.byteLength,
        url: `${base}/git/blobs/${sha}`,
        content: wrapBase64(buf),
        encoding: 'base64',
      });
    }
    if (rest === '/git/blobs' && method === 'POST') {
      const b = parseBody(raw);
      if (typeof b.content !== 'string') throw new HttpErr(422, { message: 'Invalid request.\n\n"content" wasn\'t supplied.' });
      const enc = b.encoding ?? 'utf-8';
      if (enc !== 'utf-8' && enc !== 'utf8' && enc !== 'base64') throw new HttpErr(422, { message: 'Invalid encoding' });
      const buf = enc === 'base64' ? Buffer.from(b.content, 'base64') : Buffer.from(b.content, 'utf8');
      const sha = putBlob(buf);
      return json(201, { sha, url: `${base}/git/blobs/${sha}` });
    }

    // contents
    if ((m = rest.match(/^\/contents(?:\/(.*))?$/))) {
      const path = normPath((m[1] ?? '').split('/').map((s) => decodeURIComponent(s)).join('/'));

      if (method === 'GET') {
        const refQ = q.get('ref');
        const c = resolveCommit(refQ);
        if (!c) throw notFound(refQ ? `No commit found for the ref ${refQ}` : 'This repository is empty.');
        const e = lookup((commits.get(c) as CommitObj).tree, path);
        if (!e) throw notFound();
        if (e.type === 'blob') {
          const buf = blobs.get(e.sha) as Buffer;
          return json(200, { ...S.contentMeta(path, e.sha, 'file'), encoding: 'base64', content: wrapBase64(buf) });
        }
        const items = (trees.get(e.sha) ?? []).map((x) =>
          S.contentMeta(path ? `${path}/${x.name}` : x.name, x.sha, x.type === 'tree' ? 'dir' : 'file'),
        );
        return json(200, items);
      }

      // Not in the required subset, but GitHub supports it and server.ts touches /contents/<path>
      // in places that may write; implemented faithfully (create/update/delete a single file).
      if (method === 'PUT' || method === 'DELETE') {
        const b = parseBody(raw);
        if (!path) throw notFound();
        if (b.branch != null && b.branch !== branch) throw notFound(`Branch ${String(b.branch)} not found`);
        if (typeof b.message !== 'string') throw new HttpErr(422, { message: 'Invalid request.\n\n"message" wasn\'t supplied.' });
        const headTree = (commits.get(headSha) as CommitObj).tree;
        const existing = lookup(headTree, path);
        if (existing && existing.type === 'tree') throw new HttpErr(422, { message: 'Invalid request.' });
        const date: string = b.committer?.date ?? b.author?.date ?? nowIso();

        if (method === 'PUT') {
          if (typeof b.content !== 'string') throw new HttpErr(422, { message: 'Invalid request.\n\n"content" wasn\'t supplied.' });
          if (existing) {
            if (b.sha == null) throw new HttpErr(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
            if (b.sha !== existing.sha) throw new HttpErr(409, { message: `${path} does not match ${String(b.sha)}` });
          }
          const blobSha = putBlob(Buffer.from(b.content, 'base64'));
          const tree = applyChanges(headTree, [{ path, kind: 'blob', mode: '100644', sha: blobSha }]);
          headSha = putCommit({ tree, parents: [headSha], message: b.message, date });
          return json(existing ? 200 : 201, { content: S.contentMeta(path, blobSha, 'file'), commit: S.gitCommit(headSha) });
        }

        if (!existing) throw notFound();
        if (b.sha == null) throw new HttpErr(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
        if (b.sha !== existing.sha) throw new HttpErr(409, { message: `${path} does not match ${String(b.sha)}` });
        const tree = applyChanges(headTree, [{ path, kind: 'delete' }]);
        headSha = putCommit({ tree, parents: [headSha], message: b.message, date });
        return json(200, { content: null, commit: S.gitCommit(headSha) });
      }
      throw notFound();
    }

    // commits list
    if (rest === '/commits' && method === 'GET') {
      const shaQ = q.get('sha');
      const start = resolveCommit(shaQ);
      if (!start) throw notFound(shaQ ? `No commit found for SHA: ${shaQ}` : 'Git Repository is empty.');
      const pathQ = q.get('path');
      const path = pathQ ? normPath(pathQ) : '';
      const perPage = Math.min(100, Math.max(1, parseInt(q.get('per_page') ?? '30', 10) || 30));
      const page = Math.max(1, parseInt(q.get('page') ?? '1', 10) || 1);

      const matches: string[] = [];
      const seen = new Set<string>();
      let cur: string | undefined = start;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const c = commits.get(cur) as CommitObj;
        if (!path || touchesPath(cur, path)) matches.push(cur);
        cur = c.parents[0];
      }

      const slice = matches.slice((page - 1) * perPage, page * perPage);
      const extra: Record<string, string> = {};
      const lastPage = Math.max(1, Math.ceil(matches.length / perPage));
      if (page < lastPage) {
        const next = new URL(url.toString());
        next.searchParams.set('page', String(page + 1));
        const last = new URL(url.toString());
        last.searchParams.set('page', String(lastPage));
        extra.link = `<${next.toString()}>; rel="next", <${last.toString()}>; rel="last"`;
      }
      return json(200, slice.map((s) => S.restCommit(s)), extra);
    }

    // single commit
    if ((m = rest.match(/^\/commits\/(.+)$/)) && method === 'GET') {
      const sha = resolveCommit(decodeURIComponent(m[1]));
      if (!sha) throw new HttpErr(422, { message: `No commit found for SHA: ${m[1]}` });
      return json(200, {
        ...S.restCommit(sha),
        files: changedFiles(sha).map((f) => ({ ...f, additions: 0, deletions: 0, changes: 0 })),
      });
    }

    throw notFound();
  }

  // ---- fetch --------------------------------------------------------------

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let urlStr: string;
    let method: string;
    let headers: Headers;
    let raw = '';

    if (input instanceof Request) {
      urlStr = input.url;
      method = init?.method ?? input.method;
      headers = new Headers(init?.headers ?? input.headers);
      if (init?.body != null) raw = await bodyToText(init.body);
      else if (input.body) raw = await input.clone().text();
    } else {
      urlStr = input instanceof URL ? input.toString() : String(input);
      method = init?.method ?? 'GET';
      headers = new Headers(init?.headers);
      if (init?.body != null) raw = await bodyToText(init.body);
    }
    method = method.toUpperCase();

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      calls.push({ method, url: urlStr, status: 0 });
      throw new DOMException('This operation was aborted', 'AbortError');
    }

    const url = new URL(urlStr);
    const rest = url.pathname.startsWith(prefix + '/') ? url.pathname.slice(prefix.length) : url.pathname;
    const key = `${method} ${rest}`;

    const f = failures.find((x) => {
      if (x.remaining <= 0) return false;
      x.route.lastIndex = 0;
      return x.route.test(key);
    });
    if (f) {
      f.remaining--;
      if (f.remaining <= 0) failures.splice(failures.indexOf(f), 1);
      if (f.status === 'throw') {
        calls.push({ method, url: urlStr, status: 0 });
        throw new TypeError('fetch failed');
      }
      const res = json(f.status, { message: failMessage(f.status, method, rest), documentation_url: 'https://docs.github.com/rest' });
      calls.push({ method, url: urlStr, status: f.status });
      return res;
    }

    let res: Response;
    if (!url.pathname.startsWith(prefix + '/')) {
      res = json(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
    } else {
      try {
        res = route(method, rest, url, headers, raw);
      } catch (e: unknown) {
        if (e instanceof HttpErr) res = json(e.status, e.body);
        else res = json(500, { message: e instanceof Error ? e.message : String(e) });
      }
    }
    calls.push({ method, url: urlStr, status: res.status });
    return res;
  };

  // ---- seed ---------------------------------------------------------------

  makeCommit(opts.seed ?? {}, 'seed');

  return {
    fetch: fakeFetch as unknown as typeof fetch,
    commit: makeCommit,
    head: () => headSha,
    blobOf,
    read,
    commitInfo(sha: string) {
      const c = commits.get(sha);
      if (!c) return null;
      return {
        message: c.message,
        parents: [...c.parents],
        date: c.date,
        files: changedFiles(sha).map((f) => f.filename),
      };
    },
    failNext(route: RegExp, status: FailStatus, n = 1) {
      failures.push({ route, status, remaining: n });
    },
    interleave(onPatch: () => void) {
      interleaveCb = onPatch;
    },
    calls,
  };
}
