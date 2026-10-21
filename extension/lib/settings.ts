import { capSeconds } from "./plan/planner";
import { isObj, len } from "./plan/schema";
import {
  AGES,
  ANIMAL_KINDS,
  CLIP_SECONDS,
  DEFAULT_CLIP_DEFAULTS,
  GENDERS,
  MAX_ENTRY_CHARS,
  MAX_LIST_ENTRIES,
  RANDOM,
  SCENES,
  TEXT_STYLES,
  TONES,
  type Character,
  type ClipDefaults,
  type Pronunciation,
  type StyleOverride,
} from "./style/catalog";

export const GEMINI_KEY_FIELD = "geminiKey";
export const KEY_TEST_TIMEOUT_MS = 15_000;
export const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1";

/** The key lives unencrypted in chrome.storage.local on this machine. */
export const KEY_STORAGE_NOTE = "key เก็บไว้ในเครื่องนี้โดยไม่เข้ารหัส (chrome.storage.local) อย่าใช้บนเครื่องที่ไม่ใช่ของคุณ";

type Area = Pick<chrome.storage.StorageArea, "get" | "set">;

export async function getGeminiKey(area: Area = chrome.storage.local): Promise<string> {
  const v = await area.get(GEMINI_KEY_FIELD);
  return typeof v[GEMINI_KEY_FIELD] === "string" ? v[GEMINI_KEY_FIELD] : "";
}

export async function setGeminiKey(key: string, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [GEMINI_KEY_FIELD]: key.trim() });
}

export const OPENROUTER_KEY_FIELD = "openrouterKey";
export const PROVIDER_FIELD = "provider";
export const OPENROUTER_MODEL_FIELD = "openrouterModel";
export type Provider = "gemini" | "openrouter";

const str = (v: unknown) => (typeof v === "string" ? v : "");

export async function getOpenRouterKey(area: Area = chrome.storage.local): Promise<string> {
  return str((await area.get(OPENROUTER_KEY_FIELD))[OPENROUTER_KEY_FIELD]);
}

export async function setOpenRouterKey(key: string, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [OPENROUTER_KEY_FIELD]: key.trim() });
}

/** Anything but "openrouter" is gemini. */
export async function getProvider(area: Area = chrome.storage.local): Promise<Provider> {
  return str((await area.get(PROVIDER_FIELD))[PROVIDER_FIELD]) === "openrouter" ? "openrouter" : "gemini";
}

export async function setProvider(p: Provider, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [PROVIDER_FIELD]: p === "openrouter" ? "openrouter" : "gemini" });
}

export async function getOpenRouterModel(area: Area = chrome.storage.local): Promise<string> {
  return str((await area.get(OPENROUTER_MODEL_FIELD))[OPENROUTER_MODEL_FIELD]);
}

export async function setOpenRouterModel(model: string, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [OPENROUTER_MODEL_FIELD]: model });
}

export const CLIP_DEFAULTS_FIELD = "clipDefaults";

const oneOf = <T extends string>(v: unknown, ok: readonly T[], fallback: T): T => (ok.includes(v as T) ? (v as T) : fallback);
function cleanCharacter(v: unknown): Character {
  if (isObj(v) && v.type === "thai_person") return { type: "thai_person", gender: oneOf(v.gender, GENDERS, "female"), age: oneOf(v.age, AGES, "20s") };
  if (isObj(v) && v.type === "animal_3d") return { type: "animal_3d", kind: oneOf(v.kind, ANIMAL_KINDS, "bear") };
  return { type: "none" };
}

const idOf = <T extends string>(v: unknown, ok: readonly T[]): T | undefined => (ok.includes(v as T) ? (v as T) : undefined);

