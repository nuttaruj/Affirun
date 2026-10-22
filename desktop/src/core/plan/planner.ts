import type { GeminiChat, InlineImage } from "../gemini/chat";
import { LEGACY_STYLE, type ResolvedStyle } from "../style/catalog";
import { sceneCharacterText } from "../style/resolve";
import { DEFAULT_MAX_THAI_CHARS_PER_SECOND, bannedOf, segmentBudget, segmentFloor, segmentTarget, segmentedSystemPrompt, tableOf, tableText, userText } from "./prompt";
import { graphemeLen, len, parseSegmentedPlan, splitGraphemes, segmentedPlanJsonSchema, type ProductInput, type SegmentedPlan } from "./schema";

export class PlanError extends Error {
  constructor(readonly reason: string) {
    super(`plan rejected: ${reason}`);
    this.name = "PlanError";
  }
}

export const DEFAULT_BASE_SECONDS = 10;
export const DEFAULT_EXTEND_SECONDS = 10;
/** The longest clip the app makes: 3 segments. */
export const MAX_CLIP_SECONDS = 30;
/** Any length above the maximum (an old stored 40, say) runs as the maximum: capping can only lower the spend. Invalid values pass through for the callers to refuse. */
export const capSeconds = (s: number) => Math.min(s, MAX_CLIP_SECONDS);

/** 1 + ceil((seconds - base) / extend); a video no longer than the base is one clip. */
export function segmentCount(seconds: number): number {
  return seconds <= DEFAULT_BASE_SECONDS ? 1 : 1 + Math.ceil((seconds - DEFAULT_BASE_SECONDS) / DEFAULT_EXTEND_SECONDS);
}
/** The length the model really produces: 10 + (segments - 1) x 10. */
export const realSeconds = (segments: number) => DEFAULT_BASE_SECONDS + (segments - 1) * DEFAULT_EXTEND_SECONDS;

export type ContentProblem = "banned" | "latin" | "pronunciation" | "short" | "long" | "repeat" | "cta";
export const CONTENT_REASON: Record<ContentProblem, string> = {
  banned: "มีคำต้องห้ามในบท",
  latin: "บทยังมีคำภาษาอังกฤษ",
  pronunciation: "บทไม่ใช้คำอ่านตามตาราง",
  short: "บทสั้นเกินไป",
  long: "บทยาวเกินไป",
  repeat: "บทซ้ำกันระหว่างช่วง",
  cta: "ช่วงที่ไม่ใช่ช่วงสุดท้ายมีคำเรียกให้สั่งซื้อ",
};

/** Compound call-to-action words (never bare "ตะกร้า" or "ด้านล่าง": they are ordinary words). Only the last segment of a clip may say one; an earlier segment that does has the model close the ad mid-clip. */
export const CTA_TERMS = ["สั่งซื้อ", "ลิงก์", "ลิงค์", "กดตะกร้า", "ตะกร้าสีส้ม", "กดสั่ง", "กดซื้อ"];

/** A run of this many visible characters (graphemes, spaces and punctuation ignored) shared by two segments' lines is the same line said twice: it catches a short wrap-up such as "น่าใช้มากเลย" (10), even inside unspaced Thai. A shared run under it ("ประสิทธิภาพ" 9, "ใช้งานง่าย" 8) is a common word and allowed. */
export const REPEAT_RUN = 10;
/** Private-use code points: each product / brand term is replaced by its own one, so the same term matches itself across texts but counts for nothing in a run's length. */
const PLACEHOLDER_BASE = 0xe000;
const isPlaceholder = (g: string) => g.length === 1 && g.charCodeAt(0) >= PLACEHOLDER_BASE && g.charCodeAt(0) < PLACEHOLDER_BASE + 0x400;
/** Canonical form of Thai text: NFC, with a decomposed sara am (U+0E4D U+0E32, which NFC leaves alone) joined to U+0E33. */
const norm = (s: string) => s.normalize("NFC").replaceAll("\u0e4d\u0e32", "\u0e33");
/** Normalised text with the given terms removed, as visible characters without spaces and punctuation. */
const lettersWithout = (s: string, terms: string[]): string[] => {
  let t = norm(s);
  terms.forEach((w, i) => {
    t = t.split(w).join(String.fromCharCode(PLACEHOLDER_BASE + (i % 0x400)));
  });
  return splitGraphemes(t.replace(/[\s\p{P}\p{S}]+/gu, ""));
};
/** The product title and brand, whole and as words: the user's own names may legitimately be said in every segment. */
export function ownTerms(product: ProductInput): string[] {
  const names = [product.title, product.brandSpelling ?? ""].map((n) => norm(n).trim());
  const words = names.flatMap((n) => n.split(/[\s\p{P}\p{S}]+/u));
  return [...new Set([...names, ...words])].filter((w) => graphemeLen(w) >= 4).sort((x, y) => y.length - x.length);
}
/** Length in visible characters of the longest run both texts contain (spaces and punctuation ignored; a `terms` match bridges a run but adds nothing to its length). */
export function longestShared(a: string, b: string, terms: string[] = []): number {
  const x = lettersWithout(a, terms);
  const y = lettersWithout(b, terms);
  let best = 0;
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const cur = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) {
      if (x[i - 1] === y[j - 1]) {
        cur[j] = prev[j - 1]! + (isPlaceholder(x[i - 1]!) ? 0 : 1);
        if (cur[j]! > best) best = cur[j]!;
      }
    }
    prev = cur;
  }
  return best;
}

