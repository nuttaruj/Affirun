import { getJob, listJobs, listProducts, putJob, putVideo, type ClipDb } from "./db";
import { GEMINI_PLANNER_MODELS, createGeminiChat, type GeminiChat, type InlineImage } from "../gemini/chat";
import { createGeminiClient } from "../gemini/http";
import { SEGMENT_SECONDS } from "../gemini/video";
import { HttpError, errMsg, isRateLimit, isRejection } from "../http/core";
import { noImages, type ImageSource } from "../images";
import { createOpenRouterChat } from "../openrouter/chat";
import { estimateOpenRouter } from "../openrouter/estimate";
import { createOpenRouterClient } from "../openrouter/http";
import { listVideoModels, selectableDurations } from "../openrouter/video";
import { PlanContentError, planFull } from "../plan/planner";
import { LEGACY_STYLE, type ResolvedStyle } from "../style/catalog";
import { styleProblem } from "../style/resolve";
import { ALL_MODELS_TRIED_TEXT, isPlannerRetryable, isSchemaRejection, plannerFailureText, withPlannerRetry } from "../plan/retry";
import { DEFAULT_MAX_THAI_CHARS_PER_SECOND } from "../plan/prompt";
import type { ProductInput } from "../plan/schema";
import type { Product } from "../research/shopee";
import { geminiAdapter, openRouterAdapter, type Adapter } from "./adapters";
import { PLANNER_USD_ESTIMATE, estimate } from "./cost";
import { UNFINISHED_STATES, isClipJob, segmentsDone, totalCost, type ClipJob, type ClipProgress, type ClipResult } from "./job";
import { RESUME_LOCK, itemLock, tryLock } from "./locks";

/** Tries per send when the provider answers 429 (nothing was created); not retried further in this run. */
export const MAX_RATE_LIMIT_TRIES = 3;
export const MAX_RECOVER_TRIES = 3;
export const STORAGE_FAILED_REASON = "บันทึกวิดีโอไม่สำเร็จ (พื้นที่เต็ม?)";
export const KEY_REJECTED_REASON = "key ไม่ถูกต้อง หมดสิทธิ์ หรือบัญชีไม่มีเครดิต — ตรวจแล้วกดทำต่อ";

export interface ClipDeps {
  db: ClipDb;
  /** Gemini key: used only to build the header-only client; never written to the job. */
  apiKey: string;
  fetchImpl?: typeof fetch;
  /** Product pictures for the first frame. Absent = none, and a clip stops before any paid request. */
  images?: ImageSource;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  newId?: () => string;
  onProgress?: (p: ClipProgress) => void;
  intervalMs?: number;
  pollTimeoutMs?: number;
  /** First 429 backoff; doubles per retry. Default 1000. */
  retryBaseMs?: number;
  /** Provider for NEW clips; default gemini. Saved jobs resume with their own provider. */
  provider?: "gemini" | "openrouter";
  /** Header-only OpenRouter key, never written to a job. */
  openrouterKey?: string;
  /** Asked right before every paid video request of a resume. A text = do not send: the job stays paused as saved (polls and downloads go on). */
  maySend?: (job: ClipJob) => Promise<string | null>;
  /** OpenRouter video model id for new clips. */
  openrouterModel?: string;
}

export interface ClipOptions {
  seconds: number;
  /** Must be exactly true: the caller has shown the estimate and the user agreed to spend. */
  confirm: boolean;
  /** The autopilot started it (see ClipJob.auto). */
  auto?: boolean;
  /** Already resolved by the caller (resolveStyle); runClip never draws. Absent = the old behavior (pov / friendly / no on-screen text). */
  style?: ResolvedStyle;
}

export type RefusalCode = "not_confirmed" | "bad_length" | "no_key" | "bad_model" | "busy" | "unfinished" | "bad_style";
export class ClipRefusedError extends Error {
  constructor(readonly code: RefusalCode, message: string) {
    super(message);
    this.name = "ClipRefusedError";
  }
}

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
  ad: Adapter;
  sleep: (ms: number) => Promise<void>;
  images: () => Promise<InlineImage[]>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function makeCtx(deps: ClipDeps, ad: Adapter, images: () => Promise<InlineImage[]>): Ctx {
  return { deps, ad, sleep: deps.sleep ?? defaultSleep, images };
}

