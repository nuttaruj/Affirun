import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import type { FetchLike } from "../src/openrouter/http.js";
import { assertCapable, createProvider, PROVIDER_NAMES, type ProviderName, type VideoEstimate } from "../src/providers/index.js";
import type { ProductInput } from "../src/plan/schema.js";
import { assertJobMatches, JobLockedError, jobDir, jobIdFor, loadJob, lockHolder, type JobMode } from "../src/pipeline/job.js";
import { costReport, runJob } from "../src/pipeline/run.js";

const backendRoot = fileURLToPath(new URL("..", import.meta.url));
const PLANNER_TTS_ESTIMATE = 0.05;

export interface MakeClipDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  runsDir?: string;
  baseDir?: string;
  out?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  /** false skips burned-in captions (ffmpeg without libass). */
  captions?: boolean;
}

async function loadProduct(dir: string): Promise<{ product: ProductInput; images: string[] }> {
  const p = JSON.parse(await readFile(join(dir, "product.json"), "utf8")) as Partial<ProductInput>;
  if (!p.title) throw new Error(`${dir}/product.json has no title`);
  const images = (await readdir(dir))
    .filter((f) => /^\d+\.(jpe?g|png|webp)$/i.test(f))
    .sort((a, b) => parseInt(a) - parseInt(b))
    .map((f) => join(dir, f));
  if (!images.length) throw new Error(`no image (1.jpg ...) in ${dir}`);
  return {
    product: { title: p.title, price: p.price ?? "", details: p.details ?? "", brandSpelling: p.brandSpelling },
    images,
  };
}

const usd = (n: number) => "$" + n.toFixed(4);

