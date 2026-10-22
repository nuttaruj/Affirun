import { describe, expect, it } from "vitest";
import { GEMINI_CHAT_RATES, chatCost } from "../../src/core/gemini/chat";
import type { ClipJob, ClipProgress } from "../../src/core/clip/job";
import { runClip } from "../../src/core/clip/run";
import { getJob } from "../memdb";
import type { ResolvedStyle } from "../../src/core/style/catalog";
import { FILL, planJson, product, setup, type Call } from "./fake";

const M38 = "gemini-3.8-flash";
const M36 = "gemini-3.6-flash";
const LITE = "gemini-3.5-flash-lite";
const style = (over: Partial<ResolvedStyle> = {}): ResolvedStyle => ({ scene: "review_demo", tone: "fun", text: "promo", character: { type: "none" }, banned: [], pronunciations: [], ...over });
const modelsOf = (calls: Call[]) => calls.map((c) => /\/models\/([^:]+):generateContent$/.exec(new URL(c.url).pathname)![1]);
const go = (deps: Parameters<typeof runClip>[2], extra: Partial<Parameters<typeof runClip>[1]> = {}) => runClip(product(), { seconds: 10, confirm: true, ...extra }, deps);
/** Tokens in the fake's default answer: 1000 in, 500 out. */
const cost = (model: string) => chatCost({ promptTokenCount: 1000, candidatesTokenCount: 500 }, model)!;

