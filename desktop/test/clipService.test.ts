import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClipsSnapshot } from "../src/core/ipc";
import { createFileClipDb } from "../src/main/clips";
import { createClipService, type ClipServiceDeps } from "../src/main/clipService";
import { nodeFileIO } from "../src/main/fileStore";
import { KeyStore } from "../src/main/keys";
import { fileQueueArea } from "../src/main/queue";
import { SettingsStore } from "../src/main/settings";
import { fakeImages, fakeGemini, KEY, product, type FakeOpts } from "./clip/fake";
import { NOW } from "./clock";
import { fakeCodec } from "./helpers";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "affirun-svc-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); // a late job write may still land
});

const OR_KEY = "sk-or-v1-FAKE-test-key-0123456789";

/** Every file under root, with its text (videos as latin1), to look for a key anywhere on disk. */
async function everything(dir: string): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const n of await readdir(dir)) {
    const p = join(dir, n);
    if ((await stat(p)).isDirectory()) out.push(...(await everything(p)));
    else out.push({ path: p, text: (await readFile(p)).toString("latin1") });
  }
  return out;
}

const make = async (fakeOpts: FakeOpts = { segments: 1 }, over: Partial<ClipServiceDeps> = {}) => {
  const fake = fakeGemini(fakeOpts);
  const keys = new KeyStore(nodeFileIO(join(root, "keys.json")), fakeCodec());
  const settings = new SettingsStore(nodeFileIO(join(root, "settings.json")));
  const products = [product({ affiliateLink: "https://s.shopee.co.th/aff" }), product({ id: "shopee:2", itemId: "2", title: "สินค้า 2" })];
  const db = createFileClipDb({ root, products: async () => products, scrub: (t) => keys.scrub(t) });
  const snaps: ClipsSnapshot[] = [];
  const clipped: number[] = [];
  const render = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3, 4])]));
  let n = 0;
  const svc = createClipService({
    keys, settings, products: async () => products, db, queueArea: fileQueueArea(nodeFileIO(join(root, "queue.json"))),
    renderOverlay: render, images: fakeImages, fetchImpl: fake.fetchImpl, rng: () => 0,
    engine: { sleep: async () => undefined, intervalMs: 1, newId: () => `job-${++n}`, now: () => NOW },
    onChange: (s) => void snaps.push(s), onClipped: () => void clipped.push(1), reveal: () => undefined, ...over,
  });
  return { svc, fake, keys, settings, snaps, clipped, render };
};

const settled = async (svc: Awaited<ReturnType<typeof make>>["svc"]) => {
  await vi.waitFor(() => {
    const s = svc.snapshot();
    expect(s.views.some((v) => v.phase === "running")).toBe(false);
    expect(s.busy.filter((id) => s.views.find((v) => v.productId === id)?.phase === "done" || !s.views.some((v) => v.productId === id))).toEqual([]);
    expect(s.queueRunning).toBe(false);
  }, { timeout: 5000 });
};

