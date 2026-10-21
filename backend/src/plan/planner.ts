import { createHash } from "node:crypto";
import { costOf, type AttemptLog } from "../cost.js";
import { isRejection, type OpenRouterClient } from "../openrouter/http.js";
import { imageToDataUri } from "../openrouter/video.js";
import {
  DEFAULT_MAX_THAI_CHARS_PER_SECOND,
  fullSystemPrompt,
  MAX_CAPTION_CHARS,
  narrationBudget,
  systemPrompt,
  userText,
} from "./prompt.js";
import {
  CreativePlanSchema,
  FullPlanSchema,
  creativePlanJsonSchema,
  fullPlanJsonSchema,
  type CreativePlan,
  type FullPlan,
  type ProductInput,
} from "./schema.js";

export const PLANNER_MODEL = "google/gemini-3.7-flash";
export const PLANNER_TIMEOUT_MS = 180_000;

export class PlanError extends Error {
  constructor(readonly reason: string) {
    super(`plan rejected: ${reason}`);
    this.name = "PlanError";
  }
}

export interface PlanOptions {
  targetSeconds: number;
  shotSeconds: number;
  maxThaiCharsPerSecond?: number;
  /** Timeout for the chat call; a slow but successful plan must not look like a lost request. Default 180 s. */
  timeoutMs?: number;
  log?: AttemptLog;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
  usage?: { cost?: unknown };
}

const len = (s: string) => [...s].length;


/** The single chat call shared by both planners: logs intent/result, returns the parsed JSON, validates nothing else. */
async function callPlanner(
  client: OpenRouterClient,
  imagePaths: string[],
  product: ProductInput,
  system: string,
  schemaName: string,
  schema: Record<string, unknown>,
  opts: { timeoutMs?: number; log?: AttemptLog },
): Promise<unknown> {
  const uris = await Promise.all(imagePaths.map(imageToDataUri));
  const text = userText(product);
  const body = {
    model: PLANNER_MODEL,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "text", text },
          ...uris.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      },
    ],
    response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
  };

  const h = createHash("sha256").update(system).update("\0").update(text);
  for (const u of uris) h.update("\0").update(u);
  opts.log?.append({ type: "intent", model: PLANNER_MODEL, inputHash: h.digest("hex") });

  let res: ChatResponse;
  try {
    res = await client.json<ChatResponse>("POST", "/chat/completions", body, {
      timeoutMs: opts.timeoutMs ?? PLANNER_TIMEOUT_MS,
    });
  } catch (e) {
    opts.log?.append({
      type: "result",
      status: "failed",
      cost: isRejection(e) ? 0 : "unknown",
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
  opts.log?.append({ type: "result", status: "completed", cost: costOf(res.usage) });

  const content = res.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim() === "") throw new PlanError("empty model response");
  try {
    return JSON.parse(content);
  } catch {
    throw new PlanError("response is not valid JSON");
  }
}

/** Exactly one chat call; the result is validated, never repaired or retried. */
export async function planClip(
  client: OpenRouterClient,
  product: ProductInput,
  imagePaths: string[],
  opts: PlanOptions,
): Promise<CreativePlan> {
  if (!(opts.shotSeconds > 0) || opts.targetSeconds % opts.shotSeconds !== 0) {
    throw new Error(`targetSeconds ${opts.targetSeconds} must be a whole multiple of shotSeconds ${opts.shotSeconds}`);
  }
  const maxCps = opts.maxThaiCharsPerSecond ?? DEFAULT_MAX_THAI_CHARS_PER_SECOND;
  const pp = { targetSeconds: opts.targetSeconds, shotSeconds: opts.shotSeconds, maxThaiCharsPerSecond: maxCps };
  const raw = await callPlanner(client, imagePaths, product, systemPrompt(pp), "creative_plan", creativePlanJsonSchema, opts);
  const parsed = CreativePlanSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlanError(`schema violation: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  }
  const plan = parsed.data;

  const sum = plan.shots.reduce((a, s) => a + s.seconds, 0);
  if (sum !== opts.targetSeconds) throw new PlanError(`shot seconds sum ${sum} != targetSeconds ${opts.targetSeconds}`);
  plan.shots.forEach((s, i) => {
    if (s.seconds !== opts.shotSeconds) throw new PlanError(`shot ${i} seconds ${s.seconds} != shotSeconds ${opts.shotSeconds}`);
  });
  if (plan.captions.length !== plan.shots.length)
    throw new PlanError(`captions ${plan.captions.length} != shots ${plan.shots.length}`);
  plan.captions.forEach((c, i) => {
    if (c.shotIndex !== i) throw new PlanError(`caption ${i} has shotIndex ${c.shotIndex}`);
    if (len(c.text) > MAX_CAPTION_CHARS) throw new PlanError(`caption ${i} is ${len(c.text)} chars > ${MAX_CAPTION_CHARS}`);
  });
  const budget = narrationBudget(pp);
  if (len(plan.narration) > budget) throw new PlanError(`narration ${len(plan.narration)} chars > budget ${budget}`);
  return plan;
}

export interface FullPlanOptions {
  seconds: number;
  maxThaiCharsPerSecond?: number;
  timeoutMs?: number;
  log?: AttemptLog;
}

/** Exactly one chat call for Full mode: the Thai narration must sit verbatim inside the English video prompt. */
export async function planFull(
  client: OpenRouterClient,
  product: ProductInput,
  imagePaths: string[],
  opts: FullPlanOptions,
): Promise<FullPlan> {
  if (!(opts.seconds > 0)) throw new Error(`seconds ${opts.seconds} must be positive`);
  const maxCps = opts.maxThaiCharsPerSecond ?? DEFAULT_MAX_THAI_CHARS_PER_SECOND;
  const pp = { seconds: opts.seconds, maxThaiCharsPerSecond: maxCps };
  const raw = await callPlanner(client, imagePaths, product, fullSystemPrompt(pp), "full_plan", fullPlanJsonSchema, opts);
  const parsed = FullPlanSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlanError(`schema violation: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  }
  const plan = parsed.data;
  if (!plan.videoPrompt.includes(`"${plan.narration}"`)) throw new PlanError("narration is not quoted verbatim (in double quotes) in videoPrompt");
  const budget = narrationBudget({ targetSeconds: opts.seconds, maxThaiCharsPerSecond: maxCps });
  if (len(plan.narration) > budget) throw new PlanError(`narration ${len(plan.narration)} chars > budget ${budget}`);
  return plan;
}
