import { describe, expect, it, vi } from "vitest";
import { confirmText, createClipController, downloadName, type ClipEnv } from "../../entrypoints/sidepanel/clips";
import { estimate } from "../../lib/clip/cost";
import type { ClipJob, ClipResult } from "../../lib/clip/job";
import { getJob, getVideo, listProducts, putJob, putVideo, upsertProducts } from "../../lib/db";
import { KEY, MP4, product, setup } from "../clip/fake";

const mkEnv = async (over: Partial<ClipEnv> = {}, opts: Parameters<typeof setup>[0] = { segments: 2 }) => {
  const s = await setup(opts);
  const urls = new Map<string, Blob>();
  const revoked: string[] = [];
  let n = 0;
  const env: ClipEnv = {
    db: s.db,
    getKey: async () => KEY,
    fetchImpl: s.fake.fetchImpl,
    engine: { sleep: async () => undefined, intervalMs: 1, newId: () => "job-1", now: () => new Date("2026-10-21T00:00:00Z") },
    download: vi.fn(async () => 1),
    createObjectURL: (b) => {
      const u = `blob:test/${++n}`;
      urls.set(u, b);
      return u;
    },
    revokeObjectURL: (u) => void revoked.push(u),
    onChange: () => undefined,
    ...over,
  };
  return { ...s, env, urls, revoked };
};

const doneResult = (over: Partial<ClipResult> = {}): ClipResult => ({
  jobId: "job-1", state: "done", seconds: 20, blob: new Blob([MP4]), caption: "แคปชัน", hashtags: ["#รีวิว"], costUsd: 2, costEstimated: true, ...over,
});

const clipJob = (over: Partial<ClipJob> = {}): ClipJob => ({
  id: "job-1", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "2026-10-21T00:00:00Z", seconds: 20, requestedSeconds: 20,
  state: "generating", segments: [{ status: "submitted", interactionId: "int-1" }, { status: "pending" }], costUsd: 0, costEstimated: true, ...over,
});

describe("confirm gate", () => {
  it("estimate and the dialog text send nothing and never call runClip", async () => {
    const { env, fake } = await mkEnv();
    const runClip = vi.fn();
    const c = createClipController({ ...env, runClip });
    const e = c.estimate(15);
    expect(confirmText(e)).toContain("ขอ 15 → ได้ ~20 วินาที");
    expect(confirmText(e)).toContain(`~$${estimate(15).usd.toFixed(2)}`);
    expect(runClip).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it("confirm() is the only caller and passes confirm:true with the chosen length", async () => {
    const { env } = await mkEnv();
    const runClip = vi.fn(async (..._a: unknown[]) => doneResult());
    const c = createClipController({ ...env, runClip });
    await c.confirm(product(), 20);
    expect(runClip).toHaveBeenCalledTimes(1);
    expect(runClip.mock.calls[0]![1]).toEqual({ seconds: 20, confirm: true });
  });

  it("button is disabled while a clip runs, and a second confirm sends nothing", async () => {
    const { env } = await mkEnv();
    let release!: (r: ClipResult) => void;
    const runClip = vi.fn(() => new Promise<ClipResult>((r) => (release = r)));
    const c = createClipController({ ...env, runClip });
    const p = product();
    const first = c.confirm(p, 20);
    expect(c.isBusy(p.id)).toBe(true);
    await vi.waitFor(() => expect(runClip).toHaveBeenCalledTimes(1));
    await c.confirm(p, 20);
    expect(runClip).toHaveBeenCalledTimes(1);
    release(doneResult({ state: "failed", blob: undefined, reason: "x" }));
    await first;
    expect(c.isBusy(p.id)).toBe(false);
  });
});

describe("mount / resume", () => {
  it("calls resumeJobs once at mount, locks everything while it runs, and locks items with unfinished jobs afterwards", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob());
    let release!: (r: ClipResult[]) => void;
    const resumeJobs = vi.fn(() => new Promise<ClipResult[]>((r) => (release = r)));
    const c = createClipController({ ...env, resumeJobs });
    const m = c.mount();
    void c.mount();
    await vi.waitFor(() => expect(resumeJobs).toHaveBeenCalledTimes(1));
    expect(c.isBusy("shopee:1")).toBe(true);
    expect(c.isBusy("shopee:other")).toBe(true);
    expect(c.views.get("shopee:1")?.phase).toBe("resuming");
    release([{ jobId: "job-1", state: "generating", seconds: 20, costUsd: 1, costEstimated: true, reason: "poll timeout" }]);
    await m;
    expect(resumeJobs).toHaveBeenCalledTimes(1);
    expect(c.isBusy("shopee:other")).toBe(false);
    expect(c.isBusy("shopee:1")).toBe(true);
    expect(c.views.get("shopee:1")?.phase).toBe("paused");
  });

  it("needs_reconcile is explained, stays locked and is never sent again", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "needs_reconcile", status: "needs_reconcile", reason: "may have reached" }));
    const runClip = vi.fn();
    const resumeJobs = vi.fn(async () => []);
    const c = createClipController({ ...env, runClip, resumeJobs });
    await c.mount();
    expect(c.views.get("shopee:1")?.message).toContain("ไม่ส่งซ้ำ");
    expect(c.isBusy("shopee:1")).toBe(true);
    await c.confirm(product(), 20);
    expect(runClip).not.toHaveBeenCalled();
  });

  it("a resumed job that finishes marks the product and shows the video", async () => {
    const { env, db } = await mkEnv();
    await upsertProducts(db, [product()]);
    await putJob(db, clipJob());
    const resumeJobs = vi.fn(async () => [doneResult()]);
    const c = createClipController({ ...env, resumeJobs });
    await c.mount();
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", blobUrl: "blob:test/1" });
    expect((await listProducts(db))[0]!.clippedAt).not.toBeNull();
  });

  it("shows a saved done clip from IndexedDB after reopening", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1" }));
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: "2026-10-21T00:00:00Z" });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(c.views.get("shopee:1")?.blobUrl).toBe("blob:test/1");
    expect(c.isBusy("shopee:1")).toBe(false);
  });
});

