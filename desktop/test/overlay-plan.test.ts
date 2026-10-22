import { describe, expect, it } from "vitest";
import { layoutOverlay, type Label } from "../src/core/overlay/layout";
import { clipSeed } from "../src/core/overlay/motion";
import { paintLabel } from "../src/core/overlay/paint";
import { SAFE_BOTTOM, SAFE_LEFT, SAFE_RIGHT, SAFE_TOP, animAt, planBounds, planLabel, splitKeyword } from "../src/core/overlay/plan";
import { lookOf } from "../src/core/overlay/styles";
import { TEXT_STYLES } from "../src/core/style/catalog";

const measure = (size: number, text: string) => size * 0.6 * text.length;
const ov = { title: "ลด 50% วันนี้ เท่านั้น", callouts: ["ส่งฟรี ทั่วไทย", "ของแท้ 100%", "ใช้ดี มีรีวิว", "กดสั่งเลย"] };
const sizes: [number, number][] = [[720, 1280], [1080, 1920], [1280, 720]];
const styles = TEXT_STYLES.filter((s) => s.id !== "none").map((s) => s.id);
const EPS = 1e-6;

const plans = (style: (typeof styles)[number], [w, h]: [number, number], labels: Label[] = layoutOverlay(40, ov)) => {
  const look = lookOf(style)!;
  const seed = clipSeed(ov.title, ov.callouts);
  return labels.map((label, index) => planLabel({ label, index, look, frameW: w, frameH: h, seed, measure }));
};

describe("splitKeyword", () => {
  it("prefers a token with a digit, else the longest; needs two words", () => {
    expect(splitKeyword("ลด 50% วันนี้")).toEqual({ pre: "ลด ", keyword: "50%", post: " วันนี้" });
    expect(splitKeyword("big sale today")).toEqual({ pre: "big sale ", keyword: "today", post: "" });
    expect(splitKeyword("ชื่อเดียว")).toBeNull();
  });
});

describe("planLabel", () => {
  it("is deterministic: same clip, same tilt, arrow and burst", () => {
    for (const s of styles) expect(plans(s, [720, 1280])).toEqual(plans(s, [720, 1280]));
  });

  it("tilts callouts within +-3 degrees and the title within +-1.5", () => {
    for (const s of styles)
      for (const p of plans(s, [720, 1280])) expect(Math.abs(p.tilt)).toBeLessThanOrEqual(((p.label.kind === "title" ? 1.5 : 3) * Math.PI) / 180);
  });

  it("gives callouts an arrow toward the middle of the frame and the title none", () => {
    for (const p of plans("promo", [720, 1280])) {
      if (p.label.kind === "title") expect(p.arrow).toBeNull();
      else {
        const a = p.arrow!;
        expect(a).not.toBeNull();
        // Leads toward the middle sideways, or (when the box already sits over the middle) mostly downward.
        const sideways = (a.x1 - a.x0) * (360 - p.cx) >= 0;
        expect(sideways || Math.abs(a.x1 - a.x0) <= 0.35 * Math.abs(a.y1 - a.y0)).toBe(true);
        expect(Math.hypot(a.x1 - a.x0, a.y1 - a.y0)).toBeGreaterThan(p.size);
      }
    }
  });

  it("only promo has a starburst, only on the title", () => {
    for (const s of styles) for (const p of plans(s, [720, 1280])) expect(p.burst !== null).toBe(s === "promo" && p.label.kind === "title");
  });

  it("keeps the text readable after fitting the safe area", () => {
    for (const s of styles) for (const [w, h] of sizes) for (const p of plans(s, [w, h])) expect(p.size).toBeGreaterThanOrEqual(0.03 * w);
  });
});

