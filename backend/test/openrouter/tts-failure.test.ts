import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAttemptLog } from "../../src/cost.js";
import { createClient } from "../../src/openrouter/http.js";
import { speak } from "../../src/openrouter/tts.js";

let probeFails = false;
vi.mock("../../src/media/ffprobe.js", () => ({
  probe: async () => {
    if (probeFails) throw new Error("ffprobe boom");
    return { duration: 1 };
  },
}));

const KEY = "sk-or-test-SECRET-1234567890";
const fetchImpl = (async (url: string) =>
  String(url).includes("/audio/speech")
    ? new Response(new Uint8Array(48000), { headers: { "X-Generation-Id": "gen-1" } })
    : new Response(JSON.stringify({ data: { total_cost: 0.002 } }))) as typeof fetch;
const lines = async (p: string) => (await readFile(p, "utf8")).trim().split("\n").map((l) => JSON.parse(l));

describe("speak terminal log line after a paid response", () => {
  it("writeFile failure still logs result failed with the looked-up cost", async () => {
    const dir = await mkdtemp(join(tmpdir(), "affirun-tts-"));
    const log = createAttemptLog(dir, "r");
    await writeFile(join(dir, "afile"), "x");
    probeFails = false;
    await expect(
      speak(createClient({ apiKey: KEY, fetchImpl }), "สวัสดี", { outPath: join(dir, "afile", "n.wav"), log }),
    ).rejects.toThrow();
    expect((await lines(log.path)).map((l) => l.type)).toEqual(["intent", "submitted", "result"]);
    expect((await lines(log.path)).at(-1)).toMatchObject({ status: "failed", cost: 0.002 });
  });

  it("ffprobe failure still logs result failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "affirun-tts-"));
    const log = createAttemptLog(dir, "r");
    probeFails = true;
    await expect(
      speak(createClient({ apiKey: KEY, fetchImpl }), "สวัสดี", { outPath: join(dir, "n.wav"), log }),
    ).rejects.toThrow(/ffprobe boom/);
    expect((await lines(log.path)).at(-1)).toMatchObject({ type: "result", status: "failed", cost: 0.002, error: "ffprobe boom" });
  });

  it("empty audio keeps the generation id in the log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "affirun-tts-"));
    const log = createAttemptLog(dir, "r");
    const empty = (async () => new Response(new Uint8Array(0), { headers: { "X-Generation-Id": "gen-9" } })) as typeof fetch;
    await expect(speak(createClient({ apiKey: KEY, fetchImpl: empty }), "สวัสดี", { outPath: join(dir, "n.wav"), log })).rejects.toThrow(/no audio/);
    const l = await lines(log.path);
    expect(l.map((x) => x.type)).toEqual(["intent", "submitted", "result"]);
    expect(l[1].providerJobId).toBe("gen-9");
  });
});
