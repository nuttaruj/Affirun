import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Cost } from "../cost.js";

export type StepState = "pending" | "submitting" | "submitted" | "done" | "failed" | "needs_reconcile";
export type JobState = "running" | "done" | "failed" | "needs_reconcile" | "incomplete";

export interface AttemptCost {
  providerJobId?: string;
  status: string;
  cost: Cost;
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
}

export interface Job {
  version: 1;
  id: string;
  model: string;
  resolution: string;
  seconds: number;
  shotSeconds: number;
  state: JobState;
  reason?: string;
  plan: StepRecord;
  shots: ShotRecord[];
  voice: StepRecord & { duration?: number };
  compose: StepRecord;
}

export interface JobKey {
  productDir: string;
  model: string;
  resolution: string;
  seconds: number;
  shotSeconds: number;
}

/** Same product + model + resolution + length -> same job, so a double run reuses it. */
export function jobIdFor(k: JobKey): string {
  return createHash("sha256")
    .update([k.productDir, k.model, k.resolution, k.seconds, k.shotSeconds].join("\0"))
    .digest("hex")
    .slice(0, 12);
}

export const jobDir = (runsDir: string, id: string) => join(runsDir, id);

export function newJob(id: string, k: Omit<JobKey, "productDir">): Job {
  return {
    version: 1,
    id,
    model: k.model,
    resolution: k.resolution,
    seconds: k.seconds,
    shotSeconds: k.shotSeconds,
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
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export async function loadJob(runsDir: string, id: string): Promise<Job | null> {
  try {
    return JSON.parse(await readFile(join(jobDir(runsDir, id), "job.json"), "utf8")) as Job;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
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
