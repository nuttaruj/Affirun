import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { loadConfig } from "../src/config.js";
import { createAttemptLog, type Cost } from "../src/cost.js";
import { createClient, type FetchLike } from "../src/openrouter/http.js";
import {
  assertAudioCapable,
  assertSupported,
  downloadVideo,
  estimateCost,
  imageToDataUri,
  isTokenPriced,
  listVideoModels,
  pollVideo,
  submitVideo,
} from "../src/openrouter/video.js";

const execFileP = promisify(execFile);
const backendRoot = fileURLToPath(new URL("..", import.meta.url));

export interface ProbeInfo {
  duration: string;
  fps: string;
  size: string;
  audio?: boolean;
}

export interface ProbeDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  runsDir?: string;
  baseDir?: string;
  out?: (line: string) => void;
  ffprobe?: (file: string) => Promise<ProbeInfo>;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
}

export async function ffprobeInfo(file: string): Promise<ProbeInfo> {
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type,width,height,r_frame_rate:format=duration",
    "-of", "json",
    file,
  ]);
  const j = JSON.parse(stdout) as {
    streams?: { codec_type?: string; width?: number; height?: number; r_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const s = j.streams?.find((x) => x.codec_type === "video");
  const [n, d] = (s?.r_frame_rate ?? "").split("/").map(Number);
  const fps = n && d ? (n / d).toFixed(2) : "?";
  return {
    duration: j.format?.duration ? Number(j.format.duration).toFixed(2) + "s" : "?",
    fps,
    size: s?.width && s?.height ? `${s.width}x${s.height}` : "?",
    audio: !!j.streams?.some((x) => x.codec_type === "audio"),
  };
}

async function loadProduct(dir: string): Promise<{ title: string; imagePath: string }> {
  const product = JSON.parse(await readFile(join(dir, "product.json"), "utf8")) as { title?: string };
  if (!product.title) throw new Error(`${dir}/product.json has no title`);
  const images = (await readdir(dir)).filter((f) => /^\d+\.(jpe?g|png|webp)$/i.test(f)).sort();
  if (!images[0]) throw new Error(`no image (1.jpg ...) in ${dir}`);
  return { title: product.title, imagePath: join(dir, images[0]) };
}

export async function main(argv: string[], deps: ProbeDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    options: {
      product: { type: "string" },
      models: { type: "string" },
      resolution: { type: "string", default: "480p" },
      duration: { type: "string", default: "5" },
      audio: { type: "boolean", default: false },
      "prompt-file": { type: "string" },
      "confirm-spend": { type: "boolean", default: false },
    },
  });
  if (!values.product || !values.models) {
    out("usage: probe:video --product samples/<slug> --models <id,id> [--resolution 480p] [--duration 5] [--audio] [--prompt-file <file>] [--confirm-spend]");
    return 2;
  }
  const baseDir = deps.baseDir ?? backendRoot;
  const runsDir = deps.runsDir ?? join(backendRoot, "runs");
  const modelIds = values.models.split(",").map((s) => s.trim()).filter(Boolean);
  const duration = Number(values.duration);
  const resolution = values.resolution as string;
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`bad --duration ${values.duration}`);

  const env = deps.env ?? process.env;
  const { apiKey } = loadConfig(env, deps.env ? null : undefined);
  const client = createClient({ apiKey, fetchImpl: deps.fetchImpl });
  const product = await loadProduct(resolve(baseDir, values.product));
  const catalog = await listVideoModels(client);

  const audio = values.audio === true;
  const infos = modelIds.map((id) => {
    const info = assertSupported(catalog.find((m) => m.id === id), id, duration, resolution);
    return audio ? assertAudioCapable(info) : info;
  });
  const promptOverride = values["prompt-file"] ? (await readFile(resolve(baseDir, values["prompt-file"]), "utf8")).trim() : undefined;
  if (promptOverride === "") throw new Error(`${values["prompt-file"]} is empty`);

  if (!values["confirm-spend"]) {
    let total = 0;
    let known = true;
    for (const info of infos) {
      const est = estimateCost(info, duration, resolution, { audio });
      out(`${info.id}  ${duration}s @ ${resolution}${audio ? " with audio" : ""}  estimate ${est === null ? (isTokenPriced(info) ? "unknown (token-priced)" : audio ? "unknown (no audio price)" : "unknown") : "$" + est.toFixed(4)}`);
      if (est === null) known = false;
      else total += est;
    }
    out(`total estimate ${known ? "$" + total.toFixed(4) : "incomplete (>= $" + total.toFixed(4) + ")"}`);
    out("no request sent; re-run with --confirm-spend to spend this");
    return 0;
  }

  const imageDataUri = await imageToDataUri(product.imagePath);
  const prompt = promptOverride ?? `A hand holds and demonstrates the product (${product.title}) in a bright, clean setting; the product stays exactly as in the image. Vertical video.`;
  const ffprobe = deps.ffprobe ?? ffprobeInfo;

  const rows = await Promise.all(
    modelIds.map(async (model) => {
      const runId = randomUUID();
      const log = createAttemptLog(runsDir, runId);
      const outPath = join(runsDir, runId, "video.mp4");
      let cost: Cost = "unknown";
      try {
        const id = await submitVideo(
          client,
          { model, prompt, imageDataUri, duration, resolution, aspectRatio: "9:16", generateAudio: audio },
          log,
        );
        const st = await pollVideo(client, id, { intervalMs: deps.intervalMs, sleep: deps.sleep, log });
        cost = st.cost;
        if (st.status !== "completed") return [model, String(st.cost), `${st.status}: ${st.error ?? ""}`, "-"];
        await downloadVideo(client, id, outPath, { log, cost: st.cost });
        const p = await ffprobe(outPath);
        return [model, String(st.cost), `${p.duration} ${p.fps}fps ${p.size}${p.audio === undefined ? "" : p.audio ? " audio" : " no-audio"}`, outPath];
      } catch (e) {
        return [model, String(cost), `error: ${e instanceof Error ? e.message : String(e)}`, "-"];
      }
    }),
  );
  out(["model", "cost", "ffprobe", "output"].join(" | "));
  for (const r of rows) out(r.join(" | "));
  return 0;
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
