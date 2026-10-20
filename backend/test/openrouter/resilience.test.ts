import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttemptLog } from "../../src/cost.js";
import { createClient, HttpError, NetworkError } from "../../src/openrouter/http.js";
import { downloadVideo, estimateCost, pollVideo, submitVideo } from "../../src/openrouter/video.js";

const KEY = "sk-or-test-SECRET-1234567890";
const MODEL = "m/video";
const catalog = { data: [{ id: MODEL, supported_resolutions: ["480p"], supported_durations: [5] }] };
const params = { model: MODEL, prompt: "p", imageDataUri: "data:image/png;base64,AA==", duration: 5, resolution: "480p", aspectRatio: "9:16" as const };
const tmp = () => mkdtemp(join(tmpdir(), "affirun-res-"));
const lines = async (path: string) => (await readFile(path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
const client = (fetchImpl: typeof fetch) => createClient({ apiKey: KEY, fetchImpl });

describe("request timeout", () => {
  const hang = (seen: { signal?: AbortSignal | null }) =>
    ((_url: string, init?: RequestInit) => {
      seen.signal = init?.signal;
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;

  it("json call that never answers ends as a NetworkError (not an HttpError), key redacted", async () => {
    const seen: { signal?: AbortSignal | null } = {};
    const c = createClient({ apiKey: KEY, fetchImpl: hang(seen), timeoutMs: 20 });
    const err = await c.json("GET", `/x?k=${KEY}`).then(() => new Error("expected rejection"), (e: Error) => e);
    expect(seen.signal).toBeDefined();
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).not.toBeInstanceOf(HttpError);
    expect(err.message).not.toContain(KEY);
  });

  it("binary calls use their own, longer-by-default timeout", async () => {
    const seen: { signal?: AbortSignal | null } = {};
    const c = createClient({ apiKey: KEY, fetchImpl: hang(seen), timeoutMs: 60_000, bytesTimeoutMs: 20 });
    await expect(c.bytes("/videos/a/content")).rejects.toBeInstanceOf(NetworkError);
    await expect(c.postBytes("/audio/speech", {})).rejects.toBeInstanceOf(NetworkError);
  });

  it("a body that stalls after the headers is also a NetworkError", async () => {
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      const stream = new ReadableStream({
        start(ctrl) {
          init?.signal?.addEventListener("abort", () => ctrl.error(init.signal!.reason));
        },
      });
      return new Response(stream);
    }) as typeof fetch;
    const c = createClient({ apiKey: KEY, fetchImpl, timeoutMs: 20 });
    await expect(c.json("GET", "/x")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("terminal result lines", () => {
  it("submit: a refused POST logs result failed with cost 0, a 503 logs cost unknown", async () => {
    for (const [status, cost] of [[402, 0], [503, "unknown"]] as const) {
      const log = createAttemptLog(await tmp(), "r");
      const fetchImpl = (async (url: string) =>
        String(url).endsWith("/videos/models") ? new Response(JSON.stringify(catalog)) : new Response(`no ${KEY}`, { status })) as typeof fetch;
      await expect(submitVideo(client(fetchImpl), params, log)).rejects.toBeInstanceOf(HttpError);
      const l = await lines(log.path);
      expect(l.map((x) => x.type)).toEqual(["intent", "result"]);
      expect(l[1]).toMatchObject({ status: "failed", cost });
      expect(JSON.stringify(l)).not.toContain(KEY);
    }
  });

  it("submit: a network failure logs result failed with unknown cost", async () => {
    const log = createAttemptLog(await tmp(), "r");
    const fetchImpl = (async (url: string) => {
      if (String(url).endsWith("/videos/models")) return new Response(JSON.stringify(catalog));
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(submitVideo(client(fetchImpl), params, log)).rejects.toThrow(/fetch failed/);
    expect((await lines(log.path)).at(-1)).toMatchObject({ type: "result", status: "failed", cost: "unknown" });
  });

  it("poll: giving up on repeated errors logs result unknown after intent", async () => {
    const log = createAttemptLog(await tmp(), "r");
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(pollVideo(client(fetchImpl), "j1", { sleep: async () => {}, timeoutMs: 20_000, log })).rejects.toThrow(/kept failing/);
    expect(await lines(log.path)).toEqual([expect.objectContaining({ type: "result", status: "unknown", cost: "unknown" })]);
  });

  it("poll: a non-transient error (404) is not retried and is logged", async () => {
    const log = createAttemptLog(await tmp(), "r");
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      return new Response("gone", { status: 404 });
    }) as typeof fetch;
    await expect(pollVideo(client(fetchImpl), "j1", { sleep: async () => {}, log })).rejects.toBeInstanceOf(HttpError);
    expect(n).toBe(1);
    expect((await lines(log.path))[0]).toMatchObject({ type: "result", status: "unknown" });
  });

  it("poll: a timeout while the job is still running logs result unknown", async () => {
    const log = createAttemptLog(await tmp(), "r");
    const fetchImpl = (async () => new Response(JSON.stringify({ id: "j1", status: "in_progress" }))) as typeof fetch;
    await expect(pollVideo(client(fetchImpl), "j1", { sleep: async () => {}, intervalMs: 1000, timeoutMs: 3000, log })).rejects.toThrow(/after timeout/);
    expect((await lines(log.path)).at(-1)).toMatchObject({ type: "result", status: "unknown", cost: "unknown" });
  });

  it("download: a failure logs result failed carrying the cost seen at poll time", async () => {
    const dir = await tmp();
    const log = createAttemptLog(dir, "r");
    const fetchImpl = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    await expect(downloadVideo(client(fetchImpl), "j1", join(dir, "v.mp4"), { log, cost: 0.1 })).rejects.toBeInstanceOf(HttpError);
    expect((await lines(log.path))[0]).toMatchObject({ type: "result", status: "failed", cost: 0.1 });
  });
});

describe("pollVideo transient errors", () => {
  it("retries network / 5xx / 429 with growing backoff, then returns the terminal status", async () => {
    const replies: (() => Response)[] = [
      () => { throw new TypeError("fetch failed"); },
      () => new Response("down", { status: 503 }),
      () => new Response("slow down", { status: 429 }),
      () => new Response(JSON.stringify({ id: "j1", status: "completed", usage: { cost: 0.1 } })),
    ];
    let i = 0;
    const fetchImpl = (async () => replies[i++]!()) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const st = await pollVideo(client(fetchImpl), "j1", { sleep: async (ms) => { sleeps.push(ms); }, intervalMs: 1000 });
    expect(st).toMatchObject({ status: "completed", cost: 0.1 });
    expect(i).toBe(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });
});

describe("estimateCost", () => {
  it("a blank sku value is absent, not a $0 rate", () => {
    expect(estimateCost({ id: "m", pricing_skus: { cents_per_video_output_second: "" } }, 5, "480p")).toBeNull();
  });
});

describe("secrets", () => {
  it("a malformed JSON body error does not carry the key", async () => {
    const fetchImpl = (async () => new Response(`not json ${KEY}`)) as typeof fetch;
    const err = await client(fetchImpl).json("GET", "/x").then(() => new Error("expected rejection"), (e: Error) => e);
    expect(err.message).not.toContain(KEY);
  });
});
