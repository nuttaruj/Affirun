import { createGeminiChat } from "../gemini/chat.js";
import { createGeminiClient } from "../gemini/http.js";
import { createGeminiTts } from "../gemini/tts.js";
import { createGeminiVideo, type GeminiVideoOptions } from "../gemini/video.js";
import type { FetchLike } from "../openrouter/http.js";
import type { Provider } from "./types.js";

export function createGeminiProvider(opts: { apiKey: string; fetchImpl?: FetchLike } & GeminiVideoOptions): Provider {
  const client = createGeminiClient(opts);
  return {
    name: "gemini",
    chat: createGeminiChat(client),
    video: createGeminiVideo(client, opts),
    tts: createGeminiTts(client),
  };
}
