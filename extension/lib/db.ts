import type { Product } from "./research/shopee";

export type StoredProduct = Product & { firstSeenAt: string; lastSeenAt: string; clippedAt: string | null };
export interface Job {
  id: string;
  productId: string;
  status: string;
  createdAt: string;
  [k: string]: unknown;
}
export interface VideoRecord {
  id: string;
  jobId: string;
  blob: Blob;
  createdAt: string;
}

export const DB_NAME = "affirun";
const VERSION = 1;

export function openDb(name: string = DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      // Each step runs once, from the version the profile already has.
      if (ev.oldVersion < 1) {
        db.createObjectStore("products", { keyPath: "id" });
        db.createObjectStore("jobs", { keyPath: "id" });
        db.createObjectStore("videos", { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // A newer panel is upgrading the schema: release this connection so it is not blocked.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error("open failed"));
  });
}

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });

const result = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("request failed"));
  });

/** One transaction: all products of a page are saved, or none. Same id updates in place and keeps firstSeenAt and clippedAt. */
export async function upsertProducts(db: IDBDatabase, products: Product[], now: Date = new Date()): Promise<{ added: number; updated: number }> {
  const at = now.toISOString();
  const tx = db.transaction("products", "readwrite");
  const store = tx.objectStore("products");
  let added = 0;
  let updated = 0;
  const finished = done(tx);
  finished.catch(() => undefined); // awaited below; this only stops an early rejection from being reported as unhandled
  try {
    for (const p of products) {
      const old = (await result(store.get(p.id))) as StoredProduct | undefined;
      const rec: StoredProduct = { ...p, firstSeenAt: old?.firstSeenAt ?? at, lastSeenAt: at, clippedAt: old?.clippedAt ?? null };
      store.put(rec);
      if (old) updated++;
      else added++;
    }
  } catch (e) {
    tx.abort();
    await finished.catch(() => undefined);
    throw e;
  }
  await finished;
  return { added, updated };
}

/** Empties the products store in one transaction. Jobs and videos (clips, cost ledger) are not touched. */
export async function clearProducts(db: IDBDatabase): Promise<void> {
  const tx = db.transaction("products", "readwrite");
  tx.objectStore("products").clear();
  await done(tx);
}

export async function listProducts(db: IDBDatabase): Promise<StoredProduct[]> {
  return (await result(db.transaction("products").objectStore("products").getAll())) as StoredProduct[];
}

export async function markClipped(db: IDBDatabase, id: string, now: Date = new Date()): Promise<void> {
  const tx = db.transaction("products", "readwrite");
  const store = tx.objectStore("products");
  const p = (await result(store.get(id))) as StoredProduct | undefined;
  if (!p) {
    tx.abort();
    throw new Error(`unknown product ${id}`);
  }
  store.put({ ...p, clippedAt: now.toISOString() });
  await done(tx);
}

export async function putJob(db: IDBDatabase, job: Job): Promise<void> {
  const tx = db.transaction("jobs", "readwrite");
  tx.objectStore("jobs").put(job);
  await done(tx);
}
export const getJob = async (db: IDBDatabase, id: string): Promise<Job | undefined> =>
  (await result(db.transaction("jobs").objectStore("jobs").get(id))) as Job | undefined;
export const listJobs = async (db: IDBDatabase): Promise<Job[]> => (await result(db.transaction("jobs").objectStore("jobs").getAll())) as Job[];

export async function putVideo(db: IDBDatabase, video: VideoRecord): Promise<void> {
  const tx = db.transaction("videos", "readwrite");
  tx.objectStore("videos").put(video);
  await done(tx);
}
export const getVideo = async (db: IDBDatabase, id: string): Promise<VideoRecord | undefined> =>
  (await result(db.transaction("videos").objectStore("videos").get(id))) as VideoRecord | undefined;
