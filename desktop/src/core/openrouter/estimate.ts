import { PLANNER_USD_ESTIMATE, type Estimate } from "../clip/cost";
import { capSeconds } from "../plan/planner";
import { estimateCost, pickResolution, unsupportedReason, type VideoModelInfo } from "./video";

/**
 * Pure arithmetic over the catalog entry: sends nothing. Shaped like the Gemini Estimate so the confirm dialog reads either.
 * The length must be one of the model's supported_durations (there is no extend), else allowed:false.
 */
export function estimateOpenRouter(info: VideoModelInfo | undefined, requested: number): Estimate {
  const requestedSeconds = capSeconds(requested);
  const reason = unsupportedReason(info, info?.id ?? "?", requestedSeconds);
  const video = info && !reason ? estimateCost(info, requestedSeconds, pickResolution(info)) : null;
  if (reason || video === null) {
    return { requestedSeconds: requested, seconds: 0, segments: 0, usd: 0, estimated: true, allowed: false, reason: reason ?? "price unknown" };
  }
  return { requestedSeconds: requested, seconds: requestedSeconds, segments: 1, usd: video + PLANNER_USD_ESTIMATE, estimated: true, allowed: true };
}
