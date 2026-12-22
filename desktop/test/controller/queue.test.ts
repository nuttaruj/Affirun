import { describe, expect, it, vi } from "vitest";
import { CLIP_LENGTHS } from "../../src/core/clip/format";
import { BAD_LENGTH_TEXT, SKIP_NO_PRODUCT_TEXT, SKIP_OPEN_JOB_TEXT, createClipController, type ClipEnv } from "../../src/core/clip/controller";
import type { ClipJob } from "../../src/core/clip/job";
import { runClip as engineRun } from "../../src/core/clip/run";
import { clearProducts, getJob, putJob, putVideo, upsertProducts } from "../memdb";
import type { QueueArea } from "../../src/core/clip/queue";
import { DEFAULT_CLIP_DEFAULTS, LEGACY_STYLE, type ClipDefaults } from "../../src/core/style/catalog";
import { resolveStyle, sceneCharacterText } from "../../src/core/style/resolve";
import { NOW } from "../clock";
import { FILL, KEY, MP4, planJson, product, setup, type FakeOpts } from "../clip/fake";

const memArea = () => {
  const m: Record<string, unknown> = {};
  const area: QueueArea = {
    get: (async (k: string) => (k in m ? { [k]: m[k] } : {})) as QueueArea["get"],
    set: async (o: Record<string, unknown>) => void Object.assign(m, o),
    remove: (async (k: string) => void delete m[k]) as QueueArea["remove"],
  };
  return { area, m };
};

const systemOf = (c: { body: unknown }) => (c.body as { systemInstruction: { parts: { text: string }[] } }).systemInstruction.parts[0]!.text;
const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
const D: ClipDefaults = { ...DEFAULT_CLIP_DEFAULTS, seconds: 10 };

/** A plan whose videoPrompt names every given character text, so it passes the planner's own character check in any scene. */
const planNaming = (...whos: string[]) => ({
  ...planJson(1),
  segments: [{ videoPrompt: `${whos.join(" / ")}. Vertical 9:16 scene. voiceover in Thai "${FILL}"`, narration: FILL }],
});

/** A panel's world: one fake IndexedDB + fake Gemini + fake storage, shared by every controller made from it (a reopened panel or a second window). */
const world = async (n = 3, plan?: unknown, fakeOpts: FakeOpts = {}, onGet?: (call: number) => void) => {
  const s = await setup({ ...(plan ? { plan } : {}), ...fakeOpts });
  await upsertProducts(s.db, ids(n).map((i) => product({ id: `shopee:${i}`, itemId: i, title: `สินค้า ${i}` })), NOW);
  const { area: raw, m } = memArea();
  let gets = 0;
  const area: QueueArea = { ...raw, get: (async (k: string) => { const r = await raw.get(k); onGet?.(++gets); return r; }) as QueueArea["get"] };
  const events: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if ((init?.method ?? "GET") === "POST") events.push(url.includes(":generateContent") ? "planner" : "video");
    return s.fake.fetchImpl(input, init);
  };
  let jobN = 0;
  const base = {
    db: s.db,
    getKey: async () => KEY,
    fetchImpl,
    engine: { sleep: async () => undefined, intervalMs: 1, newId: () => `job-${++jobN}`, now: () => NOW },
    images: s.deps.images,
    onChange: () => undefined,
    queueArea: area,
    rng: () => 0,
  } satisfies ClipEnv;
  const make = (over: Partial<ClipEnv> = {}) => {
    const runClip = vi.fn<typeof engineRun>((...a) => engineRun(...a));
    const renderOverlay = vi.fn(async () => {
      events.push("render:start");
      await Promise.resolve();
      events.push("render:end");
      return new Blob([MP4, MP4]);
    });
    const env: ClipEnv = { ...base, runClip, renderOverlay, ...over };
    return { c: createClipController(env), env, runClip, renderOverlay };
  };
  return { ...s, m, events, make, area };
};