describe("planner model fallback", () => {
  it("3.8 fails 4x 503, 3.6 answers 200: 5 planner POSTs in model order, 0 video POSTs before the plan, plannerModel = 3.6, the notice shows", async () => {
    const { db, fake, deps, sleeps } = await setup({ plannerStatus: (_n, m) => (m === M38 ? 503 : undefined) });
    const events: ClipProgress[] = [];
    let videoPostsAtGenerating = -1;
    const r = await go({ ...deps, onProgress: (p) => {
      events.push(p);
      if (p.state === "generating" && videoPostsAtGenerating < 0) videoPostsAtGenerating = fake.interactionPosts().length;
    } });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(5);
    expect(modelsOf(fake.plannerPosts())).toEqual([M38, M38, M38, M38, M36]);
    expect(videoPostsAtGenerating).toBe(0);
    expect(fake.interactionPosts()).toHaveLength(1);
    // the same request (schema included) goes to every model
    const bodies = fake.plannerPosts().map((c) => JSON.stringify(c.body));
    expect(new Set(bodies).size).toBe(1);
    expect(fake.plannerPosts()[4]!.body).toMatchObject({ generationConfig: { responseMimeType: "application/json", responseJsonSchema: expect.any(Object) } });
    expect(sleeps.slice(0, 3)).toEqual([2000, 5000, 10_000]);
    expect(events.map((e) => e.notice)).toContain("Gemini ไม่ว่าง สลับไปใช้รุ่นสำรอง (gemini-3.6-flash)…");
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job.plannerModel).toBe(M36);
    expect(job.plannerSkipped).toEqual([{ model: M38, why: "busy" }]);
    // failed calls bill nothing: the job's planner cost is the one answered call at the 3.6 rate
    expect(job.plannerCostUsd).toBeCloseTo(cost(M36), 9);
  });

  it("every model exhausted: failed, exactly 12 planner POSTs, 0 video POSTs, the Thai 503 text plus ลองทุกรุ่นแล้ว", async () => {
    const { db, fake, deps, sleeps } = await setup({ plannerStatus: () => 503 });
    const r = await go(deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toBe("Gemini ไม่ว่างชั่วคราว (503) ยังไม่เสียเงินค่าวิดีโอ ลองกดสร้างคลิปอีกครั้งภายหลัง (ลองทุกรุ่นแล้ว)");
    expect(fake.plannerPosts()).toHaveLength(12);
    expect(modelsOf(fake.plannerPosts())).toEqual([...Array(4).fill(M38), ...Array(4).fill(M36), ...Array(4).fill(LITE)]);
    expect(fake.interactionPosts()).toHaveLength(0);
    expect(sleeps).toEqual([2000, 5000, 10_000, 2000, 5000, 10_000, 2000, 5000, 10_000]);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job.plannerModel).toBeUndefined();
    expect(job.plannerSkipped).toEqual([{ model: M38, why: "busy" }, { model: M36, why: "busy" }]);
    expect(job.costUsd).toBe(0);
    expect(JSON.stringify(job)).not.toContain("high demand");
  });

  it("a timeout on 3.8: no fallback, 1 planner POST", async () => {
    const { fake, deps } = await setup({ plannerThrow: () => "timeout" });
    const r = await go(deps);
    expect(r.state).toBe("failed");
    expect(r.reason).not.toContain("ลองทุกรุ่นแล้ว");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a quota-exhausted 429: no fallback, 1 planner POST", async () => {
    const quota = `{"error":{"code":429,"message":"You exceeded your current quota, check your plan and billing. daily limit","status":"RESOURCE_EXHAUSTED"}}`;
    const { fake, deps } = await setup({ plannerStatus: () => 429, plannerBody: quota });
    const r = await go(deps);
    expect(r.reason).toBe("โควตา Gemini เต็ม (429) ลองใหม่ภายหลังหรือเช็ค billing");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("a plain 429 retries and then falls back like a 503", async () => {
    const { fake, deps } = await setup({ plannerStatus: (_n, m) => (m === M38 ? 429 : undefined), plannerBody: `{"error":{"status":"RESOURCE_EXHAUSTED","message":"plain"}}` });
    expect((await go(deps)).state).toBe("done");
    expect(modelsOf(fake.plannerPosts())).toEqual([M38, M38, M38, M38, M36]);
  });

  it("another 4xx (not a schema error): no fallback, 1 planner POST", async () => {
    const { fake, deps } = await setup({ plannerStatus: () => 400, plannerBody: `{"error":{"code":400,"message":"API key not valid"}}` });
    const r = await go(deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toContain("(400)");
    expect(fake.plannerPosts()).toHaveLength(1);
    const d = await setup({ plannerStatus: () => 403 });
    expect((await go(d.deps)).state).toBe("failed");
    expect(d.fake.plannerPosts()).toHaveLength(1);
  });

  it("3.6 refuses the schema (400): not retried, skipped and recorded, falls to lite; the cost is the lite call at the lite rate", async () => {
    const schema400 = `{"error":{"code":400,"message":"Unknown name \\"responseJsonSchema\\": response schema is not supported by this model","status":"INVALID_ARGUMENT"}}`;
    const { db, fake, deps } = await setup({
      plannerStatus: (_n, m) => (m === M38 ? 503 : m === M36 ? 400 : undefined),
      plannerBody: (_n, m) => (m === M36 ? schema400 : undefined),
      plannerUsage: { promptTokenCount: 2000, candidatesTokenCount: 1000 },
    });
    const events: ClipProgress[] = [];
    const r = await go({ ...deps, onProgress: (p) => events.push(p) });
    expect(r.state).toBe("done");
    expect(modelsOf(fake.plannerPosts())).toEqual([M38, M38, M38, M38, M36, LITE]);
    expect(fake.interactionPosts()).toHaveLength(1);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job.plannerModel).toBe(LITE);
    expect(job.plannerSkipped).toEqual([{ model: M38, why: "busy" }, { model: M36, why: "schema" }]);
    expect(job.plannerCostUsd).toBeCloseTo((2000 * 0.3 + 1000 * 2.5) / 1e6, 9);
    expect(events.map((e) => e.notice).filter((x) => x?.includes("สลับไปใช้รุ่นสำรอง"))).toEqual([
      "Gemini ไม่ว่าง สลับไปใช้รุ่นสำรอง (gemini-3.6-flash)…",
      "Gemini รุ่น gemini-3.6-flash ใช้รูปแบบคำตอบนี้ไม่ได้ สลับไปใช้รุ่นสำรอง (gemini-3.5-flash-lite)…",
    ]);
  });

  it("the last model also refuses the schema: failed with ลองทุกรุ่นแล้ว, one POST each after the 3.8 cycle", async () => {
    const { fake, deps } = await setup({ plannerStatus: (_n, m) => (m === M38 ? 503 : 400), plannerBody: (_n, m) => (m === M38 ? undefined : `{"error":{"message":"bad schema"}}`) });
    const r = await go(deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toContain("ลองทุกรุ่นแล้ว");
    expect(fake.plannerPosts()).toHaveLength(6);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a content failure re-plans once on the model that produced the plan; the re-plan never falls back, and both billed calls are summed", async () => {
    const bad = planJson(1, "ดีที่สุด" + FILL);
    // calls 1-4: 3.8 busy; 5: 3.6 answers a plan with a banned word; 6: the re-plan on 3.6 is clean
    const { db, fake, deps } = await setup({ plannerStatus: (_n, m) => (m === M38 ? 503 : undefined), planAt: (n) => (n === 5 ? bad : undefined) });
    const r = await go(deps, { style: style({ banned: ["ดีที่สุด"] }) });
    expect(r.state).toBe("done");
    expect(modelsOf(fake.plannerPosts())).toEqual([M38, M38, M38, M38, M36, M36]);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job.plannerModel).toBe(M36);
    expect(job.plannerCostUsd).toBeCloseTo(2 * cost(M36), 9);
  });

  it("a second content failure ends the round on the same model: 3.8 x4, 3.6 x2, never lite; both billed calls count", async () => {
    const bad = planJson(1, "ดีที่สุด" + FILL);
    const { db, fake, deps } = await setup({ plannerStatus: (_n, m) => (m === M38 ? 503 : undefined), plan: bad });
    const r = await go(deps, { style: style({ banned: ["ดีที่สุด"] }) });
    expect(r).toMatchObject({ state: "failed", reason: "มีคำต้องห้ามในบท" });
    expect(modelsOf(fake.plannerPosts())).toEqual([M38, M38, M38, M38, M36, M36]);
    expect(fake.interactionPosts()).toHaveLength(0);
    const job = (await getJob(db, "job-1")) as ClipJob;
    expect(job.plannerModel).toBe(M36);
    expect(job.costUsd).toBeCloseTo(2 * cost(M36), 9);
  });

  it("the worst case is bounded: 3.8 x4, 3.6 x4, lite 3 busy + 1 content, lite re-plan x4 busy = 16 planner POSTs", async () => {
    const bad = planJson(1, "ดีที่สุด" + FILL);
    // calls 1-8 busy (3.8, 3.6); lite: 9-11 busy, 12 banned plan, then the re-plan 13-16 busy
    const { fake, deps } = await setup({ plannerStatus: (n) => (n === 12 ? undefined : 503), plan: bad });
    const r = await go(deps, { style: style({ banned: ["ดีที่สุด"] }) });
    expect(r.state).toBe("failed");
    expect(fake.plannerPosts()).toHaveLength(16);
    expect(modelsOf(fake.plannerPosts()).slice(8)).toEqual(Array(8).fill(LITE));
    expect(fake.interactionPosts()).toHaveLength(0);
  });
});

describe("planner rate card", () => {
  it("each model bills at its own estimated rate; an id with no price is unknown", () => {
    const u = { promptTokenCount: 1_000_000, candidatesTokenCount: 500_000, thoughtsTokenCount: 500_000 };
    expect(chatCost(u, M38)).toBeCloseTo(0.75 + 3.75, 9);
    expect(chatCost(u, M36)).toBeCloseTo(0.75 + 3.75, 9);
    expect(chatCost(u, LITE)).toBeCloseTo(0.3 + 2.5, 9);
    expect(chatCost(u, "gemini-x")).toBeNull();
    expect(chatCost(undefined, LITE)).toBeNull();
    expect(Object.keys(GEMINI_CHAT_RATES)).toEqual([M38, M36, LITE]);
  });
});
