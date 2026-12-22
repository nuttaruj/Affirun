import { describe, expect, it, vi } from "vitest";
import { Autopilot, COOL_OFF_MS, RESCAN_MS, autopilotPatch, candidatesOf, cleanAutopilot, usageOf, type AutoOutcome, type AutopilotDeps, type AutopilotSettings } from "../src/core/autopilot";
import { autoSeconds, talkingPoints } from "../src/core/clip/autoLength";
import { BrokenJobError } from "../src/core/clip/db";
import type { ClipJob } from "../src/core/clip/job";
import type { ProductRow } from "../src/core/store/productStore";
import { product } from "./clip/fake";

const T0 = new Date(2026, 9, 22, 10, 0, 0);
const at = (days: number, hour = 9) => new Date(2026, 9, 22 + days, hour).toISOString();
const row = (n: number, over: Partial<ProductRow> = {}): ProductRow => ({ rank: n, score: 100 - n, reason: "", clippedAt: null, firstSeenAt: at(0), lastSeenAt: at(0), product: product({ id: `shopee:${n}`, itemId: String(n) }), ...over });
const job = (n: number, over: Partial<ClipJob> = {}): ClipJob => ({
  id: `j${n}`, productId: `shopee:${n}`, itemId: String(n), status: "done", state: "done", createdAt: at(0), seconds: 10, requestedSeconds: 10,
  segments: [{ status: "completed", interactionId: "i", costUsd: 1, finishedAt: at(0) }], plannerCostUsd: 0.01, costUsd: 1.01, costEstimated: true, estimateUsd: 1.02, ...over,
});

describe("autopilot settings (untrusted)", () => {
  it("is off unless enabled is exactly true, and clamps both limits", () => {
    for (const v of [undefined, null, "x", {}, { enabled: "true" }, { enabled: 1 }]) expect(cleanAutopilot(v)).toEqual({ enabled: false, clipsPerDay: 10, dailyCapUsd: 20 });
    expect(cleanAutopilot({ enabled: true, clipsPerDay: 9999, dailyCapUsd: 1e9 })).toEqual({ enabled: true, clipsPerDay: 50, dailyCapUsd: 500 });
    expect(cleanAutopilot({ clipsPerDay: -3, dailyCapUsd: 0 })).toMatchObject({ clipsPerDay: 1, dailyCapUsd: 1 });
    expect(cleanAutopilot({ clipsPerDay: NaN, dailyCapUsd: Infinity })).toMatchObject({ clipsPerDay: 10, dailyCapUsd: 20 });
  });
});

it("a change with a bad value keeps the owner's limit instead of a default", () => {
  expect(autopilotPatch({ dailyCapUsd: null, clipsPerDay: "9", enabled: 1, x: 1 })).toEqual({});
  expect(autopilotPatch({ dailyCapUsd: 3, enabled: false })).toEqual({ dailyCapUsd: 3, enabled: false });
});

describe("system-picked length", () => {
  const plain = product({ title: "แก้ว", priceTHB: 99, priceBeforeTHB: null, rating: null, ratingCount: null, sold: 5, historicalSold: null });
  const rich = product({ title: "ก".repeat(70), priceTHB: 900, priceBeforeTHB: 1800, rating: 4.9, ratingCount: 900, historicalSold: 5000 });
  it("gives 20 s to a product with much to say, else 10 s, and missing facts are no reason", () => {
    expect([talkingPoints(plain), autoSeconds(plain)]).toEqual([0, 10]);
    expect([talkingPoints(rich), autoSeconds(rich)]).toEqual([5, 20]);
  });
  it("stays inside what the model can make", () => {
    expect(autoSeconds(rich, [10])).toBe(10);
    expect(autoSeconds(plain, [20])).toBe(20);
    expect(autoSeconds(plain, [])).toBeUndefined();
  });
});

