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

/** Derived from the zod schema so the two cannot drift; objects carry additionalProperties:false for strict mode. */
export const creativePlanJsonSchema = z.toJSONSchema(CreativePlanSchema, { target: "draft-7" }) as Record<
  string,
  unknown
>;
