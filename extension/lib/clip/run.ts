import { getJob, listJobs, listProducts, putJob, putVideo } from "../db";
import { createGeminiChat, type InlineImage } from "../gemini/chat";
import { createGeminiClient, HttpError, isRateLimit, isRejection, type GeminiClient } from "../gemini/http";
import { createGeminiVideo, type GeminiVideo } from "../gemini/video";
import { fetchProductImages } from "../images";
import { planFull } from "../plan/planner";
import type { ProductInput } from "../plan/schema";
import type { Product } from "../research/shopee";
import { PLANNER_USD_ESTIMATE, estimate } from "./cost";
import { isClipJob, segmentsDone, totalCost, type ClipJob, type ClipProgress, type ClipResult } from "./job";

/** Tries per send when Gemini answers 429 (nothing was created); not retried further in this run. */
export const MAX_RATE_LIMIT_TRIES = 3;

export interface ClipDeps {
  db: IDBDatabase;
  /** Used only to build the header-only Gemini client; never written to the job. */
  apiKey: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  newId?: () => string;
  onProgress?: (p: ClipProgress) => void;
  intervalMs?: number;
  pollTimeoutMs?: number;
  /** First 429 backoff; doubles per retry. Default 1000. */
  retryBaseMs?: number;
}

export interface ClipOptions {
  seconds: number;
  /** Must be exactly true: the caller has shown the estimate and the user agreed to spend. */
  confirm: boolean;
}

export type RefusalCode = "not_confirmed" | "bad_length" | "no_key";
export class ClipRefusedError extends Error {
  constructor(readonly code: RefusalCode, message: string) {
    super(message);
    this.name = "ClipRefusedError";
  }
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Facts only: a missing field is left out, never guessed. */
export function toProductInput(p: Product): ProductInput {
  const facts: string[] = [];
  if (p.shopName) facts.push(`shop: ${p.shopName}`);
  if (p.priceBeforeTHB !== null) facts.push(`price before discount: ${p.priceBeforeTHB} THB`);
  if (p.rating !== null) facts.push(`rating: ${p.rating}`);
  if (p.sold !== null) facts.push(`sold: ${p.sold}`);
  return { title: p.title, price: p.priceTHB ?? "unknown", details: facts.join("; ") || "none" };
}

interface Ctx {
  deps: ClipDeps;
  client: GeminiClient;
  video: GeminiVideo;
  sleep: (ms: number) => Promise<void>;
  images: () => Promise<InlineImage[]>;
}

function makeCtx(deps: ClipDeps, images: () => Promise<InlineImage[]>): Ctx {
  const client = createGeminiClient({ apiKey: deps.apiKey, fetchImpl: deps.fetchImpl });
  return { deps, client, video: createGeminiVideo(client), sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), images };
}

async function save(c: Ctx, job: ClipJob, message?: string): Promise<void> {
  job.status = job.state;
  job.costUsd = totalCost(job);
  await putJob(c.deps.db, job);
  c.deps.onProgress?.({ jobId: job.id, state: job.state, segmentsDone: segmentsDone(job), segmentsTotal: job.segments.length, message });
}

async function result(c: Ctx, job: ClipJob, blob?: Blob): Promise<ClipResult> {
  return {
    jobId: job.id,
    state: job.state,
    seconds: job.seconds,
    ...(blob ? { blob } : {}),
    ...(job.state === "done" && job.plan ? { caption: job.plan.postCaption, hashtags: job.plan.hashtags } : {}),
    costUsd: job.costUsd,
    costEstimated: true,
    ...(job.reason ? { reason: job.reason } : {}),
  };
}

/** Sends segment k; true = id saved. false = the job was settled or paused (recorded, nothing lost). */
async function sendSegment(c: Ctx, job: ClipJob, k: number): Promise<boolean> {
  const seg = job.segments[k]!;
  const plan = job.plan!;
  seg.status = "submitting";
  await save(c, job, `segment ${k} submitting`);
  let first: InlineImage | undefined;
  if (k === 0) {
    try {
      first = (await c.images())[0];
    } catch (e) {
      // Nothing was sent yet.
      seg.status = "failed";
      job.state = "failed";
      job.reason = c.client.redact(`segment 0: ${errMsg(e)}`);
      await save(c, job, job.reason);
      return false;
    }
  }
  for (let tries = 1; ; tries++) {
    try {
      const prev = k > 0 ? job.segments[k - 1]!.interactionId! : undefined;
      seg.interactionId = prev === undefined ? await c.video.submit(plan.segments[0]!.videoPrompt, first!) : await c.video.extend(prev, plan.segments[k]!.videoPrompt);
      seg.status = "submitted";
      await save(c, job, `segment ${k} submitted`);
      return true;
    } catch (e) {
      if (isRateLimit(e)) {
        // 429: nothing was created. Back off; after the cap the job stays resumable.
        if (tries < MAX_RATE_LIMIT_TRIES) {
          await c.sleep((c.deps.retryBaseMs ?? 1000) * 2 ** (tries - 1));
          continue;
        }
        seg.status = "pending";
        job.reason = c.client.redact(`segment ${k}: rate limited (429) ${tries} times, resume later`);
        await save(c, job, job.reason);
        return false;
      }
      if (isRejection(e)) {
        seg.status = "failed";
        job.state = "failed";
        job.reason = c.client.redact(`segment ${k}: ${errMsg(e)}`);
      } else {
        // 5xx / network / timeout after the request left: Gemini may have accepted it. Never resend on a guess.
        job.state = "needs_reconcile";
        job.reason = c.client.redact(`segment ${k} send may have reached Gemini: ${errMsg(e)}`);
      }
      await save(c, job, job.reason);
      return false;
    }
  }
}

