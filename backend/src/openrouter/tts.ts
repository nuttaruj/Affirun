import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { costOf, type AttemptLog, type Cost } from "../cost.js";
import { probe } from "../media/ffprobe.js";
import { isRejection, type OpenRouterClient } from "./http.js";

export const TTS_MODEL = "google/gemini-3.8-flash-tts";
const SAMPLE_RATE = 24000;

export interface SpeakOptions {
  outPath: string;
  voice?: string;
  instructions?: string;
  spellingOverrides?: Record<string, string>;
  log?: AttemptLog;
}

export interface SpeakResult {
  path: string;
  duration: number;
  generationId?: string;
  cost: Cost;
}

/** 44-byte RIFF header + PCM (16-bit mono). */
export function pcmToWav(pcm: Buffer, sampleRate = SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function applyOverrides(text: string, overrides: Record<string, string> = {}): string {
  let out = text;
  for (const [from, to] of Object.entries(overrides)) if (from) out = out.split(from).join(to);
  return out;
}

async function lookupCost(client: OpenRouterClient, generationId: string | undefined): Promise<Cost> {
  if (!generationId) return "unknown";
  try {
    const r = await client.json<{ data?: { total_cost?: unknown } }>(
      "GET",
      `/generation?id=${encodeURIComponent(generationId)}`,
    );
    return costOf({ cost: r.data?.total_cost });
  } catch {
    return "unknown";
  }
}

/** One paid speech request; writes a 24 kHz mono WAV and probes its real duration. */
export async function speak(
  client: OpenRouterClient,
  narration: string,
  opts: SpeakOptions,
): Promise<SpeakResult> {
  const input = applyOverrides(narration, opts.spellingOverrides);
  if (!input.trim()) throw new Error("narration is empty");
  const voice = opts.voice ?? "Kore";

  opts.log?.append({
    type: "intent",
    model: TTS_MODEL,
    inputHash: createHash("sha256").update(voice).update("\0").update(opts.instructions ?? "").update("\0").update(input).digest("hex"),
  });

  let res: { bytes: Buffer; headers: Headers };
  try {
    res = await client.postBytes("/audio/speech", {
      model: TTS_MODEL,
      input,
      voice,
      response_format: "pcm",
      ...(opts.instructions ? { instructions: opts.instructions } : {}),
    });
  } catch (e) {
    // A refusal created nothing (cost 0); a network error or 5xx may have been billed (unknown).
    opts.log?.append({ type: "result", status: "failed", cost: isRejection(e) ? 0 : "unknown", error: e instanceof Error ? e.message : String(e) });
    throw e;
  }

  const generationId = res.headers.get("x-generation-id") ?? undefined;
  if (generationId) opts.log?.append({ type: "submitted", providerJobId: generationId });
  if (res.bytes.length === 0) {
    opts.log?.append({ type: "result", status: "failed", cost: "unknown", error: "empty audio" });
    throw new Error("speech response had no audio bytes");
  }

  let duration: number;
  try {
    await mkdir(dirname(opts.outPath), { recursive: true });
    await writeFile(opts.outPath, pcmToWav(res.bytes));
    ({ duration } = await probe(opts.outPath));
  } catch (e) {
    // The request was paid: still record a terminal line, with the cost when the lookup knows it.
    opts.log?.append({
      type: "result",
      status: "failed",
      cost: await lookupCost(client, generationId),
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
  const cost = await lookupCost(client, generationId);
  opts.log?.append({ type: "result", status: "completed", cost });
  return { path: opts.outPath, duration, generationId, cost };
}
