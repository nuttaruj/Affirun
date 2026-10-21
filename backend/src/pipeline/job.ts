import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Cost } from "../cost.js";
import { DEFAULT_BASE_SECONDS, DEFAULT_EXTEND_SECONDS } from "../plan/planner.js";
import type { ProviderName } from "../providers/types.js";

export type StepState = "pending" | "submitting" | "submitted" | "done" | "failed" | "needs_reconcile";
export type JobState = "running" | "done" | "failed" | "needs_reconcile" | "incomplete";

export interface AttemptCost {
  providerJobId?: string;
  status: string;
  cost: Cost;
  /** Computed from a rate card or guessed, not billed by the provider. */
  estimated?: boolean;
}

export interface StepRecord {
  state: StepState;
  reason?: string;
  file?: string;
  costs: AttemptCost[];
}

export interface ShotRecord extends StepRecord {
  providerJobId?: string;
  attempts: number;
  /** Provider jobs that ended failed/cancelled/expired before the retry. */
  failedJobIds: string[];
  /** Full mode with extensions: the provider job id of every segment, in order, recorded before it is polled. */
  segmentIds?: string[];
}

/** full: one video job whose audio comes from the model; compose: shots + TTS + ffmpeg. A job without `mode` is compose. */
export type JobMode = "full" | "compose";

export interface Job {
  version: 1;
  id: string;
  mode?: JobMode;
  /** A job without `provider` ran on OpenRouter. */
  provider?: ProviderName;
  model: string;
  resolution: string;
  seconds: number;
  shotSeconds: number;
  /** Only a job on a provider that extends clips (gemini full mode): the segment lengths its plan was made for. */
  baseSeconds?: number;
  extendSeconds?: number;
  state: JobState;
  reason?: string;
  plan: StepRecord;
  shots: ShotRecord[];
  voice: StepRecord & { duration?: number };
  compose: StepRecord;
  /** Full mode: what ffprobe found in final.mp4 (absent when ffprobe is unavailable). */
  media?: { duration: number; hasAudio: boolean };
}

export interface JobKey {
  productDir: string;
  mode?: JobMode;
  provider?: ProviderName;
  model: string;
  resolution: string;
  seconds: number;
  shotSeconds: number;
  /** Set only for a provider that extends clips (gemini full mode); omitted keys leave every other id unchanged. */
  baseSeconds?: number;
  extendSeconds?: number;
}

/** Same product + model + resolution + length -> same job, so a double run reuses it. */
export function jobIdFor(k: JobKey): string {
  return createHash("sha256")
    .update([k.productDir, ...(k.mode === "full" ? ["full"] : []), ...(k.provider && k.provider !== "openrouter" ? [k.provider] : []), k.model, k.resolution, k.seconds, k.shotSeconds, ...(k.baseSeconds !== undefined && k.extendSeconds !== undefined ? ["segments", k.baseSeconds, k.extendSeconds] : [])].join("\0"))
    .digest("hex")
    .slice(0, 12);
}

export const jobDir = (runsDir: string, id: string) => join(runsDir, id);

export function newJob(id: string, k: Omit<JobKey, "productDir">): Job {
  return {
    version: 1,
    id,
    mode: k.mode ?? "compose",
    ...(k.provider && k.provider !== "openrouter" ? { provider: k.provider } : {}),
    model: k.model,
    resolution: k.resolution,
    seconds: k.seconds,
    shotSeconds: k.shotSeconds,
    ...(k.baseSeconds !== undefined && k.extendSeconds !== undefined ? { baseSeconds: k.baseSeconds, extendSeconds: k.extendSeconds } : {}),
    state: "running",
    plan: { state: "pending", costs: [] },
    shots: [],
    voice: { state: "pending", costs: [] },
    compose: { state: "pending", costs: [] },
  };
}

