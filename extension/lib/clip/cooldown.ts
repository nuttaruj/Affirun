import { getVideo, listJobs } from "../db";
import { isClipJob } from "./job";

/**
 * When each product was last turned into a clip, from the jobs store (the source of truth; it survives clearing products).
 * Latest done, non-dismissed job per product; its finish time is the saved video's createdAt, else the job's createdAt.
 */
export async function clipCooldowns(db: IDBDatabase): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const j of await listJobs(db)) {
    if (!isClipJob(j) || j.dismissed || j.state !== "done") continue;
    const at = (await getVideo(db, j.videoId ?? j.id))?.createdAt ?? j.createdAt;
    const prev = out.get(j.productId);
    if (prev === undefined || Date.parse(at) > Date.parse(prev)) out.set(j.productId, at);
  }
  return out;
}

/** Ranking input: `clippedAt` comes from the jobs map only, never from the products cache. */
export const withCooldown = <T extends { id: string }>(products: T[], cooldowns: Map<string, string>): Array<T & { clippedAt: string | null }> =>
  products.map((p) => ({ ...p, clippedAt: cooldowns.get(p.id) ?? null }));
