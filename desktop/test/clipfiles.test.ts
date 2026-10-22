import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clipCooldowns } from "../src/core/clip/cooldown";
import type { ClipMeta } from "../src/core/clip/db";
import { createFileClipDb } from "../src/main/clips";
import { nodeFileIO } from "../src/main/fileStore";
import { fileQueueArea } from "../src/main/queue";
import { MP4, product } from "./clip/fake";
import { NOW } from "./clock";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "affirun-clips-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const meta = (over: Partial<ClipMeta> = {}): ClipMeta => ({ jobId: "job-1", itemId: "1", title: "t", caption: "c", hashtags: ["#a"], affiliateLink: null, productUrl: null, createdAt: NOW.toISOString(), ...over });
const job = (id: string, over: Record<string, unknown> = {}) => ({ id, productId: "shopee:1", status: "done", createdAt: NOW.toISOString(), ...over });

describe("file clip db (userData layout)", () => {
  it("writes jobs/<id>.json, clips/<id>.mp4, clips/<id>.overlay.mp4 and clips/<id>.json", async () => {
    const db = createFileClipDb({ root, products: async () => [product()] });
    await db.putJob(job("job-1", { state: "done" }));
    await db.putVideo({ id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: NOW.toISOString() });
    await db.putVideo({ id: "job-1.overlay", jobId: "job-1", blob: new Blob([MP4, MP4]), createdAt: NOW.toISOString() });
    await db.putMeta(meta());
    expect((await readdir(join(root, "clips"))).sort()).toEqual(["job-1.json", "job-1.mp4", "job-1.overlay.mp4"]);
    expect(await readdir(join(root, "jobs"))).toEqual(["job-1.json"]);
    expect(JSON.parse(await readFile(join(root, "clips", "job-1.json"), "utf8"))).toEqual(meta());
    expect(Object.keys(JSON.parse(await readFile(join(root, "clips", "job-1.json"), "utf8"))).sort()).toEqual(["affiliateLink", "caption", "createdAt", "hashtags", "itemId", "jobId", "productUrl", "title"]);
    expect((await readFile(join(root, "clips", "job-1.mp4"))).length).toBe(MP4.length);
    expect((await db.getVideo("job-1.overlay"))?.blob.size).toBe(MP4.length * 2);
    expect(await db.hasVideo("job-1")).toBe(true);
    expect(await db.hasVideo("job-2")).toBe(false);
  });

  it("files are private (0600) and replaced atomically: no temp file is left behind", async () => {
    const db = createFileClipDb({ root, products: async () => [] });
    await db.putJob(job("job-1"));
    await db.putJob(job("job-1", { status: "again" }));
    expect((await stat(join(root, "jobs", "job-1.json"))).mode & 0o777).toBe(0o600);
    expect(await readdir(join(root, "jobs"))).toEqual(["job-1.json"]);
    expect((await db.getJob("job-1"))?.status).toBe("again");
  });

  it("removeClip deletes both videos and the meta file, and not the job", async () => {
    const db = createFileClipDb({ root, products: async () => [] });
    await db.putJob(job("job-1"));
    await db.putVideo({ id: "job-1", jobId: "job-1", blob: new Blob([MP4]), createdAt: "x" });
    await db.putVideo({ id: "job-1.overlay", jobId: "job-1", blob: new Blob([MP4]), createdAt: "x" });
    await db.putMeta(meta());
    await db.removeClip("job-1");
    await db.removeClip("job-1"); // already gone: fine
    expect(await readdir(join(root, "clips"))).toEqual([]);
    expect(await db.getJob("job-1")).toBeDefined();
  });

  it("never turns an id into a path outside userData", async () => {
    const db = createFileClipDb({ root, products: async () => [] });
    for (const bad of ["../x", "a/b", "..", "", ".hidden", "a.overlay.overlay", "x\0y", "/etc/passwd"]) {
      await expect(db.putJob(job(bad))).rejects.toThrow();
      await expect(db.putVideo({ id: bad, jobId: bad, blob: new Blob([MP4]), createdAt: "x" })).rejects.toThrow();
      await expect(db.putMeta(meta({ jobId: bad }))).rejects.toThrow();
      await expect(db.removeClip(bad)).rejects.toThrow();
      expect(await db.getJob(bad)).toBeUndefined();
      expect(await db.getVideo(bad)).toBeUndefined();
      expect(await db.hasVideo(bad)).toBe(false);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it("lists only valid job files: a broken, foreign or mis-named file is skipped, not fatal", async () => {
    const db = createFileClipDb({ root, products: async () => [] });
    await db.putJob(job("job-1"));
    await db.putJob(job("job-2"));
    await writeFile(join(root, "jobs", "broken.json"), "{not json");
    await writeFile(join(root, "jobs", "job-3.json"), JSON.stringify(job("job-9")));
    await writeFile(join(root, "jobs", "note.txt"), "x");
    expect((await db.listJobs()).map((j) => j.id).sort()).toEqual(["job-1", "job-2"]);
    expect(await createFileClipDb({ root: join(root, "none"), products: async () => [] }).listJobs()).toEqual([]);
  });

  it("scrubs a key out of a job before it is written", async () => {
    const KEY = "AIzaSyFAKE-test-key-0123456789";
    const db = createFileClipDb({ root, products: async () => [], scrub: (t) => t.split(KEY).join("[redacted]") });
    await db.putJob(job("job-1", { reason: `HTTP 400 bad ${KEY}` }));
    const text = await readFile(join(root, "jobs", "job-1.json"), "utf8");
    expect(text).not.toContain(KEY);
    expect(text).toContain("[redacted]");
  });

  it("the cooldown reads the saved date of the latest done, non-dismissed clip per product", async () => {
    const db = createFileClipDb({ root, products: async () => [] });
    const seg = [{ status: "completed" }];
    await db.putJob(job("a", { itemId: "1", segments: seg, state: "done", videoCreatedAt: "2026-10-10T00:00:00.000Z" }));
    await db.putJob(job("b", { itemId: "1", segments: seg, state: "done", videoCreatedAt: "2026-10-12T00:00:00.000Z" }));
    await db.putJob(job("c", { itemId: "1", segments: seg, state: "done", videoCreatedAt: "2026-10-20T00:00:00.000Z", dismissed: true }));
    await db.putJob(job("d", { itemId: "2", productId: "shopee:2", segments: seg, state: "failed" }));
    await db.putJob(job("e", { itemId: "3", productId: "shopee:3", segments: seg, state: "done" }));
    const map = await clipCooldowns(db);
    expect(map.get("shopee:1")).toBe("2026-10-12T00:00:00.000Z");
    expect(map.has("shopee:2")).toBe(false);
    expect(map.get("shopee:3")).toBe(NOW.toISOString());
  });
});

describe("file queue area", () => {
  it("keeps the queue in one JSON file and survives a restart", async () => {
    const path = join(root, "queue.json");
    const a = fileQueueArea(nodeFileIO(path));
    expect(await a.get("clipQueue")).toEqual({});
    await a.set({ clipQueue: { items: [{ productId: "shopee:1" }] } });
    expect(await fileQueueArea(nodeFileIO(path)).get("clipQueue")).toEqual({ clipQueue: { items: [{ productId: "shopee:1" }] } });
    await a.remove("clipQueue");
    expect(await a.get("clipQueue")).toEqual({});
  });

  it("a broken file is an empty queue", async () => {
    const path = join(root, "queue.json");
    await writeFile(path, "{{{");
    expect(await fileQueueArea(nodeFileIO(path)).get("clipQueue")).toEqual({});
  });
});
