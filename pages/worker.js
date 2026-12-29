// Runs cairn's Python library in the browser: Pyodide + the real cairn package, with the
// library folder (SQLite database and files) kept in IndexedDB. The page talks to it through
// backend.js (as a module worker: Pyodide ships as an ES module); the service worker reads stored files straight from the same IndexedDB.

import { loadPyodide } from 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs';

const PYODIDE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/'; // keep in step with the import above
const HOME = '/cairn';          // also the IndexedDB database's name (IDBFS uses the mount point)
const APP = '/app';
const HERE = new URL('./', self.location.href).href; // the site's py/ folder lives next to this file


let py = null;
let handle = null;
let queue = Promise.resolve();

const sync = populate => new Promise((resolve, reject) =>
  py.FS.syncfs(populate, err => (err ? reject(err) : resolve())));

async function boot() {
  const manifest = await (await fetch(HERE + 'py/manifest.json', { cache: 'no-cache' })).json();
  py = await loadPyodide({ indexURL: PYODIDE });
  py.FS.mkdirTree(HOME);
  py.FS.mount(py.FS.filesystems.IDBFS, {}, HOME);
  await sync(true);

  await py.loadPackage(['pillow', 'micropip']);
  const micropip = py.pyimport('micropip');
  await micropip.install(manifest.wheels.map(name => HERE + 'py/wheels/' + name), { deps: false });

  py.FS.mkdirTree(APP + '/cairn');
  await Promise.all(manifest.sources.map(async rel => {
    const text = await (await fetch(HERE + 'py/' + rel, { cache: 'no-cache' })).text();
    py.FS.writeFile(APP + '/' + rel, text);
  }));
  py.runPython(`import sys; sys.path.insert(0, ${JSON.stringify(APP)})`);
  const backend = py.pyimport('browser_backend');
  backend.open_library(HOME + '/library');
  handle = backend.handle;
  await sync(false);
}

async function request({ method, path, query, mime, body }) {
  const result = handle(method, path, JSON.stringify(query || {}), mime || '', body ?? undefined);
  const out = result.toJs({ dict_converter: Object.fromEntries });
  result.destroy();
  if (!['GET', 'HEAD'].includes(method.toUpperCase())) await sync(false);
  return out;
}

const ready = boot();

self.onmessage = event => {
  const { id, req } = event.data;
  queue = queue.then(async () => {
    try {
      await ready;
      const out = await request(req);
      self.postMessage({ id, out }, out.data ? [out.data.buffer] : []);
    } catch (err) {
      self.postMessage({ id, error: String(err && err.message || err) });
    }
  });
};

ready.then(() => self.postMessage({ ready: true }),
  err => self.postMessage({ ready: false, error: String(err && err.message || err) }));
