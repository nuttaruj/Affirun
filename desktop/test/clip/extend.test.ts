import { describe, expect, it } from "vitest";
import type { ClipJob } from "../../src/core/clip/job";
import { recoverJobs, runClip } from "../../src/core/clip/run";
import { getJob, getVideo, putJob } from "../memdb";
import { NOW } from "../clock";
import { KEY, MP4, planJson, product, setup } from "./fake";

const EXTEND_400 = `{"error":{"message":"previous_interaction_id is not allowed when video task is set.","code":"invalid_request"}}`;

describe("extend rejected (4xx) after segment 0 was paid for", () => {
  it("20 s: keeps segment 0 as a 10 s clip, done, saved, cost kept, Thai reason without the raw JSON, no resend", async () => {
    let tick = 0;
    const { db, fake, deps } = await setup({ segments: 2, postStatus: (n) => (n === 2 ? 400 : undefined), postBody: EXTEND_400 }, { now: () => new Date(NOW.getTime() + 1000 * tick++) });
    const r = await runClip(product(), { seconds: 20, confirm: true }, deps);
    expect(r.state).toBe("done");
    expect(r.blob?.size).toBe(MP4.length);
    expect(r.seconds).toBe(10);
    expect(r.reason).toBe("ช่วงที่ 2: Gemini ปฏิเสธคำขอ (HTTP 400) · ได้คลิป 10 วินาที จากช่วงแรก");
    expect(r.reason).not.toContain("previous_interaction_id");
    // planner + segment 0 only
    expect(r.costUsd).toBeCloseTo(0.002625 + 1.0136, 4);
    expect(fake.interactionPosts()).toHaveLength(2);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job).toMatchObject({ state: "done", status: "done", seconds: 10, videoId: "job-1" });
    expect(job.segments.map((s) => s.status)).toEqual(["completed", "failed"]);
    expect((await getVideo(db, "job-1"))?.blob.size).toBe(MP4.length);
    expect(JSON.stringify(job)).not.toContain(KEY);
    // GETs of int-1: one status poll of segment 0 (before the extend), then exactly one fetch of its clip for the salvage (after the rejected extend).
    const at = fake.calls.findIndex((c) => c.method === "POST" && c.url.endsWith("/interactions") && c !== fake.interactionPosts()[0]);
    const gets = (from: number, to: number) => fake.calls.slice(from, to).filter((c) => c.method === "GET" && c.url.endsWith("/interactions/int-1")).length;
    expect(gets(0, at)).toBe(1);
    expect(gets(at, fake.calls.length)).toBe(1);
    // the saved clip is dated by segment 0's finish time, not by the salvage moment
    expect(job.segments[0]!.finishedAt).toBeDefined();
    expect((await getVideo(db, "job-1"))?.createdAt).toBe(job.segments[0]!.finishedAt);
    // the clock was read only for job.createdAt and segment 0's finishedAt: the salvage never asked for "now"
    expect(tick).toBe(2);
  });

  it("if segment 0's clip cannot be fetched the job stays failed with the Thai 4xx text", async () => {
    const { db, deps } = await setup({ segments: 2, postStatus: (n) => (n === 2 ? 400 : undefined), postBody: EXTEND_400, video: (id) => ({ id, status: "completed", usage: { total_output_tokens: 57920 } }) });
    const r = await runClip(product(), { seconds: 20, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(r.blob).toBeUndefined();
    expect(r.reason).toBe("ช่วงที่ 2: Gemini ปฏิเสธคำขอ (HTTP 400)");
    expect(((await getJob(db, "job-1")) as ClipJob).state).toBe("failed");
  });

  it("a 5xx extend is not salvaged: needs_reconcile", async () => {
    const { deps } = await setup({ segments: 2, postStatus: (n) => (n === 2 ? 503 : undefined) });
    expect((await runClip(product(), { seconds: 20, confirm: true }, deps)).state).toBe("needs_reconcile");
  });
});

describe("recoverJobs (the owner's job that failed before the fix)", () => {
  const failedJob = (over: Partial<ClipJob> = {}): ClipJob => ({
    id: "old", productId: "shopee:1", itemId: "1", status: "failed", createdAt: "2026-10-21T00:00:00.000Z", seconds: 20, requestedSeconds: 20, state: "failed",
    segments: [{ interactionId: "int-1", status: "completed", costUsd: 1.0136 }, { status: "failed" }], plan: planJson(2) as never, plannerCostUsd: 0.002625, costUsd: 1.016225, costEstimated: true,
    reason: `segment 1: POST /interactions -> HTTP 400: ${EXTEND_400}`, ...over,
  });

  it("GET only: downloads segment 0's clip, saves it dated by the job, job becomes done at 10 s, cause kept in Thai without raw JSON, cost unchanged", async () => {
    const { db, fake, deps } = await setup();
    await putJob(db, failedJob());
    const [r] = await recoverJobs(deps);
    expect(r).toMatchObject({ jobId: "old", state: "done", seconds: 10, reason: "ต่อความยาวไม่สำเร็จ (HTTP 400) · ได้คลิป 10 วินาที จากช่วงแรก" });
    expect(r!.blob?.size).toBe(MP4.length);
    expect(r!.costUsd).toBeCloseTo(1.016225, 6);
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(fake.posts()).toHaveLength(0);
    expect(fake.calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1beta/interactions/int-1"]);
    expect(((await getJob(db, "old")) as ClipJob)).toMatchObject({ state: "done", videoId: "old", seconds: 10 });
    const v = await getVideo(db, "old");
    expect(v?.blob.size).toBe(MP4.length);
    // no finish time was stored for this old job: the job's createdAt, never now (NOW is 2026-10-21 later)
    expect(v?.createdAt).toBe("2026-10-21T00:00:00.000Z");
    // a second run has nothing left to do and sends nothing
    expect(await recoverJobs(deps)).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });

  it("a Thai cause is kept as it is", async () => {
    const { db, deps } = await setup();
    await putJob(db, failedJob({ reason: "ช่วงที่ 2: Gemini ปฏิเสธคำขอ (HTTP 400)" }));
    const [r] = await recoverJobs(deps);
    expect(r!.reason).toBe("ช่วงที่ 2: Gemini ปฏิเสธคำขอ (HTTP 400) · ได้คลิป 10 วินาที จากช่วงแรก");
  });

  it("only the latest non-dismissed job of a product is recovered; OpenRouter, dismissed and no-prefix jobs are skipped", async () => {
    const { db, fake, deps } = await setup();
    await putJob(db, failedJob({ id: "older", createdAt: "2026-10-20T00:00:00.000Z" }));
    await putJob(db, failedJob({ id: "newest-but-dismissed", createdAt: "2026-10-22T00:00:00.000Z", dismissed: true }));
    await putJob(db, failedJob({ id: "latest", createdAt: "2026-10-21T00:00:00.000Z" }));
    await putJob(db, failedJob({ id: "or", productId: "p2", itemId: "2", provider: "openrouter" }));
    await putJob(db, failedJob({ id: "none", productId: "p3", itemId: "3", segments: [{ status: "failed" }] }));
    await putJob(db, failedJob({ id: "dis", productId: "p4", itemId: "4", dismissed: true }));
    const out = await recoverJobs(deps);
    expect(out.map((r) => r.jobId)).toEqual(["latest"]);
    expect(((await getJob(db, "older")) as ClipJob).state).toBe("failed");
    for (const id of ["or", "none", "dis"]) expect(((await getJob(db, id)) as ClipJob).state).toBe("failed");
    expect(fake.calls).toHaveLength(1);
    expect(fake.posts()).toHaveLength(0);
    expect(await recoverJobs({ ...deps, apiKey: "" })).toEqual([]);
  });

  it("a failing fetch is tried 3 times in total, then the job is left failed with ดึงคลิปไม่สำเร็จ and costs no more GETs", async () => {
    const { db, fake, deps } = await setup({ getStatus: () => 404 });
    await putJob(db, failedJob());
    for (let i = 1; i <= 3; i++) {
      expect(await recoverJobs(deps)).toEqual([]);
      expect(((await getJob(db, "old")) as ClipJob).recoverTries).toBe(i);
    }
    expect(((await getJob(db, "old")) as ClipJob)).toMatchObject({ state: "failed", reason: "ดึงคลิปไม่สำเร็จ" });
    expect(fake.calls).toHaveLength(3);
    expect(await recoverJobs(deps)).toEqual([]);
    expect(fake.calls).toHaveLength(3);
    expect(fake.posts()).toHaveLength(0);
  });
});
