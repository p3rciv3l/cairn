import { h, api, enc, isUrl, plural, ago, day, bytes, toast } from './util.js';

const $ = id => document.getElementById(id);
const els = {
  page: $('page'), overlay: $('overlay'), modal: $('modal'), crumbs: $('crumbs'),
  search: $('search'), dropzone: $('dropzone'),
};

// pagePath: what #page currently shows. page: its controller ({grid, channel, addFiles, addText, refresh}).
// viewer: the open block, if any. dirty: the page under the viewer is stale and must be redrawn.
const state = { pagePath: null, page: null, viewer: null, modal: null, dirty: false, token: 0 };

const BLOCK_PATH = /^\/b\/(\d+)$/;

/* ---- routing ------------------------------------------------------------- */

function navigate(to, { replace = false } = {}) {
  const toBlock = BLOCK_PATH.test(to.split('?')[0]);
  const fromBlock = BLOCK_PATH.test(location.pathname);
  // remember that the block was opened from inside the app, so closing it can simply go back
  const data = toBlock ? (fromBlock ? history.state : { viaApp: true }) : null;
  history[replace ? 'replaceState' : 'pushState'](data, '', to);
  route();
}

async function route() {
  closeModal();
  const path = location.pathname;
  const full = path + location.search;
  const block = BLOCK_PATH.exec(path);
  if (block) return openViewer(Number(block[1]));
  closeViewer();
  if (path !== '/search' && document.activeElement !== els.search) els.search.value = '';
  if (state.pagePath === full && !state.dirty) return; // back from a block: leave the grid as it was
  await renderPage(path, full);
}

async function renderPage(path, full) {
  const token = ++state.token;
  const samePage = state.pagePath === full;
  const scroll = samePage ? window.scrollY : 0;
  state.dirty = false;
  let match, page;
  try {
    if (path === '/') page = await homePage();
    else if (path === '/blocks') page = await blocksPage();
    else if ((match = /^\/c\/([^/]+)$/.exec(path))) page = await channelPage(decodeURIComponent(match[1]));
    else if (path === '/search') page = await searchPage();
    else if (path === '/about') page = await aboutPage();
    else if (path === '/save') page = await savePage();
    else page = notice('Nothing at this address.', 'Back to channels', '/');
  } catch (err) {
    page = notice(err.message, 'Back to channels', '/');
  }
  if (token !== state.token) return; // a newer navigation won
  state.page?.destroy?.();
  state.page = page;
  state.pagePath = full;
  setCrumbs(page.crumbs || [], page.hue);
  els.page.replaceChildren(page.el);
  page.mounted?.();
  window.scrollTo(0, scroll);
}

function setCrumbs(crumbs, hue) {
  const parts = [h('a', { href: '/', class: crumbs.length ? '' : 'here' }, 'cairn')];
  crumbs.forEach((crumb, i) => {
    parts.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'));
    const last = i === crumbs.length - 1;
    parts.push(crumb.href && !last
      ? h('a', { href: crumb.href }, crumb.label)
      : h('span', { class: 'here' + (last && hue != null ? ` hue-${hue}` : '') }, crumb.label));
  });
  els.crumbs.replaceChildren(...parts);
  document.title = crumbs.length ? `${crumbs[crumbs.length - 1].label} — cairn` : 'cairn';
}

function notice(message, actionLabel, href) {
  return {
    crumbs: [],
    el: h('div', { class: 'notice' }, h('h1', null, message), actionLabel ? h('a', { class: 'btn', href }, actionLabel) : null),
  };
}

/* ---- blocks: labels and tiles -------------------------------------------- */

function extOf(block) {
  const match = /\.([a-z0-9]{1,8})$/i.exec(block.filename || block.file || '');
  return match ? match[1].toUpperCase() : '';
}

function blockTitle(block) {
  return block.title || block.filename || (block.kind === 'text' ? '' : block.host) || '';
}

function kindLabel(block) {
  switch (block.kind) {
    case 'image': return 'Image';
    case 'text': return 'Text';
    case 'link': return 'Link';
    case 'media': return block.meta.site || (block.mime.startsWith('audio/') ? 'Audio' : 'Video');
    default: return 'File';
  }
}

