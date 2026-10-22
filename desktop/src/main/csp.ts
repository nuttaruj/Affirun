import type { Session } from "electron";

/**
 * Dev only: the built renderer carries a CSP meta tag, but the dev server needs inline scripts (React refresh) and a websocket.
 * This answers the Affirun window's own responses (default session) with a policy that allows just that.
 * The embedded browser tabs use their own persist: partitions, so none of their traffic is touched.
 */
export const DEV_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://*.susercontent.com; media-src blob:; connect-src 'self' ws://localhost:* http://localhost:*";

export function applyDevCsp(defaultSession: Session): void {
  defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [DEV_CSP] } });
  });
}
