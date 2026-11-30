# copyiest

**Copywriters edit text on your live app. Every edit becomes a GitHub pull request that merges itself.**

Copywriters never open GitHub. Devs never get a "can you change this button text" ticket.

```
copywriter clicks text on the site → types → "Publish"
        │
        ▼
your server (copyiest middleware)
        │  finds that exact text in your repo's source
        ▼
GitHub: commit → branch → pull request → merge (when your rules allow)
        │
        ▼
your normal deploy ships it
```

No CMS, no database, no content keys, no migration. copyiest edits the text where it already lives: JSX/TSX, HTML, Vue/Svelte/Astro, i18n JSON, YAML, Markdown, string constants.

## Install

```sh
npm install copyiest
```

Zero dependencies. Runs on Node 18+, Bun, Deno and Cloudflare Workers (web-standard APIs only).

## Set up (2 minutes, zero config)

### 1. Set three env vars

```sh
COPYIEST_REPO=your-org/your-app        # optional on Vercel, read from its git vars
COPYIEST_GITHUB_TOKEN=github_pat_...   # see "GitHub token" below
COPYIEST_SECRET=$(openssl rand -hex 16) # the key you give your copywriters
```

### 2. Mount it (pick your stack)

**Express / Connect / plain Node `http`**

```js
import { copyiest } from 'copyiest';
app.use(copyiest());
```

**Hono** (Node, Bun, Deno, Cloudflare Workers)

```js
import { copyiestFetch } from 'copyiest';
const copy = copyiestFetch();
app.all('/copyiest/*', (c) => copy(c.req.raw, c.env)); // c.env: on Workers, env vars live in bindings
```

**Next.js (App Router)**

```js
// app/copyiest/[...path]/route.js
import { copyiestFetch } from 'copyiest';
const handler = copyiestFetch();
export { handler as GET, handler as POST };
```

**Bun / Deno / Workers without a framework**: `copyiestFetch()` is a plain `(Request, env?) => Response`.

### 3. Load the editor

Plain HTML or any server-rendered app:

```html
<script src="/copyiest/client.js" defer></script>
```

**React, Vue, Svelte, any SPA** with a bundler: import it once, anywhere (it does nothing during SSR):

```js
import 'copyiest/client';
```

Next.js App Router: put that import in a `'use client'` component rendered by your root layout, or use `<Script src="/copyiest/client.js" />`.

### 4. Hand your copywriter one link

```
https://your-app.com/#copyiest=<COPYIEST_SECRET>
```

They open it once. The key is saved in their browser and removed from the address bar (a `#hash` never reaches servers, logs or `Referer`). A toolbar appears: **✎ Edit copy**, click any text, type, **Publish**. The **×** on the toolbar turns it off and forgets the key.

### Using your own login instead of a shared key

```js
copyiest({ authorize: (req) => req.user?.role === 'copywriter' });
```

With `authorize`, no secret is needed. Turn the editor on with `?copyiest` or `#copyiest`.

### GitHub token

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repo with:

- **Contents**: read and write
- **Pull requests**: read and write

It stays on the server and never reaches the browser.

If the token is missing, expired, from the wrong account or read-only, the editor still loads and the toolbar says why publishing is off, before anyone edits. `GET /copyiest/status` returns the same check as `{ready, error}`.

To get merges that wait for CI, turn on **Settings → General → Allow auto-merge** in the repo. Turn on **Automatically delete head branches** too, so merged copy branches clean themselves up.

## SPAs and React

- Text that renders later (route changes, lazy components, data) becomes editable as it appears.
- **Alt-click** follows links and buttons while editing, so you can move between routes.
- If the framework re-renders an element you edited (new route, new data), that edit is dropped instead of publishing the wrong text. Edits survive until you publish, as long as they're on screen.
- copyiest only touches the DOM: no provider, no wrapper component, no changes to your code.

## Options

| Option | Default | |
|---|---|---|
| `repo` | `COPYIEST_REPO`, or Vercel's `VERCEL_GIT_REPO_OWNER`/`_SLUG` | `"owner/name"` |
| `token` | `COPYIEST_GITHUB_TOKEN` | GitHub token (server only) |
| `secret` | `COPYIEST_SECRET` | Shared key (16+ chars) for the default `authorize` |
| `authorize(req)` | key check against `secret` | Return `true` if this request may edit copy |
| `merge` | `'auto'` | `'auto'`: merge as soon as the repo's rules allow (waits for checks/reviews if you have them, merges right away if you don't). `'direct'`: merge now. `false`: only open the PR |
| `mergeMethod` | `'squash'` | `'squash'`, `'merge'` or `'rebase'` |
| `base` | repo default branch | Branch to edit and PR into |
| `include` | whole repo | Only search these path prefixes, e.g. `['src/', 'locales/']` |
| `path` | `'/copyiest'` | URL prefix for `client.js` and `publish` |
| `branchPrefix` | `'copyiest/'` | |

Your branch protection still applies. If `main` needs a review, the PR waits for one: copyiest never bypasses your rules.

## How it finds the text

1. Downloads the repo snapshot (one tarball request).
2. Searches source files for the text the copywriter changed. Line wraps, `&apos;`/`&amp;`/`&quot;`/`&nbsp;` entities and `\'` escapes are handled, and matches must be whole words. In JS/TS/JSX/Vue/Svelte, only displayed text counts (between tags or inside a string), so `function Checkout()` is never touched. JSON keys are never touched.
3. The text must appear **exactly once**. If "Learn more" is on 12 buttons, copyiest refuses and says where it found it, instead of guessing.
4. The new text is made safe for where it lands (see below).

## Safety

- There is no "open to everyone" mode: copyiest refuses to start without `authorize` or a 16+ character `COPYIEST_SECRET`. The key is compared in constant time.
- The publish endpoint only accepts `application/json`, so cross-site form posts (CSRF) are blocked by the browser's CORS preflight.
- New text containing `` < > { } ` \ `` is rejected: copy changes can't add markup or code.
- Straight quotes become typographic ones (`'` → `’`, `"x"` → `“x”`), so new text can never close a string literal or an HTML attribute. In `.json` the text is JSON-escaped instead, and the file is re-parsed before committing.
- Server-side templates (PHP, ERB, EJS, Liquid, Handlebars…) are never scanned: a string there can be executable code that can't be escaped safely.
- YAML values that would need quoting (`: `, ` #`, a leading symbol) and unquoted HTML attributes are refused with a message instead of guessed at.
- Every change is a normal PR in your history, revertable like any other.

## Limits

- Only text in elements with no child elements is editable. A paragraph with a `<a>` inside it: the link text is editable, the paragraph text around it is not.
- Text built at runtime (`` `Hello ${name}` ``, values from an API or CMS) is not in the source, so copyiest reports "not found".
- Scanned file types: `.html .js .jsx .ts .tsx .mjs .cjs .vue .svelte .astro .json .yml .yaml .md .mdx .txt`.
- Files over 1 MB, `node_modules`, `dist`, `build`, `.next`, and minified files are skipped.

## API without HTTP

```js
import { publish } from 'copyiest';

const pr = await publish({
  repo: 'your-org/your-app',
  token,
  edits: [{ from: 'Sign up', to: 'Join free' }],
  author: 'Ana',
});
// → { url, number, branch, merged: true | 'auto' | false }
```

## Try it locally

```sh
COPYIEST_REPO=you/fork-of-copyiest COPYIEST_GITHUB_TOKEN=... node example/server.js
# open http://localhost:3000/#copyiest
```

## License

MIT
