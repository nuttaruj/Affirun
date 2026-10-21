import { pollUntilTerminal } from "../http/core";
import { MAX_CLIP_SECONDS } from "../plan/planner";
import type { OpenRouterClient } from "./http";

export const TERMINAL = ["completed", "failed", "cancelled", "expired"] as const;
export const ASPECT = "9:16";
export const PREFERRED_RESOLUTION = "720p";

export interface VideoModelInfo {
  id: string;
  name?: string;
  supported_resolutions?: string[];
  supported_durations?: number[];
  pricing_skus?: Record<string, string | number>;
  /** Catalog capability flag; only an explicit true counts as able to generate audio. */
  generate_audio?: boolean | string | number | null;
}

export interface VideoStatus {
  id: string;
  generation_id?: string;
  status: string;
  usage?: { cost?: unknown; is_byok?: boolean };
  error?: string | null;
}

/** A catalog entry from the wire: durations keep only finite numbers, skus must be an object. */
function normalizeModel(m: Record<string, unknown>): VideoModelInfo {
  const info = { ...m } as unknown as VideoModelInfo;
  if (Array.isArray(m.supported_durations)) info.supported_durations = m.supported_durations.filter((d): d is number => typeof d === "number" && Number.isFinite(d));
  else delete info.supported_durations;
  if (Array.isArray(m.supported_resolutions)) info.supported_resolutions = m.supported_resolutions.filter((r): r is string => typeof r === "string");
  else delete info.supported_resolutions;
  if (typeof m.pricing_skus !== "object" || m.pricing_skus === null || Array.isArray(m.pricing_skus)) delete info.pricing_skus;
  return info;
}

export async function listVideoModels(client: OpenRouterClient): Promise<VideoModelInfo[]> {
  const res = await client.json<{ data?: unknown } | null>("GET", "/videos/models");
  return (Array.isArray(res?.data) ? res.data : []).filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null && typeof (m as { id?: unknown }).id === "string").map(normalizeModel);
}

export const canGenerateAudio = (info: VideoModelInfo): boolean =>
  info.generate_audio === true || info.generate_audio === "true" || info.generate_audio === 1;

/** 720p when offered (or when the catalog lists none), else the first listed. */
export const pickResolution = (info: VideoModelInfo): string => {
  const r = info.supported_resolutions;
  return !r || r.length === 0 || r.includes(PREFERRED_RESOLUTION) ? PREFERRED_RESOLUTION : r[0]!;
};

/** Why a model/length cannot be used, or null when it can. Checked before any paid request. */
export function unsupportedReason(info: VideoModelInfo | undefined, model: string, duration: number): string | null {
  if (!info) return `model ${model} is not in /videos/models`;
  if (!canGenerateAudio(info)) return `${info.id} cannot generate audio (generate_audio is ${String(info.generate_audio)} in /videos/models)`;
  if (!info.supported_durations || info.supported_durations.length === 0) return `${info.id} lists no supported durations`;
  if (duration > MAX_CLIP_SECONDS) return `${info.id}: ${duration}s is over the ${MAX_CLIP_SECONDS}s maximum`;
  if (!info.supported_durations.includes(duration)) return `${info.id} does not support duration ${duration}s (supported: ${info.supported_durations.join(", ")})`;
  if (estimateCost(info, duration, pickResolution(info)) === null) return `${info.id} has no audio price for ${duration}s, cost unknown`;
  return null;
}

/**
 * USD estimate for a clip WITH audio from pricing_skus; null when no `duration_seconds_with_audio` rate exists
 * (unknown price → not selectable). `cents_per_*` keys are cents; others are USD.
 */
export function estimateCost(info: VideoModelInfo, duration: number, resolution: string): number | null {
  const skus = info.pricing_skus ?? {};
  // A blank string would coerce to 0 and underestimate; treat it as absent.
  const val = (k: string) => (k in skus && String(skus[k]).trim() !== "" ? Number(skus[k]) : NaN);
  const rate = [`duration_seconds_with_audio_${resolution}`, "duration_seconds_with_audio"].map(val).find(Number.isFinite);
  if (rate === undefined) return null;
  const imageKey = Object.keys(skus).find((k) => /image_input/.test(k));
  const image = imageKey && Number.isFinite(val(imageKey)) ? val(imageKey) / (imageKey.startsWith("cents_") ? 100 : 1) : 0;
  return rate * duration + image;
}

/** Models the user can pick: explicit audio flag, at least one duration, and a known price for at least one duration. */
export function selectableModels(catalog: VideoModelInfo[]): VideoModelInfo[] {
  return catalog.filter((m) => (m.supported_durations ?? []).some((d) => unsupportedReason(m, m.id, d) === null));
}

/** Durations of a model that pass every check. */
export const selectableDurations = (m: VideoModelInfo): number[] => (m.supported_durations ?? []).filter((d) => unsupportedReason(m, m.id, d) === null);

export interface SubmitParams {
  model: string;
  prompt: string;
  imageDataUri: string;
  duration: number;
}

/**
 * Re-checks the catalog entry (model, audio, duration, price) and throws before the POST if it fails: 0 POST.
 * An OpenRouter refusal propagates as HttpError — no fallback.
 */
export async function submitVideo(client: OpenRouterClient, p: SubmitParams, catalog?: VideoModelInfo[]): Promise<string> {
  const models = catalog ?? (await listVideoModels(client));
  const info = models.find((m) => m.id === p.model);
  const bad = unsupportedReason(info, p.model, p.duration);
  if (bad) throw new Error(bad);
  const res = await client.json<{ id?: unknown } | null>("POST", "/videos", {
    model: p.model,
    prompt: p.prompt,
    duration: p.duration,
    resolution: pickResolution(info!),
    aspect_ratio: ASPECT,
    generate_audio: true,
    frame_images: [{ type: "image_url", image_url: { url: p.imageDataUri }, frame_type: "first_frame" }],
  });
  if (typeof res?.id !== "string" || !res.id) throw new Error("video response had no id");
  return res.id;
}

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}
export interface PollResult {
  status: string;
  error?: string;
  /** usage.cost when the provider sent one; null otherwise. */
  costUsd: number | null;
}

/** Polls until a terminal status. Transient errors retry with backoff until the overall timeout, then throw. */
export async function pollVideo(client: OpenRouterClient, id: string, opts: PollOptions = {}): Promise<PollResult> {
  const st = await pollUntilTerminal({
    fetchStatus: async () => (await client.json<VideoStatus | null>("GET", `/videos/${encodeURIComponent(id)}`)) ?? ({ id, status: "unknown" } as VideoStatus),
    isTerminal: (s) => (TERMINAL as readonly string[]).includes(s.status),
    statusOf: (s) => s.status,
    label: `video ${id}`,
    redact: client.redact,
    intervalMs: opts.intervalMs ?? 30_000,
    timeoutMs: opts.timeoutMs ?? 30 * 60_000,
    sleep: opts.sleep,
  });
  const c = st.usage?.cost;
  return { status: st.status, error: st.error ? client.redact(String(st.error)) : undefined, costUsd: typeof c === "number" && Number.isFinite(c) ? c : null };
}

export async function downloadVideo(client: OpenRouterClient, id: string): Promise<Blob> {
  const bytes = await client.bytes(`/videos/${encodeURIComponent(id)}/content?index=0`);
  if (bytes.length === 0) throw new Error(`video ${id} content is empty`);
  return new Blob([bytes as BlobPart], { type: "video/mp4" });
}

export const toDataUri = (img: { mimeType: string; data: string }) => `data:${img.mimeType};base64,${img.data}`;
