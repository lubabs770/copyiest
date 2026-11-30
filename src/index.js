// copyiest — edit copy on the live site, get a GitHub PR (and a merge) out of it.
// Web-standard APIs only (no node: imports), so it runs on Node 18+, Bun, Deno and Cloudflare Workers.
import { main } from './client-main.js';

const CLIENT_JS = `(${main})();\n`;
const utf8 = new TextDecoder();
// Only formats whose escaping we control. Server templates (PHP, ERB, EJS, Liquid…) are left out on purpose:
// a string there can be executable code we can't safely escape.
const TEXT_FILE = /\.(html?|[cm]?[jt]sx?|vue|svelte|astro|mdx?|json|ya?ml|txt)$/i;
const IGNORED = /(^|\/)(node_modules|dist|build|out|\.next|\.nuxt|\.svelte-kit|vendor|coverage|\.git)\/|(^|\/)(package-lock|npm-shrinkwrap|composer)\.json$|\.min\./;
const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte|astro)$/i;
const FORBIDDEN = /[<>{}`\\]/;
const MAX_FILE = 1_000_000;
const MAX_BODY = 100_000;

export class CopyiestError extends Error {
  constructor(message, status = 400, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What the browser shows vs. what the source may contain for the same character.
const VARIANTS = {
  "'": "(?:\\\\'|'|&apos;|&#0*39;|&#x0*27;|&rsquo;|&#0*8217;|’)",
  '’': "(?:’|&rsquo;|&#0*8217;|\\\\'|'|&apos;|&#0*39;|&#x0*27;)",
  '"': '(?:\\\\"|"|&quot;|&#0*34;)',
  '&': '(?:&amp;|&#0*38;|&)',
};

/** Regex that finds rendered text `text` in source code (whitespace-, entity- and escape-tolerant). */
export function pattern(text) {
  const t = norm(text);
  const body = t
    .split(' ')
    .map((word) => [...word].map((c) => VARIANTS[c] ?? esc(c)).join(''))
    .join('(?:\\s|&nbsp;|&#0*160;)+');
  const pre = /^\w/.test(t) ? '(?<!\\w)' : '';
  const post = /\w$/.test(t) ? '(?!\\w)' : '';
  return new RegExp(pre + body + post, 'g');
}

/** Minimal tar reader (ustar + pax/GNU long names). Strips GitHub's top-level `owner-repo-sha/` folder. */
export function untar(buf) {
  const files = new Map();
  let off = 0;
  let longName = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h[0] === 0) break;
    const str = (a, b) => utf8.decode(h.subarray(a, b)).replace(/\0[\s\S]*$/, '');
    const size = parseInt(str(124, 136).trim(), 8) || 0;
    const type = str(156, 157);
    const prefix = str(345, 500);
    const name = longName ?? (prefix ? `${prefix}/` : '') + str(0, 100);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(utf8.decode(data))?.[1] ?? null;
      continue;
    }
    if (type === 'L') {
      longName = utf8.decode(data).replace(/\0[\s\S]*$/, '');
      continue;
    }
    longName = null;
    if (type !== '0' && type !== '') continue; // dirs, symlinks, global headers
    const mode = parseInt(str(100, 108).trim(), 8) & 0o111 ? '100755' : '100644';
    files.set(name.replace(/^[^/]*\//, ''), { data, mode });
  }
  return files;
}

const gunzip = async (bytes) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());

async function sourceFiles(tarball, include) {
  const out = new Map();
  for (const [path, { data, mode }] of untar(await gunzip(tarball))) {
    if (!TEXT_FILE.test(path) || IGNORED.test(path) || data.length > MAX_FILE) continue;
    if (include?.length && !include.some((p) => path.startsWith(p))) continue;
    out.set(path, { text: utf8.decode(data), mode });
  }
  return out;
}

// Make the copywriter's text safe for the spot in the source it is going into.
function encode(to, file, hit, path) {
  if (!to) throw new Error('new text is empty');
  if (FORBIDDEN.test(to)) throw new Error('new text contains < > { } ` or \\, markup changes need a developer');
  if (/\.json$/i.test(path)) return JSON.stringify(to).slice(1, -1);
  if (file[hit.index - 1] === '=') throw new Error('text is an unquoted attribute, ask a developer');
  // Straight quotes are the only way left out of a string literal or attribute, so they become typographic.
  // ponytail: this changes ' to ’ even where a straight quote would be safe; a per-format parser could keep them.
  let out = to.replace(/"([^"]*)"/g, '“$1”').replace(/"/g, '”').replace(/'/g, '’');
  if (/\.ya?ml$/i.test(path) && /: | #|^[-?:,[\]&*!|>%@#]/.test(out)) {
    throw new Error('text needs YAML quoting (": ", " #" or a leading symbol), ask a developer');
  }
  if (/&(#\w+|\w+);/.test(hit.src)) out = out.replace(/&/g, '&amp;');
  return out;
}

const odd = (s, q) => (s.split(q).length - 1) % 2 === 1;
// In code files, only count hits that are displayed text: inside a string literal or between tags.
// ponytail: heuristic (line-local quote count, nearest < >), a JS/JSX parser would be exact.
function looksLikeCopy(text, i, end) {
  const line = text.slice(text.lastIndexOf('\n', i - 1) + 1, i).replace(/\\./g, '');
  if (['"', "'", '`'].some((q) => odd(line, q))) return true;
  const before = text.slice(Math.max(0, i - 5000), i).replace(/=>/g, '  ');
  const after = text.slice(end, end + 5000).replace(/=>/g, '  ');
  const lt = after.indexOf('<');
  const gt = after.indexOf('>');
  return before.lastIndexOf('>') > before.lastIndexOf('<') && lt !== -1 && (gt === -1 || lt < gt);
}

/**
 * Apply `edits` ([{from, to}]) to `files` (Map path → text). Each `from` must occur exactly once.
 * Returns Map path → new text. Throws CopyiestError(422) listing every edit that can't be applied.
 */
export function applyEdits(files, edits) {
  const byPath = new Map();
  const errors = [];
  for (const { from, to } of edits) {
    const re = pattern(from);
    const hits = [];
    for (const [path, text] of files) {
      for (const m of text.matchAll(re)) {
        const end = m.index + m[0].length;
        if (CODE_FILE.test(path) && !looksLikeCopy(text, m.index, end)) continue;
        if (/\.json$/i.test(path) && /^"\s*:/.test(text.slice(end, end + 20))) continue; // a key, not copy
        hits.push({ path, index: m.index, end, src: m[0] });
      }
    }
    if (hits.length !== 1) {
      const where = [...new Set(hits.map((h) => h.path))].join(', ');
      errors.push({ from, error: hits.length ? `ambiguous: found ${hits.length} times (${where})` : 'not found in the source' });
      continue;
    }
    const hit = hits[0];
    try {
      hit.out = encode(norm(to), files.get(hit.path), hit, hit.path);
    } catch (e) {
      errors.push({ from, error: e.message });
      continue;
    }
    if (!byPath.has(hit.path)) byPath.set(hit.path, []);
    byPath.get(hit.path).push(hit);
  }
  const changes = new Map();
  for (const [path, hits] of byPath) {
    let text = files.get(path);
    let floor = Infinity;
    for (const h of hits.sort((a, b) => b.index - a.index)) {
      if (h.end > floor) {
        errors.push({ from: h.src, error: 'overlaps another edit' });
        break;
      }
      text = text.slice(0, h.index) + h.out + text.slice(h.end);
      floor = h.index;
    }
    if (/\.json$/i.test(path)) {
      try {
        JSON.parse(text);
      } catch {
        errors.push({ from: path, error: 'edit would break JSON' });
      }
    }
    changes.set(path, text);
  }
  if (errors.length) throw new CopyiestError(`${errors.length} edit(s) could not be applied`, 422, errors);
  return changes;
}

async function gh(token, method, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'copyiest',
      ...(body && { 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new CopyiestError(`GitHub ${method} ${path} failed: ${res.status} ${await res.text()}`, 502);
  if (res.status === 204) return null;
  if (res.headers.get('content-type')?.includes('json')) {
    const json = await res.json();
    if (json?.errors) throw new CopyiestError(`GitHub GraphQL: ${json.errors.map((e) => e.message).join('; ')}`, 502);
    return json;
  }
  return new Uint8Array(await res.arrayBuffer());
}

const clip = (s, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const code = (s) => `\`${clip(norm(s)).replace(/`/g, "'")}\``;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Turn copy edits into a commit → branch → PR → (merge) on GitHub.
 * @returns {Promise<{url: string, number: number, branch: string, merged: boolean | 'auto'}>}
 */
export async function publish({ repo, token, edits, base, include, merge = 'auto', mergeMethod = 'squash', author, branchPrefix = 'copyiest/' }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new CopyiestError('copyiest: `repo` must look like "owner/name"', 500);
  if (!token) throw new CopyiestError('copyiest: `token` (GitHub token) is missing', 500);
  const api = (method, path, body) => gh(token, method, `/repos/${repo}${path}`, body);

  base ??= (await api('GET', '')).default_branch;
  const refPath = base.split('/').map(encodeURIComponent).join('/');
  const { object: { sha } } = await api('GET', `/git/ref/heads/${refPath}`);
  const files = await sourceFiles(await api('GET', `/tarball/${sha}`), include);
  const changes = applyEdits(new Map([...files].map(([p, f]) => [p, f.text])), edits);

  const summary = edits.map((e) => `- ${code(e.from)} → ${code(e.to)}`).join('\n');
  const title = edits.length === 1 ? `Copy: “${clip(norm(edits[0].to), 60)}”` : `Copy: ${edits.length} text changes`;
  const { tree } = await api('GET', `/git/commits/${sha}`);
  const newTree = await api('POST', '/git/trees', {
    base_tree: tree.sha,
    tree: [...changes].map(([path, content]) => ({ path, mode: files.get(path).mode, type: 'blob', content })),
  });
  const commit = await api('POST', '/git/commits', { message: `${title}\n\n${summary}`, tree: newTree.sha, parents: [sha] });
  const branch = `${branchPrefix}${new Date().toISOString().slice(0, 10)}-${commit.sha.slice(0, 7)}`;
  await api('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
  const who = author ? `Requested by **${author}** with` : 'Made with';
  const pr = await api('POST', '/pulls', {
    title,
    head: branch,
    base,
    body: `${summary}\n\n${who} [copyiest](https://github.com/lubabs770/copyiest).`,
  });

  let merged = false;
  if (merge === 'auto') {
    merged = await gh(token, 'POST', '/graphql', {
      query: 'mutation($id:ID!,$m:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$m}){clientMutationId}}',
      variables: { id: pr.node_id, m: mergeMethod.toUpperCase() },
    }).then(() => 'auto', () => false);
  }
  // Auto-merge refuses PRs that are already mergeable (no checks / no rules), so merge those directly.
  // ponytail: two tries, GitHub sometimes needs a moment to compute mergeability.
  for (let i = 0; merge && !merged && i < 2; i++) {
    if (i) await wait(2000);
    merged = await api('PUT', `/pulls/${pr.number}/merge`, { merge_method: mergeMethod }).then(() => true, () => false);
  }
  if (merged === true) await api('DELETE', `/git/refs/heads/${branch}`).catch(() => {});
  return { url: pr.html_url, number: pr.number, branch, merged };
}

function validate(body) {
  const edits = body?.edits;
  if (!Array.isArray(edits) || !edits.length || edits.length > 50) throw new CopyiestError('`edits` must be an array of 1–50 {from, to}');
  const clean = edits.map((e) => {
    if (typeof e?.from !== 'string' || typeof e?.to !== 'string' || !norm(e.from) || e.from.length > 2000 || e.to.length > 2000) {
      throw new CopyiestError('each edit needs `from` and `to` strings (max 2000 chars)');
    }
    return { from: e.from, to: e.to };
  }).filter((e) => norm(e.from) !== norm(e.to));
  if (!clean.length) throw new CopyiestError('nothing changed');
  const author = typeof body.author === 'string' ? body.author.replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 60).trim() : '';
  return { edits: clean, author: author || undefined };
}

// Can this token write to the repo? Catches the wrong-account token before a copywriter does any work.
// ponytail: cached per repo+token for a minute so toolbar loads can't burn the GitHub rate limit; no eviction, keys are few.
const repoChecks = new Map();
async function repoProblem({ repo, token }) {
  const key = `${repo}\n${token}`;
  const hit = repoChecks.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.error;
  let error = null;
  try {
    const r = await gh(token, 'GET', `/repos/${repo}`);
    if (r.permissions && !r.permissions.push) error = `the GitHub token can read ${repo} but not write to it`;
  } catch (e) {
    const status = Number(/failed: (\d+)/.exec(e.message)?.[1]);
    error = status === 401 ? 'the GitHub token is invalid or expired'
      : status === 404 || status === 403 ? `the GitHub token can't see ${repo} (wrong account, or the repo isn't granted to the token)`
      : null; // GitHub down or rate-limited: don't cry wolf, publish will report it
  }
  repoChecks.set(key, { at: Date.now(), error });
  return error;
}

// Framework-neutral core: returns {status, type, body} or null when the path isn't ours.
async function route(opts, { method, pathname, contentType, readJson, req }) {
  const path = (opts.path ?? '/copyiest').replace(/\/$/, '');
  if (pathname === `${path}/client.js` && method === 'GET') {
    return { status: 200, type: 'text/javascript; charset=utf-8', body: CLIENT_JS };
  }
  const json = (status, data) => ({ status, type: 'application/json', body: JSON.stringify(data) });
  // Lets the toolbar warn that publishing can't work, before anyone types. Names the missing setting, never a value.
  if (pathname === `${path}/status` && method === 'GET') {
    const error = opts.problem ?? (await repoProblem(opts));
    return json(200, error ? { ready: false, error } : { ready: true });
  }
  if (pathname !== `${path}/publish`) return null;
  try {
    if (method !== 'POST') return json(405, { error: 'POST only' });
    // Requiring JSON forces a CORS preflight, which blocks cross-site form posts (CSRF).
    if (!/^application\/json\b/i.test(contentType ?? '')) return json(415, { error: 'send application/json' });
    if (opts.problem) return json(500, { error: opts.problem });
    if (!(await opts.authorize(req))) return json(401, { error: 'not allowed to edit copy' });
    const { edits, author } = validate(await readJson());
    return json(200, await publish({ ...opts, edits, author }));
  } catch (e) {
    const known = e instanceof CopyiestError;
    if (!known || e.status >= 500) console.error('[copyiest]', e);
    return json(known ? e.status : 500, { error: known ? e.message : 'internal error', details: e.details });
  }
}

const header = (req, name) => (typeof req.headers.get === 'function' ? req.headers.get(name) : req.headers[name]) ?? '';

function sameSecret(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Options win; otherwise read env: COPYIEST_REPO (or Vercel's repo vars), COPYIEST_GITHUB_TOKEN, COPYIEST_SECRET.
 * With a secret and no `authorize`, a request may publish when it carries `x-copyiest-key: <secret>`
 * (the client sends it after the copywriter opens the site once with #copyiest=<secret>).
 */
export function resolveOptions(opts = {}, env = globalThis.process?.env ?? {}) {
  const vercel = env.VERCEL_GIT_REPO_OWNER && env.VERCEL_GIT_REPO_SLUG && `${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}`;
  const repo = opts.repo ?? env.COPYIEST_REPO ?? vercel;
  const token = opts.token ?? env.COPYIEST_GITHUB_TOKEN;
  const secret = opts.secret ?? env.COPYIEST_SECRET;
  const missing = [!repo && 'repo (COPYIEST_REPO)', !token && 'token (COPYIEST_GITHUB_TOKEN)', !opts.authorize && !secret && 'authorize(req) or COPYIEST_SECRET'];
  if (missing.some(Boolean)) throw new CopyiestError(`copyiest: missing ${missing.filter(Boolean).join(', ')}`, 500);
  if (!opts.authorize && secret.length < 16) throw new CopyiestError('copyiest: COPYIEST_SECRET must be at least 16 characters', 500);
  return { ...opts, repo, token, authorize: opts.authorize ?? ((req) => sameSecret(header(req, 'x-copyiest-key'), secret)) };
}

/** Node / Express / Connect middleware: `app.use(copyiest({...}))`. */
export function copyiest(opts) {
  const config = resolveOptions(opts); // throws at startup when misconfigured
  return async function copyiestMiddleware(req, res, next) {
    const { pathname } = new URL(req.url, 'http://localhost');
    const out = await route(config, {
      method: req.method,
      pathname,
      contentType: req.headers['content-type'],
      req,
      async readJson() {
        if (req.body && typeof req.body === 'object' && !ArrayBuffer.isView(req.body)) return req.body;
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > MAX_BODY) throw new CopyiestError('body too large', 413);
          chunks.push(c);
        }
        try {
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          throw new CopyiestError('invalid JSON');
        }
      },
    });
    if (!out) return next ? next() : ((res.statusCode = 404), res.end());
    res.writeHead(out.status, { 'content-type': out.type, 'cache-control': 'no-store' });
    res.end(out.body);
  };
}

/**
 * Fetch-API handler (Next.js route handlers, Hono, Bun, Deno, Remix, Cloudflare Workers): `(Request, env?) => Response`.
 * `env` (Workers bindings) fills in options the same way process.env does on Node.
 */
export function copyiestFetch(opts = {}) {
  let warned = false;
  return async function copyiestHandler(request, env) {
    let config;
    try {
      config = resolveOptions(opts, { ...globalThis.process?.env, ...(env && typeof env === 'object' ? env : {}) });
    } catch (e) {
      // Misconfigured: still serve the editor and /status (the toolbar shows the problem), refuse only publish.
      if (!warned) console.error('[copyiest]', e.message);
      warned = true;
      config = { ...opts, problem: e.message };
    }
    const out = await route(config, {
      method: request.method,
      pathname: new URL(request.url).pathname,
      contentType: request.headers.get('content-type'),
      req: request,
      async readJson() {
        if (Number(request.headers.get('content-length')) > MAX_BODY) throw new CopyiestError('body too large', 413);
        const text = await request.text();
        if (text.length > MAX_BODY) throw new CopyiestError('body too large', 413);
        try {
          return JSON.parse(text);
        } catch {
          throw new CopyiestError('invalid JSON');
        }
      },
    });
    if (!out) return new Response('Not found', { status: 404 });
    return new Response(out.body, { status: out.status, headers: { 'content-type': out.type, 'cache-control': 'no-store' } });
  };
}

export default copyiest;
