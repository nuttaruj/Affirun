import { describe, expect, it, vi } from "vitest";
import { MAX_PAGES, buildUrl, clampPages, collect, delayMs } from "../lib/collector";

const FAKE = "https://shopee.test";
const page = (n: number) => Array.from({ length: n }, (_, i) => ({ item_id: i + 1 }));
const jsonRes = (body: unknown, init: { status?: number; url?: string; redirected?: boolean } = {}) =>
  ({
    status: init.status ?? 200,
    url: init.url ?? `${FAKE}/api/v3/offer/product/list`,
    redirected: init.redirected ?? false,
    json: async () => body,
  }) as unknown as Response;
const ok = (n = 20) => jsonRes({ code: 0, msg: "success", data: { list: page(n) } });

function seq(...rs: Array<Response | Error>) {
  const f = vi.fn(async () => {
    const r = rs.shift();
    if (!r) throw new Error("unexpected extra fetch");
    if (r instanceof Error) throw r;
    return r;
  });
  return f as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("buildUrl", () => {
  it("all categories", () => {
    const u = new URL(buildUrl(null, 0));
    expect(u.pathname).toBe("/api/v3/offer/product/list");
    expect(Object.fromEntries(u.searchParams)).toEqual({ list_type: "0", sort_type: "1", page_offset: "0", page_limit: "20", client_type: "1" });
  });
  it("category and offset", () => {
    const u = new URL(buildUrl(100630, 2));
    expect(Object.fromEntries(u.searchParams)).toEqual({ list_type: "3", match_type: "2", match_id: "100630", page_offset: "40", page_limit: "20", client_type: "1" });
  });
});

describe("collect", () => {
  it("paginates default 5 pages with credentials include and random 2-5s delays (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const f = seq(ok(), ok(), ok(), ok(), ok());
      let done = false;
      const p = collect({ catId: null, fetchImpl: f, random: () => 0 }).then((r) => ((done = true), r));
      await vi.advanceTimersByTimeAsync(0);
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3 * 2000);
      const r = await p;
      expect(done).toBe(true);
      expect(r).toMatchObject({ stopped: "done", pages: 5 });
      expect(r.items).toHaveLength(100);
      const calls = f.mock.calls as unknown as [string, RequestInit][];
      expect(calls.map((c) => new URL(c[0]).searchParams.get("page_offset"))).toEqual(["0", "20", "40", "60", "80"]);
      expect(calls.every((c) => c[1].credentials === "include")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delay stays within 2000..5000", () => {
    expect(delayMs(() => 0)).toBe(2000);
    expect(delayMs(() => 1)).toBe(5000);
    expect(delayMs(() => 0.5)).toBe(3500);
  });

  it("uses injected sleep with the computed delay between pages only", async () => {
    const sleep = vi.fn(async () => {});
    await collect({ catId: 1, pages: 3, fetchImpl: seq(ok(), ok(), ok()), sleep, random: () => 0.5 });
    expect(sleep.mock.calls).toEqual([[3500], [3500]]);
  });

  const cases: Array<[string, Response | Error, string]> = [
    ["non-200", jsonRes({}, { status: 403 }), "http"],
    ["non-JSON", { status: 200, url: FAKE, redirected: false, json: async () => { throw new SyntaxError("x"); } } as unknown as Response, "not-json"],
    ["code != 0", jsonRes({ code: 90309999, data: {} }), "api-code"],
    ["empty list", jsonRes({ code: 0, data: { list: [] } }), "empty"],
    ["missing list", jsonRes({ code: 0, data: {} }), "empty"],
    ["login redirect", jsonRes({ code: 0, data: { list: page(1) } }, { redirected: true, url: "https://shopee.test/buyer/login?next=x" }), "login-redirect"],
    ["captcha redirect", jsonRes({}, { redirected: true, url: "https://shopee.test/verify/captcha" }), "login-redirect"],
    ["network error", new TypeError("fail"), "network"],
  ];
  it.each(cases)("stops on %s without retry", async (_n, res, reason) => {
    const f = seq(res, ok());
    const sleep = vi.fn(async () => {});
    const r = await collect({ catId: null, fetchImpl: f, sleep });
    expect(r.stopped).toBe(reason);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.items).toHaveLength(0);
  });

  it("keeps earlier pages when a later page fails", async () => {
    const f = seq(ok(), jsonRes({ code: 5 }));
    const r = await collect({ catId: null, fetchImpl: f, sleep: async () => {} });
    expect(r).toMatchObject({ stopped: "api-code", pages: 1, detail: "5" });
    expect(r.items).toHaveLength(20);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("clamps pages to 1..20 and rejects non-finite values", async () => {
    expect(clampPages(500)).toBe(MAX_PAGES);
    expect(clampPages(0)).toBe(1);
    expect(clampPages(-3)).toBe(1);
    expect(clampPages(2.9)).toBe(2);
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => clampPages(bad)).toThrow(RangeError);
      await expect(collect({ catId: null, pages: bad, fetchImpl: seq() })).rejects.toThrow(RangeError);
    }
    const f = seq(...Array.from({ length: 20 }, () => ok(1)));
    const r = await collect({ catId: null, pages: 500, fetchImpl: f, sleep: async () => {} });
    expect(r.pages).toBe(20);
    expect(f).toHaveBeenCalledTimes(20);
  });

  it("stops between pages when the signal aborts, before the next fetch", async () => {
    const ctl = new AbortController();
    const f = seq(ok(), ok());
    const r = await collect({ catId: null, pages: 5, fetchImpl: f, sleep: async () => ctl.abort(), signal: ctl.signal });
    expect(r).toMatchObject({ stopped: "cancelled", pages: 1 });
    expect(f).toHaveBeenCalledTimes(1);
    const pre = new AbortController();
    pre.abort();
    expect((await collect({ catId: null, fetchImpl: seq(), signal: pre.signal })).stopped).toBe("cancelled");
  });

  it("hands each page to onPage and stops when it resolves false", async () => {
    const seen: number[] = [];
    const f = seq(ok(3), ok(3), ok(3));
    const r = await collect({
      catId: null,
      pages: 5,
      fetchImpl: f,
      sleep: async () => {},
      onPage: async (items, page) => {
        seen.push(page, items.length);
        return page < 2;
      },
    });
    expect(seen).toEqual([1, 3, 2, 3]);
    expect(r).toMatchObject({ stopped: "cancelled", pages: 2 });
    expect(f).toHaveBeenCalledTimes(2);
  });
});