function markdown(html, cls) {
  const el = h('div', { class: `md ${cls || ''}`, html });
  for (const a of el.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  return el;
}

function tileFace(block) {
  const img = block.thumb_url ? h('img', { src: block.thumb_url, alt: '', loading: 'lazy', draggable: false }) : null;
  const ext = extOf(block);
  switch (block.kind) {
    case 'text':
      return h('div', { class: 'tx md', html: block.html });
    case 'image':
      return img || h('div', { class: 'ph' }, h('div', { class: 'ph-ext' }, ext || 'IMG'), h('div', { class: 'ph-foot' }, block.filename));
    case 'link':
      return img || h('div', { class: 'ph' }, h('div', { class: 'ph-title' }, block.title || block.host), h('div', { class: 'ph-foot' }, block.host));
    case 'media':
      return [
        img || h('div', { class: 'ph' }, h('div', { class: 'ph-title' }, blockTitle(block)), h('div', { class: 'ph-foot' }, kindLabel(block))),
        img ? h('span', { class: 'badge' }, block.mime.startsWith('audio/') ? '♪' : '▶') : null,
      ];
    default:
      return [
        img || h('div', { class: 'ph' }, h('div', { class: 'ph-ext' }, ext || 'FILE'), h('div', { class: 'ph-foot' }, bytes(block.size))),
        img && ext ? h('span', { class: 'badge' }, ext) : null,
      ];
  }
}

function tileCaption(block) {
  const title = blockTitle(block);
  let sub = '';
  if (block.kind === 'link') sub = block.host;
  else if (block.kind === 'media') sub = kindLabel(block);
  else if (block.kind === 'attachment') sub = [extOf(block), bytes(block.size)].filter(Boolean).join(' · ');
  else if (block.kind === 'image') sub = block.host;
  return h('div', { class: 'tile-cap' },
    h('div', { class: 'tile-title' }, title || ' '),
    sub && sub !== title ? h('div', { class: 'tile-sub' }, sub) : null);
}

const keyOf = item => `${item.type}:${item.id}`;

function makeTile(item, grid) {
  if (item.type === 'channel') {
    return h('div', {
      class: `tile tile-channel hue-${item.hue}`, draggable: !!(grid.sortable && item.connection_id),
      dataset: { key: keyOf(item), conn: item.connection_id || '' },
    },
      h('a', { class: 'tile-link', href: `/c/${enc(item.slug)}`, draggable: false },
        h('div', { class: 'tile-face' },
          h('div', { class: 'ch-title' }, item.title),
          h('div', { class: 'ch-count' }, plural(item.count, 'block'))),
        h('div', { class: 'tile-cap' }, h('div', { class: 'tile-sub' }, 'Channel'))),
      grid.channel && item.connection_id ? h('button', {
        class: 'tile-act', type: 'button', title: `Remove from ${grid.channel.title}`,
        onclick: () => grid.disconnectChild(item),
      }, 'Remove') : null);
  }
  return h('div', {
    class: `tile tile-${item.kind}`, draggable: !!(grid.sortable && item.connection_id),
    dataset: { key: keyOf(item), blockId: item.id, conn: item.connection_id || '' },
  },
    h('a', { class: 'tile-link', href: `/b/${item.id}`, draggable: false, 'aria-label': blockTitle(item) || `${kindLabel(item)} block` },
      h('div', { class: 'tile-face' }, tileFace(item)),
      tileCaption(item)),
    h('button', { class: 'tile-act', type: 'button', title: 'Connect to a channel', onclick: () => connectDialog({ block: item }) }, 'Connect'));
}

/* ---- the grid: paging, adding, removing, drag to reorder ------------------ */

const PAGE_SIZE = 60;

function createGrid({ load, first = null, lead = [], channel = null, sortable = false, empty = '' }) {
  const el = h('div', { class: 'grid' });
  const sentinel = h('div', { class: 'sentinel' });
  const emptyEl = empty ? h('div', { class: 'notice', hidden: true }, h('p', null, empty)) : null;
  const grid = {
    el: h('div', null, el, emptyEl, sentinel),
    items: new Map(), channel, sortable, done: false, loading: false,
  };
  let offset = 0; // how many of the server's rows we hold, kept in step with local adds and removes
  const leads = [lead].flat();
  el.append(...leads);
  const lastLead = () => leads[leads.length - 1] || null;

  const refreshEmpty = () => {
    if (emptyEl) emptyEl.hidden = !(grid.done && grid.items.size === 0 && !el.querySelector('.tile-pending'));
  };

  function take(result) {
    for (const item of result.items) {
      if (grid.items.has(keyOf(item))) continue;
      grid.items.set(keyOf(item), item);
      el.append(makeTile(item, grid));
    }
    offset += result.items.length;
    if (result.items.length < PAGE_SIZE || offset >= result.total) grid.done = true;
    refreshEmpty();
  }

  const watcher = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) grid.more();
  }, { rootMargin: '900px' });

  grid.more = async () => {
    if (grid.loading || grid.done) return;
    grid.loading = true;
    try {
      take(await load(offset, PAGE_SIZE));
    } catch (err) {
      grid.done = true;
      toast(err.message, { error: true });
    }
    grid.loading = false;
    // re-arm: the sentinel may still be on screen after a short page
    watcher.unobserve(sentinel);
    if (!grid.done) watcher.observe(sentinel);
  };

  grid.blockIds = () => [...el.querySelectorAll('.tile[data-block-id]')].map(t => Number(t.dataset.blockId));

  const insertFirst = node => {
    const anchor = lastLead();
    if (anchor) anchor.after(node); else el.prepend(node);
  };

  grid.prepend = item => {
    if (grid.items.has(keyOf(item))) return;
    grid.items.set(keyOf(item), item);
    insertFirst(makeTile(item, grid));
    offset++;
    refreshEmpty();
  };

  grid.pending = label => {
    const tile = h('div', { class: 'tile tile-pending' },
      h('div', { class: 'tile-face' }, h('div', { class: 'spinner' }), h('div', { class: 'pending-label' }, label)),
      h('div', { class: 'tile-cap' }, h('div', { class: 'tile-sub' }, 'Saving…')));
    insertFirst(tile);
    return {
      done(item) {
        grid.items.set(keyOf(item), item);
        tile.replaceWith(makeTile(item, grid));
        offset++;
      },
      fail() { tile.remove(); refreshEmpty(); },
    };
  };

  grid.remove = key => {
    if (!grid.items.delete(key)) return;
    el.querySelector(`.tile[data-key="${key}"]`)?.remove();
    offset = Math.max(0, offset - 1);
    refreshEmpty();
  };

  grid.update = block => {
    const key = keyOf(block);
    const old = grid.items.get(key);
    if (!old) return;
    const merged = { ...block, connection_id: old.connection_id, connected_at: old.connected_at };
    grid.items.set(key, merged);
    el.querySelector(`.tile[data-key="${key}"]`)?.replaceWith(makeTile(merged, grid));
  };

  grid.disconnectChild = async child => {
    try {
      await api('DELETE', `/api/connections?channel=${enc(channel.slug)}&child=${enc(child.slug)}`);
      grid.remove(keyOf(child));
      state.page?.refresh?.();
      toast(`Removed “${child.title}” from this channel`);
    } catch (err) { toast(err.message, { error: true }); }
  };

  if (sortable) enableReorder(el, channel);
  grid.destroy = () => watcher.disconnect();

  if (first) take(first);
  if (!grid.done) watcher.observe(sentinel);
  return grid;
}

