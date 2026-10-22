import { describe, expect, it, vi } from "vitest";
import { OVERLAY_FAILED_TEXT, PUBLISH_FAILED_TEXT, createClipController, type ClipEnv } from "../../src/core/clip/controller";
import { overlayVideoId } from "../../src/core/clip/db";
import type { ClipJob, ClipResult } from "../../src/core/clip/job";
import type { OverlayRenderer } from "../../src/core/overlay/render";
import { LEGACY_STYLE, type TextStyle } from "../../src/core/style/catalog";
import { NOW } from "../clock";
import { KEY, MP4, product, setup } from "../clip/fake";
import { getJob, getVideo, putJob, putVideo, upsertProducts } from "../memdb";

const RAW = new Blob([MP4]);
const WITH_TEXT = new Blob([MP4, MP4]);

const mk = async (text: TextStyle | undefined, over: Partial<ClipEnv> = {}, jobOver: Partial<ClipJob> = {}, storeRaw = true) => {
  const s = await setup({ segments: 2 });
  await upsertProducts(s.db, [product({ affiliateLink: "https://s.shopee.co.th/aff", productUrl: "javascript:alert(1)" })]);
  const env: ClipEnv = {
    db: s.db,
    getKey: async () => KEY,
    fetchImpl: s.fake.fetchImpl,
    engine: { now: () => NOW },
    onChange: () => undefined,
    ...over,
  };
  const job: ClipJob = {
    id: "job-1", productId: "shopee:1", itemId: "1", status: "done", createdAt: NOW.toISOString(), seconds: 20, requestedSeconds: 20, state: "done",
    segments: [{ status: "completed" }, { status: "completed" }], costUsd: 2, costEstimated: true, videoId: "job-1",
    plan: { segments: [], postCaption: "c", hashtags: ["#h"], overlay: { title: "ชื่อ", callouts: ["หนึ่ง", "สอง"] } },
    ...(text ? { style: { ...LEGACY_STYLE, text } } : {}),
    ...jobOver,
  };
  await putJob(s.db, job);
  if (storeRaw) await putVideo(s.db, { id: "job-1", jobId: "job-1", blob: RAW, createdAt: NOW.toISOString() });
  const runClip = vi.fn(async (..._a: unknown[]): Promise<ClipResult> => ({ jobId: "job-1", state: "done", seconds: 20, blob: RAW, costUsd: 2, costEstimated: true }));
  return { ...s, env: { ...env, runClip }, runClip };
};

