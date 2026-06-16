// background.js

const MANAGER_PATH = 'manager.html';

let managerTabId = null;

async function openManager() {
  if (managerTabId !== null) {
    try {
      const tab = await browser.tabs.get(managerTabId);
      await browser.tabs.update(tab.id, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return;
    } catch {
      managerTabId = null; // tab was closed
    }
  }
  const tab = await browser.tabs.create({ url: browser.runtime.getURL(MANAGER_PATH) });
  managerTabId = tab.id;
}

// ── Toolbar badge: live tab count ────────────────────────
async function updateBadge() {
  const managerUrl = browser.runtime.getURL(MANAGER_PATH);
  const allTabs  = await browser.tabs.query({});
  const tabs     = allTabs.filter(t => t.url !== managerUrl);
  const count    = tabs.length;
  const wins     = new Set(tabs.map(t => t.windowId)).size;
  const pinned   = tabs.filter(t => t.pinned).length;
  const suspended = tabs.filter(t => t.discarded).length;

  const text = count > 999 ? '999+' : String(count);
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color: '#7c78a9' });
  browser.browserAction.setBadgeTextColor({ color: '#ffffff' });

  let title = `Tab Tidier — ${count} tab${count !== 1 ? 's' : ''} across ${wins} window${wins !== 1 ? 's' : ''}`;
  if (pinned)    title += ` · ${pinned} pinned`;
  if (suspended) title += ` · ${suspended} suspended`;
  browser.browserAction.setTitle({ title });
}

browser.tabs.onCreated.addListener(updateBadge);
browser.tabs.onRemoved.addListener(tabId => {
  if (tabId === managerTabId) managerTabId = null;
  updateBadge();
});
browser.tabs.onUpdated.addListener((id, change) => {
  if (change.url) updateBadge();
});

// Set badge on startup
updateBadge();

browser.browserAction.onClicked.addListener(openManager);
