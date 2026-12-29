import { h, api, enc, isUrl, plural, ago, day, bytes, toast, withBase, routeOf, here } from './util.js';

const $ = id => document.getElementById(id);
const els = {
  page: $('page'), overlay: $('overlay'), modal: $('modal'), crumbs: $('crumbs'),
  search: $('search'), dropzone: $('dropzone'), head: $('head'), bar: $('top'), headActions: $('head-actions'),
};

// pagePath: what #page currently shows. page: its controller ({grid, channel, addFiles, addText, refresh}).
// viewer: the open block, if any. dirty: the page under the viewer is stale and must be redrawn.
const state = { pagePath: null, page: null, viewer: null, modal: null, dirty: false, token: 0 };

const BLOCK_PATH = /^\/b\/(\d+)$/;

/* ---- routing ------------------------------------------------------------- */

function navigate(to, { replace = false } = {}) {
  const toBlock = BLOCK_PATH.test(to.split('?')[0]);
  const fromBlock = BLOCK_PATH.test(here());
  // remember that the block was opened from inside the app, so closing it can simply go back
  const data = toBlock ? (fromBlock ? history.state : { viaApp: true }) : null;
  history[replace ? 'replaceState' : 'pushState'](data, '', withBase(to));
  route();
}

async function route() {
  closeMenu();
  closeModal();
  const path = here();
  const full = path + location.search;
  const block = BLOCK_PATH.exec(path);
  if (block) return openViewer(Number(block[1]));
  closeViewer();
  if (path !== '/search' && document.activeElement !== els.search) els.search.value = '';
  closePalette();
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
    if (path === '/') page = await feedPage();
    else if (path === '/profile') page = await profilePage(localStorage.getItem('cairn-profile-view') || 'channels');
    else if ((match = /^\/profile\/(channels|blocks|table|index|all)$/.exec(path))) page = await profilePage(match[1]);
    else if (path === '/blocks') page = await profilePage('blocks');
    else if ((match = /^\/c\/([^/]+)(?:\/(table))?$/.exec(path))) page = await channelPage(decodeURIComponent(match[1]), match[2] || 'grid');
    else if (path === '/search') page = await searchPage();
    else if (path === '/random') page = await randomPage();
    else if (path === '/save') page = await savePage();
    else if (path === '/feed') { window.open(ARENA + '/feed', '_blank', 'noopener'); page = notice('Your feed opened in a new tab. Are.na only shows it signed in on its own site.', 'Explore instead', '/explore'); }
    else if (path === '/explore') page = arenaPage('/explore', { under: true });
    else if (path.startsWith('/arena/')) page = arenaPage(path);
    else page = notice('Nothing at this address.', 'Back to channels', '/');
  } catch (err) {
    page = notice(err.message, 'Back to channels', '/');
  }
  if (token !== state.token) return; // a newer navigation won
  state.page?.destroy?.();
  clearSelection(false);
  state.page = page;
  state.pagePath = full;
  setCrumbs(page.crumbs || [], page.hue, page.nav);
  els.head.classList.toggle('navhead', !!page.nav);
  els.headActions.replaceChildren(...(page.actions || []));
  els.page.replaceChildren(page.el);
  page.mounted?.();
  window.scrollTo(0, scroll);
}

