// manager.js
'use strict';

// ─────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────

const S = {
  windows:          [],         // browser windows with tabs populated
  query:            '',
  selected:         new Set(),  // selected tab IDs
  selectedWins:     new Set(),  // selected window IDs
  lastWinCheckIdx:  null,       // anchor index for shift-range window selection
  lastTabCheck:     null,       // { wid, idx } anchor for shift-range tab selection
  viewMode:         'windows',  // 'windows' | 'domains'
  winNames:         {},         // { [windowId]: 'Custom name' }
  sessions:         [],         // saved sessions (from storage)
  openDD:           null,       // currently visible float-dd element
  dragTabId:        null,
  dragFromWin:      null,
  dragWinId:        null,
  suppressRefresh:  false,       // true while doing in-place DOM updates to block auto-refresh
  showSelf:         false,       // show the Tab Tidier tab in results
  undoStack:        [],          // stack of { type, sessionId|urls } undo entries
  colWidths:        [],          // persisted column widths by index
};

const MY_URL = browser.runtime.getURL('manager.html');

// ─────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────

const esc = s =>
  String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

const domain = url => {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
};

const match = (tab, q) => {
  if (!q) return true;
  const lq = q.toLowerCase();
  return (tab.title || '').toLowerCase().includes(lq) || (tab.url || '').toLowerCase().includes(lq);
};

const dateFmt = ts => new Date(ts).toLocaleDateString(undefined, { month:'short', day:'numeric', year:'numeric' });

// Human-friendly window label — custom name first, then positional fallback
const winLabel = wid => {
  if (S.winNames[wid]) return S.winNames[wid];
  const idx = S.windows.findIndex(w => w.id === wid);
  return idx === -1 ? 'Window ?' : `Window ${idx + 1}`;
};

const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

// Subtle per-window accent colors used in domain view
const WIN_COLORS = [
  { border: '#7c78a9', bg: 'rgba(124,120,169,0.07)' }, // purple
  { border: '#5b8dd9', bg: 'rgba(91,141,217,0.07)'  }, // blue
  { border: '#5ba87a', bg: 'rgba(91,168,122,0.07)'  }, // green
  { border: '#d9845b', bg: 'rgba(217,132,91,0.07)'  }, // orange
  { border: '#d95b9a', bg: 'rgba(217,91,154,0.07)'  }, // pink
  { border: '#5bd9d4', bg: 'rgba(91,217,212,0.07)'  }, // teal
  { border: '#c5a040', bg: 'rgba(197,160,64,0.07)'  }, // amber
  { border: '#9b5bd9', bg: 'rgba(155,91,217,0.07)'  }, // violet
];

// ─────────────────────────────────────────────────────────
// Data
// ─────────────────────────────────────────────────────────

async function loadWindows() {
  const wins = await browser.windows.getAll({ populate: true });
  S.windows = wins
    .map(w => ({ ...w, tabs: S.showSelf ? w.tabs : w.tabs.filter(t => t.url !== MY_URL) }))
    .filter(w => w.tabs.length > 0);

  // Prune names for windows that no longer exist
  const activeIds = new Set(S.windows.map(w => String(w.id)));
  let pruned = false;
  for (const id of Object.keys(S.winNames)) {
    if (!activeIds.has(id)) { delete S.winNames[id]; pruned = true; }
  }
  if (pruned) saveWinNames();
}

async function loadWinNames() {
  const { winNames } = await browser.storage.local.get('winNames');
  S.winNames = winNames || {};
}

async function saveWinNames() {
  await browser.storage.local.set({ winNames: S.winNames });
}

async function loadSessions() {
  const r = await browser.storage.local.get('sessions');
  S.sessions = r.sessions || [];
}

async function saveSessions() {
  await browser.storage.local.set({ sessions: S.sessions });
}

async function refresh() {
  await loadWindows();
  renderAll();
}

// ─────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────

// ── Column resizing ───────────────────────────────────────

function insertResizers(grid) {
  const cols = [...grid.querySelectorAll('.masonry-col')];
  cols.forEach((col, i) => {
    if (S.colWidths[i]) col.style.width = S.colWidths[i] + 'px';
    if (i < cols.length - 1) {
      const r = document.createElement('div');
      r.className = 'col-resizer';
      r.dataset.colIdx = i;
      col.after(r);
    }
  });
}

let _drag = null;

document.getElementById('win-grid').addEventListener('mousedown', e => {
  const r = e.target.closest('.col-resizer');
  if (!r) return;
  e.preventDefault();
  const idx = parseInt(r.dataset.colIdx);
  const col = r.previousElementSibling;
  _drag = { r, col, idx, startX: e.clientX, startW: col.offsetWidth };
  r.classList.add('is-dragging');
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
});

document.addEventListener('mousemove', e => {
  if (!_drag) return;
  const newW = Math.max(180, _drag.startW + (e.clientX - _drag.startX));
  _drag.col.style.width = newW + 'px';
});

document.addEventListener('mouseup', async () => {
  if (!_drag) return;
  S.colWidths[_drag.idx] = _drag.col.offsetWidth;
  await browser.storage.local.set({ colWidths: S.colWidths });
  _drag.r.classList.remove('is-dragging');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  _drag = null;
});

document.getElementById('win-grid').addEventListener('dblclick', async e => {
  const r = e.target.closest('.col-resizer');
  if (!r) return;
  const col = r.previousElementSibling;
  if (!col?.classList.contains('masonry-col')) return;

  const titles = [...col.querySelectorAll('.tab-title')];
  if (!titles.length) return;

  // Shrink the column to a minimal width so tab-text stops flexing outward,
  // then measure scrollWidth (natural text width) and overhead accurately.
  const prevW = col.style.width;
  col.style.width = '0px';

  const maxTitleW   = Math.max(...titles.map(t => t.scrollWidth));
  const maxOverhead = Math.max(...titles.map(t => {
    const item = t.closest('.tab-item');
    return item ? item.scrollWidth - t.scrollWidth : 0;
  }));

  col.style.width = prevW; // restore before setting final width

  const newW = Math.max(180, maxTitleW + maxOverhead);
  col.style.width = newW + 'px';

  const idx = parseInt(r.dataset.colIdx);
  S.colWidths[idx] = newW;
  await browser.storage.local.set({ colWidths: S.colWidths });
});

function renderStats() {
  const allTabs  = S.windows.flatMap(w => w.tabs);
  const total    = allTabs.length;
  const wins     = S.windows.length;
  const pinned   = allTabs.filter(t => t.pinned).length;
  const suspended = allTabs.filter(t => t.discarded).length;

  const chip = (text) => `<span class="stat-chip">${text}</span>`;
  let html = chip(`${wins} window${wins !== 1 ? 's' : ''}`) + chip(`${total} tab${total !== 1 ? 's' : ''}`);
  if (pinned)    html += chip(`${pinned} pinned`);
  if (suspended) html += chip(`${suspended} suspended`);

  document.getElementById('stats').innerHTML = html;
}

