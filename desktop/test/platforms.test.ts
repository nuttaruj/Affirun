import { describe, expect, it } from "vitest";
import { PLATFORMS, START_URL, isPlatform, partitionFor } from "../src/core/platforms";

describe("platforms", () => {
  it("gives each platform its own persistent partition", () => {
    const parts = PLATFORMS.map(partitionFor);
    expect(parts).toEqual(["persist:shopee", "persist:facebook"]);
    expect(new Set(parts).size).toBe(PLATFORMS.length);
    for (const p of parts) expect(p.startsWith("persist:")).toBe(true);
  });

  it("starts each tab on its own origin", () => {
    expect(START_URL.shopee).toBe("https://affiliate.shopee.co.th/");
    expect(START_URL.facebook).toBe("https://www.facebook.com/");
  });

  it("accepts only known platforms from IPC input", () => {
    expect(isPlatform("shopee")).toBe(true);
    expect(isPlatform("facebook")).toBe(true);
    for (const bad of ["", "SHOPEE", "persist:shopee", "../x", null, undefined, 1, {}]) expect(isPlatform(bad)).toBe(false);
  });
});
