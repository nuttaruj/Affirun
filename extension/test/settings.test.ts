import { describe, expect, it, vi } from "vitest";
import { MODELS_URL, getGeminiKey, setGeminiKey, testGeminiKey } from "../lib/settings";

const KEY = "AIzaSECRETKEY123";

describe("settings", () => {
  it("stores the key under geminiKey and reads it back", async () => {
    const data: Record<string, unknown> = {};
    const area = {
      get: async (k: string) => ({ [k]: data[k] }),
      set: async (o: Record<string, unknown>) => void Object.assign(data, o),
    } as unknown as Parameters<typeof getGeminiKey>[0];
    expect(await getGeminiKey(area)).toBe("");
    await setGeminiKey(` ${KEY} `, area);
    expect(data).toEqual({ geminiKey: KEY });
    expect(await getGeminiKey(area)).toBe(KEY);
  });

  it("tests the key with a GET to the models list, key only in the x-goog-api-key header", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response("{}", { status: 200 }));
    expect(await testGeminiKey(KEY, f as unknown as typeof fetch)).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe(MODELS_URL);
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
    expect(url).not.toContain(KEY);
    expect(init!.method).toBe("GET");
    expect(init!.headers).toEqual({ "x-goog-api-key": KEY });
    expect(init!.body).toBeUndefined();
  });

  it("never puts the key in an error, whatever the failure", async () => {
    const echo = (status: number) => (async () => new Response(`bad ${KEY}`, { status })) as unknown as typeof fetch;
    const results = [
      await testGeminiKey(KEY, echo(400)),
      await testGeminiKey(KEY, echo(403)),
      await testGeminiKey(KEY, echo(429)),
      await testGeminiKey(KEY, echo(500)),
      await testGeminiKey(KEY, (async () => { throw new Error(`failed ${KEY}`); }) as unknown as typeof fetch),
      await testGeminiKey("  "),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
    expect(results[0]).toEqual({ ok: false, error: "key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน" });
  });
});