describe("today's usage", () => {
  it("counts money on the day it was spent, deleted clips included", () => {
    expect(usageOf([job(1), job(2, { dismissed: true })], T0)).toMatchObject({ made: 2, usd: expect.closeTo(2.02) });
    expect(usageOf([job(1, { createdAt: at(-1), segments: [{ status: "completed", costUsd: 1, finishedAt: at(-1) }] })], T0)).toMatchObject({ made: 0, usd: 0 });
    // began yesterday, finished today
    expect(usageOf([job(1, { createdAt: at(-1) })], T0)).toMatchObject({ made: 0, usd: 1 });
  });
  it("counts an unfinished clip at its full estimate, and a send with an unknown result too", () => {
    const open = job(1, { state: "generating", segments: [{ status: "submitted", interactionId: "i" }], costUsd: 0.01 });
    expect(usageOf([open], T0).usd).toBeCloseTo(1.02);
    expect(usageOf([{ ...open, createdAt: at(-2) } as ClipJob], T0).usd).toBeCloseTo(1.01);
    expect(usageOf([{ ...open, state: "needs_reconcile" } as ClipJob], T0)).toMatchObject({ made: 1, usd: expect.closeTo(1.02) });
  });
  it("a reservation counts until its job is on disk, never twice", () => {
    const res = new Map([["shopee:1", 1.02]]);
    expect(usageOf([], T0, res)).toMatchObject({ made: 1, usd: 1.02 });
    expect(usageOf([job(1, { auto: true, state: "planning", segments: [{ status: "pending" }], plannerCostUsd: undefined, costUsd: 0 })], T0, res)).toMatchObject({ made: 1, usd: 1.02 });
    // done and still getting its text: the job on disk is the one that counts
    expect(usageOf([job(1)], T0, res)).toMatchObject({ made: 1, usd: expect.closeTo(1.01) });
  });
  it("what is left to send counts for the autopilot's own clips only", () => {
    const paused = job(1, { createdAt: at(-9), state: "generating", seconds: 20, estimateUsd: 2, costUsd: 1, segments: [{ status: "completed", costUsd: 1, finishedAt: at(-9), interactionId: "i" }, { status: "pending" }] });
    expect(usageOf([paused], T0)).toMatchObject({ usd: 0, spent: 0 });
    expect(usageOf([{ ...paused, auto: true } as ClipJob], T0)).toMatchObject({ usd: 1, spent: 0 });
  });
});

describe("candidates", () => {
  const none = new Set<string>();
  const unsent = { state: "failed", segments: [{ status: "pending" as const }], costUsd: 0.01 } as const;
  it("takes ranked products seen in the last 3 days that never had a clip, a deleted one included", () => {
    const rows = [row(1), row(2), row(3, { lastSeenAt: at(-4) }), row(4), row(5)];
    expect(candidatesOf(rows, [job(1), job(4, { dismissed: true, createdAt: at(-30) })], T0, new Set(["shopee:5"])).map((p) => p.id)).toEqual(["shopee:2"]);
  });
  it("tries a clip that failed before any video request again, but not on the same day", () => {
    expect(candidatesOf([row(1)], [job(1, { ...unsent, segments: [{ status: "pending" }] })], T0, none)).toEqual([]);
    expect(candidatesOf([row(1)], [job(1, { ...unsent, segments: [{ status: "pending" }], createdAt: at(-1) })], T0, none)).toHaveLength(1);
    expect(candidatesOf([row(1)], [job(1, { state: "failed", createdAt: at(-1), segments: [{ status: "failed", interactionId: "i" }] })], T0, none)).toEqual([]);
  });
});

