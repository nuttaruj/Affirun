import { memoryIO } from "./helpers";
import { SettingsStore } from "../src/main/settings";
import { describe, expect, it } from "vitest";
import { END_PAUSE_SECONDS, NARRATION_FLOOR_RATIO, NARRATION_FLOOR_RATIO_LONG, segmentBudget, segmentFloor, segmentTarget, segmentedSystemPrompt, userText } from "../src/core/plan/prompt";
import { OVERLAY_CALLOUT_MAX, OVERLAY_TITLE_MAX, graphemeLen, parseSegmentedPlan, segmentedPlanJsonSchema } from "../src/core/plan/schema";
import { ANIMAL_KINDS, CLIP_SECONDS, DEFAULT_CLIP_DEFAULTS, GENDERS, AGES, SCENES, TEXT_STYLES, TONES, type Character, type ClipDefaults, type ResolvedStyle } from "../src/core/style/catalog";
import { characterText, handsText, resolveStyle, styleProblem } from "../src/core/style/resolve";
import { cleanClipDefaults } from "../src/core/settings";

const defaults = (over: Partial<ClipDefaults> = {}): ClipDefaults => ({ ...DEFAULT_CLIP_DEFAULTS, ...over });
/** An rng that returns the given values in turn. */
const seq = (...v: number[]) => {
  let i = 0;
  return () => v[i++ % v.length]!;
};
const never = () => {
  throw new Error("rng must not be drawn");
};

describe("resolveStyle", () => {
  it("the override wins over the defaults; unset categories use the defaults", () => {
    const s = resolveStyle(defaults({ scene: "studio", tone: "soft", text: "neon" }), { tone: "hardsell" }, never);
    expect(s).toMatchObject({ scene: "studio", tone: "hardsell", text: "neon" });
  });

  it("random draws from the injected rng (scene, tone, text order) and the result has no random", () => {
    const d = defaults({ scene: "random", tone: "random", text: "random" });
    const real = TEXT_STYLES.filter((t) => t.id !== "none");
    expect(real).toHaveLength(6);
    // 0 -> first, 0.999 -> last of each list
    expect(resolveStyle(d, undefined, seq(0, 0.999, 0.5))).toMatchObject({ scene: SCENES[0]!.id, tone: TONES.at(-1)!.id, text: real[3]!.id });
    const s = resolveStyle(d, undefined, seq(0.999, 0.999, 0.999));
    expect(JSON.stringify(s)).not.toContain("random");
    // random text never draws "none", whatever the rng gives
    for (let i = 0; i < 100; i++) expect(resolveStyle(defaults({ text: "random" }), undefined, seq(i / 100)).text).not.toBe("none");
    expect(resolveStyle(defaults({ text: "random" }), undefined, seq(0.999)).text).toBe("neon");
    // an explicit "none" is still honored
    expect(resolveStyle(defaults({ text: "random" }), { text: "none" }, never).text).toBe("none");
    // an override can switch random on for one clip, or off
    expect(resolveStyle(defaults(), { scene: "random" }, seq(0.3)).scene).toBe(SCENES[Math.floor(0.3 * SCENES.length)]!.id);
    expect(resolveStyle(d, { scene: "lifestyle", tone: "fun", text: "none" }, never)).toMatchObject({ scene: "lifestyle", tone: "fun", text: "none" });
  });

  it("the character always comes from the defaults, and the result does not alias them", () => {
    const character: Character = { type: "animal_3d", kind: "cat" };
    const d = defaults({ character, banned: ["x"], pronunciations: [{ written: "a", spoken: "b" }] });
    const s = resolveStyle(d, { scene: "studio" }, never);
    expect(s.character).toEqual(character);
    s.banned.push("y");
    s.pronunciations[0]!.spoken = "changed";
    expect(d.banned).toEqual(["x"]);
    expect(d.pronunciations[0]!.spoken).toBe("b");
  });
});

