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
