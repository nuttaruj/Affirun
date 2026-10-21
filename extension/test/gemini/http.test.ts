import { describe, expect, it } from "vitest";
import { createGeminiClient, HttpError, NetworkError } from "../../lib/gemini/http";
import { fetchImage } from "../../lib/images";
import { parseSegmentedPlan } from "../../lib/plan/schema";
import { KEY, PNG } from "../clip/fake";

const res = (status: number, headers: Record<string, string> = {}, body = "") => new Response(body || null, { status, headers });

describe("gemini http", () => {
  it("refuses a non-googleapis base URL", () => {
    expect(() => createGeminiClient({ apiKey: KEY, baseUrl: "https://evil.example/v1" })).toThrow();
    expect(() => createGeminiClient({ apiKey: KEY, baseUrl: "http://generativelanguage.googleapis.com/v1" })).toThrow();
  });

  it("caps redirects", async () => {
    const f = (async () => res(302, { location: "https://storage.googleapis.com/x" })) as unknown as typeof fetch;
    const c = createGeminiClient({ apiKey: KEY, fetchImpl: f });
    await expect(c.bytesFromUri("https://storage.googleapis.com/x")).rejects.toBeInstanceOf(NetworkError);
  });

  it("does not follow a redirect to http", async () => {
    const f = (async () => res(302, { location: "http://storage.googleapis.com/x" })) as unknown as typeof fetch;
    await expect(createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri("https://storage.googleapis.com/x")).rejects.toThrow(/non-https/);
  });

  it("does not send the key to a non-google video uri", async () => {
    let seen: Record<string, string> | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>;
      return res(200, {}, "x");
    }) as unknown as typeof fetch;
    await createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri("https://cdn.example.com/v.mp4");
    expect(seen).toEqual({});
  });

  it("redacts the key from error text and network errors", async () => {
    const f1 = (async () => res(500, {}, `oops ${KEY}`)) as unknown as typeof fetch;
    const e1: any = await createGeminiClient({ apiKey: KEY, fetchImpl: f1 }).json("GET", "/x").catch((e: any) => e);
    expect(e1).toBeInstanceOf(HttpError);
    expect(e1.message + e1.body).not.toContain(KEY);
    const f2 = (async () => { throw new Error(`fail ${KEY}`); }) as unknown as typeof fetch;
    const e2: any = await createGeminiClient({ apiKey: KEY, fetchImpl: f2 }).json("GET", "/x").catch((e: any) => e);
    expect(e2).toBeInstanceOf(NetworkError);
    expect(e2.message).not.toContain(KEY);
  });
});

describe("images", () => {
  it("rejects bad host, wrong magic bytes and oversize", async () => {
    const png = (async () => new Response(PNG)) as unknown as typeof fetch;
    expect((await fetchImage("https://down.susercontent.com/a", png)).mimeType).toBe("image/png");
    await expect(fetchImage("https://susercontent.com.evil.example/a", png)).rejects.toThrow(/host/);
    await expect(fetchImage("https://down.susercontent.com/a", (async () => new Response("<html>")) as unknown as typeof fetch)).rejects.toThrow(/jpeg/);
    const big = (async () => new Response(PNG, { headers: { "content-length": String(11 * 1024 * 1024) } })) as unknown as typeof fetch;
    await expect(fetchImage("https://down.susercontent.com/a", big)).rejects.toThrow(/large/);
  });
});

describe("plan schema", () => {
  it("validates by hand", () => {
    expect(parseSegmentedPlan({ segments: [{ videoPrompt: "a", narration: "b" }], postCaption: "c", hashtags: ["#d"] }).ok).toBe(true);
    for (const bad of [null, {}, { segments: [], postCaption: "c", hashtags: [] }, { segments: [{ videoPrompt: "a", narration: "" }], postCaption: "c", hashtags: [] }, { segments: [{ videoPrompt: "a", narration: "b" }], postCaption: "", hashtags: [] }, { segments: [{ videoPrompt: "a", narration: "b" }], postCaption: "c", hashtags: [1] }])
      expect(parseSegmentedPlan(bad).ok).toBe(false);
  });
});
