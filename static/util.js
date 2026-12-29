// Small helpers shared by the app: DOM building, the API client, formatting, toasts.

// The path the app is served under: '' from the local server, e.g. '/cairn' on GitHub Pages
// (set by the page as <html data-base>). App routes are written without it and gain it here.
export const BASE = (document.documentElement.dataset.base || '').replace(/\/+$/, '');
export const withBase = url =>
  BASE && typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? BASE + url : url;
// An address's app route (its path with the base taken off), or null if it is outside the app.
export function routeOf(pathname) {
  if (!BASE) return pathname;
  if (pathname === BASE) return '/';
  return pathname.startsWith(BASE + '/') ? pathname.slice(BASE.length) : null;
}
export const here = () => routeOf(location.pathname) ?? location.pathname;

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'html') el.innerHTML = value; // only ever server-rendered, sanitised markdown
    else if (key === 'href') el.setAttribute('href', withBase(value));
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === '') continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export async function api(method, url, body) {
  // In the browser-only build (GitHub Pages) the library runs in a worker instead of a server.
  if (window.cairnBackend) return window.cairnBackend.api(method, url, body);
  const init = { method, headers: {} };
  if (body instanceof Blob) {
    init.body = body;
    init.headers['Content-Type'] = body.type || 'application/octet-stream';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new Error('cairn isn’t responding. Is it still running?');
  }
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const detail = (await response.json()).detail;
      if (typeof detail === 'string') message = detail;
    } catch { /* not json */ }
    throw new Error(message);
  }
  return response.json();
}

export const enc = encodeURIComponent;
export const isUrl = text => /^https?:\/\/\S+$/i.test(text.trim());
export const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

export function ago(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  const units = [['year', 31557600], ['month', 2629800], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [name, size] of units) {
    const n = Math.floor(seconds / size);
    if (n >= 1) return `${n} ${name}${n > 1 ? 's' : ''} ago`;
  }
  return 'just now';
}

export function day(iso) {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function bytes(n) {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function toast(message, { error = false, sticky = false } = {}) {
  const el = h('div', { class: 'toast' + (error ? ' error' : ''), role: error ? 'alert' : 'status' }, message);
  document.getElementById('toasts').append(el);
  let timer = sticky ? null : setTimeout(() => el.remove(), error ? 7000 : 2600);
  el.addEventListener('click', () => { clearTimeout(timer); el.remove(); });
  return { set(text) { el.textContent = text; }, close() { clearTimeout(timer); el.remove(); } };
}
