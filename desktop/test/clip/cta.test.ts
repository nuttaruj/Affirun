import { describe, expect, it } from "vitest";
import { NO_CLOSING_NOTE } from "../../src/core/clip/adapters";
import { runClip } from "../../src/core/clip/run";
import { FILL, FILL2, FILL3, planJson, product, setup } from "./fake";

const userOf = (c: { body: unknown }) => (c.body as { contents: { parts: { text: string }[] }[] }).contents[0]!.parts[0]!.text;
const systemOf = (c: { body: unknown }) => (c.body as { systemInstruction: { parts: { text: string }[] } }).systemInstruction.parts[0]!.text;
const textOf = (c: { body: unknown }) => JSON.stringify((c.body as { input: unknown }).input);

/** A 3-segment plan whose narrations are the given lines (each quoted in its own videoPrompt). */
const plan3 = (lines: [string, string, string]) => {
  const p = planJson(3);
  p.segments = lines.map((narration, k) => ({ narration, videoPrompt: `${k ? "Continue the same scene. " : "Vertical 9:16 scene. "}voiceover in Thai "${narration}"` }));
  return p;
};
const run3 = (o: Parameters<typeof setup>[0], title?: string) =>
  setup({ segments: 3, ...o }).then(async (s) => ({ ...s, r: await runClip(product(title ? { title } : {}), { seconds: 30, confirm: true }, s.deps) }));

const WRAP = "น่าใช้มากเลย";
const CTA = "สั่งซื้อได้ที่ลิงค์ด้านล่างนี้เลย";

describe("a wrap-up or call to action belongs to the last segment only", () => {
  it("the same short phrase in segments 0 and 2 is rejected, then re-planned", async () => {
    const bad = plan3([`${FILL} ${WRAP}`, FILL2, `${FILL3.slice(0, 90)} ${WRAP}`]);
    const { r, fake } = await run3({ planAt: (n) => (n === 1 ? bad : planJson(3)) });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    const fb = userOf(fake.plannerPosts()[1]!);
    expect(fb).toContain("segments 0 and 2 have the same sentence");
  });

  it("the same phrase again on the re-plan fails the clip before any video POST", async () => {
    const bad = plan3([`${FILL} ${WRAP}`, FILL2, `${FILL3.slice(0, 90)} ${WRAP}`]);
    const { r, fake } = await run3({ plan: bad });
    expect(r).toMatchObject({ state: "failed", reason: "บทซ้ำกันระหว่างช่วง" });
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a call to action in segment 0 is rejected and named in the re-plan feedback", async () => {
    const bad = plan3([`${FILL} ${CTA}`, FILL2, FILL3]);
    const { r, fake } = await run3({ plan: bad });
    expect(r).toMatchObject({ state: "failed", reason: "ช่วงที่ไม่ใช่ช่วงสุดท้ายมีคำเรียกให้สั่งซื้อ" });
    expect(userOf(fake.plannerPosts()[1]!)).toContain("segment 0 is not the last");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a call to action only in the last segment passes", async () => {
    const { r, fake } = await run3({ plan: plan3([FILL, FILL2, `${FILL3.slice(0, 70)} ${CTA}`]) });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("the product title said in two segments still passes", async () => {
    const title = "กระบอกสแตนเลสสุญญากาศรุ่นพิเศษ";
    const { r, fake } = await run3({ plan: plan3([`${title} ${FILL}`, `${FILL2} ${title}`, `${title} ${FILL3.slice(0, 70)}`]) }, title);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("a 1-segment clip may hold a call to action and a wrap-up", async () => {
    const line = `${FILL.slice(0, 55)} ${WRAP} ${CTA}`;
    const { deps, fake } = await setup({ plan: { ...planJson(1), segments: [{ narration: line, videoPrompt: `Vertical 9:16 scene. voiceover in Thai "${line}"` }] } });
    expect((await runClip(product(), { seconds: 10, confirm: true }, deps)).state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(textOf(fake.interactionPosts()[0]!)).not.toContain(NO_CLOSING_NOTE);
    expect(systemOf(fake.plannerPosts()[0]!)).not.toContain("only the LAST segment");
  });

  it("the product title 'ตะกร้าผ้า' in segment 0 is not a call to action", async () => {
    const { r } = await run3({ plan: plan3([`${FILL.slice(0, 80)} ตะกร้าผ้า`, FILL2, FILL3]) }, "ตะกร้าผ้า");
    expect(r.state).toBe("done");
  });

  it("'ด้านล่างของขวด' in segment 0 is a description, not a call to action", async () => {
    const { r } = await run3({ plan: plan3([`${FILL.slice(0, 80)} ด้านล่างของขวด`, FILL2, FILL3]) });
    expect(r.state).toBe("done");
  });

  it("'ลิงค์' in segment 0 is rejected", async () => {
    const { r } = await run3({ plan: plan3([`${FILL.slice(0, 80)} ลิงค์`, FILL2, FILL3]) });
    expect(r).toMatchObject({ state: "failed", reason: "ช่วงที่ไม่ใช่ช่วงสุดท้ายมีคำเรียกให้สั่งซื้อ" });
  });
});

describe("the safety net note", () => {
  it("is on every non-final segment's POST body and not on the last", async () => {
    const { r, fake } = await run3({ plan: planJson(3) });
    expect(r.state).toBe("done");
    const [a, b, c] = fake.interactionPosts();
    expect(textOf(a!)).toContain(NO_CLOSING_NOTE);
    expect(textOf(b!)).toContain(NO_CLOSING_NOTE);
    expect(textOf(c!)).not.toContain(NO_CLOSING_NOTE);
    expect(NO_CLOSING_NOTE).not.toContain(FILL.slice(0, 10));
  });

  it("the planner prompt carries the rule for 3 segments", async () => {
    const { fake } = await run3({ plan: planJson(3) });
    expect(systemOf(fake.plannerPosts()[0]!)).toContain("only the LAST segment may hold a wrap-up");
  });
});