describe("result actions (real engine, fake Gemini)", () => {
  it("a 20 s clip finishes, starts the cooldown, downloads as Affirun/<itemId>.mp4, totals cost, and delete revokes + removes the blob", async () => {
    const { env, db, urls, revoked } = await mkEnv();
    const p = product();
    await upsertProducts(db, [p]);
    const c = createClipController(env);
    await c.confirm(p, 20);
    const v = c.views.get(p.id)!;
    expect(v).toMatchObject({ phase: "done", seconds: 20 });
    expect(urls.has(v.blobUrl!)).toBe(true);
    expect((await listProducts(db))[0]!.clippedAt).not.toBeNull();
    expect(c.totalCostUsd()).toBeCloseTo(v.costUsd, 6);
    expect(v.costUsd).toBeGreaterThan(0);

    await c.download(p.id);
    expect(env.download).toHaveBeenCalledWith({ url: v.blobUrl, filename: "Affirun/1.mp4" });

    const writes: string[] = [];
    await c.copyCaption(p.id, async (t) => void writes.push(t), "https://s.shopee.co.th/x");
    expect(writes[0]).toContain("คำบรรยายโพสต์");
    expect(writes[0]).toContain("https://s.shopee.co.th/x");

    const jobId = v.jobId!;
    await c.remove(p.id);
    expect(revoked).toContain(v.blobUrl);
    expect(c.views.has(p.id)).toBe(false);
    expect(await getJob(db, jobId)).toBeUndefined();
    expect(await getVideo(db, jobId)).toBeUndefined();
  });

  it("dispose revokes every Blob URL still in use", async () => {
    const { env, revoked } = await mkEnv();
    const c = createClipController({ ...env, runClip: async () => doneResult() });
    await c.confirm(product(), 20);
    const u = c.views.get("shopee:1")!.blobUrl!;
    c.dispose();
    expect(revoked).toEqual([u]);
  });

  it("a missing key shows a Thai message and sends nothing", async () => {
    const { env, fake } = await mkEnv({ getKey: async () => "" });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed", message: "ยังไม่ได้ตั้ง Gemini API key" });
    expect(fake.calls).toHaveLength(0);
  });

  it("download file name has no path separators", () => {
    expect(downloadName("12/../34")).toBe("Affirun/12____34.mp4");
    expect(downloadName("9000001")).toBe("Affirun/9000001.mp4");
  });
});
