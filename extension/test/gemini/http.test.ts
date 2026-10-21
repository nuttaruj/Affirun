import { describe, expect, it, vi } from "vitest";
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

  const withUrl = (r: Response, url: string) => Object.defineProperty(r, "url", { value: url });

  it("a keyed download follows redirects, and the key goes only on the first request to the key host", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return withUrl(res(200, {}, "video"), "https://rr1---sn.googleusercontent.com/v.mp4");
    }) as unknown as typeof fetch;
    const uri = "https://generativelanguage.googleapis.com/download/v1beta/files/x:download?alt=media";
    expect((await createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri(uri)).length).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.headers).toEqual({ "x-goog-api-key": KEY });
    expect(calls[0]!.init).toMatchObject({ redirect: "follow", credentials: "omit" });
    expect(calls[0]!.url).not.toContain(KEY);
  });

  it("a redirect that ends on a foreign host is rejected and the body is never read", async () => {
    const r = withUrl(res(200, {}, "stolen"), "https://evil.example/v.mp4");
    const read = vi.spyOn(r, "arrayBuffer");
    const f = (async () => r) as unknown as typeof fetch;
    await expect(createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri("https://generativelanguage.googleapis.com/download/x")).rejects.toThrow(/unexpected host \(evil.example\)/);
    expect(read).not.toHaveBeenCalled();
  });

  it("an empty or unparsable final URL fails closed and the body is not read; other Google hosts are allowed", async () => {
    for (const url of ["", "not a url"]) {
      const r = withUrl(res(200, {}, "x"), url);
      const read = vi.spyOn(r, "arrayBuffer");
      await expect(createGeminiClient({ apiKey: KEY, fetchImpl: (async () => r) as unknown as typeof fetch }).bytesFromUri("https://generativelanguage.googleapis.com/x")).rejects.toThrow(/unexpected host \(unknown\)/);
      expect(read).not.toHaveBeenCalled();
    }
    for (const url of ["https://storage.googleapis.com/v.mp4", "https://rr1.googleusercontent.com/v.mp4"]) {
      const f = (async () => withUrl(res(200, {}, "video"), url)) as unknown as typeof fetch;
      expect((await createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri("https://generativelanguage.googleapis.com/x")).length).toBe(5);
    }
  });

  it("a keyless request to the keyed URL would get 401, and a network error or timeout is never retried keyless", async () => {
    const calls: Record<string, string>[] = [];
    const f401 = (async (_u: string, init: RequestInit) => (calls.push(init.headers as Record<string, string>), (init.headers as Record<string, string>)["x-goog-api-key"] ? withUrl(res(200, {}, "ok"), "https://generativelanguage.googleapis.com/x") : res(401))) as unknown as typeof fetch;
    await createGeminiClient({ apiKey: KEY, fetchImpl: f401 }).bytesFromUri("https://generativelanguage.googleapis.com/x");
    expect(calls.every((h) => h["x-goog-api-key"] === KEY)).toBe(true);
    let n = 0;
    const down = (async () => (n++, Promise.reject(new TypeError("timeout")))) as unknown as typeof fetch;
    await expect(createGeminiClient({ apiKey: KEY, fetchImpl: down }).bytesFromUri("https://generativelanguage.googleapis.com/x")).rejects.toBeInstanceOf(NetworkError);
    expect(n).toBe(1);
    const f404 = (async () => res(404, {}, "gone")) as unknown as typeof fetch;
    await expect(createGeminiClient({ apiKey: KEY, fetchImpl: f404 }).bytesFromUri("https://generativelanguage.googleapis.com/x")).rejects.toBeInstanceOf(HttpError);
  });

  it("the key goes only to generativelanguage.googleapis.com, not to other googleapis hosts", async () => {
    const seen: Record<string, string>[] = [];
    const f = (async (_u: string, init: RequestInit) => (seen.push(init.headers as Record<string, string>), res(200, {}, "x"))) as unknown as typeof fetch;
    await createGeminiClient({ apiKey: KEY, fetchImpl: f }).bytesFromUri("https://storage.googleapis.com/v.mp4");
    expect(seen).toEqual([{}]);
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
