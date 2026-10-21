import type { GeminiClient } from "./http";

export const GEMINI_PLANNER_MODEL = "gemini-3.8-flash";
export const GEMINI_PLANNER_TIMEOUT_MS = 180_000;
/** USD per million tokens (rate card, introductory price to 2026-12-31). */
export const GEMINI_CHAT_RATES = { inputPerM: 0.75, outputPerM: 3.75 } as const;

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
}

interface GenerateResponse {
  candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[];
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** Tokens x rate card (an estimate, not a bill); null when the response has no usageMetadata. Thinking tokens bill as output. */
export function chatCost(u: GenerateResponse["usageMetadata"]): number | null {
  if (!u) return null;
  const out = num(u.candidatesTokenCount) + num(u.thoughtsTokenCount);
  return (num(u.promptTokenCount) * GEMINI_CHAT_RATES.inputPerM + out * GEMINI_CHAT_RATES.outputPerM) / 1e6;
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
      const res = await client.json<GenerateResponse>("POST", `/models/${GEMINI_PLANNER_MODEL}:generateContent`, body, {
        timeoutMs: req.timeoutMs ?? GEMINI_PLANNER_TIMEOUT_MS,
      });
      const parts = res.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => p && p.thought !== true && typeof p.text === "string").map((p) => p.text as string).join("");
      return { text, costUsd: chatCost(res.usageMetadata) };
    },
  };
}
