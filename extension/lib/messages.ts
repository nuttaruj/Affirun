/** content script -> background: one validated product-list response from the page. */
export type CaptureMessage = { type: "capture"; items: unknown[]; listParams: Record<string, string> };
/** background -> side panel (best effort; the panel may be closed). */
export type CapturedMessage = {
  type: "captured";
  added: number;
  updated: number;
  skipped: number;
  /** The affiliate tab the response came from, the per-tab batch counter, and the products in that batch. */
  tabId: number;
  batchId: number;
  itemIds: string[];
};