function enableReorder(el, channel) {
  let dragging = null;
  const clearMarks = () => el.querySelectorAll('.drop-before, .drop-after').forEach(t => t.classList.remove('drop-before', 'drop-after'));
  const finish = () => { dragging?.classList.remove('dragging'); dragging = null; clearMarks(); };

  el.addEventListener('dragstart', event => {
    const tile = event.target.closest?.('.tile[data-conn]');
    if (!tile || !tile.dataset.conn) return;
    dragging = tile;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-cairn-connection', tile.dataset.conn);
    requestAnimationFrame(() => tile.classList.add('dragging'));
  });
  el.addEventListener('dragover', event => {
    if (!dragging) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    clearMarks();
    const over = event.target.closest?.('.tile[data-conn]');
    if (!over || over === dragging || !over.dataset.conn) return;
    const box = over.getBoundingClientRect();
    over.classList.add(event.clientX > box.left + box.width / 2 ? 'drop-after' : 'drop-before');
  });
  el.addEventListener('drop', async event => {
    if (!dragging) return;
    event.preventDefault();
    const target = el.querySelector('.drop-before, .drop-after');
    const moved = dragging;
    if (target) {
      if (target.classList.contains('drop-after')) target.after(moved); else target.before(moved);
      const next = moved.nextElementSibling?.dataset?.conn;
      const previous = moved.previousElementSibling?.dataset?.conn;
      const body = { connection_id: Number(moved.dataset.conn) };
      if (next) body.before = Number(next); else if (previous) body.after = Number(previous);
      finish();
      try {
        await api('POST', `/api/channels/${enc(channel.slug)}/reorder`, body);
      } catch (err) {
        toast(`Couldn’t save the new order: ${err.message}`, { error: true });
        state.dirty = true;
        route();
      }
    } else finish();
  });
  el.addEventListener('dragend', finish);
}

/* ---- pages --------------------------------------------------------------- */

function subnav(active, right) {
  const tab = (id, label, href) => h('a', { href, class: active === id ? 'on' : '' }, label);
  return h('div', { class: 'subnav' },
    h('div', { class: 'tabs' }, tab('channels', 'Channels', '/'), tab('blocks', 'Blocks', '/blocks')),
    right || null);
}

function stripChip(item) {
  if (item.type === 'channel') {
    return h('a', { class: `chip chip-channel hue-${item.hue}`, href: `/c/${enc(item.slug)}`, title: item.title }, item.title);
  }
  let inner;
  if (item.thumb_url) inner = h('img', { src: item.thumb_url, alt: '', loading: 'lazy' });
  else if (item.kind === 'text') inner = h('div', { class: 'chip-note' }, item.content.slice(0, 160));
  else inner = h('div', { class: 'chip-label' }, extOf(item) || item.host || kindLabel(item));
  return h('a', { class: `chip chip-${item.kind}`, href: `/b/${item.id}`, title: blockTitle(item) || kindLabel(item) }, inner);
}

async function homePage() {
  const sort = localStorage.getItem('cairn-sort') || 'updated';
  const channels = await api('GET', `/api/channels?sort=${sort}&preview=8`);
  const select = h('select', {
    'aria-label': 'Sort channels',
    onchange: event => { localStorage.setItem('cairn-sort', event.target.value); state.dirty = true; route(); },
  }, [['updated', 'Recently updated'], ['created', 'Newest'], ['title', 'A–Z']].map(([value, label]) =>
    h('option', { value, selected: value === sort }, label)));

  const body = channels.length
    ? h('div', { class: 'rows' }, channels.map(channel =>
      h('section', { class: `row hue-${channel.hue}` },
        h('div', null,
          h('a', { class: 'row-title', href: `/c/${enc(channel.slug)}` }, channel.title),
          h('div', { class: 'row-meta' }, `${plural(channel.count, 'block')} · ${ago(channel.updated_at)}`)),
        h('div', { class: 'row-strip' },
          channel.preview.length ? channel.preview.map(stripChip) : h('span', { class: 'row-empty' }, 'Empty')))))
    : h('div', { class: 'notice' },
      h('h1', null, 'Your library is empty.'),
      h('p', null, 'Channels hold images, links, notes and files. Start with one.'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => channelDialog() }, 'New channel'));

  return { crumbs: [], el: h('div', null, subnav('channels', channels.length > 1 ? select : null), body) };
}

async function blocksPage() {
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind') || '';
  const unconnected = params.get('unconnected') === '1';
  const query = `${kind ? `&kind=${enc(kind)}` : ''}${unconnected ? '&unconnected=true' : ''}`;
  const load = (offset, limit) => api('GET', `/api/blocks?offset=${offset}&limit=${limit}${query}`);
  const first = await load(0, PAGE_SIZE);
  const grid = createGrid({ load, first, empty: unconnected ? 'Every block is in at least one channel.' : 'No blocks here yet.' });
  const active = unconnected ? 'unconnected' : kind;
  const filter = (id, label, href) => h('a', { href, class: active === id ? 'on' : '' }, label);
  const filters = h('div', { class: 'tabs' },
    filter('', 'All', '/blocks'), filter('image', 'Images', '/blocks?kind=image'), filter('text', 'Text', '/blocks?kind=text'),
    filter('link', 'Links', '/blocks?kind=link'), filter('media', 'Media', '/blocks?kind=media'),
    filter('attachment', 'Files', '/blocks?kind=attachment'), filter('unconnected', 'Unconnected', '/blocks?unconnected=1'));
  return {
    crumbs: [{ label: `${plural(first.total, 'block')}` }],
    grid, destroy: grid.destroy,
    el: h('div', null, subnav('blocks', filters), grid.el),
  };
}

function addTile({ onText, onFiles }) {
  const text = h('textarea', {
    placeholder: 'Paste a link, write a note,\nor drop files anywhere', spellcheck: false, 'aria-label': 'Add to this channel',
  });
  const picker = h('input', { type: 'file', multiple: true, hidden: true });
  const submit = () => {
    const value = text.value.trim();
    if (!value) return text.focus();
    text.value = '';
    onText(value);
  };
  text.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); }
  });
  picker.addEventListener('change', () => {
    if (picker.files.length) onFiles([...picker.files]);
    picker.value = '';
  });
  return h('div', { class: 'tile tile-add' },
    h('div', { class: 'tile-face' }, text,
      h('div', { class: 'add-bar' },
        h('button', { class: 'quiet', type: 'button', onclick: () => picker.click() }, 'Choose files'),
        h('button', { class: 'btn small', type: 'button', onclick: submit }, 'Add')),
      picker),
    h('div', { class: 'tile-cap' }, h('div', { class: 'tile-sub' }, '⌘↵ to add')));
}