/**
 * A well-formed plan whose words break the style rules. Every failed check is listed (`problems`, in a fixed order; the first gives the reason).
 * The one error the caller may answer with a single re-plan; `feedback` tells the model everything to fix (names the user's own terms, never the model's text).
 * `costUsd` is what the rejected planner call cost (null = unknown), so the caller can still count it.
 */
export class PlanContentError extends PlanError {
  constructor(readonly problems: ContentProblem[], readonly feedback: string, readonly costUsd: number | null = null) {
    super(CONTENT_REASON[problems[0]!]);
    this.name = "PlanContentError";
  }
  get problem(): ContentProblem {
    return this.problems[0]!;
  }
}

/** Case-insensitive substring match; blank entries are ignored. */
const hits = (text: string, words: string[]) => words.map((w) => w.trim()).filter((w) => w !== "" && text.toLowerCase().includes(w.toLowerCase()));

/** Written forms of the table still in the narration once every correct spoken form is taken out (a spoken form may contain its written form). */
function unspoken(narration: string, table: { written: string; spoken: string }[]): string[] {
  const rest = [...table].sort((a, b) => len(b.spoken) - len(a.spoken)).reduce((t, x) => t.split(x.spoken).join(""), narration);
  return hits(rest, table.map((x) => x.written));
}

