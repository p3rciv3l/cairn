// The browser-only build's stand-in for cairn's server, loaded before app.js.
// util.js's api() hands every request here; it goes to worker.js, where the real cairn library
// runs in Pyodide. Stored files are served by service_worker.js. Everything stays in this browser.
(function () {
  const BASE = (document.documentElement.dataset.base || '').replace(/\/+$/, '');
  const STATIC = BASE + '/static/';
  let worker = null;
  let nextId = 1;
  const waiting = new Map();
  let failed = null;
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });

  // ---- start-up screen ---------------------------------------------------------

  const splash = document.createElement('div');
  splash.id = 'boot';
  splash.setAttribute('role', 'status');
  splash.innerHTML = '<div><svg viewBox="4 4 56 56" aria-hidden="true"><path d="M20 18L29 8L44 7L50 4L45 12L35 19ZM8 37L17 26L46 24L58 21L49 32L20 37ZM4 60L14 45L50 43L60 46L52 56L16 58Z"/></svg>' +
    '<p class="boot-msg">Starting cairn in your browser…</p>' +
    '<p class="boot-sub">Everything you add stays on this device. The first visit downloads about 15&nbsp;MB.</p></div>';
  const say = (text, sub) => {
    splash.querySelector('.boot-msg').textContent = text;
    if (sub !== undefined) splash.querySelector('.boot-sub').textContent = sub;
  };
  const showSplash = () => document.body.append(splash);
  if (document.body) showSplash(); else document.addEventListener('DOMContentLoaded', showSplash);

  function fail(message, sub) {
    failed = new Error(message);
    say(message, sub || '');
    splash.classList.add('failed');
    markReady();
    for (const { reject } of waiting.values()) reject(failed);
    waiting.clear();
  }

  // ---- service worker (stored files) and the worker (everything else) ------------

  async function serviceWorker() {
    if (!('serviceWorker' in navigator)) throw new Error('This browser can’t run cairn offline (no service workers).');
    await navigator.serviceWorker.register(BASE + '/service_worker.js', { scope: BASE + '/' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
  }

  function startWorker() {
    worker = new Worker(STATIC + 'worker.js', { type: 'module' });
    worker.onmessage = ({ data }) => {
      if ('ready' in data) {
        if (data.ready) { splash.remove(); markReady(); }
        else fail('cairn couldn’t start in this browser.', data.error);
        return;
      }
      const pending = waiting.get(data.id);
      if (!pending) return;
      waiting.delete(data.id);
      if (data.error) pending.reject(new Error(data.error)); else pending.resolve(data.out);
    };
    worker.onerror = event => fail('cairn couldn’t start in this browser.', event.message || '');
  }

  async function start() {
    // One tab at a time owns the library: two would overwrite each other's saves.
    if (navigator.locks) {
      const got = await new Promise(resolve => {
        navigator.locks.request('cairn-library', { ifAvailable: true }, lock => {
          resolve(!!lock);
          return lock ? new Promise(() => {}) : undefined; // hold it for as long as this tab is open
        });
      });
      if (!got) return fail('cairn is already open in another tab.', 'Close that tab, then reload this one.');
    }
    try {
      await serviceWorker();
    } catch (err) {
      return fail('cairn couldn’t start in this browser.', err.message);
    }
    startWorker();
  }

  start();

  // ---- requests ------------------------------------------------------------------

  function send(req) {
    if (failed) return Promise.reject(failed);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, req }, req.body ? [req.body.buffer] : []);
    });
  }

  async function call(method, url, body) {
    await ready;
    if (failed) throw failed;
    const parsed = new URL(url, location.origin);
    let path = parsed.pathname;
    if (BASE && path.startsWith(BASE + '/api/')) path = path.slice(BASE.length);
    const req = { method, path, query: Object.fromEntries(parsed.searchParams), mime: '', body: null };
    if (body instanceof Blob) {
      req.body = new Uint8Array(await body.arrayBuffer());
      req.mime = body.type || 'application/octet-stream';
    } else if (body !== undefined) {
      req.body = new TextEncoder().encode(JSON.stringify(body));
      req.mime = 'application/json';
    }
    return send(req);
  }

  // stored files are addressed as /files/...; on Pages they live under the site's base path
  const FILE_KEYS = new Set(['file_url', 'thumb_url', 'display_url', 'srcset']);
  function rebase(value) {
    if (!BASE || !value || typeof value !== 'object') return value;
    if (Array.isArray(value)) { value.forEach(rebase); return value; }
    for (const [key, item] of Object.entries(value)) {
      if (FILE_KEYS.has(key) && typeof item === 'string') value[key] = item.replace(/(^|, )\/files\//g, `$1${BASE}/files/`);
      else rebase(item);
    }
    return value;
  }

  async function api(method, url, body) {
    const out = await call(method, url, body);
    const parsed = out.json !== undefined ? JSON.parse(out.json) : null;
    if (out.status < 200 || out.status >= 300) {
      throw new Error(parsed && typeof parsed.detail === 'string' ? parsed.detail : `${out.status}`);
    }
    return rebase(parsed);
  }

  // Links to the API (Download a channel, the JSON views) are answered here, not by a server.
  document.addEventListener('click', async event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('a[href]');
    if (!link) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith(BASE + '/api/')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const tab = link.hasAttribute('download') ? null : window.open('', '_blank');
    try {
      const out = await call('GET', url.pathname + url.search);
      let blob;
      let name = out.filename || 'cairn.json';
      if (out.data) blob = new Blob([out.data], { type: out.mime });
      else blob = new Blob([JSON.stringify(rebase(JSON.parse(out.json)), null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      if (tab) tab.location = href;
      else Object.assign(document.createElement('a'), { href, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (err) {
      tab?.close();
      console.error(err);
    }
  }, true);

  window.cairnBackend = { api, ready };
})();