function renderAll() {
  S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
  renderSessions();
  syncSelBar();
  syncWinSelBar();
  renderStats();
}

function renderGrid() {
  const grid = document.getElementById('win-grid');
  grid.innerHTML = '';
  grid.classList.remove('domain-mode');
  const q = S.query;

  const winData = S.windows
    .map(win => ({ win, tabs: win.tabs.filter(t => match(t, q)) }))
    .filter(({ win, tabs }) => !q || tabs.length > 0);

  if (winData.length === 0) {
    grid.innerHTML = `<div class="empty">${q ? 'No tabs match your search.' : 'No open windows.'}</div>`;
    return;
  }

  // Masonry columns — same approach as domain view
  const HEADER_H = 38, TAB_H = 34, FOOTER_H = 33, GAP = 10, CARD_W = 310, PADDING = 28;
  const MAX_CARD_H = window.innerHeight - 52 - 28; // mirrors the CSS max-height cap
  const availW  = (grid.clientWidth || window.innerWidth) - PADDING;
  const numCols = Math.max(1, Math.floor((availW + GAP) / (CARD_W + GAP)));

  const colEls     = [];
  const colHeights = new Array(numCols).fill(0);
  for (let i = 0; i < numCols; i++) {
    const col = document.createElement('div');
    col.className = 'masonry-col';
    grid.appendChild(col);
    colEls.push(col);
  }

  for (const { win, tabs } of winData) {
    const card = document.createElement('div');
    card.className = 'win-card' + (S.selectedWins.has(win.id) ? ' win-selected' : '');
    card.dataset.wid = win.id;

    const hdr = document.createElement('div');
    hdr.className = 'win-header';
    hdr.draggable = true;
    hdr.innerHTML = `
      <input type="checkbox" class="win-cb" data-wid="${win.id}" ${S.selectedWins.has(win.id) ? 'checked' : ''} title="Select window">
      <span class="win-title${win.focused ? ' current' : ''}" title="Double-click to rename">${win.focused ? '● ' : ''}${esc(winLabel(win.id))}</span>
      <span class="win-count">${q ? `${tabs.length} / ` : ''}${win.tabs.length}</span>
      <div class="win-actions">
        <button class="btn-icon" data-a="sort"      data-wid="${win.id}" title="Sort by domain">↕</button>
        <button class="btn-icon" data-a="suspend"   data-wid="${win.id}" title="Suspend idle tabs">💤</button>
        <button class="btn-icon" data-a="close-win" data-wid="${win.id}" title="Close window" style="color:var(--danger)">✕</button>
      </div>`;
    hdr.addEventListener('dragstart', e => {
      S.dragWinId   = win.id;
      S.dragTabId   = null;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', 'win:' + win.id);
      card.classList.add('win-dragging');
    });
    hdr.addEventListener('dragend', () => {
      card.classList.remove('win-dragging');
      S.dragWinId = null;
    });
    card.appendChild(hdr);

    const ul = document.createElement('ul');
    ul.className = 'tab-list';
    for (const tab of tabs) ul.appendChild(buildTab(tab, win.id));
    card.appendChild(ul);

    const ftr = document.createElement('div');
    ftr.className = 'win-footer';
    ftr.innerHTML = `
      <span>${win.tabs.length} tab${win.tabs.length !== 1 ? 's' : ''}</span>
      <button class="btn-icon btn-sm" data-a="sel-win"  data-wid="${win.id}">${tabs.every(t => S.selected.has(t.id)) ? 'Deselect all' : 'Select all'}</button>
      <button class="btn-icon btn-sm" data-a="save-win" data-wid="${win.id}" title="Save window as session">💾</button>`;
    card.appendChild(ftr);

    card.addEventListener('dragover', e => {
      if (S.dragWinId === win.id) return; // can't drop onto self
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', e => {
      if (!card.contains(e.relatedTarget)) card.classList.remove('drag-over');
    });
    card.addEventListener('drop', async e => {
      e.preventDefault();
      card.classList.remove('drag-over');
      if (S.dragWinId && S.dragWinId !== win.id) {
        // Merge entire window into this one
        const srcWin = S.windows.find(w => w.id === S.dragWinId);
        if (srcWin) {
          await browser.tabs.move(srcWin.tabs.map(t => t.id), { windowId: win.id, index: -1 });
          await refresh();
        }
      } else if (S.dragTabId && S.dragFromWin !== win.id) {
        await browser.tabs.move(S.dragTabId, { windowId: win.id, index: -1 });
        await refresh();
      }
      S.dragTabId = S.dragFromWin = S.dragWinId = null;
    });

    // Distribute into shortest column; cap estimate at CSS max-height
    const estimatedH = Math.min(HEADER_H + FOOTER_H + tabs.length * TAB_H, MAX_CARD_H) + GAP;
    const minH = Math.min(...colHeights);
    const idx  = colHeights.indexOf(minH);
    colEls[idx].appendChild(card);
    colHeights[idx] += estimatedH;
  }
  insertResizers(grid);
}

