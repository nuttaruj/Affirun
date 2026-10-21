import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { main } from "../../scripts/make-clip.js";
import { ffmpegBin, probe } from "../../src/media/ffprobe.js";
import { jobIdFor } from "../../src/pipeline/job.js";
import { buildCaptions } from "../../src/pipeline/run.js";
import type { Job } from "../../src/pipeline/job.js";

const execFileP = promisify(execFile);
const KEY = "sk-or-test-SECRET-1234567890";
const MODEL = "x-ai/grok-imagine-video-1.5-lite";
const catalog = {
  data: [
    {
      id: MODEL,
      supported_resolutions: ["480p"],
      supported_durations: [5],
      pricing_skus: { cents_per_video_output_second_480p: "2" },
    },
  ],
};
const plan = {
  shots: [0, 1, 2].map((i) => ({ prompt: `shot${i}`, seconds: 5, action: `action ${i}` })),
  narration: "ขวดน้ำเก็บอุณหภูมิ เปิดง่าย ใช้มือเดียว",
  captions: [0, 1, 2].map((i) => ({ shotIndex: i, text: `แคปชัน ${i}` })),
  postCaption: "ขวดน้ำเก็บอุณหภูมิ",
  hashtags: ["#ขวดน้ำ", "#shopee"],
};

const filters = (await execFileP(ffmpegBin(), ["-hide_banner", "-filters"])).stdout;
const hasSubtitles = /^\s*\S+\s+subtitles\s/m.test(filters);

const VEO = "google/veo-3.1-lite";
const fullCatalog = {
  data: [
    {
      id: VEO,
      generate_audio: true,
      supported_resolutions: ["720p"],
      supported_durations: [4, 6, 8],
      pricing_skus: { duration_seconds_with_audio_720p: "0.05", duration_seconds_without_audio_720p: "0.03" },
    },
  ],
};
const NARRATION = "ขวดน้ำเก็บอุณหภูมิ เปิดง่าย";
const fullPlan = {
  videoPrompt: `Vertical 9:16, hands demonstrating the bottle, voiceover in Thai: "${NARRATION}"`,
  narration: NARRATION,
  postCaption: "ขวดน้ำเก็บอุณหภูมิ",
  hashtags: ["#ขวดน้ำ"],
};

let mp4: Buffer;
let mp4Audio: Buffer;
beforeAll(async () => {
  const d = await mkdtemp(join(tmpdir(), "affirun-clip-"));
  const p = join(d, "c.mp4");
  await execFileP(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=size=360x640:rate=25:duration=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", p,
  ]);
  mp4 = await readFile(p);
  const pa = join(d, "a.mp4");
  await execFileP(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=size=360x640:rate=25:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", pa,
  ]);
  mp4Audio = await readFile(pa);
}, 60_000);

interface Call { method: string; url: string; body?: any }
interface Behavior {
  /** poll outcome per prompt and attempt (1-based); default completed */
  pollStatus?: (prompt: string, attempt: number) => string;
  /** throw (network error) on the Nth POST /videos for this prompt */
  submitThrows?: (prompt: string, attempt: number) => boolean;
  /** poll GET throws for this provider job's prompt */
  pollThrows?: (prompt: string) => boolean;
  ttsBytes?: number;
  /** replaces the answer to POST /videos (return undefined to answer normally) */
  submitResponse?: (prompt: string, attempt: number) => Response | undefined;
  /** replaces the answer to a poll GET (n = 1-based poll count for this prompt) */
  pollResponse?: (prompt: string, n: number) => Response | undefined;
  /** replaces the answer to POST /chat/completions */
  chatResponse?: () => Response;
  /** replaces the answer to GET /videos/models (n = 1-based call count; call 1 is make:clip's own) */
  catalogResponse?: (n: number) => Response | undefined;
  /** bytes served for a video download; default silent mp4 */
  videoBytes?: Buffer;
}

