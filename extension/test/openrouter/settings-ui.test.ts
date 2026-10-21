import { describe, expect, it, vi } from "vitest";
import { createClipController, type ClipEnv } from "../../entrypoints/sidepanel/clips";
import { getOpenRouterKey, getOpenRouterModel, getProvider, setOpenRouterKey, setOpenRouterModel, setProvider } from "../../lib/settings";
import { product } from "../clip/fake";
import { OR_KEY, setupOr } from "./fake";

const memArea = () => {
  const data: Record<string, unknown> = {};
  return {
    data,
    area: { get: async (k: string) => ({ [k]: data[k] }), set: async (o: Record<string, unknown>) => void Object.assign(data, o) } as unknown as Parameters<typeof getProvider>[0],
  };
};

describe("settings", () => {
  it("stores provider, OpenRouter key and model; provider defaults to gemini", async () => {
    const { data, area } = memArea();
    expect(await getProvider(area)).toBe("gemini");
    expect(await getOpenRouterKey(area)).toBe("");
    await setProvider("openrouter", area);
    await setOpenRouterKey(` ${OR_KEY} `, area);
    await setOpenRouterModel("good/audio", area);
    expect(data).toEqual({ provider: "openrouter", openrouterKey: OR_KEY, openrouterModel: "good/audio" });
    expect(await getProvider(area)).toBe("openrouter");
    expect(await getOpenRouterModel(area)).toBe("good/audio");
  });
});

describe("controller with the OpenRouter provider", () => {
  const mk = async (provider: "gemini" | "openrouter", key = OR_KEY) => {
    const s = await setupOr();
    const env: ClipEnv = {
      db: s.db,
      getKey: async () => "AIza-unused",
      getOpenRouter: async () => ({ provider, key, model: "good/audio" }),
      fetchImpl: s.fake.fetchImpl,
      engine: { sleep: async () => undefined, intervalMs: 1, newId: () => "job-1" },
      download: vi.fn(async () => 1),
      createObjectURL: () => "blob:test/1",
      revokeObjectURL: () => undefined,
      onChange: () => undefined,
    };
    return { ...s, c: createClipController(env) };
  };

  it("confirm() runs one OpenRouter clip of the chosen supported length", async () => {
    const { c, fake } = await mk("openrouter");
    await c.confirm(product(), 8);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "done", seconds: 8 });
    expect(fake.videoPosts()).toHaveLength(1);
  });

  it("an unsupported length shows a Thai refusal and posts nothing", async () => {
    const { c, fake } = await mk("openrouter");
    await c.confirm(product(), 7);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed", message: "โมเดลนี้ไม่รองรับความยาวที่เลือก" });
    expect(fake.posts()).toHaveLength(0);
  });

  it("a missing OpenRouter key says so and sends nothing", async () => {
    const { c, fake } = await mk("openrouter", "");
    await c.confirm(product(), 8);
    expect(c.views.get("shopee:1")).toMatchObject({ phase: "failed", message: "ยังไม่ได้ตั้ง OpenRouter API key" });
    expect(fake.calls).toHaveLength(0);
  });
});