describe("queue in the controller (fake fetch, no paid call)", () => {
  it("S2: nothing is sent before the click; mount alone sends nothing", async () => {
    const w = await world();
    const { c } = w.make();
    await c.mount();
    expect(w.fake.calls).toHaveLength(0);
    expect(c.queue.running).toBe(false);
  });

  it("S1: 3 products, one click -> 3 clips strictly one after the other (the overlay settles before the next planner call), confirm:true each", async () => {
    const w = await world();
    const { c, runClip } = w.make();
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(w.events).toEqual(["planner", "video", "render:start", "render:end", "planner", "video", "render:start", "render:end", "planner", "video", "render:start", "render:end"]);
    expect(runClip.mock.calls.map((a) => [a[0].id, a[1].confirm, a[1].seconds])).toEqual([["shopee:1", true, 10], ["shopee:2", true, 10], ["shopee:3", true, 10]]);
    expect(c.queue).toMatchObject({ running: false, total: 3, ok: 3, failed: 0, skipped: [], pending: 0 });
    expect(w.m.clipQueue).toBeUndefined();
    expect(c.isBusy("shopee:1")).toBe(false);
  });

  it("while a clip runs, every product is locked, a dialog confirm is ignored and resume() does nothing", async () => {
    const w = await world();
    const probe: boolean[] = [];
    const holder: { c?: ReturnType<typeof w.make>["c"] } = {};
    const m = w.make({
      renderOverlay: async () => {
        probe.push(holder.c!.isBusy("shopee:3"), holder.c!.queueRunning);
        await holder.c!.confirm(product({ id: "shopee:3", itemId: "3" }), 10);
        await holder.c!.resume();
        return new Blob([MP4]);
      },
    });
    holder.c = m.c;
    await m.c.mount();
    await m.c.startQueue([{ productId: "shopee:1" }], D);
    expect(probe).toEqual([true, true]);
    expect(m.runClip).toHaveBeenCalledTimes(1);
  });

  it("S2: stop during clip 1 -> clip 1 finishes, no planner POST for clip 2, the rest stays pending; resume starts it", async () => {
    const w = await world();
    const holder: { c?: ReturnType<typeof w.make>["c"] } = {};
    let renders = 0;
    const { c } = w.make({
      renderOverlay: async () => {
        if (++renders === 1) holder.c!.stopQueue();
        return new Blob([MP4, MP4]);
      },
    });
    holder.c = c;
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(w.fake.plannerPosts()).toHaveLength(1);
    expect(w.fake.interactionPosts()).toHaveLength(1);
    expect(c.views.get("shopee:1")?.phase).toBe("done");
    expect(c.queue).toMatchObject({ running: false, ok: 1, pending: 2 });
    expect(w.m.clipQueue).toBeDefined();

    // "ทำต่อ" is a click: now (and only now) the other two start.
    await c.resumeQueue();
    expect(w.fake.plannerPosts()).toHaveLength(3);
    expect(c.queue).toMatchObject({ running: false, total: 2, ok: 2, pending: 0 });
  });

  it("S3: a product's override is used for that product, the rest use the defaults, random is drawn by the injected rng and stored on the job", async () => {
    const w = await world();
    const { c } = w.make({ rng: () => 0.999 });
    await c.mount();
    await c.startQueue(
      [{ productId: "shopee:1" }, { productId: "shopee:2", override: { scene: "studio", tone: "hardsell" } }, { productId: "shopee:3", override: { tone: "random" } }],
      { ...D, scene: "lifestyle", tone: "friendly" },
    );
    const sys = w.fake.plannerPosts().map(systemOf);
    expect(sys[0]).toContain("lifestyle scene inside a home");
    expect(sys[0]).toContain("friendly and casual");
    expect(sys[1]).toContain("clean studio product shot");
    expect(sys[1]).toContain("hard-sell");
    expect(sys[2]).toContain("lifestyle scene inside a home");
    expect(sys[2]).toContain("soft, gentle");
    const styles = await Promise.all(["job-1", "job-2", "job-3"].map(async (id) => ((await getJob(w.db, id)) as ClipJob).style));
    expect(styles.map((s) => [s?.scene, s?.tone])).toEqual([["lifestyle", "friendly"], ["studio", "hardsell"], ["lifestyle", "soft"]]);
  });

  it("length is global: a queue of 3 uses the default seconds for all 3", async () => {
    const w = await world();
    const { c, runClip } = w.make({ getSeconds: async () => 30 });
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), { ...D, seconds: 20 });
    expect(runClip.mock.calls.map((a) => a[1].seconds)).toEqual([30, 30, 30]);
  });

  it("a raw stored queue asking for 40 s is kept and runs as 30 s: 3 video POSTs", async () => {
    const w = await world(1, undefined, { segments: 3 });
    w.m.clipQueue = { items: [{ productId: "shopee:1" }], defaults: { ...D, seconds: 40 } };
    const { c, runClip } = w.make();
    await c.mount();
    await c.resumeQueue();
    expect(runClip).toHaveBeenCalledTimes(1);
    expect(runClip.mock.calls[0]![1].seconds).toBe(30);
    expect(w.fake.interactionPosts()).toHaveLength(3);
    expect(await getJob(w.db, "job-1")).toMatchObject({ state: "done", seconds: 30 });
  });

  it("CLIP_LENGTHS does not offer 40", () => {
    expect([...CLIP_LENGTHS]).toEqual([10, 20, 30]);
  });

  it.each([
    ["missing", undefined],
    ["throwing", async () => { throw new Error("storage"); }],
    ["not a CLIP_SECONDS value (7)", async () => 7],
    ["not a CLIP_SECONDS value (100)", async () => 100],
    ["NaN", async () => NaN],
    ["0", async () => 0],
  ])("getSeconds %s -> the round's stored seconds are used", async (_n, getSeconds) => {
    const w = await world();
    const { c, runClip } = w.make(getSeconds ? { getSeconds } : {});
    await c.mount();
    await c.startQueue(ids(2).map((i) => ({ productId: `shopee:${i}` })), { ...D, seconds: 20 });
    expect(runClip.mock.calls.map((a) => a[1].seconds)).toEqual([20, 20]);
  });

  it("no valid length anywhere: the round is refused with a Thai notice, nothing is stored or sent", async () => {
    const w = await world();
    const { c, runClip } = w.make({ getSeconds: async () => 7 });
    await c.mount();
    expect(await c.startQueue([{ productId: "shopee:1" }], { ...D, seconds: 7 })).toBe(false);
    expect(c.notice).toBe(BAD_LENGTH_TEXT);
    expect(runClip).not.toHaveBeenCalled();
    expect(w.m.clipQueue).toBeUndefined();
  });

  it("the resume bar follows the global length: a new default saved while the queue waits shows at once", async () => {
    const w = await world();
    w.m.clipQueue = { items: [{ productId: "shopee:1" }, { productId: "shopee:2" }], defaults: D };
    let secs = 10;
    const { c, runClip } = w.make({ getSeconds: async () => secs });
    await c.mount();
    expect(c.queue.lengths).toBe("10 วินาที");
    secs = 20;
    await c.refreshSeconds();
    expect(c.queue.lengths).toBe("20 วินาที");
    await c.resumeQueue();
    expect(runClip.mock.calls.map((a) => a[1].seconds)).toEqual([20, 20]);
  });

  it("resume on an unsupported length (OpenRouter) takes no item, shows a notice and leaves the queue intact", async () => {
    const w = await world();
    w.m.clipQueue = { items: [{ productId: "shopee:1" }, { productId: "shopee:2" }], defaults: D };
    const { c, runClip } = w.make({ checkSeconds: async (s) => `โมเดลนี้ไม่รองรับความยาว ${s} วินาที` });
    await c.mount();
    await c.resumeQueue();
    expect(runClip).not.toHaveBeenCalled();
    expect(c.notice).toBe("โมเดลนี้ไม่รองรับความยาว 10 วินาที");
    expect(c.queue).toMatchObject({ running: false, pending: 2 });
    expect((w.m.clipQueue as { items: unknown[] }).items).toHaveLength(2);
  });

  it("a new round on an unsupported length is refused before anything is stored", async () => {
    const w = await world();
    const { c, runClip } = w.make({ checkSeconds: async () => "ไม่รองรับ" });
    await c.mount();
    expect(await c.startQueue([{ productId: "shopee:1" }], D)).toBe(false);
    expect(c.notice).toBe("ไม่รองรับ");
    expect(runClip).not.toHaveBeenCalled();
    expect(w.m.clipQueue).toBeUndefined();
  });

  it("the length stops being supported mid-round: the clip in hand finishes, the next item is not taken, the queue pauses", async () => {
    const w = await world();
    let calls = 0;
    const { c, runClip } = w.make({ checkSeconds: async () => (++calls >= 3 ? "ไม่รองรับ" : null) });
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(runClip).toHaveBeenCalledTimes(1);
    expect(c.queue).toMatchObject({ running: false, ok: 1, pending: 2, stopReason: "หยุดคิว: ไม่รองรับ" });
    expect((w.m.clipQueue as { items: unknown[] }).items).toHaveLength(2);
  });

  it("a legacy stored item with its own seconds is ignored; resume uses the current default and the bar shows it", async () => {
    const w = await world();
    w.m.clipQueue = { items: [{ productId: "shopee:1", seconds: 20 }, { productId: "shopee:2", seconds: 30 }], defaults: D };
    const { c, runClip } = w.make({ getSeconds: async () => 30 });
    await c.mount();
    expect(c.queue).toMatchObject({ pending: 2, lengths: "30 วินาที" });
    await c.resumeQueue();
    expect(runClip.mock.calls.map((a) => [a[0].id, a[1].seconds])).toEqual([["shopee:1", 30], ["shopee:2", 30]]);
  });

  it("S4: one character for the round: the same words in every clip's prompt, whatever the scene", async () => {
    const character = { type: "animal_3d", kind: "rabbit" } as const;
    const w = await world(3, planNaming(sceneCharacterText("pov", character), sceneCharacterText("review_demo", character)));
    const { c } = w.make();
    await c.mount();
    await c.startQueue([{ productId: "shopee:1" }, { productId: "shopee:2", override: { scene: "review_demo" } }, { productId: "shopee:3" }], { ...D, scene: "pov", character });
    const sys = w.fake.plannerPosts().map(systemOf);
    expect(sceneCharacterText("pov", character)).not.toBe("");
    expect(sys[0]).toContain(sceneCharacterText("pov", character));
    expect(sys[1]).toContain(sceneCharacterText("review_demo", character));
    expect(sys[2]).toContain(sceneCharacterText("pov", character));
    const jobs = await Promise.all(["job-1", "job-2", "job-3"].map((id) => getJob(w.db, id) as Promise<ClipJob>));
    expect(jobs.map((j) => j.style?.character)).toEqual([character, character, character]);
  });

  it("S6: panel closed mid-queue -> a new panel shows the pending queue and sends nothing until 'ทำต่อ'; clear forgets it", async () => {
    const dog = { type: "animal_3d", kind: "dog" } as const;
    const w = await world(3, planNaming(sceneCharacterText("pov", dog)));
    const holder: { c?: ReturnType<typeof w.make>["c"] } = {};
    const first = w.make({ renderOverlay: async () => (holder.c!.stopQueue(), new Blob([MP4])) });
    holder.c = first.c;
    await first.c.mount();
    await first.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), { ...D, character: dog });
    first.c.dispose();
    const before = w.fake.calls.length;
    const posts = w.fake.posts().length;

    const second = w.make();
    await second.c.mount();
    expect(second.c.queue).toMatchObject({ running: false, pending: 2 });
    expect(w.fake.calls.length).toBe(before);
    expect(w.fake.posts().length).toBe(posts);

    await second.c.resumeQueue();
    expect(w.fake.plannerPosts()).toHaveLength(3);
    // The round's character survived the reopen.
    expect(systemOf(w.fake.plannerPosts()[2]!)).toContain(sceneCharacterText("pov", dog));

    // Clear on a third panel with something pending.
    const w2 = await world();
    const h2: { c?: ReturnType<typeof w2.make>["c"] } = {};
    const a = w2.make({ renderOverlay: async () => (h2.c!.stopQueue(), new Blob([MP4])) });
    h2.c = a.c;
    await a.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    const b = w2.make();
    await b.c.mount();
    expect(b.c.queue.pending).toBe(2);
    await b.c.clearQueue();
    expect(b.c.queue.pending).toBe(0);
    expect(w2.m.clipQueue).toBeUndefined();
    const n = w2.fake.plannerPosts().length;
    await b.c.resumeQueue();
    expect(w2.fake.plannerPosts()).toHaveLength(n);
  });

  it("a product with an open job is skipped with the reason, nothing is sent for it, and the round goes on", async () => {
    const w = await world();
    const open: ClipJob = {
      id: "job-old", productId: "shopee:2", itemId: "2", status: "generating", createdAt: NOW.toISOString(), seconds: 10, requestedSeconds: 10,
      state: "generating", segments: [{ status: "submitted", interactionId: "int-9" }], costUsd: 0, costEstimated: true,
    };
    await putJob(w.db, open);
    const { c, runClip } = w.make({ resumeJobs: async () => [] });
    await c.mount();
    expect(c.views.get("shopee:2")?.phase).toBe("paused");
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(runClip.mock.calls.map((a) => a[0].id)).toEqual(["shopee:1", "shopee:3"]);
    expect(w.fake.plannerPosts()).toHaveLength(2);
    expect(c.queue).toMatchObject({ ok: 2, failed: 0, skipped: [{ productId: "shopee:2", reason: SKIP_OPEN_JOB_TEXT }] });
    expect(SKIP_OPEN_JOB_TEXT).toBe("มีคลิปค้างอยู่");
  });

  it("a failed clip is counted and the round goes on to the next product", async () => {
    const w = await world();
    let n = 0;
    const { c } = w.make({
      runClip: async (...a) => {
        if (++n === 1) throw new Error("boom");
        return engineRun(...a);
      },
    });
    await c.mount();
    await c.startQueue(ids(2).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(c.queue).toMatchObject({ ok: 1, failed: 1, pending: 0 });
    expect(c.views.get("shopee:1")?.phase).toBe("failed");
    expect(c.views.get("shopee:2")?.phase).toBe("done");
  });

  it("a second start while running, or while a queue is waiting, is ignored", async () => {
    const w = await world();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c, runClip } = w.make({ renderOverlay: async () => (await gate, new Blob([MP4])) });
    await c.mount();
    const first = c.startQueue([{ productId: "shopee:1" }, { productId: "shopee:2" }], D);
    await vi.waitFor(() => expect(c.queue.running).toBe(true));
    await c.startQueue([{ productId: "shopee:3" }], D);
    await c.resumeQueue();
    release();
    await first;
    expect(runClip.mock.calls.map((a) => a[0].id)).toEqual(["shopee:1", "shopee:2"]);
  });

  it("the dialog path still works and passes the style it was given", async () => {
    const w = await world();
    const { c, runClip } = w.make();
    await c.mount();
    const style = { ...LEGACY_STYLE, scene: "studio" as const };
    await c.confirm(product({ id: "shopee:1", itemId: "1" }), 10, style);
    expect(runClip.mock.calls[0]![1]).toEqual({ seconds: 10, confirm: true, style });
    expect(systemOf(w.fake.plannerPosts()[0]!)).toContain("clean studio product shot");
  });
});

