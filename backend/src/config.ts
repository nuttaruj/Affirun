import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Config {
  apiKey: string;
}

const defaultEnvFile = fileURLToPath(new URL("../.env", import.meta.url));

/** Reads OPENROUTER_API_KEY from env, loading backend/.env first when present. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  envFile: string | null = defaultEnvFile,
): Config {
  if (envFile && env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set (put it in backend/.env or the environment)");
  }
  return { apiKey };
}
