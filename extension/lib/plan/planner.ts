import type { GeminiChat, InlineImage } from "../gemini/chat";
import { DEFAULT_MAX_THAI_CHARS_PER_SECOND, segmentBudget, segmentedSystemPrompt, userText } from "./prompt";
import { parseSegmentedPlan, segmentedPlanJsonSchema, type ProductInput, type SegmentedPlan } from "./schema";

export class PlanError extends Error {
  constructor(readonly reason: string) {
    super(`plan rejected: ${reason}`);
    this.name = "PlanError";
  }
}

export const DEFAULT_BASE_SECONDS = 10;
export const DEFAULT_EXTEND_SECONDS = 10;
/** Omni cannot build a clip longer than this, extensions included. */
export const MAX_CLIP_SECONDS = 40;

/** 1 + ceil((seconds - base) / extend); a video no longer than the base is one clip. */
export function segmentCount(seconds: number): number {
  return seconds <= DEFAULT_BASE_SECONDS ? 1 : 1 + Math.ceil((seconds - DEFAULT_BASE_SECONDS) / DEFAULT_EXTEND_SECONDS);
}
/** The length the model really produces: 10 + (segments - 1) x 10. */
export const realSeconds = (segments: number) => DEFAULT_BASE_SECONDS + (segments - 1) * DEFAULT_EXTEND_SECONDS;

const len = (s: string) => [...s].length;

export interface PlanOptions {
  segments: number;
  maxThaiCharsPerSecond?: number;
  timeoutMs?: number;
}

/** Exactly one chat call; the result is validated, never repaired or retried. */
export async function planFull(
  chat: GeminiChat,
  product: ProductInput,
  images: InlineImage[],
  opts: PlanOptions,
): Promise<{ plan: SegmentedPlan; costUsd: number | null }> {
  const count = opts.segments;
  if (!Number.isInteger(count) || count < 1) throw new Error(`segments ${count} must be a positive integer`);
  const sp = {
    segments: count,
    baseSeconds: DEFAULT_BASE_SECONDS,
    extendSeconds: DEFAULT_EXTEND_SECONDS,
    maxThaiCharsPerSecond: opts.maxThaiCharsPerSecond ?? DEFAULT_MAX_THAI_CHARS_PER_SECOND,
  };
  const { text, costUsd } = await chat.planJson({
    system: segmentedSystemPrompt(sp),
    user: userText(product),
    images,
    schema: segmentedPlanJsonSchema,
    timeoutMs: opts.timeoutMs,
  });
  if (text.trim() === "") throw new PlanError("empty model response");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PlanError("response is not valid JSON");
  }
  const parsed = parseSegmentedPlan(raw);
  if (!parsed.ok) throw new PlanError(`schema violation: ${parsed.issues.join("; ")}`);
  const { plan } = parsed;
  if (plan.segments.length !== count) throw new PlanError(`segments ${plan.segments.length} != expected ${count}`);
  plan.segments.forEach((s, k) => {
    if (!s.videoPrompt.includes(`"${s.narration}"`)) throw new PlanError(`segment ${k}: narration is not quoted verbatim (in double quotes) in videoPrompt`);
    const budget = segmentBudget(k, sp);
    if (len(s.narration) > budget) throw new PlanError(`segment ${k}: narration ${len(s.narration)} chars > budget ${budget}`);
  });
  return { plan, costUsd };
}