describe("mount order", () => {
  it("paid in-flight jobs are resumed before an overlay retry renders", async () => {
    const w = await world(1);
    const order: string[] = [];
    const done: ClipJob = {
      id: "job-0", productId: "shopee:1", itemId: "1", status: "done", createdAt: NOW.toISOString(), seconds: 10, requestedSeconds: 10, state: "done",
      segments: [{ status: "completed" }], costUsd: 1, costEstimated: true, videoId: "job-0",
      plan: { segments: [], postCaption: "c", hashtags: [], overlay: { title: "ชื่อ", callouts: ["หนึ่ง", "สอง"] } },
      style: { ...LEGACY_STYLE, text: "promo" },
    };
    await putJob(w.db, done);
    await putVideo(w.db, { id: "job-0", jobId: "job-0", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    const { c } = w.make({
      resumeJobs: async () => (order.push("resume"), []),
      renderOverlay: async () => (order.push("render"), new Blob([MP4, MP4])),
    });
    await c.mount({ resume: true });
    expect(order).toEqual(["resume", "render"]);
    expect(c.views.get("shopee:1")?.phase).toBe("done");
  });
});

type W = Awaited<ReturnType<typeof world>>;
type Ctl = ReturnType<W["make"]>["c"];
const pids = (...r: { runClip: { mock: { calls: Parameters<typeof engineRun>[] } } }[]) => r.flatMap((x) => x.runClip.mock.calls.map((a) => a[0].id));

describe("two windows share one storage and one lock", () => {
  it("while window A runs a round, window B cannot start, resume or confirm anything; once A is done, B can start without a reload", async () => {
    const w = await world();
    const hB: { c?: Ctl } = {};
    const a = w.make({
      renderOverlay: async () => {
        await hB.c!.startQueue([{ productId: "shopee:2" }], D);
        await hB.c!.resumeQueue();
        await hB.c!.confirm(product({ id: "shopee:3", itemId: "3" }), 10);
        return new Blob([MP4]);
      },
    });
    const b = w.make();
    hB.c = b.c;
    await a.c.mount();
    await b.c.mount();
    await a.c.startQueue([{ productId: "shopee:1" }], D);
    expect(b.runClip).not.toHaveBeenCalled();
    expect(w.fake.plannerPosts()).toHaveLength(1);
    expect(w.m.clipQueue).toBeUndefined();
    expect(b.c.notice).toBe("มีคลิปหรือคิวกำลังทำงานอยู่");

    // A has finished: nothing stays switched off in B.
    expect(await b.c.startQueue([{ productId: "shopee:2" }], D)).toBe(true);
    expect(pids(b)).toEqual(["shopee:2"]);
    expect(b.c.notice).toBe("");
  });

  it("a dialog clip in window A keeps window B's queue out", async () => {
    const w = await world();
    const hB: { c?: Ctl } = {};
    const a = w.make({
      renderOverlay: async () => {
        await hB.c!.startQueue([{ productId: "shopee:2" }], D);
        return new Blob([MP4]);
      },
    });
    const b = w.make();
    hB.c = b.c;
    await a.c.mount();
    await b.c.mount();
    await a.c.confirm(product({ id: "shopee:1", itemId: "1" }), 10, resolveStyle(D, undefined, () => 0));
    expect(b.runClip).not.toHaveBeenCalled();
    expect(b.c.notice).toBe("คิวกำลังทำงานอยู่");
    expect(w.fake.plannerPosts()).toHaveLength(1);
  });

  it("a stale copy in window B never runs an item twice, and B follows the storage after a refresh", async () => {
    const w = await world();
    const hB: { c?: Ctl } = {};
    let renders = 0;
    const seen: { duringPending?: number } = {};
    const a = w.make({
      renderOverlay: async () => {
        renders++;
        if (renders === 1) a.c.stopQueue();
        else if (renders === 2) {
          // A is making clip 2 right now; B only has an old picture of the queue.
          await hB.c!.resumeQueue();
          await hB.c!.refreshQueue();
          seen.duringPending = hB.c!.queue.pending;
        }
        return new Blob([MP4]);
      },
    });
    await a.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(a.c.queue.pending).toBe(2);

    const b = w.make();
    hB.c = b.c;
    await b.c.mount();
    expect(b.c.queue.pending).toBe(2);
    expect(b.c.queue.lengths).toBe("10 วินาที");

    await a.c.resumeQueue();
    expect(seen.duringPending).toBe(1);
    // B's picture is old (it is not refreshed after A finishes): its click re-reads storage and finds nothing left.
    await b.c.resumeQueue();
    expect(pids(a, b).sort()).toEqual(["shopee:1", "shopee:2", "shopee:3"]);
    expect(w.fake.plannerPosts()).toHaveLength(3);
    await b.c.refreshQueue();
    expect(b.c.queue.pending).toBe(0);
  });

  it("start refuses while a queue is stored (it is never overwritten) and says so", async () => {
    const w = await world();
    const hA: { c?: Ctl } = {};
    const a = w.make({ renderOverlay: async () => (hA.c!.stopQueue(), new Blob([MP4])) });
    hA.c = a.c;
    await a.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    const b = w.make();
    await b.c.mount();
    await b.c.startQueue([{ productId: "shopee:1" }], D);
    expect(b.runClip).not.toHaveBeenCalled();
    expect(b.c.notice).toBe("มีคิวค้างอยู่ กด ทำต่อ หรือ ล้างคิว ก่อน");
    expect((w.m.clipQueue as { items: unknown[] }).items).toHaveLength(2);
  });

  it("clear needs the lock: it does nothing while another window runs", async () => {
    const w = await world();
    const hB: { c?: Ctl } = {};
    const a = w.make({
      renderOverlay: async () => {
        a.c.stopQueue();
        await hB.c!.clearQueue();
        return new Blob([MP4]);
      },
    });
    const b = w.make();
    hB.c = b.c;
    await a.c.mount();
    await b.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(w.m.clipQueue).toBeDefined();
    expect(b.c.notice).toBe("คิวกำลังทำงานอยู่");
  });
});

describe("queue rules", () => {
  it("start and resume are refused while a dialog clip runs in this window", async () => {
    const w = await world();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const m = w.make({ renderOverlay: async () => (await gate, new Blob([MP4])) });
    await m.c.mount();
    const first = m.c.confirm(product({ id: "shopee:1", itemId: "1" }), 10, resolveStyle(D, undefined, () => 0));
    await vi.waitFor(() => expect(m.runClip).toHaveBeenCalledTimes(1));
    await m.c.startQueue([{ productId: "shopee:2" }], D);
    await m.c.resumeQueue();
    release();
    await first;
    expect(pids(m)).toEqual(["shopee:1"]);
    expect(w.m.clipQueue).toBeUndefined();
  });

  it("a quota-paused clip stops the round: nothing more starts, the rest stays stored, the reason is shown", async () => {
    const w = await world(3, undefined, { postStatus: () => 429 });
    const { c, runClip } = w.make();
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(w.fake.plannerPosts()).toHaveLength(1);
    expect(pids({ runClip })).toEqual(["shopee:1"]);
    expect(c.views.get("shopee:1")?.phase).toBe("paused");
    expect(c.queue).toMatchObject({ running: false, ok: 0, failed: 1, pending: 2, stopReason: "หยุดคิว: Gemini จำกัดโควตา", lengths: "10 วินาที" });
    expect((w.m.clipQueue as { items: unknown[] }).items).toHaveLength(2);
  });

  it("another failure (not quota) goes on to the next product", async () => {
    const w = await world();
    let n = 0;
    const { c } = w.make({ runClip: async (...a) => (++n === 1 ? Promise.reject(new Error("boom")) : engineRun(...a)) });
    await c.mount();
    await c.startQueue(ids(2).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(c.queue).toMatchObject({ failed: 1, ok: 1, stopReason: "" });
  });

  it("an open job from another window (not in this window's views) is refused by the engine and listed as skipped", async () => {
    const w = await world();
    const { c } = w.make();
    await c.mount();
    await putJob(w.db, {
      id: "job-x", productId: "shopee:2", itemId: "2", status: "generating", createdAt: NOW.toISOString(), seconds: 10, requestedSeconds: 10,
      state: "generating", segments: [{ status: "submitted", interactionId: "int-9" }], costUsd: 0, costEstimated: true,
    });
    await c.startQueue([{ productId: "shopee:1" }, { productId: "shopee:2" }], D);
    expect(c.queue).toMatchObject({ ok: 1, failed: 0, skipped: [{ productId: "shopee:2", reason: SKIP_OPEN_JOB_TEXT }] });
    expect(w.fake.plannerPosts()).toHaveLength(1);
    expect(c.views.get("shopee:2")).toBeUndefined();
  });

  it("a product with no row is skipped with a reason and the round goes on", async () => {
    const w = await world();
    const { c } = w.make();
    await c.mount();
    await c.startQueue([{ productId: "shopee:99" }, { productId: "shopee:1" }], D);
    expect(c.queue).toMatchObject({ ok: 1, skipped: [{ productId: "shopee:99", reason: SKIP_NO_PRODUCT_TEXT }] });
  });

  it("a restored queue drops products that are gone, in the view and in storage", async () => {
    const w = await world();
    const hA: { c?: Ctl } = {};
    const a = w.make({ renderOverlay: async () => (hA.c!.stopQueue(), new Blob([MP4])) });
    hA.c = a.c;
    await a.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    await clearProducts(w.db);
    await upsertProducts(w.db, [product({ id: "shopee:2", itemId: "2" })], NOW);
    const b = w.make();
    await b.c.mount();
    expect(b.c.queue.pending).toBe(1);
    expect((w.m.clipQueue as { items: { productId: string }[] }).items.map((i) => i.productId)).toEqual(["shopee:2"]);
    await b.c.resumeQueue();
    expect(pids(b)).toEqual(["shopee:2"]);
    expect(b.c.queue.pending).toBe(0);
  });

  it("a stored queue whose products are all gone is pruned, and a new round can start", async () => {
    const w = await world();
    const hA: { c?: Ctl } = {};
    const a = w.make({ renderOverlay: async () => (hA.c!.stopQueue(), new Blob([MP4])) });
    hA.c = a.c;
    await a.c.mount();
    await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(w.m.clipQueue).toBeDefined();
    await clearProducts(w.db);
    await upsertProducts(w.db, [product({ id: "shopee:7", itemId: "7" })], NOW);

    // refresh prunes the orphans under the lock
    const b = w.make();
    await b.c.mount();
    expect(b.c.queue.pending).toBe(0);
    expect(w.m.clipQueue).toBeUndefined();

    // even when nothing pruned it first, start treats an all-gone queue as empty
    await a.c.dismissQueueSummary();
    await upsertProducts(w.db, [product({ id: "shopee:8", itemId: "8" })], NOW);
    w.m.clipQueue = { items: [{ productId: "shopee:gone" }], defaults: D };
    expect(await b.c.startQueue([{ productId: "shopee:7" }], D)).toBe(true);
    expect(pids(b)).toEqual(["shopee:7"]);
  });

  it("start reports whether it was accepted, and calls onStarted only then", async () => {
    const w = await world();
    const hA: { c?: Ctl } = {};
    const a = w.make({ renderOverlay: async () => (hA.c!.stopQueue(), new Blob([MP4])) });
    hA.c = a.c;
    await a.c.mount();
    const started = vi.fn();
    expect(await a.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D, started)).toBe(true);
    expect(started).toHaveBeenCalledTimes(1);
    const b = w.make();
    await b.c.mount();
    const refused = vi.fn();
    expect(await b.c.startQueue([{ productId: "shopee:1" }], D, refused)).toBe(false);
    expect(refused).not.toHaveBeenCalled();
  });

  it("a planner-stage quota failure (429, quota used up) also stops the round", async () => {
    const body = '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}';
    const w = await world(3, undefined, { plannerStatus: () => 429, plannerBody: body });
    const { c } = w.make();
    await c.mount();
    await c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(c.views.get("shopee:1")?.phase).toBe("failed");
    expect(w.fake.plannerPosts()).toHaveLength(1);
    expect(w.fake.interactionPosts()).toHaveLength(0);
    expect(c.queue).toMatchObject({ failed: 1, pending: 2, stopReason: "หยุดคิว: Gemini จำกัดโควตา" });
  });

  it("stop pressed between taking an item and its send: nothing is sent and the item stays stored", async () => {
    const hC: { c?: Ctl } = {};
    const hW: { m?: Record<string, unknown> } = {};
    let fired = false;
    // The first storage read after the round was stored is next() taking its first item.
    const w = await world(3, undefined, {}, () => {
      if (!fired && hW.m?.clipQueue !== undefined) {
        fired = true;
        hC.c?.stopQueue();
      }
    });
    hW.m = w.m;
    const m = w.make();
    hC.c = m.c;
    await m.c.mount();
    await m.c.startQueue(ids(3).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(m.runClip).not.toHaveBeenCalled();
    expect(w.fake.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect((w.m.clipQueue as { items: { productId: string }[] }).items.map((i) => i.productId)).toEqual(["shopee:1", "shopee:2", "shopee:3"]);
    expect(m.c.queue).toMatchObject({ running: false, pending: 3 });
  });

  it("the finished-round summary can be dismissed", async () => {
    const w = await world();
    const { c } = w.make();
    await c.mount();
    await c.startQueue([{ productId: "shopee:1" }], D);
    expect(c.queue.total).toBe(1);
    c.dismissQueueSummary();
    expect(c.queue).toMatchObject({ total: 0, ok: 0 });
  });
});

describe("two lanes", () => {
  it("makes 2 clips at once, each product once, and burns text in one at a time", async () => {
    const w = await world(5);
    let live = 0, most = 0, rendering = 0, mostRendering = 0;
    const runClip = vi.fn<typeof engineRun>(async (...a) => {
      most = Math.max(most, ++live);
      await new Promise((r) => setTimeout(r, 2));
      try {
        return await engineRun(...a);
      } finally {
        live--;
      }
    });
    const { c } = w.make({ lanes: 2, runClip, renderOverlay: async () => {
      mostRendering = Math.max(mostRendering, ++rendering);
      await new Promise((r) => setTimeout(r, 2));
      rendering--;
      return new Blob([MP4, MP4]);
    } });
    await c.mount();
    await c.startQueue(ids(5).map((i) => ({ productId: `shopee:${i}` })), D);
    expect([most, mostRendering]).toEqual([2, 1]);
    expect(runClip.mock.calls.map((a) => a[0].id).sort()).toEqual(ids(5).map((i) => `shopee:${i}`));
    expect(c.queue).toMatchObject({ running: false, total: 5, k: 5, ok: 5, failed: 0, skipped: [], pending: 0 });
  });

  it("a queued product that already has a clip is skipped, not made again", async () => {
    const w = await world(2);
    const { c, runClip } = w.make({ lanes: 2 });
    await c.mount();
    await c.startQueue([{ productId: "shopee:1" }], D);
    await c.startQueue([{ productId: "shopee:1" }, { productId: "shopee:2" }], D);
    expect(runClip.mock.calls.map((a) => a[0].id)).toEqual(["shopee:1", "shopee:2"]);
    expect(c.queue.skipped).toEqual([{ productId: "shopee:1", reason: "มีคลิปแล้ว" }]);
  });

  it("the autopilot and the queue never run together", async () => {
    const w = await world(3);
    const { c, runClip } = w.make({ lanes: 2 });
    await c.mount();
    const list = [product({ id: "shopee:1", itemId: "1" })];
    let queued: boolean | undefined;
    await c.runAuto(async () => {
      const p = list.shift();
      if (p) queued = await c.startQueue([{ productId: "shopee:2" }], D);
      return p ? { product: p, seconds: 10, style: LEGACY_STYLE } : null;
    }, () => undefined);
    expect(queued).toBe(false);
    expect(((await getJob(w.db, "job-1")) as ClipJob).auto).toBe(true);
    expect(runClip).toHaveBeenCalledTimes(1);
    expect(c.working).toBe(false);
  });

  it("system-picked length: each clip gets its product's own length; a notice takes nothing from the queue", async () => {
    const w = await world(2);
    const runClip = vi.fn<typeof engineRun>(async (p, o) => ({ jobId: `x${p.itemId}`, state: "failed", seconds: o.seconds, costUsd: 0, costEstimated: true }));
    const { c } = w.make({ lanes: 2, runClip, autoLength: async () => ({ pick: (p) => (p.itemId === "1" ? 20 : 10) }) });
    await c.mount();
    await c.startQueue(ids(2).map((i) => ({ productId: `shopee:${i}` })), D);
    expect(runClip.mock.calls.map((a) => [a[0].itemId, a[1].seconds])).toEqual([["1", 20], ["2", 10]]);
    const bad = w.make({ autoLength: async () => ({ notice: "ทำไม่ได้" }) });
    await bad.c.mount();
    expect(await bad.c.startQueue([{ productId: "shopee:2" }], D)).toBe(false);
    expect(bad.c.notice).toBe("ทำไม่ได้");
  });

  it("a held resume polls the sent segment but sends no new one, and leaves the job resumable", async () => {
    const w = await world(1, planJson(2));
    await putJob(w.db, { id: "job-9", productId: "shopee:1", itemId: "1", status: "generating", state: "generating", createdAt: NOW.toISOString(), seconds: 20, requestedSeconds: 20, costUsd: 0, costEstimated: true, plan: planJson(2), segments: [{ status: "submitted", interactionId: "int-1" }, { status: "pending" }] } as unknown as ClipJob);
    const { c } = w.make();
    await c.mount();
    await c.resume(async () => "พักไว้");
    expect(w.fake.interactionPosts()).toHaveLength(0);
    const j = (await getJob(w.db, "job-9")) as ClipJob;
    expect([j.state, j.segments[0]!.status, j.segments[1]!.status]).toEqual(["generating", "completed", "pending"]);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "paused", reason: "พักไว้" });
    await c.resume();
    expect(w.fake.interactionPosts()).toHaveLength(1);
    expect(c.views.get("shopee:1")!.phase).toBe("done");
  });

  it("switching off during a 429 wait stops the retry; the segment stays to be sent", async () => {
    const w = await world(1, planJson(2), { postStatus: () => 429 });
    await putJob(w.db, { id: "job-9", productId: "shopee:1", itemId: "1", status: "generating", state: "generating", createdAt: NOW.toISOString(), seconds: 20, requestedSeconds: 20, costUsd: 0, costEstimated: true, plan: planJson(2), segments: [{ status: "completed", interactionId: "int-1", costUsd: 1 }, { status: "pending" }] } as unknown as ClipJob);
    const { c } = w.make();
    await c.mount();
    let asked = 0;
    await c.resume(async () => (++asked === 1 ? null : "ปิดแล้ว"));
    expect(w.fake.interactionPosts()).toHaveLength(1);
    const j = (await getJob(w.db, "job-9")) as ClipJob;
    expect([j.state, j.segments[1]!.status]).toEqual(["generating", "pending"]);
  });
});