const geminiClient = (deps: ClipDeps) => createGeminiClient({ apiKey: deps.apiKey, fetchImpl: deps.fetchImpl });
const openRouterClient = (deps: ClipDeps) => createOpenRouterClient({ apiKey: deps.openrouterKey ?? "", fetchImpl: deps.fetchImpl });

async function save(c: Pick<Ctx, "deps">, job: ClipJob, message?: string): Promise<void> {
  job.status = job.state;
  job.costUsd = totalCost(job);
  await putJob(c.deps.db, job);
  c.deps.onProgress?.({ jobId: job.id, state: job.state, segmentsDone: segmentsDone(job), segmentsTotal: job.segments.length, message });
}

/** After money was spent a storage error must not lose the in-memory state: the caller still gets the result and the cost. */
async function softSave(c: Pick<Ctx, "deps">, job: ClipJob, message?: string): Promise<void> {
  try {
    await save(c, job, message);
  } catch {
    job.costUsd = totalCost(job);
  }
}

function result(job: ClipJob, blob?: Blob): ClipResult {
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

/** Thai text for a 4xx: the status code, never the provider's raw body. */
const rejectedText = (provider: string, k: number, e: unknown) => `ช่วงที่ ${k + 1}: ${provider} ปฏิเสธคำขอ (HTTP ${e instanceof HttpError ? e.status : "4xx"})`;

/** Completed segments from the start, each with a saved id: the part of a job that was paid for and can be fetched. */
function completedPrefix(job: ClipJob): number {
  let n = 0;
  while (n < job.segments.length && job.segments[n]!.status === "completed" && job.segments[n]!.interactionId) n++;
  return n;
}

/**
 * Keeps the paid work of the first `n` segments: fetches that segment's clip (GET only), saves it, and settles the job as done with the shorter length.
 * Null (job left as it was) when the clip cannot be fetched or stored; a later recoverJobs tries again.
 */
async function salvage(c: Ctx, job: ClipJob, n: number): Promise<Blob | null> {
  const prev = { state: job.state, reason: job.reason, seconds: job.seconds, videoId: job.videoId, videoCreatedAt: job.videoCreatedAt };
  let blob: Blob;
  let finishedAt: string;
  try {
    blob = await c.ad.fetchVideo(job.segments[n - 1]!.interactionId!);
    // The clip's own finish time (never "now"): the cooldown reads this date.
    finishedAt = job.segments[n - 1]!.finishedAt ?? job.createdAt;
    await putVideo(c.deps.db, { id: job.id, jobId: job.id, blob, createdAt: finishedAt });
  } catch {
    return null;
  }
  const secs = n * SEGMENT_SECONDS;
  job.videoId = job.id;
  job.videoCreatedAt = finishedAt;
  job.state = "done";
  job.seconds = secs;
  job.reason = `${causeText(prev.reason)} · ได้คลิป ${secs} วินาที ${n === 1 ? "จากช่วงแรก" : `จาก ${n} ช่วงแรก`}`;
  try {
    await save(c, job, "done");
  } catch {
    // Not persisted: undo, so a later attempt starts from the saved failed job and the clip is not offered twice.
    Object.assign(job, prev);
    if (prev.videoId === undefined) delete job.videoId;
    if (prev.videoCreatedAt === undefined) delete job.videoCreatedAt;
    if (prev.reason === undefined) delete job.reason;
    return null;
  }
  return blob;
}

/** The original failure in Thai without a raw provider body (a job saved before the 4xx text was shortened may hold JSON). */
function causeText(reason: string | undefined): string {
  if (!reason) return "ต่อความยาวไม่สำเร็จ";
  if (!reason.includes("{")) return reason;
  const m = /HTTP (\d{3})/.exec(reason);
  return `ต่อความยาวไม่สำเร็จ${m ? ` (HTTP ${m[1]})` : ""}`;
}

/** Sends segment k; true = id saved. false = the job was settled or paused (recorded, nothing lost). `{rejected}` = the provider answered 4xx (job saved as failed). */
async function sendSegment(c: Ctx, job: ClipJob, k: number): Promise<boolean | { rejected: number }> {
  const seg = job.segments[k]!;
  const held = await c.deps.maySend?.(job);
  if (held) {
    // Nothing is written: the saved job is exactly what a later resume needs.
    job.reason = held;
    return false;
  }
  const pre = await c.ad.preflight?.(job);
  if (pre) {
    job.reason = c.ad.redact(pre.reason);
    if (pre.state === "failed") {
      seg.status = "failed";
      job.state = "failed";
    }
    await save(c, job, job.reason);
    return false;
  }
  seg.status = "submitting";
  await save(c, job, `segment ${k} submitting`);
  let first: InlineImage | undefined;
  if (k === 0) {
    try {
      first = (await c.images())[0];
      if (!first) throw new Error("no product image");
    } catch (e) {
      // Nothing was sent yet.
      seg.status = "failed";
      job.state = "failed";
      job.reason = c.ad.redact(`segment 0: ${errMsg(e)}`);
      await save(c, job, job.reason);
      return false;
    }
  }
  for (let tries = 1; ; tries++) {
    let id: string;
    try {
      id = await c.ad.submit(job, k, first);
    } catch (e) {
      if (isRateLimit(e)) {
        // 429: nothing was created. Back off; after the cap the job stays resumable.
        if (tries < MAX_RATE_LIMIT_TRIES) {
          await c.sleep((c.deps.retryBaseMs ?? 1000) * 2 ** (tries - 1));
          // The switch may have been turned off during the wait. The 429 created nothing, so the segment is simply still to send.
          const stop = await c.deps.maySend?.(job);
          if (!stop) continue;
          seg.status = "pending";
          job.reason = stop;
          await save(c, job, stop);
          return false;
        }
        seg.status = "pending";
        job.reason = c.ad.redact(`segment ${k}: rate limited (429) ${tries} times, resume later`);
        await save(c, job, job.reason);
        return false;
      }
      if (isRejection(e)) {
        seg.status = "failed";
        job.state = "failed";
        job.reason = c.ad.redact(rejectedText(c.ad.name, k, e));
        await save(c, job, job.reason);
        return { rejected: (e as HttpError).status };
      }
      // 5xx / network / timeout / an answer without an id: the provider may have accepted it. Never resend on a guess.
      job.state = "needs_reconcile";
      job.reason = c.ad.redact(`segment ${k} send may have reached ${c.ad.name}: ${errMsg(e)}`);
      await save(c, job, job.reason);
      return false;
    }
    seg.interactionId = id;
    seg.status = "submitted";
    await softSave(c, job, `segment ${k} submitted`);
    return true;
  }
}

/** Drives a job from its saved state to done / failed / needs_reconcile, or pauses it (still "generating"). A saved id is polled, never resent. */
async function advance(c: Ctx, job: ClipJob): Promise<ClipResult> {
  job.state = "generating";
  delete job.reason;
  for (let k = 0; k < job.segments.length; k++) {
    const seg = job.segments[k]!;
    if (seg.status === "completed") continue;
    if (seg.status === "failed") {
      job.state = "failed";
      await softSave(c, job);
      return result(job);
    }
    if (seg.interactionId === undefined) {
      if (seg.status === "submitting") {
        // The previous run died between "submitting" and the id: the send may have gone out.
        job.state = "needs_reconcile";
        job.reason = `segment ${k}: a send was started but no id was saved; check ${c.ad.name} before resending`;
        await save(c, job, job.reason);
        return result(job);
      }
      const sent = await sendSegment(c, job, k);
      if (sent !== true) {
        // A later segment the provider refused (4xx): the earlier ones are paid for, so keep them as a shorter clip.
        if (typeof sent === "object" && k > 0) {
          const blob = await salvage(c, job, k);
          if (blob) return result(job, blob);
        }
        return result(job);
      }
    }
    const id = seg.interactionId!;
    try {
      const st = await c.ad.poll(job, id, { intervalMs: c.deps.intervalMs, timeoutMs: c.deps.pollTimeoutMs, sleep: c.sleep });
      if (st.status !== "completed") {
        seg.status = "failed";
        job.state = "failed";
        job.reason = c.ad.redact(`segment ${k} (${id}) ${st.status}${st.error ? `: ${st.error}` : ""}`);
        await softSave(c, job, job.reason);
        return result(job);
      }
      seg.status = "completed";
      // A finished clip was billed: with no price in the answer it counts at the estimate, never at zero.
      seg.costUsd = st.costUsd ?? Math.max(0, (job.estimateUsd ?? 0) - PLANNER_USD_ESTIMATE) / job.segments.length;
      seg.finishedAt = (c.deps.now?.() ?? new Date()).toISOString();
      await softSave(c, job, `segment ${k} completed`);
    } catch (e) {
      job.reason = c.ad.redact(`segment ${k} (${id}): ${errMsg(e)}`);
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
        // The key was refused on the status GET: the paid job may still be running, so pause (ids kept) until the key is fixed.
        job.reason = KEY_REJECTED_REASON;
      } else if (isRejection(e)) {
        // Any other 4xx will not heal; anything else may still be running, so the ids stay and a rerun polls.
        seg.status = "failed";
        job.state = "failed";
        job.reason = c.ad.redact(rejectedText(c.ad.name, k, e));
      }
      await softSave(c, job, job.reason);
      return result(job);
    }
  }
  const last = job.segments[job.segments.length - 1]!;
  let blob: Blob;
  try {
    blob = await c.ad.fetchVideo(last.interactionId!);
  } catch (e) {
    job.reason = c.ad.redact(`download: ${errMsg(e)}`);
    await softSave(c, job, job.reason);
    return result(job);
  }
  const savedAt = (c.deps.now?.() ?? new Date()).toISOString();
  try {
    await putVideo(c.deps.db, { id: job.id, jobId: job.id, blob, createdAt: savedAt });
  } catch {
    // The video was paid for but cannot be kept: ids and cost stay, and a resume downloads and saves it again without regenerating.
    job.state = "download_failed";
    job.reason = STORAGE_FAILED_REASON;
    await softSave(c, job, job.reason);
    return result(job);
  }
  job.videoId = job.id;
  job.videoCreatedAt = savedAt;
  job.state = "done";
  await softSave(c, job, "done");
  return result(job, blob);
}

