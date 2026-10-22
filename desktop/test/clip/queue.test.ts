import { describe, expect, it } from "vitest";
import { MAX_QUEUE_ITEMS, QUEUE_FIELD, cleanItems, createQueue, type QueueArea } from "../../src/core/clip/queue";
import { DEFAULT_CLIP_DEFAULTS } from "../../src/core/style/catalog";

const memArea = (init: Record<string, unknown> = {}) => {
  const m: Record<string, unknown> = { ...init };
  const area: QueueArea = {
    get: (async (k: string) => (k in m ? { [k]: m[k] } : {})) as QueueArea["get"],
    set: async (o: Record<string, unknown>) => void Object.assign(m, o),
    remove: (async (k: string) => void delete m[k]) as QueueArea["remove"],
  };
  return { area, m };
};
const D = { ...DEFAULT_CLIP_DEFAULTS, character: { type: "animal_3d", kind: "cat" } as const };

describe("queue", () => {
  it("hands items out in the order given, one at a time, with the round's defaults", async () => {
    const { area } = memArea();
    const q = createQueue(area);
    await q.start([{ productId: "a" }, { productId: "b", override: { tone: "soft" } }, { productId: "c" }], D);
    expect(q.pending().map((i) => i.productId)).toEqual(["a", "b", "c"]);
    expect((await q.next())?.item.productId).toBe("a");
    const b = await q.next();
    expect(b?.item).toEqual({ productId: "b", override: { tone: "soft" } });
    expect(b?.defaults.character).toEqual({ type: "animal_3d", kind: "cat" });
    expect((await q.next())?.item.productId).toBe("c");
    expect(await q.next()).toBeNull();
  });

  it("a legacy stored item with a per-product `seconds` loses it: ignored, not a failure", async () => {
    const raw = { items: [{ productId: "a", seconds: 20 }, { productId: "b", override: { tone: "soft" }, seconds: 30 }], defaults: D };
    const { area } = memArea({ [QUEUE_FIELD]: raw });
    const q = createQueue(area);
    await q.load();
    expect(q.pending()).toEqual([{ productId: "a" }, { productId: "b", override: { tone: "soft" } }]);
    expect((await q.next())?.item).toEqual({ productId: "a" });
    expect(cleanItems([{ productId: "c", seconds: 10 }])).toEqual([{ productId: "c" }]);
  });

  it("an item is gone from storage before it is handed out (a crash can never start it twice)", async () => {
    const { area, m } = memArea();
    const q = createQueue(area);
    await q.start([{ productId: "a" }, { productId: "b" }], D);
    await q.next();
    expect((m[QUEUE_FIELD] as { items: unknown[] }).items).toHaveLength(1);
    await q.next();
    expect(QUEUE_FIELD in m).toBe(false);
  });

  it("stop hands nothing more out and keeps the rest; resume hands out again", async () => {
    const { area, m } = memArea();
    const q = createQueue(area);
    await q.start([{ productId: "a" }, { productId: "b" }], D);
    q.stop();
    expect(await q.next()).toBeNull();
    expect(q.pending()).toHaveLength(2);
    expect((m[QUEUE_FIELD] as { items: unknown[] }).items).toHaveLength(2);
    q.resume();
    expect((await q.next())?.item.productId).toBe("a");
  });

  it("restores from storage (a new queue object) and clear empties both memory and storage", async () => {
    const { area, m } = memArea();
    await createQueue(area).start([{ productId: "a" }, { productId: "b" }], D);
    const q2 = createQueue(area);
    expect(q2.pending()).toEqual([]);
    await q2.load();
    expect(q2.pending().map((i) => i.productId)).toEqual(["a", "b"]);
    expect((await q2.next())?.defaults.character).toEqual({ type: "animal_3d", kind: "cat" });
    await q2.clear();
    expect(q2.pending()).toEqual([]);
    expect(QUEUE_FIELD in m).toBe(false);
    expect(await q2.next()).toBeNull();
  });

  it("stored garbage is cleaned: bad items and choices dropped, a product listed once, bad defaults fall back", async () => {
    const raw = {
      items: [{ productId: "a", override: { scene: "nope", tone: "random" }, seconds: 7 }, { productId: "a" }, { productId: "" }, 5, { productId: "b", seconds: 30 }],
      defaults: { scene: 42, character: { type: "animal_3d", kind: "dragon" } },
    };
    const { area } = memArea({ [QUEUE_FIELD]: raw });
    const q = createQueue(area);
    await q.load();
    expect(q.pending()).toEqual([{ productId: "a", override: { tone: "random" } }, { productId: "b" }]);
    expect((await q.next())?.defaults).toMatchObject({ scene: DEFAULT_CLIP_DEFAULTS.scene, character: { type: "animal_3d", kind: "bear" } });
    expect(cleanItems("x")).toEqual([]);
  });

  it("start never overwrites a stored queue; next reads storage again, so a stale copy cannot run an item twice", async () => {
    const { area, m } = memArea();
    const a = createQueue(area);
    const b = createQueue(area);
    expect(await a.start([{ productId: "a" }, { productId: "b" }], D)).toBe(true);
    await b.load();
    expect(b.pending()).toHaveLength(2);
    expect(await b.start([{ productId: "x" }], D)).toBe(false);
    expect((m[QUEUE_FIELD] as { items: { productId: string }[] }).items.map((i) => i.productId)).toEqual(["a", "b"]);
    expect((await a.next())?.item.productId).toBe("a");
    // b still shows two, but hands out what storage holds
    expect(b.pending()).toHaveLength(2);
    expect((await b.next())?.item.productId).toBe("b");
    expect(await a.next()).toBeNull();
  });

  it("caps the queue at 200 items, drops unknown products on restore, and puts an item back at the front", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ productId: `p${i}` }));
    expect(cleanItems(many)).toHaveLength(MAX_QUEUE_ITEMS);
    expect(MAX_QUEUE_ITEMS).toBe(200);
    const { area } = memArea();
    const q = createQueue(area);
    await q.start([{ productId: "a" }, { productId: "gone" }, { productId: "b" }], D);
    await q.load(new Set(["a", "b"]));
    expect(q.pending().map((i) => i.productId)).toEqual(["a", "b"]);
    expect(q.roundDefaults()?.seconds).toBe(10);
    const n = await q.next(new Set(["a", "b"]));
    await q.putBack(n!.item, n!.defaults);
    expect(q.pending().map((i) => i.productId)).toEqual(["a", "b"]);
  });

  it("an empty start stores nothing", async () => {
    const { area, m } = memArea();
    await createQueue(area).start([], D);
    expect(QUEUE_FIELD in m).toBe(false);
  });
});
