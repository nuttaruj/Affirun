import { installCapture } from "../lib/capture";

// Runs in the page's own (MAIN) world so it sees the same fetch/XHR the page uses.
// It only observes responses the page already received; it sends no request of its own.
export default defineContentScript({
  matches: ["https://affiliate.shopee.co.th/*"],
  world: "MAIN",
  runAt: "document_start",
  main() {
    try {
      installCapture(window);
    } catch {
      /* never affect the page */
    }
  },
});
