import { MAX_CLIP_SECONDS, realSeconds, segmentCount } from "../plan/planner";
import { estimateSeconds } from "../gemini/video";

/** Rate-card guess for one planner call (images in, a short JSON out); the real figure comes from usageMetadata when present. */
export const PLANNER_USD_ESTIMATE = 0.01;

export interface Estimate {
  requestedSeconds: number;
  /** 10 + (segments - 1) x 10: what the model really produces. */
  seconds: number;
  segments: number;
  /** Planner + video, from the rate card (~5,792 tok/s x $17.50 per million). Always an estimate. */
  usd: number;
  estimated: true;
  /** false when the length is invalid or over 40 s: runClip refuses it with 0 requests. */
  allowed: boolean;
  reason?: string;
}

/** Pure arithmetic: sends nothing. */
export function estimate(requestedSeconds: number): Estimate {
  if (!Number.isFinite(requestedSeconds) || requestedSeconds <= 0) {
    return { requestedSeconds, seconds: 0, segments: 0, usd: 0, estimated: true, allowed: false, reason: "length must be a positive number of seconds" };
  }
  const segments = segmentCount(requestedSeconds);
  const seconds = realSeconds(segments);
  const usd = estimateSeconds(seconds) + PLANNER_USD_ESTIMATE;
  const over = requestedSeconds > MAX_CLIP_SECONDS || seconds > MAX_CLIP_SECONDS;
  return { requestedSeconds, seconds, segments, usd, estimated: true, allowed: !over, ...(over ? { reason: `length over ${MAX_CLIP_SECONDS} s` } : {}) };
}