async function channelPage(slug) {
  const base = `/api/channels/${enc(slug)}`;
  const load = (offset, limit) => api('GET', `${base}/contents?offset=${offset}&limit=${limit}`);
  let channel, first;
  try {
    [channel, first] = await Promise.all([api('GET', base), load(0, PAGE_SIZE)]);
  } catch {
    return notice('That channel doesn’t exist.', 'Back to channels', '/');
  }

  const meta = h('div', { class: 'channel-meta' });
  const drawMeta = () => meta.replaceChildren(
    `${plural(channel.count, 'block')} · updated ${ago(channel.updated_at)}`,
    ...(channel.parents.length ? [' · in ', ...channel.parents.flatMap((parent, i) => [
      i ? ', ' : '', h('a', { class: `hue-${parent.hue}`, href: `/c/${enc(parent.slug)}` }, parent.title)])] : []));
  drawMeta();

  async function addOne(label, job) {
    const pending = grid.pending(label);
    try {
      pending.done(await job());
      page.refresh();
    } catch (err) {
      pending.fail();
      toast(`Couldn’t add ${label}: ${err.message}`, { error: true });
    }
  }
  const addText = async raw => {
    const lines = raw.split('\n').map(line => line.trim()).filter(Boolean);
    if (lines.length && lines.every(isUrl)) {
      for (const url of lines) await addOne(url.replace(/^https?:\/\/(www\.)?/, ''), () => api('POST', '/api/blocks', { channel: slug, url }));
    } else {
      await addOne('Note', () => api('POST', '/api/blocks', { channel: slug, text: raw }));
    }
  };
  const addFiles = async files => {
    for (const file of files) {
      await addOne(file.name, () => api('POST', `/api/upload?channel=${enc(slug)}&filename=${enc(file.name)}`, file));
    }
  };

  const grid = createGrid({ load, first, channel, sortable: true, lead: addTile({ onText: addText, onFiles: addFiles }) });

  const remove = async () => {
    const answer = await confirmDialog({
      title: `Delete “${channel.title}”?`,
      body: 'The channel goes away. Its blocks stay in your library, and stay in any other channels they’re connected to.',
      option: channel.count ? 'Also delete blocks that are only in this channel' : null,
      action: 'Delete channel',
    });
    if (!answer) return;
    try {
      const result = await api('DELETE', `${base}?orphans=${answer.option ? 'delete' : 'keep'}`);
      toast(result.blocks_deleted ? `Deleted the channel and ${plural(result.blocks_deleted, 'block')}` : 'Channel deleted');
      navigate('/', { replace: true });
    } catch (err) { toast(err.message, { error: true }); }
  };

  const info = h('section', { class: `channel-info hue-${channel.hue}` },
    channel.description_html ? markdown(channel.description_html, 'channel-desc') : null,
    meta,
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => channelDialog(channel) }, 'Edit'),
      h('button', { type: 'button', onclick: () => connectDialog({ channel }) }, 'Connect'),
      h('a', { href: `${base}/export`, download: '' }, 'Export'),
      h('button', { type: 'button', class: 'danger', onclick: remove }, 'Delete')));

  const page = {
    crumbs: [{ label: channel.title }], hue: channel.hue,
    grid, channel, addText, addFiles, destroy: grid.destroy,
    el: h('div', null, info, grid.el),
    async refresh() {
      try { channel = Object.assign(channel, await api('GET', base)); drawMeta(); } catch { /* channel is gone */ }
    },
  };
  return page;
}

async function searchPage() {
  const q = new URLSearchParams(location.search).get('q') || '';
  if (document.activeElement !== els.search) els.search.value = q;
  const load = (offset, limit) => api('GET', `/api/search?q=${enc(q)}&offset=${offset}&limit=${limit}`);
  const first = await load(0, PAGE_SIZE);
  const shell = { items: new Map(), sortable: false, channel: null };
  const grid = createGrid({ load, first, lead: first.channels.map(channel => makeTile(channel, shell)) });
  const nothing = !first.channels.length && !first.total;
  return {
    crumbs: [{ label: 'Search' }, { label: q ? `“${q}”` : '…' }],
    grid, destroy: grid.destroy,
    el: nothing
      ? h('div', { class: 'notice' }, h('h1', null, q ? `Nothing matches “${q}”.` : 'Type to search your library.'))
      : h('div', null,
        h('div', { class: 'subnav' }, h('span', null,
          [first.channels.length ? plural(first.channels.length, 'channel') : '', first.total ? plural(first.total, 'block') : '']
            .filter(Boolean).join(' · '))),
        grid.el),
  };
}

function bookmarklet() {
  const target = `${location.origin}/save`;
  const code = `(()=>{const d=document,m=s=>d.querySelector(s)?.content||'',u=new URL(${JSON.stringify(target)});`
    + `u.searchParams.set('url',location.href);u.searchParams.set('title',m('meta[property="og:title"]')||d.title);`
    + `u.searchParams.set('image',m('meta[property="og:image"]'));u.searchParams.set('text',String(getSelection()).slice(0,4000));`
    + `window.open(u,'cairn_save','width=460,height=640')})()`;
  return `javascript:${encodeURIComponent(code)}`;
}

