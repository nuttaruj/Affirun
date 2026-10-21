import { openDb, upsertProducts } from "../lib/db";
import { createCaptureHandler, syncPanelForTab } from "../lib/sink";

export default defineBackground(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  // Off everywhere by default; switched on per tab only while that tab is on the affiliate site.
  // The url is readable only for hosts we have permission for, so no `tabs` permission is needed.
  void chrome.sidePanel.setOptions({ enabled: false });
  const sync = (tabId: number, url: string | undefined) => void syncPanelForTab(chrome.sidePanel, tabId, url).catch(() => undefined);
  const syncAll = () =>
    void chrome.tabs.query({}).then((tabs) => {
      for (const t of tabs) if (t.id !== undefined) sync(t.id, t.url);
    });
  chrome.runtime.onInstalled.addListener(syncAll);
  chrome.runtime.onStartup.addListener(syncAll);
  syncAll();
  chrome.tabs.onUpdated.addListener((tabId, _change, tab) => sync(tabId, tab.url));
  chrome.tabs.onActivated.addListener(({ tabId }) => void chrome.tabs.get(tabId).then((t) => sync(tabId, t.url), () => undefined));

  const handle = createCaptureHandler({
    selfId: chrome.runtime.id,
    save: async (products, now) => upsertProducts(await openDb(), products, now),
    notify: (m) => chrome.runtime.sendMessage(m),
    store: chrome.storage.session,
  });
  chrome.runtime.onMessage.addListener((msg, sender) => {
    void handle(msg, sender).catch(() => undefined);
    return false;
  });
});
