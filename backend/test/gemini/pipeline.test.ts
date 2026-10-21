import { main as makeClip } from "../../scripts/make-clip.js";
import { main as probeVideo } from "../../scripts/probe-video.js";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OMNI_MODEL } from "../../src/gemini/video.js";
import { assertJobMatches, jobIdFor, loadJob, type Job } from "../../src/pipeline/job.js";
import { costReport, runJob } from "../../src/pipeline/run.js";
import { createGeminiProvider } from "../../src/providers/gemini.js";
import { createOpenRouterProvider } from "../../src/providers/openrouter.js";
import { planFull, segmentCount } from "../../src/plan/planner.js";

const KEY = "AIza-test-SECRET-1234567890";
const MP4 = Buffer.from("not-a-real-mp4");
const N0 = "ขวดน้ำเก็บอุณหภูมิ เปิดง่าย";
const N1 = "ใช้มือเดียวก็เปิดได้";
const segPlan = (n: number) => ({
  segments: [N0, N1, "ล้างง่าย", "พกพาสะดวก", "สั่งเลย"].slice(0, n).map((t, k) => ({
    videoPrompt: `${k === 0 ? "Vertical 9:16 hands demo" : "Continue the same scene"}, voiceover in Thai: "${t}"`,
    narration: t,
  })),
  postCaption: "ขวดน้ำ",
  hashtags: ["#ขวดน้ำ"],
});
const singlePlan = { videoPrompt: `Vertical 9:16, voiceover in Thai: "${N0}"`, narration: N0, postCaption: "ขวดน้ำ", hashtags: ["#ขวดน้ำ"] };

interface Call { method: string; url: string; headers: Record<string, string>; body?: any }

/** A fake Gemini API. `failPoll(id)` makes GET /interactions/{id} throw a network error. */
function api(o: { segments?: number; failPoll?: (id: string) => boolean; status?: (id: string) => string; extendThrows?: boolean; extendResponse?: (n: number) => Response | undefined; failedError?: string; ids?: { n: number } } = {}) {
  const calls: Call[] = [];
  const ids = o.ids ?? { n: 0 };
  let extendCalls = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url).replace("https://generativelanguage.googleapis.com/v1beta", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, headers: (init?.headers ?? {}) as Record<string, string>, body });
    const j = (x: unknown) => new Response(JSON.stringify(x));
    if (u.includes(":generateContent")) {
      const plan = o.segments && o.segments > 1 ? segPlan(o.segments) : singlePlan;
      return j({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 } });
    }
    if (u === "/interactions" && method === "POST") {
      if (o.extendThrows && body.previous_interaction_id) throw new TypeError("fetch failed");
      if (body.previous_interaction_id) {
        const forced = o.extendResponse?.(++extendCalls);
        if (forced) return forced;
      }
      return j({ id: `int-${++ids.n}`, status: "in_progress" });
    }
    const m = /^\/interactions\/([^/]+)$/.exec(u);
    if (m) {
      if (o.failPoll?.(m[1]!)) throw new TypeError("fetch failed");
      const status = o.status?.(m[1]!) ?? "completed";
      return j({ id: m[1], status, ...(status === "failed" ? { error: { message: o.failedError ?? "boom" } } : {}), steps: status === "completed" ? [{ type: "model_output", content: [{ type: "video", data: MP4.toString("base64") }] }] : [] });
    }
    throw new Error(`unexpected ${method} ${u}`);
  }) as typeof fetch;
  return { calls, fetchImpl, ids };
}

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "gem-run-"));
  const img = join(base, "1.jpg");
  await writeFile(img, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  await mkdir(join(base, "runs"));
  return { base, img, runsDir: join(base, "runs") };
}

const run = (t: Awaited<ReturnType<typeof setup>>, a: ReturnType<typeof api>, seconds: number, extra: Record<string, unknown> = {}) =>
  runJob({
    provider: createGeminiProvider({ apiKey: KEY, fetchImpl: a.fetchImpl }),
    mode: "full",
    runsDir: t.runsDir,
    jobId: "j1",
    product: { title: "ขวดน้ำ", price: 199, details: "เก็บความเย็น" },
    images: [t.img],
    model: OMNI_MODEL,
    resolution: "720p",
    seconds,
    shotSeconds: seconds,
    intervalMs: 0,
    sleep: async () => {},
    retryBaseMs: 0,
    env: { FFPROBE_PATH: "/nonexistent/ffprobe" },
    ...extra,
  });