/** A stored per-product override is untrusted: only valid choices (a real id or "random") are kept; anything else means "use the default". */
export function cleanStyleOverride(v: unknown): StyleOverride {
  const o = isObj(v) ? v : {};
  const scene = idOf(o.scene, [...SCENES.map((s) => s.id), RANDOM]);
  const tone = idOf(o.tone, [...TONES.map((t) => t.id), RANDOM]);
  const text = idOf(o.text, [...TEXT_STYLES.map((t) => t.id), RANDOM]);
  return { ...(scene ? { scene } : {}), ...(tone ? { tone } : {}), ...(text ? { text } : {}) };
}

/** Stored JSON is untrusted: every field falls back to its default when missing or invalid. */
export function cleanClipDefaults(v: unknown): ClipDefaults {
  const d = DEFAULT_CLIP_DEFAULTS;
  const o = isObj(v) ? v : {};
  // Both lists go into every planner prompt: at most 50 entries, 40 characters each. A banned word is cut to 40 (a shorter word matches more, never less);
  // a pair with a longer side is dropped, since half a pair would teach the wrong spelling.
  const strings = (x: unknown) =>
    Array.isArray(x)
      ? x
          .filter((s): s is string => typeof s === "string")
          .map((s) => [...s.trim()].slice(0, MAX_ENTRY_CHARS).join(""))
          .filter(Boolean)
          .slice(0, MAX_LIST_ENTRIES)
      : [];
  const pairs = Array.isArray(o.pronunciations)
    ? o.pronunciations
        .flatMap((p): Pronunciation[] => {
          if (!isObj(p) || typeof p.written !== "string" || typeof p.spoken !== "string") return [];
          const written = p.written.trim();
          const spoken = p.spoken.trim();
          return written && spoken && len(written) <= MAX_ENTRY_CHARS && len(spoken) <= MAX_ENTRY_CHARS ? [{ written, spoken }] : [];
        })
        .slice(0, MAX_LIST_ENTRIES)
    : [];
  return {
    scene: oneOf(o.scene, [...SCENES.map((s) => s.id), RANDOM], d.scene),
    tone: oneOf(o.tone, [...TONES.map((t) => t.id), RANDOM], d.tone),
    text: oneOf(o.text, [...TEXT_STYLES.map((t) => t.id), RANDOM], d.text),
    seconds: seconds(o.seconds, d.seconds),
    character: cleanCharacter(o.character),
    banned: strings(o.banned),
    pronunciations: pairs,
  };
}

const seconds = (v: unknown, dflt: number) => {
  const s = typeof v === "number" ? capSeconds(v) : v;
  return (CLIP_SECONDS as readonly unknown[]).includes(s) ? (s as number) : dflt;
};

export async function getClipDefaults(area: Area = chrome.storage.local): Promise<ClipDefaults> {
  return cleanClipDefaults((await area.get(CLIP_DEFAULTS_FIELD))[CLIP_DEFAULTS_FIELD]);
}

/** One JSON under one key; the value is cleaned before it is stored. */
export async function setClipDefaults(d: ClipDefaults, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [CLIP_DEFAULTS_FIELD]: cleanClipDefaults(d) });
}

export type KeyTestResult = { ok: true } | { ok: false; error: string };

/** The key goes only in the x-goog-api-key header; messages are fixed Thai text and never echo the key, the URL or the response. */
export async function testGeminiKey(key: string, fetchImpl: typeof fetch = fetch): Promise<KeyTestResult> {
  const k = key.trim();
  if (!k) return { ok: false, error: "ยังไม่ได้ใส่ key" };
  let res: Response;
  try {
    res = await fetchImpl(MODELS_URL, { method: "GET", headers: { "x-goog-api-key": k }, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(KEY_TEST_TIMEOUT_MS) });
  } catch {
    return { ok: false, error: "เชื่อมต่อ Gemini ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่" };
  }
  if (res.ok) return { ok: true };
  if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, error: "key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน" };
  if (res.status === 429) return { ok: false, error: "Gemini จำกัดจำนวนคำขอ ลองใหม่ภายหลัง" };
  return { ok: false, error: `Gemini ตอบ HTTP ${res.status}` };
}
