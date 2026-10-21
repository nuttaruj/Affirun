import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { costOf, type AttemptLog, type Cost } from "../cost.js";
import { HttpError, isRejection, type OpenRouterClient } from "./http.js";

export const TERMINAL = ["completed", "failed", "cancelled", "expired"] as const;

export interface VideoModelInfo {
  id: string;
  supported_resolutions?: string[];
  supported_durations?: number[];
  pricing_skus?: Record<string, string | number>;
  /** Catalog capability flag; only an explicit true counts as able to generate audio. */
  generate_audio?: boolean | string | number;
}

export interface SubmitParams {
  model: string;
  prompt: string;
  imageDataUri: string;
  duration: number;
  resolution: string;
  aspectRatio: "9:16";
  /** Default false: the compose pipeline adds its own voice. */
  generateAudio?: boolean;
}

export interface VideoStatus {
  id: string;
  generation_id?: string;
  status: string;
  unsigned_urls?: string[];
  usage?: { cost?: number; is_byok?: boolean };
  error?: string | null;
}

export async function listVideoModels(client: OpenRouterClient): Promise<VideoModelInfo[]> {
  const res = await client.json<{ data: VideoModelInfo[] }>("GET", "/videos/models");
  return res.data;
}

/** Throws before any paid request when the model does not offer this duration/resolution. */
export function assertSupported(
  info: VideoModelInfo | undefined,
  model: string,
  duration: number,
  resolution: string,
): VideoModelInfo {
  if (!info) throw new Error(`model ${model} is not in /videos/models`);
  if (info.supported_durations && !info.supported_durations.includes(duration)) {
    throw new Error(
      `${model} does not support duration ${duration}s (supported: ${info.supported_durations.join(", ")})`,
    );
  }
  if (info.supported_resolutions && !info.supported_resolutions.includes(resolution)) {
    throw new Error(
      `${model} does not support resolution ${resolution} (supported: ${info.supported_resolutions.join(", ")})`,
    );
  }
  return info;
}

export const canGenerateAudio = (info: VideoModelInfo): boolean =>
  info.generate_audio === true || info.generate_audio === "true" || info.generate_audio === 1;

/** Throws before any paid request when the model's catalog entry does not offer audio generation. */
export function assertAudioCapable(info: VideoModelInfo): VideoModelInfo {
  if (!canGenerateAudio(info)) throw new Error(`${info.id} cannot generate audio (generate_audio is ${String(info.generate_audio)} in /videos/models)`);
  return info;
}

export function mimeFromMagic(b: Buffer): string {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  throw new Error("unsupported image format (expected jpeg, png or webp by magic bytes)");
}

export async function imageToDataUri(path: string): Promise<string> {
  const buf = await readFile(path);
  return `data:${mimeFromMagic(buf)};base64,${buf.toString("base64")}`;
}

/**
 * Validates against /videos/models, logs intent, POSTs, logs the provider job id.
 * An OpenRouter rejection propagates verbatim (HttpError) — no fallback.
 */
export async function submitVideo(
  client: OpenRouterClient,
  p: SubmitParams,
  log?: AttemptLog,
): Promise<string> {
  const models = await listVideoModels(client);
  const info = assertSupported(models.find((m) => m.id === p.model), p.model, p.duration, p.resolution);
  if (p.generateAudio) assertAudioCapable(info);

  log?.append({
    type: "intent",
    model: p.model,
    inputHash: createHash("sha256").update(p.imageDataUri).update("\0").update(p.prompt).digest("hex"),
  });
  let res: { id: string };
  try {
    res = await client.json<{ id: string }>("POST", "/videos", {
      model: p.model,
      prompt: p.prompt,
      duration: p.duration,
      resolution: p.resolution,
      aspect_ratio: p.aspectRatio,
      generate_audio: p.generateAudio === true,
      frame_images: [{ type: "image_url", image_url: { url: p.imageDataUri }, frame_type: "first_frame" }],
    });
  } catch (e) {
    // A refusal created nothing (cost 0); a network error or 5xx may have been billed (unknown).
    log?.append({ type: "result", status: "failed", cost: isRejection(e) ? 0 : "unknown", error: errMsg(e) });
    throw e;
  }
  log?.append({ type: "submitted", providerJobId: res.id });
  return res.id;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Errors worth retrying while a paid job may still be running: network, timeout, 408, 429, 5xx. */
const isTransient = (e: unknown) => !(e instanceof HttpError) || e.status === 408 || e.status === 429 || e.status >= 500;

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: AttemptLog;
}