describe("characterText", () => {
  it("is empty for none and the same words for the same choice, different for different choices", () => {
    expect(characterText({ type: "none" })).toBe("");
    const all: Character[] = [
      ...GENDERS.flatMap((gender) => AGES.map((age) => ({ type: "thai_person", gender, age }) as Character)),
      ...ANIMAL_KINDS.map((kind) => ({ type: "animal_3d", kind }) as Character),
    ];
    const texts = all.map(characterText);
    expect(all.map((c) => characterText({ ...c }))).toEqual(texts);
    expect(new Set(texts).size).toBe(all.length);
    expect(texts.every((t) => t.length > 0)).toBe(true);
  });
});

const params = { segments: 2, baseSeconds: 10, extendSeconds: 10, maxThaiCharsPerSecond: 14 };
const style = (over: Partial<ResolvedStyle> = {}): ResolvedStyle => ({ scene: "pov", tone: "friendly", text: "minimal", character: { type: "none" }, banned: [], pronunciations: [], ...over });

describe("segmentedSystemPrompt", () => {
  it("without a style it keeps the old behavior: hands only, friendly", () => {
    const p = segmentedSystemPrompt(params);
    expect(p).toContain("Hands-only demo: no faces.");
    expect(p).toContain("friendly and casual");
    expect(p).not.toContain("Banned words");
    expect(p).not.toContain("Pronunciation table");
  });

  it("each scene / character combination gets the right directive", () => {
    const thai = characterText({ type: "thai_person", gender: "female", age: "30s" });
    const cat = characterText({ type: "animal_3d", kind: "cat" });
    const pov = segmentedSystemPrompt({ ...params, style: style({ scene: "pov", character: { type: "animal_3d", kind: "cat" } }) });
    expect(pov).toContain(`Show only ${handsText({ type: "animal_3d", kind: "cat" })}`);
    expect(pov).toContain("never show a face or hair");
    expect(pov).not.toContain(cat);
    const povPerson = segmentedSystemPrompt({ ...params, style: style({ scene: "pov", character: { type: "thai_person", gender: "female", age: "30s" } }) });
    const hands = handsText({ type: "thai_person", gender: "female", age: "30s" });
    expect(povPerson).toContain(`Show only ${hands}`);
    expect(hands).not.toMatch(/hair|face/);
    expect(povPerson).not.toContain(thai);
    expect(segmentedSystemPrompt({ ...params, style: style({ scene: "review_demo" }) })).toContain("Never claim personal use or results; describe what is shown.");
    const studio = segmentedSystemPrompt({ ...params, style: style({ scene: "studio", character: { type: "animal_3d", kind: "cat" } }) });
    expect(studio).toContain("no people, no characters, no hands, no faces");
    expect(studio).not.toContain(cat);
    for (const scene of ["review_demo", "lifestyle"] as const) {
      expect(segmentedSystemPrompt({ ...params, style: style({ scene }) })).toContain("Only hands are visible");
      const withChar = segmentedSystemPrompt({ ...params, style: style({ scene, character: { type: "thai_person", gender: "male", age: "20s" } }) });
      expect(withChar).toContain("is on camera");
      expect(withChar).not.toContain("Only hands are visible");
    }
    expect(segmentedSystemPrompt({ ...params, style: style({ scene: "pov" }) })).not.toContain("is on camera");
  });

  it("carries the tone, banned words, pronunciation table, spoken-Thai rule, no-claims rule and overlay limits", () => {
    const p = segmentedSystemPrompt({
      ...params,
      style: style({ tone: "hardsell", banned: ["ดีที่สุด", " "], pronunciations: [{ written: "2 in 1", spoken: "ทูอินวัน" }] }),
    });
    expect(p).toContain("hard-sell");
    expect(p).toContain('["ดีที่สุด"]');
    expect(p).toContain('"2 in 1" -> "ทูอินวัน"');
    expect(p).toContain("no Latin letters at all");
    expect(p).toContain("Never claim benefits");
    expect(p).toContain(`at most ${OVERLAY_TITLE_MAX} visible characters (ตัวอักษรที่มองเห็น)`);
    expect(p).toContain(`at most ${OVERLAY_CALLOUT_MAX} visible characters each`);
    expect(p).toContain("exactly as in its `narration`");
  });

  it("tells the model to speak each line once, never re-speak earlier lines, and gives a narration floor", () => {
    const p = segmentedSystemPrompt({ ...params, style: style() });
    expect(p).toContain("spoken exactly once");
    expect(p).toContain("ever repeated or spoken again");
    expect(p).toContain("ambient sound or music and no more speech");
    expect(p).toContain("not to re-speak any line from the earlier segments");
    expect(p).toContain("segment 0: 84-140 characters, aim for about 112; segment 1: 68-112 characters, aim for about 90");
    expect(p).toContain("The `videoPrompt` of the LAST segment must also say that the speech ends about 2 seconds before the end of the clip");
    expect(p).not.toContain("keep speaking");
    expect(segmentedSystemPrompt(params)).toContain("spoken exactly once");
  });

  it("budget, floor and aim for 1, 2 and 3 segments: every segment lasts 10 s, so the numbers are per segment (the floor relaxes only at 3+ segments)", () => {
    expect([NARRATION_FLOOR_RATIO, NARRATION_FLOOR_RATIO_LONG]).toEqual([0.6, 0.5]);
    // 1-2 segments keep the 60% floor, 3 or more use 50%
    // the last segment keeps END_PAUSE_SECONDS (2 s = 28 characters) free, so it is [floor, target, budget] of its own
    const expected = {
      1: [[68, 90, 112]],
      2: [[84, 112, 140], [68, 90, 112]],
      3: [[70, 105, 140], [70, 105, 140], [56, 84, 112]],
    } as const;
    for (const segments of [1, 2, 3] as const) {
      const p = { ...params, segments };
      expected[segments].forEach((e, k) => expect([segmentFloor(k, p), segmentTarget(k, p), segmentBudget(k, p)]).toEqual(e));
      const text = segmentedSystemPrompt({ ...p, style: style() });
      expect(text).toContain(`exactly ${segments} items`);
      if (segments === 1) expect(text).toContain("at most 112 characters and at least 68 characters");
      else expect(text).toContain(expected[segments].map((e, k) => `segment ${k}: ${e[0]}-${e[2]} characters, aim for about ${e[1]}`).join("; "));
      expect(text).toContain("must end about 2 seconds before the clip ends");
      expect(text).toContain("spaces count too");
      expect(text).toContain("for the overlay only (not narration) count what a reader sees (graphemes)");
    }
    // the OpenRouter path scales the rate with the clip length
    expect(segmentFloor(0, { ...params, segments: 1, maxThaiCharsPerSecond: 7 })).toBe(34);
  });

  it("the last segment's budget is END_PAUSE_SECONDS shorter for 1, 2 and 3 segments; earlier segments keep the full length", () => {
    expect(END_PAUSE_SECONDS).toBe(2);
    for (const segments of [1, 2, 3]) {
      const p = { ...params, segments };
      for (let k = 0; k < segments; k++) expect(segmentBudget(k, p)).toBe(k === segments - 1 ? 112 : 140);
    }
    // a longer extension: the last one loses 2 s of its own length
    expect(segmentBudget(2, { ...params, segments: 3, baseSeconds: 8, extendSeconds: 7 })).toBe(70);
    expect(segmentBudget(0, { ...params, segments: 3, baseSeconds: 8, extendSeconds: 7 })).toBe(112);
  });

  it("the re-plan feedback goes in the user message, outside the data block", () => {
    const u = userText({ title: "t", price: 1, details: "d" }, "these banned words appeared: [\"x\"].");
    expect(u).toContain("Your previous answer was rejected: these banned words appeared");
    expect(u.indexOf("PRODUCT_DATA>>>")).toBeLessThan(u.indexOf("rejected"));
    expect(userText({ title: "t", price: 1, details: "d" })).not.toContain("rejected");
  });
});

