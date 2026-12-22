import type { Product } from "../research/shopee";

export interface Job {
  id: string;
  productId: string;
  status: string;
  createdAt: string;
  [k: string]: unknown;
}
/** A job file that cannot be read: what it cost and which product it was for are unknown. */
export class BrokenJobError extends Error {
  constructor(readonly file: string) {
    super(`unreadable job file ${file}`);
    this.name = "BrokenJobError";
  }
}
export interface VideoRecord {
  id: string;
  jobId: string;
  blob: Blob;
  createdAt: string;
}

/** Written next to a finished clip (`<jobId>.json`); the posters (M3) read it. It is written last: its presence means the clip files are final. */
export interface ClipMeta {
  jobId: string;
  itemId: string;
  title: string;
  caption: string;
  hashtags: string[];
  affiliateLink: string | null;
  productUrl: string | null;
  createdAt: string;
}

/**
 * Where the clip engine keeps its state. The extension used IndexedDB; the desktop app uses files under userData (main/clips.ts),
 * tests use an in-memory one. Video ids are `<jobId>` (the raw clip) and `<jobId>.overlay` (the clip with text).
 */
export interface ClipDb {
  listProducts(): Promise<Product[]>;
  putJob(job: Job): Promise<void>;
  getJob(id: string): Promise<Job | undefined>;
  /** An unreadable job file is left out, or with `strict` throws: whoever spends money by these files must not miss one. */
  listJobs(strict?: boolean): Promise<Job[]>;
  putVideo(video: VideoRecord): Promise<void>;
  getVideo(id: string): Promise<VideoRecord | undefined>;
  /** Cheap existence check (no bytes read). */
  hasVideo(id: string): Promise<boolean>;
  putMeta(meta: ClipMeta): Promise<void>;
  /** Deletes both video files and the meta file of a job. A missing file is not an error. */
  removeClip(jobId: string): Promise<void>;
}

export const listProducts = (db: ClipDb) => db.listProducts();
export const putJob = (db: ClipDb, job: Job) => db.putJob(job);
export const getJob = (db: ClipDb, id: string) => db.getJob(id);
export const listJobs = (db: ClipDb) => db.listJobs();
export const putVideo = (db: ClipDb, video: VideoRecord) => db.putVideo(video);
export const getVideo = (db: ClipDb, id: string) => db.getVideo(id);

/** A video id is a job id, optionally followed by `.overlay`; it becomes a file name, so nothing else is accepted. */
export const SAFE_VIDEO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}(\.overlay)?$/;
export const isSafeVideoId = (id: unknown): id is string => typeof id === "string" && SAFE_VIDEO_ID.test(id);
export const overlayVideoId = (jobId: string) => `${jobId}.overlay`;
