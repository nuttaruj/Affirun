import { describe, expect, it } from "vitest";
import type { ClipJob } from "../../src/core/clip/job";
import { ClipRefusedError, KEY_REJECTED_REASON, resumeJobs, runClip } from "../../src/core/clip/run";
import { getJob, getVideo, putJob, upsertProducts } from "../memdb";
import { createOpenRouterClient } from "../../src/core/openrouter/http";
import { estimateOpenRouter } from "../../src/core/openrouter/estimate";
import { estimateCost, listVideoModels, pickResolution, selectableDurations, selectableModels } from "../../src/core/openrouter/video";
import { MP4, product } from "../clip/fake";
import { CATALOG, OR_KEY, setupOr } from "./fake";

describe("30 s maximum on OpenRouter", () => {
  const long = { id: "m/long", generate_audio: true, supported_durations: [5, 30, 40, 60], pricing_skus: { duration_seconds_with_audio: 0.1 } };
  it("durations over 30 are not selectable", () => {
    expect(selectableDurations(long)).toEqual([5, 30]);
    expect(selectableModels([{ ...long, supported_durations: [40, 60] }])).toEqual([]);
  });
  it("a 40 s request is estimated as 30 s", () => {
    expect(estimateOpenRouter(long, 40)).toMatchObject({ requestedSeconds: 40, seconds: 30, allowed: true });
    expect(estimateOpenRouter({ ...long, supported_durations: [5, 40] }, 40).allowed).toBe(false);
  });
});

