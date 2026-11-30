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

Node 18+. Zero dependencies.

## Set up (2 minutes)

### 1. Mount the server part

**Express / Connect / plain Node `http`**

```js
import express from 'express';
import { copyiest } from 'copyiest';

const app = express();
app.use(copyiest({
  repo: 'your-org/your-app',
  token: process.env.COPYIEST_GITHUB_TOKEN,
  // Who may edit copy? Use your own session/auth here.
  authorize: (req) => req.user?.role === 'copywriter',
}));
```

**Next.js (App Router), Hono, Bun, Deno, Remix**: anything with `Request → Response`:

```js
// app/copyiest/[...path]/route.js
import { copyiestFetch } from 'copyiest';

const handler = copyiestFetch({
  repo: 'your-org/your-app',
  token: process.env.COPYIEST_GITHUB_TOKEN,
  authorize: async (request) => (await getSession(request))?.isCopywriter,
});
export { handler as GET, handler as POST };
```

### 2. Add the editor to your pages

```html
<script src="/copyiest/client.js" defer></script>
```

Or from a bundler: `import 'copyiest/client'`.

The script does nothing until someone opens a page with `?copyiest` in the URL (remembered after that). Then a small toolbar appears: **✎ Edit copy**, click any text, type, **Publish**.

### 3. Make a GitHub token

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repo with:

- **Contents**: read and write
- **Pull requests**: read and write

Put it in `COPYIEST_GITHUB_TOKEN` on the server. It never reaches the browser.

To get merges that wait for CI, turn on **Settings → General → Allow auto-merge** in the repo. Turn on **Automatically delete head branches** too, so merged copy branches clean themselves up.

## Options

| Option | Default | |
|---|---|---|
| `repo` | required | `"owner/name"` |
| `token` | required | GitHub token (server only) |
| `authorize(req)` | required | Return `true` if this request may edit copy |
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

- `authorize` is required: there is no "open to everyone" default.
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
COPYIEST_REPO=you/some-test-repo COPYIEST_GITHUB_TOKEN=... node example/server.js
# open http://localhost:3000/?copyiest
```

## License

MIT