/** Drives a job from its saved state to done / failed / needs_reconcile, or pauses it (still "generating"). */
async function advance(c: Ctx, job: ClipJob): Promise<ClipResult> {
  job.state = "generating";
  delete job.reason;
  for (let k = 0; k < job.segments.length; k++) {
    const seg = job.segments[k]!;
    if (seg.status === "completed") continue;
    if (seg.status === "failed") {
      job.state = "failed";
      await save(c, job);
      return result(c, job);
    }
    if (seg.interactionId === undefined) {
      if (seg.status === "submitting") {
        // The previous run died between "submitting" and the id: the send may have gone out.
        job.state = "needs_reconcile";
        job.reason = `segment ${k}: a send was started but no interaction id was saved; check Gemini before resending`;
        await save(c, job, job.reason);
        return result(c, job);
      }
      if (!(await sendSegment(c, job, k))) return result(c, job);
    }
    const id = seg.interactionId!;
    try {
      const st = await c.video.poll(id, { intervalMs: c.deps.intervalMs, timeoutMs: c.deps.pollTimeoutMs, sleep: c.sleep });
      if (st.status !== "completed") {
        seg.status = "failed";
        job.state = "failed";
        job.reason = `segment ${k} (${id}) ${st.status}${st.error ? `: ${st.error}` : ""}`;
        await save(c, job, job.reason);
        return result(c, job);
      }
      seg.status = "completed";
      seg.costUsd = st.costUsd ?? 0;
      await save(c, job, `segment ${k} completed`);
    } catch (e) {
      job.reason = c.client.redact(`segment ${k} (${id}): ${errMsg(e)}`);
      // A refusal on the status GET (4xx) will not heal; anything else may still be running, so the ids stay and a rerun polls.
      if (e instanceof HttpError && isRejection(e)) {
        seg.status = "failed";
        job.state = "failed";
      }
      await save(c, job, job.reason);
      return result(c, job);
    }
  }
  const last = job.segments[job.segments.length - 1]!;
  let blob: Blob;
  try {
    blob = await c.video.fetchVideo(last.interactionId!);
  } catch (e) {
    job.reason = c.client.redact(`download: ${errMsg(e)}`);
    await save(c, job, job.reason);
    return result(c, job);
  }
  await putVideo(c.deps.db, { id: job.id, jobId: job.id, blob, createdAt: (c.deps.now?.() ?? new Date()).toISOString() });
  job.videoId = job.id;
  job.state = "done";
  await save(c, job, "done");
  return result(c, job, blob);
}

/**
 * Makes one clip. Refuses with 0 requests unless `confirm === true` and the length is 1..40 s.
 * Saves the job after every step, so a crash at any point can be resumed with resumeJobs without a second send.
 */
export async function runClip(product: Product, opts: ClipOptions, deps: ClipDeps): Promise<ClipResult> {
  if (opts.confirm !== true) throw new ClipRefusedError("not_confirmed", "clip not confirmed: show the estimate and ask the user first");
  const est = estimate(opts.seconds);
  if (!est.allowed) throw new ClipRefusedError("bad_length", est.reason ?? "length not allowed");
  if (!deps.apiKey) throw new ClipRefusedError("no_key", "no Gemini key set");

  const images = await fetchProductImages(product.images, deps.fetchImpl);
  const c = makeCtx(deps, async () => images);
  const job: ClipJob = {
    id: deps.newId?.() ?? crypto.randomUUID(),
    productId: product.id,
    itemId: product.itemId,
    status: "planning",
    createdAt: (deps.now?.() ?? new Date()).toISOString(),
    seconds: est.seconds,
    requestedSeconds: est.requestedSeconds,
    state: "planning",
    segments: Array.from({ length: est.segments }, () => ({ status: "pending" as const })),
    costUsd: 0,
    costEstimated: true,
  };
  await save(c, job, "planning");
  try {
    const { plan, costUsd } = await planFull(createGeminiChat(c.client), toProductInput(product), images, { segments: est.segments });
    job.plan = plan;
    job.plannerCostUsd = costUsd ?? PLANNER_USD_ESTIMATE;
  } catch (e) {
    // Nothing was spent on video yet; the user can start again.
    job.state = "failed";
    job.reason = c.client.redact(errMsg(e));
    await save(c, job, job.reason);
    return result(c, job);
  }
  return advance(c, job);
}

/** Picks up every job a closed or crashed panel left in "generating": polls saved ids, never resends a saved one. */
export async function resumeJobs(deps: ClipDeps): Promise<ClipResult[]> {
  const out: ClipResult[] = [];
  const c = makeCtx(deps, async () => []);
  for (const j of await listJobs(deps.db)) {
    if (!isClipJob(j)) continue;
    if (j.state === "planning") {
      j.state = "failed";
      j.reason = "interrupted while planning; nothing was sent to the video model, start again";
      await save(c, j, j.reason);
      out.push(await result(c, j));
    } else if (j.state === "generating") {
      // Only an unsent segment 0 needs the product pictures again.
      const ctx: Ctx = {
        ...c,
        images: async () => {
          const p = (await listProducts(deps.db)).find((x) => x.id === j.productId);
          if (!p) throw new Error(`product ${j.productId} not found`);
          return fetchProductImages(p.images, deps.fetchImpl);
        },
      };
      const fresh = (await getJob(deps.db, j.id)) as ClipJob;
      out.push(await advance(ctx, fresh));
    }
  }
  return out;
}