const posts = (a: ReturnType<typeof api>, url: string) => a.calls.filter((c) => c.method === "POST" && c.url === url);

describe("segmentCount", () => {
  it("is 1 + ceil((seconds - base) / extend), 1 when within the base", () => {
    expect([8, 10, 11, 20, 21, 40].map((s) => segmentCount(s))).toEqual([1, 1, 2, 2, 3, 4]);
    expect(segmentCount(20, 8, 6)).toBe(3);
  });
});

describe("gemini full mode", () => {
  it("seconds 20: submit then extend in order, extend uses the previous id, only the last is downloaded", async () => {
    const t = await setup();
    const a = api({ segments: 2 });
    const job = await run(t, a, 20);
    expect(job.state).toBe("done");
    const ints = posts(a, "/interactions");
    expect(ints).toHaveLength(2);
    expect(ints[0]!.body.input[0].type).toBe("image");
    expect(ints[0]!.body.generation_config.video_config.task).toBe("image_to_video");
    expect(ints[1]!.body.generation_config.video_config.task).toBe("extend");
    expect(ints[1]!.body.previous_interaction_id).toBe("int-1");
    expect(ints[1]!.body.input[0].text).toContain("Continue");
    expect(job.shots[0]!.segmentIds).toEqual(["int-1", "int-2"]);
    // chat call carries both segments in the schema
    const chat = posts(a, "/models/gemini-3.8-flash:generateContent")[0]!;
    expect(chat.body.generationConfig.responseJsonSchema.properties.segments).toBeTruthy();
    // order: submit, poll 1, extend, poll 2, download of int-2 only
    const seq = a.calls.filter((c) => c.url.startsWith("/interactions")).map((c) => `${c.method} ${c.url}`);
    expect(seq.slice(0, 3)).toEqual(["POST /interactions", "GET /interactions/int-1", "POST /interactions"]);
    expect(a.calls.filter((c) => c.method === "GET" && c.url === "/interactions/int-1").length).toBe(1);
    expect(seq.at(-1)).toBe("GET /interactions/int-2");
    expect(await readFile(join(t.runsDir, "j1", "final.mp4"))).toEqual(MP4);
    expect(JSON.stringify(a.calls.map((c) => c.url))).not.toContain(KEY);
    for (const c of a.calls) expect(c.headers["x-goog-api-key"]).toBe(KEY);
    const report = costReport(job);
    expect(report.unknownCount).toBe(0);
    expect(report.estimatedCount).toBeGreaterThanOrEqual(3); // plan + 2 segments
    expect(report.total).toBeGreaterThan(0.19);
    const again = api({ segments: 2 });
    expect((await run(t, again, 20)).state).toBe("done");
    expect(again.calls).toHaveLength(0);
  });

  it("seconds 8: a single clip, no extend", async () => {
    const t = await setup();
    const a = api();
    const job = await run(t, a, 8);
    expect(job.state).toBe("done");
    expect(posts(a, "/interactions")).toHaveLength(1);
    expect(job.shots[0]!.segmentIds).toBeUndefined();
  });

  it("a crash after the extend was sent (poll failed) -> rerun polls it, never sends again", async () => {
    const t = await setup();
    const ids = { n: 0 };
    const a1 = api({ segments: 2, ids, failPoll: (id) => id === "int-2" });
    const j1 = await run(t, a1, 20, { sleep: async () => {} }).catch((e) => e);
    expect((j1 as Job).state).toBe("incomplete");
    expect((await loadJob(t.runsDir, "j1"))!.shots[0]!.segmentIds).toEqual(["int-1", "int-2"]);
    expect(posts(a1, "/interactions")).toHaveLength(2);

    const a2 = api({ ids });
    const j2 = await run(t, a2, 20);
    expect(j2.state).toBe("done");
    expect(posts(a2, "/interactions")).toHaveLength(0);
    expect(posts(a2, "/models/gemini-3.8-flash:generateContent")).toHaveLength(0);
    expect(a2.calls.some((c) => c.url === "/interactions/int-2")).toBe(true);
  });

  it("an extend whose answer was lost -> needs_reconcile, nothing resent on rerun", async () => {
    const t = await setup();
    const a1 = api({ segments: 2, extendThrows: true });
    const j1 = await run(t, a1, 20);
    expect(j1.state).toBe("needs_reconcile");
    expect(j1.shots[0]!.segmentIds).toEqual(["int-1"]);
    const a2 = api({ segments: 2 });
    expect((await run(t, a2, 20)).state).toBe("needs_reconcile");
    expect(posts(a2, "/interactions")).toHaveLength(0);
  });

  it("a failed segment stops the chain: no further extend, no download", async () => {
    const t = await setup();
    const a = api({ segments: 3, status: (id) => (id === "int-2" ? "failed" : "completed") });
    const job = await run(t, a, 30);
    expect(job.state).toBe("failed");
    expect(job.reason).toContain("segment 1");
    expect(posts(a, "/interactions")).toHaveLength(2);
  });

  it("an extend answered 429 twice is retried with backoff and then goes through", async () => {
    const t = await setup();
    const a = api({ segments: 2, extendResponse: (n) => (n <= 2 ? new Response("slow down", { status: 429 }) : undefined) });
    const sleeps: number[] = [];
    const job = await run(t, a, 20, { sleep: async (ms: number) => void sleeps.push(ms), retryBaseMs: 100 });
    expect(job.state).toBe("done");
    expect(posts(a, "/interactions")).toHaveLength(4); // 1 submit + 3 extend tries
    expect(sleeps.filter((ms) => ms >= 100)).toEqual([100, 200]);
    expect(job.shots[0]!.segmentIds).toHaveLength(2);
  });

  it("an extend answered 429 three times halts without failing; a rerun resumes at the extend", async () => {
    const t = await setup();
    const a1 = api({ segments: 2, extendResponse: () => new Response("slow down", { status: 429 }) });
    const j1 = await run(t, a1, 20);
    expect(j1.state).toBe("incomplete");
    expect(j1.shots[0]!.state).toBe("submitted");
    expect(j1.shots[0]!.segmentIds).toEqual(["int-1"]);
    expect(posts(a1, "/interactions")).toHaveLength(4);
    const a2 = api({ segments: 2, ids: { n: 1 } });
    const j2 = await run(t, a2, 20);
    expect(j2.state).toBe("done");
    expect(posts(a2, "/interactions")).toHaveLength(1); // only the extend
    expect(posts(a2, "/models/gemini-3.8-flash:generateContent")).toHaveLength(0);
  });

  it("an extend refused with 400 is a rejection: failed, cost 0, not retried or resent", async () => {
    const t = await setup();
    const a = api({ segments: 2, extendResponse: () => new Response("bad request", { status: 400 }) });
    const job = await run(t, a, 20);
    expect(job.state).toBe("failed");
    expect(job.reason).toContain("segment 1");
    expect(posts(a, "/interactions")).toHaveLength(2);
    expect(job.shots[0]!.costs.at(-1)).toEqual({ status: "rejected", cost: 0 });
    const again = api({ segments: 2 });
    expect((await run(t, again, 20)).state).toBe("failed");
    expect(posts(again, "/interactions")).toHaveLength(0);
  });

  it("a server error string with the key is redacted in job.reason and the attempt log", async () => {
    const t = await setup();
    const a = api({ segments: 2, status: (id) => (id === "int-1" ? "failed" : "completed"), failedError: `rejected key ${KEY}` });
    const job = await run(t, a, 20);
    expect(job.state).toBe("failed");
    expect(job.reason).toContain("[redacted]");
    const files = [join(t.runsDir, "j1", "job.json"), join(t.runsDir, "j1", "attempts.jsonl")];
    for (const f of files) expect(await readFile(f, "utf8")).not.toContain(KEY);
  });

  it("checks the real length (base + extensions) before the planner: 3 x 15 s = 45 s > 40 s", async () => {
    const t = await setup();
    const a = api();
    await expect(run(t, a, 40, { baseSeconds: 15, extendSeconds: 15 })).rejects.toThrow(/longer than 40s/);
    expect(a.calls).toHaveLength(0);
  });

  it("a provider without extend whose length exceeds its durations errors before the planner", async () => {
    const t = await setup();
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return new Response(JSON.stringify({ data: [{ id: "m", generate_audio: true, supported_resolutions: ["720p"], supported_durations: [4, 8] }] }));
    }) as typeof fetch;
    await expect(
      runJob({
        provider: createOpenRouterProvider({ apiKey: "k", fetchImpl }),
        mode: "full",
        runsDir: t.runsDir,
        jobId: "j2",
        product: { title: "x", price: 1, details: "" },
        images: [t.img],
        model: "m",
        resolution: "720p",
        seconds: 20,
        shotSeconds: 20,
      }),
    ).rejects.toThrow(/does not support duration 20s/);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("compose mode on gemini is rejected before any request (runJob and make:clip)", async () => {
    const t = await setup();
    const a = api();
    await expect(run(t, a, 15, { mode: "compose", shotSeconds: 5 })).rejects.toThrow(/compose mode is not supported with --provider gemini/);
    expect(a.calls).toHaveLength(0);
  });

  it("seconds 50 fails before any request", async () => {
    const t = await setup();
    const a = api();
    await expect(run(t, a, 50)).rejects.toThrow(/longer than 40s/);
    expect(a.calls).toHaveLength(0);
  });
});