describe("keys never leave main", () => {
  it("settings and key calls return only whether a key is set", async () => {
    const { svc } = await make();
    const after = await svc.setKey("gemini", KEY);
    expect(after.keys).toEqual({ gemini: true, openrouter: false });
    for (const out of [after, await svc.settingsView(), await svc.setProvider("openrouter"), await svc.setOpenRouterModel("a/b"), await svc.setClipDefaults({ seconds: 20 })]) {
      expect(JSON.stringify(out)).not.toContain(KEY);
    }
    expect(await svc.clearKey("gemini")).toMatchObject({ keys: { gemini: false } });
  });

  it("a bad key is refused with fixed text that does not echo it", async () => {
    const { svc } = await make();
    const bad = `${KEY} with spaces`;
    await expect(svc.setKey("gemini", bad)).rejects.toThrow(/key ไม่ถูกต้อง/);
    await expect(svc.setKey("gemini", bad)).rejects.not.toThrow(KEY);
    await expect(svc.setKey("nope", KEY)).rejects.toThrow("rejected");
    await expect(svc.setKey("gemini", 5)).rejects.toThrow("rejected");
  });

  it("a full clip: the key goes only in the provider header, and appears in no file, snapshot or error afterwards", async () => {
    // The fake echoes the key in its error bodies: the planner answers 503 once, then succeeds.
    const { svc, fake, snaps } = await make({ segments: 1, plannerStatus: (n) => (n === 1 ? 503 : undefined) });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10 });
    await settled(svc);

    const v = svc.snapshot().views.find((x) => x.productId === "shopee:1")!;
    expect(v).toMatchObject({ phase: "done", videoId: "job-1.overlay" });
    // headers: every provider call carried the key in x-goog-api-key and nowhere else
    const calls = fake.calls.filter((c) => new URL(c.url).hostname === "generativelanguage.googleapis.com");
    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) {
      expect(c.headers["x-goog-api-key"]).toBe(KEY);
      expect(c.url).not.toContain(KEY);
      expect(JSON.stringify(c.body ?? "")).not.toContain(KEY);
    }
    expect(fake.calls.every((c) => !new URL(c.url).hostname.includes("shopee") && !new URL(c.url).hostname.includes("susercontent"))).toBe(true);

    // nothing the screen is sent, and nothing on disk, holds the key
    expect(JSON.stringify(snaps)).not.toContain(KEY);
    expect(JSON.stringify(svc.snapshot())).not.toContain(KEY);
    const files = await everything(root);
    expect(files.map((f) => f.path.replace(root, "")).sort()).toEqual(
      ["/clips/job-1.json", "/clips/job-1.mp4", "/clips/job-1.overlay.mp4", "/jobs/job-1.json", "/keys.json"].sort(),
    );
    for (const f of files) {
      expect(f.text, f.path).not.toContain(KEY);
      expect(f.text, f.path).not.toContain(Buffer.from(KEY).toString("base64"));
    }
  });

  it("a provider error that echoes the key is masked in the job file and in what the screen gets", async () => {
    const { svc } = await make({ segments: 1, postStatus: () => 400 });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10 });
    await settled(svc);
    const v = svc.snapshot().views[0]!;
    expect(v.phase).toBe("failed");
    expect(JSON.stringify(svc.snapshot())).not.toContain(KEY);
    for (const f of await everything(root)) expect(f.text, f.path).not.toContain(KEY);
  });

  it("the OpenRouter key is masked the same way", async () => {
    const { svc, keys } = await make({ segments: 1 });
    await svc.setKey("openrouter", OR_KEY);
    expect(keys.scrub(`failed ${OR_KEY}`)).not.toContain(OR_KEY);
    expect(await svc.loadModels()).toMatchObject({ ok: false });
  });
});

describe("paid calls only on the owner click", () => {
  it("starting the service, mounting and reading state send nothing", async () => {
    const { svc, fake } = await make();
    await svc.setKey("gemini", KEY);
    await svc.mount();
    await svc.settingsView();
    svc.snapshot();
    expect(fake.calls).toHaveLength(0);
  });

  it("saved unfinished jobs are listed as paused at start and make no request until the resume click", async () => {
    // a job left mid-way by a closed app
    const { svc, fake } = await make({ segments: 1 });
    await svc.setKey("gemini", KEY);
    const db = createFileClipDb({ root, products: async () => [] });
    await db.putJob({ id: "job-77", productId: "shopee:2", itemId: "2", status: "generating", state: "generating", createdAt: NOW.toISOString(), seconds: 10, requestedSeconds: 10, segments: [{ status: "submitted", interactionId: "int-1" }], costUsd: 0, costEstimated: true });
    await svc.mount();
    expect(fake.calls).toHaveLength(0);
    expect(svc.snapshot().views.find((v) => v.productId === "shopee:2")).toMatchObject({ phase: "paused" });
    await svc.resumeClips();
    await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(0));
  });

  it("confirm checks every argument: an unknown product, a bad length or a wrong shape starts nothing", async () => {
    const { svc, fake } = await make();
    await svc.setKey("gemini", KEY);
    for (const bad of [null, undefined, 5, {}, { productId: "shopee:404", seconds: 10 }, { productId: "shopee:1", seconds: 15 }, { productId: "shopee:1", seconds: "10" }, { productId: 1, seconds: 10 }]) {
      await expect(svc.confirm(bad)).rejects.toThrow("rejected");
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("the 30 s cap holds at the door: 40 s is refused, 30 s is the longest", async () => {
    const { svc, fake } = await make();
    await svc.setKey("gemini", KEY);
    for (const s of [31, 40, 99]) await expect(svc.confirm({ productId: "shopee:1", seconds: s })).rejects.toThrow("rejected");
    expect(fake.calls).toHaveLength(0);
    expect((await svc.setClipDefaults({ seconds: 40 })).clipDefaults.seconds).toBe(30);
  });

  it("a hostile style override is cleaned before it reaches the planner", async () => {
    const { svc, fake } = await make({ segments: 1 });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10, override: { scene: "not-a-scene", tone: "<script>", text: 5, extra: 1 } });
    await settled(svc);
    const planner = fake.plannerPosts()[0]!.body as { systemInstruction: { parts: { text: string }[] } };
    expect(planner.systemInstruction.parts[0]!.text).not.toContain("<script>");
    expect(svc.snapshot().views[0]!.phase).toBe("done");
  });

  it("the queue needs its own start call, takes its length and style from the saved settings, and runs one clip at a time", async () => {
    const { svc, fake } = await make({ segments: 1 });
    await svc.setKey("gemini", KEY);
    await svc.setClipDefaults({ seconds: 10, scene: "pov" });
    expect(await svc.startQueue([])).toBe(false);
    expect(await svc.startQueue("nope")).toBe(false);
    expect(fake.calls).toHaveLength(0);
    expect(await svc.startQueue([{ productId: "shopee:1" }, { productId: "shopee:2", override: { text: "none" } }, { productId: "" }, { nope: 1 }])).toBe(true);
    await settled(svc);
    const s = svc.snapshot();
    expect(s.views.map((v) => v.phase)).toEqual(["done", "done"]);
    expect(s.queue).toMatchObject({ ok: 2, failed: 0, total: 2 });
    expect(fake.interactionPosts()).toHaveLength(2);
  });

  it("with no picture source wired a click stops before any request, with a clear message", async () => {
    const { svc, fake } = await make({ segments: 1 }, { images: undefined });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10 });
    await settled(svc);
    expect(svc.snapshot().views[0]).toMatchObject({ phase: "failed" });
    expect(svc.snapshot().views[0]!.message).toContain("ไม่มีรูปสินค้า");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("clip files for the posters", () => {
  it("each finished clip has <jobId>.mp4, <jobId>.overlay.mp4 and <jobId>.json with the agreed fields", async () => {
    const { svc, clipped } = await make({ segments: 1 });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10 });
    await settled(svc);
    const meta = JSON.parse(await readFile(join(root, "clips", "job-1.json"), "utf8"));
    expect(meta).toEqual({
      jobId: "job-1", itemId: "1", title: "กระบอกน้ำ", caption: "คำบรรยายโพสต์", hashtags: ["#รีวิว"],
      affiliateLink: "https://s.shopee.co.th/aff", productUrl: null, createdAt: NOW.toISOString(),
    });
    expect((await stat(join(root, "clips", "job-1.mp4"))).size).toBeGreaterThan(0);
    expect((await readFile(join(root, "clips", "job-1.overlay.mp4"))).length).toBe(4);
    expect(clipped).toHaveLength(1);
  });

  it("readClip serves only safe video ids", async () => {
    const { svc } = await make({ segments: 1 });
    await svc.setKey("gemini", KEY);
    await svc.confirm({ productId: "shopee:1", seconds: 10 });
    await settled(svc);
    expect((await svc.readClip("job-1.overlay"))?.length).toBe(4);
    expect((await svc.readClip("job-1"))?.length).toBeGreaterThan(0);
    for (const bad of ["../keys", "keys.json", "../../etc/passwd", "job-1/../job-1", "", null, 7, "job-1.json"]) expect(await svc.readClip(bad)).toBeNull();
  });
});

