import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|html)$/.test(n) ? [p] : [];
  });
}

/** Comments are prose, not behavior. A `//` inside a string (https://...) is not preceded by whitespace, so it stays. */
export const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const sources = files(SRC).map((p) => ({ path: relative(SRC, p), text: stripComments(readFileSync(p, "utf8")) }));
const sourceOf = (path: string) => sources.find((s) => s.path === path)!.text;

/** Anything that can put a request on the wire from app code. Page navigation (loadURL) is the user's browser, not app code. */
const NETWORK_CALL = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|net\.request|net\.fetch|https?\.(request|get)|axios|got|undici|downloadURL)\b\s*[.(]?/;
const SHOPEE_HOST = /shopee|susercontent/i;
/** Anything that alters the page or how the browser presents itself. `webRequest` is allowed in csp.ts only, checked below. */
const PAGE_TAMPERING = /executeJavaScript|executeJavaScriptInIsolatedWorld|insertCSS|webFrame|setUserAgent|userAgent|webRequest|onBeforeSendHeaders|onBeforeRequest|Fetch\.enable|Fetch\.fulfill|Runtime\.evaluate|Page\.addScriptToEvaluateOnNewDocument|setSpoof|navigator\.webdriver/i;

describe("source rules", () => {
  it("scans real files", () => {
    expect(sources.length).toBeGreaterThan(8);
  });

  it("has no fetch or other network call to a Shopee domain", () => {
    const bad = sources.filter((s) => NETWORK_CALL.test(s.text) && SHOPEE_HOST.test(s.text)).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  it("has no network call at all in M1 (the app only reads what the page loaded)", () => {
    const bad = sources.filter((s) => NETWORK_CALL.test(s.text)).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  it("the grep itself catches a fetch to Shopee", () => {
    const sample = 'await fetch("https://affiliate.shopee.co.th/api/v3/offer/product/list")';
    expect(NETWORK_CALL.test(stripComments(sample)) && SHOPEE_HOST.test(sample)).toBe(true);
    expect(NETWORK_CALL.test('net.request({ url: "https://shopee.co.th" })')).toBe(true);
  });

  it("ignores comments but not code on the same line", () => {
    expect(stripComments("// we never fetch( anything\nconst a = 1;")).not.toMatch(NETWORK_CALL);
    expect(stripComments("/* fetch( */ const a = 1;")).not.toMatch(NETWORK_CALL);
    expect(stripComments("const a = 1; // ok\nfetch(x)")).toMatch(NETWORK_CALL);
    expect(stripComments('fetch("https://x.test") // note')).toMatch(NETWORK_CALL);
  });

  it("never modifies the page or fakes the user agent", () => {
    const bad = sources.filter((s) => s.path !== "main/csp.ts" && PAGE_TAMPERING.test(s.text)).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  it("csp.ts only sets response headers on the default session", () => {
    const csp = sourceOf("main/csp.ts");
    expect(csp).toContain("onHeadersReceived");
    expect(csp.replace(/webRequest\.onHeadersReceived/g, "")).not.toMatch(/webRequest|onBeforeSendHeaders|onBeforeRequest/);
    const index = sourceOf("main/index.ts");
    expect(index).toMatch(/applyDevCsp\(session\.defaultSession\)/);
    expect(index).toMatch(/denyPermissions\(session\.defaultSession\)/);
  });

  it("gives external pages no preload and the sandbox on, and the Affirun window no external URL", () => {
    const browser = sourceOf("main/browser.ts");
    expect(browser).toContain("sandbox: true");
    expect(browser).toContain("contextIsolation: true");
    expect(browser).toContain("nodeIntegration: false");
    expect(browser).not.toContain("preload");
    expect(sourceOf("renderer/index.html")).not.toMatch(/https?:\/\//);
  });

  it("external tabs deny permissions, and navigate and redirect over https only", () => {
    const browser = sourceOf("main/browser.ts");
    expect(browser).toContain("setPermissionRequestHandler");
    expect(browser).toContain("setPermissionCheckHandler");
    expect(browser).toMatch(/denyPermissions\(ses\)/);
    expect(browser).toContain('wc.on("will-navigate"');
    expect(browser).toContain('wc.on("will-redirect"');
    expect(browser).not.toMatch(/https\?/);
  });

  it("logout goes through logoutPlatform, which uses partitionFor", () => {
    expect(sourceOf("main/browser.ts")).toContain("logoutPlatform(");
    expect(sourceOf("main/logout.ts")).toContain("partitionFor(platform)");
  });

  it("the product file is written 0600 and fsynced before the rename", () => {
    const f = sourceOf("main/fileStore.ts");
    expect(f).toContain("0o600");
    expect(f.indexOf(".sync()")).toBeGreaterThan(-1);
    expect(f.indexOf(".sync()")).toBeLessThan(f.indexOf("rename("));
  });
});