function renderDomainGrid() {
  const grid = document.getElementById('win-grid');
  grid.innerHTML = '';
  grid.classList.add('domain-mode');
  const q = S.query;

  // Assign a stable color to each window by position
  const winColorMap = {};
  S.windows.forEach((w, i) => { winColorMap[w.id] = WIN_COLORS[i % WIN_COLORS.length]; });

  const allTabs = S.windows.flatMap(w => w.tabs.map(t => ({ ...t, wid: w.id })));
  const filtered = allTabs.filter(t => match(t, q));

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty">${q ? 'No tabs match your search.' : 'No open tabs.'}</div>`;
    return;
  }

  // Group by domain, sort alphabetically
  const groups = new Map();
  for (const tab of filtered) {
    const d = domain(tab.url) || '(no domain)';
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(tab);
  }
  const sorted = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  // Build card elements and estimate their height so we can do
  // shortest-column-first masonry without measuring the DOM.
  const HEADER_H = 38, TAB_H = 34, GAP = 10, CARD_W = 310, PADDING = 28;
  const availW  = (grid.clientWidth || window.innerWidth) - PADDING;
  const numCols = Math.max(1, Math.floor((availW + GAP) / (CARD_W + GAP)));

  const colEls     = [];
  const colHeights = new Array(numCols).fill(0);
  for (let i = 0; i < numCols; i++) {
    const col = document.createElement('div');
    col.className = 'masonry-col';
    grid.appendChild(col);
    colEls.push(col);
  }

  for (const [dom, tabs] of sorted) {
    const card = document.createElement('div');
    card.className = 'win-card';
    card.dataset.dom = dom;

    const hdr = document.createElement('div');
    hdr.className = 'win-header';
    hdr.innerHTML = `
      <span class="win-title">${esc(dom)}</span>
      <span class="win-count">${tabs.length}</span>
      <div class="win-actions">
        <button class="btn-icon" data-a="domain-new-win" data-dom="${esc(dom)}" title="Open all in new window">⧉</button>
        <button class="btn-icon" data-a="domain-close"   data-dom="${esc(dom)}" title="Close all tabs" style="color:var(--danger)">✕</button>
      </div>`;
    card.appendChild(hdr);

    const ul = document.createElement('ul');
    ul.className = 'tab-list';
    for (const tab of tabs) {
      const li = buildTab(tab, tab.wid);
      const color = winColorMap[tab.wid];
      if (color) {
        li.style.borderLeft = `3px solid ${color.border}`;
        li.style.backgroundColor = color.bg;
      }
      const badge = document.createElement('span');
      badge.className = 'win-badge';
      badge.textContent = winLabel(tab.wid);
      badge.style.color = color?.border ?? '';
      li.querySelector('.tab-icons')?.before(badge);
      ul.appendChild(li);
    }
    card.appendChild(ul);

    const ftr = document.createElement('div');
    ftr.className = 'win-footer';
    const countSpan = document.createElement('span');
    countSpan.textContent = `${tabs.length} tab${tabs.length !== 1 ? 's' : ''}`;
    ftr.appendChild(countSpan);
    const allSelected = tabs.every(t => S.selected.has(t.id));
    const selBtn = document.createElement('button');
    selBtn.className = 'btn-icon btn-sm';
    selBtn.dataset.a = 'sel-dom';
    selBtn.dataset.dom = dom;
    selBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
    ftr.appendChild(selBtn);
    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn-icon btn-sm';
    saveBtn.dataset.a = 'save-dom';
    saveBtn.dataset.dom = dom;
    saveBtn.title = 'Save domain as session';
    saveBtn.textContent = '💾';
    ftr.appendChild(saveBtn);
    card.appendChild(ftr);

    // Place card in the shortest column
    const FOOTER_H = 33;
    const minH = Math.min(...colHeights);
    const idx  = colHeights.indexOf(minH);
    colEls[idx].appendChild(card);
    colHeights[idx] += HEADER_H + tabs.length * TAB_H + FOOTER_H + GAP;
  }
  insertResizers(grid);
}

function buildTab(tab, wid) {
  const li = document.createElement('li');
  li.className = [
    'tab-item',
    tab.active    ? 't-active'    : '',
    tab.discarded ? 't-discarded' : '',
    tab.pinned    ? 't-pinned'    : '',
    S.selected.has(tab.id) ? 't-selected' : '',
  ].filter(Boolean).join(' ');
  li.dataset.tid = tab.id;
  li.dataset.wid = wid;
  li.draggable = true;

  const fav = tab.favIconUrl && !tab.favIconUrl.startsWith('chrome://')
    ? `<img class="tab-fav" src="${esc(tab.favIconUrl)}" alt="" onerror="this.outerHTML='<div class=fav-ph></div>'">`
    : `<div class="fav-ph"></div>`;

  const audio = tab.audible
    ? `<span class="tab-audio" data-a="mute" data-tid="${tab.id}" data-muted="${!!(tab.mutedInfo?.muted)}" title="${tab.mutedInfo?.muted ? 'Unmute' : 'Mute'}">${tab.mutedInfo?.muted ? '🔇' : '🔊'}</span>`
    : '';

  const pin = '';

  const hasOtherWins = S.windows.some(w => w.id !== wid);
  const moveBtn = hasOtherWins
    ? `<button class="btn-icon tab-move-btn" data-a="open-move" data-tid="${tab.id}" data-wid="${wid}" title="Move to window">⇥</button>`
    : '';

  li.title = tab.title || tab.url || '';
  li.innerHTML = `
    <input type="checkbox" class="tab-cb" data-tid="${tab.id}" ${S.selected.has(tab.id) ? 'checked' : ''}>
    ${fav}
    <div class="tab-text">
      <div class="tab-title">${esc(tab.title || tab.url || 'New Tab')}</div>
      <div class="tab-domain">${esc(domain(tab.url))}</div>
    </div>
    <div class="tab-icons">
      ${audio}
      ${pin}
      ${moveBtn}
      <button class="btn-icon tab-close" data-a="close-tab" data-tid="${tab.id}" title="Close">✕</button>
    </div>`;

  li.addEventListener('dragstart', e => {
    S.dragTabId   = tab.id;
    S.dragFromWin = wid;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tab.id); // required in Firefox
  });

  return li;
}

function renderSessions() {
  const list = document.getElementById('ses-list');
  list.innerHTML = '';
  if (S.sessions.length === 0) {
    list.innerHTML = '<div class="empty">No saved sessions yet.</div>';
    return;
  }
  for (const ses of S.sessions) {
    const total = ses.windows.reduce((n, w) => n + w.tabs.length, 0);
    const d = document.createElement('div');
    d.className = 'ses-card';
    d.innerHTML = `
      <div class="ses-card-name">${esc(ses.name)}</div>
      <div class="ses-card-meta">${total} tab${total !== 1 ? 's' : ''} · ${ses.windows.length} window${ses.windows.length !== 1 ? 's' : ''} · ${dateFmt(ses.savedAt)}</div>
      <div class="ses-card-btns">
        <button class="btn btn-ghost btn-sm" data-a="ses-restore" data-sid="${ses.id}">↺ Restore</button>
        <button class="btn btn-ghost btn-sm" data-a="ses-export"  data-sid="${ses.id}">⬇ Export</button>
        <button class="btn btn-ghost btn-sm" data-a="ses-delete"  data-sid="${ses.id}" style="color:var(--danger)">✕</button>
      </div>`;
    list.appendChild(d);
  }
}

function startWinRename(wid, titleEl) {
  const input = document.createElement('input');
  input.className = 'win-rename-input';
  input.value     = S.winNames[wid] || '';
  input.placeholder = `Window ${S.windows.findIndex(w => w.id === wid) + 1}`;
  titleEl.textContent = '';
  titleEl.appendChild(input);
  input.focus();
  input.select();

  async function commit() {
    const name = input.value.trim();
    if (name) S.winNames[wid] = name;
    else       delete S.winNames[wid];
    await saveWinNames();
    S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
  }

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter')  { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { renderGrid(); }
    e.stopPropagation();
  });
  input.addEventListener('blur',  commit);
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('dblclick', e => e.stopPropagation());
}

