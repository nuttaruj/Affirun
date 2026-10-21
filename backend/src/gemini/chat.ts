import { createHash } from "node:crypto";
import { isRejection } from "../openrouter/http.js";
import type { ChatProvider } from "../providers/types.js";
import { errMsg, parseDataUri } from "../util.js";
import type { GeminiClient } from "./http.js";

export const GEMINI_PLANNER_MODEL = "gemini-3.8-flash";
export const GEMINI_PLANNER_TIMEOUT_MS = 180_000;

/** USD per million tokens; introductory price valid until 2026-12-31. */
export const GEMINI_CHAT_RATES = { inputPerM: 0.75, outputPerM: 3.75 } as const;

interface GenerateResponse {
  candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[];
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** Tokens x rate card; "unknown" when the response carries no usageMetadata. Thinking tokens bill as output. */
export function chatCost(u: GenerateResponse["usageMetadata"]): number | "unknown" {
  if (!u) return "unknown";
  const out = num(u.candidatesTokenCount) + num(u.thoughtsTokenCount);
  return (num(u.promptTokenCount) * GEMINI_CHAT_RATES.inputPerM + out * GEMINI_CHAT_RATES.outputPerM) / 1e6;
}

export function createGeminiChat(client: GeminiClient): ChatProvider {
  return {
    async planJson(req) {
      const body = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [
          {
            role: "user",
            parts: [{ text: req.user }, ...req.images.map((u) => ({ inlineData: parseDataUri(u) }))],
          },
        ],
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: req.schema },
      };

      const h = createHash("sha256").update(req.system).update("\0").update(req.user);
      for (const u of req.images) h.update("\0").update(u);
      req.log?.append({ type: "intent", model: GEMINI_PLANNER_MODEL, inputHash: h.digest("hex") });

      let res: GenerateResponse;
      try {
        res = await client.json<GenerateResponse>("POST", `/models/${GEMINI_PLANNER_MODEL}:generateContent`, body, {
          timeoutMs: req.timeoutMs ?? GEMINI_PLANNER_TIMEOUT_MS,
        });
      } catch (e) {
        req.log?.append({
          type: "result",
          status: "failed",
          cost: isRejection(e) ? 0 : "unknown",
          error: errMsg(e),
        });
        throw e;
      }
      const cost = chatCost(res.usageMetadata);
      req.log?.append({ type: "result", status: "completed", cost, ...(cost === "unknown" ? {} : { estimated: true }) });
      const parts = res.candidates?.[0]?.content?.parts ?? [];
      return parts.filter((p) => p.thought !== true && typeof p.text === "string").map((p) => p.text as string).join("");
    },
  };
}
