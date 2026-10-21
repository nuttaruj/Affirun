import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_DATA_DIR = join(fileURLToPath(new URL("../..", import.meta.url)), "data");
const EXT_PREFIX = "chrome-extension://";
const TOKEN_RE = /^[0-9a-f]{64}$/;

/** Reads backend/data/token, creating it (32 random bytes, hex, mode 0600) on first run. */
export async function loadOrCreateToken(dataDir: string = DEFAULT_DATA_DIR): Promise<{ token: string; created: boolean }> {
  const path = join(dataDir, "token");
  await mkdir(dirname(path), { recursive: true });
  const token = randomBytes(32).toString("hex");
  try {
    await writeFile(path, token + "\n", { flag: "wx", mode: 0o600 });
    return { token, created: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const existing = (await readFile(path, "utf8")).trim();
  if (!TOKEN_RE.test(existing)) throw new Error(`${path} is not a valid token file (delete it to generate a new one)`);
  await chmod(path, 0o600);
  return { token: existing, created: false };
}

export function originAllowed(origin: string | undefined, extensionId?: string): boolean {
  if (!origin || !origin.startsWith(EXT_PREFIX)) return false;
  return extensionId ? origin === EXT_PREFIX + extensionId : true;
}

export function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (\S+)$/.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]!);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
