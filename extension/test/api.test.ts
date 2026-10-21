import { describe, expect, it, vi } from "vitest";
import { ApiError, exportProduct, getRanked, isShopeeImageUrl, makeClipCommand, postProducts, shellQuote } from "../lib/api";

const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOKEN = "t".repeat(64);
const mk = (r: Response) => {
  const f = vi.fn(async (_u: string, _i?: RequestInit) => r);
  return { f, cfg: { baseUrl: "http://127.0.0.1:8787/", token: TOKEN, fetchImpl: f as unknown as typeof fetch } };
};

describe("api client", () => {
  it("postProducts sends Bearer, JSON body, shopee platform", async () => {
    const { f, cfg } = mk(res(200, { upserted: 2, skipped: 0 }));
    expect(await postProducts(cfg, [{ a: 1 }])).toEqual({ upserted: 2, skipped: 0 });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8787/api/products");
    expect(init!.method).toBe("POST");
    expect(init!.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
    expect(JSON.parse(init!.body as string)).toEqual({ platform: "shopee", items: [{ a: 1 }] });
  });

  it("getRanked builds the query and sends Bearer without a body", async () => {
    const { f, cfg } = mk(res(200, []));
    await getRanked(cfg, { top: 5, cat: 100630 });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8787/api/products/ranked?top=5&cat=100630");
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(init!.body).toBeUndefined();
  });

  it("getRanked omits cat when null", async () => {
    const { f, cfg } = mk(res(200, []));
    await getRanked(cfg, { cat: null });
    expect(f.mock.calls[0]![0]).toBe("http://127.0.0.1:8787/api/products/ranked?top=10");
  });

  it("exportProduct encodes the id", async () => {
    const { f, cfg } = mk(res(200, { dir: "/x/y" }));
    expect(await exportProduct(cfg, "shopee:123")).toEqual({ dir: "/x/y" });
    expect(f.mock.calls[0]![0]).toBe("http://127.0.0.1:8787/api/products/shopee%3A123/export");
  });

  it("maps error status and code to ApiError", async () => {
    const cfg = { baseUrl: "http://127.0.0.1:8787", token: TOKEN, fetchImpl: (async () => res(409, { error: "already exported" })) as unknown as typeof fetch };
    await expect(exportProduct(cfg, "1")).rejects.toMatchObject({ status: 409, code: "already exported" });
    await expect(exportProduct(cfg, "1")).rejects.toBeInstanceOf(ApiError);
  });

  it("make:clip command is text only", () => {
    expect(makeClipCommand("/s/p")).toBe("pnpm make:clip -- --product /s/p --seconds 20");
  });

  it("quotes a path with spaces or quotes in the make:clip command", () => {
    expect(shellQuote("/a b/c")).toBe("'/a b/c'");
    expect(shellQuote("/it's")).toBe("'/it'\\''s'");
    expect(makeClipCommand("/s/my dir")).toBe("pnpm make:clip -- --product '/s/my dir' --seconds 20");
  });

  it("rejects a response with an unexpected shape", async () => {
    for (const body of [{ upserted: "x" }, null, []]) {
      const cfg = { baseUrl: "http://127.0.0.1:8787", token: TOKEN, fetchImpl: (async () => res(200, body)) as unknown as typeof fetch };
      await expect(postProducts(cfg, [])).rejects.toBeInstanceOf(ApiError);
    }
    const cfg = { baseUrl: "http://127.0.0.1:8787", token: TOKEN, fetchImpl: (async () => res(200, [{ product: {} }])) as unknown as typeof fetch };
    await expect(getRanked(cfg)).rejects.toMatchObject({ code: "bad response shape" });
    const cfg2 = { ...cfg, fetchImpl: (async () => res(200, { dir: 5 })) as unknown as typeof fetch };
    await expect(exportProduct(cfg2, "1")).rejects.toBeInstanceOf(ApiError);
  });

  it("only treats https *.susercontent.com as an image host", () => {
    expect(isShopeeImageUrl("https://down-tx-th.img.susercontent.com/file/x")).toBe(true);
    for (const u of ["http://a.susercontent.com/x", "https://evil.example/x", "https://a.susercontent.com@evil.com/x", "https://a.susercontent.com:8443/x", "javascript:1", "x"]) {
      expect(isShopeeImageUrl(u)).toBe(false);
    }
  });
});
