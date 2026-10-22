import { describe, expect, it } from "vitest";
import { NO_CLOSING_NOTE } from "../../src/core/clip/adapters";
import { estimate } from "../../src/core/clip/cost";
import type { ClipJob, ClipProgress } from "../../src/core/clip/job";
import { ClipRefusedError, resumeJobs, runClip } from "../../src/core/clip/run";
import { NO_IMAGE_TEXT } from "../../src/core/images";
import { parseRetryAfter } from "../../src/core/http/core";
import { getJob, getVideo, putJob, upsertProducts } from "../memdb";
import { KEY, MP4, PNG, planJson, product, setup } from "./fake";

describe("estimate", () => {
  it("returns the real length and an estimated USD, sending nothing", () => {
    const e = estimate(20);
    expect(e).toMatchObject({ seconds: 20, segments: 2, estimated: true, allowed: true });
    expect(e.usd).toBeCloseTo((20 * 5792 * 17.5) / 1e6 + 0.01, 6);
    expect(estimate(15)).toMatchObject({ seconds: 20, segments: 2 });
    expect(estimate(10)).toMatchObject({ seconds: 10, segments: 1 });
    expect(estimate(30)).toMatchObject({ seconds: 30, segments: 3, allowed: true });
    expect(estimate(40)).toMatchObject({ requestedSeconds: 40, seconds: 30, segments: 3, allowed: true });
    expect(estimate(41)).toMatchObject({ seconds: 30, segments: 3, allowed: true });
    expect(estimate(99)).toMatchObject({ seconds: 30, segments: 3, allowed: true });
    expect(estimate(0).allowed).toBe(false);
  });
});