interface NewJob {
  seconds: number;
  requestedSeconds: number;
  segments: number;
  estimateUsd: number;
  auto?: boolean;
  provider?: "openrouter";
  model?: string;
}

/** Saves a "planning" job, plans (transient errors retried; nothing is spent on video yet if that fails), then advances it. */
async function startJob(c: Ctx, product: Product, images: InlineImage[], n: NewJob, chat: GeminiChat, style: ResolvedStyle, maxThaiCharsPerSecond?: number, models?: readonly string[]): Promise<ClipResult> {
  const job: ClipJob = {
    id: c.deps.newId?.() ?? crypto.randomUUID(),
    productId: product.id,
    itemId: product.itemId,
    status: "planning",
    createdAt: (c.deps.now?.() ?? new Date()).toISOString(),
    seconds: n.seconds,
    requestedSeconds: n.requestedSeconds,
    state: "planning",
    segments: Array.from({ length: n.segments }, () => ({ status: "pending" as const })),
    costUsd: 0,
    costEstimated: true,
    estimateUsd: n.estimateUsd,
    ...(n.auto ? { auto: true as const } : {}),
    style,
    ...(n.provider ? { provider: n.provider, model: n.model } : {}),
  };
  await save(c, job, "planning");
  const providerName = n.provider === "openrouter" ? "OpenRouter" : "Gemini";
  // The planner models in order (OpenRouter has one: undefined = its own fixed model). `at` is the one in use.
  const ladder: (string | undefined)[] = models?.length ? [...models] : [undefined];
  let at = 0;
  let exhausted = false;
  const progress = (notice: string) => c.deps.onProgress?.({ jobId: job.id, state: "planning", segmentsDone: 0, segmentsTotal: job.segments.length, notice });
  try {
    // The calls that may be retried: they run before any video POST and a failed planner call is not billed.
    const planOn = (model: string | undefined, feedback?: string) =>
      withPlannerRetry(
        () => planFull(chat, toProductInput(product), images, { segments: n.segments, style, ...(model ? { model } : {}), ...(feedback ? { feedback } : {}), ...(maxThaiCharsPerSecond ? { maxThaiCharsPerSecond } : {}) }),
        { sleep: c.sleep, onRetry: (attempt, max) => progress(`${providerName} ไม่ว่างชั่วคราว กำลังลองใหม่ (${attempt}/${max})…`) },
      );
    // A model is left only when its own retries are used up or it refuses the schema; each next model gets its own full retry cycle.
    // Never on a timeout, a quota 429, another 4xx or a content failure: those end the round (or re-plan) on the same model.
    const planFirst = async () => {
      for (;;) {
        try {
          return await planOn(ladder[at]);
        } catch (e) {
          const why = isSchemaRejection(e) ? "schema" : isPlannerRetryable(e) ? "busy" : undefined;
          if (!why) throw e;
          const next = ladder[at + 1];
          if (next === undefined) {
            exhausted = ladder.length > 1;
            throw e;
          }
          (job.plannerSkipped ??= []).push({ model: ladder[at]!, why });
          progress(why === "busy" ? `${providerName} ไม่ว่าง สลับไปใช้รุ่นสำรอง (${next})…` : `${providerName} รุ่น ${ladder[at]} ใช้รูปแบบคำตอบนี้ไม่ได้ สลับไปใช้รุ่นสำรอง (${next})…`);
          at++;
        }
      }
    };
    let planned;
    try {
      planned = await planFirst();
    } catch (e) {
      // Banned word / Latin letters / pronunciation table / narration length / character text: one re-plan only (apart from the transient retry above); a second failure ends the job before any video POST.
      if (!(e instanceof PlanContentError)) throw e;
      // The rejected call was billed too. The re-plan stays on the model that produced the rejected plan.
      job.plannerCostUsd = e.costUsd ?? PLANNER_USD_ESTIMATE;
      if (ladder[at]) job.plannerModel = ladder[at];
      planned = await planOn(ladder[at], e.feedback);
      planned.costUsd = (planned.costUsd ?? PLANNER_USD_ESTIMATE) + job.plannerCostUsd;
    }
    job.plan = planned.plan;
    job.plannerCostUsd = planned.costUsd ?? PLANNER_USD_ESTIMATE;
    if (ladder[at]) job.plannerModel = ladder[at];
  } catch (e) {
    // A second content rejection: both planner calls were billed.
    if (e instanceof PlanContentError) job.plannerCostUsd = (job.plannerCostUsd ?? 0) + (e.costUsd ?? PLANNER_USD_ESTIMATE);
    job.state = "failed";
    const text = e instanceof PlanContentError ? e.reason : (plannerFailureText(e, providerName) ?? errMsg(e));
    job.reason = c.ad.redact(exhausted ? `${text} (${ALL_MODELS_TRIED_TEXT})` : text);
    await save(c, job, job.reason);
    return result(job);
  }
  return advance(c, job);
}

