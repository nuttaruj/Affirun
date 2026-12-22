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
const NETWORK_CALL = /(?<!typeof\s)\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|net\.request|net\.fetch|https?\.(request|get)|axios|got|undici|downloadURL)\b\s*[.(]/;
/** The one file that may call fetch: it only ever sends to a host its caller proved is the provider host (see the http tests). */
const NETWORK_FILES = ["core/http/core.ts"];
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

  it("makes network calls from core/http/core.ts only (the provider clients), never from main, preload or renderer", () => {
    const bad = sources.filter((s) => NETWORK_CALL.test(s.text) && !NETWORK_FILES.includes(s.path)).map((s) => s.path);
    expect(bad).toEqual([]);
    expect(sourceOf("core/http/core.ts")).toMatch(NETWORK_CALL);
  });

  it("only the Gemini and OpenRouter clients build an http client, each pinned to its own host", () => {
    const users = sources.filter((s) => /\bcreateHttp\s*\(/.test(s.text)).map((s) => s.path).sort();
    expect(users).toEqual(["core/gemini/http.ts", "core/http/core.ts", "core/openrouter/http.ts"]);
    expect(sourceOf("core/gemini/http.ts")).toContain("isKeyHost: isGeminiHost");
    expect(sourceOf("core/openrouter/http.ts")).toContain("isKeyHost: isOpenRouterHost");
  });

  it("the renderer never imports the provider clients, the engine, the controller or the key store", () => {
    const renderer = sources.filter((s) => s.path.startsWith("renderer/"));
    expect(renderer.length).toBeGreaterThan(3);
    const valueImports = (text: string) => text.split("\n").filter((l) => /^import /.test(l) && !/^import type /.test(l)).join("\n");
    const bad = renderer.filter((s) => /from\s+["'][^"']*(\/http\/|gemini\/(http|video|chat|keytest)|openrouter\/http|clip\/run|clip\/controller|\/keys)["']/.test(valueImports(s.text))).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  it("keys.json is touched only by the app wiring, and KeyStore stores ciphertext only", () => {
    const users = sources.filter((s) => /keys\.json/.test(s.text)).map((s) => s.path);
    expect(users).toEqual(["main/index.ts"]);
    expect(sourceOf("main/keys.ts")).not.toMatch(/writeFile|nodeFileIO/);
    expect(sourceOf("main/keys.ts")).toContain("encrypt(key)");
  });

  it("pictures: the only Shopee host the app may fetch is *.susercontent.com, checked before the request and sent through getBytes", () => {
    const images = sourceOf("core/images.ts");
    expect(images.indexOf("isShopeeImageUrl(url)")).toBeGreaterThan(-1);
    expect(images.indexOf("isShopeeImageUrl(url)")).toBeLessThan(images.indexOf("getBytes("));
    expect(sourceOf("core/research/shopee.ts")).toMatch(/hostname\.endsWith\("\.susercontent\.com"\)/);
    expect(sourceOf("core/http/core.ts")).not.toMatch(/shopee|susercontent/i);
    // every file that names a Shopee host and touches the wire is one of the two reviewed ones
    const names = sources.filter((s) => SHOPEE_HOST.test(s.text) && /\b(getBytes|createImageSource)\b/.test(s.text)).map((s) => s.path).sort();
    expect(names).toEqual(["core/images.ts", "main/index.ts"]);
    expect(sources.some((s) => /affiliate\.shopee|shopee\.co\.th/i.test(s.text) && /\bgetBytes\b/.test(s.text))).toBe(false);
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
    // scanDriver.ts may run executeJavaScript (to press the page's own next button); csp.ts may use webRequest.
    const allowJs = (s: { path: string; text: string }) => (s.path === "main/scanDriver.ts" ? s.text.replace(/\bexecuteJavaScript\b/g, "") : s.text);
    const bad = sources.filter((s) => s.path !== "main/csp.ts" && PAGE_TAMPERING.test(allowJs(s))).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  it("executeJavaScript is used by the scan driver only, which sends no request", () => {
    const users = sources.filter((s) => /\bexecuteJavaScript\b/.test(s.text)).map((s) => s.path);
    expect(users).toEqual(["main/scanDriver.ts"]);
    expect(sourceOf("main/scanDriver.ts")).not.toMatch(NETWORK_CALL);
    expect(sourceOf("main/scan.ts")).not.toMatch(NETWORK_CALL);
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

  it("every IPC handler checks the sender, and every pull channel has a handler", () => {
    const index = sourceOf("main/index.ts");
    const lines = index.split("\n");
    lines.forEach((l, i) => {
      if (/ipcMain\.handle\(/.test(l)) expect(lines.slice(i, i + 4).join("\n"), `line ${i + 1}`).toMatch(/trusted\(e\)/);
    });
    const channels = [...sourceOf("core/ipc.ts").matchAll(/^\s+(\w+): "[a-zA-Z]+:[a-zA-Z]+",?$/gm)].map((m) => m[1]!);
    expect(channels.length).toBeGreaterThan(20);
    // main pushes these; the renderer never calls them
    const pushed = ["productsChanged", "tabsState", "clipsChanged", "overlayRequest", "scanState", "autopilotChanged"];
    for (const name of channels.filter((c) => !pushed.includes(c))) expect(index, name).toContain(`CH.${name}`);
  });

  it("the paid-send flag is set in the clip controller only", () => {
    const users = sources.filter((s) => /\bconfirm:\s*true\b/.test(s.text)).map((s) => s.path);
    expect(users).toEqual(["core/clip/controller.ts"]);
  });

  it("the clip files go under userData/clips with the agreed names", () => {
    const f = sourceOf("main/clips.ts");
    expect(f).toContain('`${jobId}.mp4`');
    expect(f).toContain('`${jobId}.overlay.mp4`');
    expect(f).toContain('`${jobId}.json`');
  });
});
