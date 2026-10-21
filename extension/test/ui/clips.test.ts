import { describe, expect, it, vi } from "vitest";
import { NEEDS_RECONCILE_TEXT, confirmText, createClipController, downloadName, type ClipEnv } from "../../entrypoints/sidepanel/clips";
import { DAY, NOW, at } from "../clock";
import { estimate } from "../../lib/clip/cost";
import { ClipRefusedError } from "../../lib/clip/run";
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
    engine: { sleep: async () => undefined, intervalMs: 1, newId: () => "job-1", now: () => NOW },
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
  id: "job-1", productId: "shopee:1", itemId: "1", status: "generating", createdAt: NOW.toISOString(), seconds: 20, requestedSeconds: 20,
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
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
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

    // done -> one automatic download, with the exact options
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(env.download).toHaveBeenCalledWith({ url: v.blobUrl, filename: "Affirun/1.mp4", conflictAction: "uniquify", saveAs: false });
    expect(((await getJob(db, v.jobId!)) as ClipJob).downloadedAt).toBe(NOW.toISOString());
    // the button downloads again on request
    await c.download(p.id);
    expect(env.download).toHaveBeenCalledTimes(2);

    const writes: string[] = [];
    await c.copyCaption(p.id, async (t) => void writes.push(t), "https://s.shopee.co.th/x");
    expect(writes[0]).toContain("คำบรรยายโพสต์");
    expect(writes[0]).toContain("https://s.shopee.co.th/x");

    const jobId = v.jobId!;
    await c.remove(p.id);
    expect(revoked).toContain(v.blobUrl);
    expect(c.views.has(p.id)).toBe(false);
    // Only the video Blob goes: the job row (dismissed) and its cost stay, so the total never drops.
    expect(await getJob(db, jobId)).toMatchObject({ dismissed: true, state: "done" });
    expect(await getVideo(db, jobId)).toBeUndefined();
    expect(c.totalCostUsd()).toBeCloseTo(v.costUsd, 6);
  });

  it("the total sums every job ever run, including a re-run of the same product, and survives a panel restart", async () => {
    const { env, db } = await mkEnv();
    let n = 0;
    const c = createClipController({ ...env, runClip: async () => doneResult({ jobId: `job-${++n}`, costUsd: 1.5 }) });
    await upsertProducts(db, [product()]);
    await c.confirm(product(), 20);
    await c.confirm(product(), 20);
    expect(c.totalCostUsd()).toBeCloseTo(3, 6);
    await c.remove("shopee:1");
    expect(c.totalCostUsd()).toBeCloseTo(3, 6);

    await putJob(db, clipJob({ id: "a", state: "done", status: "done", costUsd: 2, dismissed: true }));
    await putJob(db, clipJob({ id: "b", productId: "shopee:2", state: "failed", status: "failed", costUsd: 0.5 }));
    const c2 = createClipController({ ...env, resumeJobs: async () => [] });
    await c2.mount();
    expect(c2.totalCostUsd()).toBeCloseTo(2.5, 6);
    expect(c2.views.has("shopee:1")).toBe(false);
  });

  it("a failing auto-download keeps the clip and shows the error; reopen and resume never download again", async () => {
    const { env, db } = await mkEnv();
    await upsertProducts(db, [product()]);
    const download = vi.fn().mockRejectedValueOnce(new Error("blocked by policy")).mockResolvedValue(1);
    const c = createClipController({ ...env, download });
    await c.confirm(product(), 20);
    const v = c.views.get("shopee:1")!;
    expect(v).toMatchObject({ phase: "done" });
    expect(v.reason).toContain("ดาวน์โหลดอัตโนมัติไม่สำเร็จ: blocked by policy");
    expect((await getVideo(db, v.jobId!))?.blob.size).toBeGreaterThan(0);
    expect(download).toHaveBeenCalledTimes(1);
    // a reopened panel shows the clip and does not try to download
    const again = createClipController({ ...env, download });
    await again.mount();
    expect(again.views.get("shopee:1")?.blobUrl).toBeDefined();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("a saved done clip with downloadedAt, reopened and re-reported by a resume, downloads nothing", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1", downloadedAt: NOW.toISOString() }));
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    const download = vi.fn(async () => 1);
    const c = createClipController({ ...env, download, resumeJobs: async () => [doneResult()] });
    await c.mount();
    expect(download).not.toHaveBeenCalled();
  });

  it("a refused busy/unfinished start keeps the existing row and its Blob URL, and shows a notice", async () => {
    const { env, revoked } = await mkEnv();
    const c = createClipController({ ...env, runClip: async () => doneResult() });
    await c.confirm(product(), 20);
    const before = { ...c.views.get("shopee:1")! };
    const refuse = createClipController({ ...env, runClip: async () => { throw new ClipRefusedError("unfinished", "x"); } });
    refuse.views.set("shopee:1", before);
    await refuse.confirm(product(), 20);
    expect(refuse.views.get("shopee:1")).toEqual(before);
    expect(revoked).toEqual([]);
    expect(refuse.notice).toBe("มีงานของสินค้านี้ค้างอยู่");
  });

  it("cost spent before a run throws still reaches the total", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ id: "job-9", state: "failed", status: "failed", costUsd: 2.25 }));
    const runClip = vi.fn(async (_p: unknown, _o: unknown, d: { onProgress?: (p: unknown) => void }) => {
      d.onProgress?.({ jobId: "job-9", state: "generating", segmentsDone: 0, segmentsTotal: 1 });
      throw new Error("storage exploded");
    });
    const c = createClipController({ ...env, runClip: runClip as never });
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed", costUsd: 2.25 });
    expect(c.totalCostUsd()).toBeCloseTo(2.25, 6);
  });

  it("exposes the structured engine stage while a clip runs", async () => {
    const { env } = await mkEnv();
    const seen: Array<string | undefined> = [];
    let c!: ReturnType<typeof createClipController>;
    const runClip = vi.fn(async (_p: unknown, _o: unknown, d: { onProgress?: (p: unknown) => void }) => {
      d.onProgress?.({ jobId: "job-1", state: "planning", segmentsDone: 0, segmentsTotal: 2 });
      seen.push(c.views.get("shopee:1")?.stage);
      d.onProgress?.({ jobId: "job-1", state: "generating", segmentsDone: 1, segmentsTotal: 2 });
      seen.push(c.views.get("shopee:1")?.stage);
      return doneResult();
    });
    c = createClipController({ ...env, runClip: runClip as never });
    await c.confirm(product(), 20);
    expect(seen).toEqual(["planning", "generating"]);
  });

  it("needs_reconcile can be deleted, and deleting never sends anything", async () => {
    const { env, db, fake } = await mkEnv();
    await putJob(db, clipJob({ state: "needs_reconcile", status: "needs_reconcile", costUsd: 1 }));
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(c.views.get("shopee:1")?.message).toBe(NEEDS_RECONCILE_TEXT);
    await c.remove("shopee:1");
    expect(c.views.has("shopee:1")).toBe(false);
    expect(c.isBusy("shopee:1")).toBe(false);
    expect(fake.calls).toHaveLength(0);
    expect(c.totalCostUsd()).toBe(1);
    const again = createClipController({ ...env, resumeJobs: async () => [] });
    await again.mount();
    expect(again.views.has("shopee:1")).toBe(false);
  });

  it("a failed delete keeps the Blob URL and the row", async () => {
    const { env, revoked } = await mkEnv();
    const broken = { ...env, db: new Proxy(env.db, { get: (t, p) => (p === "transaction" ? () => { throw new Error("denied"); } : (t as any)[p]?.bind?.(t) ?? (t as any)[p]) }) } as ClipEnv;
    const c2 = createClipController({ ...broken, runClip: async () => doneResult() });
    await c2.confirm(product(), 20);
    await expect(c2.remove("shopee:1")).resolves.toBeUndefined();
    expect(c2.views.get("shopee:1")?.blobUrl).toBeDefined();
    expect(revoked).not.toContain(c2.views.get("shopee:1")!.blobUrl);
  });

  it("resume() frees the old Blob URLs before it makes new ones", async () => {
    const { env, db, revoked } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1" }));
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    const first = c.views.get("shopee:1")!.blobUrl!;
    await c.resume();
    expect(revoked).toEqual([first]);
    expect(c.views.get("shopee:1")!.blobUrl).not.toBe(first);
  });

  it("a job resumeJobs does not report on is shown as paused, not 'resuming' for ever", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob());
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(c.views.get("shopee:1")?.phase).toBe("paused");
    expect(c.isBusy("shopee:1")).toBe(true);
  });

  it("panel open recovers a failed job's finished first segment with GET only, then downloads it once", async () => {
    const { env, db, fake } = await mkEnv();
    await upsertProducts(db, [product()]);
    await putJob(db, clipJob({ state: "failed", status: "failed", reason: "segment 1: HTTP 400", costUsd: 1.02, segments: [{ status: "completed", interactionId: "int-1", costUsd: 1 }, { status: "failed" }] }));
    const c = createClipController(env);
    await c.mount();
    expect(fake.posts()).toHaveLength(0);
    expect(fake.calls.filter((x) => x.method === "GET").length).toBe(1);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", seconds: 10, reason: "segment 1: HTTP 400 · ได้คลิป 10 วินาที จากช่วงแรก" });
    expect(env.download).toHaveBeenCalledTimes(1);
    // a second panel start finds a done clip: no GET, no second download
    const getsBefore = fake.calls.length;
    await createClipController(env).mount();
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(fake.calls.length).toBe(getsBefore);
    expect(((await getJob(db, "job-1")) as ClipJob).downloadedAt).toBeTruthy();
    expect((await getVideo(db, "job-1"))?.blob.size).toBe(MP4.length);
  });

  it("a missing provider key on resume shows the key message", async () => {
    const { env, db } = await mkEnv({ getKey: async () => "" });
    await putJob(db, clipJob());
    const c = createClipController(env);
    await c.mount();
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "paused", reason: "ต้องใส่ key ของ Gemini เพื่อทำต่อ" });
  });

  it("markClipped uses the injected clock", async () => {
    const { env, db } = await mkEnv();
    await upsertProducts(db, [product()], at(-DAY));
    const c = createClipController({ ...env, runClip: async () => doneResult() });
    await c.confirm(product(), 20);
    expect((await listProducts(db))[0]!.clippedAt).toBe(NOW.toISOString());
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
    expect(downloadName("", at(0))).toBe(`Affirun/clip-${NOW.getTime()}.mp4`);
  });
});

