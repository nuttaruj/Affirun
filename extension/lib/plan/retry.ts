import { HttpError, NetworkError } from "../http/core";

/** Waits between planner retries when the provider sends no Retry-After. At most one retry per entry. */
export const PLANNER_RETRY_DELAYS_MS = [2000, 5000, 10_000] as const;
export const MAX_RETRY_AFTER_MS = 30_000;
const RETRY_STATUSES = new Set([429, 500, 503, 504]);

/** A 429 that says the quota itself is used up (RESOURCE_EXHAUSTED with quota / daily wording); waiting seconds cannot clear it. A per-minute limit or a Retry-After is a plain rate limit. */
export const isQuotaExhausted = (e: unknown) =>
  e instanceof HttpError &&
  e.status === 429 &&
  e.retryAfterMs === undefined &&
  /RESOURCE_EXHAUSTED/i.test(e.body) &&
  /quota|daily|per day/i.test(e.body) &&
  !/per ?minute|retryDelay/i.test(e.body);

/**
 * A planner call that got no usable answer: those statuses, or a fast network failure. Never retried: a 4xx, a bad plan,
 * a quota-exhausted 429, and a timeout (the request may have been processed, and retrying would take minutes).
 */
export const isPlannerRetryable = (e: unknown) =>
  (e instanceof NetworkError && !e.timeout) || (e instanceof HttpError && RETRY_STATUSES.has(e.status) && !isQuotaExhausted(e));

/** A 400 that names the response schema: this model cannot take the request, another may. Any other 4xx is the request's fault and ends the round. */
export const isSchemaRejection = (e: unknown) => e instanceof HttpError && e.status === 400 && /schema/i.test(e.body);

/** Appended to the failure text once every planner model was tried. */
export const ALL_MODELS_TRIED_TEXT = "ลองทุกรุ่นแล้ว";

export interface RetryOptions {
  sleep: (ms: number) => Promise<void>;
  /** Called before each wait: `attempt` of `max` retries. */
  onRetry?: (attempt: number, max: number, e: unknown) => void;
  delaysMs?: readonly number[];
}

/**
 * Retries `call` on transient errors. Safe only for a call that bills nothing when it fails and runs before any video POST:
 * the planner. Never wrap a video create or extend with this.
 */
export async function withPlannerRetry<T>(call: () => Promise<T>, o: RetryOptions): Promise<T> {
  const delays = o.delaysMs ?? PLANNER_RETRY_DELAYS_MS;
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (e) {
      if (i >= delays.length || !isPlannerRetryable(e)) throw e;
      const ra = e instanceof HttpError ? e.retryAfterMs : undefined;
      o.onRetry?.(i + 1, delays.length, e);
      await o.sleep(ra !== undefined ? Math.min(ra, MAX_RETRY_AFTER_MS) : delays[i]!);
    }
  }
}

/** Matches the text `plannerFailureText` gives for a quota-exhausted 429. */
export const QUOTA_FAILURE_RE = /โควตา .+ เต็ม \(429\)/;

/** Thai text for a planner transport failure; the provider's raw body is never included. Undefined for any other error. */
export function plannerFailureText(e: unknown, provider: string): string | undefined {
  if (isQuotaExhausted(e)) return `โควตา ${provider} เต็ม (429) ลองใหม่ภายหลังหรือเช็ค billing`;
  if (e instanceof NetworkError && e.timeout) return `${provider} ตอบช้าเกินเวลา ยังไม่เสียเงินค่าวิดีโอ ลองใหม่ภายหลัง`;
  if (e instanceof HttpError) {
    const busy = isPlannerRetryable(e);
    return `${provider} ${busy ? "ไม่ว่างชั่วคราว" : "ปฏิเสธคำขอวางแผน"} (${e.status}) ยังไม่เสียเงินค่าวิดีโอ${busy ? " ลองกดสร้างคลิปอีกครั้งภายหลัง" : ""}`;
  }
  if (e instanceof NetworkError) return `เชื่อมต่อ ${provider} ไม่ได้ (เครือข่าย) ยังไม่เสียเงินค่าวิดีโอ ลองกดสร้างคลิปอีกครั้งภายหลัง`;
  return undefined;
}