describe("catalog helpers", () => {
  it("only explicit-audio models with a known audio price are selectable (grok null flag and no audio sku are not)", () => {
    expect(selectableModels(CATALOG).map((m) => m.id)).toEqual(["good/audio", "x/str"]);
    expect(selectableDurations(CATALOG[0]!)).toEqual([5, 8]);
  });

  it("a catalog with null entries or malformed fields does not throw", async () => {
    const { fake } = await setupOr({ catalog: [null, 7, { id: "m1", supported_durations: "5", pricing_skus: [] }, { id: "m2", generate_audio: true, supported_durations: [5, "6", null], pricing_skus: { duration_seconds_with_audio: 0.1 } }] as never });
    const models = await listVideoModels(createOpenRouterClient({ apiKey: OR_KEY, fetchImpl: fake.fetchImpl }));
    expect(models.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(models[1]!.supported_durations).toEqual([5]);
    expect(selectableModels(models).map((m) => m.id)).toEqual(["m2"]);
  });

  it("prices only from a duration_seconds_with_audio sku; unknown -> null", () => {
    expect(estimateCost(CATALOG[0]!, 8, "720p")).toBeCloseTo(0.8, 6);
    expect(estimateCost(CATALOG[2]!, 5, "720p")).toBeNull();
    expect(estimateCost(CATALOG[3]!, 6, "720p")).toBeCloseTo(1.2, 6);
  });

  it("a model that always has audio and lists one plain per-second price is priced from it (wan-3.0 shape)", () => {
    const wan = { id: "alibaba/wan-3.0", generate_audio: true, supported_durations: [10, 30], supported_resolutions: ["480p", "720p", "1080p"], pricing_skus: { duration_seconds_480p: "0.05", duration_seconds_720p: "0.1", duration_seconds_1080p: "0.2" } };
    expect(estimateCost(wan, 30, "720p")).toBeCloseTo(3, 6);
    expect(selectableDurations(wan)).toEqual([10, 30]);
    // Without the audio flag the same plain price says nothing about audio.
    expect(selectableModels([{ ...wan, generate_audio: false }])).toEqual([]);
    // Off the allowlist a plain price is a no-audio rate (Kling: plain 0.112 vs with_audio 0.168): unknown, not selectable.
    expect(estimateCost({ ...wan, id: "kwaivgi/kling-video-o1", pricing_skus: { duration_seconds: 0.112 } }, 10, "720p")).toBeNull();
    // Any audio-named key means the plain rate is not the audio price, whatever it is called.
    expect(estimateCost({ ...wan, pricing_skus: { duration_seconds_720p: 0.1, duration_seconds_no_audio_720p: 0.05 } }, 10, "720p")).toBeNull();
    // A with/without split that lacks the with-audio side stays unknown, even next to a plain rate.
    expect(estimateCost({ ...wan, pricing_skus: { duration_seconds_720p: 0.1, duration_seconds_without_audio_720p: 0.05 } }, 10, "720p")).toBeNull();
  });

  it("never picks under 720p: the lowest of 720p and up, else not selectable", () => {
    const m = (res: string[]) => ({ id: "m/r", generate_audio: true, supported_durations: [10], supported_resolutions: res, pricing_skus: { duration_seconds_with_audio: 0.1 } });
    expect(pickResolution(m(["480p", "720p"]))).toBe("720p");
    expect(pickResolution(m(["480p", "1080p", "768p"]))).toBe("768p");
    expect(pickResolution(m(["2K"]))).toBe("2K");
    expect(pickResolution(m(["480p"]))).toBeNull();
    expect(pickResolution(m(["480P", "720P"]))).toBe("720p");
    // "2K" in the catalog, "_2k" in the price keys.
    expect(estimateCost({ ...m(["2K"]), pricing_skus: { duration_seconds_with_audio_2k: 0.3, duration_seconds_with_audio: 0.1 } }, 10, "2K")).toBeCloseTo(3, 6);
    expect(selectableModels([m(["480p"])])).toEqual([]);
  });

  it("estimateOpenRouter: supported length allowed, unsupported or unknown not", () => {
    expect(estimateOpenRouter(CATALOG[0], 8)).toMatchObject({ allowed: true, seconds: 8, segments: 1, estimated: true });
    expect(estimateOpenRouter(CATALOG[0], 8).usd).toBeCloseTo(0.81, 6);
    expect(estimateOpenRouter(CATALOG[0], 7)).toMatchObject({ allowed: false });
    expect(estimateOpenRouter(CATALOG[1], 5)).toMatchObject({ allowed: false });
    expect(estimateOpenRouter(undefined, 5)).toMatchObject({ allowed: false });
  });
});

describe("runClip with OpenRouter", () => {
  it("planner then one POST /videos with generate_audio:true and a first_frame image; key only in the Bearer header", async () => {
    const { db, fake, deps } = await setupOr();
    const r = await runClip(product(), { seconds: 8, confirm: true }, deps);
    expect(r.state).toBe("done");
    expect(r.seconds).toBe(8);
    expect(r.blob?.size).toBe(MP4.length);
    expect(r.caption).toBe("คำบรรยายโพสต์");
    expect(r.costUsd).toBeCloseTo(0.002 + 0.8, 6);

    expect(fake.posts().map((c) => new URL(c.url).pathname)).toEqual(["/api/v1/chat/completions", "/api/v1/videos"]);
    const chat = fake.posts()[0]!.body as any;
    expect(chat.model).toBe("google/gemini-3.7-flash");
    expect(chat.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
    expect(chat.messages[1].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    const body = fake.videoPosts()[0]!.body as any;
    expect(body).toMatchObject({ model: "good/audio", duration: 8, resolution: "720p", aspect_ratio: "9:16", generate_audio: true });
    expect(body.frame_images).toEqual([{ type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) }, frame_type: "first_frame" }]);

    expect(fake.orCalls().length).toBeGreaterThan(0);
    for (const c of fake.orCalls()) {
      expect(c.headers.Authorization).toBe(`Bearer ${OR_KEY}`);
      expect(c.url).not.toContain(OR_KEY);
    }
    for (const c of fake.calls.filter((c) => !c.url.startsWith("https://openrouter.ai/"))) expect(JSON.stringify(c)).not.toContain(OR_KEY);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(JSON.stringify(job)).not.toContain(OR_KEY);
    expect(job).toMatchObject({ state: "done", provider: "openrouter", model: "good/audio", seconds: 8, segments: [{ interactionId: "vid-1", status: "completed" }] });
    expect((await getVideo(db, "job-1"))?.blob.size).toBe(MP4.length);
  });

  it("an unsupported length makes 0 POST and no job", async () => {
    const { db, fake, deps } = await setupOr();
    await expect(runClip(product(), { seconds: 10, confirm: true }, deps)).rejects.toMatchObject({ code: "bad_length" });
    await expect(runClip(product(), { seconds: 20, confirm: true }, deps)).rejects.toBeInstanceOf(ClipRefusedError);
    expect(fake.posts()).toHaveLength(0);
    expect(await getJob(db, "job-1")).toBeUndefined();
  });

  it("no confirm makes 0 requests", async () => {
    const { fake, deps } = await setupOr();
    for (const confirm of [false, undefined, "true", 1] as unknown[]) {
      await expect(runClip(product(), { seconds: 8, confirm: confirm as boolean }, deps)).rejects.toMatchObject({ code: "not_confirmed" });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("a model without a true audio flag, without an audio price, or missing from the catalog makes 0 POST", async () => {
    for (const model of ["x/grok", "x/noprice", "nope/none", ""]) {
      const { fake, deps } = await setupOr({}, { openrouterModel: model });
      await expect(runClip(product(), { seconds: 5, confirm: true }, deps)).rejects.toMatchObject({ code: "bad_model" });
      expect(fake.posts()).toHaveLength(0);
    }
  });

  it("no OpenRouter key: 0 requests", async () => {
    const { fake, deps } = await setupOr({}, { openrouterKey: "" });
    await expect(runClip(product(), { seconds: 8, confirm: true }, deps)).rejects.toMatchObject({ code: "no_key" });
    expect(fake.calls).toHaveLength(0);
  });

  it("4xx: failed, no retry, server text redacted, key not in the job", async () => {
    const { db, fake, deps } = await setupOr({ postStatus: () => 400 });
    const r = await runClip(product(), { seconds: 8, confirm: true }, deps);
    expect(r.state).toBe("failed");
    expect(fake.videoPosts()).toHaveLength(1);
    expect(r.reason).toBe("ช่วงที่ 1: OpenRouter ปฏิเสธคำขอ (HTTP 400)");
    expect(JSON.stringify(await getJob(db, "job-1"))).not.toContain(OR_KEY);
  });

  it("5xx after the send: needs_reconcile, never resent by a resume", async () => {
    const { fake, deps } = await setupOr({ postStatus: () => 503 });
    const r = await runClip(product(), { seconds: 8, confirm: true }, deps);
    expect(r.state).toBe("needs_reconcile");
    expect(await resumeJobs(deps)).toHaveLength(0);
    expect(fake.videoPosts()).toHaveLength(1);
  });

  it("429 three times pauses; resume sends once more and finishes", async () => {
    const { db, fake, deps } = await setupOr({ postStatus: (n) => (n <= 3 ? 429 : undefined) });
    await upsertProducts(db, [product()]);
    const r = await runClip(product(), { seconds: 8, confirm: true }, deps);
    expect(r).toMatchObject({ state: "generating" });
    expect(fake.videoPosts()).toHaveLength(3);
    const [r2] = await resumeJobs(deps);
    expect(r2!.state).toBe("done");
    expect(fake.videoPosts()).toHaveLength(4);
  });

  it("resume after a poll outage polls the saved id and never resubmits", async () => {
    let down = true;
    const { db, fake, deps } = await setupOr({ getFails: (id) => down && id === "vid-1" });
    const r1 = await runClip(product(), { seconds: 8, confirm: true }, { ...deps, pollTimeoutMs: 500 });
    expect(r1.state).toBe("generating");
    expect(r1.reason).not.toContain(OR_KEY);
    expect(JSON.stringify(await getJob(db, "job-1"))).not.toContain(OR_KEY);
    expect(fake.videoPosts()).toHaveLength(1);
    down = false;
    const [r2] = await resumeJobs(deps);
    expect(r2).toMatchObject({ jobId: "job-1", state: "done" });
    expect(fake.videoPosts()).toHaveLength(1);
    expect(fake.posts().filter((c) => c.url.includes("chat/completions"))).toHaveLength(1);
  });

  it("a send left in 'submitting' without an id becomes needs_reconcile with 0 POSTs", async () => {
    const { db, fake, deps } = await setupOr();
    const job: ClipJob = {
      id: "j", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 8, requestedSeconds: 8, state: "generating",
      segments: [{ status: "submitting" }], costUsd: 0, costEstimated: true, provider: "openrouter", model: "good/audio",
    };
    await putJob(db, job);
    const [r] = await resumeJobs(deps);
    expect(r).toMatchObject({ jobId: "j", state: "needs_reconcile" });
    expect(fake.posts()).toHaveLength(0);
  });

  it("an OpenRouter job is left untouched, with 0 requests, when the OpenRouter key is missing", async () => {
    const { db, fake, deps } = await setupOr();
    const job: ClipJob = {
      id: "j", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 8, requestedSeconds: 8, state: "generating",
      segments: [{ status: "submitted", interactionId: "vid-9" }], costUsd: 0, costEstimated: true, provider: "openrouter", model: "good/audio",
    };
    await putJob(db, job);
    const out = await resumeJobs({ ...deps, openrouterKey: "" });
    expect(out).toEqual([expect.objectContaining({ jobId: "j", state: "generating", reason: "ต้องใส่ key ของ OpenRouter เพื่อทำต่อ" })]);
    expect(fake.calls).toHaveLength(0);
    expect(await getJob(db, "j")).toEqual(job);
  });

  it("a catalog that dropped the length before a resumed send fails it with 0 POST", async () => {
    const { db, fake, deps } = await setupOr({ catalog: [{ ...CATALOG[0]!, supported_durations: [5] }] });
    await upsertProducts(db, [product()]);
    const job: ClipJob = {
      id: "j", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 8, requestedSeconds: 8, state: "generating",
      segments: [{ status: "pending" }], plan: { segments: [{ videoPrompt: 'v "สวัสดี"', narration: "สวัสดี" }], postCaption: "c", hashtags: ["#a"] },
      costUsd: 0, costEstimated: true, provider: "openrouter", model: "good/audio",
    };
    await putJob(db, job);
    const [r] = await resumeJobs(deps);
    expect(r!.state).toBe("failed");
    expect(fake.posts()).toHaveLength(0);
  });
});

describe("OpenRouter client", () => {
  it("/content is fetched once with Authorization and redirect follow (the fetch spec strips it on a cross-origin hop)", async () => {
    const { fake } = await setupOr();
    const client = createOpenRouterClient({ apiKey: OR_KEY, fetchImpl: fake.fetchImpl });
    expect((await client.bytes("/videos/x/content?index=0")).length).toBe(MP4.length);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.headers.Authorization).toBe(`Bearer ${OR_KEY}`);
    expect(fake.calls[0]!.url).not.toContain(OR_KEY);
  });

  it("a keyless request to openrouter.ai gets 401 in the fake, so a keyless retry could not pass", async () => {
    const { fake } = await setupOr();
    expect((await fake.fetchImpl("https://openrouter.ai/api/v1/videos/x/content", { method: "GET", headers: {} })).status).toBe(401);
  });

  it("a status GET refused with 401 pauses the job with the key message and keeps its ids", async () => {
    let denied = true;
    const { db, deps } = await setupOr({ getStatus: (id) => (denied && id === "vid-1" ? 401 : undefined) });
    const r = await runClip(product(), { seconds: 8, confirm: true }, deps);
    expect(r).toMatchObject({ state: "generating", reason: KEY_REJECTED_REASON });
    const saved = (await getJob(db, "job-1")) as ClipJob;
    expect(saved).toMatchObject({ state: "generating", reason: KEY_REJECTED_REASON });
    expect(saved.segments[0]).toMatchObject({ interactionId: "vid-1", status: "submitted" });
    denied = false;
    expect((await resumeJobs(deps))[0]).toMatchObject({ state: "done" });
  });

  it("redacts the key from network errors", async () => {
    const client = createOpenRouterClient({ apiKey: OR_KEY, fetchImpl: (async () => { throw new Error(`boom ${OR_KEY}`); }) as typeof fetch });
    await expect(client.json("GET", "/videos/models")).rejects.toSatisfy((e: Error) => !e.message.includes(OR_KEY) && e.message.includes("[redacted]"));
  });
});
