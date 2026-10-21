import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGeminiChat, chatCost } from "../../src/gemini/chat.js";
import { createGeminiClient } from "../../src/gemini/http.js";
import { createGeminiTts } from "../../src/gemini/tts.js";
import { createGeminiVideo, OMNI_MODEL } from "../../src/gemini/video.js";
import { HttpError, isRateLimit, isRejection, NetworkError } from "../../src/openrouter/http.js";
import { createProvider, assertCapable } from "../../src/providers/index.js";
import { fullPlanJsonSchema } from "../../src/plan/schema.js";

const KEY = "AIza-test-SECRET-1234567890";
const DATA_URI = "data:image/jpeg;base64,/9j/AAEC";

interface Call { method: string; url: string; headers: Record<string, string>; body?: any }

function fake(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const c: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const j = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
const client = (fetchImpl: typeof fetch) => createGeminiClient({ apiKey: KEY, fetchImpl });
const entries = () => {
  const log: any[] = [];
  return { log, sink: { path: "x", append: (e: any) => void log.push(e) } };
};

describe("gemini http", () => {
  it("sends the key in x-goog-api-key only, never in the URL", async () => {
    const f = fake(() => j({ ok: true }));
    await client(f.fetchImpl).json("POST", "/models/m:generateContent", { a: 1 });
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(f.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/m:generateContent");
    expect(f.calls[0]!.url).not.toContain(KEY);
  });

  it("redacts the key from HTTP and network errors and classifies them like OpenRouter", async () => {
    const rate = fake(() => new Response(`quota for ${KEY}`, { status: 429 }));
    const e1 = (await client(rate.fetchImpl).json("POST", "/x").catch((e) => e)) as HttpError;
    expect(e1).toBeInstanceOf(HttpError);
    expect(isRateLimit(e1)).toBe(true);
    expect(e1.message).not.toContain(KEY);
    expect(e1.message).toContain("[redacted]");

    const bad = fake(() => new Response("nope", { status: 400 }));
    expect(isRejection(await client(bad.fetchImpl).json("POST", "/x").catch((e) => e))).toBe(true);

    const five = fake(() => new Response("boom", { status: 503 }));
    const e5 = await client(five.fetchImpl).json("POST", "/x").catch((e) => e);
    expect(isRejection(e5)).toBe(false);

    const net = fake(() => {
      throw new TypeError(`fetch failed for ${KEY}`);
    });
    const en = (await client(net.fetchImpl).json("GET", "/x").catch((e) => e)) as NetworkError;
    expect(en).toBeInstanceOf(NetworkError);
    expect(en.message).not.toContain(KEY);
  });

  it("a redirect off googleapis.com never carries the key; a hop to a google host keeps it only from a google host", async () => {
    const f = fake((c) => {
      if (c.url.startsWith("https://generativelanguage.googleapis.com/")) return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/v.mp4?sig=1" } });
      return new Response(new Uint8Array([7]));
    });
    const bytes = await client(f.fetchImpl).bytesFromUri("https://generativelanguage.googleapis.com/v1beta/files/a:download");
    expect([...bytes]).toEqual([7]);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(f.calls[1]!.url).toBe("https://cdn.example.com/v.mp4?sig=1");
    expect(f.calls[1]!.headers["x-goog-api-key"]).toBeUndefined();

    // once the key is dropped it is not picked up again on a later google hop
    const g = fake((c) => {
      if (c.url.startsWith("https://a.example.com/")) return new Response(null, { status: 302, headers: { location: "https://storage.googleapis.com/v.mp4" } });
      return new Response(new Uint8Array([8]));
    });
    await client(g.fetchImpl).bytesFromUri("https://a.example.com/v.mp4");
    expect(g.calls.every((c) => c.headers["x-goog-api-key"] === undefined)).toBe(true);
  });

  it("refuses redirects to http, redirect loops and a redirect on a POST", async () => {
    const toHttp = fake(() => new Response(null, { status: 302, headers: { location: "http://x.example.com/v" } }));
    await expect(client(toHttp.fetchImpl).bytesFromUri("https://generativelanguage.googleapis.com/f")).rejects.toThrow(/non-https/);
    const loop = fake(() => new Response(null, { status: 302, headers: { location: "https://generativelanguage.googleapis.com/f" } }));
    await expect(client(loop.fetchImpl).bytesFromUri("https://generativelanguage.googleapis.com/f")).rejects.toThrow(/more than 3 redirects/);
    expect(loop.calls).toHaveLength(4);
    const post = fake(() => new Response(null, { status: 307, headers: { location: "https://evil.example.com/" } }));
    await expect(client(post.fetchImpl).json("POST", "/interactions", {})).rejects.toBeInstanceOf(HttpError);
    expect(post.calls).toHaveLength(1);
  });

  it("downloads a uri with the key header on googleapis hosts only, https only", async () => {
    const f = fake(() => new Response(new Uint8Array([1, 2, 3])));
    const c = client(f.fetchImpl);
    await c.bytesFromUri("https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media");
    await c.bytesFromUri("https://storage.example.com/v.mp4?sig=1");
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(f.calls[1]!.headers["x-goog-api-key"]).toBeUndefined();
    await expect(c.bytesFromUri("http://generativelanguage.googleapis.com/v.mp4")).rejects.toThrow(/https/);
    expect(f.calls).toHaveLength(2);
  });
});

describe("gemini chat", () => {
  const req = (log?: any) => ({ system: "SYS", user: "USR", images: [DATA_URI], schemaName: "full_plan", schema: fullPlanJsonSchema, log });

  it("sends inlineData + responseJsonSchema, returns the text, logs an estimated cost", async () => {
    const f = fake(() =>
      j({
        candidates: [{ content: { parts: [{ text: "hidden", thought: true }, { text: '{"a":' }, { text: "1}" }] } }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 },
      }),
    );
    const l = entries();
    const text = await createGeminiChat(client(f.fetchImpl)).planJson(req(l.sink));
    expect(text).toBe('{"a":1}');
    const c = f.calls[0]!;
    expect(c.url).toContain("/models/gemini-3.8-flash:generateContent");
    expect(c.body.generationConfig).toEqual({ responseMimeType: "application/json", responseJsonSchema: fullPlanJsonSchema });
    expect(c.body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: "image/jpeg", data: "/9j/AAEC" } });
    expect(c.body.systemInstruction.parts[0].text).toBe("SYS");
    expect(JSON.stringify(l.log)).not.toContain(KEY);
    const result = l.log.find((e) => e.type === "result");
    expect(result.cost).toBeCloseTo((1000 * 0.75 + 500 * 3.75) / 1e6, 10);
    expect(result.estimated).toBe(true);
  });

  it("cost is unknown without usageMetadata; a rejection logs cost 0; a 5xx logs unknown", async () => {
    expect(chatCost(undefined)).toBe("unknown");
    const ok = fake(() => j({ candidates: [] }));
    const l1 = entries();
    expect(await createGeminiChat(client(ok.fetchImpl)).planJson(req(l1.sink))).toBe("");
    expect(l1.log.at(-1)).toMatchObject({ status: "completed", cost: "unknown" });

    const l2 = entries();
    await expect(createGeminiChat(client(fake(() => j({ error: "x" }, 400)).fetchImpl)).planJson(req(l2.sink))).rejects.toBeInstanceOf(HttpError);
    expect(l2.log.at(-1)).toMatchObject({ status: "failed", cost: 0 });
    const l3 = entries();
    await expect(createGeminiChat(client(fake(() => j({}, 500)).fetchImpl)).planJson(req(l3.sink))).rejects.toBeInstanceOf(HttpError);
    expect(l3.log.at(-1)).toMatchObject({ status: "failed", cost: "unknown" });
  });
});

