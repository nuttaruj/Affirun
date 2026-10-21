import type { InlineImage } from "./chat";
import { pollUntilTerminal } from "../http/core";
import type { GeminiClient } from "./http";

export const OMNI_MODEL = "gemini-omni-1.1-flash";
export const OMNI_MAX_SECONDS = 40;
/** Rate card used when a response carries no usage: ~5,792 output tokens per second at $17.50 per million. */
export const OMNI_TOKENS_PER_SECOND = 5792;
export const OMNI_USD_PER_M_TOKENS = 17.5;
export const SEGMENT_SECONDS = 10;
const RESOLUTION = "720p";
const ASPECT = "9:16";
const TERMINAL = ["completed", "failed", "cancelled", "incomplete", "expired"];

export const estimateSeconds = (seconds: number) => (seconds * OMNI_TOKENS_PER_SECOND * OMNI_USD_PER_M_TOKENS) / 1e6;

interface VideoContent {
  type?: unknown;
  data?: unknown;
  uri?: unknown;
}
/** The Interactions response is only partly verified: every field is optional and read defensively. */
interface Interaction {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  steps?: { type?: unknown; content?: VideoContent[] }[];
  usage?: Record<string, unknown>;
  usageMetadata?: Record<string, unknown>;
}

function outputTokens(i: Interaction): number | null {
  const u = i.usage ?? i.usageMetadata;
  if (!u || typeof u !== "object") return null;
  for (const k of ["total_output_tokens", "output_tokens", "candidatesTokenCount", "candidates_token_count"]) {
    const v = u[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

function errorText(e: unknown): string | undefined {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const m = (e as { message?: unknown }).message;
    return typeof m === "string" ? m : JSON.stringify(e);
  }
  return undefined;
}

/** The last video in the model_output steps (an extended interaction returns the combined clip). */
export function findVideo(i: Interaction): { data?: string; uri?: string } | null {
  let found: { data?: string; uri?: string } | null = null;
  if (!Array.isArray(i.steps)) return null;
  for (const step of i.steps) {
    if (!step || step.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const c of step.content) {
      if (!c || c.type !== "video") continue;
      if (typeof c.data === "string" && c.data) found = { data: c.data };
      else if (typeof c.uri === "string" && c.uri) found = { uri: c.uri };
    }
  }
  return found;
}

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}
export interface PollResult {
  status: string;
  error?: string;
  /** Estimated: tokens x rate card or seconds x rate card; null when the job did not complete. */
  costUsd: number | null;
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface GeminiVideo {
  submit(prompt: string, image: InlineImage): Promise<string>;
  extend(prevId: string, prompt: string): Promise<string>;
  poll(id: string, o?: PollOptions): Promise<PollResult>;
  /** The finished clip of the interaction (the combined clip, for the last segment). */
  fetchVideo(id: string): Promise<Blob>;
}

export function createGeminiVideo(client: GeminiClient): GeminiVideo {
  const format = { type: "video", aspect_ratio: ASPECT, resolution: RESOLUTION };

  const send = async (body: Record<string, unknown>): Promise<string> => {
    const res = (await client.json<Interaction | null>("POST", "/interactions", body)) ?? {};
    if (typeof res.id !== "string" || !res.id) throw new Error("interactions response had no id");
    return res.id;
  };
  const fetchInteraction = async (id: string): Promise<Interaction> => (await client.json<Interaction | null>("GET", `/interactions/${encodeURIComponent(id)}`)) ?? {};

  return {
    submit: (prompt, image) =>
      send({
        model: OMNI_MODEL,
        input: [
          { type: "image", data: image.data, mime_type: image.mimeType },
          { type: "text", text: prompt },
        ],
        response_format: format,
        generation_config: { video_config: { task: "image_to_video" } },
        background: true,
        store: true,
      }),

    // Documented multi-turn shape (ai.google.dev/gemini-api/docs/omni, "Video extension"; blog.google Aug 27 2026): previous_interaction_id + a text
    // input. No video_config task: the live API answers 400 "previous_interaction_id is not allowed when video task is set". The format repeats the
    // first clip's, as the backend does (backend/test/gemini/gemini.test.ts "repeats the first clip's format"). ASSUMPTION: the docs show no place for
    // aspect_ratio on a chained call; it sits in response_format next to resolution, as in segment 0. A wrong field is a free 400 that salvage absorbs.
    extend: (prevId, prompt) =>
      send({
        model: OMNI_MODEL,
        previous_interaction_id: prevId,
        input: [{ type: "text", text: prompt }],
        response_format: format,
        background: true,
        store: true,
      }),

    async poll(id, o = {}) {
      const statusOf = (st: Interaction) => (typeof st.status === "string" ? st.status : "unknown");
      const st = await pollUntilTerminal({
        fetchStatus: () => fetchInteraction(id),
        isTerminal: (s) => TERMINAL.includes(statusOf(s)),
        statusOf,
        label: `video ${id}`,
        redact: client.redact,
        intervalMs: o.intervalMs ?? 10_000,
        timeoutMs: o.timeoutMs ?? 30 * 60_000,
        sleep: o.sleep,
      });
      const status = statusOf(st);
      const tokens = outputTokens(st);
      const costUsd = status !== "completed" ? null : tokens !== null ? (tokens * OMNI_USD_PER_M_TOKENS) / 1e6 : estimateSeconds(SEGMENT_SECONDS);
      const text = errorText(st.error);
      return { status, error: text === undefined ? undefined : client.redact(text), costUsd };
    },

    async fetchVideo(id) {
      const st = await fetchInteraction(id);
      const video = findVideo(st);
      if (!video) throw new Error(`interaction ${id} has no video in its model_output steps`);
      const bytes = video.data !== undefined ? base64ToBytes(video.data) : await client.bytesFromUri(video.uri!);
      if (bytes.length === 0) throw new Error(`interaction ${id} video is empty`);
      return new Blob([bytes as BlobPart], { type: "video/mp4" });
    },
  };
}