async function aboutPage() {
  const stats = await api('GET', '/api/stats');
  const stat = (value, label) => h('div', { class: 'stat' }, h('b', null, value), h('span', null, label));
  const current = () => localStorage.getItem('cairn-theme') || 'auto';
  const themes = h('div', { class: 'segmented' });
  const drawThemes = () => themes.replaceChildren(...['auto', 'light', 'dark'].map(name =>
    h('button', {
      type: 'button', class: 'btn' + (current() === name ? ' on' : ''),
      onclick: () => {
        if (name === 'auto') { localStorage.removeItem('cairn-theme'); delete document.documentElement.dataset.theme; }
        else { localStorage.setItem('cairn-theme', name); document.documentElement.dataset.theme = name; }
        drawThemes();
      },
    }, name[0].toUpperCase() + name.slice(1))));
  drawThemes();
  const key = (keys, what) => [h('div', null, keys.map(k => [h('kbd', null, k), ' '])), h('div', null, what)];

  return {
    crumbs: [{ label: 'About' }],
    el: h('div', { class: 'prose' },
      h('section', null,
        h('h2', null, 'Library'),
        h('div', { class: 'stats' },
          stat(stats.channels.toLocaleString(), 'channels'), stat(stats.blocks.toLocaleString(), 'blocks'),
          stat(stats.connections.toLocaleString(), 'connections'), stat(bytes(stats.bytes) || '0 B', 'on disk')),
        h('p', null, 'Everything lives in one folder on this computer. Copy that folder to back it up or move it.'),
        h('div', null, h('span', { class: 'path' }, stats.home))),
      h('section', null,
        h('h2', null, 'Save from any page'),
        h('p', null, 'Drag this to your bookmarks bar. Click it on any page to save the link, or select some text first to save it as a note.'),
        h('a', { class: 'bookmarklet', href: bookmarklet(), onclick: event => { event.preventDefault(); toast('Drag me to the bookmarks bar'); } }, 'Save to cairn')),
      h('section', null, h('h2', null, 'Appearance'), themes),
      h('section', null,
        h('h2', null, 'Keys'),
        h('div', { class: 'keys' },
          key(['/'], 'Search'), key(['N'], 'New channel'), key(['⌘', 'V'], 'Paste a link, text or image into the open channel'),
          key(['←', '→'], 'Previous and next block'), key(['C'], 'Connect the open block'), key(['E'], 'Edit the open block'),
          key(['Esc'], 'Close')))),
  };
}

/* The bookmarklet's little window: pick a channel, save, close. */
async function savePage() {
  const params = new URLSearchParams(location.search);
  const url = params.get('url') || '';
  const title = params.get('title') || '';
  const image = params.get('image') || '';
  const quote = (params.get('text') || '').trim();
  document.body.classList.add('popup');
  if (!isUrl(url)) return notice('Nothing to save.', 'Open cairn', '/');
  const channels = await api('GET', '/api/channels?sort=updated');
  const asNote = quote ? h('input', { type: 'checkbox', checked: true }) : null;
  const status = h('p', { class: 'dim' }, 'Choose a channel.');
  let busy = false;

  const save = async channel => {
    if (busy) return;
    busy = true;
    status.textContent = `Saving to ${channel.title}…`;
    try {
      const body = asNote?.checked
        ? { channel: channel.slug, text: quote, title, source_url: url }
        : { channel: channel.slug, url, title, image };
      await api('POST', '/api/blocks', body);
      status.textContent = `Saved to ${channel.title}.`;
      setTimeout(() => window.close(), 700);
    } catch (err) {
      busy = false;
      status.textContent = `Couldn’t save: ${err.message}`;
    }
  };
  const create = async name => {
    try { save(await api('POST', '/api/channels', { title: name })); } catch (err) { status.textContent = err.message; }
  };
  const picker = channelPicker({ channels, onPick: save, onCreate: create, stateOf: () => '' });

  return {
    crumbs: [{ label: 'Save' }],
    mounted: () => picker.focus(),
    destroy: () => document.body.classList.remove('popup'),
    el: h('div', { class: 'save' },
      h('div', { class: 'save-what' },
        h('div', { class: 'save-title' }, title || url),
        h('div', { class: 'save-url' }, url)),
      quote ? h('div', { class: 'save-quote' }, quote) : null,
      quote ? h('label', { class: 'check' }, asNote, 'Save the selected text as a note (otherwise the link)') : null,
      status, picker.el),
  };
}

/* ---- dialogs ------------------------------------------------------------- */

// Whatever sits underneath the block view or a dialog can't be tabbed into.
function syncLayers() {
  const viewing = !els.overlay.hidden;
  const modal = !els.modal.hidden;
  $('top').inert = viewing || modal;
  els.page.inert = viewing || modal;
  els.overlay.inert = modal;
}

function openModal(content, { onClose } = {}) {
  closeModal();
  const card = h('div', { class: 'modal-card', role: 'dialog', 'aria-modal': 'true' }, content);
  state.modal = { onClose, restore: document.activeElement };
  els.modal.replaceChildren(card);
  els.modal.hidden = false;
  syncLayers();
  card.querySelector('input, textarea, button')?.focus();
}

function closeModal() {
  const modal = state.modal;
  if (!modal) return;
  state.modal = null;
  els.modal.hidden = true;
  els.modal.replaceChildren();
  syncLayers();
  if (modal.restore?.isConnected) modal.restore.focus?.();
  modal.onClose?.();
}

els.modal.addEventListener('mousedown', event => { if (event.target === els.modal) closeModal(); });

function confirmDialog({ title, body, action, option = null }) {
  return new Promise(resolve => {
    let answer = null;
    const box = option ? h('input', { type: 'checkbox' }) : null;
    openModal(h('div', { class: 'modal-body' },
      h('h2', null, title),
      h('p', null, body),
      option ? h('label', { class: 'check' }, box, option) : null,
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
        h('button', {
          class: 'btn danger', type: 'button',
          onclick: () => { answer = { option: !!box?.checked }; closeModal(); },
        }, action))),
    { onClose: () => resolve(answer) });
    els.modal.querySelector('.modal-actions .btn')?.focus(); // Cancel is the safe default
  });
}

function channelDialog(existing = null) {
  const title = h('input', { type: 'text', placeholder: 'Title', value: existing?.title || '', maxlength: '200', required: true, 'aria-label': 'Title' });
  const description = h('textarea', { placeholder: 'Description (optional, markdown)', rows: '4', 'aria-label': 'Description' }, existing?.description || '');
  const submit = async event => {
    event.preventDefault();
    try {
      const body = { title: title.value, description: description.value };
      const saved = existing
        ? await api('PATCH', `/api/channels/${enc(existing.slug)}`, body)
        : await api('POST', '/api/channels', body);
      closeModal();
      state.dirty = true;
      navigate(`/c/${enc(saved.slug)}`, { replace: !!existing });
    } catch (err) { toast(err.message, { error: true }); }
  };
  openModal(h('form', { onsubmit: submit },
    h('h2', null, existing ? 'Edit channel' : 'New channel'),
    title, description,
    h('div', { class: 'modal-actions' },
      h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, existing ? 'Save' : 'Create'))));
}

