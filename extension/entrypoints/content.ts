import { collect } from "../lib/collector";
import type { CollectRequest, CollectResponse, PageMessage, PageReply } from "../lib/messages";

// Runs on the affiliate page with the owner's session. It never touches cookies, the backend URL or the token;
// each page of raw items goes to the side panel, which is the only part that talks to the backend.
export default defineContentScript({
  matches: ["https://affiliate.shopee.co.th/*"],
  main() {
    let running: AbortController | null = null;
    chrome.runtime.onMessage.addListener((msg: CollectRequest | { type: "affirun:cancel" }, sender, sendResponse: (r: CollectResponse) => void) => {
      if (sender.id !== chrome.runtime.id) return false;
      if (msg?.type === "affirun:cancel") {
        running?.abort();
        return false;
      }
      if (msg?.type !== "affirun:collect") return false;
      if (running) {
        sendResponse({ ok: false, error: "already running" });
        return false;
      }
      const ctl = new AbortController();
      running = ctl;
      collect({
        catId: msg.catId,
        pages: msg.pages,
        signal: ctl.signal,
        onPage: async (items, page) => {
          const m: PageMessage = { type: "affirun:page", page, total: msg.pages, items };
          try {
            const reply = (await chrome.runtime.sendMessage(m)) as PageReply | undefined;
            return reply?.ok === true;
          } catch {
            return false;
          }
        },
      }).then(
        (result) => sendResponse({ ok: true, result: { ...result, items: [] } }),
        () => sendResponse({ ok: false, error: "collect failed" }),
      ).finally(() => {
        running = null;
      });
      return true;
    });
  },
});