document.getElementById('win-grid').addEventListener('dblclick', e => {
  const titleEl = e.target.closest('.win-title');
  if (!titleEl) return;
  const wid = parseInt(titleEl.closest('.win-card')?.dataset.wid);
  if (!wid) return;
  startWinRename(wid, titleEl);
});

function syncWinSelBar() {
  const n = S.selectedWins.size;
  document.getElementById('win-sel-count').textContent = `${n} window${n !== 1 ? 's' : ''} selected`;
  document.getElementById('win-sel-bar').classList.toggle('hidden', n === 0);
}

function syncSelBar() {
  const n = S.selected.size;
  document.getElementById('sel-count').textContent = `${n} tab${n !== 1 ? 's' : ''} selected`;
  document.getElementById('sel-bar').classList.toggle('hidden', n === 0);
  document.body.classList.toggle('has-sel', n > 0);
}

// ─────────────────────────────────────────────────────────
// Dropdown helpers
// ─────────────────────────────────────────────────────────

function closeDD() {
  if (S.openDD) { S.openDD.classList.add('hidden'); S.openDD = null; }
}

function positionDD(dd, anchor) {
  // anchor can be an Element or a pre-captured DOMRect
  const r = (anchor instanceof Element) ? anchor.getBoundingClientRect() : anchor;
  // Prefer below, flip above if not enough space
  const spaceBelow = window.innerHeight - r.bottom;
  const ddH = 200; // rough estimate
  if (spaceBelow > ddH || spaceBelow > r.top) {
    dd.style.top    = (r.bottom + window.scrollY + 3) + 'px';
    dd.style.bottom = 'auto';
  } else {
    dd.style.bottom = (window.innerHeight - r.top + 3) + 'px';
    dd.style.top    = 'auto';
  }
  // Align right edge to anchor right, clamp to viewport
  let left = r.right - 170;
  if (left < 4) left = 4;
  dd.style.left = left + 'px';
}

function showMoveDD(anchor, tabId, fromWin) {
  const dd = document.getElementById('move-dd');
  const rect = (anchor instanceof Element) ? anchor.getBoundingClientRect() : anchor;
  closeDD();
  dd.innerHTML = '';
  const others = S.windows.filter(w => w.id !== fromWin);
  if (others.length === 0) return;

  for (const w of others) {
    const d = document.createElement('div');
    d.className = 'dd-item';
    d.textContent = `${winLabel(w.id)} (${w.tabs.length} tab${w.tabs.length !== 1 ? 's' : ''})`;
    d.addEventListener('click', () => doMoveTab(tabId, w.id));
    dd.appendChild(d);
  }
  const sep = document.createElement('div'); sep.className = 'dd-sep'; dd.appendChild(sep);
  const nw = document.createElement('div'); nw.className = 'dd-item'; nw.textContent = '+ New window';
  nw.addEventListener('click', () => doMoveTabNewWin(tabId));
  dd.appendChild(nw);

  positionDD(dd, rect);
  dd.classList.remove('hidden');
  S.openDD = dd;
}

function showBulkDD(anchor) {
  const dd = document.getElementById('bulk-dd');
  closeDD();
  dd.innerHTML = '';

  for (const w of S.windows) {
    const d = document.createElement('div');
    d.className = 'dd-item';
    d.textContent = `${winLabel(w.id)} (${w.tabs.length} tab${w.tabs.length !== 1 ? 's' : ''})`;
    d.addEventListener('click', () => doBulkMove(w.id));
    dd.appendChild(d);
  }
  const sep = document.createElement('div'); sep.className = 'dd-sep'; dd.appendChild(sep);
  const nw = document.createElement('div'); nw.className = 'dd-item'; nw.textContent = '+ New window';
  nw.addEventListener('click', doBulkMoveNewWin);
  dd.appendChild(nw);

  positionDD(dd, anchor);
  dd.classList.remove('hidden');
  S.openDD = dd;
}

// ─────────────────────────────────────────────────────────
// Tab actions
// ─────────────────────────────────────────────────────────

async function doGoToTab(tid, wid) {
  await browser.tabs.update(tid, { active: true });
  await browser.windows.update(wid, { focused: true });
}

function syncUndoBtn() {
  const btn = document.getElementById('btn-undo');
  btn.disabled = S.undoStack.length === 0;
  btn.style.opacity = S.undoStack.length === 0 ? '0.4' : '';
}

function pushUndo(entry) {
  S.undoStack.push(entry);
  if (S.undoStack.length > 20) S.undoStack.shift();
  syncUndoBtn();
}

// Tracks the pending timer that clears suppressRefresh after the last close.
// Re-set on every close so rapid-fire closes stay suppressed the whole time.
let _suppressTimer = null;

async function doCloseTab(tid) {
  // Remove the tab row from the DOM immediately so the scroll position is
  // preserved and rapid clicks on adjacent close buttons always land correctly.
  const li = document.querySelector(`.tab-item[data-tid="${tid}"]`);
  if (li) {
    const card   = li.closest('.win-card');
    li.remove();
    // Keep footer count in sync
    const ul        = card?.querySelector('.tab-list');
    const remaining = ul?.querySelectorAll('.tab-item').length ?? 0;
    const ftrSpan   = card?.querySelector('.win-footer span');
    const cntSpan   = card?.querySelector('.win-count');
    if (ftrSpan) ftrSpan.textContent = `${remaining} tab${remaining !== 1 ? 's' : ''}`;
    if (cntSpan) cntSpan.textContent = remaining;
    // If the card is now empty, remove it entirely so no stale card lingers
    if (remaining === 0 && card) card.remove();
  }

  S.selected.delete(tid);
  // Extend the suppress window on every close so the masonry never reshuffles
  // while the user is rapidly closing tabs (timer resets each time).
  S.suppressRefresh = true;
  clearTimeout(_suppressTimer);
  await browser.tabs.remove(tid);
  const recent = await browser.sessions.getRecentlyClosed({ maxResults: 1 });
  if (recent.length) {
    const sid = recent[0].tab?.sessionId ?? recent[0].window?.sessionId;
    if (sid) pushUndo({ type: 'tab', sessionId: sid });
  }
  await loadWindows();
  renderStats();
  // Only lift the suppress flag 800 ms after the LAST close in a burst
  _suppressTimer = setTimeout(() => { S.suppressRefresh = false; }, 800);
}

async function doTogglePin(tid, pinned) {
  await browser.tabs.update(tid, { pinned: !pinned });
  await refresh();
}

