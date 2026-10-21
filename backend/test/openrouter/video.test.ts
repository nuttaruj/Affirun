import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../scripts/probe-video.js";
import { createAttemptLog } from "../../src/cost.js";
import { createClient } from "../../src/openrouter/http.js";
import { downloadVideo, estimateCost, isTokenPriced, mimeFromMagic, pollVideo, submitVideo } from "../../src/openrouter/video.js";

const KEY = "sk-or-test-SECRET-1234567890";
const MODEL = "x-ai/grok-imagine-video-1.5-lite";
const catalog = {
  data: [
    {
      id: MODEL,
      supported_resolutions: ["480p", "720p"],
      supported_durations: [5, 10],
      pricing_skus: { cents_per_image_input: "1", cents_per_video_output_second_480p: "2", cents_per_video_output_second_720p: "3" },
    },
  ],
};

interface Call {
  method: string;
  url: string;
  body?: any;
  auth?: string | null;
}

function fakeFetch(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const tmp = () => mkdtemp(join(tmpdir(), "affirun-"));
const params = { model: MODEL, prompt: "p", imageDataUri: "data:image/png;base64,AA==", duration: 5, resolution: "480p", aspectRatio: "9:16" as const };

describe("submitVideo", () => {
  it("posts first_frame image and 9:16, logs intent before and job id after", async () => {
    const runs = await tmp();
    const log = createAttemptLog(runs, "r1");
    const { calls, fetchImpl } = fakeFetch((c) =>
      c.url.endsWith("/videos/models") ? json(catalog) : json({ id: "job1", status: "pending" }, 202),
    );
    const id = await submitVideo(createClient({ apiKey: KEY, fetchImpl }), params, log);
    expect(id).toBe("job1");
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.frame_images[0].frame_type).toBe("first_frame");
    expect(post.body.aspect_ratio).toBe("9:16");
    expect(post.body.generate_audio).toBe(false);
    expect(post.auth).toBe(`Bearer ${KEY}`);
    const lines = (await readFile(log.path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(["intent", "submitted"]);
    expect(lines[1].providerJobId).toBe("job1");
    expect(lines[0].inputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects an unsupported duration before any POST", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(catalog));
    await expect(
      submitVideo(createClient({ apiKey: KEY, fetchImpl }), { ...params, duration: 7 }),
    ).rejects.toThrow(/duration 7s/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("surfaces the provider rejection verbatim and never leaks the key", async () => {
    const runs = await tmp();
    const log = createAttemptLog(runs, "r2");
    const { fetchImpl } = fakeFetch((c) =>
      c.url.endsWith("/videos/models")
        ? json(catalog)
        : new Response(`data URI not accepted; token ${KEY}`, { status: 400 }),
    );
    const err = await submitVideo(createClient({ apiKey: KEY, fetchImpl }), params, log).then(
      () => new Error("expected rejection"),
      (e: Error) => e,
    );
    expect(err.message).toContain("HTTP 400");
    expect(err.message).toContain("data URI not accepted");
    expect(err.message).not.toContain(KEY);
    expect(await readFile(log.path, "utf8")).not.toContain(KEY);
  });
});

describe("pollVideo", () => {
  it("stops on failed and records status with unknown cost", async () => {
    const runs = await tmp();
    const log = createAttemptLog(runs, "r3");
    const seq = ["pending", "in_progress", "failed"];
    const { calls, fetchImpl } = fakeFetch(() => json({ id: "j", status: seq.shift(), error: "boom" }));
    const sleeps: number[] = [];
    const st = await pollVideo(createClient({ apiKey: KEY, fetchImpl }), "j", {
      log,
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(st.status).toBe("failed");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([30000, 30000]);
    const last = JSON.parse((await readFile(log.path, "utf8")).trim());
    expect(last).toMatchObject({ type: "result", status: "failed", cost: "unknown", error: "boom" });
  });

  it("records usage.cost on completion", async () => {
    const runs = await tmp();
    const log = createAttemptLog(runs, "r4");
    const { fetchImpl } = fakeFetch(() => json({ id: "j", status: "completed", usage: { cost: 0.1, is_byok: false } }));
    const st = await pollVideo(createClient({ apiKey: KEY, fetchImpl }), "j", { log });
    expect(st.cost).toBe(0.1);
    expect(await readFile(log.path, "utf8")).toContain('"cost":0.1');
  });
});

describe("helpers", () => {
  it("downloads bytes from the content endpoint", async () => {
    const dir = await tmp();
    const { calls, fetchImpl } = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])));
    await downloadVideo(createClient({ apiKey: KEY, fetchImpl }), "j", join(dir, "a", "v.mp4"));
    expect(calls[0]!.url).toContain("/videos/j/content?index=0");
    expect([...(await readFile(join(dir, "a", "v.mp4")))]).toEqual([1, 2, 3]);
  });

  it("detects mime by magic bytes and rejects others", () => {
    expect(mimeFromMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(() => mimeFromMagic(Buffer.from("GIF89a....."))).toThrow(/unsupported image/);
  });

  it("estimates from per-second sku for the resolution", () => {
    expect(estimateCost(catalog.data[0]!, 5, "480p")).toBeCloseTo(0.11);
    const veo = { id: "v", pricing_skus: { duration_seconds_with_audio: "0.08", duration_seconds_without_audio: "0.05", duration_seconds_with_audio_720p: "0.05", duration_seconds_without_audio_720p: "0.03" } };
    expect(estimateCost(veo, 5, "720p")).toBeCloseTo(0.15);
    const wan = { id: "w", pricing_skus: { duration_seconds_480p: "0.05", duration_seconds_720p: "0.1", duration_seconds_1080p: "0.2" } };
    expect(estimateCost(wan, 5, "480p")).toBeCloseTo(0.25);
    expect(estimateCost({ id: "s", pricing_skus: { video_tokens: "0.0000035" } }, 5, "480p")).toBeNull();
    expect(isTokenPriced({ id: "s", pricing_skus: { video_tokens: "0.0000035" } })).toBe(true);
  });
});

describe("probe main", () => {
  async function setup() {
    const base = await tmp();
    const dir = join(base, "samples", "demo");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "product.json"), JSON.stringify({ title: "Demo", price: 1, details: "d" }));
    await writeFile(join(dir, "1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    return base;
  }
  const argv = ["--", "--product", "samples/demo", "--provider", "openrouter", "--models", MODEL, "--resolution", "480p", "--duration", "5"];

  it("without --confirm-spend sends zero POST /videos and prints an estimate", async () => {
    const baseDir = await setup();
    const runsDir = join(baseDir, "runs");
    const { calls, fetchImpl } = fakeFetch(() => json(catalog));
    const lines: string[] = [];
    const code = await main(argv, { env: { OPENROUTER_API_KEY: KEY }, fetchImpl, baseDir, runsDir, out: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(lines.join("\n")).toContain("estimate $0.1100");
    expect(lines.join("\n")).not.toContain(KEY);
    await expect(readdir(runsDir)).rejects.toThrow();
  });

  it("with --confirm-spend runs end to end on fake fetch and prints the table", async () => {
    const baseDir = await setup();
    const runsDir = join(baseDir, "runs");
    const { fetchImpl } = fakeFetch((c) => {
      if (c.url.endsWith("/videos/models")) return json(catalog);
      if (c.method === "POST") return json({ id: "j1", status: "pending" }, 202);
      if (c.url.includes("/content")) return new Response(new Uint8Array([9]));
      return json({ id: "j1", status: "completed", usage: { cost: 0.1 } });
    });
    const lines: string[] = [];
    await main(["--provider", "openrouter", ...argv, "--confirm-spend"], {
      env: { OPENROUTER_API_KEY: KEY },
      fetchImpl,
      baseDir,
      runsDir,
      out: (l) => lines.push(l),
      ffprobe: async () => ({ duration: "5.00s", fps: "24.00", size: "720x1280" }),
      sleep: async () => {},
    });
    const row = lines.find((l) => l.startsWith(MODEL))!;
    expect(row).toContain("0.1 | 5.00s 24.00fps 720x1280 |");
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

describe("audio", () => {
  const veoLite = {
    id: "google/veo-3.1-lite",
    generate_audio: true,
    supported_durations: [4, 6, 8],
    pricing_skus: {
      duration_seconds_with_audio: "0.08",
      duration_seconds_with_audio_720p: "0.05",
      duration_seconds_without_audio_720p: "0.03",
    },
  };
  it("estimates the with-audio sku: veo-3.1-lite 720p 8s = $0.40; without audio uses the silent sku", () => {
    expect(estimateCost(veoLite, 8, "720p", { audio: true })).toBeCloseTo(0.4);
    expect(estimateCost(veoLite, 8, "1080p", { audio: true })).toBeCloseTo(0.64);
    expect(estimateCost(veoLite, 8, "720p")).toBeCloseTo(0.24);
  });
  it("no with-audio sku -> unknown (null), never the non-audio rate", () => {
    const grok = { id: "g", generate_audio: true, pricing_skus: { cents_per_video_output_second: "2" } };
    expect(estimateCost(grok, 5, "480p", { audio: true })).toBeNull();
    expect(estimateCost(grok, 5, "480p")).toBeCloseTo(0.1);
    expect(estimateCost({ ...grok, generate_audio: false }, 5, "480p", { audio: true })).toBeNull();
    expect(estimateCost({ id: "s", generate_audio: true, pricing_skus: { video_tokens: "0.1" } }, 5, "480p", { audio: true })).toBeNull();
  });
});

describe("probe main --audio / --prompt-file", () => {
  const veo = { id: "v/audio", generate_audio: true, supported_durations: [5], supported_resolutions: ["480p"], pricing_skus: { duration_seconds_with_audio: "0.1" } };
  async function go(extra: string[], promptFile?: string) {
    const base = await tmp();
    const dir = join(base, "samples", "demo");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "product.json"), JSON.stringify({ title: "Demo", price: 1, details: "d" }));
    await writeFile(join(dir, "1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    if (promptFile) await writeFile(join(base, "p.txt"), promptFile);
    const { calls, fetchImpl } = fakeFetch((c) => {
      if (c.url.endsWith("/videos/models")) return json({ data: [veo] });
      if (c.method === "POST") return json({ id: "j1", status: "pending" }, 202);
      if (c.url.includes("/content")) return new Response(new Uint8Array([9]));
      return json({ id: "j1", status: "completed", usage: { cost: 0.5 } });
    });
    const lines: string[] = [];
    await main(["--", "--product", "samples/demo", "--provider", "openrouter", "--models", "v/audio", "--resolution", "480p", "--duration", "5", ...extra], {
      env: { OPENROUTER_API_KEY: KEY }, fetchImpl, baseDir: base, runsDir: join(base, "runs"), out: (l) => lines.push(l),
      ffprobe: async () => ({ duration: "5.00s", fps: "24.00", size: "720x1280", audio: true }), sleep: async () => {},
    });
    return { calls, lines };
  }
  it("--audio sends generate_audio:true and estimates the with-audio sku", async () => {
    const dry = await go(["--audio"]);
    expect(dry.lines.join("\n")).toContain("with audio  estimate $0.5000");
    const r = await go(["--audio", "--confirm-spend"]);
    expect(r.calls.find((c) => c.method === "POST")!.body).toMatchObject({ generate_audio: true });
    expect(r.lines.join("\n")).toContain("audio |");
  });
  it("--prompt-file replaces the default prompt; no --audio keeps generate_audio:false", async () => {
    const r = await go(["--prompt-file", "p.txt", "--confirm-spend"], "same prompt everywhere\n");
    expect(r.calls.find((c) => c.method === "POST")!.body).toMatchObject({ prompt: "same prompt everywhere", generate_audio: false });
  });
});