async function runGemini(product: Product, opts: ClipOptions, deps: ClipDeps): Promise<ClipResult> {
  const est = estimate(opts.seconds);
  if (!est.allowed) throw new ClipRefusedError("bad_length", est.reason ?? "length not allowed");
  if (!deps.apiKey) throw new ClipRefusedError("no_key", "no Gemini key set");
  const images = await (deps.images ?? noImages)(product.images);
  const client = geminiClient(deps);
  const c = makeCtx(deps, geminiAdapter(client), async () => images);
  return startJob(c, product, images, { seconds: est.seconds, requestedSeconds: est.requestedSeconds, segments: est.segments, estimateUsd: est.usd, auto: opts.auto }, createGeminiChat(client), opts.style ?? LEGACY_STYLE, undefined, GEMINI_PLANNER_MODELS);
}

async function runOpenRouter(product: Product, opts: ClipOptions, deps: ClipDeps): Promise<ClipResult> {
  if (!deps.openrouterKey) throw new ClipRefusedError("no_key", "no OpenRouter key set");
  const model = deps.openrouterModel ?? "";
  const client = openRouterClient(deps);
  // GET only: the catalog decides whether this model and length may be used before anything is posted.
  const info = (await listVideoModels(client)).find((m) => m.id === model);
  const est = estimateOpenRouter(info, opts.seconds);
  if (!est.allowed) {
    const modelOk = info !== undefined && selectableDurations(info).length > 0;
    throw new ClipRefusedError(modelOk ? "bad_length" : "bad_model", est.reason ?? "not allowed");
  }
  const images = await (deps.images ?? noImages)(product.images);
  const c = makeCtx(deps, openRouterAdapter(client), async () => images);
  // The planner's narration budget scales with the real length (planFull assumes a 10 s base).
  return startJob(c, product, images, { seconds: est.seconds, requestedSeconds: est.requestedSeconds, segments: 1, estimateUsd: est.usd, auto: opts.auto, provider: "openrouter", model }, createOpenRouterChat(client), opts.style ?? LEGACY_STYLE, (DEFAULT_MAX_THAI_CHARS_PER_SECOND * est.seconds) / 10);
}

