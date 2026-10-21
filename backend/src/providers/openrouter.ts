import { createHash } from "node:crypto";
import { costOf } from "../cost.js";
import { createClient, isRejection, type FetchLike, type OpenRouterClient } from "../openrouter/http.js";
import { speak } from "../openrouter/tts.js";
import {
  canGenerateAudio,
  downloadVideo,
  estimateCost,
  isTokenPriced,
  listVideoModels,
  pollVideo,
  submitVideo,
  type VideoModelInfo,
} from "../openrouter/video.js";
import type { ChatProvider, Provider, TtsProvider, VideoProvider } from "./types.js";

export const PLANNER_MODEL = "google/gemini-3.7-flash";
export const PLANNER_TIMEOUT_MS = 180_000;

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
  usage?: { cost?: unknown };
}

export function createOpenRouterChat(client: OpenRouterClient): ChatProvider {
  return {
    async planJson(req) {
      const body = {
        model: PLANNER_MODEL,
        messages: [
          { role: "system", content: req.system },
          {
            role: "user",
            content: [
              { type: "text", text: req.user },
              ...req.images.map((url) => ({ type: "image_url", image_url: { url } })),
            ],
          },
        ],
        response_format: { type: "json_schema", json_schema: { name: req.schemaName, strict: true, schema: req.schema } },
      };

      const h = createHash("sha256").update(req.system).update("\0").update(req.user);
      for (const u of req.images) h.update("\0").update(u);
      req.log?.append({ type: "intent", model: PLANNER_MODEL, inputHash: h.digest("hex") });

      let res: ChatResponse;
      try {
        res = await client.json<ChatResponse>("POST", "/chat/completions", body, {
          timeoutMs: req.timeoutMs ?? PLANNER_TIMEOUT_MS,
        });
      } catch (e) {
        req.log?.append({
          type: "result",
          status: "failed",
          cost: isRejection(e) ? 0 : "unknown",
          error: e instanceof Error ? e.message : String(e),
        });
        throw e;
      }
      req.log?.append({ type: "result", status: "completed", cost: costOf(res.usage) });
      const content = res.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    },
  };
}

export function createOpenRouterVideo(client: OpenRouterClient): VideoProvider {
  // The catalog is memoised for capabilities/estimate only; submit always re-checks it (its failure must precede the intent line).
  let catalog: Promise<VideoModelInfo[]> | undefined;
  const info = async (model: string): Promise<VideoModelInfo> => {
    catalog ??= listVideoModels(client).catch((e) => {
      catalog = undefined;
      throw e;
    });
    const found = (await catalog).find((m) => m.id === model);
    if (!found) throw new Error(`model ${model} is not in /videos/models`);
    return found;
  };
  return {
    async capabilities(model) {
      const i = await info(model);
      const audio = canGenerateAudio(i);
      return {
        durations: i.supported_durations,
        resolutions: i.supported_resolutions,
        audio,
        ...(audio ? {} : { audioNote: `generate_audio is ${String(i.generate_audio)} in /videos/models` }),
      };
    },
    async estimate(model, duration, resolution, opts) {
      const i = await info(model);
      const usd = estimateCost(i, duration, resolution, { audio: opts.audio });
      return usd === null && isTokenPriced(i) ? { usd, unknownReason: "token-priced" } : { usd };
    },
    submit: (req, log) => submitVideo(client, req, log),
    async poll(id, opts) {
      const st = await pollVideo(client, id, opts);
      return { status: st.status, error: st.error, cost: st.cost };
    },
    download: (id, outPath, opts) => downloadVideo(client, id, outPath, opts),
  };
}

export function createOpenRouterTts(client: OpenRouterClient): TtsProvider {
  return { speak: (narration, opts) => speak(client, narration, opts) };
}

export function createOpenRouterProvider(opts: { apiKey: string; fetchImpl?: FetchLike }): Provider {
  const client = createClient(opts);
  return {
    name: "openrouter",
    chat: createOpenRouterChat(client),
    video: createOpenRouterVideo(client),
    tts: createOpenRouterTts(client),
  };
}
