import { describe, expect, it, vi } from "vitest";
import { createClipController, type ClipEnv } from "../../entrypoints/sidepanel/clips";
import type { ClipJob } from "../../lib/clip/job";
import { KEY_REJECTED_REASON, STORAGE_FAILED_REASON, resumeJobs, runClip } from "../../lib/clip/run";
import { getJob, putJob, upsertProducts } from "../../lib/db";
import { setupOr } from "../openrouter/fake";
import { KEY, planJson, product, setup } from "./fake";

const savedJob = (over: Partial<ClipJob> = {}): ClipJob => ({
  id: "j", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 10, requestedSeconds: 10, state: "generating",
  segments: [{ status: "submitted", interactionId: "int-9" }], plan: planJson(1), costUsd: 0, costEstimated: true, ...over,
});

/** A db whose video store refuses writes the way a full disk does. */
const fullDisk = (db: IDBDatabase): IDBDatabase =>
  new Proxy(db, {
    get(t, p) {
      if (p === "transaction") {
        return (names: string | string[], mode?: IDBTransactionMode) => {
          if (names === "videos" && mode === "readwrite") throw new DOMException("quota", "QuotaExceededError");
          return t.transaction(names, mode);
        };
      }
      const v = (t as unknown as Record<string | symbol, unknown>)[p];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

describe("resume without the provider key", () => {
  it("a Gemini job is left untouched with 0 requests", async () => {
    const { db, fake, deps } = await setup();
    const job = savedJob();
    await putJob(db, job);
    const out = await resumeJobs({ ...deps, apiKey: "" });
    expect(out).toEqual([expect.objectContaining({ jobId: "j", state: "generating", reason: "ต้องใส่ key ของ Gemini เพื่อทำต่อ" })]);
    expect(fake.calls).toHaveLength(0);
    expect(await getJob(db, "j")).toEqual(job);
  });

  it("it resumes normally once the key is back", async () => {
    const { db, deps } = await setup();
    await putJob(db, savedJob());
    expect((await resumeJobs(deps))[0]).toMatchObject({ jobId: "j", state: "done" });
  });
});

describe("storage errors after a paid video", () => {
  it("Gemini: download_failed keeps ids and cost; a resume re-downloads and saves without a new POST", async () => {
    const { db, fake, deps } = await setup();
    const r = await runClip(product(), { seconds: 10, confirm: true }, { ...deps, db: fullDisk(db) });
    expect(r).toMatchObject({ state: "download_failed", reason: STORAGE_FAILED_REASON });
    expect(r.blob).toBeUndefined();
    expect(r.costUsd).toBeGreaterThan(1);
    const saved = (await getJob(db, "job-1")) as ClipJob;
    expect(saved).toMatchObject({ state: "download_failed", reason: STORAGE_FAILED_REASON });
    expect(saved.costUsd).toBeCloseTo(r.costUsd, 6);
    expect(saved.segments[0]).toMatchObject({ status: "completed", interactionId: "int-1" });

    const [r2] = await resumeJobs(deps);
    expect(r2).toMatchObject({ jobId: "job-1", state: "done" });
    expect(r2!.blob?.size).toBeGreaterThan(0);
    expect(fake.interactionPosts()).toHaveLength(1);
    expect(fake.posts().filter((c) => c.url.includes("generateContent"))).toHaveLength(1);
    expect(r2!.costUsd).toBeCloseTo(r.costUsd, 6);
  });

  it("OpenRouter: same", async () => {
    const { db, fake, deps } = await setupOr();
    const r = await runClip(product(), { seconds: 8, confirm: true }, { ...deps, db: fullDisk(db) });
    expect(r).toMatchObject({ state: "download_failed", reason: STORAGE_FAILED_REASON });
    expect(((await getJob(db, "job-1")) as ClipJob).costUsd).toBeGreaterThan(0.5);
    expect((await resumeJobs(deps))[0]).toMatchObject({ state: "done" });
    expect(fake.videoPosts()).toHaveLength(1);
  });

  it("the panel shows the storage reason and a paused, resumable item", async () => {
    const { db, deps } = await setup();
    const c = createClipController({ db: fullDisk(db), getKey: async () => KEY, fetchImpl: deps.fetchImpl, engine: { ...deps }, download: vi.fn(), onChange: () => undefined });
    await c.confirm(product(), 10);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "paused", reason: STORAGE_FAILED_REASON });
    expect(c.isBusy("shopee:1")).toBe(true);
    expect(c.totalCostUsd()).toBeGreaterThan(1);
  });
});

describe("a rejected key on the status GET", () => {
  it("Gemini: 401 pauses with the key message, keeps ids, and a resume finishes without a new POST", async () => {
    let denied = true;
    const { db, fake, deps } = await setup({ getStatus: (id) => (denied && id === "int-1" ? 401 : undefined) });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r).toMatchObject({ state: "generating", reason: KEY_REJECTED_REASON });
    const saved = (await getJob(db, "job-1")) as ClipJob;
    expect(saved).toMatchObject({ state: "generating", reason: KEY_REJECTED_REASON });
    expect(saved.segments[0]).toMatchObject({ interactionId: "int-1", status: "submitted" });
    denied = false;
    expect((await resumeJobs(deps))[0]).toMatchObject({ state: "done" });
    expect(fake.interactionPosts()).toHaveLength(1);
  });
});

