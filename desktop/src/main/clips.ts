import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { BrokenJobError, isSafeVideoId, type ClipDb, type ClipMeta, type Job, type VideoRecord } from "../core/clip/db";
import type { Product } from "../core/research/shopee";
import { writeFileAtomic } from "./fileStore";

const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/;
const MAX_JOB_FILE_BYTES = 2 * 1024 * 1024;

export interface FileClipDbOptions {
  /** `userData`: jobs go to `<root>/jobs/<id>.json`, clips to `<root>/clips/`. */
  root: string;
  products: () => Promise<Product[]>;
  /** Masks any API key in text before it is written to a job file. */
  scrub?: (text: string) => string;
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/**
 * The clip engine's storage as plain files:
 *   jobs/<jobId>.json          the job record (never a key)
 *   clips/<jobId>.mp4          the raw clip
 *   clips/<jobId>.overlay.mp4  the clip with the text burned in (only when there is one)
 *   clips/<jobId>.json         {jobId,itemId,title,caption,hashtags,affiliateLink,productUrl,createdAt}, written last
 */
export function createFileClipDb(o: FileClipDbOptions): ClipDb {
  const jobsDir = join(o.root, "jobs");
  const clipsDir = join(o.root, "clips");
  const scrub = o.scrub ?? ((t: string) => t);
  const jobPath = (id: string) => {
    if (!SAFE_JOB_ID.test(id)) throw new Error("unsafe job id");
    return join(jobsDir, `${id}.json`);
  };
  const videoPath = (id: string) => {
    if (!isSafeVideoId(id)) throw new Error("unsafe video id");
    return join(clipsDir, `${id}.mp4`);
  };

  const readJob = async (path: string): Promise<Job | undefined> => {
    try {
      if ((await stat(path)).size > MAX_JOB_FILE_BYTES) return undefined;
      const v = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (typeof v !== "object" || v === null) return undefined;
      const j = v as Job;
      return typeof j.id === "string" && SAFE_JOB_ID.test(j.id) && typeof j.productId === "string" && typeof j.createdAt === "string" ? j : undefined;
    } catch {
      return undefined; // missing or broken: not a job
    }
  };

  return {
    listProducts: o.products,
    async putJob(job) {
      await writeFileAtomic(jobPath(job.id), scrub(JSON.stringify(job)));
    },
    async getJob(id) {
      if (!SAFE_JOB_ID.test(id)) return undefined;
      const j = await readJob(jobPath(id));
      return j && j.id === id ? j : undefined;
    },
    async listJobs(strict = false) {
      let names: string[];
      try {
        names = await readdir(jobsDir);
      } catch (e) {
        if (missing(e)) return [];
        throw e;
      }
      const out: Job[] = [];
      for (const n of names) {
        if (!n.endsWith(".json")) continue;
        const j = await readJob(join(jobsDir, n));
        if (j && `${j.id}.json` === n) out.push(j);
        else if (strict) throw new BrokenJobError(n);
      }
      return out;
    },
    async putVideo(v: VideoRecord) {
      await writeFileAtomic(videoPath(v.id), new Uint8Array(await v.blob.arrayBuffer()));
    },
    async getVideo(id) {
      if (!isSafeVideoId(id)) return undefined;
      const path = videoPath(id);
      try {
        const [bytes, st] = await Promise.all([readFile(path), stat(path)]);
        return { id, jobId: id.replace(/\.overlay$/, ""), blob: new Blob([new Uint8Array(bytes)], { type: "video/mp4" }), createdAt: st.mtime.toISOString() };
      } catch (e) {
        if (missing(e)) return undefined;
        throw e;
      }
    },
    async hasVideo(id) {
      if (!isSafeVideoId(id)) return false;
      try {
        return (await stat(videoPath(id))).isFile();
      } catch (e) {
        if (missing(e)) return false;
        throw e;
      }
    },
    async putMeta(meta: ClipMeta) {
      if (!SAFE_JOB_ID.test(meta.jobId)) throw new Error("unsafe job id");
      await mkdir(clipsDir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(join(clipsDir, `${meta.jobId}.json`), scrub(JSON.stringify(meta)));
    },
    async removeClip(jobId) {
      if (!SAFE_JOB_ID.test(jobId)) throw new Error("unsafe job id");
      for (const f of [`${jobId}.mp4`, `${jobId}.overlay.mp4`, `${jobId}.json`]) await rm(join(clipsDir, f), { force: true });
    },
  };
}