const videoReq = (extra = {}) => ({
  model: OMNI_MODEL,
  prompt: "P",
  imageDataUri: DATA_URI,
  duration: 10,
  resolution: "720p",
  aspectRatio: "9:16" as const,
  generateAudio: true,
  ...extra,
});
const mp4 = Buffer.from("fake-mp4-bytes");

describe("gemini video", () => {
  it("submit body matches the Omni contract; the id is logged", async () => {
    const f = fake(() => j({ id: "int-1", status: "in_progress" }));
    const l = entries();
    const id = await createGeminiVideo(client(f.fetchImpl)).submit(videoReq(), l.sink);
    expect(id).toBe("int-1");
    expect(f.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(f.calls[0]!.body).toEqual({
      model: "gemini-omni-1.1-flash",
      input: [
        { type: "image", data: "/9j/AAEC", mime_type: "image/jpeg" },
        { type: "text", text: "P" },
      ],
      response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p" },
      generation_config: { video_config: { task: "image_to_video" } },
      background: true,
      store: true,
    });
    expect(l.log.map((e) => e.type)).toEqual(["intent", "submitted"]);
    expect(JSON.stringify(l.log)).not.toContain(KEY);
  });

  it("extend sends previous_interaction_id and repeats the first clip's format", async () => {
    const f = fake((c) => j({ id: c.body.previous_interaction_id ? "int-2" : "int-1" }));
    const v = createGeminiVideo(client(f.fetchImpl));
    const first = await v.submit(videoReq(), undefined);
    await v.extend!(first, "continue");
    expect(f.calls[1]!.body).toEqual({
      model: "gemini-omni-1.1-flash",
      previous_interaction_id: "int-1",
      input: [{ type: "text", text: "continue" }],
      generation_config: { video_config: { task: "extend" } },
      response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p" },
      background: true,
      store: true,
    });
  });

  it("an unknown model or a length over 40 s fails before any request", async () => {
    const f = fake(() => j({ id: "x" }));
    const v = createGeminiVideo(client(f.fetchImpl));
    await expect(v.submit(videoReq({ model: "veo-3.1-generate-preview" }))).rejects.toThrow(/not supported/);
    await expect(v.capabilities("nope")).rejects.toThrow(/not supported/);
    assertCapable(await v.capabilities(OMNI_MODEL), OMNI_MODEL, 40, "720p", true);
    expect(() => assertCapable({ audio: true, maxSeconds: 40 }, OMNI_MODEL, 50, "720p", true)).toThrow(/longer than 40s/);
    expect(f.calls).toHaveLength(0);
  });

  it("poll waits through in_progress, then reads completion; an estimated cost without usage", async () => {
    let n = 0;
    const f = fake(() => j(++n < 3 ? { id: "i", status: "in_progress" } : { id: "i", status: "completed", steps: [] }));
    const v = createGeminiVideo(client(f.fetchImpl));
    const id = "i";
    await v.submit(videoReq(), undefined);
    const l = entries();
    const r = await v.poll(id, { intervalMs: 0, sleep: async () => {}, log: l.sink });
    expect(r.status).toBe("completed");
    expect(r.cost).toBeCloseTo((10 * 5792 * 17.5) / 1e6, 8);
    expect(r.estimated).toBe(true);
    expect(l.log.at(-1)).toMatchObject({ type: "result", status: "completed", estimated: true });
  });

  it("uses a usage token count when the response has one (still flagged estimated: our rate card)", async () => {
    const f = fake(() => j({ id: "i", status: "completed", usage: { total_output_tokens: 100000 } }));
    const r = await createGeminiVideo(client(f.fetchImpl)).poll("i", { intervalMs: 0, sleep: async () => {} });
    expect(r.cost).toBeCloseTo(1.75, 8);
    expect(r.estimated).toBe(true);
  });

  it("redacts the key from a server-supplied error string", async () => {
    const f = fake(() => j({ id: "i", status: "failed", error: { message: `bad key ${KEY}` } }));
    const l = entries();
    const r = await createGeminiVideo(client(f.fetchImpl)).poll("i", { intervalMs: 0, sleep: async () => {}, log: l.sink });
    expect(r.error).toBe("bad key [redacted]");
    expect(JSON.stringify(l.log)).not.toContain(KEY);
  });

  it("a failed interaction reports status failed with its error and unknown cost", async () => {
    const f = fake(() => j({ id: "i", status: "failed", error: { message: "blocked" } }));
    const r = await createGeminiVideo(client(f.fetchImpl)).poll("i", { intervalMs: 0, sleep: async () => {} });
    expect(r).toMatchObject({ status: "failed", error: "blocked", cost: "unknown" });
  });

  it("poll retries a transient error and gives up with a result line at the timeout", async () => {
    let n = 0;
    const f = fake(() => (++n === 1 ? j({}, 503) : j({ id: "i", status: "completed" })));
    const r = await createGeminiVideo(client(f.fetchImpl)).poll("i", { intervalMs: 0, sleep: async () => {} });
    expect(r.status).toBe("completed");

    const stuck = fake(() => j({ id: "i", status: "in_progress" }));
    const l = entries();
    await expect(createGeminiVideo(client(stuck.fetchImpl)).poll("i", { intervalMs: 1000, timeoutMs: 3000, sleep: async () => {}, log: l.sink })).rejects.toThrow(/after timeout/);
    expect(l.log.at(-1)).toMatchObject({ status: "unknown" });
  });

  it("downloads video data (base64) and the uri variant; the last video wins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gem-dl-"));
    const f = fake((c) => {
      if (c.url.endsWith("/interactions/d")) {
        return j({ id: "d", status: "completed", steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "text", text: "hi" }, { type: "video", data: mp4.toString("base64") }] }] });
      }
      if (c.url.endsWith("/interactions/u")) {
        return j({ id: "u", status: "completed", steps: [{ type: "model_output", content: [{ type: "video", uri: "https://generativelanguage.googleapis.com/v1beta/files/v:download?alt=media" }] }] });
      }
      return new Response(new Uint8Array([9, 9, 9]));
    });
    const v = createGeminiVideo(client(f.fetchImpl));
    await v.download("d", join(dir, "a.mp4"));
    expect(await readFile(join(dir, "a.mp4"))).toEqual(mp4);
    await v.download("u", join(dir, "b.mp4"));
    expect([...(await readFile(join(dir, "b.mp4")))]).toEqual([9, 9, 9]);
    expect(f.calls.at(-1)!.headers["x-goog-api-key"]).toBe(KEY);

    const l = entries();
    const none = fake(() => j({ id: "n", status: "completed", steps: [] }));
    await expect(createGeminiVideo(client(none.fetchImpl)).download("n", join(dir, "c.mp4"), { log: l.sink })).rejects.toThrow(/no video/);
    expect(l.log.at(-1)).toMatchObject({ status: "failed" });
  });
});