/* A filterable list of channels, driven by keyboard or mouse. */
function channelPicker({ channels, onPick, onCreate, stateOf }) {
  const filter = h('input', { type: 'text', placeholder: 'Find or create a channel', spellcheck: false, autocomplete: 'off', 'aria-label': 'Find or create a channel' });
  const list = h('div', { class: 'picker-list' });
  let rows = [];
  let selected = 0;

  function draw() {
    const q = filter.value.trim().toLowerCase();
    const matches = channels.filter(channel => channel.title.toLowerCase().includes(q));
    rows = matches.map(channel => ({ channel }));
    if (q && !channels.some(channel => channel.title.toLowerCase() === q)) rows.push({ create: filter.value.trim() });
    selected = Math.min(selected, Math.max(rows.length - 1, 0));
    list.replaceChildren(...(rows.length ? rows.map((row, i) => row.create
      ? h('button', { type: 'button', class: 'pick' + (i === selected ? ' sel' : ''), onclick: () => act(i) },
        h('span', { class: 'pick-title' }, `Create “${row.create}”`))
      : h('button', {
        type: 'button', onclick: () => act(i),
        class: `pick hue-${row.channel.hue}` + (i === selected ? ' sel' : '') + (stateOf(row.channel) ? ' on' : ''),
      },
        h('span', { class: 'pick-title' }, row.channel.title),
        h('span', { class: 'pick-count' }, row.channel.count),
        h('span', { class: 'pick-state' }, stateOf(row.channel))))
      : [h('div', { class: 'pick-empty' }, 'No channels yet. Type a name to create one.')]));
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }
  async function act(i) {
    const row = rows[i];
    if (!row) return;
    selected = i;
    if (row.create) { filter.value = ''; await onCreate(row.create); } else await onPick(row.channel);
    draw();
  }
  filter.addEventListener('input', () => { selected = 0; draw(); });
  filter.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); selected = Math.min(selected + 1, rows.length - 1); draw(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); selected = Math.max(selected - 1, 0); draw(); }
    else if (event.key === 'Enter') { event.preventDefault(); act(selected); }
  });
  draw();
  return { el: h('div', { class: 'picker' }, filter, list), focus: () => filter.focus(), draw, channels };
}

/* Connect a block, or a whole channel, to any number of channels. */
async function connectDialog({ block = null, channel = null }) {
  let channels, current;
  try {
    [channels, current] = await Promise.all([
      api('GET', '/api/channels?sort=updated'),
      block
        ? api('GET', `/api/blocks/${block.id}`).then(b => b.connections.map(c => c.slug))
        : api('GET', `/api/channels/${enc(channel.slug)}`).then(c => c.parents.map(p => p.slug)),
    ]);
  } catch (err) { return toast(err.message, { error: true }); }
  if (channel) channels = channels.filter(c => c.slug !== channel.slug);
  const on = new Set(current);
  const touched = new Set();
  const what = block ? { block_id: block.id } : { child: channel.slug };
  const query = block ? `block_id=${block.id}` : `child=${enc(channel.slug)}`;

  const toggle = async target => {
    try {
      if (on.has(target.slug)) {
        await api('DELETE', `/api/connections?channel=${enc(target.slug)}&${query}`);
        on.delete(target.slug);
        target.count--;
      } else {
        await api('POST', '/api/connections', { channel: target.slug, ...what });
        on.add(target.slug);
        target.count++;
      }
      touched.add(target.slug);
    } catch (err) { toast(err.message, { error: true }); }
  };
  const create = async name => {
    try {
      const made = await api('POST', '/api/channels', { title: name });
      picker.channels.unshift(made);
      await toggle(made);
    } catch (err) { toast(err.message, { error: true }); }
  };
  const picker = channelPicker({ channels, onPick: toggle, onCreate: create, stateOf: c => (on.has(c.slug) ? 'Connected ✓' : '') });

  openModal(h('div', { class: 'picker' },
    h('h2', null, block ? 'Connect this block' : `Connect “${channel.title}”`),
    picker.el),
  {
    onClose() {
      if (!touched.size) return;
      const here = state.page?.channel;
      if (block && here && touched.has(here.slug)) {
        if (on.has(here.slug)) state.dirty = true; else state.page.grid.remove(`block:${block.id}`);
      }
      if (!state.page?.grid || channel) state.dirty = true;
      state.page?.refresh?.();
      if (state.viewer) refreshViewer(); else if (state.dirty) route();
    },
  });
  picker.focus();
}

/* ---- block view ---------------------------------------------------------- */

function neighbours(id) {
  const grid = state.page?.grid;
  if (!grid) return null;
  const ids = grid.blockIds();
  const index = ids.indexOf(id);
  if (index < 0) return null;
  return { grid, index, count: ids.length, previous: ids[index - 1] ?? null, next: ids[index + 1] ?? null };
}

async function openViewer(id) {
  let block;
  try {
    block = await api('GET', `/api/blocks/${id}`);
  } catch (err) {
    toast(err.message === `no block ${id}` ? 'That block no longer exists.' : err.message, { error: true });
    return leaveViewer();
  }
  if (location.pathname !== `/b/${id}`) return; // moved on while loading
  drawViewer(block);
}

async function refreshViewer() {
  if (!state.viewer) return;
  try { drawViewer(await api('GET', `/api/blocks/${state.viewer.block.id}`)); } catch { leaveViewer(); }
}

function closeViewer() {
  if (!state.viewer && els.overlay.hidden) return;
  state.viewer = null;
  els.overlay.hidden = true;
  els.overlay.replaceChildren();
  document.body.classList.remove('viewing');
  syncLayers();
}

function leaveViewer() {
  if (history.state?.viaApp && state.pagePath) return history.back();
  const home = state.viewer?.block.connections?.[0];
  navigate(home ? `/c/${enc(home.slug)}` : '/', { replace: true });
}

async function stepViewer(direction) {
  const viewer = state.viewer;
  const shown = BLOCK_PATH.exec(location.pathname);
  if (!viewer || viewer.editing || !shown) return;
  // step from the address, not the drawn block, so quick repeated presses each count
  const current = Number(shown[1]);
  const around = neighbours(current);
  if (!around) return;
  let target = direction < 0 ? around.previous : around.next;
  if (target == null && direction > 0 && !around.grid.done) {
    await around.grid.more();
    target = neighbours(current)?.next ?? null;
  }
  if (target == null || location.pathname !== `/b/${current}`) return;
  history.replaceState(history.state, '', `/b/${target}`);
  route();
}

