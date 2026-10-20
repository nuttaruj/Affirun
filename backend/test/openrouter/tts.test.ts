import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttemptLog } from "../../src/cost.js";
import { createClient } from "../../src/openrouter/http.js";
import { speak } from "../../src/openrouter/tts.js";

const KEY = "sk-or-test-SECRET-1234567890";
const tmp = () => mkdtemp(join(tmpdir(), "affirun-tts-"));

interface Call { method: string; url: string; body?: any }

function fakeFetch(opts: { speech?: () => Response; generation?: () => Response }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? "GET", url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.url.includes("/audio/speech")) return (opts.speech ?? pcmOk)();
    return (opts.generation ?? (() => new Response(JSON.stringify({ data: { total_cost: 0.002 } }))))();
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const pcmOk = () =>
  new Response(new Uint8Array(48000), { headers: { "Content-Type": "audio/pcm", "X-Generation-Id": "gen-1" } });

describe("speak", () => {
  it("writes a WAV with real duration, applies overrides, keeps instructions separate, one POST", async () => {
    const dir = await tmp();
    const log = createAttemptLog(dir, "r1");
    const { calls, fetchImpl } = fakeFetch({});
    const out = join(dir, "a", "n.wav");
    const r = await speak(createClient({ apiKey: KEY, fetchImpl }), "ซื้อ iPhone วันนี้", {
      outPath: out,
      instructions: "warm and upbeat",
      spellingOverrides: { iPhone: "ไอโฟน" },
      log,
    });
    expect((await readFile(out)).subarray(0, 4).toString()).toBe("RIFF");
    expect(r.duration).toBeCloseTo(1.0, 1);
    expect(r).toMatchObject({ path: out, generationId: "gen-1", cost: 0.002 });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.input).toBe("ซื้อ ไอโฟน วันนี้");
    expect(posts[0]!.body.instructions).toBe("warm and upbeat");
    expect(posts[0]!.body.input).not.toContain("warm");
    expect(posts[0]!.body).toMatchObject({ voice: "Kore", response_format: "pcm", model: "google/gemini-3.8-flash-tts" });
    const lines = (await readFile(log.path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("intent");
    expect(lines.at(-1)).toMatchObject({ type: "result", status: "completed", cost: 0.002 });
  });

  it("generation lookup failure gives cost unknown without throwing", async () => {
    const dir = await tmp();
    const { fetchImpl } = fakeFetch({ generation: () => new Response("nope", { status: 404 }) });
    const r = await speak(createClient({ apiKey: KEY, fetchImpl }), "สวัสดี", { outPath: join(dir, "n.wav") });
    expect(r.cost).toBe("unknown");
  });

  it("non-200 throws provider text without the key", async () => {
    const dir = await tmp();
    const { calls, fetchImpl } = fakeFetch({ speech: () => new Response(`bad voice; token ${KEY}`, { status: 400 }) });
    const err = await speak(createClient({ apiKey: KEY, fetchImpl }), "สวัสดี", { outPath: join(dir, "n.wav") }).then(
      () => new Error("expected rejection"),
      (e: Error) => e,
    );
    expect(err.message).toContain("bad voice");
    expect(err.message).not.toContain(KEY);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("empty narration throws before any request", async () => {
    const dir = await tmp();
    const { calls, fetchImpl } = fakeFetch({});
    await expect(speak(createClient({ apiKey: KEY, fetchImpl }), "  ", { outPath: join(dir, "n.wav") })).rejects.toThrow(/empty/);
    expect(calls).toHaveLength(0);
  });
});
