import { openDb, upsertProducts } from "../lib/db";
import { createCaptureHandler } from "../lib/sink";

export default defineBackground(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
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
