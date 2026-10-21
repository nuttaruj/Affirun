export interface RankedProduct {
  product: {
    id: string;
    title: string;
    priceTHB: number | null;
    commissionRate: number | null;
    commissionTHB: number | null;
    images: string[];
    catId: number | null;
  };
  score: number;
  reason: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export interface ApiConfig {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

async function call<T>(cfg: ApiConfig, path: string, init: { method: string; body?: unknown }): Promise<T> {
  const doFetch = cfg.fetchImpl ?? fetch;
  const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await doFetch(cfg.baseUrl.replace(/\/+$/, "") + path, {
    method: init.method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON body: reported through the status below
  }
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string } | null)?.error ?? "error");
  return json as T;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const bad = (): never => {
  throw new ApiError(0, "bad response shape");
};

export const postProducts = async (cfg: ApiConfig, items: unknown[]) => {
  const r = await call<unknown>(cfg, "/api/products", { method: "POST", body: { platform: "shopee", items } });
  if (!isObj(r) || typeof r.upserted !== "number" || typeof r.skipped !== "number") return bad();
  return { upserted: r.upserted, skipped: r.skipped };
};

const numOrNull = (v: unknown) => v === null || typeof v === "number";

function isRanked(v: unknown): v is RankedProduct {
  if (!isObj(v) || !isObj(v.product)) return false;
  const p = v.product;
  return (
    typeof p.id === "string" &&
    typeof p.title === "string" &&
    numOrNull(p.priceTHB) &&
    numOrNull(p.commissionTHB) &&
    Array.isArray(p.images) &&
    p.images.every((x) => typeof x === "string") &&
    typeof v.score === "number" &&
    typeof v.reason === "string"
  );
}

export const getRanked = async (cfg: ApiConfig, opts: { top?: number; cat?: number | null } = {}) => {
  const q = new URLSearchParams({ top: String(opts.top ?? 10) });
  if (opts.cat != null) q.set("cat", String(opts.cat));
  const r = await call<unknown>(cfg, `/api/products/ranked?${q.toString()}`, { method: "GET" });
  if (!Array.isArray(r) || !r.every(isRanked)) return bad();
  return r;
};

export const exportProduct = async (cfg: ApiConfig, id: string) => {
  const r = await call<unknown>(cfg, `/api/products/${encodeURIComponent(id)}/export`, { method: "POST" });
  if (!isObj(r) || typeof r.dir !== "string") return bad();
  return { dir: r.dir };
};

/** POSIX single-quote, so a path with spaces or shell characters pastes safely. */
export const shellQuote = (s: string): string => (/^[A-Za-z0-9_\/.:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export const makeClipCommand = (dir: string): string => `pnpm make:clip -- --product ${shellQuote(dir)} --seconds 20`;

/** Same rule as the backend's image check: https and a *.susercontent.com host, no port or credentials. */
export function isShopeeImageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.port === "" && !u.username && !u.password && u.hostname.endsWith(".susercontent.com");
  } catch {
    return false;
  }
}