function stage(block, editor) {
  if (editor?.content) return editor.content;
  switch (block.kind) {
    case 'image': {
      const img = h('img', { src: block.display_url || block.file_url, alt: block.title || block.filename || '' });
      img.addEventListener('click', () => img.parentElement.classList.toggle('zoomed'));
      return img;
    }
    case 'text': {
      const article = h('article', { class: 'md', html: block.html });
      for (const a of article.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      return article;
    }
    case 'link':
      return h('a', { class: 'bv-link-card', href: block.source_url, target: '_blank', rel: 'noopener noreferrer' },
        block.display_url ? h('img', { src: block.display_url, alt: '' }) : null,
        h('div', { class: 'bv-link-title' }, block.title || block.source_url),
        block.meta.excerpt ? h('div', { class: 'bv-link-excerpt' }, block.meta.excerpt) : null,
        h('div', { class: 'bv-link-url' }, `${block.source_url} ↗`));
    case 'media':
      if (block.meta.embed_src) {
        const short = block.meta.site === 'SoundCloud' || block.meta.site === 'Spotify';
        return h('div', { class: 'bv-embed' + (short ? ' short' : '') }, h('iframe', {
          src: block.meta.embed_src, title: blockTitle(block) || 'Embedded media', allowfullscreen: true,
          allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media',
          referrerpolicy: 'strict-origin-when-cross-origin',
        }));
      }
      if (block.mime.startsWith('audio/')) return h('audio', { src: block.file_url, controls: true });
      return h('video', { src: block.file_url, controls: true, playsinline: true, poster: block.thumb_url || null });
    default:
      if (block.mime === 'application/pdf') return h('iframe', { class: 'bv-pdf', src: block.file_url, title: block.filename || 'PDF' });
      return h('div', { class: 'bv-file' },
        block.thumb_url ? h('img', { src: block.thumb_url, alt: '' }) : h('div', { class: 'bv-file-ext' }, extOf(block) || 'FILE'),
        h('div', { class: 'bv-file-name' }, block.filename || 'File'),
        h('a', { class: 'btn', href: block.file_url, download: block.filename || '' }, `Download · ${bytes(block.size)}`));
  }
}

function drawViewer(block, { editing = false } = {}) {
  state.viewer = { block, editing };
  const around = neighbours(block.id);
  const redraw = options => drawViewer(block, options);

  // --- editing
  let editor = null;
  if (editing) {
    const title = h('input', { type: 'text', placeholder: 'Title', value: block.title, 'aria-label': 'Title' });
    const description = h('textarea', { placeholder: 'Description (markdown)', rows: '6', 'aria-label': 'Description' }, block.description);
    const content = block.kind === 'text'
      ? h('textarea', { class: 'bv-text-edit', 'aria-label': 'Text', spellcheck: true }, block.content) : null;
    const save = async () => {
      try {
        const body = { title: title.value, description: description.value };
        if (content) body.content = content.value;
        const saved = await api('PATCH', `/api/blocks/${block.id}`, body);
        if (state.page?.grid) state.page.grid.update(saved); else state.dirty = true;
        drawViewer(saved);
      } catch (err) { toast(err.message, { error: true }); }
    };
    const onKey = event => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); }
    };
    [title, description, content].forEach(field => field?.addEventListener('keydown', onKey));
    title.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) { event.preventDefault(); save(); } });
    editor = {
      content,
      form: h('div', { class: 'bv-form' }, title, description,
        h('div', { class: 'row-actions' },
          h('button', { class: 'btn primary', type: 'button', onclick: save }, 'Save'),
          h('button', { class: 'btn', type: 'button', onclick: () => redraw() }, 'Cancel'))),
      focus: () => (content || title).focus(),
    };
  }

  // --- facts
  const facts = [];
  const fact = (name, value) => { if (value) facts.push(h('dt', null, name), h('dd', null, value)); };
  const detail = [kindLabel(block)];
  if (block.kind !== 'text' && extOf(block) && block.kind !== 'link' && !block.meta.embed_src) detail.push(extOf(block));
  if (block.width && block.height && block.kind === 'image') detail.push(`${block.width} × ${block.height}`);
  if (block.size) detail.push(bytes(block.size));
  fact('Type', detail.join(' · '));
  fact('Added', h('span', { title: new Date(block.created_at).toLocaleString() }, `${day(block.created_at)} · ${ago(block.created_at)}`));
  if (block.updated_at !== block.created_at) fact('Edited', ago(block.updated_at));
  fact('File', block.filename);
  const site = block.kind === 'link' && block.meta.site !== block.host ? block.meta.site : '';
  fact('From', [block.meta.author, site].filter(Boolean).join(' · '));
  if (block.source_url) {
    fact('Source', h('a', { href: block.source_url, target: '_blank', rel: 'noopener noreferrer' },
      block.source_url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')));
  }
  if (block.meta.fetch_error) fact('Note', `Couldn’t read the page when saving (${block.meta.fetch_error}).`);

  // --- actions
  const remove = async () => {
    const count = block.connections.length;
    const answer = await confirmDialog({
      title: 'Delete this block?',
      body: count > 1
        ? `It will disappear from all ${count} channels it’s in, and from your library. This can’t be undone.`
        : 'It will be removed from your library. This can’t be undone.',
      action: 'Delete block',
    });
    if (!answer) return;
    try {
      await api('DELETE', `/api/blocks/${block.id}`);
    } catch (err) { return toast(err.message, { error: true }); }
    const spot = neighbours(block.id);
    const target = spot?.next ?? spot?.previous ?? null;
    if (state.page?.grid) state.page.grid.remove(`block:${block.id}`); else state.dirty = true;
    state.page?.refresh?.();
    toast('Block deleted');
    if (target != null) { history.replaceState(history.state, '', `/b/${target}`); route(); } else leaveViewer();
  };
  const disconnect = async channel => {
    try {
      await api('DELETE', `/api/connections?channel=${enc(channel.slug)}&block_id=${block.id}`);
    } catch (err) { return toast(err.message, { error: true }); }
    if (state.page?.channel?.slug === channel.slug) state.page.grid.remove(`block:${block.id}`);
    else if (!state.page?.grid) state.dirty = true;
    state.page?.refresh?.();
    refreshViewer();
  };

  const title = blockTitle(block);
  const side = h('aside', { class: 'bv-side' },
    h('div', { class: 'bv-bar' },
      h('div', { class: 'bv-nav' },
        h('button', { class: 'icon', type: 'button', title: 'Previous (←)', disabled: !around || around.previous == null, onclick: () => stepViewer(-1) }, '←'),
        h('button', { class: 'icon', type: 'button', title: 'Next (→)', disabled: !around || (around.next == null && around.grid.done), onclick: () => stepViewer(1) }, '→'),
        around ? h('span', { class: 'bv-pos' }, `${around.index + 1} / ${around.count}${around.grid.done ? '' : '+'}`) : null),
      h('button', { class: 'icon', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close', onclick: leaveViewer }, '✕')),
    editing ? editor.form : [
      h('h1', { class: 'bv-title' + (title ? '' : ' untitled') }, title || 'Untitled'),
      block.description_html ? markdown(block.description_html, 'bv-desc') : null,
    ],
    h('dl', { class: 'bv-meta' }, facts),
    editing ? null : h('div', { class: 'bv-actions' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => connectDialog({ block }) }, 'Connect →'),
      block.file_url ? h('a', { class: 'btn', href: block.file_url, download: block.filename || '' }, 'Download') : null,
      block.source_url ? h('a', { class: 'btn', href: block.source_url, target: '_blank', rel: 'noopener noreferrer' }, 'Source ↗') : null,
      h('button', { class: 'btn', type: 'button', onclick: () => redraw({ editing: true }) }, 'Edit'),
      h('button', { class: 'btn danger', type: 'button', onclick: remove }, 'Delete')),
    h('div', { class: 'bv-section' },
      h('h2', null, block.connections.length ? plural(block.connections.length, 'connection') : 'Connections'),
      block.connections.length
        ? block.connections.map(channel => h('div', { class: `conn hue-${channel.hue}` },
          h('a', { href: `/c/${enc(channel.slug)}` }, channel.title),
          h('span', { class: 'conn-count' }, channel.count),
          h('button', { class: 'conn-x', type: 'button', title: `Remove from ${channel.title}`, 'aria-label': `Remove from ${channel.title}`, onclick: () => disconnect(channel) }, '✕')))
        : h('p', { class: 'dim' }, 'Not in any channel.')));

  const isPdf = block.kind === 'attachment' && block.mime === 'application/pdf';
  els.overlay.replaceChildren(h('div', { class: 'bv' },
    h('div', { class: `bv-stage bv-${block.kind}` + (isPdf ? ' has-pdf' : '') }, stage(block, editor)),
    side));
  els.overlay.hidden = false;
  document.body.classList.add('viewing');
  syncLayers();
  document.title = `${title || kindLabel(block)} — cairn`;
  editor?.focus();
}

/* ---- global: links, keys, search, paste, drop ---------------------------- */

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest?.('a[href]');
  if (!link || link.target || link.hasAttribute('download')) return;
  const url = new URL(link.href, location.href);
  if (url.origin !== location.origin || /^\/(api|files|static)\//.test(url.pathname)) return;
  event.preventDefault();
  navigate(url.pathname + url.search);
});

window.addEventListener('popstate', route);

const typing = () => {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (state.modal) return closeModal();
    if (state.viewer?.editing) return drawViewer(state.viewer.block);
    if (state.viewer) return leaveViewer();
    if (document.activeElement === els.search) return els.search.blur();
    return;
  }
  if (typing() || state.modal || event.metaKey || event.ctrlKey || event.altKey) return;
  if (state.viewer) {
    if (event.key === 'ArrowLeft') stepViewer(-1);
    else if (event.key === 'ArrowRight') stepViewer(1);
    else if (event.key === 'c') { event.preventDefault(); connectDialog({ block: state.viewer.block }); }
    else if (event.key === 'e') { event.preventDefault(); drawViewer(state.viewer.block, { editing: true }); }
    return;
  }
  if (event.key === '/') { event.preventDefault(); els.search.focus(); els.search.select(); }
  else if (event.key === 'n') { event.preventDefault(); channelDialog(); }
});

