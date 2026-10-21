import { z } from "zod";

export interface ProductInput {
  title: string;
  price: number | string;
  details: string;
  brandSpelling?: string;
}

export const ShotSchema = z.object({
  prompt: z.string().min(1),
  seconds: z.number().int(),
  action: z.string().min(1),
});

export const CaptionSchema = z.object({
  shotIndex: z.number().int(),
  text: z.string().min(1),
});

export const CreativePlanSchema = z.object({
  shots: z.array(ShotSchema).min(1),
  narration: z.string().min(1),
  captions: z.array(CaptionSchema).min(1),
  postCaption: z.string().min(1),
  hashtags: z.array(z.string().min(1)),
});

export type CreativePlan = z.infer<typeof CreativePlanSchema>;

/** Full mode: one video prompt that already carries the Thai voiceover line. */
export const FullPlanSchema = z.object({
  videoPrompt: z.string().min(1),
  narration: z.string().min(1),
  postCaption: z.string().min(1),
  hashtags: z.array(z.string().min(1)),
});

export type FullPlan = z.infer<typeof FullPlanSchema>;

type Json = Record<string, unknown>;

/**
 * Strict structured-output backends accept only a small keyword set. Everything else
 * ($schema, min/max, minLength, minItems, format ...) is dropped here and stays enforced by zod.
 */
export function toStrictSchema(node: Json): Json {
  const out: Json = {};
  for (const k of ["type", "enum", "description"] as const) if (k in node) out[k] = node[k];
  if (Array.isArray(node.required)) out.required = node.required;
  if (node.properties && typeof node.properties === "object") {
    out.properties = Object.fromEntries(
      Object.entries(node.properties as Record<string, Json>).map(([k, v]) => [k, toStrictSchema(v)]),
    );
    out.additionalProperties = false;
  }
  if (node.items && typeof node.items === "object") out.items = toStrictSchema(node.items as Json);
  return out;
}

/** Derived from the zod schema so the two cannot drift. */
export const creativePlanJsonSchema = toStrictSchema(z.toJSONSchema(CreativePlanSchema, { target: "draft-7" }) as Json);

export const fullPlanJsonSchema = toStrictSchema(z.toJSONSchema(FullPlanSchema, { target: "draft-7" }) as Json);
