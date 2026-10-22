import { describe, expect, it } from "vitest";
import type { ClipJob } from "../../src/core/clip/job";
import { resumeJobs, runClip } from "../../src/core/clip/run";
import { getJob, putJob } from "../memdb";
import { DEFAULT_CLIP_DEFAULTS, LEGACY_STYLE, type ResolvedStyle } from "../../src/core/style/catalog";
import { characterText, handsText, resolveStyle, sceneCharacterText } from "../../src/core/style/resolve";
import { segmentFloor } from "../../src/core/plan/prompt";
import { FILL, FILL2, FILL3, planJson, product, setup } from "./fake";

const style = (over: Partial<ResolvedStyle> = {}): ResolvedStyle => ({ scene: "review_demo", tone: "fun", text: "promo", character: { type: "none" }, banned: [], pronunciations: [], ...over });
/** `head` is padded with FILL so the line is inside the narration window; pass pad=false to keep it as is. */
const plan = (head: string, overlay = { title: "ที่ครอบ", callouts: ["เบา", "ทน"] }, pad = true) => ({ ...planJson(1, pad ? head + FILL.slice(0, Math.max(0, 100 - [...head].length)) : head), overlay });
const systemOf = (c: { body: unknown }) => (c.body as { systemInstruction: { parts: { text: string }[] } }).systemInstruction.parts[0]!.text;
const userOf = (c: { body: unknown }) => (c.body as { contents: { parts: { text: string }[] }[] }).contents[0]!.parts[0]!.text;

