import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { main } from "../../scripts/make-clip.js";
import { ffmpegBin, probe } from "../../src/media/ffprobe.js";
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

let mp4: Buffer;
beforeAll(async () => {
  const d = await mkdtemp(join(tmpdir(), "affirun-clip-"));
  const p = join(d, "c.mp4");
  await execFileP(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=size=360x640:rate=25:duration=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", p,
  ]);
  mp4 = await readFile(p);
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
}

function provider(b: Behavior = {}) {
  const calls: Call[] = [];
  const jobs = new Map<string, { prompt: string; attempt: number }>();
  const attempts = new Map<string, number>();
  let n = 0;
  const j = (x: unknown) => new Response(JSON.stringify(x));
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url).replace("https://openrouter.ai/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body });
    if (u === "/videos/models") return j(catalog);
    if (u === "/chat/completions") return j({ choices: [{ message: { content: JSON.stringify(plan) } }], usage: { cost: 0.001 } });
    if (u === "/audio/speech") {
      return new Response(new Uint8Array(b.ttsBytes ?? 240000), { headers: { "X-Generation-Id": "gen-tts" } });
    }
    if (u.startsWith("/generation")) return j({ data: { total_cost: 0.002 } });
    if (u === "/videos" && method === "POST") {
      const attempt = (attempts.get(body.prompt) ?? 0) + 1;
      attempts.set(body.prompt, attempt);
      if (b.submitThrows?.(body.prompt, attempt)) throw new TypeError("fetch failed");
      const id = `pj-${++n}`;
      jobs.set(id, { prompt: body.prompt, attempt });
      return j({ id });
    }
    const m = /^\/videos\/([^/?]+)(\/content.*)?$/.exec(u);
    if (m) {
      const info = jobs.get(m[1]!)!;
      if (m[2]) return new Response(new Uint8Array(mp4));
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
  const run = (fetchImpl: typeof fetch, extra: string[] = ["--confirm-spend"]) =>
    main(["--product", "samples/bottle", "--model", MODEL, "--resolution", "480p", "--seconds", "15", ...extra], {
      env: { OPENROUTER_API_KEY: KEY },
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
  return { run, lines, jobIdDir, job };
}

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

describe("buildCaptions", () => {
  it("spans each shot, clamps to voice duration, drops shots past the voice", () => {
    const caps = buildCaptions(plan, 5, 8.5);
    expect(caps).toEqual([
      { start: 0, end: 5, text: "แคปชัน 0" },
      { start: 5, end: 8.5, text: "แคปชัน 1" },
    ]);
  });
});
