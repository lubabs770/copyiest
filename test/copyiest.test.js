import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { applyEdits, copyiestFetch, resolveOptions, untar } from '../src/index.js';

// Build a tiny ustar archive the way GitHub's tarball endpoint lays it out.
function tar(files) {
  const blocks = [];
  for (const [name, content, mode = 0o644] of files) {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(`repo-abc123/${name}`, 0);
    h.write(mode.toString(8).padStart(7, '0'), 100);
    h.write(data.length.toString(8).padStart(11, '0'), 124);
    h.write('0', 156);
    h.write('ustar', 257);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

test('untar strips the top folder and keeps the exec bit', () => {
  const files = untar(tar([['a/b.txt', 'hi'], ['run.sh', 'x', 0o755]]));
  assert.equal(files.get('a/b.txt').data.toString(), 'hi');
  assert.equal(files.get('a/b.txt').mode, '100644');
  assert.equal(files.get('run.sh').mode, '100755');
});

test('applyEdits matches across JSX line wraps and entities', () => {
  const files = new Map([
    ['src/Hero.jsx', `<h1>\n  Ship faster,\n  worry less\n</h1>\n<p>Don&apos;t wait</p>`],
    ['locales/en.json', `{"cta": "Start \\"free\\" trial"}`],
  ]);
  const out = applyEdits(files, [
    { from: 'Ship faster, worry less', to: 'Ship today' },
    { from: "Don't wait", to: "Don't stop" },
    { from: 'Start "free" trial', to: 'Try "it" free' },
  ]);
  assert.equal(out.get('src/Hero.jsx'), `<h1>\n  Ship today\n</h1>\n<p>Don’t stop</p>`);
  assert.deepEqual(JSON.parse(out.get('locales/en.json')), { cta: 'Try "it" free' });
});

test('applyEdits makes quotes typographic in string literals and refuses code injection', () => {
  const files = new Map([['src/copy.ts', `export const title = 'Welcome back';\nconst a = "Save"; const b = "Save";`]]);
  assert.equal(applyEdits(files, [{ from: 'Welcome back', to: "We're glad" }]).get('src/copy.ts').split('\n')[0],
    `export const title = 'We’re glad';`);
  assert.throws(() => applyEdits(files, [{ from: 'Welcome back', to: '{alert(1)}' }]), (e) => e.status === 422);
  assert.throws(() => applyEdits(files, [{ from: 'Save', to: 'Keep' }]), (e) => /ambiguous/.test(e.details[0].error));
  assert.throws(() => applyEdits(files, [{ from: 'Nope', to: 'x' }]), (e) => /not found/.test(e.details[0].error));
  // whole-word only: "Save" must not match inside "Saved"
  assert.throws(() => applyEdits(new Map([['a.html', 'Saved']]), [{ from: 'Save', to: 'x' }]), /could not be applied/);
});

test('review regressions: no breakout, no identifiers, no server templates', () => {
  const edit = (path, src, from, to) => applyEdits(new Map([[path, src]]), [{ from, to }]).get(path);
  // attribute breakout → quotes become typographic, can't close the attribute
  assert.equal(edit('a.html', '<img alt="Our team">', 'Our team', 'x" onerror=alert(1) data-x="'), '<img alt="x“ onerror=alert(1) data-x=”">');
  assert.equal(edit('a.jsx', '<p>She said "wow"</p>', 'wow', 'say "hi"'), '<p>She said "say “hi”"</p>');
  // identifiers are not copy; the visible text is
  assert.equal(edit('k.tsx', 'export function Checkout() { return <h1>Checkout</h1> }', 'Checkout', 'Pay now'),
    'export function Checkout() { return <h1>Pay now</h1> }');
  // JSON keys are not copy
  assert.equal(edit('en.json', '{"Save": "Save"}', 'Save', 'Keep'), '{"Save": "Keep"}');
  // YAML values that would change meaning are refused
  assert.throws(() => edit('a.yml', 'title: Hello world', 'Hello world', 'Note: read'), (e) => /YAML/.test(e.details[0].error));
  assert.throws(() => edit('a.html', '<input value=Hello>', 'Hello', 'x onfocus=alert(1)'), (e) => /unquoted/.test(e.details[0].error));
  assert.equal(edit('a.html', '<p>Hello&nbsp;world</p>', 'Hello world', 'Hi there'), '<p>Hi there</p>');
});

// src/a.php has the same text: PHP is never scanned (escaping there can't be done safely), so the edit stays unambiguous.
test('fetch handler: client script, auth, CSRF guard, and the full GitHub flow', async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = url.replace('https://api.github.com', '');
    const body = init.body && JSON.parse(init.body);
    calls.push([init.method, path, body]);
    const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } });
    if (init.headers?.authorization === 'Bearer other-account') return json({ message: 'Not Found' }, 404);
    if (init.headers?.authorization === 'Bearer read-only') return json({ default_branch: 'main', permissions: { push: false } });
    if (path === '/repos/o/r') return json({ default_branch: 'main' });
    if (path === '/repos/o/r/git/ref/heads/main') return json({ object: { sha: 'base1' } });
    if (path === '/repos/o/r/tarball/base1') return new Response(gzipSync(tar([['src/App.jsx', '<button>Sign up</button>'], ['src/a.php', "<?php echo 'Sign up';"]])));
    if (path === '/repos/o/r/git/commits/base1') return json({ tree: { sha: 'tree1' } });
    if (path === '/repos/o/r/git/trees') return json({ sha: 'tree2' });
    if (path === '/repos/o/r/git/commits') return json({ sha: 'commit2abcdef' });
    if (path === '/repos/o/r/git/refs') return json({});
    if (path === '/repos/o/r/pulls') return json({ number: 7, html_url: 'https://github.com/o/r/pull/7', node_id: 'PR_1' });
    if (path === '/graphql') return json({ errors: [{ message: 'Pull request is in clean status' }] });
    if (path === '/repos/o/r/pulls/7/merge') return json({ merged: true });
    if (path.startsWith('/repos/o/r/git/refs/heads/')) return new Response(null, { status: 204 });
    return json({ message: 'unexpected ' + path }, 404);
  };
  const handler = copyiestFetch({ repo: 'o/r', token: 't', authorize: (req) => req.headers.get('x-user') === 'writer' });
  const post = (headers, body) => handler(new Request('http://app/copyiest/publish', { method: 'POST', headers, body: JSON.stringify(body) }));
  const edit = { author: 'Ana <script>', edits: [{ from: 'Sign up', to: 'Join free' }] };

  assert.match(await (await handler(new Request('http://app/copyiest/client.js'))).text(), /window\.copyiest/);
  assert.equal((await handler(new Request('http://app/other'))).status, 404);
  // /status checks the token against the repo, so a wrong-account token shows in the toolbar before anyone edits
  const status = async (token) => (await copyiestFetch({ repo: 'o/r', token, authorize: () => true })(new Request('http://app/copyiest/status'))).json();
  assert.deepEqual(await status('t'), { ready: true });
  assert.match((await status('other-account')).error, /can't see o\/r/);
  assert.match((await status('read-only')).error, /not write/);
  assert.equal((await post({ 'content-type': 'text/plain', 'x-user': 'writer' }, edit)).status, 415);
  assert.equal((await post({ 'content-type': 'application/json' }, edit)).status, 401);

  const res = await post({ 'content-type': 'application/json', 'x-user': 'writer' }, edit);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { url: 'https://github.com/o/r/pull/7', number: 7, branch: `copyiest/${new Date().toISOString().slice(0, 10)}-commit2`, merged: true });
  const tree = calls.find(([, p]) => p === '/repos/o/r/git/trees')[2];
  assert.deepEqual(tree.tree, [{ path: 'src/App.jsx', mode: '100644', type: 'blob', content: '<button>Join free</button>' }]);
  const pr = calls.find(([, p]) => p === '/repos/o/r/pulls')[2];
  assert.match(pr.body, /Requested by \*\*Ana script\*\*/);
  assert.ok(calls.some(([m, p]) => m === 'DELETE' && p.startsWith('/repos/o/r/git/refs/heads/copyiest/')));
});

