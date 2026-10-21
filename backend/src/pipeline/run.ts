import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createAttemptLog, type AttemptLog } from "../cost.js";
import { compose, TimingError } from "../media/compose.js";
import { probe } from "../media/ffprobe.js";
import type { Caption } from "../media/ass.js";
import { HttpError, isRateLimit, isRejection, NetworkError, type OpenRouterClient } from "../openrouter/http.js";
import { speak } from "../openrouter/tts.js";
import { downloadVideo, imageToDataUri, pollVideo, submitVideo } from "../openrouter/video.js";
import { PlanError, planClip, planFull } from "../plan/planner.js";
import type { CreativePlan, FullPlan, ProductInput } from "../plan/schema.js";
import {
  acquireLock,
  assertJobMatches,
  createJobStore,
  jobDir,
  loadJob,
  newJob,
  writeAtomic,
  type AttemptCost,
  type Job,
  type JobMode,
  type JobState,
  type StepRecord,
} from "./job.js";

export const MAX_SHOT_ATTEMPTS = 2;
/** Tries per submit when the provider answers 429 (nothing was created); not counted as a shot attempt. */
export const MAX_RATE_LIMIT_TRIES = 3;

export interface RunOptions {
  client: OpenRouterClient;
  /** Default "compose" for direct callers; make:clip defaults to "full". */
  mode?: JobMode;
  runsDir: string;
  jobId: string;
  product: ProductInput;
  images: string[];
  model: string;
  resolution: string;
  seconds: number;
  shotSeconds: number;
  concurrency?: number;
  /** false skips burned-in captions (ffmpeg without the subtitles filter). */
  captions?: boolean;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** First 429 backoff; doubles per retry. Default 1000. */
  retryBaseMs?: number;
  env?: NodeJS.ProcessEnv;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Wraps an attempt log to learn whether a request was sent and what result it logged. */
function capture(base: AttemptLog) {
  const seen = { intent: false, results: [] as AttemptCost[] };
  const log: AttemptLog = {
    path: base.path,
    append(entry) {
      if (entry.type === "intent") seen.intent = true;
      if (entry.type === "result") seen.results.push({ status: entry.status, cost: entry.cost });
      base.append(entry);
    },
  };
  return { log, seen };
}

/** Shot k caption spans [k*shotSeconds, min((k+1)*shotSeconds, voiceDuration)]; none past the voice. */
export function buildCaptions(plan: CreativePlan, shotSeconds: number, voiceDuration: number): Caption[] {
  const out: Caption[] = [];
  for (const c of plan.captions) {
    const start = c.shotIndex * shotSeconds;
    const end = Math.min((c.shotIndex + 1) * shotSeconds, voiceDuration);
    if (end > start) out.push({ start, end, text: c.text });
  }
  return out;
}

function summarize(costs: AttemptCost[], label: string) {
  let total = 0;
  const unknown: string[] = [];
  costs.forEach((c, i) => {
    if (c.cost === "unknown") unknown.push(`${label} attempt ${i + 1}${c.providerJobId ? ` (${c.providerJobId})` : ""}`);
    else total += c.cost;
  });
  return { total, attempts: costs, unknown };
}

export function costReport(job: Job) {
  const plan = summarize(job.plan.costs, "plan");
  const video = job.shots.map((s, i) => summarize(s.costs, `shot ${i}`));
  const tts = summarize(job.voice.costs, "tts");
  const all = [plan, tts, ...video];
  const unknown = all.flatMap((s) => s.unknown);
  return {
    jobId: job.id,
    state: job.state,
    currency: "USD",
    total: all.reduce((a, s) => a + s.total, 0),
    unknownCount: unknown.length,
    unknown,
    steps: {
      plan,
      video: { total: video.reduce((a, s) => a + s.total, 0), shots: video },
      tts,
    },
  };
}

/** One process per job: the lock is held for the whole run, so a second run makes no provider call. */
export async function runJob(o: RunOptions): Promise<Job> {
  const release = await acquireLock(o.runsDir, o.jobId);
  try {
    return await runLocked(o);
  } finally {
    await release();
  }
}

async function runLocked(o: RunOptions): Promise<Job> {
  const dir = jobDir(o.runsDir, o.jobId);
  const mode: JobMode = o.mode ?? "compose";
  const params = { mode, model: o.model, resolution: o.resolution, seconds: o.seconds, shotSeconds: o.shotSeconds };
  const stored = await loadJob(o.runsDir, o.jobId);
  if (stored) assertJobMatches(stored, params);
  const job = stored ?? newJob(o.jobId, params);
  const store = createJobStore(o.runsDir, job);
  const baseLog = createAttemptLog(o.runsDir, o.jobId);
  const finalPath = join(dir, "final.mp4");
  const planPath = join(dir, "plan.json");
  const notes: string[] = [];
  let stopped = false;
  const halt = () => {
    stopped = true;
  };
  const stop = (rec: StepRecord, state: "failed" | "needs_reconcile", reason: string) => {
    rec.state = state;
    rec.reason = reason;
    halt();
  };
  const rel = (p: string) => p.slice(dir.length + 1);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  job.state = "running";
  delete job.reason;
  await store.save();

  // A request that was marked in flight but never answered may have been billed: never blind-resend.
  const settleInFlight = (rec: StepRecord, what: string) => {
    if (rec.state === "submitting") {
      rec.costs.push({ status: "needs_reconcile", cost: "unknown" });
      stop(rec, "needs_reconcile", `${what} was in flight when the previous run ended; check the provider dashboard`);
    }
  };

  // ---- plan ----
  let plan: CreativePlan | null = null;
  let fullPlan: FullPlan | null = null;
  settleInFlight(job.plan, "planner request");
  if (job.plan.state === "done") {
    if (existsSync(planPath)) {
      const raw = JSON.parse(await readFile(planPath, "utf8"));
      if (mode === "full") fullPlan = raw as FullPlan;
      else plan = raw as CreativePlan;
    } else stop(job.plan, "failed", "plan.json is missing");
  } else if (job.plan.state === "pending") {
    job.plan.state = "submitting";
    await store.save();
    const cap = capture(baseLog);
    try {
      let made: CreativePlan | FullPlan;
      if (mode === "full") made = fullPlan = await planFull(o.client, o.product, o.images, { seconds: o.seconds, log: cap.log });
      else made = plan = await planClip(o.client, o.product, o.images, { targetSeconds: o.seconds, shotSeconds: o.shotSeconds, log: cap.log });
      job.plan.costs.push(...cap.seen.results);
      await writeAtomic(planPath, JSON.stringify(made, null, 2));
      job.plan.state = "done";
      job.plan.file = rel(planPath);
      const count = fullPlan ? 1 : plan!.shots.length;
      job.shots = Array.from({ length: count }, () => ({ state: "pending", attempts: 0, costs: [], failedJobIds: [] }));
    } catch (e) {
      job.plan.costs.push(...cap.seen.results);
      if (e instanceof PlanError) stop(job.plan, "failed", e.message);
      else if (cap.seen.intent && !isRejection(e)) stop(job.plan, "needs_reconcile", msg(e));
      else stop(job.plan, "failed", msg(e));
    }
    await store.save();
  }

  // ---- shots + voice, in parallel ----
  // One video spec per shot: compose mode has N silent shots, full mode one clip with model audio.
  const specs: { prompt: string; duration: number; audio: boolean }[] = fullPlan
    ? [{ prompt: fullPlan.videoPrompt, duration: o.seconds, audio: true }]
    : (plan?.shots ?? []).map((sh) => ({ prompt: sh.prompt, duration: o.shotSeconds, audio: false }));
  if ((plan || fullPlan) && !stopped) {
    const images = await Promise.all((mode === "full" ? o.images.slice(0, 1) : o.images).map(imageToDataUri));
    // A step that already failed or may have been billed ends the job: spend nothing more on its siblings.
    if ([job.voice, ...job.shots].some((r) => r.state === "failed" || r.state === "needs_reconcile")) halt();

    const runVoice = async () => {
      const v = job.voice;
      settleInFlight(v, "speech request");
      if (v.state === "done" && v.file && existsSync(join(dir, v.file))) return;
      if (v.state !== "pending" || stopped) return;
      v.state = "submitting";
      await store.save();
      const cap = capture(baseLog);
      try {
        const r = await speak(o.client, plan!.narration, { outPath: join(dir, "voice.wav"), log: cap.log });
        v.costs.push({ providerJobId: r.generationId, status: "completed", cost: r.cost });
        v.file = rel(r.path);
        v.duration = r.duration;
        v.state = "done";
      } catch (e) {
        v.costs.push(...cap.seen.results);
        if (cap.seen.intent && !isRejection(e)) stop(v, "needs_reconcile", msg(e));
        else stop(v, "failed", msg(e));
      }
      await store.save();
    };

    const runShot = async (i: number) => {
      const s = job.shots[i]!;
      const spec = specs[i]!;
      const outPath = mode === "full" ? finalPath : join(dir, `shot-${i}.mp4`);
      settleInFlight(s, `shot ${i} submit`);
      for (;;) {
        if (s.file && existsSync(join(dir, s.file))) {
          s.state = "done";
          await store.save();
          return;
        }
        if (s.state === "failed" || s.state === "needs_reconcile") return;
        if (stopped) return;

        if (!s.providerJobId) {
          if (s.attempts >= MAX_SHOT_ATTEMPTS) {
            stop(s, "failed", s.reason ?? "no attempts left");
            await store.save();
            return;
          }
          s.attempts++;
          s.state = "submitting";
          await store.save();
          for (let tries = 1; ; tries++) {
            const cap = capture(baseLog);
            try {
              s.providerJobId = await submitVideo(
                o.client,
                {
                  model: o.model,
                  prompt: spec.prompt,
                  imageDataUri: images[i % images.length]!,
                  duration: spec.duration,
                  resolution: o.resolution,
                  aspectRatio: "9:16",
                  generateAudio: spec.audio,
                },
                cap.log,
              );
              s.state = "submitted";
              await store.save();
              break;
            } catch (e) {
              if (isRateLimit(e)) {
                // 429: nothing was created. Back off and retry without burning the shot's one retry.
                if (tries < MAX_RATE_LIMIT_TRIES) {
                  await sleep((o.retryBaseMs ?? 1000) * 2 ** (tries - 1));
                  continue;
                }
                s.attempts--;
                s.state = "pending";
                s.reason = `rate limited (429) ${tries} times: ${msg(e)}`;
                notes.push(`shot ${i}: ${s.reason}`);
                halt();
                await store.save();
                return;
              }
              if (!cap.seen.intent && (e instanceof NetworkError || (e instanceof HttpError && !isRejection(e)))) {
                // Catalog lookup failed (5xx/network) before the intent line: nothing was sent, so retry like a 429.
                if (tries < MAX_RATE_LIMIT_TRIES) {
                  await sleep((o.retryBaseMs ?? 1000) * 2 ** (tries - 1));
                  continue;
                }
                stop(s, "failed", `catalog unavailable: ${msg(e)}`);
                await store.save();
                return;
              }
              if (cap.seen.intent && !isRejection(e)) {
                // 5xx / network / timeout with no provider job id: the provider may have accepted it.
                s.costs.push(...cap.seen.results);
                stop(s, "needs_reconcile", `submit may have reached the provider: ${msg(e)}`);
              } else {
                // 400/401/402/422...: refused, nothing charged. Not retried: the same request fails the same way.
                s.costs.push({ status: "rejected", cost: 0 });
                stop(s, "failed", msg(e));
              }
              await store.save();
              return;
            }
          }
        }

        const id = s.providerJobId;
        let st;
        try {
          st = await pollVideo(o.client, id, { intervalMs: o.intervalMs, sleep, log: baseLog });
        } catch (e) {
          // The paid job may still be running: keep providerJobId and state "submitted" so a rerun resumes polling.
          notes.push(`shot ${i} (${id}): ${msg(e)}`);
          return;
        }
        if (!s.costs.some((c) => c.providerJobId === id)) s.costs.push({ providerJobId: id, status: st.status, cost: st.cost });
        if (st.status === "completed") {
          try {
            await downloadVideo(o.client, id, outPath, { log: baseLog, cost: st.cost });
          } catch (e) {
            notes.push(`shot ${i} (${id}) download: ${msg(e)}`);
            await store.save();
            return;
          }
          s.file = rel(outPath);
          s.state = "done";
          await store.save();
          return;
        }
        s.failedJobIds.push(id);
        delete s.providerJobId;
        s.reason = `provider job ${id} ${st.status}${st.error ? `: ${st.error}` : ""}`;
        s.state = "pending";
        await store.save();
      }
    };

    const shotTasks = specs.map((_, i) => () => runShot(i));
    const tasks = fullPlan ? shotTasks : [runVoice, ...shotTasks];
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const t = tasks[next++]!;
        try {
          await t();
        } catch (e) {
          notes.push(msg(e));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 3, tasks.length) }, worker));
    for (const s of job.shots) if (s.state === "failed" && s.attempts >= MAX_SHOT_ATTEMPTS) s.reason ??= "failed twice";
    await store.save();
  }

  // ---- compose ----
  const c = job.compose;
  if (fullPlan && !stopped && job.shots.length === 1 && job.shots[0]!.state === "done" && c.state !== "done") {
    // The downloaded clip is the deliverable. ffprobe is optional: without it we skip the audio check.
    let media: Job["media"];
    let invalid: string | undefined;
    try {
      const m = await probe(finalPath, o.env);
      media = { duration: m.duration, hasAudio: m.hasAudio };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") notes.push(`ffprobe unavailable, skipped media check: ${msg(e)}`);
      else invalid = msg(e);
    }
    if (media) job.media = media;
    if (invalid) {
      stop(c, "failed", `invalid video file: ${invalid}`);
    } else if (media && !media.hasAudio) {
      stop(c, "failed", "model returned no audio");
    } else {
      c.state = "done";
      c.file = rel(finalPath);
    }
    await store.save();
  }
  if (fullPlan && c.state === "done") {
    await writeAtomic(join(dir, "post.txt"), `${fullPlan.postCaption}\n\n${fullPlan.hashtags.join(" ")}\n`);
  }
  if (plan && !fullPlan && !stopped && job.voice.state === "done" && job.shots.every((s) => s.state === "done")) {
    if (!(c.state === "done" && existsSync(finalPath))) {
      const tmpOut = join(dir, "final.tmp.mp4");
      try {
        await compose({
          clips: job.shots.map((s) => join(dir, s.file!)),
          voice: join(dir, job.voice.file!),
          captions: o.captions === false ? undefined : buildCaptions(plan, o.shotSeconds, job.voice.duration ?? 0),
          out: tmpOut,
          env: o.env,
        });
        await rename(tmpOut, finalPath);
        c.state = "done";
        c.file = rel(finalPath);
      } catch (e) {
        if (e instanceof TimingError) stop(c, "failed", e.message);
        else notes.push(`compose: ${msg(e)}`);
      }
    }
    if (c.state === "done") {
      await writeAtomic(join(dir, "post.txt"), `${plan.postCaption}\n\n${plan.hashtags.join(" ")}\n`);
    }
  }

  // ---- final state ----
  const steps: [string, StepRecord][] = [["plan", job.plan], ["voice", job.voice], ...job.shots.map((s, i): [string, StepRecord] => [`shot ${i}`, s]), ["compose", c]];
  const reasons = (st: StepRecord["state"]) =>
    steps.filter(([, r]) => r.state === st).map(([n, r]) => `${n}: ${r.reason ?? st}`);
  let state: JobState;
  let reason: string | undefined;
  if (reasons("needs_reconcile").length) {
    state = "needs_reconcile";
    reason = [...reasons("needs_reconcile"), ...reasons("failed")].join("; ");
  } else if (reasons("failed").length) {
    state = "failed";
    reason = reasons("failed").join("; ");
  } else if (c.state === "done") {
    state = "done";
  } else {
    state = "incomplete";
    reason = notes.join("; ") || "not finished";
  }
  job.state = state;
  if (reason) job.reason = reason;
  await store.save();
  await writeAtomic(join(dir, "cost.json"), JSON.stringify(costReport(job), null, 2));
  return job;
}