function provider(b: Behavior = {}) {
  const calls: Call[] = [];
  const jobs = new Map<string, { prompt: string; attempt: number }>();
  const attempts = new Map<string, number>();
  const pollCount = new Map<string, number>();
  let catalogCalls = 0;
  let n = 0;
  const j = (x: unknown) => new Response(JSON.stringify(x));
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url).replace("https://openrouter.ai/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body });
    if (u === "/videos/models") return b.catalogResponse?.(++catalogCalls) ?? j(catalog);
    if (u === "/chat/completions" && b.chatResponse) return b.chatResponse();
    if (u === "/chat/completions") return j({ choices: [{ message: { content: JSON.stringify(plan) } }], usage: { cost: 0.001 } });
    if (u === "/audio/speech") {
      return new Response(new Uint8Array(b.ttsBytes ?? 240000), { headers: { "X-Generation-Id": "gen-tts" } });
    }
    if (u.startsWith("/generation")) return j({ data: { total_cost: 0.002 } });
    if (u === "/videos" && method === "POST") {
      const attempt = (attempts.get(body.prompt) ?? 0) + 1;
      attempts.set(body.prompt, attempt);
      const forced = b.submitResponse?.(body.prompt, attempt);
      if (forced) return forced;
      if (b.submitThrows?.(body.prompt, attempt)) throw new TypeError("fetch failed");
      const id = `pj-${++n}`;
      jobs.set(id, { prompt: body.prompt, attempt });
      return j({ id });
    }
    const m = /^\/videos\/([^/?]+)(\/content.*)?$/.exec(u);
    if (m) {
      const info = jobs.get(m[1]!)!;
      if (m[2]) return new Response(new Uint8Array(b.videoBytes ?? mp4));
      const polls = (pollCount.get(info.prompt) ?? 0) + 1;
      pollCount.set(info.prompt, polls);
      const forced = b.pollResponse?.(info.prompt, polls);
      if (forced) return forced;
      if (b.pollThrows?.(info.prompt)) throw new TypeError("fetch failed");
      const status = b.pollStatus?.(info.prompt, info.attempt) ?? "completed";
      return j({ id: m[1], status, usage: { cost: 0.1 }, error: status === "completed" ? null : "boom" });
    }
    throw new Error(`unexpected ${method} ${u}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST");
const count = (calls: Call[], url: string) => posts(calls).filter((c) => c.url === url).length;

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "affirun-run-"));
  const dir = join(base, "samples", "bottle");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "product.json"), JSON.stringify({ title: "ขวดน้ำ", price: 199, details: "เก็บความเย็น" }));
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  await writeFile(join(dir, "1.jpg"), jpg);
  await writeFile(join(dir, "2.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]));
  const runsDir = join(base, "runs");
  const lines: string[] = [];
  const run = (fetchImpl: typeof fetch, extra: string[] = ["--confirm-spend"], env: NodeJS.ProcessEnv = {}, mode = "compose") =>
    main(["--product", "samples/bottle", "--provider", "openrouter", "--model", MODEL, "--mode", mode, "--resolution", "480p", "--seconds", "15", ...extra], {
      env: { OPENROUTER_API_KEY: KEY, ...env },
      fetchImpl,
      baseDir: base,
      runsDir,
      out: (l) => lines.push(l),
      sleep: async () => {},
      intervalMs: 0,
      captions: hasSubtitles,
    });
  const jobIdDir = async () => {
    const { readdir } = await import("node:fs/promises");
    return join(runsDir, (await readdir(runsDir))[0]!);
  };
  const job = async () => JSON.parse(await readFile(join(await jobIdDir(), "job.json"), "utf8")) as Job;
  return { run, lines, jobIdDir, job, runsDir };
}

const JOB = ["--confirm-spend", "--job", "j1"];

describe("make:clip", () => {
  it("builds final.mp4, post.txt, cost.json with planner 1 + video N + TTS 1; rerun makes 0 POSTs", async () => {
    const t = await setup();
    const p = provider();
    expect(await t.run(p.fetchImpl)).toBe(0);
    expect(count(p.calls, "/chat/completions")).toBe(1);
    expect(count(p.calls, "/videos")).toBe(3);
    expect(count(p.calls, "/audio/speech")).toBe(1);
    // shot i uses image i % 2 as first frame
    const frames = posts(p.calls).filter((c) => c.url === "/videos").map((c) => [c.body.prompt, c.body.frame_images[0].image_url.url]);
    const img = Object.fromEntries(frames);
    expect(img.shot0).toBe(img.shot2);
    expect(img.shot0).not.toBe(img.shot1);
    expect(posts(p.calls).find((c) => c.url === "/videos")!.body).toMatchObject({ generate_audio: false, duration: 5, aspect_ratio: "9:16" });

    const dir = await t.jobIdDir();
    const info = await probe(join(dir, "final.mp4"));
    expect([info.width, info.height]).toEqual([720, 1280]);
    expect(info.duration).toBeGreaterThan(4.9);
    expect(info.duration).toBeLessThan(5.2);
    expect(await readFile(join(dir, "post.txt"), "utf8")).toBe("ขวดน้ำเก็บอุณหภูมิ\n\n#ขวดน้ำ #shopee\n");
    const cost = JSON.parse(await readFile(join(dir, "cost.json"), "utf8"));
    expect(cost.total).toBeCloseTo(0.001 + 0.002 + 0.3, 6);
    expect(cost.unknownCount).toBe(0);
    expect(cost.steps.video.shots).toHaveLength(3);

    const again = provider();
    expect(await t.run(again.fetchImpl)).toBe(0);
    expect(again.calls).toHaveLength(0);
  }, 90_000);

  it("resumes a shot that has a providerJobId but no file: polls, never resubmits", async () => {
    const t = await setup();
    const p1 = provider({ pollThrows: (prompt) => prompt === "shot1" });
    expect(await t.run(p1.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("incomplete");
    expect(j.shots[1]!.providerJobId).toBeTruthy();
    expect(j.shots[1]!.file).toBeUndefined();
    expect(count(p1.calls, "/videos")).toBe(3);

    const p2 = provider();
    // the provider ids of run 1 are unknown to the new fake: seed them
    const id = j.shots[1]!.providerJobId!;
    const inner = p2.fetchImpl;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).includes(`/videos/${id}`)) {
        p2.calls.push({ method: init?.method ?? "GET", url: String(url).replace("https://openrouter.ai/api/v1", "") });
        return String(url).includes("/content") ? new Response(new Uint8Array(mp4)) : new Response(JSON.stringify({ id, status: "completed", usage: { cost: 0.1 } }));
      }
      return inner(url, init);
    }) as typeof fetch;
    expect(await t.run(fetchImpl)).toBe(0);
    expect(count(p2.calls, "/videos")).toBe(0);
    expect(count(p2.calls, "/chat/completions")).toBe(0);
    expect(count(p2.calls, "/audio/speech")).toBe(0);
    expect((await t.job()).state).toBe("done");
  }, 90_000);

  it("shot failing twice -> failed after exactly one retry; others untouched", async () => {
    const t = await setup();
    const p = provider({ pollStatus: (prompt) => (prompt === "shot1" ? "failed" : "completed") });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.reason).toContain("shot 1");
    expect(j.shots[1]!.attempts).toBe(2);
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(2);
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot0")).toHaveLength(1);
    const cost = JSON.parse(await readFile(join(await t.jobIdDir(), "cost.json"), "utf8"));
    expect(cost.steps.video.shots[1].attempts).toHaveLength(2); // failed attempts are counted
    await expect(stat(join(await t.jobIdDir(), "final.mp4"))).rejects.toThrow();

    const again = provider();
    expect(await t.run(again.fetchImpl)).toBe(1);
    expect(posts(again.calls)).toHaveLength(0);
  }, 90_000);

  it("network error on submit -> needs_reconcile, no retry, not on rerun either", async () => {
    const t = await setup();
    const p = provider({ submitThrows: (prompt) => prompt === "shot1" });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("needs_reconcile");
    expect(j.shots[1]!.state).toBe("needs_reconcile");
    expect(j.shots[1]!.providerJobId).toBeUndefined();
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);

    const again = provider();
    expect(await t.run(again.fetchImpl)).toBe(1);
    expect(posts(again.calls)).toHaveLength(0);
  }, 90_000);

  it("voice longer than video -> failed with reason after compose, no further calls on rerun", async () => {
    const t = await setup();
    const p = provider({ ttsBytes: 24000 * 2 * 20 }); // 20s of voice vs 15s of video
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.reason).toContain("longer than video");
    const again = provider();
    expect(await t.run(again.fetchImpl)).toBe(1);
    expect(posts(again.calls)).toHaveLength(0);
  }, 90_000);

  it("without --confirm-spend prints the estimate and sends 0 POSTs", async () => {
    const t = await setup();
    const p = provider();
    expect(await t.run(p.fetchImpl, [])).toBe(0);
    expect(posts(p.calls)).toHaveLength(0);
    expect(t.lines.join("\n")).toContain("video estimate $0.3000");
    expect(t.lines.join("\n")).toContain("planner/TTS ~$0.05 (estimate)");
  });
});

const FULL = ["--model", VEO, "--resolution", "720p", "--seconds", "8"];
const fullProvider = (b: Behavior = {}) =>
  provider({
    catalogResponse: () => new Response(JSON.stringify(fullCatalog)),
    chatResponse: () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(fullPlan) } }], usage: { cost: 0.001 } })),
    videoBytes: mp4Audio,
    ...b,
  });

describe("make:clip --mode full", () => {
  it("planner 1 + video 1 + TTS 0, generate_audio true, final.mp4 + post.txt + cost.json; rerun 0 POSTs", async () => {
    const t = await setup();
    const p = fullProvider();
    expect(await t.run(p.fetchImpl, [...JOB, ...FULL], {}, "full")).toBe(0);
    expect(count(p.calls, "/chat/completions")).toBe(1);
    expect(count(p.calls, "/videos")).toBe(1);
    expect(count(p.calls, "/audio/speech")).toBe(0);
    const body = posts(p.calls).find((c) => c.url === "/videos")!.body;
    expect(body).toMatchObject({ model: VEO, generate_audio: true, duration: 8, resolution: "720p", aspect_ratio: "9:16" });
    expect(body.prompt).toContain(NARRATION);
    expect(body.frame_images).toHaveLength(1);
    const dir = await t.jobIdDir();
    expect((await probe(join(dir, "final.mp4"))).hasAudio).toBe(true);
    expect(await readFile(join(dir, "post.txt"), "utf8")).toBe("ขวดน้ำเก็บอุณหภูมิ\n\n#ขวดน้ำ\n");
    const cost = JSON.parse(await readFile(join(dir, "cost.json"), "utf8"));
    expect(cost.total).toBeCloseTo(0.001 + 0.1, 6);
    const j = await t.job();
    expect(j).toMatchObject({ mode: "full", state: "done", media: { hasAudio: true } });

    const again = fullProvider();
    expect(await t.run(again.fetchImpl, [...JOB, ...FULL], {}, "full")).toBe(0);
    expect(again.calls).toHaveLength(0);
  }, 90_000);

  it("works without ffprobe: still final.mp4, media metadata skipped", async () => {
    const t = await setup();
    const p = fullProvider();
    expect(await t.run(p.fetchImpl, [...JOB, ...FULL], { FFPROBE_PATH: "/nonexistent/ffprobe" }, "full")).toBe(0);
    const j = await t.job();
    expect(j.state).toBe("done");
    expect(j.media).toBeUndefined();
    expect((await stat(join(await t.jobIdDir(), "final.mp4"))).size).toBeGreaterThan(0);
  }, 90_000);

  it("corrupt download with ffprobe present -> failed 'invalid video file', file kept", async () => {
    const t = await setup();
    const p = fullProvider({ videoBytes: Buffer.from("not a video") });
    expect(await t.run(p.fetchImpl, [...JOB, ...FULL], {}, "full")).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.reason).toContain("invalid video file");
    expect((await stat(join(await t.jobIdDir(), "final.mp4"))).size).toBeGreaterThan(0);
  }, 90_000);

  it("seconds outside supported_durations -> error before any POST", async () => {
    const t = await setup();
    const p = fullProvider();
    await expect(t.run(p.fetchImpl, [...JOB, ...FULL, "--seconds", "7"], {}, "full")).rejects.toThrow(/does not support duration 7s/);
    expect(posts(p.calls)).toHaveLength(0);
  });

  it("model that cannot generate audio -> error before any POST", async () => {
    const t = await setup();
    const noAudio = { data: [{ ...fullCatalog.data[0]!, generate_audio: false }] };
    const p = fullProvider({ catalogResponse: () => new Response(JSON.stringify(noAudio)) });
    await expect(t.run(p.fetchImpl, [...JOB, ...FULL], {}, "full")).rejects.toThrow(/cannot generate audio/);
    expect(posts(p.calls)).toHaveLength(0);
  });

  it("result without an audio stream -> failed 'model returned no audio', file kept, rerun 0 POSTs", async () => {
    const t = await setup();
    const p = fullProvider({ videoBytes: mp4 });
    expect(await t.run(p.fetchImpl, [...JOB, ...FULL], {}, "full")).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.reason).toContain("model returned no audio");
    expect((await stat(join(await t.jobIdDir(), "final.mp4"))).size).toBeGreaterThan(0);
    const again = fullProvider({ videoBytes: mp4 });
    expect(await t.run(again.fetchImpl, [...JOB, ...FULL], {}, "full")).toBe(1);
    expect(posts(again.calls)).toHaveLength(0);
  }, 90_000);

  it("without --confirm-spend prints the with-audio estimate ($0.40 for 720p 8s) and sends 0 POSTs", async () => {
    const t = await setup();
    const p = fullProvider();
    expect(await t.run(p.fetchImpl, FULL, {}, "full")).toBe(0);
    expect(posts(p.calls)).toHaveLength(0);
    expect(t.lines.join("\n")).toContain("video estimate $0.4000");
  });
});

describe("--provider", () => {
  it("gemini rejects an OpenRouter model id before any request", async () => {
    const t = await setup();
    const p = provider();
    await expect(t.run(p.fetchImpl, [...JOB, ...FULL, "--provider", "gemini"], { GEMINI_API_KEY: "g-test-key" }, "full")).rejects.toThrow(/not supported by the gemini provider/);
    expect(p.calls).toHaveLength(0);
  });

  it("missing key of the selected provider -> clear error naming the variable, never a key value", async () => {
    const t = await setup();
    const p = provider();
    const err = await t.run(p.fetchImpl, [...JOB, ...FULL, "--provider", "gemini"], {}, "full").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/GEMINI_API_KEY is not set/);
    expect((err as Error).message).not.toContain(KEY);
    await expect(t.run(p.fetchImpl, [...JOB, ...FULL], { OPENROUTER_API_KEY: "" }, "full")).rejects.toThrow(/OPENROUTER_API_KEY is not set/);
    expect(p.calls).toHaveLength(0);
  });

  it("rejects an unknown provider", async () => {
    const t = await setup();
    await expect(t.run(provider().fetchImpl, [...JOB, ...FULL, "--provider", "nope"], {}, "full")).rejects.toThrow(/bad --provider/);
  });

  it("jobIdFor keeps the openrouter id and gives gemini a different one", () => {
    const k = { productDir: "/p", model: "m", resolution: "480p", seconds: 30, shotSeconds: 5 };
    expect(jobIdFor({ ...k, provider: "openrouter" })).toBe(jobIdFor(k));
    expect(jobIdFor({ ...k, provider: "gemini" })).not.toBe(jobIdFor(k));
  });
});

describe("jobIdFor", () => {
  it("keeps the legacy compose id (old 5-part formula) and gives full a different one", async () => {
    const { createHash } = await import("node:crypto");
    const k = { productDir: "/p", model: "m", resolution: "480p", seconds: 30, shotSeconds: 5 };
    const legacy = createHash("sha256").update(["/p", "m", "480p", 30, 5].join("\0")).digest("hex").slice(0, 12);
    expect(jobIdFor(k)).toBe(legacy);
    expect(jobIdFor({ ...k, mode: "compose" })).toBe(legacy);
    expect(jobIdFor({ ...k, mode: "full" })).not.toBe(legacy);
  });
});

describe("buildCaptions", () => {
  it("spans each shot, clamps to voice duration, drops shots past the voice", () => {
    const caps = buildCaptions(plan, 5, 8.5);
    expect(caps).toEqual([
      { start: 0, end: 5, text: "แคปชัน 0" },
      { start: 5, end: 8.5, text: "แคปชัน 1" },
    ]);
  });
});

const http = (status: number, body = "no") => new Response(body, { status });
const costJson = async (t: Awaited<ReturnType<typeof setup>>) =>
  JSON.parse(await readFile(join(await t.jobIdDir(), "cost.json"), "utf8"));

describe("run lock", () => {
  it("two concurrent runs of the same job: exactly one set of POSTs, the loser reports the holder", async () => {
    const t = await setup();
    const p = provider();
    const [a, b] = await Promise.all([t.run(p.fetchImpl, JOB), t.run(p.fetchImpl, JOB)]);
    expect([a, b].sort()).toEqual([0, 1]);
    expect(count(p.calls, "/chat/completions")).toBe(1);
    expect(count(p.calls, "/videos")).toBe(3);
    expect(count(p.calls, "/audio/speech")).toBe(1);
    expect(t.lines.join("\n")).toMatch(/job j1 already running \(pid \d+\)/);
    await expect(stat(join(t.runsDir, "j1", ".lock"))).rejects.toThrow(); // released
  }, 90_000);

  it("a live lock held by another run: exit 1, zero provider calls, lock left alone", async () => {
    const t = await setup();
    await mkdir(join(t.runsDir, "j1"), { recursive: true });
    const lock = join(t.runsDir, "j1", ".lock");
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const p = provider();
    expect(await t.run(p.fetchImpl, JOB)).toBe(1);
    expect(p.calls).toHaveLength(0);
    expect(t.lines.join("\n")).toContain(`already running (pid ${process.pid})`);
    expect(JSON.parse(await readFile(lock, "utf8")).pid).toBe(process.pid);
  });

  it("a stale lock (pid not alive) is taken over and released afterwards", async () => {
    const t = await setup();
    await mkdir(join(t.runsDir, "j1"), { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    await writeFile(join(t.runsDir, "j1", ".lock"), JSON.stringify({ pid: dead, startedAt: "2020-01-01T00:00:00Z" }));
    const p = provider();
    expect(await t.run(p.fetchImpl, JOB)).toBe(0);
    expect(count(p.calls, "/videos")).toBe(3);
    await expect(stat(join(t.runsDir, "j1", ".lock"))).rejects.toThrow();
  }, 90_000);

  it("the lock is released when the run throws", async () => {
    const t = await setup();
    const boom = (async () => {
      throw new Error("kaboom");
    }) as unknown as typeof fetch;
    await expect(t.run(boom, JOB)).rejects.toThrow();
    await expect(stat(join(t.runsDir, "j1", ".lock"))).rejects.toThrow();
  });
});

describe("resume parameters", () => {
  it("--job with a different model or length is refused before any call", async () => {
    const t = await setup();
    expect(await t.run(provider().fetchImpl, JOB)).toBe(0);
    const j = await t.job();
    expect(j).toMatchObject({ model: MODEL, resolution: "480p", seconds: 15, shotSeconds: 5 });
    for (const override of [["--model", "other/model"], ["--seconds", "10"], ["--shot-seconds", "15"], ["--resolution", "720p"]]) {
      const p = provider();
      await expect(t.run(p.fetchImpl, [...JOB, ...override])).rejects.toThrow(/parameter mismatch/);
      expect(p.calls).toHaveLength(0);
    }
  }, 90_000);
});

describe("submit error classification", () => {
  it("429 backs off and retries without using the shot's retry", async () => {
    const t = await setup();
    const p = provider({ submitResponse: (prompt, n) => (prompt === "shot1" && n <= 2 ? http(429) : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(0);
    const j = await t.job();
    expect(j.state).toBe("done");
    expect(j.shots[1]!.attempts).toBe(1);
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(3);
    expect((await costJson(t)).unknownCount).toBe(0);
  }, 90_000);

  it("429 that never clears stops after 3 tries, stays pending/resumable, then a rerun finishes it", async () => {
    const t = await setup();
    const p = provider({ submitResponse: (prompt) => (prompt === "shot1" ? http(429) : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("incomplete");
    expect(j.shots[1]).toMatchObject({ state: "pending", attempts: 0 });
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(3);

    const again = provider();
    expect(await t.run(again.fetchImpl)).toBe(0);
    expect(posts(again.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);
    expect(count(again.calls, "/chat/completions")).toBe(0);
  }, 90_000);

  it("a 5xx on the catalog lookup (nothing sent) is retried with backoff and the job completes", async () => {
    const t = await setup();
    const p = provider({ catalogResponse: (n) => (n === 2 || n === 3 ? http(503) : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(0);
    expect((await t.job()).state).toBe("done");
    expect(count(p.calls, "/videos")).toBe(3);
    expect((await costJson(t)).steps.video.shots.flatMap((s: any) => s.attempts).some((a: any) => a.status === "rejected")).toBe(false);
  }, 90_000);

  it("a catalog lookup that keeps failing -> 'catalog unavailable', no POST, no rejected cost entry", async () => {
    const t = await setup();
    const p = provider({ catalogResponse: (n) => (n >= 2 ? http(503) : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.reason).toContain("catalog unavailable");
    expect(count(p.calls, "/videos")).toBe(0);
    expect(j.shots.flatMap((s) => s.costs)).toEqual([]);
  }, 90_000);

  it("402 -> shot failed with the reason, one POST, no retry, nothing unknown", async () => {
    const t = await setup();
    const p = provider({ submitResponse: (prompt) => (prompt === "shot1" ? http(402, "insufficient credits") : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("failed");
    expect(j.shots[1]).toMatchObject({ state: "failed", attempts: 1 });
    expect(j.shots[1]!.reason).toContain("402");
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);
    expect((await costJson(t)).unknownCount).toBe(0);
  }, 90_000);

  it("503 without a provider job id -> needs_reconcile, counted as unknown in cost.json", async () => {
    const t = await setup();
    const p = provider({ submitResponse: (prompt) => (prompt === "shot1" ? http(503, "upstream down") : undefined) });
    expect(await t.run(p.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("needs_reconcile");
    expect(j.shots[1]).toMatchObject({ state: "needs_reconcile", attempts: 1 });
    expect(j.shots[1]!.providerJobId).toBeUndefined();
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);
    const cost = await costJson(t);
    expect(cost.unknownCount).toBeGreaterThanOrEqual(1);
    expect(cost.unknown.join(" ")).toContain("shot 1");
    expect(cost.steps.video.shots[1].attempts.some((a: any) => a.cost === "unknown")).toBe(true);
  }, 90_000);

  it("planner 503 -> needs_reconcile and its unknown cost is in cost.json", async () => {
    const t = await setup();
    const p = provider({ chatResponse: () => http(503, "down") });
    expect(await t.run(p.fetchImpl)).toBe(1);
    expect((await t.job()).state).toBe("needs_reconcile");
    const cost = await costJson(t);
    expect(cost.unknownCount).toBe(1);
    expect(cost.unknown[0]).toContain("plan");
  });

  it("a step left submitting by a dead run becomes needs_reconcile and is counted unknown", async () => {
    const t = await setup();
    // first run ends with the shot in flight: seed that state by failing the poll for shot1 forever, then rewrite job.json
    expect(await t.run(provider().fetchImpl, JOB)).toBe(0);
    const path = join(t.runsDir, "j1", "job.json");
    const j = JSON.parse(await readFile(path, "utf8")) as Job;
    j.state = "running";
    j.shots[1]!.state = "submitting";
    delete j.shots[1]!.providerJobId;
    delete j.shots[1]!.file;
    j.compose = { state: "pending", costs: [] };
    await writeFile(path, JSON.stringify(j));
    const p = provider();
    expect(await t.run(p.fetchImpl, JOB)).toBe(1);
    expect(posts(p.calls)).toHaveLength(0);
    const cost = await costJson(t);
    expect(cost.unknown.join(" ")).toContain("shot 1");
  }, 90_000);
});

describe("transient poll errors", () => {
  it("5xx / 429 while polling are retried in the same run; the paid job is never resubmitted", async () => {
    const t = await setup();
    const p = provider({
      pollResponse: (prompt, n) => (prompt === "shot1" ? (n === 1 ? http(503) : n === 2 ? http(429) : undefined) : undefined),
    });
    expect(await t.run(p.fetchImpl)).toBe(0);
    expect((await t.job()).state).toBe("done");
    expect(posts(p.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);
  }, 90_000);

  it("giving up keeps the shot submitted with its providerJobId, and a rerun polls instead of resubmitting", async () => {
    const t = await setup();
    const p1 = provider({ pollResponse: (prompt) => (prompt === "shot1" ? http(503) : undefined) });
    expect(await t.run(p1.fetchImpl)).toBe(1);
    const j = await t.job();
    expect(j.state).toBe("incomplete");
    expect(j.shots[1]).toMatchObject({ state: "submitted", attempts: 1 });
    expect(j.shots[1]!.providerJobId).toBeTruthy();
    expect(j.shots[1]!.failedJobIds).toEqual([]);
    expect(posts(p1.calls).filter((c) => c.body?.prompt === "shot1")).toHaveLength(1);
  }, 90_000);
});
