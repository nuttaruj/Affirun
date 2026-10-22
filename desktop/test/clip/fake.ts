import { MemClipDb } from "../memdb";
import type { ImageSource } from "../../src/core/images";
import { NOW } from "../clock";
import type { ClipDeps } from "../../src/core/clip/run";
import type { Product } from "../../src/core/research/shopee";

export const KEY = "AIzaSyFAKE-test-key-0123456789";
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
export const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
/** What the app image source returns: the test never touches a network for pictures. */
export const fakeImages: ImageSource = async () => [{ mimeType: "image/png", data: btoa(String.fromCharCode(...PNG)) }];
export const MP4_B64 = btoa(String.fromCharCode(...MP4));

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export const product = (over: Partial<Product> = {}): Product => ({
  id: "shopee:1", platform: "shopee", itemId: "1", shopId: "9", title: "กระบอกน้ำ", priceTHB: 199, priceBeforeTHB: 299,
  commissionRate: 0.1, commissionTHB: 20, sold: 100, historicalSold: 500, stock: 10, rating: 4.8, ratingCount: 50,
  shopName: "ร้านทดสอบ", shopRating: 4.9, catId: 1, images: ["https://down-th.img.susercontent.com/file/a", "https://down-th.img.susercontent.com/file/b"],
  productUrl: null, affiliateLink: null, isAdult: false, collectedAt: NOW.toISOString(), ...over,
});

/** Thai filler of 104 characters: inside the 10 s narration window (a single 10 s clip, last segment: 68..112) with room for a short head. */
export const FILL = "กระบอกน้ำใบนี้ใช้งานง่ายมากเก็บความเย็นได้นานพกพาสะดวกใส่กระเป๋าได้สบายล้างทำความสะอาดง่ายเหมาะกับทุกวัน";

/** Different lines of the same size: a later segment never says what an earlier one said. */
export const FILL2 = "ฝาปิดแน่นไม่หกเลอะตัวแก้วทนทานไม่แตกง่ายมีหลายสีให้เลือกตามใจชอบราคาไม่แพงสั่งวันนี้ได้ของไวใช้ได้นานแน่นอน";
export const FILL3 = "ดีไซน์เรียบหรูถือถนัดมือน้ำหนักเบาจุน้ำได้เยอะพอสำหรับทั้งวันเหมาะเป็นของขวัญให้คนที่คุณรักได้เลยทีเดียว";
const LINES = [FILL, FILL2, FILL3];

/** Segment 0 says `narration`; every later segment gets its own distinct line. */
export function planJson(n: number, narration = FILL) {
  const line = (k: number) => (k === 0 ? narration : LINES[k % LINES.length]!);
  return {
    segments: Array.from({ length: n }, (_, k) => ({ videoPrompt: `${k ? "Continue the same scene. " : "Vertical 9:16 scene. "}voiceover in Thai "${line(k)}"`, narration: line(k) })),
    postCaption: "คำบรรยายโพสต์",
    hashtags: ["#รีวิว"],
    overlay: { title: "กระบอกน้ำ", callouts: ["เก็บความเย็น", "พกพาง่าย"] },
  };
}

export interface FakeOpts {
  segments?: number;
  plan?: unknown;
  /** The plan to answer planner call n (1-based); wins over `plan` when it returns something. */
  planAt?: (n: number) => unknown;
  /** Map a POST /interactions call number (1-based) to a status to answer instead of success. */
  postStatus?: (n: number) => number | undefined;
  postBody?: string;
  /** Map a :generateContent call number (1-based) to a status to answer instead of success. */
  plannerStatus?: (n: number, model: string) => number | undefined;
  plannerHeaders?: Record<string, string>;
  /** Make a :generateContent call (1-based) throw instead of answering: "network" = fetch rejects, "timeout" = AbortSignal.timeout fired. */
  plannerThrow?: (n: number, model: string) => "network" | "timeout" | undefined;
  /** The error body; a function gets the call number and the model id from the URL. */
  plannerBody?: string | ((n: number, model: string) => string | undefined);
  /** Token usage answered on a successful :generateContent call; default 1000 in / 500 out. */
  plannerUsage?: { promptTokenCount: number; candidatesTokenCount: number };
  /** Make GET /interactions/<id> throw a network error while this returns true. */
  getFails?: (id: string) => boolean;
  video?: (id: string) => unknown;
  /** Answer GET /interactions/<id> with this HTTP status instead of the interaction. */
  getStatus?: (id: string) => number | undefined;
}

