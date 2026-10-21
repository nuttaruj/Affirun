import { describe, expect, it, vi } from "vitest";
import { OVERLAY_FAILED_TEXT, createClipController, overlayVideoId, type ClipEnv } from "../../entrypoints/sidepanel/clips";
import type { ClipJob, ClipResult } from "../../lib/clip/job";
import { getJob, getVideo, putJob, putVideo } from "../../lib/db";
import type { OverlayRenderer } from "../../lib/overlay/render";
import { LEGACY_STYLE, type TextStyle } from "../../lib/style/catalog";
import { NOW } from "../clock";
import { KEY, MP4, product, setup } from "../clip/fake";

const RAW = new Blob([MP4]);
const WITH_TEXT = new Blob([MP4, MP4]);

const mk = async (text: TextStyle | undefined, over: Partial<ClipEnv> = {}, jobOver: Partial<ClipJob> = {}, storeRaw = true) => {
  const s = await setup({ segments: 2 });
  const urls = new Map<string, Blob>();
  let n = 0;
  const env: ClipEnv = {
    db: s.db,
    getKey: async () => KEY,
    fetchImpl: s.fake.fetchImpl,
    engine: { now: () => NOW },
    download: vi.fn(async () => 1),
    createObjectURL: (b) => {
      const u = `blob:test/${++n}`;
      urls.set(u, b);
      return u;
    },
    revokeObjectURL: () => undefined,
    onChange: () => undefined,
    ...over,
  };
  const job: ClipJob = {
    id: "job-1", productId: "shopee:1", itemId: "1", status: "done", createdAt: NOW.toISOString(), seconds: 20, requestedSeconds: 20, state: "done",
    segments: [{ status: "completed" }, { status: "completed" }], costUsd: 2, costEstimated: true, videoId: "job-1",
    plan: { segments: [], postCaption: "c", hashtags: [], overlay: { title: "ชื่อ", callouts: ["หนึ่ง", "สอง"] } },
    ...(text ? { style: { ...LEGACY_STYLE, text } } : {}),
    ...jobOver,
  };
  await putJob(s.db, job);
  if (storeRaw) await putVideo(s.db, { id: "job-1", jobId: "job-1", blob: RAW, createdAt: NOW.toISOString() });
  const runClip = vi.fn(async (..._a: unknown[]): Promise<ClipResult> => ({ jobId: "job-1", state: "done", seconds: 20, blob: RAW, costUsd: 2, costEstimated: true }));
  return { ...s, env: { ...env, runClip }, urls, runClip };
};

