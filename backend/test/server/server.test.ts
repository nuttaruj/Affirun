import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadStore } from "../../src/research/store.js";
import { HOST, createApp, listenLoopback } from "../../src/server/app.js";
import { loadOrCreateToken } from "../../src/server/auth.js";
import fixture from "../fixtures/shopee-product-list.json" with { type: "json" };

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

let tmp: string;
let server: Server;
let base: string;
let token: string;
let fetchCalls: string[];

async function start(extensionId?: string) {
  tmp = await mkdtemp(join(tmpdir(), "affirun-server-"));
  token = (await loadOrCreateToken(tmp)).token;
  fetchCalls = [];
  const fetchImpl = (async (u: unknown) => {
    fetchCalls.push(String(u));
    return new Response(JPEG, { status: 200, headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;
  server = createApp({ token, dataDir: tmp, extensionId, samplesDir: join(tmp, "samples"), fetchImpl });
  await listenLoopback(server, 0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) =>
  fetch(base + path, { ...init, body: init.body as BodyInit | undefined });
const good = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, origin: EXT, "content-type": "application/json", ...extra });
const post = (items: unknown[]) => call("/api/products", { method: "POST", headers: good(), body: JSON.stringify({ platform: "shopee", items }) });

beforeEach(() => start());
afterEach(async () => {
  await new Promise((r) => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

describe("binding and token file", () => {
  it("listens on 127.0.0.1 only, through the same helper serve.ts uses", () => {
    expect(HOST).toBe("127.0.0.1");
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("creates a 64-hex token with mode 0600 once, then reuses it", async () => {
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(join(tmp, "token"))).mode & 0o777).toBe(0o600);
    const again = await loadOrCreateToken(tmp);
    expect(again).toEqual({ token, created: false });
  });

  it("rejects a corrupt token file without echoing its content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "affirun-badtoken-"));
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "token"), "SECRET-GARBAGE");
    const err = await loadOrCreateToken(dir).catch((e: Error) => e);
    expect((err as Error).message).not.toContain("SECRET-GARBAGE");
    await rm(dir, { recursive: true, force: true });
  });
});

describe("auth", () => {
  it("rejects a missing token, a wrong token and a web origin", async () => {
    const noToken = await call("/api/products/ranked", { headers: { origin: EXT } });
    expect(noToken.status).toBe(401);
    const wrong = await call("/api/products/ranked", { headers: { origin: EXT, authorization: `Bearer ${"0".repeat(64)}` } });
    expect(wrong.status).toBe(401);
    const short = await call("/api/products/ranked", { headers: { origin: EXT, authorization: "Bearer x" } });
    expect(short.status).toBe(401);
    const web = await call("/api/products/ranked", { headers: { origin: "https://evil.example", authorization: `Bearer ${token}` } });
    expect(web.status).toBe(403);
    const none = await call("/api/products/ranked", { headers: { authorization: `Bearer ${token}` } });
    expect(none.status).toBe(403);
    for (const r of [noToken, wrong, web]) expect(JSON.stringify(await r.json())).not.toContain(token);
  });

  it("accepts the right token from a chrome-extension origin", async () => {
    const r = await call("/api/products/ranked", { headers: good() });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(EXT);
    expect(await r.json()).toEqual([]);
  });

  it("answers preflight only for allowed origins and never with *", async () => {
    const ok = await call("/api/products", { method: "OPTIONS", headers: { origin: EXT } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(EXT);
    expect(ok.headers.get("access-control-allow-headers")).toMatch(/authorization/);
    const bad = await call("/api/products", { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("pins the extension id when AFFIRUN_EXTENSION_ID is set", async () => {
    await new Promise((r) => server.close(r));
    await rm(tmp, { recursive: true, force: true });
    await start("pinnedidpinnedidpinnedidpinnedid");
    const other = await call("/api/products/ranked", { headers: good() });
    expect(other.status).toBe(403);
    const pinned = await call("/api/products/ranked", { headers: good({ origin: "chrome-extension://pinnedidpinnedidpinnedidpinnedid" }) });
    expect(pinned.status).toBe(200);
  });
});

describe("body limits", () => {
  it("returns 413 above 2MB and 415 for non-JSON", async () => {
    const big = await call("/api/products", { method: "POST", headers: good(), body: JSON.stringify({ platform: "shopee", items: ["x".repeat(2 * 1024 * 1024)] }) });
    expect(big.status).toBe(413);
    const text = await call("/api/products", { method: "POST", headers: good({ "content-type": "text/plain" }), body: "{}" });
    expect(text.status).toBe(415);
    const bad = await call("/api/products", { method: "POST", headers: good(), body: "{nope" });
    expect(bad.status).toBe(400);
    const shape = await call("/api/products", { method: "POST", headers: good(), body: JSON.stringify({ platform: "lazada", items: [] }) });
    expect(shape.status).toBe(400);
  });
});

describe("chunked body", () => {
  it("answers 413 for a chunked body over 2MB (no content-length) without a reset", async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        base + "/api/products",
        { method: "POST", headers: { ...good(), "transfer-encoding": "chunked" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write('{"platform":"shopee","items":["');
      for (let i = 0; i < 48; i++) req.write(chunk); // 3MB
      req.end('"]}');
    });
    expect(status).toBe(413);
  });
});

describe("products", () => {
  it("upserts raw items, then ranks by score", async () => {
    const r = await post(fixture.data.list);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ upserted: 10, skipped: 1 });
    const ranked = (await (await call("/api/products/ranked?top=5", { headers: good() })).json()) as { product: { id: string }; score: number; reason: string }[];
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < ranked.length; i++) expect(ranked[i - 1]!.score).toBeGreaterThanOrEqual(ranked[i]!.score);
    expect(ranked[0]!.reason).toBeTruthy();
    const none = await call("/api/products/ranked?minCommission=100000", { headers: good() });
    expect(await none.json()).toEqual([]);
    expect((await call("/api/products/ranked?top=abc", { headers: good() })).status).toBe(400);
  });

  it("exports with the injected fetch, marks exported, and answers 409 on a repeat", async () => {
    await post(fixture.data.list);
    const first = await call("/api/products/shopee%3A9000002/export", { method: "POST", headers: good() });
    expect(first.status).toBe(200);
    const { dir } = (await first.json()) as { dir: string };
    expect(dir).toContain("shopee-9000002");
    expect(fetchCalls.length).toBeGreaterThan(0);
    expect((await loadStore(join(tmp, "products.json")))["shopee:9000002"]!.exportedAt).not.toBeNull();
    const again = await call("/api/products/9000002/export", { method: "POST", headers: good() });
    expect(again.status).toBe(409);
    expect(JSON.stringify(await again.json())).not.toContain(tmp);
    const missing = await call("/api/products/shopee%3A404/export", { method: "POST", headers: good() });
    expect(missing.status).toBe(404);
  });
});

describe("secrecy", () => {
  it("never writes the token to the console during requests", async () => {
    const spies = (["log", "error", "warn", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await call("/api/products/ranked", { headers: good() });
    await call("/api/products/ranked", { headers: { origin: EXT, authorization: `Bearer ${token}x` } });
    await post([{ bad: true }]);
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(token);
    vi.restoreAllMocks();
    expect((await readFile(join(tmp, "token"), "utf8")).trim()).toBe(token);
  });
});