/** Two lanes that ask for clips one at a time, like the controller's pool; `make` decides how each clip ends and may write its job. */
const rig = (s: Partial<AutopilotSettings>, rows: ProductRow[], make: (id: string) => { out: AutoOutcome; quota?: boolean; job?: ClipJob } = (id) => ({ out: "done", job: job(Number(id.split(":")[1])) }), over: Partial<AutopilotDeps> = {}) => {
  const set: AutopilotSettings = { enabled: true, clipsPerDay: 10, dailyCapUsd: 20, ...s };
  const jobs: ClipJob[] = [];
  const made: string[] = [];
  const clock = { t: T0.getTime() };
  let most = 0;
  const scan = vi.fn(async () => ({ reason: "x" as string | null, needsOwner: false }));
  const d: AutopilotDeps = {
    settings: async () => ({ ...set }), problem: async () => null, rows: async () => rows, jobs: async () => [...jobs], queued: () => [],
    price: async () => ({ seconds: 10, usd: 1.02 }), busy: () => false, resume: async () => undefined, scan,
    run: async (take, onDone) => {
      let turn: Promise<unknown> = Promise.resolve();
      let live = 0;
      const lane = async () => {
        for (;;) {
          const p = turn.then(take);
          turn = p;
          const n = await p;
          if (!n) return;
          most = Math.max(most, ++live);
          await new Promise((r) => setTimeout(r, 1));
          made.push(n.product.id);
          const r = make(n.product.id);
          if (r.job) jobs.push(r.job);
          live--;
          onDone(n.product.id, r.out, r.quota ?? false);
        }
      };
      await Promise.all([lane(), lane()]);
    },
    onChange: () => undefined, now: () => new Date(clock.t), ...over,
  };
  return { a: new Autopilot(d), set, jobs, made, clock, scan, most: () => most };
};
const many = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1));