describe("autopilot in the service (fake provider)", () => {
  const rowsOf = (n: number) => async () =>
    Array.from({ length: n }, (_, i) => ({ rank: i + 1, score: 9, reason: "", clippedAt: null, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), product: product({ id: `shopee:${i + 1}`, itemId: String(i + 1) }) }));

  it("sends nothing until it is switched on, then stops at the money limit; the consent survives a restart", async () => {
    const { svc, fake } = await make({ segments: 1 }, { rows: rowsOf(6) });
    await svc.setKey("gemini", KEY);
    await svc.setClipDefaults({ autoLength: false, seconds: 10 });
    await svc.mount();
    expect(fake.posts()).toHaveLength(0);
    await svc.setAutopilot({ dailyCapUsd: 2.5 });
    expect(fake.posts()).toHaveLength(0);
    await svc.setAutopilot({ enabled: true });
    await vi.waitFor(() => expect(svc.autopilotView().text).toContain("เพดาน"), { timeout: 5000 });
    expect(fake.interactionPosts()).toHaveLength(2);
    expect(svc.autopilotView().spentToday).toBeLessThanOrEqual(2.5);
    svc.dispose();

    const again = await make({ segments: 1 }, { rows: rowsOf(6) });
    await again.svc.mount();
    await vi.waitFor(() => expect(again.svc.autopilotView().text).toContain("เพดาน"), { timeout: 5000 });
    expect(again.svc.autopilotView().enabled).toBe(true);
    expect(again.fake.interactionPosts()).toHaveLength(0);
    again.svc.dispose();
  });

  it("a switch-off sent together with a limit change is never lost", async () => {
    const { svc } = await make();
    await svc.setAutopilot({ enabled: true });
    await Promise.all([svc.setAutopilot({ clipsPerDay: 5 }), svc.setAutopilot({ enabled: false }), svc.setAutopilot({ dailyCapUsd: 7 })]);
    expect(svc.autopilotView()).toMatchObject({ enabled: false, clipsPerDay: 5, dailyCapUsd: 7 });
  });
});
