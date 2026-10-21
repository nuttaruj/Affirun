import { parseCaptureMessage } from "../lib/capture";
import type { CaptureMessage } from "../lib/messages";

// Isolated world on the affiliate page. It forwards validated page captures to the background.
// It holds no key, makes no request to Shopee, and treats every window message as untrusted.
export default defineContentScript({
  matches: ["https://affiliate.shopee.co.th/*"],
  // Same start time as the MAIN script, so a list response that arrives before idle is not lost.
  runAt: "document_start",
  main() {
    window.addEventListener("message", (ev) => {
      const page = parseCaptureMessage(ev, window, window);
      if (!page) return;
      const msg: CaptureMessage = { type: "capture", items: page.items, listParams: page.listParams };
      try {
        void chrome.runtime.sendMessage(msg).catch(() => undefined);
      } catch {
        /* extension reloaded */
      }
    });
  },
});
