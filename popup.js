// popup.js — Tab Tidier

const $ = id => document.getElementById(id);

// ── Helpers ──────────────────────────────────────────────

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '\uffff'; // Sort unknown URLs to the end
  }
}

function setFeedback(msg, type = 'success') {
  const el = $('feedback');
  el.textContent = msg;
  el.className = 'feedback ' + type;
}

function getDays() {
  const v = parseInt($('days-input').value);
  return isNaN(v) || v < 1 ? 7 : v;
}

// ── Stats ────────────────────────────────────────────────

async function refreshStats() {
  const tabs = await browser.tabs.query({ currentWindow: true });

  $('stat-total').textContent = tabs.length;

  // Duplicate count: for each URL that appears N times, N-1 are dupes
  const urlCount = {};
  for (const tab of tabs) {
    urlCount[tab.url] = (urlCount[tab.url] || 0) + 1;
  }
  const dupes = Object.values(urlCount)
    .reduce((sum, n) => sum + (n > 1 ? n - 1 : 0), 0);
  $('stat-dupes').textContent = dupes;

  // Old tabs: non-active, non-pinned, not accessed within N days
  const cutoff = Date.now() - getDays() * 86_400_000;
  const old = tabs.filter(t =>
    !t.active && !t.pinned && t.lastAccessed && t.lastAccessed < cutoff
  ).length;
  $('stat-old').textContent = old;
}

// ── Actions ──────────────────────────────────────────────

async function closeDuplicates() {
  const tabs = await browser.tabs.query({ currentWindow: true });

  // Sort so the active tab and most recently accessed copies come first
  tabs.sort((a, b) => {
    if (a.active) return -1;
    if (b.active) return  1;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });

  const seen = new Set();
  const toClose = [];

  for (const tab of tabs) {
    if (seen.has(tab.url)) {
      toClose.push(tab.id);
    } else {
      seen.add(tab.url);
    }
  }

  if (toClose.length === 0) {
    setFeedback('No duplicate tabs found.');
    return;
  }

  await browser.tabs.remove(toClose);
  setFeedback(`Closed ${toClose.length} duplicate${toClose.length !== 1 ? 's' : ''}.`);
  await refreshStats();
}

async function sortByDomain() {
  const tabs = await browser.tabs.query({ currentWindow: true });

  const sorted = [...tabs].sort((a, b) => {
    const da = getDomain(a.url);
    const db = getDomain(b.url);
    if (da < db) return -1;
    if (da > db) return  1;
    return a.index - b.index; // Stable within the same domain
  });

  for (let i = 0; i < sorted.length; i++) {
    await browser.tabs.move(sorted[i].id, { index: i });
  }

  setFeedback(`Sorted ${tabs.length} tabs by domain.`);
}

async function closeOldTabs() {
  const days   = getDays();
  const cutoff = Date.now() - days * 86_400_000;
  const tabs   = await browser.tabs.query({ currentWindow: true });

  const toClose = tabs
    .filter(t => !t.active && !t.pinned && t.lastAccessed && t.lastAccessed < cutoff)
    .map(t => t.id);

  if (toClose.length === 0) {
    setFeedback(`No tabs idle for ${days}+ days.`);
    return;
  }

  await browser.tabs.remove(toClose);
  setFeedback(`Closed ${toClose.length} tab${toClose.length !== 1 ? 's' : ''} (${days}+ days idle).`);
  await refreshStats();
}

// Two-click confirmation so you can't nuke everything by accident
let closeAllPending = false;
let closeAllTimer   = null;

async function closeAllTabs() {
  const btn = $('btn-all');

  if (!closeAllPending) {
    closeAllPending = true;
    btn.textContent = '⚠️  Click again to confirm';
    btn.classList.add('pending');
    closeAllTimer = setTimeout(() => {
      closeAllPending = false;
      btn.innerHTML = '<span>✕</span> Close all tabs';
      btn.classList.remove('pending');
    }, 3000);
    return;
  }

  // Second click — execute
  clearTimeout(closeAllTimer);
  closeAllPending = false;
  btn.innerHTML = '<span>✕</span> Close all tabs';
  btn.classList.remove('pending');

  const tabs  = await browser.tabs.query({ currentWindow: true, pinned: false });
  const count = tabs.length;

  // Open a blank tab first so the window doesn't close mid-sweep
  await browser.tabs.create({ url: 'about:newtab', active: true });
  await browser.tabs.remove(tabs.map(t => t.id));

  setFeedback(`Closed ${count} tab${count !== 1 ? 's' : ''}.`);
  await refreshStats();
}

// ── Init ─────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  refreshStats();

  $('days-input').addEventListener('input', refreshStats);
  $('btn-dupes').addEventListener('click', closeDuplicates);
  $('btn-sort').addEventListener('click', sortByDomain);
  $('btn-old').addEventListener('click', closeOldTabs);
  $('btn-all').addEventListener('click', closeAllTabs);
});