/**
 * Makes one clip. Refuses with 0 requests unless `confirm === true` and the length is allowed.
 * Holds the item's cross-window lock for the whole run, so a second panel cannot send the same item twice.
 * Saves the job after every step, so a crash at any point can be resumed with resumeJobs without a second send.
 */
export async function runClip(product: Product, opts: ClipOptions, deps: ClipDeps): Promise<ClipResult> {
  if (opts.confirm !== true) throw new ClipRefusedError("not_confirmed", "clip not confirmed: show the estimate and ask the user first");
  // A style with an unknown id or an unresolved "random" is a caller bug: refuse before any lock, read or request.
  const bad = opts.style === undefined ? null : styleProblem(opts.style);
  if (bad) throw new ClipRefusedError("bad_style", `สไตล์ใช้ไม่ได้: ${bad}`);
  const run = async () => {
    // Inside the item lock: any window's unfinished job for this item (paused, interrupted, awaiting download or reconcile) blocks a new paid job.
    const open = (await listJobs(deps.db)).find((j) => isClipJob(j) && j.itemId === product.itemId && !j.dismissed && ["planning", "generating", "download_failed", "needs_reconcile"].includes(j.state));
    if (open) throw new ClipRefusedError("unfinished", "this item has an unfinished clip: resume or delete it first");
    return deps.provider === "openrouter" ? runOpenRouter(product, opts, deps) : runGemini(product, opts, deps);
  };
  const r = await tryLock(itemLock(product.itemId), run);
  if (!r.ran) throw new ClipRefusedError("busy", "this item is already being made in another window");
  return r.value;
}