$('new-channel').addEventListener('click', () => channelDialog());

let searchTimer = null;
const runSearch = () => {
  clearTimeout(searchTimer);
  const q = els.search.value.trim();
  const onSearch = location.pathname === '/search';
  if (q) navigate(`/search?q=${enc(q)}`, { replace: onSearch });
  else if (onSearch) navigate('/', { replace: true });
};
els.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 220); });
$('search-form').addEventListener('submit', event => { event.preventDefault(); runSearch(); });

// Paste straight into the open channel: an image from the clipboard, a link, or text.
document.addEventListener('paste', event => {
  const page = state.page;
  if (!page?.addFiles || state.viewer || state.modal) return;
  const inAddBox = !!event.target.closest?.('.tile-add');
  const files = [...(event.clipboardData?.files || [])];
  if (files.length && (inAddBox || !typing())) {
    event.preventDefault();
    return page.addFiles(files);
  }
  if (typing()) return;
  const text = event.clipboardData?.getData('text/plain')?.trim();
  if (text) { event.preventDefault(); page.addText(text); }
});

// Drop files anywhere on a channel.
let dragDepth = 0;
const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
const canDrop = () => !!state.page?.addFiles && !state.viewer && !state.modal;
window.addEventListener('dragenter', event => {
  if (!carriesFiles(event)) return;
  dragDepth++;
  if (canDrop()) els.dropzone.hidden = false;
});
window.addEventListener('dragleave', event => {
  if (!carriesFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropzone.hidden = true;
});
window.addEventListener('dragover', event => {
  if (!carriesFiles(event)) return;
  event.preventDefault(); // otherwise the browser would navigate away to the dropped file
  event.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
});
window.addEventListener('drop', event => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  els.dropzone.hidden = true;
  const files = [...event.dataTransfer.files];
  if (canDrop() && files.length) state.page.addFiles(files);
});

route();
