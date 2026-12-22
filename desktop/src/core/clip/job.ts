import type { Job } from "./db";
import type { SegmentedPlan } from "../plan/schema";
import type { ResolvedStyle } from "../style/catalog";

export type JobState = "planning" | "generating" | "done" | "failed" | "needs_reconcile" | "download_failed";
/** Not settled: a resume can continue these. */
export const UNFINISHED_STATES: ReadonlySet<string> = new Set<JobState>(["planning", "generating", "download_failed"]);
export type SegmentStatus = "pending" | "submitting" | "submitted" | "completed" | "failed";

export interface ClipSegment {
  /** Saved before the first poll: a rerun polls it and never resends. */
  interactionId?: string;
  status: SegmentStatus;
  /** Estimated USD of this segment once completed. */
  costUsd?: number;
  /** When the segment was seen completed; the date a salvaged clip carries. */
  finishedAt?: string;
}

/** Stored as one file per job under userData/jobs. It never holds an API key. */
export interface ClipJob extends Job {
  itemId: string;
  /** Real length: 10 + (segments - 1) x 10. */
  seconds: number;
  requestedSeconds: number;
  state: JobState;
  segments: ClipSegment[];
  plan?: SegmentedPlan;
  /** The style this clip was planned with, no `random` left. Saved once at the start; a resume reuses it and never resolves again. Absent on jobs saved before styles. */
  style?: ResolvedStyle;
  plannerCostUsd?: number;
  /** Gemini planner model that produced the plan (or the billed rejected plan). Absent for OpenRouter and for jobs saved before fallback. */
  plannerModel?: string;
  /** Planner models left without a plan: `busy` = retries used up, `schema` = the model refused the response schema (400). */
  plannerSkipped?: { model: string; why: "busy" | "schema" }[];
  /** planner + completed segments, always an estimate. */
  costUsd: number;
  costEstimated: true;
  /** Started by the autopilot, so its switch is the consent to finish it. A clip the owner started is only ever paid for on the owner's click. */
  auto?: true;
  /** What the whole clip was expected to cost when it began (the daily limit counts an unfinished clip at this). Absent on older jobs. */
  estimateUsd?: number;
  reason?: string;
  /** Id of the VideoRecord (equals the job id) once done. */
  videoId?: string;
  /** When the raw clip was saved (a salvaged clip: when its last good segment finished). The product cooldown reads this date. */
  videoCreatedAt?: string;
  /** Id of the second VideoRecord: the clip with the text burned in. The raw clip (`videoId`) is always kept. Absent when no text was added or it failed. */
  overlayVideoId?: string;
  /** Absent = gemini. An openrouter job has one segment; its `interactionId` is the OpenRouter video job id. */
  provider?: "openrouter";
  /** OpenRouter video model id (never a key). */
  model?: string;
  /** The user deleted the clip: the row stays for the cost total but is no longer listed. */
  dismissed?: boolean;
  /** Set once the clip files and `<jobId>.json` were finalized; a resume or reopen never does it again. */
  publishedAt?: string;
  /** Free GET attempts made by recoverJobs; it stops after 3. */
  recoverTries?: number;
}

export interface ClipProgress {
  jobId: string;
  state: JobState;
  segmentsDone: number;
  segmentsTotal: number;
  message?: string;
  /** User-facing line that replaces the stage text while it is set (e.g. the planner is being retried). */
  notice?: string;
}

export interface ClipResult {
  jobId: string;
  state: JobState;
  seconds: number;
  /** Present when state is "done". */
  blob?: Blob;
  caption?: string;
  hashtags?: string[];
  costUsd: number;
  costEstimated: true;
  reason?: string;
}

export const segmentsDone = (j: ClipJob) => j.segments.filter((s) => s.status === "completed").length;

export function totalCost(j: ClipJob): number {
  return (j.plannerCostUsd ?? 0) + j.segments.reduce((a, s) => a + (s.costUsd ?? 0), 0);
}

export function isClipJob(j: Job): j is ClipJob {
  return typeof j.itemId === "string" && Array.isArray(j.segments) && typeof j.state === "string";
}