describe("planner failure", () => {
  it("leaves the product usable again; a second confirm runs only on an explicit call", async () => {
    const { env, fake } = await mkEnv({}, { segments: 1, plannerStatus: (n) => (n <= 12 ? 503 : undefined) });
    const c = createClipController(env);
    await c.confirm(product(), 10);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed" });
    expect(c.views.get("shopee:1")?.reason).toContain("(503)");
    expect(c.isBusy("shopee:1")).toBe(false);
    expect(fake.plannerPosts()).toHaveLength(12);
    expect(fake.interactionPosts()).toHaveLength(0);
    await c.confirm(product(), 10);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done" });
    expect(fake.plannerPosts()).toHaveLength(13);
  });

  it("shows the retry notice while the planner is retried", async () => {
    const { env } = await mkEnv({}, { segments: 1, plannerStatus: (n) => (n === 1 ? 503 : undefined) });
    const seen: string[] = [];
    const c = createClipController({ ...env, onChange: () => void seen.push(c.views.get("shopee:1")?.message ?? "") });
    await c.confirm(product(), 10);
    const i = seen.indexOf("Gemini ไม่ว่างชั่วคราว กำลังลองใหม่ (1/3)…");
    expect(i).toBeGreaterThanOrEqual(0);
    // once the plan succeeds the row shows stage text again, never the retry notice
    expect(seen.slice(i + 1).length).toBeGreaterThan(0);
    expect(seen.slice(i + 1).some((m) => m.includes("กำลังลองใหม่"))).toBe(false);
    expect(c.views.get("shopee:1")?.message).not.toContain("กำลังลองใหม่");
  });
});
