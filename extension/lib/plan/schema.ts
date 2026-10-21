export interface ProductInput {
  title: string;
  price: number | string;
  details: string;
  brandSpelling?: string;
}
export interface Segment {
  videoPrompt: string;
  narration: string;
}
/** One video prompt + Thai line per segment (segment 0 is the first clip, the rest are extensions). */
export interface SegmentedPlan {
  segments: Segment[];
  postCaption: string;
  hashtags: string[];
}

/** Sent to the model as responseJsonSchema; the same rules are enforced by parseSegmentedPlan (no zod in the extension). */
export const segmentedPlanJsonSchema = {
  type: "object",
  properties: {
    segments: {
      type: "array",
      items: {
        type: "object",
        properties: { videoPrompt: { type: "string" }, narration: { type: "string" } },
        required: ["videoPrompt", "narration"],
        additionalProperties: false,
      },
    },
    postCaption: { type: "string" },
    hashtags: { type: "array", items: { type: "string" } },
  },
  required: ["segments", "postCaption", "hashtags"],
  additionalProperties: false,
} as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Hand-written validation; returns the issues instead of throwing. */
export function parseSegmentedPlan(raw: unknown): { ok: true; plan: SegmentedPlan } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!isObj(raw)) return { ok: false, issues: ["not an object"] };
  const segs: Segment[] = [];
  if (!Array.isArray(raw.segments) || raw.segments.length < 1) issues.push("segments must be a non-empty array");
  else
    raw.segments.forEach((s, k) => {
      if (!isObj(s) || !nonEmpty(s.videoPrompt)) issues.push(`segments.${k}.videoPrompt must be a non-empty string`);
      else if (!nonEmpty(s.narration)) issues.push(`segments.${k}.narration must be a non-empty string`);
      else segs.push({ videoPrompt: s.videoPrompt, narration: s.narration });
    });
  if (!nonEmpty(raw.postCaption)) issues.push("postCaption must be a non-empty string");
  if (!Array.isArray(raw.hashtags) || !raw.hashtags.every(nonEmpty)) issues.push("hashtags must be an array of non-empty strings");
  if (issues.length) return { ok: false, issues };
  return { ok: true, plan: { segments: segs, postCaption: raw.postCaption as string, hashtags: raw.hashtags as string[] } };
}
