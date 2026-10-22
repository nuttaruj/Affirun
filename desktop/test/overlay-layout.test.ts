import { describe, expect, it } from "vitest";
import { boxX, fitFontSize, layoutOverlay, activeLabel, TAIL_SEC } from "../src/core/overlay/layout";
import { assertHasVideo, assertWholeClip } from "../src/core/overlay/guard";
import { lookOf } from "../src/core/overlay/styles";
import { TEXT_STYLES } from "../src/core/style/catalog";

const ov = (n: number) => ({ title: "ชื่อคลิป", callouts: Array.from({ length: n }, (_, i) => `จุดขาย ${i + 1}`) });

describe("layoutOverlay", () => {
  it("puts the title at the top for 0-2.5 s", () => {
    const [t] = layoutOverlay(20, ov(2));
    expect(t).toMatchObject({ kind: "title", start: 0, end: 2.5, side: "center" });
    expect(t!.yFrac).toBeLessThan(0.3);
  });

  it("never overlaps in time and stays inside the clip, before the last second", () => {
    for (const d of [4, 6, 8, 10, 20, 30, 40]) {
      for (const n of [2, 3, 4]) {
        const ls = layoutOverlay(d, ov(n));
        for (const l of ls) {
          expect(l.start).toBeGreaterThanOrEqual(0);
          expect(l.end).toBeGreaterThan(l.start);
          expect(l.end).toBeLessThanOrEqual(d - TAIL_SEC);
        }
        for (let i = 1; i < ls.length; i++) expect(ls[i]!.start).toBeGreaterThanOrEqual(ls[i - 1]!.end);
      }
    }
  });

  it("a 10 s clip with 4 callouts keeps the title and the first 3 callouts and cuts the last", () => {
    const ls = layoutOverlay(10, ov(4));
    expect(ls.map((l) => l.text)).toEqual(["ชื่อคลิป", "จุดขาย 1", "จุดขาย 2", "จุดขาย 3"]);
    expect(ls.at(-1)!.end).toBeLessThanOrEqual(9);
  });

  it("a 20 s clip fits all 4 callouts, each about 1.5 s", () => {
    const ls = layoutOverlay(20, ov(4));
    expect(ls).toHaveLength(5);
    for (const l of ls.slice(1)) expect(l.end - l.start).toBeCloseTo(1.5, 6);
  });

  it("callouts alternate left and right around mid-screen", () => {
    const cs = layoutOverlay(20, ov(4)).filter((l) => l.kind === "callout");
    expect(cs.map((c) => c.side)).toEqual(["left", "right", "left", "right"]);
    for (const c of cs) expect(c.yFrac).toBe(0.5);
  });

  it("a clip too short for any text gets none; a short one shortens the title", () => {
    expect(layoutOverlay(1, ov(2))).toEqual([]);
    expect(layoutOverlay(2, ov(2))).toEqual([{ kind: "title", text: "ชื่อคลิป", start: 0, end: 1, side: "center", yFrac: 0.12 }]);
  });
});

describe("activeLabel / fitFontSize / boxX", () => {
  it("finds the label shown at a time, end exclusive", () => {
    const ls = layoutOverlay(20, ov(2));
    expect(activeLabel(ls, 0)?.kind).toBe("title");
    expect(activeLabel(ls, 2.5)).toBeUndefined();
    expect(activeLabel(ls, 2.75)?.text).toBe("จุดขาย 1");
    expect(activeLabel(ls, 19.5)).toBeUndefined();
  });

  it("shrinks until the text fits, never below the minimum", () => {
    expect(fitFontSize((s) => s * 10, 60, 20, 450)).toBe(45);
    expect(fitFontSize((s) => s * 10, 60, 20, 100000)).toBe(60);
    expect(fitFontSize((s) => s * 10, 60, 20, 10)).toBe(20);
  });

  it("places boxes at the left margin, right margin or centre", () => {
    expect(boxX("left", 720, 300, 36)).toBe(36);
    expect(boxX("right", 720, 300, 36)).toBe(384);
    expect(boxX("center", 720, 300, 36)).toBe(210);
  });
});

describe("assertWholeClip / assertHasVideo (audio-only guard)", () => {
  const track = (kind: "audio" | "video") => ({ track: { isAudioTrack: () => kind === "audio", isVideoTrack: () => kind === "video" } });

  it("passes a conversion that dropped nothing", () => {
    expect(() => assertWholeClip({ isValid: true, discardedTracks: [] })).not.toThrow();
  });

  it("throws when a video track was discarded even though the conversion is still valid (audio would remain)", () => {
    expect(() => assertWholeClip({ isValid: true, discardedTracks: [track("video")] })).toThrow();
  });

  it("throws when an audio track was discarded, or the conversion is invalid", () => {
    expect(() => assertWholeClip({ isValid: true, discardedTracks: [track("audio")] })).toThrow();
    expect(() => assertWholeClip({ isValid: false, discardedTracks: [] })).toThrow();
  });

  it("throws when the output has no video track", () => {
    expect(() => assertHasVideo(0)).toThrow();
    expect(() => assertHasVideo(1)).not.toThrow();
  });
});

describe("styles", () => {
  it("every text style but none has a look; none has null", () => {
    for (const s of TEXT_STYLES) expect(lookOf(s.id) === null).toBe(s.id === "none");
  });
});
