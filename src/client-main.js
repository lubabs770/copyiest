// The copyiest browser editor. Self-contained on purpose: the server sends it as `(${main})()`,
// so it must not reference anything outside this function.
// Turn on with #copyiest (or #copyiest=KEY when the server uses COPYIEST_SECRET); it is remembered.
export function main() {
  if (typeof window === 'undefined' || window.copyiest) return;
  const src = document.currentScript && document.currentScript.src;
  const base = window.COPYIEST_ENDPOINT || (src ? src.replace(/\/client\.js(\?.*)?$/, '') : '/copyiest');
  const SKIP = 'script,style,noscript,textarea,input,select,option,svg,code,pre,iframe,[data-copyiest-ignore]';
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const store = {
    get: (k) => { try { return localStorage.getItem('copyiest:' + k); } catch { return null; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem('copyiest:' + k) : localStorage.setItem('copyiest:' + k, v); } catch {} },
  };
  const before = new WeakMap(); // element → text when the copywriter started on it
  const edits = new Map(); // element → { from, to } for elements the copywriter actually typed in
  let editing = false;
  let host, ui, style, observer, scanTimer;

  // An edit only counts while the element still shows what was typed. If React/Vue re-rendered it
  // (route change, new data), the typed text is gone and so is the edit.
  const changes = () => [...edits]
    .filter(([el, e]) => el.isConnected && norm(el.textContent) === e.to && e.from !== e.to)
    .map(([el, e]) => ({ el, from: e.from, to: e.to }));

  // ponytail: only leaf elements (no child elements) are editable; text mixed with <a>/<b> needs a dev.
  const mark = () => {
    for (const el of document.body.querySelectorAll('*')) {
      if (el.children.length || el.hasAttribute('data-copyiest') || !norm(el.textContent) || el.closest(SKIP) || !el.getClientRects().length) continue;
      el.setAttribute('data-copyiest', '');
      try { el.contentEditable = 'plaintext-only'; } catch { el.contentEditable = 'true'; }
    }
  };

  function setEditing(on) {
    editing = on;
    style.disabled = !on;
    if (on) {
      mark();
      // SPA: routes and lazy content render after edit mode starts, keep marking new text.
      observer = new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(mark, 150); });
      observer.observe(document.body, { childList: true, subtree: true });
    } else {
      observer?.disconnect();
      clearTimeout(scanTimer);
      for (const el of document.querySelectorAll('[data-copyiest]')) { el.removeAttribute('contenteditable'); el.removeAttribute('data-copyiest'); }
    }
    render();
  }

  function render(msg) {
    const n = changes().length;
    ui.querySelector('#toggle').textContent = editing ? 'Done editing' : '✎ Edit copy';
    ui.querySelector('#publish').hidden = !n;
    ui.querySelector('#name').hidden = !n;
    ui.querySelector('#publish').textContent = `Publish ${n} change${n === 1 ? '' : 's'}`;
    if (msg !== undefined) ui.querySelector('#msg').replaceChildren(...[].concat(msg).filter(Boolean));
  }

  async function publish() {
    const list = changes();
    const btn = ui.querySelector('#publish');
    const author = ui.querySelector('#name').value.trim();
    store.set('name', author || null);
    btn.disabled = true;
    render('Opening a pull request…');
    try {
      const key = store.get('key');
      const res = await fetch(base + '/publish', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(key && { 'x-copyiest-key': key }) },
        body: JSON.stringify({ author, edits: list.map(({ from, to }) => ({ from, to })) }),
      });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) {
        const lines = (data.details || []).map((d) => `• “${d.from}”: ${d.error}`);
        return render([data.error || `HTTP ${res.status}`, ...lines].join('\n'));
      }
      for (const { el } of list) { edits.delete(el); el.removeAttribute('data-copyiest-changed'); }
      const a = Object.assign(document.createElement('a'), { href: data.url, target: '_blank', rel: 'noopener', textContent: `PR #${data.number}` });
      const state = data.merged === true ? ' merged ✓' : data.merged === 'auto' ? ' opened, merges itself when checks pass' : ' opened, waiting for review';
      render([a, state]);
    } catch (e) {
      render('Network error: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  }

  // While editing, clicks/keys on editable text must not trigger the app (links, buttons, hotkeys).
  const editable = (e) => editing && e.target instanceof Element && e.target.closest('[data-copyiest]');
  // Alt-click still follows links/buttons, so SPA routes stay reachable while editing.
  function onClick(e) { if (!e.altKey && editable(e)) { e.preventDefault(); e.stopPropagation(); } }
  function onFocus(e) {
    const el = editable(e);
    if (el && !edits.has(el)) before.set(el, norm(el.textContent));
  }
  function onKey(e) {
    const el = editable(e);
    if (!el) return;
    e.stopPropagation();
    if (e.key === ' ') e.preventDefault(); // buttons/links eat Space as "press"; type it ourselves
    if (e.type !== 'keydown') return;
    if (e.key === ' ') document.execCommand('insertText', false, ' ');
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
    if (e.key === 'Escape') {
      const from = (edits.get(el) || {}).from;
      // Write into the existing text node so React/Vue keep their reference to it.
      if (from != null) el.firstChild?.nodeType === 3 ? (el.firstChild.data = from) : (el.textContent = from);
      edits.delete(el);
      el.removeAttribute('data-copyiest-changed');
      el.blur();
      render();
    }
  }
  function onInput(e) {
    const el = editable(e);
    if (!el) return;
    const from = before.get(el) ?? norm(el.textContent);
    const to = norm(el.textContent);
    edits.set(el, { from, to });
    el.toggleAttribute('data-copyiest-changed', from !== to);
    render();
  }
  const listeners = [
    [window, 'click', onClick], [window, 'keydown', onKey], [window, 'keyup', onKey], [window, 'keypress', onKey],
    [document, 'focusin', onFocus], [document, 'input', onInput],
  ];

  function start() {
    if (host) return;
    store.set('on', '1');
    style = document.head.appendChild(document.createElement('style'));
    style.textContent = `[data-copyiest]{outline:1px dashed #8b5cf6;outline-offset:2px;cursor:text}
[data-copyiest]:focus{outline:2px solid #8b5cf6}[data-copyiest-changed]{outline:2px solid #f59e0b!important;background:#fef3c7;color:#111}`;
    style.disabled = true;
    host = document.body.appendChild(document.createElement('div'));
    host.setAttribute('data-copyiest-ignore', '');
    ui = host.attachShadow({ mode: 'open' });
    ui.innerHTML = `<style>
.bar{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;flex-wrap:wrap;gap:6px;align-items:center;max-width:min(420px,calc(100vw - 32px));
padding:8px;border-radius:12px;background:#18181b;color:#fafafa;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px #0005}
button,input{font:inherit;border-radius:8px;border:0;padding:6px 10px}button{cursor:pointer;background:#8b5cf6;color:#fff}
#close{background:transparent;color:#a1a1aa;padding:6px}input{background:#27272a;color:#fafafa;width:110px}
#msg,#warn{flex-basis:100%;white-space:pre-wrap}#msg:empty{display:none}#warn{color:#fbbf24}a{color:#c4b5fd}[hidden]{display:none}</style>
<div class="bar"><button id="toggle" title="Click text to edit it. Alt-click to follow links while editing."></button><input id="name" placeholder="Your name" hidden><button id="publish" hidden></button>
<button id="close" title="Turn off copyiest" aria-label="Turn off copyiest">×</button><div id="warn" role="alert" hidden></div><div id="msg" role="status"></div></div>`;
    ui.querySelector('#name').value = store.get('name') || '';
    ui.querySelector('#toggle').onclick = () => setEditing(!editing);
    ui.querySelector('#publish').onclick = publish;
    ui.querySelector('#close').onclick = stop;
    for (const [target, type, fn] of listeners) target.addEventListener(type, fn, true);
    render('');
    // Warn up front when the server can't publish (e.g. no GitHub token), instead of after the copywriter's work.
    fetch(base + '/status', { credentials: 'same-origin' }).then((r) => r.json()).then((s) => {
      if (s.ready !== false || !ui) return;
      const w = ui.querySelector('#warn');
      w.textContent = `⚠ Publishing is off: ${s.error}`;
      w.hidden = false;
    }).catch(() => {}); // older server without /status: say nothing
  }

  function stop() {
    if (!host) return;
    setEditing(false);
    store.set('on', null);
    store.set('key', null);
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn, true);
    host.remove();
    style.remove();
    host = ui = style = null;
  }

  window.copyiest = { start, stop, changes: () => changes().map(({ from, to }) => ({ from, to })) };
  const boot = () => {
    // #copyiest=KEY: keep the key, then drop it from the address bar (the hash never reaches servers or Referer).
    const m = /(?:^#|&)copyiest(?:=([^&]*))?/.exec(location.hash);
    if (m) {
      if (m[1]) store.set('key', decodeURIComponent(m[1]));
      history.replaceState(history.state, '', location.pathname + location.search);
    }
    if (m || /[?&]copyiest\b/.test(location.search) || store.get('on')) start();
  };
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', boot) : boot();
}
