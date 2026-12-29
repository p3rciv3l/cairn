// Serves the library's stored files (/files/...) in the browser-only build, the way server.py
// does: read from the IndexedDB the worker's IDBFS keeps them in, with Range support for media.
// Files that could carry script (SVG, HTML, ...) are sent inert, as the server sends them.

const SCOPE = new URL(self.registration.scope).pathname.replace(/\/$/, ''); // e.g. /cairn
const DB = '/cairn';                       // worker.js: IDBFS mount point = database name
const ROOT = '/cairn/library/files/';      // worker.js: the library's files folder
const INERT_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
const SHOWN = /^(image\/(jpeg|png|gif|webp|avif)|video\/|audio\/|application\/pdf$)/;

const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
  tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/vnd.microsoft.icon',
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg',
  aac: 'audio/aac', opus: 'audio/opus', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  html: 'text/html', htm: 'text/html', json: 'application/json', zip: 'application/zip',
};

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function readFile(key) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB);
    open.onupgradeneeded = () => open.transaction.abort(); // nothing stored yet: don't create it here
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('FILE_DATA')) { db.close(); return resolve(null); }
      const get = db.transaction('FILE_DATA', 'readonly').objectStore('FILE_DATA').get(key);
      get.onsuccess = () => { db.close(); resolve(get.result && get.result.contents || null); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
  });
}

async function serve(request, rel) {
  if (rel.startsWith('tmp/') || rel.split('/').includes('..')) return new Response('not found', { status: 404 });
  const bytes = await readFile(ROOT + rel);
  if (!bytes) return new Response('not found', { status: 404 });
  const ext = (rel.split('.').pop() || '').toLowerCase();
  const mime = TYPES[ext] || 'application/octet-stream';
  const headers = { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
                    'Cache-Control': 'no-cache' };
  if (!SHOWN.test(mime)) {
    headers['Content-Security-Policy'] = INERT_CSP;
    if (mime !== 'image/svg+xml' && mime !== 'text/plain') headers['Content-Disposition'] = 'attachment';
  }
  const size = bytes.byteLength;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(size - Number(range[2]), 0);
    let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
      ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  }
  return new Response(bytes, { headers: { ...headers, 'Content-Length': String(size) } });
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  const prefix = SCOPE + '/files/';
  if (!url.pathname.startsWith(prefix)) return;
  const rel = decodeURIComponent(url.pathname.slice(prefix.length));
  event.respondWith(serve(event.request, rel).catch(() => new Response('not found', { status: 404 })));
});
