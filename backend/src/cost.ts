import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type Cost = number | "unknown";

export type AttemptEntry =
  | { type: "intent"; model: string; inputHash: string; at: string }
  | { type: "submitted"; providerJobId: string; at: string }
  | { type: "result"; status: string; cost: Cost; isByok?: boolean; estimated?: boolean; error?: string; at: string };

export interface AttemptLog {
  path: string;
  append(entry: DistributiveOmit<AttemptEntry, "at">): void;
}

type DistributiveOmit<T, K extends string> = T extends unknown ? Omit<T, K> : never;

/** Append-only JSONL at <runsDir>/<runId>/attempts.jsonl; each line is flushed synchronously. */
export function createAttemptLog(runsDir: string, runId: string): AttemptLog {
  const dir = join(runsDir, runId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "attempts.jsonl");
  return {
    path,
    append(entry) {
      appendFileSync(path, JSON.stringify({ ...entry, at: new Date().toISOString() }) + "\n");
    },
  };
}

/** usage.cost as a number, else "unknown" — a missing cost is never recorded as 0. */
export function costOf(usage: { cost?: unknown } | null | undefined): Cost {
  const c = usage?.cost;
  return typeof c === "number" && Number.isFinite(c) ? c : "unknown";
}