test('zero-config: env defaults and the COPYIEST_SECRET key check', async () => {
  const secret = 'k'.repeat(20);
  const env = { VERCEL_GIT_REPO_OWNER: 'o', VERCEL_GIT_REPO_SLUG: 'r', COPYIEST_GITHUB_TOKEN: 't', COPYIEST_SECRET: secret };
  const cfg = resolveOptions({}, env);
  assert.equal(cfg.repo, 'o/r');
  assert.equal(cfg.authorize(new Request('http://x', { headers: { 'x-copyiest-key': secret } })), true);
  assert.equal(cfg.authorize({ headers: { 'x-copyiest-key': secret.slice(1) + 'x' } }), false);
  assert.throws(() => resolveOptions({}, {}), /missing repo .*token .*authorize/);
  assert.throws(() => resolveOptions({}, { ...env, COPYIEST_SECRET: 'short' }), /16 characters/);
  // Workers-style env as the 2nd argument
  const handler = copyiestFetch();
  assert.equal((await handler(new Request('http://app/copyiest/client.js'), env)).status, 200);
  // Misconfigured: the editor still loads and /status says why; only publish is refused
  assert.equal((await handler(new Request('http://app/copyiest/client.js'), {})).status, 200);
  const status = await (await handler(new Request('http://app/copyiest/status'), {})).json();
  assert.equal(status.ready, false);
  assert.match(status.error, /missing repo/);
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  const bad = await handler(new Request('http://app/copyiest/publish', post), {});
  assert.equal(bad.status, 500);
  assert.match((await bad.json()).error, /missing repo/);
});
