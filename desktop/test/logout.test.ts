import { describe, expect, it } from "vitest";
import { PLATFORMS, START_URL, partitionFor } from "../src/core/platforms";
import { logoutPlatform, type SessionLike } from "../src/main/logout";

function fakeSessions() {
  const log: string[] = [];
  const sessionFor = (partition: string): SessionLike => ({
    clearStorageData: async () => void log.push(`storage:${partition}`),
    clearCache: async () => void log.push(`cache:${partition}`),
  });
  return { log, sessionFor };
}

describe("logoutPlatform", () => {
  it.each(PLATFORMS)("%s: clears only its own partition, then reloads its start URL", async (platform) => {
    const { log, sessionFor } = fakeSessions();
    const loaded: string[] = [];
    await logoutPlatform(platform, sessionFor, async (u) => void loaded.push(u));
    const own = partitionFor(platform);
    expect(log).toEqual([`storage:${own}`, `cache:${own}`]);
    for (const other of PLATFORMS.filter((p) => p !== platform)) expect(log.join()).not.toContain(partitionFor(other));
    expect(loaded).toEqual([START_URL[platform]]);
  });

  it("a failing reload does not fail the logout", async () => {
    const { sessionFor } = fakeSessions();
    await expect(logoutPlatform("shopee", sessionFor, () => Promise.reject(new Error("ERR_ABORTED")))).resolves.toBeUndefined();
  });

  it("does not reload if clearing failed", async () => {
    const loaded: string[] = [];
    const failing = (): SessionLike => ({ clearStorageData: () => Promise.reject(new Error("fail")), clearCache: async () => undefined });
    await expect(logoutPlatform("facebook", failing, async (u) => void loaded.push(u))).rejects.toThrow("fail");
    expect(loaded).toEqual([]);
  });
});