describe("planFull with segments", () => {
  const plan = async (body: unknown, segments = 2) => {
    const t = await setup();
    const chat = createGeminiProvider({
      apiKey: KEY,
      fetchImpl: (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] }))) as typeof fetch,
    }).chat;
    return planFull(chat, { title: "x", price: 1, details: "" }, [t.img], { seconds: 20, segments });
  };

  it("accepts one quoted Thai line per segment", async () => {
    const p = await plan(segPlan(2));
    expect(p.segments).toHaveLength(2);
    expect(p.narration).toBe(`${N0} ${N1}`);
    expect(p.videoPrompt).toBe(segPlan(2).segments[0]!.videoPrompt);
  });

  it("rejects a wrong segment count, an unquoted line and an over-budget line", async () => {
    await expect(plan(segPlan(3))).rejects.toThrow(/segments 3 != expected 2/);
    const unquoted = segPlan(2);
    unquoted.segments[1]!.videoPrompt = "Continue the scene";
    await expect(plan(unquoted)).rejects.toThrow(/segment 1: narration is not quoted/);
    const long = segPlan(2);
    long.segments[0]!.narration = "ก".repeat(141);
    long.segments[0]!.videoPrompt = `x "${long.segments[0]!.narration}"`;
    await expect(plan(long)).rejects.toThrow(/segment 0: narration 141 chars > budget 140/);
  });
});