describe("style reaches the planner and the job", () => {
  it("no style: legacy behavior (pov / friendly / no text), saved on the job", async () => {
    const { db, fake, deps } = await setup();
    const r = await runClip(product(), { seconds: 10, confirm: true }, deps);
    expect(r.state).toBe("done");
    expect(systemOf(fake.plannerPosts()[0]!)).toContain("Hands-only demo: no faces.");
    expect(((await getJob(db, "job-1")) as ClipJob).style).toEqual(LEGACY_STYLE);
  });

  it("S3: each clip's system prompt follows its own resolved style; a random draw is stored on the job", async () => {
    const d = { ...DEFAULT_CLIP_DEFAULTS, scene: "studio" as const, tone: "soft" as const };
    // clip 1: defaults; clip 2: override; clip 3: random scene drawn from the injected rng
    const styles = [resolveStyle(d, undefined, () => 0), resolveStyle(d, { scene: "lifestyle", tone: "hardsell" }, () => 0), resolveStyle({ ...d, scene: "random" }, undefined, () => 0.999)];
    const seen: string[] = [];
    for (const [i, s] of styles.entries()) {
      const { db, fake, deps } = await setup({}, { newId: () => `job-${i}` });
      await runClip(product({ itemId: String(i) }), { seconds: 10, confirm: true, style: s }, deps);
      seen.push(systemOf(fake.plannerPosts()[0]!));
      expect(((await getJob(db, `job-${i}`)) as ClipJob).style).toEqual(s);
    }
    expect(styles.map((s) => [s.scene, s.tone])).toEqual([["studio", "soft"], ["lifestyle", "hardsell"], ["lifestyle", "soft"]]);
    expect(seen[0]).toContain("clean studio product shot");
    expect(seen[0]).toContain("soft, gentle");
    expect(seen[1]).toContain("lifestyle scene inside a home");
    expect(seen[1]).toContain("hard-sell");
    expect(seen[2]).toContain("lifestyle scene inside a home");
    expect(seen[2]).toContain("soft, gentle");
  });

  it("S4: every clip of a round names the same character, whatever else differs", async () => {
    const character = { type: "animal_3d", kind: "rabbit" } as const;
    const d = { ...DEFAULT_CLIP_DEFAULTS, character };
    const withWho = (who: string) => ({ ...planJson(1), videoPrompt: undefined, segments: [{ videoPrompt: `${who}. Vertical 9:16 scene. voiceover in Thai "${FILL}"`, narration: FILL }], overlay: { title: "t", callouts: ["a", "b"] } });
    // POV names the hands-only variant, review / lifestyle the full description: each is the same in every clip of that scene
    for (const [i, o] of [{ scene: "pov" }, { scene: "review_demo", tone: "excited" }, { scene: "lifestyle", tone: "trustworthy" }, { scene: "pov", tone: "soft" }].entries()) {
      const s = resolveStyle(d, o as never, () => 0);
      const who = sceneCharacterText(s.scene, character);
      expect(who).toBe(s.scene === "pov" ? handsText(character) : characterText(character));
      const { fake, deps } = await setup({ plan: withWho(who) }, { newId: () => `j${i}` });
      expect((await runClip(product({ itemId: String(i) }), { seconds: 10, confirm: true, style: s }, deps)).state).toBe("done");
      expect(systemOf(fake.plannerPosts()[0]!)).toContain(`described exactly as: ${who}.`);
    }
    // the studio scene has no character
    const { fake, deps } = await setup();
    await runClip(product(), { seconds: 10, confirm: true, style: resolveStyle(d, { scene: "studio" }, () => 0) }, deps);
    expect(systemOf(fake.plannerPosts()[0]!)).not.toContain(characterText(character));
    expect(systemOf(fake.plannerPosts()[0]!)).not.toContain(handsText(character));
  });

  describe("the code injects the character text into every non-studio videoPrompt", () => {
    const character = { type: "thai_person", gender: "male", age: "30s" } as const;
    const count = (hay: string, needle: string) => hay.split(needle).length - 1;
    const prompts = async (db: Awaited<ReturnType<typeof setup>>["db"]) => ((await getJob(db, "job-1")) as ClipJob).plan!.segments.map((s) => s.videoPrompt);

    it("a model that omits the text: 1 planner call, the exact text once per prompt, video POSTs proceed", async () => {
      const { db, fake, deps } = await setup({ segments: 2, plan: planJson(2) });
      const r = await runClip(product(), { seconds: 20, confirm: true, style: style({ character }) }, deps);
      expect(r.state).toBe("done");
      expect(fake.plannerPosts()).toHaveLength(1);
      expect(fake.interactionPosts()).toHaveLength(2);
      const ps = await prompts(db);
      expect(ps).toHaveLength(2);
      for (const p of ps) {
        expect(count(p, characterText(character))).toBe(1);
        expect(p.startsWith(`Character: ${characterText(character)}. `)).toBe(true);
      }
      // what is sent carries the injected text too
      expect(count(JSON.stringify(fake.interactionPosts()[0]!.body), characterText(character))).toBe(1);
    });

    it("a model that paraphrases the text still succeeds with 1 planner call", async () => {
      const { db, fake, deps } = await setup({ plan: { ...planJson(1), segments: [{ videoPrompt: `A man about thirty in a blue shirt. voiceover in Thai "${FILL}"`, narration: FILL }] } });
      const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ character }) }, deps);
      expect(r.state).toBe("done");
      expect(fake.plannerPosts()).toHaveLength(1);
      expect(count((await prompts(db))[0]!, characterText(character))).toBe(1);
    });

    it("a prompt that already holds the text is not duplicated", async () => {
      const who = characterText(character);
      const p = { ...planJson(1), segments: [{ videoPrompt: `${who}. Vertical 9:16 scene. voiceover in Thai "${FILL}"`, narration: FILL }] };
      const { db, deps } = await setup({ plan: p });
      expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ character }) }, deps)).state).toBe("done");
      const [vp] = await prompts(db);
      expect(count(vp!, who)).toBe(1);
      expect(vp!.startsWith("Character:")).toBe(false);
    });

    it("studio gets nothing injected", async () => {
      const { db, deps } = await setup({ plan: planJson(1) });
      expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ scene: "studio", character }) }, deps)).state).toBe("done");
      expect(await prompts(db)).toEqual([planJson(1).segments[0]!.videoPrompt]);
    });

    it("POV injects the hands variant, not the full description", async () => {
      const { db, deps } = await setup({ plan: planJson(1) });
      expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ scene: "pov", character }) }, deps)).state).toBe("done");
      const [vp] = await prompts(db);
      expect(vp!.startsWith(`Character: ${handsText(character)}. `)).toBe(true);
      expect(count(vp!, handsText(character))).toBe(1);
      expect(vp!).not.toContain(characterText(character));
    });
  });

  it("resume uses the saved style and never resolves again", async () => {
    let down = true;
    const { db, fake, deps } = await setup({ getFails: () => down });
    // An rng that would give a different style on any second draw.
    let draws = 0;
    const rng = () => (draws++ === 0 ? 0 : 0.999);
    const s = resolveStyle({ ...DEFAULT_CLIP_DEFAULTS, scene: "random", tone: "random", text: "random" }, undefined, rng);
    expect(s).toMatchObject({ scene: "pov", tone: "soft", text: "neon" });
    const drawsAtStart = draws;
    expect((await runClip(product(), { seconds: 10, confirm: true, style: s }, { ...deps, pollTimeoutMs: 300 })).state).toBe("generating");
    const plannerAtStart = fake.plannerPosts().length;
    down = false;
    const [r] = await resumeJobs(deps);
    expect(r).toMatchObject({ state: "done" });
    // resume drew nothing, planned nothing and kept the stored style and plan
    expect(draws).toBe(drawsAtStart);
    expect(fake.plannerPosts()).toHaveLength(plannerAtStart);
    expect(((await getJob(db, "job-1")) as ClipJob).style).toEqual(s);
  });

  it("a job saved before styles (no style) still resumes", async () => {
    const { db, fake, deps } = await setup();
    const job: ClipJob = {
      id: "old", productId: "shopee:1", itemId: "1", status: "generating", createdAt: "x", seconds: 10, requestedSeconds: 10, state: "generating",
      segments: [{ interactionId: "int-1", status: "submitted" }], plan: planJson(1) as never, costUsd: 0, costEstimated: true,
    };
    await putJob(db, job);
    expect((await resumeJobs(deps))[0]).toMatchObject({ jobId: "old", state: "done" });
    expect(fake.plannerPosts()).toHaveLength(0);
  });

  it("the plan's overlay is kept on the job", async () => {
    const { db, deps } = await setup({ plan: plan("สวัสดีครับ", { title: "2 in 1", callouts: ["เบา", "ทน", "ถูก"] }) });
    await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(((await getJob(db, "job-1")) as ClipJob).plan?.overlay).toEqual({ title: "2 in 1", callouts: ["เบา", "ทน", "ถูก"] });
  });
});