function showTabCtx(x, y, tab, wid) {
  const dd = document.getElementById('tab-ctx');
  closeDD();
  dd.innerHTML = '';

  const items = [
    { label: tab.pinned ? '📌 Unpin tab' : '📌 Pin tab', action: () => doTogglePin(tab.id, tab.pinned) },
    { sep: true },
    { label: '⇥ Move to window…', action: (r) => showMoveDD(r, tab.id, wid) },
    { sep: true },
    { label: '✕ Close tab', action: () => doCloseTab(tab.id), danger: true },
  ];

  for (const item of items) {
    if (item.sep) {
      const s = document.createElement('div'); s.className = 'dd-sep'; dd.appendChild(s);
    } else {
      const d = document.createElement('div');
      d.className = 'dd-item';
      if (item.danger) d.style.color = 'var(--danger)';
      d.textContent = item.label;
      d.addEventListener('click', () => { const r = d.getBoundingClientRect(); closeDD(); item.action(r); });
      dd.appendChild(d);
    }
  }

  // Position at cursor, clamped to viewport
  dd.style.left   = Math.min(x, window.innerWidth  - 185) + 'px';
  dd.style.top    = Math.min(y, window.innerHeight - 130) + 'px';
  dd.style.bottom = 'auto';
  dd.classList.remove('hidden');
  S.openDD = dd;
}

document.getElementById('win-grid').addEventListener('contextmenu', e => {
  const item = e.target.closest('.tab-item');
  if (!item) return;
  e.preventDefault();
  const tid = parseInt(item.dataset.tid);
  const wid = parseInt(item.dataset.wid);
  const tab = S.windows.flatMap(w => w.tabs).find(t => t.id === tid);
  if (!tab) return;
  showTabCtx(e.clientX, e.clientY, tab, wid);
});

async function doMute(tid, muted) {
  await browser.tabs.update(tid, { muted: !muted });
  await refresh();
}

async function doMoveTab(tid, targetWid) {
  await browser.tabs.move(tid, { windowId: targetWid, index: -1 });
  S.selected.delete(tid);
  closeDD();
  await refresh();
}

async function doMoveTabNewWin(tid) {
  await browser.windows.create({ tabId: tid });
  S.selected.delete(tid);
  closeDD();
  await refresh();
}

// ─────────────────────────────────────────────────────────
// Window actions
// ─────────────────────────────────────────────────────────

async function doCloseWin(wid) {
  if (!warn(`Close ${winLabel(wid)} and all its tabs?`)) return;
  await browser.windows.remove(wid);
  const recent = await browser.sessions.getRecentlyClosed({ maxResults: 1 });
  if (recent.length) {
    const sid = recent[0].window?.sessionId ?? recent[0].tab?.sessionId;
    if (sid) pushUndo({ type: 'window', sessionId: sid });
  }
  await refresh();
}

async function doSort(wid) {
  const win = S.windows.find(w => w.id === wid);
  if (!win) return;
  const sorted = [...win.tabs].sort((a, b) => {
    const da = domain(a.url), db = domain(b.url);
    if (da !== db) return da < db ? -1 : 1;
    return (a.title || '').localeCompare(b.title || '');
  });
  for (let i = 0; i < sorted.length; i++) {
    await browser.tabs.move(sorted[i].id, { windowId: wid, index: i });
  }
  await refresh();
}

async function doSortAll() {
  for (const win of S.windows) {
    const sorted = [...win.tabs].sort((a, b) => {
      const da = domain(a.url), db = domain(b.url);
      if (da !== db) return da < db ? -1 : 1;
      return (a.title || '').localeCompare(b.title || '');
    });
    for (let i = 0; i < sorted.length; i++) {
      await browser.tabs.move(sorted[i].id, { windowId: win.id, index: i });
    }
  }
  await refresh();
}

async function doSuspend(wid) {
  const win = S.windows.find(w => w.id === wid);
  if (!win) return;
  for (const t of win.tabs) {
    if (!t.active && !t.discarded) await browser.tabs.discard(t.id);
  }
  await refresh();
}

function doSelWin(wid) {
  const win = S.windows.find(w => w.id === wid);
  if (!win) return;
  const allSelected = win.tabs.every(t => S.selected.has(t.id));
  S.selected.clear(); // always scope to this card only
  if (!allSelected) {
    win.tabs.forEach(t => S.selected.add(t.id));
  }
  S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
  syncSelBar();
}

function doSelDom(dom) {
  const tabs = S.windows.flatMap(w => w.tabs).filter(t => (domain(t.url) || '(no domain)') === dom);
  const allSelected = tabs.every(t => S.selected.has(t.id));
  S.selected.clear();
  if (!allSelected) tabs.forEach(t => S.selected.add(t.id));
  renderDomainGrid();
  syncSelBar();
}

async function doSaveDom(dom) {
  const tabs = S.windows.flatMap(w => w.tabs).filter(t => (domain(t.url) || '(no domain)') === dom);
  if (!tabs.length) return;
  const ses = {
    id: Date.now().toString(),
    name: `${dom} · ${dateFmt(Date.now())}`,
    savedAt: Date.now(),
    windows: [{ tabs: tabs.map(t => ({ url: t.url, title: t.title })) }],
  };
  S.sessions.unshift(ses);
  await saveSessions();
  renderSessions();
}

async function doSaveWin(wid) {
  const win = S.windows.find(w => w.id === wid);
  if (!win) return;
  const ses = {
    id: Date.now().toString(),
    name: `${winLabel(wid)} · ${dateFmt(Date.now())}`,
    savedAt: Date.now(),
    windows: [{ tabs: win.tabs.map(t => ({ url: t.url, title: t.title })) }],
  };
  S.sessions.unshift(ses);
  await saveSessions();
  renderSessions();
}

// ─────────────────────────────────────────────────────────
// Bulk selection actions
// ─────────────────────────────────────────────────────────

async function doBulkClose() {
  const ids = [...S.selected];
  if (!ids.length) return;
  const urls = S.windows.flatMap(w => w.tabs).filter(t => ids.includes(t.id)).map(t => t.url);
  await browser.tabs.remove(ids);
  S.selected.clear();
  pushUndo({ type: 'bulk', urls });
  await refresh();
}

async function doBulkMove(targetWid) {
  for (const tid of S.selected) {
    await browser.tabs.move(tid, { windowId: targetWid, index: -1 });
  }
  S.selected.clear();
  closeDD();
  await refresh();
}

async function doBulkMoveNewWin() {
  const ids = [...S.selected];
  if (!ids.length) return;
  const newWin = await browser.windows.create({ tabId: ids[0] });
  for (let i = 1; i < ids.length; i++) {
    await browser.tabs.move(ids[i], { windowId: newWin.id, index: -1 });
  }
  S.selected.clear();
  closeDD();
  await refresh();
}

function doClearSel() {
  S.selected.clear();
  document.querySelectorAll('.tab-item.t-selected').forEach(el => el.classList.remove('t-selected'));
  document.querySelectorAll('.tab-cb:checked').forEach(cb => cb.checked = false);
  syncSelBar();
}