describe("scripts with --provider gemini", () => {
  async function product() {
    const t = await setup();
    const dir = join(t.base, "samples", "bottle");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "product.json"), JSON.stringify({ title: "ขวดน้ำ", price: 199, details: "x" }));
    await writeFile(join(dir, "1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    return t;
  }
  const make = async (t: Awaited<ReturnType<typeof setup>>, a: ReturnType<typeof api>, args: string[]) => {
    const lines: string[] = [];
    const code = await makeClip(["--product", "samples/bottle", ...args], {
      env: { GEMINI_API_KEY: KEY, FFPROBE_PATH: "/nonexistent/ffprobe" },
      fetchImpl: a.fetchImpl,
      baseDir: t.base,
      runsDir: t.runsDir,
      out: (l) => lines.push(l),
      sleep: async () => {},
      intervalMs: 0,
    });
    return { code, text: lines.join("\n") };
  };

  it("make:clip needs no --model; --seconds 15 prints that 20 s will be produced, sends nothing", async () => {
    const t = await product();
    const a = api();
    const r = await make(t, a, ["--seconds", "15"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("2 segments (1 clip + 1 extend): about 20s total  (requested 15s; the model produces 20s)");
    expect(r.text).toContain("gemini-omni-1.1-flash  full mode 2 segments x 20s @ 720p with audio  video estimate $2.0272");
    expect(a.calls).toHaveLength(0);
  });

  it("make:clip --seconds 20 --confirm-spend runs submit + extend with the default model", async () => {
    const t = await product();
    const a = api({ segments: 2 });
    const r = await make(t, a, ["--seconds", "20", "--confirm-spend"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("2 segments (1 clip + 1 extend): about 20s total");
    expect(r.text).not.toContain("requested");
    expect(posts(a, "/interactions")).toHaveLength(2);
    expect(posts(a, "/interactions")[0]!.body.model).toBe("gemini-omni-1.1-flash");
  });

  it("make:clip --seconds 50 errors before any request; openrouter still needs --model", async () => {
    const t = await product();
    const a = api();
    await expect(make(t, a, ["--seconds", "50", "--confirm-spend"])).rejects.toThrow(/longer than 40s/);
    expect(a.calls).toHaveLength(0);
    const r = await make(t, a, ["--provider", "openrouter"]);
    expect(r.code).toBe(2);
    expect(r.text).toContain("usage:");
  });

  it("make:clip --mode compose --provider gemini errors before any request", async () => {
    const t = await product();
    const a = api();
    await expect(make(t, a, ["--mode", "compose", "--seconds", "15"])).rejects.toThrow(/compose mode is not supported with --provider gemini/);
    expect(a.calls).toHaveLength(0);
  });

  it("make:clip --extend-seconds reaches the plan: 20 s at 10/5 = 3 segments", async () => {
    const t = await product();
    const a = api();
    const r = await make(t, a, ["--seconds", "20", "--extend-seconds", "5"]);
    expect(r.text).toContain("3 segments (1 clip + 2 extends): about 20s total");
  });

  it("probe:video defaults to 720p on gemini and rejects 480p before any request", async () => {
    const t = await product();
    const a = api();
    const lines: string[] = [];
    const deps = { env: { GEMINI_API_KEY: KEY }, fetchImpl: a.fetchImpl, baseDir: t.base, runsDir: t.runsDir, out: (l: string) => lines.push(l) };
    expect(await probeVideo(["--product", "samples/bottle", "--provider", "gemini", "--models", OMNI_MODEL, "--duration", "10"], deps)).toBe(0);
    expect(lines.join("\n")).toContain("10s @ 720p");
    await expect(probeVideo(["--product", "samples/bottle", "--provider", "gemini", "--models", OMNI_MODEL, "--resolution", "480p", "--confirm-spend"], deps)).rejects.toThrow(/does not support resolution 480p/);
    expect(a.calls).toHaveLength(0);
  });
});

describe("job key", () => {
  const k = { productDir: "/p", mode: "full" as const, provider: "gemini" as const, model: OMNI_MODEL, resolution: "720p", seconds: 20, shotSeconds: 20 };
  it("gemini full ids depend on base/extend seconds; ids without them are unchanged", () => {
    const withSeg = (b: number, e: number) => jobIdFor({ ...k, baseSeconds: b, extendSeconds: e });
    expect(withSeg(10, 10)).not.toBe(withSeg(10, 8));
    expect(withSeg(10, 10)).toBe(withSeg(10, 10));
    expect(jobIdFor(k)).not.toBe(withSeg(10, 10));
  });

  it("a resume with other segment lengths is a parameter mismatch; a legacy job counts as 10/10", async () => {
    const t = await setup();
    await run(t, api({ segments: 2 }), 20);
    const job = (await loadJob(t.runsDir, "j1"))!;
    expect([job.baseSeconds, job.extendSeconds]).toEqual([10, 10]);
    const key = { mode: "full" as const, provider: "gemini" as const, model: OMNI_MODEL, resolution: "720p", seconds: 20, shotSeconds: 20 };
    expect(() => assertJobMatches(job, { ...key, baseSeconds: 10, extendSeconds: 10 })).not.toThrow();
    expect(() => assertJobMatches(job, { ...key, baseSeconds: 10, extendSeconds: 8 })).toThrow(/extendSeconds: stored 10, requested 8/);
    const legacy = { ...job } as Job;
    delete legacy.baseSeconds;
    delete legacy.extendSeconds;
    expect(() => assertJobMatches(legacy, { ...key, baseSeconds: 10, extendSeconds: 10 })).not.toThrow();
  });
});
