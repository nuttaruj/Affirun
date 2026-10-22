import { describe, expect, it } from "vitest";
import {
  ENTER_SEC,
  EXIT_SEC,
  FLOAT_AMP,
  WIGGLE_DEG,
  animState,
  clipSeed,
  easeOutBack,
  easeOutBounce,
  easeOutCubic,
  hashString,
  labelRng,
  mulberry32,
  tiltOf,
  type AnimInput,
} from "../src/core/overlay/motion";
import { mixHex } from "../src/core/overlay/paint";
import { lookOf } from "../src/core/overlay/styles";
import { TEXT_STYLES } from "../src/core/style/catalog";

const base: AnimInput = { local: 0, duration: 1.5, enter: "pop", exit: "fade", idle: "float", side: "left", isTitle: false, punch: 0, idlePhase: 0 };
const at = (local: number, over: Partial<AnimInput> = {}) => animState({ ...base, ...over, local });

describe("easing", () => {
  it("starts at 0 and ends at 1", () => {
    for (const f of [easeOutBack, easeOutBounce, easeOutCubic]) {
      expect(f(0)).toBeCloseTo(0, 6);
      expect(f(1)).toBeCloseTo(1, 6);
    }
  });

  it("easeOutBack overshoots to about 1.15 and settles", () => {
    let peak = 0;
    for (let i = 0; i <= 200; i++) peak = Math.max(peak, easeOutBack(i / 200));
    expect(peak).toBeGreaterThan(1.13);
    expect(peak).toBeLessThan(1.17);
  });

  it("clamps outside 0..1", () => {
    expect(easeOutBack(-1)).toBeCloseTo(0, 6);
    expect(easeOutBounce(2)).toBeCloseTo(1, 6);
  });
});

describe("animState", () => {
  it("is hidden before the start and from the end on", () => {
    expect(at(-0.01).phase).toBe("hidden");
    expect(at(1.5).phase).toBe("hidden");
    expect(at(1.5).alpha).toBe(0);
  });

  it("walks entering -> idle -> exiting at sampled times", () => {
    expect(at(0.1).phase).toBe("entering");
    expect(at(ENTER_SEC + 0.01).phase).toBe("idle");
    expect(at(0.75).phase).toBe("idle");
    expect(at(1.5 - EXIT_SEC + 0.01).phase).toBe("exiting");
    expect(at(1.49).phase).toBe("exiting");
  });

  it("pop grows from 0, overshoots, then rests at 1", () => {
    expect(at(0).scale).toBeCloseTo(0, 6);
    const peak = Math.max(...Array.from({ length: 26 }, (_, i) => at((i / 25) * ENTER_SEC).scale));
    expect(peak).toBeGreaterThan(1.13);
    expect(at(0.75).scale).toBe(1);
  });

  it("each entrance reaches full opacity and no offset once idle", () => {
    for (const enter of ["pop", "slide", "fadeUp", "bounce", "flicker", "fade"] as const) {
      const s = at(0.75, { enter, idle: "none" });
      expect(s.alpha).toBe(1);
      expect(Math.abs(s.dx)).toBe(0);
      expect(Math.abs(s.dy)).toBe(0);
      expect(at(0.02, { enter, side: "left" }).alpha).toBeLessThan(1);
    }
  });

  it("slide starts from its own side", () => {
    expect(at(0, { enter: "slide", side: "left", idle: "none" }).dx).toBeLessThan(0);
    expect(at(0, { enter: "slide", side: "right", idle: "none" }).dx).toBeGreaterThan(0);
    expect(at(0, { enter: "slide", side: "center", idle: "none" }).dy).toBeLessThan(0);
  });

  it("exit takes 150 ms: fade lowers opacity, scale shrinks", () => {
    expect(at(1.5 - EXIT_SEC, { idle: "none" }).alpha).toBe(1);
    expect(at(1.5 - EXIT_SEC / 2, { idle: "none" }).alpha).toBeCloseTo(0.5, 6);
    const s = at(1.5 - EXIT_SEC / 2, { exit: "scale", idle: "none" });
    expect(s.scale).toBeLessThan(1);
    expect(s.alpha).toBeLessThan(1);
  });

  it("idle motion stays within a few pixels / degrees", () => {
    for (let i = 0; i < 100; i++) {
      const f = at(0.3 + i * 0.01, { idle: "float" });
      expect(Math.abs(f.dy)).toBeLessThanOrEqual(FLOAT_AMP + 1e-12);
      const w = at(0.3 + i * 0.01, { idle: "wiggle" });
      expect(Math.abs(w.rot)).toBeLessThanOrEqual((WIGGLE_DEG * Math.PI) / 180 + 1e-12);
    }
    expect(FLOAT_AMP * 720).toBeGreaterThanOrEqual(2);
    expect(FLOAT_AMP * 720).toBeLessThanOrEqual(3);
  });

  it("the title punches in extra big and settles", () => {
    expect(at(0.01, { isTitle: true, punch: 0.3, enter: "fade" }).scale).toBeGreaterThan(1.2);
    expect(at(0.75, { isTitle: true, punch: 0.3, enter: "fade" }).scale).toBe(1);
    expect(at(0.01, { isTitle: false, punch: 0.3, enter: "fade" }).scale).toBe(1);
  });

  it("the arrow stroke animates after the label appears", () => {
    expect(at(0.1).arrow).toBe(0);
    expect(at(0.4).arrow).toBeGreaterThan(0);
    expect(at(0.4).arrow).toBeLessThan(1);
    expect(at(0.8).arrow).toBe(1);
  });

  it("is a pure function of its input", () => {
    expect(at(0.33, { enter: "bounce", idle: "wiggle" })).toEqual(at(0.33, { enter: "bounce", idle: "wiggle" }));
  });
});

