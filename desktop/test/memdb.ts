import { getJob, getVideo, putJob, putVideo, type ClipDb, type ClipMeta, type Job, type VideoRecord } from "../src/core/clip/db";
import type { Product } from "../src/core/research/shopee";

export { getJob, getVideo, putJob, putVideo };

/** In-memory ClipDb. Jobs are cloned in and out, like a real store: a change that was never `putJob`-ed is not persisted. */
export class MemClipDb implements ClipDb {
  products = new Map<string, Product>();
  jobs = new Map<string, Job>();
  videos = new Map<string, VideoRecord>();
  metas = new Map<string, ClipMeta>();
  /** Set a method name to make that operation throw once (storage failure tests). */
  failNext: Partial<Record<"putJob" | "putVideo" | "putMeta" | "removeClip" | "getJob", Error>> = {};

  private trip(op: keyof MemClipDb["failNext"]) {
    const e = this.failNext[op];
    if (e) {
      delete this.failNext[op];
      throw e;
    }
  }
  async listProducts() {
    return [...this.products.values()].map((p) => structuredClone(p));
  }
  async putJob(job: Job) {
    this.trip("putJob");
    this.jobs.set(job.id, structuredClone(job));
  }
  async getJob(id: string) {
    this.trip("getJob");
    const j = this.jobs.get(id);
    return j ? structuredClone(j) : undefined;
  }
  async listJobs() {
    return [...this.jobs.values()].map((j) => structuredClone(j));
  }
  async putVideo(v: VideoRecord) {
    this.trip("putVideo");
    this.videos.set(v.id, v);
  }
  async getVideo(id: string) {
    return this.videos.get(id);
  }
  async hasVideo(id: string) {
    return this.videos.has(id);
  }
  async putMeta(m: ClipMeta) {
    this.trip("putMeta");
    this.metas.set(m.jobId, structuredClone(m));
  }
  async removeClip(jobId: string) {
    this.trip("removeClip");
    this.videos.delete(jobId);
    this.videos.delete(`${jobId}.overlay`);
    this.metas.delete(jobId);
  }
}

/** Same id updates in place. */
export async function upsertProducts(db: MemClipDb, products: Product[], _now?: Date): Promise<{ added: number; updated: number }> {
  let added = 0;
  let updated = 0;
  for (const p of products) {
    if (db.products.has(p.id)) updated++;
    else added++;
    db.products.set(p.id, structuredClone(p));
  }
  return { added, updated };
}

export async function clearProducts(db: MemClipDb): Promise<void> {
  db.products.clear();
}

export const listProducts = (db: MemClipDb) => db.listProducts();
