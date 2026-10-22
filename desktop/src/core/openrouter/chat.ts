import type { GeminiChat } from "../gemini/chat";
import type { OpenRouterClient } from "./http";
import { toDataUri } from "./video";

/** Same planner model the reviewed backend uses (backend/src/providers/openrouter.ts PLANNER_MODEL). */
export const OPENROUTER_PLANNER_MODEL = "google/gemini-3.7-flash";
export const OPENROUTER_PLANNER_TIMEOUT_MS = 180_000;

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
  usage?: { cost?: unknown };
}

/** Planner over /chat/completions with a strict json_schema; shaped like GeminiChat so planFull takes either. */
export function createOpenRouterChat(client: OpenRouterClient): GeminiChat {
  return {
    async planJson(req) {
      const body = {
        model: OPENROUTER_PLANNER_MODEL,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: [{ type: "text", text: req.user }, ...req.images.map((i) => ({ type: "image_url", image_url: { url: toDataUri(i) } }))] },
        ],
        response_format: { type: "json_schema", json_schema: { name: "segmented_plan", strict: true, schema: req.schema } },
      };
      const res = await client.json<ChatResponse>("POST", "/chat/completions", body, { timeoutMs: req.timeoutMs ?? OPENROUTER_PLANNER_TIMEOUT_MS });
      const content = res.choices?.[0]?.message?.content;
      const c = res.usage?.cost;
      return { text: typeof content === "string" ? content : "", costUsd: typeof c === "number" && Number.isFinite(c) ? c : null };
    },
  };
}