describe("seeded tilt", () => {
  it("is deterministic per clip and label, and within the limit", () => {
    const seed = clipSeed("ชื่อ", ["a", "b"]);
    expect(seed).toBe(clipSeed("ชื่อ", ["a", "b"]));
    expect(tiltOf(labelRng(seed, 2), 3)).toBe(tiltOf(labelRng(seed, 2), 3));
    const tilts = [0, 1, 2, 3, 4].map((i) => tiltOf(labelRng(seed, i), 3));
    for (const t of tilts) expect(Math.abs(t)).toBeLessThanOrEqual((3 * Math.PI) / 180);
    expect(new Set(tilts).size).toBeGreaterThan(1);
  });

  it("another clip gets other tilts", () => {
    expect(tiltOf(labelRng(clipSeed("x", ["a"]), 1), 3)).not.toBe(tiltOf(labelRng(clipSeed("y", ["a"]), 1), 3));
  });
});

describe("pinned values", () => {
  it("hash and rng output do not drift", () => {
    expect(hashString("abc")).toBe(440920331); // FNV-1a 32-bit of "abc" is 0x1a47e90b
    expect(mulberry32(1)()).toBeCloseTo(0.6270739405881613, 12);
    expect(mulberry32(42)()).toBeCloseTo(0.6011037519201636, 12);
    const seed = clipSeed("ลด 50%", ["ส่งฟรี", "ของแท้"]);
    expect(seed).toBe(2192184591);
    const tilts = [0, 1, 2].map((i) => tiltOf(labelRng(seed, i), 3));
    [-0.04259257260951652, 0.038610019593340664, -0.04519791323603026].forEach((v, i) => expect(tilts[i]).toBeCloseTo(v, 12));
  });
});

describe("flicker", () => {
  it("alternates in bands, then holds full opacity from the end of the entrance", () => {
    const f = (local: number) => at(local, { enter: "flicker", idle: "none" }).alpha;
    expect(f(0)).toBeCloseTo(0.35, 6);
    expect(f(ENTER_SEC * 0.13)).toBe(0.12);
    expect(f(ENTER_SEC * 0.26)).toBeGreaterThan(0.35);
    expect(f(ENTER_SEC - 1e-6)).toBeGreaterThan(0.1);
    expect(f(ENTER_SEC - 1e-6)).toBeLessThan(1.0000001);
    expect(f(ENTER_SEC)).toBe(1);
    expect(f(ENTER_SEC + 0.3)).toBe(1);
  });
});

describe("style configs", () => {
  it("each of the 6 styles maps to a valid config with its own entrance/idle", () => {
    const ENTER = ["pop", "slide", "fadeUp", "bounce", "flicker", "fade"];
    const ids = TEXT_STYLES.map((s) => s.id).filter((id) => id !== "none");
    expect(ids).toHaveLength(6);
    for (const id of ids) {
      const look = lookOf(id)!;
      expect(ENTER).toContain(look.enter);
      expect(["fade", "scale"]).toContain(look.exit);
      expect(["float", "wiggle", "none"]).toContain(look.idle);
      expect(look.titleSize).toBeGreaterThan(0);
      expect(look.calloutSize).toBeGreaterThan(0);
      const colors = [look.title.fill, look.title.accent, look.callout.fill, look.arrow, look.title.fill2, look.title.stroke, look.sticker?.fill, look.sticker?.border, look.burst?.fill, look.glow].filter((c): c is string => !!c);
      for (const c of colors) expect(c).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(lookOf("promo")).toMatchObject({ enter: "pop", idle: "wiggle" });
    expect(lookOf("promo")!.burst).not.toBeNull();
    expect(lookOf("premium")!.enter).toBe("fadeUp");
    expect(lookOf("neon")!.enter).toBe("flicker");
    expect(lookOf("neon")!.glow).not.toBeNull();
    expect(lookOf("cute")).toMatchObject({ enter: "bounce" });
    expect(lookOf("cute")!.sticker!.shape).toBe("pill");
    expect(lookOf("clean")!.enter).toBe("slide");
    expect(lookOf("minimal")!.enter).toBe("fade");
    expect(new Set(ids.map((id) => lookOf(id)!.title.fill + lookOf(id)!.enter)).size).toBe(6);
  });

  it("titles have a thick outline (8-12 px at 720 wide), except the thin premium one", () => {
    for (const s of TEXT_STYLES) {
      const look = lookOf(s.id);
      if (!look) continue;
      const px = look.title.strokeEm * look.titleSize * 720;
      if (s.id === "premium") expect(px).toBeLessThan(6);
      else {
        expect(px).toBeGreaterThanOrEqual(8);
        expect(px).toBeLessThanOrEqual(12);
      }
    }
  });
});

describe("mixHex", () => {
  it("blends two colours", () => {
    expect(mixHex("#000000", "#ffffff", 0)).toBe("rgb(0,0,0)");
    expect(mixHex("#000000", "#ffffff", 1)).toBe("rgb(255,255,255)");
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("rgb(128,128,128)");
  });
});
