import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ProviderName } from "./providers/types.js";

export interface Config {
  provider: ProviderName;
  apiKey: string;
}

const defaultEnvFile = fileURLToPath(new URL("../.env", import.meta.url));
const KEY_VAR: Record<ProviderName, string> = { gemini: "GEMINI_API_KEY", openrouter: "OPENROUTER_API_KEY" };

/** Reads the selected provider's API key from env, loading backend/.env first when present. */
export function loadConfig(
  provider: ProviderName,
  env: NodeJS.ProcessEnv = process.env,
  envFile: string | null = defaultEnvFile,
): Config {
  if (envFile && env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);
  const apiKey = env[KEY_VAR[provider]]?.trim();
  if (!apiKey) {
    throw new Error(`${KEY_VAR[provider]} is not set (put it in backend/.env or the environment; required for --provider ${provider})`);
  }
  return { provider, apiKey };
}
