import { listJobs, type ClipDb } from "./db";
import { isClipJob } from "./job";

/**
 * When each product was last turned into a clip, from the jobs (the source of truth; it survives clearing products).
 * Latest done, non-dismissed job per product; its finish time is the date the raw clip was saved, else the job's createdAt.
 */
export async function clipCooldowns(db: ClipDb): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const j of await listJobs(db)) {
    if (!isClipJob(j) || j.dismissed || j.state !== "done") continue;
    const at = j.videoCreatedAt ?? j.createdAt;
    const prev = out.get(j.productId);
    if (prev === undefined || Date.parse(at) > Date.parse(prev)) out.set(j.productId, at);
  }
  return out;
}