describe("runClip", () => {
  it("20 s: planner 1 + submit 1 + extend 1 in order; extend uses the previous id; key only in headers", async () => {
    const { db, fake, deps } = await setup({ segments: 2 });
    const events: ClipProgress[] = [];
    const r = await runClip(product(), { seconds: 20, confirm: true }, { ...deps, onProgress: (p) => events.push(p) });
    expect(r.state).toBe("done");
    expect(r.blob?.size).toBe(MP4.length);
    expect(r.caption).toBe("คำบรรยายโพสต์");
    expect(r.hashtags).toEqual(["#รีวิว"]);
    expect(r.costEstimated).toBe(true);
    // planner (1000*0.75 + 500*3.75)/1e6 + 2 segments x 57920 tok x 17.5/1e6
    expect(r.costUsd).toBeCloseTo(0.002625 + 2 * 1.01360, 4);

    const posts = fake.posts();
    expect(posts.map((c) => new URL(c.url).pathname.replace("/v1beta", ""))).toEqual(["/models/gemini-3.8-flash:generateContent", "/interactions", "/interactions"]);
    // Exact bodies. Segment 0 carries the video task; an extend must not (the API answers 400 when both are set).
    expect(posts[1]!.body).toEqual({
      model: "gemini-omni-1.1-flash",
      input: [{ type: "image", data: btoa(String.fromCharCode(...PNG)), mime_type: "image/png" }, { type: "text", text: `${planJson(2).segments[0]!.videoPrompt} ${NO_CLOSING_NOTE}` }],
      response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p" },
      generation_config: { video_config: { task: "image_to_video" } },
      background: true,
      store: true,
    });
    expect(posts[2]!.body).toEqual({
      model: "gemini-omni-1.1-flash",
      previous_interaction_id: "int-1",
      input: [{ type: "text", text: planJson(2).segments[1]!.videoPrompt }],
      response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p" },
      background: true,
      store: true,
    });

    for (const c of fake.calls.filter((c) => new URL(c.url).hostname.endsWith("googleapis.com"))) {
      expect(c.headers["x-goog-api-key"]).toBe(KEY);
      expect(c.url).not.toContain(KEY);
    }
    for (const c of fake.calls.filter((c) => c.url.includes("susercontent"))) expect(c.headers["x-goog-api-key"]).toBeUndefined();
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(JSON.stringify(job)).not.toContain(KEY);
    expect(job).toMatchObject({ state: "done", status: "done", itemId: "1", seconds: 20, costEstimated: true });
    expect(job.segments.map((s) => s.interactionId)).toEqual(["int-1", "int-2"]);
    expect((await getVideo(db, "job-1"))?.blob.size).toBe(MP4.length);
    expect(events[0]).toMatchObject({ state: "planning", segmentsTotal: 2 });
    expect(events.at(-1)).toMatchObject({ state: "done", segmentsDone: 2, segmentsTotal: 2 });
  });

  it("makes 0 requests unless confirm === true", async () => {
    const { fake, deps } = await setup();
    for (const confirm of [false, undefined, "true", 1] as unknown[]) {
      await expect(runClip(product(), { seconds: 10, confirm: confirm as boolean }, deps)).rejects.toMatchObject({ code: "not_confirmed" });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("a 40 s request runs 3 segments: no 4th video POST", async () => {
    const { fake, deps } = await setup({ segments: 3 });
    const r = await runClip(product(), { seconds: 40, confirm: true }, deps);
    expect(r.state).toBe("done");
    expect(r.seconds).toBe(30);
    expect(fake.interactionPosts()).toHaveLength(3);
  });

  it("makes 0 requests for an invalid or non-positive length (E6)", async () => {
    const { db, fake, deps } = await setup();
    await expect(runClip(product(), { seconds: 0, confirm: true }, deps)).rejects.toBeInstanceOf(ClipRefusedError);
    await expect(runClip(product(), { seconds: NaN, confirm: true }, deps)).rejects.toMatchObject({ code: "bad_length" });
    await expect(runClip(product(), { seconds: -10, confirm: true }, deps)).rejects.toMatchObject({ code: "bad_length" });
    expect(fake.calls).toHaveLength(0);
    expect(await getJob(db, "job-1")).toBeUndefined();
  });

  it("a plan whose narration is not quoted fails with 0 video POSTs", async () => {
    const bad = planJson(1);
    bad.segments[0]!.videoPrompt = "no quote";
    const { fake, deps } = await setup({ plan: bad });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toContain("narration is not quoted");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("crash after the extend was sent: resume polls, never resends (E4)", async () => {
    let down = true;
    const { db, fake, deps } = await setup({ segments: 2, getFails: (id) => down && id === "int-2" });
    const r1 = await runClip(product(), { seconds: 20, confirm: true }, { ...deps, pollTimeoutMs: 500 });
    expect(r1.state).toBe("generating");
    expect(fake.interactionPosts()).toHaveLength(2);
    const saved = (await getJob(db, "job-1")) as ClipJob;
    expect(saved.segments.map((s) => s.interactionId)).toEqual(["int-1", "int-2"]);
    expect(saved.segments[0]!.status).toBe("completed");

    down = false;
    const [r2] = await resumeJobs(deps);
    expect(r2).toMatchObject({ jobId: "job-1", state: "done" });
    expect(fake.interactionPosts()).toHaveLength(2);
    expect(fake.posts().filter((c) => c.url.includes("generateContent"))).toHaveLength(1);
  });

  it("a segment left in 'submitting' without an id becomes needs_reconcile with 0 POSTs", async () => {
    const { db, fake, deps } = await setup();
    const job: ClipJob = {
      id: "j", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 20, requestedSeconds: 20, state: "generating",
      segments: [{ interactionId: "int-1", status: "completed" }, { status: "submitting" }], plan: { ...planJson(2) }, costUsd: 0, costEstimated: true,
    };
    await putJob(db, job);
    const [r] = await resumeJobs(deps);
    expect(r).toMatchObject({ jobId: "j", state: "needs_reconcile" });
    expect(fake.posts()).toHaveLength(0);
    expect(((await getJob(db, "j")) as ClipJob).state).toBe("needs_reconcile");
    expect(await resumeJobs(deps)).toHaveLength(0);
  });

  it("an interrupted planning job fails on resume without any request", async () => {
    const { db, fake, deps } = await setup();
    await putJob(db, { id: "p", productId: "x", itemId: "1", status: "planning", createdAt: "x", seconds: 10, requestedSeconds: 10, state: "planning", segments: [{ status: "pending" }], costUsd: 0, costEstimated: true } as ClipJob);
    const [r] = await resumeJobs(deps);
    expect(r!.state).toBe("failed");
    expect(fake.calls).toHaveLength(0);
  });

  it("429: backs off 1s,2s then succeeds on the 3rd try", async () => {
    const { fake, deps, sleeps } = await setup({ postStatus: (n) => (n <= 2 ? 429 : undefined) });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("done");
    expect(fake.interactionPosts()).toHaveLength(3);
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  it("429 three times: pauses as generating with the segment pending, resume sends again", async () => {
    const { db, fake, deps } = await setup({ postStatus: (n) => (n <= 3 ? 429 : undefined) });
    await upsertProducts(db, [product()]);
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("generating");
    expect(r.reason).toContain("429");
    expect(fake.interactionPosts()).toHaveLength(3);
    expect(((await getJob(db, "job-1")) as ClipJob).segments[0]!.status).toBe("pending");
    const [r2] = await resumeJobs(deps);
    expect(r2!.state).toBe("done");
    expect(fake.interactionPosts()).toHaveLength(4);
  });

  it("4xx: failed, no retry, server text redacted", async () => {
    const { db, fake, deps } = await setup({ postStatus: () => 400 });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(fake.interactionPosts()).toHaveLength(1);
    expect(r.reason).toBe("ช่วงที่ 1: Gemini ปฏิเสธคำขอ (HTTP 400)");
    expect(JSON.stringify(await getJob(db, "job-1"))).not.toContain(KEY);
  });

  it("5xx after the send: needs_reconcile, never resent", async () => {
    const { fake, deps } = await setup({ postStatus: () => 503 });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("needs_reconcile");
    expect(fake.interactionPosts()).toHaveLength(1);
    expect(await resumeJobs(deps)).toHaveLength(0);
    expect(fake.interactionPosts()).toHaveLength(1);
  });

  it("decodes a uri video from googleapis with the key, and a redirect to another host drops the key", async () => {
    const uri = "https://storage.googleapis.com/v/clip.mp4?sig=abc";
    const a = await setup({ video: (id) => ({ id, status: "completed", steps: [{ type: "model_output", content: [{ type: "video", uri }] }] }) });
    const r = await runClip(product(), { seconds: 10, confirm: true }, a.deps);
    expect(r.blob?.size).toBe(MP4.length);
    // Another googleapis host is not the key host: fetched keyless.
    expect(a.fake.calls.find((c) => c.url === uri)?.headers["x-goog-api-key"]).toBeUndefined();

    // On the key host the download carries the key and follows redirects by hand (key only to the provider host); it must END on a Google host.
    const keyUri = "https://generativelanguage.googleapis.com/download/v1beta/files/x:download?alt=media";
    const via = (finalUrl: string) => async () => {
      const hops: { redirect?: string; key?: string }[] = [];
      const t = await setup({ video: (id) => ({ id, status: "completed", steps: [{ type: "model_output", content: [{ type: "video", uri: keyUri }] }] }) });
      const inner = t.deps.fetchImpl!;
      t.deps.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === keyUri) {
          hops.push({ redirect: init?.redirect, key: (init?.headers as Record<string, string>)["x-goog-api-key"] });
          return Object.defineProperty(new Response(MP4, { status: 200 }), "url", { value: finalUrl });
        }
        return inner(input, init);
      }) as typeof fetch;
      return { t, hops, r: await runClip(product(), { seconds: 10, confirm: true }, t.deps) };
    };
    const ok = await via("https://rr2---sn.googleusercontent.com/v.mp4")();
    expect(ok.r.state).toBe("done");
    expect(ok.hops).toEqual([{ redirect: "manual", key: KEY }]);
    expect(JSON.stringify(await getJob(ok.t.db, "job-1"))).not.toContain(KEY);

    const bad = await via("https://evil.example/steal.mp4")();
    expect(bad.r.state).toBe("generating");
    expect(bad.r.blob).toBeUndefined();
    expect(bad.r.reason).toContain("unexpected host");
    expect(bad.hops).toHaveLength(1);
  });

  it("every request is cookie-less (credentials omit)", async () => {
    const { deps } = await setup({ segments: 1 });
    const seen: (RequestCredentials | undefined)[] = [];
    const inner = deps.fetchImpl!;
    deps.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => (!String(input).includes("susercontent") && seen.push(init?.credentials), inner(input, init))) as typeof fetch;
    await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(seen.length).toBeGreaterThan(2);
    expect(new Set(seen)).toEqual(new Set(["omit"]));
  });

  it("with no image source it stops before any request and never asks a Shopee host for a picture", async () => {
    const { fake, deps } = await setup();
    await expect(runClip(product(), { seconds: 10, confirm: true }, { ...deps, images: undefined })).rejects.toThrow(NO_IMAGE_TEXT);
    expect(fake.calls).toHaveLength(0);
  });
  it("hands the product's picture links to the image source, and the first picture goes to the video model", async () => {
    const imgs = Array.from({ length: 6 }, (_, i) => `https://down-th.img.susercontent.com/file/${i}`);
    const { fake, deps } = await setup();
    const asked: string[][] = [];
    const four = deps.images!;
    await runClip(product({ images: imgs }), { seconds: 10, confirm: true }, { ...deps, images: async (urls) => (asked.push(urls), [...(await four(urls)), ...(await four(urls)), ...(await four(urls)), ...(await four(urls))]) });
    expect(asked).toEqual([imgs]);
    expect(fake.calls.filter((c) => c.url.includes("susercontent"))).toHaveLength(0);
    const gen = fake.posts()[0]!.body as any;
    expect(gen.contents[0].parts.filter((p: any) => p.inlineData)).toHaveLength(4);
    expect(gen.contents[0].parts[1].inlineData.mimeType).toBe("image/png");
  });
});

describe("planner retry", () => {
  it("503, 503, 200: succeeds with 3 planner POSTs, 0 video POSTs before the success, backoff 2s,5s, progress notices", async () => {
    const { fake, deps, sleeps } = await setup({ plannerStatus: (n) => (n <= 2 ? 503 : undefined) });
    const events: ClipProgress[] = [];
    let videoPostsAtPlan = -1;
    const r = await runClip(product(), { seconds: 10, confirm: true }, { ...deps, onProgress: (p) => {
      events.push(p);
      if (p.state === "generating" && videoPostsAtPlan < 0) videoPostsAtPlan = fake.interactionPosts().length;
    } });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(3);
    expect(videoPostsAtPlan).toBe(0);
    expect(fake.posts().slice(0, 3).map((c) => c.url.includes(":generateContent"))).toEqual([true, true, true]);
    expect(fake.interactionPosts()).toHaveLength(1);
    expect(sleeps.slice(0, 2)).toEqual([2000, 5000]);
    expect(events.filter((e) => e.notice).map((e) => e.notice)).toEqual(["Gemini ไม่ว่างชั่วคราว กำลังลองใหม่ (1/3)…", "Gemini ไม่ว่างชั่วคราว กำลังลองใหม่ (2/3)…"]);
  });

  it("503 on every model: failed with the Thai message, exactly 12 planner POSTs (4 per model), 0 video POSTs, no raw body, no key", async () => {
    const { db, fake, deps, sleeps } = await setup({ plannerStatus: () => 503 });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toBe("Gemini ไม่ว่างชั่วคราว (503) ยังไม่เสียเงินค่าวิดีโอ ลองกดสร้างคลิปอีกครั้งภายหลัง (ลองทุกรุ่นแล้ว)");
    expect(fake.plannerPosts()).toHaveLength(12);
    expect(fake.interactionPosts()).toHaveLength(0);
    expect(sleeps).toEqual([2000, 5000, 10_000, 2000, 5000, 10_000, 2000, 5000, 10_000]);
    const saved = JSON.stringify(await getJob(db, "job-1"));
    expect(saved).not.toContain(KEY);
    expect(saved).not.toContain("high demand");
  });

  it("Retry-After is honoured and capped at 30 s", async () => {
    const a = await setup({ plannerStatus: (n) => (n === 1 ? 429 : undefined), plannerHeaders: { "retry-after": "7" } });
    expect((await runClip(product(), { seconds: 10, confirm: true }, a.deps)).state).toBe("done");
    expect(a.sleeps[0]).toBe(7000);
    const b = await setup({ plannerStatus: (n) => (n === 1 ? 503 : undefined), plannerHeaders: { "retry-after": "999" } });
    expect((await runClip(product(), { seconds: 10, confirm: true }, b.deps)).state).toBe("done");
    expect(b.sleeps[0]).toBe(30_000);
  });

  it("400: no retry, failed, Thai text with the status, no raw body", async () => {
    const { fake, deps, sleeps } = await setup({ plannerStatus: () => 400 });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(fake.interactionPosts()).toHaveLength(0);
    expect(sleeps).toEqual([]);
    expect(r.reason).toContain("(400)");
    expect(r.reason).not.toContain("high demand");
  });

  it("a bad plan (schema violation) is never retried", async () => {
    const { fake, deps } = await setup({ plan: { nope: 1 } });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("video POST 503 is still needs_reconcile with 1 POST (no retry on the paid send)", async () => {
    const { fake, deps } = await setup({ postStatus: () => 503 });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("needs_reconcile");
    expect(fake.interactionPosts()).toHaveLength(1);
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("fetch throws twice, then 200: succeeds with 3 planner POSTs and 0 video POSTs before the success; the notice clears", async () => {
    const { fake, deps, sleeps } = await setup({ plannerThrow: (n) => (n <= 2 ? "network" : undefined) });
    const events: ClipProgress[] = [];
    let videoPostsAtGenerating = -1;
    const r = await runClip(product(), { seconds: 10, confirm: true }, { ...deps, onProgress: (p) => {
      events.push(p);
      if (p.state === "generating" && videoPostsAtGenerating < 0) videoPostsAtGenerating = fake.interactionPosts().length;
    } });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(3);
    expect(videoPostsAtGenerating).toBe(0);
    expect(sleeps.slice(0, 2)).toEqual([2000, 5000]);
    const i = events.findLastIndex((e) => e.notice);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(events.slice(i + 1).length).toBeGreaterThan(0);
    expect(events.slice(i + 1).every((e) => e.notice === undefined)).toBe(true);
    expect(events[i]!.notice).toBe("Gemini ไม่ว่างชั่วคราว กำลังลองใหม่ (2/3)…");
  });

  it("planner timeout: not retried, 1 planner POST, 0 video POSTs, Thai timeout message", async () => {
    const { fake, deps, sleeps } = await setup({ plannerThrow: () => "timeout" });
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toBe("Gemini ตอบช้าเกินเวลา ยังไม่เสียเงินค่าวิดีโอ ลองใหม่ภายหลัง");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(fake.interactionPosts()).toHaveLength(0);
    expect(sleeps).toEqual([]);
  });

  it("quota-exhausted 429: not retried, quota message; a per-minute 429 is retried", async () => {
    const quota = `{"error":{"code":429,"message":"You exceeded your current quota, check your plan and billing. daily limit","status":"RESOURCE_EXHAUSTED"}}`;
    const a = await setup({ plannerStatus: () => 429, plannerBody: quota });
    const r = await runClip(product(), { seconds: 10, confirm: true }, a.deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toBe("โควตา Gemini เต็ม (429) ลองใหม่ภายหลังหรือเช็ค billing");
    expect(a.fake.plannerPosts()).toHaveLength(1);
    expect(a.sleeps).toEqual([]);
    const perMin = `{"error":{"code":429,"message":"quota exceeded for metric per minute","status":"RESOURCE_EXHAUSTED"}}`;
    const b = await setup({ plannerStatus: (n) => (n === 1 ? 429 : undefined), plannerBody: perMin });
    expect((await runClip(product(), { seconds: 10, confirm: true }, b.deps)).state).toBe("done");
    expect(b.fake.plannerPosts()).toHaveLength(2);
    const c = await setup({ plannerStatus: (n) => (n === 1 ? 429 : undefined), plannerBody: `{"error":{"status":"RESOURCE_EXHAUSTED","message":"plain"}}` });
    expect((await runClip(product(), { seconds: 10, confirm: true }, c.deps)).state).toBe("done");
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds, decimals, an HTTP date against an injected now, and rejects garbage", () => {
    const now = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");
    expect(parseRetryAfter("7")).toBe(7000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:12 GMT", now)).toBe(12_000);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