/** Runs every content check; returns the problems found (none = fine) with one feedback text for all of them. */
function contentProblems(plan: SegmentedPlan, product: ProductInput, style: ResolvedStyle, sp: Parameters<typeof segmentFloor>[1]): { problems: ContentProblem[]; feedback: string } {
  const problems: ContentProblem[] = [];
  const notes: string[] = [];
  const add = (p: ContentProblem, note: string) => {
    problems.push(p);
    notes.push(note);
  };
  const banned = bannedOf(style);
  const table = tableOf(style);
  const narration = plan.segments.map((s) => s.narration).join("\n");
  // The overlay is not shown when the text style is none, so it is not checked then. The caption and hashtags are posted publicly: always checked.
  const overlay = plan.overlay && style.text !== "none" ? [plan.overlay.title, ...plan.overlay.callouts] : [];
  const bad = hits([narration, ...overlay, plan.postCaption, ...plan.hashtags].join("\n"), banned);
  if (bad.length) add("banned", `these banned words appeared: ${JSON.stringify(bad)}. Do not use them in narration, overlay, postCaption or hashtags.`);
  if (/[A-Za-z]/.test(narration)) add("latin", "narration contained Latin letters. Write every word in Thai letters, phonetically, using the pronunciation table where it has the word.");
  const written = unspoken(narration, table);
  if (written.length) add("pronunciation", `narration used the written form ${JSON.stringify(written)} instead of the spoken form from the pronunciation table.`);
  const ranges = plan.segments.map((_, k) => `segment ${k}: ${segmentFloor(k, sp)}-${segmentBudget(k, sp)} characters`).join("; ");
  const short = plan.segments.flatMap((s, k) => (len(s.narration) < segmentFloor(k, sp) ? [`segment ${k}: ${len(s.narration)}/${segmentFloor(k, sp)} characters, write at least ${segmentFloor(k, sp)} (aim for about ${segmentTarget(k, sp)})`] : []));
  if (short.length) add("short", `narration is too short to fill its time (${short.join("; ")}). Allowed range: ${ranges}. Add new content about the product to the short segment; never repeat a sentence to fill time.`);
  const long = plan.segments.flatMap((s, k) => (len(s.narration) > segmentBudget(k, sp) ? [`segment ${k}: ${len(s.narration)}/${segmentBudget(k, sp)} characters, write at most ${segmentBudget(k, sp)}`] : []));
  if (long.length) add("long", `narration is too long for its time (${long.join("; ")}). Allowed range: ${ranges}.`);
  // The video model speaks what it is shown in quotes, so a line that also sits in another segment (as narration or inside that segment's prompt) is spoken twice.
  const again: string[] = [];
  const ctas: string[] = [];
  const terms = ownTerms(product);
  plan.segments.forEach((s, k) => {
    if (k < plan.segments.length - 1) {
      const said = terms.reduce((t, w) => t.split(w).join(" "), norm(s.narration));
      const cta = CTA_TERMS.filter((w) => said.includes(w));
      if (cta.length) ctas.push(`segment ${k} is not the last but its narration has a call to action ${JSON.stringify(cta)}`);
    }
    const own = s.videoPrompt.split(`"${s.narration}"`).join(" ");
    plan.segments.forEach((o, j) => {
      if (j === k) return;
      if (j > k) {
        const run = longestShared(s.narration, o.narration, terms);
        if (run >= REPEAT_RUN) again.push(`segments ${k} and ${j} have the same sentence in narration (a shared run of ${run} characters; the wrap-up or closing line belongs to the last segment only)`);
      }
      if (longestShared(own, o.narration, terms) >= REPEAT_RUN) again.push(`the videoPrompt of segment ${k} contains the line of segment ${j}`);
    });
  });
  if (again.length) add("repeat", `a sentence would be spoken more than once (${again.join("; ")}). Every segment's narration must be new content, and a videoPrompt may quote only its own segment's line. Never copy a line from another segment, not even to forbid it.`);
  if (ctas.length) add("cta", `${ctas.join("; ")}. Only the last segment may hold a wrap-up, verdict, exclamation or call to action (buy, order, link, basket); every earlier segment must end mid-flow with no closing line.`);
  if (problems.length && table.length) notes.push(`Pronunciation table (written -> spoken): ${tableText(table)}.`);
  if (problems.length && banned.length) notes.push(`Banned words: ${JSON.stringify(banned)}.`);
  return { problems, feedback: notes.join(" ") };
}

export interface PlanOptions {
  segments: number;
  maxThaiCharsPerSecond?: number;
  timeoutMs?: number;
  /** Absent = the style used before styles existed. */
  style?: ResolvedStyle;
  /** Why the previous answer was rejected; sent in the user message of a re-plan. */
  feedback?: string;
  /** Gemini planner model id; absent = the primary. Ignored by the OpenRouter chat. */
  model?: string;
}

/** Exactly one chat call; the result is validated, never repaired or retried here. */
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
    ...(opts.style ? { style: opts.style } : {}),
  };
  const { text, costUsd } = await chat.planJson({
    system: segmentedSystemPrompt(sp),
    user: userText(product, opts.feedback),
    images,
    schema: segmentedPlanJsonSchema,
    timeoutMs: opts.timeoutMs,
    ...(opts.model ? { model: opts.model } : {}),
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
  });
  const style = opts.style ?? LEGACY_STYLE;
  if (!plan.overlay && style.text !== "none") throw new PlanError("schema violation: overlay is missing");
  const found = contentProblems(plan, product, style, sp);
  if (found.problems.length) throw new PlanContentError(found.problems, found.feedback, costUsd);
  // The code, not the model, guarantees the same character words in every clip (empty for studio and for no character).
  const who = sceneCharacterText(style.scene, style.character);
  if (who) for (const s of plan.segments) if (!s.videoPrompt.includes(who)) s.videoPrompt = `Character: ${who}. ${s.videoPrompt}`;
  return { plan, costUsd };
}
