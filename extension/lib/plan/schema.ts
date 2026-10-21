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
export const OVERLAY_TITLE_MAX = 24;
export const OVERLAY_CALLOUT_MAX = 16;
export const OVERLAY_CALLOUTS_MIN = 2;
export const OVERLAY_CALLOUTS_MAX = 4;
/** Short Thai on-screen text: a title and up to 4 callouts (the model is asked for 2..4; over-long items are dropped, so fewer may remain, title "" = none). Written as normal text (e.g. "2 in 1"), not as spoken Thai. */
export interface Overlay {
  title: string;
  callouts: string[];
}
/** One video prompt + Thai line per segment (segment 0 is the first clip, the rest are extensions). `overlay` is absent only on plans saved before styles existed. */
export interface SegmentedPlan {
  segments: Segment[];
  postCaption: string;
  hashtags: string[];
  overlay?: Overlay;
}

/**
 * Sent to the model as responseJsonSchema; the same rules are enforced by parseSegmentedPlan (no zod in the extension).
 * No maxLength / minItems / maxItems anywhere: the overlay limits are in visible characters (graphemes), which JSON Schema cannot count,
 * and a strict provider may reject those keywords. The overlay limits are stated in the prompt and applied by parseSegmentedPlan.
 */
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
    overlay: {
      type: "object",
      properties: { title: { type: "string" }, callouts: { type: "array", items: { type: "string" } } },
      required: ["title", "callouts"],
      additionalProperties: false,
    },
  },
  required: ["segments", "postCaption", "hashtags", "overlay"],
  additionalProperties: false,
} as const;

/** Length in characters (code points), the unit of the narration budgets. */
export const len = (s: string) => [...s].length;
const graphemes = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter("th", { granularity: "grapheme" }) : null;
/** Visible characters: a Thai vowel or tone mark counts with its letter. The unit of the overlay limits. Falls back to code points without Intl.Segmenter. */
export const splitGraphemes = (s: string): string[] => (graphemes ? [...graphemes.segment(s)].map((g) => g.segment) : Array.from(s));
export const graphemeLen = (s: string) => splitGraphemes(s).length;
/** An overlay with no text left: there is nothing to render. */
export const overlayIsEmpty = (o: Overlay) => o.title.trim() === "" && o.callouts.length === 0;
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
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
  let overlay: Overlay | undefined;
  if (raw.overlay !== undefined) {
    const o = raw.overlay;
    if (!isObj(o) || typeof o.title !== "string" || !Array.isArray(o.callouts) || !o.callouts.every((c) => typeof c === "string")) issues.push("overlay must be {title, callouts[]} of strings");
    else {
      // Cosmetic limits never fail a clip: an over-long or blank item is dropped, an over-long title cleared.
      const title = graphemeLen(o.title) > OVERLAY_TITLE_MAX ? "" : o.title;
      const callouts = (o.callouts as string[]).filter((c) => c.trim() !== "" && graphemeLen(c) <= OVERLAY_CALLOUT_MAX).slice(0, OVERLAY_CALLOUTS_MAX);
      overlay = { title, callouts };
    }
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, plan: { segments: segs, postCaption: raw.postCaption as string, hashtags: raw.hashtags as string[], ...(overlay ? { overlay } : {}) } };
}
