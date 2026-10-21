import type { AttemptLog, Cost } from "../cost.js";

export type ProviderName = "gemini" | "openrouter";
export const PROVIDER_NAMES: readonly ProviderName[] = ["gemini", "openrouter"];

/** One JSON-schema-constrained chat call with images; returns the model's raw text ("" when empty). */
export interface ChatProvider {
  /** Logs intent + result itself. Parsing/validation of the text is the caller's job. */
  planJson(req: {
    system: string;
    user: string;
    /** Image data URIs (data:<mime>;base64,...). */
    images: string[];
    schemaName: string;
    schema: Record<string, unknown>;
    timeoutMs?: number;
    log?: AttemptLog;
  }): Promise<string>;
}

export interface VideoCaps {
  /** Absent = the provider lists no restriction. */
  durations?: number[];
  resolutions?: string[];
  audio: boolean;
  /** Why `audio` is false, for the error message. */
  audioNote?: string;
  /** The provider can continue a finished clip (see VideoProvider.extend). */
  extend?: boolean;
  /** Longest total clip (seconds) the provider can build, extensions included. */
  maxSeconds?: number;
}

export interface VideoRequest {
  model: string;
  prompt: string;
  imageDataUri: string;
  duration: number;
  resolution: string;
  aspectRatio: "9:16";
  generateAudio?: boolean;
}

export interface VideoPollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: AttemptLog;
}

export interface VideoResult {
  /** "completed" | "failed" | "cancelled" | "expired" (terminal only). */
  status: string;
  error?: string | null;
  cost: Cost;
  /** The cost was computed from our own rate card or a guess, not billed by the provider. */
  estimated?: boolean;
}

export interface VideoEstimate {
  usd: number | null;
  /** Set when usd is null and the price model is why. */
  unknownReason?: "token-priced";
}

/**
 * Errors: adapters throw HttpError / NetworkError (src/openrouter/http.ts) so the pipeline's
 * rejection / rate-limit / transient classification keeps working.
 */
export interface VideoProvider {
  /** Throws (before any paid call) when the model is unknown. */
  capabilities(model: string): Promise<VideoCaps>;
  estimate(model: string, duration: number, resolution: string, opts: { audio: boolean }): Promise<VideoEstimate>;
  /** Validates, logs intent/submitted, returns the provider job id. */
  submit(req: VideoRequest, log?: AttemptLog): Promise<string>;
  /** Waits until a terminal status (transient errors retried inside); logs the result. */
  poll(id: string, opts?: VideoPollOptions): Promise<VideoResult>;
  download(id: string, outPath: string, opts?: { log?: AttemptLog; cost?: Cost }): Promise<void>;
  extend?(prevId: string, prompt: string, log?: AttemptLog): Promise<string>;
}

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

export interface TtsProvider {
  /** One paid request; writes a WAV at outPath and probes its duration. */
  speak(narration: string, opts: SpeakOptions): Promise<SpeakResult>;
}

export interface Provider {
  name: ProviderName;
  chat: ChatProvider;
  video: VideoProvider;
  tts: TtsProvider;
}

/** Throws before any paid request when the model cannot do this duration / resolution / audio. */
export function assertCapable(
  caps: VideoCaps,
  model: string,
  duration: number,
  resolution: string,
  audio: boolean,
): void {
  if (caps.durations && !caps.durations.includes(duration)) {
    throw new Error(`${model} does not support duration ${duration}s (supported: ${caps.durations.join(", ")})`);
  }
  if (caps.maxSeconds !== undefined && duration > caps.maxSeconds) {
    throw new Error(`${model} cannot build a clip longer than ${caps.maxSeconds}s (requested ${duration}s)`);
  }
  if (caps.resolutions && !caps.resolutions.includes(resolution)) {
    throw new Error(`${model} does not support resolution ${resolution} (supported: ${caps.resolutions.join(", ")})`);
  }
  if (audio && !caps.audio) {
    throw new Error(`${model} cannot generate audio${caps.audioNote ? ` (${caps.audioNote})` : ""}`);
  }
}