const providerOf = (j: ClipJob) => (j.provider === "openrouter" ? "OpenRouter" : "Gemini");

/** Not saved: the job stays exactly as stored; the panel shows why it did not continue. */
const untouched = (j: ClipJob, reason: string): ClipResult => ({ jobId: j.id, state: "generating", seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason });

/**
 * Picks up every job a closed or crashed panel left in "generating": polls saved ids, never resends a saved one.
 * One resume at a time across windows; each job also needs its item lock, so a job another window is running is left alone.
 * A job whose provider key is missing is left untouched (a rejected status GET must not mark a paid job failed).
 */
export async function resumeJobs(deps: ClipDeps): Promise<ClipResult[]> {
  const all = await tryLock(RESUME_LOCK, async () => {
    const out: ClipResult[] = [];
    for (const j of await listJobs(deps.db)) {
      if (!isClipJob(j) || j.dismissed || !UNFINISHED_STATES.has(j.state)) continue;
      const orJob = j.provider === "openrouter";
      if (j.state !== "planning" && !(orJob ? deps.openrouterKey : deps.apiKey)) {
        out.push(untouched(j, `ต้องใส่ key ของ ${providerOf(j)} เพื่อทำต่อ`));
        continue;
      }
      const one = await tryLock(itemLock(j.itemId), async (): Promise<ClipResult | null> => {
        // Read inside the lock: another window may have settled it since the list was taken.
        const fresh = (await getJob(deps.db, j.id)) as ClipJob | undefined;
        if (!fresh) return null;
        const images = async () => {
          const p = (await listProducts(deps.db)).find((x) => x.id === fresh.productId);
          if (!p) throw new Error(`product ${fresh.productId} not found`);
          return (deps.images ?? noImages)(p.images);
        };
        const c = makeCtx(deps, orJob ? openRouterAdapter(openRouterClient(deps)) : geminiAdapter(geminiClient(deps)), images);
        if (fresh.state === "planning") {
          fresh.state = "failed";
          fresh.reason = "interrupted while planning; nothing was sent to the video model, start again";
          await save(c, fresh, fresh.reason);
          return result(fresh);
        }
        return fresh.state === "generating" || fresh.state === "download_failed" ? advance(c, fresh) : null;
      });
      if (!one.ran) out.push(untouched(j, "กำลังทำงานอยู่ในหน้าต่างอื่น"));
      else if (one.value) out.push(one.value);
    }
    return out;
  });
  return all.ran ? all.value : [];
}