describe("overlay in the controller (fake renderer)", () => {
  it("success: stores both clips, shows the clip with text, and writes the meta file last, once", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db, fake } = await mk("promo", { renderOverlay: render });
    const c = createClipController(env);
    await c.confirm(product(), 20);

    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0]![0]).toMatchObject({ blob: RAW, textStyle: "promo", overlay: { title: "ชื่อ", callouts: ["หนึ่ง", "สอง"] } });
    const v = c.views.get("shopee:1")!;
    expect(v.videoId).toBe(overlayVideoId("job-1"));
    expect(v.reason).toBeUndefined();
    expect((await getVideo(db, "job-1"))?.blob).toBeDefined();
    expect((await getVideo(db, overlayVideoId("job-1")))?.blob.size).toBe(WITH_TEXT.size);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job).toMatchObject({ videoId: "job-1", overlayVideoId: overlayVideoId("job-1") });
    expect(job.publishedAt).toBe(NOW.toISOString());
    // the meta file the posters read: complete, and only the https link survives
    expect(db.metas.get("job-1")).toEqual({ jobId: "job-1", itemId: "1", title: "กระบอกน้ำ", caption: "c", hashtags: ["#h"], affiliateLink: "https://s.shopee.co.th/aff", productUrl: null, createdAt: NOW.toISOString() });
    expect(fake.calls).toHaveLength(0);

    // a reopened app shows the clip with text and renders/publishes nothing more
    const again = createClipController({ ...env, resumeJobs: async () => [] });
    await again.mount();
    expect(again.views.get("shopee:1")!.videoId).toBe(overlayVideoId("job-1"));
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("the meta file is written after the overlay clip, never before", async () => {
    const order: string[] = [];
    const { env, db } = await mk("promo", {
      renderOverlay: async () => {
        order.push(db.metas.has("job-1") ? "meta before render" : "render");
        return WITH_TEXT;
      },
    });
    const put = db.putVideo.bind(db);
    db.putVideo = async (v) => (order.push(`video ${v.id}`), put(v));
    const putM = db.putMeta.bind(db);
    db.putMeta = async (m) => (order.push("meta"), putM(m));
    await createClipController(env).confirm(product(), 20);
    expect(order).toEqual(["render", "video job-1.overlay", "meta"]);
  });

  it("renderer throws: the raw clip stays with the Thai reason, the meta file is still written, nothing is sent", async () => {
    const render = vi.fn<OverlayRenderer>(async () => {
      throw new Error("no H.264 encoder");
    });
    const { env, db, fake } = await mk("neon", { renderOverlay: render });
    const c = createClipController(env);
    await c.confirm(product(), 20);

    const v = c.views.get("shopee:1")!;
    expect(v.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(OVERLAY_FAILED_TEXT).toBe("ใส่ตัวหนังสือไม่สำเร็จ ได้คลิปไม่มีตัวหนังสือ");
    expect(v.videoId).toBe("job-1");
    expect(db.metas.has("job-1")).toBe(true);
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
    expect(((await getJob(db, "job-1")) as ClipJob).overlayVideoId).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });

  it("no renderer wired: same as a failed render", async () => {
    const { env } = await mk("neon", {});
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")!.reason).toBe(OVERLAY_FAILED_TEXT);
  });

  it("every overlay item dropped (empty overlay): the renderer is never called and the raw clip is published", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const plan = { segments: [], postCaption: "c", hashtags: [], overlay: { title: "", callouts: [] } };
    const { env, db } = await mk("promo", { renderOverlay: render }, { plan });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(render).not.toHaveBeenCalled();
    const v = c.views.get("shopee:1")!;
    expect(v.videoId).toBe("job-1");
    expect(v.reason).toBeUndefined();
    expect(db.metas.has("job-1")).toBe(true);
  });

  it("text style none, or a job with no style: the renderer is never called and the raw clip is published", async () => {
    for (const text of ["none", undefined] as const) {
      const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
      const { env, db } = await mk(text, { renderOverlay: render });
      const c = createClipController(env);
      await c.confirm(product(), 20);
      expect(render).not.toHaveBeenCalled();
      expect(c.views.get("shopee:1")!.videoId).toBe("job-1");
      expect(db.metas.has("job-1")).toBe(true);
    }
  });

  it("publishedAt still gates: a clip already published is not rendered or described again", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db } = await mk("minimal", { renderOverlay: render }, { publishedAt: NOW.toISOString() });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(render).not.toHaveBeenCalled();
    expect(db.metas.size).toBe(0);
  });

  it("the raw clip is stored before the renderer runs, and the overlay clip is not yet", async () => {
    const seen: string[] = [];
    let dbRef!: Awaited<ReturnType<typeof mk>>["db"];
    const render = vi.fn<OverlayRenderer>(async () => {
      seen.push((await getVideo(dbRef, "job-1")) ? "raw stored" : "raw missing");
      seen.push((await getVideo(dbRef, overlayVideoId("job-1"))) ? "overlay stored" : "overlay not yet");
      return WITH_TEXT;
    });
    const { env, db } = await mk("promo", { renderOverlay: render }, {}, false);
    dbRef = db;
    // the engine's part: it stores the raw clip, then reports done
    const runClip = vi.fn(async (..._a: unknown[]): Promise<ClipResult> => {
      await putVideo(db, { id: "job-1", jobId: "job-1", blob: RAW, createdAt: NOW.toISOString() });
      return { jobId: "job-1", state: "done", seconds: 20, blob: RAW, costUsd: 2, costEstimated: true };
    });
    await createClipController({ ...env, runClip }).confirm(product(), 20);
    expect(seen).toEqual(["raw stored", "overlay not yet"]);
  });

  it("render succeeds but saving fails: the raw clip stays with the reason, no overlay record", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db } = await mk("premium", { renderOverlay: render });
    db.failNext.putVideo = new Error("disk full");
    const c = createClipController(env);
    await c.confirm(product(), 20);
    const v = c.views.get("shopee:1")!;
    expect(v.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(v.videoId).toBe("job-1");
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
  });

  it("a done job with no plan still gets a meta file (empty caption and hashtags), not a silent skip", async () => {
    const { env, db } = await mk("none", {}, { plan: undefined });
    await createClipController(env).confirm(product(), 20);
    expect(db.metas.get("job-1")).toMatchObject({ caption: "", hashtags: [], title: "กระบอกน้ำ" });
  });

  it("the meta file cannot be written: the clip stays listed with the reason, and a later open tries again", async () => {
    const { env, db } = await mk("none", {});
    db.failNext.putMeta = new Error("disk full");
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")!.reason).toBe(PUBLISH_FAILED_TEXT);
    expect(db.metas.size).toBe(0);
    expect(((await getJob(db, "job-1")) as ClipJob).publishedAt).toBeUndefined();
    await createClipController({ ...env, resumeJobs: async () => [] }).mount();
    expect(db.metas.has("job-1")).toBe(true);
  });

  it("the fallback reason is appended to an existing reason", async () => {
    const { env } = await mk("clean", {
      renderOverlay: async () => {
        throw new Error("x");
      },
    });
    const runClip = vi.fn(async (..._a: unknown[]): Promise<ClipResult> => ({ jobId: "job-1", state: "done", seconds: 10, blob: RAW, costUsd: 1, costEstimated: true, reason: "ได้คลิปสั้นกว่าที่ขอ" }));
    const c = createClipController({ ...env, runClip });
    await c.confirm(product(), 20);
    expect(c.views.get("shopee:1")!.reason).toBe(`ได้คลิปสั้นกว่าที่ขอ · ${OVERLAY_FAILED_TEXT}`);
  });

  it("a render cut short by a closed app is retried once on mount, then the meta file is written", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db } = await mk("promo", { renderOverlay: render });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(render).toHaveBeenCalledTimes(1);
    expect(c.views.get("shopee:1")!.videoId).toBe(overlayVideoId("job-1"));
    expect(db.metas.has("job-1")).toBe(true);
    expect(((await getJob(db, "job-1")) as ClipJob).publishedAt).toBeTruthy();
    // a third open does nothing more
    await createClipController({ ...env, resumeJobs: async () => [] }).mount();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("if the retry on mount fails too, the raw clip stays with the reason and is published", async () => {
    const render = vi.fn<OverlayRenderer>(async () => {
      throw new Error("no encoder");
    });
    const { env, db } = await mk("promo", { renderOverlay: render });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(render).toHaveBeenCalledTimes(1);
    expect(c.views.get("shopee:1")!.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(db.metas.has("job-1")).toBe(true);
  });

  it("delete removes both stored clips and the meta file", async () => {
    const { env, db } = await mk("cute", { renderOverlay: async () => WITH_TEXT });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(db.metas.has("job-1")).toBe(true);
    await c.remove("shopee:1");
    expect(await getVideo(db, "job-1")).toBeUndefined();
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
    expect(db.metas.has("job-1")).toBe(false);
    expect(c.views.has("shopee:1")).toBe(false);
  });
});
