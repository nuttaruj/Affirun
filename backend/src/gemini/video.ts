import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AttemptLog, Cost } from "../cost.js";
import { HttpError, isRejection } from "../openrouter/http.js";
import type { VideoPollOptions, VideoProvider, VideoRequest, VideoResult } from "../providers/types.js";
import { DEFAULT_BASE_SECONDS, DEFAULT_EXTEND_SECONDS } from "../plan/planner.js";
import { errMsg, parseDataUri } from "../util.js";
import type { GeminiClient } from "./http.js";

export const OMNI_MODEL = "gemini-omni-1.1-flash";
/** Omni cannot build a clip longer than this, extensions included. */
export const OMNI_MAX_SECONDS = 40;
/** Rate card used when a response carries no usage: ~5,792 output tokens per second at $17.50 per million (~$0.10/s @ 720p). */
export const OMNI_TOKENS_PER_SECOND = 5792;
export const OMNI_USD_PER_M_TOKENS = 17.5;
const DEFAULT_RESOLUTION = "720p";

const TERMINAL = ["completed", "failed", "cancelled", "incomplete", "expired"];

interface VideoContent {
  type?: unknown;
  data?: unknown;
  uri?: unknown;
}

/** The Interactions response shape is only partly verified: every field is optional and read defensively. */
interface Interaction {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  steps?: { type?: unknown; content?: VideoContent[] }[];
  usage?: Record<string, unknown>;
  usageMetadata?: Record<string, unknown>;
}

export const estimateSeconds = (seconds: number) => (seconds * OMNI_TOKENS_PER_SECOND * OMNI_USD_PER_M_TOKENS) / 1e6;

/** Output tokens from whichever usage field the response carries; null when none. */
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
    if (typeof m === "string") return m;
    return JSON.stringify(e);
  }
  return undefined;
}

/** The last video in the model_output steps (an extended interaction returns the combined clip). */
function findVideo(i: Interaction): { data?: string; uri?: string } | null {
  let found: { data?: string; uri?: string } | null = null;
  for (const step of i.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const c of step.content ?? []) {
      if (c.type !== "video") continue;
      if (typeof c.data === "string" && c.data) found = { data: c.data };
      else if (typeof c.uri === "string" && c.uri) found = { uri: c.uri };
    }
  }
  return found;
}

const isTransient = (e: unknown) => !(e instanceof HttpError) || e.status === 408 || e.status === 429 || e.status >= 500;

export interface GeminiVideoOptions {
  /** Seconds the first clip / one extension is assumed to last, for the cost estimate of a job this process did not submit. */
  baseSeconds?: number;
  extendSeconds?: number;
}