// ─────────────────────────────────────────────────────────
// Merge all windows
// ─────────────────────────────────────────────────────────

async function doMoveSearchToNewWin() {
  const tabs = S.windows.flatMap(w => w.tabs).filter(t => match(t, S.query));
  if (!tabs.length) return;
  const newWin = await browser.windows.create({ tabId: tabs[0].id });
  for (let i = 1; i < tabs.length; i++) {
    await browser.tabs.move(tabs[i].id, { windowId: newWin.id, index: -1 });
  }
  S.query = '';
  document.getElementById('search').value = '';
  document.getElementById('btn-move-search').classList.add('hidden');
  await refresh();
}

async function doDomainNewWin(dom) {
  const tabs = S.windows.flatMap(w => w.tabs).filter(t => (domain(t.url) || '(no domain)') === dom);
  if (!tabs.length) return;
  const newWin = await browser.windows.create({ tabId: tabs[0].id });
  for (let i = 1; i < tabs.length; i++) {
    await browser.tabs.move(tabs[i].id, { windowId: newWin.id, index: -1 });
  }
  await refresh();
}

async function doDomainClose(dom) {
  const tabs = S.windows.flatMap(w => w.tabs).filter(t => (domain(t.url) || '(no domain)') === dom);
  if (!tabs.length) return;
  if (!warn(`Close all ${tabs.length} tab${tabs.length !== 1 ? 's' : ''} for ${dom}?`)) return;

  const urls = tabs.map(t => t.url);

  // Remove the card immediately — suppress the auto-refresh that would reshuffle columns
  S.suppressRefresh = true;
  document.querySelector(`.win-card[data-dom="${CSS.escape(dom)}"]`)?.remove();

  await browser.tabs.remove(tabs.map(t => t.id));
  await loadWindows(); // sync state without re-rendering

  // Clear after the 400ms debounce window has passed
  setTimeout(() => { S.suppressRefresh = false; }, 500);

  pushUndo({ type: 'bulk', urls });
}

async function doMergeSelectedWins() {
  if (S.selectedWins.size < 2) { info('Select at least 2 windows to merge.'); return; }
  const ids = [...S.selectedWins];
  const target = S.windows.find(w => ids.includes(w.id) && w.focused)
              || S.windows.find(w => ids.includes(w.id));
  if (!target) return;
  for (const win of S.windows) {
    if (!ids.includes(win.id) || win.id === target.id) continue;
    for (const tab of win.tabs) {
      await browser.tabs.move(tab.id, { windowId: target.id, index: -1 });
    }
  }
  S.selectedWins.clear();
  await refresh();
}

async function doMergeAll() {
  if (S.windows.length <= 1) { info('Only one window open — nothing to merge.'); return; }
  if (!warn(`Merge all ${S.windows.length} windows into one?`)) return;

  // Target: the focused window, or the first one
  const target = S.windows.find(w => w.focused) || S.windows[0];

  for (const win of S.windows) {
    if (win.id === target.id) continue;
    for (const tab of win.tabs) {
      await browser.tabs.move(tab.id, { windowId: target.id, index: -1 });
    }
    // Window closes automatically once empty
  }

  await refresh();
}

// ─────────────────────────────────────────────────────────
// Remove duplicates (across ALL windows)
// ─────────────────────────────────────────────────────────

async function doRemoveDupes() {
  const allTabs = S.windows.flatMap(w => w.tabs);

  // Sort so the active tab and most-recently-accessed copies come first —
  // those are the ones we keep.
  allTabs.sort((a, b) => {
    if (a.active) return -1;
    if (b.active) return  1;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });

  const seen    = new Set();
  const toClose = [];

  for (const tab of allTabs) {
    const key = tab.url;
    if (seen.has(key)) {
      toClose.push(tab.id);
    } else {
      seen.add(key);
    }
  }

  if (toClose.length === 0) { info('No duplicate tabs found.'); return; }

  await browser.tabs.remove(toClose);
  await refresh();
}



async function doUndo() {
  if (!S.undoStack.length) return;
  const entry = S.undoStack.pop();
  syncUndoBtn();
  if (entry.type === 'bulk') {
    await browser.windows.create({ url: entry.urls });
  } else {
    await browser.sessions.restore(entry.sessionId);
  }
  await refresh();
}

// ─────────────────────────────────────────────────────────
// Sessions
// ─────────────────────────────────────────────────────────

async function doSaveSes() {
  const nameEl = document.getElementById('ses-name');
  const name = nameEl.value.trim() || `Session · ${dateFmt(Date.now())}`;
  const ses = {
    id: Date.now().toString(),
    name,
    savedAt: Date.now(),
    windows: S.windows.map(w => ({ tabs: w.tabs.map(t => ({ url: t.url, title: t.title })) })),
  };
  S.sessions.unshift(ses);
  await saveSessions();
  nameEl.value = '';
  renderSessions();
}

async function doRestoreSes(sid) {
  const ses = S.sessions.find(s => s.id === sid);
  if (!ses) return;
  for (const w of ses.windows) {
    if (w.tabs.length) await browser.windows.create({ url: w.tabs.map(t => t.url) });
  }
}

async function doDeleteSes(sid) {
  S.sessions = S.sessions.filter(s => s.id !== sid);
  await saveSessions();
  renderSessions();
}

function doExportSes(sid) {
  const ses = S.sessions.find(s => s.id === sid);
  if (ses) downloadJSON([ses], `session-${ses.name.replace(/\W+/g, '-')}.json`);
}

// ─────────────────────────────────────────────────────────
// Export / Import
// ─────────────────────────────────────────────────────────

function doExportCSV() {
  const header = ['Window', 'Title', 'URL', 'Domain', 'Pinned', 'Suspended', 'Active'];
  const rows   = [header];
  for (const win of S.windows) {
    const label = winLabel(win.id);
    for (const t of win.tabs) {
      rows.push([
        label,
        `"${(t.title  || '').replace(/"/g, '""')}"`,
        `"${(t.url    || '').replace(/"/g, '""')}"`,
        `"${domain(t.url)}"`,
        t.pinned    ? 'Yes' : 'No',
        t.discarded ? 'Yes' : 'No',
        t.active    ? 'Yes' : 'No',
      ]);
    }
  }
  const csv  = rows.map(r => r.join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'), { href: url, download: 'tabs-export.csv' });
  a.click();
  URL.revokeObjectURL(url);
}

function doExportAll() {
  const data = S.windows.map(w => ({
    windowId: w.id,
    focused: w.focused,
    tabs: w.tabs.map(t => ({ title: t.title, url: t.url })),
  }));
  downloadJSON(data, 'windows-export.json');
}

async function doImport(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data)) throw new Error();
    const known = new Set(S.sessions.map(s => s.id));
    let added = 0;
    for (const s of data) {
      if (s.id && s.name && s.windows && !known.has(s.id)) {
        S.sessions.push(s);
        added++;
      }
    }
    if (added) { await saveSessions(); renderSessions(); }
    info(added ? `Imported ${added} session${added !== 1 ? 's' : ''}.` : 'No new sessions found.');
  } catch {
    info('Import failed. File must be a JSON array of sessions exported from Tab Manager.');
  }
}

