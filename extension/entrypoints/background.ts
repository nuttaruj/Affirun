import { openDb, upsertProducts } from "../lib/db";
import { createCaptureHandler, wirePanel } from "../lib/sink";

export default defineBackground(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  // Off everywhere by default; switched on per tab only while that tab is on the affiliate site.
  // The url is readable only for hosts we have permission for, so no `tabs` permission is needed.
  void chrome.sidePanel.setOptions({ enabled: false });
  const syncAll = wirePanel({ sidePanel: chrome.sidePanel, store: chrome.storage.session, tabs: chrome.tabs });
  chrome.runtime.onInstalled.addListener(syncAll);
  chrome.runtime.onStartup.addListener(syncAll);
  syncAll();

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