describe("overlay schema", () => {
  const base = { segments: [{ videoPrompt: "a", narration: "b" }], postCaption: "c", hashtags: ["#d"] };
  it("accepts a title and 2..4 short callouts, written text such as '2 in 1' included", () => {
    expect(parseSegmentedPlan({ ...base, overlay: { title: "2 in 1", callouts: ["a", "b"] } })).toMatchObject({ ok: true, plan: { overlay: { title: "2 in 1" } } });
    expect(parseSegmentedPlan({ ...base, overlay: { title: "ก".repeat(OVERLAY_TITLE_MAX), callouts: ["ก".repeat(OVERLAY_CALLOUT_MAX), "b", "c", "d"] } }).ok).toBe(true);
  });
  it("rejects an overlay that is not {title, callouts[]} of strings", () => {
    for (const overlay of [{ title: "t", callouts: ["a", 1] }, { title: 5, callouts: ["a", "b"] }, { title: "t" }, "x"])
      expect(parseSegmentedPlan({ ...base, overlay }).ok).toBe(false);
  });
  it("counts a Thai string with vowel and tone marks in visible characters (graphemes), not code points", () => {
    expect([..."ไม่เป็นสนิม"].length).toBe(11);
    expect(graphemeLen("ไม่เป็นสนิม")).toBe(8);
    expect(graphemeLen("abc")).toBe(3);
    // 17 code points but 12 graphemes: within the callout limit
    const marked = "ก็ก็ก็ก็ก็ก็ก็ก็ก็ก็ก็ก็";
    expect([...marked].length).toBeGreaterThan(OVERLAY_CALLOUT_MAX);
    expect(graphemeLen(marked)).toBeLessThanOrEqual(OVERLAY_CALLOUT_MAX);
    expect(parseSegmentedPlan({ ...base, overlay: { title: "t", callouts: [marked, "b"] } })).toMatchObject({ ok: true, plan: { overlay: { callouts: [marked, "b"] } } });
  });
  it("drops an over-long callout instead of failing", () => {
    const long = "ก".repeat(OVERLAY_CALLOUT_MAX + 1);
    expect(parseSegmentedPlan({ ...base, overlay: { title: "t", callouts: ["a", long, "b"] } })).toMatchObject({ ok: true, plan: { overlay: { title: "t", callouts: ["a", "b"] } } });
  });
  it("clears an over-long title instead of failing", () => {
    expect(parseSegmentedPlan({ ...base, overlay: { title: "ก".repeat(OVERLAY_TITLE_MAX + 1), callouts: ["a", "b"] } })).toMatchObject({ ok: true, plan: { overlay: { title: "", callouts: ["a", "b"] } } });
  });
  it("keeps what remains: fewer than 2 callouts is fine; everything dropped is an empty overlay; extra callouts beyond 4 are cut", () => {
    expect(parseSegmentedPlan({ ...base, overlay: { title: "", callouts: ["a"] } })).toMatchObject({ ok: true, plan: { overlay: { title: "", callouts: ["a"] } } });
    expect(parseSegmentedPlan({ ...base, overlay: { title: "ก".repeat(30), callouts: ["ก".repeat(30)] } })).toMatchObject({ ok: true, plan: { overlay: { title: "", callouts: [] } } });
    expect(parseSegmentedPlan({ ...base, overlay: { title: "t", callouts: ["a", "b", "c", "d", "e"] } })).toMatchObject({ ok: true, plan: { overlay: { callouts: ["a", "b", "c", "d"] } } });
  });
  it("the JSON schema sent to Gemini and OpenRouter (strict) has no length / count keywords", () => {
    expect(JSON.stringify(segmentedPlanJsonSchema)).not.toMatch(/maxLength|minLength|minItems|maxItems|pattern/);
  });
});