/** Write tmp + rename so a crash never leaves a half-written file. */
export async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // Unique per call: the CLI and the API server are separate processes writing the same file.
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export async function loadJob(runsDir: string, id: string): Promise<Job | null> {
  try {
    return JSON.parse(await readFile(join(jobDir(runsDir, id), "job.json"), "utf8")) as Job;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** A resume must use the stored job's parameters: shots from two models must never mix in one job. */
export function assertJobMatches(job: Job, k: Omit<JobKey, "productDir">): void {
  const diffs = (["mode", "provider", "model", "resolution", "seconds", "shotSeconds"] as const)
    .map((f) => [f, f === "mode" ? job.mode ?? "compose" : f === "provider" ? job.provider ?? "openrouter" : job[f], f === "mode" ? k.mode ?? "compose" : f === "provider" ? k.provider ?? "openrouter" : k[f]] as const)
    .filter(([, stored, req]) => stored !== req)
    .map(([f, stored, req]) => `${f}: stored ${stored}, requested ${req}`);
  if (k.baseSeconds !== undefined && k.extendSeconds !== undefined) {
    // A job saved before these fields existed used the defaults.
    const stored = { baseSeconds: job.baseSeconds ?? DEFAULT_BASE_SECONDS, extendSeconds: job.extendSeconds ?? DEFAULT_EXTEND_SECONDS };
    for (const f of ["baseSeconds", "extendSeconds"] as const) if (stored[f] !== k[f]) diffs.push(`${f}: stored ${stored[f]}, requested ${k[f]}`);
  }
  if (diffs.length) throw new Error(`job ${job.id} parameter mismatch (${diffs.join("; ")}); use a new --job id or the stored values`);
}

export class JobLockedError extends Error {
  constructor(
    jobId: string,
    readonly pid: number | null,
  ) {
    super(`job ${jobId} already running${pid ? ` (pid ${pid})` : ""}`);
    this.name = "JobLockedError";
  }
}

const lockPath = (runsDir: string, id: string) => join(jobDir(runsDir, id), ".lock");

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

/** The pid holding a live lock on the job, or null when free or stale. Read-only. */
export async function lockHolder(runsDir: string, id: string): Promise<number | null> {
  try {
    const raw = await readFile(lockPath(runsDir, id), "utf8");
    const pid = (JSON.parse(raw) as { pid?: unknown }).pid;
    return typeof pid === "number" && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Exclusive per-job lock (`runs/<id>/.lock`, created with O_EXCL, holding pid + startedAt).
 * A lock whose pid is gone is stale and taken over. Returns the release function.
 */
export async function acquireLock(runsDir: string, id: string): Promise<() => Promise<void>> {
  const path = lockPath(runsDir, id);
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await open(path, "wx");
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      } finally {
        await fh.close();
      }
      return () => rm(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let raw = "";
    let pid: number | null = null;
    try {
      raw = await readFile(path, "utf8");
      const p = (JSON.parse(raw) as { pid?: unknown }).pid;
      pid = typeof p === "number" ? p : null;
    } catch {
      // unreadable or half-written: its creator is still writing, treat as held
    }
    if (pid !== null && pidAlive(pid)) throw new JobLockedError(id, pid);
    if (pid === null) {
      // No readable pid: a creator mid-write holds it; one that crashed mid-write left it older than this.
      const age = Date.now() - (await stat(path).then((s) => s.mtimeMs, () => Date.now()));
      if (age < 10_000) throw new JobLockedError(id, null);
    }
    // Stale: remove only if it is still the same dead holder's file, then retry the exclusive create.
    if ((await readFile(path, "utf8").catch(() => "")) === raw) await rm(path, { force: true });
  }
  throw new JobLockedError(id, null);
}

/** Saves are queued so parallel steps never race on the tmp file. */
export function createJobStore(runsDir: string, job: Job): { save(): Promise<void> } {
  const path = join(jobDir(runsDir, job.id), "job.json");
  let chain: Promise<void> = Promise.resolve();
  return {
    save() {
      chain = chain.then(() => writeAtomic(path, JSON.stringify(job, null, 2)));
      return chain;
    },
  };
}