function downloadJSON(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}

// ─────────────────────────────────────────────────────────
// Event handling (delegation)
// ─────────────────────────────────────────────────────────

document.addEventListener('click', e => {
  // Close floating dropdowns on outside click
  const inDD = e.target.closest('#move-dd, #bulk-dd, #tab-ctx, [data-a="open-move"], [data-a="bulk-move"], #opts-dd, #btn-opts');
  if (!inDD) closeDD();

  // Tab checkbox — handle manually for shift-range selection
  const tabCb = e.target.closest('.tab-cb');
  if (tabCb) {
    e.preventDefault();
    const tid = parseInt(tabCb.dataset.tid);
    const item = tabCb.closest('.tab-item');
    const wid = parseInt(item?.dataset.wid);
    const win = S.windows.find(w => w.id === wid);
    const displayed = win ? win.tabs.filter(t => match(t, S.query)) : [];
    const currentIdx = displayed.findIndex(t => t.id === tid);

    if (e.shiftKey && S.lastTabCheck && S.lastTabCheck.wid === wid) {
      const lo = Math.min(S.lastTabCheck.idx, currentIdx);
      const hi = Math.max(S.lastTabCheck.idx, currentIdx);
      for (let i = lo; i <= hi; i++) {
        if (displayed[i]) S.selected.add(displayed[i].id);
      }
    } else {
      S.selected.has(tid) ? S.selected.delete(tid) : S.selected.add(tid);
      S.lastTabCheck = { wid, idx: currentIdx };
    }

    renderGrid();
    syncSelBar();
    return;
  }

  // Window checkbox — handle manually so we can do shift-range selection
  const winCb = e.target.closest('.win-cb');
  if (winCb) {
    e.preventDefault(); // stop browser toggling checked; we re-render from state
    const wid = parseInt(winCb.dataset.wid);
    const currentIdx = S.windows.findIndex(w => w.id === wid);

    if (e.shiftKey && S.lastWinCheckIdx !== null) {
      // Range: always adds to selection
      const lo = Math.min(S.lastWinCheckIdx, currentIdx);
      const hi = Math.max(S.lastWinCheckIdx, currentIdx);
      for (let i = lo; i <= hi; i++) {
        if (S.windows[i]) S.selectedWins.add(S.windows[i].id);
      }
      // Keep the original anchor so further shift-clicks extend from it
    } else {
      // Normal toggle
      S.selectedWins.has(wid) ? S.selectedWins.delete(wid) : S.selectedWins.add(wid);
      S.lastWinCheckIdx = currentIdx;
    }

    renderGrid();
    syncWinSelBar();
    return;
  }

  const el = e.target.closest('[data-a]');
  if (!el) {
    // Click on a tab item itself → navigate
    const item = e.target.closest('.tab-item');
    if (item && !e.target.closest('.tab-icons') && !e.target.classList.contains('tab-cb')) {
      doGoToTab(parseInt(item.dataset.tid), parseInt(item.dataset.wid));
    }
    return;
  }

  e.stopPropagation();

  const a   = el.dataset.a;
  const tid = el.dataset.tid ? parseInt(el.dataset.tid) : null;
  const wid = el.dataset.wid ? parseInt(el.dataset.wid) : null;
  const sid = el.dataset.sid ?? null;
  const dom = el.dataset.dom ?? null;

  switch (a) {
    // Tab
    case 'close-tab':  doCloseTab(tid); break;
    case 'mute':       doMute(tid, el.dataset.muted === 'true'); break;
    case 'pin':        doTogglePin(tid, el.dataset.pinned === 'true'); break;
    case 'open-move':  showMoveDD(el, tid, wid); break;

    // Domain
    case 'domain-new-win': doDomainNewWin(el.dataset.dom); break;
    case 'domain-close':   doDomainClose(el.dataset.dom);  break;

    // Window
    case 'close-win':  doCloseWin(wid); break;
    case 'sort':       doSort(wid); break;
    case 'suspend':    doSuspend(wid); break;
    case 'sel-win':    doSelWin(wid); break;
    case 'sel-dom':    doSelDom(dom); break;
    case 'save-dom':   doSaveDom(dom); break;
    case 'save-win':   doSaveWin(wid); break;

    // Selection bar
    case 'bulk-move':  showBulkDD(el); break;
    case 'bulk-close': doBulkClose(); break;
    case 'clear-sel':  doClearSel(); break;

    // Sessions panel
    case 'ses-restore': doRestoreSes(sid); break;
    case 'ses-delete':  doDeleteSes(sid); break;
    case 'ses-export':  doExportSes(sid); break;
  }
});

// Tab checkbox changes are handled in the click listener above (for shift-range support).

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeDD();
    document.getElementById('ses-panel').classList.remove('open');
  }
});

// ─────────────────────────────────────────────────────────
// Wire up static buttons
// ─────────────────────────────────────────────────────────

document.getElementById('btn-domain-view').addEventListener('click', () => {
  S.viewMode = S.viewMode === 'domains' ? 'windows' : 'domains';
  document.getElementById('btn-domain-view').classList.toggle('active', S.viewMode === 'domains');
  S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
});
// ── Theme ─────────────────────────────────────────────────
const osDark = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(t) {
  document.body.classList.toggle('light', t === 'light');
}

// On load: honour stored preference, otherwise follow the OS
(async () => {
  const { theme } = await browser.storage.local.get('theme');
  applyTheme(theme || (osDark.matches ? 'dark' : 'light'));
})();

// If the user hasn't made a manual choice, track OS changes live
osDark.addEventListener('change', async e => {
  const { theme } = await browser.storage.local.get('theme');
  if (!theme) applyTheme(e.matches ? 'dark' : 'light');
});

// ── Options dropdown ──────────────────────────────────────
// S.disableWarnings mirrors storage; initialised at load
S.disableWarnings = false;

(async () => {
  const { disableWarnings, showSelf, colWidths } = await browser.storage.local.get(['disableWarnings', 'showSelf', 'colWidths']);
  S.disableWarnings = !!disableWarnings;
  S.showSelf = !!showSelf;
  S.colWidths = colWidths || [];
})();