describe("an unfinished job blocks a new paid job for the item", () => {
  it.each(["generating", "download_failed", "needs_reconcile", "planning"] as const)("%s -> refused with 0 requests, until it is dismissed", async (state) => {
    const { db, fake, deps } = await setup();
    await putJob(db, savedJob({ state, status: state }));
    await expect(runClip(product(), { seconds: 10, confirm: true }, deps)).rejects.toMatchObject({ code: "unfinished" });
    expect(fake.calls).toHaveLength(0);
    await putJob(db, savedJob({ state, status: state, dismissed: true }));
    expect((await runClip(product(), { seconds: 10, confirm: true }, deps)).state).toBe("done");
  });

  it("a finished or failed job does not block", async () => {
    const { db, deps } = await setup();
    await putJob(db, savedJob({ state: "failed", status: "failed" }));
    expect((await runClip(product(), { seconds: 10, confirm: true }, deps)).state).toBe("done");
  });
});

describe("cross-window lock", () => {
  it("two runs of the same item: one sends, the other is refused as busy", async () => {
    const { fake, deps } = await setup();
    const results = await Promise.allSettled([runClip(product(), { seconds: 10, confirm: true }, deps), runClip(product(), { seconds: 10, confirm: true }, { ...deps, newId: () => "job-2" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "busy" } });
    expect(fake.interactionPosts()).toHaveLength(1);
  });

  it("a second panel's resume neither fails a live planning job nor sends again", async () => {
    const { db, fake, deps } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = deps.fetchImpl!;
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("generateContent")) await gate;
      return inner(input, init);
    }) as typeof fetch;
    const live = runClip(product(), { seconds: 10, confirm: true }, { ...deps, fetchImpl: slow });
    await vi.waitFor(async () => expect(((await getJob(db, "job-1")) as ClipJob | undefined)?.state).toBe("planning"));
    const out = await resumeJobs({ ...deps, fetchImpl: slow });
    expect(out).toEqual([expect.objectContaining({ jobId: "job-1", reason: "กำลังทำงานอยู่ในหน้าต่างอื่น" })]);
    expect(((await getJob(db, "job-1")) as ClipJob).state).toBe("planning");
    release();
    expect((await live).state).toBe("done");
    expect(fake.interactionPosts()).toHaveLength(1);
  });

  it("two controllers on one database make no duplicate POST", async () => {
    const { db, fake, deps } = await setup();
    await upsertProducts(db, [product()]);
    const mk = () => {
      const env: ClipEnv = { db, getKey: async () => KEY, fetchImpl: deps.fetchImpl, engine: { ...deps }, download: vi.fn(), createObjectURL: () => "blob:x", revokeObjectURL: () => undefined, onChange: () => undefined };
      return createClipController(env);
    };
    const a = mk();
    const b = mk();
    await Promise.all([a.confirm(product(), 10), b.confirm(product(), 10)]);
    expect(fake.interactionPosts()).toHaveLength(1);
    const done = [a, b].filter((c) => c.views.get("shopee:1")?.phase === "done");
    expect(done).toHaveLength(1);
    // The refused panel keeps its own row untouched (none here) and only shows a notice.
    const refused = [a, b].find((c) => c !== done[0])!;
    expect(refused.views.has("shopee:1")).toBe(false);
    // The window-wide clip lock now refuses it before the per-item lock is reached.
    expect(refused.notice).toBe("มีคลิปหรือคิวกำลังทำงานในหน้าต่างอื่น");
  });
});