const NAV = [['feed', 'Feed', '/'], ['explore', 'Explore', '/explore'], ['profile', 'Profile', '/profile']];
function setCrumbs(crumbs, hue, nav) {
  if (nav) {
    const parts = [h('a', { href: '/' }, 'cairn'), h('span', { class: 'sep', 'aria-hidden': 'true' }, '/')];
    NAV.forEach(([id, label, href], i) => {
      if (i) parts.push(h('span', { class: 'dot', 'aria-hidden': 'true' }, '·'));
      parts.push(h('a', { href, class: id === nav ? 'here' : '', 'aria-current': id === nav ? 'page' : null }, label));
    });
    els.crumbs.classList.add('navcrumbs');
    els.crumbs.replaceChildren(...parts);
    document.title = `${NAV.find(n => n[0] === nav)[1]} — cairn`;
    return;
  }
  els.crumbs.classList.remove('navcrumbs');
  const parts = [h('a', { href: '/', class: crumbs.length ? '' : 'here' }, 'cairn')];
  crumbs.forEach((crumb, i) => {
    parts.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'));
    const last = i === crumbs.length - 1;
    parts.push(crumb.href && !last
      ? h('a', { href: crumb.href }, crumb.label)
      : h('span', { class: 'here' + (last && hue != null ? ` hue-${hue}` : '') }, crumb.label));
    if (crumb.badge) parts.push(h('span', { class: 'name-badge', tabindex: '0', 'aria-label': crumb.badge, dataset: { tip: crumb.badge } }));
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

const isAudio = block => block.kind === 'media' && (block.mime || '').startsWith('audio/');
const isVideoFile = block => block.kind === 'media' && (block.mime || '').startsWith('video/');
const playable = block => block.kind === 'media' && (block.meta.embed_src || block.file_url);
const ANIMATED_TILE_MAX = 12 * 1000 * 1000;

function clock(seconds) {
  if (!Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/* Play a media tile where it sits: video and embeds inline, audio in the mini player. */
function playInTile(block, tile) {
  if (isAudio(block)) return player.play(block);
  const face = tile.querySelector('.tile-face');
  if (!face || face.classList.contains('playing')) return;
  let media;
  if (block.meta.embed_src) {
    const src = new URL(block.meta.embed_src);
    src.searchParams.set('autoplay', '1');
    media = h('iframe', { src: src.toString(), title: blockTitle(block) || 'Embedded media', allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin' });
  } else {
    media = h('video', { src: block.display_url && block.display_url.endsWith('.mp4') ? block.display_url : block.file_url, controls: true, autoplay: true, playsinline: true, poster: block.thumb_url || null });
  }
  player.pause();
  face.classList.add('playing');
  face.replaceChildren(media);
  tile.querySelector('.tile-link')?.setAttribute('tabindex', '-1');
}

function tileFace(block) {
  const animated = block.kind === 'image' && (block.meta.animated || block.mime === 'image/gif') && block.file_url && block.size <= ANIMATED_TILE_MAX;
  const src = animated ? block.file_url : block.thumb_url;
  const img = src ? h('img', { loading: 'lazy', decoding: 'async', sizes: block.srcset && !animated ? 'auto, 300px' : null, srcset: animated ? null : block.srcset || null, src, alt: '', draggable: false }) : null;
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
        img || h('div', { class: 'ph' + (isAudio(block) ? ' ph-audio' : '') }, h('div', { class: 'ph-title' }, blockTitle(block)), h('div', { class: 'ph-foot' }, kindLabel(block))),
        block.meta.duration ? h('span', { class: 'badge badge-time' }, clock(block.meta.duration)) : null,
      ];
    default:
      return [
        img || h('div', { class: 'ph' }, h('div', { class: 'ph-ext' }, ext || 'FILE'), h('div', { class: 'ph-foot' }, bytes(block.size))),
        img && ext ? h('span', { class: 'badge' }, ext) : null,
      ];
  }
}

async function removeFromChannel(item, grid) {
  try {
    await api('DELETE', `/api/connections?channel=${enc(grid.channel.slug)}&block_id=${item.id}`);
    grid.remove(keyOf(item));
    state.page?.refresh?.();
    toast(`Removed from ${grid.channel.title}`);
  } catch (err) { toast(err.message, { error: true }); }
}

function tileCaption(block) {
  const title = blockTitle(block);
  let sub = '';
  if (block.kind === 'link') sub = block.host;
  else if (block.kind === 'media') sub = kindLabel(block);
  else if (block.kind === 'attachment') sub = [extOf(block), bytes(block.size)].filter(Boolean).join(' · ');
  else if (block.kind === 'image') sub = block.host;
  return h('div', { class: 'tile-cap' },
    h('div', { class: 'tile-rest' },
      h('div', { class: 'tile-title' }, title || ' '),
      sub && sub !== title ? h('div', { class: 'tile-sub' }, sub) : null),
    h('div', { class: 'tile-hover' }, h('div', null, `Added by ${OWNER_NAME}`), h('div', null, ago(block.connected_at || block.created_at))));
}

const keyOf = item => `${item.type}:${item.id}`;

function makeTile(item, grid) {
  if (item.type === 'channel') {
    return h('div', {
      class: `tile tile-channel hue-${item.hue}` + (item.pinned ? ' pinned' : ''), draggable: !!(grid.sortable && item.connection_id && !item.pinned),
      dataset: { key: keyOf(item), conn: item.connection_id || '' },
    },
      h('a', { class: 'tile-link', href: `/c/${enc(item.slug)}`, draggable: false },
        h('div', { class: 'tile-face' },
          h('div', { class: 'ch-title' }, item.title),
          h('div', { class: 'ch-count' }, h('b', null, `by ${OWNER_NAME}`)),
          h('div', { class: 'ch-count' }, plural(item.count, 'block')),
          item.updated_at ? h('div', { class: 'ch-count' }, ago(item.updated_at)) : null)),
      item.pinned ? h('span', { class: 'pin-mark' }, 'Pinned') : null,
      grid.channel && item.connection_id ? h('div', { class: 'tile-acts' },
        h('button', { class: 'tile-act', type: 'button', onclick: () => grid.pin(item, !item.pinned) }, item.pinned ? 'Unpin' : 'Pin'),
        h('button', {
          class: 'tile-act', type: 'button', title: `Remove from ${grid.channel.title}`,
          onclick: () => grid.disconnectChild(item),
        }, 'Remove')) : null);
  }
  return h('div', {
    class: `tile tile-${item.kind}` + (item.pinned ? ' pinned' : '') + (selection.ids.has(item.id) ? ' selected' : ''),
    draggable: !!(grid.sortable && item.connection_id && !item.pinned),
    dataset: { key: keyOf(item), blockId: item.id, conn: item.connection_id || '' },
  },
    h('a', { class: 'tile-link', href: `/b/${item.id}`, draggable: false, 'aria-label': blockTitle(item) || `${kindLabel(item)} block` },
      h('div', { class: 'tile-face' }, tileFace(item)),
      tileCaption(item)),
    item.pinned ? h('span', { class: 'pin-mark', title: 'Pinned to the top of this channel' }, 'Pinned') : null,
    playable(item) ? h('button', {
      class: 'play-btn', type: 'button', 'aria-label': `Play ${blockTitle(item) || kindLabel(item)}`, title: isAudio(item) ? 'Play (keeps playing while you browse)' : 'Play here',
      onclick: event => playInTile(item, event.currentTarget.closest('.tile')),
    }, h('span', { 'aria-hidden': 'true' }, '▶')) : null,
    h('span', { class: 'check', 'aria-hidden': 'true' }),
    // Are.na's hover controls: ⋯ in the top-right corner, a Connect bar along the bottom
    menuButton('More options', () => [
      { icon: 'arrow', label: 'Connect', run: () => connectDialog({ block: item }) },
      grid.channel && item.connection_id ? { icon: 'minus', label: 'Remove from channel', run: () => removeFromChannel(item, grid) } : null,
      grid.channel && item.connection_id ? { icon: 'pin', label: item.pinned ? 'Unpin' : 'Pin', run: () => grid.pin(item, !item.pinned) } : null,
      moveMenu(item, grid),
      { icon: 'edit', label: 'Edit', band: true, run: () => { state.editNext = item.id; navigate(`/b/${item.id}`); } },
    ], { cls: 'icon-btn tile-more' }),
    grid.sortable && item.connection_id && !item.pinned
      ? h('span', { class: 'tile-grip', 'aria-hidden': 'true', title: 'Drag to move' }, icon('grip')) : null,
    h('div', { class: 'tile-over' }, h('button', { class: 'tile-connect', type: 'button', onclick: () => connectDialog({ block: item }) }, 'Connect', icon('arrow'))));
}

/* Are.na's Move submenu: To top / Left / Right / To bottom, whichever make sense for this tile. */
function moveMenu(item, grid) {
  if (!(grid.sortable && grid.channel && item.connection_id && !item.pinned)) return null;
  const tiles = [...grid.el.querySelectorAll('.tile[data-conn]:not(.pinned)')];
  const at = tiles.findIndex(t => Number(t.dataset.conn) === item.connection_id);
  if (at < 0 || tiles.length < 2) return null;
  const me = tiles[at];
  const last = at === tiles.length - 1 && grid.done;
  const go = async (body, place, label) => {
    place();
    try {
      await api('POST', `/api/channels/${enc(grid.channel.slug)}/reorder`, { connection_id: item.connection_id, ...body });
      toast(`Moved ${label}`);
    } catch (err) { toast(`Couldn’t move it: ${err.message}`, { error: true }); state.dirty = true; route(); }
  };
  const conn = t => Number(t.dataset.conn);
  const options = [
    at > 0 ? { icon: 'up2', label: 'To top', run: () => go({ before: conn(tiles[0]) }, () => tiles[0].before(me), 'to the top') } : null,
    at > 0 ? { icon: 'up', label: 'Left', run: () => go({ before: conn(tiles[at - 1]) }, () => tiles[at - 1].before(me), 'left') } : null,
    !last && tiles[at + 1] ? { icon: 'down', label: 'Right', run: () => go({ after: conn(tiles[at + 1]) }, () => tiles[at + 1].after(me), 'right') } : null,
    !last ? { icon: 'down2', label: 'To bottom', run: () => go({}, () => (grid.done ? tiles.at(-1).after(me) : me.remove()), 'to the bottom') } : null,
  ].filter(Boolean);
  return { icon: 'move', label: 'Move', band: true, side: 'right', submenu: options };
}

/* Search snippets mark matches with \x02 … \x03: turn those into <mark>, everything else stays text. */
function highlighted(text) {
  return text.split(/(\x02[^\x03]*\x03)/).map(part =>
    part.startsWith('\x02') ? h('mark', null, part.slice(1, -1)) : part);
}

/* A row of the table view: what it is, its title, type, how many channels it's in, when it was added. */
function rowContent(item) {
  if (item.type === 'channel') return plural(item.count, 'block');
  if (item.kind === 'text') return item.content.replace(/\s+/g, ' ').slice(0, 160);
  if (item.source_url) return item.source_url.replace(/^https?:\/\/(www\.)?/, '');
  return item.filename || kindLabel(item);
}

function makeRow(item, grid) {
  const channel = item.type === 'channel';
  const href = channel ? `/c/${enc(item.slug)}` : `/b/${item.id}`;
  let thumb;
  if (channel) thumb = h('span', { class: 'tthumb tthumb-channel' });
  else if (item.thumb_url) thumb = h('img', { class: 'tthumb', src: item.thumb_url, alt: '', loading: 'lazy' });
  else thumb = h('span', { class: 'tthumb tthumb-empty' }, item.kind === 'text' ? '¶' : (extOf(item) || kindLabel(item)).slice(0, 4));
  const title = channel ? item.title : blockTitle(item);
  return h('div', {
    class: 'trow' + (channel ? ` trow-channel hue-${item.hue}` : '') + (item.pinned ? ' pinned' : '') + (!channel && selection.ids.has(item.id) ? ' selected' : ''), role: 'row',
    dataset: channel ? { key: keyOf(item), conn: item.connection_id || '' } : { key: keyOf(item), blockId: item.id, conn: item.connection_id || '' },
    onclick: event => { if (!event.target.closest('button, a')) navigate(href); },
  },
    h('span', { class: 'tc tc-content', role: 'cell' }, thumb,
      h('span', { class: 'tc-text' }, item.snippet ? highlighted(item.snippet) : rowContent(item))),
    h('span', { class: 'tc tc-title', role: 'cell' }, item.pinned ? h('span', { class: 'pin-dot', title: 'Pinned' }, '● ') : null,
      h('a', { href }, title || h('span', { class: 'dim' }, 'Untitled'))),
    h('span', { class: 'tc tc-type', role: 'cell' }, channel ? 'Channel' : kindLabel(item)),
    h('span', { class: 'tc tc-num', role: 'cell' }, item.connections_count ?? ''),
    h('span', { class: 'tc tc-date', role: 'cell', title: (item.connected_at || item.created_at) ? new Date(item.connected_at || item.created_at).toLocaleString() : null },
      (item.connected_at || item.created_at) ? ago(item.connected_at || item.created_at) : ''),
    h('span', { class: 'tc tc-act', role: 'cell' },
      channel
        ? (grid.channel && item.connection_id ? h('button', { type: 'button', class: 'mini', title: `Remove from ${grid.channel.title}`, onclick: () => grid.disconnectChild(item) }, 'Remove') : null)
        : h('button', { type: 'button', class: 'mini', title: 'Connect to a channel', onclick: () => connectDialog({ block: item }) }, 'Connect')));
}

/* ---- the grid: paging, adding, removing, drag to reorder ------------------ */

const PAGE_SIZE = 60;

function createGrid({ load, first = null, lead = [], channel = null, sortable = false, empty = '', mode = 'grid' }) {
  const table = mode === 'table';
  const make = table ? makeRow : makeTile;
  const el = h('div', table ? { class: 'table-body', role: 'rowgroup' } : { class: 'grid' });
  const sentinel = h('div', { class: 'sentinel' });
  const emptyEl = empty ? h('div', { class: 'notice', hidden: true }, h('p', null, empty)) : null;
  const body = table
    ? h('div', { class: 'table', role: 'table' },
      h('div', { class: 'trow thead', role: 'row' }, ['Content', 'Title', 'Type', 'Channels', 'Added', ''].map((label, i) =>
        h('span', { class: `tc ${['tc-content', 'tc-title', 'tc-type', 'tc-num', 'tc-date', 'tc-act'][i]}`, role: 'columnheader' }, label))),
      el)
    : el;
  const grid = {
    el: h('div', null, body, emptyEl, sentinel), mode,
    items: new Map(), channel, sortable, done: false, loading: false,
  };
  let offset = 0; // how many of the server's rows we hold, kept in step with local adds and removes
  const leads = [lead].flat();
  el.append(...leads);
  const lastLead = () => leads[leads.length - 1] || null;

  const refreshEmpty = () => {
    if (emptyEl) emptyEl.hidden = !(grid.done && grid.items.size === 0 && !el.querySelector('.tile-pending, .trow-pending'));
  };

  function take(result) {
    for (const item of result.items) {
      if (grid.items.has(keyOf(item))) continue;
      grid.items.set(keyOf(item), item);
      el.append(make(item, grid));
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

  grid.blockIds = () => [...el.querySelectorAll('[data-block-id]')].map(t => Number(t.dataset.blockId));

  const insertFirst = node => {
    const anchor = lastLead();
    if (anchor) anchor.after(node); else el.prepend(node);
  };

  grid.prepend = item => {
    if (grid.items.has(keyOf(item))) return;
    grid.items.set(keyOf(item), item);
    insertFirst(make(item, grid));
    offset++;
    refreshEmpty();
  };

  grid.pending = label => {
    const tile = table
      ? h('div', { class: 'trow trow-pending', role: 'row' },
        h('span', { class: 'tc tc-content' }, h('span', { class: 'tthumb' }, h('span', { class: 'spinner' })), h('span', { class: 'tc-text' }, label)),
        h('span', { class: 'tc tc-title dim' }, 'Saving…'))
      : h('div', { class: 'tile tile-pending' },
        h('div', { class: 'tile-face' }, h('div', { class: 'spinner' }), h('div', { class: 'pending-label' }, label)),
        h('div', { class: 'tile-cap' }, h('div', { class: 'tile-sub' }, 'Saving…')));
    insertFirst(tile);
    return {
      done(item) {
        grid.items.set(keyOf(item), item);
        tile.replaceWith(make(item, grid));
        offset++;
      },
      fail() { tile.remove(); refreshEmpty(); },
    };
  };

  grid.remove = key => {
    if (!grid.items.delete(key)) return;
    el.querySelector(`[data-key="${key}"]`)?.remove();
    offset = Math.max(0, offset - 1);
    refreshEmpty();
  };

  grid.update = block => {
    const key = keyOf(block);
    const old = grid.items.get(key);
    if (!old) return;
    const merged = { ...block, connection_id: old.connection_id, connected_at: old.connected_at, connections_count: old.connections_count };
    grid.items.set(key, merged);
    el.querySelector(`[data-key="${key}"]`)?.replaceWith(make(merged, grid));
  };

  grid.pin = async (item, pinned) => {
    try {
      await api('POST', `/api/channels/${enc(channel.slug)}/pin`, item.type === 'channel' ? { child: item.slug, pinned } : { block_id: item.id, pinned });
      toast(pinned ? 'Pinned to the top' : 'Unpinned');
      state.dirty = true;
      route();
    } catch (err) { toast(err.message, { error: true }); }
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


/* 16px line icons, drawn to sit like Are.na's */
const ICON_PATHS = {
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.4 10.4L14 14"/>',
  more: '<circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none"/>',
  arrow: '<path d="M2.5 8h11M9.5 4l4 4-4 4"/>',
  left: '<path d="M10 3L5 8l5 5"/>',
  right: '<path d="M6 3l5 5-5 5"/>',
  close: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/>',
  gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
  play: '<path d="M4.5 2.5v11l9-5.5z"/>',
  download: '<path d="M8 2v8.5M4.5 7L8 10.5 11.5 7M2.5 13.5h11"/>',
  code: '<path d="M5.5 4L1.5 8l4 4M10.5 4l4 4-4 4"/>',
  globe: '<circle cx="8" cy="8" r="6.5"/><path d="M1.5 8h13M8 1.5c-2.2 2.4-2.2 10.6 0 13M8 1.5c2.2 2.4 2.2 10.6 0 13"/>',
  external: '<path d="M9.5 2.5h4v4M13.5 2.5L8 8M12 9.5v4H2.5V4h4"/>',
  copy: '<rect x="5" y="5" width="8.5" height="8.5" rx="1"/><path d="M11 5V2.5H2.5V11H5"/>',
  expand: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  info: '<circle cx="8" cy="8" r="6.5"/><path d="M8 7.2V11.5"/><circle cx="8" cy="4.9" r=".6" fill="currentColor" stroke="none"/>',
  move: '<path d="M8 1.5v13M1.5 8h13M6 3.5l2-2 2 2M6 12.5l2 2 2-2M3.5 6l-2 2 2 2M12.5 6l2 2-2 2"/>',
  grip: '<g fill="currentColor" stroke="none"><circle cx="6" cy="4" r="1"/><circle cx="10" cy="4" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="6" cy="12" r="1"/><circle cx="10" cy="12" r="1"/></g>',
  up: '<path d="M4 10l4-4 4 4"/>',
  up2: '<path d="M4 8.5l4-4 4 4M4 12.5l4-4 4 4"/>',
  down: '<path d="M4 6l4 4 4-4"/>',
  down2: '<path d="M4 3.5l4 4 4-4M4 7.5l4 4 4-4"/>',
  help: '<circle cx="8" cy="8" r="6"/><path d="M6.3 6.4a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.4"/><circle cx="8" cy="11.4" r=".5" fill="currentColor" stroke="none"/>',
  filter: '<path d="M2.5 3h11L9.2 8.3v4.4l-2.4-1.2V8.3z"/>',
  theme: '<circle cx="8" cy="8" r="6"/><path d="M8 2v12" /><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/>',
  user: '<circle cx="8" cy="5.5" r="2.7"/><path d="M2.8 14c.6-2.8 2.6-4.3 5.2-4.3s4.6 1.5 5.2 4.3"/>',
  feed: '<rect x="2.5" y="3" width="11" height="4.2" rx="1"/><rect x="2.5" y="8.8" width="11" height="4.2" rx="1"/>',
  explore: '<circle cx="8" cy="8" r="6"/><path d="M10.6 5.4L9.1 9.1 5.4 10.6 6.9 6.9z"/>',
  grid: '<rect x="2.5" y="2.5" width="4.5" height="4.5"/><rect x="9" y="2.5" width="4.5" height="4.5"/><rect x="2.5" y="9" width="4.5" height="4.5"/><rect x="9" y="9" width="4.5" height="4.5"/>',
  shuffle: '<path d="M2 4.5h2.5c2.5 0 4 7 6.5 7H14M2 11.5h2.5c1 0 1.8-1.1 2.6-2.5M9 6c.6-.9 1.2-1.5 2-1.5H14M12 2.5l2 2-2 2M12 9.5l2 2-2 2"/>',
  channel: '<rect x="2.5" y="2.5" width="11" height="11"/>',
  block: '<rect x="3" y="3" width="10" height="10" rx="1"/><path d="M3 10.5l3-3 2.5 2.5L10.5 8 13 10.5"/>',
  minus: '<circle cx="8" cy="8" r="6"/><path d="M5 8h6"/>',
  pin: '<path d="M8 9.5V14M5 9.5h6M6 2.5h4l-.6 4 2.1 3H4.5l2.1-3z"/>',
  edit: '<path d="M10.5 2.8l2.7 2.7-7.7 7.7H2.8v-2.7z"/>',
  check: '<path d="M3 8.5l3 3 7-7"/>',
  blank: '',
  folder: '<path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/>',
  enter: '<rect x="1.5" y="3" width="13" height="10" rx="1.5"/><path d="M11 6v2.5H5.5M7 7l-1.5 1.5L7 10"/>',
  plus: '<path d="M8 2v12M2 8h12"/>',
};
const monthYear = iso => new Date(iso).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
function icon(name) {
  const span = document.createElement('span');
  span.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3">${ICON_PATHS[name]}</svg>`;
  return span.firstChild;
}

/* ---- pages --------------------------------------------------------------- */

/* The profile header, as Are.na draws it: Info (joined) · View · whatever the view adds. */
const PROFILE_VIEWS = [['channels', 'Channels'], ['blocks', 'Blocks'], ['table', 'Table'], ['index', 'Index'], ['all', 'All']];
const PROFILE_ORDERS = [['relevance', 'Relevance', 'newest'], ['updated', 'Recently updated'], ['newest', 'Newest first'], ['oldest', 'Oldest first'],
  ['title', 'Alphabetical by title'], ['connections', 'No. of connections'], ['random', 'Random']];
const profileColumn = (label, ...body) => h('section', { class: 'col' }, h('h2', null, label), ...body);
const profileOpt = (on, label, href, onclick) => h('a', { class: 'opt' + (on ? ' on' : ''), href, onclick }, label);
function profileStrip(active, joined, ...more) {
  const fact = (label, value) => h('div', { class: 'fact' }, h('dt', null, label), h('dd', null, value));
  return h('div', { class: 'channel-info' + (active === 'channels' || active === 'index' ? ' profile-info' : '') },
    profileColumn('Info', h('p', { class: 'dim' }, '—'), h('dl', { class: 'facts' }, fact('Joined', joined ? monthYear(joined) : '—'))),
    profileColumn('View', h('div', { class: 'opts' }, PROFILE_VIEWS.map(([id, label]) => profileOpt(active === id, label, `/profile/${id}`)))),
    ...more.map(([label, body]) => profileColumn(label, body)));
}
const joinedAt = channels => channels.reduce((min, c) => (!min || c.created_at < min ? c.created_at : min), null);
const profileCrumbs = () => [{ label: OWNER_NAME, badge: 'Local library' }];
function profileActions(extra = []) {
  return [
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Search this profile', title: 'Search this profile', onclick: () => openScopedPalette({ label: OWNER_NAME }) }, icon('search')),
    menuButton('More options', () => [
      { icon: 'plus', label: 'New channel', run: () => channelDialog() },
      ...extra,
      { icon: 'code', label: 'API', tag: 'JSON', band: true, href: '/api/channels', external: true },
    ]),
  ];
}

/* Blocks, Table, Index and All: everything in the library, the way Are.na's profile shows it. */
async function profilePage(view) {
  localStorage.setItem('cairn-profile-view', view);
  if (view === 'channels') return homePage();
  const channels = await api('GET', '/api/channels?sort=title');
  const joined = joinedAt(channels);
  const params = new URLSearchParams(location.search);

  if (view === 'index') {
    const owner = params.get('owner') || 'me';
    const privacy = params.get('privacy') || 'all';
    const href = changes => { const q = new URLSearchParams({ owner, privacy, ...changes }); if (q.get('owner') === 'me') q.delete('owner'); if (q.get('privacy') === 'all') q.delete('privacy'); return `/profile/index${q.toString() ? `?${q}` : ''}`; };
    // every cairn channel is yours and private: the other choices are honest empty lists
    const shown = owner === 'me' && (privacy === 'all' || privacy === 'private') ? channels : [];
    const filter = h('input', { type: 'text', class: 'index-filter', placeholder: 'Filter index', 'aria-label': 'Filter index', autocomplete: 'off', spellcheck: false });
    const list = h('div', { class: 'index-list' });
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const groups = new Map();
      shown.filter(c => c.title.toLowerCase().includes(q)).forEach(c => {
        const letter = /^[a-z]/i.test(c.title) ? c.title[0].toUpperCase() : '#';
        if (!groups.has(letter)) groups.set(letter, []);
        groups.get(letter).push(c);
      });
      list.replaceChildren(...[...groups].flatMap(([letter, group]) => [
        h('h2', { class: 'index-letter' }, letter),
        ...group.map(c => h('a', { class: `index-row hue-${c.hue}`, href: `/c/${enc(c.slug)}` }, h('span', { class: 'index-title' }, c.title), h('span', { class: 'index-count' }, c.count))),
      ]));
      // Are.na's empty state: a grey box with an info icon
      if (!groups.size) list.replaceChildren(h('p', { class: 'index-empty' }, icon('info'),
        h('span', null, 'No channels match the current filters. Try changing your search query or privacy filter.')));
    };
    filter.addEventListener('input', draw);
    draw();
    return {
      crumbs: profileCrumbs(), actions: profileActions(),
      el: h('div', null,
        profileStrip('index', joined,
          ['Owned by', h('div', { class: 'opts' }, profileOpt(owner === 'me', OWNER_NAME, href({ owner: 'me' })), profileOpt(owner === 'collab', 'Collaborations', href({ owner: 'collab' })))],
          ['Privacy', h('div', { class: 'opts' }, [['all', 'All'], ['closed', 'Closed'], ['open', 'Open'], ['private', 'Private']].map(([id, label]) => profileOpt(privacy === id, label, href({ privacy: id }))))]),
        h('div', { class: 'index' }, h('label', { class: 'index-search' }, filter, icon('search')), list)),
    };
  }

  const order = PROFILE_ORDERS.some(([id]) => id === params.get('order')) ? params.get('order') : 'relevance';
  const apiOrder = (PROFILE_ORDERS.find(([id]) => id === order)[2]) || order;
  const seed = order === 'random' ? (Number(sessionStorage.getItem('cairn-seed')) || newSeed()) : 1;
  const load = (offset, limit) => api('GET', `/api/blocks?offset=${offset}&limit=${limit}&order=${apiOrder}&seed=${seed}`);
  const first = await load(0, PAGE_SIZE);
  if (view === 'all') {
    // Are.na's All weaves channels in among the blocks by the same order; they land on the first page
    const key = item => ({ relevance: item.updated_at, updated: item.updated_at, oldest: item.created_at, title: (item.title || item.filename || '').toLowerCase() }[order] ?? item.created_at) || '';
    const asc = order === 'oldest' || order === 'title';
    const merged = [...first.items, ...channels.map(c => ({ ...c, type: 'channel' }))];
    if (order !== 'random' && order !== 'connections') merged.sort((a, b) => (asc ? 1 : -1) * (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    first.items = merged;
  }
  const grid = createGrid({ load, first, mode: view === 'table' ? 'table' : 'grid', empty: 'No blocks yet.' });
  const orderHref = id => `/profile/${view}${id === 'relevance' ? '' : `?order=${id}`}`;
  const orders = ['Order', h('div', { class: 'opts' }, PROFILE_ORDERS.map(([id, label]) =>
    profileOpt(order === id, id === 'random' && order === 'random' ? 'Shuffle again' : label, orderHref(id), id === 'random' ? () => { newSeed(); state.dirty = true; } : null)))];
  return {
    crumbs: profileCrumbs(), grid, destroy: grid.destroy,
    actions: profileActions([{ icon: 'grid', label: 'Select blocks', key: 'S', run: () => startSelection() }]),
    el: h('div', { class: 'profile-blocks' }, profileStrip(view, joined, orders), grid.el),
  };
}

function subnav(active, right) {
  const tab = (id, label, href) => h('a', { href, class: active === id ? 'on' : '' }, label);
  return h('div', { class: 'subnav' },
    h('div', { class: 'tabs' }, tab('channels', 'Channels', '/profile'), tab('blocks', 'Blocks', '/blocks')),
    right || null);
}

function stripChip(item) {
  if (item.type === 'channel') {
    return h('a', { class: `chip chip-channel hue-${item.hue}`, href: `/c/${enc(item.slug)}`, title: item.title }, item.title);
  }
  let inner;
  if (item.thumb_url) inner = h('img', { loading: 'lazy', decoding: 'async', sizes: item.srcset ? '301px' : null, srcset: item.srcset || null, src: item.thumb_url, alt: '' });
  else if (item.kind === 'text') inner = h('div', { class: 'chip-note' }, item.content.slice(0, 160));
  else inner = h('div', { class: 'chip-label' }, extOf(item) || item.host || kindLabel(item));
  return h('a', { class: `chip chip-${item.kind}`, href: `/b/${item.id}`, title: blockTitle(item) || kindLabel(item) }, inner);
}

async function homePage() {
  const sort = localStorage.getItem('cairn-sort') || 'updated';
  const [channels, folders] = await Promise.all([api('GET', `/api/channels?sort=${sort}&preview=8`), api('GET', '/api/folders')]);
  const joined = joinedAt(channels);
  const redraw = () => { state.dirty = true; route(); };
  const patch = async (channel, body, message) => {
    try { await api('PATCH', `/api/channels/${enc(channel.slug)}`, body); toast(message); redraw(); } catch (err) { toast(err.message, { error: true }); }
  };

  const channelMenu = channel => [
    { icon: 'arrow', label: 'Connect', run: () => connectDialog({ channel }) },
    { icon: 'pin', label: channel.pinned ? 'Unpin' : 'Pin to top', run: () => patch(channel, { pinned: !channel.pinned }, channel.pinned ? 'Unpinned' : 'Pinned to the top') },
    ...folders.filter(f => f.id !== channel.folder_id).map(f => ({ icon: 'folder', label: `Move to ${f.name}`, run: () => patch(channel, { folder_id: f.id }, `Moved to ${f.name}`) })),
    channel.folder_id ? { icon: 'folder', label: 'Take out of folder', run: () => patch(channel, { folder_id: null }, 'Taken out of the folder') } : null,
    { icon: 'folder', label: 'New folder with this channel…', run: () => nameDialog({ title: 'New folder', action: 'Create folder', onSave: async name => {
      const folder = await api('POST', '/api/folders', { name });
      await patch(channel, { folder_id: folder.id }, `Moved to ${folder.name}`);
    } }) },
  ];
  // Are.na makes the whole row a link; buttons and links inside it keep their own clicks
  const openRow = channel => event => { if (!event.target.closest('a, button, .menu')) navigate(`/c/${enc(channel.slug)}`); };
  const row = channel => h('section', { class: `row hue-${channel.hue}` + (channel.pinned ? ' pinned' : ''), onclick: openRow(channel) },
    h('div', { class: 'row-head' },
      h('a', { class: 'row-title', href: `/c/${enc(channel.slug)}` }, channel.title),
      h('div', { class: 'row-meta' }, h('b', null, `by ${OWNER_NAME}`), h('span', null, plural(channel.count, 'block')), h('span', null, ago(channel.updated_at)), channel.pinned ? h('span', null, 'Pinned') : null)),
    h('div', { class: 'row-strip' },
      channel.preview.length ? channel.preview.map(stripChip) : h('span', { class: 'row-empty' }, 'Empty')),
    menuButton(`Options for ${channel.title}`, () => channelMenu(channel), { cls: 'icon-btn row-more' }));

  const folded = new Set(JSON.parse(localStorage.getItem('cairn-folded') || '[]'));
  const fold = key => {
    if (folded.has(key)) folded.delete(key); else folded.add(key);
    localStorage.setItem('cairn-folded', JSON.stringify([...folded]));
    redraw();
  };
  const group = (key, name, list, menu) => h('section', { class: 'folder' + (folded.has(key) ? ' folded' : '') },
    h('div', { class: 'folder-head' },
      h('button', { type: 'button', class: 'folder-toggle', 'aria-expanded': String(!folded.has(key)), onclick: () => fold(key) },
        h('span', { class: 'caret', 'aria-hidden': 'true' }, folded.has(key) ? '▸' : '▾'), name, h('span', { class: 'count' }, list.length)),
      menu ? menuButton(`Options for ${name}`, menu, { cls: 'row-menu' }) : null),
    folded.has(key) ? null : h('div', { class: 'rows' }, list.length ? list.map(row) : h('p', { class: 'dim folder-empty' }, 'No channels in this folder yet. Use a channel’s ⋯ menu to move it here.')));

  let body;
  if (!channels.length) {
    body = h('div', { class: 'notice' },
      h('h1', null, 'Your library is empty.'),
      h('p', null, 'Channels hold images, links, notes and files. Start with one.'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => channelDialog() }, 'New channel'));
  } else if (!folders.length) {
    body = h('div', { class: 'rows' }, channels.map(row));
  } else {
    body = h('div', { class: 'folders' },
      folders.map(folder => group(`f${folder.id}`, folder.name, channels.filter(c => c.folder_id === folder.id), () => [
        { label: 'Rename folder…', run: () => nameDialog({ title: 'Rename folder', value: folder.name, action: 'Save', onSave: async name => { await api('PATCH', `/api/folders/${folder.id}`, { name }); redraw(); } }) },
        { label: 'Delete folder', danger: true, run: async () => {
          const answer = await confirmDialog({ title: `Delete the folder “${folder.name}”?`, body: 'Only the folder goes. Its channels stay, outside any folder.', action: 'Delete folder' });
          if (!answer) return;
          try { await api('DELETE', `/api/folders/${folder.id}`); redraw(); } catch (err) { toast(err.message, { error: true }); }
        } },
      ])),
      group('none', 'Not in a folder', channels.filter(c => !c.folder_id), null));
  }
  const newFolder = h('button', { type: 'button', class: 'btn soft', onclick: () => nameDialog({ title: 'New folder', action: 'Create folder', onSave: async name => { await api('POST', '/api/folders', { name }); redraw(); } }) }, 'New folder');
  const sortItems = [['updated', 'Recently updated'], ['created', 'Newest first'], ['title', 'Alphabetical by title']].map(([value, label]) =>
    ({ icon: value === sort ? 'check' : 'blank', label: `Sort: ${label}`, run: () => { localStorage.setItem('cairn-sort', value); redraw(); } }));
  return {
    crumbs: profileCrumbs(),
    actions: profileActions([{ icon: 'folder', label: 'New folder', run: () => newFolder.click() }, ...(channels.length > 1 ? sortItems : [])]),
    el: h('div', null, profileStrip('channels', joined), body),
  };
}

/* A one-field dialog for naming things. */
function nameDialog({ title, value = '', action, onSave }) {
  const input = h('input', { type: 'text', class: 'big-input', value, maxlength: '120', required: true, 'aria-label': 'Name' });
  openModal(h('form', {
    class: 'form',
    onsubmit: async event => {
      event.preventDefault();
      try { await onSave(input.value); closeModal(); } catch (err) { toast(err.message, { error: true }); }
    },
  }, h('div', { class: 'modal-head' }, title), input, h('button', { class: 'btn primary wide', type: 'submit' }, action)),
  { narrow: true, label: title });
  input.select();
}

async function folderDialog(channel) {
  let folders;
  try { folders = await api('GET', '/api/folders'); } catch (err) { return toast(err.message, { error: true }); }
  const move = async (folderId, name) => {
    try {
      Object.assign(channel, await api('PATCH', `/api/channels/${enc(channel.slug)}`, { folder_id: folderId }));
      closeModal();
      toast(folderId ? `Moved to ${name}` : 'Taken out of its folder');
    } catch (err) { toast(err.message, { error: true }); }
  };
  openModal(h('div', { class: 'picker' },
    h('div', { class: 'modal-head' }, `Move “${channel.title}” to…`),
    h('div', { class: 'picker-list' },
      folders.map(f => h('button', { type: 'button', class: 'pick' + (f.id === channel.folder_id ? ' on' : ''), onclick: () => move(f.id, f.name) },
        h('span', { class: 'pick-title' }, f.name), h('span', { class: 'pick-state' }, f.id === channel.folder_id ? 'Here now' : ''))),
      channel.folder_id ? h('button', { type: 'button', class: 'pick', onclick: () => move(null) }, h('span', { class: 'pick-title' }, 'No folder')) : null,
      h('button', { type: 'button', class: 'pick', onclick: () => nameDialog({ title: 'New folder', action: 'Create and move', onSave: async name => {
        const folder = await api('POST', '/api/folders', { name });
        await move(folder.id, folder.name);
      } }) }, h('span', { class: 'pick-title' }, '+ New folder…')))),
  { narrow: true, label: 'Move to folder' });
}

function scopedSearch(channel) {
  openScopedPalette({ label: channel.title, slug: channel.slug });
}

/* Are.na's scoped command menu: the same palette, centred over a blurred page, with a scope chip. */
function openScopedPalette(scope) {
  closePalette();
  const restore = document.activeElement;
  const input = h('input', {
    type: 'text', class: 'cmdk-input', role: 'combobox', placeholder: `Search within ${scope.label}…`,
    autocomplete: 'off', spellcheck: false, 'aria-label': `Search within ${scope.label}`,
  });
  const clear = h('button', {
    type: 'button', class: 'cmdk-clear', 'aria-label': 'Clear search', title: 'Clear search',
    onclick: () => { if (!input.value) return closePalette(); input.value = ''; palette.sel = 0; drawPalette(); input.focus(); },
  }, icon('close'));
  const body = h('div', { class: 'cmdk-body', role: 'listbox', 'aria-label': 'Suggestions' });
  const overlay = h('div', { class: 'cmdk-overlay' },
    h('div', { class: 'cmdk', role: 'dialog', 'aria-label': 'Command menu' },
      h('div', { class: 'cmdk-top' }, h('span', { class: 'cmdk-chip' }, scope.label), input, clear),
      body));
  overlay.addEventListener('mousedown', event => { if (event.target === overlay) closePalette(); });
  document.body.append(overlay);
  Object.assign(palette, { modal: overlay, input, scope, el: body, sel: 0, restore });
  input.addEventListener('input', () => { palette.sel = 0; clearTimeout(palette.timer); palette.timer = setTimeout(drawPalette, 120); });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); palette.sel = Math.min(palette.sel + 1, palette.rows.length - 1); renderPalette(palette.rows); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); palette.sel = Math.max(palette.sel - 1, 0); renderPalette(palette.rows); }
    else if (event.key === 'Enter') { event.preventDefault(); runPalette(palette.sel, event.metaKey || event.ctrlKey); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePalette(); }
    else return;
    event.stopPropagation();
  });
  input.focus();
  drawPalette();
}

const selectButton = () => h('button', { type: 'button', class: 'btn soft', onclick: () => startSelection(), title: 'Select several blocks (or shift-click one)' }, 'Select');

/* The whole library, shuffled. */
async function randomPage() {
  const seed = Number(sessionStorage.getItem('cairn-seed')) || newSeed();
  const load = (offset, limit) => api('GET', `/api/blocks?order=random&seed=${seed}&offset=${offset}&limit=${limit}`);
  const first = await load(0, PAGE_SIZE);
  const grid = createGrid({ load, first, empty: 'Nothing to shuffle yet.' });
  const surprise = async () => {
    try { navigate(`/b/${(await api('GET', '/api/random')).id}`); } catch (err) { toast(err.message, { error: true }); }
  };
  return {
    crumbs: [{ label: 'Random' }], grid, destroy: grid.destroy,
    actions: [
      selectButton(),
      h('button', { type: 'button', class: 'btn soft', onclick: () => { newSeed(); state.dirty = true; route(); } }, 'Shuffle again'),
      h('button', { type: 'button', class: 'btn soft', onclick: surprise, title: 'Open one block at random' }, 'Surprise me'),
    ],
    el: h('div', null, h('div', { class: 'subnav' }, h('span', null, `${plural(first.total, 'block')}, in a random order`)), grid.el),
  };
}

function addTile({ onText, onFiles }) {
  const text = h('textarea', { spellcheck: false, 'aria-label': 'Add to this channel', placeholder: ' ' });
  const picker = h('input', { type: 'file', multiple: true, hidden: true });
  let tile;
  const sync = () => tile.classList.toggle('has-text', text.value.trim() !== '');
  const submit = () => {
    const value = text.value.trim();
    if (!value) return text.focus();
    text.value = '';
    sync();
    setExpanded(false);
    onText(value);
  };
  text.addEventListener('input', sync);
  text.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
    else if (event.key === 'Escape') {
      event.stopPropagation();
      if (tile.classList.contains('expanded')) setExpanded(false);
      else { text.value = ''; sync(); text.blur(); }
    }
  });
  picker.addEventListener('change', () => {
    if (picker.files.length) onFiles([...picker.files]);
    picker.value = '';
  });
  const expand = h('button', {
    class: 'add-expand', type: 'button', 'aria-label': 'Expand editor', title: 'Expand',
    onmousedown: event => event.preventDefault(),
    onclick: event => { event.stopPropagation(); setExpanded(!tile.classList.contains('expanded')); text.focus(); },
  });
  // Are.na's expanded editor: a 720x560 dialog over a blurred page, with a keyed Add block button
  const setExpanded = on => {
    tile.classList.toggle('expanded', on);
    text.placeholder = on ? 'Type text, paste a URL, or write markdown' : ' ';
  };
  const bigSubmit = h('button', { class: 'add-big-submit', type: 'button', onmousedown: event => event.preventDefault(), onclick: event => { event.stopPropagation(); submit(); } },
    'Add block', h('span', { class: 'add-big-keys', 'aria-hidden': 'true' }, '⌘', icon('enter')));
  expand.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 5V1h4M11 1h4v4M15 11v4h-4M5 15H1v-4"/></svg>';
  tile = h('div', { class: 'tile tile-add' },
    h('div', { class: 'tile-face', onclick: () => text.focus() },
      text,
      h('span', { class: 'add-plus', 'aria-hidden': 'true' }, icon('plus')),
      h('p', { class: 'add-prompt' }, h('span', null, 'Drop or ',
        h('a', { href: '#', onclick: event => { event.preventDefault(); event.stopPropagation(); picker.click(); } }, 'choose'),
        ' files, paste a URL (image, video, or link) or type text here')),
      expand,
      h('kbd', { class: 'add-hint add-hint-idle' }, '⌘ENTER'),
      h('kbd', { class: 'add-hint add-hint-open' }, 'SHIFT + ENTER FOR LINE BREAK'),
      bigSubmit,
      picker),
    h('div', { class: 'tile-cap' },
      h('button', { class: 'add-submit', type: 'button', onmousedown: event => event.preventDefault(), onclick: submit }, 'Add block')));
  tile.focusText = () => { text.focus(); text.scrollIntoView({ block: 'nearest' }); };
  return tile;
}

const ORDERS = [
  ['position', 'As arranged'], ['updated', 'Updated recently'], ['newest', 'Newest first'], ['oldest', 'Oldest first'],
  ['title', 'Alphabetical by title'], ['connections', 'No. of connections'], ['random', 'Random'],
];

function newSeed() {
  const seed = 1 + Math.floor(Math.random() * 999999);
  sessionStorage.setItem('cairn-seed', String(seed));
  return seed;
}

async function channelPage(slug, view = 'grid') {
  const base = `/api/channels/${enc(slug)}`;
  const here = `/c/${enc(slug)}`;
  const table = view === 'table';
  const asked = new URLSearchParams(location.search).get('order');
  const order = ORDERS.some(([id]) => id === asked) ? asked : 'position';
  const viewHref = (asTable, id = order) => `${here}${asTable ? '/table' : ''}${id === 'position' ? '' : `?order=${id}`}`;
  const seed = Number(sessionStorage.getItem('cairn-seed')) || newSeed();
  const orderQuery = order === 'position' ? '' : `&order=${order}${order === 'random' ? `&seed=${seed}` : ''}`;
  const load = (offset, limit) => api('GET', `${base}/contents?offset=${offset}&limit=${limit}${orderQuery}`);
  let channel, first;
  try {
    [channel, first] = await Promise.all([api('GET', base), load(0, PAGE_SIZE)]);
  } catch {
    return notice('That channel doesn’t exist.', 'Back to channels', '/');
  }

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

  const adder = table ? null : addTile({ onText: addText, onFiles: addFiles });
  const grid = createGrid({
    load, first, channel, mode: view, sortable: !table && order === 'position', lead: adder || [],
    empty: table ? 'Nothing in this channel yet. Paste or drop something to add it.' : '',
  });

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

  // --- the info strip: Info · Appears in · View · Order
  const column = (label, ...body) => h('section', { class: 'col' }, h('h2', null, label), ...body);
  const facts = h('dl', { class: 'facts' });
  const fact = (label, value, title) => h('div', { class: 'fact' }, h('dt', null, label), h('dd', { title }, value));
  const drawFacts = () => facts.replaceChildren(
    fact('Started', ago(channel.created_at), new Date(channel.created_at).toLocaleString()),
    fact('Length', channel.count.toLocaleString()));
  const parents = h('div', { class: 'col-body parents' });
  const drawParents = () => parents.replaceChildren(
    ...channel.parents.flatMap((parent, i) => [i ? h('span', { class: 'dim' }, ', ') : null,
      h('a', { class: `parent hue-${parent.hue}`, href: `/c/${enc(parent.slug)}` }, parent.title)]),
    h('div', null, h('button', { type: 'button', class: 'btn soft', onclick: () => connectDialog({ channel }) }, 'Connect', icon('arrow'))));
  drawFacts();
  drawParents();
  const opt = (on, label, href, onclick) => h('a', { class: 'opt' + (on ? ' on' : ''), href, onclick }, label);
  const info = h('div', { class: `channel-info hue-${channel.hue}` },
    column('Info', channel.description_html ? markdown(channel.description_html, 'channel-desc') : h('p', { class: 'dim' }, '—'), facts),
    // Are.na's Collaborators column: in cairn the only collaborator is you
    column('Collaborators', h('div', null, h('button', {
      type: 'button', class: 'collab-add', 'aria-label': 'Add collaborators', title: 'Add collaborators', onclick: () => collaboratorsDialog(),
    }, icon('plus')))),
    column('This channel appears in', parents),
    column('View', h('div', { class: 'opts' }, opt(!table, 'Grid', viewHref(false)), opt(table, 'Table', viewHref(true)))),
    column('Order', h('div', { class: 'opts' }, ORDERS.map(([id, label]) =>
      opt(order === id, id === 'random' && order === 'random' ? 'Shuffle again' : label, viewHref(table, id),
        id === 'random' ? () => { newSeed(); state.dirty = true; } : null)))));

  const setChannel = async (body, message) => {
    try {
      Object.assign(channel, await api('PATCH', base, body));
      toast(message);
    } catch (err) { toast(err.message, { error: true }); }
  };
  const actions = [
    h('button', { type: 'button', class: 'btn soft', onclick: () => startSelection(), title: 'Select several blocks (or shift-click one)' }, 'Select'),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Search this channel', title: 'Search this channel', onclick: () => scopedSearch(channel) }, icon('search')),
    h('button', { type: 'button', class: 'btn soft', onclick: () => connectDialog({ channel }) }, 'Connect', icon('arrow')),
    // Are.na's channel menu: Settings ⌘E, …, Present, Download, Share, API. Mute, Flag and Share
    // have no meaning in a one-person local library, so cairn leaves them out.
    menuButton('More options', () => [
      { icon: 'gear', label: 'Settings', key: '⌘E', run: openSettings },
      { icon: 'play', label: 'Present', band: true, run: present },
      { icon: 'download', label: 'Download', band: true, href: `${base}/export`, download: true },
      { icon: 'pin', band: true, label: channel.pinned ? 'Unpin from profile' : 'Pin to top of profile',
        run: () => setChannel({ pinned: !channel.pinned }, channel.pinned ? 'Unpinned' : 'Pinned to the top of your channels') },
      { icon: 'folder', label: 'Move to folder…', band: true, run: () => folderDialog(channel) },
      { icon: 'code', label: 'API', tag: 'JSON', band: true, href: base, external: true },
    ]),
  ];

  function openSettings() { channelDialog(channel, { onDelete: remove }); }
  function present() {
    const first = grid.blockIds()[0];
    if (first) navigate(`/b/${first}`); else toast('Nothing to present yet.');
  }
  const page = {
    openSettings,
    crumbs: [{ label: OWNER_NAME, href: '/profile' }, { label: channel.title }], hue: channel.hue, actions,
    grid, channel, addText, addFiles, destroy: grid.destroy,
    focusAdd: adder ? () => adder.focusText() : null,
    el: h('div', null, info, grid.el),
    async refresh() {
      try { channel = Object.assign(channel, await api('GET', base)); drawFacts(); drawParents(); } catch { /* channel is gone */ }
    },
  };
  return page;
}

/* ---- selecting several blocks --------------------------------------------- */

// Shift-click a block (or press Select) to start; then click to add or remove, shift-click for a range.
const selection = { active: false, ids: new Set(), last: null };

function pageBlockIds() { return state.page?.grid ? state.page.grid.blockIds() : []; }

function startSelection() {
  if (!state.page?.grid) return;
  selection.active = true;
  drawSelection();
}

function clearSelection(redraw = true) {
  selection.active = false;
  selection.ids.clear();
  selection.last = null;
  if (redraw) drawSelection(); else document.getElementById('selbar')?.remove();
  document.body.classList.remove('selecting');
}

function toggleSelected(id, range) {
  const ids = pageBlockIds();
  if (range && selection.last != null && ids.includes(selection.last)) {
    const [a, b] = [ids.indexOf(selection.last), ids.indexOf(id)].sort((x, y) => x - y);
    ids.slice(a, b + 1).forEach(each => selection.ids.add(each));
  } else if (selection.ids.has(id)) selection.ids.delete(id);
  else selection.ids.add(id);
  selection.last = id;
  drawSelection();
}

function drawSelection() {
  document.body.classList.toggle('selecting', selection.active);
  for (const el of els.page.querySelectorAll('[data-block-id]')) {
    el.classList.toggle('selected', selection.ids.has(Number(el.dataset.blockId)));
  }
  document.getElementById('selbar')?.remove();
  if (!selection.active) return;
  const n = selection.ids.size;
  const channel = state.page?.channel;
  const none = n === 0;
  const act = (label, run, opts = {}) => h('button', { type: 'button', class: 'btn soft' + (opts.danger ? ' danger' : ''), disabled: none && !opts.always, onclick: run }, label);
  const bar = h('div', { id: 'selbar', role: 'toolbar', 'aria-label': 'Selected blocks' },
    h('span', { class: 'sel-count' }, n ? `${plural(n, 'block')} selected` : 'Click blocks to select them'),
    act('Connect…', () => bulkConnectDialog([...selection.ids])),
    channel ? act('Pin', () => runBulk('pin', { channel: channel.slug })) : null,
    channel ? act('Unpin', () => runBulk('unpin', { channel: channel.slug })) : null,
    channel ? act(`Remove from ${channel.title}`, () => runBulk('disconnect', { channel: channel.slug })) : null,
    act('Delete', async () => {
      const answer = await confirmDialog({
        title: `Delete ${plural(n, 'block')}?`,
        body: 'They’ll be removed from every channel they’re in, and from your library. This can’t be undone.',
        action: `Delete ${plural(n, 'block')}`,
      });
      if (answer) runBulk('delete');
    }, { danger: true }),
    h('span', { class: 'sel-gap' }),
    act('Select all', () => { pageBlockIds().forEach(id => selection.ids.add(id)); drawSelection(); }, { always: true }),
    act('Done', () => clearSelection(), { always: true }));
  document.body.append(bar);
}

async function runBulk(action, extra = {}) {
  const ids = [...selection.ids];
  if (!ids.length) return;
  try {
    const result = await api('POST', '/api/bulk', { action, block_ids: ids, ...extra });
    const verbs = { connect: 'Connected', disconnect: 'Removed', delete: 'Deleted', pin: 'Pinned', unpin: 'Unpinned' };
    toast(`${verbs[action]} ${plural(result.done, 'block')}`);
    clearSelection();
    state.dirty = true;
    route();
  } catch (err) { toast(err.message, { error: true }); }
}

async function bulkConnectDialog(ids) {
  let channels;
  try { channels = await api('GET', '/api/channels?sort=updated'); } catch (err) { return toast(err.message, { error: true }); }
  const go = async channel => { closeModal(); await runBulk('connect', { channel: channel.slug }); };
  const picker = channelPicker({
    channels, stateOf: () => '', onPick: go,
    onCreate: async name => { try { go(await api('POST', '/api/channels', { title: name })); } catch (err) { toast(err.message, { error: true }); } },
  });
  openModal(h('div', { class: 'picker' }, h('div', { class: 'modal-head' }, `Connect ${plural(ids.length, 'block')} to…`), picker.el),
    { narrow: true, label: 'Connect selected blocks' });
  picker.focus();
}

// Clicks on blocks select instead of open while selecting; shift-click starts it.
document.addEventListener('click', event => {
  if (event.button !== 0 || state.viewer || state.modal) return;
  const item = event.target.closest?.('#page [data-block-id]');
  if (!item) return;
  if (!selection.active && !event.shiftKey) return;
  if (!selection.active && event.target.closest('button')) return;
  event.preventDefault();
  event.stopPropagation();
  if (!selection.active) startSelection();
  toggleSelected(Number(item.dataset.blockId), event.shiftKey && selection.ids.size > 0);
}, true);

/* ---- menus --------------------------------------------------------------- */

let openMenuEl = null;

function closeMenu() {
  if (!openMenuEl) return;
  const anchor = openMenuEl.anchor;
  const hadFocus = openMenuEl.contains(document.activeElement) || !!openMenuEl.subEl?.()?.contains(document.activeElement);
  openMenuEl.closeSub?.();
  openMenuEl.remove();
  openMenuEl = null;
  if (hadFocus && anchor?.isConnected) anchor.focus();
}

function openMenu(anchor, items) {
  if (openMenuEl?.anchor === anchor) return closeMenu();
  closeMenu();
  let sub = null;
  const closeSub = () => { sub?.remove(); sub = null; };
  // Are.na's submenus open to the left, top-aligned with their row, on hover or →
  const openSub = (row, subItems) => {
    if (sub?.owner === row) return;
    closeSub();
    sub = h('div', { class: 'menu menu-sub', role: 'menu' }, subItems.map(item => entry(item, true)));
    sub.addEventListener('keydown', event => {
      const all = [...sub.querySelectorAll('.menu-item')];
      const at = all.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') { event.preventDefault(); all[(at + 1) % all.length]?.focus(); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); all[(at - 1 + all.length) % all.length]?.focus(); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); const owner = sub.owner; closeSub(); owner.focus(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); const owner = sub.owner; closeSub(); owner.focus(); }
    });
    sub.owner = row;
    document.body.append(sub);
    const box = row.getBoundingClientRect();
    sub.style.top = `${box.top - 1}px`;
    sub.style.left = row.dataset.side === 'right'
      ? `${Math.min(box.right, innerWidth - sub.offsetWidth - 8)}px`
      : `${Math.max(8, box.left - sub.offsetWidth)}px`;
  };
  const entry = (item, inSub = false) => {
    const leave = inSub ? null : () => closeSub();
    if (item.sep) return h('div', { class: 'menu-sep', role: 'separator' });
    if (item.el) return item.el;
    const inner = [item.icon ? icon(item.icon) : null, h('span', { class: 'menu-label' }, item.label), item.key ? h('kbd', null, item.key) : null,
      item.tag ? h('span', { class: 'menu-tag' }, item.tag) : null, item.checked ? icon('check') : null, item.submenu ? icon('right') : null];
    if (item.submenu) {
      const row = h('button', { type: 'button', class: 'menu-item has-sub' + (item.band ? ' band' : ''), role: 'menuitem', 'aria-haspopup': 'menu', dataset: { side: item.side || 'left' },
        onclick: () => openSub(row, item.submenu), onmouseenter: () => openSub(row, item.submenu) }, inner);
      row.addEventListener('keydown', event => { if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); openSub(row, item.submenu); sub.querySelector('.menu-item')?.focus(); } });
      return row;
    }
    if (item.href) {
      return h('a', {
        class: 'menu-item' + (item.band ? ' band' : ''), role: 'menuitem', href: item.href, download: item.download ? '' : null, onmouseenter: leave,
        target: item.external ? '_blank' : null, rel: item.external ? 'noopener noreferrer' : null, onclick: () => closeMenu(),
      }, inner);
    }
    return h('button', {
      type: 'button', class: 'menu-item' + (item.danger ? ' danger' : '') + (item.band ? ' band' : ''), role: item.checked != null ? 'menuitemcheckbox' : 'menuitem',
      'aria-checked': item.checked != null ? String(!!item.checked) : null, onmouseenter: leave,
      onclick: () => { closeMenu(); item.run(); },
    }, inner);
  };
  const menu = h('div', { class: 'menu', role: 'menu' }, items.filter(Boolean).map(entry));
  menu.anchor = anchor;
  menu.closeSub = closeSub;
  menu.subEl = () => sub;
  document.body.append(menu);
  const box = anchor.getBoundingClientRect();
  menu.style.top = `${Math.min(box.bottom + 5, innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  openMenuEl = menu;
  menu.querySelector('.menu-item')?.focus();
  menu.addEventListener('keydown', event => {
    const all = [...menu.querySelectorAll('.menu-item')];
    const at = all.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') { event.preventDefault(); all[(at + 1) % all.length]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); all[(at - 1 + all.length) % all.length]?.focus(); }
    else if (event.key === 'Tab') closeMenu();
  });
}

function menuButton(label, items, { text = null, cls = 'icon-btn' } = {}) {
  return h('button', {
    type: 'button', class: cls, 'aria-haspopup': 'menu', 'aria-label': label, title: label,
    onclick: event => openMenu(event.currentTarget, typeof items === 'function' ? items() : items),
  }, text ?? icon('more'));
}

document.addEventListener('mousedown', event => {
  if (openMenuEl && !openMenuEl.contains(event.target) && !openMenuEl.subEl?.()?.contains(event.target) && !openMenuEl.anchor.contains(event.target)) closeMenu();
}, true);
window.addEventListener('resize', () => closeMenu());
window.addEventListener('scroll', () => closeMenu(), { passive: true });

const searchHref = params => {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) qs.set(key, value);
  return `/search?${qs}`;
};

async function searchPage() {
  const params = new URLSearchParams(location.search);
  const q = params.get('q') || '';
  const src = params.get('src') === 'arena' ? 'arena' : 'cairn';
  const kind = params.get('kind') || '';
  const sort = params.get('sort') || 'relevance';
  const view = params.get('view') === 'table' ? 'table' : 'grid';
  if (document.activeElement !== els.search) els.search.value = q;
  const here = { q, src, kind, sort: sort === 'relevance' ? '' : sort, view: view === 'grid' ? '' : view };
  const link = (changes, label, on) => h('a', { href: searchHref({ ...here, ...changes }), class: on ? 'on' : '' }, label);
  const opt = (changes, label, on) => h('a', { href: searchHref({ ...here, ...changes }), class: 'opt' + (on ? ' on' : '') }, label);
  const column = (label, ...body) => h('section', { class: 'col' }, h('h2', null, label), ...body);

  if (src === 'arena') return arenaPage(q ? `/arena/search/${enc(q)}` : '/arena/search');

  const query = `/api/search?q=${enc(q)}${kind ? `&kind=${enc(kind)}` : ''}${sort !== 'relevance' ? `&sort=${enc(sort)}` : ''}`;
  const load = (offset, limit) => api('GET', `${query}&offset=${offset}&limit=${limit}`);
  const first = await load(0, PAGE_SIZE);
  const shell = { items: new Map(), sortable: false, channel: null };
  const grid = createGrid({ load, first, mode: view, lead: first.channels.map(channel => (view === 'grid' ? makeTile : makeRow)(channel, shell)) });
  const f = first.filters || {};
  const chips = [
    f.channel ? (f.channel_missing ? `no channel “${f.channel}”` : `in ${f.channel_title || f.channel}`) : '',
    f.kind && !kind ? `only ${f.kind === 'attachment' ? 'files' : `${f.kind}s`}` : '',
  ].filter(Boolean);
  // Are.na's search header: Where · Types · Order · View, as option columns
  const strip = h('div', { class: 'channel-info fit' },
    column('Where', h('div', { class: 'opts' }, opt({ src: '' }, 'Your library', true), opt({ src: 'arena', kind: '', sort: '', view: '' }, 'Are.na', false)),
      chips.length ? h('div', { class: 'chips' }, chips.map(c => h('span', { class: 'filter-chip' }, c))) : null),
    column('Types', h('div', { class: 'opts' }, [['', 'All'], ['image', 'Images'], ['text', 'Text'], ['link', 'Links'], ['media', 'Media'], ['attachment', 'Files']]
      .map(([id, label]) => opt({ kind: id }, label, kind === id)))),
    column('Order', h('div', { class: 'opts' }, [['', 'Relevance', 'relevance'], ['newest', 'Newest first'], ['oldest', 'Oldest first']]
      .map(([id, label, key]) => opt({ sort: id }, label, sort === (key || id))))),
    column('View', h('div', { class: 'opts' }, opt({ view: '' }, 'Grid', view === 'grid'), opt({ view: 'table' }, 'Table', view === 'table'))));
  const count = first.channels.length + first.total;
  const crumbs = [{ label: q ? `${count.toLocaleString()} result${count === 1 ? '' : 's'} for “${q}”` : 'Search' }];
  const nothing = !first.channels.length && !first.total;
  return {
    crumbs, grid, destroy: grid.destroy, actions: nothing ? [] : [selectButton()],
    el: h('div', null, strip,
      nothing
        ? h('div', { class: 'notice' },
          h('h1', null, q ? `Nothing in your library matches “${q}”.` : 'Type to search your library.'),
          q ? h('a', { class: 'btn', href: searchHref({ q, src: 'arena' }) }, `Search Are.na for “${q}”`) : null,
          h('p', { class: 'dim syntax' }, 'Try ', h('code', null, '"exact phrase"'), ' ', h('code', null, 'moss OR lichen'), ' ', h('code', null, '-word'), ' ',
            h('code', null, 'kind:image'), ' ', h('code', null, 'in:channel-name')))
        : grid.el),
  };
}

/* Are.na itself, framed under cairn's top bar: the real signed-in Feed, Explore, search and
   channels, drawn by Are.na in your browser. cairn stores none of it; saving is up to you.
   Are.na's own top bar (fixed, 55px) is trimmed off so the two bars don't stack. */
// Whose library this is: the feed reads “<name> connected …”.
const OWNER_NAME = document.documentElement.dataset.owner || 'Avinash Krishna'; // the Pages build sets "You"
const ARENA = 'https://www.are.na';
/* Explore keeps one frame alive outside the page, so it boots once (in the background, shortly
   after cairn opens) and switching back to it is instant. Searches get a fresh frame each time. */
let exploreFrame = null;
function keepExplore() {
  if (exploreFrame) return exploreFrame;
  const frame = h('iframe', { class: 'arena-frame under', src: ARENA + '/explore', title: 'Are.na Explore', allow: 'autoplay; fullscreen; clipboard-write' });
  exploreFrame = h('div', { class: 'arena-wrap kept', hidden: true }, frame);
  document.body.append(exploreFrame);
  return exploreFrame;
}
const idle = window.requestIdleCallback || (fn => setTimeout(fn, 1500));
idle(() => setTimeout(keepExplore, 1200));

function arenaPage(path, { under = false } = {}) {
  if (under) {
    const wrap = keepExplore();
    const place = () => {
      const top = Math.round(els.head.getBoundingClientRect().bottom);
      wrap.style.top = `${top}px`;
      wrap.style.setProperty('--under', `${top}px`);
    };
    return {
      el: h('div', { class: 'arena-spacer' }), nav: 'explore',
      mounted: () => { document.body.classList.add('framed-under'); place(); wrap.hidden = false; addEventListener('resize', place); },
      destroy: () => { document.body.classList.remove('framed-under'); wrap.hidden = true; removeEventListener('resize', place); },
    };
  }
  const frame = h('iframe', { class: 'arena-frame', src: ARENA + (path.replace(/^\/arena/, '') || '/explore'), title: 'Are.na', allow: 'autoplay; fullscreen; clipboard-write' });
  const wrap = h('div', { class: 'arena-wrap' }, frame);
  const place = () => { wrap.style.top = `${Math.round(els.bar.getBoundingClientRect().bottom)}px`; };
  return {
    el: wrap,
    mounted: () => { document.body.classList.add('framed'); place(); addEventListener('resize', place); },
    destroy: () => { document.body.classList.remove('framed'); removeEventListener('resize', place); },
  };
}

/* Feed: your own recent activity, grouped the way a feed reads ("You connected 21 images to sariverse"). */
async function feedPage() {
  const first = await api('GET', '/api/feed?limit=8');
  const list = h('div', { class: 'feed' });
  let shown = 0;
  const thing = item => item.type === 'channel'
    ? h('a', { class: `feed-item feed-channel hue-${item.hue}`, href: `/c/${enc(item.slug)}` },
      h('div', { class: 'feed-face' }, h('span', { class: 'feed-ch-title' }, item.title), h('span', { class: 'feed-ch-meta' }, plural(item.count || 0, 'block'))))
    // Are.na's feed card: the link, plus a hover layer with ⋯ (Connect, Edit) and a Connect bar
    : h('div', { class: 'feed-card' },
      h('a', { class: 'feed-item', href: `/b/${item.id}` },
        h('div', { class: 'feed-face' }, item.thumb_url
          ? h('img', { loading: 'lazy', decoding: 'async', sizes: item.srcset ? '315px' : null, srcset: item.srcset || null, src: item.thumb_url, alt: '' })
          : item.kind === 'text' ? h('div', { class: 'feed-text', html: item.html || '' })
            : h('span', { class: 'feed-ch-meta' }, item.title || kindLabel(item))),
        h('div', { class: 'feed-cap' }, blockTitle(item) || '')),
      menuButton('More options', () => [
        { icon: 'arrow', label: 'Connect', run: () => connectDialog({ block: item }) },
        { icon: 'edit', label: 'Edit', key: 'E', run: () => { state.editNext = item.id; navigate(`/b/${item.id}`); } },
      ], { cls: 'icon-btn feed-more-btn' }),
      h('button', { class: 'tile-connect feed-connect', type: 'button', onclick: () => connectDialog({ block: item }) }, 'Connect', icon('arrow')));
  const story = st => h('section', { class: 'story' },
    h('h2', { class: 'story-line' },
      h('strong', null, OWNER_NAME), ` connected ${st.count} ${st.noun} to `,
      h('a', { class: `story-ch hue-${st.channel.hue}`, href: `/c/${enc(st.channel.slug)}` }, st.channel.title)),
    h('div', { class: 'story-when' }, ago(st.at)),
    h('div', { class: 'feed-grid' }, st.items.map(thing)),
    st.count > st.items.length ? h('a', { class: 'story-more', href: `/c/${enc(st.channel.slug)}` }, `and ${st.count - st.items.length} more in ${st.channel.title}`) : null);
  const more = h('button', { class: 'btn soft feed-more', type: 'button', onclick: async () => {
    more.disabled = true;
    const next = await api('GET', `/api/feed?offset=${shown}&limit=8`);
    add(next);
  } }, 'More');
  const add = data => {
    list.append(...data.stories.map(story));
    shown += data.stories.length;
    more.disabled = false;
    more.hidden = shown >= data.total;
  };
  add(first);
  return {
    nav: 'feed',
    el: first.total ? h('div', null, list, h('div', { class: 'feed-foot' }, more))
      : h('div', { class: 'notice' }, h('h1', null, 'Nothing here yet. Add something to a channel and it shows up in your feed.'), h('a', { class: 'btn', href: '/profile' }, 'Your channels')),
  };
}

/* Are.na's public search, shown like an embedded web search: text and links only, no images.
   Saving a result keeps the original source in cairn, with a link back to where it was found. */
function arenaResults(q) {
  const wrap = h('div', { class: 'found-wrap' });
  if (!q) {
    wrap.append(h('div', { class: 'notice' }, h('h1', null, 'Type something to search Are.na.')));
    return wrap;
  }
  const list = h('div', { class: 'found-list' });
  const more = h('button', { type: 'button', class: 'btn', hidden: true }, 'More results');
  const note = h('p', { class: 'found-note' }, 'Results from Are.na’s public search. Your search words are sent to Are.na; nothing is kept in cairn unless you save it. Images aren’t shown: open a result to see it there.');
  wrap.append(note, list, h('div', { class: 'found-more' }, more));
  let page = 0;
  let pages = 1;

  const save = result => saveFoundDialog(result);
  const blockCard = b => h('article', { class: 'found' },
    h('div', { class: 'found-kind' }, [b.kind === 'attachment' ? 'File' : b.kind[0].toUpperCase() + b.kind.slice(1), b.by ? `saved by ${b.by}` : '', b.created_at ? ago(b.created_at) : ''].filter(Boolean).join(' · ')),
    h('a', { class: 'found-title', href: b.arena_url, target: '_blank', rel: 'noopener noreferrer' }, b.title || (b.text ? b.text.slice(0, 90) : '') || b.host || 'Untitled'),
    b.text && b.text !== b.title ? h('p', { class: 'found-text' }, b.text) : null,
    h('div', { class: 'found-foot' },
      b.source_url ? h('a', { href: b.source_url, target: '_blank', rel: 'noopener noreferrer', class: 'found-source' }, `${b.host} ↗`) : null,
      h('a', { href: b.arena_url, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Are.na ↗'),
      h('button', { type: 'button', class: 'btn soft small', onclick: () => save(b) }, 'Save to cairn…')));
  const channelCard = c => h('article', { class: 'found found-channel' },
    h('div', { class: 'found-kind' }, ['Channel', plural(c.length, 'block'), c.by ? `by ${c.by}` : ''].filter(Boolean).join(' · ')),
    h('a', { class: 'found-title', href: c.arena_url, target: '_blank', rel: 'noopener noreferrer' }, c.title),
    h('div', { class: 'found-foot' }, h('a', { href: c.arena_url, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Are.na ↗')));

  const next = async () => {
    if (page >= pages) return;
    more.disabled = true;
    more.textContent = 'Searching Are.na…';
    try {
      const result = await api('GET', `/api/discover?q=${enc(q)}&page=${page + 1}`);
      page = result.page;
      pages = result.pages;
      if (page === 1 && !result.blocks.length && !result.channels.length) list.append(h('p', { class: 'dim' }, `Are.na has nothing for “${q}”.`));
      if (result.channels.length) list.append(h('div', { class: 'found-group' }, result.channels.map(channelCard)));
      list.append(...result.blocks.map(blockCard));
    } catch (err) {
      list.append(h('p', { class: 'dim' }, `Couldn’t search Are.na: ${err.message}`));
      pages = 0;
    }
    more.disabled = false;
    more.textContent = 'More results';
    more.hidden = page >= pages;
  };
  more.addEventListener('click', next);
  next();
  return wrap;
}

async function saveFoundDialog(found) {
  let channels;
  try { channels = await api('GET', '/api/channels?sort=updated'); } catch (err) { return toast(err.message, { error: true }); }
  const credit = `Found on Are.na: ${found.arena_url}`;
  const body = found.source_url
    ? { url: found.source_url, title: found.title, description: credit }
    : { url: found.arena_url, title: found.title || (found.text || '').slice(0, 120) || 'From Are.na', description: found.text || '', fetch: false };
  const go = async channel => {
    closeModal();
    const working = toast(`Saving to ${channel.title}…`, { sticky: true });
    try {
      const block = await api('POST', '/api/blocks', { ...body, channel: channel.slug });
      working.close();
      toast(`Saved to ${channel.title}`);
      return block;
    } catch (err) { working.close(); toast(`Couldn’t save: ${err.message}`, { error: true }); }
  };
  const picker = channelPicker({
    channels, stateOf: () => '', onPick: go,
    onCreate: async name => { try { go(await api('POST', '/api/channels', { title: name })); } catch (err) { toast(err.message, { error: true }); } },
  });
  openModal(h('div', { class: 'picker' },
    h('div', { class: 'connect-what' }, h('span', { class: 'what-thumb what-empty' }, found.kind === 'text' ? '¶' : '↗'),
      h('span', { class: 'what-title' }, found.title || found.host || 'Are.na result')),
    h('p', { class: 'dim small-note' }, found.source_url ? `Saves the original from ${found.host}, with a link back to Are.na.` : 'Saves a link to it on Are.na (it has no outside source).'),
    picker.el),
  { narrow: true, label: 'Save to cairn' });
  picker.focus();
}

/* ---- the search palette under the search field ------------------------------ */

const palette = { el: null, rows: [], sel: 0, token: 0, timer: null };

function closePalette() {
  if (palette.modal) {
    palette.modal.remove();
    Object.assign(palette, { modal: null, input: null, scope: null, el: null, sel: 0 });
    palette.restore?.focus?.();
    return;
  }
  palette.el?.remove();
  palette.el = null;
  $('search-form').classList.remove('open', 'has-text');
  els.search.placeholder = 'Search cairn';
}

function openPalette() {
  if (palette.modal) return drawPalette();
  if (!palette.el) {
    palette.el = h('div', { id: 'palette', role: 'listbox', 'aria-label': 'Search suggestions' });
    $('search-form').append(palette.el);
    if (!$('search-form').querySelector('.pal-clear')) {
      $('search-form').append(h('button', {
        type: 'button', class: 'pal-clear', 'aria-label': 'Clear search', title: 'Clear search',
        onmousedown: event => event.preventDefault(),
        onclick: () => { els.search.value = ''; $('search-form').classList.remove('has-text'); palette.sel = 0; drawPalette(); els.search.focus(); },
      }, icon('close')));
    }
    $('search-form').classList.add('open');
    $('search-form').classList.toggle('has-text', !!els.search.value);
    els.search.placeholder = 'Search cairn or jump to…';
  }
  drawPalette();
}

// Are.na's command menu: what you can do, where you can go; typing turns it into results.
function paletteCommands() {
  const here = state.page?.channel;
  const rows = [];
  const scope = palette.scope;
  if (scope) rows.push({ icon: 'search', label: `Search in ${scope.label}`, href: scope.slug ? searchHref({ q: `in:${scope.slug} ` }) : '/search' });
  else if (here) rows.push({ head: here.title, icon: 'search', label: `Search within ${here.title}`, keep: true,
    run: () => { els.search.value = `in:${here.slug} `; drawPalette(); } },
    { head: here.title, icon: 'arrow', label: `Connect ${here.title} to…`, run: () => connectDialog({ channel: here }) });
  rows.push(
    { head: 'Commands', icon: 'plus', label: 'New channel', run: () => channelDialog() },
    { head: 'Commands', icon: 'help', label: 'Keyboard shortcuts', run: () => shortcutsDialog() },
    { head: 'Commands', icon: 'filter', label: 'Advanced search', href: '/search' },
    { head: 'Commands', icon: 'theme', label: 'Switch theme', run: () => $('theme-toggle').click() },
    { head: 'Pages', icon: 'user', label: 'My profile', href: '/profile' },
    { head: 'Pages', icon: 'feed', label: 'Feed', href: '/' },
    { head: 'Pages', icon: 'explore', label: 'Explore', href: '/explore' },
    { head: 'Pages', icon: 'grid', label: 'All blocks', href: '/profile/blocks' },
    { head: 'Pages', icon: 'shuffle', label: 'Random', href: '/random' });
  return rows;
}

async function drawPalette() {
  const scope = palette.scope;
  const typed = (palette.input || els.search).value.trim();
  const q = scope?.slug && typed ? `in:${scope.slug} ${typed}` : typed;
  const token = ++palette.token;
  const here = state.page?.channel;
  if (!typed) return renderPalette(paletteCommands());
  const lead = [scope
    ? { icon: 'search', label: `Search for “${typed}” in ${scope.label}`, href: searchHref({ q }) }
    : { icon: 'search', label: `Search for “${q}”`, href: searchHref({ q }) }];
  renderPalette([...lead, { pending: true }]);
  let found = { items: [], channels: [] };
  try { found = await api('GET', `/api/search?q=${enc(q)}&limit=5`); } catch { /* show the actions anyway */ }
  if (token !== palette.token || !palette.el) return;
  const plain = !/(^|\s)(#|in:|kind:|type:|-|")/.test(q);
  const chanRow = (c, head) => ({ head, chip: c.hue, label: c.title, owner: OWNER_NAME, href: `/c/${enc(c.slug)}` });
  const chans = found.channels.slice(0, 5).map((c, i) => chanRow(c, i === 0 ? 'Top result' : 'Channels'));
  const blocks = found.items.slice(0, 5).map(b => ({ head: 'Blocks', icon: 'block', thumb: b.thumb_url, label: blockTitle(b) || kindLabel(b), href: `/b/${b.id}` }));
  const actions = [];
  if (plain) {
    actions.push({ icon: 'plus', label: `Create new private channel “${q}”`, run: async () => {
      try { const made = await api('POST', '/api/channels', { title: q }); state.dirty = true; navigate(`/c/${enc(made.slug)}`); } catch (err) { toast(err.message, { error: true }); }
    } });
    if (here && state.page?.addText) actions.push({ icon: 'plus', label: `Add “${q.length > 40 ? q.slice(0, 40) + '…' : q}” to `, hereName: here.title, hue: here.hue, run: () => state.page.addText(q) });
  }
  const elsewhere = { head: 'Elsewhere', icon: 'explore', label: `Search Are.na for “${q}”`, href: searchHref({ q, src: 'arena' }) };
  renderPalette([...lead, ...actions, ...chans, ...blocks, elsewhere]);
}

function renderPalette(rows) {
  if (!palette.el) return;
  palette.rows = rows.filter(r => !r.pending);
  palette.sel = Math.min(palette.sel, Math.max(palette.rows.length - 1, 0));
  let lastHead = null;
  let index = 0;
  const list = [];
  for (const row of rows) {
    if (row.pending) { list.push(h('div', { class: 'pal-wait' }, 'Searching…')); continue; }
    if (row.head && row.head !== lastHead) list.push(h('div', { class: 'pal-head' }, row.head));
    lastHead = row.head;
    const i = index++;
    list.push(h('button', {
      type: 'button', role: 'option', class: 'pal-row' + (i === palette.sel ? ' sel' : ''),
      onmousedown: event => event.preventDefault(), onclick: event => runPalette(i, event.metaKey || event.ctrlKey),
      onmousemove: () => { if (palette.sel !== i) { palette.sel = i; renderPalette(rows); } },
    },
      row.thumb ? h('img', { class: 'pal-icon pal-thumb', src: row.thumb, alt: '' })
        : row.chip != null ? h('span', { class: `pal-icon pal-chip hue-${row.chip}` })
        : h('span', { class: 'pal-icon' }, icon(row.icon || 'search')),
      h('span', { class: 'pal-label' },
        row.chip != null ? [h('span', { class: `pal-ch hue-${row.chip}` }, row.label), h('span', { class: 'pal-owner' }, ` / ${row.owner}`)]
          : row.hereName ? [row.label, h('span', { class: `pal-ch hue-${row.hue}` }, row.hereName)] : row.label)));
  }
  const key = name => h('span', { class: 'pal-key' }, icon(name));
  const foot = h('div', { class: 'pal-foot' },
    h('span', { class: 'pal-hint' }, key('enter'), 'Open'),
    h('span', { class: 'pal-hint' }, h('span', { class: 'pal-key' }, '⌘', icon('enter')), 'New tab'));
  palette.el.replaceChildren(h('div', { class: 'pal-list' }, ...list), foot);
  palette.el.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

/* Are.na's Keyboard shortcuts: search, All / Active tabs, sections of rows with keycaps;
   a navy dot marks what works on the page you are on. */
function shortcutsDialog() {
  const page = state.page || {};
  const on = {
    always: true,
    viewer: !!state.viewer,
    channel: !!page.channel && !state.viewer,
    grid: !!page.grid && !state.viewer,
    adding: !!page.focusAdd && !state.viewer,
    profile: here().startsWith('/profile') && !state.viewer,
    selecting: selection.active,
  };
  const S = (title, rows, sub = null) => ({ title, sub, rows });
  const sections = [
    S('General', [['Open command menu', ['⌘K'], 'always'], ['Show keyboard shortcuts', ['⌘/'], 'always'], ['New channel', ['N'], 'always'], ['Close', ['Esc'], 'always']]),
    S('Search', [['Search cairn', ['/', 'F'], 'always']]),
    S('Navigation', [['Next block', ['→'], 'viewer'], ['Previous block', ['←'], 'viewer']], 'Block'),
    S('Channels', [['Exit select mode', ['Esc'], 'selecting'], ['Open channel settings', ['⌘E'], 'channel'], ['Save channel', ['⌘S'], null],
      ['Search this channel', ['F'], 'channel'], ['Select blocks', ['S'], 'grid'], ['Select all', ['⌘A'], 'selecting']]),
    S('Blocks', [['Connect block', ['C'], 'viewer'], ['Download block', ['D'], 'viewer'], ['Edit block metadata', ['E'], 'viewer'],
      ['Play or pause', ['Space'], 'viewer'], ['Reader view for a link', ['R'], 'viewer'], ['Save block', ['⌘⏎'], null]]),
    S('Blocks', [['Add block', ['⌘⏎'], 'adding'], ['Line break', ['⇧⏎'], 'adding'], ['Cancel adding block', ['Esc'], 'adding']], 'Grid'),
    S('Profiles', [['Search this profile', ['F'], 'profile']]),
  ];
  const filter = h('input', { type: 'search', class: 'keys-search', placeholder: 'Search shortcuts', 'aria-label': 'Search shortcuts', autocomplete: 'off', spellcheck: false });
  const field = h('div', { class: 'picker-field keys-field' }, filter, icon('search'));
  let tab = 'all';
  const tabButton = (id, ...label) => h('button', { type: 'button', role: 'tab', class: 'keys-tab', dataset: { tab: id }, onclick: () => { tab = id; draw(); } }, ...label);
  const tabs = h('div', { class: 'keys-tabs', role: 'tablist' }, tabButton('all', 'All'), tabButton('active', h('span', { class: 'keys-dot' }), 'Active'));
  const list = h('div', { class: 'keys-list' });
  function draw() {
    const q = filter.value.trim().toLowerCase();
    tabs.querySelectorAll('.keys-tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    const blocks = [];
    let lastTitle = null;
    for (const section of sections) {
      const rows = section.rows.filter(([label, , when]) => (tab === 'all' || on[when]) && (!q || label.toLowerCase().includes(q)));
      if (!rows.length) continue;
      const parts = [];
      if (section.title !== lastTitle) parts.push(h('div', { class: 'keys-title' }, section.title));
      lastTitle = section.title;
      if (section.sub) parts.push(h('div', { class: 'keys-sub' }, section.sub));
      parts.push(h('dl', { class: 'keys-rows' }, rows.map(([label, keys, when]) => h('div', { class: 'keys-row' },
        h('dt', null, label),
        h('dd', null, tab === 'all' && on[when] ? h('span', { class: 'keys-dot', title: 'Works on this page' }) : null,
          keys.map(k => h('kbd', { class: 'keycap' }, k)))))));
      blocks.push(h('section', { class: 'keys-section' }, parts));
    }
    list.replaceChildren(...(blocks.length ? blocks : [h('p', { class: 'keys-none' }, 'No shortcuts match.')]));
  }
  filter.addEventListener('input', draw);
  draw();
  openModal(h('div', { class: 'keys-body' }, h('div', { class: 'modal-head keys-head' }, 'Keyboard shortcuts'), field, tabs, list),
    { narrow: true, cls: 'keys-card', label: 'Keyboard shortcuts' });
  filter.focus();
}

function runPalette(i, newTab = false) {
  const row = palette.rows[i];
  if (!row) return;
  if (row.keep) return row.run();
  if (newTab && row.href) return window.open(withBase(row.href), '_blank', 'noopener');
  if (palette.modal) palette.restore = null;
  closePalette();
  els.search.blur();
  if (row.href) navigate(row.href); else row.run();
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
  els.head.inert = viewing || modal;
  els.page.inert = viewing || modal;
  els.overlay.inert = modal;
}

function openModal(content, { onClose, narrow = false, label = '', cls = '' } = {}) {
  closeModal();
  const card = h('div', { class: 'modal-card' + (narrow ? ' narrow' : '') + (cls ? ` ${cls}` : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': label || null },
    h('button', { class: 'modal-x', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close', onclick: () => closeModal() }, icon('close')),
    content);
  state.modal = { onClose, restore: document.activeElement };
  els.modal.replaceChildren(card);
  els.modal.hidden = false;
  syncLayers();
  card.querySelector('input, textarea, button:not(.modal-x)')?.focus();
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

function channelDialog(existing = null, { onDelete = null } = {}) {
  const title = h('input', { type: 'text', class: 'big-input', placeholder: 'Type channel name', value: existing?.title || '', maxlength: '200', required: true, id: 'ch-title' });
  const description = h('textarea', { class: 'soft-input ch-desc', placeholder: 'Describe your channel here', id: 'ch-desc' }, existing?.description || '');
  // Are.na asks for an author and a privacy level; in cairn both have one honest answer.
  const chevron = (up = false) => { const s = icon('right'); s.classList.add(up ? 'chev-up' : 'chev'); return s; };
  const author = h('div', { class: 'fake-select', id: 'ch-author' },
    h('span', { class: 'avatar' }, OWNER_NAME[0]), h('span', { class: 'fs-text' }, OWNER_NAME), chevron());
  const privacy = h('div', { class: 'fake-select' + (existing ? ` hue-${existing.hue} fs-private` : ''), id: 'ch-privacy' }, h('span', { class: 'fs-text' }, 'Private only you can view / add'), chevron());
  // Are.na's settings end in folding sections; cairn keeps the two that mean something locally.
  const section = (label, body) => {
    const panel = h('div', { class: 'fold-body', hidden: true }, body);
    const button = h('button', { type: 'button', class: 'fold-head', 'aria-expanded': 'false', onclick: () => {
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
      button.querySelector('svg').setAttribute('class', panel.hidden ? 'chev-up' : 'chev');
    } }, h('span', null, label), chevron(true));
    return h('div', { class: 'fold' }, button, panel);
  };
  const folds = existing ? h('div', { class: 'folds' },
    section('Collaborators', h('p', { class: 'fold-note' }, 'cairn is a one-person library: only you can see and add to this channel.')),
    onDelete ? section('Delete channel', h('button', { type: 'button', class: 'btn soft wide fold-danger', onclick: () => { closeModal(); onDelete(); } }, 'Delete')) : null) : null;
  const submit = async event => {
    event?.preventDefault();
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
  const form = h('form', { class: 'form' + (existing ? ' settings-form' : ''), onsubmit: submit },
    h('div', { class: 'modal-head' }, existing ? 'Channel settings' : 'New channel'),
    h('label', { class: 'field-label', for: 'ch-title' }, 'Title'), title,
    existing ? null : [h('label', { class: 'field-label' }, 'Author'), author],
    h('label', { class: 'field-label' }, 'Privacy'), privacy,
    h('label', { class: 'field-label', for: 'ch-desc' }, 'Description'), description,
    folds,
    existing
      ? h('button', { class: 'btn primary wide btn-keyed', type: 'submit' }, h('span', null, 'Save'), h('kbd', null, '⌘S'))
      : h('button', { class: 'btn primary wide', type: 'submit' }, 'Create channel'));
  form.addEventListener('keydown', event => {
    if (existing && event.key === 's' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); form.requestSubmit(); }
  });
  openModal(form, { narrow: true, label: existing ? 'Channel settings' : 'New channel' });
}

/* Are.na's Manage collaborators dialog; cairn is one person's library, so it says so. */
function collaboratorsDialog() {
  openModal(h('div', { class: 'form' },
    h('div', { class: 'modal-head' }, 'Manage collaborators'),
    h('label', { class: 'field-label' }, 'Collaborators'),
    h('p', { class: 'collab-note' }, h('span', { class: 'avatar-dot' }, OWNER_NAME[0]), h('b', null, OWNER_NAME), h('span', null, 'Owner')),
    h('p', { class: 'fold-note collab-why' }, 'cairn is a local library for one person, so there is no one to invite. Anything you make here stays on this computer.')),
  { narrow: true, cls: 'connect-card collab-card', label: 'Manage collaborators' });
}

/* A filterable list of channels, driven by keyboard or mouse. */
function channelPicker({ channels, onPick, onCreate, stateOf, heading = 'Recent channels' }) {
  const filter = h('input', { type: 'text', class: 'soft-input', placeholder: 'Type to search or create…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Find or create a channel' });
  const head = h('div', { class: 'picker-head' }, heading);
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
        h('span', { class: 'pick-state' }, stateOf(row.channel) || OWNER_NAME)))
      : [h('div', { class: 'pick-empty' }, 'No channels yet. Type a name to create one.')]));
    head.textContent = q ? 'Matching channels' : heading;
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
  const field = h('div', { class: 'picker-field' }, filter, icon('search'));
  return { el: h('div', { class: 'picker' }, field, head, list), focus: () => filter.focus(), draw, channels };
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

  const label = block ? (blockTitle(block) || kindLabel(block)) : channel.title;
  const mini = block
    ? (block.thumb_url ? h('img', { class: 'what-thumb', src: block.thumb_url, alt: '' })
      : h('span', { class: 'what-thumb what-empty' }, block.kind === 'text' ? '¶' : (extOf(block) || kindLabel(block)).slice(0, 4)))
    : h('span', { class: `what-thumb what-channel hue-${channel.hue}` },
      h('span', { class: 'what-mini' }, h('span', null, channel.title), h('span', null, plural(channel.count, 'block'))));
  openModal(h('div', { class: 'picker' },
    h('div', { class: 'connect-what' }, mini, h('span', { class: 'what-title' }, label)),
    picker.el),
  {
    narrow: true, cls: 'connect-card', label: `Connect ${label}`,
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
  if (here() !== `/b/${id}`) return; // moved on while loading
  const editing = state.editNext === id;
  state.editNext = null;
  drawViewer(block, { editing });
  if (block.kind === 'media' && block.file_url && block.meta.duration === undefined) {
    api('POST', `/api/blocks/${id}/media`).then(full => {
      if (state.viewer?.block.id === id && !state.viewer.editing) { state.viewer.block = full; state.page?.grid?.update(full); }
    }).catch(() => {});
  }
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
  const shown = BLOCK_PATH.exec(here());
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
  if (target == null || here() !== `/b/${current}`) return;
  history.replaceState(history.state, '', withBase(`/b/${target}`));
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
      return linkStage(block);
    case 'media':
      if (block.meta.embed_src) {
        const short = block.meta.site === 'SoundCloud' || block.meta.site === 'Spotify';
        return h('div', { class: 'bv-embed' + (short ? ' short' : '') }, h('iframe', {
          src: block.meta.embed_src, title: blockTitle(block) || 'Embedded media', allowfullscreen: true,
          allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media',
          referrerpolicy: 'strict-origin-when-cross-origin',
        }));
      }
      if (isAudio(block)) return audioStage(block);
      return videoStage(block);
    default:
      if (block.mime === 'application/pdf') return h('iframe', { class: 'bv-pdf', src: block.file_url, title: block.filename || 'PDF' });
      return h('div', { class: 'bv-file' },
        block.thumb_url ? h('img', { src: block.thumb_url, alt: '' }) : h('div', { class: 'bv-file-ext' }, extOf(block) || 'FILE'),
        h('div', { class: 'bv-file-name' }, block.filename || 'File'),
        h('a', { class: 'btn', href: block.file_url, download: block.filename || '' }, `Download · ${bytes(block.size)}`));
  }
}

function videoStage(block) {
  const copy = block.display_url && block.display_url.endsWith('.mp4') ? block.display_url : '';
  if (block.meta.converting && !copy) {
    setTimeout(() => { if (state.viewer?.block.id === block.id && !state.viewer.editing) refreshViewer(); }, 3000);
    return h('div', { class: 'media-note' }, h('div', { class: 'spinner' }),
      h('p', null, 'Making a copy this browser can play…'), h('p', { class: 'dim' }, 'Large videos can take a few minutes. You can leave and come back.'));
  }
  const video = h('video', { src: copy || block.file_url, controls: true, playsinline: true, poster: block.thumb_url || null, preload: 'metadata' });
  video.addEventListener('error', () => {
    video.replaceWith(h('div', { class: 'media-note' },
      h('p', null, 'This browser can’t play this video’s format.'),
      block.meta.convert_failed ? h('p', { class: 'dim' }, 'Converting it didn’t work either.') : null,
      h('a', { class: 'btn', href: block.file_url, download: block.filename || '' }, `Download · ${bytes(block.size)}`)));
  });
  player.pause();
  return video;
}

function audioStage(block) {
  const on = player.block?.id === block.id;
  const button = h('button', { type: 'button', class: 'big-play', 'aria-label': on && player.playing() ? 'Pause' : 'Play' }, on && player.playing() ? '❚❚' : '▶');
  button.addEventListener('click', () => { if (player.block?.id === block.id) player.toggle(); else player.play(block); });
  return h('div', { class: 'audio-stage' },
    block.thumb_url ? h('img', { src: block.thumb_url, alt: '' }) : h('div', { class: 'audio-art' }, '♪'),
    h('div', { class: 'audio-title' }, blockTitle(block) || 'Audio'),
    block.meta.duration ? h('div', { class: 'dim' }, clock(block.meta.duration)) : null,
    button,
    h('p', { class: 'dim small-note' }, 'Keeps playing in the bar below while you browse.'));
}

/* ---- the mini player: audio that keeps going while you move around ------------- */

const player = (() => {
  const audio = new Audio();
  audio.preload = 'metadata';
  let bar = null;
  const api_ = {
    block: null,
    playing: () => !audio.paused,
    play(block) {
      api_.block = block;
      audio.src = block.file_url;
      audio.play().catch(() => {});
      draw();
    },
    toggle() { if (!api_.block) return; if (audio.paused) audio.play().catch(() => {}); else audio.pause(); },
    pause() { if (!audio.paused) audio.pause(); },
    stop() { audio.pause(); audio.removeAttribute('src'); audio.load(); api_.block = null; draw(); },
  };
  const seek = h('input', { type: 'range', min: '0', max: '1000', value: '0', 'aria-label': 'Position' });
  const time = h('span', { class: 'pl-time' });
  const toggle = h('button', { type: 'button', class: 'pl-btn', onclick: () => api_.toggle() });
  let dragging = false;
  seek.addEventListener('input', () => { dragging = true; time.textContent = `${clock(audio.duration * seek.value / 1000)} / ${clock(audio.duration)}`; });
  seek.addEventListener('change', () => { if (audio.duration) audio.currentTime = audio.duration * seek.value / 1000; dragging = false; });
  const tick = () => {
    if (!bar) return;
    toggle.textContent = audio.paused ? '▶' : '❚❚';
    toggle.setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    if (!dragging && audio.duration) seek.value = String(Math.round(1000 * audio.currentTime / audio.duration));
    if (!dragging) time.textContent = `${clock(audio.currentTime)} / ${clock(audio.duration || api_.block?.meta.duration)}`;
    const big = document.querySelector('.big-play');
    if (big && state.viewer?.block.id === api_.block?.id) big.textContent = audio.paused ? '▶' : '❚❚';
  };
  ['play', 'pause', 'timeupdate', 'loadedmetadata', 'ended'].forEach(e => audio.addEventListener(e, tick));
  audio.addEventListener('error', () => { if (api_.block) toast('Couldn’t play that audio', { error: true }); });
  function draw() {
    if (!api_.block) { bar?.remove(); bar = null; document.body.classList.remove('has-player'); return; }
    const b = api_.block;
    if (!bar) { bar = h('div', { id: 'player', role: 'region', 'aria-label': 'Now playing' }); document.body.append(bar); }
    document.body.classList.add('has-player');
    bar.replaceChildren(toggle,
      h('a', { class: 'pl-title', href: `/b/${b.id}`, title: blockTitle(b) }, blockTitle(b) || 'Audio'),
      seek, time,
      h('button', { type: 'button', class: 'pl-btn pl-x', 'aria-label': 'Stop and close', title: 'Stop', onclick: () => api_.stop() }, '✕'));
    tick();
  }
  return api_;
})();

/* Links show either a preview (the page's picture and summary) or Reader: the article's own text. */
const linkMode = () => (localStorage.getItem('cairn-link-view') === 'reader' ? 'reader' : 'preview');

function setLinkMode(mode) {
  localStorage.setItem('cairn-link-view', mode);
  if (state.viewer && !state.viewer.editing) drawViewer(state.viewer.block);
}

/* Are.na: I swaps the link's screenshot for the live page (sandboxed), and back. */
let liveLink = false;
function toggleLivePreview() {
  liveLink = !liveLink;
  if (state.viewer && !state.viewer.editing) drawViewer(state.viewer.block);
}

function linkStage(block) {
  // Are.na's URL bar: a globe button with the URL menu, the address, an open-in-new-tab mark
  const bar = h('div', { class: 'urlbar' },
    menuButton('URL options', () => [
      { icon: 'external', label: 'Open in new tab', href: block.source_url, external: true },
      { icon: 'copy', label: 'Copy URL', run: async () => {
        try { await navigator.clipboard.writeText(block.source_url); toast('Copied the URL'); } catch { toast('Could not copy the URL', { error: true }); }
      } },
      { icon: 'expand', label: liveLink ? 'Close preview' : 'Preview website', key: 'I', run: toggleLivePreview },
    ], { cls: 'icon-btn urlbar-globe', text: icon('globe') }),
    h('a', { class: 'urlbar-url', href: block.source_url, target: '_blank', rel: 'noopener noreferrer', title: block.source_url },
      h('span', null, block.source_url), icon('external')));
  if (linkMode() === 'preview' && liveLink) {
    return h('div', { class: 'link-pane' }, bar, h('iframe', { class: 'link-live', title: 'Website preview', sandbox: 'allow-scripts', src: block.source_url }));
  }
  if (linkMode() === 'preview') {
    return h('div', { class: 'link-pane' }, bar, h('div', { class: 'link-preview' },
      h('a', { class: 'bv-link-card', href: block.source_url, target: '_blank', rel: 'noopener noreferrer' },
        block.display_url ? h('img', { src: block.display_url, alt: '' }) : null,
        h('div', { class: 'bv-link-title' }, block.title || block.source_url),
        block.meta.excerpt ? h('div', { class: 'bv-link-excerpt' }, block.meta.excerpt) : null)));
  }
  if (block.reader) {
    const article = h('article', { class: 'reader-body md', html: block.reader.html });
    for (const a of article.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    const minutes = Math.max(1, Math.round(block.reader.words / 230));
    return h('div', { class: 'link-pane' }, bar, h('div', { class: 'reader' },
      h('h1', { class: 'reader-title' }, block.title || block.host),
      h('div', { class: 'reader-meta' }, [block.meta.author, block.meta.site || block.host, `${minutes} min read`].filter(Boolean).join(' · ')),
      article));
  }
  const get = h('button', { class: 'btn', type: 'button' }, block.reader_error ? 'Try again' : 'Get article text');
  get.addEventListener('click', async () => {
    get.disabled = true;
    get.textContent = 'Reading the page…';
    try {
      const fresh = await api('POST', `/api/blocks/${block.id}/reader`);
      if (state.viewer?.block.id === block.id && !state.viewer.editing) drawViewer(fresh);
      if (!fresh.reader) toast('Couldn’t find article text on that page', { error: true });
    } catch (err) {
      toast(err.message, { error: true });
      get.disabled = false;
      get.textContent = 'Try again';
    }
  });
  return h('div', { class: 'link-pane' }, bar, h('div', { class: 'reader-empty' },
    h('p', null, block.reader_error ? `No article text: ${block.reader_error}.` : 'No article text was saved with this link.'),
    get));
}

function drawViewer(block, { editing = false, intent = null } = {}) {
  state.viewer = { block, editing };
  const around = neighbours(block.id);
  const redraw = options => drawViewer(block, options);

  // --- editing
  let editor = null;
  if (editing) {
    // Are.na's edit form: labelled grey fields, then Cancel and a navy Save ⌘S
    const title = h('input', { type: 'text', class: 'bv-field', id: 'bv-edit-title', placeholder: 'Type block title', value: block.title });
    const description = h('textarea', { class: 'bv-field bv-field-desc', id: 'bv-edit-desc', placeholder: 'Type block description' }, block.description);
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
      if ((event.key === 'Enter' || event.key === 's') && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); }
    };
    [title, description, content].forEach(field => field?.addEventListener('keydown', onKey));
    title.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) { event.preventDefault(); save(); } });
    editor = {
      content,
      form: h('div', { class: 'bv-form' },
        h('label', { class: 'field-label', for: 'bv-edit-title' }, 'Title'), title,
        h('label', { class: 'field-label', for: 'bv-edit-desc' }, 'Description'), description,
        h('div', { class: 'row-actions' },
          h('button', { class: 'btn soft bv-cancel', type: 'button', onclick: () => redraw() }, 'Cancel'),
          h('button', { class: 'btn primary btn-keyed bv-save', type: 'button', onclick: save }, h('span', null, 'Save'), h('kbd', null, '⌘S')))),
      focus: () => {
        const field = intent === 'description' ? description : intent === 'title' ? title : (content || title);
        field.focus();
        if (field.setSelectionRange) field.setSelectionRange(field.value.length, field.value.length);
      },
    };
  }

  // --- facts
  const facts = [];
  const fact = (name, value) => { if (value) facts.push(h('div', { class: 'fact' }, h('dt', null, name), h('dd', null, value))); };
  // Are.na's order: Added, By, Dimensions; then what only some blocks have
  fact('Added', h('span', { title: new Date(block.created_at).toLocaleString() }, ago(block.created_at)));
  fact('By', h('b', { class: 'by' }, OWNER_NAME));
  if (block.width && block.height && (block.kind === 'image' || isVideoFile(block))) fact('Dimensions', `${block.width} × ${block.height}`);
  if (block.meta.duration) fact('Length', clock(block.meta.duration));
  if (block.kind === 'attachment') fact('File', [extOf(block), block.size ? bytes(block.size) : ''].filter(Boolean).join(' · '));
  if (block.updated_at !== block.created_at) fact('Edited', ago(block.updated_at));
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
    if (target != null) { history.replaceState(history.state, '', withBase(`/b/${target}`)); route(); } else leaveViewer();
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
  const here = state.page?.channel ? block.connections.find(c => c.slug === state.page.channel.slug) : null;
  const pinHere = async pinned => {
    try {
      await api('POST', `/api/channels/${enc(here.slug)}/pin`, { block_id: block.id, pinned });
      state.dirty = true;
      toast(pinned ? `Pinned to the top of ${here.title}` : 'Unpinned');
      refreshViewer();
    } catch (err) { toast(err.message, { error: true }); }
  };
  const actionItems = () => [
    // Are.na: Edit [E] on white, the rest on the grey band; Download [D]; API with a navy tag
    { icon: 'edit', label: 'Edit', key: 'E', run: () => redraw({ editing: true }) },
    here ? { icon: 'pin', band: true, label: here.pinned_here ? `Unpin from ${here.title}` : `Pin to top of ${here.title}`, run: () => pinHere(!here.pinned_here) } : null,
    block.file_url ? { icon: 'download', band: true, label: 'Download', key: 'D', href: block.file_url, download: true } : null,
    block.source_url ? { icon: 'explore', band: true, label: 'Open source', href: block.source_url, external: true } : null,
    block.kind === 'link' ? {
      icon: 'feed', band: true, label: block.reader ? 'Fetch article text again' : 'Get article text',
      run: async () => {
        try { drawViewer(await api('POST', `/api/blocks/${block.id}/reader`)); setLinkMode('reader'); } catch (err) { toast(err.message, { error: true }); }
      },
    } : null,
    { icon: 'code', band: true, label: 'API', tag: 'JSON', href: `/api/blocks/${block.id}`, external: true },
    { icon: 'minus', band: true, label: 'Delete block', danger: true, run: remove },
  ];
  const modeSwitch = block.kind === 'link'
    ? h('div', { class: 'opts', role: 'radiogroup', 'aria-label': 'Show the link as' },
      ['preview', 'reader'].map(mode => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(linkMode() === mode), class: 'opt' + (linkMode() === mode ? ' on' : ''),
        title: mode === 'reader' ? 'Reader (R)' : 'Preview (R)', onclick: () => setLinkMode(mode),
      }, mode === 'reader' ? 'Reader' : 'Preview')))
    : null;
  const side = h('aside', { class: 'bv-side' },
    h('div', { class: 'bv-bar' },
      h('button', { class: 'icon-btn', type: 'button', title: 'Previous (←)', 'aria-label': 'Previous', disabled: !around || around.previous == null, onclick: () => stepViewer(-1) }, icon('left')),
      h('button', { class: 'icon-btn', type: 'button', title: 'Next (→)', 'aria-label': 'Next', disabled: !around || (around.next == null && around.grid.done), onclick: () => stepViewer(1) }, icon('right')),
      h('button', { class: 'icon-btn', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close', onclick: leaveViewer }, icon('close'))),
    editing ? editor.form : h('div', { class: 'bv-head' },
      // Are.na: clicking the title or "No description" opens the edit form on that field
      h('h1', { class: 'bv-title' + (title ? '' : ' untitled'), title: 'Edit title', onclick: () => redraw({ editing: true, intent: 'title' }) }, title || 'Untitled'),
      block.description_html ? markdown(block.description_html, 'bv-desc')
        : h('p', { class: 'bv-nodesc', title: 'Add a description', onclick: () => redraw({ editing: true, intent: 'description' }) }, 'No description')),
    editing ? null : h('dl', { class: 'bv-meta' }, facts),
    editing ? null : h('div', { class: 'bv-box' },
      h('div', { class: 'bv-box-actions' },
        h('button', { class: 'btn soft', type: 'button', onclick: () => connectDialog({ block }) }, 'Connect', icon('arrow')),
        menuButton('More actions', actionItems)),
      modeSwitch),
    editing ? null : h('div', { class: 'bv-section' },
      h('div', { class: 'bv-tabs' }, h('span', { class: 'on' }, 'Connections', h('span', { class: 'count' }, block.connections.length))),
      block.connections.length ? h('div', { class: 'bv-conn-head' }, h('span', null, 'Your connections'), h('span', null, monthYear(block.created_at))) : null,
      block.connections.length
        ? block.connections.map(channel => h('div', { class: `conn hue-${channel.hue}` },
          h('a', { href: `/c/${enc(channel.slug)}` }, channel.title, h('span', { class: 'conn-count' }, channel.count)),
          h('span', { class: 'conn-owner' }, OWNER_NAME),
          h('button', { class: 'conn-x', type: 'button', title: `Remove from ${channel.title}`, 'aria-label': `Remove from ${channel.title}`, onclick: () => disconnect(channel) }, '✕')))
        : h('p', { class: 'dim' }, 'Not in any channel.')));

  const isPdf = block.kind === 'attachment' && block.mime === 'application/pdf';
  closeMenu();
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
  const path = url.origin === location.origin ? routeOf(url.pathname) : null;
  if (path == null || /^\/(api|files|static)\//.test(path)) return;
  event.preventDefault();
  navigate(path + url.search);
});

window.addEventListener('popstate', route);

const typing = () => {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (openMenuEl) return closeMenu();
    if (palette.el) { closePalette(); return els.search.blur(); }
    if (selection.active && !state.modal && !state.viewer) return clearSelection();
    if (state.modal) return closeModal();
    if (state.viewer?.editing) return drawViewer(state.viewer.block);
    if (state.viewer) return leaveViewer();
    if (document.activeElement === els.search) return els.search.blur();
    return;
  }
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !typing() && !state.modal && !state.viewer && state.page?.focusAdd) {
    event.preventDefault();
    return state.page.focusAdd();
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'k' && !state.modal) { event.preventDefault(); els.search.focus(); els.search.select(); return; }
  if ((event.metaKey || event.ctrlKey) && event.key === '/' && !state.modal) { event.preventDefault(); shortcutsDialog(); return; }
  if ((event.metaKey || event.ctrlKey) && event.key === 'e' && !state.modal && !state.viewer && state.page?.openSettings) {
    event.preventDefault(); state.page.openSettings(); return;
  }
  if (selection.active && (event.metaKey || event.ctrlKey) && event.key === 'a' && !typing() && !state.modal && !state.viewer) {
    event.preventDefault();
    pageBlockIds().forEach(id => selection.ids.add(id));
    return drawSelection();
  }
  if (typing() || state.modal || event.metaKey || event.ctrlKey || event.altKey) return;
  if (state.viewer) {
    if (event.key === 'ArrowLeft') stepViewer(-1);
    else if (event.key === 'ArrowRight') stepViewer(1);
    else if (event.key === 'c') { event.preventDefault(); connectDialog({ block: state.viewer.block }); }
    else if (event.key === 'e') { event.preventDefault(); drawViewer(state.viewer.block, { editing: true }); }
    else if (event.key === 'i' && state.viewer.block.kind === 'link' && linkMode() === 'preview') { event.preventDefault(); toggleLivePreview(); }
    else if (event.key === 'd' && state.viewer.block.file_url) {
      event.preventDefault();
      const link = h('a', { href: state.viewer.block.file_url, download: '' }); document.body.append(link); link.click(); link.remove();
    }
    else if (event.key === ' ') {
      const video = els.overlay.querySelector('video');
      if (video) { event.preventDefault(); if (video.paused) video.play(); else video.pause(); }
      else if (isAudio(state.viewer.block)) { event.preventDefault(); if (player.block?.id === state.viewer.block.id) player.toggle(); else player.play(state.viewer.block); }
    }
    else if (event.key === 'r' && state.viewer.block.kind === 'link' && !state.viewer.editing) {
      event.preventDefault();
      setLinkMode(linkMode() === 'reader' ? 'preview' : 'reader');
    }
    return;
  }
  if (event.key === '/') { event.preventDefault(); els.search.focus(); els.search.select(); }
  else if (event.key === 'n') { event.preventDefault(); channelDialog(); }
  else if (event.key === 'f') {
    event.preventDefault();
    if (state.page?.channel) scopedSearch(state.page.channel);
    else if (here().startsWith('/profile')) openScopedPalette({ label: OWNER_NAME });
    else { els.search.focus(); els.search.select(); }
  }
  else if (event.key === 's' && state.page?.grid) { event.preventDefault(); if (selection.active) clearSelection(); else startSelection(); }
});

$('new-channel').addEventListener('click', () => channelDialog());

/* Are.na's account menu, hanging from the avatar: you, where to go, shortcuts, theme. */
function accountMenu() {
  const theme = localStorage.getItem('cairn-theme') || 'auto';
  const me = h('a', { class: 'menu-me', role: 'menuitem', href: '/profile', onclick: () => closeMenu() },
    h('span', { class: 'avatar-dot' }, OWNER_NAME[0]),
    h('span', { class: 'menu-me-text' }, h('b', null, OWNER_NAME), h('span', null, 'View profile')));
  return [
    { el: me }, { sep: true },
    { icon: 'feed', label: 'Feed', href: '/' },
    { icon: 'explore', label: 'Explore', href: '/explore' },
    { icon: 'grid', label: 'All blocks', href: '/profile/blocks' },
    { icon: 'shuffle', label: 'Random', href: '/random' },
    { sep: true },
    { icon: 'filter', label: 'Advanced search', href: '/search', band: true },
    { icon: 'help', label: 'Keyboard shortcuts', run: () => shortcutsDialog(), band: true },
    { icon: 'code', label: 'API', tag: 'JSON', href: '/api/channels', external: true, band: true },
    { sep: true },
    { icon: 'theme', label: 'Theme', band: true, submenu: [
      { label: 'Dark', checked: theme === 'dark', run: () => setTheme('dark') },
      { label: 'Light', checked: theme === 'light', run: () => setTheme('light') },
      { label: 'System', checked: theme === 'auto', run: () => setTheme('auto') },
    ] },
  ];
}
$('account').addEventListener('click', event => openMenu(event.currentTarget, accountMenu()));

/* Light, dark, or follow the system (the default). */
const THEMES = { auto: 'Follows your system', light: 'Light', dark: 'Dark' };
function setTheme(name) {
  if (name === 'auto') { localStorage.removeItem('cairn-theme'); delete document.documentElement.dataset.theme; }
  else { localStorage.setItem('cairn-theme', name); document.documentElement.dataset.theme = name; }
  drawThemeButton();
}
function drawThemeButton() {
  const name = localStorage.getItem('cairn-theme') || 'auto';
  const button = $('theme-toggle');
  button.dataset.mode = name;
  button.title = `Appearance: ${THEMES[name]} (click to change)`;
  button.setAttribute('aria-label', `Appearance: ${THEMES[name]}`);
}
$('theme-toggle').addEventListener('click', () => {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(localStorage.getItem('cairn-theme') || 'auto') + 1) % order.length];
  setTheme(next);
  toast(`Appearance: ${THEMES[next]}`);
});
drawThemeButton();

els.search.addEventListener('focus', () => openPalette());
els.search.addEventListener('input', () => {
  $('search-form').classList.toggle('has-text', !!els.search.value);
  palette.sel = 0;
  clearTimeout(palette.timer);
  palette.timer = setTimeout(openPalette, 120);
});
els.search.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== els.search && !palette.modal) closePalette(); }, 120));
els.search.addEventListener('keydown', event => {
  if (!palette.el) return;
  if (event.key === 'ArrowDown') { event.preventDefault(); palette.sel = Math.min(palette.sel + 1, palette.rows.length - 1); renderPalette(palette.rows); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); palette.sel = Math.max(palette.sel - 1, 0); renderPalette(palette.rows); }
  else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); runPalette(palette.sel, true); }
});
$('search-form').addEventListener('submit', event => {
  event.preventDefault();
  if (palette.el && palette.rows.length) return runPalette(palette.sel);
  const q = els.search.value.trim();
  if (q) { closePalette(); els.search.blur(); navigate(searchHref({ q })); }
});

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
