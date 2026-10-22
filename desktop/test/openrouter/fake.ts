import type { ClipDeps } from "../../src/core/clip/run";
import { MemClipDb } from "../memdb";
import type { VideoModelInfo } from "../../src/core/openrouter/video";
import { FILL, MP4, PNG, fakeImages, planJson, type Call } from "../clip/fake";
import { NOW } from "../clock";

export const OR_KEY = "sk-or-v1-FAKE-test-key-0123456789";

export const CATALOG: VideoModelInfo[] = [
  { id: "good/audio", name: "Good", generate_audio: true, supported_durations: [5, 8], supported_resolutions: ["720p", "1080p"], pricing_skus: { duration_seconds_with_audio: 0.1 } },
  { id: "x/grok", name: "Grok", generate_audio: null, supported_durations: [5], pricing_skus: { duration_seconds_with_audio: 0.05 } },
  { id: "x/noprice", name: "NoPrice", generate_audio: true, supported_durations: [5], pricing_skus: { duration_seconds_without_audio: 0.05 } },
  { id: "x/str", name: "Str", generate_audio: "true", supported_durations: [6], pricing_skus: { duration_seconds_with_audio_720p: "0.2" } },
];

export interface OrFakeOpts {
  catalog?: VideoModelInfo[];
  /** Map a POST /videos call number (1-based) to a status to answer instead of success. */
  postStatus?: (n: number) => number | undefined;
  postBody?: string;
  /** Make GET /videos/<id> throw a network error while this returns true. */
  getFails?: (id: string) => boolean;
  status?: (id: string) => Record<string, unknown>;
  /** Answer GET /videos/<id> with this HTTP status instead of the status JSON. */
  getStatus?: (id: string) => number | undefined;
}

export function fakeOpenRouter(o: OrFakeOpts = {}) {
  const calls: Call[] = [];
  let posts = 0;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...((init?.headers as Record<string, string>) ?? {}) }, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const u = new URL(url);
    if (u.hostname.endsWith(".susercontent.com")) return new Response(PNG, { status: 200 });
    if (u.hostname === "evil.example") return new Response(MP4, { status: 200 });
    if (u.hostname !== "openrouter.ai") return new Response("nope", { status: 404 });
    // Like the real API: no Authorization, no answer.
    if (!(init?.headers as Record<string, string> | undefined)?.Authorization) return new Response("unauthorized", { status: 401 });
    if (u.pathname === "/api/v1/videos/models") return json({ data: o.catalog ?? CATALOG });
    if (method === "POST" && u.pathname === "/api/v1/chat/completions")
      return json({ choices: [{ message: { content: JSON.stringify(planJson(1, FILL.slice(0, 80))) } }], usage: { cost: 0.002 } });
    if (method === "POST" && u.pathname === "/api/v1/videos") {
      posts++;
      const st = o.postStatus?.(posts);
      if (st) return new Response(o.postBody ?? `{"error":"bad key ${OR_KEY}"}`, { status: st });
      return json({ id: `vid-${posts}`, status: "pending" });
    }
    const content = u.pathname.match(/^\/api\/v1\/videos\/([^/]+)\/content$/);
    if (method === "GET" && content) {
      return new Response(MP4, { status: 200 });
    }
    const m = u.pathname.match(/^\/api\/v1\/videos\/([^/]+)$/);
    if (method === "GET" && m) {
      const gs = o.getStatus?.(m[1]!);
      if (gs) return new Response(`denied ${OR_KEY}`, { status: gs });
      if (o.getFails?.(m[1]!)) throw new TypeError(`network down ${OR_KEY}`);
      return json(o.status?.(m[1]!) ?? { id: m[1], status: "completed", usage: { cost: 0.8 } });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    videoPosts: () => calls.filter((c) => c.method === "POST" && new URL(c.url).pathname === "/api/v1/videos"),
    posts: () => calls.filter((c) => c.method === "POST"),
    orCalls: () => calls.filter((c) => new URL(c.url).hostname === "openrouter.ai"),
  };
}

export async function setupOr(o: OrFakeOpts = {}, extra: Partial<ClipDeps> = {}) {
  const db = new MemClipDb();
  const fake = fakeOpenRouter(o);
  const deps: ClipDeps = {
    db, apiKey: "AIza-gemini-unused", fetchImpl: fake.fetchImpl, images: fakeImages, sleep: async () => undefined,
    newId: () => "job-1", now: () => NOW, intervalMs: 1,
    provider: "openrouter", openrouterKey: OR_KEY, openrouterModel: "good/audio", ...extra,
  };
  return { db, fake, deps };
}