describe("gemini tts", () => {
  it("posts AUDIO modality + voice, decodes PCM to a WAV", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gem-tts-"));
    const pcm = Buffer.alloc(24000 * 2); // 1 s of silence
    const f = fake(() => j({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: pcm.toString("base64") } }] } }] }));
    const l = entries();
    const probed: string[] = [];
    const tts = createGeminiTts(client(f.fetchImpl), { probe: async (p) => (probed.push(p), { duration: 1 }) });
    const r = await tts.speak("สวัสดี", { outPath: join(dir, "v.wav"), voice: "Puck", log: l.sink });
    expect(f.calls[0]!.url).toContain("/models/gemini-3.8-flash-tts:generateContent");
    expect(f.calls[0]!.body).toEqual({
      contents: [{ parts: [{ text: "สวัสดี" }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } } },
    });
    const wav = await readFile(join(dir, "v.wav"));
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.length).toBe(44 + pcm.length);
    expect(probed).toEqual([join(dir, "v.wav")]);
    expect(r).toMatchObject({ path: join(dir, "v.wav"), duration: 1, cost: "unknown" });
    expect(l.log.map((e) => e.type)).toEqual(["intent", "result"]);
    expect(l.log.at(-1)).toMatchObject({ status: "completed", cost: "unknown" });
  });

  it("empty audio is a failure with a result line", async () => {
    const l = entries();
    const f = fake(() => j({ candidates: [] }));
    await expect(createGeminiTts(client(f.fetchImpl)).speak("x", { outPath: join(tmpdir(), "never.wav"), log: l.sink })).rejects.toThrow(/no audio/);
    expect(l.log.map((e) => e.type)).toEqual(["intent", "result"]);
  });
});

describe("createProvider", () => {
  it("builds the gemini provider with no request", () => {
    const f = fake(() => j({}));
    const p = createProvider("gemini", { apiKey: KEY, fetchImpl: f.fetchImpl });
    expect(p.name).toBe("gemini");
    expect(typeof p.video.extend).toBe("function");
    expect(f.calls).toHaveLength(0);
  });
});
