import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import type { FetchLike } from "../openrouter/http.js";
import { ExportExistsError, exportProduct } from "../research/export.js";
import { select } from "../research/score.js";
import { normalize } from "../research/shopee.js";
import { loadStore, markExported, upsert } from "../research/store.js";
import { originAllowed, tokenMatches } from "./auth.js";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** The only address the API may bind; serve.ts and the bind test both go through listenLoopback. */
export const HOST = "127.0.0.1";

export function listenLoopback(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export interface AppOptions {
  token: string;
  dataDir: string;
  extensionId?: string;
  samplesDir?: string;
  fetchImpl?: FetchLike;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

const Body = z.object({ platform: z.literal("shopee"), items: z.array(z.unknown()) });

function send(res: ServerResponse, status: number, body: unknown, origin?: string): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "json only");
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new HttpError(413, "too large");
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    // Keep consuming (and discarding) after the cap: stopping the read makes the client see a reset instead of the 413.
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (over) return;
      if (total > MAX_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        reject(new HttpError(413, "too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "bad json");
  }
}

function numParam(v: string | null): number | undefined {
  if (v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, "bad query");
  return n;
}

/** Builds the loopback API server; the caller chooses the port and must bind 127.0.0.1. */
export function createApp(opts: AppOptions): Server {
  const storePath = join(opts.dataDir, "products.json");
  // The store is load-modify-write on one file, so writes run one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  const exporting = new Set<string>();

  async function route(req: IncomingMessage, url: URL): Promise<{ status: number; body: unknown }> {
    const path = url.pathname;
    if (req.method === "POST" && path === "/api/products") {
      const parsed = Body.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, "bad body");
      const { products, skipped } = normalize(parsed.data.items);
      const r = await serial(() => upsert(products, storePath));
      return { status: 200, body: { upserted: r.added + r.updated, skipped } };
    }
    if (req.method === "GET" && path === "/api/products/ranked") {
      const top = numParam(url.searchParams.get("top")) ?? 10;
      if (!Number.isInteger(top) || top < 1 || top > 100) throw new HttpError(400, "bad query");
      const catId = numParam(url.searchParams.get("cat"));
      const minCommissionTHB = numParam(url.searchParams.get("minCommission"));
      const store = await loadStore(storePath);
      return { status: 200, body: select(Object.values(store), { top, catId, minCommissionTHB }) };
    }
    const m = /^\/api\/products\/([^/]+)\/export$/.exec(path);
    if (req.method === "POST" && m) {
      let id: string;
      try {
        id = decodeURIComponent(m[1]!);
      } catch {
        throw new HttpError(400, "bad id");
      }
      if (/^\d+$/.test(id)) id = `shopee:${id}`;
      const product = (await loadStore(storePath))[id];
      if (!product) throw new HttpError(404, "not found");
      if (exporting.has(id)) throw new HttpError(409, "already exported");
      exporting.add(id);
      try {
        const result = await exportProduct(product, { samplesDir: opts.samplesDir, fetchImpl: opts.fetchImpl });
        await serial(() => markExported(id, storePath));
        return { status: 200, body: { dir: result.dir } };
      } catch (e) {
        if (e instanceof ExportExistsError) throw new HttpError(409, "already exported");
        throw new HttpError(502, "export failed");
      } finally {
        exporting.delete(id);
      }
    }
    throw new HttpError(404, "not found");
  }

  return createServer((req, res) => {
    const origin = req.headers.origin;
    const okOrigin = originAllowed(origin, opts.extensionId);
    void (async () => {
      try {
        if (req.method === "OPTIONS") {
          if (!okOrigin) return send(res, 403, { error: "forbidden" });
          res.writeHead(204, {
            "access-control-allow-origin": origin!,
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-max-age": "600",
            vary: "Origin",
          });
          return void res.end();
        }
        if (!okOrigin) return send(res, 403, { error: "forbidden" });
        if (!tokenMatches(req.headers.authorization, opts.token)) return send(res, 401, { error: "unauthorized" }, origin);
        const { status, body } = await route(req, new URL(req.url ?? "/", "http://127.0.0.1"));
        send(res, status, body, origin);
      } catch (e) {
        // Messages are fixed codes: nothing from the request or the filesystem is echoed back.
        if (e instanceof HttpError) {
          if (e.status === 413) {
            // Keep the connection open and drain what is still arriving, so the client reads the 413 instead of a reset; but not forever.
            req.resume();
            const t = setTimeout(() => req.destroy(), 5000);
            t.unref();
            req.once("close", () => clearTimeout(t));
          }
          return send(res, e.status, { error: e.code }, origin);
        }
        send(res, 500, { error: "internal" }, origin);
      }
    })();
  });
}
