import { describe, expect, it } from "vitest";
import { runClip } from "../../src/core/clip/run";
import { REPEAT_RUN, longestShared, ownTerms } from "../../src/core/plan/planner";
import { graphemeLen } from "../../src/core/plan/schema";
import { FILL, FILL2, FILL3, planJson, product, setup } from "./fake";

const userOf = (c: { body: unknown }) => (c.body as { contents: { parts: { text: string }[] }[] }).contents[0]!.parts[0]!.text;
const systemOf = (c: { body: unknown }) => (c.body as { systemInstruction: { parts: { text: string }[] } }).systemInstruction.parts[0]!.text;
const run = (o: Parameters<typeof setup>[0], title?: string) =>
  setup({ segments: 2, ...o }).then(async (s) => ({ ...s, r: await runClip(product(title ? { title } : {}), { seconds: 20, confirm: true }, s.deps) }));

/** A plan whose segment 0 and 1 end/start differently around `shared`, so the common run is exactly `shared`. */
const sharing = (a: string, b = a) => {
  const p = planJson(2);
  const pad = Math.max(0, 100 - [...a].length - 2);
  const l0 = `${FILL.slice(0, pad)}๑${a}๒`;
  const l1 = `${FILL2.slice(0, pad)}๓${b}๔`;
  p.segments[0] = { narration: l0, videoPrompt: `Vertical 9:16 scene. voiceover in Thai "${l0}"` };
  p.segments[1] = { narration: l1, videoPrompt: `Continue the same scene. voiceover in Thai "${l1}"` };
  return p;
};
/** n distinct single-cluster Thai consonants. */
const consonants = (n: number) => [..."กขคงจฉชซญดตถทธนบปผพภมยรลวศษสหอฮ"].slice(0, n).join("");

describe("longestShared (visible characters)", () => {
  it("fixtures: the default lines share no sentence", () => {
    const l = [FILL, FILL2, FILL3];
    for (const a of l) for (const b of l) if (a !== b) expect(longestShared(a, b)).toBeLessThan(REPEAT_RUN);
  });

  it("counts graphemes: a combining mark does not add to the length", () => {
    const s = "กระบอกน้ำเก็บความเย็น";
    expect([...s].length).toBe(21);
    expect(graphemeLen(s)).toBe(17);
    expect(longestShared(`๑${s}๒`, `๓${s}๔`)).toBe(17);
  });

  it("is NFC-normalised, sara am included: a decomposed sara am matches the composed one", () => {
    const composed = "ล้างทำความสะอาดง่ายเหมาะกับทุกวันน้ำ";
    const decomposed = composed.replaceAll("ำ", "ํา");
    expect(decomposed).not.toBe(composed);
    expect(longestShared(composed, decomposed)).toBe(graphemeLen(composed));
  });

  it("the boundary: a shared run one under the threshold is allowed, at the threshold it is not", () => {
    expect(REPEAT_RUN).toBe(10);
    expect(longestShared(`๑${consonants(REPEAT_RUN - 1)}๒`, `๓${consonants(REPEAT_RUN - 1)}๔`)).toBe(REPEAT_RUN - 1);
    expect(longestShared(`๑${consonants(REPEAT_RUN)}๒`, `๓${consonants(REPEAT_RUN)}๔`)).toBe(REPEAT_RUN);
  });

  it("the product title and brand (whole and by word) are ignored; they cannot glue the texts into a match", () => {
    const terms = ownTerms({ title: "กระบอกสแตนเลสสุญญากาศ รุ่นพิเศษ", price: 1, details: "", brandSpelling: "อะฟีรัน" });
    expect(terms).toContain("กระบอกสแตนเลสสุญญากาศ รุ่นพิเศษ");
    expect(terms).toContain("รุ่นพิเศษ");
    const a = "กระบอกสแตนเลสสุญญากาศ รุ่นพิเศษ ราคาถูกมาก";
    expect(longestShared(a, `เปิดตัว ${a}`)).toBeGreaterThanOrEqual(REPEAT_RUN);
    expect(longestShared(a, `เปิดตัว ${a}`, terms)).toBeLessThan(REPEAT_RUN);
    // a term adds nothing to a run's length: the same two sentences around it count for themselves only
    expect(longestShared("ขอบคุณที่ชม อะฟีรัน ขอบคุณที่ชม", "ขอบคุณที่ชมอะฟีรันขอบคุณที่ชม", ["อะฟีรัน"])).toBe(graphemeLen("ขอบคุณที่ชม") * 2);
    // different terms never match each other
    expect(longestShared("ก ข ค ง อะฟีรัน จ ฉ ช ซ", "ก ข ค ง อื่นๆนะ จ ฉ ช ซ", ["อะฟีรัน", "อื่นๆนะ"])).toBe(4);
  });

  it("a real repeated sentence that contains title words is still caught (terms bridge a run, they do not break it)", () => {
    const title = "กระบอกน้ำสแตนเลส เก็บความเย็น ส่งฟรี ของแท้";
    const terms = ownTerms({ title, price: 1, details: "" });
    const line = "ใบนี้ทนมากใช้ได้ทุกวัน ส่งฟรี ทั่วไทย ของแท้ ร้อยเปอร์เซ็นต์ เก็บความเย็น ได้ยาวนานทั้งวันเลยนะ";
    expect(longestShared(line, `เปิดคลิป ${line} ปิดท้าย`)).toBeGreaterThanOrEqual(REPEAT_RUN);
    expect(longestShared(line, `เปิดคลิป ${line} ปิดท้าย`, terms)).toBeGreaterThanOrEqual(REPEAT_RUN);
    // the title alone, or the title with a short call to action, stays under the threshold
    expect(longestShared(`๑${title}๒`, `๓${title}๔`, terms)).toBeLessThan(REPEAT_RUN);
    expect(longestShared(`๑${title} กดตะกร้าสีส้มด้านล่างเลย๒`, `๓${title} กดตะกร้าสีส้มด้านล่างเลย๔`, terms)).toBe(19);
  });
});

