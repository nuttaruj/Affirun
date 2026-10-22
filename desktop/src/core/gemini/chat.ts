import type { GeminiClient } from "./http";

export const GEMINI_PLANNER_MODEL = "gemini-3.8-flash";
/** Planner models in the order they are tried: a model is left only when its own transient retries are used up (or it refuses the schema). */
export const GEMINI_PLANNER_MODELS = [GEMINI_PLANNER_MODEL, "gemini-3.6-flash", "gemini-3.5-flash-lite"] as const;
export const GEMINI_PLANNER_TIMEOUT_MS = 180_000;
/** USD per million tokens, paid tier (ai.google.dev/gemini-api/docs/pricing, 2026-10-21; estimates, not a bill). The 3.8 and 3.6 prices are introductory, to 2026-12-31. */
export const GEMINI_CHAT_RATES: Record<string, { inputPerM: number; outputPerM: number }> = {
  "gemini-3.8-flash": { inputPerM: 0.75, outputPerM: 3.75 },
  "gemini-3.6-flash": { inputPerM: 0.75, outputPerM: 3.75 },
  "gemini-3.5-flash-lite": { inputPerM: 0.3, outputPerM: 2.5 },
};

export interface InlineImage {
  mimeType: string;
  /** base64, no data: prefix */
  data: string;
}

export interface PlanRequest {
  system: string;
  user: string;
  images: InlineImage[];
  schema: Record<string, unknown>;
  timeoutMs?: number;
  /** Gemini model id; absent = the primary. */
  model?: string;
}

interface GenerateResponse {
  candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[];
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** Tokens x rate card (an estimate, not a bill); null when the response has no usageMetadata. Thinking tokens bill as output. */
export function chatCost(u: GenerateResponse["usageMetadata"], model: string = GEMINI_PLANNER_MODEL): number | null {
  if (!u) return null;
  const rate = GEMINI_CHAT_RATES[model];
  // An id with no price is unknown, never billed at another model's rate.
  if (!rate) return null;
  const out = num(u.candidatesTokenCount) + num(u.thoughtsTokenCount);
  return (num(u.promptTokenCount) * rate.inputPerM + out * rate.outputPerM) / 1e6;
}

export interface GeminiChat {
  planJson(req: PlanRequest): Promise<{ text: string; costUsd: number | null }>;
}

export function createGeminiChat(client: GeminiClient): GeminiChat {
  return {
    async planJson(req) {
      const body = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: "user", parts: [{ text: req.user }, ...req.images.map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } }))] }],
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: req.schema },
      };
      const model = req.model ?? GEMINI_PLANNER_MODEL;
      const res = await client.json<GenerateResponse>("POST", `/models/${model}:generateContent`, body, {
        timeoutMs: req.timeoutMs ?? GEMINI_PLANNER_TIMEOUT_MS,
      });
      const parts = res.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => p && p.thought !== true && typeof p.text === "string").map((p) => p.text as string).join("");
      return { text, costUsd: chatCost(res.usageMetadata, model) };
    },
  };
}
