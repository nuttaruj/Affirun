/** content script -> background: one validated product-list response from the page. */
export type CaptureMessage = { type: "capture"; items: unknown[]; listParams: Record<string, string> };
/** background -> side panel (best effort; the panel may be closed). */
export type CapturedMessage = { type: "captured"; added: number; updated: number; skipped: number };