function warn(msg) { if (!S.disableWarnings) return confirm(msg); return true; }
function info(msg) { if (!S.disableWarnings) alert(msg); }

function addDDItem(dd, label, action, danger) {
  const d = document.createElement('div');
  d.className = 'dd-item';
  if (danger) d.style.color = 'var(--danger)';
  d.textContent = label;
  d.addEventListener('click', () => { closeDD(); action(); });
  dd.appendChild(d);
}

function addDDSep(dd) {
  const s = document.createElement('div'); s.className = 'dd-sep'; dd.appendChild(s);
}

function showOptsDD(anchor) {
  const dd = document.getElementById('opts-dd');
  closeDD();
  dd.innerHTML = '';

  // Theme toggle
  const isLight = document.body.classList.contains('light');
  addDDItem(dd, isLight ? '🌙 Switch to dark' : '☀️ Switch to light', async () => {
    const next = document.body.classList.contains('light') ? 'dark' : 'light';
    applyTheme(next);
    await browser.storage.local.set({ theme: next });
  });

  // Disable warnings toggle (stays open to show updated state — close manually)
  const warnItem = document.createElement('div');
  warnItem.className = 'dd-item';
  warnItem.textContent = `${S.disableWarnings ? '✅' : '☐'} Disable warnings`;
  warnItem.addEventListener('click', async () => {
    S.disableWarnings = !S.disableWarnings;
    await browser.storage.local.set({ disableWarnings: S.disableWarnings });
    closeDD();
  });
  dd.appendChild(warnItem);

  const selfItem = document.createElement('div');
  selfItem.className = 'dd-item';
  selfItem.textContent = `${S.showSelf ? '✅' : '☐'} Show Tab Tidier in results`;
  selfItem.addEventListener('click', async () => {
    S.showSelf = !S.showSelf;
    await browser.storage.local.set({ showSelf: S.showSelf });
    closeDD();
    await refresh();
  });
  dd.appendChild(selfItem);

  addDDItem(dd, '↺ Reset column widths', async () => {
    S.colWidths = [];
    await browser.storage.local.remove('colWidths');
    document.querySelectorAll('.masonry-col').forEach(col => col.style.width = '');
  });

  addDDSep(dd);

  // Import / Export
  addDDItem(dd, '⬇ Export JSON', doExportAll);
  addDDItem(dd, '⬇ Export CSV',  doExportCSV);
  addDDItem(dd, '⬆ Import JSON', () => document.getElementById('file-import').click());

  addDDSep(dd);
  addDDItem(dd, 'ℹ About', showAbout);

  positionDD(dd, anchor);
  dd.classList.remove('hidden');
  S.openDD = dd;
}

document.getElementById('btn-opts').addEventListener('click', e => showOptsDD(e.currentTarget));

// ── About modal ───────────────────────────────────────────

function showAbout() {
  document.getElementById('about-backdrop').classList.remove('hidden');
  document.getElementById('about-modal').classList.remove('hidden');
}

function closeAbout() {
  document.getElementById('about-backdrop').classList.add('hidden');
  document.getElementById('about-modal').classList.add('hidden');
}

document.getElementById('btn-close-about').addEventListener('click', closeAbout);
document.getElementById('about-backdrop').addEventListener('click', closeAbout);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAbout(); }, true);

document.getElementById('btn-merge').addEventListener('click', doMergeAll);
document.getElementById('btn-merge-sel-wins').addEventListener('click', doMergeSelectedWins);
document.getElementById('btn-clear-win-sel').addEventListener('click', () => {
  S.selectedWins.clear();
  S.lastWinCheckIdx = null;
  document.querySelectorAll('.win-card.win-selected').forEach(el => el.classList.remove('win-selected'));
  document.querySelectorAll('.win-cb:checked').forEach(cb => cb.checked = false);
  syncWinSelBar();
});
document.getElementById('btn-sort-all').addEventListener('click', doSortAll);
document.getElementById('btn-dedup').addEventListener('click', doRemoveDupes);
document.getElementById('btn-undo').addEventListener('click', doUndo);
document.getElementById('file-import').addEventListener('change', e => {
  const f = e.target.files[0];
  if (f) { doImport(f); e.target.value = ''; }
});
document.getElementById('btn-sessions').addEventListener('click', () =>
  document.getElementById('ses-panel').classList.toggle('open'));
document.getElementById('btn-close-ses').addEventListener('click', () =>
  document.getElementById('ses-panel').classList.remove('open'));
document.getElementById('btn-save-ses').addEventListener('click', doSaveSes);
document.getElementById('ses-name').addEventListener('keydown', e => { if (e.key === 'Enter') doSaveSes(); });

document.getElementById('btn-search-clear');
document.getElementById('search').addEventListener('input', e => {
  S.query = e.target.value.trim();
  document.getElementById('btn-search-clear').classList.toggle('hidden', !S.query);
  document.getElementById('btn-move-search').classList.toggle('hidden', !S.query);
  S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
});

document.getElementById('btn-search-clear').addEventListener('click', () => {
  const input = document.getElementById('search');
  input.value = '';
  S.query = '';
  document.getElementById('btn-search-clear').classList.add('hidden');
  document.getElementById('btn-move-search').classList.add('hidden');
  S.viewMode === 'domains' ? renderDomainGrid() : renderGrid();
  input.focus();
});
document.getElementById('btn-move-search').addEventListener('click', doMoveSearchToNewWin);

document.getElementById('btn-move-sel').setAttribute('data-a', 'bulk-move');
document.getElementById('btn-close-sel').setAttribute('data-a', 'bulk-close');
document.getElementById('btn-clear-sel').setAttribute('data-a', 'clear-sel');

// ─────────────────────────────────────────────────────────
// Auto-refresh on browser tab / window events
// ─────────────────────────────────────────────────────────

const debouncedRefresh = debounce(() => { if (!S.suppressRefresh) refresh(); }, 400);

browser.tabs.onCreated.addListener(debouncedRefresh);
browser.tabs.onRemoved.addListener(debouncedRefresh);
browser.tabs.onMoved.addListener(debouncedRefresh);
browser.tabs.onAttached.addListener(debouncedRefresh);
browser.tabs.onDetached.addListener(debouncedRefresh);
browser.windows.onCreated.addListener(debouncedRefresh);
browser.windows.onRemoved.addListener(debouncedRefresh);

// Tab title / favicon / mute / audio changes
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.title || changeInfo.favIconUrl || changeInfo.mutedInfo || changeInfo.audible !== undefined) {
    debouncedRefresh();
  }
});

// ─────────────────────────────────────────────────────────
// Init
// ─────────────────────────────────────────────────────────

(async () => {
  await loadWindows();
  await loadSessions();
  await loadWinNames();
  renderAll();
  syncUndoBtn();
})();