describe("overlay in the controller (fake renderer)", () => {
  it("success: stores both clips, shows and downloads the clip with text once", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db, urls, fake } = await mk("promo", { renderOverlay: render });
    const c = createClipController(env);
    await c.confirm(product(), 20);

    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0]![0]).toMatchObject({ blob: RAW, textStyle: "promo", overlay: { title: "ชื่อ", callouts: ["หนึ่ง", "สอง"] } });
    const v = c.views.get("shopee:1")!;
    expect(urls.get(v.blobUrl!)).toBe(WITH_TEXT);
    expect(v.reason).toBeUndefined();
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(env.download).toHaveBeenCalledWith({ url: v.blobUrl, filename: "Affirun/1.mp4", conflictAction: "uniquify", saveAs: false });
    expect((await getVideo(db, "job-1"))?.blob).toBeDefined();
    expect((await getVideo(db, overlayVideoId("job-1")))?.blob.size).toBe(WITH_TEXT.size);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job).toMatchObject({ videoId: "job-1", overlayVideoId: overlayVideoId("job-1") });
    expect(job.downloadedAt).toBe(NOW.toISOString());
    expect(fake.calls).toHaveLength(0);

    // download again uses the clip with text; a reopened panel shows it too and downloads nothing
    await c.download("shopee:1");
    expect(env.download).toHaveBeenCalledTimes(2);
    const again = createClipController({ ...env, resumeJobs: async () => [] });
    await again.mount();
    expect(urls.get(again.views.get("shopee:1")!.blobUrl!)?.size).toBe(WITH_TEXT.size);
    expect(env.download).toHaveBeenCalledTimes(2);
  });

  it("renderer throws: the raw clip is downloaded once with the Thai reason, nothing is sent", async () => {
    const render = vi.fn<OverlayRenderer>(async () => {
      throw new Error("no H.264 encoder");
    });
    const { env, db, urls, fake } = await mk("neon", { renderOverlay: render });
    const c = createClipController(env);
    await c.confirm(product(), 20);

    const v = c.views.get("shopee:1")!;
    expect(v.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(OVERLAY_FAILED_TEXT).toBe("ใส่ตัวหนังสือไม่สำเร็จ ได้คลิปไม่มีตัวหนังสือ");
    expect(urls.get(v.blobUrl!)).toBe(RAW);
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(env.download).toHaveBeenCalledWith(expect.objectContaining({ url: v.blobUrl }));
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
    expect(((await getJob(db, "job-1")) as ClipJob).overlayVideoId).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });

  it("every overlay item dropped (empty overlay): the renderer is never called and the raw clip is downloaded", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const plan = { segments: [], postCaption: "c", hashtags: [], overlay: { title: "", callouts: [] } };
    const { env, urls } = await mk("promo", { renderOverlay: render }, { plan });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(render).not.toHaveBeenCalled();
    const v = c.views.get("shopee:1")!;
    expect(urls.get(v.blobUrl!)).toBe(RAW);
    expect(v.reason).toBeUndefined();
    expect(env.download).toHaveBeenCalledTimes(1);
  });

  it("text style none, or a job with no style: the renderer is never called and the raw clip is downloaded", async () => {
    for (const text of ["none", undefined] as const) {
      const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
      const { env, urls } = await mk(text, { renderOverlay: render });
      const c = createClipController(env);
      await c.confirm(product(), 20);
      expect(render).not.toHaveBeenCalled();
      expect(urls.get(c.views.get("shopee:1")!.blobUrl!)).toBe(RAW);
      expect(env.download).toHaveBeenCalledTimes(1);
    }
  });

  it("downloadedAt still gates: a clip already downloaded is not rendered or downloaded again", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env } = await mk("minimal", { renderOverlay: render }, { downloadedAt: NOW.toISOString() });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    expect(render).not.toHaveBeenCalled();
    expect(env.download).not.toHaveBeenCalled();
  });

  it("the raw clip is stored before the renderer runs, and the overlay clip is not yet", async () => {
    const seen: string[] = [];
    let dbRef!: IDBDatabase;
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

  it("render succeeds but saving fails: the raw clip is downloaded with the reason, no overlay record", async () => {
    let dbRef!: IDBDatabase;
    const render = vi.fn<OverlayRenderer>(async () => {
      const real = dbRef.transaction.bind(dbRef);
      vi.spyOn(dbRef, "transaction").mockImplementation(((store: string, mode?: IDBTransactionMode) => {
        if (store === "videos" && mode === "readwrite") throw new Error("quota");
        return real(store, mode);
      }) as typeof dbRef.transaction);
      return WITH_TEXT;
    });
    const { env, db, urls } = await mk("premium", { renderOverlay: render });
    dbRef = db;
    const c = createClipController(env);
    await c.confirm(product(), 20);
    vi.restoreAllMocks();
    const v = c.views.get("shopee:1")!;
    expect(v.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(urls.get(v.blobUrl!)).toBe(RAW);
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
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

  it("a render cut short by a closed panel is retried once on mount, then the clip with text is downloaded", async () => {
    const render = vi.fn<OverlayRenderer>(async () => WITH_TEXT);
    const { env, db, urls } = await mk("promo", { renderOverlay: render });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(render).toHaveBeenCalledTimes(1);
    expect(urls.get(c.views.get("shopee:1")!.blobUrl!)).toBe(WITH_TEXT);
    expect(env.download).toHaveBeenCalledTimes(1);
    expect(((await getJob(db, "job-1")) as ClipJob).downloadedAt).toBeTruthy();
    // a third open does nothing more
    await createClipController({ ...env, resumeJobs: async () => [] }).mount();
    expect(render).toHaveBeenCalledTimes(1);
    expect(env.download).toHaveBeenCalledTimes(1);
  });

  it("if the retry on mount fails too, the raw clip is downloaded with the reason", async () => {
    const render = vi.fn<OverlayRenderer>(async () => {
      throw new Error("no encoder");
    });
    const { env } = await mk("promo", { renderOverlay: render });
    const c = createClipController({ ...env, resumeJobs: async () => [] });
    await c.mount();
    expect(render).toHaveBeenCalledTimes(1);
    expect(c.views.get("shopee:1")!.reason).toBe(OVERLAY_FAILED_TEXT);
    expect(env.download).toHaveBeenCalledTimes(1);
  });

  it("delete removes both stored clips", async () => {
    const { env, db } = await mk("cute", { renderOverlay: async () => WITH_TEXT });
    const c = createClipController(env);
    await c.confirm(product(), 20);
    await c.remove("shopee:1");
    expect(await getVideo(db, "job-1")).toBeUndefined();
    expect(await getVideo(db, overlayVideoId("job-1"))).toBeUndefined();
  });
});
