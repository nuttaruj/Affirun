import { describe, expect, it, vi } from "vitest";
import captureSrc from "../lib/capture.ts?raw";
import captureEntrySrc from "../entrypoints/capture.content.ts?raw";
import isolatedEntrySrc from "../entrypoints/content.ts?raw";
import { MAX_BODY_CHARS, MAX_ITEMS, SHOPEE_ORIGIN, installCapture, isListUrl, parseCaptureMessage, type CaptureTarget } from "../lib/capture";

const LIST = `${SHOPEE_ORIGIN}/api/v3/offer/product/list?list_type=3&match_id=100630&page_offset=20&page_limit=20&secret=x`;
const okBody = JSON.stringify({ code: 0, data: { list: [{ item_id: 1 }] } });

function fakeWin(fetchImpl?: (...a: unknown[]) => Promise<Response>) {
  const postMessage = vi.fn();
  const calls: unknown[][] = [];
  const orig = vi.fn(async (...a: unknown[]) => {
    calls.push(a);
    return (fetchImpl ?? (async () => new Response(okBody, { status: 200, headers: { "x-a": "1" } })))(...a);
  });
  class XHR {
    status = 200;
    responseType = "";
    responseText = okBody;
    listeners: Record<string, (() => void)[]> = {};
    openArgs: unknown[] = [];
    open(...a: unknown[]) {
      this.openArgs = a;
      return "orig-open-result";
    }
    addEventListener(t: string, f: () => void) {
      (this.listeners[t] ??= []).push(f);
    }
    fire() {
      this.listeners.load?.forEach((f) => f());
    }
  }
  const win = { fetch: orig as unknown as typeof fetch, XMLHttpRequest: XHR as unknown as { prototype: XMLHttpRequest }, location: { origin: SHOPEE_ORIGIN, href: `${SHOPEE_ORIGIN}/offer/product_offer` }, postMessage } satisfies CaptureTarget;
  return { win, orig, calls, postMessage, XHR };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("MAIN wrapper: fetch", () => {
  it("passes identical arguments, returns the original promise, and posts a copy of a 200 list response", async () => {
    const { win, orig, calls, postMessage } = fakeWin();
    installCapture(win);
    expect(win.fetch).not.toBe(orig);
    const init = { credentials: "include", headers: { "af-ac-enc-dat": "sig" } } as RequestInit;
    const p = win.fetch(LIST, init);
    expect(calls[0]?.[0]).toBe(LIST);
    expect(calls[0]?.[1]).toBe(init);
    expect(calls[0]).toHaveLength(2);
    const res = await p;
    expect(res.status).toBe(200);
    expect(res.headers.get("x-a")).toBe("1");
    expect(await res.text()).toBe(okBody); // body still unread by us
    await flush();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ source: "affirun-capture", v: 1, url: LIST, body: okBody }, SHOPEE_ORIGIN);
    expect(orig).toHaveBeenCalledOnce(); // never sends its own request
  });

  it("does not post other URLs, other origins or non-200", async () => {
    const { win, postMessage } = fakeWin();
    installCapture(win);
    await win.fetch(`${SHOPEE_ORIGIN}/api/v3/other`);
    await win.fetch("https://evil.example/api/v3/offer/product/list");
    await win.fetch(new Request(`${SHOPEE_ORIGIN}/api/v3/offer/product/list/x`));
    const bad = fakeWin(async () => new Response("{}", { status: 403 }));
    installCapture(bad.win);
    await bad.win.fetch(LIST);
    await flush();
    expect(postMessage).not.toHaveBeenCalled();
    expect(bad.postMessage).not.toHaveBeenCalled();
  });

  it("accepts Request and URL inputs, relative URLs", async () => {
    const { win, postMessage } = fakeWin();
    installCapture(win);
    await win.fetch(new Request(LIST));
    await win.fetch(new URL(LIST));
    await win.fetch("/api/v3/offer/product/list?page_offset=0");
    await flush();
    expect(postMessage).toHaveBeenCalledTimes(3);
  });

  it("swallows errors in the wrapper and keeps the page's own rejection", async () => {
    const { win, postMessage } = fakeWin();
    postMessage.mockImplementation(() => {
      throw new Error("boom");
    });
    installCapture(win);
    await expect(win.fetch(LIST)).resolves.toBeInstanceOf(Response);
    await flush();
    const rej = fakeWin(async () => {
      throw new TypeError("network");
    });
    installCapture(rej.win);
    await expect(rej.win.fetch(LIST)).rejects.toThrow("network");
    // weird input never throws out of the wrapper
    await expect(win.fetch({} as unknown as string)).resolves.toBeInstanceOf(Response);
  });

  it("does not post an oversize body", async () => {
    const big = fakeWin(async () => new Response("x".repeat(MAX_BODY_CHARS + 1), { status: 200 }));
    installCapture(big.win);
    await big.win.fetch(LIST);
    await flush();
    expect(big.postMessage).not.toHaveBeenCalled();
  });

  it("installs nothing off the affiliate origin", () => {
    const { win, orig } = fakeWin();
    win.location = { origin: "https://evil.example", href: "https://evil.example/" };
    installCapture(win);
    expect(win.fetch).toBe(orig);
  });
});