describe("clip defaults storage", () => {
  const store = (initial: string | null = null) => {
    const io = memoryIO(initial);
    const settings = new SettingsStore(io);
    return { io, get: async () => (await settings.get()).clipDefaults, set: (d: ClipDefaults) => settings.update({ clipDefaults: d }) };
  };

  it("gives the spec defaults when nothing is saved", async () => {
    expect(await store().get()).toEqual({ scene: "pov", tone: "friendly", text: "minimal", autoLength: true, seconds: 10, character: { type: "none" }, banned: [], pronunciations: [] });
  });

  it("only an explicit false turns the system-picked length off", () => {
    expect(cleanClipDefaults({ seconds: 10 }).autoLength).toBe(true);
    expect(cleanClipDefaults({ autoLength: "no" }).autoLength).toBe(true);
    // a length picked by hand before the choice existed is kept
    expect(cleanClipDefaults({ seconds: 30 })).toMatchObject({ autoLength: false, seconds: 30 });
    expect(cleanClipDefaults({ autoLength: true, seconds: 30 }).autoLength).toBe(true);
    expect(cleanClipDefaults({ autoLength: false, seconds: 20 })).toMatchObject({ autoLength: false, seconds: 20 });
  });

  it("round-trips one JSON file", async () => {
    const { io, get, set } = store();
    const d = defaults({ scene: "random", tone: "soft", text: "neon", seconds: 30, character: { type: "thai_person", gender: "male", age: "40s+" }, banned: ["ดีที่สุด"], pronunciations: [{ written: "Xiaomi", spoken: "เสี่ยวหมี่" }] });
    await set(d);
    expect(Object.keys(JSON.parse(io.text!))).toEqual(["provider", "openrouterModel", "clipDefaults", "autopilot"]);
    expect(await get()).toEqual(d);
  });

  it("offers 10 / 20 / 30 only; a stored 40 (or more) reads as 30", async () => {
    expect(CLIP_SECONDS).toEqual([10, 20, 30]);
    for (const s of [10, 20, 30]) expect(cleanClipDefaults({ seconds: s }).seconds).toBe(s);
    for (const s of [40, 100]) expect(cleanClipDefaults({ seconds: s }).seconds).toBe(30);
    expect(cleanClipDefaults({ seconds: 7 }).seconds).toBe(10);
    expect(await store(JSON.stringify({ clipDefaults: { seconds: 40 } })).get().then((d) => d.seconds)).toBe(30);
  });

  it("caps the lists at 50 entries and 40 characters", () => {
    const many = Array.from({ length: 80 }, (_, i) => `w${i}`);
    const c = cleanClipDefaults({ banned: [...many, "ก".repeat(60)], pronunciations: many.map((w) => ({ written: w, spoken: "ก" })) });
    expect(c.banned).toHaveLength(50);
    expect(c.pronunciations).toHaveLength(50);
    expect(cleanClipDefaults({ banned: ["ก".repeat(60)] }).banned[0]).toBe("ก".repeat(40));
    // half a pair would teach the wrong spelling: a pair with a side over 40 is dropped
    expect(cleanClipDefaults({ pronunciations: [{ written: "ก".repeat(41), spoken: "x" }, { written: "a", spoken: "ข".repeat(41) }, { written: "a", spoken: "b" }] }).pronunciations).toEqual([{ written: "a", spoken: "b" }]);
  });

  it("styleProblem accepts a resolved style and names the first bad field in Thai", () => {
    const ok = { scene: "pov", tone: "friendly", text: "none", character: { type: "none" }, banned: [], pronunciations: [] };
    expect(styleProblem(ok)).toBeNull();
    expect(styleProblem({ ...ok, scene: "random" })).toContain("ฉาก");
    expect(styleProblem({ ...ok, tone: "x" })).toContain("โทน");
    expect(styleProblem(null)).toContain("ฉาก");
  });

  it("cleans untrusted stored values field by field", () => {
    expect(
      cleanClipDefaults({ scene: "nope", tone: "fun", text: 3, seconds: 25, character: { type: "animal_3d", kind: "dragon" }, banned: ["a", 1, "  ", " b "], pronunciations: [{ written: "x", spoken: "" }, { written: " y ", spoken: " z " }, 5] }),
    ).toEqual({ scene: "pov", tone: "fun", text: "minimal", autoLength: true, seconds: 10, character: { type: "animal_3d", kind: "bear" }, banned: ["a", "b"], pronunciations: [{ written: "y", spoken: "z" }] });
    expect(cleanClipDefaults("garbage")).toEqual(DEFAULT_CLIP_DEFAULTS);
  });
});
