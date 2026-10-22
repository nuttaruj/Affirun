import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Product } from "../src/core/research/shopee";
import { DEV_CSP } from "../src/main/csp";
import { commissionText, thumbOf } from "../src/renderer/ProductCard";

const make = (o: Partial<Product>) => ({ images: [], commissionRate: null, commissionTHB: null, ...o }) as Product;

describe("product card", () => {
  it("shows only a https *.susercontent.com image, the first valid one", () => {
    const ok = "https://down-th.img.susercontent.com/file/a";
    expect(thumbOf(make({ images: ["http://x.susercontent.com/a", "https://evil.test/a", "https://susercontent.com.evil.test/a", ok] }))).toBe(ok);
    expect(thumbOf(make({ images: ["https://evil.test/a", "javascript:alert(1)"] }))).toBeNull();
    expect(thumbOf(make({ images: [] }))).toBeNull();
  });

  it("writes the commission as one muted line", () => {
    expect(commissionText(make({ commissionTHB: 12.5, commissionRate: 0.11 }))).toBe("ค่าคอม ฿12.5 (11%)");
    expect(commissionText(make({ commissionRate: 0.08 }))).toBe("ค่าคอม (8%)");
    expect(commissionText(make({}))).toBeNull();
  });

  it("the picture host is allowed by img-src in both the dev and the built policy, and nothing else loosened", () => {
    const built = readFileSync(join(__dirname, "..", "electron.vite.config.mts"), "utf8");
    for (const csp of [DEV_CSP, built]) expect(csp).toContain("img-src 'self' data: https://*.susercontent.com;");
    expect(DEV_CSP).toContain("default-src 'none'");
    expect(DEV_CSP).not.toMatch(/connect-src[^;]*susercontent/);
  });
});