describe("MAIN wrapper: XHR", () => {
  it("open passes args through and returns the original result; load posts responseText", () => {
    const { win, postMessage, XHR } = fakeWin();
    installCapture(win);
    const x = new XHR();
    const args = ["GET", LIST, true];
    expect((x as unknown as XMLHttpRequest).open(...(args as [string, string, boolean]))).toBe("orig-open-result");
    expect(x.openArgs).toEqual(args);
    x.fire();
    expect(postMessage).toHaveBeenCalledWith({ source: "affirun-capture", v: 1, url: LIST, body: okBody }, SHOPEE_ORIGIN);
  });

  it("ignores other URLs, non-200, non-text responseType, and a throwing responseText", () => {
    const { win, postMessage, XHR } = fakeWin();
    installCapture(win);
    const a = new XHR();
    (a as unknown as XMLHttpRequest).open("GET", `${SHOPEE_ORIGIN}/api/other`);
    a.fire();
    const b = new XHR();
    b.status = 500;
    (b as unknown as XMLHttpRequest).open("GET", LIST);
    b.fire();
    const c = new XHR();
    c.responseType = "blob";
    (c as unknown as XMLHttpRequest).open("GET", LIST);
    c.fire();
    const d = new XHR();
    Object.defineProperty(d, "responseText", { get: () => { throw new Error("x"); } });
    (d as unknown as XMLHttpRequest).open("GET", LIST);
    expect(() => d.fire()).not.toThrow();
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("XHR reuse", () => {
  it("a reused XHR posts once, and not at all after reopening a different URL", () => {
    const { win, postMessage, XHR } = fakeWin();
    installCapture(win);
    const x = new XHR();
    const o = x as unknown as XMLHttpRequest;
    o.open("GET", LIST);
    o.open("GET", LIST);
    x.fire();
    expect(postMessage).toHaveBeenCalledOnce();
    o.open("GET", LIST);
    o.open("GET", `${SHOPEE_ORIGIN}/api/other`);
    x.fire();
    expect(postMessage).toHaveBeenCalledOnce();
  });
});

describe("content scripts hold no keys and send no requests", () => {
  const files: [string, string][] = [["entrypoints/capture.content.ts", captureEntrySrc], ["entrypoints/content.ts", isolatedEntrySrc], ["lib/capture.ts", captureSrc]];
  it.each(files)("%s", (_f, src) => {
    expect(src).not.toMatch(/settings|gemini|openrouter|chrome\.storage|apiKey|AIza|sk-or/i);
    expect(src).not.toMatch(/(^|[^.\w])fetch\(|new XMLHttpRequest|sendBeacon|WebSocket/);
  });
});

describe("isListUrl", () => {
  it("matches only the list path on the affiliate origin", () => {
    expect(isListUrl(LIST)).toBe(true);
    expect(isListUrl("https://affiliate.shopee.co.th.evil.example/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("http://affiliate.shopee.co.th/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("not a url\u0000", "bad")).toBe(false);
  });
});

describe("ISOLATED guard", () => {
  const self = {};
  const win = { location: { origin: SHOPEE_ORIGIN } };
  const good = { source: "affirun-capture", v: 1, url: LIST, body: okBody };
  const ev = (over: Record<string, unknown> = {}, data: unknown = good) => ({ source: self, origin: SHOPEE_ORIGIN, data, ...over });

  it("accepts a valid message and extracts only known list params", () => {
    expect(parseCaptureMessage(ev(), win, self)).toEqual({ items: [{ item_id: 1 }], listParams: { list_type: "3", match_id: "100630", page_offset: "20", page_limit: "20" } });
  });
  it("drops wrong source window, origin, marker, version", () => {
    expect(parseCaptureMessage(ev({ source: {} }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({ origin: "https://evil.example" }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, source: "x" }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, v: 2 }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, null), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, "str"), win, self)).toBeNull();
  });
  it("drops a list longer than MAX_ITEMS", () => {
    const body = JSON.stringify({ code: 0, data: { list: new Array(MAX_ITEMS + 1).fill({}) } });
    expect(parseCaptureMessage(ev({}, { ...good, body }), win, self)).toBeNull();
  });
  it("drops a foreign URL, oversize body, bad JSON, code!=0, missing or non-array list", () => {
    expect(parseCaptureMessage(ev({}, { ...good, url: "https://evil.example/api/v3/offer/product/list" }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: " ".repeat(MAX_BODY_CHARS + 1) }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: "{nope" }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: JSON.stringify({ code: 1, data: { list: [] } }) }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: JSON.stringify({ code: 0, data: {} }) }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: JSON.stringify({ code: 0, data: { list: {} } }) }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: "null" }), win, self)).toBeNull();
    expect(parseCaptureMessage(ev({}, { ...good, body: 5 }), win, self)).toBeNull();
  });
});