/**
 * Free recovery for a failed Gemini job whose first segments finished: fetches the last finished segment's clip with GET only
 * (never a POST), saves it and settles the job as done with the shorter length. Covers jobs that failed before salvage existed.
 * Only the latest non-dismissed job of each product is considered. A job whose key is missing, or whose clip cannot be fetched, is left failed;
 * each attempt is counted in `recoverTries` and after MAX_RECOVER_TRIES the job stops being tried.
 */
export async function recoverJobs(deps: ClipDeps): Promise<ClipResult[]> {
  if (!deps.apiKey) return [];
  const all = await tryLock(RESUME_LOCK, async () => {
    const out: ClipResult[] = [];
    const latest = new Map<string, ClipJob>();
    for (const j of await listJobs(deps.db)) {
      if (!isClipJob(j) || j.dismissed) continue;
      const cur = latest.get(j.productId);
      if (!cur || j.createdAt.localeCompare(cur.createdAt) > 0) latest.set(j.productId, j);
    }
    for (const j of latest.values()) {
      if (j.state !== "failed" || j.videoId || j.provider === "openrouter" || completedPrefix(j) === 0 || (j.recoverTries ?? 0) >= MAX_RECOVER_TRIES) continue;
      const one = await tryLock(itemLock(j.itemId), async (): Promise<ClipResult | null> => {
        const fresh = (await getJob(deps.db, j.id)) as ClipJob | undefined;
        if (!fresh || !isClipJob(fresh)) return null;
        const n = completedPrefix(fresh);
        if (fresh.state !== "failed" || fresh.dismissed || fresh.videoId || n === 0 || (fresh.recoverTries ?? 0) >= MAX_RECOVER_TRIES) return null;
        const c = makeCtx(deps, geminiAdapter(geminiClient(deps)), async () => []);
        // Count the attempt before the GET, so a crash or a failing fetch cannot loop for ever.
        fresh.recoverTries = (fresh.recoverTries ?? 0) + 1;
        try {
          await save(c, fresh);
        } catch {
          return null;
        }
        const blob = await salvage(c, fresh, n);
        if (blob) return result(fresh, blob);
        if (fresh.recoverTries >= MAX_RECOVER_TRIES) {
          fresh.reason = "ดึงคลิปไม่สำเร็จ";
          await softSave(c, fresh, fresh.reason);
        }
        return null;
      });
      if (one.ran && one.value) out.push(one.value);
    }
    return out;
  });
  return all.ran ? all.value : [];
}