describe("a 20 s clip never speaks one sentence twice", () => {
  it("H4: the same line in both segments -> 1 re-plan, then failed with 0 video POSTs", async () => {
    const same = planJson(2);
    same.segments[1] = { ...same.segments[0]! };
    const { r, fake } = await run({ plan: same });
    expect(r).toMatchObject({ state: "failed", reason: "บทซ้ำกันระหว่างช่วง" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("segments 0 and 1 have the same sentence");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a real repeated sentence of 25+ visible characters is rejected, even with spacing and punctuation changed", async () => {
    const sentence = consonants(25);
    const spaced = sentence.replace(/(.{5})/g, "$1 ").trim() + "!";
    expect(graphemeLen(sentence)).toBeGreaterThanOrEqual(25);
    const { r } = await run({ plan: sharing(sentence, spaced) });
    expect(r.reason).toBe("บทซ้ำกันระหว่างช่วง");
  });

  it("H1: segment 1's prompt quoting segment 0's line (even to forbid it) is rejected before any video POST", async () => {
    const p = planJson(2);
    p.segments[1]!.videoPrompt = `Continue the same scene. Do not say "${FILL}" again. voiceover in Thai "${p.segments[1]!.narration}"`;
    const { r, fake } = await run({ plan: p });
    expect(r).toMatchObject({ state: "failed", reason: "บทซ้ำกันระหว่างช่วง" });
    expect(userOf(fake.plannerPosts()[1]!)).toContain("videoPrompt of segment 1 contains the line of segment 0");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  // Changed from a shared CTA "กดตะกร้าสีส้มด้านล่างเลย" (19): the threshold is now 10 and a CTA in a non-final segment is rejected (cta.test.ts).
  it("a shared run one under the threshold passes, at the threshold it is rejected", async () => {
    expect(graphemeLen(consonants(REPEAT_RUN - 1))).toBe(REPEAT_RUN - 1);
    const ok = await run({ plan: sharing(consonants(REPEAT_RUN - 1)) });
    expect(ok.r.state).toBe("done");
    expect(ok.fake.plannerPosts()).toHaveLength(1);
    expect((await run({ plan: sharing(consonants(REPEAT_RUN)) })).r.reason).toBe("บทซ้ำกันระหว่างช่วง");
  });

  it("common words of 7-9 characters said in both segments pass", async () => {
    for (const w of ["ประสิทธิภาพ", "ใช้งานง่าย", "คุ้มค่ามาก"]) expect((await run({ plan: sharing(w) })).r.state).toBe("done");
  });

  it("the owner's wrap-up, unspaced, at the end of one line and inside another, is rejected", async () => {
    const { r, fake } = await run({ plan: sharing("น่าใช้มากเลย", "ใช้แล้วน่าใช้มากเลย") });
    expect(r.reason).toBe("บทซ้ำกันระหว่างช่วง");
    expect(userOf(fake.plannerPosts()[1]!)).toContain("segments 0 and 1");
  });

  it("the product title said in both segments passes; the same line with another title is rejected", async () => {
    const title = "กระบอกสแตนเลสสุญญากาศรุ่นพิเศษ";
    expect(graphemeLen(title)).toBeGreaterThanOrEqual(REPEAT_RUN);
    const plan = sharing(title);
    const ok = await run({ plan }, title);
    expect(ok.r.state).toBe("done");
    expect(ok.fake.plannerPosts()).toHaveLength(1);
    const bad = await run({ plan });
    expect(bad.r.reason).toBe("บทซ้ำกันระหว่างช่วง");
  });

  it("a repeated sentence with the product title's words in the middle is rejected end to end", async () => {
    const title = "กระบอกน้ำสแตนเลส เก็บความเย็น ส่งฟรี ของแท้";
    const line = "ใบนี้ทนมากใช้ได้ทุกวัน ส่งฟรี ทั่วไทย ของแท้ ร้อยเปอร์เซ็นต์ เก็บความเย็น ได้ยาวนานทั้งวันเลยนะ";
    const { r } = await run({ plan: sharing(line) }, title);
    expect(r.reason).toBe("บทซ้ำกันระหว่างช่วง");
  });

  // Changed: the short tail was a CTA, now rejected in a non-final segment; a non-CTA tail under the threshold keeps the intent (title + short run).
  it("the title plus a short shared run in both segments passes end to end", async () => {
    const title = "กระบอกน้ำสแตนเลส เก็บความเย็น ส่งฟรี ของแท้";
    const { r } = await run({ plan: sharing(`${title} ${consonants(REPEAT_RUN - 1)}`) }, title);
    expect(r.state).toBe("done");
  });

  it("a 1-segment clip is never checked for repeats", async () => {
    const { fake, deps } = await setup({ plan: planJson(1) });
    expect((await runClip(product(), { seconds: 10, confirm: true }, deps)).state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("a first plan that repeats and a re-plan that does not: the clip is made, with both planner calls counted", async () => {
    const same = planJson(2);
    same.segments[1] = { ...same.segments[0]! };
    const { r, fake } = await run({ planAt: (n) => (n === 1 ? same : planJson(2)) });
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("same sentence");
    expect(fake.interactionPosts()).toHaveLength(2);
  });

  it("the planner is told never to quote or copy an earlier line; the extend carries only segment 1's line", async () => {
    const { r, fake } = await run({});
    expect(r.state).toBe("done");
    expect(systemOf(fake.plannerPosts()[0]!)).toContain("Never quote or copy an earlier segment's line");
    const [first, ext] = fake.interactionPosts();
    const sent = (c: { body: unknown }) => JSON.stringify((c.body as { input: unknown }).input);
    expect(sent(first!)).toContain(FILL);
    expect(sent(first!)).not.toContain(FILL2);
    expect(ext!.body).toMatchObject({ previous_interaction_id: "int-1" });
    expect(sent(ext!)).toContain(FILL2);
    expect(sent(ext!)).not.toContain(FILL);
  });
});