describe("safe area over the whole animation", () => {
  const tooLowLeft: Label = { kind: "callout", text: "ต่ำเกินไป", start: 0, end: 1.5, side: "left", yFrac: 0.95 };
  const tooLowRight: Label = { ...tooLowLeft, side: "right" };
  const highRight: Label = { ...tooLowLeft, side: "right", yFrac: 0.03 };
  const extras = [tooLowLeft, tooLowRight, highRight];

  it("every 1/30 s sample of every label stays inside the safe rectangle: all styles, both sides, three frame sizes", () => {
    let samples = 0;
    for (const s of styles)
      for (const [w, h] of sizes) {
        const look = lookOf(s)!;
        for (const p of plans(s, [w, h], [...layoutOverlay(40, ov), ...extras])) {
          const dur = p.label.end - p.label.start;
          for (let k = 0; k / 30 < dur; k++) {
            const st = animAt(p, look, k / 30);
            if (st.phase === "hidden") continue;
            const r = planBounds(p, st);
            const where = `${s} ${w}x${h} ${p.label.kind}/${p.label.side} y${p.label.yFrac} t=${k}/30`;
            expect(r.b, where).toBeLessThanOrEqual(SAFE_BOTTOM * h + EPS);
            expect(r.r, where).toBeLessThanOrEqual(SAFE_RIGHT * w + EPS);
            expect(r.l, where).toBeGreaterThanOrEqual(SAFE_LEFT * w - EPS);
            expect(r.t, where).toBeGreaterThanOrEqual(SAFE_TOP * h - EPS);
            samples++;
          }
        }
      }
    expect(samples).toBeGreaterThan(5000);
  });

  it("covers the entrances that move the box: fadeUp (premium), pop with burst (promo), slide and bounce", () => {
    expect(lookOf("premium")!.enter).toBe("fadeUp");
    expect(lookOf("promo")!.enter).toBe("pop");
    expect(lookOf("promo")!.burst).not.toBeNull();
    expect(lookOf("clean")!.enter).toBe("slide");
    expect(lookOf("cute")!.enter).toBe("bounce");
    // fadeUp starts below its resting place, bounce above, slide to the side: the samples above include those offsets.
    const premium = plans("premium", [720, 1280]).find((p) => p.label.kind === "callout")!;
    expect(animAt(premium, lookOf("premium")!, 0.05).dy).toBeGreaterThan(0.01);
  });

  it("pulls a label placed too low back above the safe line", () => {
    const p = plans("promo", [720, 1280], [tooLowLeft])[0]!;
    expect(p.cy).toBeLessThan(0.95 * 1280);
  });
});

describe("paintLabel (fake canvas)", () => {
  const fake = () => {
    const calls: string[] = [];
    const noop = (name: string) => () => {
      calls.push(name);
    };
    const target: Record<string, unknown> = { canvas: { width: 720, height: 1280 } };
    const g = new Proxy(target, {
      get: (t, k: string) => (k in t ? t[k] : k === "createLinearGradient" ? () => ({ addColorStop: () => {} }) : noop(k)),
      set: (t, k: string, v) => {
        t[k] = v;
        return true;
      },
    }) as unknown as OffscreenCanvasRenderingContext2D;
    return { g, calls };
  };

  it("draws nothing while hidden and something while shown", () => {
    const look = lookOf("promo")!;
    const p = plans("promo", [720, 1280])[0]!;
    const hidden = fake();
    paintLabel(hidden.g, p, look, animAt(p, look, 3), 3, () => "x");
    expect(hidden.calls).toEqual([]);
    const shown = fake();
    paintLabel(shown.g, p, look, animAt(p, look, 1), 1, () => "x");
    expect(shown.calls).toContain("strokeText");
    expect(shown.calls).toContain("fillText");
  });

  it("balances save/restore and keeps the call count per frame bounded, for every style and moment", () => {
    const labels = layoutOverlay(40, ov);
    for (const style of styles) {
      const look = lookOf(style)!;
      const ps = plans(style, [720, 1280]);
      let frames = 0;
      let worst = 0;
      for (let f = 0; f < 1200; f++) {
        const t = f / 30;
        const i = labels.findIndex((l) => t >= l.start && t < l.end);
        if (i < 0) continue;
        const local = t - labels[i]!.start;
        const { g, calls } = fake();
        paintLabel(g, ps[i]!, look, animAt(ps[i]!, look, local), local, () => "x");
        expect(calls.filter((c) => c === "save").length, `${style} frame ${f}`).toBe(calls.filter((c) => c === "restore").length);
        worst = Math.max(worst, calls.length);
        frames++;
      }
      expect(frames).toBeGreaterThan(0);
      expect(worst, style).toBeLessThan(80);
    }
  });

  it("builds the gradient and the dash pair once per label, not per frame", () => {
    const look = lookOf("promo")!;
    const p = plans("promo", [720, 1280])[0]!;
    let made = 0;
    const g = new Proxy({ canvas: { width: 720 } } as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k] : k === "createLinearGradient" ? () => (made++, { addColorStop: () => {} }) : () => {}),
      set: () => true,
    }) as unknown as OffscreenCanvasRenderingContext2D;
    for (let f = 0; f < 30; f++) paintLabel(g, p, look, animAt(p, look, 0.5 + f / 60), 0.5, () => "x");
    expect(made).toBe(1);
  });
});
