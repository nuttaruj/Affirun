import { describe, expect, it } from "vitest";
import { ListCapture } from "../src/main/capture";
import type { Product } from "../src/core/research/shopee";
import { ProductStore } from "../src/core/store/productStore";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };
import { FakeDebugger, LIST_URL, flush, memoryIO } from "./helpers";

const NOW = new Date("2026-10-22T10:00:00Z");
const ok = JSON.stringify(fixture);

async function setup(onNotice?: (t: string) => void) {
  const dbg = new FakeDebugger();
  const got: Product[][] = [];
  const notices: string[] = [];
  const cap = new ListCapture({
    debugger: dbg,
    onProducts: (p) => void got.push(p),
    onNotice: onNotice ?? ((t) => void notices.push(t)),
    now: () => NOW,
  });
  await cap.start();
  return { dbg, cap, got, notices };
}

describe("ListCapture", () => {
  it("attaches the debugger, enables Network, and reads a body only after loadingFinished", async () => {
    const { dbg, got } = await setup();
    expect(dbg.attached).toBe(true);
    expect(dbg.commands.map((c) => c.method)).toEqual(["Network.enable"]);

    dbg.bodies.set("r1", { body: ok, base64Encoded: false });
    dbg.emit("Network.responseReceived", { requestId: "r1", response: { url: LIST_URL, status: 200 } });
    await flush();
    expect(dbg.bodyReads()).toBe(0); // body is not complete yet

    dbg.emit("Network.loadingFinished", { requestId: "r1" });
    await flush();
    expect(dbg.bodyReads()).toBe(1);
    expect(got).toHaveLength(1);
    expect(got[0]).toHaveLength(10);
    expect(got[0]![0]).toMatchObject({ platform: "shopee", collectedAt: NOW.toISOString() });
  });

  it("reads base64 bodies", async () => {
    const { dbg, got } = await setup();
    dbg.respond("r1", LIST_URL, ok, { base64: true });
    await flush();
    expect(got[0]).toHaveLength(10);
  });

  it("onList carries the response's raw item count, also when no item is usable and when the list is empty", async () => {
    const dbg = new FakeDebugger();
    const lists: Array<[number, number]> = [];
    const cap = new ListCapture({ debugger: dbg, onProducts: () => undefined, onList: (p, raw) => void lists.push([p.length, raw]), now: () => NOW });
    await cap.start();
    dbg.respond("a", LIST_URL, ok);
    dbg.respond("b", LIST_URL, JSON.stringify({ code: 0, data: { list: [{}, {}, {}] } }));
    dbg.respond("c", LIST_URL, JSON.stringify({ code: 0, data: { list: [] } }));
    await flush();
    expect(lists).toEqual([
      [10, 11], // the fixture holds one item that normalize drops
      [0, 3],
      [0, 0],
    ]);
  });

  it("ignores other URLs, non-200 statuses and child-target events without reading a body", async () => {
    const { dbg, got } = await setup();
    dbg.respond("a", "https://affiliate.shopee.co.th/api/v3/offer/product/detail", ok);
    dbg.respond("b", "https://example.test/api/v3/offer/product/list", ok);
    dbg.respond("c", LIST_URL, ok, { status: 403 });
    dbg.respond("d", LIST_URL, ok, { sessionId: "child-target" });
    dbg.emit("Network.loadingFinished", { requestId: "never-seen" });
    await flush();
    expect(dbg.bodyReads()).toBe(0);
    expect(got).toHaveLength(0);
  });

  it("drops oversize, broken JSON and code != 0 bodies", async () => {
    const { dbg, got, notices } = await setup();
    dbg.respond("big", LIST_URL, " ".repeat(2 * 1024 * 1024 + 1) + ok);
    dbg.respond("bigb64", LIST_URL, " ".repeat(2 * 1024 * 1024 + 1) + ok, { base64: true });
    dbg.respond("bad", LIST_URL, "{oops");
    dbg.respond("err", LIST_URL, JSON.stringify({ code: 5, data: { list: [] } }));
    await flush();
    expect(got).toHaveLength(0);
    expect(notices).toEqual([]);
  });

  it("survives a getResponseBody failure and keeps capturing, with a notice that holds no content", async () => {
    const { dbg, got, notices } = await setup();
    dbg.bodies.set("gone", new Error("No resource with given identifier found: " + ok.slice(0, 20)));
    dbg.emit("Network.responseReceived", { requestId: "gone", response: { url: LIST_URL, status: 200 } });
    dbg.emit("Network.loadingFinished", { requestId: "gone" });
    dbg.respond("next", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain("identifier");
  });

  it("keeps capturing when onNotice itself throws", async () => {
    const { dbg, got } = await setup(() => {
      throw new Error("window destroyed");
    });
    dbg.bodies.set("gone", new Error("boom"));
    dbg.emit("Network.responseReceived", { requestId: "gone", response: { url: LIST_URL, status: 200 } });
    dbg.emit("Network.loadingFinished", { requestId: "gone" });
    dbg.respond("next", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(1);
  });

  it("forgets a failed request", async () => {
    const { dbg } = await setup();
    dbg.emit("Network.responseReceived", { requestId: "x", response: { url: LIST_URL, status: 200 } });
    dbg.emit("Network.loadingFailed", { requestId: "x" });
    dbg.bodies.set("x", { body: ok, base64Encoded: false });
    dbg.emit("Network.loadingFinished", { requestId: "x" });
    await flush();
    expect(dbg.bodyReads()).toBe(0);
  });

  it("is read-only: only Network.enable and Network.getResponseBody are ever sent", async () => {
    const { dbg } = await setup();
    dbg.respond("r1", LIST_URL, ok);
    dbg.respond("r2", LIST_URL, ok);
    await flush();
    expect(new Set(dbg.commands.map((c) => c.method))).toEqual(new Set(["Network.enable", "Network.getResponseBody"]));
    for (const c of dbg.commands.filter((x) => x.method === "Network.getResponseBody")) expect(Object.keys(c.params!)).toEqual(["requestId"]);
  });
});

describe("detach and reload recovery", () => {
  it("start() is a no-op while attached and enabled", async () => {
    const { dbg, cap } = await setup();
    await cap.start();
    await cap.start();
    expect(dbg.attachCalls).toBe(1);
    expect(dbg.commands.filter((c) => c.method === "Network.enable")).toHaveLength(1);
  });

  it("clears the pending map on detach: a loadingFinished from before the crash reads nothing", async () => {
    const { dbg } = await setup();
    dbg.bodies.set("p1", { body: ok, base64Encoded: false });
    dbg.emit("Network.responseReceived", { requestId: "p1", response: { url: LIST_URL, status: 200 } });
    dbg.simulateDetach();
    dbg.emit("Network.loadingFinished", { requestId: "p1" });
    await flush();
    expect(dbg.bodyReads()).toBe(0);
  });

  it("captures nothing while detached, and again after the reload re-attaches", async () => {
    const { dbg, cap, got } = await setup();
    dbg.respond("r1", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(1);

    dbg.simulateDetach();
    await flush();
    expect(dbg.attached).toBe(false);

    // The page reloads (did-finish-load): the owner of the capture calls start() again.
    await cap.start();
    expect(dbg.attached).toBe(true);
    expect(dbg.attachCalls).toBe(2);
    expect(dbg.commands.filter((c) => c.method === "Network.enable")).toHaveLength(2);

    dbg.respond("r2", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(2);
  });

  it("retries on the next load when the first re-attach fails", async () => {
    const { dbg, cap, got } = await setup();
    dbg.simulateDetach();
    const real = dbg.sendCommand.bind(dbg);
    dbg.sendCommand = async (m, p) => {
      if (m === "Network.enable") throw new Error("target not ready");
      return real(m, p);
    };
    await expect(cap.start()).rejects.toThrow("target not ready");
    expect(dbg.attached).toBe(true); // attached, but Network is not enabled yet

    dbg.sendCommand = real;
    await cap.start(); // next did-finish-load
    dbg.respond("r1", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(1);
  });

  it("does not double events after several re-attaches", async () => {
    const { dbg, cap, got } = await setup();
    for (let i = 0; i < 3; i++) {
      dbg.simulateDetach();
      await cap.start();
    }
    dbg.respond("r1", LIST_URL, ok);
    await flush();
    expect(got).toHaveLength(1);
  });

  it("shares one attach between concurrent start() calls", async () => {
    const { dbg, cap } = await setup();
    dbg.simulateDetach();
    await Promise.all([cap.start(), cap.start()]);
    expect(dbg.attachCalls).toBe(2);
  });
});

describe("capture -> normalize -> score -> upsert", () => {
  it("stores ranked products, counts the round, and a second capture updates in place", async () => {
    const dbg = new FakeDebugger();
    const io = memoryIO();
    const store = new ProductStore(io, new Date("2026-10-22T09:00:00Z"));
    const cap = new ListCapture({ debugger: dbg, onProducts: async (p) => void (await store.upsert(p, NOW)), now: () => NOW });
    await cap.start();

    dbg.respond("r1", LIST_URL, ok);
    await flush();
    const first = await store.snapshot();
    expect(first.total).toBe(10);
    expect(first.roundCount).toBe(10);
    expect(first.rows.length).toBeGreaterThan(0);
    const scores = first.rows.map((r) => r.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(first.rows.map((r) => r.rank)).toEqual(first.rows.map((_, i) => i + 1));

    dbg.respond("r2", LIST_URL, ok);
    await flush();
    const second = await store.snapshot();
    expect(second.total).toBe(10);
    expect(io.writes).toBe(2);
  });
});