describe("autopilot loop", () => {
  it("does nothing while off", async () => {
    const r = rig({ enabled: false }, many(5));
    await r.a.tick();
    expect(r.made).toEqual([]);
    expect(r.scan).not.toHaveBeenCalled();
  });
  it("two lanes make exactly the daily number, each product once, and start again the next day", async () => {
    const r = rig({ clipsPerDay: 3 }, many(8));
    await r.a.tick();
    expect(r.made).toEqual(["shopee:1", "shopee:2", "shopee:3"]);
    expect(r.most()).toBe(2);
    await r.a.tick();
    expect(r.made).toHaveLength(3);
    r.clock.t += 86_400_000;
    await r.a.tick();
    expect(r.made.length).toBeGreaterThan(3);
    expect(new Set(r.made).size).toBe(r.made.length);
  });
  it("never lets two lanes pass the money limit together", async () => {
    const r = rig({ dailyCapUsd: 2.5 }, many(8));
    await r.a.tick();
    expect(r.made).toHaveLength(2);
    expect(r.a.snapshot().text).toContain("เพดาน $2.5");
    const one = rig({ dailyCapUsd: 1.5 }, many(8));
    await one.a.tick();
    expect(one.made).toHaveLength(1);
    const zero = rig({ dailyCapUsd: 1 }, many(8));
    await zero.a.tick();
    expect(zero.made).toEqual([]);
  });
  it("a switch-off between clips stops the next one", async () => {
    const r = rig({}, many(8), (id) => {
      r.set.enabled = false;
      return { out: "done", job: job(Number(id.split(":")[1])) };
    });
    await r.a.tick();
    expect(r.made.length).toBeLessThanOrEqual(2);
    expect(r.a.snapshot().text).toBe("ปิดอยู่");
  });
  it("rests an hour after 3 failures in a row, or at once on a quota error, and never offers a product twice in a day", async () => {
    const r = rig({}, many(20), () => ({ out: "failed" }));
    await r.a.tick();
    const n = r.made.length;
    expect(n).toBeGreaterThanOrEqual(3);
    expect(n).toBeLessThanOrEqual(4);
    expect(r.a.snapshot().attention).toBe(true);
    await r.a.tick();
    expect(r.made).toHaveLength(n);
    r.clock.t += COOL_OFF_MS;
    await r.a.tick();
    expect(r.made.length).toBeGreaterThan(n);
    expect(new Set(r.made).size).toBe(r.made.length);
    const q = rig({}, many(20), () => ({ out: "failed", quota: true }));
    await q.a.tick();
    expect(q.made.length).toBeLessThanOrEqual(2);
  });
  it("scans when products run low, at most once per 6 hours, and says when the owner must log in", async () => {
    const r = rig({}, [], undefined, { scan: vi.fn(async () => ({ reason: "กรุณาเข้าสู่ระบบก่อน", needsOwner: true })) });
    const scan = vi.spyOn((r.a as unknown as { d: AutopilotDeps }).d, "scan");
    await r.a.tick();
    await r.a.tick();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(r.a.snapshot()).toMatchObject({ attention: true, text: expect.stringContaining("เข้าสู่ระบบ") });
    r.clock.t += RESCAN_MS;
    await r.a.tick();
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it("the last scan is read from the products, so a restart or a changed setting does not scan again early; not-now is asked again", async () => {
    const scan = vi.fn(async () => null);
    const fresh = rig({}, [row(1, { lastSeenAt: new Date(T0.getTime() - 3600_000).toISOString() })], undefined, { scan });
    await fresh.a.tick();
    await fresh.a.changed();
    expect(scan).not.toHaveBeenCalled();
    const old = rig({}, [], undefined, { scan });
    await old.a.tick();
    await old.a.tick();
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it("asks before every paid request of a resume: own clips only, while on, inside the money left", async () => {
    const mine = job(1, { auto: true, state: "generating", estimateUsd: 2, costUsd: 1, segments: [{ status: "completed", costUsd: 1, finishedAt: at(-1), interactionId: "i" }, { status: "pending" }] });
    const answers: (string | null)[] = [];
    const r = rig({}, [], undefined, { resume: async (ask) => {
      answers.push(await ask(mine), await ask({ ...mine, auto: undefined }));
      r.set.dailyCapUsd = 0.5;
      answers.push(await ask(mine));
      r.set.dailyCapUsd = 20;
      r.set.enabled = false;
      answers.push(await ask(mine));
    } });
    r.jobs.push(mine);
    await r.a.tick();
    expect(answers.map((x) => x === null)).toEqual([true, false, false, false]);
  });
  it("says so when the limit is too low for a single clip", async () => {
    const r = rig({ dailyCapUsd: 1 }, many(2));
    await r.a.tick();
    expect(r.a.snapshot().text).toContain("ไม่พอสำหรับ 1 คลิป");
  });
  it("continues unfinished clips once per half hour, and polls what was sent even when the limit is used up", async () => {
    const resume = vi.fn(async () => undefined);
    const open = job(1, { state: "generating", segments: [{ status: "submitted", interactionId: "i" }], costUsd: 0 });
    const r = rig({}, [], undefined, { resume });
    r.jobs.push(open);
    await r.a.tick();
    await r.a.tick();
    expect(resume).toHaveBeenCalledTimes(1);
    const over = rig({ dailyCapUsd: 1 }, [], undefined, { resume });
    over.jobs.push(open);
    await over.a.tick();
    expect(resume).toHaveBeenCalledTimes(2);
  });
  it("waits while other work runs or the setup is incomplete, and makes nothing it cannot price", async () => {
    const busy = rig({}, many(3), undefined, { busy: () => true });
    await busy.a.tick();
    const noKey = rig({}, many(3), undefined, { problem: async () => "ยังไม่ได้ตั้ง key" });
    await noKey.a.tick();
    const noPrice = rig({}, many(3), undefined, { price: async () => null });
    await noPrice.a.tick();
    expect([...busy.made, ...noKey.made, ...noPrice.made]).toEqual([]);
    expect(noKey.a.snapshot().attention).toBe(true);
  });
  it("an unreadable job file stops everything and names the file", async () => {
    const r = rig({}, many(3), undefined, { jobs: async () => { throw new BrokenJobError("x.json"); } });
    await r.a.tick();
    expect(r.made).toEqual([]);
    expect(r.a.snapshot()).toMatchObject({ attention: true, text: expect.stringContaining("x.json") });
  });
});