describe("post-validation: one re-plan, then fail before any video POST", () => {
  it("S5: a banned word in narration -> 2 planner POSTs, failed, 0 video POSTs", async () => {
    const { db, fake, deps } = await setup({ plan: plan("ดีที่สุดในโลก") });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "มีคำต้องห้ามในบท" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("rejected");
    expect(userOf(fake.plannerPosts()[0]!)).not.toContain("rejected");
    expect(((await getJob(db, "job-1")) as ClipJob).state).toBe("failed");
  });

  it("S5: a banned word in the overlay (case-insensitive) also fails the same way", async () => {
    const { fake, deps } = await setup({ plan: plan("สวัสดีครับ", { title: "Best Ever", callouts: ["เบา", "ทน"] }) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["best"] }) }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "มีคำต้องห้ามในบท" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("an over-long callout is dropped: success, 1 planner POST, the video goes on", async () => {
    const { db, fake, deps } = await setup({ plan: plan("สวัสดีครับ", { title: "ที่ครอบ", callouts: ["เบา", "ก".repeat(17), "ทน"] }) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(fake.interactionPosts().length).toBeGreaterThan(0);
    expect(((await getJob(db, "job-1")) as ClipJob).plan?.overlay).toEqual({ title: "ที่ครอบ", callouts: ["เบา", "ทน"] });
  });

  it("an over-long title is cleared: success, 1 planner POST", async () => {
    const { db, fake, deps } = await setup({ plan: plan("สวัสดีครับ", { title: "ก".repeat(25), callouts: ["เบา", "ทน"] }) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(((await getJob(db, "job-1")) as ClipJob).plan?.overlay).toEqual({ title: "", callouts: ["เบา", "ทน"] });
  });

  it("a banned word in an over-long callout is dropped with it, but one in a kept callout still re-plans", async () => {
    const dropped = await setup({ plan: plan("สวัสดีครับ", { title: "ที่ครอบ", callouts: ["เบา", "ดีที่สุด" + "ก".repeat(20)] }) });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, dropped.deps)).state).toBe("done");
    expect(dropped.fake.plannerPosts()).toHaveLength(1);
    const kept = await setup({ plan: plan("สวัสดีครับ", { title: "ที่ครอบ", callouts: ["เบา", "ดีที่สุด"] }) });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, kept.deps)).state).toBe("failed");
    expect(kept.fake.plannerPosts()).toHaveLength(2);
  });

  it("a banned word that goes away on the re-plan carries on to the video", async () => {
    const { fake, deps } = await setup({ planAt: (n) => (n === 1 ? plan("ดีที่สุดในโลก") : plan("สวัสดีครับ")) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, deps);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(1);
  });

  it("S5b: Latin letters in narration -> re-plan, then it passes", async () => {
    const { fake, deps } = await setup({ planAt: (n) => (n === 1 ? plan("เครื่อง 2 in 1 ครับ") : plan("เครื่องทูอินวันครับ")) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("Latin letters");
    expect(fake.interactionPosts()).toHaveLength(1);
  });

  it("S5b: Latin letters on both tries -> failed, 0 video POSTs; the overlay may keep written text", async () => {
    const both = plan("เครื่อง USB ครับ", { title: "2 in 1", callouts: ["USB-C", "ทน"] });
    const { fake, deps } = await setup({ plan: both });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทยังมีคำภาษาอังกฤษ" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
    // Latin letters only in the overlay are fine
    const ok = await setup({ plan: plan("สวัสดีครับ", { title: "2 in 1", callouts: ["USB-C", "ทน"] }) });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style() }, ok.deps)).state).toBe("done");
  });

  it("S5b: a written form from the pronunciation table in narration -> failed, 0 video POSTs", async () => {
    const pronunciations = [{ written: "ไมโครไฟเบอร์", spoken: "ไมโครไฟเบอร์เนื้อนุ่ม" }];
    const { fake, deps } = await setup({ plan: plan("ผ้าไมโครไฟเบอร์ครับ") });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ pronunciations }) }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทไม่ใช้คำอ่านตามตาราง" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a spoken form that contains its written form passes (the written form is only looked for after the spoken forms are taken out)", async () => {
    const pronunciations = [{ written: "ไมโครไฟเบอร์", spoken: "ไมโครไฟเบอร์เนื้อนุ่ม" }];
    const ok = await setup({ plan: plan("ผ้าไมโครไฟเบอร์เนื้อนุ่มครับ") });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ pronunciations }) }, ok.deps)).state).toBe("done");
    expect(ok.fake.plannerPosts()).toHaveLength(1);
    // spoken form once and the bare written form once more: still caught
    const bad = await setup({ plan: plan("ผ้าไมโครไฟเบอร์เนื้อนุ่มกับไมโครไฟเบอร์ครับ") });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ pronunciations }) }, bad.deps)).reason).toBe("บทไม่ใช้คำอ่านตามตาราง");
  });

  it("a Latin written form: the feedback names the Latin letters and restates the table", async () => {
    const pronunciations = [{ written: "Xiaomi", spoken: "เสี่ยวหมี่" }];
    const { fake, deps } = await setup({ plan: plan("โทรศัพท์ Xiaomi ครับ") });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ pronunciations }) }, deps);
    expect(r.reason).toBe("บทยังมีคำภาษาอังกฤษ");
    const fb = userOf(fake.plannerPosts()[1]!);
    expect(fb).toContain("Latin letters");
    expect(fb).toContain("written form");
    expect(fb).toContain('"Xiaomi" -> "เสี่ยวหมี่"');
  });

  it("the feedback lists every failed check at once; the reason is the first", async () => {
    const { fake, deps } = await setup({ plan: plan("ดีที่สุด USB", undefined, false) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, deps);
    expect(r.reason).toBe("มีคำต้องห้ามในบท");
    const fb = userOf(fake.plannerPosts()[1]!);
    for (const part of ["banned words appeared", "Latin letters", "too short", "68-112"]) expect(fb).toContain(part);
  });

  it("an over-budget narration is a re-plan reason with the allowed range; fixed on the re-plan it carries on", async () => {
    const tooLong = plan("", undefined, false);
    tooLong.segments[0]!.narration = "ก".repeat(113);
    tooLong.segments[0]!.videoPrompt = `voiceover in Thai "${"ก".repeat(113)}"`;
    const bad = await setup({ plan: tooLong });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, bad.deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทยาวเกินไป" });
    expect(bad.fake.plannerPosts()).toHaveLength(2);
    expect(userOf(bad.fake.plannerPosts()[1]!)).toContain("too long");
    expect(userOf(bad.fake.plannerPosts()[1]!)).toContain("68-112");
    expect(bad.fake.interactionPosts()).toHaveLength(0);
    const fixed = await setup({ planAt: (n) => (n === 1 ? tooLong : plan("")) });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style() }, fixed.deps)).state).toBe("done");
  });

  it("the caption and hashtags are posted publicly, so they are checked against banned words too", async () => {
    const a = plan("");
    a.postCaption = "ของดีที่สุด";
    const b = plan("");
    b.hashtags = ["#ดีที่สุด"];
    for (const p of [a, b]) {
      const { fake, deps } = await setup({ plan: p });
      const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, deps);
      expect(r.reason).toBe("มีคำต้องห้ามในบท");
      expect(fake.plannerPosts()).toHaveLength(2);
      expect(fake.interactionPosts()).toHaveLength(0);
    }
  });

  it("text style none: the overlay is neither required nor checked for banned words", async () => {
    const withBanned = plan("", { title: "ดีที่สุด", callouts: ["a", "b"] });
    const a = await setup({ plan: withBanned });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ text: "none", banned: ["ดีที่สุด"] }) }, a.deps)).state).toBe("done");
    expect(systemOf(a.fake.plannerPosts()[0]!)).toContain("No on-screen text is shown");
    const noOverlay = await setup({ plan: { ...planJson(1), overlay: undefined } });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ text: "none" }) }, noOverlay.deps)).state).toBe("done");
    // with a text style the same plan is refused
    const shown = await setup({ plan: withBanned });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ text: "promo", banned: ["ดีที่สุด"] }) }, shown.deps)).reason).toBe("มีคำต้องห้ามในบท");
  });

  it("both planner calls are counted in the job's cost, on success and on failure", async () => {
    const one = 0.002625;
    const ok = await setup({ planAt: (n) => (n === 1 ? plan("ดีที่สุด") : plan("")) });
    const r1 = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, ok.deps);
    expect(r1.state).toBe("done");
    expect(((await getJob(ok.db, "job-1")) as ClipJob).plannerCostUsd).toBeCloseTo(2 * one, 6);
    const bad = await setup({ plan: plan("ดีที่สุด") });
    const r2 = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, bad.deps);
    expect(r2.state).toBe("failed");
    expect(r2.costUsd).toBeCloseTo(2 * one, 6);
    expect(((await getJob(bad.db, "job-1")) as ClipJob).costUsd).toBeCloseTo(2 * one, 6);
  });

  it("an unknown style id or an unresolved random is refused in Thai before any request", async () => {
    const { fake, deps } = await setup();
    for (const bad of [{ ...style(), scene: "random" }, { ...style(), tone: "angry" }, { ...style(), text: "random" }, { ...style(), character: { type: "robot" } }, { ...style(), banned: "x" }]) {
      await expect(runClip(product(), { seconds: 10, confirm: true, style: bad as never }, deps)).rejects.toMatchObject({ code: "bad_style", message: expect.stringContaining("สไตล์ใช้ไม่ได้") });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("the re-plan is separate from the transient retry: a 503 then a banned word then a 503 still re-plans once", async () => {
    const { fake, deps, sleeps } = await setup({ plan: plan("ดีที่สุดในโลก"), plannerStatus: (n) => (n === 1 || n === 3 ? 503 : undefined) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["ดีที่สุด"] }) }, deps);
    // calls: 1 = 503, 2 = banned (re-plan), 3 = 503 (transient retry), 4 = banned -> fail
    expect(fake.plannerPosts()).toHaveLength(4);
    expect(r).toMatchObject({ state: "failed", reason: "มีคำต้องห้ามในบท" });
    expect(sleeps).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a narration under the 60% floor -> 1 re-plan, then failed with 0 video POSTs", async () => {
    const { fake, deps } = await setup({ plan: plan("สั้นมาก", undefined, false) });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทสั้นเกินไป" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("too short");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a too-short line that is fixed on the re-plan carries on; a line exactly at the floor passes", async () => {
    const { fake, deps } = await setup({ planAt: (n) => (n === 1 ? plan("สั้นมาก", undefined, false) : plan("")) });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps)).state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    const floor = segmentFloor(0, { segments: 1, baseSeconds: 10, extendSeconds: 10, maxThaiCharsPerSecond: 14 });
    const edge = await setup({ plan: { ...planJson(1, "ก".repeat(floor)), overlay: { title: "t", callouts: ["a", "b"] } } });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style() }, edge.deps)).state).toBe("done");
    expect(edge.fake.plannerPosts()).toHaveLength(1);
    const below = await setup({ plan: { ...planJson(1, "ก".repeat(floor - 1)), overlay: { title: "t", callouts: ["a", "b"] } } });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style() }, below.deps)).reason).toBe("บทสั้นเกินไป");
  });

  it("a short later segment of a 20 s clip is caught too", async () => {
    const p = planJson(2);
    p.segments[1]!.narration = "สั้น";
    p.segments[1]!.videoPrompt = 'Continue the same scene. voiceover in Thai "สั้น"';
    const { fake, deps } = await setup({ plan: p });
    const r = await runClip(product(), { seconds: 20, confirm: true, style: style() }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทสั้นเกินไป" });
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  /** A 3-segment plan whose lines have the given lengths (code points), each a different slice so the repeat check stays quiet. */
  const planOfLengths = (lengths: number[]) => {
    const src = [FILL, FILL2, FILL3].map((t) => [...t]);
    const segments = lengths.map((n, k) => {
      const narration = src[k]!.slice(0, n).join("");
      return { videoPrompt: `${k ? "Continue the same scene. " : "Vertical 9:16 scene. "}voiceover in Thai "${narration}"`, narration };
    });
    return { ...planJson(3), segments };
  };

  it("a plausible 30 s plan (100 / 75 / 72 characters) passes: the old 60% floor (84) rejected it", async () => {
    const { fake, deps } = await setup({ segments: 3, plan: planOfLengths([100, 75, 72]) });
    const r = await runClip(product(), { seconds: 30, confirm: true, style: style() }, deps);
    expect(r.state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(1);
  });

  it("a 30 s plan with one segment under the floor: the feedback names the segment, its count, the minimum and the aim", async () => {
    const { fake, deps } = await setup({ segments: 3, plan: planOfLengths([100, 41, 90]) });
    const r = await runClip(product(), { seconds: 30, confirm: true, style: style() }, deps);
    expect(r).toMatchObject({ state: "failed", reason: "บทสั้นเกินไป" });
    expect(fake.plannerPosts()).toHaveLength(2);
    const fb = userOf(fake.plannerPosts()[1]!);
    expect(fb).toContain("segment 1: 41/70 characters, write at least 70 (aim for about 105)");
    expect(fb).not.toContain("segment 0: 100/");
    expect(fb).not.toContain("segment 2: 90/");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("an over-long line names its segment and maximum", async () => {
    const p = planOfLengths([100, 75, 72]);
    p.segments[2]!.narration = FILL3 + FILL3;
    p.segments[2]!.videoPrompt = `Continue. voiceover in Thai "${p.segments[2]!.narration}"`;
    const { fake, deps } = await setup({ segments: 3, plan: p });
    await runClip(product(), { seconds: 30, confirm: true, style: style() }, deps);
    expect(userOf(fake.plannerPosts()[1]!)).toContain(`segment 2: ${[...FILL3 + FILL3].length}/112 characters, write at most 112`);
  });

  it("the 122-character last line of the 2026-10-22 30 s clip is now too long (112 left after the 2 s end pause): re-planned, then it passes", async () => {
    const real = "แบตเตอรี่ขนาดใหญ่ถึงเก้าพันมิลลิแอมป์ใช้งานได้ยาวนาน แถมยังมีรับประกันศูนย์ไทยหนึ่งปีเต็ม สนใจกดสั่งซื้อในตะกร้าได้เลยนะคะ";
    expect([...real]).toHaveLength(122);
    const p = planOfLengths([100, 75, 72]);
    p.segments[2]!.narration = real;
    p.segments[2]!.videoPrompt = `Continue. voiceover in Thai "${real}"`;
    const { fake, deps } = await setup({ segments: 3, planAt: (n) => (n === 1 ? p : planOfLengths([100, 75, 72])) });
    expect((await runClip(product(), { seconds: 30, confirm: true, style: style() }, deps)).state).toBe("done");
    expect(fake.plannerPosts()).toHaveLength(2);
    expect(userOf(fake.plannerPosts()[1]!)).toContain("segment 2: 122/112 characters, write at most 112");
    const stuck = await setup({ segments: 3, plan: p });
    expect(await runClip(product(), { seconds: 30, confirm: true, style: style() }, stuck.deps)).toMatchObject({ state: "failed", reason: "บทยาวเกินไป" });
    expect(stuck.fake.interactionPosts()).toHaveLength(0);
  });

  it("banned entries are trimmed and blank ones ignored (a blank entry never matches everything)", async () => {
    const { deps, fake } = await setup({ plan: plan("ดีที่สุดในโลก") });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["", "   ", "  ดีที่สุด  "] }) }, deps);
    expect(r.reason).toBe("มีคำต้องห้ามในบท");
    const ok = await setup({ plan: plan("สวัสดี") });
    expect((await runClip(product(), { seconds: 10, confirm: true, style: style({ banned: ["", "   "] }) }, ok.deps)).state).toBe("done");
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("a missing overlay is a plain plan rejection with no re-plan", async () => {
    const { fake, deps } = await setup({ plan: { ...planJson(1), overlay: undefined } });
    const r = await runClip(product(), { seconds: 10, confirm: true, style: style() }, deps);
    expect(r.state).toBe("failed");
    expect(r.reason).toContain("overlay");
    expect(fake.plannerPosts()).toHaveLength(1);
    expect(fake.interactionPosts()).toHaveLength(0);
  });

  it("confirm:true stays the only gate: with any style, 0 requests without it", async () => {
    const { fake, deps } = await setup();
    await expect(runClip(product(), { seconds: 10, confirm: false, style: style() }, deps)).rejects.toMatchObject({ code: "not_confirmed" });
    expect(fake.calls).toHaveLength(0);
  });
});