export function createGeminiVideo(client: GeminiClient, opts: GeminiVideoOptions = {}): VideoProvider {
  const extendSeconds = opts.extendSeconds ?? DEFAULT_EXTEND_SECONDS;
  // A job from an earlier process has no recorded length: assume the longer step (the safer, higher estimate).
  const unknownSeconds = Math.max(opts.baseSeconds ?? DEFAULT_BASE_SECONDS, extendSeconds);
  // What a job was asked for: its cost estimate and the format an extension repeats. Lost across processes; the defaults then apply.
  const meta = new Map<string, { seconds: number; resolution: string; aspectRatio: string }>();

  const assertModel = (model: string) => {
    if (model !== OMNI_MODEL) throw new Error(`model ${model} is not supported by the gemini provider (use ${OMNI_MODEL})`);
  };

  const send = async (
    model: string,
    body: Record<string, unknown>,
    inputHash: string,
    m: { seconds: number; resolution: string; aspectRatio: string },
    log?: AttemptLog,
  ): Promise<string> => {
    log?.append({ type: "intent", model, inputHash });
    let res: Interaction;
    try {
      res = await client.json<Interaction>("POST", "/interactions", body);
    } catch (e) {
      // A refusal created nothing (cost 0); a network error or 5xx may have been billed (unknown).
      log?.append({ type: "result", status: "failed", cost: isRejection(e) ? 0 : "unknown", error: errMsg(e) });
      throw e;
    }
    if (typeof res.id !== "string" || !res.id) {
      log?.append({ type: "result", status: "failed", cost: "unknown", error: "interactions response had no id" });
      throw new Error("interactions response had no id");
    }
    meta.set(res.id, m);
    log?.append({ type: "submitted", providerJobId: res.id });
    return res.id;
  };

  const format = (resolution: string, aspectRatio: string) => ({ type: "video", aspect_ratio: aspectRatio, resolution });

  const fetchInteraction = (id: string) => client.json<Interaction>("GET", `/interactions/${encodeURIComponent(id)}`);

  return {
    async capabilities(model) {
      assertModel(model);
      return { resolutions: [DEFAULT_RESOLUTION], audio: true, extend: true, maxSeconds: OMNI_MAX_SECONDS };
    },
    async estimate(model, duration) {
      assertModel(model);
      return { usd: estimateSeconds(duration) };
    },

    async submit(req: VideoRequest, log) {
      assertModel(req.model);
      const img = parseDataUri(req.imageDataUri);
      const body = {
        model: req.model,
        input: [
          { type: "image", data: img.data, mime_type: img.mimeType },
          { type: "text", text: req.prompt },
        ],
        response_format: format(req.resolution, req.aspectRatio),
        generation_config: { video_config: { task: "image_to_video" } },
        background: true,
        store: true,
      };
      const hash = createHash("sha256").update(req.imageDataUri).update("\0").update(req.prompt).digest("hex");
      return send(req.model, body, hash, { seconds: req.duration, resolution: req.resolution, aspectRatio: req.aspectRatio }, log);
    },

    async extend(prevId, prompt, log) {
      const prev = meta.get(prevId);
      const resolution = prev?.resolution ?? DEFAULT_RESOLUTION;
      const aspectRatio = prev?.aspectRatio ?? "9:16";
      const body = {
        model: OMNI_MODEL,
        previous_interaction_id: prevId,
        input: [{ type: "text", text: prompt }],
        generation_config: { video_config: { task: "extend" } },
        response_format: format(resolution, aspectRatio),
        background: true,
        store: true,
      };
      const hash = createHash("sha256").update(prevId).update("\0").update(prompt).digest("hex");
      return send(OMNI_MODEL, body, hash, { seconds: extendSeconds, resolution, aspectRatio }, log);
    },

    async poll(id, o: VideoPollOptions = {}): Promise<VideoResult> {
      const interval = o.intervalMs ?? 10_000;
      const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const timeout = o.timeoutMs ?? 30 * 60_000;
      const start = Date.now();
      let slept = 0;
      const elapsed = () => Math.max(Date.now() - start, slept);
      const wait = async (ms: number) => {
        slept += ms;
        await sleep(ms);
      };
      const giveUp = (message: string): never => {
        o.log?.append({ type: "result", status: "unknown", cost: "unknown", error: message });
        throw new Error(message);
      };
      let errors = 0;
      for (;;) {
        let st: Interaction;
        try {
          st = await fetchInteraction(id);
          errors = 0;
        } catch (e) {
          if (!isTransient(e)) {
            o.log?.append({ type: "result", status: "unknown", cost: "unknown", error: errMsg(e) });
            throw e;
          }
          const delay = Math.min(Math.max(interval, 1000) * 2 ** errors, 60_000);
          errors++;
          if (elapsed() + delay > timeout) giveUp(`video ${id} poll kept failing until timeout: ${errMsg(e)}`);
          await wait(delay);
          continue;
        }
        const status = typeof st.status === "string" ? st.status : "unknown";
        if (TERMINAL.includes(status)) {
          const tokens = outputTokens(st);
          let cost: Cost;
          // Tokens x our rate card, or seconds x our rate card: both are computed here, not billed, so both are estimated.
          if (status !== "completed") cost = "unknown";
          else if (tokens !== null) cost = (tokens * OMNI_USD_PER_M_TOKENS) / 1e6;
          else cost = estimateSeconds(meta.get(id)?.seconds ?? unknownSeconds);
          const text = errorText(st.error);
          const error = text === undefined ? undefined : client.redact(text);
          const estimated = cost !== "unknown";
          o.log?.append({ type: "result", status, cost, ...(estimated ? { estimated } : {}), error });
          return { status, error, cost, ...(estimated ? { estimated } : {}) };
        }
        if (elapsed() + interval > timeout) giveUp(`video ${id} still ${status} after timeout`);
        await wait(interval);
      }
    },

    async download(id, outPath, o = {}) {
      try {
        const st = await fetchInteraction(id);
        const video = findVideo(st);
        if (!video) throw new Error(`interaction ${id} has no video in its model_output steps`);
        const bytes = video.data !== undefined ? Buffer.from(video.data, "base64") : await client.bytesFromUri(video.uri!);
        if (bytes.length === 0) throw new Error(`interaction ${id} video is empty`);
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, bytes);
      } catch (e) {
        o.log?.append({ type: "result", status: "failed", cost: o.cost ?? "unknown", error: `download: ${errMsg(e)}` });
        throw e;
      }
    },
  };
}
