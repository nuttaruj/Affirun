import type { InlineImage } from "../gemini/chat";
import type { GeminiClient } from "../gemini/http";
import { createGeminiVideo } from "../gemini/video";
import type { OpenRouterClient } from "../openrouter/http";
import { downloadVideo, estimateCost, listVideoModels, pickResolution, pollVideo, submitVideo, toDataUri, unsupportedReason, type VideoModelInfo } from "../openrouter/video";
import type { ClipJob } from "./job";

export interface PollArgs {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What the engine needs from a video provider; everything else (state machine, resume, billing guards) is shared. */
export interface Adapter {
  name: "Gemini" | "OpenRouter";
  redact(s: string): string;
  /** Runs before a segment is marked "submitting" (GET only). Non-null = do not send: fail the job or pause it. */
  preflight?(job: ClipJob): Promise<{ state: "failed" | "paused"; reason: string } | null>;
  /** One paid request; returns the provider's job id. Segment 0 gets the first image, later ones extend the previous id. */
  submit(job: ClipJob, k: number, first?: InlineImage): Promise<string>;
  poll(job: ClipJob, id: string, o: PollArgs): Promise<{ status: string; error?: string; costUsd: number | null }>;
  fetchVideo(id: string): Promise<Blob>;
}

/** Added in code to every segment but the last: the video model tends to close each clip with a remark or call to action of its own. */
export const NO_CLOSING_NOTE = "Speak only the given line. Do not add a closing remark or call to action.";

export function geminiAdapter(client: GeminiClient): Adapter {
  const video = createGeminiVideo(client);
  return {
    name: "Gemini",
    redact: client.redact,
    submit: (job, k, first) => {
      const segs = job.plan!.segments;
      const prompt = k < segs.length - 1 ? `${segs[k]!.videoPrompt} ${NO_CLOSING_NOTE}` : segs[k]!.videoPrompt;
      return k === 0 ? video.submit(prompt, first!) : video.extend(job.segments[k - 1]!.interactionId!, prompt);
    },
    poll: (_job, id, o) => video.poll(id, o),
    fetchVideo: (id) => video.fetchVideo(id),
  };
}

export function openRouterAdapter(client: OpenRouterClient): Adapter {
  let catalog: VideoModelInfo[] = [];
  return {
    name: "OpenRouter",
    redact: client.redact,
    async preflight(job) {
      try {
        catalog = await listVideoModels(client);
      } catch (e) {
        // A GET: nothing was sent. Pause; a resume tries again.
        return { state: "paused", reason: `catalog: ${e instanceof Error ? e.message : String(e)}` };
      }
      // OpenRouter has no extend: the length must be one of the model's supported_durations.
      const bad = unsupportedReason(catalog.find((m) => m.id === job.model), job.model ?? "?", job.seconds);
      return bad ? { state: "failed", reason: bad } : null;
    },
    submit: (job, _k, first) => submitVideo(client, { model: job.model!, prompt: job.plan!.segments[0]!.videoPrompt, imageDataUri: toDataUri(first!), duration: job.seconds }, catalog),
    async poll(job, id, o) {
      const st = await pollVideo(client, id, o);
      if (st.costUsd !== null || st.status !== "completed") return st;
      // No usage.cost on the answer: fall back to the catalog price (an estimate).
      const info = (await listVideoModels(client).catch(() => [])).find((m) => m.id === job.model);
      return { ...st, costUsd: info ? estimateCost(info, job.seconds, pickResolution(info)) : null };
    },
    fetchVideo: (id) => downloadVideo(client, id),
  };
}