/**
 * Polls until a terminal status; records status + usage.cost ("unknown" if absent).
 * Transient errors (network, timeout, 429, 5xx) are retried with backoff until the overall timeout;
 * giving up logs a `result` with status "unknown" because the paid job may still be running.
 */
export async function pollVideo(
  client: OpenRouterClient,
  id: string,
  opts: PollOptions = {},
): Promise<VideoStatus & { cost: Cost }> {
  const interval = opts.intervalMs ?? 30000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeout = opts.timeoutMs ?? 30 * 60_000;
  const start = Date.now();
  // Slept time counts as elapsed even when `sleep` is injected, so the timeout always ends the loop.
  let slept = 0;
  const elapsed = () => Math.max(Date.now() - start, slept);
  const wait = async (ms: number) => {
    slept += ms;
    await sleep(ms);
  };
  const giveUp = (message: string): never => {
    opts.log?.append({ type: "result", status: "unknown", cost: "unknown", error: message });
    throw new Error(message);
  };
  let errors = 0;
  for (;;) {
    let st: VideoStatus;
    try {
      st = await client.json<VideoStatus>("GET", `/videos/${encodeURIComponent(id)}`);
      errors = 0;
    } catch (e) {
      if (!isTransient(e)) {
        opts.log?.append({ type: "result", status: "unknown", cost: "unknown", error: errMsg(e) });
        throw e;
      }
      const delay = Math.min(Math.max(interval, 1000) * 2 ** errors, 60_000);
      errors++;
      if (elapsed() + delay > timeout) giveUp(`video ${id} poll kept failing until timeout: ${errMsg(e)}`);
      await wait(delay);
      continue;
    }
    if ((TERMINAL as readonly string[]).includes(st.status)) {
      const cost = costOf(st.usage);
      opts.log?.append({
        type: "result",
        status: st.status,
        cost,
        isByok: st.usage?.is_byok,
        error: st.error ?? undefined,
      });
      return { ...st, cost };
    }
    if (elapsed() + interval > timeout) giveUp(`video ${id} still ${st.status} after timeout`);
    await wait(interval);
  }
}

/** On failure appends a `result` (failed; the cost already seen at poll time, else "unknown") and rethrows. */
export async function downloadVideo(
  client: OpenRouterClient,
  id: string,
  outPath: string,
  opts: { log?: AttemptLog; cost?: Cost } = {},
): Promise<void> {
  try {
    const bytes = await client.bytes(`/videos/${encodeURIComponent(id)}/content?index=0`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, bytes);
  } catch (e) {
    opts.log?.append({ type: "result", status: "failed", cost: opts.cost ?? "unknown", error: `download: ${errMsg(e)}` });
    throw e;
  }
}

/**
 * USD estimate from pricing_skus; null when no per-second rate is recognised
 * (e.g. token-priced models). `cents_per_*` keys are cents; others are USD.
 * Without `audio` we send generate_audio:false, so `_without_audio` rates apply.
 * With `audio`, only a `duration_seconds_with_audio` sku counts; without one the price is unknown (null).
 */
export function estimateCost(
  info: VideoModelInfo,
  duration: number,
  resolution: string,
  opts: { audio?: boolean } = {},
): number | null {
  const skus = info.pricing_skus ?? {};
  // A blank string would coerce to 0 and underestimate; treat it as absent.
  const val = (k: string) => (k in skus && String(skus[k]).trim() !== "" ? Number(skus[k]) : NaN);
  const first = (bases: string[], sfx: string) => bases.map((b) => val(b + sfx)).find(Number.isFinite);
  let rate = NaN;
  for (const sfx of [`_${resolution}`, ""]) {
    if (opts.audio) {
      const a = first(["duration_seconds_with_audio"], sfx);
      if (a !== undefined) { rate = a; break; }
      continue;
    }
    const cents = val(`cents_per_video_output_second${sfx}`) / 100;
    if (Number.isFinite(cents)) { rate = cents; break; }
    const usd = first(["image_to_video_duration_seconds", "duration_seconds_without_audio", "duration_seconds"], sfx);
    if (usd !== undefined) { rate = usd; break; }
  }
  if (!Number.isFinite(rate)) return null;
  const imageKey = Object.keys(skus).find((k) => /image_input/.test(k));
  const image = imageKey && Number.isFinite(val(imageKey)) ? val(imageKey) / (imageKey.startsWith("cents_") ? 100 : 1) : 0;
  return rate * duration + image;
}

export function isTokenPriced(info: VideoModelInfo): boolean {
  return "video_tokens" in (info.pricing_skus ?? {});
}