export async function main(argv: string[], deps: MakeClipDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    options: {
      product: { type: "string" },
      model: { type: "string" },
      provider: { type: "string", default: "gemini" },
      mode: { type: "string", default: "full" },
      resolution: { type: "string" },
      seconds: { type: "string" },
      "shot-seconds": { type: "string", default: "5" },
      job: { type: "string" },
      concurrency: { type: "string", default: "3" },
      "confirm-spend": { type: "boolean", default: false },
    },
  });
  if (!values.product || !values.model) {
    out("usage: make:clip --product samples/<slug> --model <videoModel> [--provider gemini|openrouter] [--mode full|compose] [--resolution 720p|480p] [--seconds 8|30] [--shot-seconds 5, compose only] [--job <id>] [--confirm-spend]");
    return 2;
  }
  if (values.mode !== "full" && values.mode !== "compose") throw new Error(`bad --mode ${values.mode} (full or compose)`);
  const provider = values.provider as ProviderName;
  if (!PROVIDER_NAMES.includes(provider)) throw new Error(`bad --provider ${values.provider} (gemini or openrouter)`);
  const mode: JobMode = values.mode;
  const full = mode === "full";
  const seconds = Number(values.seconds ?? (full ? "8" : "30"));
  // Full mode is one clip, so the "shot" is the whole video.
  const shotSeconds = full ? seconds : Number(values["shot-seconds"]);
  const concurrency = Number(values.concurrency);
  const resolution = values.resolution ?? (full ? "720p" : "480p");
  const model = values.model;
  if (full && (!Number.isInteger(seconds) || seconds <= 0)) throw new Error(`bad --seconds ${values.seconds}`);
  if (!full && (!Number.isInteger(seconds) || !Number.isInteger(shotSeconds) || shotSeconds <= 0 || seconds < shotSeconds || seconds % shotSeconds !== 0)) {
    throw new Error(`--seconds (${values.seconds}) must be a whole multiple of --shot-seconds (${values["shot-seconds"]})`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error(`bad --concurrency ${values.concurrency}`);

  const productDir = resolve(deps.baseDir ?? backendRoot, values.product);
  const runsDir = deps.runsDir ?? join(backendRoot, "runs");
  const jobId = values.job ?? jobIdFor({ productDir, mode, provider, model, resolution, seconds, shotSeconds });
  const shots = seconds / shotSeconds;

  const existing = await loadJob(runsDir, jobId);
  if (existing) assertJobMatches(existing, { mode, provider, model, resolution, seconds, shotSeconds });
  if (values["confirm-spend"]) {
    // Fail fast before any provider call; runJob's exclusive lock is the real guard.
    const holder = await lockHolder(runsDir, jobId);
    if (holder) {
      out(`job ${jobId} already running (pid ${holder}); no request sent`);
      return 1;
    }
  }
  if (existing?.state === "done" && existsSync(join(jobDir(runsDir, jobId), "final.mp4"))) {
    out(`job ${jobId} already done: ${join(jobDir(runsDir, jobId), "final.mp4")} (no request sent)`);
    return 0;
  }

  const { apiKey } = loadConfig(provider, deps.env ?? process.env, deps.env ? null : undefined);
  const prov = createProvider(provider, { apiKey, fetchImpl: deps.fetchImpl });
  const { product, images } = await loadProduct(productDir);
  assertCapable(await prov.video.capabilities(model), model, shotSeconds, resolution, full);
  const unknownEst = (e: VideoEstimate, audio: boolean) =>
    e.unknownReason === "token-priced" ? "unknown (token-priced)" : audio ? "unknown (no audio price)" : "unknown";

  if (!values["confirm-spend"] && full) {
    const e = await prov.video.estimate(model, seconds, resolution, { audio: true });
    const est = e.usd;
    out(`${model}  full mode 1 clip x ${seconds}s @ ${resolution} with audio  video estimate ${est === null ? unknownEst(e, true) : usd(est)}`);
    out(`planner ~$${PLANNER_TTS_ESTIMATE.toFixed(2)} (estimate; no TTS in full mode)`);
    out(`total estimate ${est === null ? "incomplete (>= " + usd(PLANNER_TTS_ESTIMATE) + ")" : usd(est + PLANNER_TTS_ESTIMATE)}`);
    out(`job ${jobId}; no request sent; re-run with --confirm-spend to spend this`);
    return 0;
  }
  if (!values["confirm-spend"]) {
    const e = await prov.video.estimate(model, shotSeconds, resolution, { audio: false });
    const video = e.usd === null ? null : e.usd * shots;
    out(`${model}  ${shots} shots x ${shotSeconds}s @ ${resolution}  video estimate ${video === null ? unknownEst(e, false) : usd(video)}`);
    out(`planner/TTS ~$${PLANNER_TTS_ESTIMATE.toFixed(2)} (estimate)`);
    out(`total estimate ${video === null ? "incomplete (>= " + usd(PLANNER_TTS_ESTIMATE) + ")" : usd(video + PLANNER_TTS_ESTIMATE)}`);
    out(`job ${jobId}; no request sent; re-run with --confirm-spend to spend this`);
    return 0;
  }

  let job;
  try {
    job = await runJob({
      provider: prov,
      runsDir,
      jobId,
      mode,
      product,
      images,
      model,
      resolution,
      seconds,
      shotSeconds,
      concurrency,
      captions: deps.captions,
      intervalMs: deps.intervalMs,
      sleep: deps.sleep,
      env: deps.env,
    });
  } catch (e) {
    if (e instanceof JobLockedError) {
      out(`${e.message}; no request sent`);
      return 1;
    }
    throw e;
  }
  const cost = costReport(job);
  const spent = `${usd(cost.total)}${cost.unknownCount ? ` + ${cost.unknownCount} unknown (${cost.unknown.join(", ")})` : ""}`;
  const dir = jobDir(runsDir, jobId);
  if (job.state === "done") {
    out(`job ${jobId} done: ${join(dir, "final.mp4")}  post: ${join(dir, "post.txt")}  cost ${spent}`);
    return 0;
  }
  out(`job ${jobId} ${job.state}: ${job.reason ?? ""}  cost ${spent}  (${join(dir, "job.json")})`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
