import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { probe as ffprobe } from "../media/ffprobe.js";
import { isRejection } from "../openrouter/http.js";
import { pcmToWav } from "../openrouter/tts.js";
import type { SpeakResult, TtsProvider } from "../providers/types.js";
import { errMsg } from "../util.js";
import type { GeminiClient } from "./http.js";

export const GEMINI_TTS_MODEL = "gemini-3.8-flash-tts";

interface SpeechResponse {
  candidates?: { content?: { parts?: { inlineData?: { data?: unknown } }[] } }[];
}

function applyOverrides(text: string, overrides: Record<string, string> = {}): string {
  let out = text;
  for (const [from, to] of Object.entries(overrides)) if (from) out = out.split(from).join(to);
  return out;
}

/** One paid request; the audio comes back as base64 PCM (24 kHz, 16-bit mono) and is written as WAV. The cost stays "unknown": no verified rate card. */
export function createGeminiTts(
  client: GeminiClient,
  deps: { probe?: (path: string) => Promise<{ duration: number }> } = {},
): TtsProvider {
  const probe = deps.probe ?? ffprobe;
  return {
    async speak(narration, opts): Promise<SpeakResult> {
      const input = applyOverrides(narration, opts.spellingOverrides);
      if (!input.trim()) throw new Error("narration is empty");
      const voice = opts.voice ?? "Kore";
      const text = opts.instructions ? `${opts.instructions}: ${input}` : input;

      opts.log?.append({
        type: "intent",
        model: GEMINI_TTS_MODEL,
        inputHash: createHash("sha256").update(voice).update("\0").update(text).digest("hex"),
      });

      let res: SpeechResponse;
      try {
        res = await client.json<SpeechResponse>("POST", `/models/${GEMINI_TTS_MODEL}:generateContent`, {
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        });
      } catch (e) {
        opts.log?.append({ type: "result", status: "failed", cost: isRejection(e) ? 0 : "unknown", error: errMsg(e) });
        throw e;
      }

      const data = res.candidates?.[0]?.content?.parts?.find((p) => typeof p.inlineData?.data === "string")?.inlineData?.data;
      const pcm = typeof data === "string" ? Buffer.from(data, "base64") : Buffer.alloc(0);
      if (pcm.length === 0) {
        opts.log?.append({ type: "result", status: "failed", cost: "unknown", error: "empty audio" });
        throw new Error("speech response had no audio bytes");
      }

      let duration: number;
      try {
        await mkdir(dirname(opts.outPath), { recursive: true });
        await writeFile(opts.outPath, pcmToWav(pcm));
        ({ duration } = await probe(opts.outPath));
      } catch (e) {
        opts.log?.append({ type: "result", status: "failed", cost: "unknown", error: errMsg(e) });
        throw e;
      }
      opts.log?.append({ type: "result", status: "completed", cost: "unknown" });
      return { path: opts.outPath, duration, cost: "unknown" };
    },
  };
}
