import { describe, expect, it, vi } from "vitest";
import { NEEDS_RECONCILE_TEXT, PAUSED_AT_START_TEXT, createClipController, type ClipEnv } from "../../src/core/clip/controller";
import { estimate } from "../../src/core/clip/cost";
import { CLIP_LENGTHS, confirmText } from "../../src/core/clip/format";
import { ClipRefusedError } from "../../src/core/clip/run";
import type { ClipJob, ClipResult } from "../../src/core/clip/job";
import { NOW } from "../clock";
import { getJob, getVideo, putJob, putVideo, upsertProducts } from "../memdb";
import { KEY, MP4, planJson, product, setup } from "../clip/fake";

const mkEnv = async (over: Partial<ClipEnv> = {}, opts: Parameters<typeof setup>[0] = { segments: 2 }) => {
  const s = await setup(opts);
  const clipped: number[] = [];
  const env: ClipEnv = {
    db: s.db,
    getKey: async () => KEY,
    fetchImpl: s.fake.fetchImpl,
    images: s.deps.images,
    engine: { sleep: async () => undefined, intervalMs: 1, newId: () => "job-1", now: () => NOW },
    onClipped: () => void clipped.push(1),
    onChange: () => undefined,
    ...over,
  };
  return { ...s, env, clipped };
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
    expect(c.busyIds()).toEqual([p.id]);
    await vi.waitFor(() => expect(runClip).toHaveBeenCalledTimes(1));
    await c.confirm(p, 20);
    expect(runClip).toHaveBeenCalledTimes(1);
    release(doneResult({ state: "failed", blob: undefined, reason: "x" }));
    await first;
    expect(c.isBusy(p.id)).toBe(false);
  });
});

describe("mount / resume", () => {
  it("the app start (mount) makes no request at all: unfinished jobs are listed as paused and wait for the click", async () => {
    const { env, db, fake } = await mkEnv();
    await putJob(db, clipJob());
    await putJob(db, clipJob({ id: "job-2", productId: "shopee:2", itemId: "2", state: "failed", status: "failed", segments: [{ status: "completed", interactionId: "int-5" }, { status: "failed" }] }));
    const resumeJobs = vi.fn(async () => []);
    const recoverJobs = vi.fn(async () => []);
    const c = createClipController({ ...env, resumeJobs, recoverJobs });
    await c.mount();
    expect(resumeJobs).not.toHaveBeenCalled();
    expect(recoverJobs).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "paused", message: PAUSED_AT_START_TEXT });
    expect(c.isBusy("shopee:1")).toBe(true);
    expect(c.isBusy("shopee:other")).toBe(false);
  });

  it("the resume click (resume) calls resumeJobs once, locks everything while it runs, and locks items with unfinished jobs afterwards", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob());
    let release!: (r: ClipResult[]) => void;
    const resumeJobs = vi.fn(() => new Promise<ClipResult[]>((r) => (release = r)));
    const c = createClipController({ ...env, resumeJobs });
    await c.mount();
    const m = c.resume();
    void c.resume();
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

  it("a resumed job that finishes starts the cooldown and shows the video", async () => {
    const { env, db, clipped } = await mkEnv();
    await upsertProducts(db, [product()]);
    await putJob(db, clipJob());
    const resumeJobs = vi.fn(async () => [doneResult()]);
    const c = createClipController({ ...env, resumeJobs });
    await c.mount();
    await c.resume();
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", videoId: "job-1" });
    expect(clipped).toHaveLength(1);
  });

  it("shows a saved done clip from the files after reopening", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1", publishedAt: NOW.toISOString() }));
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(c.views.get("shopee:1")?.videoId).toBe("job-1");
    expect(c.isBusy("shopee:1")).toBe(false);
  });

  it("a done job whose video file is gone is not listed", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1", publishedAt: NOW.toISOString() }));
    const c = createClipController(env);
    await c.mount();
    expect(c.views.has("shopee:1")).toBe(false);
  });
});