export function fakeGemini(o: FakeOpts = {}) {
  const calls: Call[] = [];
  let posts = 0;
  let plannerCalls = 0;
  const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...((init?.headers as Record<string, string>) ?? {}) }, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const u = new URL(url);
    // Like the real API: a keyless request to the keyed host gets 401.
    if (u.hostname === "generativelanguage.googleapis.com" && !(init?.headers as Record<string, string> | undefined)?.["x-goog-api-key"]) return new Response("unauthorized", { status: 401 });
    if (u.hostname.endsWith(".susercontent.com")) return new Response(PNG, { status: 200 });
    if (u.hostname === "storage.googleapis.com") return new Response(MP4, { status: 200 });
    if (u.hostname === "evil.example") return new Response(MP4, { status: 200 });
    if (u.pathname.endsWith(":generateContent")) {
      const n = ++plannerCalls;
      const model = /\/models\/([^/:]+):generateContent$/.exec(u.pathname)?.[1] ?? "";
      const th = o.plannerThrow?.(n, model);
      if (th === "network") throw new TypeError("network down");
      if (th === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
      const ps = o.plannerStatus?.(n, model);
      const body = typeof o.plannerBody === "function" ? o.plannerBody(n, model) : o.plannerBody;
      if (ps) return new Response(body ?? `{"error":{"code":${ps},"message":"This model is currently experiencing high demand... ${KEY}","status":"UNAVAILABLE"}}`, { status: ps, headers: o.plannerHeaders });
    }
    if (u.pathname.endsWith(":generateContent"))
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o.planAt?.(plannerCalls) ?? o.plan ?? planJson(o.segments ?? 1)) }] } }], usageMetadata: o.plannerUsage ?? { promptTokenCount: 1000, candidatesTokenCount: 500 } });
    if (method === "POST" && u.pathname.endsWith("/interactions")) {
      posts++;
      const st = o.postStatus?.(posts);
      if (st) return new Response(o.postBody ?? `{"error":"bad key ${KEY}"}`, { status: st });
      return json({ id: `int-${posts}`, status: "in_progress" });
    }
    const m = u.pathname.match(/\/interactions\/([^/]+)$/);
    if (method === "GET" && m) {
      const gs = o.getStatus?.(m[1]!);
      if (gs) return new Response(`denied ${KEY}`, { status: gs });
      if (o.getFails?.(m[1]!)) throw new TypeError("network down");
      return json(o.video?.(m[1]!) ?? { id: m[1], status: "completed", steps: [{ type: "model_output", content: [{ type: "video", data: MP4_B64 }] }], usage: { total_output_tokens: 57920 } });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    interactionPosts: () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/interactions")),
    plannerPosts: () => calls.filter((c) => c.method === "POST" && c.url.includes(":generateContent")),
    posts: () => calls.filter((c) => c.method === "POST"),
  };
}

export async function setup(o: FakeOpts = {}, extra: Partial<ClipDeps> = {}) {
  const db = new MemClipDb();
  const fake = fakeGemini(o);
  const sleeps: number[] = [];
  const deps: ClipDeps = {
    db, apiKey: KEY, fetchImpl: fake.fetchImpl, images: fakeImages, sleep: async (ms) => void sleeps.push(ms),
    newId: () => "job-1", now: () => NOW, intervalMs: 1, ...extra,
  };
  return { db, fake, deps, sleeps };
}
