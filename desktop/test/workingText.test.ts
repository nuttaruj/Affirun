import { describe, expect, it } from "vitest";
import { existingClip, workingText } from "../src/renderer/ProductsPage";
import type { ClipsSnapshot } from "../src/core/ipc";

const snap = (busy: string[], views: Array<{ productId: string; stage?: string; message?: string; phase?: string }>) => ({ busy, views }) as unknown as ClipsSnapshot;

describe("workingText", () => {
  it("is null for a product that is not being clipped", () => {
    expect(workingText(snap([], [{ productId: "a", stage: "generating" }]), "a")).toBeNull();
  });
  it("names the stage of a busy product", () => {
    expect(workingText(snap(["a"], [{ productId: "a", stage: "planning", message: "กำลังวางแผนคลิป" }]), "a")).toEqual({ step: "ขั้น 1/3 · วางแผน", detail: "กำลังวางแผนคลิป" });
    expect(workingText(snap(["a"], [{ productId: "a", stage: "generating", message: "กำลังสร้างวิดีโอ" }]), "a")!.step).toBe("ขั้น 2/3 · สร้างวิดีโอ");
    expect(workingText(snap(["a"], [{ productId: "a", stage: "generating", message: "กำลังใส่ตัวหนังสือ" }]), "a")!.step).toBe("ขั้น 3/3 · ใส่ตัวหนังสือ");
    expect(workingText(snap(["a"], []), "a")).toEqual({ step: "ขั้น 1/3 · วางแผน", detail: "กำลังเริ่ม" });
  });
});

describe("existingClip", () => {
  it("blocks a second clip while any clip but a failed one exists", () => {
    expect(existingClip(snap([], [{ productId: "a", phase: "done" }]), "a")).toBeDefined();
    expect(existingClip(snap([], [{ productId: "a", phase: "paused" }]), "a")).toBeDefined();
    expect(existingClip(snap([], [{ productId: "a", phase: "failed" }]), "a")).toBeUndefined();
    expect(existingClip(snap([], [{ productId: "b", phase: "done" }]), "a")).toBeUndefined();
  });
});
