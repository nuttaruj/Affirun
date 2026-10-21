import { pathToFileURL } from "node:url";
import { createApp } from "../src/server/app.js";
import { DEFAULT_DATA_DIR, loadOrCreateToken } from "../src/server/auth.js";

const HOST = "127.0.0.1";

async function main(): Promise<void> {
  const port = Number(process.env.AFFIRUN_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad AFFIRUN_PORT ${process.env.AFFIRUN_PORT}`);
  const { token, created } = await loadOrCreateToken(DEFAULT_DATA_DIR);
  if (created) console.log(`pair token (shown once; also in backend/data/token): ${token}`);
  const extensionId = process.env.AFFIRUN_EXTENSION_ID?.trim() || undefined;
  const server = createApp({ token, dataDir: DEFAULT_DATA_DIR, extensionId });
  server.listen(port, HOST, () => console.log(`affirun api on http://${HOST}:${port}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : "serve failed");
    process.exit(1);
  });
}