describe("result actions (real engine, fake Gemini)", () => {
  it("a 20 s clip finishes, starts the cooldown, writes its meta file, totals cost, and delete removes the files", async () => {
    const { env, db, clipped } = await mkEnv();
    const p = product({ affiliateLink: "https://s.shopee.co.th/x" });
    await upsertProducts(db, [p]);
    const c = createClipController(env);
    await c.confirm(p, 20);
    const v = c.views.get(p.id)!;
    expect(v).toMatchObject({ phase: "done", seconds: 20, videoId: "job-1", title: "กระบอกน้ำ", link: "https://s.shopee.co.th/x" });
    expect(clipped).toHaveLength(1);
    expect(c.totalCostUsd()).toBeCloseTo(v.costUsd, 6);
    expect(v.costUsd).toBeGreaterThan(0);

    // done -> the meta file: caption and hashtags of the plan, the product link, written once
    expect(db.metas.get("job-1")).toEqual({
      jobId: "job-1", itemId: "1", title: "กระบอกน้ำ", caption: "คำบรรยายโพสต์", hashtags: ["#รีวิว"], affiliateLink: "https://s.shopee.co.th/x", productUrl: null, createdAt: NOW.toISOString(),
    });
    expect(((await getJob(db, v.jobId!)) as ClipJob).publishedAt).toBe(NOW.toISOString());

    const jobId = v.jobId!;
    await c.remove(p.id);
    expect(c.views.has(p.id)).toBe(false);
    // Only the files go: the job row (dismissed) and its cost stay, so the total never drops.
    expect(await getJob(db, jobId)).toMatchObject({ dismissed: true, state: "done" });
    expect(await getVideo(db, jobId)).toBeUndefined();
    expect(db.metas.has(jobId)).toBe(false);
    expect(c.totalCostUsd()).toBeCloseTo(v.costUsd, 6);
  });

  it("the total sums every job ever run, including a re-run of the same product, and survives a restart", async () => {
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

  it("a saved done clip that was already published, reopened and re-reported by a resume, writes nothing again", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob({ state: "done", status: "done", videoId: "job-1", publishedAt: NOW.toISOString() }));
    await putVideo(db, { id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    const c = createClipController({ ...env, resumeJobs: async () => [doneResult()] });
    await c.mount();
    await c.resume();
    expect(db.metas.size).toBe(0);
  });

  it("a refused busy/unfinished start keeps the existing row and shows a notice", async () => {
    const { env } = await mkEnv();
    const c = createClipController({ ...env, runClip: async () => doneResult() });
    await c.confirm(product(), 20);
    const before = { ...c.views.get("shopee:1")! };
    const refuse = createClipController({ ...env, runClip: async () => { throw new ClipRefusedError("unfinished", "x"); } });
    refuse.views.set("shopee:1", before);
    await refuse.confirm(product(), 20);
    expect(refuse.views.get("shopee:1")).toEqual(before);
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

  it("a failed delete keeps the row and says so", async () => {
    const { env, db } = await mkEnv();
    const c = createClipController({ ...env, runClip: async () => doneResult() });
    await c.confirm(product(), 20);
    db.failNext.removeClip = new Error("denied");
    await expect(c.remove("shopee:1")).resolves.toBeUndefined();
    expect(c.views.get("shopee:1")?.videoId).toBeDefined();
    expect(c.views.get("shopee:1")?.reason).toBe("ลบไม่สำเร็จ ลองอีกครั้ง");
  });

  it("a job resumeJobs does not report on is shown as paused, not 'resuming' for ever", async () => {
    const { env, db } = await mkEnv();
    await putJob(db, clipJob());
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    await c.resume();
    expect(c.views.get("shopee:1")?.phase).toBe("paused");
    expect(c.isBusy("shopee:1")).toBe(true);
  });

  it("the resume click recovers a failed job's finished first segment with GET only, then writes its meta file once", async () => {
    const { env, db, fake } = await mkEnv();
    await upsertProducts(db, [product()]);
    await putJob(db, clipJob({ plan: planJson(2), state: "failed", status: "failed", reason: "segment 1: HTTP 400", costUsd: 1.02, segments: [{ status: "completed", interactionId: "int-1", costUsd: 1 }, { status: "failed" }] }));
    const c = createClipController(env);
    await c.mount();
    expect(fake.calls).toHaveLength(0);
    await c.resume();
    expect(fake.posts()).toHaveLength(0);
    expect(fake.calls.filter((x) => x.method === "GET").length).toBe(1);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", seconds: 10, reason: "segment 1: HTTP 400 · ได้คลิป 10 วินาที จากช่วงแรก" });
    expect(db.metas.has("job-1")).toBe(true);
    // a second start finds a done clip: no GET, nothing written again
    const getsBefore = fake.calls.length;
    await createClipController(env).mount();
    expect(fake.calls.length).toBe(getsBefore);
    expect(((await getJob(db, "job-1")) as ClipJob).publishedAt).toBeTruthy();
    expect((await getVideo(db, "job-1"))?.blob.size).toBe(MP4.length);
  });

  it("a missing provider key on resume shows the key message", async () => {
    const { env, db } = await mkEnv({ getKey: async () => "" });
    await putJob(db, clipJob());
    const c = createClipController(env);
    await c.mount();
    await c.resume();
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "paused", reason: "ต้องใส่ key ของ Gemini เพื่อทำต่อ" });
  });

  it("a missing key shows a Thai message and sends nothing", async () => {
    const { env, fake } = await mkEnv({ getKey: async () => "" });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed", message: "ยังไม่ได้ตั้ง Gemini API key" });
    expect(fake.calls).toHaveLength(0);
  });

  it("without a picture source a click stops before any request", async () => {
    const { env, fake } = await mkEnv({ images: undefined });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed" });
    expect(c.views.get("shopee:1")?.message).toContain("ไม่มีรูปสินค้า");
    expect(fake.calls).toHaveLength(0);
  });

  it("the meta file is written after the raw clip is stored, never before", async () => {
    const { env, db } = await mkEnv();
    await upsertProducts(db, [product()]);
    const order: string[] = [];
    const putV = db.putVideo.bind(db);
    db.putVideo = async (v) => (order.push(`video ${v.id}`), putV(v));
    const putM = db.putMeta.bind(db);
    db.putMeta = async (m) => (order.push("meta"), putM(m));
    await createClipController(env).confirm(product(), 20);
    expect(order).toEqual(["video job-1", "meta"]);
  });

  it("a 30 s cap: a longer request runs as 3 segments, 30 s, never more", async () => {
    const { env, fake } = await mkEnv({}, { segments: 3 });
    await upsertProducts(env.db as never, [product()]);
    expect(CLIP_LENGTHS).toEqual([10, 20, 30]);
    expect(estimate(99)).toMatchObject({ seconds: 30, segments: 3, allowed: true });
    const c = createClipController(env);
    await c.confirm(product(), 99);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", seconds: 30 });
    expect(fake.interactionPosts()).toHaveLength(3);
  });

  it("the meta file never carries a key", async () => {
    const { env, db } = await mkEnv();
    await upsertProducts(db, [product()]);
    await createClipController(env).confirm(product(), 10);
    expect(JSON.stringify([...db.metas.values(), ...db.jobs.values()])).not.toContain(KEY);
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
